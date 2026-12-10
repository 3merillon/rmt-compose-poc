/**
 * Typed client for the RMT Compose Community Library Hub (Cloudflare Workers + D1 + R2)
 * plus strict client-side zero-trust pre-flight safety verification used for BOTH
 * local user JSON uploads ("My Library") and remote hub publishing/fetching.
 *
 * Graceful offline/unconfigured behavior: boot never touches the network. Set
 * `VITE_HUB_API_URL` (or `localStorage['rmt:v3:hubApiUrl']`) to point at your
 * deployed Worker (e.g. `https://hub.rmt.world/api/v1` or `http://127.0.0.1:8787/api/v1`).
 */
import { Module } from '../module.ts';
import { EXPRESSION_VARS, isMeasureNote } from '../note.ts';
import { isInputScore, isRecord, type InputScore, type ScoreNote } from '../model-types.ts';
import { validateExpressionSyntax } from '../utils/safe-expression-validator.ts';
import { compiler, decompiler } from '../expression-compiler.ts';
import * as X from '../value/exact.ts';

export const HUB_MAX_BYTES = 2 * 1024 * 1024;    // 2 MiB raw UTF-8
export const HUB_MAX_NOTES = 25_000;
export const HUB_MAX_DEPTH = 16;
export const HUB_MAX_EXPR_LEN = 2_000;
export const ALLOWED_HUB_LICENSES = ['CC0-1.0', 'CC-BY-4.0', 'CC-BY-SA-4.0'] as const;
export type HubLicense = (typeof ALLOWED_HUB_LICENSES)[number];
export type HubModuleKind = 'piece' | 'module' | 'progression' | 'chord' | 'interval' | 'scale';

export interface HubUser {
  id: string;
  handle: string;
  displayName: string;
  role: 'user' | 'trusted' | 'moderator' | 'admin';
  csrfToken: string;
}

export interface HubModuleStats {
  noteCount: number;
  soundingCount: number;
  maxPolyphony: number;
  durationSec: number;
  minHz: number | null;
  maxHz: number | null;
  heavyWarning: boolean;
}

export interface HubHealth {
  ok: boolean;
  service: string;
  storage?: 'r2' | 'd1';
  maxBlobBytes?: number;
  providers?: { github: boolean; google: boolean };
  turnstileSiteKey?: string | null;
}

export type ModDecision = 'approve' | 'unlist' | 'remove' | 'ban_hash';

export interface ModQueuePendingItem {
  id: string;
  slug: string;
  kind: HubModuleKind;
  title: string;
  description: string;
  license: HubLicense;
  latest_version: number;
  note_count: number;
  created_at: string;
  author_handle: string;
}

export interface ModQueueReportItem {
  id: string;
  module_id: string;
  reason: string;
  details: string;
  created_at: string;
  reporter_handle: string;
  module_slug: string;
  module_title: string;
  module_status: string;
  module_version: number;
}

export interface HubModuleSummary {
  id: string;
  slug: string;
  kind: HubModuleKind;
  title: string;
  description: string;
  authorHandle: string;
  license: HubLicense;
  status: 'published' | 'pending_review' | 'unlisted' | 'removed';
  latestVersion: number;
  sha256: string;
  noteCount: number;
  tuning: string | null;
  tags: string[];
  starsCount: number;
  pinsCount: number;
  viewerStarred?: boolean;
  stats: HubModuleStats;
  createdAt: string;
  updatedAt: string;
}

export interface SafetyCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  canonicalScore?: InputScore;
  canonicalJson?: string;
  byteLength: number;
  stats?: HubModuleStats;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Strip bidirectional override and ASCII control characters from plain text. */
export function sanitizePlainText(input: unknown, maxLen: number): string {
  if (typeof input !== 'string') return '';
  return input.normalize('NFC').replace(BIDI_CONTROL_RE, '').trim().slice(0, maxLen);
}

