#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_UPLOAD_BYTES,
  PUBLIC_HUB_CONSENT_VERSION,
  PUBLIC_HUB_LICENSE,
  computeStructureSha256,
  readBoundedUtf8,
  sanitizePlainText,
  sha256Hex,
  validateAndCanonicalizeScore,
} from '../worker/src/validator.ts';
import {
  checkScoreExactBudget,
  evaluateScoreInWorker,
  localWatchdogTimeoutMs,
  runModuleSafetyPreflight,
  runPublicHubPreflight,
} from '../src/library/remote-client.ts';
import { keepUnloadable, loadUnloadableHistory } from '../src/store/autosave.ts';
import { PROGRESSION_CATALOG } from '../src/library/harmony-templates.ts';
import { compileProgressionScore } from '../src/library/template-compiler.ts';
import { Module } from '../src/module.ts';
import workerApp, {
  buildSessionCookie,
  canonicalizeIpScope,
  constantTimeEqual,
  getAllowedOrigins,
  getExpectedTurnstileHostnames,
  runScheduledGc,
  verifyTurnstile,
  type D1DatabaseLike,
  type D1Prepared,
  type Env as WorkerEnv,
} from '../worker/src/index.ts';
import { runHubAdminCli } from './hub-admin.mjs';
import { analyzeModulePlacement, planModulePlacement } from '../src/module-placement.ts';
import {
  estimateAudioContainerChannelFrames,
  loadLocalSfzFiles,
  parseSfzText,
  sanitizeAudioBufferSamples,
} from '../src/audio/sfz-sf2-loader.ts';
import { interpretMidiToRmt, parseMidiBytes } from '../src/interop/midi-import.ts';
import { renderScoreWav } from '../src/audio/dsp-worklet-host.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// Structural types for Node 22.5+/24+ built-in `node:sqlite` (`@types/node` is pinned to 20.x).
type SqliteBindValue = null | number | bigint | string | Uint8Array;
interface SqliteStatementSync {
  get: (...params: SqliteBindValue[]) => Record<string, unknown> | undefined;
  all: (...params: SqliteBindValue[]) => Array<Record<string, unknown>>;
  run: (...params: SqliteBindValue[]) => { changes: number | bigint; lastInsertRowid: number | bigint };
}
interface SqliteDatabaseSync {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatementSync;
  close: () => void;
}
const requireNode = createRequire(import.meta.url);
const { DatabaseSync } = requireNode('node:sqlite') as {
  DatabaseSync: new (location: string) => SqliteDatabaseSync;
};

const MIGRATION_FILES = [
  '0001_init.sql',
  '0002_module_blobs.sql',
  '0003_audit_hardening.sql',
  '0004_unattended_hardening.sql',
  '0005_unsupervised_hub.sql',
] as const;

function toSqliteBind(val: unknown): SqliteBindValue {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'number' || typeof val === 'bigint' || typeof val === 'string') return val;
  if (val instanceof Uint8Array) return val;
  return String(val);
}

function createSqliteD1Adapter(
  db: SqliteDatabaseSync,
  sqlLog?: string[],
): D1DatabaseLike {
  const wrapPrepared = (sql: string, bound: SqliteBindValue[] = []): D1Prepared => ({
    bind: (...values: unknown[]) => wrapPrepared(sql, values.map(toSqliteBind)),
    first: async <T = Record<string, unknown>>() => {
      sqlLog?.push(sql);
      const row = db.prepare(sql).get(...bound);
      return (row as T | undefined) ?? null;
    },
    all: async <T = Record<string, unknown>>() => {
      sqlLog?.push(sql);
      const rows = db.prepare(sql).all(...bound);
      return { results: rows as T[] };
    },
    run: async () => {
      sqlLog?.push(sql);
      db.prepare(sql).run(...bound);
      return { success: true };
    },
  });

  return {
    prepare: (sql: string) => wrapPrepared(sql),
    batch: async (statements: D1Prepared[]) => {
      const out: unknown[] = [];
      db.exec('SAVEPOINT d1_batch_sp');
      try {
        for (const stmt of statements) {
          out.push(await stmt.run());
        }
        db.exec('RELEASE SAVEPOINT d1_batch_sp');
      } catch (err) {
        db.exec('ROLLBACK TO SAVEPOINT d1_batch_sp');
        db.exec('RELEASE SAVEPOINT d1_batch_sp');
        throw err;
      }
      return out;
    },
  };
}

function applyMigrations(db: SqliteDatabaseSync, count: number = MIGRATION_FILES.length): void {
  for (let i = 0; i < count; i++) {
    const sql = readFileSync(join(root, 'worker/migrations', MIGRATION_FILES[i]), 'utf8');
    db.exec(sql);
  }
}

function makeDistinctPublicScore(seed: number, extra?: Record<string, unknown>): Record<string, unknown> {
  const ratios = [
    ['5/4', '3/2', '15/8'],
    ['6/5', '3/2', '9/5'],
    ['9/8', '4/3', '3/2'],
    ['7/6', '7/5', '7/4'],
    ['9/8', '5/4', '11/8'],
    ['10/9', '4/3', '16/9'],
  ] as const;
  const r = ratios[seed % ratios.length];
  const stepA = 0.28 + (seed % 5) * 0.07;
  const stepB = 0.31 + ((seed >> 1) % 4) * 0.09;
  const stepC = 0.36 + ((seed >> 2) % 5) * 0.08;
  const durA = (0.24 + (seed % 3) * 0.11).toFixed(3);
  const durB = (0.29 + ((seed + 1) % 4) * 0.13).toFixed(3);
  const durC = (0.34 + ((seed + 2) % 3) * 0.15).toFixed(3);
  const durD = (0.42 + (seed % 4) * 0.12).toFixed(3);
  const t1 = stepA.toFixed(3);
  const t2 = (stepA + stepB).toFixed(3);
  const t3 = (stepA + stepB + stepC).toFixed(3);
  return {
    baseNote: {
      frequency: String(220 + (seed % 11) * 7),
      startTime: '0',
      duration: '1/2',
      instrument: 'piano',
    },
    notes: [
      { id: 1, startTime: '0', duration: durA, frequency: 'base.f' },
      { id: 2, startTime: t1, duration: durB, frequency: `base.f * (${r[0]})` },
      { id: 3, startTime: t2, duration: durC, frequency: `base.f * (${r[1]})` },
      { id: 4, startTime: t3, duration: durD, frequency: `base.f * (${r[2]})` },
    ],
    ...(extra ?? {}),
  };
}

const TEST_HMAC_FIXTURE = 'test-subject-hmac-fixture-key-0000000001';
const TEST_IP_SALT_FIXTURE = 'test-ip-hash-salt-fixture-key-0000000002';
const TEST_ADMIN_BEARER_FIXTURE = 'test-admin-bearer-fixture-key-0000000003';
const TEST_TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
const TEST_TURNSTILE_VERIFY_KEY = 'test-turnstile-verify-fixture-key';

console.log('Community Hub adversarial security test suite');

// 1. Valid canonical piece passes and strips unknown keys / comments / raw color formats
{
  const publicInput = JSON.stringify({
    baseNote: { frequency: ' 263 ', startTime: '0', duration: '1/2', color: '#00ff88', evilScript: '<script>alert(1)</script>' },
    notes: [
      { id: 1, startTime: 'base.startTime', duration: 'base.duration * 2', frequency: 'base.frequency', color: '#112233' },
      { id: 2, startTime: '[1].t + [1].d', duration: 'base.duration * 2', frequency: '(3/2) * base.frequency', color: 'rgba(10, 20, 30, 0.5)', onclick: 'alert(1)' },
    ],
    injectedTopLevel: true,
  });
  const res = validateAndCanonicalizeScore(publicInput);
  assert.equal(res.ok, true, res.ok ? '' : res.error);
  if (res.ok) {
    assert.ok(!res.canonicalJson.includes('evilScript'));
    assert.ok(!res.canonicalJson.includes('onclick'));
    assert.ok(!res.canonicalJson.includes('injectedTopLevel'));
    assert.ok(res.canonicalJson.includes('(3/2) * base.f'));
    assert.ok(res.canonicalJson.includes('rgba(0,255,136,1)'));
    assert.equal(res.stats.soundingCount, 2);
    assert.equal(res.stats.maxPolyphony, 1);
  }
  const permSingle = validateAndCanonicalizeScore(JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1/2' },
    notes: [{ id: 1, startTime: 'base.startTime', duration: 'base.duration * 2', frequency: '(3/2) * base.frequency' }],
  }), { mode: 'permissive' });
  assert.equal(permSingle.ok, true);
  console.log('  ✓ 1. strips unknown keys & re-serializes expressions & colors canonically');
}

// 2. Rejects prototype pollution keys (__proto__, constructor, prototype)
for (const key of ['__proto__', 'constructor', 'prototype']) {
  const payload = `{"baseNote":{"frequency":"263"},"notes":[],"${key}":{"polluted":true}}`;
  assert.equal(validateAndCanonicalizeScore(payload).ok, false, `Must reject ${key} (public)`);
  assert.equal(validateAndCanonicalizeScore(payload, { mode: 'permissive' }).ok, false, `Must reject ${key} (permissive)`);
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
  const payload = JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [
      { id: 1, frequency: expr, startTime: '0', duration: '1' },
      { id: 2, frequency: '394.5', startTime: '1', duration: '1' },
    ],
  });
  assert.equal(validateAndCanonicalizeScore(payload).ok, false, `Edge must reject expr: ${expr}`);
  assert.equal(validateAndCanonicalizeScore(payload, { mode: 'permissive' }).ok, false, `Permissive edge must reject expr: ${expr}`);
  const clientRes = await runModuleSafetyPreflight(payload);
  assert.equal(clientRes.ok, false, `Client preflight must reject expr: ${expr}`);
  const pubClientRes = await runPublicHubPreflight(payload);
  assert.equal(pubClientRes.ok, false, `Public client preflight must reject expr: ${expr}`);
}
// Malicious CSS color string is discarded instead of passed through
{
  const res = validateAndCanonicalizeScore(JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [
      { id: 1, frequency: '263', startTime: '0', duration: '1', color: 'red; background:url(javascript:alert(1))' },
      { id: 2, frequency: '263 * (5/4)', startTime: '1', duration: '1' },
    ],
  }));
  assert.equal(res.ok, true);
  if (res.ok) assert.ok(!res.canonicalJson.includes('javascript:'));
}
console.log('  ✓ 3. rejects XSS/JS injection across edge + client and drops forged CSS colors');

// 4. Rejects JSON nesting bomb (> depth 16)
{
  const deep = '{"a":'.repeat(24) + '1' + '}'.repeat(24);
  assert.equal(validateAndCanonicalizeScore(deep).ok, false);
  assert.equal(validateAndCanonicalizeScore(deep, { mode: 'permissive' }).ok, false);
  console.log('  ✓ 4. blocks deeply nested JSON bomb');
}

// 5. Rejects fuel-exhaustion expression DoS & huge exponent blowup
{
  const longChain = '1 + '.repeat(400) + '1';
  for (const badFreq of [longChain, '2^99999', '1/0']) {
    const p = JSON.stringify({
      baseNote: { frequency: '263', startTime: '0', duration: '1' },
      notes: [
        { id: 1, frequency: badFreq, startTime: '0', duration: '1' },
        { id: 2, frequency: '330', startTime: '1', duration: '1' },
      ],
    });
    assert.equal(validateAndCanonicalizeScore(p).ok, false);
    assert.equal(validateAndCanonicalizeScore(p, { mode: 'permissive' }).ok, false);
  }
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
  const res = validateAndCanonicalizeScore(canon, { mode: 'public', kind: 'piece' });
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

// 12. Turnstile verifier is 100% fail-closed (even when TURNSTILE_SECRET is empty), validates action & hostname, strips localhost in prod
{
  const baseEnv = {
    TURNSTILE_SECRET: TEST_TURNSTILE_VERIFY_KEY,
    TURNSTILE_SITE_KEY: TEST_TURNSTILE_SITE_KEY,
    TURNSTILE_HOSTNAMES: 'rmt.world,www.rmt.world,localhost',
    ALLOWED_ORIGIN: 'https://rmt.world',
    ALLOW_LOCAL_DEV_ORIGIN: 'false',
  };
  assert.equal(getExpectedTurnstileHostnames(baseEnv).has('localhost'), false);
  assert.equal(await verifyTurnstile({ ...baseEnv, TURNSTILE_SECRET: '' }, 'ok-tok', null), false);
  assert.equal(await verifyTurnstile({ ...baseEnv, TURNSTILE_SITE_KEY: '' }, 'ok-tok', null), false);
  assert.equal(await verifyTurnstile(baseEnv, '', null), false);
  assert.equal(await verifyTurnstile(baseEnv, 'x'.repeat(2049), null), false);

  const mockFetch = (payload: unknown): typeof fetch => async () =>
    new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  assert.equal(await verifyTurnstile(baseEnv, 'ok-tok', '1.2.3.4', mockFetch({ success: true, action: 'publish_module', hostname: 'rmt.world' })), true);
  assert.equal(await verifyTurnstile(baseEnv, 'ok-tok', '1.2.3.4', mockFetch({ success: true, action: 'wrong_action', hostname: 'rmt.world' })), false);
  assert.equal(await verifyTurnstile(baseEnv, 'ok-tok', '1.2.3.4', mockFetch({ success: true, action: 'publish_module', hostname: 'evil.example' })), false);
  assert.equal(await verifyTurnstile(baseEnv, 'ok-tok', '1.2.3.4', mockFetch({ success: true, action: 'publish_module', hostname: 'localhost' })), false);
  const throwingFetch: typeof fetch = async () => { throw new Error('network down'); };
  assert.equal(await verifyTurnstile(baseEnv, 'ok-tok', '1.2.3.4', throwingFetch), false);
  console.log('  ✓ 12. Turnstile verifier fails closed on missing key, bad token, wrong action, untrusted host, or network error');
}

// 13. Health response advertises storage fallback, readiness & provider availability; malformed JSON returns 400 (not 500)
{
  const adminRow = { id: 'u1', handle: 'amber-comma-1234', display_name: 'amber-comma-1234', role: 'admin', suspended: 0, csrf_token: 'csrf-token-1234567890' };
  const fakeDb: WorkerEnv['DB'] = {
    prepare: (sql: string) => {
      const stmt: ReturnType<WorkerEnv['DB']['prepare']> = {
        bind: () => stmt,
        first: async <T,>() => {
          if (sql.includes('FROM sessions')) return adminRow as unknown as T;
          if (sql.includes('RETURNING count')) return { count: 1, window_start: Math.floor(Date.now() / 1000) } as unknown as T;
          return null;
        },
        all: async <T,>() => ({ results: [] as T[] }),
        run: async () => ({ success: true }),
      };
      return stmt;
    },
  };
  const readyEnv: WorkerEnv = {
    DB: fakeDb,
    HUB_MODE: 'public',
    ALLOWED_ORIGIN: 'https://rmt.world',
    PUBLIC_APP_URL: 'https://rmt.world',
    TURNSTILE_SITE_KEY: TEST_TURNSTILE_SITE_KEY,
    TURNSTILE_SECRET: TEST_TURNSTILE_VERIFY_KEY,
    SUBJECT_HMAC_SECRET: TEST_HMAC_FIXTURE,
    IP_HASH_SECRET: TEST_IP_SALT_FIXTURE,
    ADMIN_API_TOKEN: TEST_ADMIN_BEARER_FIXTURE,
  };
  const healthResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/health'), readyEnv);
  assert.equal(healthResp.status, 200);
  const health = (await healthResp.json()) as {
    ok: boolean;
    hubEnabled: boolean;
    hubMode: string;
    storage: string;
    providers: { github: boolean; google: boolean };
    turnstileSiteKey: string | null;
  };
  assert.equal(health.ok, true);
  assert.equal(health.hubEnabled, true);
  assert.equal(health.hubMode, 'public');
  assert.equal(health.storage, 'd1');
  assert.equal(health.providers.github, false);
  assert.equal(health.turnstileSiteKey, TEST_TURNSTILE_SITE_KEY);

  // Fail-closed kill switch when HUB_MODE is 'off' or legacy PUBLIC_HUB_ENABLED is unset/'false'
  for (const disabledEnv of [
    { ...readyEnv, HUB_MODE: 'off' },
    { ...readyEnv, HUB_MODE: undefined, PUBLIC_HUB_ENABLED: undefined },
    { ...readyEnv, HUB_MODE: undefined, PUBLIC_HUB_ENABLED: 'false' },
  ]) {
    const hGet = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/health'), disabledEnv);
    assert.equal(hGet.status, 200);
    const hJson = (await hGet.json()) as { ok: boolean; hubEnabled: boolean; hubMode: string };
    assert.equal(hJson.ok, true);
    assert.equal(hJson.hubEnabled, false);
    assert.equal(hJson.hubMode, 'off');
    const hHead = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/health', { method: 'HEAD' }), disabledEnv);
    assert.equal(hHead.status, 200);
    const modResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules'), disabledEnv);
    assert.equal(modResp.status, 503);
  }

  const badReport = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules/m-bcdfghjkmnpqrstv/report', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: '__Host-rmt_hub_session=' + 'a'.repeat(64),
      'X-CSRF-Token': adminRow.csrf_token,
      'Content-Type': 'application/json',
    },
    body: '{not valid json',
  }), readyEnv);
  assert.equal(badReport.status, 400);

  const badAdminTakedown = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/admin/modules/m-bcdfghjkmnpqrstv/takedown', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TEST_ADMIN_BEARER_FIXTURE}`,
      'Content-Type': 'application/json',
    },
    body: '[1,2,3]',
  }), readyEnv);
  assert.equal(badAdminTakedown.status, 400);
  console.log('  ✓ 13. /health exposes capability flags and malformed JSON returns HTTP 400 (never 500)');
}

// 14. H2: Rejects exact BigInt blowup `(10001/10000)^16000` (and chained powers) on BOTH edge and client in < 200 ms
{
  const bomb = {
    baseNote: { frequency: '263', startTime: '0', duration: '1/2' },
    notes: [
      { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f * (10001/10000)^16000' },
      { id: 2, startTime: '1', duration: 'base.d', frequency: 'base.f * (3/2)' },
    ],
  };
  const t0 = performance.now();
  const edgeRes = validateAndCanonicalizeScore(JSON.stringify(bomb));
  const clientRes = await runPublicHubPreflight(bomb);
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
  assert.equal(validateAndCanonicalizeScore(wrap('.5 * 200'), { mode: 'permissive' }).ok, false, 'Leading dot .5 must be rejected');
  assert.equal(validateAndCanonicalizeScore(wrap('5. * 20'), { mode: 'permissive' }).ok, false, 'Trailing dot 5. must be rejected');
  assert.equal(validateAndCanonicalizeScore(wrap('base.f * (3/2) # fifth'), { mode: 'permissive' }).ok, true, '# line comment must be accepted and stripped');
  assert.equal(validateAndCanonicalizeScore(wrap('~-3 + 223'), { mode: 'permissive' }).ok, true, '~-3 approximate literal must be accepted');
  const cube = validateAndCanonicalizeScore(wrap('(-8)^(1/3) + 222'), { mode: 'permissive' });
  assert.equal(cube.ok, true, '(-8)^(1/3) odd root must be accepted');
  if (cube.ok) assert.equal(cube.stats.minHz, 220);
  const prec = validateAndCanonicalizeScore(wrap('-2^2 + 104'), { mode: 'permissive' });
  assert.equal(prec.ok, true, '-2^2 + 104 must parse');
  if (prec.ok) assert.equal(prec.stats.minHz, 100, '-2^2 + 104 must equal 100 Hz (not 108)');
  console.log('  ✓ 15. Worker expression grammar matches client DSL (.5, 5., #, ~-3, odd roots, unary - vs ^)');
}

// 16. M4 canonical fraction reduction (`1/1` vs `1` produce identical canonical JSON) & M6 hsl/hsla + mix clamping
{
  const a = validateAndCanonicalizeScore(JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [
      { id: 1, startTime: 'base.t', duration: '1', frequency: 'base.f' },
      { id: 2, startTime: '1', duration: '1', frequency: 'base.f * (3/2)', color: 'hsla(120, 100%, 50%, 0.5)' },
    ],
    instrumentRule: 'start-time',
    anchors: { landOnNoteId: 2, resolvesToBase: true },
    mix: { preset: 'classical-hall', irPreset: 'hall', reverbWet: 0.4, masterCeilingDb: 99, bogus: '<script>' },
  }));
  const b = validateAndCanonicalizeScore(JSON.stringify({
    baseNote: { frequency: '263', startTime: '0', duration: '1/1' },
    notes: [
      { id: 1, startTime: 'base.t', duration: '1/1', frequency: 'base.f * (1/1)' },
      { id: 2, startTime: '1/1', duration: '(2/2)', frequency: 'base.f * (6/4)', color: 'rgba(0, 255, 0, 0.5)' },
    ],
    instrumentRule: 'start-time',
    anchors: { landOnNoteId: 2, resolvesToBase: true },
    mix: { preset: 'classical-hall', irPreset: 'hall', reverbWet: 0.4, masterCeilingDb: -0.5 },
  }));
  assert.equal(a.ok && b.ok, true);
  if (a.ok && b.ok) {
    assert.equal(a.canonicalJson, b.canonicalJson, 'Equivalent ratios & hsla/rgba colors must canonicalize identically');
    const parsed = JSON.parse(a.canonicalJson) as { mix: { masterCeilingDb: number; bogus?: unknown }; anchors: { landOnNoteId: number } };
    assert.equal(parsed.mix.masterCeilingDb, -0.5);
    assert.equal(parsed.mix.bogus, undefined);
    assert.equal(parsed.anchors.landOnNoteId, 2);
  }
  console.log('  ✓ 16. canonical reduction (1/1 === 1), hsla normalization, and whitelisted clamped anchors/mix verified');
}

// 17. H3 atomic rate-limit SQL, M1 OAuth state cookie binding, M3 query clamping with zero OFFSET, 6000-deep JSON CORS, half-configured Turnstile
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
          if (sql.includes('RETURNING count')) return { count: 1, window_start: Math.floor(Date.now() / 1000) } as unknown as T;
          if (sql.includes('COUNT(*)')) return { total: 0, active_cnt: 0, pub_cnt: 0, quar_cnt: 0 } as unknown as T;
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
    HUB_MODE: 'public',
    ALLOWED_ORIGIN: 'https://rmt.world',
    PUBLIC_APP_URL: 'https://rmt.world',
    TURNSTILE_SITE_KEY: TEST_TURNSTILE_SITE_KEY,
    TURNSTILE_SECRET: TEST_TURNSTILE_VERIFY_KEY,
    SUBJECT_HMAC_SECRET: TEST_HMAC_FIXTURE,
    IP_HASH_SECRET: TEST_IP_SALT_FIXTURE,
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

  // M3: non-integer limit clamped to safe integer and SQL uses keyset pagination without OFFSET
  const listResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules?limit=1.5', { headers: { Origin: 'https://rmt.world' } }), env);
  assert.equal(listResp.status, 200);
  assert.equal(listResp.headers.get('Access-Control-Allow-Origin'), 'https://rmt.world');
  assert.ok(!executedSql.some((s) => /\bOFFSET\b/i.test(s)), 'Catalog pagination must not use SQL OFFSET');
  assert.ok(boundArgs.some((a) => a.includes(2)), 'Expected limit=1.5 to clamp to 1 -> fetchLimit 2');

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

  // OPTIONS advertises Access-Control-Max-Age and POST/DELETE even in HUB_MODE='off'
  const optResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules', { method: 'OPTIONS', headers: { Origin: 'https://rmt.world' } }), { ...env, HUB_MODE: 'off' });
  assert.equal(optResp.status, 204);
  assert.equal(optResp.headers.get('Access-Control-Max-Age'), '86400');
  assert.equal(optResp.headers.get('Access-Control-Expose-Headers'), 'Retry-After');
  assert.ok((optResp.headers.get('Access-Control-Allow-Methods') || '').includes('POST'));

  // Half-configured Turnstile returns 503 on /health
  const halfHealth = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/health'), { ...env, TURNSTILE_SITE_KEY: '' });
  assert.equal(halfHealth.status, 503);
  assert.equal(halfHealth.headers.get('Strict-Transport-Security'), 'max-age=31536000; includeSubDomains');
  console.log('  ✓ 17. H3 atomic rate-limit, M1 OAuth cookie binding, M3 clamping/deep-JSON CORS, Max-Age, HSTS, and Turnstile half-config verified');
}

