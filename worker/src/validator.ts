/**
 * Zero-trust, fuel-capped server-side RMT Compose module validator & canonical
 * AST re-serializer (runs inside Cloudflare Workers AND Node security tests).
 *
 * Security invariants:
 *   1. Bounded stream decoding rejects bodies exceeding MAX_UPLOAD_BYTES without
 *      buffering attacker-chosen gigabytes into Worker memory.
 *   2. Rejects JSON depth > 16 and forbidden prototype-pollution property names
 *      before and after parsing.
 *   3. Every DSL expression is strictly lexed/parsed against a closed arithmetic +
 *      note-reference grammar under a deterministic per-expression and whole-module
 *      fuel cap, then emitted back as canonical DSL text — raw uploaded strings,
 *      comments, HTML, and unknown JSON properties are physically discarded.
 *   4. Per-variable Kahn topological sort rejects self-references and dependency cycles.
 *   5. Colors are strictly normalized to `rgba(r,g,b,a)`; plain-text metadata is NFC-
 *      normalized with ASCII controls and Unicode bidi override chars stripped.
 *   6. Floating-point acoustic bounds pass checks finite pitch/start/duration values
 *      and computes noteCount, soundingCount, maxPolyphony, durationSec, minHz/maxHz.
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

const EXPR_FIELDS = ['startTime', 'duration', 'frequency', 'amplitude', 'attack', 'release'] as const;
type ExprField = (typeof EXPR_FIELDS)[number];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BIDI_CTRL_RE = /[\u202A-\u202E\u2066-\u2069\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const SAFE_INST_RE = /^[a-z0-9][a-z0-9 _-]{0,47}$/i;
const SAFE_TIMESIG_RE = /^([1-9]\d?)\/(1|2|4|8|16|32)$/;
const SAFE_ARTIC_RE = /^[a-z-]{1,20}$/;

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

function parseSafeJson(raw: string, maxBytes: number): { ok: true; value: unknown } | { ok: false; error: string } {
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
      if (++depth > MAX_JSON_DEPTH) return { ok: false, error: `JSON nesting exceeds depth ${MAX_JSON_DEPTH}.` };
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

type AstNode =
  | { t: 'num'; raw: string; val: number }
  | { t: 'ref'; id: number; prop: string; vIdx: number }
  | { t: 'unary'; op: '-' | '~'; child: AstNode }
  | { t: 'bin'; op: '+' | '-' | '*' | '/' | '^'; l: AstNode; r: AstNode }
  | { t: 'paren'; child: AstNode };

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
    const s = src[i];
    if (s === '+' || s === '-' || s === '*' || s === '/' || s === '^' || s === '~') {
      toks.push({ k: 'op', v: s }); i++; continue;
    }
    if (s === '(') { toks.push({ k: 'lp' }); i++; continue; }
    if (s === ')') { toks.push({ k: 'rp' }); i++; continue; }
    if ((ch >= 48 && ch <= 57) || ch === 46) {
      const start = i;
      let dots = 0;
      let digits = 0;
      while (i < src.length && ((src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) || src.charCodeAt(i) === 46)) {
        if (src.charCodeAt(i) === 46) { if (++dots > 1) throw new Error('Malformed number.'); }
        else if (++digits > MAX_NUMBER_DIGITS) throw new Error('Numeric literal too long.');
        i++;
      }
      if (digits === 0) throw new Error('Invalid decimal literal.');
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
    let left = parsePow(d + 1);
    while (peek()?.k === 'op' && ((peek() as { v: string }).v === '*' || (peek() as { v: string }).v === '/')) {
      const op = (next() as { k: 'op'; v: '*' | '/' }).v;
      left = { t: 'bin', op, l: left, r: parsePow(d + 1) };
    }
    return left;
  };
  const parsePow = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const base = parseUnary(d + 1);
    if (peek()?.k === 'op' && (peek() as { v: string }).v === '^') {
      next();
      return { t: 'bin', op: '^', l: base, r: parsePow(d + 1) };
    }
    return base;
  };
  const parseUnary = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const p = peek();
    if (p?.k === 'op' && p.v === '-') { next(); return { t: 'unary', op: '-', child: parseUnary(d + 1) }; }
    if (p?.k === 'op' && p.v === '+') { next(); return parseUnary(d + 1); }
    if (p?.k === 'op' && p.v === '~') { next(); return { t: 'unary', op: '~', child: parsePrimary(d + 1) }; }
    return parsePrimary(d + 1);
  };
  const parsePrimary = (d: number): AstNode => {
    if (d > MAX_AST_DEPTH) throw new Error('Expression nesting too deep.');
    const p = next();
    if (!p) throw new Error('Unexpected end of expression.');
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

  const ast = parseAdd(0);
  if (pos !== toks.length) throw new Error('Unexpected trailing token.');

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

function normalizeColor(raw: unknown): string | undefined {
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
  const h = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (h) {
    const x = h[1].length === 3 ? h[1].split('').map((c) => c + c).join('') : h[1];
    return `rgba(${parseInt(x.slice(0, 2), 16)},${parseInt(x.slice(2, 4), 16)},${parseInt(x.slice(4, 6), 16)},1)`;
  }
  return undefined;
}

function evalAstApprox(node: AstNode, lookup: (packed: number) => number): number {
  switch (node.t) {
    case 'num': return node.val;
    case 'ref': return lookup(node.id * 8 + node.vIdx);
    case 'unary': return node.op === '-' ? -evalAstApprox(node.child, lookup) : evalAstApprox(node.child, lookup);
    case 'paren': return evalAstApprox(node.child, lookup);
    case 'bin': {
      const l = evalAstApprox(node.l, lookup);
      const r = evalAstApprox(node.r, lookup);
      if (node.op === '+') return l + r;
      if (node.op === '-') return l - r;
      if (node.op === '*') return l * r;
      if (node.op === '/') return r === 0 ? NaN : l / r;
      if (Math.abs(r) > 65536) return NaN;
      return Math.pow(l, r);
    }
  }
}

export function validateAndCanonicalizeScore(rawJson: string): EdgeValidationResult {
  const parsed = parseSafeJson(rawJson, MAX_UPLOAD_BYTES);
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

  // Kahn topological sort over all (noteId, varIndex) nodes for strict cycle rejection + approximate eval.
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

  const values = new Map<number, number>();
  const defaultFor = (packed: number): number => {
    const v = packed % 8;
    if (v === 2) return 440;
    if (v === 1 || v === 3) return 1;
    return 0;
  };
  for (const key of order) {
    const info = nodes.get(key)!;
    const val = evalAstApprox(info.ast, (dep) => values.get(dep) ?? defaultFor(dep));
    if (!Number.isFinite(val)) {
      return { ok: false, error: 'Expression evaluates to a non-finite number (Infinity/NaN or exponent overflow).' };
    }
    values.set(key, val);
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
    const s = values.get(id * 8) ?? 0;
    const d = values.get(id * 8 + 1) ?? 0;
    const f = values.get(id * 8 + 2) ?? 0;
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

  const canonicalJson = JSON.stringify({ baseNote: cleanBase, notes: cleanNotes });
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
