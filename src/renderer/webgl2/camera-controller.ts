/**
 * CameraController (Workspace)
 * - Pan/zoom controller that produces a Workspace camera affine basis:
 *   [ a c e ]
 *   [ b d f ]
 *   [ 0 0 1 ]
 * - Uses uniform scaling and translation in CSS pixels:
 *   a = s, d = s, b = 0, c = 0, e = tx, f = ty
 *
 * Mirrors basis semantics consumed by RendererAdapter.updateViewportBasis()
 * [RendererAdapter.updateViewportBasis()](src/renderer/webgl2/renderer.js:343)
 */

interface Point { x: number; y: number }

export class CameraController {
  declare onChange?: () => void;
  declare containerEl: HTMLElement;
  declare canvasOffset: Point;
  declare scale: number;
  declare minScale: number;
  declare maxScale: number;
  declare tx: number;
  declare ty: number;
  declare maintainFocusOnResize: boolean;
  declare _lastRect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'> | null;
  declare inputEnabled: boolean;
  declare singleFingerPanEnabled: boolean;
  declare lockX: boolean;
  declare _dragging: boolean;
  declare _lastX: number;
  declare _lastY: number;
  declare _touches: Map<number, Point>;
  declare _pinching: boolean;
  declare _pinchLastDist: number;
  declare _pinchCenter: Point;
  declare _onWheel: ((event: WheelEvent) => void) | null;
  declare _onResize: ((event?: Event) => void) | null;
  declare _resizeRaf: number | null;
  declare _hasDocListeners: boolean;
  declare _onPointerDown: ((event: PointerEvent) => void) | null;
  declare _onPointerMove: ((event: PointerEvent) => void) | null;
  declare _onPointerUp: ((event: PointerEvent) => void) | null;
  declare _onPointerCancel: ((event: PointerEvent) => void) | null;

  constructor(containerEl: HTMLElement) {
    this.containerEl = containerEl;
    this.canvasOffset = { x: 0, y: 0 };

    // CSS-pixel transforms (world -> screen)
    this.scale = 1.0;
    this.minScale = 0.1;
    this.maxScale = 10.0;
    this.tx = 0;
    this.ty = 0;

    // Maintain viewport focus on container resize (keep the world point under the
    // previous viewport center at the new center after resize)
    this.maintainFocusOnResize = true;
    this._lastRect = null;

    // Input gating: when false, suppress pan/zoom gestures during GL interactions
    this.inputEnabled = true;

    // When false, disable single-finger panning while still allowing pinch-zoom
    this.singleFingerPanEnabled = true;
 
    // When true, suppress user-driven X panning (used for playhead tracking)
    this.lockX = false;

    // Drag state
    this._dragging = false;
    this._lastX = 0;
    this._lastY = 0;

    // Touch/pinch state
    this._touches = new Map();
    this._pinching = false;
    this._pinchLastDist = 0;
    this._pinchCenter = { x: 0, y: 0 };

    // Handlers
    this._onWheel = null;
    this._onPointerDown = null;
    this._onPointerMove = null;
    this._onPointerUp = null;
    this._onPointerCancel = null;
    this._onResize = null;
    this._resizeRaf = null;

    // Track whether document-level listeners are attached
    this._hasDocListeners = false;

    this._initEvents();
  }

  destroy() {
    try {
      const el = this.containerEl || document;
      if (el && this._onPointerDown) el.removeEventListener('pointerdown', this._onPointerDown, { capture: true });
      if (document && this._onPointerMove) document.removeEventListener('pointermove', this._onPointerMove!, true);
      if (document && this._onPointerUp) document.removeEventListener('pointerup', this._onPointerUp!, true);
      if (document && this._onPointerCancel) document.removeEventListener('pointercancel', this._onPointerCancel!, true);
      if (this.containerEl && this._onWheel) this.containerEl.removeEventListener('wheel', this._onWheel, false);
      if (this._resizeRaf != null) { cancelAnimationFrame(this._resizeRaf); this._resizeRaf = null; }
      if (window && this._onResize) window.removeEventListener('resize', this._onResize, true);
      if (window && this._onResize) window.removeEventListener('scroll', this._onResize, true);
    } catch {}
    this._onWheel = this._onPointerDown = this._onPointerMove = this._onPointerUp = this._onPointerCancel = this._onResize = null;
  }

