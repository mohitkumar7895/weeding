import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { query } from '@/lib/db';
import { getSessionUser } from '@/lib/auth';
import {
  applyGuestCookie,
  enqueueReelProcessingJob,
  ensureReelsSocialTables,
  insertVendorReel,
  reelActorId,
  saveReelBinary,
  vendorIdForUser,
} from '@/lib/reelsSocial';
import { resolveReelRows } from '@/lib/reelsFormatter';
import { isValidOriginalPathForOwner, sanitizePathSegment } from '@/lib/supabaseStorage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function feedRows(viewerId?: string, authorId?: string) {
  const extraJoin = viewerId
    ? `LEFT JOIN reel_likes rl ON rl.reel_id = r.id AND rl.user_id = ?
       LEFT JOIN reel_saves rs ON rs.reel_id = r.id AND rs.user_id = ?`
    : '';
  const extraSelect = viewerId
    ? `, (rl.user_id IS NOT NULL) AS liked_by_me, (rs.user_id IS NOT NULL) AS saved_by_me`
    : `, 0 AS liked_by_me, 0 AS saved_by_me`;
  const params: any[] = viewerId ? [viewerId, viewerId] : [];
  let authorWhere = '';
  if (authorId) {
    authorWhere = ` AND (r.author_user_id = ? OR r.vendor_id = ?)`;
    params.push(authorId, authorId);
  }
  return query<any[]>(
    `SELECT
        r.id, r.vendor_id, r.author_user_id, r.author_role, r.video_url, r.thumbnail_url,
        r.hls_url, r.video_variants_json, r.processing_status, r.original_storage_path,
        r.title, r.description, r.views_count, r.likes_count, r.comments_count, r.shares_count,
        COALESCE(r.saves_count, 0) AS saves_count,
        r.status, r.created_at,
        COALESCE(v.business_name, u.name, 'WedWithMe') AS author_name,
        COALESCE(r.author_role, u.role, 'CUSTOMER') AS poster_role,
        COALESCE(r.author_user_id, r.vendor_id) AS profile_id
        ${extraSelect}
     FROM vendor_reels r
     LEFT JOIN users u ON u.id = COALESCE(r.author_user_id, r.vendor_id)
     LEFT JOIN vendors v ON v.id = r.vendor_id
     ${extraJoin}
     WHERE (r.status = 'APPROVED' OR r.is_approved = TRUE OR r.status IS NULL)
       AND r.video_url IS NOT NULL
       AND TRIM(r.video_url) <> ''
       AND r.video_url NOT LIKE 'data:%'
       AND CHAR_LENGTH(r.video_url) > 8
       AND CHAR_LENGTH(r.video_url) < 2048
       ${authorWhere}
     ORDER BY r.created_at DESC
     LIMIT 20`,
    params
  );
}

