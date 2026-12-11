/**
 * Persistence layer for:
 *   1. Pinned Top-Bar Quick Tiles (localStorage, frozen per-tile tuning/direction params)
 *   2. Recently used library item IDs
 *   3. Personal "My Library" user modules/pieces (IndexedDB with localStorage fallback)
 */
import { isInputScore, type InputScore } from '../model-types.ts';
import { isSafeRelativeAssetPath } from '../audio/mix-sanitize.ts';
import type { IntervalDirection } from './interval-catalog.ts';
import type { CommaMode, TuningProfile, VoicingStyle } from './harmony-templates.ts';
import { INTERVAL_CATALOG, compileIntervalScore } from './interval-catalog.ts';
import { CHORD_SHAPE_MAP, PROGRESSION_MAP } from './harmony-templates.ts';
import { compileChordScore, compileProgressionScore } from './template-compiler.ts';
import { eventBus } from '../utils/event-bus.ts';
import { getPlayerBridge } from '../store/player-bridge.ts';
import { HubApiError, remoteLibraryClient } from './remote-client.ts';

export type PinKind = 'interval' | 'chord' | 'progression' | 'shipped' | 'local' | 'community';

export interface PinParams {
  direction?: IntervalDirection;
  tuning?: TuningProfile;
  commaMode?: CommaMode;
  voicing?: VoicingStyle;
  inversion?: number;
  beatScale?: number;
}

export interface PinnedTile {
  id: string;
  kind: PinKind;
  refId: string;           // catalog id, shipped path, local id, or "slug@vN"
  label: string;
  badge?: string;          // e.g. "3/2 ↑", "JI7", "12T"
  accent?: string;
  params?: PinParams;
  communitySha256?: string;
  scoreCache?: InputScore; // optional snapshot for community version-pinned offline resilience
}

export interface LocalUserModule {
  id: string;
  name: string;
  kind: 'piece' | 'module';
  description: string;
  tags: string[];
  noteCount: number;
  createdAt: number;
  updatedAt: number;
  score: InputScore;
}

