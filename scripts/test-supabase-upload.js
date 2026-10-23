require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

async function testSupabase() {
  const url = process.env.SUPABASE_URL || 'https://nisgxjtuxpgvrlhzvfxi.supabase.co';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || 'sb_publishable_SbfCCnZaTRbjY69QOT3zhg_5DvUo4IT';
  const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'reels';

  console.log('Testing Supabase Storage Connection...');
  console.log('URL:', url);
  console.log('Key type:', key.startsWith('sb_secret') || key.startsWith('eyJ') ? 'Secret / Service Key' : 'Publishable Key');
  console.log('Target Bucket:', bucket);

  const supabase = createClient(url, key);

  // 1. Check existing buckets
  const { data: buckets, error: listError } = await supabase.storage.listBuckets();
  if (listError) {
    console.error('❌ Failed to list buckets:', listError.message);
  } else {
    console.log('✅ Connected successfully! Existing buckets:', buckets.map(b => b.name));
    const exists = buckets.some(b => b.name === bucket);
    if (!exists) {
      console.log(`⚠️ Bucket "${bucket}" does not exist yet.`);
    } else {
      console.log(`✅ Bucket "${bucket}" exists!`);
    }
  }

  // 2. Try creating signed upload URL
  console.log('\nTesting createSignedUploadUrl...');
  const testFileName = `test_${Date.now()}.mp4`;
  const { data: signed, error: signError } = await supabase.storage.from(bucket).createSignedUploadUrl(`reels/${testFileName}`);
  if (signError) {
    console.error('❌ Signed upload URL failed:', signError.message);
    if (signError.message.includes('not found') || signError.message.includes('NoSuchBucket')) {
      console.log('👉 Reason: The bucket "reels" has not been created yet in Supabase Dashboard.');
    } else if (signError.message.includes('policy') || signError.message.includes('row-level')) {
      console.log('👉 Reason: Need to create a Public bucket or provide the "service_role" secret key.');
    }
  } else {
    console.log('✅ Signed upload URL generated successfully!');
    console.log('Upload URL:', signed.signedUrl);
  }
}

testSupabase();
