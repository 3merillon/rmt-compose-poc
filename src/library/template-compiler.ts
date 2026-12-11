/**
 * Deterministic parametric compiler for RMT v3 chord & progression templates.
 *
 * Honors the RMT subtree rule:
 *   - Standalone chords anchor root (id 1) directly on `base.f` and upper voices on `[1].f`.
 *   - Progressions chain chord root `i` off chord root `i - 1` (only note 1 reads `base.f`),
 *     and every chord tone follows its own root.
 *   - Start expressions are parenthesized (`(base.t)`, `([prev].t + [prev].d)`) so chords
 *     retain independent attacks (never fused into a single bowed player line).
 *   - Emits exact reduced fractions for JI/Pythagorean tunings and exact reduced irrational
 *     radicals `2^(k/12)` (or `3^(k/13)` for BP lambda) for equal temperament.
 */
import type { InputScore, ScoreNote } from '../model-types.ts';
import {
  DEGREES,
  CHORD_SHAPE_MAP,
  type ChordShapeDef,
  type CommaMode,
  type DegreeKey,
  type ProgressionDef,
  type RatioPair,
  type TuningProfile,
  type VoicingStyle,
} from './harmony-templates.ts';

export interface CompileHarmonyParams {
  tuning?: TuningProfile;
  commaMode?: CommaMode;
  voicing?: VoicingStyle;
  inversion?: number;    // standalone chords: 0..3
  beatScale?: number;    // 0.5 | 1 | 2
}

interface BigRatio { n: bigint; d: bigint }

const gcdB = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b !== 0n) { const t = a % b; a = b; b = t; }
  return a || 1n;
};

const mkR = (n: bigint | number, d: bigint | number = 1): BigRatio => {
  let bn = BigInt(n);
  let bd = BigInt(d);
  if (bd < 0n) { bn = -bn; bd = -bd; }
  const g = gcdB(bn, bd);
  return { n: bn / g, d: bd / g };
};

const mulR = (a: BigRatio, b: BigRatio) => mkR(a.n * b.n, a.d * b.d);
const divR = (a: BigRatio, b: BigRatio) => mkR(a.n * b.d, a.d * b.n);
const shiftOctR = (r: BigRatio, oct: number) =>
  oct >= 0 ? mkR(r.n << BigInt(oct), r.d) : mkR(r.n, r.d << BigInt(-oct));
const ratioToNumber = (r: BigRatio) => Number(r.n) / Number(r.d);
const ratioToCents = (r: BigRatio) => Math.round(1200 * Math.log2(ratioToNumber(r)) * 1000) / 1000;
const ratioStr = (r: BigRatio) => (r.d === 1n ? r.n.toString() : `${r.n}/${r.d}`);

function gcdSmall(a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 1;
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) { const t = x % y; x = y; y = t; }
  return x || 1;
}

function normalizeBeatScale(raw: number | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 1;
}

function ratioExpr(r: BigRatio, ref: string): string {
  if (r.n === r.d) return `${ref}.f`;
  const factor = r.d === 1n ? r.n.toString() : `(${r.n}/${r.d})`;
  return `${factor} * ${ref}.f`;
}

function radicalExpr(base: number, steps: number, divisions: number, ref: string): string {
  if (steps === 0) return `${ref}.f`;
  const sign = steps < 0 ? -1 : 1;
  const abs = Math.abs(steps);
  const g = gcdSmall(abs, divisions);
  const num = sign * (abs / g);
  const den = divisions / g;
  if (den === 1) {
    const absNum = BigInt(Math.abs(num));
    if (absNum <= 4096n) {
      const powVal = (BigInt(base) ** absNum).toString();
      return num > 0 ? `${powVal} * ${ref}.f` : `(1/${powVal}) * ${ref}.f`;
    }
    return `${base}^(${num}) * ${ref}.f`;
  }
  return `${base}^(${num}/${den}) * ${ref}.f`;
}

