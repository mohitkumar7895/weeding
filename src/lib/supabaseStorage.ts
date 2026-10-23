import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import { ALLOWED_PORTFOLIO_VIDEO_MIMES, MAX_PORTFOLIO_VIDEO_SIZE } from '@/services/storageService';

let cachedClient: SupabaseClient | null = null;

export function getSupabaseConfig() {
  const url =
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    'https://nisgxjtuxpgvrlhzvfxi.supabase.co';
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    'sb_publishable_SbfCCnZaTRbjY69QOT3zhg_5DvUo4IT';
  const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'reels';

  return {
    url: url.replace(/\/$/, ''),
    key,
    bucket,
    isConfigured: Boolean(url && key),
  };
}

export function getSupabaseStorageClient(): SupabaseClient {
  if (cachedClient) return cachedClient;

  const config = getSupabaseConfig();
  if (!config.isConfigured) {
    throw new Error('Supabase storage credentials (SUPABASE_URL, SUPABASE_ANON_KEY) are not configured.');
  }

  cachedClient = createClient(config.url, config.key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  return cachedClient;
}

export interface SupabaseUploadTarget {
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
}): Promise<SupabaseUploadTarget> {
  const { filename, mimeType, sizeBytes } = params;
  const config = getSupabaseConfig();
  const normalizedMime = (mimeType || '').toLowerCase().trim();

  // Validate file size (up to 60 MB)
  if (!sizeBytes || sizeBytes <= 0) {
    throw new Error('Valid sizeBytes is required');
  }
  if (sizeBytes > MAX_PORTFOLIO_VIDEO_SIZE) {
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
    throw new Error(`File size (${sizeMb} MB) exceeds maximum allowed limit of 60 MB.`);
  }

  // Validate MIME type
  if (!ALLOWED_PORTFOLIO_VIDEO_MIMES.includes(normalizedMime)) {
    throw new Error(`Unsupported video format "${mimeType}". Allowed formats: MP4, WebM, MOV, QuickTime.`);
  }

  // Generate safe filename and path
  const ext = filename.includes('.') ? filename.substring(filename.lastIndexOf('.')).toLowerCase() : '.mp4';
  const safeExt = ['.mp4', '.webm', '.mov', '.m4v'].includes(ext) ? ext : '.mp4';
  const path = `reels/${Date.now()}_${randomUUID().replace(/-/g, '').slice(0, 10)}${safeExt}`;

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
    console.warn('[supabaseStorage] createSignedUploadUrl fallback:', err?.message);
  }

  // Fallback direct upload endpoint via Supabase Storage REST API
  if (!uploadUrl) {
    uploadUrl = `${config.url}/storage/v1/object/${config.bucket}/${path}`;
    headers['apikey'] = config.key;
    headers['Authorization'] = `Bearer ${config.key}`;
  }

  const { data: publicData } = client.storage.from(config.bucket).getPublicUrl(path);
  const fileUrl = publicData.publicUrl || `${config.url}/storage/v1/object/public/${config.bucket}/${path}`;

  return {
    uploadUrl,
    fileUrl,
    path,
    bucket: config.bucket,
    headers,
    expiresInSeconds,
    maxSizeBytes: MAX_PORTFOLIO_VIDEO_SIZE,
  };
}
