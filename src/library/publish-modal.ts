/**
 * Publish-to-Community modal (runs live zero-trust pre-flight safety verification
 * and optional lazy explicit Cloudflare Turnstile verification before enabling
 * submission) + Read-Only Sandbox banner for safely inspecting community pieces
 * without modifying the user's autosave.
 */
import {
  ALLOWED_HUB_LICENSES,
  remoteLibraryClient,
  runModuleSafetyPreflight,
  getHubApiBaseUrl,
  type HubHealth,
  type HubLicense,
  type HubModuleKind,
  type HubUser,
  type SafetyCheckResult,
} from './remote-client.ts';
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
let turnstileLoader: Promise<TurnstileApi> | null = null;
let modalEl: HTMLDivElement | null = null;
let closeActivePublish: (() => void) | null = null;
let bannerEl: HTMLDivElement | null = null;
let openModuleSeq = 0;
let initialized = false;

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

function syncSandboxBanner(): void {
  const bridge = getPlayerBridge();
  const sb = bridge?.getSandboxState() ?? null;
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
  bannerEl.innerHTML = `
    <span>Sandbox Preview (read-only): <strong>${escapeHtml(sb.title)}</strong> by @${escapeHtml(sb.author)} (v${Number(sb.version) || 1} · ${escapeHtml(sb.license)}) — your piece is untouched.</span>
    <div class="rmt-sandbox-actions">
      <button type="button" class="rmt-btn-accent" data-sb="copy">Copy to Workspace</button>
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
    bridge?.notify('Sandbox preview is read-only — copy to your workspace before publishing.', 'info', 3000);
    return;
  }
  const mod = bridge?.getModule();
  if (!mod) return;

  const overlay = document.createElement('div');
  overlay.className = 'rmt-modal-backdrop open';
  overlay.innerHTML = `
    <section class="rmt-modal-card" role="dialog" aria-modal="true" aria-label="Publish to Community Library">
      <div class="rmt-modal-head">
        <h3>Publish to Community Library</h3>
        <button type="button" class="rmt-close-x" data-close aria-label="Close">×</button>
      </div>
      <div class="rmt-modal-body">
        <div class="rmt-preflight-box" data-role="preflight">Running safety &amp; canonical AST verification…</div>
        <div class="rmt-auth-box" data-role="auth"></div>
        <label class="rmt-field"><span>Title</span><input type="text" data-f="title" maxlength="80" placeholder="e.g. Septimal Rain Cadence" required></label>
        <div class="rmt-field-row">
          <label class="rmt-field"><span>Kind</span>
            <select data-f="kind">
              <option value="piece">Full Piece</option>
              <option value="module">Reusable Module</option>
              <option value="progression">Progression</option>
              <option value="chord">Chord</option>
              <option value="scale">Scale System</option>
            </select>
          </label>
          <label class="rmt-field"><span>Open License</span>
            <select data-f="license">
              ${ALLOWED_HUB_LICENSES.map((l) => `<option value="${l}">${l}</option>`).join('')}
            </select>
          </label>
        </div>
        <label class="rmt-field"><span>Description (plain text only)</span><textarea data-f="desc" rows="3" maxlength="500" placeholder="Describe ratios, voice leading, or recommended drop mode…"></textarea></label>
        <label class="rmt-field"><span>Tags (comma-separated)</span><input type="text" data-f="tags" maxlength="160" placeholder="5-limit, canon, ambient"></label>
        <label class="rmt-overflow-check">
          <input type="checkbox" data-f="attest">
          <span>I confirm this is my original work or public domain and contains no copyrighted melodies.</span>
        </label>
        <div class="rmt-turnstile-wrap" data-role="turnstile" style="display:none"></div>
        <div class="rmt-pub-status" data-role="status"></div>
      </div>
      <div class="rmt-modal-foot">
        <button type="button" class="rmt-btn-sec" data-action="download-canonical" disabled>Export Verified JSON</button>
        <button type="button" class="rmt-btn-sec" data-close>Cancel</button>
        <button type="button" class="rmt-btn-accent" data-action="submit" disabled>Publish Safely</button>
      </div>
    </section>
  `;
  document.body.appendChild(overlay);
  modalEl = overlay;

  let closed = false;
  let turnstileWidgetId: string | null = null;
  let activeSiteKey = '';
  let invalidSiteKey = false;
  let turnstileToken = '';
  let unbindStack: (() => void) | null = null;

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
  overlay.addEventListener('click', (e) => { if (e.target === overlay || (e.target as HTMLElement).closest('[data-close]')) close(); });

  const preflightEl = overlay.querySelector<HTMLElement>('[data-role="preflight"]')!;
  const authEl = overlay.querySelector<HTMLElement>('[data-role="auth"]')!;
  const turnstileEl = overlay.querySelector<HTMLElement>('[data-role="turnstile"]')!;
  const statusEl = overlay.querySelector<HTMLElement>('[data-role="status"]')!;
  const submitBtn = overlay.querySelector<HTMLButtonElement>('[data-action="submit"]')!;
  const dlBtn = overlay.querySelector<HTMLButtonElement>('[data-action="download-canonical"]')!;
  const attestEl = overlay.querySelector<HTMLInputElement>('[data-f="attest"]')!;
  const titleEl = overlay.querySelector<HTMLInputElement>('[data-f="title"]')!;

  let check: SafetyCheckResult | null = null;
  let user: HubUser | null = null;
  let health: HubHealth | null = null;

  const updateButtons = () => {
    dlBtn.disabled = !(check?.ok && check.canonicalJson);
    const withinBlobLimit = !(health?.maxBlobBytes && check && check.byteLength > health.maxBlobBytes);
    const turnstileOk = !invalidSiteKey && (!activeSiteKey || turnstileToken.length > 0);
    const inSandbox = getPlayerBridge()?.getSandboxState() !== null;
    submitBtn.disabled = !(check?.ok && withinBlobLimit && !inSandbox && user && attestEl.checked && titleEl.value.trim().length >= 2 && turnstileOk);
  };
  attestEl.addEventListener('change', updateButtons);
  titleEl.addEventListener('input', updateButtons);

  const renderAuthBox = () => {
    if (!user) {
      const ghEnabled = health?.providers ? health.providers.github : true;
      const ggEnabled = health?.providers ? health.providers.google : true;
      const links: string[] = [];
      if (ghEnabled) {
        const gh = remoteLibraryClient.getOAuthLoginUrl('github') || '#';
        links.push(`<a class="rmt-link-btn" href="${escapeHtml(gh)}">GitHub</a>`);
      }
      if (ggEnabled) {
        const gg = remoteLibraryClient.getOAuthLoginUrl('google') || '#';
        links.push(`<a class="rmt-link-btn" href="${escapeHtml(gg)}">Google</a>`);
      }
      if (links.length === 0) {
        authEl.innerHTML = `<span class="rmt-lib-foot-muted">Connected to ${escapeHtml(getHubApiBaseUrl() || '')}, but no OAuth sign-in providers are configured on the Worker yet. Export the verified JSON below in the meantime.</span>`;
      } else {
        authEl.innerHTML = `Sign in to publish (${escapeHtml(getHubApiBaseUrl() || '')}): ${links.join(' ')}`;
      }
      return;
    }
    authEl.innerHTML = `<span>Signed in as <strong>@${escapeHtml(user.handle)}</strong> (${escapeHtml(user.role)}). New accounts enter a safety review queue before listing publicly.</span> <button type="button" class="rmt-btn-sec rmt-btn-xs" data-action="signout">Sign out</button>`;
    authEl.querySelector('[data-action="signout"]')?.addEventListener('click', async () => {
      if (!user) return;
      try {
        await remoteLibraryClient.logout(user.csrfToken);
        user = null;
        clearTurnstileWidget();
        renderAuthBox();
        updateButtons();
      } catch (e) {
        statusEl.textContent = e instanceof Error ? e.message : 'Sign-out failed.';
      }
    });
  };

  check = await runModuleSafetyPreflight(mod.createModuleJSON());
  if (closed) return;
  if (check.ok && check.stats) {
    preflightEl.className = 'rmt-preflight-box ok';
    preflightEl.innerHTML = `
      <strong>✓ Passed zero-trust canonical check</strong>
      <div>${check.stats.noteCount} notes (${check.stats.soundingCount} sounding) · Peak polyphony: ${check.stats.maxPolyphony} · Duration: ${check.stats.durationSec}s · Canonical size: ${(check.byteLength / 1024).toFixed(1)} KB · Zero cycles / forbidden keys.</div>
      ${check.warnings.map((w) => `<div class="rmt-pf-warn">${escapeHtml(w)}</div>`).join('')}
    `;
  } else {
    preflightEl.className = 'rmt-preflight-box err';
    preflightEl.innerHTML = `<strong>✕ Failed safety check</strong><ul>${check.errors.map((e) => `<li>${escapeHtml(e)}</li>`).join('')}</ul>`;
  }

  if (!remoteLibraryClient.isConfigured()) {
    authEl.innerHTML = `<span class="rmt-lib-foot-muted">Hub API URL not configured yet — you can still download the verified canonical JSON for submission, or connect your Worker in the Community tab.</span>`;
  } else {
    try {
      const [meRes, healthRes] = await Promise.all([
        remoteLibraryClient.getMe(),
        remoteLibraryClient.getHealth().catch(() => null),
      ]);
      if (closed) return;
      user = meRes.user;
      health = healthRes;
      if (health?.maxBlobBytes && check.ok && check.byteLength > health.maxBlobBytes) {
        preflightEl.className = 'rmt-preflight-box err';
        const limitMsg = health.storage === 'd1'
          ? `Exceeds current D1 fallback limit (${Math.round(health.maxBlobBytes / 1024)} KB). Bind the R2 bucket on the Worker for up to 2 MiB scores.`
          : `Exceeds hub upload size limit (${Math.round(health.maxBlobBytes / 1024)} KB).`;
        preflightEl.innerHTML += `<div class="rmt-pf-warn">${limitMsg}</div>`;
      }
      renderAuthBox();

      const rawSiteKey = (health?.turnstileSiteKey || getEnvTurnstileSiteKey()).trim();
      if (rawSiteKey && !TURNSTILE_SITE_KEY_RE.test(rawSiteKey)) {
        invalidSiteKey = true;
        activeSiteKey = '';
        turnstileEl.style.display = 'block';
        turnstileEl.textContent = 'Invalid Turnstile verification key configuration — publishing is disabled.';
      } else {
        invalidSiteKey = false;
        activeSiteKey = rawSiteKey;
      }
      if (user && activeSiteKey) {
        turnstileEl.style.display = 'block';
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
          turnstileEl.textContent = err instanceof Error ? err.message : 'Unable to load Turnstile verification.';
        }
      }
    } catch (e) {
      if (closed) return;
      authEl.textContent = `Hub unreachable: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  updateButtons();

  dlBtn.addEventListener('click', () => {
    if (!check?.canonicalJson) return;
    const blob = new Blob([check.canonicalJson], { type: 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(titleEl.value.trim() || 'rmt-module').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase()}.verified.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  submitBtn.addEventListener('click', async () => {
    if (!check?.ok || !check.canonicalScore || !user) return;
    if (getPlayerBridge()?.getSandboxState() !== null) {
      statusEl.textContent = 'Sandbox preview is read-only — copy to your workspace before publishing.';
      updateButtons();
      return;
    }
    if (health?.maxBlobBytes && check.byteLength > health.maxBlobBytes) {
      statusEl.textContent = `Exceeds hub upload size limit (${Math.round(health.maxBlobBytes / 1024)} KB).`;
      updateButtons();
      return;
    }
    if (invalidSiteKey || (activeSiteKey && !turnstileToken)) {
      statusEl.textContent = invalidSiteKey
        ? 'Invalid Turnstile verification key configuration.'
        : 'Please complete the verification check first.';
      return;
    }
    submitBtn.disabled = true;
    statusEl.textContent = 'Validating on edge Worker and storing canonical version…';
    try {
      const kind = overlay.querySelector<HTMLSelectElement>('[data-f="kind"]')!.value as HubModuleKind;
      const license = overlay.querySelector<HTMLSelectElement>('[data-f="license"]')!.value as HubLicense;
      const description = overlay.querySelector<HTMLTextAreaElement>('[data-f="desc"]')!.value.trim();
      const tags = overlay.querySelector<HTMLInputElement>('[data-f="tags"]')!.value.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 10);
      const res = await remoteLibraryClient.publishModule({
        title: titleEl.value.trim(),
        description,
        kind,
        license,
        tags,
        attestedOriginal: true,
        turnstileToken: turnstileToken || undefined,
        score: check.canonicalScore,
      }, user.csrfToken);
      bridge?.notify(`Published "${res.module.title}" (${res.module.status})!`, 'success', 4500);
      close();
    } catch (e) {
      statusEl.textContent = e instanceof Error ? e.message : 'Publish failed.';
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
  eventBus.on('hub:openPublish', () => { void openPublishModal(); });
  eventBus.on('score:mutated', syncSandboxBanner);
  eventBus.on('hub:openModule', async ({ slug, version }) => {
    const seq = ++openModuleSeq;
    const bridge = getPlayerBridge();
    if (!bridge || !remoteLibraryClient.isConfigured()) return;
    try {
      const { module, score } = await remoteLibraryClient.getModuleVersion(slug, version);
      if (seq !== openModuleSeq) return;
      await bridge.loadScoreObject(score, module.title, {
        slug: module.slug,
        version: module.latestVersion,
        title: module.title,
        author: module.authorHandle,
        license: module.license,
      });
    } catch (e) {
      if (seq !== openModuleSeq) return;
      bridge.notify(e instanceof Error ? e.message : 'Failed to load shared module.', 'error');
    }
  });

  // Support shareable read-only URLs: ?m=<slug> or ?m=<slug>@v<n>
  const url = new URL(location.href);
  const mParam = url.searchParams.get('m');
  if (mParam && remoteLibraryClient.isConfigured()) {
    const match = mParam.match(/^([a-z0-9-]{2,64})(?:@v([1-9]\d{0,8}))?$/i);
    // Strip ?m= right away so reloading later never re-opens the shared link unexpectedly.
    url.searchParams.delete('m');
    try { history.replaceState(history.state, '', url.pathname + url.search + url.hash); } catch {}
    if (match) {
      const slug = match[1];
      const version = match[2] ? Number(match[2]) : undefined;
      const label = version ? `${slug} (v${version})` : slug;
      onPlayerBridgeReady(() => {
        if (!window.confirm(`Open shared community module "${label}" in read-only Sandbox Preview? Your current piece stays saved and untouched.`)) {
          return;
        }
        eventBus.emit('hub:openModule', { slug, version });
      });
    }
  }
}
