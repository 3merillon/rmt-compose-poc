#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLibraryManifest } from '../src/library/manifest.ts';
import {
  buildLibraryScoreShareUrl,
  extractScoreLinkParam,
  libraryItemFetchPath,
  libraryItemSlug,
  resolveLibraryScore,
  slugifyLibraryScore,
} from '../src/library/score-link.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const rawManifest: unknown = JSON.parse(readFileSync(join(root, 'public/modules/library.json'), 'utf8'));
assert.ok(isLibraryManifest(rawManifest), 'Expected valid v2 library manifest');

console.log('Direct library score URL resolution checks (`/?score=<slug>`)');

// 1. Slug normalization & query parameter extraction
assert.equal(slugifyLibraryScore('Glass_Rain_Kyoto.json'), 'glass-rain-kyoto');
assert.equal(slugifyLibraryScore('silent night.json'), 'silent-night');
assert.equal(extractScoreLinkParam('?score=glass-rain-kyoto'), 'glass-rain-kyoto');
assert.equal(extractScoreLinkParam('?piece=a-grain'), 'a-grain');
assert.equal(extractScoreLinkParam('?score=a-grain&piece=canon'), 'a-grain');
assert.equal(extractScoreLinkParam('?foo=bar'), null);
assert.equal(extractScoreLinkParam('?score=   '), null);
console.log('  ✓ slug normalization & ?score= / ?piece= query parsing');

// 2. Resolves Custom pieces by slug, display name, spaces, and manifest file path
const kyoto = resolveLibraryScore('glass-rain-kyoto', rawManifest);
assert.ok(kyoto, 'Expected glass-rain-kyoto to resolve');
assert.equal(kyoto.sectionId, 'custom');
assert.equal(kyoto.item.file, 'custom/glass-rain-kyoto.json');
assert.equal(kyoto.slug, 'glass-rain-kyoto');
assert.equal(libraryItemFetchPath(kyoto.item), 'modules/custom/glass-rain-kyoto.json');

const kyotoName = resolveLibraryScore('glass rain kyoto', rawManifest);
assert.equal(kyotoName?.item.file, 'custom/glass-rain-kyoto.json');

const prom = resolveLibraryScore('prometheus-odyssey', rawManifest);
assert.ok(prom, 'Expected prometheus-odyssey to resolve');
assert.equal(prom.sectionId, 'custom');
assert.equal(prom.item.file, 'custom/prometheus-odyssey.json');
assert.equal(prom.slug, 'prometheus-odyssey');
assert.equal(resolveLibraryScore('Prometheus Odyssey', rawManifest)?.item.file, 'custom/prometheus-odyssey.json');

const grain = resolveLibraryScore('a-grain', rawManifest);
assert.equal(grain?.item.file, 'custom/a-grain.json');
assert.equal(resolveLibraryScore('custom/a-grain.json', rawManifest)?.item.file, 'custom/a-grain.json');

const silent = resolveLibraryScore('silent-night', rawManifest);
assert.equal(silent?.item.file, 'custom/silent night.json');
assert.equal(libraryItemFetchPath(silent!.item), 'modules/custom/silent%20night.json');

const bwv = resolveLibraryScore('BWV846', rawManifest);
assert.equal(bwv?.item.file, 'custom/bwv846.json');
console.log('  ✓ resolves Custom pieces by slug, spaced name, case-insensitive stem, and manifest file path');

// 3. Rejects unknown slugs, path traversal, and protocol strings
for (const bad of ['', '   ', '../defaultModule.json', '../../etc/passwd', 'https://evil.test/x.json', 'custom\\a-grain.json', 'does-not-exist']) {
  assert.equal(resolveLibraryScore(bad, rawManifest), null, `Expected rejection for ${JSON.stringify(bad)}`);
}
console.log('  ✓ strictly rejects traversal, protocols, and unlisted slugs');

// 4. Canonical share URL builder & uniqueness across all Custom pieces
const customSection = rawManifest.sections.find((s) => s.id === 'custom');
assert.ok(customSection && customSection.items.length >= 8, 'Expected at least 8 Custom pieces');
const seenSlugs = new Set<string>();
for (const item of customSection.items) {
  const slug = libraryItemSlug(item);
  assert.ok(!seenSlugs.has(slug), `Duplicate Custom slug: ${slug}`);
  seenSlugs.add(slug);
  const resolved = resolveLibraryScore(slug, rawManifest);
  assert.equal(resolved?.item.file, item.file, `Round-trip resolution failed for ${item.file}`);
}
assert.equal(
  buildLibraryScoreShareUrl(kyoto.item, 'https://rmt.world/'),
  'https://rmt.world/?score=glass-rain-kyoto',
);
assert.equal(
  buildLibraryScoreShareUrl(grain!.item, 'https://rmt.world/'),
  'https://rmt.world/?score=a-grain',
);
console.log(`  ✓ all ${customSection.items.length} Custom pieces have unique round-trip ?score= share URLs`);

console.log('\nAll direct library score URL checks passed.');
