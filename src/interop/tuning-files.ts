/**
 * Microtonal tuning table interoperability (pure, zero DOM dependencies):
 *   - Scala `.scl` import & export (exact integer ratios preserved verbatim!)
 *   - Scala `.kbm` keyboard mapping export
 *   - AnaMark `.tun` v2 export (128 exact key cent offsets)
 *   - MIDI Tuning Standard (MTS) Single-Program Bulk Tuning Dump `.syx` export
 */
import type { Module } from '../module.ts';
import type { InputScore, ScoreNote } from '../model-types.ts';
import { isMeasureNote } from '../note.ts';
import * as X from '../value/exact.ts';

export interface ParsedScalaScale {
  description: string;
  count: number;
  steps: Array<{ raw: string; expr: string; cents: number }>;
  periodExpr: string;
  periodCents: number;
}

const MAX_RATIO_DIGITS = 256;
const SCALA_CENTS_RE = /^[+-]?(?:\d+\.\d*|\.\d+)$/;

export function parseScalaScl(text: string): ParsedScalaScale {
  const nonComment = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => !l.startsWith('!'));
  if (nonComment.length < 2) throw new Error('Invalid Scala .scl file (missing description or note count).');
  const description = nonComment[0];
  const countLine = nonComment[1];
  if (!/^\d+$/.test(countLine)) {
    throw new Error(`Invalid Scala step count: "${countLine}".`);
  }
  const count = Number(countLine);
  if (!Number.isInteger(count) || count < 0 || count > 512) {
    throw new Error(`Invalid Scala step count: "${countLine}".`);
  }
  const pitchLines = nonComment.slice(2).filter((l) => l.length > 0);
  if (pitchLines.length < count) {
    throw new Error(`Invalid Scala .scl file: expected ${count} pitch step(s), found ${pitchLines.length}.`);
  }
  const steps: ParsedScalaScale['steps'] = [];
  for (let i = 0; i < count; i++) {
    const token = pitchLines[i].split(/\s+/)[0];
    if (token.includes('.')) {
      if (!SCALA_CENTS_RE.test(token)) {
        throw new Error(`Invalid cents value "${token}" on line ${i + 3}.`);
      }
      const c = Number(token);
      if (!Number.isFinite(c) || Math.abs(c) > 120_000) {
        throw new Error(`Invalid cents value "${token}" on line ${i + 3}.`);
      }
      const scaled = Math.round(c * 1000);
      const expr = `2^(${scaled}/1200000)`;
      steps.push({ raw: token, expr, cents: c });
    } else if (token.includes('/')) {
      const parts = token.split('/');
      if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) {
        throw new Error(`Invalid ratio "${token}" on Scala step line ${i + 3} (expected positive integers like 3/2).`);
      }
      if (parts[0].length > MAX_RATIO_DIGITS || parts[1].length > MAX_RATIO_DIGITS) {
        throw new Error(`Ratio "${token.slice(0, 32)}…" on Scala step line ${i + 3} exceeds ${MAX_RATIO_DIGITS} digits.`);
      }
      let n: bigint;
      let d: bigint;
      try {
        n = BigInt(parts[0]);
        d = BigInt(parts[1]);
      } catch {
        throw new Error(`Invalid ratio "${token}" on Scala step line ${i + 3}.`);
      }
      if (n <= 0n || d <= 0n) throw new Error(`Invalid ratio "${token}" on line ${i + 3}.`);
      const cents = 1200 * Math.log2(Number(n) / Number(d));
      if (!Number.isFinite(cents)) throw new Error(`Ratio "${token}" on line ${i + 3} is out of representable range.`);
      steps.push({ raw: `${n}/${d}`, expr: `(${n}/${d})`, cents });
    } else {
      if (!/^\d+$/.test(token)) {
        throw new Error(`Invalid integer pitch "${token}" on Scala step line ${i + 3} (expected cents with a decimal point, a/b ratio, or positive integer).`);
      }
      if (token.length > MAX_RATIO_DIGITS) {
        throw new Error(`Integer ratio "${token.slice(0, 32)}…" on Scala step line ${i + 3} exceeds ${MAX_RATIO_DIGITS} digits.`);
      }
      const n = BigInt(token);
      if (n <= 0n) throw new Error(`Invalid integer ratio "${token}" on line ${i + 3}.`);
      const cents = 1200 * Math.log2(Number(n));
      if (!Number.isFinite(cents)) throw new Error(`Integer ratio "${token}" on line ${i + 3} is out of representable range.`);
      steps.push({ raw: `${n}/1`, expr: `${n}`, cents });
    }
  }
  const period = steps[steps.length - 1] ?? { expr: '2', cents: 1200 };
  return { description, count: steps.length, steps, periodExpr: period.expr, periodCents: period.cents };
}

