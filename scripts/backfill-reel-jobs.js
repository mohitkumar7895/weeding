/**
 * Backfill / Requeue Older Reels into reel_processing_jobs
 * Usage:
 *   node scripts/backfill-reel-jobs.js --dry-run
 *   node scripts/backfill-reel-jobs.js
 *   node scripts/backfill-reel-jobs.js --requeue-failed
 */
const crypto = require('crypto');
const mysql = require('mysql2/promise');
require('dotenv').config({ path: '.env' });
require('dotenv').config({ path: '.env.local' });

const DRY_RUN = process.argv.includes('--dry-run');
const REQUEUE_FAILED = process.argv.includes('--requeue-failed');

async function main() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'wedwithme',
    port: parseInt(process.env.DB_PORT || '3306', 10),
  });

  try {
    const [rows] = await conn.query(`
      SELECT
        r.id AS reel_id,
        r.vendor_id,
        r.author_user_id,
        r.video_url,
        r.original_storage_path,
        r.hls_url,
        r.processing_status,
        j.id AS job_id,
        j.status AS job_status,
        j.attempts AS job_attempts
      FROM vendor_reels r
      LEFT JOIN reel_processing_jobs j ON j.reel_id = r.id
      WHERE (r.hls_url IS NULL OR r.hls_url = '')
        AND r.video_url IS NOT NULL
        AND r.video_url <> ''
      ORDER BY r.created_at ASC
    `);

    const items = Array.isArray(rows) ? rows : [];
    console.log(`[backfill-reel-jobs] Found ${items.length} unprocessed reel(s) (dryRun=${DRY_RUN}, requeueFailed=${REQUEUE_FAILED})`);

    let enqueued = 0;
    let syncedStatus = 0;
    let requeuedFailed = 0;
    let skipped = 0;

    for (const row of items) {
      const ownerType = row.vendor_id ? 'vendor' : 'customer';
      const ownerId = String(row.vendor_id || row.author_user_id || 'unknown');

      if (!row.job_id) {
        console.log(`  + Enqueue missing job for reel ${row.reel_id} (${ownerType}, status=${row.processing_status}, src=${row.video_url})`);
        if (!DRY_RUN) {
          await conn.query(
            `INSERT IGNORE INTO reel_processing_jobs
               (id, reel_id, owner_type, owner_id, source_url, source_storage_path, status, attempts, max_attempts)
             VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, 3)`,
            [
              crypto.randomUUID(),
              row.reel_id,
              ownerType,
              ownerId,
              row.video_url,
              row.original_storage_path || null,
            ]
          );
          await conn.query(
            `UPDATE vendor_reels
             SET processing_status = 'queued', processing_error = NULL
             WHERE id = ? AND (hls_url IS NULL OR hls_url = '')`,
            [row.reel_id]
          );
        }
        enqueued += 1;
        continue;
      }

      if (REQUEUE_FAILED && (row.processing_status === 'failed' || row.job_status === 'failed')) {
        console.log(`  ~ Requeue failed reel ${row.reel_id} (job=${row.job_id}, jobStatus=${row.job_status}, attempts=${row.job_attempts})`);
        if (!DRY_RUN) {
          await conn.query(
            `UPDATE reel_processing_jobs
             SET status = 'queued', attempts = 0, next_retry_at = NULL, locked_by = NULL, locked_at = NULL, last_error = NULL
             WHERE id = ?`,
            [row.job_id]
          );
          await conn.query(
            `UPDATE vendor_reels
             SET processing_status = 'queued', processing_error = NULL
             WHERE id = ? AND (hls_url IS NULL OR hls_url = '')`,
            [row.reel_id]
          );
        }
        requeuedFailed += 1;
        continue;
      }

      if (row.job_status === 'queued' && row.processing_status === 'uploaded') {
        console.log(`  ~ Sync status uploaded->queued for reel ${row.reel_id} (job=${row.job_id})`);
        if (!DRY_RUN) {
          await conn.query(
            `UPDATE vendor_reels
             SET processing_status = 'queued'
             WHERE id = ? AND processing_status = 'uploaded'`,
            [row.reel_id]
          );
        }
        syncedStatus += 1;
        continue;
      }

      console.log(`  = Skip reel ${row.reel_id} (reelStatus=${row.processing_status}, jobStatus=${row.job_status})`);
      skipped += 1;
    }

    console.log(
      `[backfill-reel-jobs] Summary: enqueued=${enqueued}, syncedStatus=${syncedStatus}, requeuedFailed=${requeuedFailed}, skipped=${skipped}`
    );
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('[backfill-reel-jobs] Failed:', err);
  process.exit(1);
});