/** Check parsed JSON tree depth and forbid prototype-pollution keys anywhere. */
export function inspectJsonSafety(rawText: string, maxBytes = HUB_MAX_BYTES, maxDepth = HUB_MAX_DEPTH): { ok: true; value: unknown; byteLength: number } | { ok: false; error: string; byteLength: number } {
  const byteLength = new TextEncoder().encode(rawText).byteLength;
  if (byteLength > maxBytes) {
    return { ok: false, error: `File exceeds limit (${(byteLength / 1024 / 1024).toFixed(2)} MiB > ${(maxBytes / 1024 / 1024).toFixed(1)} MiB).`, byteLength };
  }
  // Quick literal scan for polluted property keys in raw JSON text before JSON.parse.
  if (/"(?:__proto__|constructor|prototype)"\s*:/.test(rawText)) {
    return { ok: false, error: 'Rejected forbidden prototype-pollution property key.', byteLength };
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText.charCodeAt(i);
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === 92) { escaped = true; continue; }
      if (ch === 34) inString = false;
      continue;
    }
    if (ch === 34) { inString = true; continue; }
    if (ch === 123 || ch === 91) {
      depth++;
      if (depth > maxDepth) return { ok: false, error: `JSON nesting exceeds maximum depth (${maxDepth}).`, byteLength };
    } else if (ch === 125 || ch === 93) {
      depth--;
    }
  }
  try {
    const value: unknown = JSON.parse(rawText);
    const stack: unknown[] = [value];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur && typeof cur === 'object') {
        if (Array.isArray(cur)) {
          for (const item of cur) stack.push(item);
        } else {
          for (const key of Object.keys(cur)) {
            if (FORBIDDEN_KEYS.has(key)) {
              return { ok: false, error: `Rejected forbidden key "${key}".`, byteLength };
            }
            stack.push((cur as Record<string, unknown>)[key]);
          }
        }
      }
    }
    return { ok: true, value, byteLength };
  } catch (e) {
    return { ok: false, error: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}`, byteLength };
  }
}

function normalizeSafeRgba(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  const rgba = s.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i);
  if (rgba) {
    const r = Math.min(255, Number(rgba[1]));
    const g = Math.min(255, Number(rgba[2]));
    const b = Math.min(255, Number(rgba[3]));
    const a = rgba[4] != null ? Math.min(1, Math.max(0, Number(rgba[4]))) : 1;
    return `rgba(${r},${g},${b},${Math.round(a * 1000) / 1000})`;
  }
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1].length === 3
      ? hex[1].split('').map((c) => c + c).join('')
      : hex[1];
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r},${g},${b},1)`;
  }
  return undefined;
}

const SAFE_INSTRUMENT_RE = /^[a-z0-9][a-z0-9 _-]{0,47}$/i;
const SAFE_TIMESIG_RE = /^([1-9]\d?)\/(1|2|4|8|16|32)$/;

/**
 * Full zero-trust validation + canonical bytecode round-trip re-serialization +
 * acoustic safety probe. Discards every unknown field or unparsed text byte.
 */
