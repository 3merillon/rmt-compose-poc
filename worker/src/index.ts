/**
 * RMT Compose v3 Community Library Hub — Cloudflare Worker (D1 + optional R2).
 *
 * All uploaded modules pass bounded streaming UTF-8 read, strict CSRF/Origin/session
 * auth, sliding-window rate limiting, optional fail-closed Turnstile verification,
 * hash banlist, and fuel-capped canonical AST re-serialization before immutable
 * content-addressed storage in R2 (or the D1 `module_blobs` fallback when `BUCKET`
 * is not bound yet).
 */
import { MAX_UPLOAD_BYTES, readBoundedUtf8, sanitizePlainText, validateAndCanonicalizeScore } from './validator.ts';

// Minimal structural interfaces so the Worker stays strict without generated binding types.
interface D1Prepared {
  bind: (...values: unknown[]) => D1Prepared;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
  run: () => Promise<{ success: boolean }>;
}
interface D1DatabaseLike {
  prepare: (sql: string) => D1Prepared;
}
interface R2ObjectBodyLike {
  text: () => Promise<string>;
}
interface R2BucketLike {
  head: (key: string) => Promise<unknown | null>;
  get: (key: string) => Promise<R2ObjectBodyLike | null>;
  put: (key: string, value: string | Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) => Promise<void>;
}

export interface Env {
  DB: D1DatabaseLike;
  BUCKET?: R2BucketLike;
  ALLOWED_ORIGIN: string;
  PUBLIC_APP_URL: string;
  MAX_UPLOADS_PER_HOUR: string;
  TRUST_APPROVAL_THRESHOLD: string;
  ALLOW_LOCAL_DEV_ORIGIN?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_HOSTNAMES?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  TURNSTILE_SECRET?: string;
}

export const D1_BLOB_MAX_BYTES = 900_000;
const TURNSTILE_ACTION = 'publish_module';
const MAX_REPORTS_PER_HOUR = 20;
const SESSION_TTL_SEC = 14 * 24 * 60 * 60;
const ALLOWED_KINDS = new Set(['piece', 'module', 'progression', 'chord', 'interval', 'scale']);
const ALLOWED_LICENSES = new Set(['CC0-1.0', 'CC-BY-4.0', 'CC-BY-SA-4.0']);
const ALLOWED_REASONS = new Set(['copyright_dmca', 'spam', 'abusive_metadata', 'performance_dos', 'other']);
const LOCAL_DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];
const PSL_MULTI_LABELS = new Set(['workers.dev', 'pages.dev', 'co.uk', 'org.uk', 'com.au', 'co.jp']);
const SESSION_COOKIE = 'rmt_hub_session';

export function getAllowedOrigins(env: Pick<Env, 'ALLOWED_ORIGIN' | 'ALLOW_LOCAL_DEV_ORIGIN'>): string[] {
  const configured = (env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (env.ALLOW_LOCAL_DEV_ORIGIN === 'true') {
    for (const devOrigin of LOCAL_DEV_ORIGINS) {
      if (!configured.includes(devOrigin)) configured.push(devOrigin);
    }
  }
  return configured;
}

function getDefaultAppUrl(env: Pick<Env, 'PUBLIC_APP_URL'>): string {
  return (env.PUBLIC_APP_URL || 'https://rmt.world').trim().replace(/\/+$/, '');
}

function resolveValidatedRedirectOrigin(
  env: Pick<Env, 'ALLOWED_ORIGIN' | 'ALLOW_LOCAL_DEV_ORIGIN' | 'PUBLIC_APP_URL'>,
  raw: string | null | undefined,
): string {
  const fallback = getDefaultAppUrl(env);
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fallback;
    const allowed = getAllowedOrigins(env);
    return allowed.includes(parsed.origin) ? parsed.origin : fallback;
  } catch {
    return fallback;
  }
}

function getRegistrableSite(hostname: string): string {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  const lastTwo = parts.slice(-2).join('.');
  if (PSL_MULTI_LABELS.has(lastTwo)) return parts.slice(-3).join('.');
  return lastTwo;
}

