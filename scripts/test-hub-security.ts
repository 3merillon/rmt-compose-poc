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
import { checkScoreExactBudget } from '../src/library/remote-client.ts';
import { Module } from '../src/module.ts';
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
          if (sql.includes('RETURNING count')) return { count: 1 } as unknown as T;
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
    PUBLIC_HUB_ENABLED: 'true',
    ALLOWED_ORIGIN: 'https://rmt.world',
    PUBLIC_APP_URL: 'https://rmt.world',
    MAX_UPLOADS_PER_HOUR: '10',
    TRUST_APPROVAL_THRESHOLD: '3',
  };
  const healthResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/health'), env);
  assert.equal(healthResp.status, 200);
  const health = (await healthResp.json()) as { ok: boolean; hubEnabled: boolean; storage: string; providers: { github: boolean; google: boolean }; turnstileSiteKey: string | null };
  assert.equal(health.ok, true);
  assert.equal(health.hubEnabled, true);
  assert.equal(health.storage, 'd1');
  assert.equal(health.providers.github, false);
  assert.equal(health.turnstileSiteKey, null);

  // Fail-closed kill switch when PUBLIC_HUB_ENABLED is unset or 'false'
  for (const flag of [undefined, 'false']) {
    const disabledEnv: WorkerEnv = { ...env, PUBLIC_HUB_ENABLED: flag };
    const hGet = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/health'), disabledEnv);
    assert.equal(hGet.status, 200);
    const hJson = (await hGet.json()) as { ok: boolean; hubEnabled: boolean };
    assert.equal(hJson.ok, true);
    assert.equal(hJson.hubEnabled, false);
    const hHead = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/health', { method: 'HEAD' }), disabledEnv);
    assert.equal(hHead.status, 200);
    const modResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules'), disabledEnv);
    assert.equal(modResp.status, 503);
  }

  const badReport = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules/demo-mod/report', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: '__Host-rmt_hub_session=' + 'a'.repeat(64),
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
      Cookie: '__Host-rmt_hub_session=' + 'a'.repeat(64),
      'X-CSRF-Token': adminRow.csrf_token,
      'Content-Type': 'application/json',
    },
    body: '[1,2,3]',
  }), env);
  assert.equal(badDecision.status, 400);
  console.log('  ✓ 13. /health exposes capability flags and malformed JSON returns HTTP 400 (never 500)');
}

// 14. H2: Rejects exact BigInt blowup `(10001/10000)^16000` (and chained powers) on BOTH edge and client in < 200 ms
{
  const bomb = {
    baseNote: { frequency: '263', startTime: '0', duration: '1/2' },
    notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f * (10001/10000)^16000' }],
  };
  const t0 = performance.now();
  const edgeRes = validateAndCanonicalizeScore(JSON.stringify(bomb));
  const clientRes = await runModuleSafetyPreflight(bomb);
  const elapsedMs = performance.now() - t0;
  assert.equal(edgeRes.ok, false, 'Edge must reject BigInt bomb');
  assert.equal(clientRes.ok, false, 'Client preflight must reject BigInt bomb');
  assert.ok(elapsedMs < 200, `BigInt bomb check took too long: ${elapsedMs.toFixed(1)} ms`);
  console.log(`  ✓ 14. H2 BigInt exponent bomb rejected by both edge and client in ${elapsedMs.toFixed(1)} ms`);
}

// 15. Grammar parity between Worker validator and client DSL (`.5`, `5.`, `# comment`, `~-3`, `(-8)^(1/3)`, `-2^2 + 104`)
{
  const wrap = (expr: string) => JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1/2' },
    notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: expr }],
  });
  assert.equal(validateAndCanonicalizeScore(wrap('.5 * 200')).ok, false, 'Leading dot .5 must be rejected');
  assert.equal(validateAndCanonicalizeScore(wrap('5. * 20')).ok, false, 'Trailing dot 5. must be rejected');
  assert.equal(validateAndCanonicalizeScore(wrap('base.f * (3/2) # fifth')).ok, true, '# line comment must be accepted');
  assert.equal(validateAndCanonicalizeScore(wrap('~-3 + 223')).ok, true, '~-3 approximate literal must be accepted');
  const cube = validateAndCanonicalizeScore(wrap('(-8)^(1/3) + 222'));
  assert.equal(cube.ok, true, '(-8)^(1/3) odd root must be accepted');
  if (cube.ok) assert.equal(cube.stats.minHz, 220);
  const prec = validateAndCanonicalizeScore(wrap('-2^2 + 104'));
  assert.equal(prec.ok, true, '-2^2 + 104 must parse');
  if (prec.ok) assert.equal(prec.stats.minHz, 100, '-2^2 + 104 must equal 100 Hz (not 108)');
  console.log('  ✓ 15. Worker expression grammar matches client DSL (.5, 5., #, ~-3, odd roots, unary - vs ^)');
}

