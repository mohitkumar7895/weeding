import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getSessionUser } from '@/lib/auth';
import { ensureReelsSocialTables, vendorIdForUser } from '@/lib/reelsSocial';
import { resolveReelRows } from '@/lib/reelsFormatter';

// GET: Fetch all reels owned by the authenticated vendor
export async function GET(req: NextRequest) {
  try {
    await ensureReelsSocialTables();
    const user = await getSessionUser(req);
    if (!user || user.role !== 'VENDOR') {
      return NextResponse.json({ success: false, message: 'Vendor authorization required' }, { status: 403 });
    }

    const vendorId = (await vendorIdForUser(user.id)) || user.vendor_id || '';
    const rawReels = await query<any[]>(
      `SELECT r.*
       FROM vendor_reels r
       WHERE r.author_user_id = ? OR (? <> '' AND r.vendor_id = ?)
       ORDER BY r.created_at DESC`,
      [user.id, vendorId, vendorId]
    );

    const reels = await resolveReelRows(rawReels);
    return NextResponse.json({ success: true, reels, data: reels });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function POST(_req: NextRequest) {
  return NextResponse.json(
    { success: false, message: 'Upload a video file from Reels studio. Video URLs are not allowed.' },
    { status: 400 }
  );
}
