/**
 * Non-DSL Quick Composer panel injected seamlessly above raw rows inside
 * `#note-widget`, keeping live two-way synchronization with exact DSL strings.
 *
 * Includes:
 *   - One-tap pure interval multipliers & syntonic/septimal comma nudges
 *   - Interactive 5-limit & 7-limit Tonnetz lattice pad
 *   - Visual rhythm & tuplet duration chips
 *   - Tap-on-canvas visual reference wiring (with cycle prevention)
 *   - Exact "Flip pitch link" reversal (B = r * A  <=>  A = (1/r) * B)
 *   - Button to open the custom touch-friendly Fraction & Expression Keypad
 */
import Fraction from 'fraction.js';
import { getPlayerBridge } from '../store/player-bridge.ts';
import { isMeasureNote } from '../note.ts';
import { findDependencyCycle } from '../variable-deps.ts';
import { compiler } from '../expression-compiler.ts';
import { rewriteNoteReferences } from '../dsl/remap-note-ids.ts';
import { PropertyMap } from '../dsl/constants.ts';
import { auditionNotes } from '../library/audition.ts';
import * as X from '../value/exact.ts';
import { openFractionKeypad } from './mobile-ux.ts';

let showTonnetz = false;
let tonnetzSevenLimit = false;
let initialized = false;

const INTERVAL_STEPS: ReadonlyArray<{ label: string; n: number; d: number; tip: string }> = [
  { label: '−8ve', n: 1, d: 2, tip: 'Down one octave (×1/2)' },
  { label: '−P5', n: 2, d: 3, tip: 'Down just fifth (×2/3)' },
  { label: '−P4', n: 3, d: 4, tip: 'Down just fourth (×3/4)' },
  { label: '−M3', n: 4, d: 5, tip: 'Down just major 3rd (×4/5)' },
  { label: '−m3', n: 5, d: 6, tip: 'Down just minor 3rd (×5/6)' },
  { label: '+m3', n: 6, d: 5, tip: 'Up just minor 3rd (×6/5)' },
  { label: '+M3', n: 5, d: 4, tip: 'Up just major 3rd (×5/4)' },
  { label: '+P4', n: 4, d: 3, tip: 'Up just fourth (×4/3)' },
  { label: '+P5', n: 3, d: 2, tip: 'Up just fifth (×3/2)' },
  { label: '+H7', n: 7, d: 4, tip: 'Up harmonic 7th (×7/4)' },
  { label: '+8ve', n: 2, d: 1, tip: 'Up one octave (×2)' },
];

const COMMAS: ReadonlyArray<{ label: string; n: number; d: number; tip: string }> = [
  { label: '−81/80', n: 80, d: 81, tip: 'Lower by syntonic comma (−21.5¢)' },
  { label: '+81/80', n: 81, d: 80, tip: 'Raise by syntonic comma (+21.5¢)' },
  { label: '−64/63', n: 63, d: 64, tip: 'Lower by septimal comma (−27.3¢)' },
  { label: '+64/63', n: 64, d: 63, tip: 'Raise by septimal comma (+27.3¢)' },
];

const RHYTHMS: ReadonlyArray<{ label: string; expr?: string; mul?: [number, number] }> = [
  { label: '4', expr: 'base.d * 4' },
  { label: '2', expr: 'base.d * 2' },
  { label: '1', expr: 'base.d' },
  { label: '½', expr: 'base.d / 2' },
  { label: '¼', expr: 'base.d / 4' },
  { label: '⅛', expr: 'base.d / 8' },
  { label: '·×3/2', mul: [3, 2] },
  { label: '÷3', mul: [1, 3] },
  { label: '÷5', mul: [1, 5] },
  { label: '÷7', mul: [1, 7] },
];

function foldOctaveRatio(n: bigint, d: bigint): [bigint, bigint] {
  const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));
  const g = gcd(n, d);
  n /= g; d /= g;
  while (n >= d * 2n) d *= 2n;
  while (n < d) n *= 2n;
  const g2 = gcd(n, d);
  return [n / g2, d / g2];
}

