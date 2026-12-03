import { createSignedReadUrl, getSupabaseConfig } from './supabaseStorage';

export type ReelProcessingStatus = 'uploaded' | 'processing' | 'ready' | 'failed';

export interface VideoVariants {
  '360p'?: string | null;
  '480p'?: string | null;
  '720p'?: string | null;
}

export function parseVideoVariants(raw: unknown): VideoVariants | null {
  if (!raw) return null;
  let obj: any = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;

  const variants: VideoVariants = {};
  for (const key of ['360p', '480p', '720p'] as const) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      variants[key] = obj[key].trim();
    }
  }
  return Object.keys(variants).length > 0 ? variants : null;
}

export function normalizeProcessingStatus(
  status?: string | null,
  hlsUrl?: string | null
): ReelProcessingStatus {
  const normalized = String(status || '').trim().toLowerCase();
  if (normalized === 'uploaded' || normalized === 'processing' || normalized === 'ready' || normalized === 'failed') {
    return normalized;
  }
  if (hlsUrl && String(hlsUrl).trim()) {
    return 'ready';
  }
  return 'uploaded';
}

export function formatReelRow<T extends Record<string, any>>(row: T): T & {
  video_url: string;
  hls_url: string | null;
  thumbnail_url: string;
  video_variants: VideoVariants | null;
  processing_status: ReelProcessingStatus;
} {
  const { video_variants_json, ...rest } = row;
  const videoVariants = parseVideoVariants(video_variants_json ?? row.video_variants);
  const hlsUrl = typeof row.hls_url === 'string' && row.hls_url.trim() ? row.hls_url.trim() : null;
  const thumbnailUrl = typeof row.thumbnail_url === 'string' ? row.thumbnail_url.trim() : '';
  const processingStatus = normalizeProcessingStatus(row.processing_status, hlsUrl);

  return {
    ...(rest as T),
    video_url: String(row.video_url || ''),
    hls_url: hlsUrl,
    thumbnail_url: thumbnailUrl,
    video_variants: videoVariants,
    processing_status: processingStatus,
  };
}

export async function resolveReelRows<T extends Record<string, any>>(rows: T[]) {
  const formatted = rows.map((r) => formatReelRow(r));
  const config = getSupabaseConfig();
  if (!config.isPrivateReels || !config.isConfigured) {
    return formatted;
  }

  return Promise.all(
    formatted.map(async (item: any) => {
      if (item.original_storage_path) {
        const signed = await createSignedReadUrl(item.original_storage_path, 3600);
        if (signed) {
          item.video_url = signed;
        }
      }
      return item;
    })
  );
}