  _initEvents() {
    // Track container bounds for proper CSS px positioning (coalesced to one read per frame,
    // ignoring capture-phase scrolls inside unrelated UI drawers/menus).
    const measureBounds = () => {
      this._resizeRaf = null;
      try {
        const prevRect = this._lastRect;
        const prevOffset = this.canvasOffset ? { x: this.canvasOffset.x, y: this.canvasOffset.y } : { x: 0, y: 0 };
        const r = this.containerEl.getBoundingClientRect();

        // Determine if size actually changed (ignore pure position/scroll changes)
        const sizeChanged = !!(prevRect && (Math.round(prevRect.width) !== Math.round(r.width) || Math.round(prevRect.height) !== Math.round(r.height)));

        // Compute the world point under the previous viewport center BEFORE updating offsets
        let keepWorld = null;
        if (this.maintainFocusOnResize && prevRect && sizeChanged) {
          const oldCenterX = prevOffset.x + prevRect.width * 0.5;
          const oldCenterY = prevOffset.y + prevRect.height * 0.5;
          keepWorld = this.screenToWorld(oldCenterX, oldCenterY);
        }

        // Update offsets to new rect
        this.canvasOffset = { x: r.left, y: r.top };
        this._lastRect = { left: r.left, top: r.top, width: r.width, height: r.height };

        // If we have a world point to keep centered, adjust translation so it maps to the new center
        if (keepWorld) {
          const s = this.scale || 1;
          const newCenterX = r.width * 0.5;
          const newCenterY = r.height * 0.5;
          this.tx = newCenterX - keepWorld.x * s;
          this.ty = newCenterY - keepWorld.y * s;
          if (typeof this.onChange === 'function') this.onChange();
        }
      } catch {}
    };
    this._onResize = (e?: Event) => {
      if (e && e.type === 'scroll') {
        const t = e.target;
        if (t && t !== window && t !== document && t !== document.documentElement && t !== document.body && !(t instanceof Node && this.containerEl && t.contains(this.containerEl))) {
          return;
        }
      }
      if (this._resizeRaf != null) return;
      this._resizeRaf = requestAnimationFrame(measureBounds);
    };
    try {
      window.addEventListener('resize', this._onResize, { capture: true, passive: true });
      window.addEventListener('scroll', this._onResize, { capture: true, passive: true });
    } catch {}
    measureBounds();

    // Ensure mobile touch gestures do not trigger browser scroll/zoom
    try {
      if (this.containerEl && this.containerEl.style) {
        this.containerEl.style.touchAction = 'none';
        // Safari/iOS polish
        (this.containerEl.style as CSSStyleDeclaration & { webkitTapHighlightColor?: string }).webkitTapHighlightColor = 'transparent';
        // Legacy/MS prefix (no-op in modern engines, harmless)
        (this.containerEl.style as CSSStyleDeclaration & { msTouchAction?: string }).msTouchAction = 'none';
      }
    } catch {}

    // Wheel zoom (zoom at pointer position)
    this._onWheel = (e) => {
      try {
        if (!e) return;
        // Suppress camera input when disabled (e.g., during GL note drags)
        if (!this.inputEnabled) return;
        // ctrl/⌘ + wheel is NOT handed to the browser. Reaching for a modifier to zoom is
        // a normal desktop reflex, and page-zooming the app on that reflex is jarring —
        // so over the canvas it drives the SAME camera zoom as a plain wheel. (Trackpad
        // pinch also arrives as ctrl+wheel, which this picks up for free.) The page-zoom
        // default is killed app-wide in main.js, including over the UI chrome, where
        // ctrl+wheel then does nothing at all.
        e.preventDefault();

        const rect = this.containerEl.getBoundingClientRect();
        let mx = (e.clientX - rect.left);
        const my = (e.clientY - rect.top);
        // When X is locked (playhead tracking), keep zoom center on container mid-X to avoid horizontal drift
        if (this.lockX) {
          mx = rect.width * 0.5;
        }

        const oldScale = this.scale;
        const delta = -e.deltaY;
        // Smooth zoom factor
        const zoom = Math.exp(delta * 0.0015);
        const newScale = Math.max(this.minScale, Math.min(this.maxScale, oldScale * zoom));
        const k = newScale / oldScale;

        // Zoom around mouse: adjust translation so the world point under the mouse remains fixed
        this.tx = mx - k * (mx - this.tx);
        this.ty = my - k * (my - this.ty);
        this.scale = newScale;

        if (typeof this.onChange === 'function') this.onChange();
      } catch {}
    };
    try {
      this.containerEl.addEventListener('wheel', this._onWheel, { passive: false });
    } catch {}

    // Pointer-based panning (mouse) + pinch zoom (touch)
    this._onPointerDown = (e) => {
      try {
        // Suppress camera input when disabled (e.g., during GL note drags)
        if (!this.inputEnabled) return;

        // Track touches for pinch / single-finger pan
        if (e.pointerType === 'touch') {
          this._touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
          if (this._touches.size === 2) {
            // Begin pinch; cancel any single-finger drag
            const pts = Array.from(this._touches.values());
            const rect = this.containerEl.getBoundingClientRect();
            this._pinchCenter = {
              x: ((pts[0].x + pts[1].x) * 0.5) - rect.left,
              y: ((pts[0].y + pts[1].y) * 0.5) - rect.top
            };
            if (this.lockX) {
              this._pinchCenter.x = rect.width * 0.5;
            }
            this._pinchLastDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
            this._pinching = true;
            this._dragging = false;
            e.preventDefault();
          } else if (this._touches.size === 1) {
            // One-finger pan (when not over active GL interaction)
            if (this.singleFingerPanEnabled) {
              this._dragging = true;
              this._lastX = e.clientX;
              this._lastY = e.clientY;
            } else {
              // Suppress initial pan when disabled (e.g., note drag pending). Still track last position.
              this._dragging = false;
              this._lastX = e.clientX;
              this._lastY = e.clientY;
            }
            e.preventDefault();
          }
        } else if (e.button === 0) {
          // Mouse drag to pan
          this._dragging = true;
          this._lastX = e.clientX;
          this._lastY = e.clientY;
        }
        // Capture further events at document level
        if (!this._hasDocListeners) {
          document.addEventListener('pointermove', this._onPointerMove!, true);
          document.addEventListener('pointerup', this._onPointerUp!, true);
          document.addEventListener('pointercancel', this._onPointerCancel!, true);
          this._hasDocListeners = true;
        }
      } catch {}
    };

    this._onPointerMove = (e) => {
      try {
        // Suppress camera input when disabled
        if (!this.inputEnabled) return;

        if (e.pointerType === 'touch' && this._touches.has(e.pointerId)) {
          // Update this touch
          this._touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
          if (this._pinching && this._touches.size >= 2) {
            const pts = Array.from(this._touches.values());
            const rect = this.containerEl.getBoundingClientRect();
            const center = {
              x: ((pts[0].x + pts[1].x) * 0.5) - rect.left,
              y: ((pts[0].y + pts[1].y) * 0.5) - rect.top
            };
            if (this.lockX) {
              center.x = rect.width * 0.5;
            }
            const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
            if (this._pinchLastDist > 0 && dist > 0) {
              const oldScale = this.scale;

              // Also pan by movement of pinch center to support pinch+pan
              const dxCenter = center.x - (this._pinchCenter?.x ?? center.x);
              const dyCenter = center.y - (this._pinchCenter?.y ?? center.y);
              if (!this.lockX) {
                this.tx += dxCenter;
              }
              this.ty += dyCenter;

              const rawScale = oldScale * (dist / this._pinchLastDist);
              const newScale = Math.max(this.minScale, Math.min(this.maxScale, rawScale));
              const k = newScale / oldScale;

              // Zoom around pinch center (container-local)
              this.tx = center.x - k * (center.x - this.tx);
              this.ty = center.y - k * (center.y - this.ty);
              this.scale = newScale;
              this._pinchLastDist = dist;
              this._pinchCenter = center;

              if (typeof this.onChange === 'function') this.onChange();
              e.preventDefault();
            }
          } else if (!this._pinching && this._touches.size === 1) {
            // One-finger pan (initialize drag if coming from pinch), gated by singleFingerPanEnabled
            if (this.singleFingerPanEnabled) {
              if (!this._dragging) {
                this._dragging = true;
                this._lastX = e.clientX;
                this._lastY = e.clientY;
              }
              const dx = e.clientX - this._lastX;
              const dy = e.clientY - this._lastY;
              this._lastX = e.clientX;
              this._lastY = e.clientY;
              if (!this.lockX) {
                this.tx += dx;
              }
              this.ty += dy;
              if (typeof this.onChange === 'function') this.onChange();
            } else {
              // Keep updating last coords without applying any pan
              this._lastX = e.clientX;
              this._lastY = e.clientY;
            }
            e.preventDefault();
          }
          return;
        }

        // Mouse drag panning
        if (this._dragging) {
          const dx = e.clientX - this._lastX;
          const dy = e.clientY - this._lastY;
          this._lastX = e.clientX;
          this._lastY = e.clientY;
          if (!this.lockX) {
            this.tx += dx;
          }
          this.ty += dy;
          if (typeof this.onChange === 'function') this.onChange();
        }
      } catch {}
    };

    this._onPointerUp = (e) => {
      try {
        if (e.pointerType === 'touch') {
          this._touches.delete(e.pointerId);
          if (this._touches.size >= 2) {
            // still pinching with remaining fingers; keep listeners
          } else if (this._touches.size === 1) {
            // Transition from pinch to single-finger pan seamlessly
            this._pinching = false;
            this._pinchLastDist = 0;
            const rem = Array.from(this._touches.values())[0];
            this._dragging = true;
            this._lastX = rem.x;
            this._lastY = rem.y;
          } else {
            // No touches remain
            this._pinching = false;
            this._pinchLastDist = 0;
            this._dragging = false;
          }
        } else if (e.button === 0) {
          this._dragging = false;
        }
        // Remove document listeners only when no gesture is active
        if (!this._dragging && !this._pinching && this._touches.size === 0 && this._hasDocListeners) {
          document.removeEventListener('pointermove', this._onPointerMove!, true);
          document.removeEventListener('pointerup', this._onPointerUp!, true);
          document.removeEventListener('pointercancel', this._onPointerCancel!, true);
          this._hasDocListeners = false;
        }
      } catch {}
    };

    this._onPointerCancel = (e) => {
      try {
        if (e.pointerType === 'touch') {
          this._touches.delete(e.pointerId);
        }
        this._pinching = false;
        this._pinchLastDist = 0;
        this._dragging = false;
        if (this._hasDocListeners && this._touches.size === 0) {
          document.removeEventListener('pointermove', this._onPointerMove!, true);
          document.removeEventListener('pointerup', this._onPointerUp!, true);
          document.removeEventListener('pointercancel', this._onPointerCancel!, true);
          this._hasDocListeners = false;
        }
      } catch {}
    };

    try {
      // Use capture so we pan/zoom even when overlay is above; GL overlay uses pointer-events: none anyway
      this.containerEl.addEventListener('pointerdown', this._onPointerDown, { capture: true });
    } catch {}
  }

  // Return Workspace camera raw basis (CSS px)
  getBasis() {
    return {
      a: this.scale, b: 0,
      c: 0,         d: this.scale,
      e: this.tx + (this.canvasOffset?.x || 0),
      f: this.ty + (this.canvasOffset?.y || 0)
    };
  }

  // Enable/disable camera input (pan/zoom) during GL interactions
  setInputEnabled(enabled: boolean) {
    this.inputEnabled = !!enabled;
  }

  // Enable/disable single-finger panning, while still allowing pinch-zoom
  setSingleFingerPanEnabled(enabled: boolean) {
    this.singleFingerPanEnabled = !!enabled;
  }

  // Inverse mapping (screen CSS px -> world)
  screenToWorld(sx: number, sy: number) {
    const s = this.scale || 1;
    const ex = (sx - (this.canvasOffset?.x || 0) - this.tx) / s;
    const ey = (sy - (this.canvasOffset?.y || 0) - this.ty) / s;
    return { x: ex, y: ey };
  }

  // World -> screen CSS px (container-local)
  worldToScreen(wx: number, wy: number) {
    const s = this.scale || 1;
    const sx = wx * s + this.tx;
    const sy = wy * s + this.ty;
    return { x: sx, y: sy };
  }
}