export async function GET(req: NextRequest) {
  try {
    await ensureReelsSocialTables();
    const user = await getSessionUser(req);
    const search = new URL(req.url);
    const mine = search.searchParams.get('mine') === '1';
    const bundle = search.searchParams.get('bundle') === '1';
    const authorId = search.searchParams.get('user') || '';

    if (mine && !bundle) {
      if (!user) {
        return NextResponse.json({ success: false, message: 'Authentication required' }, { status: 401 });
      }
      const rawRows = await query<any[]>(
        `SELECT r.id, r.video_url, r.thumbnail_url, r.hls_url, r.video_variants_json,
                r.processing_status, r.original_storage_path, r.title, r.description,
                r.likes_count, r.comments_count, r.shares_count, COALESCE(r.saves_count, 0) AS saves_count,
                r.created_at, COALESCE(v.business_name, u.name) AS author_name
         FROM vendor_reels r
         LEFT JOIN users u ON u.id = r.author_user_id
         LEFT JOIN vendors v ON v.id = r.vendor_id
         WHERE (r.author_user_id = ? OR r.vendor_id = ?)
           AND r.video_url NOT LIKE 'data:%'
           AND CHAR_LENGTH(r.video_url) < 2048
         ORDER BY r.created_at DESC LIMIT 24`,
        [user.id, user.vendor_id || user.id]
      );
      const rows = await resolveReelRows(rawRows);
      return NextResponse.json({ success: true, data: rows, reels: rows });
    }

    const { actorId, setGuest } = await reelActorId(req);
    const rawReels = await feedRows(actorId, authorId || undefined);
    const reels = await resolveReelRows(rawReels);
    if (!bundle) {
      return applyGuestCookie(NextResponse.json({ success: true, data: reels, reels }), setGuest);
    }

    let mineRows: any[] = [];
    let stats = { posted: 0, likes_received: 0, likes_given: 0 };
    if (user) {
      const [mineResult, posted, received, given] = await Promise.all([
        query<any[]>(
          `SELECT r.id, r.video_url, r.thumbnail_url, r.hls_url, r.video_variants_json,
                  r.processing_status, r.original_storage_path, r.title, r.likes_count
           FROM vendor_reels r
           WHERE (r.author_user_id = ? OR r.vendor_id = ?)
             AND r.video_url NOT LIKE 'data:%'
             AND CHAR_LENGTH(r.video_url) < 2048
           ORDER BY r.created_at DESC LIMIT 12`,
          [user.id, user.vendor_id || user.id]
        ),
        query<any[]>(
          `SELECT COUNT(*) AS c FROM vendor_reels WHERE author_user_id = ? OR vendor_id = ?`,
          [user.id, user.vendor_id || user.id]
        ),
        query<any[]>(
          `SELECT COALESCE(SUM(likes_count), 0) AS c FROM vendor_reels WHERE author_user_id = ? OR vendor_id = ?`,
          [user.id, user.vendor_id || user.id]
        ),
        query<any[]>(`SELECT COUNT(*) AS c FROM reel_likes WHERE user_id = ?`, [user.id]),
      ]);
      mineRows = await resolveReelRows(mineResult);
      stats = {
        posted: Number(posted[0]?.c || 0),
        likes_received: Number(received[0]?.c || 0),
        likes_given: Number(given[0]?.c || 0),
      };
    }
    return applyGuestCookie(
      NextResponse.json({ success: true, data: reels, reels, mine: mineRows, stats }),
      setGuest
    );
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message, data: [] }, { status: 500 });
  }
}

function coerceVideoMime(file: File): string {
  const type = String(file.type || '').toLowerCase();
  const name = String(file.name || '').toLowerCase();
  if (type === 'video/webm' || name.endsWith('.webm')) return 'video/webm';
  if (type === 'video/quicktime' || type === 'video/x-quicktime' || name.endsWith('.mov')) return 'video/quicktime';
  if (type.startsWith('video/') || name.endsWith('.mp4') || name.endsWith('.m4v') || type === 'application/octet-stream') {
    return 'video/mp4';
  }
  return type || 'video/mp4';
}

function canWritePublicUploads() {
  return process.env.VERCEL !== '1' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
}

