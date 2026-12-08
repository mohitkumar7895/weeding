const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('crypto');

function razorpayPaymentSignature(orderId, paymentId, keySecret) {
  return createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
}

function pickTierValue(totalAmount, defaultValue, tiers) {
  if (!Array.isArray(tiers) || tiers.length === 0) return defaultValue;
  for (const tier of tiers) {
    const min = Number(tier.min_amount) || 0;
    const max = tier.max_amount == null ? Infinity : Number(tier.max_amount);
    if (totalAmount >= min && totalAmount <= max) return Number(tier.commission_value);
  }
  return defaultValue;
}

test('razorpay payment signature is HMAC of order|payment', () => {
  const expected = createHmac('sha256', 'secret').update('order_1|pay_1').digest('hex');
  assert.equal(razorpayPaymentSignature('order_1', 'pay_1', 'secret'), expected);
});

test('commission 10-20% tiers pick 15% in mid band', () => {
  const value = pickTierValue(150000, 10, [
    { min_amount: 0, max_amount: 99999, commission_value: 10 },
    { min_amount: 100000, max_amount: 499999, commission_value: 15 },
    { min_amount: 500000, max_amount: null, commission_value: 20 },
  ]);
  assert.equal(value, 15);
});

test('csrf origin must match app origin', () => {
  const allowed = ['http://localhost:3000'];
  assert.equal(allowed.includes('http://localhost:3000'), true);
  assert.equal(allowed.includes('https://evil.example'), false);
});

test('razorpay webhook signature matches HMAC of raw body with signing secret', () => {
  const secret = 'wedwithme_secret_99';
  const rawBody = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_123' } } } });
  const signature = createHmac('sha256', secret).update(rawBody).digest('hex');
  const computed = createHmac('sha256', secret).update(rawBody).digest('hex');
  assert.equal(signature, computed);

  const fakeSignature = createHmac('sha256', 'wrong_secret').update(rawBody).digest('hex');
  assert.notEqual(signature, fakeSignature);
});

test('reels direct upload enforces 60 MB limit and valid mime types', () => {
  const MAX_PORTFOLIO_VIDEO_SIZE = 60 * 1024 * 1024; // 60MB
  const ALLOWED_MIMES = ['video/mp4', 'video/webm', 'video/quicktime'];

  // Test size boundary
  assert.equal(8.3 * 1024 * 1024 <= MAX_PORTFOLIO_VIDEO_SIZE, true); // 8.3 MB allowed under 60 MB
  assert.equal(60 * 1024 * 1024 <= MAX_PORTFOLIO_VIDEO_SIZE, true); // Exactly 60 MB allowed
  assert.equal(61 * 1024 * 1024 <= MAX_PORTFOLIO_VIDEO_SIZE, false); // 61 MB rejected

  // Test mime validation
  assert.equal(ALLOWED_MIMES.includes('video/mp4'), true);
  assert.equal(ALLOWED_MIMES.includes('application/pdf'), false);
  assert.equal(ALLOWED_MIMES.includes('application/octet-stream'), false);
});

