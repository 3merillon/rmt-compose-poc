/**
 * Touch-first mobile ergonomics:
 *   - Compact Fraction & Expression Keypad popover (avoids summoning the giant OS QWERTY)
 *   - PWA Service Worker registration (offline shell caching)
 */

let keypadEl: HTMLDivElement | null = null;
let targetInput: HTMLInputElement | HTMLTextAreaElement | null = null;
let initialized = false;

const onKeypadKeyDown = (e: KeyboardEvent) => {
  if (e.key !== 'Escape' || !keypadEl?.classList.contains('open')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  closeFractionKeypad();
};

const KEYS: ReadonlyArray<{ label: string; insert?: string; action?: 'back' | 'clear' | 'done'; accent?: boolean }> = [
  { label: '7', insert: '7' }, { label: '8', insert: '8' }, { label: '9', insert: '9' }, { label: '/', insert: '/' }, { label: '⌫', action: 'back' },
  { label: '4', insert: '4' }, { label: '5', insert: '5' }, { label: '6', insert: '6' }, { label: '*', insert: ' * ' }, { label: '^', insert: '^' },
  { label: '1', insert: '1' }, { label: '2', insert: '2' }, { label: '3', insert: '3' }, { label: '-', insert: ' - ' }, { label: '(', insert: '(' },
  { label: '0', insert: '0' }, { label: '.', insert: '.' }, { label: 'base', insert: 'base.' }, { label: '+', insert: ' + ' }, { label: ')', insert: ')' },
  { label: '~', insert: '~' }, { label: '.f', insert: '.f' }, { label: '.t', insert: '.t' }, { label: '.d', insert: '.d' }, { label: '✓', action: 'done', accent: true },
];

export function closeFractionKeypad(): void {
  document.removeEventListener('keydown', onKeypadKeyDown, true);
  keypadEl?.classList.remove('open');
  targetInput = null;
}

export function openFractionKeypad(input: HTMLInputElement | HTMLTextAreaElement): void {
  targetInput = input;
  if (!keypadEl) {
    keypadEl = document.createElement('div');
    keypadEl.className = 'rmt-frac-keypad';
    keypadEl.setAttribute('role', 'dialog');
    keypadEl.setAttribute('aria-label', 'Fraction and expression keypad');
    keypadEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--v3-muted);padding:0 2px">
        <span>Fraction Keypad</span>
        <button type="button" class="rmt-qc-btn" data-fk-close>Hide</button>
      </div>
      <div class="rmt-fk-grid">
        ${KEYS.map((k, i) => `<button type="button" class="rmt-fk-key ${k.accent ? 'accent' : ''}" data-ki="${i}">${k.label}</button>`).join('')}
      </div>
    `;
    document.body.appendChild(keypadEl);
    keypadEl.addEventListener('pointerdown', (e) => e.preventDefault());
    keypadEl.querySelector('[data-fk-close]')?.addEventListener('click', closeFractionKeypad);
    keypadEl.querySelectorAll<HTMLButtonElement>('[data-ki]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!targetInput || !targetInput.isConnected) {
          closeFractionKeypad();
          return;
        }
        const key = KEYS[Number(btn.dataset.ki)];
        const start = targetInput.selectionStart ?? targetInput.value.length;
        const end = targetInput.selectionEnd ?? targetInput.value.length;
        const val = targetInput.value;
        if (key.action === 'done') {
          targetInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          closeFractionKeypad();
          return;
        }
        if (key.action === 'back') {
          if (end > start) {
            targetInput.value = val.slice(0, start) + val.slice(end);
            targetInput.setSelectionRange(start, start);
          } else if (start > 0) {
            targetInput.value = val.slice(0, start - 1) + val.slice(start);
            targetInput.setSelectionRange(start - 1, start - 1);
          }
        } else if (key.insert) {
          targetInput.value = val.slice(0, start) + key.insert + val.slice(end);
          const nextPos = start + key.insert.length;
          targetInput.setSelectionRange(nextPos, nextPos);
        }
        targetInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });
  }
  keypadEl.classList.add('open');
  document.removeEventListener('keydown', onKeypadKeyDown, true);
  document.addEventListener('keydown', onKeypadKeyDown, true);
  input.focus();
}

export function initMobileDockAndPwa(): void {
  document.querySelectorAll('.rmt-mobile-dock').forEach((el) => el.remove());
  if (initialized) return;
  initialized = true;

  // Register PWA service worker only in production builds.
  // In Vite dev mode (localhost / Wi-Fi LAN testing), unregister any stale SW so edits and audio assets are always fresh.
  const isDev = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);
  if ('serviceWorker' in navigator) {
    if (isDev) {
      navigator.serviceWorker.getRegistrations()
        .then((regs) => { for (const r of regs) void r.unregister(); })
        .catch(() => {});
    } else if (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
      const reg = () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); };
      if (document.readyState === 'complete') reg();
      else window.addEventListener('load', reg, { once: true });
    }
  }
}