const PINS_KEY = 'rmt:v3:pinnedTiles';
const RECENTS_KEY = 'rmt:v3:recentLibraryIds';
const LOCAL_FALLBACK_KEY = 'rmt:v3:localModulesFallback';
const IDB_NAME = 'rmt-compose-v3-library';
const IDB_VERSION = 1;
const IDB_STORE = 'modules';
const MAX_PIN_SCORE_CACHE_BYTES = 64 * 1024;
const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const SAFE_RGB_COLOR_RE = /^rgba?\(\s*\d{1,3}(?:\.\d+)?%?\s*,\s*\d{1,3}(?:\.\d+)?%?\s*,\s*\d{1,3}(?:\.\d+)?%?(?:\s*,\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\)$/i;
const SAFE_HSL_COLOR_RE = /^hsla?\(\s*-?\d{1,3}(?:\.\d+)?(?:deg)?\s*,\s*\d{1,3}(?:\.\d+)?%\s*,\s*\d{1,3}(?:\.\d+)?%(?:\s*,\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\)$/i;

export function sanitizeAccentColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (!s || s.length > 64) return undefined;
  if (SAFE_HEX_COLOR_RE.test(s) || SAFE_RGB_COLOR_RE.test(s) || SAFE_HSL_COLOR_RE.test(s)) {
    return s;
  }
  return undefined;
}

function sanitizePinnedTile(tile: PinnedTile): PinnedTile {
  const out: PinnedTile = { ...tile };
  const accent = sanitizeAccentColor(tile.accent);
  if (accent) out.accent = accent;
  else delete out.accent;
  // Never persist an inline score copy on community pins so taken-down or quarantined
  // community modules cannot survive takedown in localStorage.
  if (tile.kind === 'community') {
    delete out.scoreCache;
    return out;
  }
  if (tile.scoreCache !== undefined) {
    let keep = false;
    if (isInputScore(tile.scoreCache)) {
      try {
        const bytes = new TextEncoder().encode(JSON.stringify(tile.scoreCache)).byteLength;
        keep = bytes <= MAX_PIN_SCORE_CACHE_BYTES;
      } catch {
        keep = false;
      }
    }
    if (!keep) delete out.scoreCache;
  }
  return out;
}

const DEFAULT_PINS: PinnedTile[] = [
  { id: 'pin:int:3-2:up', kind: 'interval', refId: 'int:3-2', label: 'P5', badge: '3/2 ↑', accent: 'rgba(242,167,27,0.85)', params: { direction: 'up' } },
  { id: 'pin:int:3-2:down', kind: 'interval', refId: 'int:3-2', label: 'P5', badge: '2/3 ↓', accent: 'rgba(242,167,27,0.72)', params: { direction: 'down' } },
  { id: 'pin:int:5-4:up', kind: 'interval', refId: 'int:5-4', label: 'M3', badge: '5/4 ↑', accent: 'rgba(63,185,80,0.85)', params: { direction: 'up' } },
  { id: 'pin:int:6-5:up', kind: 'interval', refId: 'int:6-5', label: 'm3', badge: '6/5 ↑', accent: 'rgba(63,185,80,0.78)', params: { direction: 'up' } },
  { id: 'pin:int:7-4:up', kind: 'interval', refId: 'int:7-4', label: 'H7', badge: '7/4 ↑', accent: 'rgba(74,144,226,0.85)', params: { direction: 'up' } },
  { id: 'pin:ch:maj:ji-5', kind: 'chord', refId: 'maj', label: 'Major', badge: 'JI5', accent: 'rgba(63,185,80,0.85)', params: { tuning: 'ji-5', voicing: 'close', inversion: 0, beatScale: 1 } },
  { id: 'pin:ch:min:ji-5', kind: 'chord', refId: 'min', label: 'Minor', badge: 'JI5', accent: 'rgba(45,212,191,0.85)', params: { tuning: 'ji-5', voicing: 'close', inversion: 0, beatScale: 1 } },
  { id: 'pin:ch:harm7:ji-7', kind: 'chord', refId: 'harm7', label: 'Harm7', badge: '4:5:6:7', accent: 'rgba(74,144,226,0.85)', params: { tuning: 'ji-7', voicing: 'close', inversion: 0, beatScale: 1 } },
  { id: 'pin:pr:jz-251-maj:ji-7', kind: 'progression', refId: 'jz-251-maj', label: 'ii–V–I', badge: 'JI7', accent: 'rgba(155,109,255,0.85)', params: { tuning: 'ji-7', commaMode: 'tonic-anchored', voicing: 'voice-led', beatScale: 1 } },
  { id: 'pin:pr:cad-ii-v-open:ji-7', kind: 'progression', refId: 'cad-ii-v-open', label: 'ii–V →', badge: 'JI7', accent: 'rgba(219,104,209,0.85)', params: { tuning: 'ji-7', commaMode: 'tonic-anchored', voicing: 'voice-led', beatScale: 1 } },
  { id: 'pin:pr:pop-axis:ji-5', kind: 'progression', refId: 'pop-axis', label: 'I–V–vi–IV', badge: 'JI5', accent: 'rgba(242,167,27,0.85)', params: { tuning: 'ji-5', commaMode: 'tonic-anchored', voicing: 'voice-led', beatScale: 1 } },
];

export function loadPinnedTiles(): PinnedTile[] {
  try {
    const raw = localStorage.getItem(PINS_KEY);
    if (!raw) return DEFAULT_PINS.map((p) => ({ ...p }));
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_PINS.map((p) => ({ ...p }));
    return parsed
      .filter((x): x is PinnedTile => Boolean(x) && typeof x === 'object' && typeof x.id === 'string' && typeof x.refId === 'string' && typeof x.label === 'string')
      .map(sanitizePinnedTile);
  } catch {
    return DEFAULT_PINS.map((p) => ({ ...p }));
  }
}

export function savePinnedTiles(tiles: PinnedTile[]): boolean {
  const clean = tiles.slice(0, 60).map(sanitizePinnedTile);
  let saved = false;
  try {
    localStorage.setItem(PINS_KEY, JSON.stringify(clean));
    saved = true;
  } catch {
    saved = false;
  }
  if (saved) {
    try { eventBus.emit('library:pinsChanged'); } catch {}
  }
  return saved;
}

export function isPinned(id: string): boolean {
  return loadPinnedTiles().some((p) => p.id === id);
}

export function togglePinTile(tile: PinnedTile): boolean {
  const list = loadPinnedTiles();
  const idx = list.findIndex((p) => p.id === tile.id);
  if (idx >= 0) {
    list.splice(idx, 1);
    savePinnedTiles(list);
    return false;
  }
  list.push(sanitizePinnedTile(tile));
  return savePinnedTiles(list);
}

export function movePinTile(fromIndex: number, toIndex: number): void {
  const list = loadPinnedTiles();
  if (fromIndex < 0 || fromIndex >= list.length || toIndex < 0 || toIndex >= list.length || fromIndex === toIndex) return;
  const [item] = list.splice(fromIndex, 1);
  list.splice(toIndex, 0, item);
  savePinnedTiles(list);
}

export function recordRecentItem(id: string): void {
  try {
    const prev = loadRecentIds().filter((x) => x !== id);
    prev.unshift(id);
    localStorage.setItem(RECENTS_KEY, JSON.stringify(prev.slice(0, 40)));
  } catch {}
}

export function loadRecentIds(): string[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function resolvePinnedTileScore(tile: PinnedTile): Promise<InputScore | null> {
  if (tile.kind === 'interval') {
    const entry = INTERVAL_CATALOG.find((i) => i.id === tile.refId);
    return entry ? compileIntervalScore(entry, tile.params?.direction ?? 'up') : null;
  }
  if (tile.kind === 'chord') {
    const shape = CHORD_SHAPE_MAP.get(tile.refId);
    return shape ? compileChordScore(shape, tile.params).score : null;
  }
  if (tile.kind === 'progression') {
    const prog = PROGRESSION_MAP.get(tile.refId);
    return prog ? compileProgressionScore(prog, tile.params).score : null;
  }
  if (tile.kind === 'shipped') {
    if (!isSafeRelativeAssetPath(tile.refId)) return null;
    const resp = await fetch(`/modules/${tile.refId.split('/').map(encodeURIComponent).join('/')}`);
    if (!resp.ok) return null;
    return (await resp.json()) as InputScore;
  }
  if (tile.kind === 'local') {
    const item = await getLocalUserModule(tile.refId);
    return item ? item.score : null;
  }
  if (tile.kind === 'community') {
    const m = tile.refId.match(/^([a-z0-9-]{2,64})(?:@v(\d+))?$/);
    if (!m) return null;
    const slug = m[1];
    const ver = m[2] ? Number(m[2]) : undefined;
    try {
      const loaded = await remoteLibraryClient.getModuleVersion(slug, ver);
      return loaded.score;
    } catch (err) {
      if (err instanceof HubApiError && err.status === 404) {
        // Auto-evict pinned community tiles whose Hub module was deleted or quarantined.
        const remaining = loadPinnedTiles().filter((p) => p.id !== tile.id);
        savePinnedTiles(remaining);
        getPlayerBridge()?.notify(`Removed pin "${tile.label}" — module is no longer available on the Community Hub.`, 'info', 3500);
        return null;
      }
      getPlayerBridge()?.notify(
        err instanceof Error ? err.message : `Could not load pinned community module "${tile.label}".`,
        'error',
        3200,
      );
      return null;
    }
  }
  return null;
}

// ---- Personal IndexedDB Library ("My Library") ----

let libDbPromise: Promise<IDBDatabase | null> | null = null;

function openLibDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined' || !indexedDB) return Promise.resolve(null);
  if (libDbPromise) return libDbPromise;
  const opening = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try { db.close(); } catch {}
          if (libDbPromise === opening) libDbPromise = null;
        };
        resolve(db);
      };
      req.onblocked = () => {
        if (libDbPromise === opening) libDbPromise = null;
        resolve(null);
      };
      req.onerror = () => {
        if (libDbPromise === opening) libDbPromise = null;
        resolve(null);
      };
    } catch {
      if (libDbPromise === opening) libDbPromise = null;
      resolve(null);
    }
  });
  libDbPromise = opening;
  return opening;
}

