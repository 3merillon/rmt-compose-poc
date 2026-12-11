/**
 * RMT Compose v3 Unsupervised Community Library Hub — Cloudflare Worker (D1 + optional R2).
 *
 * Security & privacy invariants:
 *   1. Fail-closed operational modes (`HUB_MODE`: `'off'` | `'read_only'` | `'public'`),
 *      with Bearer-authenticated `/api/v1/admin/*` operator routes active in all modes.
 *   2. Zero-free-form-text public surface: deterministic musicological titles, opaque
 *      vowel-free `m-...` slugs, strict allowlist tags, and `X-Robots-Tag: noindex, nofollow, noarchive`
 *      on every response. Author-private `privateTitle` / `privateNotes` are returned ONLY
 *      to the authenticated author on `GET /api/v1/my/modules`.
 *   3. Zero PII stored: OAuth callbacks verify email verification + GitHub account age,
 *      immediately discard raw emails/names/logins/avatars, key accounts by
 *      `HMAC-SHA256(SUBJECT_HMAC_SECRET, provider + ":" + subject)`, assign deterministic
 *      musical pseudonyms, and enforce permanent non-PII erasure tombstones.
 *   4. Mandatory `CC0-1.0` public-domain dedication logged in `publish_consents`, fail-closed
 *      Turnstile verification, progressive atomic upload quotas + hourly global circuit breaker,
 *      dual exact (`sha256`) + structural (`structure_sha256`) deduplication & hash banlist,
 *      author-diverse keyset cursor pagination, and grief-proof distinct-subject/distinct-IP
 *      auto-quarantine.
 */
import {
  ALLOWED_PUBLIC_TAGS,
  MAX_UPLOAD_BYTES,
  PUBLIC_HUB_CONSENT_VERSION,
  PUBLIC_HUB_LICENSE,
  PUBLIC_MAX_SCORE_BYTES,
  arePitchContoursNearDuplicate,
  computeStructureSha256,
  isAllowedPublicKind,
  isAllowedReportReason,
  parseSafeJson,
  readBoundedUtf8,
  sanitizePlainText,
  sha256Hex,
  validateAndCanonicalizeScore,
  validatePublicTags,
  type HubMode,
  type PublicHubTag,
} from './validator.ts';

// Minimal structural interfaces so the Worker stays strict without generated binding types.
export interface D1Prepared {
  bind: (...values: unknown[]) => D1Prepared;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
  run: () => Promise<{ success: boolean }>;
}
export interface D1DatabaseLike {
  prepare: (sql: string) => D1Prepared;
  batch?: (statements: D1Prepared[]) => Promise<unknown[]>;
}
export interface R2ObjectBodyLike {
  text: () => Promise<string>;
}
export interface R2BucketLike {
  head: (key: string) => Promise<unknown | null>;
  get: (key: string) => Promise<R2ObjectBodyLike | null>;
  put: (key: string, value: string | Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) => Promise<void>;
  delete?: (key: string) => Promise<void>;
}

export interface Env {
  DB: D1DatabaseLike;
  BUCKET?: R2BucketLike;
  HUB_MODE?: string;
  PUBLIC_HUB_ENABLED?: string;
  BLOB_STORAGE_MODE?: string;
  D1_TOTAL_BLOB_MAX_BYTES?: string;
  GLOBAL_MAX_UPLOADS_PER_HOUR?: string;
  MAX_UPLOADS_PER_HOUR?: string;
  MIN_GITHUB_ACCOUNT_AGE_DAYS?: string;
  QUARANTINE_DISTINCT_REPORTERS?: string;
  MIN_REPORTER_AGE_HOURS?: string;
  MAX_QUARANTINED_GLOBAL?: string;
  SUBJECT_HMAC_SECRET?: string;
  IP_HASH_SECRET?: string;
  ADMIN_API_TOKEN?: string;
  ALLOWED_ORIGIN: string;
  PUBLIC_APP_URL: string;
  ALLOW_LOCAL_DEV_ORIGIN?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_HOSTNAMES?: string;
  TURNSTILE_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  // Retained optional legacy vars for backward-compatible test fixtures:
  TRUST_AUTO_PROMOTE?: string;
  TRUST_APPROVAL_THRESHOLD?: string;
  MAX_PENDING_PER_USER?: string;
  MAX_PENDING_GLOBAL?: string;
}

export type BlobStorageMode = 'auto' | 'd1' | 'r2';

export const D1_BLOB_MAX_BYTES = PUBLIC_MAX_SCORE_BYTES; // 256 KiB public canonical score cap
const DEFAULT_D1_TOTAL_BLOB_MAX_BYTES = 400_000_000;
const DEFAULT_GLOBAL_MAX_UPLOADS_PER_HOUR = 60;
const DEFAULT_MAX_UPLOADS_PER_HOUR = 15;
const DEFAULT_MIN_GITHUB_ACCOUNT_AGE_DAYS = 14;
const DEFAULT_QUARANTINE_DISTINCT_REPORTERS = 4;
const DEFAULT_MIN_REPORTER_AGE_HOURS = 72;
const DEFAULT_MAX_QUARANTINED_GLOBAL = 200;

const TURNSTILE_ACTION = 'publish_module';
const MAX_LIST_READS_PER_HOUR = 360;
const MAX_MODULE_READS_PER_HOUR = 480;
const MAX_AUTH_STARTS_PER_HOUR = 30;
const MAX_AUTH_CALLBACKS_PER_HOUR = 60;
const MAX_STARS_PER_HOUR = 120;
const MAX_REPORTS_PER_HOUR_SUB = 5;
const MAX_REPORTS_PER_DAY_SUB = 15;
const MAX_REPORTS_PER_HOUR_IP = 8;
const MAX_PER_AUTHOR_PAGE = 2;
const MAX_ADMIN_AUTH_FAILS_PER_HOUR = 12;

const OAUTH_STATE_TTL_SEC = 600;
const SESSION_TTL_SEC = 14 * 24 * 60 * 60;
const RATE_LIMIT_RETENTION_SEC = 172_800; // 48h so 24h rolling quota windows survive housekeeping

const ALLOWED_PUBLIC_TAG_SET: ReadonlySet<string> = new Set<string>(ALLOWED_PUBLIC_TAGS);

const LOCAL_DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];
const PSL_MULTI_LABELS = new Set(['workers.dev', 'pages.dev', 'co.uk', 'org.uk', 'com.au', 'co.jp']);
const SESSION_COOKIE_HTTPS = '__Host-rmt_hub_session';
const SESSION_COOKIE_LOCAL = 'rmt_hub_session';
const OAUTH_STATE_COOKIE_HTTPS = '__Host-rmt_hub_oauth_state';
const OAUTH_STATE_COOKIE_LOCAL = 'rmt_hub_oauth_state';

const OPAQUE_SLUG_ALPHABET = '0123456789bcdfghjkmnpqrstvwxz'; // 29 vowel-free chars

const MUSICAL_ADJECTIVES: readonly string[] = [
  'amber', 'crystal', 'velvet', 'silver', 'golden', 'lunar', 'harmonic', 'pure',
  'resonant', 'lucid', 'gentle', 'cobalt', 'radiant', 'serene', 'bright', 'mellow',
  'warm', 'clear', 'vivid', 'quiet', 'deep', 'lyric', 'aerial', 'airy',
  'woven', 'opaline', 'indigo', 'coral', 'emerald', 'ivory', 'copper', 'bronze',
  'azure', 'violet', 'ochre', 'jade', 'pearl', 'satin', 'modal', 'tonal',
  'choral', 'chamber', 'rustic', 'noble', 'nimble', 'fluid', 'steady', 'even',
  'tempered', 'just', 'prime', 'septimal', 'undecimal', 'tridecimal', 'acoustic', 'spectral',
  'stellar', 'solar', 'vernal', 'autumnal', 'boreal', 'calm', 'crisp', 'silken',
] as const;

const MUSICAL_NOUNS: readonly string[] = [
  'comma', 'cadence', 'fifth', 'canon', 'octave', 'ratio', 'chord', 'lattice',
  'overtone', 'prelude', 'drone', 'motet', 'fugue', 'etude', 'sonata', 'nocturne',
  'chorale', 'aria', 'ostinato', 'arpeggio', 'triad', 'tetrad', 'dyad', 'unison',
  'fourth', 'sixth', 'seventh', 'ninth', 'eleventh', 'twelfth', 'timbre', 'partial',
  'undertone', 'cent', 'schisma', 'temperament', 'monochord', 'clavichord', 'organum', 'cantus',
  'descant', 'counterpoint', 'ricercar', 'toccata', 'fantasia', 'passacaglia', 'chaconne', 'sarabande',
  'gavotte', 'minuet', 'rondo', 'scherzo', 'ballade', 'caprice', 'invention', 'partita',
  'suite', 'measure', 'pulse', 'meter', 'tempo', 'phrase', 'voicing', 'consonance',
] as const;

export function resolveHubMode(env: Pick<Env, 'HUB_MODE' | 'PUBLIC_HUB_ENABLED'>): HubMode {
  if (env.HUB_MODE === undefined || env.HUB_MODE.trim() === '') {
    return env.PUBLIC_HUB_ENABLED === 'true' ? 'public' : 'off';
  }
  const normalized = env.HUB_MODE.trim();
  if (normalized === 'public' || normalized === 'read_only' || normalized === 'off') {
    return normalized;
  }
  return 'off';
}

function resolveBlobStorageConfig(
  env: Pick<Env, 'BLOB_STORAGE_MODE' | 'BUCKET'>,
): { valid: boolean; mode: BlobStorageMode; backend: 'r2' | 'd1' } {
  const raw = (env.BLOB_STORAGE_MODE ?? '').trim();
  const mode: BlobStorageMode | null =
    raw === '' || raw === 'auto' ? 'auto' : raw === 'd1' ? 'd1' : raw === 'r2' ? 'r2' : null;
  if (mode === null) {
    return { valid: false, mode: 'auto', backend: env.BUCKET ? 'r2' : 'd1' };
  }
  if (mode === 'r2') {
    return { valid: Boolean(env.BUCKET), mode: 'r2', backend: 'r2' };
  }
  if (mode === 'd1') {
    return { valid: true, mode: 'd1', backend: 'd1' };
  }
  return { valid: true, mode: 'auto', backend: env.BUCKET ? 'r2' : 'd1' };
}

export function isTurnstileMisconfigured(
  env: Pick<Env, 'TURNSTILE_SECRET' | 'TURNSTILE_SITE_KEY' | 'HUB_MODE' | 'PUBLIC_HUB_ENABLED'>,
): boolean {
  const hasSecret = Boolean(env.TURNSTILE_SECRET && env.TURNSTILE_SECRET.trim());
  const hasSiteKey = Boolean(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SITE_KEY.trim());
  if (hasSecret !== hasSiteKey) return true;
  if (resolveHubMode(env) === 'public') return !hasSecret || !hasSiteKey;
  return false;
}

interface PublicReadiness {
  allReady: boolean;
  turnstileReady: boolean;
  subjectHmacReady: boolean;
  ipHashReady: boolean;
  storageReady: boolean;
  storageBackend: 'r2' | 'd1';
}

