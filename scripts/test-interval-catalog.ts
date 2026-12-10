#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INTERVAL_CATALOG, compileIntervalScore } from '../src/library/interval-catalog.ts';
import { Module } from '../src/module.ts';
import * as X from '../src/value/exact.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const legacyIndex: string[] = JSON.parse(readFileSync(join(root, 'public/modules/intervals/index.json'), 'utf8'));

console.log(`Interval catalog checks (${INTERVAL_CATALOG.length} entries)`);
assert.ok(INTERVAL_CATALOG.length >= 200, `Expected >= 200 intervals, got ${INTERVAL_CATALOG.length}`);

const ids = new Set<string>();
const ratios = new Set<string>();
const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

for (const entry of INTERVAL_CATALOG) {
  assert.ok(!ids.has(entry.id), `Duplicate id: ${entry.id}`);
  assert.ok(!ratios.has(entry.ratio), `Duplicate ratio: ${entry.ratio}`);
  ids.add(entry.id);
  ratios.add(entry.ratio);
  assert.ok(!/dup/i.test(entry.name), `Unexpected placeholder name: ${entry.name}`);

  if (entry.kind === 'rational') {
    assert.ok(entry.n! > 0 && entry.d! > 0);
    assert.equal(gcd(entry.n!, entry.d!), 1, `Unreduced fraction ${entry.ratio}`);
    assert.ok(entry.primeLimit != null && entry.oddLimit != null && entry.tenneyHeight != null);
  }

  for (const dir of ['up', 'down'] as const) {
    const score = compileIntervalScore(entry, dir);
    const mod = await Module.loadFromJSON(score);
    mod.evaluateModule();
    const f = mod.notes[1].getExactVariable('frequency');
    assert.ok(f && X.toNumber(f) > 0, `${entry.id} (${dir}): invalid pitch`);
    if (entry.kind === 'rational') {
      assert.ok(X.isRational(f), `${entry.id} (${dir}): expected exact rational`);
    }
  }
}

// Verify ascending * descending == base^2 (exact reciprocal).
for (const sampleId of ['int:3-2', 'int:5-4', 'int:7-4', 'int:81-80', 'int:rad-2-7-12', 'int:rad-3-4-13']) {
  const entry = INTERVAL_CATALOG.find((i) => i.id === sampleId);
  assert.ok(entry, `Missing sample ${sampleId}`);
  const mUp = await Module.loadFromJSON(compileIntervalScore(entry, 'up'));
  const mDn = await Module.loadFromJSON(compileIntervalScore(entry, 'down'));
  mUp.evaluateModule();
  mDn.evaluateModule();
  const baseF = mUp.baseNote.getExactVariable('frequency')!;
  const prod = X.div(X.mul(mUp.notes[1].getExactVariable('frequency')!, mDn.notes[1].getExactVariable('frequency')!), baseF);
  assert.ok(X.equals(prod, baseF), `Reciprocal check failed for ${sampleId}`);
}

// All 46 legacy interval files stay mapped cleanly.
for (const file of legacyIndex) {
  const key = `intervals/${file}`;
  assert.ok(INTERVAL_CATALOG.some((i) => i.legacyFile === key), `Missing legacy mapping for ${key}`);
}

// Spot-check minor whole tone 10/9 name & 3/2 metrics.
const p5 = INTERVAL_CATALOG.find((i) => i.ratio === '3/2')!;
assert.equal(p5.primeLimit, 3);
assert.equal(p5.oddLimit, 3);
assert.equal(p5.stepClass, '5th');
assert.equal(p5.polarity, 'otonal');
const m2t = INTERVAL_CATALOG.find((i) => i.ratio === '10/9')!;
assert.equal(m2t.name, 'Minor whole tone');

console.log(`  ✓ ${INTERVAL_CATALOG.length} unique reduced intervals compiled up & down cleanly`);
console.log(`  ✓ All ${legacyIndex.length} legacy interval tiles mapped`);
console.log('All interval catalog checks passed.');
