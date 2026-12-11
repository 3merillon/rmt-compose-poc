#!/usr/bin/env node
/**
 * Build a validated `manifest.json` from a local CC0/CC-BY SFZ sample pack folder
 * and print (or execute with `--upload`) `wrangler r2 object put` commands targeting
 * Cloudflare R2 under `packs/<pack-id>/`.
 *
 * Usage:
 *   node scripts/upload-sample-pack.mjs <pack-id> <local-folder> [--bucket rmt-compose-samples] [--name "Pack Name"] [--license CC0-1.0] [--upload]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, relative, resolve } from 'node:path';

const require = createRequire(import.meta.url);
function resolveWranglerEntry() {
  try {
    return require.resolve('wrangler/bin/wrangler.js');
  } catch {
    throw new Error('Could not resolve local "wrangler/bin/wrangler.js". Install wrangler (`npm i -D wrangler`) before running with --upload.');
  }
}

const AUDIO_EXTS = new Set(['.wav', '.flac', '.ogg', '.opus', '.mp3', '.m4a']);
/** @type {Record<string, string>} */
const MIME_BY_EXT = {
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
};
/** @type {Record<string, number>} */
const NOTE_MAP = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

/** @param {string} raw @param {number} [fallback] */
function parseSfzNote(raw, fallback = 60) {
  const s = String(raw).trim().toLowerCase();
  if (/^-?\d+$/.test(s)) return Math.max(0, Math.min(127, parseInt(s, 10)));
  const m = s.match(/^([a-g])([#b]?)(-?\d)$/);
  if (!m) return fallback;
  const semi = NOTE_MAP[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
  return Math.max(0, Math.min(127, (parseInt(m[3], 10) + 1) * 12 + semi));
}

/**
 * @typedef {{ sample: string; rootMidi: number; tuneCents?: number; loKey: number; hiKey: number; loVel: number; hiVel: number; seqLen?: number; seqPos?: number; volumeDb?: number; loop?: boolean; loopStart?: number; loopEnd?: number; attack: number; release: number }} ManifestZone
 */

/** @param {string} text @returns {ManifestZone[]} */
function parseSfzRegions(text) {
  const stripped = text.replace(/\/\/[^\r\n]*/g, ' ');
  const tokens = stripped.match(/<(?:control|global|master|group|region)>|[a-z0-9_]+=[^\r\n<]+/gi) ?? [];
  let section = '';
  let defaultPath = '';
  /** @type {Record<string, string>} */
  let globalOps = {};
  /** @type {Record<string, string>} */
  let masterOps = {};
  /** @type {Record<string, string>} */
  let groupOps = {};
  /** @type {Record<string, string> | null} */
  let cur = null;
  /** @type {ManifestZone[]} */
  const out = [];

  const flush = () => {
    if (!cur) return;
    const merged = { ...globalOps, ...masterOps, ...groupOps, ...cur };
    cur = null;
    if (!merged.sample || merged.trigger === 'release') return;
    const rel = (defaultPath + merged.sample.trim()).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || rel.startsWith('/') || rel.includes('..') || /[:?#]/.test(rel)) return;
    const key = merged.key != null ? parseSfzNote(merged.key, 60) : null;
    const loopStart = Math.max(0, Number(merged.loop_start) || 0);
    const loopEnd = Math.max(0, Number(merged.loop_end) || 0);
    out.push({
      sample: rel,
      rootMidi: merged.pitch_keycenter != null ? parseSfzNote(merged.pitch_keycenter, key ?? 60) : (key ?? 60),
      ...(Number(merged.tune) ? { tuneCents: Number(merged.tune) } : {}),
      loKey: merged.lokey != null ? parseSfzNote(merged.lokey, key ?? 0) : (key ?? 0),
      hiKey: merged.hikey != null ? parseSfzNote(merged.hikey, key ?? 127) : (key ?? 127),
      loVel: merged.lovel != null ? Number(merged.lovel) : 0,
      hiVel: merged.hivel != null ? Number(merged.hivel) : 127,
      ...(Math.max(1, Number(merged.seq_length) || 1) > 1 ? { seqLen: Number(merged.seq_length), seqPos: Math.max(1, Number(merged.seq_position) || 1) } : {}),
      ...(Number(merged.volume) ? { volumeDb: Number(merged.volume) } : {}),
      ...(merged.loop_mode === 'loop_continuous' && loopEnd > loopStart ? { loop: true, loopStart, loopEnd } : {}),
      attack: Math.max(0.002, Number(merged.ampeg_attack) || 0.004),
      release: Math.max(0.015, Number(merged.ampeg_release) || 0.22),
    });
  };

  for (const tok of tokens) {
    if (tok.startsWith('<')) {
      flush();
      section = tok.toLowerCase();
      if (section === '<global>') { globalOps = {}; masterOps = {}; groupOps = {}; }
      else if (section === '<master>') { masterOps = {}; groupOps = {}; }
      else if (section === '<group>') { groupOps = {}; }
      else if (section === '<region>') { cur = {}; }
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq <= 0) continue;
    const rawKey = tok.slice(0, eq).toLowerCase();
    const rawVal = tok.slice(eq + 1).trim();
    if (rawKey === 'default_path') { defaultPath = rawVal; continue; }
    if (rawKey === 'sample' && section === '<region>' && cur) { cur.sample = rawVal; continue; }
    for (const pair of tok.trim().split(/\s+(?=[a-z0-9_]+=)/i)) {
      const i = pair.indexOf('=');
      if (i <= 0) continue;
      const k = pair.slice(0, i).toLowerCase();
      const v = pair.slice(i + 1).trim();
      if (section === '<global>') globalOps[k] = v;
      else if (section === '<master>') masterOps[k] = v;
      else if (section === '<group>') groupOps[k] = v;
      else if (section === '<region>' && cur) cur[k] = v;
    }
  }
  flush();
  return out;
}

/** @param {string} dir @returns {string[]} */
function walkFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const args = process.argv.slice(2);
const positional = [];
let bucket = 'rmt-compose-samples';
let displayName = '';
let license = 'CC0-1.0';
let doUpload = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--upload') doUpload = true;
  else if (a === '--bucket' && args[i + 1]) bucket = args[++i];
  else if (a === '--name' && args[i + 1]) displayName = args[++i];
  else if (a === '--license' && args[i + 1]) license = args[++i];
  else if (!a.startsWith('-')) positional.push(a);
}

const [packId, folderArg] = positional;
if (!packId || !folderArg || !/^[a-z0-9][a-z0-9-]{1,48}$/.test(packId)) {
  console.error('Usage: node scripts/upload-sample-pack.mjs <pack-id> <local-folder> [--bucket rmt-compose-samples] [--name "Display Name"] [--license CC0-1.0] [--upload]');
  process.exit(1);
}

const folder = resolve(folderArg);
if (!existsSync(folder) || !statSync(folder).isDirectory()) {
  console.error(`Folder not found: ${folder}`);
  process.exit(1);
}

const allFiles = walkFiles(folder);
const sfzFile = allFiles.find((f) => /\.sfz$/i.test(f));
if (!sfzFile) {
  console.error('No .sfz definition file found inside folder.');
  process.exit(1);
}

const byLowerRel = new Map();
for (const abs of allFiles) {
  const rel = relative(folder, abs).replace(/\\/g, '/');
  if (AUDIO_EXTS.has(extname(rel).toLowerCase())) {
    byLowerRel.set(rel.toLowerCase(), { rel, abs });
  }
}

const regions = parseSfzRegions(readFileSync(sfzFile, 'utf8'));
const resolvedZones = [];
const uploadFiles = new Map();

for (const r of regions) {
  const hit = byLowerRel.get(r.sample.toLowerCase())
    ?? [...byLowerRel.entries()].find(([k]) => k.endsWith('/' + r.sample.toLowerCase()))?.[1];
  if (!hit) continue;
  resolvedZones.push({ ...r, sample: hit.rel });
  uploadFiles.set(hit.rel, hit.abs);
}

if (resolvedZones.length === 0) {
  console.error('Parsed SFZ regions but matched zero audio files inside folder.');
  process.exit(1);
}

const manifestPath = join(folder, 'manifest.json');
const manifest = {
  id: packId,
  name: displayName || packId,
  version: 1,
  license,
  zones: resolvedZones,
};
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
uploadFiles.set('manifest.json', manifestPath);

console.log(`Wrote ${manifestPath} (${resolvedZones.length} zones, ${uploadFiles.size - 1} unique audio files).`);

for (const [rel, abs] of uploadFiles.entries()) {
  const key = `${bucket}/packs/${packId}/${rel}`;
  const mime = MIME_BY_EXT[extname(rel).toLowerCase()] ?? 'application/octet-stream';
  const cacheControl = rel === 'manifest.json' ? 'public, max-age=300' : 'public, max-age=31536000, immutable';
  const cmdArgs = ['wrangler', 'r2', 'object', 'put', key, '--file', abs, '--content-type', mime, '--cache-control', cacheControl, '--remote'];
  if (doUpload) {
    const wranglerBin = resolveWranglerEntry();
    console.log(`Uploading packs/${packId}/${rel}...`);
    execFileSync(process.execPath, [wranglerBin, ...cmdArgs.slice(1)], {
      stdio: 'inherit',
      shell: false,
    });
  } else {
    console.log(`  npx ${cmdArgs.map((s) => (/\s/.test(s) ? `"${s}"` : s)).join(' ')}`);
  }
}

if (!doUpload) {
  console.log('\nDry run complete. Re-run with --upload after creating the bucket and enabling public custom-domain access.');
  console.log('Recommended R2 bucket CORS rule:');
  console.log(JSON.stringify([{
    AllowedOrigins: ['https://rmt.world', 'https://www.rmt.world'],
    AllowedMethods: ['GET', 'HEAD'],
    AllowedHeaders: ['*'],
    MaxAgeSeconds: 86400,
  }], null, 2));
}