/** Convert a parsed Scala `.scl` scale into an RMT scale-system module tile. */
export function scalaToRmtScore(scale: ParsedScalaScale, baseHz = 263): InputScore {
  const notes: ScoreNote[] = [
    { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f', color: 'rgba(128,128,128,0.82)' },
  ];
  scale.steps.forEach((st, idx) => {
    const hue = Math.round((st.cents / Math.max(120, scale.periodCents)) * 300);
    notes.push({
      id: idx + 2,
      startTime: `[${idx + 1}].t + [${idx + 1}].d`,
      duration: 'base.d',
      frequency: `${st.expr} * base.f`,
      color: hslToRgba(hue, 72, 56, 0.8),
    });
  });
  return {
    baseNote: { frequency: String(baseHz), startTime: '0', duration: '1/2' },
    notes,
    meta: {
      title: scale.description.slice(0, 80) || 'Scala Scale',
      tuning: `${scale.count}-note Scala`,
      tags: ['scala', 'scale-system'],
    },
  };
}

function hslToRgba(h: number, s: number, l: number, a: number): string {
  h = Number.isFinite(h) ? ((h % 360) + 360) % 360 : 0;
  const sn = s / 100;
  const ln = l / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = ln - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return `rgba(${Math.round((r + m) * 255)},${Math.round((g + m) * 255)},${Math.round((b + m) * 255)},${a})`;
}

export interface ExtractedPitchClass {
  line: string;    // Scala entry: "3/2" or "700.000000"
  cents: number;   // in (0, periodCents]
}

const gcdB = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b !== 0n) { const t = a % b; a = b; b = t; }
  return a || 1n;
};

