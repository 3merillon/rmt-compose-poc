/**
 * Studio Mixer, DSP Instrument registration, local SFZ/SF2 loader dialog,
 * acoustic space presets, live peak/LUFS meter, and offline WAV / Stem bounce UI.
 */
import type { ChannelMixState, ScoreMixState } from '../model-types.ts';
import { isMeasureNote } from '../note.ts';
import { audioEngine } from '../player/audio-engine.ts';
import { settingsStore } from '../settings/settings-store.ts';
import { getPlayerBridge } from '../store/player-bridge.ts';
import { moduleSnapshot, setBeforeHistoryAction } from '../store/history.ts';
import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml } from '../utils/html-escape.ts';
import {
  StudioDspInstrument,
  ensureDspWorklet,
  getDspWorkletStatus,
  onDspMeter,
  pushMixToWorklet,
  renderScoreStemsZip,
  renderScoreWav,
} from './dsp-worklet-host.ts';
import {
  LoadedZoneInstrument,
  STUDIO_PACK_CATALOG,
  getSamplesCdnBaseUrl,
  loadLocalSfzFiles,
  loadRemoteStudioPack,
  parseSf2Zones,
  setSamplesCdnBaseUrl,
} from './sfz-sf2-loader.ts';
import type { WavBitDepth } from './wav-encoder.ts';

const MIX_PRESETS: Record<string, ScoreMixState> = {
  'classical-hall': { preset: 'classical-hall', irPreset: 'hall', reverbWet: 0.30, delayWet: 0, masterTiltDb: -0.5, masterCeilingDb: -1.0 },
  'intimate-solo': { preset: 'intimate-solo', irPreset: 'chamber', reverbWet: 0.18, delayWet: 0, masterTiltDb: 0.4, masterCeilingDb: -1.0 },
  'theory-dry': { preset: 'theory-dry', irPreset: 'studio', reverbWet: 0.0, delayWet: 0, masterTiltDb: 0, masterCeilingDb: -0.5 },
  'modern-electronic': { preset: 'modern-electronic', irPreset: 'plate', reverbWet: 0.22, delayTimeSec: 0.3, delayFeedback: 0.32, delayWet: 0.16, masterTiltDb: 1.2, masterCeilingDb: -0.8 },
  'cinematic-wide': { preset: 'cinematic-wide', irPreset: 'cathedral', reverbWet: 0.46, delayTimeSec: 0.42, delayFeedback: 0.38, delayWet: 0.14, masterTiltDb: 0.6, masterCeilingDb: -1.0 },
};

function createDefaultMixState(): ScoreMixState {
  return { ...MIX_PRESETS['classical-hall'], channels: {} };
}

let mixState: ScoreMixState = createDefaultMixState();
let sympatheticAmount = 0.045;
let mixCommitTimer: ReturnType<typeof setTimeout> | null = null;
let pendingMixSnapshotStr: string | null = null;
let modalEl: HTMLDivElement | null = null;
let loadedCustomInstruments: Array<{ name: string; zones: number }> = [];
const packStatusMap = new Map<string, string>();
let unsubMeter: (() => void) | null = null;

export function getScoreMixState(): ScoreMixState {
  return mixState;
}

function getOrCreateChannel(name: string): ChannelMixState {
  const k = name.toLowerCase();
  if (!mixState.channels) mixState.channels = {};
  if (!mixState.channels[k]) {
    mixState.channels[k] = {
      gain: 1,
      mute: false,
      solo: false,
      pan: 0,
      reverbSend: 0.26,
      delaySend: 0,
      purityMode: 'pure',
      vibratoDepthCents: 6,
      humanizeCents: 0,
    };
  }
  return mixState.channels[k];
}

const BUILTIN_STUDIO_INSTRUMENTS: ReadonlyArray<[string, number, string, number, number, string]> = [
  ['studio-grand', 0, 'struck', 2.0, 0.78, 'Grand Piano'],
  ['studio-va-lead', 1, 'sustained', 2.0, 0.75, 'Analog Lead'],
  ['studio-tz-fm', 2, 'struck', 2.0, 0.82, 'Through-Zero FM'],
  ['studio-pipe-organ', 3, 'sustained', 2.0, 0.72, 'Pipe Organ'],
  ['studio-spectral-bp', 4, 'sustained', 3.0, 0.76, 'Bohlen-Pierce'],
  ['studio-plucked-wg', 5, 'struck', 2.0, 0.75, 'Plucked String'],
];

function isChannelAudible(name: string): boolean {
  const ch = getOrCreateChannel(name);
  if (ch.mute) return false;
  const all = Object.values(mixState.channels ?? {});
  const anySolo = all.some((c) => c.solo);
  return !anySolo || Boolean(ch.solo);
}

