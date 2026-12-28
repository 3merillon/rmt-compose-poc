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
  MAX_LOCAL_SF2_BYTES,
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

const BUILTIN_ACOUSTIC_INSTRUMENTS: ReadonlyArray<readonly [string, string, string]> = [
  ['piano', 'Upright Piano (Sampled)', '14 VSCO-2 CC0 zones · damper physics'],
  ['violin', 'Solo Violin (Sampled)', '15 looped CC0 zones · legato bow slurs'],
  ['vibraphone', 'Vibraphone', 'Inharmonic bar overtones · pitch-scaled ring'],
  ['fm-epiano', 'FM Electric Piano', 'Dyno tine bell + warm bark'],
  ['harmonium', 'Reed Harmonium', 'Rich odd/even free-reed chorus'],
  ['sine-wave', 'Pure Sine Reference', 'Zero-overtone tuning & beating reference'],
];

export function isStudioDspInstrument(name: string): boolean {
  return typeof name === 'string' && STUDIO_DSP_INSTRUMENT_SET.has(name.trim().toLowerCase());
}

function createDefaultChannelState(): ChannelMixState {
  return {
    gain: 1,
    mute: false,
    solo: false,
    pan: 0,
    reverbSend: 0.45,
    delaySend: 0.45,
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
let meterPollTimer: ReturnType<typeof setInterval> | null = null;
let lastDspPeak = 0;
let lastDspRms = 0;
let suppressDefaultInstBaseClear = false;
let initialized = false;
let activeInstrumentsEpoch = 0;
let activeInstrumentsCache: {
  mod: object | null;
  evalRev: number;
  defaultInst: string;
  epoch: number;
  list: string[];
} | null = null;

function invalidateActiveInstrumentsCache(): void {
  activeInstrumentsEpoch++;
  activeInstrumentsCache = null;
}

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
    reverbSend: finiteClamp(ch.reverbSend, 0, 1, 0.45),
    delaySend: finiteClamp(ch.delaySend, 0, 1, 0.45),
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

function hasAnySoloConfigured(): boolean {
  const channels = mixState.channels;
  if (!channels) return false;
  for (const key of Object.keys(channels)) {
    if (channels[key]?.solo) return true;
  }
  return false;
}

function isChannelAudible(name: string): boolean {
  const ch = getChannelMixSnapshot(name);
  if (ch.mute) return false;
  if (!hasAnySoloConfigured()) return true;
  if (ch.solo) return true;
  const active = activeScoreInstruments();
  const anySolo = active.some((inst) => Boolean(getChannelMixSnapshot(inst).solo));
  return !anySolo;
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
  const mod = getPlayerBridge()?.getModule();
  const baseHz = Number(mod?.baseNote?.getVariable('frequency')?.valueOf());
  const root = Number.isFinite(baseHz) && baseHz >= 55 && baseHz <= 1046 ? baseHz : 263;
  const ratios = [1, 5 / 4, 3 / 2];
  const freqs = ratios.map((r) => root * r);
  if (isStudioDspInstrument(name)) {
    const node = await ensureDspWorklet(audioContext, generalVolumeGainNode);
    if (node) pushMixToWorklet(mixState, sympatheticAmount);
  } else if (typeof inst.prepare === 'function') {
    await inst.prepare(freqs);
  }
  const targetBus = isStudioDspInstrument(name) ? generalVolumeGainNode : audioEngine.graph.getBus(name);
  const now = audioContext.currentTime + 0.02;
  ratios.forEach((r, idx) => {
    const t0 = now + idx * 0.09;
    const dur = 0.75;
    const voice = inst.createOscillator(root * r);
    const gain = audioContext.createGain();
    gain.gain.value = 0;
    inst.applyEnvelope(gain, t0, dur, 0.18, null, root * r);
    const len = typeof inst.voiceLength === 'function' ? inst.voiceLength(dur, null, root * r) : dur + 0.3;
    voice.connect(gain);
    gain.connect(targetBus);
    voice.start(t0);
    voice.stop(t0 + len);
    setTimeout(() => {
      try { voice.disconnect(); } catch {}
      try { gain.disconnect(); } catch {}
    }, Math.ceil((t0 - audioContext.currentTime + len + 0.15) * 1000));
  });
}

function warmSampleInstrumentZones(name: string): void {
  try {
    const inst = audioEngine.nodes().instrumentManager.getInstrument(name) as { preloadCoreZones?: () => Promise<void> } | null;
    if (inst && typeof inst.preloadCoreZones === 'function') void inst.preloadCoreZones();
  } catch {}
}

function applyInstrumentToPiece(name: string, forceAllNotes = false): void {
  const bridge = getPlayerBridge();
  if (bridge?.getSandboxState?.()) {
    bridge.notify(SANDBOX_MIX_READONLY_MSG, 'info', 2600);
    return;
  }
  warmSampleInstrumentZones(name);
  const mod = bridge?.getModule();
  suppressDefaultInstBaseClear = true;
  try {
    settingsStore.set('audio.defaultInstrument', name);
  } finally {
    suppressDefaultInstBaseClear = false;
  }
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
    // Clear any BaseNote instrument override so the score cleanly tracks Settings → Audio → Default instrument.
    if (mod.baseNote?.properties.instrument != null) {
      mod.baseNote.properties.instrument = null;
      changedIds.push(0);
    }
    if (forceAllNotes || distinctPinned.size <= 1) {
      for (const p of pinnedNotes) {
        mod.notes[p.id].properties.instrument = null;
        changedIds.push(p.id);
      }
    } else if (distinctPinned.size > 1) {
      preservedMultiVoice = true;
    }
    if (changedIds.length > 0) {
      bridge?.commitScoreChange(`Use instrument ${name}`, changedIds);
    } else {
      eventBus.emit('score:mutated', { reason: 'instrument' });
    }
  }
  bridge?.notify(
    preservedMultiVoice
      ? `Default instrument set to "${name}" (kept multi-voice parts — click "All Voices" on ${name} to override every part).`
      : `Active instrument set to "${name}"`,
    'success',
    preservedMultiVoice ? 4200 : 2500,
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
  invalidateActiveInstrumentsCache();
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
    audioEngine.applyStudioMix(mixState, isChannelAudible);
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
      audioEngine.applyStudioMix(mixState, isChannelAudible);
      if (modalEl) renderMixerModal();
      return;
    }
  }

  const mod = getPlayerBridge()?.getModule();
  const savedMix = (mod as unknown as { mix?: ScoreMixState } | null)?.mix;
  mixState = mergeSanitizedMix(savedMix);
  sympatheticAmount = finiteClamp(mixState.sympatheticAmount, 0, 0.14, 0.045);
  pushMixToWorklet(mixState, sympatheticAmount);
  audioEngine.applyStudioMix(mixState, isChannelAudible);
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
  audioEngine.applyStudioMix(mixState, isChannelAudible);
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
  const mod = getPlayerBridge()?.getModule() ?? null;
  const defaultInst = String(settingsStore.get('audio.defaultInstrument') || 'piano').trim().toLowerCase();
  const evalRev = mod ? (mod as unknown as { _evaluationRevision?: number })._evaluationRevision ?? -1 : -1;
  if (
    activeInstrumentsCache &&
    activeInstrumentsCache.mod === mod &&
    activeInstrumentsCache.evalRev === evalRev &&
    activeInstrumentsCache.defaultInst === defaultInst &&
    activeInstrumentsCache.epoch === activeInstrumentsEpoch
  ) {
    return activeInstrumentsCache.list;
  }
  const set = new Set<string>();
  if (mod) {
    const memo = new Map<number, string>();
    for (const key of Object.keys(mod.notes)) {
      const id = Number(key);
      if (id === 0) continue;
      const n = mod.notes[id];
      if (isMeasureNote(n) || !n.hasExpression('frequency')) continue;
      const inst = (mod.findInstrument(n, memo) || 'sine-wave').trim().toLowerCase();
      set.add(!inst || isForbiddenObjectKey(inst) ? 'sine-wave' : inst);
    }
  }
  if (set.size === 0) {
    const fallback = (mod?.baseNote?.properties.instrument || defaultInst || 'piano').trim().toLowerCase();
    set.add(!fallback || isForbiddenObjectKey(fallback) ? 'piano' : fallback);
  }
  const list = [...set].sort();
  activeInstrumentsCache = { mod, evalRev, defaultInst, epoch: activeInstrumentsEpoch, list };
  return list;
}

