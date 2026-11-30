'use client';

import React, { useEffect, useState, useRef, use, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  ArrowLeft, Upload, Copy, Check, ExternalLink,
  Download, Trash2, FileText, Settings, X, Star, ShieldAlert, ShieldCheck, Play
} from 'lucide-react';
import { ThemeToggle } from '@/components/ThemeProvider';
import { useToast } from '@/components/ToastProvider';
import { AdminNavbar } from '@/components/AdminNavbar';

interface PhotoItem {
  id: string;
  filename: string;
  thumb_path: string;
  preview_path: string;
  original_path: string;
  width: number;
  height: number;
  aspect_ratio: number;
  media_type?: 'image' | 'video';
  duration?: number | null;
  is_selected: number;
  order_index: number;
}

function formatVideoDuration(seconds?: number | null): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return 'WIDEO';
  const totalSec = Math.round(seconds);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

interface GalleryData {
  id: string;
  slug: string;
  title: string;
  shoot_date: string;
  welcome_text: string;
  pin_code: string;
  max_selections: number;
  allow_zip_download: number;
  status: 'draft' | 'active' | 'submitted' | 'archived' | 'delivered';
  cover_photo_id?: string;
  client_notes?: string;
  submitted_at?: string;
}

async function parseJsonResponse(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { error: text || 'Błąd odpowiedzi serwera' };
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 KB/s';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${Math.round(bytesPerSec / 1024)} KB/s`;
}

function uploadWithProgress(
  url: string,
  options: {
    headers?: Record<string, string>;
    body: XMLHttpRequestBodyInit;
    onProgress?: (loaded: number, total: number) => void;
  }
): Promise<{ ok: boolean; status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.withCredentials = true;

    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        xhr.setRequestHeader(k, v);
      }
    }

    if (options.onProgress) {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          options.onProgress?.(e.loaded, e.total);
        }
      };
    }

    xhr.onload = () => {
      let data: any = {};
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : {};
      } catch {
        data = { error: xhr.responseText || `Błąd odpowiedzi serwera (HTTP ${xhr.status})` };
      }
      resolve({
        ok: xhr.status >= 200 && xhr.status < 300,
        status: xhr.status,
        data,
      });
    };

    xhr.onerror = () => reject(new Error('Błąd sieci podczas wysyłania pliku'));
    xhr.onabort = () => reject(new Error('Wysyłanie zostało przerwane'));
    xhr.send(options.body);
  });
}

