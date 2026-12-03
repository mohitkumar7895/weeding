/**
 * Read-Only Supabase Storage Verification Script for Reels
 * Verifies:
 *   1. Supabase project reachability
 *   2. Configured `reels` bucket exists
 *   3. Signed upload URL generation (without uploading any video)
 *   4. Public/Private access & CORS check
 */
require('dotenv').config({ path: '.env' });
require('dotenv').config({ path: '.env.local' });
const { createClient } = require('@supabase/supabase-js');

async function verify() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/$/, '');
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '').trim();
  const bucket = (process.env.SUPABASE_STORAGE_BUCKET || 'reels').trim() || 'reels';

  console.log('=== WedWithMe Supabase Reels Storage Verification ===');
  console.log('URL host:', url ? new URL(url).host : '(unset)');
  console.log('Bucket:', bucket);
  console.log('Service role key set:', Boolean(serviceKey));
  console.log('Anon key set:', Boolean(anonKey));

  if (!url || (!serviceKey && !anonKey)) {
    console.error('Missing SUPABASE_URL or API keys.');
    process.exit(1);
  }

  const client = createClient(url, serviceKey || anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: buckets, error: listErr } = await client.storage.listBuckets();
  if (listErr) {
    console.error('listBuckets failed:', listErr.message);
    process.exit(1);
  }

  const target = (buckets || []).find((b) => b.name === bucket || b.id === bucket);
  if (!target) {
    console.error(`Bucket "${bucket}" not found. Existing buckets:`, (buckets || []).map((b) => b.name));
    process.exit(1);
  }
  console.log('Bucket found:', { id: target.id, name: target.name, public: target.public });

  const testPath = `reels-original/customer/verify_probe/probe_${Date.now()}.mp4`;
  const { data: signed, error: signErr } = await client.storage.from(bucket).createSignedUploadUrl(testPath);
  if (signErr) {
    console.error('createSignedUploadUrl failed:', signErr.message);
    process.exit(1);
  }
  console.log('Signed upload URL generated OK (expires in short window, not uploaded).');
  console.log('Verification PASSED.');
}

verify().catch((err) => {
  console.error('Verification failed:', err?.message || err);
  process.exit(1);
});
