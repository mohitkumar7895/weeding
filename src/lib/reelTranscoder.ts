export interface QualityPreset {
  label: '360p' | '480p' | '720p';
  targetShortSide: number;
  width: number;
  height: number;
  videoBitrate: string;
  maxrate: string;
  bufsize: string;
  audioBitrate: string;
  bandwidth: number;
}

export interface VideoMetadata {
  width: number;
  height: number;
  durationSeconds: number;
  rotation: number;
}

export const REEL_QUALITY_LADDER: QualityPreset[] = [
  {
    label: '360p',
    targetShortSide: 360,
    width: 360,
    height: 640,
    videoBitrate: '600k',
    maxrate: '750k',
    bufsize: '1200k',
    audioBitrate: '96k',
    bandwidth: 696000,
  },
  {
    label: '480p',
    targetShortSide: 480,
    width: 480,
    height: 854,
    videoBitrate: '1100k',
    maxrate: '1350k',
    bufsize: '2200k',
    audioBitrate: '128k',
    bandwidth: 1228000,
  },
  {
    label: '720p',
    targetShortSide: 720,
    width: 720,
    height: 1280,
    videoBitrate: '2200k',
    maxrate: '2600k',
    bufsize: '4400k',
    audioBitrate: '128k',
    bandwidth: 2328000,
  },
];

function makeEven(n: number): number {
  const rounded = Math.max(2, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

export function parseFfprobeOutput(rawJson: string): VideoMetadata {
  const parsed = JSON.parse(rawJson || '{}');
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s: any) => s && s.codec_type === 'video') || streams[0] || {};
  const format = parsed.format || {};

  let width = Number(videoStream.width || 0);
  let height = Number(videoStream.height || 0);

  let rotation = 0;
  if (videoStream.tags && videoStream.tags.rotate !== undefined) {
    rotation = Number(videoStream.tags.rotate) || 0;
  } else if (Array.isArray(videoStream.side_data_list)) {
    const rotSide = videoStream.side_data_list.find((sd: any) => sd && sd.rotation !== undefined);
    if (rotSide) rotation = Number(rotSide.rotation) || 0;
  }

  const normalizedRot = Math.abs(rotation) % 180;
  if (normalizedRot === 90 && width > 0 && height > 0) {
    const tmp = width;
    width = height;
    height = tmp;
  }

  const durationSeconds = Number(
    format.duration || videoStream.duration || 0
  );

  return {
    width: Number.isFinite(width) && width > 0 ? Math.round(width) : 720,
    height: Number.isFinite(height) && height > 0 ? Math.round(height) : 1280,
    durationSeconds:
      Number.isFinite(durationSeconds) && durationSeconds > 0
        ? Math.round(durationSeconds * 100) / 100
        : 0,
    rotation,
  };
}

/**
 * Computes exact even output dimensions preserving source aspect ratio and orientation,
 * capping target short side to avoid upscaling low-resolution inputs.
 */
export function computeVariantDimensions(
  srcWidth: number,
  srcHeight: number,
  targetShortSide: number
): { width: number; height: number } {
  const safeW = Math.max(2, srcWidth || 720);
  const safeH = Math.max(2, srcHeight || 1280);
  const srcShort = Math.min(safeW, safeH);
  const effectiveShort = Math.min(srcShort, targetShortSide);

  if (safeW <= safeH) {
    // Portrait or square
    const width = makeEven(effectiveShort);
    const height = makeEven((safeH / safeW) * width);
    return { width, height };
  }
  // Landscape
  const height = makeEven(effectiveShort);
  const width = makeEven((safeW / safeH) * height);
  return { width, height };
}

export function buildThumbnailArgs(inputPath: string, outputPath: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-ss',
    '00:00:00.500',
    '-i',
    inputPath,
    '-frames:v',
    '1',
    '-vf',
    'scale=720:-2',
    '-q:v',
    '3',
    '-y',
    outputPath,
  ];
}

export function buildMp4VariantArgs(
  inputPath: string,
  outputPath: string,
  preset: QualityPreset,
  dims?: { width: number; height: number }
): string[] {
  const target = dims || { width: preset.width, height: preset.height };
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-profile:v',
    'main',
    '-level',
    '3.1',
    '-pix_fmt',
    'yuv420p',
    '-vf',
    `scale=${target.width}:${target.height}`,
    '-b:v',
    preset.videoBitrate,
    '-maxrate',
    preset.maxrate,
    '-bufsize',
    preset.bufsize,
    '-g',
    '48',
    '-keyint_min',
    '48',
    '-sc_threshold',
    '0',
    '-c:a',
    'aac',
    '-b:a',
    preset.audioBitrate,
    '-ac',
    '2',
    '-ar',
    '44100',
    '-movflags',
    '+faststart',
    '-y',
    outputPath,
  ];
}

export function buildHlsVariantArgs(
  inputMp4Path: string,
  playlistPath: string,
  segmentPattern: string
): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputMp4Path,
    '-c',
    'copy',
    '-hls_time',
    '2',
    '-hls_playlist_type',
    'vod',
    '-hls_flags',
    'independent_segments',
    '-hls_segment_filename',
    segmentPattern,
    '-f',
    'hls',
    '-y',
    playlistPath,
  ];
}

export function generateMasterPlaylist(
  presets: Array<{ label: string; width: number; height: number; bandwidth: number }>
): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const p of presets) {
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${p.bandwidth},RESOLUTION=${p.width}x${p.height},NAME="${p.label}"`
    );
    lines.push(`${p.label}/index.m3u8`);
  }
  return lines.join('\n') + '\n';
}

export function computeBackoffSeconds(attempts: number): number {
  const safeAttempt = Math.max(1, attempts);
  return Math.min(1800, 30 * Math.pow(2, safeAttempt - 1));
}

export function contentTypeForReelAsset(filePath: string): {
  contentType: string;
  cacheControlSeconds: number;
} {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.m3u8')) {
    return { contentType: 'application/vnd.apple.mpegurl', cacheControlSeconds: 86400 };
  }
  if (lower.endsWith('.ts')) {
    return { contentType: 'video/mp2t', cacheControlSeconds: 31536000 };
  }
  if (lower.endsWith('.mp4')) {
    return { contentType: 'video/mp4', cacheControlSeconds: 31536000 };
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return { contentType: 'image/jpeg', cacheControlSeconds: 31536000 };
  }
  return { contentType: 'application/octet-stream', cacheControlSeconds: 3600 };
}
