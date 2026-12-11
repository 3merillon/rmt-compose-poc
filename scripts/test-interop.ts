#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseSfzText } from '../src/audio/sfz-sf2-loader.ts';
import { Module } from '../src/module.ts';
import { planMidi, encodeMidi } from '../src/midi/midi-export.ts';
import { parseMidiBytes, interpretMidiToRmt } from '../src/interop/midi-import.ts';
import { parseScalaScl, scalaToRmtScore, exportScalaScl, exportAnaMarkTun, exportMtsSysex } from '../src/interop/tuning-files.ts';
import { exportDawProjectZip, exportMusicXml, exportMidi2Ump, exportPortableRmtZip } from '../src/interop/project-exchange.ts';
import * as X from '../src/value/exact.ts';

console.log('DAW & microtonal ecosystem interop checks');

// Harmonic 7th chord 4:5:6:7 rooted on C4 (261.6256 Hz) at 120 BPM
const srcScore = {
  baseNote: { frequency: '261.625565', startTime: '0', duration: '1/2' },
  notes: [
    { id: 1, startTime: 'base.t', duration: 'base.d * 2', frequency: 'base.f', instrument: 'piano' },
    { id: 2, startTime: '[1].t', duration: '[1].d', frequency: '(5/4) * [1].f', instrument: 'piano' },
    { id: 3, startTime: '[1].t', duration: '[1].d', frequency: '(3/2) * [1].f', instrument: 'piano' },
    { id: 4, startTime: '[1].t', duration: '[1].d', frequency: '(7/4) * [1].f', instrument: 'piano' },
    { id: 5, startTime: '([1].t + [1].d)', duration: 'base.d * 2', frequency: '2 * [1].f', instrument: 'violin' },
  ],
};
const mod = await Module.loadFromJSON(srcScore);
mod.evaluateModule();

// 1. Export MPE MIDI -> parse -> interpret in all 3 modes
const midiBytes = encodeMidi(planMidi(mod, { layout: 'mpe', bendRange: 2, ppq: 960, title: 'Harm7 Test' }));
const parsed = parseMidiBytes(midiBytes);
assert.equal(parsed.notes.length, 5);
assert.equal(parsed.tracks.length, 2);

const asJi7 = interpretMidiToRmt(parsed, { pitchMode: 'adaptive-ji', primeLimit: 7, tonicMidi: 60 });
assert.equal(asJi7.stats.noteCount, 5);
assert.equal(asJi7.stats.exactPercent, 100);
const jiMod = await Module.loadFromJSON(asJi7.score);
jiMod.evaluateModule();
assert.ok(Object.values(jiMod.notes).some((n) => n.id !== 0 && !n.properties.measure && /\(7\/4\)/.test(n.getExpressionSource('frequency') || '')));

const asMpe = interpretMidiToRmt(parsed, { pitchMode: 'mpe-rational', tonicMidi: 60, toleranceCents: 2.0 });
assert.ok(asMpe.stats.maxCentShift < 2.0, `Expected <2c error on MPE rational decode, got ${asMpe.stats.maxCentShift}c`);

const asTet = interpretMidiToRmt(parsed, { pitchMode: 'tet-12', tonicMidi: 60 });
assert.ok(asTet.score.notes.some((n) => typeof n.frequency === 'string' && n.frequency.includes('2^(')));
console.log(`  ✓ MIDI/MPE round-trip (adaptive-ji 7L, mpe-rational maxErr=${asMpe.stats.maxCentShift}¢, exact 12-TET)`);

// 2. Scala .scl / .kbm export preserving exact fractions + re-import round-trip
const { scl, kbm, stepCount } = exportScalaScl(mod, 'Harm7');
assert.equal(stepCount, 4); // 5/4, 3/2, 7/4, 2/1
assert.ok(scl.includes('5/4') && scl.includes('3/2') && scl.includes('7/4') && scl.includes('2/1'));
assert.ok(kbm.includes('261.625565'));
const reparsedScl = parseScalaScl(scl);
assert.equal(reparsedScl.count, 4);
const sclScore = scalaToRmtScore(reparsedScl, 264);
const sclMod = await Module.loadFromJSON(sclScore);
sclMod.evaluateModule();
assert.equal(X.toText(sclMod.notes[2].getExactVariable('frequency')), '330'); // 264 * 5/4
console.log('  ✓ Scala .scl/.kbm export & exact-ratio import round-trip verified');

// 3. AnaMark .tun v2 & MTS Bulk SysEx (.syx) checksum
const tun = exportAnaMarkTun(mod, 'Harm7');
assert.ok(tun.includes('Format= "AnaMark-TUN"') && tun.includes('note 0=') && tun.includes('note 127='));
const syx = exportMtsSysex(mod, 'Harm7', 0);
assert.equal(syx.byteLength, 408);
assert.equal(syx[0], 0xF0);
assert.equal(syx[407], 0xF7);
let chk = 0;
for (let i = 1; i <= 405; i++) chk ^= syx[i];
assert.equal(syx[406], chk & 0x7F, 'Invalid MTS SysEx XOR checksum');
console.log('  ✓ AnaMark .tun v2 and 408-byte MTS .syx checksum verified');

