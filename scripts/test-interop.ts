#!/usr/bin/env node
import assert from 'node:assert/strict';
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

const rmtZip = exportPortableRmtZip(mod, 'Harm7', new Uint8Array([0x52, 0x4D, 0x54, 0x42]));
const rmtText = new TextDecoder().decode(rmtZip);
assert.ok(rmtText.includes('manifest.json') && rmtText.includes('score.json') && rmtText.includes('score.rmtb'));
console.log('  ✓ .dawproject, MusicXML 4.0, MIDI 2.0 UMP (SMF2CLIP), and .rmt.zip verified');

console.log('\nAll interop checks passed.');
