import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { ensureReelsSocialTables } from '@/lib/reelsSocial';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB chunks for instant start & fast seeking

async function getReelMeta(id: string) {
  const rows = await query<any[]>(
    `SELECT mime_type, OCTET_LENGTH(data) AS total_bytes FROM reel_files WHERE reel_id = ? LIMIT 1`,
    [id]
  );
  const row = rows[0];
  const total = Number(row?.total_bytes || 0);
  if (!row || total <= 0) return null;
  return {
    mimeType: row.mime_type || 'video/mp4',
    total,
  };
}

export async function HEAD(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await ensureReelsSocialTables();
    const { id } = await params;
    const meta = await getReelMeta(id);
    if (!meta) {
      return new NextResponse(null, { status: 404 });
    }
    return new NextResponse(null, {
      status: 200,
      headers: {
        'Content-Type': meta.mimeType,
        'Content-Length': String(meta.total),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await ensureReelsSocialTables();
    const { id } = await params;
    const meta = await getReelMeta(id);
    if (!meta) {
      return NextResponse.json({ success: false, message: 'Video not found' }, { status: 404 });
    }

    const { mimeType, total } = meta;
    const rangeHeader = req.headers.get('range');

    if (rangeHeader) {
      const match = /bytes=(\d*)-(\d*)/i.exec(rangeHeader.trim());
      if (!match) {
        return new NextResponse(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${total}` },
        });
      }

      let start: number;
      let end: number;

      if (match[1] === '' && match[2] !== '') {
        const suffixLen = parseInt(match[2], 10);
        start = Math.max(0, total - suffixLen);
        end = total - 1;
      } else {
        start = match[1] ? parseInt(match[1], 10) : 0;
        const requestedEnd = match[2] ? parseInt(match[2], 10) : start + MAX_CHUNK_BYTES - 1;
        end = Math.min(requestedEnd, start + MAX_CHUNK_BYTES - 1, total - 1);
      }

      if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= total || start > end) {
        return new NextResponse(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${total}` },
        });
      }

      const length = end - start + 1;
      const chunkRows = await query<any[]>(
        `SELECT SUBSTRING(data, ?, ?) AS chunk FROM reel_files WHERE reel_id = ? LIMIT 1`,
        [start + 1, length, id]
      );
      const rawChunk = chunkRows[0]?.chunk;
      if (!rawChunk) {
        return NextResponse.json({ success: false, message: 'Video chunk not found' }, { status: 404 });
      }
      const body = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);

      return new NextResponse(new Uint8Array(body), {
        status: 206,
        headers: {
          'Content-Type': mimeType,
          'Content-Range': `bytes ${start}-${start + body.length - 1}/${total}`,
          'Content-Length': String(body.length),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
      });
    }

    const rows = await query<any[]>(
      `SELECT data FROM reel_files WHERE reel_id = ? LIMIT 1`,
      [id]
    );
    const file = rows[0];
    if (!file?.data) {
      return NextResponse.json({ success: false, message: 'Video not found' }, { status: 404 });
    }
    const body = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
    return new NextResponse(new Uint8Array(body), {
      headers: {
        'Content-Type': mimeType,
        'Content-Length': String(body.length),
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Accept-Ranges': 'bytes',
      },
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
