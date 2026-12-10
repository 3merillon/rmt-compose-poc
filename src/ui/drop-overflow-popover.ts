/**
 * Inline overflow popover for backward module drops ("Before" / "Land on")
 * when the dropped module reaches before base.t.
 *
 * Offers:
 *   1. Shift piece forward (+Δ beats, with optional barline alignment)
 *   2. Compress phrase to fit [base.t, targetAnchor] (exact rational scaling)
 *   3. Cancel
 * Plus a "Remember choice" checkbox persisted to settingsStore.
 */
import type { OverflowResolution, PlacementPlan } from '../module-placement.ts';
import { escapeHtml } from '../utils/html-escape.ts';
import { settingsStore } from '../settings/settings-store.ts';

export interface OverflowChoiceResult {
  resolution: OverflowResolution;
  alignToMeasure: boolean;
}

let activeOverlay: HTMLDivElement | null = null;
let activeCancel: (() => void) | null = null;

function fmtBeats(beats: number): string {
  const rounded = Math.round(beats * 1000) / 1000;
  return `${rounded} beat${Math.abs(rounded) === 1 ? '' : 's'}`;
}

export function dismissDropOverflowPopover(): void {
  const cancel = activeCancel;
  activeCancel = null;
  if (activeOverlay) {
    activeOverlay.remove();
    activeOverlay = null;
  }
  if (cancel) cancel();
}