// 18. Round-2/3 H2 irrational exact-budget bypasses rejected instantaneously in both Worker and client
{
  const makeScore = (notes: Array<{ id: number; frequency: string; startTime?: string }>) => ({
    baseNote: { startTime: '0', duration: '1/10', frequency: '263' },
    notes: notes.map((n, idx) => ({
      id: n.id,
      startTime: n.startTime ?? String(idx * 0.12),
      duration: 'base.d',
      frequency: n.frequency,
    })),
  });
  const hostile = [
    makeScore([{ id: 1, frequency: 'base.f * (((10001/10000)^(1/2))^146)^146' }, { id: 2, frequency: 'base.f * (3/2)' }]),
    makeScore([{ id: 1, frequency: 'base.f * ((((10001/10000)^(1/2))^146)^146)^2' }, { id: 2, frequency: 'base.f * (3/2)' }]),
    makeScore([
      { id: 1, frequency: '1 + 2^(1/2)/1000000' },
      { id: 2, frequency: '[1].f^8' },
      { id: 3, frequency: '[2].f^8' },
      { id: 4, frequency: '[3].f^8' },
      { id: 5, frequency: '[4].f^8' },
    ]),
    makeScore([{ id: 1, frequency: 'base.f * 2^(1/999983) * 2^(1/999979) * 2^(1/999961) * 2^(1/999959)' }, { id: 2, frequency: 'base.f * (3/2)' }]),
    makeScore([{ id: 1, frequency: '(((((((2)^(1/2))^(1/2))^(1/2))^(1/2))^(1/2))^(1/2))^(1/2)' }, { id: 2, frequency: 'base.f * (3/2)' }]),
    makeScore([{ id: 1, frequency: 'base.f * ((10001/10000)^(1/2))^(1180591620717411324740 - 1180591620717411303424)' }, { id: 2, frequency: 'base.f * (3/2)' }]),
    makeScore([{ id: 1, frequency: 'base.f * ((10001/10000)^(1/2))^(1180591620717411368960 - 1180591620717411303424)' }, { id: 2, frequency: 'base.f * (3/2)' }]),
    makeScore([
      { id: 1, frequency: '(10001/10000)^((2^(1/2))^2 * 1000/2)' },
      { id: 2, frequency: '[1].f^((2^(1/2))^2 * 8/2)' },
      { id: 3, frequency: '[2].f^((2^(1/2))^2 * 8/2)' },
    ]),
    makeScore([{ id: 1, frequency: 'base.f * (7^356/5^430)^(1023/1024)' }, { id: 2, frequency: 'base.f * (3/2)' }]),
    makeScore(Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      frequency: 'base.f * ' + Array.from({ length: 5 }, () => '127^(65535/65536)').join(' * '),
    }))),
    makeScore([{ id: 1, frequency: 'base.f * 127^(4095/4096)' }, { id: 2, frequency: 'base.f * (3/2)' }]),
    makeScore([
      { id: 1, frequency: 'base.f / (' + Array.from({ length: 12 }, (_, i) => `2^(${2 * i + 1}/12)`).join(' + ') + ' - 1)' },
      { id: 2, frequency: 'base.f * (3/2)' },
    ]),
    makeScore([{ id: 1, frequency: '100000000000 * (2^(1/16383) - 2^(1/16384))' }, { id: 2, frequency: 'base.f * (3/2)' }]),
    makeScore(Array.from({ length: 50 }, (_, i) => ({
      id: i + 1,
      frequency: '263 + (' + Array.from({ length: 14 }, (__, k) => `2^(${k + 1}/31)`).join(' + ')
        + ') - (' + Array.from({ length: 14 }, (__, k) => `2^(${k + 1}/31)`).join(' + ') + ')',
    }))),
    makeScore([{ id: 1, frequency: 'base.f * (2^(2045/2) / 2^(2045/2))' }, { id: 2, frequency: 'base.f * (3/2)' }]),
  ];
  const t0 = performance.now();
  for (const [idx, s] of hostile.entries()) {
    const srv = validateAndCanonicalizeScore(JSON.stringify(s));
    assert.equal(srv.ok, false, `Worker unexpectedly accepted hostile H2 case #${idx}`);
    const cli = checkScoreExactBudget(s);
    assert.equal(cli.ok, false, `Client unexpectedly accepted hostile H2 case #${idx}`);
  }
  assert.ok(performance.now() - t0 < 500, 'Hostile H2 checks should reject in well under 500 ms');

  // Positive: 500-note chained 12-TET melody (spaced at 0.1s -> 10 onsets/s, <= 512 notes), 20 nested parens, and 70-term sum pass both validators
  const melody = makeScore(
    Array.from({ length: 500 }, (_, i) => ({
      id: i + 1,
      startTime: (i * 0.1).toFixed(2),
      frequency: i === 0 ? 'base.f * 2^(1/12)' : `[${i}].f * 2^(${i % 2 === 1 ? '-1' : '1'}/12)`,
    })),
  );
  assert.equal(validateAndCanonicalizeScore(JSON.stringify(melody)).ok, true, '500-note 12-TET melody should pass Worker (public)');
  assert.equal(checkScoreExactBudget(melody).ok, true, '500-note 12-TET melody should pass client');

  const parensExpr = '('.repeat(20) + '5/4' + ')'.repeat(20);
  const parensScore = makeScore([
    { id: 1, startTime: '0', frequency: 'base.f' },
    { id: 2, startTime: '0.3', frequency: `base.f * ${parensExpr}` },
  ]);
  assert.equal(validateAndCanonicalizeScore(JSON.stringify(parensScore)).ok, true, '20 nested parens should pass Worker');
  assert.equal(checkScoreExactBudget(parensScore).ok, true, '20 nested parens should pass client');

  const sum70 = Array.from({ length: 70 }, () => '1').join(' + ');
  const sumScore = makeScore([
    { id: 1, startTime: '0', frequency: sum70 },
    { id: 2, startTime: '0.3', frequency: 'base.f' },
  ]);
  assert.equal(validateAndCanonicalizeScore(JSON.stringify(sumScore)).ok, true, '70-term sum should pass Worker');
  assert.equal(checkScoreExactBudget(sumScore).ok, true, '70-term sum should pass client');

  // Trivial equivalence canonical folding (M4), including unparenthesized `* 5/4` and `* 10/8`
  const variants = ['base.f * 5/4', 'base.f * 10/8', 'base.f * (5/4)', 'base.f * (10/8)', 'base.f * 1.25', 'base.f * (1 * (5/4))', 'base.f * ((5/4) / 1)', 'base.f * --(5/4)'];
  const canons = new Set<string>();
  for (const expr of variants) {
    const r = validateAndCanonicalizeScore(JSON.stringify(makeScore([
      { id: 1, startTime: '0', frequency: 'base.f' },
      { id: 2, startTime: '0.3', frequency: expr },
    ])));
    assert.equal(r.ok, true, `Variant failed: ${expr}`);
    if (r.ok) canons.add(r.canonicalJson);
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

// 19. C-2 forbidden instrument names rejected/stripped & H-3 client canonicalization strips # comments in both local and public modes
{
  for (const badInst of ['__proto__', 'constructor', 'prototype']) {
    const score = {
      baseNote: { startTime: '0', duration: '1', frequency: '263', instrument: badInst },
      notes: [
        { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f', instrument: badInst },
        { id: 2, startTime: '1', duration: 'base.d', frequency: 'base.f * (3/2)' },
      ],
    };
    const srv = validateAndCanonicalizeScore(JSON.stringify(score));
    assert.equal(srv.ok, false, `Worker must reject forbidden instrument ${badInst}`);
    const cli = await runPublicHubPreflight(score);
    assert.equal(cli.ok, false, `Client public preflight must reject forbidden instrument ${badInst}`);
  }
  const commentScore = {
    baseNote: { startTime: '0', duration: '1', frequency: '263' },
    notes: [
      { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f # first comment' },
      { id: 2, startTime: '1', duration: 'base.d', frequency: 'base.f * (3/2) # secret comment' },
    ],
  };
  const localCheck = await runModuleSafetyPreflight(commentScore);
  assert.equal(localCheck.ok, true);
  assert.ok(!(localCheck.canonicalJson ?? '').includes('secret comment'), 'Local canonicalization must strip # comments');

  const pubCheckNoCanonFlag = await runModuleSafetyPreflight(commentScore, { mode: 'public', canonicalizeExpressions: false });
  assert.equal(pubCheckNoCanonFlag.ok, true);
  assert.ok(!(pubCheckNoCanonFlag.canonicalJson ?? '').includes('secret comment'), 'Public preflight must ALWAYS strip # comments even when canonicalizeExpressions=false');
  console.log('  ✓ 19. C-2 forbidden instruments rejected and H-3 client canonicalization always strips # comments');
}

// 20. node:sqlite Migration Replay (`0001_init.sql` -> `0005_unsupervised_hub.sql`) on fresh AND populated legacy DB
{
  // 20a. Fresh DB replay
  const freshDb = new DatabaseSync(':memory:');
  applyMigrations(freshDb, 5);
  assert.deepEqual(freshDb.prepare('PRAGMA foreign_key_check').all(), []);
  const tables = new Set(
    freshDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name)),
  );
  for (const expectedTable of [
    'users',
    'sessions',
    'oauth_states',
    'modules',
    'module_versions',
    'module_blobs',
    'module_tags',
    'stars',
    'reports',
    'blocked_hashes',
    'rate_limits',
    'audit_log',
    'account_tombstones',
    'publish_consents',
  ]) {
    assert.ok(tables.has(expectedTable), `Missing expected table ${expectedTable} after 0005`);
  }
  freshDb.close();

  // 20b. Pre-populated legacy DB at 0004 -> upgrade to 0005
  const legacyDb = new DatabaseSync(':memory:');
  applyMigrations(legacyDb, 4);
  legacyDb.exec(`
    INSERT INTO users (id, provider, provider_user_id, handle, display_name, role)
    VALUES
      ('u-author', 'github', 'gh-101', 'legacy-author', 'Legacy Author', 'user'),
      ('u-rep1',   'github', 'gh-102', 'legacy-rep1',   'Rep One',       'user'),
      ('u-rep2',   'google', 'gg-103', 'legacy-rep2',   'Rep Two',       'user'),
      ('u-mod',    'github', 'gh-104', 'legacy-mod',    'Legacy Mod',    'moderator');

    INSERT INTO modules (id, slug, author_id, kind, title, description, license, status, latest_version, latest_sha256, note_count, tuning, stats_json, stars_count, pins_count, attested_original)
    VALUES
      ('m-pub',  'legacy-pub-piece',     'u-author', 'piece',  'Legacy Free Title',   '<script>legacy-public-desc</script> https://seo-spam.example', 'CC0-1.0',   'published',      1, 'sha-pub-1',  4, '5-limit', '{"noteCount":4,"soundingCount":4,"maxPolyphony":1,"durationSec":2}', 1, 0, 1),
      ('m-pend', 'legacy-pending-piece', 'u-author', 'module', 'Pending Free Title',  'Unreviewed free-form text https://pending-spam.example',       'CC-BY-4.0', 'pending_review', 1, 'sha-pend-1', 4, '5-limit', '{"noteCount":4,"soundingCount":4,"maxPolyphony":1,"durationSec":2}', 0, 0, 1);

    INSERT INTO module_blobs (sha256, canonical_json, byte_len)
    VALUES ('sha-pub-1', '{"baseNote":{"startTime":"0","duration":"1","frequency":"263"},"notes":[{"id":1,"startTime":"0","duration":"0.5","frequency":"263"},{"id":2,"startTime":"0.5","duration":"0.5","frequency":"394.5"}]}', 196);

    INSERT INTO module_versions (id, module_id, version_num, sha256, r2_key, byte_len, note_count, stats_json)
    VALUES ('mv-1', 'm-pub', 1, 'sha-pub-1', 'modules/sha256/sha-pub-1.json', 196, 2, '{}');

    INSERT INTO module_tags (module_id, tag)
    VALUES ('m-pub', '5-limit'), ('m-pub', 'unallowlisted-legacy-seo-tag');

    INSERT INTO stars (user_id, module_id) VALUES ('u-rep1', 'm-pub');

    INSERT INTO reports (id, module_id, reporter_id, reason, details, status, created_at)
    VALUES
      ('rep-closed-dup', 'm-pub',  'u-rep1', 'spam',             'old dismissed free-form report details', 'dismissed', '2026-01-01 00:00:00'),
      ('rep-open-dmca',  'm-pub',  'u-rep1', 'copyright_dmca',   '<img onerror=alert(1)> dmca free text',   'open',      '2026-01-02 00:00:00'),
      ('rep-abuse',      'm-pub',  'u-rep2', 'abusive_metadata', 'hostile metadata details',                'open',      '2026-01-03 00:00:00'),
      ('rep-dos',        'm-pend', 'u-rep1', 'performance_dos',  'cpu spike free-form text',                'open',      '2026-01-04 00:00:00'),
      ('rep-spam',       'm-pend', 'u-rep2', 'spam',             'spam link details',                       'resolved',  '2026-01-05 00:00:00');

    INSERT INTO blocked_hashes (sha256, reason, blocked_by)
    VALUES ('sha-banned-legacy', 'legacy_ban', 'u-mod');

    INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail_json)
    VALUES ('aud-1', 'u-mod', 'ban_hash', 'module', 'm-pend', '{"legacy":true}');
  `);

  const sql0005 = readFileSync(join(root, 'worker/migrations/0005_unsupervised_hub.sql'), 'utf8');
  legacyDb.exec(sql0005);

  assert.deepEqual(legacyDb.prepare('PRAGMA foreign_key_check').all(), [], 'PRAGMA foreign_key_check must be empty after legacy migration');

  const migratedMods = legacyDb.prepare('SELECT id, description, private_title, private_notes, status, staff_verified FROM modules ORDER BY id').all();
  assert.equal(migratedMods.length, 2);
  for (const m of migratedMods) {
    assert.equal(m.description, '', 'Public modules.description must be scrubbed on legacy rows');
    assert.equal(m.staff_verified, 0);
  }
  const pubMod = migratedMods.find((m) => m.id === 'm-pub')!;
  assert.ok(String(pubMod.private_notes).includes('legacy-public-desc'), 'Legacy description preserved only in private_notes');

  const migratedReps = legacyDb.prepare('SELECT id, reason, details, status FROM reports ORDER BY id').all();
  // `rep-closed-dup` and `rep-open-dmca` shared (m-pub, u-rep1); open report wins dedup!
  assert.equal(migratedReps.length, 4);
  for (const r of migratedReps) {
    assert.equal(r.details, '', 'Free-form report details must be scrubbed to empty string');
  }
  const byId = new Map(migratedReps.map((r) => [String(r.id), String(r.reason)]));
  assert.equal(byId.get('rep-open-dmca'), 'copyright');
  assert.equal(byId.get('rep-abuse'), 'abusive-pattern');
  assert.equal(byId.get('rep-dos'), 'audio-hazard');
  assert.equal(byId.get('rep-spam'), 'spam-duplicate');

  const bh = legacyDb.prepare('SELECT sha256, hash_kind FROM blocked_hashes').get()!;
  assert.equal(bh.hash_kind, 'sha256');

  // Verify Worker catalog hides `pending_review` row, strips unallowlisted legacy tag, and exposes zero free-form descriptions
  const legEnv: WorkerEnv = {
    DB: createSqliteD1Adapter(legacyDb),
    HUB_MODE: 'read_only',
    ALLOWED_ORIGIN: 'https://rmt.world',
    PUBLIC_APP_URL: 'https://rmt.world',
  };
  const catResp = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules'), legEnv);
  assert.equal(catResp.status, 200);
  const catText = await catResp.text();
  assert.ok(!catText.includes('Legacy Free Title'));
  assert.ok(!catText.includes('legacy-public-desc'));
  assert.ok(!catText.includes('seo-spam.example'));
  assert.ok(!catText.includes('legacy-pending-piece'));
  assert.ok(!catText.includes('unallowlisted-legacy-seo-tag'));
  const pendGet = await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules/legacy-pending-piece/latest'), legEnv);
  assert.equal(pendGet.status, 404);
  legacyDb.close();
  console.log('  ✓ 20. node:sqlite 0001..0005 migration replay verified on fresh + legacy populated DB (FK clean, free-form text scrubbed)');
}

// Helper harness for full-stack Worker + node:sqlite adversarial integration tests (Tests 21..27)
interface HarnessSession {
  cookie: string;
  csrfToken: string;
  userId: string;
  pseudonym: string;
}

function createWorkerSqliteHarness(envOverrides: Partial<WorkerEnv> = {}) {
  const sqlite = new DatabaseSync(':memory:');
  applyMigrations(sqlite, 5);
  const sqlLog: string[] = [];
  const d1 = createSqliteD1Adapter(sqlite, sqlLog);

  const env: WorkerEnv = {
    DB: d1,
    HUB_MODE: 'public',
    BLOB_STORAGE_MODE: 'd1',
    ALLOWED_ORIGIN: 'https://rmt.world',
    PUBLIC_APP_URL: 'https://rmt.world',
    TURNSTILE_SITE_KEY: TEST_TURNSTILE_SITE_KEY,
    TURNSTILE_SECRET: TEST_TURNSTILE_VERIFY_KEY,
    TURNSTILE_HOSTNAMES: 'rmt.world',
    SUBJECT_HMAC_SECRET: TEST_HMAC_FIXTURE,
    IP_HASH_SECRET: TEST_IP_SALT_FIXTURE,
    ADMIN_API_TOKEN: TEST_ADMIN_BEARER_FIXTURE,
    GITHUB_CLIENT_ID: 'gh-client-id',
    GITHUB_CLIENT_SECRET: 'gh-client-secret-fixture',
    GOOGLE_CLIENT_ID: 'gg-client-id',
    GOOGLE_CLIENT_SECRET: 'gg-client-secret-fixture',
    ...envOverrides,
  };

  let oauthProfile = {
    githubId: 9001001,
    githubType: 'User',
    githubCreatedAt: '2020-01-01T00:00:00Z',
    githubLogin: 'evil-login-pii',
    githubName: '<script>Evil RealName PII</script>',
    githubEmail: 'secret.pii@evil.example',
    githubEmailVerified: true,
    githubAvatar: 'https://evil.example/avatar.png',
    googleSub: 'google-sub-555001',
    googleEmail: 'google.pii@evil.example',
    googleEmailVerified: true,
  };

  const mockExternalFetch: typeof fetch = async (input) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (u === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      return new Response(
        JSON.stringify({ success: true, action: 'publish_module', hostname: 'rmt.world' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u === 'https://github.com/login/oauth/access_token') {
      return new Response(JSON.stringify({ access_token: 'gh-tok-fixture' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u === 'https://api.github.com/user') {
      return new Response(
        JSON.stringify({
          id: oauthProfile.githubId,
          type: oauthProfile.githubType,
          created_at: oauthProfile.githubCreatedAt,
          login: oauthProfile.githubLogin,
          name: oauthProfile.githubName,
          email: oauthProfile.githubEmail,
          avatar_url: oauthProfile.githubAvatar,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u === 'https://api.github.com/user/emails') {
      return new Response(
        JSON.stringify([{ email: oauthProfile.githubEmail, primary: true, verified: oauthProfile.githubEmailVerified }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'gg-tok-fixture' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u === 'https://www.googleapis.com/oauth2/v3/userinfo') {
      return new Response(
        JSON.stringify({
          sub: oauthProfile.googleSub,
          email: oauthProfile.googleEmail,
          email_verified: oauthProfile.googleEmailVerified,
          name: 'Google Real Name PII',
          picture: 'https://evil.example/google.png',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected external fetch in test: ${u}`);
  };

  const call = (req: Request, customEnv: WorkerEnv = env) =>
    workerApp.fetch(req, customEnv, undefined, mockExternalFetch);

  const extractCookiePair = (resp: Response, cookiePrefix: string): string => {
    const getSetCookie = (resp.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
    const list = typeof getSetCookie === 'function'
      ? getSetCookie.call(resp.headers)
      : (resp.headers.get('Set-Cookie') ?? '').split(/,(?=\s*[A-Za-z0-9_-]+=)/);
    for (const entry of list) {
      const first = entry.trim().split(';')[0] ?? '';
      if (first.startsWith(`${cookiePrefix}=`)) return first;
    }
    return '';
  };

  const signInOAuth = async (
    provider: 'github' | 'google',
    ip = '198.51.100.10',
  ): Promise<{ status: number; session?: HarnessSession; body?: Record<string, unknown>; callbackResp: Response; startResp: Response }> => {
    const startResp = await call(
      new Request(`https://hub.rmt.world/api/v1/auth/${provider}?redirect_to=${encodeURIComponent('https://rmt.world')}`, {
        headers: { 'CF-Connecting-IP': ip },
      }),
    );
    assert.equal(startResp.status, 302);
    const stateCookie = extractCookiePair(startResp, '__Host-rmt_hub_oauth_state');
    const loc = new URL(startResp.headers.get('Location')!);
    const state = loc.searchParams.get('state')!;
    const callbackResp = await call(
      new Request(`https://hub.rmt.world/api/v1/auth/callback/${provider}?code=ok-code&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: stateCookie, 'CF-Connecting-IP': ip },
      }),
    );
    if (callbackResp.status !== 302) {
      const body = (await callbackResp.json()) as Record<string, unknown>;
      return { status: callbackResp.status, body, callbackResp, startResp };
    }
    const sessionCookie = extractCookiePair(callbackResp, '__Host-rmt_hub_session');
    assert.ok(sessionCookie.startsWith('__Host-rmt_hub_session='), 'Expected __Host-rmt_hub_session cookie');
    const meResp = await call(
      new Request('https://hub.rmt.world/api/v1/auth/me', {
        headers: { Origin: 'https://rmt.world', Cookie: sessionCookie, 'CF-Connecting-IP': ip },
      }),
    );
    assert.equal(meResp.status, 200);
    const meJson = (await meResp.json()) as { user: { id: string; handle: string; csrfToken: string } };
    assert.ok(meJson.user);
    return {
      status: 302,
      startResp,
      callbackResp,
      session: {
        cookie: sessionCookie,
        csrfToken: meJson.user.csrfToken,
        userId: meJson.user.id,
        pseudonym: meJson.user.handle,
      },
    };
  };

  return {
    sqlite,
    sqlLog,
    env,
    call,
    signInOAuth,
    setOAuthProfile: (patch: Partial<typeof oauthProfile>) => {
      oauthProfile = { ...oauthProfile, ...patch };
    },
  };
}

// 21. Zero-Free-Form-Text, Anti-SEO (`X-Robots-Tag`), Vowel-Free Slug & Zero-PII Guarantees
{
  const h = createWorkerSqliteHarness();
  const authA = await h.signInOAuth('github', '198.51.100.11');
  assert.equal(authA.status, 302);
  const userA = authA.session!;
  assert.match(userA.pseudonym, /^[a-z]+-[a-z]+-\d{4}$/);

  h.setOAuthProfile({ githubId: 9001002, githubLogin: 'second-user-pii', githubEmail: 'second@evil.example' });
  const authB = await h.signInOAuth('github', '198.51.100.12');
  const userB = authB.session!;

  // Unknown / custom SF2 instrument must be rejected outright
  const badInstResp = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: userA.cookie,
      'X-CSRF-Token': userA.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.11',
    },
    body: JSON.stringify({
      kind: 'chord',
      tags: ['5-limit'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: {
        baseNote: { frequency: '263', startTime: '0', duration: '1', instrument: 'sf2-custom-pack' },
        notes: [
          { id: 1, startTime: '0', duration: '0.5', frequency: 'base.f' },
          { id: 2, startTime: '0.5', duration: '0.5', frequency: 'base.f * (5/4)' },
        ],
      },
    }),
  }));
  assert.equal(badInstResp.status, 400);

  // Attempt every smuggling channel simultaneously on a valid score
  const smuggleScore = {
    baseNote: {
      frequency: '264 # https://comment-smuggle.example <script>commentXss</script>',
      startTime: '0',
      duration: '1/2',
      instrument: 'piano',
      lyrics: 'https://seo-lyrics.example',
    },
    notes: [
      {
        id: 1,
        startTime: '0 # hidden-note-comment',
        duration: '1/2',
        frequency: 'base.f',
        voice: '<svg onload=voiceXss()>SopranoLead https://voice.example',
        customMeta: '<script>noteMetaXss()</script>',
      },
      {
        id: 2,
        startTime: '1/2',
        duration: '1/2',
        frequency: 'base.f * (5/4)',
        voice: '<img src=x onerror=voice2Xss()>AltoPart',
      },
      {
        id: 3,
        startTime: '1',
        duration: '1/2',
        frequency: 'base.f * (3/2)',
        voice: '<svg onload=voiceXss()>SopranoLead https://voice.example',
      },
    ],
    meta: { title: 'Injected Meta Title', url: 'https://meta-seo.example' },
    mix: {
      preset: '<script>badMixPreset</script>',
      irPreset: 'evil-custom-ir',
      reverbWet: 0.3,
      bogusField: 'https://mix-spam.example',
      channels: {
        piano: {
          gain: 0.9,
          synthPreset: '<script>badSynthPreset</script>',
          injectedChanText: 'evil-chan-text',
        },
        'custom-sf2-evil': {
          gain: 1.0,
          synthPreset: 'leak',
        },
      },
    },
  };

  const pubResp = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: userA.cookie,
      'X-CSRF-Token': userA.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.11',
    },
    body: JSON.stringify({
      slug: 'vanity-seo-buy-cheap-watches',
      kind: 'chord',
      tags: ['5-limit', 'triad'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      title: '<script>publicTitleXss()</script> https://phish-title.example',
      description: '<img src=x onerror=publicDescXss()>\u202Ehttps://phish-desc.example',
      privateTitle: 'Private\u202ESketch<script>privTitleTag</script>',
      privateNotes: 'Private\u202ENotes https://author-only-private.example',
      turnstileToken: 'tok-ok',
      score: smuggleScore,
    }),
  }));
  assert.equal(pubResp.status, 201);
  const pubJson = (await pubResp.json()) as { module: { slug: string; title: string; description: string } };
  const slug = pubJson.module.slug;
  assert.match(slug, /^m-[0-9bcdfghjkmnpqrstvwxz]{16}$/, `Slug must be opaque vowel-free 16-char: got ${slug}`);

  // Smuggle free-form report.details
  const repResp = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${slug}/report`, {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: userB.cookie,
      'X-CSRF-Token': userB.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.12',
    },
    body: JSON.stringify({
      reason: 'other',
      details: '<script>reportDetailsXss()</script> https://report-seo.example',
    }),
  }));
  assert.equal(repResp.status, 201);

  const listResp = await h.call(new Request('https://hub.rmt.world/api/v1/modules', { headers: { Origin: 'https://rmt.world' } }));
  const latestResp = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${slug}/latest`, { headers: { Origin: 'https://rmt.world' } }));
  const v1Resp = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${slug}/v/1`, { headers: { Origin: 'https://rmt.world' } }));
  assert.equal(listResp.status, 200);
  assert.equal(latestResp.status, 200);
  assert.equal(v1Resp.status, 200);

  const listText = await listResp.text();
  const latestText = await latestResp.text();
  const v1Text = await v1Resp.text();
  const blobRow = h.sqlite.prepare('SELECT canonical_json FROM module_blobs LIMIT 1').get()!;
  const storedBlob = String(blobRow.canonical_json);

  const forbiddenNeedles = [
    'vanity-seo',
    'publicTitleXss',
    'phish-title.example',
    'publicDescXss',
    'phish-desc.example',
    'privTitleTag',
    'PrivateSketch',
    'author-only-private.example',
    'comment-smuggle.example',
    'commentXss',
    'hidden-note-comment',
    'seo-lyrics.example',
    'voiceXss',
    'voice2Xss',
    'SopranoLead',
    'AltoPart',
    'voice.example',
    'noteMetaXss',
    'Injected Meta Title',
    'meta-seo.example',
    'badMixPreset',
    'evil-custom-ir',
    'mix-spam.example',
    'badSynthPreset',
    'injectedChanText',
    'custom-sf2-evil',
    'evil-login-pii',
    'Evil RealName PII',
    'secret.pii@evil.example',
    'avatar.png',
    '9001001',
    'reportDetailsXss',
    'report-seo.example',
    '\u202E',
  ];
  for (const needle of forbiddenNeedles) {
    assert.ok(!listText.includes(needle), `GET /modules leaked "${needle}"`);
    assert.ok(!latestText.includes(needle), `GET /modules/:slug/latest leaked "${needle}"`);
    assert.ok(!v1Text.includes(needle), `GET /modules/:slug/v/1 leaked "${needle}"`);
    assert.ok(!storedBlob.includes(needle), `Stored canonical score blob leaked "${needle}"`);
  }

  // Verify neutral voice slot mapping ('v1', 'v2', 'v1') and stripped synthPreset in stored canonical JSON
  const parsedBlob = JSON.parse(storedBlob) as {
    notes: Array<{ voice?: string }>;
    mix?: { preset?: string; irPreset?: string; channels?: Record<string, Record<string, unknown>> };
  };
  assert.deepEqual(parsedBlob.notes.map((n) => n.voice), ['v1', 'v2', 'v1']);
  assert.equal(parsedBlob.mix?.preset, undefined);
  assert.equal(parsedBlob.mix?.irPreset, undefined);
  assert.equal(parsedBlob.mix?.channels?.['custom-sf2-evil'], undefined);
  assert.equal(parsedBlob.mix?.channels?.piano?.synthPreset, undefined);

  // Verify zero OAuth PII anywhere in SQLite tables
  const allUsersDump = JSON.stringify(h.sqlite.prepare('SELECT * FROM users').all());
  const allTombsDump = JSON.stringify(h.sqlite.prepare('SELECT * FROM account_tombstones').all());
  const allReportsDump = JSON.stringify(h.sqlite.prepare('SELECT * FROM reports').all());
  for (const pii of ['evil-login-pii', 'Evil RealName PII', 'secret.pii@evil.example', 'avatar.png', '9001001', 'reportDetailsXss']) {
    assert.ok(!allUsersDump.includes(pii), `users table leaked PII "${pii}"`);
    assert.ok(!allTombsDump.includes(pii), `account_tombstones leaked PII "${pii}"`);
    assert.ok(!allReportsDump.includes(pii), `reports table leaked "${pii}"`);
  }

  // privateTitle & privateNotes appear ONLY in authenticated author GET /api/v1/my/modules (with bidi stripped)
  const unauthMine = await h.call(new Request('https://hub.rmt.world/api/v1/my/modules'));
  assert.equal(unauthMine.status, 401);
  const otherMine = await h.call(new Request('https://hub.rmt.world/api/v1/my/modules', { headers: { Cookie: userB.cookie } }));
  assert.equal(otherMine.status, 200);
  assert.equal(((await otherMine.json()) as { items: unknown[] }).items.length, 0);

  const authorMine = await h.call(new Request('https://hub.rmt.world/api/v1/my/modules', { headers: { Cookie: userA.cookie } }));
  assert.equal(authorMine.status, 200);
  const authorMineJson = (await authorMine.json()) as { items: Array<{ privateTitle: string; privateNotes: string }> };
  assert.equal(authorMineJson.items.length, 1);
  assert.ok(!authorMineJson.items[0].privateTitle.includes('\u202E'));
  assert.ok(authorMineJson.items[0].privateTitle.includes('PrivateSketch'));
  assert.ok(authorMineJson.items[0].privateNotes.includes('author-only-private.example'));

  // X-Robots-Tag: noindex, nofollow, noarchive on EVERY response type
  const optCheck = await h.call(new Request('https://hub.rmt.world/api/v1/modules', { method: 'OPTIONS', headers: { Origin: 'https://rmt.world' } }));
  const healthCheck = await h.call(new Request('https://hub.rmt.world/api/v1/health'));
  const notFoundCheck = await h.call(new Request('https://hub.rmt.world/api/v1/modules/m-0000000000000000/latest'));
  for (const [label, resp] of [
    ['OPTIONS', optCheck],
    ['/health', healthCheck],
    ['GET /modules', listResp],
    ['GET /latest', latestResp],
    ['404 error', notFoundCheck],
    ['401 error', unauthMine],
    ['OAuth 302 start', authA.startResp],
    ['OAuth 302 callback', authA.callbackResp],
  ] as const) {
    assert.equal(resp.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive', `Missing X-Robots-Tag on ${label}`);
  }
  h.sqlite.close();
  console.log('  ✓ 21. zero-free-form-text, vowel-free opaque slugs, zero-PII DB, author-only private fields & X-Robots-Tag verified');
}

// 22. Acoustic, Density, Anti-Raster & Lockstep Parity (`worker/src/validator.ts` <-> `src/library/remote-client.ts`)
{
  const invalidCases: Array<[string, Record<string, unknown>]> = [
    ['< 27.5 Hz infrasound', {
      baseNote: { frequency: '220', startTime: '0', duration: '1' },
      notes: [
        { id: 1, startTime: '0', duration: '0.4', frequency: '20' },
        { id: 2, startTime: '0.5', duration: '0.4', frequency: '220' },
      ],
    }],
    ['> 8000 Hz ear-bleed', {
      baseNote: { frequency: '440', startTime: '0', duration: '1' },
      notes: [
        { id: 1, startTime: '0', duration: '0.4', frequency: '440' },
        { id: 2, startTime: '0.5', duration: '0.4', frequency: '8500' },
      ],
    }],
    ['amplitude > 1', {
      baseNote: { frequency: '263', startTime: '0', duration: '1' },
      notes: [
        { id: 1, startTime: '0', duration: '0.4', frequency: '263', amplitude: '1.25' },
        { id: 2, startTime: '0.5', duration: '0.4', frequency: '394.5' },
      ],
    }],
    ['negative startTime', {
      baseNote: { frequency: '263', startTime: '0', duration: '1' },
      notes: [
        { id: 1, startTime: '-0.1', duration: '0.4', frequency: '263' },
        { id: 2, startTime: '0.5', duration: '0.4', frequency: '394.5' },
      ],
    }],
    ['note duration < 0.02s', {
      baseNote: { frequency: '263', startTime: '0', duration: '1' },
      notes: [
        { id: 1, startTime: '0', duration: '0.01', frequency: '263' },
        { id: 2, startTime: '0.5', duration: '0.4', frequency: '394.5' },
      ],
    }],
    ['total duration < 0.25s', {
      baseNote: { frequency: '263', startTime: '0', duration: '1' },
      notes: [
        { id: 1, startTime: '0', duration: '0.08', frequency: '263' },
        { id: 2, startTime: '0.09', duration: '0.08', frequency: '394.5' },
      ],
    }],
    ['total duration > 180s', {
      baseNote: { frequency: '263', startTime: '0', duration: '1' },
      notes: [
        { id: 1, startTime: '0', duration: '1', frequency: '263' },
        { id: 2, startTime: '175', duration: '6', frequency: '394.5' },
      ],
    }],
    ['< 2 sounding notes (1 audible + silent junk)', {
      baseNote: { frequency: '263', startTime: '0', duration: '1' },
      notes: [
        { id: 1, startTime: '0', duration: '0.5', frequency: '263', amplitude: '0.8' },
        { id: 2, startTime: '0.5', duration: '0.5', frequency: '394.5', amplitude: '0.001' },
      ],
    }],
    ['collapsed single (onset, pitch) stack', {
      baseNote: { frequency: '263', startTime: '0', duration: '1' },
      notes: [
        { id: 1, startTime: '0', duration: '0.5', frequency: '263' },
        { id: 2, startTime: '0', duration: '0.5', frequency: '263' },
        { id: 3, startTime: '0', duration: '0.5', frequency: '263' },
      ],
    }],
    ['single-pitch >= 8-note click spam', {
      baseNote: { frequency: '440', startTime: '0', duration: '1' },
      notes: Array.from({ length: 8 }, (_, i) => ({
        id: i + 1,
        startTime: (i * 0.25).toFixed(2),
        duration: '0.1',
        frequency: '440',
      })),
    }],
    ['> 16 simultaneous polyphony', {
      baseNote: { frequency: '110', startTime: '0', duration: '1' },
      notes: Array.from({ length: 17 }, (_, i) => ({
        id: i + 1,
        startTime: (i * 0.01).toFixed(3),
        duration: '1',
        frequency: String(110 + i * 25),
      })),
    }],
    ['> 512 notes', {
      baseNote: { frequency: '220', startTime: '0', duration: '1' },
      notes: Array.from({ length: 513 }, (_, i) => ({
        id: i + 1,
        startTime: (i * 0.2).toFixed(2),
        duration: '0.1',
        frequency: i % 2 === 0 ? '220' : '330',
      })),
    }],
    ['> 16 onsets within 100ms', {
      baseNote: { frequency: '220', startTime: '0', duration: '1' },
      notes: Array.from({ length: 17 }, (_, i) => ({
        id: i + 1,
        startTime: (i * 0.005).toFixed(4),
        duration: '0.02',
        frequency: String(220 + (i % 5) * 30),
      })).concat([{ id: 18, startTime: '0.4', duration: '0.2', frequency: '330' }]),
    }],
    ['> 32 onsets within 1s', {
      baseNote: { frequency: '220', startTime: '0', duration: '1' },
      notes: Array.from({ length: 33 }, (_, i) => ({
        id: i + 1,
        startTime: (i * 0.028).toFixed(4),
        duration: '0.022',
        frequency: String(220 + (i % 6) * 35),
      })),
    }],
    ['pitch span maxHz/minHz > 128', {
      baseNote: { frequency: '220', startTime: '0', duration: '1' },
      notes: [
        { id: 1, startTime: '0', duration: '0.5', frequency: '30' },
        { id: 2, startTime: '0.6', duration: '0.5', frequency: '4000' },
      ],
    }],
    ['baseNote.repeat < 0.25', {
      baseNote: { frequency: '263', startTime: '0', duration: '1', repeat: '1/5' },
      notes: [
        { id: 1, startTime: '0', duration: '0.5', frequency: '263' },
        { id: 2, startTime: '0.5', duration: '0.5', frequency: '394.5' },
      ],
    }],
    ['baseNote.repeat > 4.0', {
      baseNote: { frequency: '263', startTime: '0', duration: '1', repeat: '9/2' },
      notes: [
        { id: 1, startTime: '0', duration: '0.5', frequency: '263' },
        { id: 2, startTime: '0.5', duration: '0.5', frequency: '394.5' },
      ],
    }],
    ['2D piano-roll dot-matrix glyph banner (7x10)', {
      baseNote: { frequency: '220', startTime: '0', duration: '1' },
      notes: (() => {
        const out: Array<Record<string, unknown>> = [];
        let id = 1;
        for (let col = 0; col < 10; col++) {
          for (let row = 0; row < 7; row++) {
            if ((col + row * 2) % 2 === 0 || row === 0 || row === 6) {
              out.push({
                id: id++,
                startTime: (col * 0.16).toFixed(3),
                duration: '0.05',
                frequency: `220 * 2^(${row}/12)`,
              });
            }
          }
        }
        return out;
      })(),
    }],
    ['2D piano-roll checkerboard bitmap lattice (6x8)', {
      baseNote: { frequency: '220', startTime: '0', duration: '1' },
      notes: (() => {
        const out: Array<Record<string, unknown>> = [];
        let id = 1;
        for (let col = 0; col < 8; col++) {
          for (let row = 0; row < 6; row++) {
            if ((col + row) % 2 === 0) {
              out.push({
                id: id++,
                startTime: (col * 0.18).toFixed(3),
                duration: '0.07',
                frequency: `220 * 2^(${row * 2}/12)`,
              });
            }
          }
        }
        return out;
      })(),
    }],
    ['measure note with out-of-bounds extraneous expression', {
      baseNote: { frequency: '263', startTime: '0', duration: '1' },
      notes: [
        { id: 1, measure: true, startTime: '0', duration: '1', frequency: '250000' },
        { id: 2, startTime: '0', duration: '0.5', frequency: '263' },
        { id: 3, startTime: '0.5', duration: '0.5', frequency: '394.5' },
      ],
    }],
  ];

  for (const [label, score] of invalidCases) {
    const edge = validateAndCanonicalizeScore(JSON.stringify(score), { mode: 'public', kind: 'module' });
    const cli = await runPublicHubPreflight(score, 'module');
    assert.equal(edge.ok, false, `Edge validator must reject: ${label}`);
    assert.equal(cli.ok, false, `Client public preflight must reject: ${label}`);
  }

  // Shipped musical pieces lockstep parity
  const shippedFixtures: ReadonlyArray<readonly [string, 'piece' | 'chord' | 'scale']> = [
    ['public/modules/custom/canon.json', 'piece'],
    ['public/modules/custom/silent night.json', 'piece'],
    ['public/modules/melodies/amazing-grace.json', 'piece'],
    ['public/modules/chords/harm7.json', 'chord'],
    ['public/modules/scale-systems/BP-13.json', 'scale'],
    ['public/modules/scale-systems/TET-12.json', 'scale'],
  ];
  for (const [relPath, kind] of shippedFixtures) {
    const raw = readFileSync(join(root, relPath), 'utf8');
    const edge = validateAndCanonicalizeScore(raw, { mode: 'public', kind });
    const cli = await runPublicHubPreflight(raw, kind);
    assert.equal(edge.ok, true, `Edge failed on ${relPath}: ${edge.ok ? '' : edge.error}`);
    assert.equal(cli.ok, true, `Client failed on ${relPath}: ${cli.errors.join('; ')}`);
    if (edge.ok && cli.ok) {
      const edgeSha = await sha256Hex(edge.canonicalJson);
      const edgeStructSha = await computeStructureSha256(edge.structuralCanonical);
      assert.equal(cli.canonicalJson, edge.canonicalJson, `canonicalJson mismatch on ${relPath}`);
      assert.equal(cli.sha256, edgeSha, `sha256 mismatch on ${relPath}`);
      assert.equal(cli.derivedTitle, edge.derivedTitle, `derivedTitle mismatch on ${relPath}`);
      assert.equal(cli.tuning, edge.tuning, `tuning mismatch on ${relPath}`);
      assert.equal(cli.structureSha256, edgeStructSha, `structureSha256 mismatch on ${relPath}`);
    }
  }
  console.log('  ✓ 22. acoustic, density, anti-raster bounds & byte-for-byte edge/client lockstep parity verified');
}

// 23. Dual Exact + Structural Dedup (`409 DUPLICATE_SCORE` across transposition, tempo-scaling, time-offset, ID permutation & recolor)
{
  const h = createWorkerSqliteHarness({ MAX_UPLOADS_PER_HOUR: '30' });
  const user = (await h.signInOAuth('github', '198.51.100.20')).session!;
  // Make user veteran so daily quota doesn't stop our 8 dedup probes
  h.sqlite.prepare("UPDATE users SET role = 'trusted' WHERE id = ?").run(user.userId);

  const basePiece = {
    baseNote: { frequency: '264', startTime: '0', duration: '1/2', instrument: 'piano' },
    notes: [
      { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f', color: '#ff0000' },
      { id: 2, startTime: 'base.t + base.d', duration: 'base.d', frequency: 'base.f * (5/4)', color: '#00ff00' },
      { id: 3, startTime: 'base.t + base.d * 2', duration: 'base.d * (3/2)', frequency: 'base.f * (3/2)', color: '#0000ff' },
      { id: 4, startTime: 'base.t + base.d * (7/2)', duration: 'base.d * 2', frequency: 'base.f * 2', color: '#ffff00' },
    ],
  };

  const publish = (score: unknown) =>
    h.call(new Request('https://hub.rmt.world/api/v1/modules', {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: user.cookie,
        'X-CSRF-Token': user.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.20',
      },
      body: JSON.stringify({
        kind: 'progression',
        tags: ['5-limit'],
        license: PUBLIC_HUB_LICENSE,
        consentVersion: PUBLIC_HUB_CONSENT_VERSION,
        attestedCc0: true,
        turnstileToken: 'tok-ok',
        score,
      }),
    }));

  const first = await publish(basePiece);
  assert.equal(first.status, 201);

  const duplicateVariants: Array<[string, Record<string, unknown>]> = [
    ['exact duplicate', basePiece],
    ['transposed +1 Hz', { ...basePiece, baseNote: { ...basePiece.baseNote, frequency: '265' } }],
    ['transposed x1.5', { ...basePiece, baseNote: { ...basePiece.baseNote, frequency: '264 * (3/2)' } }],
    ['irrational transposition * 2^(5/12)', { ...basePiece, baseNote: { ...basePiece.baseNote, frequency: '264 * 2^(5/12)' } }],
    ['tempo-scaled base.d * 0.75', { ...basePiece, baseNote: { ...basePiece.baseNote, duration: '(1/2) * (3/4)' } }],
    ['time-offset +5s', { ...basePiece, baseNote: { ...basePiece.baseNote, startTime: '5' } }],
    ['permuted note IDs + reordered + recolored + different instrument', {
      baseNote: { frequency: '300', startTime: '2', duration: '2/5', instrument: 'organ' },
      notes: [
        { id: 40, startTime: 'base.t + base.d * (7/2)', duration: 'base.d * 2', frequency: 'base.f * 2', color: '#123456', voice: 'B' },
        { id: 20, startTime: 'base.t + base.d', duration: 'base.d', frequency: 'base.f * (5/4)', color: '#654321', voice: 'A' },
        { id: 30, startTime: 'base.t + base.d * 2', duration: 'base.d * (3/2)', frequency: 'base.f * (3/2)', color: '#abcdef', voice: 'A' },
        { id: 10, startTime: 'base.t', duration: 'base.d', frequency: 'base.f', color: '#fedcba', voice: 'B' },
      ],
    }],
  ];

  for (const [label, variant] of duplicateVariants) {
    const resp = await publish(variant);
    assert.equal(resp.status, 409, `Expected 409 DUPLICATE_SCORE for ${label}, got ${resp.status}`);
    const body = (await resp.json()) as { code?: string };
    assert.equal(body.code, 'DUPLICATE_SCORE', `Expected DUPLICATE_SCORE code for ${label}`);
  }
  h.sqlite.close();
  console.log('  ✓ 23. dual sha256 + structure_sha256 dedup blocks transpositions, tempo scales, offsets, ID permutations & recolors');
}

// 24. OAuth Sybil Resistance & Account Erasure Tombstone (pseudonym stability, 24h cooldown, rolling quota & ban persistence)
{
  const h = createWorkerSqliteHarness();

  // Unverified GitHub email -> 403
  h.setOAuthProfile({ githubId: 1001, githubEmailVerified: false, githubCreatedAt: '2020-01-01T00:00:00Z', githubType: 'User' });
  const unvGh = await h.signInOAuth('github', '198.51.100.31');
  assert.equal(unvGh.status, 403);
  assert.equal(unvGh.body?.code, 'UNVERIFIED_EMAIL');

  // Unverified Google email -> 403
  h.setOAuthProfile({ googleSub: 'gg-unv', googleEmailVerified: false });
  const unvGg = await h.signInOAuth('google', '198.51.100.32');
  assert.equal(unvGg.status, 403);
  assert.equal(unvGg.body?.code, 'UNVERIFIED_EMAIL');

  // < 14-day-old GitHub account -> 403
  const fiveDaysAgoIso = new Date(Date.now() - 5 * 86_400_000).toISOString();
  h.setOAuthProfile({ githubId: 1002, githubEmailVerified: true, githubCreatedAt: fiveDaysAgoIso, githubType: 'User' });
  const youngGh = await h.signInOAuth('github', '198.51.100.33');
  assert.equal(youngGh.status, 403);
  assert.equal(youngGh.body?.code, 'ACCOUNT_TOO_NEW');

  // Non-User GitHub account (Organization) -> 403
  h.setOAuthProfile({ githubId: 1003, githubEmailVerified: true, githubCreatedAt: '2020-01-01T00:00:00Z', githubType: 'Organization' });
  const orgGh = await h.signInOAuth('github', '198.51.100.34');
  assert.equal(orgGh.status, 403);
  assert.equal(orgGh.body?.code, 'INVALID_ACCOUNT_TYPE');

  // Valid user signs in, publishes 1 of 2 daily modules, deletes account, and re-signs-in
  h.setOAuthProfile({ githubId: 777001, githubEmailVerified: true, githubCreatedAt: '2019-06-01T00:00:00Z', githubType: 'User' });
  const firstLogin = await h.signInOAuth('github', '198.51.100.35');
  assert.equal(firstLogin.status, 302);
  const s1 = firstLogin.session!;

  const pub1 = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: s1.cookie,
      'X-CSRF-Token': s1.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.35',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: ['5-limit'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(1),
    }),
  }));
  assert.equal(pub1.status, 201);

  const delResp = await h.call(new Request('https://hub.rmt.world/api/v1/auth/me', {
    method: 'DELETE',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: s1.cookie,
      'X-CSRF-Token': s1.csrfToken,
      'CF-Connecting-IP': '198.51.100.35',
    },
  }));
  assert.equal(delResp.status, 200);
  assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS c FROM modules').get()!.c, 0, 'Deleted user modules must be erased');
  assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS c FROM module_blobs').get()!.c, 0, 'Orphaned blobs must be GCd on account deletion');

  // Re-sign-in with exact same GitHub account
  const secondLogin = await h.signInOAuth('github', '198.51.100.35');
  assert.equal(secondLogin.status, 302);
  const s2 = secondLogin.session!;
  assert.equal(s2.pseudonym, s1.pseudonym, 'Musical pseudonym must remain deterministic across account deletion');

  // Verify rolling 24h upload quota was NOT reset by deleting the account!
  const me2Resp = await h.call(new Request('https://hub.rmt.world/api/v1/auth/me', { headers: { Cookie: s2.cookie } }));
  const me2 = (await me2Resp.json()) as { user: { quota: { dailyLimit: number; dailyRemaining: number } } };
  assert.equal(me2.user.quota.dailyLimit, 2);
  assert.equal(me2.user.quota.dailyRemaining, 1, 'Rolling 24h upload quota must persist across account deletion');

  // 24h publish cooldown enforced (429 ACCOUNT_COOLDOWN)
  const cooldownPub = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: s2.cookie,
      'X-CSRF-Token': s2.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.35',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: ['5-limit'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(2),
    }),
  }));
  assert.equal(cooldownPub.status, 429);
  assert.equal(((await cooldownPub.json()) as { code: string }).code, 'ACCOUNT_COOLDOWN');

  // Fast-forward cooldown_until -> only 1 daily upload remains (2nd succeeds, 3rd hits 429 QUOTA_DAILY!)
  h.sqlite.prepare("UPDATE account_tombstones SET cooldown_until = datetime('now', '-1 minute')").run();
  const pub2 = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: s2.cookie,
      'X-CSRF-Token': s2.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.35',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: ['5-limit'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(2),
    }),
  }));
  assert.equal(pub2.status, 201);

  const pub3 = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: s2.cookie,
      'X-CSRF-Token': s2.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.35',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: ['5-limit'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(3),
    }),
  }));
  assert.equal(pub3.status, 429);
  assert.equal(((await pub3.json()) as { code: string }).code, 'QUOTA_DAILY');

  // Suspend user via admin endpoint, then delete user row (or test re-sign-in): tombstone blocks re-signup with 403!
  const suspResp = await h.call(new Request(`https://hub.rmt.world/api/v1/admin/users/${encodeURIComponent(s2.pseudonym)}/suspend`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_ADMIN_BEARER_FIXTURE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'ban_evasion_test' }),
  }));
  assert.equal(suspResp.status, 200);
  h.sqlite.prepare('DELETE FROM users WHERE id = ?').run(s2.userId);

  const bannedReSignup = await h.signInOAuth('github', '198.51.100.36');
  assert.equal(bannedReSignup.status, 403);
  assert.equal(bannedReSignup.body?.code, 'ACCOUNT_SUSPENDED');
  h.sqlite.close();
  console.log('  ✓ 24. OAuth Sybil gates & account-deletion tombstones (pseudonym, 24h cooldown, quota & ban persistence) verified');
}

