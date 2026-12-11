/**
 * Shared zero-dependency public Community Hub policy, allowlists, acoustic/density
 * bounds, anti-raster piano-roll detector, musicological ratio/tuning analyzer,
 * deterministic title derivation, and transposition/tempo-invariant structural
 * fingerprinting.
 *
 * Pure ES2022 TypeScript with ZERO external imports — runs identically in
 * Cloudflare Workers (`worker/src/validator.ts`), Browser main thread, dedicated
 * Web Workers, and Node 20+ (`src/library/remote-client.ts`).
 */

export const PUBLIC_HUB_LICENSE = 'CC0-1.0' as const;
export type PublicHubLicense = typeof PUBLIC_HUB_LICENSE;

export const PUBLIC_HUB_CONSENT_VERSION = 'cc0-1.0-v1' as const;
export type PublicHubConsentVersion = typeof PUBLIC_HUB_CONSENT_VERSION;

export const HUB_MODES = ['off', 'read_only', 'public'] as const;
export type HubMode = (typeof HUB_MODES)[number];

export const ALLOWED_PUBLIC_KINDS = [
  'piece',
  'module',
  'progression',
  'chord',
  'interval',
  'scale',
] as const;
export type PublicModuleKind = (typeof ALLOWED_PUBLIC_KINDS)[number];

export const MAX_PUBLIC_TAGS = 4;

export const PUBLIC_TAG_GROUPS = {
  tuning: [
    '3-limit',
    '5-limit',
    '7-limit',
    '11-limit',
    '13-limit',
    'just-intonation',
    'pythagorean',
    '12-tet',
    'edo',
    'bohlen-pierce',
    'quarter-tone',
    'microtonal',
  ],
  texture: [
    'monophonic',
    'dyad',
    'triad',
    'tetrad',
    'polyphonic',
    'chordal',
    'arpeggio',
    'drone',
    'canon',
    'counterpoint',
  ],
  form: [
    'cadence',
    'ostinato',
    'etude',
    'harmonic-series',
    'subharmonic',
    'temperament',
    'loop',
    'ambient',
  ],
} as const;

export const ALLOWED_PUBLIC_TAGS = [
  ...PUBLIC_TAG_GROUPS.tuning,
  ...PUBLIC_TAG_GROUPS.texture,
  ...PUBLIC_TAG_GROUPS.form,
] as const;
export type PublicHubTag = (typeof ALLOWED_PUBLIC_TAGS)[number];

export const ALLOWED_PUBLIC_INSTRUMENTS = [
  'sine-wave',
  'square-wave',
  'sawtooth-wave',
  'triangle-wave',
  'organ',
  'vibraphone',
  'fm-epiano',
  'harmonium',
  'harmonium-soft',
  'piano',
  'violin',
  'studio-grand',
  'studio-va-lead',
  'studio-tz-fm',
  'studio-pipe-organ',
  'studio-spectral-bp',
  'studio-plucked-wg',
] as const;
export type PublicInstrument = (typeof ALLOWED_PUBLIC_INSTRUMENTS)[number];

export const ALLOWED_PUBLIC_ARTICULATIONS = [
  'sustained',
  'struck',
  'bowed',
  'legato',
  'staccato',
  'tenuto',
  'marcato',
  'pizzicato',
] as const;
export type PublicArticulation = (typeof ALLOWED_PUBLIC_ARTICULATIONS)[number];

export const ALLOWED_PUBLIC_MIX_PRESETS = [
  'classical-hall',
  'intimate-solo',
  'theory-dry',
  'modern-electronic',
  'cinematic-wide',
] as const;
export type PublicMixPreset = (typeof ALLOWED_PUBLIC_MIX_PRESETS)[number];

export const ALLOWED_PUBLIC_IR_PRESETS = [
  'chamber',
  'studio',
  'recital',
  'hall',
  'cathedral',
  'plate',
  'algorithmic',
] as const;
export type PublicIrPreset = (typeof ALLOWED_PUBLIC_IR_PRESETS)[number];

export const ALLOWED_REPORT_REASONS = [
  'abusive-pattern',
  'audio-hazard',
  'spam-duplicate',
  'copyright',
  'other',
] as const;
export type HubReportReason = (typeof ALLOWED_REPORT_REASONS)[number];

export const REPORT_REASON_LABELS: Readonly<Record<HubReportReason, string>> = Object.freeze({
  'abusive-pattern': 'Abusive visual or note pattern',
  'audio-hazard': 'Audio hazard or harsh frequencies',
  'spam-duplicate': 'Spam or duplicate submission',
  'copyright': 'Copyright infringement',
  'other': 'Other policy concern',
});

// ---- Public unsupervised acoustic & density bounds ----
export const PUBLIC_MAX_SCORE_BYTES = 262_144; // 256 KiB
export const PUBLIC_MAX_NOTES = 512;
export const PUBLIC_MIN_SOUNDING_NOTES = 2;
export const PUBLIC_MAX_POLYPHONY = 16;
export const PUBLIC_MIN_FREQ_HZ = 27.5;
export const PUBLIC_MAX_FREQ_HZ = 8000;
export const PUBLIC_MIN_DURATION_SEC = 0.25;
export const PUBLIC_MAX_DURATION_SEC = 180;
export const PUBLIC_MIN_NOTE_DUR_SEC = 0.02;
export const PUBLIC_MAX_NOTE_DUR_SEC = 60;
export const PUBLIC_MAX_START_SEC = 180;
export const PUBLIC_MAX_AMPLITUDE = 1;
export const PUBLIC_MAX_ATTACK_SHARE = 1;
export const PUBLIC_MAX_RELEASE_SHARE = 4;
export const PUBLIC_MIN_REPEAT_RATIO = 0.25;
export const PUBLIC_MAX_REPEAT_RATIO = 4.0;
export const PUBLIC_MAX_ONSETS_PER_SEC = 32;
export const PUBLIC_MAX_ONSETS_PER_100MS = 16;
export const PUBLIC_MAX_PITCH_SPAN_RATIO = 128;
export const PUBLIC_MAX_VOICE_SLOTS = 16;

export const PUBLIC_BASE_MIN_FREQ_HZ = 27.5;
export const PUBLIC_BASE_MAX_FREQ_HZ = 4000;
export const PUBLIC_BASE_MIN_DUR_SEC = 0.02;
export const PUBLIC_BASE_MAX_DUR_SEC = 60;
export const PUBLIC_BASE_MAX_START_SEC = 60;
export const PUBLIC_SOUNDING_MIN_AMP = 0.005;

const ALLOWED_INSTRUMENT_SET: ReadonlySet<string> = new Set<string>(ALLOWED_PUBLIC_INSTRUMENTS);
const ALLOWED_ARTICULATION_SET: ReadonlySet<string> = new Set<string>(ALLOWED_PUBLIC_ARTICULATIONS);
const ALLOWED_MIX_PRESET_SET: ReadonlySet<string> = new Set<string>(ALLOWED_PUBLIC_MIX_PRESETS);
const ALLOWED_IR_PRESET_SET: ReadonlySet<string> = new Set<string>(ALLOWED_PUBLIC_IR_PRESETS);
const ALLOWED_TAG_SET: ReadonlySet<string> = new Set<string>(ALLOWED_PUBLIC_TAGS);
const ALLOWED_KIND_SET: ReadonlySet<string> = new Set<string>(ALLOWED_PUBLIC_KINDS);
const ALLOWED_REASON_SET: ReadonlySet<string> = new Set<string>(ALLOWED_REPORT_REASONS);
const ALLOWED_HUB_MODE_SET: ReadonlySet<string> = new Set<string>(HUB_MODES);
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set<string>(['__proto__', 'constructor', 'prototype']);

export function isAllowedPublicInstrument(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  return ALLOWED_INSTRUMENT_SET.has(raw.trim().toLowerCase());
}

export function isAllowedPublicArticulation(raw: string): raw is PublicArticulation {
  return typeof raw === 'string' && ALLOWED_ARTICULATION_SET.has(raw);
}

export function isAllowedPublicKind(raw: unknown): raw is PublicModuleKind {
  return typeof raw === 'string' && ALLOWED_KIND_SET.has(raw);
}

export function isAllowedReportReason(raw: unknown): raw is HubReportReason {
  return typeof raw === 'string' && ALLOWED_REASON_SET.has(raw);
}

