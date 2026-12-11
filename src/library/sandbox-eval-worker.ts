/**
 * Dedicated module Web Worker for timeout-bounded evaluation of untrusted
 * (community hub, shared link, local JSON upload, and audition) scores.
 * Terminating the worker on timeout guarantees no algebraic edge case can
 * ever block or freeze the main browser UI thread.
 */
import { Module } from '../module.ts';
import { isMeasureNote } from '../note.ts';
import { isInputScore, type InputScore } from '../model-types.ts';
import * as X from '../value/exact.ts';

export type SandboxEvalFailureKind = 'timeout' | 'worker_unavailable' | 'eval_error' | 'cancelled';

export type SandboxEvalRequest =
  | { mode: 'stats'; score: InputScore }
  | { mode: 'audition'; score: InputScore }
  | { mode: 'watchdog'; score: InputScore };

export type SandboxEvalResponse =
  | {
      ok: true;
      mode: 'stats';
      errors: string[];
      warnings: string[];
      events: Array<{ t: number; delta: number }>;
      soundingCount: number;
      maxEnd: number;
      minHz: number | null;
      maxHz: number | null;
    }
  | {
      ok: true;
      mode: 'audition';
      notes: Array<{ startSec: number; durSec: number; freqHz: number; amp: number; instrument?: string }>;
    }
  | {
      ok: true;
      mode: 'watchdog';
    }
  | { ok: false; error: string; failureKind?: SandboxEvalFailureKind };

const MAX_STATS_WARNINGS = 20;
const AUDITION_MIN_HZ = 27.5;
const AUDITION_MAX_HZ = 8000;
const AUDITION_MIN_DUR_SEC = 0.02;

self.onmessage = async (ev: MessageEvent<SandboxEvalRequest>) => {
  try {
    self.postMessage({ __rmtWorkerReady: true });
  } catch {}
  const payload = ev.data;
  if (!payload || (payload.mode !== 'stats' && payload.mode !== 'audition' && payload.mode !== 'watchdog') || !isInputScore(payload.score)) {
    const res: SandboxEvalResponse = { ok: false, error: 'Invalid score payload.', failureKind: 'eval_error' };
    self.postMessage(res);
    return;
  }
  const { mode, score } = payload;
  const evalErrors: string[] = [];
  const prevErr = console.error;
  const prevInfo = console.info;
  console.error = (...args: unknown[]) => evalErrors.push(args.map(String).join(' '));
  console.info = () => {};
  try {
    const mod = await Module.loadFromJSON(score);
    mod.evaluateModule();

    if (evalErrors.some((e) => /cycle/i.test(e))) {
      const res: SandboxEvalResponse = {
        ok: false,
        error: 'Dependency cycle detected — cyclic modules cannot be uploaded.',
        failureKind: 'eval_error',
      };
      self.postMessage(res);
      return;
    }

    if (mode === 'watchdog') {
      const res: SandboxEvalResponse = { ok: true, mode: 'watchdog' };
      self.postMessage(res);
      return;
    }

    if (mode === 'audition') {
      const rawBaseAmp = mod.baseNote?.hasExpression('amplitude')
        ? X.toNumber(mod.baseNote.getExactVariable('amplitude'), 1)
        : 1;
      const baseAmp = Number.isFinite(rawBaseAmp) ? Math.max(0, Math.min(1, rawBaseAmp)) : 1;
      const baseInst = mod.baseNote?.properties.instrument ?? undefined;
      const notes: Array<{ startSec: number; durSec: number; freqHz: number; amp: number; instrument?: string }> = [];
      for (const key of Object.keys(mod.notes)) {
        const nid = Number(key);
        if (nid === 0) continue;
        const note = mod.notes[nid];
        if (isMeasureNote(note) || !note.hasExpression('frequency') || !note.hasExpression('startTime') || !note.hasExpression('duration')) continue;
        const f = X.toNumber(note.getExactVariable('frequency'), NaN);
        const s = X.toNumber(note.getExactVariable('startTime'), NaN);
        const d = X.toNumber(note.getExactVariable('duration'), NaN);
        if (!Number.isFinite(f) || !Number.isFinite(s) || !Number.isFinite(d)) continue;
        if (f < AUDITION_MIN_HZ || f > AUDITION_MAX_HZ || d < AUDITION_MIN_DUR_SEC) continue;
        const rawAmp = note.hasExpression('amplitude')
          ? X.toNumber(note.getExactVariable('amplitude'), NaN)
          : baseAmp;
        if (!Number.isFinite(rawAmp)) continue;
        const amp = Math.max(0, Math.min(1, rawAmp));
        if (amp <= 0) continue;
        notes.push({
          startSec: s,
          durSec: d,
          freqHz: f,
          amp,
          instrument: note.properties.instrument ?? baseInst,
        });
      }
      const res: SandboxEvalResponse = { ok: true, mode: 'audition', notes };
      self.postMessage(res);
      return;
    }

    const events: Array<{ t: number; delta: number }> = [];
    const errors: string[] = [];
    const warnings: string[] = [];
    let suppressedWarnings = 0;
    let soundingCount = 0;
    let maxEnd = 0;
    let minHz: number | null = null;
    let maxHz: number | null = null;
    for (const key of Object.keys(mod.notes)) {
      const id = Number(key);
      if (id === 0) continue;
      const note = mod.notes[id];
      if (isMeasureNote(note)) continue;
      if (!note.hasExpression('frequency') || !note.hasExpression('startTime') || !note.hasExpression('duration')) continue;
      const f = X.toNumber(note.getExactVariable('frequency'), NaN);
      const s = X.toNumber(note.getExactVariable('startTime'), NaN);
      const d = X.toNumber(note.getExactVariable('duration'), NaN);
      if (!Number.isFinite(f) || !Number.isFinite(s) || !Number.isFinite(d)) {
        errors.push(`Note [${id}] evaluates to non-finite frequency, start, or duration.`);
        if (errors.length >= 10) break;
        continue;
      }
      if (f <= 0 || d <= 0) {
        if (warnings.length < MAX_STATS_WARNINGS) {
          warnings.push(`Note [${id}] has non-positive pitch or duration and will be silent.`);
        } else {
          suppressedWarnings++;
        }
        continue;
      }
      soundingCount++;
      if (minHz === null || f < minHz) minHz = f;
      if (maxHz === null || f > maxHz) maxHz = f;
      const end = s + d;
      if (Number.isFinite(end)) {
        maxEnd = Math.max(maxEnd, end);
        events.push({ t: s, delta: 1 }, { t: end, delta: -1 });
      } else {
        events.push({ t: s, delta: 1 });
      }
    }
    if (suppressedWarnings > 0) {
      warnings.push(`…and ${suppressedWarnings} more warnings.`);
    }
    const res: SandboxEvalResponse = { ok: true, mode: 'stats', errors, warnings, events, soundingCount, maxEnd, minHz, maxHz };
    self.postMessage(res);
  } catch (e) {
    const res: SandboxEvalResponse = {
      ok: false,
      error: `Evaluation failed: ${e instanceof Error ? e.message : String(e)}`,
      failureKind: 'eval_error',
    };
    self.postMessage(res);
  } finally {
    console.error = prevErr;
    console.info = prevInfo;
  }
};
