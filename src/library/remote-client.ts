/**
 * Typed client for the RMT Compose Community Library Hub (Cloudflare Workers + D1 + R2)
 * plus strict client-side zero-trust pre-flight safety verification used for BOTH
 * local user JSON uploads ("My Library") and remote hub publishing/fetching.
 *
 * Graceful offline/unconfigured behavior: boot never touches the network. Set
 * `VITE_HUB_API_URL` (or `localStorage['rmt:v3:hubApiUrl']`) to point at your
 * deployed Worker (e.g. `https://hub.rmt.world/api/v1` or `http://127.0.0.1:8787/api/v1`).
 */
import { Module } from '../module.ts';
import { EXPRESSION_VARS, isMeasureNote } from '../note.ts';
import { MAX_MODULE_BYTES, MAX_MODULE_NOTES } from '../limits.ts';
import { migrateTimeModel } from '../migrate/relational-time.ts';
import { migrateSyntax } from '../migrate/legacy-syntax.ts';
import { isInputScore, isRecord, type InputScore, type ModuleAnchors, type ScoreMixState, type ScoreNote } from '../model-types.ts';
import { validateExpressionSyntax } from '../utils/safe-expression-validator.ts';
import { isForbiddenObjectKey, sanitizeMixState, SAFE_INSTRUMENT_RE } from '../audio/mix-sanitize.ts';
import { compiler } from '../expression-compiler.ts';
import { decompileToDSL } from '../dsl/index.ts';
import { DSLLexer } from '../dsl/lexer.ts';
import { parse as parseDsl } from '../dsl/parser.ts';
import { NodeType, type AstNode as DslAstNode } from '../dsl/ast.ts';
import * as X from '../value/exact.ts';
import type { SandboxEvalRequest, SandboxEvalResponse } from './sandbox-eval-worker.ts';
import {
  PUBLIC_HUB_LICENSE,
  PUBLIC_MAX_SCORE_BYTES,
  PUBLIC_MAX_NOTES,
  PUBLIC_MAX_EXPR_LEN,
  PUBLIC_MAX_EXPR_FUEL,
  PUBLIC_MAX_TOTAL_FUEL,
  PUBLIC_MAX_BIG_GCD_BITS,
  PUBLIC_MAX_START_SEC,
  PUBLIC_MAX_DURATION_SEC,
  PUBLIC_MIN_NOTE_DUR_SEC,
  PUBLIC_MAX_AMPLITUDE,
  PUBLIC_MAX_ATTACK_SHARE,
  PUBLIC_MAX_RELEASE_SHARE,
  PUBLIC_MIN_REPEAT_RATIO,
  PUBLIC_MAX_REPEAT_RATIO,
  PUBLIC_BASE_MIN_FREQ_HZ,
  PUBLIC_BASE_MAX_FREQ_HZ,
  PUBLIC_BASE_MIN_DUR_SEC,
  PUBLIC_BASE_MAX_DUR_SEC,
  PUBLIC_BASE_MAX_START_SEC,
  isAllowedPublicInstrument,
  isAllowedPublicArticulation,
  isHubMode,
  createVoiceSlotMapper,
  sanitizePublicMix,
  analyzePublicScoreEvents,
  derivePublicModuleTitle,
  sha256Hex,
  computeStructureSha256,
  canonicalizePublicExpression,
  type HubMode,
  type PublicModuleKind,
  type PublicHubTag,
  type HubReportReason,
  type PublicEvaluatedNote,
  type PublicExprBudget,
} from './hub-policy.ts';

export * from './hub-policy.ts';

export const HUB_EVAL_TIMEOUT_MS = 1_500;

/** Compute a generous timeout for local workspace watchdog checks that still cuts off runaway stalls. */
export function localWatchdogTimeoutMs(score: InputScore): number {
  const count = Array.isArray(score.notes) ? score.notes.length : 0;
  return Math.min(8_000, Math.max(3_500, Math.ceil(count * 0.06) + 2_500));
}

/** Evaluate a score inside a dedicated Web Worker killed on timeout so the UI thread can never stall. */
export function evaluateScoreInWorker(
  req: SandboxEvalRequest,
  timeoutMs = HUB_EVAL_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<SandboxEvalResponse> | null {
  if (typeof Worker === 'undefined') return null;
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, error: 'Evaluation cancelled.', failureKind: 'cancelled' });
  }
  return new Promise((resolve) => {
    let settled = false;
    let workerReady = false;
    let evalTimer: ReturnType<typeof setTimeout> | null = null;
    let worker: Worker;
    try {
      worker = new Worker(new URL('./sandbox-eval-worker.ts', import.meta.url), { type: 'module' });
    } catch {
      resolve({ ok: false, error: 'Could not start isolated score verifier worker.', failureKind: 'worker_unavailable' });
      return;
    }
    const onAbort = () => finish({ ok: false, error: 'Evaluation cancelled.', failureKind: 'cancelled' });
    const finish = (res: SandboxEvalResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      if (evalTimer !== null) clearTimeout(evalTimer);
      signal?.removeEventListener('abort', onAbort);
      try { worker.terminate(); } catch {}
      resolve(res);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // Separate network/module startup latency from CPU evaluation timeout so a slow script
    // fetch (e.g. 3.4s on throttled mobile) can never race `__rmtWorkerReady` and mislabel
    // a fast legitimate session as a stalled evaluation!
    const startupTimeoutMs = Math.max(5_000, timeoutMs);
    const startupTimer = setTimeout(() => {
      finish({
        ok: false,
        error: 'Isolated score verifier worker did not finish loading in time.',
        failureKind: 'worker_unavailable',
      });
    }, startupTimeoutMs);
    worker.onmessage = (ev: MessageEvent<SandboxEvalResponse | { __rmtWorkerReady?: boolean }>) => {
      const data = ev.data;
      if (data && typeof data === 'object' && '__rmtWorkerReady' in data && data.__rmtWorkerReady === true) {
        if (!workerReady) {
          workerReady = true;
          clearTimeout(startupTimer);
          evalTimer = setTimeout(() => {
            finish({
              ok: false,
              error: `Score evaluation timed out (exceeded ${(timeoutMs / 1000).toFixed(1)} s safety limit).`,
              failureKind: 'timeout',
            });
          }, timeoutMs);
        }
        return;
      }
      finish(data as SandboxEvalResponse);
    };
    worker.onmessageerror = () => finish({
      ok: false,
      error: 'Score verifier worker returned an unreadable message.',
      failureKind: workerReady ? 'eval_error' : 'worker_unavailable',
    });
    worker.onerror = (ev) => finish({
      ok: false,
      error: ev.message || 'Score verifier worker crashed.',
      failureKind: workerReady ? 'eval_error' : 'worker_unavailable',
    });
    try {
      worker.postMessage(req);
    } catch (e) {
      finish({
        ok: false,
        error: e instanceof Error ? e.message : 'Failed to send score to verifier worker.',
        failureKind: 'worker_unavailable',
      });
    }
  });
}

export const HUB_MAX_EXACT_BITS = 2048;
export const HUB_MAX_EXACT_POW_ABS = 1024;
const HUB_MAX_RAT_DEN = 4096n;
const HUB_MAX_EXACT_TERMS = 16;
const HUB_MAX_RAD_DEPTH = 6;
const HUB_MAX_RAD_OPS = 64;
const HUB_MAX_SMOOTH_EXP = 256;
const HUB_MAX_SMOOTH_EXP_DEN_BITS = 64;
const HUB_MAX_AST_DEPTH = 48;
const HUB_MAX_EXPR_NODES = 1_200;
const HUB_MAX_TOTAL_NODES = 1_500_000;
const HUB_MAX_STATS_WARNINGS = 20;

function isPureRationalArithDslAst(n: DslAstNode): boolean {
  if (n.type === NodeType.NumberLiteral || n.type === NodeType.FractionLiteral) return true;
  if (n.type === NodeType.UnaryOp && n.operator === '-') return isPureRationalArithDslAst(n.operand);
  if (
    n.type === NodeType.BinaryOp
    && (n.operator === '+' || n.operator === '-' || n.operator === '*' || n.operator === '/')
  ) {
    return isPureRationalArithDslAst(n.left) && isPureRationalArithDslAst(n.right);
  }
  return false;
}
const SAFE_RULE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

