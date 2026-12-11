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
import { finiteClamp, isForbiddenObjectKey, isSafeRelativeAssetPath } from './mix-sanitize.ts';

export { isSafeRelativeAssetPath };

const MAX_SFZ_BYTES = 2 * 1024 * 1024;
const MAX_SFZ_REGIONS = 256;
const MAX_SF2_SHDR = 4096;
const MAX_SF2_TOTAL_FRAMES = 32_000_000;
export const MAX_LOCAL_SF2_BYTES = 128 * 1024 * 1024;
const MAX_LOCAL_SFZ_SAMPLE_BYTES = 32 * 1024 * 1024;
const MAX_LOCAL_SFZ_TOTAL_RAW_BYTES = 64 * 1024 * 1024;
const MAX_LOCAL_SFZ_TOTAL_FRAMES = 48_000_000;
const MAX_REMOTE_PACK_TOTAL_FRAMES = 48_000_000;
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
const MAX_ASSET_BYTES = 16 * 1024 * 1024;

const KNOWN_SFZ_OPCODES: ReadonlySet<string> = new Set([
  'default_path',
  'sample',
  'key',
  'lokey',
  'hikey',
  'pitch_keycenter',
  'lovel',
  'hivel',
  'seq_length',
  'seq_position',
  'tune',
  'volume',
  'loop_mode',
  'loop_start',
  'loop_end',
  'ampeg_attack',
  'ampeg_release',
  'trigger',
]);

