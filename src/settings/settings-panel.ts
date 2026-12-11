/**
 * Settings panel UI (ROADMAP.md Phase 2).
 *
 * A floating, draggable, NON-MODAL widget — the same species as the
 * note-variables widget: it stays open while you keep composing, is dragged by
 * its header, and shares that widget's chrome and stacking level (1200/1201,
 * above the menu bars, below the confirm overlays at 2000). It is opened from
 * the top-bar gear button (#settingsGearBtn).
 *
 * Five tabs — Appearance, Arrows, Audio, Library, Scale — each writing through to
 * `settingsStore` on every change (live preview, no OK/Apply). Per-tab and
 * global reset, both behind a confirmation.
 *
 * Because the panel now outlives the interaction that opened it, it also has to
 * stay CURRENT: it subscribes to the store and re-seeds its controls whenever a
 * value changes underneath it (the transport volume slider writes
 * `audio.masterVolume`), skipping whichever control the user is actively
 * holding.
 *
 * The panel is built once and then shown/hidden, so a position you dragged it
 * to survives close→reopen (as with the note widget, it is not persisted across
 * reloads).
 */

import { MAX_MODULE_NOTES } from '../limits.ts';
import { settingsStore } from './settings-store.ts';
import { SCALE_HARD_MIN, SCALE_HARD_MAX, scaleStep, TEMPO_HARD_MIN, TEMPO_HARD_MAX, VOICE_LIMITS } from './settings-schema.ts';
import { THEME_PRESETS, getPreset } from '../theme/presets.ts';
import { eventBus } from '../utils/event-bus.ts';
import { getInstrumentManager } from '../store/app-state.ts';
import { getPlayerBridge } from '../store/player-bridge.ts';
import { moduleSnapshot } from '../store/history.ts';
import { showConfirmation } from '../utils/confirm-dialog.ts';
import {
  makeDraggableWidget,
  TOP_HEADER_HEIGHT,
  MIN_BUFFER,
} from '../utils/draggable-widget.ts';
import { raisePanel } from '../utils/panel-stack.ts';
import { getModule } from '../store/app-state.ts';
import { moduleRepeatRatio, setModuleRepeat, repeatExprForRatio } from '../player/display-transpose.ts';
import { validateLoopRatio } from '../player/loop-transpose.ts';
import { isRational as isRationalValue, toText as exactTextOf } from '../value/exact.ts';
import { viewportWidth, viewportHeight } from '../utils/viewport.ts';
import { loadUnloadableHistory, clearUnloadableHistory } from '../store/autosave.ts';

// Themeable color tokens exposed as individual pickers (key + friendly label),
// grouped for readability.
type ColorToken = keyof (typeof THEME_PRESETS)[string]['tokens'];
const COLOR_TOKEN_GROUPS: { title: string; tokens: [ColorToken, string][] }[] = [
  { title: 'Interface', tokens: [
    ['accent', 'Accent'], ['bg', 'Background'], ['surface', 'Panel surface'],
    ['surfaceBorder', 'Panel border'], ['textPrimary', 'Text'], ['textSecondary', 'Muted text'],
    ['danger', 'Active / delete'],
  ]},
  { title: 'Workspace', tokens: [
    ['noteBorder', 'Note border'], ['playhead', 'Playhead'], ['measureBar', 'Measure bars'],
    ['selectionRing', 'Selection ring'], ['hoverRing', 'Hover ring'],
  ]},
  { title: 'Dependency highlights', tokens: [
    ['depFrequency', 'Frequency'], ['depStartTime', 'Start time'], ['depDuration', 'Duration'],
  ]},
];

type Tab = keyof typeof TAB_BUILDERS;
let root: HTMLDivElement | null = null;         // .rmt-set-panel — built once, then shown/hidden
let currentTab: Tab = 'appearance';
let bodyEl: HTMLDivElement | null = null;
let headerEl: HTMLDivElement | null = null;
let tabsEl: HTMLDivElement | null = null;
let drag: ReturnType<typeof makeDraggableWidget> | null = null;         // handle from makeDraggableWidget
let unsubscribe: (() => void) | null = null;  // settingsStore subscription, live only while open
let placed = false;      // has the panel been given its first position?

// Control re-seeders for the tab currently rendered. Rebuilt by renderTab(),
// run when the store changes underneath us.
let syncers: { controlEl: Element | null; fn: () => void }[] = [];
// Teardowns for listeners owned by the current tab's controls.
let disposers: (() => void)[] = [];

// Same 8-tooth gear as the top-bar button, so the header names its own opener.
const GEAR_SVG = `<svg class="rmt-set-gear" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
  <path d="M10.91 4.53L11.03 2.1L12.97 2.1L13.09 4.53A7.55 7.55 0 0 1 16.51 5.95L18.32 4.31L19.69 5.68L18.05 7.49A7.55 7.55 0 0 1 19.47 10.91L21.9 11.03L21.9 12.97L19.47 13.09A7.55 7.55 0 0 1 18.05 16.51L19.69 18.32L18.32 19.69L16.51 18.05A7.55 7.55 0 0 1 13.09 19.47L12.97 21.9L11.03 21.9L10.91 19.47A7.55 7.55 0 0 1 7.49 18.05L5.68 19.69L4.31 18.32L5.95 16.51A7.55 7.55 0 0 1 4.53 13.09L2.1 12.97L2.1 11.03L4.53 10.91A7.55 7.55 0 0 1 5.95 7.49L4.31 5.68L5.68 4.31L7.49 5.95A7.55 7.55 0 0 1 10.91 4.53Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="12" cy="12" r="2.9" stroke="currentColor" stroke-width="2"/>
</svg>`;

// Opens clear of the top bar (50px) and the module-library bar below it, so the
// panel doesn't cover the library the moment it appears.
const DEFAULT_TOP = 110;

// ...unless the screen is too short to afford that — a landscape phone is about
// 300px tall. Below this much room, clearing the bars matters less than the panel
// having somewhere to be.
const MIN_USEFUL_HEIGHT = 200;

// A tab's id doubles as its settings section name — "Reset this tab" resets the
// section of the same name, so the two must not drift apart.
const TABS: { id: Tab; label: string }[] = [
  { id: 'appearance', label: 'Appearance' },
  { id: 'arrows', label: 'Arrows' },
  { id: 'audio', label: 'Audio' },
  { id: 'library', label: 'Library' },
  { id: 'scale', label: 'Scale' },
];

// Fallback list used only if InstrumentManager has not registered instruments yet.
const FALLBACK_INSTRUMENTS = [
  'sine-wave', 'square-wave', 'sawtooth-wave', 'triangle-wave',
  'organ', 'vibraphone', 'fm-epiano', 'harmonium', 'harmonium-soft',
  'piano', 'violin',
  'studio-grand', 'studio-va-lead', 'studio-tz-fm',
  'studio-pipe-organ', 'studio-spectral-bp', 'studio-plucked-wg',
];

function liveInstrumentOptions(): string[] {
  try {
    const list = getInstrumentManager()?.getAvailableInstruments();
    if (Array.isArray(list) && list.length > 0) return [...list].sort();
  } catch {}
  return [...FALLBACK_INSTRUMENTS].sort();
}

// Quick-pick intervals for the Arrows tab (name, n, d).
const ARROW_PRESETS: [string, number, number][] = [
  ['Octave', 2, 1], ['Fifth', 3, 2], ['Fourth', 4, 3],
  ['Major 3rd', 5, 4], ['Whole tone', 9, 8], ['Syntonic comma', 81, 80],
];

function cents(n: number, d: number) {
  return 1200 * Math.log2(n / d);
}