export function buildSessionCookie(
  env: Pick<Env, 'PUBLIC_APP_URL' | 'ALLOW_LOCAL_DEV_ORIGIN'>,
  req: Request,
  value: string,
  maxAgeSec: number,
  appOrigin?: string,
): string {
  const reqUrl = new URL(req.url);
  const isLocalHttp =
    reqUrl.protocol === 'http:' &&
    (reqUrl.hostname === 'localhost' || reqUrl.hostname === '127.0.0.1') &&
    env.ALLOW_LOCAL_DEV_ORIGIN === 'true';
  if (isLocalHttp) {
    return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
  }
  const targetRaw = appOrigin || req.headers.get('Origin') || getDefaultAppUrl(env);
  let sameSite: 'Lax' | 'None' = 'None';
  try {
    const targetUrl = new URL(targetRaw);
    if (getRegistrableSite(reqUrl.hostname) === getRegistrableSite(targetUrl.hostname)) {
      sameSite = 'Lax';
    }
  } catch {
    sameSite = 'Lax';
  }
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${maxAgeSec}`;
}

export function getExpectedTurnstileHostnames(
  env: Pick<Env, 'TURNSTILE_HOSTNAMES' | 'ALLOWED_ORIGIN' | 'ALLOW_LOCAL_DEV_ORIGIN'>,
): Set<string> {
  const allowLocal = env.ALLOW_LOCAL_DEV_ORIGIN === 'true';
  const rawList = (env.TURNSTILE_HOSTNAMES || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const hosts = new Set<string>();
  const source = rawList.length > 0
    ? rawList
    : getAllowedOrigins(env).map((o) => {
        try { return new URL(o).hostname.toLowerCase(); } catch { return ''; }
      }).filter(Boolean);
  for (const h of source) {
    if (!allowLocal && (h === 'localhost' || h === '127.0.0.1')) continue;
    hosts.add(h);
  }
  return hosts;
}

export async function verifyTurnstile(
  env: Pick<Env, 'TURNSTILE_SECRET' | 'TURNSTILE_HOSTNAMES' | 'ALLOWED_ORIGIN' | 'ALLOW_LOCAL_DEV_ORIGIN'>,
  token: string | undefined,
  ip: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!env.TURNSTILE_SECRET) return true;
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return false;
  const expectedHostnames = getExpectedTurnstileHostnames(env);
  if (expectedHostnames.size === 0) return false;
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip) form.set('remoteip', ip);
  try {
    const resp = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) return false;
    const body = (await resp.json()) as { success?: boolean; action?: string; hostname?: string };
    if (body.success !== true) return false;
    if (body.action !== TURNSTILE_ACTION) return false;
    if (typeof body.hostname !== 'string' || !expectedHostnames.has(body.hostname.toLowerCase())) return false;
    return true;
  } catch {
    return false;
  }
}

async function writeCanonicalBlob(
  env: Env,
  r2Key: string,
  sha256: string,
  canonicalJson: string,
  byteLength: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (env.BUCKET) {
    if (!(await env.BUCKET.head(r2Key))) {
      await env.BUCKET.put(r2Key, canonicalJson, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
    }
    return { ok: true };
  }
  if (byteLength > D1_BLOB_MAX_BYTES) {
    return {
      ok: false,
      error: `Score exceeds current D1 fallback storage cap (${Math.round(byteLength / 1024)} KB > ${Math.round(D1_BLOB_MAX_BYTES / 1024)} KB). Enable and bind the R2 BUCKET for scores up to 2 MiB.`,
    };
  }
  await env.DB.prepare(
    'INSERT OR IGNORE INTO module_blobs (sha256, canonical_json, byte_len) VALUES (?, ?, ?)',
  ).bind(sha256, canonicalJson, byteLength).run();
  return { ok: true };
}

async function readCanonicalBlob(env: Env, r2Key: string, sha256: string): Promise<string | null> {
  if (env.BUCKET) {
    const obj = await env.BUCKET.get(r2Key);
    if (obj) return obj.text();
  }
  const row = await env.DB.prepare('SELECT canonical_json FROM module_blobs WHERE sha256 = ?')
    .bind(sha256).first<{ canonical_json: string }>();
  return row ? row.canonical_json : null;
}

function baseHeaders(env: Env, reqOrigin: string | null): Headers {
  const h = new Headers({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
    'Vary': 'Origin',
  });
  const allowed = getAllowedOrigins(env);
  if (reqOrigin && allowed.includes(reqOrigin)) {
    h.set('Access-Control-Allow-Origin', reqOrigin);
    h.set('Access-Control-Allow-Credentials', 'true');
    h.set('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token');
    h.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  return h;
}

function jsonResp(env: Env, req: Request, status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  const h = baseHeaders(env, req.headers.get('Origin'));
  h.set('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) h.set(k, v);
  return new Response(JSON.stringify(body), { status, headers: h });
}

function randomTokenHex(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get('Cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function checkSameOrigin(env: Env, req: Request): boolean {
  const origin = req.headers.get('Origin');
  if (!origin) return false;
  return getAllowedOrigins(env).includes(origin);
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface AuthedUser {
  id: string;
  handle: string;
  displayName: string;
  role: 'user' | 'trusted' | 'moderator' | 'admin';
  csrfToken: string;
}

async function getAuthedUser(env: Env, req: Request): Promise<AuthedUser | null> {
  const raw = readCookie(req, SESSION_COOKIE);
  if (!raw || raw.length < 32) return null;
  const hash = await sha256Hex(raw);
  const row = await env.DB.prepare(
    `SELECT u.id, u.handle, u.display_name, u.role, u.suspended, s.csrf_token
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > datetime('now')`,
  ).bind(hash).first<{ id: string; handle: string; display_name: string; role: AuthedUser['role']; suspended: number; csrf_token: string }>();
  if (!row || row.suspended) return null;
  return { id: row.id, handle: row.handle, displayName: row.display_name, role: row.role, csrfToken: row.csrf_token };
}

function verifyCsrf(req: Request, user: AuthedUser): boolean {
  const header = req.headers.get('X-CSRF-Token') || '';
  return header.length >= 16 && constantTimeEqual(header, user.csrfToken);
}

async function checkRateLimit(env: Env, key: string, maxPerHour: number): Promise<boolean> {
  const nowSec = Math.floor(Date.now() / 1000);
  const windowSec = 3600;
  const row = await env.DB.prepare('SELECT count, window_start FROM rate_limits WHERE bucket_key = ?')
    .bind(key).first<{ count: number; window_start: number }>();
  if (!row || nowSec - row.window_start >= windowSec) {
    await env.DB.prepare('INSERT OR REPLACE INTO rate_limits (bucket_key, count, window_start) VALUES (?, 1, ?)')
      .bind(key, nowSec).run();
    return true;
  }
  if (row.count >= maxPerHour) return false;
  await env.DB.prepare('UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ?').bind(key).run();
  return true;
}

function makeSlug(title: string): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 44) || 'module';
  return `${base}-${randomTokenHex(3)}`;
}

function logEvent(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders(env, request.headers.get('Origin')) });
    }

    if (request.method === 'GET' && path === '/api/v1/health') {
      return jsonResp(env, request, 200, {
        ok: true,
        service: 'rmt-compose-hub',
        storage: env.BUCKET ? 'r2' : 'd1',
        maxBlobBytes: env.BUCKET ? MAX_UPLOAD_BYTES : D1_BLOB_MAX_BYTES,
        providers: {
          github: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
          google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
        },
        turnstileSiteKey: env.TURNSTILE_SECRET && env.TURNSTILE_SITE_KEY ? env.TURNSTILE_SITE_KEY.trim() : null,
      }, { 'Cache-Control': 'no-store' });
    }

    // ---- OAuth sign-in redirect flow (no window.opener required, COOP-safe) ----
    if (request.method === 'GET' && (path === '/api/v1/auth/github' || path === '/api/v1/auth/google')) {
      const provider = path.endsWith('/github') ? 'github' : 'google';
      const clientId = provider === 'github' ? env.GITHUB_CLIENT_ID : env.GOOGLE_CLIENT_ID;
      const clientSecret = provider === 'github' ? env.GITHUB_CLIENT_SECRET : env.GOOGLE_CLIENT_SECRET;
      if (!clientId || !clientSecret) return jsonResp(env, request, 503, { error: `${provider} OAuth is not configured.` });
      const redirectTo = resolveValidatedRedirectOrigin(env, url.searchParams.get('redirect_to'));
      const state = randomTokenHex(24);
      const stateHash = await sha256Hex(state);
      await env.DB.prepare(
        "INSERT INTO oauth_states (state_hash, provider, expires_at, redirect_to) VALUES (?, ?, datetime('now', '+10 minutes'), ?)",
      ).bind(stateHash, provider, redirectTo).run();
      const callback = `${url.origin}/api/v1/auth/callback/${provider}`;
      const authUrl = provider === 'github'
        ? `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(callback)}&scope=read:user&state=${state}`
        : `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(callback)}&response_type=code&scope=openid%20profile&state=${state}`;
      return Response.redirect(authUrl, 302);
    }

    const cbMatch = path.match(/^\/api\/v1\/auth\/callback\/(github|google)$/);
    if (request.method === 'GET' && cbMatch) {
      const provider = cbMatch[1] as 'github' | 'google';
      const code = url.searchParams.get('code') || '';
      const state = url.searchParams.get('state') || '';
      if (!code || state.length < 24) return jsonResp(env, request, 400, { error: 'Invalid OAuth callback parameters.' });
      const stateHash = await sha256Hex(state);
      const savedState = await env.DB.prepare(
        "SELECT state_hash, redirect_to FROM oauth_states WHERE state_hash = ? AND provider = ? AND expires_at > datetime('now')",
      ).bind(stateHash, provider).first<{ state_hash: string; redirect_to: string | null }>();
      await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash = ?').bind(stateHash).run();
      if (!savedState) return jsonResp(env, request, 400, { error: 'Expired or invalid OAuth state.' });

      const clientId = provider === 'github' ? env.GITHUB_CLIENT_ID : env.GOOGLE_CLIENT_ID;
      const clientSecret = provider === 'github' ? env.GITHUB_CLIENT_SECRET : env.GOOGLE_CLIENT_SECRET;
      if (!clientId || !clientSecret) return jsonResp(env, request, 503, { error: 'OAuth secrets not configured.' });
      const callback = `${url.origin}/api/v1/auth/callback/${provider}`;

      let providerUserId = '';
      let rawHandle = 'composer';
      let displayName = 'Composer';
      if (provider === 'github') {
        const tokResp = await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: callback }),
        });
        if (!tokResp.ok) return jsonResp(env, request, 401, { error: 'OAuth token exchange failed.' });
        const tok = (await tokResp.json()) as { access_token?: string };
        if (!tok.access_token) return jsonResp(env, request, 401, { error: 'OAuth token exchange failed.' });
        const uResp = await fetch('https://api.github.com/user', {
          headers: { Authorization: `Bearer ${tok.access_token}`, 'User-Agent': 'rmt-compose-hub' },
        });
        if (!uResp.ok) return jsonResp(env, request, 401, { error: 'Could not read GitHub profile.' });
        const gh = (await uResp.json()) as { id?: number | string; login?: string; name?: string };
        if (!gh.id) return jsonResp(env, request, 401, { error: 'Could not read GitHub profile.' });
        providerUserId = String(gh.id);
        rawHandle = gh.login || 'composer';
        displayName = sanitizePlainText(gh.name || gh.login || 'Composer', 64) || 'Composer';
      } else {
        const tokResp = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: callback, grant_type: 'authorization_code' }),
        });
        if (!tokResp.ok) return jsonResp(env, request, 401, { error: 'OAuth token exchange failed.' });
        const tok = (await tokResp.json()) as { access_token?: string };
        if (!tok.access_token) return jsonResp(env, request, 401, { error: 'OAuth token exchange failed.' });
        const uResp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
          headers: { Authorization: `Bearer ${tok.access_token}` },
        });
        if (!uResp.ok) return jsonResp(env, request, 401, { error: 'Could not read Google profile.' });
        const gg = (await uResp.json()) as { sub?: string; name?: string; given_name?: string };
        if (!gg.sub) return jsonResp(env, request, 401, { error: 'Could not read Google profile.' });
        providerUserId = String(gg.sub);
        rawHandle = gg.given_name || gg.name || 'composer';
        displayName = sanitizePlainText(gg.name || 'Composer', 64) || 'Composer';
      }

      const existing = await env.DB.prepare('SELECT id, suspended FROM users WHERE provider = ? AND provider_user_id = ?')
        .bind(provider, providerUserId).first<{ id: string; suspended: number }>();
      let userId: string;
      if (existing) {
        if (existing.suspended) return jsonResp(env, request, 403, { error: 'Account suspended.' });
        userId = existing.id;
      } else {
        userId = crypto.randomUUID();
        const baseHandle = rawHandle.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20) || 'composer';
        const handle = `${baseHandle}-${randomTokenHex(2)}`;
        await env.DB.prepare('INSERT INTO users (id, provider, provider_user_id, handle, display_name) VALUES (?, ?, ?, ?, ?)')
          .bind(userId, provider, providerUserId, handle, displayName).run();
      }
      const sessionRaw = randomTokenHex(32);
      const sessionHash = await sha256Hex(sessionRaw);
      const csrf = randomTokenHex(24);
      await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at) VALUES (?, ?, ?, datetime('now', '+14 days'))")
        .bind(sessionHash, userId, csrf).run();
      const returnOrigin = resolveValidatedRedirectOrigin(env, savedState.redirect_to);
      logEvent('user_signed_in', { userId, provider });
      const headers = new Headers({
        Location: returnOrigin,
        'Set-Cookie': buildSessionCookie(env, request, sessionRaw, SESSION_TTL_SEC, returnOrigin),
        'Cache-Control': 'no-store',
      });
      return new Response(null, { status: 302, headers });
    }

    if (request.method === 'GET' && path === '/api/v1/auth/me') {
      const user = await getAuthedUser(env, request);
      return jsonResp(env, request, 200, { user }, { 'Cache-Control': 'private, no-store' });
    }

    if (request.method === 'POST' && path === '/api/v1/auth/logout') {
      if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
      const user = await getAuthedUser(env, request);
      if (user && !verifyCsrf(request, user)) return jsonResp(env, request, 403, { error: 'Invalid CSRF token.' });
      const raw = readCookie(request, SESSION_COOKIE);
      if (raw) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(raw)).run();
      return jsonResp(env, request, 200, { ok: true }, {
        'Set-Cookie': buildSessionCookie(env, request, '', 0),
        'Cache-Control': 'no-store',
      });
    }

    // ---- Browse published catalog ----
    if (request.method === 'GET' && path === '/api/v1/modules') {
      const q = sanitizePlainText(url.searchParams.get('q') ?? '', 80);
      const kind = url.searchParams.get('kind') ?? '';
      const sort = url.searchParams.get('sort') ?? 'popular';
      const limit = Math.max(1, Math.min(60, Number(url.searchParams.get('limit')) || 24));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);

      const where: string[] = ["m.status = 'published'"];
      const binds: unknown[] = [];
      if (ALLOWED_KINDS.has(kind)) { where.push('m.kind = ?'); binds.push(kind); }
      if (q) {
        const cleaned = q.replace(/[%_]/g, '');
        if (cleaned) {
          where.push('(m.title LIKE ? OR m.description LIKE ? OR u.handle LIKE ? OR EXISTS (SELECT 1 FROM module_tags mt WHERE mt.module_id = m.id AND mt.tag LIKE ?))');
          const pat = `%${cleaned}%`;
          binds.push(pat, pat, pat, pat.toLowerCase());
        }
      }
      const whereSql = where.join(' AND ');
      const orderBy = sort === 'newest' ? 'm.created_at DESC' : sort === 'pins' ? 'm.pins_count DESC, m.stars_count DESC' : 'm.stars_count DESC, m.created_at DESC';
      const countRow = await env.DB.prepare(
        `SELECT COUNT(*) AS total FROM modules m JOIN users u ON u.id = m.author_id WHERE ${whereSql}`,
      ).bind(...binds).first<{ total: number }>();
      const rows = await env.DB.prepare(
        `SELECT m.*, u.handle AS author_handle,
                (SELECT GROUP_CONCAT(mt.tag, ',') FROM module_tags mt WHERE mt.module_id = m.id) AS tags_csv
         FROM modules m JOIN users u ON u.id = m.author_id
         WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      ).bind(...binds, limit, offset).all<Record<string, unknown>>();

      const viewer = await getAuthedUser(env, request);
      const starredIds = new Set<string>();
      if (viewer && rows.results.length > 0) {
        const ids = rows.results.map((r) => String(r.id));
        const placeholders = ids.map(() => '?').join(', ');
        const starRows = await env.DB.prepare(
          `SELECT module_id FROM stars WHERE user_id = ? AND module_id IN (${placeholders})`,
        ).bind(viewer.id, ...ids).all<{ module_id: string }>();
        for (const sr of starRows.results) starredIds.add(sr.module_id);
      }

      const items = rows.results.map((r) => ({
        id: r.id,
        slug: r.slug,
        kind: r.kind,
        title: r.title,
        description: r.description,
        authorHandle: r.author_handle,
        license: r.license,
        status: r.status,
        latestVersion: r.latest_version,
        sha256: r.latest_sha256,
        noteCount: r.note_count,
        tuning: r.tuning,
        tags: typeof r.tags_csv === 'string' && r.tags_csv ? r.tags_csv.split(',').filter(Boolean) : [],
        starsCount: r.stars_count,
        pinsCount: r.pins_count,
        viewerStarred: viewer ? starredIds.has(String(r.id)) : false,
        stats: JSON.parse(String(r.stats_json || '{}')),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
      return jsonResp(env, request, 200, { items, total: Number(countRow?.total ?? items.length) }, { 'Cache-Control': 'private, no-store' });
    }

    // ---- Fetch immutable canonical version ----
    const verMatch = path.match(/^\/api\/v1\/modules\/([a-z0-9-]{2,64})\/(latest|v\/(\d+))$/);
    if (request.method === 'GET' && verMatch) {
      const slug = verMatch[1];
      const reqVer = verMatch[3] ? Number(verMatch[3]) : null;
      const modRow = await env.DB.prepare(
        `SELECT m.*, u.handle AS author_handle FROM modules m JOIN users u ON u.id = m.author_id WHERE m.slug = ?`,
      ).bind(slug).first<Record<string, unknown>>();
      if (!modRow) return jsonResp(env, request, 404, { error: 'Module not found.' });
      if (modRow.status !== 'published') {
        const viewer = await getAuthedUser(env, request);
        const canSee = viewer && (viewer.id === modRow.author_id || viewer.role === 'moderator' || viewer.role === 'admin');
        if (!canSee) return jsonResp(env, request, 404, { error: 'Module not found.' });
      }
      const vNum = reqVer ?? Number(modRow.latest_version);
      const vRow = await env.DB.prepare('SELECT r2_key, sha256 FROM module_versions WHERE module_id = ? AND version_num = ?')
        .bind(modRow.id, vNum).first<{ r2_key: string; sha256: string }>();
      if (!vRow) return jsonResp(env, request, 404, { error: 'Version not found.' });
      const blobText = await readCanonicalBlob(env, vRow.r2_key, vRow.sha256);
      if (blobText === null) return jsonResp(env, request, 404, { error: 'Canonical score blob missing.' });
      const cacheCtl = reqVer != null && modRow.status === 'published'
        ? 'public, max-age=31536000, immutable'
        : 'private, no-store';
      return jsonResp(env, request, 200, {
        module: {
          id: modRow.id,
          slug: modRow.slug,
          kind: modRow.kind,
          title: modRow.title,
          description: modRow.description,
          authorHandle: modRow.author_handle,
          license: modRow.license,
          status: modRow.status,
          latestVersion: vNum,
          sha256: vRow.sha256,
          noteCount: modRow.note_count,
          stats: JSON.parse(String(modRow.stats_json || '{}')),
        },
        score: JSON.parse(blobText),
      }, { 'Cache-Control': cacheCtl });
    }

    // ---- Zero-trust canonical module publish ----
    if (request.method === 'POST' && path === '/api/v1/modules') {
      if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
      const user = await getAuthedUser(env, request);
      if (!user) return jsonResp(env, request, 401, { error: 'Sign in required.' });
      if (!verifyCsrf(request, user)) return jsonResp(env, request, 403, { error: 'Invalid CSRF token.' });

      const maxPerHour = Math.max(1, Number(env.MAX_UPLOADS_PER_HOUR) || 10);
      const ip = request.headers.get('CF-Connecting-IP');
      if (!(await checkRateLimit(env, `upload:u:${user.id}`, maxPerHour))) {
        return jsonResp(env, request, 429, { error: 'Hourly upload rate limit reached.' });
      }

      const bodyRead = await readBoundedUtf8(request.body, MAX_UPLOAD_BYTES + 16_384);
      if (!bodyRead.ok) return jsonResp(env, request, 413, { error: bodyRead.error });

      const payload = parseJsonObject(bodyRead.text);
      if (!payload) return jsonResp(env, request, 400, { error: 'Malformed JSON body.' });
      if (!(await verifyTurnstile(env, typeof payload.turnstileToken === 'string' ? payload.turnstileToken : undefined, ip))) {
        return jsonResp(env, request, 403, { error: 'Turnstile verification failed.' });
      }
      const title = sanitizePlainText(payload.title, 80);
      const description = sanitizePlainText(payload.description, 500);
      const kind = String(payload.kind || '');
      const license = String(payload.license || '');
      if (title.length < 2) return jsonResp(env, request, 400, { error: 'Title must be at least 2 characters.' });
      if (!ALLOWED_KINDS.has(kind)) return jsonResp(env, request, 400, { error: 'Invalid module kind.' });
      if (!ALLOWED_LICENSES.has(license)) return jsonResp(env, request, 400, { error: 'Unsupported license.' });
      if (payload.attestedOriginal !== true) return jsonResp(env, request, 400, { error: 'Originality/public-domain attestation is required.' });
      if (!payload.score || typeof payload.score !== 'object' || Array.isArray(payload.score)) {
        return jsonResp(env, request, 400, { error: 'Missing score object.' });
      }

      const validated = validateAndCanonicalizeScore(JSON.stringify(payload.score));
      if (!validated.ok) {
        logEvent('upload_rejected', { userId: user.id, reason: validated.error });
        return jsonResp(env, request, 400, { error: validated.error });
      }

      const digest = await sha256Hex(validated.canonicalJson);
      const banned = await env.DB.prepare('SELECT sha256 FROM blocked_hashes WHERE sha256 = ?').bind(digest).first();
      if (banned) return jsonResp(env, request, 403, { error: 'This module content has been blocked.' });

      const r2Key = `modules/sha256/${digest}.json`;
      const stored = await writeCanonicalBlob(env, r2Key, digest, validated.canonicalJson, validated.byteLength);
      if (!stored.ok) return jsonResp(env, request, 413, { error: stored.error });

      const modId = crypto.randomUUID();
      const verId = crypto.randomUUID();
      const slug = makeSlug(title);
      const status = user.role === 'user' ? 'pending_review' : 'published';
      const statsJson = JSON.stringify(validated.stats);
      const tuning = sanitizePlainText(payload.tuning, 40) || null;

      await env.DB.prepare(
        `INSERT INTO modules (id, slug, author_id, kind, title, description, license, status, latest_version, latest_sha256, note_count, tuning, stats_json, attested_original)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 1)`,
      ).bind(modId, slug, user.id, kind, title, description, license, status, digest, validated.stats.noteCount, tuning, statsJson).run();

      await env.DB.prepare(
        `INSERT INTO module_versions (id, module_id, version_num, sha256, r2_key, byte_len, note_count, stats_json)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
      ).bind(verId, modId, digest, r2Key, validated.byteLength, validated.stats.noteCount, statsJson).run();

      const tags = Array.isArray(payload.tags) ? payload.tags.slice(0, 10) : [];
      for (const rawTag of tags) {
        const t = sanitizePlainText(rawTag, 24).toLowerCase().replace(/[^a-z0-9_-]/g, '');
        if (t) await env.DB.prepare('INSERT OR IGNORE INTO module_tags (module_id, tag) VALUES (?, ?)').bind(modId, t).run();
      }

      logEvent('upload_accepted', { modId, slug, userId: user.id, status, notes: validated.stats.noteCount, bytes: validated.byteLength, storage: env.BUCKET ? 'r2' : 'd1' });
      return jsonResp(env, request, 201, {
        module: { id: modId, slug, kind, title, description, authorHandle: user.handle, license, status, latestVersion: 1, sha256: digest, stats: validated.stats },
      });
    }

    // ---- Star toggle (recounted directly from stars table to avoid drift) ----
    const starMatch = path.match(/^\/api\/v1\/modules\/([a-z0-9-]{2,64})\/star$/);
    if (request.method === 'POST' && starMatch) {
      if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
      const user = await getAuthedUser(env, request);
      if (!user) return jsonResp(env, request, 401, { error: 'Sign in required.' });
      if (!verifyCsrf(request, user)) return jsonResp(env, request, 403, { error: 'Invalid CSRF token.' });
      const mod = await env.DB.prepare("SELECT id FROM modules WHERE slug = ? AND status = 'published'")
        .bind(starMatch[1]).first<{ id: string }>();
      if (!mod) return jsonResp(env, request, 404, { error: 'Module not found.' });
      const exists = await env.DB.prepare('SELECT 1 FROM stars WHERE user_id = ? AND module_id = ?').bind(user.id, mod.id).first();
      let starred: boolean;
      if (exists) {
        await env.DB.prepare('DELETE FROM stars WHERE user_id = ? AND module_id = ?').bind(user.id, mod.id).run();
        starred = false;
      } else {
        await env.DB.prepare('INSERT OR IGNORE INTO stars (user_id, module_id) VALUES (?, ?)').bind(user.id, mod.id).run();
        starred = true;
      }
      await env.DB.prepare('UPDATE modules SET stars_count = (SELECT COUNT(*) FROM stars WHERE module_id = ?) WHERE id = ?')
        .bind(mod.id, mod.id).run();
      const countRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM stars WHERE module_id = ?')
        .bind(mod.id).first<{ c: number }>();
      return jsonResp(env, request, 200, { starred, starsCount: Number(countRow?.c ?? 0) });
    }

    // ---- Abuse / DMCA report ----
    const repMatch = path.match(/^\/api\/v1\/modules\/([a-z0-9-]{2,64})\/report$/);
    if (request.method === 'POST' && repMatch) {
      if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
      const user = await getAuthedUser(env, request);
      if (!user) return jsonResp(env, request, 401, { error: 'Sign in required.' });
      if (!verifyCsrf(request, user)) return jsonResp(env, request, 403, { error: 'Invalid CSRF token.' });
      if (!(await checkRateLimit(env, `report:u:${user.id}`, MAX_REPORTS_PER_HOUR))) {
        return jsonResp(env, request, 429, { error: 'Hourly report rate limit reached.' });
      }
      const body = await readBoundedUtf8(request.body, 8_192);
      if (!body.ok) return jsonResp(env, request, 413, { error: body.error });
      const data = parseJsonObject(body.text);
      if (!data) return jsonResp(env, request, 400, { error: 'Malformed JSON body.' });
      const reason = String(data.reason || '');
      if (!ALLOWED_REASONS.has(reason)) return jsonResp(env, request, 400, { error: 'Invalid report reason.' });
      const details = sanitizePlainText(data.details, 600);
      const mod = await env.DB.prepare('SELECT id FROM modules WHERE slug = ?').bind(repMatch[1]).first<{ id: string }>();
      if (!mod) return jsonResp(env, request, 404, { error: 'Module not found.' });
      const rid = crypto.randomUUID();
      await env.DB.prepare('INSERT INTO reports (id, module_id, reporter_id, reason, details) VALUES (?, ?, ?, ?, ?)')
        .bind(rid, mod.id, user.id, reason, details).run();
      await env.DB.prepare('INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), user.id, 'report_created', 'module', mod.id, JSON.stringify({ reason })).run();
      logEvent('report_created', { reportId: rid, moduleId: mod.id, userId: user.id, reason });
      return jsonResp(env, request, 201, { ok: true, reportId: rid });
    }

    // ---- Moderator queue & decision (strict RBAC) ----
    if (request.method === 'GET' && path === '/api/v1/mod/queue') {
      const user = await getAuthedUser(env, request);
      if (!user || (user.role !== 'moderator' && user.role !== 'admin')) {
        return jsonResp(env, request, 403, { error: 'Moderator access required.' });
      }
      const pending = await env.DB.prepare(
        `SELECT m.id, m.slug, m.kind, m.title, m.description, m.license, m.latest_version, m.note_count, m.created_at,
                u.handle AS author_handle
         FROM modules m JOIN users u ON u.id = m.author_id
         WHERE m.status = 'pending_review' ORDER BY m.created_at ASC LIMIT 50`,
      ).all();
      const reports = await env.DB.prepare(
        `SELECT r.id, r.module_id, r.reason, r.details, r.created_at,
                u.handle AS reporter_handle,
                m.slug AS module_slug, m.title AS module_title, m.status AS module_status, m.latest_version AS module_version
         FROM reports r
         JOIN users u ON u.id = r.reporter_id
         JOIN modules m ON m.id = r.module_id
         WHERE r.status = 'open' ORDER BY r.created_at ASC LIMIT 50`,
      ).all();
      return jsonResp(env, request, 200, { pending: pending.results, reports: reports.results }, { 'Cache-Control': 'private, no-store' });
    }

    const decMatch = path.match(/^\/api\/v1\/mod\/modules\/([a-z0-9-]{8,64})\/decision$/);
    if (request.method === 'POST' && decMatch) {
      if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
      const user = await getAuthedUser(env, request);
      if (!user || (user.role !== 'moderator' && user.role !== 'admin') || !verifyCsrf(request, user)) {
        return jsonResp(env, request, 403, { error: 'Moderator access required.' });
      }
      const body = await readBoundedUtf8(request.body, 4_096);
      if (!body.ok) return jsonResp(env, request, 413, { error: body.error });
      const data = parseJsonObject(body.text);
      if (!data) return jsonResp(env, request, 400, { error: 'Malformed JSON body.' });
      const decision = String(data.decision || '');
      const reason = sanitizePlainText(data.reason, 200);
      const mod = await env.DB.prepare('SELECT id, author_id, latest_sha256 FROM modules WHERE id = ?')
        .bind(decMatch[1]).first<{ id: string; author_id: string; latest_sha256: string }>();
      if (!mod) return jsonResp(env, request, 404, { error: 'Module not found.' });
      const threshold = Math.max(1, Number(env.TRUST_APPROVAL_THRESHOLD) || 3);
      if (decision === 'approve') {
        await env.DB.prepare("UPDATE modules SET status = 'published', updated_at = datetime('now') WHERE id = ?").bind(mod.id).run();
        await env.DB.prepare('UPDATE users SET approved_count = approved_count + 1 WHERE id = ?').bind(mod.author_id).run();
        await env.DB.prepare("UPDATE users SET role = 'trusted' WHERE id = ? AND role = 'user' AND approved_count >= ?").bind(mod.author_id, threshold).run();
      } else if (decision === 'unlist' || decision === 'remove' || decision === 'ban_hash') {
        const nextStatus = decision === 'unlist' ? 'unlisted' : 'removed';
        await env.DB.prepare("UPDATE modules SET status = ?, updated_at = datetime('now') WHERE id = ?").bind(nextStatus, mod.id).run();
        if (decision === 'remove' || decision === 'ban_hash') {
          await env.DB.prepare("UPDATE reports SET status = 'resolved' WHERE module_id = ? AND status = 'open'").bind(mod.id).run();
        }
        if (decision === 'ban_hash') {
          await env.DB.prepare('INSERT OR IGNORE INTO blocked_hashes (sha256, reason, blocked_by) VALUES (?, ?, ?)')
            .bind(mod.latest_sha256, reason || 'policy', user.id).run();
        }
      } else {
        return jsonResp(env, request, 400, { error: 'Invalid moderation decision.' });
      }
      await env.DB.prepare('INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), user.id, `mod_${decision}`, 'module', mod.id, JSON.stringify({ reason })).run();
      logEvent('mod_decision', { actorId: user.id, moduleId: mod.id, decision });
      return jsonResp(env, request, 200, { ok: true, decision });
    }

    const dismissMatch = path.match(/^\/api\/v1\/mod\/reports\/([a-z0-9-]{8,64})\/dismiss$/);
    if (request.method === 'POST' && dismissMatch) {
      if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
      const user = await getAuthedUser(env, request);
      if (!user || (user.role !== 'moderator' && user.role !== 'admin') || !verifyCsrf(request, user)) {
        return jsonResp(env, request, 403, { error: 'Moderator access required.' });
      }
      const rep = await env.DB.prepare('SELECT id FROM reports WHERE id = ?')
        .bind(dismissMatch[1]).first<{ id: string }>();
      if (!rep) return jsonResp(env, request, 404, { error: 'Report not found.' });
      await env.DB.prepare("UPDATE reports SET status = 'dismissed' WHERE id = ?").bind(rep.id).run();
      await env.DB.prepare('INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), user.id, 'mod_report_dismissed', 'report', rep.id, '{}').run();
      logEvent('mod_report_dismissed', { actorId: user.id, reportId: rep.id });
      return jsonResp(env, request, 200, { ok: true, reportId: rep.id });
    }

    return jsonResp(env, request, 404, { error: 'Not found.' });
  },
};