function evaluatePublicReadiness(env: Env): PublicReadiness {
  const hasSecret = Boolean(env.TURNSTILE_SECRET && env.TURNSTILE_SECRET.trim());
  const hasSiteKey = Boolean(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SITE_KEY.trim());
  const turnstileReady = hasSecret && hasSiteKey;
  const subjectHmacReady = Boolean(env.SUBJECT_HMAC_SECRET && env.SUBJECT_HMAC_SECRET.trim().length >= 32);
  const ipHashReady = Boolean(env.IP_HASH_SECRET && env.IP_HASH_SECRET.trim().length >= 16);
  const storageCfg = resolveBlobStorageConfig(env);
  const storageReady = storageCfg.valid;
  return {
    allReady: turnstileReady && subjectHmacReady && ipHashReady && storageReady,
    turnstileReady,
    subjectHmacReady,
    ipHashReady,
    storageReady,
    storageBackend: storageCfg.backend,
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : fallback;
}

function parseNonNegInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

function parseSqliteUtcMs(ts: string | null | undefined): number {
  if (!ts || typeof ts !== 'string') return NaN;
  const trimmed = ts.trim();
  if (!trimmed) return NaN;
  const iso = trimmed.includes('T')
    ? (trimmed.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(trimmed) ? trimmed : `${trimmed}Z`)
    : `${trimmed.replace(' ', 'T')}Z`;
  return Date.parse(iso);
}

export async function computeSubjectHmac(
  secret: string,
  provider: 'github' | 'google',
  subject: string,
): Promise<string> {
  const cleanSecret = secret.trim();
  if (cleanSecret.length < 32) {
    throw new Error('SUBJECT_HMAC_SECRET must be at least 32 characters.');
  }
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(cleanSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${provider}:${subject}`));
  const bytes = new Uint8Array(sig);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function deriveMusicalPseudonym(subjectHmacHex: string, attempt = 0): string {
  const cleaned = subjectHmacHex.trim().toLowerCase().replace(/[^0-9a-f]/g, '');
  const padded = (cleaned + 'a5f09c3e7b1d4826e0c9b3a7').slice(0, 24);
  const w0 = parseInt(padded.slice(0, 8), 16) >>> 0;
  const w1 = parseInt(padded.slice(8, 16), 16) >>> 0;
  const w2 = parseInt(padded.slice(16, 24), 16) >>> 0;
  const step = Math.max(0, Math.trunc(attempt));
  const adj = MUSICAL_ADJECTIVES[(w0 + step * 17) & 63];
  const noun = MUSICAL_NOUNS[(w1 + step * 29) & 63];
  const num = 1000 + ((w2 + step * 7919) % 9000);
  return `${adj}-${noun}-${num}`;
}

export function makeOpaqueSlug(): string {
  const chars: string[] = [];
  const limit = OPAQUE_SLUG_ALPHABET.length * 8; // 232 -> unbiased mod 29
  const buf = new Uint8Array(32);
  while (chars.length < 16) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && chars.length < 16; i++) {
      if (buf[i] < limit) {
        chars.push(OPAQUE_SLUG_ALPHABET[buf[i] % OPAQUE_SLUG_ALPHABET.length]);
      }
    }
  }
  return `m-${chars.join('')}`;
}

async function execBatch(db: D1DatabaseLike, statements: D1Prepared[]): Promise<void> {
  if (statements.length === 0) return;
  if (typeof db.batch === 'function') {
    await db.batch(statements);
    return;
  }
  for (const stmt of statements) await stmt.run();
}

function isLocalDevHttp(env: Pick<Env, 'ALLOW_LOCAL_DEV_ORIGIN'>, req: Request): boolean {
  const reqUrl = new URL(req.url);
  return (
    reqUrl.protocol === 'http:' &&
    (reqUrl.hostname === 'localhost' || reqUrl.hostname === '127.0.0.1') &&
    env.ALLOW_LOCAL_DEV_ORIGIN === 'true'
  );
}

function getSessionCookieName(env: Pick<Env, 'ALLOW_LOCAL_DEV_ORIGIN'>, req: Request): string {
  return isLocalDevHttp(env, req) ? SESSION_COOKIE_LOCAL : SESSION_COOKIE_HTTPS;
}

function getOAuthStateCookieName(env: Pick<Env, 'ALLOW_LOCAL_DEV_ORIGIN'>, req: Request): string {
  return isLocalDevHttp(env, req) ? OAUTH_STATE_COOKIE_LOCAL : OAUTH_STATE_COOKIE_HTTPS;
}

function buildOAuthStateCookie(
  env: Pick<Env, 'ALLOW_LOCAL_DEV_ORIGIN'>,
  req: Request,
  value: string,
  maxAgeSec: number,
): string {
  const name = getOAuthStateCookieName(env, req);
  if (isLocalDevHttp(env, req)) {
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
  }
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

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
  const cookieName = getSessionCookieName(env, req);
  if (isLocalDevHttp(env, req)) {
    return `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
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
  return `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${maxAgeSec}`;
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
  env: Pick<Env, 'TURNSTILE_SECRET' | 'TURNSTILE_SITE_KEY' | 'TURNSTILE_HOSTNAMES' | 'ALLOWED_ORIGIN' | 'ALLOW_LOCAL_DEV_ORIGIN'>,
  token: string | undefined,
  ip: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  // Fail-closed: Turnstile verification NEVER returns true when TURNSTILE_SECRET is missing or empty.
  const secret = env.TURNSTILE_SECRET?.trim() ?? '';
  if (!secret) return false;
  if (env.TURNSTILE_SITE_KEY !== undefined && !env.TURNSTILE_SITE_KEY.trim()) return false;
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return false;
  const expectedHostnames = getExpectedTurnstileHostnames(env);
  if (expectedHostnames.size === 0) return false;
  const form = new URLSearchParams({ secret, response: token });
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
): Promise<{ ok: true } | { ok: false; status: number; code: string; error: string }> {
  if (byteLength > PUBLIC_MAX_SCORE_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      error: `Canonical score exceeds ${PUBLIC_MAX_SCORE_BYTES} bytes.`,
    };
  }
  const storageCfg = resolveBlobStorageConfig(env);
  if (!storageCfg.valid) {
    return {
      ok: false,
      status: 503,
      code: 'STORAGE_MISCONFIGURED',
      error: 'Hub blob storage backend is misconfigured.',
    };
  }
  if (storageCfg.backend === 'r2') {
    if (!env.BUCKET) {
      return {
        ok: false,
        status: 503,
        code: 'STORAGE_MISCONFIGURED',
        error: 'R2 storage mode requires a bound BUCKET.',
      };
    }
    if (!(await env.BUCKET.head(r2Key))) {
      await env.BUCKET.put(r2Key, canonicalJson, {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
      });
    }
    return { ok: true };
  }

  const existing = await env.DB.prepare('SELECT 1 AS ok FROM module_blobs WHERE sha256 = ?')
    .bind(sha256).first<{ ok: number }>();
  if (existing) return { ok: true };

  const maxTotalBytes = parsePositiveInt(env.D1_TOTAL_BLOB_MAX_BYTES, DEFAULT_D1_TOTAL_BLOB_MAX_BYTES);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO module_blobs (sha256, canonical_json, byte_len)
     SELECT ?, ?, ?
     WHERE (SELECT COALESCE(SUM(byte_len), 0) FROM module_blobs) + ? <= ?`,
  ).bind(sha256, canonicalJson, byteLength, byteLength, maxTotalBytes).run();

  const verified = await env.DB.prepare('SELECT 1 AS ok FROM module_blobs WHERE sha256 = ?')
    .bind(sha256).first<{ ok: number }>();
  if (!verified) {
    return {
      ok: false,
      status: 503,
      code: 'STORAGE_CAP_REACHED',
      error: 'Hub storage capacity limit reached; uploads temporarily paused.',
    };
  }
  return { ok: true };
}

async function gcOrphanedBlobs(env: Env, shas: Iterable<string>): Promise<void> {
  const unique = new Set<string>();
  for (const s of shas) {
    if (s) unique.add(s);
  }
  for (const sha of unique) {
    await env.DB.prepare(
      `DELETE FROM module_blobs
       WHERE sha256 = ?
         AND NOT EXISTS (
           SELECT 1 FROM module_versions mv
           JOIN modules m ON m.id = mv.module_id
           WHERE mv.sha256 = module_blobs.sha256 AND m.status != 'removed'
         )
         AND NOT EXISTS (
           SELECT 1 FROM modules m2
           WHERE m2.latest_sha256 = module_blobs.sha256 AND m2.status != 'removed'
         )`,
    ).bind(sha).run();
    if (env.BUCKET?.delete) {
      const stillUsed = await env.DB.prepare(
        `SELECT 1 FROM modules m
         WHERE m.status != 'removed'
           AND (
             m.latest_sha256 = ?
             OR EXISTS (SELECT 1 FROM module_versions mv WHERE mv.module_id = m.id AND mv.sha256 = ?)
           )
         LIMIT 1`,
      ).bind(sha, sha).first();
      if (!stillUsed) {
        await env.BUCKET.delete(`modules/sha256/${sha}.json`).catch(() => {});
      }
    }
  }
}

async function readCanonicalBlob(env: Env, r2Key: string, sha256: string): Promise<string | null> {
  const storageCfg = resolveBlobStorageConfig(env);
  if (storageCfg.backend === 'r2' && env.BUCKET) {
    const obj = await env.BUCKET.get(r2Key);
    if (obj) return obj.text();
    if (storageCfg.mode === 'r2') return null;
  }
  if (storageCfg.mode !== 'r2') {
    const row = await env.DB.prepare('SELECT canonical_json FROM module_blobs WHERE sha256 = ?')
      .bind(sha256).first<{ canonical_json: string }>();
    if (row) return row.canonical_json;
  }
  if (env.BUCKET && storageCfg.backend !== 'r2') {
    const obj = await env.BUCKET.get(r2Key);
    if (obj) return obj.text();
  }
  return null;
}

async function extractPitchContourFromBlob(
  env: Env,
  sha256: string,
): Promise<string | null> {
  if (!sha256) return null;
  const raw = await readCanonicalBlob(env, `modules/sha256/${sha256}.json`, sha256);
  if (!raw) return null;
  const v = validateAndCanonicalizeScore(raw, { mode: 'public' });
  if (!v.ok || !v.pitchContourCanonical) return null;
  return v.pitchContourCanonical;
}

function baseHeaders(env: Env, reqOrigin: string | null): Headers {
  const h = new Headers({
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
    'Vary': 'Origin',
  });
  const allowed = getAllowedOrigins(env);
  if (reqOrigin && allowed.includes(reqOrigin)) {
    h.set('Access-Control-Allow-Origin', reqOrigin);
    h.set('Access-Control-Allow-Credentials', 'true');
    h.set('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token');
    h.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
    h.set('Access-Control-Expose-Headers', 'Retry-After');
    h.set('Access-Control-Max-Age', '86400');
  }
  return h;
}

function jsonResp(
  env: Env,
  req: Request,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  const h = baseHeaders(env, req.headers.get('Origin'));
  h.set('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) h.set(k, v);
  }
  return new Response(JSON.stringify(body), { status, headers: h });
}

function randomTokenHex(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Canonicalize an IP address for rate limiting and distinct-reporter anti-brigading:
 *   - IPv4 -> exact canonical dotted quad `a.b.c.d`
 *   - IPv4-mapped IPv6 (`::ffff:a.b.c.d`) -> mapped canonical IPv4 `a.b.c.d`
 *   - IPv6 -> canonical `/64` prefix (`v6/64:hhhh:hhhh:hhhh:hhhh`) so rotating host
 *     addresses inside one residential/cloud `/64` allocation cannot multiply rate
 *     limits or simulate 4 independent reporters for auto-quarantine.
 */
export function canonicalizeIpScope(ip: string | null | undefined): string {
  let raw = (ip || '').trim().toLowerCase();
  if (!raw || raw === 'unknown') return 'unknown';
  if (raw.startsWith('[') && raw.endsWith(']')) raw = raw.slice(1, -1);
  const pct = raw.indexOf('%');
  if (pct >= 0) raw = raw.slice(0, pct);
  if (!raw) return 'unknown';

  const parseIpv4Octets = (s: string): [number, number, number, number] | null => {
    const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const o0 = Number(m[1]), o1 = Number(m[2]), o2 = Number(m[3]), o3 = Number(m[4]);
    if (o0 > 255 || o1 > 255 || o2 > 255 || o3 > 255) return null;
    return [o0, o1, o2, o3];
  };

  const v4 = parseIpv4Octets(raw);
  if (v4) return `${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`;

  if (!raw.includes(':')) return raw;

  let v6Work = raw;
  const embeddedV4 = v6Work.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (embeddedV4) {
    const oct = parseIpv4Octets(embeddedV4[2]);
    if (!oct) return raw;
    const g6 = ((oct[0] << 8) | oct[1]).toString(16);
    const g7 = ((oct[2] << 8) | oct[3]).toString(16);
    v6Work = `${embeddedV4[1]}${g6}:${g7}`;
  }

  const dblParts = v6Work.split('::');
  if (dblParts.length > 2) return raw;
  const left = dblParts[0] ? dblParts[0].split(':') : [];
  const right = dblParts.length === 2 && dblParts[1] ? dblParts[1].split(':') : [];
  if (dblParts.length === 1 && left.length !== 8) return raw;
  if (dblParts.length === 2 && left.length + right.length > 7) return raw;
  const zeroFill = dblParts.length === 2 ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array.from({ length: zeroFill }, () => '0'), ...right];
  if (groups.length !== 8) return raw;

  const norm: string[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return raw;
    norm.push(g.padStart(4, '0'));
  }

  // Collapse IPv4-mapped IPv6 (`::ffff:x.y.z.w`) onto the same canonical IPv4 key.
  if (
    norm[0] === '0000' && norm[1] === '0000' && norm[2] === '0000'
    && norm[3] === '0000' && norm[4] === '0000' && norm[5] === 'ffff'
  ) {
    const hi = parseInt(norm[6], 16);
    const lo = parseInt(norm[7], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }

  return `v6/64:${norm[0]}:${norm[1]}:${norm[2]}:${norm[3]}`;
}

export async function hashIp(
  env: Pick<Env, 'IP_HASH_SECRET' | 'SUBJECT_HMAC_SECRET'>,
  ip: string | null | undefined,
): Promise<string> {
  const canonical = canonicalizeIpScope(ip);
  const ipSecret = env.IP_HASH_SECRET?.trim() || '';
  const subSecret = env.SUBJECT_HMAC_SECRET?.trim() || '';
  const secret = ipSecret.length >= 16
    ? ipSecret
    : (subSecret.length >= 16 ? `rmt-ip-derived:${subSecret}` : 'rmt-ip-test-only-fallback');
  return (await sha256Hex(`${secret}:${canonical}`)).slice(0, 32);
}

export function constantTimeEqual(a: string, b: string): boolean {
  const FIXED_MAX = 512;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length > FIXED_MAX || bb.length > FIXED_MAX) return false;
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < FIXED_MAX; i++) {
    const ai = i < ab.length ? ab[i] : 0;
    const bi = i < bb.length ? bb[i] : 0;
    diff |= ai ^ bi;
  }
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

function parseJsonObject(text: string, maxBytes = MAX_UPLOAD_BYTES + 16_384): Record<string, unknown> | null {
  const res = parseSafeJson(text, maxBytes, 20);
  if (!res.ok) return null;
  const parsed = res.value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function clampIntQuery(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function filterAllowedTagsCsv(rawCsv: unknown): PublicHubTag[] {
  if (typeof rawCsv !== 'string' || !rawCsv) return [];
  const out: PublicHubTag[] = [];
  const seen = new Set<string>();
  for (const part of rawCsv.split(',')) {
    const norm = part.trim().toLowerCase();
    if (norm && ALLOWED_PUBLIC_TAG_SET.has(norm) && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm as PublicHubTag);
    }
  }
  return out;
}

function parseStatsJsonSafe(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const val: unknown = JSON.parse(raw);
    return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function purgeExpiredRows(env: Env): Promise<void> {
  const cutoffSec = Math.floor(Date.now() / 1000) - RATE_LIMIT_RETENTION_SEC;
  try {
    await env.DB.prepare("DELETE FROM oauth_states WHERE expires_at <= datetime('now')").run();
    await env.DB.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')").run();
    await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(cutoffSec).run();
  } catch {
    // Non-fatal housekeeping failure; primary request proceeds.
  }
}

export async function runScheduledGc(env: Env): Promise<void> {
  await purgeExpiredRows(env);
  // Scrub hashed reporter IPs across all reports after 30 days (matches public/privacy.html)
  await env.DB.prepare(
    `UPDATE reports
     SET reporter_ip_hash = ''
     WHERE reporter_ip_hash != ''
       AND created_at <= datetime('now', '-30 days')`,
  ).run();

  // Hard-delete modules marked `removed` older than 30 days and GC orphaned blobs
  const oldRemovedVersions = await env.DB.prepare(
    `SELECT DISTINCT mv.sha256
     FROM module_versions mv
     JOIN modules m ON m.id = mv.module_id
     WHERE m.status = 'removed'
       AND m.updated_at <= datetime('now', '-30 days')`,
  ).all<{ sha256: string }>();
  const oldRemovedLatest = await env.DB.prepare(
    `SELECT DISTINCT latest_sha256 AS sha256
     FROM modules
     WHERE status = 'removed'
       AND updated_at <= datetime('now', '-30 days')`,
  ).all<{ sha256: string }>();

  await env.DB.prepare(
    `DELETE FROM modules
     WHERE status = 'removed'
       AND updated_at <= datetime('now', '-30 days')`,
  ).run();

  const shas = [
    ...oldRemovedVersions.results.map((r) => r.sha256),
    ...oldRemovedLatest.results.map((r) => r.sha256),
  ];
  await gcOrphanedBlobs(env, shas);

  // Age out and delete 30-day community auto-quarantine withdrawal strike/contour rows so idle or erased tombstones retain no pitch contours past 30 days
  const agedStrikeRows = await env.DB.prepare(
    `DELETE FROM audit_log
     WHERE target_type = 'tombstone'
       AND action = 'community_withdraw_strike'
       AND created_at < datetime('now', '-30 days')
     RETURNING target_id`,
  ).all<{ target_id: string }>();
  if (agedStrikeRows.results.length > 0) {
    const decBySubject = new Map<string, number>();
    for (const r of agedStrikeRows.results) {
      if (r.target_id) decBySubject.set(r.target_id, (decBySubject.get(r.target_id) ?? 0) + 1);
    }
    for (const [sub, dec] of decBySubject) {
      await env.DB.prepare(
        'UPDATE account_tombstones SET quarantine_strikes = MAX(0, quarantine_strikes - ?) WHERE subject_hmac = ?',
      ).bind(dec, sub).run();
    }
  }
  await env.DB.prepare(
    `DELETE FROM audit_log
     WHERE target_type = 'tombstone'
       AND action IN ('community_withdraw_strike_aged', 'admin_withdraw_strike')
       AND created_at < datetime('now', '-30 days')`,
  ).run();

  // Sweep unreferenced D1 module_blobs rows older than 15 minutes (grace window protects in-flight uploads)
  await env.DB.prepare(
    `DELETE FROM module_blobs
     WHERE created_at < datetime('now', '-15 minutes')
       AND NOT EXISTS (
         SELECT 1 FROM module_versions mv
         JOIN modules m ON m.id = mv.module_id
         WHERE mv.sha256 = module_blobs.sha256 AND m.status != 'removed'
       )
       AND NOT EXISTS (
         SELECT 1 FROM modules m2
         WHERE m2.latest_sha256 = module_blobs.sha256 AND m2.status != 'removed'
       )`,
  ).run();
}

interface AuthedUser {
  id: string;
  handle: string;
  displayName: string;
  role: 'user' | 'trusted' | 'moderator' | 'admin';
  csrfToken: string;
  createdAt: string;
  subjectHmac: string | null;
}

interface TombstoneRow {
  subject_hmac: string;
  pseudonym: string;
  first_seen_at: string;
  deleted_at: string | null;
  delete_count: number;
  suspended: number;
  suspend_reason: string;
  quarantine_strikes: number;
  cooldown_until: string | null;
}

async function getAuthedUser(env: Env, req: Request): Promise<AuthedUser | null> {
  const raw = readCookie(req, getSessionCookieName(env, req));
  if (!raw || raw.length < 32) return null;
  const hash = await sha256Hex(raw);
  const row = await env.DB.prepare(
    `SELECT u.id, u.handle, u.display_name, u.role, u.suspended, u.created_at, u.subject_hmac, s.csrf_token
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > datetime('now')`,
  ).bind(hash).first<{
    id: string;
    handle: string;
    display_name: string;
    role: AuthedUser['role'];
    suspended: number;
    created_at?: string;
    subject_hmac?: string | null;
    csrf_token: string;
  }>();
  if (!row || row.suspended) return null;
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.handle,
    role: row.role,
    csrfToken: row.csrf_token,
    createdAt: row.created_at || new Date().toISOString(),
    subjectHmac: row.subject_hmac ?? null,
  };
}

function verifyCsrf(req: Request, user: AuthedUser): boolean {
  const header = req.headers.get('X-CSRF-Token') || '';
  return header.length >= 16 && constantTimeEqual(header, user.csrfToken);
}

interface RateLimitCheck {
  allowed: boolean;
  count: number;
  retryAfterSec: number;
}

const MAX_ISOLATE_BLOCKED_BUCKETS = 4096;
const isolateBlockedByDb = new WeakMap<D1DatabaseLike, Map<string, number>>();

function getIsolateBlockedBuckets(db: D1DatabaseLike): Map<string, number> {
  let map = isolateBlockedByDb.get(db);
  if (!map) {
    map = new Map<string, number>();
    isolateBlockedByDb.set(db, map);
  }
  return map;
}

function cacheBlockedRateBucket(db: D1DatabaseLike, key: string, nowSec: number, blockedUntilSec: number): void {
  if (blockedUntilSec <= nowSec) return;
  const map = getIsolateBlockedBuckets(db);
  if (map.size >= MAX_ISOLATE_BLOCKED_BUCKETS && !map.has(key)) {
    for (const [k, exp] of map) {
      if (exp <= nowSec) map.delete(k);
    }
    if (map.size >= MAX_ISOLATE_BLOCKED_BUCKETS) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  map.set(key, blockedUntilSec);
}

async function checkRateLimitWindow(
  env: Env,
  key: string,
  maxCount: number,
  windowSec: number,
): Promise<RateLimitCheck> {
  const nowSec = Math.floor(Date.now() / 1000);
  const blockedMap = getIsolateBlockedBuckets(env.DB);
  const cachedUntil = blockedMap.get(key);
  if (cachedUntil !== undefined) {
    if (cachedUntil > nowSec) {
      return {
        allowed: false,
        count: maxCount + 1,
        retryAfterSec: Math.max(1, cachedUntil - nowSec),
      };
    }
    blockedMap.delete(key);
  }

  // Conditional DO UPDATE ... WHERE prevents D1 write amplification once count reaches maxCount.
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket_key, count, window_start)
     VALUES (?, 1, ?)
     ON CONFLICT(bucket_key) DO UPDATE SET
       count = CASE WHEN ? - rate_limits.window_start >= ? THEN 1 ELSE rate_limits.count + 1 END,
       window_start = CASE WHEN ? - rate_limits.window_start >= ? THEN ? ELSE rate_limits.window_start END
     WHERE (? - rate_limits.window_start >= ?) OR rate_limits.count < ?
     RETURNING count, window_start`,
  ).bind(key, nowSec, nowSec, windowSec, nowSec, windowSec, nowSec, nowSec, windowSec, maxCount)
    .first<{ count: number; window_start?: number }>();

  if (!row || typeof row.count !== 'number') {
    const existing = await env.DB.prepare(
      'SELECT window_start FROM rate_limits WHERE bucket_key = ?',
    ).bind(key).first<{ window_start?: number }>();
    const winStart = typeof existing?.window_start === 'number' ? existing.window_start : nowSec;
    const blockedUntilSec = winStart + windowSec;
    const retryAfterSec = Math.max(1, blockedUntilSec - nowSec);
    cacheBlockedRateBucket(env.DB, key, nowSec, blockedUntilSec);
    return { allowed: false, count: maxCount + 1, retryAfterSec };
  }

  const winStart = typeof row.window_start === 'number' ? row.window_start : nowSec;
  const retryAfterSec = Math.max(1, windowSec - Math.max(0, nowSec - winStart));
  if (row.count > maxCount) {
    cacheBlockedRateBucket(env.DB, key, nowSec, winStart + windowSec);
  }
  return {
    allowed: row.count <= maxCount,
    count: row.count,
    retryAfterSec,
  };
}

async function peekRateLimitWindow(
  env: Env,
  key: string,
  windowSec: number,
): Promise<{ used: number; retryAfterSec: number }> {
  const nowSec = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    'SELECT count, window_start FROM rate_limits WHERE bucket_key = ?',
  ).bind(key).first<{ count: number; window_start: number }>();
  if (!row || typeof row.count !== 'number' || typeof row.window_start !== 'number') {
    return { used: 0, retryAfterSec: 0 };
  }
  const elapsed = nowSec - row.window_start;
  if (elapsed >= windowSec) {
    return { used: 0, retryAfterSec: 0 };
  }
  return {
    used: Math.max(0, row.count),
    retryAfterSec: Math.max(1, windowSec - Math.max(0, elapsed)),
  };
}

interface UserQuotaState {
  tier: 'new' | 'established' | 'veteran';
  dailyLimit: number;
  dailyRemaining: number;
  activeCount: number;
  publishedCount: number;
  quarantinedCount: number;
  maxActive: number;
  subjectKey: string;
  tombstone: TombstoneRow | null;
  cooldownActive: boolean;
  cooldownRetryAfterSec: number;
}

