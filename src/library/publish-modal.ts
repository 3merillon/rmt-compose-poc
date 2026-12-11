/**
 * Zero-Free-Form-Text CC0-1.0 Publish-to-Community modal (runs live public hub
 * preflight verification, live deterministic derived title preview, allowlisted
 * 4-tag picker, optional private working label, and fail-closed Cloudflare
 * Turnstile verification) + Read-Only Sandbox banner and dynamic `robots`
 * `noindex, nofollow, noarchive` protection for `/?m=<slug>` share links.
 */
import {
  ALLOWED_PUBLIC_KINDS,
  HubApiError,
  MAX_PUBLIC_TAGS,
  PUBLIC_HUB_CONSENT_VERSION,
  PUBLIC_HUB_LICENSE,
  PUBLIC_TAG_GROUPS,
  isAllowedPublicKind,
  remoteLibraryClient,
  runPublicHubPreflight,
  type HubHealth,
  type HubMode,
  type HubUser,
  type PublicHubTag,
  type PublicModuleKind,
  type SafetyCheckResult,
} from './remote-client.ts';
import { notifyCommunityPublished, renderRatioWheelSvg } from './browser-modal.ts';
import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml } from '../utils/html-escape.ts';
import { getPlayerBridge, onPlayerBridgeReady } from '../store/player-bridge.ts';
import { bindModalStack } from '../ui/modal-stack.ts';

interface TurnstileRenderOptions {
  sitekey: string;
  action?: string;
  theme?: 'light' | 'dark' | 'auto';
  callback?: (token: string) => void;
  'expired-callback'?: () => void;
  'error-callback'?: () => void;
}

interface TurnstileApi {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
}

const TURNSTILE_SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TURNSTILE_LOAD_TIMEOUT_MS = 12_000;
const TURNSTILE_SITE_KEY_RE = /^[0-9a-zA-Z_-]{10,64}$/;
const NOINDEX_ROBOTS_CONTENT = 'noindex, nofollow, noarchive';

const KIND_OPTION_LABELS: Readonly<Record<PublicModuleKind, string>> = Object.freeze({
  piece: 'Piece',
  module: 'Module',
  progression: 'Progression',
  chord: 'Chord',
  interval: 'Interval',
  scale: 'Scale',
});

const TAG_GROUP_ENTRIES: ReadonlyArray<readonly [string, readonly PublicHubTag[]]> = [
  ['Tuning', PUBLIC_TAG_GROUPS.tuning],
  ['Texture', PUBLIC_TAG_GROUPS.texture],
  ['Form', PUBLIC_TAG_GROUPS.form],
];

let turnstileLoader: Promise<TurnstileApi> | null = null;
let modalEl: HTMLDivElement | null = null;
let closeActivePublish: (() => void) | null = null;
let bannerEl: HTMLDivElement | null = null;
let openModuleSeq = 0;
let initialized = false;
let bootedFromCommunityShareLink = false;
let capturedInitialRobots = false;
let initialRobotsExisted = false;
let initialRobotsContent = '';

function captureInitialRobotsOnce(): void {
  if (capturedInitialRobots || typeof document === 'undefined') return;
  capturedInitialRobots = true;
  const meta = document.head.querySelector<HTMLMetaElement>('meta[name="robots"]');
  if (meta) {
    initialRobotsExisted = true;
    initialRobotsContent = meta.getAttribute('content') ?? '';
  }
}

function syncRobotsNoIndex(inSandbox: boolean): void {
  if (typeof document === 'undefined') return;
  captureInitialRobotsOnce();
  let meta = document.head.querySelector<HTMLMetaElement>('meta[name="robots"]');
  if (bootedFromCommunityShareLink || inSandbox) {
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'robots');
      document.head.appendChild(meta);
    }
    meta.setAttribute('content', NOINDEX_ROBOTS_CONTENT);
    return;
  }
  if (initialRobotsExisted) {
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'robots');
      document.head.appendChild(meta);
    }
    meta.setAttribute('content', initialRobotsContent);
  } else {
    meta?.remove();
  }
}