function beatExpr(beats: number): string {
  const safeBeats = Number.isFinite(beats) && beats > 0 ? beats : 1;
  const scaled = Math.max(1, Math.round(safeBeats * 8));
  const g = gcdSmall(scaled, 8);
  const n = scaled / g;
  const d = 8 / g;
  if (n === 1 && d === 1) return 'base.d';
  if (d === 1) return `base.d * ${n}`;
  return `base.d * (${n}/${d})`;
}

const ROLE_COLORS: readonly string[] = [
  'rgba(128,128,128,0.78)', // root
  'rgba(0,200,80,0.78)',    // 3rd / color tone
  'rgba(220,60,60,0.78)',   // 5th
  'rgba(70,120,230,0.78)',  // 7th / 6th
  'rgba(160,90,220,0.78)',  // 9th
  'rgba(45,212,191,0.78)',  // 11th / 13th
];

export function colonRatioForChord(shape: ChordShapeDef, tuning: TuningProfile = 'ji-5'): string {
  if (tuning === 'tet-12') {
    if (shape.tet12) return `[${shape.tet12.join(',')}] 12-TET`;
    if (shape.bp13) return `[${shape.bp13.join(',')}] 13-ED3`;
  }
  const pairs = pickChordRatios(shape, tuning);
  if (pairs.length === 0) return '0 notes';
  let lcm = 1n;
  for (const [, d] of pairs) {
    const bd = BigInt(d);
    lcm = (lcm / gcdB(lcm, bd)) * bd;
  }
  const ints = pairs.map(([n, d]) => (BigInt(n) * lcm) / BigInt(d));
  let g = ints[0];
  for (const x of ints) g = gcdB(g, x);
  const reduced = ints.map((x) => (x / g).toString()).join(':');
  return reduced.length <= 24 ? reduced : `${pairs.length} notes`;
}

const PYTH_FROM_SEMI: readonly RatioPair[] = [
  [1, 1],
  [256, 243],
  [9, 8],
  [32, 27],
  [81, 64],
  [4, 3],
  [729, 512],
  [3, 2],
  [128, 81],
  [27, 16],
  [16, 9],
  [243, 128],
];

function semiToPythPair(semi: number): RatioPair {
  const oct = Math.floor(semi / 12);
  const pc = ((semi % 12) + 12) % 12;
  const r = shiftOctR(mkR(PYTH_FROM_SEMI[pc][0], PYTH_FROM_SEMI[pc][1]), oct);
  return [Number(r.n), Number(r.d)];
}

function isThreeSmoothPair(pair: RatioPair): boolean {
  let a = Math.abs(Math.trunc(pair[0]));
  let b = Math.abs(Math.trunc(pair[1]));
  if (a <= 0 || b <= 0) return false;
  while (a % 2 === 0) a /= 2;
  while (a % 3 === 0) a /= 3;
  while (b % 2 === 0) b /= 2;
  while (b % 3 === 0) b /= 3;
  return a === 1 && b === 1;
}

/** Replace wolf 5-limit fifths/fourths (40/27, 27/20) with pure 3/2 or 4/3 when chaining adjacent roots without an explicit `step.pure`. */
function inferPureChainStep(anchoredStep: BigRatio): BigRatio {
  let octShift = 0;
  let folded = anchoredStep;
  while (ratioToNumber(folded) >= 2) { folded = shiftOctR(folded, -1); octShift++; }
  while (ratioToNumber(folded) < 1) { folded = shiftOctR(folded, 1); octShift--; }
  if (folded.n === 40n && folded.d === 27n) return shiftOctR(mkR(3, 2), octShift);
  if (folded.n === 27n && folded.d === 20n) return shiftOctR(mkR(4, 3), octShift);
  if (folded.n === 64n && folded.d === 45n) return anchoredStep;
  return anchoredStep;
}

