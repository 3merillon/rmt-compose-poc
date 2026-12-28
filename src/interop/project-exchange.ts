/**
 * Cross-DAW & notation project exporters (pure, zero DOM dependencies):
 *   - DAW MIDI preset profiles wrapping src/midi/midi-export.ts
 *   - MIDI 2.0 Universal MIDI Packet (UMP) clip with Pitch 7.9 per-note microtuning
 *   - Open DAWproject (.dawproject XML+ZIP) for Bitwig / Studio One / Cubase
 *   - MusicXML 4.0 score-partwise with microtonal alter + ratio/cent lyric labels
 *   - Portable `.rmt.zip` archive (score JSON + manifest)
 */
import type { Module } from '../module.ts';
import { isMeasureNote } from '../note.ts';
import { buildZipArchive } from '../audio/zip-store.ts';
import type { MidiOptions } from '../midi/midi-export.ts';
import * as X from '../value/exact.ts';

export interface DawMidiPreset {
  id: string;
  label: string;
  note: string;
  options: MidiOptions;
}

export const DAW_MIDI_PRESETS: readonly DawMidiPreset[] = [
  { id: 'ableton', label: 'Ableton Live (MPE ±48 st)', note: 'Enable MPE on the instrument rack clip.', options: { layout: 'mpe', bendRange: 48, ppq: 960 } },
  { id: 'bitwig', label: 'Bitwig Studio (MPE ±48 st)', note: 'Native per-note expression across 15 channels.', options: { layout: 'mpe', bendRange: 48, ppq: 960 } },
  { id: 'logic', label: 'Logic Pro (MPE ±48 st)', note: 'Matches Sampler/Alchemy/Retro Synth MPE.', options: { layout: 'mpe', bendRange: 48, ppq: 960 } },
  { id: 'flstudio', label: 'FL Studio (±2 st)', note: 'Matches default ±2 semitone wrapper pitch range.', options: { layout: 'mpe', bendRange: 2, ppq: 960 } },
  { id: 'reaper', label: 'REAPER (MPE ±12 st)', note: 'Clean high-resolution multi-channel bend export.', options: { layout: 'mpe', bendRange: 12, ppq: 960 } },
  { id: 'surge-vital', label: 'Surge XT / Vital (MPE ±48 st)', note: 'Enable MPE toggle inside synth header.', options: { layout: 'mpe', bendRange: 48, ppq: 960 } },
  { id: 'general', label: 'General MIDI (±2 st)', note: 'Universal playback for media players & notation.', options: { layout: 'general', bendRange: 2, ppq: 960 } },
];

interface ExportEvent {
  id: number;
  instrument: string;
  startBeats: number;
  durBeats: number;
  freqHz: number;
  ratioText: string;
  midiFloat: number;
  key: number;
  bendSemi: number;
  velocity01: number;
}