function bigAbs(n: bigint): bigint { return n < 0n ? -n : n; }
function smallBudgetGcd(a: number, b: number): number {
  let x = a, y = b;
  while (y !== 0) { const t = x % y; x = y; y = t; }
  return x || 1;
}
function bigGcd(a: bigint, b: bigint): bigint {
  let x = bigAbs(a), y = bigAbs(b);
  if (x < y) { const tmp = x; x = y; y = tmp; }
  while (y > 0x1fffffffffffffn) { const t = x % y; x = y; y = t; }
  if (y === 0n) return x === 0n ? 1n : x;
  return BigInt(smallBudgetGcd(Number(y), Number(x % y)));
}
function bigBitLen(n: bigint): number {
  const a = bigAbs(n);
  if (a === 0n) return 0;
  if (a <= 0xffffffffn) return 32 - Math.clz32(Number(a));
  if (a <= 0xffffffffffffffffn) return 64 - Math.clz32(Number(a >> 32n));
  return a.toString(2).length;
}
const BUDGET_POW3_20 = 3_486_784_401n;
interface BudgetRat { n: bigint; d: bigint }
interface BudgetSmooth { cBits: number; p2: number; p3: number; expDen: bigint }
interface BudgetVal {
  val: number;
  costBits: number;
  rat: BudgetRat | null;
  smooth: BudgetSmooth | null | undefined;
  terms: number;
  radDepth: number;
  approx: boolean;
}
interface BudgetEvalState { exprNodes: number; totalNodes: number; radOps: number; cancelOps: number; bigGcdBits: number }
function chargeBudgetBigGcd(state: BudgetEvalState, aBits: number, bBits: number): void {
  const minSide = Math.min(aBits, bBits);
  if (minSide > 53) {
    state.bigGcdBits += minSide;
    if (state.bigGcdBits > PUBLIC_MAX_BIG_GCD_BITS) {
      throw new Error('Expression exceeds exact BigInt cancellation budget.');
    }
  }
}
function checkBudgetCost(bits: number): void {
  if (!Number.isFinite(bits) || bits > HUB_MAX_EXACT_BITS) {
    throw new Error(`Expression exceeds exact precision budget (${HUB_MAX_EXACT_BITS} bits).`);
  }
}
function ratToBudgetSmooth(rat: BudgetRat): BudgetSmooth | null {
  if (rat.n === 0n) return { cBits: 0, p2: 0, p3: 0, expDen: 1n };
  let an = bigAbs(rat.n), ad = rat.d;
  let p2 = 0, p3 = 0;
  while ((an & 0xffffffffn) === 0n) { an >>= 32n; p2 += 32; if (p2 > HUB_MAX_SMOOTH_EXP) return null; }
  while ((an & 1n) === 0n) { an >>= 1n; p2++; if (p2 > HUB_MAX_SMOOTH_EXP) return null; }
  while ((ad & 0xffffffffn) === 0n) { ad >>= 32n; p2 -= 32; if (p2 < -HUB_MAX_SMOOTH_EXP) return null; }
  while ((ad & 1n) === 0n) { ad >>= 1n; p2--; if (p2 < -HUB_MAX_SMOOTH_EXP) return null; }
  while (an % BUDGET_POW3_20 === 0n) { an /= BUDGET_POW3_20; p3 += 20; if (p3 > HUB_MAX_SMOOTH_EXP) return null; }
  while (an % 3n === 0n) { an /= 3n; p3++; if (p3 > HUB_MAX_SMOOTH_EXP) return null; }
  while (ad % BUDGET_POW3_20 === 0n) { ad /= BUDGET_POW3_20; p3 -= 20; if (p3 < -HUB_MAX_SMOOTH_EXP) return null; }
  while (ad % 3n === 0n) { ad /= 3n; p3--; if (p3 < -HUB_MAX_SMOOTH_EXP) return null; }
  const cBits = (an > 1n ? bigBitLen(an) : 0) + (ad > 1n ? bigBitLen(ad) : 0);
  if (cBits <= HUB_MAX_SMOOTH_EXP && Math.abs(p2) <= HUB_MAX_SMOOTH_EXP && Math.abs(p3) <= HUB_MAX_SMOOTH_EXP) {
    return { cBits, p2, p3, expDen: 1n };
  }
  return null;
}
function getBudgetSmooth(v: BudgetVal): BudgetSmooth | null {
  if (v.smooth !== undefined) return v.smooth;
  v.smooth = v.rat ? ratToBudgetSmooth(v.rat) : null;
  return v.smooth;
}
function budgetRatToDouble(rat: BudgetRat, fallback: number): number {
  const nBits = bigBitLen(rat.n);
  const dBits = bigBitLen(rat.d);
  if (nBits <= 980 && dBits <= 980) {
    const exact = Number(rat.n) / Number(rat.d);
    if (Number.isFinite(exact)) return exact;
  }
  const shift = Math.max(0, Math.max(nBits, dBits) - 53);
  if (shift > 0) {
    const sn = Number(rat.n >> BigInt(shift));
    const sd = Number(rat.d >> BigInt(shift));
    if (sd !== 0 && Number.isFinite(sn / sd)) return sn / sd;
  }
  return fallback;
}
function budgetFromRat(val: number, rat: BudgetRat): BudgetVal {
  const costBits = Math.max(1, bigBitLen(rat.n) + bigBitLen(rat.d));
  checkBudgetCost(costBits);
  return { val: budgetRatToDouble(rat, val), costBits, rat, smooth: undefined, terms: 1, radDepth: 0, approx: false };
}
function combineBudgetExpDen(a: bigint, b: bigint): bigint | null {
  if (a === b) return a;
  const l = (a / bigGcd(a, b)) * b;
  return bigBitLen(l) <= HUB_MAX_SMOOTH_EXP_DEN_BITS ? l : null;
}
function makeBudgetApprox(val: number): BudgetVal {
  return { val, costBits: 1, rat: null, smooth: null, terms: 1, radDepth: 0, approx: true };
}
function makeBudgetRat(n: bigint, d: bigint): BudgetRat {
  if (d === 0n) throw new Error('Division by zero in expression.');
  const sign = d < 0n ? -1n : 1n;
  const sn = n * sign, sd = d * sign;
  const g = bigGcd(sn, sd);
  const rn = sn / g, rd = sd / g;
  if (bigBitLen(rn) + bigBitLen(rd) > HUB_MAX_EXACT_BITS) {
    throw new Error(`Expression exceeds exact precision budget (${HUB_MAX_EXACT_BITS} bits).`);
  }
  return { n: rn, d: rd };
}
function collectAstRefs(node: DslAstNode, out: number[]): void {
  if (node.type === NodeType.NoteReference) {
    const nid = node.noteId === 'base' ? 0 : node.noteId;
    const vi = EXPRESSION_VARS.indexOf(node.property);
    if (vi >= 0) {
      const packed = nid * 8 + vi;
      if (!out.includes(packed)) out.push(packed);
    }
    return;
  }
  if (node.type === NodeType.UnaryOp) { collectAstRefs(node.operand, out); return; }
  if (node.type === NodeType.BinaryOp) { collectAstRefs(node.left, out); collectAstRefs(node.right, out); }
}
function evalBudgetAst(node: DslAstNode, lookup: (packed: number) => BudgetVal, state: BudgetEvalState, depth = 0): BudgetVal {
  if (depth > HUB_MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
  if (++state.exprNodes > HUB_MAX_EXPR_NODES || ++state.totalNodes > HUB_MAX_TOTAL_NODES) {
    throw new Error('Expression exceeds complexity budget.');
  }
  switch (node.type) {
    case NodeType.NumberLiteral:
      return budgetFromRat(node.value, makeBudgetRat(node.numerator, node.denominator));
    case NodeType.FractionLiteral: {
      const rat = makeBudgetRat(node.numerator, node.denominator);
      return budgetFromRat(Number(rat.n) / Number(rat.d), rat);
    }
    case NodeType.Approximate: {
      const inner = evalBudgetAst(node.literal, lookup, state, depth + 1);
      return makeBudgetApprox(inner.val);
    }
    case NodeType.NoteReference: {
      const nid = node.noteId === 'base' ? 0 : node.noteId;
      const vi = EXPRESSION_VARS.indexOf(node.property);
      return lookup(nid * 8 + Math.max(0, vi));
    }
    case NodeType.UnaryOp: {
      const c = evalBudgetAst(node.operand, lookup, state, depth + 1);
      return { ...c, val: -c.val, rat: c.rat ? { n: -c.rat.n, d: c.rat.d } : null };
    }
    case NodeType.BinaryOp: {
      // Do not penalize left-associative flat chains (e.g. a + b + c + ...); still bounded by exprNodes.
      const leftDepth = node.operator === '^' ? depth + 1 : depth;
      const l = evalBudgetAst(node.left, lookup, state, leftDepth);
      const r = evalBudgetAst(node.right, lookup, state, depth + 1);
      const approx = l.approx || r.approx;
      if (node.operator === '+' || node.operator === '-') {
        const outVal = node.operator === '+' ? l.val + r.val : l.val - r.val;
        if (approx) return makeBudgetApprox(outVal);
        if (l.rat && r.rat) {
          chargeBudgetBigGcd(state, l.costBits, r.costBits);
          const num = node.operator === '+'
            ? l.rat.n * r.rat.d + r.rat.n * l.rat.d
            : l.rat.n * r.rat.d - r.rat.n * l.rat.d;
          return budgetFromRat(outVal, makeBudgetRat(num, l.rat.d * r.rat.d));
        }
        const mag = Math.abs(l.val) + Math.abs(r.val);
        if (mag > 0 && Math.abs(outVal) < 1e-6 * mag) {
          state.cancelOps += l.terms + r.terms;
          if (state.cancelOps > 24) {
            throw new Error('Expression contains excessive near-cancelling radical sums.');
          }
        }
        const terms = l.terms + r.terms;
        if (terms > HUB_MAX_EXACT_TERMS) throw new Error(`Symbolic sum exceeds safe term limit (${HUB_MAX_EXACT_TERMS}).`);
        const costBits = l.costBits + r.costBits + 1;
        checkBudgetCost(costBits);
        return { val: outVal, costBits, rat: null, smooth: null, terms, radDepth: Math.max(l.radDepth, r.radDepth), approx: false };
      }
      if (node.operator === '*' || node.operator === '/') {
        if (node.operator === '/' && r.val === 0) return makeBudgetApprox(NaN);
        const outVal = node.operator === '*' ? l.val * r.val : l.val / r.val;
        if (approx) return makeBudgetApprox(outVal);
        if (l.rat && r.rat) {
          chargeBudgetBigGcd(state, l.costBits, r.costBits);
          let rat: BudgetRat;
          if (node.operator === '*') {
            if (l.rat.n === 0n || r.rat.n === 0n) rat = { n: 0n, d: 1n };
            else {
              const g1 = bigGcd(l.rat.n, r.rat.d);
              const g2 = bigGcd(r.rat.n, l.rat.d);
              const rn = (l.rat.n / g1) * (r.rat.n / g2);
              const rd = (l.rat.d / g2) * (r.rat.d / g1);
              if (bigBitLen(rn) + bigBitLen(rd) > HUB_MAX_EXACT_BITS) {
                throw new Error(`Expression exceeds exact precision budget (${HUB_MAX_EXACT_BITS} bits).`);
              }
              rat = { n: rn, d: rd };
            }
          } else {
            if (r.rat.n === 0n) throw new Error('Division by zero in expression.');
            if (l.rat.n === 0n) rat = { n: 0n, d: 1n };
            else {
              const sign = r.rat.n < 0n ? -1n : 1n;
              const bn = r.rat.n * sign, bd = r.rat.d * sign;
              const g1 = bigGcd(l.rat.n, bn);
              const g2 = bigGcd(bd, l.rat.d);
              const rn = (l.rat.n / g1) * (bd / g2);
              const rd = (l.rat.d / g2) * (bn / g1);
              if (bigBitLen(rn) + bigBitLen(rd) > HUB_MAX_EXACT_BITS) {
                throw new Error(`Expression exceeds exact precision budget (${HUB_MAX_EXACT_BITS} bits).`);
              }
              rat = { n: rn, d: rd };
            }
          }
          return budgetFromRat(outVal, rat);
        }
        const lSmooth = getBudgetSmooth(l);
        const rSmooth = getBudgetSmooth(r);
        if (lSmooth && rSmooth) {
          const expDen = combineBudgetExpDen(lSmooth.expDen, rSmooth.expDen);
          if (expDen === null) throw new Error('Mixed fractional exponent denominators exceed precision budget.');
          const cBits = lSmooth.cBits + rSmooth.cBits;
          const p2 = node.operator === '*' ? lSmooth.p2 + rSmooth.p2 : lSmooth.p2 - rSmooth.p2;
          const p3 = node.operator === '*' ? lSmooth.p3 + rSmooth.p3 : lSmooth.p3 - rSmooth.p3;
          if (cBits <= HUB_MAX_SMOOTH_EXP && Math.abs(p2) <= HUB_MAX_SMOOTH_EXP && Math.abs(p3) <= HUB_MAX_SMOOTH_EXP) {
            const costBits = Math.max(1, cBits + Math.ceil(Math.abs(p2)) + Math.ceil(Math.abs(p3) * 1.6));
            return { val: outVal, costBits, rat: null, smooth: { cBits, p2, p3, expDen }, terms: 1, radDepth: Math.max(l.radDepth, r.radDepth), approx: false };
          }
        }
        if (node.operator === '/' && r.terms > 1) {
          throw new Error('Division by a multi-term radical sum is not allowed in shared modules.');
        }
        const terms = node.operator === '*' ? l.terms * r.terms : l.terms;
        if (node.operator === '*' && terms > HUB_MAX_EXACT_TERMS) {
          throw new Error(`Symbolic product exceeds safe term limit (${HUB_MAX_EXACT_TERMS}).`);
        }
        const sumPenalty = l.terms > 1 && r.terms > 1 ? 2 : 1;
        const costBits = (l.costBits + r.costBits) * sumPenalty;
        checkBudgetCost(costBits);
        return { val: outVal, costBits, rat: null, smooth: null, terms: Math.min(terms, HUB_MAX_EXACT_TERMS), radDepth: Math.max(l.radDepth, r.radDepth), approx: false };
      }
      // Require pure constant rational exponents and exact BigInt scaling (mirrors worker/src/validator.ts).
      if (!isPureRationalArithDslAst(node.right) || r.approx || r.rat === null) {
        throw new Error('Exponent must be a constant rational number (e.g. 2, -1, 1/12).');
      }
      const absN = bigAbs(r.rat.n);
      const den = r.rat.d;
      if (den <= 0n || den > HUB_MAX_RAT_DEN) {
        throw new Error(`Rational exponent denominator exceeds safe limit (${HUB_MAX_RAT_DEN}).`);
      }
      if (absN > BigInt(HUB_MAX_EXACT_POW_ABS) * den) {
        throw new Error(`Exponent magnitude exceeds safe limit (${HUB_MAX_EXACT_POW_ABS}).`);
      }
      const expNum = Number(r.rat.n) / Number(den);
      if (!Number.isFinite(l.val) || !Number.isFinite(expNum)) {
        throw new Error('Non-finite exponentiation operand.');
      }
      let outVal: number;
      if (l.val < 0 && den % 2n === 1n) {
        outVal = (absN % 2n === 1n ? -1 : 1) * Math.pow(-l.val, expNum);
      } else {
        outVal = Math.pow(l.val, expNum);
      }
      if (approx) return makeBudgetApprox(outVal);
      if (absN === 0n) return budgetFromRat(1, { n: 1n, d: 1n });
      if (l.rat && den === 1n) {
        const maxSide = BigInt(Math.max(1, bigBitLen(l.rat.n), bigBitLen(l.rat.d)));
        if ((bigAbs(l.rat.n) > 1n || l.rat.d > 1n) && absN * maxSide > BigInt(HUB_MAX_EXACT_BITS)) {
          throw new Error(`Exponentiation exceeds exact precision budget (${HUB_MAX_EXACT_BITS} bits).`);
        }
        const bn = r.rat.n > 0n ? l.rat.n : l.rat.d;
        const bd = r.rat.n > 0n ? l.rat.d : l.rat.n;
        return budgetFromRat(outVal, makeBudgetRat(bn ** absN, bd ** absN));
      }
      const nextRadDepth = den > 1n ? l.radDepth + 1 : l.radDepth;
      if (nextRadDepth > HUB_MAX_RAD_DEPTH) {
        throw new Error(`Nested radical depth exceeds safe limit (${HUB_MAX_RAD_DEPTH}).`);
      }
      const ceilExpBig = (absN + den - 1n) / den;
      const ceilExp = Number(ceilExpBig);
      const lSmooth = getBudgetSmooth(l);
      const isUnitSmooth = lSmooth !== null && lSmooth.cBits === 0;
      if (den > 1n) {
        if (!isUnitSmooth || den > 1200n || absN > 1_200n) {
          if (++state.radOps > HUB_MAX_RAD_OPS) {
            throw new Error(`Too many radical root operations in score (max ${HUB_MAX_RAD_OPS}).`);
          }
        }
        if (!isUnitSmooth && BigInt(Math.max(1, l.costBits)) * absN > BigInt(HUB_MAX_EXACT_BITS)) {
          throw new Error(`Fractional power exceeds exact precision budget (${HUB_MAX_EXACT_BITS} bits).`);
        }
        if (isUnitSmooth && absN > 16_384n) {
          throw new Error('Fractional power numerator exceeds exact precision budget.');
        }
      }
      if (lSmooth) {
        const g = bigGcd(absN, lSmooth.expDen);
        const expDen = (lSmooth.expDen / g) * den;
        if (bigBitLen(expDen) > HUB_MAX_SMOOTH_EXP_DEN_BITS) {
          throw new Error('Fractional exponent denominator exceeds precision budget.');
        }
        const nextCBitsBig = BigInt(lSmooth.cBits) * (den > 1n ? absN : ceilExpBig);
        if (nextCBitsBig > BigInt(HUB_MAX_EXACT_BITS)) {
          throw new Error(`Exponentiation exceeds exact precision budget (${HUB_MAX_EXACT_BITS} bits).`);
        }
        const nextCBits = Number(nextCBitsBig);
        const nextP2 = lSmooth.p2 * expNum;
        const nextP3 = lSmooth.p3 * expNum;
        const nextCost = Math.max(1, nextCBits + Math.ceil(Math.abs(nextP2)) + Math.ceil(Math.abs(nextP3) * 1.6));
        checkBudgetCost(nextCost);
        const nextSmooth = (nextCBits <= HUB_MAX_SMOOTH_EXP && Math.abs(nextP2) <= HUB_MAX_SMOOTH_EXP && Math.abs(nextP3) <= HUB_MAX_SMOOTH_EXP)
          ? { cBits: nextCBits, p2: nextP2, p3: nextP3, expDen }
          : null;
        return { val: outVal, costBits: nextCost, rat: null, smooth: nextSmooth, terms: 1, radDepth: nextRadDepth, approx: false };
      }
      if (l.terms > 1 && ceilExp > 1 && Math.pow(l.terms, Math.min(ceilExp, 10)) > HUB_MAX_EXACT_TERMS) {
        throw new Error(`Symbolic power of sum exceeds safe term limit (${HUB_MAX_EXACT_TERMS}).`);
      }
      const sumMult = l.terms > 1 && ceilExp > 1 ? 2 : 1;
      const multFactor = den > 1n ? Number(absN) : ceilExp;
      const nextCost = l.costBits * multFactor * sumMult;
      checkBudgetCost(nextCost);
      const nextTerms = l.terms > 1 && ceilExp > 1 ? Math.min(HUB_MAX_EXACT_TERMS, Math.pow(l.terms, ceilExp)) : l.terms;
      return { val: outVal, costBits: nextCost, rat: null, smooth: null, terms: nextTerms, radDepth: nextRadDepth, approx: false };
    }
  }
}

function evaluateScoreExactBudget(
  score: InputScore,
): { ok: true; values: Map<number, BudgetVal>; repeatVal?: number } | { ok: false; error: string } {
  const nodes = new Map<number, { refs: number[]; ast: DslAstNode }>();
  let repeatAst: DslAstNode | null = null;
  try {
    const addExpr = (noteId: number, vi: number, raw: unknown) => {
      if (raw === undefined || raw === null || raw === '') return;
      const str = String(raw).trim();
      if (!str) return;
      if (str.length > HUB_MAX_EXPR_LEN) throw new Error(`Expression exceeds ${HUB_MAX_EXPR_LEN} characters.`);
      const ast = parseDsl(new DSLLexer(str).tokenize());
      const refs: number[] = [];
      collectAstRefs(ast, refs);
      nodes.set(noteId * 8 + vi, { refs, ast });
    };
    EXPRESSION_VARS.forEach((k, vi) => addExpr(0, vi, score.baseNote[k]));
    if (typeof score.baseNote.repeat === 'string' && score.baseNote.repeat.trim()) {
      const repeatStr = score.baseNote.repeat.trim();
      if (repeatStr.length > HUB_MAX_EXPR_LEN) {
        throw new Error(`Expression exceeds ${HUB_MAX_EXPR_LEN} characters.`);
      }
      repeatAst = parseDsl(new DSLLexer(repeatStr).tokenize());
    }
    for (const raw of score.notes) {
      if (!isRecord(raw)) continue;
      const id = Number(raw.id);
      if (!Number.isInteger(id) || id < 1 || id > 0xFFFFFF) continue;
      EXPRESSION_VARS.forEach((k, vi) => addExpr(id, vi, raw[k]));
    }

    const resolveDep = (dep: number): number => {
      if (nodes.has(dep)) return dep;
      const vIdx = dep % 8;
      if (vIdx >= 3 && dep >= 8 && nodes.has(vIdx)) return vIdx;
      return dep;
    };

    const indeg = new Map<number, number>();
    const revAdj = new Map<number, number[]>();
    for (const [key, info] of nodes) {
      let deg = 0;
      const seenDeps = new Set<number>();
      for (const rawDep of info.refs) {
        const dep = resolveDep(rawDep);
        if (dep === key) return { ok: false, error: 'Self-referential dependency cycle detected.' };
        if (!nodes.has(dep) || seenDeps.has(dep)) continue;
        seenDeps.add(dep);
        deg++;
        const list = revAdj.get(dep);
        if (list) list.push(key);
        else revAdj.set(dep, [key]);
      }
      indeg.set(key, deg);
    }
    const queue: number[] = [];
    for (const [k, d] of indeg) if (d === 0) queue.push(k);
    const order: number[] = [];
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head];
      order.push(cur);
      const nexts = revAdj.get(cur);
      if (!nexts) continue;
      for (const nx of nexts) {
        const nd = (indeg.get(nx) ?? 1) - 1;
        indeg.set(nx, nd);
        if (nd === 0) queue.push(nx);
      }
    }
    if (order.length !== nodes.size) return { ok: false, error: 'Dependency cycle detected — cyclic modules cannot be evaluated.' };
    const values = new Map<number, BudgetVal>();
    const def = (packed: number): BudgetVal => {
      const v = packed % 8;
      if (v === 2) return budgetFromRat(440, { n: 440n, d: 1n });
      if (v === 1 || v === 3) return budgetFromRat(1, { n: 1n, d: 1n });
      return budgetFromRat(0, { n: 0n, d: 1n });
    };
    const lookup = (rawDep: number): BudgetVal => {
      const dep = resolveDep(rawDep);
      return values.get(dep) ?? def(dep);
    };
    const evalState: BudgetEvalState = { exprNodes: 0, totalNodes: 0, radOps: 0, cancelOps: 0, bigGcdBits: 0 };
    for (const key of order) {
      evalState.exprNodes = 0;
      const res = evalBudgetAst(nodes.get(key)!.ast, lookup, evalState);
      if (!Number.isFinite(res.val)) return { ok: false, error: 'Expression evaluates to a non-finite number.' };
      values.set(key, res);
    }
    let repeatVal: number | undefined;
    if (repeatAst) {
      evalState.exprNodes = 0;
      const rr = evalBudgetAst(repeatAst, lookup, evalState);
      if (!Number.isFinite(rr.val) || rr.val <= 0) return { ok: false, error: 'baseNote.repeat must be finite and positive.' };
      repeatVal = rr.val;
    }
    return { ok: true, values, repeatVal };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Expression exceeds safety budget.' };
  }
}