// 16. M4 canonical fraction reduction (`1/1` vs `1` produce identical canonical JSON) & M6 hsl/hsla + mix clamping
{
  const a = validateAndCanonicalizeScore(JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [{ id: 1, startTime: 'base.t', duration: '1', frequency: 'base.f * (3/2)', color: 'hsla(120, 100%, 50%, 0.5)' }],
    instrumentRule: 'start-time-v1',
    anchors: { landOnNoteId: 1, resolvesToBase: true },
    mix: { preset: 'hall', reverbWet: 0.4, masterCeilingDb: 99, bogus: '<script>' },
  }));
  const b = validateAndCanonicalizeScore(JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1/1' },
    notes: [{ id: 1, startTime: 'base.t', duration: '(2/2)', frequency: 'base.f * (6/4)', color: 'rgba(0, 255, 0, 0.5)' }],
    instrumentRule: 'start-time-v1',
    anchors: { landOnNoteId: 1, resolvesToBase: true },
    mix: { preset: 'hall', reverbWet: 0.4, masterCeilingDb: -0.1 },
  }));
  assert.equal(a.ok && b.ok, true);
  if (a.ok && b.ok) {
    assert.equal(a.canonicalJson, b.canonicalJson, 'Equivalent ratios & hsla/rgba colors must canonicalize identically');
    const parsed = JSON.parse(a.canonicalJson) as { mix: { masterCeilingDb: number; bogus?: unknown }; anchors: { landOnNoteId: number } };
    assert.equal(parsed.mix.masterCeilingDb, -0.1);
    assert.equal(parsed.mix.bogus, undefined);
    assert.equal(parsed.anchors.landOnNoteId, 1);
  }
  console.log('  ✓ 16. canonical reduction (1/1 === 1), hsla normalization, and whitelisted clamped anchors/mix verified');
}

