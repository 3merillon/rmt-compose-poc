/**
 * Studio Mixer, DSP Instrument registration, local SFZ/SF2 loader dialog,
 * acoustic space presets, live peak/LUFS meter, and offline WAV / Stem bounce UI.
 */
import type { ChannelMixState, ScoreMixState } from '../model-types.ts';
import { isMeasureNote } from '../note.ts';
import { audioEngine } from '../player/audio-engine.ts';
import { settingsStore } from '../settings/settings-store.ts';
import { getPlayerBridge, onPlayerBridgeReady } from '../store/player-bridge.ts';
import { moduleSnapshot, setBeforeHistoryAction } from '../store/history.ts';
import { bindModalStack } from '../ui/modal-stack.ts';
import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml } from '../utils/html-escape.ts';
import {
  BUILTIN_STUDIO_INSTRUMENTS,
  StudioDspInstrument,
  ensureDspWorklet,
  getDspWorkletStatus,
  onDspMeter,
  pushMixToWorklet,
  renderScoreStemsZip,
  renderScoreWav,
} from './dsp-worklet-host.ts';
import {
  cloneMixState,
  createNullChannelMap,
  finiteClamp,
  isForbiddenObjectKey,
  sanitizeMixState,
} from './mix-sanitize.ts';
import {
  LoadedZoneInstrument,
  STUDIO_PACK_CATALOG,
  getSamplesCdnBaseUrl,
  loadLocalSfzFiles,
  loadRemoteStudioPack,
  parseSf2Zones,
  setSamplesCdnBaseUrl,
} from './sfz-sf2-loader.ts';
import type { WavBitDepth } from './wav-encoder.ts';

const MIX_PRESETS: Record<string, ScoreMixState> = {
  'classical-hall': { preset: 'classical-hall', irPreset: 'hall', reverbWet: 0.30, delayWet: 0, masterTiltDb: -0.5, masterCeilingDb: -1.0 },
  'intimate-solo': { preset: 'intimate-solo', irPreset: 'chamber', reverbWet: 0.18, delayWet: 0, masterTiltDb: 0.4, masterCeilingDb: -1.0 },
  'theory-dry': { preset: 'theory-dry', irPreset: 'studio', reverbWet: 0.0, delayWet: 0, masterTiltDb: 0, masterCeilingDb: -0.5 },
  'modern-electronic': { preset: 'modern-electronic', irPreset: 'plate', reverbWet: 0.22, delayTimeSec: 0.3, delayFeedback: 0.32, delayWet: 0.16, masterTiltDb: 1.2, masterCeilingDb: -0.8 },
  'cinematic-wide': { preset: 'cinematic-wide', irPreset: 'cathedral', reverbWet: 0.46, delayTimeSec: 0.42, delayFeedback: 0.38, delayWet: 0.14, masterTiltDb: 0.6, masterCeilingDb: -1.0 },
};

const ALLOWED_IR_PRESETS: ReadonlySet<string> = new Set([
  'chamber',
  'studio',
  'recital',
  'hall',
  'cathedral',
  'plate',
  'algorithmic',
]);

const STUDIO_DSP_INSTRUMENT_SET: ReadonlySet<string> = new Set(
  BUILTIN_STUDIO_INSTRUMENTS.map(([name]) => name.toLowerCase()),
);

export function isStudioDspInstrument(name: string): boolean {
  return typeof name === 'string' && STUDIO_DSP_INSTRUMENT_SET.has(name.trim().toLowerCase());
}

function createDefaultChannelState(): ChannelMixState {
  return {
    gain: 1,
    mute: false,
    solo: false,
    pan: 0,
    reverbSend: 0.26,
    delaySend: 0,
    purityMode: 'pure',
    vibratoDepthCents: 6,
    humanizeCents: 0,
  };
}

function createDefaultMixState(): ScoreMixState {
  return { ...MIX_PRESETS['classical-hall'], sympatheticAmount: 0.045, channels: createNullChannelMap() };
}

function mergeSanitizedMix(savedMix: unknown): ScoreMixState {
  const base = createDefaultMixState();
  const clean = sanitizeMixState(savedMix);
  if (!clean) return base;
  const chans = createNullChannelMap();
  if (clean.channels) {
    for (const key of Object.keys(clean.channels)) {
      if (isForbiddenObjectKey(key)) continue;
      chans[key] = { ...clean.channels[key] };
    }
  }
  return { ...base, ...clean, channels: chans };
}

const SANDBOX_MIX_READONLY_MSG = 'Sandbox preview is read-only — Copy into My Workspace to edit mixer settings.';
const SANDBOX_MAX_CEILING_DB = -3.0;
const SANDBOX_MAX_CHANNEL_GAIN = 1.0;

function isInSandbox(): boolean {
  return Boolean(getPlayerBridge()?.getSandboxState?.());
}

function clampSandboxPreviewMix(raw: ScoreMixState): ScoreMixState {
  const out = cloneMixState(raw);
  out.masterCeilingDb = Math.min(
    SANDBOX_MAX_CEILING_DB,
    finiteClamp(out.masterCeilingDb, -12, SANDBOX_MAX_CEILING_DB, SANDBOX_MAX_CEILING_DB),
  );
  if (out.channels) {
    const clampedChans = createNullChannelMap();
    for (const key of Object.keys(out.channels)) {
      if (isForbiddenObjectKey(key)) continue;
      const ch = out.channels[key];
      clampedChans[key] = {
        ...ch,
        gain: Math.min(SANDBOX_MAX_CHANNEL_GAIN, finiteClamp(ch.gain, 0, SANDBOX_MAX_CHANNEL_GAIN, 1)),
      };
    }
    out.channels = clampedChans;
  }
  return out;
}

let mixState: ScoreMixState = createDefaultMixState();
let savedPreSandboxMix: ScoreMixState | null = null;
let sympatheticAmount = 0.045;
let mixCommitTimer: ReturnType<typeof setTimeout> | null = null;
let pendingMixSnapshotStr: string | null = null;
let modalEl: HTMLDivElement | null = null;
let unbindModalStack: (() => void) | null = null;
let loadedCustomInstruments: Array<{ name: string; zones: number }> = [];
const packStatusMap = new Map<string, string>();
let unsubMeter: (() => void) | null = null;
let initialized = false;

