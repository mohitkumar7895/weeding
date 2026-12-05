import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getSessionUser } from '@/lib/auth';
import { enqueueReelProcessingJob, ensureReelsSocialTables, vendorIdForUser } from '@/lib/reelsSocial';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      return NextResponse.json({ success: false, message: 'Authentication required' }, { status: 401 });
    }
    await ensureReelsSocialTables();

    const { id } = await params;
    const rows = await query<any[]>(
      `SELECT id, vendor_id, author_user_id, author_role, video_url, original_storage_path
       FROM vendor_reels WHERE id = ? LIMIT 1`,
      [id]
    );
    const reel = rows[0];
    if (!reel) {
      return NextResponse.json({ success: false, message: 'Reel not found' }, { status: 404 });
    }

    const isAdmin = user.role === 'SUPER_ADMIN' || user.role === 'ADMIN';
    const userVendorId = user.vendor_id || (user.role === 'VENDOR' ? await vendorIdForUser(user.id) : null);
    const isOwner =
      (reel.author_user_id && reel.author_user_id === user.id) ||
      (reel.vendor_id && userVendorId && reel.vendor_id === userVendorId);

    if (!isAdmin && !isOwner) {
      return NextResponse.json({ success: false, message: 'Not authorized to reprocess this reel' }, { status: 403 });
    }

    const ownerType: 'CUSTOMER' | 'VENDOR' = reel.vendor_id || reel.author_role === 'VENDOR' ? 'VENDOR' : 'CUSTOMER';
    const ownerId = reel.vendor_id || reel.author_user_id || user.id;

    await query(
      `UPDATE vendor_reels
       SET processing_status = 'uploaded', processing_error = NULL
       WHERE id = ?`,
      [id]
    );

    const updated: any = await query(
      `UPDATE reel_processing_jobs
       SET status = 'queued', attempts = 0, next_retry_at = NULL, locked_by = NULL, locked_at = NULL, last_error = NULL
       WHERE reel_id = ?`,
      [id]
    );

    if (!updated?.affectedRows) {
      await enqueueReelProcessingJob({
        reelId: id,
        ownerType,
        ownerId,
        sourceUrl: reel.video_url,
        sourceStoragePath: reel.original_storage_path,
      });
    }

    await query(
      `UPDATE vendor_reels SET processing_status = 'queued', processing_error = NULL WHERE id = ?`,
      [id]
    );

    return NextResponse.json({ success: true, processing_status: 'queued' });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message || 'Could not reprocess reel' }, { status: 500 });
  }
}
