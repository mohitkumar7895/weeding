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
  token: string;
  tusUrl: string;
  tusHeaders: Record<string, string>;
  tusMetadata: {
    bucketName: string;
    objectName: string;
    contentType: string;
    cacheControl: string;
  };
  headers: Record<string, string>;
  expiresInSeconds: number;
  maxSizeBytes: number;
}

export class SupabaseStorageError extends Error {
  code: string;
  status: number;
  constructor(message: string, code = 'STORAGE_ERROR', status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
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
    throw new SupabaseStorageError(
      'Supabase storage credentials are not configured.',
      'STORAGE_NOT_CONFIGURED',
      500
    );
  }
  const normalizedMime = (mimeType || '').toLowerCase().trim();

  if (!sizeBytes || sizeBytes <= 0) {
    throw new SupabaseStorageError('Valid sizeBytes is required', 'INVALID_SIZE', 400);
  }
  if (sizeBytes > MAX_PORTFOLIO_VIDEO_SIZE) {
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
    throw new SupabaseStorageError(
      `File size (${sizeMb} MB) exceeds maximum allowed limit of 60 MB.`,
      'FILE_TOO_LARGE',
      400
    );
  }
  if (!ALLOWED_PORTFOLIO_VIDEO_MIMES.includes(normalizedMime)) {
    throw new SupabaseStorageError(
      `Unsupported video format "${mimeType}". Allowed formats: MP4, WebM, MOV, QuickTime.`,
      'UNSUPPORTED_MIME',
      400
    );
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
  const expiresInSeconds = 7200; // Supabase signed upload URLs stay valid for 2 hours

  const headers: Record<string, string> = {
    'Content-Type': normalizedMime,
    'x-upsert': 'true',
    'cache-control': 'max-age=31536000',
  };

  let uploadUrl = '';
  let token = '';
  let signedErrorMessage = '';

  try {
    const { data, error } = await client.storage
      .from(config.bucket)
      .createSignedUploadUrl(path, { upsert: true });

    if (!error && data?.signedUrl) {
      uploadUrl = data.signedUrl.startsWith('http')
        ? data.signedUrl
        : `${config.url}/storage/v1${data.signedUrl}`;
      token = String(data.token || '').trim();
      if (!token) {
        try {
          token = new URL(uploadUrl).searchParams.get('token') || '';
        } catch {}
      }
    } else if (error) {
      signedErrorMessage = error.message || 'Unknown Supabase signed upload error';
    }
  } catch (err: any) {
    signedErrorMessage = err?.message || 'Failed reaching Supabase Storage';
  }

  // Never mask dead hostnames / DNS NXDOMAIN / failed signed upload creation with a bogus 200 OK URL.
  if (!uploadUrl || !token) {
    const hostUnreachable = /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|getaddrinfo|network/i.test(
      signedErrorMessage
    );
    throw new SupabaseStorageError(
      hostUnreachable
        ? `Supabase storage endpoint (${config.url}) is unreachable: ${signedErrorMessage}. Check SUPABASE_URL in production environment.`
        : `Could not generate Supabase signed upload URL: ${signedErrorMessage || 'missing token'}.`,
      hostUnreachable ? 'STORAGE_UNREACHABLE' : 'SIGNED_UPLOAD_FAILED',
      502
    );
  }

  const fileUrl = getPublicStorageUrl(path);
  const tusUrl = `${config.url}/storage/v1/upload/resumable`;
  const tusHeaders: Record<string, string> = {
    'x-signature': token,
    'x-upsert': 'true',
  };

  return {
    reelId,
    uploadUrl,
    fileUrl,
    path,
    bucket: config.bucket,
    token,
    tusUrl,
    tusHeaders,
    tusMetadata: {
      bucketName: config.bucket,
      objectName: path,
      contentType: normalizedMime,
      cacheControl: '31536000',
    },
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
