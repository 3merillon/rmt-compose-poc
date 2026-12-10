#!/usr/bin/env node
import assert from 'node:assert/strict';
import { Module } from '../src/module.ts';
import * as X from '../src/value/exact.ts';
import {
  bestRationalApprox,
  invertSelectionRatios,
  retrogradeSelectionTiming,
  scaleSelectionDuration,
  splitNoteExact,
  repeatSelectionRelationally,
  rationalizeSelectionPitches,
  transposeSelectionByExpr,
} from '../src/editor/score-transforms.ts';

async function mk() {
  const m = await Module.loadFromJSON({
    baseNote: { frequency: '240', startTime: '0', duration: '1' },
    notes: [
      { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f' },
      { id: 2, startTime: '[1].t + [1].d', duration: 'base.d * 2', frequency: '(5/4) * base.f' },
      { id: 3, startTime: '[2].t + [2].d', duration: 'base.d', frequency: '(3/2) * base.f' },
    ],
  });
  m.evaluateModule();
  return m;
}

console.log('Musical transform unit checks');

// Invert ratios around note 1 (240): 5/4 -> 4/5 (192), 3/2 -> 2/3 (160)
{
  const m = await mk();
  invertSelectionRatios(m, [1, 2, 3]);
  m.markNotesDirtyBatch([1, 2, 3]);
  m.evaluateModule();
  assert.equal(X.toText(m.notes[1].getExactVariable('frequency')), '240');
  assert.equal(X.toText(m.notes[2].getExactVariable('frequency')), '192');
  assert.equal(X.toText(m.notes[3].getExactVariable('frequency')), '160');
  console.log('  ✓ invertSelectionRatios reflects ratios multiplicatively around pivot');
}

// Retrograde timing over [0, 4]: id 1 (d=1)->t=3, id 2 (d=2)->t=1, id 3 (d=1)->t=0
{
  const m = await mk();
  retrogradeSelectionTiming(m, [1, 2, 3]);
  m.markNotesDirtyBatch([1, 2, 3]);
  m.evaluateModule();
  assert.equal(X.toText(m.notes[1].getExactVariable('startTime')), '3');
  assert.equal(X.toText(m.notes[2].getExactVariable('startTime')), '1');
  assert.equal(X.toText(m.notes[3].getExactVariable('startTime')), '0');
  console.log('  ✓ retrogradeSelectionTiming mirrors onsets exactly');
}

// Scale duration x1/2
{
  const m = await mk();
  scaleSelectionDuration(m, [1, 2, 3], 1, 2);
  m.markNotesDirtyBatch([1, 2, 3]);
  m.evaluateModule();
  assert.equal(X.toText(m.notes[1].getExactVariable('duration')), '(1/2)');
  assert.equal(X.toText(m.notes[2].getExactVariable('duration')), '1');
  console.log('  ✓ scaleSelectionDuration scales exactly');
}

// Split note 1 into triplet (3 equal contiguous thirds)
{
  const m = await mk();
  const touched = splitNoteExact(m, 1, 3);
  assert.equal(touched.length, 3);
  m.markNotesDirtyBatch(touched);
  m.evaluateModule();
  assert.equal(X.toText(m.notes[touched[0]].getExactVariable('duration')), '(1/3)');
  assert.equal(X.toText(m.notes[touched[1]].getExactVariable('startTime')), '(1/3)');
  assert.equal(X.toText(m.notes[touched[2]].getExactVariable('startTime')), '(2/3)');
  console.log('  ✓ splitNoteExact creates contiguous relational triplet');
}

// Repeat phrase relationally
{
  const m = await mk();
  const created = repeatSelectionRelationally(m, [1, 2, 3], 1);
  assert.equal(created.length, 3);
  m.markNotesDirtyBatch(created);
  m.evaluateModule();
  assert.equal(X.toText(m.notes[created[0]].getExactVariable('startTime')), '4');
  assert.equal(X.toText(m.notes[created[1]].getExactVariable('startTime')), '5');
  assert.equal(X.toText(m.notes[created[2]].getExactVariable('startTime')), '7');
  console.log('  ✓ repeatSelectionRelationally chains clones cleanly off tail');
}

// Rationalize 12-TET fifth 2^(7/12) -> 3/2
{
  assert.deepEqual(bestRationalApprox(Math.pow(2, 7 / 12), 16), [3, 2]);
  const m = await Module.loadFromJSON({
    baseNote: { frequency: '240', startTime: '0', duration: '1' },
    notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: '2^(7/12) * base.f' }],
  });
  m.evaluateModule();
  rationalizeSelectionPitches(m, [1], 16);
  m.markNotesDirtyBatch([1]);
  m.evaluateModule();
  assert.equal(X.toText(m.notes[1].getExactVariable('frequency')), '360');
  transposeSelectionByExpr(m, [1], '4/3');
  m.markNotesDirtyBatch([1]);
  m.evaluateModule();
  assert.equal(X.toText(m.notes[1].getExactVariable('frequency')), '480');
  console.log('  ✓ rationalizeSelectionPitches & transposeSelectionByExpr verified');
}

console.log('\nAll musical transform checks passed.');
