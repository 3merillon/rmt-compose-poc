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
const MAX_RAT_DEN = 10_000_000n;
const MAX_MIX_CHANNELS = 32;

const EXPR_FIELDS = ['startTime', 'duration', 'frequency', 'amplitude', 'attack', 'release'] as const;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BIDI_CTRL_RE = /[\u202A-\u202E\u2066-\u2069\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const SAFE_INST_RE = /^[a-z0-9][a-z0-9 _-]{0,47}$/i;
const SAFE_RULE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const SAFE_PRESET_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const SAFE_TIMESIG_RE = /^([1-9]\d?)\/(1|2|4|8|16|32)$/;
const SAFE_ARTIC_RE = /^[a-z-]{1,20}$/;
const ALLOWED_IR_PRESETS = new Set(['chamber', 'studio', 'recital', 'hall', 'cathedral', 'plate', 'algorithmic']);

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
}

export type EdgeValidationResult =
  | { ok: true; canonicalJson: string; byteLength: number; stats: EdgeModuleStats }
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

function bigGcd(a: bigint, b: bigint): bigint {
  let x = bigAbs(a);
  let y = bigAbs(b);
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function bitLen(n: bigint): number {
  const a = bigAbs(n);
  return a === 0n ? 0 : a.toString(2).length;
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

function isApproxLiteralAst(n: AstNode): boolean {
  if (n.t === 'num') return true;
  if (n.t === 'unary' && n.op === '-') return isApproxLiteralAst(n.child);
  if (n.t === 'paren') return isApproxLiteralAst(n.child);
  if (n.t === 'bin' && n.op === '/') {
    const isSignedInt = (x: AstNode): boolean => isIntNumNode(x) || (x.t === 'unary' && x.op === '-' && isIntNumNode(x.child));
    return isSignedInt(n.l) && isSignedInt(n.r);
  }
  return false;
}

function foldCanonicalAst(node: AstNode): AstNode {
  if (node.t === 'num') {
    const raw = normalizeNumRaw(node.raw);
    return { t: 'num', raw, val: Number(raw) };
  }
  if (node.t === 'ref') return node;
  if (node.t === 'unary') {
    const child = foldCanonicalAst(node.child);
    if (node.op === '-' && child.t === 'num' && child.raw === '0') return child;
    return { t: 'unary', op: node.op, child };
  }
  if (node.t === 'paren') {
    const child = foldCanonicalAst(node.child);
    if (child.t === 'num') return child;
    return { t: 'paren', child };
  }
  const l = foldCanonicalAst(node.l);
  const r = foldCanonicalAst(node.r);
  if (node.op === '/' && isIntNumNode(l) && isIntNumNode(r)) {
    const num = BigInt(l.raw);
    const den = BigInt(r.raw);
    if (den > 0n) {
      const g = bigGcd(num, den);
      const rn = (num / g).toString();
      const rd = (den / g).toString();
      if (rd === '1') return { t: 'num', raw: rn, val: Number(rn) };
      return {
        t: 'bin',
        op: '/',
        l: { t: 'num', raw: rn, val: Number(rn) },
        r: { t: 'num', raw: rd, val: Number(rd) },
      };
    }
  }
  return { t: 'bin', op: node.op, l, r };
}

export function canonicalizeExpressionFuelCapped(src: string, budget: Budget): { canonical: string; refs: number[]; ast: AstNode } {
  if (src.length === 0) throw new Error('Empty expression.');
  if (src.length > MAX_EXPR_LEN) throw new Error(`Expression exceeds ${MAX_EXPR_LEN} chars.`);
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
        if (++digits > MAX_NUMBER_DIGITS) throw new Error('Numeric literal too long.');
        i++;
      }
      if (i + 1 < src.length && src.charCodeAt(i) === 46 && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57) {
        i++; // consume '.'
        while (i < src.length && src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) {
          if (++digits > MAX_NUMBER_DIGITS) throw new Error('Numeric literal too long.');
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
  const parseAdd = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    let left = parseMul(d + 1);
    while (peek()?.k === 'op' && ((peek() as { v: string }).v === '+' || (peek() as { v: string }).v === '-')) {
      const op = (next() as { k: 'op'; v: '+' | '-' }).v;
      left = { t: 'bin', op, l: left, r: parseMul(d + 1) };
    }
    return left;
  };
  const parseMul = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    let left = parseUnary(d + 1);
    while (peek()?.k === 'op' && ((peek() as { v: string }).v === '*' || (peek() as { v: string }).v === '/')) {
      const op = (next() as { k: 'op'; v: '*' | '/' }).v;
      left = { t: 'bin', op, l: left, r: parseUnary(d + 1) };
    }
    return left;
  };
  const parseUnary = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const p = peek();
    if (p?.k === 'op' && p.v === '-') { next(); return { t: 'unary', op: '-', child: parseUnary(d + 1) }; }
    return parsePow(d + 1);
  };
  const parsePow = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const base = parsePrimary(d + 1);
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
      if (!isApproxLiteralAst(grp)) throw new Error('"~" can only mark a numeric or fraction literal.');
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

interface Rat { n: bigint; d: bigint }
interface CheckedVal {
  val: number;
  baseBits: number;
  rat: Rat | null;
  approx: boolean;
}

function makeRat(n: bigint, d: bigint): Rat {
  if (d === 0n) throw new Error('Division by zero in expression.');
  const sign = d < 0n ? -1n : 1n;
  const sn = n * sign;
  const sd = d * sign;
  const g = bigGcd(sn, sd);
  const rn = sn / g;
  const rd = sd / g;
  if (bitLen(rn) + bitLen(rd) > MAX_EXACT_BITS) {
    throw new Error(`Expression exceeds exact precision budget (${MAX_EXACT_BITS} bits).`);
  }
  return { n: rn, d: rd };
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

function evalAstChecked(node: AstNode, lookup: (packed: number) => CheckedVal): CheckedVal {
  switch (node.t) {
    case 'num': {
      const rat = decimalToRat(node.raw);
      return { val: node.val, baseBits: Math.max(1, bitLen(rat.n), bitLen(rat.d)), rat, approx: false };
    }
    case 'ref':
      return lookup(node.id * 8 + node.vIdx);
    case 'unary': {
      const c = evalAstChecked(node.child, lookup);
      if (node.op === '~') return { val: c.val, baseBits: 1, rat: null, approx: true };
      return {
        val: -c.val,
        baseBits: c.baseBits,
        rat: c.rat ? { n: -c.rat.n, d: c.rat.d } : null,
        approx: c.approx,
      };
    }
    case 'paren':
      return evalAstChecked(node.child, lookup);
    case 'bin': {
      const l = evalAstChecked(node.l, lookup);
      const r = evalAstChecked(node.r, lookup);
      const approx = l.approx || r.approx;
      if (node.op === '+') {
        const rat = !approx && l.rat && r.rat ? makeRat(l.rat.n * r.rat.d + r.rat.n * l.rat.d, l.rat.d * r.rat.d) : null;
        return {
          val: l.val + r.val,
          baseBits: rat ? Math.max(1, bitLen(rat.n), bitLen(rat.d)) : Math.max(l.baseBits, r.baseBits),
          rat,
          approx,
        };
      }
      if (node.op === '-') {
        const rat = !approx && l.rat && r.rat ? makeRat(l.rat.n * r.rat.d - r.rat.n * l.rat.d, l.rat.d * r.rat.d) : null;
        return {
          val: l.val - r.val,
          baseBits: rat ? Math.max(1, bitLen(rat.n), bitLen(rat.d)) : Math.max(l.baseBits, r.baseBits),
          rat,
          approx,
        };
      }
      if (node.op === '*') {
        const rat = !approx && l.rat && r.rat ? makeRat(l.rat.n * r.rat.n, l.rat.d * r.rat.d) : null;
        return {
          val: l.val * r.val,
          baseBits: rat ? Math.max(1, bitLen(rat.n), bitLen(rat.d)) : Math.max(l.baseBits, r.baseBits),
          rat,
          approx,
        };
      }
      if (node.op === '/') {
        if (r.val === 0) return { val: NaN, baseBits: 1, rat: null, approx: true };
        const rat = !approx && l.rat && r.rat ? makeRat(l.rat.n * r.rat.d, l.rat.d * r.rat.n) : null;
        return {
          val: l.val / r.val,
          baseBits: rat ? Math.max(1, bitLen(rat.n), bitLen(rat.d)) : Math.max(l.baseBits, r.baseBits),
          rat,
          approx,
        };
      }
      // Exponentiation (`^`): bound both float magnitude and exact BigInt bit expansion (H2).
      if (!Number.isFinite(l.val) || !Number.isFinite(r.val) || Math.abs(r.val) > MAX_EXACT_POW_ABS) {
        throw new Error(`Exponent magnitude exceeds safe limit (${MAX_EXACT_POW_ABS}).`);
      }
      const absR = Math.abs(r.val);
      const intQuot = Math.floor(absR);
      if (!approx) {
        if (r.rat && (r.rat.d > MAX_RAT_DEN || bigAbs(r.rat.n) > MAX_RAT_DEN * BigInt(MAX_EXACT_POW_ABS))) {
          throw new Error('Rational exponent exceeds precision budget.');
        }
        const nontrivialBase = l.rat ? (bigAbs(l.rat.n) > 1n || l.rat.d > 1n) : (Math.abs(l.val) !== 0 && Math.abs(l.val) !== 1);
        if (nontrivialBase && intQuot * l.baseBits > MAX_EXACT_BITS) {
          throw new Error(`Exponentiation exceeds exact precision budget (${MAX_EXACT_BITS} bits).`);
        }
      }
      let outVal: number;
      if (l.val < 0) {
        if (r.rat && r.rat.d % 2n === 1n) {
          const sign = bigAbs(r.rat.n) % 2n === 1n ? -1 : 1;
          outVal = sign * Math.pow(-l.val, r.val);
        } else {
          outVal = Math.pow(l.val, r.val);
        }
      } else {
        outVal = Math.pow(l.val, r.val);
      }
      let outRat: Rat | null = null;
      let outBaseBits = l.baseBits;
      if (!approx && l.rat && r.rat && r.rat.d === 1n) {
        const e = r.rat.n;
        if (e === 0n) {
          outRat = { n: 1n, d: 1n };
          outBaseBits = 1;
        } else {
          const ae = bigAbs(e);
          const baseN = e > 0n ? l.rat.n : l.rat.d;
          const baseD = e > 0n ? l.rat.d : l.rat.n;
          if (baseD === 0n) throw new Error('Division by zero in negative power.');
          const pn = baseN ** ae;
          const pd = baseD ** ae;
          outRat = makeRat(pn, pd);
          outBaseBits = Math.max(1, bitLen(outRat.n), bitLen(outRat.d));
        }
      }
      return { val: outVal, baseBits: outBaseBits, rat: outRat, approx: approx || r.rat === null };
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

export function sanitizeMix(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof src.preset === 'string' && SAFE_PRESET_RE.test(src.preset.trim())) out.preset = src.preset.trim();
  if (typeof src.irPreset === 'string' && ALLOWED_IR_PRESETS.has(src.irPreset)) out.irPreset = src.irPreset;
  const rev = clampFinite(src.reverbWet, 0, 1); if (rev !== undefined) out.reverbWet = rev;
  const dt = clampFinite(src.delayTimeSec, 0.01, 2.0); if (dt !== undefined) out.delayTimeSec = dt;
  const df = clampFinite(src.delayFeedback, 0, 0.92); if (df !== undefined) out.delayFeedback = df;
  const dw = clampFinite(src.delayWet, 0, 1); if (dw !== undefined) out.delayWet = dw;
  const tilt = clampFinite(src.masterTiltDb, -6, 6); if (tilt !== undefined) out.masterTiltDb = tilt;
  const glue = clampFinite(src.masterGlue, 0, 1); if (glue !== undefined) out.masterGlue = glue;
  const ceil = clampFinite(src.masterCeilingDb, -6, -0.1); if (ceil !== undefined) out.masterCeilingDb = ceil;
  if (src.channels && typeof src.channels === 'object' && !Array.isArray(src.channels)) {
    const chansOut: Record<string, Record<string, unknown>> = {};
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

export function validateAndCanonicalizeScore(rawJson: string): EdgeValidationResult {
  const parsed = parseSafeJson(rawJson, MAX_UPLOAD_BYTES, MAX_JSON_DEPTH);
  if (!parsed.ok) return parsed;
  const root = parsed.value;
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return { ok: false, error: 'Score root must be a JSON object.' };
  }
  const obj = root as Record<string, unknown>;
  if (!obj.baseNote || typeof obj.baseNote !== 'object' || Array.isArray(obj.baseNote) || !Array.isArray(obj.notes)) {
    return { ok: false, error: 'Score must include object "baseNote" and array "notes".' };
  }
  if (obj.notes.length > MAX_NOTES) {
    return { ok: false, error: `Score exceeds maximum note count (${MAX_NOTES}).` };
  }

  let totalFuel = MAX_TOTAL_FUEL;
  const nodes = new Map<number, { refs: number[]; ast: AstNode }>();
  let repeatAst: AstNode | null = null;
  const compileField = (noteId: number, vIdx: number, raw: unknown, label: string): string | undefined => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'string' && typeof raw !== 'number') throw new Error(`${label} must be a string.`);
    const budget: Budget = { expr: MAX_EXPR_FUEL, total: totalFuel };
    const res = canonicalizeExpressionFuelCapped(String(raw).trim(), budget);
    totalFuel = budget.total;
    nodes.set(noteId * 8 + vIdx, { refs: res.refs, ast: res.ast });
    return res.canonical;
  };

  const baseIn = obj.baseNote as Record<string, unknown>;
  const cleanBase: Record<string, unknown> = {};
  const cleanNotes: Array<Record<string, unknown>> = [];
  const seenIds = new Set<number>();

  try {
    EXPR_FIELDS.forEach((f, idx) => {
      const c = compileField(0, idx, baseIn[f], `baseNote.${f}`);
      if (c !== undefined) cleanBase[f] = c;
    });
    const bc = normalizeColor(baseIn.color);
    if (bc) cleanBase.color = bc;
    if (typeof baseIn.instrument === 'string' && SAFE_INST_RE.test(baseIn.instrument.trim())) {
      cleanBase.instrument = baseIn.instrument.trim().toLowerCase();
    }
    if (typeof baseIn.repeat === 'string' && baseIn.repeat.trim()) {
      const b: Budget = { expr: MAX_EXPR_FUEL, total: totalFuel };
      const rep = canonicalizeExpressionFuelCapped(baseIn.repeat.trim(), b);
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
      const col = normalizeColor(nIn.color);
      if (col) clean.color = col;
      if (typeof nIn.instrument === 'string' && SAFE_INST_RE.test(nIn.instrument.trim())) {
        clean.instrument = nIn.instrument.trim().toLowerCase();
      }
      if (nIn.measure === true) clean.measure = true;
      if (typeof nIn.timeSignature === 'string' && SAFE_TIMESIG_RE.test(nIn.timeSignature.trim())) {
        clean.timeSignature = nIn.timeSignature.trim();
      }
      if (typeof nIn.pan === 'number' && Number.isFinite(nIn.pan)) clean.pan = Math.max(-1, Math.min(1, Math.round(nIn.pan * 1000) / 1000));
      if (typeof nIn.brightness === 'number' && Number.isFinite(nIn.brightness)) clean.brightness = Math.max(0, Math.min(1, Math.round(nIn.brightness * 1000) / 1000));
      if (typeof nIn.vibrato === 'number' && Number.isFinite(nIn.vibrato)) clean.vibrato = Math.max(0, Math.min(1, Math.round(nIn.vibrato * 1000) / 1000));
      if (typeof nIn.articulation === 'string' && SAFE_ARTIC_RE.test(nIn.articulation)) clean.articulation = nIn.articulation;
      if (typeof nIn.voice === 'string') {
        const v = sanitizePlainText(nIn.voice, 32);
        if (v) clean.voice = v;
      }
      cleanNotes.push(clean);
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Expression validation failed.' };
  }

  // Kahn topological sort over all (noteId, varIndex) nodes for strict cycle rejection.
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
  if (order.length !== nodes.size) {
    return { ok: false, error: 'Dependency cycle detected.' };
  }

  const values = new Map<number, CheckedVal>();
  const defaultFor = (packed: number): CheckedVal => {
    const v = packed % 8;
    if (v === 2) return { val: 440, baseBits: 9, rat: { n: 440n, d: 1n }, approx: false };
    if (v === 1 || v === 3) return { val: 1, baseBits: 1, rat: { n: 1n, d: 1n }, approx: false };
    return { val: 0, baseBits: 1, rat: { n: 0n, d: 1n }, approx: false };
  };
  try {
    for (const key of order) {
      const info = nodes.get(key)!;
      const res = evalAstChecked(info.ast, (dep) => values.get(dep) ?? defaultFor(dep));
      if (!Number.isFinite(res.val)) {
        return { ok: false, error: 'Expression evaluates to a non-finite number (Infinity/NaN or exponent overflow).' };
      }
      values.set(key, res);
    }
    if (repeatAst) {
      const rr = evalAstChecked(repeatAst, (dep) => values.get(dep) ?? defaultFor(dep));
      if (!Number.isFinite(rr.val) || rr.val <= 0) {
        return { ok: false, error: 'baseNote.repeat must evaluate to a finite positive interval.' };
      }
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Expression exceeds evaluation budget.' };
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
    if (s + d > durationSec) durationSec = s + d;
    sweep.push({ t: s, d: 1 }, { t: s + d, d: -1 });
  }
  sweep.sort((a, b) => a.t - b.t || a.d - b.d);
  let active = 0;
  let maxPolyphony = 0;
  for (const ev of sweep) {
    active += ev.d;
    if (active > maxPolyphony) maxPolyphony = active;
  }

  const canonicalRoot: Record<string, unknown> = { baseNote: cleanBase, notes: cleanNotes };
  if (typeof obj.instrumentRule === 'string' && SAFE_RULE_RE.test(obj.instrumentRule.trim())) {
    canonicalRoot.instrumentRule = obj.instrumentRule.trim();
  }
  const cleanAnchors = sanitizeAnchors(obj.anchors);
  if (cleanAnchors) canonicalRoot.anchors = cleanAnchors;
  const cleanMix = sanitizeMix(obj.mix);
  if (cleanMix) canonicalRoot.mix = cleanMix;

  const canonicalJson = JSON.stringify(canonicalRoot);
  const byteLength = new TextEncoder().encode(canonicalJson).byteLength;
  return {
    ok: true,
    canonicalJson,
    byteLength,
    stats: {
      noteCount: cleanNotes.length,
      soundingCount,
      maxPolyphony,
      durationSec: Math.round(durationSec * 1000) / 1000,
      minHz: minHz != null ? Math.round(minHz * 100) / 100 : null,
      maxHz: maxHz != null ? Math.round(maxHz * 100) / 100 : null,
      heavyWarning: cleanNotes.length > 5000 || maxPolyphony > 64,
    },
  };
}
