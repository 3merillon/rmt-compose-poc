/**
 * Host runtime for the Rust `rmt_dsp.wasm` engine across BOTH:
 *   1. Live real-time `AudioWorkletProcessor` (`/worklets/rmt-dsp-processor.js`)
 *      backing 6 studio pure-pitch instruments registered inside InstrumentManager
 *      (with automatic Web Audio fallback if AudioWorklet is unavailable).
 *   2. Deterministic faster-than-real-time offline rendering (exact same WASM binary!)
 *      producing master stereo WAV (16/24/32-bit float) and per-instrument ZIP stems.
 */
import { applyVoiceEnvelope, envelopeLength, envelopeTimes, makeVoice, type Envelope, type Instrument, type NoteShape, type Voice } from '../instruments/instrument-manager.ts';
import type { Module } from '../module.ts';
import type { ChannelMixState, ScoreFields, ScoreMixState } from '../model-types.ts';
import { isMeasureNote } from '../note.ts';
import { finiteClamp, isForbiddenObjectKey } from './mix-sanitize.ts';
import { encodeStereoWav, normalizeStereo, wrapLoopTail, type WavBitDepth } from './wav-encoder.ts';
import { buildZipArchive } from './zip-store.ts';
import * as X from '../value/exact.ts';

const MAX_BOUNCE_EVENTS = 50_000;
const MAX_STEM_INSTRUMENTS = 24;
const MAX_TOTAL_BOUNCE_BYTES = 256 * 1024 * 1024;
const MAX_BOUNCE_SEC = 600;

export const BUILTIN_STUDIO_INSTRUMENTS: ReadonlyArray<readonly [string, number, string, number, number, string]> = [
  ['studio-grand', 0, 'struck', 2.0, 0.78, 'Grand Piano'],
  ['studio-va-lead', 1, 'sustained', 2.0, 0.75, 'Analog Lead'],
  ['studio-tz-fm', 2, 'struck', 2.0, 0.82, 'Through-Zero FM'],
  ['studio-pipe-organ', 3, 'sustained', 2.0, 0.72, 'Pipe Organ'],
  ['studio-spectral-bp', 4, 'sustained', 3.0, 0.76, 'Bohlen-Pierce'],
  ['studio-plucked-wg', 5, 'struck', 2.0, 0.75, 'Plucked String'],
];

export interface RmtDspWasmExports {
  memory: WebAssembly.Memory;
  dsp_init: (sr: number) => void;
  dsp_set_space: (preset: number, wet: number) => void;
  dsp_set_delay: (timeSec: number, feedback: number, wet: number) => void;
  dsp_set_master: (gain: number, tiltDb: number, ceiling: number, symAmount: number) => void;
  dsp_note_on: (
    id: number, program: number, freq: number, gain: number, pan: number,
    brightness: number, attackSec: number, releaseSec: number, revSend: number,
    dlySend: number, vibDepthCents: number, vibRateHz: number, spectralPeriod: number,
  ) => void;
  dsp_note_off: (id: number) => void;
  dsp_panic: () => void;
  dsp_render: (frames: number) => void;
  dsp_out_l_ptr: () => number;
  dsp_out_r_ptr: () => number;
  dsp_meter_peak: () => number;
  dsp_meter_rms: () => number;
}

export const SPACE_PRESET_IDS: Record<string, number> = {
  chamber: 0,
  studio: 1,
  recital: 2,
  hall: 3,
  cathedral: 4,
  plate: 5,
  algorithmic: 2,
};

function resolveSpacePresetId(key: string | undefined, fallback = 3): number {
  if (typeof key === 'string' && Object.hasOwn(SPACE_PRESET_IDS, key)) {
    return SPACE_PRESET_IDS[key];
  }
  return fallback;
}

function getSafeChannel(channels: Record<string, ChannelMixState> | undefined, key: string): ChannelMixState | undefined {
  if (!channels || isForbiddenObjectKey(key) || !Object.hasOwn(channels, key)) return undefined;
  return channels[key];
}