function getWindowTurnstile(): TurnstileApi | undefined {
  return (window as unknown as { turnstile?: TurnstileApi }).turnstile;
}

function loadTurnstileApi(): Promise<TurnstileApi> {
  const existing = getWindowTurnstile();
  if (existing) return Promise.resolve(existing);
  if (turnstileLoader) return turnstileLoader;
  turnstileLoader = new Promise<TurnstileApi>((resolve, reject) => {
    let settled = false;
    const script = document.createElement('script');
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      script.remove();
      turnstileLoader = null;
      reject(new Error(message));
    };
    const timer = setTimeout(() => {
      fail('Timed out loading Cloudflare Turnstile verification script.');
    }, TURNSTILE_LOAD_TIMEOUT_MS);
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (settled) return;
      const api = getWindowTurnstile();
      if (api) {
        settled = true;
        clearTimeout(timer);
        resolve(api);
      } else {
        fail('Cloudflare Turnstile script loaded without API handle.');
      }
    };
    script.onerror = () => {
      fail('Could not load Cloudflare Turnstile verification script.');
    };
    document.head.appendChild(script);
  });
  return turnstileLoader;
}

function getEnvTurnstileSiteKey(): string {
  const raw = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_TURNSTILE_SITE_KEY;
  return raw ? raw.trim() : '';
}

function resolveHubMode(health: HubHealth | null): HubMode {
  if (!remoteLibraryClient.isConfigured()) return 'off';
  if (!health) return 'off';
  if (health.hubMode === 'off' || health.hubEnabled === false) return 'off';
  if (health.hubMode === 'read_only' || health.readOnly === true) return 'read_only';
  return 'public';
}

function guessInitialKind(noteCount: number): PublicModuleKind {
  if (noteCount <= 2) return 'interval';
  if (noteCount <= 6) return 'chord';
  if (noteCount <= 24) return 'module';
  return 'piece';
}

function formatPublishApiError(err: unknown): string {
  if (err instanceof HubApiError) {
    const retrySuffix = err.retryAfterSec ? ` Please wait ${err.retryAfterSec}s before retrying.` : '';
    if (err.status === 409) {
      return `Duplicate module: ${err.message || 'An identical musical structure or score is already published.'}`;
    }
    if (err.status === 429) {
      return `Upload quota or rate limit reached: ${err.message || 'Please wait before publishing again.'}${retrySuffix}`;
    }
    if (err.status === 503) {
      if (err.code === 'HUB_OFF' || err.hubMode === 'off') {
        return 'Community Hub is currently offline. You can still export your verified JSON locally.';
      }
      if (err.code === 'HUB_READ_ONLY' || err.code === 'READ_ONLY' || err.hubMode === 'read_only') {
        return 'Read-only mode: new uploads are temporarily paused. You can still export verified JSON locally.';
      }
      return `Publish temporarily paused: ${err.message || 'Safety circuit breaker active.'}${retrySuffix}`;
    }
    if (err.status === 0) {
      return 'Network error while contacting Community Hub. Check your connection or export verified JSON locally.';
    }
    return `${err.message || `Publish failed (${err.status}).`}${retrySuffix}`;
  }
  return err instanceof Error ? err.message : 'Publish failed.';
}

function syncSandboxBanner(): void {
  const bridge = getPlayerBridge();
  const sb = bridge?.getSandboxState() ?? null;
  syncRobotsNoIndex(sb !== null);
  if (!sb) {
    bannerEl?.remove();
    bannerEl = null;
    document.body.classList.remove('rmt-in-sandbox');
    return;
  }
  document.body.classList.add('rmt-in-sandbox');
  if (!bannerEl) {
    bannerEl = document.createElement('div');
    bannerEl.className = 'rmt-sandbox-banner';
    document.body.appendChild(bannerEl);
  }
  const safeVersion = Number.isSafeInteger(sb.version) && sb.version >= 1 ? sb.version : 1;
  bannerEl.innerHTML = `
    <span>Sandbox Preview (read-only): <strong>${escapeHtml(sb.title)}</strong> · @${escapeHtml(sb.author)} · v${safeVersion} · <code>${PUBLIC_HUB_LICENSE}</code> — your workspace is untouched.</span>
    <div class="rmt-sandbox-actions">
      <button type="button" class="rmt-btn-accent" data-sb="copy">Copy into My Workspace</button>
      <button type="button" class="rmt-btn-sec" data-sb="exit">Return to My Piece</button>
    </div>
  `;
  bannerEl.querySelector('[data-sb="copy"]')?.addEventListener('click', () => void bridge?.exitSandbox(true));
  bannerEl.querySelector('[data-sb="exit"]')?.addEventListener('click', () => void bridge?.exitSandbox(false));
}