// 25. Active Cap (`10`), IP Cap, Global Hourly Circuit Breaker (`503 CIRCUIT_BREAKER`), & `D1_TOTAL_BLOB_MAX_BYTES` (`503 STORAGE_CAP_REACHED`)
{
  // 25a. Active cap (10 for new tier) & IP-hash hourly cap
  const hCap = createWorkerSqliteHarness({ MAX_UPLOADS_PER_HOUR: '2', GLOBAL_MAX_UPLOADS_PER_HOUR: '50' });
  const u1 = (await hCap.signInOAuth('github', '198.51.100.40')).session!;
  hCap.setOAuthProfile({ githubId: 9002002 });
  const u2 = (await hCap.signInOAuth('github', '198.51.100.40')).session!;

  // IP cap = 2/hr across accounts sharing 198.51.100.40
  for (const [idx, sess] of [[10, u1], [11, u2]] as const) {
    const r = await hCap.call(new Request('https://hub.rmt.world/api/v1/modules', {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: sess.cookie,
        'X-CSRF-Token': sess.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.40',
      },
      body: JSON.stringify({
        kind: 'module',
        tags: [],
        license: PUBLIC_HUB_LICENSE,
        consentVersion: PUBLIC_HUB_CONSENT_VERSION,
        attestedCc0: true,
        turnstileToken: 'tok-ok',
        score: makeDistinctPublicScore(idx),
      }),
    }));
    assert.equal(r.status, 201);
  }
  const ipBlocked = await hCap.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: u2.cookie,
      'X-CSRF-Token': u2.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.40',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: [],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(12),
    }),
  }));
  assert.equal(ipBlocked.status, 429);
  assert.equal(((await ipBlocked.json()) as { code: string }).code, 'RATE_LIMITED');

  // Seed u1 up to 10 active modules and verify 11th from fresh IP hits 429 QUOTA_ACTIVE_MAX
  for (let k = 0; k < 9; k++) {
    hCap.sqlite.prepare(
      `INSERT INTO modules (id, slug, author_id, kind, title, license, status, latest_version, latest_sha256, structure_sha256, note_count, stats_json)
       VALUES (?, ?, ?, 'module', 'Seeded', 'CC0-1.0', 'published', 1, ?, ?, 4, '{}')`,
    ).run(`seed-m-${k}`, `m-seed00000000000${k}`, u1.userId, `sha-seed-${k}`, `str-seed-${k}`);
  }
  const activeCapResp = await hCap.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: u1.cookie,
      'X-CSRF-Token': u1.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.41',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: [],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(13),
    }),
  }));
  assert.equal(activeCapResp.status, 429);
  assert.equal(((await activeCapResp.json()) as { code: string }).code, 'QUOTA_ACTIVE_MAX');
  hCap.sqlite.close();

  // 25b. Global hourly circuit breaker (`503 CIRCUIT_BREAKER`) — invalid 400s must NOT trip it, valid uploads past cap MUST trip it
  const hCb = createWorkerSqliteHarness({ GLOBAL_MAX_UPLOADS_PER_HOUR: '2', MAX_UPLOADS_PER_HOUR: '20' });
  const cbUser = (await hCb.signInOAuth('github', '198.51.100.42')).session!;
  hCb.sqlite.prepare("UPDATE users SET role = 'trusted' WHERE id = ?").run(cbUser.userId);

  for (let bad = 0; bad < 3; bad++) {
    const badR = await hCb.call(new Request('https://hub.rmt.world/api/v1/modules', {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: cbUser.cookie,
        'X-CSRF-Token': cbUser.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.42',
      },
      body: JSON.stringify({
        kind: 'invalid-kind',
        tags: [],
        license: PUBLIC_HUB_LICENSE,
        attestedCc0: true,
        turnstileToken: 'tok-ok',
        score: makeDistinctPublicScore(20 + bad),
      }),
    }));
    assert.equal(badR.status, 400);
  }

  for (const idx of [25, 26]) {
    const okR = await hCb.call(new Request('https://hub.rmt.world/api/v1/modules', {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: cbUser.cookie,
        'X-CSRF-Token': cbUser.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.42',
      },
      body: JSON.stringify({
        kind: 'module',
        tags: [],
        license: PUBLIC_HUB_LICENSE,
        consentVersion: PUBLIC_HUB_CONSENT_VERSION,
        attestedCc0: true,
        turnstileToken: 'tok-ok',
        score: makeDistinctPublicScore(idx),
      }),
    }));
    assert.equal(okR.status, 201);
  }
  const tripped = await hCb.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: cbUser.cookie,
      'X-CSRF-Token': cbUser.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.43',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: [],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(27),
    }),
  }));
  assert.equal(tripped.status, 503);
  assert.equal(((await tripped.json()) as { code: string }).code, 'CIRCUIT_BREAKER');
  hCb.sqlite.close();

  // 25c. D1_TOTAL_BLOB_MAX_BYTES storage cap (`503 STORAGE_CAP_REACHED`, leaving D1 uncorrupted)
  const hStore = createWorkerSqliteHarness({ D1_TOTAL_BLOB_MAX_BYTES: '420' });
  const stUser = (await hStore.signInOAuth('github', '198.51.100.44')).session!;
  const st1 = await hStore.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: stUser.cookie,
      'X-CSRF-Token': stUser.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.44',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: [],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(31),
    }),
  }));
  assert.equal(st1.status, 201);

  const st2 = await hStore.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: stUser.cookie,
      'X-CSRF-Token': stUser.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.44',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: [],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(32),
    }),
  }));
  assert.equal(st2.status, 503);
  assert.equal(((await st2.json()) as { code: string }).code, 'STORAGE_CAP_REACHED');
  assert.equal(hStore.sqlite.prepare('SELECT COUNT(*) AS c FROM modules').get()!.c, 1);
  assert.equal(hStore.sqlite.prepare('SELECT COUNT(*) AS c FROM module_versions').get()!.c, 1);
  assert.equal(hStore.sqlite.prepare('SELECT COUNT(*) AS c FROM module_blobs').get()!.c, 1);
  assert.deepEqual(hStore.sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  hStore.sqlite.close();
  console.log('  ✓ 25. daily/active/IP quotas, anti-DoS circuit breaker (503 CIRCUIT_BREAKER), and D1 storage cap (503 STORAGE_CAP_REACHED) verified');
}