// ---- small DOM helpers --------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string | null, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function row(labelText: string, controlEl: Element, hintText?: string) {
  const r = el('div', 'rmt-set-row');
  const lab = el('label', 'rmt-set-label', labelText);
  r.appendChild(lab);
  r.appendChild(controlEl);
  if (hintText) {
    const h = el('div', 'rmt-set-hint', hintText);
    r.appendChild(h);
  }
  return r;
}

// Register a re-seeder for a control. `el` is the control the user could be
// interacting with; while it has focus we leave it alone rather than yanking
// the value out from under a drag or a half-typed number.
function addSync(controlEl: Element | null, fn: () => void) {
  syncers.push({ controlEl, fn });
}

function syncControls() {
  for (const { controlEl, fn } of syncers) {
    if (controlEl && controlEl === document.activeElement) continue;
    try { fn(); } catch (e) { /* a stale control is not worth throwing over */ }
  }
}

function toggle(path: string) {
  const input = el('input');
  input.type = 'checkbox';
  input.className = 'rmt-set-toggle';
  input.checked = !!settingsStore.get(path);
  input.addEventListener('change', () => settingsStore.set(path, input.checked));
  addSync(input, () => { input.checked = !!settingsStore.get(path); });
  return input;
}

function slider(path: string, min: number, max: number, step: number, fmt?: (v: string) => string) {
  const wrap = el('div', 'rmt-set-slider-wrap');
  const input = el('input');
  input.type = 'range';
  input.min = String(min); input.max = String(max); input.step = String(step);
  input.value = String(settingsStore.get(path));
  const out = el('span', 'rmt-set-slider-val', fmt ? fmt(input.value) : String(input.value));
  input.addEventListener('input', () => {
    settingsStore.set(path, parseFloat(input.value));
    out.textContent = fmt ? fmt(input.value) : String(input.value);
  });
  wrap.appendChild(input);
  wrap.appendChild(out);
  addSync(input, () => {
    const v = settingsStore.get(path);
    input.value = String(v);
    out.textContent = fmt ? fmt(String(v)) : String(v);
  });
  return wrap;
}

function numberInput(path: string, min: number, max: number, step: number) {
  const input = el('input');
  input.type = 'number';
  input.className = 'rmt-set-number';
  input.min = String(min); input.max = String(max); input.step = String(step);
  input.value = String(settingsStore.get(path));
  input.addEventListener('change', () => settingsStore.set(path, parseFloat(input.value)));
  addSync(input, () => { input.value = String(settingsStore.get(path)); });
  return input;
}

function select(path: string, options: (string | [string, string])[]) {
  const sel = el('select', 'rmt-set-select');
  const cur = settingsStore.get(path);
  for (const opt of options) {
    const value = Array.isArray(opt) ? opt[0] : opt;
    const label = Array.isArray(opt) ? opt[1] : opt;
    const o = el('option', null, label);
    o.value = value;
    if (value === cur) o.selected = true;
    sel.appendChild(o);
  }
  sel.addEventListener('change', () => settingsStore.set(path, sel.value));
  addSync(sel, () => { sel.value = String(settingsStore.get(path)); });
  return sel;
}

// ---- tab builders -------------------------------------------------------

// Effective color for a token = preset value overlaid with the user's override.
function effectiveColor(tokenKey: ColorToken) {
  const appearance = settingsStore.get('appearance') || {};
  const preset = getPreset(appearance.themeId);
  const ov = appearance.overrides || {};
  return (ov[tokenKey] != null ? ov[tokenKey] : preset.tokens[tokenKey]) || '#000000';
}

// A color-picker row that writes to appearance.overrides.<tokenKey>.
function colorRow(tokenKey: ColorToken, label: string) {
  const wrap = el('div', 'rmt-set-color');
  const input = el('input');
  input.type = 'color';
  input.className = 'rmt-set-color-input';
  input.value = normalizeHex(effectiveColor(tokenKey));
  input.addEventListener('input', () => {
    const overrides = settingsStore.get('appearance.overrides') || {};
    overrides[tokenKey] = input.value;
    settingsStore.set('appearance.overrides', overrides);
  });
  const hex = el('span', 'rmt-set-color-hex', input.value);
  input.addEventListener('input', () => { hex.textContent = input.value; });
  wrap.append(input, hex);
  // Follows theme-preset changes and "Reset colors to theme" without a rebuild.
  addSync(input, () => {
    input.value = normalizeHex(effectiveColor(tokenKey));
    hex.textContent = input.value;
  });
  return row(label, wrap);
}

// <input type=color> only accepts #rrggbb; coerce shorthand/other forms.
function normalizeHex(c: unknown) {
  if (typeof c !== 'string') return '#000000';
  let h = c.trim();
  if (/^#([0-9a-f]{3})$/i.test(h)) {
    h = '#' + h.slice(1).split('').map((x) => x + x).join('');
  }
  return /^#([0-9a-f]{6})$/i.test(h) ? h : '#000000';
}

