/**
 * Shared accessible modal-stack utility providing:
 *   - Topmost-only Escape dismissal (capture phase with stopImmediatePropagation)
 *   - Initial focus transfer into the dialog
 *   - Tab / Shift+Tab focus trapping while topmost
 *   - Clean restoration of focus to the previously active element on teardown
 */

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const overlayStack: HTMLElement[] = [];

function getFocusable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((el) => {
    if (el.hasAttribute('hidden')) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

export function isTopmostModal(overlay: HTMLElement): boolean {
  for (let i = overlayStack.length - 1; i >= 0; i--) {
    if (overlayStack[i].isConnected) return overlayStack[i] === overlay;
  }
  const open = document.querySelectorAll<HTMLElement>('.rmt-modal-backdrop.open, .rmt-overflow-overlay, .delete-confirm-overlay');
  return open.length === 0 || open[open.length - 1] === overlay;
}

export function hasOpenModalOverlay(): boolean {
  for (let i = overlayStack.length - 1; i >= 0; i--) {
    if (overlayStack[i].isConnected) return true;
    overlayStack.splice(i, 1);
  }
  return document.querySelector('.rmt-modal-backdrop.open, .rmt-overflow-overlay, .delete-confirm-overlay') !== null;
}

export function bindModalStack(
  overlay: HTMLElement,
  onEscape: () => void,
  opts: { initialFocus?: HTMLElement | null; trapFocus?: boolean; restoreFocus?: boolean } = {},
): () => void {
  const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const trapFocus = opts.trapFocus !== false;
  const restoreFocus = opts.restoreFocus !== false;

  const existingIdx = overlayStack.indexOf(overlay);
  if (existingIdx >= 0) overlayStack.splice(existingIdx, 1);
  overlayStack.push(overlay);

  const dialog = overlay.querySelector<HTMLElement>('[role="dialog"]') ?? overlay;
  const focusTarget = opts.initialFocus ?? getFocusable(dialog)[0] ?? dialog;
  if (focusTarget === dialog && !dialog.hasAttribute('tabindex')) {
    dialog.setAttribute('tabindex', '-1');
  }
  try {
    focusTarget.focus({ preventScroll: true });
  } catch {}

  const onKeyDown = (e: KeyboardEvent) => {
    if (!overlay.isConnected || !isTopmostModal(overlay)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      onEscape();
      return;
    }
    if (trapFocus && e.key === 'Tab') {
      const items = getFocusable(dialog);
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || active === first || !dialog.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !dialog.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  document.addEventListener('keydown', onKeyDown, true);
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    document.removeEventListener('keydown', onKeyDown, true);
    const idx = overlayStack.indexOf(overlay);
    if (idx >= 0) overlayStack.splice(idx, 1);
    if (restoreFocus && prevActive && prevActive.isConnected) {
      try {
        prevActive.focus({ preventScroll: true });
      } catch {}
    }
  };
}
