/**
 * Smart Standard MIDI File (Type 0 / Type 1 + MPE pitch-bend) parser and
 * relational RMT Compose interpreter (pure, zero DOM dependencies).
 *
 * Modes:
 *   - 'adaptive-ji': segments polyphonic input into harmonic onset slices,
 *     estimates chord roots, and resolves each tone to pure 5-limit, 7-limit,
 *     or 11-limit ratios minimizing combined harmonic complexity (Tenney height)
 *     while linking chord tones to their slice root and linking monophonic lines.
 *   - 'tet-12': expresses every interval as exact irrational `2^(k/12)` links.
 *   - 'mpe-rational': preserves incoming microtonal pitch-bend curves via bounded
 *     continued-fraction search within `toleranceCents`, falling back to `~`.
 */
import type { InputScore, ScoreNote } from '../model-types.ts';
import type { AuditionNote } from '../library/audition.ts';
import { bestRationalApprox } from '../editor/score-transforms.ts';

export type MidiPitchMode = 'adaptive-ji' | 'tet-12' | 'mpe-rational';
export type MidiPrimeLimit = 5 | 7 | 11;
export type MidiRhythmGrid = 'exact' | '16' | '32' | 'tuplets';

export interface ParsedMidiNote {
  track: number;
  channel: number;
  key: number;
  bendSemitones: number;
  velocity: number;
  startTick: number;
  endTick: number;
  startSec: number;
  endSec: number;
  program: number;
  inMpeZone?: boolean;
}

export interface ParsedMidiTrackInfo {
  index: number;
  name: string;
  noteCount: number;
  program: number;
  instrument: string;
}

export interface ParsedMidiFile {
  format: number;
  ppq: number;
  bpm: number;
  timeSigNum: number;
  timeSigDen: number;
  tracks: ParsedMidiTrackInfo[];
  notes: ParsedMidiNote[];
  tempos: Array<{ tick: number; usPerQuarter: number }>;
  smpteTicksPerSec?: number;
  sequenceName?: string;
  isMpe?: boolean;
  mpeMemberChannels?: number[];
  ch9HasBend?: boolean;
}

export interface MidiInterpretOptions {
  pitchMode?: MidiPitchMode;
  primeLimit?: MidiPrimeLimit;
  tonicAnchored?: boolean;
  toleranceCents?: number;
  rhythmGrid?: MidiRhythmGrid;
  preserveHumanTiming?: boolean;
  tonicMidi?: number | null;
  a4Hz?: number;
  selectedTracks?: number[];
  maxNotes?: number;
}

export interface MidiInterpretResult {
  score: InputScore;
  rawAudition: AuditionNote[];
  interpretedAudition: AuditionNote[];
  stats: {
    bpm: number;
    timeSignature: string;
    tonicMidi: number;
    tonicHz: number;
    noteCount: number;
    trackCount: number;
    maxCentShift: number;
    medianCentShift: number;
    exactPercent: number;
  };
}

function gmProgramToInstrument(program: number): string {
  if (program <= 3) return 'piano';
  if (program <= 7) return 'fm-epiano';
  if (program <= 15) return 'vibraphone';
  if (program <= 19) return 'organ';
  if (program <= 23) return 'harmonium';
  if (program <= 31) return 'studio-plucked-wg';
  if (program <= 39) return 'studio-plucked-wg';
  if (program <= 51) return 'violin';
  if (program <= 79) return 'harmonium-soft';
  if (program <= 87) return 'studio-va-lead';
  return 'studio-tz-fm';
}

const VOICE_PALETTE = [
  'rgba(242,167,27,0.78)',
  'rgba(63,185,80,0.78)',
  'rgba(74,144,226,0.78)',
  'rgba(155,109,255,0.78)',
  'rgba(219,104,209,0.78)',
  'rgba(45,212,191,0.78)',
  'rgba(240,113,120,0.78)',
];

function readVlq(bytes: Uint8Array, ref: { pos: number }, end: number): number {
  let val = 0;
  for (let i = 0; i < 4 && ref.pos < end; i++) {
    const b = bytes[ref.pos++];
    val = (val << 7) | (b & 0x7F);
    if ((b & 0x80) === 0) break;
  }
  return val >>> 0;
}

const MAX_PARSED_NOTES = 100_000;
const MAX_PARSED_TEMPOS = 50_000;