// 17. H3 atomic rate-limit SQL, M1 OAuth state cookie binding, M3 bad query params + 6000-deep JSON with CORS, half-configured Turnstile
{
  const executedSql: string[] = [];
  const boundArgs: unknown[][] = [];
  const fakeDb: WorkerEnv['DB'] = {
    prepare: (sql: string) => {
      executedSql.push(sql);
      const stmt: ReturnType<WorkerEnv['DB']['prepare']> = {
        bind: (...args: unknown[]) => { boundArgs.push(args); return stmt; },
        first: async <T,>() => {
          if (sql.includes('FROM sessions')) return { id: 'u1', handle: 'mod', display_name: 'Mod', role: 'user', suspended: 0, csrf_token: 'csrf-token-1234567890' } as unknown as T;
          if (sql.includes('RETURNING count')) return { count: 1 } as unknown as T;
          if (sql.includes('COUNT(*)')) return { total: 0 } as unknown as T;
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
    PUBLIC_HUB_ENABLED: 'true',
    ALLOWED_ORIGIN: 'https://rmt.world',
    PUBLIC_APP_URL: 'https://rmt.world',
    MAX_UPLOADS_PER_HOUR: '10',
    TRUST_APPROVAL_THRESHOLD: '3',
    GITHUB_CLIENT_ID: 'cid',
    GITHUB_CLIENT_SECRET: 'csec',
  };

  // M1: /auth/github sets __Host- state cookie; callback without matching cookie fails with 400
  const startResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/auth/github'), env);
  assert.equal(startResp.status, 302);
  const setCookie = startResp.headers.get('Set-Cookie') || '';
  assert.ok(setCookie.startsWith('__Host-rmt_hub_oauth_state='), `Expected __Host- state cookie, got ${setCookie}`);
  const cbNoCookie = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/auth/callback/github?code=abc&state=' + 'a'.repeat(48)), env);
  assert.equal(cbNoCookie.status, 400);

  // H3: single atomic INSERT ... ON CONFLICT DO UPDATE ... RETURNING count
  assert.ok(executedSql.some((s) => /INSERT INTO rate_limits[\s\S]*ON CONFLICT\(bucket_key\) DO UPDATE[\s\S]*RETURNING count/i.test(s)), 'Expected atomic rate-limit upsert');

  // M3: non-integer / infinite limit & offset clamped to safe integers
  const listResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules?limit=1.5&offset=Infinity', { headers: { Origin: 'https://rmt.world' } }), env);
  assert.equal(listResp.status, 200);
  assert.equal(listResp.headers.get('Access-Control-Allow-Origin'), 'https://rmt.world');
  const limitBind = boundArgs.find((a) => a.length === 2 && a[0] === 1 && a[1] === 0);
  assert.ok(limitBind, 'Expected limit=1.5, offset=Infinity to clamp to (1, 0)');

  // M3: 6000-deep JSON payload rejected cleanly with 400 + CORS headers (no stack overflow)
  const deepBody = '{"score":' + '['.repeat(6000) + ']'.repeat(6000) + '}';
  const deepResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: '__Host-rmt_hub_session=' + 'b'.repeat(64),
      'X-CSRF-Token': 'csrf-token-1234567890',
      'Content-Type': 'application/json',
    },
    body: deepBody,
  }), env);
  assert.equal(deepResp.status, 400);
  assert.equal(deepResp.headers.get('Access-Control-Allow-Origin'), 'https://rmt.world');

  // OPTIONS advertises Access-Control-Max-Age
  const optResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules', { method: 'OPTIONS', headers: { Origin: 'https://rmt.world' } }), env);
  assert.equal(optResp.status, 204);
  assert.equal(optResp.headers.get('Access-Control-Max-Age'), '86400');

  // Half-configured Turnstile returns 503 on /health
  const halfHealth = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/health'), { ...env, TURNSTILE_SECRET: 'dummy-test-value', TURNSTILE_SITE_KEY: '' });
  assert.equal(halfHealth.status, 503);
  assert.equal(halfHealth.headers.get('Strict-Transport-Security'), 'max-age=31536000; includeSubDomains');
  console.log('  ✓ 17. H3 atomic rate-limit, M1 OAuth cookie binding, M3 clamping/deep-JSON CORS, Max-Age, HSTS, and Turnstile half-config verified');
}