function buildAppearanceTab(container: HTMLElement) {
  const presetOptions = Object.values(THEME_PRESETS).map((p) => [p.id, p.name]);

  // Preset dropdown — selecting a theme applies its full color set and clears
  // any per-color overrides so the preset shows cleanly (then tweak below).
  const presetSel = el('select', 'rmt-set-select');
  const curId = settingsStore.get('appearance.themeId');
  for (const [value, labelText] of presetOptions) {
    const o = el('option', null, labelText); o.value = value;
    if (value === curId) o.selected = true;
    presetSel.appendChild(o);
  }
  presetSel.addEventListener('change', () => {
    // Capture the choice FIRST: the overrides write below fires syncControls,
    // whose syncer re-seeds this select back to the still-stored themeId — if
    // the select is unfocused, reading presetSel.value afterwards would revert.
    const themeId = presetSel.value;
    settingsStore.set('appearance.overrides', {});
    // Apply the preset's declared note geometry too, like its colors — the
    // schema always fills appearance.note, so the theme-manager fallback to
    // preset.geometry can never fire on its own.
    const geo = getPreset(themeId).geometry;
    settingsStore.set('appearance.note', {
      heightWU: geo.noteHeightWU,
      borderPxAtZoom1: geo.borderPxAtZoom1,
      roundedCornerPxAtZoom1: geo.roundedCornerPxAtZoom1,
    });
    settingsStore.set('appearance.themeId', themeId);
    // The color pickers re-seed themselves from the new preset via syncControls
    // (driven by the store subscription) — no rebuild, so the select keeps focus.
  });
  addSync(presetSel, () => { presetSel.value = settingsStore.get('appearance.themeId'); });
  container.appendChild(row('Theme', presetSel, 'Presets apply a full color set and note geometry; pick one, then customize below.'));

  container.appendChild(row('Note height', slider('appearance.note.heightWU', 8, 60, 1, (v) => `${v} wu`), 'Bar thickness in world units.'));
  container.appendChild(row('Border thickness', slider('appearance.note.borderPxAtZoom1', 0, 6, 0.5, (v) => `${v} px`)));
  container.appendChild(row('Corner radius', slider('appearance.note.roundedCornerPxAtZoom1', 0, 20, 1, (v) => `${v} px`)));
  const cutoff = el('input', 'rmt-set-number');
  cutoff.id = 'rmt-detail-cutoff';
  cutoff.type = 'number';
  cutoff.inputMode = 'numeric';
  cutoff.min = '1';
  cutoff.max = String(MAX_MODULE_NOTES);
  cutoff.step = '1';
  cutoff.required = true;
  cutoff.addEventListener('change', () => {
    if (cutoff.reportValidity()) settingsStore.set('appearance.detailCutoff', cutoff.valueAsNumber);
  });
  const never = toggle('appearance.neverReduceDetail');
  never.id = 'rmt-never-reduce-detail';
  const controls = el('div', 'rmt-set-range');
  const neverLabel = el('label', '', 'Never');
  neverLabel.htmlFor = never.id;
  controls.append(cutoff, never, neverLabel);
  const detailRow = row('Reduce detail above', controls,
    'Visible notes. Above this count, only the selected or hovered note keeps its controls and labels.');
  detailRow.firstElementChild!.setAttribute('for', cutoff.id);
  detailRow.lastElementChild!.id = 'rmt-detail-cutoff-hint';
  cutoff.setAttribute('aria-describedby', detailRow.lastElementChild!.id);
  const warning = el('div', 'rmt-detail-warning',
    'Choosing Never can slow down panning, zooming and playback when many notes are visible.');
  warning.id = 'rmt-never-detail-warning';
  never.setAttribute('aria-describedby', detailRow.lastElementChild!.id + ' ' + warning.id);
  detailRow.appendChild(warning);
  const syncCutoff = () => {
    cutoff.disabled = settingsStore.get('appearance.neverReduceDetail');
    if (document.activeElement !== cutoff) cutoff.value = String(settingsStore.get('appearance.detailCutoff'));
  };
  syncCutoff();
  addSync(null, syncCutoff);
  container.appendChild(detailRow);
  container.appendChild(row('Envelope inside notes', select('appearance.envelopes', [
    ['own', 'Notes that set attack or release'],
    ['all', 'Every note'],
    ['none', 'None'],
  ]), 'The envelope each note sounds with, drawn inside it on a loudness (dB) scale: its own attack and release, else its instrument\'s.'));
  container.appendChild(row('Tails after the note\'s end', toggle('appearance.showTails'), 'Draws the release that rings after each note\'s end, as a key lifted or a bow leaving the string. Display only: picking, dragging and snapping use the note itself.'));

  // Per-token color pickers (write sparse overrides over the active preset).
  for (const group of COLOR_TOKEN_GROUPS) {
    container.appendChild(el('div', 'rmt-set-subhead', group.title));
    for (const [key, label] of group.tokens) {
      container.appendChild(colorRow(key, label));
    }
  }

  const clearBtn = el('button', 'rmt-set-btn', 'Reset colors to theme');
  const overrideCount = () => Object.keys(settingsStore.get('appearance.overrides') || {}).length;
  clearBtn.addEventListener('click', () => {
    const n = overrideCount();
    if (!n) return;   // already showing the theme's colors — nothing to undo
    showConfirmation({
      messageHtml: `This will discard your <span style='color: var(--rmt-danger, #ff0000);'>${n} custom color${n === 1 ? '' : 's'}</span> `
        + `and restore the <span style='color: var(--rmt-accent, #ffa800);'>${getPreset(settingsStore.get('appearance.themeId')).name}</span> theme's colors. `
        + `This action is <span style='color: var(--rmt-danger, #ff0000);'>irreversible</span>, are you sure you wish to proceed?`,
      confirmLabel: 'Yes, Reset Colors',
      onConfirm: () => settingsStore.set('appearance.overrides', {}),
    });
  });
  // Nothing to reset => the button says so, rather than silently doing nothing.
  const syncClearBtn = () => { clearBtn.disabled = overrideCount() === 0; };
  syncClearBtn();
  addSync(null, syncClearBtn);
  const clearRow = el('div', 'rmt-set-row');
  clearRow.appendChild(clearBtn);
  container.appendChild(clearRow);
}

function buildArrowsTab(container: HTMLElement) {
  container.appendChild(row('Show note arrows', toggle('arrows.enabled'), 'Turn the ▲/▼ interval arrows on notes off entirely.'));

  const modeSel = select('arrows.mode', [['reciprocal', 'Reciprocal (up ×r, down ÷r)'], ['independent', 'Independent up/down']]);
  container.appendChild(row('Arrow mode', modeSel));

  // Ratio editor for "up"
  const up = settingsStore.get('arrows.up');
  const ratioWrap = el('div', 'rmt-set-ratio');
  const nIn = el('input'); nIn.type = 'number'; nIn.min = String(1); nIn.className = 'rmt-set-number'; nIn.value = String(up.n);
  const slash = el('span', 'rmt-set-ratio-slash', '/');
  const dIn = el('input'); dIn.type = 'number'; dIn.min = String(1); dIn.className = 'rmt-set-number'; dIn.value = String(up.d);
  const centsOut = el('span', 'rmt-set-cents', `${cents(up.n, up.d).toFixed(1)}¢`);
  const commit = () => {
    const n = parseInt(nIn.value, 10), d = parseInt(dIn.value, 10);
    settingsStore.set('arrows.up', { n, d, label: null });
    const v = settingsStore.get('arrows.up');
    nIn.value = String(v.n); dIn.value = String(v.d);
    centsOut.textContent = `${cents(v.n, v.d).toFixed(1)}¢`;
  };
  nIn.addEventListener('change', commit);
  dIn.addEventListener('change', commit);
  addSync(null, () => {
    const v = settingsStore.get('arrows.up');
    if (nIn !== document.activeElement) nIn.value = String(v.n);
    if (dIn !== document.activeElement) dIn.value = String(v.d);
    centsOut.textContent = `${cents(v.n, v.d).toFixed(1)}¢`;
  });
  ratioWrap.append(nIn, slash, dIn, centsOut);
  container.appendChild(row('Up interval (ratio)', ratioWrap, 'Down applies the reciprocal in reciprocal mode.'));

  // Ratio editor for "down" — mirrors the up editor, shown only in independent
  // mode (in reciprocal mode `down` auto-derives and the row would just lie).
  const down = settingsStore.get('arrows.down');
  const downWrap = el('div', 'rmt-set-ratio');
  const dnIn = el('input'); dnIn.type = 'number'; dnIn.min = String(1); dnIn.className = 'rmt-set-number'; dnIn.value = String(down.n);
  const downSlash = el('span', 'rmt-set-ratio-slash', '/');
  const ddIn = el('input'); ddIn.type = 'number'; ddIn.min = String(1); ddIn.className = 'rmt-set-number'; ddIn.value = String(down.d);
  const downCentsOut = el('span', 'rmt-set-cents', `${cents(down.n, down.d).toFixed(1)}¢`);
  const commitDown = () => {
    const n = parseInt(dnIn.value, 10), d = parseInt(ddIn.value, 10);
    settingsStore.set('arrows.down', { n, d, label: null });
    const v = settingsStore.get('arrows.down');
    dnIn.value = String(v.n); ddIn.value = String(v.d);
    downCentsOut.textContent = `${cents(v.n, v.d).toFixed(1)}¢`;
  };
  dnIn.addEventListener('change', commitDown);
  ddIn.addEventListener('change', commitDown);
  addSync(null, () => {
    const v = settingsStore.get('arrows.down');
    if (dnIn !== document.activeElement) dnIn.value = String(v.n);
    if (ddIn !== document.activeElement) ddIn.value = String(v.d);
    downCentsOut.textContent = `${cents(v.n, v.d).toFixed(1)}¢`;
  });
  downWrap.append(dnIn, downSlash, ddIn, downCentsOut);
  const downRow = row('Down interval (ratio)', downWrap, 'Only used in independent mode.');
  container.appendChild(downRow);
  // Show/hide with the mode, live — the tab is not rebuilt on a mode change.
  const syncDownRow = () => {
    downRow.style.display = settingsStore.get('arrows.mode') === 'independent' ? '' : 'none';
  };
  syncDownRow();
  addSync(null, syncDownRow);

  // Quick-pick chips
  const chips = el('div', 'rmt-set-chips');
  for (const [name, n, d] of ARROW_PRESETS) {
    const chip = el('button', 'rmt-set-chip', `${name} ${n}/${d}`);
    chip.type = 'button';
    chip.addEventListener('click', () => {
      settingsStore.set('arrows.up', { n, d, label: null });
      nIn.value = String(n); dIn.value = String(d);
      centsOut.textContent = `${cents(n, d).toFixed(1)}¢`;
    });
    chips.appendChild(chip);
  }
  container.appendChild(row('Quick pick', chips));

  // Dim the ratio controls when arrows are disabled (still editable — takes
  // effect when re-enabled). Re-seeded, so it now tracks the toggle live.
  const applyDim = () => {
    container.classList.toggle('rmt-set-tab-dim', !settingsStore.get('arrows.enabled'));
  };
  applyDim();
  addSync(null, applyDim);
}

