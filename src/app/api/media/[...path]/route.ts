import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import fs from 'fs';
import { Readable } from 'stream';
import db, { parseSqliteDate } from '@/lib/db';
import { verifyAdminSession, verifyClientToken, extractClientToken, isGalleryPublic } from '@/lib/auth';
import { getFilePath, getSafeGalleryBase } from '@/lib/storage';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const resolvedParams = await params;
    const filePathArray = resolvedParams.path;
    if (!filePathArray || filePathArray.length !== 4 || filePathArray[0] !== 'galleries') {
      return new NextResponse('File not found', { status: 404 });
    }

    const galleryId = filePathArray[1];
    const mediaType = filePathArray[2] as 'thumb' | 'preview' | 'original';
    const rawFileName = filePathArray[3];

    if (!['thumb', 'preview', 'original'].includes(mediaType)) {
      return new NextResponse('File not found', { status: 404 });
    }

    const safeFileName = path.basename(rawFileName.trim());
    if (!safeFileName || safeFileName === '.' || safeFileName === '..' || safeFileName !== rawFileName) {
      return new NextResponse('File not found', { status: 404 });
    }

    const galleryBase = getSafeGalleryBase(galleryId);
    const fullPath = getFilePath(galleryId, mediaType, safeFileName);

    if (!fullPath || !galleryBase || !fullPath.startsWith(galleryBase + path.sep) || !fs.existsSync(fullPath)) {
      return new NextResponse('File not found', { status: 404 });
    }

    const relativePath = `galleries/${path.basename(galleryId)}/${mediaType}/${safeFileName}`;
    const ext = path.extname(fullPath).toLowerCase();
    const isVideoFile = ext === '.mp4' || ext === '.m4v';
    const forceDownload = req.nextUrl.searchParams.get('download') === '1';

    const isAdmin = await verifyAdminSession();

    if (!isAdmin) {
      const gallery = db.prepare(`
        SELECT id, status, allow_zip_download, cover_photo_id, pin_version, pin_locked_until, pin_code 
        FROM galleries 
        WHERE id = ?
      `).get(galleryId) as {
        id: string;
        status: string;
        allow_zip_download: number;
        cover_photo_id: string | null;
        pin_version?: number;
        pin_locked_until?: string | null;
        pin_code?: string;
      } | undefined;

      if (!gallery || gallery.status === 'draft') {
        return new NextResponse('File not found', { status: 404 });
      }

      if (gallery.status === 'archived') {
        return new NextResponse('Galeria została zarchiwizowana', { status: 403 });
      }

      const isPublic = isGalleryPublic(gallery.pin_code);

      if (!isPublic && gallery.pin_locked_until) {
        const lockExpiry = parseSqliteDate(gallery.pin_locked_until).getTime();
        if (lockExpiry > Date.now()) {
          return new NextResponse('Galeria zablokowana ze względów bezpieczeństwa', { status: 423 });
        }
      }

      const clientToken = extractClientToken(req, galleryId);
      const isClientAuthorized = isPublic || (clientToken ? verifyClientToken(clientToken, galleryId, gallery.pin_version) : false);

      if (!isClientAuthorized) {
        // Allow only cover thumbnail for public PIN gate preview
        if (mediaType === 'thumb') {
          let coverRow: { thumb_path: string } | undefined;
          if (gallery.cover_photo_id) {
            coverRow = db.prepare(`
              SELECT thumb_path FROM photos 
              WHERE gallery_id = ? AND id = ?
            `).get(galleryId, gallery.cover_photo_id) as { thumb_path: string } | undefined;
          }
          if (!coverRow) {
            coverRow = db.prepare(`
              SELECT thumb_path FROM photos 
              WHERE gallery_id = ?
              ORDER BY order_index ASC, created_at ASC LIMIT 1
            `).get(galleryId) as { thumb_path: string } | undefined;
          }

          if (!coverRow || coverRow.thumb_path !== relativePath) {
            return new NextResponse('Brak autoryzacji do przeglądania zdjęć', { status: 401 });
          }
        } else {
          return new NextResponse('Brak autoryzacji do przeglądania zdjęć', { status: 401 });
        }
      } else {
        // Client is authorized. Check restrictions on original camera files
        if (mediaType === 'original' && (!isVideoFile || forceDownload)) {
          const isDelivered = gallery.status === 'delivered';
          const isSubmittedWithZip = gallery.status === 'submitted' && Boolean(gallery.allow_zip_download);

          if (!isDelivered && !isSubmittedWithZip) {
            return new NextResponse('Pobieranie plików oryginalnych nie jest udostępnione', { status: 403 });
          }

          if (!isDelivered) {
            // Originals strictly allowed ONLY for photos explicitly selected by client
            const isSelected = db.prepare(`
              SELECT s.id FROM selections s
              JOIN photos p ON p.id = s.photo_id
              WHERE s.gallery_id = ? AND p.original_path = ?
            `).get(galleryId, relativePath);

            if (!isSelected) {
              return new NextResponse('Zdjęcie nie zostało wybrane w pakiecie', { status: 403 });
            }
          }
        }
      }
    }

    const stat = await fs.promises.stat(fullPath);
    const etag = `"${stat.size}-${Math.floor(stat.mtimeMs).toString(36)}"`;
    const ifNoneMatch = req.headers.get('if-none-match');

    if (ifNoneMatch && ifNoneMatch === etag) {
      return new NextResponse(null, { status: 304 });
    }

    let contentType = 'application/octet-stream';
    if (ext === '.webp') contentType = 'image/webp';
    else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
    else if (ext === '.png') contentType = 'image/png';
    else if (ext === '.avif') contentType = 'image/avif';
    else if (ext === '.heic' || ext === '.heif') contentType = 'image/heic';
    else if (ext === '.tiff' || ext === '.tif') contentType = 'image/tiff';
    else if (ext === '.mp4' || ext === '.m4v') contentType = 'video/mp4';

    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'ETag': etag,
      'Last-Modified': stat.mtime.toUTCString(),
      'Cache-Control': 'private, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
    };

    if (mediaType === 'original' && (!isVideoFile || forceDownload)) {
      const photoRow = db.prepare('SELECT filename FROM photos WHERE gallery_id = ? AND original_path = ?').get(galleryId, relativePath) as { filename: string } | undefined;
      const downloadName = photoRow?.filename || path.basename(fullPath);
      const asciiFallback = downloadName.replace(/[^a-zA-Z0-9._-]/g, '_');
      headers['Content-Disposition'] = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
    }

    const rangeHeader = req.headers.get('range');
    const fileSize = stat.size;

    // Support HTTP Range requests (RFC 7233) for resumable downloads and media streaming
    if (rangeHeader && rangeHeader.startsWith('bytes=')) {
      const match = rangeHeader.replace(/^bytes=/, '').trim();
      const rangeMatch = match.match(/^(\d*)-(\d*)$/);

      if (!rangeMatch) {
        // Malformed, multi-range or negative syntax -> return 416
        return new NextResponse(null, {
          status: 416,
          headers: {
            'Content-Range': `bytes */${fileSize}`,
          },
        });
      }

      const rawStart = rangeMatch[1];
      const rawEnd = rangeMatch[2];

      let start: number | null = rawStart ? parseInt(rawStart, 10) : null;
      let end: number | null = rawEnd ? parseInt(rawEnd, 10) : null;

      // Handle suffix byte range: bytes=-500 (last 500 bytes)
      if (start === null && end !== null) {
        if (end <= 0) {
          return new NextResponse(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${fileSize}` },
          });
        }
        start = Math.max(0, fileSize - end);
        end = fileSize - 1;
      }

      if (start !== null) {
        if (start < 0 || start >= fileSize || (end !== null && (end < start || end < 0))) {
          return new NextResponse(null, {
            status: 416,
            headers: {
              'Content-Range': `bytes */${fileSize}`,
            },
          });
        }

        const chunkEnd = Math.min(end !== null ? end : fileSize - 1, fileSize - 1);
        const chunkSize = chunkEnd - start + 1;
        const rangeStream = fs.createReadStream(fullPath, { start, end: chunkEnd });
        rangeStream.on('error', (err) => {
          console.error('Media range stream error:', err);
        });
        req.signal?.addEventListener('abort', () => {
          if (!rangeStream.destroyed) rangeStream.destroy();
        });
        if (req.signal?.aborted) {
          rangeStream.destroy();
        }

        headers['Content-Range'] = `bytes ${start}-${chunkEnd}/${fileSize}`;
        headers['Content-Length'] = chunkSize.toString();

        return new NextResponse(Readable.toWeb(rangeStream) as ReadableStream, {
          status: 206,
          headers,
        });
      }
    }

    headers['Content-Length'] = fileSize.toString();
    const fileStream = fs.createReadStream(fullPath);
    fileStream.on('error', (err) => {
      console.error('Media file stream error:', err);
    });
    req.signal?.addEventListener('abort', () => {
      if (!fileStream.destroyed) fileStream.destroy();
    });
    if (req.signal?.aborted) {
      fileStream.destroy();
    }

    return new NextResponse(Readable.toWeb(fileStream) as ReadableStream, {
      status: 200,
      headers,
    });
  } catch (error) {
    console.error('Error serving media:', error);
    return new NextResponse('Internal error', { status: 500 });
  }
}