/** Reject dependency cycles and exponential BigInt growth BEFORE touching exact `Module` evaluation (H2). */
export function checkScoreExactBudget(score: InputScore): { ok: true } | { ok: false; error: string } {
  const res = evaluateScoreExactBudget(score);
  return res.ok ? { ok: true } : res;
}

export const HUB_MAX_BYTES = 2 * 1024 * 1024;    // 2 MiB raw UTF-8
export const HUB_MAX_NOTES = 25_000;
export const HUB_MAX_DEPTH = 16;
export const HUB_MAX_EXPR_LEN = 2_000;
export const ALLOWED_HUB_LICENSES = [PUBLIC_HUB_LICENSE] as const;
export type HubLicense = (typeof ALLOWED_HUB_LICENSES)[number] | 'CC-BY-4.0' | 'CC-BY-SA-4.0';
export type HubModuleKind = PublicModuleKind;
export type HubModuleStatus = 'published' | 'quarantined' | 'pending_review' | 'unlisted' | 'removed';

export interface HubUser {
  id: string;
  handle: string;
  pseudonym?: string;
  displayName: string;
  role: 'user' | 'trusted' | 'moderator' | 'admin';
  csrfToken: string;
  createdAt?: string;
  quota?: {
    dailyLimit?: number;
    dailyRemaining?: number;
    activeCount?: number;
    maxActive?: number;
  };
}