function pickChordRatios(shape: ChordShapeDef, tuning: TuningProfile): readonly RatioPair[] {
  if (tuning === 'ji-7' && shape.ji7) return shape.ji7;
  if (tuning === 'pyth-3') {
    if (shape.pyth3) return shape.pyth3;
    if (shape.tet12) return shape.tet12.map(semiToPythPair);
  }
  return shape.ji5;
}

function pickDegreeRatio(deg: DegreeKey, tuning: TuningProfile): BigRatio {
  const def = DEGREES[deg];
  if (tuning === 'ji-7' && def.ji7) return mkR(def.ji7[0], def.ji7[1]);
  if (tuning === 'pyth-3') return mkR(def.pyth3[0], def.pyth3[1]);
  return mkR(def.ji5[0], def.ji5[1]);
}

function applyChordVoicingOctaves(baseLogs: readonly number[], style: VoicingStyle, inversion: number): number[] {
  const count = baseLogs.length;
  if (count === 0) return [];
  const shifts = new Array<number>(count).fill(0);
  const order = Array.from({ length: count }, (_, i) => i).sort(
    (a, b) => baseLogs[a] - baseLogs[b] || a - b,
  );
  const rawInv = Number.isFinite(inversion) ? Math.trunc(inversion) : 0;
  const inv = ((rawInv % count) + count) % count;
  if (inv > 0) {
    const bassPitch = baseLogs[order[inv]];
    const collidesWithOther = (idx: number): boolean => {
      const pitch = baseLogs[idx] + shifts[idx];
      for (let j = 0; j < count; j++) {
        if (j === idx) continue;
        if (Math.abs((baseLogs[j] + shifts[j]) - pitch) <= 1e-9) return true;
      }
      return false;
    };
    for (let i = 0; i < inv; i++) {
      const idx = order[i];
      while (baseLogs[idx] + shifts[idx] <= bassPitch + 1e-9 || collidesWithOther(idx)) {
        shifts[idx] += 1;
      }
    }
  }
  const invOrder = Array.from({ length: count }, (_, i) => i).sort(
    (a, b) => (baseLogs[a] + shifts[a]) - (baseLogs[b] + shifts[b]) || a - b,
  );
  if (style === 'drop-2' && count >= 3) {
    shifts[invOrder[count - 2]] -= 1;
  } else if (style === 'bass-triad') {
    shifts[invOrder[0]] -= 1;
  }
  return shifts;
}

function nearestOctaveShift(rawLog2: number, targetLog2: number): number {
  return Math.round(targetLog2 - rawLog2);
}

export interface CompiledChordResult {
  score: InputScore;
  ratioLabel: string;
  isMicrotonalFallback: boolean;
}

