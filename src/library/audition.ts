/**
 * Isolated click-free preview audition player for library items and the
 * MIDI import A/B wizard. Never disturbs the main workspace transport,
 * `generalVolumeGainNode`, or `studio-mixer`.
 */
import { Module } from '../module.ts';
import { isMeasureNote } from '../note.ts';
import type { InputScore } from '../model-types.ts';
import { audioEngine } from '../player/audio-engine.ts';
import { settingsStore } from '../settings/settings-store.ts';
import {
  PUBLIC_MAX_FREQ_HZ,
  PUBLIC_MIN_FREQ_HZ,
  PUBLIC_MIN_NOTE_DUR_SEC,
  checkScoreExactBudget,
  evaluateScoreInWorker,
} from './remote-client.ts';
import * as X from '../value/exact.ts';

const AUDITION_MIN_HZ = PUBLIC_MIN_FREQ_HZ; // 27.5 Hz
const AUDITION_MAX_HZ = PUBLIC_MAX_FREQ_HZ; // 8000 Hz
const AUDITION_MIN_DUR_SEC = PUBLIC_MIN_NOTE_DUR_SEC; // 0.02 s
const AUDITION_MAX_PREVIEW_SEC = 12;
const AUDITION_MAX_NOTES = 96;
const AUDITION_MAX_CONCURRENT_VOICES = 20;
const AUDITION_PEAK_CAP = 0.22;
const AUDITION_MASTER_GAIN = 0.65;
const AUDITION_FADE_IN_SEC = 0.015;
const AUDITION_FADE_OUT_SEC = 0.025;

// Route studio-* worklet instruments to isolated Web Audio voices during audition so
// every audition voice traverses the dedicated per-audition GainNode -> DynamicsCompressorNode
// safety limiter without touching the workspace DSP worklet or studio-mixer state.
const STUDIO_TO_WEBAUDIO_AUDITION: Readonly<Record<string, string>> = Object.freeze({
  'studio-grand': 'piano',
  'studio-va-lead': 'sawtooth-wave',
  'studio-tz-fm': 'fm-epiano',
  'studio-pipe-organ': 'organ',
  'studio-spectral-bp': 'triangle-wave',
  'studio-plucked-wg': 'vibraphone',
});

interface ActiveVoiceHandle {
  stopNow: (at: number) => void;
  disconnect: () => void;
}

interface ActiveAuditionBus {
  masterGain: GainNode;
  limiter: DynamicsCompressorNode;
  voices: ActiveVoiceHandle[];
}

let activeBus: ActiveAuditionBus | null = null;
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

function resolveIsolatedAuditionInstrument(rawName: string | undefined, fallbackName: string): string {
  const candidate = (rawName || fallbackName || 'piano').trim().toLowerCase();
  const mapped = STUDIO_TO_WEBAUDIO_AUDITION[candidate] ?? candidate;
  const { instrumentManager } = audioEngine.nodes();
  if (instrumentManager.getInstrument(mapped)) return mapped;
  const mappedFallback = STUDIO_TO_WEBAUDIO_AUDITION[fallbackName.trim().toLowerCase()] ?? fallbackName.trim().toLowerCase();
  if (instrumentManager.getInstrument(mappedFallback)) return mappedFallback;
  return 'piano';
}

function teardownAuditionBus(bus: ActiveAuditionBus): void {
  try {
    const { audioContext } = audioEngine.nodes();
    const now = audioContext.currentTime;
    const mg = bus.masterGain.gain;
    const cur = Number.isFinite(mg.value) ? mg.value : AUDITION_MASTER_GAIN;
    mg.cancelScheduledValues(now);
    mg.setValueAtTime(Math.max(0.0001, cur), now);
    mg.linearRampToValueAtTime(0.0001, now + AUDITION_FADE_OUT_SEC);
    for (const v of bus.voices) {
      try { v.stopNow(now); } catch {}
    }
    setTimeout(() => {
      for (const v of bus.voices) {
        try { v.disconnect(); } catch {}
      }
      try { bus.masterGain.disconnect(); } catch {}
      try { bus.limiter.disconnect(); } catch {}
    }, Math.ceil((AUDITION_FADE_OUT_SEC + 0.03) * 1000));
  } catch {
    for (const v of bus.voices) {
      try { v.disconnect(); } catch {}
    }
    try { bus.masterGain.disconnect(); } catch {}
    try { bus.limiter.disconnect(); } catch {}
  }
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
  if (activeBus !== null) {
    const bus = activeBus;
    activeBus = null;
    teardownAuditionBus(bus);
  }
  if (activeId !== null) {
    activeId = null;
    try { onStateChangeCb?.(null); } catch {}
  }
}

export interface AuditionNote {
  startSec: number;
  durSec: number;
  freqHz: number;
  amp?: number;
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
  const safeMaxPreview = Number.isFinite(maxPreviewSec)
    ? Math.max(0.05, Math.min(AUDITION_MAX_PREVIEW_SEC, maxPreviewSec))
    : 10;
  const rawDefaultInst = settingsStore.get('audio')?.defaultInstrument || 'piano';
  const defaultInst = resolveIsolatedAuditionInstrument(undefined, rawDefaultInst);

