/**
 * RMT v3 Library Browser (dockable desktop drawer/modal + swipeable mobile bottom sheet)
 * and Top-Bar Pinned Quick Strip.
 *
 * Browses 400+ built-in entries (249 classified intervals, 60 parametric chord shapes,
 * 118 canonical progressions/cadences, legacy melodies, scale systems, custom pieces),
 * IndexedDB "My Library" user uploads (verified via runModuleSafetyPreflight), and the
 * Cloudflare Workers/D1/R2 "Community" hub tab.
 */
import type { InputScore } from '../model-types.ts';
import type { LibraryItem } from './manifest.ts';
import { buildLibraryScoreShareUrl } from './score-link.ts';
import {
  INTERVAL_CATALOG,
  compileIntervalScore,
  formatIntervalRatio,
  type IntervalDirection,
  type IntervalEntry,
} from './interval-catalog.ts';
import {
  CHORD_SHAPES,
  PROGRESSION_CATALOG,
  type ChordShapeDef,
  type CommaMode,
  type ProgressionDef,
  type TuningProfile,
  type VoicingStyle,
} from './harmony-templates.ts';
import {
  colonRatioForChord,
  compileChordScore,
  compileProgressionScore,
} from './template-compiler.ts';
import {
  loadPinnedTiles,
  togglePinTile,
  isPinned,
  movePinTile,
  recordRecentItem,
  loadRecentIds,
  resolvePinnedTileScore,
  listLocalUserModules,
  saveLocalUserModule,
  deleteLocalUserModule,
  sanitizeAccentColor,
  type LocalUserModule,
  type PinnedTile,
} from './pins-store.ts';
import { auditionScore, stopAudition, getAuditioningId, setAuditionListener } from './audition.ts';
import {
  ALLOWED_PUBLIC_KINDS,
  ALLOWED_PUBLIC_TAGS,
  ALLOWED_REPORT_REASONS,
  HUB_MAX_BYTES,
  HubApiError,
  MAX_PUBLIC_TAGS,
  PUBLIC_HUB_LICENSE,
  PUBLIC_TAG_GROUPS,
  REPORT_REASON_LABELS,
  isAllowedPublicKind,
  isAllowedReportReason,
  remoteLibraryClient,
  runModuleSafetyPreflight,
  setHubApiBaseUrl,
  hasCustomHubApiOverride,
  type HubHealth,
  type HubMode,
  type HubModuleSummary,
  type HubReportReason,
  type HubUser,
  type PublicHubTag,
  type PublicModuleKind,
} from './remote-client.ts';
import { isSafeRelativeAssetPath } from '../audio/mix-sanitize.ts';
import { bindModalStack, hasOpenModalOverlay } from '../ui/modal-stack.ts';
import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml } from '../utils/html-escape.ts';
import { getPlayerBridge } from '../store/player-bridge.ts';
import type { DropMode } from '../module-placement.ts';
import { menuBar } from '../menu/menu-bar.ts';
import { renderModuleIcon } from '../menu/icon-factory.ts';
import { settingsStore } from '../settings/settings-store.ts';

type BrowserTab = 'all' | 'intervals' | 'chords' | 'progressions' | 'melodies' | 'scale-systems' | 'custom' | 'local' | 'community';

interface ShippedEntry {
  id: string;
  section: 'melodies' | 'scale-systems' | 'custom';
  file: string;
  name: string;
  tags: string[];
}

interface UnifiedCard {
  id: string;
  pinId: string;
  kind: PinnedTile['kind'];
  title: string;
  subtitle: string;
  badge: string;
  accent: string;
  searchText: string;
  cents?: number;
  tenney?: number;
  primeLimit?: number | null;
  stepClass?: string;
  quality?: string;
  systems?: string[];
  category?: string;
  mode?: string;
  resolution?: string;
  note?: string;
  interval?: IntervalEntry;
  chord?: ChordShapeDef;
  progression?: ProgressionDef;
  shipped?: ShippedEntry;
  local?: LocalUserModule;
  community?: HubModuleSummary;
}

const TUNING_SHORT: Record<TuningProfile, string> = {
  'ji-5': 'JI5',
  'ji-7': 'JI7',
  'pyth-3': 'Py3',
  'tet-12': '12T',
};

const DROP_MODES: ReadonlyArray<{ id: DropMode; short: string; tip: string }> = [
  { id: 'before', short: '→| Before', tip: 'Module ends right at target start (default backward)' },
  { id: 'land-on', short: '→● Land', tip: 'Final chord/event lands onto target start' },
  { id: 'start', short: '|→ Start', tip: 'Module starts at target start' },
  { id: 'after', short: '●→ After', tip: 'Module starts at target end (default forward)' },
];

let backdropEl: HTMLDivElement | null = null;
let drawerEl: HTMLElement | null = null;
let isOpen = false;
let docked = false;
let activeTab: BrowserTab = 'progressions';
let searchQuery = '';
let facetLimit = 'all';
let facetStep = 'all';
let facetQuality = 'all';
let facetSystem = 'all';
let facetCategory = 'all';
let facetResolution = 'all';
let sortBy = 'curated';

let direction: IntervalDirection = 'up';
let tuning: TuningProfile = 'ji-5';
let commaMode: CommaMode = 'tonic-anchored';
let voicing: VoicingStyle = 'voice-led';
let inversion = 0;
let beatScale = 1;
let omitFinalRoot = false;
const pitchAnchor = 'resolve' as const;

let selectedCardId: string | null = null;
let visibleLimit = 80;
let shippedEntries: ShippedEntry[] = [];
let shippedLoaded = false;
let shippedLoadPromise: Promise<void> | null = null;
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let initialized = false;
let hubSessionSeq = 0;
let hubSessionAbort: AbortController | null = null;
let communitySeq = 0;
let communityAbort: AbortController | null = null;
let myModulesSeq = 0;
let myModulesAbort: AbortController | null = null;
let localEntries: LocalUserModule[] = [];
let communityEntries: HubModuleSummary[] = [];
let communityStatus: 'idle' | 'loading' | 'off' | 'error' | 'ready' = 'idle';
let communityErrorTitle = '';
let communityErrorDetail = '';
let communityNextCursor: string | null = null;
let communityHasMore = false;
let communityLoadingMore = false;
let communitySort: 'popular' | 'newest' = 'popular';
let communityKindFilter: 'all' | PublicModuleKind = 'all';
let communityTagFilter: 'all' | PublicHubTag = 'all';
let communitySubView: 'catalog' | 'mine' = 'catalog';
let myModulesEntries: HubModuleSummary[] = [];
let myModulesStatus: 'idle' | 'loading' | 'error' | 'ready' = 'idle';
let myModulesError = '';
let hubUser: HubUser | null = null;
let hubHealth: HubHealth | null = null;
const starredSlugs = new Set<string>();
let filteredCache: UnifiedCard[] = [];

const shippedScoreCache = new Map<string, InputScore>();
const ALLOWED_PUBLIC_TAG_SET: ReadonlySet<string> = new Set<string>(ALLOWED_PUBLIC_TAGS);

const KIND_LABELS: Readonly<Record<PublicModuleKind, string>> = Object.freeze({
  piece: 'Piece',
  module: 'Module',
  progression: 'Progression',
  chord: 'Chord',
  interval: 'Interval',
  scale: 'Scale',
});

function safeCssAccent(raw: unknown, fallback = '#ffa800'): string {
  return sanitizeAccentColor(raw) ?? fallback;
}

function isValidVersion(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

function filterAllowedPublicTags(raw: unknown): PublicHubTag[] {
  if (!Array.isArray(raw)) return [];
  const out: PublicHubTag[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const norm = item.trim().toLowerCase();
    if (!ALLOWED_PUBLIC_TAG_SET.has(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm as PublicHubTag);
    if (out.length >= MAX_PUBLIC_TAGS) break;
  }
  return out;
}

function formatDurationBadge(rawSec: unknown): string {
  const sec = typeof rawSec === 'number' && Number.isFinite(rawSec) && rawSec >= 0 ? rawSec : 0;
  if (sec >= 60) {
    const mins = Math.floor(sec / 60);
    const rem = Math.round(sec - mins * 60);
    return `${mins}m${rem < 10 ? '0' : ''}${rem}s`;
  }
  return `${sec >= 10 ? sec.toFixed(1) : sec.toFixed(2).replace(/0$/, '')}s`;
}

function resolveHubMode(health: HubHealth | null): HubMode {
  if (!remoteLibraryClient.isConfigured()) return 'off';
  if (!health) return 'public';
  if (health.hubMode === 'off' || health.hubEnabled === false) return 'off';
  if (health.hubMode === 'read_only' || health.readOnly === true) return 'read_only';
  return 'public';
}

function isHubReadOnly(): boolean {
  return resolveHubMode(hubHealth) === 'read_only';
}

function describeHubError(err: unknown): { isOff: boolean; isReadOnly: boolean; title: string; detail: string } {
  if (err instanceof HubApiError) {
    if (err.code === 'HUB_OFF' || err.hubMode === 'off' || err.code === 'NOT_CONFIGURED') {
      return {
        isOff: true,
        isReadOnly: false,
        title: 'Community Hub is currently offline.',
        detail: 'Built-in harmony modules and your local browser library remain fully available.',
      };
    }
    const retryNote = err.retryAfterSec ? ` Retry available in ${err.retryAfterSec}s.` : '';
    if (err.code === 'HUB_READ_ONLY' || err.code === 'READ_ONLY' || err.hubMode === 'read_only') {
      return {
        isOff: false,
        isReadOnly: true,
        title: 'Read-only mode active',
        detail: `Read-only mode: browsing and sandbox preview are active; new uploads, stars, and reports are temporarily paused.${retryNote}`,
      };
    }
    if (err.status === 429) {
      return {
        isOff: false,
        isReadOnly: false,
        title: err.code === 'QUOTA_DAILY' ? 'Daily quota reached' : 'Rate limit active',
        detail: `${err.message || 'Too many requests to Community Hub.'}${retryNote}`,
      };
    }
    if (err.status === 503) {
      return {
        isOff: false,
        isReadOnly: false,
        title: err.code === 'STORAGE_CAP_REACHED'
          ? 'Community storage capacity reached'
          : 'Community Hub temporarily paused',
        detail: `${err.message || 'Service is temporarily paused by an automated safety circuit breaker.'}${retryNote}`,
      };
    }
    if (err.status === 0) {
      return {
        isOff: false,
        isReadOnly: false,
        title: 'Community Hub unreachable',
        detail: 'Network connection failed. Built-in harmony modules and your local browser library remain fully available offline.',
      };
    }
    return {
      isOff: false,
      isReadOnly: false,
      title: `Community Hub error (${err.status})`,
      detail: `${err.message || 'Request could not be completed.'}${retryNote}`,
    };
  }
  return {
    isOff: false,
    isReadOnly: false,
    title: 'Community Hub error',
    detail: err instanceof Error && err.message ? err.message : 'Could not load community modules.',
  };
}

/**
 * Deterministic, purely geometric SVG Ratio-Wheel / Interval-Spectrum badge.
 * Plots pitch classes around a 1200-cent circle (`12` o'clock = `0¢`, clockwise
 * `angle = (cents / 1200) * 2π`) with radial spokes, vertex dots, and harmonic
 * chord polygon. Contains zero user text and zero 2D pixel grid cells.
 */
export function renderRatioWheelSvg(
  rawPitchClassesCents: unknown,
  rawAccent = 'rgba(56,189,248,0.88)',
): string {
  const accent = escapeHtml(safeCssAccent(rawAccent, 'rgba(56,189,248,0.88)'));
  const valid: number[] = [];
  if (Array.isArray(rawPitchClassesCents)) {
    for (const entry of rawPitchClassesCents) {
      if (typeof entry === 'number' && Number.isFinite(entry) && entry >= 0 && entry < 1200) {
        valid.push(entry);
        if (valid.length >= 24) break;
      }
    }
  }
  valid.sort((a, b) => a - b);
  const centsList: number[] = [];
  for (const c of valid) {
    if (centsList.length === 0 || c - centsList[centsList.length - 1] >= 0.5) {
      centsList.push(c);
    }
  }

  const cx = 24;
  const cy = 24;
  const r = 17.2;
  const ticks: string[] = [];
  for (let step = 0; step < 12; step++) {
    const a = (step / 12) * Math.PI * 2;
    const sin = Math.sin(a);
    const cos = Math.cos(a);
    const r0 = step === 0 ? r - 2.4 : r - 1.4;
    const r1 = r + 0.9;
    ticks.push(
      `<line x1="${(cx + r0 * sin).toFixed(2)}" y1="${(cy - r0 * cos).toFixed(2)}" x2="${(cx + r1 * sin).toFixed(2)}" y2="${(cy - r1 * cos).toFixed(2)}" stroke="rgba(255,255,255,${step === 0 ? '0.45' : '0.18'})" stroke-width="${step === 0 ? '1.2' : '0.8'}"/>`,
    );
  }

  if (centsList.length < 2) {
    // Clean geometric tuning-family emblem fallback when pitch-class array is absent.
    return `<svg class="rmt-ratio-wheel" viewBox="0 0 48 48" width="44" height="44" aria-hidden="true" focusable="false">`
      + `<circle cx="24" cy="24" r="${r}" fill="rgba(12,16,24,0.55)" stroke="rgba(255,255,255,0.16)" stroke-width="1"/>`
      + ticks.join('')
      + `<circle cx="24" cy="24" r="9.5" fill="none" stroke="${accent}" stroke-opacity="0.38" stroke-width="1" stroke-dasharray="2.2 2"/>`
      + `<polygon points="24.00,8.20 37.68,31.90 10.32,31.90" fill="${accent}" fill-opacity="0.16" stroke="${accent}" stroke-width="1.25" stroke-linejoin="round"/>`
      + `<circle cx="24" cy="8.2" r="2.2" fill="#ffffff" stroke="${accent}" stroke-width="1"/>`
      + `<circle cx="24" cy="24" r="1.8" fill="${accent}"/>`
      + `</svg>`;
  }

  const coords = centsList.map((cents) => {
    const angle = (cents / 1200) * Math.PI * 2;
    return {
      x: cx + r * Math.sin(angle),
      y: cy - r * Math.cos(angle),
      isRoot: cents < 1.5 || cents > 1198.5,
    };
  });

  const spokes = coords
    .map((pt) => `<line x1="${cx}" y1="${cy}" x2="${pt.x.toFixed(2)}" y2="${pt.y.toFixed(2)}" stroke="${accent}" stroke-opacity="0.34" stroke-width="0.9"/>`)
    .join('');

  const hull = coords.length >= 3
    ? `<polygon points="${coords.map((pt) => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`).join(' ')}" fill="${accent}" fill-opacity="0.2" stroke="${accent}" stroke-width="1.35" stroke-linejoin="round"/>`
    : `<line x1="${coords[0].x.toFixed(2)}" y1="${coords[0].y.toFixed(2)}" x2="${coords[1].x.toFixed(2)}" y2="${coords[1].y.toFixed(2)}" stroke="${accent}" stroke-width="1.6" stroke-linecap="round"/>`;

  const dots = coords
    .map((pt, idx) => (pt.isRoot || idx === 0
      ? `<circle cx="${pt.x.toFixed(2)}" cy="${pt.y.toFixed(2)}" r="2.5" fill="#ffffff" stroke="${accent}" stroke-width="1.1"/>`
      : `<circle cx="${pt.x.toFixed(2)}" cy="${pt.y.toFixed(2)}" r="1.95" fill="${accent}"/>`))
    .join('');

  return `<svg class="rmt-ratio-wheel" viewBox="0 0 48 48" width="44" height="44" aria-hidden="true" focusable="false">`
    + `<circle cx="${cx}" cy="${cy}" r="${r}" fill="rgba(12,16,24,0.58)" stroke="rgba(255,255,255,0.17)" stroke-width="1"/>`
    + ticks.join('')
    + spokes
    + hull
    + `<circle cx="${cx}" cy="${cy}" r="1.6" fill="rgba(255,255,255,0.55)"/>`
    + dots
    + `</svg>`;
}

function openConfirmModal(opts: {
  title: string;
  bodyHtml: string;
  confirmLabel: string;
  danger?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'rmt-modal-backdrop open';
    overlay.innerHTML = `
      <section class="rmt-modal-card" role="dialog" aria-modal="true" aria-label="${escapeHtml(opts.title)}">
        <div class="rmt-modal-head">
          <h3>${escapeHtml(opts.title)}</h3>
          <button type="button" class="rmt-close-x" data-close aria-label="Close">×</button>
        </div>
        <div class="rmt-modal-body">${opts.bodyHtml}</div>
        <div class="rmt-modal-foot">
          <button type="button" class="rmt-btn-sec" data-close>Cancel</button>
          <button type="button" class="${opts.danger ? 'rmt-btn-danger' : 'rmt-btn-accent'}" data-confirm="yes">${escapeHtml(opts.confirmLabel)}</button>
        </div>
      </section>
    `;
    let settled = false;
    let unbindStack: (() => void) | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      unbindStack?.();
      unbindStack = null;
      overlay.remove();
      resolve(ok);
    };
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay || (ev.target as HTMLElement).closest('[data-close]')) finish(false);
    });
    overlay.querySelector('[data-confirm="yes"]')?.addEventListener('click', () => finish(true));
    document.body.appendChild(overlay);
    unbindStack = bindModalStack(overlay, () => finish(false));
  });
}