function emptyOps(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function isHorizWs(c: number): boolean {
  return c === 32 || c === 9 || c === 11 || c === 12;
}

function isNewline(c: number): boolean {
  return c === 10 || c === 13;
}

function isHeaderStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentChar(c: number): boolean {
  return isHeaderStart(c) || (c >= 48 && c <= 57);
}

/** Match `<[a-z_][a-z0-9_]{0,22}>` anchored at `start`; O(1) bounded scan returns index past `>`, or -1. */
function matchSfzHeaderEnd(text: string, start: number): number {
  const n = text.length;
  if (start + 2 >= n || text.charCodeAt(start) !== 60 || !isHeaderStart(text.charCodeAt(start + 1))) {
    return -1;
  }
  const limit = Math.min(n, start + 24);
  let j = start + 2;
  while (j < limit && isIdentChar(text.charCodeAt(j))) j++;
  return j < n && text.charCodeAt(j) === 62 ? j + 1 : -1;
}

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
  if (text.length > MAX_SFZ_BYTES) {
    throw new Error('SFZ file exceeds the 2 MiB size limit.');
  }
  let section = '';
  let defaultPath = '';
  let globalOps: Record<string, string> = emptyOps();
  let masterOps: Record<string, string> = emptyOps();
  let groupOps: Record<string, string> = emptyOps();
  let curRegion: Record<string, string> | null = null;
  const regions: SfzRegion[] = [];

  const flush = () => {
    if (!curRegion) return;
    if (regions.length >= MAX_SFZ_REGIONS) {
      curRegion = null;
      return;
    }
    const merged = Object.assign(emptyOps(), globalOps, masterOps, groupOps, curRegion);
    curRegion = null;
    if (!merged.sample) return;
    const rawSample = (defaultPath + merged.sample.trim()).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!isSafeRelativeAssetPath(rawSample)) return;
    const key = merged.key != null ? parseSfzNote(merged.key, 60) : null;
    const lokey = Math.round(finiteClamp(merged.lokey != null ? parseSfzNote(merged.lokey, key ?? 0) : (key ?? 0), 0, 127, key ?? 0));
    const rawHikey = Math.round(finiteClamp(merged.hikey != null ? parseSfzNote(merged.hikey, key ?? 127) : (key ?? 127), 0, 127, key ?? 127));
    const pitchKeycenter = Math.round(finiteClamp(merged.pitch_keycenter != null ? parseSfzNote(merged.pitch_keycenter, key ?? 60) : (key ?? 60), 0, 127, key ?? 60));
    const lovel = Math.round(finiteClamp(merged.lovel, 0, 127, 0));
    const rawHivel = Math.round(finiteClamp(merged.hivel, 0, 127, 127));
    const lm = merged.loop_mode;
    regions.push({
      sample: rawSample,
      lokey,
      hikey: Math.max(lokey, rawHikey),
      pitchKeycenter,
      lovel,
      hivel: Math.max(lovel, rawHivel),
      seqLength: Math.round(finiteClamp(merged.seq_length, 1, 64, 1)),
      seqPosition: Math.round(finiteClamp(merged.seq_position, 1, 64, 1)),
      tuneCents: finiteClamp(merged.tune, -2400, 2400, 0),
      volumeDb: finiteClamp(merged.volume, -96, 24, 0),
      loopMode: lm === 'loop_continuous' || lm === 'one_shot' ? lm : 'no_loop',
      loopStart: Math.floor(finiteClamp(merged.loop_start, 0, Number.MAX_SAFE_INTEGER, 0)),
      loopEnd: Math.floor(finiteClamp(merged.loop_end, 0, Number.MAX_SAFE_INTEGER, 0)),
      attack: finiteClamp(merged.ampeg_attack, 0.002, 10, 0.004),
      release: finiteClamp(merged.ampeg_release, 0.015, 20, 0.2),
      trigger: merged.trigger === 'release' ? 'release' : 'attack',
    });
  };

  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (isHorizWs(c) || isNewline(c)) {
      i++;
      continue;
    }
    if (c === 47 && i + 1 < n && text.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < n && !isNewline(text.charCodeAt(i))) i++;
      continue;
    }
    if (c === 60) {
      const hEnd = matchSfzHeaderEnd(text, i);
      if (hEnd !== -1) {
        flush();
        if (regions.length >= MAX_SFZ_REGIONS) return regions;
        const tag = text.slice(i, hEnd).toLowerCase();
        if (tag === '<control>') { section = '<control>'; }
        else if (tag === '<global>') { section = '<global>'; globalOps = emptyOps(); masterOps = emptyOps(); groupOps = emptyOps(); }
        else if (tag === '<master>') { section = '<master>'; masterOps = emptyOps(); groupOps = emptyOps(); }
        else if (tag === '<group>') { section = '<group>'; groupOps = emptyOps(); }
        else if (tag === '<region>') { section = '<region>'; curRegion = emptyOps(); }
        else { section = 'other'; }
        i = hEnd;
        continue;
      }
      i++;
      continue;
    }

    let kEnd = i;
    while (kEnd < n && isIdentChar(text.charCodeAt(kEnd))) kEnd++;
    if (kEnd > i && kEnd < n && text.charCodeAt(kEnd) === 61) {
      const k = text.slice(i, kEnd).toLowerCase();
      const vStart = kEnd + 1;
      let vEnd = vStart;
      let nextI = vStart;
      while (vEnd < n) {
        const vc = text.charCodeAt(vEnd);
        if (isNewline(vc)) {
          nextI = vEnd;
          break;
        }
        if (vc === 47 && vEnd + 1 < n && text.charCodeAt(vEnd + 1) === 47) {
          nextI = vEnd;
          break;
        }
        if (vc === 60 && matchSfzHeaderEnd(text, vEnd) !== -1) {
          nextI = vEnd;
          break;
        }
        if (isHorizWs(vc)) {
          let p = vEnd + 1;
          while (p < n && isHorizWs(text.charCodeAt(p))) p++;
          if (
            p >= n
            || isNewline(text.charCodeAt(p))
            || (text.charCodeAt(p) === 47 && p + 1 < n && text.charCodeAt(p + 1) === 47)
            || (text.charCodeAt(p) === 60 && matchSfzHeaderEnd(text, p) !== -1)
          ) {
            nextI = p;
            break;
          }
          let q = p;
          while (q < n && isIdentChar(text.charCodeAt(q))) q++;
          if (q > p && q < n && text.charCodeAt(q) === 61) {
            nextI = p;
            break;
          }
          vEnd = q > p ? q : p + 1;
          nextI = vEnd;
          continue;
        }
        vEnd++;
        nextI = vEnd;
      }
      const v = text.slice(vStart, vEnd).trim();
      if (KNOWN_SFZ_OPCODES.has(k) && !isForbiddenObjectKey(k) && section !== 'other') {
        if (k === 'default_path') defaultPath = v;
        else if (section === '<global>') globalOps[k] = v;
        else if (section === '<master>') masterOps[k] = v;
        else if (section === '<group>') groupOps[k] = v;
        else if (section === '<region>' && curRegion) curRegion[k] = v;
      }
      i = nextI;
      continue;
    }
    // Advance past the entire non-`key=` identifier token in one jump to prevent O(N^2) re-scanning.
    i = kEnd > i ? kEnd : i + 1;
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
    if (this.zonesList.length === 0 || !Number.isFinite(frequency) || frequency <= 0) {
      const silentSrc = this.ctx.createBufferSource();
      silentSrc.buffer = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
      const silentGain = this.ctx.createGain();
      silentGain.gain.value = 0;
      silentSrc.connect(silentGain);
      return makeVoice([silentSrc], silentGain, Number.isFinite(frequency) && frequency > 0 ? frequency : 0);
    }
    const zone = this.pickZone(frequency);
    const src = this.ctx.createBufferSource();
    src.buffer = zone.buffer;
    const rate = zone.rootHz > 0 && Number.isFinite(zone.rootHz) ? frequency / zone.rootHz : 1;
    src.playbackRate.value = Math.max(0.125, Math.min(8, Number.isFinite(rate) ? rate : 1));
    if (zone.loop && zone.loopEndSec > zone.loopStartSec + 0.02) {
      src.loop = true;
      src.loopStart = zone.loopStartSec;
      src.loopEnd = zone.loopEndSec;
    }
    const trim = this.ctx.createGain();
    trim.gain.value = finiteClamp(zone.gain, 0, 16, 1);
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
  if (arrayBuffer.byteLength > MAX_LOCAL_SF2_BYTES) {
    throw new Error(`SF2 file exceeds the ${Math.round(MAX_LOCAL_SF2_BYTES / (1024 * 1024))} MiB size limit.`);
  }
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
      const form = readTag(bytes, pos + 8);
      let sub = pos + 12;
      const listEnd = Math.min(bytes.byteLength, pos + 8 + size);
      while (sub + 8 <= listEnd) {
        const sid = readTag(bytes, sub);
        const ssize = view.getUint32(sub + 4, true);
        const avail = Math.max(0, Math.min(listEnd, bytes.byteLength) - (sub + 8));
        const clampedLen = Math.min(ssize, avail);
        if (form === 'sdta' && sid === 'smpl' && !smplOff) { smplOff = sub + 8; smplLen = clampedLen; }
        else if (form === 'pdta' && sid === 'shdr' && !shdrOff) { shdrOff = sub + 8; shdrLen = clampedLen; }
        sub += 8 + ssize + (ssize & 1);
      }
    }
    pos += 8 + size + (size & 1);
  }
  if (!smplOff || !shdrOff || smplLen < 4 || shdrLen < 46) {
    throw new Error('SF2 file is missing smpl/shdr chunks.');
  }
  const safeMaxZones = Math.round(finiteClamp(maxZones, 1, 256, 48));
  const count = Math.min(MAX_SF2_SHDR, Math.max(0, Math.floor(shdrLen / 46) - 1));
  const raw: Array<{ start: number; end: number; lStart: number; lEnd: number; rate: number; key: number; corr: number }> = [];
  let cumulativeFrames = 0;
  for (let i = 0; i < count; i++) {
    const o = shdrOff + i * 46;
    if (o + 46 > shdrOff + shdrLen || o + 46 > bytes.byteLength) break;
    const start = view.getUint32(o + 20, true);
    const end = view.getUint32(o + 24, true);
    const lStart = view.getUint32(o + 28, true);
    const lEnd = view.getUint32(o + 32, true);
    const rate = view.getUint32(o + 36, true);
    const key = view.getUint8(o + 40);
    const corr = view.getInt8(o + 41);
    const linkType = view.getUint16(o + 44, true);
    if ((linkType & 0x8000) !== 0) continue; // skip ROM sample pointers
    if ((linkType & 0x7FFF) === 2) continue; // skip right stereo duplicate channel (SF2 spec rightSample = 2)
    if (end <= start + 64 || rate < 8000 || rate > 192000) continue;
    if (end * 2 > smplLen || smplOff + end * 2 > bytes.byteLength) continue;
    const frameLen = end - start;
    if (cumulativeFrames >= MAX_SF2_TOTAL_FRAMES) break;
    if (cumulativeFrames + frameLen > MAX_SF2_TOTAL_FRAMES) continue;
    cumulativeFrames += frameLen;
    raw.push({ start, end, lStart, lEnd, rate, key: key <= 127 ? key : 60, corr });
    if (raw.length >= safeMaxZones) break;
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
    let prevIdx = i - 1;
    while (prevIdx >= 0 && raw[prevIdx].key === r.key) prevIdx--;
    let nextIdx = i + 1;
    while (nextIdx < raw.length && raw[nextIdx].key === r.key) nextIdx++;
    const loKey = prevIdx < 0 ? 0 : Math.floor((raw[prevIdx].key + r.key) / 2) + 1;
    const hiKey = Math.max(loKey, nextIdx >= raw.length ? 127 : Math.floor((r.key + raw[nextIdx].key) / 2));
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

/**
 * Parse an 80-bit big-endian IEEE 754 extended float (used in AIFF/AIFC `COMM` chunks for sampleRate).
 */
function readIeee80BigEndian(view: DataView, off: number): number {
  const signAndExp = view.getUint16(off, false);
  const sign = (signAndExp & 0x8000) !== 0 ? -1 : 1;
  const exp = signAndExp & 0x7fff;
  const hi = view.getUint32(off + 2, false);
  const lo = view.getUint32(off + 6, false);
  if (exp === 0 && hi === 0 && lo === 0) return 0;
  if (exp === 0x7fff) return NaN;
  const mant = hi * Math.pow(2, -31) + lo * Math.pow(2, -63);
  return sign * mant * Math.pow(2, exp - 16383);
}

/**
 * Pre-decode header inspection for RIFF WAVE, AIFF/AIFC, and FLAC files (accounting
 * for `ctx.decodeAudioData()` upsampling to `targetSampleRate`, e.g. 8 kHz -> 48 kHz = 6x)
 * so oversized audio files are rejected BEFORE allocating hundreds of MiB on the decode heap.
 */
export function estimateAudioContainerChannelFrames(ab: ArrayBuffer, targetSampleRate = 48_000): number | null {
  if (ab.byteLength < 36) return null;
  const view = new DataView(ab);
  const fourcc = (off: number) => String.fromCharCode(
    view.getUint8(off),
    view.getUint8(off + 1),
    view.getUint8(off + 2),
    view.getUint8(off + 3),
  );
  const scaleForRate = (fileRate: number): number => {
    if (!Number.isFinite(fileRate) || fileRate <= 0) return Number.POSITIVE_INFINITY;
    return targetSampleRate > 0 ? Math.max(1, targetSampleRate / fileRate) : 1;
  };
  const magic = fourcc(0);
  if (magic === 'RIFF' && fourcc(8) === 'WAVE') {
    let formatTag = 0;
    let channels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let factSampleFrames = 0;
    let dataBytes = 0;
    let pos = 12;
    while (pos + 8 <= ab.byteLength) {
      const id = fourcc(pos);
      const size = view.getUint32(pos + 4, true);
      const body = pos + 8;
      if (id === 'fmt ' && size >= 16 && body + 16 <= ab.byteLength) {
        formatTag = view.getUint16(body, true);
        channels = view.getUint16(body + 2, true);
        sampleRate = view.getUint32(body + 4, true);
        bitsPerSample = view.getUint16(body + 14, true);
      } else if (id === 'fact' && size >= 4 && body + 4 <= ab.byteLength) {
        factSampleFrames = view.getUint32(body, true);
      } else if (id === 'data') {
        dataBytes += Math.max(0, Math.min(size, ab.byteLength - body));
      }
      const next = body + size + (size & 1);
      if (next <= pos) break;
      pos = next;
    }
    if (channels > 0 && dataBytes > 0) {
      const scale = scaleForRate(sampleRate);
      let rawFrames: number;
      if (formatTag === 1 || formatTag === 3 || formatTag === 0xfffe) {
        const bytesPerSample = Math.max(1, bitsPerSample >> 3);
        const sampleFrames = Math.floor(dataBytes / Math.max(1, channels * bytesPerSample));
        rawFrames = sampleFrames * channels;
      } else if (formatTag === 6 || formatTag === 7) {
        rawFrames = dataBytes; // 8-bit A-law / mu-law: 1 byte per channel-sample
      } else {
        const bitEst = bitsPerSample > 0 ? Math.floor((dataBytes * 8) / bitsPerSample) : dataBytes * 4;
        rawFrames = Math.max(factSampleFrames * channels, bitEst);
      }
      return Math.ceil(rawFrames * scale);
    }
  } else if (magic === 'FORM') {
    const formType = fourcc(8);
    if (formType === 'AIFF' || formType === 'AIFC') {
      let pos = 12;
      while (pos + 8 <= ab.byteLength) {
        const id = fourcc(pos);
        const size = view.getUint32(pos + 4, false);
        const body = pos + 8;
        if (id === 'COMM' && size >= 18 && body + 18 <= ab.byteLength) {
          const channels = view.getUint16(body, false);
          const sampleFrames = view.getUint32(body + 2, false);
          const sampleRate = readIeee80BigEndian(view, body + 8);
          if (channels > 0) {
            return Math.ceil(sampleFrames * channels * scaleForRate(sampleRate));
          }
        }
        const next = body + size + (size & 1);
        if (next <= pos) break;
        pos = next;
      }
    }
  } else if (magic === 'fLaC' && ab.byteLength >= 42) {
    // FLAC STREAMINFO is mandatory first metadata block at offset 4 (4-byte header + 34-byte body)
    const blockType = view.getUint8(4) & 0x7f;
    const blockLen = (view.getUint8(5) << 16) | (view.getUint8(6) << 8) | view.getUint8(7);
    if (blockType === 0 && blockLen >= 34) {
      // Offset 18..25 (8 bytes): 20-bit sampleRate | 3-bit (channels-1) | 5-bit (bps-1) | 36-bit totalSamples
      const b18 = view.getUint8(18);
      const b19 = view.getUint8(19);
      const b20 = view.getUint8(20);
      const b21 = view.getUint8(21);
      const sampleRate = (b18 << 12) | (b19 << 4) | (b20 >> 4);
      const channels = ((b20 >> 1) & 0x07) + 1;
      const totalSamplesHi = b21 & 0x0f;
      const totalSamplesLo = view.getUint32(22, false);
      const totalSamples = totalSamplesHi * 0x100000000 + totalSamplesLo;
      if (totalSamples > 0 && channels > 0) {
        return Math.ceil(totalSamples * channels * scaleForRate(sampleRate));
      }
    }
  } else if (magic === 'OggS' && ab.byteLength >= 58) {
    // Ogg Vorbis / Ogg Opus: read identification header on first page + final 64-bit granule_position on last page
    if (view.getUint8(4) === 0) {
      const segCount0 = view.getUint8(26);
      const pkt0 = 27 + segCount0;
      let channels = 0;
      let sampleRate = 0;
      let preSkip = 0;
      if (
        pkt0 + 16 <= ab.byteLength
        && view.getUint8(pkt0) === 1
        && fourcc(pkt0 + 1) === 'vorb'
        && view.getUint8(pkt0 + 5) === 0x69
        && view.getUint8(pkt0 + 6) === 0x73
      ) {
        channels = view.getUint8(pkt0 + 11);
        sampleRate = view.getUint32(pkt0 + 12, true);
      } else if (pkt0 + 19 <= ab.byteLength && fourcc(pkt0) === 'Opus' && fourcc(pkt0 + 4) === 'Head') {
        channels = view.getUint8(pkt0 + 9);
        preSkip = view.getUint16(pkt0 + 10, true);
        sampleRate = 48_000; // RFC 7845: Opus granule positions are always 48 kHz PCM frames
      }
      if (channels > 0 && sampleRate > 0) {
        const minScan = Math.max(0, ab.byteLength - 65_536);
        for (let p = ab.byteLength - 27; p >= minScan; p--) {
          if (
            view.getUint8(p) === 0x4f
            && view.getUint8(p + 1) === 0x67
            && view.getUint8(p + 2) === 0x67
            && view.getUint8(p + 3) === 0x53
            && view.getUint8(p + 4) === 0
          ) {
            const granLo = view.getUint32(p + 6, true);
            const granHi = view.getUint32(p + 10, true);
            if (granLo === 0xffffffff && granHi === 0xffffffff) continue;
            if ((granHi & 0x80000000) !== 0) continue;
            const totalFrames = Math.max(0, granHi * 0x100000000 + granLo - preSkip);
            if (totalFrames > 0) {
              return Math.ceil(totalFrames * channels * scaleForRate(sampleRate));
            }
          }
        }
      }
    }
  } else if (ab.byteLength >= 36 && fourcc(4) === 'ftyp') {
    // ISO BMFF / MP4 / M4A (AAC, ALAC, Opus, FLAC, LPCM in .m4a / .mp4 container)
    const AUDIO_SAMPLE_ENTRIES = new Set([
      'mp4a', 'alac', 'Opus', 'fLaC', 'lpcm', 'sowt', 'twos',
      'fl32', 'fl64', 'in24', 'in32', 'ulaw', 'alaw', 'ac-3', 'ec-3',
    ]);
    const readBoxHeader = (pos: number, end: number): { type: string; body: number; next: number } | null => {
      if (pos + 8 > end) return null;
      const size32 = view.getUint32(pos, false);
      const type = fourcc(pos + 4);
      let hdr = 8;
      let total = size32;
      if (size32 === 1) {
        if (pos + 16 > end) return null;
        total = view.getUint32(pos + 8, false) * 0x100000000 + view.getUint32(pos + 12, false);
        hdr = 16;
      } else if (size32 === 0) {
        total = end - pos;
      }
      if (!Number.isFinite(total) || total < hdr || pos + total > end) return null;
      return { type, body: pos + hdr, next: pos + total };
    };

    let mvhdTimescale = 0;
    let mvhdDuration = 0;
    let moofTotalTicks = 0;
    let moofDefaultSampleDur = 1024;
    const audioTracks: Array<{ ch: number; fileRate: number; mdhdTimescale: number; mdhdTicks: number }> = [];

    let topPos = 0;
    while (topPos + 8 <= ab.byteLength) {
      const box = readBoxHeader(topPos, ab.byteLength);
      if (!box) break;
      if (box.type === 'moov') {
        let moovPos = box.body;
        while (moovPos + 8 <= box.next) {
          const cb = readBoxHeader(moovPos, box.next);
          if (!cb) break;
          if (cb.type === 'mvhd') {
            const ver = view.getUint8(cb.body);
            if (ver === 1 && cb.body + 32 <= cb.next) {
              mvhdTimescale = view.getUint32(cb.body + 20, false);
              mvhdDuration = view.getUint32(cb.body + 24, false) * 0x100000000 + view.getUint32(cb.body + 28, false);
            } else if (ver === 0 && cb.body + 20 <= cb.next) {
              mvhdTimescale = view.getUint32(cb.body + 12, false);
              mvhdDuration = view.getUint32(cb.body + 16, false);
            }
          } else if (cb.type === 'mvex') {
            let mvPos = cb.body;
            while (mvPos + 8 <= cb.next) {
              const mb = readBoxHeader(mvPos, cb.next);
              if (!mb) break;
              if (mb.type === 'trex' && mb.body + 20 <= mb.next) {
                const defDur = view.getUint32(mb.body + 12, false);
                if (defDur > 0) moofDefaultSampleDur = defDur;
              }
              mvPos = mb.next;
            }
          } else if (cb.type === 'trak') {
            let isAudioTrack = false;
            let mdhdTimescale = 0;
            let mdhdDuration = 0;
            let stsdChannels = 0;
            let stsdSampleRate = 0;
            let sttsDurationTicks = 0;

            let trakPos = cb.body;
            while (trakPos + 8 <= cb.next) {
              const tb = readBoxHeader(trakPos, cb.next);
              if (!tb) break;
              if (tb.type === 'mdia') {
                let mdiaPos = tb.body;
                while (mdiaPos + 8 <= tb.next) {
                  const mb = readBoxHeader(mdiaPos, tb.next);
                  if (!mb) break;
                  if (mb.type === 'mdhd') {
                    const ver = view.getUint8(mb.body);
                    if (ver === 1 && mb.body + 32 <= mb.next) {
                      mdhdTimescale = view.getUint32(mb.body + 20, false);
                      mdhdDuration = view.getUint32(mb.body + 24, false) * 0x100000000 + view.getUint32(mb.body + 28, false);
                    } else if (ver === 0 && mb.body + 20 <= mb.next) {
                      mdhdTimescale = view.getUint32(mb.body + 12, false);
                      mdhdDuration = view.getUint32(mb.body + 16, false);
                    }
                  } else if (mb.type === 'hdlr' && mb.body + 12 <= mb.next) {
                    if (fourcc(mb.body + 8) === 'soun') isAudioTrack = true;
                  } else if (mb.type === 'minf') {
                    let minfPos = mb.body;
                    while (minfPos + 8 <= mb.next) {
                      const fb = readBoxHeader(minfPos, mb.next);
                      if (!fb) break;
                      if (fb.type === 'smhd') {
                        isAudioTrack = true;
                      } else if (fb.type === 'stbl') {
                        let stblPos = fb.body;
                        while (stblPos + 8 <= fb.next) {
                          const sb = readBoxHeader(stblPos, fb.next);
                          if (!sb) break;
                          if (sb.type === 'stsd' && sb.body + 8 <= sb.next) {
                            const entryCount = view.getUint32(sb.body + 4, false);
                            if (entryCount >= 1) {
                              const ent = readBoxHeader(sb.body + 8, sb.next);
                              if (ent && AUDIO_SAMPLE_ENTRIES.has(ent.type)) {
                                isAudioTrack = true;
                                if (ent.body + 28 <= ent.next) {
                                  const qtVer = view.getUint16(ent.body + 8, false);
                                  if (qtVer === 2 && ent.body + 40 <= ent.next) {
                                    stsdSampleRate = view.getFloat64(ent.body + 28, false);
                                    stsdChannels = view.getUint32(ent.body + 36, false);
                                  } else {
                                    stsdChannels = view.getUint16(ent.body + 16, false);
                                    stsdSampleRate = view.getUint32(ent.body + 24, false) >>> 16;
                                  }
                                  const childStart = ent.body + (qtVer === 2 ? 64 : qtVer === 1 ? 44 : 28);
                                  let cp = childStart;
                                  while (cp + 8 <= ent.next) {
                                    const acb = readBoxHeader(cp, ent.next);
                                    if (!acb) break;
                                    if (acb.type === 'alac' && acb.body + 28 <= acb.next) {
                                      const alacCh = view.getUint8(acb.body + 13);
                                      const alacSr = view.getUint32(acb.body + 24, false);
                                      if (alacCh > stsdChannels) stsdChannels = alacCh;
                                      if (alacSr > 0) stsdSampleRate = alacSr;
                                    }
                                    cp = acb.next;
                                  }
                                }
                              }
                            }
                          } else if (sb.type === 'stts' && sb.body + 8 <= sb.next) {
                            const count = view.getUint32(sb.body + 4, false);
                            const maxEntries = Math.min(count, Math.floor((sb.next - (sb.body + 8)) / 8));
                            let ep = sb.body + 8;
                            for (let k = 0; k < maxEntries; k++, ep += 8) {
                              const sc = view.getUint32(ep, false);
                              const sd = view.getUint32(ep + 4, false);
                              sttsDurationTicks += sc * sd;
                            }
                          }
                          stblPos = sb.next;
                        }
                      }
                      minfPos = fb.next;
                    }
                  }
                  mdiaPos = mb.next;
                }
              }
              trakPos = tb.next;
            }

            if (isAudioTrack) {
              const ch = Math.max(1, Math.min(32, stsdChannels || 2));
              const fileRate = stsdSampleRate > 0 ? stsdSampleRate : (mdhdTimescale > 0 ? mdhdTimescale : 48_000);
              audioTracks.push({
                ch,
                fileRate,
                mdhdTimescale,
                mdhdTicks: Math.max(mdhdDuration, sttsDurationTicks),
              });
            }
          }
          moovPos = cb.next;
        }
      } else if (box.type === 'moof') {
        let moofPos = box.body;
        while (moofPos + 8 <= box.next) {
          const tb = readBoxHeader(moofPos, box.next);
          if (!tb) break;
          if (tb.type === 'traf') {
            let trafDefaultDur = moofDefaultSampleDur;
            let trafPos = tb.body;
            while (trafPos + 8 <= tb.next) {
              const rb = readBoxHeader(trafPos, tb.next);
              if (!rb) break;
              if (rb.type === 'tfhd' && rb.body + 8 <= rb.next) {
                const flags = (view.getUint8(rb.body + 1) << 16) | (view.getUint8(rb.body + 2) << 8) | view.getUint8(rb.body + 3);
                let off = rb.body + 8;
                if (flags & 0x000001) off += 8;
                if (flags & 0x000002) off += 4;
                if ((flags & 0x000008) && off + 4 <= rb.next) trafDefaultDur = view.getUint32(off, false);
              } else if (rb.type === 'trun' && rb.body + 8 <= rb.next) {
                const flags = (view.getUint8(rb.body + 1) << 16) | (view.getUint8(rb.body + 2) << 8) | view.getUint8(rb.body + 3);
                const sampleCount = view.getUint32(rb.body + 4, false);
                if (flags & 0x000100) {
                  let off = rb.body + 8 + ((flags & 0x000001) ? 4 : 0) + ((flags & 0x000004) ? 4 : 0);
                  const stride = 4 + ((flags & 0x000200) ? 4 : 0) + ((flags & 0x000400) ? 4 : 0) + ((flags & 0x000800) ? 4 : 0);
                  const maxN = Math.min(sampleCount, Math.floor(Math.max(0, rb.next - off) / stride));
                  for (let k = 0; k < maxN; k++, off += stride) {
                    moofTotalTicks += view.getUint32(off, false);
                  }
                } else {
                  moofTotalTicks += sampleCount * trafDefaultDur;
                }
              }
              trafPos = rb.next;
            }
          }
          moofPos = tb.next;
        }
      }
      topPos = box.next;
    }

    let bestAudioFrames = 0;
    const mvhdSec = mvhdTimescale > 0 ? mvhdDuration / mvhdTimescale : 0;
    for (const tr of audioTracks) {
      const ts = tr.mdhdTimescale > 0 ? tr.mdhdTimescale : tr.fileRate;
      const mdhdSec = ts > 0 ? tr.mdhdTicks / ts : 0;
      const moofSec = ts > 0 ? moofTotalTicks / ts : 0;
      const durSec = Math.max(mdhdSec, mvhdSec, moofSec);
      if (durSec > 0 && Number.isFinite(durSec)) {
        const estFrames = Math.ceil(durSec * tr.fileRate * tr.ch * scaleForRate(tr.fileRate));
        if (estFrames > bestAudioFrames) bestAudioFrames = estFrames;
      }
    }
    if (bestAudioFrames > 0) {
      return bestAudioFrames;
    }
  } else {
    // MP3 (optional ID3v2 header(s) followed by MPEG-1 / MPEG-2 / MPEG-2.5 Layer I/II/III frames)
    let pos = 0;
    while (
      pos + 10 <= ab.byteLength
      && view.getUint8(pos) === 0x49
      && view.getUint8(pos + 1) === 0x44
      && view.getUint8(pos + 2) === 0x33
    ) {
      const flags = view.getUint8(pos + 5);
      const tagSize =
        ((view.getUint8(pos + 6) & 0x7f) << 21)
        | ((view.getUint8(pos + 7) & 0x7f) << 14)
        | ((view.getUint8(pos + 8) & 0x7f) << 7)
        | (view.getUint8(pos + 9) & 0x7f);
      pos += 10 + tagSize + ((flags & 0x10) !== 0 ? 10 : 0);
    }
    const MP3_SR: Readonly<Record<number, readonly [number, number, number]>> = {
      3: [44_100, 48_000, 32_000], // MPEG-1
      2: [22_050, 24_000, 16_000], // MPEG-2
      0: [11_025, 12_000, 8_000],  // MPEG-2.5
    };
    const BR_MPEG1_L1 = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448];
    const BR_MPEG1_L2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
    const BR_MPEG1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    const BR_MPEG2_L1 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256];
    const BR_MPEG2_L23 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

    const parseMpegHeader = (off: number) => {
      if (off + 4 > ab.byteLength) return null;
      const b0 = view.getUint8(off);
      const b1 = view.getUint8(off + 1);
      if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
      const ver = (b1 >> 3) & 0x03;
      const layer = (b1 >> 1) & 0x03;
      if (ver === 1 || layer === 0) return null;
      const b2 = view.getUint8(off + 2);
      const brIdx = (b2 >> 4) & 0x0f;
      const srIdx = (b2 >> 2) & 0x03;
      const pad = (b2 >> 1) & 0x01;
      if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
      const sampleRate = MP3_SR[ver][srIdx];
      const kbps = ver === 3
        ? (layer === 3 ? BR_MPEG1_L1[brIdx] : layer === 2 ? BR_MPEG1_L2[brIdx] : BR_MPEG1_L3[brIdx])
        : (layer === 3 ? BR_MPEG2_L1[brIdx] : BR_MPEG2_L23[brIdx]);
      if (!kbps || !sampleRate) return null;
      const b3 = view.getUint8(off + 3);
      const channels = ((b3 >> 6) & 0x03) === 3 ? 1 : 2;
      let samplesPerFrame: number;
      let frameBytes: number;
      if (layer === 3) {
        samplesPerFrame = 384;
        frameBytes = (Math.floor((12_000 * kbps) / sampleRate) + pad) * 4;
      } else if (layer === 2) {
        samplesPerFrame = 1152;
        frameBytes = Math.floor((144_000 * kbps) / sampleRate) + pad;
      } else {
        samplesPerFrame = ver === 3 ? 1152 : 576;
        const coeff = ver === 3 ? 144_000 : 72_000;
        frameBytes = Math.floor((coeff * kbps) / sampleRate) + pad;
      }
      if (frameBytes < 4) return null;
      return { ver, layer, sampleRate, channels, samplesPerFrame, frameBytes };
    };

    const searchLimit = Math.min(ab.byteLength - 4, pos + 4096);
    let firstHdr: ReturnType<typeof parseMpegHeader> = null;
    let firstOff = -1;
    for (let s = pos; s <= searchLimit; s++) {
      const h = parseMpegHeader(s);
      if (!h) continue;
      // Confirm next frame sync (or EOF) to avoid false sync words in padding
      const nextOff = s + h.frameBytes;
      if (nextOff + 4 > ab.byteLength || parseMpegHeader(nextOff) !== null) {
        firstHdr = h;
        firstOff = s;
        break;
      }
    }

    if (firstHdr && firstOff >= 0) {
      const scale = scaleForRate(firstHdr.sampleRate);
      // 1) Check VBR Xing / Info / VBRI total-frame headers inside the first frame
      if (firstHdr.layer === 1) {
        const sideLen = firstHdr.ver === 3
          ? (firstHdr.channels === 1 ? 17 : 32)
          : (firstHdr.channels === 1 ? 9 : 17);
        const xingOff = firstOff + 4 + sideLen;
        if (xingOff + 12 <= ab.byteLength) {
          const tag = fourcc(xingOff);
          if ((tag === 'Xing' || tag === 'Info') && (view.getUint32(xingOff + 4, false) & 1) !== 0) {
            const mpegFrames = view.getUint32(xingOff + 8, false);
            if (mpegFrames > 0) {
              return Math.ceil(mpegFrames * firstHdr.samplesPerFrame * firstHdr.channels * scale);
            }
          }
        }
        const vbriOff = firstOff + 4 + 32;
        if (vbriOff + 18 <= ab.byteLength && fourcc(vbriOff) === 'VBRI') {
          const mpegFrames = view.getUint32(vbriOff + 14, false);
          if (mpegFrames > 0) {
            return Math.ceil(mpegFrames * firstHdr.samplesPerFrame * firstHdr.channels * scale);
          }
        }
      }
      // 2) Exact frame-header jump walk (handles both CBR and headerless VBR in < 1 ms for 32 MiB)
      let cur = firstOff;
      let totalSampleFrames = 0;
      let walkedBytes = 0;
      let maxCh = firstHdr.channels;
      let audioEnd = ab.byteLength;
      if (
        audioEnd >= 128
        && view.getUint8(audioEnd - 128) === 0x54
        && view.getUint8(audioEnd - 127) === 0x41
        && view.getUint8(audioEnd - 126) === 0x47
      ) {
        audioEnd -= 128; // Strip trailing ID3v1 tag
      }
      while (cur + 4 <= audioEnd) {
        const h = parseMpegHeader(cur);
        if (!h) break;
        totalSampleFrames += h.samplesPerFrame;
        walkedBytes += h.frameBytes;
        if (h.channels > maxCh) maxCh = h.channels;
        cur += h.frameBytes;
      }
      if (totalSampleFrames > 0 && walkedBytes > 0) {
        const remaining = Math.max(0, audioEnd - cur);
        const extrapolated = remaining > 64
          ? totalSampleFrames + Math.ceil((remaining / walkedBytes) * totalSampleFrames)
          : totalSampleFrames;
        return Math.ceil(extrapolated * maxCh * scale);
      }
    }
  }
  return null;
}