export async function runModuleSafetyPreflight(
  rawInput: string | unknown,
  opts: { maxBytes?: number; maxNotes?: number; maxExprLen?: number; canonicalizeExpressions?: boolean } = {},
): Promise<SafetyCheckResult> {
  const maxBytes = opts.maxBytes ?? HUB_MAX_BYTES;
  const maxNotes = opts.maxNotes ?? HUB_MAX_NOTES;
  const maxExprLen = opts.maxExprLen ?? HUB_MAX_EXPR_LEN;
  const canonicalize = opts.canonicalizeExpressions !== false;
  const rawText = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
  const inspected = inspectJsonSafety(rawText, maxBytes, HUB_MAX_DEPTH);
  if (!inspected.ok) {
    return { ok: false, errors: [inspected.error], warnings: [], byteLength: inspected.byteLength };
  }
  const data = inspected.value;
  if (!isInputScore(data)) {
    return { ok: false, errors: ['Module must contain object "baseNote" and array "notes".'], warnings: [], byteLength: inspected.byteLength };
  }
  if (data.notes.length > maxNotes) {
    return { ok: false, errors: [`Too many notes (${data.notes.length} > ${maxNotes}).`], warnings: [], byteLength: inspected.byteLength };
  }

  const errors: string[] = [];
  const warnings: string[] = [];

  const checkExpr = (raw: unknown, label: string): string | undefined => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const str = String(raw).trim();
    if (str.length > maxExprLen) {
      errors.push(`${label}: exceeds ${maxExprLen} characters.`);
      return undefined;
    }
    const v = validateExpressionSyntax(str);
    if (!v.valid) {
      errors.push(`${label}: ${v.error}`);
      return undefined;
    }
    if (!canonicalize) return str;
    try {
      const bin = compiler.compile(str);
      return decompiler.decompile(bin);
    } catch (e) {
      errors.push(`${label}: bytecode round-trip failed (${e instanceof Error ? e.message : String(e)}).`);
      return undefined;
    }
  };

  const cleanBase: Record<string, unknown> = {};
  for (const key of EXPRESSION_VARS) {
    const c = checkExpr(data.baseNote[key], `baseNote.${key}`);
    if (c !== undefined) cleanBase[key] = c;
  }
  if (typeof data.baseNote.instrument === 'string' && SAFE_INSTRUMENT_RE.test(data.baseNote.instrument.trim())) {
    cleanBase.instrument = data.baseNote.instrument.trim().toLowerCase();
  }
  const baseColor = normalizeSafeRgba(data.baseNote.color);
  if (baseColor) cleanBase.color = baseColor;
  if (typeof data.baseNote.repeat === 'string' && data.baseNote.repeat.trim()) {
    const rep = checkExpr(data.baseNote.repeat, 'baseNote.repeat');
    if (rep) cleanBase.repeat = rep;
  }

  const seenIds = new Set<number>();
  const cleanNotes: ScoreNote[] = [];
  for (let i = 0; i < data.notes.length; i++) {
    const raw = data.notes[i];
    if (!isRecord(raw)) { errors.push(`notes[${i}] is not an object.`); break; }
    const id = Number(raw.id);
    if (!Number.isInteger(id) || id < 1 || id > 0xFFFFFF) {
      errors.push(`notes[${i}].id must be an integer between 1 and 16777215.`);
      if (errors.length >= 10) break;
      continue;
    }
    if (seenIds.has(id)) {
      errors.push(`Duplicate note id ${id}.`);
      if (errors.length >= 10) break;
      continue;
    }
    seenIds.add(id);
    const out: ScoreNote = { id };
    for (const key of EXPRESSION_VARS) {
      const c = checkExpr(raw[key], `[${id}].${key}`);
      if (c !== undefined) out[key] = c;
    }
    const col = normalizeSafeRgba(raw.color);
    if (col) out.color = col;
    if (typeof raw.instrument === 'string' && SAFE_INSTRUMENT_RE.test(raw.instrument.trim())) {
      out.instrument = raw.instrument.trim().toLowerCase();
    }
    if (raw.measure === true) out.measure = true;
    if (typeof raw.timeSignature === 'string' && SAFE_TIMESIG_RE.test(raw.timeSignature.trim())) {
      out.timeSignature = raw.timeSignature.trim();
    }
    if (typeof raw.pan === 'number' && Number.isFinite(raw.pan)) out.pan = Math.max(-1, Math.min(1, Math.round(raw.pan * 1000) / 1000));
    if (typeof raw.brightness === 'number' && Number.isFinite(raw.brightness)) out.brightness = Math.max(0, Math.min(1, Math.round(raw.brightness * 1000) / 1000));
    if (typeof raw.vibrato === 'number' && Number.isFinite(raw.vibrato)) out.vibrato = Math.max(0, Math.min(1, Math.round(raw.vibrato * 1000) / 1000));
    if (typeof raw.articulation === 'string' && /^[a-z-]{1,20}$/.test(raw.articulation)) out.articulation = raw.articulation;
    if (typeof raw.voice === 'string') {
      const vName = sanitizePlainText(raw.voice, 32);
      if (vName) out.voice = vName;
    }
    cleanNotes.push(out);
    if (errors.length >= 10) break;
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, byteLength: inspected.byteLength };
  }

  const canonicalScore: InputScore = { baseNote: cleanBase, notes: cleanNotes };

  // Evaluate cleanly to reject dependency cycles and compute acoustic safety stats.
  const evalErrors: string[] = [];
  const prevErr = console.error;
  const prevInfo = console.info;
  console.error = (...args: unknown[]) => evalErrors.push(args.map(String).join(' '));
  console.info = () => {};
  let mod: Module;
  try {
    mod = await Module.loadFromJSON(canonicalScore);
    mod.evaluateModule();
  } catch (e) {
    return { ok: false, errors: [`Evaluation failed: ${e instanceof Error ? e.message : String(e)}`], warnings, byteLength: inspected.byteLength };
  } finally {
    console.error = prevErr;
    console.info = prevInfo;
  }

  if (evalErrors.some((e) => /cycle/i.test(e))) {
    return { ok: false, errors: ['Dependency cycle detected — cyclic modules cannot be uploaded.'], warnings, byteLength: inspected.byteLength };
  }

  const events: Array<{ t: number; delta: number }> = [];
  let soundingCount = 0;
  let maxEnd = 0;
  let minHz: number | null = null;
  let maxHz: number | null = null;
  for (const key of Object.keys(mod.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const note = mod.notes[id];
    if (isMeasureNote(note)) continue;
    if (!note.hasExpression('frequency') || !note.hasExpression('startTime') || !note.hasExpression('duration')) continue;
    const f = X.toNumber(note.getExactVariable('frequency'), NaN);
    const s = X.toNumber(note.getExactVariable('startTime'), NaN);
    const d = X.toNumber(note.getExactVariable('duration'), NaN);
    if (!Number.isFinite(f) || !Number.isFinite(s) || !Number.isFinite(d)) {
      errors.push(`Note [${id}] evaluates to non-finite frequency, start, or duration.`);
      if (errors.length >= 10) break;
      continue;
    }
    if (f <= 0 || d <= 0) {
      warnings.push(`Note [${id}] has non-positive pitch or duration and will be silent.`);
      continue;
    }
    soundingCount++;
    if (minHz === null || f < minHz) minHz = f;
    if (maxHz === null || f > maxHz) maxHz = f;
    maxEnd = Math.max(maxEnd, s + d);
    events.push({ t: s, delta: 1 }, { t: s + d, delta: -1 });
  }
  if (errors.length > 0) {
    return { ok: false, errors, warnings, byteLength: inspected.byteLength };
  }
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let cur = 0;
  let maxPolyphony = 0;
  for (const ev of events) {
    cur += ev.delta;
    if (cur > maxPolyphony) maxPolyphony = cur;
  }
  const heavyWarning = cleanNotes.length > 5000 || maxPolyphony > 64;
  if (heavyWarning) {
    warnings.push(`Heavy score (${cleanNotes.length} notes, peak ${maxPolyphony} simultaneous voices) — viewers will see a performance badge.`);
  }
  const canonicalJson = JSON.stringify(canonicalScore);
  return {
    ok: true,
    errors: [],
    warnings,
    canonicalScore,
    canonicalJson,
    byteLength: new TextEncoder().encode(canonicalJson).byteLength,
    stats: {
      noteCount: cleanNotes.length,
      soundingCount,
      maxPolyphony,
      durationSec: Math.round(maxEnd * 1000) / 1000,
      minHz: minHz != null ? Math.round(minHz * 100) / 100 : null,
      maxHz: maxHz != null ? Math.round(maxHz * 100) / 100 : null,
      heavyWarning,
    },
  };
}