function openLocalSaveNameModal(suggested: string): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'rmt-modal-backdrop open';
    overlay.innerHTML = `
      <section class="rmt-modal-card" role="dialog" aria-modal="true" aria-label="Save to My Library">
        <div class="rmt-modal-head">
          <h3>Save Current Piece to My Library</h3>
          <button type="button" class="rmt-close-x" data-close aria-label="Close">×</button>
        </div>
        <div class="rmt-modal-body">
          <label class="rmt-field"><span>Local title (stored only in your browser IndexedDB)</span>
            <input type="text" data-role="local-save-name" maxlength="80" value="${escapeHtml(suggested)}">
          </label>
        </div>
        <div class="rmt-modal-foot">
          <button type="button" class="rmt-btn-sec" data-close>Cancel</button>
          <button type="button" class="rmt-btn-accent" data-confirm="save">Save Locally</button>
        </div>
      </section>
    `;
    const inp = overlay.querySelector<HTMLInputElement>('[data-role="local-save-name"]')!;
    let settled = false;
    let unbindStack: (() => void) | null = null;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      unbindStack?.();
      unbindStack = null;
      overlay.remove();
      resolve(val);
    };
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay || (ev.target as HTMLElement).closest('[data-close]')) finish(null);
    });
    const submit = () => {
      const trimmed = inp.value.trim();
      if (!trimmed) return;
      finish(trimmed);
    };
    overlay.querySelector('[data-confirm="save"]')?.addEventListener('click', submit);
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submit();
      }
    });
    document.body.appendChild(overlay);
    unbindStack = bindModalStack(overlay, () => finish(null), { initialFocus: inp });
    try { inp.select(); } catch {}
  });
}

async function ensureShippedLoaded(): Promise<void> {
  if (shippedLoaded) return;
  if (shippedLoadPromise) return shippedLoadPromise;
  shippedLoadPromise = (async () => {
    try {
      const resp = await fetch('/modules/library.json');
      if (!resp.ok) return;
      const json = (await resp.json()) as { sections?: Array<{ id: string; items: Array<{ file: string; name: string; tags?: string[] }> }> };
      if (!json || typeof json !== 'object' || !Array.isArray(json.sections)) return;
      const want = new Set(['melodies', 'scale-systems', 'custom']);
      const next: ShippedEntry[] = [];
      for (const sec of json.sections) {
        if (!want.has(sec.id) || !Array.isArray(sec.items)) continue;
        for (const item of sec.items) {
          next.push({
            id: `ship:${item.file}`,
            section: sec.id as ShippedEntry['section'],
            file: item.file,
            name: item.name,
            tags: Array.isArray(item.tags) ? item.tags : [],
          });
        }
      }
      shippedEntries = next;
      shippedLoaded = true;
    } catch {} finally {
      shippedLoadPromise = null;
    }
  })();
  return shippedLoadPromise;
}

async function refreshLocalEntries(): Promise<void> {
  localEntries = await listLocalUserModules();
}

function isValidCommunitySummary(item: unknown): item is HubModuleSummary {
  if (!item || typeof item !== 'object') return false;
  const cm = item as HubModuleSummary;
  return (
    typeof cm.slug === 'string'
    && cm.slug.length > 0
    && typeof cm.title === 'string'
    && typeof cm.authorHandle === 'string'
    && isValidVersion(cm.latestVersion)
  );
}

async function refreshHubSession(parentSignal?: AbortSignal): Promise<boolean> {
  const seq = ++hubSessionSeq;
  hubSessionAbort?.abort();
  hubSessionAbort = null;
  if (!remoteLibraryClient.isConfigured()) {
    const changed = hubUser !== null || hubHealth !== null;
    hubUser = null;
    hubHealth = null;
    return changed;
  }
  const ctrl = new AbortController();
  hubSessionAbort = ctrl;
  const onParentAbort = () => ctrl.abort();
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  const prevHandle = hubUser?.handle ?? null;
  const prevMode = resolveHubMode(hubHealth);
  const prevProviders = JSON.stringify(hubHealth?.providers ?? null);
  try {
    const healthRes = await remoteLibraryClient.getHealth(ctrl.signal);
    if (seq !== hubSessionSeq) return false;
    hubHealth = healthRes;
    if (resolveHubMode(healthRes) === 'off') {
      hubUser = null;
      return prevHandle !== null || prevMode !== 'off';
    }
    const meRes = await remoteLibraryClient.getMe(ctrl.signal).catch(() => ({ user: null }));
    if (seq !== hubSessionSeq) return false;
    hubUser = meRes.user;
    if (!hubUser && communitySubView === 'mine') {
      communitySubView = 'catalog';
    }
    return (
      (hubUser?.handle ?? null) !== prevHandle
      || resolveHubMode(hubHealth) !== prevMode
      || JSON.stringify(hubHealth?.providers ?? null) !== prevProviders
    );
  } catch (err) {
    if (seq !== hubSessionSeq) return false;
    if (err instanceof HubApiError && (err.code === 'HUB_OFF' || err.hubMode === 'off')) {
      hubHealth = { ok: false, service: 'rmt-community-hub', hubMode: 'off', hubEnabled: false };
      hubUser = null;
      return prevMode !== 'off' || prevHandle !== null;
    }
    if (hubHealth && (hubHealth.hubMode === 'read_only' || hubHealth.readOnly)) {
      hubHealth = null;
    }
    throw err;
  } finally {
    parentSignal?.removeEventListener('abort', onParentAbort);
    if (hubSessionAbort === ctrl) hubSessionAbort = null;
  }
}

async function refreshMyModules(): Promise<void> {
  const seq = ++myModulesSeq;
  myModulesAbort?.abort();
  myModulesAbort = null;
  if (!remoteLibraryClient.isConfigured() || resolveHubMode(hubHealth) === 'off') {
    communitySubView = 'catalog';
    communityStatus = 'off';
    if (isOpen) renderShell();
    return;
  }
  if (!hubUser) {
    communitySubView = 'catalog';
    if (isOpen) renderShell();
    return;
  }
  const ctrl = new AbortController();
  myModulesAbort = ctrl;
  myModulesStatus = 'loading';
  myModulesError = '';
  renderGridOnly();
  try {
    const res = await remoteLibraryClient.listMyModules(ctrl.signal);
    if (seq !== myModulesSeq) return;
    if (myModulesAbort === ctrl) myModulesAbort = null;
    myModulesEntries = Array.isArray(res.items) ? res.items.filter(isValidCommunitySummary) : [];
    myModulesStatus = 'ready';
    if (isOpen) renderGridOnly();
  } catch (err) {
    if (seq !== myModulesSeq) return;
    if (myModulesAbort === ctrl) myModulesAbort = null;
    const desc = describeHubError(err);
    if (desc.isOff) {
      communitySubView = 'catalog';
      communityStatus = 'off';
      hubUser = null;
      if (isOpen) renderShell();
      return;
    }
    myModulesStatus = 'error';
    myModulesError = `${desc.title}: ${desc.detail}`;
    if (isOpen) renderGridOnly();
  }
}

async function refreshCommunityEntries(opts: { append?: boolean } = {}): Promise<void> {
  const append = Boolean(opts.append && communityNextCursor);
  const seq = ++communitySeq;
  communityAbort?.abort();
  communityAbort = null;

  if (!remoteLibraryClient.isConfigured()) {
    communityStatus = 'off';
    communityEntries = [];
    communityNextCursor = null;
    communityHasMore = false;
    communityLoadingMore = false;
    hubUser = null;
    hubHealth = null;
    if (isOpen) renderShell();
    return;
  }

  const ctrl = new AbortController();
  communityAbort = ctrl;
  if (append) {
    communityLoadingMore = true;
    renderGridOnly();
  } else {
    communityStatus = 'loading';
    communityErrorTitle = '';
    communityErrorDetail = '';
    communityNextCursor = null;
    communityHasMore = false;
    communityLoadingMore = false;
    renderGridOnly();
  }

  try {
    let sessionChanged = false;
    if (!append) {
      sessionChanged = await refreshHubSession(ctrl.signal);
      if (seq !== communitySeq) return;
      if (resolveHubMode(hubHealth) === 'off') {
        if (communityAbort === ctrl) communityAbort = null;
        communityStatus = 'off';
        communityEntries = [];
        communityNextCursor = null;
        communityHasMore = false;
        communityLoadingMore = false;
        if (isOpen) renderShell();
        return;
      }
      if (communitySubView === 'mine' && hubUser) {
        if (communityAbort === ctrl) communityAbort = null;
        communityStatus = 'ready';
        if (isOpen) renderShell();
        await refreshMyModules();
        return;
      }
    }

    const res = await remoteLibraryClient.listModules(
      {
        q: searchQuery.trim() || undefined,
        kind: communityKindFilter !== 'all' ? communityKindFilter : undefined,
        tag: communityTagFilter !== 'all' ? communityTagFilter : undefined,
        sort: communitySort,
        limit: 36,
        cursor: append ? (communityNextCursor ?? undefined) : undefined,
      },
      ctrl.signal,
    );
    if (seq !== communitySeq) return;
    if (communityAbort === ctrl) communityAbort = null;

    const incoming = (Array.isArray(res.items) ? res.items : []).filter(isValidCommunitySummary);
    if (append) {
      const existingSlugs = new Set(communityEntries.map((x) => x.slug));
      for (const item of incoming) {
        if (!existingSlugs.has(item.slug)) {
          existingSlugs.add(item.slug);
          communityEntries.push(item);
        }
        if (item.viewerStarred) starredSlugs.add(item.slug);
      }
    } else {
      communityEntries = incoming;
      starredSlugs.clear();
      for (const item of communityEntries) {
        if (item.viewerStarred) starredSlugs.add(item.slug);
      }
    }
    communityNextCursor = res.nextCursor ?? null;
    communityHasMore = Boolean(res.hasMore && communityNextCursor);
    communityLoadingMore = false;
    communityStatus = 'ready';
    if (isOpen) {
      if (sessionChanged) renderShell();
      else {
        updateCommunityAuthStrip();
        renderGridOnly();
      }
    }
  } catch (e) {
    if (seq !== communitySeq) return;
    if (communityAbort === ctrl) communityAbort = null;
    communityLoadingMore = false;
    const desc = describeHubError(e);
    if (desc.isOff) {
      communityStatus = 'off';
      communityEntries = [];
      communityNextCursor = null;
      communityHasMore = false;
      hubUser = null;
      if (isOpen) renderShell();
      return;
    }
    if (append) {
      getPlayerBridge()?.notify(`${desc.title}: ${desc.detail}`, 'error', 4200);
      if (isOpen) renderGridOnly();
      return;
    }
    communityStatus = 'error';
    communityErrorTitle = desc.title;
    communityErrorDetail = desc.detail;
    if (isOpen) {
      if (drawerEl?.querySelector('.rmt-hub-mode-banner') && !isHubReadOnly()) renderShell();
      else renderGridOnly();
    }
  }
}

function formatQuotaBadge(user: HubUser): string {
  const q = user.quota;
  if (!q) return '';
  const parts: string[] = [];
  if (typeof q.dailyRemaining === 'number' && typeof q.dailyLimit === 'number') {
    parts.push(`${q.dailyRemaining}/${q.dailyLimit} today`);
  }
  if (typeof q.activeCount === 'number' && typeof q.maxActive === 'number') {
    parts.push(`${q.activeCount}/${q.maxActive} active`);
  }
  return parts.length > 0 ? `<span class="rmt-hub-quota-pill" title="Community upload quota">${escapeHtml(parts.join(' · '))}</span>` : '';
}

function renderCommunityAuthHtml(): string {
  const mode = resolveHubMode(hubHealth);
  if (!remoteLibraryClient.isConfigured() || mode === 'off') return '';
  if (hubUser) {
    return [
      `<span class="rmt-hub-auth-pill"><strong>@${escapeHtml(hubUser.handle)}</strong></span>`,
      formatQuotaBadge(hubUser),
      `<button type="button" class="${communitySubView === 'mine' ? 'rmt-btn-accent' : 'rmt-btn-sec'} rmt-btn-xs" data-action="toggle-my-modules">${communitySubView === 'mine' ? '← Public Catalog' : 'My Modules'}</button>`,
      `<button type="button" class="rmt-btn-sec rmt-btn-xs" data-action="open-account">Account</button>`,
    ].filter(Boolean).join('');
  }
  if (mode === 'read_only') {
    return `<span class="rmt-hub-auth-pill">Read-only mode</span>`;
  }
  const ghOn = hubHealth?.providers ? hubHealth.providers.github : true;
  const ggOn = hubHealth?.providers ? hubHealth.providers.google : true;
  const links: string[] = [];
  if (ghOn) {
    const gh = remoteLibraryClient.getOAuthLoginUrl('github') || '#';
    links.push(`<a class="rmt-link-btn rmt-btn-xs" href="${escapeHtml(gh)}">Sign in: GitHub</a>`);
  }
  if (ggOn) {
    const gg = remoteLibraryClient.getOAuthLoginUrl('google') || '#';
    links.push(`<a class="rmt-link-btn rmt-btn-xs" href="${escapeHtml(gg)}">Google</a>`);
  }
  if (links.length === 0) {
    return `<span class="rmt-hub-auth-pill">Sign-in providers offline</span>`;
  }
  return links.join('');
}

function updateCommunityAuthStrip(): void {
  const el = drawerEl?.querySelector<HTMLElement>('[data-role="hub-auth-strip"]');
  if (el) el.innerHTML = renderCommunityAuthHtml();
}

function openCommunityModuleInSandbox(slug: string, version?: number): void {
  eventBus.emit('hub:openModule', { slug, version });
  if (!docked) {
    closeLibraryBrowser();
  }
}

async function handleToggleStar(cm: HubModuleSummary): Promise<void> {
  const bridge = getPlayerBridge();
  if (isHubReadOnly()) {
    bridge?.notify('Stars are temporarily paused while Community Hub is in read-only mode.', 'info', 3000);
    return;
  }
  if (!hubUser) {
    bridge?.notify('Sign in via the Community bar to star modules.', 'info', 3000);
    return;
  }
  try {
    const res = await remoteLibraryClient.toggleStar(cm.slug, hubUser.csrfToken);
    cm.starsCount = res.starsCount;
    cm.viewerStarred = res.starred;
    if (res.starred) starredSlugs.add(cm.slug);
    else starredSlugs.delete(cm.slug);
    renderGridOnly();
  } catch (e) {
    const desc = describeHubError(e);
    bridge?.notify(`${desc.title}: ${desc.detail}`, 'error', 3800);
  }
}

function handleCopyShareLink(cm: HubModuleSummary): void {
  const ver = isValidVersion(cm.latestVersion) ? cm.latestVersion : 1;
  const url = `${window.location.origin}${window.location.pathname}?m=${encodeURIComponent(cm.slug)}@v${ver}`;
  void navigator.clipboard?.writeText(url).then(
    () => getPlayerBridge()?.notify(`Copied share link for "${cm.title}"`, 'success', 2500),
    () => getPlayerBridge()?.notify(`Share URL: ${url}`, 'info', 5000),
  );
}

function handleCopyLibraryScoreLink(item: LibraryItem): void {
  const url = buildLibraryScoreShareUrl(item);
  void navigator.clipboard?.writeText(url).then(
    () => getPlayerBridge()?.notify(`Copied link: ${url}`, 'success', 2800),
    () => getPlayerBridge()?.notify(`Direct URL: ${url}`, 'info', 5000),
  );
}

function openReportDialog(cm: HubModuleSummary): void {
  const bridge = getPlayerBridge();
  if (isHubReadOnly()) {
    bridge?.notify('Reporting is temporarily paused while Community Hub is in read-only mode.', 'info', 3000);
    return;
  }
  if (!hubUser) {
    bridge?.notify('Sign in via the Community bar to report a module.', 'info', 3000);
    return;
  }
  const activeUser = hubUser;
  const overlay = document.createElement('div');
  overlay.className = 'rmt-modal-backdrop open';
  overlay.innerHTML = `
    <section class="rmt-modal-card" role="dialog" aria-modal="true" aria-label="Report Community Module">
      <div class="rmt-modal-head">
        <h3>Report "${escapeHtml(cm.title)}"</h3>
        <button type="button" class="rmt-close-x" data-close aria-label="Close">×</button>
      </div>
      <div class="rmt-modal-body">
        <p class="rmt-lib-foot-muted" style="margin:0">Reports are anonymous and deduplicated per account and network. Modules are automatically quarantined for review once corroborated by multiple established accounts.</p>
        <label class="rmt-field"><span>Policy Concern</span>
          <select data-r="reason">
            ${ALLOWED_REPORT_REASONS.map((reason) => `<option value="${escapeHtml(reason)}">${escapeHtml(REPORT_REASON_LABELS[reason])}</option>`).join('')}
          </select>
        </label>
        <div class="rmt-pub-status" data-r="status"></div>
      </div>
      <div class="rmt-modal-foot">
        <button type="button" class="rmt-btn-sec" data-close>Cancel</button>
        <button type="button" class="rmt-btn-danger" data-r="submit">Submit Anonymous Report</button>
      </div>
    </section>
  `;
  let unbindStack: (() => void) | null = null;
  const close = () => {
    unbindStack?.();
    unbindStack = null;
    overlay.remove();
  };
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay || (ev.target as HTMLElement).closest('[data-close]')) close();
  });
  const submitBtn = overlay.querySelector<HTMLButtonElement>('[data-r="submit"]')!;
  const statusNode = overlay.querySelector<HTMLElement>('[data-r="status"]')!;
  submitBtn.addEventListener('click', async () => {
    const rawReason = overlay.querySelector<HTMLSelectElement>('[data-r="reason"]')!.value;
    if (!isAllowedReportReason(rawReason)) {
      statusNode.textContent = 'Please select a valid report reason.';
      return;
    }
    const reason: HubReportReason = rawReason;
    submitBtn.disabled = true;
    statusNode.textContent = 'Submitting report…';
    try {
      const res = await remoteLibraryClient.reportModule(cm.slug, reason, activeUser.csrfToken);
      if (res.quarantined) {
        communityEntries = communityEntries.filter((x) => x.slug !== cm.slug);
        if (isOpen) renderGridOnly();
        bridge?.notify('Report recorded — module has been automatically quarantined.', 'success', 3800);
      } else {
        bridge?.notify('Report recorded. Thank you for keeping the Community Hub safe.', 'success', 3500);
      }
      close();
    } catch (e) {
      const desc = describeHubError(e);
      statusNode.textContent = `${desc.title}: ${desc.detail}`;
      submitBtn.disabled = false;
    }
  });
  document.body.appendChild(overlay);
  unbindStack = bindModalStack(overlay, close);
}

