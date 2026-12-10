/**
 * Host runtime for the Rust `rmt_dsp.wasm` engine across BOTH:
 *   1. Live real-time `AudioWorkletProcessor` (`/worklets/rmt-dsp-processor.js`)
 *      backing 6 studio pure-pitch instruments registered inside InstrumentManager
 *      (with automatic Web Audio fallback if AudioWorklet is unavailable).
 *   2. Deterministic faster-than-real-time offline rendering (exact same WASM binary!)
 *      producing master stereo WAV (16/24/32-bit float) and per-instrument ZIP stems.
 */
import { applyVoiceEnvelope, envelopeLength, makeVoice, type Envelope, type Instrument, type NoteShape, type Voice } from '../instruments/instrument-manager.ts';
import type { Module } from '../module.ts';
import type { ChannelMixState, ScoreFields, ScoreMixState } from '../model-types.ts';
import { isMeasureNote } from '../note.ts';
import { encodeStereoWav, normalizeStereo, wrapLoopTail, type WavBitDepth } from './wav-encoder.ts';
import { buildZipArchive } from './zip-store.ts';
import * as X from '../value/exact.ts';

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

export function programForInstrument(name: string): { program: number; spectralPeriod: number; defaultBrightness: number } {
  const k = name.toLowerCase();
  if (k === 'studio-grand' || k === 'piano') return { program: 0, spectralPeriod: 2, defaultBrightness: 0.78 };
  if (k === 'studio-va-lead' || k === 'sawtooth-wave' || k === 'square-wave') return { program: 1, spectralPeriod: 2, defaultBrightness: 0.72 };
  if (k === 'studio-tz-fm' || k === 'fm-epiano' || k === 'vibraphone') return { program: 2, spectralPeriod: 2, defaultBrightness: 0.8 };
  if (k === 'studio-pipe-organ' || k === 'organ' || k === 'harmonium' || k === 'soft-harmonium') return { program: 3, spectralPeriod: 2, defaultBrightness: 0.7 };
  if (k === 'studio-spectral-bp') return { program: 4, spectralPeriod: 3, defaultBrightness: 0.76 };
  if (k === 'studio-plucked-wg' || k === 'violin') return { program: 5, spectralPeriod: 2, defaultBrightness: 0.74 };
  return { program: 0, spectralPeriod: 2, defaultBrightness: 0.25 }; // clean mellow sine-leaning default
}

let cachedWasmBytes: ArrayBuffer | null = null;
let workletNode: AudioWorkletNode | null = null;
let workletInitPromise: Promise<AudioWorkletNode | null> | null = null;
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
  if (workletNode && workletStatus === 'ready') return workletNode;
  if (workletInitPromise) return workletInitPromise;
  if (workletStatus === 'fallback' || typeof ctx.audioWorklet === 'undefined') {
    workletStatus = 'fallback';
    return null;
  }
  workletStatus = 'loading';
  workletInitPromise = (async () => {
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
          workletStatus = 'fallback';
        }
      };
      node.connect(destination);
      workletNode = node;
      workletStatus = 'ready';
      return node;
    } catch (e) {
      console.warn('[rmt-dsp] Falling back to built-in Web Audio synthesis:', e);
      workletStatus = 'fallback';
      return null;
    } finally {
      workletInitPromise = null;
    }
  })();
  return workletInitPromise;
}