function buildTonnetzCells(sevenLimit: boolean): Array<{ n: number; d: number; label: string; cents: number; center: boolean }> {
  const rowFactors: ReadonlyArray<[bigint, bigint, string]> = sevenLimit
    ? [[7n, 4n, '×7'], [1n, 1n, '1'], [4n, 7n, '÷7']]
    : [[5n, 4n, '×5'], [1n, 1n, '1'], [4n, 5n, '÷5']];
  const colFactors: ReadonlyArray<[bigint, bigint]> = [
    [16n, 9n], [4n, 3n], [1n, 1n], [3n, 2n], [9n, 8n],
  ];
  const out = [];
  for (let r = 0; r < rowFactors.length; r++) {
    for (let c = 0; c < colFactors.length; c++) {
      const [n, d] = foldOctaveRatio(rowFactors[r][0] * colFactors[c][0], rowFactors[r][1] * colFactors[c][1]);
      const nn = Number(n);
      const dd = Number(d);
      out.push({
        n: nn,
        d: dd,
        label: `${nn}/${dd}`,
        cents: Math.round(1200 * Math.log2(nn / dd)),
        center: r === 1 && c === 2,
      });
    }
  }
  return out;
}

function scaleExpr(expr: string, frac: Fraction): string {
  const num = frac.s * frac.n;
  const den = frac.d;
  if (num === den) return expr;
  const factor = den === 1n ? String(num) : `(${num}/${den})`;
  const trimmed = expr.trim();
  const simple = /^(\[\d+\]|base)\.[a-z]+$/i.test(trimmed) || /^\(\d+\/\d+\)$/.test(trimmed) || /^\d+$/.test(trimmed);
  return simple ? `${factor} * ${trimmed}` : `${factor} * (${trimmed})`;
}

function followedFreqNoteId(expr: string | null | undefined): number | null {
  if (!expr) return null;
  const m = expr.match(/\[(\d+)\]\.(?:f|freq|frequency)\b/);
  return m ? Number(m[1]) : null;
}

function wouldCreateCycle(noteId: number, varName: 'frequency' | 'startTime' | 'duration', expr: string): boolean {
  const mod = getPlayerBridge()?.getModule();
  if (!mod) return true;
  const compiled = compiler.compile(expr);
  return findDependencyCycle(mod, noteId, varName, compiled) != null;
}

function blockIfSandbox(bridge: ReturnType<typeof getPlayerBridge>): boolean {
  if (bridge?.getSandboxState()) {
    bridge.notify('Sandbox preview is read-only — copy to your workspace to edit.', 'info', 2600);
    return true;
  }
  return false;
}

function flipPitchLink(noteId: number): void {
  const bridge = getPlayerBridge();
  if (blockIfSandbox(bridge)) return;
  const mod = bridge?.getModule();
  if (!bridge || !mod || noteId === 0) return;
  const child = mod.getNoteById(noteId);
  if (!child || !child.hasExpression('frequency')) return;
  const followed = followedFreqNoteId(child.getExpressionSource('frequency'));
  if (followed == null || followed === 0 || followed === noteId) {
    bridge.notify('Select a note following another non-base note’s pitch to flip.', 'info');
    return;
  }
  const parent = mod.getNoteById(followed);
  if (!parent || !parent.hasExpression('frequency')) return;
  const childF = child.getExactVariable('frequency');
  const parentF = parent.getExactVariable('frequency');
  const parentSrc = parent.getExpressionSource('frequency');
  if (!childF || !parentF || !parentSrc) return;

  const inv = X.div(parentF, childF);
  const newParentExpr = X.equals(inv, new Fraction(1)) ? `[${child.id}].f` : `(${X.toText(inv)}) * [${child.id}].f`;
  const ratioForward = X.div(childF, parentF);
  const newChildExpr = X.equals(ratioForward, new Fraction(1))
    ? parentSrc
    : `(${X.toText(ratioForward)}) * (${parentSrc})`;

  // Ensure parentSrc does not already depend on child.frequency.
  if (wouldCreateCycle(child.id, 'frequency', newChildExpr)) {
    bridge.notify('Cannot flip: would introduce a circular pitch reference.', 'error');
    return;
  }
  // Verify no direct self-ref on rewritten parent expression.
  const rewrittenParentCheck = rewriteNoteReferences(newParentExpr, (id, prop, orig) => {
    const canon = Object.hasOwn(PropertyMap, prop) ? PropertyMap[prop as keyof typeof PropertyMap] : undefined;
    if (id === parent.id && canon === 'frequency') return null;
    return orig;
  });
  if (rewrittenParentCheck == null) {
    bridge.notify('Cannot flip: self-referential pitch link.', 'error');
    return;
  }
  child.setVariable('frequencyString', newChildExpr);
  parent.setVariable('frequencyString', newParentExpr);
  bridge.commitScoreChange(`Flip pitch link [${child.id}] ⇄ [${parent.id}]`, [child.id, parent.id]);
  bridge.notify(`Flipped pitch link: [${parent.id}] now follows [${child.id}]`, 'success');
}