function openAccountDialog(): void {
  const bridge = getPlayerBridge();
  if (!hubUser) return;
  const activeUser = hubUser;
  const q = activeUser.quota;
  const quotaText = q && (typeof q.dailyRemaining === 'number' || typeof q.activeCount === 'number')
    ? `Daily uploads remaining: ${q.dailyRemaining ?? '—'}/${q.dailyLimit ?? '—'} · Active published modules: ${q.activeCount ?? '—'}/${q.maxActive ?? '—'}`
    : '';

  const overlay = document.createElement('div');
  overlay.className = 'rmt-modal-backdrop open';
  overlay.innerHTML = `
    <section class="rmt-modal-card" role="dialog" aria-modal="true" aria-label="Community Hub Account">
      <div class="rmt-modal-head">
        <h3>Community Account</h3>
        <button type="button" class="rmt-close-x" data-close aria-label="Close">×</button>
      </div>
      <div class="rmt-modal-body">
        <div class="rmt-preflight-box">
          <div>Musical pseudonym: <strong>@${escapeHtml(activeUser.handle)}</strong></div>
          ${quotaText ? `<div class="rmt-lib-foot-muted" style="margin-top:4px">${escapeHtml(quotaText)}</div>` : ''}
        </div>
        <div class="rmt-preflight-box">
          <strong>Zero-PII Privacy Guarantee</strong>
          <div class="rmt-lib-foot-muted" style="margin-top:4px">RMT Compose stores zero email addresses, zero real names, and zero OAuth profile URLs. Your sign-in provider ID is hashed one-way solely to derive your musical pseudonym <code>@${escapeHtml(activeUser.handle)}</code>.</div>
        </div>
        <div class="rmt-preflight-box" style="border-color:rgba(248,113,113,0.38)">
          <strong>Delete Account &amp; All Published Modules</strong>
          <div class="rmt-lib-foot-muted" style="margin-top:4px">Immediately deletes your pseudonym record, active sessions, stars, and every module you have published to the Community Hub. Note: deleting an account enforces a 24-hour anti-abuse re-upload cooldown on that identity hash.</div>
          <div style="margin-top:8px">
            <button type="button" class="rmt-btn-danger" data-acc="delete">Delete Account &amp; All Published Modules…</button>
          </div>
        </div>
        <div class="rmt-pub-status" data-acc="status"></div>
      </div>
      <div class="rmt-modal-foot">
        <button type="button" class="rmt-btn-sec" data-acc="logout">Sign Out</button>
        <button type="button" class="rmt-btn-sec" data-close>Close</button>
      </div>
    </section>
  `;
  let unbindStack: (() => void) | null = null;
  const close = () => {
    unbindStack?.();
    unbindStack = null;
    overlay.remove();
  };
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay || (ev.target as HTMLElement).closest('[data-close]')) close();
  });
  const statusEl = overlay.querySelector<HTMLElement>('[data-acc="status"]')!;
  const logoutBtn = overlay.querySelector<HTMLButtonElement>('[data-acc="logout"]')!;
  const deleteBtn = overlay.querySelector<HTMLButtonElement>('[data-acc="delete"]')!;

  logoutBtn.addEventListener('click', async () => {
    logoutBtn.disabled = true;
    statusEl.textContent = 'Signing out…';
    try {
      await remoteLibraryClient.logout(activeUser.csrfToken);
      hubUser = null;
      starredSlugs.clear();
      myModulesEntries = [];
      communitySubView = 'catalog';
      close();
      if (isOpen) renderShell();
      bridge?.notify('Signed out of Community Hub.', 'info', 2400);
    } catch (e) {
      const desc = describeHubError(e);
      statusEl.textContent = `${desc.title}: ${desc.detail}`;
      logoutBtn.disabled = false;
    }
  });

  deleteBtn.addEventListener('click', async () => {
    const confirmed = await openConfirmModal({
      title: 'Delete Account & All Published Modules?',
      bodyHtml: `<p style="margin:0;line-height:1.45">Permanently delete <strong>@${escapeHtml(activeUser.handle)}</strong> and remove all of your published CC0 modules from the Community Hub? A <strong>24-hour anti-abuse re-upload cooldown</strong> applies after account deletion. This action cannot be undone.</p>`,
      confirmLabel: 'Permanently Delete Account',
      danger: true,
    });
    if (!confirmed) return;
    deleteBtn.disabled = true;
    logoutBtn.disabled = true;
    statusEl.textContent = 'Deleting account and all published modules…';
    try {
      await remoteLibraryClient.deleteAccount(activeUser.csrfToken);
      hubUser = null;
      starredSlugs.clear();
      myModulesEntries = [];
      communitySubView = 'catalog';
      close();
      if (isOpen) {
        renderShell();
        void refreshCommunityEntries({ append: false });
      }
      bridge?.notify('Account and all published modules permanently deleted.', 'success', 4200);
    } catch (e) {
      const desc = describeHubError(e);
      statusEl.textContent = `${desc.title}: ${desc.detail}`;
      deleteBtn.disabled = false;
      logoutBtn.disabled = false;
    }
  });

  document.body.appendChild(overlay);
  unbindStack = bindModalStack(overlay, close);
}

async function handleDeleteMyModule(item: HubModuleSummary): Promise<void> {
  if (!hubUser) return;
  const activeUser = hubUser;
  const confirmed = await openConfirmModal({
    title: 'Delete Published Module?',
    bodyHtml: `<p style="margin:0;line-height:1.45">Permanently remove <strong>${escapeHtml(item.title)}</strong> (<code>${escapeHtml(item.slug)}</code>) from the Community Hub?</p>`,
    confirmLabel: 'Delete Module',
    danger: true,
  });
  if (!confirmed) return;
  try {
    await remoteLibraryClient.deleteModule(item.slug, activeUser.csrfToken);
    myModulesEntries = myModulesEntries.filter((x) => x.slug !== item.slug);
    communityEntries = communityEntries.filter((x) => x.slug !== item.slug);
    if (hubUser?.quota && typeof hubUser.quota.activeCount === 'number') {
      hubUser.quota.activeCount = Math.max(0, hubUser.quota.activeCount - 1);
    }
    if (isOpen) {
      updateCommunityAuthStrip();
      renderGridOnly();
    }
    getPlayerBridge()?.notify(`Deleted "${item.title}" from Community Hub.`, 'success', 3000);
  } catch (e) {
    const desc = describeHubError(e);
    getPlayerBridge()?.notify(`${desc.title}: ${desc.detail}`, 'error', 4000);
  }
}

