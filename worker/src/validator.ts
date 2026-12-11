/**
 * Zero-trust, fuel-capped server-side RMT Compose module validator & canonical
 * AST re-serializer (runs inside Cloudflare Workers AND Node security tests).
 *
 * Security invariants:
 *   1. Bounded stream decoding rejects bodies exceeding MAX_UPLOAD_BYTES without
 *      buffering attacker-chosen gigabytes into Worker memory.
 *   2. Rejects JSON depth > MAX_JSON_DEPTH and forbidden prototype-pollution keys
 *      before and after parsing.
 *   3. Every DSL expression is strictly lexed/parsed against the exact closed
 *      arithmetic + note-reference grammar of `src/dsl/` under a deterministic
 *      per-expression and whole-module fuel cap, then emitted back as canonical
 *      reduced DSL text — raw uploaded strings, comments, HTML, and unknown JSON
 *      properties are physically discarded.
 *   4. Per-variable Kahn topological sort rejects self-references and cycles.
 *   5. Exact BigInt bit-growth tracking rejects exponential blowup expressions
 *      such as `(10001/10000)^16000` in sub-millisecond time before clients ever
 *      evaluate them with exact arithmetic.
 *   6. Colors (rgb/rgba/hex/hsl/hsla) are strictly normalized to `rgba(r,g,b,a)`;
 *      plain-text metadata is NFC-normalized with controls and bidi overrides stripped;
 *      optional `instrumentRule`, `anchors`, and `mix` are strictly whitelisted and clamped.
 */

import {
  PUBLIC_MAX_SCORE_BYTES,
  PUBLIC_MAX_NOTES,
  PUBLIC_MAX_EXPR_LEN,
  PUBLIC_MAX_EXPR_FUEL,
  PUBLIC_MAX_TOTAL_FUEL,
  PUBLIC_MAX_NUMBER_DIGITS,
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
  ALLOWED_PUBLIC_IR_PRESETS,
  isAllowedPublicInstrument,
  isAllowedPublicArticulation,
  createVoiceSlotMapper,
  sanitizePublicMix,
  analyzePublicScoreEvents,
  derivePublicModuleTitle,
  type PublicEvaluatedNote,
  type PublicModuleKind,
  type PublicTuningLabel,
  type PublicTuningSlug,
} from '../../src/library/hub-policy.ts';

export * from '../../src/library/hub-policy.ts';

export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_NOTES = 25_000;
export const MAX_JSON_DEPTH = 16;
export const MAX_EXPR_LEN = 2_000;
export const MAX_EXPR_FUEL = 1_200;
export const MAX_TOTAL_FUEL = 1_500_000;
export const MAX_AST_DEPTH = 48;
export const MAX_NUMBER_DIGITS = 256;
export const MAX_NOTE_ID = 0xFFFFFF;
export const MAX_EXACT_BITS = 2048;
export const MAX_EXACT_POW_ABS = 1024;
const MAX_RAT_DEN = 4096n;
const MAX_EXACT_TERMS = 16;
const MAX_RAD_DEPTH = 6;
const MAX_RAD_OPS = 64;
const MAX_SMOOTH_EXP = 256;
const MAX_SMOOTH_EXP_DEN_BITS = 64;
const MAX_MIX_CHANNELS = 32;

const EXPR_FIELDS = ['startTime', 'duration', 'frequency', 'amplitude', 'attack', 'release'] as const;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BIDI_CTRL_RE = /[\u202A-\u202E\u2066-\u2069\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const SAFE_INST_RE = /^[a-z0-9][a-z0-9 _-]{0,47}$/i;
const SAFE_RULE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const SAFE_PRESET_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const SAFE_TIMESIG_RE = /^([1-9]\d?)\/(1|2|4|8|16|32)$/;
const SAFE_ARTIC_RE = /^[a-z-]{1,20}$/;
const ALLOWED_IR_PRESETS = new Set<string>(ALLOWED_PUBLIC_IR_PRESETS);
const BOUND_EPS = 1e-9;

const PROP_CANON: Readonly<Record<string, readonly [string, number]>> = Object.freeze({
  t: ['t', 0], s: ['t', 0], start: ['t', 0], startTime: ['t', 0],
  d: ['d', 1], dur: ['d', 1], duration: ['d', 1],
  f: ['f', 2], freq: ['f', 2], frequency: ['f', 2],
  a: ['a', 3], amp: ['a', 3], amplitude: ['a', 3],
  attack: ['attack', 4], atk: ['attack', 4],
  release: ['release', 5], rel: ['release', 5],
});

export interface EdgeModuleStats {
  noteCount: number;
  soundingCount: number;
  maxPolyphony: number;
  durationSec: number;
  minHz: number | null;
  maxHz: number | null;
  heavyWarning: boolean;
  tuningLabel?: PublicTuningLabel;
  ratioSignature?: string | null;
  pitchClassesCents?: number[];
  peakOnsetsPerSec?: number;
}

export interface PublicEdgeModuleStats extends EdgeModuleStats {
  tuningLabel: PublicTuningLabel;
  ratioSignature: string | null;
  pitchClassesCents: number[];
  peakOnsetsPerSec: number;
}

export type PublicEdgeValidationResult =
  | {
      ok: true;
      canonicalJson: string;
      byteLength: number;
      stats: PublicEdgeModuleStats;
      derivedTitle: string;
      tuning: PublicTuningSlug;
      structuralCanonical: string;
      pitchContourCanonical: string;
    }
  | { ok: false; error: string };

export type EdgeValidationResult =
  | {
      ok: true;
      canonicalJson: string;
      byteLength: number;
      stats: EdgeModuleStats;
      derivedTitle?: string;
      tuning?: PublicTuningSlug;
      structuralCanonical?: string;
      pitchContourCanonical?: string;
    }
  | { ok: false; error: string };

export function sanitizePlainText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.normalize('NFC').replace(BIDI_CTRL_RE, '').trim().slice(0, maxLen);
}

/** Stream a ReadableStream<Uint8Array> safely with a strict hard byte limit. */
export async function readBoundedUtf8(stream: ReadableStream<Uint8Array> | null, maxBytes = MAX_UPLOAD_BYTES): Promise<{ ok: true; text: string; byteLength: number } | { ok: false; error: string }> {
  if (!stream) return { ok: false, error: 'Empty request body.' };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel('Body too large').catch(() => {});
        return { ok: false, error: `Payload exceeds maximum size of ${maxBytes} bytes.` };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(merged);
    return { ok: true, text, byteLength: total };
  } catch {
    return { ok: false, error: 'Payload must be valid UTF-8.' };
  }
}

export function parseSafeJson(raw: string, maxBytes: number, maxDepth = MAX_JSON_DEPTH): { ok: true; value: unknown } | { ok: false; error: string } {
  const len = new TextEncoder().encode(raw).byteLength;
  if (len > maxBytes) return { ok: false, error: `Payload exceeds ${maxBytes} bytes.` };
  if (/"(?:__proto__|constructor|prototype)"\s*:/.test(raw)) {
    return { ok: false, error: 'Forbidden property key detected.' };
  }
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === 92) { esc = true; continue; }
      if (c === 34) inStr = false;
      continue;
    }
    if (c === 34) { inStr = true; continue; }
    if (c === 123 || c === 91) {
      if (++depth > maxDepth) return { ok: false, error: `JSON nesting exceeds depth ${maxDepth}.` };
    } else if (c === 125 || c === 93) {
      depth--;
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Malformed JSON payload.' };
  }
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (Array.isArray(cur)) {
      for (const el of cur) stack.push(el);
    } else {
      for (const k of Object.keys(cur)) {
        if (FORBIDDEN_KEYS.has(k)) return { ok: false, error: `Forbidden key "${k}".` };
        stack.push((cur as Record<string, unknown>)[k]);
      }
    }
  }
  return { ok: true, value };
}