async function openPublishModal(): Promise<void> {
  closeActivePublish?.();
  const bridge = getPlayerBridge();
  if (bridge?.getSandboxState() !== null) {
    bridge?.notify('Sandbox preview is read-only — copy into your workspace and edit first.', 'info', 3000);
    return;
  }
  const mod = bridge?.getModule();
  if (!mod) return;

  const rawScoreSnapshot = mod.createModuleJSON();
  const initialNoteCount = Array.isArray(rawScoreSnapshot.notes)
    ? rawScoreSnapshot.notes.filter((n) => n && typeof n === 'object' && !(n as { measure?: boolean }).measure).length
    : 0;
  let selectedKind: PublicModuleKind = guessInitialKind(initialNoteCount);
  const selectedTags = new Set<PublicHubTag>();

  const overlay = document.createElement('div');
  overlay.className = 'rmt-modal-backdrop open';
  overlay.innerHTML = `
    <section class="rmt-modal-card wide" role="dialog" aria-modal="true" aria-label="Publish to Community Library">
      <div class="rmt-modal-head">
        <h3>Publish to Community Library (CC0-1.0)</h3>
        <button type="button" class="rmt-close-x" data-close aria-label="Close">×</button>
      </div>
      <div class="rmt-modal-body">
        <div class="rmt-preflight-box" data-role="preflight">Running public hub safety &amp; acoustic verification…</div>
        <div class="rmt-derived-title-box">
          <div style="display:flex;align-items:center;gap:10px">
            <div class="rmt-comm-wheel-wrap" data-role="wheel-preview">${renderRatioWheelSvg(undefined)}</div>
            <div style="min-width:0;flex:1">
              <div class="rmt-derived-title-lbl">Deterministic Public Catalog Title (auto-derived · zero free-form public text)</div>
              <div class="rmt-derived-title-val" data-role="derived-title">Analyzing score…</div>
            </div>
          </div>
        </div>
        <div class="rmt-auth-box" data-role="auth"></div>
        <div class="rmt-field-row">
          <label class="rmt-field"><span>Module Kind</span>
            <select data-f="kind">
              ${ALLOWED_PUBLIC_KINDS.map((k) => `<option value="${k}" ${k === selectedKind ? 'selected' : ''}>${escapeHtml(KIND_OPTION_LABELS[k])}</option>`).join('')}
            </select>
          </label>
          <div class="rmt-field">
            <span>Public License</span>
            <div style="padding:7px 10px;border-radius:8px;border:1px solid var(--v3-border);background:var(--v3-surface-2);color:var(--v3-text);font-weight:700">${PUBLIC_HUB_LICENSE} (Public Domain Dedication)</div>
          </div>
        </div>

        <div class="rmt-field">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
            <span>Classification Tags (select up to ${MAX_PUBLIC_TAGS})</span>
            <code data-role="tag-count" style="font-size:11px;color:var(--v3-muted)">0 / ${MAX_PUBLIC_TAGS} selected</code>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;padding:8px 10px;border-radius:9px;border:1px solid var(--v3-border);background:var(--v3-surface-2)" data-role="tag-picker">
            ${TAG_GROUP_ENTRIES.map(([groupLabel, tags]) => `
              <div class="rmt-tag-picker-group">
                <span class="rmt-tag-picker-lbl">${escapeHtml(groupLabel)}</span>
                <div class="rmt-tag-picker-chips">
                  ${tags.map((tag) => `
                    <label class="rmt-tag-chip" data-tag-chip="${escapeHtml(tag)}">
                      <input type="checkbox" value="${escapeHtml(tag)}" data-tag-box="${escapeHtml(tag)}">
                      <span>${escapeHtml(tag)}</span>
                    </label>
                  `).join('')}
                </div>
              </div>
            `).join('')}
          </div>
        </div>

        <details style="border:1px solid var(--v3-border);border-radius:9px;padding:8px 10px;background:var(--v3-surface-2)">
          <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--v3-text)">Optional private working label <span class="rmt-private-pill" style="margin-left:4px">Private to you</span></summary>
          <label class="rmt-field" style="margin-top:8px">
            <span>Private working label (visible only to you in My Modules — never shown publicly)</span>
            <input type="text" data-f="private-title" maxlength="80" autocomplete="off" placeholder="Optional personal reminder (never displayed in the public catalog)">
          </label>
        </details>

        <label class="rmt-overflow-check" style="align-items:flex-start">
          <input type="checkbox" data-f="attest" style="margin-top:2px">
          <span>I dedicate this module to the public domain under CC0-1.0, confirm I have the right to publish it, and understand it contains no copyrighted third-party material.</span>
        </label>
        <div class="rmt-turnstile-wrap" data-role="turnstile" style="display:none"></div>
        <div class="rmt-pub-status" data-role="status"></div>
      </div>
      <div class="rmt-modal-foot">
        <button type="button" class="rmt-btn-sec" data-action="download-canonical" disabled>Export Verified JSON</button>
        <button type="button" class="rmt-btn-sec" data-close>Cancel</button>
        <button type="button" class="rmt-btn-accent" data-action="submit" disabled>Publish under CC0-1.0</button>
      </div>
    </section>
  `;
  document.body.appendChild(overlay);
  modalEl = overlay;

  let closed = false;
  let preflightSeq = 0;
  let hubAbort: AbortController | null = new AbortController();
  let turnstileWidgetId: string | null = null;
  let activeSiteKey = '';
  let turnstileMisconfigured = false;
  let turnstileToken = '';
  let unbindStack: (() => void) | null = null;

  const preflightEl = overlay.querySelector<HTMLElement>('[data-role="preflight"]')!;
  const derivedTitleEl = overlay.querySelector<HTMLElement>('[data-role="derived-title"]')!;
  const wheelPreviewEl = overlay.querySelector<HTMLElement>('[data-role="wheel-preview"]')!;
  const authEl = overlay.querySelector<HTMLElement>('[data-role="auth"]')!;
  const turnstileEl = overlay.querySelector<HTMLElement>('[data-role="turnstile"]')!;
  const statusEl = overlay.querySelector<HTMLElement>('[data-role="status"]')!;
  const submitBtn = overlay.querySelector<HTMLButtonElement>('[data-action="submit"]')!;
  const dlBtn = overlay.querySelector<HTMLButtonElement>('[data-action="download-canonical"]')!;
  const attestEl = overlay.querySelector<HTMLInputElement>('[data-f="attest"]')!;
  const kindEl = overlay.querySelector<HTMLSelectElement>('[data-f="kind"]')!;
  const privateTitleEl = overlay.querySelector<HTMLInputElement>('[data-f="private-title"]')!;
  const tagCountEl = overlay.querySelector<HTMLElement>('[data-role="tag-count"]')!;

  const clearTurnstileWidget = () => {
    turnstileToken = '';
    if (turnstileWidgetId !== null) {
      try { getWindowTurnstile()?.remove(turnstileWidgetId); } catch {}
      turnstileWidgetId = null;
    }
    turnstileEl.textContent = '';
    turnstileEl.style.display = 'none';
  };

  const close = () => {
    if (closed) return;
    closed = true;
    hubAbort?.abort();
    hubAbort = null;
    unbindStack?.();
    unbindStack = null;
    if (turnstileWidgetId !== null) {
      try { getWindowTurnstile()?.remove(turnstileWidgetId); } catch {}
      turnstileWidgetId = null;
    }
    overlay.remove();
    if (modalEl === overlay) modalEl = null;
    if (closeActivePublish === close) closeActivePublish = null;
  };
  closeActivePublish = close;
  unbindStack = bindModalStack(overlay, close);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay || (e.target as HTMLElement).closest('[data-close]')) close();
  });

  let check: SafetyCheckResult | null = null;
  let user: HubUser | null = null;
  let health: HubHealth | null = null;
  let hubMode: HubMode = remoteLibraryClient.isConfigured() ? 'public' : 'off';
  let hubReady = false;

  const syncTagChipUi = () => {
    const atCap = selectedTags.size >= MAX_PUBLIC_TAGS;
    tagCountEl.textContent = `${selectedTags.size} / ${MAX_PUBLIC_TAGS} selected`;
    overlay.querySelectorAll<HTMLInputElement>('[data-tag-box]').forEach((box) => {
      const tag = box.value as PublicHubTag;
      const isSelected = selectedTags.has(tag);
      box.checked = isSelected;
      box.disabled = !isSelected && atCap;
      const chip = box.closest<HTMLElement>('[data-tag-chip]');
      chip?.classList.toggle('selected', isSelected);
      chip?.classList.toggle('disabled', !isSelected && atCap);
    });
  };

  overlay.querySelectorAll<HTMLInputElement>('[data-tag-box]').forEach((box) => {
    box.addEventListener('change', () => {
      const tag = box.value as PublicHubTag;
      if (box.checked) {
        if (selectedTags.size >= MAX_PUBLIC_TAGS) {
          box.checked = false;
          return;
        }
        selectedTags.add(tag);
      } else {
        selectedTags.delete(tag);
      }
      syncTagChipUi();
    });
  });

  const updateButtons = () => {
    dlBtn.disabled = !(check?.ok && check.canonicalJson);
    const withinBlobLimit = !(health?.maxBlobBytes && check && check.byteLength > health.maxBlobBytes);
    const turnstileOk = !turnstileMisconfigured && Boolean(activeSiteKey) && turnstileToken.length > 0;
    const inSandbox = getPlayerBridge()?.getSandboxState() !== null;
    const modeAllowsPublish = hubReady && hubMode === 'public';
    submitBtn.disabled = !(
      modeAllowsPublish
      && check?.ok
      && check.canonicalScore
      && withinBlobLimit
      && !inSandbox
      && user
      && attestEl.checked
      && selectedTags.size <= MAX_PUBLIC_TAGS
      && turnstileOk
    );
  };
  attestEl.addEventListener('change', updateButtons);

  const renderPreflightResult = (res: SafetyCheckResult) => {
    if (res.ok && res.stats) {
      const titleText = res.derivedTitle || 'Verified RMT Module';
      derivedTitleEl.textContent = titleText;
      wheelPreviewEl.innerHTML = renderRatioWheelSvg(res.stats.pitchClassesCents);
      if (health?.maxBlobBytes && res.byteLength > health.maxBlobBytes) {
        preflightEl.className = 'rmt-preflight-box err';
        preflightEl.innerHTML = `<strong>✕ Exceeds hub upload size limit (${Math.round(health.maxBlobBytes / 1024)} KB)</strong>`;
        return;
      }
      preflightEl.className = 'rmt-preflight-box ok';
      const tuningInfo = res.stats.tuningLabel ? ` · Tuning: ${escapeHtml(res.stats.tuningLabel)}` : '';
      const ratioInfo = res.stats.ratioSignature ? ` (${escapeHtml(res.stats.ratioSignature)})` : '';
      preflightEl.innerHTML = `
        <strong>✓ Passed public hub zero-trust preflight</strong>
        <div>${res.stats.noteCount} notes (${res.stats.soundingCount} sounding) · Peak polyphony: ${res.stats.maxPolyphony} · Duration: ${res.stats.durationSec}s${tuningInfo}${ratioInfo} · Canonical size: ${(res.byteLength / 1024).toFixed(1)} KB</div>
        ${res.warnings.map((w) => `<div class="rmt-pf-warn">${escapeHtml(w)}</div>`).join('')}
      `;
    } else {
      derivedTitleEl.textContent = 'Fix validation errors above to derive public title';
      wheelPreviewEl.innerHTML = renderRatioWheelSvg(undefined);
      preflightEl.className = 'rmt-preflight-box err';
      preflightEl.innerHTML = `
        <strong>✕ Cannot publish to public Community Hub</strong>
        <ul style="margin:6px 0 0;padding-left:18px">${res.errors.map((e) => `<li>${escapeHtml(e)}</li>`).join('')}</ul>
      `;
    }
  };

  const runPreflightForSelectedKind = async () => {
    const seq = ++preflightSeq;
    preflightEl.className = 'rmt-preflight-box';
    preflightEl.textContent = 'Running public hub safety & acoustic verification…';
    updateButtons();
    const res = await runPublicHubPreflight(rawScoreSnapshot, selectedKind);
    if (closed || seq !== preflightSeq) return;
    check = res;
    renderPreflightResult(res);
    updateButtons();
  };

  kindEl.addEventListener('change', () => {
    const raw = kindEl.value;
    if (isAllowedPublicKind(raw) && raw !== selectedKind) {
      selectedKind = raw;
      void runPreflightForSelectedKind();
    }
  });

  const renderAuthBox = () => {
    if (!remoteLibraryClient.isConfigured() || hubMode === 'off') {
      authEl.innerHTML = `<span class="rmt-lib-foot-muted">Community Hub is currently offline. Built-in harmony modules and your local browser library remain fully available, and you can export verified canonical JSON below.</span>`;
      return;
    }
    if (hubMode === 'read_only') {
      authEl.innerHTML = `<span class="rmt-lib-foot-muted">Read-only mode: browsing and sandbox preview are active; new uploads, stars, and reports are temporarily paused. You can still export verified JSON locally below.</span>`;
      return;
    }
    if (!user) {
      const ghEnabled = health?.providers ? health.providers.github : true;
      const ggEnabled = health?.providers ? health.providers.google : true;
      const links: string[] = [];
      if (ghEnabled) {
        const gh = remoteLibraryClient.getOAuthLoginUrl('github') || '#';
        links.push(`<a class="rmt-link-btn rmt-btn-xs" href="${escapeHtml(gh)}">Sign in: GitHub</a>`);
      }
      if (ggEnabled) {
        const gg = remoteLibraryClient.getOAuthLoginUrl('google') || '#';
        links.push(`<a class="rmt-link-btn rmt-btn-xs" href="${escapeHtml(gg)}">Google</a>`);
      }
      if (links.length === 0) {
        authEl.innerHTML = `<span class="rmt-lib-foot-muted">OAuth sign-in providers are currently unavailable on the Community Hub. Export your verified JSON below in the meantime.</span>`;
      } else {
        authEl.innerHTML = `<span>Sign in to publish under a zero-PII musical pseudonym:</span> ${links.join(' ')}`;
      }
      return;
    }
    const q = user.quota;
    const quotaNote = q && typeof q.dailyRemaining === 'number' && typeof q.dailyLimit === 'number'
      ? ` · Quota: ${q.dailyRemaining}/${q.dailyLimit} today`
      : '';
    authEl.innerHTML = `<span>Publishing as musical pseudonym <strong>@${escapeHtml(user.handle)}</strong>${escapeHtml(quotaNote)}.</span> <button type="button" class="rmt-btn-sec rmt-btn-xs" data-action="signout">Sign out</button>`;
    authEl.querySelector('[data-action="signout"]')?.addEventListener('click', async () => {
      if (!user) return;
      try {
        await remoteLibraryClient.logout(user.csrfToken);
        user = null;
        clearTurnstileWidget();
        renderAuthBox();
        updateButtons();
      } catch (e) {
        statusEl.textContent = formatPublishApiError(e);
      }
    });
  };

  await runPreflightForSelectedKind();
  if (closed) return;

  if (!remoteLibraryClient.isConfigured()) {
    hubMode = 'off';
    hubReady = false;
    renderAuthBox();
  } else {
    try {
      const sig = hubAbort?.signal;
      health = await remoteLibraryClient.getHealth(sig);
      if (closed) return;
      hubMode = resolveHubMode(health);
      if (check) renderPreflightResult(check);

      if (hubMode === 'off' || hubMode === 'read_only') {
        hubReady = false;
        renderAuthBox();
      } else {
        const meRes = await remoteLibraryClient.getMe(sig).catch(() => ({ user: null }));
        if (closed) return;
        user = meRes.user;
        hubReady = true;
        renderAuthBox();

        const rawSiteKey = (health?.turnstileSiteKey || getEnvTurnstileSiteKey()).trim();
        if (health?.turnstileMisconfigured || !rawSiteKey || !TURNSTILE_SITE_KEY_RE.test(rawSiteKey)) {
          turnstileMisconfigured = true;
          activeSiteKey = '';
          turnstileEl.style.display = 'flex';
          turnstileEl.textContent = 'Bot-protection verification (Turnstile) is not configured — public uploads are fail-closed and disabled.';
        } else {
          turnstileMisconfigured = false;
          activeSiteKey = rawSiteKey;
        }

        if (user && !turnstileMisconfigured && activeSiteKey) {
          turnstileEl.style.display = 'flex';
          turnstileEl.textContent = 'Loading bot-protection check…';
          updateButtons();
          try {
            const api = await loadTurnstileApi();
            if (closed) return;
            turnstileEl.textContent = '';
            turnstileWidgetId = api.render(turnstileEl, {
              sitekey: activeSiteKey,
              action: 'publish_module',
              theme: 'dark',
              callback: (token: string) => {
                turnstileToken = token;
                if (statusEl.textContent.includes('Verification')) statusEl.textContent = '';
                updateButtons();
              },
              'expired-callback': () => {
                turnstileToken = '';
                statusEl.textContent = 'Verification expired — please complete the check again.';
                updateButtons();
              },
              'error-callback': () => {
                turnstileToken = '';
                statusEl.textContent = 'Verification check failed — please retry.';
                updateButtons();
              },
            });
          } catch (err) {
            turnstileMisconfigured = true;
            turnstileEl.textContent = err instanceof Error ? err.message : 'Unable to load Turnstile verification.';
          }
        }
      }
    } catch (e) {
      if (closed) return;
      if (e instanceof HubApiError && (e.code === 'HUB_OFF' || e.hubMode === 'off')) {
        hubMode = 'off';
        hubReady = false;
        renderAuthBox();
      } else {
        hubReady = false;
        authEl.textContent = formatPublishApiError(e);
      }
    }
  }
  updateButtons();

  dlBtn.addEventListener('click', () => {
    if (!check?.canonicalJson) return;
    const baseLabel = (check.derivedTitle || `rmt-${selectedKind}`)
      .replace(/[^a-z0-9_-]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase()
      .slice(0, 64) || 'rmt-module';
    const blob = new Blob([check.canonicalJson], { type: 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${baseLabel}.verified.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  submitBtn.addEventListener('click', async () => {
    if (!check?.ok || !check.canonicalScore || !user || hubMode !== 'public') return;
    if (getPlayerBridge()?.getSandboxState() !== null) {
      statusEl.textContent = 'Sandbox preview is read-only — copy into your workspace and edit first.';
      updateButtons();
      return;
    }
    if (!attestEl.checked) {
      statusEl.textContent = 'Please confirm the CC0-1.0 public-domain dedication checkbox.';
      updateButtons();
      return;
    }
    if (health?.maxBlobBytes && check.byteLength > health.maxBlobBytes) {
      statusEl.textContent = `Exceeds hub upload size limit (${Math.round(health.maxBlobBytes / 1024)} KB).`;
      updateButtons();
      return;
    }
    if (turnstileMisconfigured || !activeSiteKey || !turnstileToken) {
      statusEl.textContent = turnstileMisconfigured || !activeSiteKey
        ? 'Turnstile bot protection is unavailable — publishing is fail-closed.'
        : 'Please complete the Turnstile verification check first.';
      updateButtons();
      return;
    }
    submitBtn.disabled = true;
    statusEl.textContent = 'Validating on edge Worker and publishing canonical CC0-1.0 module…';
    try {
      const privateLabel = privateTitleEl.value.trim().slice(0, 80);
      const res = await remoteLibraryClient.publishModule({
        kind: selectedKind,
        tags: [...selectedTags],
        license: PUBLIC_HUB_LICENSE,
        consentVersion: PUBLIC_HUB_CONSENT_VERSION,
        attestedCc0: true,
        ...(privateLabel ? { privateTitle: privateLabel } : {}),
        turnstileToken,
        score: check.canonicalScore,
      }, user.csrfToken);
      notifyCommunityPublished();
      bridge?.notify(`Published "${res.module.title}" under ${PUBLIC_HUB_LICENSE}!`, 'success', 4500);
      close();
    } catch (e) {
      statusEl.textContent = formatPublishApiError(e);
      if (turnstileWidgetId !== null) {
        turnstileToken = '';
        try { getWindowTurnstile()?.reset(turnstileWidgetId); } catch {}
      }
      updateButtons();
    }
  });
}

export function initCommunityPublishAndSandbox(): void {
  if (initialized) return;
  initialized = true;

  // Synchronously enforce <meta name="robots" content="noindex, nofollow, noarchive">
  // BEFORE stripping `?m=` with history.replaceState and before any await so search
  // crawlers rendering `/?m=<slug>` always observe `noindex`.
  const bootUrl = new URL(location.href);
  const hasShareParam = bootUrl.searchParams.has('m');
  const rawShareParam = bootUrl.searchParams.get('m');
  if (hasShareParam) {
    bootedFromCommunityShareLink = true;
    syncRobotsNoIndex(true);
    bootUrl.searchParams.delete('m');
    try {
      history.replaceState(history.state, '', bootUrl.pathname + bootUrl.search + bootUrl.hash);
    } catch {}
  }

  eventBus.on('hub:openPublish', () => { void openPublishModal(); });
  eventBus.on('score:mutated', syncSandboxBanner);
  eventBus.on('hub:openModule', async ({ slug, version }) => {
    const seq = ++openModuleSeq;
    const bridge = getPlayerBridge();
    if (!bridge) return;
    if (!remoteLibraryClient.isConfigured()) {
      bridge.notify('Community Hub is currently offline.', 'info', 4000);
      return;
    }
    try {
      const { module, score } = await remoteLibraryClient.getModuleVersion(slug, version);
      if (seq !== openModuleSeq) return;
      const safeVer = version != null && Number.isSafeInteger(version) && version >= 1
        ? version
        : module.latestVersion;
      await bridge.loadScoreObject(score, module.title, {
        slug: module.slug,
        version: safeVer,
        title: module.title,
        author: module.authorHandle,
        license: PUBLIC_HUB_LICENSE,
      });
    } catch (e) {
      if (seq !== openModuleSeq) return;
      if (e instanceof HubApiError) {
        if (e.code === 'HUB_OFF' || e.hubMode === 'off' || e.code === 'NOT_CONFIGURED' || e.status === 503 || e.status === 0) {
          bridge.notify('Community Hub is currently offline.', 'info', 4200);
          return;
        }
        if (e.status === 404) {
          bridge.notify('Shared module not found or quarantined.', 'error', 4200);
          return;
        }
        if (e.status === 429) {
          const retry = e.retryAfterSec ? ` Retry in ${e.retryAfterSec}s.` : '';
          bridge.notify(`Rate limit active while loading shared module.${retry}`, 'error', 4200);
          return;
        }
      }
      bridge.notify(e instanceof Error ? e.message : 'Shared module not found or quarantined.', 'error', 4200);
    }
  });

  if (hasShareParam) {
    const match = (rawShareParam ?? '').match(/^([a-z0-9-]{2,64})(?:@v([1-9]\d{0,8}))?$/i);
    if (!match) {
      onPlayerBridgeReady((bridge) => {
        bridge.notify('Shared module not found or quarantined.', 'error', 4200);
      });
    } else {
      const slug = match[1];
      const version = match[2] ? Number(match[2]) : undefined;
      onPlayerBridgeReady(() => {
        eventBus.emit('hub:openModule', { slug, version });
      });
    }
  }
}