function hasMultiVoiceOverrides(): boolean {
  const mod = getPlayerBridge()?.getModule();
  if (!mod) return false;
  const distinct = new Set<string>();
  for (const key of Object.keys(mod.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const inst = mod.notes[id]?.properties.instrument;
    if (typeof inst === 'string' && inst) distinct.add(inst.trim().toLowerCase());
  }
  return distinct.size > 1;
}

function renderMixerModal(): void {
  if (!modalEl) return;
  const inSandbox = isInSandbox();
  const disAttr = inSandbox ? 'disabled' : '';
  const channels = activeScoreInstruments();
  const multiVoice = hasMultiVoiceOverrides();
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
      ? 'Sampled & WebAudio Engine active (offline bounce uses Rust WASM)'
      : 'Live Sampled + WebAudio Mix active (Rust DSP ready)';
  const bounceSubtitle = hasNonDsp
    ? 'Bit-deterministic faster-than-real-time stereo render or multi-track ZIP stems. Non-DSP instruments bounce using their closest built-in Studio DSP voice.'
    : 'Bit-deterministic faster-than-real-time stereo render or multi-track ZIP stems.';
  const activePieceInst = channels.length === 1 ? channels[0] : String(settingsStore.get('audio.defaultInstrument') ?? '').toLowerCase();

  modalEl.innerHTML = `
    <section class="rmt-modal-card xl" role="dialog" aria-modal="true" aria-label="Studio Mixer and Offline Bounce">
      <div class="rmt-modal-head">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <h3>Studio Mixer &amp; Audio Engine</h3>
          <span class="rmt-drift-pill ok">${escapeHtml(statusLabel)}</span>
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
          <label class="rmt-field"><span>Acoustic Space (IR / FDN)</span>
            <select data-m="irPreset" ${disAttr}>
              ${['chamber', 'studio', 'recital', 'hall', 'cathedral', 'plate'].map((p) => `<option value="${p}" ${(mixState.irPreset ?? 'hall') === p ? 'selected' : ''}>${p}</option>`).join('')}
            </select>
          </label>
          <label class="rmt-field"><span data-readout="reverbWet">Reverb Wet (${Math.round(reverbWet * 100)}%)</span>
            <input type="range" min="0" max="0.85" step="0.01" value="${reverbWet}" data-m="reverbWet" ${disAttr}>
          </label>
          <label class="rmt-field"><span data-readout="delayWet">Stereo Delay (${Math.round(delayWet * 100)}%)</span>
            <input type="range" min="0" max="0.65" step="0.01" value="${delayWet}" data-m="delayWet" ${disAttr}>
          </label>
          <label class="rmt-field"><span data-readout="symp">Sympathetic DSP (${Math.round(safeSymp * 1000) / 10}%)</span>
            <input type="range" min="0" max="0.14" step="0.005" value="${safeSymp}" data-m="symp" ${disAttr}>
          </label>
        </div>

        <div class="rmt-mixer-strips">
          ${channels.map((name) => {
            const ch = getOrCreateChannel(name);
            const isDsp = isStudioDspInstrument(name);
            const chGain = finiteClamp(ch.gain, 0, inSandbox ? SANDBOX_MAX_CHANNEL_GAIN : 2, 1);
            const chPan = finiteClamp(ch.pan, -1, 1, 0);
            const chRevSend = finiteClamp(ch.reverbSend, 0, 1, 0.45);
            const chDlySend = finiteClamp(ch.delaySend, 0, 1, 0.45);
            return `
              <div class="rmt-strip" data-ch="${escapeHtml(name)}">
                <div class="rmt-strip-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
                <div style="display:flex;gap:4px">
                  <button type="button" class="rmt-ms-btn mute ${ch.mute ? 'active' : ''}" data-cact="mute" ${disAttr}>M</button>
                  <button type="button" class="rmt-ms-btn solo ${ch.solo ? 'active' : ''}" data-cact="solo" ${disAttr}>S</button>
                  ${isDsp ? `<button type="button" class="rmt-ms-btn" data-cact="purity" title="Toggle locked pure intonation vs expressive vibrato" ${disAttr}>${ch.purityMode === 'expressive' ? 'Expr' : 'Pure'}</button>` : ''}
                </div>
                <label class="rmt-strip-row"><span>Gain</span><span data-creadout="gain">${Math.round(chGain * 100)}%</span></label>
                <input type="range" min="0" max="1.6" step="0.02" value="${chGain}" data-cfield="gain" ${disAttr}>
                <label class="rmt-strip-row"><span>Pan</span><span data-creadout="pan">${chPan.toFixed(2)}</span></label>
                <input type="range" min="-1" max="1" step="0.02" value="${chPan}" data-cfield="pan" ${disAttr}>
                <label class="rmt-strip-row"><span>Reverb</span><span data-creadout="reverbSend">${Math.round(chRevSend * 100)}%</span></label>
                <input type="range" min="0" max="1" step="0.02" value="${chRevSend}" data-cfield="reverbSend" ${disAttr}>
                <label class="rmt-strip-row"><span>Delay</span><span data-creadout="delaySend">${Math.round(chDlySend * 100)}%</span></label>
                <input type="range" min="0" max="1" step="0.02" value="${chDlySend}" data-cfield="delaySend" ${disAttr}>
                <div class="rmt-lib-foot-muted" style="font-size:9.5px;margin-top:2px">${isDsp ? 'Rust DSP Worklet' : (name === 'piano' || name === 'violin' ? 'Multisampled CC0' : 'WebAudio Live Bus')}</div>
              </div>
            `;
          }).join('')}
          <div class="rmt-strip master">
            <div class="rmt-strip-name">Master Bus</div>
            <label class="rmt-strip-row"><span>Tilt EQ</span><span data-readout="masterTiltDb">${masterTiltDb.toFixed(1)} dB</span></label>
            <input type="range" min="-6" max="6" step="0.2" value="${masterTiltDb}" data-m="masterTiltDb" ${disAttr}>
            <label class="rmt-strip-row"><span>Ceiling</span><span data-readout="masterCeilingDb">${masterCeilingDb.toFixed(1)} dBTP</span></label>
            <input type="range" min="-12" max="-0.1" step="0.1" value="${masterCeilingDb}" data-m="masterCeilingDb" ${disAttr}>
            <div class="rmt-strip-row"><span>Output</span><span data-role="lufs-readout">−∞ dB RMS</span></div>
            <div class="rmt-meter-bar"><div class="rmt-meter-fill" data-role="meter-fill"></div></div>
            <button type="button" class="rmt-btn-sec" data-act="init-dsp" style="margin-top:4px">${status === 'ready' ? 'Rust DSP Active' : 'Activate Rust DSP'}</button>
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

        <div class="rmt-preflight-box" style="display:flex;flex-direction:column;gap:10px">
          <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
            <div>
              <strong>Sampled Acoustic Instruments, Core Voices &amp; Local SF2 / SFZ Sampler (Ready Offline)</strong>
              <div class="rmt-lib-foot-muted">Bundled VSCO-2 CC0 acoustic multisamples (<code>piano</code>, <code>violin</code>) decode locally with zero deployment or CDN needed. Preview with <strong>▶</strong> or click <strong>Use</strong> to switch your piece.</div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="rmt-btn-sec" data-act="load-sf2">Load Local .sf2…</button>
              <button type="button" class="rmt-btn-sec" data-act="load-sfz">Load Local .sfz Folder…</button>
              <input type="file" accept=".sf2" data-role="sf2-input" style="display:none">
              <input type="file" webkitdirectory multiple data-role="sfz-input" style="display:none">
            </div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(225px,1fr));gap:6px">
            ${BUILTIN_ACOUSTIC_INSTRUMENTS.map(([id, label, sub]) => {
              const isCur = activePieceInst === id;
              return `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:8px;background:var(--v3-surface-3);border:1px solid ${isCur ? 'var(--v3-accent)' : 'var(--v3-border)'}">
                  <div style="min-width:0">
                    <div style="font-size:11.5px;font-weight:700;color:var(--v3-text)">${escapeHtml(label)}</div>
                    <div style="font-size:10px;color:var(--v3-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(sub)}"><code>${escapeHtml(id)}</code> · ${escapeHtml(sub)}</div>
                  </div>
                  <div style="display:flex;gap:4px;flex-shrink:0">
                    <button type="button" class="rmt-btn-sec rmt-btn-xs" data-preview-inst="${escapeHtml(id)}" title="Preview pure 4:5:6 major triad on ${escapeHtml(id)}">▶</button>
                    <button type="button" class="${isCur && !multiVoice ? 'rmt-btn-accent' : 'rmt-btn-sec'} rmt-btn-xs" data-use-inst="${escapeHtml(id)}" title="Set ${escapeHtml(id)} as active default instrument" ${disAttr}>${isCur && !multiVoice ? 'Active' : 'Use'}</button>
                    ${multiVoice ? `<button type="button" class="rmt-btn-sec rmt-btn-xs" data-use-all-inst="${escapeHtml(id)}" title="Override all voice parts in this score with ${escapeHtml(id)}" ${disAttr}>All</button>` : ''}
                  </div>
                </div>
              `;
            }).join('')}
            ${loadedCustomInstruments.map((c) => {
              const isCur = activePieceInst === c.name;
              return `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:8px;background:var(--v3-surface-3);border:1px solid ${isCur ? 'var(--v3-accent)' : 'var(--v3-border)'}">
                  <div style="min-width:0">
                    <div style="font-size:11.5px;font-weight:700;color:var(--v3-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(c.name)}</div>
                    <code style="font-size:10px;color:var(--v3-muted)">${c.zones} microtonal zones</code>
                  </div>
                  <div style="display:flex;gap:4px;flex-shrink:0">
                    <button type="button" class="rmt-btn-sec rmt-btn-xs" data-preview-inst="${escapeHtml(c.name)}">▶</button>
                    <button type="button" class="${isCur && !multiVoice ? 'rmt-btn-accent' : 'rmt-btn-sec'} rmt-btn-xs" data-use-inst="${escapeHtml(c.name)}" ${disAttr}>${isCur && !multiVoice ? 'Active' : 'Use'}</button>
                    ${multiVoice ? `<button type="button" class="rmt-btn-sec rmt-btn-xs" data-use-all-inst="${escapeHtml(c.name)}" title="Override all voice parts with ${escapeHtml(c.name)}" ${disAttr}>All</button>` : ''}
                  </div>
                </div>
              `;
            }).join('')}
          </div>

          <div style="border-top:1px solid var(--v3-border);padding-top:8px">
            <div style="font-size:11px;font-weight:700;color:var(--v3-muted);margin-bottom:6px;text-transform:uppercase;letter-spacing:0.04em">Pure-Ratio Studio Synth Engines (Rust <code>rmt_dsp.wasm</code> AudioWorklet)</div>
            <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(225px,1fr));gap:6px">
              ${BUILTIN_STUDIO_INSTRUMENTS.map(([id, , , , , label]) => {
                const isCur = activePieceInst === id;
                const synthLabel = id === 'studio-grand' ? 'Modal Grand (DSP Synth)' : `${label} (DSP)`;
                return `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:8px;background:var(--v3-surface-2);border:1px solid ${isCur ? 'var(--v3-accent)' : 'var(--v3-border)'}">
                    <div style="min-width:0">
                      <div style="font-size:11.5px;font-weight:700;color:var(--v3-text)">${escapeHtml(synthLabel)}</div>
                      <code style="font-size:10px;color:var(--v3-muted)">${escapeHtml(id)}</code>
                    </div>
                    <div style="display:flex;gap:4px;flex-shrink:0">
                      <button type="button" class="rmt-btn-sec rmt-btn-xs" data-preview-inst="${escapeHtml(id)}" title="Preview pure major triad on ${escapeHtml(id)}">▶</button>
                      <button type="button" class="${isCur && !multiVoice ? 'rmt-btn-accent' : 'rmt-btn-sec'} rmt-btn-xs" data-use-inst="${escapeHtml(id)}" title="Set ${escapeHtml(id)} as active instrument for this piece" ${disAttr}>${isCur && !multiVoice ? 'Active' : 'Use'}</button>
                      ${multiVoice ? `<button type="button" class="rmt-btn-sec rmt-btn-xs" data-use-all-inst="${escapeHtml(id)}" title="Override all voice parts with ${escapeHtml(id)}" ${disAttr}>All</button>` : ''}
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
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
        const ro = modalEl?.querySelector<HTMLElement>('[data-readout="symp"]');
        if (ro) ro.textContent = `Sympathetic DSP (${Math.round(sympatheticAmount * 1000) / 10}%)`;
      } else if (key === 'irPreset') {
        const presetVal = (el as HTMLSelectElement).value;
        if (ALLOWED_IR_PRESETS.has(presetVal)) {
          mixState.irPreset = presetVal as ScoreMixState['irPreset'];
        }
      } else if (key === 'reverbWet') {
        mixState.reverbWet = finiteClamp(rawVal, 0, 1, 0.25);
        const ro = modalEl?.querySelector<HTMLElement>('[data-readout="reverbWet"]');
        if (ro) ro.textContent = `Reverb Wet (${Math.round(mixState.reverbWet * 100)}%)`;
      } else if (key === 'delayWet') {
        mixState.delayWet = finiteClamp(rawVal, 0, 1, 0);
        const ro = modalEl?.querySelector<HTMLElement>('[data-readout="delayWet"]');
        if (ro) ro.textContent = `Stereo Delay (${Math.round(mixState.delayWet * 100)}%)`;
        if (mixState.delayWet > 0 && !mixState.delayTimeSec) {
          mixState.delayTimeSec = 0.32;
          mixState.delayFeedback = 0.30;
        }
      } else if (key === 'masterTiltDb') {
        mixState.masterTiltDb = finiteClamp(rawVal, -6, 6, 0);
        const ro = modalEl?.querySelector<HTMLElement>('[data-readout="masterTiltDb"]');
        if (ro) ro.textContent = `${mixState.masterTiltDb.toFixed(1)} dB`;
      } else if (key === 'masterCeilingDb') {
        mixState.masterCeilingDb = finiteClamp(rawVal, -12, -0.1, -1.0);
        const ro = modalEl?.querySelector<HTMLElement>('[data-readout="masterCeilingDb"]');
        if (ro) ro.textContent = `${mixState.masterCeilingDb.toFixed(1)} dBTP`;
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
        if (field === 'gain') {
          ch.gain = finiteClamp(inp.value, 0, 2, 1);
          const ro = strip.querySelector<HTMLElement>('[data-creadout="gain"]');
          if (ro) ro.textContent = `${Math.round(ch.gain * 100)}%`;
        } else if (field === 'pan') {
          ch.pan = finiteClamp(inp.value, -1, 1, 0);
          const ro = strip.querySelector<HTMLElement>('[data-creadout="pan"]');
          if (ro) ro.textContent = ch.pan.toFixed(2);
        } else if (field === 'reverbSend') {
          ch.reverbSend = finiteClamp(inp.value, 0, 1, 0.45);
          const ro = strip.querySelector<HTMLElement>('[data-creadout="reverbSend"]');
          if (ro) ro.textContent = `${Math.round(ch.reverbSend * 100)}%`;
        } else if (field === 'delaySend') {
          ch.delaySend = finiteClamp(inp.value, 0, 1, 0.45);
          const ro = strip.querySelector<HTMLElement>('[data-creadout="delaySend"]');
          if (ro) ro.textContent = `${Math.round(ch.delaySend * 100)}%`;
        }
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
    if (file.size > MAX_LOCAL_SF2_BYTES) {
      getPlayerBridge()?.notify(`SF2 file exceeds the ${Math.round(MAX_LOCAL_SF2_BYTES / (1024 * 1024))} MiB size limit.`, 'error');
      return;
    }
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
      applyInstrumentToPiece(btn.dataset.useInst!, false);
    });
  });
  modalEl.querySelectorAll<HTMLButtonElement>('[data-use-all-inst]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyInstrumentToPiece(btn.dataset.useAllInst!, true);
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
    if (meterPollTimer !== null) {
      clearInterval(meterPollTimer);
      meterPollTimer = null;
    }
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
  const paintMeter = (peak: number, rms: number) => {
    const fill = modalEl?.querySelector<HTMLElement>('[data-role="meter-fill"]');
    const txt = modalEl?.querySelector<HTMLElement>('[data-role="lufs-readout"]');
    if (fill) fill.style.width = `${Math.min(100, Math.round(peak * 105))}%`;
    if (txt) {
      const rmsDb = rms > 1e-5 ? (20 * Math.log10(rms)).toFixed(1) : '−∞';
      txt.textContent = `${rmsDb} dB RMS`;
    }
  };
  unsubMeter?.();
  unsubMeter = onDspMeter(({ peak, rms }) => {
    lastDspPeak = peak;
    lastDspRms = rms;
  });
  if (meterPollTimer !== null) clearInterval(meterPollTimer);
  meterPollTimer = setInterval(() => {
    const graphLevel = audioEngine.readMasterLevel();
    const peak = Math.max(graphLevel.peak, lastDspPeak);
    const rms = Math.max(graphLevel.rms, lastDspRms);
    lastDspPeak *= 0.72;
    lastDspRms *= 0.72;
    paintMeter(peak, rms);
  }, 75);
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
    // Warm up sampled piano/violin core zones and the Rust AudioWorklet after the first user gesture unlocks audio.
    const warm = () => {
      warmSampleInstrumentZones('piano');
      warmSampleInstrumentZones('violin');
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
  settingsStore.subscribe(({ path }) => {
    if (!path || path === '' || path === 'audio.defaultInstrument') {
      invalidateActiveInstrumentsCache();
      const cur = String(settingsStore.get('audio.defaultInstrument') || 'piano');
      warmSampleInstrumentZones(cur);
      if (path === 'audio.defaultInstrument' && !suppressDefaultInstBaseClear && !isInSandbox()) {
        const bridge = getPlayerBridge();
        const mod = bridge?.getModule();
        if (mod && mod.baseNote?.properties.instrument != null) {
          mod.baseNote.properties.instrument = null;
          bridge?.commitScoreChange(`Default instrument ${cur}`, [0]);
        }
      }
      audioEngine.applyStudioMix(mixState, isChannelAudible);
      if (modalEl) renderMixerModal();
    }
  });
  eventBus.on('score:mutated', ({ reason }) => {
    invalidateActiveInstrumentsCache();
    if (reason !== 'mix:panel' && reason !== 'mix') adoptMixFromActiveModule(reason);
  });
  eventBus.on('history:restored', () => {
    invalidateActiveInstrumentsCache();
    adoptMixFromActiveModule();
  });
  eventBus.on('instruments:changed', () => invalidateActiveInstrumentsCache());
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