function readFallbackLocal(): LocalUserModule[] {
  try {
    const raw = localStorage.getItem(LOCAL_FALLBACK_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as LocalUserModule[]) : [];
  } catch {
    return [];
  }
}

export async function listLocalUserModules(): Promise<LocalUserModule[]> {
  const db = await openLibDb();
  if (!db) return readFallbackLocal().sort((a, b) => b.updatedAt - a.updatedAt);
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).getAll();
      req.onsuccess = () => resolve(((req.result || []) as LocalUserModule[]).sort((a, b) => b.updatedAt - a.updatedAt));
      req.onerror = () => resolve(readFallbackLocal());
      tx.onabort = () => resolve(readFallbackLocal());
    } catch {
      resolve(readFallbackLocal());
    }
  });
}

export async function getLocalUserModule(id: string): Promise<LocalUserModule | null> {
  const db = await openLibDb();
  if (!db) return readFallbackLocal().find((m) => m.id === id) ?? null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(id);
      req.onsuccess = () => resolve((req.result as LocalUserModule | undefined) ?? null);
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveLocalUserModule(mod: Omit<LocalUserModule, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<LocalUserModule> {
  const now = Date.now();
  const existing = mod.id ? await getLocalUserModule(mod.id) : null;
  const record: LocalUserModule = {
    id: mod.id ?? `local:${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: mod.name.trim().slice(0, 80) || 'Untitled Module',
    kind: mod.kind,
    description: mod.description.trim().slice(0, 400),
    tags: mod.tags.map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 12),
    noteCount: mod.noteCount,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    score: mod.score,
  };
  const db = await openLibDb();
  if (!db) {
    const all = readFallbackLocal().filter((m) => m.id !== record.id);
    all.unshift(record);
    try { localStorage.setItem(LOCAL_FALLBACK_KEY, JSON.stringify(all.slice(0, 40))); } catch {}
    return record;
  }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
  return record;
}

export async function deleteLocalUserModule(id: string): Promise<void> {
  const db = await openLibDb();
  if (!db) {
    const all = readFallbackLocal().filter((m) => m.id !== id);
    try { localStorage.setItem(LOCAL_FALLBACK_KEY, JSON.stringify(all)); } catch {}
    return;
  }
  await new Promise<void>((resolve) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
}
