/**
 * Deterministic stereo RIFF WAVE encoder (16-bit TPDF-dithered PCM, 24-bit PCM,
 * and 32-bit IEEE float), RMS/LUFS loudness normalization with ceiling protection,
 * and seamless loop tail wrap-around.
 */

export type WavBitDepth = 16 | 24 | 32;

export function measureStereoStats(left: Float32Array, right: Float32Array): { peakDbfs: number; approxLufs: number } {
  const n = Math.min(left.length, right.length);
  if (n === 0) return { peakDbfs: -Infinity, approxLufs: -Infinity };
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const l = left[i];
    const r = right[i];
    const m = Math.max(Math.abs(l), Math.abs(r));
    if (m > peak) peak = m;
    sumSq += 0.5 * (l * l + r * r);
  }
  const rms = Math.sqrt(sumSq / n);
  return {
    peakDbfs: peak > 1e-12 ? 20 * Math.log10(peak) : -Infinity,
    approxLufs: rms > 1e-12 ? 20 * Math.log10(rms) - 0.691 : -Infinity,
  };
}

/** Normalize stereo buffers toward target unweighted RMS loudness while never exceeding ceilingDb. */
export function normalizeStereo(left: Float32Array, right: Float32Array, targetLufs = -14, ceilingDb = -1.0): number {
  if (!Number.isFinite(targetLufs) || !Number.isFinite(ceilingDb)) return 1;
  const stats = measureStereoStats(left, right);
  if (!Number.isFinite(stats.approxLufs) || !Number.isFinite(stats.peakDbfs)) return 1;
  const wantDb = targetLufs - stats.approxLufs;
  const maxDb = ceilingDb - stats.peakDbfs;
  const gainDb = Math.min(wantDb, maxDb, 18);
  const g = Math.pow(10, gainDb / 20);
  const ceil = Math.pow(10, ceilingDb / 20);
  if (!Number.isFinite(g) || !Number.isFinite(ceil)) return 1;
  const n = Math.min(left.length, right.length);
  for (let i = 0; i < n; i++) {
    left[i] = Math.max(-ceil, Math.min(ceil, left[i] * g));
    right[i] = Math.max(-ceil, Math.min(ceil, right[i] * g));
  }
  return g;
}

/** Fold release/reverb tail past `loopFrames` smoothly back onto the opening frames. */
export function wrapLoopTail(left: Float32Array, right: Float32Array, loopFrames: number): { left: Float32Array; right: Float32Array } {
  const total = Math.max(left.length, right.length);
  if (total === 0) return { left: new Float32Array(0), right: new Float32Array(0) };
  const rawLen = Number.isFinite(loopFrames) && loopFrames > 0 ? Math.floor(loopFrames) : total;
  const len = Math.max(1, Math.min(rawLen, total));
  const outL = new Float32Array(len);
  const outR = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    outL[i] = left[i] ?? 0;
    outR[i] = right[i] ?? 0;
  }
  for (let i = len; i < total; i++) {
    const dst = i % len;
    outL[dst] = Math.max(-0.999, Math.min(0.999, outL[dst] + (left[i] ?? 0)));
    outR[dst] = Math.max(-0.999, Math.min(0.999, outR[dst] + (right[i] ?? 0)));
  }
  return { left: outL, right: outR };
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

export function encodeStereoWav(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  bitDepth: WavBitDepth = 24,
): Uint8Array {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new RangeError(`Invalid WAV sampleRate: ${sampleRate} (expected finite integer in 1..1000000).`);
  }
  const sr = Math.round(Math.min(1_000_000, Math.max(1, sampleRate)));
  if (bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) {
    throw new RangeError(`Unsupported WAV bitDepth: ${String(bitDepth)} (expected 16, 24, or 32).`);
  }
  const frames = Math.min(left.length, right.length);
  const channels = 2;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const dataBytes = frames * blockAlign;
  const isFloat = bitDepth === 32;
  const headerBytes = isFloat ? 58 : 44;
  if ((isFloat ? 58 : 36) + dataBytes > 0xFFFFFFFF) {
    throw new RangeError('WAV audio data exceeds the 4 GiB RIFF size limit.');
  }
  const out = new Uint8Array(headerBytes + dataBytes);
  const view = new DataView(out.buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, headerBytes - 8 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, isFloat ? 18 : 16, true);
  view.setUint16(20, isFloat ? 3 : 1, true); // 3 = IEEE float, 1 = PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  let pos = 36;
  if (isFloat) {
    view.setUint16(pos, 0, true); // cbSize = 0
    pos += 2;
    writeAscii(view, pos, 'fact');
    view.setUint32(pos + 4, 4, true);
    view.setUint32(pos + 8, frames, true); // dwSampleLength
    pos += 12;
  }
  writeAscii(view, pos, 'data');
  view.setUint32(pos + 4, dataBytes, true);
  pos += 8;

  // Deterministic PRNG for clean TPDF dither at 16-bit.
  let seed = 0x243F6A88;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const writeSample = (raw: number) => {
    const clamped = Math.max(-1, Math.min(1, Number.isFinite(raw) ? raw : 0));
    if (bitDepth === 32) {
      view.setFloat32(pos, clamped, true);
      pos += 4;
    } else if (bitDepth === 24) {
      const s = Math.max(-8388608, Math.min(8388607, Math.round(clamped * 8388607)));
      out[pos] = s & 0xFF;
      out[pos + 1] = (s >> 8) & 0xFF;
      out[pos + 2] = (s >> 16) & 0xFF;
      pos += 3;
    } else {
      const dither = (nextRand() - nextRand()) / 32768;
      const s = Math.max(-32768, Math.min(32767, Math.round((clamped + dither) * 32767)));
      view.setInt16(pos, s, true);
      pos += 2;
    }
  };

  for (let i = 0; i < frames; i++) {
    writeSample(left[i]);
    writeSample(right[i]);
  }
  return out;
}