// ---- Remote Hub HTTP Client ----

const HUB_URL_STORAGE = 'rmt:v3:hubApiUrl';

export function getHubApiBaseUrl(): string | null {
  try {
    const override = localStorage.getItem(HUB_URL_STORAGE);
    if (override && /^https?:\/\//i.test(override.trim())) return override.trim().replace(/\/+$/, '');
  } catch {}
  const envUrl = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_HUB_API_URL;
  if (envUrl && /^https?:\/\//i.test(envUrl.trim())) return envUrl.trim().replace(/\/+$/, '');
  return null;
}

export function setHubApiBaseUrl(url: string | null): void {
  try {
    if (!url || !url.trim()) localStorage.removeItem(HUB_URL_STORAGE);
    else if (/^https?:\/\//i.test(url.trim())) localStorage.setItem(HUB_URL_STORAGE, url.trim().replace(/\/+$/, ''));
  } catch {}
}

async function hubFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const base = getHubApiBaseUrl();
  if (!base) throw new Error('Community Hub endpoint is not configured yet.');
  const resp = await fetch(`${base}${path}`, {
    ...init,
    credentials: 'include',
    headers: {
      Accept: 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await resp.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!resp.ok) {
    const msg = isRecord(json) && typeof json.error === 'string' ? json.error : `Hub request failed (${resp.status})`;
    throw new Error(msg);
  }
  return json as T;
}

export const remoteLibraryClient = {
  isConfigured: () => getHubApiBaseUrl() !== null,
  getOAuthLoginUrl: (provider: 'github' | 'google') => {
    const base = getHubApiBaseUrl();
    if (!base) return null;
    const ret = typeof window !== 'undefined' && /^https?:\/\//i.test(window.location.origin)
      ? `?redirect_to=${encodeURIComponent(window.location.origin)}`
      : '';
    return `${base}/auth/${provider}${ret}`;
  },
  getHealth: () => hubFetch<HubHealth>('/health'),
  getMe: () => hubFetch<{ user: HubUser | null }>('/auth/me'),
  logout: (csrfToken: string) => hubFetch<{ ok: boolean }>('/auth/logout', {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
  }),
  listModules: (query: { q?: string; kind?: string; sort?: string; limit?: number; offset?: number } = {}) => {
    const sp = new URLSearchParams();
    if (query.q) sp.set('q', query.q);
    if (query.kind && query.kind !== 'all') sp.set('kind', query.kind);
    if (query.sort) sp.set('sort', query.sort);
    if (query.limit) sp.set('limit', String(query.limit));
    if (query.offset) sp.set('offset', String(query.offset));
    const qs = sp.toString();
    return hubFetch<{ items: HubModuleSummary[]; total: number }>(`/modules${qs ? '?' + qs : ''}`);
  },
  getModuleVersion: async (slug: string, version?: number) => {
    const vPath = version != null ? `/v/${version}` : '/latest';
    const meta = await hubFetch<{ module: HubModuleSummary; score: InputScore }>(`/modules/${encodeURIComponent(slug)}${vPath}`);
    // Client-side defense in depth: re-verify even signed hub payloads before entering workspace.
    const check = await runModuleSafetyPreflight(meta.score, { canonicalizeExpressions: false });
    if (!check.ok) throw new Error(`Blocked unsafe community module: ${check.errors[0]}`);
    return meta;
  },
  publishModule: (payload: {
    title: string;
    description: string;
    kind: HubModuleKind;
    license: HubLicense;
    tags: string[];
    tuning?: string;
    attestedOriginal: boolean;
    turnstileToken?: string;
    score: InputScore;
  }, csrfToken: string) => hubFetch<{ module: HubModuleSummary }>('/modules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify(payload),
  }),
  toggleStar: (slug: string, csrfToken: string) => hubFetch<{ starred: boolean; starsCount: number }>(`/modules/${encodeURIComponent(slug)}/star`, {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
  }),
  reportModule: (slug: string, reason: string, details: string, csrfToken: string) => hubFetch<{ ok: boolean; reportId?: string }>(`/modules/${encodeURIComponent(slug)}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ reason, details }),
  }),
  getModQueue: () => hubFetch<{ pending: ModQueuePendingItem[]; reports: ModQueueReportItem[] }>('/mod/queue'),
  decideModModule: (moduleId: string, decision: ModDecision, reason: string, csrfToken: string) => hubFetch<{ ok: boolean; decision: ModDecision }>(`/mod/modules/${encodeURIComponent(moduleId)}/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ decision, reason }),
  }),
  dismissModReport: (reportId: string, csrfToken: string) => hubFetch<{ ok: boolean; reportId: string }>(`/mod/reports/${encodeURIComponent(reportId)}/dismiss`, {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
  }),
};
