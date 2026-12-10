#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compiler } from '../src/expression-compiler.ts';
import { NoteSpatialIndex } from '../src/utils/spatial-index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const wasmDir = join(root, 'public', 'wasm', 'rmt_core');
const jsMod = await import(pathToFileURL(join(wasmDir, 'rmt_core.js')).href);
const wasmBytes = readFileSync(join(wasmDir, 'rmt_core_bg.wasm'));
jsMod.initSync({ module: wasmBytes });

console.log(`Rust rmt-core WASM parity & binary checks (v${jsMod.version()}, ${(wasmBytes.byteLength / 1024).toFixed(1)} KB wasm)`);

// 1. Lossless .rmtb encode/decode + compression check on real shipped Bach BWV 846 & Canon
for (const rel of ['public/modules/custom/canon.json', 'public/modules/custom/bwv846.json']) {
  const text = readFileSync(join(root, rel), 'utf8');
  const rawLen = Buffer.byteLength(text, 'utf8');
  const encoded: Uint8Array = jsMod.encodeRmtbText(text);
  assert.equal(String.fromCharCode(encoded[0], encoded[1], encoded[2], encoded[3]), 'RMTB');
  assert.ok(encoded.byteLength < rawLen * 0.75, `${rel}: expected meaningful .rmtb shrinkage (${encoded.byteLength} vs ${rawLen})`);
  const decoded: string = jsMod.decodeRmtbText(encoded);
  assert.equal(decoded, text, `${rel}: lossless round-trip failed`);
  console.log(`  ✓ .rmtb ${rel}: ${(rawLen / 1024).toFixed(1)} KB → ${(encoded.byteLength / 1024).toFixed(1)} KB (${Math.round((1 - encoded.byteLength / rawLen) * 100)}% smaller)`);
}

// 2. Tamper CRC32 rejection
{
  const enc: Uint8Array = jsMod.encodeRmtbText('{"baseNote":{"frequency":"263"},"notes":[]}');
  enc[enc.length - 1] ^= 0x01;
  assert.throws(() => jsMod.decodeRmtbText(enc), /CRC32/i);
  console.log('  ✓ .rmtb CRC32 detects single-bit corruption');
}

// 3. Fuel-capped v2 DSL canonicalizer matches valid RMT syntax and blocks injection/DoS
assert.equal(jsMod.canonicalizeV2Expression('  (3/2) * [42].frequency  ', 400), '(3/2) * [42].f');
assert.equal(jsMod.canonicalizeV2Expression('base.f * 2^(7/12)', 400), 'base.f * 2^(7/12)');
assert.equal(jsMod.canonicalizeV2Expression('~261.63', 400), '~261.63');
assert.throws(() => jsMod.canonicalizeV2Expression('eval("x")', 400), /Disallowed/i);
assert.throws(() => jsMod.canonicalizeV2Expression('[1].f + __proto__', 400), /Disallowed/i);
assert.throws(() => jsMod.canonicalizeV2Expression('1+'.repeat(60) + '1', 30), /fuel/i);
console.log('  ✓ canonicalizeV2Expression canonicalizes cleanly and enforces fuel & whitelist');

// 4. Bytecode verifier matches TypeScript compiler output (including approx & wide IDs > 65535)
for (const expr of ['(3/2) * base.f', '[70000].t + [70000].d', '~440 * 2^(1/12)', '(531441/524288) * [1].f']) {
  const bin = compiler.compile(expr);
  const ops = jsMod.verifyV2Bytecode(bin.bytecode.subarray(0, bin.length), 256, 256);
  assert.ok(ops >= 1);
}
assert.throws(() => jsMod.verifyV2Bytecode(new Uint8Array([0xFE]), 64, 64), /Forbidden bytecode opcode/i);
console.log('  ✓ verifyV2Bytecode accepts compiled v2 bytecode (incl. LOAD_REF_WIDE & APPROX) and rejects forged ops');

// 5. Cycle detector parity (cross-var DAG ok, true loop rejected)
assert.equal(jsMod.hasDependencyCycleFlat(new Uint32Array([(1 << 3) | 2, (2 << 3) | 2, (2 << 3) | 0, (1 << 3) | 0])), false);
assert.equal(jsMod.hasDependencyCycleFlat(new Uint32Array([(1 << 3) | 2, (2 << 3) | 2, (2 << 3) | 2, (1 << 3) | 2])), true);
console.log('  ✓ hasDependencyCycleFlat matches per-variable DAG semantics');

// 6. Spatial index check
{
  const idx = new NoteSpatialIndex(1.0);
  for (let i = 1; i <= 1000; i++) idx.upsert({ id: i, startSec: i * 0.25, endSec: i * 0.25 + 0.5, log2Freq: (i % 12) / 12 });
  const hits = idx.queryRange(10.0, 11.0, 0.2, 0.5);
  assert.ok(hits.length > 0 && hits.every((h) => h.endSec >= 10.0 && h.startSec <= 11.0 && h.log2Freq >= 0.2 && h.log2Freq <= 0.5));
  idx.remove(hits[0].id);
  assert.equal(idx.size, 999);
  console.log('  ✓ NoteSpatialIndex queries and removals verified');
}

console.log('\nAll Rust/WASM core parity checks passed.');
