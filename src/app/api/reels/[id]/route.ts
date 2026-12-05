import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getSessionUser } from '@/lib/auth';
import { ensureReelsSocialTables, vendorIdForUser, withReelsSchema } from '@/lib/reelsSocial';
import { resolveReelRows } from '@/lib/reelsFormatter';
import { storageService } from '@/services/storageService';
import { deleteProcessedReelFolder, deleteStorageObjects } from '@/lib/supabaseStorage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const rows = await withReelsSchema(() =>
      query<any[]>(
        `SELECT r.*, COALESCE(v.business_name, u.name, 'WedWithMe') AS author_name,
                COALESCE(r.author_role, u.role, 'CUSTOMER') AS poster_role,
                COALESCE(r.author_user_id, r.vendor_id) AS profile_id
         FROM vendor_reels r
         LEFT JOIN users u ON u.id = COALESCE(r.author_user_id, r.vendor_id)
         LEFT JOIN vendors v ON v.id = r.vendor_id
         WHERE r.id = ? LIMIT 1`,
        [id]
      )
    );
    if (!rows.length) {
      return NextResponse.json({ success: false, message: 'Reel not found' }, { status: 404 });
    }
    const [reel] = await resolveReelRows(rows);
    return NextResponse.json({ success: true, reel, data: reel });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message || 'Could not load reel' }, { status: 500 });
  }
}

async function handleUpdateReel(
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
      `SELECT id, vendor_id, author_user_id FROM vendor_reels WHERE id = ? LIMIT 1`,
      [id]
    );
    const existing = rows[0];
    if (!existing) {
      return NextResponse.json({ success: false, message: 'Reel not found' }, { status: 404 });
    }

    const isAdmin = user.role === 'SUPER_ADMIN' || user.role === 'ADMIN';
    const userVendorId = user.vendor_id || (user.role === 'VENDOR' ? await vendorIdForUser(user.id) : null);
    const isOwner =
      (existing.author_user_id && existing.author_user_id === user.id) ||
      (existing.vendor_id && userVendorId && existing.vendor_id === userVendorId);

    if (!isAdmin && !isOwner) {
      return NextResponse.json({ success: false, message: 'Not authorized to update this reel' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const hasTitle = body.title !== undefined || body.caption !== undefined;
    const hasDesc = body.description !== undefined;

    if (!hasTitle && !hasDesc) {
      return NextResponse.json({ success: false, message: 'Provide title or description to update' }, { status: 400 });
    }

    const updates: string[] = [];
    const values: any[] = [];
    if (hasTitle) {
      const nextTitle = String(body.title ?? body.caption ?? '').trim();
      if (!nextTitle) {
        return NextResponse.json({ success: false, message: 'Title cannot be empty' }, { status: 400 });
      }
      updates.push('title = ?');
      values.push(nextTitle.slice(0, 180));
    }
    if (hasDesc) {
      updates.push('description = ?');
      values.push(String(body.description || '').trim());
    }

    values.push(id);
    await query(`UPDATE vendor_reels SET ${updates.join(', ')} WHERE id = ?`, values);

    const [updatedRow] = await query<any[]>(
      `SELECT r.*, COALESCE(v.business_name, u.name, 'WedWithMe') AS author_name,
              COALESCE(r.author_role, u.role, 'CUSTOMER') AS poster_role,
              COALESCE(r.author_user_id, r.vendor_id) AS profile_id
       FROM vendor_reels r
       LEFT JOIN users u ON u.id = COALESCE(r.author_user_id, r.vendor_id)
       LEFT JOIN vendors v ON v.id = r.vendor_id
       WHERE r.id = ? LIMIT 1`,
      [id]
    );
    const [reel] = updatedRow ? await resolveReelRows([updatedRow]) : [null];
    return NextResponse.json({ success: true, reel, data: reel });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message || 'Could not update reel' }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleUpdateReel(req, context);
}

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleUpdateReel(req, context);
}

export async function DELETE(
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
      `SELECT id, vendor_id, author_user_id, video_url, original_storage_path FROM vendor_reels WHERE id = ? LIMIT 1`,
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
      query(`DELETE FROM reel_processing_jobs WHERE reel_id = ?`, [id]),
    ]);

    await query(`DELETE FROM vendor_reels WHERE id = ?`, [id]);

    if (typeof reel.video_url === 'string' && reel.video_url.startsWith('/uploads/')) {
      await storageService.deleteFile(reel.video_url);
    }

    if (reel.original_storage_path) {
      await deleteStorageObjects([reel.original_storage_path]);
    }
    await deleteProcessedReelFolder(id);

    return NextResponse.json({ success: true, message: 'Reel deleted' });
  } catch (error: any) {
    console.error('[reels DELETE]', error);
    return NextResponse.json({ success: false, message: error.message || 'Could not delete reel' }, { status: 500 });
  }
}