async function previewInstrumentTriad(name: string): Promise<void> {
  const { audioContext, instrumentManager, generalVolumeGainNode } = audioEngine.nodes();
  if (audioContext.state === 'suspended') await audioContext.resume();
  const inst = instrumentManager.getInstrument(name);
  if (!inst) return;
  if (typeof inst.prepare === 'function') await inst.prepare([261.625, 327.03, 392.44]);
  else {
    const node = await ensureDspWorklet(audioContext, generalVolumeGainNode);
    if (node) pushMixToWorklet(mixState, sympatheticAmount);
  }
  const mod = getPlayerBridge()?.getModule();
  const baseHz = Number(mod?.baseNote?.getVariable('frequency')?.valueOf());
  const root = Number.isFinite(baseHz) && baseHz >= 55 && baseHz <= 1046 ? baseHz : 263;
  const now = audioContext.currentTime + 0.02;
  const ratios = [1, 5 / 4, 3 / 2];
  ratios.forEach((r, idx) => {
    const t0 = now + idx * 0.09;
    const dur = 0.75;
    const voice = inst.createOscillator(root * r);
    const gain = audioContext.createGain();
    gain.gain.value = 0;
    inst.applyEnvelope(gain, t0, dur, 0.18, null, root * r);
    const len = typeof inst.voiceLength === 'function' ? inst.voiceLength(dur, null, root * r) : dur + 0.3;
    voice.connect(gain);
    gain.connect(generalVolumeGainNode);
    voice.start(t0);
    voice.stop(t0 + len);
    setTimeout(() => {
      try { voice.disconnect(); } catch {}
      try { gain.disconnect(); } catch {}
    }, Math.ceil((t0 - audioContext.currentTime + len + 0.15) * 1000));
  });
}

function applyInstrumentToPiece(name: string): void {
  const bridge = getPlayerBridge();
  const mod = bridge?.getModule();
  settingsStore.set('audio.defaultInstrument', name);
  let preservedMultiVoice = false;
  if (mod) {
    const pinnedNotes: Array<{ id: number; inst: string }> = [];
    for (const key of Object.keys(mod.notes)) {
      const id = Number(key);
      if (id === 0) continue;
      const inst = mod.notes[id]?.properties.instrument;
      if (typeof inst === 'string' && inst) pinnedNotes.push({ id, inst: inst.toLowerCase() });
    }
    const distinctPinned = new Set(pinnedNotes.map((p) => p.inst));
    const changedIds: number[] = [];
    if (mod.baseNote?.properties.instrument != null || distinctPinned.size <= 1) {
      mod.baseNote.setVariable('instrument', name);
      changedIds.push(0);
    }
    if (distinctPinned.size === 1) {
      for (const p of pinnedNotes) {
        mod.notes[p.id].properties.instrument = null;
        changedIds.push(p.id);
      }
    } else if (distinctPinned.size > 1) {
      preservedMultiVoice = true;
    }
    if (changedIds.length > 0) {
      bridge?.commitScoreChange(`Use instrument ${name}`, changedIds);
    }
  }
  bridge?.notify(
    preservedMultiVoice
      ? `Default instrument set to "${name}" (kept multi-voice assignments; edit parts in Voices & Layers).`
      : `Active studio instrument set to "${name}"`,
    'success',
    preservedMultiVoice ? 4000 : 2500,
  );
  renderMixerModal();
}

function flushPendingMixSnapshot(): void {
  if (mixCommitTimer !== null) {
    clearTimeout(mixCommitTimer);
    mixCommitTimer = null;
  }
  const snapStr = pendingMixSnapshotStr;
  pendingMixSnapshotStr = null;
  if (!snapStr) return;
  const bridge = getPlayerBridge();
  if (bridge?.getSandboxState?.()) return;
  eventBus.emit('history:capture', { label: 'Edit mix', snapshotStr: snapStr });
}

export function adoptMixFromActiveModule(): void {
  if (mixCommitTimer !== null) {
    clearTimeout(mixCommitTimer);
    mixCommitTimer = null;
  }
  pendingMixSnapshotStr = null;
  const mod = getPlayerBridge()?.getModule();
  const savedMix = (mod as unknown as { mix?: ScoreMixState } | null)?.mix;
  mixState = savedMix ? structuredClone(savedMix) : createDefaultMixState();
  pushMixToWorklet(mixState, sympatheticAmount);
  if (modalEl) renderMixerModal();
}

