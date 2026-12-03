# WedWithMe – Reels Background Worker Deployment Guide

`scripts/reel-worker.js` is a standalone Node.js worker with `ffmpeg` and `ffprobe` that polls MySQL `reel_processing_jobs`, transcodes uploaded reels into 360p/480p/720p MP4s + HLS `.m3u8`/`.ts` streams + thumbnails, and uploads processed assets to Supabase Storage.

## 1. Prerequisites
1. Active Supabase project with the `reels` bucket configured using `docs/supabase-reels-storage.sql`.
2. MySQL migration applied: `npm run migrate:reels`.
3. Persistent container host (Railway, Render, Fly.io, or VPS) with Docker or Node 20 + `ffmpeg`.

## 2. Environment Variables (Worker & Vercel)
Configure on **both** Vercel and the worker host:
- `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`
- `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (server/worker only, never exposed to Flutter/browser)
- `SUPABASE_STORAGE_BUCKET=reels`
- `SUPABASE_REELS_PRIVATE=false` (set `true` if `reels` bucket is private so APIs refresh signed URLs & rewrite HLS playlists)
- Optional worker tuning:
  - `REEL_WORKER_POLL_MS=4000`
  - `REEL_FFMPEG_TIMEOUT_MS=180000`
  - `REEL_ORPHAN_MAX_AGE_HOURS=24`

## 3. Deploy Worker via Docker
```bash
docker build -f Dockerfile.worker -t wedwithme-reel-worker .
docker run -d --name wedwithme-reel-worker --restart unless-stopped --env-file .env.production wedwithme-reel-worker
```

## 4. Verify Before Testing
```bash
node scripts/verify-supabase-reels.js
```
