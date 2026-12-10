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

/** Normalize stereo buffers toward target integrated loudness while never exceeding ceilingDb. */
export function normalizeStereo(left: Float32Array, right: Float32Array, targetLufs = -14, ceilingDb = -1.0): number {
  const stats = measureStereoStats(left, right);
  if (!Number.isFinite(stats.approxLufs) || !Number.isFinite(stats.peakDbfs)) return 1;
  const wantDb = targetLufs - stats.approxLufs;
  const maxDb = ceilingDb - stats.peakDbfs;
  const gainDb = Math.min(wantDb, maxDb, 18);
  const g = Math.pow(10, gainDb / 20);
  const ceil = Math.pow(10, ceilingDb / 20);
  for (let i = 0; i < left.length; i++) {
    left[i] = Math.max(-ceil, Math.min(ceil, left[i] * g));
    right[i] = Math.max(-ceil, Math.min(ceil, right[i] * g));
  }
  return g;
}

/** Fold release/reverb tail past `loopFrames` smoothly back onto the opening frames. */
export function wrapLoopTail(left: Float32Array, right: Float32Array, loopFrames: number): { left: Float32Array; right: Float32Array } {
  const len = Math.max(1, Math.min(loopFrames, left.length));
  const outL = left.slice(0, len);
  const outR = right.slice(0, len);
  for (let i = len; i < left.length; i++) {
    const dst = i % len;
    outL[dst] = Math.max(-0.999, Math.min(0.999, outL[dst] + left[i]));
    outR[dst] = Math.max(-0.999, Math.min(0.999, outR[dst] + right[i]));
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
  const frames = Math.min(left.length, right.length);
  const channels = 2;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const dataBytes = frames * blockAlign;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, bitDepth === 32 ? 3 : 1, true); // 3 = IEEE float, 1 = PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, Math.round(sampleRate), true);
  view.setUint32(28, Math.round(sampleRate) * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  // Deterministic PRNG for clean TPDF dither at 16-bit.
  let seed = 0x243F6A88;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let i = 0; i < frames; i++) {
    const pair = [left[i], right[i]];
    for (let c = 0; c < 2; c++) {
      const clamped = Math.max(-1, Math.min(1, Number.isFinite(pair[c]) ? pair[c] : 0));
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
    }
  }
  return out;
}