export function getScoreMixState(): ScoreMixState {
  return mixState;
}

function ensureNullChannels(): Record<string, ChannelMixState> {
  if (!mixState.channels || Object.getPrototypeOf(mixState.channels) !== null) {
    const safeMap = createNullChannelMap();
    if (mixState.channels) {
      for (const key of Object.keys(mixState.channels)) {
        if (!isForbiddenObjectKey(key)) safeMap[key] = mixState.channels[key];
      }
    }
    mixState.channels = safeMap;
  }
  return mixState.channels;
}

function getOrCreateChannel(name: string): ChannelMixState {
  const k = name.trim().toLowerCase();
  if (!k || isForbiddenObjectKey(k)) {
    return createDefaultChannelState();
  }
  const channels = ensureNullChannels();
  if (!Object.hasOwn(channels, k)) {
    channels[k] = createDefaultChannelState();
  }
  return channels[k];
}

export function getChannelMixSnapshot(name: string): ChannelMixState {
  const k = name.trim().toLowerCase();
  const def = createDefaultChannelState();
  const maxGain = isInSandbox() ? SANDBOX_MAX_CHANNEL_GAIN : 2;
  if (!k || isForbiddenObjectKey(k) || !mixState.channels || !Object.hasOwn(mixState.channels, k)) {
    return def;
  }
  const ch = mixState.channels[k];
  return {
    ...def,
    ...ch,
    gain: finiteClamp(ch.gain, 0, maxGain, 1),
    pan: finiteClamp(ch.pan, -1, 1, 0),
    reverbSend: finiteClamp(ch.reverbSend, 0, 1, 0.26),
    delaySend: finiteClamp(ch.delaySend, 0, 1, 0),
  };
}

export function toggleChannelMute(name: string): boolean {
  const k = name.trim().toLowerCase();
  if (!k || isForbiddenObjectKey(k)) return false;
  if (isInSandbox()) {
    getPlayerBridge()?.notify(SANDBOX_MIX_READONLY_MSG, 'info', 2600);
    return Boolean(getChannelMixSnapshot(k).mute);
  }
  const ch = getOrCreateChannel(k);
  ch.mute = !ch.mute;
  syncMixToScoreAndDsp(true);
  if (modalEl) renderMixerModal();
  return Boolean(ch.mute);
}

export function toggleChannelSolo(name: string): boolean {
  const k = name.trim().toLowerCase();
  if (!k || isForbiddenObjectKey(k)) return false;
  if (isInSandbox()) {
    getPlayerBridge()?.notify(SANDBOX_MIX_READONLY_MSG, 'info', 2600);
    return Boolean(getChannelMixSnapshot(k).solo);
  }
  const ch = getOrCreateChannel(k);
  ch.solo = !ch.solo;
  syncMixToScoreAndDsp(true);
  if (modalEl) renderMixerModal();
  return Boolean(ch.solo);
}

function isChannelAudible(name: string): boolean {
  const ch = getChannelMixSnapshot(name);
  if (ch.mute) return false;
  const active = activeScoreInstruments();
  const anySolo = active.some((inst) => Boolean(getChannelMixSnapshot(inst).solo));
  return !anySolo || Boolean(ch.solo);
}

function formatActiveWorkletLabel(): string {
  let khz = 48;
  try {
    const sr = audioEngine.nodes().audioContext?.sampleRate;
    if (typeof sr === 'number' && Number.isFinite(sr) && sr > 0) {
      khz = Math.round(sr / 100) / 10;
    }
  } catch {}
  return `Rust AudioWorklet active (${khz} kHz pure-pitch lock)`;
}

function isValidSamplesCdnInput(raw: string): boolean {
  try {
    const u = new URL(raw);
    const isLoopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback)) return false;
    return !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

async function previewInstrumentTriad(name: string): Promise<void> {
  const { audioContext, instrumentManager, generalVolumeGainNode } = audioEngine.nodes();
  if (audioContext.state === 'suspended') await audioContext.resume();
  const inst = instrumentManager.getInstrument(name);
  if (!inst) return;
  if (typeof inst.prepare === 'function') await inst.prepare([261.625, 327.03, 392.44]);
  else {
    const node = await ensureDspWorklet(audioContext, generalVolumeGainNode);
    if (node) pushMixToWorklet(mixState, sympatheticAmount);
  }
  const mod = getPlayerBridge()?.getModule();
  const baseHz = Number(mod?.baseNote?.getVariable('frequency')?.valueOf());
  const root = Number.isFinite(baseHz) && baseHz >= 55 && baseHz <= 1046 ? baseHz : 263;
  const now = audioContext.currentTime + 0.02;
  const ratios = [1, 5 / 4, 3 / 2];
  ratios.forEach((r, idx) => {
    const t0 = now + idx * 0.09;
    const dur = 0.75;
    const voice = inst.createOscillator(root * r);
    const gain = audioContext.createGain();
    gain.gain.value = 0;
    inst.applyEnvelope(gain, t0, dur, 0.18, null, root * r);
    const len = typeof inst.voiceLength === 'function' ? inst.voiceLength(dur, null, root * r) : dur + 0.3;
    voice.connect(gain);
    gain.connect(generalVolumeGainNode);
    voice.start(t0);
    voice.stop(t0 + len);
    setTimeout(() => {
      try { voice.disconnect(); } catch {}
      try { gain.disconnect(); } catch {}
    }, Math.ceil((t0 - audioContext.currentTime + len + 0.15) * 1000));
  });
}

