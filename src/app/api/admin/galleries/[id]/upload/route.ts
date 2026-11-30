import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import db from '@/lib/db';
import { verifyAdminSession } from '@/lib/auth';
import { processAndSavePhoto } from '@/lib/image';
import { isVideoFilename, processAndSaveVideo } from '@/lib/video';
import { ensureGalleryStorage } from '@/lib/storage';


export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!(await verifyAdminSession(req))) {
    return NextResponse.json({ error: 'Brak autoryzacji' }, { status: 401 });
  }

  const { id } = await params;

  try {
    const gallery = db.prepare('SELECT id FROM galleries WHERE id = ? OR slug = ?').get(id, id) as { id: string } | undefined;
    if (!gallery) {
      return NextResponse.json({ error: 'Galeria nie istnieje' }, { status: 404 });
    }
    const actualId = gallery.id;
    const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB per file
    const MAX_BATCH_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB per batch

    const contentLength = req.headers.get('content-length');
    const parsedContentLength = contentLength ? parseInt(contentLength, 10) : NaN;
    if (Number.isFinite(parsedContentLength) && parsedContentLength > MAX_BATCH_BYTES) {
      return NextResponse.json({ error: 'Łączny rozmiar żądania przekracza maksymalny limit 10GB' }, { status: 413 });
    }

    const contentType = (req.headers.get('content-type') || '').toLowerCase();
    const isRawStreamUpload =
      contentType.startsWith('application/octet-stream') || contentType.startsWith('video/');

    if (isRawStreamUpload) {
      if (Number.isFinite(parsedContentLength) && parsedContentLength > MAX_FILE_BYTES) {
        return NextResponse.json({ error: 'Plik przekracza maksymalny limit 2GB' }, { status: 413 });
      }
      if (!req.body) {
        return NextResponse.json({ error: 'Brak strumienia pliku' }, { status: 400 });
      }

      const rawNameHeader = req.headers.get('x-file-name') || 'video.mp4';
      let originalName = 'video.mp4';
      try {
        originalName = decodeURIComponent(rawNameHeader);
      } catch {
        originalName = rawNameHeader;
      }

      if (!isVideoFilename(originalName)) {
        return NextResponse.json({ error: 'Strumieniowy upload obsługuje wyłącznie pliki wideo MP4/M4V.' }, { status: 400 });
      }

      const rawUploadId = req.headers.get('x-upload-id');
      let videoInput: ReadableStream<Uint8Array> | { existingPath: string } = req.body;

      if (rawUploadId) {
        const safeUploadId = rawUploadId.replace(/[^a-zA-Z0-9_-]/g, '');
        const chunkIndex = parseInt(req.headers.get('x-chunk-index') || '', 10);
        const totalChunks = parseInt(req.headers.get('x-total-chunks') || '', 10);
        const totalSize = parseInt(req.headers.get('x-total-size') || '0', 10);

        if (
          safeUploadId.length < 8 ||
          safeUploadId.length > 64 ||
          !Number.isInteger(chunkIndex) ||
          !Number.isInteger(totalChunks) ||
          chunkIndex < 0 ||
          totalChunks < 1 ||
          chunkIndex >= totalChunks
        ) {
          return NextResponse.json({ error: 'Nieprawidłowe nagłówki chunkowanego uploadu' }, { status: 400 });
        }

        if (totalSize > MAX_FILE_BYTES) {
          return NextResponse.json({ error: 'Plik przekracza maksymalny limit 2GB' }, { status: 413 });
        }

        const dirs = ensureGalleryStorage(actualId);
        const tmpPartPath = path.join(dirs.original, `.tmp_${safeUploadId}.part`);

        if (chunkIndex === 0 && fs.existsSync(tmpPartPath)) {
          try { await fs.promises.unlink(tmpPartPath); } catch {}
        }

        try {
          const nodeStream = Readable.fromWeb(req.body as any);
          await pipeline(nodeStream, fs.createWriteStream(tmpPartPath, { flags: 'a' }));

          const partStat = await fs.promises.stat(tmpPartPath);
          if (partStat.size > MAX_FILE_BYTES) {
            try { await fs.promises.unlink(tmpPartPath); } catch {}
            return NextResponse.json({ error: 'Plik przekracza maksymalny limit 2GB' }, { status: 413 });
          }
        } catch (chunkErr) {
          try { if (fs.existsSync(tmpPartPath)) await fs.promises.unlink(tmpPartPath); } catch {}
          throw chunkErr;
        }

        if (chunkIndex < totalChunks - 1) {
          return NextResponse.json({ success: true, partial: true, chunkIndex });
        }

        videoInput = { existingPath: tmpPartPath };
      }

      const currentMaxOrder = (db.prepare('SELECT MAX(order_index) as max_ord FROM photos WHERE gallery_id = ?').get(actualId) as any)?.max_ord || 0;
      const processed = await processAndSaveVideo(actualId, originalName, videoInput);

      if (processed.fileSize > MAX_FILE_BYTES) {
        const { deletePhotoFiles } = await import('@/lib/storage');
        deletePhotoFiles(actualId, processed.originalRelativePath, processed.thumbRelativePath, processed.previewRelativePath);
        return NextResponse.json({ error: 'Plik przekracza maksymalny limit 2GB' }, { status: 413 });
      }

      const photoId = crypto.randomUUID();
      try {
        db.prepare(`
          INSERT INTO photos (
            id, gallery_id, filename, original_path, thumb_path, preview_path,
            width, height, aspect_ratio, file_size, order_index,
            media_type, duration, video_codec, audio_codec
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          photoId,
          actualId,
          processed.filename,
          processed.originalRelativePath,
          processed.thumbRelativePath,
          processed.previewRelativePath,
          processed.width,
          processed.height,
          processed.aspectRatio,
          processed.fileSize,
          currentMaxOrder + 1,
          processed.mediaType,
          processed.duration,
          processed.videoCodec,
          processed.audioCodec
        );
      } catch (dbErr) {
        const { deletePhotoFiles } = await import('@/lib/storage');
        deletePhotoFiles(actualId, processed.originalRelativePath, processed.thumbRelativePath, processed.previewRelativePath);
        throw dbErr;
      }

      return NextResponse.json({
        success: true,
        count: 1,
        photos: [
          {
            id: photoId,
            gallery_id: actualId,
            filename: processed.filename,
            original_path: processed.originalRelativePath,
            thumb_path: processed.thumbRelativePath,
            preview_path: processed.previewRelativePath,
            width: processed.width,
            height: processed.height,
            aspect_ratio: processed.aspectRatio,
            file_size: processed.fileSize,
            media_type: processed.mediaType,
            duration: processed.duration,
            video_codec: processed.videoCodec,
            audio_codec: processed.audioCodec,
            is_selected: 0,
          },
        ],
      });
    }

    const formData = await req.formData();
    const files = formData.getAll('files') as File[];

    if (!files || files.length === 0) {
      return NextResponse.json({ error: 'Brak plików do wgrania' }, { status: 400 });
    }

    if (files.length > 500) {
      return NextResponse.json({ error: 'Maksymalna wielkość pojedynczej paczki to 500 plików' }, { status: 400 });
    }

    const totalBatchBytes = files.reduce((acc, f) => acc + (f?.size || 0), 0);
    if (totalBatchBytes > MAX_BATCH_BYTES) {
      return NextResponse.json({ error: 'Łączny rozmiar paczki przekracza maksymalny limit 10GB' }, { status: 400 });
    }

    const currentMaxOrder = (db.prepare('SELECT MAX(order_index) as max_ord FROM photos WHERE gallery_id = ?').get(actualId) as any)?.max_ord || 0;
    let nextOrder = currentMaxOrder + 1;

    const insertedPhotos = [];
    const errors = [];

    for (const file of files) {
      try {
        if (!file || typeof file !== 'object' || typeof (file as any).arrayBuffer !== 'function') {
          errors.push({ filename: 'nieznany', error: 'Nieprawidłowy plik' });
          continue;
        }

        if (file.size > MAX_FILE_BYTES) {
          errors.push({ filename: file.name || 'nieznany', error: 'Plik przekracza maksymalny limit 2GB' });
          continue;
        }

        const originalName = file.name || 'photo.jpg';
        const isVideo = isVideoFilename(originalName);

        let processed: {
          filename: string;
          originalRelativePath: string;
          thumbRelativePath: string;
          previewRelativePath: string;
          width: number;
          height: number;
          aspectRatio: number;
          fileSize: number;
          mediaType: 'image' | 'video';
          duration: number | null;
          videoCodec: string | null;
          audioCodec: string | null;
        };

        if (isVideo) {
          const videoRes = await processAndSaveVideo(actualId, originalName, file.stream());
          processed = videoRes;
        } else {
          const arrayBuffer = await file.arrayBuffer();
          const buffer = Buffer.from(arrayBuffer);
          const photoRes = await processAndSavePhoto(actualId, originalName, buffer);
          processed = {
            ...photoRes,
            mediaType: 'image',
            duration: null,
            videoCodec: null,
            audioCodec: null,
          };
        }

        const photoId = crypto.randomUUID();
        try {
          db.prepare(`
            INSERT INTO photos (
              id, gallery_id, filename, original_path, thumb_path, preview_path,
              width, height, aspect_ratio, file_size, order_index,
              media_type, duration, video_codec, audio_codec
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            photoId,
            actualId,
            processed.filename,
            processed.originalRelativePath,
            processed.thumbRelativePath,
            processed.previewRelativePath,
            processed.width,
            processed.height,
            processed.aspectRatio,
            processed.fileSize,
            nextOrder++,
            processed.mediaType,
            processed.duration,
            processed.videoCodec,
            processed.audioCodec
          );
        } catch (dbErr) {
          const { deletePhotoFiles } = await import('@/lib/storage');
          deletePhotoFiles(actualId, processed.originalRelativePath, processed.thumbRelativePath, processed.previewRelativePath);
          throw dbErr;
        }

        insertedPhotos.push({
          id: photoId,
          gallery_id: actualId,
          filename: processed.filename,
          original_path: processed.originalRelativePath,
          thumb_path: processed.thumbRelativePath,
          preview_path: processed.previewRelativePath,
          width: processed.width,
          height: processed.height,
          aspect_ratio: processed.aspectRatio,
          file_size: processed.fileSize,
          media_type: processed.mediaType,
          duration: processed.duration,
          video_codec: processed.videoCodec,
          audio_codec: processed.audioCodec,
          is_selected: 0,
        });
      } catch (err: any) {
        console.error(`Error processing file ${file.name}:`, err);
        errors.push({ filename: file.name, error: err.message || 'Błąd przetwarzania obrazu' });
      }
    }

    return NextResponse.json({
      success: true,
      count: insertedPhotos.length,
      photos: insertedPhotos,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error: any) {
    console.error('Upload error:', error);
    return NextResponse.json({ error: error?.message || 'Wystąpił błąd podczas wgrywania zdjęć' }, { status: 500 });
  }
}
