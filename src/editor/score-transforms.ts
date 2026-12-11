/**
 * Pure relational score transformations (zero DOM / Web Audio imports).
 */
import Fraction from 'fraction.js';
import type { Module } from '../module.ts';
import type { ExpressionName, ScoreFields } from '../model-types.ts';
import { Note, EXPRESSION_VARS, isMeasureNote } from '../note.ts';
import { BinaryEvaluator } from '../binary-evaluator.ts';
import { PropertyMap, TokenType } from '../dsl/constants.ts';
import { compileDSL, validateDSL } from '../dsl/index.ts';
import { tokenize } from '../dsl/lexer.ts';
import { rewriteNoteReferences } from '../dsl/remap-note-ids.ts';
import { findDependencyCycle } from '../variable-deps.ts';
import * as X from '../value/exact.ts';

const ZERO = new Fraction(0);
const ONE = new Fraction(1);

function uniqueIds(ids: readonly number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function collectExprVarRefs(source: string): Array<{ id: number; prop: ExpressionName }> {
  const refs: Array<{ id: number; prop: ExpressionName }> = [];
  if (!source || (!source.includes('[') && !source.includes('base'))) return refs;
  let tokens;
  try {
    tokens = tokenize(source);
  } catch {
    return refs;
  }
  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i];
    if (first.type !== TokenType.LBRACKET && first.type !== TokenType.BASE) continue;
    const bracketed = first.type === TokenType.LBRACKET;
    const idTok = bracketed ? tokens[i + 1] : null;
    if (bracketed && (idTok?.type !== TokenType.NUMBER || tokens[i + 2]?.type !== TokenType.RBRACKET || tokens[i + 3]?.type !== TokenType.DOT)) {
      continue;
    }
    if (!bracketed && tokens[i + 1]?.type !== TokenType.DOT) continue;
    const propTok = tokens[i + (bracketed ? 4 : 2)];
    if (!propTok) continue;
    const prop = Object.hasOwn(PropertyMap, propTok.value)
      ? (PropertyMap[propTok.value as keyof typeof PropertyMap] as ExpressionName)
      : undefined;
    if (!prop) continue;
    const id = bracketed ? parseInt(idTok!.value, 10) : 0;
    if (Number.isInteger(id) && id >= 0) refs.push({ id, prop });
  }
  return refs;
}

function propDependsOn(
  mod: Module,
  startId: number,
  prop: ExpressionName,
  predicate: (id: number) => boolean,
): boolean {
  const visited = new Set<number>([startId]);
  const stack: number[] = [startId];
  while (stack.length > 0) {
    const curId = stack.pop()!;
    const note = mod.getNoteById(curId);
    if (!note || !note.hasExpression(prop)) continue;
    const src = note.getExpressionSource(prop);
    if (!src) continue;
    for (const ref of collectExprVarRefs(src)) {
      if (ref.prop !== prop) continue;
      if (predicate(ref.id)) return true;
      if (!visited.has(ref.id)) {
        visited.add(ref.id);
        stack.push(ref.id);
      }
    }
  }
  return false;
}

function copyV3Meta(from: Note, to: Note): void {
  const meta = (from as unknown as { v3Meta?: Partial<ScoreFields> }).v3Meta;
  if (meta && typeof meta === 'object') {
    (to as unknown as { v3Meta?: Partial<ScoreFields> }).v3Meta = { ...meta };
  }
}

function wouldCreateCycle(mod: Module, noteId: number, prop: ExpressionName, expr: string): boolean {
  try {
    return findDependencyCycle(mod, noteId, prop, compileDSL(expr)) !== null;
  } catch {
    return true;
  }
}