export function promptDropOverflow(
  plan: PlacementPlan,
  anchor?: { clientX?: number; clientY?: number },
): Promise<OverflowChoiceResult> {
  dismissDropOverflowPopover();
  return new Promise((resolve) => {
    const savedAlign = !!settingsStore.get('library')?.alignBackwardShiftToMeasure;
    const overlay = document.createElement('div');
    overlay.className = 'rmt-overflow-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Phrase extends before piece start');

    const card = document.createElement('div');
    card.className = 'rmt-overflow-popover';

    const warningsHtml: string[] = [];
    if (plan.shiftInvariantWarnings.length > 0) {
      const ids = plan.shiftInvariantWarnings.slice(0, 5).map((w) => `[${w.noteId}]`).join(', ');
      warningsHtml.push(
        `<div class="rmt-overflow-warn">Shift warning: ${plan.shiftInvariantWarnings.length} note(s) (${escapeHtml(ids)}) reference absolute time non-linearly and may change relative timing or pitch.</div>`,
      );
    }
    if (plan.shortNoteWarning && plan.minCompressedDurSec != null) {
      warningsHtml.push(
        `<div class="rmt-overflow-warn">Compress note: shortest duration shrinks to ${(plan.minCompressedDurSec * 1000).toFixed(1)} ms (below 15 ms release floor).</div>`,
      );
    }
    if (plan.nonLinearWarning) {
      warningsHtml.push(
        `<div class="rmt-overflow-info">This module uses non-linear timing expressions; its lead span was measured at the current tempo.</div>`,
      );
    }
    if (plan.approxPitchFallback) {
      warningsHtml.push(
        `<div class="rmt-overflow-info">Final pitch anchor could not be inverted symbolically; backward pitch link uses an approximate (~) factor.</div>`,
      );
    }

    const barOptionHtml = plan.barAlignedShiftBeats != null
      ? `<label class="rmt-overflow-check">
           <input type="checkbox" data-role="align-bar" ${savedAlign ? 'checked' : ''}>
           <span>Keep barline alignment (shift +${escapeHtml(fmtBeats(plan.barAlignedShiftBeats))})</span>
         </label>`
      : '';

    const compressSub = plan.canCompress && plan.compressScaleText
      ? `Exact scale ×${escapeHtml(plan.compressScaleText)} — piece start stays fixed`
      : 'No room before piece start — shift forward instead';

    card.innerHTML = `
      <div class="rmt-overflow-head">
        <strong>Extends before piece start</strong>
        <span class="rmt-overflow-badge">−${escapeHtml(fmtBeats(plan.deficitBeats))}</span>
      </div>
      <p class="rmt-overflow-desc">
        Dropping this module <code>${escapeHtml(plan.mode)}</code> note <code>[${plan.targetNoteId}]</code>
        reaches <strong>${escapeHtml(fmtBeats(plan.deficitBeats))}</strong> (${plan.deficitSec.toFixed(2)} s) before <code>base.t</code>.
      </p>
      ${warningsHtml.join('')}
      ${barOptionHtml}
      <div class="rmt-overflow-actions">
        <button type="button" class="rmt-ov-btn rmt-ov-primary" data-choice="shift">
          <span class="rmt-ov-title" data-role="shift-title">Shift piece forward (+${escapeHtml(fmtBeats(savedAlign && plan.barAlignedShiftBeats != null ? plan.barAlignedShiftBeats : plan.deficitBeats))})</span>
          <span class="rmt-ov-sub">Moves existing root notes &amp; bars right exactly</span>
        </button>
        <button type="button" class="rmt-ov-btn" data-choice="compress" ${plan.canCompress ? '' : 'disabled'}>
          <span class="rmt-ov-title">Compress phrase to fit</span>
          <span class="rmt-ov-sub">${compressSub}</span>
        </button>
        <button type="button" class="rmt-ov-btn rmt-ov-ghost" data-choice="cancel">
          <span class="rmt-ov-title">Cancel</span>
        </button>
      </div>
      <label class="rmt-overflow-check rmt-overflow-remember">
        <input type="checkbox" data-role="remember">
        <span>Always do this (changeable in Settings)</span>
      </label>
    `;

    overlay.appendChild(card);
    document.body.appendChild(overlay);
    activeOverlay = overlay;

    // Position near pointer on wide viewports; CSS anchors as bottom sheet on phones.
    if (window.innerWidth > 540 && anchor?.clientX != null && anchor?.clientY != null) {
      const rect = card.getBoundingClientRect();
      const left = Math.max(12, Math.min(window.innerWidth - rect.width - 12, anchor.clientX - rect.width / 2));
      const top = Math.max(58, Math.min(window.innerHeight - rect.height - 12, anchor.clientY + 14));
      card.style.position = 'fixed';
      card.style.left = `${left}px`;
      card.style.top = `${top}px`;
    }

    const alignBox = card.querySelector<HTMLInputElement>('[data-role="align-bar"]');
    const shiftTitle = card.querySelector<HTMLElement>('[data-role="shift-title"]');
    const rememberBox = card.querySelector<HTMLInputElement>('[data-role="remember"]');

    alignBox?.addEventListener('change', () => {
      if (!shiftTitle) return;
      const b = alignBox.checked && plan.barAlignedShiftBeats != null ? plan.barAlignedShiftBeats : plan.deficitBeats;
      shiftTitle.textContent = `Shift piece forward (+${fmtBeats(b)})`;
    });

    let settled = false;
    const finish = (resolution: OverflowResolution) => {
      if (settled) return;
      settled = true;
      activeCancel = null;
      const alignToMeasure = !!alignBox?.checked;
      if (rememberBox?.checked && (resolution === 'shift' || resolution === 'compress')) {
        try {
          settingsStore.set('library.backwardOverflow', resolution);
          if (alignBox) settingsStore.set('library.alignBackwardShiftToMeasure', alignToMeasure);
        } catch {}
      }
      document.removeEventListener('keydown', onKey, true);
      dismissDropOverflowPopover();
      resolve({ resolution, alignToMeasure });
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish('cancel');
      }
    };
    activeCancel = () => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      resolve({ resolution: 'cancel', alignToMeasure: false });
    };
    document.addEventListener('keydown', onKey, true);

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) finish('cancel');
    });
    card.querySelectorAll<HTMLButtonElement>('[data-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        const c = btn.dataset.choice as OverflowResolution;
        finish(c);
      });
    });
  });
}

