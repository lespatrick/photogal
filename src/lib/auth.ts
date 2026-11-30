import crypto from 'crypto';
import util from 'util';
import { cookies, headers } from 'next/headers';
import db from './db';

import type { NextRequest } from 'next/server';

const scryptAsync = util.promisify(crypto.scrypt);

let cachedAuthSecret: string | null = null;

export function getAuthSecret(): string {
  if (cachedAuthSecret) return cachedAuthSecret;
  if (process.env.AUTH_SECRET) {
    cachedAuthSecret = process.env.AUTH_SECRET;
    return cachedAuthSecret;
  }

  // Load or generate persistent random secret from settings table in SQLite
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('auth_secret') as { value: string } | undefined;
    if (row?.value) {
      cachedAuthSecret = row.value;
      return cachedAuthSecret;
    }

    const generated = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('auth_secret', generated);
    cachedAuthSecret = generated;
    return cachedAuthSecret;
  } catch {
    // Fallback if DB is not ready during tests/bootstrap (do NOT poison cachedAuthSecret)
    const ephemeral = crypto.randomBytes(32).toString('hex');
    return ephemeral;
  }
}

export const SESSION_COOKIE_NAME = 'photogal_admin_session';
export const CLIENT_COOKIE_PREFIX = 'photogal_client_';

export async function hashPassword(password: string, saltHex?: string): Promise<string> {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derivedKey.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  try {
    const [salt, key] = storedHash.split(':');
    if (!salt || !key) return false;
    const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
    const keyBuf = Buffer.from(key, 'hex');
    if (keyBuf.length !== derivedKey.length) return false;
    return crypto.timingSafeEqual(keyBuf, derivedKey);
  } catch {
    return false;
  }
}

export function signToken(data: string): string {
  const secret = getAuthSecret();
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(data);
  const signature = hmac.digest('hex');
  return `${Buffer.from(data).toString('base64url')}.${signature}`;
}

export function verifyToken(token: string): string | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encodedData, signature] = parts;
    const data = Buffer.from(encodedData, 'base64url').toString('utf-8');
    const secret = getAuthSecret();
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(data);
    const expectedSignature = hmac.digest('hex');
    const sigBuf = Buffer.from(signature, 'hex');
    const expectedSigBuf = Buffer.from(expectedSignature, 'hex');
    if (sigBuf.length !== expectedSigBuf.length) return null;
    if (crypto.timingSafeEqual(sigBuf, expectedSigBuf)) {
      return data;
    }
    return null;
  } catch {
    return null;
  }
}

export async function createAdminSession(adminId: string) {
  const cookieStore = await cookies();
  const admin = db.prepare('SELECT id, token_version FROM admins WHERE id = ?').get(adminId) as { id: string; token_version?: number } | undefined;
  const tokenVersion = admin?.token_version || 1;
  const payload = JSON.stringify({
    adminId,
    tokenVersion,
    exp: Date.now() + 1000 * 60 * 60 * 24 * 7, // 7 days
  });
  const token = signToken(payload);
  cookieStore.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production' && process.env.ALLOW_HTTP !== 'true',
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 7,
  });
  return token;
}

export async function verifyAdminSession(req?: Request | NextRequest): Promise<boolean> {
  const id = await getAdminSessionId(req);
  return !!id;
}

