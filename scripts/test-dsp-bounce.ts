#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Module } from '../src/module.ts';
import { collectBounceEvents, renderScoreWav, renderScoreStemsZip } from '../src/audio/dsp-worklet-host.ts';
import { parseSfzText } from '../src/audio/sfz-sf2-loader.ts';
import { encodeStereoWav, measureStereoStats, normalizeStereo, wrapLoopTail } from '../src/audio/wav-encoder.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const rawBuf = readFileSync(join(root, 'public/wasm/rmt_dsp.wasm'));
const wasmBytes = rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength);

const score = {
  baseNote: { frequency: '263', startTime: '0', duration: '1/4' },
  notes: [
    { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f', instrument: 'studio-grand' },
    { id: 2, startTime: 'base.t', duration: 'base.d', frequency: '(5/4) * base.f', instrument: 'studio-grand' },
    { id: 3, startTime: '[1].t + [1].d', duration: 'base.d', frequency: '(3/2) * base.f', instrument: 'studio-pipe-organ' },
  ],
};

console.log('Rust DSP offline bounce, WAV, ZIP stems & SFZ parser checks');

const mod = await Module.loadFromJSON(score);
mod.evaluateModule();

// 1. Deterministic bit-identical 24-bit WAV output
const wavA = await renderScoreWav(mod, { sampleRate: 44100, bitDepth: 24, tailSec: 0.3, wasmBytesOverride: wasmBytes.slice(0) });
const wavB = await renderScoreWav(mod, { sampleRate: 44100, bitDepth: 24, tailSec: 0.3, wasmBytesOverride: wasmBytes.slice(0) });
assert.equal(String.fromCharCode(...wavA.subarray(0, 4)), 'RIFF');
assert.equal(String.fromCharCode(...wavA.subarray(8, 12)), 'WAVE');
const hashA = createHash('sha256').update(wavA).digest('hex');
const hashB = createHash('sha256').update(wavB).digest('hex');
assert.equal(hashA, hashB, 'Offline Rust DSP bounce must be deterministic');
console.log(`  ✓ 24-bit WAV deterministic (${(wavA.byteLength / 1024).toFixed(1)} KB, sha256=${hashA.slice(0, 12)}…)`);

// 2. 16-bit TPDF and 32-bit float headers
const l = new Float32Array(128).fill(0.25);
const r = new Float32Array(128).fill(-0.25);
const w16 = encodeStereoWav(l, r, 48000, 16);
const w32 = encodeStereoWav(l, r, 48000, 32);
assert.equal(new DataView(w16.buffer).getUint16(20, true), 1);
assert.equal(new DataView(w32.buffer).getUint16(20, true), 3);
normalizeStereo(l, r, -14, -1.0);
assert.ok(measureStereoStats(l, r).peakDbfs <= -0.95);
const wrapped = wrapLoopTail(new Float32Array([0.1, 0.2, 0.3, 0.4]), new Float32Array([0.1, 0.2, 0.3, 0.4]), 2);
assert.ok(Math.abs(wrapped.left[0] - 0.4) < 1e-6);
console.log('  ✓ 16-bit PCM, 32-bit float WAV, LUFS normalize & loop tail wrap verified');

// 3. Multi-track ZIP stems bundle contains master + 2 distinct instrument WAVs
const zip = await renderScoreStemsZip(mod, { sampleRate: 44100, bitDepth: 16, tailSec: 0.2, wasmBytesOverride: wasmBytes.slice(0) });
assert.equal(zip.bytes[0], 0x50);
assert.equal(zip.bytes[1], 0x4B);
assert.deepEqual(zip.files, ['master.wav', 'stems/studio-grand.wav', 'stems/studio-pipe-organ.wav']);
console.log(`  ✓ multi-track ZIP stems built (${zip.files.join(', ')})`);

// 4. SFZ v2 directive parsing + path traversal rejection
const regions = parseSfzText(`
  // Multi-velocity piano excerpt
  <control> default_path=samples/
  <global> ampeg_release=0.35
  <group> lovel=0 hivel=64 seq_length=2 seq_position=1
  <region> key=c4 sample=C4_p_rr1.wav tune=-4
  <region> key=g4 sample=../../etc/passwd
  <region> lokey=65 hikey=72 pitch_keycenter=69 loop_mode=loop_continuous loop_start=100 loop_end=900 sample=A4_p.wav
`);
assert.equal(regions.length, 2, 'Path traversal entry must be dropped');
assert.equal(regions[0].pitchKeycenter, 60);
assert.equal(regions[0].sample, 'samples/C4_p_rr1.wav');
assert.equal(regions[0].seqLength, 2);
assert.equal(regions[1].loopMode, 'loop_continuous');
console.log('  ✓ SFZ v2 parser handles inheritance, round-robin, loops & rejects path traversal');

// 5. Memoized instrument resolution keeps dense chained custom scores fast in offline bounce
const grainJson = JSON.parse(readFileSync(join(root, 'public/modules/custom/a-grain.json'), 'utf8'));
const grainMod = await Module.loadFromJSON(grainJson);
grainMod.evaluateModule();
const tBounce0 = performance.now();
const grainBounce = collectBounceEvents(grainMod);
const bounceCollectMs = performance.now() - tBounce0;
assert.equal(grainBounce.events.length, 1521, 'Expected all 1,521 sounding notes from custom/a-grain.json');
assert.equal(grainBounce.instruments.length, 8, 'Expected all 8 instruments from custom/a-grain.json');
assert.ok(bounceCollectMs < 500, `collectBounceEvents on chained 1,521-note score took ${bounceCollectMs.toFixed(1)} ms`);
console.log(`  ✓ chained 1,521-note score collected for bounce in ${bounceCollectMs.toFixed(1)} ms (${grainBounce.instruments.length} instruments)`);

const kyotoJson = JSON.parse(readFileSync(join(root, 'public/modules/custom/glass-rain-kyoto.json'), 'utf8'));
const kyotoMod = await Module.loadFromJSON(kyotoJson);
kyotoMod.evaluateModule();
const tKyoto0 = performance.now();
const kyotoBounce = collectBounceEvents(kyotoMod);
const kyotoCollectMs = performance.now() - tKyoto0;
assert.equal(kyotoBounce.events.length, 426, 'Expected all 426 sounding notes from custom/glass-rain-kyoto.json');
assert.equal(kyotoBounce.instruments.length, 6, 'Expected all 6 instruments from custom/glass-rain-kyoto.json');
assert.ok(kyotoCollectMs < 250, `collectBounceEvents on custom/glass-rain-kyoto.json took ${kyotoCollectMs.toFixed(1)} ms`);
console.log(`  ✓ custom/glass-rain-kyoto.json collected for bounce in ${kyotoCollectMs.toFixed(1)} ms (${kyotoBounce.instruments.length} instruments)`);

const promJson = JSON.parse(readFileSync(join(root, 'public/modules/custom/prometheus-odyssey.json'), 'utf8'));
const promMod = await Module.loadFromJSON(promJson);
promMod.evaluateModule();
const tProm0 = performance.now();
const promBounce = collectBounceEvents(promMod);
const promCollectMs = performance.now() - tProm0;
assert.equal(promBounce.events.length, 290, 'Expected all 290 sounding notes from custom/prometheus-odyssey.json');
assert.equal(promBounce.instruments.length, 9, 'Expected all 9 instruments from custom/prometheus-odyssey.json');
assert.ok(promCollectMs < 250, `collectBounceEvents on custom/prometheus-odyssey.json took ${promCollectMs.toFixed(1)} ms`);
console.log(`  ✓ custom/prometheus-odyssey.json collected for bounce in ${promCollectMs.toFixed(1)} ms (${promBounce.instruments.length} instruments)`);

console.log('\nAll DSP audio & bounce checks passed.');
