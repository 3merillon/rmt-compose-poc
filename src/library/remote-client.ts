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
import { isInputScore, isRecord, type InputScore, type ModuleAnchors, type ScoreMixState, type ScoreNote } from '../model-types.ts';
import { validateExpressionSyntax } from '../utils/safe-expression-validator.ts';
import { isForbiddenObjectKey, sanitizeMixState, SAFE_INSTRUMENT_RE } from '../audio/mix-sanitize.ts';
import { compiler } from '../expression-compiler.ts';
import { decompileToDSL } from '../dsl/index.ts';
import { DSLLexer } from '../dsl/lexer.ts';
import { parse as parseDsl } from '../dsl/parser.ts';
import { NodeType, type AstNode } from '../dsl/ast.ts';
import * as X from '../value/exact.ts';
import type { SandboxEvalRequest, SandboxEvalResponse } from './sandbox-eval-worker.ts';

export const HUB_EVAL_TIMEOUT_MS = 1_500;

/** Evaluate a score inside a dedicated Web Worker killed on timeout so the UI thread can never stall. */
export function evaluateScoreInWorker(
  req: SandboxEvalRequest,
  timeoutMs = HUB_EVAL_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<SandboxEvalResponse> | null {
  if (typeof Worker === 'undefined') return null;
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, error: 'Evaluation cancelled.' });
  }
  return new Promise((resolve) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(new URL('./sandbox-eval-worker.ts', import.meta.url), { type: 'module' });
    } catch {
      resolve({ ok: false, error: 'Could not start isolated score verifier worker.' });
      return;
    }
    const onAbort = () => finish({ ok: false, error: 'Evaluation cancelled.' });
    const finish = (res: SandboxEvalResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { worker.terminate(); } catch {}
      resolve(res);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      finish({ ok: false, error: `Score evaluation timed out (exceeded ${(timeoutMs / 1000).toFixed(1)} s safety limit).` });
    }, timeoutMs);
    worker.onmessage = (ev: MessageEvent<SandboxEvalResponse>) => finish(ev.data);
    worker.onmessageerror = () => finish({ ok: false, error: 'Score verifier worker returned an unreadable message.' });
    worker.onerror = (ev) => finish({ ok: false, error: ev.message || 'Score verifier worker crashed.' });
    try {
      worker.postMessage(req);
    } catch (e) {
      finish({ ok: false, error: e instanceof Error ? e.message : 'Failed to send score to verifier worker.' });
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

function isLiteralRationalDslAst(n: AstNode): boolean {
  if (n.type === NodeType.NumberLiteral || n.type === NodeType.FractionLiteral) return true;
  if (n.type === NodeType.UnaryOp && n.operator === '-') return isLiteralRationalDslAst(n.operand);
  if (n.type === NodeType.BinaryOp && n.operator === '/') {
    const isSignedInt = (x: AstNode): boolean =>
      (x.type === NodeType.NumberLiteral && x.denominator === 1n)
      || (x.type === NodeType.UnaryOp && x.operator === '-' && x.operand.type === NodeType.NumberLiteral && x.operand.denominator === 1n);
    return isSignedInt(n.left) && isSignedInt(n.right);
  }
  return false;
}
const SAFE_RULE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

function bigAbs(n: bigint): bigint { return n < 0n ? -n : n; }
function bigGcd(a: bigint, b: bigint): bigint {
  let x = bigAbs(a), y = bigAbs(b);
  while (y !== 0n) { const t = x % y; x = y; y = t; }
  return x === 0n ? 1n : x;
}
function bigBitLen(n: bigint): number {
  const a = bigAbs(n);
  return a === 0n ? 0 : a.toString(2).length;
}
interface BudgetRat { n: bigint; d: bigint }
interface BudgetSmooth { cBits: number; p2: number; p3: number; expDen: bigint }
interface BudgetVal {
  val: number;
  costBits: number;
  rat: BudgetRat | null;
  smooth: BudgetSmooth | null;
  terms: number;
  radDepth: number;
  approx: boolean;
}
interface BudgetEvalState { exprNodes: number; totalNodes: number; radOps: number; cancelOps: number }
function checkBudgetCost(bits: number): void {
  if (!Number.isFinite(bits) || bits > HUB_MAX_EXACT_BITS) {
    throw new Error(`Expression exceeds exact precision budget (${HUB_MAX_EXACT_BITS} bits).`);
  }
}
function ratToBudgetSmooth(rat: BudgetRat): BudgetSmooth | null {
  if (rat.n === 0n) return { cBits: 0, p2: 0, p3: 0, expDen: 1n };
  let an = bigAbs(rat.n), ad = rat.d;
  let p2 = 0, p3 = 0;
  while ((an & 1n) === 0n) { an >>= 1n; p2++; }
  while ((ad & 1n) === 0n) { ad >>= 1n; p2--; }
  while (an % 3n === 0n) { an /= 3n; p3++; }
  while (ad % 3n === 0n) { ad /= 3n; p3--; }
  const cBits = (an > 1n ? bigBitLen(an) : 0) + (ad > 1n ? bigBitLen(ad) : 0);
  if (cBits <= HUB_MAX_SMOOTH_EXP && Math.abs(p2) <= HUB_MAX_SMOOTH_EXP && Math.abs(p3) <= HUB_MAX_SMOOTH_EXP) {
    return { cBits, p2, p3, expDen: 1n };
  }
  return null;
}
function budgetFromRat(val: number, rat: BudgetRat): BudgetVal {
  const costBits = Math.max(1, bigBitLen(rat.n) + bigBitLen(rat.d));
  checkBudgetCost(costBits);
  return { val, costBits, rat, smooth: ratToBudgetSmooth(rat), terms: 1, radDepth: 0, approx: false };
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
function collectAstRefs(node: AstNode, out: number[]): void {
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
function evalBudgetAst(node: AstNode, lookup: (packed: number) => BudgetVal, state: BudgetEvalState, depth = 0): BudgetVal {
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
          const rat = node.operator === '*'
            ? makeBudgetRat(l.rat.n * r.rat.n, l.rat.d * r.rat.d)
            : makeBudgetRat(l.rat.n * r.rat.d, l.rat.d * r.rat.n);
          return budgetFromRat(outVal, rat);
        }
        if (l.smooth && r.smooth) {
          const expDen = combineBudgetExpDen(l.smooth.expDen, r.smooth.expDen);
          if (expDen === null) throw new Error('Mixed fractional exponent denominators exceed precision budget.');
          const cBits = l.smooth.cBits + r.smooth.cBits;
          const p2 = node.operator === '*' ? l.smooth.p2 + r.smooth.p2 : l.smooth.p2 - r.smooth.p2;
          const p3 = node.operator === '*' ? l.smooth.p3 + r.smooth.p3 : l.smooth.p3 - r.smooth.p3;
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
      // Require syntactic literal rational exponents and exact BigInt scaling (mirrors worker/src/validator.ts).
      if (!isLiteralRationalDslAst(node.right) || r.approx || r.rat === null) {
        throw new Error('Exponent must be a literal rational number (e.g. 2, -1, 1/12).');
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
      const isUnitSmooth = l.smooth !== null && l.smooth.cBits === 0;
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
      if (l.smooth) {
        const g = bigGcd(absN, l.smooth.expDen);
        const expDen = (l.smooth.expDen / g) * den;
        if (bigBitLen(expDen) > HUB_MAX_SMOOTH_EXP_DEN_BITS) {
          throw new Error('Fractional exponent denominator exceeds precision budget.');
        }
        const nextCBitsBig = BigInt(l.smooth.cBits) * (den > 1n ? absN : ceilExpBig);
        if (nextCBitsBig > BigInt(HUB_MAX_EXACT_BITS)) {
          throw new Error(`Exponentiation exceeds exact precision budget (${HUB_MAX_EXACT_BITS} bits).`);
        }
        const nextCBits = Number(nextCBitsBig);
        const nextP2 = l.smooth.p2 * expNum;
        const nextP3 = l.smooth.p3 * expNum;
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

/** Reject dependency cycles and exponential BigInt growth BEFORE touching exact `Module` evaluation (H2). */
export function checkScoreExactBudget(score: InputScore): { ok: true } | { ok: false; error: string } {
  const nodes = new Map<number, { refs: number[]; ast: AstNode }>();
  let repeatAst: AstNode | null = null;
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
    const indeg = new Map<number, number>();
    const revAdj = new Map<number, number[]>();
    for (const [key, info] of nodes) {
      let deg = 0;
      for (const dep of info.refs) {
        if (dep === key) return { ok: false, error: 'Self-referential dependency cycle detected.' };
        if (!nodes.has(dep)) continue;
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
    const evalState: BudgetEvalState = { exprNodes: 0, totalNodes: 0, radOps: 0, cancelOps: 0 };
    for (const key of order) {
      evalState.exprNodes = 0;
      const res = evalBudgetAst(nodes.get(key)!.ast, (dep) => values.get(dep) ?? def(dep), evalState);
      if (!Number.isFinite(res.val)) return { ok: false, error: 'Expression evaluates to a non-finite number.' };
      values.set(key, res);
    }
    if (repeatAst) {
      evalState.exprNodes = 0;
      const rr = evalBudgetAst(repeatAst, (dep) => values.get(dep) ?? def(dep), evalState);
      if (!Number.isFinite(rr.val) || rr.val <= 0) return { ok: false, error: 'baseNote.repeat must be finite and positive.' };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Expression exceeds safety budget.' };
  }
}

export const HUB_MAX_BYTES = 2 * 1024 * 1024;    // 2 MiB raw UTF-8
export const HUB_MAX_NOTES = 25_000;
export const HUB_MAX_DEPTH = 16;
export const HUB_MAX_EXPR_LEN = 2_000;
export const ALLOWED_HUB_LICENSES = ['CC0-1.0', 'CC-BY-4.0', 'CC-BY-SA-4.0'] as const;
export type HubLicense = (typeof ALLOWED_HUB_LICENSES)[number];
export type HubModuleKind = 'piece' | 'module' | 'progression' | 'chord' | 'interval' | 'scale';

export interface HubUser {
  id: string;
  handle: string;
  displayName: string;
  role: 'user' | 'trusted' | 'moderator' | 'admin';
  csrfToken: string;
}

export interface HubModuleStats {
  noteCount: number;
  soundingCount: number;
  maxPolyphony: number;
  durationSec: number;
  minHz: number | null;
  maxHz: number | null;
  heavyWarning: boolean;
}

export interface HubHealth {
  ok: boolean;
  service: string;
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
  kind: HubModuleKind;
  title: string;
  description: string;
  authorHandle: string;
  license: HubLicense;
  status: 'published' | 'pending_review' | 'unlisted' | 'removed';
  latestVersion: number;
  sha256: string;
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

export interface SafetyCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  canonicalScore?: InputScore;
  canonicalJson?: string;
  byteLength: number;
  stats?: HubModuleStats;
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

/**
 * Full zero-trust validation + canonical bytecode round-trip re-serialization +
 * acoustic safety probe. Discards every unknown field or unparsed text byte.
 */
export async function runModuleSafetyPreflight(
  rawInput: string | unknown,
  opts: { maxBytes?: number; maxNotes?: number; maxExprLen?: number; canonicalizeExpressions?: boolean } = {},
): Promise<SafetyCheckResult> {
  const maxBytes = opts.maxBytes ?? HUB_MAX_BYTES;
  const maxNotes = opts.maxNotes ?? HUB_MAX_NOTES;
  const maxExprLen = opts.maxExprLen ?? HUB_MAX_EXPR_LEN;
  const canonicalize = opts.canonicalizeExpressions !== false;
  const rawText = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
  const inspected = inspectJsonSafety(rawText, maxBytes, HUB_MAX_DEPTH);
  if (!inspected.ok) {
    return { ok: false, errors: [inspected.error], warnings: [], byteLength: inspected.byteLength };
  }
  const data = inspected.value;
  if (!isInputScore(data)) {
    return { ok: false, errors: ['Module must contain object "baseNote" and array "notes".'], warnings: [], byteLength: inspected.byteLength };
  }
  if (data.notes.length > maxNotes) {
    return { ok: false, errors: [`Too many notes (${data.notes.length} > ${maxNotes}).`], warnings: [], byteLength: inspected.byteLength };
  }

  const errors: string[] = [];
  const warnings: string[] = [];

  const checkExpr = (raw: unknown, label: string): string | undefined => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const str = String(raw).trim();
    if (str.length > maxExprLen) {
      errors.push(`${label}: exceeds ${maxExprLen} characters.`);
      return undefined;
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
  if (typeof data.baseNote.instrument === 'string') {
    const inst = data.baseNote.instrument.trim().toLowerCase();
    if (isForbiddenObjectKey(inst)) {
      errors.push('baseNote.instrument: forbidden instrument name.');
    } else if (SAFE_INSTRUMENT_RE.test(inst)) {
      cleanBase.instrument = inst;
    }
  }
  const baseColor = normalizeSafeRgba(data.baseNote.color);
  if (baseColor) cleanBase.color = baseColor;
  if (typeof data.baseNote.repeat === 'string' && data.baseNote.repeat.trim()) {
    const rep = checkExpr(data.baseNote.repeat, 'baseNote.repeat');
    if (rep) cleanBase.repeat = rep;
  }

  const seenIds = new Set<number>();
  const cleanNotes: ScoreNote[] = [];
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
    const col = normalizeSafeRgba(raw.color);
    if (col) out.color = col;
    if (typeof raw.instrument === 'string') {
      const inst = raw.instrument.trim().toLowerCase();
      if (isForbiddenObjectKey(inst)) {
        errors.push(`[${id}].instrument: forbidden instrument name.`);
      } else if (SAFE_INSTRUMENT_RE.test(inst)) {
        out.instrument = inst;
      }
    }
    if (raw.measure === true) out.measure = true;
    if (typeof raw.timeSignature === 'string' && SAFE_TIMESIG_RE.test(raw.timeSignature.trim())) {
      out.timeSignature = raw.timeSignature.trim();
    }
    if (typeof raw.pan === 'number' && Number.isFinite(raw.pan)) out.pan = Math.max(-1, Math.min(1, Math.round(raw.pan * 1000) / 1000));
    if (typeof raw.brightness === 'number' && Number.isFinite(raw.brightness)) out.brightness = Math.max(0, Math.min(1, Math.round(raw.brightness * 1000) / 1000));
    if (typeof raw.vibrato === 'number' && Number.isFinite(raw.vibrato)) out.vibrato = Math.max(0, Math.min(1, Math.round(raw.vibrato * 1000) / 1000));
    if (typeof raw.articulation === 'string' && /^[a-z-]{1,20}$/.test(raw.articulation)) out.articulation = raw.articulation;
    if (typeof raw.voice === 'string') {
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
  if (typeof data.instrumentRule === 'string' && SAFE_RULE_RE.test(data.instrumentRule.trim())) {
    canonicalScore.instrumentRule = data.instrumentRule.trim();
  }
  const cleanAnchors = sanitizeClientAnchors(data.anchors);
  if (cleanAnchors) canonicalScore.anchors = cleanAnchors;
  const cleanMix = sanitizeClientMix(data.mix);
  if (cleanMix) canonicalScore.mix = cleanMix;

  const keptTopKeys = new Set(['baseNote', 'notes', 'instrumentRule', 'anchors', 'mix']);
  const rawRecord = data as unknown as Record<string, unknown>;
  const strippedTopKeys = Object.keys(rawRecord).filter((k) => !keptTopKeys.has(k) && rawRecord[k] !== undefined);
  if (strippedTopKeys.length > 0) {
    warnings.push(`Non-canonical top-level field(s) omitted for safety: ${strippedTopKeys.join(', ')}.`);
  }

  // Sub-millisecond exact BigInt bit-growth + cycle guard BEFORE Module.evaluateModule() (H2).
  const budgetCheck = checkScoreExactBudget(canonicalScore);
  if (!budgetCheck.ok) {
    return { ok: false, errors: [budgetCheck.error], warnings, byteLength: inspected.byteLength };
  }

  // Evaluate inside an isolated timeout-killed Web Worker in browser environments (H2 defense in depth).
  let events: Array<{ t: number; delta: number }> = [];
  let soundingCount = 0;
  let maxEnd = 0;
  let minHz: number | null = null;
  let maxHz: number | null = null;
  const workerPromise = evaluateScoreInWorker({ mode: 'stats', score: canonicalScore });
  if (workerPromise) {
    const wRes = await workerPromise;
    if (!wRes.ok) {
      return { ok: false, errors: [wRes.error], warnings, byteLength: inspected.byteLength };
    }
    if (wRes.mode === 'stats') {
      errors.push(...wRes.errors);
      warnings.push(...wRes.warnings);
      events = wRes.events;
      soundingCount = wRes.soundingCount;
      maxEnd = wRes.maxEnd;
      minHz = wRes.minHz;
      maxHz = wRes.maxHz;
    }
  } else {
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
  const canonicalJson = JSON.stringify(canonicalScore);
  return {
    ok: true,
    errors: [],
    warnings,
    canonicalScore,
    canonicalJson,
    byteLength: new TextEncoder().encode(canonicalJson).byteLength,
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

function normalizeModuleSummary(item: HubModuleSummary): HubModuleSummary {
  return {
    ...item,
    title: sanitizeSingleLineText(item.title, 120),
    description: sanitizePlainText(item.description, 1000),
    authorHandle: sanitizeSingleLineText(item.authorHandle, 64),
    license: sanitizeSingleLineText(item.license, 32) as HubLicense,
    tags: Array.isArray(item.tags)
      ? item.tags.map((t) => sanitizeSingleLineText(t, 40)).filter(Boolean).slice(0, 20)
      : [],
  };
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
      throw new Error(`Hub response exceeds safety limit (${(maxBytes / 1024 / 1024).toFixed(1)} MiB).`);
    }
  }
  if (!resp.body) {
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new Error(`Hub response exceeds safety limit (${(maxBytes / 1024 / 1024).toFixed(1)} MiB).`);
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
          throw new Error(`Hub response exceeds safety limit (${(maxBytes / 1024 / 1024).toFixed(1)} MiB).`);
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
  if (!base) throw new Error('Community Hub endpoint is not configured yet.');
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
    const resp = await fetch(`${base}${path}`, {
      ...init,
      signal,
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        ...(init.headers || {}),
      },
    });
    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    if (resp.ok && !/\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/.test(contentType)) {
      try { await resp.body?.cancel(); } catch {}
      throw new Error(`Unexpected hub response type (${sanitizeSingleLineText(contentType || 'missing', 64)}); expected application/json.`);
    }
    const text = await readBoundedResponseUtf8(resp, MAX_HUB_RESPONSE_BYTES);
    let json: unknown = null;
    if (text.trim()) {
      const inspected = inspectJsonSafety(text, MAX_HUB_RESPONSE_BYTES, 20);
      if (inspected.ok) {
        json = inspected.value;
      } else if (resp.ok) {
        throw new Error(`Rejected invalid hub JSON response: ${inspected.error}`);
      }
    }
    if (!resp.ok) {
      const rawErr = isRecord(json) && typeof json.error === 'string' ? sanitizeSingleLineText(json.error, 300) : '';
      throw new Error(rawErr || `Hub request failed (${resp.status})`);
    }
    return json as T;
  } finally {
    if (fallbackTimer !== null) clearTimeout(fallbackTimer);
    if (extSignal && onExtAbort) extSignal.removeEventListener('abort', onExtAbort);
  }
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
  getMe: (signal?: AbortSignal) => hubFetch<{ user: HubUser | null }>('/auth/me', {}, signal),
  logout: (csrfToken: string) => hubFetch<{ ok: boolean }>('/auth/logout', {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
  }),
  listModules: async (query: { q?: string; kind?: string; sort?: string; limit?: number; offset?: number } = {}, signal?: AbortSignal) => {
    const sp = new URLSearchParams();
    if (query.q) sp.set('q', query.q);
    if (query.kind && query.kind !== 'all') sp.set('kind', query.kind);
    if (query.sort) sp.set('sort', query.sort);
    if (query.limit) sp.set('limit', String(query.limit));
    if (query.offset) sp.set('offset', String(query.offset));
    const qs = sp.toString();
    const res = await hubFetch<{ items: HubModuleSummary[]; total: number }>(`/modules${qs ? '?' + qs : ''}`, {}, signal);
    const items = isRecord(res) && Array.isArray(res.items)
      ? res.items.filter((it): it is HubModuleSummary => isRecord(it)).map(normalizeModuleSummary)
      : [];
    const total = isRecord(res) && typeof res.total === 'number' && Number.isFinite(res.total) ? res.total : items.length;
    return { items, total };
  },
  getModuleVersion: async (slug: string, version?: number, signal?: AbortSignal) => {
    const safeSlug = assertSlug(slug);
    const vPath = version != null ? `/v/${assertVersion(version)}` : '/latest';
    const meta = await hubFetch<{ module: HubModuleSummary; score: InputScore }>(`/modules/${encodeURIComponent(safeSlug)}${vPath}`, {}, signal);
    if (!isRecord(meta) || !isRecord(meta.module)) {
      throw new Error('Invalid community module response metadata.');
    }
    // Client-side defense in depth: re-verify even signed hub payloads and return the canonical sanitized score.
    const check = await runModuleSafetyPreflight(meta.score, { canonicalizeExpressions: false });
    if (!check.ok || !check.canonicalScore) throw new Error(`Blocked unsafe community module: ${check.errors[0] ?? 'Validation failed.'}`);
    return { module: normalizeModuleSummary(meta.module as HubModuleSummary), score: check.canonicalScore };
  },
  publishModule: (payload: {
    title: string;
    description: string;
    kind: HubModuleKind;
    license: HubLicense;
    tags: string[];
    tuning?: string;
    attestedOriginal: boolean;
    turnstileToken?: string;
    score: InputScore;
  }, csrfToken: string) => hubFetch<{ module: HubModuleSummary }>('/modules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify(payload),
  }),
  toggleStar: async (slug: string, csrfToken: string) => hubFetch<{ starred: boolean; starsCount: number }>(`/modules/${encodeURIComponent(assertSlug(slug))}/star`, {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
  }),
  reportModule: async (slug: string, reason: string, details: string, csrfToken: string) => hubFetch<{ ok: boolean; reportId?: string }>(`/modules/${encodeURIComponent(assertSlug(slug))}/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ reason, details }),
  }),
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
  decideModModule: async (moduleId: string, decision: ModDecision, reason: string, csrfToken: string) => hubFetch<{ ok: boolean; decision: ModDecision }>(`/mod/modules/${encodeURIComponent(assertId(moduleId))}/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ decision, reason }),
  }),
  dismissModReport: async (reportId: string, csrfToken: string) => hubFetch<{ ok: boolean; reportId: string }>(`/mod/reports/${encodeURIComponent(assertId(reportId))}/dismiss`, {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
  }),
};