export async function getAdminSessionId(req?: Request | NextRequest): Promise<string | null> {
  // 1. Check for Authorization Bearer token or X-API-Key header
  let authHeader: string | null = null;
  let apiKeyHeader: string | null = null;

  if (req?.headers) {
    authHeader = req.headers.get('authorization');
    apiKeyHeader = req.headers.get('x-api-key');
  } else {
    try {
      const headerList = await headers();
      authHeader = headerList.get('authorization');
      apiKeyHeader = headerList.get('x-api-key');
    } catch {}
  }

  const tokenCandidate = apiKeyHeader || (authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null);

  if (tokenCandidate) {
    // If it's a personal access token (starts with pg_live_)
    if (tokenCandidate.startsWith('pg_live_')) {
      try {
        const tokenHash = crypto.createHash('sha256').update(tokenCandidate).digest('hex');
        const tokenRow = db.prepare('SELECT id, admin_id FROM api_tokens WHERE token_hash = ?').get(tokenHash) as { id: string; admin_id: string } | undefined;
        if (tokenRow) {
          db.prepare("UPDATE api_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?").run(tokenRow.id);
          return tokenRow.admin_id;
        }
      } catch (err) {
        console.error('API token verification error:', err);
      }
    } else {
      // Check if it's a signed JWT/HMAC token
      const verified = verifyToken(tokenCandidate);
      if (verified) {
        try {
          const data = JSON.parse(verified);
          if (data.adminId && data.exp > Date.now()) {
            const admin = db.prepare('SELECT id, token_version FROM admins WHERE id = ?').get(data.adminId) as { id: string; token_version?: number } | undefined;
            if (admin && (data.tokenVersion ?? 1) === (admin.token_version ?? 1)) {
              return admin.id;
            }
          }
        } catch {}
      }
    }
  }

  // 2. Check for cookie-based session
  let sessionToken: string | undefined;

  if (req && 'cookies' in req && typeof (req as any).cookies?.get === 'function') {
    sessionToken = (req as any).cookies.get(SESSION_COOKIE_NAME)?.value;
  }
  if (!sessionToken && req?.headers) {
    const cookieHeader = req.headers.get('cookie');
    if (cookieHeader) {
      const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE_NAME}=([^;]+)`));
      if (match) sessionToken = decodeURIComponent(match[1]);
    }
  }
  if (!sessionToken) {
    try {
      const cookieStore = await cookies();
      sessionToken = cookieStore.get(SESSION_COOKIE_NAME)?.value;
    } catch {
      return null;
    }
  }
  if (!sessionToken) return null;

  const verified = verifyToken(sessionToken);
  if (!verified) return null;

  try {
    const data = JSON.parse(verified);
    if (!data.adminId || data.exp < Date.now()) return null;
    const row = db.prepare('SELECT id, token_version FROM admins WHERE id = ?').get(data.adminId) as { id: string; token_version?: number } | undefined;
    if (!row) return null;
    // Enforce token version to invalidate sessions on password reset
    const tokenVersion = data.tokenVersion ?? 1;
    const adminVersion = row.token_version ?? 1;
    if (tokenVersion !== adminVersion) {
      return null;
    }
    return row.id;
  } catch {
    return null;
  }
}

export function generateApiToken(): { rawToken: string; tokenHash: string } {
  const rawToken = `pg_live_${crypto.randomBytes(24).toString('hex')}`;
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  return { rawToken, tokenHash };
}

export function hashApiToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function destroyAdminSession() {
  try {
    const cookieStore = await cookies();
    cookieStore.delete(SESSION_COOKIE_NAME);
  } catch {}
}

// Client PIN verification token
export function isGalleryPublic(pinCode?: string | null): boolean {
  return (pinCode || '').trim() === '0000';
}

export function createClientToken(galleryId: string, pinVersion?: number): string {
  const payload = JSON.stringify({
    galleryId,
    pinVersion: pinVersion || 1,
    exp: Date.now() + 1000 * 60 * 60 * 24 * 30, // 30 days
  });
  return signToken(payload);
}

export function verifyClientToken(token: string, expectedGalleryId: string, expectedPinVersion?: number): boolean {
  const verified = verifyToken(token);
  if (!verified) return false;
  try {
    const data = JSON.parse(verified);
    if (data.galleryId !== expectedGalleryId || data.exp <= Date.now()) return false;
    if (expectedPinVersion !== undefined) {
      const tokenPinVersion = data.pinVersion ?? 1;
      if (tokenPinVersion !== expectedPinVersion) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function extractClientIp(req: NextRequest): string {
  // If explicitly configured behind Cloudflare, cf-connecting-ip is trusted
  if (process.env.TRUST_CLOUDFLARE === 'true') {
    const cfIp = req.headers.get('cf-connecting-ip');
    if (cfIp) {
      const clean = cfIp.trim().replace(/[^a-fA-F0-9:.]/g, '').substring(0, 45);
      if (clean) return clean;
    }
  }

  // Only trust reverse proxy headers if TRUST_PROXY is explicitly enabled
  if (process.env.TRUST_PROXY === 'true') {
    // Prioritize verified X-Real-IP set by reverse proxy (e.g. Nginx proxy_set_header X-Real-IP $remote_addr)
    const realIp = req.headers.get('x-real-ip');
    if (realIp) {
      const clean = realIp.trim().replace(/[^a-fA-F0-9:.]/g, '').substring(0, 45);
      if (clean) return clean;
    }

    // Fallback: use the rightmost IP appended by the trusted reverse proxy to defeat client spoofing
    const forwarded = req.headers.get('x-forwarded-for');
    if (forwarded) {
      const list = forwarded.split(',').map((s) => s.trim().replace(/[^a-fA-F0-9:.]/g, '')).filter(Boolean);
      if (list.length > 0) {
        return list[list.length - 1].substring(0, 45);
      }
    }
  }

  const directIp = (req as any).ip;
  if (directIp) {
    const clean = String(directIp).trim().replace(/[^a-fA-F0-9:.]/g, '').substring(0, 45);
    if (clean) return clean;
  }

  return '127.0.0.1';
}

export function extractClientToken(req: NextRequest, galleryId?: string): string | null {
  const headerToken = req.headers.get('x-client-token');
  if (headerToken) return headerToken;

  if (galleryId) {
    const cookieToken = req.cookies.get(`${CLIENT_COOKIE_PREFIX}${galleryId}`)?.value;
    if (cookieToken) return cookieToken;
  }

  const queryToken = req.nextUrl.searchParams.get('token');
  if (queryToken && queryToken !== 'null' && queryToken !== 'undefined') return queryToken;

  if (galleryId) {
    return null;
  }

  // Fallback: check all cookies starting with photogal_client_ only when galleryId is omitted
  for (const cookie of req.cookies.getAll()) {
    if (cookie.name.startsWith(CLIENT_COOKIE_PREFIX)) {
      return cookie.value;
    }
  }

  return null;
}