function xmlEsc(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractEvents(mod: Module): { bpm: number; baseHz: number; events: ExportEvent[]; byInst: Map<string, ExportEvent[]> } {
  mod.evaluateModule();
  const baseDur = Math.max(1e-4, X.toNumber(mod.baseNote.getExactVariable('duration'), 0.5));
  const baseExactF = mod.baseNote.getExactVariable('frequency');
  const baseHz = Math.max(16, X.toNumber(baseExactF, 263));
  const bpm = 60 / baseDur;
  const events: ExportEvent[] = [];
  const byInst = new Map<string, ExportEvent[]>();
  const instrumentMemo = new Map<number, string>();

  for (const key of Object.keys(mod.notes)) {
    const id = Number(key);
    if (id === 0) continue;
    const n = mod.notes[id];
    if (isMeasureNote(n) || !n.hasExpression('frequency') || !n.hasExpression('startTime') || !n.hasExpression('duration')) continue;
    const evF = n.getExactVariable('frequency')!;
    const f = X.toNumber(evF, NaN);
    const s = X.toNumber(n.getExactVariable('startTime'), NaN);
    const d = X.toNumber(n.getExactVariable('duration'), NaN);
    if (!Number.isFinite(f) || !Number.isFinite(s) || !Number.isFinite(d) || f <= 0 || d <= 0 || s < 0) continue;
    const midiFloat = 69 + 12 * Math.log2(f / 440);
    const rounded = Math.max(0, Math.min(127, Math.round(midiFloat)));
    const amp = Math.min(4, Math.max(0, X.toNumber(mod.findAmplitude(n), 1)));
    const inst = (mod.findInstrument(n, instrumentMemo) || 'piano').toLowerCase();
    const rel = baseExactF && !X.isZero(baseExactF) ? X.div(evF, baseExactF) : null;
    const ratioText = rel && X.isRational(rel) ? (rel.d === 1n ? String(rel.n) : `${rel.n}/${rel.d}`) : `${Math.round((midiFloat - rounded) * 100)}c`;
    const ev: ExportEvent = {
      id,
      instrument: inst,
      startBeats: s / baseDur,
      durBeats: d / baseDur,
      freqHz: f,
      ratioText,
      midiFloat,
      key: rounded,
      bendSemi: midiFloat - rounded,
      velocity01: Math.max(0.02, Math.min(1, Math.sqrt(amp) * 0.5)),
    };
    events.push(ev);
    const list = byInst.get(inst) ?? [];
    list.push(ev);
    byInst.set(inst, list);
  }
  for (const list of byInst.values()) list.sort((a, b) => a.startBeats - b.startBeats || a.key - b.key);
  events.sort((a, b) => a.startBeats - b.startBeats || a.key - b.key);
  return { bpm, baseHz, events, byInst };
}

/** Export an open DAWproject (.dawproject) archive with per-note microtonal pitch expressions. */
export function exportDawProjectZip(mod: Module, title = 'RMT Compose Project'): Uint8Array {
  const { bpm, byInst } = extractEvents(mod);
  const metaXml = `<?xml version="1.0" encoding="UTF-8"?>\n<MetaData>\n  <Title>${xmlEsc(title)}</Title>\n  <Comment>Exported with microtonal per-note pitch points from RMT Compose v3</Comment>\n</MetaData>\n`;
  const tracksXml: string[] = [
    '    <Track id="master" contentType="audio"><Channel id="master-ch" role="master" audioChannels="2"/></Track>',
  ];
  const lanesXml: string[] = [];
  let idx = 0;
  for (const [inst, list] of byInst) {
    idx++;
    const tid = `track-${idx}`;
    const cid = `ch-${idx}`;
    tracksXml.push(`    <Track id="${tid}" name="${xmlEsc(inst)}" contentType="notes" loaded="true"><Channel id="${cid}" role="regular" audioChannels="2" destination="master-ch"/></Track>`);
    const maxEnd = list.reduce((m, e) => Math.max(m, e.startBeats + e.durBeats), 4);
    const notesXml = list.map((e) => {
      const hasBend = Math.abs(e.bendSemi) > 1e-4;
      const inner = hasBend
        ? `\n            <Lanes><Points unit="semitones"><Target expression="transpose"/><RealPoint time="0" value="${e.bendSemi.toFixed(6)}"/></Points></Lanes>\n          `
        : '';
      return `          <Note time="${e.startBeats.toFixed(6)}" duration="${e.durBeats.toFixed(6)}" key="${e.key}" vel="${e.velocity01.toFixed(4)}">${inner}</Note>`;
    }).join('\n');
    lanesXml.push(
      `      <Lanes track="${tid}"><Clips><Clip name="${xmlEsc(inst)}" time="0" duration="${maxEnd.toFixed(6)}"><Notes>\n${notesXml}\n        </Notes></Clip></Clips></Lanes>`,
    );
  }
  const projectXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Project version="1.0">',
    '  <Application name="RMT Compose" version="3.0.0"/>',
    `  <Transport><Tempo value="${bpm.toFixed(4)}" unit="bpm"/><TimeSignature numerator="4" denominator="4"/></Transport>`,
    '  <Structure>',
    ...tracksXml,
    '  </Structure>',
    '  <Arrangement id="arr-1">',
    '    <Lanes timeUnit="beats">',
    ...lanesXml,
    '    </Lanes>',
    '  </Arrangement>',
    '</Project>',
    '',
  ].join('\n');

  return buildZipArchive([
    { name: 'metadata.xml', data: metaXml },
    { name: 'project.xml', data: projectXml },
  ]);
}

