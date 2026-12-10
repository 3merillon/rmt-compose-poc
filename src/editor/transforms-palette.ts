/**
 * Pure relational score transformations (unit-testable in Node) +
 * interactive Ctrl/Cmd+K Command Palette modal.
 */
import Fraction from 'fraction.js';
import type { Module } from '../module.ts';
import { Note, EXPRESSION_VARS, isMeasureNote } from '../note.ts';
import { rewriteNoteReferences } from '../dsl/remap-note-ids.ts';

function scaleExprByFrac(expr: string, frac: Fraction): string {
  const num = frac.s * frac.n;
  const den = frac.d;
  if (num === den) return expr;
  const factor = den === 1n ? String(num) : `(${num}/${den})`;
  const trimmed = expr.trim();
  const simple = /^(\[\d+\]|base)\.[a-z]+$/i.test(trimmed) || /^\d+$/.test(trimmed);
  return simple ? `${factor} * ${trimmed}` : `${factor} * (${trimmed})`;
}
import * as X from '../value/exact.ts';
import { getPlayerBridge } from '../store/player-bridge.ts';
import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml } from '../utils/html-escape.ts';
import { menuBar } from '../menu/menu-bar.ts';

/** Best bounded rational approximation via continued fractions (max denominator `maxDen`). */
export function bestRationalApprox(value: number, maxDen = 64): [number, number] {
  if (!Number.isFinite(value) || value <= 0) return [1, 1];
  let h1 = 1, h2 = 0, k1 = 0, k2 = 1;
  let b = value;
  for (let i = 0; i < 32; i++) {
    const a = Math.floor(b);
    const h = a * h1 + h2;
    const k = a * k1 + k2;
    if (k > maxDen) break;
    h2 = h1; h1 = h;
    k2 = k1; k1 = k;
    const rem = b - a;
    if (rem < 1e-12) break;
    b = 1 / rem;
  }
  return [Math.max(1, h1), Math.max(1, k1)];
}

export function transposeSelectionByExpr(mod: Module, ids: number[], factorExpr: string): number[] {
  const touched: number[] = [];
  for (const id of ids) {
    if (id === 0) continue;
    const n = mod.getNoteById(id);
    if (!n || isMeasureNote(n) || !n.hasExpression('frequency')) continue;
    const src = n.getExpressionSource('frequency') || 'base.f';
    n.setVariable('frequencyString', `(${factorExpr}) * (${src})`);
    touched.push(id);
  }
  return touched;
}

export function invertSelectionRatios(mod: Module, ids: number[]): number[] {
  const notes = ids
    .filter((id) => id !== 0)
    .map((id) => mod.getNoteById(id))
    .filter((n): n is Note => Boolean(n && !isMeasureNote(n) && n.hasExpression('frequency')))
    .sort((a, b) => (a.getVariable('startTime')?.valueOf() ?? 0) - (b.getVariable('startTime')?.valueOf() ?? 0) || a.id - b.id);
  if (notes.length < 2) return [];
  const pivot = notes[0];
  const pivotF = pivot.getExactVariable('frequency');
  if (!pivotF) return [];
  const targets = notes.slice(1).map((n) => {
    const cur = n.getExactVariable('frequency')!;
    const ratio = X.div(pivotF, cur);
    return { n, expr: `(${X.toText(ratio)}) * [${pivot.id}].f` };
  });
  for (const t of targets) t.n.setVariable('frequencyString', t.expr);
  return targets.map((t) => t.n.id);
}

export function retrogradeSelectionTiming(mod: Module, ids: number[]): number[] {
  const notes = ids
    .filter((id) => id !== 0)
    .map((id) => mod.getNoteById(id))
    .filter((n): n is Note => Boolean(n && !isMeasureNote(n) && n.hasExpression('startTime') && n.hasExpression('duration')));
  if (notes.length < 2) return [];
  let minT = notes[0].getExactVariable('startTime')!;
  let maxEnd = X.add(minT, notes[0].getExactVariable('duration')!);
  for (const n of notes) {
    const s = n.getExactVariable('startTime')!;
    const e = X.add(s, n.getExactVariable('duration')!);
    if (X.compare(s, minT) < 0) minT = s;
    if (X.compare(e, maxEnd) > 0) maxEnd = e;
  }
  const baseT = mod.baseNote.getExactVariable('startTime') ?? new Fraction(0);
  const rewrites = notes.map((n) => {
    const s = n.getExactVariable('startTime')!;
    const d = n.getExactVariable('duration')!;
    const newStart = X.add(minT, X.sub(maxEnd, X.add(s, d)));
    const rel = X.sub(newStart, baseT);
    const expr = X.isZero(rel) ? 'base.t' : `base.t + (${X.toText(rel)})`;
    return { n, expr };
  });
  for (const r of rewrites) r.n.setVariable('startTimeString', r.expr);
  return rewrites.map((r) => r.n.id);
}

