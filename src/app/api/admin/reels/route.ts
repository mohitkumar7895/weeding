import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminRole } from '@/lib/rbac';
import { ensureOpsTables, safeSelect } from '@/lib/ensureOpsTables';
import { ensureReelsSocialTables } from '@/lib/reelsSocial';
import { buildPaginationMeta, parsePaginationParams, resolveReelRows } from '@/lib/reelsFormatter';

export async function GET(req: NextRequest) {
  const auth = await verifyAdminRole(['SUPER_ADMIN', 'ADMIN']);
  if (!auth.ok) return auth.response!;

  try {
    await Promise.all([ensureOpsTables(), ensureReelsSocialTables()]);
    const { page, limit, offset, searchParams } = parsePaginationParams(req.url, 50, 200);
    const status = searchParams.get('status');
    let whereSql = '';
    const params: any[] = [];
    if (status) {
      whereSql = ` WHERE r.status = ?`;
      params.push(status);
    }

    const [raw, countRows] = await Promise.all([
      safeSelect<any[]>(
        `SELECT r.*, v.business_name, v.city
         FROM vendor_reels r
         LEFT JOIN vendors v ON r.vendor_id = v.id
         ${whereSql}
         ORDER BY r.created_at DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      ),
      safeSelect<any[]>(
        `SELECT COUNT(*) AS total FROM vendor_reels r ${whereSql}`,
        params
      ),
    ]);

    const data = await resolveReelRows(raw);
    const pagination = buildPaginationMeta(page, limit, Number(countRows[0]?.total || data.length));
    return NextResponse.json({ success: true, data, reels: data, pagination });
  } catch (error: any) {
    return NextResponse.json({ success: true, data: [], reels: [] });
  }
}