function renderMyModulesHtml(): string {
  if (myModulesStatus === 'loading') {
    return `<div class="rmt-lib-empty">Loading your published modules…</div>`;
  }
  if (myModulesStatus === 'error') {
    return `
      <div class="rmt-lib-empty">
        <strong>${escapeHtml(myModulesError)}</strong>
        <div style="margin-top:10px"><button type="button" class="rmt-btn-sec" data-action="refresh-my-modules">Retry</button></div>
      </div>
    `;
  }
  if (myModulesEntries.length === 0) {
    return `
      <div class="rmt-lib-empty">
        <strong>You have not published any community modules yet.</strong>
        <p>Compose a piece or ratio module in your workspace and click <strong>Publish Piece…</strong> to share it under CC0-1.0.</p>
      </div>
    `;
  }
  const playingId = getAuditioningId();
  return `
    <div class="rmt-my-modules-list">
      ${myModulesEntries.map((item) => {
        const ver = isValidVersion(item.latestVersion) ? item.latestVersion : 1;
        const audId = `myhub:${item.slug}@v${ver}`;
        const playing = playingId === audId;
        const allowedTags = filterAllowedPublicTags(item.tags);
        const isPublished = item.status === 'published';
        const statusLabel = item.status === 'quarantined' ? 'quarantined' : 'published';
        const durText = formatDurationBadge(item.stats?.durationSec);
        const maxPoly = Number(item.stats?.maxPolyphony) || 1;
        const privateLabel = typeof item.privateTitle === 'string' && item.privateTitle.trim()
          ? item.privateTitle.trim()
          : '';
        const privateNotes = typeof item.privateNotes === 'string' && item.privateNotes.trim()
          ? item.privateNotes.trim()
          : '';
        return `
          <div class="rmt-my-mod-card">
            <div class="rmt-comm-wheel-wrap">${renderRatioWheelSvg(item.stats?.pitchClassesCents, 'rgba(56,189,248,0.88)')}</div>
            <div class="rmt-my-mod-body">
              <div class="rmt-my-mod-head">
                <strong>${escapeHtml(item.title)}</strong>
                <span class="rmt-drift-pill ${isPublished ? 'ok' : 'warn'}">${escapeHtml(statusLabel)}</span>
                <span class="rmt-lib-card-badge">CC0</span>
                <span class="rmt-lib-card-badge">v${ver}</span>
              </div>
              <div class="rmt-comm-stats-line">${escapeHtml(durText)} · ${Number(item.noteCount) || 0} notes · ${maxPoly}v poly · ★ ${Number(item.starsCount) || 0}</div>
              ${allowedTags.length > 0 ? `<div class="rmt-comm-tags">${allowedTags.map((t) => `<span class="rmt-comm-tag">${escapeHtml(t)}</span>`).join('')}</div>` : ''}
              ${(privateLabel || privateNotes) ? `
                <div class="rmt-private-note-box">
                  <span class="rmt-private-pill">Private to you</span>
                  <span>${escapeHtml(privateLabel)}${privateLabel && privateNotes ? ' — ' : ''}${escapeHtml(privateNotes)}</span>
                </div>
              ` : ''}
            </div>
            <div class="rmt-my-mod-actions">
              <button type="button" class="rmt-btn-sec rmt-btn-xs" data-my-audition="${escapeHtml(item.slug)}" data-my-ver="${ver}">${playing ? '■ Stop' : '▶ Audition'}</button>
              <button type="button" class="rmt-btn-sec rmt-btn-xs" data-my-preview="${escapeHtml(item.slug)}" data-my-ver="${ver}">Preview Sandbox</button>
              <button type="button" class="rmt-btn-sec rmt-btn-xs" data-my-share="${escapeHtml(item.slug)}" data-my-ver="${ver}" ${isPublished ? '' : 'disabled title="Quarantined modules cannot be shared publicly"'}>Share /?m= Link</button>
              <button type="button" class="rmt-btn-danger rmt-btn-xs" data-my-delete="${escapeHtml(item.slug)}">Delete</button>
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function getAnchorHz(): number {
  const bridge = getPlayerBridge();
  const sel = bridge?.getSelectedNote();
  const mod = bridge?.getModule();
  const selF = sel?.hasExpression('frequency') ? sel.getVariable('frequency')?.valueOf() : null;
  if (selF && Number.isFinite(selF) && selF > 20) return selF;
  const baseF = mod?.baseNote?.getVariable('frequency')?.valueOf();
  return baseF && Number.isFinite(baseF) && baseF > 20 ? baseF : 263;
}

function getTargetLabel(): string {
  const bridge = getPlayerBridge();
  const sel = bridge?.getSelectedNote();
  if (!sel || sel.id === 0) return 'BaseNote';
  return `Note [${sel.id}]`;
}

function buildCards(tabOverride?: BrowserTab): UnifiedCard[] {
  const tab = tabOverride ?? activeTab;
  const cards: UnifiedCard[] = [];
  const tShort = TUNING_SHORT[tuning];

  if (tab === 'all' || tab === 'intervals') {
    for (const iv of INTERVAL_CATALOG) {
      const disp = formatIntervalRatio(iv, direction);
      const arrow = direction === 'down' ? '↓' : '↑';
      const signC = iv.nearest12Tet.offsetCents >= 0 ? '+' : '';
      cards.push({
        id: iv.id,
        pinId: `pin:${iv.id}:${direction}`,
        kind: 'interval',
        title: iv.name,
        subtitle: `${disp} ${arrow} · ${iv.cents.toFixed(1)}¢ (${iv.nearest12Tet.label} ${signC}${iv.nearest12Tet.offsetCents}¢)`,
        badge: iv.primeLimit != null ? `${iv.primeLimit}L` : iv.systems[0]?.toUpperCase() || 'ET',
        accent: iv.color,
        searchText: `${iv.name} ${iv.ratio} ${disp} ${iv.cents} ${iv.nearest12Tet.label} ${iv.family} ${iv.stepClass} ${iv.quality} ${iv.tags.join(' ')}`.toLowerCase(),
        cents: iv.cents,
        tenney: iv.tenneyHeight ?? 99,
        primeLimit: iv.primeLimit,
        stepClass: iv.stepClass,
        quality: iv.quality,
        systems: iv.systems,
        note: iv.kind === 'rational'
          ? `Prime limit: ${iv.primeLimit} · Odd limit: ${iv.oddLimit} · Tenney height: ${iv.tenneyHeight?.toFixed(2)} · Polarity: ${iv.polarity} · Systems: ${iv.systems.join(', ') || 'general'}`
          : `Exact symbolic irrational step ${iv.exprUp} (descending: ${iv.exprDown}).`,
        interval: iv,
      });
    }
  }

  if (tab === 'all' || tab === 'chords') {
    for (const ch of CHORD_SHAPES) {
      const ratioLabel = colonRatioForChord(ch, tuning);
      cards.push({
        id: `ch:${ch.id}`,
        pinId: `pin:ch:${ch.id}:${tuning}:${voicing}:${inversion}`,
        kind: 'chord',
        title: ch.name,
        subtitle: ratioLabel,
        badge: tShort,
        accent: 'rgba(63,185,80,0.82)',
        searchText: `${ch.name} ${ch.symbol} ${ratioLabel} ${ch.category} ${ch.tags.join(' ')}`.toLowerCase(),
        category: ch.category,
        note: `${ch.ji5.length} voices · Category: ${ch.category} · Symbol: ${ch.symbol || 'maj'}`,
        chord: ch,
      });
    }
  }

  if (tab === 'all' || tab === 'progressions') {
    for (const pr of PROGRESSION_CATALOG) {
      const cmShort = commaMode === 'pure-chain' ? '·P' : '';
      cards.push({
        id: `pr:${pr.id}`,
        pinId: `pin:pr:${pr.id}:${tuning}:${commaMode}:${voicing}`,
        kind: 'progression',
        title: pr.name,
        subtitle: pr.numerals,
        badge: `${tShort}${cmShort}`,
        accent: pr.resolution === 'open-approach' ? 'rgba(219,104,209,0.82)' : 'rgba(155,109,255,0.82)',
        searchText: `${pr.name} ${pr.numerals} ${pr.category} ${pr.mode} ${pr.resolution} ${pr.tags.join(' ')} ${pr.note}`.toLowerCase(),
        category: pr.category,
        mode: pr.mode,
        resolution: pr.resolution,
        note: pr.note,
        progression: pr,
      });
    }
  }

  if (tab === 'all' || tab === 'melodies' || tab === 'scale-systems' || tab === 'custom') {
    for (const sh of shippedEntries) {
      if (tab !== 'all' && sh.section !== tab) continue;
      cards.push({
        id: sh.id,
        pinId: `pin:${sh.id}`,
        kind: 'shipped',
        title: sh.name,
        subtitle: sh.section === 'custom' ? 'Shipped piece' : sh.section,
        badge: sh.section === 'scale-systems' ? 'SCL' : (sh.section === 'custom' ? 'FULL' : 'MEL'),
        accent: 'rgba(242,167,27,0.8)',
        searchText: `${sh.name} ${sh.section} ${sh.tags.join(' ')}`.toLowerCase(),
        shipped: sh,
      });
    }
  }

  if (tab === 'local') {
    for (const loc of localEntries) {
      cards.push({
        id: loc.id,
        pinId: `pin:${loc.id}`,
        kind: 'local',
        title: loc.name,
        subtitle: `${loc.noteCount} notes · ${loc.kind}`,
        badge: 'MY',
        accent: 'rgba(45,212,191,0.85)',
        searchText: `${loc.name} ${loc.description} ${loc.tags.join(' ')}`.toLowerCase(),
        note: loc.description || 'Saved in your browser library (IndexedDB).',
        local: loc,
      });
    }
  }

  if (tab === 'community' && communitySubView === 'catalog' && communityStatus === 'ready') {
    for (const cm of communityEntries) {
      if (!isValidCommunitySummary(cm)) continue;
      const ver = cm.latestVersion;
      const author = cm.authorHandle || 'unknown';
      const allowedTags = filterAllowedPublicTags(cm.tags);
      const durText = formatDurationBadge(cm.stats?.durationSec);
      const noteCount = Number(cm.noteCount) || 0;
      const maxPoly = Number(cm.stats?.maxPolyphony) || 1;
      const starsCount = Number(cm.starsCount) || 0;
      const safeKind = isAllowedPublicKind(cm.kind) ? cm.kind : 'module';
      cards.push({
        id: `hub:${cm.slug}@v${ver}`,
        pinId: `pin:hub:${cm.slug}@v${ver}`,
        kind: 'community',
        title: cm.title,
        subtitle: `@${author} · ${durText} · ${noteCount} notes · ${maxPoly}v · ★ ${starsCount}`,
        badge: 'CC0',
        accent: 'rgba(56,189,248,0.85)',
        searchText: `${cm.title} ${author} ${safeKind} ${allowedTags.join(' ')}`.toLowerCase(),
        note: `${KIND_LABELS[safeKind]} · ${PUBLIC_HUB_LICENSE} · ${durText} · ${noteCount} notes · peak polyphony ${maxPoly}`,
        community: cm,
      });
    }
  }

  return cards;
}

function normalizeSearchDash(raw: string): string {
  return raw.toLowerCase().replace(/\s*[–—−-]\s*/g, '-');
}

function filterAndSort(cards: UnifiedCard[]): UnifiedCard[] {
  const q = normalizeSearchDash(searchQuery.trim());
  const rangeMatch = q.match(/^(\d+(?:\.\d+)?)\s*(?:\.\.|-)\s*(\d+(?:\.\d+)?)c?$/);
  const approxCentsMatch = !rangeMatch ? q.match(/^~?(\d+(?:\.\d+)?)c$/) : null;
  const terms = (!rangeMatch && !approxCentsMatch && q) ? q.split(/\s+/).filter(Boolean) : [];

  const filtered = cards.filter((c) => {
    if (rangeMatch) {
      if (c.cents == null) return false;
      const lo = Number(rangeMatch[1]);
      const hi = Number(rangeMatch[2]);
      if (c.cents < Math.min(lo, hi) || c.cents > Math.max(lo, hi)) return false;
    } else if (approxCentsMatch) {
      if (c.cents == null) return false;
      const target = Number(approxCentsMatch[1]);
      if (Math.abs(c.cents - target) > 18) return false;
    } else if (terms.length > 0) {
      const hay = normalizeSearchDash(c.searchText);
      for (const t of terms) {
        if (!hay.includes(t)) return false;
      }
    }
    if (activeTab === 'intervals') {
      if (facetLimit !== 'all') {
        if (facetLimit === 'equal' && c.primeLimit !== null) return false;
        else if (facetLimit === '17+' && (c.primeLimit == null || c.primeLimit < 17)) return false;
        else if (facetLimit !== 'equal' && facetLimit !== '17+' && String(c.primeLimit) !== facetLimit) return false;
      }
      if (facetStep !== 'all' && c.stepClass !== facetStep) return false;
      if (facetQuality !== 'all' && c.quality !== facetQuality) return false;
      if (facetSystem !== 'all' && !c.systems?.includes(facetSystem)) return false;
    } else if (activeTab === 'chords' || activeTab === 'progressions') {
      if (facetCategory !== 'all' && c.category !== facetCategory) return false;
      if (activeTab === 'progressions' && facetResolution !== 'all' && c.resolution !== facetResolution) return false;
    }
    return true;
  });

  if (sortBy === 'name') {
    filtered.sort((a, b) => a.title.localeCompare(b.title));
  } else if (sortBy === 'cents-asc') {
    filtered.sort((a, b) => (a.cents ?? 9999) - (b.cents ?? 9999));
  } else if (sortBy === 'cents-desc') {
    filtered.sort((a, b) => (b.cents ?? -1) - (a.cents ?? -1));
  } else if (sortBy === 'tenney') {
    filtered.sort((a, b) => (a.tenney ?? 999) - (b.tenney ?? 999));
  } else if (sortBy === 'limit') {
    filtered.sort((a, b) => (a.primeLimit ?? 999) - (b.primeLimit ?? 999) || (a.tenney ?? 999) - (b.tenney ?? 999));
  } else if (sortBy === 'recent') {
    const rec = loadRecentIds();
    const rank = new Map(rec.map((id, i) => [id, i]));
    filtered.sort((a, b) => (rank.get(a.id) ?? 99999) - (rank.get(b.id) ?? 99999));
  } else if (q && !rangeMatch && !approxCentsMatch) {
    // Boost exact ratio/title/numeral hits above incidental substring matches (e.g. "7/4" before "27/40").
    const score = (c: UnifiedCard): number => {
      const ivRatio = c.interval ? c.interval.ratio.toLowerCase() : '';
      const ivFlip = c.interval ? formatIntervalRatio(c.interval, 'down').toLowerCase() : '';
      const ttl = c.title.toLowerCase();
      if (ivRatio === q || ivFlip === q || ttl === q) return 0;
      if (ttl.startsWith(q) || c.subtitle.toLowerCase().startsWith(q)) return 1;
      if (c.progression?.numerals.toLowerCase() === q) return 0;
      return 2;
    };
    filtered.sort((a, b) => score(a) - score(b));
  }
  return filtered;
}

async function compileCardScore(card: UnifiedCard): Promise<{ score: InputScore; detailExtra?: string; driftText?: string } | null> {
  if (card.interval) {
    return { score: compileIntervalScore(card.interval, direction) };
  }
  if (card.chord) {
    const res = compileChordScore(card.chord, { tuning, voicing, inversion, beatScale });
    return {
      score: res.score,
      detailExtra: `Ratio: ${res.ratioLabel}${res.isMicrotonalFallback ? ' (native microtonal — kept exact)' : ''}`,
    };
  }
  if (card.progression) {
    const res = compileProgressionScore(card.progression, { tuning, commaMode, voicing, beatScale });
    const closesOnTonic = card.progression.resolution === 'closed'
      && card.progression.steps[card.progression.steps.length - 1]?.d === '1';
    const driftText = res.driftRatio
      ? `Comma drift: ${res.driftRatio} (${res.driftCents >= 0 ? '+' : ''}${res.driftCents}¢)`
      : (tuning === 'tet-12'
        ? 'Exact irrational 2^(k/12)'
        : (closesOnTonic ? 'Return locked: 1/1 (0¢ drift)' : (commaMode === 'pure-chain' ? 'Pure chain (0¢ offset)' : 'Tonic-anchored')));
    return {
      score: res.score,
      detailExtra: `Roots: ${res.rootChainLabels.join(' → ')}`,
      driftText,
    };
  }
  if (card.shipped) {
    if (!isSafeRelativeAssetPath(card.shipped.file)) {
      throw new Error(`Blocked unsafe module path for "${card.title}".`);
    }
    let cached = shippedScoreCache.get(card.shipped.file);
    if (!cached) {
      const resp = await fetch(`/modules/${card.shipped.file.split('/').map(encodeURIComponent).join('/')}`);
      if (!resp.ok) return null;
      try {
        cached = (await resp.json()) as InputScore;
      } catch {
        throw new Error(`Module file "${card.title}" is not valid JSON.`);
      }
      shippedScoreCache.set(card.shipped.file, cached);
    }
    return { score: cached };
  }
  if (card.local) {
    return { score: card.local.score };
  }
  if (card.community) {
    const loaded = await remoteLibraryClient.getModuleVersion(card.community.slug, card.community.latestVersion);
    return { score: loaded.score };
  }
  return null;
}

function toPinTile(card: UnifiedCard): PinnedTile {
  if (card.interval) {
    return {
      id: card.pinId,
      kind: 'interval',
      refId: card.interval.id,
      label: card.interval.nearest12Tet.label,
      badge: `${formatIntervalRatio(card.interval, direction)} ${direction === 'down' ? '↓' : '↑'}`,
      accent: card.accent,
      params: { direction },
    };
  }
  if (card.chord) {
    return {
      id: card.pinId,
      kind: 'chord',
      refId: card.chord.id,
      label: card.chord.name.slice(0, 12),
      badge: TUNING_SHORT[tuning],
      accent: card.accent,
      params: { tuning, voicing, inversion, beatScale },
    };
  }
  if (card.progression) {
    return {
      id: card.pinId,
      kind: 'progression',
      refId: card.progression.id,
      label: card.progression.numerals.length <= 16 ? card.progression.numerals : card.progression.name.slice(0, 14),
      badge: `${TUNING_SHORT[tuning]}${commaMode === 'pure-chain' ? '·P' : ''}`,
      accent: card.accent,
      params: { tuning, commaMode, voicing, beatScale },
    };
  }
  if (card.shipped) {
    return {
      id: card.pinId,
      kind: 'shipped',
      refId: card.shipped.file,
      label: card.shipped.name.slice(0, 14),
      badge: card.badge,
      accent: card.accent,
    };
  }
  if (card.local) {
    return {
      id: card.pinId,
      kind: 'local',
      refId: card.local.id,
      label: card.local.name.slice(0, 14),
      badge: 'MY',
      accent: card.accent,
    };
  }
  return {
    id: card.pinId,
    kind: 'community',
    refId: `${card.community!.slug}@v${card.community!.latestVersion}`,
    label: card.community!.title.slice(0, 14),
    badge: `v${card.community!.latestVersion}`,
    accent: card.accent,
    communitySha256: card.community!.sha256,
  };
}

async function insertCard(card: UnifiedCard): Promise<void> {
  const bridge = getPlayerBridge();
  if (!bridge) return;
  if (bridge.getSandboxState() !== null) {
    bridge.notify('Sandbox preview is read-only — Copy into My Workspace to edit.', 'info', 2600);
    return;
  }
  try {
    const compiled = await compileCardScore(card);
    if (!compiled) {
      bridge.notify('Could not load module data.', 'error');
      return;
    }
    recordRecentItem(card.id);
    const sel = bridge.getSelectedNote();
    const targetId = sel ? sel.id : 0;
    const mode = menuBar.getModuleDropMode();
    await bridge.importModuleAtTarget({
      targetNoteId: targetId,
      moduleData: compiled.score,
      mode,
      pitchAnchor,
      omitFinalRoot,
      label: card.title,
    });
    if (!docked && window.innerWidth <= 900) {
      closeLibraryBrowser();
    }
  } catch (e) {
    bridge.notify(e instanceof Error ? e.message : 'Insert failed.', 'error');
  }
}

async function safeAuditionCard(card: UnifiedCard): Promise<void> {
  try {
    const compiled = await compileCardScore(card);
    if (!compiled) {
      getPlayerBridge()?.notify(`Could not load "${card.title}" for audition.`, 'error');
      return;
    }
    await auditionScore(card.id, compiled.score, getAnchorHz());
  } catch (e) {
    getPlayerBridge()?.notify(e instanceof Error ? e.message : `Audition blocked for "${card.title}".`, 'error');
  }
}

async function openCardAsPiece(card: UnifiedCard): Promise<void> {
  const bridge = getPlayerBridge();
  if (!bridge) return;
  if (card.community) {
    openCommunityModuleInSandbox(card.community.slug, card.community.latestVersion);
    return;
  }
  try {
    const compiled = await compileCardScore(card);
    if (!compiled) return;
    const existingNotes = bridge.getModule()?.notes ?? {};
    const existingCount = Object.keys(existingNotes).filter((k) => Number(k) !== 0).length;
    const inSandbox = bridge.getSandboxState() !== null;
    if (inSandbox || existingCount > 0) {
      const ok = await openConfirmModal({
        title: 'Open Piece in Workspace?',
        bodyHtml: `<p style="margin:0;line-height:1.45">Replace your current workspace piece with <strong>${escapeHtml(card.title)}</strong>? Undo remains available during this session.</p>`,
        confirmLabel: 'Open Piece',
      });
      if (!ok) return;
    }
    recordRecentItem(card.id);
    await bridge.loadScoreObject(compiled.score, card.title);
    closeLibraryBrowser();
  } catch (e) {
    bridge.notify(e instanceof Error ? e.message : 'Open failed.', 'error');
  }
}

function renderParamsStrip(): string {
  const showDir = activeTab === 'intervals';
  const showHarm = activeTab === 'chords' || activeTab === 'progressions' || activeTab === 'all';
  const showComma = activeTab === 'progressions' || activeTab === 'all';
  const showInv = activeTab === 'chords';
  const mode = menuBar.getModuleDropMode();
  return `
    <div class="rmt-lib-params">
      ${showDir ? `
        <div class="rmt-seg">
          <button type="button" data-dir="up" class="${direction === 'up' ? 'active' : ''}">↑ Ascending</button>
          <button type="button" data-dir="down" class="${direction === 'down' ? 'active' : ''}">↓ Descending</button>
        </div>
      ` : ''}
      ${showHarm ? `
        <div class="rmt-seg" title="Tuning realization compiled into exact RMT expressions">
          <button type="button" data-tuning="ji-5" class="${tuning === 'ji-5' ? 'active' : ''}">5-Limit JI</button>
          <button type="button" data-tuning="ji-7" class="${tuning === 'ji-7' ? 'active' : ''}">7-Limit</button>
          <button type="button" data-tuning="pyth-3" class="${tuning === 'pyth-3' ? 'active' : ''}">Pythagorean</button>
          <button type="button" data-tuning="tet-12" class="${tuning === 'tet-12' ? 'active' : ''}">12-TET 2^(k/12)</button>
        </div>
      ` : ''}
      ${showComma && tuning !== 'tet-12' ? `
        <div class="rmt-seg" title="How progression roots handle harmonic commas">
          <button type="button" data-comma="tonic-anchored" class="${commaMode === 'tonic-anchored' ? 'active' : ''}">Tonic-locked</button>
          <button type="button" data-comma="pure-chain" class="${commaMode === 'pure-chain' ? 'active' : ''}">Pure chain</button>
        </div>
      ` : ''}
      ${showHarm ? `
        <select class="rmt-lib-select" data-role="voicing" aria-label="Voicing style">
          <option value="voice-led" ${voicing === 'voice-led' ? 'selected' : ''}>Voice-led</option>
          <option value="close" ${voicing === 'close' ? 'selected' : ''}>Close</option>
          <option value="drop-2" ${voicing === 'drop-2' ? 'selected' : ''}>Drop-2</option>
          <option value="bass-triad" ${voicing === 'bass-triad' ? 'selected' : ''}>Bass + Triad</option>
        </select>
        <select class="rmt-lib-select" data-role="beatScale" aria-label="Chord length">
          <option value="0.5" ${beatScale === 0.5 ? 'selected' : ''}>×½ speed</option>
          <option value="1" ${beatScale === 1 ? 'selected' : ''}>×1 beats</option>
          <option value="2" ${beatScale === 2 ? 'selected' : ''}>×2 slow</option>
        </select>
      ` : ''}
      ${showInv ? `
        <select class="rmt-lib-select" data-role="inversion" aria-label="Chord inversion">
          <option value="0" ${inversion === 0 ? 'selected' : ''}>Root pos</option>
          <option value="1" ${inversion === 1 ? 'selected' : ''}>1st inv</option>
          <option value="2" ${inversion === 2 ? 'selected' : ''}>2nd inv</option>
          <option value="3" ${inversion === 3 ? 'selected' : ''}>3rd inv</option>
        </select>
      ` : ''}
      <div class="rmt-seg rmt-lib-dropseg" title="Where inserted modules land relative to target note">
        ${DROP_MODES.map((m) => `<button type="button" data-dropmode="${m.id}" title="${escapeHtml(m.tip)}" class="${mode === m.id ? 'active' : ''}">${escapeHtml(m.short)}</button>`).join('')}
      </div>
      ${mode === 'land-on' ? `
        <label class="rmt-lib-inline-check" title="Omit the final chord root when landing on an existing target note">
          <input type="checkbox" data-role="omit-root" ${omitFinalRoot ? 'checked' : ''}>
          <span>Omit final root</span>
        </label>
      ` : ''}
    </div>
  `;
}

function renderFacetsStrip(): string {
  if (activeTab === 'intervals') {
    const limits = ['all', '2', '3', '5', '7', '11', '13', '17+', 'equal'];
    const steps = ['all', 'comma', 'micro', '2nd', '3rd', '4th', 'tritone', '5th', '6th', '7th', 'octave', 'compound'];
    const systems = ['all', '5-limit-ji', '7-limit-ji', 'pythagorean', 'indian-22-shruti', 'partch-43', 'maqam', 'bohlen-pierce', '12-tet', '19-tet', '24-tet', '31-tet', '53-tet'];
    return `
      <div class="rmt-lib-facets">
        <div class="rmt-chip-row">
          <span class="rmt-facet-lbl">Limit:</span>
          ${limits.map((l) => `<button type="button" class="rmt-chip ${facetLimit === l ? 'active' : ''}" data-flimit="${l}">${l === 'all' ? 'All' : (l === 'equal' ? 'ET' : `${l}-lim`)}</button>`).join('')}
        </div>
        <div class="rmt-chip-row">
          <span class="rmt-facet-lbl">Size:</span>
          ${steps.map((s) => `<button type="button" class="rmt-chip ${facetStep === s ? 'active' : ''}" data-fstep="${s}">${s}</button>`).join('')}
          <select class="rmt-lib-select" data-role="fsystem" aria-label="Tuning system">
            ${systems.map((sy) => `<option value="${sy}" ${facetSystem === sy ? 'selected' : ''}>${sy === 'all' ? 'Any tradition/system' : sy}</option>`).join('')}
          </select>
        </div>
      </div>
    `;
  }
  if (activeTab === 'progressions') {
    const cats = [
      ['all', 'All (118)'],
      ['cadence', 'Cadences'],
      ['classical', 'Classical & Galant'],
      ['pop-rock', 'Pop / Rock / EDM'],
      ['jazz-blues', 'Jazz / Blues / Soul'],
      ['jpop-city', 'J-Pop / City Pop'],
      ['film-epic', 'Film & Mediants'],
      ['modal-microtonal', 'Modal & Microtonal'],
    ];
    const res = [['all', 'Any ending'], ['closed', 'Closed (→I)'], ['open-approach', 'Open approach'], ['loop', 'Loop'], ['modulating', 'Modulating']];
    return `
      <div class="rmt-lib-facets">
        <div class="rmt-chip-row">
          ${cats.map(([id, label]) => `<button type="button" class="rmt-chip ${facetCategory === id ? 'active' : ''}" data-fcat="${id}">${escapeHtml(label)}</button>`).join('')}
          <select class="rmt-lib-select" data-role="fres" aria-label="Resolution type">
            ${res.map(([id, label]) => `<option value="${id}" ${facetResolution === id ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}
          </select>
        </div>
      </div>
    `;
  }
  if (activeTab === 'chords') {
    const cats = [
      ['all', 'All (60)'],
      ['triad', 'Triads'],
      ['sixth-add', '6ths & Adds'],
      ['seventh', 'Sevenths'],
      ['extended', 'Extended (9/11/13)'],
      ['altered', 'Altered & Aug 6th'],
      ['quartal-micro', 'Quartal / Micro / RMT'],
    ];
    return `
      <div class="rmt-lib-facets">
        <div class="rmt-chip-row">
          ${cats.map(([id, label]) => `<button type="button" class="rmt-chip ${facetCategory === id ? 'active' : ''}" data-fcat="${id}">${escapeHtml(label)}</button>`).join('')}
        </div>
      </div>
    `;
  }
  if (activeTab === 'local') {
    return `
      <div class="rmt-lib-facets rmt-lib-local-bar">
        <button type="button" class="rmt-btn-accent" data-action="save-current">+ Save Current Piece / Module</button>
        <button type="button" class="rmt-btn-sec" data-action="upload-local">Upload JSON Safely…</button>
        <button type="button" class="rmt-btn-sec" data-action="open-publish">Publish to Community…</button>
        <span class="rmt-user-source-tag" title="Stored locally in your browser IndexedDB">Device-Local User Uploads</span>
        <input type="file" accept=".json,application/json" data-role="local-file-input" style="display:none">
      </div>
    `;
  }
  if (activeTab === 'community') {
    const mode = resolveHubMode(hubHealth);
    const readOnly = mode === 'read_only';
    const isOff = !remoteLibraryClient.isConfigured() || communityStatus === 'off' || mode === 'off';
    const customOverride = hasCustomHubApiOverride();
    if (isOff) {
      return customOverride ? `
        <div class="rmt-lib-facets rmt-lib-local-bar">
          <button type="button" class="rmt-btn-sec rmt-btn-xs" data-action="reset-hub-url" title="Clear custom hub URL override">Reset Custom Hub URL ×</button>
          <button type="button" class="rmt-btn-sec rmt-btn-xs" data-action="refresh-hub">Retry Connection</button>
        </div>
      ` : '';
    }
    return `
      <div class="rmt-lib-facets rmt-lib-local-bar">
        <button type="button" class="rmt-btn-accent" data-action="open-publish" ${readOnly ? 'disabled title="Uploads are temporarily paused in read-only mode"' : ''}>Publish Piece…</button>
        ${communitySubView === 'catalog' ? `
          <div class="rmt-seg" title="Community catalog sort order">
            <button type="button" data-comm-sort="popular" class="${communitySort === 'popular' ? 'active' : ''}">★ Popular</button>
            <button type="button" data-comm-sort="newest" class="${communitySort === 'newest' ? 'active' : ''}">Newest</button>
          </div>
          <select class="rmt-lib-select" data-role="comm-kind" aria-label="Filter community modules by kind">
            <option value="all" ${communityKindFilter === 'all' ? 'selected' : ''}>All kinds</option>
            ${ALLOWED_PUBLIC_KINDS.map((k) => `<option value="${k}" ${communityKindFilter === k ? 'selected' : ''}>${escapeHtml(KIND_LABELS[k])}</option>`).join('')}
          </select>
          <select class="rmt-lib-select" data-role="comm-tag" aria-label="Filter community modules by tag">
            <option value="all" ${communityTagFilter === 'all' ? 'selected' : ''}>Any tag</option>
            <optgroup label="Tuning">
              ${PUBLIC_TAG_GROUPS.tuning.map((t) => `<option value="${t}" ${communityTagFilter === t ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
            </optgroup>
            <optgroup label="Texture">
              ${PUBLIC_TAG_GROUPS.texture.map((t) => `<option value="${t}" ${communityTagFilter === t ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
            </optgroup>
            <optgroup label="Form">
              ${PUBLIC_TAG_GROUPS.form.map((t) => `<option value="${t}" ${communityTagFilter === t ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
            </optgroup>
          </select>
        ` : `<span class="rmt-facet-lbl">Viewing Your Published Modules</span>`}
        <button type="button" class="rmt-btn-sec rmt-btn-xs" data-action="refresh-hub">Refresh</button>
        ${customOverride ? '<button type="button" class="rmt-btn-sec rmt-btn-xs" data-action="reset-hub-url" title="Clear local hub URL override">Custom hub ×</button>' : ''}
        <span class="rmt-hub-auth-strip" data-role="hub-auth-strip">${renderCommunityAuthHtml()}</span>
      </div>
      <div class="rmt-user-content-notice" role="note">
        <strong>User-Submitted Public Uploads (Unmoderated · CC0)</strong> — Automated acoustic &amp; safety checks only; modules open in an isolated Read-Only Sandbox so your piece stays untouched.
      </div>
      ${readOnly ? `<div class="rmt-hub-mode-banner" role="status">Read-only mode: browsing and sandbox preview are active; new uploads, stars, and reports are temporarily paused.</div>` : ''}
    `;
  }
  return '';
}

function renderCommunityCardHtml(c: UnifiedCard, playingId: string | null): string {
  const cm = c.community!;
  const playing = playingId === c.id;
  const sel = selectedCardId === c.id;
  const readOnly = isHubReadOnly();
  const starred = starredSlugs.has(cm.slug);
  const allowedTags = filterAllowedPublicTags(cm.tags);
  const durText = formatDurationBadge(cm.stats?.durationSec);
  const noteCount = Number(cm.noteCount) || 0;
  const maxPoly = Number(cm.stats?.maxPolyphony) || 1;
  const starsCount = Number(cm.starsCount) || 0;
  return `
    <div class="rmt-lib-card rmt-comm-card ${sel ? 'selected' : ''}" data-card-id="${escapeHtml(c.id)}" tabindex="0" style="--card-accent:${escapeHtml(safeCssAccent(c.accent))}">
      <div class="rmt-comm-card-main">
        <div class="rmt-comm-wheel-wrap">${renderRatioWheelSvg(cm.stats?.pitchClassesCents, c.accent)}</div>
        <div class="rmt-comm-card-meta">
          <div class="rmt-lib-card-top">
            <div class="rmt-comm-badges">
              <span class="rmt-lib-card-badge">CC0</span>
              <span class="rmt-comm-author">@${escapeHtml(cm.authorHandle)}</span>
            </div>
            <span class="rmt-comm-stars" title="${starsCount} star${starsCount === 1 ? '' : 's'}">★ ${starsCount}</span>
          </div>
          <div class="rmt-lib-card-title">${escapeHtml(cm.title)}</div>
          <div class="rmt-comm-stats-line">${escapeHtml(durText)} · ${noteCount} notes · ${maxPoly}v poly</div>
        </div>
      </div>
      ${allowedTags.length > 0 ? `<div class="rmt-comm-tags">${allowedTags.map((t) => `<span class="rmt-comm-tag">${escapeHtml(t)}</span>`).join('')}</div>` : ''}
      <div class="rmt-comm-card-actions">
        <button type="button" class="rmt-btn-accent rmt-btn-xs" data-act="preview" title="Open in zero-write Read-Only Sandbox Preview">Preview</button>
        <button type="button" class="rmt-mini-btn ${playing ? 'playing' : ''}" data-act="play" title="Isolated safe audition" aria-label="Audition ${escapeHtml(cm.title)}">${playing ? '■' : '▶'}</button>
        <button type="button" class="rmt-mini-btn ${starred ? 'pinned' : ''}" data-act="star" ${readOnly ? 'disabled title="Stars paused in read-only mode"' : `title="${starred ? 'Remove star' : 'Star module'}"`} aria-label="Star ${escapeHtml(cm.title)}">${starred ? '★' : '☆'}</button>
        <button type="button" class="rmt-mini-btn" data-act="share" title="Copy /?m= share link" aria-label="Share ${escapeHtml(cm.title)}">🔗</button>
        <button type="button" class="rmt-mini-btn" data-act="report" ${readOnly ? 'disabled title="Reports paused in read-only mode"' : 'title="Report policy concern"'} aria-label="Report ${escapeHtml(cm.title)}">⚑</button>
      </div>
    </div>
  `;
}

function renderCardHtml(c: UnifiedCard, pinnedSet: Set<string>, playingId: string | null): string {
  if (c.community) {
    return renderCommunityCardHtml(c, playingId);
  }
  const pinned = pinnedSet.has(c.pinId);
  const playing = playingId === c.id;
  const sel = selectedCardId === c.id;
  return `
    <div class="rmt-lib-card ${sel ? 'selected' : ''}" data-card-id="${escapeHtml(c.id)}" tabindex="0" style="--card-accent:${escapeHtml(safeCssAccent(c.accent))}">
      <div class="rmt-lib-card-top">
        <span class="rmt-lib-card-badge">${escapeHtml(c.badge)}</span>
        <div class="rmt-lib-card-btns">
          <button type="button" class="rmt-mini-btn ${playing ? 'playing' : ''}" data-act="play" title="Audition anchored to ${escapeHtml(getTargetLabel())}" aria-label="Audition ${escapeHtml(c.title)}">${playing ? '■' : '▶'}</button>
          <button type="button" class="rmt-mini-btn ${pinned ? 'pinned' : ''}" data-act="pin" title="${pinned ? 'Unpin from top bar' : 'Pin to top bar'}" aria-label="Pin ${escapeHtml(c.title)}">📌</button>
          <button type="button" class="rmt-mini-btn rmt-mini-add" data-act="insert" title="Insert onto ${escapeHtml(getTargetLabel())}" aria-label="Insert ${escapeHtml(c.title)}">＋</button>
        </div>
      </div>
      <div class="rmt-lib-card-title">${escapeHtml(c.title)}</div>
      <div class="rmt-lib-card-sub">${escapeHtml(c.subtitle)}</div>
    </div>
  `;
}

function buildCardMap(): Map<string, UnifiedCard> {
  return new Map(filteredCache.map((c) => [c.id, c]));
}

function renderGridOnly(): void {
  if (!drawerEl) return;
  const grid = drawerEl.querySelector<HTMLElement>('.rmt-lib-grid');
  const countEl = drawerEl.querySelector<HTMLElement>('.rmt-lib-count');
  if (!grid) return;

  if (activeTab === 'community') {
    if (!remoteLibraryClient.isConfigured() || communityStatus === 'off' || resolveHubMode(hubHealth) === 'off') {
      filteredCache = [];
      grid.innerHTML = `<div class="rmt-lib-empty rmt-hub-status-card" role="status">
        <p style="margin:0;font-size:13.5px;color:var(--v3-text)">Community Hub is currently offline. Built-in harmony modules and your local browser library remain fully available.</p>
        ${remoteLibraryClient.isConfigured() ? `<div style="margin-top:12px"><button type="button" class="rmt-btn-sec" data-action="refresh-hub">Retry</button></div>` : ''}
      </div>`;
      if (countEl) countEl.textContent = 'Offline';
      renderFooter();
      return;
    }
    if (communitySubView === 'mine' && hubUser) {
      filteredCache = [];
      grid.innerHTML = renderMyModulesHtml();
      if (countEl) {
        countEl.textContent = myModulesStatus === 'ready'
          ? `${myModulesEntries.length} module${myModulesEntries.length === 1 ? '' : 's'}`
          : 'My Modules';
      }
      renderFooter();
      return;
    }
    if (communityStatus === 'loading') {
      filteredCache = [];
      grid.innerHTML = `<div class="rmt-lib-empty">Loading verified community modules…</div>`;
      if (countEl) countEl.textContent = '…';
      renderFooter();
      return;
    }
    if (communityStatus === 'error') {
      filteredCache = [];
      grid.innerHTML = `<div class="rmt-lib-empty rmt-hub-status-card" role="alert">
        <strong>${escapeHtml(communityErrorTitle || 'Could not reach Community Hub')}</strong>
        <p style="margin:6px 0 12px">${escapeHtml(communityErrorDetail)}</p>
        <button type="button" class="rmt-btn-sec" data-action="refresh-hub">Retry</button>
      </div>`;
      if (countEl) countEl.textContent = 'Unavailable';
      renderFooter();
      return;
    }

    filteredCache = buildCards('community');
    if (countEl) {
      countEl.textContent = `${filteredCache.length}${communityHasMore ? '+' : ''} module${filteredCache.length === 1 ? '' : 's'}`;
    }
    if (filteredCache.length === 0) {
      grid.innerHTML = `<div class="rmt-lib-empty">No community modules match your current filters.</div>`;
      renderFooter();
      return;
    }
    if (!selectedCardId || !filteredCache.some((c) => c.id === selectedCardId)) {
      selectedCardId = filteredCache[0].id;
    }
    const pinnedSet = new Set(loadPinnedTiles().map((p) => p.id));
    const playingId = getAuditioningId();
    grid.innerHTML = filteredCache.map((c) => renderCardHtml(c, pinnedSet, playingId)).join('')
      + (communityHasMore
        ? `<div class="rmt-lib-more-wrap"><button type="button" class="rmt-btn-sec" data-action="load-more-hub" ${communityLoadingMore ? 'disabled' : ''}>${communityLoadingMore ? 'Loading more…' : 'Load More'}</button></div>`
        : '');
    renderFooter();
    return;
  }

  filteredCache = filterAndSort(buildCards());
  if (countEl) countEl.textContent = `${filteredCache.length} match${filteredCache.length === 1 ? '' : 'es'}`;
  if (filteredCache.length === 0) {
    grid.innerHTML = `<div class="rmt-lib-empty">No modules match your filters. Try clearing search or searching a ratio like <code>7/4</code> or cents range like <code>340..400</code>.</div>`;
    renderFooter();
    return;
  }
  if (!selectedCardId || !filteredCache.some((c) => c.id === selectedCardId)) {
    selectedCardId = filteredCache[0].id;
  }
  const pinnedSet = new Set(loadPinnedTiles().map((p) => p.id));
  const playingId = getAuditioningId();
  const slice = filteredCache.slice(0, visibleLimit);
  grid.innerHTML = slice.map((c) => renderCardHtml(c, pinnedSet, playingId)).join('')
    + (filteredCache.length > visibleLimit
      ? `<div class="rmt-lib-more-wrap"><button type="button" class="rmt-btn-sec" data-action="load-more">Show more (${filteredCache.length - visibleLimit} remaining)</button></div>`
      : '');
  renderFooter();
}

function renderFooter(): void {
  if (!drawerEl) return;
  const foot = drawerEl.querySelector<HTMLElement>('.rmt-lib-footer');
  if (!foot) return;
  const card = filteredCache.find((c) => c.id === selectedCardId);
  if (!card) {
    foot.innerHTML = '<span class="rmt-lib-foot-muted">Select an entry to preview its ratios, audition it, or insert it onto the workspace.</span>';
    return;
  }
  let extra = '';
  let driftBadge = '';
  if (card.progression) {
    const res = compileProgressionScore(card.progression, { tuning, commaMode, voicing, beatScale });
    extra = res.rootChainLabels.join(' → ');
    const closesOnTonic = card.progression.resolution === 'closed'
      && card.progression.steps[card.progression.steps.length - 1]?.d === '1';
    driftBadge = res.driftRatio
      ? `<span class="rmt-drift-pill warn">Drift ${escapeHtml(res.driftRatio)} (${res.driftCents >= 0 ? '+' : ''}${res.driftCents}¢)</span>`
      : `<span class="rmt-drift-pill ok">${tuning === 'tet-12' ? 'Exact 2^(k/12)' : (closesOnTonic ? 'Locked 0¢' : (commaMode === 'pure-chain' ? 'Pure 0¢' : 'Anchored'))}</span>`;
  } else if (card.chord) {
    extra = colonRatioForChord(card.chord, tuning);
  }
  const pinned = isPinned(card.pinId);
  const canOpenFull = card.kind === 'shipped' || card.kind === 'local' || card.kind === 'community';
  const canDelete = card.kind === 'local';
  const playing = getAuditioningId() === card.id;
  const readOnly = isHubReadOnly();
  const inSandbox = getPlayerBridge()?.getSandboxState() !== null;

  foot.innerHTML = `
    <div class="rmt-lib-foot-info">
      <div class="rmt-lib-foot-head">
        <strong>${escapeHtml(card.title)}</strong>
        <code>${escapeHtml(card.subtitle)}</code>
        ${driftBadge}
      </div>
      ${extra ? `<div class="rmt-lib-foot-chain">${escapeHtml(extra)}</div>` : ''}
      ${card.note ? `<div class="rmt-lib-foot-note">${escapeHtml(card.note)}</div>` : ''}
    </div>
    <div class="rmt-lib-foot-actions">
      <button type="button" class="rmt-btn-sec" data-foot="play">${playing ? '■ Stop' : '▶ Audition'}</button>
      <button type="button" class="rmt-btn-sec" data-foot="pin">${pinned ? 'Unpin' : '📌 Pin to Bar'}</button>
      ${card.community ? `<button type="button" class="rmt-btn-sec" data-foot="star" ${readOnly ? 'disabled title="Stars paused in read-only mode"' : ''}>${starredSlugs.has(card.community.slug) ? '★' : '☆'} ${Number(card.community.starsCount) || 0}</button>` : ''}
      ${card.community ? `<button type="button" class="rmt-btn-sec" data-foot="copy-link">Share /?m= Link</button>` : ''}
      ${card.kind === 'shipped' && card.shipped ? `<button type="button" class="rmt-btn-sec" data-foot="copy-score-link" title="Copy direct /?score= link to open this piece">Copy Link</button>` : ''}
      ${card.community ? `<button type="button" class="rmt-btn-danger" data-foot="report" ${readOnly ? 'disabled title="Reports paused in read-only mode"' : ''}>Report</button>` : ''}
      ${canOpenFull ? `<button type="button" class="${card.kind === 'community' ? 'rmt-btn-accent' : 'rmt-btn-sec'}" data-foot="open">${card.kind === 'community' ? 'Preview Sandbox' : 'Open Piece'}</button>` : ''}
      ${canDelete ? `<button type="button" class="rmt-btn-danger" data-foot="delete">Delete</button>` : ''}
      ${card.kind === 'community' && inSandbox ? '' : `<button type="button" class="${card.kind === 'community' ? 'rmt-btn-sec' : 'rmt-btn-accent'}" data-foot="insert" ${inSandbox ? 'disabled title="Sandbox preview is read-only"' : ''}>Insert → ${escapeHtml(getTargetLabel())}</button>`}
    </div>
  `;
}

function renderShell(): void {
  if (!drawerEl) return;
  if (searchDebounceTimer !== null) {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
  const officialTabs: Array<[BrowserTab, string]> = [
    ['progressions', `Progressions (${PROGRESSION_CATALOG.length})`],
    ['chords', `Chords (${CHORD_SHAPES.length})`],
    ['intervals', `Intervals (${INTERVAL_CATALOG.length})`],
    ['melodies', 'Melodies'],
    ['scale-systems', 'Scales'],
    ['custom', 'Pieces'],
    ['all', 'All Official'],
  ];
  const userTabs: Array<[BrowserTab, string]> = [
    ['local', `My Uploads (${localEntries.length})`],
    ['community', 'Community Hub'],
  ];

  drawerEl.classList.toggle('docked', docked);
  drawerEl.innerHTML = `
    <div class="rmt-lib-header">
      <div class="rmt-lib-title-wrap">
        <h2>Library Browser</h2>
        <span class="rmt-lib-count"></span>
      </div>
      <div class="rmt-lib-search-wrap">
        <input type="text" class="rmt-lib-search" value="${escapeHtml(searchQuery)}" placeholder="Search name, ii-V-I, 7/4, 340..400c, dorian, maqam…" aria-label="Search full library">
        <select class="rmt-lib-select" data-role="sort" aria-label="Sort results">
          <option value="curated" ${sortBy === 'curated' ? 'selected' : ''}>Curated</option>
          <option value="tenney" ${sortBy === 'tenney' ? 'selected' : ''}>Consonance</option>
          <option value="cents-asc" ${sortBy === 'cents-asc' ? 'selected' : ''}>Cents ↑</option>
          <option value="cents-desc" ${sortBy === 'cents-desc' ? 'selected' : ''}>Cents ↓</option>
          <option value="limit" ${sortBy === 'limit' ? 'selected' : ''}>Prime limit ↑</option>
          <option value="name" ${sortBy === 'name' ? 'selected' : ''}>Name A–Z</option>
          <option value="recent" ${sortBy === 'recent' ? 'selected' : ''}>Recent</option>
        </select>
        <button type="button" class="rmt-btn-sec rmt-dock-btn" data-action="toggle-dock" title="Dock beside canvas for drag & drop">${docked ? 'Center' : 'Dock'}</button>
        <button type="button" class="rmt-close-x" data-action="close" aria-label="Close Library Browser">×</button>
      </div>
    </div>
    <div class="rmt-lib-tabs" role="tablist">
      <span class="rmt-lib-tab-group-lbl" title="Curated, mathematically verified RMT studio modules">Official</span>
      ${officialTabs.map(([id, label]) => `<button type="button" role="tab" aria-selected="${activeTab === id}" class="rmt-lib-tab ${activeTab === id ? 'active' : ''}" data-tab="${id}">${escapeHtml(label)}</button>`).join('')}
      <span class="rmt-lib-tab-sep" aria-hidden="true"></span>
      <span class="rmt-lib-tab-group-lbl user" title="User-created local uploads and unmoderated public Community Hub shares">User-Made</span>
      ${userTabs.map(([id, label]) => `<button type="button" role="tab" aria-selected="${activeTab === id}" class="rmt-lib-tab rmt-lib-tab-user ${activeTab === id ? 'active' : ''}" data-tab="${id}">${escapeHtml(label)}</button>`).join('')}
    </div>
    ${renderParamsStrip()}
    ${renderFacetsStrip()}
    <div class="rmt-lib-grid" role="list"></div>
    <div class="rmt-lib-footer"></div>
  `;

  bindShellEvents();
  renderGridOnly();
}

function bindShellEvents(): void {
  if (!drawerEl) return;
  const searchInput = drawerEl.querySelector<HTMLInputElement>('.rmt-lib-search');
  searchInput?.addEventListener('input', () => {
    searchQuery = searchInput.value;
    visibleLimit = 80;
    if (searchDebounceTimer !== null) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      if (!isOpen) return;
      if (activeTab === 'community') {
        if (remoteLibraryClient.isConfigured() && communityStatus !== 'off' && communitySubView === 'catalog') {
          void refreshCommunityEntries({ append: false });
        } else {
          renderGridOnly();
        }
      } else {
        renderGridOnly();
      }
    }, 120);
  });

  drawerEl.querySelector<HTMLSelectElement>('[data-role="comm-kind"]')?.addEventListener('change', (e) => {
    const val = (e.target as HTMLSelectElement).value;
    communityKindFilter = val === 'all' ? 'all' : (isAllowedPublicKind(val) ? val : 'all');
    void refreshCommunityEntries({ append: false });
  });
  drawerEl.querySelector<HTMLSelectElement>('[data-role="comm-tag"]')?.addEventListener('change', (e) => {
    const val = (e.target as HTMLSelectElement).value;
    communityTagFilter = val === 'all' ? 'all' : (ALLOWED_PUBLIC_TAG_SET.has(val) ? (val as PublicHubTag) : 'all');
    void refreshCommunityEntries({ append: false });
  });

  drawerEl.querySelector<HTMLSelectElement>('[data-role="sort"]')?.addEventListener('change', (e) => {
    sortBy = (e.target as HTMLSelectElement).value;
    renderGridOnly();
  });
  drawerEl.querySelector<HTMLSelectElement>('[data-role="voicing"]')?.addEventListener('change', (e) => {
    voicing = (e.target as HTMLSelectElement).value as VoicingStyle;
    renderGridOnly();
  });
  drawerEl.querySelector<HTMLSelectElement>('[data-role="beatScale"]')?.addEventListener('change', (e) => {
    beatScale = Number((e.target as HTMLSelectElement).value) || 1;
    renderFooter();
  });
  drawerEl.querySelector<HTMLSelectElement>('[data-role="inversion"]')?.addEventListener('change', (e) => {
    inversion = Number((e.target as HTMLSelectElement).value) || 0;
    renderFooter();
  });
  drawerEl.querySelector<HTMLSelectElement>('[data-role="fsystem"]')?.addEventListener('change', (e) => {
    facetSystem = (e.target as HTMLSelectElement).value;
    visibleLimit = 80;
    renderGridOnly();
  });
  drawerEl.querySelector<HTMLSelectElement>('[data-role="fres"]')?.addEventListener('change', (e) => {
    facetResolution = (e.target as HTMLSelectElement).value;
    visibleLimit = 80;
    renderGridOnly();
  });
  drawerEl.querySelector<HTMLInputElement>('[data-role="omit-root"]')?.addEventListener('change', (e) => {
    omitFinalRoot = (e.target as HTMLInputElement).checked;
  });

  const fileInput = drawerEl.querySelector<HTMLInputElement>('[data-role="local-file-input"]');
  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    const bridge = getPlayerBridge();
    try {
      if (file.size > HUB_MAX_BYTES) {
        bridge?.notify(`Upload rejected: file exceeds ${(HUB_MAX_BYTES / 1024 / 1024).toFixed(1)} MiB limit.`, 'error', 5000);
        return;
      }
      const text = await file.text();
      const check = await runModuleSafetyPreflight(text, { canonicalizeExpressions: false });
      if (!check.ok || !check.canonicalScore) {
        bridge?.notify(`Upload rejected: ${check.errors[0]}`, 'error', 5000);
        return;
      }
      const baseName = file.name.replace(/\.json$/i, '');
      await saveLocalUserModule({
        name: baseName,
        kind: (check.stats?.noteCount ?? 0) > 24 ? 'piece' : 'module',
        description: `Safely imported from ${file.name} (${check.stats?.noteCount ?? 0} notes).`,
        tags: ['uploaded'],
        noteCount: check.stats?.noteCount ?? 0,
        score: check.canonicalScore,
      });
      await refreshLocalEntries();
      renderShell();
      bridge?.notify(`Saved "${baseName}" safely to My Library`, 'success');
    } catch (err) {
      bridge?.notify(err instanceof Error ? err.message : 'Upload failed.', 'error', 5000);
    }
  });

  const grid = drawerEl.querySelector<HTMLElement>('.rmt-lib-grid');
  grid?.addEventListener('scroll', () => {
    if (grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 220 && filteredCache.length > visibleLimit) {
      visibleLimit += 80;
      renderGridOnly();
    }
  });
}

async function handleTogglePinCard(card: UnifiedCard): Promise<void> {
  const bridge = getPlayerBridge();
  try {
    if (isPinned(card.pinId)) {
      togglePinTile(toPinTile(card));
      if (isPinned(card.pinId)) {
        bridge?.notify('Could not update pinned tiles — browser storage is full.', 'error', 3500);
      } else {
        bridge?.notify(`Unpinned "${card.title}"`, 'info', 2000);
      }
      return;
    }
    const added = togglePinTile(toPinTile(card));
    if (!added) {
      bridge?.notify(`Could not pin "${card.title}" — browser storage is full.`, 'error', 3500);
    } else {
      bridge?.notify(`Pinned "${card.title}" to top bar`, 'info', 2000);
    }
  } catch (err) {
    bridge?.notify(err instanceof Error ? err.message : 'Could not update pin.', 'error');
  }
}

function bindDrawerClickOnce(el: HTMLElement): void {
  el.addEventListener('click', async (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('button, .rmt-lib-card');
    if (!target) return;
    if (target.dataset.action === 'close') { closeLibraryBrowser(); return; }
    if (target.dataset.action === 'toggle-dock') {
      docked = !docked;
      backdropEl?.classList.toggle('docked', docked);
      renderShell();
      return;
    }
    if (target.dataset.action === 'load-more') {
      visibleLimit += 100;
      renderGridOnly();
      return;
    }
    if (target.dataset.action === 'load-more-hub') {
      if (!communityLoadingMore && communityHasMore && communityNextCursor) {
        void refreshCommunityEntries({ append: true });
      }
      return;
    }
    if (target.dataset.commSort) {
      const nextSort = target.dataset.commSort === 'newest' ? 'newest' : 'popular';
      if (communitySort !== nextSort) {
        communitySort = nextSort;
        renderShell();
        void refreshCommunityEntries({ append: false });
      }
      return;
    }
    if (target.dataset.action === 'upload-local') {
      el.querySelector<HTMLInputElement>('[data-role="local-file-input"]')?.click();
      return;
    }
    if (target.dataset.action === 'open-publish') {
      if (isHubReadOnly()) {
        getPlayerBridge()?.notify('Uploads are temporarily paused while Community Hub is in read-only mode.', 'info', 3000);
        return;
      }
      eventBus.emit('hub:openPublish');
      return;
    }
    if (target.dataset.action === 'refresh-hub') {
      if (communitySubView === 'mine' && hubUser) void refreshMyModules();
      else void refreshCommunityEntries({ append: false });
      return;
    }
    if (target.dataset.action === 'refresh-my-modules') {
      void refreshMyModules();
      return;
    }
    if (target.dataset.action === 'toggle-my-modules') {
      if (!hubUser) return;
      communitySubView = communitySubView === 'mine' ? 'catalog' : 'mine';
      renderShell();
      if (communitySubView === 'mine') void refreshMyModules();
      else if (communityStatus !== 'ready') void refreshCommunityEntries({ append: false });
      return;
    }
    if (target.dataset.action === 'open-account') {
      openAccountDialog();
      return;
    }
    if (target.dataset.myPreview) {
      const ver = target.dataset.myVer ? Number(target.dataset.myVer) : undefined;
      openCommunityModuleInSandbox(target.dataset.myPreview, ver);
      return;
    }
    if (target.dataset.myAudition) {
      const slug = target.dataset.myAudition;
      const ver = target.dataset.myVer ? Number(target.dataset.myVer) : 1;
      const audId = `myhub:${slug}@v${ver}`;
      try {
        const loaded = await remoteLibraryClient.getModuleVersion(slug, ver);
        await auditionScore(audId, loaded.score, getAnchorHz());
        if (isOpen) renderGridOnly();
      } catch (err) {
        const desc = describeHubError(err);
        getPlayerBridge()?.notify(`${desc.title}: ${desc.detail}`, 'error', 3800);
      }
      return;
    }
    if (target.dataset.myShare) {
      const item = myModulesEntries.find((x) => x.slug === target.dataset.myShare);
      if (item) handleCopyShareLink(item);
      return;
    }
    if (target.dataset.myDelete) {
      const item = myModulesEntries.find((x) => x.slug === target.dataset.myDelete);
      if (item) await handleDeleteMyModule(item);
      return;
    }
    if (target.dataset.action === 'reset-hub-url') {
      setHubApiBaseUrl(null);
      communityStatus = 'idle';
      hubHealth = null;
      hubUser = null;
      communitySubView = 'catalog';
      renderShell();
      void refreshCommunityEntries({ append: false });
      return;
    }
    if (target.dataset.action === 'save-current') {
      const bridge = getPlayerBridge();
      if (bridge?.getSandboxState() !== null) {
        bridge?.notify('Sandbox preview is read-only — Copy into My Workspace first.', 'info', 2800);
        return;
      }
      const mod = bridge?.getModule();
      if (!mod) return;
      const suggested = `My Piece ${new Date().toLocaleDateString()}`;
      const name = await openLocalSaveNameModal(suggested);
      if (!name) return;
      try {
        const json = mod.createModuleJSON();
        const check = await runModuleSafetyPreflight(json, { canonicalizeExpressions: false });
        if (!check.ok || !check.canonicalScore) {
          bridge?.notify(`Could not save: ${check.errors[0]}`, 'error');
          return;
        }
        await saveLocalUserModule({
          name,
          kind: (check.stats?.noteCount ?? 0) > 20 ? 'piece' : 'module',
          description: `Saved from workspace (${check.stats?.noteCount ?? 0} notes).`,
          tags: ['personal'],
          noteCount: check.stats?.noteCount ?? 0,
          score: check.canonicalScore,
        });
        await refreshLocalEntries();
        renderShell();
        bridge?.notify(`Saved "${name}" to My Library`, 'success');
      } catch (err) {
        bridge?.notify(err instanceof Error ? err.message : 'Could not save to My Library.', 'error');
      }
      return;
    }
    if (target.dataset.tab) {
      activeTab = target.dataset.tab as BrowserTab;
      facetLimit = 'all'; facetStep = 'all'; facetQuality = 'all'; facetSystem = 'all';
      facetCategory = 'all'; facetResolution = 'all';
      visibleLimit = 80;
      renderShell();
      if (activeTab === 'community' && communityStatus === 'idle') {
        void refreshCommunityEntries({ append: false });
      }
      return;
    }
    if (target.dataset.dir) { direction = target.dataset.dir as IntervalDirection; renderShell(); return; }
    if (target.dataset.tuning) { tuning = target.dataset.tuning as TuningProfile; renderShell(); return; }
    if (target.dataset.comma) { commaMode = target.dataset.comma as CommaMode; renderShell(); return; }
    if (target.dataset.dropmode) { menuBar.setModuleDropMode(target.dataset.dropmode as DropMode); renderShell(); return; }
    if (target.dataset.flimit) { facetLimit = target.dataset.flimit; visibleLimit = 80; renderShell(); return; }
    if (target.dataset.fstep) { facetStep = target.dataset.fstep; visibleLimit = 80; renderShell(); return; }
    if (target.dataset.fcat) { facetCategory = target.dataset.fcat; visibleLimit = 80; renderShell(); return; }

    const map = buildCardMap();
    if (target.dataset.foot) {
      const card = selectedCardId ? map.get(selectedCardId) : undefined;
      if (!card) return;
      if (target.dataset.foot === 'play') {
        await safeAuditionCard(card);
        renderGridOnly();
      } else if (target.dataset.foot === 'pin') {
        await handleTogglePinCard(card);
        renderGridOnly();
      } else if (target.dataset.foot === 'insert') {
        await insertCard(card);
      } else if (target.dataset.foot === 'star' && card.community) {
        await handleToggleStar(card.community);
      } else if (target.dataset.foot === 'copy-link' && card.community) {
        handleCopyShareLink(card.community);
      } else if (target.dataset.foot === 'copy-score-link' && card.shipped) {
        handleCopyLibraryScoreLink(card.shipped);
      } else if (target.dataset.foot === 'report' && card.community) {
        openReportDialog(card.community);
      } else if (target.dataset.foot === 'open') {
        await openCardAsPiece(card);
      } else if (target.dataset.foot === 'delete' && card.local) {
        const ok = await openConfirmModal({
          title: 'Delete from My Library?',
          bodyHtml: `<p style="margin:0;line-height:1.45">Delete <strong>${escapeHtml(card.local.name)}</strong> from your local browser library?</p>`,
          confirmLabel: 'Delete',
          danger: true,
        });
        if (!ok) return;
        try {
          await deleteLocalUserModule(card.local.id);
          await refreshLocalEntries();
          renderShell();
        } catch (err) {
          getPlayerBridge()?.notify(err instanceof Error ? err.message : 'Could not delete item.', 'error');
        }
      }
      return;
    }

    const cardEl = target.closest<HTMLElement>('.rmt-lib-card');
    if (!cardEl) return;
    const card = map.get(cardEl.dataset.cardId || '');
    if (!card) return;
    selectedCardId = card.id;
    const act = target.dataset.act;
    if (act === 'preview' && card.community) {
      e.stopPropagation();
      openCommunityModuleInSandbox(card.community.slug, card.community.latestVersion);
    } else if (act === 'star' && card.community) {
      e.stopPropagation();
      await handleToggleStar(card.community);
    } else if (act === 'share' && card.community) {
      e.stopPropagation();
      handleCopyShareLink(card.community);
    } else if (act === 'report' && card.community) {
      e.stopPropagation();
      openReportDialog(card.community);
    } else if (act === 'play') {
      e.stopPropagation();
      await safeAuditionCard(card);
      renderGridOnly();
    } else if (act === 'pin') {
      e.stopPropagation();
      await handleTogglePinCard(card);
      renderGridOnly();
    } else if (act === 'insert') {
      e.stopPropagation();
      await insertCard(card);
    } else {
      drawerEl?.querySelectorAll('.rmt-lib-card.selected').forEach((el) => el.classList.remove('selected'));
      cardEl.classList.add('selected');
      renderFooter();
    }
  });
}

export async function openLibraryBrowser(opts: { tab?: string; query?: string } = {}): Promise<void> {
  if (opts.tab) {
    const requested = opts.tab as string;
    activeTab = requested === 'mod' ? 'community' : (requested as BrowserTab);
  }
  if (opts.query != null) searchQuery = opts.query;

  if (!backdropEl) {
    backdropEl = document.createElement('div');
    backdropEl.className = 'rmt-lib-backdrop';
    backdropEl.addEventListener('click', (e) => {
      if (e.target === backdropEl && !docked) closeLibraryBrowser();
    });
    drawerEl = document.createElement('section');
    drawerEl.className = 'rmt-lib-drawer';
    drawerEl.setAttribute('role', 'dialog');
    drawerEl.setAttribute('aria-label', 'RMT Compose Library Browser');
    bindDrawerClickOnce(drawerEl);
    backdropEl.appendChild(drawerEl);
    document.body.appendChild(backdropEl);
  }

  isOpen = true;
  backdropEl.classList.add('open');
  backdropEl.classList.toggle('docked', docked);
  setAuditionListener(() => { if (isOpen) renderGridOnly(); });
  await Promise.all([ensureShippedLoaded(), refreshLocalEntries()]);
  if (!isOpen) return;
  renderShell();
  if (activeTab === 'community' && communityStatus === 'idle') {
    void refreshCommunityEntries({ append: false });
  }
  setTimeout(() => {
    drawerEl?.querySelector<HTMLInputElement>('.rmt-lib-search')?.focus();
  }, 20);
}

export function closeLibraryBrowser(): void {
  if (!isOpen) return;
  isOpen = false;
  stopAudition();
  communityAbort?.abort();
  communityAbort = null;
  myModulesAbort?.abort();
  myModulesAbort = null;
  hubSessionAbort?.abort();
  hubSessionAbort = null;
  if (communityStatus === 'loading') communityStatus = 'idle';
  if (myModulesStatus === 'loading') myModulesStatus = 'idle';
  backdropEl?.classList.remove('open');
}

export function notifyCommunityPublished(): void {
  communityStatus = 'idle';
  myModulesStatus = 'idle';
  if (isOpen && activeTab === 'community') {
    if (communitySubView === 'mine' && hubUser) void refreshMyModules();
    else void refreshCommunityEntries({ append: false });
  }
}

// ---- Shared Icon Metadata, Pointer Drag-to-Canvas / Category, Pinned Strip & Inline Search ----

function intervalFamily(iv: IntervalEntry): string {
  if (iv.stepClass === 'comma') return 'comma';
  if (iv.primeLimit == null) return 'tet';
  if (iv.primeLimit <= 3) return '3-limit';
  if (iv.primeLimit === 5) return '5-limit';
  if (iv.primeLimit === 7) return '7-limit';
  return 'higher';
}

function buildMetaForPin(pin: PinnedTile): { name: string; family: string; ratio?: string; cents?: number; tags?: string[] } {
  if (pin.kind === 'interval') {
    const iv = INTERVAL_CATALOG.find((x) => x.id === pin.refId);
    const dir = pin.params?.direction === 'down' ? 'down' : 'up';
    if (iv) {
      return {
        name: `${iv.name}${dir === 'down' ? ' ↓' : ''}`,
        family: intervalFamily(iv),
        ratio: formatIntervalRatio(iv, dir),
        cents: dir === 'down' ? -iv.cents : iv.cents,
        tags: iv.tags,
      };
    }
    return { name: pin.label, family: '3-limit', ratio: pin.badge?.replace(/\s*[↑↓]$/, '') };
  }
  if (pin.kind === 'chord') {
    const ch = CHORD_SHAPES.find((x) => x.id === pin.refId);
    const t = pin.params?.tuning ?? 'ji-5';
    return {
      name: ch ? `${ch.name} (${TUNING_SHORT[t]})` : pin.label,
      family: 'chord',
      ratio: ch ? colonRatioForChord(ch, t) : undefined,
      tags: ch?.tags ? [...ch.tags] : undefined,
    };
  }
  if (pin.kind === 'progression') {
    const pr = PROGRESSION_CATALOG.find((x) => x.id === pin.refId);
    return {
      name: pr ? `${pr.numerals}` : pin.label,
      family: pr?.category === 'cadence' ? 'cadence' : 'progression',
      tags: pr?.tags ? [...pr.tags] : undefined,
    };
  }
  if (pin.kind === 'shipped') {
    const fam = pin.badge === 'SCL' ? 'scale' : (pin.badge === 'MEL' ? 'melody' : 'default');
    return { name: pin.label, family: fam };
  }
  return { name: pin.label, family: 'default' };
}

function buildMetaForCard(card: UnifiedCard): { name: string; family: string; ratio?: string; cents?: number; tags?: string[] } {
  if (card.interval) {
    return {
      name: `${card.interval.name}${direction === 'down' ? ' ↓' : ''}`,
      family: intervalFamily(card.interval),
      ratio: formatIntervalRatio(card.interval, direction),
      cents: direction === 'down' ? -card.interval.cents : card.interval.cents,
      tags: card.interval.tags,
    };
  }
  if (card.chord) {
    return {
      name: `${card.chord.name} (${TUNING_SHORT[tuning]})`,
      family: 'chord',
      ratio: colonRatioForChord(card.chord, tuning),
      tags: [...card.chord.tags],
    };
  }
  if (card.progression) {
    return {
      name: card.progression.numerals,
      family: card.progression.category === 'cadence' ? 'cadence' : 'progression',
      tags: [...card.progression.tags],
    };
  }
  if (card.shipped) {
    const fam = card.shipped.section === 'scale-systems' ? 'scale' : (card.shipped.section === 'melodies' ? 'melody' : 'default');
    return { name: card.title, family: fam, tags: card.shipped.tags };
  }
  return { name: card.title, family: 'default' };
}

function pickCanvasTargetId(clientX: number, clientY: number): number | null {
  try {
    const els = document.elementsFromPoint(clientX, clientY);
    for (const item of els) {
      if (item.closest('.top-bar, .second-top-bar, .rmt-drop-cats-dock, .rmt-modal-backdrop.open, .rmt-lib-backdrop.open')) {
        return null;
      }
      const noteEl = item.closest<HTMLElement>('[data-note-id]');
      if (noteEl) {
        const id = Number(noteEl.getAttribute('data-note-id'));
        if (Number.isFinite(id)) return id;
      }
    }
  } catch {}
  const bridge = getPlayerBridge();
  const hit = bridge?.pickAtScreen(clientX, clientY);
  if (!hit) return null;
  if (hit.type === 'base') return 0;
  if (hit.type === 'note' || hit.type === 'measure') return Number(hit.id);
  return null;
}

interface DraggableTileConfig {
  id: string;
  label: string;
  badge?: string;
  accent?: string;
  pinIndex?: number;
  showCategoryDockOnDrag?: boolean;
  ignoreSelector?: string;
  tapIgnoreSelector?: string;
  resolveScore: () => Promise<InputScore | null>;
  getMeta: () => { name: string; family: string; ratio?: string; cents?: number; tags?: string[] };
}

function clearDragHighlights(): void {
  document.querySelectorAll('.rmt-section-drop-target').forEach((n) => n.classList.remove('rmt-section-drop-target'));
  document.querySelectorAll('.rmt-icon-insert-before').forEach((n) => n.classList.remove('rmt-icon-insert-before'));
  document.querySelectorAll('.rmt-pin-drop-target').forEach((n) => n.classList.remove('rmt-pin-drop-target'));
  document.querySelectorAll('.rmt-drop-cat-chip.active').forEach((n) => n.classList.remove('active'));
}

function getLibraryShowCents(): boolean {
  try {
    const v = settingsStore.get('library.showCents');
    if (typeof v === 'boolean') return v;
  } catch {}
  return true;
}

function getLibraryDragTileSizePx(): number {
  try {
    const v = settingsStore.get('library.iconSizePx');
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      return Math.max(36, Math.min(72, Math.round(v)));
    }
  } catch {}
  return 52;
}

function formatPinCentsLabel(cents: number): string {
  const cs = Math.round(cents * 10) / 10;
  return (Number.isInteger(cs) ? cs.toFixed(0) : cs.toFixed(1)) + '¢';
}

function createCategoryDropDock(): HTMLDivElement | null {
  const cats = menuBar.listCategories();
  if (cats.length === 0) return null;
  const body = document.querySelector<HTMLElement>('.second-top-bar > .library-body');
  if (!body) return null;
  const dock = document.createElement('div');
  dock.className = 'rmt-drop-cats-dock';
  dock.innerHTML = `<span class="rmt-drop-cats-lbl">Drop into category:</span>`
    + cats.map((c) => `<span class="rmt-drop-cat-chip" data-cat-id="${escapeHtml(c.id)}" data-cat-label="${escapeHtml(c.label)}">${escapeHtml(c.label)}</span>`).join('');
  body.appendChild(dock);
  return dock;
}

function attachModuleTilePointerDrag(el: HTMLElement, cfg: DraggableTileConfig): void {
  // Never mix HTML5 draggable="true" with custom pointer drag — native HTML5 drag fires
  // pointercancel mid-gesture on desktop browsers and hijacks drop coordinates.
  el.removeAttribute('draggable');
  el.addEventListener('dragstart', (ev) => ev.preventDefault());

  el.addEventListener('pointerdown', (downEv) => {
    if (downEv.button !== 0) return;
    const downTarget = downEv.target as HTMLElement;
    if (cfg.ignoreSelector && downTarget.closest(cfg.ignoreSelector)) return;
    const startedOnTapIgnore = Boolean(cfg.tapIgnoreSelector && downTarget.closest(cfg.tapIgnoreSelector));
    if (downEv.pointerType === 'mouse' && !startedOnTapIgnore) downEv.preventDefault();

    const pointerId = downEv.pointerId;
    const sx = downEv.clientX;
    const sy = downEv.clientY;
    const isTouch = downEv.pointerType === 'touch';
    let dragging = false;
    let finished = false;
    let resolved: InputScore | null = null;
    let floatGhost: HTMLDivElement | null = null;
    let floatHint: HTMLSpanElement | null = null;
    let catDock: HTMLDivElement | null = null;
    let scorePromise: Promise<InputScore | null> | null = null;
    const getScore = () => {
      if (!scorePromise) {
        scorePromise = Promise.resolve()
          .then(() => cfg.resolveScore())
          .then((s) => { resolved = s; return s; })
          .catch(() => null);
      }
      return scorePromise;
    };
    if (!downTarget.closest('.rmt-pin-unpin')) {
      void getScore();
    }

    let dragTileSize = 52;
    const startDragVisuals = (x: number, y: number) => {
      dragging = true;
      void getScore();
      el.classList.add('dragging');
      try { el.setPointerCapture(pointerId); } catch {}
      const meta = cfg.getMeta();
      dragTileSize = getLibraryDragTileSizePx();
      const showCents = getLibraryShowCents();
      floatGhost = document.createElement('div');
      floatGhost.className = 'rmt-drag-tile-ghost';
      const tileWrap = document.createElement('div');
      tileWrap.className = 'rmt-drag-tile-box';
      tileWrap.style.width = `${dragTileSize}px`;
      tileWrap.style.height = `${dragTileSize}px`;
      tileWrap.style.borderRadius = `${Math.round(dragTileSize * 0.14)}px`;
      renderModuleIcon(tileWrap, meta, dragTileSize, { showCents, name: cfg.label });
      floatHint = document.createElement('span');
      floatHint.className = 'rmt-drag-pill-hint';
      floatGhost.appendChild(tileWrap);
      floatGhost.appendChild(floatHint);
      floatGhost.style.left = `${x - dragTileSize / 2}px`;
      floatGhost.style.top = `${y - dragTileSize / 2}px`;
      document.body.appendChild(floatGhost);
      if (cfg.showCategoryDockOnDrag) {
        catDock = createCategoryDropDock();
      }
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      el.removeEventListener('lostpointercapture', onLostCapture);
      window.removeEventListener('keydown', onKey, true);
      try { if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId); } catch {}
      el.classList.remove('dragging');
      floatGhost?.remove();
      floatGhost = null;
      floatHint = null;
      catDock?.remove();
      catDock = null;
      clearDragHighlights();
      eventBus.emit('library:dragPreview', { active: false });
    };

    const findCategoryDrop = (clientX: number, clientY: number): { categoryId: string; categoryLabel: string; section: HTMLElement | null; dockChip: HTMLElement | null; insertBefore: HTMLElement | null } | null => {
      const top = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
      if (!top) return null;
      const chip = top.closest<HTMLElement>('.rmt-drop-cat-chip[data-cat-id]');
      if (chip) {
        return {
          categoryId: chip.dataset.catId!,
          categoryLabel: chip.dataset.catLabel || chip.dataset.catId!,
          section: null,
          dockChip: chip,
          insertBefore: null,
        };
      }
      const section = top.closest<HTMLElement>('.library-section');
      if (!section || section.classList.contains('rmt-inline-search-section')) return null;
      const lbl = section.querySelector<HTMLElement>('.category-label');
      const categoryId = lbl?.getAttribute('data-category');
      if (!lbl || !categoryId) return null;
      const categoryLabel = lbl.querySelector<HTMLElement>('.category-label-text')?.textContent?.trim() || categoryId;
      const overIcon = top.closest<HTMLElement>('.icon:not(.empty-placeholder):not(.category-label)');
      const insertBefore = overIcon && overIcon.parentElement === section ? overIcon : null;
      return { categoryId, categoryLabel, section, dockChip: null, insertBefore };
    };

    const onMove = (mv: PointerEvent) => {
      if (finished || mv.pointerId !== pointerId) return;
      if (mv.pointerType === 'mouse' && mv.buttons === 0) {
        onCancel(mv);
        return;
      }
      const dx = mv.clientX - sx;
      const dy = mv.clientY - sy;
      if (!dragging) {
        if (isTouch) {
          // Allow horizontal scroll inside the pinned strip on touch; drag when pulling vertically out.
          if (Math.abs(dx) > 12 && Math.abs(dy) < 9) {
            onCancel(mv);
            return;
          }
          if (Math.hypot(dx, dy) <= 10) return;
        } else if (Math.hypot(dx, dy) <= 6) {
          return;
        }
        startDragVisuals(mv.clientX, mv.clientY);
      }
      mv.preventDefault();
      if (floatGhost) {
        floatGhost.style.left = `${mv.clientX - dragTileSize / 2}px`;
        floatGhost.style.top = `${mv.clientY - dragTileSize / 2}px`;
      }
      clearDragHighlights();

      const under = document.elementFromPoint(mv.clientX, mv.clientY) as HTMLElement | null;
      const overPin = cfg.pinIndex != null ? under?.closest<HTMLElement>('.rmt-pin-pill') : null;
      if (overPin && overPin !== el) {
        overPin.classList.add('rmt-pin-drop-target');
        floatGhost?.classList.remove('over-note');
        if (floatHint) floatHint.textContent = 'Move pin';
        eventBus.emit('library:dragPreview', { active: false });
        return;
      }

      const catHit = findCategoryDrop(mv.clientX, mv.clientY);
      if (catHit) {
        catHit.section?.classList.add('rmt-section-drop-target');
        catHit.insertBefore?.classList.add('rmt-icon-insert-before');
        catHit.dockChip?.classList.add('active');
        floatGhost?.classList.remove('over-note');
        if (floatHint) floatHint.textContent = `+ ${catHit.categoryLabel}`;
        eventBus.emit('library:dragPreview', { active: false });
        return;
      }

      // Over workspace: keep preview probe armed even between notes so playhead tracking
      // seamlessly updates the ghost as notes scroll beneath a stationary cursor.
      if (floatHint) floatHint.textContent = '';
      const overChrome = !!under?.closest('.top-bar, .second-top-bar, .rmt-drop-cats-dock, .rmt-modal-backdrop.open, .rmt-lib-backdrop.open');
      if (overChrome) {
        floatGhost?.classList.remove('over-note');
        eventBus.emit('library:dragPreview', { active: false });
        return;
      }
      const targetId = pickCanvasTargetId(mv.clientX, mv.clientY);
      floatGhost?.classList.toggle('over-note', targetId != null);
      if (resolved) {
        eventBus.emit('library:dragPreview', {
          active: true,
          moduleData: { ...resolved, filename: cfg.id },
          clientX: mv.clientX,
          clientY: mv.clientY,
        });
      }
    };

    const onCancel = (ev: PointerEvent) => {
      if (finished || ev.pointerId !== pointerId) return;
      finished = true;
      cleanup();
    };

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || finished) return;
      ev.preventDefault();
      finished = true;
      cleanup();
    };

    const onUp = async (up: PointerEvent) => {
      if (finished || up.pointerId !== pointerId) return;
      finished = true;
      const wasDragging = dragging;
      const catHit = wasDragging ? findCategoryDrop(up.clientX, up.clientY) : null;
      const under = document.elementFromPoint(up.clientX, up.clientY) as HTMLElement | null;
      const overPin = wasDragging && cfg.pinIndex != null ? under?.closest<HTMLElement>('.rmt-pin-pill') : null;
      const dropTargetId = wasDragging ? pickCanvasTargetId(up.clientX, up.clientY) : null;
      const releasedInside = el.contains(up.target as Node) && Math.hypot(up.clientX - sx, up.clientY - sy) <= 6;
      cleanup();

      if (wasDragging) {
        // Suppress the trailing synthetic click (e.g. if a drag began and ended over the unpin ×).
        const swallowClick = (ce: MouseEvent) => {
          ce.stopPropagation();
          ce.preventDefault();
        };
        el.addEventListener('click', swallowClick, { capture: true, once: true });
        setTimeout(() => el.removeEventListener('click', swallowClick, { capture: true }), 80);

        if (overPin && overPin !== el && cfg.pinIndex != null) {
          movePinTile(cfg.pinIndex, Number(overPin.dataset.pinIdx));
          return;
        }
        const score = resolved ?? await getScore();
        if (!score) return;
        const bridge = getPlayerBridge();
        if (catHit) {
          const meta = cfg.getMeta();
          const addedName = menuBar.addModuleToCategory(catHit.categoryId, meta.name || cfg.label, score, meta, catHit.insertBefore);
          if (addedName) {
            bridge?.notify(`Added "${addedName}" to ${catHit.categoryLabel}`, 'success', 2200);
          }
          return;
        }
        if (dropTargetId != null) {
          await bridge?.importModuleAtTarget({
            targetNoteId: dropTargetId,
            moduleData: score,
            clientX: up.clientX,
            clientY: up.clientY,
            label: cfg.label,
          });
        } else {
          bridge?.notify('Drop onto a note, BaseNote, or a category row.', 'info', 1800);
        }
        return;
      }

      // Clean click/tap without dragging inserts onto the currently selected note,
      // unless initiated on a sub-button (such as the pinned pill's unpin ×).
      if (startedOnTapIgnore || !releasedInside) return;
      const score = resolved ?? await scorePromise;
      if (!score) return;
      const bridge = getPlayerBridge();
      if (!bridge) return;
      const sel = bridge.getSelectedNote();
      await bridge.importModuleAtTarget({
        targetNoteId: sel ? sel.id : 0,
        moduleData: score,
        clientX: up.clientX,
        clientY: up.clientY,
        label: cfg.label,
      });
    };

    // Ignore `lostpointercapture` bubbling up from child spans/badges under a touch pointer.
    const onLostCapture = (ev: PointerEvent) => {
      if (ev.target !== el) return;
      onCancel(ev);
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    el.addEventListener('lostpointercapture', onLostCapture);
    window.addEventListener('keydown', onKey, true);
  });
}