function buildAudioTab(container: HTMLElement) {
  const openMixerBtn = el('button', 'rmt-btn-sec', 'Open Studio Mixer… (M)');
  openMixerBtn.type = 'button';
  openMixerBtn.addEventListener('click', () => eventBus.emit('mixer:toggle', { open: true }));
  container.appendChild(row('Studio mixer & DSP', openMixerBtn));
  const pct = (v: number | string) => `${Math.round(Number(v) * 100)}%`;
  const volWrap = slider('audio.masterVolume', 0, 1, 0.01, pct);
  container.appendChild(row('Master volume', volWrap));
  // The transport slider in the top bar only WRITES the setting when the drag
  // ends, so the store can't drive this one mid-drag. Follow its live echo, so
  // the two knobs move together in both directions.
  const volInput = volWrap.querySelector('input')!;
  const volOut = volWrap.querySelector('.rmt-set-slider-val')!;
  disposers.push(eventBus.on('audio:masterVolumeInput', ({ value }: { value: number }) => {
    if (volInput === document.activeElement) return;   // don't fight the user
    volInput.value = String(value);
    volOut.textContent = pct(value);
  }));

  {
    const initialCur = String(settingsStore.get('audio.defaultInstrument') ?? 'sine-wave');
    const initialOpts = liveInstrumentOptions();
    if (initialCur && !initialOpts.includes(initialCur)) initialOpts.unshift(initialCur);
    const instSel = select('audio.defaultInstrument', initialOpts);
    const repopulate = () => {
      const cur = String(settingsStore.get('audio.defaultInstrument') ?? 'sine-wave');
      const opts = liveInstrumentOptions();
      if (cur && !opts.includes(cur)) opts.unshift(cur);
      instSel.innerHTML = '';
      for (const name of opts) {
        const o = el('option', null, name);
        o.value = name;
        if (name === cur) o.selected = true;
        instSel.appendChild(o);
      }
      instSel.value = cur;
    };
    disposers.push(eventBus.on('instruments:changed', repopulate));
    container.appendChild(row('Default instrument', instSel));
  }

  {
    // Stored as a number, so not the generic select() (which stores the option's string).
    const sel = el('select', 'rmt-set-select');
    for (const n of VOICE_LIMITS) { const o = el('option', null, String(n)); o.value = String(n); sel.appendChild(o); }
    sel.value = String(settingsStore.get('audio.maxVoices'));
    sel.addEventListener('change', () => settingsStore.set('audio.maxVoices', Number(sel.value)));
    addSync(sel, () => { sel.value = String(settingsStore.get('audio.maxVoices')); });
    container.appendChild(row('Most voices at once', sel, 'Above it, the quietest note already ringing after its end fades out first; a note is never cut before its end. Each voice costs processor time: one core plays about 2,000 sine, organ or harmonium voices, 1,700 piano or violin, 600–700 square, sawtooth or fm-epiano (measured on one computer).'));
  }

  {
    // Loop (long-press Play): each repeat transposed by a ratio, like the arrow ratio editor.
    container.appendChild(el('div', 'rmt-set-subhead', 'Loop (long-press Play)'));
    // Not a setting: the current module's own repeat (its BaseNote's `repeat`),
    // saved with it; Clean Slate and a new composition start at 1/1.
    const wrap = el('div', 'rmt-set-ratio');
    const nIn = el('input'); nIn.type = 'number'; nIn.min = String(1); nIn.className = 'rmt-set-number';
    const dIn = el('input'); dIn.type = 'number'; dIn.min = String(1); dIn.className = 'rmt-set-number';
    const centsOut = el('span', 'rmt-set-cents', '');
    const show = () => {
      const m = getModule();
      let r = null;
      try { r = m ? moduleRepeatRatio(m) : null; } catch {}
      if (!r) { nIn.value = String(1); dIn.value = String(1); centsOut.textContent = '0.0¢'; nIn.disabled = dIn.disabled = false; return; }
      if (isRationalValue(r)) {
        if (nIn !== document.activeElement) nIn.value = String(r.n);
        if (dIn !== document.activeElement) dIn.value = String(r.d);
        centsOut.textContent = `${(1200 * Math.log2(Number(r.n) / Number(r.d))).toFixed(1)}¢`;
        nIn.disabled = dIn.disabled = false;
      } else {
        // An irrational repeat (a tempered step) is written in the BaseNote's REPEAT row
        nIn.value = ''; dIn.value = '';
        nIn.disabled = dIn.disabled = true;
        centsOut.textContent = `${exactTextOf(r)} (BaseNote)`;
      }
    };
    const commit = () => {
      const bridge = getPlayerBridge();
      if (bridge?.getSandboxState?.()) {
        bridge.notify('Sandbox preview is read-only — copy to your workspace to edit.', 'info', 2600);
        show();
        return;
      }
      const m = getModule();
      if (!m) return;
      const v = validateLoopRatio({ n: parseInt(nIn.value, 10), d: parseInt(dIn.value, 10) }, { n: 1, d: 1 });
      setModuleRepeat(m, repeatExprForRatio(v.n, v.d));
      try {
        const snap = moduleSnapshot(m, true);
        eventBus.emit('history:seedIfEmpty', { label: 'Initial', ...snap });
        eventBus.emit('history:capture', { label: v.n === v.d ? 'Repeat as written' : `Repeat ${v.n}/${v.d}`, ...snap });
      } catch {}
      show();
    };
    nIn.addEventListener('change', commit);
    dIn.addEventListener('change', commit);
    show();
    disposers.push(eventBus.on('module:repeatChanged', show));
    disposers.push(eventBus.on('history:restored', show));
    wrap.append(nIn, el('span', 'rmt-set-ratio-slash', '/'), dIn, centsOut);
    container.appendChild(row('Transpose each repeat by', wrap, 'This module\'s own value (its BaseNote\'s repeat), saved with it: each time the loop comes round it sounds this ratio higher than the time before. 9/8 plays Bach\'s Canon per tonos as written; 1/1 repeats it unchanged. Clean Slate and a new composition start at 1/1. Takes effect at the next Play.'));
    container.appendChild(row('Keep within an octave', toggle('audio.loop.fold'), 'Six pure whole tones are an octave and a comma, so a rise never comes home: on, the repeats drop an octave each time they pass one, and the loop can go on for ever; off, they keep climbing.'));
  }

  container.appendChild(el('div', 'rmt-set-subhead', 'Pure / Tempered'));
  container.appendChild(row('Play tempered (12-TET)', toggle('audio.tempered.enabled'), 'Plays each note on the nearest key of a keyboard tuned from the BaseNote, to compare with the pure intervals. The module is not changed.'));

  const rvHeader = el('div', 'rmt-set-subhead', 'Room / Reverb');
  container.appendChild(rvHeader);
  container.appendChild(row('Enable reverb', toggle('audio.reverb.enabled'), 'Adds spatial ambience to the output.'));
  container.appendChild(row('Room size', slider('audio.reverb.roomSize', 0, 1, 0.01)));
  container.appendChild(row('Decay', slider('audio.reverb.decaySec', 0.1, 12, 0.1, (v) => `${(+v).toFixed(1)} s`)));
  container.appendChild(row('Damping', slider('audio.reverb.damping', 0, 1, 0.01)));
  container.appendChild(row('Pre-delay', slider('audio.reverb.preDelayMs', 0, 200, 1, (v) => `${v} ms`)));
  container.appendChild(row('Reverb amount', slider('audio.reverb.wet', 0, 1, 0.01, (v) => `${Math.round(Number(v) * 100)}%`), 'How much reverb is mixed in on top of the dry signal (0% = dry, 100% = fully wet).'));

  const stHeader = el('div', 'rmt-set-subhead', 'Stereo width');
  container.appendChild(stHeader);
  container.appendChild(row('Spread notes by pitch', toggle('audio.stereo.enabled'), 'Places low notes toward the left speaker and high notes toward the right, as if seated at the instrument. Off = centered (mono-position).'));
  container.appendChild(row('Amount', slider('audio.stereo.width', 0, 1, 0.01, (v) => `${Math.round(Number(v) * 100)}%`)));

  container.appendChild(el('div', 'rmt-set-subhead', 'Live tempo'));
  container.appendChild(row('Tempo range', tempoRangeControl(), 'The span of the live-tempo slider in the module bar, in BPM. It always reaches the tempo the piece is written at.'));

  const lmHeader = el('div', 'rmt-set-subhead', 'Master');
  container.appendChild(lmHeader);
  container.appendChild(row('Limiter', toggle('audio.limiter.enabled'), 'Gentle output limiting to avoid clipping.'));

  const note = el('div', 'rmt-set-note', 'Tempered playback, reverb, stereo and the limiter apply live during playback.');
  container.appendChild(note);
}

