/**
 * Pure relational module placement planner & applier.
 *
 * Supports four drop modes onto a target note T (or BaseNote, id = 0):
 *   - 'after'   (legacy 'end'): module origin starts at T.t + T.d  [forward default]
 *   - 'start'                 : module origin starts at T.t
 *   - 'before'                : module max end finishes at T.t     [backward default]
 *   - 'land-on'               : module final onset lands at T.t
 *
 * Backward modes preserve exact symbolic tempo relativity whenever the imported
 * module's timing scales linearly (or affinely) with base.d, anchor pitch
 * backward onto T.f by default (configurable to 'target-start' or 'base'), and
 * detect piece-start overflow (plannedMinStart < base.t) with two exact
 * remedies verified on a dry-run clone before touching the live score:
 *   1. 'shift'    — shift every existing root time forward by exact Δ (or rounded
 *                   up to whole opening measures when `alignToMeasure` is set).
 *   2. 'compress' — proportionally scale the incoming module's offsets and
 *                   durations by exact rational `available / requiredLead` so it
 *                   fits inside [base.t, targetAnchorT] without moving the piece.
 *
 * No DOM or Web Audio dependency so Node tests exercise the exact runtime code.
 */
import Fraction from 'fraction.js';
import { Module } from './module.ts';
import { Note, EXPRESSION_VARS, isMeasureNote } from './note.ts';
import { MAX_NOTE_ID, VAR } from './binary-note.ts';
import { getVariableRefs, resolveVariableRef } from './variable-deps.ts';
import { PropertyMap, TokenType } from './dsl/constants.ts';
import { tokenize } from './dsl/lexer.ts';
import { rewriteNoteReferences } from './dsl/remap-note-ids.ts';
import { isInputScore, isRecord, type ExpressionName, type InputScore, type ModuleAnchors, type ScoreFields } from './model-types.ts';
import * as X from './value/exact.ts';
import type { ExactValue } from './value/exact.ts';

export type DropMode = 'before' | 'land-on' | 'start' | 'after';
export type LegacyDropMode = DropMode | 'end';
export type BackwardPitchAnchor = 'resolve' | 'target-start' | 'base';
export type OverflowResolution = 'shift' | 'compress' | 'cancel';

/** Matches RELEASE_FLOOR in src/instruments/instrument-manager.ts. */
const SHORT_NOTE_WARN_SEC = 0.015;
const ZERO = new Fraction(0);
const ONE = new Fraction(1);
const TWO = new Fraction(2);
const THREE = new Fraction(3);
const VAR_INDICES = [
  VAR.START_TIME,
  VAR.DURATION,
  VAR.FREQUENCY,
  VAR.AMPLITUDE,
  VAR.ATTACK,
  VAR.RELEASE,
] as const;

/** Synchronously detect any per-variable dependency cycle using iterative 3-color DFS. */
function hasDependencyCycle(mod: Module): boolean {
  const lookup = (id: number) => mod.notes[id] ?? null;
  const state = new Map<number, 1 | 2>();
  const stackNode: number[] = [];
  const stackRefs: (readonly number[])[] = [];
  const stackIdx: number[] = [];

  for (const key of Object.keys(mod.notes)) {
    const id = Number(key);
    if (!Number.isInteger(id) || id < 0) continue;
    const note = mod.notes[id];
    if (!note) continue;
    for (const varIdx of VAR_INDICES) {
      const start = (id << 3) | varIdx;
      if (state.has(start)) continue;
      const startRefs = getVariableRefs(note, varIdx);
      if (startRefs.length === 0) {
        state.set(start, 2);
        continue;
      }
      state.set(start, 1);
      stackNode.push(start);
      stackRefs.push(startRefs);
      stackIdx.push(0);
      while (stackNode.length > 0) {
        const top = stackNode.length - 1;
        const refs = stackRefs[top];
        if (stackIdx[top] >= refs.length) {
          state.set(stackNode[top], 2);
          stackNode.pop();
          stackRefs.pop();
          stackIdx.pop();
          continue;
        }
        const target = resolveVariableRef(lookup, refs[stackIdx[top]++]);
        if (target < 0) continue;
        const st = state.get(target);
        if (st === 1) return true;
        if (st === 2) continue;
        const targetNote = lookup(target >> 3);
        if (!targetNote) {
          state.set(target, 2);
          continue;
        }
        state.set(target, 1);
        stackNode.push(target);
        stackRefs.push(getVariableRefs(targetNote, target & 7));
        stackIdx.push(0);
      }
    }
  }
  return false;
}

/** Read-only mirror of Module.reserveNoteIds so planning previews never mutate targetModule.nextId. */
function planNoteIds(targetModule: Module, count: number, firstId: number): number[] {
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_NOTE_ID) {
    throw new RangeError('Requested note IDs exceed the representable range');
  }
  const ids: number[] = [];
  let candidate = Number.isInteger(firstId) && firstId >= 1 && firstId <= MAX_NOTE_ID ? firstId : 1;
  for (let checked = 0; ids.length < count; checked++) {
    if (checked === MAX_NOTE_ID) throw new RangeError('No unused note IDs remain');
    if (!(candidate in targetModule.notes)) ids.push(candidate);
    candidate = candidate === MAX_NOTE_ID ? 1 : candidate + 1;
  }
  return ids;
}

export interface LinearTimeExpr {
  kind: 'proportional' | 'affine' | 'constant';
  offset: ExactValue;
  baseDurFactor: ExactValue;
  expr: string;
}

export interface NoteSilhouette {
  id: number;
  startSec: number;
  durSec: number;
  freqRatio: number;
  color: string;
  isMeasure: boolean;
}

export interface ModulePlacementAnalysis {
  minT: LinearTimeExpr;
  maxEnd: LinearTimeExpr;
  span: LinearTimeExpr;
  finalAnchorT: LinearTimeExpr;
  finalAnchorOffset: LinearTimeExpr;
  minTVal: ExactValue;
  maxEndVal: ExactValue;
  spanVal: ExactValue;
  finalAnchorVal: ExactValue;
  finalAnchorOffsetVal: ExactValue;
  endPitchRatio: ExactValue;
  resolvesToBase?: boolean;
  finalRootNoteId: number | null;
  noteCount: number;
  nonLinearTiming: boolean;
  timeShiftInvariant?: boolean;
  silhouettes: NoteSilhouette[];
}

export interface PlacementOptions {
  mode: DropMode;
  pitchAnchor?: BackwardPitchAnchor;
  omitFinalRoot?: boolean;
  overflow?: OverflowResolution;
  alignToMeasure?: boolean;
  filename?: string | null;
  label?: string | null;
}

export interface PreparedImportedNote {
  id: number;
  oldId: number;
  parentId: number | undefined;
  expressions: Partial<Record<ExpressionName, string>>;
  color: unknown;
  instrument: string | null;
  measure: boolean;
  timeSignature: string | null;
  filename: string | null;
  extras: Partial<ScoreFields>;
}

export interface PreviewNoteRect {
  startSec: number;
  durSec: number;
  freqHz: number;
  num?: string;
  den?: string;
  color: string;
  overflows: boolean;
}

export interface ShiftInvariantWarning {
  noteId: number;
  reason: string;
}