export function extractUniquePitchClasses(mod: Module, period = 2): { classes: ExtractedPitchClass[]; baseHz: number } {
  mod.evaluateModule();
  const baseExact = mod.baseNote.getExactVariable('frequency');
  const baseHz = Math.max(16, X.toNumber(baseExact, 263));
  const periodCents = 1200 * Math.log2(period);
  const byKey = new Map<string, ExtractedPitchClass>();

  for (const key of Object.keys(mod.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const n = mod.notes[id];
    if (isMeasureNote(n) || !n.hasExpression('frequency')) continue;
    const ev = n.getExactVariable('frequency');
    if (!ev) continue;
    const hz = X.toNumber(ev, NaN);
    if (!Number.isFinite(hz) || hz <= 0) continue;
    const rel = baseExact && !X.isZero(baseExact) ? X.div(ev, baseExact) : null;

    if (period === 2 && rel && X.isRational(rel) && rel.n > 0n && rel.d > 0n) {
      let num = rel.n;
      let den = rel.d;
      while (num >= den * 2n) den *= 2n;
      while (num < den) num *= 2n;
      const g = gcdB(num, den);
      num /= g; den /= g;
      if (num === den) continue; // 1/1 is implicit in Scala
      const line = `${num}/${den}`;
      const ratioNum = Number(num) / Number(den);
      const cents = Number.isFinite(ratioNum) && ratioNum > 0
        ? 1200 * Math.log2(ratioNum)
        : ((1200 * Math.log2(hz / baseHz)) % periodCents + periodCents) % periodCents;
      byKey.set(line, { line, cents });
    } else {
      let cents = ((1200 * Math.log2(hz / baseHz)) % periodCents + periodCents) % periodCents;
      if (cents < 0.0005 || Math.abs(cents - periodCents) < 0.0005) continue;
      const bucket = cents.toFixed(4);
      byKey.set(bucket, { line: cents.toFixed(6), cents });
    }
  }

  const classes = [...byKey.values()].sort((a, b) => a.cents - b.cents);
  classes.push({ line: period === 2 ? '2/1' : periodCents.toFixed(6), cents: periodCents });
  return { classes, baseHz };
}

export function exportScalaScl(mod: Module, title = 'RMT Compose Scale'): { scl: string; kbm: string; stepCount: number } {
  const { classes, baseHz } = extractUniquePitchClasses(mod, 2);
  const safeTitle = title.replace(/[\r\n!]+/g, ' ').trim() || 'RMT Compose Scale';
  const scl = [
    `! ${safeTitle.replace(/\s+/g, '_').toLowerCase()}.scl`,
    `! Exported with exact ratios by RMT Compose v3`,
    safeTitle,
    ` ${classes.length}`,
    '!',
    ...classes.map((c) => ` ${c.line}`),
    '',
  ].join('\n');

  const refKey = Math.max(0, Math.min(127, Math.round(69 + 12 * Math.log2(baseHz / 440))));
  const kbm = [
    `! Keyboard mapping for ${safeTitle}`,
    String(classes.length),
    '0',
    '127',
    String(refKey),
    String(refKey),
    baseHz.toFixed(6),
    String(classes.length),
    ...classes.map((_, i) => String(i)),
    '',
  ].join('\n');

  return { scl, kbm, stepCount: classes.length };
}

export function exportAnaMarkTun(mod: Module, title = 'RMT Compose Tuning'): string {
  const { classes, baseHz } = extractUniquePitchClasses(mod, 2);
  const periodCents = classes[classes.length - 1]?.cents ?? 1200;
  const degreeCents = [0, ...classes.slice(0, -1).map((c) => c.cents)];
  const n = degreeCents.length;
  const refKey = Math.max(0, Math.min(127, Math.round(69 + 12 * Math.log2(baseHz / 440))));
  const baseCentsFromCMinus1 = 1200 * Math.log2(baseHz / 8.175798915643707);

  const lines = [
    '; AnaMark TUN v2.00 exported by RMT Compose v3',
    '[Scale Begin]',
    'Format= "AnaMark-TUN"',
    'FormatVersion= 200',
    `FormatSpecs= "http://www.mark-henning.de/eternity/tuningspecs.html"`,
    '[Info]',
    `Name= "${title.replace(/[\r\n]+/g, ' ').replace(/"/g, "'")}"`,
    'ID= "rmt-compose-v3"',
    '[Exact Tuning]',
  ];
  for (let k = 0; k < 128; k++) {
    const rel = k - refKey;
    const oct = Math.floor(rel / n);
    const deg = ((rel % n) + n) % n;
    const cents = baseCentsFromCMinus1 + oct * periodCents + degreeCents[deg];
    lines.push(`note ${k}= ${cents.toFixed(6)}`);
  }
  lines.push('[Scale End]', '');
  return lines.join('\r\n');
}

/** MIDI Tuning Standard (MTS) Bulk Tuning Dump (408-byte Universal Non-Real-Time SysEx). */
export function exportMtsSysex(mod: Module, title = 'RMT Compose', program = 0): Uint8Array {
  const { classes, baseHz } = extractUniquePitchClasses(mod, 2);
  const periodCents = classes[classes.length - 1]?.cents ?? 1200;
  const degreeCents = [0, ...classes.slice(0, -1).map((c) => c.cents)];
  const n = degreeCents.length;
  const refKey = Math.max(0, Math.min(127, Math.round(69 + 12 * Math.log2(baseHz / 440))));
  const baseMidi = 69 + 12 * Math.log2(baseHz / 440);

  const out = new Uint8Array(408);
  out[0] = 0xF0;
  out[1] = 0x7E; // Non-real-time
  out[2] = 0x7F; // All devices
  out[3] = 0x08; // MIDI Tuning Standard
  out[4] = 0x01; // Bulk Tuning Dump
  out[5] = program & 0x7F;
  const asciiName = title.replace(/[^\x20-\x7E]/g, ' ').slice(0, 16).padEnd(16, ' ');
  for (let i = 0; i < 16; i++) out[6 + i] = asciiName.charCodeAt(i);

  let pos = 22;
  for (let k = 0; k < 128; k++) {
    const rel = k - refKey;
    const oct = Math.floor(rel / n);
    const deg = ((rel % n) + n) % n;
    const midiFloat = Math.max(0, Math.min(127.9999, baseMidi + (oct * periodCents + degreeCents[deg]) / 100));
    const semi = Math.floor(midiFloat) & 0x7F;
    const frac14 = Math.min(16383, Math.round((midiFloat - semi) * 16384));
    out[pos++] = semi;
    out[pos++] = (frac14 >> 7) & 0x7F;
    out[pos++] = frac14 & 0x7F;
  }
  let xsum = 0;
  for (let i = 1; i <= 405; i++) xsum ^= out[i];
  out[406] = xsum & 0x7F;
  out[407] = 0xF7;
  return out;
}