export function isHubMode(raw: unknown): raw is HubMode {
  return typeof raw === 'string' && ALLOWED_HUB_MODE_SET.has(raw);
}

export function validatePublicTags(
  raw: unknown,
): { ok: true; tags: PublicHubTag[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'Tags must be an array.' };
  }
  if (raw.length > MAX_PUBLIC_TAGS) {
    return { ok: false, error: `At most ${MAX_PUBLIC_TAGS} public tags are allowed.` };
  }
  const seen = new Set<PublicHubTag>();
  const tags: PublicHubTag[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      return { ok: false, error: 'Every tag must be a string.' };
    }
    const norm = entry.trim().toLowerCase();
    if (!ALLOWED_TAG_SET.has(norm)) {
      return { ok: false, error: `Disallowed public tag "${norm.slice(0, 32)}".` };
    }
    const tag = norm as PublicHubTag;
    if (!seen.has(tag)) {
      seen.add(tag);
      tags.push(tag);
    }
  }
  return { ok: true, tags };
}

export function createVoiceSlotMapper(): (rawVoice: unknown) => string | undefined {
  const slots = new Map<string, string>();
  return (rawVoice: unknown): string | undefined => {
    if (typeof rawVoice !== 'string') return undefined;
    const key = rawVoice.trim();
    if (!key) return undefined;
    const existing = slots.get(key);
    if (existing !== undefined) return existing;
    const idx = Math.min(PUBLIC_MAX_VOICE_SLOTS, slots.size + 1);
    const slot = `v${idx}`;
    slots.set(key, slot);
    return slot;
  };
}

function clampFinite4(raw: unknown, lo: number, hi: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.round(Math.max(lo, Math.min(hi, raw)) * 10_000) / 10_000;
}

/**
 * Shared public-mode mixer sanitizer used identically by both the Cloudflare Worker
 * edge validator and client public preflight so zero arbitrary strings survive in `mix`.
 */