export interface PlacementPlan {
  ok: boolean;
  reason?: string;
  mode: DropMode;
  pitchAnchor: BackwardPitchAnchor;
  targetNoteId: number;
  needsOverflowChoice: boolean;
  deficitSec: number;
  deficitBeats: number;
  deficitExpr: string | null;
  barAlignedShiftSec: number | null;
  barAlignedShiftBeats: number | null;
  barAlignedShiftExpr: string | null;
  availableSec: number;
  canCompress: boolean;
  compressScaleText: string | null;
  minCompressedDurSec: number | null;
  shortNoteWarning: boolean;
  nonLinearWarning: boolean;
  approxPitchFallback: boolean;
  shiftInvariantWarnings: ShiftInvariantWarning[];
  omittedNoteIds: number[];
  appliedOverflow: OverflowResolution | null;
  effectiveShiftExpr: string | null;
  existingStartRewrites: Map<number, string>;
  importedNotes: PreparedImportedNote[];
  previewNotes: PreviewNoteRect[];
  label: string;
}

export function normalizeDropMode(value: unknown, fallback: DropMode = 'after'): DropMode {
  if (value === 'end') return 'after';
  if (value === 'before' || value === 'land-on' || value === 'start' || value === 'after') return value;
  return fallback;
}

export function isBackwardDropMode(mode: DropMode): boolean {
  return mode === 'before' || mode === 'land-on';
}

/** Legacy alias for callers inspecting forward start vs end. */
export function toLegacyDropMode(mode: DropMode): 'start' | 'end' {
  return mode === 'start' ? 'start' : 'end';
}

function parseAnchors(raw: unknown): ModuleAnchors | null {
  if (!isRecord(raw)) return null;
  const out: ModuleAnchors = {};
  if (typeof raw.endTimeNoteId === 'number' && Number.isInteger(raw.endTimeNoteId)) out.endTimeNoteId = raw.endTimeNoteId;
  if (typeof raw.landOnNoteId === 'number' && Number.isInteger(raw.landOnNoteId)) out.landOnNoteId = raw.landOnNoteId;
  if (typeof raw.endPitchNoteId === 'number' && Number.isInteger(raw.endPitchNoteId)) out.endPitchNoteId = raw.endPitchNoteId;
  if (typeof raw.resolvesToBase === 'boolean') out.resolvesToBase = raw.resolvesToBase;
  return out;
}

function isAtomicExpr(text: string): boolean {
  const s = text.trim();
  if (!s) return true;
  if (/^\d+$/.test(s)) return true;
  if (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') depth--;
      if (depth === 0 && i < s.length - 1) return false;
    }
    return depth === 0;
  }
  return false;
}

function wrapFactor(text: string): string {
  const s = text.trim();
  return isAtomicExpr(s) ? s : `(${s})`;
}

function formatScaledBaseD(factor: ExactValue): string {
  if (X.isZero(factor)) return '0';
  if (X.equals(factor, ONE)) return 'base.d';
  if (X.equals(factor, ONE.neg())) return '(-base.d)';
  return `${wrapFactor(X.toText(factor))} * base.d`;
}

function linearTimeFromProbes(
  v1: ExactValue,
  v2: ExactValue,
  v3: ExactValue,
  vRecv: ExactValue,
  receivingBaseDur: ExactValue,
): { linear: LinearTimeExpr; nonLinear: boolean } {
  const exact2 = X.mul(v1, TWO);
  const exact3 = X.mul(v1, THREE);
  const exactRecvProp = X.mul(v1, receivingBaseDur);
  if (X.equals(v2, exact2) && X.equals(v3, exact3) && X.equals(vRecv, exactRecvProp)) {
    if (X.isZero(v1)) {
      return { linear: { kind: 'constant', offset: ZERO, baseDurFactor: ZERO, expr: '0' }, nonLinear: false };
    }
    return {
      linear: { kind: 'proportional', offset: ZERO, baseDurFactor: v1, expr: formatScaledBaseD(v1) },
      nonLinear: false,
    };
  }
  const slope = X.sub(v2, v1);
  const intercept = X.sub(v1, slope);
  const check3 = X.add(intercept, X.mul(slope, THREE));
  const checkRecv = X.add(intercept, X.mul(slope, receivingBaseDur));
  if (X.equals(check3, v3) && X.equals(checkRecv, vRecv)) {
    if (X.isZero(slope)) {
      return { linear: { kind: 'constant', offset: intercept, baseDurFactor: ZERO, expr: X.toText(intercept) }, nonLinear: false };
    }
    const negSlope = X.compare(slope, ZERO) < 0;
    const slopeTerm = formatScaledBaseD(negSlope ? X.sub(ZERO, slope) : slope);
    const expr = `${X.toText(intercept)} ${negSlope ? '-' : '+'} ${slopeTerm}`;
    return { linear: { kind: 'affine', offset: intercept, baseDurFactor: slope, expr }, nonLinear: false };
  }
  return {
    linear: { kind: 'constant', offset: vRecv, baseDurFactor: ZERO, expr: X.toText(vRecv) },
    nonLinear: true,
  };
}

function formatDeltaRelBaseD(delta: ExactValue, receivingBaseDur: ExactValue): string {
  if (X.isZero(delta)) return '0';
  if (X.compare(receivingBaseDur, ZERO) > 0) {
    const units = X.div(delta, receivingBaseDur);
    if (units.kind === undefined) {
      // Keep simple beat-linked expressions relational to base.d when clean.
      if (units.d <= 1024n) {
        return formatScaledBaseD(units);
      }
    }
  }
  return X.toText(delta);
}

interface ProbeEntry {
  id: number;
  start: ExactValue | null;
  dur: ExactValue | null;
  freq: ExactValue | null;
  isMeasure: boolean;
  color: string;
}