export function parseMidiBytes(bytes: Uint8Array): ParsedMidiFile {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 14 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'MThd') {
    throw new Error('Not a valid Standard MIDI File (missing MThd header).');
  }
  const headerLen = view.getUint32(4, false);
  if (headerLen < 6 || 8 + headerLen > bytes.byteLength) {
    throw new Error(`Invalid Standard MIDI File header length (${headerLen}).`);
  }
  const format = view.getUint16(8, false);
  if (format !== 0 && format !== 1) {
    throw new Error(`Unsupported Standard MIDI File format ${format} (only Format 0 and 1 are supported).`);
  }
  const numTracks = view.getUint16(10, false);
  const division = view.getUint16(12, false);
  let ppq: number;
  let smpteTicksPerSec: number | undefined;
  if ((division & 0x8000) !== 0) {
    // SMPTE timecode header: upper signed byte is negated frame rate (-24, -25, -29 => 29.97, -30).
    const rawSigned = ((division >> 8) & 0xFF) - 256;
    const absFps = Math.abs(rawSigned);
    const fps = absFps === 29 ? 30_000 / 1001 : Math.max(1, absFps);
    const ticksPerFrame = Math.max(1, division & 0xFF);
    smpteTicksPerSec = fps * ticksPerFrame;
    ppq = Math.max(1, Math.round(smpteTicksPerSec / 2)); // equivalent ticks per beat at 120 BPM
  } else {
    ppq = Math.max(1, division);
  }

  let ch9HasBend = false;
  let sequenceName: string | undefined;
  const mpeMemberSet = new Set<number>();
  let t0LowerZoneCount = 0;
  let t0UpperZoneCount = 0;
  const t0BendRangeSemi = new Float64Array(16).fill(2);
  const t0BendRangeCents = new Float64Array(16);
  const t0BendRangeOverridden = new Uint8Array(16);
  let capturedTrack0Defaults = false;
  let pendingNotes = 0;
  let pos = 8 + headerLen;
  const tempos: Array<{ tick: number; usPerQuarter: number }> = [{ tick: 0, usPerQuarter: 500_000 }];
  let timeSigNum = 4;
  let timeSigDen = 4;
  let sawTimeSig = false;
  const tracks: ParsedMidiTrackInfo[] = [];
  const rawNotes: ParsedMidiNote[] = [];
  const decoder = new TextDecoder();

  for (let t = 0; t < numTracks && pos + 8 <= bytes.byteLength; t++) {
    const tag = String.fromCharCode(...bytes.subarray(pos, pos + 4));
    const len = view.getUint32(pos + 4, false);
    const start = pos + 8;
    const end = Math.min(bytes.byteLength, start + len);
    pos = end;
    if (tag !== 'MTrk') continue;

    const ref = { pos: start };
    let tick = 0;
    let runningStatus = 0;
    let trackName = `Track ${t + 1}`;
    let firstProgram = 0;
    let sawProgram = false;
    // O(1) deferred index of notes opened on the current tick per channel for same-tick pitch-bend binding.
    const openedAtTick: Array<{ tick: number; dirty: boolean; notes: ParsedMidiNote[] }> =
      Array.from({ length: 16 }, () => ({ tick: -1, dirty: false, notes: [] }));
    const chProgram = new Uint8Array(16);
    const chBend = new Float64Array(16); // normalized [-1..1]
    let lowerZoneCount = format === 1 && capturedTrack0Defaults ? t0LowerZoneCount : 0;
    let upperZoneCount = format === 1 && capturedTrack0Defaults ? t0UpperZoneCount : 0;
    const chBendRangeSemi = format === 1 && capturedTrack0Defaults ? Float64Array.from(t0BendRangeSemi) : new Float64Array(16).fill(2);
    const chBendRangeCents = format === 1 && capturedTrack0Defaults ? Float64Array.from(t0BendRangeCents) : new Float64Array(16);
    const chBendRangeOverridden = format === 1 && capturedTrack0Defaults ? Uint8Array.from(t0BendRangeOverridden) : new Uint8Array(16);
    const chRpnMsb = new Int16Array(16).fill(127);
    const chRpnLsb = new Int16Array(16).fill(127);
    const chSustain = new Uint8Array(16);
    const active = new Map<string, ParsedMidiNote[]>();
    const sustained = new Map<number, ParsedMidiNote[]>();
    let trackNotes = 0;

    const isLowerMember = (c: number) => lowerZoneCount > 0 && c >= 1 && c <= lowerZoneCount;
    const isUpperMember = (c: number) => upperZoneCount > 0 && c >= 15 - upperZoneCount && c <= 14;
    const isMpeMember = (c: number) => isLowerMember(c) || isUpperMember(c);
    const getBendRange = (c: number) => chBendRangeSemi[c] + chBendRangeCents[c] / 100;
    const effectiveBendSemi = (c: number) => {
      let total = chBend[c] * getBendRange(c);
      if (isLowerMember(c)) total += chBend[0] * getBendRange(0);
      else if (isUpperMember(c)) total += chBend[15] * getBendRange(15);
      return total;
    };
    const refreshSameTickBend = (c: number) => {
      const bucket = openedAtTick[c];
      if (bucket.tick === tick && bucket.notes.length > 0) {
        bucket.dirty = true;
      }
    };
    const flushSameTickBends = () => {
      for (let c = 0; c < 16; c++) {
        const bucket = openedAtTick[c];
        if (bucket.dirty && bucket.tick === tick) {
          const bendSemi = effectiveBendSemi(c);
          for (const n of bucket.notes) n.bendSemitones = bendSemi;
          bucket.dirty = false;
        }
      }
    };
    const applyRpnBendRange = (c: number, msb: number | null, lsb: number | null) => {
      const updateCh = (target: number) => {
        if (msb !== null) {
          chBendRangeSemi[target] = msb;
          chBendRangeCents[target] = 0;
        }
        if (lsb !== null) {
          chBendRangeCents[target] = lsb;
        }
        chBendRangeOverridden[target] = 1;
        refreshSameTickBend(target);
      };
      if (isLowerMember(c)) {
        for (let m = 1; m <= lowerZoneCount; m++) updateCh(m);
      } else if (isUpperMember(c)) {
        for (let m = 15 - upperZoneCount; m <= 14; m++) updateCh(m);
      } else {
        updateCh(c);
        if (c === 0 && lowerZoneCount > 0) {
          for (let m = 1; m <= lowerZoneCount; m++) refreshSameTickBend(m);
        } else if (c === 15 && upperZoneCount > 0) {
          for (let m = 15 - upperZoneCount; m <= 14; m++) refreshSameTickBend(m);
        }
      }
    };
    const pushRawNote = (n: ParsedMidiNote) => {
      pendingNotes = Math.max(0, pendingNotes - 1);
      if (rawNotes.length >= MAX_PARSED_NOTES) return;
      rawNotes.push(n);
      trackNotes++;
    };

    const closeNote = (ch: number, key: number, endTick: number) => {
      const k = `${ch}:${key}`;
      const q = active.get(k);
      if (!q || q.length === 0) return;
      const n = q.shift()!;
      if (chSustain[ch]) {
        const sArr = sustained.get(ch) ?? [];
        sArr.push(n);
        sustained.set(ch, sArr);
      } else {
        n.endTick = Math.max(n.startTick + 1, endTick);
        pushRawNote(n);
      }
    };

    while (ref.pos < end) {
      const delta = readVlq(bytes, ref, end);
      if (delta > 0) {
        flushSameTickBends();
        tick += delta;
      }
      if (ref.pos >= end) break;
      let status = bytes[ref.pos];
      if (status < 0x80) {
        status = runningStatus;
        if (status === 0) break;
      } else {
        ref.pos++;
        runningStatus = status < 0xF0 ? status : 0;
      }
      if (status === 0xFF) {
        if (ref.pos >= end) break;
        const metaType = bytes[ref.pos++];
        const mLen = readVlq(bytes, ref, end);
        const mEnd = Math.min(end, ref.pos + mLen);
        if (metaType === 0x51 && mLen === 3 && ref.pos + 3 <= mEnd) {
          const us = (bytes[ref.pos] << 16) | (bytes[ref.pos + 1] << 8) | bytes[ref.pos + 2];
          if (us > 0) {
            if (tick === 0) tempos[0].usPerQuarter = us;
            else if (tempos.length < MAX_PARSED_TEMPOS) tempos.push({ tick, usPerQuarter: us });
          }
        } else if (metaType === 0x58 && mLen >= 2 && ref.pos + 2 <= mEnd && !sawTimeSig) {
          timeSigNum = Math.max(1, bytes[ref.pos]);
          timeSigDen = 1 << Math.min(5, bytes[ref.pos + 1]);
          sawTimeSig = true;
        } else if (metaType === 0x03 && mLen > 0) {
          const decoded = decoder.decode(bytes.subarray(ref.pos, mEnd)).trim();
          if (decoded) {
            trackName = decoded;
            if (!capturedTrack0Defaults && !sequenceName) sequenceName = decoded;
          }
        }
        ref.pos = mEnd;
        if (metaType === 0x2F) break;
        continue;
      }
      if (status === 0xF0 || status === 0xF7) {
        const sLen = readVlq(bytes, ref, end);
        ref.pos = Math.min(end, ref.pos + sLen);
        continue;
      }
      if (status >= 0xF0) {
        const sysNeed = (status === 0xF1 || status === 0xF3) ? 1 : status === 0xF2 ? 2 : 0;
        if (ref.pos + sysNeed > end) break;
        ref.pos += sysNeed;
        continue;
      }
      const hi = status & 0xF0;
      const ch = status & 0x0F;
      const need = (hi === 0xC0 || hi === 0xD0) ? 1 : 2;
      if (ref.pos + need > end) break;
      const d1 = bytes[ref.pos++];
      const d2 = need === 2 ? bytes[ref.pos++] : 0;

      if (hi === 0x90 && d2 > 0) {
        if (rawNotes.length + pendingNotes >= MAX_PARSED_NOTES) continue;
        const inZone = isMpeMember(ch);
        if (inZone) mpeMemberSet.add(ch);
        const n: ParsedMidiNote = {
          track: t,
          channel: ch,
          key: d1,
          bendSemitones: effectiveBendSemi(ch),
          velocity: d2,
          startTick: tick,
          endTick: tick + Math.max(1, ppq >> 2),
          startSec: 0,
          endSec: 0,
          program: chProgram[ch],
          inMpeZone: inZone,
        };
        pendingNotes++;
        const k = `${ch}:${d1}`;
        const q = active.get(k) ?? [];
        q.push(n);
        active.set(k, q);
        const bucket = openedAtTick[ch];
        if (bucket.tick === tick) bucket.notes.push(n);
        else { bucket.tick = tick; bucket.dirty = false; bucket.notes = [n]; }
      } else if (hi === 0x80 || (hi === 0x90 && d2 === 0)) {
        closeNote(ch, d1, tick);
      } else if (hi === 0xC0) {
        chProgram[ch] = d1;
        if (!sawProgram) { firstProgram = d1; sawProgram = true; }
      } else if (hi === 0xE0) {
        const raw14 = ((d2 << 7) | d1) - 8192;
        chBend[ch] = raw14 / 8192;
        if (ch === 9 && raw14 !== 0) ch9HasBend = true;
        // O(1) bind for notes opened at the exact same tick on this channel (MPE/DAW convention),
        // plus active member channels when a zone master channel bends.
        refreshSameTickBend(ch);
        if (ch === 0 && lowerZoneCount > 0) {
          for (let m = 1; m <= lowerZoneCount; m++) refreshSameTickBend(m);
        } else if (ch === 15 && upperZoneCount > 0) {
          for (let m = 15 - upperZoneCount; m <= 14; m++) refreshSameTickBend(m);
        }
      } else if (hi === 0xB0) {
        if (d1 === 64) {
          const down = d2 >= 64 ? 1 : 0;
          if (chSustain[ch] && !down) {
            for (const n of sustained.get(ch) ?? []) {
              n.endTick = Math.max(n.startTick + 1, tick);
              pushRawNote(n);
            }
            sustained.delete(ch);
          }
          chSustain[ch] = down;
        } else if (d1 === 101) {
          chRpnMsb[ch] = d2;
        } else if (d1 === 100) {
          chRpnLsb[ch] = d2;
        } else if (d1 === 98 || d1 === 99) {
          chRpnMsb[ch] = 127;
          chRpnLsb[ch] = 127;
        } else if (d1 === 6 && chRpnMsb[ch] === 0 && chRpnLsb[ch] === 0) {
          applyRpnBendRange(ch, d2, null);
        } else if (d1 === 38 && chRpnMsb[ch] === 0 && chRpnLsb[ch] === 0) {
          applyRpnBendRange(ch, null, d2);
        } else if (d1 === 6 && chRpnMsb[ch] === 0 && chRpnLsb[ch] === 6 && (ch === 0 || ch === 15)) {
          // RPN 0x0006: MPE Configuration Message (MCM), strictly on Lower (ch 0) or Upper (ch 15) master.
          const nextCount = d2 === 0 ? 0 : Math.min(15, d2);
          if (ch === 0) {
            const prevCount = lowerZoneCount;
            for (let m = nextCount + 1; m <= prevCount; m++) {
              if (!chBendRangeOverridden[m]) {
                chBendRangeSemi[m] = 2;
                chBendRangeCents[m] = 0;
              }
            }
            lowerZoneCount = nextCount;
            if (lowerZoneCount === 15) {
              upperZoneCount = 0;
            } else if (lowerZoneCount > 0 && upperZoneCount > 0 && lowerZoneCount >= 15 - upperZoneCount) {
              upperZoneCount = Math.max(0, 14 - lowerZoneCount);
            }
            for (let m = 1; m <= lowerZoneCount; m++) {
              if (!chBendRangeOverridden[m]) {
                chBendRangeSemi[m] = 48;
                chBendRangeCents[m] = 0;
              }
            }
          } else {
            const prevCount = upperZoneCount;
            const prevLow = Math.max(0, 15 - prevCount);
            const nextLow = Math.max(0, 15 - nextCount);
            if (prevCount > 0) {
              const resetHi = nextCount === 0 ? 15 : nextLow;
              for (let m = prevLow; m < resetHi; m++) {
                if (!chBendRangeOverridden[m]) {
                  chBendRangeSemi[m] = 2;
                  chBendRangeCents[m] = 0;
                }
              }
            }
            upperZoneCount = nextCount;
            if (upperZoneCount === 15) {
              lowerZoneCount = 0;
            } else if (upperZoneCount > 0 && lowerZoneCount > 0 && nextLow <= lowerZoneCount) {
              lowerZoneCount = Math.max(0, nextLow - 1);
            }
            if (upperZoneCount > 0) {
              for (let m = nextLow; m <= 14; m++) {
                if (!chBendRangeOverridden[m]) {
                  chBendRangeSemi[m] = 48;
                  chBendRangeCents[m] = 0;
                }
              }
            }
          }
          for (let c = 0; c < 16; c++) refreshSameTickBend(c);
        }
      }
    }
    // Flush deferred same-tick pitch bends and unterminated active/sustained notes cleanly.
    flushSameTickBends();
    for (const q of active.values()) {
      for (const n of q) { n.endTick = Math.max(n.startTick + 1, tick); pushRawNote(n); }
    }
    for (const list of sustained.values()) {
      for (const n of list) { n.endTick = Math.max(n.startTick + 1, tick); pushRawNote(n); }
    }
    if (format === 1 && !capturedTrack0Defaults) {
      t0LowerZoneCount = lowerZoneCount;
      t0UpperZoneCount = upperZoneCount;
      t0BendRangeSemi.set(chBendRangeSemi);
      t0BendRangeCents.set(chBendRangeCents);
      t0BendRangeOverridden.set(chBendRangeOverridden);
      capturedTrack0Defaults = true;
    }
    for (let c = 0; c < 16; c++) {
      if (isMpeMember(c)) mpeMemberSet.add(c);
    }
    if (trackNotes > 0) {
      tracks.push({ index: t, name: trackName, noteCount: trackNotes, program: firstProgram, instrument: gmProgramToInstrument(firstProgram) });
    }
  }

  tempos.sort((a, b) => a.tick - b.tick);
  // Deduplicate same-tick tempo messages keeping the last one specified at that tick.
  const dedupTempos: Array<{ tick: number; usPerQuarter: number }> = [];
  for (const tp of tempos) {
    if (dedupTempos.length > 0 && dedupTempos[dedupTempos.length - 1].tick === tp.tick) {
      dedupTempos[dedupTempos.length - 1] = tp;
    } else {
      dedupTempos.push(tp);
    }
  }
  const cumSec = new Float64Array(dedupTempos.length);
  for (let i = 1; i < dedupTempos.length; i++) {
    cumSec[i] = cumSec[i - 1] + ((dedupTempos[i].tick - dedupTempos[i - 1].tick) / ppq) * (dedupTempos[i - 1].usPerQuarter / 1_000_000);
  }
  const tickToSec = (tk: number): number => {
    if (smpteTicksPerSec != null) return tk / smpteTicksPerSec;
    let lo = 0;
    let hi = dedupTempos.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (dedupTempos[mid].tick < tk) lo = mid;
      else hi = mid - 1;
    }
    return cumSec[lo] + ((tk - dedupTempos[lo].tick) / ppq) * (dedupTempos[lo].usPerQuarter / 1_000_000);
  };
  for (const n of rawNotes) {
    n.startSec = tickToSec(n.startTick);
    n.endSec = tickToSec(n.endTick);
  }
  rawNotes.sort((a, b) => a.startTick - b.startTick || a.key - b.key);
  const bpm = smpteTicksPerSec != null
    ? 120
    : Math.round((60_000_000 / dedupTempos[0].usPerQuarter) * 100) / 100;
  const mpeMemberChannels = [...mpeMemberSet].sort((a, b) => a - b);
  const isMpe = mpeMemberChannels.length > 0;
  return { format, ppq, bpm, timeSigNum, timeSigDen, tracks, notes: rawNotes, tempos: dedupTempos, smpteTicksPerSec, sequenceName, isMpe, mpeMemberChannels, ch9HasBend };
}