export function sanitizePublicMix(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof src.preset === 'string') {
    const p = src.preset.trim();
    if (ALLOWED_MIX_PRESET_SET.has(p)) out.preset = p;
  }
  if (typeof src.irPreset === 'string') {
    const ir = src.irPreset.trim();
    if (ALLOWED_IR_PRESET_SET.has(ir)) out.irPreset = ir;
  }
  const rev = clampFinite4(src.reverbWet, 0, 0.75); if (rev !== undefined) out.reverbWet = rev;
  const dt = clampFinite4(src.delayTimeSec, 0.01, 2.0); if (dt !== undefined) out.delayTimeSec = dt;
  const df = clampFinite4(src.delayFeedback, 0, 0.85); if (df !== undefined) out.delayFeedback = df;
  const dw = clampFinite4(src.delayWet, 0, 0.65); if (dw !== undefined) out.delayWet = dw;
  const sym = clampFinite4(src.sympatheticAmount, 0, 0.14); if (sym !== undefined) out.sympatheticAmount = sym;
  const tilt = clampFinite4(src.masterTiltDb, -4, 4); if (tilt !== undefined) out.masterTiltDb = tilt;
  const glue = clampFinite4(src.masterGlue, 0, 1); if (glue !== undefined) out.masterGlue = glue;
  const ceil = clampFinite4(src.masterCeilingDb, -12, -0.5); if (ceil !== undefined) out.masterCeilingDb = ceil;

  if (src.channels && typeof src.channels === 'object' && !Array.isArray(src.channels)) {
    const chansOut = Object.create(null) as Record<string, Record<string, unknown>>;
    let count = 0;
    for (const [k, v] of Object.entries(src.channels as Record<string, unknown>)) {
      const key = k.trim().toLowerCase();
      if (!key || FORBIDDEN_KEYS.has(key) || !ALLOWED_INSTRUMENT_SET.has(key)) continue;
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const c = v as Record<string, unknown>;
      const co: Record<string, unknown> = {};
      const gain = clampFinite4(c.gain, 0, 1.25); if (gain !== undefined) co.gain = gain;
      if (typeof c.mute === 'boolean') co.mute = c.mute;
      if (typeof c.solo === 'boolean') co.solo = c.solo;
      const pan = clampFinite4(c.pan, -1, 1); if (pan !== undefined) co.pan = pan;
      const width = clampFinite4(c.width, 0, 2); if (width !== undefined) co.width = width;
      const eqL = clampFinite4(c.eqLowDb, -12, 6); if (eqL !== undefined) co.eqLowDb = eqL;
      const eqLM = clampFinite4(c.eqLowMidDb, -12, 6); if (eqLM !== undefined) co.eqLowMidDb = eqLM;
      const eqHM = clampFinite4(c.eqHighMidDb, -12, 6); if (eqHM !== undefined) co.eqHighMidDb = eqHM;
      const eqH = clampFinite4(c.eqHighDb, -12, 6); if (eqH !== undefined) co.eqHighDb = eqH;
      const comp = clampFinite4(c.compAmount, 0, 1); if (comp !== undefined) co.compAmount = comp;
      const rs = clampFinite4(c.reverbSend, 0, 1); if (rs !== undefined) co.reverbSend = rs;
      const ds = clampFinite4(c.delaySend, 0, 1); if (ds !== undefined) co.delaySend = ds;
      if (c.purityMode === 'pure' || c.purityMode === 'expressive') co.purityMode = c.purityMode;
      const hc = clampFinite4(c.humanizeCents, 0, 15); if (hc !== undefined) co.humanizeCents = hc;
      const hm = clampFinite4(c.humanizeMs, 0, 25); if (hm !== undefined) co.humanizeMs = hm;
      const vd = clampFinite4(c.vibratoDepthCents, 0, 100); if (vd !== undefined) co.vibratoDepthCents = vd;
      const vr = clampFinite4(c.vibratoRateHz, 0.1, 20); if (vr !== undefined) co.vibratoRateHz = vr;
      if (c.engine === 'auto' || c.engine === 'worklet' || c.engine === 'webaudio') co.engine = c.engine;
      // Intentionally omit `synthPreset` in public mode so zero free-form strings exist in `mix`.
      if (Object.keys(co).length > 0) {
        chansOut[key] = co;
        count++;
      }
    }
    if (count > 0) out.channels = chansOut;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// ---- Exact ratio & musicological analysis helpers ----

export interface ExactRatio {
  n: bigint;
  d: bigint;
}

export interface PublicEvaluatedNote {
  id: number;
  startSec: number;
  durSec: number;
  freqHz: number;
  amp: number;
  attack?: number | null;
  release?: number | null;
  freqRat?: ExactRatio | null;
}

export type PublicTuningSlug =
  | '3-limit'
  | '5-limit'
  | '7-limit'
  | '11-limit'
  | '13-limit'
  | 'just-intonation'
  | '12-tet'
  | 'edo'
  | 'bohlen-pierce'
  | 'microtonal';

export type PublicTuningLabel =
  | '3-Limit'
  | '5-Limit'
  | '7-Limit'
  | '11-Limit'
  | '13-Limit'
  | 'Just Intonation'
  | '12-TET'
  | '19-EDO'
  | '22-EDO'
  | '24-EDO'
  | '31-EDO'
  | '41-EDO'
  | '53-EDO'
  | 'Bohlen-Pierce'
  | 'Microtonal';

export interface PublicScoreAnalysis {
  soundingCount: number;
  maxPolyphony: number;
  durationSec: number;
  minHz: number;
  maxHz: number;
  peakOnsetsPerSec: number;
  tuningSlug: PublicTuningSlug;
  tuningLabel: PublicTuningLabel;
  ratioSignature: string | null;
  pitchClassesCents: number[];
  structuralCanonical: string;
  pitchContourCanonical: string;
}

const EPS = 1e-9;

function bigAbs(n: bigint): bigint {
  return n < 0n ? -n : n;
}

function smallPolicyGcd(a: number, b: number): number {
  let x = a;
  let y = b;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function bigGcd(a: bigint, b: bigint): bigint {
  let x = bigAbs(a);
  let y = bigAbs(b);
  if (x < y) { const tmp = x; x = y; y = tmp; }
  while (y > 0x1fffffffffffffn) {
    const t = x % y;
    x = y;
    y = t;
  }
  if (y === 0n) return x === 0n ? 1n : x;
  return BigInt(smallPolicyGcd(Number(y), Number(x % y)));
}

function reducePosRat(n: bigint, d: bigint): ExactRatio {
  const g = bigGcd(n, d);
  return { n: n / g, d: d / g };
}

/**
 * Recover an exact small-integer ratio `p/q` (`1 <= p, q <= maxDen`) via continued
 * fractions when `x` matches `p/q` to machine precision (`<= 1e-11` relative error).
 * Handles Just Intonation pieces anchored to an irrational concert pitch such as
 * `base.f = 440 * 2^(-7/12)` while never matching algebraic EDO/BP steps.
 */
function recoverExactSmallRatio(x: number, maxDen = 4096): ExactRatio | null {
  if (!Number.isFinite(x) || x <= 0) return null;
  let rem = x;
  let p0 = 0;
  let q0 = 1;
  let p1 = 1;
  let q1 = 0;
  for (let step = 0; step < 24; step++) {
    const a = Math.floor(rem);
    if (!Number.isFinite(a) || a < 0 || a > 1_000_000) break;
    const p2 = a * p1 + p0;
    const q2 = a * q1 + q0;
    if (q2 > maxDen || p2 > maxDen * 128) break;
    if (q2 > 0 && p2 > 0) {
      const approx = p2 / q2;
      if (Math.abs(x - approx) <= 1e-11 * x) {
        return reducePosRat(BigInt(p2), BigInt(q2));
      }
    }
    const frac = rem - a;
    if (frac <= 1e-13) break;
    p0 = p1;
    q0 = q1;
    p1 = p2;
    q1 = q2;
    rem = 1 / frac;
  }
  return null;
}

const JI_ODD_POWERS: ReadonlyArray<readonly [number, bigint, bigint]> = [
  [3, 3n, 847_288_609_443n],       // 3^25
  [5, 5n, 762_939_453_125n],       // 5^17
  [7, 7n, 678_223_072_849n],       // 7^14
  [11, 11n, 285_311_670_611n],     // 11^11
  [13, 13n, 137_858_491_849n],     // 13^10
];

function factorUpTo13(val: bigint): { maxPrime: number; cofactor: bigint } {
  let n = bigAbs(val);
  let maxPrime = 1;
  if (n > 0n && (n & 1n) === 0n) {
    maxPrime = 2;
    while ((n & 0xffffffffn) === 0n) n >>= 32n;
    while ((n & 1n) === 0n) n >>= 1n;
  }
  for (const [pNum, pBig, pChunk] of JI_ODD_POWERS) {
    if (n === 1n) break;
    if (n % pBig === 0n) {
      maxPrime = pNum;
      while (n >= pChunk && n % pChunk === 0n) n /= pChunk;
      while (n % pBig === 0n) n /= pBig;
    }
  }
  return { maxPrime, cofactor: n };
}

function fitsStepGrid(centsFromMin: ReadonlyArray<number>, stepCents: number, tolCents: number): boolean {
  for (let i = 0; i < centsFromMin.length; i++) {
    const c = centsFromMin[i];
    const nearest = Math.round(c / stepCents) * stepCents;
    if (Math.abs(c - nearest) > tolCents) return false;
  }
  return true;
}

const BP_STEP_CENTS = (1200 * Math.log2(3)) / 13; // ~146.3042308358 cents
const STANDARD_EDOS: ReadonlyArray<readonly [number, PublicTuningLabel]> = [
  [19, '19-EDO'],
  [22, '22-EDO'],
  [24, '24-EDO'],
  [31, '31-EDO'],
  [41, '41-EDO'],
  [53, '53-EDO'],
];

function classifyTuningAndSignature(
  sounding: ReadonlyArray<PublicEvaluatedNote>,
  minHz: number,
  minNote: PublicEvaluatedNote,
): { tuningSlug: PublicTuningSlug; tuningLabel: PublicTuningLabel; ratioSignature: string | null } {
  const centsFromMin = sounding.map((n) => 1200 * Math.log2(n.freqHz / minHz));

  // Attempt exact relative ratios relative to the lowest sounding pitch.
  let relRats: ExactRatio[] | null = [];
  if (sounding.every((n) => n.freqRat != null && n.freqRat.n > 0n && n.freqRat.d > 0n) && minNote.freqRat) {
    const baseN = minNote.freqRat.n;
    const baseD = minNote.freqRat.d;
    for (const n of sounding) {
      const r = n.freqRat!;
      const g1 = bigGcd(r.n, baseN);
      const g2 = bigGcd(baseD, r.d);
      relRats.push({ n: (r.n / g1) * (baseD / g2), d: (r.d / g2) * (baseN / g1) });
    }
  } else {
    for (const n of sounding) {
      const rec = recoverExactSmallRatio(n.freqHz / minHz, 4096);
      if (!rec) {
        relRats = null;
        break;
      }
      relRats.push(rec);
    }
  }

  let ratioSignature: string | null = null;
  if (relRats !== null && sounding.length <= 6) {
    // Deduplicate identical relative ratios and sort ascending.
    const uniqMap = new Map<string, ExactRatio>();
    for (const r of relRats) {
      const key = `${r.n}/${r.d}`;
      if (!uniqMap.has(key)) uniqMap.set(key, r);
    }
    const uniq = [...uniqMap.values()].sort((a, b) => {
      const lhs = a.n * b.d;
      const rhs = b.n * a.d;
      return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
    });
    const list = uniq.length >= 2 ? uniq : relRats.slice(0, 2);
    let lcmDen = 1n;
    let withinCap = true;
    for (const r of list) {
      lcmDen = (lcmDen / bigGcd(lcmDen, r.d)) * r.d;
      if (lcmDen > 999n) {
        withinCap = false;
        break;
      }
    }
    if (withinCap) {
      const comps = list.map((r) => (r.n * lcmDen) / r.d);
      let gAll = comps[0] ?? 1n;
      for (let i = 1; i < comps.length; i++) gAll = bigGcd(gAll, comps[i]);
      const reduced = comps.map((c) => c / gAll);
      if (reduced.every((c) => c >= 1n && c <= 999n)) {
        ratioSignature = reduced.map((c) => c.toString()).join(':');
      }
    }
  }

  if (relRats !== null) {
    let maxPrime = 1;
    let hasCofactor = false;
    let allSmallComponents = true;
    for (const r of relRats) {
      if (r.n > 2048n || r.d > 2048n) allSmallComponents = false;
      const fn = factorUpTo13(r.n);
      const fd = factorUpTo13(r.d);
      if (fn.maxPrime > maxPrime) maxPrime = fn.maxPrime;
      if (fd.maxPrime > maxPrime) maxPrime = fd.maxPrime;
      if (fn.cofactor > 1n || fd.cofactor > 1n) hasCofactor = true;
    }
    if (!hasCofactor) {
      if (maxPrime <= 3) return { tuningSlug: '3-limit', tuningLabel: '3-Limit', ratioSignature };
      if (maxPrime === 5) return { tuningSlug: '5-limit', tuningLabel: '5-Limit', ratioSignature };
      if (maxPrime === 7) return { tuningSlug: '7-limit', tuningLabel: '7-Limit', ratioSignature };
      if (maxPrime === 11) return { tuningSlug: '11-limit', tuningLabel: '11-Limit', ratioSignature };
      return { tuningSlug: '13-limit', tuningLabel: '13-Limit', ratioSignature };
    }
    // True higher-prime harmonic JI (e.g. 17/16, 19/16, tesla.json) vs rounded decimal 12-TET literals.
    if (allSmallComponents && !fitsStepGrid(centsFromMin, 100, 0.75)) {
      return { tuningSlug: 'just-intonation', tuningLabel: 'Just Intonation', ratioSignature };
    }
  }

  if (fitsStepGrid(centsFromMin, 100, 1.5)) {
    return { tuningSlug: '12-tet', tuningLabel: '12-TET', ratioSignature: null };
  }
  if (fitsStepGrid(centsFromMin, BP_STEP_CENTS, 1.5)) {
    return { tuningSlug: 'bohlen-pierce', tuningLabel: 'Bohlen-Pierce', ratioSignature: null };
  }
  for (const [edo, label] of STANDARD_EDOS) {
    if (fitsStepGrid(centsFromMin, 1200 / edo, 1.2)) {
      return { tuningSlug: 'edo', tuningLabel: label, ratioSignature: null };
    }
  }
  return { tuningSlug: 'microtonal', tuningLabel: 'Microtonal', ratioSignature };
}

/**
 * Detect 2D glyph banners, dot-matrix pixel drawings, and checkerboard/bitmap lattices
 * on the piano roll (at any zoom/duration scale and even when diluted with drone notes)
 * while guaranteeing zero false positives on real musical scores and chord progressions.
 */
export function detectPianoRollRaster(
  sounding: ReadonlyArray<PublicEvaluatedNote>,
): { raster: true; reason: string } | { raster: false } {
  if (sounding.length < 18) return { raster: false };

  let minStart = Infinity;
  let maxEnd = -Infinity;
  for (const n of sounding) {
    if (n.startSec < minStart) minStart = n.startSec;
    const endSec = n.startSec + n.durSec;
    if (endSec > maxEnd) maxEnd = endSec;
  }
  const totalSpan = Math.max(0.01, maxEnd - minStart);
  const maxPixelDur = Math.max(0.85 + EPS, Math.min(4.0, totalSpan / 3 + EPS));

  // Evaluate 2D pitch×time glyph/lattice geometry across:
  //   1. Sub-250ms staccato subset (dilution-proof against long pedal/drone notes)
  //   2. All bounded pixel-cell notes (<= maxPixelDur, including overlapping held dots)
  const candidates: PublicEvaluatedNote[][] = [];
  const shortNotes = sounding.filter((n) => n.durSec <= 0.25 + EPS);
  if (shortNotes.length >= 18) {
    candidates.push(shortNotes);
  }
  const cellNotes = sounding.filter((n) => n.durSec <= maxPixelDur);
  if (cellNotes.length >= 18 && cellNotes.length !== shortNotes.length) {
    candidates.push(cellNotes);
  }

  const findNearestIdx = (centers: ReadonlyArray<number>, val: number): number => {
    let lo = 0;
    let hi = centers.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (centers[mid] < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(centers[lo - 1] - val) <= Math.abs(centers[lo] - val)) {
      return lo - 1;
    }
    return lo;
  };

  for (const subset of candidates) {
    if (subset.length < 18) continue;

    const sortedDurs = subset.map((n) => n.durSec).sort((a, b) => a - b);
    const medianDur = sortedDurs[sortedDurs.length >> 1];

    const onsetsSorted = subset.map((n) => n.startSec).sort((a, b) => a - b);
    const posOnsetGaps: number[] = [];
    for (let i = 1; i < onsetsSorted.length; i++) {
      const gap = onsetsSorted[i] - onsetsSorted[i - 1];
      if (gap > 0.02) posOnsetGaps.push(gap);
    }
    posOnsetGaps.sort((a, b) => a - b);
    const medianOnsetGap = posOnsetGaps.length > 0 ? posOnsetGaps[posOnsetGaps.length >> 1] : medianDur;
    const colTolSec = Math.max(0.015, Math.min(0.12, 0.25 * Math.min(medianDur, medianOnsetGap)));

    const pitchCentsSorted = subset
      .map((n) => 1200 * Math.log2(n.freqHz))
      .sort((a, b) => a - b);
    const rowCenters: number[] = [];
    for (const c of pitchCentsSorted) {
      if (rowCenters.length === 0 || c - rowCenters[rowCenters.length - 1] > 18) {
        rowCenters.push(c);
      }
    }

    const colCenters: number[] = [];
    for (const t of onsetsSorted) {
      if (colCenters.length === 0 || t - colCenters[colCenters.length - 1] > colTolSec) {
        colCenters.push(t);
      }
    }

    const numRows = rowCenters.length;
    const numCols = colCenters.length;
    if (numRows < 5 || numCols < 6) continue;

    const colRows = Array.from({ length: numCols }, () => new Set<number>());
    for (const n of subset) {
      const rIdx = findNearestIdx(rowCenters, 1200 * Math.log2(n.freqHz));
      const cIdx = findNearestIdx(colCenters, n.startSec);
      colRows[cIdx].add(rIdx);
    }

    const fullStemThreshold = Math.max(5, numRows - 2);

    let occupiedCells = 0;
    let nonEmptyCols = 0;
    let fullStemCols = 0;
    let thinCrossbarCols = 0;
    let borderSpanCrossbarCols = 0;
    let maxRowsInCol = 0;
    let parity0 = 0;
    let parity1 = 0;
    for (let c = 0; c < numCols; c++) {
      const rows = colRows[c];
      if (rows.size === 0) continue;
      nonEmptyCols++;
      occupiedCells += rows.size;
      if (rows.size >= fullStemThreshold) fullStemCols++;
      if (rows.size >= 1 && rows.size <= 3) thinCrossbarCols++;
      if (rows.size >= 2 && rows.size <= 3 && rows.has(0) && rows.has(numRows - 1)) {
        borderSpanCrossbarCols++;
      }
      if (rows.size > maxRowsInCol) maxRowsInCol = rows.size;
      for (const r of rows) {
        if (((c + r) & 1) === 0) parity0++;
        else parity1++;
      }
    }
    if (occupiedCells < 24 || nonEmptyCols < 6) continue;

    const colGaps: number[] = [];
    for (let c = 1; c < numCols; c++) {
      colGaps.push(colCenters[c] - colCenters[c - 1]);
    }
    colGaps.sort((a, b) => a - b);
    const medianColStep = colGaps.length > 0 ? colGaps[colGaps.length >> 1] : medianDur;

    let pixelBoundedCount = 0;
    let detachedCount = 0;
    const pixelDurLimit = Math.max(0.80 + EPS, 2.1 * medianColStep + EPS);
    const detachedDurLimit = Math.max(0.22 + EPS, 0.72 * medianColStep + EPS);
    for (const n of subset) {
      if (n.durSec <= pixelDurLimit) pixelBoundedCount++;
      if (n.durSec <= detachedDurLimit) detachedCount++;
    }
    const pixelBoundedShare = pixelBoundedCount / subset.length;
    const detachedShare = detachedCount / subset.length;

    const rowGaps: number[] = [];
    for (let r = 1; r < numRows; r++) {
      rowGaps.push(rowCenters[r] - rowCenters[r - 1]);
    }
    rowGaps.sort((a, b) => a - b);
    const medianRowGap = rowGaps[rowGaps.length >> 1] ?? 100;
    let uniformRowGaps = 0;
    for (const rg of rowGaps) {
      if (Math.abs(rg - medianRowGap) <= 10) uniformRowGaps++;
    }
    const uniformRowGapShare = rowGaps.length > 0 ? uniformRowGaps / rowGaps.length : 0;

    const meanColDensity = occupiedCells / nonEmptyCols;
    const maxParityShare = Math.max(parity0, parity1) / occupiedCells;

    // Conservative zero-false-positive automated pixel-dump rules (ratio-wheel card badges and
    // community reports handle subjective or hand-warped drawings without risking musical false positives):
    // 1. Detached 2D checkerboard / dither parity lattice ((col + row) % 2 === const):
    const isCheckerboard =
      numRows >= 5
      && occupiedCells >= 24
      && detachedShare >= 0.75
      && maxParityShare >= 0.82
      && meanColDensity >= 1.5;

    // 2. Detached equal-step pitch-row pixel matrix (>= 6 evenly spaced pitch tracks with >= 5-row vertical stems
    //    and top+bottom frame-border crossbars; never fires on equal-step or cluster chord+melody writing):
    const isUniformPixelMatrix =
      numRows >= 6
      && nonEmptyCols >= 8
      && occupiedCells >= 24
      && detachedShare >= 0.75
      && uniformRowGapShare >= 0.85
      && maxRowsInCol >= 5
      && fullStemCols >= 3
      && thinCrossbarCols >= 2
      && borderSpanCrossbarCols >= 3;

    // 3. Dense adjacent-semitone chromatic bitmap banner (>= 7 consecutive ~100-cent tracks with >= 6-semitone
    //    cluster stems interleaved with top+bottom frame-border crossbars):
    const isChromaticClusterBitmap =
      numRows >= 7
      && nonEmptyCols >= 8
      && occupiedCells >= 30
      && pixelBoundedShare >= 0.80
      && uniformRowGapShare >= 0.90
      && medianRowGap <= 125
      && maxRowsInCol >= 6
      && fullStemCols >= 3
      && thinCrossbarCols >= 3
      && borderSpanCrossbarCols >= 3;

    if (isCheckerboard || isUniformPixelMatrix || isChromaticClusterBitmap) {
      return {
        raster: true,
        reason: 'Rejected non-musical 2D dot-matrix / bitmap pattern on the piano roll.',
      };
    }
  }

  return { raster: false };
}

function snapRound(x: number): number {
  const r = Math.round(x + 1e-9);
  return r === 0 ? 0 : r;
}

export function analyzePublicScoreEvents(
  events: ReadonlyArray<PublicEvaluatedNote>,
  _opts?: { baseFreqHz?: number; baseRat?: ExactRatio | null },
): { ok: true; analysis: PublicScoreAnalysis } | { ok: false; error: string } {
  if (events.length > PUBLIC_MAX_NOTES) {
    return { ok: false, error: `Score exceeds public hub limit of ${PUBLIC_MAX_NOTES} notes.` };
  }

  const sounding: PublicEvaluatedNote[] = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!Number.isFinite(ev.startSec) || ev.startSec < -EPS || ev.startSec > PUBLIC_MAX_START_SEC + EPS) {
      return {
        ok: false,
        error: `Note [${ev.id}] startTime must be within [0, ${PUBLIC_MAX_START_SEC}] seconds.`,
      };
    }
    if (!Number.isFinite(ev.durSec) || ev.durSec < PUBLIC_MIN_NOTE_DUR_SEC - EPS || ev.durSec > PUBLIC_MAX_NOTE_DUR_SEC + EPS) {
      return {
        ok: false,
        error: `Note [${ev.id}] duration must be within [${PUBLIC_MIN_NOTE_DUR_SEC}, ${PUBLIC_MAX_NOTE_DUR_SEC}] seconds.`,
      };
    }
    if (!Number.isFinite(ev.freqHz) || ev.freqHz < PUBLIC_MIN_FREQ_HZ - EPS || ev.freqHz > PUBLIC_MAX_FREQ_HZ + EPS) {
      return {
        ok: false,
        error: `Note [${ev.id}] frequency must be within [${PUBLIC_MIN_FREQ_HZ}, ${PUBLIC_MAX_FREQ_HZ}] Hz.`,
      };
    }
    if (!Number.isFinite(ev.amp) || ev.amp < -EPS || ev.amp > PUBLIC_MAX_AMPLITUDE + EPS) {
      return {
        ok: false,
        error: `Note [${ev.id}] amplitude must be within [0, ${PUBLIC_MAX_AMPLITUDE}].`,
      };
    }
    if (ev.attack !== undefined && ev.attack !== null) {
      if (!Number.isFinite(ev.attack) || ev.attack < -EPS || ev.attack > PUBLIC_MAX_ATTACK_SHARE + EPS) {
        return {
          ok: false,
          error: `Note [${ev.id}] attack share must be within [0, ${PUBLIC_MAX_ATTACK_SHARE}].`,
        };
      }
    }
    if (ev.release !== undefined && ev.release !== null) {
      if (!Number.isFinite(ev.release) || ev.release < -EPS || ev.release > PUBLIC_MAX_RELEASE_SHARE + EPS) {
        return {
          ok: false,
          error: `Note [${ev.id}] release share must be within [0, ${PUBLIC_MAX_RELEASE_SHARE}].`,
        };
      }
    }
    const endSec = ev.startSec + ev.durSec;
    if (!Number.isFinite(endSec) || endSec > PUBLIC_MAX_DURATION_SEC + EPS) {
      return {
        ok: false,
        error: `Note [${ev.id}] extends past the ${PUBLIC_MAX_DURATION_SEC}s public score duration cap.`,
      };
    }
    if (ev.amp >= PUBLIC_SOUNDING_MIN_AMP - EPS && ev.durSec >= PUBLIC_MIN_NOTE_DUR_SEC - EPS) {
      sounding.push({
        ...ev,
        startSec: ev.startSec < 0 ? 0 : ev.startSec,
        durSec: ev.durSec < PUBLIC_MIN_NOTE_DUR_SEC ? PUBLIC_MIN_NOTE_DUR_SEC : ev.durSec,
      });
    }
  }

  if (sounding.length < PUBLIC_MIN_SOUNDING_NOTES) {
    return {
      ok: false,
      error: `Public modules must contain at least ${PUBLIC_MIN_SOUNDING_NOTES} audible notes.`,
    };
  }
  if (sounding.length > PUBLIC_MAX_NOTES) {
    return {
      ok: false,
      error: `Score exceeds public hub limit of ${PUBLIC_MAX_NOTES} sounding notes.`,
    };
  }

  let minStartSec = Infinity;
  let maxEndSec = 0;
  let minHz = Infinity;
  let maxHz = -Infinity;
  let minNote = sounding[0];
  const sweep: Array<{ tick: number; delta: number }> = [];

  for (const n of sounding) {
    if (n.startSec < minStartSec) minStartSec = n.startSec;
    const end = n.startSec + n.durSec;
    if (end > maxEndSec) maxEndSec = end;
    if (n.freqHz < minHz) {
      minHz = n.freqHz;
      minNote = n;
    }
    if (n.freqHz > maxHz) maxHz = n.freqHz;
    const sTick = Math.round(n.startSec * 1e9);
    const eTick = Math.round(end * 1e9);
    sweep.push({ tick: sTick, delta: 1 }, { tick: eTick, delta: -1 });
  }

  if (maxEndSec < PUBLIC_MIN_DURATION_SEC - EPS || maxEndSec > PUBLIC_MAX_DURATION_SEC + EPS) {
    return {
      ok: false,
      error: `Total score duration (${maxEndSec.toFixed(2)}s) must be within [${PUBLIC_MIN_DURATION_SEC}, ${PUBLIC_MAX_DURATION_SEC}] seconds.`,
    };
  }

  if (maxHz / minHz > PUBLIC_MAX_PITCH_SPAN_RATIO + EPS) {
    return {
      ok: false,
      error: `Pitch span ratio (${(maxHz / minHz).toFixed(1)}x) exceeds maximum ${PUBLIC_MAX_PITCH_SPAN_RATIO}x.`,
    };
  }

  // Exact sweep-line polyphony: end (-1) sorts before start (+1) at equal timestamps.
  sweep.sort((a, b) => a.tick - b.tick || a.delta - b.delta);
  let activeVoices = 0;
  let maxPolyphony = 0;
  for (const ev of sweep) {
    activeVoices += ev.delta;
    if (activeVoices > maxPolyphony) maxPolyphony = activeVoices;
  }
  if (maxPolyphony > PUBLIC_MAX_POLYPHONY) {
    return {
      ok: false,
      error: `Peak simultaneous polyphony (${maxPolyphony}) exceeds public hub limit of ${PUBLIC_MAX_POLYPHONY}.`,
    };
  }

  // Sliding onset density windows: [t, t + 1.0) <= 32 and [t, t + 0.1) <= 16.
  const onsetTicks = sounding.map((n) => Math.round(n.startSec * 1e9)).sort((a, b) => a - b);
  let peakOnsetsPerSec = 0;
  let peakOnsets100ms = 0;
  let r1 = 0;
  let r100 = 0;
  for (let i = 0; i < onsetTicks.length; i++) {
    const t0 = onsetTicks[i];
    while (r1 < onsetTicks.length && onsetTicks[r1] < t0 + 1_000_000_000) r1++;
    if (r1 - i > peakOnsetsPerSec) peakOnsetsPerSec = r1 - i;
    while (r100 < onsetTicks.length && onsetTicks[r100] < t0 + 100_000_000) r100++;
    if (r100 - i > peakOnsets100ms) peakOnsets100ms = r100 - i;
  }
  if (peakOnsets100ms > PUBLIC_MAX_ONSETS_PER_100MS) {
    return {
      ok: false,
      error: `Onset burst (${peakOnsets100ms} notes within 100 ms) exceeds public hub limit of ${PUBLIC_MAX_ONSETS_PER_100MS}.`,
    };
  }
  if (peakOnsetsPerSec > PUBLIC_MAX_ONSETS_PER_SEC) {
    return {
      ok: false,
      error: `Onset rate (${peakOnsetsPerSec} notes/sec) exceeds public hub limit of ${PUBLIC_MAX_ONSETS_PER_SEC}/sec.`,
    };
  }

  // Minimum musical floor / anti-constant-spam:
  const totalPitchSpanCents = 1200 * Math.log2(maxHz / minHz);
  const maxOnsetSpanTicks = onsetTicks[onsetTicks.length - 1] - onsetTicks[0];
  if (maxOnsetSpanTicks < 1_000_000 && totalPitchSpanCents < 1) {
    return {
      ok: false,
      error: 'All sounding notes collapse onto a single identical (onset, pitch) event.',
    };
  }
  if (sounding.length >= 8 && totalPitchSpanCents < 5 - 1e-6) {
    return {
      ok: false,
      error: 'Scores with 8 or more notes must include at least 2 distinct pitches separated by >= 5 cents.',
    };
  }

  const rasterCheck = detectPianoRollRaster(sounding);
  if (rasterCheck.raster) {
    return { ok: false, error: rasterCheck.reason };
  }

  const { tuningSlug, tuningLabel, ratioSignature } = classifyTuningAndSignature(sounding, minHz, minNote);

  // Up to 24 sorted deduplicated pitch classes in [0, 1200) rounded to 0.1 cents relative to minHz.
  const pcCounts = new Map<number, number>();
  for (const n of sounding) {
    const rawCents = 1200 * Math.log2(n.freqHz / minHz);
    const folded = ((rawCents % 1200) + 1200) % 1200;
    const tenths = Math.round(folded * 10) % 12_000;
    pcCounts.set(tenths, (pcCounts.get(tenths) ?? 0) + 1);
  }
  let chosenTenths = [...pcCounts.keys()].sort((a, b) => a - b);
  if (chosenTenths.length > 24) {
    chosenTenths = chosenTenths
      .sort((a, b) => (pcCounts.get(b)! - pcCounts.get(a)!) || (a - b))
      .slice(0, 24)
      .sort((a, b) => a - b);
  }
  const pitchClassesCents = chosenTenths.map((t) => t / 10);

  // Transposition-, tempo-, time-offset-, color-, instrument-, voice-, and ID-invariant fingerprint.
  const sortedDurs = sounding.map((n) => n.durSec).sort((a, b) => a - b);
  const mid = sortedDurs.length >> 1;
  const medianDurSec = sortedDurs.length % 2 === 1
    ? sortedDurs[mid]
    : 0.5 * (sortedDurs[mid - 1] + sortedDurs[mid]);

  // Subtracting log2(minHz) first eliminates common scale drift before taking the mean,
  // while remaining algebraically identical to `1200 * log2(freqHz_i) - meanCents`.
  const relCents = sounding.map((n) => {
    if (
      n.freqRat
      && minNote.freqRat
      && n.freqRat.n > 0n
      && minNote.freqRat.n > 0n
      && n.freqRat.n <= 0xffffffffffffffffn
      && n.freqRat.d <= 0xffffffffffffffffn
      && minNote.freqRat.n <= 0xffffffffffffffffn
      && minNote.freqRat.d <= 0xffffffffffffffffn
    ) {
      const rr = reducePosRat(n.freqRat.n * minNote.freqRat.d, n.freqRat.d * minNote.freqRat.n);
      if (rr.n <= 9_007_199_254_740_991n && rr.d <= 9_007_199_254_740_991n) {
        return 1200 * Math.log2(Number(rr.n) / Number(rr.d));
      }
    }
    return 1200 * Math.log2(n.freqHz / minHz);
  });
  let sumCents = 0;
  for (const c of relCents) sumCents += c;
  const meanCents = sumCents / relCents.length;

  const tuples: Array<{ s: number; p: number; d: number }> = [];
  for (let i = 0; i < sounding.length; i++) {
    const n = sounding[i];
    const normStartInt = snapRound(((n.startSec - minStartSec) / medianDurSec) * 500);
    const normPitchHalfCents = snapRound((relCents[i] - meanCents) * 2);
    const normDurInt = snapRound((n.durSec / medianDurSec) * 500);
    tuples.push({ s: normStartInt, p: normPitchHalfCents, d: normDurInt });
  }
  tuples.sort((a, b) => a.s - b.s || a.p - b.p || a.d - b.d);
  const structuralCanonical = 'v1|' + tuples.map((t) => `${t.s},${t.p},${t.d}`).join(';');

  // Duration- and rhythm-jitter-insensitive ordinal pitch-contour fingerprint (10-cent bins grouped by
  // simultaneous onset clusters within 35 ms), used per-author to block trivial 1-note-length quarantine evasion.
  const onsetOrder = sounding
    .map((n, idx) => ({ startSec: n.startSec, cents: relCents[idx] - meanCents }))
    .sort((a, b) => a.startSec - b.startSec || a.cents - b.cents);
  const contourSteps: string[] = [];
  let clusterStart = onsetOrder[0].startSec;
  let clusterBins: number[] = [];
  const flushCluster = () => {
    if (clusterBins.length === 0) return;
    clusterBins.sort((a, b) => a - b);
    contourSteps.push(clusterBins.join(','));
    clusterBins = [];
  };
  for (const item of onsetOrder) {
    if (item.startSec - clusterStart > 0.035 && clusterBins.length > 0) {
      flushCluster();
      clusterStart = item.startSec;
    }
    clusterBins.push(snapRound(item.cents / 10));
  }
  flushCluster();
  const pitchContourCanonical = 'pc1|' + contourSteps.join(';');

  return {
    ok: true,
    analysis: {
      soundingCount: sounding.length,
      maxPolyphony,
      durationSec: Math.round(maxEndSec * 1000) / 1000,
      minHz: Math.round(minHz * 100) / 100,
      maxHz: Math.round(maxHz * 100) / 100,
      peakOnsetsPerSec,
      tuningSlug,
      tuningLabel,
      ratioSignature,
      pitchClassesCents,
      structuralCanonical,
      pitchContourCanonical,
    },
  };
}