/**
 * Scrub non-finite (`NaN` / `±Infinity`) and extreme (`|x| > 4`) sample values
 * in-place so a single corrupt float32 WAV sample can never poison Web Audio's
 * stateful IIR biquad filters, delay feedback loop, convolver, or compressor.
 */
export function sanitizeAudioBufferSamples(buf: AudioBuffer): AudioBuffer {
  const numCh = Math.max(0, buf.numberOfChannels | 0);
  for (let c = 0; c < numCh; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i];
      if (!Number.isFinite(v)) ch[i] = 0;
      else if (v > 4) ch[i] = 4;
      else if (v < -4) ch[i] = -4;
    }
  }
  return buf;
}

/** Load an uploaded local `.sfz` + accompanying audio files as a playable LoadedZoneInstrument. */
export async function loadLocalSfzFiles(ctx: BaseAudioContext, files: FileList | File[]): Promise<{ name: string; instrument: LoadedZoneInstrument; zoneCount: number }> {
  const list = [...files];
  const sfz = list.find((f) => /\.sfz$/i.test(f.name));
  if (!sfz) throw new Error('Select a folder containing an .sfz file and its audio samples.');
  if (sfz.size > MAX_SFZ_BYTES) throw new Error('SFZ file exceeds the 2 MiB size limit.');
  const regions = parseSfzText(await sfz.text()).filter((r) => r.trigger === 'attack');
  if (regions.length === 0) throw new Error('No playable <region> entries found in SFZ file.');

  const byRel = new Map<string, File>();
  for (const f of list) {
    const rel = (f.webkitRelativePath || f.name).replace(/\\/g, '/').toLowerCase();
    byRel.set(rel, f);
    const parts = rel.split('/');
    for (let s = 1; s < parts.length; s++) {
      const suffix = parts.slice(s).join('/');
      if (!byRel.has(suffix)) byRel.set(suffix, f);
    }
    byRel.set(f.name.toLowerCase(), f);
  }
  const decodedCache = new Map<File, AudioBuffer>();
  let cumulativeFrames = 0;
  let cumulativeRawBytes = 0;
  const zones: DecodedZone[] = [];
  for (const r of regions.slice(0, 96)) {
    const want = r.sample.toLowerCase();
    const base = want.split('/').pop() ?? want;
    const match = byRel.get(want) ?? byRel.get(base);
    if (!match) continue;
    if (match.size > MAX_LOCAL_SFZ_SAMPLE_BYTES) {
      throw new Error(`SFZ sample "${match.name}" exceeds the ${Math.round(MAX_LOCAL_SFZ_SAMPLE_BYTES / (1024 * 1024))} MiB per-file limit.`);
    }
    let buf = decodedCache.get(match);
    if (!buf) {
      if (cumulativeRawBytes + match.size > MAX_LOCAL_SFZ_TOTAL_RAW_BYTES) {
        throw new Error('SFZ instrument exceeds the maximum decoded PCM memory budget.');
      }
      const rawAb = await match.arrayBuffer();
      const preEstFrames = estimateAudioContainerChannelFrames(rawAb, ctx.sampleRate || 48_000);
      if (preEstFrames !== null && cumulativeFrames + preEstFrames > MAX_LOCAL_SFZ_TOTAL_FRAMES) {
        throw new Error('SFZ instrument exceeds the maximum decoded PCM memory budget.');
      }
      try {
        buf = sanitizeAudioBufferSamples(await ctx.decodeAudioData(rawAb));
      } catch (err) {
        console.warn(`[sfz-loader] Skipping undecodable sample "${match.name}":`, err);
        continue;
      }
      const nextFrames = buf.length * Math.max(1, buf.numberOfChannels);
      if (cumulativeFrames + nextFrames > MAX_LOCAL_SFZ_TOTAL_FRAMES) {
        throw new Error('SFZ instrument exceeds the maximum decoded PCM memory budget.');
      }
      cumulativeFrames += nextFrames;
      cumulativeRawBytes += rawAb.byteLength;
      decodedCache.set(match, buf);
    }
    const loopStart = finiteClamp(r.loopStart, 0, buf.length, 0);
    const loopEnd = finiteClamp(r.loopEnd, 0, buf.length, 0);
    zones.push({
      buffer: buf,
      rootHz: midiToHz(r.pitchKeycenter + finiteClamp(r.tuneCents, -2400, 2400, 0) / 100),
      loKey: Math.round(finiteClamp(r.lokey, 0, 127, 0)),
      hiKey: Math.round(finiteClamp(r.hikey, 0, 127, 127)),
      loVel: Math.round(finiteClamp(r.lovel, 0, 127, 0)),
      hiVel: Math.round(finiteClamp(r.hivel, 0, 127, 127)),
      seqLen: Math.round(finiteClamp(r.seqLength, 1, 64, 1)),
      seqPos: Math.round(finiteClamp(r.seqPosition, 1, 64, 1)),
      gain: Math.pow(10, finiteClamp(r.volumeDb, -96, 24, 0) / 20),
      loop: r.loopMode === 'loop_continuous' && loopEnd > loopStart,
      loopStartSec: loopStart / buf.sampleRate,
      loopEndSec: loopEnd / buf.sampleRate,
      attack: finiteClamp(r.attack, 0.002, 10, 0.004),
      release: finiteClamp(r.release, 0.015, 20, 0.2),
    });
  }
  if (zones.length === 0) throw new Error('Could not match any sample audio files referenced by the .sfz script.');
  const name = sfz.name.replace(/\.sfz$/i, '').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase();
  return { name: `sfz-${name}`, instrument: new LoadedZoneInstrument(ctx, `sfz-${name}`, zones), zoneCount: zones.length };
}

