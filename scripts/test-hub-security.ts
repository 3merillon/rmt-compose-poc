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
import workerApp, {
  buildSessionCookie,
  getAllowedOrigins,
  getExpectedTurnstileHostnames,
  verifyTurnstile,
  type Env as WorkerEnv,
} from '../worker/src/index.ts';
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

// 10. Allowed origin parsing keeps localhost closed in production and enables only with explicit dev flag
{
  const prod = getAllowedOrigins({ ALLOWED_ORIGIN: 'https://rmt.world, https://www.rmt.world/', ALLOW_LOCAL_DEV_ORIGIN: 'false' });
  assert.deepEqual(prod, ['https://rmt.world', 'https://www.rmt.world']);
  const dev = getAllowedOrigins({ ALLOWED_ORIGIN: 'https://rmt.world', ALLOW_LOCAL_DEV_ORIGIN: 'true' });
  assert.ok(dev.includes('http://localhost:3000') && dev.includes('http://127.0.0.1:4173'));
  console.log('  ✓ 10. origin allowlist blocks localhost in prod and unlocks with ALLOW_LOCAL_DEV_ORIGIN=true');
}

// 11. Session cookie switches cleanly between SameSite=Lax (same-site HTTPS / dev HTTP) and SameSite=None (cross-site HTTPS)
{
  const sameSiteCookie = buildSessionCookie(
    { PUBLIC_APP_URL: 'https://rmt.world', ALLOW_LOCAL_DEV_ORIGIN: 'false' },
    new Request('https://hub.rmt.world/api/v1/auth/callback/github'),
    'tok123',
    3600,
    'https://www.rmt.world',
  );
  assert.ok(sameSiteCookie.includes('HttpOnly') && sameSiteCookie.includes('Secure') && sameSiteCookie.includes('SameSite=Lax'));

  const crossSiteCookie = buildSessionCookie(
    { PUBLIC_APP_URL: 'https://rmt.world', ALLOW_LOCAL_DEV_ORIGIN: 'false' },
    new Request('https://rmt-compose-hub.3merillon.workers.dev/api/v1/auth/callback/github'),
    'tok123',
    3600,
    'https://rmt.world',
  );
  assert.ok(crossSiteCookie.includes('HttpOnly') && crossSiteCookie.includes('Secure') && crossSiteCookie.includes('SameSite=None'));

  const devHttpCookie = buildSessionCookie(
    { PUBLIC_APP_URL: 'http://localhost:3000', ALLOW_LOCAL_DEV_ORIGIN: 'true' },
    new Request('http://127.0.0.1:8787/api/v1/auth/callback/github'),
    'tok123',
    3600,
    'http://localhost:3000',
  );
  assert.ok(devHttpCookie.includes('HttpOnly') && !devHttpCookie.includes('Secure') && devHttpCookie.includes('SameSite=Lax'));
  console.log('  ✓ 11. session cookies set SameSite and Secure safely per deployment topology');
}

// 12. Turnstile verifier is fail-closed, validates action & hostname, strips localhost in prod
{
  const baseEnv = {
    TURNSTILE_SECRET: 'dummy-test-value',
    TURNSTILE_HOSTNAMES: 'rmt.world,www.rmt.world,localhost',
    ALLOWED_ORIGIN: 'https://rmt.world',
    ALLOW_LOCAL_DEV_ORIGIN: 'false',
  };
  assert.equal(getExpectedTurnstileHostnames(baseEnv).has('localhost'), false);
  assert.equal(await verifyTurnstile({ ...baseEnv, TURNSTILE_SECRET: '' }, undefined, null), true);
  assert.equal(await verifyTurnstile(baseEnv, '', null), false);
  assert.equal(await verifyTurnstile(baseEnv, 'x'.repeat(2049), null), false);

  const mockFetch = (payload: unknown): typeof fetch => async () => new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  assert.equal(await verifyTurnstile(baseEnv, 'ok-tok', '1.2.3.4', mockFetch({ success: true, action: 'publish_module', hostname: 'rmt.world' })), true);
  assert.equal(await verifyTurnstile(baseEnv, 'ok-tok', '1.2.3.4', mockFetch({ success: true, action: 'wrong_action', hostname: 'rmt.world' })), false);
  assert.equal(await verifyTurnstile(baseEnv, 'ok-tok', '1.2.3.4', mockFetch({ success: true, action: 'publish_module', hostname: 'evil.example' })), false);
  assert.equal(await verifyTurnstile(baseEnv, 'ok-tok', '1.2.3.4', mockFetch({ success: true, action: 'publish_module', hostname: 'localhost' })), false);
  const throwingFetch: typeof fetch = async () => { throw new Error('network down'); };
  assert.equal(await verifyTurnstile(baseEnv, 'ok-tok', '1.2.3.4', throwingFetch), false);
  console.log('  ✓ 12. Turnstile verifier fails closed on bad token, wrong action, untrusted host, or network error');
}

// 13. Health response advertises storage fallback & provider availability; malformed JSON on /report returns 400 (not 500)
{
  const adminRow = { id: 'u1', handle: 'mod', display_name: 'Mod', role: 'admin', suspended: 0, csrf_token: 'csrf-token-1234567890' };
  const fakeDb: WorkerEnv['DB'] = {
    prepare: (sql: string) => {
      const stmt: ReturnType<WorkerEnv['DB']['prepare']> = {
        bind: () => stmt,
        first: async <T,>() => {
          if (sql.includes('FROM sessions')) return adminRow as unknown as T;
          return null;
        },
        all: async <T,>() => ({ results: [] as T[] }),
        run: async () => ({ success: true }),
      };
      return stmt;
    },
  };
  const env: WorkerEnv = {
    DB: fakeDb,
    ALLOWED_ORIGIN: 'https://rmt.world',
    PUBLIC_APP_URL: 'https://rmt.world',
    MAX_UPLOADS_PER_HOUR: '10',
    TRUST_APPROVAL_THRESHOLD: '3',
  };
  const healthResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/health'), env);
  assert.equal(healthResp.status, 200);
  const health = (await healthResp.json()) as { ok: boolean; storage: string; providers: { github: boolean; google: boolean }; turnstileSiteKey: string | null };
  assert.equal(health.ok, true);
  assert.equal(health.storage, 'd1');
  assert.equal(health.providers.github, false);
  assert.equal(health.turnstileSiteKey, null);

  const badReport = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules/demo-mod/report', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: 'rmt_hub_session=' + 'a'.repeat(64),
      'X-CSRF-Token': adminRow.csrf_token,
      'Content-Type': 'application/json',
    },
    body: '{not valid json',
  }), env);
  assert.equal(badReport.status, 400);

  const badDecision = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/mod/modules/12345678-aaaa/decision', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: 'rmt_hub_session=' + 'a'.repeat(64),
      'X-CSRF-Token': adminRow.csrf_token,
      'Content-Type': 'application/json',
    },
    body: '[1,2,3]',
  }), env);
  assert.equal(badDecision.status, 400);
  console.log('  ✓ 13. /health exposes capability flags and malformed JSON returns HTTP 400 (never 500)');
}

console.log('\nAll community hub security tests passed.');
