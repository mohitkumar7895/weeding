import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { getSessionUser } from '@/lib/auth';
import { generateSupabaseUploadUrl, getSupabaseConfig } from '@/lib/supabaseStorage';
import { vendorIdForUser } from '@/lib/reelsSocial';
import { MAX_PORTFOLIO_VIDEO_SIZE } from '@/services/storageService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      return NextResponse.json(
        { success: false, code: 'AUTH_REQUIRED', message: 'Sign in to upload a reel' },
        { status: 401 }
      );
    }

    const config = getSupabaseConfig();
    if (!config.isConfigured) {
      return NextResponse.json(
        {
          success: false,
          code: 'STORAGE_NOT_CONFIGURED',
          message: 'Supabase storage is not configured. Please set SUPABASE_URL and credentials.',
        },
        { status: 500 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const { filename, mimeType, sizeBytes } = body;

    if (!filename || typeof filename !== 'string') {
      return NextResponse.json({ success: false, message: 'Filename is required' }, { status: 400 });
    }

    if (!mimeType || typeof mimeType !== 'string') {
      return NextResponse.json(
        { success: false, message: 'Video mimeType is required (e.g. video/mp4)' },
        { status: 400 }
      );
    }

    const size = Number(sizeBytes);
    if (!size || isNaN(size) || size <= 0) {
      return NextResponse.json({ success: false, message: 'Valid sizeBytes is required' }, { status: 400 });
    }

    if (size > MAX_PORTFOLIO_VIDEO_SIZE) {
      return NextResponse.json(
        {
          success: false,
          message: `Video size exceeds maximum allowed limit of 60 MB (Received: ${(size / (1024 * 1024)).toFixed(2)} MB)`,
        },
        { status: 400 }
      );
    }

    // Always derive ownership from authenticated session — never trust client-supplied vendor_id/user_id
    const isVendor = String(user.role || '').toUpperCase() === 'VENDOR';
    const ownerType: 'CUSTOMER' | 'VENDOR' = isVendor ? 'VENDOR' : 'CUSTOMER';
    const ownerId = isVendor
      ? (await vendorIdForUser(user.id)) || user.vendor_id || user.id
      : user.id;

    const reelId = randomUUID();
    const target = await generateSupabaseUploadUrl({
      filename,
      mimeType,
      sizeBytes: size,
      ownerType,
      ownerId,
      reelId,
    });

    return NextResponse.json({
      success: true,
      data: {
        reelId: target.reelId,
        uploadUrl: target.uploadUrl,
        fileUrl: target.fileUrl,
        path: target.path,
        headers: target.headers,
        expiresInSeconds: target.expiresInSeconds,
        maxSizeBytes: target.maxSizeBytes,
        storageProvider: 'supabase',
      },
    });
  } catch (error: any) {
    console.error('[reels/upload-url POST]', error);
    return NextResponse.json(
      { success: false, message: error?.message || 'Could not generate upload URL' },
      { status: 500 }
    );
  }
}
