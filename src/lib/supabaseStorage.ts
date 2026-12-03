import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import { ALLOWED_PORTFOLIO_VIDEO_MIMES, MAX_PORTFOLIO_VIDEO_SIZE } from '@/services/storageService';

let cachedAdminClient: SupabaseClient | null = null;
let cachedPublicClient: SupabaseClient | null = null;

export function getSupabaseConfig() {
  const url = (
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    ''
  )
    .trim()
    .replace(/\/$/, '');

  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anonKey = (
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    ''
  ).trim();

  const bucket = (process.env.SUPABASE_STORAGE_BUCKET || 'reels').trim() || 'reels';
  const isPrivateReels = process.env.SUPABASE_REELS_PRIVATE === 'true';

  return {
    url,
    serviceRoleKey,
    anonKey,
    bucket,
    isPrivateReels,
    isConfigured: Boolean(url && (serviceRoleKey || anonKey)),
    hasServiceRole: Boolean(url && serviceRoleKey),
  };
}

export function getSupabaseStorageClient(): SupabaseClient {
  const config = getSupabaseConfig();
  if (!config.isConfigured) {
    throw new Error('Supabase storage credentials (SUPABASE_URL and key) are not configured.');
  }
  if (config.serviceRoleKey) {
    if (cachedAdminClient) return cachedAdminClient;
    cachedAdminClient = createClient(config.url, config.serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    return cachedAdminClient;
  }
  if (cachedPublicClient) return cachedPublicClient;
  cachedPublicClient = createClient(config.url, config.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedPublicClient;
}

export function sanitizePathSegment(value: string): string {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
}

export function safeVideoExtension(filename: string, mimeType?: string): string {
  const ext = filename.includes('.') ? filename.substring(filename.lastIndexOf('.')).toLowerCase() : '';
  if (['.mp4', '.webm', '.mov', '.m4v'].includes(ext)) return ext;
  const mime = (mimeType || '').toLowerCase();
  if (mime === 'video/webm') return '.webm';
  if (mime === 'video/quicktime' || mime === 'video/x-quicktime') return '.mov';
  return '.mp4';
}

export function buildOriginalReelPath(params: {
  ownerType: 'CUSTOMER' | 'VENDOR';
  ownerId: string;
  reelId: string;
  filename: string;
  mimeType?: string;
}): string {
  const folder = params.ownerType === 'VENDOR' ? 'vendor' : 'customer';
  const safeOwner = sanitizePathSegment(params.ownerId) || 'unknown';
  const safeReel = sanitizePathSegment(params.reelId) || randomUUID();
  const ext = safeVideoExtension(params.filename, params.mimeType);
  return `reels-original/${folder}/${safeOwner}/${safeReel}${ext}`;
}

export function buildProcessedReelPrefix(reelId: string): string {
  const safeReel = sanitizePathSegment(reelId);
  return `reels-processed/${safeReel}`;
}

export function isValidOriginalPathForOwner(
  storagePath: string,
  ownerType: 'CUSTOMER' | 'VENDOR',
  ownerId: string
): boolean {
  if (!storagePath || storagePath.includes('..')) return false;
  const folder = ownerType === 'VENDOR' ? 'vendor' : 'customer';
  const safeOwner = sanitizePathSegment(ownerId);
  if (!safeOwner) return false;
  return storagePath.startsWith(`reels-original/${folder}/${safeOwner}/`);
}

export interface SupabaseUploadTarget {
  reelId: string;
  uploadUrl: string;
  fileUrl: string;
  path: string;
  bucket: string;
  headers: Record<string, string>;
  expiresInSeconds: number;
  maxSizeBytes: number;
}

export async function generateSupabaseUploadUrl(params: {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  ownerType?: 'CUSTOMER' | 'VENDOR';
  ownerId?: string;
  reelId?: string;
}): Promise<SupabaseUploadTarget> {
  const { filename, mimeType, sizeBytes } = params;
  const config = getSupabaseConfig();
  if (!config.isConfigured) {
    throw new Error('Supabase storage credentials are not configured.');
  }
  const normalizedMime = (mimeType || '').toLowerCase().trim();

  if (!sizeBytes || sizeBytes <= 0) {
    throw new Error('Valid sizeBytes is required');
  }
  if (sizeBytes > MAX_PORTFOLIO_VIDEO_SIZE) {
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
    throw new Error(`File size (${sizeMb} MB) exceeds maximum allowed limit of 60 MB.`);
  }
  if (!ALLOWED_PORTFOLIO_VIDEO_MIMES.includes(normalizedMime)) {
    throw new Error(`Unsupported video format "${mimeType}". Allowed formats: MP4, WebM, MOV, QuickTime.`);
  }

  const reelId = sanitizePathSegment(params.reelId || '') || randomUUID();
  const ownerType = params.ownerType === 'VENDOR' ? 'VENDOR' : 'CUSTOMER';
  const ownerId = sanitizePathSegment(params.ownerId || '') || 'anonymous';

  const path = buildOriginalReelPath({
    ownerType,
    ownerId,
    reelId,
    filename,
    mimeType: normalizedMime,
  });

  const client = getSupabaseStorageClient();
  const expiresInSeconds = 900; // 15 mins

  let uploadUrl = '';
  const headers: Record<string, string> = {
    'Content-Type': normalizedMime,
  };

  try {
    const { data, error } = await client.storage
      .from(config.bucket)
      .createSignedUploadUrl(path);

    if (!error && data?.signedUrl) {
      uploadUrl = data.signedUrl.startsWith('http')
        ? data.signedUrl
        : `${config.url}/storage/v1${data.signedUrl}`;
    }
  } catch (err: any) {
    console.warn('[supabaseStorage] createSignedUploadUrl failed:', err?.message);
  }

  // Never expose SUPABASE_SERVICE_ROLE_KEY to clients; only allow anonKey fallback if signed upload is unavailable
  if (!uploadUrl) {
    if (!config.anonKey) {
      throw new Error('Could not generate signed upload URL for storage.');
    }
    uploadUrl = `${config.url}/storage/v1/object/${config.bucket}/${path}`;
    headers['apikey'] = config.anonKey;
    headers['Authorization'] = `Bearer ${config.anonKey}`;
  }

  const fileUrl = getPublicStorageUrl(path);

  return {
    reelId,
    uploadUrl,
    fileUrl,
    path,
    bucket: config.bucket,
    headers,
    expiresInSeconds,
    maxSizeBytes: MAX_PORTFOLIO_VIDEO_SIZE,
  };
}

export function getPublicStorageUrl(path: string): string {
  const config = getSupabaseConfig();
  if (!config.url) return path;
  const cleanPath = path.replace(/^\/+/, '');
  return `${config.url}/storage/v1/object/public/${config.bucket}/${cleanPath}`;
}

export async function createSignedReadUrl(
  path: string,
  expiresInSeconds = 3600
): Promise<string | null> {
  const config = getSupabaseConfig();
  if (!config.isConfigured || !path) return null;
  try {
    const client = getSupabaseStorageClient();
    const { data, error } = await client.storage
      .from(config.bucket)
      .createSignedUrl(path.replace(/^\/+/, ''), expiresInSeconds);
    if (error || !data?.signedUrl) return null;
    return data.signedUrl.startsWith('http')
      ? data.signedUrl
      : `${config.url}/storage/v1${data.signedUrl}`;
  } catch {
    return null;
  }
}

export async function uploadStorageObject(params: {
  path: string;
  body: Buffer | Uint8Array;
  contentType: string;
  cacheControlSeconds?: number;
  upsert?: boolean;
}): Promise<string> {
  const config = getSupabaseConfig();
  if (!config.hasServiceRole) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is required for server/worker uploads.');
  }
  const client = getSupabaseStorageClient();
  const cleanPath = params.path.replace(/^\/+/, '');
  const { error } = await client.storage.from(config.bucket).upload(cleanPath, params.body, {
    contentType: params.contentType,
    cacheControl: String(params.cacheControlSeconds ?? 31536000),
    upsert: params.upsert ?? true,
  });
  if (error) {
    throw new Error(`Supabase upload failed (${cleanPath}): ${error.message}`);
  }
  return getPublicStorageUrl(cleanPath);
}

export async function deleteStorageObjects(paths: string[]): Promise<void> {
  const config = getSupabaseConfig();
  if (!config.hasServiceRole || !paths.length) return;
  try {
    const client = getSupabaseStorageClient();
    const clean = paths.map((p) => p.replace(/^\/+/, '')).filter(Boolean);
    if (clean.length > 0) {
      await client.storage.from(config.bucket).remove(clean);
    }
  } catch (err: any) {
    console.warn('[supabaseStorage] deleteStorageObjects warning:', err?.message);
  }
}

export async function deleteProcessedReelFolder(reelId: string): Promise<void> {
  const config = getSupabaseConfig();
  if (!config.hasServiceRole || !reelId) return;
  try {
    const client = getSupabaseStorageClient();
    const prefix = buildProcessedReelPrefix(reelId);
    const toRemove: string[] = [];

    const queue = [prefix];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const { data } = await client.storage.from(config.bucket).list(current, { limit: 1000 });
      if (!Array.isArray(data)) continue;
      for (const item of data) {
        const full = `${current}/${item.name}`;
        if (item.id === null) {
          queue.push(full);
        } else {
          toRemove.push(full);
        }
      }
    }

    if (toRemove.length > 0) {
      await client.storage.from(config.bucket).remove(toRemove);
    }
  } catch (err: any) {
    console.warn('[supabaseStorage] deleteProcessedReelFolder warning:', err?.message);
  }
}

export async function downloadStorageText(storagePath: string): Promise<string | null> {
  const config = getSupabaseConfig();
  if (!config.hasServiceRole || !storagePath) return null;
  try {
    const client = getSupabaseStorageClient();
    const { data, error } = await client.storage
      .from(config.bucket)
      .download(storagePath.replace(/^\/+/, ''));
    if (error || !data) return null;
    return await data.text();
  } catch {
    return null;
  }
}