// 18. Round-2 H2 irrational exact-budget bypasses rejected instantaneously in both Worker and client
{
  const makeScore = (notes: Array<{ id: number; frequency: string }>) => ({
    baseNote: { startTime: '0', duration: '1', frequency: '263' },
    notes: notes.map((n) => ({ id: n.id, startTime: 'base.t', duration: 'base.d', frequency: n.frequency })),
  });
  const hostile = [
    makeScore([{ id: 1, frequency: 'base.f * (((10001/10000)^(1/2))^146)^146' }]),
    makeScore([{ id: 1, frequency: 'base.f * ((((10001/10000)^(1/2))^146)^146)^2' }]),
    makeScore([
      { id: 1, frequency: '1 + 2^(1/2)/1000000' },
      { id: 2, frequency: '[1].f^8' },
      { id: 3, frequency: '[2].f^8' },
      { id: 4, frequency: '[3].f^8' },
      { id: 5, frequency: '[4].f^8' },
    ]),
    makeScore([{ id: 1, frequency: 'base.f * 2^(1/999983) * 2^(1/999979) * 2^(1/999961) * 2^(1/999959)' }]),
    makeScore([{ id: 1, frequency: '(((((((2)^(1/2))^(1/2))^(1/2))^(1/2))^(1/2))^(1/2))^(1/2)' }]),
    // Round-3 H2 shapes A, A-big, D, B, B2, C, C2
    makeScore([{ id: 1, frequency: 'base.f * ((10001/10000)^(1/2))^(1180591620717411324740 - 1180591620717411303424)' }]),
    makeScore([{ id: 1, frequency: 'base.f * ((10001/10000)^(1/2))^(1180591620717411368960 - 1180591620717411303424)' }]),
    makeScore([
      { id: 1, frequency: '(10001/10000)^((2^(1/2))^2 * 1000/2)' },
      { id: 2, frequency: '[1].f^((2^(1/2))^2 * 8/2)' },
      { id: 3, frequency: '[2].f^((2^(1/2))^2 * 8/2)' },
    ]),
    makeScore([{ id: 1, frequency: 'base.f * (7^356/5^430)^(1023/1024)' }]),
    makeScore(Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      frequency: 'base.f * ' + Array.from({ length: 5 }, () => '127^(65535/65536)').join(' * '),
    }))),
    makeScore([{ id: 1, frequency: 'base.f * 127^(4095/4096)' }]),
    makeScore([{
      id: 1,
      frequency: 'base.f / (' + Array.from({ length: 12 }, (_, i) => `2^(${2 * i + 1}/12)`).join(' + ') + ' - 1)',
    }]),
    makeScore([{ id: 1, frequency: '100000000000 * (2^(1/16383) - 2^(1/16384))' }]),
    // C-3: repeated near-cancelling 14-term 2^(k/31) radical sum & large absN > 1200
    makeScore(Array.from({ length: 50 }, (_, i) => ({
      id: i + 1,
      frequency: '263 + (' + Array.from({ length: 14 }, (__, k) => `2^(${k + 1}/31)`).join(' + ')
        + ') - (' + Array.from({ length: 14 }, (__, k) => `2^(${k + 1}/31)`).join(' + ') + ')',
    }))),
    makeScore([{ id: 1, frequency: 'base.f * (2^(2045/2) / 2^(2045/2))' }]),
  ];
  const t0 = performance.now();
  for (const [idx, s] of hostile.entries()) {
    const srv = validateAndCanonicalizeScore(JSON.stringify(s));
    assert.equal(srv.ok, false, `Worker unexpectedly accepted hostile H2 case #${idx}`);
    const cli = checkScoreExactBudget(s);
    assert.equal(cli.ok, false, `Client unexpectedly accepted hostile H2 case #${idx}`);
  }
  assert.ok(performance.now() - t0 < 500, 'Hostile H2 checks should reject in well under 500 ms');

  // Positive: 500-note chained 12-TET melody (oscillating to stay inside the 100 kHz ceiling), 20 nested parens, and 70-term sum pass both validators
  const melody = makeScore(
    Array.from({ length: 500 }, (_, i) => ({
      id: i + 1,
      frequency: i === 0 ? 'base.f * 2^(1/12)' : `[${i}].f * 2^(${i % 2 === 1 ? '-1' : '1'}/12)`,
    })),
  );
  assert.equal(validateAndCanonicalizeScore(JSON.stringify(melody)).ok, true, '500-note 12-TET melody should pass Worker');
  assert.equal(checkScoreExactBudget(melody).ok, true, '500-note 12-TET melody should pass client');

  const parensExpr = '('.repeat(20) + '5/4' + ')'.repeat(20);
  const parensScore = makeScore([{ id: 1, frequency: `base.f * ${parensExpr}` }]);
  assert.equal(validateAndCanonicalizeScore(JSON.stringify(parensScore)).ok, true, '20 nested parens should pass Worker');
  assert.equal(checkScoreExactBudget(parensScore).ok, true, '20 nested parens should pass client');

  const sum70 = Array.from({ length: 70 }, () => '1').join(' + ');
  const sumScore = makeScore([{ id: 1, frequency: sum70 }]);
  assert.equal(validateAndCanonicalizeScore(JSON.stringify(sumScore)).ok, true, '70-term sum should pass Worker');
  assert.equal(checkScoreExactBudget(sumScore).ok, true, '70-term sum should pass client');

  // Trivial equivalence canonical folding (M4), including unparenthesized `* 5/4` and `* 10/8`
  const variants = ['base.f * 5/4', 'base.f * 10/8', 'base.f * (5/4)', 'base.f * (10/8)', 'base.f * 1.25', 'base.f * (1 * (5/4))', 'base.f * ((5/4) / 1)', 'base.f * --(5/4)'];
  const canons = new Set<string>();
  for (const expr of variants) {
    const r = validateAndCanonicalizeScore(JSON.stringify(makeScore([{ id: 1, frequency: expr }])));
    assert.equal(r.ok, true, `Variant failed: ${expr}`);
    canons.add(r.canonicalJson);
  }
  assert.equal(canons.size, 1, `Expected all trivial variants to share one canonical form, got ${[...canons].join(' | ')}`);

  // Module serialization retains mix, anchors, and clamped per-note metadata; addNote clears stale anchors; restoreHistoryVersion preserves v3Meta
  const richScore = {
    baseNote: { startTime: '0', duration: '1', frequency: '263' },
    notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f * (5/4)', pan: -0.35, brightness: 0.42, vibrato: 0.15, articulation: 'legato', voice: 'lead' }],
    anchors: { landOnNoteId: 1, endPitchNoteId: 1, resolvesToBase: true },
    mix: { reverbWet: 0.6, delayWet: 0.2 },
  };
  const mod = await Module.loadFromJSON(richScore);
  const serializedObj = mod.createModuleJSON();
  const serializedStr = mod.createModuleJSONString();
  assert.equal(serializedStr, JSON.stringify(serializedObj));
  assert.equal(serializedObj.notes[0].pan, -0.35);
  assert.equal(serializedObj.notes[0].brightness, 0.42);
  assert.equal(serializedObj.notes[0].vibrato, 0.15);
  assert.equal(serializedObj.notes[0].articulation, 'legato');
  assert.equal(serializedObj.notes[0].voice, 'lead');
  assert.equal(serializedObj.mix?.reverbWet, 0.6);
  assert.equal(serializedObj.anchors?.resolvesToBase, true);
  mod.addNote({ startTime: 'base.t + base.d', duration: 'base.d', frequency: 'base.f' });
  assert.equal(mod.createModuleJSON().anchors, undefined, 'Structural addNote should clear stale anchors');

  const clampedMod = await Module.loadFromJSON({
    baseNote: { startTime: '0', duration: '1', frequency: '263' },
    notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f', pan: 7, brightness: -2, vibrato: 5 }],
  });
  assert.equal(clampedMod.createModuleJSON().notes[0].pan, 1);
  assert.equal(clampedMod.createModuleJSON().notes[0].brightness, 0);
  assert.equal(clampedMod.createModuleJSON().notes[0].vibrato, 1);

  const plainMod = await Module.loadFromJSON({
    baseNote: { startTime: '0', duration: '1', frequency: '263' },
    notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f' }],
  });
  const snap0 = plainMod.historySnapshot(false);
  (plainMod.notes[1] as unknown as { v3Meta?: { pan?: number } }).v3Meta = { pan: 0.6 };
  const snap1 = plainMod.historySnapshot(false);
  const undone = await Module.loadFromJSON(JSON.parse(snap0.snapshotStr!));
  undone._historyOrigin = snap0.version?.origin;
  undone._historyVersion = snap0.version;
  const restored = undone.restoreHistoryVersion(snap1.version);
  assert.equal(restored, true);
  assert.equal(undone.createModuleJSON().notes[0].pan, 0.6, 'restoreHistoryVersion must preserve v3Meta');
  console.log('  ✓ 18. H2 irrational bypasses blocked, 12-TET/paren/sum parity verified, trivial M4 folds hashed equally, Module serializes mix/anchors/v3Meta');
}