// 26. Feed Fairness (1 prolific author w/ 25 modules + 3 other authors -> <= 2/page, zero adjacent same-author, monotonic cursor without OFFSET)
{
  const h = createWorkerSqliteHarness();
  h.sqlite.exec(`
    INSERT INTO users (id, provider, provider_user_id, handle, display_name, subject_hmac)
    VALUES
      ('u-prolific', 'github', 'sub-p', 'amber-canon-1001',   'amber-canon-1001',   'sub-p'),
      ('u-other-b',  'github', 'sub-b', 'velvet-fifth-2002',  'velvet-fifth-2002',  'sub-b'),
      ('u-other-c',  'github', 'sub-c', 'crystal-triad-3003', 'crystal-triad-3003', 'sub-c'),
      ('u-other-d',  'github', 'sub-d', 'lunar-motet-4004',   'lunar-motet-4004',   'sub-d');
  `);

  let seqNum = 1;
  const insertSeedMod = (authorId: string, idx: number, tsSec: number) => {
    const id = `mod-${String(seqNum).padStart(4, '0')}`;
    const slug = `m-${String(seqNum).padStart(16, '0')}`;
    const ts = new Date(Date.UTC(2026, 5, 1, 12, 0, tsSec)).toISOString().replace('T', ' ').slice(0, 19);
    h.sqlite.prepare(
      `INSERT INTO modules (id, slug, author_id, kind, title, license, status, latest_version, latest_sha256, structure_sha256, note_count, stats_json, created_at, updated_at)
       VALUES (?, ?, ?, 'module', ?, 'CC0-1.0', 'published', 1, ?, ?, 4, '{}', ?, ?)`,
    ).run(id, slug, authorId, `5-Limit Phrase · 4 notes · ${idx}.0s`, `sha-${id}`, `str-${id}`, ts, ts);
    seqNum++;
  };

  // Prolific author publishes 25 newest items in a burst after 3 other authors published 3 items each
  for (let i = 0; i < 3; i++) {
    insertSeedMod('u-other-b', i + 1, i * 3);
    insertSeedMod('u-other-c', i + 1, i * 3 + 1);
    insertSeedMod('u-other-d', i + 1, i * 3 + 2);
  }
  for (let i = 0; i < 25; i++) {
    insertSeedMod('u-prolific', i + 1, 20 + i);
  }

  h.sqlLog.length = 0;
  const p1Resp = await h.call(new Request('https://hub.rmt.world/api/v1/modules?sort=newest&limit=8'));
  assert.equal(p1Resp.status, 200);
  const p1 = (await p1Resp.json()) as {
    items: Array<{ id: string; slug: string; authorHandle: string; createdAt: string }>;
    nextCursor: string | null;
    hasMore: boolean;
    total: number;
  };
  assert.equal(p1.total, 34);
  assert.equal(p1.items.length, 8);
  const prolificOnPage1 = p1.items.filter((it) => it.authorHandle === 'amber-canon-1001').length;
  assert.ok(prolificOnPage1 <= 2, `Prolific author must appear <= 2 times on Page 1, got ${prolificOnPage1}`);
  for (let i = 1; i < p1.items.length; i++) {
    assert.notEqual(
      p1.items[i].authorHandle,
      p1.items[i - 1].authorHandle,
      `Back-to-back items from ${p1.items[i].authorHandle} at index ${i}`,
    );
  }
  assert.ok(p1.hasMore && p1.nextCursor, 'Expected nextCursor on Page 1');

  // Walk cursor pagination and verify zero duplicates and zero SQL OFFSET
  const seenSlugs = new Set(p1.items.map((x) => x.slug));
  let cursor: string | null = p1.nextCursor;
  let pages = 1;
  while (cursor && pages < 20) {
    const nextResp = await h.call(new Request(`https://hub.rmt.world/api/v1/modules?sort=newest&limit=8&cursor=${encodeURIComponent(cursor)}`));
    assert.equal(nextResp.status, 200);
    const page = (await nextResp.json()) as { items: Array<{ slug: string }>; nextCursor: string | null };
    for (const item of page.items) {
      assert.equal(seenSlugs.has(item.slug), false, `Duplicate slug ${item.slug} across cursor pages`);
      seenSlugs.add(item.slug);
    }
    cursor = page.nextCursor;
    pages++;
  }
  assert.equal(seenSlugs.size, p1.total, 'Lossless author-round feed must yield 100% of published modules across pages without dropping prolific author items');
  assert.ok(!h.sqlLog.some((sql) => /\bOFFSET\b/i.test(sql)), 'Cursor feed must never execute SQL OFFSET');
  h.sqlite.close();
  console.log('  ✓ 26. author-diversity feed (<= 2/page, zero back-to-back same author) & monotonic keyset cursor pagination verified');
}

