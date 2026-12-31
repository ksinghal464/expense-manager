import { Env, HttpError } from './http';
import { now } from './db';
import { fileStamp } from '../shared/period';
import type { BackupProblem } from '../shared/types';

// -----------------------------------------------------------------------
// Google Drive backup, using OAuth to the *user's own* Google account
// (Authorization Code + refresh token), not a service account. D1 remains
// the live database; Drive only ever holds an independent backup copy.
// -----------------------------------------------------------------------

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
// openid + email let the callback confirm which Google account signed in
// (non-sensitive scopes; no Google review needed).
const SCOPE = `openid email ${DRIVE_SCOPE}`;
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const BACKUP_FOLDER_NAME = 'Expense Manager Backups';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
/** Dated backups kept in the Drive folder; older ones are deleted after each backup. */
export const BACKUPS_TO_KEEP = 30;

export function backupFileName(iso: string): string {
  return `expense-manager-backup-${fileStamp(iso)}.json`;
}
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes to complete the OAuth round trip

type Row = Record<string, any>;

function oauthConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET);
}

function allowedEmail(env: Env): string {
  return (env.DRIVE_ALLOWED_EMAIL || '').trim().toLowerCase();
}

const NO_ALLOWED_EMAIL =
  'Set DRIVE_ALLOWED_EMAIL (your Google account email) in the Worker settings before connecting Google Drive.';

async function getSetting(env: Env, key: string): Promise<string | null> {
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind(key).first<Row>();
  return r ? r.value : null;
}

async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ' +
      'ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at'
  )
    .bind(key, value, now())
    .run();
}

async function deleteSetting(env: Env, key: string): Promise<void> {
  await env.DB.prepare('DELETE FROM settings WHERE key=?').bind(key).run();
}

// ---- refresh-token encryption at rest -------------------------------------
// Encrypted with AES-GCM using a Worker secret (DRIVE_TOKEN_ENCRYPTION_KEY,
// a base64-encoded 32-byte key) so a raw D1 dump doesn't hand over a working
// Google Drive credential. Ciphertext is stored as `${ivB64}.${dataB64}`.

async function importKey(env: Env): Promise<CryptoKey> {
  const raw = env.DRIVE_TOKEN_ENCRYPTION_KEY;
  if (!raw) throw new HttpError(503, 'DRIVE_TOKEN_ENCRYPTION_KEY is not configured.');
  const keyBytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function encryptToken(env: Env, plain: string): Promise<string> {
  const key = await importKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(plain);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  return `${toB64(iv)}.${toB64(new Uint8Array(cipher))}`;
}

async function decryptToken(env: Env, stored: string): Promise<string> {
  const [ivB64, dataB64] = stored.split('.');
  if (!ivB64 || !dataB64) throw new HttpError(500, 'Stored Drive token is malformed.');
  const key = await importKey(env);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(ivB64) },
    key,
    fromB64(dataB64)
  );
  return new TextDecoder().decode(plain);
}

function redirectUri(url: URL): string {
  return `${url.protocol}//${url.host}/api/drive/callback`;
}

/** Whether Drive backup can be used at all (OAuth client configured on the Worker). */
export function driveConfigured(env: Env): boolean {
  return oauthConfigured(env);
}

type DisconnectReason = 'expired' | 'manual';

/** Remember when and why Drive stopped being connected, so the UI can explain it. */
async function recordDisconnect(env: Env, reason: DisconnectReason): Promise<void> {
  await setSetting(env, 'drive_disconnected_at', now());
  await setSetting(env, 'drive_disconnect_reason', reason);
}