export function programForInstrument(name: string): { program: number; spectralPeriod: number; defaultBrightness: number } {
  const k = name.toLowerCase();
  if (k === 'studio-grand' || k === 'piano') return { program: 0, spectralPeriod: 2, defaultBrightness: 0.78 };
  if (k === 'studio-va-lead' || k === 'sawtooth-wave' || k === 'square-wave') return { program: 1, spectralPeriod: 2, defaultBrightness: 0.75 };
  if (k === 'studio-tz-fm' || k === 'fm-epiano' || k === 'vibraphone') return { program: 2, spectralPeriod: 2, defaultBrightness: 0.82 };
  if (k === 'studio-pipe-organ' || k === 'organ' || k === 'harmonium' || k === 'harmonium-soft' || k === 'soft-harmonium') return { program: 3, spectralPeriod: 2, defaultBrightness: 0.72 };
  if (k === 'studio-spectral-bp') return { program: 4, spectralPeriod: 3, defaultBrightness: 0.76 };
  if (k === 'studio-plucked-wg' || k === 'violin') return { program: 5, spectralPeriod: 2, defaultBrightness: 0.75 };
  return { program: 0, spectralPeriod: 2, defaultBrightness: 0.25 }; // clean mellow sine-leaning default
}

let cachedWasmBytes: ArrayBuffer | null = null;
let workletNode: AudioWorkletNode | null = null;
let workletInitPromise: Promise<AudioWorkletNode | null> | null = null;
let workletInitCtx: AudioContext | null = null;
let workletStatus: 'idle' | 'loading' | 'ready' | 'fallback' = 'idle';
let nextVoiceId = 1;
const meterListeners = new Set<(m: { peak: number; rms: number }) => void>();

export function getDspWorkletStatus() {
  return workletStatus;
}

export function onDspMeter(fn: (m: { peak: number; rms: number }) => void): () => void {
  meterListeners.add(fn);
  return () => meterListeners.delete(fn);
}