export interface HubModuleStats {
  noteCount: number;
  soundingCount: number;
  maxPolyphony: number;
  durationSec: number;
  minHz: number | null;
  maxHz: number | null;
  heavyWarning: boolean;
  tuningLabel?: string;
  ratioSignature?: string | null;
  pitchClassesCents?: number[];
  peakOnsetsPerSec?: number;
}

export interface HubHealth {
  ok: boolean;
  service: string;
  hubMode?: HubMode;
  hubEnabled?: boolean;
  readOnly?: boolean;
  publishingEnabled?: boolean;
  turnstileMisconfigured?: boolean;
  storage?: 'r2' | 'd1';
  maxBlobBytes?: number;
  providers?: { github: boolean; google: boolean };
  turnstileSiteKey?: string | null;
}

export type ModDecision = 'approve' | 'unlist' | 'remove' | 'ban_hash';

export interface ModQueuePendingItem {
  id: string;
  slug: string;
  kind: HubModuleKind;
  title: string;
  description: string;
  license: HubLicense;
  latest_version: number;
  note_count: number;
  created_at: string;
  author_handle: string;
}

export interface ModQueueReportItem {
  id: string;
  module_id: string;
  reason: string;
  details: string;
  created_at: string;
  reporter_handle: string;
  module_slug: string;
  module_title: string;
  module_status: string;
  module_version: number;
}

export interface HubModuleSummary {
  id: string;
  slug: string;
  kind: PublicModuleKind;
  title: string;
  description: string;
  privateTitle?: string;
  privateNotes?: string;
  authorHandle: string;
  license: HubLicense;
  status: HubModuleStatus;
  latestVersion: number;
  sha256: string;
  structureSha256?: string;
  noteCount: number;
  tuning: string | null;
  tags: string[];
  starsCount: number;
  pinsCount: number;
  viewerStarred?: boolean;
  stats: HubModuleStats;
  createdAt: string;
  updatedAt: string;
}

export interface SafetyPreflightOptions {
  mode?: 'local' | 'public';
  kind?: PublicModuleKind;
  maxBytes?: number;
  maxNotes?: number;
  maxExprLen?: number;
  canonicalizeExpressions?: boolean;
}

export interface SafetyCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  canonicalScore?: InputScore;
  canonicalJson?: string;
  byteLength: number;
  derivedTitle?: string;
  tuning?: string;
  sha256?: string;
  structureSha256?: string;
  stats?: HubModuleStats;
}

export class HubApiError extends Error {
  status: number;
  code?: string;
  hubMode?: HubMode;
  retryAfterSec?: number;

  constructor(
    message: string,
    status: number,
    opts?: { code?: string; hubMode?: HubMode; retryAfterSec?: number; cause?: unknown },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'HubApiError';
    this.status = status;
    if (opts?.code !== undefined) this.code = opts.code;
    if (opts?.hubMode !== undefined) this.hubMode = opts.hubMode;
    if (opts?.retryAfterSec !== undefined) this.retryAfterSec = opts.retryAfterSec;
  }
}

const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Strip bidirectional override and ASCII control characters from plain text. */
export function sanitizePlainText(input: unknown, maxLen: number): string {
  if (typeof input !== 'string') return '';
  return input.normalize('NFC').replace(BIDI_CONTROL_RE, '').trim().slice(0, maxLen);
}

function sanitizeSingleLineText(input: unknown, maxLen: number): string {
  if (typeof input !== 'string') return '';
  return sanitizePlainText(input.replace(/[\r\n\u2028\u2029]+/g, ' '), maxLen);
}

/** Check parsed JSON tree depth and forbid prototype-pollution keys anywhere. */
export function inspectJsonSafety(rawText: string, maxBytes = HUB_MAX_BYTES, maxDepth = HUB_MAX_DEPTH): { ok: true; value: unknown; byteLength: number } | { ok: false; error: string; byteLength: number } {
  const byteLength = new TextEncoder().encode(rawText).byteLength;
  if (byteLength > maxBytes) {
    return { ok: false, error: `File exceeds limit (${(byteLength / 1024 / 1024).toFixed(2)} MiB > ${(maxBytes / 1024 / 1024).toFixed(1)} MiB).`, byteLength };
  }
  // Quick literal scan for polluted property keys in raw JSON text before JSON.parse.
  if (/"(?:__proto__|constructor|prototype)"\s*:/.test(rawText)) {
    return { ok: false, error: 'Rejected forbidden prototype-pollution property key.', byteLength };
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText.charCodeAt(i);
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === 92) { escaped = true; continue; }
      if (ch === 34) inString = false;
      continue;
    }
    if (ch === 34) { inString = true; continue; }
    if (ch === 123 || ch === 91) {
      depth++;
      if (depth > maxDepth) return { ok: false, error: `JSON nesting exceeds maximum depth (${maxDepth}).`, byteLength };
    } else if (ch === 125 || ch === 93) {
      depth--;
    }
  }
  try {
    const value: unknown = JSON.parse(rawText);
    const stack: unknown[] = [value];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur && typeof cur === 'object') {
        if (Array.isArray(cur)) {
          for (const item of cur) stack.push(item);
        } else {
          for (const key of Object.keys(cur)) {
            if (isForbiddenObjectKey(key)) {
              return { ok: false, error: `Rejected forbidden key "${key}".`, byteLength };
            }
            stack.push((cur as Record<string, unknown>)[key]);
          }
        }
      }
    }
    return { ok: true, value, byteLength };
  } catch (e) {
    return { ok: false, error: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}`, byteLength };
  }
}

function normalizeSafeRgba(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  const rgba = s.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i);
  if (rgba) {
    const r = Math.min(255, Number(rgba[1]));
    const g = Math.min(255, Number(rgba[2]));
    const b = Math.min(255, Number(rgba[3]));
    const a = rgba[4] != null ? Math.min(1, Math.max(0, Number(rgba[4]))) : 1;
    return `rgba(${r},${g},${b},${Math.round(a * 1000) / 1000})`;
  }
  const hsl = s.match(/^hsla?\(\s*(-?\d+(?:\.\d+)?)\s*(?:deg)?\s*(?:,|\s)\s*(\d+(?:\.\d+)?)%\s*(?:,|\s)\s*(\d+(?:\.\d+)?)%(?:\s*(?:,|\/)\s*(0|1|0?\.\d+|\d+(?:\.\d+)?)%?)?\s*\)$/i);
  if (hsl) {
    const h = ((Number(hsl[1]) % 360) + 360) % 360;
    const sat = Math.max(0, Math.min(100, Number(hsl[2]))) / 100;
    const lig = Math.max(0, Math.min(100, Number(hsl[3]))) / 100;
    let a = 1;
    if (hsl[4] != null) {
      a = Number(hsl[4]);
      if (s.includes('%', s.lastIndexOf(hsl[4]))) a /= 100;
      a = Math.min(1, Math.max(0, a));
    }
    if (Number.isFinite(h) && Number.isFinite(sat) && Number.isFinite(lig) && Number.isFinite(a)) {
      const c = (1 - Math.abs(2 * lig - 1)) * sat;
      const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
      const m = lig - c / 2;
      let r = 0, g = 0, b = 0;
      if (h < 60) { r = c; g = x; }
      else if (h < 120) { r = x; g = c; }
      else if (h < 180) { g = c; b = x; }
      else if (h < 240) { g = x; b = c; }
      else if (h < 300) { r = x; b = c; }
      else { r = c; b = x; }
      return `rgba(${Math.round((r + m) * 255)},${Math.round((g + m) * 255)},${Math.round((b + m) * 255)},${Math.round(a * 1000) / 1000})`;
    }
  }
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1].length === 3
      ? hex[1].split('').map((c) => c + c).join('')
      : hex[1];
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r},${g},${b},1)`;
  }
  return undefined;
}

function sanitizeClientAnchors(raw: unknown): ModuleAnchors | undefined {
  if (!isRecord(raw)) return undefined;
  const out: ModuleAnchors = {};
  for (const key of ['endTimeNoteId', 'landOnNoteId', 'endPitchNoteId'] as const) {
    const v = raw[key];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xFFFFFF) out[key] = v;
  }
  if (typeof raw.resolvesToBase === 'boolean') out.resolvesToBase = raw.resolvesToBase;
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeClientMix(raw: unknown): ScoreMixState | undefined {
  return sanitizeMixState(raw);
}

const SAFE_TIMESIG_RE = /^([1-9]\d?)\/(1|2|4|8|16|32)$/;
const CLIENT_BOUND_EPS = 1e-9;

export function runPublicHubPreflight(
  rawInput: string | unknown,
  kind: PublicModuleKind = 'module',
): Promise<SafetyCheckResult> {
  return runModuleSafetyPreflight(rawInput, { mode: 'public', kind });
}

/**
 * Full zero-trust validation + canonical bytecode round-trip re-serialization +
 * acoustic safety probe. Discards every unknown field or unparsed text byte.
 */