// 19. C-2 forbidden instrument names rejected/stripped & H-3 client canonicalization strips # comments
{
  for (const badInst of ['__proto__', 'constructor', 'prototype']) {
    const score = {
      baseNote: { startTime: '0', duration: '1', frequency: '263', instrument: badInst },
      notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f', instrument: badInst }],
    };
    const srv = validateAndCanonicalizeScore(JSON.stringify(score));
    if (srv.ok) {
      assert.ok(!srv.canonicalJson.includes(`"${badInst}"`), `Worker must strip forbidden instrument ${badInst}`);
    }
    const cli = await runModuleSafetyPreflight(score);
    if (cli.ok) {
      assert.ok(!(cli.canonicalJson ?? '').includes(`"${badInst}"`), `Client preflight must strip forbidden instrument ${badInst}`);
    }
  }
  const withComment = await runModuleSafetyPreflight({
    baseNote: { startTime: '0', duration: '1', frequency: '263' },
    notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f * (3/2) # secret comment' }],
  });
  assert.equal(withComment.ok, true);
  if (withComment.ok) {
    assert.ok(!(withComment.canonicalJson ?? '').includes('secret comment'), 'Client canonicalization must strip # comments');
  }
  console.log('  ✓ 19. C-2 forbidden instruments blocked/stripped and H-3 client canonicalization strips # comments');
}

console.log('\nAll community hub security tests passed.');