/** Current connection/backup status for the UI. */
export async function driveStatus(env: Env): Promise<{
  configured: boolean;
  connected: boolean;
  allowedEmailConfigured: boolean;
  lastBackupAt: string | null;
  lastBackupError: string | null;
  autoBackup: boolean;
  disconnectedAt: string | null;
  disconnectReason: DisconnectReason | null;
}> {
  const refreshToken = await getSetting(env, 'drive_refresh_token');
  const lastBackupAt = await getSetting(env, 'drive_last_backup_at');
  const lastBackupError = await getSetting(env, 'drive_last_backup_error');
  const autoBackup = (await getSetting(env, 'drive_auto_backup')) === '1';
  const connected = Boolean(refreshToken);
  const disconnectedAt = connected ? null : await getSetting(env, 'drive_disconnected_at');
  const reason = connected ? null : await getSetting(env, 'drive_disconnect_reason');
  return {
    configured: oauthConfigured(env),
    connected,
    allowedEmailConfigured: Boolean(allowedEmail(env)),
    lastBackupAt,
    lastBackupError,
    autoBackup,
    disconnectedAt,
    disconnectReason: reason === 'expired' || reason === 'manual' ? reason : null,
  };
}

/** A daily backup this old means runs are being missed. */
const BACKUP_LATE_MS = 3 * 24 * 60 * 60 * 1000;

/** What is wrong with the automatic backup, or null when it is fine or switched off. */
export async function backupProblem(env: Env): Promise<BackupProblem | null> {
  const { results } = await env.DB.prepare(
    `SELECT key, value FROM settings WHERE key IN ('drive_auto_backup','drive_refresh_token',
       'drive_disconnect_reason','drive_last_backup_at','drive_last_backup_error')`
  ).all<Row>();
  const s = new Map(results.map((r) => [r.key as string, r.value as string]));
  if (s.get('drive_auto_backup') !== '1') return null;
  const lastBackupAt = s.get('drive_last_backup_at') || null;
  if (!s.get('drive_refresh_token'))
    return s.get('drive_disconnect_reason') === 'manual'
      ? null
      : { reason: 'disconnected', lastBackupAt };
  if (s.get('drive_last_backup_error')) return { reason: 'failed', lastBackupAt };
  if (lastBackupAt && Date.now() - Date.parse(lastBackupAt) > BACKUP_LATE_MS)
    return { reason: 'late', lastBackupAt };
  return null;
}

/**
 * Build the Google consent-screen URL the browser should be sent to. Only
 * reachable through the authenticated POST /api/drive/connect. Generates a
 * random, single-use `state` value bound to a short expiry; the
 * unauthenticated callback accepts nothing without it.
 */
export async function driveAuthUrl(env: Env, url: URL): Promise<string> {
  if (!oauthConfigured(env)) {
    throw new HttpError(
      503,
      'Google Drive is not configured (set GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET secrets).'
    );
  }
  const allowed = allowedEmail(env);
  if (!allowed) throw new HttpError(503, NO_ALLOWED_EMAIL);
  const state = crypto.randomUUID();
  await setSetting(env, 'drive_oauth_state', state);
  await setSetting(env, 'drive_oauth_state_expires_at', String(Date.now() + STATE_TTL_MS));
  const params = new URLSearchParams({
    client_id: env.GOOGLE_OAUTH_CLIENT_ID!,
    redirect_uri: redirectUri(url),
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    login_hint: allowed,
    state,
  });
  return `${AUTH_URL}?${params.toString()}`;
}

/**
 * Validate a callback's `state` against the one issued by driveAuthUrl.
 * A mismatching request leaves the pending state alone, so a stray or forged
 * callback can't cancel a connection the owner has in progress. A matching
 * state is consumed immediately, so it can never be reused.
 */
async function consumeState(env: Env, state: string | null): Promise<void> {
  const expected = await getSetting(env, 'drive_oauth_state');
  if (!state || !expected || state !== expected) {
    throw new HttpError(
      400,
      'This Google sign-in was not started from your logged-in app. Retry from Manage → Data.'
    );
  }
  const expiresAtRaw = await getSetting(env, 'drive_oauth_state_expires_at');
  await deleteSetting(env, 'drive_oauth_state');
  await deleteSetting(env, 'drive_oauth_state_expires_at');
  const expiresAt = Number(expiresAtRaw);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    throw new HttpError(400, 'The Google sign-in took too long. Retry from Manage → Data.');
  }
}