const STEP_MAP: ReadonlyArray<[string, number]> = [
  ['C', 0], ['C', 1], ['D', 0], ['E', -1], ['E', 0], ['F', 0],
  ['F', 1], ['G', 0], ['A', -1], ['A', 0], ['B', -1], ['B', 0],
];

/** Export MusicXML 4.0 score-partwise preserving quarter-tone alters + exact ratio annotations. */
export function exportMusicXml(mod: Module, title = 'RMT Compose Score'): string {
  const { bpm, events, byInst } = extractEvents(mod);
  const div = 480;
  const instList: Array<[string, ExportEvent[]]> = byInst.size > 0
    ? [...byInst.entries()]
    : [['Part 1', []]];
  const partListXml = instList.map(([name], i) =>
    `    <score-part id="P${i + 1}"><part-name>${xmlEsc(name)}</part-name></score-part>`,
  ).join('\n');

  const measureTicks = div * 4;
  const globalMaxBeats = Math.max(4, events.reduce((m, e) => Math.max(m, e.startBeats + e.durBeats), 4));
  const measures = Math.min(256, Math.ceil(globalMaxBeats / 4));
  interface XmlSeg {
    e: ExportEvent;
    startTick: number;
    endTick: number;
    tieStart: boolean;
    tieStop: boolean;
  }

  const partsXml = instList.map(([, list], pi) => {
    const perMeasure: XmlSeg[][] = Array.from({ length: measures }, () => []);
    for (const e of list) {
      const absStart = Math.max(0, Math.round(e.startBeats * div));
      const absEnd = Math.min(measures * measureTicks, Math.max(absStart + 1, Math.round((e.startBeats + e.durBeats) * div)));
      if (absStart >= measures * measureTicks || absEnd <= absStart) continue;
      let cur = absStart;
      while (cur < absEnd) {
        const m = Math.floor(cur / measureTicks);
        if (m >= measures) break;
        const mEndAbs = (m + 1) * measureTicks;
        const segEndAbs = Math.min(absEnd, mEndAbs);
        perMeasure[m].push({
          e,
          startTick: cur - m * measureTicks,
          endTick: segEndAbs - m * measureTicks,
          tieStop: cur > absStart,
          tieStart: segEndAbs < absEnd,
        });
        cur = segEndAbs;
      }
    }

    const mXml: string[] = [];
    for (let m = 0; m < measures; m++) {
      const segs = perMeasure[m];
      const body: string[] = [];
      if (m === 0) {
        body.push(
          `      <attributes><divisions>${div}</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>`,
          `      <direction placement="above"><direction-type><words/></direction-type><sound tempo="${bpm.toFixed(2)}"/></direction>`,
        );
      }
      if (segs.length === 0) {
        body.push(`      <note><rest/><duration>${measureTicks}</duration><voice>1</voice><type>whole</type></note>`);
      } else {
        segs.sort((a, b) => a.startTick - b.startTick || (b.endTick - b.startTick) - (a.endTick - a.startTick) || a.e.midiFloat - b.e.midiFloat);
        const voices: Array<{ cursor: number; lastStart: number; lastDur: number; items: Array<XmlSeg & { isChord: boolean }> }> = [];
        for (const seg of segs) {
          const dur = seg.endTick - seg.startTick;
          let placed = false;
          for (const v of voices) {
            if (v.lastStart === seg.startTick && v.lastDur === dur) {
              v.items.push({ ...seg, isChord: true });
              placed = true;
              break;
            }
          }
          if (placed) continue;
          for (const v of voices) {
            if (v.cursor <= seg.startTick) {
              v.items.push({ ...seg, isChord: false });
              v.lastStart = seg.startTick;
              v.lastDur = dur;
              v.cursor = seg.endTick;
              placed = true;
              break;
            }
          }
          if (!placed) {
            voices.push({
              cursor: seg.endTick,
              lastStart: seg.startTick,
              lastDur: dur,
              items: [{ ...seg, isChord: false }],
            });
          }
        }
        const lyricCountAtTick = new Map<number, number>();
        voices.forEach((voice, vi) => {
          const vNum = vi + 1;
          if (vi > 0) {
            body.push(`      <backup><duration>${measureTicks}</duration></backup>`);
          }
          let cursor = 0;
          for (const seg of voice.items) {
            const du = seg.endTick - seg.startTick;
            if (!seg.isChord && seg.startTick > cursor) {
              body.push(`      <note><rest/><duration>${seg.startTick - cursor}</duration><voice>${vNum}</voice></note>`);
              cursor = seg.startTick;
            }
            const e = seg.e;
            const qSemi = Math.round(e.midiFloat * 2) / 2;
            const baseSemi = Math.floor(qSemi);
            const qFrac = qSemi - baseSemi;
            const [step, baseAlter] = STEP_MAP[((baseSemi % 12) + 12) % 12];
            const alter = baseAlter + qFrac;
            const octave = Math.floor(baseSemi / 12) - 1;
            const centsRem = Math.round((e.midiFloat - qSemi) * 100);
            const lbl = `${e.ratioText} (${centsRem >= 0 ? '+' : ''}${centsRem}¢)`;
            const tiesXml = `${seg.tieStop ? '<tie type="stop"/>' : ''}${seg.tieStart ? '<tie type="start"/>' : ''}`;
            const tiedNotations = `${seg.tieStop ? '<tied type="stop"/>' : ''}${seg.tieStart ? '<tied type="start"/>' : ''}`;
            const notationsXml = tiedNotations ? `<notations>${tiedNotations}</notations>` : '';
            let lyricXml = '';
            if (!seg.tieStop) {
              const lyricNum = (lyricCountAtTick.get(seg.startTick) ?? 0) + 1;
              lyricCountAtTick.set(seg.startTick, lyricNum);
              lyricXml = `<lyric number="${lyricNum}"><text>${xmlEsc(lbl)}</text></lyric>`;
            }
            body.push(
              `      <note>${seg.isChord ? '<chord/>' : ''}<pitch><step>${step}</step>${alter !== 0 ? `<alter>${alter}</alter>` : ''}<octave>${octave}</octave></pitch><duration>${du}</duration>${tiesXml}<voice>${vNum}</voice>${notationsXml}${lyricXml}</note>`,
            );
            if (!seg.isChord) cursor += du;
          }
          if (cursor < measureTicks) {
            body.push(`      <note><rest/><duration>${measureTicks - cursor}</duration><voice>${vNum}</voice></note>`);
          }
        });
      }
      mXml.push(`    <measure number="${m + 1}">\n${body.join('\n')}\n    </measure>`);
    }
    return `  <part id="P${pi + 1}">\n${mXml.join('\n')}\n  </part>`;
  }).join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">',
    '<score-partwise version="4.0">',
    `  <work><work-title>${xmlEsc(title)}</work-title></work>`,
    '  <identification><encoding><software>RMT Compose v3</software></encoding></identification>',
    '  <part-list>',
    partListXml,
    '  </part-list>',
    partsXml,
    '</score-partwise>',
    '',
  ].join('\n');
}