function applyInstrumentToPiece(name: string): void {
  const bridge = getPlayerBridge();
  if (bridge?.getSandboxState?.()) {
    bridge.notify(SANDBOX_MIX_READONLY_MSG, 'info', 2600);
    return;
  }
  const mod = bridge?.getModule();
  settingsStore.set('audio.defaultInstrument', name);
  let preservedMultiVoice = false;
  if (mod) {
    const pinnedNotes: Array<{ id: number; inst: string }> = [];
    for (const key of Object.keys(mod.notes)) {
      const id = Number(key);
      if (id === 0) continue;
      const inst = mod.notes[id]?.properties.instrument;
      if (typeof inst === 'string' && inst) pinnedNotes.push({ id, inst: inst.toLowerCase() });
    }
    const distinctPinned = new Set(pinnedNotes.map((p) => p.inst));
    const changedIds: number[] = [];
    if (mod.baseNote?.properties.instrument != null || distinctPinned.size <= 1) {
      mod.baseNote.setVariable('instrument', name);
      changedIds.push(0);
    }
    if (distinctPinned.size === 1) {
      for (const p of pinnedNotes) {
        mod.notes[p.id].properties.instrument = null;
        changedIds.push(p.id);
      }
    } else if (distinctPinned.size > 1) {
      preservedMultiVoice = true;
    }
    if (changedIds.length > 0) {
      bridge?.commitScoreChange(`Use instrument ${name}`, changedIds);
    }
  }
  bridge?.notify(
    preservedMultiVoice
      ? `Default instrument set to "${name}" (kept multi-voice assignments; edit parts in Voices & Layers).`
      : `Active studio instrument set to "${name}"`,
    'success',
    preservedMultiVoice ? 4000 : 2500,
  );
  renderMixerModal();
}

function flushPendingMixSnapshot(): void {
  if (mixCommitTimer !== null) {
    clearTimeout(mixCommitTimer);
    mixCommitTimer = null;
  }
  if (isInSandbox()) {
    pendingMixSnapshotStr = null;
    return;
  }
  const snapStr = pendingMixSnapshotStr;
  pendingMixSnapshotStr = null;
  if (!snapStr) return;
  eventBus.emit('history:capture', { label: 'Edit mix', snapshotStr: snapStr });
}

export function adoptMixFromActiveModule(reason?: string): void {
  if (mixCommitTimer !== null) {
    clearTimeout(mixCommitTimer);
    mixCommitTimer = null;
  }
  pendingMixSnapshotStr = null;

  if (isInSandbox()) {
    if (savedPreSandboxMix === null) {
      mixState.sympatheticAmount = finiteClamp(sympatheticAmount, 0, 0.14, 0.045);
      savedPreSandboxMix = cloneMixState(mixState);
    }
    const mod = getPlayerBridge()?.getModule();
    const savedMix = (mod as unknown as { mix?: ScoreMixState } | null)?.mix;
    mixState = clampSandboxPreviewMix(mergeSanitizedMix(savedMix));
    sympatheticAmount = finiteClamp(mixState.sympatheticAmount, 0, 0.14, 0.045);
    pushMixToWorklet(mixState, sympatheticAmount);
    if (modalEl) renderMixerModal();
    return;
  }

  if (savedPreSandboxMix !== null) {
    if (reason === 'sandbox-copy') {
      savedPreSandboxMix = null;
    } else {
      mixState = cloneMixState(savedPreSandboxMix);
      savedPreSandboxMix = null;
      sympatheticAmount = finiteClamp(mixState.sympatheticAmount, 0, 0.14, 0.045);
      pushMixToWorklet(mixState, sympatheticAmount);
      if (modalEl) renderMixerModal();
      return;
    }
  }

  const mod = getPlayerBridge()?.getModule();
  const savedMix = (mod as unknown as { mix?: ScoreMixState } | null)?.mix;
  mixState = mergeSanitizedMix(savedMix);
  sympatheticAmount = finiteClamp(mixState.sympatheticAmount, 0, 0.14, 0.045);
  pushMixToWorklet(mixState, sympatheticAmount);
  if (modalEl) renderMixerModal();
}

function syncMixToScoreAndDsp(commitNow = false): void {
  const bridge = getPlayerBridge();
  if (bridge?.getSandboxState?.()) {
    pendingMixSnapshotStr = null;
    bridge.notify(SANDBOX_MIX_READONLY_MSG, 'info', 2600);
    return;
  }
  sympatheticAmount = finiteClamp(sympatheticAmount, 0, 0.14, 0.045);
  mixState.sympatheticAmount = sympatheticAmount;
  const mod = bridge?.getModule();
  if (mod) {
    const beforeSnap = moduleSnapshot(mod);
    const beforeStr = beforeSnap.snapshotStr ?? JSON.stringify(beforeSnap.snapshot);
    (mod as unknown as { mix?: ScoreMixState }).mix = cloneMixState(mixState);
    const afterSnap = moduleSnapshot(mod);
    const afterStr = afterSnap.snapshotStr ?? JSON.stringify(afterSnap.snapshot);
    if (afterStr !== beforeStr) {
      if (!pendingMixSnapshotStr) {
        eventBus.emit('history:seedIfEmpty', { label: 'Initial', snapshotStr: beforeStr });
      }
      pendingMixSnapshotStr = afterStr;
      eventBus.emit('score:mutated', { reason: 'mix:panel' });
      if (commitNow) {
        flushPendingMixSnapshot();
      } else {
        if (mixCommitTimer !== null) clearTimeout(mixCommitTimer);
        mixCommitTimer = setTimeout(flushPendingMixSnapshot, 120);
      }
    }
  }
  pushMixToWorklet(mixState, sympatheticAmount);
}