async function resolveEffectiveTombstoneStrikes(
  env: Env,
  tombstone: TombstoneRow | null,
): Promise<number> {
  if (!tombstone) return 0;
  const rawStrikes = Math.max(0, Number(tombstone.quarantine_strikes ?? 0));
  if (rawStrikes === 0 || !tombstone.subject_hmac) return rawStrikes;

  const aged = await env.DB.prepare(
    `DELETE FROM audit_log
     WHERE target_type = 'tombstone'
       AND target_id = ?
       AND action = 'community_withdraw_strike'
       AND created_at < datetime('now', '-30 days')
     RETURNING id`,
  ).bind(tombstone.subject_hmac).all<{ id: string }>();

  await env.DB.prepare(
    `DELETE FROM audit_log
     WHERE target_type = 'tombstone'
       AND target_id = ?
       AND action IN ('community_withdraw_strike_aged', 'admin_withdraw_strike')
       AND created_at < datetime('now', '-30 days')`,
  ).bind(tombstone.subject_hmac).run();

  const agedCount = aged.results.length;
  if (agedCount > 0) {
    await env.DB.prepare(
      'UPDATE account_tombstones SET quarantine_strikes = MAX(0, quarantine_strikes - ?) WHERE subject_hmac = ?',
    ).bind(agedCount, tombstone.subject_hmac).run();
    const next = Math.max(0, rawStrikes - agedCount);
    tombstone.quarantine_strikes = next;
    return next;
  }
  return rawStrikes;
}

async function computeUserQuotaState(env: Env, user: AuthedUser): Promise<UserQuotaState> {
  const subjectKey = user.subjectHmac || user.id;
  const tombstone = user.subjectHmac
    ? await env.DB.prepare('SELECT * FROM account_tombstones WHERE subject_hmac = ?')
        .bind(user.subjectHmac).first<TombstoneRow>()
    : null;

  const counts = await env.DB.prepare(
    `SELECT COUNT(*) AS active_cnt,
            COALESCE(SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END), 0) AS pub_cnt,
            COALESCE(SUM(CASE WHEN status = 'quarantined' THEN 1 ELSE 0 END), 0) AS quar_cnt,
            COALESCE(SUM(CASE WHEN status = 'quarantined' AND COALESCE(quarantine_reason, '') = 'auto_report_threshold' AND (quarantined_at IS NULL OR quarantined_at >= datetime('now', '-30 days')) THEN 1 ELSE 0 END), 0) AS recent_auto_quar_cnt,
            COALESCE(SUM(CASE WHEN status = 'quarantined' AND COALESCE(quarantine_reason, '') != 'auto_report_threshold' THEN 1 ELSE 0 END), 0) AS admin_quar_cnt
     FROM modules
     WHERE author_id = ? AND status IN ('published', 'quarantined')`,
  ).bind(user.id).first<{
    active_cnt: number;
    pub_cnt: number;
    quar_cnt: number;
    recent_auto_quar_cnt?: number;
    admin_quar_cnt?: number;
  }>();

  const activeCount = Number(counts?.active_cnt ?? 0);
  const publishedCount = Number(counts?.pub_cnt ?? 0);
  const quarantinedCount = Number(counts?.quar_cnt ?? 0);
  const recentAutoQuarCount = Number(counts?.recent_auto_quar_cnt ?? 0);
  const adminQuarCount = Number(counts?.admin_quar_cnt ?? 0);
  const strikes = await resolveEffectiveTombstoneStrikes(env, tombstone);
  let effectiveStartMs: number;
  if (tombstone) {
    const firstMs = parseSqliteUtcMs(tombstone.first_seen_at);
    const delMs = parseSqliteUtcMs(tombstone.deleted_at);
    if (Number(tombstone.delete_count ?? 0) > 0 && Number.isFinite(delMs)) {
      effectiveStartMs = Number.isFinite(firstMs) ? Math.max(firstMs, delMs) : delMs;
    } else {
      effectiveStartMs = Number.isFinite(firstMs) ? firstMs : Date.now();
    }
  } else {
    const createdMs = parseSqliteUtcMs(user.createdAt);
    effectiveStartMs = Number.isFinite(createdMs) ? createdMs : Date.now();
  }

  const ageDays = Math.max(0, (Date.now() - effectiveStartMs) / 86_400_000);
  const isPrivileged = user.role === 'trusted' || user.role === 'moderator' || user.role === 'admin';
  // 1 or 2 unverified community auto-quarantines (or withdrawals) must NEVER demote any established
  // or veteran author, and unreviewed auto-quarantines older than 30 days age out automatically.
  // 3+ recent community quarantines/withdrawals or any explicit admin quarantine/strike (+3) drops to 'new'.
  const cleanRecord = adminQuarCount === 0 && (strikes + recentAutoQuarCount) < 3;
  const autoQuarTotal = Math.max(0, quarantinedCount - adminQuarCount);
  const veteranModuleCount = publishedCount >= 2 ? publishedCount + Math.min(2, autoQuarTotal) : publishedCount;

  let tier: 'new' | 'established' | 'veteran';
  if (isPrivileged) {
    tier = cleanRecord ? 'veteran' : 'new';
  } else if (!cleanRecord || ageDays < 7) {
    tier = 'new';
  } else if (ageDays >= 30 && veteranModuleCount >= 3) {
    tier = 'veteran';
  } else {
    tier = 'established';
  }

  const dailyLimit = tier === 'veteran' ? 15 : tier === 'established' ? 6 : 2;
  const maxActive = tier === 'veteran' ? 150 : tier === 'established' ? 40 : 10;

  const dailyUsage = await peekRateLimitWindow(env, `upload24h:sub:${subjectKey}`, 86_400);
  const dailyRemaining = Math.max(0, dailyLimit - dailyUsage.used);

  const cooldownMs = parseSqliteUtcMs(tombstone?.cooldown_until);
  const nowMs = Date.now();
  const cooldownActive = Number.isFinite(cooldownMs) && cooldownMs > nowMs;
  const cooldownRetryAfterSec = cooldownActive ? Math.max(1, Math.ceil((cooldownMs - nowMs) / 1000)) : 0;

  return {
    tier,
    dailyLimit,
    dailyRemaining,
    activeCount,
    publishedCount,
    quarantinedCount,
    maxActive,
    subjectKey,
    tombstone,
    cooldownActive,
    cooldownRetryAfterSec,
  };
}

// ---- Base64url Cursor Encoding / Decoding & Per-Author Diversity ----

export interface ModulesFeedCursor {
  v: 1;
  s: 'newest' | 'popular';
  r?: number;
  ts: string;
  st: number;
  id: string;
}

export function encodeModulesCursor(cursor: ModulesFeedCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeModulesCursor(
  raw: string,
  expectedSort: 'newest' | 'popular',
): ModulesFeedCursor | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const bin = atob(b64 + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed = parseSafeJson(text, 512, 4);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      return null;
    }
    const obj = parsed.value as Record<string, unknown>;
    if (obj.v !== 1) return null;
    if (obj.s !== expectedSort) return null;
    if (typeof obj.ts !== 'string' || obj.ts.length === 0 || obj.ts.length > 40) return null;
    if (typeof obj.st !== 'number' || !Number.isInteger(obj.st) || obj.st < 0 || obj.st > 1_000_000_000) return null;
    if (typeof obj.id !== 'string' || obj.id.length === 0 || obj.id.length > 64) return null;
    let round = 0;
    if (obj.r !== undefined) {
      if (typeof obj.r !== 'number' || !Number.isInteger(obj.r) || obj.r < 0 || obj.r > 1_000_000) return null;
      round = obj.r;
    }
    return {
      v: 1,
      s: expectedSort,
      r: round,
      ts: obj.ts,
      st: obj.st,
      id: obj.id,
    };
  } catch {
    return null;
  }
}

/**
 * Reorder a page of items (with at most 2 per author) so no two adjacent entries
 * share `author_id` whenever another author is present, while preserving natural
 * rank order whenever possible.
 */
function declusterPageByAuthor<T extends Record<string, unknown>>(items: readonly T[]): T[] {
  if (items.length <= 2) return [...items];
  const pool = [...items];
  const remCounts = new Map<string, number>();
  for (const row of pool) {
    const a = String(row.author_id ?? '');
    remCounts.set(a, (remCounts.get(a) ?? 0) + 1);
  }
  if (remCounts.size <= 1) return pool;

  const out: T[] = [];
  let prevAuthor = '';
  while (pool.length > 0) {
    const remTotal = pool.length;
    let forcedAuthor: string | null = null;
    for (const [author, cnt] of remCounts) {
      if (author !== prevAuthor && cnt * 2 > remTotal) {
        forcedAuthor = author;
        break;
      }
    }
    let pickIdx = -1;
    if (forcedAuthor !== null) {
      pickIdx = pool.findIndex((r) => String(r.author_id ?? '') === forcedAuthor);
    }
    if (pickIdx < 0) {
      pickIdx = pool.findIndex((r) => String(r.author_id ?? '') !== prevAuthor);
    }
    if (pickIdx < 0) pickIdx = 0;

    const [chosen] = pool.splice(pickIdx, 1);
    const chosenAuthor = String(chosen.author_id ?? '');
    remCounts.set(chosenAuthor, Math.max(0, (remCounts.get(chosenAuthor) ?? 1) - 1));
    prevAuthor = chosenAuthor;
    out.push(chosen);
  }
  return out;
}

// ---- Bearer Admin Authentication ----

function authenticateAdminRequest(
  env: Env,
  request: Request,
): { ok: true } | { ok: false; status: number; code: string; error: string } {
  const expected = (env.ADMIN_API_TOKEN ?? '').trim();
  if (expected.length < 32) {
    return {
      ok: false,
      status: 503,
      code: 'ADMIN_NOT_CONFIGURED',
      error: 'ADMIN_API_TOKEN is not configured on this Worker.',
    };
  }
  const authHeader = request.headers.get('Authorization') ?? '';
  const match = authHeader.match(/^Bearer\s+(\S+)$/);
  if (!match) {
    return {
      ok: false,
      status: 401,
      code: 'ADMIN_UNAUTHORIZED',
      error: 'Bearer authorization token required.',
    };
  }
  if (!constantTimeEqual(match[1], expected)) {
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_FORBIDDEN',
      error: 'Invalid admin API token.',
    };
  }
  return { ok: true };
}