export function pushMixToWorklet(mix: ScoreMixState, sympathetic = 0.045): void {
  if (!workletNode) return;
  const presetIdx = SPACE_PRESET_IDS[mix.irPreset ?? 'hall'] ?? 3;
  workletNode.port.postMessage({ type: 'space', preset: presetIdx, wet: mix.reverbWet ?? 0.25 });
  workletNode.port.postMessage({
    type: 'delay',
    timeSec: mix.delayTimeSec ?? 0.32,
    feedback: mix.delayFeedback ?? 0.28,
    wet: mix.delayWet ?? 0,
  });
  const ceil = Math.pow(10, (mix.masterCeilingDb ?? -1.0) / 20);
  workletNode.port.postMessage({
    type: 'master',
    gain: 0.92,
    tiltDb: mix.masterTiltDb ?? 0,
    ceiling: ceil,
    symAmount: sympathetic,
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
  private lastVoicePeakSetter: ((peak: number) => void) | null = null;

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
    this.lastVoicePeakSetter = null;
    // OfflineAudioContext or fallback path uses crisp pure-pitch harmonic Web Audio oscillators.
    if (!workletNode || workletStatus !== 'ready' || !(this.ctx instanceof AudioContext)) {
      const osc = this.ctx.createOscillator();
      osc.type = this.program === 1 ? 'sawtooth' : this.program === 3 ? 'triangle' : 'sine';
      osc.frequency.value = frequency;
      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = Math.min(this.ctx.sampleRate * 0.44, frequency * (2 + 7 * this.brightness));
      osc.connect(lp);
      return makeVoice([osc], lp, frequency);
    }
    const vid = nextVoiceId++;
    const ctx = this.ctx;
    const node = workletNode;
    const ch = this.getChannelMix();
    const env = this.getEnvelopeSettings();
    let onTimer: ReturnType<typeof setTimeout> | null = null;
    let offTimer: ReturnType<typeof setTimeout> | null = null;
    let endTimer: ReturnType<typeof setTimeout> | null = null;
    let onendedCb: Voice['onended'] = null;
    let scheduledStart = 0;
    let started = false;
    let stopped = false;
    let hasInitialStop = false;
    let endedFired = false;
    let voiceGainScale = 1;
    this.lastVoicePeakSetter = (peak: number) => {
      voiceGainScale = Math.max(0, Math.min(3, peak / 0.2));
    };
    const emitEnded = () => {
      if (endedFired) return;
      endedFired = true;
      if (onendedCb) {
        try { onendedCb.call(null as unknown as AudioScheduledSourceNode, new Event('ended')); } catch {}
      }
    };
    const fireOn = () => {
      onTimer = null;
      if (stopped || !this.isChannelAudible()) return;
      started = true;
      const purity = ch.purityMode ?? 'pure';
      const vibDepth = purity === 'expressive' ? (ch.vibratoDepthCents ?? 6) : 0;
      const detune = purity === 'expressive' && (ch.humanizeCents ?? 0) > 0
        ? (Math.random() * 2 - 1) * (ch.humanizeCents ?? 0)
        : 0;
      const playHz = detune !== 0 ? frequency * Math.pow(2, detune / 1200) : frequency;
      node.port.postMessage({
        type: 'noteOn',
        id: vid,
        program: this.program,
        freq: playHz,
        gain: Math.min(1.0, 0.32 * voiceGainScale * (ch.gain ?? 1)),
        pan: ch.pan ?? 0,
        brightness: this.brightness,
        attack: env.attack ?? 0.005,
        release: env.release ?? 0.22,
        revSend: ch.reverbSend ?? 0.25,
        dlySend: ch.delaySend ?? 0,
        vibDepth,
        vibRate: ch.vibratoRateHz ?? 5.2,
        spectralPeriod: this.spectralPeriod,
      });
    };
    return {
      frequency: { value: frequency },
      start(when: number) {
        if (stopped) return;
        scheduledStart = when;
        const delayMs = Math.max(0, (when - ctx.currentTime) * 1000);
        if (delayMs < 4) fireOn();
        else onTimer = setTimeout(fireOn, delayMs);
      },
      stop(when: number) {
        const isEarlyCancel = hasInitialStop;
        hasInitialStop = true;
        if (offTimer) { clearTimeout(offTimer); offTimer = null; }
        if (endTimer) { clearTimeout(endTimer); endTimer = null; }
        if (!started && when <= scheduledStart + 0.004) {
          stopped = true;
          if (onTimer) { clearTimeout(onTimer); onTimer = null; }
          endTimer = setTimeout(emitEnded, 0);
          return;
        }
        const relMs = (env.release ?? 0.22) * 1000;
        const offMs = Math.max(0, (when - ctx.currentTime) * 1000 - (isEarlyCancel ? 0 : relMs));
        offTimer = setTimeout(() => {
          offTimer = null;
          stopped = true;
          if (started) node.port.postMessage({ type: 'noteOff', id: vid });
        }, offMs);
        endTimer = setTimeout(emitEnded, offMs + (isEarlyCancel ? 30 : relMs + 30));
      },
      connect(dest: AudioNode) { return dest; },
      disconnect() {
        stopped = true;
        if (onTimer) { clearTimeout(onTimer); onTimer = null; }
        if (offTimer) { clearTimeout(offTimer); offTimer = null; }
        if (endTimer) { clearTimeout(endTimer); endTimer = null; }
        if (started) node.port.postMessage({ type: 'noteOff', id: vid });
      },
      get onended() { return onendedCb; },
      set onended(fn) { onendedCb = fn; },
    };
  }

  applyEnvelope(gain: GainNode, start: number, duration: number, peak = 1, shape: NoteShape | null = null): void {
    this.lastVoicePeakSetter?.(peak);
    this.lastVoicePeakSetter = null;
    applyVoiceEnvelope(gain, start, duration, peak, this.getEnvelopeSettings(), shape);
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
  for (const key of Object.keys(mod.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const n = mod.notes[id];
    if (isMeasureNote(n) || !n.hasExpression('frequency') || !n.hasExpression('startTime') || !n.hasExpression('duration')) continue;
    const f = X.toNumber(n.getExactVariable('frequency'), NaN);
    const s = X.toNumber(n.getExactVariable('startTime'), NaN);
    const d = X.toNumber(n.getExactVariable('duration'), NaN);
    if (!Number.isFinite(f) || !Number.isFinite(s) || !Number.isFinite(d) || f <= 0 || d <= 0 || s < 0) continue;
    const amp = Math.min(4, Math.max(0, X.toNumber(mod.findAmplitude(n), 1)));
    if (amp <= 0) continue;
    const inst = (mod.findInstrument(n) || 'studio-grand').toLowerCase();
    instSet.add(inst);
    const meta = (n as unknown as { v3Meta?: Partial<ScoreFields> }).v3Meta;
    const atkShare = n.hasExpression('attack') ? X.toNumber(n.getExactVariable('attack'), 0) : 0;
    const relShare = n.hasExpression('release') ? X.toNumber(n.getExactVariable('release'), 0) : 0;
    events.push({
      id,
      instrument: inst,
      startSec: s,
      endSec: s + d,
      freqHz: f,
      gain: 0.24 * Math.min(2, amp),
      pan: meta?.pan ?? 0,
      brightness: meta?.brightness ?? programForInstrument(inst).defaultBrightness,
      attackSec: atkShare > 0 ? Math.min(d, d * atkShare) : 0,
      releaseSec: relShare > 0 ? Math.min(d * 4, d * relShare) : 0,
    });
    if (s + d > pieceEndSec) pieceEndSec = s + d;
  }
  return { events, pieceEndSec: Math.max(0.25, pieceEndSec), instruments: [...instSet].sort() };
}

/** Deterministic offline stereo render driven by the standalone Rust `rmt_dsp.wasm` binary. */
export async function renderScoreOfflineStereo(
  mod: Module,
  opts: OfflineBounceOptions = {},
): Promise<{ left: Float32Array; right: Float32Array; sampleRate: number; pieceEndSec: number; instruments: string[] }> {
  const sr = opts.sampleRate ?? 48000;
  const tailSec = Math.max(0.2, Math.min(8, opts.tailSec ?? 1.8));
  const mix = opts.mix ?? {};
  const channels = mix.channels ?? {};
  const { events: allEvents, pieceEndSec, instruments } = collectBounceEvents(mod);
  const anySolo = Object.values(channels).some((c) => c.solo);
  const events = allEvents.filter((ev) => {
    if (opts.onlyInstrument && ev.instrument !== opts.onlyInstrument) return false;
    const ch = channels[ev.instrument];
    if (ch?.mute) return false;
    if (anySolo && !ch?.solo) return false;
    return true;
  });

  const bytes = opts.wasmBytesOverride ?? await fetchDspWasmBytes();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const ex = instance.exports as unknown as RmtDspWasmExports;
  ex.dsp_init(sr);
  const presetIdx = SPACE_PRESET_IDS[mix.irPreset ?? 'hall'] ?? 3;
  ex.dsp_set_space(presetIdx, opts.dryOnly ? 0 : (mix.reverbWet ?? 0.24));
  ex.dsp_set_delay(mix.delayTimeSec ?? 0.32, mix.delayFeedback ?? 0.28, opts.dryOnly ? 0 : (mix.delayWet ?? 0));
  const ceil = Math.pow(10, (mix.masterCeilingDb ?? -1.0) / 20);
  ex.dsp_set_master(0.92, mix.masterTiltDb ?? 0, ceil, opts.dryOnly ? 0 : (opts.sympathetic ?? 0.045));

  interface Scheduled { frame: number; on: boolean; ev: OfflineBounceEvent }
  const sched: Scheduled[] = [];
  for (const ev of events) {
    sched.push({ frame: Math.max(0, Math.round(ev.startSec * sr)), on: true, ev });
    sched.push({ frame: Math.max(1, Math.round(ev.endSec * sr)), on: false, ev });
  }
  sched.sort((a, b) => a.frame - b.frame || (a.on === b.on ? 0 : a.on ? 1 : -1));

  const loopFrames = Math.ceil(pieceEndSec * sr);
  const totalFrames = Math.min(sr * 600, loopFrames + Math.ceil(tailSec * sr)); // cap 10 min in-memory bounce
  let outL: Float32Array = new Float32Array(totalFrames);
  let outR: Float32Array = new Float32Array(totalFrames);

  let cursor = 0;
  let evIdx = 0;
  while (cursor < totalFrames) {
    while (evIdx < sched.length && sched[evIdx].frame <= cursor) {
      const s = sched[evIdx++];
      if (s.on) {
        const ch = channels[s.ev.instrument] ?? {};
        const prog = programForInstrument(s.ev.instrument);
        const vib = ch.purityMode === 'expressive' ? (ch.vibratoDepthCents ?? 6) : 0;
        ex.dsp_note_on(
          s.ev.id,
          prog.program,
          s.ev.freqHz,
          s.ev.gain * (ch.gain ?? 1),
          Math.max(-1, Math.min(1, s.ev.pan + (ch.pan ?? 0))),
          s.ev.brightness,
          s.ev.attackSec,
          s.ev.releaseSec,
          opts.dryOnly ? 0 : (ch.reverbSend ?? 0.25),
          opts.dryOnly ? 0 : (ch.delaySend ?? 0),
          vib,
          ch.vibratoRateHz ?? 5.2,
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
    outL.set(new Float32Array(mem, ex.dsp_out_l_ptr(), chunk), cursor);
    outR.set(new Float32Array(mem, ex.dsp_out_r_ptr(), chunk), cursor);
    cursor += chunk;
  }

  if (opts.loopWrap) {
    const wrapped = wrapLoopTail(outL, outR, loopFrames);
    outL = wrapped.left;
    outR = wrapped.right;
  }
  if (opts.normalizeLufs) {
    normalizeStereo(outL, outR, opts.targetLufs ?? -14, mix.masterCeilingDb ?? -1.0);
  }
  return { left: outL, right: outR, sampleRate: sr, pieceEndSec, instruments };
}

export async function renderScoreWav(mod: Module, opts: OfflineBounceOptions = {}): Promise<Uint8Array> {
  const rendered = await renderScoreOfflineStereo(mod, opts);
  return encodeStereoWav(rendered.left, rendered.right, rendered.sampleRate, opts.bitDepth ?? 24);
}

export async function renderScoreStemsZip(mod: Module, opts: OfflineBounceOptions = {}): Promise<{ bytes: Uint8Array; files: string[] }> {
  const { instruments } = collectBounceEvents(mod);
  const wasmBytes = opts.wasmBytesOverride ?? await fetchDspWasmBytes();
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  const master = await renderScoreWav(mod, { ...opts, wasmBytesOverride: wasmBytes.slice(0) });
  entries.push({ name: 'master.wav', data: master });
  for (const inst of instruments) {
    const wav = await renderScoreWav(mod, { ...opts, onlyInstrument: inst, wasmBytesOverride: wasmBytes.slice(0), normalizeLufs: false });
    const safe = inst.replace(/[^a-z0-9_-]+/gi, '_');
    entries.push({ name: `stems/${safe}.wav`, data: wav });
  }
  return { bytes: buildZipArchive(entries), files: entries.map((e) => e.name) };
}