function searchFullLibraryForInline(rawQuery: string, limit = 24): { total: number; items: UnifiedCard[] } {
  const q = normalizeSearchDash(rawQuery.trim());
  if (!q) return { total: 0, items: [] };
  const rangeMatch = q.match(/^(\d+(?:\.\d+)?)\s*(?:\.\.|-)\s*(\d+(?:\.\d+)?)c?$/);
  const approxCentsMatch = !rangeMatch ? q.match(/^~?(\d+(?:\.\d+)?)c$/) : null;
  const terms = (!rangeMatch && !approxCentsMatch) ? q.split(/\s+/).filter(Boolean) : [];
  const all = buildCards('all');
  const matches = all.filter((c) => {
    if (rangeMatch) {
      if (c.cents == null) return false;
      const lo = Math.min(Number(rangeMatch[1]), Number(rangeMatch[2]));
      const hi = Math.max(Number(rangeMatch[1]), Number(rangeMatch[2]));
      return c.cents >= lo && c.cents <= hi;
    }
    if (approxCentsMatch) {
      return c.cents != null && Math.abs(c.cents - Number(approxCentsMatch[1])) <= 18;
    }
    const hay = normalizeSearchDash(c.searchText);
    return terms.every((t) => hay.includes(t));
  });
  if (!rangeMatch && !approxCentsMatch) {
    const rank = (c: UnifiedCard): number => {
      const ivRatio = c.interval ? c.interval.ratio.toLowerCase() : '';
      const ivFlip = c.interval ? formatIntervalRatio(c.interval, 'down').toLowerCase() : '';
      const ttl = c.title.toLowerCase();
      if (ivRatio === q || ivFlip === q || ttl === q || c.progression?.numerals.toLowerCase() === q) return 0;
      if (ttl.startsWith(q) || c.subtitle.toLowerCase().startsWith(q)) return 1;
      return 2;
    };
    matches.sort((a, b) => rank(a) - rank(b));
  }
  return { total: matches.length, items: matches.slice(0, limit) };
}

