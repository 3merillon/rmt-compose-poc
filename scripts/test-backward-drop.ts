#!/usr/bin/env node
import assert from 'node:assert/strict';
import Fraction from 'fraction.js';
import { Module } from '../src/module.ts';
import * as X from '../src/value/exact.ts';
import {
  normalizeDropMode,
  isBackwardDropMode,
  analyzeModulePlacement,
  planModulePlacement,
  applyPlacementPlan,
} from '../src/module-placement.ts';
import { PROGRESSION_CATALOG } from '../src/library/harmony-templates.ts';
import { compileProgressionScore } from '../src/library/template-compiler.ts';

async function loadScore(json: unknown): Promise<Module> {
  const prev = console.info;
  console.info = () => {};
  try {
    const m = await Module.loadFromJSON(json as Parameters<typeof Module.loadFromJSON>[0]);
    m.evaluateModule();
    return m;
  } finally {
    console.info = prev;
  }
}

const fifthInterval = {
  baseNote: { frequency: '263', startTime: '0', duration: '1' },
  notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: '(3/2) * base.f', color: 'rgba(242,167,27,0.7)' }],
};

const etFifthInterval = {
  baseNote: { frequency: '263', startTime: '0', duration: '1' },
  notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: '2^(7/12) * base.f', color: 'rgba(155,109,255,0.7)' }],
};

const twoChordCadence = {
  baseNote: { frequency: '263', startTime: '0', duration: '1/2' },
  anchors: { landOnNoteId: 3, endPitchNoteId: 3, resolvesToBase: true },
  notes: [
    { id: 1, startTime: '(base.t)', duration: 'base.d * 2', frequency: '(3/2) * base.f', color: 'rgba(220,60,60,0.7)' },
    { id: 2, startTime: '[1].t', duration: '[1].d', frequency: '(5/4) * [1].f', color: 'rgba(0,200,80,0.7)' },
    { id: 3, startTime: '([1].t + [1].d)', duration: 'base.d * 2', frequency: '(2/3) * [1].f', color: 'rgba(128,128,128,0.7)' },
    { id: 4, startTime: '[3].t', duration: '[3].d', frequency: '(5/4) * [3].f', color: 'rgba(0,200,80,0.7)' },
  ],
};

console.log('Backward & forward module placement checks');

assert.equal(normalizeDropMode('end'), 'after');
assert.equal(normalizeDropMode('before'), 'before');
assert.equal(normalizeDropMode('land-on'), 'land-on');
assert.equal(normalizeDropMode('start'), 'start');
assert.equal(isBackwardDropMode('before'), true);
assert.equal(isBackwardDropMode('land-on'), true);
assert.equal(isBackwardDropMode('after'), false);

// 1. Before drop with ample headroom: pitch resolves onto target, tempo stays glued when base.d doubles.
{
  const host = await loadScore({
    baseNote: { frequency: '240', startTime: '0', duration: '1/2' },
    notes: [
      { id: 1, startTime: 'base.t + base.d * 6', duration: 'base.d * 2', frequency: '(3/2) * base.f' }, // t=3s, d=1s, f=360
    ],
  });
  const plan = await planModulePlacement(host, 1, fifthInterval, { mode: 'before', pitchAnchor: 'resolve' });
  assert.equal(plan.ok, true);
  assert.equal(plan.needsOverflowChoice, false);
  const added = applyPlacementPlan(host, plan);
  assert.equal(added.length, 1);
  const n = host.notes[added[0]];
  assert.equal(X.toText(n.getExactVariable('startTime')), '(5/2)');
  assert.equal(X.toText(n.getExactVariable('duration')), '(1/2)');
  // Climbing from n (240) to target [1] (360) is an exact 3/2 fifth.
  assert.equal(X.toText(n.getExactVariable('frequency')), '240');

  // Double base.d (tempo cut in half): n.t + n.d MUST remain equal to [1].t!
  host.baseNote.setVariable('durationString', '1');
  host.markNotesDirtyBatch([0]);
  host.evaluateModule();
  const nEnd = X.add(n.getExactVariable('startTime')!, n.getExactVariable('duration')!);
  assert.ok(X.equals(nEnd, host.notes[1].getExactVariable('startTime')!), 'Remains welded after tempo change');
  console.log('  ✓ 1. before drop with exact backward pitch resolution & tempo invariance');
}

