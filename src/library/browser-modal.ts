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
  HUB_MAX_BYTES,
  remoteLibraryClient,
  runModuleSafetyPreflight,
  getHubApiBaseUrl,
  setHubApiBaseUrl,
  hasCustomHubApiOverride,
  type HubHealth,
  type HubModuleSummary,
  type HubUser,
  type ModDecision,
  type ModQueuePendingItem,
  type ModQueueReportItem,
} from './remote-client.ts';
import { isSafeRelativeAssetPath } from '../audio/mix-sanitize.ts';
import { bindModalStack, hasOpenModalOverlay } from '../ui/modal-stack.ts';
import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml } from '../utils/html-escape.ts';
import { getPlayerBridge } from '../store/player-bridge.ts';
import type { DropMode } from '../module-placement.ts';
import { menuBar } from '../menu/menu-bar.ts';
import { renderModuleIcon } from '../menu/icon-factory.ts';

type BrowserTab = 'all' | 'intervals' | 'chords' | 'progressions' | 'melodies' | 'scale-systems' | 'custom' | 'local' | 'community' | 'mod';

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
let pitchAnchor: 'resolve' | 'base' = 'resolve';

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
let modQueueSeq = 0;
let modQueueAbort: AbortController | null = null;
let localEntries: LocalUserModule[] = [];
let communityEntries: HubModuleSummary[] = [];
let communityStatus: 'idle' | 'loading' | 'unconfigured' | 'error' | 'ready' = 'idle';
let communityError = '';
let hubUser: HubUser | null = null;
let hubHealth: HubHealth | null = null;
let modPending: ModQueuePendingItem[] = [];
let modReports: ModQueueReportItem[] = [];
let modStatus: 'idle' | 'loading' | 'error' | 'ready' = 'idle';
let modError = '';
const starredSlugs = new Set<string>();
let filteredCache: UnifiedCard[] = [];

const shippedScoreCache = new Map<string, InputScore>();

function safeCssAccent(raw: unknown, fallback = '#ffa800'): string {
  return sanitizeAccentColor(raw) ?? fallback;
}

