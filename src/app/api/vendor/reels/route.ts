import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getSessionUser } from '@/lib/auth';
import { vendorIdForUser, withReelsSchema } from '@/lib/reelsSocial';
import { buildPaginationMeta, parsePaginationParams, resolveReelRows } from '@/lib/reelsFormatter';
import { handleCreateReel } from '@/lib/reelsService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// GET: Fetch all reels owned by the authenticated vendor (with pagination & consistent media fields)
export async function GET(req: NextRequest) {
  try {
    // Authenticate & authorize BEFORE DB schema operations
    const user = await getSessionUser(req);
    if (!user || String(user.role || '').toUpperCase() !== 'VENDOR') {
      return NextResponse.json({ success: false, message: 'Vendor authorization required' }, { status: 403 });
    }

    const { page, limit, offset } = parsePaginationParams(req.url, 20, 50);

    const whereClause = `
      WHERE (r.author_user_id = ? OR (? <> '' AND r.vendor_id = ?))
        AND r.video_url IS NOT NULL
        AND TRIM(r.video_url) <> ''
        AND r.video_url NOT LIKE 'data:%'
        AND CHAR_LENGTH(r.video_url) > 8
        AND CHAR_LENGTH(r.video_url) < 2048
    `;

    const { rawReels, total } = await withReelsSchema(async () => {
      const vendorId = (await vendorIdForUser(user.id)) || user.vendor_id || '';
      const rows = await query<any[]>(
        `SELECT r.*,
                COALESCE(v.business_name, u.name, 'Vendor') AS author_name,
                v.business_name,
                c.name AS category,
                COALESCE(r.author_role, u.role, 'VENDOR') AS poster_role,
                COALESCE(r.author_user_id, r.vendor_id) AS profile_id
         FROM vendor_reels r
         LEFT JOIN users u ON u.id = r.author_user_id
         LEFT JOIN vendors v ON v.id = r.vendor_id
         LEFT JOIN categories c ON v.category_id = c.id
         ${whereClause}
         ORDER BY r.created_at DESC
         LIMIT ? OFFSET ?`,
        [user.id, vendorId, vendorId, limit, offset]
      );
      let cnt = rows.length;
      if (offset > 0 || rows.length === limit) {
        const countRows = await query<any[]>(
          `SELECT COUNT(*) AS total FROM vendor_reels r ${whereClause}`,
          [user.id, vendorId, vendorId]
        );
        cnt = Number(countRows[0]?.total || rows.length);
      }
      return { rawReels: rows, total: cnt };
    });

    const reels = await resolveReelRows(rawReels);
    const pagination = buildPaginationMeta(page, limit, total);
    return NextResponse.json({ success: true, reels, data: reels, pagination });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  return handleCreateReel(req, { requireVendor: true });
}
