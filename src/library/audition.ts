/**
 * Isolated click-free preview audition player for library items and the
 * MIDI import A/B wizard. Never disturbs the main workspace transport.
 */
import { Module } from '../module.ts';
import { isMeasureNote } from '../note.ts';
import type { InputScore } from '../model-types.ts';
import { audioEngine } from '../player/audio-engine.ts';
import { settingsStore } from '../settings/settings-store.ts';
import { checkScoreExactBudget, evaluateScoreInWorker } from './remote-client.ts';
import * as X from '../value/exact.ts';

interface ActiveVoiceHandle {
  stopNow: (at: number) => void;
}

let activeVoices: ActiveVoiceHandle[] = [];
let stopTimer: ReturnType<typeof setTimeout> | null = null;
let activeId: string | null = null;
let onStateChangeCb: ((id: string | null) => void) | null = null;

export function setAuditionListener(cb: ((id: string | null) => void) | null): void {
  onStateChangeCb = cb;
}

export function getAuditioningId(): string | null {
  return activeId;
}

export function stopAudition(): void {
  if (stopTimer !== null) {
    clearTimeout(stopTimer);
    stopTimer = null;
  }
  try {
    const { audioContext } = audioEngine.nodes();
    const now = audioContext.currentTime;
    for (const v of activeVoices) {
      try { v.stopNow(now); } catch {}
    }
  } catch {}
  activeVoices = [];
  if (activeId !== null) {
    activeId = null;
    try { onStateChangeCb?.(null); } catch {}
  }
}

export interface AuditionNote {
  startSec: number;
  durSec: number;
  freqHz: number;
  gain?: number;
  instrument?: string;
}

export async function auditionNotes(
  id: string,
  notes: readonly AuditionNote[],
  maxPreviewSec = 10,
): Promise<void> {
  if (activeId === id) {
    stopAudition();
    return;
  }
  stopAudition();
  if (notes.length === 0) return;

  const { audioContext, instrumentManager, generalVolumeGainNode } = audioEngine.nodes();
  if (audioContext.state === 'suspended') {
    await audioContext.resume();
  }
  const defaultInst = settingsStore.get('audio')?.defaultInstrument || 'piano';
  const sorted = [...notes]
    .filter((n) => Number.isFinite(n.freqHz) && n.freqHz >= 20 && n.freqHz <= 16000 && n.durSec > 0 && n.startSec < maxPreviewSec)
    .sort((a, b) => a.startSec - b.startSec)
    .slice(0, 160);
  if (sorted.length === 0) return;

  // Prepare sample zones for used instruments.
  const byInst = new Map<string, number[]>();
  for (const n of sorted) {
    const name = n.instrument || defaultInst;
    const arr = byInst.get(name) ?? [];
    arr.push(n.freqHz);
    byInst.set(name, arr);
  }
  await Promise.all([...byInst.entries()].map(async ([name, freqs]) => {
    const inst = instrumentManager.getInstrument(name);
    if (inst?.prepare) {
      try { await inst.prepare(freqs); } catch {}
    }
  }));

  const t0 = audioContext.currentTime + 0.03;
  const minStart = sorted[0].startSec;
  let maxEndRel = 0;
  const handles: ActiveVoiceHandle[] = [];

  for (const n of sorted) {
    const instName = n.instrument || defaultInst;
    const relStart = n.startSec - minStart;
    const dur = Math.min(n.durSec, Math.max(0.05, maxPreviewSec - relStart));
    const voice = instrumentManager.createOscillator(instName, n.freqHz);
    const gainNode = audioContext.createGain();
    const peak = Math.min(0.45, Math.max(0.03, (n.gain ?? 0.24)));
    voice.connect(gainNode);
    gainNode.connect(generalVolumeGainNode);
    instrumentManager.applyEnvelope(instName, gainNode, t0 + relStart, dur, peak, null, n.freqHz);
    const len = instrumentManager.voiceLength(instName, dur, null, n.freqHz);
    voice.start(t0 + relStart);
    voice.stop(t0 + relStart + len);
    maxEndRel = Math.max(maxEndRel, relStart + len);
    handles.push({
      stopNow(now: number) {
        const g = gainNode.gain;
        const cur = g.value;
        g.cancelScheduledValues(now);
        g.setValueAtTime(Math.max(0.0001, cur), now);
        g.linearRampToValueAtTime(0, now + 0.02);
        voice.stop(now + 0.03);
      },
    });
  }

  activeVoices = handles;
  activeId = id;
  try { onStateChangeCb?.(id); } catch {}
  stopTimer = setTimeout(() => {
    stopAudition();
  }, Math.ceil((maxEndRel + 0.1) * 1000));
}

/** Audition any InputScore anchored to `anchorHz`, playing a reference drone tone first for single intervals. */
export async function auditionScore(
  id: string,
  score: InputScore,
  anchorHz = 263,
  includeReferenceForInterval = true,
): Promise<void> {
  const clone: InputScore = {
    baseNote: {
      ...score.baseNote,
      startTime: '0',
      duration: '0.45',
      frequency: String(Math.max(40, Math.min(4000, Math.round(anchorHz * 1000) / 1000))),
    },
    notes: score.notes,
  };
  const budget = checkScoreExactBudget(clone);
  if (!budget.ok) {
    throw new Error(`Cannot audition unsafe module: ${budget.error}`);
  }
  let list: AuditionNote[] = [];
  const workerPromise = evaluateScoreInWorker({ mode: 'audition', score: clone });
  if (workerPromise) {
    const wRes = await workerPromise;
    if (!wRes.ok) {
      throw new Error(`Cannot audition unsafe module: ${wRes.error}`);
    }
    if (wRes.mode === 'audition') list = wRes.notes;
  } else {
    const prevInfo = console.info;
    console.info = () => {};
    let mod: Module;
    try {
      mod = await Module.loadFromJSON(clone);
      mod.evaluateModule();
    } finally {
      console.info = prevInfo;
    }
    for (const key of Object.keys(mod.notes)) {
      const nid = Number(key);
      if (nid === 0) continue;
      const note = mod.notes[nid];
      if (isMeasureNote(note) || !note.hasExpression('frequency') || !note.hasExpression('startTime') || !note.hasExpression('duration')) continue;
      const f = X.toNumber(note.getExactVariable('frequency'), NaN);
      const s = X.toNumber(note.getExactVariable('startTime'), NaN);
      const d = X.toNumber(note.getExactVariable('duration'), NaN);
      if (!Number.isFinite(f) || !Number.isFinite(s) || !Number.isFinite(d)) continue;
      list.push({
        startSec: s,
        durSec: d,
        freqHz: f,
        instrument: note.properties.instrument ?? undefined,
      });
    }
  }
  if (includeReferenceForInterval && list.length === 1) {
    const target = list[0];
    // Play anchor, then interval, then both together so beating/lock is immediately audible.
    await auditionNotes(id, [
      { startSec: 0, durSec: 0.42, freqHz: anchorHz, gain: 0.25 },
      { startSec: 0.44, durSec: 0.42, freqHz: target.freqHz, gain: 0.25 },
      { startSec: 0.90, durSec: 1.05, freqHz: anchorHz, gain: 0.22 },
      { startSec: 0.90, durSec: 1.05, freqHz: target.freqHz, gain: 0.22 },
    ]);
    return;
  }
  const polyGain = Math.min(0.28, 0.72 / Math.sqrt(Math.max(2, Math.min(12, list.length))));
  await auditionNotes(id, list.map((n) => ({ ...n, gain: polyGain })));
}