export async function runModuleSafetyPreflight(
  rawInput: string | unknown,
  opts: SafetyPreflightOptions = {},
): Promise<SafetyCheckResult> {
  const isPublic = opts.mode === 'public';
  const maxBytes = opts.maxBytes ?? (isPublic ? PUBLIC_MAX_SCORE_BYTES : MAX_MODULE_BYTES);
  const maxNotes = opts.maxNotes ?? (isPublic ? PUBLIC_MAX_NOTES : MAX_MODULE_NOTES);
  const maxExprLen = opts.maxExprLen ?? (isPublic ? PUBLIC_MAX_EXPR_LEN : 10_000);
  const maxDepth = isPublic ? HUB_MAX_DEPTH : 32;
  const canonicalize = opts.canonicalizeExpressions !== false;
  const rawText = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
  const inspected = inspectJsonSafety(rawText, maxBytes, maxDepth);
  if (!inspected.ok) {
    return { ok: false, errors: [inspected.error], warnings: [], byteLength: inspected.byteLength };
  }
  const rawParsed = inspected.value;
  if (!isRecord(rawParsed) || !isRecord(rawParsed.baseNote) || !Array.isArray(rawParsed.notes)) {
    return { ok: false, errors: ['Module must contain object "baseNote" and array "notes".'], warnings: [], byteLength: inspected.byteLength };
  }
  if (rawParsed.notes.length > maxNotes) {
    return { ok: false, errors: [`Too many notes (${rawParsed.notes.length} > ${maxNotes}).`], warnings: [], byteLength: inspected.byteLength };
  }
  if (!isInputScore(rawParsed)) {
    return { ok: false, errors: ['Every entry in "notes" must be a JSON object.'], warnings: [], byteLength: inspected.byteLength };
  }
  let data: InputScore = rawParsed;
  if (!isPublic) {
    try {
      const tm = migrateTimeModel(data);
      if (tm.migrated && isInputScore(tm.data)) data = tm.data;
      const sx = migrateSyntax(data);
      if (sx.migrated && isInputScore(sx.data)) data = sx.data;
    } catch (e) {
      return {
        ok: false,
        errors: [e instanceof Error ? e.message : String(e)],
        warnings: [],
        byteLength: inspected.byteLength,
      };
    }
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  let publicTotalFuel = PUBLIC_MAX_TOTAL_FUEL;

  const checkExpr = (raw: unknown, label: string): string | undefined => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (isPublic && typeof raw !== 'string' && typeof raw !== 'number') {
      errors.push(`${label}: must be a string.`);
      return undefined;
    }
    const str = String(raw).trim();
    if (str.length > maxExprLen) {
      errors.push(`${label}: exceeds ${maxExprLen} characters.`);
      return undefined;
    }
    if (isPublic) {
      try {
        const fuelBudget: PublicExprBudget = { expr: PUBLIC_MAX_EXPR_FUEL, total: publicTotalFuel };
        const canonRes = canonicalizePublicExpression(str, fuelBudget);
        publicTotalFuel = fuelBudget.total;
        const v = validateExpressionSyntax(canonRes.canonical);
        if (!v.valid) {
          errors.push(`${label}: ${v.error}`);
          return undefined;
        }
        compiler.compile(canonRes.canonical);
        return canonRes.canonical;
      } catch (e) {
        errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      }
    }
    const v = validateExpressionSyntax(str);
    if (!v.valid) {
      errors.push(`${label}: ${v.error}`);
      return undefined;
    }
    if (!canonicalize) return str;
    try {
      const bin = compiler.compile(str);
      return decompileToDSL(bin);
    } catch (e) {
      errors.push(`${label}: bytecode round-trip failed (${e instanceof Error ? e.message : String(e)}).`);
      return undefined;
    }
  };

  const cleanBase: Record<string, unknown> = {};
  for (const key of EXPRESSION_VARS) {
    const c = checkExpr(data.baseNote[key], `baseNote.${key}`);
    if (c !== undefined) cleanBase[key] = c;
  }
  const baseColor = normalizeSafeRgba(data.baseNote.color);
  if (baseColor) cleanBase.color = baseColor;
  if (data.baseNote.instrument !== undefined && data.baseNote.instrument !== null) {
    if (typeof data.baseNote.instrument !== 'string') {
      if (isPublic) errors.push('baseNote.instrument must be a string.');
    } else {
      const inst = data.baseNote.instrument.trim().toLowerCase();
      if (isForbiddenObjectKey(inst)) {
        errors.push('baseNote.instrument: forbidden instrument name.');
      } else if (isPublic) {
        if (inst.length > 0) {
          if (!isAllowedPublicInstrument(inst)) {
            errors.push(`Unsupported instrument "${sanitizePlainText(data.baseNote.instrument, 48)}" for public hub; use a built-in instrument.`);
          } else {
            cleanBase.instrument = inst;
          }
        }
      } else if (SAFE_INSTRUMENT_RE.test(inst)) {
        cleanBase.instrument = inst;
      }
    }
  }
  if (typeof data.baseNote.repeat === 'string' && data.baseNote.repeat.trim()) {
    const rep = checkExpr(data.baseNote.repeat, 'baseNote.repeat');
    if (rep) cleanBase.repeat = rep;
  }

  const seenIds = new Set<number>();
  const cleanNotes: ScoreNote[] = [];
  const mapVoiceSlot = createVoiceSlotMapper();
  for (let i = 0; i < data.notes.length; i++) {
    const raw = data.notes[i];
    if (!isRecord(raw)) { errors.push(`notes[${i}] is not an object.`); break; }
    const id = Number(raw.id);
    if (!Number.isInteger(id) || id < 1 || id > 0xFFFFFF) {
      errors.push(`notes[${i}].id must be an integer between 1 and 16777215.`);
      if (errors.length >= 10) break;
      continue;
    }
    if (seenIds.has(id)) {
      errors.push(`Duplicate note id ${id}.`);
      if (errors.length >= 10) break;
      continue;
    }
    seenIds.add(id);
    const out: ScoreNote = { id };
    for (const key of EXPRESSION_VARS) {
      const c = checkExpr(raw[key], `[${id}].${key}`);
      if (c !== undefined) out[key] = c;
    }
    if (isPublic && raw.measure !== true) {
      if (out.startTime === undefined || out.duration === undefined || out.frequency === undefined) {
        errors.push(`Note [${id}] must define startTime, duration, and frequency for public hub publishing.`);
        if (errors.length >= 10) break;
        continue;
      }
    }
    const col = normalizeSafeRgba(raw.color);
    if (col) out.color = col;
    if (raw.instrument !== undefined && raw.instrument !== null) {
      if (typeof raw.instrument !== 'string') {
        if (isPublic) errors.push(`[${id}].instrument must be a string.`);
      } else {
        const inst = raw.instrument.trim().toLowerCase();
        if (isForbiddenObjectKey(inst)) {
          errors.push(`[${id}].instrument: forbidden instrument name.`);
        } else if (isPublic) {
          if (inst.length > 0) {
            if (!isAllowedPublicInstrument(inst)) {
              errors.push(`Unsupported instrument "${sanitizePlainText(raw.instrument, 48)}" for public hub; use a built-in instrument.`);
            } else {
              out.instrument = inst;
            }
          }
        } else if (SAFE_INSTRUMENT_RE.test(inst)) {
          out.instrument = inst;
        }
      }
    }
    if (raw.measure === true) out.measure = true;
    if (typeof raw.timeSignature === 'string' && SAFE_TIMESIG_RE.test(raw.timeSignature.trim())) {
      out.timeSignature = raw.timeSignature.trim();
    }
    if (typeof raw.pan === 'number' && Number.isFinite(raw.pan)) out.pan = Math.max(-1, Math.min(1, Math.round(raw.pan * 1000) / 1000));
    if (typeof raw.brightness === 'number' && Number.isFinite(raw.brightness)) out.brightness = Math.max(0, Math.min(1, Math.round(raw.brightness * 1000) / 1000));
    if (typeof raw.vibrato === 'number' && Number.isFinite(raw.vibrato)) out.vibrato = Math.max(0, Math.min(1, Math.round(raw.vibrato * 1000) / 1000));
    if (typeof raw.articulation === 'string') {
      if (isPublic) {
        const artic = raw.articulation.trim().toLowerCase();
        if (isAllowedPublicArticulation(artic)) out.articulation = artic;
      } else if (/^[a-z-]{1,20}$/.test(raw.articulation)) {
        out.articulation = raw.articulation;
      }
    }
    if (typeof raw.sustain === 'boolean') out.sustain = raw.sustain;
    if (isPublic) {
      const slot = mapVoiceSlot(raw.voice);
      if (slot) out.voice = slot;
    } else if (typeof raw.voice === 'string') {
      const vName = sanitizePlainText(raw.voice, 32);
      if (vName) out.voice = vName;
    }
    cleanNotes.push(out);
    if (errors.length >= 10) break;
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, byteLength: inspected.byteLength };
  }

  const canonicalScore: InputScore = { baseNote: cleanBase, notes: cleanNotes };
  if (typeof data.instrumentRule === 'string') {
    const trimmedRule = data.instrumentRule.trim();
    if (isPublic) {
      if (trimmedRule === 'start-time') canonicalScore.instrumentRule = 'start-time';
    } else if (SAFE_RULE_RE.test(trimmedRule)) {
      canonicalScore.instrumentRule = trimmedRule;
    }
  }
  const cleanAnchors = sanitizeClientAnchors(data.anchors);
  if (cleanAnchors) canonicalScore.anchors = cleanAnchors;
  const cleanMix = isPublic
    ? (sanitizePublicMix(data.mix) as ScoreMixState | undefined)
    : sanitizeClientMix(data.mix);
  if (cleanMix) canonicalScore.mix = cleanMix;

  const keptTopKeys = new Set(['baseNote', 'notes', 'instrumentRule', 'anchors', 'mix']);
  const rawRecord = data as unknown as Record<string, unknown>;
  const strippedTopKeys = Object.keys(rawRecord).filter((k) => !keptTopKeys.has(k) && rawRecord[k] !== undefined);
  if (strippedTopKeys.length > 0) {
    warnings.push(`Non-canonical top-level field(s) omitted for safety: ${strippedTopKeys.join(', ')}.`);
  }

  // Public Hub preflight enforces strict symbolic/radical/GCD sharing budgets before evaluation;
  // local "My Library" relies on bounded runtime evaluation + worker timeout watchdog so large
  // film scores, meantone chains, and legacy/perf pieces save to My Library without Hub limits.
  let publicBudgetRes: Extract<ReturnType<typeof evaluateScoreExactBudget>, { ok: true }> | null = null;
  if (isPublic) {
    const budgetRes = evaluateScoreExactBudget(canonicalScore);
    if (!budgetRes.ok) {
      return { ok: false, errors: [budgetRes.error], warnings, byteLength: inspected.byteLength };
    }
    publicBudgetRes = budgetRes;
  }

  // Evaluate inside an isolated timeout-killed Web Worker in browser environments (H2 defense in depth).
  let events: Array<{ t: number; delta: number }> = [];
  let soundingCount = 0;
  let maxEnd = 0;
  let minHz: number | null = null;
  let maxHz: number | null = null;
  const workerTimeout = isPublic ? HUB_EVAL_TIMEOUT_MS : localWatchdogTimeoutMs(canonicalScore);
  const workerPromise = evaluateScoreInWorker({ mode: 'stats', score: canonicalScore }, workerTimeout);
  let evaluatedViaWorker = false;
  if (workerPromise) {
    const wRes = await workerPromise;
    if (wRes.ok) {
      evaluatedViaWorker = true;
      if (wRes.mode === 'stats') {
        errors.push(...wRes.errors);
        warnings.push(...wRes.warnings);
        events = wRes.events;
        soundingCount = wRes.soundingCount;
        maxEnd = wRes.maxEnd;
        minHz = wRes.minHz;
        maxHz = wRes.maxHz;
      }
    } else if (isPublic || wRes.failureKind !== 'worker_unavailable') {
      return { ok: false, errors: [wRes.error], warnings, byteLength: inspected.byteLength };
    }
  }
  if (!evaluatedViaWorker) {
    const evalErrors: string[] = [];
    const prevErr = console.error;
    const prevInfo = console.info;
    console.error = (...args: unknown[]) => evalErrors.push(args.map(String).join(' '));
    console.info = () => {};
    let mod: Module;
    try {
      mod = await Module.loadFromJSON(canonicalScore);
      mod.evaluateModule();
    } catch (e) {
      return { ok: false, errors: [`Evaluation failed: ${e instanceof Error ? e.message : String(e)}`], warnings, byteLength: inspected.byteLength };
    } finally {
      console.error = prevErr;
      console.info = prevInfo;
    }

    if (evalErrors.some((e) => /cycle/i.test(e))) {
      return { ok: false, errors: ['Dependency cycle detected — cyclic modules cannot be uploaded.'], warnings, byteLength: inspected.byteLength };
    }

    let suppressedWarnings = 0;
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
        if (warnings.length < HUB_MAX_STATS_WARNINGS) {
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
  }
  if (errors.length > 0) {
    return { ok: false, errors, warnings, byteLength: inspected.byteLength };
  }

  const canonicalJson = JSON.stringify(canonicalScore);
  const canonicalByteLength = new TextEncoder().encode(canonicalJson).byteLength;
  if (canonicalByteLength > maxBytes) {
    return {
      ok: false,
      errors: [`Canonical score exceeds ${maxBytes} bytes.`],
      warnings,
      byteLength: canonicalByteLength,
    };
  }

  if (isPublic && publicBudgetRes) {
    const { values, repeatVal } = publicBudgetRes;
    const PUBLIC_FIELD_BOUNDS: ReadonlyArray<readonly [number, number]> = [
      [-3600, 86400], // startTime
      [0, 86400],     // duration
      [0, 100000],    // frequency
      [0, 100],       // amplitude
      [0, 120],       // attack
      [0, 120],       // release
    ];
    for (const [key, res] of values) {
      const vIdx = key % 8;
      const bounds = PUBLIC_FIELD_BOUNDS[vIdx];
      if (bounds && (res.val < bounds[0] - CLIENT_BOUND_EPS || res.val > bounds[1] + CLIENT_BOUND_EPS)) {
        return {
          ok: false,
          errors: [`${EXPRESSION_VARS[vIdx]} evaluates outside safe acoustic bounds [${bounds[0]}, ${bounds[1]}].`],
          warnings,
          byteLength: canonicalByteLength,
        };
      }
    }
    if (
      repeatVal !== undefined
      && (repeatVal < PUBLIC_MIN_REPEAT_RATIO - CLIENT_BOUND_EPS || repeatVal > PUBLIC_MAX_REPEAT_RATIO + CLIENT_BOUND_EPS)
    ) {
      return {
        ok: false,
        errors: [`baseNote.repeat must evaluate within [${PUBLIC_MIN_REPEAT_RATIO}, ${PUBLIC_MAX_REPEAT_RATIO}] for public hub publishing.`],
        warnings,
        byteLength: canonicalByteLength,
      };
    }
    const baseT = values.get(0)?.val ?? 0;
    const baseD = values.get(1)?.val ?? 1;
    const baseF = values.get(2)?.val ?? 440;
    const baseA = values.get(3)?.val ?? 1;
    const baseAtk = values.has(4) ? values.get(4)!.val : undefined;
    const baseRel = values.has(5) ? values.get(5)!.val : undefined;

    if (baseT < -CLIENT_BOUND_EPS || baseT > PUBLIC_BASE_MAX_START_SEC + CLIENT_BOUND_EPS) {
      return { ok: false, errors: [`baseNote.startTime must be within [0, ${PUBLIC_BASE_MAX_START_SEC}] seconds.`], warnings, byteLength: canonicalByteLength };
    }
    if (baseD < PUBLIC_BASE_MIN_DUR_SEC - CLIENT_BOUND_EPS || baseD > PUBLIC_BASE_MAX_DUR_SEC + CLIENT_BOUND_EPS) {
      return { ok: false, errors: [`baseNote.duration must be within [${PUBLIC_BASE_MIN_DUR_SEC}, ${PUBLIC_BASE_MAX_DUR_SEC}] seconds.`], warnings, byteLength: canonicalByteLength };
    }
    if (baseF < PUBLIC_BASE_MIN_FREQ_HZ - CLIENT_BOUND_EPS || baseF > PUBLIC_BASE_MAX_FREQ_HZ + CLIENT_BOUND_EPS) {
      return { ok: false, errors: [`baseNote.frequency must be within [${PUBLIC_BASE_MIN_FREQ_HZ}, ${PUBLIC_BASE_MAX_FREQ_HZ}] Hz.`], warnings, byteLength: canonicalByteLength };
    }
    if (baseA < -CLIENT_BOUND_EPS || baseA > PUBLIC_MAX_AMPLITUDE + CLIENT_BOUND_EPS) {
      return { ok: false, errors: [`baseNote.amplitude must be within [0, ${PUBLIC_MAX_AMPLITUDE}].`], warnings, byteLength: canonicalByteLength };
    }
    if (baseAtk !== undefined && (baseAtk < -CLIENT_BOUND_EPS || baseAtk > PUBLIC_MAX_ATTACK_SHARE + CLIENT_BOUND_EPS)) {
      return { ok: false, errors: [`baseNote.attack must be within [0, ${PUBLIC_MAX_ATTACK_SHARE}].`], warnings, byteLength: canonicalByteLength };
    }
    if (baseRel !== undefined && (baseRel < -CLIENT_BOUND_EPS || baseRel > PUBLIC_MAX_RELEASE_SHARE + CLIENT_BOUND_EPS)) {
      return { ok: false, errors: [`baseNote.release must be within [0, ${PUBLIC_MAX_RELEASE_SHARE}].`], warnings, byteLength: canonicalByteLength };
    }

    const publicEvents: PublicEvaluatedNote[] = [];
    for (const n of cleanNotes) {
      const id = n.id;
      if (n.measure === true) {
        if (n.startTime !== undefined) {
          const ms = values.get(id * 8)?.val ?? 0;
          if (ms < -CLIENT_BOUND_EPS || ms > PUBLIC_MAX_START_SEC + CLIENT_BOUND_EPS) {
            return { ok: false, errors: [`Measure [${id}] startTime must be within [0, ${PUBLIC_MAX_START_SEC}] seconds.`], warnings, byteLength: canonicalByteLength };
          }
        }
        if (n.duration !== undefined) {
          const md = values.get(id * 8 + 1)?.val ?? 0;
          if (md < PUBLIC_MIN_NOTE_DUR_SEC - CLIENT_BOUND_EPS || md > PUBLIC_MAX_DURATION_SEC + CLIENT_BOUND_EPS) {
            return { ok: false, errors: [`Measure [${id}] duration must be within [${PUBLIC_MIN_NOTE_DUR_SEC}, ${PUBLIC_MAX_DURATION_SEC}] seconds.`], warnings, byteLength: canonicalByteLength };
          }
        }
        continue;
      }
      const sEntry = values.get(id * 8)!;
      const dEntry = values.get(id * 8 + 1)!;
      const fEntry = values.get(id * 8 + 2)!;
      const amp = values.has(id * 8 + 3) ? values.get(id * 8 + 3)!.val : baseA;
      const attack = values.has(id * 8 + 4) ? values.get(id * 8 + 4)!.val : baseAtk;
      const release = values.has(id * 8 + 5) ? values.get(id * 8 + 5)!.val : baseRel;
      publicEvents.push({
        id,
        startSec: sEntry.val,
        durSec: dEntry.val,
        freqHz: fEntry.val,
        amp,
        attack,
        release,
        freqRat: fEntry.rat,
      });
    }

    const analyzed = analyzePublicScoreEvents(publicEvents, {
      baseFreqHz: baseF,
      baseRat: values.get(2)?.rat ?? { n: 440n, d: 1n },
    });
    if (!analyzed.ok) {
      return { ok: false, errors: [analyzed.error], warnings, byteLength: canonicalByteLength };
    }
    const { analysis } = analyzed;
    const derivedTitle = derivePublicModuleTitle(opts.kind ?? 'module', analysis);
    const [sha256, structureSha256] = await Promise.all([
      sha256Hex(canonicalJson),
      computeStructureSha256(analysis.structuralCanonical),
    ]);

    return {
      ok: true,
      errors: [],
      warnings,
      canonicalScore,
      canonicalJson,
      byteLength: canonicalByteLength,
      derivedTitle,
      tuning: analysis.tuningSlug,
      sha256,
      structureSha256,
      stats: {
        noteCount: cleanNotes.length,
        soundingCount: analysis.soundingCount,
        maxPolyphony: analysis.maxPolyphony,
        durationSec: analysis.durationSec,
        minHz: analysis.minHz,
        maxHz: analysis.maxHz,
        heavyWarning: false,
        tuningLabel: analysis.tuningLabel,
        ratioSignature: analysis.ratioSignature,
        pitchClassesCents: analysis.pitchClassesCents,
        peakOnsetsPerSec: analysis.peakOnsetsPerSec,
      },
    };
  }

  events.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let cur = 0;
  let maxPolyphony = 0;
  for (const ev of events) {
    cur += ev.delta;
    if (cur > maxPolyphony) maxPolyphony = cur;
  }
  const heavyWarning = cleanNotes.length > 5000 || maxPolyphony > 64;
  if (heavyWarning) {
    warnings.push(`Heavy score (${cleanNotes.length} notes, peak ${maxPolyphony} simultaneous voices) — viewers will see a performance badge.`);
  }
  const safeRound = (v: number, scale: number): number => {
    if (!Number.isFinite(v)) return 0;
    const scaled = v * scale;
    return Number.isFinite(scaled) ? Math.round(scaled) / scale : v;
  };
  return {
    ok: true,
    errors: [],
    warnings,
    canonicalScore,
    canonicalJson,
    byteLength: canonicalByteLength,
    stats: {
      noteCount: cleanNotes.length,
      soundingCount,
      maxPolyphony,
      durationSec: safeRound(maxEnd, 1000),
      minHz: minHz != null && Number.isFinite(minHz) ? safeRound(minHz, 100) : null,
      maxHz: maxHz != null && Number.isFinite(maxHz) ? safeRound(maxHz, 100) : null,
      heavyWarning,
    },
  };
}

