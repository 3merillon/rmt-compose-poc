/**
 * Pure relational score transformations (zero DOM / Web Audio imports).
 */
import Fraction from 'fraction.js';
import type { Module } from '../module.ts';
import { Note, EXPRESSION_VARS, isMeasureNote } from '../note.ts';
import { rewriteNoteReferences } from '../dsl/remap-note-ids.ts';
import * as X from '../value/exact.ts';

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
  let h1 = 1, h2 = 0, k1 = 0, k2 = 1;
  let b = value;
  for (let i = 0; i < 32; i++) {
    const a = Math.floor(b);
    const h = a * h1 + h2;
    const k = a * k1 + k2;
    if (k > maxDen) break;
    h2 = h1; h1 = h;
    k2 = k1; k1 = k;
    const rem = b - a;
    if (rem < 1e-12) break;
    b = 1 / rem;
  }
  return [Math.max(1, h1), Math.max(1, k1)];
}

export function transposeSelectionByExpr(mod: Module, ids: number[], factorExpr: string): number[] {
  const touched: number[] = [];
  for (const id of ids) {
    if (id === 0) continue;
    const n = mod.getNoteById(id);
    if (!n || isMeasureNote(n) || !n.hasExpression('frequency')) continue;
    const src = n.getExpressionSource('frequency') || 'base.f';
    n.setVariable('frequencyString', `(${factorExpr}) * (${src})`);
    touched.push(id);
  }
  return touched;
}

export function invertSelectionRatios(mod: Module, ids: number[]): number[] {
  const notes = ids
    .filter((id) => id !== 0)
    .map((id) => mod.getNoteById(id))
    .filter((n): n is Note => Boolean(n && !isMeasureNote(n) && n.hasExpression('frequency')))
    .sort((a, b) => (a.getVariable('startTime')?.valueOf() ?? 0) - (b.getVariable('startTime')?.valueOf() ?? 0) || a.id - b.id);
  if (notes.length < 2) return [];
  const pivot = notes[0];
  const pivotF = pivot.getExactVariable('frequency');
  if (!pivotF) return [];
  const targets = notes.slice(1).map((n) => {
    const cur = n.getExactVariable('frequency')!;
    const ratio = X.div(pivotF, cur);
    return { n, expr: `(${X.toText(ratio)}) * [${pivot.id}].f` };
  });
  for (const t of targets) t.n.setVariable('frequencyString', t.expr);
  return targets.map((t) => t.n.id);
}

export function retrogradeSelectionTiming(mod: Module, ids: number[]): number[] {
  const notes = ids
    .filter((id) => id !== 0)
    .map((id) => mod.getNoteById(id))
    .filter((n): n is Note => Boolean(n && !isMeasureNote(n) && n.hasExpression('startTime') && n.hasExpression('duration')));
  if (notes.length < 2) return [];
  let minT = notes[0].getExactVariable('startTime')!;
  let maxEnd = X.add(minT, notes[0].getExactVariable('duration')!);
  for (const n of notes) {
    const s = n.getExactVariable('startTime')!;
    const e = X.add(s, n.getExactVariable('duration')!);
    if (X.compare(s, minT) < 0) minT = s;
    if (X.compare(e, maxEnd) > 0) maxEnd = e;
  }
  const baseT = mod.baseNote.getExactVariable('startTime') ?? new Fraction(0);
  const rewrites = notes.map((n) => {
    const s = n.getExactVariable('startTime')!;
    const d = n.getExactVariable('duration')!;
    const newStart = X.add(minT, X.sub(maxEnd, X.add(s, d)));
    const rel = X.sub(newStart, baseT);
    const expr = X.isZero(rel) ? 'base.t' : `base.t + (${X.toText(rel)})`;
    return { n, expr };
  });
  for (const r of rewrites) r.n.setVariable('startTimeString', r.expr);
  return rewrites.map((r) => r.n.id);
}

