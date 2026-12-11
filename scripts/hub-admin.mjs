#!/usr/bin/env node
/**
 * RMT Compose Community Hub — Headless Operator CLI (`scripts/hub-admin.mjs`).
 *
 * Reads configuration exclusively from environment variables (refusing `--token`
 * on argv so secrets are never recorded in shell history or process listings):
 *   - HUB_ADMIN_URL (or HUB_API_URL)   default: https://hub.rmt.world
 *   - HUB_ADMIN_TOKEN (or ADMIN_API_TOKEN) required for all subcommands except `health`
 *
 * Subcommands:
 *   health
 *   stats
 *   quarantine [<slug> [--reason <text>]] [--limit <n>]
 *   restore <slug>
 *   takedown <slug> [--no-block-hashes | --block-hashes] [--strike] [--reason <text>]
 *   suspend <user-id-or-pseudonym> [--block-hashes] [--reason <text>]
 */

import { pathToFileURL } from 'node:url';

const DEFAULT_HUB_ORIGIN = 'https://hub.rmt.world';
const SLUG_RE = /^[a-z0-9-]{2,64}$/;

const USAGE_TEXT = `Usage: node scripts/hub-admin.mjs <command> [options]

Environment variables:
  HUB_ADMIN_URL    Hub Worker base URL (default: https://hub.rmt.world; HUB_API_URL also accepted)
  HUB_ADMIN_TOKEN  Bearer admin token (>= 32 chars; ADMIN_API_TOKEN also accepted; NEVER pass on CLI)

Commands:
  health
      Check /api/v1/health (works without HUB_ADMIN_TOKEN).

  stats
      Inspect module counts, active users/tombstones, open reports, hourly upload rate, and D1 blob bytes.

  quarantine [--limit <n>]
      List quarantined modules and modules with open reports.

  quarantine <slug> [--reason <text>]
      Manually place a module into temporary quarantine.

  restore <slug>
      Restore a quarantined/unlisted module to published (if unblocked) and dismiss open reports.

  takedown <slug> [--no-block-hashes | --block-hashes] [--strike] [--reason <text>]
      Remove a module (blocks both exact sha256 and structure_sha256 by default) and GC orphaned blobs.

  suspend <user-id-or-pseudonym> [--block-hashes] [--reason <text>]
      Permanently suspend a user + keyed-HMAC tombstone, revoke sessions, and remove their modules.
`;

/**
 * @param {string | undefined} rawUrl
 * @returns {string}
 */
function resolveApiBase(rawUrl) {
  const candidate = (rawUrl || DEFAULT_HUB_ORIGIN).trim();
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid HUB_ADMIN_URL: "${candidate}". Expected an https:// URL.`);
  }
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error(
      `Refusing non-HTTPS HUB_ADMIN_URL "${parsed.origin}" (HTTP is allowed only for localhost / 127.0.0.1).`,
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  return `${parsed.origin}${cleanPath}/api/v1`;
}

/**
 * @param {readonly string[]} args
 * @returns {boolean}
 */
