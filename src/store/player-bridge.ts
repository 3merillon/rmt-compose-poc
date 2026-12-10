/**
 * Typed bridge registering runtime callbacks implemented inside src/player.ts.
 * Allows v3 UI panels (Library Browser, Quick Inspector, Voice Manager,
 * Expression Lanes, Command Palette, Mixer, MIDI Wizard, Community Hub) to read
 * selection state, trigger evaluated refreshes, and record atomic history
 * checkpoints without appending thousands of lines to player.ts.
 */
import type { Module } from '../module.ts';
import type { Note } from '../note.ts';
import type { DropMode, BackwardPitchAnchor } from '../module-placement.ts';

export interface SandboxState {
  slug: string;
  version: number;
  title: string;
  author: string;
  license: string;
  savedWorkspaceJson: string;
}

export interface PlayerBridge {
  getModule: () => Module | null;
  getSelectedNote: () => Note | null;
  getSelectedIds: () => number[];
  selectNote: (id: number, openInspector?: boolean) => void;
  setMultiSelection: (ids: number[]) => void;
  clearSelection: () => void;
  commitScoreChange: (label: string, dirtyIds?: number[]) => void;
  refreshVisuals: () => void;
  notify: (message: string, type?: 'info' | 'success' | 'error', durationMs?: number) => void;
  importModuleAtTarget: (opts: {
    targetNoteId: number | null;
    moduleData: unknown;
    clientX?: number;
    clientY?: number;
    mode?: DropMode;
    pitchAnchor?: BackwardPitchAnchor;
    omitFinalRoot?: boolean;
    label?: string;
  }) => Promise<void>;
  loadScoreObject: (score: unknown, label?: string, sandbox?: Omit<SandboxState, 'savedWorkspaceJson'>) => Promise<void>;
  getSandboxState: () => SandboxState | null;
  exitSandbox: (keepCopy: boolean) => Promise<void>;
  getScaleFactors: () => { x: number; y: number };
  pickAtScreen: (clientX: number, clientY: number) => { type: string; id?: number } | null;
  worldToScreen: (timeSec: number, freqHz: number) => { x: number; y: number } | null;
  setVoiceFilter: (hiddenVoices: Set<string>, mutedVoices: Set<string>, soloVoices: Set<string>) => void;
  getVoiceFilter: () => { hidden: Set<string>; muted: Set<string>; solo: Set<string> };
  getCurrentMode: () => string;
  setAnchorPickRequest: (req: {
    sourceNoteId: number;
    variable: 'frequency' | 'startTime' | 'endToStart' | 'duration';
    onPick: (targetNoteId: number) => void;
    onCancel?: () => void;
  } | null) => void;
}

let bridge: PlayerBridge | null = null;
const readyListeners = new Set<(b: PlayerBridge) => void>();

export function registerPlayerBridge(impl: PlayerBridge): void {
  bridge = impl;
  for (const fn of readyListeners) {
    try { fn(impl); } catch (e) { console.warn('[player-bridge] listener failed', e); }
  }
  readyListeners.clear();
}

export function getPlayerBridge(): PlayerBridge | null {
  return bridge;
}

export function onPlayerBridgeReady(fn: (b: PlayerBridge) => void): void {
  if (bridge) fn(bridge);
  else readyListeners.add(fn);
}