export function scaleSelectionDuration(mod: Module, ids: number[], num: number, den: number): number[] {
  const frac = new Fraction(num, den);
  const idSet = new Set(ids);
  const touched: number[] = [];
  for (const id of ids) {
    if (id === 0) continue;
    const n = mod.getNoteById(id);
    if (!n || !n.hasExpression('duration')) continue;
    const src = n.getExpressionSource('duration') || 'base.d';
    const refMatch = src.trim().match(/^\[(\d+)\]\.(?:d|dur|duration)$/);
    if (refMatch && idSet.has(Number(refMatch[1]))) continue;
    n.setVariable('durationString', scaleExprByFrac(src, frac));
    touched.push(id);
  }
  return touched;
}

export function splitNoteExact(mod: Module, noteId: number, parts: number): number[] {
  const k = Math.max(2, Math.min(16, Math.trunc(parts)));
  const orig = mod.getNoteById(noteId);
  if (!orig || noteId === 0 || isMeasureNote(orig) || !orig.hasExpression('duration')) return [];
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
    mod.notes[nid] = copy;
    prevId = nid;
  }
  return [orig.id, ...newIds];
}

export function repeatSelectionRelationally(mod: Module, ids: number[], copies: number): number[] {
  const count = Math.max(1, Math.min(32, Math.trunc(copies)));
  const selected = ids
    .filter((id) => id !== 0)
    .map((id) => mod.getNoteById(id))
    .filter((n): n is Note => Boolean(n && n.hasExpression('startTime') && n.hasExpression('duration')))
    .sort((a, b) => a.id - b.id);
  if (selected.length === 0) return [];
  let minT = selected[0].getExactVariable('startTime')!;
  let maxEnd = X.add(minT, selected[0].getExactVariable('duration')!);
  let tailNote = selected[0];
  for (const n of selected) {
    const s = n.getExactVariable('startTime')!;
    const e = X.add(s, n.getExactVariable('duration')!);
    if (X.compare(s, minT) < 0) minT = s;
    if (X.compare(e, maxEnd) > 0) { maxEnd = e; tailNote = n; }
  }
  if (X.isZero(X.sub(maxEnd, minT))) return [];
  const selSet = new Set(selected.map((n) => n.id));
  let maxId = 0;
  for (const key of Object.keys(mod.notes)) maxId = Math.max(maxId, Number(key));
  const reserved = mod.reserveNoteIds(selected.length * count, maxId + 1);
  const created: number[] = [];
  let cursor = 0;
  let prevAnchorId = tailNote.id;
  for (let rep = 1; rep <= count; rep++) {
    const map = new Map<number, number>();
    for (const n of selected) map.set(n.id, reserved[cursor++]);
    for (const n of selected) {
      const nid = map.get(n.id)!;
      const copy = new Note(nid);
      copy.module = mod;
      copy.properties.color = n.properties.color;
      copy.properties.instrument = n.properties.instrument;
      copy.properties.measure = n.properties.measure;
      for (const k of EXPRESSION_VARS) {
        if (!n.hasExpression(k)) continue;
        const src = n.getExpressionSource(k)!;
        if (k === 'startTime') {
          const relOffset = X.sub(n.getExactVariable('startTime')!, minT);
          const remapped = rewriteNoteReferences(src, (refId, prop, orig) =>
            selSet.has(refId) ? `[${map.get(refId)}].${prop}` : orig,
          );
          const dependsInternal = selSet.size > 1 && [...selSet].some((sid) => sid !== n.id && src.includes(`[${sid}].`));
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
  const baseF = X.toNumber(mod.baseNote.getExactVariable('frequency'), 263);
  const touched: number[] = [];
  for (const id of ids) {
    if (id === 0) continue;
    const n = mod.getNoteById(id);
    if (!n || isMeasureNote(n) || !n.hasExpression('frequency')) continue;
    const hz = X.toNumber(n.getExactVariable('frequency'), NaN);
    if (!Number.isFinite(hz) || hz <= 0) continue;
    const [num, den] = bestRationalApprox(hz / baseF, maxDen);
    n.setVariable('frequencyString', num === den ? 'base.f' : `(${num}/${den}) * base.f`);
    touched.push(id);
  }
  return touched;
}