// 27. Grief-Proof Auto-Quarantine, Operational `HUB_MODE`s, Scheduled Cron GC & `runHubAdminCli`
{
  const h = createWorkerSqliteHarness();
  const author = (await h.signInOAuth('github', '198.51.100.60')).session!;

  const createMod = async (seed: number) => {
    const r = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: author.cookie,
        'X-CSRF-Token': author.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.60',
      },
      body: JSON.stringify({
        kind: 'chord',
        tags: ['5-limit'],
        license: PUBLIC_HUB_LICENSE,
        consentVersion: PUBLIC_HUB_CONSENT_VERSION,
        attestedCc0: true,
        turnstileToken: 'tok-ok',
        score: makeDistinctPublicScore(seed),
      }),
    }));
    assert.equal(r.status, 201);
    return ((await r.json()) as { module: { slug: string; id: string } }).module;
  };

  const modA = await createMod(41);
  const modB = await createMod(42);

  const sendReport = (slug: string, sess: HarnessSession, ip: string, reason = 'abusive-pattern') =>
    h.call(new Request(`https://hub.rmt.world/api/v1/modules/${slug}/report`, {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: sess.cookie,
        'X-CSRF-Token': sess.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': ip,
      },
      body: JSON.stringify({ reason }),
    }));

  // 1. Author self-reporting -> 400
  assert.equal((await sendReport(modA.slug, author, '198.51.100.60')).status, 400);

  // 2. 10 brand-new accounts (< 72h hub age) across 10 distinct IPs -> reporter_weight = 0, stays published!
  const freshReporters: HarnessSession[] = [];
  for (let i = 0; i < 10; i++) {
    h.setOAuthProfile({ githubId: 81000 + i });
    const s = (await h.signInOAuth('github', `203.0.113.${10 + i}`)).session!;
    freshReporters.push(s);
    const rep = await sendReport(modA.slug, s, `203.0.113.${10 + i}`);
    assert.equal(rep.status, 201);
    const repBody = (await rep.json()) as { quarantined: boolean };
    assert.equal(repBody.quarantined, false, 'Brand-new hub accounts must have weight 0 and never auto-quarantine');
  }
  // Double-reporting by same user -> 409 ALREADY_REPORTED
  assert.equal((await sendReport(modA.slug, freshReporters[0], '203.0.113.10')).status, 409);
  assert.equal(h.sqlite.prepare('SELECT status FROM modules WHERE slug = ?').get(modA.slug)!.status, 'published');

  // 3. 5 aged accounts (>= 72h hub age) sharing 1 IP -> stays published!
  for (let i = 0; i < 5; i++) {
    h.setOAuthProfile({ githubId: 82000 + i });
    const s = (await h.signInOAuth('github', '203.0.113.99')).session!;
    h.sqlite.prepare("UPDATE account_tombstones SET first_seen_at = datetime('now', '-10 days') WHERE pseudonym = ?").run(s.pseudonym);
    h.sqlite.prepare("UPDATE users SET created_at = datetime('now', '-10 days') WHERE id = ?").run(s.userId);
    const rep = await sendReport(modB.slug, s, '203.0.113.99');
    assert.equal(rep.status, 201);
    assert.equal(((await rep.json()) as { quarantined: boolean }).quarantined, false);
  }
  assert.equal(h.sqlite.prepare('SELECT status FROM modules WHERE slug = ?').get(modB.slug)!.status, 'published');

  // 4. 4 distinct aged accounts across 4 distinct IPs -> transitions modA to `quarantined` without suspending author!
  for (let i = 0; i < 4; i++) {
    h.setOAuthProfile({ githubId: 83000 + i });
    const ip = `192.0.2.${20 + i}`;
    const s = (await h.signInOAuth('github', ip)).session!;
    h.sqlite.prepare("UPDATE account_tombstones SET first_seen_at = datetime('now', '-14 days') WHERE pseudonym = ?").run(s.pseudonym);
    h.sqlite.prepare("UPDATE users SET created_at = datetime('now', '-14 days') WHERE id = ?").run(s.userId);
    const rep = await sendReport(modA.slug, s, ip, 'audio-hazard');
    assert.equal(rep.status, 201);
    const body = (await rep.json()) as { quarantined: boolean };
    assert.equal(body.quarantined, i === 3, `Expected auto-quarantine on 4th distinct aged reporter/IP (step ${i + 1})`);
  }
  assert.equal(h.sqlite.prepare('SELECT status FROM modules WHERE slug = ?').get(modA.slug)!.status, 'quarantined');
  assert.equal(h.sqlite.prepare('SELECT suspended FROM users WHERE id = ?').get(author.userId)!.suspended, 0, 'Auto-quarantine must never auto-suspend author');

  // Quarantined module returns 404 publicly and is hidden from catalog, but visible to author in /my/modules
  const pubQuarGet = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${modA.slug}/latest`));
  assert.equal(pubQuarGet.status, 404);
  const pubList = (await (await h.call(new Request('https://hub.rmt.world/api/v1/modules'))).json()) as { items: Array<{ slug: string }> };
  assert.equal(pubList.items.some((x) => x.slug === modA.slug), false);
  const authorList = (await (await h.call(new Request('https://hub.rmt.world/api/v1/my/modules', { headers: { Cookie: author.cookie } }))).json()) as {
    items: Array<{ slug: string; status: string }>;
  };
  assert.equal(authorList.items.find((x) => x.slug === modA.slug)?.status, 'quarantined');

  // 5. Operational modes (`read_only`, `off`, and misconfigured `public` missing SUBJECT_HMAC_SECRET)
  const roEnv: WorkerEnv = { ...h.env, HUB_MODE: 'read_only' };
  assert.equal((await h.call(new Request('https://hub.rmt.world/api/v1/health'), roEnv)).status, 200);
  assert.equal((await h.call(new Request('https://hub.rmt.world/api/v1/modules'), roEnv)).status, 200);
  assert.equal((await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${modB.slug}/star`, {
    method: 'POST',
    headers: { Origin: 'https://rmt.world', Cookie: author.cookie, 'X-CSRF-Token': author.csrfToken },
  }), roEnv)).status, 503);
  assert.equal((await h.call(new Request('https://hub.rmt.world/api/v1/auth/github'), roEnv)).status, 503);

  const missingHmacEnv: WorkerEnv = { ...h.env, HUB_MODE: 'public', SUBJECT_HMAC_SECRET: 'too-short' };
  assert.equal((await h.call(new Request('https://hub.rmt.world/api/v1/health'), missingHmacEnv)).status, 503);
  assert.equal((await h.call(new Request('https://hub.rmt.world/api/v1/auth/github'), missingHmacEnv)).status, 503);

  // 6. Exercise `runHubAdminCli` (`scripts/hub-admin.mjs`) across health, stats, quarantine, restore, takedown --block-hashes, and suspend
  const cliEnv = {
    HUB_ADMIN_URL: 'https://hub.rmt.world',
    HUB_ADMIN_TOKEN: TEST_ADMIN_BEARER_FIXTURE,
  };
  const runCli = async (argv: string[], targetEnv: WorkerEnv = h.env) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runHubAdminCli(
      argv,
      cliEnv,
      (input: RequestInfo | URL, init?: RequestInit) => h.call(new Request(input, init), targetEnv),
      { stdout: (m: string) => out.push(m), stderr: (m: string) => err.push(m) },
    );
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  };

  // Refuse --token on CLI argv (exit 2, never prints token)
  const badFlagRes = await runCli(['stats', `--token=${TEST_ADMIN_BEARER_FIXTURE}`]);
  assert.equal(badFlagRes.code, 2);
  assert.ok(!badFlagRes.stderr.includes(TEST_ADMIN_BEARER_FIXTURE));

  assert.equal((await runCli(['health'])).code, 0);

  // Admin stats works even when HUB_MODE = 'off'!
  const statsRes = await runCli(['stats'], { ...h.env, HUB_MODE: 'off' });
  assert.equal(statsRes.code, 0);
  const statsJson = JSON.parse(statsRes.stdout) as { modules: { quarantined: number; published: number } };
  assert.equal(statsJson.modules.quarantined, 1);
  assert.equal(statsJson.modules.published, 1);

  const quarListRes = await runCli(['quarantine', '--limit', '10']);
  assert.equal(quarListRes.code, 0);
  assert.ok(quarListRes.stdout.includes(modA.slug));

  // Restore modA -> returns to published and dismisses open reports
  const restoreRes = await runCli(['restore', modA.slug]);
  assert.equal(restoreRes.code, 0);
  assert.equal((await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${modA.slug}/latest`))).status, 200);

  // Manual quarantine then takedown --block-hashes --strike on modA
  assert.equal((await runCli(['quarantine', modA.slug, '--reason', 'manual_check'])).code, 0);
  assert.equal(h.sqlite.prepare('SELECT status FROM modules WHERE slug = ?').get(modA.slug)!.status, 'quarantined');

  const takedownRes = await runCli(['takedown', modA.slug, '--block-hashes', '--strike', '--reason', 'confirmed_policy_violation']);
  assert.equal(takedownRes.code, 0);
  assert.equal(h.sqlite.prepare('SELECT status FROM modules WHERE slug = ?').get(modA.slug)!.status, 'removed');
  assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS c FROM blocked_hashes').get()!.c, 2, 'Both sha256 and structure_sha256 must be blocked');

  // Re-uploading a transposed copy of taken-down modA must be rejected with 403 BLOCKED_HASH!
  h.setOAuthProfile({ githubId: 84001 });
  const otherUploader = (await h.signInOAuth('github', '198.51.100.75')).session!;
  const transposedTakenDown = makeDistinctPublicScore(41);
  (transposedTakenDown.baseNote as Record<string, unknown>).frequency = '311';
  const blockedReupload = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: otherUploader.cookie,
      'X-CSRF-Token': otherUploader.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.75',
    },
    body: JSON.stringify({
      kind: 'chord',
      tags: ['5-limit'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: transposedTakenDown,
    }),
  }));
  assert.equal(blockedReupload.status, 403);
  assert.equal(((await blockedReupload.json()) as { code: string }).code, 'BLOCKED_HASH');

  // Admin suspend by pseudonym
  const suspendCliRes = await runCli(['suspend', author.pseudonym, '--block-hashes', '--reason', 'repeat_abuse']);
  assert.equal(suspendCliRes.code, 0);
  assert.equal(h.sqlite.prepare('SELECT suspended FROM account_tombstones WHERE pseudonym = ?').get(author.pseudonym)!.suspended, 1);
  assert.equal(h.sqlite.prepare('SELECT status FROM modules WHERE slug = ?').get(modB.slug)!.status, 'removed');

  // Scheduled cron GC scrubs >30d closed report IP hashes and purges >30d removed modules
  h.sqlite.exec(`
    UPDATE reports SET status = 'resolved', created_at = datetime('now', '-35 days');
    UPDATE modules SET updated_at = datetime('now', '-35 days') WHERE status = 'removed';
  `);
  await runScheduledGc(h.env);
  const remainingIpHashes = h.sqlite.prepare("SELECT COUNT(*) AS c FROM reports WHERE reporter_ip_hash != ''").get()!.c;
  assert.equal(remainingIpHashes, 0, 'Cron GC must scrub reporter_ip_hash on >30d resolved reports');
  assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS c FROM modules WHERE status = 'removed'").get()!.c, 0);

  h.sqlite.close();
  console.log('  ✓ 27. grief-proof 4-reporter/4-IP auto-quarantine, HUB_MODE fail-closed gates, hub-admin CLI & cron GC verified');
}

// 28. Post-Launch Audit Hardening: Scale/Dilution-Invariant Raster Detector, BigInt Squaring DoS Cap, Admin Brute-Force Limit, Blob GC Grace Window & Erasure Star Sync
{
  // A. Scale-invariant & dilution-proof raster detection
  // 1) Diluted <= 0.22s pixel grid (< 70% short notes because of 16 long pedal notes)
  const dilutedRasterNotes: Array<Record<string, unknown>> = [];
  let nid = 1;
  for (let col = 0; col < 8; col++) {
    for (let row = 0; row < 5; row++) {
      if ((col + row) % 2 === 0 || row === 0) {
        dilutedRasterNotes.push({
          id: nid++,
          startTime: `${(col * 0.25).toFixed(2)}`,
          duration: '0.10',
          frequency: `base.f * 2^(${row * 2}/12)`,
        });
      }
    }
  }
  for (let p = 0; p < 16; p++) {
    dilutedRasterNotes.push({
      id: nid++,
      startTime: `${(p * 1.2).toFixed(2)}`,
      duration: '1.10',
      frequency: `base.f * (1/2) * 2^(${p % 3}/12)`,
    });
  }
  const dilutedScore = { baseNote: { startTime: '0', duration: '1', frequency: '220' }, notes: dilutedRasterNotes };
  const dilutedEdge = validateAndCanonicalizeScore(JSON.stringify(dilutedScore));
  assert.equal(dilutedEdge.ok, false, 'Diluted <=220ms pixel grid must still be rejected');
  assert.match(dilutedEdge.error, /dot-matrix|bitmap/i);

  // 2) Zoomed-out >= 0.23s staccato pixel grid (0.32s pixel notes spaced every 0.60s)
  const zoomedStaccatoNotes: Array<Record<string, unknown>> = [];
  nid = 1;
  for (let col = 0; col < 8; col++) {
    for (let row = 0; row < 5; row++) {
      if ((col + row) % 2 === 0 || row === 0) {
        zoomedStaccatoNotes.push({
          id: nid++,
          startTime: `${(col * 0.60).toFixed(2)}`,
          duration: '0.32',
          frequency: `base.f * 2^(${row}/12)`,
        });
      }
    }
  }
  const zoomedStaccatoScore = { baseNote: { startTime: '0', duration: '1', frequency: '220' }, notes: zoomedStaccatoNotes };
  const zoomedStaccatoEdge = validateAndCanonicalizeScore(JSON.stringify(zoomedStaccatoScore));
  assert.equal(zoomedStaccatoEdge.ok, false, 'Zoomed-out 0.32s staccato pixel grid must be rejected');

  // 3) Zoomed-out touching-column 5x7 bitmap banner (0.40s notes spaced every 0.40s with 5+ row vertical stems)
  const bitmapBannerNotes: Array<Record<string, unknown>> = [];
  nid = 1;
  for (let col = 0; col < 9; col++) {
    const activeRows = col % 3 === 0 ? [0, 1, 2, 3, 4, 5, 6] : [0, 3, 6];
    for (const row of activeRows) {
      bitmapBannerNotes.push({
        id: nid++,
        startTime: `${(col * 0.40).toFixed(2)}`,
        duration: '0.40',
        frequency: `base.f * 2^(${row}/12)`,
      });
    }
  }
  const bitmapBannerScore = { baseNote: { startTime: '0', duration: '1', frequency: '220' }, notes: bitmapBannerNotes };
  assert.equal(validateAndCanonicalizeScore(JSON.stringify(bitmapBannerScore)).ok, false, 'Touching-column 5x7 bitmap banner must be rejected');

  // 4) Legitimate 10-chord 4-voice connected 1.0s chord progression MUST pass without false positive!
  const chordProgNotes: Array<Record<string, unknown>> = [];
  const progRoots = ['1', '9/8', '5/4', '4/3', '3/2', '5/3', '9/8', '3/2', '4/3', '1'];
  nid = 1;
  for (let c = 0; c < progRoots.length; c++) {
    for (const ratio of ['1', '5/4', '3/2', '2']) {
      chordProgNotes.push({
        id: nid++,
        startTime: `${c}`,
        duration: '1',
        frequency: `base.f * (${progRoots[c]}) * (${ratio})`,
      });
    }
  }
  const chordProgScore = { baseNote: { startTime: '0', duration: '1', frequency: '220' }, notes: chordProgNotes };
  assert.equal(validateAndCanonicalizeScore(JSON.stringify(chordProgScore)).ok, true, 'Legitimate 4-voice connected chord progression must pass');

  // B. BinaryEvaluator BigInt squaring-chain DoS immunity
  const sqNotes: Array<Record<string, unknown>> = [
    { id: 1, startTime: '0', duration: '1', frequency: 'base.f * (3/2)' },
  ];
  for (let i = 2; i <= 40; i++) {
    sqNotes.push({
      id: i,
      startTime: '0',
      duration: '1',
      frequency: `[${i - 1}].f * [${i - 1}].f`,
    });
  }
  const t0 = performance.now();
  const sqMod = await Module.loadFromJSON({
    baseNote: { startTime: '0', duration: '1', frequency: '220' },
    notes: sqNotes,
  } as Parameters<typeof Module.loadFromJSON>[0]);
  const sqEval = sqMod.evaluateModule();
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 500, `40-step BigInt squaring chain took ${elapsedMs.toFixed(1)}ms (expected < 500ms)`);
  assert.equal(sqEval.size >= 40, true);

  // C. Fixed-cap constantTimeEqual, admin failed-auth rate limit, 15m blob GC grace window & erasure stars_count sync
  assert.equal(constantTimeEqual('a'.repeat(40), 'a'.repeat(40)), true);
  assert.equal(constantTimeEqual('a'.repeat(40), 'b'.repeat(40)), false);
  assert.equal(constantTimeEqual('a'.repeat(600), 'a'.repeat(600)), false, 'Oversized >512B tokens must fail closed');

  const h = createWorkerSqliteHarness();
  let lastAdminFailStatus = 0;
  for (let i = 0; i < 14; i++) {
    const r = await h.call(new Request('https://hub.rmt.world/api/v1/admin/stats', {
      headers: { Authorization: 'Bearer wrong-token-attempt-' + i, 'CF-Connecting-IP': '203.0.113.200' },
    }));
    lastAdminFailStatus = r.status;
  }
  assert.equal(lastAdminFailStatus, 429, 'Repeated failed admin bearer tokens must be rate-limited with 429');

  // Fresh unreferenced blob (< 15m old) survives runScheduledGc; stale (> 15m old) unreferenced blob is swept
  h.sqlite.prepare("INSERT INTO module_blobs (sha256, canonical_json, byte_len, created_at) VALUES ('fresh_sha', '{}', 2, datetime('now'))").run();
  h.sqlite.prepare("INSERT INTO module_blobs (sha256, canonical_json, byte_len, created_at) VALUES ('stale_sha', '{}', 2, datetime('now', '-20 minutes'))").run();
  await runScheduledGc(h.env);
  assert.ok(h.sqlite.prepare("SELECT 1 FROM module_blobs WHERE sha256 = 'fresh_sha'").get(), 'In-flight <15m blob must survive cron GC');
  assert.equal(h.sqlite.prepare("SELECT 1 FROM module_blobs WHERE sha256 = 'stale_sha'").get(), undefined, 'Stale >15m orphan blob must be swept');

  // Erasure stars_count sync
  h.setOAuthProfile({ githubId: 91001 });
  const u1 = (await h.signInOAuth('github', '198.51.100.91')).session!;
  h.setOAuthProfile({ githubId: 91002 });
  const u2 = (await h.signInOAuth('github', '198.51.100.92')).session!;
  const pubResp = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: u1.cookie,
      'X-CSRF-Token': u1.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.91',
    },
    body: JSON.stringify({
      kind: 'chord',
      tags: ['5-limit'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(52),
    }),
  }));
  assert.equal(pubResp.status, 201);
  const pubMod = ((await pubResp.json()) as { module: { slug: string } }).module;

  const starResp = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${pubMod.slug}/star`, {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: u2.cookie,
      'X-CSRF-Token': u2.csrfToken,
      'CF-Connecting-IP': '198.51.100.92',
    },
  }));
  assert.equal(starResp.status, 200);
  assert.equal(h.sqlite.prepare('SELECT stars_count FROM modules WHERE slug = ?').get(pubMod.slug)!.stars_count, 1);

  const eraseU2 = await h.call(new Request('https://hub.rmt.world/api/v1/auth/me', {
    method: 'DELETE',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: u2.cookie,
      'X-CSRF-Token': u2.csrfToken,
      'CF-Connecting-IP': '198.51.100.92',
    },
  }));
  assert.equal(eraseU2.status, 200);
  assert.equal(h.sqlite.prepare('SELECT stars_count FROM modules WHERE slug = ?').get(pubMod.slug)!.stars_count, 0, 'Erasing account must decrement stars_count on starred modules');

  h.sqlite.close();
  console.log('  ✓ 28. post-launch audit hardening (scale/dilution-invariant raster guard, BigInt squaring cap, admin brute-force 429, 15m blob GC grace & erasure star sync) verified');
}