type Tok =
  | { k: 'num'; v: string; n: number }
  | { k: 'op'; v: '+' | '-' | '*' | '/' | '^' | '~' }
  | { k: 'lp' }
  | { k: 'rp' }
  | { k: 'ref'; id: number; prop: string; vIdx: number };

interface Budget { expr: number; total: number }

function spend(b: Budget): void {
  if (b.expr <= 0 || b.total <= 0) throw new Error('Expression fuel budget exhausted.');
  b.expr--;
  b.total--;
}

export type AstNode =
  | { t: 'num'; raw: string; val: number }
  | { t: 'ref'; id: number; prop: string; vIdx: number }
  | { t: 'unary'; op: '-' | '~'; child: AstNode }
  | { t: 'bin'; op: '+' | '-' | '*' | '/' | '^'; l: AstNode; r: AstNode }
  | { t: 'paren'; child: AstNode };

function bigAbs(n: bigint): bigint {
  return n < 0n ? -n : n;
}

function smallGcd(a: number, b: number): number {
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
  const rem = Number(x % y);
  return BigInt(smallGcd(Number(y), rem));
}

function bitLen(n: bigint): number {
  const a = bigAbs(n);
  if (a === 0n) return 0;
  if (a <= 0xffffffffn) return 32 - Math.clz32(Number(a));
  if (a <= 0xffffffffffffffffn) return 64 - Math.clz32(Number(a >> 32n));
  return a.toString(2).length;
}

function normalizeNumRaw(raw: string): string {
  const dot = raw.indexOf('.');
  if (dot < 0) return raw.replace(/^0+(?=\d)/, '');
  const intPart = raw.slice(0, dot).replace(/^0+(?=\d)/, '');
  const fracPart = raw.slice(dot + 1).replace(/0+$/, '');
  return fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
}

function isIntNumNode(n: AstNode): n is { t: 'num'; raw: string; val: number } {
  return n.t === 'num' && !n.raw.includes('.');
}

function isPureRationalArithAst(n: AstNode): boolean {
  if (n.t === 'num') return true;
  if (n.t === 'unary' && n.op === '-') return isPureRationalArithAst(n.child);
  if (n.t === 'paren') return isPureRationalArithAst(n.child);
  if (n.t === 'bin' && (n.op === '+' || n.op === '-' || n.op === '*' || n.op === '/')) {
    return isPureRationalArithAst(n.l) && isPureRationalArithAst(n.r);
  }
  return false;
}

function makeReducedFracAst(num: bigint, den: bigint, wrapFrac: boolean): AstNode {
  const g = bigGcd(num, den);
  const rn = (num / g).toString();
  const rd = (den / g).toString();
  if (rd === '1') return { t: 'num', raw: rn, val: Number(rn) };
  const frac: AstNode = {
    t: 'bin',
    op: '/',
    l: { t: 'num', raw: rn, val: Number(rn) },
    r: { t: 'num', raw: rd, val: Number(rd) },
  };
  return wrapFrac ? { t: 'paren', child: frac } : frac;
}

function foldCanonicalAst(node: AstNode, inApprox = false, wrapFrac = false): AstNode {
  if (node.t === 'num') {
    const raw = normalizeNumRaw(node.raw);
    const dot = raw.indexOf('.');
    if (!inApprox && dot >= 0) {
      const fracPart = raw.slice(dot + 1);
      if (fracPart.length <= 18) {
        const den = 10n ** BigInt(fracPart.length);
        const num = BigInt(raw.slice(0, dot) + fracPart);
        return makeReducedFracAst(num, den, wrapFrac);
      }
    }
    return { t: 'num', raw, val: Number(raw) };
  }
  if (node.t === 'ref') return node;
  if (node.t === 'unary') {
    if (node.op === '~') {
      return { t: 'unary', op: '~', child: foldCanonicalAst(node.child, true, true) };
    }
    const child = foldCanonicalAst(node.child, inApprox, true);
    if (node.op === '-' && child.t === 'num' && child.raw === '0') return child;
    if (node.op === '-' && child.t === 'unary' && child.op === '-') return child.child;
    return { t: 'unary', op: node.op, child };
  }
  if (node.t === 'paren') {
    const child = foldCanonicalAst(node.child, inApprox, false);
    if (child.t === 'num' || child.t === 'ref' || child.t === 'paren') return child;
    if (!wrapFrac && child.t === 'bin' && child.op === '/' && isIntNumNode(child.l) && isIntNumNode(child.r)) {
      return child;
    }
    return { t: 'paren', child };
  }
  const wrapLeft = node.op === '*' || node.op === '/' || node.op === '^';
  const wrapRight = node.op === '*' || node.op === '/' || node.op === '^';
  const l = foldCanonicalAst(node.l, inApprox, wrapLeft);
  const r = foldCanonicalAst(node.r, inApprox, wrapRight);
  if (node.op === '*' && isIntNumNode(l) && l.raw === '1') return r;
  if (node.op === '*' && isIntNumNode(r) && r.raw === '1') return l;
  if (node.op === '/' && isIntNumNode(r) && r.raw === '1') return l;
  if (node.op === '/' && isIntNumNode(r)) {
    const den = BigInt(r.raw);
    if (den > 0n) {
      if (isIntNumNode(l)) return makeReducedFracAst(BigInt(l.raw), den, wrapFrac);
      // Normalize left-associated `(x * a) / b` to `x * (reduced a/b)` so `[1].f * 5/4`,
      // `[1].f * 10/8`, `[1].f * (5/4)`, and `[1].f * 1.25` produce one canonical text.
      if (l.t === 'bin' && l.op === '*' && isIntNumNode(l.r)) {
        const num = BigInt(l.r.raw);
        const g = bigGcd(num, den);
        if (num / g === 1n && den / g === 1n) return l.l;
        return { t: 'bin', op: '*', l: l.l, r: makeReducedFracAst(num, den, true) };
      }
    }
  }
  return { t: 'bin', op: node.op, l, r };
}