/** Decode a JWT's payload without verifying its signature. */
function jwtPayload(token: string | undefined): Record<string, unknown> | null {
  const part = token?.split('.')[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const parsed = JSON.parse(new TextDecoder().decode(fromB64(padded)));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Best-effort: tell Google to cancel a grant this app won't keep. */
async function revokeGrant(token: string | undefined): Promise<void> {
  if (!token) return;
  try {
    await fetch(REVOKE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
    });
  } catch (e) {
    console.error('drive: token revoke failed', e);
  }
}

/**
 * Exchange the authorization code for tokens and persist the refresh token,
 * but only for the allowed Google account and only if Drive access was
 * actually granted. Any rejection leaves the existing connection untouched.
 */
export async function driveHandleCallback(
  env: Env,
  url: URL,
  code: string,
  state: string | null
): Promise<void> {
  if (!oauthConfigured(env)) throw new HttpError(503, 'Google Drive is not configured.');
  const allowed = allowedEmail(env);
  if (!allowed) throw new HttpError(503, NO_ALLOWED_EMAIL);
  await consumeState(env, state);
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_OAUTH_CLIENT_ID!,
      client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET!,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri(url),
    }),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new HttpError(502, `Google token exchange failed (${r.status}). ${detail.slice(0, 200)}`);
  }
  const j = (await r.json()) as {
    refresh_token?: string;
    access_token?: string;
    id_token?: string;
    scope?: string;
  };
  const reject = async (message: string): Promise<never> => {
    await revokeGrant(j.refresh_token || j.access_token);
    throw new HttpError(403, message);
  };

  // Google lets people untick individual permissions on the consent screen.
  if (!(j.scope || '').split(/\s+/).includes(DRIVE_SCOPE)) {
    await reject('Google Drive access was not granted. Reconnect and tick the Drive permission.');
  }
  // The ID token comes straight from Google's token endpoint over TLS, so per
  // OpenID Connect Core 3.1.3.7 its signature check may be skipped; the
  // audience, issuer and expiry are still checked.
  const claims = jwtPayload(j.id_token);
  const aud = claims?.aud;
  const audOk = Array.isArray(aud)
    ? aud.includes(env.GOOGLE_OAUTH_CLIENT_ID)
    : aud === env.GOOGLE_OAUTH_CLIENT_ID;
  if (
    !claims ||
    !audOk ||
    !GOOGLE_ISSUERS.has(String(claims.iss)) ||
    !(Number(claims.exp) * 1000 > Date.now())
  ) {
    await reject('Google did not confirm which account signed in. Retry from Manage → Data.');
  }
  const verified = claims!.email_verified === true || claims!.email_verified === 'true';
  const email = typeof claims!.email === 'string' ? claims!.email.trim().toLowerCase() : '';
  if (!verified || email !== allowed) {
    await reject(
      'This Google account is not allowed. Sign in with the account set in DRIVE_ALLOWED_EMAIL.'
    );
  }

  if (!j.refresh_token) {
    // Google only returns a refresh_token the first time consent is granted
    // (or when prompt=consent forces a new one, as above). If it's missing
    // and we don't already have one stored, the connect flow must be retried.
    const existing = await getSetting(env, 'drive_refresh_token');
    if (!existing)
      throw new HttpError(502, 'Google did not return a refresh token. Please retry connecting.');
  } else {
    await setSetting(env, 'drive_refresh_token', await encryptToken(env, j.refresh_token));
  }
  // Fresh connection: drop the record of why it was previously disconnected.
  await deleteSetting(env, 'drive_disconnected_at');
  await deleteSetting(env, 'drive_disconnect_reason');
  await deleteSetting(env, 'drive_last_backup_error');
}

export async function driveDisconnect(env: Env): Promise<void> {
  const encrypted = await getSetting(env, 'drive_refresh_token');
  if (encrypted) {
    try {
      await revokeGrant(await decryptToken(env, encrypted));
    } catch (e) {
      // Best-effort: still clear the local credential even if the token is undecryptable.
      console.error('drive: token revoke failed', e);
    }
  }
  await deleteSetting(env, 'drive_refresh_token');
  await deleteSetting(env, 'drive_backup_file_id');
  await deleteSetting(env, 'drive_backup_folder_id');
  await deleteSetting(env, 'drive_last_backup_error');
  // drive_last_backup_at is kept so the Data tab can still show the last backup.
  await recordDisconnect(env, 'manual');
}