/** Lightweight translucent SVG/DOM drag ghost for previewing drops on the canvas. */
let ghostEl: HTMLDivElement | null = null;

export interface DropGhostRect {
  leftPx: number;
  topPx: number;
  widthPx: number;
  heightPx: number;
  color: string;
  overflows: boolean;
  num?: string;
  den?: string;
  showOverlays?: boolean;
  showArrows?: boolean;
}

export function updateDropGhost(
  rects: DropGhostRect[] | null,
  badgeText?: string,
  targetNoteId?: number,
): void {
  if (!rects || rects.length === 0) {
    if (ghostEl) {
      ghostEl.remove();
      ghostEl = null;
    }
    return;
  }
  if (!ghostEl) {
    ghostEl = document.createElement('div');
    ghostEl.className = 'rmt-drop-ghost-layer';
    document.body.appendChild(ghostEl);
  }
  if (targetNoteId != null) ghostEl.dataset.targetNoteId = String(targetNoteId);
  else delete ghostEl.dataset.targetNoteId;
  const frag = document.createDocumentFragment();
  const limit = Math.min(rects.length, 240);
  let minLeft = Infinity;
  let minTop = Infinity;
  for (let i = 0; i < limit; i++) {
    const r = rects[i];
    if (r.leftPx < minLeft) minLeft = r.leftPx;
    if (r.topPx < minTop) minTop = r.topPx;
    const w = Math.max(4, r.widthPx);
    const h = Math.max(4, r.heightPx);
    const div = document.createElement('div');
    div.className = r.overflows ? 'rmt-drop-ghost-note overflow' : 'rmt-drop-ghost-note';
    div.style.left = `${r.leftPx}px`;
    div.style.top = `${r.topPx}px`;
    div.style.width = `${w}px`;
    div.style.height = `${h}px`;
    div.style.borderRadius = `${Math.max(2, Math.min(6, h * 0.22))}px`;
    div.style.backgroundColor = r.overflows ? 'rgba(245, 158, 11, 0.58)' : r.color;

    if (r.showOverlays !== false && h >= 12) {
      const arrowW = Math.max(8, Math.round(h * 0.48));
      const tabW = Math.max(4, Math.round(h * 0.36));
      if (r.showArrows !== false && w >= arrowW + tabW + 10) {
        const arrows = document.createElement('span');
        arrows.className = 'rmt-gn-arrows';
        arrows.style.width = `${arrowW}px`;
        arrows.style.fontSize = `${Math.max(5, Math.floor(h * 0.24))}px`;
        arrows.innerHTML = '<span>▲</span><span>▼</span>';
        div.appendChild(arrows);
      }
      if (r.num && w >= 20) {
        const frac = document.createElement('span');
        frac.className = 'rmt-gn-frac';
        frac.style.fontSize = `${Math.max(6, Math.min(13, h * 0.29))}px`;
        const numEl = document.createElement('span');
        numEl.textContent = r.num;
        frac.appendChild(numEl);
        if (r.den) {
          const bar = document.createElement('span');
          bar.className = 'rmt-gn-bar';
          const denEl = document.createElement('span');
          denEl.textContent = r.den;
          frac.appendChild(bar);
          frac.appendChild(denEl);
        }
        div.appendChild(frac);
      }
      if (w >= tabW + 8) {
        const tab = document.createElement('span');
        tab.className = 'rmt-gn-tab';
        tab.style.width = `${tabW}px`;
        div.appendChild(tab);
      }
    }
    frag.appendChild(div);
  }
  if (badgeText && Number.isFinite(minLeft) && Number.isFinite(minTop)) {
    const badge = document.createElement('div');
    badge.className = 'rmt-drop-ghost-badge';
    badge.textContent = badgeText;
    badge.style.left = `${Math.max(8, minLeft)}px`;
    badge.style.top = `${Math.max(54, minTop - 26)}px`;
    frag.appendChild(badge);
  }
  ghostEl.replaceChildren(frag);
}