export function canonicalizeExpressionFuelCapped(
  src: string,
  budget: Budget,
  maxExprLen = MAX_EXPR_LEN,
  maxNumberDigits = MAX_NUMBER_DIGITS,
): { canonical: string; refs: number[]; ast: AstNode } {
  if (src.length === 0) throw new Error('Empty expression.');
  if (src.length > maxExprLen) throw new Error(`Expression exceeds ${maxExprLen} chars.`);
  const toks: Tok[] = [];
  const refs: number[] = [];
  let i = 0;

  while (i < src.length) {
    spend(budget);
    const ch = src.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) { i++; continue; }
    // `#` line comment — matches src/dsl/lexer.ts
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
    // Match src/dsl/lexer.ts exactly: integer digits required before `.`, digits required after `.`.
    if (ch >= 48 && ch <= 57) {
      const start = i;
      let digits = 0;
      while (i < src.length && src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) {
        if (++digits > maxNumberDigits) throw new Error('Numeric literal too long.');
        i++;
      }
      if (i + 1 < src.length && src.charCodeAt(i) === 46 && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57) {
        i++; // consume '.'
        while (i < src.length && src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) {
          if (++digits > maxNumberDigits) throw new Error('Numeric literal too long.');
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
      if (!Number.isInteger(id) || id < 0 || id > MAX_NOTE_ID) throw new Error('Note id out of range.');
      while (i < src.length && src[i] === ' ') i++;
      if (src[i] !== ']' || src[i + 1] !== '.') throw new Error('Malformed note reference.');
      i += 2;
      const ps = i;
      while (i < src.length && /[a-zA-Z]/.test(src[i])) i++;
      const entry = Object.hasOwn(PROP_CANON, src.slice(ps, i)) ? PROP_CANON[src.slice(ps, i)] : undefined;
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
      const entry = Object.hasOwn(PROP_CANON, src.slice(ps, i)) ? PROP_CANON[src.slice(ps, i)] : undefined;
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
  const next = () => { spend(budget); return toks[pos++]; };

  // Precedence matches src/dsl/parser.ts verbatim:
  // additive -> multiplicative -> unary -> power -> primary (`-2^2` === `-(2^2)`).
  // Increment nesting depth `d` only on genuine recursive constructs (unary, power, approx, parens)
  // so up to MAX_AST_DEPTH (48) nested parentheses parse cleanly to match the client check.
  const parseAdd = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    let left = parseMul(d);
    while (peek()?.k === 'op' && ((peek() as { v: string }).v === '+' || (peek() as { v: string }).v === '-')) {
      const op = (next() as { k: 'op'; v: '+' | '-' }).v;
      left = { t: 'bin', op, l: left, r: parseMul(d) };
    }
    return left;
  };
  const parseMul = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    let left = parseUnary(d);
    while (peek()?.k === 'op' && ((peek() as { v: string }).v === '*' || (peek() as { v: string }).v === '/')) {
      const op = (next() as { k: 'op'; v: '*' | '/' }).v;
      left = { t: 'bin', op, l: left, r: parseUnary(d) };
    }
    return left;
  };
  const parseUnary = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const p = peek();
    if (p?.k === 'op' && p.v === '-') { next(); return { t: 'unary', op: '-', child: parseUnary(d + 1) }; }
    return parsePow(d);
  };
  const parsePow = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const base = parsePrimary(d);
    if (peek()?.k === 'op' && (peek() as { v: string }).v === '^') {
      next();
      return { t: 'bin', op: '^', l: base, r: parseUnary(d + 1) };
    }
    return base;
  };
  const parseApprox = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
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
      const isApproxLit = (x: AstNode): boolean =>
        x.t === 'num'
        || (x.t === 'unary' && x.op === '-' && isApproxLit(x.child))
        || (x.t === 'paren' && isApproxLit(x.child))
        || (x.t === 'bin' && x.op === '/' && (isIntNumNode(x.l) || (x.l.t === 'unary' && x.l.op === '-' && isIntNumNode(x.l.child))) && (isIntNumNode(x.r) || (x.r.t === 'unary' && x.r.op === '-' && isIntNumNode(x.r.child))));
      if (!isApproxLit(grp)) throw new Error('"~" can only mark a numeric or fraction literal.');
      return { t: 'unary', op: '~', child: grp };
    }
    throw new Error('Expected numeric literal after "~".');
  };
  const parsePrimary = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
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
  const ast = foldCanonicalAst(parsedAst);

  const emit = (node: AstNode): string => {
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

function hslToRgb(hDeg: number, sPct: number, lPct: number): [number, number, number] {
  const h = ((hDeg % 360) + 360) % 360;
  const s = Math.max(0, Math.min(100, sPct)) / 100;
  const l = Math.max(0, Math.min(100, lPct)) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

export function normalizeColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  const m = s.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i);
  if (m) {
    const r = Math.min(255, Number(m[1]));
    const g = Math.min(255, Number(m[2]));
    const b = Math.min(255, Number(m[3]));
    const a = m[4] != null ? Math.min(1, Math.max(0, Number(m[4]))) : 1;
    return `rgba(${r},${g},${b},${Math.round(a * 1000) / 1000})`;
  }
  const hsl = s.match(/^hsla?\(\s*(-?\d+(?:\.\d+)?)\s*(?:deg)?\s*(?:,|\s)\s*(\d+(?:\.\d+)?)%\s*(?:,|\s)\s*(\d+(?:\.\d+)?)%(?:\s*(?:,|\/)\s*(0|1|0?\.\d+|\d+(?:\.\d+)?)%?)?\s*\)$/i);
  if (hsl) {
    const h = Number(hsl[1]);
    const sat = Number(hsl[2]);
    const lig = Number(hsl[3]);
    let a = 1;
    if (hsl[4] != null) {
      a = Number(hsl[4]);
      if (s.includes('%', s.lastIndexOf(hsl[4]))) a /= 100;
      a = Math.min(1, Math.max(0, a));
    }
    if (Number.isFinite(h) && Number.isFinite(sat) && Number.isFinite(lig) && Number.isFinite(a)) {
      const [r, g, b] = hslToRgb(h, sat, lig);
      return `rgba(${r},${g},${b},${Math.round(a * 1000) / 1000})`;
    }
  }
  const h = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (h) {
    const x = h[1].length === 3 ? h[1].split('').map((c) => c + c).join('') : h[1];
    return `rgba(${parseInt(x.slice(0, 2), 16)},${parseInt(x.slice(2, 4), 16)},${parseInt(x.slice(4, 6), 16)},1)`;
  }
  return undefined;
}

const POW3_20 = 3_486_784_401n;
interface Rat { n: bigint; d: bigint }
interface SmoothInfo { cBits: number; p2: number; p3: number; expDen: bigint }
interface CheckedVal {
  val: number;
  costBits: number;
  rat: Rat | null;
  smooth: SmoothInfo | null | undefined;
  terms: number;
  radDepth: number;
  approx: boolean;
}
interface EvalBudgetState { radOps: number; cancelOps: number; bigGcdBits: number }

function chargeBigGcdCost(state: EvalBudgetState, aBits: number, bBits: number): void {
  const minSide = Math.min(aBits, bBits);
  if (minSide > 53) {
    state.bigGcdBits += minSide;
    if (state.bigGcdBits > PUBLIC_MAX_BIG_GCD_BITS) {
      throw new Error('Expression exceeds exact BigInt cancellation budget.');
    }
  }
}

function checkCostBits(bits: number): void {
  if (!Number.isFinite(bits) || bits > MAX_EXACT_BITS) {
    throw new Error(`Expression exceeds exact precision budget (${MAX_EXACT_BITS} bits).`);
  }
}