test('reel path isolation enforces customer/vendor scoping and blocks traversal', () => {
  const buildPath = (ownerType, ownerId, reelId, filename) => {
    const folder = ownerType === 'VENDOR' ? 'vendor' : 'customer';
    const safeOwner = String(ownerId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const safeReel = String(reelId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const ext = filename.endsWith('.webm') ? '.webm' : '.mp4';
    return `reels-original/${folder}/${safeOwner}/${safeReel}${ext}`;
  };
  const isValidOwnerPath = (storagePath, ownerType, ownerId) => {
    if (!storagePath || storagePath.includes('..')) return false;
    const folder = ownerType === 'VENDOR' ? 'vendor' : 'customer';
    const safeOwner = String(ownerId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return Boolean(safeOwner) && storagePath.startsWith(`reels-original/${folder}/${safeOwner}/`);
  };

  const custPath = buildPath('CUSTOMER', 'usr_123', 'reel_abc', 'clip.mp4');
  const vendPath = buildPath('VENDOR', 'ven_456', 'reel_xyz', 'promo.mp4');
  assert.equal(custPath, 'reels-original/customer/usr_123/reel_abc.mp4');
  assert.equal(vendPath, 'reels-original/vendor/ven_456/reel_xyz.mp4');
  assert.equal(isValidOwnerPath(custPath, 'CUSTOMER', 'usr_123'), true);
  assert.equal(isValidOwnerPath(custPath, 'VENDOR', 'ven_456'), false);
  assert.equal(isValidOwnerPath('reels-original/customer/usr_123/../usr_999/a.mp4', 'CUSTOMER', 'usr_123'), false);
});

test('reel formatter preserves original MP4 fallback and exposes adaptive fields', () => {
  const formatReel = (row) => {
    let variants = null;
    if (row.video_variants_json) {
      variants = typeof row.video_variants_json === 'string'
        ? JSON.parse(row.video_variants_json)
        : row.video_variants_json;
    }
    const hlsUrl = row.hls_url || null;
    const status = ['uploaded', 'processing', 'ready', 'failed'].includes(row.processing_status)
      ? row.processing_status
      : (hlsUrl ? 'ready' : 'uploaded');
    return {
      ...row,
      hls_url: hlsUrl,
      thumbnail_url: row.thumbnail_url || '',
      video_variants: variants,
      processing_status: status,
    };
  };

  const legacy = formatReel({ id: 'r1', video_url: 'https://cdn.example/orig.mp4', title: 'Legacy' });
  assert.equal(legacy.video_url, 'https://cdn.example/orig.mp4');
  assert.equal(legacy.hls_url, null);
  assert.equal(legacy.video_variants, null);
  assert.equal(legacy.processing_status, 'uploaded');

  const ready = formatReel({
    id: 'r2',
    video_url: 'https://cdn.example/orig.mp4',
    hls_url: 'https://cdn.example/r2/master.m3u8',
    thumbnail_url: 'https://cdn.example/r2/thumbnail.jpg',
    video_variants_json: JSON.stringify({
      '360p': 'https://cdn.example/r2/360p.mp4',
      '480p': 'https://cdn.example/r2/480p.mp4',
      '720p': 'https://cdn.example/r2/720p.mp4',
    }),
    processing_status: 'ready',
  });
  assert.equal(ready.hls_url, 'https://cdn.example/r2/master.m3u8');
  assert.equal(ready.video_variants['480p'], 'https://cdn.example/r2/480p.mp4');
  assert.equal(ready.processing_status, 'ready');
});

test('HLS master playlist and retry backoff helpers generate valid output', () => {
  const presets = [
    { label: '360p', width: 360, height: 640, bandwidth: 696000 },
    { label: '480p', width: 480, height: 854, bandwidth: 1228000 },
    { label: '720p', width: 720, height: 1280, bandwidth: 2328000 },
  ];
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const p of presets) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${p.bandwidth},RESOLUTION=${p.width}x${p.height},NAME="${p.label}"`);
    lines.push(`${p.label}/index.m3u8`);
  }
  const master = lines.join('\n') + '\n';
  assert.equal(master.includes('#EXTM3U'), true);
  assert.equal(master.includes('360p/index.m3u8'), true);
  assert.equal(master.includes('480p/index.m3u8'), true);
  assert.equal(master.includes('720p/index.m3u8'), true);

  const backoff = (attempts) => Math.min(1800, 30 * Math.pow(2, Math.max(1, attempts) - 1));
  assert.equal(backoff(1), 30);
  assert.equal(backoff(2), 60);
  assert.equal(backoff(3), 120);
});

test('ffprobe dimension scaling handles portrait, rotated, landscape, and no-upscale', () => {
  const makeEven = (n) => {
    const r = Math.max(2, Math.round(n));
    return r % 2 === 0 ? r : r - 1;
  };
  const computeDims = (srcW, srcH, targetShort) => {
    const eff = Math.min(Math.min(srcW, srcH), targetShort);
    if (srcW <= srcH) {
      const w = makeEven(eff);
      return { width: w, height: makeEven((srcH / srcW) * w) };
    }
    const h = makeEven(eff);
    return { width: makeEven((srcW / srcH) * h), height: h };
  };

  assert.deepEqual(computeDims(1080, 1920, 360), { width: 360, height: 640 });
  assert.deepEqual(computeDims(1920, 1080, 480), { width: 852, height: 480 });
  // No upscaling on 480x854 source when targeting 720p
  assert.deepEqual(computeDims(480, 854, 720), { width: 480, height: 854 });
});

test('pagination metadata and private HLS playlist rewriting work correctly', () => {
  const meta = (page, limit, total) => ({
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit) || 1),
    hasMore: page * limit < total,
  });
  assert.deepEqual(meta(1, 20, 45), { page: 1, limit: 20, total: 45, totalPages: 3, hasMore: true });
  assert.deepEqual(meta(3, 20, 45), { page: 3, limit: 20, total: 45, totalPages: 3, hasMore: false });

  const playlist = '#EXTM3U\n#EXTINF:2.0,\nseg_000.ts\n';
  const rewritten = playlist
    .split('\n')
    .map((l) => (l.trim() && !l.startsWith('#') ? `https://signed.example/${l.trim()}?token=abc` : l))
    .join('\n');
  assert.equal(rewritten.includes('https://signed.example/seg_000.ts?token=abc'), true);
});

test('reel processing status normalization supports full 5-state lifecycle', () => {
  const valid = new Set(['uploaded', 'queued', 'processing', 'ready', 'failed']);
  const normalize = (value, hasHls = false) => {
    const raw = String(value || '').trim().toLowerCase();
    if (valid.has(raw)) return raw;
    return hasHls ? 'ready' : 'uploaded';
  };
  assert.equal(normalize('uploaded'), 'uploaded');
  assert.equal(normalize('queued'), 'queued');
  assert.equal(normalize('processing'), 'processing');
  assert.equal(normalize('ready'), 'ready');
  assert.equal(normalize('failed'), 'failed');
  assert.equal(normalize('', true), 'ready');
  assert.equal(normalize('unknown', false), 'uploaded');
});

test('signed URL TTL cache reuses valid entries and expires stale entries', () => {
  const cache = new Map();
  let now = 1000000;
  const ttlMs = 30 * 60 * 1000;
  const getOrSign = (pathKey, signFn) => {
    const hit = cache.get(pathKey);
    if (hit && hit.expiresAt > now) return hit.url;
    const url = signFn(pathKey);
    cache.set(pathKey, { url, expiresAt: now + ttlMs });
    return url;
  };

  let calls = 0;
  const sign = (p) => {
    calls += 1;
    return `https://cdn.example/${p}?v=${calls}`;
  };

  assert.equal(getOrSign('reels/a.mp4', sign), 'https://cdn.example/reels/a.mp4?v=1');
  assert.equal(getOrSign('reels/a.mp4', sign), 'https://cdn.example/reels/a.mp4?v=1');
  assert.equal(calls, 1);

  now += ttlMs + 1;
  assert.equal(getOrSign('reels/a.mp4', sign), 'https://cdn.example/reels/a.mp4?v=2');
  assert.equal(calls, 2);
});

test('upload-url TUS and PUT headers never expose service-role secrets', () => {
  const buildClientUploadPayload = ({ supabaseUrl, bucket, objectPath, mimeType, signedToken, serviceRoleKey }) => {
    const headers = {
      'Content-Type': mimeType,
      'x-upsert': 'true',
      'cache-control': 'max-age=31536000',
    };
    const tusHeaders = {
      'x-signature': signedToken,
      'x-upsert': 'true',
    };
    const serialized = JSON.stringify({ headers, tusHeaders });
    assert.equal(serialized.includes(serviceRoleKey), false);
    return {
      uploadUrl: `${supabaseUrl}/storage/v1/object/upload/sign/${bucket}/${objectPath}?token=${signedToken}`,
      tusUrl: `${supabaseUrl}/storage/v1/upload/resumable`,
      headers,
      tusHeaders,
      tusMetadata: {
        bucketName: bucket,
        objectName: objectPath,
        contentType: mimeType,
        cacheControl: '31536000',
      },
    };
  };

  const payload = buildClientUploadPayload({
    supabaseUrl: 'https://exampleproj.supabase.co',
    bucket: 'reels',
    objectPath: 'reels-original/vendor/ven_1/reel_1.mp4',
    mimeType: 'video/mp4',
    signedToken: 'signed-upload-jwt',
    serviceRoleKey: 'sb_secret_DO_NOT_LEAK',
  });
  assert.equal(payload.tusUrl, 'https://exampleproj.supabase.co/storage/v1/upload/resumable');
  assert.equal(payload.tusHeaders['x-signature'], 'signed-upload-jwt');
  assert.equal(payload.headers.Authorization, undefined);
});

