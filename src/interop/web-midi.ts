/**
 * Live Web MIDI API hardware input manager with optional real-time pure-JI
 * chord snap relative to the lowest currently held key (5-limit / 7-limit).
 */
import { audioEngine } from '../player/audio-engine.ts';
import type { Voice } from '../instruments/instrument-manager.ts';
import { settingsStore } from '../settings/settings-store.ts';

const JI_5: readonly number[] = [1, 16/15, 9/8, 6/5, 5/4, 4/3, 45/32, 3/2, 8/5, 5/3, 16/9, 15/8];
const JI_7: readonly number[] = [1, 16/15, 9/8, 6/5, 5/4, 4/3, 7/5, 3/2, 8/5, 5/3, 7/4, 15/8];

interface HeldVoice {
  inputId: string;
  ch: number;
  key: number;
  voice: Voice;
  gain: GainNode;
}

let midiAccess: MIDIAccess | null = null;
let tuningMode: '12-tet' | 'ji-5' | 'ji-7' = 'ji-5';
const held = new Map<string, HeldVoice>();

export function setWebMidiTuningMode(mode: '12-tet' | 'ji-5' | 'ji-7'): void {
  tuningMode = mode;
}

export function getWebMidiTuningMode() {
  return tuningMode;
}

export function panicWebMidi(): void {
  for (const heldKey of [...held.keys()]) {
    stopKey(heldKey);
  }
}

function keyToFrequency(key: number): number {
  const ref = 440 * Math.pow(2, (key - 69) / 12);
  if (tuningMode === '12-tet' || held.size === 0) return ref;
  let lowestKey = key;
  for (const entry of held.values()) {
    if (entry.key < lowestKey) lowestKey = entry.key;
  }
  if (key === lowestKey) return ref;
  const baseHz = 440 * Math.pow(2, (lowestKey - 69) / 12);
  const diff = key - lowestKey;
  const oct = Math.floor(diff / 12);
  const pc = ((diff % 12) + 12) % 12;
  const table = tuningMode === 'ji-7' ? JI_7 : JI_5;
  return baseHz * table[pc] * Math.pow(2, oct);
}

function handleMessage(inputId: string, ev: MIDIMessageEvent): void {
  const d = ev.data;
  if (!d || d.length < 2) return;
  const hi = d[0] & 0xF0;
  const ch = d[0] & 0x0F;
  const key = d[1];
  const vel = d[2] ?? 0;

  if (hi === 0xB0 && (key === 120 || key === 123)) {
    // CC 120 (All Sound Off) / CC 123 (All Notes Off) per input & channel.
    for (const [heldKey, entry] of [...held.entries()]) {
      if (entry.inputId === inputId && entry.ch === ch) {
        stopKey(heldKey);
      }
    }
    return;
  }

  const heldKey = `${inputId}:${ch}:${key}`;
  if (hi === 0x90 && vel > 0) {
    const { audioContext, instrumentManager } = audioEngine.nodes();
    if (audioContext.state === 'suspended') void audioContext.resume();
    stopKey(heldKey);
    const inst = settingsStore.get('audio')?.defaultInstrument || 'piano';
    const hz = keyToFrequency(key);
    const voice = instrumentManager.createOscillator(inst, hz);
    const gain = audioContext.createGain();
    const peak = Math.max(0.05, Math.min(0.45, Math.pow(vel / 127, 1.5) * 0.42));
    const now = audioContext.currentTime;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(peak, now + 0.008);
    voice.connect(gain);
    gain.connect(audioEngine.graph.getBus(inst));
    voice.start(now);
    held.set(heldKey, { inputId, ch, key, voice, gain });
  } else if (hi === 0x80 || (hi === 0x90 && vel === 0)) {
    stopKey(heldKey);
  }
}

function stopKey(heldKey: string): void {
  const entry = held.get(heldKey);
  if (!entry) return;
  held.delete(heldKey);
  try {
    const { audioContext } = audioEngine.nodes();
    const now = audioContext.currentTime;
    const g = entry.gain.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(Math.max(0.0001, g.value), now);
    g.exponentialRampToValueAtTime(0.0001, now + 0.14);
    entry.voice.stop(now + 0.16);
  } catch {}
  setTimeout(() => {
    try { entry.gain.disconnect(); } catch {}
  }, 260);
}

function releaseInputVoices(inputId: string): void {
  for (const [heldKey, entry] of [...held.entries()]) {
    if (entry.inputId === inputId) {
      stopKey(heldKey);
    }
  }
}

function bindInput(input: MIDIInput): void {
  const inputId = input.id || input.name || 'default';
  input.onmidimessage = (ev) => handleMessage(inputId, ev);
  try {
    const { instrumentManager } = audioEngine.nodes();
    for (const name of ['piano', 'violin']) {
      const inst = instrumentManager.getInstrument(name) as { preloadCoreZones?: () => Promise<void> } | null;
      if (inst && typeof inst.preloadCoreZones === 'function') void inst.preloadCoreZones();
    }
  } catch {}
}

export async function connectWebMidi(): Promise<{ inputNames: string[] }> {
  if (typeof navigator === 'undefined' || typeof navigator.requestMIDIAccess !== 'function') {
    throw new Error('Web MIDI API is not supported in this browser (try Chrome/Edge desktop).');
  }
  const access = await navigator.requestMIDIAccess();
  if (midiAccess && midiAccess !== access) {
    midiAccess.onstatechange = null;
  }
  midiAccess = access;
  midiAccess.onstatechange = (ev: MIDIConnectionEvent) => {
    const port = ev.port;
    if (!port || port.type !== 'input') return;
    const input = port as MIDIInput;
    const inputId = input.id || input.name || 'default';
    if (input.state === 'connected') {
      bindInput(input);
    } else if (input.state === 'disconnected') {
      input.onmidimessage = null;
      releaseInputVoices(inputId);
    }
  };
  const names: string[] = [];
  for (const input of midiAccess.inputs.values()) {
    bindInput(input);
    names.push(input.name || 'MIDI Device');
  }
  return { inputNames: names };
}