export default function GalleryManagementPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const resolvedParams = use(params);
  const galleryId = resolvedParams.id;
  const router = useRouter();
  const { toast } = useToast();

  const [gallery, setGallery] = useState<GalleryData | null>(null);
  const [photos, setPhotos] = useState<PhotoItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    current: number;
    total: number;
    loadedBytes: number;
    totalBytes: number;
    speedBps: number;
    phase?: 'uploading' | 'processing';
  } | null>(null);
  const [filterMode, setFilterMode] = useState<'all' | 'selected'>('all');

  // Export modal state
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportData, setExportData] = useState<{
    commaSeparated: string;
    spaceSeparated: string;
    lineSeparated: string;
    withoutExtension: string;
    count: number;
  } | null>(null);
  const [copiedFormat, setCopiedFormat] = useState<string | null>(null);

  // Settings modal
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editPin, setEditPin] = useState('');
  const [editMax, setEditMax] = useState<number | ''>(0);
  const [editAllowZip, setEditAllowZip] = useState(false);
  const [editWelcome, setEditWelcome] = useState('');
  const [editStatus, setEditStatus] = useState<'draft' | 'active' | 'submitted' | 'archived' | 'delivered'>('active');

  // Delete photo confirmation
  const [photoToDelete, setPhotoToDelete] = useState<{ id: string; filename: string } | null>(null);
  const [deletingPhoto, setDeletingPhoto] = useState(false);

  // Delete all photos confirmation
  const [deleteAllModalOpen, setDeleteAllModalOpen] = useState(false);
  const [deletingAll, setDeletingAll] = useState(false);

  const [securityInfo, setSecurityInfo] = useState<{
    failedAttempts24h: number;
    isLocked: boolean;
    lockedUntil: string | null;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const fetchSecurityInfo = useCallback(async () => {
    try {
      const res = await fetch(`/api/admin/galleries/${galleryId}/security`);
      if (res.ok) {
        const sec = await parseJsonResponse(res);
        setSecurityInfo(sec);
      }
    } catch { }
  }, [galleryId]);

  const handleResetSecurity = async () => {
    try {
      const res = await fetch(`/api/admin/galleries/${galleryId}/security`, { method: 'POST' });
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data.error || 'Błąd resetowania blokady');
      toast(data.message || 'Blokada PIN zdjęta, historia prób wyczyszczona', 'success');
      fetchSecurityInfo();
      fetchGalleryData();
    } catch (err: any) {
      toast(err.message || 'Błąd resetowania blokady', 'error');
    }
  };

  const fetchGalleryData = useCallback(async () => {
    try {
      const res = await fetch(`/api/admin/galleries/${galleryId}`);
      if (res.status === 401) {
        router.push('/admin/login');
        return;
      }
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data.error || 'Nie znaleziono galerii');
      setGallery(data.gallery);
      setPhotos(data.photos || []);

      setEditTitle(data.gallery.title);
      setEditPin(data.gallery.pin_code);
      setEditMax(data.gallery.max_selections);
      setEditAllowZip(data.gallery.allow_zip_download === 1);
      setEditWelcome(data.gallery.welcome_text || '');
      setEditStatus(data.gallery.status || 'active');
    } catch {
      toast('Błąd ładowania danych sesji', 'error');
    } finally {
      setLoading(false);
    }
  }, [galleryId, router, toast]);

  useEffect(() => {
    fetchGalleryData();
    fetchSecurityInfo();
  }, [fetchGalleryData, fetchSecurityInfo]);

  const handleFileUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;

    const fileList = Array.from(files);
    const totalBatchBytes = fileList.reduce((acc, f) => acc + (f.size || 0), 0);
    setUploading(true);
    setUploadProgress({
      current: 0,
      total: fileList.length,
      loadedBytes: 0,
      totalBytes: totalBatchBytes,
      speedBps: 0,
      phase: 'uploading',
    });

    let totalUploaded = 0;
    let failedCount = 0;
    let firstErrorMessage: string | null = null;
    const isVideoFile = (f: File) => /\.(mp4|m4v)$/i.test(f.name) || f.type.startsWith('video/');

    // Upload videos 1-by-1 to avoid huge multipart payloads; photos in batches of 2
    const batches: File[][] = [];
    let currentPhotoBatch: File[] = [];
    for (const file of fileList) {
      if (isVideoFile(file)) {
        if (currentPhotoBatch.length > 0) {
          batches.push(currentPhotoBatch);
          currentPhotoBatch = [];
        }
        batches.push([file]);
      } else {
        currentPhotoBatch.push(file);
        if (currentPhotoBatch.length === 2) {
          batches.push(currentPhotoBatch);
          currentPhotoBatch = [];
        }
      }
    }
    if (currentPhotoBatch.length > 0) {
      batches.push(currentPhotoBatch);
    }

    let processedCount = 0;
    let committedBytes = 0;
    let lastSampleTime = Date.now();
    let lastSampleBytes = 0;
    let smoothedSpeedBps = 0;

    const reportProgress = (inFlightBytes: number, phase: 'uploading' | 'processing' = 'uploading') => {
      const totalLoaded = Math.min(totalBatchBytes, committedBytes + inFlightBytes);
      const now = Date.now();
      const dtSec = (now - lastSampleTime) / 1000;
      if (dtSec >= 0.25) {
        const deltaBytes = Math.max(0, totalLoaded - lastSampleBytes);
        const instantSpeed = deltaBytes / dtSec;
        smoothedSpeedBps = smoothedSpeedBps === 0 ? instantSpeed : smoothedSpeedBps * 0.7 + instantSpeed * 0.3;
        lastSampleTime = now;
        lastSampleBytes = totalLoaded;
      }
      setUploadProgress({
        current: processedCount,
        total: fileList.length,
        loadedBytes: totalLoaded,
        totalBytes: totalBatchBytes,
        speedBps: smoothedSpeedBps,
        phase,
      });
    };

    try {
      const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

      for (const chunk of batches) {
        const chunkTotalBytes = chunk.reduce((acc, f) => acc + (f.size || 0), 0);
        const oversized = chunk.find((f) => f.size > MAX_FILE_BYTES);
        if (oversized) {
          failedCount += chunk.length;
          if (!firstErrorMessage) {
            firstErrorMessage = `${oversized.name}: Plik przekracza maksymalny limit 2GB`;
          }
          processedCount += chunk.length;
          committedBytes += chunkTotalBytes;
          reportProgress(0);
          continue;
        }

        try {
          let result: { ok: boolean; status: number; data: any };
          if (chunk.length === 1 && isVideoFile(chunk[0])) {
            const videoFile = chunk[0];
            const CHUNK_BYTES = 20 * 1024 * 1024; // 20 MB chunks to bypass reverse-proxy 100MB limits (e.g. Cloudflare/Nginx)
            const totalChunks = Math.max(1, Math.ceil(videoFile.size / CHUNK_BYTES));
            const uploadId =
              typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                ? crypto.randomUUID()
                : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

            let lastRes: { ok: boolean; status: number; data: any } | null = null;
            for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
              const start = chunkIndex * CHUNK_BYTES;
              const end = Math.min(videoFile.size, start + CHUNK_BYTES);
              const slice = videoFile.slice(start, end);
              const isLastChunk = chunkIndex === totalChunks - 1;

              lastRes = await uploadWithProgress(`/api/admin/galleries/${galleryId}/upload`, {
                headers: {
                  'Content-Type': 'application/octet-stream',
                  'X-File-Name': encodeURIComponent(videoFile.name),
                  'X-Upload-Id': uploadId,
                  'X-Chunk-Index': String(chunkIndex),
                  'X-Total-Chunks': String(totalChunks),
                  'X-Total-Size': String(videoFile.size),
                },
                body: slice,
                onProgress: (loaded, total) => {
                  const isDoneSending = isLastChunk && loaded >= total;
                  reportProgress(start + loaded, isDoneSending ? 'processing' : 'uploading');
                },
              });

              if (!lastRes.ok) break;
            }
            result = lastRes!;
          } else {
            const formData = new FormData();
            for (const file of chunk) {
              formData.append('files', file);
            }
            result = await uploadWithProgress(`/api/admin/galleries/${galleryId}/upload`, {
              body: formData,
              onProgress: (loaded, total) => {
                const ratio = total > 0 ? Math.min(1, loaded / total) : 0;
                reportProgress(Math.round(chunkTotalBytes * ratio), loaded >= total ? 'processing' : 'uploading');
              },
            });
          }

          const { ok, status, data } = result;
          if (ok) {
            totalUploaded += data.count || 0;
            if (data.errors && Array.isArray(data.errors) && data.errors.length > 0) {
              failedCount += data.errors.length;
              if (!firstErrorMessage) {
                const firstErr = data.errors[0];
                firstErrorMessage = firstErr?.error
                  ? `${firstErr.filename}: ${firstErr.error}`
                  : null;
              }
            }
          } else {
            failedCount += chunk.length;
            if (!firstErrorMessage) {
              firstErrorMessage = data.error || `Błąd serwera (HTTP ${status})`;
            }
          }
        } catch (err: any) {
          failedCount += chunk.length;
          if (!firstErrorMessage) {
            firstErrorMessage = err?.message || 'Błąd połączenia podczas wysyłania pliku';
          }
        }

        processedCount += chunk.length;
        committedBytes += chunkTotalBytes;
        reportProgress(0);
      }

      if (failedCount === 0) {
        toast(`Wgrano pomyślnie ${totalUploaded} plików`, 'success');
      } else if (totalUploaded === 0 && firstErrorMessage) {
        toast(firstErrorMessage, 'error');
      } else {
        toast(
          firstErrorMessage
            ? `Wgrano ${totalUploaded} plików (${failedCount} z błędami: ${firstErrorMessage})`
            : `Wgrano ${totalUploaded} plików (${failedCount} z błędami)`,
          'error'
        );
      }

      fetchGalleryData();
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setUploading(false);
      setUploadProgress(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleConfirmDeletePhoto = async () => {
    if (!photoToDelete) return;
    setDeletingPhoto(true);

    try {
      const res = await fetch(`/api/admin/galleries/${galleryId}/photos/${photoToDelete.id}`, {
        method: 'DELETE',
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data.error || 'Błąd usuwania');
      toast('Usunięto zdjęcie', 'info');
      setPhotos((prev) => prev.filter((p) => p.id !== photoToDelete.id));
      setGallery((prev) => (prev && prev.cover_photo_id === photoToDelete.id ? { ...prev, cover_photo_id: undefined } : prev));
      setPhotoToDelete(null);
    } catch (err: any) {
      toast(err.message || 'Błąd usuwania zdjęcia', 'error');
    } finally {
      setDeletingPhoto(false);
    }
  };

  const handleConfirmDeleteAllPhotos = async () => {
    setDeletingAll(true);
    try {
      const res = await fetch(`/api/admin/galleries/${galleryId}/photos`, {
        method: 'DELETE',
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data.error || 'Błąd usuwania');
      toast('Wszystkie zdjęcia zostały usunięte', 'info');
      setPhotos([]);
      setGallery((prev) => (prev ? { ...prev, cover_photo_id: undefined } : prev));
      setDeleteAllModalOpen(false);
    } catch (err: any) {
      toast(err.message || 'Błąd usuwania wszystkich zdjęć', 'error');
    } finally {
      setDeletingAll(false);
    }
  };

  const handleSetCover = async (photoId: string) => {
    try {
      const res = await fetch(`/api/admin/galleries/${galleryId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cover_photo_id: photoId }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data.error || 'Błąd ustawiania okładki');
      toast('Ustawiono jako okładkę', 'success');
      setGallery((prev) => (prev ? { ...prev, cover_photo_id: photoId } : null));
    } catch (err: any) {
      toast(err.message || 'Błąd zapisu', 'error');
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await fetch(`/api/admin/galleries/${galleryId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: editTitle,
          pin_code: editPin,
          max_selections: editMax || 0,
          allow_zip_download: editAllowZip ? 1 : 0,
          welcome_text: editWelcome,
          status: editStatus,
        }),
      });

      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data.error || 'Błąd zapisu');
      toast('Zaktualizowano ustawienia', 'success');
      setSettingsOpen(false);
      fetchGalleryData();
    } catch (err: any) {
      toast(err.message || 'Błąd zapisu zmian', 'error');
    }
  };

  const handleOpenExport = async () => {
    try {
      const res = await fetch(`/api/admin/galleries/${galleryId}/export`);
      const data = await parseJsonResponse(res);
      setExportData(data);
      setExportModalOpen(true);
    } catch {
      toast('Błąd eksportu', 'error');
    }
  };

  const copyToClipboard = (text: string, formatName: string) => {
    navigator.clipboard?.writeText(text).then(() => {
      setCopiedFormat(formatName);
      toast(`Skopiowano (${formatName})`, 'success');
      setTimeout(() => setCopiedFormat(null), 2000);
    }).catch(() => {
      toast('Nie udało się skopiować do schowka', 'error');
    });
  };

  const copyClientShare = () => {
    if (!gallery) return;
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const isPublic = gallery.pin_code.trim() === '0000';
    const shareText = isPublic
      ? `Link do galerii: ${origin}/g/${gallery.slug}`
      : `Link do galerii: ${origin}/g/${gallery.slug}\nPIN: ${gallery.pin_code}`;
    navigator.clipboard?.writeText(shareText).then(() => {
      toast(isPublic ? 'Skopiowano link do galerii' : 'Skopiowano link i PIN', 'success');
    }).catch(() => {
      toast('Nie udało się skopiować linku', 'error');
    });
  };

  if (loading || !gallery) {
    return (
      <div className="app-container" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <p className="mono-meta">Ładowanie</p>
      </div>
    );
  }

  const selectedPhotos = photos.filter((p) => p.is_selected === 1);
  const displayPhotos = filterMode === 'selected' ? selectedPhotos : photos;

  return (
    <div className="app-container">
      {/* Top Navbar */}
      <AdminNavbar
        title={gallery.title}
        backHref="/admin"
        onOpenSettings={() => setSettingsOpen(true)}
        settingsTitle="Ustawienia sesji"
        extraActions={
          <Link
            href={`/g/${gallery.slug}`}
            target="_blank"
            className="btn btn-secondary nav-btn-responsive"
            title="Podgląd galerii klienta"
          >
            <ExternalLink size={14} />
            <span className="nav-btn-text">Podgląd</span>
          </Link>
        }
      />

      {/* Main Content */}
      <main className="main-content admin-main" style={{ maxWidth: '1600px', margin: '0 auto' }}>
        {/* Gallery Info Strip */}
        <div
          className="clean-card"
          style={{
            padding: '1.5rem',
            marginBottom: '2rem',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '1.25rem',
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.4rem' }}>
              <h1 className="serif-title" style={{ fontSize: '1.8rem', lineHeight: 1.1 }}>
                {gallery.title}
              </h1>
              {gallery.status === 'submitted' ? (
                <span className="badge badge-submitted">Zakończona</span>
              ) : gallery.status === 'delivered' ? (
                <span className="badge badge-delivered">Dostarczona</span>
              ) : gallery.status === 'archived' ? (
                <span className="badge badge-archived">Zarchiwizowana</span>
              ) : gallery.status === 'draft' ? (
                <span className="badge badge-draft">Szkic</span>
              ) : (
                <span className="badge badge-active">W trakcie</span>
              )}
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1.25rem', color: 'var(--text-muted)', fontSize: '0.8rem', letterSpacing: '0.04em' }}>
              <span>Data: <strong style={{ color: 'var(--text-primary)' }}>{gallery.shoot_date}</strong></span>
              <span>{gallery.pin_code === '0000' ? <strong style={{ color: 'var(--text-primary)' }}>Bez PIN (otwarta)</strong> : <>PIN: <strong style={{ color: 'var(--text-primary)' }}>{gallery.pin_code}</strong></>}</span>
              <span>Limit: <strong style={{ color: 'var(--text-primary)' }}>{gallery.max_selections ? `${gallery.max_selections}` : 'Brak'}</strong></span>
              <span>ZIP: <strong style={{ color: 'var(--text-primary)' }}>{gallery.allow_zip_download ? 'Tak' : 'Nie'}</strong></span>
            </div>

            {securityInfo && (securityInfo.isLocked || securityInfo.failedAttempts24h > 0) && (
              <div
                style={{
                  marginTop: '0.85rem',
                  padding: '0.65rem 0.85rem',
                  borderRadius: 'var(--radius-xs)',
                  background: securityInfo.isLocked ? 'rgba(239, 68, 68, 0.1)' : 'var(--bg-tertiary)',
                  border: `1px solid ${securityInfo.isLocked ? '#ef4444' : 'var(--border-subtle)'}`,
                  fontSize: '0.82rem',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '1rem',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  {securityInfo.isLocked ? (
                    <ShieldAlert size={16} color="#ef4444" />
                  ) : (
                    <ShieldCheck size={16} color="var(--text-muted)" />
                  )}
                  <span>
                    {securityInfo.isLocked
                      ? '⚠️ Galeria zablokowana ze względów bezpieczeństwa (wykryto próby brute-force na PIN).'
                      : `Błędne próby wpisania PIN (ostatnie 24h): ${securityInfo.failedAttempts24h}`}
                  </span>
                </div>

                <button
                  onClick={handleResetSecurity}
                  className="btn btn-secondary"
                  style={{ padding: '0.25rem 0.6rem', fontSize: '0.74rem' }}
                >
                  Odblokuj i zresetuj
                </button>
              </div>
            )}

            {gallery.client_notes && (
              <div
                style={{
                  marginTop: '0.85rem',
                  padding: '0.65rem 0.85rem',
                  borderRadius: 'var(--radius-xs)',
                  background: 'var(--bg-tertiary)',
                  fontSize: '0.82rem',
                  color: 'var(--text-secondary)',
                  borderLeft: '2px solid var(--text-primary)',
                }}
              >
                Notatka od klienta: {gallery.client_notes}
              </div>
            )}
          </div>

          {/* Quick Actions */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
            <button onClick={copyClientShare} className="btn btn-secondary" style={{ fontSize: '0.8rem' }}>
              <Copy size={13} /> Link i PIN
            </button>

            <button
              onClick={handleOpenExport}
              className="btn btn-primary"
              disabled={selectedPhotos.length === 0}
              style={{ fontSize: '0.8rem' }}
            >
              <FileText size={13} /> Eksportuj wybrane ({selectedPhotos.length})
            </button>

            <a
              href={`/api/admin/galleries/${gallery.id}/zip?selected=true`}
              download
              className={`btn btn-secondary ${selectedPhotos.length === 0 ? 'disabled' : ''}`}
              style={{
                pointerEvents: selectedPhotos.length === 0 ? 'none' : 'auto',
                opacity: selectedPhotos.length === 0 ? 0.4 : 1,
                fontSize: '0.8rem',
              }}
            >
              <Download size={13} /> ZIP (wybrane)
            </a>

            <a
              href={`/api/admin/galleries/${gallery.id}/zip`}
              download
              className="btn btn-secondary"
              style={{ fontSize: '0.8rem' }}
            >
              <Download size={13} /> ZIP (wszystkie)
            </a>
          </div>
        </div>

        {/* Minimal Dropzone */}
        <div
          className={`dropzone ${uploading ? 'active' : ''}`}
          style={{ marginBottom: '2.5rem' }}
          onClick={() => fileInputRef.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            handleFileUpload(e.dataTransfer.files);
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/jpeg,image/jpg,image/png,image/webp,image/heic,image/tiff,video/mp4,.mp4,.m4v"
            style={{ display: 'none' }}
            onChange={(e) => handleFileUpload(e.target.files)}
          />

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.5rem' }}>
            <Upload size={18} color="var(--text-muted)" />
            <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)' }}>
              {uploading
                ? uploadProgress
                  ? uploadProgress.phase === 'processing' && uploadProgress.loadedBytes >= uploadProgress.totalBytes
                    ? `Przetwarzanie na serwerze (${uploadProgress.current}/${uploadProgress.total})...`
                    : `Wysyłanie: ${Math.min(100, Math.round((uploadProgress.loadedBytes / Math.max(1, uploadProgress.totalBytes)) * 100))}% (${uploadProgress.current}/${uploadProgress.total} plików)`
                  : 'Przetwarzanie i konwersja WebP...'
                : 'Przeciągnij zdjęcia lub wideo tutaj (JPG, PNG, WebP, MP4 HEVC/AAC) lub kliknij, aby wybrać'}
            </p>
            {uploading && uploadProgress && uploadProgress.totalBytes > 0 ? (
              <div style={{ width: '100%', maxWidth: '420px', display: 'flex', flexDirection: 'column', gap: '0.4rem', alignItems: 'center' }}>
                <div
                  style={{
                    width: '100%',
                    height: '4px',
                    background: 'var(--border-hairline)',
                    borderRadius: 'var(--radius-full)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${Math.min(100, (uploadProgress.loadedBytes / Math.max(1, uploadProgress.totalBytes)) * 100)}%`,
                      height: '100%',
                      background: 'var(--text-primary)',
                      transition: 'width 180ms ease-out',
                    }}
                  />
                </div>
                <p className="mono-meta" style={{ fontSize: '0.72rem' }}>
                  {formatBytes(uploadProgress.loadedBytes)} / {formatBytes(uploadProgress.totalBytes)}
                  {uploadProgress.speedBps > 0 ? ` • ${formatSpeed(uploadProgress.speedBps)}` : ''}
                </p>
              </div>
            ) : (
              <p className="mono-meta">
                Automatyczna generacja miniatur WebP i bezpieczny transfer
              </p>
            )}
          </div>
        </div>

        {/* Controls */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <button
              onClick={() => setFilterMode('all')}
              className={`btn ${filterMode === 'all' ? 'btn-primary' : 'btn-ghost'}`}
              style={{ fontSize: '0.8rem', padding: '0.35rem 0.85rem' }}
            >
              Wszystkie ({photos.length})
            </button>
            <button
              onClick={() => setFilterMode('selected')}
              className={`btn ${filterMode === 'selected' ? 'btn-primary' : 'btn-ghost'}`}
              style={{ fontSize: '0.8rem', padding: '0.35rem 0.85rem' }}
            >
              Wybrane ({selectedPhotos.length})
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
            {photos.length > 0 && (
              <button
                type="button"
                onClick={() => setDeleteAllModalOpen(true)}
                className="btn btn-danger"
                style={{ fontSize: '0.78rem', padding: '0.3rem 0.75rem', gap: '0.35rem' }}
                title="Usuń wszystkie zdjęcia z tej galerii"
              >
                <Trash2 size={13} />
                <span>Usuń wszystkie</span>
              </button>
            )}
            <span className="mono-meta">
              {displayPhotos.length} zdjęć
            </span>
          </div>
        </div>

        {/* Photos Grid */}
        {displayPhotos.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '4rem', color: 'var(--text-muted)' }}>
            <p className="mono-meta">Brak zdjęć do wyświetlenia</p>
          </div>
        ) : (
          <div className="masonry-container">
            {displayPhotos.map((photo) => {
              const isCover = gallery.cover_photo_id === photo.id;
              const isSelected = photo.is_selected === 1;

              return (
                <div
                  key={photo.id}
                  className={`masonry-item ${isSelected ? 'is-selected' : ''}`}
                >
                  <img
                    src={`/api/media/${photo.thumb_path}`}
                    alt={photo.filename}
                    loading="lazy"
                  />

                  {photo.media_type === 'video' && (
                    <span className="video-duration-pill">
                      <Play size={10} fill="currentColor" />
                      <span>{formatVideoDuration(photo.duration)}</span>
                    </span>
                  )}

                  {/* Badges */}
                  <div
                    style={{
                      position: 'absolute',
                      top: '0.6rem',
                      left: '0.6rem',
                      display: 'flex',
                      gap: '0.35rem',
                    }}
                  >
                    {isCover && (
                      <span className="badge badge-submitted" style={{ padding: '0.15rem 0.45rem' }}>
                        Okładka
                      </span>
                    )}
                    {isSelected && (
                      <span
                        className="badge"
                        style={{
                          background: 'var(--accent-heart)',
                          color: '#fff',
                          border: 'none',
                          padding: '0.15rem 0.45rem',
                        }}
                      >
                        Wybrane
                      </span>
                    )}
                  </div>

                  {/* Overlay Controls */}
                  <div className="photo-overlay">
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.35rem' }}>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSetCover(photo.id);
                        }}
                        className="btn btn-secondary btn-icon"
                        style={{ width: '32px', height: '32px', background: 'rgba(0,0,0,0.6)' }}
                        title="Ustaw jako okładkę"
                      >
                        <Star size={13} color="#fff" />
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setPhotoToDelete({ id: photo.id, filename: photo.filename });
                        }}
                        className="btn btn-danger btn-icon"
                        style={{ width: '32px', height: '32px', background: 'rgba(0,0,0,0.6)' }}
                        title="Usuń zdjęcie"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>

                    <div className="photo-filename">{photo.filename}</div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </main>

      {/* Export Modal */}
      {exportModalOpen && exportData && (
        <div className="modal-overlay" onClick={() => setExportModalOpen(false)}>
          <div className="modal-card" style={{ maxWidth: '600px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.5rem' }}>
              <div>
                <h2 className="serif-title" style={{ fontSize: '1.6rem' }}>Eksport selekcji</h2>
                <p className="mono-meta" style={{ marginTop: '0.2rem' }}>
                  {exportData.count} wybranych kadrów
                </p>
              </div>
              <button onClick={() => setExportModalOpen(false)} style={{ color: 'var(--text-muted)' }}>
                <X size={18} />
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', marginBottom: '1.75rem' }}>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                  <label className="form-label" style={{ marginBottom: 0 }}>
                    Przecinki (Capture One / Lightroom)
                  </label>
                  <button
                    onClick={() => copyToClipboard(exportData.commaSeparated, 'Przecinki')}
                    className="btn btn-secondary"
                    style={{ padding: '0.25rem 0.6rem', fontSize: '0.72rem' }}
                  >
                    {copiedFormat === 'Przecinki' ? <Check size={11} /> : <Copy size={11} />}
                    Kopiuj
                  </button>
                </div>
                <textarea
                  readOnly
                  className="form-textarea"
                  rows={3}
                  value={exportData.commaSeparated}
                  style={{ fontSize: '0.78rem', fontFamily: 'monospace' }}
                />
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                  <label className="form-label" style={{ marginBottom: 0 }}>
                    Spacje (Filtr Lightroom)
                  </label>
                  <button
                    onClick={() => copyToClipboard(exportData.spaceSeparated, 'Spacje')}
                    className="btn btn-secondary"
                    style={{ padding: '0.25rem 0.6rem', fontSize: '0.72rem' }}
                  >
                    {copiedFormat === 'Spacje' ? <Check size={11} /> : <Copy size={11} />}
                    Kopiuj
                  </button>
                </div>
                <textarea
                  readOnly
                  className="form-textarea"
                  rows={2}
                  value={exportData.spaceSeparated}
                  style={{ fontSize: '0.78rem', fontFamily: 'monospace' }}
                />
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                  <label className="form-label" style={{ marginBottom: 0 }}>
                    Bez rozszerzeń (.JPG)
                  </label>
                  <button
                    onClick={() => copyToClipboard(exportData.withoutExtension, 'Bez rozszerzeń')}
                    className="btn btn-secondary"
                    style={{ padding: '0.25rem 0.6rem', fontSize: '0.72rem' }}
                  >
                    {copiedFormat === 'Bez rozszerzeń' ? <Check size={11} /> : <Copy size={11} />}
                    Kopiuj
                  </button>
                </div>
                <textarea
                  readOnly
                  className="form-textarea"
                  rows={2}
                  value={exportData.withoutExtension}
                  style={{ fontSize: '0.78rem', fontFamily: 'monospace' }}
                />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <a
                href={`/api/admin/galleries/${gallery.id}/export?download=true`}
                download
                className="btn btn-secondary"
                style={{ fontSize: '0.8rem' }}
              >
                <Download size={13} /> Pobierz selekcja.txt
              </a>

              <button onClick={() => setExportModalOpen(false)} className="btn btn-primary" style={{ fontSize: '0.8rem' }}>
                Zamknij
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Settings Modal */}
      {settingsOpen && (
        <div className="modal-overlay" onClick={() => setSettingsOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.5rem' }}>
              <h2 className="serif-title" style={{ fontSize: '1.6rem' }}>Ustawienia sesji</h2>
              <button onClick={() => setSettingsOpen(false)} style={{ color: 'var(--text-muted)' }}>
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveSettings}>
              <div className="form-group">
                <label className="form-label">Tytuł</label>
                <input
                  type="text"
                  className="form-input"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  required
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                <div className="form-group">
                  <label className="form-label">PIN</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={12}
                    className="form-input"
                    value={editPin}
                    onChange={(e) => setEditPin(e.target.value.replace(/\D/g, ''))}
                    required
                  />
                  <span style={{ display: 'block', marginTop: '0.3rem', fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                    Wpisz 0000, aby wyłączyć ochronę PIN.
                  </span>
                </div>

                <div className="form-group">
                  <label className="form-label">Limit ujęć</label>
                  <input
                    type="number"
                    className="form-input"
                    value={editMax}
                    onChange={(e) => setEditMax(e.target.value === '' ? '' : Number(e.target.value))}
                    min={0}
                  />
                </div>
              </div>

              <div className="form-group">
                <label className="form-label">Status galerii</label>
                <select
                  className="form-input"
                  value={editStatus}
                  onChange={(e) => setEditStatus(e.target.value as any)}
                >
                  <option value="active">Aktywna (klient może wybierać zdjęcia)</option>
                  <option value="delivered">Dostarczona (pobieranie wszystkich zdjęć bez selekcji)</option>
                  <option value="submitted">Przesłana (selekcja zatwierdzona przez klienta)</option>
                  <option value="archived">Zarchiwizowana (ukryta przed klientem)</option>
                  <option value="draft">Szkic (niewidoczna)</option>
                </select>
              </div>

              <div className="form-group">
                <label className="form-label">Wiadomość powitalna</label>
                <textarea
                  className="form-textarea"
                  rows={2}
                  value={editWelcome}
                  onChange={(e) => setEditWelcome(e.target.value)}
                />
              </div>

              <div className="form-group">
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.5rem',
                    cursor: 'pointer',
                    fontSize: '0.82rem',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={editAllowZip}
                    onChange={(e) => setEditAllowZip(e.target.checked)}
                    style={{ accentColor: 'var(--text-primary)' }}
                  />
                  <span>Zezwalaj na pobieranie ZIP po zakończonej selekcji</span>
                </label>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', marginTop: '1.75rem' }}>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  className="btn btn-secondary"
                >
                  Anuluj
                </button>
                <button type="submit" className="btn btn-primary">
                  Zapisz
                </button>
              </div>

              {photos.length > 0 && (
                <div style={{ marginTop: '1.75rem', paddingTop: '1.25rem', borderTop: '1px solid var(--border-hairline)' }}>
                  <label className="form-label" style={{ color: '#ef4444', marginBottom: '0.5rem' }}>
                    Strefa niebezpieczna
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setSettingsOpen(false);
                      setDeleteAllModalOpen(true);
                    }}
                    className="btn btn-danger"
                    style={{ width: '100%', fontSize: '0.8rem', justifyContent: 'center' }}
                  >
                    <Trash2 size={13} /> Usuń wszystkie zdjęcia ({photos.length})
                  </button>
                </div>
              )}
            </form>
          </div>
        </div>
      )}

      {/* Delete Photo Confirmation Modal */}
      {photoToDelete && (
        <div className="modal-overlay" onClick={() => !deletingPhoto && setPhotoToDelete(null)}>
          <div className="modal-card" style={{ maxWidth: '420px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem' }}>
              <h2 className="serif-title" style={{ fontSize: '1.35rem', color: '#ef4444' }}>
                Usuń zdjęcie
              </h2>
              <button
                type="button"
                onClick={() => !deletingPhoto && setPhotoToDelete(null)}
                style={{ color: 'var(--text-muted)' }}
                disabled={deletingPhoto}
              >
                <X size={18} />
              </button>
            </div>

            <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)', lineHeight: 1.6, marginBottom: '1.5rem' }}>
              Czy na pewno chcesz usunąć plik <strong style={{ color: 'var(--text-primary)' }}>{photoToDelete.filename}</strong>?
              Zdjęcie oraz jego zoptymalizowane miniatury zostaną trwale wykasowane z serwera.
            </p>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
              <button
                type="button"
                onClick={() => setPhotoToDelete(null)}
                className="btn btn-secondary"
                disabled={deletingPhoto}
              >
                Anuluj
              </button>
              <button
                type="button"
                onClick={handleConfirmDeletePhoto}
                className="btn btn-danger-solid"
                disabled={deletingPhoto}
                style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}
              >
                <Trash2 size={14} />
                <span>{deletingPhoto ? 'Usuwanie...' : 'Usuń zdjęcie'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete All Photos Confirmation Modal */}
      {deleteAllModalOpen && (
        <div className="modal-overlay" onClick={() => !deletingAll && setDeleteAllModalOpen(false)}>
          <div className="modal-card" style={{ maxWidth: '440px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem' }}>
              <h2 className="serif-title" style={{ fontSize: '1.35rem', color: '#ef4444' }}>
                Usuń wszystkie zdjęcia
              </h2>
              <button
                type="button"
                onClick={() => !deletingAll && setDeleteAllModalOpen(false)}
                style={{ color: 'var(--text-muted)' }}
                disabled={deletingAll}
              >
                <X size={18} />
              </button>
            </div>

            <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)', lineHeight: 1.6, marginBottom: '1.5rem' }}>
              Czy na pewno chcesz usunąć <strong>wszystkie zdjęcia ({photos.length})</strong> z tej galerii?
              Wszystkie pliki oryginalne, podglądy oraz miniatury zostaną trwale wykasowane z serwera. Tej operacji nie można cofnąć.
            </p>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
              <button
                type="button"
                onClick={() => setDeleteAllModalOpen(false)}
                className="btn btn-secondary"
                disabled={deletingAll}
              >
                Anuluj
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteAllPhotos}
                className="btn btn-danger-solid"
                disabled={deletingAll}
                style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}
              >
                <Trash2 size={14} />
                <span>{deletingAll ? 'Usuwanie...' : 'Usuń wszystkie'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
