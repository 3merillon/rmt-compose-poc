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
      // Closed progressions ending on degree '1' in tonic-anchored mode must resolve back to exact base.f across ALL tunings (incl. 12-TET, M7)!
      if (commaMode === 'tonic-anchored' && prog.resolution === 'closed' && prog.steps[prog.steps.length - 1].d === '1') {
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

// Verify 12-TET & Bohlen-Pierce chord inversions and bass-triad voicings (H4).
const isThreeSmooth = (v: bigint): boolean => {
  let x = v < 0n ? -v : v;
  if (x === 0n) return false;
  while (x % 2n === 0n) x /= 2n;
  while (x % 3n === 0n) x /= 3n;
  return x === 1n;
};
const VOICINGS = ['close', 'drop-2', 'bass-triad'] as const;
let voicingChecks = 0;
for (const shape of CHORD_SHAPES) {
  if (shape.tet12) {
    for (const voicing of VOICINGS) {
      for (let inv = 0; inv < Math.min(4, shape.tet12.length); inv++) {
        const res = compileChordScore(shape, { tuning: 'tet-12', voicing, inversion: inv });
        const mod = await Module.loadFromJSON(res.score);
        mod.evaluateModule();
        const baseHz = X.toNumber(mod.baseNote.getExactVariable('frequency')!);
        // Invert sorted voices first (avoiding unisons on wide chords), then apply drop-2 / bass-triad.
        const steps: readonly number[] = shape.tet12;
        const count = steps.length;
        const octs = new Array<number>(count).fill(0);
        const order = Array.from({ length: count }, (_, i) => i).sort((a, b) => steps[a] - steps[b] || a - b);
        if (inv > 0) {
          const bass = steps[order[inv]];
          const collides = (idx: number): boolean => steps.some((s: number, j: number) => j !== idx && s + octs[j] * 12 === steps[idx] + octs[idx] * 12);
          for (let i = 0; i < inv; i++) {
            const idx = order[i];
            while (steps[idx] + octs[idx] * 12 <= bass || collides(idx)) octs[idx] += 1;
          }
        }
        const invOrder = Array.from({ length: count }, (_, i) => i).sort(
          (a, b) => (steps[a] + octs[a] * 12) - (steps[b] + octs[b] * 12) || a - b,
        );
        if (voicing === 'drop-2' && count >= 3) octs[invOrder[count - 2]] -= 1;
        else if (voicing === 'bass-triad') octs[invOrder[0]] -= 1;
        for (let i = 0; i < count; i++) {
          const gotCents = 1200 * Math.log2(X.toNumber(mod.notes[i + 1].getExactVariable('frequency')!) / baseHz);
          const wantCents = (steps[i] + octs[i] * 12) * 100;
          assert.ok(Math.abs(gotCents - wantCents) < 1e-4, `${shape.id} tet-12 ${voicing} inv=${inv} note ${i + 1}: got ${gotCents.toFixed(2)}¢ want ${wantCents}¢`);
        }
        voicingChecks++;
      }
    }
    // Verify pyth-3 produces strictly 3-limit ratios for all 12-tone shapes (M9).
    const pyth = compileChordScore(shape, { tuning: 'pyth-3', voicing: 'close', inversion: 0 });
    assert.equal(pyth.isMicrotonalFallback, false, `${shape.id} pyth-3 should not be a fallback`);
    const pMod = await Module.loadFromJSON(pyth.score);
    pMod.evaluateModule();
    const pBase = pMod.baseNote.getExactVariable('frequency')!;
    for (let i = 0; i < shape.tet12.length; i++) {
      const rel = X.div(pMod.notes[i + 1].getExactVariable('frequency')!, pBase);
      assert.ok(!X.isIrrational(rel) && !X.isApprox(rel), `${shape.id} pyth-3 note ${i + 1} must be exact rational`);
      assert.ok(isThreeSmooth(rel.n) && isThreeSmooth(rel.d), `${shape.id} pyth-3 note ${i + 1} expected 3-limit, got ${rel.n}/${rel.d}`);
    }
  } else if (shape.bp13) {
    const res = compileChordScore(shape, { tuning: 'tet-12', voicing: 'close', inversion: 1 });
    const mod = await Module.loadFromJSON(res.score);
    mod.evaluateModule();
    const baseHz = X.toNumber(mod.baseNote.getExactVariable('frequency')!);
    const stepCents = 1200 * Math.log2(3) / 13;
    const bpSteps = shape.bp13;
    const bpOrder = Array.from({ length: bpSteps.length }, (_, i) => i).sort((a, b) => bpSteps[a] - bpSteps[b] || a - b);
    const bpShifts = new Array<number>(bpSteps.length).fill(0);
    if (bpSteps.length > 1) {
      const idx = bpOrder[0];
      const bass = bpSteps[bpOrder[1]];
      while (
        bpSteps[idx] + bpShifts[idx] * 13 <= bass
        || bpSteps.some((s, j) => j !== idx && s + bpShifts[j] * 13 === bpSteps[idx] + bpShifts[idx] * 13)
      ) {
        bpShifts[idx] += 1;
      }
    }
    for (let i = 0; i < bpSteps.length; i++) {
      const gotCents = 1200 * Math.log2(X.toNumber(mod.notes[i + 1].getExactVariable('frequency')!) / baseHz);
      const wantCents = (bpSteps[i] + bpShifts[i] * 13) * stepCents;
      assert.ok(Math.abs(gotCents - wantCents) < 1e-4, `${shape.id} bp-13 inv=1 note ${i + 1}: got ${gotCents.toFixed(2)}¢ want ${wantCents.toFixed(2)}¢`);
    }
    assert.ok(res.ratioLabel.includes('13-ED3'), `${shape.id} under tet-12 should report 13-ED3 label, got ${res.ratioLabel}`);
    voicingChecks++;
  }
}
for (const prog of PROGRESSION_CATALOG) {
  const numCount = prog.numerals.split(/[–—]/).length;
  assert.equal(numCount, prog.steps.length, `${prog.id}: numeral count (${numCount}) != step count (${prog.steps.length}) [${prog.numerals}]`);
  const all12Tone = prog.steps.every((st) => Boolean(CHORD_SHAPES.find((c) => c.id === st.s)?.tet12));
  if (all12Tone) {
    const pythPure = compileProgressionScore(prog, { tuning: 'pyth-3', commaMode: 'pure-chain' });
    const pMod = await Module.loadFromJSON(pythPure.score);
    pMod.evaluateModule();
    const pBase = pMod.baseNote.getExactVariable('frequency')!;
    for (const n of Object.values(pMod.notes)) {
      if (n.id === 0) continue;
      const rel = X.div(n.getExactVariable('frequency')!, pBase);
      assert.ok(!X.isIrrational(rel) && !X.isApprox(rel), `${prog.id} pyth-3 pure-chain note ${n.id} must be rational`);
      assert.ok(isThreeSmooth(rel.n) && isThreeSmooth(rel.d), `${prog.id} pyth-3 pure-chain note ${n.id} left 3-limit: ${rel.n}/${rel.d}`);
    }
  }
}
const zimmer = PROGRESSION_CATALOG.find((p) => p.id === 'flm-zimmer');
if (zimmer) {
  const zPure = compileProgressionScore(zimmer, { tuning: 'ji-5', commaMode: 'pure-chain' });
  assert.ok(zPure.driftRatio !== null, 'Expected flm-zimmer in pure-chain mode to report non-zero comma drift');
}

console.log(`  ✓ ${chordBuilds} chord variants + ${voicingChecks} 12-TET/BP voicings + 3-limit Pythagorean checks passed`);
console.log(`  ✓ ${progBuilds} progression variants verified cleanly across all 4 tunings × 2 comma modes`);
console.log(`  ✓ Syntonic comma pump (80/81 = ${pumpPure.driftCents}¢) and enharmonic diesis (125/128 = ${medPure.driftCents}¢) verified exact`);
console.log('All harmony template checks passed.');