function flattenPitchContourBins(contour: string): number[] | null {
  if (typeof contour !== 'string' || !contour.startsWith('pc1|')) return null;
  const body = contour.slice(4);
  if (!body) return null;
  const out: number[] = [];
  for (const step of body.split(';')) {
    if (!step) continue;
    for (const tok of step.split(',')) {
      if (!tok) continue;
      const v = Number(tok);
      if (!Number.isInteger(v)) return null;
      out.push(v);
      if (out.length > PUBLIC_MAX_NOTES) return null;
    }
  }
  return out;
}

/**
 * Per-author near-duplicate pitch-contour matcher (>= 5 notes, >= 80% ordered
 * Sørensen–Dice overlap within ±10 cents across transposition-aligned anchors).
 * Used strictly on an author's own quarantined/withdrawn modules so changing
 * one pitch or appending one note cannot launder an active quarantine.
 */
export function arePitchContoursNearDuplicate(contourA: string, contourB: string): boolean {
  if (contourA === contourB && contourA.startsWith('pc1|')) return true;
  const a = flattenPitchContourBins(contourA);
  const b = flattenPitchContourBins(contourB);
  if (!a || !b) return false;
  const n = a.length;
  const m = b.length;
  if (n < 5 || m < 5) return false;
  const total = n + m;
  const minMatched = Math.ceil(0.40 * total); // 2 * matched / (n + m) >= 0.80
  if (Math.min(n, m) < minMatched) return false;

  const anchorIndices = (len: number): number[] => {
    const set = new Set<number>();
    const mid = len >> 1;
    for (const idx of [0, 1, 2, mid - 1, mid, mid + 1, len - 3, len - 2, len - 1]) {
      if (idx >= 0 && idx < len) set.add(idx);
    }
    return [...set];
  };
  const aAnchors = anchorIndices(n);
  const bAnchors = anchorIndices(m);
  const maxBand = Math.min(48, (total - 2 * minMatched) + 2);
  const deltas = new Set<number>([0]);
  for (const ia of aAnchors) {
    for (const ib of bAnchors) {
      if (Math.abs(ia - ib) <= maxBand + 2) {
        deltas.add(b[ib] - a[ia]);
      }
    }
  }

  let prev = new Int32Array(m + 1);
  let curr = new Int32Array(m + 1);
  for (const delta of deltas) {
    prev.fill(0);
    for (let i = 1; i <= n; i++) {
      const jLo = Math.max(1, i - maxBand);
      const jHi = Math.min(m, i + maxBand);
      curr[jLo - 1] = 0;
      const ai = a[i - 1] + delta;
      const prevHi = Math.min(m, i - 1 + maxBand);
      for (let j = jLo; j <= jHi; j++) {
        const diag = j - 1 <= prevHi ? prev[j - 1] : 0;
        if (Math.abs(ai - b[j - 1]) <= 1) {
          curr[j] = diag + 1;
        } else {
          const up = j <= prevHi ? prev[j] : 0;
          const left = curr[j - 1];
          curr[j] = up >= left ? up : left;
        }
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }
    const finalHi = Math.min(m, n + maxBand);
    if (prev[finalHi] >= minMatched) return true;
  }
  return false;
}

const KIND_DISPLAY_WORD: Readonly<Record<PublicModuleKind, string>> = Object.freeze({
  piece: 'Piece',
  module: 'Phrase',
  progression: 'Progression',
  chord: 'Chord',
  interval: 'Interval',
  scale: 'Scale',
});

const RATIO_TITLE_KINDS: ReadonlySet<PublicModuleKind> = new Set<PublicModuleKind>([
  'chord',
  'interval',
  'module',
  'scale',
]);

export function derivePublicModuleTitle(
  kind: PublicModuleKind,
  info: {
    tuningLabel: string;
    soundingCount: number;
    durationSec: number;
    ratioSignature?: string | null;
  },
): string {
  const safeKind: PublicModuleKind = isAllowedPublicKind(kind) ? kind : 'module';
  const kindWord = KIND_DISPLAY_WORD[safeKind];
  const notesWord = `${info.soundingCount} ${info.soundingCount === 1 ? 'note' : 'notes'}`;
  const durWord = `${Math.max(0.1, info.durationSec).toFixed(1)}s`;
  const includeRatio = Boolean(
    info.ratioSignature && (RATIO_TITLE_KINDS.has(safeKind) || info.soundingCount <= 6),
  );
  if (includeRatio) {
    return `${info.tuningLabel} ${kindWord} · ${notesWord} · ${info.ratioSignature} · ${durWord}`;
  }
  return `${info.tuningLabel} ${kindWord} · ${notesWord} · ${durWord}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function computeStructureSha256(structuralCanonical: string): Promise<string> {
  return sha256Hex(structuralCanonical);
}

// ---- Shared zero-dependency fuel-capped canonical DSL expression parser/emitter ----

export const PUBLIC_MAX_EXPR_LEN = 320;
export const PUBLIC_MAX_EXPR_FUEL = 540;
export const PUBLIC_MAX_TOTAL_FUEL = 90_000;
export const PUBLIC_MAX_AST_DEPTH = 48;
export const PUBLIC_MAX_NUMBER_DIGITS = 160;
export const PUBLIC_MAX_BIG_GCD_BITS = 36_000;
export const PUBLIC_MAX_NOTE_ID = 0xFFFFFF;

export interface PublicExprBudget {
  expr: number;
  total: number;
}

export type PublicExprAst =
  | { t: 'num'; raw: string; val: number }
  | { t: 'ref'; id: number; prop: string; vIdx: number }
  | { t: 'unary'; op: '-' | '~'; child: PublicExprAst }
  | { t: 'bin'; op: '+' | '-' | '*' | '/' | '^'; l: PublicExprAst; r: PublicExprAst }
  | { t: 'paren'; child: PublicExprAst };

type ExprTok =
  | { k: 'num'; v: string; n: number }
  | { k: 'op'; v: '+' | '-' | '*' | '/' | '^' | '~' }
  | { k: 'lp' }
  | { k: 'rp' }
  | { k: 'ref'; id: number; prop: string; vIdx: number };

const EXPR_PROP_CANON: Readonly<Record<string, readonly [string, number]>> = Object.freeze({
  t: ['t', 0], s: ['t', 0], start: ['t', 0], startTime: ['t', 0],
  d: ['d', 1], dur: ['d', 1], duration: ['d', 1],
  f: ['f', 2], freq: ['f', 2], frequency: ['f', 2],
  a: ['a', 3], amp: ['a', 3], amplitude: ['a', 3],
  attack: ['attack', 4], atk: ['attack', 4],
  release: ['release', 5], rel: ['release', 5],
});

function spendExprFuel(b: PublicExprBudget): void {
  if (b.expr <= 0 || b.total <= 0) throw new Error('Expression fuel budget exhausted.');
  b.expr--;
  b.total--;
}

function normalizeExprNumRaw(raw: string): string {
  const dot = raw.indexOf('.');
  if (dot < 0) return raw.replace(/^0+(?=\d)/, '');
  const intPart = raw.slice(0, dot).replace(/^0+(?=\d)/, '');
  const fracPart = raw.slice(dot + 1).replace(/0+$/, '');
  return fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
}

function isIntExprNumNode(n: PublicExprAst): n is { t: 'num'; raw: string; val: number } {
  return n.t === 'num' && !n.raw.includes('.');
}

export function isApproxLiteralPublicAst(n: PublicExprAst): boolean {
  if (n.t === 'num') return true;
  if (n.t === 'unary' && n.op === '-') return isApproxLiteralPublicAst(n.child);
  if (n.t === 'paren') return isApproxLiteralPublicAst(n.child);
  if (n.t === 'bin' && n.op === '/') {
    const isSignedInt = (x: PublicExprAst): boolean =>
      isIntExprNumNode(x) || (x.t === 'unary' && x.op === '-' && isIntExprNumNode(x.child));
    return isSignedInt(n.l) && isSignedInt(n.r);
  }
  return false;
}

function makeReducedFracPublicAst(num: bigint, den: bigint, wrapFrac: boolean): PublicExprAst {
  const g = bigGcd(num, den);
  const rn = (num / g).toString();
  const rd = (den / g).toString();
  if (rd === '1') return { t: 'num', raw: rn, val: Number(rn) };
  const frac: PublicExprAst = {
    t: 'bin',
    op: '/',
    l: { t: 'num', raw: rn, val: Number(rn) },
    r: { t: 'num', raw: rd, val: Number(rd) },
  };
  return wrapFrac ? { t: 'paren', child: frac } : frac;
}

function foldCanonicalPublicAst(node: PublicExprAst, inApprox = false, wrapFrac = false): PublicExprAst {
  if (node.t === 'num') {
    const raw = normalizeExprNumRaw(node.raw);
    const dot = raw.indexOf('.');
    if (!inApprox && dot >= 0) {
      const fracPart = raw.slice(dot + 1);
      if (fracPart.length <= 18) {
        const den = 10n ** BigInt(fracPart.length);
        const num = BigInt(raw.slice(0, dot) + fracPart);
        return makeReducedFracPublicAst(num, den, wrapFrac);
      }
    }
    return { t: 'num', raw, val: Number(raw) };
  }
  if (node.t === 'ref') return node;
  if (node.t === 'unary') {
    if (node.op === '~') {
      return { t: 'unary', op: '~', child: foldCanonicalPublicAst(node.child, true, true) };
    }
    const child = foldCanonicalPublicAst(node.child, inApprox, true);
    if (node.op === '-' && child.t === 'num' && child.raw === '0') return child;
    if (node.op === '-' && child.t === 'unary' && child.op === '-') return child.child;
    return { t: 'unary', op: node.op, child };
  }
  if (node.t === 'paren') {
    const child = foldCanonicalPublicAst(node.child, inApprox, false);
    if (child.t === 'num' || child.t === 'ref' || child.t === 'paren') return child;
    if (!wrapFrac && child.t === 'bin' && child.op === '/' && isIntExprNumNode(child.l) && isIntExprNumNode(child.r)) {
      return child;
    }
    return { t: 'paren', child };
  }
  const wrapLeft = node.op === '*' || node.op === '/' || node.op === '^';
  const wrapRight = node.op === '*' || node.op === '/' || node.op === '^';
  const l = foldCanonicalPublicAst(node.l, inApprox, wrapLeft);
  const r = foldCanonicalPublicAst(node.r, inApprox, wrapRight);
  if (node.op === '*' && isIntExprNumNode(l) && l.raw === '1') return r;
  if (node.op === '*' && isIntExprNumNode(r) && r.raw === '1') return l;
  if (node.op === '/' && isIntExprNumNode(r) && r.raw === '1') return l;
  if (node.op === '/' && isIntExprNumNode(r)) {
    const den = BigInt(r.raw);
    if (den > 0n) {
      if (isIntExprNumNode(l)) return makeReducedFracPublicAst(BigInt(l.raw), den, wrapFrac);
      if (l.t === 'bin' && l.op === '*' && isIntExprNumNode(l.r)) {
        const num = BigInt(l.r.raw);
        const g = bigGcd(num, den);
        if (num / g === 1n && den / g === 1n) return l.l;
        return { t: 'bin', op: '*', l: l.l, r: makeReducedFracPublicAst(num, den, true) };
      }
    }
  }
  return { t: 'bin', op: node.op, l, r };
}

export function canonicalizePublicExpression(
  src: string,
  budget: PublicExprBudget,
): { canonical: string; refs: number[]; ast: PublicExprAst } {
  if (src.length === 0) throw new Error('Empty expression.');
  if (src.length > PUBLIC_MAX_EXPR_LEN) throw new Error(`Expression exceeds ${PUBLIC_MAX_EXPR_LEN} chars.`);
  const toks: ExprTok[] = [];
  const refs: number[] = [];
  let i = 0;

  while (i < src.length) {
    spendExprFuel(budget);
    const ch = src.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) { i++; continue; }
    if (ch === 35) {
      while (i < src.length && src.charCodeAt(i) !== 10) i++;
      continue;
    }
    const s = src[i];
    if (s === '+' || s === '-' || s === '*' || s === '/' || s === '^' || s === '~') {
      toks.push({ k: 'op', v: s }); i++; continue;
    }
    if (s === '(') { toks.push({ k: 'lp' }); i++; continue; }
    if (s === ')') { toks.push({ k: 'rp' }); i++; continue; }
    if (ch >= 48 && ch <= 57) {
      const start = i;
      let digits = 0;
      while (i < src.length && src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) {
        if (++digits > PUBLIC_MAX_NUMBER_DIGITS) throw new Error('Numeric literal too long.');
        i++;
      }
      if (i + 1 < src.length && src.charCodeAt(i) === 46 && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57) {
        i++;
        while (i < src.length && src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) {
          if (++digits > PUBLIC_MAX_NUMBER_DIGITS) throw new Error('Numeric literal too long.');
          i++;
        }
      }
      const raw = src.slice(start, i);
      toks.push({ k: 'num', v: raw, n: Number(raw) });
      continue;
    }
    if (s === '[') {
      i++;
      while (i < src.length && src[i] === ' ') i++;
      const ds = i;
      while (i < src.length && src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) i++;
      if (i === ds) throw new Error('Expected note id.');
      const id = Number(src.slice(ds, i));
      if (!Number.isInteger(id) || id < 0 || id > PUBLIC_MAX_NOTE_ID) throw new Error('Note id out of range.');
      while (i < src.length && src[i] === ' ') i++;
      if (src[i] !== ']' || src[i + 1] !== '.') throw new Error('Malformed note reference.');
      i += 2;
      const ps = i;
      while (i < src.length && /[a-zA-Z]/.test(src[i])) i++;
      const propName = src.slice(ps, i);
      const entry = Object.hasOwn(EXPR_PROP_CANON, propName) ? EXPR_PROP_CANON[propName] : undefined;
      if (!entry) throw new Error('Unknown note property.');
      const packed = id * 8 + entry[1];
      if (!refs.includes(packed)) refs.push(packed);
      toks.push({ k: 'ref', id, prop: entry[0], vIdx: entry[1] });
      continue;
    }
    if (src.startsWith('base.', i)) {
      i += 5;
      const ps = i;
      while (i < src.length && /[a-zA-Z]/.test(src[i])) i++;
      const propName = src.slice(ps, i);
      const entry = Object.hasOwn(EXPR_PROP_CANON, propName) ? EXPR_PROP_CANON[propName] : undefined;
      if (!entry) throw new Error('Unknown base property.');
      if (!refs.includes(entry[1])) refs.push(entry[1]);
      toks.push({ k: 'ref', id: 0, prop: entry[0], vIdx: entry[1] });
      continue;
    }
    throw new Error(`Disallowed token starting with "${s}".`);
  }
  if (toks.length === 0) throw new Error('Empty expression.');

  let pos = 0;
  const peek = () => toks[pos];
  const next = () => { spendExprFuel(budget); return toks[pos++]; };

  const parseAdd = (d: number): PublicExprAst => {
    if (d > PUBLIC_MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    let left = parseMul(d);
    while (peek()?.k === 'op' && ((peek() as { v: string }).v === '+' || (peek() as { v: string }).v === '-')) {
      const op = (next() as { k: 'op'; v: '+' | '-' }).v;
      left = { t: 'bin', op, l: left, r: parseMul(d) };
    }
    return left;
  };
  const parseMul = (d: number): PublicExprAst => {
    if (d > PUBLIC_MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    let left = parseUnary(d);
    while (peek()?.k === 'op' && ((peek() as { v: string }).v === '*' || (peek() as { v: string }).v === '/')) {
      const op = (next() as { k: 'op'; v: '*' | '/' }).v;
      left = { t: 'bin', op, l: left, r: parseUnary(d) };
    }
    return left;
  };
  const parseUnary = (d: number): PublicExprAst => {
    if (d > PUBLIC_MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const p = peek();
    if (p?.k === 'op' && p.v === '-') { next(); return { t: 'unary', op: '-', child: parseUnary(d + 1) }; }
    return parsePow(d);
  };
  const parsePow = (d: number): PublicExprAst => {
    if (d > PUBLIC_MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const base = parsePrimary(d);
    if (peek()?.k === 'op' && (peek() as { v: string }).v === '^') {
      next();
      return { t: 'bin', op: '^', l: base, r: parseUnary(d + 1) };
    }
    return base;
  };
  const parseApprox = (d: number): PublicExprAst => {
    if (d > PUBLIC_MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const p = peek();
    if (!p) throw new Error('Expected numeric literal after "~".');
    if (p.k === 'op' && p.v === '-') {
      next();
      const numTok = next();
      if (!numTok || numTok.k !== 'num') throw new Error('Expected numeric literal after "~-".');
      return { t: 'unary', op: '~', child: { t: 'unary', op: '-', child: { t: 'num', raw: numTok.v, val: numTok.n } } };
    }
    if (p.k === 'num') {
      next();
      return { t: 'unary', op: '~', child: { t: 'num', raw: p.v, val: p.n } };
    }
    if (p.k === 'lp') {
      const grp = parsePrimary(d + 1);
      if (!isApproxLiteralPublicAst(grp)) throw new Error('"~" can only mark a numeric or fraction literal.');
      return { t: 'unary', op: '~', child: grp };
    }
    throw new Error('Expected numeric literal after "~".');
  };
  const parsePrimary = (d: number): PublicExprAst => {
    if (d > PUBLIC_MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const p = next();
    if (!p) throw new Error('Unexpected end of expression.');
    if (p.k === 'op' && p.v === '~') return parseApprox(d + 1);
    if (p.k === 'num') return { t: 'num', raw: p.v, val: p.n };
    if (p.k === 'ref') return { t: 'ref', id: p.id, prop: p.prop, vIdx: p.vIdx };
    if (p.k === 'lp') {
      const inner = parseAdd(d + 1);
      const close = next();
      if (!close || close.k !== 'rp') throw new Error('Missing closing ")".');
      return { t: 'paren', child: inner };
    }
    throw new Error('Unexpected token in expression.');
  };

  const parsedAst = parseAdd(0);
  if (pos !== toks.length) throw new Error('Unexpected trailing token.');
  const ast = foldCanonicalPublicAst(parsedAst);

  const emit = (node: PublicExprAst): string => {
    switch (node.t) {
      case 'num': return node.raw;
      case 'ref': return node.id === 0 ? `base.${node.prop}` : `[${node.id}].${node.prop}`;
      case 'unary': return `${node.op}${emit(node.child)}`;
      case 'paren': return `(${emit(node.child)})`;
      case 'bin': return node.op === '/' || node.op === '^'
        ? `${emit(node.l)}${node.op}${emit(node.r)}`
        : `${emit(node.l)} ${node.op} ${emit(node.r)}`;
    }
  };
  return { canonical: emit(ast), refs, ast };
}