function rewriteEndRefToLast(source: string, origId: number, lastId: number): string | null {
  if (!source || !source.includes('[')) return null;
  let tokens;
  try {
    tokens = tokenize(source);
  } catch {
    return null;
  }
  interface RefSpan {
    tokStart: number;
    tokEnd: number;
    idStart: number;
    idEnd: number;
    id: number;
    prop: ExpressionName;
  }
  const refAt = (idx: number): RefSpan | null => {
    if (tokens[idx]?.type !== TokenType.LBRACKET) return null;
    const idTok = tokens[idx + 1];
    if (
      idTok?.type !== TokenType.NUMBER ||
      tokens[idx + 2]?.type !== TokenType.RBRACKET ||
      tokens[idx + 3]?.type !== TokenType.DOT
    ) return null;
    const propTok = tokens[idx + 4];
    if (!propTok) return null;
    const prop = Object.hasOwn(PropertyMap, propTok.value)
      ? (PropertyMap[propTok.value as keyof typeof PropertyMap] as ExpressionName)
      : undefined;
    if (!prop) return null;
    const id = parseInt(idTok.value, 10);
    if (!Number.isInteger(id)) return null;
    return { tokStart: idx, tokEnd: idx + 4, idStart: idTok.start, idEnd: idTok.end, id, prop };
  };
  const tightlyBoundBefore = (t?: string) =>
    t === TokenType.MINUS || t === TokenType.STAR || t === TokenType.SLASH || t === TokenType.CARET;
  const tightlyBoundAfter = (t?: string) =>
    t === TokenType.STAR || t === TokenType.SLASH || t === TokenType.CARET;

  const edits: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const a = refAt(i);
    if (!a || a.id !== origId || (a.prop !== 'startTime' && a.prop !== 'duration')) continue;
    const plusIdx = a.tokEnd + 1;
    if (tokens[plusIdx]?.type !== TokenType.PLUS) continue;
    const b = refAt(plusIdx + 1);
    if (!b || b.id !== origId) continue;
    const isEndPair =
      (a.prop === 'startTime' && b.prop === 'duration') ||
      (a.prop === 'duration' && b.prop === 'startTime');
    if (!isEndPair) continue;
    if (tightlyBoundBefore(tokens[a.tokStart - 1]?.type)) continue;
    if (tightlyBoundAfter(tokens[b.tokEnd + 1]?.type)) continue;
    edits.push({ start: a.idStart, end: a.idEnd }, { start: b.idStart, end: b.idEnd });
    i = b.tokEnd;
  }
  if (edits.length === 0) return null;
  let out = '';
  let cursor = 0;
  const rep = String(lastId);
  for (const e of edits) {
    out += source.slice(cursor, e.start) + rep;
    cursor = e.end;
  }
  return out + source.slice(cursor);
}

function scaleExprByFrac(expr: string, frac: Fraction): string {
  const num = frac.s * frac.n;
  const den = frac.d;
  if (num === den) return expr;
  const factor = den === 1n ? String(num) : `(${num}/${den})`;
  const trimmed = expr.trim();
  const simple = /^(\[\d+\]|base)\.[a-z]+$/i.test(trimmed) || /^\d+$/.test(trimmed);
  return simple ? `${factor} * ${trimmed}` : `${factor} * (${trimmed})`;
}

/** Best bounded rational approximation via continued fractions (max denominator `maxDen`). */
export function bestRationalApprox(value: number, maxDen = 64): [number, number] {
  if (!Number.isFinite(value) || value <= 0) return [1, 1];
  const cap = Number.isFinite(maxDen) ? Math.max(1, Math.trunc(maxDen)) : 64;
  if (value < 1 / cap) return [1, cap];
  let h1 = 1, h2 = 0, k1 = 0, k2 = 1;
  let b = value;
  let stoppedEarly = false;
  for (let i = 0; i < 64; i++) {
    const a = Math.floor(b);
    const h = a * h1 + h2;
    const k = a * k1 + k2;
    if (k > cap) {
      stoppedEarly = true;
      break;
    }
    h2 = h1; h1 = h;
    k2 = k1; k1 = k;
    const rem = b - a;
    if (rem < 1e-12) break;
    b = 1 / rem;
  }
  if (stoppedEarly && k1 > 0) {
    const t = Math.floor((cap - k2) / k1);
    if (t > 0) {
      const sh = t * h1 + h2;
      const sk = t * k1 + k2;
      if (sh >= 1 && sk >= 1 && sk <= cap && Math.abs(value - sh / sk) < Math.abs(value - h1 / k1)) {
        return [sh, sk];
      }
    }
  }
  return [Math.max(1, h1), Math.max(1, k1)];
}