  const finiteNotes = [...notes]
    .filter((n) => (
      Number.isFinite(n.startSec)
      && Number.isFinite(n.durSec)
      && Number.isFinite(n.freqHz)
      && n.freqHz >= AUDITION_MIN_HZ
      && n.freqHz <= AUDITION_MAX_HZ
      && n.durSec >= AUDITION_MIN_DUR_SEC
      && (n.amp === undefined || (Number.isFinite(n.amp) && n.amp > 0))
    ))
    .sort((a, b) => a.startSec - b.startSec);
  if (finiteNotes.length === 0) return;

  const nonNeg = finiteNotes.filter((n) => n.startSec >= 0);
  const baseList = nonNeg.length > 0 ? nonNeg : finiteNotes;
  const minStart = baseList[0].startSec;
  const candidates = baseList.filter((n) => {
    const rel = n.startSec - minStart;
    return Number.isFinite(rel) && rel >= 0 && rel < safeMaxPreview;
  });
  // Enforce a sliding active-polyphony cap across audition time so replaying a module
  // at the audition `base.d = 0.45s` rate can never pile up >20 simultaneous voices.
  const sorted: AuditionNote[] = [];
  const activeEnds: number[] = [];
  for (const n of candidates) {
    if (sorted.length >= AUDITION_MAX_NOTES) break;
    const relStart = n.startSec - minStart;
    const relEnd = relStart + Math.max(AUDITION_MIN_DUR_SEC, Math.min(n.durSec, safeMaxPreview - relStart));
    for (let i = activeEnds.length - 1; i >= 0; i--) {
      if (activeEnds[i] <= relStart + 1e-6) activeEnds.splice(i, 1);
    }
    if (activeEnds.length >= AUDITION_MAX_CONCURRENT_VOICES) continue;
    activeEnds.push(relEnd);
    sorted.push(n);
  }
  if (sorted.length === 0) return;

