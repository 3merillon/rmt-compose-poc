/**
 * Interactive Ctrl/Cmd+K Command Palette modal wired to pure transforms in score-transforms.ts.
 */
import {
  invertSelectionRatios,
  retrogradeSelectionTiming,
  scaleSelectionDuration,
  splitNoteExact,
  repeatSelectionRelationally,
  rationalizeSelectionPitches,
  transposeSelectionByExpr,
} from './score-transforms.ts';
import { getPlayerBridge } from '../store/player-bridge.ts';
import { remoteLibraryClient } from '../library/remote-client.ts';
import { bindModalStack } from '../ui/modal-stack.ts';
import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml } from '../utils/html-escape.ts';
import { menuBar } from '../menu/menu-bar.ts';

export {
  bestRationalApprox,
  invertSelectionRatios,
  retrogradeSelectionTiming,
  scaleSelectionDuration,
  splitNoteExact,
  repeatSelectionRelationally,
  rationalizeSelectionPitches,
  transposeSelectionByExpr,
} from './score-transforms.ts';

interface PaletteCommand {
  id: string;
  title: string;
  hint: string;
  keywords: string;
  run: () => void;
}

let palBackdrop: HTMLDivElement | null = null;
let closeActivePalette: (() => void) | null = null;
let initialized = false;