function buildLibraryTab(container: HTMLElement) {
  container.appendChild(row('Icon size', slider('library.iconSizePx', 32, 96, 4, (v) => `${v} px`)));
  container.appendChild(row('Show cents', toggle('library.showCents'), 'Display cents alongside ratios in the module library.'));

  container.appendChild(el('div', 'rmt-set-subhead', 'Backward placement'));
  container.appendChild(row(
    'When phrase extends before piece start',
    select('library.backwardOverflow', [
      ['ask', 'Ask every time'],
      ['shift', 'Shift piece forward'],
      ['compress', 'Compress phrase to fit'],
    ]),
    'Choose how backward drops ("Before" / "Land on") handle overflow before base.t.',
  ));
  container.appendChild(row(
    'Omit final root on Land On',
    toggle('library.omitLandOnFinalRoot'),
    'Skip duplicating the final chord root when landing directly on an existing target note.',
  ));
  container.appendChild(row(
    'Align backward shift to barline',
    toggle('library.alignBackwardShiftToMeasure'),
    'Round forward piece shifts up to keep existing measure boundaries aligned.',
  ));
}

// ---- Scale tab ----------------------------------------------------------
// The other half of the bottom-left Scale Controls widget: both write the same
// `scale.*` settings, so whichever you touch, the other follows.

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// Scale factors are read as numbers, not rounded percentages — show enough
// decimals for a 0.001 limit without printing 1.0000000000000002 for 1.
const fmtScale = (v: number | string) => (Number.isFinite(+v) ? String(Math.round(+v * 1000) / 1000) : '');

// The [min, max] the given axis's slider spans.
function scaleBounds(axis: 'x' | 'y') {
  const lim = settingsStore.get('scale.limits') || {};
  return axis === 'x' ? [lim.xMin, lim.xMax] : [lim.yMin, lim.yMax];
}

// A slider paired with an editable number. The slider's detents get coarse once
// the limits span decades, so the number field is how you land on an exact value
// (it clamps into the limits — widen those first to go further).
function scaleControl(axis: 'x' | 'y') {
  const path = `scale.${axis}` as const;
  const wrap = el('div', 'rmt-set-slider-wrap');
  const range = el('input');
  range.type = 'range';
  const num = el('input');
  num.type = 'number';
  num.className = 'rmt-set-number';
  num.step = 'any';

  // Re-seeds the bounds too, so editing the limits below retunes these live.
  const seed = () => {
    const [lo, hi] = scaleBounds(axis);
    const step = scaleStep(lo, hi);
    range.min = String(lo); range.max = String(hi); range.step = String(step);
    num.min = String(lo); num.max = String(hi);
    num.dataset.step = String(step);   // the arrows step like the slider (number-stepper.js)
    const v = settingsStore.get(path);
    if (range !== document.activeElement) range.value = String(v);
    if (num !== document.activeElement) num.value = fmtScale(v);
  };

  range.addEventListener('input', () => {
    settingsStore.set(path, parseFloat(range.value));
    num.value = fmtScale(settingsStore.get(path));
  });
  num.addEventListener('change', () => {
    const v = parseFloat(num.value);
    if (Number.isFinite(v)) settingsStore.set(path, v);
    seed();                       // show the clamped value back
  });

  seed();
  wrap.append(range, num);
  addSync(null, seed);            // seed() guards each field's focus itself
  return wrap;
}

// The min/max pair for one axis, written as ONE store update: two separate sets
// would leave the tree momentarily inverted, and the schema resets an inverted
// range to defaults.
// The live-tempo slider's span, as ONE store update (an inverted pair would be
// reset to the defaults by the schema). Whole BPM; the edited field wins.
function tempoRangeControl() {
  const wrap = el('div', 'rmt-set-range');
  const mk = () => {
    const i = el('input');
    i.type = 'number';
    i.className = 'rmt-set-number';
    i.step = String(1);
    i.min = String(TEMPO_HARD_MIN);
    i.max = String(TEMPO_HARD_MAX);
    return i;
  };
  const loIn = mk();
  const hiIn = mk();
  const seed = () => {
    const r = settingsStore.get('audio.tempoRange') || {};
    if (loIn !== document.activeElement) loIn.value = String(r.min);
    if (hiIn !== document.activeElement) hiIn.value = String(r.max);
  };
  const commit = (edited: 'lo' | 'hi') => {
    let lo = clamp(Math.round(parseFloat(loIn.value)), TEMPO_HARD_MIN, TEMPO_HARD_MAX);
    let hi = clamp(Math.round(parseFloat(hiIn.value)), TEMPO_HARD_MIN, TEMPO_HARD_MAX);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) { seed(); return; }
    if (hi <= lo) {
      if (edited === 'lo') hi = Math.min(TEMPO_HARD_MAX, lo + 1);
      else lo = Math.max(TEMPO_HARD_MIN, hi - 1);
    }
    if (hi <= lo) { seed(); return; }
    settingsStore.set('audio.tempoRange', { min: lo, max: hi });
    seed();
  };
  loIn.addEventListener('change', () => commit('lo'));
  hiIn.addEventListener('change', () => commit('hi'));
  seed();
  wrap.append(loIn, el('span', 'rmt-set-ratio-slash', '–'), hiIn);
  addSync(null, seed);
  return wrap;
}

function limitControl(axis: 'x' | 'y') {
  const wrap = el('div', 'rmt-set-range');
  const mk = () => {
    const i = el('input');
    i.type = 'number';
    i.className = 'rmt-set-number';
    i.step = 'any';
    i.min = String(SCALE_HARD_MIN);
    i.max = String(SCALE_HARD_MAX);
    return i;
  };
  const loIn = mk();
  const hiIn = mk();

  const seed = () => {
    const [lo, hi] = scaleBounds(axis);
    if (loIn !== document.activeElement) loIn.value = fmtScale(lo);
    if (hiIn !== document.activeElement) hiIn.value = fmtScale(hi);
  };

  // Whichever field you just edited wins; the other gives way by a decade rather
  // than the edit being rejected.
  const commit = (edited: 'lo' | 'hi') => {
    let lo = clamp(parseFloat(loIn.value), SCALE_HARD_MIN, SCALE_HARD_MAX);
    let hi = clamp(parseFloat(hiIn.value), SCALE_HARD_MIN, SCALE_HARD_MAX);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) { seed(); return; }
    if (hi <= lo) {
      if (edited === 'lo') hi = Math.min(SCALE_HARD_MAX, lo * 10);
      else lo = Math.max(SCALE_HARD_MIN, hi / 10);
    }
    if (hi <= lo) { seed(); return; }   // pinned flat against a hard rail
    const next = settingsStore.get('scale.limits') || {};
    next[`${axis}Min`] = lo;
    next[`${axis}Max`] = hi;
    settingsStore.set('scale.limits', next);
    seed();
  };
  loIn.addEventListener('change', () => commit('lo'));
  hiIn.addEventListener('change', () => commit('hi'));

  seed();
  wrap.append(loIn, el('span', 'rmt-set-ratio-slash', '–'), hiIn);
  addSync(null, seed);
  return wrap;
}

