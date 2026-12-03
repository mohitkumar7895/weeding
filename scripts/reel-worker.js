/**
 * Standalone Background Reel Transcoding Worker
 * Run outside Vercel serverless (e.g. VPS / Docker / Railway / Render worker):
 *   node scripts/reel-worker.js
 *   node scripts/reel-worker.js --once
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const mysql = require('mysql2/promise');
const { createClient } = require('@supabase/supabase-js');
require('dotenv').config({ path: '.env' });
require('dotenv').config({ path: '.env.local' });

const execFileAsync = promisify(execFile);

const WORKER_ID = `worker_${os.hostname()}_${process.pid}`;
const POLL_MS = parseInt(process.env.REEL_WORKER_POLL_MS || '4000', 10);
const RUN_ONCE = process.argv.includes('--once');

const QUALITY_LADDER = [
  { label: '360p', width: 360, height: 640, videoBitrate: '600k', maxrate: '750k', bufsize: '1200k', audioBitrate: '96k', bandwidth: 696000 },
  { label: '480p', width: 480, height: 854, videoBitrate: '1100k', maxrate: '1350k', bufsize: '2200k', audioBitrate: '128k', bandwidth: 1228000 },
  { label: '720p', width: 720, height: 1280, videoBitrate: '2200k', maxrate: '2600k', bufsize: '4400k', audioBitrate: '128k', bandwidth: 2328000 },
];

function getSupabaseAdmin() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/$/, '');
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const bucket = (process.env.SUPABASE_STORAGE_BUCKET || 'reels').trim() || 'reels';
  if (!url || !serviceKey) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for reel-worker.');
  }
  const client = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return { client, url, bucket };
}

async function createDbConnection() {
  return mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'wedwithme',
    port: parseInt(process.env.DB_PORT || '3306', 10),
  });
}

async function cleanupStaleTempDirs() {
  const tmpRoot = os.tmpdir();
  const entries = await fs.promises.readdir(tmpRoot).catch(() => []);
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const name of entries) {
    if (!name.startsWith('wwm-reel-')) continue;
    const full = path.join(tmpRoot, name);
    try {
      const stat = await fs.promises.stat(full);
      if (stat.mtimeMs < cutoff) {
        await fs.promises.rm(full, { recursive: true, force: true });
      }
    } catch {}
  }
}

async function claimNextJob(conn) {
  // Recover stale locks older than 15 minutes
  await conn.query(
    `UPDATE reel_processing_jobs
     SET status = 'failed', locked_by = NULL, locked_at = NULL,
         last_error = 'Recovered stale worker lock'
     WHERE status = 'processing' AND locked_at < DATE_SUB(NOW(), INTERVAL 15 MINUTE)`
  );

  const [candidates] = await conn.query(
    `SELECT * FROM reel_processing_jobs
     WHERE (status = 'queued' OR (status = 'failed' AND attempts < max_attempts))
       AND (next_retry_at IS NULL OR next_retry_at <= NOW())
     ORDER BY created_at ASC
     LIMIT 1`
  );
  if (!candidates.length) return null;

  const job = candidates[0];
  const [claimRes] = await conn.query(
    `UPDATE reel_processing_jobs
     SET status = 'processing', locked_by = ?, locked_at = NOW(), attempts = attempts + 1
     WHERE id = ? AND status IN ('queued', 'failed') AND locked_by IS NULL`,
    [WORKER_ID, job.id]
  );
  if (!claimRes.affectedRows) return null;

  await conn.query(
    `UPDATE vendor_reels SET processing_status = 'processing', processing_error = NULL WHERE id = ?`,
    [job.reel_id]
  );

  return { ...job, attempts: Number(job.attempts || 0) + 1 };
}

async function downloadSourceVideo(job, destPath, supa) {
  if (job.source_storage_path) {
    const { data, error } = await supa.client.storage
      .from(supa.bucket)
      .download(job.source_storage_path);
    if (!error && data) {
      const buf = Buffer.from(await data.arrayBuffer());
      await fs.promises.writeFile(destPath, buf);
      return buf.length;
    }
  }

  const srcUrl = String(job.source_url || '');
  if (srcUrl.startsWith('/uploads/')) {
    const localFile = path.join(process.cwd(), 'public', srcUrl.replace(/^\/+/, ''));
    const buf = await fs.promises.readFile(localFile);
    await fs.promises.writeFile(destPath, buf);
    return buf.length;
  }

  if (/^https?:\/\//i.test(srcUrl)) {
    const res = await fetch(srcUrl);
    if (!res.ok) throw new Error(`Failed downloading source video: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.promises.writeFile(destPath, buf);
    return buf.length;
  }

  throw new Error('Unsupported source video location: ' + srcUrl);
}

async function runFfmpeg(args) {
  await execFileAsync('ffmpeg', args, { maxBuffer: 10 * 1024 * 1024 });
}

async function uploadDirectoryRecursive(supa, localDir, storagePrefix) {
  const entries = await fs.promises.readdir(localDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullLocal = path.join(localDir, entry.name);
    const fullStorage = `${storagePrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      await uploadDirectoryRecursive(supa, fullLocal, fullStorage);
      continue;
    }
    const lower = entry.name.toLowerCase();
    let contentType = 'application/octet-stream';
    let cacheControl = '31536000';
    if (lower.endsWith('.m3u8')) {
      contentType = 'application/vnd.apple.mpegurl';
      cacheControl = '86400';
    } else if (lower.endsWith('.ts')) {
      contentType = 'video/mp2t';
    } else if (lower.endsWith('.mp4')) {
      contentType = 'video/mp4';
    } else if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      contentType = 'image/jpeg';
    }

    const body = await fs.promises.readFile(fullLocal);
    const { error } = await supa.client.storage.from(supa.bucket).upload(fullStorage, body, {
      contentType,
      cacheControl,
      upsert: true,
    });
    if (error) {
      throw new Error(`Upload failed (${fullStorage}): ${error.message}`);
    }
  }
}

function publicUrl(supa, storagePath) {
  return `${supa.url}/storage/v1/object/public/${supa.bucket}/${storagePath.replace(/^\/+/, '')}`;
}

async function processJob(conn, job, supa) {
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `wwm-reel-${job.reel_id}-`));
  const startedAt = Date.now();
  try {
    const inputPath = path.join(workDir, 'input.mp4');
    const originalBytes = await downloadSourceVideo(job, inputPath, supa);

    const outDir = path.join(workDir, 'out');
    await fs.promises.mkdir(outDir, { recursive: true });

    // 1. Thumbnail
    const thumbStart = Date.now();
    const thumbPath = path.join(outDir, 'thumbnail.jpg');
    try {
      await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-ss', '00:00:00.500',
        '-i', inputPath, '-frames:v', '1', '-vf', 'scale=720:-2', '-q:v', '3', '-y', thumbPath,
      ]);
    } catch {
      await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-ss', '00:00:00.000',
        '-i', inputPath, '-frames:v', '1', '-vf', 'scale=720:-2', '-q:v', '3', '-y', thumbPath,
      ]);
    }
    const thumbnailMs = Date.now() - thumbStart;

    // 2. Transcode 360p, 480p, 720p MP4s + HLS playlists
    const transcodeStart = Date.now();
    const variantSizes = {};
    const masterLines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];

    for (const preset of QUALITY_LADDER) {
      const mp4Path = path.join(outDir, `${preset.label}.mp4`);
      await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-i', inputPath,
        '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-level', '3.1',
        '-pix_fmt', 'yuv420p', '-vf', `scale=-2:${preset.height}`,
        '-b:v', preset.videoBitrate, '-maxrate', preset.maxrate, '-bufsize', preset.bufsize,
        '-g', '48', '-keyint_min', '48', '-sc_threshold', '0',
        '-c:a', 'aac', '-b:a', preset.audioBitrate, '-ac', '2', '-ar', '44100',
        '-movflags', '+faststart', '-y', mp4Path,
      ]);
      const mp4Stat = await fs.promises.stat(mp4Path);
      variantSizes[preset.label] = mp4Stat.size;

      const hlsDir = path.join(outDir, preset.label);
      await fs.promises.mkdir(hlsDir, { recursive: true });
      await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-i', mp4Path,
        '-c', 'copy', '-hls_time', '2', '-hls_playlist_type', 'vod',
        '-hls_flags', 'independent_segments',
        '-hls_segment_filename', path.join(hlsDir, 'seg_%03d.ts'),
        '-f', 'hls', '-y', path.join(hlsDir, 'index.m3u8'),
      ]);

      masterLines.push(
        `#EXT-X-STREAM-INF:BANDWIDTH=${preset.bandwidth},RESOLUTION=${preset.width}x${preset.height},NAME="${preset.label}"`
      );
      masterLines.push(`${preset.label}/index.m3u8`);
    }

    await fs.promises.writeFile(path.join(outDir, 'master.m3u8'), masterLines.join('\n') + '\n', 'utf8');
    const transcodeMs = Date.now() - transcodeStart;

    // 3. Upload processed directory to Supabase Storage
    const storagePrefix = `reels-processed/${job.reel_id}`;
    await uploadDirectoryRecursive(supa, outDir, storagePrefix);

    const hlsUrl = publicUrl(supa, `${storagePrefix}/master.m3u8`);
    const thumbnailUrl = publicUrl(supa, `${storagePrefix}/thumbnail.jpg`);
    const variants = {
      '360p': publicUrl(supa, `${storagePrefix}/360p.mp4`),
      '480p': publicUrl(supa, `${storagePrefix}/480p.mp4`),
      '720p': publicUrl(supa, `${storagePrefix}/720p.mp4`),
    };

    const metrics = {
      original_size_bytes: originalBytes,
      variant_sizes: variantSizes,
      thumbnail_ms: thumbnailMs,
      transcode_ms: transcodeMs,
      total_ms: Date.now() - startedAt,
    };

    await conn.query(
      `UPDATE vendor_reels
       SET hls_url = ?, thumbnail_url = ?, video_variants_json = ?,
           processing_status = 'ready', processing_error = NULL,
           original_size_bytes = COALESCE(original_size_bytes, ?),
           processed_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [hlsUrl, thumbnailUrl, JSON.stringify(variants), originalBytes, job.reel_id]
    );

    await conn.query(
      `UPDATE reel_processing_jobs
       SET status = 'ready', locked_by = NULL, locked_at = NULL, last_error = NULL, metrics_json = ?
       WHERE id = ?`,
      [JSON.stringify(metrics), job.id]
    );

    console.log(`[reel-worker] Ready ${job.reel_id} in ${metrics.total_ms}ms`);
  } catch (err) {
    const errMsg = String(err?.message || err || 'Transcode failed').slice(0, 1000);
    const retryExhausted = job.attempts >= Number(job.max_attempts || 3);
    const backoffSec = Math.min(1800, 30 * Math.pow(2, Math.max(0, job.attempts - 1)));

    await conn.query(
      `UPDATE reel_processing_jobs
       SET status = 'failed', locked_by = NULL, locked_at = NULL,
           last_error = ?,
           next_retry_at = ${retryExhausted ? 'NULL' : `DATE_ADD(NOW(), INTERVAL ${backoffSec} SECOND)`}
       WHERE id = ?`,
      [errMsg, job.id]
    );

    await conn.query(
      `UPDATE vendor_reels
       SET processing_status = ?, processing_error = ?
       WHERE id = ?`,
      [retryExhausted ? 'failed' : 'processing', errMsg, job.reel_id]
    );

    console.error(`[reel-worker] Failed ${job.reel_id} (attempt ${job.attempts}/${job.max_attempts}):`, errMsg);
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  await cleanupStaleTempDirs();
  const supa = getSupabaseAdmin();
  const conn = await createDbConnection();

  console.log(`[reel-worker] Started (${WORKER_ID})`);
  try {
    do {
      const job = await claimNextJob(conn);
      if (job) {
        await processJob(conn, job, supa);
      } else if (!RUN_ONCE) {
        await new Promise((r) => setTimeout(r, POLL_MS));
      } else {
        break;
      }
    } while (true);
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('[reel-worker] Fatal:', err);
  process.exit(1);
});