// ---- Remote Hub HTTP Client ----

const HUB_URL_STORAGE = 'rmt:v3:hubApiUrl';
const MAX_HUB_RESPONSE_BYTES = Math.floor(2.6 * 1024 * 1024);
const HUB_FETCH_TIMEOUT_MS = 15_000;
const HUB_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;
const HUB_ID_RE = /^[a-z0-9_-]{1,128}$/i;

function isDevMode(): boolean {
  return (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true;
}

export function normalizeHubUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = parsed.protocol === 'http:'
    && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
  if (!isHttps && !isLocalHttp) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return parsed.toString().replace(/\/+$/, '');
}

export function hasCustomHubApiOverride(): boolean {
  if (!isDevMode()) return false;
  try {
    const override = normalizeHubUrl(localStorage.getItem(HUB_URL_STORAGE));
    if (!override) return false;
    const envUrl = normalizeHubUrl((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_HUB_API_URL);
    return override !== envUrl;
  } catch {
    return false;
  }
}

export function getHubApiBaseUrl(): string | null {
  if (isDevMode()) {
    try {
      const override = normalizeHubUrl(localStorage.getItem(HUB_URL_STORAGE));
      if (override) return override;
    } catch {}
  }
  const envUrl = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_HUB_API_URL;
  return normalizeHubUrl(envUrl);
}

export function setHubApiBaseUrl(url: string | null): void {
  try {
    if (!url || !url.trim()) {
      localStorage.removeItem(HUB_URL_STORAGE);
      return;
    }
    if (!isDevMode()) return;
    const normalized = normalizeHubUrl(url);
    if (normalized) localStorage.setItem(HUB_URL_STORAGE, normalized);
  } catch {}
}

function assertSlug(s: string): string {
  if (typeof s !== 'string' || !HUB_SLUG_RE.test(s)) throw new Error('Invalid module slug.');
  return s;
}

function assertVersion(v: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > 1e9) throw new Error('Invalid module version.');
  return v;
}