let inlineSearchSeq = 0;

async function renderInlineLibrarySearch(query: string): Promise<void> {
  const seq = ++inlineSearchSeq;
  const iconsContainer = document.querySelector<HTMLElement>('.icons-container');
  if (!iconsContainer) return;
  const trimmed = query.trim();
  const existing = iconsContainer.querySelector<HTMLElement>(':scope > .rmt-inline-search-section');
  if (!trimmed) {
    existing?.remove();
    return;
  }
  await Promise.all([ensureShippedLoaded(), refreshLocalEntries()]);
  if (seq !== inlineSearchSeq) return;

  const { total, items } = searchFullLibraryForInline(trimmed, 24);
  if (total === 0) {
    existing?.remove();
    return;
  }

  let section = iconsContainer.querySelector<HTMLElement>(':scope > .rmt-inline-search-section');
  if (!section) {
    section = document.createElement('div');
    section.className = 'library-section rmt-inline-search-section';
    const actionRow = iconsContainer.querySelector(':scope > .library-actions-row');
    const prevSep = actionRow?.previousElementSibling?.classList.contains('separator') ? actionRow.previousElementSibling : actionRow;
    if (prevSep && prevSep.parentElement === iconsContainer) iconsContainer.insertBefore(section, prevSep);
    else iconsContainer.appendChild(section);
  }

  const pinnedSet = new Set(loadPinnedTiles().map((p) => p.id));
  const playingId = getAuditioningId();
  section.innerHTML = `
    <div class="rmt-inline-search-head">
      <span class="rmt-inline-search-title">Library Catalog</span>
      <span class="rmt-inline-search-count">${total} match${total === 1 ? '' : 'es'} · drag onto a note or category</span>
      <button type="button" class="rmt-inline-open-all" data-role="open-all">Open all in Browser →</button>
    </div>
    <div class="rmt-inline-search-grid">
      ${items.map((c, idx) => {
        const pinned = pinnedSet.has(c.pinId);
        const playing = playingId === c.id;
        return `
          <div class="rmt-inline-result-chip" data-res-idx="${idx}" style="--pin-accent:${escapeHtml(safeCssAccent(c.accent))}" title="${escapeHtml(c.title)} — ${escapeHtml(c.subtitle)}. Drag to a note or category row, or click to insert.">
            <span class="rmt-inline-res-badge">${escapeHtml(c.badge)}</span>
            <span class="rmt-inline-res-body">
              <span class="rmt-inline-res-name">${escapeHtml(c.title)}</span>
              <span class="rmt-inline-res-sub">${escapeHtml(c.subtitle)}</span>
            </span>
            <button type="button" class="rmt-inline-res-btn ${playing ? 'playing' : ''}" data-act="play" title="Audition" aria-label="Audition ${escapeHtml(c.title)}">${playing ? '■' : '▶'}</button>
            <button type="button" class="rmt-inline-res-btn ${pinned ? 'pinned' : ''}" data-act="pin" title="${pinned ? 'Unpin from quick strip' : 'Pin to quick strip'}" aria-label="Pin ${escapeHtml(c.title)}">📌</button>
          </div>
        `;
      }).join('')}
    </div>
  `;

  section.querySelector<HTMLButtonElement>('[data-role="open-all"]')?.addEventListener('click', () => {
    void openLibraryBrowser({ tab: 'all', query: trimmed });
  });

  section.querySelectorAll<HTMLElement>('.rmt-inline-result-chip').forEach((chip) => {
    const card = items[Number(chip.dataset.resIdx)];
    if (!card) return;
    chip.querySelector<HTMLButtonElement>('[data-act="play"]')?.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      await safeAuditionCard(card);
      void renderInlineLibrarySearch(trimmed);
    });
    chip.querySelector<HTMLButtonElement>('[data-act="pin"]')?.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      await handleTogglePinCard(card);
      void renderInlineLibrarySearch(trimmed);
    });
    attachModuleTilePointerDrag(chip, {
      id: card.id,
      label: card.title,
      badge: card.interval ? formatIntervalRatio(card.interval, direction) : card.badge,
      accent: card.accent,
      showCategoryDockOnDrag: true,
      ignoreSelector: '.rmt-inline-res-btn',
      resolveScore: async () => (await compileCardScore(card))?.score ?? null,
      getMeta: () => buildMetaForCard(card),
    });
  });

  requestAnimationFrame(() => menuBar.expandForSearch());
}