function downloadBytes(bytes: Uint8Array, filename: string, mime: string): void {
  const part: Uint8Array<ArrayBuffer> = bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes);
  const blob = new Blob([part], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

function activeScoreInstruments(): string[] {
  const mod = getPlayerBridge()?.getModule();
  const set = new Set<string>();
  if (mod) {
    for (const key of Object.keys(mod.notes)) {
      const id = Number(key);
      if (id === 0) continue;
      const n = mod.notes[id];
      if (isMeasureNote(n) || !n.hasExpression('frequency')) continue;
      const inst = (mod.findInstrument(n) || 'sine-wave').trim().toLowerCase();
      set.add(!inst || isForbiddenObjectKey(inst) ? 'sine-wave' : inst);
    }
  }
  if (set.size === 0) set.add('studio-grand');
  return [...set].sort();
}

function renderMixerModal(): void {
  if (!modalEl) return;
  const inSandbox = isInSandbox();
  const disAttr = inSandbox ? 'disabled' : '';
  const channels = activeScoreInstruments();
  const hasNonDsp = channels.some((c) => !isStudioDspInstrument(c));
  const cdnBaseUrl = getSamplesCdnBaseUrl();
  const reverbWet = finiteClamp(mixState.reverbWet, 0, 1, 0.25);
  const delayWet = finiteClamp(mixState.delayWet, 0, 1, 0);
  const safeSymp = finiteClamp(sympatheticAmount, 0, 0.14, 0.045);
  const masterTiltDb = finiteClamp(mixState.masterTiltDb, -6, 6, 0);
  const masterCeilingDb = inSandbox
    ? Math.min(SANDBOX_MAX_CEILING_DB, finiteClamp(mixState.masterCeilingDb, -12, SANDBOX_MAX_CEILING_DB, SANDBOX_MAX_CEILING_DB))
    : finiteClamp(mixState.masterCeilingDb, -6, -0.1, -1.0);
  const status = getDspWorkletStatus();
  const statusLabel = status === 'ready'
    ? formatActiveWorkletLabel()
    : status === 'fallback'
      ? 'Web Audio fallback (offline bounce still uses Rust WASM)'
      : 'Rust DSP ready (activates on playback / Test DSP)';
  const bounceSubtitle = hasNonDsp
    ? 'Bit-deterministic faster-than-real-time stereo render or multi-track ZIP stems. Non-DSP instruments bounce using their closest built-in Studio DSP voice.'
    : 'Bit-deterministic faster-than-real-time stereo render or multi-track ZIP stems.';

  modalEl.innerHTML = `
    <section class="rmt-modal-card xl" role="dialog" aria-modal="true" aria-label="Studio Mixer and Offline Bounce">
      <div class="rmt-modal-head">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <h3>Studio Mixer &amp; Audio Engine</h3>
          <span class="rmt-drift-pill ${status === 'ready' ? 'ok' : 'warn'}">${escapeHtml(statusLabel)}</span>
        </div>
        <button type="button" class="rmt-close-x" data-close>×</button>
      </div>
      <div class="rmt-modal-body">
        ${inSandbox ? `<div class="rmt-preflight-box">${escapeHtml(SANDBOX_MIX_READONLY_MSG)}</div>` : ''}
        <div class="rmt-field-row" style="align-items:flex-end">
          <label class="rmt-field"><span>Mix Preset</span>
            <select data-m="preset" ${disAttr}>
              <option value="classical-hall" ${mixState.preset === 'classical-hall' ? 'selected' : ''}>Classical Hall</option>
              <option value="intimate-solo" ${mixState.preset === 'intimate-solo' ? 'selected' : ''}>Intimate Solo</option>
              <option value="theory-dry" ${mixState.preset === 'theory-dry' ? 'selected' : ''}>Clean Theory Reference (Dry)</option>
              <option value="modern-electronic" ${mixState.preset === 'modern-electronic' ? 'selected' : ''}>Modern Electronic</option>
              <option value="cinematic-wide" ${mixState.preset === 'cinematic-wide' ? 'selected' : ''}>Cinematic Wide</option>
            </select>
          </label>
          <label class="rmt-field"><span>Acoustic Space (FDN / IR)</span>
            <select data-m="irPreset" ${disAttr}>
              ${['chamber', 'studio', 'recital', 'hall', 'cathedral', 'plate'].map((p) => `<option value="${p}" ${(mixState.irPreset ?? 'hall') === p ? 'selected' : ''}>${p}</option>`).join('')}
            </select>
          </label>
          <label class="rmt-field"><span>Reverb Wet (${Math.round(reverbWet * 100)}%)</span>
            <input type="range" min="0" max="0.85" step="0.01" value="${reverbWet}" data-m="reverbWet" ${disAttr}>
          </label>
          <label class="rmt-field"><span>Stereo Delay (${Math.round(delayWet * 100)}%)</span>
            <input type="range" min="0" max="0.65" step="0.01" value="${delayWet}" data-m="delayWet" ${disAttr}>
          </label>
          <label class="rmt-field"><span>Sympathetic Strings (${Math.round(safeSymp * 1000) / 10}%)</span>
            <input type="range" min="0" max="0.14" step="0.005" value="${safeSymp}" data-m="symp" ${disAttr}>
          </label>
        </div>

        <div class="rmt-mixer-strips">
          ${channels.map((name) => {
            const ch = getOrCreateChannel(name);
            const isDsp = isStudioDspInstrument(name);
            const chGain = finiteClamp(ch.gain, 0, inSandbox ? SANDBOX_MAX_CHANNEL_GAIN : 2, 1);
            const chPan = finiteClamp(ch.pan, -1, 1, 0);
            const chRevSend = finiteClamp(ch.reverbSend, 0, 1, 0.26);
            const chDlySend = finiteClamp(ch.delaySend, 0, 1, 0);
            return `
              <div class="rmt-strip" data-ch="${escapeHtml(name)}">
                <div class="rmt-strip-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
                <div style="display:flex;gap:4px">
                  <button type="button" class="rmt-ms-btn mute ${ch.mute ? 'active' : ''}" data-cact="mute" ${disAttr}>M</button>
                  <button type="button" class="rmt-ms-btn solo ${ch.solo ? 'active' : ''}" data-cact="solo" ${disAttr}>S</button>
                  ${isDsp ? `<button type="button" class="rmt-ms-btn" data-cact="purity" title="Toggle locked pure intonation vs expressive vibrato" ${disAttr}>${ch.purityMode === 'expressive' ? 'Expr' : 'Pure'}</button>` : ''}
                </div>
                <label class="rmt-strip-row"><span>Gain</span><span>${Math.round(chGain * 100)}%</span></label>
                <input type="range" min="0" max="1.6" step="0.02" value="${chGain}" data-cfield="gain" ${disAttr}>
                <label class="rmt-strip-row"><span>Pan</span><span>${chPan.toFixed(2)}</span></label>
                <input type="range" min="-1" max="1" step="0.02" value="${chPan}" data-cfield="pan" ${disAttr}>
                ${isDsp ? `
                  <label class="rmt-strip-row"><span>Reverb</span><span>${Math.round(chRevSend * 100)}%</span></label>
                  <input type="range" min="0" max="1" step="0.02" value="${chRevSend}" data-cfield="reverbSend" ${disAttr}>
                  <label class="rmt-strip-row"><span>Delay</span><span>${Math.round(chDlySend * 100)}%</span></label>
                  <input type="range" min="0" max="1" step="0.02" value="${chDlySend}" data-cfield="delaySend" ${disAttr}>
                ` : `<div class="rmt-lib-foot-muted" style="font-size:10px;margin-top:4px">Web Audio / Sampler</div>`}
              </div>
            `;
          }).join('')}
          <div class="rmt-strip master">
            <div class="rmt-strip-name">Master Bus</div>
            <label class="rmt-strip-row"><span>Tilt EQ</span><span>${masterTiltDb.toFixed(1)} dB</span></label>
            <input type="range" min="-6" max="6" step="0.2" value="${masterTiltDb}" data-m="masterTiltDb" ${disAttr}>
            <label class="rmt-strip-row"><span>Ceiling</span><span>${masterCeilingDb.toFixed(1)} dBTP</span></label>
            <input type="range" min="-12" max="-0.1" step="0.1" value="${masterCeilingDb}" data-m="masterCeilingDb" ${disAttr}>
            <div class="rmt-strip-row"><span>Output</span><span data-role="lufs-readout">−∞ dB RMS</span></div>
            <div class="rmt-meter-bar"><div class="rmt-meter-fill" data-role="meter-fill"></div></div>
            <button type="button" class="rmt-btn-sec" data-act="init-dsp" style="margin-top:4px">Activate Rust DSP</button>
          </div>
        </div>

        <div class="rmt-preflight-box" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
          <div>
            <strong>Offline Studio Bounce (Rust <code>rmt_dsp.wasm</code>)</strong>
            <div class="rmt-lib-foot-muted" data-role="bounce-status">${escapeHtml(bounceSubtitle)}</div>
          </div>
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px">
            <select class="rmt-lib-select" data-b="sr" aria-label="Sample rate">
              <option value="44100">44.1 kHz</option>
              <option value="48000" selected>48 kHz</option>
              <option value="96000">96 kHz</option>
            </select>
            <select class="rmt-lib-select" data-b="bits" aria-label="Bit depth">
              <option value="16">16-bit WAV (TPDF)</option>
              <option value="24" selected>24-bit WAV</option>
              <option value="32">32-bit Float WAV</option>
            </select>
            <label class="rmt-lib-inline-check"><input type="checkbox" data-b="norm" checked><span>−14 dB RMS</span></label>
            <label class="rmt-lib-inline-check"><input type="checkbox" data-b="loop"><span>Wrap loop tail</span></label>
            <button type="button" class="rmt-btn-accent" data-act="bounce-wav">Export WAV</button>
            <button type="button" class="rmt-btn-sec" data-act="bounce-stems">Export Stems (.zip)</button>
          </div>
        </div>

        <div class="rmt-preflight-box" style="display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
            <div>
              <strong>Built-in Studio DSP Instruments (Ready Offline) &amp; Local SFZ / SF2 Sampler</strong>
              <div class="rmt-lib-foot-muted">No CDN download needed — preview with <strong>▶</strong>, click <strong>Use</strong> to set as the piece &amp; default instrument, or pick them inside Settings → Audio, Note Variables, and Voices &amp; Layers.</div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="rmt-btn-sec" data-act="load-sf2">Load Local .sf2…</button>
              <button type="button" class="rmt-btn-sec" data-act="load-sfz">Load Local .sfz Folder…</button>
              <input type="file" accept=".sf2" data-role="sf2-input" style="display:none">
              <input type="file" webkitdirectory multiple data-role="sfz-input" style="display:none">
            </div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:6px">
            ${BUILTIN_STUDIO_INSTRUMENTS.map(([id, , , , , label]) => {
              const isCur = String(settingsStore.get('audio.defaultInstrument') ?? '') === id;
              return `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:8px;background:var(--v3-surface-3);border:1px solid ${isCur ? 'var(--v3-accent)' : 'var(--v3-border)'}">
                  <div style="min-width:0">
                    <div style="font-size:11.5px;font-weight:700;color:var(--v3-text)">${escapeHtml(label)}</div>
                    <code style="font-size:10px;color:var(--v3-muted)">${escapeHtml(id)}</code>
                  </div>
                  <div style="display:flex;gap:4px;flex-shrink:0">
                    <button type="button" class="rmt-btn-sec rmt-btn-xs" data-preview-inst="${escapeHtml(id)}" title="Preview pure major triad on ${escapeHtml(id)}">▶</button>
                    <button type="button" class="${isCur ? 'rmt-btn-accent' : 'rmt-btn-sec'} rmt-btn-xs" data-use-inst="${escapeHtml(id)}" title="Set ${escapeHtml(id)} as active instrument for this piece" ${disAttr}>${isCur ? 'Active' : 'Use'}</button>
                  </div>
                </div>
              `;
            }).join('')}
            ${loadedCustomInstruments.map((c) => {
              const isCur = String(settingsStore.get('audio.defaultInstrument') ?? '') === c.name;
              return `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:8px;background:var(--v3-surface-3);border:1px solid ${isCur ? 'var(--v3-accent)' : 'var(--v3-border)'}">
                  <div style="min-width:0">
                    <div style="font-size:11.5px;font-weight:700;color:var(--v3-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(c.name)}</div>
                    <code style="font-size:10px;color:var(--v3-muted)">${c.zones} microtonal zones</code>
                  </div>
                  <div style="display:flex;gap:4px;flex-shrink:0">
                    <button type="button" class="rmt-btn-sec rmt-btn-xs" data-preview-inst="${escapeHtml(c.name)}">▶</button>
                    <button type="button" class="${isCur ? 'rmt-btn-accent' : 'rmt-btn-sec'} rmt-btn-xs" data-use-inst="${escapeHtml(c.name)}" ${disAttr}>${isCur ? 'Active' : 'Use'}</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>

        ${cdnBaseUrl ? `
        <details style="font-size:11.5px;color:var(--v3-muted)" data-role="r2-packs-details">
          <summary style="cursor:pointer;font-weight:600;color:var(--v3-text)">Optional External R2 Sample Packs (${STUDIO_PACK_CATALOG.length} packs · CDN connected)</summary>
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px">
            <input type="url" class="rmt-lib-hub-url" data-role="samples-cdn-url" value="${escapeHtml(cdnBaseUrl)}" placeholder="R2 Samples CDN URL (e.g. https://samples.rmt.world)">
            <button type="button" class="rmt-btn-sec rmt-btn-xs" data-act="save-samples-cdn">Save CDN URL</button>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:6px;margin-top:6px">
            ${STUDIO_PACK_CATALOG.map((p) => {
              const packState = packStatusMap.get(p.id) ?? 'Ready to stream & cache offline';
              const isIr = p.category === 'Spaces (IRs)';
              return `
                <div style="padding:7px 9px;border-radius:8px;background:var(--v3-surface-2);border:1px solid var(--v3-border);display:flex;flex-direction:column;gap:4px">
                  <strong style="color:var(--v3-text)">${escapeHtml(p.name)}</strong>
                  <div>${escapeHtml(p.category)} · ${p.layers} vel layers · ${p.sizeMb} MB · ${escapeHtml(p.license)}</div>
                  <div>${escapeHtml(p.description)}</div>
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:auto;padding-top:4px">
                    <span data-pack-status="${escapeHtml(p.id)}" style="font-size:10.5px;opacity:0.85">${escapeHtml(packState)}</span>
                    ${isIr
                      ? `<span style="font-size:10.5px;opacity:0.7">IR manifest</span>`
                      : `<button type="button" class="rmt-btn-sec rmt-btn-xs" data-load-pack="${escapeHtml(p.id)}">Load Pack</button>`}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </details>
        ` : ''}
      </div>
      <div class="rmt-modal-foot">
        <button type="button" class="rmt-btn-sec" data-close>Close</button>
      </div>
    </section>
  `;

  modalEl.querySelectorAll<HTMLElement>('[data-m]').forEach((el) => {
    const key = el.dataset.m!;
    const isSelect = el.tagName === 'SELECT';
    el.addEventListener(isSelect ? 'change' : 'input', () => {
      if (isInSandbox()) {
        getPlayerBridge()?.notify(SANDBOX_MIX_READONLY_MSG, 'info', 2600);
        renderMixerModal();
        return;
      }
      if (key === 'preset') {
        const presetId = (el as HTMLSelectElement).value;
        if (Object.hasOwn(MIX_PRESETS, presetId)) {
          const chosen = MIX_PRESETS[presetId];
          mixState = {
            ...chosen,
            sympatheticAmount,
            channels: cloneMixState(mixState).channels,
          };
          syncMixToScoreAndDsp(true);
          renderMixerModal();
        }
        return;
      }
      const rawVal = (el as HTMLInputElement).value;
      if (key === 'symp') {
        sympatheticAmount = finiteClamp(rawVal, 0, 0.14, 0.045);
      } else if (key === 'irPreset') {
        const presetVal = (el as HTMLSelectElement).value;
        if (ALLOWED_IR_PRESETS.has(presetVal)) {
          mixState.irPreset = presetVal as ScoreMixState['irPreset'];
        }
      } else if (key === 'reverbWet') {
        mixState.reverbWet = finiteClamp(rawVal, 0, 1, 0.25);
      } else if (key === 'delayWet') {
        mixState.delayWet = finiteClamp(rawVal, 0, 1, 0);
      } else if (key === 'masterTiltDb') {
        mixState.masterTiltDb = finiteClamp(rawVal, -6, 6, 0);
      } else if (key === 'masterCeilingDb') {
        mixState.masterCeilingDb = finiteClamp(rawVal, -12, -0.1, -1.0);
      }
      syncMixToScoreAndDsp(isSelect);
    });
    if (!isSelect) {
      el.addEventListener('change', () => flushPendingMixSnapshot());
    }
  });

  modalEl.querySelectorAll<HTMLElement>('.rmt-strip[data-ch]').forEach((strip) => {
    const name = strip.dataset.ch!;
    strip.querySelectorAll<HTMLInputElement>('[data-cfield]').forEach((inp) => {
      inp.addEventListener('input', () => {
        if (isInSandbox()) {
          getPlayerBridge()?.notify(SANDBOX_MIX_READONLY_MSG, 'info', 2600);
          renderMixerModal();
          return;
        }
        const ch = getOrCreateChannel(name);
        const field = inp.dataset.cfield;
        if (field === 'gain') ch.gain = finiteClamp(inp.value, 0, 2, 1);
        else if (field === 'pan') ch.pan = finiteClamp(inp.value, -1, 1, 0);
        else if (field === 'reverbSend') ch.reverbSend = finiteClamp(inp.value, 0, 1, 0.26);
        else if (field === 'delaySend') ch.delaySend = finiteClamp(inp.value, 0, 1, 0);
        syncMixToScoreAndDsp(false);
      });
      inp.addEventListener('change', () => flushPendingMixSnapshot());
    });
    strip.querySelectorAll<HTMLButtonElement>('[data-cact]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (isInSandbox()) {
          getPlayerBridge()?.notify(SANDBOX_MIX_READONLY_MSG, 'info', 2600);
          renderMixerModal();
          return;
        }
        const ch = getOrCreateChannel(name);
        if (btn.dataset.cact === 'mute') ch.mute = !ch.mute;
        else if (btn.dataset.cact === 'solo') ch.solo = !ch.solo;
        else if (btn.dataset.cact === 'purity') ch.purityMode = ch.purityMode === 'expressive' ? 'pure' : 'expressive';
        syncMixToScoreAndDsp(true);
        renderMixerModal();
      });
    });
  });

  const sf2Input = modalEl.querySelector<HTMLInputElement>('[data-role="sf2-input"]');
  const sfzInput = modalEl.querySelector<HTMLInputElement>('[data-role="sfz-input"]');
  sf2Input?.addEventListener('change', async () => {
    const file = sf2Input.files?.[0];
    sf2Input.value = '';
    if (!file) return;
    try {
      const { audioContext, instrumentManager } = audioEngine.nodes();
      const zones = parseSf2Zones(audioContext, await file.arrayBuffer());
      const name = `sf2-${file.name.replace(/\.sf2$/i, '').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase()}`;
      instrumentManager.registerInstrument(new LoadedZoneInstrument(audioContext, name, zones));
      loadedCustomInstruments = [...loadedCustomInstruments.filter((c) => c.name !== name), { name, zones: zones.length }];
      eventBus.emit('instruments:changed');
      getPlayerBridge()?.notify(`Loaded SoundFont "${name}" (${zones.length} microtonal zones)`, 'success');
      renderMixerModal();
    } catch (e) {
      getPlayerBridge()?.notify(e instanceof Error ? e.message : 'SF2 load failed.', 'error');
    }
  });
  sfzInput?.addEventListener('change', async () => {
    if (!sfzInput.files?.length) return;
    try {
      const { audioContext, instrumentManager } = audioEngine.nodes();
      const loaded = await loadLocalSfzFiles(audioContext, sfzInput.files);
      instrumentManager.registerInstrument(loaded.instrument);
      loadedCustomInstruments = [...loadedCustomInstruments.filter((c) => c.name !== loaded.name), { name: loaded.name, zones: loaded.zoneCount }];
      eventBus.emit('instruments:changed');
      getPlayerBridge()?.notify(`Loaded SFZ "${loaded.name}" (${loaded.zoneCount} zones)`, 'success');
      renderMixerModal();
    } catch (e) {
      getPlayerBridge()?.notify(e instanceof Error ? e.message : 'SFZ load failed.', 'error');
    } finally {
      sfzInput.value = '';
    }
  });

  const runBounce = async (stems: boolean) => {
    const mod = getPlayerBridge()?.getModule();
    const statusNode = modalEl?.querySelector<HTMLElement>('[data-role="bounce-status"]');
    if (!mod || !statusNode) return;
    const sr = Number(modalEl!.querySelector<HTMLSelectElement>('[data-b="sr"]')!.value) as 44100 | 48000 | 96000;
    const bitDepth = Number(modalEl!.querySelector<HTMLSelectElement>('[data-b="bits"]')!.value) as WavBitDepth;
    const normalizeLufs = modalEl!.querySelector<HTMLInputElement>('[data-b="norm"]')!.checked;
    const loopWrap = modalEl!.querySelector<HTMLInputElement>('[data-b="loop"]')!.checked;
    statusNode.textContent = stems ? 'Rendering master + instrument stems via Rust DSP…' : `Rendering ${bitDepth}-bit / ${sr} Hz WAV via Rust DSP…`;
    const t0 = performance.now();
    try {
      if (stems) {
        const res = await renderScoreStemsZip(mod, { sampleRate: sr, bitDepth, normalizeLufs, loopWrap, mix: mixState, sympathetic: sympatheticAmount });
        downloadBytes(res.bytes, `rmt-stems-${sr}hz-${bitDepth}bit.zip`, 'application/zip');
        statusNode.textContent = `Exported ${res.files.length} WAV files (${(res.bytes.byteLength / 1024 / 1024).toFixed(2)} MB ZIP) in ${Math.round(performance.now() - t0)} ms.`;
      } else {
        const wav = await renderScoreWav(mod, { sampleRate: sr, bitDepth, normalizeLufs, loopWrap, mix: mixState, sympathetic: sympatheticAmount });
        downloadBytes(wav, `rmt-mix-${sr}hz-${bitDepth}bit.wav`, 'audio/wav');
        statusNode.textContent = `Exported WAV (${(wav.byteLength / 1024 / 1024).toFixed(2)} MB) in ${Math.round(performance.now() - t0)} ms.`;
      }
    } catch (e) {
      statusNode.textContent = `Bounce failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  };

  modalEl.querySelector('[data-act="init-dsp"]')?.addEventListener('click', async () => {
    const { audioContext, generalVolumeGainNode } = audioEngine.nodes();
    if (audioContext.state === 'suspended') await audioContext.resume();
    await ensureDspWorklet(audioContext, generalVolumeGainNode);
    pushMixToWorklet(mixState, sympatheticAmount);
    renderMixerModal();
  });
  modalEl.querySelector('[data-act="bounce-wav"]')?.addEventListener('click', () => void runBounce(false));
  modalEl.querySelector('[data-act="bounce-stems"]')?.addEventListener('click', () => void runBounce(true));
  modalEl.querySelector('[data-act="load-sf2"]')?.addEventListener('click', () => sf2Input?.click());
  modalEl.querySelector('[data-act="load-sfz"]')?.addEventListener('click', () => sfzInput?.click());
  modalEl.querySelectorAll<HTMLButtonElement>('[data-preview-inst]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void previewInstrumentTriad(btn.dataset.previewInst!).then(() => {
        const pill = modalEl?.querySelector<HTMLElement>('.rmt-modal-head .rmt-drift-pill');
        if (pill && getDspWorkletStatus() === 'ready') {
          pill.className = 'rmt-drift-pill ok';
          pill.textContent = formatActiveWorkletLabel();
        }
      });
    });
  });
  modalEl.querySelectorAll<HTMLButtonElement>('[data-use-inst]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyInstrumentToPiece(btn.dataset.useInst!);
    });
  });
  modalEl.querySelector('[data-act="save-samples-cdn"]')?.addEventListener('click', () => {
    const inp = modalEl?.querySelector<HTMLInputElement>('[data-role="samples-cdn-url"]');
    const raw = inp?.value.trim() ?? '';
    if (raw && !isValidSamplesCdnInput(raw)) {
      getPlayerBridge()?.notify('CDN URL must use https:// (or http://localhost) with no credentials, query, or hash.', 'error', 3500);
      return;
    }
    setSamplesCdnBaseUrl(raw || null);
    packStatusMap.clear();
    renderMixerModal();
    const details = modalEl?.querySelector<HTMLDetailsElement>('[data-role="r2-packs-details"]');
    if (details) details.open = true;
    getPlayerBridge()?.notify(raw ? `Saved sample pack CDN URL` : 'Cleared custom sample pack CDN URL', 'info', 2200);
  });
  modalEl.querySelectorAll<HTMLButtonElement>('[data-load-pack]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pack = STUDIO_PACK_CATALOG.find((p) => p.id === btn.dataset.loadPack);
      if (!pack) return;
      const statusNode = modalEl?.querySelector<HTMLElement>(`[data-pack-status="${pack.id}"]`);
      const setStatus = (msg: string) => {
        packStatusMap.set(pack.id, msg);
        if (statusNode) statusNode.textContent = msg;
      };
      if (!getSamplesCdnBaseUrl()) {
        const msg = 'Sample CDN URL is not configured. Set VITE_SAMPLES_CDN_URL or paste your public R2 URL above.';
        setStatus(msg);
        getPlayerBridge()?.notify(msg, 'error', 4500);
        return;
      }
      btn.disabled = true;
      setStatus('Fetching manifest…');
      try {
        const { audioContext, instrumentManager } = audioEngine.nodes();
        const loaded = await loadRemoteStudioPack(audioContext, pack, (prog) => {
          if (prog.stage === 'downloading') setStatus(`Downloading ${prog.loaded + 1}/${prog.total}…`);
          else if (prog.stage === 'decoding') setStatus(`Decoding ${prog.loaded}/${prog.total}…`);
        });
        instrumentManager.registerInstrument(loaded.instrument);
        loadedCustomInstruments = [...loadedCustomInstruments.filter((c) => c.name !== loaded.name), { name: loaded.name, zones: loaded.zoneCount }];
        eventBus.emit('instruments:changed');
        setStatus(`Loaded as ${loaded.name} (${loaded.zoneCount}z)`);
        getPlayerBridge()?.notify(`Loaded sample pack "${loaded.name}" (${loaded.zoneCount} zones)`, 'success', 3500);
        renderMixerModal();
        const details = modalEl?.querySelector<HTMLDetailsElement>('[data-role="r2-packs-details"]');
        if (details) details.open = true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Pack load failed.';
        setStatus(msg);
        getPlayerBridge()?.notify(msg, 'error', 4500);
        btn.disabled = false;
      }
    });
  });
}

export function toggleStudioMixer(force?: boolean): void {
  const open = force ?? !modalEl;
  if (!open) {
    unbindModalStack?.();
    unbindModalStack = null;
    unsubMeter?.();
    unsubMeter = null;
    modalEl?.remove();
    modalEl = null;
    return;
  }
  if (!pendingMixSnapshotStr) {
    adoptMixFromActiveModule();
  }

  let created = false;
  if (!modalEl) {
    modalEl = document.createElement('div');
    modalEl.className = 'rmt-modal-backdrop open';
    modalEl.addEventListener('click', (e) => {
      if (e.target === modalEl || (e.target as HTMLElement).closest('[data-close]')) toggleStudioMixer(false);
    });
    document.body.appendChild(modalEl);
    created = true;
  }
  renderMixerModal();
  if (created || !unbindModalStack) {
    unbindModalStack?.();
    unbindModalStack = bindModalStack(modalEl, () => toggleStudioMixer(false));
  }
  unsubMeter?.();
  unsubMeter = onDspMeter(({ peak, rms }) => {
    const fill = modalEl?.querySelector<HTMLElement>('[data-role="meter-fill"]');
    const txt = modalEl?.querySelector<HTMLElement>('[data-role="lufs-readout"]');
    if (fill) fill.style.width = `${Math.min(100, Math.round(peak * 105))}%`;
    if (txt) {
      const rmsDb = rms > 1e-6 ? (20 * Math.log10(rms)).toFixed(1) : '−∞';
      txt.textContent = `${rmsDb} dB RMS`;
    }
  });
}

export function initStudioAudioAndMixer(): void {
  if (initialized) return;
  initialized = true;
  try {
    const { audioContext, instrumentManager, generalVolumeGainNode } = audioEngine.nodes();
    for (const [name, prog, art, period, bright] of BUILTIN_STUDIO_INSTRUMENTS) {
      instrumentManager.registerInstrument(
        new StudioDspInstrument(audioContext, name, prog, art, () => getOrCreateChannel(name), period, bright, {
          destination: generalVolumeGainNode,
          isChannelAudible: () => isChannelAudible(name),
          onWorkletReady: () => pushMixToWorklet(mixState, sympatheticAmount),
        }),
      );
    }
    audioEngine.setChannelMixProvider((inst) => {
      const ch = getChannelMixSnapshot(inst);
      return {
        audible: isChannelAudible(inst),
        gain: ch.gain ?? 1,
        pan: ch.pan ?? 0,
        isStudioDsp: isStudioDspInstrument(inst),
      };
    });
    eventBus.emit('instruments:changed');
    // Warm up the Rust AudioWorklet gently after the first user gesture unlocks audio.
    const warm = () => {
      void ensureDspWorklet(audioContext, generalVolumeGainNode).then((n) => {
        if (n) pushMixToWorklet(mixState, sympatheticAmount);
      });
    };
    window.addEventListener('pointerdown', warm, { once: true });
  } catch (e) {
    console.warn('[studio-mixer] Instrument registration skipped:', e);
  }

  setBeforeHistoryAction(flushPendingMixSnapshot);
  adoptMixFromActiveModule();
  onPlayerBridgeReady(() => adoptMixFromActiveModule());
  eventBus.on('score:mutated', ({ reason }) => {
    if (reason !== 'mix:panel' && reason !== 'mix') adoptMixFromActiveModule(reason);
  });
  eventBus.on('history:restored', () => adoptMixFromActiveModule());
  eventBus.on('mixer:toggle', (opts) => toggleStudioMixer(opts?.open));
  document.addEventListener('keydown', (e) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable) return;
    if ((e.key === 'm' || e.key === 'M') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      toggleStudioMixer();
    }
  }, true);
}
