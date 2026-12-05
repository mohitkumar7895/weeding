import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { query } from '@/lib/db';
import { getSessionUser } from '@/lib/auth';
import {
  enqueueReelProcessingJob,
  ensureReelsSocialTables,
  insertVendorReel,
  saveReelBinary,
  vendorIdForUser,
} from '@/lib/reelsSocial';
import { resolveReelRows } from '@/lib/reelsFormatter';
import { isValidOriginalPathForOwner, sanitizePathSegment } from '@/lib/supabaseStorage';
import { ALLOWED_PORTFOLIO_VIDEO_MIMES, MAX_PORTFOLIO_VIDEO_SIZE } from '@/services/storageService';

const ALLOWED_VIDEO_EXTS = ['.mp4', '.webm', '.mov', '.m4v'];

export function resolveValidatedVideoMime(fileName: string, rawType: string): string | null {
  const type = String(rawType || '').toLowerCase().trim();
  const name = String(fileName || '').toLowerCase().trim();

  if (ALLOWED_PORTFOLIO_VIDEO_MIMES.includes(type)) {
    return type === 'video/x-quicktime' ? 'video/quicktime' : type;
  }

  // Only coerce generic octet-stream or missing type if filename carries a valid video extension
  if ((!type || type === 'application/octet-stream') && ALLOWED_VIDEO_EXTS.some((ext) => name.endsWith(ext))) {
    if (name.endsWith('.webm')) return 'video/webm';
    if (name.endsWith('.mov')) return 'video/quicktime';
    return 'video/mp4';
  }

  return null;
}

function canWritePublicUploads() {
  return process.env.VERCEL !== '1' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
}