function buildCommands(): PaletteCommand[] {
  const b = () => getPlayerBridge();
  const editableModule = () => {
    const bridge = b();
    if (!bridge) return null;
    if (bridge.getSandboxState()) {
      bridge.notify('Sandbox preview is read-only — copy to your workspace to edit.', 'info', 2600);
      return null;
    }
    return bridge.getModule();
  };
  const ids = () => {
    const list = b()?.getSelectedIds().filter((id) => id !== 0) ?? [];
    if (list.length > 0) return list;
    const m = b()?.getModule();
    return m ? Object.keys(m.notes).map(Number).filter((id) => id !== 0) : [];
  };
  return [
    { id: 'lib', title: 'Open Library Browser', hint: 'L', keywords: 'chords progressions intervals catalog community upload',
      run: () => eventBus.emit('library:openBrowser', {}) },
    { id: 'lib-int', title: 'Browse 249 Intervals', hint: 'Intervals', keywords: 'ratios cents comma prime limit',
      run: () => eventBus.emit('library:openBrowser', { tab: 'intervals' }) },
    { id: 'lib-prog', title: 'Browse 118 Chord Progressions', hint: 'Progressions', keywords: 'ji 12-tet cadence jazz pop classical',
      run: () => eventBus.emit('library:openBrowser', { tab: 'progressions' }) },
    { id: 'mixer', title: 'Toggle Studio Mixer & Audio Bounce', hint: 'M', keywords: 'dsp worklet wav stems sfz sf2 reverb eq limiter lufs',
      run: () => eventBus.emit('mixer:toggle', {}) },
    { id: 'voices', title: 'Toggle Voices & Layers Manager', hint: 'Panel', keywords: 'mute solo tracks instruments color',
      run: () => eventBus.emit('voices:toggle', {}) },
    { id: 'lanes', title: 'Toggle Expression & Tempo Lanes', hint: 'Drawer', keywords: 'amplitude velocity attack release pan brightness tempo curve',
      run: () => eventBus.emit('lanes:toggle', {}) },
    { id: 'midi-in', title: 'Import MIDI / Scala (.mid, .scl)…', hint: 'Wizard', keywords: 'convert interpret just intonation adaptive',
      run: () => eventBus.emit('midi:openImportWizard') },
    { id: 'export-daw', title: 'Export DAW / Tuning / WAV / MusicXML…', hint: 'Bridge', keywords: 'scl kbm tun syx dawproject musicxml midi2 ump stems',
      run: () => document.getElementById('openExportBridgeBtn')?.click() },
    ...(remoteLibraryClient.isConfigured()
      ? [{ id: 'publish', title: 'Publish to Community Hub…', hint: 'Safe', keywords: 'upload share cloudflare verify canonical',
        run: () => eventBus.emit('hub:openPublish') }]
      : []),
    { id: 'dm-before', title: 'Drop Mode: Before Target (module ends at T.t)', hint: '→|', keywords: 'backward pickup cadence',
      run: () => { menuBar.setModuleDropMode('before'); b()?.notify('Drop mode: Before (→|)', 'info', 1800); } },
    { id: 'dm-land', title: 'Drop Mode: Land On Target (final chord at T.t)', hint: '→●', keywords: 'backward resolve cadence',
      run: () => { menuBar.setModuleDropMode('land-on'); b()?.notify('Drop mode: Land On (→●)', 'info', 1800); } },
    { id: 'dm-start', title: 'Drop Mode: At Start (module begins at T.t)', hint: '|→', keywords: 'layer stack forward',
      run: () => { menuBar.setModuleDropMode('start'); b()?.notify('Drop mode: Start (|→)', 'info', 1800); } },
    { id: 'dm-after', title: 'Drop Mode: After Target (module begins at T end)', hint: '●→', keywords: 'chain forward default',
      run: () => { menuBar.setModuleDropMode('after'); b()?.notify('Drop mode: After (●→)', 'info', 1800); } },
    { id: 'tr-inv', title: 'Transform: Invert Pitch Ratios', hint: 'Selection / All', keywords: 'mirror utonal reflection negative harmony',
      run: () => { const m = editableModule(); if (!m) return; const t = invertSelectionRatios(m, ids()); if (t.length) b()?.commitScoreChange('Invert ratios', t); } },
    { id: 'tr-ret', title: 'Transform: Retrograde Timing', hint: 'Selection / All', keywords: 'reverse backwards crab canon',
      run: () => { const m = editableModule(); if (!m) return; const t = retrogradeSelectionTiming(m, ids()); if (t.length) b()?.commitScoreChange('Retrograde timing', t); } },
    { id: 'tr-aug', title: 'Transform: Augment Duration (×2)', hint: 'Selection / All', keywords: 'slower double rhythm',
      run: () => { const m = editableModule(); if (!m) return; const t = scaleSelectionDuration(m, ids(), 2, 1); if (t.length) b()?.commitScoreChange('Augment ×2', t); } },
    { id: 'tr-dim', title: 'Transform: Diminish Duration (×1/2)', hint: 'Selection / All', keywords: 'faster half rhythm',
      run: () => { const m = editableModule(); if (!m) return; const t = scaleSelectionDuration(m, ids(), 1, 2); if (t.length) b()?.commitScoreChange('Diminish ×1/2', t); } },
    { id: 'tr-rep', title: 'Transform: Repeat Phrase Relationally (×2)', hint: 'Selection / All', keywords: 'duplicate loop copy chain',
      run: () => { const m = editableModule(); if (!m) return; const t = repeatSelectionRelationally(m, ids(), 1); if (t.length) { b()?.commitScoreChange('Repeat phrase', t); b()?.setMultiSelection(t); } } },
    { id: 'tr-split2', title: 'Transform: Split Selected Note into 2 Halves', hint: 'Note', keywords: 'subdivide eighth sixteenth',
      run: () => { const m = editableModule(); const s = b()?.getSelectedNote(); if (!m || !s || s.id === 0) return; const t = splitNoteExact(m, s.id, 2); if (t.length) b()?.commitScoreChange('Split note ÷2', t); } },
    { id: 'tr-split3', title: 'Transform: Split Selected Note into Triplet (÷3)', hint: 'Note', keywords: 'subdivide tuplet',
      run: () => { const m = editableModule(); const s = b()?.getSelectedNote(); if (!m || !s || s.id === 0) return; const t = splitNoteExact(m, s.id, 3); if (t.length) b()?.commitScoreChange('Split note ÷3', t); } },
    { id: 'tr-rat', title: 'Transform: Rationalize Pitches to Pure Fractions', hint: 'max den 32', keywords: 'just intonation snap approx continued fraction',
      run: () => { const m = editableModule(); if (!m) return; const t = rationalizeSelectionPitches(m, ids(), 32); if (t.length) b()?.commitScoreChange('Rationalize pitches', t); } },
    { id: 'tr-tp5', title: 'Transform: Transpose Up Pure Fifth (×3/2)', hint: 'Selection / All', keywords: 'pitch shift modulate',
      run: () => { const m = editableModule(); if (!m) return; const t = transposeSelectionByExpr(m, ids(), '3/2'); if (t.length) b()?.commitScoreChange('Transpose ×3/2', t); } },
    { id: 'tr-tp5d', title: 'Transform: Transpose Down Pure Fifth (×2/3)', hint: 'Selection / All', keywords: 'pitch shift modulate',
      run: () => { const m = editableModule(); if (!m) return; const t = transposeSelectionByExpr(m, ids(), '2/3'); if (t.length) b()?.commitScoreChange('Transpose ×2/3', t); } },
  ];
}