// ---- Optional Remote Cloudflare R2 Studio Sample Packs ----

const SAMPLES_CDN_STORAGE = 'rmt:v3:samplesCdnUrl';
const SAMPLES_CACHE_NAME = 'rmt-v3-sample-packs';

export interface RemotePackZone {
  sample: string;
  rootMidi: number;
  tuneCents?: number;
  loKey?: number;
  hiKey?: number;
  loVel?: number;
  hiVel?: number;
  seqLen?: number;
  seqPos?: number;
  volumeDb?: number;
  loop?: boolean;
  loopStart?: number;
  loopEnd?: number;
  attack?: number;
  release?: number;
}

export interface RemotePackManifest {
  id: string;
  name: string;
  version?: number;
  license?: string;
  zones: RemotePackZone[];
}

export interface RemotePackProgress {
  stage: 'manifest' | 'downloading' | 'decoding';
  loaded: number;
  total: number;
}

function normalizeCdnBaseUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function getSamplesCdnBaseUrl(): string | null {
  try {
    const override = normalizeCdnBaseUrl(localStorage.getItem(SAMPLES_CDN_STORAGE));
    if (override) return override;
  } catch {}
  const envUrl = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_SAMPLES_CDN_URL;
  return normalizeCdnBaseUrl(envUrl);
}