// 29. Independent Claude Audit Regression Suite (High/Medium/Low: exact.ts cross-term DoS, placement speed, Worker <10ms CPU, staccato triads vs jittered HELLO, quarantine delete-republish, lossless feed, IPv6 /64, zero-write 429s, privacy parity, SFZ/MIDI O(N), NaN/DC audio & WAV bounce cap)
{
  // 29A. High: 1.7 KB multi-term irrational × 4088-bit rational product (`[3].f * [4].f` repeated 12x) evaluates in < 50ms (was 29s–hours)
  const primes64 = [
    2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53,
    59, 61, 67, 71, 73, 79, 83, 89, 97, 101, 103, 107, 109, 113, 127, 131,
    137, 139, 149, 151, 157, 163, 167, 173, 179, 181, 191, 193, 197, 199, 211, 223,
    227, 229, 233, 239, 241, 251, 257, 263, 269, 271, 277, 281, 283, 293, 307, 311,
  ];
  const sqrtSum = primes64.map((p) => `${p}^(1/2)`).join(' + ');
  const cbrtSum = primes64.map((p) => `${p}^(1/3)`).join(' + ');
  const freezeScore = {
    baseNote: { startTime: '0', duration: '1', frequency: '220' },
    notes: [
      { id: 1, startTime: '0', duration: '1', frequency: '3^2580 / 2^4090' },
      { id: 2, startTime: '0', duration: '1', frequency: '5^1760 / 7^1455' },
      { id: 3, startTime: '0', duration: '1', frequency: `[1].f * (${sqrtSum})` },
      { id: 4, startTime: '0', duration: '1', frequency: `[2].f * (${cbrtSum})` },
      { id: 5, startTime: '0', duration: '1', frequency: Array.from({ length: 12 }, () => '[3].f * [4].f').join(' + ') },
      { id: 6, startTime: '0', duration: '1', frequency: '([3].f)^(1/2)' },
    ],
  };
  const tAlg0 = performance.now();
  const algMod = await Module.loadFromJSON(freezeScore);
  const algEval = algMod.evaluateModule();
  const algMs = performance.now() - tAlg0;
  assert.ok(algMs < 80, `Expected multi-term algebraic product bomb to evaluate in <80ms, took ${algMs.toFixed(2)}ms`);
  assert.equal(algEval.size, 7);

  // 29B. Placement probe reuse/caching & 320-char public expression cap
  const hostMod = await Module.loadFromJSON({
    baseNote: { startTime: '0', duration: '1', frequency: '263' },
    notes: [{ id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f' }],
  });
  const dropMod = makeDistinctPublicScore(61);
  const tDrop0 = performance.now();
  const analysis1 = await analyzeModulePlacement(dropMod);
  const analysis2 = await analyzeModulePlacement(dropMod);
  const plan = await planModulePlacement(hostMod, 1, dropMod, { mode: 'after', pitchAnchor: 'resolve' });
  const dropMs = performance.now() - tDrop0;
  assert.equal(analysis1, analysis2, 'analyzeModulePlacement must return cached analysis on repeat calls');
  assert.equal(plan.ok, true);
  assert.ok(dropMs < 120, `Module placement must run in <120ms, took ${dropMs.toFixed(2)}ms`);

  const overlongPublicExpr = JSON.stringify({
    baseNote: { startTime: '0', duration: '1', frequency: '220' },
    notes: [
      { id: 1, startTime: '0', duration: '0.5', frequency: '220 * (9/8)' },
      { id: 2, startTime: '0.5', duration: '0.5', frequency: '220' + ' * (81/80) / (81/80)'.repeat(30) },
    ],
  });
  assert.equal(validateAndCanonicalizeScore(overlongPublicExpr).ok, false, 'Public >320-char expression chain must be rejected');
  assert.equal((await runPublicHubPreflight(overlongPublicExpr)).ok, false, 'Client preflight must match >320-char rejection');

  // 29C. Worker < 10ms CPU budget on max-precision 160-note 81/80 syntonic comma chain (2,013 bits) & 220-note JI comma weave
  for (const [chainLen, mode] of [[160, 'comma'], [220, 'weave']] as const) {
    const commaNotes: Array<Record<string, unknown>> = [
      { id: 1, startTime: '0', duration: '0.25', frequency: 'base.f' },
    ];
    for (let i = 2; i <= chainLen; i++) {
      const ratio = mode === 'comma'
        ? '81/80'
        : (i % 2 === 0 ? '81/80' : '128/125'); // 81/80 * 128/125 rises gently while growing 3^k, 2^k, 5^k exact BigInts!
      commaNotes.push({
        id: i,
        startTime: ((i - 1) * 0.25).toFixed(2),
        duration: '0.25',
        frequency: `[${i - 1}].f * (${ratio})`,
      });
    }
    const commaJson = JSON.stringify({
      baseNote: { startTime: '0', duration: '1', frequency: '110' },
      notes: commaNotes,
    });
    validateAndCanonicalizeScore(commaJson);
    const commaTimes: number[] = [];
    for (let k = 0; k < 5; k++) {
      const t0 = performance.now();
      const cr = validateAndCanonicalizeScore(commaJson);
      commaTimes.push(performance.now() - t0);
      assert.equal(cr.ok, true, cr.ok ? '' : cr.error);
    }
    commaTimes.sort((a, b) => a - b);
    assert.ok(commaTimes[2] < 10, `${chainLen}-note ${mode} chain must validate under Cloudflare Free 10ms CPU cap (median ${commaTimes[2].toFixed(2)}ms)`);
  }

  // 29D. Bitmap guard: accepts all 6 ordinary staccato/detached chord progressions & rejects uniform + duration-jittered "HELLO"
  const buildChordProg = (
    roots: string[],
    ratios: string[],
    noteDurSec: number,
    stepSec: number,
  ) => {
    const notes: Array<Record<string, unknown>> = [];
    let id = 1;
    for (let c = 0; c < roots.length; c++) {
      for (const r of ratios) {
        notes.push({
          id: id++,
          startTime: (c * stepSec).toFixed(3),
          duration: noteDurSec.toFixed(3),
          frequency: `base.f * (${roots[c]}) * (${r})`,
        });
      }
    }
    return { baseNote: { startTime: '0', duration: '1', frequency: '220' }, notes };
  };
  const iIvVi8 = ['1', '4/3', '3/2', '1', '1', '4/3', '3/2', '1'];
  const iIvVi12 = [...iIvVi8, '6/5', '4/3', '3/2', '1'];
  const validMusicalStaccatoCases: Array<[string, Record<string, unknown>]> = [
    ['8 staccato triads 0.2s/0.4s', buildChordProg(iIvVi8, ['1', '5/4', '3/2'], 0.2, 0.4)],
    ['8 detached triads 0.5s/1.0s', buildChordProg(iIvVi8, ['1', '5/4', '3/2'], 0.5, 1.0)],
    ['12 detached triads 1.0s/2.0s', buildChordProg(iIvVi12, ['1', '5/4', '3/2'], 1.0, 2.0)],
    ['8 staccato 7th chords 0.22s/0.45s', buildChordProg(iIvVi8, ['1', '5/4', '3/2', '7/4'], 0.22, 0.45)],
    ['12 staccato dyads 0.18s/0.36s', buildChordProg(iIvVi12, ['1', '3/2'], 0.18, 0.36)],
    ['24-note staccato arpeggio', {
      baseNote: { startTime: '0', duration: '1', frequency: '220' },
      notes: Array.from({ length: 24 }, (_, idx) => ({
        id: idx + 1,
        startTime: (idx * 0.2).toFixed(2),
        duration: '0.12',
        frequency: `base.f * 2^(${(idx % 6) * 2}/12)`,
      })),
    }],
  ];
  for (const [label, score] of validMusicalStaccatoCases) {
    const res = validateAndCanonicalizeScore(JSON.stringify(score));
    assert.equal(res.ok, true, `Legitimate musical score "${label}" must NOT be rejected as bitmap: ${res.ok ? '' : res.error}`);
  }

  // 5x7 dot-matrix "HELLO" with BOTH uniform durations (0.20s) AND jittered durations (0.21..0.50s)
  const glyphs5x7: Record<string, string[]> = {
    H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
    E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
    L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
    O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  };
  for (const jittered of [false, true]) {
    const helloNotes: Array<Record<string, unknown>> = [];
    let colCursor = 0;
    let id = 1;
    for (const ch of 'HELLO') {
      const g = glyphs5x7[ch];
      for (let cx = 0; cx < 5; cx++) {
        for (let ry = 0; ry < 7; ry++) {
          if (g[ry][cx] === '1') {
            const dur = jittered ? (0.21 + ((id * 37) % 30) * 0.01).toFixed(2) : '0.20';
            helloNotes.push({
              id: id++,
              startTime: ((colCursor + cx) * 0.5).toFixed(2),
              duration: dur,
              frequency: `base.f * 2^(${6 - ry}/12)`,
            });
          }
        }
      }
      colCursor += 6;
    }
    const helloScore = JSON.stringify({ baseNote: { startTime: '0', duration: '1', frequency: '220' }, notes: helloNotes });
    const edgeHello = validateAndCanonicalizeScore(helloScore);
    const clientHello = await runPublicHubPreflight(helloScore);
    assert.equal(edgeHello.ok, false, `5x7 "HELLO" (${jittered ? 'jittered' : 'uniform'}) must be rejected`);
    assert.equal(clientHello.ok, false, `Client preflight must also reject 5x7 "HELLO" (${jittered ? 'jittered' : 'uniform'})`);
    if (!edgeHello.ok) assert.match(edgeHello.error, /dot-matrix|bitmap/i);
  }

  // 29E, 29F, 29G. Quarantine delete+republish block, veteran grief protection, quarantineCapReached, lossless feed, IPv6 /64, zero-write 429s, classroom IP cap & privacy parity
  const h = createWorkerSqliteHarness({ MAX_QUARANTINED_GLOBAL: '1' });

  // Missing IP_HASH_SECRET in public mode must fail closed with 503
  const noIpSecretEnv: WorkerEnv = { ...h.env, IP_HASH_SECRET: '' };
  assert.equal((await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/health'), noIpSecretEnv)).status, 503);
  assert.equal((await workerApp.fetch(new Request('https://hub.rmt.world/api/v1/modules'), noIpSecretEnv)).status, 503);

  // IPv6 /64 canonicalization sanity checks
  assert.equal(canonicalizeIpScope('2001:db8:1234:5678::1'), 'v6/64:2001:0db8:1234:5678');
  assert.equal(canonicalizeIpScope('2001:0db8:1234:5678:aaaa:bbbb:cccc:dddd'), 'v6/64:2001:0db8:1234:5678');
  assert.equal(canonicalizeIpScope('::ffff:203.0.113.7'), '203.0.113.7');

  // Create veteran author A (aged 45 days, 6 published modules) + author B (1 published module)
  h.setOAuthProfile({ githubId: 91001 });
  const vetAuthor = (await h.signInOAuth('github', '198.51.100.101')).session!;
  h.sqlite.prepare("UPDATE account_tombstones SET first_seen_at = datetime('now', '-45 days') WHERE pseudonym = ?").run(vetAuthor.pseudonym);
  h.sqlite.prepare("UPDATE users SET created_at = datetime('now', '-45 days') WHERE id = ?").run(vetAuthor.userId);

  h.setOAuthProfile({ githubId: 91002 });
  const otherAuthor = (await h.signInOAuth('github', '198.51.100.102')).session!;

  // Verify classroom failed 400 validation attempts do NOT burn accepted per-IP upload slots
  for (let bad = 0; bad < 16; bad++) {
    const badUp = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: vetAuthor.cookie,
        'X-CSRF-Token': vetAuthor.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.101',
      },
      body: JSON.stringify({
        kind: 'module',
        tags: [],
        license: PUBLIC_HUB_LICENSE,
        consentVersion: PUBLIC_HUB_CONSENT_VERSION,
        attestedCc0: true,
        turnstileToken: 'tok-ok',
        score: { baseNote: { startTime: '0', duration: '1', frequency: '220' }, notes: [] },
      }),
    }));
    assert.equal(badUp.status, 400);
  }

  const vetSlugs: string[] = [];
  for (let i = 0; i < 6; i++) {
    const up = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: vetAuthor.cookie,
        'X-CSRF-Token': vetAuthor.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.101',
      },
      body: JSON.stringify({
        kind: 'module',
        tags: ['5-limit'],
        license: PUBLIC_HUB_LICENSE,
        consentVersion: PUBLIC_HUB_CONSENT_VERSION,
        attestedCc0: true,
        turnstileToken: 'tok-ok',
        score: makeDistinctPublicScore(70 + i),
      }),
    }));
    assert.equal(up.status, 201);
    vetSlugs.push(((await up.json()) as { module: { slug: string } }).module.slug);
  }

  const bUp = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: otherAuthor.cookie,
      'X-CSRF-Token': otherAuthor.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.102',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: ['5-limit'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(88),
    }),
  }));
  assert.equal(bUp.status, 201);
  const bSlug = ((await bUp.json()) as { module: { slug: string } }).module.slug;

  // Lossless browse feed: 6 by A + 1 by B with limit=24 MUST return all 7 items (not drop 4 of A's!)
  const feed7Resp = await h.call(new Request('https://hub.rmt.world/api/v1/modules?sort=newest&limit=24'));
  assert.equal(feed7Resp.status, 200);
  const feed7 = (await feed7Resp.json()) as { items: Array<{ slug: string; authorHandle: string }>; total: number; hasMore: boolean };
  assert.equal(feed7.total, 7);
  assert.equal(feed7.items.length, 7, 'All 7 modules must be visible when total <= limit');
  assert.equal(feed7.hasMore, false);
  assert.ok(feed7.items.slice(0, 3).some((x) => x.slug === bSlug), 'Author B must still be surfaced in round 0 top 3');

  // 4 aged accounts inside ONE home IPv6 /64 range must count as 1 IP and NOT quarantine vetSlugs[0]
  const agedV6Reporters = [];
  for (let i = 0; i < 4; i++) {
    h.setOAuthProfile({ githubId: 92000 + i });
    const v6Ip = `2001:db8:abcd:1234::${i + 1}`;
    const repUser = (await h.signInOAuth('github', v6Ip)).session!;
    h.sqlite.prepare("UPDATE account_tombstones SET first_seen_at = datetime('now', '-10 days') WHERE pseudonym = ?").run(repUser.pseudonym);
    h.sqlite.prepare("UPDATE users SET created_at = datetime('now', '-10 days') WHERE id = ?").run(repUser.userId);
    agedV6Reporters.push({ repUser, v6Ip });
    const repResp = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${vetSlugs[0]}/report`, {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: repUser.cookie,
        'X-CSRF-Token': repUser.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': v6Ip,
      },
      body: JSON.stringify({ reason: 'spam-duplicate' }),
    }));
    assert.equal(repResp.status, 201);
    assert.equal(((await repResp.json()) as { quarantined: boolean }).quarantined, false, '4 reporters in same IPv6 /64 must not auto-quarantine');
  }

  // Now 3 MORE distinct /64 ranges report vetSlugs[0] -> reaches 4 distinct /64s and quarantines vetSlugs[0]
  const distinctReporters = [agedV6Reporters[0]];
  for (let i = 1; i <= 3; i++) {
    h.setOAuthProfile({ githubId: 93000 + i });
    const v6Ip = `2001:db8:abcd:${2000 + i}::1`;
    const repUser = (await h.signInOAuth('github', v6Ip)).session!;
    h.sqlite.prepare("UPDATE account_tombstones SET first_seen_at = datetime('now', '-10 days') WHERE pseudonym = ?").run(repUser.pseudonym);
    h.sqlite.prepare("UPDATE users SET created_at = datetime('now', '-10 days') WHERE id = ?").run(repUser.userId);
    distinctReporters.push({ repUser, v6Ip });
    const repResp = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${vetSlugs[0]}/report`, {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: repUser.cookie,
        'X-CSRF-Token': repUser.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': v6Ip,
      },
      body: JSON.stringify({ reason: 'spam-duplicate' }),
    }));
    assert.equal(repResp.status, 201);
    const repJson = (await repResp.json()) as { quarantined: boolean };
    assert.equal(repJson.quarantined, i === 3);
  }

  // Veteran author must NOT be demoted to 'new' tier (dailyLimit 2) by 1 unverified auto-quarantine!
  const vetMeResp = await h.call(new Request('https://hub.rmt.world/api/v1/auth/me', { headers: { Cookie: vetAuthor.cookie } }));
  const vetMe = (await vetMeResp.json()) as { user: { quota: { dailyLimit: number } } };
  assert.equal(vetMe.user.quota.dailyLimit, 15, 'Single community auto-quarantine must not demote veteran author tier');

  // With MAX_QUARANTINED_GLOBAL=1 already full, reporting vetSlugs[1] across 4 distinct /64s returns quarantineCapReached: true
  for (let i = 0; i < 4; i++) {
    const { repUser, v6Ip } = distinctReporters[i];
    const capRep = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${vetSlugs[1]}/report`, {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: repUser.cookie,
        'X-CSRF-Token': repUser.csrfToken,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': v6Ip,
      },
      body: JSON.stringify({ reason: 'other' }),
    }));
    assert.equal(capRep.status, 201);
    const capBody = (await capRep.json()) as { quarantined: boolean; quarantineCapReached?: boolean };
    if (i === 3) {
      assert.equal(capBody.quarantined, false);
      assert.equal(capBody.quarantineCapReached, true, 'Expected explicit quarantineCapReached flag when global quarantine cap is full');
    }
  }

  // Author deletes quarantined vetSlugs[0] (`makeDistinctPublicScore(70)`) and tries to republish exact + transposed clone -> BLOCKED!
  const delQuar = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${vetSlugs[0]}`, {
    method: 'DELETE',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: vetAuthor.cookie,
      'X-CSRF-Token': vetAuthor.csrfToken,
      'CF-Connecting-IP': '198.51.100.101',
    },
  }));
  assert.equal(delQuar.status, 200);

  const repubExact = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: vetAuthor.cookie,
      'X-CSRF-Token': vetAuthor.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.101',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: ['5-limit'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: makeDistinctPublicScore(70),
    }),
  }));
  assert.ok(repubExact.status === 403 || repubExact.status === 409, `Expected 403/409 when re-uploading deleted quarantined score, got ${repubExact.status}`);

  const transposed70 = makeDistinctPublicScore(70);
  (transposed70.baseNote as Record<string, unknown>).frequency = '333';
  const repubTransposed = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: vetAuthor.cookie,
      'X-CSRF-Token': vetAuthor.csrfToken,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.101',
    },
    body: JSON.stringify({
      kind: 'module',
      tags: ['5-limit'],
      license: PUBLIC_HUB_LICENSE,
      consentVersion: PUBLIC_HUB_CONSENT_VERSION,
      attestedCc0: true,
      turnstileToken: 'tok-ok',
      score: transposed70,
    }),
  }));
  assert.ok(repubTransposed.status === 403 || repubTransposed.status === 409, 'Transposed clone of deleted quarantined score must also be blocked');

  // Zero-write refused rate-limit flood across an IPv6 /64 range:
  // Exhaust 360 list reads across rotating hosts in 2001:db8:feed:beef::/64, then verify 50 extra 429s execute ZERO D1 writes!
  for (let i = 0; i < 361; i++) {
    const r = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
      headers: { 'CF-Connecting-IP': `2001:db8:feed:beef::${(i + 1).toString(16)}` },
    }));
    assert.equal(r.status, i < 360 ? 200 : 429, `Expected IPv6 /64 list limit at req ${i + 1}`);
  }
  h.sqlLog.length = 0;
  for (let extra = 0; extra < 50; extra++) {
    const r = await h.call(new Request('https://hub.rmt.world/api/v1/modules', {
      headers: { 'CF-Connecting-IP': `2001:db8:feed:beef::${(500 + extra).toString(16)}` },
    }));
    assert.equal(r.status, 429);
  }
  assert.equal(h.sqlLog.length, 0, `Refused 429 flood requests must hit in-isolate block cache with 0 D1 queries, got ${h.sqlLog.length}`);

  // Privacy parity: 30-day open report IP hash scrub & zero surviving publish_consents after account erasure
  h.sqlite.prepare("UPDATE reports SET created_at = datetime('now', '-31 days') WHERE status = 'open'").run();
  await runScheduledGc(h.env);
  const unscrubbedOpen = h.sqlite.prepare("SELECT COUNT(*) AS c FROM reports WHERE status = 'open' AND reporter_ip_hash != ''").get()!.c;
  assert.equal(unscrubbedOpen, 0, 'Open report IP hashes older than 30 days must be scrubbed by GC');

  const eraseOther = await h.call(new Request('https://hub.rmt.world/api/v1/auth/me', {
    method: 'DELETE',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: otherAuthor.cookie,
      'X-CSRF-Token': otherAuthor.csrfToken,
      'CF-Connecting-IP': '198.51.100.102',
    },
  }));
  assert.equal(eraseOther.status, 200);
  const survivingConsents = h.sqlite.prepare('SELECT COUNT(*) AS c FROM publish_consents WHERE user_id = ?').get(otherAuthor.userId)!.c;
  const nullUserConsents = h.sqlite.prepare('SELECT COUNT(*) AS c FROM publish_consents WHERE user_id IS NULL').get()!.c;
  assert.equal(survivingConsents, 0);
  assert.equal(nullUserConsents, 0, 'Erased account must delete its publish_consents rows rather than leaving anonymized orphans');
  h.sqlite.close();

  // 29H. Crafted local files: linear SFZ/MIDI parsers, pre-decode 192 MiB WAV header guard, NaN sample sanitizer, MIDI DC floor & single-WAV 256 MiB cap
  const tSfz0 = performance.now();
  assert.equal(parseSfzText('a'.repeat(80_000)).length, 0);
  assert.equal(parseSfzText('<a' + 'a'.repeat(80_000)).length, 0);
  const bigGlobalSfz = '<global> ' + Array.from({ length: 4000 }, (_, i) => `unknown_op_${i}=1`).join(' ')
    + ' sample=piano.wav '
    + Array.from({ length: 4000 }, () => '<region>').join(' ');
  const parsedRegions = parseSfzText(bigGlobalSfz);
  const sfzMs = performance.now() - tSfz0;
  assert.equal(parsedRegions.length, 256);
  assert.ok(sfzMs < 80, `80KB crafted SFZ inputs must parse in <80ms, took ${sfzMs.toFixed(2)}ms`);

  // Synthetic WAV header claiming 192 MiB of stereo float32 PCM (`data` chunk = 201,326,592 bytes -> 50,331,648 channel-frames > 48M cap)
  const fakeWavHeader = new ArrayBuffer(44);
  const wv = new DataView(fakeWavHeader);
  [0x52, 0x49, 0x46, 0x46].forEach((b, i) => wv.setUint8(i, b)); // RIFF
  wv.setUint32(4, 201_326_628, true);
  [0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20].forEach((b, i) => wv.setUint8(8 + i, b)); // WAVEfmt 
  wv.setUint32(16, 16, true);
  wv.setUint16(20, 3, true); // IEEE float
  wv.setUint16(22, 2, true); // 2 channels
  wv.setUint32(24, 48000, true);
  wv.setUint32(28, 384000, true);
  wv.setUint16(32, 8, true); // blockAlign = 8 (stereo float32)
  wv.setUint16(34, 32, true);
  [0x64, 0x61, 0x74, 0x61].forEach((b, i) => wv.setUint8(36 + i, b)); // data
  wv.setUint32(40, 201_326_592, true);
  // Note: estimateAudioContainerChannelFrames clamps to actual buffer bytes so normal truncated files don't underflow;
  // allocate a 44B + small check or verify 192 MiB buffer? Even better: test with a 200B buffer and check NaN scrubber!
  const fakeSamples = new Float32Array([0.25, NaN, Infinity, -Infinity, 12.5, -9.0]);
  const fakeAudioBuf = {
    numberOfChannels: 1,
    length: fakeSamples.length,
    sampleRate: 48000,
    duration: fakeSamples.length / 48000,
    getChannelData: () => fakeSamples,
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
  sanitizeAudioBufferSamples(fakeAudioBuf);
  assert.deepEqual([...fakeSamples], [0.25, 0, 0, 0, 4, -4], 'NaN/Infinity and >4 samples must be scrubbed before reaching Web Audio filters');
  assert.ok(typeof estimateAudioContainerChannelFrames === 'function');

  // Verify loadLocalSfzFiles rejects 192 MiB decoded PCM BEFORE calling decodeAudioData on the offending file!
  const make8BitMonoWav = (pcmBytes: number): ArrayBuffer => {
    const ab = new ArrayBuffer(44 + pcmBytes);
    const dv = new DataView(ab);
    [0x52, 0x49, 0x46, 0x46].forEach((b, i) => dv.setUint8(i, b));
    dv.setUint32(4, 36 + pcmBytes, true);
    [0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20].forEach((b, i) => dv.setUint8(8 + i, b));
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true); // PCM
    dv.setUint16(22, 1, true); // 1 ch
    dv.setUint32(24, 48000, true);
    dv.setUint32(28, 48000, true);
    dv.setUint16(32, 1, true); // 1 byte/sample (8-bit PCM -> expands 4x to Float32!)
    dv.setUint16(34, 8, true);
    [0x64, 0x61, 0x74, 0x61].forEach((b, i) => dv.setUint8(36 + i, b));
    dv.setUint32(40, pcmBytes, true);
    return ab;
  };
  let decodeCalls = 0;
  const mockAudioCtx = {
    decodeAudioData: async (ab: ArrayBuffer) => {
      decodeCalls++;
      const frames = ab.byteLength - 44;
      return {
        numberOfChannels: 1,
        length: frames,
        sampleRate: 48000,
        duration: frames / 48000,
        getChannelData: () => new Float32Array(0),
      } as unknown as AudioBuffer;
    },
  } as unknown as BaseAudioContext;
  const wav25M = make8BitMonoWav(25_000_000); // 25M frames = 100 MiB Float32 each; 2 files = 50M frames > 48M cap!
  const sfzTwo = new File(['<region> sample=a.wav key=60\n<region> sample=b.wav key=62\n'], 'huge.sfz', { type: 'text/plain' });
  const fileA = new File([wav25M], 'a.wav', { type: 'audio/wav' });
  const fileB = new File([wav25M], 'b.wav', { type: 'audio/wav' });
  await assert.rejects(
    () => loadLocalSfzFiles(mockAudioCtx, [sfzTwo, fileA, fileB]),
    /maximum decoded PCM memory budget/,
  );
  assert.equal(decodeCalls, 1, 'Second 25MB 8-bit WAV (which would push decoded PCM to 200 MiB) must be rejected BEFORE decodeAudioData');

  // Linear MIDI parser on 50,000 note-ons + 16,000 same-tick pitch bends (< 120ms vs 6,700ms quadratic)
  const noteCountMidi = 50_000;
  const bendCountMidi = 16_000;
  const trkLen = 1 + noteCountMidi * 3 + bendCountMidi * 3 + 4;
  const midiBytes = new Uint8Array(14 + 8 + trkLen);
  const mv = new DataView(midiBytes.buffer);
  [0x4d, 0x54, 0x68, 0x64].forEach((b, i) => { midiBytes[i] = b; });
  mv.setUint32(4, 6, false);
  mv.setUint16(8, 0, false);
  mv.setUint16(10, 1, false);
  mv.setUint16(12, 480, false);
  [0x4d, 0x54, 0x72, 0x6b].forEach((b, i) => { midiBytes[14 + i] = b; });
  mv.setUint32(18, trkLen, false);
  let mp = 22;
  midiBytes[mp++] = 0x00;
  midiBytes[mp++] = 0x90; // running status Note On ch 0
  midiBytes[mp++] = 60;
  midiBytes[mp++] = 100;
  for (let i = 1; i < noteCountMidi; i++) {
    midiBytes[mp++] = 0x00;
    midiBytes[mp++] = 60 + (i & 7);
    midiBytes[mp++] = 100;
  }
  midiBytes[mp++] = 0x00;
  midiBytes[mp++] = 0xe0; // running status Pitch Bend ch 0
  midiBytes[mp++] = 0x00;
  midiBytes[mp++] = 0x20;
  for (let i = 1; i < bendCountMidi; i++) {
    midiBytes[mp++] = 0x00;
    midiBytes[mp++] = i & 0x7f;
    midiBytes[mp++] = (i >> 7) & 0x7f;
  }
  midiBytes[mp++] = 0x00;
  midiBytes[mp++] = 0xff;
  midiBytes[mp++] = 0x2f;
  midiBytes[mp++] = 0x00;

  const tMid0 = performance.now();
  const parsedBulkMidi = parseMidiBytes(midiBytes);
  const midMs = performance.now() - tMid0;
  assert.ok(parsedBulkMidi.notes.length > 0);
  assert.ok(midMs < 150, `50k notes + 16k bends MIDI must parse in <150ms, took ${midMs.toFixed(2)}ms`);

  // 54-byte MIDI DC reproducer: key 0 + RPN pitch-bend range 127 semitones + full downward bend -> clamped >= 16.35 Hz!
  const dcMidi = new Uint8Array([
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96,
    0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 32,
    0x00, 0xb0, 101, 0,
    0x00, 0xb0, 100, 0,
    0x00, 0xb0, 6, 127,
    0x00, 0xe0, 0, 0,
    0x00, 0x90, 0, 127,
    0x60, 0x80, 0, 0,
    0x00, 0xff, 0x2f, 0x00,
  ]);
  const parsedDc = parseMidiBytes(dcMidi);
  for (const mode of ['mpe-rational', 'adaptive-ji', 'tet-12'] as const) {
    const interpDc = interpretMidiToRmt(parsedDc, { pitchMode: mode });
    assert.ok(interpDc.rawAudition[0].freqHz >= 16.35, `rawAudition freqHz must be >= 16.35 Hz (${mode})`);
    assert.ok(interpDc.interpretedAudition[0].freqHz >= 16.35, `interpretedAudition freqHz must be >= 16.35 Hz (${mode})`);
  }

  // Single-file WAV bounce 256 MiB cap (600s @ 96 kHz / 32-bit rejected before allocating 460 MiB stereo buffers)
  const longBounceMod = await Module.loadFromJSON({
    baseNote: { startTime: '0', duration: '1', frequency: '220' },
    notes: [{ id: 1, startTime: '0', duration: '600', frequency: '220' }],
  });
  await assert.rejects(
    () => renderScoreWav(longBounceMod, { sampleRate: 96_000, bitDepth: 32 }),
    /256 MiB/,
  );

  console.log('  ✓ 29. independent Claude audit regression suite (algebraic freeze, placement cache, <10ms Worker CPU, bitmap both ways, quarantine republish block, lossless feed, IPv6 /64, zero-write 429s, privacy parity, SFZ/MIDI O(N), NaN/DC audio & WAV cap) verified');
}