// 4. DAWproject ZIP, MusicXML 4.0, MIDI 2.0 UMP Pitch 7.9, and .rmt.zip
const dawZip = exportDawProjectZip(mod, 'Harm7');
assert.equal(dawZip[0], 0x50);
assert.equal(dawZip[1], 0x4B);
const dawText = new TextDecoder().decode(dawZip);
assert.ok(dawText.includes('project.xml') && dawText.includes('expression="transpose"') && dawText.includes('RealPoint'));

const mxml = exportMusicXml(mod, 'Harm7');
assert.ok(mxml.includes('<score-partwise version="4.0">') && mxml.includes('7/4') && mxml.includes('piano') && mxml.includes('violin'));

const ump = exportMidi2Ump(mod, 960);
assert.equal(String.fromCharCode(...ump.subarray(0, 8)), 'SMF2CLIP');
assert.ok(ump.byteLength > 12 + 5 * 2 * 12 - 1);

const rmtZip = exportPortableRmtZip(mod, 'Harm7');
const rmtText = new TextDecoder().decode(rmtZip);
assert.ok(rmtText.includes('manifest.json') && rmtText.includes('score.json'));
assert.ok(!rmtText.includes('score.rmtb'), '.rmt.zip must not include removed score.rmtb binary cache');
console.log('  ✓ .dawproject, MusicXML 4.0, MIDI 2.0 UMP (SMF2CLIP), and .rmt.zip verified');

// M11: Verify exported MusicXML for canon.json splits polyphony into exact 1920-tick voices with <backup>.
{
  const canonJson = JSON.parse(readFileSync(new URL('../public/modules/custom/canon.json', import.meta.url), 'utf8'));
  const canonMod = await Module.loadFromJSON(canonJson);
  canonMod.evaluateModule();
  const xml = exportMusicXml(canonMod, 'Canon');
  assert.ok(xml.includes('<backup><duration>1920</duration></backup>'), 'Expected <backup> in polyphonic canon MusicXML');
  const measureMatches = [...xml.matchAll(/<measure number="(\d+)">([\s\S]*?)<\/measure>/g)];
  assert.ok(measureMatches.length >= 4);
  for (const [, num, body] of measureMatches) {
    let cursor = 0;
    for (const tok of body.matchAll(/<(note|backup)>([\s\S]*?)<\/\1>/g)) {
      const kind = tok[1];
      const inner = tok[2];
      const dm = inner.match(/<duration>(\d+)<\/duration>/);
      const dur = dm ? Number(dm[1]) : 0;
      if (kind === 'backup') {
        assert.equal(cursor, 1920, `Measure ${num} voice ended at ${cursor} != 1920 before <backup>`);
        cursor -= dur;
      } else if (!inner.includes('<chord/>')) {
        cursor += dur;
      }
      assert.ok(cursor >= 0 && cursor <= 1920, `Measure ${num} cursor out of bounds: ${cursor}`);
    }
    assert.equal(cursor, 1920, `Measure ${num} final voice ended at ${cursor} != 1920`);
  }
  console.log(`  ✓ M11 MusicXML export exact across all ${measureMatches.length} polyphonic measures of canon.json`);
}

