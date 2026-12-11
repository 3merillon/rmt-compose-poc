/**
 * Touch-first mobile ergonomics:
 *   - Compact Fraction & Expression Keypad popover (avoids summoning the giant OS QWERTY)
 *   - Thumb-reachable bottom action dock on phones/tablets (<= 820px or coarse pointer)
 *   - PWA Service Worker registration (offline shell caching)
 */
import { eventBus } from '../utils/event-bus.ts';
import { getPlayerBridge } from '../store/player-bridge.ts';
import { menuBar } from '../menu/menu-bar.ts';
import type { DropMode } from '../module-placement.ts';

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

const MODE_ORDER: readonly DropMode[] = ['before', 'land-on', 'start', 'after'];
const MODE_META: Record<DropMode, { ico: string; lbl: string }> = {
  'before': { ico: '→|', lbl: 'Before' },
  'land-on': { ico: '→●', lbl: 'Land' },
  'start': { ico: '|→', lbl: 'Start' },
  'after': { ico: '●→', lbl: 'After' },
};

export function initMobileDockAndPwa(): void {
  if (initialized) return;
  initialized = true;
  if (!document.querySelector('.rmt-mobile-dock')) {
    const dock = document.createElement('nav');
    dock.className = 'rmt-mobile-dock';
    dock.setAttribute('aria-label', 'Mobile quick actions');
    const sync = () => {
      const m = menuBar.getModuleDropMode();
      const meta = MODE_META[m];
      dock.innerHTML = `
        <button type="button" class="rmt-dock-item" data-m="lib"><span class="ico">📚</span><span>Library</span></button>
        <button type="button" class="rmt-dock-item active" data-m="drop"><span class="ico">${meta.ico}</span><span>${meta.lbl}</span></button>
        <button type="button" class="rmt-dock-item" data-m="undo"><span class="ico">↶</span><span>Undo</span></button>
        <button type="button" class="rmt-dock-item" data-m="redo"><span class="ico">↷</span><span>Redo</span></button>
        <button type="button" class="rmt-dock-item" data-m="mixer"><span class="ico">🎚</span><span>Mixer</span></button>
        <button type="button" class="rmt-dock-item" data-m="lanes"><span class="ico">▂▅▇</span><span>Lanes</span></button>
        <button type="button" class="rmt-dock-item" data-m="cmd"><span class="ico">⌘</span><span>Tools</span></button>
      `;
    };
    dock.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-m]');
      if (!btn) return;
      const act = btn.dataset.m;
      if (act === 'lib') eventBus.emit('library:openBrowser', {});
      else if (act === 'drop') {
        const cur = menuBar.getModuleDropMode();
        const next = MODE_ORDER[(MODE_ORDER.indexOf(cur) + 1) % MODE_ORDER.length];
        menuBar.setModuleDropMode(next);
        getPlayerBridge()?.notify(`Drop mode: ${MODE_META[next].lbl}`, 'info', 1400);
        sync();
      } else if (act === 'undo') eventBus.emit('history:undo');
      else if (act === 'redo') eventBus.emit('history:redo');
      else if (act === 'mixer') eventBus.emit('mixer:toggle', {});
      else if (act === 'lanes') eventBus.emit('lanes:toggle', {});
      else if (act === 'cmd') eventBus.emit('palette:open');
    });
    document.body.appendChild(dock);
    sync();
    eventBus.on('library:dropModeChanged', sync);
  }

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