  // Prepare sample zones for used isolated Web Audio instruments.
  const byInst = new Map<string, number[]>();
  for (const n of sorted) {
    const name = resolveIsolatedAuditionInstrument(n.instrument, defaultInst);
    const clampedHz = Math.max(AUDITION_MIN_HZ, Math.min(AUDITION_MAX_HZ, n.freqHz));
    const arr = byInst.get(name) ?? [];
    arr.push(clampedHz);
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

  const now = audioContext.currentTime;
  const t0 = now + 0.03;

  // Dedicated per-audition master GainNode -> dedicated DynamicsCompressorNode limiter -> generalVolumeGainNode.
  const masterGain = audioContext.createGain();
  masterGain.gain.setValueAtTime(0.0001, now);
  masterGain.gain.setValueAtTime(0.0001, t0);
  masterGain.gain.linearRampToValueAtTime(AUDITION_MASTER_GAIN, t0 + AUDITION_FADE_IN_SEC);

  const limiter = audioContext.createDynamicsCompressor();
  limiter.threshold.setValueAtTime(-6, now);
  limiter.knee.setValueAtTime(6, now);
  limiter.ratio.setValueAtTime(12, now);
  limiter.attack.setValueAtTime(0.002, now);
  limiter.release.setValueAtTime(0.12, now);

  masterGain.connect(limiter);
  limiter.connect(generalVolumeGainNode);

  let maxEndRel = 0;
  const handles: ActiveVoiceHandle[] = [];

  for (const n of sorted) {
    const instName = resolveIsolatedAuditionInstrument(n.instrument, defaultInst);
    const relStart = n.startSec - minStart;
    if (!Number.isFinite(relStart) || relStart < 0 || relStart >= safeMaxPreview) continue;
    const freqHz = Math.max(AUDITION_MIN_HZ, Math.min(AUDITION_MAX_HZ, n.freqHz));
    const dur = Math.min(n.durSec, Math.max(AUDITION_MIN_DUR_SEC, safeMaxPreview - relStart));
    const ampScale = n.amp !== undefined && Number.isFinite(n.amp) ? Math.max(0, Math.min(1, n.amp)) : 1;
    if (ampScale <= 0) continue;
    const peak = Math.min(AUDITION_PEAK_CAP, Math.max(0.005, (n.gain ?? 0.18) * ampScale));
    const voice = instrumentManager.createOscillator(instName, freqHz);
    const gainNode = audioContext.createGain();
    gainNode.gain.value = 0;
    voice.connect(gainNode);
    gainNode.connect(masterGain);
    instrumentManager.applyEnvelope(instName, gainNode, t0 + relStart, dur, peak, null, freqHz);
    const rawLen = instrumentManager.voiceLength(instName, dur, null, freqHz);
    const maxAllowedLen = Math.max(AUDITION_MIN_DUR_SEC, AUDITION_MAX_PREVIEW_SEC - relStart);
    const len = Number.isFinite(rawLen) ? Math.max(AUDITION_MIN_DUR_SEC, Math.min(maxAllowedLen, rawLen)) : dur;
    voice.start(t0 + relStart);
    voice.stop(t0 + relStart + len);
    if (Number.isFinite(relStart + len)) maxEndRel = Math.max(maxEndRel, relStart + len);
    handles.push({
      stopNow(stopAt: number) {
        const g = gainNode.gain;
        const cur = Number.isFinite(g.value) ? g.value : 0;
        g.cancelScheduledValues(stopAt);
        g.setValueAtTime(Math.max(0.0001, cur), stopAt);
        g.linearRampToValueAtTime(0, stopAt + AUDITION_FADE_OUT_SEC);
        voice.stop(stopAt + AUDITION_FADE_OUT_SEC + 0.01);
      },
      disconnect() {
        try { voice.disconnect(); } catch {}
        try { gainNode.disconnect(); } catch {}
      },
    });
  }

  if (handles.length === 0) {
    try { masterGain.disconnect(); } catch {}
    try { limiter.disconnect(); } catch {}
    return;
  }

  const boundedEndRel = Math.min(AUDITION_MAX_PREVIEW_SEC, Math.max(0.05, maxEndRel));
  const fadeOutStart = Math.max(t0 + AUDITION_FADE_IN_SEC + 0.005, t0 + boundedEndRel - AUDITION_FADE_OUT_SEC);
  masterGain.gain.setValueAtTime(AUDITION_MASTER_GAIN, fadeOutStart);
  masterGain.gain.linearRampToValueAtTime(0.0001, fadeOutStart + AUDITION_FADE_OUT_SEC);

  activeBus = { masterGain, limiter, voices: handles };
  activeId = id;
  pendingId = null;
  try { onStateChangeCb?.(id); } catch {}
  const delayMs = Math.max(50, Math.min(AUDITION_MAX_PREVIEW_SEC * 1000, Math.ceil((boundedEndRel + 0.05) * 1000)));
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
    await startAuditionNotes(id, notes, Math.min(AUDITION_MAX_PREVIEW_SEC, maxPreviewSec), seq);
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
    const safeAnchorHz = Math.max(40, Math.min(4000, Math.round(anchorHz * 1000) / 1000));
    const clone: InputScore = {
      baseNote: {
        ...score.baseNote,
        startTime: '0',
        duration: '0.45',
        frequency: String(safeAnchorHz),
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
      const rawBaseAmp = mod.baseNote?.hasExpression('amplitude')
        ? X.toNumber(mod.baseNote.getExactVariable('amplitude'), 1)
        : 1;
      const baseAmp = Number.isFinite(rawBaseAmp) ? Math.max(0, Math.min(1, rawBaseAmp)) : 1;
      const baseInst = mod.baseNote?.properties.instrument ?? undefined;
      for (const key of Object.keys(mod.notes)) {
        const nid = Number(key);
        if (nid === 0) continue;
        const note = mod.notes[nid];
        if (isMeasureNote(note) || !note.hasExpression('frequency') || !note.hasExpression('startTime') || !note.hasExpression('duration')) continue;
        const f = X.toNumber(note.getExactVariable('frequency'), NaN);
        const s = X.toNumber(note.getExactVariable('startTime'), NaN);
        const d = X.toNumber(note.getExactVariable('duration'), NaN);
        if (!Number.isFinite(f) || !Number.isFinite(s) || !Number.isFinite(d)) continue;
        if (f < AUDITION_MIN_HZ || f > AUDITION_MAX_HZ || d < AUDITION_MIN_DUR_SEC) continue;
        const rawAmp = note.hasExpression('amplitude')
          ? X.toNumber(note.getExactVariable('amplitude'), NaN)
          : baseAmp;
        if (!Number.isFinite(rawAmp)) continue;
        const amp = Math.max(0, Math.min(1, rawAmp));
        if (amp <= 0) continue;
        list.push({
          startSec: s,
          durSec: d,
          freqHz: f,
          amp,
          instrument: note.properties.instrument ?? baseInst,
        });
      }
    }
    if (includeReferenceForInterval && list.length === 1) {
      const target = list[0];
      const clampedTargetHz = Math.max(AUDITION_MIN_HZ, Math.min(AUDITION_MAX_HZ, target.freqHz));
      // Play anchor, then interval, then both together so beating/lock is immediately audible.
      await startAuditionNotes(id, [
        { startSec: 0, durSec: 0.42, freqHz: safeAnchorHz, gain: 0.20 },
        { startSec: 0.44, durSec: 0.42, freqHz: clampedTargetHz, gain: 0.20, amp: target.amp },
        { startSec: 0.90, durSec: 1.05, freqHz: safeAnchorHz, gain: 0.18 },
        { startSec: 0.90, durSec: 1.05, freqHz: clampedTargetHz, gain: 0.18, amp: target.amp },
      ], 10, seq);
      return;
    }
    const polyGain = Math.min(AUDITION_PEAK_CAP, 0.56 / Math.sqrt(Math.max(2, Math.min(16, list.length))));
    await startAuditionNotes(id, list.map((n) => ({ ...n, gain: polyGain })), 10, seq);
  } finally {
    if (activeAbort === abort) activeAbort = null;
    if (seq === auditionSeq && pendingId === id) pendingId = null;
  }
}