// 2. Exact irrational 12-TET backward pitch inversion: 2^(7/12) before target yields 2^(5/12) / 2 * target.
{
  const host = await loadScore({
    baseNote: { frequency: '440', startTime: '0', duration: '1' },
    notes: [{ id: 1, startTime: 'base.t + 4 * base.d', duration: 'base.d', frequency: 'base.f' }],
  });
  const plan = await planModulePlacement(host, 1, etFifthInterval, { mode: 'before', pitchAnchor: 'resolve' });
  assert.equal(plan.approxPitchFallback, false);
  const [id] = applyPlacementPlan(host, plan);
  const ratioToTarget = X.div(host.notes[1].getExactVariable('frequency')!, host.notes[id].getExactVariable('frequency')!);
  const expected = X.pow(new Fraction(2), new Fraction(7, 12));
  assert.ok(X.equals(ratioToTarget, expected), `Expected 2^(7/12), got ${X.toText(ratioToTarget)}`);
  console.log('  ✓ 2. exact symbolic 12-TET radical pitch inversion');
}

// 3. Time-only backward mode (base pitch anchor).
{
  const host = await loadScore({
    baseNote: { frequency: '200', startTime: '0', duration: '1' },
    notes: [{ id: 1, startTime: 'base.t + 4 * base.d', duration: 'base.d', frequency: '(3/2) * base.f' }],
  });
  const plan = await planModulePlacement(host, 1, fifthInterval, { mode: 'before', pitchAnchor: 'base' });
  const [id] = applyPlacementPlan(host, plan);
  assert.equal(X.toText(host.notes[id].getExactVariable('frequency')), '300');
  assert.equal(X.toText(host.notes[id].getExactVariable('startTime')), '3');
  console.log('  ✓ 3. backward time-only pitch anchor (base.f)');
}

// 4. Land-on mode aligns cadence resolution chord onset directly onto target.t, with optional omitFinalRoot.
{
  const host = await loadScore({
    baseNote: { frequency: '240', startTime: '0', duration: '1/2' },
    notes: [{ id: 1, startTime: 'base.t + 4 * base.d', duration: 'base.d * 2', frequency: 'base.f' }], // t=2s
  });
  const plan = await planModulePlacement(host, 1, twoChordCadence, { mode: 'land-on', omitFinalRoot: true });
  assert.equal(plan.ok, true);
  assert.equal(plan.needsOverflowChoice, false);
  assert.deepEqual(plan.omittedNoteIds, [3]);
  const added = applyPlacementPlan(host, plan);
  assert.equal(added.length, 3);
  const starts = added.map((id) => X.toText(host.notes[id].getExactVariable('startTime'))).sort();
  assert.deepEqual(starts, ['1', '1', '2']);
  console.log('  ✓ 4. land-on cadence alignment with omitFinalRoot remapping dependent voices');
}

// 5. Overflow detection + shift piece forward (including forward chain, backward time chain, and barline alignment).
{
  const host = await loadScore({
    baseNote: { frequency: '240', startTime: '0', duration: '1' },
    notes: [
      { id: 10, startTime: 'base.t', duration: 'base.d * 4', measure: true },
      { id: 1, startTime: 'base.t + base.d', duration: 'base.d', frequency: 'base.f' },          // t=1
      { id: 2, startTime: '[1].t + [1].d', duration: 'base.d', frequency: '(5/4) * [1].f' },   // t=2
      { id: 3, startTime: '[2].t - base.d', duration: 'base.d', frequency: '(3/2) * [1].f' },  // t=1 (backward time ref)
    ],
  });
  const promptPlan = await planModulePlacement(host, 1, twoChordCadence, { mode: 'before' }); // span = 4 beats, target t = 1 -> deficit = 3 beats
  assert.equal(promptPlan.needsOverflowChoice, true);
  assert.equal(promptPlan.deficitBeats, 3);
  assert.equal(promptPlan.barAlignedShiftBeats, 4);
  assert.equal(promptPlan.canCompress, true);
  assert.equal(promptPlan.compressScaleText, '(1/4)');
  assert.equal(promptPlan.shiftInvariantWarnings.length, 0);

  // Shift exact (+3)
  const shiftPlan = await planModulePlacement(host, 1, twoChordCadence, { mode: 'before', overflow: 'shift' });
  const added = applyPlacementPlan(host, shiftPlan);
  assert.equal(X.toText(host.notes[1].getExactVariable('startTime')), '4');
  assert.equal(X.toText(host.notes[2].getExactVariable('startTime')), '5');
  assert.equal(X.toText(host.notes[3].getExactVariable('startTime')), '4');
  assert.equal(X.toText(host.notes[10].getExactVariable('startTime')), '3');
  const minAdded = Math.min(...added.map((id) => X.toNumber(host.notes[id].getExactVariable('startTime'))));
  const maxAdded = Math.max(...added.map((id) => X.toNumber(host.notes[id].getExactVariable('startTime')) + X.toNumber(host.notes[id].getExactVariable('duration'))));
  assert.equal(minAdded, 0);
  assert.equal(maxAdded, 4);
  console.log('  ✓ 5. overflow shift-forward exact across forward & backward time chains + barline calc');
}