/**
 * Export a MIDI 2.0 Clip File (`SMF2CLIP`) carrying 64-bit UMP Type-4 Channel Voice
 * Note-On packets with Attribute Type `0x03` (Pitch 7.9 direct per-note microtuning).
 */
export function exportMidi2Ump(mod: Module, ppq = 960): Uint8Array {
  const safePpq = Number.isFinite(ppq) ? Math.max(1, Math.min(65535, Math.round(ppq))) : 960;
  const { bpm, events } = extractEvents(mod);
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const tempo10ns = Math.max(1, Math.min(0xFFFFFFFF, Math.round(6_000_000_000 / safeBpm))) >>> 0;
  interface Msg { tick: number; order: number; w0: number; w1: number }
  const instSlot = new Map<string, number>();
  // Per-(group, channel) active end tick for each 7-bit note index so microtonally distinct simultaneous
  // pitches sharing the same quantized semitone (e.g. 1/1 and 81/80) never collide on index.
  const activeUntil = new Map<number, Int32Array>();
  const allocIndex = (slot: number, preferred: number, startTick: number, endTick: number): number => {
    let table = activeUntil.get(slot);
    if (!table) {
      table = new Int32Array(128).fill(-1);
      activeUntil.set(slot, table);
    }
    if (table[preferred] <= startTick) {
      table[preferred] = endTick;
      return preferred;
    }
    for (let d = 1; d < 128; d++) {
      const up = preferred + d;
      if (up < 128 && table[up] <= startTick) { table[up] = endTick; return up; }
      const dn = preferred - d;
      if (dn >= 0 && table[dn] <= startTick) { table[dn] = endTick; return dn; }
    }
    table[preferred] = endTick;
    return preferred;
  };
  const sortedEvents = [...events].sort((a, b) => a.startBeats - b.startBeats || a.midiFloat - b.midiFloat);
  const msgs: Msg[] = [];
  for (const e of sortedEvents) {
    let slot = instSlot.get(e.instrument);
    if (slot == null) { slot = instSlot.size & 0xFF; instSlot.set(e.instrument, slot); }
    const group = (slot >> 4) & 0x0F;
    const ch = slot & 0x0F;
    const clamped = Math.max(0, Math.min(127.998, e.midiFloat));
    let baseNote = Math.floor(clamped) & 0x7F;
    let frac = Math.round((clamped - baseNote) * 512);
    if (frac >= 512) {
      if (baseNote < 127) {
        baseNote += 1;
        frac = 0;
      } else {
        frac = 511;
      }
    }
    const pitch79 = ((baseNote & 0x7F) << 9) | (frac & 0x1FF);
    const vel16 = Math.max(1, Math.min(65535, Math.round(e.velocity01 * 65535)));
    const st = Math.max(0, Math.round(e.startBeats * safePpq));
    const en = Math.max(st + 1, Math.round((e.startBeats + e.durBeats) * safePpq));
    const noteIdx = allocIndex(slot, baseNote, st, en);
    // UMP MT=0x4, group, status=0x90|ch (Note On), index=noteIdx, attrType=0x03 (Pitch 7.9)
    msgs.push({ tick: st, order: 1, w0: (0x40900003 | (group << 24) | (ch << 16) | (noteIdx << 8)) >>> 0, w1: ((vel16 << 16) | pitch79) >>> 0 });
    // UMP Note Off (status=0x80|ch, paired by noteIdx; ordered before simultaneous Note On)
    msgs.push({ tick: en, order: 0, w0: (0x40800000 | (group << 24) | (ch << 16) | (noteIdx << 8)) >>> 0, w1: 0 });
  }
  msgs.sort((a, b) => a.tick - b.tick || a.order - b.order);

  // Header "SMF2CLIP" (8 bytes) + DCTPQ + Start of Clip (M2-116-UM) + Flex Data Set Tempo + events + End of Clip
  const words: number[] = [
    (0x00300000 | (safePpq & 0xFFFF)) >>> 0, // Utility DCTPQ
    0x00400000, 0xF0200000, 0, 0, 0,         // DC 0 + 128-bit Start of Clip
    0x00400000, 0xD0100000, tempo10ns, 0, 0, // DC 0 + 128-bit Flex Data Set Tempo (group 0, complete, group-addressed)
  ];
  let prevTick = 0;
  for (const m of msgs) {
    let rem = Math.max(0, m.tick - prevTick);
    prevTick = m.tick;
    while (rem > 0x000FFFFF) {
      words.push(0x004FFFFF);
      rem -= 0x000FFFFF;
    }
    words.push((0x00400000 | rem) >>> 0, m.w0, m.w1);
  }
  words.push(0x00400000, 0xF0210000, 0, 0, 0); // DC 0 + 128-bit End of Clip
  const out = new Uint8Array(8 + words.length * 4);
  const magic = 'SMF2CLIP';
  for (let i = 0; i < 8; i++) out[i] = magic.charCodeAt(i);
  const view = new DataView(out.buffer);
  for (let i = 0; i < words.length; i++) view.setUint32(8 + i * 4, words[i], false);
  return out;
}

/** Portable `.rmt.zip` score bundle (canonical JSON + manifest). */
export function exportPortableRmtZip(mod: Module, title = 'RMT Compose Piece'): Uint8Array {
  const jsonText = JSON.stringify(mod.createModuleJSON(), null, 2) + '\n';
  const manifest = JSON.stringify({
    format: 'rmt-bundle',
    version: 1,
    title,
    exportedAt: new Date().toISOString(),
    generator: 'RMT Compose v3',
  }, null, 2) + '\n';
  return buildZipArchive([
    { name: 'manifest.json', data: manifest },
    { name: 'score.json', data: jsonText },
  ]);
}