export function setSamplesCdnBaseUrl(url: string | null): void {
  try {
    if (!url || !url.trim()) {
      localStorage.removeItem(SAMPLES_CDN_STORAGE);
      return;
    }
    const safe = normalizeCdnBaseUrl(url);
    if (safe) localStorage.setItem(SAMPLES_CDN_STORAGE, safe);
  } catch {}
}

function resolveSameOriginAssetUrl(baseUrl: string, relPath: string): string {
  if (!isSafeRelativeAssetPath(relPath)) {
    throw new Error(`Rejected unsafe sample asset path: "${relPath}".`);
  }
  const base = new URL(`${baseUrl.replace(/\/+$/, '')}/`);
  const resolved = new URL(relPath, base);
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname)) {
    throw new Error(`Blocked off-origin sample asset URL for "${relPath}".`);
  }
  return resolved.toString();
}

async function readResponseBytesBounded(resp: Response, maxBytes: number): Promise<ArrayBuffer> {
  const lenHeader = resp.headers.get('Content-Length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`Remote sample asset exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB size limit.`);
    }
  }
  if (!resp.body) {
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new Error(`Remote sample asset exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB size limit.`);
    }
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error(`Remote sample asset exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB size limit.`);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

async function fetchCachedBytes(url: string, expectedOrigin: string, maxBytes: number): Promise<ArrayBuffer> {
  let cache: Cache | null = null;
  try {
    if (typeof caches !== 'undefined') cache = await caches.open(SAMPLES_CACHE_NAME);
  } catch {}
  if (cache) {
    const hit = await cache.match(url);
    if (hit && hit.ok) return readResponseBytesBounded(hit, maxBytes);
  }
  const resp = await fetch(url, { mode: 'cors', redirect: 'error' });
  if (resp.url) {
    const finalOrigin = new URL(resp.url).origin;
    if (finalOrigin !== expectedOrigin) {
      throw new Error('Blocked cross-origin redirect while loading remote sample pack.');
    }
  }
  if (!resp.ok) {
    throw new Error(resp.status === 404
      ? `Pack resource not found (404) at ${url}. Upload it with scripts/upload-sample-pack.mjs.`
      : `Failed to fetch pack asset (${resp.status}).`);
  }
  const buf = await readResponseBytesBounded(resp, maxBytes);
  if (cache) {
    try {
      const contentType = resp.headers.get('Content-Type') ?? 'application/octet-stream';
      await cache.put(url, new Response(buf.slice(0), { status: 200, headers: { 'Content-Type': contentType } }));
    } catch {}
  }
  return buf;
}

