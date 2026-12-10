/**
 * Client-side multi-velocity / round-robin SFZ v2 parser and SoundFont 2 (.sf2)
 * RIFF `shdr` sample bank loader. Lets users load their own local `.sfz` folders
 * or `.sf2` files straight into the Web Audio InstrumentManager with exact
 * fractional pitch playback (`playbackRate = targetHz / rootHz`) — zero uploads.
 *
 * Also declares `STUDIO_PACK_CATALOG` metadata for optional lazy-streamed CC0
 * studio sample packs served from Cloudflare R2 when `VITE_SAMPLES_CDN_URL` is set.
 */
import { applyVoiceEnvelope, envelopeLength, makeVoice, type Envelope, type Instrument, type NoteShape, type Voice } from '../instruments/instrument-manager.ts';

export interface SfzRegion {
  sample: string;
  lokey: number;
  hikey: number;
  pitchKeycenter: number;
  lovel: number;
  hivel: number;
  seqLength: number;
  seqPosition: number;
  tuneCents: number;
  volumeDb: number;
  loopMode: 'no_loop' | 'loop_continuous' | 'one_shot';
  loopStart: number;
  loopEnd: number;
  attack: number;
  release: number;
  trigger: 'attack' | 'release';
}

export interface StudioPackDescriptor {
  id: string;
  name: string;
  category: 'Keys' | 'Strings' | 'Winds & Brass' | 'Plucked & Mallets' | 'Spaces (IRs)';
  license: string;
  sizeMb: number;
  layers: number;
  manifestPath: string;
  description: string;
}

export const STUDIO_PACK_CATALOG: readonly StudioPackDescriptor[] = [
  { id: 'salamander-grand', name: 'Concert Grand Piano (CC-BY)', category: 'Keys', license: 'CC-BY-3.0', sizeMb: 148, layers: 8, manifestPath: 'packs/salamander-grand/manifest.json', description: 'Yamaha C5 multisampled in minor thirds across 8 velocities with hammer release noise.' },
  { id: 'vsco2-strings', name: 'Chamber Strings Suite', category: 'Strings', license: 'CC0-1.0', sizeMb: 92, layers: 4, manifestPath: 'packs/vsco2-strings/manifest.json', description: 'Violin, viola, cello, and contrabass with sustain, pizzicato, and spiccato layers.' },
  { id: 'vsco2-winds-brass', name: 'Orchestral Winds & Brass', category: 'Winds & Brass', license: 'CC0-1.0', sizeMb: 78, layers: 3, manifestPath: 'packs/vsco2-winds-brass/manifest.json', description: 'Flute, oboe, clarinet, bassoon, French horn, trumpet, and trombone.' },
  { id: 'vsco2-harp-mallets', name: 'Harp, Guitar & Mallets', category: 'Plucked & Mallets', license: 'CC0-1.0', sizeMb: 54, layers: 4, manifestPath: 'packs/vsco2-harp-mallets/manifest.json', description: 'Concert harp, nylon guitar, marimba, vibraphone, and celesta.' },
  { id: 'openair-irs', name: 'Acoustic Spaces IR Pack', category: 'Spaces (IRs)', license: 'CC0 / CC-BY', sizeMb: 18, layers: 1, manifestPath: 'packs/openair-irs/manifest.json', description: 'True stereo concert hall, chamber, wooden studio, cathedral, and vintage plate IRs.' },
];

const NOTE_MAP: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