export function compileChordScore(shape: ChordShapeDef, params: CompileHarmonyParams = {}): CompiledChordResult {
  const tuning: TuningProfile = params.tuning ?? 'ji-5';
  const voicing: VoicingStyle = params.voicing ?? 'close';
  const inversion = params.inversion ?? 0;
  const beats = 2 * normalizeBeatScale(params.beatScale);
  const useTet = tuning === 'tet-12' && shape.tet12 != null;
  const useBp = tuning === 'tet-12' && shape.tet12 == null && shape.bp13 != null;
  const pairs = (!useTet && !useBp) ? pickChordRatios(shape, tuning) : null;
  const baseLogs = useTet
    ? shape.tet12!.map((semi) => semi / 12)
    : (useBp
      ? shape.bp13!.map((step) => step / 13)
      : pairs!.map(([n, d]) => Math.log2(n / d)));
  const count = baseLogs.length;
  const octs = applyChordVoicingOctaves(baseLogs, voicing, inversion);
  const notes: ScoreNote[] = [];

  for (let i = 0; i < count; i++) {
    const id = i + 1;
    let freq: string;
    if (useTet) {
      const rootSemi = shape.tet12![0] + octs[0] * 12;
      const targetSemi = shape.tet12![i] + octs[i] * 12;
      freq = radicalExpr(2, i === 0 ? rootSemi : targetSemi - rootSemi, 12, i === 0 ? 'base' : '[1]');
    } else if (useBp) {
      const rootStep = shape.bp13![0] + octs[0] * 13;
      const targetStep = shape.bp13![i] + octs[i] * 13;
      freq = radicalExpr(3, i === 0 ? rootStep : targetStep - rootStep, 13, i === 0 ? 'base' : '[1]');
    } else {
      const pair = pairs![i];
      const baseR = shiftOctR(mkR(pair[0], pair[1]), octs[i]);
      if (i === 0) {
        freq = ratioExpr(baseR, 'base');
      } else {
        const rootR = shiftOctR(mkR(pairs![0][0], pairs![0][1]), octs[0]);
        freq = ratioExpr(divR(baseR, rootR), '[1]');
      }
    }
    notes.push({
      id,
      startTime: i === 0 ? 'base.t' : '[1].t',
      duration: i === 0 ? beatExpr(beats) : '[1].d',
      frequency: freq,
      color: ROLE_COLORS[Math.min(i, ROLE_COLORS.length - 1)],
    });
  }

  return {
    score: {
      baseNote: { frequency: '263', startTime: '0', duration: '1/2' },
      notes,
      meta: {
        title: `${shape.name} (${tuning})`,
        tuning,
        tags: [...shape.tags],
      },
    },
    ratioLabel: colonRatioForChord(shape, (useTet || useBp) ? 'tet-12' : tuning),
    isMicrotonalFallback: (tuning === 'tet-12' && !useTet && !useBp) || (tuning === 'pyth-3' && !shape.pyth3 && !shape.tet12),
  };
}

export interface CompiledProgressionResult {
  score: InputScore;
  rootChainLabels: string[];
  driftCents: number;
  driftRatio: string | null;
  hasMicrotonalFallback: boolean;
}