function containsCliTokenFlag(args) {
  for (const arg of args) {
    if (
      arg === '--token' ||
      arg === '-t' ||
      arg === '--admin-token' ||
      arg.startsWith('--token=') ||
      arg.startsWith('--admin-token=')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string | undefined} slug
 * @returns {string}
 */
function assertValidSlug(slug) {
  if (!slug || !SLUG_RE.test(slug)) {
    throw new Error(`Invalid module slug "${slug ?? ''}". Expected 2-64 lowercase alphanumeric/hyphen chars.`);
  }
  return slug;
}

export async function runHubAdminCli(
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = globalThis.fetch,
  io = {
    stdout: /** @param {string} msg */ (msg) => console.log(msg),
    stderr: /** @param {string} msg */ (msg) => console.error(msg),
  },
) {
  if (containsCliTokenFlag(argv)) {
    io.stderr(
      'Security error: Do not pass admin tokens via --token command-line arguments (leaks to shell history and process listings).\n' +
        'Set the HUB_ADMIN_TOKEN environment variable instead.',
    );
    return 2;
  }

  const [subcmd, ...rest] = argv;
  if (!subcmd || subcmd === 'help' || subcmd === '--help' || subcmd === '-h') {
    io.stdout(USAGE_TEXT);
    return subcmd ? 0 : 2;
  }

  let apiBase;
  try {
    apiBase = resolveApiBase(env.HUB_ADMIN_URL || env.HUB_API_URL);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }

  const token = (env.HUB_ADMIN_TOKEN || env.ADMIN_API_TOKEN || '').trim();
  const requireToken = () => {
    if (!token) {
      io.stderr(
        'Missing HUB_ADMIN_TOKEN environment variable. Export HUB_ADMIN_TOKEN before running admin commands.',
      );
      return false;
    }
    if (token.length < 32) {
      io.stderr('HUB_ADMIN_TOKEN must be at least 32 characters.');
      return false;
    }
    return true;
  };

  let method = 'GET';
  let endpoint = '';
  let bodyObj = undefined;

  try {
    if (subcmd === 'health') {
      method = 'GET';
      endpoint = '/health';
    } else if (subcmd === 'stats') {
      if (!requireToken()) return 2;
      method = 'GET';
      endpoint = '/admin/stats';
    } else if (subcmd === 'quarantine') {
      if (!requireToken()) return 2;
      let slug = null;
      let reason = '';
      let limit = null;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--reason') {
          if (i + 1 >= rest.length) throw new Error('Missing value after --reason.');
          reason = rest[++i];
        } else if (a === '--limit') {
          if (i + 1 >= rest.length) throw new Error('Missing value after --limit.');
          limit = Number(rest[++i]);
          if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            throw new Error('--limit must be an integer between 1 and 100.');
          }
        } else if (a.startsWith('-')) {
          throw new Error(`Unknown option "${a}" for quarantine.`);
        } else if (slug === null) {
          slug = assertValidSlug(a);
        } else {
          throw new Error(`Unexpected extra argument "${a}".`);
        }
      }
      if (slug !== null) {
        method = 'POST';
        endpoint = `/admin/modules/${encodeURIComponent(slug)}/quarantine`;
        bodyObj = reason ? { reason } : {};
      } else {
        method = 'GET';
        endpoint = limit !== null ? `/admin/quarantine?limit=${limit}` : '/admin/quarantine';
      }
    } else if (subcmd === 'restore') {
      if (!requireToken()) return 2;
      if (rest.length !== 1 || rest[0].startsWith('-')) {
        throw new Error('Usage: node scripts/hub-admin.mjs restore <slug>');
      }
      const slug = assertValidSlug(rest[0]);
      method = 'POST';
      endpoint = `/admin/modules/${encodeURIComponent(slug)}/restore`;
      bodyObj = {};
    } else if (subcmd === 'takedown') {
      if (!requireToken()) return 2;
      let slug = null;
      let blockHashes = true;
      let strikeAuthor = false;
      let reason = '';
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--no-block-hashes') {
          blockHashes = false;
        } else if (a === '--block-hashes') {
          blockHashes = true;
        } else if (a === '--strike') {
          strikeAuthor = true;
        } else if (a === '--reason') {
          if (i + 1 >= rest.length) throw new Error('Missing value after --reason.');
          reason = rest[++i];
        } else if (a.startsWith('-')) {
          throw new Error(`Unknown option "${a}" for takedown.`);
        } else if (slug === null) {
          slug = assertValidSlug(a);
        } else {
          throw new Error(`Unexpected extra argument "${a}".`);
        }
      }
      if (!slug) {
        throw new Error(
          'Usage: node scripts/hub-admin.mjs takedown <slug> [--no-block-hashes | --block-hashes] [--strike] [--reason <text>]',
        );
      }
      method = 'POST';
      endpoint = `/admin/modules/${encodeURIComponent(slug)}/takedown`;
      bodyObj = {
        blockHashes,
        strikeAuthor,
        ...(reason ? { reason } : {}),
      };
    } else if (subcmd === 'suspend') {
      if (!requireToken()) return 2;
      let target = null;
      let blockHashes = false;
      let reason = '';
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--block-hashes') {
          blockHashes = true;
        } else if (a === '--reason') {
          if (i + 1 >= rest.length) throw new Error('Missing value after --reason.');
          reason = rest[++i];
        } else if (a.startsWith('-')) {
          throw new Error(`Unknown option "${a}" for suspend.`);
        } else if (target === null) {
          target = a.trim();
        } else {
          throw new Error(`Unexpected extra argument "${a}".`);
        }
      }
      if (!target || target.length < 2 || target.length > 96) {
        throw new Error(
          'Usage: node scripts/hub-admin.mjs suspend <user-id-or-pseudonym> [--block-hashes] [--reason <text>]',
        );
      }
      method = 'POST';
      endpoint = `/admin/users/${encodeURIComponent(target)}/suspend`;
      bodyObj = {
        blockHashes,
        ...(reason ? { reason } : {}),
      };
    } else {
      io.stderr(`Unknown command "${subcmd}". Run with --help for usage.`);
      return 2;
    }
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }

  /** @type {Record<string, string>} */
  const headers = { Accept: 'application/json' };
  if (subcmd !== 'health' && token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (bodyObj !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let resp;
  try {
    resp = await fetchImpl(`${apiBase}${endpoint}`, {
      method,
      headers,
      body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network request failed';
    io.stderr(`Request failed (${method} ${apiBase}${endpoint}): ${msg}`);
    return 1;
  }

  const rawText = await resp.text();
  let parsed = null;
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  const formatted = parsed !== null ? JSON.stringify(parsed, null, 2) : rawText;
  if (!resp.ok) {
    io.stderr(`HTTP ${resp.status} (${method} ${endpoint}):\n${formatted}`);
    return 1;
  }
  io.stdout(formatted);
  return 0;
}

const isMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const code = await runHubAdminCli();
  process.exit(code);
}
