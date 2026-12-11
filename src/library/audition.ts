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
let pendingId: string | null = null;
let auditionSeq = 0;
let activeAbort: AbortController | null = null;
let onStateChangeCb: ((id: string | null) => void) | null = null;

export function setAuditionListener(cb: ((id: string | null) => void) | null): void {
  onStateChangeCb = cb;
}

export function getAuditioningId(): string | null {
  return activeId;
}

export function stopAudition(): void {
  auditionSeq++;
  pendingId = null;
  if (activeAbort) {
    try { activeAbort.abort(); } catch {}
    activeAbort = null;
  }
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

async function startAuditionNotes(
  id: string,
  notes: readonly AuditionNote[],
  maxPreviewSec: number,
  seq: number,
): Promise<void> {
  if (notes.length === 0 || seq !== auditionSeq) return;

  const { audioContext, instrumentManager, generalVolumeGainNode } = audioEngine.nodes();
  if (audioContext.state === 'suspended') {
    await audioContext.resume();
    if (seq !== auditionSeq) return;
  }
  const safeMaxPreview = Number.isFinite(maxPreviewSec) ? Math.max(0.05, Math.min(60, maxPreviewSec)) : 10;
  const defaultInst = settingsStore.get('audio')?.defaultInstrument || 'piano';
  const finiteNotes = [...notes]
    .filter((n) => Number.isFinite(n.startSec) && Number.isFinite(n.durSec) && Number.isFinite(n.freqHz) && n.freqHz >= 20 && n.freqHz <= 16000 && n.durSec > 0)
    .sort((a, b) => a.startSec - b.startSec);
  if (finiteNotes.length === 0) return;
  const nonNeg = finiteNotes.filter((n) => n.startSec >= 0);
  const baseList = nonNeg.length > 0 ? nonNeg : finiteNotes;
  const minStart = baseList[0].startSec;
  const sorted = baseList
    .filter((n) => {
      const rel = n.startSec - minStart;
      return Number.isFinite(rel) && rel >= 0 && rel < safeMaxPreview;
    })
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
      if (seq !== auditionSeq) return;
    }
  }));
  if (seq !== auditionSeq) return;

  const t0 = audioContext.currentTime + 0.03;
  let maxEndRel = 0;
  const handles: ActiveVoiceHandle[] = [];

  for (const n of sorted) {
    const instName = n.instrument || defaultInst;
    const relStart = n.startSec - minStart;
    if (!Number.isFinite(relStart) || relStart < 0 || relStart >= safeMaxPreview) continue;
    const dur = Math.min(n.durSec, Math.max(0.05, safeMaxPreview - relStart));
    const voice = instrumentManager.createOscillator(instName, n.freqHz);
    const gainNode = audioContext.createGain();
    const peak = Math.min(0.45, Math.max(0.03, (n.gain ?? 0.24)));
    voice.connect(gainNode);
    gainNode.connect(generalVolumeGainNode);
    instrumentManager.applyEnvelope(instName, gainNode, t0 + relStart, dur, peak, null, n.freqHz);
    const rawLen = instrumentManager.voiceLength(instName, dur, null, n.freqHz);
    const len = Number.isFinite(rawLen) ? Math.max(0, Math.min(60, rawLen)) : dur;
    voice.start(t0 + relStart);
    voice.stop(t0 + relStart + len);
    if (Number.isFinite(relStart + len)) maxEndRel = Math.max(maxEndRel, relStart + len);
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
  pendingId = null;
  try { onStateChangeCb?.(id); } catch {}
  const delayMs = Number.isFinite(maxEndRel)
    ? Math.max(50, Math.min(60_000, Math.ceil((maxEndRel + 0.1) * 1000)))
    : 60_000;
  stopTimer = setTimeout(() => {
    if (seq === auditionSeq) stopAudition();
  }, delayMs);
}

export async function auditionNotes(
  id: string,
  notes: readonly AuditionNote[],
  maxPreviewSec = 10,
): Promise<void> {
  if (activeId === id || pendingId === id) {
    stopAudition();
    return;
  }
  stopAudition();
  const seq = auditionSeq;
  pendingId = id;
  try {
    await startAuditionNotes(id, notes, maxPreviewSec, seq);
  } finally {
    if (seq === auditionSeq && pendingId === id) pendingId = null;
  }
}

/** Audition any InputScore anchored to `anchorHz`, playing a reference drone tone first for single intervals. */
export async function auditionScore(
  id: string,
  score: InputScore,
  anchorHz = 263,
  includeReferenceForInterval = true,
): Promise<void> {
  if (activeId === id || pendingId === id) {
    stopAudition();
    return;
  }
  stopAudition();
  const seq = auditionSeq;
  pendingId = id;
  const abort = new AbortController();
  activeAbort = abort;
  try {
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
    const workerPromise = evaluateScoreInWorker({ mode: 'audition', score: clone }, undefined, abort.signal);
    if (workerPromise) {
      const wRes = await workerPromise;
      if (seq !== auditionSeq) return;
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
        if (seq !== auditionSeq) return;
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
      await startAuditionNotes(id, [
        { startSec: 0, durSec: 0.42, freqHz: anchorHz, gain: 0.25 },
        { startSec: 0.44, durSec: 0.42, freqHz: target.freqHz, gain: 0.25 },
        { startSec: 0.90, durSec: 1.05, freqHz: anchorHz, gain: 0.22 },
        { startSec: 0.90, durSec: 1.05, freqHz: target.freqHz, gain: 0.22 },
      ], 10, seq);
      return;
    }
    const polyGain = Math.min(0.28, 0.72 / Math.sqrt(Math.max(2, Math.min(12, list.length))));
    await startAuditionNotes(id, list.map((n) => ({ ...n, gain: polyGain })), 10, seq);
  } finally {
    if (activeAbort === abort) activeAbort = null;
    if (seq === auditionSeq && pendingId === id) pendingId = null;
  }
}