async function getAccessToken(env: Env): Promise<string> {
  const encrypted = await getSetting(env, 'drive_refresh_token');
  if (!encrypted) throw new HttpError(409, 'Google Drive is not connected yet.');
  const refreshToken = await decryptToken(env, encrypted);
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_OAUTH_CLIENT_ID!,
      client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET!,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!r.ok) {
    const detail = (await r.json().catch(() => null)) as { error?: string } | null;
    if (detail?.error === 'invalid_grant') {
      // Expired or revoked by Google: the saved sign-in is dead for good.
      await deleteSetting(env, 'drive_refresh_token');
      await recordDisconnect(env, 'expired');
      throw new HttpError(
        502,
        'Google rejected the saved Drive sign-in, so Drive was disconnected. Reconnect in Manage → Data.'
      );
    }
    // Anything else (bad client secret, Google outage, ...) may be fixable or
    // temporary, so keep the saved sign-in and just report the failure.
    const code = detail?.error ? `: ${String(detail.error).slice(0, 60)}` : '';
    throw new HttpError(502, `Drive token refresh failed (${r.status}${code}).`);
  }
  const j = (await r.json()) as { access_token?: string };
  if (!j.access_token) throw new HttpError(502, 'Drive token refresh returned no access token.');
  return j.access_token;
}

async function driveError(r: Response, what: string): Promise<HttpError> {
  const detail = await r.text().catch(() => '');
  return new HttpError(502, `Drive ${what} failed (${r.status}). ${detail.slice(0, 300)}`);
}

/** The app's backup folder on Drive, created on first use (or again if it was trashed/deleted). */
async function backupFolder(env: Env, auth: Record<string, string>): Promise<string> {
  const saved = await getSetting(env, 'drive_backup_folder_id');
  if (saved) {
    const r = await fetch(`${DRIVE_API}/${saved}?fields=id,trashed`, { headers: auth });
    if (r.ok && !((await r.json()) as { trashed?: boolean }).trashed) return saved;
    if (r.ok || r.status === 404) await deleteSetting(env, 'drive_backup_folder_id');
    else throw await driveError(r, 'folder lookup');
  }
  const create = await fetch(`${DRIVE_API}?fields=id`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ name: BACKUP_FOLDER_NAME, mimeType: FOLDER_MIME }),
  });
  if (!create.ok) throw await driveError(create, 'folder create');
  const { id } = (await create.json()) as { id?: string };
  if (!id) throw new HttpError(502, 'Drive folder create returned no id.');
  await setSetting(env, 'drive_backup_folder_id', id);
  return id;
}

/** Delete all but the newest BACKUPS_TO_KEEP backups in the folder (best effort). */
async function pruneBackups(folderId: string, auth: Record<string, string>): Promise<void> {
  const q = encodeURIComponent(
    `'${folderId}' in parents and trashed=false and mimeType!='${FOLDER_MIME}'`
  );
  const r = await fetch(
    `${DRIVE_API}?q=${q}&orderBy=createdTime desc&pageSize=200&fields=files(id)`,
    {
      headers: auth,
    }
  );
  if (!r.ok) return;
  const { files = [] } = (await r.json()) as { files?: { id: string }[] };
  for (const f of files.slice(BACKUPS_TO_KEEP))
    await fetch(`${DRIVE_API}/${f.id}`, { method: 'DELETE', headers: auth }).catch(() => undefined);
}

/**
 * Upload the full backup JSON as a new dated file in the app's Drive folder
 * ("Expense Manager Backups"). Restore uses the newest one.
 */
