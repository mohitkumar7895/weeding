-- Supabase Storage Bucket & Policy Reference for WedWithMe Reels
-- Uses the single existing bucket: `reels` (no duplicate buckets required)
-- Folder layout inside `reels`:
--   reels-original/customer/{user_id}/{reel_id}.{ext}
--   reels-original/vendor/{vendor_id}/{reel_id}.{ext}
--   reels-processed/{reel_id}/master.m3u8
--   reels-processed/{reel_id}/thumbnail.jpg
--   reels-processed/{reel_id}/360p.mp4
--   reels-processed/{reel_id}/480p.mp4
--   reels-processed/{reel_id}/720p.mp4
--   reels-processed/{reel_id}/360p/index.m3u8 + seg_XXX.ts
--   reels-processed/{reel_id}/480p/index.m3u8 + seg_XXX.ts
--   reels-processed/{reel_id}/720p/index.m3u8 + seg_XXX.ts

-- 1. Ensure `reels` bucket exists (public = true for CDN delivery of `reels-processed/`
--    OR public = false if using signed URLs via backend):
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'reels',
  'reels',
  true,
  62914560, -- 60 MB
  ARRAY['video/mp4', 'video/webm', 'video/quicktime', 'application/vnd.apple.mpegurl', 'video/mp2t', 'image/jpeg']
)
ON CONFLICT (id) DO UPDATE SET
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- 2. Public read access for processed HLS/MP4/thumbnails (CDN cacheable).
--    If keeping `reels-original/` private, keep bucket `public = false` or restrict SELECT to `reels-processed/%`.
DROP POLICY IF EXISTS "Public read processed reels" ON storage.objects;
CREATE POLICY "Public read processed reels"
ON storage.objects FOR SELECT
USING (
  bucket_id = 'reels'
  AND name LIKE 'reels-processed/%'
);

-- 3. Service role (backend & transcoder worker) bypasses RLS automatically;
--    never expose SUPABASE_SERVICE_ROLE_KEY to Flutter or browser clients.
--    Clients upload strictly using short-lived signed upload URLs issued by POST /api/reels/upload-url.