export function scaleSelectionDuration(mod: Module, ids: number[], num: number, den: number): number[] {
  const frac = new Fraction(num, den);
  const idSet = new Set(ids);
  const touched: number[] = [];
  for (const id of ids) {
    if (id === 0) continue;
    const n = mod.getNoteById(id);
    if (!n || !n.hasExpression('duration')) continue;
    const src = n.getExpressionSource('duration') || 'base.d';
    // Skip scaling notes whose duration literally copies another selected note's duration.
    const refMatch = src.trim().match(/^\[(\d+)\]\.(?:d|dur|duration)$/);
    if (refMatch && idSet.has(Number(refMatch[1]))) continue;
    n.setVariable('durationString', scaleExprByFrac(src, frac));
    touched.push(id);
  }
  return touched;
}

export function splitNoteExact(mod: Module, noteId: number, parts: number): number[] {
  const k = Math.max(2, Math.min(16, Math.trunc(parts)));
  const orig = mod.getNoteById(noteId);
  if (!orig || noteId === 0 || isMeasureNote(orig) || !orig.hasExpression('duration')) return [];
  const origDurSrc = orig.getExpressionSource('duration') || 'base.d';
  const pieceDur = scaleExprByFrac(origDurSrc, new Fraction(1, k));
  orig.setVariable('durationString', pieceDur);

  let maxId = 0;
  for (const key of Object.keys(mod.notes)) maxId = Math.max(maxId, Number(key));
  const newIds = mod.reserveNoteIds(k - 1, maxId + 1);
  let prevId = orig.id;
  for (const nid of newIds) {
    const copy = new Note(nid);
    copy.module = mod;
    copy.properties.color = orig.properties.color;
    copy.properties.instrument = orig.properties.instrument;
    copy.setVariable('startTimeString', `[${prevId}].t + [${prevId}].d`);
    copy.setVariable('durationString', `[${orig.id}].d`);
    if (orig.hasExpression('frequency')) copy.setVariable('frequencyString', `[${orig.id}].f`);
    if (orig.hasExpression('amplitude')) copy.setVariable('amplitudeString', orig.getExpressionSource('amplitude')!);
    mod.notes[nid] = copy;
    prevId = nid;
  }
  return [orig.id, ...newIds];
}

export function repeatSelectionRelationally(mod: Module, ids: number[], copies: number): number[] {
  const count = Math.max(1, Math.min(32, Math.trunc(copies)));
  const selected = ids
    .filter((id) => id !== 0)
    .map((id) => mod.getNoteById(id))
    .filter((n): n is Note => Boolean(n && n.hasExpression('startTime') && n.hasExpression('duration')))
    .sort((a, b) => a.id - b.id);
  if (selected.length === 0) return [];
  let minT = selected[0].getExactVariable('startTime')!;
  let maxEnd = X.add(minT, selected[0].getExactVariable('duration')!);
  let tailNote = selected[0];
  for (const n of selected) {
    const s = n.getExactVariable('startTime')!;
    const e = X.add(s, n.getExactVariable('duration')!);
    if (X.compare(s, minT) < 0) minT = s;
    if (X.compare(e, maxEnd) > 0) { maxEnd = e; tailNote = n; }
  }
  const span = X.sub(maxEnd, minT);
  if (X.isZero(span)) return [];
  const baseT = mod.baseNote.getExactVariable('startTime') ?? new Fraction(0);
  const selSet = new Set(selected.map((n) => n.id));
  let maxId = 0;
  for (const key of Object.keys(mod.notes)) maxId = Math.max(maxId, Number(key));
  const reserved = mod.reserveNoteIds(selected.length * count, maxId + 1);
  const created: number[] = [];

  let cursor = 0;
  let prevAnchorId = tailNote.id;
  for (let rep = 1; rep <= count; rep++) {
    const map = new Map<number, number>();
    for (const n of selected) map.set(n.id, reserved[cursor++]);
    for (const n of selected) {
      const nid = map.get(n.id)!;
      const copy = new Note(nid);
      copy.module = mod;
      copy.properties.color = n.properties.color;
      copy.properties.instrument = n.properties.instrument;
      copy.properties.measure = n.properties.measure;
      for (const k of EXPRESSION_VARS) {
        if (!n.hasExpression(k)) continue;
        const src = n.getExpressionSource(k)!;
        if (k === 'startTime') {
          const relOffset = X.sub(n.getExactVariable('startTime')!, minT);
          const remapped = rewriteNoteReferences(src, (refId, prop, orig) => {
            if (selSet.has(refId)) return `[${map.get(refId)}].${prop}`;
            return orig;
          });
          const dependsInternal = selSet.size > 1 && [...selSet].some((sid) => sid !== n.id && src.includes(`[${sid}].`));
          if (dependsInternal && remapped) {
            copy.setVariable('startTimeString', remapped);
          } else {
            const shift = X.add(X.sub(minT, baseT), X.mul(span, new Fraction(rep)));
            copy.setVariable(
              'startTimeString',
              X.isZero(relOffset)
                ? `([${prevAnchorId}].t + [${prevAnchorId}].d)`
                : `([${prevAnchorId}].t + [${prevAnchorId}].d + ${X.toText(relOffset)})`,
            );
            void shift;
          }
        } else {
          const remapped = rewriteNoteReferences(src, (refId, prop, orig) =>
            selSet.has(refId) ? `[${map.get(refId)}].${prop}` : orig,
          );
          copy.setVariable(`${k}String`, remapped ?? src);
        }
      }
      mod.notes[nid] = copy;
      created.push(nid);
    }
    prevAnchorId = map.get(tailNote.id)!;
  }
  return created;
}