function isValidVersion(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

function enforceHubTab(): boolean {
  const hubEnabled = remoteLibraryClient.isConfigured();
  if (!hubEnabled && (activeTab === 'community' || activeTab === 'mod')) {
    activeTab = 'progressions';
  }
  return hubEnabled;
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

function isModerator(): boolean {
  return hubUser?.role === 'moderator' || hubUser?.role === 'admin';
}

async function refreshHubSession(): Promise<boolean> {
  const seq = ++hubSessionSeq;
  hubSessionAbort?.abort();
  hubSessionAbort = null;
  if (!enforceHubTab()) {
    const hadMod = isModerator();
    hubUser = null;
    hubHealth = null;
    return hadMod;
  }
  const ctrl = new AbortController();
  hubSessionAbort = ctrl;
  const prevRole = hubUser?.role ?? null;
  const prevProviders = JSON.stringify(hubHealth?.providers ?? null);
  const [meRes, healthRes] = await Promise.all([
    remoteLibraryClient.getMe(ctrl.signal).catch(() => ({ user: null })),
    remoteLibraryClient.getHealth(ctrl.signal).catch(() => null),
  ]);
  if (seq !== hubSessionSeq) return false;
  if (hubSessionAbort === ctrl) hubSessionAbort = null;
  hubUser = meRes.user;
  hubHealth = healthRes;
  if (!isModerator() && activeTab === 'mod') {
    activeTab = remoteLibraryClient.isConfigured() ? 'community' : 'progressions';
  }
  return (hubUser?.role ?? null) !== prevRole || JSON.stringify(hubHealth?.providers ?? null) !== prevProviders;
}

async function refreshCommunityEntries(): Promise<void> {
  const seq = ++communitySeq;
  communityAbort?.abort();
  communityAbort = null;
  if (!enforceHubTab()) {
    communityStatus = 'unconfigured';
    communityEntries = [];
    hubUser = null;
    hubHealth = null;
    if (isOpen) renderShell();
    return;
  }
  const ctrl = new AbortController();
  communityAbort = ctrl;
  communityStatus = 'loading';
  communityError = '';
  renderGridOnly();
  try {
    const [sessionChanged, res] = await Promise.all([
      refreshHubSession(),
      remoteLibraryClient.listModules(
        { q: searchQuery.trim() || undefined, sort: sortBy === 'name' ? 'newest' : 'popular', limit: 60 },
        ctrl.signal,
      ),
    ]);
    if (seq !== communitySeq) return;
    if (communityAbort === ctrl) communityAbort = null;
    const rawItems = Array.isArray(res.items) ? res.items : [];
    communityEntries = rawItems.filter((item): item is HubModuleSummary => (
      Boolean(item) && typeof item === 'object' &&
      typeof item.slug === 'string' && item.slug.length > 0 &&
      typeof item.title === 'string' &&
      typeof item.authorHandle === 'string' &&
      isValidVersion(item.latestVersion)
    ));
    starredSlugs.clear();
    for (const item of communityEntries) {
      if (item.viewerStarred) starredSlugs.add(item.slug);
    }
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
    communityStatus = 'error';
    communityError = e instanceof Error ? e.message : 'Failed to load community modules.';
    if (isOpen) renderGridOnly();
  }
}

async function refreshModQueue(): Promise<void> {
  const seq = ++modQueueSeq;
  modQueueAbort?.abort();
  modQueueAbort = null;
  if (!enforceHubTab()) {
    modStatus = 'error';
    modError = 'Hub API URL is not configured.';
    if (isOpen) renderShell();
    return;
  }
  const ctrl = new AbortController();
  modQueueAbort = ctrl;
  modStatus = 'loading';
  modError = '';
  renderGridOnly();
  try {
    await refreshHubSession();
    if (seq !== modQueueSeq) return;
    if (!isModerator()) {
      modStatus = 'error';
      modError = 'Moderator or admin sign-in required.';
    } else {
      const q = await remoteLibraryClient.getModQueue(ctrl.signal);
      if (seq !== modQueueSeq) return;
      modPending = Array.isArray(q?.pending) ? q.pending : [];
      modReports = Array.isArray(q?.reports) ? q.reports : [];
      modStatus = 'ready';
    }
  } catch (e) {
    if (seq !== modQueueSeq) return;
    modStatus = 'error';
    modError = e instanceof Error ? e.message : 'Failed to load moderation queue.';
  } finally {
    if (modQueueAbort === ctrl) modQueueAbort = null;
  }
  if (seq === modQueueSeq && isOpen) renderShell();
}

function renderCommunityAuthHtml(): string {
  if (!remoteLibraryClient.isConfigured()) return '';
  if (hubUser) {
    return `<span class="rmt-hub-auth-pill">Signed in as <strong>@${escapeHtml(hubUser.handle)}</strong> (${escapeHtml(hubUser.role)})</span><button type="button" class="rmt-btn-sec rmt-btn-xs" data-action="hub-logout">Sign out</button>`;
  }
  const ghOn = hubHealth?.providers ? hubHealth.providers.github : true;
  const ggOn = hubHealth?.providers ? hubHealth.providers.google : true;
  const links: string[] = [];
  if (ghOn) {
    const gh = remoteLibraryClient.getOAuthLoginUrl('github') || '#';
    links.push(`<a class="rmt-link-btn" href="${escapeHtml(gh)}">Sign in: GitHub</a>`);
  }
  if (ggOn) {
    const gg = remoteLibraryClient.getOAuthLoginUrl('google') || '#';
    links.push(`<a class="rmt-link-btn" href="${escapeHtml(gg)}">Google</a>`);
  }
  if (links.length === 0) {
    return `<span class="rmt-hub-auth-pill">Read-only mode (OAuth providers not configured yet)</span>`;
  }
  return links.join('');
}

function updateCommunityAuthStrip(): void {
  const el = drawerEl?.querySelector<HTMLElement>('[data-role="hub-auth-strip"]');
  if (el) el.innerHTML = renderCommunityAuthHtml();
}

async function handleToggleStar(cm: HubModuleSummary): Promise<void> {
  const bridge = getPlayerBridge();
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
    bridge?.notify(e instanceof Error ? e.message : 'Could not update star.', 'error');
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

function openReportDialog(cm: HubModuleSummary): void {
  const bridge = getPlayerBridge();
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
        <label class="rmt-field"><span>Reason</span>
          <select data-r="reason">
            <option value="copyright_dmca">Copyright / DMCA</option>
            <option value="spam">Spam or duplicate</option>
            <option value="abusive_metadata">Abusive or misleading metadata</option>
            <option value="performance_dos">Performance / extreme voice flood</option>
            <option value="other">Other</option>
          </select>
        </label>
        <label class="rmt-field"><span>Details (plain text, optional)</span>
          <textarea data-r="details" rows="3" maxlength="600" placeholder="Include helpful context for moderators…"></textarea>
        </label>
        <div class="rmt-pub-status" data-r="status"></div>
      </div>
      <div class="rmt-modal-foot">
        <button type="button" class="rmt-btn-sec" data-close>Cancel</button>
        <button type="button" class="rmt-btn-danger" data-r="submit">Submit Report</button>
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
    submitBtn.disabled = true;
    statusNode.textContent = 'Submitting report…';
    try {
      const reason = overlay.querySelector<HTMLSelectElement>('[data-r="reason"]')!.value;
      const details = overlay.querySelector<HTMLTextAreaElement>('[data-r="details"]')!.value.trim();
      await remoteLibraryClient.reportModule(cm.slug, reason, details, activeUser.csrfToken);
      bridge?.notify('Report submitted for moderator review.', 'success', 3500);
      close();
    } catch (e) {
      statusNode.textContent = e instanceof Error ? e.message : 'Report submission failed.';
      submitBtn.disabled = false;
    }
  });
  document.body.appendChild(overlay);
  unbindStack = bindModalStack(overlay, close);
}

function renderModQueueHtml(): string {
  const pendingHtml = modPending.length === 0
    ? '<p class="rmt-lib-foot-muted">No pending submissions.</p>'
    : modPending.map((item) => `
      <div class="rmt-mod-row">
        <div class="rmt-mod-meta">
          <strong>${escapeHtml(item.title)}</strong>
          <code>${escapeHtml(item.slug)} · ${escapeHtml(item.kind)} · ${escapeHtml(item.license)} · ${Number(item.note_count) || 0} notes · by @${escapeHtml(item.author_handle)}</code>
          ${item.description ? `<div>${escapeHtml(item.description)}</div>` : ''}
        </div>
        <div class="rmt-mod-actions">
          <button type="button" class="rmt-btn-sec rmt-btn-xs" data-mod-preview="${escapeHtml(item.slug)}" data-mod-ver="${Number(item.latest_version) || 1}">Preview Sandbox</button>
          <button type="button" class="rmt-btn-accent rmt-btn-xs" data-mod-dec="approve" data-mod-id="${escapeHtml(item.id)}">Approve</button>
          <button type="button" class="rmt-btn-sec rmt-btn-xs" data-mod-dec="unlist" data-mod-id="${escapeHtml(item.id)}">Unlist</button>
          <button type="button" class="rmt-btn-danger rmt-btn-xs" data-mod-dec="remove" data-mod-id="${escapeHtml(item.id)}">Remove</button>
          <button type="button" class="rmt-btn-danger rmt-btn-xs" data-mod-dec="ban_hash" data-mod-id="${escapeHtml(item.id)}">Ban SHA-256</button>
        </div>
      </div>
    `).join('');

  const reportsHtml = modReports.length === 0
    ? '<p class="rmt-lib-foot-muted">No open abuse or DMCA reports.</p>'
    : modReports.map((rep) => `
      <div class="rmt-mod-row">
        <div class="rmt-mod-meta">
          <strong>${escapeHtml(rep.module_title)}</strong>
          <code>reason: ${escapeHtml(rep.reason)} · status: ${escapeHtml(rep.module_status)} · reported by @${escapeHtml(rep.reporter_handle)}</code>
          ${rep.details ? `<div>${escapeHtml(rep.details)}</div>` : ''}
        </div>
        <div class="rmt-mod-actions">
          <button type="button" class="rmt-btn-sec rmt-btn-xs" data-mod-preview="${escapeHtml(rep.module_slug)}" data-mod-ver="${Number(rep.module_version) || 1}">Preview Sandbox</button>
          <button type="button" class="rmt-btn-sec rmt-btn-xs" data-mod-dismiss="${escapeHtml(rep.id)}">Dismiss Report</button>
          <button type="button" class="rmt-btn-danger rmt-btn-xs" data-mod-dec="remove" data-mod-id="${escapeHtml(rep.module_id)}">Remove Module</button>
          <button type="button" class="rmt-btn-danger rmt-btn-xs" data-mod-dec="ban_hash" data-mod-id="${escapeHtml(rep.module_id)}">Ban SHA-256</button>
        </div>
      </div>
    `).join('');

  return `
    <div class="rmt-mod-panel">
      <h4>Pending Submissions (${modPending.length})</h4>
      ${pendingHtml}
      <h4>Open Reports (${modReports.length})</h4>
      ${reportsHtml}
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

  if (tab === 'all' || tab === 'local') {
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

  if (tab === 'community' && remoteLibraryClient.isConfigured()) {
    for (const cm of communityEntries) {
      if (!cm || typeof cm.slug !== 'string' || typeof cm.title !== 'string' || !isValidVersion(cm.latestVersion)) continue;
      const ver = cm.latestVersion;
      const author = typeof cm.authorHandle === 'string' ? cm.authorHandle : 'unknown';
      const license = typeof cm.license === 'string' && cm.license.trim() ? cm.license : '?';
      const desc = typeof cm.description === 'string' ? cm.description : '';
      const tags = Array.isArray(cm.tags) ? cm.tags.filter((t): t is string => typeof t === 'string') : [];
      const stats = cm.stats && typeof cm.stats === 'object' ? cm.stats : null;
      cards.push({
        id: `hub:${cm.slug}@v${ver}`,
        pinId: `pin:hub:${cm.slug}@v${ver}`,
        kind: 'community',
        title: cm.title,
        subtitle: `by @${author} · ${Number(cm.noteCount) || 0} notes · ★${Number(cm.starsCount) || 0}`,
        badge: license.replace('-1.0', '').replace('-4.0', ''),
        accent: 'rgba(56,189,248,0.85)',
        searchText: `${cm.title} ${desc} ${author} ${tags.join(' ')}`.toLowerCase(),
        note: desc + (stats?.heavyWarning ? ` [Heavy: ${Number(stats.maxPolyphony) || 0} max voices]` : ''),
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

function toPinTile(card: UnifiedCard, scoreCache?: InputScore): PinnedTile {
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
    scoreCache,
  };
}

async function insertCard(card: UnifiedCard): Promise<void> {
  const bridge = getPlayerBridge();
  if (!bridge) return;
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
  try {
    const compiled = await compileCardScore(card);
    if (!compiled) return;
    if (!card.community) {
      const existingNotes = bridge.getModule()?.notes ?? {};
      const existingCount = Object.keys(existingNotes).filter((k) => Number(k) !== 0).length;
      const inSandbox = bridge.getSandboxState() !== null;
      if ((inSandbox || existingCount > 0) && typeof window !== 'undefined') {
        const ok = window.confirm(`Replace your current workspace piece with "${card.title}"? (Undo will remain available during this session.)`);
        if (!ok) return;
      }
    }
    recordRecentItem(card.id);
    if (card.community) {
      await bridge.loadScoreObject(compiled.score, card.title, {
        slug: card.community.slug,
        version: card.community.latestVersion,
        title: card.community.title,
        author: card.community.authorHandle,
        license: card.community.license,
      });
    } else {
      await bridge.loadScoreObject(compiled.score, card.title);
    }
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
      ${(mode === 'before' || mode === 'land-on') ? `
        <label class="rmt-lib-inline-check" title="Anchor backward pitch to resolve onto target note">
          <input type="checkbox" data-role="pitch-resolve" ${pitchAnchor === 'resolve' ? 'checked' : ''}>
          <span>Resolve pitch</span>
        </label>
      ` : ''}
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
    const hubEnabled = remoteLibraryClient.isConfigured();
    return `
      <div class="rmt-lib-facets rmt-lib-local-bar">
        <button type="button" class="rmt-btn-accent" data-action="save-current">+ Save Current Piece / Module</button>
        <button type="button" class="rmt-btn-sec" data-action="upload-local">Upload JSON Safely…</button>
        ${hubEnabled ? '<button type="button" class="rmt-btn-sec" data-action="open-publish">Publish to Community…</button>' : ''}
        <input type="file" accept=".json,application/json" data-role="local-file-input" style="display:none">
      </div>
    `;
  }
  if (activeTab === 'community') {
    if (!remoteLibraryClient.isConfigured()) return '';
    const url = getHubApiBaseUrl() ?? '';
    const customOverride = hasCustomHubApiOverride();
    return `
      <div class="rmt-lib-facets rmt-lib-local-bar">
        <button type="button" class="rmt-btn-accent" data-action="open-publish">Publish Safely…</button>
        <button type="button" class="rmt-btn-sec" data-action="refresh-hub">Refresh</button>
        <input type="url" class="rmt-lib-hub-url" data-role="hub-url" value="${escapeHtml(url)}" placeholder="Hub API URL (e.g. https://hub.rmt.world/api/v1)">
        ${customOverride ? '<button type="button" class="rmt-btn-sec rmt-btn-xs" data-action="reset-hub-url" title="Clear local hub URL override">Custom hub ×</button>' : ''}
        <button type="button" class="rmt-btn-sec" data-action="save-hub-url">Connect</button>
        <span class="rmt-hub-auth-strip" data-role="hub-auth-strip">${renderCommunityAuthHtml()}</span>
      </div>
    `;
  }
  if (activeTab === 'mod') {
    return `
      <div class="rmt-lib-facets rmt-lib-local-bar">
        <button type="button" class="rmt-btn-sec" data-action="refresh-mod">Refresh Queue</button>
        <span class="rmt-hub-auth-strip" data-role="hub-auth-strip">${renderCommunityAuthHtml()}</span>
      </div>
    `;
  }
  return '';
}

function renderCardHtml(c: UnifiedCard, pinnedSet: Set<string>, playingId: string | null): string {
  const pinned = pinnedSet.has(c.pinId);
  const playing = playingId === c.id;
  const sel = selectedCardId === c.id;
  return `
    <div class="rmt-lib-card ${sel ? 'selected' : ''}" data-card-id="${escapeHtml(c.id)}" tabindex="0" style="--card-accent:${escapeHtml(safeCssAccent(c.accent))}">
      <div class="rmt-lib-card-top">
        <span class="rmt-lib-card-badge">${escapeHtml(c.badge)}</span>
        <div class="rmt-lib-card-btns">
          ${c.community ? `<button type="button" class="rmt-mini-btn ${starredSlugs.has(c.community.slug) ? 'pinned' : ''}" data-act="star" title="${starredSlugs.has(c.community.slug) ? 'Remove star' : 'Star module'}" aria-label="Star ${escapeHtml(c.title)}">${starredSlugs.has(c.community.slug) ? '★' : '☆'}</button>` : ''}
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
    if (communityStatus === 'unconfigured') {
      grid.innerHTML = `<div class="rmt-lib-empty">
        <strong>Community Hub ready to connect.</strong>
        <p>Enter your deployed Cloudflare Worker API URL above (<code>worker/</code> is included in this repository with D1, R2, OAuth, Turnstile, and fuel-capped canonical validation), or use <strong>My Library</strong> to save and safely validate local uploads offline.</p>
      </div>`;
      if (countEl) countEl.textContent = 'Offline / unconfigured';
      return;
    }
    if (communityStatus === 'loading') {
      grid.innerHTML = `<div class="rmt-lib-empty">Loading verified community modules…</div>`;
      if (countEl) countEl.textContent = '…';
      return;
    }
    if (communityStatus === 'error') {
      grid.innerHTML = `<div class="rmt-lib-empty">Could not reach Community Hub: ${escapeHtml(communityError)}</div>`;
      if (countEl) countEl.textContent = 'Error';
      return;
    }
  }

  if (activeTab === 'mod') {
    filteredCache = [];
    if (modStatus === 'loading') {
      grid.innerHTML = `<div class="rmt-lib-empty">Loading moderation queue…</div>`;
      if (countEl) countEl.textContent = '…';
    } else if (modStatus === 'error') {
      grid.innerHTML = `<div class="rmt-lib-empty">${escapeHtml(modError)}</div>`;
      if (countEl) countEl.textContent = 'Restricted';
    } else {
      grid.innerHTML = renderModQueueHtml();
      if (countEl) countEl.textContent = `${modPending.length} pending · ${modReports.length} reports`;
    }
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
      ${card.community ? `<button type="button" class="rmt-btn-sec" data-foot="star">${starredSlugs.has(card.community.slug) ? '★' : '☆'} ${Number(card.community.starsCount) || 0}</button>` : ''}
      ${card.community ? `<button type="button" class="rmt-btn-sec" data-foot="copy-link">Copy Link</button>` : ''}
      ${card.community ? `<button type="button" class="rmt-btn-danger" data-foot="report">Report</button>` : ''}
      ${canOpenFull ? `<button type="button" class="rmt-btn-sec" data-foot="open">${card.kind === 'community' ? 'Preview Sandbox' : 'Open Piece'}</button>` : ''}
      ${canDelete ? `<button type="button" class="rmt-btn-danger" data-foot="delete">Delete</button>` : ''}
      <button type="button" class="rmt-btn-accent" data-foot="insert">Insert → ${escapeHtml(getTargetLabel())}</button>
    </div>
  `;
}

function renderShell(): void {
  if (!drawerEl) return;
  if (searchDebounceTimer !== null) {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
  const hubEnabled = enforceHubTab();
  const tabs: Array<[BrowserTab, string]> = [
    ['progressions', `Progressions (${PROGRESSION_CATALOG.length})`],
    ['chords', `Chords (${CHORD_SHAPES.length})`],
    ['intervals', `Intervals (${INTERVAL_CATALOG.length})`],
    ['melodies', 'Melodies'],
    ['scale-systems', 'Scales'],
    ['custom', 'Pieces'],
    ['local', `My Library (${localEntries.length})`],
    ...(hubEnabled ? [['community', 'Community'] as [BrowserTab, string]] : []),
    ...(hubEnabled && isModerator() ? [['mod', `Mod Queue (${modPending.length + modReports.length})`] as [BrowserTab, string]] : []),
    ['all', 'All'],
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
      ${tabs.map(([id, label]) => `<button type="button" role="tab" aria-selected="${activeTab === id}" class="rmt-lib-tab ${activeTab === id ? 'active' : ''}" data-tab="${id}">${escapeHtml(label)}</button>`).join('')}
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
      if (activeTab === 'community' && remoteLibraryClient.isConfigured()) void refreshCommunityEntries();
      else renderGridOnly();
    }, 80);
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
  drawerEl.querySelector<HTMLInputElement>('[data-role="pitch-resolve"]')?.addEventListener('change', (e) => {
    pitchAnchor = (e.target as HTMLInputElement).checked ? 'resolve' : 'base';
    menuBar.setBackwardPitchAnchor(pitchAnchor);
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
    const compiled = card.kind === 'community' ? await compileCardScore(card) : null;
    const added = togglePinTile(toPinTile(card, compiled?.score));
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
    if (target.dataset.action === 'upload-local') {
      el.querySelector<HTMLInputElement>('[data-role="local-file-input"]')?.click();
      return;
    }
    if (target.dataset.action === 'open-publish') {
      if (!remoteLibraryClient.isConfigured()) return;
      eventBus.emit('hub:openPublish');
      return;
    }
    if (target.dataset.action === 'refresh-hub') {
      void refreshCommunityEntries();
      return;
    }
    if (target.dataset.action === 'refresh-mod') {
      void refreshModQueue();
      return;
    }
    if (target.dataset.action === 'hub-logout') {
      if (!hubUser) return;
      try {
        await remoteLibraryClient.logout(hubUser.csrfToken);
        hubUser = null;
        starredSlugs.clear();
        if (activeTab === 'mod') activeTab = 'community';
        renderShell();
        getPlayerBridge()?.notify('Signed out of Community Hub.', 'info', 2200);
      } catch (err) {
        getPlayerBridge()?.notify(err instanceof Error ? err.message : 'Sign-out failed.', 'error');
      }
      return;
    }
    if (target.dataset.modPreview) {
      const ver = target.dataset.modVer ? Number(target.dataset.modVer) : undefined;
      eventBus.emit('hub:openModule', { slug: target.dataset.modPreview, version: ver });
      closeLibraryBrowser();
      return;
    }
    if (target.dataset.modDec && target.dataset.modId) {
      if (!hubUser) return;
      const decision = target.dataset.modDec as ModDecision;
      if ((decision === 'remove' || decision === 'ban_hash') && !window.confirm(`Confirm moderation action "${decision}" on this module?`)) return;
      try {
        await remoteLibraryClient.decideModModule(target.dataset.modId, decision, '', hubUser.csrfToken);
        getPlayerBridge()?.notify(`Moderation decision "${decision}" applied.`, 'success', 2500);
        await refreshModQueue();
        communityStatus = 'idle';
      } catch (err) {
        getPlayerBridge()?.notify(err instanceof Error ? err.message : 'Moderation action failed.', 'error');
      }
      return;
    }
    if (target.dataset.modDismiss) {
      if (!hubUser) return;
      try {
        await remoteLibraryClient.dismissModReport(target.dataset.modDismiss, hubUser.csrfToken);
        getPlayerBridge()?.notify('Report dismissed.', 'info', 2200);
        await refreshModQueue();
      } catch (err) {
        getPlayerBridge()?.notify(err instanceof Error ? err.message : 'Could not dismiss report.', 'error');
      }
      return;
    }
    if (target.dataset.action === 'save-hub-url') {
      const inp = drawerEl?.querySelector<HTMLInputElement>('[data-role="hub-url"]');
      setHubApiBaseUrl(inp?.value ?? null);
      communityStatus = 'idle';
      renderShell();
      if (remoteLibraryClient.isConfigured()) void refreshCommunityEntries();
      return;
    }
    if (target.dataset.action === 'reset-hub-url') {
      setHubApiBaseUrl(null);
      communityStatus = 'idle';
      renderShell();
      if (remoteLibraryClient.isConfigured()) void refreshCommunityEntries();
      return;
    }
    if (target.dataset.action === 'save-current') {
      const bridge = getPlayerBridge();
      const mod = bridge?.getModule();
      if (!mod) return;
      const suggested = `My Piece ${new Date().toLocaleDateString()}`;
      const name = window.prompt('Save current workspace to My Library as:', suggested);
      if (!name || !name.trim()) return;
      try {
        const json = mod.createModuleJSON();
        const check = await runModuleSafetyPreflight(json, { canonicalizeExpressions: false });
        if (!check.ok || !check.canonicalScore) {
          bridge?.notify(`Could not save: ${check.errors[0]}`, 'error');
          return;
        }
        await saveLocalUserModule({
          name: name.trim(),
          kind: (check.stats?.noteCount ?? 0) > 20 ? 'piece' : 'module',
          description: `Saved from workspace (${check.stats?.noteCount ?? 0} notes).`,
          tags: ['personal'],
          noteCount: check.stats?.noteCount ?? 0,
          score: check.canonicalScore,
        });
        await refreshLocalEntries();
        renderShell();
        bridge?.notify(`Saved "${name.trim()}" to My Library`, 'success');
      } catch (err) {
        bridge?.notify(err instanceof Error ? err.message : 'Could not save to My Library.', 'error');
      }
      return;
    }
    if (target.dataset.tab) {
      activeTab = target.dataset.tab as BrowserTab;
      enforceHubTab();
      facetLimit = 'all'; facetStep = 'all'; facetQuality = 'all'; facetSystem = 'all';
      facetCategory = 'all'; facetResolution = 'all';
      visibleLimit = 80;
      renderShell();
      if (remoteLibraryClient.isConfigured() && activeTab === 'community' && communityStatus === 'idle') void refreshCommunityEntries();
      else if (remoteLibraryClient.isConfigured() && activeTab === 'mod') void refreshModQueue();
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
      } else if (target.dataset.foot === 'report' && card.community) {
        openReportDialog(card.community);
      } else if (target.dataset.foot === 'open') {
        await openCardAsPiece(card);
      } else if (target.dataset.foot === 'delete' && card.local) {
        if (!window.confirm(`Delete "${card.local.name}" from My Library?`)) return;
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
    if (act === 'star' && card.community) {
      e.stopPropagation();
      await handleToggleStar(card.community);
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
  if (opts.tab) activeTab = opts.tab as BrowserTab;
  enforceHubTab();
  if (opts.query != null) searchQuery = opts.query;
  pitchAnchor = menuBar.getBackwardPitchAnchor() === 'base' ? 'base' : 'resolve';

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
  if (remoteLibraryClient.isConfigured() && activeTab === 'community' && communityStatus === 'idle') void refreshCommunityEntries();
  setTimeout(() => {
    drawerEl?.querySelector<HTMLInputElement>('.rmt-lib-search')?.focus();
  }, 20);
}

export function closeLibraryBrowser(): void {
  if (!isOpen) return;
  isOpen = false;
  stopAudition();
  backdropEl?.classList.remove('open');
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

    const startDragVisuals = (x: number, y: number) => {
      dragging = true;
      void getScore();
      el.classList.add('dragging');
      try { el.setPointerCapture(pointerId); } catch {}
      const meta = cfg.getMeta();
      const tileSize = 42;
      floatGhost = document.createElement('div');
      floatGhost.className = 'rmt-drag-tile-ghost';
      const tileWrap = document.createElement('div');
      tileWrap.className = 'rmt-drag-tile-box';
      renderModuleIcon(tileWrap, meta, tileSize, { showCents: false, name: cfg.label });
      floatHint = document.createElement('span');
      floatHint.className = 'rmt-drag-pill-hint';
      floatGhost.appendChild(tileWrap);
      floatGhost.appendChild(floatHint);
      floatGhost.style.left = `${x - tileSize / 2}px`;
      floatGhost.style.top = `${y - tileSize / 2}px`;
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
        floatGhost.style.left = `${mv.clientX - 21}px`;
        floatGhost.style.top = `${mv.clientY - 21}px`;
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
    strip.innerHTML = `<span class="rmt-pin-label" title="Drag onto a workspace note or into any category below; drag sideways onto another pin to reorder; click to insert onto selected note">Pinned</span>`
      + pins.map((p, idx) => `
          <div class="rmt-pin-pill" data-pin-idx="${idx}" style="--pin-accent:${escapeHtml(safeCssAccent(p.accent))}" title="${escapeHtml(p.label)} (${escapeHtml(p.badge || '')}) — Drag onto a note or category, reorder pins, or click to insert">
            <span class="rmt-pin-name">${escapeHtml(p.label)}</span>
            ${p.badge ? `<span class="rmt-pin-badge">${escapeHtml(p.badge)}</span>` : ''}
            <button type="button" class="rmt-pin-unpin" data-unpin-id="${escapeHtml(p.id)}" aria-label="Unpin ${escapeHtml(`${p.label} ${p.badge || ''}`.trim())}">×</button>
          </div>
        `).join('')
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
  eventBus.on('library:dropModeChanged', () => { if (isOpen) renderShell(); });
  // In case toolbar was already created before subscription.
  setTimeout(mountStrip, 120);
}