export async function POST(req: NextRequest) {
  try {
    await ensureReelsSocialTables();
    const user = await getSessionUser(req);
    if (!user) {
      return NextResponse.json(
        { success: false, code: 'AUTH_REQUIRED', message: 'Sign in to post a reel', login: '/login?next=/reels' },
        { status: 401 }
      );
    }

    const isVendor = String(user.role || '').toUpperCase() === 'VENDOR';
    const vendorId = isVendor ? (await vendorIdForUser(user.id)) || user.vendor_id || null : null;
    const ownerType: 'CUSTOMER' | 'VENDOR' = isVendor ? 'VENDOR' : 'CUSTOMER';
    const ownerId = isVendor ? vendorId || user.id : user.id;

    const contentType = req.headers.get('content-type') || '';
    let reelId: string = randomUUID();
    let videoUrl = '';
    let title = '';
    let description = '';
    let originalStoragePath: string | null = null;
    let originalSizeBytes: number | null = null;

    if (contentType.includes('application/json')) {
      const body = await req.json().catch(() => ({}));
      title = String(body.title || body.caption || '').trim();
      description = String(body.description || title).trim();
      videoUrl = String(body.videoUrl || body.video_url || '').trim();

      const requestedReelId = sanitizePathSegment(String(body.reelId || body.reel_id || ''));
      if (requestedReelId && requestedReelId.length >= 8 && requestedReelId.length <= 36) {
        reelId = requestedReelId;
      }

      const rawPath = String(body.storagePath || body.originalPath || body.path || '').trim();
      if (rawPath) {
        if (!isValidOriginalPathForOwner(rawPath, ownerType, ownerId)) {
          return NextResponse.json(
            { success: false, message: 'Invalid storage path for authenticated owner' },
            { status: 403 }
          );
        }
        originalStoragePath = rawPath;
      }

      if (body.sizeBytes !== undefined && body.sizeBytes !== null) {
        const parsedSize = Number(body.sizeBytes);
        if (Number.isFinite(parsedSize) && parsedSize > 0) {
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
        return NextResponse.json({ success: false, message: 'Choose a video from your gallery or camera.' }, { status: 400 });
      }
      if (!title) {
        return NextResponse.json({ success: false, message: 'Add a caption' }, { status: 400 });
      }

      const mimeType = coerceVideoMime(file);
      if (!mimeType.startsWith('video/')) {
        return NextResponse.json({ success: false, message: 'Choose an MP4, WebM, or MOV video file.' }, { status: 400 });
      }

      const buffer = Buffer.from(await file.arrayBuffer());
      originalSizeBytes = buffer.length;

      // Try Supabase Storage original bucket path first if configured with service role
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
            filename: file.name || 'reel.mp4',
            mimeType,
          });
          videoUrl = await uploadStorageObject({
            path: storagePath,
            body: buffer,
            contentType: mimeType,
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
          const validation = storageService.validatePortfolioMedia(buffer.length, mimeType, 'VIDEO');
          if (!validation.valid) {
            return NextResponse.json({ success: false, message: validation.error }, { status: 400 });
          }
          const stored = await storageService.saveFile(buffer, file.name || 'reel.mp4', mimeType, 'reels');
          videoUrl = stored.url;
        } catch (err: any) {
          console.warn('[reels] disk save failed:', err?.message);
        }
      }

      if (!videoUrl) {
        try {
          videoUrl = await saveReelBinary(reelId, buffer, mimeType, file.name || 'reel.mp4');
        } catch (err: any) {
          const msg = String(err?.message || 'Could not save video');
          const tooBig = /max_allowed_packet|ER_NET_PACKET_TOO_LARGE|too large/i.test(msg);
          return NextResponse.json(
            { success: false, message: tooBig ? 'Video too large for server. Use a shorter clip.' : msg },
            { status: tooBig ? 400 : 500 }
          );
        }
      }
    } else {
      return NextResponse.json(
        { success: false, message: 'Unsupported Content-Type. Send application/json or multipart/form-data.' },
        { status: 400 }
      );
    }

    await insertVendorReel({
      id: reelId,
      vendorId,
      userId: user.id,
      role: user.role,
      videoUrl,
      title,
      description,
      originalStoragePath,
      originalSizeBytes,
    });

    // Enqueue asynchronous background transcoding job (never blocks response)
    await enqueueReelProcessingJob({
      reelId,
      ownerType,
      ownerId,
      sourceUrl: videoUrl,
      sourceStoragePath: originalStoragePath,
    });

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
    console.error('[reels POST]', error);
    return NextResponse.json({ success: false, message: error.message || 'Could not post reel' }, { status: 500 });
  }
}