function assertId(id: string): string {
  if (typeof id !== 'string' || !HUB_ID_RE.test(id)) throw new Error('Invalid identifier.');
  return id;
}

function normalizeHubUser(raw: unknown): HubUser | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.csrfToken !== 'string') return null;
  const rawHandle = typeof raw.handle === 'string' && raw.handle
    ? raw.handle
    : typeof raw.pseudonym === 'string' && raw.pseudonym
      ? raw.pseudonym
      : 'composer';
  const handle = sanitizeSingleLineText(rawHandle, 64) || 'composer';
  const pseudonym = typeof raw.pseudonym === 'string' ? sanitizeSingleLineText(raw.pseudonym, 64) : handle;
  const displayName = typeof raw.displayName === 'string' && raw.displayName.trim()
    ? sanitizeSingleLineText(raw.displayName, 64)
    : handle;
  const role = raw.role === 'trusted' || raw.role === 'moderator' || raw.role === 'admin' ? raw.role : 'user';
  const out: HubUser = {
    id: sanitizeSingleLineText(raw.id, 128),
    handle,
    pseudonym,
    displayName,
    role,
    csrfToken: raw.csrfToken,
  };
  if (typeof raw.createdAt === 'string') out.createdAt = sanitizeSingleLineText(raw.createdAt, 64);
  if (isRecord(raw.quota)) {
    out.quota = {
      dailyLimit: typeof raw.quota.dailyLimit === 'number' ? raw.quota.dailyLimit : undefined,
      dailyRemaining: typeof raw.quota.dailyRemaining === 'number' ? raw.quota.dailyRemaining : undefined,
      activeCount: typeof raw.quota.activeCount === 'number' ? raw.quota.activeCount : undefined,
      maxActive: typeof raw.quota.maxActive === 'number' ? raw.quota.maxActive : undefined,
    };
  }
  return out;
}

function normalizeModuleStats(raw: unknown): HubModuleStats {
  const rec = isRecord(raw) ? raw : {};
  const out: HubModuleStats = {
    noteCount: typeof rec.noteCount === 'number' && Number.isFinite(rec.noteCount) ? rec.noteCount : 0,
    soundingCount: typeof rec.soundingCount === 'number' && Number.isFinite(rec.soundingCount) ? rec.soundingCount : 0,
    maxPolyphony: typeof rec.maxPolyphony === 'number' && Number.isFinite(rec.maxPolyphony) ? rec.maxPolyphony : 0,
    durationSec: typeof rec.durationSec === 'number' && Number.isFinite(rec.durationSec) ? rec.durationSec : 0,
    minHz: typeof rec.minHz === 'number' && Number.isFinite(rec.minHz) ? rec.minHz : null,
    maxHz: typeof rec.maxHz === 'number' && Number.isFinite(rec.maxHz) ? rec.maxHz : null,
    heavyWarning: rec.heavyWarning === true,
  };
  if (typeof rec.tuningLabel === 'string') out.tuningLabel = sanitizeSingleLineText(rec.tuningLabel, 40);
  if (rec.ratioSignature === null || typeof rec.ratioSignature === 'string') {
    out.ratioSignature = typeof rec.ratioSignature === 'string' ? sanitizeSingleLineText(rec.ratioSignature, 48) : null;
  }
  if (Array.isArray(rec.pitchClassesCents)) {
    out.pitchClassesCents = rec.pitchClassesCents
      .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n < 1200)
      .slice(0, 24);
  }
  if (typeof rec.peakOnsetsPerSec === 'number' && Number.isFinite(rec.peakOnsetsPerSec)) {
    out.peakOnsetsPerSec = rec.peakOnsetsPerSec;
  }
  return out;
}

function normalizeModuleSummary(item: HubModuleSummary): HubModuleSummary {
  const out: HubModuleSummary = {
    ...item,
    title: sanitizeSingleLineText(item.title, 120),
    description: typeof item.description === 'string' ? sanitizePlainText(item.description, 1000) : '',
    authorHandle: sanitizeSingleLineText(item.authorHandle, 64),
    license: (sanitizeSingleLineText(item.license, 32) || PUBLIC_HUB_LICENSE) as HubLicense,
    tags: Array.isArray(item.tags)
      ? item.tags.map((t) => sanitizeSingleLineText(t, 40)).filter(Boolean).slice(0, 20)
      : [],
    stats: normalizeModuleStats(item.stats),
  };
  if (typeof item.privateTitle === 'string') {
    out.privateTitle = sanitizeSingleLineText(item.privateTitle, 120);
  }
  if (typeof item.privateNotes === 'string') {
    out.privateNotes = sanitizePlainText(item.privateNotes, 1000);
  }
  if (typeof item.structureSha256 === 'string') {
    out.structureSha256 = sanitizeSingleLineText(item.structureSha256, 128);
  }
  return out;
}

function normalizeModPendingItem(item: ModQueuePendingItem): ModQueuePendingItem {
  return {
    ...item,
    title: sanitizeSingleLineText(item.title, 120),
    description: sanitizePlainText(item.description, 1000),
    author_handle: sanitizeSingleLineText(item.author_handle, 64),
    license: sanitizeSingleLineText(item.license, 32) as HubLicense,
  };
}

function normalizeModReportItem(item: ModQueueReportItem): ModQueueReportItem {
  return {
    ...item,
    reason: sanitizeSingleLineText(item.reason, 80),
    details: sanitizePlainText(item.details, 1000),
    reporter_handle: sanitizeSingleLineText(item.reporter_handle, 64),
    module_title: sanitizeSingleLineText(item.module_title, 120),
  };
}

async function readBoundedResponseUtf8(resp: Response, maxBytes: number): Promise<string> {
  const lenHeader = resp.headers.get('content-length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await resp.body?.cancel(); } catch {}
      throw new HubApiError(
        `Hub response exceeds safety limit (${(maxBytes / 1024 / 1024).toFixed(1)} MiB).`,
        resp.status || 502,
        { code: 'RESPONSE_TOO_LARGE' },
      );
    }
  }
  if (!resp.body) {
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new HubApiError(
        `Hub response exceeds safety limit (${(maxBytes / 1024 / 1024).toFixed(1)} MiB).`,
        resp.status || 502,
        { code: 'RESPONSE_TOO_LARGE' },
      );
    }
    return new TextDecoder().decode(buf);
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new HubApiError(
            `Hub response exceeds safety limit (${(maxBytes / 1024 / 1024).toFixed(1)} MiB).`,
            resp.status || 502,
            { code: 'RESPONSE_TOO_LARGE' },
          );
        }
        out += decoder.decode(value, { stream: true });
      }
    }
    out += decoder.decode();
    return out;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