export function parseSfzNote(raw: string, fallback = 60): number {
  const s = raw.trim().toLowerCase();
  if (/^-?\d+$/.test(s)) return Math.max(0, Math.min(127, parseInt(s, 10)));
  const m = s.match(/^([a-g])([#b]?)(-?\d)$/);
  if (!m) return fallback;
  const semi = NOTE_MAP[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
  return Math.max(0, Math.min(127, (parseInt(m[3], 10) + 1) * 12 + semi));
}

export function parseSfzText(text: string): SfzRegion[] {
  const stripped = text.replace(/\/\/[^\r\n]*/g, ' ');
  const tokens = stripped.match(/<(?:control|global|master|group|region)>|[a-z0-9_]+=[^\r\n<]+/gi) ?? [];
  let section = '';
  let defaultPath = '';
  let globalOps: Record<string, string> = {};
  let masterOps: Record<string, string> = {};
  let groupOps: Record<string, string> = {};
  let curRegion: Record<string, string> | null = null;
  const regions: SfzRegion[] = [];

  const flush = () => {
    if (!curRegion) return;
    const merged = { ...globalOps, ...masterOps, ...groupOps, ...curRegion };
    curRegion = null;
    if (!merged.sample) return;
    const key = merged.key != null ? parseSfzNote(merged.key, 60) : null;
    const rawSample = (defaultPath + merged.sample.trim()).replace(/\\/g, '/').replace(/^\.\//, '');
    // Reject path traversal sequences in local SFZ scripts.
    if (rawSample.includes('..') || rawSample.startsWith('/')) return;
    const lm = merged.loop_mode;
    regions.push({
      sample: rawSample,
      lokey: merged.lokey != null ? parseSfzNote(merged.lokey, key ?? 0) : (key ?? 0),
      hikey: merged.hikey != null ? parseSfzNote(merged.hikey, key ?? 127) : (key ?? 127),
      pitchKeycenter: merged.pitch_keycenter != null ? parseSfzNote(merged.pitch_keycenter, key ?? 60) : (key ?? 60),
      lovel: merged.lovel != null ? Number(merged.lovel) : 0,
      hivel: merged.hivel != null ? Number(merged.hivel) : 127,
      seqLength: Math.max(1, Number(merged.seq_length) || 1),
      seqPosition: Math.max(1, Number(merged.seq_position) || 1),
      tuneCents: Number(merged.tune) || 0,
      volumeDb: Number(merged.volume) || 0,
      loopMode: lm === 'loop_continuous' || lm === 'one_shot' ? lm : 'no_loop',
      loopStart: Math.max(0, Number(merged.loop_start) || 0),
      loopEnd: Math.max(0, Number(merged.loop_end) || 0),
      attack: Math.max(0.002, Number(merged.ampeg_attack) || 0.004),
      release: Math.max(0.015, Number(merged.ampeg_release) || 0.2),
      trigger: merged.trigger === 'release' ? 'release' : 'attack',
    });
  };

  for (const tok of tokens) {
    if (tok.startsWith('<')) {
      flush();
      section = tok.toLowerCase();
      if (section === '<global>') { globalOps = {}; masterOps = {}; groupOps = {}; }
      else if (section === '<master>') { masterOps = {}; groupOps = {}; }
      else if (section === '<group>') { groupOps = {}; }
      else if (section === '<region>') { curRegion = {}; }
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq <= 0) continue;
    const rawKey = tok.slice(0, eq).toLowerCase();
    const rawVal = tok.slice(eq + 1).trim();
    // Split chained opcodes on the same line (except `sample=` / `default_path=` which may contain spaces).
    if (rawKey === 'sample' || rawKey === 'default_path') {
      if (rawKey === 'default_path') defaultPath = rawVal;
      else if (section === '<region>' && curRegion) curRegion.sample = rawVal;
      continue;
    }
    const pairs = tok.trim().split(/\s+(?=[a-z0-9_]+=)/i);
    for (const pair of pairs) {
      const i = pair.indexOf('=');
      if (i <= 0) continue;
      const k = pair.slice(0, i).toLowerCase();
      const v = pair.slice(i + 1).trim();
      if (section === '<global>') globalOps[k] = v;
      else if (section === '<master>') masterOps[k] = v;
      else if (section === '<group>') groupOps[k] = v;
      else if (section === '<region>' && curRegion) curRegion[k] = v;
    }
  }
  flush();
  return regions;
}

export interface DecodedZone {
  buffer: AudioBuffer;
  rootHz: number;
  loKey: number;
  hiKey: number;
  loVel: number;
  hiVel: number;
  seqLen: number;
  seqPos: number;
  gain: number;
  loopStartSec: number;
  loopEndSec: number;
  loop: boolean;
  attack: number;
  release: number;
}

const midiToHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

export class LoadedZoneInstrument implements Instrument {
  name: string;
  type = 'sample';
  articulation = 'sustained';
  private ctx: BaseAudioContext;
  private zonesList: DecodedZone[];
  private rrCounter = 0;

  constructor(ctx: BaseAudioContext, name: string, zones: DecodedZone[]) {
    this.ctx = ctx;
    this.name = name.toLowerCase();
    this.zonesList = zones;
  }

  getEnvelopeSettings(): Envelope {
    const z = this.zonesList[0];
    return { attack: z?.attack ?? 0.004, release: z?.release ?? 0.22 };
  }

  private pickZone(frequency: number, velocity = 96): DecodedZone {
    const key = 69 + 12 * Math.log2(Math.max(16, frequency) / 440);
    const matching = this.zonesList.filter((z) => key >= z.loKey && key <= z.hiKey && velocity >= z.loVel && velocity <= z.hiVel);
    const pool = matching.length > 0 ? matching : this.zonesList;
    this.rrCounter = (this.rrCounter + 1) >>> 0;
    let best = pool[0];
    let bestDist = Infinity;
    for (const z of pool) {
      const rrBonus = z.seqLen > 1 && ((this.rrCounter % z.seqLen) + 1 === z.seqPos) ? -0.5 : 0;
      const dist = Math.abs(Math.log2(frequency / z.rootHz)) + rrBonus;
      if (dist < bestDist) { bestDist = dist; best = z; }
    }
    return best;
  }

  createOscillator(frequency: number): Voice {
    const zone = this.pickZone(frequency);
    const src = this.ctx.createBufferSource();
    src.buffer = zone.buffer;
    src.playbackRate.value = Math.max(0.125, Math.min(8, frequency / zone.rootHz));
    if (zone.loop && zone.loopEndSec > zone.loopStartSec + 0.02) {
      src.loop = true;
      src.loopStart = zone.loopStartSec;
      src.loopEnd = zone.loopEndSec;
    }
    const trim = this.ctx.createGain();
    trim.gain.value = zone.gain;
    src.connect(trim);
    return makeVoice([src], trim, frequency);
  }

  applyEnvelope(gain: GainNode, start: number, duration: number, peak = 1, shape: NoteShape | null = null): void {
    applyVoiceEnvelope(gain, start, duration, peak, this.getEnvelopeSettings(), shape);
  }

  voiceLength(duration: number, shape: NoteShape | null = null): number {
    return envelopeLength(this.getEnvelopeSettings(), duration, shape);
  }
}

function readTag(bytes: Uint8Array, off: number): string {
  return String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
}

/** Parse a SoundFont 2 (.sf2) RIFF binary and decode up to 48 key-mapped mono zones. */
export function parseSf2Zones(ctx: BaseAudioContext, arrayBuffer: ArrayBuffer, maxZones = 48): DecodedZone[] {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  if (bytes.byteLength < 64 || readTag(bytes, 0) !== 'RIFF' || readTag(bytes, 8) !== 'sfbk') {
    throw new Error('Not a valid SoundFont 2 (.sf2) RIFF file.');
  }
  let smplOff = 0, smplLen = 0, shdrOff = 0, shdrLen = 0;
  let pos = 12;
  while (pos + 8 <= bytes.byteLength) {
    const id = readTag(bytes, pos);
    const size = view.getUint32(pos + 4, true);
    if (id === 'LIST' && pos + 12 <= bytes.byteLength) {
      let sub = pos + 12;
      const listEnd = Math.min(bytes.byteLength, pos + 8 + size);
      while (sub + 8 <= listEnd) {
        const sid = readTag(bytes, sub);
        const ssize = view.getUint32(sub + 4, true);
        if (sid === 'smpl') { smplOff = sub + 8; smplLen = ssize; }
        else if (sid === 'shdr') { shdrOff = sub + 8; shdrLen = ssize; }
        sub += 8 + ssize + (ssize & 1);
      }
    }
    pos += 8 + size + (size & 1);
  }
  if (!smplOff || !shdrOff || smplLen < 4) {
    throw new Error('SF2 file is missing smpl/shdr chunks.');
  }
  const count = Math.max(0, Math.floor(shdrLen / 46) - 1);
  const raw: Array<{ start: number; end: number; lStart: number; lEnd: number; rate: number; key: number; corr: number }> = [];
  for (let i = 0; i < count; i++) {
    const o = shdrOff + i * 46;
    const start = view.getUint32(o + 20, true);
    const end = view.getUint32(o + 24, true);
    const lStart = view.getUint32(o + 28, true);
    const lEnd = view.getUint32(o + 32, true);
    const rate = view.getUint32(o + 36, true);
    const key = view.getUint8(o + 40);
    const corr = view.getInt8(o + 41);
    const linkType = view.getUint16(o + 44, true);
    if (linkType === 4) continue; // skip paired right duplicate for lean zone mapping
    if (end <= start + 64 || rate < 8000 || rate > 192000) continue;
    if (smplOff + end * 2 > bytes.byteLength) continue;
    raw.push({ start, end, lStart, lEnd, rate, key: key <= 127 ? key : 60, corr });
    if (raw.length >= maxZones) break;
  }
  if (raw.length === 0) throw new Error('No playable PCM sample records found inside SF2.');
  raw.sort((a, b) => a.key - b.key);
  return raw.map((r, i) => {
    const len = r.end - r.start;
    const buf = ctx.createBuffer(1, len, r.rate);
    const ch = buf.getChannelData(0);
    for (let s = 0; s < len; s++) {
      ch[s] = view.getInt16(smplOff + (r.start + s) * 2, true) / 32768;
    }
    const loKey = i === 0 ? 0 : Math.floor((raw[i - 1].key + r.key) / 2) + 1;
    const hiKey = i === raw.length - 1 ? 127 : Math.floor((r.key + raw[i + 1].key) / 2);
    const loopLen = r.lEnd - r.lStart;
    return {
      buffer: buf,
      rootHz: midiToHz(r.key + r.corr / 100),
      loKey,
      hiKey,
      loVel: 0,
      hiVel: 127,
      seqLen: 1,
      seqPos: 1,
      gain: 0.85,
      loop: loopLen > 512 && r.lStart >= r.start && r.lEnd <= r.end,
      loopStartSec: Math.max(0, r.lStart - r.start) / r.rate,
      loopEndSec: Math.max(0, r.lEnd - r.start) / r.rate,
      attack: 0.004,
      release: 0.25,
    };
  });
}

/** Load an uploaded local `.sfz` + accompanying audio files as a playable LoadedZoneInstrument. */
export async function loadLocalSfzFiles(ctx: BaseAudioContext, files: FileList | File[]): Promise<{ name: string; instrument: LoadedZoneInstrument; zoneCount: number }> {
  const list = [...files];
  const sfz = list.find((f) => /\.sfz$/i.test(f.name));
  if (!sfz) throw new Error('Select a folder containing an .sfz file and its audio samples.');
  const regions = parseSfzText(await sfz.text()).filter((r) => r.trigger === 'attack');
  if (regions.length === 0) throw new Error('No playable <region> entries found in SFZ file.');

  const byRel = new Map<string, File>();
  for (const f of list) {
    const rel = (f.webkitRelativePath || f.name).replace(/\\/g, '/').toLowerCase();
    byRel.set(rel, f);
    byRel.set(f.name.toLowerCase(), f);
  }
  const decodedCache = new Map<File, AudioBuffer>();
  const zones: DecodedZone[] = [];
  for (const r of regions.slice(0, 96)) {
    const want = r.sample.toLowerCase();
    const base = want.split('/').pop() ?? want;
    const match = [...byRel.entries()].find(([k]) => k.endsWith('/' + want) || k === want)?.[1] ?? byRel.get(base);
    if (!match) continue;
    let buf = decodedCache.get(match);
    if (!buf) {
      buf = await ctx.decodeAudioData(await match.arrayBuffer());
      decodedCache.set(match, buf);
    }
    zones.push({
      buffer: buf,
      rootHz: midiToHz(r.pitchKeycenter + r.tuneCents / 100),
      loKey: r.lokey,
      hiKey: r.hikey,
      loVel: r.lovel,
      hiVel: r.hivel,
      seqLen: r.seqLength,
      seqPos: r.seqPosition,
      gain: Math.pow(10, r.volumeDb / 20),
      loop: r.loopMode === 'loop_continuous' && r.loopEnd > r.loopStart,
      loopStartSec: r.loopStart / buf.sampleRate,
      loopEndSec: r.loopEnd / buf.sampleRate,
      attack: r.attack,
      release: r.release,
    });
  }
  if (zones.length === 0) throw new Error('Could not match any sample audio files referenced by the .sfz script.');
  const name = sfz.name.replace(/\.sfz$/i, '').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase();
  return { name: `sfz-${name}`, instrument: new LoadedZoneInstrument(ctx, `sfz-${name}`, zones), zoneCount: zones.length };
}
