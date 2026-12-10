#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_UPLOAD_BYTES,
  readBoundedUtf8,
  sanitizePlainText,
  validateAndCanonicalizeScore,
} from '../worker/src/validator.ts';
import { runModuleSafetyPreflight } from '../src/library/remote-client.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

console.log('Community Hub adversarial security test suite');

// 1. Valid canonical piece passes and strips unknown keys / comments / raw color formats
{
  const input = JSON.stringify({
    baseNote: { frequency: ' 263 ', startTime: '0', duration: '1/2', color: '#00ff88', evilScript: '<script>alert(1)</script>' },
    notes: [
      { id: 1, startTime: 'base.startTime', duration: 'base.duration * 2', frequency: '(3/2) * base.frequency', color: 'rgba(10, 20, 30, 0.5)', onclick: 'alert(1)' },
    ],
    injectedTopLevel: true,
  });
  const res = validateAndCanonicalizeScore(input);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.ok(!res.canonicalJson.includes('evilScript'));
    assert.ok(!res.canonicalJson.includes('onclick'));
    assert.ok(!res.canonicalJson.includes('injectedTopLevel'));
    assert.ok(res.canonicalJson.includes('(3/2) * base.f'));
    assert.ok(res.canonicalJson.includes('rgba(0,255,136,1)'));
    assert.equal(res.stats.soundingCount, 1);
    assert.equal(res.stats.maxPolyphony, 1);
  }
  console.log('  ✓ 1. strips unknown keys & re-serializes expressions & colors canonically');
}

// 2. Rejects prototype pollution keys (__proto__, constructor, prototype)
for (const key of ['__proto__', 'constructor', 'prototype']) {
  const payload = `{"baseNote":{"frequency":"263"},"notes":[],"${key}":{"polluted":true}}`;
  assert.equal(validateAndCanonicalizeScore(payload).ok, false, `Must reject ${key}`);
}
console.log('  ✓ 2. blocks __proto__, constructor, and prototype pollution payloads');

// 3. Rejects arbitrary JS / XSS / CSS injection inside expressions & colors
for (const expr of [
  'eval("alert(1)")',
  'Function("return 1")()',
  'window.location',
  'fetch("https://evil.example")',
  '<img src=x onerror=alert(1)>',
  'javascript:alert(1)',
  '[1].f; alert(1)',
]) {
  const payload = JSON.stringify({ baseNote: { frequency: '263', startTime: '0', duration: '1' }, notes: [{ id: 1, frequency: expr, startTime: '0', duration: '1' }] });
  assert.equal(validateAndCanonicalizeScore(payload).ok, false, `Edge must reject expr: ${expr}`);
  const clientRes = await runModuleSafetyPreflight(payload);
  assert.equal(clientRes.ok, false, `Client preflight must reject expr: ${expr}`);
}
// Malicious CSS color string is discarded instead of passed through
{
  const res = validateAndCanonicalizeScore(JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [{ id: 1, frequency: '263', startTime: '0', duration: '1', color: 'red; background:url(javascript:alert(1))' }],
  }));
  assert.equal(res.ok, true);
  if (res.ok) assert.ok(!res.canonicalJson.includes('javascript:'));
}
console.log('  ✓ 3. rejects XSS/JS injection across edge + client and drops forged CSS colors');

// 4. Rejects JSON nesting bomb (> depth 16)
{
  const deep = '{"a":'.repeat(24) + '1' + '}'.repeat(24);
  const res = validateAndCanonicalizeScore(deep);
  assert.equal(res.ok, false);
  console.log('  ✓ 4. blocks deeply nested JSON bomb');
}

// 5. Rejects fuel-exhaustion expression DoS & huge exponent blowup
{
  const longChain = '1 + '.repeat(400) + '1';
  assert.equal(validateAndCanonicalizeScore(JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [{ id: 1, frequency: longChain, startTime: '0', duration: '1' }],
  })).ok, false);
  assert.equal(validateAndCanonicalizeScore(JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [{ id: 1, frequency: '2^99999', startTime: '0', duration: '1' }],
  })).ok, false);
  assert.equal(validateAndCanonicalizeScore(JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [{ id: 1, frequency: '1/0', startTime: '0', duration: '1' }],
  })).ok, false);
  console.log('  ✓ 5. stops fuel exhaustion, exponent overflow, and division by zero');
}

// 6. Rejects dependency cycles while allowing valid cross-variable dependencies
{
  const cyclic = JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [
      { id: 1, frequency: '(3/2) * [2].f', startTime: '0', duration: '1' },
      { id: 2, frequency: '(4/3) * [1].f', startTime: '1', duration: '1' },
    ],
  });
  assert.equal(validateAndCanonicalizeScore(cyclic).ok, false);

  const crossVarValid = JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [
      { id: 1, frequency: '(3/2) * [2].f', startTime: 'base.t', duration: 'base.d' },
      { id: 2, frequency: '(5/4) * base.f', startTime: '[1].t + [1].d', duration: 'base.d' },
    ],
  });
  assert.equal(validateAndCanonicalizeScore(crossVarValid).ok, true);
  console.log('  ✓ 6. rejects true pitch cycles while preserving backward cross-variable DAGs');
}

// 7. Streaming reader enforces byte cap strictly
{
  const over = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new Uint8Array(MAX_UPLOAD_BYTES));
      ctrl.enqueue(new Uint8Array(128));
      ctrl.close();
    },
  });
  const r = await readBoundedUtf8(over, MAX_UPLOAD_BYTES);
  assert.equal(r.ok, false);
  console.log('  ✓ 7. bounded UTF-8 stream aborts oversize uploads before full buffering');
}

// 8. Strips Unicode bidi override / Trojan Source control chars
assert.equal(sanitizePlainText('Safe\u202Eevil\u0000Title', 80), 'SafeevilTitle');
console.log('  ✓ 8. strips bidi overrides and ASCII control bytes from plain text');

// 9. Accepts real shipped canon.json cleanly
{
  const canon = readFileSync(join(root, 'public/modules/custom/canon.json'), 'utf8');
  const res = validateAndCanonicalizeScore(canon);
  assert.equal(res.ok, true, `canon.json should pass edge validator: ${res.ok ? '' : res.error}`);
  if (res.ok) console.log(`  ✓ 9. shipped canon.json verified (${res.stats.soundingCount} sounding notes, max polyphony ${res.stats.maxPolyphony})`);
}

console.log('\nAll community hub security tests passed.');