function gcd(a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 1;
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

const JI_TABLES: Record<MidiPrimeLimit, ReadonlyArray<[number, number]>> = {
  5: [[1,1],[16,15],[9,8],[6,5],[5,4],[4,3],[45,32],[3,2],[8,5],[5,3],[16,9],[15,8]],
  7: [[1,1],[16,15],[9,8],[6,5],[5,4],[4,3],[7,5],[3,2],[8,5],[5,3],[7,4],[15,8]],
  11: [[1,1],[16,15],[9,8],[6,5],[5,4],[4,3],[11,8],[3,2],[8,5],[5,3],[7,4],[15,8]],
};

function tenney(n: number, d: number): number {
  return Math.log2(n * d);
}

function quantizeBeats(rawBeats: number, ppq: number, grid: MidiRhythmGrid, rawTicks: number): [number, number] {
  if (rawTicks <= 0) return [0, 1];
  if (grid === 'exact') {
    const g = gcd(rawTicks, ppq);
    return [rawTicks / g, ppq / g];
  }
  const dens = grid === '16' ? [1, 2, 4] : grid === '32' ? [1, 2, 4, 8] : [1, 2, 3, 4, 5, 6, 7, 8, 12];
  let bestN = 0, bestD = 1, bestErr = Infinity;
  for (const d of dens) {
    const n = Math.round(rawBeats * d);
    const err = Math.abs(rawBeats - n / d) + d * 1e-4;
    if (err < bestErr) { bestErr = err; bestN = n; bestD = d; }
  }
  const g = gcd(bestN, bestD);
  return [bestN / g, bestD / g];
}

function fmtBeatsExpr(n: number, d: number, prefix: string): string {
  if (n === 0) return prefix || '0';
  const term = d === 1 ? (n === 1 ? 'base.d' : `base.d * ${n}`) : `base.d * (${n}/${d})`;
  return prefix ? `${prefix} + ${term}` : term;
}

function estimateTonicMidi(notes: readonly ParsedMidiNote[]): number {
  if (notes.length === 0) return 60;
  // Weight pitch classes by duration, favoring opening/closing bass notes (Krumhansl-lite heuristic).
  const weights = new Float64Array(12);
  for (const n of notes) {
    const dur = Math.max(0.05, n.endSec - n.startSec);
    weights[n.key % 12] += dur * (n.key < 55 ? 1.5 : 1.0);
  }
  const lastBass = notes[notes.length - 1];
  weights[lastBass.key % 12] += 2.5;
  weights[notes[0].key % 12] += 1.5;
  let bestPc = 0;
  for (let pc = 1; pc < 12; pc++) {
    if (weights[pc] > weights[bestPc]) bestPc = pc;
  }
  // Place reference tonic in octave 4 (MIDI 60..71).
  return 60 + bestPc;
}

function ratioOctShift(pair: [number, number], oct: number): [number, number] {
  let n = pair[0];
  let d = pair[1];
  if (oct > 0) n *= 1 << Math.min(10, oct);
  else if (oct < 0) d *= 1 << Math.min(10, -oct);
  const g = gcd(n, d);
  return [n / g, d / g];
}

function reducedPower2(semi: number): string {
  if (semi === 0) return '1';
  const sign = semi < 0 ? -1 : 1;
  const abs = Math.abs(semi);
  const g = gcd(abs, 12);
  const n = sign * (abs / g);
  const d = 12 / g;
  if (d === 1) return n > 0 ? String(1 << n) : `(1/${1 << (-n)})`;
  return `2^(${n}/${d})`;
}

export function interpretMidiToRmt(parsed: ParsedMidiFile, opts: MidiInterpretOptions = {}): MidiInterpretResult {
  const pitchMode: MidiPitchMode = opts.pitchMode ?? 'adaptive-ji';
  const primeLimit: MidiPrimeLimit = opts.primeLimit ?? 5;
  const tonicAnchored = opts.tonicAnchored !== false;
  const tolCents = opts.toleranceCents ?? 1.5;
  const grid: MidiRhythmGrid = opts.rhythmGrid ?? 'tuplets';
  const a4 = typeof opts.a4Hz === 'number' && Number.isFinite(opts.a4Hz) && opts.a4Hz > 0 ? opts.a4Hz : 440;
  const maxNotes = Math.min(opts.maxNotes ?? 12_000, 50_000);
  const allowed = opts.selectedTracks ? new Set(opts.selectedTracks) : null;

  // Channel 10 (index 9) is a pitched member channel only when inside an active MPE zone (or explicit mpe-rational mode).
  const keepChannel10Note = (n: ParsedMidiNote): boolean => {
    if (pitchMode === 'mpe-rational') return true;
    if (n.inMpeZone !== undefined) return n.inMpeZone;
    if (Array.isArray(parsed.mpeMemberChannels)) return parsed.mpeMemberChannels.includes(9);
    return parsed.isMpe === true;
  };
  const chosen = parsed.notes
    .filter((n) => (!allowed || allowed.has(n.track)) && (n.channel !== 9 || keepChannel10Note(n)))
    .slice(0, maxNotes);
  const hasTempoMap = parsed.smpteTicksPerSec != null || parsed.tempos.length > 1;

  const MIDI_MIN_HZ = 16.35;  // C0 — prevents sub-audible / DC oscillator output on extreme RPN bends
  const MIDI_MAX_HZ = 16744;  // C10
  const clampMidiHz = (hz: number): number => (
    Number.isFinite(hz) ? Math.max(MIDI_MIN_HZ, Math.min(MIDI_MAX_HZ, hz)) : 440
  );

  const tonicMidi = Math.max(12, Math.min(120, opts.tonicMidi != null ? opts.tonicMidi : estimateTonicMidi(chosen)));
  const tonicHz = Math.round(clampMidiHz(a4 * Math.pow(2, (tonicMidi - 69) / 12)) * 1000) / 1000;
  const beatSec = 60 / Math.max(10, parsed.bpm);
  const beatNum = Math.max(1, Math.round(beatSec * 10000));
  const bg = gcd(beatNum, 10000);
  const baseDurStr = `${beatNum / bg}/${10000 / bg}`;

  const table = JI_TABLES[primeLimit];
  const scoreNotes: ScoreNote[] = [];
  const rawAudition: AuditionNote[] = [];
  const interpretedAudition: AuditionNote[] = [];
  const centShifts: number[] = [];
  let exactCount = 0;

  // Group into near-simultaneous onset slices (within 1/32 beat) for chord-root detection.
  const sliceTol = Math.max(1, Math.round(parsed.ppq / 16));
  const slices: ParsedMidiNote[][] = [];
  for (const n of chosen) {
    const last = slices[slices.length - 1];
    if (last && n.startTick - last[0].startTick <= sliceTol) last.push(n);
    else slices.push([n]);
  }

  // Track last note ending tick per MIDI track for relational `[prev].t + [prev].d` chaining.
  const lastEndByTrack = new Map<number, { endN: number; endD: number; id: number }>();
  let nextId = 1;
  let maxEndBeats = 0;

  // Emit initial measure bars cleanly based on time signature.
  const barBeats = parsed.timeSigNum * (4 / parsed.timeSigDen);
  let lastRootId: number | null = null;
  let lastRootHz = tonicHz;
  let lastRootRatioNum = 1;
  let lastRootRatioDen = 1;

  for (const slice of slices) {
    // Pick harmonic root candidate inside this slice (lowest Tenney height sum across slice PCs, tie -> lowest MIDI key).
    slice.sort((a, b) => a.key - b.key);
    let rootMidi = slice[0].key;
    if (pitchMode === 'adaptive-ji' && slice.length >= 2) {
      let bestScore = Infinity;
      const pcs = [...new Set(slice.map((n) => n.key % 12))];
      for (const cand of slice) {
        const rpc = cand.key % 12;
        let s = (cand.key - slice[0].key) * 0.08;
        for (const pc of pcs) {
          const [rn, rd] = table[(pc - rpc + 12) % 12];
          s += tenney(rn, rd);
        }
        if (s < bestScore) { bestScore = s; rootMidi = cand.key; }
      }
    }
    const rootIdx = slice.findIndex((n) => n.key === rootMidi);
    const ordered = rootIdx > 0 ? [slice[rootIdx], ...slice.filter((_, i) => i !== rootIdx)] : slice;

    let sliceRootId = 0;
    let sliceRootHz = tonicHz;
    let sliceStartN = 0;
    let sliceStartD = 1;

    for (let i = 0; i < ordered.length; i++) {
      const mn = ordered[i];
      const id = nextId++;
      const rawStartBeats = hasTempoMap ? mn.startSec / beatSec : mn.startTick / parsed.ppq;
      const rawDurBeats = hasTempoMap ? Math.max(1e-4, mn.endSec - mn.startSec) / beatSec : Math.max(1, mn.endTick - mn.startTick) / parsed.ppq;
      const effStartTicks = hasTempoMap ? Math.round(rawStartBeats * parsed.ppq) : mn.startTick;
      const effDurTicks = hasTempoMap ? Math.max(1, Math.round(rawDurBeats * parsed.ppq)) : Math.max(1, mn.endTick - mn.startTick);
      const [sn, sd] = quantizeBeats(rawStartBeats, parsed.ppq, grid, effStartTicks);
      let [dn, dd] = quantizeBeats(rawDurBeats, parsed.ppq, grid, effDurTicks);
      if (dn <= 0) { dn = 1; dd = 16; }

      const humanOffsetSec = mn.startSec - (sn / sd) * beatSec;
      const applyHuman = Boolean(opts.preserveHumanTiming && Math.abs(humanOffsetSec) > 0.004);
      let startExpr: string;
      const prevTrack = lastEndByTrack.get(mn.track);
      if (applyHuman) {
        // Anchor humanized offsets to base.t so per-note micro-timing deviations never accumulate down a chain (M12).
        const ms = Math.round(humanOffsetSec * 1000);
        startExpr = `(${fmtBeatsExpr(sn, sd, 'base.t')}) ${ms >= 0 ? '+' : '-'} ~(${Math.abs(ms)}/1000)`;
      } else if (i > 0 && sn * sliceStartD === sliceStartN * sd) {
        startExpr = `[${sliceRootId}].t`;
      } else if (prevTrack && prevTrack.endN * sd === sn * prevTrack.endD) {
        startExpr = `[${prevTrack.id}].t + [${prevTrack.id}].d`;
      } else {
        startExpr = fmtBeatsExpr(sn, sd, 'base.t');
      }
      const durExpr = fmtBeatsExpr(dn, dd, '');
      const origMidiFloat = Math.max(12, Math.min(132, mn.key + mn.bendSemitones));
      const origHz = clampMidiHz(a4 * Math.pow(2, (origMidiFloat - 69) / 12));

      let freqExpr: string;
      let interpHz: number;
      if (pitchMode === 'tet-12') {
        const clampedKey = Math.max(12, Math.min(132, mn.key));
        const diff = clampedKey - (i === 0 ? tonicMidi : Math.max(12, Math.min(132, rootMidi)));
        const ref = i === 0 ? 'base.f' : `[${sliceRootId}].f`;
        const p2 = reducedPower2(diff);
        freqExpr = p2 === '1' ? ref : `${p2} * ${ref}`;
        interpHz = clampMidiHz((i === 0 ? tonicHz : sliceRootHz) * Math.pow(2, diff / 12));
        exactCount++;
      } else if (pitchMode === 'mpe-rational') {
        const ratioFromBase = origHz / tonicHz;
        const [rn, rd] = bestRationalApprox(ratioFromBase, 128);
        const approxHz = tonicHz * (rn / rd);
        const errC = Math.abs(1200 * Math.log2(approxHz / origHz));
        if (errC <= tolCents && approxHz >= MIDI_MIN_HZ && approxHz <= MIDI_MAX_HZ) {
          freqExpr = rn === rd ? 'base.f' : `(${rn}/${rd}) * base.f`;
          interpHz = approxHz;
          exactCount++;
        } else {
          const minScaled = Math.ceil((MIDI_MIN_HZ / tonicHz) * 100_000);
          const maxScaled = Math.floor((MIDI_MAX_HZ / tonicHz) * 100_000);
          const scaled = Math.max(1, minScaled, Math.min(maxScaled, Math.round(ratioFromBase * 100_000)));
          freqExpr = `~(${scaled}/100000) * base.f`;
          interpHz = clampMidiHz(tonicHz * (scaled / 100_000));
        }
      } else {
        // Adaptive Pure Just Intonation
        const clampedKey = Math.max(12, Math.min(132, mn.key));
        if (i === 0) {
          const semiFromRef = clampedKey - (!tonicAnchored && lastRootId != null ? Math.round(69 + 12 * Math.log2(lastRootHz / a4)) : tonicMidi);
          const oct = Math.floor(semiFromRef / 12);
          const pc = ((semiFromRef % 12) + 12) % 12;
          const [rn, rd] = ratioOctShift([...table[pc]], oct);
          if (!tonicAnchored && lastRootId != null) {
            freqExpr = rn === rd ? `[${lastRootId}].f` : `(${rn}/${rd}) * [${lastRootId}].f`;
            interpHz = clampMidiHz(lastRootHz * (rn / rd));
          } else {
            freqExpr = rn === rd ? 'base.f' : `(${rn}/${rd}) * base.f`;
            interpHz = clampMidiHz(tonicHz * (rn / rd));
            lastRootRatioNum = rn;
            lastRootRatioDen = rd;
          }
          lastRootId = id;
          lastRootHz = interpHz;
        } else {
          const semiFromRoot = clampedKey - Math.max(12, Math.min(132, rootMidi));
          const oct = Math.floor(semiFromRoot / 12);
          const pc = ((semiFromRoot % 12) + 12) % 12;
          const [rn, rd] = ratioOctShift([...table[pc]], oct);
          freqExpr = rn === rd ? `[${sliceRootId}].f` : `(${rn}/${rd}) * [${sliceRootId}].f`;
          interpHz = clampMidiHz(sliceRootHz * (rn / rd));
        }
        exactCount++;
      }

      if (i === 0) {
        sliceRootId = id;
        sliceRootHz = interpHz;
        sliceStartN = sn;
        sliceStartD = sd;
      }

      const endN = sn * dd + dn * sd;
      const endD = sd * dd;
      const eg = gcd(endN, endD);
      lastEndByTrack.set(mn.track, { endN: endN / eg, endD: endD / eg, id });
      maxEndBeats = Math.max(maxEndBeats, endN / endD);

      // Inverse of midi-export.ts DLS velocity curve: velocity = 64 * sqrt(amp)
      const amp = Math.max(0.05, Math.min(4, Math.pow(mn.velocity / 64, 2)));
      const ampHundred = Math.round(amp * 100);
      const inst = gmProgramToInstrument(mn.program);
      const noteObj: ScoreNote = {
        id,
        startTime: startExpr,
        duration: durExpr,
        frequency: freqExpr,
        color: VOICE_PALETTE[mn.track % VOICE_PALETTE.length],
        instrument: inst,
      };
      if (ampHundred !== 100) noteObj.amplitude = `${ampHundred}/100`;
      scoreNotes.push(noteObj);

      const sSec = (sn / sd) * beatSec;
      const dSec = (dn / dd) * beatSec;
      const gain = Math.min(0.32, 0.2 * Math.sqrt(amp));
      rawAudition.push({ startSec: sSec, durSec: dSec, freqHz: origHz, gain, instrument: inst });
      interpretedAudition.push({ startSec: sSec, durSec: dSec, freqHz: interpHz, gain, instrument: inst });
      centShifts.push(Math.abs(1200 * Math.log2(interpHz / origHz)));
    }
  }
  void lastRootRatioNum;
  void lastRootRatioDen;

  // Append clean chained measure bars spanning the imported piece (capped at 512 bars).
  const numBars = Math.min(512, Math.max(1, Math.ceil(maxEndBeats / Math.max(0.5, barBeats))));
  const [bn, bd] = quantizeBeats(barBeats, 480, '16', Math.round(barBeats * 480));
  const barDurExpr = fmtBeatsExpr(bn, bd, '');
  let prevBarId: number | null = null;
  for (let b = 0; b < numBars; b++) {
    const id = nextId++;
    const bar: ScoreNote = {
      id,
      startTime: prevBarId == null ? 'base.t' : `[${prevBarId}].t + [${prevBarId}].d`,
      duration: barDurExpr,
      measure: true,
    };
    if (b === 0) bar.timeSignature = `${parsed.timeSigNum}/${parsed.timeSigDen}`;
    scoreNotes.push(bar);
    prevBarId = id;
  }

  centShifts.sort((a, b) => a - b);
  const maxCentShift = centShifts.length ? Math.round(centShifts[centShifts.length - 1] * 100) / 100 : 0;
  const medianCentShift = centShifts.length ? Math.round(centShifts[Math.floor(centShifts.length / 2)] * 100) / 100 : 0;

  return {
    score: {
      baseNote: {
        frequency: String(tonicHz),
        startTime: '0',
        duration: baseDurStr,
      },
      notes: scoreNotes,
      meta: {
        title: parsed.sequenceName || parsed.tracks[0]?.name || 'Imported MIDI',
        tuning: pitchMode === 'adaptive-ji' ? `${primeLimit}-limit adaptive JI` : pitchMode,
        tags: ['midi-import', pitchMode],
      },
    },
    rawAudition,
    interpretedAudition,
    stats: {
      bpm: parsed.bpm,
      timeSignature: `${parsed.timeSigNum}/${parsed.timeSigDen}`,
      tonicMidi,
      tonicHz,
      noteCount: chosen.length,
      trackCount: new Set(chosen.map((n) => n.track)).size,
      maxCentShift,
      medianCentShift,
      exactPercent: chosen.length ? Math.round((exactCount / chosen.length) * 1000) / 10 : 100,
    },
  };
}