async function hubFetch<T>(path: string, init: RequestInit = {}, callerSignal?: AbortSignal): Promise<T> {
  const base = getHubApiBaseUrl();
  if (!base) {
    throw new HubApiError('Community Hub endpoint is not configured yet.', 0, { code: 'NOT_CONFIGURED' });
  }
  const extSignal = callerSignal ?? init.signal ?? undefined;
  const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(HUB_FETCH_TIMEOUT_MS)
    : undefined;
  let signal: AbortSignal | undefined = extSignal ?? timeoutSignal;
  let fallbackCtrl: AbortController | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let onExtAbort: (() => void) | null = null;

  if (extSignal && timeoutSignal && typeof AbortSignal.any === 'function') {
    signal = AbortSignal.any([extSignal, timeoutSignal]);
  } else if (!timeoutSignal || (extSignal && timeoutSignal)) {
    fallbackCtrl = new AbortController();
    if (extSignal) {
      onExtAbort = () => fallbackCtrl!.abort(extSignal.reason);
      if (extSignal.aborted) fallbackCtrl.abort(extSignal.reason);
      else extSignal.addEventListener('abort', onExtAbort, { once: true });
    }
    fallbackTimer = setTimeout(() => fallbackCtrl!.abort(new Error('Hub request timed out.')), HUB_FETCH_TIMEOUT_MS);
    signal = fallbackCtrl.signal;
  }

  try {
    let resp: Response;
    try {
      resp = await fetch(`${base}${path}`, {
        ...init,
        signal,
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          ...(init.headers || {}),
        },
      });
    } catch (err) {
      if (err instanceof HubApiError) throw err;
      const msg = err instanceof Error && err.message
        ? sanitizeSingleLineText(err.message, 300)
        : 'Network error while contacting Community Hub.';
      throw new HubApiError(msg || 'Network error while contacting Community Hub.', 0, {
        code: 'NETWORK_ERROR',
        cause: err,
      });
    }

    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    if (resp.ok && !/\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/.test(contentType)) {
      try { await resp.body?.cancel(); } catch {}
      throw new HubApiError(
        `Unexpected hub response type (${sanitizeSingleLineText(contentType || 'missing', 64)}); expected application/json.`,
        resp.status,
        { code: 'INVALID_CONTENT_TYPE' },
      );
    }
    let text: string;
    try {
      text = await readBoundedResponseUtf8(resp, MAX_HUB_RESPONSE_BYTES);
    } catch (err) {
      if (err instanceof HubApiError) throw err;
      throw new HubApiError(
        err instanceof Error && err.message ? sanitizeSingleLineText(err.message, 300) : 'Network stream error.',
        0,
        { code: 'NETWORK_ERROR', cause: err },
      );
    }
    let json: unknown = null;
    if (text.trim()) {
      const inspected = inspectJsonSafety(text, MAX_HUB_RESPONSE_BYTES, 20);
      if (inspected.ok) {
        json = inspected.value;
      } else if (resp.ok) {
        throw new HubApiError(`Rejected invalid hub JSON response: ${inspected.error}`, resp.status, {
          code: 'INVALID_JSON',
        });
      }
    }
    if (!resp.ok) {
      const rawErr = isRecord(json) && typeof json.error === 'string' ? sanitizeSingleLineText(json.error, 300) : '';
      const code = isRecord(json) && typeof json.code === 'string' && json.code.trim()
        ? sanitizeSingleLineText(json.code, 64)
        : undefined;
      const hubMode = isRecord(json) && isHubMode(json.hubMode) ? json.hubMode : undefined;
      let retryAfterSec: number | undefined;
      if (isRecord(json) && typeof json.retryAfterSec === 'number' && Number.isFinite(json.retryAfterSec) && json.retryAfterSec > 0) {
        retryAfterSec = Math.ceil(json.retryAfterSec);
      } else {
        const raHeader = resp.headers.get('retry-after');
        const raNum = raHeader ? Number(raHeader) : NaN;
        if (Number.isFinite(raNum) && raNum > 0) retryAfterSec = Math.ceil(raNum);
      }
      throw new HubApiError(rawErr || `Hub request failed (${resp.status})`, resp.status, {
        code,
        hubMode,
        retryAfterSec,
      });
    }
    return json as T;
  } finally {
    if (fallbackTimer !== null) clearTimeout(fallbackTimer);
    if (extSignal && onExtAbort) extSignal.removeEventListener('abort', onExtAbort);
  }
}

export interface PublicPublishPayload {
  kind: PublicModuleKind;
  tags: PublicHubTag[];
  license: 'CC0-1.0';
  consentVersion: string;
  attestedCc0: boolean;
  privateTitle?: string;
  privateNotes?: string;
  turnstileToken: string;
  score: InputScore;
}

interface LegacyPublishPayload {
  title: string;
  description: string;
  kind: HubModuleKind;
  license: HubLicense;
  tags: string[];
  tuning?: string;
  attestedOriginal: boolean;
  turnstileToken?: string;
  score: InputScore;
}

async function publishModuleRequest(
  payload: PublicPublishPayload,
  csrfToken: string,
): Promise<{ module: HubModuleSummary; duplicate?: boolean }>;
/** @deprecated Legacy publish payload signature kept only for transitional compilation. */
async function publishModuleRequest(
  payload: LegacyPublishPayload,
  csrfToken: string,
): Promise<{ module: HubModuleSummary; duplicate?: boolean }>;
async function publishModuleRequest(
  payload: PublicPublishPayload | LegacyPublishPayload,
  csrfToken: string,
): Promise<{ module: HubModuleSummary; duplicate?: boolean }> {
  const res = await hubFetch<{ module: HubModuleSummary; duplicate?: boolean }>('/modules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify(payload),
  });
  if (!isRecord(res) || !isRecord(res.module)) {
    throw new HubApiError('Invalid publish response from Community Hub.', 502, { code: 'INVALID_RESPONSE' });
  }
  return {
    module: normalizeModuleSummary(res.module as HubModuleSummary),
    duplicate: res.duplicate === true ? true : undefined,
  };
}

async function reportModuleRequest(
  slug: string,
  reason: HubReportReason,
  csrfToken: string,
): Promise<{ ok: boolean; reportId?: string; quarantined?: boolean }>;
/** @deprecated Legacy 4-argument report signature; free-form details are never sent. */
async function reportModuleRequest(
  slug: string,
  reason: string,
  _legacyDetails: string,
  csrfToken: string,
): Promise<{ ok: boolean; reportId?: string; quarantined?: boolean }>;
async function reportModuleRequest(
  slug: string,
  reason: string,
  csrfOrLegacyDetails: string,
  maybeCsrf?: string,
): Promise<{ ok: boolean; reportId?: string; quarantined?: boolean }> {
  const csrfToken = maybeCsrf !== undefined ? maybeCsrf : csrfOrLegacyDetails;
  return hubFetch<{ ok: boolean; reportId?: string; quarantined?: boolean }>(
    `/modules/${encodeURIComponent(assertSlug(slug))}/report`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ reason }),
    },
  );
}

export const remoteLibraryClient = {
  isConfigured: () => getHubApiBaseUrl() !== null,
  getOAuthLoginUrl: (provider: 'github' | 'google') => {
    const base = getHubApiBaseUrl();
    if (!base) return null;
    const ret = typeof window !== 'undefined' && /^https?:\/\//i.test(window.location.origin)
      ? `?redirect_to=${encodeURIComponent(window.location.origin)}`
      : '';
    return `${base}/auth/${provider}${ret}`;
  },
  getHealth: (signal?: AbortSignal) => hubFetch<HubHealth>('/health', {}, signal),
  getMe: async (signal?: AbortSignal) => {
    const res = await hubFetch<{ user: unknown }>('/auth/me', {}, signal);
    return { user: isRecord(res) ? normalizeHubUser(res.user) : null };
  },
  logout: (csrfToken: string) => hubFetch<{ ok: boolean }>('/auth/logout', {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
  }),
  deleteAccount: (csrfToken: string) => hubFetch<{ ok: boolean }>('/auth/me', {
    method: 'DELETE',
    headers: { 'X-CSRF-Token': csrfToken },
  }),
  listMyModules: async (signal?: AbortSignal) => {
    const res = await hubFetch<{ items: HubModuleSummary[] }>('/my/modules', {}, signal);
    const items = isRecord(res) && Array.isArray(res.items)
      ? res.items.filter((it): it is HubModuleSummary => isRecord(it)).map(normalizeModuleSummary)
      : [];
    return { items };
  },
  deleteModule: (slug: string, csrfToken: string) =>
    hubFetch<{ ok: boolean; id?: string }>(`/modules/${encodeURIComponent(assertSlug(slug))}`, {
      method: 'DELETE',
      headers: { 'X-CSRF-Token': csrfToken },
    }),
  listModules: async (
    query: {
      q?: string;
      kind?: string;
      tag?: string;
      sort?: 'newest' | 'popular';
      limit?: number;
      cursor?: string;
    } = {},
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams();
    if (query.q) sp.set('q', query.q);
    if (query.kind && query.kind !== 'all') sp.set('kind', query.kind);
    if (query.tag && query.tag !== 'all') sp.set('tag', query.tag);
    if (query.sort) sp.set('sort', query.sort);
    if (query.limit) sp.set('limit', String(query.limit));
    if (query.cursor) sp.set('cursor', query.cursor);
    const qs = sp.toString();
    const res = await hubFetch<{
      items: HubModuleSummary[];
      nextCursor?: string | null;
      hasMore?: boolean;
      total?: number;
    }>(`/modules${qs ? '?' + qs : ''}`, {}, signal);
    const items = isRecord(res) && Array.isArray(res.items)
      ? res.items.filter((it): it is HubModuleSummary => isRecord(it)).map(normalizeModuleSummary)
      : [];
    const nextCursor = isRecord(res) && typeof res.nextCursor === 'string' && res.nextCursor.length > 0
      ? res.nextCursor
      : null;
    const hasMore = isRecord(res) && typeof res.hasMore === 'boolean'
      ? res.hasMore
      : nextCursor !== null;
    const total = isRecord(res) && typeof res.total === 'number' && Number.isFinite(res.total)
      ? res.total
      : undefined;
    return { items, nextCursor, hasMore, ...(total !== undefined ? { total } : {}) };
  },
  getModuleVersion: async (slug: string, version?: number, signal?: AbortSignal) => {
    const safeSlug = assertSlug(slug);
    const vPath = version != null ? `/v/${assertVersion(version)}` : '/latest';
    const meta = await hubFetch<{ module: HubModuleSummary; score: InputScore }>(`/modules/${encodeURIComponent(safeSlug)}${vPath}`, {}, signal);
    if (!isRecord(meta) || !isRecord(meta.module)) {
      throw new HubApiError('Invalid community module response metadata.', 502, { code: 'INVALID_RESPONSE' });
    }
    // Client-side defense in depth: re-verify and canonicalize fetched hub payloads against strict public policy!
    const check = await runModuleSafetyPreflight(meta.score, { mode: 'public' });
    if (!check.ok || !check.canonicalScore) {
      throw new Error(`Blocked unsafe community module: ${check.errors[0] ?? 'Validation failed.'}`);
    }
    return { module: normalizeModuleSummary(meta.module as HubModuleSummary), score: check.canonicalScore };
  },
  publishModule: publishModuleRequest,
  toggleStar: async (slug: string, csrfToken: string) =>
    hubFetch<{ starred: boolean; starsCount: number }>(`/modules/${encodeURIComponent(assertSlug(slug))}/star`, {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken },
    }),
  reportModule: reportModuleRequest,
  /** @deprecated Removed from unsupervised public hub UI; retained only for Wave-1 transitional typecheck. */
  getModQueue: async (signal?: AbortSignal) => {
    const res = await hubFetch<{ pending: ModQueuePendingItem[]; reports: ModQueueReportItem[] }>('/mod/queue', {}, signal);
    const pending = isRecord(res) && Array.isArray(res.pending)
      ? res.pending.filter((it): it is ModQueuePendingItem => isRecord(it)).map(normalizeModPendingItem)
      : [];
    const reports = isRecord(res) && Array.isArray(res.reports)
      ? res.reports.filter((it): it is ModQueueReportItem => isRecord(it)).map(normalizeModReportItem)
      : [];
    return { pending, reports };
  },
  /** @deprecated Removed from unsupervised public hub UI; retained only for Wave-1 transitional typecheck. */
  decideModModule: async (moduleId: string, decision: ModDecision, reason: string, csrfToken: string) =>
    hubFetch<{ ok: boolean; decision: ModDecision }>(`/mod/modules/${encodeURIComponent(assertId(moduleId))}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ decision, reason }),
    }),
  /** @deprecated Removed from unsupervised public hub UI; retained only for Wave-1 transitional typecheck. */
  dismissModReport: async (reportId: string, csrfToken: string) =>
    hubFetch<{ ok: boolean; reportId: string }>(`/mod/reports/${encodeURIComponent(assertId(reportId))}/dismiss`, {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken },
    }),
};
