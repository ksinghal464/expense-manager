import { Env, HttpError } from './http';

// -----------------------------------------------------------------------
// Free, built-in password gate — no Cloudflare Access, no third-party
// identity provider, no billing/credit-card requirement of any kind. A
// single Worker secret (APP_PASSWORD) is the only thing needed. A
// successful login sets a signed, HttpOnly session cookie; nothing is
// stored server-side (no session table), so there's nothing to clean up
// and no D1 dependency for auth itself.
//
// The signing key is derived from APP_PASSWORD itself (SHA-256 of the
// password + a fixed label), so no second secret is required. Changing
// APP_PASSWORD automatically invalidates every previously-issued cookie.
// -----------------------------------------------------------------------

const COOKIE_NAME = 'em_session';
const SESSION_MS = 30 * 24 * 3600 * 1000; // 30 days

// The Drive callback stays exempt because Google redirects the popup there and
// that navigation does not reliably carry the session cookie. It only accepts a
// one-time state issued by the authenticated POST /api/drive/connect.
const BYPASS_PATHS = new Set(['/api/drive/callback', '/api/health', '/api/login']);

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function signingKey(env: Env): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const digest = await crypto.subtle.digest(
    'SHA-256',
    enc.encode(`${env.APP_PASSWORD}:em-session-key`)
  );
  return crypto.subtle.importKey('raw', digest, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

async function createSessionToken(env: Env): Promise<string> {
  const payload = JSON.stringify({ exp: Date.now() + SESSION_MS });
  const payloadB64 = b64url(new TextEncoder().encode(payload));
  const key = await signingKey(env);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return `${payloadB64}.${b64url(new Uint8Array(sig))}`;
}

async function verifySessionToken(env: Env, token: string): Promise<boolean> {
  const [payloadB64, sigB64] = token.split('.');
  if (!payloadB64 || !sigB64) return false;
  try {
    const key = await signingKey(env);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      b64urlDecode(sigB64),
      new TextEncoder().encode(payloadB64)
    );
    if (!ok) return false;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(payloadB64)));
    return typeof payload.exp === 'number' && Date.now() < payload.exp;
  } catch {
    return false;
  }
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

/** Constant-time-ish string compare (best-effort; fine for a personal app). */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Throws if the request doesn't carry a valid session cookie. */
export async function requireAuth(request: Request, url: URL, env: Env): Promise<void> {
  if (BYPASS_PATHS.has(url.pathname)) return;
  if (!env.APP_PASSWORD) {
    // Not configured: fail closed rather than silently allowing everyone
    // through, so a missing secret can't accidentally leave the API open.
    throw new HttpError(503, 'This app is not configured yet (missing APP_PASSWORD secret).');
  }
  const token = readCookie(request, COOKIE_NAME);
  if (!token || !(await verifySessionToken(env, token))) {
    throw new HttpError(401, 'Not signed in.');
  }
}

const MAX_LOGIN_TRIES = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_KEY = 'login_attempts:';

/** The caller's network: the IPv4 address, or the /64 an IPv6 user controls. */
export function clientNetwork(request: Request): string {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const groups = head.split(':').filter(Boolean);
  if (tail !== undefined) while (groups.length < 4) groups.push('0');
  return groups.slice(0, 4).join(':');
}

/**
 * Count this attempt and refuse once a network has made too many in the window.
 * Counting comes before the password check, so parallel guesses can't slip by.
 * Kept in `settings`, which backups don't include.
 */
async function countLoginAttempt(env: Env, key: string): Promise<void> {
  const nowMs = Date.now();
  const at = new Date(nowMs).toISOString();
  const cutoff = new Date(nowMs - LOGIN_WINDOW_MS).toISOString();
  // updated_at holds the start of the window.
  const row = await env.DB.prepare(
    `INSERT INTO settings (key,value,updated_at) VALUES (?1,'1',?2)
     ON CONFLICT(key) DO UPDATE SET
       value=CASE WHEN updated_at<?3 THEN '1' ELSE CAST(CAST(value AS INTEGER)+1 AS TEXT) END,
       updated_at=CASE WHEN updated_at<?3 THEN ?2 ELSE updated_at END
     RETURNING value`
  )
    .bind(key, at, cutoff)
    .first<{ value: string }>();
  if (Number(row?.value) > MAX_LOGIN_TRIES)
    throw new HttpError(429, 'Too many wrong passwords. Try again in 15 minutes.');
}

/** POST /api/login handler: checks the password, issues the session cookie. */
export async function handleLogin(request: Request, env: Env): Promise<Response> {
  if (!env.APP_PASSWORD) {
    throw new HttpError(503, 'This app is not configured yet (missing APP_PASSWORD secret).');
  }
  let password = '';
  try {
    const body = (await request.json()) as { password?: string };
    password = String(body?.password || '');
  } catch {
    throw new HttpError(400, 'Body must be JSON with a "password" field.');
  }
  const attemptKey = LOGIN_KEY + clientNetwork(request);
  await countLoginAttempt(env, attemptKey);
  if (!password || !safeEqual(password, env.APP_PASSWORD)) {
    throw new HttpError(401, 'Incorrect password.');
  }
  // Signed in: forget this network's count, and any that have run out.
  await env.DB.prepare(
    `DELETE FROM settings WHERE key=? OR (substr(key,1,${LOGIN_KEY.length})='${LOGIN_KEY}' AND updated_at<?)`
  )
    .bind(attemptKey, new Date(Date.now() - LOGIN_WINDOW_MS).toISOString())
    .run();
  const token = await createSessionToken(env);
  const maxAge = Math.floor(SESSION_MS / 1000);
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': `${COOKIE_NAME}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`,
    },
  });
}

/** POST /api/logout handler: clears the session cookie. */
export function handleLogout(): Response {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
    },
  });
}
