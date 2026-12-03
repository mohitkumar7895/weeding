import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { ensureReelsSocialTables } from '@/lib/reelsSocial';
import { buildPaginationMeta, parsePaginationParams, resolveReelRows } from '@/lib/reelsFormatter';

export async function GET(req: NextRequest) {
  try {
    await ensureReelsSocialTables();
    const { page, limit, offset } = parsePaginationParams(req.url, 20, 50);
    const whereClause = `
      WHERE (r.status = 'APPROVED' OR r.is_approved = TRUE OR r.status IS NULL)
        AND r.video_url IS NOT NULL
        AND TRIM(r.video_url) <> ''
        AND r.video_url NOT LIKE 'data:%'
        AND CHAR_LENGTH(r.video_url) < 2048
    `;
    const [rawReels, countRows] = await Promise.all([
      query<any[]>(
        `SELECT r.id, r.vendor_id, r.author_user_id, r.author_role, r.video_url, r.thumbnail_url,
                r.hls_url, r.video_variants_json, r.processing_status, r.original_storage_path,
                r.duration_seconds, r.width, r.height,
                r.title, r.description, r.created_at,
                r.likes_count, r.comments_count, r.shares_count, COALESCE(r.saves_count, 0) AS saves_count,
                COALESCE(v.business_name, u.name) AS business_name,
                COALESCE(v.business_name, u.name, 'WedWithMe') AS author_name,
                COALESCE(c.name, r.author_role, 'Member') AS category,
                v.city
         FROM vendor_reels r
         LEFT JOIN vendors v ON r.vendor_id = v.id
         LEFT JOIN users u ON u.id = r.author_user_id
         LEFT JOIN categories c ON v.category_id = c.id
         ${whereClause}
         ORDER BY r.created_at DESC
         LIMIT ? OFFSET ?`,
        [limit, offset]
      ),
      query<any[]>(`SELECT COUNT(*) AS total FROM vendor_reels r ${whereClause}`),
    ]);
    const reels = await resolveReelRows(rawReels);
    const pagination = buildPaginationMeta(page, limit, Number(countRows[0]?.total || 0));
    return NextResponse.json({ success: true, reels, data: reels, pagination });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: 'Failed to load reels feed', reels: [] }, { status: 500 });
  }
}
