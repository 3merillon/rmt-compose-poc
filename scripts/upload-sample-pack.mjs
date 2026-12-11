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

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/** @returns {Record<string, string>} */
function createOpcodeMap() {
  return Object.create(null);
}

/** @param {number} code */
function isOpcodeWordChar(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

/** @param {string | undefined} raw @param {number} fallback */
function finiteNum(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * O(n) single-line SFZ opcode scanner that preserves spaces inside values
 * such as `sample=Grand Piano C4.wav lokey=48 hikey=64` without regex backtracking.
 * @param {string} chunk
 * @returns {Array<[string, string]>}
 */
function scanSfzOpcodes(chunk) {
  /** @type {Array<{ kStart: number; eq: number }>} */
  const starts = [];
  const len = chunk.length;
  let i = 0;
  let atBoundary = true;
  while (i < len) {
    const c = chunk.charCodeAt(i);
    if (c === 32 || c === 9) {
      atBoundary = true;
      i++;
      continue;
    }
    if (atBoundary && isOpcodeWordChar(c)) {
      const kStart = i;
      while (i < len && isOpcodeWordChar(chunk.charCodeAt(i))) i++;
      if (i < len && chunk.charCodeAt(i) === 61) {
        starts.push({ kStart, eq: i });
        i++;
      }
      atBoundary = false;
      continue;
    }
    atBoundary = false;
    i++;
  }
  /** @type {Array<[string, string]>} */
  const pairs = [];
  for (let s = 0; s < starts.length; s++) {
    const { kStart, eq } = starts[s];
    const vEnd = s + 1 < starts.length ? starts[s + 1].kStart : len;
    const k = chunk.slice(kStart, eq).toLowerCase();
    if (!k || FORBIDDEN_KEYS.has(k)) continue;
    pairs.push([k, chunk.slice(eq + 1, vEnd).trim()]);
  }
  return pairs;
}

/** @param {string} rel */
function isSafeRelPath(rel) {
  if (!rel || rel.startsWith('/') || rel.includes('\\') || /[:?#%]/.test(rel)) return false;
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}

/** @param {string} s */
function shellQuote(s) {
  if (s.length === 0) return "''";
  return /[^A-Za-z0-9_./:@%+=,-]/.test(s) ? `'${s.replace(/'/g, "'\\''")}'` : s;
}

/** @param {string} text @returns {ManifestZone[]} */
function parseSfzRegions(text) {
  let section = '';
  let defaultPath = '';
  let globalOps = createOpcodeMap();
  let masterOps = createOpcodeMap();
  let groupOps = createOpcodeMap();
  /** @type {Record<string, string> | null} */
  let cur = null;
  /** @type {ManifestZone[]} */
  const out = [];

  const flush = () => {
    if (!cur) return;
    /** @type {Record<string, string>} */
    const merged = Object.assign(createOpcodeMap(), globalOps, masterOps, groupOps, cur);
    cur = null;
    if (!merged.sample || merged.trigger === 'release') return;
    const rel = (defaultPath + merged.sample.trim()).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!isSafeRelPath(rel)) return;
    const key = merged.key != null ? parseSfzNote(merged.key, 60) : null;
    const tuneCents = finiteNum(merged.tune, 0);
    const loVel = Math.max(0, Math.min(127, Math.round(finiteNum(merged.lovel, 0))));
    const hiVel = Math.max(0, Math.min(127, Math.round(finiteNum(merged.hivel, 127))));
    const seqLen = Math.max(1, Math.round(finiteNum(merged.seq_length, 1)));
    const seqPos = Math.max(1, Math.round(finiteNum(merged.seq_position, 1)));
    const volumeDb = finiteNum(merged.volume, 0);
    const loopStart = Math.max(0, finiteNum(merged.loop_start, 0));
    const loopEnd = Math.max(0, finiteNum(merged.loop_end, 0));
    out.push({
      sample: rel,
      rootMidi: merged.pitch_keycenter != null ? parseSfzNote(merged.pitch_keycenter, key ?? 60) : (key ?? 60),
      ...(tuneCents !== 0 ? { tuneCents } : {}),
      loKey: merged.lokey != null ? parseSfzNote(merged.lokey, key ?? 0) : (key ?? 0),
      hiKey: merged.hikey != null ? parseSfzNote(merged.hikey, key ?? 127) : (key ?? 127),
      loVel,
      hiVel,
      ...(seqLen > 1 ? { seqLen, seqPos } : {}),
      ...(volumeDb !== 0 ? { volumeDb } : {}),
      ...(merged.loop_mode === 'loop_continuous' && loopEnd > loopStart ? { loop: true, loopStart, loopEnd } : {}),
      attack: Math.max(0.002, finiteNum(merged.ampeg_attack, 0.004)),
      release: Math.max(0.015, finiteNum(merged.ampeg_release, 0.22)),
    });
  };

  /** @param {string} chunk */
  const applyChunk = (chunk) => {
    for (const [k, v] of scanSfzOpcodes(chunk)) {
      if (k === 'default_path') {
        defaultPath = v;
      } else if (section === '<global>') {
        globalOps[k] = v;
      } else if (section === '<master>') {
        masterOps[k] = v;
      } else if (section === '<group>') {
        groupOps[k] = v;
      } else if (section === '<region>' && cur) {
        cur[k] = v;
      }
    }
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const commentIdx = rawLine.indexOf('//');
    const line = commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine;
    let pos = 0;
    while (pos < line.length) {
      const lt = line.indexOf('<', pos);
      if (lt < 0) {
        applyChunk(line.slice(pos));
        break;
      }
      const gt = line.indexOf('>', lt + 1);
      if (gt < 0) {
        applyChunk(line.slice(pos));
        break;
      }
      const tagBody = line.slice(lt + 1, gt);
      if (/^[a-z0-9_]+$/i.test(tagBody)) {
        if (lt > pos) applyChunk(line.slice(pos, lt));
        flush();
        section = `<${tagBody.toLowerCase()}>`;
        if (section === '<global>') { globalOps = createOpcodeMap(); masterOps = createOpcodeMap(); groupOps = createOpcodeMap(); }
        else if (section === '<master>') { masterOps = createOpcodeMap(); groupOps = createOpcodeMap(); }
        else if (section === '<group>') { groupOps = createOpcodeMap(); }
        else if (section === '<region>') { cur = createOpcodeMap(); }
        pos = gt + 1;
      } else {
        applyChunk(line.slice(pos, lt + 1));
        pos = lt + 1;
      }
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

if (!BUCKET_RE.test(bucket)) {
  console.error(`Invalid R2 bucket name: "${bucket}" (expected 3-63 lowercase letters, digits, or hyphens).`);
  process.exit(1);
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
if (doUpload) {
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`Wrote ${manifestPath} (${resolvedZones.length} zones, ${uploadFiles.size} unique audio files).`);
} else {
  console.log(`[dry-run] Would write ${manifestPath} (${resolvedZones.length} zones, ${uploadFiles.size} unique audio files).`);
}
uploadFiles.set('manifest.json', manifestPath);

const wranglerBin = doUpload ? resolveWranglerEntry() : null;
for (const [rel, abs] of uploadFiles.entries()) {
  const key = `${bucket}/packs/${packId}/${rel}`;
  const mime = MIME_BY_EXT[extname(rel).toLowerCase()] ?? 'application/octet-stream';
  const cacheControl = rel === 'manifest.json' ? 'public, max-age=300' : 'public, max-age=31536000, immutable';
  const cmdArgs = ['wrangler', 'r2', 'object', 'put', key, '--file', abs, '--content-type', mime, '--cache-control', cacheControl, '--remote'];
  if (doUpload && wranglerBin) {
    console.log(`Uploading packs/${packId}/${rel}...`);
    execFileSync(process.execPath, [wranglerBin, ...cmdArgs.slice(1)], {
      stdio: 'inherit',
      shell: false,
    });
  } else {
    console.log(`  npx ${cmdArgs.map(shellQuote).join(' ')}`);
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
