import { NextRequest, NextResponse } from 'next/server';
import db, { parseSqliteDate } from '@/lib/db';
import { verifyClientToken, extractClientToken, createClientToken, isGalleryPublic } from '@/lib/auth';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  const { slug } = await params;

  try {
    const gallery = db.prepare(`
      SELECT 
        g.id, g.slug, g.title, g.shoot_date, g.welcome_text,
        g.max_selections, g.allow_zip_download, g.status,
        g.submitted_at, g.client_notes, g.pin_version, g.pin_locked_until,
        g.pin_code,
        (SELECT thumb_path FROM photos p WHERE p.id = g.cover_photo_id) AS cover_thumb,
        (SELECT thumb_path FROM photos p WHERE p.gallery_id = g.id ORDER BY p.order_index ASC, p.created_at ASC LIMIT 1) AS fallback_thumb
      FROM galleries g
      WHERE g.slug = ?
    `).get(slug) as any;

    if (!gallery || gallery.status === 'draft') {
      return NextResponse.json({ error: 'Galeria nie istnieje' }, { status: 404 });
    }

    if (gallery.status === 'archived') {
      return NextResponse.json({ error: 'Galeria została zarchiwizowana i nie jest już dostępna.' }, { status: 403 });
    }

    const isPublic = isGalleryPublic(gallery.pin_code);
    delete gallery.pin_code;

    if (!isPublic && gallery.pin_locked_until) {
      const lockExpiry = parseSqliteDate(gallery.pin_locked_until).getTime();
      if (lockExpiry > Date.now()) {
        const remainingMinutes = Math.max(1, Math.ceil((lockExpiry - Date.now()) / (1000 * 60)));
        return NextResponse.json({
          error: remainingMinutes > 1000
            ? 'Galeria została zablokowana ze względów bezpieczeństwa po wielokrotnych błędnych próbach wprowadzenia PIN. Skontaktuj się z fotografem w celu odblokowania.'
            : `Galeria została zablokowana ze względów bezpieczeństwa. Spróbuj ponownie za ${remainingMinutes} min lub skontaktuj się z fotografem.`,
          locked: true,
          unlocked: false,
        }, { status: 423 });
      }
    }

    let token = extractClientToken(req, gallery.id);
    const isAuthorized = isPublic || (token ? verifyClientToken(token, gallery.id, gallery.pin_version) : false);
    if (isPublic && (!token || !verifyClientToken(token, gallery.id, gallery.pin_version))) {
      token = createClientToken(gallery.id, gallery.pin_version);
    }

    if (!isAuthorized) {
      return NextResponse.json({
        unlocked: false,
        gallery: {
          id: gallery.id,
          slug: gallery.slug,
          title: gallery.title,
          shoot_date: gallery.shoot_date,
          cover_thumb: gallery.cover_thumb || gallery.fallback_thumb,
        },
      });
    }

    // Client is authorized -> return full gallery with photos & selections
    const photos = db.prepare(`
      SELECT 
        p.id, p.filename, p.thumb_path, p.preview_path, p.original_path,
        p.width, p.height, p.aspect_ratio, p.order_index,
        p.media_type, p.duration,
        CASE WHEN s.id IS NOT NULL THEN 1 ELSE 0 END AS is_selected
      FROM photos p
      LEFT JOIN selections s ON s.photo_id = p.id AND s.gallery_id = p.gallery_id
      WHERE p.gallery_id = ?
      ORDER BY p.order_index ASC, p.created_at ASC
    `).all(gallery.id);

    const selections = db.prepare('SELECT photo_id FROM selections WHERE gallery_id = ?').all(gallery.id) as { photo_id: string }[];
    const selectedIds = selections.map(s => s.photo_id);

    const res = NextResponse.json({
      unlocked: true,
      token: token || undefined,
      gallery,
      photos,
      selectedIds,
      totalPhotos: photos.length,
      selectedCount: selectedIds.length,
    });

    if (token) {
      res.cookies.set(`photogal_client_${gallery.id}`, token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production' && process.env.ALLOW_HTTP !== 'true',
        sameSite: 'lax',
        path: '/',
        maxAge: 60 * 60 * 24 * 30, // 30 days
      });
    }

    return res;
  } catch (error) {
    console.error('Client gallery error:', error);
    return NextResponse.json({ error: 'Błąd serwera' }, { status: 500 });
  }
}
