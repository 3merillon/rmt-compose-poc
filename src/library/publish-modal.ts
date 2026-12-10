/**
 * Publish-to-Community modal (runs live zero-trust pre-flight safety verification
 * before enabling submission) + Read-Only Sandbox banner for safely inspecting
 * community pieces without modifying the user's autosave.
 */
import {
  ALLOWED_HUB_LICENSES,
  remoteLibraryClient,
  runModuleSafetyPreflight,
  getHubApiBaseUrl,
  type HubLicense,
  type HubModuleKind,
  type HubUser,
  type SafetyCheckResult,
} from './remote-client.ts';
import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml } from '../utils/html-escape.ts';
import { getPlayerBridge } from '../store/player-bridge.ts';

let modalEl: HTMLDivElement | null = null;
let bannerEl: HTMLDivElement | null = null;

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
    <span>Sandbox Preview: <strong>${escapeHtml(sb.title)}</strong> by @${escapeHtml(sb.author)} (v${sb.version} · ${escapeHtml(sb.license)}) — your piece is untouched.</span>
    <div class="rmt-sandbox-actions">
      <button type="button" class="rmt-btn-accent" data-sb="copy">Copy to Workspace</button>
      <button type="button" class="rmt-btn-sec" data-sb="exit">Return to My Piece</button>
    </div>
  `;
  bannerEl.querySelector('[data-sb="copy"]')?.addEventListener('click', () => void bridge?.exitSandbox(true));
  bannerEl.querySelector('[data-sb="exit"]')?.addEventListener('click', () => void bridge?.exitSandbox(false));
}

async function openPublishModal(): Promise<void> {
  modalEl?.remove();
  const bridge = getPlayerBridge();
  const mod = bridge?.getModule();
  if (!mod) return;

  const overlay = document.createElement('div');
  overlay.className = 'rmt-modal-backdrop open';
  overlay.innerHTML = `
    <section class="rmt-modal-card" role="dialog" aria-modal="true" aria-label="Publish to Community Library">
      <div class="rmt-modal-head">
        <h3>Publish to Community Library</h3>
        <button type="button" class="rmt-close-x" data-close>×</button>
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

  const close = () => { overlay.remove(); modalEl = null; };
  overlay.addEventListener('click', (e) => { if (e.target === overlay || (e.target as HTMLElement).closest('[data-close]')) close(); });

  const preflightEl = overlay.querySelector<HTMLElement>('[data-role="preflight"]')!;
  const authEl = overlay.querySelector<HTMLElement>('[data-role="auth"]')!;
  const statusEl = overlay.querySelector<HTMLElement>('[data-role="status"]')!;
  const submitBtn = overlay.querySelector<HTMLButtonElement>('[data-action="submit"]')!;
  const dlBtn = overlay.querySelector<HTMLButtonElement>('[data-action="download-canonical"]')!;
  const attestEl = overlay.querySelector<HTMLInputElement>('[data-f="attest"]')!;
  const titleEl = overlay.querySelector<HTMLInputElement>('[data-f="title"]')!;

  let check: SafetyCheckResult | null = null;
  let user: HubUser | null = null;

  const updateButtons = () => {
    dlBtn.disabled = !(check?.ok && check.canonicalJson);
    submitBtn.disabled = !(check?.ok && user && attestEl.checked && titleEl.value.trim().length >= 2);
  };
  attestEl.addEventListener('change', updateButtons);
  titleEl.addEventListener('input', updateButtons);

  check = await runModuleSafetyPreflight(mod.createModuleJSON());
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
      const me = await remoteLibraryClient.getMe();
      user = me.user;
      if (user) {
        authEl.innerHTML = `Signed in as <strong>@${escapeHtml(user.handle)}</strong> (${escapeHtml(user.role)}). New accounts enter a safety review queue before listing publicly.`;
      } else {
        const gh = remoteLibraryClient.getOAuthLoginUrl('github') || '#';
        const gg = remoteLibraryClient.getOAuthLoginUrl('google') || '#';
        authEl.innerHTML = `Sign in to publish (${escapeHtml(getHubApiBaseUrl() || '')}): <a class="rmt-link-btn" href="${escapeHtml(gh)}">GitHub</a> <a class="rmt-link-btn" href="${escapeHtml(gg)}">Google</a>`;
      }
    } catch (e) {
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
        score: check.canonicalScore,
      }, user.csrfToken);
      bridge?.notify(`Published "${res.module.title}" (${res.module.status})!`, 'success', 4500);
      close();
    } catch (e) {
      statusEl.textContent = e instanceof Error ? e.message : 'Publish failed.';
      submitBtn.disabled = false;
    }
  });
}

export function initCommunityPublishAndSandbox(): void {
  eventBus.on('hub:openPublish', () => { void openPublishModal(); });
  eventBus.on('score:mutated', syncSandboxBanner);
  eventBus.on('hub:openModule', async ({ slug, version }) => {
    const bridge = getPlayerBridge();
    if (!bridge || !remoteLibraryClient.isConfigured()) return;
    try {
      const { module, score } = await remoteLibraryClient.getModuleVersion(slug, version);
      await bridge.loadScoreObject(score, module.title, {
        slug: module.slug,
        version: module.latestVersion,
        title: module.title,
        author: module.authorHandle,
        license: module.license,
      });
    } catch (e) {
      bridge.notify(e instanceof Error ? e.message : 'Failed to load shared module.', 'error');
    }
  });

  // Support shareable read-only URLs: ?m=<slug> or ?m=<slug>@v<n>
  const mParam = new URLSearchParams(location.search).get('m');
  if (mParam && remoteLibraryClient.isConfigured()) {
    const match = mParam.match(/^([a-z0-9-]{2,64})(?:@v(\d+))?$/i);
    if (match) {
      setTimeout(() => {
        eventBus.emit('hub:openModule', { slug: match[1], version: match[2] ? Number(match[2]) : undefined });
      }, 400);
    }
  }
}