export function transposeSelectionByExpr(mod: Module, ids: number[], factorExpr: string): number[] {
  const uniq = uniqueIds(ids).filter((id) => id !== 0);
  if (uniq.length === 0) return [];
  const trimmed = typeof factorExpr === 'string' ? factorExpr.trim() : '';
  if (!trimmed || !validateDSL(trimmed).valid) return [];
  let compiledFactor;
  try {
    compiledFactor = compileDSL(trimmed);
  } catch {
    return [];
  }
  const idSet = new Set(uniq);
  const factorRefs = collectExprVarRefs(trimmed);
  if (factorRefs.some((r) => r.prop === 'frequency' && idSet.has(r.id))) return [];

  const cache = mod.getEvaluationCache();
  const evaluator = new BinaryEvaluator(mod);
  let factorVal: X.ExactValue;
  try {
    const frac = evaluator.evaluate(compiledFactor, cache);
    factorVal = evaluator._lastExact ?? frac;
  } catch {
    return [];
  }
  if (evaluator._lastEvalUnresolved && evaluator._lastEvalUnresolved.length > 0) return [];
  const factorNum = X.toNumber(factorVal, NaN);
  if (!Number.isFinite(factorNum) || factorNum <= 0) return [];

  const planned: Array<{ note: Note; expr: string }> = [];
  for (const id of uniq) {
    const n = mod.getNoteById(id);
    if (!n || isMeasureNote(n) || !n.hasExpression('frequency')) continue;
    if (propDependsOn(mod, id, 'frequency', (refId) => refId !== id && idSet.has(refId))) continue;
    const src = n.getExpressionSource('frequency') || 'base.f';
    const nextExpr = `(${trimmed}) * (${src})`;
    if (wouldCreateCycle(mod, id, 'frequency', nextExpr)) return [];
    planned.push({ note: n, expr: nextExpr });
  }
  for (const item of planned) {
    item.note.setVariable('frequencyString', item.expr);
  }
  return planned.map((item) => item.note.id);
}

export function invertSelectionRatios(mod: Module, ids: number[]): number[] {
  const notes = uniqueIds(ids)
    .filter((id) => id !== 0)
    .map((id) => mod.getNoteById(id))
    .filter((n): n is Note => Boolean(n && !isMeasureNote(n) && n.hasExpression('frequency')))
    .sort((a, b) => {
      const ta = a.getExactVariable('startTime');
      const tb = b.getExactVariable('startTime');
      if (ta && tb) {
        const cmp = X.compare(ta, tb);
        if (cmp !== 0) return cmp;
      } else if (ta || tb) {
        return ta ? -1 : 1;
      }
      return a.id - b.id;
    });
  if (notes.length < 2) return [];
  const pivot = notes[0];
  const pivotF = pivot.getExactVariable('frequency');
  if (!pivotF || X.isZero(pivotF)) return [];

  const idSet = new Set(notes.map((n) => n.id));
  const pivotDependsOnSelected = propDependsOn(
    mod,
    pivot.id,
    'frequency',
    (refId) => refId !== pivot.id && idSet.has(refId),
  );
  let reanchorPivotExpr: string | null = null;
  if (pivotDependsOnSelected) {
    const baseF = mod.baseNote.getExactVariable('frequency');
    if (baseF && !X.isZero(baseF)) {
      const relBase = X.div(pivotF, baseF);
      const candidate = X.equals(relBase, ONE) ? 'base.f' : `(${X.toText(relBase)}) * base.f`;
      if (!wouldCreateCycle(mod, pivot.id, 'frequency', candidate)) {
        reanchorPivotExpr = candidate;
      }
    }
  }

  const targets: Array<{ n: Note; expr: string }> = [];
  for (const n of notes.slice(1)) {
    const cur = n.getExactVariable('frequency');
    if (!cur || X.isZero(cur)) continue;
    const ratio = X.div(pivotF, cur);
    targets.push({ n, expr: `(${X.toText(ratio)}) * [${pivot.id}].f` });
  }
  if (reanchorPivotExpr !== null) {
    pivot.setVariable('frequencyString', reanchorPivotExpr);
  }
  const touched: number[] = [];
  for (const t of targets) {
    if (wouldCreateCycle(mod, t.n.id, 'frequency', t.expr)) continue;
    t.n.setVariable('frequencyString', t.expr);
    touched.push(t.n.id);
  }
  return touched;
}