function syncMixToScoreAndDsp(commitNow = false): void {
  const bridge = getPlayerBridge();
  const mod = bridge?.getModule();
  if (mod && !bridge?.getSandboxState?.()) {
    const beforeSnap = moduleSnapshot(mod);
    const beforeStr = beforeSnap.snapshotStr ?? JSON.stringify(beforeSnap.snapshot);
    (mod as unknown as { mix?: ScoreMixState }).mix = structuredClone(mixState);
    const afterSnap = moduleSnapshot(mod);
    const afterStr = afterSnap.snapshotStr ?? JSON.stringify(afterSnap.snapshot);
    if (afterStr !== beforeStr) {
      if (!pendingMixSnapshotStr) {
        eventBus.emit('history:seedIfEmpty', { label: 'Initial', snapshotStr: beforeStr });
      }
      pendingMixSnapshotStr = afterStr;
      eventBus.emit('score:mutated', { reason: 'mix' });
      if (commitNow) {
        flushPendingMixSnapshot();
      } else {
        if (mixCommitTimer !== null) clearTimeout(mixCommitTimer);
        mixCommitTimer = setTimeout(flushPendingMixSnapshot, 120);
      }
    }
  }
  pushMixToWorklet(mixState, sympatheticAmount);
}

function downloadBytes(bytes: Uint8Array, filename: string, mime: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

function activeScoreInstruments(): string[] {
  const mod = getPlayerBridge()?.getModule();
  const set = new Set<string>();
  if (mod) {
    for (const key of Object.keys(mod.notes)) {
      const id = Number(key);
      if (id === 0) continue;
      const n = mod.notes[id];
      if (isMeasureNote(n) || !n.hasExpression('frequency')) continue;
      set.add((mod.findInstrument(n) || 'sine-wave').toLowerCase());
    }
  }
  if (set.size === 0) set.add('studio-grand');
  return [...set].sort();
}

function renderMixerModal(): void {
  if (!modalEl) return;
  const channels = activeScoreInstruments();
  const status = getDspWorkletStatus();
  const statusLabel = status === 'ready'
    ? 'Rust AudioWorklet active (48 kHz pure-pitch lock)'
    : status === 'fallback'
      ? 'Web Audio fallback (offline bounce still uses Rust WASM)'
      : 'Rust DSP ready (activates on playback / Test DSP)';

  modalEl.innerHTML = `
    <section class="rmt-modal-card xl" role="dialog" aria-modal="true" aria-label="Studio Mixer and Offline Bounce">
      <div class="rmt-modal-head">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <h3>Studio Mixer &amp; Audio Engine</h3>
          <span class="rmt-drift-pill ${status === 'ready' ? 'ok' : 'warn'}">${escapeHtml(statusLabel)}</span>
        </div>
        <button type="button" class="rmt-close-x" data-close>×</button>
      </div>
      <div class="rmt-modal-body">
        <div class="rmt-field-row" style="align-items:flex-end">
          <label class="rmt-field"><span>Mix Preset</span>
            <select data-m="preset">
              <option value="classical-hall" ${mixState.preset === 'classical-hall' ? 'selected' : ''}>Classical Hall</option>
              <option value="intimate-solo" ${mixState.preset === 'intimate-solo' ? 'selected' : ''}>Intimate Solo</option>
              <option value="theory-dry" ${mixState.preset === 'theory-dry' ? 'selected' : ''}>Clean Theory Reference (Dry)</option>
              <option value="modern-electronic" ${mixState.preset === 'modern-electronic' ? 'selected' : ''}>Modern Electronic</option>
              <option value="cinematic-wide" ${mixState.preset === 'cinematic-wide' ? 'selected' : ''}>Cinematic Wide</option>
            </select>
          </label>
          <label class="rmt-field"><span>Acoustic Space (FDN / IR)</span>
            <select data-m="irPreset">
              ${['chamber', 'studio', 'recital', 'hall', 'cathedral', 'plate'].map((p) => `<option value="${p}" ${(mixState.irPreset ?? 'hall') === p ? 'selected' : ''}>${p}</option>`).join('')}
            </select>
          </label>
          <label class="rmt-field"><span>Reverb Wet (${Math.round((mixState.reverbWet ?? 0.25) * 100)}%)</span>
            <input type="range" min="0" max="0.85" step="0.01" value="${mixState.reverbWet ?? 0.25}" data-m="reverbWet">
          </label>
          <label class="rmt-field"><span>Stereo Delay (${Math.round((mixState.delayWet ?? 0) * 100)}%)</span>
            <input type="range" min="0" max="0.65" step="0.01" value="${mixState.delayWet ?? 0}" data-m="delayWet">
          </label>
          <label class="rmt-field"><span>Sympathetic Strings (${Math.round(sympatheticAmount * 1000) / 10}%)</span>
            <input type="range" min="0" max="0.14" step="0.005" value="${sympatheticAmount}" data-m="symp">
          </label>
        </div>

        <div class="rmt-mixer-strips">
          ${channels.map((name) => {
            const ch = getOrCreateChannel(name);
            return `
              <div class="rmt-strip" data-ch="${escapeHtml(name)}">
                <div class="rmt-strip-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
                <div style="display:flex;gap:4px">
                  <button type="button" class="rmt-ms-btn mute ${ch.mute ? 'active' : ''}" data-cact="mute">M</button>
                  <button type="button" class="rmt-ms-btn solo ${ch.solo ? 'active' : ''}" data-cact="solo">S</button>
                  <button type="button" class="rmt-ms-btn" data-cact="purity" title="Toggle locked pure intonation vs expressive vibrato">${ch.purityMode === 'expressive' ? 'Expr' : 'Pure'}</button>
                </div>
                <label class="rmt-strip-row"><span>Gain</span><span>${Math.round((ch.gain ?? 1) * 100)}%</span></label>
                <input type="range" min="0" max="1.6" step="0.02" value="${ch.gain ?? 1}" data-cfield="gain">
                <label class="rmt-strip-row"><span>Pan</span><span>${(ch.pan ?? 0).toFixed(2)}</span></label>
                <input type="range" min="-1" max="1" step="0.02" value="${ch.pan ?? 0}" data-cfield="pan">
                <label class="rmt-strip-row"><span>Reverb</span><span>${Math.round((ch.reverbSend ?? 0.26) * 100)}%</span></label>
                <input type="range" min="0" max="1" step="0.02" value="${ch.reverbSend ?? 0.26}" data-cfield="reverbSend">
                <label class="rmt-strip-row"><span>Delay</span><span>${Math.round((ch.delaySend ?? 0) * 100)}%</span></label>
                <input type="range" min="0" max="1" step="0.02" value="${ch.delaySend ?? 0}" data-cfield="delaySend">
              </div>
            `;
          }).join('')}
          <div class="rmt-strip master">
            <div class="rmt-strip-name">Master Bus</div>
            <label class="rmt-strip-row"><span>Tilt EQ</span><span>${(mixState.masterTiltDb ?? 0).toFixed(1)} dB</span></label>
            <input type="range" min="-6" max="6" step="0.2" value="${mixState.masterTiltDb ?? 0}" data-m="masterTiltDb">
            <label class="rmt-strip-row"><span>Ceiling</span><span>${(mixState.masterCeilingDb ?? -1.0).toFixed(1)} dBTP</span></label>
            <input type="range" min="-6" max="-0.1" step="0.1" value="${mixState.masterCeilingDb ?? -1.0}" data-m="masterCeilingDb">
            <div class="rmt-strip-row"><span>Output</span><span data-role="lufs-readout">−∞ LUFS</span></div>
            <div class="rmt-meter-bar"><div class="rmt-meter-fill" data-role="meter-fill"></div></div>
            <button type="button" class="rmt-btn-sec" data-act="init-dsp" style="margin-top:4px">Activate Rust DSP</button>
          </div>
        </div>

        <div class="rmt-preflight-box" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
          <div>
            <strong>Offline Studio Bounce (Rust <code>rmt_dsp.wasm</code>)</strong>
            <div class="rmt-lib-foot-muted" data-role="bounce-status">Bit-deterministic faster-than-real-time stereo render or multi-track ZIP stems.</div>
          </div>
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px">
            <select class="rmt-lib-select" data-b="sr" aria-label="Sample rate">
              <option value="44100">44.1 kHz</option>
              <option value="48000" selected>48 kHz</option>
              <option value="96000">96 kHz</option>
            </select>
            <select class="rmt-lib-select" data-b="bits" aria-label="Bit depth">
              <option value="16">16-bit WAV (TPDF)</option>
              <option value="24" selected>24-bit WAV</option>
              <option value="32">32-bit Float WAV</option>
            </select>
            <label class="rmt-lib-inline-check"><input type="checkbox" data-b="norm" checked><span>−14 LUFS</span></label>
            <label class="rmt-lib-inline-check"><input type="checkbox" data-b="loop"><span>Wrap loop tail</span></label>
            <button type="button" class="rmt-btn-accent" data-act="bounce-wav">Export WAV</button>
            <button type="button" class="rmt-btn-sec" data-act="bounce-stems">Export Stems (.zip)</button>
          </div>
        </div>

        <div class="rmt-preflight-box" style="display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
            <div>
              <strong>Built-in Studio DSP Instruments (Ready Offline) &amp; Local SFZ / SF2 Sampler</strong>
              <div class="rmt-lib-foot-muted">No CDN download needed — preview with <strong>▶</strong>, click <strong>Use</strong> to set as the piece &amp; default instrument, or pick them inside Settings → Audio, Note Variables, and Voices &amp; Layers.</div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="rmt-btn-sec" data-act="load-sf2">Load Local .sf2…</button>
              <button type="button" class="rmt-btn-sec" data-act="load-sfz">Load Local .sfz Folder…</button>
              <input type="file" accept=".sf2" data-role="sf2-input" style="display:none">
              <input type="file" webkitdirectory multiple data-role="sfz-input" style="display:none">
            </div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:6px">
            ${BUILTIN_STUDIO_INSTRUMENTS.map(([id, , , , , label]) => {
              const isCur = String(settingsStore.get('audio.defaultInstrument') ?? '') === id;
              return `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:8px;background:var(--v3-surface-3);border:1px solid ${isCur ? 'var(--v3-accent)' : 'var(--v3-border)'}">
                  <div style="min-width:0">
                    <div style="font-size:11.5px;font-weight:700;color:var(--v3-text)">${escapeHtml(label)}</div>
                    <code style="font-size:10px;color:var(--v3-muted)">${escapeHtml(id)}</code>
                  </div>
                  <div style="display:flex;gap:4px;flex-shrink:0">
                    <button type="button" class="rmt-btn-sec rmt-btn-xs" data-preview-inst="${escapeHtml(id)}" title="Preview pure major triad on ${escapeHtml(id)}">▶</button>
                    <button type="button" class="${isCur ? 'rmt-btn-accent' : 'rmt-btn-sec'} rmt-btn-xs" data-use-inst="${escapeHtml(id)}" title="Set ${escapeHtml(id)} as active instrument for this piece">${isCur ? 'Active' : 'Use'}</button>
                  </div>
                </div>
              `;
            }).join('')}
            ${loadedCustomInstruments.map((c) => {
              const isCur = String(settingsStore.get('audio.defaultInstrument') ?? '') === c.name;
              return `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:8px;background:var(--v3-surface-3);border:1px solid ${isCur ? 'var(--v3-accent)' : 'var(--v3-border)'}">
                  <div style="min-width:0">
                    <div style="font-size:11.5px;font-weight:700;color:var(--v3-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(c.name)}</div>
                    <code style="font-size:10px;color:var(--v3-muted)">${c.zones} microtonal zones</code>
                  </div>
                  <div style="display:flex;gap:4px;flex-shrink:0">
                    <button type="button" class="rmt-btn-sec rmt-btn-xs" data-preview-inst="${escapeHtml(c.name)}">▶</button>
                    <button type="button" class="${isCur ? 'rmt-btn-accent' : 'rmt-btn-sec'} rmt-btn-xs" data-use-inst="${escapeHtml(c.name)}">${isCur ? 'Active' : 'Use'}</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>

        <details style="font-size:11.5px;color:var(--v3-muted)" data-role="r2-packs-details">
          <summary style="cursor:pointer;font-weight:600;color:var(--v3-text)">Optional External R2 Sample Packs (${STUDIO_PACK_CATALOG.length} packs · ${getSamplesCdnBaseUrl() ? 'CDN connected' : 'not hosted yet'})</summary>
          ${getSamplesCdnBaseUrl() ? '' : `<div class="rmt-lib-foot-muted" style="margin-top:6px;padding:6px 8px;border-radius:7px;background:rgba(251,191,36,0.1);border:1px solid rgba(251,191,36,0.3);color:var(--v3-warn)">The 6 built-in Studio DSP instruments above already work offline. These optional ~390 MB multisample packs require hosting on Cloudflare R2 with <code>scripts/upload-sample-pack.mjs</code> and setting <code>VITE_SAMPLES_CDN_URL</code> or saving your public R2 bucket URL below.</div>`}
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px">
            <input type="url" class="rmt-lib-hub-url" data-role="samples-cdn-url" value="${escapeHtml(getSamplesCdnBaseUrl() ?? '')}" placeholder="R2 Samples CDN URL (e.g. https://samples.rmt.world)">
            <button type="button" class="rmt-btn-sec rmt-btn-xs" data-act="save-samples-cdn">Save CDN URL</button>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:6px;margin-top:6px">
            ${STUDIO_PACK_CATALOG.map((p) => {
              const hasCdn = Boolean(getSamplesCdnBaseUrl());
              const packState = packStatusMap.get(p.id) ?? (hasCdn ? 'Ready to stream & cache offline' : 'Requires R2 CDN URL');
              const isIr = p.category === 'Spaces (IRs)';
              return `
                <div style="padding:7px 9px;border-radius:8px;background:var(--v3-surface-2);border:1px solid var(--v3-border);display:flex;flex-direction:column;gap:4px">
                  <strong style="color:var(--v3-text)">${escapeHtml(p.name)}</strong>
                  <div>${escapeHtml(p.category)} · ${p.layers} vel layers · ${p.sizeMb} MB · ${escapeHtml(p.license)}</div>
                  <div>${escapeHtml(p.description)}</div>
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:auto;padding-top:4px">
                    <span data-pack-status="${escapeHtml(p.id)}" style="font-size:10.5px;opacity:0.85">${escapeHtml(packState)}</span>
                    ${isIr
                      ? `<span style="font-size:10.5px;opacity:0.7">IR manifest</span>`
                      : `<button type="button" class="rmt-btn-sec rmt-btn-xs" data-load-pack="${escapeHtml(p.id)}" ${hasCdn ? '' : 'disabled title="Configure an R2 Samples CDN URL above first"'}>${hasCdn ? 'Load Pack' : 'Needs R2 URL'}</button>`}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </details>
      </div>
      <div class="rmt-modal-foot">
        <button type="button" class="rmt-btn-sec" data-close>Close</button>
      </div>
    </section>
  `;

  modalEl.querySelectorAll<HTMLElement>('[data-m]').forEach((el) => {
    const key = el.dataset.m!;
    const isSelect = el.tagName === 'SELECT';
    el.addEventListener(isSelect ? 'change' : 'input', () => {
      if (key === 'preset') {
        const chosen = MIX_PRESETS[(el as HTMLSelectElement).value];
        if (chosen) {
          mixState = { ...chosen, channels: mixState.channels ? structuredClone(mixState.channels) : {} };
          syncMixToScoreAndDsp(true);
          renderMixerModal();
        }
        return;
      }
      if (key === 'symp') {
        sympatheticAmount = Number((el as HTMLInputElement).value);
      } else if (key === 'irPreset') {
        mixState.irPreset = (el as HTMLSelectElement).value as ScoreMixState['irPreset'];
      } else {
        (mixState as Record<string, unknown>)[key] = Number((el as HTMLInputElement).value);
      }
      syncMixToScoreAndDsp(isSelect);
    });
    if (!isSelect) {
      el.addEventListener('change', () => flushPendingMixSnapshot());
    }
  });

  modalEl.querySelectorAll<HTMLElement>('.rmt-strip[data-ch]').forEach((strip) => {
    const name = strip.dataset.ch!;
    strip.querySelectorAll<HTMLInputElement>('[data-cfield]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const ch = getOrCreateChannel(name);
        (ch as Record<string, unknown>)[inp.dataset.cfield!] = Number(inp.value);
        syncMixToScoreAndDsp(false);
      });
      inp.addEventListener('change', () => flushPendingMixSnapshot());
    });
    strip.querySelectorAll<HTMLButtonElement>('[data-cact]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ch = getOrCreateChannel(name);
        if (btn.dataset.cact === 'mute') ch.mute = !ch.mute;
        else if (btn.dataset.cact === 'solo') ch.solo = !ch.solo;
        else if (btn.dataset.cact === 'purity') ch.purityMode = ch.purityMode === 'expressive' ? 'pure' : 'expressive';
        syncMixToScoreAndDsp(true);
        renderMixerModal();
      });
    });
  });

  const sf2Input = modalEl.querySelector<HTMLInputElement>('[data-role="sf2-input"]');
  const sfzInput = modalEl.querySelector<HTMLInputElement>('[data-role="sfz-input"]');
  sf2Input?.addEventListener('change', async () => {
    const file = sf2Input.files?.[0];
    sf2Input.value = '';
    if (!file) return;
    try {
      const { audioContext, instrumentManager } = audioEngine.nodes();
      const zones = parseSf2Zones(audioContext, await file.arrayBuffer());
      const name = `sf2-${file.name.replace(/\.sf2$/i, '').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase()}`;
      instrumentManager.registerInstrument(new LoadedZoneInstrument(audioContext, name, zones));
      loadedCustomInstruments = [...loadedCustomInstruments.filter((c) => c.name !== name), { name, zones: zones.length }];
      eventBus.emit('instruments:changed');
      getPlayerBridge()?.notify(`Loaded SoundFont "${name}" (${zones.length} microtonal zones)`, 'success');
      renderMixerModal();
    } catch (e) {
      getPlayerBridge()?.notify(e instanceof Error ? e.message : 'SF2 load failed.', 'error');
    }
  });
  sfzInput?.addEventListener('change', async () => {
    if (!sfzInput.files?.length) return;
    try {
      const { audioContext, instrumentManager } = audioEngine.nodes();
      const loaded = await loadLocalSfzFiles(audioContext, sfzInput.files);
      instrumentManager.registerInstrument(loaded.instrument);
      loadedCustomInstruments = [...loadedCustomInstruments.filter((c) => c.name !== loaded.name), { name: loaded.name, zones: loaded.zoneCount }];
      eventBus.emit('instruments:changed');
      getPlayerBridge()?.notify(`Loaded SFZ "${loaded.name}" (${loaded.zoneCount} zones)`, 'success');
      renderMixerModal();
    } catch (e) {
      getPlayerBridge()?.notify(e instanceof Error ? e.message : 'SFZ load failed.', 'error');
    } finally {
      sfzInput.value = '';
    }
  });

  const runBounce = async (stems: boolean) => {
    const mod = getPlayerBridge()?.getModule();
    const statusNode = modalEl?.querySelector<HTMLElement>('[data-role="bounce-status"]');
    if (!mod || !statusNode) return;
    const sr = Number(modalEl!.querySelector<HTMLSelectElement>('[data-b="sr"]')!.value) as 44100 | 48000 | 96000;
    const bitDepth = Number(modalEl!.querySelector<HTMLSelectElement>('[data-b="bits"]')!.value) as WavBitDepth;
    const normalizeLufs = modalEl!.querySelector<HTMLInputElement>('[data-b="norm"]')!.checked;
    const loopWrap = modalEl!.querySelector<HTMLInputElement>('[data-b="loop"]')!.checked;
    statusNode.textContent = stems ? 'Rendering master + instrument stems via Rust DSP…' : `Rendering ${bitDepth}-bit / ${sr} Hz WAV via Rust DSP…`;
    const t0 = performance.now();
    try {
      if (stems) {
        const res = await renderScoreStemsZip(mod, { sampleRate: sr, bitDepth, normalizeLufs, loopWrap, mix: mixState, sympathetic: sympatheticAmount });
        downloadBytes(res.bytes, `rmt-stems-${sr}hz-${bitDepth}bit.zip`, 'application/zip');
        statusNode.textContent = `Exported ${res.files.length} WAV files (${(res.bytes.byteLength / 1024 / 1024).toFixed(2)} MB ZIP) in ${Math.round(performance.now() - t0)} ms.`;
      } else {
        const wav = await renderScoreWav(mod, { sampleRate: sr, bitDepth, normalizeLufs, loopWrap, mix: mixState, sympathetic: sympatheticAmount });
        downloadBytes(wav, `rmt-mix-${sr}hz-${bitDepth}bit.wav`, 'audio/wav');
        statusNode.textContent = `Exported WAV (${(wav.byteLength / 1024 / 1024).toFixed(2)} MB) in ${Math.round(performance.now() - t0)} ms.`;
      }
    } catch (e) {
      statusNode.textContent = `Bounce failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  };

  modalEl.querySelector('[data-act="init-dsp"]')?.addEventListener('click', async () => {
    const { audioContext, generalVolumeGainNode } = audioEngine.nodes();
    if (audioContext.state === 'suspended') await audioContext.resume();
    await ensureDspWorklet(audioContext, generalVolumeGainNode);
    pushMixToWorklet(mixState, sympatheticAmount);
    renderMixerModal();
  });
  modalEl.querySelector('[data-act="bounce-wav"]')?.addEventListener('click', () => void runBounce(false));
  modalEl.querySelector('[data-act="bounce-stems"]')?.addEventListener('click', () => void runBounce(true));
  modalEl.querySelector('[data-act="load-sf2"]')?.addEventListener('click', () => sf2Input?.click());
  modalEl.querySelector('[data-act="load-sfz"]')?.addEventListener('click', () => sfzInput?.click());
  modalEl.querySelectorAll<HTMLButtonElement>('[data-preview-inst]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void previewInstrumentTriad(btn.dataset.previewInst!).then(() => {
        const pill = modalEl?.querySelector<HTMLElement>('.rmt-modal-head .rmt-drift-pill');
        if (pill && getDspWorkletStatus() === 'ready') {
          pill.className = 'rmt-drift-pill ok';
          pill.textContent = 'Rust AudioWorklet active (48 kHz pure-pitch lock)';
        }
      });
    });
  });
  modalEl.querySelectorAll<HTMLButtonElement>('[data-use-inst]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyInstrumentToPiece(btn.dataset.useInst!);
    });
  });
  modalEl.querySelector('[data-act="save-samples-cdn"]')?.addEventListener('click', () => {
    const inp = modalEl?.querySelector<HTMLInputElement>('[data-role="samples-cdn-url"]');
    const raw = inp?.value.trim() ?? '';
    if (raw && !/^https?:\/\//i.test(raw)) {
      getPlayerBridge()?.notify('CDN URL must start with https:// or http://', 'error', 3000);
      return;
    }
    setSamplesCdnBaseUrl(raw || null);
    packStatusMap.clear();
    renderMixerModal();
    const details = modalEl?.querySelector<HTMLDetailsElement>('[data-role="r2-packs-details"]');
    if (details) details.open = true;
    getPlayerBridge()?.notify(raw ? `Saved sample pack CDN URL` : 'Cleared custom sample pack CDN URL', 'info', 2200);
  });
  modalEl.querySelectorAll<HTMLButtonElement>('[data-load-pack]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pack = STUDIO_PACK_CATALOG.find((p) => p.id === btn.dataset.loadPack);
      if (!pack) return;
      const statusNode = modalEl?.querySelector<HTMLElement>(`[data-pack-status="${pack.id}"]`);
      const setStatus = (msg: string) => {
        packStatusMap.set(pack.id, msg);
        if (statusNode) statusNode.textContent = msg;
      };
      if (!getSamplesCdnBaseUrl()) {
        const msg = 'Sample CDN URL is not configured. Set VITE_SAMPLES_CDN_URL or paste your public R2 URL above.';
        setStatus(msg);
        getPlayerBridge()?.notify(msg, 'error', 4500);
        return;
      }
      btn.disabled = true;
      setStatus('Fetching manifest…');
      try {
        const { audioContext, instrumentManager } = audioEngine.nodes();
        const loaded = await loadRemoteStudioPack(audioContext, pack, (prog) => {
          if (prog.stage === 'downloading') setStatus(`Downloading ${prog.loaded + 1}/${prog.total}…`);
          else if (prog.stage === 'decoding') setStatus(`Decoding ${prog.loaded}/${prog.total}…`);
        });
        instrumentManager.registerInstrument(loaded.instrument);
        loadedCustomInstruments = [...loadedCustomInstruments.filter((c) => c.name !== loaded.name), { name: loaded.name, zones: loaded.zoneCount }];
        eventBus.emit('instruments:changed');
        setStatus(`Loaded as ${loaded.name} (${loaded.zoneCount}z)`);
        getPlayerBridge()?.notify(`Loaded sample pack "${loaded.name}" (${loaded.zoneCount} zones)`, 'success', 3500);
        renderMixerModal();
        const details = modalEl?.querySelector<HTMLDetailsElement>('[data-role="r2-packs-details"]');
        if (details) details.open = true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Pack load failed.';
        setStatus(msg);
        getPlayerBridge()?.notify(msg, 'error', 4500);
        btn.disabled = false;
      }
    });
  });
}

export function toggleStudioMixer(force?: boolean): void {
  const open = force ?? !modalEl;
  if (!open) {
    unsubMeter?.();
    unsubMeter = null;
    modalEl?.remove();
    modalEl = null;
    return;
  }
  const mod = getPlayerBridge()?.getModule();
  const savedMix = (mod as unknown as { mix?: ScoreMixState } | null)?.mix;
  if (!pendingMixSnapshotStr) {
    mixState = savedMix ? structuredClone(savedMix) : createDefaultMixState();
    pushMixToWorklet(mixState, sympatheticAmount);
  }

  if (!modalEl) {
    modalEl = document.createElement('div');
    modalEl.className = 'rmt-modal-backdrop open';
    modalEl.addEventListener('click', (e) => {
      if (e.target === modalEl || (e.target as HTMLElement).closest('[data-close]')) toggleStudioMixer(false);
    });
    document.body.appendChild(modalEl);
  }
  renderMixerModal();
  unsubMeter?.();
  unsubMeter = onDspMeter(({ peak, rms }) => {
    const fill = modalEl?.querySelector<HTMLElement>('[data-role="meter-fill"]');
    const txt = modalEl?.querySelector<HTMLElement>('[data-role="lufs-readout"]');
    if (fill) fill.style.width = `${Math.min(100, Math.round(peak * 105))}%`;
    if (txt) {
      const lufs = rms > 1e-6 ? (20 * Math.log10(rms) - 0.691).toFixed(1) : '−∞';
      txt.textContent = `${lufs} LUFS`;
    }
  });
}

export function initStudioAudioAndMixer(): void {
  try {
    const { audioContext, instrumentManager, generalVolumeGainNode } = audioEngine.nodes();
    for (const [name, prog, art, period, bright] of BUILTIN_STUDIO_INSTRUMENTS) {
      instrumentManager.registerInstrument(
        new StudioDspInstrument(audioContext, name, prog, art, () => getOrCreateChannel(name), period, bright, {
          destination: generalVolumeGainNode,
          isChannelAudible: () => isChannelAudible(name),
          onWorkletReady: () => pushMixToWorklet(mixState, sympatheticAmount),
        }),
      );
    }
    eventBus.emit('instruments:changed');
    // Warm up the Rust AudioWorklet gently after the first user gesture unlocks audio.
    const warm = () => {
      void ensureDspWorklet(audioContext, generalVolumeGainNode).then((n) => {
        if (n) pushMixToWorklet(mixState, sympatheticAmount);
      });
    };
    window.addEventListener('pointerdown', warm, { once: true });
  } catch (e) {
    console.warn('[studio-mixer] Instrument registration skipped:', e);
  }

  setBeforeHistoryAction(flushPendingMixSnapshot);
  adoptMixFromActiveModule();
  eventBus.on('score:mutated', ({ reason }) => {
    if (reason !== 'mix') adoptMixFromActiveModule();
  });
  eventBus.on('history:restored', () => adoptMixFromActiveModule());
  eventBus.on('mixer:toggle', (opts) => toggleStudioMixer(opts?.open));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modalEl) {
      const modals = document.querySelectorAll<HTMLElement>('.rmt-modal-backdrop.open');
      if (modals.length === 0 || modals[modals.length - 1] === modalEl) {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleStudioMixer(false);
        return;
      }
    }
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable) return;
    if ((e.key === 'm' || e.key === 'M') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      toggleStudioMixer();
    }
  }, true);
}
