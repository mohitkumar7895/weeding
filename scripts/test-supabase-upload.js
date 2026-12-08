/**
 * Supabase Storage Upload & TUS Resumable Verification Script
 * Loads .env and .env.local and verifies:
 *   1. DNS resolution for SUPABASE_URL
 *   2. Bucket existence and createSignedUploadUrl
 *   3. Direct HTTP PUT upload to the signed upload URL
 *   4. TUS resumable upload (POST create + PATCH chunk) using x-signature token
 *   5. Read access + cleanup of temporary objects
 */
const dns = require('dns').promises;
const { createClient } = require('@supabase/supabase-js');
require('dotenv').config({ path: '.env' });
require('dotenv').config({ path: '.env.local' });

function encodeTusMetadata(meta) {
  return Object.entries(meta)
    .map(([k, v]) => `${k} ${Buffer.from(String(v), 'utf8').toString('base64')}`)
    .join(',');
}

async function testSupabase() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/$/, '');
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  const bucket = (process.env.SUPABASE_STORAGE_BUCKET || 'reels').trim() || 'reels';

  if (!url || !key) {
    console.error('❌ SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_ANON_KEY) must be set in .env / .env.local.');
    process.exit(1);
  }

  console.log('Testing Supabase Storage Connection...');
  console.log('URL:', url);
  console.log('Key type:', process.env.SUPABASE_SERVICE_ROLE_KEY ? 'Secret / Service Role Key' : 'Publishable / Anon Key');
  console.log('Target Bucket:', bucket);

  const hostname = new URL(url).hostname;
  try {
    const resolved = await dns.lookup(hostname);
    console.log(`✅ DNS resolved ${hostname} -> ${resolved.address}`);
  } catch (err) {
    console.error(`❌ DNS lookup failed for ${hostname}: ${err.message}`);
    process.exit(1);
  }

  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 1. Check existing buckets
  const { data: buckets, error: listError } = await supabase.storage.listBuckets();
  if (listError) {
    console.error('❌ Failed to list buckets:', listError.message);
    process.exit(1);
  }
  console.log('✅ Connected successfully! Existing buckets:', buckets.map((b) => b.name));
  if (!buckets.some((b) => b.name === bucket)) {
    console.error(`❌ Bucket "${bucket}" does not exist yet.`);
    process.exit(1);
  }
  console.log(`✅ Bucket "${bucket}" exists!`);

  const sampleMp4Header = Buffer.from('000000206674797069736f6d0000020069736f6d69736f32', 'hex');
  const createdPaths = [];

  try {
    // 2. Test createSignedUploadUrl + HTTP PUT
    const putPath = `reels-original/healthcheck/put_${Date.now()}.mp4`;
    const { data: signed, error: signError } = await supabase.storage
      .from(bucket)
      .createSignedUploadUrl(putPath, { upsert: true });

    if (signError || !signed?.signedUrl) {
      throw new Error(`createSignedUploadUrl failed: ${signError?.message || 'missing signedUrl'}`);
    }
    console.log('✅ Signed upload URL generated!');

    const putRes = await fetch(signed.signedUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'video/mp4',
        'x-upsert': 'true',
        'cache-control': 'max-age=31536000',
      },
      body: sampleMp4Header,
    });
    if (!putRes.ok) {
      throw new Error(`HTTP PUT failed (${putRes.status}): ${await putRes.text()}`);
    }
    createdPaths.push(putPath);
    console.log('✅ Direct PUT upload succeeded:', putRes.status);

    // 3. Test TUS resumable upload (POST creation + PATCH bytes) using x-signature token
    const tusPath = `reels-original/healthcheck/tus_${Date.now()}.mp4`;
    const { data: tusSigned, error: tusSignErr } = await supabase.storage
      .from(bucket)
      .createSignedUploadUrl(tusPath, { upsert: true });
    if (tusSignErr || !tusSigned?.token) {
      throw new Error(`Signed token for TUS failed: ${tusSignErr?.message || 'missing token'}`);
    }

    const tusEndpoint = `${url}/storage/v1/upload/resumable`;
    const createRes = await fetch(tusEndpoint, {
      method: 'POST',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(sampleMp4Header.length),
        'x-signature': tusSigned.token,
        'x-upsert': 'true',
        'Upload-Metadata': encodeTusMetadata({
          bucketName: bucket,
          objectName: tusPath,
          contentType: 'video/mp4',
          cacheControl: '31536000',
        }),
      },
    });
    if (!createRes.ok) {
      throw new Error(`TUS POST creation failed (${createRes.status}): ${await createRes.text()}`);
    }
    const location = createRes.headers.get('location');
    if (!location) {
      throw new Error('TUS POST response missing Location header');
    }
    const patchUrl = location.startsWith('http') ? location : `${url}${location}`;
    const patchRes = await fetch(patchUrl, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
        'x-signature': tusSigned.token,
      },
      body: sampleMp4Header,
    });
    if (!patchRes.ok) {
      throw new Error(`TUS PATCH upload failed (${patchRes.status}): ${await patchRes.text()}`);
    }
    createdPaths.push(tusPath);
    console.log('✅ TUS resumable upload succeeded (POST + PATCH):', patchRes.status);

    // 4. Verify signed read access
    const { data: readData, error: readErr } = await supabase.storage
      .from(bucket)
      .createSignedUrl(putPath, 60);
    if (readErr || !readData?.signedUrl) {
      throw new Error(`createSignedUrl failed: ${readErr?.message || 'missing signedUrl'}`);
    }
    const readRes = await fetch(readData.signedUrl);
    if (!readRes.ok) {
      throw new Error(`Signed read failed (${readRes.status})`);
    }
    console.log('✅ Signed read URL verified:', readRes.status);
  } finally {
    if (createdPaths.length > 0 && process.env.SUPABASE_SERVICE_ROLE_KEY) {
      await supabase.storage.from(bucket).remove(createdPaths).catch(() => {});
      console.log(`🧹 Cleaned up ${createdPaths.length} temporary test object(s).`);
    }
  }
}

testSupabase().catch((err) => {
  console.error('❌ Verification failed:', err?.message || err);
  process.exit(1);
});