export function retrogradeSelectionTiming(mod: Module, ids: number[]): number[] {
  const entries = uniqueIds(ids)
    .filter((id) => id !== 0)
    .map((id) => mod.getNoteById(id))
    .filter((n): n is Note => Boolean(n && !isMeasureNote(n) && n.hasExpression('startTime') && n.hasExpression('duration')))
    .map((n) => ({ n, s: n.getExactVariable('startTime'), d: n.getExactVariable('duration') }))
    .filter((e): e is { n: Note; s: X.ExactValue; d: X.ExactValue } => e.s != null && e.d != null);
  if (entries.length < 2) return [];
  let minT = entries[0].s;
  let maxEnd = X.add(minT, entries[0].d);
  for (const { s, d } of entries) {
    const e = X.add(s, d);
    if (X.compare(s, minT) < 0) minT = s;
    if (X.compare(e, maxEnd) > 0) maxEnd = e;
  }
  const baseT = mod.baseNote.getExactVariable('startTime') ?? ZERO;
  const baseD = mod.baseNote.getExactVariable('duration');
  const hasPosBaseD = Boolean(baseD && X.compare(baseD, ZERO) > 0);
  const rewrites = entries.map(({ n, s, d }) => {
    const newStart = X.add(minT, X.sub(maxEnd, X.add(s, d)));
    const rel = X.sub(newStart, baseT);
    let expr: string;
    if (X.isZero(rel)) {
      expr = 'base.t';
    } else if (hasPosBaseD) {
      const units = X.div(rel, baseD!);
      if (X.isRational(units)) {
        const neg = units.s < 0n;
        const mag = neg ? units.neg() : units;
        const term = mag.equals(1) ? 'base.d' : `${X.toText(mag)} * base.d`;
        expr = neg ? `base.t - ${term}` : `base.t + ${term}`;
      } else {
        expr = `base.t + (${X.toText(rel)})`;
      }
    } else {
      expr = `base.t + (${X.toText(rel)})`;
    }
    return { n, expr };
  });
  const touched: number[] = [];
  for (const r of rewrites) {
    if (wouldCreateCycle(mod, r.n.id, 'startTime', r.expr)) continue;
    r.n.setVariable('startTimeString', r.expr);
    touched.push(r.n.id);
  }
  return touched;
}

export function scaleSelectionDuration(mod: Module, ids: number[], num: number, den: number): number[] {
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return [];
  let frac: Fraction;
  try {
    frac = new Fraction(num, den);
  } catch {
    return [];
  }
  if (frac.s <= 0n || frac.n === 0n) return [];
  const uniq = uniqueIds(ids).filter((id) => id !== 0);
  const idSet = new Set(uniq);
  const touched: number[] = [];
  for (const id of uniq) {
    const n = mod.getNoteById(id);
    if (!n || !n.hasExpression('duration')) continue;
    if (propDependsOn(mod, id, 'duration', (refId) => refId !== id && idSet.has(refId))) continue;
    const src = n.getExpressionSource('duration') || 'base.d';
    n.setVariable('durationString', scaleExprByFrac(src, frac));
    touched.push(id);
  }
  return touched;
}

export function splitNoteExact(mod: Module, noteId: number, parts: number): number[] {
  if (!Number.isFinite(parts) || parts < 2) return [];
  const k = Math.max(2, Math.min(16, Math.trunc(parts)));
  const orig = mod.getNoteById(noteId);
  if (!orig || noteId === 0 || isMeasureNote(orig) || !orig.hasExpression('duration')) return [];
  const existingIds = Object.keys(mod.notes)
    .map(Number)
    .filter((id) => Number.isInteger(id) && id !== 0 && id !== orig.id);
  const origDurSrc = orig.getExpressionSource('duration') || 'base.d';
  orig.setVariable('durationString', scaleExprByFrac(origDurSrc, new Fraction(1, k)));
  let maxId = 0;
  for (const key of Object.keys(mod.notes)) maxId = Math.max(maxId, Number(key));
  const newIds = mod.reserveNoteIds(k - 1, maxId + 1);
  let prevId = orig.id;
  for (const nid of newIds) {
    const copy = new Note(nid);
    copy.module = mod;
    copy.properties.color = orig.properties.color;
    copy.properties.instrument = orig.properties.instrument;
    copy.setVariable('startTimeString', `[${prevId}].t + [${prevId}].d`);
    copy.setVariable('durationString', `[${orig.id}].d`);
    if (orig.hasExpression('frequency')) copy.setVariable('frequencyString', `[${orig.id}].f`);
    if (orig.hasExpression('amplitude')) copy.setVariable('amplitudeString', orig.getExpressionSource('amplitude')!);
    if (orig.hasExpression('attack')) copy.setVariable('attackString', orig.getExpressionSource('attack')!);
    if (orig.hasExpression('release')) copy.setVariable('releaseString', orig.getExpressionSource('release')!);
    copyV3Meta(orig, copy);
    mod.notes[nid] = copy;
    prevId = nid;
  }
  const lastId = newIds[newIds.length - 1];
  for (const depId of existingIds) {
    const dep = mod.getNoteById(depId);
    if (!dep || !dep.hasExpression('startTime')) continue;
    const src = dep.getExpressionSource('startTime');
    if (!src) continue;
    const rewritten = rewriteEndRefToLast(src, orig.id, lastId);
    if (rewritten != null && rewritten !== src && !wouldCreateCycle(mod, depId, 'startTime', rewritten)) {
      dep.setVariable('startTimeString', rewritten);
    }
  }
  return [orig.id, ...newIds];
}