export function compileProgressionScore(
  prog: ProgressionDef,
  params: CompileHarmonyParams = {},
): CompiledProgressionResult {
  const tuning: TuningProfile = params.tuning ?? 'ji-5';
  const commaMode: CommaMode = params.commaMode ?? 'tonic-anchored';
  const voicing: VoicingStyle = params.voicing ?? 'voice-led';
  const beatScale = normalizeBeatScale(params.beatScale);

  const notes: ScoreNote[] = [];
  const rootChainLabels: string[] = [];
  let prevRootRef = 'base';
  let prevRootLog2 = 0;
  let prevUpperCenterLog2 = 0.45;
  let prevStartExpr = '(base.t)';
  let lastChordFirstId = 1;
  let hasMicrotonalFallback = false;

  // Running absolute root values (for both exact JI and 12-TET).
  let prevAbsRatio = mkR(1, 1);
  let prevAbsSemi = 0;

  for (let idx = 0; idx < prog.steps.length; idx++) {
    const step = prog.steps[idx];
    const shape = CHORD_SHAPE_MAP.get(step.s) ?? CHORD_SHAPE_MAP.get('maj')!;
    const useTet = tuning === 'tet-12' && shape.tet12 != null;
    if ((tuning === 'tet-12' && !useTet) || (tuning === 'pyth-3' && !shape.pyth3 && !shape.tet12)) {
      hasMicrotonalFallback = true;
    }

    const firstId = notes.length + 1;
    lastChordFirstId = firstId;
    const firstRef = `[${firstId}]`;
    const beats = (step.b ?? 2) * beatScale;

    let rootFreqExpr: string;
    let currentRootLog2: number;
    let absRatio = prevAbsRatio;

    // Always keep the root chain on the 12-TET lattice when tuning === 'tet-12' so microtonal chord
    // substitutions never corrupt tonic return or desync prevAbsSemi (M7).
    if (tuning === 'tet-12') {
      const degSemi = DEGREES[step.d].semitones;
      // Fold root octave near tonic [0, 1) (keeps root-position I on 0 = base).
      const oct = degSemi === 0 ? 0 : (degSemi >= 9 ? -1 : 0);
      const foldedSemi = degSemi + oct * 12;
      const deltaSemi = idx === 0 ? foldedSemi : foldedSemi - prevAbsSemi;
      rootFreqExpr = radicalExpr(2, deltaSemi, 12, prevRootRef);
      prevAbsSemi = foldedSemi;
      currentRootLog2 = foldedSemi / 12;
      rootChainLabels.push(degSemi === 0 ? '1/1' : `2^(${degSemi}/12)`);
    } else {
      let stepRatio: BigRatio;
      if (idx === 0) {
        absRatio = pickDegreeRatio(step.d, tuning);
        // Keep opening tonic at 1/1; fold high opening degrees cleanly.
        if (ratioToNumber(absRatio) >= 1.68) absRatio = shiftOctR(absRatio, -1);
        stepRatio = absRatio;
      } else if (commaMode === 'pure-chain') {
        if (step.pure && (tuning !== 'pyth-3' || isThreeSmoothPair(step.pure))) {
          stepRatio = mkR(step.pure[0], step.pure[1]);
        } else {
          let targetAnchored = pickDegreeRatio(step.d, tuning);
          if (step.d !== '1' && ratioToNumber(targetAnchored) >= 1.68) {
            targetAnchored = shiftOctR(targetAnchored, -1);
          }
          const prevAnchored = pickDegreeRatio(prog.steps[idx - 1].d, tuning);
          const prevFolded = (prog.steps[idx - 1].d !== '1' && ratioToNumber(prevAnchored) >= 1.68)
            ? shiftOctR(prevAnchored, -1)
            : prevAnchored;
          stepRatio = inferPureChainStep(divR(targetAnchored, prevFolded));
        }
        absRatio = mulR(prevAbsRatio, stepRatio);
        // Keep bass line inside a comfortable ~1.1-octave window around tonic.
        while (ratioToNumber(absRatio) > 1.62) {
          absRatio = shiftOctR(absRatio, -1);
          stepRatio = shiftOctR(stepRatio, -1);
        }
        while (ratioToNumber(absRatio) < 0.62) {
          absRatio = shiftOctR(absRatio, 1);
          stepRatio = shiftOctR(stepRatio, 1);
        }
      } else {
        absRatio = pickDegreeRatio(step.d, tuning);
        if (step.d !== '1' && ratioToNumber(absRatio) >= 1.68) {
          absRatio = shiftOctR(absRatio, -1);
        }
        stepRatio = divR(absRatio, prevAbsRatio);
      }
      // On tonic-anchored final chord that returns to degree '1', land precisely on octave 0 (1/1).
      if (commaMode === 'tonic-anchored' && idx === prog.steps.length - 1 && step.d === '1') {
        absRatio = mkR(1, 1);
        stepRatio = divR(absRatio, prevAbsRatio);
      }
      rootFreqExpr = ratioExpr(stepRatio, prevRootRef);
      prevAbsRatio = absRatio;
      currentRootLog2 = Math.log2(ratioToNumber(absRatio));
      rootChainLabels.push(ratioStr(absRatio));
    }

    const toneCount = useTet ? shape.tet12!.length : pickChordRatios(shape, tuning).length;
    const upperLogs: number[] = [];

    for (let t = 0; t < toneCount; t++) {
      const id = notes.length + 1;
      let freq: string;
      if (t === 0) {
        freq = rootFreqExpr;
      } else if (useTet) {
        const baseSemi = shape.tet12![t] - shape.tet12![0];
        let oct = 0;
        if (voicing === 'voice-led') {
          oct = nearestOctaveShift(currentRootLog2 + baseSemi / 12, prevUpperCenterLog2);
        } else if (voicing === 'drop-2' && toneCount >= 3 && t === toneCount - 2) {
          oct = -1;
        } else if (voicing === 'bass-triad') {
          oct = 1;
        }
        upperLogs.push(currentRootLog2 + baseSemi / 12 + oct);
        freq = radicalExpr(2, baseSemi + oct * 12, 12, firstRef);
      } else {
        const pair = pickChordRatios(shape, tuning)[t];
        const toneR = mkR(pair[0], pair[1]);
        const rawLog = currentRootLog2 + Math.log2(ratioToNumber(toneR));
        let oct = 0;
        if (voicing === 'voice-led') {
          oct = nearestOctaveShift(rawLog, prevUpperCenterLog2);
        } else if (voicing === 'drop-2' && toneCount >= 3 && t === toneCount - 2) {
          oct = -1;
        } else if (voicing === 'bass-triad') {
          oct = 1;
        }
        upperLogs.push(rawLog + oct);
        freq = ratioExpr(shiftOctR(toneR, oct), firstRef);
      }
      notes.push({
        id,
        startTime: t === 0 ? prevStartExpr : `${firstRef}.t`,
        duration: t === 0 ? beatExpr(beats) : `${firstRef}.d`,
        frequency: freq,
        color: ROLE_COLORS[Math.min(t, ROLE_COLORS.length - 1)],
      });
    }

    if (upperLogs.length > 0 && voicing === 'voice-led') {
      const mean = upperLogs.reduce((a, b) => a + b, 0) / upperLogs.length;
      prevUpperCenterLog2 = Math.max(-0.2, Math.min(1.15, prevUpperCenterLog2 * 0.55 + mean * 0.45));
    }
    prevRootRef = firstRef;
    prevRootLog2 = currentRootLog2;
    void prevRootLog2;
    prevStartExpr = `(${firstRef}.t + ${firstRef}.d)`;
  }

  // Compute exact comma drift for rational tunings:
  // - closed endings on degree '1': fold final root relative to 1/1;
  // - pure-chain progressions: also compare the accumulated root against the tonic-anchored target
  //   ratio for the final degree (or the return-by-2/3 into '1' on I..V loops) so drifting open/loop
  //   phrases like flm-zimmer never report "Locked 0¢".
  let driftCents = 0;
  let driftRatio: string | null = null;
  const foldOctaveDelta = (ratio: BigRatio): BigRatio => {
    let f = ratio;
    while (ratioToNumber(f) > Math.SQRT2) f = shiftOctR(f, -1);
    while (ratioToNumber(f) < Math.SQRT1_2) f = shiftOctR(f, 1);
    return f;
  };
  if (tuning !== 'tet-12' && prog.steps.length > 0) {
    const lastStep = prog.steps[prog.steps.length - 1];
    if (lastStep.d === '1' && prog.resolution === 'closed') {
      const folded = foldOctaveDelta(prevAbsRatio);
      if (folded.n !== folded.d) {
        driftRatio = ratioStr(folded);
        driftCents = ratioToCents(folded);
      }
    } else if (commaMode === 'pure-chain') {
      const rawDelta = (prog.resolution === 'loop' && prog.steps[0].d === '1' && lastStep.d === '5')
        ? mulR(prevAbsRatio, mkR(2, 3))
        : divR(prevAbsRatio, pickDegreeRatio(lastStep.d, tuning));
      const folded = foldOctaveDelta(rawDelta);
      if (folded.n !== folded.d) {
        driftRatio = ratioStr(folded);
        driftCents = ratioToCents(folded);
      }
    }
  }

  return {
    score: {
      baseNote: { frequency: '263', startTime: '0', duration: '1/2' },
      notes,
      ...(notes.length > 0
        ? {
            anchors: {
              landOnNoteId: lastChordFirstId,
              endPitchNoteId: lastChordFirstId,
              resolvesToBase: prog.resolvesToBase === true,
            },
          }
        : {}),
      meta: {
        title: `${prog.name} (${prog.numerals})`,
        tuning,
        commaMode,
        tags: [...prog.tags, prog.category, prog.mode],
      },
    },
    rootChainLabels,
    driftCents,
    driftRatio,
    hasMicrotonalFallback,
  };
}
