/**
 * Live Web MIDI API hardware input manager with optional real-time pure-JI
 * chord snap relative to the lowest currently held key (5-limit / 7-limit).
 */
import { audioEngine } from '../player/audio-engine.ts';
import type { Voice } from '../instruments/instrument-manager.ts';
import { settingsStore } from '../settings/settings-store.ts';

const JI_5: readonly number[] = [1, 16/15, 9/8, 6/5, 5/4, 4/3, 45/32, 3/2, 8/5, 5/3, 16/9, 15/8];
const JI_7: readonly number[] = [1, 16/15, 9/8, 6/5, 5/4, 4/3, 7/5, 3/2, 8/5, 5/3, 7/4, 15/8];

let midiAccess: MIDIAccess | null = null;
let tuningMode: '12-tet' | 'ji-5' | 'ji-7' = 'ji-5';
const held = new Map<number, { voice: Voice; gain: GainNode }>();

export function setWebMidiTuningMode(mode: '12-tet' | 'ji-5' | 'ji-7'): void {
  tuningMode = mode;
}

export function getWebMidiTuningMode() {
  return tuningMode;
}

function keyToFrequency(key: number): number {
  const ref = 440 * Math.pow(2, (key - 69) / 12);
  if (tuningMode === '12-tet' || held.size === 0) return ref;
  const lowestKey = Math.min(key, ...held.keys());
  if (key === lowestKey) return ref;
  const baseHz = 440 * Math.pow(2, (lowestKey - 69) / 12);
  const diff = key - lowestKey;
  const oct = Math.floor(diff / 12);
  const pc = ((diff % 12) + 12) % 12;
  const table = tuningMode === 'ji-7' ? JI_7 : JI_5;
  return baseHz * table[pc] * Math.pow(2, oct);
}

function handleMessage(ev: MIDIMessageEvent): void {
  const d = ev.data;
  if (!d || d.length < 2) return;
  const hi = d[0] & 0xF0;
  const key = d[1];
  const vel = d[2] ?? 0;
  const { audioContext, instrumentManager, generalVolumeGainNode } = audioEngine.nodes();

  if (hi === 0x90 && vel > 0) {
    if (audioContext.state === 'suspended') void audioContext.resume();
    stopKey(key);
    const inst = settingsStore.get('audio')?.defaultInstrument || 'piano';
    const hz = keyToFrequency(key);
    const voice = instrumentManager.createOscillator(inst, hz);
    const gain = audioContext.createGain();
    const peak = Math.max(0.05, Math.min(0.45, Math.pow(vel / 127, 1.5) * 0.42));
    const now = audioContext.currentTime;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(peak, now + 0.008);
    voice.connect(gain);
    gain.connect(generalVolumeGainNode);
    voice.start(now);
    held.set(key, { voice, gain });
  } else if (hi === 0x80 || (hi === 0x90 && vel === 0)) {
    stopKey(key);
  }
}

function stopKey(key: number): void {
  const entry = held.get(key);
  if (!entry) return;
  held.delete(key);
  try {
    const { audioContext } = audioEngine.nodes();
    const now = audioContext.currentTime;
    const g = entry.gain.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(Math.max(0.0001, g.value), now);
    g.exponentialRampToValueAtTime(0.0001, now + 0.14);
    entry.voice.stop(now + 0.16);
  } catch {}
}

export async function connectWebMidi(): Promise<{ inputNames: string[] }> {
  if (typeof navigator === 'undefined' || typeof navigator.requestMIDIAccess !== 'function') {
    throw new Error('Web MIDI API is not supported in this browser (try Chrome/Edge desktop).');
  }
  midiAccess = await navigator.requestMIDIAccess();
  const names: string[] = [];
  for (const input of midiAccess.inputs.values()) {
    input.onmidimessage = handleMessage;
    names.push(input.name || 'MIDI Device');
  }
  return { inputNames: names };
}