export async function handleCreateReel(
  req: NextRequest,
  options: { requireVendor?: boolean } = {}
) {
  try {
    // 1. Authenticate BEFORE any DB DDL or body parsing
    const user = await getSessionUser(req);
    if (!user) {
      return NextResponse.json(
        { success: false, code: 'AUTH_REQUIRED', message: 'Sign in to post a reel', login: '/login?next=/reels' },
        { status: 401 }
      );
    }

    const userRole = String(user.role || '').toUpperCase();
    const isVendor = userRole === 'VENDOR';
    if (options.requireVendor && !isVendor) {
      return NextResponse.json(
        { success: false, message: 'Vendor authorization required' },
        { status: 403 }
      );
    }

    const contentType = req.headers.get('content-type') || '';

    // 2. Early Content-Length guard for multipart before reading body into memory
    if (contentType.includes('multipart/form-data')) {
      const contentLength = Number(req.headers.get('content-length') || 0);
      if (contentLength > MAX_PORTFOLIO_VIDEO_SIZE + 5 * 1024 * 1024) {
        return NextResponse.json(
          { success: false, message: 'Video exceeds maximum allowed size of 60 MB.' },
          { status: 413 }
        );
      }
    }

    // 3. Parse and validate inputs BEFORE DB DDL / storage uploads
    let reelId: string = randomUUID();
    let videoUrl = '';
    let title = '';
    let description = '';
    let rawPath = '';
    let originalSizeBytes: number | null = null;
    let uploadFile: File | null = null;
    let validatedMime = 'video/mp4';

    if (contentType.includes('application/json')) {
      const body = await req.json().catch(() => ({}));
      title = String(body.title || body.caption || '').trim();
      description = String(body.description || title).trim();
      videoUrl = String(body.videoUrl || body.video_url || '').trim();
      rawPath = String(body.storagePath || body.originalPath || body.path || '').trim();

      const requestedReelId = sanitizePathSegment(String(body.reelId || body.reel_id || ''));
      if (requestedReelId && requestedReelId.length >= 8 && requestedReelId.length <= 36) {
        reelId = requestedReelId;
      }

      if (body.sizeBytes !== undefined && body.sizeBytes !== null) {
        const parsedSize = Number(body.sizeBytes);
        if (Number.isFinite(parsedSize) && parsedSize > 0) {
          if (parsedSize > MAX_PORTFOLIO_VIDEO_SIZE) {
            return NextResponse.json(
              { success: false, message: 'Video size exceeds maximum allowed limit of 60 MB.' },
              { status: 400 }
            );
          }
          originalSizeBytes = Math.round(parsedSize);
        }
      }

      if (!title) {
        return NextResponse.json({ success: false, message: 'Add a caption' }, { status: 400 });
      }
      if (!videoUrl) {
        return NextResponse.json({ success: false, message: 'Video URL is required' }, { status: 400 });
      }
      if (videoUrl.startsWith('data:') || videoUrl.length > 2048 || !/^https?:\/\//i.test(videoUrl)) {
        return NextResponse.json({ success: false, message: 'Invalid video URL provided' }, { status: 400 });
      }
    } else if (contentType.includes('multipart/form-data')) {
      const form = await req.formData();
      const file = form.get('file') as File | null;
      title = String(form.get('title') || form.get('caption') || '').trim();
      description = String(form.get('description') || title).trim();

      if (!file || file.size <= 0) {
        return NextResponse.json(
          { success: false, message: 'Choose a video from your gallery or camera.' },
          { status: 400 }
        );
      }
      if (!title) {
        return NextResponse.json({ success: false, message: 'Add a caption' }, { status: 400 });
      }
      if (file.size > MAX_PORTFOLIO_VIDEO_SIZE) {
        return NextResponse.json(
          {
            success: false,
            message: `Video file size exceeds maximum limit of 60 MB (Received: ${(file.size / (1024 * 1024)).toFixed(2)} MB)`,
          },
          { status: 400 }
        );
      }

      const resolvedMime = resolveValidatedVideoMime(file.name || '', file.type || '');
      if (!resolvedMime) {
        return NextResponse.json(
          { success: false, message: 'Unsupported video format. Allowed formats: MP4, WebM, MOV.' },
          { status: 400 }
        );
      }

      uploadFile = file;
      validatedMime = resolvedMime;
      originalSizeBytes = file.size;
    } else {
      return NextResponse.json(
        { success: false, message: 'Unsupported Content-Type. Send application/json or multipart/form-data.' },
        { status: 400 }
      );
    }

    // 4. Derive ownership strictly from session (after auth & input validation)
    await ensureReelsSocialTables();
    const vendorId = isVendor ? (await vendorIdForUser(user.id)) || user.vendor_id || null : null;
    if (options.requireVendor && !vendorId) {
      return NextResponse.json({ success: false, message: 'Vendor record not found' }, { status: 404 });
    }
    const ownerType: 'CUSTOMER' | 'VENDOR' = isVendor ? 'VENDOR' : 'CUSTOMER';
    const ownerId = isVendor ? vendorId || user.id : user.id;

    let originalStoragePath: string | null = null;
    if (rawPath) {
      if (!isValidOriginalPathForOwner(rawPath, ownerType, ownerId)) {
        return NextResponse.json(
          { success: false, message: 'Invalid storage path for authenticated owner' },
          { status: 403 }
        );
      }
      originalStoragePath = rawPath;
    }

    // 5. Upload binary only after all validation and ownership checks pass
    if (uploadFile) {
      const buffer = Buffer.from(await uploadFile.arrayBuffer());

      try {
        const {
          buildOriginalReelPath,
          getSupabaseConfig,
          uploadStorageObject,
        } = await import('@/lib/supabaseStorage');
        const supaCfg = getSupabaseConfig();
        if (supaCfg.hasServiceRole && process.env.STORAGE_PROVIDER === 'supabase') {
          const storagePath = buildOriginalReelPath({
            ownerType,
            ownerId,
            reelId,
            filename: uploadFile.name || 'reel.mp4',
            mimeType: validatedMime,
          });
          videoUrl = await uploadStorageObject({
            path: storagePath,
            body: buffer,
            contentType: validatedMime,
            cacheControlSeconds: 31536000,
          });
          originalStoragePath = storagePath;
        }
      } catch (supaErr: any) {
        console.warn('[reels] supabase original upload fallback:', supaErr?.message);
      }

      if (!videoUrl && canWritePublicUploads()) {
        try {
          const { storageService } = await import('@/services/storageService');
          const stored = await storageService.saveFile(
            buffer,
            uploadFile.name || 'reel.mp4',
            validatedMime,
            'reels'
          );
          videoUrl = stored.url;
        } catch (err: any) {
          console.warn('[reels] disk save failed:', err?.message);
        }
      }

      if (!videoUrl) {
        try {
          videoUrl = await saveReelBinary(reelId, buffer, validatedMime, uploadFile.name || 'reel.mp4');
        } catch (err: any) {
          const msg = String(err?.message || 'Could not save video');
          const tooBig = /max_allowed_packet|ER_NET_PACKET_TOO_LARGE|too large/i.test(msg);
          return NextResponse.json(
            { success: false, message: tooBig ? 'Video too large for server. Use a shorter clip.' : msg },
            { status: tooBig ? 400 : 500 }
          );
        }
      }
    }

    // 6. Insert DB record & enqueue background transcoding job
    await insertVendorReel({
      id: reelId,
      vendorId,
      userId: user.id,
      role: userRole,
      videoUrl,
      title,
      description,
      originalStoragePath,
      originalSizeBytes,
    });

    const enq = await enqueueReelProcessingJob({
      reelId,
      ownerType,
      ownerId,
      sourceUrl: videoUrl,
      sourceStoragePath: originalStoragePath,
    });

    if (enq.enqueued) {
      await query(
        `UPDATE vendor_reels SET processing_status = 'queued' WHERE id = ? AND processing_status = 'uploaded'`,
        [reelId]
      ).catch(() => {});
    }

    if (process.env.REEL_WORKER_WEBHOOK_URL) {
      fetch(process.env.REEL_WORKER_WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.REEL_WORKER_SECRET
            ? { Authorization: `Bearer ${process.env.REEL_WORKER_SECRET}` }
            : {}),
        },
        body: JSON.stringify({ reelId }),
        signal: AbortSignal.timeout(1000),
      }).catch(() => {});
    }

    const [rawReel] = await query<any[]>(
      `SELECT r.*, COALESCE(v.business_name, u.name, ?) AS author_name,
              COALESCE(r.author_user_id, r.vendor_id) AS profile_id,
              1 AS saved_by_me
       FROM vendor_reels r
       LEFT JOIN users u ON u.id = r.author_user_id
       LEFT JOIN vendors v ON v.id = r.vendor_id
       WHERE r.id = ?`,
      [user.name || 'Member', reelId]
    );
    try {
      await query(`INSERT IGNORE INTO reel_saves (reel_id, user_id) VALUES (?, ?)`, [reelId, user.id]);
      await query(`UPDATE vendor_reels SET saves_count = 1 WHERE id = ?`, [reelId]);
    } catch {
      /* save table may still be creating */
    }
    const [reel] = rawReel ? await resolveReelRows([rawReel]) : [null];
    return NextResponse.json({ success: true, reel, data: reel });
  } catch (error: any) {
    console.error('[reelsService handleCreateReel]', error);
    return NextResponse.json({ success: false, message: error.message || 'Could not post reel' }, { status: 500 });
  }
}
