import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getSessionUser } from '@/lib/auth';
import { applyGuestCookie, reelActorId, withReelsSchema } from '@/lib/reelsSocial';
import { buildPaginationMeta, parsePaginationParams, resolveReelRows } from '@/lib/reelsFormatter';
import { handleCreateReel } from '@/lib/reelsService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function feedRows(
  viewerId: string | undefined,
  includeUserJoins: boolean,
  authorId: string | undefined,
  limit: number,
  offset: number
) {
  const extraJoin =
    includeUserJoins && viewerId
      ? `LEFT JOIN reel_likes rl ON rl.reel_id = r.id AND rl.user_id = ?
         LEFT JOIN reel_saves rs ON rs.reel_id = r.id AND rs.user_id = ?`
      : '';
  const extraSelect =
    includeUserJoins && viewerId
      ? `, (rl.user_id IS NOT NULL) AS liked_by_me, (rs.user_id IS NOT NULL) AS saved_by_me`
      : `, 0 AS liked_by_me, 0 AS saved_by_me`;
  const params: any[] = includeUserJoins && viewerId ? [viewerId, viewerId] : [];
  let authorWhere = '';
  if (authorId) {
    authorWhere = ` AND (r.author_user_id = ? OR r.vendor_id = ?)`;
    params.push(authorId, authorId);
  }
  const whereSql = `
     WHERE (r.status = 'APPROVED' OR r.is_approved = TRUE OR r.status IS NULL)
       AND r.video_url IS NOT NULL
       AND TRIM(r.video_url) <> ''
       AND r.video_url NOT LIKE 'data:%'
       AND CHAR_LENGTH(r.video_url) > 8
       AND CHAR_LENGTH(r.video_url) < 2048
       ${authorWhere}
  `;

  const rows = await query<any[]>(
    `SELECT
        r.id, r.vendor_id, r.author_user_id, r.author_role, r.video_url, r.thumbnail_url,
        r.hls_url, r.video_variants_json, r.processing_status, r.original_storage_path,
        r.duration_seconds, r.width, r.height, r.processed_at,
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
     ${whereSql}
     ORDER BY r.created_at DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  let total = rows.length;
  if (offset > 0 || rows.length === limit) {
    const countRows = await query<any[]>(
      `SELECT COUNT(*) AS total FROM vendor_reels r ${whereSql}`,
      authorId ? [authorId, authorId] : []
    );
    total = Number(countRows[0]?.total || rows.length);
  }

  return { rows, total };
}

export async function GET(req: NextRequest) {
  try {
    const user = await getSessionUser(req);
    const { page, limit, offset, searchParams } = parsePaginationParams(req.url, 20, 50);
    const mine = searchParams.get('mine') === '1';
    const bundle = searchParams.get('bundle') === '1';
    const authorId = searchParams.get('user') || '';

    if (mine && !bundle) {
      if (!user) {
        return NextResponse.json({ success: false, message: 'Authentication required' }, { status: 401 });
      }
      const vendorScope = user.vendor_id || user.id;
      const whereMine = `
        WHERE (r.author_user_id = ? OR r.vendor_id = ?)
          AND r.video_url IS NOT NULL
          AND TRIM(r.video_url) <> ''
          AND r.video_url NOT LIKE 'data:%'
          AND CHAR_LENGTH(r.video_url) < 2048
      `;
      const { rawRows, total } = await withReelsSchema(async () => {
        const list = await query<any[]>(
          `SELECT r.id, r.video_url, r.thumbnail_url, r.hls_url, r.video_variants_json,
                  r.processing_status, r.original_storage_path, r.duration_seconds, r.width, r.height, r.processed_at,
                  r.title, r.description, r.likes_count, r.comments_count, r.shares_count,
                  COALESCE(r.saves_count, 0) AS saves_count, r.created_at,
                  COALESCE(v.business_name, u.name) AS author_name
           FROM vendor_reels r
           LEFT JOIN users u ON u.id = r.author_user_id
           LEFT JOIN vendors v ON v.id = r.vendor_id
           ${whereMine}
           ORDER BY r.created_at DESC
           LIMIT ? OFFSET ?`,
          [user.id, vendorScope, limit, offset]
        );
        let cnt = list.length;
        if (offset > 0 || list.length === limit) {
          const countRows = await query<any[]>(
            `SELECT COUNT(*) AS total FROM vendor_reels r ${whereMine}`,
            [user.id, vendorScope]
          );
          cnt = Number(countRows[0]?.total || list.length);
        }
        return { rawRows: list, total: cnt };
      });
      const rows = await resolveReelRows(rawRows);
      const pagination = buildPaginationMeta(page, limit, total);
      return NextResponse.json({ success: true, data: rows, reels: rows, pagination });
    }

    const { actorId, setGuest, isNewGuest } = await reelActorId(req, user?.id ?? null);
    const { rows: rawReels, total } = await withReelsSchema(() =>
      feedRows(actorId, !isNewGuest, authorId || undefined, limit, offset)
    );
    const reels = await resolveReelRows(rawReels);
    const pagination = buildPaginationMeta(page, limit, total);

    if (!bundle) {
      return applyGuestCookie(NextResponse.json({ success: true, data: reels, reels, pagination }), setGuest);
    }

    let mineRows: any[] = [];
    let stats = { posted: 0, likes_received: 0, likes_given: 0 };
    if (user) {
      const [mineResult, posted, received, given] = await withReelsSchema(() =>
        Promise.all([
          query<any[]>(
            `SELECT r.id, r.video_url, r.thumbnail_url, r.hls_url, r.video_variants_json,
                    r.processing_status, r.original_storage_path, r.duration_seconds, r.width, r.height, r.processed_at,
                    r.title, r.likes_count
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
        ])
      );
      mineRows = await resolveReelRows(mineResult);
      stats = {
        posted: Number(posted[0]?.c || 0),
        likes_received: Number(received[0]?.c || 0),
        likes_given: Number(given[0]?.c || 0),
      };
    }
    return applyGuestCookie(
      NextResponse.json({ success: true, data: reels, reels, pagination, mine: mineRows, stats }),
      setGuest
    );
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message, data: [] }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  return handleCreateReel(req, { requireVendor: false });
}