function snapshotProbeEntries(mod: Module): Map<number, ProbeEntry> {
  const entries = new Map<number, ProbeEntry>();
  for (const key of Object.keys(mod.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const note = mod.notes[id];
    const start = note.hasExpression('startTime') ? note.getExactVariable('startTime') : null;
    const dur = note.hasExpression('duration') ? note.getExactVariable('duration') : null;
    const freq = note.hasExpression('frequency') ? note.getExactVariable('frequency') : null;
    const rawColor = note.properties?.color;
    const color = typeof rawColor === 'string' ? rawColor : 'rgba(255,168,0,0.75)';
    entries.set(id, { id, start, dur, freq, isMeasure: isMeasureNote(note), color });
  }
  return entries;
}

async function createProbeModule(
  score: InputScore,
  baseStart: string,
  baseDur: string,
  baseFreq: string,
): Promise<{ mod: Module; hasCycle: boolean }> {
  const clone: InputScore = {
    baseNote: {
      ...score.baseNote,
      startTime: baseStart,
      duration: baseDur,
      frequency: baseFreq,
    },
    notes: score.notes,
    ...(score.instrumentRule !== undefined ? { instrumentRule: score.instrumentRule } : {}),
  };
  delete clone.baseNote.repeat;
  const mod = await Module.loadFromJSON(clone);
  return { mod, hasCycle: hasDependencyCycle(mod) };
}

function runProbeOnModule(
  mod: Module,
  baseStart: string,
  baseDur: string,
  baseFreq: string,
): Map<number, ProbeEntry> {
  mod.batchSetExpressions([
    { noteId: 0, varName: 'startTime', expr: baseStart },
    { noteId: 0, varName: 'duration', expr: baseDur },
    { noteId: 0, varName: 'frequency', expr: baseFreq },
  ]);
  mod.evaluateModule();
  return snapshotProbeEntries(mod);
}

const placementAnalysisCache = new WeakMap<object, Map<string, ModulePlacementAnalysis>>();
const placementRecvEntriesCache = new WeakMap<ModulePlacementAnalysis, Map<number, ProbeEntry>>();

function summarizeProbe(entries: Map<number, ProbeEntry>, anchors: ModuleAnchors | null) {
  const timed: ProbeEntry[] = [];
  const sounding: ProbeEntry[] = [];
  for (const e of entries.values()) {
    if (e.start == null || e.dur == null) continue;
    timed.push(e);
    if (!e.isMeasure && e.freq != null) sounding.push(e);
  }
  const pool = sounding.length > 0 ? sounding : timed;
  if (pool.length === 0) {
    return {
      minT: ZERO as ExactValue,
      maxEnd: ZERO as ExactValue,
      finalAnchorT: ZERO as ExactValue,
      finalRootNoteId: null as number | null,
      endPitchRatio: ONE as ExactValue,
    };
  }
  pool.sort((a, b) => a.id - b.id);
  let minT = pool[0].start!;
  let maxEnd = X.add(pool[0].start!, pool[0].dur!);
  let latestStart = pool[0].start!;
  for (const e of pool) {
    if (X.compare(e.start!, minT) < 0) minT = e.start!;
    const end = X.add(e.start!, e.dur!);
    if (X.compare(end, maxEnd) > 0) maxEnd = end;
    if (X.compare(e.start!, latestStart) > 0) latestStart = e.start!;
  }
  if (anchors?.endTimeNoteId != null) {
    const a = entries.get(anchors.endTimeNoteId);
    if (a?.start != null && a.dur != null) maxEnd = X.add(a.start, a.dur);
  }
  let finalAnchorT = latestStart;
  if (anchors?.landOnNoteId != null) {
    const a = entries.get(anchors.landOnNoteId);
    if (a?.start != null) finalAnchorT = a.start;
  }
  let finalRoot: ProbeEntry | null = null;
  if (anchors?.endPitchNoteId != null) {
    const a = entries.get(anchors.endPitchNoteId);
    if (a && !a.isMeasure && a.freq != null) finalRoot = a;
  }
  if (!finalRoot) {
    for (const e of pool) {
      if (e.isMeasure || e.freq == null) continue;
      if (X.equals(e.start!, finalAnchorT)) {
        finalRoot = e;
        break;
      }
    }
  }
  // Always honor the actual evaluated final root pitch so open progressions and
  // pure-chain comma-drifting phrases land on the exact target pitch (M8).
  const endPitchRatio = finalRoot?.freq ?? (ONE as ExactValue);

  return {
    minT,
    maxEnd,
    finalAnchorT,
    finalRootNoteId: finalRoot ? finalRoot.id : null,
    endPitchRatio,
  };
}

export async function analyzeModulePlacement(
  moduleData: unknown,
  receivingBaseDur: ExactValue = ONE,
): Promise<ModulePlacementAnalysis> {
  if (!isInputScore(moduleData)) {
    throw new Error('Invalid module score payload');
  }
  const recvDurText = X.toText(receivingBaseDur) || '1';
  const cachedByDur = placementAnalysisCache.get(moduleData);
  const cached = cachedByDur?.get(recvDurText);
  if (cached) return cached;

  const anchors = parseAnchors(moduleData.anchors);
  const { mod, hasCycle } = await createProbeModule(moduleData, '0', '1', '1');
  let p1Entries: Map<number, ProbeEntry>;
  let p2Entries: Map<number, ProbeEntry>;
  let p3Entries: Map<number, ProbeEntry>;
  let pRecvEntries: Map<number, ProbeEntry>;
  let pShiftEntries: Map<number, ProbeEntry>;
  if (hasCycle) {
    p1Entries = new Map();
    p2Entries = p1Entries;
    p3Entries = p1Entries;
    pRecvEntries = p1Entries;
    pShiftEntries = p1Entries;
  } else {
    mod.evaluateModule();
    p1Entries = snapshotProbeEntries(mod);
    p2Entries = runProbeOnModule(mod, '0', '2', '1');
    p3Entries = runProbeOnModule(mod, '0', '3', '1');
    if (recvDurText === '1') pRecvEntries = p1Entries;
    else if (recvDurText === '2') pRecvEntries = p2Entries;
    else if (recvDurText === '3') pRecvEntries = p3Entries;
    else pRecvEntries = runProbeOnModule(mod, '0', recvDurText, '1');
    pShiftEntries = runProbeOnModule(mod, '10', '1', '1');
  }
  const p1 = { entries: p1Entries };
  const p2 = { entries: p2Entries };
  const p3 = { entries: p3Entries };
  const pRecv = { entries: pRecvEntries };
  const pShift = { entries: pShiftEntries };
  const s1 = summarizeProbe(p1.entries, anchors);
  const s2 = summarizeProbe(p2.entries, anchors);
  const s3 = summarizeProbe(p3.entries, anchors);
  const sR = summarizeProbe(pRecv.entries, anchors);
  const sShift = summarizeProbe(pShift.entries, anchors);
  const shiftTen = new Fraction(10);
  let timeShiftInvariant = p1.entries.size === 0 || (
    X.equals(X.sub(sShift.minT, s1.minT), shiftTen) &&
    X.equals(X.sub(sShift.maxEnd, s1.maxEnd), shiftTen) &&
    X.equals(X.sub(sShift.finalAnchorT, s1.finalAnchorT), shiftTen)
  );
  if (timeShiftInvariant) {
    for (const [id, e1] of p1.entries) {
      const eS = pShift.entries.get(id);
      if (e1.start != null && (!eS || eS.start == null || !X.equals(X.sub(eS.start, e1.start), shiftTen))) {
        timeShiftInvariant = false;
        break;
      }
      if (e1.freq != null && (!eS || eS.freq == null || !X.equals(eS.freq, e1.freq))) {
        timeShiftInvariant = false;
        break;
      }
    }
  }

  const minTR = linearTimeFromProbes(s1.minT, s2.minT, s3.minT, sR.minT, receivingBaseDur);
  const maxEndR = linearTimeFromProbes(s1.maxEnd, s2.maxEnd, s3.maxEnd, sR.maxEnd, receivingBaseDur);
  const span1 = X.sub(s1.maxEnd, s1.minT);
  const span2 = X.sub(s2.maxEnd, s2.minT);
  const span3 = X.sub(s3.maxEnd, s3.minT);
  const spanRecv = X.sub(sR.maxEnd, sR.minT);
  const spanR = linearTimeFromProbes(span1, span2, span3, spanRecv, receivingBaseDur);

  const fa1 = s1.finalAnchorT;
  const fa2 = s2.finalAnchorT;
  const fa3 = s3.finalAnchorT;
  const faRecv = sR.finalAnchorT;
  const faR = linearTimeFromProbes(fa1, fa2, fa3, faRecv, receivingBaseDur);

  const fao1 = X.sub(fa1, s1.minT);
  const fao2 = X.sub(fa2, s2.minT);
  const fao3 = X.sub(fa3, s3.minT);
  const faoRecv = X.sub(faRecv, sR.minT);
  const faoR = linearTimeFromProbes(fao1, fao2, fao3, faoRecv, receivingBaseDur);

  const silhouettes: NoteSilhouette[] = [];
  for (const e of pRecv.entries.values()) {
    if (e.start == null || e.dur == null) continue;
    silhouettes.push({
      id: e.id,
      startSec: X.toNumber(e.start, 0),
      durSec: Math.max(0, X.toNumber(e.dur, 0)),
      freqRatio: e.freq != null ? X.toNumber(e.freq, 1) : 1,
      color: e.color,
      isMeasure: e.isMeasure,
    });
  }

  const result: ModulePlacementAnalysis = {
    minT: minTR.linear,
    maxEnd: maxEndR.linear,
    span: spanR.linear,
    finalAnchorT: faR.linear,
    finalAnchorOffset: faoR.linear,
    minTVal: sR.minT,
    maxEndVal: sR.maxEnd,
    spanVal: spanRecv,
    finalAnchorVal: faRecv,
    finalAnchorOffsetVal: faoRecv,
    timeShiftInvariant,
    endPitchRatio: sR.endPitchRatio,
    resolvesToBase: anchors?.resolvesToBase === true,
    finalRootNoteId: sR.finalRootNoteId,
    noteCount: pRecv.entries.size,
    nonLinearTiming: minTR.nonLinear || maxEndR.nonLinear || spanR.nonLinear || faR.nonLinear,
    silhouettes,
  };
  let byDur = placementAnalysisCache.get(moduleData);
  if (!byDur) {
    byDur = new Map();
    placementAnalysisCache.set(moduleData, byDur);
  }
  if (byDur.size >= 16) byDur.clear();
  byDur.set(recvDurText, result);
  placementRecvEntriesCache.set(result, pRecv.entries);
  return result;
}

function expressionRefsTime(source: string, hostModule?: Module): { hasBaseT: boolean; hasOtherT: boolean; hasAnyDur: boolean } {
  let hasBaseT = false;
  let hasOtherT = false;
  let hasAnyDur = false;
  const tokens = tokenize(source);
  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i];
    if (first.type !== TokenType.LBRACKET && first.type !== TokenType.BASE) continue;
    const bracketed = first.type === TokenType.LBRACKET;
    const id = bracketed ? parseInt(tokens[i + 1]?.value ?? '0', 10) : 0;
    const propTok = tokens[i + (bracketed ? 4 : 2)];
    if (!propTok) continue;
    const prop = Object.hasOwn(PropertyMap, propTok.value)
      ? PropertyMap[propTok.value as keyof typeof PropertyMap]
      : undefined;
    if (prop === 'startTime') {
      if (id === 0) hasBaseT = true;
      else if (!hostModule || hostModule.notes[id]?.hasExpression('startTime')) hasOtherT = true;
    } else if (prop === 'duration') {
      hasAnyDur = true;
    }
  }
  return { hasBaseT, hasOtherT, hasAnyDur };
}