export async function fetchDspWasmBytes(url = '/wasm/rmt_dsp.wasm'): Promise<ArrayBuffer> {
  if (cachedWasmBytes) return cachedWasmBytes.slice(0);
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to fetch ${url} (${resp.status})`);
  cachedWasmBytes = await resp.arrayBuffer();
  return cachedWasmBytes.slice(0);
}

export async function ensureDspWorklet(ctx: AudioContext, destination: AudioNode): Promise<AudioWorkletNode | null> {
  if (workletNode && workletNode.context !== ctx) {
    try { workletNode.disconnect(); } catch {}
    workletNode = null;
    workletStatus = 'idle';
  }
  if (workletNode && workletStatus === 'ready') return workletNode;
  if (workletInitPromise && workletInitCtx === ctx) return workletInitPromise;
  if (workletStatus === 'fallback' || typeof ctx.audioWorklet === 'undefined') {
    workletStatus = 'fallback';
    return null;
  }
  workletStatus = 'loading';
  workletInitCtx = ctx;
  let promise: Promise<AudioWorkletNode | null> | null = null;
  promise = (async () => {
    try {
      const [wasmBytes] = await Promise.all([
        fetchDspWasmBytes(),
        ctx.audioWorklet.addModule('/worklets/rmt-dsp-processor.js'),
      ]);
      const node = new AudioWorkletNode(ctx, 'rmt-dsp-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: { wasmBytes },
      });
      node.port.onmessage = (e) => {
        const m = e.data;
        if (!m) return;
        if (m.type === 'meter') {
          for (const fn of meterListeners) fn({ peak: m.peak, rms: m.rms });
        } else if (m.type === 'error') {
          console.warn('[rmt-dsp] AudioWorklet error:', m.message);
          try { node.disconnect(); } catch {}
          if (workletNode === node) workletNode = null;
          workletStatus = 'fallback';
        }
      };
      node.connect(destination);
      workletNode = node;
      workletStatus = 'ready';
      return node;
    } catch (e) {
      console.warn('[rmt-dsp] Falling back to built-in Web Audio synthesis:', e);
      workletNode = null;
      workletStatus = 'fallback';
      return null;
    } finally {
      if (workletInitPromise === promise) {
        workletInitPromise = null;
        workletInitCtx = null;
      }
    }
  })();
  workletInitPromise = promise;
  return promise;
}

export function pushMixToWorklet(mix: ScoreMixState, sympathetic = 0.045): void {
  if (!workletNode) return;
  const presetIdx = resolveSpacePresetId(mix.irPreset, 3);
  workletNode.port.postMessage({ type: 'space', preset: presetIdx, wet: finiteClamp(mix.reverbWet, 0, 1, 0.25) });
  workletNode.port.postMessage({
    type: 'delay',
    timeSec: finiteClamp(mix.delayTimeSec, 0.02, 0.95, 0.32),
    feedback: finiteClamp(mix.delayFeedback, 0, 0.85, 0.28),
    wet: finiteClamp(mix.delayWet, 0, 1, 0),
  });
  const ceilDb = finiteClamp(mix.masterCeilingDb, -6, -0.1, -1.0);
  const ceil = Math.pow(10, ceilDb / 20);
  workletNode.port.postMessage({
    type: 'master',
    gain: 0.92,
    tiltDb: finiteClamp(mix.masterTiltDb, -6, 6, 0),
    ceiling: ceil,
    symAmount: finiteClamp(sympathetic, 0, 0.18, 0.045),
  });
}

export function panicDspWorklet(): void {
  workletNode?.port.postMessage({ type: 'panic' });
}

/** Instrument class wired into InstrumentManager routing directly to the live Rust AudioWorklet when ready, else pure Web Audio. */
export class StudioDspInstrument implements Instrument {
  name: string;
  type = 'dsp';
  articulation: string;
  private ctx: BaseAudioContext;
  private destination: AudioNode | null;
  private program: number;
  private spectralPeriod: number;
  private brightness: number;
  private getChannelMix: () => ChannelMixState;
  private isChannelAudible: () => boolean;
  private onWorkletReady?: () => void;
  private lastVoiceEnvelopeSetter: ((params: { peak: number; attack: number; release: number; off: number }) => void) | null = null;

  constructor(
    ctx: BaseAudioContext,
    name: string,
    program: number,
    articulation: string,
    getChannelMix: () => ChannelMixState,
    spectralPeriod = 2.0,
    brightness = 0.78,
    opts: { destination?: AudioNode; isChannelAudible?: () => boolean; onWorkletReady?: () => void } = {},
  ) {
    this.ctx = ctx;
    this.destination = opts.destination ?? null;
    this.name = name;
    this.program = program;
    this.articulation = articulation;
    this.getChannelMix = getChannelMix;
    this.isChannelAudible = opts.isChannelAudible ?? (() => !getChannelMix().mute);
    this.onWorkletReady = opts.onWorkletReady;
    this.spectralPeriod = spectralPeriod;
    this.brightness = brightness;
  }

  async prepare(): Promise<void> {
    if (this.ctx instanceof AudioContext && this.destination) {
      const node = await ensureDspWorklet(this.ctx, this.destination);
      if (node) this.onWorkletReady?.();
    }
  }

  getEnvelopeSettings(): Envelope {
    if (this.program === 0) return { attack: 0.003, t60: 2.8, release: 0.25 };
    if (this.program === 3) return { attack: 0.022, release: 0.09 };
    if (this.program === 5) return { attack: 0.002, t60: 2.2, release: 0.3 };
    return { attack: 0.008, decay: 0.3, sustain: 0.68, release: 0.2 };
  }

  createOscillator(frequency: number): Voice {
    this.lastVoiceEnvelopeSetter = null;
    // OfflineAudioContext or fallback path uses crisp pure-pitch harmonic Web Audio oscillators.
    if (!workletNode || workletNode.context !== this.ctx || workletStatus !== 'ready' || !(this.ctx instanceof AudioContext)) {
      const osc = this.ctx.createOscillator();
      osc.type = this.program === 1 ? 'sawtooth' : this.program === 3 ? 'triangle' : 'sine';
      osc.frequency.value = frequency;
      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = Math.min(this.ctx.sampleRate * 0.44, frequency * (2 + 7 * this.brightness));
      osc.connect(lp);
      return makeVoice([osc], lp, frequency);
    }
    const vid = nextVoiceId;
    nextVoiceId = ((nextVoiceId + 1) >>> 0) || 1;
    const ctx = this.ctx;
    const node = workletNode;
    const program = this.program;
    const brightness = this.brightness;
    const spectralPeriod = this.spectralPeriod;
    const isAudible = this.isChannelAudible;
    const ch = this.getChannelMix();
    const env = this.getEnvelopeSettings();
    let endTimer: ReturnType<typeof setTimeout> | null = null;
    let onendedCb: Voice['onended'] = null;
    let scheduledStart = 0;
    let onFrame = 0;
    let sentOn = false;
    let stopped = false;
    let hasInitialStop = false;
    let endedFired = false;
    let voiceGainScale = 1;
    let voiceAttack = env.attack ?? 0.005;
    let voiceRelease = env.release ?? 0.22;
    let voiceOffOffset: number | null = null;
    const setEnvelopeParams = ({ peak, attack, release, off }: { peak: number; attack: number; release: number; off: number }) => {
      voiceGainScale = finiteClamp(peak / 0.2, 0, 3, 1);
      voiceAttack = finiteClamp(attack, 0.002, 10, env.attack ?? 0.005);
      voiceRelease = finiteClamp(release, 0.012, 20, env.release ?? 0.22);
      voiceOffOffset = Number.isFinite(off) && off >= 0 ? off : null;
    };
    this.lastVoiceEnvelopeSetter = setEnvelopeParams;
    const emitEnded = () => {
      if (endedFired) return;
      endedFired = true;
      if (onendedCb) {
        try { onendedCb.call(null as unknown as AudioScheduledSourceNode, new Event('ended')); } catch {}
      }
    };
    return {
      frequency: { value: frequency },
      directWorklet: true,
      applyDirectEnvelope(duration: number, peak: number, shape: NoteShape | null) {
        const resolved = envelopeTimes(env, duration, shape);
        setEnvelopeParams({ peak, attack: resolved.attack, release: resolved.release, off: resolved.off });
      },
      start(when: number) {
        if (stopped || sentOn) return;
        const safeWhen = Number.isFinite(when) ? Math.max(0, when) : ctx.currentTime;
        scheduledStart = safeWhen;
        if (!isAudible()) {
          stopped = true;
          return;
        }
        sentOn = true;
        onFrame = Math.max(0, Math.round(safeWhen * ctx.sampleRate));
        const purity = ch.purityMode ?? 'pure';
        const vibDepth = purity === 'expressive' ? finiteClamp(ch.vibratoDepthCents, 0, 100, 6) : 0;
        const humanize = purity === 'expressive' ? finiteClamp(ch.humanizeCents, 0, 15, 0) : 0;
        const detune = humanize > 0 ? (Math.random() * 2 - 1) * humanize : 0;
        const playHz = detune !== 0 ? frequency * Math.pow(2, detune / 1200) : frequency;
        node.port.postMessage({
          type: 'noteOn',
          id: vid,
          frame: onFrame,
          program,
          freq: playHz,
          gain: Math.min(1.0, 0.32 * voiceGainScale * finiteClamp(ch.gain, 0, 2, 1)),
          pan: finiteClamp(ch.pan, -1, 1, 0),
          brightness,
          attack: voiceAttack,
          release: voiceRelease,
          revSend: finiteClamp(ch.reverbSend, 0, 1, 0.25),
          dlySend: finiteClamp(ch.delaySend, 0, 1, 0),
          vibDepth,
          vibRate: finiteClamp(ch.vibratoRateHz, 0.2, 16, 5.2),
          spectralPeriod,
        });
      },
      stop(when: number) {
        const isEarlyCancel = hasInitialStop;
        hasInitialStop = true;
        if (endTimer !== null) { clearTimeout(endTimer); endTimer = null; }
        const safeWhen = Number.isFinite(when) ? when : ctx.currentTime;
        if (!sentOn) {
          stopped = true;
          endTimer = setTimeout(emitEnded, 0);
          return;
        }
        const sr = ctx.sampleRate;
        if (isEarlyCancel && safeWhen <= scheduledStart + 0.04) {
          stopped = true;
          node.port.postMessage({ type: 'noteOff', id: vid, frame: onFrame });
          endTimer = setTimeout(emitEnded, 0);
          return;
        }
        const offWhen = !isEarlyCancel && voiceOffOffset !== null
          ? scheduledStart + voiceOffOffset
          : (isEarlyCancel ? safeWhen : safeWhen - voiceRelease);
        const offFrame = Math.max(onFrame + 1, Math.round(offWhen * sr));
        node.port.postMessage({ type: 'noteOff', id: vid, frame: offFrame });
        const endWhen = isEarlyCancel
          ? Math.max(safeWhen, scheduledStart) + 0.03
          : Math.max(offWhen + voiceRelease + 0.03, safeWhen);
        const endDelayMs = Math.max(0, Math.min(600_000, Math.ceil((endWhen - ctx.currentTime) * 1000)));
        endTimer = setTimeout(() => {
          endTimer = null;
          stopped = true;
          emitEnded();
        }, endDelayMs);
      },
      connect(dest: AudioNode) { return dest; },
      disconnect() {
        const shouldSendOff = sentOn && !stopped;
        stopped = true;
        if (endTimer !== null) { clearTimeout(endTimer); endTimer = null; }
        if (shouldSendOff) node.port.postMessage({ type: 'noteOff', id: vid });
      },
      get onended() { return onendedCb; },
      set onended(fn) { onendedCb = fn; },
    };
  }

  applyEnvelope(gain: GainNode, start: number, duration: number, peak = 1, shape: NoteShape | null = null): void {
    const env = this.getEnvelopeSettings();
    const resolved = envelopeTimes(env, duration, shape);
    this.lastVoiceEnvelopeSetter?.({ peak, attack: resolved.attack, release: resolved.release, off: resolved.off });
    this.lastVoiceEnvelopeSetter = null;
    applyVoiceEnvelope(gain, start, duration, peak, env, shape);
  }

  voiceLength(duration: number, shape: NoteShape | null = null): number {
    return envelopeLength(this.getEnvelopeSettings(), duration, shape);
  }
}

export interface OfflineBounceOptions {
  sampleRate?: 44100 | 48000 | 96000;
  bitDepth?: WavBitDepth;
  normalizeLufs?: boolean;
  targetLufs?: number;
  loopWrap?: boolean;
  tailSec?: number;
  mix?: ScoreMixState;
  sympathetic?: number;
  onlyInstrument?: string;
  dryOnly?: boolean;
  wasmBytesOverride?: ArrayBuffer;
}

export interface OfflineBounceEvent {
  id: number;
  instrument: string;
  startSec: number;
  endSec: number;
  freqHz: number;
  gain: number;
  pan: number;
  brightness: number;
  attackSec: number;
  releaseSec: number;
}

export function collectBounceEvents(mod: Module): { events: OfflineBounceEvent[]; pieceEndSec: number; instruments: string[] } {
  mod.evaluateModule();
  const events: OfflineBounceEvent[] = [];
  const instSet = new Set<string>();
  let pieceEndSec = 0;
  const baseAtkRaw = mod.baseNote?.hasExpression?.('attack') ? X.toNumber(mod.baseNote.getExactVariable('attack'), 0) : 0;
  const baseRelRaw = mod.baseNote?.hasExpression?.('release') ? X.toNumber(mod.baseNote.getExactVariable('release'), 0) : 0;
  const baseAtkShare = Number.isFinite(baseAtkRaw) && baseAtkRaw > 0 ? baseAtkRaw : 0;
  const baseRelShare = Number.isFinite(baseRelRaw) && baseRelRaw > 0 ? baseRelRaw : 0;
  const instrumentMemo = new Map<number, string>();

  for (const key of Object.keys(mod.notes)) {
    if (isForbiddenObjectKey(key)) continue;
    const id = Number(key);
    if (id === 0) continue;
    const n = mod.notes[id];
    if (!n || isMeasureNote(n) || !n.hasExpression('frequency') || !n.hasExpression('startTime') || !n.hasExpression('duration')) continue;
    const f = X.toNumber(n.getExactVariable('frequency'), NaN);
    const s = X.toNumber(n.getExactVariable('startTime'), NaN);
    const d = X.toNumber(n.getExactVariable('duration'), NaN);
    const end = s + d;
    if (!Number.isFinite(f) || !Number.isFinite(s) || !Number.isFinite(d) || !Number.isFinite(end) || f < 16 || f > 20000 || d <= 0 || s < 0 || s > MAX_BOUNCE_SEC) continue;
    const clampedEnd = Math.min(MAX_BOUNCE_SEC, end);
    if (clampedEnd <= s) continue;
    const amp = Math.min(4, Math.max(0, X.toNumber(mod.findAmplitude(n), 1)));
    if (amp <= 0) continue;
    if (events.length >= MAX_BOUNCE_EVENTS) {
      throw new Error(`Score exceeds the offline bounce limit of ${MAX_BOUNCE_EVENTS.toLocaleString()} sounding notes.`);
    }
    const inst = (mod.findInstrument(n, instrumentMemo) || 'studio-grand').toLowerCase();
    instSet.add(inst);
    const meta = (n as unknown as { v3Meta?: Partial<ScoreFields> }).v3Meta;
    const rawAtk = n.hasExpression('attack') ? X.toNumber(n.getExactVariable('attack'), baseAtkShare) : baseAtkShare;
    const rawRel = n.hasExpression('release') ? X.toNumber(n.getExactVariable('release'), baseRelShare) : baseRelShare;
    const atkShare = Number.isFinite(rawAtk) ? rawAtk : 0;
    const relShare = Number.isFinite(rawRel) ? rawRel : 0;
    const effDur = clampedEnd - s;
    events.push({
      id,
      instrument: inst,
      startSec: s,
      endSec: clampedEnd,
      freqHz: f,
      gain: 0.24 * Math.min(2, amp),
      pan: finiteClamp(meta?.pan, -1, 1, 0),
      brightness: finiteClamp(meta?.brightness, 0.05, 1, programForInstrument(inst).defaultBrightness),
      attackSec: atkShare > 0 ? Math.min(effDur, effDur * atkShare) : 0,
      releaseSec: relShare > 0 ? Math.min(effDur * 4, effDur * relShare) : 0,
    });
    if (clampedEnd > pieceEndSec) pieceEndSec = clampedEnd;
  }
  return { events, pieceEndSec: Math.max(0.25, Math.min(MAX_BOUNCE_SEC, pieceEndSec)), instruments: [...instSet].sort() };
}

/** Deterministic offline stereo render driven by the standalone Rust `rmt_dsp.wasm` binary. */
export async function renderScoreOfflineStereo(
  mod: Module,
  opts: OfflineBounceOptions = {},
): Promise<{ left: Float32Array; right: Float32Array; sampleRate: number; pieceEndSec: number; instruments: string[] }> {
  const sr = Math.round(finiteClamp(opts.sampleRate, 8000, 192000, 48000));
  const tailSec = finiteClamp(opts.tailSec, 0.2, 8, 1.8);
  const mix = opts.mix ?? {};
  const channels = mix.channels;
  const { events: allEvents, pieceEndSec, instruments } = collectBounceEvents(mod);
  const anySolo = instruments.some((inst) => Boolean(getSafeChannel(channels, inst)?.solo));
  const events = allEvents.filter((ev) => {
    if (opts.onlyInstrument && ev.instrument !== opts.onlyInstrument) return false;
    const ch = getSafeChannel(channels, ev.instrument);
    if (ch?.mute) return false;
    if (anySolo && !ch?.solo) return false;
    return true;
  });

  const bytes = opts.wasmBytesOverride ?? await fetchDspWasmBytes();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const ex = instance.exports as unknown as RmtDspWasmExports;
  ex.dsp_init(sr);
  const presetIdx = resolveSpacePresetId(mix.irPreset, 3);
  ex.dsp_set_space(presetIdx, opts.dryOnly ? 0 : finiteClamp(mix.reverbWet, 0, 1, 0.24));
  ex.dsp_set_delay(
    finiteClamp(mix.delayTimeSec, 0.02, 0.95, 0.32),
    finiteClamp(mix.delayFeedback, 0, 0.85, 0.28),
    opts.dryOnly ? 0 : finiteClamp(mix.delayWet, 0, 1, 0),
  );
  const ceilDb = finiteClamp(mix.masterCeilingDb, -6, -0.1, -1.0);
  const ceil = Math.pow(10, ceilDb / 20);
  ex.dsp_set_master(0.92, finiteClamp(mix.masterTiltDb, -6, 6, 0), ceil, opts.dryOnly ? 0 : finiteClamp(opts.sympathetic, 0, 0.18, 0.045));

  interface Scheduled { frame: number; on: boolean; ev: OfflineBounceEvent }
  const sched: Scheduled[] = [];
  for (const ev of events) {
    const startFrame = Math.max(0, Math.round(ev.startSec * sr));
    const endFrame = Math.max(startFrame + 1, Math.round(ev.endSec * sr));
    sched.push({ frame: startFrame, on: true, ev });
    sched.push({ frame: endFrame, on: false, ev });
  }
  sched.sort((a, b) => a.frame - b.frame || (a.on === b.on ? 0 : a.on ? 1 : -1));

  const loopFrames = Math.ceil(pieceEndSec * sr);
  const totalFrames = Math.min(sr * MAX_BOUNCE_SEC, loopFrames + Math.ceil(tailSec * sr)); // cap 10 min in-memory bounce
  if (totalFrames * 8 > MAX_TOTAL_BOUNCE_BYTES) {
    throw new Error('Offline stereo bounce exceeds the 256 MiB in-memory buffer limit. Try 48 kHz or a shorter excerpt.');
  }
  let outL: Float32Array = new Float32Array(totalFrames);
  let outR: Float32Array = new Float32Array(totalFrames);

  let cursor = 0;
  let evIdx = 0;
  while (cursor < totalFrames) {
    while (evIdx < sched.length && sched[evIdx].frame <= cursor) {
      const s = sched[evIdx++];
      if (s.on) {
        const ch = getSafeChannel(channels, s.ev.instrument);
        const prog = programForInstrument(s.ev.instrument);
        const vib = ch?.purityMode === 'expressive' ? finiteClamp(ch.vibratoDepthCents, 0, 100, 6) : 0;
        ex.dsp_note_on(
          s.ev.id,
          prog.program,
          s.ev.freqHz,
          s.ev.gain * finiteClamp(ch?.gain, 0, 2, 1),
          Math.max(-1, Math.min(1, s.ev.pan + finiteClamp(ch?.pan, -1, 1, 0))),
          s.ev.brightness,
          s.ev.attackSec,
          s.ev.releaseSec,
          opts.dryOnly ? 0 : finiteClamp(ch?.reverbSend, 0, 1, 0.25),
          opts.dryOnly ? 0 : finiteClamp(ch?.delaySend, 0, 1, 0),
          vib,
          finiteClamp(ch?.vibratoRateHz, 0.2, 16, 5.2),
          prog.spectralPeriod,
        );
      } else {
        ex.dsp_note_off(s.ev.id);
      }
    }
    const nextFrame = evIdx < sched.length ? Math.min(totalFrames, sched[evIdx].frame) : totalFrames;
    const chunk = Math.max(1, Math.min(256, nextFrame - cursor));
    ex.dsp_render(chunk);
    const mem = ex.memory.buffer;
    outL.set(new Float32Array(mem, ex.dsp_out_l_ptr() >>> 0, chunk), cursor);
    outR.set(new Float32Array(mem, ex.dsp_out_r_ptr() >>> 0, chunk), cursor);
    cursor += chunk;
  }

  if (opts.loopWrap) {
    const wrapped = wrapLoopTail(outL, outR, loopFrames);
    outL = wrapped.left;
    outR = wrapped.right;
  }
  if (opts.normalizeLufs) {
    normalizeStereo(outL, outR, finiteClamp(opts.targetLufs, -60, 0, -14), ceilDb);
  }
  return { left: outL, right: outR, sampleRate: sr, pieceEndSec, instruments };
}

export async function renderScoreWav(mod: Module, opts: OfflineBounceOptions = {}): Promise<Uint8Array> {
  const bitDepth = opts.bitDepth ?? 24;
  if (bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) {
    throw new RangeError(`Unsupported WAV bitDepth: ${String(bitDepth)} (expected 16, 24, or 32).`);
  }
  const sr = Math.round(finiteClamp(opts.sampleRate, 8000, 192000, 48000));
  const tailSec = finiteClamp(opts.tailSec, 0.2, 8, 1.8);
  const { pieceEndSec } = collectBounceEvents(mod);
  const loopFrames = Math.ceil(pieceEndSec * sr);
  const estFrames = Math.min(sr * MAX_BOUNCE_SEC, opts.loopWrap ? loopFrames : loopFrames + Math.ceil(tailSec * sr));
  const estWavBytes = estFrames * 2 * (bitDepth / 8) + (bitDepth === 32 ? 58 : 44);
  if (estWavBytes > MAX_TOTAL_BOUNCE_BYTES || estFrames * 8 > MAX_TOTAL_BOUNCE_BYTES) {
    throw new Error('WAV bounce would exceed the 256 MiB offline bounce limit. Try a lower sample rate (e.g. 48 kHz), 16/24-bit depth, or a shorter excerpt.');
  }
  const rendered = await renderScoreOfflineStereo(mod, opts);
  return encodeStereoWav(rendered.left, rendered.right, rendered.sampleRate, bitDepth);
}

export async function renderScoreStemsZip(mod: Module, opts: OfflineBounceOptions = {}): Promise<{ bytes: Uint8Array; files: string[] }> {
  const { instruments, pieceEndSec } = collectBounceEvents(mod);
  if (instruments.length > MAX_STEM_INSTRUMENTS) {
    throw new Error(`Score contains ${instruments.length} distinct instruments, exceeding the stem export limit of ${MAX_STEM_INSTRUMENTS}.`);
  }
  const sr = Math.round(finiteClamp(opts.sampleRate, 8000, 192000, 48000));
  const tailSec = finiteClamp(opts.tailSec, 0.2, 8, 1.8);
  const bitDepth = opts.bitDepth ?? 24;
  if (bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) {
    throw new RangeError(`Unsupported WAV bitDepth: ${String(bitDepth)} (expected 16, 24, or 32).`);
  }
  const loopFrames = Math.ceil(pieceEndSec * sr);
  const estFrames = Math.min(sr * MAX_BOUNCE_SEC, opts.loopWrap ? loopFrames : loopFrames + Math.ceil(tailSec * sr));
  const estBytesPerWav = estFrames * 2 * (bitDepth / 8) + (bitDepth === 32 ? 58 : 44);
  if ((1 + instruments.length) * estBytesPerWav > MAX_TOTAL_BOUNCE_BYTES) {
    throw new Error('Stem bundle would exceed the 256 MiB offline bounce limit. Try a lower sample rate, bit depth, or shorter excerpt.');
  }

  const wasmBytes = opts.wasmBytesOverride ?? await fetchDspWasmBytes();
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  const usedNames = new Set<string>(['master.wav']);
  const master = await renderScoreWav(mod, { ...opts, wasmBytesOverride: wasmBytes.slice(0) });
  let totalBytes = master.byteLength;
  if (totalBytes > MAX_TOTAL_BOUNCE_BYTES) {
    throw new Error('Rendered stem bundle exceeds the 256 MiB offline bounce limit.');
  }
  entries.push({ name: 'master.wav', data: master });
  for (const inst of instruments) {
    const wav = await renderScoreWav(mod, { ...opts, onlyInstrument: inst, wasmBytesOverride: wasmBytes.slice(0), normalizeLufs: false });
    totalBytes += wav.byteLength;
    if (totalBytes > MAX_TOTAL_BOUNCE_BYTES) {
      throw new Error('Rendered stem bundle exceeds the 256 MiB offline bounce limit.');
    }
    const baseSafe = inst.replace(/[^a-z0-9_-]+/gi, '_') || 'instrument';
    let stemName = `stems/${baseSafe}.wav`;
    let suffix = 2;
    while (usedNames.has(stemName)) {
      stemName = `stems/${baseSafe}-${suffix}.wav`;
      suffix++;
    }
    usedNames.add(stemName);
    entries.push({ name: stemName, data: wav });
  }
  return { bytes: buildZipArchive(entries), files: entries.map((e) => e.name) };
}
