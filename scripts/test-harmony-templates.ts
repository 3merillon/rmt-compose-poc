#!/usr/bin/env node
import assert from 'node:assert/strict';
import { CHORD_SHAPES, PROGRESSION_CATALOG, type TuningProfile, type CommaMode } from '../src/library/harmony-templates.ts';
import { compileChordScore, compileProgressionScore } from '../src/library/template-compiler.ts';
import { Module } from '../src/module.ts';
import * as X from '../src/value/exact.ts';

const TUNINGS: TuningProfile[] = ['ji-5', 'ji-7', 'pyth-3', 'tet-12'];
const COMMAS: CommaMode[] = ['tonic-anchored', 'pure-chain'];

console.log(`Harmony template checks (${CHORD_SHAPES.length} chords, ${PROGRESSION_CATALOG.length} progressions)`);
assert.ok(CHORD_SHAPES.length >= 55, `Expected >= 55 chord shapes, got ${CHORD_SHAPES.length}`);
assert.ok(PROGRESSION_CATALOG.length >= 110, `Expected >= 110 progressions, got ${PROGRESSION_CATALOG.length}`);

let chordBuilds = 0;
const chordIds = new Set<string>();
for (const shape of CHORD_SHAPES) {
  assert.ok(!chordIds.has(shape.id), `Duplicate chord id ${shape.id}`);
  chordIds.add(shape.id);
  for (const tuning of TUNINGS) {
    const res = compileChordScore(shape, { tuning, voicing: 'close', inversion: 0 });
    const mod = await Module.loadFromJSON(res.score);
    mod.evaluateModule();
    for (const n of Object.values(mod.notes)) {
      if (n.id === 0) continue;
      const f = n.getExactVariable('frequency');
      assert.ok(f && X.toNumber(f) > 0, `Chord ${shape.id} (${tuning}) note ${n.id} invalid pitch`);
    }
    chordBuilds++;
  }
}

let progBuilds = 0;
const progIds = new Set<string>();
for (const prog of PROGRESSION_CATALOG) {
  assert.ok(!progIds.has(prog.id), `Duplicate progression id ${prog.id}`);
  progIds.add(prog.id);
  for (const tuning of TUNINGS) {
    for (const commaMode of COMMAS) {
      const res = compileProgressionScore(prog, { tuning, commaMode, voicing: 'voice-led' });
      const baseFreqRefs = res.score.notes.filter((n) => typeof n.frequency === 'string' && /\bbase\.f\b/.test(n.frequency));
      assert.equal(baseFreqRefs.length, 1, `${prog.id} (${tuning}/${commaMode}): expected 1 base.f ref`);
      assert.equal(baseFreqRefs[0].id, 1, `${prog.id}: note 1 must hold the sole base.f ref`);

      const mod = await Module.loadFromJSON(res.score);
      mod.evaluateModule();
      const baseF = mod.baseNote.getExactVariable('frequency')!;
      for (const n of Object.values(mod.notes)) {
        if (n.id === 0) continue;
        const f = n.getExactVariable('frequency');
        const d = n.getExactVariable('duration');
        assert.ok(f && X.toNumber(f) > 0, `${prog.id} note ${n.id} invalid freq`);
        assert.ok(d && X.toNumber(d) > 0, `${prog.id} note ${n.id} invalid dur`);
      }
      // Closed progressions ending on degree '1' in tonic-anchored mode must resolve back to exact base.f!
      if (commaMode === 'tonic-anchored' && prog.resolution === 'closed' && prog.steps[prog.steps.length - 1].d === '1' && tuning !== 'tet-12') {
        const lastId = (res.score.anchors as { landOnNoteId: number }).landOnNoteId;
        const lastF = mod.notes[lastId].getExactVariable('frequency')!;
        assert.ok(X.equals(lastF, baseF), `${prog.id} (${tuning}): expected exact tonic 1/1 return, got ${X.toText(X.div(lastF, baseF))}`);
        assert.equal(res.driftCents, 0);
      }
      progBuilds++;
    }
  }
}

// Verify famous syntonic comma pump in pure-chain mode on I-vi-ii-V-I!
const pump = PROGRESSION_CATALOG.find((p) => p.id === 'cls-1-6-2-5-1')!;
const pumpPure = compileProgressionScore(pump, { tuning: 'ji-5', commaMode: 'pure-chain' });
assert.equal(pumpPure.driftRatio, '80/81', `Expected 80/81 syntonic comma drift, got ${pumpPure.driftRatio}`);
assert.ok(Math.abs(pumpPure.driftCents - (-21.506)) < 0.01);

const pumpAnchored = compileProgressionScore(pump, { tuning: 'ji-5', commaMode: 'tonic-anchored' });
assert.equal(pumpAnchored.driftCents, 0);

// Verify Coltrane / Transcendent major-third enharmonic diesis (125/128) in pure-chain mode!
const mediant = PROGRESSION_CATALOG.find((p) => p.id === 'flm-transcend')!;
const medPure = compileProgressionScore(mediant, { tuning: 'ji-5', commaMode: 'pure-chain' });
assert.equal(medPure.driftRatio, '125/128', `Expected 125/128 enharmonic diesis drift, got ${medPure.driftRatio}`);

// Verify exact irrational 12-TET compilation!
const iiVI = PROGRESSION_CATALOG.find((p) => p.id === 'jz-251-maj')!;
const iiVITet = compileProgressionScore(iiVI, { tuning: 'tet-12', commaMode: 'tonic-anchored' });
const modTet = await Module.loadFromJSON(iiVITet.score);
modTet.evaluateModule();
assert.ok(X.isIrrational(modTet.notes[1].getExactVariable('frequency')), '12-TET ii root should be exact irrational 2^(1/6)');

console.log(`  ✓ ${chordBuilds} chord variants verified cleanly across all 4 tunings`);
console.log(`  ✓ ${progBuilds} progression variants verified cleanly across all 4 tunings × 2 comma modes`);
console.log(`  ✓ Syntonic comma pump (80/81 = ${pumpPure.driftCents}¢) and enharmonic diesis (125/128 = ${medPure.driftCents}¢) verified exact`);
console.log('All harmony template checks passed.');