export function repeatSelectionRelationally(mod: Module, ids: number[], copies: number): number[] {
  if (!Number.isFinite(copies) || copies < 1) return [];
  const count = Math.max(1, Math.min(32, Math.trunc(copies)));
  const selected = uniqueIds(ids)
    .filter((id) => id !== 0)
    .map((id) => mod.getNoteById(id))
    .filter((n): n is Note => Boolean(n && n.hasExpression('startTime') && n.hasExpression('duration')))
    .map((n) => ({ n, s: n.getExactVariable('startTime'), d: n.getExactVariable('duration') }))
    .filter((e): e is { n: Note; s: X.ExactValue; d: X.ExactValue } => e.s != null && e.d != null)
    .sort((a, b) => a.n.id - b.n.id);
  if (selected.length === 0) return [];
  let minT = selected[0].s;
  let maxEnd = X.add(minT, selected[0].d);
  let tailNote = selected[0].n;
  for (const { n, s, d } of selected) {
    const e = X.add(s, d);
    if (X.compare(s, minT) < 0) minT = s;
    if (X.compare(e, maxEnd) > 0) { maxEnd = e; tailNote = n; }
  }
  if (X.compare(maxEnd, minT) <= 0) return [];
  const selSet = new Set(selected.map((e) => e.n.id));
  let maxId = 0;
  for (const key of Object.keys(mod.notes)) maxId = Math.max(maxId, Number(key));
  const reserved = mod.reserveNoteIds(selected.length * count, maxId + 1);
  const created: number[] = [];
  let cursor = 0;
  let prevAnchorId = tailNote.id;
  for (let rep = 1; rep <= count; rep++) {
    const map = new Map<number, number>();
    for (const { n } of selected) map.set(n.id, reserved[cursor++]);
    for (const { n, s } of selected) {
      const nid = map.get(n.id)!;
      const copy = new Note(nid);
      copy.module = mod;
      copy.properties.color = n.properties.color;
      copy.properties.instrument = n.properties.instrument;
      copy.properties.measure = n.properties.measure;
      if (n.properties.timeSignature != null) copy.properties.timeSignature = n.properties.timeSignature;
      copyV3Meta(n, copy);
      for (const k of EXPRESSION_VARS) {
        if (!n.hasExpression(k)) continue;
        const src = n.getExpressionSource(k)!;
        if (k === 'startTime') {
          const relOffset = X.sub(s, minT);
          const remapped = rewriteNoteReferences(src, (refId, prop, orig) =>
            selSet.has(refId) ? `[${map.get(refId)}].${prop}` : orig,
          );
          const dependsInternal = selSet.size > 1 && collectExprVarRefs(src).some(
            (ref) => ref.prop === 'startTime' && ref.id !== n.id && selSet.has(ref.id),
          );
          if (dependsInternal && remapped) {
            copy.setVariable('startTimeString', remapped);
          } else {
            copy.setVariable(
              'startTimeString',
              X.isZero(relOffset)
                ? `([${prevAnchorId}].t + [${prevAnchorId}].d)`
                : `([${prevAnchorId}].t + [${prevAnchorId}].d + ${X.toText(relOffset)})`,
            );
          }
        } else {
          const remapped = rewriteNoteReferences(src, (refId, prop, orig) =>
            selSet.has(refId) ? `[${map.get(refId)}].${prop}` : orig,
          );
          copy.setVariable(`${k}String`, remapped ?? src);
        }
      }
      mod.notes[nid] = copy;
      created.push(nid);
    }
    prevAnchorId = map.get(tailNote.id)!;
  }
  return created;
}

export function rationalizeSelectionPitches(mod: Module, ids: number[], maxDen = 32): number[] {
  const baseF = X.toNumber(mod.baseNote.getExactVariable('frequency'), NaN);
  if (!Number.isFinite(baseF) || baseF <= 0) return [];
  const touched: number[] = [];
  for (const id of uniqueIds(ids)) {
    if (id === 0) continue;
    const n = mod.getNoteById(id);
    if (!n || isMeasureNote(n) || !n.hasExpression('frequency')) continue;
    const hz = X.toNumber(n.getExactVariable('frequency'), NaN);
    if (!Number.isFinite(hz) || hz <= 0) continue;
    const [num, den] = bestRationalApprox(hz / baseF, maxDen);
    const expr = num === den ? 'base.f' : `(${num}/${den}) * base.f`;
    if (wouldCreateCycle(mod, id, 'frequency', expr)) continue;
    n.setVariable('frequencyString', expr);
    touched.push(id);
  }
  return touched;
}
