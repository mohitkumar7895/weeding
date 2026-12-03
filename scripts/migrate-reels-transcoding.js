require('dotenv').config({ path: '.env' });
require('dotenv').config({ path: '.env.local' });
const mysql = require('mysql2/promise');

async function migrate() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'wedwithme',
    port: parseInt(process.env.DB_PORT || '3306', 10),
  });

  const alters = [
    `ALTER TABLE vendor_reels ADD COLUMN hls_url TEXT NULL`,
    `ALTER TABLE vendor_reels ADD COLUMN video_variants_json JSON NULL`,
    `ALTER TABLE vendor_reels ADD COLUMN processing_status VARCHAR(20) NOT NULL DEFAULT 'uploaded'`,
    `ALTER TABLE vendor_reels ADD COLUMN processing_error TEXT NULL`,
    `ALTER TABLE vendor_reels ADD COLUMN original_storage_path VARCHAR(512) NULL`,
    `ALTER TABLE vendor_reels ADD COLUMN original_size_bytes BIGINT NULL`,
    `ALTER TABLE vendor_reels ADD COLUMN processed_at DATETIME NULL`,
    `ALTER TABLE vendor_reels ADD COLUMN rejection_reason TEXT NULL`,
    `ALTER TABLE vendor_reels ADD COLUMN duration_seconds DECIMAL(8, 2) NULL`,
    `ALTER TABLE vendor_reels ADD COLUMN width INT NULL`,
    `ALTER TABLE vendor_reels ADD COLUMN height INT NULL`,
  ];

  for (const sql of alters) {
    try {
      await conn.query(sql);
      console.log('Applied:', sql);
    } catch (err) {
      if (err && err.code === 'ER_DUP_FIELDNAME') {
        console.log('Already exists:', sql);
      } else {
        throw err;
      }
    }
  }

  const indexes = [
    `CREATE INDEX idx_reels_feed ON vendor_reels (status, is_approved, created_at)`,
    `CREATE INDEX idx_reels_author ON vendor_reels (author_user_id, created_at)`,
    `CREATE INDEX idx_reels_vendor ON vendor_reels (vendor_id, created_at)`,
  ];

  for (const sql of indexes) {
    try {
      await conn.query(sql);
      console.log('Applied index:', sql);
    } catch (err) {
      if (err && err.code === 'ER_DUP_KEYNAME') {
        console.log('Index already exists:', sql);
      } else {
        throw err;
      }
    }
  }

  await conn.query(`
    CREATE TABLE IF NOT EXISTS reel_processing_jobs (
      id VARCHAR(36) PRIMARY KEY,
      reel_id VARCHAR(36) NOT NULL UNIQUE,
      owner_type VARCHAR(16) NOT NULL,
      owner_id VARCHAR(64) NOT NULL,
      source_url MEDIUMTEXT NOT NULL,
      source_storage_path VARCHAR(512) NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'queued',
      attempts INT NOT NULL DEFAULT 0,
      max_attempts INT NOT NULL DEFAULT 3,
      next_retry_at DATETIME NULL,
      locked_by VARCHAR(100) NULL,
      locked_at DATETIME NULL,
      last_error TEXT NULL,
      metrics_json JSON NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_rpj_status_retry (status, next_retry_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  console.log('Reels transcoding migration complete.');
  await conn.end();
}

migrate().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
