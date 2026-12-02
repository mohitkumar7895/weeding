import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getSessionUser } from '@/lib/auth';
import { ensureReelsSocialTables, vendorIdForUser } from '@/lib/reelsSocial';
import { storageService } from '@/services/storageService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await ensureReelsSocialTables();
    const user = await getSessionUser(req);
    if (!user) {
      return NextResponse.json({ success: false, message: 'Authentication required' }, { status: 401 });
    }

    const { id } = await params;
    const rows = await query<any[]>(
      `SELECT id, vendor_id, author_user_id, video_url FROM vendor_reels WHERE id = ? LIMIT 1`,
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
      return NextResponse.json({ success: false, message: 'Not authorized to delete this reel' }, { status: 403 });
    }

    await Promise.allSettled([
      query(`DELETE FROM reel_likes WHERE reel_id = ?`, [id]),
      query(`DELETE FROM reel_comments WHERE reel_id = ?`, [id]),
      query(`DELETE FROM reel_shares WHERE reel_id = ?`, [id]),
      query(`DELETE FROM reel_saves WHERE reel_id = ?`, [id]),
      query(`DELETE FROM reel_files WHERE reel_id = ?`, [id]),
    ]);

    await query(`DELETE FROM vendor_reels WHERE id = ?`, [id]);

    if (typeof reel.video_url === 'string' && reel.video_url.startsWith('/uploads/')) {
      await storageService.deleteFile(reel.video_url);
    }

    return NextResponse.json({ success: true, message: 'Reel deleted' });
  } catch (error: any) {
    console.error('[reels DELETE]', error);
    return NextResponse.json({ success: false, message: error.message || 'Could not delete reel' }, { status: 500 });
  }
}
