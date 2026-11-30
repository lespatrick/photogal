import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import sharp from 'sharp';
import { ensureGalleryStorage } from './storage';

const execFileAsync = promisify(execFile);

export const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v']);

export function isVideoFilename(filename: string): boolean {
  const ext = path.extname(filename || '').toLowerCase();
  return VIDEO_EXTENSIONS.has(ext);
}

export interface ProcessedVideoResult {
  filename: string;
  originalRelativePath: string;
  thumbRelativePath: string;
  previewRelativePath: string;
  width: number;
  height: number;
  aspectRatio: number;
  fileSize: number;
  mediaType: 'video';
  duration: number | null;
  videoCodec: string;
  audioCodec: string | null;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  width?: number;
  height?: number;
  duration?: string;
  tags?: { rotate?: string };
  side_data_list?: Array<{ rotation?: number }>;
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
  };
  streams?: FfprobeStream[];
}

function getBinaryPath(envKey: 'FFMPEG_PATH' | 'FFPROBE_PATH', fallback: string): string {
  return process.env[envKey]?.trim() || fallback;
}

function extractRotationDegrees(stream: FfprobeStream): number {
  const tagRotate = stream.tags?.rotate ? parseInt(stream.tags.rotate, 10) : NaN;
  if (!Number.isNaN(tagRotate)) return tagRotate;
  const sideRotate = stream.side_data_list?.find((s) => typeof s.rotation === 'number')?.rotation;
  return typeof sideRotate === 'number' ? sideRotate : 0;
}

async function probeVideo(filePath: string): Promise<FfprobeOutput> {
  const ffprobe = getBinaryPath('FFPROBE_PATH', 'ffprobe');
  try {
    const { stdout } = await execFileAsync(
      ffprobe,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { maxBuffer: 4 * 1024 * 1024 }
    );
    return JSON.parse(stdout || '{}') as FfprobeOutput;
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      throw new Error('Brak narzędzia ffprobe/ffmpeg na serwerze — wymagane do obsługi wideo.');
    }
    throw new Error('Nie udało się odczytać metadanych pliku wideo.');
  }
}

async function extractVideoFrameBuffer(videoPath: string, seekSeconds: number): Promise<Buffer> {
  const ffmpeg = getBinaryPath('FFMPEG_PATH', 'ffmpeg');
  try {
    const { stdout } = await execFileAsync(
      ffmpeg,
      [
        '-v', 'error',
        '-ss', seekSeconds.toFixed(2),
        '-i', videoPath,
        '-frames:v', '1',
        '-vf', "scale='min(1200,iw)':-2",
        '-f', 'image2pipe',
        '-vcodec', 'mjpeg',
        '-q:v', '2',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 }
    );
    if (!stdout || stdout.length === 0) {
      throw new Error('Empty frame output');
    }
    return stdout;
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      throw new Error('Brak narzędzia ffmpeg na serwerze — wymagane do obsługi wideo.');
    }
    throw err;
  }
}

async function remuxFaststartHvc1(originalFullPath: string): Promise<void> {
  const ffmpeg = getBinaryPath('FFMPEG_PATH', 'ffmpeg');
  const tmpPath = `${originalFullPath}.faststart.mp4`;
  try {
    await execFileAsync(
      ffmpeg,
      [
        '-v', 'error',
        '-y',
        '-i', originalFullPath,
        '-map', '0:v:0',
        '-map', '0:a?',
        '-c', 'copy',
        '-movflags', '+faststart',
        '-tag:v', 'hvc1',
        tmpPath,
      ],
      { maxBuffer: 4 * 1024 * 1024 }
    );
    await fs.promises.rename(tmpPath, originalFullPath);
  } catch {
    // Clean up temp file if remux fails; keep original untouched
    try {
      if (fs.existsSync(tmpPath)) await fs.promises.unlink(tmpPath);
    } catch {}
  }
}

/**
 * Validates an uploaded MPEG-4 (HEVC + AAC) video, saves a single copy in original/,
 * remuxes faststart/hvc1 in-place for smooth HTTP Range streaming, and generates one WebP thumbnail.
 */