// 6. Barline-aligned shift forward.
{
  const host = await loadScore({
    baseNote: { frequency: '240', startTime: '0', duration: '1' },
    notes: [
      { id: 10, startTime: 'base.t', duration: 'base.d * 4', measure: true },
      { id: 1, startTime: 'base.t + base.d', duration: 'base.d', frequency: 'base.f' },
    ],
  });
  const shiftPlan = await planModulePlacement(host, 1, twoChordCadence, { mode: 'before', overflow: 'shift', alignToMeasure: true });
  applyPlacementPlan(host, shiftPlan);
  assert.equal(X.toText(host.notes[10].getExactVariable('startTime')), '4');
  assert.equal(X.toText(host.notes[1].getExactVariable('startTime')), '5');
  console.log('  ✓ 6. barline-aligned shift rounds up to whole opening measure');
}

// 7. Compress phrase to fit [base.t, target.t] with exact rational scaling (piece start untouched).
{
  const host = await loadScore({
    baseNote: { frequency: '240', startTime: '0', duration: '1' },
    notes: [{ id: 1, startTime: 'base.t + base.d', duration: 'base.d', frequency: 'base.f' }], // available = 1, span = 4 -> scale 1/4
  });
  const compPlan = await planModulePlacement(host, 1, twoChordCadence, { mode: 'before', overflow: 'compress' });
  assert.equal(compPlan.ok, true);
  assert.equal(compPlan.compressScaleText, '(1/4)');
  const added = applyPlacementPlan(host, compPlan);
  assert.equal(X.toText(host.notes[1].getExactVariable('startTime')), '1');
  const first = host.notes[added[0]];
  const last = host.notes[added[2]];
  assert.equal(X.toText(first.getExactVariable('startTime')), '0');
  assert.equal(X.toText(first.getExactVariable('duration')), '(1/2)');
  assert.equal(X.toText(last.getExactVariable('startTime')), '(1/2)');
  assert.equal(X.toText(last.getExactVariable('duration')), '(1/2)');
  console.log('  ✓ 7. overflow compress-to-fit applies exact rational scaling without moving piece');
}

// 8. Dropping before a note at base.t disables compression cleanly.
{
  const host = await loadScore({
    baseNote: { frequency: '240', startTime: '0', duration: '1' },
    notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f' }],
  });
  const promptPlan = await planModulePlacement(host, 1, fifthInterval, { mode: 'before' });
  assert.equal(promptPlan.needsOverflowChoice, true);
  assert.equal(promptPlan.canCompress, false);
  const badComp = await planModulePlacement(host, 1, fifthInterval, { mode: 'before', overflow: 'compress' });
  assert.equal(badComp.ok, false);
  console.log('  ✓ 8. compress cleanly disabled when target starts at base.t');
}

// 9. Non-translation-invariant existing note raises shift warning.
{
  const host = await loadScore({
    baseNote: { frequency: '240', startTime: '1', duration: '1' },
    notes: [
      { id: 1, startTime: 'base.t + base.d', duration: 'base.d', frequency: '[1].t * 100' },
    ],
  });
  const promptPlan = await planModulePlacement(host, 1, twoChordCadence, { mode: 'before' });
  assert.ok(promptPlan.shiftInvariantWarnings.some((w) => w.noteId === 1), 'Expected shift-invariance warning for time-coupled frequency');
  console.log('  ✓ 9. dry-run flags non-translation-invariant existing note');
}