function ratToSmooth(rat: Rat): SmoothInfo | null {
  if (rat.n === 0n) return { cBits: 0, p2: 0, p3: 0, expDen: 1n };
  let an = bigAbs(rat.n);
  let ad = rat.d;
  let p2 = 0;
  let p3 = 0;
  while ((an & 0xffffffffn) === 0n) { an >>= 32n; p2 += 32; if (p2 > MAX_SMOOTH_EXP) return null; }
  while ((an & 1n) === 0n) { an >>= 1n; p2++; if (p2 > MAX_SMOOTH_EXP) return null; }
  while ((ad & 0xffffffffn) === 0n) { ad >>= 32n; p2 -= 32; if (p2 < -MAX_SMOOTH_EXP) return null; }
  while ((ad & 1n) === 0n) { ad >>= 1n; p2--; if (p2 < -MAX_SMOOTH_EXP) return null; }
  while (an % POW3_20 === 0n) { an /= POW3_20; p3 += 20; if (p3 > MAX_SMOOTH_EXP) return null; }
  while (an % 3n === 0n) { an /= 3n; p3++; if (p3 > MAX_SMOOTH_EXP) return null; }
  while (ad % POW3_20 === 0n) { ad /= POW3_20; p3 -= 20; if (p3 < -MAX_SMOOTH_EXP) return null; }
  while (ad % 3n === 0n) { ad /= 3n; p3--; if (p3 < -MAX_SMOOTH_EXP) return null; }
  const cBits = (an > 1n ? bitLen(an) : 0) + (ad > 1n ? bitLen(ad) : 0);
  if (cBits <= MAX_SMOOTH_EXP && Math.abs(p2) <= MAX_SMOOTH_EXP && Math.abs(p3) <= MAX_SMOOTH_EXP) {
    return { cBits, p2, p3, expDen: 1n };
  }
  return null;
}

function getSmooth(v: CheckedVal): SmoothInfo | null {
  if (v.smooth !== undefined) return v.smooth;
  v.smooth = v.rat ? ratToSmooth(v.rat) : null;
  return v.smooth;
}