function previewNotePitch(noteId: number): void {
  const mod = getPlayerBridge()?.getModule();
  const n = mod?.getNoteById(noteId);
  if (!n || !n.hasExpression('frequency')) return;
  const hz = X.toNumber(n.getExactVariable('frequency'), NaN);
  if (!Number.isFinite(hz) || hz < 20 || hz > 14000) return;
  void auditionNotes(`qc:${noteId}:${Math.round(hz * 10)}`, [
    { startSec: 0, durSec: 0.35, freqHz: hz, gain: 0.24, instrument: n.properties.instrument ?? undefined },
  ]);
}

function renderPanel(container: HTMLElement): void {
  const bridge = getPlayerBridge();
  const note = bridge?.getSelectedNote();
  const existing = container.querySelector('.rmt-quick-composer');
  if (!note || note.id === 0 || isMeasureNote(note)) {
    existing?.remove();
    return;
  }
  const panel = existing ?? document.createElement('div');
  panel.className = 'rmt-quick-composer';
  const anchorId = followedFreqNoteId(note.getExpressionSource('frequency')) ?? 0;
  const anchorRef = anchorId === 0 ? 'base' : `[${anchorId}]`;

  const tonnetzHtml = showTonnetz
    ? `<div class="rmt-qc-row" style="justify-content:space-between;align-items:center">
         <span style="font-size:10px;color:var(--v3-muted)">Relative to <code>${anchorRef}.f</code></span>
         <button type="button" class="rmt-qc-btn" data-qc="toggle-lim">${tonnetzSevenLimit ? '7-Limit' : '5-Limit'}</button>
       </div>
       <div class="rmt-tonnetz-grid">
         ${buildTonnetzCells(tonnetzSevenLimit).map((c) => `
           <button type="button" class="rmt-tonnetz-cell ${c.center ? 'center' : ''}" data-tz-n="${c.n}" data-tz-d="${c.d}">
             ${c.label}<small>${c.cents}¢</small>
           </button>
         `).join('')}
       </div>`
    : '';

  panel.innerHTML = `
    <div class="rmt-qc-head">
      <span>Quick Compose · [${note.id}]</span>
      <span style="display:inline-flex;gap:4px">
        <button type="button" class="rmt-qc-btn" data-qc="tonnetz" title="Toggle harmonic lattice picker">${showTonnetz ? 'Hide Lattice' : 'Lattice'}</button>
        <button type="button" class="rmt-qc-btn" data-qc="keypad" title="Open touch Fraction & Expression keypad">⌨ 1/2</button>
      </span>
    </div>
    <div class="rmt-qc-row">
      ${INTERVAL_STEPS.map((st) => `<button type="button" class="rmt-qc-btn" data-mul-n="${st.n}" data-mul-d="${st.d}" title="${st.tip}">${st.label}</button>`).join('')}
    </div>
    <div class="rmt-qc-row">
      ${COMMAS.map((st) => `<button type="button" class="rmt-qc-btn" data-mul-n="${st.n}" data-mul-d="${st.d}" title="${st.tip}">${st.label}</button>`).join('')}
    </div>
    ${tonnetzHtml}
    <div class="rmt-qc-row">
      ${RHYTHMS.map((r, i) => `<button type="button" class="rmt-qc-btn" data-rhy="${i}" title="Set/scale note duration">${r.label}</button>`).join('')}
    </div>
    <div class="rmt-qc-row">
      <button type="button" class="rmt-qc-btn" data-anchor="frequency" title="Tap another note to follow its pitch">↗ Pitch</button>
      <button type="button" class="rmt-qc-btn" data-anchor="startTime" title="Tap another note to match its start">↗ Start</button>
      <button type="button" class="rmt-qc-btn" data-anchor="endToStart" title="Tap another note to start right after it ends">↗ After</button>
      <button type="button" class="rmt-qc-btn" data-anchor="duration" title="Tap another note to match its duration">↗ Dur</button>
      <button type="button" class="rmt-qc-btn" data-qc="flip" title="Reverse who follows whom in pitch">⇄ Flip</button>
    </div>
  `;

  if (!existing) container.prepend(panel);

  panel.querySelectorAll<HTMLButtonElement>('[data-mul-n]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const b = getPlayerBridge();
      if (blockIfSandbox(b)) return;
      const cur = b?.getSelectedNote();
      if (!b || !cur || !cur.hasExpression('frequency')) return;
      const src = cur.getExpressionSource('frequency') || 'base.f';
      const frac = new Fraction(Number(btn.dataset.mulN), Number(btn.dataset.mulD));
      const next = scaleExpr(src, frac);
      cur.setVariable('frequencyString', next);
      b.commitScoreChange(`Multiply [${cur.id}].f by ${frac.toFraction()}`, [cur.id]);
      previewNotePitch(cur.id);
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-tz-n]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const b = getPlayerBridge();
      if (blockIfSandbox(b)) return;
      const cur = b?.getSelectedNote();
      if (!b || !cur) return;
      const n = Number(btn.dataset.tzN);
      const d = Number(btn.dataset.tzD);
      const next = n === d ? `${anchorRef}.f` : `(${n}/${d}) * ${anchorRef}.f`;
      if (wouldCreateCycle(cur.id, 'frequency', next)) {
        b.notify('That lattice link would create a cycle.', 'error');
        return;
      }
      cur.setVariable('frequencyString', next);
      b.commitScoreChange(`Set [${cur.id}].f to ${n}/${d} × ${anchorRef}`, [cur.id]);
      previewNotePitch(cur.id);
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-rhy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const b = getPlayerBridge();
      if (blockIfSandbox(b)) return;
      const cur = b?.getSelectedNote();
      if (!b || !cur) return;
      const spec = RHYTHMS[Number(btn.dataset.rhy)];
      if (!spec) return;
      const next = spec.expr
        ? spec.expr
        : scaleExpr(cur.getExpressionSource('duration') || 'base.d', new Fraction(spec.mul![0], spec.mul![1]));
      cur.setVariable('durationString', next);
      b.commitScoreChange(`Update [${cur.id}].d`, [cur.id]);
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-anchor]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const b = getPlayerBridge();
      if (blockIfSandbox(b)) return;
      const cur = b?.getSelectedNote();
      if (!b || !cur) return;
      const variable = btn.dataset.anchor as 'frequency' | 'startTime' | 'endToStart' | 'duration';
      b.setAnchorPickRequest({
        sourceNoteId: cur.id,
        variable,
        onPick(targetId) {
          if (blockIfSandbox(b)) return;
          if (targetId === cur.id) { b.notify('A note cannot anchor to itself.', 'error'); return; }
          const ref = targetId === 0 ? 'base' : `[${targetId}]`;
          const field = variable === 'endToStart' ? 'startTime' : variable;
          const expr = variable === 'endToStart'
            ? (targetId === 0 ? 'base.t' : `${ref}.t + ${ref}.d`)
            : `${ref}.${field === 'frequency' ? 'f' : field === 'duration' ? 'd' : 't'}`;
          if (wouldCreateCycle(cur.id, field, expr)) {
            b.notify(`Blocked: anchoring [${cur.id}].${field} to ${ref} creates a dependency cycle.`, 'error');
            return;
          }
          cur.setVariable(`${field}String`, expr);
          b.commitScoreChange(`Anchor [${cur.id}].${field} → ${ref}`, [cur.id]);
          b.notify(`Anchored [${cur.id}].${field} to ${ref}`, 'success');
        },
      });
    });
  });

  panel.querySelector('[data-qc="tonnetz"]')?.addEventListener('click', () => {
    showTonnetz = !showTonnetz;
    renderPanel(container);
  });
  panel.querySelector('[data-qc="toggle-lim"]')?.addEventListener('click', () => {
    tonnetzSevenLimit = !tonnetzSevenLimit;
    renderPanel(container);
  });
  panel.querySelector('[data-qc="flip"]')?.addEventListener('click', () => {
    const cur = getPlayerBridge()?.getSelectedNote();
    if (cur) flipPitchLink(cur.id);
  });
  panel.querySelector('[data-qc="keypad"]')?.addEventListener('click', () => {
    const inp = container.querySelector<HTMLInputElement>('input[type="text"], textarea');
    if (inp) openFractionKeypad(inp);
    else getPlayerBridge()?.notify('Tap any Raw expression field first to edit with the fraction keypad.', 'info');
  });
}

export function initQuickComposer(): void {
  if (initialized) return;
  initialized = true;
  const content = document.querySelector<HTMLElement>('#note-widget .note-widget-content');
  if (!content) return;
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      renderPanel(content);
    });
  };
  const mo = new MutationObserver((records) => {
    if (records.every((r) => (r.target as HTMLElement).closest?.('.rmt-quick-composer'))) return;
    schedule();
  });
  mo.observe(content, { childList: true });
}