/** Lazy-fetch, cache, validate, and decode a remote R2 Studio Sample Pack manifest. */
export async function loadRemoteStudioPack(
  ctx: BaseAudioContext,
  pack: StudioPackDescriptor,
  onProgress?: (progress: RemotePackProgress) => void,
): Promise<{ name: string; instrument: LoadedZoneInstrument; zoneCount: number }> {
  const baseUrl = getSamplesCdnBaseUrl();
  if (!baseUrl) {
    throw new Error('Sample CDN URL is not configured. Set VITE_SAMPLES_CDN_URL or paste your public R2 URL above.');
  }
  const expectedOrigin = new URL(baseUrl).origin;
  const manifestUrl = resolveSameOriginAssetUrl(baseUrl, pack.manifestPath);
  const manifestDir = manifestUrl.slice(0, manifestUrl.lastIndexOf('/') + 1);

  onProgress?.({ stage: 'manifest', loaded: 0, total: 1 });
  const mBytes = await fetchCachedBytes(manifestUrl, expectedOrigin, MAX_MANIFEST_BYTES);
  const manifest = JSON.parse(new TextDecoder().decode(mBytes)) as Partial<RemotePackManifest>;
  if (!manifest || !Array.isArray(manifest.zones) || manifest.zones.length === 0) {
    throw new Error(`Manifest for "${pack.name}" contains no playable sample zones.`);
  }

  const rawZones = manifest.zones.slice(0, 96);
  const uniqueUrls: string[] = [];
  const zoneUrlMap = new Map<RemotePackZone, string>();
  for (const z of rawZones) {
    if (!z || typeof z.sample !== 'string' || typeof z.rootMidi !== 'number' || !Number.isFinite(z.rootMidi)) continue;
    const assetUrl = resolveSameOriginAssetUrl(manifestDir, z.sample);
    zoneUrlMap.set(z, assetUrl);
    if (!uniqueUrls.includes(assetUrl)) uniqueUrls.push(assetUrl);
  }
  if (uniqueUrls.length === 0) {
    throw new Error(`Manifest for "${pack.name}" has no valid zone definitions.`);
  }

  const decodedCache = new Map<string, AudioBuffer>();
  let remoteCumulativeFrames = 0;
  for (let i = 0; i < uniqueUrls.length; i++) {
    const assetUrl = uniqueUrls[i];
    onProgress?.({ stage: 'downloading', loaded: i, total: uniqueUrls.length });
    const bytes = await fetchCachedBytes(assetUrl, expectedOrigin, MAX_ASSET_BYTES);
    const preEstFrames = estimateAudioContainerChannelFrames(bytes, ctx.sampleRate || 48_000);
    if (preEstFrames !== null && remoteCumulativeFrames + preEstFrames > MAX_REMOTE_PACK_TOTAL_FRAMES) {
      throw new Error(`Sample pack "${pack.name}" exceeds the maximum decoded PCM memory budget.`);
    }
    onProgress?.({ stage: 'decoding', loaded: i + 1, total: uniqueUrls.length });
    const decoded = sanitizeAudioBufferSamples(await ctx.decodeAudioData(bytes));
    const nextFrames = decoded.length * Math.max(1, decoded.numberOfChannels);
    if (remoteCumulativeFrames + nextFrames > MAX_REMOTE_PACK_TOTAL_FRAMES) {
      throw new Error(`Sample pack "${pack.name}" exceeds the maximum decoded PCM memory budget.`);
    }
    remoteCumulativeFrames += nextFrames;
    decodedCache.set(assetUrl, decoded);
  }

  const zones: DecodedZone[] = [];
  for (const [z, assetUrl] of zoneUrlMap.entries()) {
    const buf = decodedCache.get(assetUrl);
    if (!buf) continue;
    const rootMidi = Math.round(finiteClamp(z.rootMidi, 0, 127, 60));
    const tuneCents = finiteClamp(z.tuneCents, -2400, 2400, 0);
    const loKey = Math.round(finiteClamp(z.loKey, 0, 127, 0));
    const hiKey = Math.max(loKey, Math.round(finiteClamp(z.hiKey, 0, 127, 127)));
    const loVel = Math.round(finiteClamp(z.loVel, 0, 127, 0));
    const hiVel = Math.max(loVel, Math.round(finiteClamp(z.hiVel, 0, 127, 127)));
    const loopStart = finiteClamp(z.loopStart, 0, buf.length, 0);
    const loopEnd = finiteClamp(z.loopEnd, 0, buf.length, 0);
    zones.push({
      buffer: buf,
      rootHz: midiToHz(rootMidi + tuneCents / 100),
      loKey,
      hiKey,
      loVel,
      hiVel,
      seqLen: Math.round(finiteClamp(z.seqLen, 1, 64, 1)),
      seqPos: Math.round(finiteClamp(z.seqPos, 1, 64, 1)),
      gain: Math.pow(10, finiteClamp(z.volumeDb, -96, 24, 0) / 20),
      loop: Boolean(z.loop && loopEnd > loopStart),
      loopStartSec: loopStart / buf.sampleRate,
      loopEndSec: loopEnd / buf.sampleRate,
      attack: finiteClamp(z.attack, 0.002, 10, 0.004),
      release: finiteClamp(z.release, 0.015, 20, 0.22),
    });
  }
  if (zones.length === 0) throw new Error(`No decodable sample zones found in "${pack.name}".`);
  const safeId = pack.id.replace(/[^a-z0-9_-]+/gi, '-').toLowerCase();
  const name = `pack-${safeId}`;
  return { name, instrument: new LoadedZoneInstrument(ctx, name, zones), zoneCount: zones.length };
}