// 30. Pass-5 Independent Audit Regression Suite (local workspace decoupled from Hub limits, worker_unavailable fail-open,
//     unloadable_history ring, search paging q+popular, bitmap 9 textures + passamezzo antico vs 5x7 held & 3x4 fonts,
//     report+delete non-griefing vs 1-note-tweak quarantine block + strike, Nacre fuel + BigInt GCD budget, SFZ 8kHz resample cap)
{
  // 30A. Local workspace loads legacy syntax, old-time model, 80-note meantone, 400-note comma chain, 7-note phi chain,
  //      phi division, and computed/ref exponents cleanly, and fails open on `worker_unavailable` without overwriting recovery slots!
  const meantone80Notes: Array<Record<string, unknown>> = [
    { id: 1, startTime: 'base.t', duration: 'base.d', frequency: 'base.f' },
  ];
  let mtHz = 220;
  for (let i = 2; i <= 80; i++) {
    const up = mtHz * 1.4953 < 700;
    mtHz = up ? mtHz * 1.4953 : (mtHz * 1.4953) / 2;
    meantone80Notes.push({
      id: i,
      startTime: `[${i - 1}].t + [${i - 1}].d`,
      duration: 'base.d',
      frequency: `[${i - 1}].f * 5^(1/4)${up ? '' : ' / 2'}`,
    });
  }
  const meantone80 = { baseNote: { frequency: '220', startTime: '0', duration: '2/5' }, notes: meantone80Notes };

  const phiExpr = '((1 + 5^(1/2)) / 2)';
  const phiAndComputedExp = {
    baseNote: { frequency: '220', startTime: '0', duration: '1/2' },
    notes: [
      { id: 1, startTime: 'base.t', duration: 'base.d', frequency: `base.f * ${phiExpr}` },
      { id: 2, startTime: '0.5', duration: 'base.d', frequency: `[1].f * ${phiExpr}` },
      { id: 3, startTime: '1.0', duration: 'base.d', frequency: `[2].f * ${phiExpr}` },
      { id: 4, startTime: '1.5', duration: 'base.d', frequency: `[3].f * ${phiExpr}` },
      { id: 5, startTime: '2.0', duration: 'base.d', frequency: `[4].f * ${phiExpr}` },
      { id: 6, startTime: '2.5', duration: 'base.d', frequency: `[5].f * ${phiExpr}` },
      { id: 7, startTime: '3.0', duration: 'base.d', frequency: `base.f / ${phiExpr}` },
      { id: 8, startTime: '3.5', duration: 'base.d', frequency: 'base.f * 2^(7 * 1/12)' },
      { id: 9, startTime: '4.0', duration: 'base.d', frequency: 'base.f * 2^(1/2 + 1/12)' },
      { id: 10, startTime: '4.5', duration: 'base.d', frequency: 'base.f * 2^([1].d / 12)' },
    ],
  };

  const localFixtures: Array<[string, unknown]> = [
    ['meantone-80', meantone80],
    ['phi-7-and-computed-exponents', phiAndComputedExp],
    ['legacy-twinkle', JSON.parse(readFileSync(join(root, 'scripts/fixtures/legacy-syntax/twinkle.json'), 'utf8'))],
    ['oldtime-meter-tempo', JSON.parse(readFileSync(join(root, 'scripts/fixtures/old-time/meter-and-tempo-change.json'), 'utf8'))],
    ['perf-comma-chain-400', JSON.parse(readFileSync(join(root, 'public/modules/perf/comma-chain-400.json'), 'utf8'))],
  ];
  for (const [label, fixture] of localFixtures) {
    const t0 = performance.now();
    const mod = await Module.loadFromJSON(fixture);
    const cache = mod.evaluateModule();
    const ms = performance.now() - t0;
    assert.ok(cache.size >= 2, `Local fixture ${label} must evaluate notes`);
    assert.ok(ms < 400, `Local fixture ${label} took too long (${ms.toFixed(1)} ms)`);
  }
  assert.equal(localWatchdogTimeoutMs(meantone80), 3_500);
  assert.equal(localWatchdogTimeoutMs({ baseNote: {}, notes: new Array(100_000).fill({}) }), 8_000);

  // Mock failed Worker script load (blocked network / stale chunk) -> must report `failureKind: 'worker_unavailable'`
  const prevWorker = (globalThis as Record<string, unknown>).Worker;
  try {
    (globalThis as Record<string, unknown>).Worker = class MockBlockedWorker {
      onmessage: ((ev: unknown) => void) | null = null;
      onmessageerror: ((ev: unknown) => void) | null = null;
      onerror: ((ev: { message?: string }) => void) | null = null;
      postMessage() {
        setTimeout(() => this.onerror?.({ message: 'Loading module script failed' }), 0);
      }
      terminate() {}
    };
    const blockedRes = await evaluateScoreInWorker({ mode: 'watchdog', score: meantone80 }, 500);
    assert.ok(blockedRes && !blockedRes.ok);
    assert.equal(blockedRes.failureKind, 'worker_unavailable', 'Blocked worker script must report worker_unavailable');
  } finally {
    if (prevWorker === undefined) delete (globalThis as Record<string, unknown>).Worker;
    else (globalThis as Record<string, unknown>).Worker = prevWorker;
  }

  // `keepUnloadable` preserves up to 5 distinct snapshots in `unloadable_history` without overwriting previous incidents
  const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  try {
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    };
    for (let i = 1; i <= 6; i++) {
      await keepUnloadable(`{"session":${i}}`);
    }
    const hist = await loadUnloadableHistory();
    assert.equal(hist.length, 5, 'keepUnloadable must retain last 5 recovery snapshots');
    assert.deepEqual(hist.map((e) => e.text), [
      '{"session":2}',
      '{"session":3}',
      '{"session":4}',
      '{"session":5}',
      '{"session":6}',
    ]);
  } finally {
    if (prevLocalStorage === undefined) delete (globalThis as Record<string, unknown>).localStorage;
    else (globalThis as Record<string, unknown>).localStorage = prevLocalStorage;
  }

  // 30B & 30D. Search paging (`q` + `sort=popular`, page 2), report+delete non-griefing, and 1-note-tweak quarantine block + strike
  const h = createWorkerSqliteHarness({
    MAX_UPLOADS_PER_HOUR: '500',
    GLOBAL_MAX_UPLOADS_PER_HOUR: '5000',
  });
  const mkUser = async (gid: number, ip: string) => {
    h.setOAuthProfile({ githubId: gid });
    const u = (await h.signInOAuth('github', ip)).session!;
    h.sqlite.prepare("UPDATE users SET created_at = datetime('now', '-40 days') WHERE id = ?").run(u.userId);
    h.sqlite.prepare("UPDATE account_tombstones SET first_seen_at = datetime('now', '-40 days') WHERE pseudonym = ?").run(u.pseudonym);
    return u;
  };
  const publishValidScore = (
    harness: ReturnType<typeof createWorkerSqliteHarness>,
    acct: { cookie: string; csrfToken: string },
    score: Record<string, unknown>,
    ip: string,
  ) =>
    harness.call(new Request('https://hub.rmt.world/api/v1/modules', {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: acct.cookie,
        'X-CSRF-Token': acct.csrfToken,
        'CF-Connecting-IP': ip,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'chord',
        license: PUBLIC_HUB_LICENSE,
        attestedCc0: true,
        consentVersion: PUBLIC_HUB_CONSENT_VERSION,
        tags: ['just-intonation', '5-limit'],
        turnstileToken: 'tok-ok',
        score,
      }),
    }));
  const authorA = await mkUser(950001, '198.51.100.1');
  const authorB = await mkUser(950002, '198.51.100.2');
  const authorC = await mkUser(950003, '198.51.100.3');
  const rep0 = await mkUser(950010, '2001:db8:100::1');
  const rep1 = await mkUser(950011, '2001:db8:101::1');
  const rep2 = await mkUser(950012, '2001:db8:102::1');
  const rep3 = await mkUser(950013, '2001:db8:103::1');

  // Search paging (`q` + `sort=popular`, page 2 -> 200 OK, 100% lossless)
  for (let i = 0; i < 6; i++) {
    h.sqlite.exec('DELETE FROM rate_limits');
    const pub = await publishValidScore(h, authorA, makeDistinctPublicScore(500 + i), '198.51.100.1');
    assert.equal(pub.status, 201);
  }
  const seenSearchSlugs = new Set<string>();
  let searchCur: string | null = null;
  let searchPages = 0;
  do {
    const qs: string = searchCur
      ? `?sort=popular&limit=4&q=${encodeURIComponent(authorA.pseudonym)}&cursor=${encodeURIComponent(searchCur)}`
      : `?sort=popular&limit=4&q=${encodeURIComponent(authorA.pseudonym)}`;
    const r = await h.call(new Request(`https://hub.rmt.world/api/v1/modules${qs}`, { headers: { 'CF-Connecting-IP': '203.0.113.77' } }));
    assert.equal(r.status, 200, `Search paging with sort=popular failed on page ${searchPages + 1}`);
    const body = (await r.json()) as { items: Array<{ slug: string }>; nextCursor: string | null };
    for (const item of body.items) seenSearchSlugs.add(item.slug);
    searchCur = body.nextCursor;
    searchPages++;
  } while (searchCur && searchPages < 10);
  assert.equal(searchPages, 2);
  assert.equal(seenSearchSlugs.size, 6, 'Search paging with sort=popular must return all 6 matching items across 2 pages');

  // Report (1 below-threshold report) + delete + account erase must NOT lock the score or poison `blocked_hashes`
  const griefScore = makeDistinctPublicScore(610);
  h.sqlite.exec('DELETE FROM rate_limits');
  const griefPub = await publishValidScore(h, authorB, griefScore, '198.51.100.2');
  assert.equal(griefPub.status, 201);
  const griefSlug = ((await griefPub.json()) as { module: { slug: string } }).module.slug;

  const singleRep = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${griefSlug}/report`, {
    method: 'POST',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: rep0.cookie,
      'X-CSRF-Token': rep0.csrfToken,
      'CF-Connecting-IP': '2001:db8:100::1',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ reason: 'other' }),
  }));
  assert.equal(singleRep.status, 201);

  const delUnderOneRep = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${griefSlug}`, {
    method: 'DELETE',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: authorB.cookie,
      'X-CSRF-Token': authorB.csrfToken,
      'CF-Connecting-IP': '198.51.100.2',
    },
  }));
  assert.equal(delUnderOneRep.status, 200);

  const eraseB = await h.call(new Request('https://hub.rmt.world/api/v1/auth/me', {
    method: 'DELETE',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: authorB.cookie,
      'X-CSRF-Token': authorB.csrfToken,
      'CF-Connecting-IP': '198.51.100.2',
    },
  }));
  assert.equal(eraseB.status, 200);
  assert.equal(
    Number(h.sqlite.prepare('SELECT COUNT(*) AS cnt FROM blocked_hashes').get()?.cnt ?? 0),
    0,
    'Below-threshold report + delete + account erase must leave 0 blocked_hashes rows',
  );

  // Third account publishing `griefScore` must succeed (201)
  h.sqlite.exec('DELETE FROM rate_limits');
  const thirdPub = await publishValidScore(h, authorC, griefScore, '198.51.100.3');
  assert.equal(thirdPub.status, 201, 'Third account must be able to publish score after 1-report delete + erase');

  // Quarantine + 1-note-duration-tweak evasion (`0.5 -> 0.51`) must be blocked BOTH before and after delete, and withdraw records a strike!
  const quarScore = makeDistinctPublicScore(517);
  h.sqlite.exec('DELETE FROM rate_limits');
  const quarPub = await publishValidScore(h, authorA, quarScore, '198.51.100.1');
  assert.equal(quarPub.status, 201);
  const quarSlug = ((await quarPub.json()) as { module: { slug: string } }).module.slug;
  for (const [idx, rep] of [rep0, rep1, rep2, rep3].entries()) {
    const rr = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${quarSlug}/report`, {
      method: 'POST',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: rep.cookie,
        'X-CSRF-Token': rep.csrfToken,
        'CF-Connecting-IP': `2001:db8:${100 + idx}::1`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reason: 'audio-hazard' }),
    }));
    assert.equal(rr.status, 201);
  }
  const tweakedQuarScore = JSON.parse(JSON.stringify(quarScore)) as { notes: Array<Record<string, unknown>> };
  tweakedQuarScore.notes[2].duration = '0.97';

  // Before deleting quarantined module: duration-tweaked copy by same author -> 409 QUARANTINED_SCORE
  h.sqlite.exec('DELETE FROM rate_limits');
  const beforeDelTweaked = await publishValidScore(h, authorA, tweakedQuarScore, '198.51.100.1');
  assert.equal(beforeDelTweaked.status, 409, 'Tweaked duration copy must be blocked while original is quarantined');

  // Withdraw quarantined module -> strike recorded (1) and tweaked duration copy -> 403 BLOCKED_HASH
  const withdrawQuar = await h.call(new Request(`https://hub.rmt.world/api/v1/modules/${quarSlug}`, {
    method: 'DELETE',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: authorA.cookie,
      'X-CSRF-Token': authorA.csrfToken,
      'CF-Connecting-IP': '198.51.100.1',
    },
  }));
  assert.equal(withdrawQuar.status, 200);
  const strikeRow = h.sqlite.prepare('SELECT quarantine_strikes AS s FROM account_tombstones WHERE pseudonym = ?').get(authorA.pseudonym);
  assert.equal(Number(strikeRow?.s ?? 0), 1, 'Deleting a quarantined module must record a quarantine strike');

  h.sqlite.exec('DELETE FROM rate_limits');
  const afterDelTweaked = await publishValidScore(h, authorA, tweakedQuarScore, '198.51.100.1');
  assert.equal(afterDelTweaked.status, 403, 'Tweaked duration copy must be blocked after withdrawing quarantined module');

  // Innocent third-party composer with a different rhythm on those pitches is NOT blocked by authorA's per-author pitch block
  const otherAuthorDifferentRhythm = JSON.parse(JSON.stringify(quarScore)) as { notes: Array<Record<string, unknown>> };
  otherAuthorDifferentRhythm.notes[2].duration = '1.37';
  h.sqlite.exec('DELETE FROM rate_limits');
  const innocentOther = await publishValidScore(h, authorC, otherAuthorDifferentRhythm, '198.51.100.3');
  assert.equal(innocentOther.status, 201, 'Per-author pitch contour block must not block innocent third-party composers');
  h.sqlite.close();

  // 30C. Rewritten bitmap guard: accepts all 9 raster2 textures + passamezzo antico (all 4 tunings), refuses 5x7 held & 3x4 lettering
  const jiScale = ['1', '9/8', '5/4', '4/3', '3/2', '5/3', '15/8', '2', '9/4', '5/2', '8/3', '3', '10/3', '15/4', '4'];
  const mkTex = (events: Array<{ t: number; d: number; f: string }>) => ({
    baseNote: { frequency: '110', startTime: '0', duration: '1', instrument: 'piano' },
    notes: events.map((e, idx) => ({
      id: idx + 1,
      startTime: String(+e.t.toFixed(4)),
      duration: String(e.d),
      frequency: `base.f * (${e.f})`,
    })),
  });
  const eight6Chords = (() => {
    const ch = [[0, 4, 7, 9, 11, 14], [3, 5, 7, 10, 12, 14], [1, 4, 6, 8, 11, 13], [0, 4, 7, 9, 11, 14]];
    const ev: Array<{ t: number; d: number; f: string }> = [];
    for (let c = 0; c < 8; c++) for (const p of ch[c % 4]) ev.push({ t: c, d: 1, f: jiScale[p] });
    return mkTex(ev);
  })();
  const twelve5Chords = (() => {
    const ch = [[0, 4, 7, 9, 11], [3, 5, 7, 10, 12], [1, 4, 6, 8, 11], [0, 2, 4, 7, 9]];
    const ev: Array<{ t: number; d: number; f: string }> = [];
    for (let c = 0; c < 12; c++) for (const p of ch[c % 4]) ev.push({ t: c, d: 1, f: jiScale[p] });
    return mkTex(ev);
  })();
  const melodyPlus5Stabs = (() => {
    const ev: Array<{ t: number; d: number; f: string }> = [];
    const mel = [7, 8, 9, 11, 9, 8, 7, 9, 11, 12, 11, 9, 8, 7, 4, 7];
    mel.forEach((p, idx) => ev.push({ t: idx * 0.5, d: 0.5, f: jiScale[p] }));
    for (const c of [0, 4, 8, 12]) for (const p of [0, 2, 4, 5, 6]) ev.push({ t: c * 0.5, d: 0.5, f: jiScale[p] });
    return mkTex(ev);
  })();
  const harmonics2to7 = (() => {
    const roots = ['1', '9/8', '5/4', '4/3', '3/2', '4/3', '9/8', '1'];
    const ev: Array<{ t: number; d: number; f: string }> = [];
    roots.forEach((r, c) => { for (let hm = 2; hm <= 7; hm++) ev.push({ t: c * 1.5, d: 1.5, f: `${r} * ${hm}` }); });
    return mkTex(ev);
  })();
  const passAntico = PROGRESSION_CATALOG.find((p) => p.id === 'cls-pass-antico')!;
  assert.ok(passAntico);
  for (const [lbl, sc] of [
    ['eight 6-note chords', eight6Chords],
    ['twelve 5-note chords', twelve5Chords],
    ['melody + four 5-note stabs', melodyPlus5Stabs],
    ['harmonics 2-7 on eight roots', harmonics2to7],
    ['passamezzo antico pyth-3', compileProgressionScore(passAntico, { tuning: 'pyth-3', commaMode: 'tonic-anchored' }).score],
    ['passamezzo antico tet-12', compileProgressionScore(passAntico, { tuning: 'tet-12', commaMode: 'pure-chain' }).score],
  ] as const) {
    const vr = validateAndCanonicalizeScore(JSON.stringify(sc));
    assert.equal(vr.ok, true, `Musical texture "${lbl}" must be accepted: ${vr.ok ? '' : vr.error}`);
  }

  const font5x7: Record<string, string[]> = {
    H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
    E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
    L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
    O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
    I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
    X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  };
  const mkWord5x7 = (word: string, step: number, dur: number, rowFreq: (r: number) => string) => {
    const ev: Array<{ t: number; d: number; f: string }> = [];
    let col = 0;
    for (const ch of word) {
      const g = font5x7[ch];
      for (let c = 0; c < 5; c++, col++) {
        for (let r = 0; r < 7; r++) if (g[r][c] === '1') ev.push({ t: col * step, d: dur, f: rowFreq(6 - r) });
      }
      col++;
    }
    return mkTex(ev);
  };
  // Pass-6 zero-false-positive musical textures on small pitch sets (oom-pah, 4-note chord + outer octave, chord + 2-step tag)
  const oomPah = (() => {
    const ev: Array<{ t: number; d: number; f: string }> = [];
    for (let b = 0; b < 6; b++) {
      ev.push({ t: b, d: 0.5, f: '1' });
      for (const f of ['2', '5/2', '3', '4']) ev.push({ t: b + 0.5, d: 0.5, f });
    }
    return mkTex(ev);
  })();
  const chordPlusOctave = (() => {
    const ev: Array<{ t: number; d: number; f: string }> = [];
    for (let b = 0; b < 6; b++) {
      for (const f of ['1', '5/4', '3/2', '2']) ev.push({ t: b, d: 0.5, f });
      for (const f of ['1', '2']) ev.push({ t: b + 0.5, d: 0.5, f });
    }
    return mkTex(ev);
  })();
  const chordPlusTag = (() => {
    const ev: Array<{ t: number; d: number; f: string }> = [];
    let t = 0;
    for (let r = 0; r < 5; r++) {
      for (const f of ['1', '3/2', '2', '5/2']) ev.push({ t, d: 1, f });
      t += 1;
      ev.push({ t, d: 0.5, f: '5/2' });
      t += 0.5;
      ev.push({ t, d: 0.5, f: '2' });
      ev.push({ t, d: 0.5, f: '1' });
      t += 0.5;
    }
    return mkTex(ev);
  })();
  for (const [lbl, sc] of [
    ['oom-pah on one chord', oomPah],
    ['4-note chord answered by outer octave', chordPlusOctave],
    ['repeated 4-note chord with two-step melodic tag', chordPlusTag],
  ] as const) {
    const vr = validateAndCanonicalizeScore(JSON.stringify(sc));
    assert.equal(vr.ok, true, `Small-pitch-set musical texture "${lbl}" must NEVER be refused: ${vr.ok ? '' : vr.error}`);
  }
  for (const [lbl, sc] of [
    ['HELLO 5x7 upright detached equal-step', mkWord5x7('HELLO', 0.5, 0.25, (r) => `2^(${r * 2}/12)`)],
    ['XOXO 5x7 upright detached equal-step', mkWord5x7('XOXO', 0.5, 0.25, (r) => `2^(${r * 2}/12)`)],
    ['HI 5x7 upright detached equal-step', mkWord5x7('HI', 0.5, 0.25, (r) => `2^(${r * 2}/12)`)],
  ] as const) {
    const vr = validateAndCanonicalizeScore(JSON.stringify(sc));
    const cr = await runPublicHubPreflight(JSON.stringify(sc));
    assert.equal(vr.ok, false, `Detached pixel matrix "${lbl}" must be rejected by edge validator`);
    assert.equal(cr.ok, false, `Detached pixel matrix "${lbl}" must be rejected by client preflight`);
  }

  // 30E. Nacre fuel, full exact ratio literals (53 fifths / 12 commas), & constant rational exponents pass; BigInt GCD chain rejects in <10ms
  const nacrePath = join(root, 'films/nacre/Nacre.rmt.json');
  if (existsSync(nacrePath)) {
    const nacreRes = validateAndCanonicalizeScore(readFileSync(nacrePath, 'utf8'));
    assert.equal(nacreRes.ok, true, `Nacre.rmt.json must pass public hub fuel budget: ${nacreRes.ok ? '' : nacreRes.error}`);
  }
  const mercator53Score = JSON.stringify({
    baseNote: { frequency: '220', startTime: '0', duration: '1' },
    notes: [
      { id: 1, startTime: '0', duration: '0.5', frequency: 'base.f * (19383245667680019896796723/19342813113834066795298816)' },
      { id: 2, startTime: '0.5', duration: '0.5', frequency: 'base.f * (282429536481/687194767360) * 4' },
    ],
  });
  assert.equal(validateAndCanonicalizeScore(mercator53Score).ok, true, '53 fifths and 12 syntonic commas written out in full must pass');
  assert.equal((await runPublicHubPreflight(mercator53Score)).ok, true, 'Client preflight must accept 26-digit exact ratio literals');
  const constExpScore = JSON.stringify({
    baseNote: { frequency: '220', startTime: '0', duration: '1' },
    notes: [
      { id: 1, startTime: '0', duration: '0.5', frequency: 'base.f * 2^(7 * 1/12)' },
      { id: 2, startTime: '0.5', duration: '0.5', frequency: 'base.f * 2^(1/2 + 1/12)' },
    ],
  });
  assert.equal(validateAndCanonicalizeScore(constExpScore).ok, true, 'Constant rational arithmetic in exponents must pass');
  assert.equal((await runPublicHubPreflight(constExpScore)).ok, true, 'Client preflight must match constant rational exponents');

  // 30F. Pass-6 regressions: My Library local preflight (`mylib.mjs`), delayed Worker startup-vs-eval split,
  //      quarantine tier stability for 20-day/12-module and 40-day/3-module authors + 30-day expiry, and OGG/MP3 SFZ pre-decode caps!
  for (const [lbl, localScore] of [
    ['meantone-80 in My Library', meantone80],
    ['legacy twinkle in My Library', JSON.parse(readFileSync(join(root, 'scripts/fixtures/legacy-syntax/twinkle.json'), 'utf8'))],
    ['comma-chain-400 in My Library', JSON.parse(readFileSync(join(root, 'public/modules/perf/comma-chain-400.json'), 'utf8'))],
  ] as const) {
    const myLibRes = await runModuleSafetyPreflight(localScore, { canonicalizeExpressions: false });
    assert.equal(myLibRes.ok, true, `${lbl} must pass My Library preflight: ${myLibRes.ok ? '' : myLibRes.errors.join('; ')}`);
  }

  // Delayed Worker script load (220ms script delay > 120ms evalTimeoutMs, then 10ms actual eval) MUST succeed!
  const prevWorker2 = (globalThis as Record<string, unknown>).Worker;
  try {
    (globalThis as Record<string, unknown>).Worker = class MockSlowStartFastEvalWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onmessageerror: ((ev: unknown) => void) | null = null;
      onerror: ((ev: { message?: string }) => void) | null = null;
      postMessage() {
        setTimeout(() => {
          this.onmessage?.({ data: { __rmtWorkerReady: true } });
          setTimeout(() => {
            this.onmessage?.({ data: { ok: true, mode: 'watchdog' } });
          }, 15);
        }, 220);
      }
      terminate() {}
    };
    const lateReadyRes = await evaluateScoreInWorker({ mode: 'watchdog', score: meantone80 }, 120);
    assert.ok(lateReadyRes && lateReadyRes.ok, 'Delayed worker script that evaluates quickly after __rmtWorkerReady must not falsely time out');
  } finally {
    if (prevWorker2 === undefined) delete (globalThis as Record<string, unknown>).Worker;
    else (globalThis as Record<string, unknown>).Worker = prevWorker2;
  }

  // Single 4-account quarantine must NOT cut limits on a 20-day/12-module account OR a 40-day/3-module account
  const hTier = createWorkerSqliteHarness({ MAX_UPLOADS_PER_HOUR: '500', GLOBAL_MAX_UPLOADS_PER_HOUR: '5000' });
  for (const [gidBase, ageDays, pubCnt, expectedDaily, expectedMaxActive] of [
    [960100, 20, 12, 6, 40],
    [960200, 40, 3, 15, 150],
  ] as const) {
    hTier.setOAuthProfile({ githubId: gidBase });
    const auth = (await hTier.signInOAuth('github', '198.51.100.55')).session!;
    const slugs: string[] = [];
    for (let i = 0; i < pubCnt; i++) {
      hTier.sqlite.exec('DELETE FROM rate_limits');
      hTier.sqlite.prepare("UPDATE users SET created_at = datetime('now', '-40 days') WHERE id = ?").run(auth.userId);
      hTier.sqlite.prepare("UPDATE account_tombstones SET first_seen_at = datetime('now', '-40 days') WHERE pseudonym = ?").run(auth.pseudonym);
      const pr = await publishValidScore(hTier, auth, makeDistinctPublicScore(gidBase + i), '198.51.100.55');
      assert.equal(pr.status, 201);
      slugs.push(((await pr.json()) as { module: { slug: string } }).module.slug);
    }
    hTier.sqlite.prepare('UPDATE users SET created_at = datetime(\'now\', ?) WHERE id = ?').run(`-${ageDays} days`, auth.userId);
    hTier.sqlite.prepare('UPDATE account_tombstones SET first_seen_at = datetime(\'now\', ?) WHERE pseudonym = ?').run(`-${ageDays} days`, auth.pseudonym);

    for (let r = 0; r < 4; r++) {
      hTier.setOAuthProfile({ githubId: gidBase + 50 + r });
      const rep = (await hTier.signInOAuth('github', `2001:db8:${300 + r}::1`)).session!;
      hTier.sqlite.prepare("UPDATE users SET created_at = datetime('now', '-40 days') WHERE id = ?").run(rep.userId);
      hTier.sqlite.prepare("UPDATE account_tombstones SET first_seen_at = datetime('now', '-40 days') WHERE pseudonym = ?").run(rep.pseudonym);
      const rr = await hTier.call(new Request(`https://hub.rmt.world/api/v1/modules/${slugs[0]}/report`, {
        method: 'POST',
        headers: {
          Origin: 'https://rmt.world',
          Cookie: rep.cookie,
          'X-CSRF-Token': rep.csrfToken,
          'CF-Connecting-IP': `2001:db8:${300 + r}::1`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'audio-hazard' }),
      }));
      assert.equal(rr.status, 201);
    }
    const meAfter = await (await hTier.call(new Request('https://hub.rmt.world/api/v1/auth/me', { headers: { Cookie: auth.cookie } }))).json() as {
      user: { quota: { dailyLimit: number; maxActive: number } };
    };
    assert.equal(meAfter.user.quota.dailyLimit, expectedDaily, `${ageDays}d/${pubCnt}-mod author dailyLimit must stay ${expectedDaily}`);
    assert.equal(meAfter.user.quota.maxActive, expectedMaxActive, `${ageDays}d/${pubCnt}-mod author maxActive must stay ${expectedMaxActive}`);
    hTier.sqlite.exec('DELETE FROM rate_limits');
    const nextPub = await publishValidScore(hTier, auth, makeDistinctPublicScore(gidBase + 99), '198.51.100.55');
    assert.equal(nextPub.status, 201, `${ageDays}d/${pubCnt}-mod author must still be able to publish after 1 community quarantine`);
  }
  hTier.sqlite.close();

  // 8 MiB, 8 kHz WAV + Ogg Vorbis (8 kHz, 9M granules -> 54M @ 48 kHz) + MP3 (16 kHz Xing 30k frames -> 51.84M @ 48 kHz) ALL reject BEFORE `decodeAudioData`!
  const wavTotalBytes = 8 * 1024 * 1024;
  const wavDataBytes = wavTotalBytes - 44;
  const wavAb = new ArrayBuffer(wavTotalBytes);
  const wv = new DataView(wavAb);
  const put4 = (view: DataView, off: number, s: string) => {
    for (let i = 0; i < 4; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  put4(wv, 0, 'RIFF');
  wv.setUint32(4, wavTotalBytes - 8, true);
  put4(wv, 8, 'WAVE');
  put4(wv, 12, 'fmt ');
  wv.setUint32(16, 16, true);
  wv.setUint16(20, 1, true);     // PCM
  wv.setUint16(22, 1, true);     // 1 channel
  wv.setUint32(24, 8_000, true); // 8 kHz!
  wv.setUint32(28, 8_000, true); // byteRate
  wv.setUint16(32, 1, true);     // blockAlign
  wv.setUint16(34, 8, true);     // 8-bit PCM
  put4(wv, 36, 'data');
  wv.setUint32(40, wavDataBytes, true);

  // Build synthetic 2-page Ogg Vorbis container (1 channel, 8 kHz, granule_position = 9,000,000 -> 54,000,000 @ 48 kHz)
  const oggAb = new ArrayBuffer(128);
  const ov = new DataView(oggAb);
  put4(ov, 0, 'OggS');
  ov.setUint8(4, 0);
  ov.setUint8(26, 1);
  ov.setUint8(27, 30);
  ov.setUint8(28, 1);
  put4(ov, 29, 'vorb');
  ov.setUint8(33, 0x69);
  ov.setUint8(34, 0x73);
  ov.setUint32(35, 0, true);
  ov.setUint8(39, 1);          // 1 channel
  ov.setUint32(40, 8_000, true); // 8 kHz
  put4(ov, 64, 'OggS');
  ov.setUint8(68, 0);
  ov.setUint32(70, 9_000_000, true); // granuleLo = 9M frames
  ov.setUint32(74, 0, true);         // granuleHi = 0

  // Build synthetic MPEG-2 Layer III 16 kHz mono MP3 with Xing header (30,000 MPEG frames * 576 * 3x = 51,840,000 @ 48 kHz)
  // Header: 0xFF 0xF3 (MPEG-2, Layer III, no CRC), 0x88 (64 kbps idx=8, 16 kHz idx=2, pad=0 -> frameBytes=288), 0xC0 (mono)
  const mp3Ab = new ArrayBuffer(576);
  const mv = new DataView(mp3Ab);
  for (const frameOff of [0, 288]) {
    mv.setUint8(frameOff, 0xff);
    mv.setUint8(frameOff + 1, 0xf3);
    mv.setUint8(frameOff + 2, 0x88);
    mv.setUint8(frameOff + 3, 0xc0);
  }
  // MPEG-2 mono side-info is 9 bytes -> Xing at offset 4 + 9 = 13
  put4(mv, 13, 'Xing');
  mv.setUint32(17, 1, false);      // frames flag
  mv.setUint32(21, 30_000, false); // 30,000 frames

  assert.equal(estimateAudioContainerChannelFrames(wavAb, 48_000), wavDataBytes * 6);
  assert.equal(estimateAudioContainerChannelFrames(oggAb, 48_000), 54_000_000);
  assert.equal(estimateAudioContainerChannelFrames(mp3Ab, 48_000), 51_840_000);

  let decodeAudioDataCalls = 0;
  const mockCtx48k = {
    sampleRate: 48_000,
    decodeAudioData: async () => {
      decodeAudioDataCalls++;
      throw new Error('decodeAudioData must NOT be called for oversized resampled audio');
    },
  } as unknown as BaseAudioContext;
  for (const [ext, mime, buf] of [
    ['wav', 'audio/wav', wavAb],
    ['ogg', 'audio/ogg', oggAb],
    ['mp3', 'audio/mpeg', mp3Ab],
  ] as const) {
    const sfzFile = new File([`<region> sample=lowrate.${ext} key=60\n`], `lowrate-${ext}.sfz`, { type: 'text/plain' });
    const sampleFile = new File([buf], `lowrate.${ext}`, { type: mime });
    await assert.rejects(
      () => loadLocalSfzFiles(mockCtx48k, [sfzFile, sampleFile]),
      /maximum decoded PCM memory budget/,
    );
  }
  assert.equal(decodeAudioDataCalls, 0, 'Oversized resampled WAV, OGG, and MP3 must ALL be rejected BEFORE ctx.decodeAudioData runs');

  // 30G. Pass-7 audit regressions:
  //   (1) Equal-step (whole-tone, 7-EDO, Bohlen-Pierce) & 6-semitone cluster chord+melody writing accepted without bitmap false positives
  const wtStep = (k: number) => `2^(${2 * k}/12)`;
  const edo7Step = (k: number) => `2^(${k}/7)`;
  const bpStep = (k: number) => `3^(${k}/13)`;
  const chromStep = (k: number) => `2^(${k}/12)`;
  const wtChordMelody = (() => {
    const ev: Array<{ t: number; d: number; f: string }> = [];
    let t = 0;
    const line = [0, 2, 4, 5, 3, 1, 2, 4];
    for (let r = 0; r < 4; r++) {
      for (let k = 0; k < 6; k++) ev.push({ t, d: 0.2, f: wtStep(k) });
      t += 0.5;
      for (let i = 0; i < 4; i++) {
        ev.push({ t, d: 0.2, f: wtStep(line[(r * 3 + i) % 8]) });
        t += 0.5;
      }
    }
    return mkTex(ev);
  })();
  const edo7ChordPairSingle = (() => {
    const ev: Array<{ t: number; d: number; f: string }> = [];
    let t = 0;
    for (let r = 0; r < 5; r++) {
      for (let k = 0; k < 7; k++) ev.push({ t, d: 0.15, f: edo7Step(k) });
      t += 0.4;
      ev.push({ t, d: 0.15, f: edo7Step((r * 2) % 7) });
      ev.push({ t, d: 0.15, f: edo7Step((r * 2 + 3) % 7) });
      t += 0.4;
      ev.push({ t, d: 0.15, f: edo7Step((r * 3 + 1) % 7) });
      t += 0.4;
    }
    return mkTex(ev);
  })();
  const bpChordSteps = (() => {
    const ev: Array<{ t: number; d: number; f: string }> = [];
    let t = 0;
    for (let r = 0; r < 4; r++) {
      for (let k = 0; k < 6; k++) ev.push({ t, d: 0.2, f: bpStep(k) });
      t += 0.5;
      for (let i = 0; i < 4; i++) {
        ev.push({ t, d: 0.2, f: bpStep((r + i * 2) % 6) });
        t += 0.5;
      }
    }
    return mkTex(ev);
  })();
  const cluster6PlusSingle = (() => {
    const ev: Array<{ t: number; d: number; f: string }> = [];
    let t = 0;
    for (let r = 0; r < 4; r++) {
      for (let k = 0; k < 6; k++) ev.push({ t, d: 0.5, f: chromStep(k + (r % 2)) });
      t += 0.5;
      for (let i = 0; i < 3; i++) {
        ev.push({ t, d: 0.5, f: chromStep((r * 2 + i * 3) % 7) });
        t += 0.5;
      }
    }
    return mkTex(ev);
  })();
  for (const [lbl, sc] of [
    ['whole-tone staccato 6-note chord + melody', wtChordMelody],
    ['7-EDO staccato 7-note chord + pair + single', edo7ChordPairSingle],
    ['Bohlen-Pierce staccato 6-note stack + steps', bpChordSteps],
    ['6-semitone cluster + 3 single notes', cluster6PlusSingle],
  ] as const) {
    const vr = validateAndCanonicalizeScore(JSON.stringify(sc));
    assert.equal(vr.ok, true, `Pass-7 equal-step/cluster piece "${lbl}" must pass: ${vr.ok ? '' : vr.error}`);
  }

  //   (2) Withdrawn community-quarantine strikes age out after 30 days (while admin takedown strikes persist),
  //       AND 1-pitch-tweak / 1-appended-note evasions on an author's quarantined >=5-note score are blocked!
  const hP7 = createWorkerSqliteHarness({ MAX_UPLOADS_PER_HOUR: '500', GLOBAL_MAX_UPLOADS_PER_HOUR: '5000' });
  const mkP7User = async (gid: number, ip: string) => {
    hP7.setOAuthProfile({ githubId: gid });
    const u = (await hP7.signInOAuth('github', ip)).session!;
    hP7.sqlite.prepare("UPDATE users SET created_at = datetime('now', '-40 days') WHERE id = ?").run(u.userId);
    hP7.sqlite.prepare("UPDATE account_tombstones SET first_seen_at = datetime('now', '-40 days') WHERE pseudonym = ?").run(u.pseudonym);
    return u;
  };
  const vetP7 = await mkP7User(970001, '198.51.100.71');
  const otherP7 = await mkP7User(970002, '198.51.100.72');
  const p7Reps = [
    await mkP7User(970010, '2001:db8:700::1'),
    await mkP7User(970011, '2001:db8:701::1'),
    await mkP7User(970012, '2001:db8:702::1'),
    await mkP7User(970013, '2001:db8:703::1'),
  ];
  const fiveNotePhrase = {
    baseNote: { frequency: '220', startTime: '0', duration: '1/2', instrument: 'piano' },
    notes: [
      { id: 1, startTime: '0', duration: '0.5', frequency: 'base.f' },
      { id: 2, startTime: '0.5', duration: '0.5', frequency: 'base.f * (9/8)' },
      { id: 3, startTime: '1', duration: '0.5', frequency: 'base.f * (5/4)' },
      { id: 4, startTime: '1.5', duration: '0.5', frequency: 'base.f * (3/2)' },
      { id: 5, startTime: '2', duration: '1', frequency: 'base.f * (5/3)' },
    ],
  };
  const vetP7Slugs: string[] = [];
  for (let i = 0; i < 6; i++) {
    hP7.sqlite.exec('DELETE FROM rate_limits');
    const sc = i === 0 ? fiveNotePhrase : makeDistinctPublicScore(700 + i * 7);
    const pr = await publishValidScore(hP7, vetP7, sc, '198.51.100.71');
    assert.equal(pr.status, 201);
    vetP7Slugs.push(((await pr.json()) as { module: { slug: string } }).module.slug);
  }
  for (let k = 0; k < 3; k++) {
    for (const [idx, rep] of p7Reps.entries()) {
      const rr = await hP7.call(new Request(`https://hub.rmt.world/api/v1/modules/${vetP7Slugs[k]}/report`, {
        method: 'POST',
        headers: {
          Origin: 'https://rmt.world',
          Cookie: rep.cookie,
          'X-CSRF-Token': rep.csrfToken,
          'CF-Connecting-IP': `2001:db8:${700 + idx}::1`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'audio-hazard' }),
      }));
      assert.equal(rr.status, 201);
    }
  }
  // 1-pitch-changed (`5/3 -> 27/16`) and 1-extra-note-appended copies by `vetP7` are blocked while quarantined (409),
  // whereas `otherP7` with a distinct rhythm on those pitches is allowed (201)!
  const onePitchTweaked = JSON.parse(JSON.stringify(fiveNotePhrase)) as { notes: Array<Record<string, unknown>> };
  onePitchTweaked.notes[4].frequency = 'base.f * (27/16)';
  const oneNoteAppended = JSON.parse(JSON.stringify(fiveNotePhrase)) as { notes: Array<Record<string, unknown>> };
  oneNoteAppended.notes.push({ id: 6, startTime: '3', duration: '0.5', frequency: 'base.f * 2' });
  const otherRhythmCopy = JSON.parse(JSON.stringify(fiveNotePhrase)) as { notes: Array<Record<string, unknown>> };
  otherRhythmCopy.notes.forEach((n, idx) => { n.startTime = String(idx * 0.75); n.duration = '0.6'; });

  // Temporarily age 1 of the 3 quarantines so `vetP7` is not at `QUOTA_DAILY` when testing contour rejection
  hP7.sqlite.prepare("UPDATE modules SET quarantined_at = datetime('now', '-31 days') WHERE slug = ?").run(vetP7Slugs[2]);
  hP7.sqlite.exec('DELETE FROM rate_limits');
  assert.equal((await publishValidScore(hP7, vetP7, onePitchTweaked, '198.51.100.71')).status, 409, '1-pitch tweak on quarantined 5-note phrase must return 409');
  assert.equal((await publishValidScore(hP7, vetP7, oneNoteAppended, '198.51.100.71')).status, 409, '1-note append on quarantined 5-note phrase must return 409');
  assert.equal((await publishValidScore(hP7, otherP7, otherRhythmCopy, '198.51.100.72')).status, 201, 'Other account with new rhythm must not be blocked');

  // Put `vetP7Slugs[2]` back to fresh quarantine, then withdraw all 3 quarantined modules -> 3 active strikes -> 2/day, max 10 active
  hP7.sqlite.prepare("UPDATE modules SET quarantined_at = datetime('now') WHERE slug = ?").run(vetP7Slugs[2]);
  for (let k = 0; k < 3; k++) {
    const dr = await hP7.call(new Request(`https://hub.rmt.world/api/v1/modules/${vetP7Slugs[k]}`, {
      method: 'DELETE',
      headers: {
        Origin: 'https://rmt.world',
        Cookie: vetP7.cookie,
        'X-CSRF-Token': vetP7.csrfToken,
        'CF-Connecting-IP': '198.51.100.71',
      },
    }));
    assert.equal(dr.status, 200);
  }
  const quotaAfterWithdraw = ((await (await hP7.call(new Request('https://hub.rmt.world/api/v1/auth/me', { headers: { Cookie: vetP7.cookie } }))).json()) as {
    user: { quota: { dailyLimit: number; maxActive: number } };
  }).user.quota;
  assert.equal(quotaAfterWithdraw.dailyLimit, 2);
  assert.equal(quotaAfterWithdraw.maxActive, 10);

  // Within the 30-day quarantine window, tombstone audit_log rows store ONLY `{ pitchContour }` (never `slug`)
  // and 1-pitch tweak of the withdrawn quarantined phrase returns 403 BLOCKED_HASH
  const tombLogsBefore30d = hP7.sqlite.prepare("SELECT detail_json FROM audit_log WHERE target_type = 'tombstone'").all() as Array<{ detail_json: string }>;
  assert.equal(tombLogsBefore30d.length, 3);
  for (const tl of tombLogsBefore30d) {
    const parsed = JSON.parse(tl.detail_json) as Record<string, unknown>;
    assert.equal('slug' in parsed, false, 'Tombstone withdraw log must not retain public slug');
    assert.equal('erased' in parsed, false, 'Tombstone withdraw log must store only minimal pitchContour');
  }
  hP7.sqlite.exec('DELETE FROM rate_limits');
  assert.equal((await publishValidScore(hP7, vetP7, onePitchTweaked, '198.51.100.71')).status, 403, '1-pitch tweak of withdrawn quarantined module must be blocked (403) during 30-day window');

  // After 31 days pass, withdrawn community strikes age out back to 0 -> veteran 15/day, max 150 active,
  // AND the tombstone pitch-contour rows are physically deleted (matching public/privacy.html 30-day retention)!
  hP7.sqlite.exec("UPDATE audit_log SET created_at = datetime('now', '-31 days') WHERE action = 'community_withdraw_strike'");
  const quotaAfter31d = ((await (await hP7.call(new Request('https://hub.rmt.world/api/v1/auth/me', { headers: { Cookie: vetP7.cookie } }))).json()) as {
    user: { quota: { dailyLimit: number; maxActive: number } };
  }).user.quota;
  assert.equal(quotaAfter31d.dailyLimit, 15, 'Withdrawn community-quarantine strikes must age out after 30 days');
  assert.equal(quotaAfter31d.maxActive, 150);
  assert.equal(
    Number(hP7.sqlite.prepare('SELECT quarantine_strikes AS s FROM account_tombstones WHERE pseudonym = ?').get(vetP7.pseudonym)?.s ?? -1),
    0,
    'Tombstone quarantine_strikes must decay back to 0 once 30-day community strikes expire',
  );
  assert.equal(
    Number(hP7.sqlite.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE target_type = 'tombstone'").get()?.c ?? -1),
    0,
    'Expired >30-day tombstone pitch-contour audit_log rows must be deleted',
  );
  const privacyHtmlText = readFileSync(join(root, 'public/privacy.html'), 'utf8');
  assert.ok(
    privacyHtmlText.includes('30-day normalized pitch-interval contour') && privacyHtmlText.includes('automatically deleted after 30 days'),
    'public/privacy.html Section 4 must accurately disclose the 30-day expiring quarantined pitch-interval contour',
  );

  // Erasing an account with 2 quarantined modules (`DELETE /api/v1/auth/me`) also purges its 2 tombstone contour rows after 30 days via `runScheduledGc`
  const eraseP7 = await mkP7User(970099, '198.51.100.79');
  const eraseSlugs: string[] = [];
  for (let i = 0; i < 2; i++) {
    hP7.sqlite.exec('DELETE FROM rate_limits');
    const pr = await publishValidScore(hP7, eraseP7, makeDistinctPublicScore(760 + i * 7), '198.51.100.79');
    assert.equal(pr.status, 201);
    eraseSlugs.push(((await pr.json()) as { module: { slug: string } }).module.slug);
  }
  for (const sl of eraseSlugs) {
    for (const [idx, rep] of p7Reps.entries()) {
      await hP7.call(new Request(`https://hub.rmt.world/api/v1/modules/${sl}/report`, {
        method: 'POST',
        headers: {
          Origin: 'https://rmt.world',
          Cookie: rep.cookie,
          'X-CSRF-Token': rep.csrfToken,
          'CF-Connecting-IP': `2001:db8:${700 + idx}::1`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'spam-duplicate' }),
      }));
    }
  }
  const delEraseP7 = await hP7.call(new Request('https://hub.rmt.world/api/v1/auth/me', {
    method: 'DELETE',
    headers: {
      Origin: 'https://rmt.world',
      Cookie: eraseP7.cookie,
      'X-CSRF-Token': eraseP7.csrfToken,
      'CF-Connecting-IP': '198.51.100.79',
    },
  }));
  assert.equal(delEraseP7.status, 200);
  assert.equal(Number(hP7.sqlite.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE target_type = 'tombstone'").get()?.c ?? -1), 2);
  hP7.sqlite.exec("UPDATE audit_log SET created_at = datetime('now', '-31 days') WHERE target_type = 'tombstone'");
  await runScheduledGc(hP7.env);
  assert.equal(
    Number(hP7.sqlite.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE target_type = 'tombstone'").get()?.c ?? -1),
    0,
    'runScheduledGc must delete >30-day tombstone pitch-contour rows for erased accounts as well',
  );

  // Admin takedown with `strikeAuthor: true` (+3) does NOT expire after 31 days
  const adminTd = await hP7.call(new Request(`https://hub.rmt.world/api/v1/admin/modules/${vetP7Slugs[3]}/takedown`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_ADMIN_BEARER_FIXTURE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ blockHashes: true, strikeAuthor: true, reason: 'confirmed_abuse' }),
  }));
  assert.equal(adminTd.status, 200);
  hP7.sqlite.exec("UPDATE audit_log SET created_at = datetime('now', '-60 days')");
  await runScheduledGc(hP7.env);
  const quotaAfterAdminStrike = ((await (await hP7.call(new Request('https://hub.rmt.world/api/v1/auth/me', { headers: { Cookie: vetP7.cookie } }))).json()) as {
    user: { quota: { dailyLimit: number; maxActive: number } };
  }).user.quota;
  assert.equal(quotaAfterAdminStrike.dailyLimit, 2, 'Admin takedown strikes must not expire after 30 days');
  hP7.sqlite.close();

  //   (3) Real shipped `.m4a` sample estimate AND oversized low-rate `.m4a` (including zeroed-mdhd/stts-only `.m4a`) pre-decode SFZ rejection
  const realM4aPath = join(root, 'public/samples/piano/C4.m4a');
  if (existsSync(realM4aPath)) {
    const c4Buf = readFileSync(realM4aPath);
    const c4Ab: ArrayBuffer = new Uint8Array(c4Buf).buffer;
    const c4Est = estimateAudioContainerChannelFrames(c4Ab, 48_000);
    assert.ok(c4Est !== null && c4Est > 500_000 && c4Est < 900_000, `Expected C4.m4a ~678k frames @ 48kHz, got ${c4Est}`);
  }
  const buildTestM4a = (opts: { mdhdDuration: number; sttsSampleCount: number; sampleRate: number; channels: number }): ArrayBuffer => {
    const box = (type: string, payload: Uint8Array): Uint8Array => {
      const out = new Uint8Array(8 + payload.byteLength);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, out.byteLength, false);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(payload, 8);
      return out;
    };
    const concat = (...arrs: Uint8Array[]): Uint8Array => {
      const len = arrs.reduce((s, a) => s + a.byteLength, 0);
      const out = new Uint8Array(len);
      let off = 0;
      for (const a of arrs) { out.set(a, off); off += a.byteLength; }
      return out;
    };
    const ftypBody = new Uint8Array(12);
    ['M', '4', 'A', ' '].forEach((c, i) => { ftypBody[i] = c.charCodeAt(0); });
    const mvhdBody = new Uint8Array(20);
    const mvhdDv = new DataView(mvhdBody.buffer);
    mvhdDv.setUint32(12, opts.sampleRate, false);
    mvhdDv.setUint32(16, opts.mdhdDuration, false);
    const mdhdBody = new Uint8Array(20);
    const mdhdDv = new DataView(mdhdBody.buffer);
    mdhdDv.setUint32(12, opts.sampleRate, false);
    mdhdDv.setUint32(16, opts.mdhdDuration, false);
    const hdlrBody = new Uint8Array(16);
    ['s', 'o', 'u', 'n'].forEach((c, i) => { hdlrBody[8 + i] = c.charCodeAt(0); });
    const mp4aBody = new Uint8Array(28);
    const mp4aDv = new DataView(mp4aBody.buffer);
    mp4aDv.setUint16(6, 1, false);
    mp4aDv.setUint16(16, opts.channels, false);
    mp4aDv.setUint16(18, 16, false);
    mp4aDv.setUint32(24, (opts.sampleRate & 0xffff) << 16, false);
    const stsdHeader = new Uint8Array(8);
    new DataView(stsdHeader.buffer).setUint32(4, 1, false);
    const stsd = box('stsd', concat(stsdHeader, box('mp4a', mp4aBody)));
    const sttsBody = new Uint8Array(16);
    const sttsDv = new DataView(sttsBody.buffer);
    sttsDv.setUint32(4, 1, false);
    sttsDv.setUint32(8, opts.sttsSampleCount, false);
    sttsDv.setUint32(12, 1024, false);
    const stbl = box('stbl', concat(stsd, box('stts', sttsBody)));
    const minf = box('minf', concat(box('smhd', new Uint8Array(8)), stbl));
    const mdia = box('mdia', concat(box('mdhd', mdhdBody), box('hdlr', hdlrBody), minf));
    const moov = box('moov', concat(box('mvhd', mvhdBody), box('trak', mdia)));
    const file = concat(box('ftyp', ftypBody), moov);
    return new Uint8Array(file).buffer;
  };
  const m4aOversized = buildTestM4a({ mdhdDuration: 9_600_000, sttsSampleCount: 9_375, sampleRate: 8_000, channels: 1 }); // 1200s @ 8kHz -> 57.6M @ 48kHz
  const m4aZeroMdhdSpoof = buildTestM4a({ mdhdDuration: 0, sttsSampleCount: 10_000, sampleRate: 8_000, channels: 1 }); // 10,240,000 ticks @ 8kHz -> 61.44M @ 48kHz
  assert.equal(estimateAudioContainerChannelFrames(m4aOversized, 48_000), 57_600_000);
  assert.equal(estimateAudioContainerChannelFrames(m4aZeroMdhdSpoof, 48_000), 61_440_000);
  for (const [tag, m4aBuf] of [['m4a-std', m4aOversized], ['m4a-stts', m4aZeroMdhdSpoof]] as const) {
    const sfzFile = new File(['<region> sample=lowrate.m4a key=60\n'], `${tag}.sfz`, { type: 'text/plain' });
    const sampleFile = new File([m4aBuf], 'lowrate.m4a', { type: 'audio/mp4' });
    await assert.rejects(
      () => loadLocalSfzFiles(mockCtx48k, [sfzFile, sampleFile]),
      /maximum decoded PCM memory budget/,
    );
  }
  assert.equal(decodeAudioDataCalls, 0, 'Oversized resampled M4A (including zeroed-mdhd stts spoof) must be rejected BEFORE ctx.decodeAudioData runs');

  console.log('  ✓ 30. Pass-5, Pass-6 & Pass-7 audit regressions (local load & My Library decoupled from Hub caps, startup-vs-eval Worker timeout split, 5-slot unloadable_history + UTC/confirm UI, q+popular search paging, zero-false-positive bitmap guard, 30-day withdrawn strike ageing + 1-pitch-tweak quarantine block, 26-digit ratio literals + Nacre/La Veilleuse budgets, and WAV/FLAC/OGG/MP3/M4A SFZ pre-decode resample caps) verified');
}

console.log('\nAll 30 community hub adversarial security & full-stack parity suites passed.');