async function handleAdminRoutes(request: Request, env: Env, path: string, url: URL): Promise<Response> {
  const auth = authenticateAdminRequest(env, request);
  if (!auth.ok) {
    if (auth.status === 401 || auth.status === 403) {
      const ipHash = await hashIp(env, request.headers.get('CF-Connecting-IP'));
      const failRl = await checkRateLimitWindow(env, `admin_fail:ip:${ipHash}`, MAX_ADMIN_AUTH_FAILS_PER_HOUR, 3600);
      if (!failRl.allowed) {
        return jsonResp(
          env,
          request,
          429,
          { error: 'Too many failed admin authentication attempts.', code: 'RATE_LIMITED', retryAfterSec: failRl.retryAfterSec },
          { 'Retry-After': String(failRl.retryAfterSec), 'Cache-Control': 'no-store' },
        );
      }
    }
    return jsonResp(
      env,
      request,
      auth.status,
      { error: auth.error, code: auth.code },
      { 'Cache-Control': 'no-store' },
    );
  }
  const noStore = { 'Cache-Control': 'no-store' };

  // 1. GET /api/v1/admin/stats
  if (request.method === 'GET' && path === '/api/v1/admin/stats') {
    const modRows = await env.DB.prepare(
      'SELECT status, COUNT(*) AS cnt FROM modules GROUP BY status',
    ).all<{ status: string; cnt: number }>();
    const modCounts: Record<string, number> = {
      published: 0,
      quarantined: 0,
      pending_review: 0,
      unlisted: 0,
      removed: 0,
      total: 0,
    };
    for (const r of modRows.results) {
      const c = Number(r.cnt ?? 0);
      modCounts[r.status] = c;
      modCounts.total += c;
    }

    const userRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM users').first<{ cnt: number }>();
    const tombRow = await env.DB.prepare(
      'SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN suspended = 1 THEN 1 ELSE 0 END), 0) AS suspended FROM account_tombstones',
    ).first<{ total: number; suspended: number }>();
    const repRow = await env.DB.prepare(
      `SELECT COALESCE(SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), 0) AS open_cnt,
              COALESCE(SUM(CASE WHEN status = 'open' AND reporter_weight >= 1 THEN 1 ELSE 0 END), 0) AS weighted_open_cnt,
              COALESCE(SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END), 0) AS resolved_cnt,
              COALESCE(SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END), 0) AS dismissed_cnt
       FROM reports`,
    ).first<{ open_cnt: number; weighted_open_cnt: number; resolved_cnt: number; dismissed_cnt: number }>();
    const blockRow = await env.DB.prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN hash_kind = 'sha256' THEN 1 ELSE 0 END), 0) AS exact_cnt,
              COALESCE(SUM(CASE WHEN hash_kind = 'structure_sha256' THEN 1 ELSE 0 END), 0) AS struct_cnt
       FROM blocked_hashes`,
    ).first<{ total: number; exact_cnt: number; struct_cnt: number }>();
    const blobRow = await env.DB.prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_len), 0) AS bytes FROM module_blobs',
    ).first<{ cnt: number; bytes: number }>();
    const globalHour = await peekRateLimitWindow(env, 'global:publish:hour', 3600);
    const storageCfg = resolveBlobStorageConfig(env);

    return jsonResp(
      env,
      request,
      200,
      {
        ok: true,
        hubMode: resolveHubMode(env),
        storage: storageCfg.backend,
        storageMode: storageCfg.mode,
        modules: modCounts,
        users: {
          activeUsers: Number(userRow?.cnt ?? 0),
          tombstones: Number(tombRow?.total ?? 0),
          suspendedTombstones: Number(tombRow?.suspended ?? 0),
        },
        reports: {
          open: Number(repRow?.open_cnt ?? 0),
          weightedOpen: Number(repRow?.weighted_open_cnt ?? 0),
          resolved: Number(repRow?.resolved_cnt ?? 0),
          dismissed: Number(repRow?.dismissed_cnt ?? 0),
        },
        blockedHashes: {
          total: Number(blockRow?.total ?? 0),
          sha256: Number(blockRow?.exact_cnt ?? 0),
          structureSha256: Number(blockRow?.struct_cnt ?? 0),
        },
        uploadsThisHour: {
          used: globalHour.used,
          limit: parsePositiveInt(env.GLOBAL_MAX_UPLOADS_PER_HOUR, DEFAULT_GLOBAL_MAX_UPLOADS_PER_HOUR),
        },
        d1Blobs: {
          count: Number(blobRow?.cnt ?? 0),
          totalBytes: Number(blobRow?.bytes ?? 0),
          maxBytes: parsePositiveInt(env.D1_TOTAL_BLOB_MAX_BYTES, DEFAULT_D1_TOTAL_BLOB_MAX_BYTES),
        },
      },
      noStore,
    );
  }

  // 2. GET /api/v1/admin/quarantine
  if (request.method === 'GET' && path === '/api/v1/admin/quarantine') {
    const limit = clampIntQuery(url.searchParams.get('limit'), 50, 1, 100);
    const rows = await env.DB.prepare(
      `SELECT m.id, m.slug, m.kind, m.title, m.status, m.latest_sha256, m.structure_sha256,
              m.note_count, m.tuning, m.quarantined_at, m.quarantine_reason, m.created_at, m.updated_at,
              u.id AS author_id, u.handle AS author_handle,
              (SELECT COUNT(*) FROM reports r WHERE r.module_id = m.id AND r.status = 'open') AS open_reports,
              (SELECT COUNT(DISTINCT r.reporter_subject_hmac) FROM reports r WHERE r.module_id = m.id AND r.status = 'open' AND r.reporter_weight >= 1) AS weighted_distinct_reporters,
              (SELECT GROUP_CONCAT(DISTINCT r.reason) FROM reports r WHERE r.module_id = m.id AND r.status = 'open') AS reasons_csv
       FROM modules m
       LEFT JOIN users u ON u.id = m.author_id
       WHERE m.status = 'quarantined'
          OR EXISTS (SELECT 1 FROM reports r WHERE r.module_id = m.id AND r.status = 'open')
       ORDER BY CASE WHEN m.status = 'quarantined' THEN 0 ELSE 1 END,
                COALESCE(m.quarantined_at, m.updated_at) DESC
       LIMIT ?`,
    ).bind(limit).all<Record<string, unknown>>();

    const items = rows.results.map((r) => ({
      id: r.id,
      slug: r.slug,
      kind: r.kind,
      title: r.title,
      status: r.status,
      sha256: r.latest_sha256,
      structureSha256: r.structure_sha256,
      noteCount: r.note_count,
      tuning: r.tuning,
      authorId: r.author_id,
      authorHandle: r.author_handle,
      quarantinedAt: r.quarantined_at,
      quarantineReason: r.quarantine_reason,
      openReports: Number(r.open_reports ?? 0),
      weightedDistinctReporters: Number(r.weighted_distinct_reporters ?? 0),
      reasons: typeof r.reasons_csv === 'string' && r.reasons_csv ? r.reasons_csv.split(',').filter(Boolean) : [],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
    return jsonResp(env, request, 200, { ok: true, items }, noStore);
  }

  // 2b. POST /api/v1/admin/modules/:slug/quarantine (manual operator quarantine)
  const quarMatch = path.match(/^\/api\/v1\/admin\/modules\/([a-z0-9-]{2,64})\/quarantine$/);
  if (request.method === 'POST' && quarMatch) {
    let reason = 'admin_manual';
    if (request.body) {
      const body = await readBoundedUtf8(request.body, 4_096);
      if (!body.ok) return jsonResp(env, request, 413, { error: body.error }, noStore);
      if (body.text.trim()) {
        const data = parseJsonObject(body.text, 4_096);
        if (!data) return jsonResp(env, request, 400, { error: 'Malformed JSON body.' }, noStore);
        const r = sanitizePlainText(data.reason, 200);
        if (r) reason = r;
      }
    }
    const mod = await env.DB.prepare('SELECT id, slug, status FROM modules WHERE slug = ?')
      .bind(quarMatch[1]).first<{ id: string; slug: string; status: string }>();
    if (!mod) return jsonResp(env, request, 404, { error: 'Module not found.' }, noStore);
    if (mod.status === 'removed') {
      return jsonResp(env, request, 409, { error: 'Cannot quarantine a removed module.' }, noStore);
    }
    await execBatch(env.DB, [
      env.DB.prepare(
        `UPDATE modules
         SET status = 'quarantined',
             quarantined_at = datetime('now'),
             quarantine_reason = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).bind(reason, mod.id),
      env.DB.prepare(
        'INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json) VALUES (?, NULL, ?, ?, ?, ?)',
      ).bind(crypto.randomUUID(), 'admin_quarantine_module', 'module', mod.id, JSON.stringify({ slug: mod.slug, reason })),
    ]);
    logEvent('admin_quarantine_module', { moduleId: mod.id, slug: mod.slug, reason });
    return jsonResp(env, request, 200, { ok: true, moduleId: mod.id, slug: mod.slug, status: 'quarantined' }, noStore);
  }

  // 3. POST /api/v1/admin/modules/:slug/restore
  const restoreMatch = path.match(/^\/api\/v1\/admin\/modules\/([a-z0-9-]{2,64})\/restore$/);
  if (request.method === 'POST' && restoreMatch) {
    const mod = await env.DB.prepare(
      'SELECT id, slug, status, latest_sha256, structure_sha256 FROM modules WHERE slug = ?',
    ).bind(restoreMatch[1]).first<{
      id: string;
      slug: string;
      status: string;
      latest_sha256: string;
      structure_sha256: string;
    }>();
    if (!mod) return jsonResp(env, request, 404, { error: 'Module not found.' }, noStore);
    if (mod.status === 'removed') {
      return jsonResp(env, request, 409, { error: 'Cannot restore a permanently removed module.' }, noStore);
    }
    const blocked = await env.DB.prepare(
      `SELECT sha256 FROM blocked_hashes
       WHERE sha256 = ?
          OR (? != '' AND sha256 = ?)
          OR sha256 IN (SELECT sha256 FROM module_versions WHERE module_id = ?)
       LIMIT 1`,
    ).bind(mod.latest_sha256, mod.structure_sha256, mod.structure_sha256, mod.id).first<{ sha256: string }>();
    if (blocked) {
      return jsonResp(
        env,
        request,
        409,
        { error: 'Cannot restore module because its content or structural hash is blocked.', code: 'BLOCKED_HASH' },
        noStore,
      );
    }

    await execBatch(env.DB, [
      env.DB.prepare(
        `UPDATE modules
         SET status = 'published',
             quarantined_at = NULL,
             quarantine_reason = NULL,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).bind(mod.id),
      env.DB.prepare(
        "UPDATE reports SET status = 'dismissed' WHERE module_id = ? AND status = 'open'",
      ).bind(mod.id),
      env.DB.prepare(
        'INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json) VALUES (?, NULL, ?, ?, ?, ?)',
      ).bind(crypto.randomUUID(), 'admin_restore_module', 'module', mod.id, JSON.stringify({ slug: mod.slug })),
    ]);
    logEvent('admin_restore_module', { moduleId: mod.id, slug: mod.slug });
    return jsonResp(env, request, 200, { ok: true, moduleId: mod.id, slug: mod.slug, status: 'published' }, noStore);
  }

  // 4. POST /api/v1/admin/modules/:slug/takedown
  const takedownMatch = path.match(/^\/api\/v1\/admin\/modules\/([a-z0-9-]{2,64})\/takedown$/);
  if (request.method === 'POST' && takedownMatch) {
    let data: Record<string, unknown> = {};
    if (request.body) {
      const body = await readBoundedUtf8(request.body, 4_096);
      if (!body.ok) return jsonResp(env, request, 413, { error: body.error }, noStore);
      if (body.text.trim()) {
        const parsed = parseJsonObject(body.text, 4_096);
        if (!parsed) return jsonResp(env, request, 400, { error: 'Malformed JSON body.' }, noStore);
        data = parsed;
      }
    }
    const blockHashes = data.blockHashes !== false;
    const strikeAuthor = data.strikeAuthor === true;
    const reason = sanitizePlainText(data.reason, 200) || 'admin_takedown';

    const mod = await env.DB.prepare(
      `SELECT m.id, m.slug, m.author_id, m.latest_sha256, m.structure_sha256,
              u.subject_hmac AS author_subject_hmac
       FROM modules m
       LEFT JOIN users u ON u.id = m.author_id
       WHERE m.slug = ?`,
    ).bind(takedownMatch[1]).first<{
      id: string;
      slug: string;
      author_id: string;
      latest_sha256: string;
      structure_sha256: string;
      author_subject_hmac: string | null;
    }>();
    if (!mod) return jsonResp(env, request, 404, { error: 'Module not found.' }, noStore);

    const affectedMods = blockHashes
      ? await env.DB.prepare(
          `SELECT id, latest_sha256 FROM modules
           WHERE id = ?
              OR latest_sha256 = ?
              OR (? != '' AND structure_sha256 = ?)`,
        ).bind(mod.id, mod.latest_sha256, mod.structure_sha256, mod.structure_sha256)
          .all<{ id: string; latest_sha256: string }>()
      : { results: [{ id: mod.id, latest_sha256: mod.latest_sha256 }] };

    const affectedIds = affectedMods.results.map((r) => r.id);
    const shasToGc = new Set<string>(affectedMods.results.map((r) => r.latest_sha256));
    for (const mid of affectedIds) {
      const vers = await env.DB.prepare('SELECT DISTINCT sha256 FROM module_versions WHERE module_id = ?')
        .bind(mid).all<{ sha256: string }>();
      for (const v of vers.results) shasToGc.add(v.sha256);
    }

    const stmts: D1Prepared[] = [];
    if (blockHashes) {
      stmts.push(
        env.DB.prepare(
          "INSERT OR IGNORE INTO blocked_hashes (sha256, hash_kind, reason, blocked_by) VALUES (?, 'sha256', ?, NULL)",
        ).bind(mod.latest_sha256, reason),
      );
      if (mod.structure_sha256) {
        stmts.push(
          env.DB.prepare(
            "INSERT OR IGNORE INTO blocked_hashes (sha256, hash_kind, reason, blocked_by) VALUES (?, 'structure_sha256', ?, NULL)",
          ).bind(mod.structure_sha256, reason),
        );
      }
      stmts.push(
        env.DB.prepare(
          `UPDATE modules
           SET status = 'removed', updated_at = datetime('now')
           WHERE id = ?
              OR latest_sha256 = ?
              OR (? != '' AND structure_sha256 = ?)`,
        ).bind(mod.id, mod.latest_sha256, mod.structure_sha256, mod.structure_sha256),
      );
      for (const mid of affectedIds) {
        stmts.push(
          env.DB.prepare("UPDATE reports SET status = 'resolved' WHERE module_id = ? AND status = 'open'").bind(mid),
        );
      }
    } else {
      stmts.push(
        env.DB.prepare("UPDATE modules SET status = 'removed', updated_at = datetime('now') WHERE id = ?").bind(mod.id),
      );
      stmts.push(
        env.DB.prepare("UPDATE reports SET status = 'resolved' WHERE module_id = ? AND status = 'open'").bind(mod.id),
      );
    }

    let authorSubject = mod.author_subject_hmac;
    if (!authorSubject) {
      const consent = await env.DB.prepare('SELECT subject_hmac FROM publish_consents WHERE module_id = ? LIMIT 1')
        .bind(mod.id).first<{ subject_hmac: string }>();
      authorSubject = consent?.subject_hmac ?? null;
    }
    if (strikeAuthor && authorSubject) {
      stmts.push(
        env.DB.prepare(
          'UPDATE account_tombstones SET quarantine_strikes = quarantine_strikes + 3 WHERE subject_hmac = ?',
        ).bind(authorSubject),
      );
    }

    stmts.push(
      env.DB.prepare(
        'INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json) VALUES (?, NULL, ?, ?, ?, ?)',
      ).bind(
        crypto.randomUUID(),
        'admin_takedown_module',
        'module',
        mod.id,
        JSON.stringify({ slug: mod.slug, blockHashes, strikeAuthor, reason, removedCount: affectedIds.length }),
      ),
    );

    await execBatch(env.DB, stmts);
    await gcOrphanedBlobs(env, shasToGc);
    logEvent('admin_takedown_module', { moduleId: mod.id, slug: mod.slug, blockHashes, strikeAuthor });
    return jsonResp(
      env,
      request,
      200,
      {
        ok: true,
        moduleId: mod.id,
        slug: mod.slug,
        status: 'removed',
        removedCount: affectedIds.length,
        blockedHashes: blockHashes,
        struckAuthor: Boolean(strikeAuthor && authorSubject),
      },
      noStore,
    );
  }

  // 5. POST /api/v1/admin/users/:target/suspend
  const suspendMatch = path.match(/^\/api\/v1\/admin\/users\/([^/]{2,128})\/suspend$/);
  if (request.method === 'POST' && suspendMatch) {
    let target = '';
    try {
      target = decodeURIComponent(suspendMatch[1]).trim();
    } catch {
      return jsonResp(env, request, 400, { error: 'Invalid user target.' }, noStore);
    }
    if (!target || target.length > 96) {
      return jsonResp(env, request, 400, { error: 'Invalid user target.' }, noStore);
    }

    let data: Record<string, unknown> = {};
    if (request.body) {
      const body = await readBoundedUtf8(request.body, 4_096);
      if (!body.ok) return jsonResp(env, request, 413, { error: body.error }, noStore);
      if (body.text.trim()) {
        const parsed = parseJsonObject(body.text, 4_096);
        if (!parsed) return jsonResp(env, request, 400, { error: 'Malformed JSON body.' }, noStore);
        data = parsed;
      }
    }
    const blockHashes = data.blockHashes === true;
    const reason = sanitizePlainText(data.reason, 200) || 'admin_suspend';

    let userRow = await env.DB.prepare(
      'SELECT id, handle, subject_hmac FROM users WHERE id = ? OR handle = ? OR subject_hmac = ? LIMIT 1',
    ).bind(target, target, target).first<{ id: string; handle: string; subject_hmac: string | null }>();

    let tombRow = await env.DB.prepare(
      'SELECT subject_hmac, pseudonym FROM account_tombstones WHERE pseudonym = ? OR subject_hmac = ? LIMIT 1',
    ).bind(target, userRow?.subject_hmac ?? target).first<{ subject_hmac: string; pseudonym: string }>();

    if (!tombRow && userRow?.subject_hmac) {
      tombRow = await env.DB.prepare(
        'SELECT subject_hmac, pseudonym FROM account_tombstones WHERE subject_hmac = ?',
      ).bind(userRow.subject_hmac).first<{ subject_hmac: string; pseudonym: string }>();
    }
    if (!userRow && tombRow) {
      userRow = await env.DB.prepare(
        'SELECT id, handle, subject_hmac FROM users WHERE subject_hmac = ? OR handle = ? LIMIT 1',
      ).bind(tombRow.subject_hmac, tombRow.pseudonym).first<{ id: string; handle: string; subject_hmac: string | null }>();
    }

    if (!userRow && !tombRow) {
      return jsonResp(env, request, 404, { error: 'User or pseudonym not found.' }, noStore);
    }

    const subjectHmac = tombRow?.subject_hmac ?? userRow?.subject_hmac ?? null;
    const pseudonym = tombRow?.pseudonym ?? userRow?.handle ?? target;

    const authorMods = userRow
      ? await env.DB.prepare(
          'SELECT id, latest_sha256, structure_sha256 FROM modules WHERE author_id = ?',
        ).bind(userRow.id).all<{ id: string; latest_sha256: string; structure_sha256: string }>()
      : { results: [] as Array<{ id: string; latest_sha256: string; structure_sha256: string }> };

    const shasToGc = new Set<string>();
    for (const m of authorMods.results) {
      shasToGc.add(m.latest_sha256);
      const vers = await env.DB.prepare('SELECT DISTINCT sha256 FROM module_versions WHERE module_id = ?')
        .bind(m.id).all<{ sha256: string }>();
      for (const v of vers.results) shasToGc.add(v.sha256);
    }

    const stmts: D1Prepared[] = [];
    if (userRow) {
      stmts.push(env.DB.prepare('UPDATE users SET suspended = 1 WHERE id = ?').bind(userRow.id));
      stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userRow.id));
      stmts.push(
        env.DB.prepare("UPDATE modules SET status = 'removed', updated_at = datetime('now') WHERE author_id = ?")
          .bind(userRow.id),
      );
      for (const m of authorMods.results) {
        stmts.push(
          env.DB.prepare("UPDATE reports SET status = 'resolved' WHERE module_id = ? AND status = 'open'").bind(m.id),
        );
      }
    }

    if (subjectHmac) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO account_tombstones (subject_hmac, pseudonym, suspended, suspend_reason)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(subject_hmac) DO UPDATE SET
             suspended = 1,
             suspend_reason = excluded.suspend_reason`,
        ).bind(subjectHmac, pseudonym, reason),
      );
    }

    if (blockHashes) {
      for (const m of authorMods.results) {
        if (m.latest_sha256) {
          stmts.push(
            env.DB.prepare(
              "INSERT OR IGNORE INTO blocked_hashes (sha256, hash_kind, reason, blocked_by) VALUES (?, 'sha256', ?, NULL)",
            ).bind(m.latest_sha256, reason),
          );
          stmts.push(
            env.DB.prepare("UPDATE modules SET status = 'removed', updated_at = datetime('now') WHERE latest_sha256 = ?")
              .bind(m.latest_sha256),
          );
        }
        if (m.structure_sha256) {
          stmts.push(
            env.DB.prepare(
              "INSERT OR IGNORE INTO blocked_hashes (sha256, hash_kind, reason, blocked_by) VALUES (?, 'structure_sha256', ?, NULL)",
            ).bind(m.structure_sha256, reason),
          );
          stmts.push(
            env.DB.prepare("UPDATE modules SET status = 'removed', updated_at = datetime('now') WHERE structure_sha256 = ?")
              .bind(m.structure_sha256),
          );
        }
      }
    }

    stmts.push(
      env.DB.prepare(
        'INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json) VALUES (?, NULL, ?, ?, ?, ?)',
      ).bind(
        crypto.randomUUID(),
        'admin_suspend_user',
        'user',
        userRow?.id ?? pseudonym,
        JSON.stringify({ pseudonym, blockHashes, reason, removedModules: authorMods.results.length }),
      ),
    );

    await execBatch(env.DB, stmts);
    await gcOrphanedBlobs(env, shasToGc);
    logEvent('admin_suspend_user', { userId: userRow?.id ?? null, pseudonym, blockHashes });
    return jsonResp(
      env,
      request,
      200,
      {
        ok: true,
        userId: userRow?.id ?? null,
        pseudonym,
        suspended: true,
        removedModules: authorMods.results.length,
        blockedHashes: blockHashes,
      },
      noStore,
    );
  }

  return jsonResp(env, request, 404, { error: 'Admin endpoint not found.' }, noStore);
}

