/**
 * Dependency-free sanitizer and prototype-safety primitives shared by Module
 * deserialization, Studio Mixer, AudioWorklet host, remote hub preflight, and
 * asset-path resolution. Kept strictly free of runtime imports into `src/` to
 * avoid circular chunks with `module.ts`.
 */
import type { ChannelMixState, ScoreMixState } from '../model-types.ts';

export const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const SAFE_INSTRUMENT_RE = /^[a-z0-9][a-z0-9 _-]{0,47}$/i;
const SAFE_PRESET_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const ALLOWED_IR_PRESETS = new Set<NonNullable<ScoreMixState['irPreset']>>([
  'chamber',
  'studio',
  'recital',
  'hall',
  'cathedral',
  'plate',
  'algorithmic',
]);
const MAX_MIX_CHANNELS = 32;

export function isForbiddenObjectKey(key: string): boolean {
  return FORBIDDEN_OBJECT_KEYS.has(key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function finiteClamp(raw: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

export function finiteClampOpt(raw: unknown, lo: number, hi: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.round(Math.max(lo, Math.min(hi, raw)) * 10_000) / 10_000;
}

export function createNullChannelMap(): Record<string, ChannelMixState> {
  return Object.create(null) as Record<string, ChannelMixState>;
}

/** Validate and return a fresh, prototype-safe copy of untrusted ScoreMixState data. */
export function sanitizeMixState(raw: unknown): ScoreMixState | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: ScoreMixState = {};
  if (typeof raw.preset === 'string' && SAFE_PRESET_RE.test(raw.preset.trim())) {
    out.preset = raw.preset.trim();
  }
  if (typeof raw.irPreset === 'string' && ALLOWED_IR_PRESETS.has(raw.irPreset as NonNullable<ScoreMixState['irPreset']>)) {
    out.irPreset = raw.irPreset as ScoreMixState['irPreset'];
  }
  const rev = finiteClampOpt(raw.reverbWet, 0, 1); if (rev !== undefined) out.reverbWet = rev;
  const dt = finiteClampOpt(raw.delayTimeSec, 0.01, 2.0); if (dt !== undefined) out.delayTimeSec = dt;
  const df = finiteClampOpt(raw.delayFeedback, 0, 0.92); if (df !== undefined) out.delayFeedback = df;
  const dw = finiteClampOpt(raw.delayWet, 0, 1); if (dw !== undefined) out.delayWet = dw;
  const sym = finiteClampOpt(raw.sympatheticAmount, 0, 0.14); if (sym !== undefined) out.sympatheticAmount = sym;
  const tilt = finiteClampOpt(raw.masterTiltDb, -6, 6); if (tilt !== undefined) out.masterTiltDb = tilt;
  const glue = finiteClampOpt(raw.masterGlue, 0, 1); if (glue !== undefined) out.masterGlue = glue;
  const ceil = finiteClampOpt(raw.masterCeilingDb, -6, -0.1); if (ceil !== undefined) out.masterCeilingDb = ceil;

  if (isPlainRecord(raw.channels)) {
    const chans = createNullChannelMap();
    let count = 0;
    for (const [k, v] of Object.entries(raw.channels)) {
      if (count >= MAX_MIX_CHANNELS) break;
      const key = k.trim().toLowerCase();
      if (!key || isForbiddenObjectKey(key) || !SAFE_INSTRUMENT_RE.test(key) || !isPlainRecord(v)) continue;
      const co: ChannelMixState = {};
      const gain = finiteClampOpt(v.gain, 0, 2); if (gain !== undefined) co.gain = gain;
      if (typeof v.mute === 'boolean') co.mute = v.mute;
      if (typeof v.solo === 'boolean') co.solo = v.solo;
      const pan = finiteClampOpt(v.pan, -1, 1); if (pan !== undefined) co.pan = pan;
      const width = finiteClampOpt(v.width, 0, 2); if (width !== undefined) co.width = width;
      const eqL = finiteClampOpt(v.eqLowDb, -12, 12); if (eqL !== undefined) co.eqLowDb = eqL;
      const eqLM = finiteClampOpt(v.eqLowMidDb, -12, 12); if (eqLM !== undefined) co.eqLowMidDb = eqLM;
      const eqHM = finiteClampOpt(v.eqHighMidDb, -12, 12); if (eqHM !== undefined) co.eqHighMidDb = eqHM;
      const eqH = finiteClampOpt(v.eqHighDb, -12, 12); if (eqH !== undefined) co.eqHighDb = eqH;
      const comp = finiteClampOpt(v.compAmount, 0, 1); if (comp !== undefined) co.compAmount = comp;
      const rs = finiteClampOpt(v.reverbSend, 0, 1); if (rs !== undefined) co.reverbSend = rs;
      const ds = finiteClampOpt(v.delaySend, 0, 1); if (ds !== undefined) co.delaySend = ds;
      if (v.purityMode === 'pure' || v.purityMode === 'expressive') co.purityMode = v.purityMode;
      const hc = finiteClampOpt(v.humanizeCents, 0, 15); if (hc !== undefined) co.humanizeCents = hc;
      const hm = finiteClampOpt(v.humanizeMs, 0, 25); if (hm !== undefined) co.humanizeMs = hm;
      const vd = finiteClampOpt(v.vibratoDepthCents, 0, 100); if (vd !== undefined) co.vibratoDepthCents = vd;
      const vr = finiteClampOpt(v.vibratoRateHz, 0.1, 20); if (vr !== undefined) co.vibratoRateHz = vr;
      if (v.engine === 'auto' || v.engine === 'worklet' || v.engine === 'webaudio') co.engine = v.engine;
      if (typeof v.synthPreset === 'string' && SAFE_PRESET_RE.test(v.synthPreset.trim())) {
        co.synthPreset = v.synthPreset.trim();
      }
      if (Object.keys(co).length > 0) {
        chans[key] = co;
        count++;
      }
    }
    if (count > 0) out.channels = chans;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Deep-clone a ScoreMixState while keeping `channels` null-prototype and key-safe. */
export function cloneMixState(mix: ScoreMixState): ScoreMixState {
  const chans = createNullChannelMap();
  if (mix.channels && typeof mix.channels === 'object') {
    for (const key of Object.keys(mix.channels)) {
      if (isForbiddenObjectKey(key)) continue;
      chans[key] = { ...mix.channels[key] };
    }
  }
  return { ...mix, channels: chans };
}

/**
 * Strict segment-based relative asset-path validation. Rejects absolute URLs,
 * leading slashes, backslashes, percent-encoding (e.g. `%2e%2e`), drive/scheme
 * colons, query/fragment tokens, ASCII control characters, and `.`/`..` segments,
 * while permitting benign consecutive dots inside filenames (e.g. `piano..c4.wav`).
 */
export function isSafeRelativeAssetPath(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('%') || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes(':')) {
    return false;
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return false;
  const parts = trimmed.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}
