export interface QualityPreset {
  label: '360p' | '480p' | '720p';
  width: number;
  height: number;
  videoBitrate: string;
  maxrate: string;
  bufsize: string;
  audioBitrate: string;
  bandwidth: number;
}

export const REEL_QUALITY_LADDER: QualityPreset[] = [
  {
    label: '360p',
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
    width: 720,
    height: 1280,
    videoBitrate: '2200k',
    maxrate: '2600k',
    bufsize: '4400k',
    audioBitrate: '128k',
    bandwidth: 2328000,
  },
];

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
  preset: QualityPreset
): string[] {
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
    `scale=-2:${preset.height}`,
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
