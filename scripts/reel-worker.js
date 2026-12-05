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
const FFMPEG_TIMEOUT_MS = parseInt(process.env.REEL_FFMPEG_TIMEOUT_MS || '180000', 10);
const ORPHAN_SWEEP_INTERVAL_MS = parseInt(process.env.REEL_ORPHAN_SWEEP_MS || String(6 * 60 * 60 * 1000), 10);
const ORPHAN_MAX_AGE_HOURS = parseInt(process.env.REEL_ORPHAN_MAX_AGE_HOURS || '24', 10);
const RUN_ONCE = process.argv.includes('--once');

const QUALITY_LADDER = [
  { label: '360p', targetShortSide: 360, videoBitrate: '600k', maxrate: '750k', bufsize: '1200k', audioBitrate: '96k', bandwidth: 696000 },
  { label: '480p', targetShortSide: 480, videoBitrate: '1100k', maxrate: '1350k', bufsize: '2200k', audioBitrate: '128k', bandwidth: 1228000 },
  { label: '720p', targetShortSide: 720, videoBitrate: '2200k', maxrate: '2600k', bufsize: '4400k', audioBitrate: '128k', bandwidth: 2328000 },
];

function makeEven(n) {
  const rounded = Math.max(2, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

function computeVariantDimensions(srcWidth, srcHeight, targetShortSide) {
  const safeW = Math.max(2, srcWidth || 720);
  const safeH = Math.max(2, srcHeight || 1280);
  const srcShort = Math.min(safeW, safeH);
  const effectiveShort = Math.min(srcShort, targetShortSide);
  if (safeW <= safeH) {
    const width = makeEven(effectiveShort);
    const height = makeEven((safeH / safeW) * width);
    return { width, height };
  }
  const height = makeEven(effectiveShort);
  const width = makeEven((safeW / safeH) * height);
  return { width, height };
}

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

async function cleanupOrphanedUploads(conn, supa) {
  try {
    const cutoffMs = Date.now() - ORPHAN_MAX_AGE_HOURS * 60 * 60 * 1000;
    const toCheck = [];
    const queue = ['reels-original'];
    while (queue.length > 0) {
      const prefix = queue.shift();
      const { data, error } = await supa.client.storage.from(supa.bucket).list(prefix, { limit: 1000 });
      if (error || !Array.isArray(data)) continue;
      for (const item of data) {
        const full = `${prefix}/${item.name}`;
        if (item.id === null) {
          queue.push(full);
        } else {
          const updatedAtMs = item.updated_at ? Date.parse(item.updated_at) : 0;
          if (updatedAtMs > 0 && updatedAtMs < cutoffMs) {
            toCheck.push(full);
          }
        }
      }
    }
    if (!toCheck.length) return;

    const orphans = [];
    for (const storagePath of toCheck) {
      const [rows] = await conn.query(
        `SELECT id FROM vendor_reels WHERE original_storage_path = ? LIMIT 1`,
        [storagePath]
      );
      if (!rows.length) orphans.push(storagePath);
    }

    if (orphans.length > 0) {
      await supa.client.storage.from(supa.bucket).remove(orphans);
      console.log(`[reel-worker] Removed ${orphans.length} orphaned original upload(s)`);
    }
  } catch (err) {
    console.warn('[reel-worker] Orphan sweep skipped:', err?.message);
  }
}

async function claimNextJob(conn) {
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

async function downloadSourceVideo(conn, job, destPath, supa) {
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
  const apiFileMatch = srcUrl.match(/^\/api\/reels\/([a-f0-9-]+)\/file(?:\?.*)?$/i);
  if (apiFileMatch) {
    const [rows] = await conn.query(
      'SELECT data FROM reel_files WHERE reel_id = ? LIMIT 1',
      [apiFileMatch[1]]
    );
    const data = Array.isArray(rows) && rows[0] ? rows[0].data : null;
    if (data && Buffer.isBuffer(data) && data.length > 0) {
      await fs.promises.writeFile(destPath, data);
      return data.length;
    }
  }

  if (srcUrl.startsWith('/uploads/')) {
    const localFile = path.join(process.cwd(), 'public', srcUrl.replace(/^\/+/, ''));
    const buf = await fs.promises.readFile(localFile);
    await fs.promises.writeFile(destPath, buf);
    return buf.length;
  }

  if (/^https?:\/\//i.test(srcUrl)) {
    const res = await fetch(srcUrl, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`Failed downloading source video: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.promises.writeFile(destPath, buf);
    return buf.length;
  }

  const appUrl = String(process.env.PUBLIC_APP_URL || '').replace(/\/+$/, '');
  if (appUrl && srcUrl.startsWith('/')) {
    const res = await fetch(`${appUrl}${srcUrl}`, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`Failed downloading source video: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.promises.writeFile(destPath, buf);
    return buf.length;
  }

  throw new Error('Unsupported source video location: ' + srcUrl);
}

async function probeVideoMetadata(inputPath) {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', inputPath],
    { maxBuffer: 5 * 1024 * 1024, timeout: 30000 }
  );
  const parsed = JSON.parse(stdout || '{}');
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s && s.codec_type === 'video') || streams[0] || {};
  const format = parsed.format || {};

  let width = Number(videoStream.width || 0);
  let height = Number(videoStream.height || 0);
  let rotation = 0;
  if (videoStream.tags && videoStream.tags.rotate !== undefined) {
    rotation = Number(videoStream.tags.rotate) || 0;
  } else if (Array.isArray(videoStream.side_data_list)) {
    const rotSide = videoStream.side_data_list.find((sd) => sd && sd.rotation !== undefined);
    if (rotSide) rotation = Number(rotSide.rotation) || 0;
  }
  if (Math.abs(rotation) % 180 === 90 && width > 0 && height > 0) {
    [width, height] = [height, width];
  }

  const durationSeconds = Number(format.duration || videoStream.duration || 0);
  return {
    width: Number.isFinite(width) && width > 0 ? Math.round(width) : 720,
    height: Number.isFinite(height) && height > 0 ? Math.round(height) : 1280,
    durationSeconds: Number.isFinite(durationSeconds) && durationSeconds > 0 ? Math.round(durationSeconds * 100) / 100 : 0,
  };
}

async function runFfmpeg(args) {
  await execFileAsync('ffmpeg', args, {
    maxBuffer: 10 * 1024 * 1024,
    timeout: FFMPEG_TIMEOUT_MS,
  });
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
    const originalBytes = await downloadSourceVideo(conn, job, inputPath, supa);
    const meta = await probeVideoMetadata(inputPath);

    const outDir = path.join(workDir, 'out');
    await fs.promises.mkdir(outDir, { recursive: true });

    // 1. Thumbnail (adaptive orientation, max width 720)
    const thumbStart = Date.now();
    const thumbPath = path.join(outDir, 'thumbnail.jpg');
    const thumbSeek = meta.durationSeconds > 1 ? '00:00:00.500' : '00:00:00.000';
    try {
      await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-ss', thumbSeek,
        '-i', inputPath, '-frames:v', '1', '-vf', 'scale=720:-2', '-q:v', '3', '-y', thumbPath,
      ]);
    } catch {
      await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-ss', '00:00:00.000',
        '-i', inputPath, '-frames:v', '1', '-vf', 'scale=720:-2', '-q:v', '3', '-y', thumbPath,
      ]);
    }
    const thumbnailMs = Date.now() - thumbStart;

    // 2. Transcode 360p, 480p, 720p MP4s + HLS playlists using probed dimensions
    const transcodeStart = Date.now();
    const variantSizes = {};
    const masterLines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];

    for (const preset of QUALITY_LADDER) {
      const dims = computeVariantDimensions(meta.width, meta.height, preset.targetShortSide);
      const mp4Path = path.join(outDir, `${preset.label}.mp4`);
      await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-i', inputPath,
        '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-level', '3.1',
        '-pix_fmt', 'yuv420p', '-vf', `scale=${dims.width}:${dims.height}`,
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
        `#EXT-X-STREAM-INF:BANDWIDTH=${preset.bandwidth},RESOLUTION=${dims.width}x${dims.height},NAME="${preset.label}"`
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
      source_width: meta.width,
      source_height: meta.height,
      duration_seconds: meta.durationSeconds,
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
           duration_seconds = ?, width = ?, height = ?,
           processed_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        hlsUrl,
        thumbnailUrl,
        JSON.stringify(variants),
        originalBytes,
        meta.durationSeconds,
        meta.width,
        meta.height,
        job.reel_id,
      ]
    );

    await conn.query(
      `UPDATE reel_processing_jobs
       SET status = 'ready', locked_by = NULL, locked_at = NULL, last_error = NULL, metrics_json = ?
       WHERE id = ?`,
      [JSON.stringify(metrics), job.id]
    );

    console.log(`[reel-worker] Ready ${job.reel_id} (${meta.width}x${meta.height}, ${meta.durationSeconds}s) in ${metrics.total_ms}ms`);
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
  let lastOrphanSweep = 0;

  try {
    do {
      if (Date.now() - lastOrphanSweep > ORPHAN_SWEEP_INTERVAL_MS) {
        await cleanupOrphanedUploads(conn, supa);
        lastOrphanSweep = Date.now();
      }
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
