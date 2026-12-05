import { buildProcessedReelPrefix, createSignedReadUrl, getSupabaseConfig } from './supabaseStorage';

export type ReelProcessingStatus = 'uploaded' | 'queued' | 'processing' | 'ready' | 'failed';

export interface VideoVariants {
  '360p'?: string | null;
  '480p'?: string | null;
  '720p'?: string | null;
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}

const SIGNED_URL_CACHE = new Map<string, { url: string; expiresAt: number }>();
const SIGNED_URL_TTL_SECONDS = 3600;
const SIGNED_URL_CACHE_MS = 30 * 60 * 1000; // 30 minutes safe cache (< 1h expiry)

async function getCachedSignedReadUrl(storagePath: string): Promise<string | null> {
  const now = Date.now();
  const cached = SIGNED_URL_CACHE.get(storagePath);
  if (cached && cached.expiresAt > now) {
    return cached.url;
  }
  const signed = await createSignedReadUrl(storagePath, SIGNED_URL_TTL_SECONDS);
  if (signed) {
    if (SIGNED_URL_CACHE.size > 1000) {
      SIGNED_URL_CACHE.clear();
    }
    SIGNED_URL_CACHE.set(storagePath, { url: signed, expiresAt: now + SIGNED_URL_CACHE_MS });
  }
  return signed;
}

export function parsePaginationParams(url: string, defaultLimit = 20, maxLimit = 50) {
  const { searchParams } = new URL(url);
  const rawPage = parseInt(searchParams.get('page') || '1', 10);
  const rawLimit = parseInt(searchParams.get('limit') || String(defaultLimit), 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(maxLimit, rawLimit) : defaultLimit;
  const offset = (page - 1) * limit;
  return { page, limit, offset, searchParams };
}

export function buildPaginationMeta(page: number, limit: number, total: number): PaginationMeta {
  const safeTotal = Math.max(0, Number(total) || 0);
  const totalPages = Math.max(1, Math.ceil(safeTotal / limit) || 1);
  return {
    page,
    limit,
    total: safeTotal,
    totalPages,
    hasMore: page * limit < safeTotal,
  };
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
  if (
    normalized === 'uploaded' ||
    normalized === 'queued' ||
    normalized === 'processing' ||
    normalized === 'ready' ||
    normalized === 'failed'
  ) {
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
      const tasks: Promise<void>[] = [];

      if (item.original_storage_path) {
        tasks.push(
          getCachedSignedReadUrl(item.original_storage_path).then((signedOrig) => {
            if (signedOrig) item.video_url = signedOrig;
          })
        );
      }

      if (item.processing_status === 'ready' && item.id) {
        const prefix = buildProcessedReelPrefix(item.id);
        if (item.hls_url) {
          item.hls_url = `/api/reels/${encodeURIComponent(item.id)}/hls/master.m3u8`;
        }
        if (item.thumbnail_url) {
          tasks.push(
            getCachedSignedReadUrl(`${prefix}/thumbnail.jpg`).then((signedThumb) => {
              if (signedThumb) item.thumbnail_url = signedThumb;
            })
          );
        }
        if (item.video_variants) {
          const signedVariants: VideoVariants = { ...item.video_variants };
          for (const tier of ['360p', '480p', '720p'] as const) {
            if (item.video_variants[tier]) {
              tasks.push(
                getCachedSignedReadUrl(`${prefix}/${tier}.mp4`).then((signedVar) => {
                  if (signedVar) signedVariants[tier] = signedVar;
                })
              );
            }
          }
          item.video_variants = signedVariants;
        }
      }

      await Promise.all(tasks);
      return item;
    })
  );
}