function logEvent(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

export async function handleRequest(
  request: Request,
  env: Env,
  opts?: { fetchImpl?: typeof fetch },
): Promise<Response> {
  const httpFetch = opts?.fetchImpl ?? globalThis.fetch;
  const url = new URL(request.url);
  const path = url.pathname;
  const hubMode = resolveHubMode(env);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: baseHeaders(env, request.headers.get('Origin')) });
  }

  // ---- Admin API works across ALL operational modes (off / read_only / public) ----
  if (path.startsWith('/api/v1/admin/')) {
    return handleAdminRoutes(request, env, path, url);
  }

  // ---- Health endpoint ----
  if ((request.method === 'GET' || request.method === 'HEAD') && path === '/api/v1/health') {
    const h = baseHeaders(env, request.headers.get('Origin'));
    h.set('Content-Type', 'application/json; charset=utf-8');
    h.set('Cache-Control', 'no-store');

    if (hubMode === 'off') {
      const body = request.method === 'HEAD' ? null : JSON.stringify({
        ok: true,
        hubEnabled: false,
        hubMode: 'off',
        readOnly: false,
        publishingEnabled: false,
        service: 'rmt-compose-hub',
      });
      return new Response(body, { status: 200, headers: h });
    }

    if (hubMode === 'read_only') {
      const storageCfg = resolveBlobStorageConfig(env);
      const ok = storageCfg.valid;
      const body = request.method === 'HEAD' ? null : JSON.stringify({
        ok,
        hubEnabled: true,
        hubMode: 'read_only',
        readOnly: true,
        publishingEnabled: false,
        service: 'rmt-compose-hub',
        storage: storageCfg.backend,
        maxBlobBytes: PUBLIC_MAX_SCORE_BYTES,
        providers: { github: false, google: false },
        turnstileSiteKey: null,
      });
      return new Response(body, { status: ok ? 200 : 503, headers: h });
    }

    const readiness = evaluatePublicReadiness(env);
    const body = request.method === 'HEAD' ? null : JSON.stringify({
      ok: readiness.allReady,
      hubEnabled: true,
      hubMode: 'public',
      readOnly: false,
      publishingEnabled: readiness.allReady,
      turnstileMisconfigured: !readiness.turnstileReady,
      subjectHmacConfigured: readiness.subjectHmacReady,
      ipHashConfigured: readiness.ipHashReady,
      storageConfigured: readiness.storageReady,
      service: 'rmt-compose-hub',
      storage: readiness.storageBackend,
      maxBlobBytes: PUBLIC_MAX_SCORE_BYTES,
      providers: {
        github: readiness.allReady && Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
        google: readiness.allReady && Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
      },
      turnstileSiteKey: readiness.allReady && env.TURNSTILE_SITE_KEY ? env.TURNSTILE_SITE_KEY.trim() : null,
    });
    return new Response(body, { status: readiness.allReady ? 200 : 503, headers: h });
  }

  // ---- Mode: 'off' blocks all other /api/v1/* routes ----
  if (hubMode === 'off' && path.startsWith('/api/v1/')) {
    return jsonResp(
      env,
      request,
      503,
      { error: 'Community Hub is currently offline.', code: 'HUB_OFF', hubMode: 'off' },
      { 'Cache-Control': 'no-store' },
    );
  }

  const requirePublicWriteMode = (): Response | null => {
    if (hubMode === 'read_only') {
      return jsonResp(
        env,
        request,
        503,
        { error: 'Community Hub is currently in read-only mode.', code: 'HUB_READ_ONLY', hubMode: 'read_only' },
        { 'Cache-Control': 'no-store' },
      );
    }
    const readiness = evaluatePublicReadiness(env);
    if (!readiness.allReady) {
      return jsonResp(
        env,
        request,
        503,
        {
          error: 'Community Hub publishing/authentication is not fully configured.',
          code: 'HUB_MISCONFIGURED',
          hubMode: 'public',
        },
        { 'Cache-Control': 'no-store' },
      );
    }
    return null;
  };

  // ---- OAuth sign-in redirect flow (cookie-bound state, zero PII storage) ----
  const authStartMatch = path.match(/^\/api\/v1\/auth\/(?:login\/)?(github|google)$/);
  if (request.method === 'GET' && authStartMatch) {
    const blocked = requirePublicWriteMode();
    if (blocked) return blocked;

    const provider = authStartMatch[1] as 'github' | 'google';
    const clientId = provider === 'github' ? env.GITHUB_CLIENT_ID : env.GOOGLE_CLIENT_ID;
    const clientSecret = provider === 'github' ? env.GITHUB_CLIENT_SECRET : env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return jsonResp(env, request, 503, { error: `${provider} OAuth is not configured.` }, { 'Cache-Control': 'no-store' });
    }
    const ipHash = await hashIp(env, request.headers.get('CF-Connecting-IP'));
    const rl = await checkRateLimitWindow(env, `auth:ip:${ipHash}`, MAX_AUTH_STARTS_PER_HOUR, 3600);
    if (!rl.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Too many sign-in attempts. Try again later.', code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec },
        { 'Retry-After': String(rl.retryAfterSec), 'Cache-Control': 'no-store' },
      );
    }
    await purgeExpiredRows(env);
    const redirectTo = resolveValidatedRedirectOrigin(env, url.searchParams.get('redirect_to'));
    const state = randomTokenHex(24);
    const stateHash = await sha256Hex(state);
    await env.DB.prepare(
      "INSERT INTO oauth_states (state_hash, provider, expires_at, redirect_to) VALUES (?, ?, datetime('now', '+10 minutes'), ?)",
    ).bind(stateHash, provider, redirectTo).run();
    const callback = `${url.origin}/api/v1/auth/callback/${provider}`;
    const authUrl = provider === 'github'
      ? `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(callback)}&scope=read:user%20user:email&state=${state}`
      : `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(callback)}&response_type=code&scope=openid%20email&state=${state}`;
    const headers = baseHeaders(env, request.headers.get('Origin'));
    headers.set('Location', authUrl);
    headers.set('Set-Cookie', buildOAuthStateCookie(env, request, state, OAUTH_STATE_TTL_SEC));
    headers.set('Cache-Control', 'no-store');
    return new Response(null, { status: 302, headers });
  }

  const cbMatch = path.match(/^\/api\/v1\/auth\/callback\/(github|google)$/);
  if (request.method === 'GET' && cbMatch) {
    const clearStateCookie = buildOAuthStateCookie(env, request, '', 0);
    if (hubMode === 'read_only') {
      return jsonResp(
        env,
        request,
        503,
        { error: 'Community Hub is currently in read-only mode.', code: 'HUB_READ_ONLY', hubMode: 'read_only' },
        { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
      );
    }
    const readiness = evaluatePublicReadiness(env);
    if (!readiness.allReady) {
      return jsonResp(
        env,
        request,
        503,
        {
          error: 'Community Hub publishing/authentication is not fully configured.',
          code: 'HUB_MISCONFIGURED',
          hubMode: 'public',
        },
        { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
      );
    }

    const ipHash = await hashIp(env, request.headers.get('CF-Connecting-IP'));
    const cbRl = await checkRateLimitWindow(env, `authcb:ip:${ipHash}`, MAX_AUTH_CALLBACKS_PER_HOUR, 3600);
    if (!cbRl.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Too many OAuth callback attempts. Try again later.', code: 'RATE_LIMITED', retryAfterSec: cbRl.retryAfterSec },
        { 'Set-Cookie': clearStateCookie, 'Retry-After': String(cbRl.retryAfterSec), 'Cache-Control': 'no-store' },
      );
    }

    const provider = cbMatch[1] as 'github' | 'google';
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    if (!code || state.length < 24) {
      return jsonResp(env, request, 400, { error: 'Invalid OAuth callback parameters.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
    }
    const cookieState = readCookie(request, getOAuthStateCookieName(env, request)) || '';
    if (!cookieState || !constantTimeEqual(cookieState, state)) {
      return jsonResp(env, request, 400, { error: 'Missing or mismatched OAuth state cookie.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
    }
    const stateHash = await sha256Hex(state);
    const savedState = await env.DB.prepare(
      "DELETE FROM oauth_states WHERE state_hash = ? AND provider = ? AND expires_at > datetime('now') RETURNING redirect_to",
    ).bind(stateHash, provider).first<{ redirect_to: string | null }>();
    if (!savedState) {
      return jsonResp(env, request, 400, { error: 'Expired or invalid OAuth state.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
    }

    const clientId = provider === 'github' ? env.GITHUB_CLIENT_ID : env.GOOGLE_CLIENT_ID;
    const clientSecret = provider === 'github' ? env.GITHUB_CLIENT_SECRET : env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return jsonResp(env, request, 503, { error: 'OAuth secrets not configured.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
    }
    const callback = `${url.origin}/api/v1/auth/callback/${provider}`;

    let providerSubject = '';
    if (provider === 'github') {
      const tokResp = await httpFetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: callback }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!tokResp.ok) {
        return jsonResp(env, request, 401, { error: 'OAuth token exchange failed.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
      }
      const tok = (await tokResp.json()) as { access_token?: string };
      if (!tok.access_token) {
        return jsonResp(env, request, 401, { error: 'OAuth token exchange failed.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
      }

      const uResp = await httpFetch('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${tok.access_token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'rmt-compose-hub',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!uResp.ok) {
        return jsonResp(env, request, 401, { error: 'Could not read GitHub profile.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
      }
      const gh = (await uResp.json()) as { id?: number | string; type?: string; created_at?: string };
      if (gh.id === undefined || gh.id === null || String(gh.id).trim() === '') {
        return jsonResp(env, request, 401, { error: 'Could not read GitHub profile.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
      }
      if (gh.type !== 'User') {
        return jsonResp(
          env,
          request,
          403,
          { error: 'Only individual GitHub user accounts are permitted.', code: 'INVALID_ACCOUNT_TYPE' },
          { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
        );
      }
      const minAgeDays = parseNonNegInt(env.MIN_GITHUB_ACCOUNT_AGE_DAYS, DEFAULT_MIN_GITHUB_ACCOUNT_AGE_DAYS);
      const createdMs = typeof gh.created_at === 'string' ? Date.parse(gh.created_at) : NaN;
      const ageMs = Date.now() - createdMs;
      if (!Number.isFinite(createdMs) || ageMs < minAgeDays * 86_400_000) {
        return jsonResp(
          env,
          request,
          403,
          { error: 'GitHub account does not meet the minimum account age requirement.', code: 'ACCOUNT_TOO_NEW' },
          { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
        );
      }

      const emailsResp = await httpFetch('https://api.github.com/user/emails', {
        headers: {
          Authorization: `Bearer ${tok.access_token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'rmt-compose-hub',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!emailsResp.ok) {
        return jsonResp(
          env,
          request,
          403,
          { error: 'A verified GitHub email address is required.', code: 'UNVERIFIED_EMAIL' },
          { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
        );
      }
      const emailsJson: unknown = await emailsResp.json();
      const hasVerifiedEmail =
        Array.isArray(emailsJson) &&
        emailsJson.some((entry) => Boolean(entry && typeof entry === 'object' && (entry as { verified?: unknown }).verified === true));
      if (!hasVerifiedEmail) {
        return jsonResp(
          env,
          request,
          403,
          { error: 'A verified GitHub email address is required.', code: 'UNVERIFIED_EMAIL' },
          { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
        );
      }
      providerSubject = String(gh.id);
    } else {
      const tokResp = await httpFetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: callback,
          grant_type: 'authorization_code',
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!tokResp.ok) {
        return jsonResp(env, request, 401, { error: 'OAuth token exchange failed.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
      }
      const tok = (await tokResp.json()) as { access_token?: string };
      if (!tok.access_token) {
        return jsonResp(env, request, 401, { error: 'OAuth token exchange failed.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
      }
      const uResp = await httpFetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${tok.access_token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!uResp.ok) {
        return jsonResp(env, request, 401, { error: 'Could not read Google profile.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
      }
      const gg = (await uResp.json()) as { sub?: string; email_verified?: unknown };
      if (!gg.sub || typeof gg.sub !== 'string' || !gg.sub.trim()) {
        return jsonResp(env, request, 401, { error: 'Could not read Google profile.' }, { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' });
      }
      if (gg.email_verified !== true) {
        return jsonResp(
          env,
          request,
          403,
          { error: 'A verified Google email address is required.', code: 'UNVERIFIED_EMAIL' },
          { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
        );
      }
      providerSubject = gg.sub.trim();
    }

    const subjectHmac = await computeSubjectHmac(env.SUBJECT_HMAC_SECRET!, provider, providerSubject);

    // Check permanent keyed-HMAC tombstone first (enforces bans & pseudonym stability across account deletions)
    let tombstone = await env.DB.prepare(
      'SELECT subject_hmac, pseudonym, suspended FROM account_tombstones WHERE subject_hmac = ?',
    ).bind(subjectHmac).first<{ subject_hmac: string; pseudonym: string; suspended: number }>();

    if (tombstone && tombstone.suspended === 1) {
      return jsonResp(
        env,
        request,
        403,
        { error: 'Account suspended.', code: 'ACCOUNT_SUSPENDED' },
        { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
      );
    }

    let pseudonym = tombstone?.pseudonym ?? '';
    if (!tombstone) {
      for (let attempt = 0; attempt < 16; attempt++) {
        const candidate = deriveMusicalPseudonym(subjectHmac, attempt);
        const handleTaken = await env.DB.prepare('SELECT 1 FROM users WHERE handle = ?')
          .bind(candidate).first();
        if (handleTaken) continue;
        try {
          await env.DB.prepare(
            'INSERT INTO account_tombstones (subject_hmac, pseudonym) VALUES (?, ?)',
          ).bind(subjectHmac, candidate).run();
          pseudonym = candidate;
          break;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (!/unique/i.test(msg)) throw e;
          const raced = await env.DB.prepare(
            'SELECT subject_hmac, pseudonym, suspended FROM account_tombstones WHERE subject_hmac = ?',
          ).bind(subjectHmac).first<{ subject_hmac: string; pseudonym: string; suspended: number }>();
          if (raced) {
            if (raced.suspended === 1) {
              return jsonResp(
                env,
                request,
                403,
                { error: 'Account suspended.', code: 'ACCOUNT_SUSPENDED' },
                { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
              );
            }
            pseudonym = raced.pseudonym;
            break;
          }
        }
      }
      if (!pseudonym) {
        return jsonResp(
          env,
          request,
          503,
          { error: 'Could not allocate a unique pseudonym. Please retry.' },
          { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
        );
      }
    }

    const existing = await env.DB.prepare(
      'SELECT id, handle, display_name, suspended, subject_hmac FROM users WHERE subject_hmac = ? OR (provider = ? AND provider_user_id IN (?, ?)) LIMIT 1',
    ).bind(subjectHmac, provider, subjectHmac, providerSubject).first<{
      id: string;
      handle: string;
      display_name: string;
      suspended: number;
      subject_hmac: string | null;
    }>();

    let userId: string;
    if (existing) {
      if (existing.suspended) {
        await env.DB.prepare(
          "UPDATE account_tombstones SET suspended = 1, suspend_reason = CASE WHEN suspend_reason = '' THEN 'legacy_suspended' ELSE suspend_reason END WHERE subject_hmac = ?",
        ).bind(subjectHmac).run();
        return jsonResp(
          env,
          request,
          403,
          { error: 'Account suspended.', code: 'ACCOUNT_SUSPENDED' },
          { 'Set-Cookie': clearStateCookie, 'Cache-Control': 'no-store' },
        );
      }
      userId = existing.id;
      if (
        existing.subject_hmac !== subjectHmac ||
        existing.handle !== pseudonym ||
        existing.display_name !== pseudonym
      ) {
        await env.DB.prepare(
          'UPDATE users SET subject_hmac = ?, provider_user_id = ?, handle = ?, display_name = ? WHERE id = ?',
        ).bind(subjectHmac, subjectHmac, pseudonym, pseudonym, userId).run();
      }
    } else {
      userId = crypto.randomUUID();
      await env.DB.prepare(
        'INSERT INTO users (id, provider, provider_user_id, handle, display_name, subject_hmac) VALUES (?, ?, ?, ?, ?, ?)',
      ).bind(userId, provider, subjectHmac, pseudonym, pseudonym, subjectHmac).run();
    }

    await purgeExpiredRows(env);
    const sessionRaw = randomTokenHex(32);
    const sessionHash = await sha256Hex(sessionRaw);
    const csrf = randomTokenHex(24);
    await env.DB.prepare(
      "INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at) VALUES (?, ?, ?, datetime('now', '+14 days'))",
    ).bind(sessionHash, userId, csrf).run();
    const returnOrigin = resolveValidatedRedirectOrigin(env, savedState.redirect_to);
    logEvent('user_signed_in', { userId, provider });
    const headers = baseHeaders(env, request.headers.get('Origin'));
    headers.set('Location', returnOrigin);
    headers.set('Cache-Control', 'no-store');
    headers.append('Set-Cookie', buildSessionCookie(env, request, sessionRaw, SESSION_TTL_SEC, returnOrigin));
    headers.append('Set-Cookie', clearStateCookie);
    return new Response(null, { status: 302, headers });
  }

  // ---- Current authenticated user & progressive quota snapshot ----
  if (request.method === 'GET' && path === '/api/v1/auth/me') {
    const user = await getAuthedUser(env, request);
    if (!user) {
      return jsonResp(env, request, 200, { user: null }, { 'Cache-Control': 'private, no-store' });
    }
    const quotaState = await computeUserQuotaState(env, user);
    if (quotaState.tombstone?.suspended === 1) {
      return jsonResp(env, request, 200, { user: null }, { 'Cache-Control': 'private, no-store' });
    }
    return jsonResp(
      env,
      request,
      200,
      {
        user: {
          id: user.id,
          handle: user.handle,
          pseudonym: user.handle,
          displayName: user.handle,
          role: user.role,
          csrfToken: user.csrfToken,
          createdAt: user.createdAt,
          quota: {
            dailyLimit: quotaState.dailyLimit,
            dailyRemaining: quotaState.dailyRemaining,
            activeCount: quotaState.activeCount,
            maxActive: quotaState.maxActive,
          },
        },
      },
      { 'Cache-Control': 'private, no-store' },
    );
  }

  // ---- Self-service account erasure (retains non-PII keyed-HMAC tombstone + 24h cooldown) ----
  if (request.method === 'DELETE' && path === '/api/v1/auth/me') {
    if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
    const user = await getAuthedUser(env, request);
    if (!user) return jsonResp(env, request, 401, { error: 'Sign in required.' });
    if (!verifyCsrf(request, user)) return jsonResp(env, request, 403, { error: 'Invalid CSRF token.' });

    const verShas = await env.DB.prepare(
      `SELECT DISTINCT mv.sha256 FROM module_versions mv
       JOIN modules m ON m.id = mv.module_id
       WHERE m.author_id = ?`,
    ).bind(user.id).all<{ sha256: string }>();
    const modShas = await env.DB.prepare(
      'SELECT DISTINCT latest_sha256 AS sha256 FROM modules WHERE author_id = ?',
    ).bind(user.id).all<{ sha256: string }>();
    const quarHashes = await env.DB.prepare(
      `SELECT status, quarantined_at, quarantine_reason, latest_sha256, structure_sha256 FROM modules
       WHERE author_id = ?
         AND (status = 'quarantined' OR (status = 'removed' AND quarantine_reason IS NOT NULL))`,
    ).bind(user.id).all<{
      status: string;
      quarantined_at: string | null;
      quarantine_reason: string | null;
      latest_sha256: string;
      structure_sha256: string;
    }>();
    const shas = [...verShas.results, ...modShas.results].map((r) => r.sha256);
    const eraseSubjectKey = user.subjectHmac || `uid:${user.id}`;
    let strikesOnErase = 0;
    const eraseStrikeEvents: Array<{ action: string; createdAt: string | null; pitchContour: string | null }> = [];
    const pitchDigestsOnErase: string[] = [];
    for (const qh of quarHashes.results) {
      let contour: string | null = null;
      if (qh.latest_sha256) {
        contour = await extractPitchContourFromBlob(env, qh.latest_sha256);
        if (contour) {
          pitchDigestsOnErase.push(await sha256Hex(`author_pitch:${eraseSubjectKey}:${contour}`));
        }
      }
      if (qh.status === 'quarantined') {
        const isCommunityQuar = !qh.quarantine_reason || qh.quarantine_reason === 'auto_report_threshold';
        const quarMs = parseSqliteUtcMs(qh.quarantined_at);
        const alreadyAged = isCommunityQuar && Number.isFinite(quarMs) && (Date.now() - quarMs) > 30 * 86_400_000;
        if (!alreadyAged) {
          strikesOnErase += isCommunityQuar ? 1 : 3;
          eraseStrikeEvents.push({
            action: isCommunityQuar ? 'community_withdraw_strike' : 'admin_withdraw_strike',
            createdAt: qh.quarantined_at ?? null,
            pitchContour: contour,
          });
        }
      }
    }

    const stmts: D1Prepared[] = [];
    // Prevent erasing an account with quarantined modules from wiping the quarantine hash record.
    for (const qh of quarHashes.results) {
      if (qh.latest_sha256) {
        stmts.push(
          env.DB.prepare("INSERT OR IGNORE INTO blocked_hashes (sha256, reason) VALUES (?, 'erased_while_quarantined')")
            .bind(qh.latest_sha256),
        );
      }
      if (qh.structure_sha256) {
        stmts.push(
          env.DB.prepare("INSERT OR IGNORE INTO blocked_hashes (sha256, reason) VALUES (?, 'erased_while_quarantined')")
            .bind(qh.structure_sha256),
        );
      }
    }
    for (const pd of pitchDigestsOnErase) {
      stmts.push(
        env.DB.prepare(
          "INSERT OR IGNORE INTO blocked_hashes (sha256, hash_kind, reason) VALUES (?, 'structure_sha256', 'erased_while_quarantined')",
        ).bind(pd),
      );
    }
    if (user.subjectHmac) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO account_tombstones (subject_hmac, pseudonym, deleted_at, delete_count, quarantine_strikes, cooldown_until)
           VALUES (?, ?, datetime('now'), 1, ?, datetime('now', '+24 hours'))
           ON CONFLICT(subject_hmac) DO UPDATE SET
             deleted_at = datetime('now'),
             delete_count = account_tombstones.delete_count + 1,
             quarantine_strikes = account_tombstones.quarantine_strikes + ?,
             cooldown_until = datetime('now', '+24 hours')`,
        ).bind(user.subjectHmac, user.handle, strikesOnErase, strikesOnErase),
      );
    }
    for (const ev of eraseStrikeEvents) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json, created_at)
           VALUES (?, NULL, ?, 'tombstone', ?, ?, COALESCE(?, datetime('now')))`,
        ).bind(
          crypto.randomUUID(),
          ev.action,
          eraseSubjectKey,
          ev.pitchContour ? JSON.stringify({ pitchContour: ev.pitchContour }) : '{}',
          ev.createdAt,
        ),
      );
    }
    stmts.push(
      env.DB.prepare(
        'UPDATE modules SET stars_count = MAX(0, stars_count - 1) WHERE id IN (SELECT module_id FROM stars WHERE user_id = ?)',
      ).bind(user.id),
      env.DB.prepare('UPDATE blocked_hashes SET blocked_by = NULL WHERE blocked_by = ?').bind(user.id),
      env.DB.prepare('UPDATE audit_log SET actor_id = NULL WHERE actor_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM publish_consents WHERE user_id = ?').bind(user.id),
    );
    if (user.subjectHmac) {
      stmts.push(env.DB.prepare('DELETE FROM publish_consents WHERE subject_hmac = ?').bind(user.subjectHmac));
    }
    stmts.push(env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id));
    await execBatch(env.DB, stmts);
    await gcOrphanedBlobs(env, shas);
    logEvent('user_erased', { userId: user.id });
    return jsonResp(env, request, 200, { ok: true }, {
      'Set-Cookie': buildSessionCookie(env, request, '', 0),
      'Cache-Control': 'no-store',
    });
  }

  // ---- Sign out ----
  if (request.method === 'POST' && path === '/api/v1/auth/logout') {
    if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
    const user = await getAuthedUser(env, request);
    if (user && !verifyCsrf(request, user)) return jsonResp(env, request, 403, { error: 'Invalid CSRF token.' });
    const raw = readCookie(request, getSessionCookieName(env, request));
    if (raw) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(raw)).run();
    return jsonResp(env, request, 200, { ok: true }, {
      'Set-Cookie': buildSessionCookie(env, request, '', 0),
      'Cache-Control': 'no-store',
    });
  }

  // ---- List authenticated author's own modules (includes author-private title & notes) ----
  if (request.method === 'GET' && path === '/api/v1/my/modules') {
    const user = await getAuthedUser(env, request);
    if (!user) return jsonResp(env, request, 401, { error: 'Sign in required.' });
    const rows = await env.DB.prepare(
      `SELECT m.*,
              (SELECT GROUP_CONCAT(mt.tag, ',') FROM module_tags mt WHERE mt.module_id = m.id) AS tags_csv
       FROM modules m
       WHERE m.author_id = ? AND m.status != 'removed'
       ORDER BY m.updated_at DESC, m.created_at DESC, m.id DESC
       LIMIT 150`,
    ).bind(user.id).all<Record<string, unknown>>();
    const items = rows.results.map((r) => ({
      id: r.id,
      slug: r.slug,
      kind: r.kind,
      title: r.title,
      description: Number(r.staff_verified ?? 0) === 1 ? String(r.description ?? '') : '',
      privateTitle: String(r.private_title ?? ''),
      privateNotes: String(r.private_notes ?? ''),
      authorHandle: user.handle,
      license: r.license,
      status: r.status,
      latestVersion: r.latest_version,
      sha256: r.latest_sha256,
      structureSha256: String(r.structure_sha256 ?? ''),
      noteCount: r.note_count,
      tuning: r.tuning ?? null,
      tags: filterAllowedTagsCsv(r.tags_csv),
      starsCount: r.stars_count,
      pinsCount: r.pins_count,
      stats: parseStatsJsonSafe(r.stats_json),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
    return jsonResp(env, request, 200, { items }, { 'Cache-Control': 'private, no-store' });
  }

  // ---- Author-only module withdraw / delete (kept active in read_only mode) ----
  const delModMatch = path.match(/^\/api\/v1\/modules\/([a-z0-9-]{2,64})$/);
  if (request.method === 'DELETE' && delModMatch) {
    if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
    const user = await getAuthedUser(env, request);
    if (!user) return jsonResp(env, request, 401, { error: 'Sign in required.' });
    if (!verifyCsrf(request, user)) return jsonResp(env, request, 403, { error: 'Invalid CSRF token.' });
    const mod = await env.DB.prepare(
      'SELECT id, author_id, status, quarantined_at, quarantine_reason, latest_sha256, structure_sha256 FROM modules WHERE slug = ? AND status != \'removed\'',
    ).bind(delModMatch[1]).first<{
      id: string;
      author_id: string;
      status: string;
      quarantined_at: string | null;
      quarantine_reason: string | null;
      latest_sha256: string;
      structure_sha256: string;
    }>();
    if (!mod) return jsonResp(env, request, 404, { error: 'Module not found.' });
    if (mod.author_id !== user.id) return jsonResp(env, request, 403, { error: 'Only the author can delete this module.' });
    const verShas = await env.DB.prepare('SELECT DISTINCT sha256 FROM module_versions WHERE module_id = ?')
      .bind(mod.id).all<{ sha256: string }>();

    if (mod.status === 'quarantined' || mod.quarantine_reason) {
      // Soft-remove actually quarantined modules (never modules with below-threshold single reports!)
      // so deleting + re-uploading or tweaking one duration/pitch cannot launder an active quarantine.
      const authorSubjectKey = user.subjectHmac || `uid:${user.id}`;
      const pitchContour = mod.status === 'quarantined'
        ? await extractPitchContourFromBlob(env, mod.latest_sha256)
        : null;
      const pitchDigest = pitchContour
        ? await sha256Hex(`author_pitch:${authorSubjectKey}:${pitchContour}`)
        : null;
      const reason = mod.quarantine_reason || 'withdrawn_while_quarantined';
      const delStmts: D1Prepared[] = [
        env.DB.prepare(
          `UPDATE modules
           SET status = 'removed',
               private_title = '',
               private_notes = '',
               quarantine_reason = ?,
               updated_at = datetime('now')
           WHERE id = ? AND author_id = ?`,
        ).bind(reason, mod.id, user.id),
        env.DB.prepare('DELETE FROM module_versions WHERE module_id = ?').bind(mod.id),
        env.DB.prepare('DELETE FROM module_tags WHERE module_id = ?').bind(mod.id),
        env.DB.prepare('DELETE FROM stars WHERE module_id = ?').bind(mod.id),
        env.DB.prepare('DELETE FROM publish_consents WHERE module_id = ?').bind(mod.id),
      ];
      if (mod.status === 'quarantined') {
        if (mod.latest_sha256) {
          delStmts.push(
            env.DB.prepare("INSERT OR IGNORE INTO blocked_hashes (sha256, reason) VALUES (?, 'withdrawn_while_quarantined')")
              .bind(mod.latest_sha256),
          );
        }
        if (mod.structure_sha256) {
          delStmts.push(
            env.DB.prepare("INSERT OR IGNORE INTO blocked_hashes (sha256, reason) VALUES (?, 'withdrawn_while_quarantined')")
              .bind(mod.structure_sha256),
          );
        }
        if (pitchDigest) {
          delStmts.push(
            env.DB.prepare(
              "INSERT OR IGNORE INTO blocked_hashes (sha256, hash_kind, reason) VALUES (?, 'structure_sha256', 'withdrawn_while_quarantined')",
            ).bind(pitchDigest),
          );
        }
        const isCommunityQuar = !mod.quarantine_reason || mod.quarantine_reason === 'auto_report_threshold';
        const quarMs = parseSqliteUtcMs(mod.quarantined_at);
        const alreadyAged = isCommunityQuar && Number.isFinite(quarMs) && (Date.now() - quarMs) > 30 * 86_400_000;
        if (!alreadyAged) {
          const strikeDelta = isCommunityQuar ? 1 : 3;
          const auditAction = isCommunityQuar ? 'community_withdraw_strike' : 'admin_withdraw_strike';
          if (user.subjectHmac) {
            delStmts.push(
              env.DB.prepare(
                'UPDATE account_tombstones SET quarantine_strikes = quarantine_strikes + ? WHERE subject_hmac = ?',
              ).bind(strikeDelta, user.subjectHmac),
            );
          }
          delStmts.push(
            env.DB.prepare(
              `INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json, created_at)
               VALUES (?, NULL, ?, 'tombstone', ?, ?, COALESCE(?, datetime('now')))`,
            ).bind(
              crypto.randomUUID(),
              auditAction,
              authorSubjectKey,
              pitchContour ? JSON.stringify({ pitchContour }) : '{}',
              mod.quarantined_at ?? null,
            ),
          );
        }
      }
      await execBatch(env.DB, delStmts);
    } else {
      await execBatch(env.DB, [
        env.DB.prepare('DELETE FROM publish_consents WHERE module_id = ?').bind(mod.id),
        env.DB.prepare('DELETE FROM modules WHERE id = ? AND author_id = ?').bind(mod.id, user.id),
      ]);
    }
    await gcOrphanedBlobs(env, [mod.latest_sha256, ...verShas.results.map((r) => r.sha256)]);
    logEvent('module_deleted', { modId: mod.id, userId: user.id, wasQuarantined: mod.status === 'quarantined' });
    return jsonResp(env, request, 200, { ok: true, id: mod.id }, { 'Cache-Control': 'no-store' });
  }

  // ---- Browse published catalog (lossless author-round keyset cursor pagination, zero free-form text) ----
  if (request.method === 'GET' && path === '/api/v1/modules') {
    if (hubMode === 'public' && !evaluatePublicReadiness(env).ipHashReady) {
      return jsonResp(
        env,
        request,
        503,
        { error: 'Community Hub IP hashing is not configured.', code: 'HUB_MISCONFIGURED', hubMode: 'public' },
        { 'Cache-Control': 'no-store' },
      );
    }
    const ipHash = await hashIp(env, request.headers.get('CF-Connecting-IP'));
    const listRl = await checkRateLimitWindow(env, `list:ip:${ipHash}`, MAX_LIST_READS_PER_HOUR, 3600);
    if (!listRl.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Too many catalog requests. Try again later.', code: 'RATE_LIMITED', retryAfterSec: listRl.retryAfterSec },
        { 'Retry-After': String(listRl.retryAfterSec), 'Cache-Control': 'no-store' },
      );
    }

    const q = sanitizePlainText(url.searchParams.get('q') ?? '', 80);
    const kindParam = (url.searchParams.get('kind') ?? '').trim();
    const tagParam = (url.searchParams.get('tag') ?? '').trim().toLowerCase();
    const sortParam = (url.searchParams.get('sort') ?? 'popular').trim();
    const sort: 'newest' | 'popular' = sortParam === 'newest' ? 'newest' : 'popular';
    const limit = clampIntQuery(url.searchParams.get('limit'), 24, 1, 60);
    const rawCursor = url.searchParams.get('cursor');

    let cursor: ModulesFeedCursor | null = null;
    if (rawCursor !== null && rawCursor !== '') {
      cursor = decodeModulesCursor(rawCursor, sort);
      if (!cursor) {
        return jsonResp(env, request, 400, { error: 'Invalid pagination cursor.', code: 'INVALID_CURSOR' });
      }
    }

    const baseWhere: string[] = ["m.status = 'published'"];
    const baseBinds: unknown[] = [];

    if (kindParam && kindParam !== 'all') {
      if (!isAllowedPublicKind(kindParam)) {
        return jsonResp(env, request, 400, { error: 'Invalid module kind filter.', code: 'INVALID_KIND' });
      }
      baseWhere.push('m.kind = ?');
      baseBinds.push(kindParam);
    }

    if (tagParam && tagParam !== 'all') {
      if (!ALLOWED_PUBLIC_TAG_SET.has(tagParam)) {
        return jsonResp(env, request, 400, { error: 'Invalid public tag filter.', code: 'INVALID_TAG' });
      }
      baseWhere.push('EXISTS (SELECT 1 FROM module_tags mt WHERE mt.module_id = m.id AND mt.tag = ?)');
      baseBinds.push(tagParam);
    }

    let hasAuthorSearch = false;
    if (q) {
      const cleaned = q.replace(/[%_\\]/g, '').trim();
      if (cleaned) {
        hasAuthorSearch = true;
        baseWhere.push(
          "(m.title LIKE ? OR COALESCE(m.tuning, '') LIKE ? OR u.handle LIKE ? OR EXISTS (SELECT 1 FROM module_tags mt WHERE mt.module_id = m.id AND mt.tag LIKE ?))",
        );
        const pat = `%${cleaned}%`;
        baseBinds.push(pat, pat, pat, pat.toLowerCase());
      }
    }

    const countWhereSql = baseWhere.join(' AND ');
    const countSql = hasAuthorSearch
      ? `SELECT COUNT(*) AS total FROM modules m JOIN users u ON u.id = m.author_id WHERE ${countWhereSql}`
      : `SELECT COUNT(*) AS total FROM modules m WHERE ${countWhereSql}`;
    const countRow = await env.DB.prepare(countSql).bind(...baseBinds).first<{ total: number }>();

    const fetchLimit = limit + 1;
    let rawRows: Array<Record<string, unknown>>;

    if (!hasAuthorSearch) {
      // Lossless author-round window ranking: every author gets at most MAX_PER_AUTHOR_PAGE (2)
      // items in round 0, their next 2 in round 1, etc. Zero items are ever dropped!
      const innerOrder = sort === 'newest'
        ? 'm.created_at DESC, m.id DESC'
        : 'm.stars_count DESC, m.created_at DESC, m.id DESC';
      const curRound = cursor ? (cursor.r ?? 0) : 0;

      const isAfterInnerCursor = (r: { id: string; created_at: string; stars_count: number }): boolean => {
        if (!cursor) return true;
        if (sort === 'newest') {
          return r.created_at < cursor.ts || (r.created_at === cursor.ts && r.id < cursor.id);
        }
        if (r.stars_count !== cursor.st) return r.stars_count < cursor.st;
        return r.created_at < cursor.ts || (r.created_at === cursor.ts && r.id < cursor.id);
      };

      let chosenPage: Array<{ id: string; author_round: number }> | null = null;
      const totalMatching = Number(countRow?.total ?? 0);
      const PREFIX_SCAN_LIMIT = Math.max(240, fetchLimit * 6);
      if (curRound === 0 && totalMatching > PREFIX_SCAN_LIMIT) {
        const prefixRes = await env.DB.prepare(
          `SELECT m.id, m.author_id, m.created_at, m.stars_count
           FROM modules m
           WHERE ${countWhereSql}
           ORDER BY ${innerOrder}
           LIMIT ?`,
        ).bind(...baseBinds, PREFIX_SCAN_LIMIT).all<{
          id: string;
          author_id: string;
          created_at: string;
          stars_count: number;
        }>();
        const pRows = prefixRes.results;
        const seenByAuthor = new Map<string, number>();
        const round0: Array<{ id: string; author_round: number }> = [];
        for (const r of pRows) {
          const seen = (seenByAuthor.get(r.author_id) ?? 0) + 1;
          seenByAuthor.set(r.author_id, seen);
          if (seen <= MAX_PER_AUTHOR_PAGE) {
            const entry = {
              id: String(r.id),
              created_at: String(r.created_at),
              stars_count: Number(r.stars_count ?? 0),
            };
            if (isAfterInnerCursor(entry)) {
              round0.push({ id: entry.id, author_round: 0 });
              if (round0.length >= fetchLimit) break;
            }
          }
        }
        if (round0.length >= fetchLimit) {
          chosenPage = round0;
        }
      }

      if (chosenPage !== null) {
        if (chosenPage.length === 0) {
          rawRows = [];
        } else {
          const roundById = new Map<string, number>();
          const ids: string[] = [];
          for (const entry of chosenPage) {
            ids.push(entry.id);
            roundById.set(entry.id, entry.author_round);
          }
          const ph = ids.map(() => '?').join(', ');
          const hydrated = await env.DB.prepare(
            `SELECT m.*, u.handle AS author_handle,
                    (SELECT GROUP_CONCAT(mt.tag, ',') FROM module_tags mt WHERE mt.module_id = m.id) AS tags_csv
             FROM modules m
             JOIN users u ON u.id = m.author_id
             WHERE m.id IN (${ph})`,
          ).bind(...ids).all<Record<string, unknown>>();
          const byId = new Map<string, Record<string, unknown>>();
          for (const row of hydrated.results) byId.set(String(row.id), row);
          rawRows = [];
          for (const id of ids) {
            const row = byId.get(id);
            if (row) rawRows.push({ ...row, author_round: roundById.get(id) ?? 0 });
          }
        }
      } else {
        // Thin-projection fallback for skewed multi-thousand-row catalogs or deep rounds:
        // sort only narrow (id, stars_count, created_at, author_round) tuples, then hydrate only `fetchLimit` rows.
        const outerOrder = sort === 'newest'
          ? 'author_round ASC, created_at DESC, id DESC'
          : 'author_round ASC, stars_count DESC, created_at DESC, id DESC';
        const pageOrder = sort === 'newest'
          ? 'page.author_round ASC, page.created_at DESC, page.id DESC'
          : 'page.author_round ASC, page.stars_count DESC, page.created_at DESC, page.id DESC';
        const cursorBinds: unknown[] = [];
        let cursorSql = '';
        if (cursor) {
          if (sort === 'newest') {
            cursorSql = 'WHERE (author_round > ? OR (author_round = ? AND (created_at < ? OR (created_at = ? AND id < ?))))';
            cursorBinds.push(curRound, curRound, cursor.ts, cursor.ts, cursor.id);
          } else {
            cursorSql = 'WHERE (author_round > ? OR (author_round = ? AND (stars_count < ? OR (stars_count = ? AND (created_at < ? OR (created_at = ? AND id < ?))))))';
            cursorBinds.push(curRound, curRound, cursor.st, cursor.st, cursor.ts, cursor.ts, cursor.id);
          }
        }
        const res = await env.DB.prepare(
          `WITH ranked AS (
             SELECT m.id, m.created_at, m.stars_count,
                    CAST(((ROW_NUMBER() OVER (PARTITION BY m.author_id ORDER BY ${innerOrder}) - 1) / ${MAX_PER_AUTHOR_PAGE}) AS INTEGER) AS author_round
             FROM modules m
             WHERE ${countWhereSql}
           ),
           page AS (
             SELECT id, created_at, stars_count, author_round
             FROM ranked
             ${cursorSql}
             ORDER BY ${outerOrder}
             LIMIT ?
           )
           SELECT m.*, u.handle AS author_handle,
                  (SELECT GROUP_CONCAT(mt.tag, ',') FROM module_tags mt WHERE mt.module_id = m.id) AS tags_csv,
                  page.author_round
           FROM page
           JOIN modules m ON m.id = page.id
           JOIN users u ON u.id = m.author_id
           ORDER BY ${pageOrder}`,
        ).bind(...baseBinds, ...cursorBinds, fetchLimit).all<Record<string, unknown>>();
        rawRows = res.results;
      }
    } else {
      const queryWhere = [...baseWhere];
      const queryBinds = [...baseBinds];
      if (cursor) {
        if (sort === 'newest') {
          queryWhere.push('(m.created_at < ? OR (m.created_at = ? AND m.id < ?))');
          queryBinds.push(cursor.ts, cursor.ts, cursor.id);
        } else {
          queryWhere.push('(m.stars_count < ? OR (m.stars_count = ? AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))))');
          queryBinds.push(cursor.st, cursor.st, cursor.ts, cursor.ts, cursor.id);
        }
      }
      const orderBy = sort === 'newest'
        ? 'm.created_at DESC, m.id DESC'
        : 'm.stars_count DESC, m.created_at DESC, m.id DESC';
      const res = await env.DB.prepare(
        `SELECT m.*, u.handle AS author_handle,
                (SELECT GROUP_CONCAT(mt.tag, ',') FROM module_tags mt WHERE mt.module_id = m.id) AS tags_csv,
                0 AS author_round
         FROM modules m
         JOIN users u ON u.id = m.author_id
         WHERE ${queryWhere.join(' AND ')}
         ORDER BY ${orderBy}
         LIMIT ?`,
      ).bind(...queryBinds, fetchLimit).all<Record<string, unknown>>();
      rawRows = res.results;
    }

    const hasMore = rawRows.length > limit;
    const sqlPageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    const lastSqlRow = sqlPageRows.length > 0 ? sqlPageRows[sqlPageRows.length - 1] : null;
    const orderedPage = hasAuthorSearch ? sqlPageRows : declusterPageByAuthor(sqlPageRows);

    const nextCursor = hasMore && lastSqlRow
      ? encodeModulesCursor({
          v: 1,
          s: sort,
          r: Number(lastSqlRow.author_round ?? 0),
          ts: String(lastSqlRow.created_at ?? ''),
          st: Number(lastSqlRow.stars_count ?? 0),
          id: String(lastSqlRow.id ?? ''),
        })
      : null;

    const viewer = await getAuthedUser(env, request);
    const starredIds = new Set<string>();
    if (viewer && orderedPage.length > 0) {
      const ids = orderedPage.map((r) => String(r.id));
      const placeholders = ids.map(() => '?').join(', ');
      const starRows = await env.DB.prepare(
        `SELECT module_id FROM stars WHERE user_id = ? AND module_id IN (${placeholders})`,
      ).bind(viewer.id, ...ids).all<{ module_id: string }>();
      for (const sr of starRows.results) starredIds.add(sr.module_id);
    }

    const items = orderedPage.map((r) => ({
      id: r.id,
      slug: r.slug,
      kind: r.kind,
      title: r.title,
      description: Number(r.staff_verified ?? 0) === 1 ? String(r.description ?? '') : '',
      authorHandle: r.author_handle,
      license: r.license,
      status: r.status,
      latestVersion: r.latest_version,
      sha256: r.latest_sha256,
      structureSha256: String(r.structure_sha256 ?? ''),
      noteCount: r.note_count,
      tuning: r.tuning ?? null,
      tags: filterAllowedTagsCsv(r.tags_csv),
      starsCount: r.stars_count,
      pinsCount: r.pins_count,
      viewerStarred: viewer ? starredIds.has(String(r.id)) : false,
      stats: parseStatsJsonSafe(r.stats_json),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));

    const cacheControl = viewer ? 'private, no-store' : 'public, max-age=15, stale-while-revalidate=60';
    return jsonResp(
      env,
      request,
      200,
      {
        items,
        nextCursor,
        hasMore: nextCursor !== null,
        total: Number(countRow?.total ?? items.length),
      },
      { 'Cache-Control': cacheControl },
    );
  }

  // ---- Fetch canonical module version (never exposes privateTitle / privateNotes) ----
  const verMatch = path.match(/^\/api\/v1\/modules\/([a-z0-9-]{2,64})\/(latest|v\/(\d+))$/);
  if (request.method === 'GET' && verMatch) {
    const ipHash = await hashIp(env, request.headers.get('CF-Connecting-IP'));
    const readRl = await checkRateLimitWindow(env, `read:ip:${ipHash}`, MAX_MODULE_READS_PER_HOUR, 3600);
    if (!readRl.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Too many module requests. Try again later.', code: 'RATE_LIMITED', retryAfterSec: readRl.retryAfterSec },
        { 'Retry-After': String(readRl.retryAfterSec), 'Cache-Control': 'no-store' },
      );
    }
    const slug = verMatch[1];
    const reqVer = verMatch[3] ? Number(verMatch[3]) : null;
    const modRow = await env.DB.prepare(
      `SELECT m.*, u.handle AS author_handle,
              (SELECT GROUP_CONCAT(mt.tag, ',') FROM module_tags mt WHERE mt.module_id = m.id) AS tags_csv
       FROM modules m
       JOIN users u ON u.id = m.author_id
       WHERE m.slug = ?`,
    ).bind(slug).first<Record<string, unknown>>();
    if (!modRow || modRow.status === 'removed') {
      return jsonResp(env, request, 404, { error: 'Module not found.' }, { 'Cache-Control': 'no-store' });
    }

    const viewer = await getAuthedUser(env, request);
    if (modRow.status !== 'published') {
      const isAuthor = Boolean(viewer && viewer.id === modRow.author_id);
      if (!isAuthor) {
        return jsonResp(env, request, 404, { error: 'Module not found.' }, { 'Cache-Control': 'no-store' });
      }
    }

    const vNum = reqVer ?? Number(modRow.latest_version);
    const vRow = await env.DB.prepare(
      'SELECT r2_key, sha256 FROM module_versions WHERE module_id = ? AND version_num = ?',
    ).bind(modRow.id, vNum).first<{ r2_key: string; sha256: string }>();
    if (!vRow) return jsonResp(env, request, 404, { error: 'Version not found.' }, { 'Cache-Control': 'no-store' });

    const blobText = await readCanonicalBlob(env, vRow.r2_key, vRow.sha256);
    if (blobText === null) {
      return jsonResp(env, request, 404, { error: 'Canonical score blob missing.' }, { 'Cache-Control': 'no-store' });
    }

    let cacheCtl = 'private, no-store';
    if (modRow.status === 'published') {
      if (reqVer !== null) {
        cacheCtl = 'public, max-age=3600, stale-while-revalidate=86400';
      } else if (!viewer) {
        cacheCtl = 'public, max-age=30, stale-while-revalidate=120';
      }
    }

    const modMeta = {
      id: modRow.id,
      slug: modRow.slug,
      kind: modRow.kind,
      title: modRow.title,
      description: Number(modRow.staff_verified ?? 0) === 1 ? String(modRow.description ?? '') : '',
      authorHandle: modRow.author_handle,
      license: modRow.license,
      status: modRow.status,
      latestVersion: vNum,
      sha256: vRow.sha256,
      structureSha256: String(modRow.structure_sha256 ?? ''),
      noteCount: modRow.note_count,
      tuning: modRow.tuning ?? null,
      tags: filterAllowedTagsCsv(modRow.tags_csv),
      starsCount: modRow.stars_count,
      pinsCount: modRow.pins_count,
      stats: parseStatsJsonSafe(modRow.stats_json),
      createdAt: modRow.created_at,
      updatedAt: modRow.updated_at,
    };
    const h = baseHeaders(env, request.headers.get('Origin'));
    h.set('Content-Type', 'application/json; charset=utf-8');
    h.set('Cache-Control', cacheCtl);
    return new Response(`{"module":${JSON.stringify(modMeta)},"score":${blobText}}`, { status: 200, headers: h });
  }

  // ---- Unsupervised CC0-1.0 canonical module publish ----
  if (request.method === 'POST' && path === '/api/v1/modules') {
    const blocked = requirePublicWriteMode();
    if (blocked) return blocked;

    if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
    const user = await getAuthedUser(env, request);
    if (!user) return jsonResp(env, request, 401, { error: 'Sign in required.' });
    if (!verifyCsrf(request, user)) return jsonResp(env, request, 403, { error: 'Invalid CSRF token.' });

    const bodyRead = await readBoundedUtf8(request.body, PUBLIC_MAX_SCORE_BYTES + 32_768);
    if (!bodyRead.ok) return jsonResp(env, request, 413, { error: bodyRead.error, code: 'PAYLOAD_TOO_LARGE' });
    const payload = parseJsonObject(bodyRead.text, PUBLIC_MAX_SCORE_BYTES + 32_768);
    if (!payload) return jsonResp(env, request, 400, { error: 'Malformed JSON body.' });

    const quotaState = await computeUserQuotaState(env, user);
    if (quotaState.tombstone?.suspended === 1) {
      return jsonResp(env, request, 403, { error: 'Account suspended.', code: 'ACCOUNT_SUSPENDED' });
    }
    if (quotaState.cooldownActive) {
      return jsonResp(
        env,
        request,
        429,
        {
          error: 'Account cooldown active after recent account deletion. Please wait 24 hours before publishing.',
          code: 'ACCOUNT_COOLDOWN',
          retryAfterSec: quotaState.cooldownRetryAfterSec,
        },
        { 'Retry-After': String(quotaState.cooldownRetryAfterSec) },
      );
    }
    if (quotaState.activeCount >= quotaState.maxActive) {
      return jsonResp(env, request, 429, {
        error: `Maximum active published modules (${quotaState.maxActive}) reached for your account tier.`,
        code: 'QUOTA_ACTIVE_MAX',
      });
    }

    // Peek global hourly circuit breaker and daily subject quota before spending a Turnstile subrequest
    const globalMaxHour = parsePositiveInt(env.GLOBAL_MAX_UPLOADS_PER_HOUR, DEFAULT_GLOBAL_MAX_UPLOADS_PER_HOUR);
    const globalPeek = await peekRateLimitWindow(env, 'global:publish:hour', 3600);
    if (globalPeek.used >= globalMaxHour) {
      return jsonResp(
        env,
        request,
        503,
        {
          error: 'Global hourly upload limit reached; publishing temporarily paused.',
          code: 'CIRCUIT_BREAKER',
          retryAfterSec: globalPeek.retryAfterSec || 60,
        },
        { 'Retry-After': String(globalPeek.retryAfterSec || 60), 'Cache-Control': 'no-store' },
      );
    }
    const sub24hPeek = await peekRateLimitWindow(env, `upload24h:sub:${quotaState.subjectKey}`, 86_400);
    if (sub24hPeek.used >= quotaState.dailyLimit) {
      return jsonResp(
        env,
        request,
        429,
        {
          error: `Daily upload limit (${quotaState.dailyLimit}/24h) reached for your account tier.`,
          code: 'QUOTA_DAILY',
          retryAfterSec: sub24hPeek.retryAfterSec || 60,
        },
        { 'Retry-After': String(sub24hPeek.retryAfterSec || 60) },
      );
    }

    // Pre-Turnstile anti-flood attempt caps (generous per-IP ceiling so classroom validation retries don't burn accepted upload slots)
    const maxPerHourIp = parsePositiveInt(env.MAX_UPLOADS_PER_HOUR, DEFAULT_MAX_UPLOADS_PER_HOUR);
    const maxDailyIp = Math.max(maxPerHourIp * 3, 45);
    const ip = request.headers.get('CF-Connecting-IP');
    const ipHash = await hashIp(env, ip);

    const ip1hPeek = await peekRateLimitWindow(env, `upload1h:ip:${ipHash}`, 3600);
    if (ip1hPeek.used >= maxPerHourIp) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Hourly network upload rate limit reached.', code: 'RATE_LIMITED', retryAfterSec: ip1hPeek.retryAfterSec || 60 },
        { 'Retry-After': String(ip1hPeek.retryAfterSec || 60) },
      );
    }
    const ip24hPeek = await peekRateLimitWindow(env, `upload24h:ip:${ipHash}`, 86_400);
    if (ip24hPeek.used >= maxDailyIp) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Daily network upload rate limit reached.', code: 'RATE_LIMITED', retryAfterSec: ip24hPeek.retryAfterSec || 60 },
        { 'Retry-After': String(ip24hPeek.retryAfterSec || 60) },
      );
    }

    const ipAttempt1h = await checkRateLimitWindow(
      env,
      `upload_attempt1h:ip:${ipHash}`,
      Math.max(45, maxPerHourIp * 4),
      3600,
    );
    if (!ipAttempt1h.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Too many network publish attempts this hour. Please wait before retrying.', code: 'RATE_LIMITED', retryAfterSec: ipAttempt1h.retryAfterSec },
        { 'Retry-After': String(ipAttempt1h.retryAfterSec) },
      );
    }
    const subAttempt1h = await checkRateLimitWindow(
      env,
      `upload_attempt1h:sub:${quotaState.subjectKey}`,
      Math.max(15, maxPerHourIp * 3),
      3600,
    );
    if (!subAttempt1h.allowed) {
      return jsonResp(
        env,
        request,
        429,
        {
          error: 'Too many publish attempts this hour. Please wait before retrying.',
          code: 'RATE_LIMITED',
          retryAfterSec: subAttempt1h.retryAfterSec,
        },
        { 'Retry-After': String(subAttempt1h.retryAfterSec) },
      );
    }

    const turnstileOk = await verifyTurnstile(
      env,
      typeof payload.turnstileToken === 'string' ? payload.turnstileToken : undefined,
      ip,
      httpFetch,
    );
    if (!turnstileOk) {
      return jsonResp(env, request, 403, { error: 'Turnstile verification failed.', code: 'TURNSTILE_FAILED' });
    }

    await purgeExpiredRows(env);

    if (!isAllowedPublicKind(payload.kind)) {
      return jsonResp(env, request, 400, { error: 'Invalid module kind.' });
    }
    const kind = payload.kind;

    if (payload.license !== PUBLIC_HUB_LICENSE) {
      return jsonResp(env, request, 400, {
        error: 'Unsupervised public uploads must use the CC0-1.0 public-domain dedication.',
      });
    }
    if (payload.attestedCc0 !== true && payload.attestedOriginal !== true) {
      return jsonResp(env, request, 400, {
        error: 'CC0-1.0 public-domain dedication attestation is required.',
      });
    }
    if (payload.consentVersion !== undefined && payload.consentVersion !== PUBLIC_HUB_CONSENT_VERSION) {
      return jsonResp(env, request, 400, { error: 'Unsupported CC0-1.0 consent version.' });
    }

    const tagsRes = validatePublicTags(payload.tags ?? []);
    if (!tagsRes.ok) {
      return jsonResp(env, request, 400, { error: tagsRes.error });
    }

    if (!payload.score || typeof payload.score !== 'object' || Array.isArray(payload.score)) {
      return jsonResp(env, request, 400, { error: 'Missing score object.' });
    }

    const privateTitle = sanitizePlainText(payload.privateTitle ?? payload.title, 80);
    const privateNotes = sanitizePlainText(payload.privateNotes ?? payload.description, 500);

    const validated = validateAndCanonicalizeScore(JSON.stringify(payload.score), { mode: 'public', kind });
    if (!validated.ok) {
      logEvent('upload_rejected', { userId: user.id, reason: validated.error });
      return jsonResp(env, request, 400, { error: validated.error });
    }

    const digest = await sha256Hex(validated.canonicalJson);
    const structureDigest = await computeStructureSha256(validated.structuralCanonical);
    const authorSubjectKey = user.subjectHmac || `uid:${user.id}`;
    const authorPitchDigest = await sha256Hex(`author_pitch:${authorSubjectKey}:${validated.pitchContourCanonical}`);

    const banned = await env.DB.prepare(
      'SELECT sha256 FROM blocked_hashes WHERE sha256 IN (?, ?, ?) LIMIT 1',
    ).bind(digest, structureDigest, authorPitchDigest).first<{ sha256: string }>();
    if (banned) {
      return jsonResp(env, request, 403, { error: 'This score content has been blocked.', code: 'BLOCKED_HASH' });
    }

    const activeAuthorQuar = await env.DB.prepare(
      "SELECT latest_sha256 FROM modules WHERE author_id = ? AND status = 'quarantined' LIMIT 10",
    ).bind(user.id).all<{ latest_sha256: string }>();
    for (const aq of activeAuthorQuar.results) {
      const aqContour = await extractPitchContourFromBlob(env, aq.latest_sha256);
      if (!aqContour) continue;
      const aqPitch = await sha256Hex(`author_pitch:${authorSubjectKey}:${aqContour}`);
      if (
        aqPitch === authorPitchDigest
        || arePitchContoursNearDuplicate(validated.pitchContourCanonical, aqContour)
      ) {
        return jsonResp(env, request, 409, {
          error: 'This score shares the pitch contour of one of your quarantined modules and cannot be re-published.',
          code: 'QUARANTINED_SCORE',
        });
      }
    }

    const withdrawnAuthorQuar = await env.DB.prepare(
      `SELECT detail_json FROM audit_log
       WHERE target_type = 'tombstone'
         AND target_id = ?
         AND action IN ('community_withdraw_strike', 'admin_withdraw_strike')
         AND created_at >= datetime('now', '-30 days')
       ORDER BY created_at DESC
       LIMIT 25`,
    ).bind(authorSubjectKey).all<{ detail_json: string }>();
    for (const row of withdrawnAuthorQuar.results) {
      const detail = parseStatsJsonSafe(row.detail_json);
      const prevContour = typeof detail.pitchContour === 'string' ? detail.pitchContour : '';
      if (prevContour && arePitchContoursNearDuplicate(validated.pitchContourCanonical, prevContour)) {
        return jsonResp(env, request, 403, { error: 'This score content has been blocked.', code: 'BLOCKED_HASH' });
      }
    }

    const existingDup = await env.DB.prepare(
      `SELECT slug, status, quarantine_reason FROM modules
       WHERE (latest_sha256 = ? OR structure_sha256 = ?)
         AND (status IN ('published', 'quarantined') OR (status = 'removed' AND quarantine_reason IS NOT NULL))
       LIMIT 1`,
    ).bind(digest, structureDigest).first<{ slug: string; status: string; quarantine_reason: string | null }>();
    if (existingDup) {
      const wasQuar = existingDup.status === 'quarantined' || existingDup.quarantine_reason !== null;
      return jsonResp(env, request, 409, {
        error: wasQuar
          ? 'This score (or an equivalent interval/rhythm structure) is under community quarantine and cannot be re-published.'
          : 'An identical or structurally equivalent score (same intervals and rhythm) is already published.',
        code: wasQuar ? 'QUARANTINED_SCORE' : 'DUPLICATE_SCORE',
      });
    }

    // Charge atomic per-IP, daily subject upload quota & global hourly circuit breaker only once
    // payload validation, banned-hash checks, and deduplication succeed so malformed/duplicate
    // requests cannot trip the global circuit breaker, lock out a classroom IP, or burn daily slots.
    const ip1h = await checkRateLimitWindow(env, `upload1h:ip:${ipHash}`, maxPerHourIp, 3600);
    if (!ip1h.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Hourly network upload rate limit reached.', code: 'RATE_LIMITED', retryAfterSec: ip1h.retryAfterSec },
        { 'Retry-After': String(ip1h.retryAfterSec) },
      );
    }
    const ip24h = await checkRateLimitWindow(env, `upload24h:ip:${ipHash}`, maxDailyIp, 86_400);
    if (!ip24h.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Daily network upload rate limit reached.', code: 'RATE_LIMITED', retryAfterSec: ip24h.retryAfterSec },
        { 'Retry-After': String(ip24h.retryAfterSec) },
      );
    }
    const sub24h = await checkRateLimitWindow(
      env,
      `upload24h:sub:${quotaState.subjectKey}`,
      quotaState.dailyLimit,
      86_400,
    );
    if (!sub24h.allowed) {
      return jsonResp(
        env,
        request,
        429,
        {
          error: `Daily upload limit (${quotaState.dailyLimit}/24h) reached for your account tier.`,
          code: 'QUOTA_DAILY',
          retryAfterSec: sub24h.retryAfterSec,
        },
        { 'Retry-After': String(sub24h.retryAfterSec) },
      );
    }

    const globalRl = await checkRateLimitWindow(env, 'global:publish:hour', globalMaxHour, 3600);
    if (!globalRl.allowed) {
      return jsonResp(
        env,
        request,
        503,
        {
          error: 'Global hourly upload limit reached; publishing temporarily paused.',
          code: 'CIRCUIT_BREAKER',
          retryAfterSec: globalRl.retryAfterSec,
        },
        { 'Retry-After': String(globalRl.retryAfterSec), 'Cache-Control': 'no-store' },
      );
    }

    const r2Key = `modules/sha256/${digest}.json`;
    const stored = await writeCanonicalBlob(env, r2Key, digest, validated.canonicalJson, validated.byteLength);
    if (!stored.ok) {
      return jsonResp(env, request, stored.status, { error: stored.error, code: stored.code });
    }

    const modId = crypto.randomUUID();
    const verId = crypto.randomUUID();
    const consentId = crypto.randomUUID();
    const statsJson = JSON.stringify(validated.stats);

    let slug = '';
    let insertedMod: { id: string; created_at: string; updated_at: string } | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      slug = makeOpaqueSlug();
      try {
        insertedMod = await env.DB.prepare(
          `INSERT INTO modules (
             id, slug, author_id, kind, title, description, private_title, private_notes,
             license, status, latest_version, latest_sha256, structure_sha256,
             note_count, tuning, stats_json, attested_original, staff_verified
           )
           SELECT ?, ?, ?, ?, ?, '', ?, ?, 'CC0-1.0', 'published', 1, ?, ?, ?, ?, ?, 1, 0
           WHERE (SELECT COUNT(*) FROM modules WHERE author_id = ? AND status IN ('published', 'quarantined')) < ?
             AND NOT EXISTS (
               SELECT 1 FROM modules
               WHERE (latest_sha256 = ? OR structure_sha256 = ?)
                 AND (status IN ('published', 'quarantined') OR (status = 'removed' AND quarantine_reason IS NOT NULL))
             )
           RETURNING id, created_at, updated_at`,
        ).bind(
          modId,
          slug,
          user.id,
          kind,
          validated.derivedTitle,
          privateTitle,
          privateNotes,
          digest,
          structureDigest,
          validated.stats.noteCount,
          validated.tuning,
          statsJson,
          user.id,
          quotaState.maxActive,
          digest,
          structureDigest,
        ).first<{ id: string; created_at: string; updated_at: string }>();
        break;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!/unique/i.test(msg)) {
          await gcOrphanedBlobs(env, [digest]);
          throw e;
        }
      }
    }

    if (!insertedMod) {
      await gcOrphanedBlobs(env, [digest]);
      const racedDup = await env.DB.prepare(
        `SELECT slug, status, quarantine_reason FROM modules
         WHERE (latest_sha256 = ? OR structure_sha256 = ?)
           AND (status IN ('published', 'quarantined') OR (status = 'removed' AND quarantine_reason IS NOT NULL))
         LIMIT 1`,
      ).bind(digest, structureDigest).first<{ slug: string; status: string; quarantine_reason: string | null }>();
      if (racedDup) {
        const wasQuar = racedDup.status === 'quarantined' || racedDup.quarantine_reason !== null;
        return jsonResp(env, request, 409, {
          error: wasQuar
            ? 'This score (or an equivalent interval/rhythm structure) is under community quarantine and cannot be re-published.'
            : 'An identical or structurally equivalent score (same intervals and rhythm) is already published.',
          code: wasQuar ? 'QUARANTINED_SCORE' : 'DUPLICATE_SCORE',
        });
      }
      return jsonResp(env, request, 429, {
        error: `Maximum active published modules (${quotaState.maxActive}) reached for your account tier.`,
        code: 'QUOTA_ACTIVE_MAX',
      });
    }

    const consentSubject = user.subjectHmac || (await sha256Hex(`legacy:${user.id}`));
    const postInsertStmts: D1Prepared[] = [
      env.DB.prepare(
        `INSERT INTO module_versions (id, module_id, version_num, sha256, r2_key, byte_len, note_count, stats_json)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
      ).bind(verId, modId, digest, r2Key, validated.byteLength, validated.stats.noteCount, statsJson),
      env.DB.prepare(
        `INSERT INTO publish_consents (id, user_id, subject_hmac, module_id, slug, sha256, structure_sha256, license, consent_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        consentId,
        user.id,
        consentSubject,
        modId,
        slug,
        digest,
        structureDigest,
        PUBLIC_HUB_LICENSE,
        PUBLIC_HUB_CONSENT_VERSION,
      ),
    ];
    for (const tag of tagsRes.tags) {
      postInsertStmts.push(
        env.DB.prepare('INSERT OR IGNORE INTO module_tags (module_id, tag) VALUES (?, ?)').bind(modId, tag),
      );
    }
    try {
      await execBatch(env.DB, postInsertStmts);
    } catch (postErr) {
      await env.DB.prepare('DELETE FROM modules WHERE id = ?').bind(modId).run().catch(() => {});
      await gcOrphanedBlobs(env, [digest]).catch(() => {});
      throw postErr;
    }

    logEvent('upload_accepted', {
      modId,
      slug,
      userId: user.id,
      status: 'published',
      notes: validated.stats.noteCount,
      bytes: validated.byteLength,
      storage: resolveBlobStorageConfig(env).backend,
    });

    return jsonResp(env, request, 201, {
      module: {
        id: modId,
        slug,
        kind,
        title: validated.derivedTitle,
        description: '',
        authorHandle: user.handle,
        license: PUBLIC_HUB_LICENSE,
        status: 'published',
        latestVersion: 1,
        sha256: digest,
        structureSha256: structureDigest,
        noteCount: validated.stats.noteCount,
        tuning: validated.tuning,
        tags: tagsRes.tags,
        starsCount: 0,
        pinsCount: 0,
        stats: validated.stats,
        createdAt: insertedMod.created_at,
        updatedAt: insertedMod.updated_at,
      },
    });
  }

  // ---- Star toggle (requires public mode) ----
  const starMatch = path.match(/^\/api\/v1\/modules\/([a-z0-9-]{2,64})\/star$/);
  if (request.method === 'POST' && starMatch) {
    if (hubMode === 'read_only') {
      return jsonResp(
        env,
        request,
        503,
        { error: 'Community Hub is currently in read-only mode.', code: 'HUB_READ_ONLY', hubMode: 'read_only' },
        { 'Cache-Control': 'no-store' },
      );
    }
    const blocked = requirePublicWriteMode();
    if (blocked) return blocked;

    if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
    const user = await getAuthedUser(env, request);
    if (!user) return jsonResp(env, request, 401, { error: 'Sign in required.' });
    if (!verifyCsrf(request, user)) return jsonResp(env, request, 403, { error: 'Invalid CSRF token.' });

    if (user.subjectHmac) {
      const tomb = await env.DB.prepare('SELECT suspended FROM account_tombstones WHERE subject_hmac = ?')
        .bind(user.subjectHmac).first<{ suspended: number }>();
      if (tomb?.suspended === 1) {
        return jsonResp(env, request, 403, { error: 'Account suspended.', code: 'ACCOUNT_SUSPENDED' });
      }
    }

    const subjectKey = user.subjectHmac || user.id;
    const starRl = await checkRateLimitWindow(env, `star:sub:${subjectKey}`, MAX_STARS_PER_HOUR, 3600);
    if (!starRl.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Hourly star rate limit reached.', code: 'RATE_LIMITED', retryAfterSec: starRl.retryAfterSec },
        { 'Retry-After': String(starRl.retryAfterSec) },
      );
    }
    const mod = await env.DB.prepare("SELECT id FROM modules WHERE slug = ? AND status = 'published'")
      .bind(starMatch[1]).first<{ id: string }>();
    if (!mod) return jsonResp(env, request, 404, { error: 'Module not found.' });
    const exists = await env.DB.prepare('SELECT 1 FROM stars WHERE user_id = ? AND module_id = ?')
      .bind(user.id, mod.id).first();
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

  // ---- Grief-proof 5-enum report & distinct-subject/distinct-IP auto-quarantine ----
  const repMatch = path.match(/^\/api\/v1\/modules\/([a-z0-9-]{2,64})\/report$/);
  if (request.method === 'POST' && repMatch) {
    if (hubMode === 'read_only') {
      return jsonResp(
        env,
        request,
        503,
        { error: 'Community Hub is currently in read-only mode.', code: 'HUB_READ_ONLY', hubMode: 'read_only' },
        { 'Cache-Control': 'no-store' },
      );
    }
    const blocked = requirePublicWriteMode();
    if (blocked) return blocked;

    if (!checkSameOrigin(env, request)) return jsonResp(env, request, 403, { error: 'Invalid origin.' });
    const user = await getAuthedUser(env, request);
    if (!user) return jsonResp(env, request, 401, { error: 'Sign in required.' });
    if (!verifyCsrf(request, user)) return jsonResp(env, request, 403, { error: 'Invalid CSRF token.' });

    const body = await readBoundedUtf8(request.body, 8_192);
    if (!body.ok) return jsonResp(env, request, 413, { error: body.error });
    const data = parseJsonObject(body.text, 8_192);
    if (!data) return jsonResp(env, request, 400, { error: 'Malformed JSON body.' });
    if (!isAllowedReportReason(data.reason)) {
      return jsonResp(env, request, 400, { error: 'Invalid report reason.' });
    }
    const reason = data.reason;

    const tombstone = user.subjectHmac
      ? await env.DB.prepare('SELECT * FROM account_tombstones WHERE subject_hmac = ?')
          .bind(user.subjectHmac).first<TombstoneRow>()
      : null;
    if (tombstone?.suspended === 1) {
      return jsonResp(env, request, 403, { error: 'Account suspended.', code: 'ACCOUNT_SUSPENDED' });
    }

    const mod = await env.DB.prepare(
      `SELECT m.id, m.author_id, u.subject_hmac AS author_subject_hmac
       FROM modules m
       LEFT JOIN users u ON u.id = m.author_id
       WHERE m.slug = ? AND m.status = 'published'`,
    ).bind(repMatch[1]).first<{ id: string; author_id: string; author_subject_hmac: string | null }>();
    if (!mod) return jsonResp(env, request, 404, { error: 'Module not found.' });

    if (
      mod.author_id === user.id ||
      (user.subjectHmac && mod.author_subject_hmac && user.subjectHmac === mod.author_subject_hmac)
    ) {
      return jsonResp(env, request, 400, { error: 'Cannot report your own module.' });
    }

    const subjectKey = user.subjectHmac || user.id;
    const ipHash = await hashIp(env, request.headers.get('CF-Connecting-IP'));

    const rep1hSub = await checkRateLimitWindow(env, `report1h:sub:${subjectKey}`, MAX_REPORTS_PER_HOUR_SUB, 3600);
    if (!rep1hSub.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Hourly report rate limit reached.', code: 'RATE_LIMITED', retryAfterSec: rep1hSub.retryAfterSec },
        { 'Retry-After': String(rep1hSub.retryAfterSec) },
      );
    }
    const rep24hSub = await checkRateLimitWindow(env, `report24h:sub:${subjectKey}`, MAX_REPORTS_PER_DAY_SUB, 86_400);
    if (!rep24hSub.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Daily report rate limit reached.', code: 'RATE_LIMITED', retryAfterSec: rep24hSub.retryAfterSec },
        { 'Retry-After': String(rep24hSub.retryAfterSec) },
      );
    }
    const rep1hIp = await checkRateLimitWindow(env, `report1h:ip:${ipHash}`, MAX_REPORTS_PER_HOUR_IP, 3600);
    if (!rep1hIp.allowed) {
      return jsonResp(
        env,
        request,
        429,
        { error: 'Hourly network report rate limit reached.', code: 'RATE_LIMITED', retryAfterSec: rep1hIp.retryAfterSec },
        { 'Retry-After': String(rep1hIp.retryAfterSec) },
      );
    }

    const reporterSubject = user.subjectHmac || `uid:${user.id}`;
    const existingRep = await env.DB.prepare(
      `SELECT id FROM reports
       WHERE module_id = ?
         AND (reporter_id = ? OR (reporter_subject_hmac != '' AND reporter_subject_hmac = ?))
       LIMIT 1`,
    ).bind(mod.id, user.id, reporterSubject).first<{ id: string }>();
    if (existingRep) {
      return jsonResp(env, request, 409, { error: 'You have already reported this module.', code: 'ALREADY_REPORTED' });
    }

    // Compute reporter_weight (1 only for privileged roles OR clean accounts >= MIN_REPORTER_AGE_HOURS)
    const isPrivileged = user.role === 'trusted' || user.role === 'moderator' || user.role === 'admin';
    const strikes = await resolveEffectiveTombstoneStrikes(env, tombstone);
    let originMs: number;
    if (tombstone) {
      const firstMs = parseSqliteUtcMs(tombstone.first_seen_at);
      const delMs = parseSqliteUtcMs(tombstone.deleted_at);
      originMs = Number.isFinite(delMs)
        ? (Number.isFinite(firstMs) ? Math.max(firstMs, delMs) : delMs)
        : firstMs;
    } else {
      originMs = parseSqliteUtcMs(user.createdAt);
    }
    const accountAgeHours = Number.isFinite(originMs) ? Math.max(0, (Date.now() - originMs) / 3_600_000) : 0;
    const minReporterAgeHours = parseNonNegInt(env.MIN_REPORTER_AGE_HOURS, DEFAULT_MIN_REPORTER_AGE_HOURS);
    const reporterWeight = isPrivileged || (accountAgeHours >= minReporterAgeHours && strikes === 0) ? 1 : 0;

    const rid = crypto.randomUUID();
    try {
      await env.DB.prepare(
        `INSERT INTO reports (
           id, module_id, reporter_id, reason, details, status,
           reporter_subject_hmac, reporter_ip_hash, reporter_weight
         )
         VALUES (?, ?, ?, ?, '', 'open', ?, ?, ?)`,
      ).bind(rid, mod.id, user.id, reason, reporterSubject, ipHash, reporterWeight).run();
    } catch (e) {
      if (/unique/i.test(e instanceof Error ? e.message : String(e))) {
        return jsonResp(env, request, 409, { error: 'You have already reported this module.', code: 'ALREADY_REPORTED' });
      }
      throw e;
    }

    let quarantined = false;
    let quarantineCapReached = false;
    if (reporterWeight >= 1) {
      const threshold = parsePositiveInt(env.QUARANTINE_DISTINCT_REPORTERS, DEFAULT_QUARANTINE_DISTINCT_REPORTERS);
      const maxQuarGlobal = parsePositiveInt(env.MAX_QUARANTINED_GLOBAL, DEFAULT_MAX_QUARANTINED_GLOBAL);
      const tally = await env.DB.prepare(
        `SELECT COUNT(DISTINCT reporter_subject_hmac) AS rep_cnt,
                COUNT(DISTINCT reporter_ip_hash) AS ip_cnt
         FROM reports
         WHERE module_id = ?
           AND status = 'open'
           AND reporter_weight >= 1
           AND reporter_subject_hmac != ''
           AND reporter_ip_hash != ''`,
      ).bind(mod.id).first<{ rep_cnt: number; ip_cnt: number }>();

      if (Number(tally?.rep_cnt ?? 0) >= threshold && Number(tally?.ip_cnt ?? 0) >= threshold) {
        const transitioned = await env.DB.prepare(
          `UPDATE modules
           SET status = 'quarantined',
               quarantined_at = datetime('now'),
               quarantine_reason = 'auto_report_threshold',
               updated_at = datetime('now')
           WHERE id = ?
             AND status = 'published'
             AND (SELECT COUNT(*) FROM modules WHERE status = 'quarantined') < ?
           RETURNING id`,
        ).bind(mod.id, maxQuarGlobal).first<{ id: string }>();
        quarantined = Boolean(transitioned);
        if (!quarantined) {
          quarantineCapReached = true;
          logEvent('quarantine_cap_reached', { moduleId: mod.id, slug: repMatch[1], maxQuarGlobal });
        }
      }
    }

    await env.DB.prepare(
      'INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(
      crypto.randomUUID(),
      user.id,
      quarantined ? 'report_auto_quarantined' : (quarantineCapReached ? 'report_quarantine_cap_reached' : 'report_created'),
      'module',
      mod.id,
      JSON.stringify({ reason, weight: reporterWeight, quarantined, ...(quarantineCapReached ? { quarantineCapReached: true } : {}) }),
    ).run();

    logEvent('report_created', {
      reportId: rid,
      moduleId: mod.id,
      userId: user.id,
      reason,
      weight: reporterWeight,
      quarantined,
      ...(quarantineCapReached ? { quarantineCapReached: true } : {}),
    });
    return jsonResp(env, request, 201, {
      ok: true,
      reportId: rid,
      quarantined,
      ...(quarantineCapReached ? { quarantineCapReached: true } : {}),
    });
  }

  return jsonResp(env, request, 404, { error: 'Not found.' });
}

export default {
  async fetch(request: Request, env: Env, _ctx?: unknown, fetchImpl?: typeof fetch): Promise<Response> {
    try {
      return await handleRequest(request, env, fetchImpl ? { fetchImpl } : undefined);
    } catch (err) {
      logEvent('unhandled_error', { errorType: err instanceof Error ? err.name : 'UnknownError' });
      return jsonResp(env, request, 500, { error: 'Internal server error.' });
    }
  },
  async scheduled(_controller: unknown, env: Env): Promise<void> {
    await runScheduledGc(env);
  },
};