function ratToDouble(rat: Rat, fallback: number): number {
  const nBits = bitLen(rat.n);
  const dBits = bitLen(rat.d);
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

function valFromRat(val: number, rat: Rat): CheckedVal {
  const costBits = Math.max(1, bitLen(rat.n) + bitLen(rat.d));
  checkCostBits(costBits);
  return { val: ratToDouble(rat, val), costBits, rat, smooth: undefined, terms: 1, radDepth: 0, approx: false };
}

function combineExpDen(a: bigint, b: bigint): bigint | null {
  if (a === b) return a;
  const l = (a / bigGcd(a, b)) * b;
  return bitLen(l) <= MAX_SMOOTH_EXP_DEN_BITS ? l : null;
}

function makeApproxVal(val: number): CheckedVal {
  return { val, costBits: 1, rat: null, smooth: null, terms: 1, radDepth: 0, approx: true };
}

function makeRatCheckedNoGcd(rn: bigint, rd: bigint): Rat {
  if (bitLen(rn) + bitLen(rd) > MAX_EXACT_BITS) {
    throw new Error(`Expression exceeds exact precision budget (${MAX_EXACT_BITS} bits).`);
  }
  return { n: rn, d: rd };
}

function mulReducedRats(a: Rat, b: Rat): Rat {
  if (a.n === 0n || b.n === 0n) return { n: 0n, d: 1n };
  const g1 = bigGcd(a.n, b.d);
  const g2 = bigGcd(b.n, a.d);
  return makeRatCheckedNoGcd((a.n / g1) * (b.n / g2), (a.d / g2) * (b.d / g1));
}

function divReducedRats(a: Rat, b: Rat): Rat {
  if (b.n === 0n) throw new Error('Division by zero in expression.');
  if (a.n === 0n) return { n: 0n, d: 1n };
  const sign = b.n < 0n ? -1n : 1n;
  const bn = b.n * sign;
  const bd = b.d * sign;
  const g1 = bigGcd(a.n, bn);
  const g2 = bigGcd(bd, a.d);
  return makeRatCheckedNoGcd((a.n / g1) * (bd / g2), (a.d / g2) * (bn / g1));
}

function makeRat(n: bigint, d: bigint): Rat {
  if (d === 0n) throw new Error('Division by zero in expression.');
  const sign = d < 0n ? -1n : 1n;
  const sn = n * sign;
  const sd = d * sign;
  const g = bigGcd(sn, sd);
  return makeRatCheckedNoGcd(sn / g, sd / g);
}

function decimalToRat(raw: string): Rat {
  const dot = raw.indexOf('.');
  if (dot < 0) return makeRat(BigInt(raw), 1n);
  const intPart = raw.slice(0, dot);
  const fracPart = raw.slice(dot + 1);
  if (fracPart.length > 600) throw new Error('Decimal literal exceeds exact precision budget.');
  const den = 10n ** BigInt(fracPart.length);
  const num = BigInt(intPart + fracPart);
  return makeRat(num, den);
}

function evalAstChecked(node: AstNode, lookup: (packed: number) => CheckedVal, state: EvalBudgetState): CheckedVal {
  switch (node.t) {
    case 'num':
      return valFromRat(node.val, decimalToRat(node.raw));
    case 'ref':
      return lookup(node.id * 8 + node.vIdx);
    case 'unary': {
      const c = evalAstChecked(node.child, lookup, state);
      if (node.op === '~') return makeApproxVal(c.val);
      return { ...c, val: -c.val, rat: c.rat ? { n: -c.rat.n, d: c.rat.d } : null };
    }
    case 'paren':
      return evalAstChecked(node.child, lookup, state);
    case 'bin': {
      const l = evalAstChecked(node.l, lookup, state);
      const r = evalAstChecked(node.r, lookup, state);
      const approx = l.approx || r.approx;
      if (node.op === '+' || node.op === '-') {
        const outVal = node.op === '+' ? l.val + r.val : l.val - r.val;
        if (approx) return makeApproxVal(outVal);
        if (l.rat && r.rat) {
          chargeBigGcdCost(state, l.costBits, r.costBits);
          const num = node.op === '+'
            ? l.rat.n * r.rat.d + r.rat.n * l.rat.d
            : l.rat.n * r.rat.d - r.rat.n * l.rat.d;
          return valFromRat(outVal, makeRat(num, l.rat.d * r.rat.d));
        }
        const mag = Math.abs(l.val) + Math.abs(r.val);
        if (mag > 0 && Math.abs(outVal) < 1e-6 * mag) {
          state.cancelOps += l.terms + r.terms;
          if (state.cancelOps > 24) {
            throw new Error('Expression contains excessive near-cancelling radical sums.');
          }
        }
        const terms = l.terms + r.terms;
        if (terms > MAX_EXACT_TERMS) throw new Error(`Symbolic sum exceeds safe term limit (${MAX_EXACT_TERMS}).`);
        const costBits = l.costBits + r.costBits + 1;
        checkCostBits(costBits);
        return { val: outVal, costBits, rat: null, smooth: null, terms, radDepth: Math.max(l.radDepth, r.radDepth), approx: false };
      }
      if (node.op === '*' || node.op === '/') {
        if (node.op === '/' && r.val === 0) return makeApproxVal(NaN);
        const outVal = node.op === '*' ? l.val * r.val : l.val / r.val;
        if (approx) return makeApproxVal(outVal);
        if (l.rat && r.rat) {
          chargeBigGcdCost(state, l.costBits, r.costBits);
          const rat = node.op === '*'
            ? mulReducedRats(l.rat, r.rat)
            : divReducedRats(l.rat, r.rat);
          return valFromRat(outVal, rat);
        }
        const lSmooth = getSmooth(l);
        const rSmooth = getSmooth(r);
        if (lSmooth && rSmooth) {
          const expDen = combineExpDen(lSmooth.expDen, rSmooth.expDen);
          if (expDen === null) throw new Error('Mixed fractional exponent denominators exceed precision budget.');
          const cBits = lSmooth.cBits + rSmooth.cBits;
          const p2 = node.op === '*' ? lSmooth.p2 + rSmooth.p2 : lSmooth.p2 - rSmooth.p2;
          const p3 = node.op === '*' ? lSmooth.p3 + rSmooth.p3 : lSmooth.p3 - rSmooth.p3;
          if (cBits <= MAX_SMOOTH_EXP && Math.abs(p2) <= MAX_SMOOTH_EXP && Math.abs(p3) <= MAX_SMOOTH_EXP) {
            const costBits = Math.max(1, cBits + Math.ceil(Math.abs(p2)) + Math.ceil(Math.abs(p3) * 1.6));
            return { val: outVal, costBits, rat: null, smooth: { cBits, p2, p3, expDen }, terms: 1, radDepth: Math.max(l.radDepth, r.radDepth), approx: false };
          }
        }
        if (node.op === '/' && r.terms > 1) {
          throw new Error('Division by a multi-term radical sum is not allowed in shared modules.');
        }
        const terms = node.op === '*' ? l.terms * r.terms : l.terms;
        if (node.op === '*' && terms > MAX_EXACT_TERMS) {
          throw new Error(`Symbolic product exceeds safe term limit (${MAX_EXACT_TERMS}).`);
        }
        const sumPenalty = l.terms > 1 && r.terms > 1 ? 2 : 1;
        const costBits = (l.costBits + r.costBits) * sumPenalty;
        checkCostBits(costBits);
        return { val: outVal, costBits, rat: null, smooth: null, terms: Math.min(terms, MAX_EXACT_TERMS), radDepth: Math.max(l.radDepth, r.radDepth), approx: false };
      }
      // Exponentiation (`^`): require a pure constant rational exponent (no note refs, no nested powers, no approx)
      // and enforce all bounds in exact BigInt arithmetic (never floating-point double rounding) to prevent H2 DoS.
      if (!isPureRationalArithAst(node.r) || r.approx || r.rat === null) {
        throw new Error('Exponent must be a constant rational number (e.g. 2, -1, 1/12).');
      }
      const absN = bigAbs(r.rat.n);
      const den = r.rat.d;
      if (den <= 0n || den > MAX_RAT_DEN) {
        throw new Error(`Rational exponent denominator exceeds safe limit (${MAX_RAT_DEN}).`);
      }
      if (absN > BigInt(MAX_EXACT_POW_ABS) * den) {
        throw new Error(`Exponent magnitude exceeds safe limit (${MAX_EXACT_POW_ABS}).`);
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
      if (approx) return makeApproxVal(outVal);
      if (absN === 0n) return valFromRat(1, { n: 1n, d: 1n });
      if (l.rat && den === 1n) {
        const maxSide = BigInt(Math.max(1, bitLen(l.rat.n), bitLen(l.rat.d)));
        if ((bigAbs(l.rat.n) > 1n || l.rat.d > 1n) && absN * maxSide > BigInt(MAX_EXACT_BITS)) {
          throw new Error(`Exponentiation exceeds exact precision budget (${MAX_EXACT_BITS} bits).`);
        }
        const baseN = r.rat.n > 0n ? l.rat.n : l.rat.d;
        const baseD = r.rat.n > 0n ? l.rat.d : l.rat.n;
        if (baseD === 0n) throw new Error('Division by zero in negative power.');
        return valFromRat(outVal, makeRat(baseN ** absN, baseD ** absN));
      }
      const nextRadDepth = den > 1n ? l.radDepth + 1 : l.radDepth;
      if (nextRadDepth > MAX_RAD_DEPTH) {
        throw new Error(`Nested radical depth exceeds safe limit (${MAX_RAD_DEPTH}).`);
      }
      const ceilExpBig = (absN + den - 1n) / den; // exact BigInt ceil(|n|/d), guaranteed in [1, MAX_EXACT_POW_ABS]
      const ceilExp = Number(ceilExpBig);
      const lSmooth = getSmooth(l);
      const isUnitSmooth = lSmooth !== null && lSmooth.cBits === 0;
      if (den > 1n) {
        if (!isUnitSmooth || den > 1200n || absN > 1_200n) {
          if (++state.radOps > MAX_RAD_OPS) {
            throw new Error(`Too many radical root operations in score (max ${MAX_RAD_OPS}).`);
          }
        }
        // Evaluator checks perfect powers via base^|n| before factoring; charge against |n| directly.
        if (!isUnitSmooth && BigInt(Math.max(1, l.costBits)) * absN > BigInt(MAX_EXACT_BITS)) {
          throw new Error(`Fractional power exceeds exact precision budget (${MAX_EXACT_BITS} bits).`);
        }
        if (isUnitSmooth && absN > 16_384n) {
          throw new Error('Fractional power numerator exceeds exact precision budget.');
        }
      }
      if (lSmooth) {
        const g = bigGcd(absN, lSmooth.expDen);
        const expDen = (lSmooth.expDen / g) * den;
        if (bitLen(expDen) > MAX_SMOOTH_EXP_DEN_BITS) {
          throw new Error('Fractional exponent denominator exceeds precision budget.');
        }
        const nextCBitsBig = BigInt(lSmooth.cBits) * (den > 1n ? absN : ceilExpBig);
        if (nextCBitsBig > BigInt(MAX_EXACT_BITS)) {
          throw new Error(`Exponentiation exceeds exact precision budget (${MAX_EXACT_BITS} bits).`);
        }
        const nextCBits = Number(nextCBitsBig);
        const nextP2 = lSmooth.p2 * expNum;
        const nextP3 = lSmooth.p3 * expNum;
        const nextCost = Math.max(1, nextCBits + Math.ceil(Math.abs(nextP2)) + Math.ceil(Math.abs(nextP3) * 1.6));
        checkCostBits(nextCost);
        const nextSmooth = (nextCBits <= MAX_SMOOTH_EXP && Math.abs(nextP2) <= MAX_SMOOTH_EXP && Math.abs(nextP3) <= MAX_SMOOTH_EXP)
          ? { cBits: nextCBits, p2: nextP2, p3: nextP3, expDen }
          : null;
        return { val: outVal, costBits: nextCost, rat: null, smooth: nextSmooth, terms: 1, radDepth: nextRadDepth, approx: false };
      }
      if (l.terms > 1 && ceilExp > 1 && Math.pow(l.terms, Math.min(ceilExp, 10)) > MAX_EXACT_TERMS) {
        throw new Error(`Symbolic power of sum exceeds safe term limit (${MAX_EXACT_TERMS}).`);
      }
      const sumMult = l.terms > 1 && ceilExp > 1 ? 2 : 1;
      const multFactor = den > 1n ? Number(absN) : ceilExp;
      const nextCost = l.costBits * multFactor * sumMult;
      checkCostBits(nextCost);
      const nextTerms = l.terms > 1 && ceilExp > 1 ? Math.min(MAX_EXACT_TERMS, Math.pow(l.terms, ceilExp)) : l.terms;
      return { val: outVal, costBits: nextCost, rat: null, smooth: null, terms: nextTerms, radDepth: nextRadDepth, approx: false };
    }
  }
}

function clampFinite(raw: unknown, lo: number, hi: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.round(Math.max(lo, Math.min(hi, raw)) * 10_000) / 10_000;
}

export function sanitizeAnchors(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['endTimeNoteId', 'landOnNoteId', 'endPitchNoteId'] as const) {
    const v = src[key];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_NOTE_ID) {
      out[key] = v;
    }
  }
  if (typeof src.resolvesToBase === 'boolean') out.resolvesToBase = src.resolvesToBase;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeMix(raw: unknown, publicMode = true): Record<string, unknown> | undefined {
  if (publicMode) return sanitizePublicMix(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof src.preset === 'string' && SAFE_PRESET_RE.test(src.preset.trim())) out.preset = src.preset.trim();
  if (typeof src.irPreset === 'string' && ALLOWED_IR_PRESETS.has(src.irPreset)) out.irPreset = src.irPreset;
  const rev = clampFinite(src.reverbWet, 0, 1); if (rev !== undefined) out.reverbWet = rev;
  const dt = clampFinite(src.delayTimeSec, 0.01, 2.0); if (dt !== undefined) out.delayTimeSec = dt;
  const df = clampFinite(src.delayFeedback, 0, 0.92); if (df !== undefined) out.delayFeedback = df;
  const dw = clampFinite(src.delayWet, 0, 1); if (dw !== undefined) out.delayWet = dw;
  const sym = clampFinite(src.sympatheticAmount, 0, 0.14); if (sym !== undefined) out.sympatheticAmount = sym;
  const tilt = clampFinite(src.masterTiltDb, -6, 6); if (tilt !== undefined) out.masterTiltDb = tilt;
  const glue = clampFinite(src.masterGlue, 0, 1); if (glue !== undefined) out.masterGlue = glue;
  const ceil = clampFinite(src.masterCeilingDb, -6, -0.1); if (ceil !== undefined) out.masterCeilingDb = ceil;
  if (src.channels && typeof src.channels === 'object' && !Array.isArray(src.channels)) {
    const chansOut = Object.create(null) as Record<string, Record<string, unknown>>;
    let count = 0;
    for (const [k, v] of Object.entries(src.channels as Record<string, unknown>)) {
      if (count >= MAX_MIX_CHANNELS) break;
      const key = k.trim().toLowerCase();
      if (!key || FORBIDDEN_KEYS.has(key) || !SAFE_INST_RE.test(key)) continue;
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const c = v as Record<string, unknown>;
      const co: Record<string, unknown> = {};
      const gain = clampFinite(c.gain, 0, 2); if (gain !== undefined) co.gain = gain;
      if (typeof c.mute === 'boolean') co.mute = c.mute;
      if (typeof c.solo === 'boolean') co.solo = c.solo;
      const pan = clampFinite(c.pan, -1, 1); if (pan !== undefined) co.pan = pan;
      const width = clampFinite(c.width, 0, 2); if (width !== undefined) co.width = width;
      const eqL = clampFinite(c.eqLowDb, -12, 12); if (eqL !== undefined) co.eqLowDb = eqL;
      const eqLM = clampFinite(c.eqLowMidDb, -12, 12); if (eqLM !== undefined) co.eqLowMidDb = eqLM;
      const eqHM = clampFinite(c.eqHighMidDb, -12, 12); if (eqHM !== undefined) co.eqHighMidDb = eqHM;
      const eqH = clampFinite(c.eqHighDb, -12, 12); if (eqH !== undefined) co.eqHighDb = eqH;
      const comp = clampFinite(c.compAmount, 0, 1); if (comp !== undefined) co.compAmount = comp;
      const rs = clampFinite(c.reverbSend, 0, 1); if (rs !== undefined) co.reverbSend = rs;
      const ds = clampFinite(c.delaySend, 0, 1); if (ds !== undefined) co.delaySend = ds;
      if (c.purityMode === 'pure' || c.purityMode === 'expressive') co.purityMode = c.purityMode;
      const hc = clampFinite(c.humanizeCents, 0, 15); if (hc !== undefined) co.humanizeCents = hc;
      const hm = clampFinite(c.humanizeMs, 0, 25); if (hm !== undefined) co.humanizeMs = hm;
      const vd = clampFinite(c.vibratoDepthCents, 0, 100); if (vd !== undefined) co.vibratoDepthCents = vd;
      const vr = clampFinite(c.vibratoRateHz, 0.1, 20); if (vr !== undefined) co.vibratoRateHz = vr;
      if (c.engine === 'auto' || c.engine === 'worklet' || c.engine === 'webaudio') co.engine = c.engine;
      if (typeof c.synthPreset === 'string' && SAFE_PRESET_RE.test(c.synthPreset.trim())) co.synthPreset = c.synthPreset.trim();
      if (Object.keys(co).length > 0) {
        chansOut[key] = co;
        count++;
      }
    }
    if (count > 0) out.channels = chansOut;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateAndCanonicalizeScore(
  rawJson: string,
  opts?: { mode?: 'public'; kind?: PublicModuleKind },
): PublicEdgeValidationResult;
export function validateAndCanonicalizeScore(
  rawJson: string,
  opts: { mode: 'permissive'; kind?: PublicModuleKind },
): EdgeValidationResult;
export function validateAndCanonicalizeScore(
  rawJson: string,
  opts?: { mode?: 'public' | 'permissive'; kind?: PublicModuleKind },
): EdgeValidationResult {
  const isPublic = (opts?.mode ?? 'public') === 'public';
  const maxBytes = isPublic ? PUBLIC_MAX_SCORE_BYTES : MAX_UPLOAD_BYTES;
  const maxNotes = isPublic ? PUBLIC_MAX_NOTES : MAX_NOTES;

  const parsed = parseSafeJson(rawJson, maxBytes, MAX_JSON_DEPTH);
  if (!parsed.ok) return parsed;
  const root = parsed.value;
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return { ok: false, error: 'Score root must be a JSON object.' };
  }
  const obj = root as Record<string, unknown>;
  if (!obj.baseNote || typeof obj.baseNote !== 'object' || Array.isArray(obj.baseNote) || !Array.isArray(obj.notes)) {
    return { ok: false, error: 'Score must include object "baseNote" and array "notes".' };
  }
  if (obj.notes.length > maxNotes) {
    return { ok: false, error: `Score exceeds maximum note count (${maxNotes}).` };
  }

  const maxExprLen = isPublic ? PUBLIC_MAX_EXPR_LEN : MAX_EXPR_LEN;
  const maxNumberDigits = isPublic ? PUBLIC_MAX_NUMBER_DIGITS : MAX_NUMBER_DIGITS;
  const maxExprFuel = isPublic ? PUBLIC_MAX_EXPR_FUEL : MAX_EXPR_FUEL;
  let totalFuel = isPublic ? PUBLIC_MAX_TOTAL_FUEL : MAX_TOTAL_FUEL;
  const nodes = new Map<number, { refs: number[]; ast: AstNode }>();
  let repeatAst: AstNode | null = null;
  const compileField = (noteId: number, vIdx: number, raw: unknown, label: string): string | undefined => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'string' && typeof raw !== 'number') throw new Error(`${label} must be a string.`);
    const budget: Budget = { expr: maxExprFuel, total: totalFuel };
    const res = canonicalizeExpressionFuelCapped(String(raw).trim(), budget, maxExprLen, maxNumberDigits);
    totalFuel = budget.total;
    nodes.set(noteId * 8 + vIdx, { refs: res.refs, ast: res.ast });
    return res.canonical;
  };

  const baseIn = obj.baseNote as Record<string, unknown>;
  const cleanBase: Record<string, unknown> = {};
  const cleanNotes: Array<Record<string, unknown>> = [];
  const seenIds = new Set<number>();
  const mapVoiceSlot = createVoiceSlotMapper();

  try {
    EXPR_FIELDS.forEach((f, idx) => {
      const c = compileField(0, idx, baseIn[f], `baseNote.${f}`);
      if (c !== undefined) cleanBase[f] = c;
    });
    const bc = normalizeColor(baseIn.color);
    if (bc) cleanBase.color = bc;
    if (baseIn.instrument !== undefined && baseIn.instrument !== null) {
      if (typeof baseIn.instrument !== 'string') {
        if (isPublic) return { ok: false, error: 'baseNote.instrument must be a string.' };
      } else {
        const inst = baseIn.instrument.trim().toLowerCase();
        if (FORBIDDEN_KEYS.has(inst)) return { ok: false, error: 'Forbidden instrument name.' };
        if (isPublic) {
          if (inst.length > 0) {
            if (!isAllowedPublicInstrument(inst)) {
              return {
                ok: false,
                error: `Unsupported instrument "${sanitizePlainText(baseIn.instrument, 48)}" for public hub; use a built-in instrument.`,
              };
            }
            cleanBase.instrument = inst;
          }
        } else if (SAFE_INST_RE.test(inst)) {
          cleanBase.instrument = inst;
        }
      }
    }
    if (typeof baseIn.repeat === 'string' && baseIn.repeat.trim()) {
      const b: Budget = { expr: maxExprFuel, total: totalFuel };
      const rep = canonicalizeExpressionFuelCapped(baseIn.repeat.trim(), b, maxExprLen);
      totalFuel = b.total;
      repeatAst = rep.ast;
      cleanBase.repeat = rep.canonical;
    }

    for (let i = 0; i < obj.notes.length; i++) {
      const entry = obj.notes[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, error: `notes[${i}] must be an object.` };
      }
      const nIn = entry as Record<string, unknown>;
      const id = Number(nIn.id);
      if (!Number.isInteger(id) || id < 1 || id > MAX_NOTE_ID) {
        return { ok: false, error: `notes[${i}].id must be an integer in 1..${MAX_NOTE_ID}.` };
      }
      if (seenIds.has(id)) return { ok: false, error: `Duplicate note id ${id}.` };
      seenIds.add(id);

      const clean: Record<string, unknown> = { id };
      EXPR_FIELDS.forEach((f, idx) => {
        const c = compileField(id, idx, nIn[f], `[${id}].${f}`);
        if (c !== undefined) clean[f] = c;
      });
      if (isPublic && nIn.measure !== true) {
        if (clean.startTime === undefined || clean.duration === undefined || clean.frequency === undefined) {
          return {
            ok: false,
            error: `Note [${id}] must define startTime, duration, and frequency for public hub publishing.`,
          };
        }
      }
      const col = normalizeColor(nIn.color);
      if (col) clean.color = col;
      if (nIn.instrument !== undefined && nIn.instrument !== null) {
        if (typeof nIn.instrument !== 'string') {
          if (isPublic) return { ok: false, error: `[${id}].instrument must be a string.` };
        } else {
          const inst = nIn.instrument.trim().toLowerCase();
          if (FORBIDDEN_KEYS.has(inst)) return { ok: false, error: 'Forbidden instrument name.' };
          if (isPublic) {
            if (inst.length > 0) {
              if (!isAllowedPublicInstrument(inst)) {
                return {
                  ok: false,
                  error: `Unsupported instrument "${sanitizePlainText(nIn.instrument, 48)}" for public hub; use a built-in instrument.`,
                };
              }
              clean.instrument = inst;
            }
          } else if (SAFE_INST_RE.test(inst)) {
            clean.instrument = inst;
          }
        }
      }
      if (nIn.measure === true) clean.measure = true;
      if (typeof nIn.timeSignature === 'string' && SAFE_TIMESIG_RE.test(nIn.timeSignature.trim())) {
        clean.timeSignature = nIn.timeSignature.trim();
      }
      if (typeof nIn.pan === 'number' && Number.isFinite(nIn.pan)) clean.pan = Math.max(-1, Math.min(1, Math.round(nIn.pan * 1000) / 1000));
      if (typeof nIn.brightness === 'number' && Number.isFinite(nIn.brightness)) clean.brightness = Math.max(0, Math.min(1, Math.round(nIn.brightness * 1000) / 1000));
      if (typeof nIn.vibrato === 'number' && Number.isFinite(nIn.vibrato)) clean.vibrato = Math.max(0, Math.min(1, Math.round(nIn.vibrato * 1000) / 1000));
      if (typeof nIn.articulation === 'string') {
        if (isPublic) {
          const artic = nIn.articulation.trim().toLowerCase();
          if (isAllowedPublicArticulation(artic)) clean.articulation = artic;
        } else if (SAFE_ARTIC_RE.test(nIn.articulation)) {
          clean.articulation = nIn.articulation;
        }
      }
      if (typeof nIn.sustain === 'boolean') clean.sustain = nIn.sustain;
      if (isPublic) {
        const slot = mapVoiceSlot(nIn.voice);
        if (slot) clean.voice = slot;
      } else if (typeof nIn.voice === 'string') {
        const v = sanitizePlainText(nIn.voice, 32);
        if (v) clean.voice = v;
      }
      cleanNotes.push(clean);
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Expression validation failed.' };
  }

  // Resolve inherited interpretation refs ([n].a / [n].attack / [n].release -> baseNote when omitted).
  const resolveDep = (dep: number): number => {
    if (nodes.has(dep)) return dep;
    const vIdx = dep % 8;
    if (vIdx >= 3 && dep >= 8 && nodes.has(vIdx)) return vIdx;
    return dep;
  };

  // Kahn topological sort over all (noteId, varIndex) nodes for strict cycle rejection.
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
  if (order.length !== nodes.size) {
    return { ok: false, error: 'Dependency cycle detected.' };
  }

  const values = new Map<number, CheckedVal>();
  const defaultFor = (packed: number): CheckedVal => {
    const v = packed % 8;
    if (v === 2) return valFromRat(440, { n: 440n, d: 1n });
    if (v === 1 || v === 3) return valFromRat(1, { n: 1n, d: 1n });
    return valFromRat(0, { n: 0n, d: 1n });
  };
  const lookupVal = (rawDep: number): CheckedVal => {
    const dep = resolveDep(rawDep);
    return values.get(dep) ?? defaultFor(dep);
  };
  const FIELD_BOUNDS: ReadonlyArray<readonly [number, number]> = [
    [-3600, 86400], // startTime
    [0, 86400],     // duration
    [0, 100000],    // frequency
    [0, 100],       // amplitude
    [0, 120],       // attack
    [0, 120],       // release
  ];
  const evalState: EvalBudgetState = { radOps: 0, cancelOps: 0, bigGcdBits: 0 };
  let repeatVal: number | undefined;
  try {
    for (const key of order) {
      const info = nodes.get(key)!;
      const res = evalAstChecked(info.ast, lookupVal, evalState);
      if (!Number.isFinite(res.val)) {
        return { ok: false, error: 'Expression evaluates to a non-finite number (Infinity/NaN or exponent overflow).' };
      }
      const vIdx = key % 8;
      const bounds = FIELD_BOUNDS[vIdx];
      if (bounds && (res.val < bounds[0] - BOUND_EPS || res.val > bounds[1] + BOUND_EPS)) {
        return { ok: false, error: `${EXPR_FIELDS[vIdx]} evaluates outside safe acoustic bounds [${bounds[0]}, ${bounds[1]}].` };
      }
      values.set(key, res);
    }
    if (repeatAst) {
      const rr = evalAstChecked(repeatAst, lookupVal, evalState);
      if (isPublic) {
        if (!Number.isFinite(rr.val) || rr.val < PUBLIC_MIN_REPEAT_RATIO - BOUND_EPS || rr.val > PUBLIC_MAX_REPEAT_RATIO + BOUND_EPS) {
          return {
            ok: false,
            error: `baseNote.repeat must evaluate within [${PUBLIC_MIN_REPEAT_RATIO}, ${PUBLIC_MAX_REPEAT_RATIO}] for public hub publishing.`,
          };
        }
      } else if (!Number.isFinite(rr.val) || rr.val < 0.01 || rr.val > 1000) {
        return { ok: false, error: 'baseNote.repeat must evaluate to a finite interval within [0.01, 1000].' };
      }
      repeatVal = rr.val;
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Expression exceeds evaluation budget.' };
  }
  void repeatVal;

  const canonicalRoot: Record<string, unknown> = { baseNote: cleanBase, notes: cleanNotes };
  if (typeof obj.instrumentRule === 'string') {
    const trimmedRule = obj.instrumentRule.trim();
    if (isPublic) {
      if (trimmedRule === 'start-time') canonicalRoot.instrumentRule = 'start-time';
    } else if (SAFE_RULE_RE.test(trimmedRule)) {
      canonicalRoot.instrumentRule = trimmedRule;
    }
  }
  const cleanAnchors = sanitizeAnchors(obj.anchors);
  if (cleanAnchors) canonicalRoot.anchors = cleanAnchors;
  const cleanMix = sanitizeMix(obj.mix, isPublic);
  if (cleanMix) canonicalRoot.mix = cleanMix;

  const canonicalJson = JSON.stringify(canonicalRoot);
  const byteLength = new TextEncoder().encode(canonicalJson).byteLength;
  if (byteLength > maxBytes) {
    return { ok: false, error: `Canonical score exceeds ${maxBytes} bytes.` };
  }

  if (isPublic) {
    const baseT = values.get(0)?.val ?? 0;
    const baseD = values.get(1)?.val ?? 1;
    const baseF = values.get(2)?.val ?? 440;
    const baseA = values.get(3)?.val ?? 1;
    const baseAtk = values.has(4) ? values.get(4)!.val : undefined;
    const baseRel = values.has(5) ? values.get(5)!.val : undefined;

    if (baseT < -BOUND_EPS || baseT > PUBLIC_BASE_MAX_START_SEC + BOUND_EPS) {
      return { ok: false, error: `baseNote.startTime must be within [0, ${PUBLIC_BASE_MAX_START_SEC}] seconds.` };
    }
    if (baseD < PUBLIC_BASE_MIN_DUR_SEC - BOUND_EPS || baseD > PUBLIC_BASE_MAX_DUR_SEC + BOUND_EPS) {
      return { ok: false, error: `baseNote.duration must be within [${PUBLIC_BASE_MIN_DUR_SEC}, ${PUBLIC_BASE_MAX_DUR_SEC}] seconds.` };
    }
    if (baseF < PUBLIC_BASE_MIN_FREQ_HZ - BOUND_EPS || baseF > PUBLIC_BASE_MAX_FREQ_HZ + BOUND_EPS) {
      return { ok: false, error: `baseNote.frequency must be within [${PUBLIC_BASE_MIN_FREQ_HZ}, ${PUBLIC_BASE_MAX_FREQ_HZ}] Hz.` };
    }
    if (baseA < -BOUND_EPS || baseA > PUBLIC_MAX_AMPLITUDE + BOUND_EPS) {
      return { ok: false, error: `baseNote.amplitude must be within [0, ${PUBLIC_MAX_AMPLITUDE}].` };
    }
    if (baseAtk !== undefined && (baseAtk < -BOUND_EPS || baseAtk > PUBLIC_MAX_ATTACK_SHARE + BOUND_EPS)) {
      return { ok: false, error: `baseNote.attack must be within [0, ${PUBLIC_MAX_ATTACK_SHARE}].` };
    }
    if (baseRel !== undefined && (baseRel < -BOUND_EPS || baseRel > PUBLIC_MAX_RELEASE_SHARE + BOUND_EPS)) {
      return { ok: false, error: `baseNote.release must be within [0, ${PUBLIC_MAX_RELEASE_SHARE}].` };
    }

    const publicEvents: PublicEvaluatedNote[] = [];
    for (const n of cleanNotes) {
      const id = n.id as number;
      if (n.measure === true) {
        if (n.startTime !== undefined) {
          const ms = values.get(id * 8)?.val ?? 0;
          if (ms < -BOUND_EPS || ms > PUBLIC_MAX_START_SEC + BOUND_EPS) {
            return { ok: false, error: `Measure [${id}] startTime must be within [0, ${PUBLIC_MAX_START_SEC}] seconds.` };
          }
        }
        if (n.duration !== undefined) {
          const md = values.get(id * 8 + 1)?.val ?? 0;
          if (md < PUBLIC_MIN_NOTE_DUR_SEC - BOUND_EPS || md > PUBLIC_MAX_DURATION_SEC + BOUND_EPS) {
            return { ok: false, error: `Measure [${id}] duration must be within [${PUBLIC_MIN_NOTE_DUR_SEC}, ${PUBLIC_MAX_DURATION_SEC}] seconds.` };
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
    if (!analyzed.ok) return analyzed;
    const { analysis } = analyzed;
    const derivedTitle = derivePublicModuleTitle(opts?.kind ?? 'module', analysis);

    return {
      ok: true,
      canonicalJson,
      byteLength,
      derivedTitle,
      tuning: analysis.tuningSlug,
      structuralCanonical: analysis.structuralCanonical,
      pitchContourCanonical: analysis.pitchContourCanonical,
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

  const sweep: Array<{ t: number; d: number }> = [];
  let soundingCount = 0;
  let durationSec = 0;
  let minHz: number | null = null;
  let maxHz: number | null = null;
  for (const n of cleanNotes) {
    if (n.measure === true) continue;
    const id = n.id as number;
    if (n.startTime === undefined || n.duration === undefined || n.frequency === undefined) continue;
    const s = values.get(id * 8)?.val ?? 0;
    const d = values.get(id * 8 + 1)?.val ?? 0;
    const f = values.get(id * 8 + 2)?.val ?? 0;
    if (d <= 0 || f <= 0) continue;
    soundingCount++;
    if (minHz === null || f < minHz) minHz = f;
    if (maxHz === null || f > maxHz) maxHz = f;
    const end = s + d;
    if (!Number.isFinite(end)) continue;
    if (end > durationSec) durationSec = end;
    sweep.push({ t: s, d: 1 }, { t: end, d: -1 });
  }
  sweep.sort((a, b) => a.t - b.t || a.d - b.d);
  let active = 0;
  let maxPolyphony = 0;
  for (const ev of sweep) {
    active += ev.d;
    if (active > maxPolyphony) maxPolyphony = active;
  }

  return {
    ok: true,
    canonicalJson,
    byteLength,
    stats: {
      noteCount: cleanNotes.length,
      soundingCount,
      maxPolyphony,
      durationSec: Number.isFinite(durationSec * 1000) ? Math.round(durationSec * 1000) / 1000 : 0,
      minHz: minHz != null && Number.isFinite(minHz * 100) ? Math.round(minHz * 100) / 100 : null,
      maxHz: maxHz != null && Number.isFinite(maxHz * 100) ? Math.round(maxHz * 100) / 100 : null,
      heavyWarning: cleanNotes.length > 5000 || maxPolyphony > 64,
    },
  };
}