function buildScaleTab(container: HTMLElement) {
  container.appendChild(row('Horizontal (time)', scaleControl('x'), 'How far apart notes sit along the time axis.'));
  container.appendChild(row('Vertical (pitch)', scaleControl('y'), 'How far apart octaves sit along the frequency axis.'));

  container.appendChild(el('div', 'rmt-set-subhead', 'Slider limits'));
  container.appendChild(row('Horizontal range', limitControl('x')));
  container.appendChild(row('Vertical range', limitControl('y')));

  container.appendChild(el('div', 'rmt-set-note',
    `The limits are the rails of both the sliders above and the bottom-left Scale Controls widget `
    + `(anywhere from ${SCALE_HARD_MIN} to ${SCALE_HARD_MAX}). Widen them to compose at a density orders of `
    + `magnitude from the default, or narrow them around a far-off value to keep the sliders fine-grained. `
    + `A scale always clamps into its range.`));
}

const TAB_BUILDERS = {
  appearance: buildAppearanceTab,
  arrows: buildArrowsTab,
  audio: buildAudioTab,
  library: buildLibraryTab,
  scale: buildScaleTab,
};

// ---- panel lifecycle ----------------------------------------------------

function renderTab() {
  if (!bodyEl) return;
  releaseTab();
  bodyEl.innerHTML = '';
  const container = el('div', 'rmt-set-tabpanel');
  (TAB_BUILDERS[currentTab] || (() => {}))(container);
  // The resets live at the END OF THE SCROLL FLOW, not in a pinned footer:
  // they are rare, destructive actions and shouldn't cost two rows of the
  // panel's height on every tab.
  container.appendChild(buildResetActions());
  bodyEl.appendChild(container);
  updatePanelHeight();
}

