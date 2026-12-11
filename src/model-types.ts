import type Fraction from 'fraction.js';
import type { BinaryExpression, ExpressionName, NoteId } from './binary-note.ts';
import type { Irrational, Approx } from './value/exact.ts';

export type { ExpressionName, NoteId } from './binary-note.ts';

export interface ModuleAnchors {
  endTimeNoteId?: number;
  landOnNoteId?: number;
  endPitchNoteId?: number;
  resolvesToBase?: boolean;
}

export interface ChannelMixState {
  gain?: number;          // linear gain [0..2], default 1
  mute?: boolean;
  solo?: boolean;
  pan?: number;           // [-1..1], default 0
  width?: number;         // [0..2], default 1
  eqLowDb?: number;       // [-12..12]
  eqLowMidDb?: number;    // [-12..12]
  eqHighMidDb?: number;   // [-12..12]
  eqHighDb?: number;      // [-12..12]
  compAmount?: number;    // [0..1]
  reverbSend?: number;    // [0..1]
  delaySend?: number;     // [0..1]
  purityMode?: 'pure' | 'expressive';
  humanizeCents?: number; // [0..15], 0 when pure
  humanizeMs?: number;    // [0..25], 0 when pure
  vibratoDepthCents?: number;
  vibratoRateHz?: number;
  engine?: 'auto' | 'worklet' | 'webaudio';
  synthPreset?: string;
}

export interface ScoreMixState {
  preset?: string;
  irPreset?: 'chamber' | 'studio' | 'recital' | 'hall' | 'cathedral' | 'plate' | 'algorithmic';
  reverbWet?: number;
  delayTimeSec?: number;
  delayFeedback?: number;
  delayWet?: number;
  sympatheticAmount?: number;
  masterTiltDb?: number;
  masterGlue?: number;
  masterCeilingDb?: number;
  channels?: Record<string, ChannelMixState>;
}

export interface ScoreMeta {
  title?: string;
  author?: string;
  description?: string;
  license?: string;
  tuning?: string;
  commaMode?: string;
  tags?: string[];
  tempoCurve?: Array<{ scoreSec: number; bpm: number; curve?: 'step' | 'linear' }>;
  hubSlug?: string;
  hubVersion?: number;
  hubSha256?: string;
}

/** New saves contain DSL source for each written variable. An omitted variable
 * is distinct from zero, a rest, or an inherited interpretation value. */
export type ScoreFields = Partial<Record<ExpressionName, string>> & {
  color?: unknown;
  instrument?: string;
  repeat?: string;
  measure?: boolean;
  timeSignature?: string; // Written meter on a measure bar, e.g. 6/8 for three quarter-note units.
  pan?: number;           // Optional additive expression [-1..1]
  brightness?: number;    // Optional additive expression [0..1]
  vibrato?: number;       // Optional additive expression [0..1]
  articulation?: string;  // Optional articulation tag (sustain, staccato, pizzicato, legato, marcato)
  voice?: string;         // Optional logical voice/layer label
  sustain?: boolean;      // Optional damper-pedal sustain hold hint
};
export type ScoreNote = ScoreFields & { id: NoteId };
export interface Score {
  baseNote: ScoreFields;
  notes: ScoreNote[];
  instrumentRule?: string;
  anchors?: ModuleAnchors;
  mix?: ScoreMixState;
  meta?: ScoreMeta;
}

/** Input to migration may contain retired variable names and source strings. */
export type InputFields = Record<string, unknown>;
export interface InputScore {
  baseNote: InputFields;
  notes: InputFields[];
  instrumentRule?: unknown;
  anchors?: unknown;
  mix?: unknown;
  meta?: unknown;
}
export function isRecord(value: unknown): value is InputFields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function isInputScore(value: unknown): value is InputScore {
  return isRecord(value) && isRecord(value.baseNote) && Array.isArray(value.notes) &&
    value.notes.every(isRecord);
}

export interface EvaluationRecord extends Record<ExpressionName, Fraction | null> {
  corruptionFlags: number;
  approxFlags: number;
  exact: Partial<Record<ExpressionName, Irrational | Approx>> | null;
}
export type EvaluationCache = Map<NoteId, EvaluationRecord>;

/** Live notes keep expressions in a nested object. BinaryNote exposes the
 * same slots directly. A tentative cycle check may supply just some slots. */
type Slots = Partial<Record<ExpressionName, BinaryExpression | null>>;
export type ExpressionNote = { id: NoteId } & ({ expressions: Slots } | Slots);
export type NoteLookup = (id: NoteId) => ExpressionNote | null | undefined;
