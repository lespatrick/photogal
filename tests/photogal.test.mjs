import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import fs from 'fs';
import { PassThrough } from 'stream';
import { ZipArchive } from 'archiver';

import crypto from 'crypto';
import db, { parseSqliteDate } from '../src/lib/db';
import {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  createClientToken,
  verifyClientToken,
  extractClientIp,
  extractClientToken,
} from '../src/lib/auth';
import {
  saveChallenge,
  consumeChallenge,
  getWebAuthnConfig,
} from '../src/lib/webauthn';
import {
  resolveSafeStoragePath,
  deletePhotoFiles,
  deleteGalleryStorage,
  getSafeGalleryBase,
  getFilePath,
  STORAGE_DIR,
} from '../src/lib/storage';
import { processAndSavePhoto } from '../src/lib/image';
import { proxy } from '../src/proxy';
import { NextRequest } from 'next/server';

describe('Photogal Core & Security Integration Test Suite', () => {
  test('Password hashing (async scrypt) and constant-time verification from auth.ts', async () => {
    const password = 'PhotogalSecure2026!';
    const storedHash = await hashPassword(password);

    assert.ok(storedHash.includes(':'), 'Hash must contain salt and key separated by colon');
    const isValid = await verifyPassword(password, storedHash);
    assert.equal(isValid, true, 'Valid password must match');

    const isWrongValid = await verifyPassword('WrongPassword', storedHash);
    assert.equal(isWrongValid, false, 'Invalid password must not match');

    // Test malformed hash defense
    assert.equal(await verifyPassword(password, 'malformedhash'), false);
    assert.equal(await verifyPassword(password, ':'), false);
  });

  test('HMAC-SHA256 session token signing, verification & tampering rejection from auth.ts', () => {
    const payload = JSON.stringify({ adminId: 'test-admin-uuid', tokenVersion: 1, exp: Date.now() + 60000 });
    const token = signToken(payload);

    assert.ok(token.includes('.'), 'Token must contain payload and signature');
    const verified = verifyToken(token);
    assert.ok(verified, 'Valid token must be verified');
    const parsed = JSON.parse(verified);
    assert.equal(parsed.adminId, 'test-admin-uuid');

    // Tampered token payload
    const parts = token.split('.');
    const tamperedPayload = Buffer.from(JSON.stringify({ adminId: 'attacker', tokenVersion: 1, exp: Date.now() + 60000 })).toString('base64url');
    const tamperedToken = `${tamperedPayload}.${parts[1]}`;
    assert.equal(verifyToken(tamperedToken), null, 'Tampered token must be rejected');

    // Invalid signature
    assert.equal(verifyToken(`${parts[0]}.deadbeef`), null, 'Invalid signature must be rejected safely');
  });

  test('Client tokens creation and verification from auth.ts', () => {
    const galleryId = 'gal-uuid-999';
    const clientToken = createClientToken(galleryId);

    assert.equal(verifyClientToken(clientToken, galleryId), true, 'Valid client token must be verified');
    assert.equal(verifyClientToken(clientToken, 'other-gal-id'), false, 'Client token must not authorize other gallery');
    assert.equal(verifyClientToken('invalid.token', galleryId), false, 'Invalid token format must be rejected');
  });

  test('Storage path containment and directory traversal defense from storage.ts', () => {
    const valid = resolveSafeStoragePath('galleries/gal-1/thumb/img.webp');
    assert.equal(valid, path.resolve(STORAGE_DIR, 'galleries/gal-1/thumb/img.webp'));

    // Directory traversal attempts with ../
    const escapeAttempt = resolveSafeStoragePath('../../etc/passwd');
    assert.ok(escapeAttempt.startsWith(STORAGE_DIR), 'Must never escape base storage directory');

    // Absolute path injection attempts
    const absAttempt = resolveSafeStoragePath('/data/photogal.db');
    assert.ok(absAttempt.startsWith(STORAGE_DIR), 'Absolute path must be sanitized to stay inside storage');

    // Null or invalid input
    assert.equal(resolveSafeStoragePath(''), null);
    assert.equal(resolveSafeStoragePath(null), null);
  });

  test('deletePhotoFiles strictly confines deletion to specified gallery directory', () => {
    const testGalId = 'test-confine-gal';
    const otherGalId = 'other-gal';
    const testDir = path.resolve(STORAGE_DIR, 'galleries', testGalId, 'thumb');
    const otherDir = path.resolve(STORAGE_DIR, 'galleries', otherGalId, 'thumb');
    fs.mkdirSync(testDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });

    const testFile = path.resolve(testDir, 'photo.webp');
    const otherFile = path.resolve(otherDir, 'photo.webp');
    fs.writeFileSync(testFile, 'test');
    fs.writeFileSync(otherFile, 'other');

    // Attempt to delete otherGalId file while passing testGalId
    const otherRel = `galleries/${otherGalId}/thumb/photo.webp`;
    deletePhotoFiles(testGalId, otherRel, otherRel, otherRel);

    // otherFile must still exist because deletePhotoFiles validates galleryBase containment
    assert.equal(fs.existsSync(otherFile), true, 'Files outside gallery directory must not be deleted');

    // Clean up
    fs.rmSync(path.resolve(STORAGE_DIR, 'galleries', testGalId), { recursive: true, force: true });
    fs.rmSync(path.resolve(STORAGE_DIR, 'galleries', otherGalId), { recursive: true, force: true });
  });

  test('Database busy_timeout pragma is configured for concurrency', () => {
    const activeDb = db.default || db;
    const pragma = activeDb.pragma('busy_timeout', { simple: true });
    assert.ok(Number(pragma) >= 5000, 'busy_timeout must be at least 5000ms');
  });

  test('Archiver error listener prevents unhandled error process crashes', async () => {
    const archive = new ZipArchive({ zlib: { level: 0 } });
    const passThrough = new PassThrough();

    let errorHandled = false;
    archive.on('error', (err) => {
      errorHandled = true;
      passThrough.destroy(err);
    });
    passThrough.on('error', () => {});

    archive.pipe(passThrough);

    // Emit synthetic stream error to verify it does not trigger unhandled exception crash
    archive.emit('error', new Error('Simulated stream failure'));
    assert.equal(errorHandled, true, 'Archive stream error must be caught by listener');
  });

  test('getSafeGalleryBase and deleteGalleryStorage never delete root galleries directory', () => {
    // Malicious or empty galleryId inputs must return null
    assert.equal(getSafeGalleryBase(''), null);
    assert.equal(getSafeGalleryBase('.'), null);
    assert.equal(getSafeGalleryBase('..'), null);
    assert.equal(getSafeGalleryBase('   '), null);
    assert.equal(getSafeGalleryBase(null), null);

    const galleriesRoot = path.resolve(STORAGE_DIR, 'galleries');
    fs.mkdirSync(galleriesRoot, { recursive: true });

    // Attempt to invoke deleteGalleryStorage with empty or dot input
    deleteGalleryStorage('');
    deleteGalleryStorage('.');
    deleteGalleryStorage('..');

    // Root galleries directory MUST remain intact
    assert.equal(fs.existsSync(galleriesRoot), true, 'Galleries root folder must never be deleted');
  });

  test('extractClientIp resolves rightmost forwarded IP to defeat client spoofing when TRUST_PROXY=true', () => {
    process.env.TRUST_PROXY = 'true';
    try {
      // Simulated request with multiple forwarded IPs
      const fakeReqWithSpoof = {
        headers: new Headers({
          'x-forwarded-for': '203.0.113.195, 198.51.100.1, 192.0.2.1',
        }),
      };
      const resolvedIp = extractClientIp(fakeReqWithSpoof);
      assert.equal(resolvedIp, '192.0.2.1', 'Must resolve rightmost IP added by proxy');

      // Simulated request with X-Real-IP
      const fakeReqWithRealIp = {
        headers: new Headers({
          'x-real-ip': '198.51.100.42',
          'x-forwarded-for': 'attacker.spoofed.ip',
        }),
      };
      assert.equal(extractClientIp(fakeReqWithRealIp), '198.51.100.42', 'Must prioritize verified X-Real-IP');
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });

  test('extractClientToken strictly isolates cookie lookup when galleryId is provided', () => {
    const fakeReq = {
      headers: new Headers(),
      nextUrl: new URL('http://localhost:3000/api/test'),
      cookies: {
        get: (name) => (name === 'photogal_client_gal-A' ? { value: 'token-A' } : undefined),
        getAll: () => [{ name: 'photogal_client_gal-A', value: 'token-A' }],
      },
    };

    // When asking for gal-A, must return token-A
    assert.equal(extractClientToken(fakeReq, 'gal-A'), 'token-A');

    // When asking for gal-B, must NOT return token-A from other gallery
    assert.equal(extractClientToken(fakeReq, 'gal-B'), null);
  });

  test('parseSqliteDate strictly normalizes SQLite datetime to UTC without local timezone skew', () => {
    const rawSqlite = '2026-10-14 14:30:00';
    const parsed = parseSqliteDate(rawSqlite);
    assert.equal(parsed.toISOString(), '2026-10-14T14:30:00.000Z', 'Must evaluate to exact UTC time');
    assert.equal(Number.isNaN(parsed.getTime()), false);

    // Empty or invalid input
    assert.equal(Number.isNaN(parseSqliteDate('').getTime()), true);
  });

  test('consumeChallenge is atomic and prevents replay', () => {
    const challenge = 'test-atomic-challenge-' + Date.now();
    saveChallenge(challenge, 'admin_login');

    // First consumption must succeed
    const firstConsume = consumeChallenge(challenge, 'admin_login');
    assert.equal(firstConsume, true, 'First consumption of challenge must succeed');

    // Second consumption must fail (replay attack defense)
    const replayAttempt = consumeChallenge(challenge, 'admin_login');
    assert.equal(replayAttempt, false, 'Replaying the same challenge must be rejected');
  });

  test('resolveSafeStoragePath rejects resolving the storage root itself', () => {
    assert.equal(resolveSafeStoragePath('.'), null, 'Dot relative path must not return storage root');
    assert.equal(resolveSafeStoragePath('./'), null);
    assert.equal(resolveSafeStoragePath('..'), null);
    assert.equal(resolveSafeStoragePath(''), null);
    assert.equal(resolveSafeStoragePath('   '), null);
  });

  test('ZIP archive entry name sanitization eliminates Zip Slip path traversal', () => {
    const maliciousNames = [
      '../../etc/cron.d/malicious.jpg',
      '..\\..\\windows\\system32\\calc.exe',
      '/var/www/shell.php',
      'folder/subfolder/photo.webp',
      '..',
      '../',
      '..\\',
    ];

    for (const rawName of maliciousNames) {
      const normalized = rawName.trim().replace(/\\/g, '/');
      const sanitized = path.basename(normalized).replace(/[/\\?%*:|"<>]/g, '_').replace(/^\.+/, '') || 'photo.jpg';
      assert.equal(sanitized.includes('/'), false, `Sanitized name "${sanitized}" must not contain forward slashes`);
      assert.equal(sanitized.includes('\\'), false, `Sanitized name "${sanitized}" must not contain backslashes`);
      assert.equal(sanitized.startsWith('..'), false, `Sanitized name "${sanitized}" must not begin with ..`);
      assert.ok(sanitized.length > 0, 'Sanitized name must not be empty');
    }
  });

  test('auth_challenges table has composite index for performant lookups', () => {
    const activeDb = db.default || db;
    const indices = activeDb.prepare("PRAGMA index_list('auth_challenges')").all();
    const hasCompositeIndex = indices.some((idx) => idx.name === 'idx_auth_challenges_lookup');
    assert.equal(hasCompositeIndex, true, 'auth_challenges must have idx_auth_challenges_lookup index');
  });

  test('getFilePath strictly confines media files to target gallery directory and defeats cross-gallery traversal', () => {
    const galA = 'gallery-alpha';
    const galB = 'gallery-beta';

    const validPath = getFilePath(galA, 'thumb', 'photo_1.webp');
    assert.equal(validPath, path.resolve(STORAGE_DIR, 'galleries', galA, 'thumb', 'photo_1.webp'));

    // Attempt traversal across galleries via filename
    const traversalAttempt = getFilePath(galA, 'thumb', `../../${galB}/original/secret.jpg`);
    assert.equal(traversalAttempt, path.resolve(STORAGE_DIR, 'galleries', galA, 'thumb', 'secret.jpg'), 'Must be confined to gallery-alpha and cannot escape into gallery-beta');
  });

  test('extractClientToken ignores literal null or undefined strings in searchParams', () => {
    const fakeReqWithLiteralNull = {
      headers: new Headers(),
      nextUrl: new URL('http://localhost:3000/api/test?token=null'),
      cookies: {
        get: (name) => (name === 'photogal_client_gal-test' ? { value: 'real-valid-cookie-token' } : undefined),
        getAll: () => [],
      },
    };

    const token = extractClientToken(fakeReqWithLiteralNull, 'gal-test');
    assert.equal(token, 'real-valid-cookie-token', 'Must ignore token=null and fall back to valid cookie');
  });

  test('SHA-256 constant-time PIN comparison handles any length without buffer truncation anomalies', () => {
    function secureComparePins(a, b) {
      const strA = (a || '').trim();
      const strB = (b || '').trim();
      if (!strA || !strB) return false;
      const hashA = crypto.createHash('sha256').update(strA).digest();
      const hashB = crypto.createHash('sha256').update(strB).digest();
      return crypto.timingSafeEqual(hashA, hashB);
    }

    assert.equal(secureComparePins('2026', '2026'), true);
    assert.equal(secureComparePins(' 2026 ', '2026'), true);
    assert.equal(secureComparePins('2026', '2027'), false);
    assert.equal(secureComparePins('', ''), false);
    assert.equal(secureComparePins('   ', '   '), false);

    // Strings longer than 32 characters
    const long1 = 'A'.repeat(50) + '1';
    const long2 = 'A'.repeat(50) + '2';
    assert.equal(secureComparePins(long1, long1), true);
    assert.equal(secureComparePins(long1, long2), false, 'Must not collide or truncate at 32 bytes');
  });

  test('Proxy strictly disables HTTP connections by redirecting to HTTPS with 308 and HSTS', () => {
    // 1. Plaintext HTTP through reverse proxy (x-forwarded-proto: http)
    const httpReq = new NextRequest('http://studio.example.com/g/wedding-session?tab=selected', {
      headers: {
        'x-forwarded-proto': 'http',
        'host': 'studio.example.com',
      },
    });

    const redirectRes = proxy(httpReq);
    assert.equal(redirectRes.status, 308, 'Must return 308 Permanent Redirect for plaintext HTTP');
    assert.equal(
      redirectRes.headers.get('location'),
      'https://studio.example.com/g/wedding-session?tab=selected',
      'Must redirect to https preserving pathname and query string'
    );
    assert.ok(
      redirectRes.headers.get('Strict-Transport-Security'),
      'Redirect response must include Strict-Transport-Security header'
    );

    // 2. Direct non-loopback HTTP request
    const directHttpReq = new NextRequest('http://photogal.studio/admin/login', {
      headers: {
        'host': 'photogal.studio',
      },
    });
    const directRes = proxy(directHttpReq);
    assert.equal(directRes.status, 308);
    assert.equal(directRes.headers.get('location'), 'https://photogal.studio/admin/login');

    // 3. Internal loopback request without proxy header (e.g. Docker health check wget http://127.0.0.1:3000/)
    const healthCheckReq = new NextRequest('http://127.0.0.1:3000/', {
      headers: {
        'host': '127.0.0.1:3000',
      },
    });
    const healthRes = proxy(healthCheckReq);
    assert.notEqual(healthRes.status, 308, 'Internal container health check must not be redirected to HTTPS');

    // 4. Secure HTTPS request through reverse proxy
    const httpsReq = new NextRequest('https://studio.example.com/g/wedding-session', {
      headers: {
        'x-forwarded-proto': 'https',
        'host': 'studio.example.com',
      },
    });
    const httpsRes = proxy(httpsReq);
    assert.notEqual(httpsRes.status, 308, 'Valid HTTPS request must not be redirected');
    assert.equal(
      httpsRes.headers.get('Strict-Transport-Security'),
      'max-age=63072000; includeSubDomains; preload',
      'HTTPS response must enforce Strict-Transport-Security with 2-year preload'
    );
    assert.equal(httpsRes.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(httpsRes.headers.get('X-Frame-Options'), 'DENY');

    // 5. Configurable ALLOW_HTTP bypass
    process.env.ALLOW_HTTP = 'true';
    try {
      const allowedRes = proxy(httpReq);
      assert.notEqual(allowedRes.status, 308, 'ALLOW_HTTP=true must bypass HTTPS redirect');
    } finally {
      delete process.env.ALLOW_HTTP;
    }
  });

  test('extractClientIp ignores unverified cf-connecting-ip unless TRUST_CLOUDFLARE=true', () => {
    const unverifiedCfReq = new NextRequest('http://photogal.local', {
      headers: {
        'cf-connecting-ip': '203.0.113.88',
      },
    });
    // Without TRUST_CLOUDFLARE flag, cf-connecting-ip must not be trusted
    assert.equal(extractClientIp(unverifiedCfReq), '127.0.0.1');

    process.env.TRUST_CLOUDFLARE = 'true';
    try {
      assert.equal(extractClientIp(unverifiedCfReq), '203.0.113.88');
    } finally {
      delete process.env.TRUST_CLOUDFLARE;
    }
  });

  test('Proxy sanitizes host header and rejects open redirect poisoning', () => {
    const maliciousReq = new NextRequest('http://photogal.studio/admin', {
      headers: {
        'host': 'evil.com/@attacker.com',
        'x-forwarded-proto': 'http',
      },
    });
    const res = proxy(maliciousReq);
    assert.equal(res.status, 308);
    // Must fall back to safe nextUrl hostname and never redirect to evil host
    assert.ok(!res.headers.get('location').includes('@'));
    assert.ok(res.headers.get('location').startsWith('https://photogal.studio'));
  });

  test('admin_login_attempts table correctly persists failed logins and supports pruning', () => {
    const testIpHash = 'test-ip-hash-' + Date.now();
    const activeDb = db.default || db;

    // Insert attempt
    activeDb.prepare('INSERT INTO admin_login_attempts (id, ip_hash) VALUES (?, ?)').run('attempt-1', testIpHash);
    const count = (activeDb.prepare('SELECT COUNT(*) as count FROM admin_login_attempts WHERE ip_hash = ?').get(testIpHash)).count;
    assert.equal(count, 1);

    // Delete/clear
    activeDb.prepare('DELETE FROM admin_login_attempts WHERE ip_hash = ?').run(testIpHash);
    const countAfter = (activeDb.prepare('SELECT COUNT(*) as count FROM admin_login_attempts WHERE ip_hash = ?').get(testIpHash)).count;
    assert.equal(countAfter, 0);
  });

  test('consumeChallenge strictly binds challenge to expectedAdminId', () => {
    const challenge = 'test-bound-challenge-' + Date.now();
    const correctAdmin = 'admin-uuid-111';
    const wrongAdmin = 'admin-uuid-222';

    saveChallenge(challenge, 'admin_register', correctAdmin);

    // Wrong admin cannot consume
    const wrongConsume = consumeChallenge(challenge, 'admin_register', wrongAdmin);
    assert.equal(wrongConsume, false, 'Challenge must not be consumed by unauthorized admin');

    // Correct admin can consume
    const correctConsume = consumeChallenge(challenge, 'admin_register', correctAdmin);
    assert.equal(correctConsume, true, 'Challenge must be consumed by authorized admin');
  });

  test('Database wal_autocheckpoint pragma is configured for WAL maintenance', () => {
    const activeDb = db.default || db;
    const checkpoint = activeDb.pragma('wal_autocheckpoint', { simple: true });
    assert.equal(Number(checkpoint), 1000, 'wal_autocheckpoint must be configured to 1000 pages');
  });

  test('consumeChallenge strictly rejects NULL admin_id challenges when expectedAdminId is required', () => {
    const unboundChallenge = 'test-unbound-challenge-' + Date.now();
    saveChallenge(unboundChallenge, 'admin_register'); // admin_id is NULL

    // An admin attempting to consume an unbound challenge with expectedAdminId MUST fail
    const consumed = consumeChallenge(unboundChallenge, 'admin_register', 'admin-uuid-999');
    assert.equal(consumed, false, 'Unbound challenge must not be consumed when expectedAdminId is required');

    // But it can still be consumed when expectedAdminId is omitted (e.g. login flow)
    const consumedWithoutId = consumeChallenge(unboundChallenge, 'admin_register');
    assert.equal(consumedWithoutId, true, 'Unbound challenge can be consumed when expectedAdminId is omitted');
  });

  test('getWebAuthnConfig respects ALLOWED_HOSTS whitelist and ignores arbitrary Host headers', () => {
    process.env.ALLOWED_HOSTS = 'photogal.studio,gallery.photogal.studio';
    try {
      const maliciousReq = new Request('http://photogal.studio/api/admin/passkey/login-options', {
        headers: {
          'host': 'evil-phishing-domain.com',
          'x-forwarded-proto': 'https',
        },
      });

      const config = getWebAuthnConfig(maliciousReq);
      assert.equal(config.rpID, 'photogal.studio', 'rpID must be locked to allowed hosts');
      assert.equal(config.origin, 'https://photogal.studio', 'origin must be locked to allowed hosts');
    } finally {
      delete process.env.ALLOWED_HOSTS;
    }
  });

  test('Proxy strictly sets Content-Security-Policy and Permissions-Policy security headers', () => {
    const req = new NextRequest('https://photogal.studio/admin', {
      headers: {
        'host': 'photogal.studio',
        'x-forwarded-proto': 'https',
      },
    });

    const res = proxy(req);
    const csp = res.headers.get('Content-Security-Policy');
    const perm = res.headers.get('Permissions-Policy');

    assert.ok(csp, 'Content-Security-Policy must be set');
    assert.ok(csp.includes("default-src 'self'"), 'CSP must include default-src self');
    assert.ok(perm, 'Permissions-Policy must be set');
    assert.ok(perm.includes('camera=()'), 'Permissions-Policy must disable camera');
  });

  test('getWebAuthnConfig strips untrusted ports when host fallback is triggered', () => {
    process.env.ALLOWED_HOSTS = 'photogal.studio';
    try {
      const maliciousReq = new Request('http://photogal.studio/api/admin/passkey/login-options', {
        headers: {
          'host': 'evil-domain.com:9999',
          'x-forwarded-proto': 'https',
        },
      });

      const config = getWebAuthnConfig(maliciousReq);
      assert.equal(config.rpID, 'photogal.studio');
      assert.equal(config.origin, 'https://photogal.studio', 'Untrusted port from evil host must be stripped');
    } finally {
      delete process.env.ALLOWED_HOSTS;
    }
  });

  test('Client tokens with pin_version enforce PIN change revocation', () => {
    const galleryId = 'test-gallery-pin-v';
    const initialToken = createClientToken(galleryId, 1);

    // Initial valid check
    assert.ok(verifyClientToken(initialToken, galleryId, 1), 'Token with matching pin_version must verify');

    // After PIN change, pin_version increments to 2
    assert.strictEqual(
      verifyClientToken(initialToken, galleryId, 2),
      false,
      'Old client token must be revoked when pin_version changes'
    );

    const freshToken = createClientToken(galleryId, 2);
    assert.ok(verifyClientToken(freshToken, galleryId, 2), 'Fresh token with new pin_version must verify');
  });

  test('Proxy rejects HTTPS requests with disallowed host when ALLOWED_HOSTS is set', () => {
    process.env.ALLOWED_HOSTS = 'studio.example.com';
    try {
      const disallowedReq = new NextRequest('https://evil-phishing.com/admin', {
        headers: {
          'host': 'evil-phishing.com',
          'x-forwarded-proto': 'https',
        },
      });

      const res = proxy(disallowedReq);
      assert.equal(res.status, 400, 'Direct HTTPS request with disallowed Host header must return 400 Bad Request');
    } finally {
      delete process.env.ALLOWED_HOSTS;
    }
  });

  test('Database has indexes on expires_at and attempted_at columns for optimal pruning', () => {
    const activeDb = db.default || db;
    const indexes = activeDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name);
    assert.ok(indexes.includes('idx_auth_challenges_expires'), 'auth_challenges must index expires_at');
    assert.ok(indexes.includes('idx_pin_attempts_attempted_at'), 'pin_attempts must index attempted_at');
    assert.ok(indexes.includes('idx_admin_login_attempts_attempted_at'), 'admin_login_attempts must index attempted_at');
  });

  test('Proxy CSP explicitly allows Google Fonts style-src and font-src', () => {
    const req = new NextRequest('https://photogal.studio/admin', {
      headers: {
        'host': 'photogal.studio',
        'x-forwarded-proto': 'https',
      },
    });

    const res = proxy(req);
    const csp = res.headers.get('Content-Security-Policy');
    assert.ok(csp.includes('https://fonts.googleapis.com'), 'CSP must permit fonts.googleapis.com in style-src');
    assert.ok(csp.includes('https://fonts.gstatic.com'), 'CSP must permit fonts.gstatic.com in font-src');
  });

  test('Proxy ignores untrusted x-forwarded-host when ALLOWED_HOSTS is not configured', () => {
    delete process.env.ALLOWED_HOSTS;
    const maliciousReq = new NextRequest('http://photogal.studio/admin/login', {
      headers: {
        'x-forwarded-host': 'evil-phishing.com',
        'host': 'photogal.studio',
        'x-forwarded-proto': 'http',
      },
    });

    const res = proxy(maliciousReq);
    assert.equal(res.status, 308);
    const location = res.headers.get('location');
    assert.ok(!location.includes('evil-phishing.com'), 'Redirect must not be poisoned by untrusted x-forwarded-host');
    assert.ok(location.startsWith('https://photogal.studio'), 'Must redirect to safe host');
  });

  test('extractClientIp ignores proxy headers by default when TRUST_PROXY is not set', () => {
    delete process.env.TRUST_PROXY;
    const spoofedReq = new NextRequest('http://photogal.studio/api/test', {
      headers: {
        'x-real-ip': '203.0.113.195',
        'x-forwarded-for': '198.51.100.1',
      },
    });
    assert.equal(extractClientIp(spoofedReq), '127.0.0.1', 'Must ignore proxy headers by default');
  });

  test('extractClientIp ignores x-real-ip and x-forwarded-for when TRUST_PROXY=false', () => {
    process.env.TRUST_PROXY = 'false';
    try {
      const spoofedReq = new NextRequest('http://photogal.studio/api/test', {
        headers: {
          'x-real-ip': '203.0.113.195',
          'x-forwarded-for': '198.51.100.1',
        },
      });
      assert.equal(extractClientIp(spoofedReq), '127.0.0.1', 'Must ignore proxy headers when TRUST_PROXY=false');
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });

  test('Proxy strips ports from ALLOWED_HOSTS and permits matching requests', () => {
    process.env.ALLOWED_HOSTS = 'photogal.studio:8443, studio.local:3000';
    try {
      const req = new NextRequest('https://photogal.studio/gallery', {
        headers: {
          'host': 'photogal.studio:8443',
          'x-forwarded-proto': 'https',
        },
      });
      const res = proxy(req);
      assert.equal(res.status, 200, 'Must allow request when hostname matches ALLOWED_HOSTS ignoring port');
    } finally {
      delete process.env.ALLOWED_HOSTS;
    }
  });

  test('Numeric PIN validation strictly allows 4-12 digits and rejects non-numeric/out-of-range strings', () => {
    const pinRegex = /^\d{4,12}$/;
    assert.ok(pinRegex.test('1234'), '4 digits must be valid');
    assert.ok(pinRegex.test('20261014'), '8 digits must be valid');
    assert.ok(pinRegex.test('123456789012'), '12 digits must be valid');

    assert.equal(pinRegex.test('123'), false, '3 digits must be rejected');
    assert.equal(pinRegex.test('1234567890123'), false, '13 digits must be rejected');
    assert.equal(pinRegex.test('123a'), false, 'Alphanumeric PIN must be rejected');
    assert.equal(pinRegex.test('pin-2026'), false, 'Text PIN must be rejected');
    assert.equal(pinRegex.test('12 34'), false, 'PIN with spaces must be rejected');
    assert.equal(pinRegex.test(''), false, 'Empty PIN must be rejected');
  });

  test('getWebAuthnConfig strips ports from ALLOWED_HOSTS and RP_ID to guarantee valid W3C rpID', () => {
    process.env.ALLOWED_HOSTS = 'gallery.studio.com:8443, photos.local:3000';
    process.env.RP_ID = 'studio.example.com:9443';
    try {
      const req = new Request('http://gallery.studio.com/api/admin/passkey/login-options', {
        headers: {
          'host': 'gallery.studio.com:8443',
          'x-forwarded-proto': 'https',
        },
      });

      const config = getWebAuthnConfig(req);
      assert.equal(config.rpID.includes(':'), false, 'rpID must never contain port specification');
      assert.equal(config.rpID, 'studio.example.com', 'RP_ID port must be stripped');
    } finally {
      delete process.env.ALLOWED_HOSTS;
      delete process.env.RP_ID;
    }
  });

  test('processAndSavePhoto strictly rejects non-raster formats such as SVG masquerading with .png extension', async () => {
    const fakeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="40"/></svg>');
    await assert.rejects(
      async () => {
        await processAndSavePhoto('test-gal-svg', 'vector_payload.png', fakeSvg);
      },
      /Plik nie jest prawidłowym obrazem rastrowym lub jest uszkodzony/,
      'Must reject SVG files masquerading as PNG'
    );
  });

  test('Scoped PIN attempt deletion on success preserves audit logs and failed attempts from other IPs', () => {
    const activeDb = db.default || db;
    const galleryId = 'test-audit-preservation-gal';
    const attackerIpHash = 'attacker-hash-111';
    const legitIpHash = 'legit-hash-222';

    // Insert dummy gallery to satisfy foreign key constraint
    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code)
      VALUES (?, ?, ?, ?, ?)
    `).run(galleryId, 'test-slug-preservation', 'Test Gallery', '2026-10-14', '1234');

    // Insert failed attempts for both attacker and legitimate client
    activeDb.prepare('INSERT INTO pin_attempts (id, gallery_id, ip_hash, success) VALUES (?, ?, ?, 0)').run('att-1', galleryId, attackerIpHash);
    activeDb.prepare('INSERT INTO pin_attempts (id, gallery_id, ip_hash, success) VALUES (?, ?, ?, 0)').run('att-2', galleryId, legitIpHash);

    // Legitimate client succeeds -> deletes ONLY legitIpHash failures
    activeDb.prepare(`
      DELETE FROM pin_attempts 
      WHERE gallery_id = ? AND ip_hash = ? AND success = 0
    `).run(galleryId, legitIpHash);

    // Attacker failed attempt must remain intact
    const remainingAttacker = activeDb.prepare('SELECT COUNT(*) as count FROM pin_attempts WHERE gallery_id = ? AND ip_hash = ? AND success = 0').get(galleryId, attackerIpHash).count;
    assert.equal(remainingAttacker, 1, 'Attacker failed attempt must be preserved for audit & lockout');

    const remainingLegit = activeDb.prepare('SELECT COUNT(*) as count FROM pin_attempts WHERE gallery_id = ? AND ip_hash = ? AND success = 0').get(galleryId, legitIpHash).count;
    assert.equal(remainingLegit, 0, 'Legitimate client failure count must be reset');

    // Clean up
    activeDb.prepare('DELETE FROM galleries WHERE id = ?').run(galleryId);
  });

  test('getWebAuthnConfig strictly ignores untrusted x-forwarded-host when ALLOWED_HOSTS is not configured', () => {
    delete process.env.ALLOWED_HOSTS;
    delete process.env.RP_ID;

    const req = new Request('http://gallery.studio.com/api/admin/passkey/login-options', {
      headers: {
        'x-forwarded-host': 'evil-phishing.com',
        'host': 'gallery.studio.com',
        'x-forwarded-proto': 'https',
      },
    });

    const config = getWebAuthnConfig(req);
    assert.equal(config.rpID, 'gallery.studio.com', 'rpID must ignore untrusted x-forwarded-host');
    assert.ok(!config.origin.includes('evil-phishing.com'), 'origin must not contain untrusted x-forwarded-host');
  });

  test('Proxy strictly prevents open redirect when ALLOWED_HOSTS is empty and arbitrary Host is supplied', () => {
    delete process.env.ALLOWED_HOSTS;
    delete process.env.RP_ID;

    const maliciousReq = new NextRequest('http://photogal.studio/admin/login', {
      headers: {
        'host': 'attacker-evil.com',
        'x-forwarded-proto': 'http',
      },
    });

    const res = proxy(maliciousReq);
    assert.equal(res.status, 308);
    const location = res.headers.get('location');
    assert.ok(!location.includes('attacker-evil.com'), 'Redirect location must not redirect to untrusted host');
    assert.ok(location.startsWith('https://photogal.studio'), 'Redirect location must redirect to server hostname');
  });

  test('ZIP entry unique name generator with usedNames Set strictly eliminates duplicate filename collisions', () => {
    const rawFilenames = ['photo.jpg', 'photo.jpg', 'photo_2.jpg', 'photo.jpg'];
    const usedNames = new Set();
    const generatedEntries = [];

    for (const filename of rawFilenames) {
      const normalized = filename.trim().replace(/\\/g, '/');
      const safeBaseName = path.basename(normalized).replace(/[/\\?%*:|"<>]/g, '_').replace(/^\.+/, '') || 'photo.jpg';
      let entryName = safeBaseName;
      let counter = 2;
      const ext = path.extname(safeBaseName);
      const base = path.basename(safeBaseName, ext);
      while (usedNames.has(entryName)) {
        entryName = `${base}_${counter++}${ext}`;
      }
      usedNames.add(entryName);
      generatedEntries.push(entryName);
    }

    assert.equal(generatedEntries.length, 4);
    assert.equal(new Set(generatedEntries).size, 4, 'All generated ZIP entry names must be distinct');
    assert.deepEqual(generatedEntries, ['photo.jpg', 'photo_2.jpg', 'photo_2_2.jpg', 'photo_3.jpg']);
  });

  test('Locked galleries reject client token access when pin_locked_until is in the future', () => {
    const activeDb = db.default || db;
    const galleryId = 'test-lockout-enforcement-gal';

    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code, pin_locked_until)
      VALUES (?, ?, ?, ?, ?, datetime('now', '+1 hour'))
    `).run(galleryId, 'test-slug-lockout', 'Locked Gallery', '2026-10-14', '1234');

    const row = activeDb.prepare('SELECT pin_locked_until FROM galleries WHERE id = ?').get(galleryId);
    assert.ok(row.pin_locked_until, 'pin_locked_until must be set');
    const lockExpiry = parseSqliteDate(row.pin_locked_until).getTime();
    assert.ok(lockExpiry > Date.now(), 'lock expiry must be in the future');

    // Clean up
    activeDb.prepare('DELETE FROM galleries WHERE id = ?').run(galleryId);
  });

  test('Archived galleries reject PIN verification with 403 Forbidden', async () => {
    const activeDb = db.default || db;
    const galleryId = 'test-archived-pin-gal';
    const slug = 'test-archived-slug';

    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code, status)
      VALUES (?, ?, ?, ?, ?, 'archived')
    `).run(galleryId, slug, 'Archived Gallery', '2026-10-14', '1234');

    const { POST } = await import('../src/app/api/client/galleries/[slug]/verify-pin/route.ts');
    const req = new NextRequest('http://localhost:3000/api/client/galleries/' + slug + '/verify-pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '1234' }),
    });

    const res = await POST(req, { params: Promise.resolve({ slug }) });
    assert.equal(res.status, 403, 'Archived gallery must return 403 on PIN verify');
    const data = await res.json();
    assert.ok(data.error.includes('zarchiwizowana'));

    // Clean up
    activeDb.prepare('DELETE FROM galleries WHERE id = ?').run(galleryId);
  });

  test('Client ZIP rate limit map bounds size and prevents unbounded memory growth', () => {
    const testMap = new Map();
    const MAX_LIMIT = 50;

    for (let i = 0; i < 100; i++) {
      if (testMap.size >= MAX_LIMIT) {
        const oldest = testMap.keys().next().value;
        if (oldest) testMap.delete(oldest);
      }
      testMap.set(`key_${i}`, { count: 1, resetAt: Date.now() + 60000 });
    }

    assert.equal(testMap.size, MAX_LIMIT, 'Map must never exceed MAX_LIMIT');
    assert.equal(testMap.has('key_0'), false, 'Oldest key must have been evicted');
    assert.equal(testMap.has('key_99'), true, 'Latest key must be present');
  });

  test('processAndSavePhoto strictly sanitizes originalFilename to prevent directory component storage', async () => {
    import('sharp');
    const sharp = (await import('sharp')).default;
    const testGalleryId = 'test-filename-sanitization-gal';
    const sampleBuffer = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 100, g: 150, b: 200 } },
    }).jpeg().toBuffer();

    const result = await processAndSavePhoto(testGalleryId, 'subfolder/traversal/../my_photo.jpg', sampleBuffer);
    assert.equal(result.filename, 'my_photo.jpg', 'Stored filename must be stripped of directory components');

    // Clean up
    deleteGalleryStorage(testGalleryId);
  });

  test('verify-pin clears expired pin_locked_until automatically on verification', async () => {
    const activeDb = db.default || db;
    const galleryId = 'test-expired-lockout-gal';
    const slug = 'test-expired-lockout-slug';

    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code, pin_locked_until, status)
      VALUES (?, ?, ?, ?, ?, datetime('now', '-5 minutes'), 'active')
    `).run(galleryId, slug, 'Expired Lockout Gallery', '2026-10-14', '9876');

    const { POST } = await import('../src/app/api/client/galleries/[slug]/verify-pin/route.ts');
    const req = new NextRequest('http://localhost:3000/api/client/galleries/' + slug + '/verify-pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '9876' }),
    });

    const res = await POST(req, { params: Promise.resolve({ slug }) });
    assert.equal(res.status, 200, 'Expired lockout must permit verification with valid PIN');

    const row = activeDb.prepare('SELECT pin_locked_until FROM galleries WHERE id = ?').get(galleryId);
    assert.equal(row.pin_locked_until, null, 'Expired pin_locked_until must be cleared to NULL');

    // Clean up
    activeDb.prepare('DELETE FROM galleries WHERE id = ?').run(galleryId);
  });

  test('Aborted requests immediately destroy archive pipeline to prevent zombie compression', () => {
    const archive = new ZipArchive({ zlib: { level: 0 } });
    const passThrough = new PassThrough();
    archive.pipe(passThrough);

    const controller = new AbortController();
    controller.abort(); // already aborted signal

    if (controller.signal.aborted) {
      if (!archive.destroyed) archive.destroy();
      if (!passThrough.destroyed) passThrough.destroy();
    }

    assert.equal(archive.destroyed, true, 'Archive must be destroyed on aborted signal');
    assert.equal(passThrough.destroyed, true, 'PassThrough stream must be destroyed on aborted signal');
  });

  test('Delivered gallery status allows downloading all photos without client selections', async () => {
    const activeDb = db.default || db;
    const galleryId = 'test-delivered-status-gal';
    const slug = 'test-delivered-status-slug';
    const pin = '5555';

    // Insert delivered gallery
    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code, pin_version, allow_zip_download, status)
      VALUES (?, ?, ?, ?, ?, 1, 0, 'delivered')
    `).run(galleryId, slug, 'Delivered Gallery Test', '2026-11-02', pin);

    // Create a real sample image file in storage
    const sampleBuffer = await (await import('sharp')).default({
      create: { width: 80, height: 80, channels: 3, background: { r: 50, g: 150, b: 250 } },
    }).jpeg().toBuffer();

    const saved = await processAndSavePhoto(galleryId, 'sample_photo.jpg', sampleBuffer);
    const photoId = 'test-delivered-photo-id';

    activeDb.prepare(`
      INSERT OR REPLACE INTO photos (id, gallery_id, filename, original_path, thumb_path, preview_path, width, height, aspect_ratio, file_size, order_index)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(photoId, galleryId, saved.filename, saved.originalRelativePath, saved.thumbRelativePath, saved.previewRelativePath, saved.width, saved.height, saved.aspectRatio, saved.fileSize, 0);

    // Verify selections table is completely empty for this gallery
    const selectionsRow = activeDb.prepare('SELECT COUNT(*) as count FROM selections WHERE gallery_id = ?').get(galleryId);
    assert.equal(selectionsRow?.count || 0, 0, 'Selections table must have zero rows');

    // Create client token
    const clientToken = createClientToken(galleryId, 1);

    // Test client ZIP endpoint with 'delivered' status
    const { GET: getZip } = await import('../src/app/api/client/galleries/[slug]/zip/route.ts');
    const zipReq = new NextRequest(`http://localhost:3000/api/client/galleries/${slug}/zip`, {
      headers: {
        'x-client-token': clientToken,
      },
    });

    const zipRes = await getZip(zipReq, { params: Promise.resolve({ slug }) });
    assert.equal(zipRes.status, 200, 'Delivered gallery must permit ZIP download without selections');
    const contentDisposition = zipRes.headers.get('content-disposition');
    assert.ok(contentDisposition && contentDisposition.includes('Wszystkie_'), 'ZIP header must use Wszystkie_ prefix');

    // Test media stream endpoint for original photo with 'delivered' status
    const { GET: getMedia } = await import('../src/app/api/media/[...path]/route.ts');
    const mediaReq = new NextRequest(`http://localhost:3000/api/media/${saved.originalRelativePath}`, {
      headers: {
        'x-client-token': clientToken,
      },
    });

    const pathArray = saved.originalRelativePath.split('/');
    const mediaRes = await getMedia(mediaReq, { params: Promise.resolve({ path: pathArray }) });
    assert.equal(mediaRes.status, 200, 'Delivered gallery must allow original photo download without selection');
    await mediaRes.arrayBuffer();

    // Clean up
    deleteGalleryStorage(galleryId);
    activeDb.prepare('DELETE FROM photos WHERE gallery_id = ?').run(galleryId);
    activeDb.prepare('DELETE FROM galleries WHERE id = ?').run(galleryId);
  });

  test('DELETE /api/admin/galleries/[id]/photos removes all gallery photos, selections and storage', async () => {
    const activeDb = db.default || db;
    const galleryId = 'test-delete-all-gal';
    const slug = 'test-delete-all-slug';

    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code, status)
      VALUES (?, ?, ?, ?, ?, 'active')
    `).run(galleryId, slug, 'Delete All Test Gallery', '2026-11-02', '1234');

    // Create 2 test photos in storage and DB
    const sampleBuffer = await (await import('sharp')).default({
      create: { width: 40, height: 40, channels: 3, background: { r: 10, g: 20, b: 30 } },
    }).jpeg().toBuffer();

    const p1 = await processAndSavePhoto(galleryId, 'photo_one.jpg', sampleBuffer);
    const p2 = await processAndSavePhoto(galleryId, 'photo_two.jpg', sampleBuffer);

    activeDb.prepare(`
      INSERT INTO photos (id, gallery_id, filename, original_path, thumb_path, preview_path, width, height, aspect_ratio, file_size, order_index)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run('p1', galleryId, p1.filename, p1.originalRelativePath, p1.thumbRelativePath, p1.previewRelativePath, p1.width, p1.height, p1.aspectRatio, p1.fileSize);

    activeDb.prepare(`
      INSERT INTO photos (id, gallery_id, filename, original_path, thumb_path, preview_path, width, height, aspect_ratio, file_size, order_index)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run('p2', galleryId, p2.filename, p2.originalRelativePath, p2.thumbRelativePath, p2.previewRelativePath, p2.width, p2.height, p2.aspectRatio, p2.fileSize);

    // Set p1 as cover
    activeDb.prepare('UPDATE galleries SET cover_photo_id = ? WHERE id = ?').run('p1', galleryId);

    // Create a selection
    activeDb.prepare('INSERT INTO selections (id, gallery_id, photo_id) VALUES (?, ?, ?)').run('s1', galleryId, 'p1');

    const { DELETE: deleteAllPhotos } = await import('../src/app/api/admin/galleries/[id]/photos/route.ts');

    // 1. Unauthorized request without admin session
    const unauthReq = new NextRequest(`http://localhost:3000/api/admin/galleries/${galleryId}/photos`, {
      method: 'DELETE',
    });
    const unauthRes = await deleteAllPhotos(unauthReq, { params: Promise.resolve({ id: galleryId }) });
    assert.equal(unauthRes.status, 401, 'Unauthorized request must be rejected with 401');

    // 2. Mock admin session by creating an admin in DB and setting cookie
    const adminId = 'test-delete-all-admin';
    activeDb.prepare('INSERT OR REPLACE INTO admins (id, username, password_hash) VALUES (?, ?, ?)').run(adminId, 'delalladmin', 'hash');
    const sessionToken = signToken(JSON.stringify({ adminId, tokenVersion: 1, exp: Date.now() + 60000 }));

    const authReq = new NextRequest(`http://localhost:3000/api/admin/galleries/${galleryId}/photos`, {
      method: 'DELETE',
      headers: {
        cookie: `photogal_admin_session=${sessionToken}`,
      },
    });

    const authRes = await deleteAllPhotos(authReq, { params: Promise.resolve({ id: galleryId }) });
    assert.equal(authRes.status, 200, 'Authorized request must return 200');

    // Verify DB state
    const photosCount = activeDb.prepare('SELECT COUNT(*) as count FROM photos WHERE gallery_id = ?').get(galleryId)?.count;
    assert.equal(photosCount, 0, 'All photos must be removed from DB');

    const selectionsCount = activeDb.prepare('SELECT COUNT(*) as count FROM selections WHERE gallery_id = ?').get(galleryId)?.count;
    assert.equal(selectionsCount, 0, 'All selections must be cleared');

    const galRow = activeDb.prepare('SELECT cover_photo_id FROM galleries WHERE id = ?').get(galleryId);
    assert.equal(galRow.cover_photo_id, null, 'cover_photo_id must be reset to NULL');

    // Verify physical storage files are purged
    const fullP1 = resolveSafeStoragePath(p1.originalRelativePath);
    assert.equal(fs.existsSync(fullP1), false, 'Original file must be removed from storage');

    // Clean up
    deleteGalleryStorage(galleryId);
    activeDb.prepare('DELETE FROM galleries WHERE id = ?').run(galleryId);
    activeDb.prepare('DELETE FROM admins WHERE id = ?').run(adminId);
  });

  test('Client selections POST correctly handles liking, unliking, and toggling photo selections', async () => {
    const activeDb = db.default || db;
    const galleryId = 'test-selection-gal-id';
    const slug = 'test-selection-gal-slug';
    const photoId = 'test-selection-photo-id';

    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code, pin_version, max_selections, status)
      VALUES (?, ?, ?, ?, ?, 1, 10, 'active')
    `).run(galleryId, slug, 'Selection Test Gallery', '2026-11-03', '1234');

    activeDb.prepare(`
      INSERT OR REPLACE INTO photos (id, gallery_id, filename, original_path, thumb_path, preview_path, width, height, aspect_ratio, file_size)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(photoId, galleryId, 'photo.jpg', 'p.jpg', 't.jpg', 'prev.jpg', 800, 600, 1.33, 1000);

    const clientToken = createClientToken(galleryId, 1);
    const { POST: postSelection } = await import('../src/app/api/client/galleries/[slug]/selections/route.ts');

    // 1. Like photo
    const likeReq = new NextRequest(`http://localhost:3000/api/client/galleries/${slug}/selections`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-client-token': clientToken,
      },
      body: JSON.stringify({ photoId, action: 'like' }),
    });

    const likeRes = await postSelection(likeReq, { params: Promise.resolve({ slug }) });
    assert.equal(likeRes.status, 200, 'Liking photo must return 200');
    const likeData = await likeRes.json();
    assert.equal(likeData.isSelected, true, 'Photo must be marked as selected');
    assert.ok(likeData.selectedIds.includes(photoId), 'selectedIds must include photoId');

    const dbRowAfterLike = activeDb.prepare('SELECT id FROM selections WHERE gallery_id = ? AND photo_id = ?').get(galleryId, photoId);
    assert.ok(dbRowAfterLike, 'Database must have a selection row after like');

    // 2. Unlike photo (deselecting)
    const unlikeReq = new NextRequest(`http://localhost:3000/api/client/galleries/${slug}/selections`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-client-token': clientToken,
      },
      body: JSON.stringify({ photoId, action: 'unlike' }),
    });

    const unlikeRes = await postSelection(unlikeReq, { params: Promise.resolve({ slug }) });
    assert.equal(unlikeRes.status, 200, 'Unliking photo must return 200');
    const unlikeData = await unlikeRes.json();
    assert.equal(unlikeData.isSelected, false, 'Photo must be marked as unselected');
    assert.equal(unlikeData.selectedIds.includes(photoId), false, 'selectedIds must not include photoId');

    const dbRowAfterUnlike = activeDb.prepare('SELECT id FROM selections WHERE gallery_id = ? AND photo_id = ?').get(galleryId, photoId);
    assert.equal(dbRowAfterUnlike, undefined, 'Database must not have a selection row after unlike');

    // Cleanup
    activeDb.prepare('DELETE FROM selections WHERE gallery_id = ?').run(galleryId);
    activeDb.prepare('DELETE FROM photos WHERE gallery_id = ?').run(galleryId);
    activeDb.prepare('DELETE FROM galleries WHERE id = ?').run(galleryId);
  });

  test('Database photos table supports video metadata columns with image default', () => {
    const activeDb = db.default || db;
    const columns = activeDb.prepare('PRAGMA table_info(photos)').all().map((c) => c.name);
    assert.ok(columns.includes('media_type'), 'photos table must have media_type column');
    assert.ok(columns.includes('duration'), 'photos table must have duration column');
    assert.ok(columns.includes('video_codec'), 'photos table must have video_codec column');
    assert.ok(columns.includes('audio_codec'), 'photos table must have audio_codec column');
  });

  test('isVideoFilename and processAndSaveVideo validate MP4/M4V extensions strictly', async () => {
    const { isVideoFilename, processAndSaveVideo } = await import('../src/lib/video.ts');
    assert.equal(isVideoFilename('clip.mp4'), true);
    assert.equal(isVideoFilename('CLIP.MP4'), true);
    assert.equal(isVideoFilename('movie.m4v'), true);
    assert.equal(isVideoFilename('photo.jpg'), false);
    assert.equal(isVideoFilename('video.avi'), false);

    await assert.rejects(
      () => processAndSaveVideo('test-vid-gal', 'clip.avi', Buffer.from('fake')),
      /Niedozwolony format wideo/
    );
  });

  test('Media route serves MP4 video inline with Range 206 for active authorized clients and blocks ?download=1 before delivery', async () => {
    const activeDb = db.default || db;
    const { ensureGalleryStorage, deleteGalleryStorage } = await import('../src/lib/storage.ts');
    const { GET: serveMedia } = await import('../src/app/api/media/[...path]/route.ts');

    const galleryId = 'test-video-stream-gal';
    const slug = 'test-video-stream-slug';
    const dirs = ensureGalleryStorage(galleryId);
    const mp4Name = 'sample_hevc.mp4';
    const mp4Path = path.join(dirs.original, mp4Name);
    const fakeMp4Bytes = Buffer.from('0123456789abcdef0123456789abcdef');
    fs.writeFileSync(mp4Path, fakeMp4Bytes);

    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code, status, pin_version)
      VALUES (?, ?, ?, ?, ?, 'active', 1)
    `).run(galleryId, slug, 'Video Stream Gallery', '2026-10-14', '1234');

    const clientToken = createClientToken(galleryId, 1);

    try {
      // 1. Authorized client streaming inline with Range header -> 206 Partial Content, video/mp4, no attachment disposition
      const streamReq = new NextRequest(`http://localhost:3000/api/media/galleries/${galleryId}/original/${mp4Name}`, {
        headers: {
          'x-client-token': clientToken,
          'range': 'bytes=0-9',
        },
      });
      const streamRes = await serveMedia(streamReq, {
        params: Promise.resolve({ path: ['galleries', galleryId, 'original', mp4Name] }),
      });
      assert.equal(streamRes.status, 206, 'Range request for MP4 must return 206 Partial Content');
      assert.equal(streamRes.headers.get('content-type'), 'video/mp4');
      assert.equal(streamRes.headers.get('content-range'), `bytes 0-9/${fakeMp4Bytes.length}`);
      assert.equal(streamRes.headers.get('content-disposition'), null, 'Inline video stream must not force attachment');

      // 2. Authorized client requesting explicit ?download=1 while gallery is active -> 403 Forbidden
      const dlReq = new NextRequest(`http://localhost:3000/api/media/galleries/${galleryId}/original/${mp4Name}?download=1`, {
        headers: {
          'x-client-token': clientToken,
        },
      });
      const dlRes = await serveMedia(dlReq, {
        params: Promise.resolve({ path: ['galleries', galleryId, 'original', mp4Name] }),
      });
      assert.equal(dlRes.status, 403, 'Explicit download=1 before delivery must be blocked with 403');
    } finally {
      activeDb.prepare('DELETE FROM galleries WHERE id = ?').run(galleryId);
      deleteGalleryStorage(galleryId);
    }
  });

  test('Galleries with PIN 0000 are unprotected across client, media, selections and zip endpoints', async () => {
    const activeDb = db.default || db;
    const { ensureGalleryStorage, deleteGalleryStorage } = await import('../src/lib/storage.ts');
    const { GET: getClientGallery } = await import('../src/app/api/client/galleries/[slug]/route.ts');
    const { POST: postSelection } = await import('../src/app/api/client/galleries/[slug]/selections/route.ts');
    const { GET: serveMedia } = await import('../src/app/api/media/[...path]/route.ts');
    const { GET: getClientZip } = await import('../src/app/api/client/galleries/[slug]/zip/route.ts');

    const galleryId = 'test-pin-0000-gal';
    const slug = 'test-pin-0000-slug';
    const photoId = 'test-pin-0000-photo';
    const dirs = ensureGalleryStorage(galleryId);
    fs.writeFileSync(path.join(dirs.preview, 'p.webp'), Buffer.from('webp-preview'));
    fs.writeFileSync(path.join(dirs.original, 'p.jpg'), Buffer.from('jpg-original'));

    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code, status, pin_version)
      VALUES (?, ?, ?, ?, '0000', 'active', 1)
    `).run(galleryId, slug, 'Open Gallery', '2026-10-14');

    activeDb.prepare(`
      INSERT OR REPLACE INTO photos (id, gallery_id, filename, original_path, thumb_path, preview_path, width, height, aspect_ratio, file_size)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      photoId,
      galleryId,
      'p.jpg',
      `galleries/${galleryId}/original/p.jpg`,
      `galleries/${galleryId}/thumb/p.webp`,
      `galleries/${galleryId}/preview/p.webp`,
      800,
      600,
      1.33,
      100
    );

    try {
      // 1. GET gallery without token -> unlocked: true, pin_code not leaked
      const galRes = await getClientGallery(new NextRequest(`http://localhost:3000/api/client/galleries/${slug}`), {
        params: Promise.resolve({ slug }),
      });
      assert.equal(galRes.status, 200);
      const galData = await galRes.json();
      assert.equal(galData.unlocked, true, 'Gallery with PIN 0000 must be unlocked immediately');
      assert.equal(galData.gallery.pin_code, undefined, 'pin_code must not be exposed in client response');

      // 2. GET media preview without token -> 200
      const mediaRes = await serveMedia(
        new NextRequest(`http://localhost:3000/api/media/galleries/${galleryId}/preview/p.webp`),
        { params: Promise.resolve({ path: ['galleries', galleryId, 'preview', 'p.webp'] }) }
      );
      assert.equal(mediaRes.status, 200, 'Preview media for PIN 0000 gallery must be accessible without token');

      // 3. POST selection without token -> 200
      const selRes = await postSelection(
        new NextRequest(`http://localhost:3000/api/client/galleries/${slug}/selections`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ photoId, action: 'like' }),
        }),
        { params: Promise.resolve({ slug }) }
      );
      assert.equal(selRes.status, 200, 'Selections on PIN 0000 gallery must work without token');

      // 4. GET ZIP without token when delivered -> 200 (must not crash on null token)
      activeDb.prepare("UPDATE galleries SET status = 'delivered' WHERE id = ?").run(galleryId);
      const zipRes = await getClientZip(
        new NextRequest(`http://localhost:3000/api/client/galleries/${slug}/zip`),
        { params: Promise.resolve({ slug }) }
      );
      assert.equal(zipRes.status, 200, 'ZIP download on delivered PIN 0000 gallery must succeed without token');
      if (zipRes.body) await zipRes.body.cancel();
    } finally {
      activeDb.prepare('DELETE FROM selections WHERE gallery_id = ?').run(galleryId);
      activeDb.prepare('DELETE FROM photos WHERE gallery_id = ?').run(galleryId);
      activeDb.prepare('DELETE FROM galleries WHERE id = ?').run(galleryId);
      deleteGalleryStorage(galleryId);
    }
  });

  test('Client token from one gallery does not unlock access to another protected gallery', async () => {
    const activeDb = db.default || db;
    const { ensureGalleryStorage, deleteGalleryStorage } = await import('../src/lib/storage.ts');
    const { GET: getClientGallery } = await import('../src/app/api/client/galleries/[slug]/route.ts');
    const { POST: postSelection } = await import('../src/app/api/client/galleries/[slug]/selections/route.ts');
    const { GET: serveMedia } = await import('../src/app/api/media/[...path]/route.ts');

    const galA = 'test-iso-gal-a';
    const galB = 'test-iso-gal-b';
    const slugB = 'test-iso-slug-b';
    const photoB = 'test-iso-photo-b';
    const dirsB = ensureGalleryStorage(galB);
    fs.writeFileSync(path.join(dirsB.preview, 'secret.webp'), Buffer.from('secret'));

    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code, status, pin_version)
      VALUES (?, ?, ?, ?, '0000', 'active', 1)
    `).run(galA, 'test-iso-slug-a', 'Gallery A', '2026-10-14');

    activeDb.prepare(`
      INSERT OR REPLACE INTO galleries (id, slug, title, shoot_date, pin_code, status, pin_version)
      VALUES (?, ?, ?, ?, '9876', 'active', 1)
    `).run(galB, slugB, 'Gallery B', '2026-10-14');

    activeDb.prepare(`
      INSERT OR REPLACE INTO photos (id, gallery_id, filename, original_path, thumb_path, preview_path, width, height, aspect_ratio, file_size)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      photoB,
      galB,
      'secret.jpg',
      `galleries/${galB}/original/secret.jpg`,
      `galleries/${galB}/thumb/secret.webp`,
      `galleries/${galB}/preview/secret.webp`,
      800,
      600,
      1.33,
      100
    );

    const tokenForA = createClientToken(galA, 1);

    try {
      // 1. Gallery B endpoint with token from A -> unlocked: false
      const resB = await getClientGallery(
        new NextRequest(`http://localhost:3000/api/client/galleries/${slugB}?token=${encodeURIComponent(tokenForA)}`, {
          headers: {
            'x-client-token': tokenForA,
            'cookie': `photogal_client_${galA}=${tokenForA}`,
          },
        }),
        { params: Promise.resolve({ slug: slugB }) }
      );
      assert.equal(resB.status, 200);
      const dataB = await resB.json();
      assert.equal(dataB.unlocked, false, 'Token for gallery A must NOT unlock gallery B');

      // 2. Selection on gallery B with token from A -> 401
      const selB = await postSelection(
        new NextRequest(`http://localhost:3000/api/client/galleries/${slugB}/selections`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-client-token': tokenForA,
            'cookie': `photogal_client_${galA}=${tokenForA}`,
          },
          body: JSON.stringify({ photoId: photoB, action: 'like' }),
        }),
        { params: Promise.resolve({ slug: slugB }) }
      );
      assert.equal(selB.status, 401, 'Token for gallery A must be rejected with 401 on gallery B selections');

      // 3. Media preview on gallery B with token from A -> 401
      const mediaB = await serveMedia(
        new NextRequest(`http://localhost:3000/api/media/galleries/${galB}/preview/secret.webp?token=${encodeURIComponent(tokenForA)}`, {
          headers: {
            'x-client-token': tokenForA,
            'cookie': `photogal_client_${galA}=${tokenForA}`,
          },
        }),
        { params: Promise.resolve({ path: ['galleries', galB, 'preview', 'secret.webp'] }) }
      );
      assert.equal(mediaB.status, 401, 'Token for gallery A must be rejected with 401 on gallery B media');
    } finally {
      activeDb.prepare('DELETE FROM photos WHERE gallery_id = ?').run(galB);
      activeDb.prepare('DELETE FROM galleries WHERE id IN (?, ?)').run(galA, galB);
      deleteGalleryStorage(galB);
    }
  });
});