export async function processAndSaveVideo(
  galleryId: string,
  originalFilename: string,
  input: ReadableStream<Uint8Array> | Buffer | { existingPath: string }
): Promise<ProcessedVideoResult> {
  const dirs = ensureGalleryStorage(galleryId);
  const ext = (path.extname(originalFilename) || '.mp4').toLowerCase();

  if (!VIDEO_EXTENSIONS.has(ext)) {
    throw new Error(`Niedozwolony format wideo (${ext}). Dozwolone są pliki MP4/M4V (HEVC + AAC).`);
  }

  const originalExt = path.extname(originalFilename);
  const strippedFilename = originalExt ? originalFilename.slice(0, -originalExt.length) : originalFilename;
  const rawBase = path.basename(strippedFilename).replace(/[^a-zA-Z0-9_-]/g, '_') || 'video';
  const uniquePrefix = Date.now().toString(36) + '-' + Math.random().toString(36).substring(2, 6);
  const baseName = `${uniquePrefix}_${rawBase}`;

  const originalFile = `${baseName}${ext}`;
  const thumbFile = `${baseName}.webp`;

  const originalFullPath = path.join(dirs.original, originalFile);
  const thumbFullPath = path.join(dirs.thumb, thumbFile);
  const writtenFiles: string[] = [];

  try {
    // 1. Stream or move video to disk to avoid buffering large files in RAM
    if (Buffer.isBuffer(input)) {
      await fs.promises.writeFile(originalFullPath, input);
    } else if (typeof input === 'object' && 'existingPath' in input) {
      await fs.promises.rename(input.existingPath, originalFullPath);
    } else {
      const nodeStream = Readable.fromWeb(input as any);
      await pipeline(nodeStream, fs.createWriteStream(originalFullPath));
    }
    writtenFiles.push(originalFullPath);

    // 2. Probe and strictly validate MPEG-4 + HEVC + AAC
    const probe = await probeVideo(originalFullPath);
    const formatNames = (probe.format?.format_name || '').split(',').map((s) => s.trim().toLowerCase());
    if (!formatNames.includes('mp4')) {
      throw new Error('Plik nie jest prawidłowym kontenerem MPEG-4 (MP4).');
    }

    const streams = probe.streams || [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    if (!videoStream || videoStream.codec_name !== 'hevc') {
      throw new Error(
        `Nieobsługiwany kodek wideo (${videoStream?.codec_name || 'brak'}). Wymagany jest format HEVC (H.265).`
      );
    }

    const audioStream = streams.find((s) => s.codec_type === 'audio');
    if (audioStream && audioStream.codec_name !== 'aac') {
      throw new Error(
        `Nieobsługiwany kodek audio (${audioStream.codec_name || 'nieznany'}). Wymagany jest format AAC.`
      );
    }

    const rawWidth = videoStream.width || 0;
    const rawHeight = videoStream.height || 0;
    if (!rawWidth || !rawHeight) {
      throw new Error('Nie udało się odczytać rozdzielczości wideo.');
    }

    const rotation = Math.abs(extractRotationDegrees(videoStream)) % 180;
    const finalWidth = rotation === 90 ? rawHeight : rawWidth;
    const finalHeight = rotation === 90 ? rawWidth : rawHeight;
    const aspectRatio = +(finalWidth / finalHeight).toFixed(4);

    const parsedDuration = parseFloat(videoStream.duration || probe.format?.duration || '');
    const duration = Number.isFinite(parsedDuration) && parsedDuration > 0 ? +parsedDuration.toFixed(2) : null;

    // 3. Remux in-place for faststart + Apple-compatible hvc1 tag without duplicating files
    await remuxFaststartHvc1(originalFullPath);

    // 4. Generate single WebP thumbnail (max 600x600) — no duplicate preview video on disk
    const seekSec = duration && duration > 1.5 ? Math.min(1, duration * 0.1) : 0;
    let frameBuffer: Buffer;
    try {
      frameBuffer = await extractVideoFrameBuffer(originalFullPath, seekSec);
    } catch {
      frameBuffer = await extractVideoFrameBuffer(originalFullPath, 0);
    }

    await sharp(frameBuffer)
      .resize(600, 600, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82, effort: 3 })
      .toFile(thumbFullPath);
    writtenFiles.push(thumbFullPath);

    const stat = await fs.promises.stat(originalFullPath);
    const safeStoredFilename =
      path.basename(originalFilename.trim().replace(/\\/g, '/')).replace(/[\r\n\0]/g, '') || 'video.mp4';

    return {
      filename: safeStoredFilename,
      originalRelativePath: `galleries/${galleryId}/original/${originalFile}`,
      thumbRelativePath: `galleries/${galleryId}/thumb/${thumbFile}`,
      previewRelativePath: `galleries/${galleryId}/thumb/${thumbFile}`,
      width: finalWidth,
      height: finalHeight,
      aspectRatio,
      fileSize: stat.size,
      mediaType: 'video',
      duration,
      videoCodec: 'hevc',
      audioCodec: audioStream ? 'aac' : null,
    };
  } catch (error) {
    for (const file of writtenFiles) {
      try {
        if (fs.existsSync(file)) await fs.promises.unlink(file);
      } catch {}
    }
    throw error;
  }
}