export function initLibraryBrowserAndPins(): void {
  if (initialized) return;
  initialized = true;
  eventBus.on('library:openBrowser', (opts) => {
    void openLibraryBrowser(opts ?? {});
  });

  eventBus.on('library:searchChanged', ({ query }) => {
    void renderInlineLibrarySearch(query);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen) {
      // Yield to any dialog modal, popover, confirm dialog, or command palette stacked above the Library.
      if (hasOpenModalOverlay() || document.querySelector('.rmt-pal-backdrop')) return;
      e.preventDefault();
      e.stopPropagation();
      closeLibraryBrowser();
      return;
    }
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable) return;
    if ((e.key === 'l' || e.key === 'L') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (isOpen) closeLibraryBrowser();
      else void openLibraryBrowser();
    }
  });

  // Mount the pinned quick strip inside the scrollable .icons-wrapper right above
  // .icons-container so it sits beneath the floating toolbar at rest and scrolls away
  // cleanly with the rest of the module categories.
  let syncedBarHeightForStrip = false;
  const mountStrip = () => {
    const wrapper = document.querySelector<HTMLElement>('.second-top-bar .icons-wrapper');
    const container = wrapper?.querySelector<HTMLElement>(':scope > .icons-container');
    if (!wrapper || !container) return;
    // Remove any copy mounted outside .icons-wrapper (e.g. from HMR).
    document.querySelectorAll<HTMLElement>('.library-body > .rmt-pinned-strip').forEach((old) => old.remove());
    let strip = wrapper.querySelector<HTMLElement>(':scope > .rmt-pinned-strip');
    const created = !strip;
    if (!strip) {
      strip = document.createElement('div');
      strip.className = 'rmt-pinned-strip';
      strip.setAttribute('aria-label', 'Pinned library shortcuts');
      wrapper.insertBefore(strip, container);
    }
    const pins = loadPinnedTiles();
    const showCents = getLibraryShowCents();
    strip.innerHTML = `<span class="rmt-pin-label" title="Drag onto a workspace note or into any category below; drag sideways onto another pin to reorder; click to insert onto selected note">Pinned</span>`
      + pins.map((p, idx) => {
          const meta = buildMetaForPin(p);
          const centsText = showCents && typeof meta.cents === 'number' && Number.isFinite(meta.cents)
            ? formatPinCentsLabel(meta.cents)
            : '';
          return `
          <div class="rmt-pin-pill" data-pin-idx="${idx}" style="--pin-accent:${escapeHtml(safeCssAccent(p.accent))}" title="${escapeHtml(p.label)} (${escapeHtml([p.badge, centsText].filter(Boolean).join(' · '))}) — Drag onto a note or category, reorder pins, or click to insert">
            <span class="rmt-pin-name">${escapeHtml(p.label)}</span>
            ${p.badge ? `<span class="rmt-pin-badge">${escapeHtml(p.badge)}</span>` : ''}
            ${centsText ? `<span class="rmt-pin-cents">${escapeHtml(centsText)}</span>` : ''}
            <button type="button" class="rmt-pin-unpin" data-unpin-id="${escapeHtml(p.id)}" aria-label="Unpin ${escapeHtml(`${p.label} ${p.badge || ''}`.trim())}">×</button>
          </div>
        `;
        }).join('')
      + `<button type="button" class="rmt-pin-browse" title="Browse 249 intervals, 60 chords, 118 progressions & uploads">+ Library</button>`;

    strip.querySelector('.rmt-pin-browse')?.addEventListener('click', () => void openLibraryBrowser());

    strip.querySelectorAll<HTMLElement>('.rmt-pin-pill').forEach((el) => {
      const idx = Number(el.dataset.pinIdx);
      const pin = pins[idx];
      if (!pin) return;
      el.querySelector<HTMLButtonElement>('.rmt-pin-unpin')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const wasPinned = isPinned(pin.id);
        togglePinTile(pin);
        if (wasPinned && isPinned(pin.id)) {
          getPlayerBridge()?.notify('Could not update pinned tiles — browser storage is full.', 'error', 3500);
        }
      });

      attachModuleTilePointerDrag(el, {
        id: pin.id,
        label: pin.label,
        badge: pin.badge,
        accent: pin.accent,
        pinIndex: idx,
        tapIgnoreSelector: '.rmt-pin-unpin',
        resolveScore: () => resolvePinnedTileScore(pin),
        getMeta: () => buildMetaForPin(pin),
      });
    });

    if (created || !syncedBarHeightForStrip) {
      syncedBarHeightForStrip = true;
      requestAnimationFrame(() => menuBar.refreshDefaultHeight());
    }
  };

  eventBus.on('toolbar:built', mountStrip);
  eventBus.on('library:pinsChanged', mountStrip);
  eventBus.on('settings:changed', ({ path }) => {
    if (!path || path === '' || path.startsWith('library')) mountStrip();
  });
  eventBus.on('library:dropModeChanged', () => { if (isOpen) renderShell(); });
  // In case toolbar was already created before subscription.
  setTimeout(mountStrip, 120);
}