export function rationalizeSelectionPitches(mod: Module, ids: number[], maxDen = 32): number[] {
  const baseF = X.toNumber(mod.baseNote.getExactVariable('frequency'), 263);
  const touched: number[] = [];
  for (const id of ids) {
    if (id === 0) continue;
    const n = mod.getNoteById(id);
    if (!n || isMeasureNote(n) || !n.hasExpression('frequency')) continue;
    const hz = X.toNumber(n.getExactVariable('frequency'), NaN);
    if (!Number.isFinite(hz) || hz <= 0) continue;
    const [num, den] = bestRationalApprox(hz / baseF, maxDen);
    n.setVariable('frequencyString', num === den ? 'base.f' : `(${num}/${den}) * base.f`);
    touched.push(id);
  }
  return touched;
}

// ---- Command Palette Modal (Ctrl/Cmd+K) ----

interface PaletteCommand {
  id: string;
  title: string;
  hint: string;
  keywords: string;
  run: () => void;
}

let palBackdrop: HTMLDivElement | null = null;

function buildCommands(): PaletteCommand[] {
  const b = () => getPlayerBridge();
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
    { id: 'publish', title: 'Publish to Community Hub…', hint: 'Safe', keywords: 'upload share cloudflare verify canonical',
      run: () => eventBus.emit('hub:openPublish') },
    { id: 'dm-before', title: 'Drop Mode: Before Target (module ends at T.t)', hint: '→|', keywords: 'backward pickup cadence',
      run: () => { menuBar.setModuleDropMode('before'); b()?.notify('Drop mode: Before (→|)', 'info', 1800); } },
    { id: 'dm-land', title: 'Drop Mode: Land On Target (final chord at T.t)', hint: '→●', keywords: 'backward resolve cadence',
      run: () => { menuBar.setModuleDropMode('land-on'); b()?.notify('Drop mode: Land On (→●)', 'info', 1800); } },
    { id: 'dm-start', title: 'Drop Mode: At Start (module begins at T.t)', hint: '|→', keywords: 'layer stack forward',
      run: () => { menuBar.setModuleDropMode('start'); b()?.notify('Drop mode: Start (|→)', 'info', 1800); } },
    { id: 'dm-after', title: 'Drop Mode: After Target (module begins at T end)', hint: '●→', keywords: 'chain forward default',
      run: () => { menuBar.setModuleDropMode('after'); b()?.notify('Drop mode: After (●→)', 'info', 1800); } },
    { id: 'tr-inv', title: 'Transform: Invert Pitch Ratios', hint: 'Selection / All', keywords: 'mirror utonal reflection negative harmony',
      run: () => { const m = b()?.getModule(); if (!m) return; const t = invertSelectionRatios(m, ids()); if (t.length) b()?.commitScoreChange('Invert ratios', t); } },
    { id: 'tr-ret', title: 'Transform: Retrograde Timing', hint: 'Selection / All', keywords: 'reverse backwards crab canon',
      run: () => { const m = b()?.getModule(); if (!m) return; const t = retrogradeSelectionTiming(m, ids()); if (t.length) b()?.commitScoreChange('Retrograde timing', t); } },
    { id: 'tr-aug', title: 'Transform: Augment Duration (×2)', hint: 'Selection / All', keywords: 'slower double rhythm',
      run: () => { const m = b()?.getModule(); if (!m) return; const t = scaleSelectionDuration(m, ids(), 2, 1); if (t.length) b()?.commitScoreChange('Augment ×2', t); } },
    { id: 'tr-dim', title: 'Transform: Diminish Duration (×1/2)', hint: 'Selection / All', keywords: 'faster half rhythm',
      run: () => { const m = b()?.getModule(); if (!m) return; const t = scaleSelectionDuration(m, ids(), 1, 2); if (t.length) b()?.commitScoreChange('Diminish ×1/2', t); } },
    { id: 'tr-rep', title: 'Transform: Repeat Phrase Relationally (×2)', hint: 'Selection / All', keywords: 'duplicate loop copy chain',
      run: () => { const m = b()?.getModule(); if (!m) return; const t = repeatSelectionRelationally(m, ids(), 1); if (t.length) { b()?.commitScoreChange('Repeat phrase', t); b()?.setMultiSelection(t); } } },
    { id: 'tr-split2', title: 'Transform: Split Selected Note into 2 Halves', hint: 'Note', keywords: 'subdivide eighth sixteenth',
      run: () => { const m = b()?.getModule(); const s = b()?.getSelectedNote(); if (!m || !s || s.id === 0) return; const t = splitNoteExact(m, s.id, 2); if (t.length) b()?.commitScoreChange('Split note ÷2', t); } },
    { id: 'tr-split3', title: 'Transform: Split Selected Note into Triplet (÷3)', hint: 'Note', keywords: 'subdivide tuplet',
      run: () => { const m = b()?.getModule(); const s = b()?.getSelectedNote(); if (!m || !s || s.id === 0) return; const t = splitNoteExact(m, s.id, 3); if (t.length) b()?.commitScoreChange('Split note ÷3', t); } },
    { id: 'tr-rat', title: 'Transform: Rationalize Pitches to Pure Fractions', hint: 'max den 32', keywords: 'just intonation snap approx continued fraction',
      run: () => { const m = b()?.getModule(); if (!m) return; const t = rationalizeSelectionPitches(m, ids(), 32); if (t.length) b()?.commitScoreChange('Rationalize pitches', t); } },
    { id: 'tr-tp5', title: 'Transform: Transpose Up Pure Fifth (×3/2)', hint: 'Selection / All', keywords: 'pitch shift modulate',
      run: () => { const m = b()?.getModule(); if (!m) return; const t = transposeSelectionByExpr(m, ids(), '3/2'); if (t.length) b()?.commitScoreChange('Transpose ×3/2', t); } },
    { id: 'tr-tp5d', title: 'Transform: Transpose Down Pure Fifth (×2/3)', hint: 'Selection / All', keywords: 'pitch shift modulate',
      run: () => { const m = b()?.getModule(); if (!m) return; const t = transposeSelectionByExpr(m, ids(), '2/3'); if (t.length) b()?.commitScoreChange('Transpose ×2/3', t); } },
  ];
}

