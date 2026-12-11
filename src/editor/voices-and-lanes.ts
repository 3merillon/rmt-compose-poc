/**
 * Voice / Layer Manager modal + Interactive Expression & Tempo Lanes drawer.
 * Lets composers inspect/select/recolor/reassign/mute/solo instrument voices
 * and paint per-note amplitude, attack, release, pan, or brightness directly.
 */
import { getPlayerBridge } from '../store/player-bridge.ts';
import { getInstrumentManager } from '../store/app-state.ts';
import { isMeasureNote } from '../note.ts';
import type { ScoreFields } from '../model-types.ts';
import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml } from '../utils/html-escape.ts';
import * as X from '../value/exact.ts';

let voiceModal: HTMLDivElement | null = null;
let lanesDrawer: HTMLElement | null = null;
let activeLane: 'amplitude' | 'attack' | 'release' | 'pan' | 'brightness' = 'amplitude';

function toggleVoicesModal(force?: boolean): void {
  const shouldOpen = force ?? !voiceModal;
  if (!shouldOpen) {
    voiceModal?.remove();
    voiceModal = null;
    return;
  }
  voiceModal?.remove();
  const bridge = getPlayerBridge();
  const mod = bridge?.getModule();
  if (!bridge || !mod) return;

  const groups = new Map<string, number[]>();
  for (const key of Object.keys(mod.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const n = mod.notes[id];
    if (isMeasureNote(n) || !n.hasExpression('frequency')) continue;
    const inst = (mod.findInstrument(n) || 'sine-wave').toLowerCase();
    const arr = groups.get(inst) ?? [];
    arr.push(id);
    groups.set(inst, arr);
  }
  const filter = bridge.getVoiceFilter();
  const allInsts = getInstrumentManager()?.getAvailableInstruments() ?? ['sine-wave', 'piano', 'violin', 'organ'];

  const overlay = document.createElement('div');
  overlay.className = 'rmt-modal-backdrop open';
  overlay.innerHTML = `
    <section class="rmt-modal-card wide" role="dialog" aria-modal="true" aria-label="Voices and Layers">
      <div class="rmt-modal-head">
        <h3>Voices &amp; Layers (${groups.size})</h3>
        <button type="button" class="rmt-close-x" data-close>×</button>
      </div>
      <div class="rmt-modal-body">
        ${groups.size === 0 ? '<div class="rmt-lib-foot-muted">No sounding notes yet.</div>' : [...groups.entries()].map(([inst, ids]) => `
          <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:9px;background:var(--v3-surface-2);border:1px solid var(--v3-border)">
            <div>
              <strong style="text-transform:capitalize">${escapeHtml(inst)}</strong>
              <span style="color:var(--v3-muted);font-size:11px;margin-left:6px">${ids.length} note${ids.length === 1 ? '' : 's'}</span>
            </div>
            <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px">
              <button type="button" class="rmt-ms-btn mute ${filter.muted.has(inst) ? 'active' : ''}" data-vact="mute" data-inst="${escapeHtml(inst)}" style="padding:0 10px">M</button>
              <button type="button" class="rmt-ms-btn solo ${filter.solo.has(inst) ? 'active' : ''}" data-vact="solo" data-inst="${escapeHtml(inst)}" style="padding:0 10px">S</button>
              <button type="button" class="rmt-btn-sec" data-vact="select" data-inst="${escapeHtml(inst)}">Select</button>
              <select class="rmt-lib-select" data-vinst="${escapeHtml(inst)}" aria-label="Reassign ${escapeHtml(inst)}">
                ${allInsts.map((name) => `<option value="${escapeHtml(name)}" ${name === inst ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}
              </select>
              <input type="color" value="#ffa800" data-vcol="${escapeHtml(inst)}" title="Recolor entire voice" style="width:28px;height:28px;border:none;background:none;cursor:pointer">
            </div>
          </div>
        `).join('')}
      </div>
      <div class="rmt-modal-foot">
        <button type="button" class="rmt-btn-sec" data-close>Close</button>
      </div>
    </section>
  `;
  document.body.appendChild(overlay);
  voiceModal = overlay;

  const onDocKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !overlay.isConnected) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    close();
  };
  const close = () => {
    document.removeEventListener('keydown', onDocKey, true);
    overlay.remove();
    voiceModal = null;
  };
  document.addEventListener('keydown', onDocKey, true);
  overlay.addEventListener('click', (e) => { if (e.target === overlay || (e.target as HTMLElement).closest('[data-close]')) close(); });

  overlay.querySelectorAll<HTMLButtonElement>('[data-vact]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inst = btn.dataset.inst!;
      const ids = groups.get(inst) ?? [];
      if (btn.dataset.vact === 'select') {
        bridge.setMultiSelection(ids);
        close();
      } else if (btn.dataset.vact === 'mute') {
        const f = bridge.getVoiceFilter();
        if (f.muted.has(inst)) f.muted.delete(inst); else f.muted.add(inst);
        bridge.setVoiceFilter(f.hidden, f.muted, f.solo);
        toggleVoicesModal(true);
      } else if (btn.dataset.vact === 'solo') {
        const f = bridge.getVoiceFilter();
        if (f.solo.has(inst)) f.solo.delete(inst); else f.solo.add(inst);
        bridge.setVoiceFilter(f.hidden, f.muted, f.solo);
        toggleVoicesModal(true);
      }
    });
  });

  overlay.querySelectorAll<HTMLSelectElement>('[data-vinst]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const oldInst = sel.dataset.vinst!;
      const nextInst = sel.value;
      const ids = groups.get(oldInst) ?? [];
      for (const id of ids) mod.getNoteById(id)?.setVariable('instrument', nextInst);
      bridge.commitScoreChange(`Reassign ${oldInst} → ${nextInst}`, ids);
      toggleVoicesModal(true);
    });
  });

  overlay.querySelectorAll<HTMLInputElement>('[data-vcol]').forEach((inp) => {
    inp.addEventListener('change', () => {
      const inst = inp.dataset.vcol!;
      const h = inp.value.replace('#', '');
      const rgba = `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},0.78)`;
      const ids = groups.get(inst) ?? [];
      for (const id of ids) {
        const n = mod.getNoteById(id);
        if (n) n.properties.color = rgba;
      }
      bridge.commitScoreChange(`Recolor ${inst}`, ids);
    });
  });
}

// ---- Expression & Shaping Lanes Drawer ----

function laneBounds(lane: typeof activeLane): { min: number; max: number; def: number } {
  if (lane === 'amplitude') return { min: 0, max: 4, def: 1 };
  if (lane === 'attack') return { min: 0, max: 1, def: 0.02 };
  if (lane === 'release') return { min: 0, max: 4, def: 0.1 };
  if (lane === 'pan') return { min: -1, max: 1, def: 0 };
  return { min: 0, max: 1, def: 0.75 };
}

function readLaneValue(noteId: number, lane: typeof activeLane): number {
  const mod = getPlayerBridge()?.getModule();
  const n = mod?.getNoteById(noteId);
  const { def } = laneBounds(lane);
  if (!n) return def;
  if (lane === 'amplitude' || lane === 'attack' || lane === 'release') {
    if (!n.hasExpression(lane)) return def;
    return X.toNumber(n.getExactVariable(lane), def);
  }
  const meta = (n as unknown as { v3Meta?: Partial<ScoreFields> }).v3Meta;
  const v = meta?.[lane];
  return typeof v === 'number' && Number.isFinite(v) ? v : def;
}

function writeLaneValue(noteId: number, lane: typeof activeLane, val: number): void {
  const bridge = getPlayerBridge();
  if (bridge?.getSandboxState?.()) return;
  const mod = bridge?.getModule();
  const n = mod?.getNoteById(noteId);
  if (!n) return;
  const { min, max } = laneBounds(lane);
  const clamped = Math.max(min, Math.min(max, val));
  const num = Math.round(clamped * 100);
  if (lane === 'amplitude' || lane === 'attack' || lane === 'release') {
    n.setVariable(`${lane}String`, num % 100 === 0 ? String(num / 100) : `${num}/100`);
  } else {
    const host = n as unknown as { v3Meta?: Partial<ScoreFields> };
    host.v3Meta = { ...(host.v3Meta ?? {}), [lane]: num / 100 };
  }
}

interface LaneBarHit { id: number; x: number; w: number }
let lastBars: LaneBarHit[] = [];

function drawLanes(): void {
  if (!lanesDrawer || !lanesDrawer.classList.contains('open')) return;
  const canvas = lanesDrawer.querySelector<HTMLCanvasElement>('.rmt-lanes-canvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor(rect.width * dpr));
  canvas.height = Math.max(1, Math.floor(rect.height * dpr));
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(dpr, dpr);
  const W = rect.width;
  const H = rect.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#111319';
  ctx.fillRect(0, 0, W, H);

  const mod = getPlayerBridge()?.getModule();
  if (!mod) return;
  const notes: Array<{ id: number; t: number; d: number; color: string }> = [];
  let minStart = 0;
  let maxEnd = 1;
  for (const key of Object.keys(mod.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const n = mod.notes[id];
    if (isMeasureNote(n) || !n.hasExpression('frequency') || !n.hasExpression('startTime') || !n.hasExpression('duration')) continue;
    const t = X.toNumber(n.getExactVariable('startTime'), 0);
    const d = X.toNumber(n.getExactVariable('duration'), 0.25);
    minStart = Math.min(minStart, t);
    maxEnd = Math.max(maxEnd, t + d);
    notes.push({ id, t, d, color: typeof n.properties.color === 'string' ? n.properties.color : '#ffa800' });
    if (notes.length >= 1200) break;
  }
  const span = Math.max(1, maxEnd - minStart);
  const { min, max } = laneBounds(activeLane);
  const padX = 16;
  const padY = 14;
  const plotW = Math.max(1, W - padX * 2);
  const plotH = Math.max(1, H - padY * 2);

  // Horizontal guide lines
  ctx.strokeStyle = 'rgba(255,255,255,0.09)';
  ctx.lineWidth = 1;
  for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
    const y = padY + plotH * (1 - frac);
    ctx.beginPath();
    ctx.moveTo(padX, y);
    ctx.lineTo(W - padX, y);
    ctx.stroke();
  }

  lastBars = [];
  for (const n of notes) {
    const val = readLaneValue(n.id, activeLane);
    const norm = (val - min) / (max - min);
    const x = padX + ((n.t - minStart) / span) * plotW;
    const w = Math.max(5, Math.min(28, (n.d / span) * plotW));
    const yTop = padY + plotH * (1 - norm);
    const yZero = activeLane === 'pan' ? padY + plotH * 0.5 : padY + plotH;
    ctx.fillStyle = n.color;
    ctx.fillRect(x, Math.min(yTop, yZero), w, Math.max(2, Math.abs(yZero - yTop)));
    ctx.fillStyle = '#fff';
    ctx.fillRect(x, yTop - 1.5, w, 3);
    lastBars.push({ id: n.id, x, w });
  }

  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillText(String(max), 4, padY + 8);
  ctx.fillText(String(min), 4, padY + plotH);
}

function toggleLanesDrawer(force?: boolean): void {
  if (!lanesDrawer) {
    lanesDrawer = document.createElement('section');
    lanesDrawer.className = 'rmt-lanes-drawer';
    lanesDrawer.setAttribute('aria-label', 'Expression automation lanes');
    lanesDrawer.innerHTML = `
      <div class="rmt-lanes-bar">
        <div class="rmt-seg">
          <button type="button" data-lane="amplitude" class="active">Amplitude</button>
          <button type="button" data-lane="attack">Attack</button>
          <button type="button" data-lane="release">Release</button>
          <button type="button" data-lane="pan">Pan</button>
          <button type="button" data-lane="brightness">Brightness</button>
        </div>
        <span class="rmt-lib-foot-muted">Click or drag bars to edit per-note expression</span>
        <button type="button" class="rmt-close-x" data-close style="width:24px;height:24px;font-size:15px">×</button>
      </div>
      <canvas class="rmt-lanes-canvas"></canvas>
    `;
    document.body.appendChild(lanesDrawer);
    lanesDrawer.querySelector('[data-close]')?.addEventListener('click', () => toggleLanesDrawer(false));
    lanesDrawer.querySelectorAll<HTMLButtonElement>('[data-lane]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeLane = btn.dataset.lane as typeof activeLane;
        lanesDrawer!.querySelectorAll('[data-lane]').forEach((b) => b.classList.toggle('active', b === btn));
        drawLanes();
      });
    });

    const canvas = lanesDrawer.querySelector<HTMLCanvasElement>('.rmt-lanes-canvas')!;
    let painting = false;
    const dirty = new Set<number>();
    const paintAt = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      const padY = 14;
      const plotH = Math.max(1, rect.height - padY * 2);
      const norm = 1 - Math.max(0, Math.min(1, (y - padY) / plotH));
      const { min, max } = laneBounds(activeLane);
      const val = min + norm * (max - min);
      for (const bar of lastBars) {
        if (x >= bar.x - 4 && x <= bar.x + bar.w + 4) {
          writeLaneValue(bar.id, activeLane, val);
          dirty.add(bar.id);
        }
      }
      drawLanes();
    };
    canvas.addEventListener('pointerdown', (e) => {
      painting = true;
      dirty.clear();
      canvas.setPointerCapture(e.pointerId);
      paintAt(e.clientX, e.clientY);
    });
    canvas.addEventListener('pointermove', (e) => { if (painting) paintAt(e.clientX, e.clientY); });
    const endPaint = () => {
      if (!painting) return;
      painting = false;
      if (dirty.size > 0) {
        getPlayerBridge()?.commitScoreChange(`Edit ${activeLane} lane (${dirty.size} notes)`, [...dirty]);
        dirty.clear();
      }
    };
    canvas.addEventListener('pointerup', endPaint);
    canvas.addEventListener('pointercancel', endPaint);
    let laneResizeRaf: number | null = null;
    window.addEventListener('resize', () => {
      if (!lanesDrawer || !lanesDrawer.classList.contains('open') || laneResizeRaf !== null) return;
      laneResizeRaf = requestAnimationFrame(() => {
        laneResizeRaf = null;
        drawLanes();
      });
    }, { passive: true });
  }
  const open = force ?? !lanesDrawer.classList.contains('open');
  lanesDrawer.classList.toggle('open', open);
  if (open) requestAnimationFrame(drawLanes);
}

export function initVoicesAndLanes(): void {
  eventBus.on('voices:toggle', (opts) => toggleVoicesModal(opts?.open));
  eventBus.on('lanes:toggle', (opts) => toggleLanesDrawer(opts?.open));
  eventBus.on('score:mutated', () => {
    if (lanesDrawer?.classList.contains('open')) requestAnimationFrame(drawLanes);
  });
}