// Low MIDI 2.0: simultaneous 1/1 and 81/80 share base semitone 60 yet receive distinct UMP note indices & Pitch 7.9 values.
{
  const commaMod = await Module.loadFromJSON({
    baseNote: { frequency: '263', startTime: '0', duration: '1/2' },
    notes: [
      { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f', instrument: 'piano' },
      { id: 2, startTime: 'base.t', duration: 'base.d', frequency: '(81/80) * base.f', instrument: 'piano' },
    ],
  });
  commaMod.evaluateModule();
  const bytes = exportMidi2Ump(commaMod, 960);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const umpWords = (mt: number): number => {
    if (mt === 0x5 || mt >= 0xD) return 4;
    if (mt === 0xB || mt === 0xC) return 3;
    if (mt === 0x3 || mt === 0x4 || (mt >= 0x8 && mt <= 0xA)) return 2;
    return 1;
  };
  let hasStartOfClip = false;
  let hasSetTempo = false;
  let hasEndOfClip = false;
  const noteOns: Array<{ idx: number; pitch79: number }> = [];
  let off = 8;
  while (off + 4 <= bytes.byteLength) {
    const w0 = dv.getUint32(off, false);
    const words = umpWords(w0 >>> 28);
    assert.ok(off + words * 4 <= bytes.byteLength, `Truncated UMP packet at byte ${off}`);
    if (w0 === 0xF0200000) hasStartOfClip = true;
    else if (w0 === 0xD0100000) hasSetTempo = true;
    else if (w0 === 0xF0210000) hasEndOfClip = true;
    else if ((w0 >>> 20) === 0x409) {
      const w1 = dv.getUint32(off + 4, false);
      noteOns.push({ idx: (w0 >>> 8) & 0x7F, pitch79: w1 & 0xFFFF });
    }
    off += words * 4;
  }
  assert.equal(off, bytes.byteLength, 'UMP clip stream should terminate on packet boundary');
  assert.ok(hasStartOfClip && hasSetTempo && hasEndOfClip, 'SMF2CLIP must include Start of Clip, Flex Data Set Tempo, and End of Clip packets');
  assert.equal(noteOns.length, 2);
  assert.notEqual(noteOns[0].idx, noteOns[1].idx, 'Simultaneous 1/1 and 81/80 must get distinct UMP note indices');
  assert.notEqual(noteOns[0].pitch79, noteOns[1].pitch79, 'Simultaneous 1/1 and 81/80 must get distinct Pitch 7.9 values');
  console.log('  ✓ MIDI 2.0 UMP allocates distinct note indices for simultaneous 1/1 and 81/80');
}

// M12: SMPTE header division, MPE channel 10 retention, and drift-free preserveHumanTiming.
{
  // Build minimal SMF Format 0 with SMPTE -25 fps × 40 ticks/frame = 1000 ticks/sec, note on ch 10 (index 9) from t=500..1500.
  const track = new Uint8Array([
    0x00, 0xB0, 101, 0, 0x00, 0xB0, 100, 6, 0x00, 0xB0, 6, 15, // MPE MCM RPN 0x0006
    0x83, 0x74, 0x99, 60, 100,                                  // dt=500, ch 9 note 60 on
    0x87, 0x68, 0x89, 60, 0,                                    // dt=1000, ch 9 note 60 off
    0x00, 0xFF, 0x2F, 0x00,                                     // EOT
  ]);
  const smf = new Uint8Array(14 + 8 + track.length);
  smf.set([0x4D, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0xE7, 40], 0); // -25 = 0xE7
  smf.set([0x4D, 0x54, 0x72, 0x6B, 0, 0, 0, track.length], 14);
  smf.set(track, 22);
  const parsed = parseMidiBytes(smf);
  assert.ok(Math.abs(parsed.notes[0].startSec - 0.5) < 1e-4, `SMPTE startSec expected 0.5, got ${parsed.notes[0].startSec}`);
  assert.ok(Math.abs(parsed.notes[0].endSec - 1.5) < 1e-4, `SMPTE endSec expected 1.5, got ${parsed.notes[0].endSec}`);
  const interp = interpretMidiToRmt(parsed, { pitchMode: 'adaptive-ji' });
  assert.equal(interp.stats.noteCount, 1, 'Channel 10 must be preserved when MPE MCM is present');

  // Drift-free preserveHumanTiming: 8 sequential beats each delayed by +10 ms should all stay +10 ms (not +80 ms).
  const fakeParsed = {
    format: 1,
    ppq: 480,
    bpm: 120,
    timeSigNum: 4,
    timeSigDen: 4,
    tracks: [{ index: 0, name: 'Lead', noteCount: 8, program: 0, instrument: 'piano' }],
    tempos: [{ tick: 0, usPerQuarter: 500_000 }],
    notes: Array.from({ length: 8 }, (_, i) => ({
      track: 0, channel: 0, key: 60, bendSemitones: 0, velocity: 90,
      startTick: i * 480 + 10, endTick: (i + 1) * 480 + 10,
      startSec: i * 0.5 + 0.01, endSec: (i + 1) * 0.5 + 0.01, program: 0,
    })),
  };
  const hum = interpretMidiToRmt(fakeParsed, { preserveHumanTiming: true, rhythmGrid: '16' });
  const humMod = await Module.loadFromJSON(hum.score);
  humMod.evaluateModule();
  const eighthStart = X.toNumber(humMod.notes[8].getExactVariable('startTime')!);
  assert.ok(Math.abs(eighthStart - 3.51) < 0.002, `8th humanized note drifted to ${eighthStart}s (expected 3.51s)`);
  console.log('  ✓ M12 SMPTE header, MPE ch 10 retention, and drift-free micro-timing verified');
}

// M13 SFZ same-line opcodes after sample= & friendly Scala error message.
{
  const regions = parseSfzText('<region> sample=Grand Piano C4.wav lokey=48 hikey=64 pitch_keycenter=60');
  assert.equal(regions.length, 1);
  assert.equal(regions[0].sample, 'Grand Piano C4.wav');
  assert.equal(regions[0].lokey, 48);
  assert.equal(regions[0].hikey, 64);
  assert.equal(regions[0].pitchKeycenter, 60);
  assert.throws(() => parseScalaScl('Bad\n1\nabc/def\n'), /Invalid ratio "abc\/def" on Scala step line 3/);
  console.log('  ✓ M13 SFZ same-line opcodes after sample= and friendly Scala errors verified');
}

console.log('\nAll interop checks passed.');