// 10. Affine analysis probe recognizes literal seconds + beat mixture.
{
  const affineMod = {
    baseNote: { frequency: '240', startTime: '0', duration: '1' },
    notes: [{ id: 1, startTime: 'base.t + 1/2', duration: 'base.d * 2', frequency: 'base.f' }],
  };
  const analysis = await analyzeModulePlacement(affineMod, new Fraction(1));
  assert.equal(analysis.nonLinearTiming, false);
  assert.equal(analysis.maxEnd.kind, 'affine');
  console.log('  ✓ 10. affine timing probe tracks mixed literal + base.d expressions');
}

// 11. Open cadence `cad-ii-v-open` in `before` mode resolves *into* target pitch (225, 300 -> 200 Hz),
// while `land-on` lands its final V chord directly onto target pitch (200 Hz).
{
  const openCad = PROGRESSION_CATALOG.find((p) => p.id === 'cad-ii-v-open')!;
  const compiled = compileProgressionScore(openCad, { tuning: 'ji-5', commaMode: 'tonic-anchored' });
  const hostBefore = await loadScore({
    baseNote: { frequency: '200', startTime: '0', duration: '1' },
    notes: [{ id: 1, startTime: 'base.t + base.d * 8', duration: 'base.d * 2', frequency: 'base.f' }],
  });
  const beforePlan = await planModulePlacement(hostBefore, 1, compiled.score, { mode: 'before', pitchAnchor: 'resolve' });
  assert.equal(beforePlan.ok, true);
  const addedBefore = applyPlacementPlan(hostBefore, beforePlan);
  const vRootOffset = ((compiled.score.anchors as { endPitchNoteId?: number } | undefined)?.endPitchNoteId ?? 4) - 1;
  const beforeRoots = [
    X.toNumber(hostBefore.notes[addedBefore[0]].getExactVariable('frequency')),
    X.toNumber(hostBefore.notes[addedBefore[vRootOffset]].getExactVariable('frequency')),
  ];
  assert.ok(Math.abs(beforeRoots[0] - 225) < 1e-6 && Math.abs(beforeRoots[1] - 300) < 1e-6, `Expected before roots [225, 300], got ${JSON.stringify(beforeRoots)}`);

  const hostLand = await loadScore({
    baseNote: { frequency: '200', startTime: '0', duration: '1' },
    notes: [{ id: 1, startTime: 'base.t + base.d * 8', duration: 'base.d * 2', frequency: 'base.f' }],
  });
  const landPlan = await planModulePlacement(hostLand, 1, compiled.score, { mode: 'land-on', pitchAnchor: 'resolve', omitFinalRoot: false });
  assert.equal(landPlan.ok, true);
  const addedLand = applyPlacementPlan(hostLand, landPlan);
  const landFinalHz = X.toNumber(hostLand.notes[addedLand[vRootOffset]].getExactVariable('frequency'));
  assert.ok(Math.abs(landFinalHz - 200) < 1e-6, `Expected land-on final root 200 Hz, got ${landFinalHz}`);
  console.log('  ✓ 11. open cadence cad-ii-v-open before-mode resolves toward 200 Hz (225, 300) and land-on lands on 200 Hz');
}

// 12. Per-note base.t shift-invariance probe detects a strictly interior unanchored note (outer bounds all shift by +10)
//     and also rejects a note whose pitch depends on base.t.
{
  const midFixed = {
    baseNote: { frequency: '200', startTime: '0', duration: '1' },
    notes: [
      { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f' },
      { id: 2, startTime: '15', duration: 'base.d', frequency: 'base.f * (5/4)' },
      { id: 3, startTime: 'base.t + base.d * 30', duration: 'base.d', frequency: 'base.f * (3/2)' },
    ],
  };
  const analysis = await analyzeModulePlacement(midFixed, new Fraction(1));
  assert.equal(analysis.timeShiftInvariant, false, 'Expected strictly interior fixed startTime to fail timeShiftInvariant');
  const pitchCoupled = {
    baseNote: { frequency: '200', startTime: '0', duration: '1' },
    notes: [
      { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f + [1].t * 10' },
    ],
  };
  const pitchAnalysis = await analyzeModulePlacement(pitchCoupled, new Fraction(1));
  assert.equal(pitchAnalysis.timeShiftInvariant, false, 'Expected pitch coupled to base.t to fail timeShiftInvariant');
  console.log('  ✓ 12. per-note base.t shift-invariance probe catches interior fixed startTime and pitch-time coupling');
}

console.log('\nAll backward drop placement checks passed.');