export async function driveBackup(
  env: Env,
  backup: unknown
): Promise<{ ok: boolean; fileId: string; backedUpAt: string }> {
  const token = await getAccessToken(env);
  const auth = { authorization: 'Bearer ' + token };
  const folderId = await backupFolder(env, auth);
  const backedUpAt = now();

  // Create the file metadata first, then upload the JSON as media (avoids
  // hand-building a multipart body in the Worker).
  const create = await fetch(`${DRIVE_API}?fields=id`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      name: backupFileName(backedUpAt),
      mimeType: 'application/json',
      parents: [folderId],
    }),
  });
  if (!create.ok) throw await driveError(create, 'create');
  const created = (await create.json()) as { id?: string };
  if (!created.id) throw new HttpError(502, 'Drive create returned no file id.');
  const fileId = created.id;

  const upload = await fetch(`${DRIVE_UPLOAD_API}/${fileId}?uploadType=media`, {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(backup),
  });
  if (!upload.ok) {
    // Don't leave an empty file behind.
    await fetch(`${DRIVE_API}/${fileId}`, { method: 'DELETE', headers: auth }).catch(
      () => undefined
    );
    throw await driveError(upload, 'upload');
  }

  await setSetting(env, 'drive_backup_file_id', fileId);
  await setSetting(env, 'drive_last_backup_at', backedUpAt);
  await deleteSetting(env, 'drive_last_backup_error');
  await pruneBackups(folderId, auth);
  return { ok: true, fileId, backedUpAt };
}

/** The newest backup file this app has put on the connected Drive, if any. */
async function newestBackup(token: string): Promise<string | null> {
  const params = new URLSearchParams({
    q: `name contains 'expense-manager-backup' and trashed=false and mimeType='application/json'`,
    orderBy: 'createdTime desc',
    pageSize: '1',
    fields: 'files(id)',
  });
  const r = await fetch(`${DRIVE_API}?${params}`, {
    headers: { authorization: 'Bearer ' + token },
  });
  if (!r.ok) throw await driveError(r, 'backup lookup');
  const { files = [] } = (await r.json()) as { files?: { id: string }[] };
  return files[0]?.id ?? null;
}

/** Download the full backup JSON currently stored on Drive. */
export async function driveRestore(env: Env): Promise<unknown> {
  const token = await getAccessToken(env);
  // The saved id is gone after a reconnect or on a fresh database; the files are not.
  const fileId = (await getSetting(env, 'drive_backup_file_id')) || (await newestBackup(token));
  if (!fileId) throw new HttpError(404, 'No Drive backup found yet. Run "Backup now" first.');
  const r = await fetch(`${DRIVE_API}/${fileId}?alt=media`, {
    headers: { authorization: 'Bearer ' + token },
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw new HttpError(502, `Drive download failed (${r.status}). ${detail.slice(0, 300)}`);
  }
  return r.json();
}

export async function driveSetAutoBackup(env: Env, enabled: boolean): Promise<void> {
  await setSetting(env, 'drive_auto_backup', enabled ? '1' : '0');
}

/** Persist a durable failure reason for the last (auto or manual) backup attempt. */
export async function setDriveBackupError(env: Env, message: string): Promise<void> {
  await setSetting(env, 'drive_last_backup_error', message.slice(0, 500));
}

/**
 * HTML page returned by /api/drive/callback instead of a bare redirect, so
 * the OAuth round trip can be completed from a popup window (like a native
 * app's "Sign in with Google") without ever navigating the main app tab
 * away. If it detects a `window.opener` (i.e. it really is running in a
 * popup opened by the app), it hands the result back via postMessage and
 * closes itself; otherwise (popup blocked, or the connect link was opened
 * in the same tab) it falls back to the previous behavior of redirecting the
 * current tab back into the app.
 */
export function driveCallbackHtml(
  status: 'connected' | 'error',
  back: string,
  message = ''
): string {
  // JSON inside <script>: escape "<" so no value can close the script tag.
  const js = (v: string) => JSON.stringify(v).replace(/</g, '\\u003c');
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Google Drive</title></head>
<body>
<p>You can close this window.</p>
<script>
(function () {
  var payload = { source: 'expense-manager-drive-oauth', status: ${js(status)}, message: ${js(message)} };
  try {
    if (window.opener) {
      window.opener.postMessage(payload, window.location.origin);
      window.close();
      return;
    }
  } catch (e) {}
  window.location.replace(${js(back)});
})();
</script>
</body></html>`;
}