function buildResetActions() {
  const wrap = document.createDocumentFragment();
  const recoveryHost = el('div');
  void loadUnloadableHistory().then((entries) => {
    if (!entries.length || !recoveryHost.isConnected) return;
    recoveryHost.appendChild(el('div', 'rmt-set-subhead', `Recovered set-aside sessions (${entries.length})`));
    const chips = el('div', 'rmt-set-chips');
    entries.forEach((entry, idx) => {
      const stamp = entry.savedAt ? `${entry.savedAt.replace('T', ' ').slice(0, 16)} UTC` : `#${idx + 1}`;
      const dl = el('button', 'rmt-set-chip', `Download #${idx + 1} (${stamp})`);
      dl.type = 'button';
      dl.addEventListener('click', () => {
        const blob = new Blob([entry.text], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `rmt-recovered-session-${idx + 1}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
      chips.appendChild(dl);
    });
    const clearBtn = el('button', 'rmt-set-chip', 'Clear recovered copies');
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => {
      const label = entries.length === 1
        ? 'the recovered session copy'
        : `all <span style='color: var(--rmt-danger, #ff0000);'>${entries.length} recovered session copies</span>`;
      showConfirmation({
        messageHtml: `This will permanently remove ${label} from browser storage. Download any copy you wish to keep first. Are you sure you wish to proceed?`,
        confirmLabel: 'Yes, Clear Copies',
        onConfirm: () => {
          void clearUnloadableHistory().then(() => {
            recoveryHost.innerHTML = '';
            updatePanelHeight();
          });
        },
      });
    });
    chips.appendChild(clearBtn);
    recoveryHost.appendChild(chips);
    updatePanelHeight();
  });
  const safeTip = el(
    'div',
    'rmt-set-note',
    'Safe Mode recovery: open ?safe=1 in the URL bar to start the default piece without restoring your last autosaved session (your local library is preserved).',
  );
  const actions = el('div', 'rmt-set-actions');
  const resetTab = el('button', 'rmt-set-btn', 'Reset this tab');
  resetTab.addEventListener('click', confirmResetTab);
  const resetAll = el('button', 'rmt-set-btn rmt-set-btn-danger', 'Reset all');
  resetAll.addEventListener('click', confirmResetAll);
  actions.append(resetTab, resetAll);
  wrap.append(recoveryHost, safeTip, actions);
  return wrap;
}

// Drop everything the outgoing tab owned.
function releaseTab() {
  for (const off of disposers) { try { off(); } catch (e) { /* noop */ } }
  disposers = [];
  syncers = [];
}

function selectTab(id: Tab) {
  currentTab = id;
  if (!root) return;
  root.querySelectorAll<HTMLElement>('.rmt-set-tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.tab === id);
  });
  renderTab();
}

// Cap the panel at the bottom of the viewport, and let its CONTENT pick the height
// under that cap — so a panel dragged low shrinks (its body scrolls) instead of
// running off the screen, and a short tab is short.
//
// This used to measure the content — `chrome + bodyEl.scrollHeight` — and write a
// `height`. That measurement can only ever GROW: `scrollHeight` never reports less
// than the box the element already has, so once Appearance (long) had stretched the
// panel to the bottom of the screen, Library (short) measured the tall box we had
// just given it ourselves and dutifully re-applied the same tall height. The panel
// was stuck at its high-water mark, and only "popped" back to size when a drag
// happened to write a smaller height first. That is the whole bug.
//
// So do not measure the content at all. A max-height CAP over a flex column that
// shrink-wraps its content makes the browser do it — on every tab swap, for free,
// and with no way to read back a number we wrote. The group widget's fitHeight()
// has always done it this way.
function updatePanelHeight() {
  if (!root || !isSettingsPanelOpen()) return;
  const available = viewportHeight() - root.getBoundingClientRect().top - MIN_BUFFER;
  // Floor is the HEADER alone, not header+tabs: the drag clamp only guarantees
  // the handle stays on screen, so anything taller would hang off the bottom
  // when the panel is parked at the very bottom. (Same floor as the note widget.)
  const floor = headerEl!.offsetHeight;
  root.style.maxHeight = Math.max(floor, available) + 'px';
}

// First open only: park it top-right, under the bars and clear of the note
// widget (which lives bottom-left). Afterwards the user's dragged position wins.
function placeDefault() {
  if (!root) return;
  const width = root.offsetWidth;
  const left = Math.max(MIN_BUFFER, viewportWidth() - width - MIN_BUFFER);
  // DEFAULT_TOP clears both bars, but on a landscape phone the whole screen is barely
  // taller than that — park it higher rather than open a panel with no room to be in.
  const roomy = viewportHeight() - MIN_USEFUL_HEIGHT - MIN_BUFFER;
  const top = Math.max(TOP_HEADER_HEIGHT + MIN_BUFFER, Math.min(DEFAULT_TOP, roomy));
  root.style.left = left + 'px';
  root.style.top = top + 'px';
}

function ensureStyles() {
  if (document.getElementById('rmt-settings-styles')) return;
  const style = el('style');
  style.id = 'rmt-settings-styles';
  style.textContent = SETTINGS_CSS;
  document.head.appendChild(style);
}

const TAB_LABELS = Object.fromEntries(TABS.map((t) => [t.id, t.label]));

function confirmResetTab() {
  const label = TAB_LABELS[currentTab] || currentTab;
  showConfirmation({
    messageHtml: `This will reset every <span style='color: var(--rmt-accent, #ffa800);'>${label}</span> setting to its default. `
      + `This action is <span style='color: var(--rmt-danger, #ff0000);'>irreversible</span>, are you sure you wish to proceed?`,
    confirmLabel: 'Yes, Reset Tab',
    onConfirm: () => {
      settingsStore.resetSection(currentTab);
      renderTab();
    },
  });
}

function confirmResetAll() {
  showConfirmation({
    messageHtml: "This will reset <span style='color: var(--rmt-danger, #ff0000);'>ALL settings</span> — appearance, arrows, audio, library and scale — "
      + "to their defaults. This action is <span style='color: var(--rmt-danger, #ff0000);'>irreversible</span>, are you sure you wish to proceed?",
    confirmLabel: 'Yes, Reset All',
    onConfirm: () => {
      settingsStore.resetAll();
      renderTab();
    },
  });
}

function buildPanel() {
  ensureStyles();

  root = el('div', 'rmt-set-panel');
  // A non-modal dialog: labelled, but it does NOT make the rest of the app
  // inert, so no aria-modal.
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Settings');

  headerEl = el('div', 'rmt-set-header');
  const titleWrap = el('div', 'rmt-set-titlewrap');
  titleWrap.innerHTML = GEAR_SVG;                       // names the panel with its own opener
  titleWrap.appendChild(el('span', 'rmt-set-title', 'Settings'));
  const close = el('button', 'rmt-set-close', '×');
  close.setAttribute('aria-label', 'Close settings');
  close.addEventListener('click', closeSettingsPanel);
  headerEl.append(titleWrap, close);

  tabsEl = el('div', 'rmt-set-tabs');
  for (const t of TABS) {
    const tab = el('button', 'rmt-set-tab', t.label);
    tab.dataset.tab = t.id;
    if (t.id === currentTab) tab.classList.add('active');
    tab.addEventListener('click', () => selectTab(t.id));
    tabsEl.appendChild(tab);
  }

  bodyEl = el('div', 'rmt-set-body');

  root.append(headerEl, tabsEl, bodyEl);
  root.addEventListener('keydown', onKeydown);
  document.body.appendChild(root);

  drag = makeDraggableWidget({
    el: root,
    handle: headerEl,
    onMove: updatePanelHeight,
    isVisible: isSettingsPanelOpen,
    ignoreDragStart: (e) => e.target instanceof Element && e.target.classList.contains('rmt-set-close'),
  });
}

// Scoped to the panel, so it can only fire when focus is already inside it —
// unlike the old document-level listener, which closed the panel on any Escape.
// Inside a field, Escape belongs to the field: it bails out of the edit.
function onKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return;
  const t = e.target;
  const isField = (t instanceof HTMLInputElement || t instanceof HTMLSelectElement) &&
    t.type !== 'checkbox' && t.type !== 'range';
  e.stopPropagation();
  if (isField) { t.blur(); return; }
  closeSettingsPanel();
}

export function openSettingsPanel(tabId?: Tab) {
  if (!root) buildPanel();
  if (!root) return;
  if (tabId) currentTab = tabId;

  root.classList.add('rmt-set-open');
  if (!placed) { placeDefault(); placed = true; }
  raisePanel(root);

  // Stay current while open: the transport volume slider (and any future
  // outside writer) changes settings under us.
  if (!unsubscribe) {
    unsubscribe = settingsStore.subscribe(() => {
      if (!isSettingsPanelOpen()) return;
      syncControls();
    });
  }

  selectTab(currentTab);
  // The viewport may have changed while we were closed.
  if (drag) drag.clampIntoView();
  emitPanelState();
}

export function closeSettingsPanel() {
  if (!root) return;
  root.classList.remove('rmt-set-open');
  if (unsubscribe) { unsubscribe(); unsubscribe = null; }
  releaseTab();   // a hidden panel listens to nothing; reopening re-renders
  emitPanelState();
}

export function toggleSettingsPanel(tabId?: Tab) {
  if (isSettingsPanelOpen()) closeSettingsPanel();
  else openSettingsPanel(tabId);
}

export function isSettingsPanelOpen() {
  return !!root && root.classList.contains('rmt-set-open');
}

// Lets the top-bar gear track the panel's real state, including when the panel
// is closed from its own × or by Escape.
function emitPanelState() {
  try {
    eventBus.emit('settings:panelToggled', { open: isSettingsPanelOpen() });
  } catch (e) { /* noop */ }
}

// Theme-aware CSS: uses --rmt-* custom properties (defined by the theme
// system in Phase 3) with the current orange/dark values as fallbacks, so it
// looks right today and follows themes automatically later.
const SETTINGS_CSS = `
/* A floating widget, not a modal: same chrome, stacking level and drag feel as
   .note-widget (public/styles.css). Position is owned by the drag helper, which
   writes inline left/top. */
.rmt-set-panel{position:fixed;display:none;flex-direction:column;box-sizing:border-box;
  width:min(420px,calc(100vw - ${MIN_BUFFER * 2}px));overflow:hidden;
  background:rgba(var(--rmt-bg-rgb,21,21,37),0.88);
  backdrop-filter:blur(5px);-webkit-backdrop-filter:blur(5px);
  border:1px dotted var(--rmt-accent,#ffa800);border-radius:5px;
  color:var(--rmt-accent,#ffa800);font-family:'Roboto Mono',monospace;
  /* Above the menu bars (1100/1099), below the confirm overlays (2000). */
  z-index:1200;}
.rmt-set-panel.rmt-set-open{display:flex;}
/* Header: deliberately identical to .note-widget-header — same padding, same
   font metrics on the × (no line-height/font-family overrides), so the two
   widgets' title bars line up pixel for pixel when open side by side. */
.rmt-set-header{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;padding:10px;
  border-bottom:1px dotted var(--rmt-accent,#ffa800);cursor:move;
  touch-action:none;user-select:none;-webkit-user-select:none;}
.rmt-set-titlewrap{display:flex;align-items:center;gap:8px;min-width:0;}
.rmt-set-gear{width:16px;height:16px;display:block;flex:0 0 auto;color:var(--rmt-accent,#ffa800);}
.rmt-set-title{font-weight:bold;color:var(--rmt-accent,#ffa800);}
.rmt-set-close{background:none;border:none;color:var(--rmt-accent,#ffa800);font-size:20px;
  cursor:pointer;padding:0 5px;}
.rmt-set-close:hover{color:var(--rmt-danger,#ff0000);}
/* Tabs: fill the width evenly, never scroll horizontally. The underline grows
   from the center on hover and stays put on the active tab — the transform-morph
   idiom the top-bar icons use, at panel scale. */
/* No vertical padding on the row: the tab's own padding is the only air, so the
   underline lands directly on the dotted rule instead of floating above it. */
.rmt-set-tabs{flex:0 0 auto;display:flex;gap:2px;padding:0 10px;
  border-bottom:1px dotted rgba(var(--rmt-accent-rgb,255,168,0),0.4);}
/* flex-basis auto, not 0: the tabs still share out the whole row, but each one
   starts from its own label width, so a long label ("Appearance") isn't squeezed
   into an ellipsis by short ones once there are five of them. */
.rmt-set-tab{position:relative;flex:1 1 auto;min-width:0;text-align:center;background:none;border:none;
  color:var(--rmt-text-secondary,#aaa);
  padding:7px 6px;font-size:13px;cursor:pointer;
  min-height:32px;font-family:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  transition:color 0.2s ease-in-out, text-shadow 0.2s ease-in-out;}
/* The underline lives INSIDE the padding box (bottom:0): the tab is
   overflow:hidden for the ellipsis, so anything below that edge is clipped away. */
.rmt-set-tab::after{content:'';position:absolute;left:50%;bottom:0;width:0;height:2px;
  background:var(--rmt-accent,#ffa800);transform:translateX(-50%);
  transition:width 0.25s ease-in-out;}
.rmt-set-tab:hover{color:var(--rmt-accent,#ffa800);
  text-shadow:0 0 8px rgba(var(--rmt-accent-rgb,255,168,0),0.7);}
.rmt-set-tab:hover::after{width:100%;}
.rmt-set-tab.active{color:var(--rmt-accent,#ffa800);}
.rmt-set-tab.active::after{width:100%;}
/* Body: takes the slack the height clamp leaves, scrolls, styled like the
   module-bar scrollbar. min-height:0 so it can actually shrink inside the flex
   column instead of pushing the footer out. */
.rmt-set-body{flex:1 1 auto;min-height:0;padding:14px 16px;overflow-y:auto;overflow-x:hidden;
  -webkit-overflow-scrolling:touch;
  scrollbar-width:thin;scrollbar-color:rgba(var(--rmt-accent-rgb,255,168,0),0.6) transparent;}
.rmt-set-body::-webkit-scrollbar{width:8px;background-color:transparent;}
.rmt-set-body::-webkit-scrollbar-thumb{background-color:rgba(var(--rmt-accent-rgb,255,168,0),0.6);border-radius:4px;}
.rmt-set-body::-webkit-scrollbar-thumb:hover{background-color:rgba(var(--rmt-accent-rgb,255,168,0),0.8);}
.rmt-set-tabpanel.rmt-set-tab-dim .rmt-set-ratio,
.rmt-set-tabpanel.rmt-set-tab-dim .rmt-set-chips{opacity:.45;}
.rmt-set-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:9px 0;
  border-bottom:1px dotted rgba(var(--rmt-accent-rgb,255,168,0),0.25);}
.rmt-set-label{flex:1 1 140px;font-size:13px;color:var(--rmt-text-primary,#fff);}
.rmt-detail-warning{flex-basis:100%;min-width:0;font-size:0.875rem;line-height:1.45;
  color:var(--rmt-text-primary,#fff);}
.rmt-set-hint{flex:1 1 100%;font-size:11px;color:var(--rmt-text-secondary,#888);margin-top:-2px;}
.rmt-set-subhead{margin:14px 0 4px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;
  color:var(--rmt-accent,#ffa800);opacity:.85;}
.rmt-set-note{margin-top:14px;font-size:11px;color:var(--rmt-text-secondary,#888);font-style:italic;line-height:1.4;}
.rmt-set-slider-wrap{display:flex;align-items:center;gap:8px;flex:1 1 160px;}
/* Pin the input height so the row/panel can't jitter when the thumb briefly
   resizes on hover (global input[type=range] rules grow the thumb glow and
   momentarily reflow the thumb). Keep the thumb size + glow constant across
   rest/hover/active — higher specificity than the global rules. */
.rmt-set-slider-wrap input[type=range]{flex:1;min-width:90px;height:20px;margin:0;
  vertical-align:middle;accent-color:var(--rmt-accent,#ffa800);}
.rmt-set-slider-wrap input[type=range]::-webkit-slider-thumb{width:12px;height:12px;
  box-shadow:0 0 4px rgba(var(--rmt-accent-rgb,255,168,0),0.5);transition:none;}
.rmt-set-slider-wrap input[type=range]:hover::-webkit-slider-thumb,
.rmt-set-slider-wrap input[type=range]:active::-webkit-slider-thumb{width:12px;height:12px;
  box-shadow:0 0 4px rgba(var(--rmt-accent-rgb,255,168,0),0.5);}
.rmt-set-slider-wrap input[type=range]::-moz-range-thumb{width:12px;height:12px;
  box-shadow:0 0 4px rgba(var(--rmt-accent-rgb,255,168,0),0.5);transition:none;}
.rmt-set-slider-wrap input[type=range]:hover::-moz-range-thumb,
.rmt-set-slider-wrap input[type=range]:active::-moz-range-thumb{width:12px;height:12px;
  box-shadow:0 0 4px rgba(var(--rmt-accent-rgb,255,168,0),0.5);}
.rmt-set-slider-val{min-width:48px;text-align:right;font-size:12px;color:var(--rmt-text-secondary,#bbb);}
.rmt-set-number{width:64px;background:var(--rmt-bg,#151525);color:var(--rmt-text-primary,#fff);
  border:1px solid var(--rmt-surface-border,#3a3a4a);border-radius:4px;padding:6px;font-family:inherit;font-size:13px;}
.rmt-set-select{flex:1 1 160px;background:var(--rmt-bg,#151525);color:var(--rmt-text-primary,#fff);
  border:1px solid var(--rmt-surface-border,#3a3a4a);border-radius:4px;padding:7px;font-family:inherit;font-size:13px;
  color-scheme:dark;min-height:40px;}
.rmt-set-toggle{width:20px;height:20px;accent-color:var(--rmt-accent,#ffa800);cursor:pointer;}
.rmt-set-ratio{display:flex;align-items:center;gap:6px;flex:1 1 auto;}
.rmt-set-ratio-slash{color:var(--rmt-text-secondary,#aaa);font-size:16px;}
/* min–max pair (Scale limits). Same shape as .rmt-set-ratio, named for what it
   is so the next reader doesn't go looking for a fraction. */
.rmt-set-range{display:flex;align-items:center;gap:6px;flex:1 1 auto;}
.rmt-set-cents{margin-left:8px;font-size:12px;color:var(--rmt-text-secondary,#bbb);}
.rmt-set-color{display:flex;align-items:center;gap:8px;flex:0 0 auto;}
.rmt-set-color-input{width:40px;height:28px;padding:0;border:1px solid var(--rmt-surface-border,#3a3a4a);
  border-radius:4px;background:none;cursor:pointer;}
.rmt-set-color-hex{font-size:11px;color:var(--rmt-text-secondary,#bbb);min-width:64px;text-transform:uppercase;}
.rmt-set-chips{display:flex;flex-wrap:wrap;gap:6px;flex:1 1 100%;}
.rmt-set-chip{background:var(--rmt-bg,#151525);color:var(--rmt-text-primary,#ddd);
  border:1px solid var(--rmt-surface-border,#3a3a4a);border-radius:14px;padding:6px 10px;font-size:11px;cursor:pointer;
  font-family:inherit;min-height:32px;}
.rmt-set-chip:hover{border-color:var(--rmt-accent,#ffa800);color:var(--rmt-accent,#ffa800);}
/* The resets scroll with the content instead of pinning a footer to the panel. */
.rmt-set-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:18px;padding-top:14px;
  border-top:1px dotted rgba(var(--rmt-accent-rgb,255,168,0),0.4);}
.rmt-set-btn{background:var(--rmt-bg,#151525);color:var(--rmt-text-primary,#ddd);
  border:1px solid var(--rmt-surface-border,#3a3a4a);border-radius:5px;padding:8px 14px;font-size:12px;cursor:pointer;
  font-family:inherit;min-height:40px;transition:border-color 0.2s ease-in-out, color 0.2s ease-in-out;}
.rmt-set-btn:hover:not(:disabled){border-color:var(--rmt-accent,#ffa800);}
.rmt-set-btn-danger:hover:not(:disabled){border-color:var(--rmt-danger,#ff0000);color:var(--rmt-danger,#ff0000);}
.rmt-set-btn:disabled{opacity:.4;cursor:default;}
/* No full-screen-sheet breakpoint: on a phone this stays a floating panel you
   can drag out of the way, which is the whole point of it being non-modal. The
   width formula above already keeps it inside the viewport with the same 19px
   buffer the drag clamp uses. */
`;