export function openCommandPalette(): void {
  closeActivePalette?.();
  const commands = buildCommands();
  const overlay = document.createElement('div');
  overlay.className = 'rmt-modal-backdrop open';
  overlay.innerHTML = `
    <section class="rmt-modal-card" role="dialog" aria-modal="true" aria-label="Command Palette">
      <div class="rmt-modal-head">
        <input type="text" class="rmt-lib-search" style="max-width:none;width:100%" placeholder="Type a command or musical transform…" aria-label="Filter commands">
        <button type="button" class="rmt-close-x" data-close aria-label="Close" style="margin-left:8px">×</button>
      </div>
      <div class="rmt-modal-body">
        <div class="rmt-pal-list"></div>
      </div>
    </section>
  `;
  document.body.appendChild(overlay);
  palBackdrop = overlay;
  const input = overlay.querySelector<HTMLInputElement>('input')!;
  let unbindStack: (() => void) | null = null;
  const close = () => {
    unbindStack?.();
    unbindStack = null;
    overlay.remove();
    if (palBackdrop === overlay) palBackdrop = null;
    if (closeActivePalette === close) closeActivePalette = null;
  };
  closeActivePalette = close;
  unbindStack = bindModalStack(overlay, close, { initialFocus: input });
  const listEl = overlay.querySelector<HTMLElement>('.rmt-pal-list')!;
  let activeIdx = 0;
  let visible = commands;

  const render = () => {
    const q = input.value.trim().toLowerCase();
    visible = q ? commands.filter((c) => `${c.title} ${c.keywords} ${c.hint}`.toLowerCase().includes(q)) : commands;
    activeIdx = Math.max(0, Math.min(activeIdx, visible.length - 1));
    listEl.innerHTML = visible.map((c, i) => `
      <button type="button" class="rmt-pal-item ${i === activeIdx ? 'active' : ''}" data-idx="${i}">
        <span>${escapeHtml(c.title)}</span>
        <small>${escapeHtml(c.hint)}</small>
      </button>
    `).join('') || '<div class="rmt-lib-foot-muted">No matching commands.</div>';
    listEl.querySelectorAll<HTMLButtonElement>('.rmt-pal-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cmd = visible[Number(btn.dataset.idx)];
        close();
        cmd?.run();
      });
    });
  };

  input.addEventListener('input', () => { activeIdx = 0; render(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); activeIdx = (activeIdx + 1) % Math.max(1, visible.length); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); activeIdx = (activeIdx - 1 + visible.length) % Math.max(1, visible.length); render(); }
    else if (e.key === 'Enter' && visible[activeIdx]) { e.preventDefault(); const cmd = visible[activeIdx]; close(); cmd.run(); }
  });
  overlay.addEventListener('click', (e) => { if (e.target === overlay || (e.target as HTMLElement).closest('[data-close]')) close(); });
  render();
  setTimeout(() => input.focus(), 10);
}

export function initCommandPalette(): void {
  if (initialized) return;
  initialized = true;
  eventBus.on('palette:open', openCommandPalette);
  document.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (palBackdrop) closeActivePalette?.();
      else openCommandPalette();
    }
  });
}