function buildExistingShiftRewrites(targetModule: Module, shiftExpr: string): Map<number, string> {
  const rewrites = new Map<number, string>();
  const shiftedBase = `(base.t + ${shiftExpr})`;
  for (const key of Object.keys(targetModule.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const note = targetModule.notes[id];
    if (!note.hasExpression('startTime')) continue;
    const source = note.getExpressionSource('startTime');
    if (source == null || !source.trim()) continue;
    const info = expressionRefsTime(source, targetModule);
    if (info.hasBaseT) {
      const next = rewriteNoteReferences(source, (refId, prop, original) => {
        if (refId !== 0) return original;
        const canonical = Object.hasOwn(PropertyMap, prop)
          ? PropertyMap[prop as keyof typeof PropertyMap]
          : undefined;
        return canonical === 'startTime' ? shiftedBase : original;
      });
      if (next != null && next !== source) rewrites.set(id, next);
    } else if (!info.hasOtherT) {
      // Constant literal startTime (no reference to base.t or another note's .t)
      rewrites.set(id, `${wrapFactor(source)} + ${shiftExpr}`);
    }
  }
  return rewrites;
}

async function verifyShiftInvariance(
  targetModule: Module,
  rewrites: Map<number, string>,
  shiftVal: ExactValue,
): Promise<{ warnings: ShiftInvariantWarning[]; hasCycle: boolean }> {
  // For gigantic scores, skip full JSON clone and trust AST affine invariant.
  const noteCount = Object.keys(targetModule.notes).length - 1;
  if (noteCount > 15000) return { warnings: [], hasCycle: false };
  const snapshot = targetModule.createModuleJSON() as unknown as InputScore;
  const shiftedNotes = snapshot.notes.map((entry) => {
    const id = Number(entry.id);
    const rw = rewrites.get(id);
    return rw != null ? { ...entry, startTime: rw } : { ...entry };
  });
  const probe = await Module.loadFromJSON({ ...snapshot, notes: shiftedNotes });
  const warnings: ShiftInvariantWarning[] = [];
  if (hasDependencyCycle(probe)) {
    warnings.push({ noteId: 0, reason: 'Shifting produced a dependency cycle.' });
    return { warnings, hasCycle: true };
  }
  probe.evaluateModule();
  for (const key of Object.keys(targetModule.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const orig = targetModule.notes[id];
    const next = probe.notes[id];
    if (!next) continue;
    if (orig.hasExpression('startTime')) {
      const oldT = orig.getExactVariable('startTime');
      const newT = next.getExactVariable('startTime');
      if (oldT && newT && !X.equals(newT, X.add(oldT, shiftVal))) {
        warnings.push({ noteId: id, reason: 'startTime is not shift-invariant (e.g. scaled base.t).' });
      }
    }
    if (orig.hasExpression('frequency')) {
      const oldF = orig.getExactVariable('frequency');
      const newF = next.getExactVariable('frequency');
      if (oldF && newF && !X.equals(newF, oldF)) {
        warnings.push({ noteId: id, reason: 'frequency depends on absolute time and would shift pitch.' });
      }
    }
    if (orig.hasExpression('duration')) {
      const oldD = orig.getExactVariable('duration');
      const newD = next.getExactVariable('duration');
      if (oldD && newD && !X.equals(newD, oldD)) {
        warnings.push({ noteId: id, reason: 'duration depends on absolute time and would resize.' });
      }
    }
  }
  return { warnings, hasCycle: false };
}

function findOpeningMeasureDuration(targetModule: Module): ExactValue | null {
  let bestStart: ExactValue | null = null;
  let bestDur: ExactValue | null = null;
  for (const key of Object.keys(targetModule.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const n = targetModule.notes[id];
    if (!isMeasureNote(n)) continue;
    const s = n.getExactVariable('startTime');
    const d = n.getExactVariable('duration');
    if (!s || !d || X.compare(d, ZERO) <= 0) continue;
    if (bestStart === null || X.compare(s, bestStart) < 0) {
      bestStart = s;
      bestDur = d;
    }
  }
  return bestDur;
}

function ceilDivPositive(num: ExactValue, den: ExactValue): bigint | null {
  const q = X.div(num, den);
  if (q.kind === undefined) {
    if (q.s <= 0n || q.n === 0n) return 0n;
    return (q.n + q.d - 1n) / q.d;
  }
  const n = X.toNumber(q, NaN);
  if (!Number.isFinite(n) || n < 0) return null;
  return BigInt(Math.ceil(n));
}

function isSilence(note: Note): boolean {
  return Boolean(!isMeasureNote(note) && note.id !== 0
    && note.hasExpression('startTime') && note.hasExpression('duration') && !note.hasExpression('frequency'));
}

function startParentIdFromSource(source: string | undefined): number {
  if (!source) return -1;
  const trimmed = source.trim();
  const m = trimmed.match(/^\(?\[(\d+)\]\.(?:t|s|start|startTime)\b/);
  return m ? Number(m[1]) : -1;
}

function emptyFailure(mode: DropMode, pitchAnchor: BackwardPitchAnchor, targetNoteId: number, reason: string): PlacementPlan {
  return {
    ok: false,
    reason,
    mode,
    pitchAnchor,
    targetNoteId,
    needsOverflowChoice: false,
    deficitSec: 0,
    deficitBeats: 0,
    deficitExpr: null,
    barAlignedShiftSec: null,
    barAlignedShiftBeats: null,
    barAlignedShiftExpr: null,
    availableSec: 0,
    canCompress: false,
    compressScaleText: null,
    minCompressedDurSec: null,
    shortNoteWarning: false,
    nonLinearWarning: false,
    approxPitchFallback: false,
    shiftInvariantWarnings: [],
    omittedNoteIds: [],
    appliedOverflow: null,
    effectiveShiftExpr: null,
    existingStartRewrites: new Map(),
    importedNotes: [],
    previewNotes: [],
    label: 'Import Module',
  };
}

function makeOriginExpr(targetExpr: string, subtractExpr: string, isZeroSub: boolean): string {
  if (isZeroSub) return targetExpr;
  return `${targetExpr} - ${wrapFactor(subtractExpr)}`;
}

export async function planModulePlacement(
  targetModule: Module,
  targetNoteId: number,
  moduleData: unknown,
  options: PlacementOptions,
): Promise<PlacementPlan> {
  const mode = normalizeDropMode(options.mode, 'after');
  const pitchAnchor: BackwardPitchAnchor = options.pitchAnchor ?? 'resolve';
  const targetNote = targetModule.getNoteById(targetNoteId);
  if (!targetNote) return emptyFailure(mode, pitchAnchor, targetNoteId, 'Target note not found.');
  if (isSilence(targetNote)) return emptyFailure(mode, pitchAnchor, targetNoteId, 'Cannot drop onto a silence. Drop on a note or the BaseNote instead.');
  if (targetNoteId !== 0) {
    if (!targetNote.hasExpression('startTime')) {
      return emptyFailure(mode, pitchAnchor, targetNoteId, 'Target note must define startTime.');
    }
    if (mode === 'after' && !targetNote.hasExpression('duration')) {
      return emptyFailure(mode, pitchAnchor, targetNoteId, 'Target note must define duration for after placement.');
    }
  }
  if (!isInputScore(moduleData)) return emptyFailure(mode, pitchAnchor, targetNoteId, 'Invalid module data.');

  targetModule.evaluateModule();
  const baseStartVal = targetModule.baseNote.getExactVariable('startTime') ?? ZERO;
  const baseDurVal = targetModule.baseNote.getExactVariable('duration') ?? ONE;
  const baseFreqVal = targetModule.baseNote.getExactVariable('frequency') ?? new Fraction(263);
  const targetIsMeasure = isMeasureNote(targetNote);
  const targetStartVal = targetNote.getExactVariable('startTime') ?? baseStartVal;
  const targetDurVal = targetNote.getExactVariable('duration') ?? baseDurVal;
  const targetFreqVal = (!targetIsMeasure ? targetNote.getExactVariable('frequency') : null) ?? baseFreqVal;

  const analysis = await analyzeModulePlacement(moduleData, baseDurVal);
  const backward = isBackwardDropMode(mode);
  if (backward && analysis.timeShiftInvariant === false) {
    return emptyFailure(mode, pitchAnchor, targetNoteId, 'Cannot place backward: module start times are not anchored relative to base.t.');
  }

  let importedModule: Module;
  try {
    importedModule = await Module.loadFromJSON(moduleData);
  } catch (e) {
    return emptyFailure(mode, pitchAnchor, targetNoteId, `Invalid module: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (hasDependencyCycle(importedModule)) {
    return emptyFailure(mode, pitchAnchor, targetNoteId, 'Cannot place module: dependency cycle detected.');
  }
  if (X.compare(analysis.spanVal, ZERO) < 0) {
    return emptyFailure(mode, pitchAnchor, targetNoteId, 'Cannot place module: evaluated span is negative.');
  }
  // Reject dangling references to note IDs absent from the incoming module so they never bind onto unrelated host notes.
  let missingRefId: number | null = null;
  for (const key of Object.keys(importedModule.notes)) {
    const nid = Number(key);
    if (nid === 0) continue;
    const note = importedModule.notes[nid];
    for (const vName of ['startTime', 'duration', 'frequency', 'amplitude', 'attack', 'release'] as const) {
      const src = note?.getExpressionSource(vName);
      if (!src) continue;
      rewriteNoteReferences(src, (refId) => {
        if (refId !== 0 && !importedModule.notes[refId] && missingRefId === null) {
          missingRefId = refId;
        }
        return refId;
      });
      if (missingRefId !== null) break;
    }
    if (missingRefId !== null) break;
  }
  if (missingRefId !== null) {
    return emptyFailure(mode, pitchAnchor, targetNoteId, `Cannot place module: references unknown note id [${missingRefId}].`);
  }

  let requiredLeadExpr = '0';
  let requiredLeadVal: ExactValue = ZERO;
  if (mode === 'before') {
    requiredLeadExpr = analysis.maxEnd.expr;
    requiredLeadVal = analysis.maxEndVal;
  } else if (mode === 'land-on') {
    requiredLeadExpr = analysis.finalAnchorT.expr;
    requiredLeadVal = analysis.finalAnchorVal;
  }

  const targetAnchorVal = mode === 'after' && targetNoteId !== 0
    ? X.add(targetStartVal, targetDurVal)
    : targetStartVal;

  const spanBeforeAnchorVal = mode === 'before'
    ? analysis.spanVal
    : (mode === 'land-on' ? analysis.finalAnchorOffsetVal : ZERO);
  const plannedMinStartVal = backward
    ? X.sub(targetAnchorVal, spanBeforeAnchorVal)
    : X.add(targetAnchorVal, analysis.minTVal);

  const deficitVal = X.sub(baseStartVal, plannedMinStartVal);
  const hasOverflow = X.compare(deficitVal, ZERO) > 0;
  const deficitSec = hasOverflow ? X.toNumber(deficitVal, 0) : 0;
  const baseDurSec = Math.max(1e-9, X.toNumber(baseDurVal, 1));
  const deficitBeats = deficitSec / baseDurSec;
  const deficitExpr = hasOverflow ? formatDeltaRelBaseD(deficitVal, baseDurVal) : null;

  let barAlignedShiftVal: ExactValue | null = null;
  let barAlignedShiftSec: number | null = null;
  let barAlignedShiftBeats: number | null = null;
  let barAlignedShiftExpr: string | null = null;
  if (hasOverflow) {
    const barDur = findOpeningMeasureDuration(targetModule);
    if (barDur) {
      const bars = ceilDivPositive(deficitVal, barDur);
      if (bars != null && bars > 0n) {
        const candidate = X.mul(barDur, new Fraction(bars));
        if (!X.equals(candidate, deficitVal)) {
          barAlignedShiftVal = candidate;
          barAlignedShiftSec = X.toNumber(candidate, 0);
          barAlignedShiftBeats = barAlignedShiftSec / baseDurSec;
          barAlignedShiftExpr = formatDeltaRelBaseD(candidate, baseDurVal);
        }
      }
    }
  }

  const availableVal = X.sub(targetAnchorVal, baseStartVal);
  const availableSec = X.toNumber(availableVal, 0);
  const canCompress = hasOverflow && X.compare(availableVal, ZERO) > 0 && X.compare(spanBeforeAnchorVal, ZERO) > 0;
  const compressScale = canCompress ? X.div(availableVal, spanBeforeAnchorVal) : null;
  const compressScaleText = compressScale ? X.toText(compressScale) : null;
  const compressScaleNum = compressScale ? X.toNumber(compressScale, 1) : 1;

  let minCompressedDurSec: number | null = null;
  if (canCompress) {
    for (const s of analysis.silhouettes) {
      if (s.isMeasure || s.durSec <= 0) continue;
      const scaled = s.durSec * compressScaleNum;
      if (minCompressedDurSec === null || scaled < minCompressedDurSec) minCompressedDurSec = scaled;
    }
  }
  const shortNoteWarning = minCompressedDurSec !== null && minCompressedDurSec < SHORT_NOTE_WARN_SEC;

  // Compute pitch multiplier for backward 'resolve' anchoring.
  let pitchScaleText: string | null = null;
  let approxPitchFallback = false;
  let previewPitchScale = 1;
  const targetRefF = (targetNoteId === 0 || targetIsMeasure || (backward && pitchAnchor === 'base'))
    ? 'base.f'
    : `[${targetNoteId}].f`;
  const previewRefHz = targetRefF === 'base.f' ? X.toNumber(baseFreqVal, 263) : X.toNumber(targetFreqVal, 263);
  const pitchedCount = analysis.silhouettes.filter((s) => !s.isMeasure && s.freqRatio > 0).length;
  const singleIntervalBackward = mode === 'before'
    && pitchAnchor === 'resolve'
    && targetNoteId !== 0
    && !targetIsMeasure
    && pitchedCount === 1
    && parseAnchors(moduleData.anchors) === null;
  if (backward && pitchAnchor === 'resolve' && targetNoteId !== 0 && !targetIsMeasure) {
    // Use the evaluated final root when landing directly onto the target chord; in `before` mode,
    // phrases marked `resolvesToBase` (e.g. open ii–V cadences) resolve *toward* the target as 1/1.
    const ratio = mode === 'land-on'
      ? analysis.endPitchRatio
      : (analysis.resolvesToBase ? (ONE as ExactValue) : analysis.endPitchRatio);
    if (!X.equals(ratio, ONE) && !X.isZero(ratio)) {
      const inv = X.div(ONE, ratio);
      if (inv.kind === 'approx' && ratio.kind !== 'approx') approxPitchFallback = true;
      pitchScaleText = X.toText(inv);
      previewPitchScale = singleIntervalBackward
        ? X.toNumber(inv, 1) / Math.max(1e-12, X.toNumber(ratio, 1))
        : X.toNumber(inv, 1);
    }
  }

  const baseAnchorSec = X.toNumber(baseStartVal, 0);
  const effectiveOriginSec = backward
    ? (options.overflow === 'compress' && canCompress
      ? baseAnchorSec - X.toNumber(analysis.minTVal, 0) * compressScaleNum
      : (options.overflow === 'shift' && hasOverflow
        ? X.toNumber(targetAnchorVal, 0) + (options.alignToMeasure && barAlignedShiftSec != null ? barAlignedShiftSec : deficitSec) - X.toNumber(requiredLeadVal, 0)
        : X.toNumber(targetAnchorVal, 0) - X.toNumber(requiredLeadVal, 0)))
    : (options.overflow === 'shift' && hasOverflow
      ? X.toNumber(targetAnchorVal, 0) + (options.alignToMeasure && barAlignedShiftSec != null ? barAlignedShiftSec : deficitSec)
      : X.toNumber(targetAnchorVal, 0));
  const previewTimeScale = (options.overflow === 'compress' && canCompress) ? compressScaleNum : 1;
  const baseHz = Math.max(1e-9, X.toNumber(baseFreqVal, 263));
  const formatPreviewRatio = (hz: number): { num?: string; den?: string } => {
    const rel = hz / baseHz;
    if (!Number.isFinite(rel) || rel <= 0) return {};
    try {
      const f = new Fraction(rel).simplify(1e-5);
      if (f.n <= 99999n && f.d <= 99999n) {
        return { num: String(f.n), den: String(f.d) };
      }
      const approx = new Fraction(rel).simplify(1e-3);
      if (approx.n <= 9999n && approx.d <= 9999n) {
        return { num: `~${approx.n}`, den: String(approx.d) };
      }
    } catch {}
    return { num: rel.toFixed(2) };
  };
  const previewNotes: PreviewNoteRect[] = analysis.silhouettes
    .filter((s) => !s.isMeasure)
    .map((s) => {
      const startSec = effectiveOriginSec + s.startSec * previewTimeScale;
      const freqHz = previewRefHz * previewPitchScale * s.freqRatio;
      const frac = formatPreviewRatio(freqHz);
      return {
        startSec,
        durSec: s.durSec * previewTimeScale,
        freqHz,
        num: frac.num,
        den: frac.den,
        color: s.color,
        overflows: startSec < baseAnchorSec - 1e-9,
      };
    });

  let needsOverflowChoice = hasOverflow && options.overflow == null;
  let effectiveShiftExpr: string | null = null;
  let existingStartRewrites = new Map<number, string>();
  let shiftInvariantWarnings: ShiftInvariantWarning[] = [];

  if (hasOverflow && (options.overflow === 'shift' || needsOverflowChoice)) {
    const useBar = !!(options.alignToMeasure && barAlignedShiftExpr && barAlignedShiftVal);
    const shiftVal = useBar ? barAlignedShiftVal! : deficitVal;
    const shiftExpr = useBar ? barAlignedShiftExpr! : deficitExpr!;
    existingStartRewrites = buildExistingShiftRewrites(targetModule, shiftExpr);
    const check = await verifyShiftInvariance(targetModule, existingStartRewrites, shiftVal);
    shiftInvariantWarnings = check.warnings;
    if (check.hasCycle) {
      return emptyFailure(mode, pitchAnchor, targetNoteId, 'Cannot shift existing notes: dependency cycle detected.');
    }
    if (options.overflow === 'shift') {
      if (shiftInvariantWarnings.length > 0) {
        needsOverflowChoice = true;
      } else {
        effectiveShiftExpr = shiftExpr;
      }
    }
  }

  const baseName = options.label
    || (typeof options.filename === 'string' ? options.filename.replace(/\.json$/i, '') : null)
    || (isRecord(moduleData.meta) && typeof moduleData.meta.title === 'string' ? moduleData.meta.title : null)
    || 'module';

  if (needsOverflowChoice || options.overflow === 'cancel') {
    return {
      ok: true,
      mode,
      pitchAnchor,
      targetNoteId,
      needsOverflowChoice,
      deficitSec,
      deficitBeats,
      deficitExpr,
      barAlignedShiftSec,
      barAlignedShiftBeats,
      barAlignedShiftExpr,
      availableSec,
      canCompress,
      compressScaleText,
      minCompressedDurSec,
      shortNoteWarning,
      nonLinearWarning: analysis.nonLinearTiming,
      approxPitchFallback,
      shiftInvariantWarnings,
      omittedNoteIds: [],
      appliedOverflow: options.overflow === 'cancel' ? 'cancel' : null,
      effectiveShiftExpr: null,
      existingStartRewrites: new Map(),
      importedNotes: [],
      previewNotes,
      label: `Drop ${baseName} ${mode} note ${targetNoteId}`,
    };
  }

  if (hasOverflow && options.overflow === 'compress' && !canCompress) {
    return emptyFailure(mode, pitchAnchor, targetNoteId, 'No space before piece start to compress the module.');
  }

  const omitIds = new Set<number>();
  if (mode === 'land-on' && options.omitFinalRoot && analysis.finalRootNoteId != null && targetNoteId !== 0 && !targetIsMeasure) {
    omitIds.add(analysis.finalRootNoteId);
  }

  let maxId = 0;
  for (const id of Object.keys(targetModule.notes)) maxId = Math.max(maxId, Number(id));
  const allIds = Object.keys(importedModule.notes)
    .map(Number)
    .filter((id) => id !== 0 && !omitIds.has(id))
    .sort((a, b) => a - b);
  let reserved: number[];
  try {
    reserved = planNoteIds(targetModule, allIds.length, maxId + 1);
  } catch (e) {
    return emptyFailure(mode, pitchAnchor, targetNoteId, e instanceof Error ? e.message : String(e));
  }
  const mapping: Record<number, number> = { 0: targetNoteId };
  allIds.forEach((oldId, idx) => { mapping[oldId] = reserved[idx]; });

  const compressing = hasOverflow && options.overflow === 'compress' && compressScale != null && compressScaleText != null;
  const targetTimeRef = targetNoteId === 0
    ? (effectiveShiftExpr ? `(base.t + ${wrapFactor(effectiveShiftExpr)})` : 'base.t')
    : `[${targetNoteId}].t`;

  const availExpr = compressing ? formatDeltaRelBaseD(availableVal, baseDurVal) : null;
  const minTScaledExpr = compressing && !X.isZero(analysis.minTVal)
    ? formatDeltaRelBaseD(X.mul(analysis.minTVal, compressScale!), baseDurVal)
    : '0';

  let placedOriginRaw: string;
  if (mode === 'after' && targetNoteId !== 0) {
    placedOriginRaw = `${targetTimeRef} + [${targetNoteId}].d`;
  } else if (backward) {
    if (compressing && availExpr != null) {
      const leadCompressed = minTScaledExpr === '0'
        ? availExpr
        : `${wrapFactor(availExpr)} + ${wrapFactor(minTScaledExpr)}`;
      placedOriginRaw = makeOriginExpr(targetTimeRef, leadCompressed, false);
    } else if (targetNoteId === 0 && effectiveShiftExpr && effectiveShiftExpr === requiredLeadExpr && X.isZero(analysis.minTVal)) {
      placedOriginRaw = 'base.t';
    } else {
      placedOriginRaw = makeOriginExpr(targetTimeRef, requiredLeadExpr, X.isZero(requiredLeadVal));
    }
  } else {
    placedOriginRaw = targetTimeRef;
  }

  const scaledBaseDurExpr = compressing ? `(base.d * ${wrapFactor(compressScaleText!)})` : 'base.d';

  let remappingOmitted = false;
  let omittedSelfRef = false;
  function remapSource(
    source: string,
    varName: ExpressionName,
    omittedDurFallback?: string,
    omittedFreqFallback?: string,
  ): string {
    const result = rewriteNoteReferences(source, (id, prop, match) => {
      const canonical = Object.hasOwn(PropertyMap, prop)
        ? PropertyMap[prop as keyof typeof PropertyMap]
        : undefined;
      if (omitIds.has(id)) {
        if (remappingOmitted) {
          omittedSelfRef = true;
          return null;
        }
        if (canonical === 'startTime') return targetTimeRef;
        if (canonical === 'frequency') return omittedFreqFallback ?? targetRefF;
        if (canonical === 'duration') return omittedDurFallback ?? `[${targetNoteId}].d`;
        return `[${targetNoteId}].${prop}`;
      }
      if (id !== 0) return mapping[id] ?? id;
      if (canonical === 'duration') {
        return (varName === 'startTime' || varName === 'duration') ? scaledBaseDurExpr : 'base.d';
      }
      if (canonical === 'startTime') {
        if (mode === 'after' && targetNoteId !== 0) {
          return source.trim() === match ? placedOriginRaw : `(${placedOriginRaw})`;
        }
        return backward ? `(${placedOriginRaw})` : placedOriginRaw;
      }
      if (canonical === 'frequency') {
        if (pitchScaleText) {
          const expr = `${wrapFactor(pitchScaleText)} * ${targetRefF}`;
          return source.trim() === match ? expr : `(${expr})`;
        }
        return targetRefF;
      }
      if (targetNoteId === 0 || targetIsMeasure) return `base.${prop}`;
      return `[${targetNoteId}].${prop}`;
    });
    const out = result ?? source;
    if (compressing && varName === 'duration') {
      const info = expressionRefsTime(source);
      if (!info.hasAnyDur && !info.hasBaseT && !info.hasOtherT) {
        return `${wrapFactor(out)} * ${wrapFactor(compressScaleText!)}`;
      }
    }
    return out;
  }

  let omittedDurExpr: string | undefined;
  let omittedFreqExpr: string | undefined;
  if (omitIds.size === 1) {
    const [omittedId] = omitIds;
    const omNote = importedModule.notes[omittedId];
    const durSrc = omNote?.getExpressionSource('duration');
    if (durSrc) {
      remappingOmitted = true;
      omittedSelfRef = false;
      const mapped = remapSource(durSrc, 'duration');
      remappingOmitted = false;
      if (!omittedSelfRef) omittedDurExpr = wrapFactor(mapped);
    }
    if (pitchAnchor !== 'resolve') {
      const freqSrc = omNote?.getExpressionSource('frequency');
      if (freqSrc) {
        remappingOmitted = true;
        omittedSelfRef = false;
        const mapped = remapSource(freqSrc, 'frequency');
        remappingOmitted = false;
        if (!omittedSelfRef) omittedFreqExpr = wrapFactor(mapped);
      }
    }
  }

  // Raw note map for preserving optional additive v3 fields (pan, brightness, vibrato, articulation, voice, sustain).
  const rawById = new Map<number, Record<string, unknown>>();
  for (const rn of moduleData.notes) {
    const rid = Number(rn.id);
    if (!Number.isInteger(rid) || rid === 0) continue;
    rawById.set(rid, rn);
  }

  const importedNotes: PreparedImportedNote[] = allIds.map((oldId) => {
    const impNote = importedModule.notes[oldId];
    const newId = mapping[oldId];
    const expressions: Partial<Record<ExpressionName, string>> = {};
    for (const key of EXPRESSION_VARS) {
      if (!impNote.hasExpression(key)) continue;
      const src = impNote.getExpressionSource(key);
      if (src == null) continue;
      if (key === 'frequency' && singleIntervalBackward && pitchScaleText && oldId === analysis.finalRootNoteId) {
        expressions[key] = `${wrapFactor(pitchScaleText)} * ${targetRefF}`;
      } else {
        expressions[key] = remapSource(src, key, omittedDurExpr, omittedFreqExpr);
      }
    }
    let parentId: number | undefined = impNote.parentId;
    if (parentId !== undefined) {
      parentId = Object.hasOwn(mapping, parentId) ? mapping[parentId] : targetNoteId;
    }
    if (isMeasureNote(impNote)) {
      const p = startParentIdFromSource(expressions.startTime);
      parentId = p >= 0 ? p : targetNoteId;
    }
    const rn = rawById.get(oldId) ?? {};
    const extras: Partial<ScoreFields> = {};
    if (typeof rn.pan === 'number' && Number.isFinite(rn.pan)) extras.pan = rn.pan;
    if (typeof rn.brightness === 'number' && Number.isFinite(rn.brightness)) extras.brightness = rn.brightness;
    if (typeof rn.vibrato === 'number' && Number.isFinite(rn.vibrato)) extras.vibrato = rn.vibrato;
    if (typeof rn.articulation === 'string') extras.articulation = rn.articulation;
    if (typeof rn.voice === 'string') extras.voice = rn.voice;
    if (typeof rn.sustain === 'boolean') extras.sustain = rn.sustain;
    return {
      id: newId,
      oldId,
      parentId,
      expressions,
      color: impNote.properties.color,
      instrument: impNote.properties.instrument,
      measure: isMeasureNote(impNote),
      timeSignature: impNote.properties.timeSignature ?? null,
      filename: options.filename ?? null,
      extras,
    };
  });

  // Fallback for compressed modules that mixed literal absolute-second start offsets
  // (e.g. `base.t + 1.5`) so every note lands mathematically inside [base.t, targetAnchor].
  if (compressing && compressScale != null && importedNotes.length <= 2000) {
    const baseNoteProbe: Record<string, unknown> = {
      ...(targetModule.createModuleJSON().baseNote as Record<string, unknown>),
    };
    const tempProbeNotes: Record<string, unknown>[] = [];
    if (targetNoteId !== 0) {
      tempProbeNotes.push({
        id: targetNoteId,
        startTime: X.toText(targetStartVal),
        duration: X.toText(targetDurVal),
        frequency: X.toText(targetFreqVal),
      });
    }
    for (const n of importedNotes) {
      tempProbeNotes.push({ id: n.id, ...n.expressions });
    }
    const checkMod = await Module.loadFromJSON({ baseNote: baseNoteProbe, notes: tempProbeNotes });
    checkMod.evaluateModule();
    const origRecvEntries = placementRecvEntriesCache.get(analysis) ?? (await (async () => {
      const probe = await createProbeModule(moduleData, '0', X.toText(baseDurVal) || '1', '1');
      if (probe.hasCycle) return new Map<number, ProbeEntry>();
      probe.mod.evaluateModule();
      return snapshotProbeEntries(probe.mod);
    })());
    for (const n of importedNotes) {
      const ev = checkMod.notes[n.id];
      const orig = origRecvEntries.get(n.oldId);
      if (!ev || !orig || orig.start == null || orig.dur == null) continue;
      const wantT = X.add(baseStartVal, X.mul(X.sub(orig.start, analysis.minTVal), compressScale));
      const wantD = X.mul(orig.dur, compressScale);
      const gotT = ev.getExactVariable('startTime');
      const gotD = ev.getExactVariable('duration');
      if (!gotT || !X.equals(gotT, wantT)) {
        const offsetFromTarget = X.sub(targetAnchorVal, wantT);
        n.expressions.startTime = X.isZero(offsetFromTarget)
          ? `(${targetTimeRef})`
          : `(${targetTimeRef} - ${wrapFactor(formatDeltaRelBaseD(offsetFromTarget, baseDurVal))})`;
      }
      if (!gotD || !X.equals(gotD, wantD)) {
        n.expressions.duration = formatDeltaRelBaseD(wantD, baseDurVal);
      }
    }
  }

  const suffix = hasOverflow
    ? (options.overflow === 'shift'
      ? ` (shifted +${(options.alignToMeasure && barAlignedShiftBeats != null ? barAlignedShiftBeats : deficitBeats).toFixed(2).replace(/\.?0+$/, '')} beats)`
      : ` (compressed ×${compressScaleText})`)
    : '';

  return {
    ok: true,
    mode,
    pitchAnchor,
    targetNoteId,
    needsOverflowChoice: false,
    deficitSec,
    deficitBeats,
    deficitExpr,
    barAlignedShiftSec,
    barAlignedShiftBeats,
    barAlignedShiftExpr,
    availableSec,
    canCompress,
    compressScaleText,
    minCompressedDurSec,
    shortNoteWarning,
    nonLinearWarning: analysis.nonLinearTiming,
    approxPitchFallback,
    shiftInvariantWarnings,
    omittedNoteIds: [...omitIds],
    appliedOverflow: hasOverflow ? (options.overflow ?? null) : null,
    effectiveShiftExpr,
    existingStartRewrites,
    importedNotes,
    previewNotes,
    label: `Drop ${baseName} ${mode} note ${targetNoteId}${suffix}`,
  };
}

/** Mutate `targetModule` according to a finalized PlacementPlan and return inserted note IDs. */
export function applyPlacementPlan(targetModule: Module, plan: PlacementPlan): number[] {
  if (!plan.ok || plan.needsOverflowChoice || plan.appliedOverflow === 'cancel') return [];
  const batchIds: number[] = [0];
  for (const [id, expr] of plan.existingStartRewrites) {
    const note = targetModule.notes[id];
    if (!note) continue;
    note.setVariable('startTimeString', expr);
    batchIds.push(id);
  }
  const insertedIds: number[] = [];
  for (const spec of plan.importedNotes) {
    const note = new Note(spec.id);
    note.module = targetModule;
    if (spec.parentId !== undefined) note.parentId = spec.parentId;
    if (spec.color !== undefined) note.properties.color = spec.color;
    if (spec.instrument != null) note.properties.instrument = spec.instrument;
    if (spec.measure) note.properties.measure = true;
    if (spec.timeSignature != null) note.properties.timeSignature = spec.timeSignature;
    if (spec.filename != null) note.originalFilename = spec.filename;
    for (const key of EXPRESSION_VARS) {
      const expr = spec.expressions[key];
      if (expr != null) note.setVariable(`${key}String`, expr);
    }
    if (Object.keys(spec.extras).length > 0) {
      (note as unknown as { v3Meta?: Partial<ScoreFields> }).v3Meta = { ...spec.extras };
    }
    targetModule.notes[note.id] = note;
    if (note.id >= targetModule.nextId) {
      targetModule.nextId = note.id + 1;
    }
    insertedIds.push(note.id);
    batchIds.push(note.id);
  }
  targetModule.anchors = undefined;
  if (typeof targetModule.notes[plan.targetNoteId] !== 'undefined') {
    batchIds.push(plan.targetNoteId);
  }
  targetModule.markNotesDirtyBatch(batchIds);
  targetModule.evaluateModule();
  return insertedIds;
}
