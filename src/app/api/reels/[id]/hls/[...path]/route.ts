import { NextRequest, NextResponse } from 'next/server';
import {
  buildProcessedReelPrefix,
  createSignedReadUrl,
  downloadStorageText,
  getSupabaseConfig,
} from '@/lib/supabaseStorage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function rewritePlaylistWithSignedUrls(
  playlistBody: string,
  reelId: string,
  currentDir: string,
  signSegment: (storagePath: string) => Promise<string | null>
): Promise<string> {
  const prefix = buildProcessedReelPrefix(reelId);
  const lines = playlistBody.split(/\r?\n/);
  const output: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      output.push(rawLine);
      continue;
    }

    const cleanRef = line.replace(/^\/+/, '');
    if (cleanRef.endsWith('.m3u8')) {
      const subPath = currentDir ? `${currentDir}/${cleanRef}` : cleanRef;
      output.push(`/api/reels/${encodeURIComponent(reelId)}/hls/${subPath}`);
      continue;
    }

    const storagePath = currentDir ? `${prefix}/${currentDir}/${cleanRef}` : `${prefix}/${cleanRef}`;
    const signed = await signSegment(storagePath);
    output.push(signed || line);
  }

  return output.join('\n');
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string; path: string[] }> }
) {
  try {
    const { id, path: pathParts } = await params;
    if (!id || !Array.isArray(pathParts) || pathParts.length === 0) {
      return NextResponse.json({ success: false, message: 'Invalid HLS path' }, { status: 400 });
    }

    const joined = pathParts.join('/');
    if (joined.includes('..') || !joined.endsWith('.m3u8')) {
      return NextResponse.json({ success: false, message: 'Only .m3u8 playlists are served here' }, { status: 400 });
    }

    const cfg = getSupabaseConfig();
    if (!cfg.hasServiceRole) {
      return NextResponse.json({ success: false, message: 'Storage service credentials unavailable' }, { status: 500 });
    }

    const prefix = buildProcessedReelPrefix(id);
    const storagePath = `${prefix}/${joined}`;
    const playlist = await downloadStorageText(storagePath);
    if (!playlist) {
      return NextResponse.json({ success: false, message: 'Playlist not found' }, { status: 404 });
    }

    const slashIdx = joined.lastIndexOf('/');
    const currentDir = slashIdx >= 0 ? joined.slice(0, slashIdx) : '';
    const rewritten = await rewritePlaylistWithSignedUrls(
      playlist,
      id,
      currentDir,
      (segPath) => createSignedReadUrl(segPath, 3600)
    );

    return new NextResponse(rewritten, {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'private, max-age=300',
      },
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error?.message || 'HLS playlist error' }, { status: 500 });
  }
}