export function openCommandPalette(): void {
  palBackdrop?.remove();
  const commands = buildCommands();
  const overlay = document.createElement('div');
  overlay.className = 'rmt-modal-backdrop open';
  overlay.innerHTML = `
    <section class="rmt-modal-card" role="dialog" aria-modal="true" aria-label="Command Palette">
      <div class="rmt-modal-head">
        <input type="text" class="rmt-lib-search" style="max-width:none;width:100%" placeholder="Type a command or musical transform…" aria-label="Filter commands">
        <button type="button" class="rmt-close-x" data-close style="margin-left:8px">×</button>
      </div>
      <div class="rmt-modal-body">
        <div class="rmt-pal-list"></div>
      </div>
    </section>
  `;
  document.body.appendChild(overlay);
  palBackdrop = overlay;
  const close = () => { overlay.remove(); palBackdrop = null; };
  const input = overlay.querySelector<HTMLInputElement>('input')!;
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
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); activeIdx = (activeIdx + 1) % Math.max(1, visible.length); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); activeIdx = (activeIdx - 1 + visible.length) % Math.max(1, visible.length); render(); }
    else if (e.key === 'Enter' && visible[activeIdx]) { e.preventDefault(); const cmd = visible[activeIdx]; close(); cmd.run(); }
  });
  overlay.addEventListener('click', (e) => { if (e.target === overlay || (e.target as HTMLElement).closest('[data-close]')) close(); });
  render();
  setTimeout(() => input.focus(), 10);
}

export function initCommandPalette(): void {
  eventBus.on('palette:open', openCommandPalette);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (palBackdrop) { palBackdrop.remove(); palBackdrop = null; }
      else openCommandPalette();
    }
  });
}
