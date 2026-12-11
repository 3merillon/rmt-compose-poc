/**
 * Interactive UI modals for Phase 5:
 *   1. Smart MIDI (.mid) & Scala (.scl) Import Wizard with live A/B audition
 *   2. Universal DAW, Microtonal Tuning & Portable Bundle Export Bridge (+ Web MIDI connect)
 */
import {
  parseMidiBytes,
  interpretMidiToRmt,
  type MidiInterpretResult,
  type MidiPitchMode,
  type MidiPrimeLimit,
  type MidiRhythmGrid,
  type ParsedMidiFile,
} from './midi-import.ts';
import {
  parseScalaScl,
  scalaToRmtScore,
  exportScalaScl,
  exportAnaMarkTun,
  exportMtsSysex,
} from './tuning-files.ts';
import {
  DAW_MIDI_PRESETS,
  exportDawProjectZip,
  exportMusicXml,
  exportMidi2Ump,
  exportPortableRmtZip,
} from './project-exchange.ts';
import { connectWebMidi, getWebMidiTuningMode, setWebMidiTuningMode } from './web-midi.ts';
import { planMidi, encodeMidi } from '../midi/midi-export.ts';
import { auditionNotes, stopAudition } from '../library/audition.ts';
import { saveLocalUserModule } from '../library/pins-store.ts';
import { encodeScoreBinary } from '../wasm/core-bridge.ts';
import { getPlayerBridge } from '../store/player-bridge.ts';
import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml } from '../utils/html-escape.ts';

function triggerDownload(data: Uint8Array | string, filename: string, mime: string): void {
  let blob: Blob;
  if (typeof data === 'string') {
    blob = new Blob([data], { type: mime });
  } else {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    blob = new Blob([copy], { type: mime });
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

let importModal: HTMLDivElement | null = null;
let exportModal: HTMLDivElement | null = null;

export function openMidiImportWizard(): void {
  importModal?.remove();
  let parsed: ParsedMidiFile | null = null;
  let result: MidiInterpretResult | null = null;
  let filename = '';
  let pitchMode: MidiPitchMode = 'adaptive-ji';
  let primeLimit: MidiPrimeLimit = 5;
  let tonicAnchored = true;
  let rhythmGrid: MidiRhythmGrid = 'tuplets';
  let preserveHuman = false;

  const overlay = document.createElement('div');
  overlay.className = 'rmt-modal-backdrop open';
  document.body.appendChild(overlay);
  importModal = overlay;

  const close = () => { stopAudition(); overlay.remove(); importModal = null; };
  const recompute = () => {
    if (!parsed) return;
    result = interpretMidiToRmt(parsed, {
      pitchMode,
      primeLimit,
      tonicAnchored,
      rhythmGrid,
      preserveHumanTiming: preserveHuman,
    });
  };

  const render = () => {
    overlay.innerHTML = `
      <section class="rmt-modal-card wide" role="dialog" aria-modal="true" aria-label="Import MIDI or Scala">
        <div class="rmt-modal-head">
          <h3>Smart MIDI &amp; Scala Importer</h3>
          <button type="button" class="rmt-close-x" data-close>×</button>
        </div>
        <div class="rmt-modal-body">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <button type="button" class="rmt-btn-accent" data-pick>Choose .mid / .midi / .scl file…</button>
            <span class="rmt-lib-foot-muted">${filename ? escapeHtml(filename) : 'Interprets standard or MPE pitch-bent MIDI into clean relational RMT expressions, or imports Scala .scl tuning scales.'}</span>
            <input type="file" accept=".mid,.midi,.scl" data-file style="display:none">
          </div>
          ${parsed && result ? `
            <div class="rmt-field-row">
              <label class="rmt-field"><span>Pitch Interpretation</span>
                <select data-opt="pitchMode">
                  <option value="adaptive-ji" ${pitchMode === 'adaptive-ji' ? 'selected' : ''}>Adaptive Pure Just Intonation</option>
                  <option value="tet-12" ${pitchMode === 'tet-12' ? 'selected' : ''}>Exact 12-TET Relational 2^(k/12)</option>
                  <option value="mpe-rational" ${pitchMode === 'mpe-rational' ? 'selected' : ''}>MPE Pitch-Bend → Pure Ratios</option>
                </select>
              </label>
              ${pitchMode === 'adaptive-ji' ? `
                <label class="rmt-field"><span>Prime Limit</span>
                  <select data-opt="primeLimit">
                    <option value="5" ${primeLimit === 5 ? 'selected' : ''}>5-Limit JI</option>
                    <option value="7" ${primeLimit === 7 ? 'selected' : ''}>7-Limit Septimal</option>
                    <option value="11" ${primeLimit === 11 ? 'selected' : ''}>11-Limit Undecimal</option>
                  </select>
                </label>
              ` : ''}
              <label class="rmt-field"><span>Rhythm Grid</span>
                <select data-opt="grid">
                  <option value="tuplets" ${rhythmGrid === 'tuplets' ? 'selected' : ''}>Smart + Tuplets (/3, /5, /7)</option>
                  <option value="16" ${rhythmGrid === '16' ? 'selected' : ''}>Straight 1/16</option>
                  <option value="32" ${rhythmGrid === '32' ? 'selected' : ''}>Fine 1/32</option>
                  <option value="exact" ${rhythmGrid === 'exact' ? 'selected' : ''}>Exact Raw MIDI Ticks</option>
                </select>
              </label>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:12px">
              ${pitchMode === 'adaptive-ji' ? `<label class="rmt-overflow-check"><input type="checkbox" data-opt="anchored" ${tonicAnchored ? 'checked' : ''}><span>Anchor roots to detected tonic (prevent comma drift)</span></label>` : ''}
              <label class="rmt-overflow-check"><input type="checkbox" data-opt="human" ${preserveHuman ? 'checked' : ''}><span>Preserve micro-timing offsets via <code>~</code></span></label>
            </div>
            <div class="rmt-preflight-box ok">
              <strong>Detected: ${result.stats.noteCount} notes across ${result.stats.trackCount} track(s) · ${result.stats.bpm} BPM · ${escapeHtml(result.stats.timeSignature)} · Tonic ${result.stats.tonicHz} Hz</strong>
              <div>Median pitch adjustment: <strong>${result.stats.medianCentShift}¢</strong> · Max shift: <strong>${result.stats.maxCentShift}¢</strong> · Exact symbolic ratios: <strong>${result.stats.exactPercent}%</strong></div>
            </div>
            <div style="display:flex;gap:7px;flex-wrap:wrap">
              <button type="button" class="rmt-btn-sec" data-play="a">▶ A: Original MIDI Pitch</button>
              <button type="button" class="rmt-btn-sec" data-play="b">▶ B: Interpreted RMT Ratio</button>
              <button type="button" class="rmt-btn-sec" data-play="stop">■ Stop</button>
            </div>
          ` : ''}
        </div>
        <div class="rmt-modal-foot">
          <button type="button" class="rmt-btn-sec" data-close>Cancel</button>
          <button type="button" class="rmt-btn-sec" data-save-lib ${result ? '' : 'disabled'}>Save to My Library</button>
          <button type="button" class="rmt-btn-accent" data-open-ws ${result ? '' : 'disabled'}>Open in Workspace</button>
        </div>
      </section>
    `;

    const fileInput = overlay.querySelector<HTMLInputElement>('[data-file]')!;
    overlay.querySelector('[data-pick]')?.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      filename = f.name;
      const bridge = getPlayerBridge();
      try {
        if (/\.scl$/i.test(f.name)) {
          const scl = parseScalaScl(await f.text());
          const baseHz = bridge?.getModule()?.baseNote.getVariable('frequency')?.valueOf() || 263;
          const score = scalaToRmtScore(scl, baseHz);
          await saveLocalUserModule({
            name: scl.description.slice(0, 64) || f.name.replace(/\.scl$/i, ''),
            kind: 'module',
            description: `Imported Scala tuning (${scl.count} steps, period ${scl.periodCents.toFixed(1)}¢).`,
            tags: ['scala', 'scale-system'],
            noteCount: score.notes.length,
            score,
          });
          bridge?.notify(`Imported Scala scale "${scl.description}" (${scl.count} steps) into My Library!`, 'success', 4500);
          close();
          eventBus.emit('library:openBrowser', { tab: 'local' });
          return;
        }
        parsed = parseMidiBytes(new Uint8Array(await f.arrayBuffer()));
        recompute();
        render();
      } catch (e) {
        bridge?.notify(e instanceof Error ? e.message : 'Import failed.', 'error', 4500);
      }
    });

    overlay.querySelector('[data-opt="pitchMode"]')?.addEventListener('change', (e) => {
      pitchMode = (e.target as HTMLSelectElement).value as MidiPitchMode;
      recompute(); render();
    });
    overlay.querySelector('[data-opt="primeLimit"]')?.addEventListener('change', (e) => {
      primeLimit = Number((e.target as HTMLSelectElement).value) as MidiPrimeLimit;
      recompute(); render();
    });
    overlay.querySelector('[data-opt="grid"]')?.addEventListener('change', (e) => {
      rhythmGrid = (e.target as HTMLSelectElement).value as MidiRhythmGrid;
      recompute(); render();
    });
    overlay.querySelector('[data-opt="anchored"]')?.addEventListener('change', (e) => {
      tonicAnchored = (e.target as HTMLInputElement).checked;
      recompute(); render();
    });
    overlay.querySelector('[data-opt="human"]')?.addEventListener('change', (e) => {
      preserveHuman = (e.target as HTMLInputElement).checked;
      recompute(); render();
    });
    overlay.querySelector('[data-play="a"]')?.addEventListener('click', () => {
      if (result) void auditionNotes('midi-a', result.rawAudition, 10);
    });
    overlay.querySelector('[data-play="b"]')?.addEventListener('click', () => {
      if (result) void auditionNotes('midi-b', result.interpretedAudition, 10);
    });
    overlay.querySelector('[data-play="stop"]')?.addEventListener('click', () => stopAudition());
    overlay.querySelector('[data-open-ws]')?.addEventListener('click', async () => {
      if (!result) return;
      const bridge = getPlayerBridge();
      const existingCount = Object.keys(bridge?.getModule()?.notes ?? {}).filter((k) => k !== '0').length;
      if (existingCount > 0 && !window.confirm(`Replace your current workspace (${existingCount} notes) with "${filename || 'MIDI Import'}"?`)) {
        return;
      }
      await bridge?.loadScoreObject(result.score, filename || 'MIDI Import');
      close();
    });
    overlay.querySelector('[data-save-lib]')?.addEventListener('click', async () => {
      if (!result) return;
      const name = filename.replace(/\.(mid|midi)$/i, '') || 'MIDI Import';
      await saveLocalUserModule({
        name,
        kind: result.stats.noteCount > 24 ? 'piece' : 'module',
        description: `${result.stats.noteCount} notes interpreted via ${pitchMode} (${result.stats.bpm} BPM).`,
        tags: ['midi-import', pitchMode],
        noteCount: result.score.notes.length,
        score: result.score,
      });
      getPlayerBridge()?.notify(`Saved "${name}" to My Library`, 'success');
      close();
    });
  };

  overlay.addEventListener('click', (e) => { if (e.target === overlay || (e.target as HTMLElement).closest('[data-close]')) close(); });
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !overlay.isConnected) return;
    const modals = document.querySelectorAll<HTMLElement>('.rmt-modal-backdrop.open');
    if (modals.length > 0 && modals[modals.length - 1] !== overlay) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    document.removeEventListener('keydown', onKey, true);
    close();
  };
  document.addEventListener('keydown', onKey, true);
  render();
}

export function openExportBridgeModal(): void {
  exportModal?.remove();
  const bridge = getPlayerBridge();
  const mod = bridge?.getModule();
  if (!bridge || !mod) return;

  const overlay = document.createElement('div');
  overlay.className = 'rmt-modal-backdrop open';
  overlay.innerHTML = `
    <section class="rmt-modal-card wide" role="dialog" aria-modal="true" aria-label="Export DAW, Tuning, and Bundles">
      <div class="rmt-modal-head">
        <h3>DAW, Microtonal Tuning &amp; Hardware Bridge</h3>
        <button type="button" class="rmt-close-x" data-close>×</button>
      </div>
      <div class="rmt-modal-body">
        <label class="rmt-field"><span>Export Title</span><input type="text" data-title value="rmt-composition" maxlength="64"></label>

        <strong>1. DAW-Tailored Microtonal MIDI Presets</strong>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:6px">
          ${DAW_MIDI_PRESETS.map((p) => `
            <button type="button" class="rmt-ov-btn" data-midi-preset="${p.id}">
              <span class="rmt-ov-title">${escapeHtml(p.label)}</span>
              <span class="rmt-ov-sub">${escapeHtml(p.note)}</span>
            </button>
          `).join('')}
        </div>

        <strong>2. DAW Exchange, Notation, MIDI 2.0 &amp; Binary Archive</strong>
        <div style="display:flex;flex-wrap:wrap;gap:6px">
          <button type="button" class="rmt-btn-sec" data-exp="dawproject">DAWproject (.dawproject)</button>
          <button type="button" class="rmt-btn-sec" data-exp="musicxml">MusicXML 4.0 (.musicxml)</button>
          <button type="button" class="rmt-btn-sec" data-exp="ump">MIDI 2.0 UMP Pitch 7.9 (.ump)</button>
          <button type="button" class="rmt-btn-sec" data-exp="rmtzip">Portable Bundle (.rmt.zip)</button>
          <button type="button" class="rmt-btn-sec" data-exp="rmtb">Rust Binary Cache (.rmtb)</button>
          <button type="button" class="rmt-btn-accent" data-exp="mixer">Audio WAV / Stems…</button>
        </div>

        <strong>3. Microtonal Tuning Table Exports (auto-extracted from active score)</strong>
        <div style="display:flex;flex-wrap:wrap;gap:6px">
          <button type="button" class="rmt-btn-sec" data-exp="scl">Scala Scale (.scl + .kbm)</button>
          <button type="button" class="rmt-btn-sec" data-exp="tun">AnaMark (.tun v2)</button>
          <button type="button" class="rmt-btn-sec" data-exp="syx">MIDI Tuning Standard (.syx)</button>
        </div>

        <strong>4. Live Web MIDI Keyboard / MPE Input</strong>
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px">
          <button type="button" class="rmt-btn-sec" data-webmidi>Connect MIDI Controller</button>
          <select class="rmt-lib-select" data-wm-mode aria-label="Live MIDI tuning snap">
            <option value="ji-5" ${getWebMidiTuningMode() === 'ji-5' ? 'selected' : ''}>Live Auto-Tune: Pure 5-Limit JI</option>
            <option value="ji-7" ${getWebMidiTuningMode() === 'ji-7' ? 'selected' : ''}>Live Auto-Tune: 7-Limit Septimal</option>
            <option value="12-tet" ${getWebMidiTuningMode() === '12-tet' ? 'selected' : ''}>Standard 12-TET</option>
          </select>
          <span class="rmt-lib-foot-muted" data-wm-status></span>
        </div>
      </div>
      <div class="rmt-modal-foot">
        <button type="button" class="rmt-btn-sec" data-close>Close</button>
      </div>
    </section>
  `;
  document.body.appendChild(overlay);
  exportModal = overlay;
  const onDocKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !overlay.isConnected) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    close();
  };
  const close = () => {
    document.removeEventListener('keydown', onDocKey, true);
    overlay.remove();
    exportModal = null;
  };
  document.addEventListener('keydown', onDocKey, true);
  const slug = () => (overlay.querySelector<HTMLInputElement>('[data-title]')?.value.trim() || 'rmt-composition').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase();
  const title = () => overlay.querySelector<HTMLInputElement>('[data-title]')?.value.trim() || 'RMT Composition';

  overlay.addEventListener('click', (e) => { if (e.target === overlay || (e.target as HTMLElement).closest('[data-close]')) close(); });

  overlay.querySelectorAll<HTMLButtonElement>('[data-midi-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = DAW_MIDI_PRESETS.find((p) => p.id === btn.dataset.midiPreset);
      if (!preset) return;
      const plan = planMidi(mod, { ...preset.options, title: title() });
      const bytes = encodeMidi(plan);
      triggerDownload(bytes, `${slug()}-${preset.id}.mid`, 'audio/midi');
      bridge.notify(`Exported ${preset.label}`, 'success');
    });
  });

  overlay.querySelectorAll<HTMLButtonElement>('[data-exp]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const kind = btn.dataset.exp;
      if (kind === 'mixer') { close(); eventBus.emit('mixer:toggle', { open: true }); return; }
      if (kind === 'dawproject') {
        triggerDownload(exportDawProjectZip(mod, title()), `${slug()}.dawproject`, 'application/zip');
      } else if (kind === 'musicxml') {
        triggerDownload(exportMusicXml(mod, title()), `${slug()}.musicxml`, 'application/vnd.recordare.musicxml+xml');
      } else if (kind === 'ump') {
        triggerDownload(exportMidi2Ump(mod), `${slug()}.ump`, 'application/octet-stream');
      } else if (kind === 'scl') {
        const { scl, kbm, stepCount } = exportScalaScl(mod, title());
        triggerDownload(scl, `${slug()}.scl`, 'text/plain;charset=utf-8');
        triggerDownload(kbm, `${slug()}.kbm`, 'text/plain;charset=utf-8');
        bridge.notify(`Exported ${stepCount}-note Scala .scl and .kbm`, 'success');
        return;
      } else if (kind === 'tun') {
        triggerDownload(exportAnaMarkTun(mod, title()), `${slug()}.tun`, 'text/plain;charset=utf-8');
      } else if (kind === 'syx') {
        triggerDownload(exportMtsSysex(mod, title()), `${slug()}.syx`, 'application/octet-stream');
      } else if (kind === 'rmtb') {
        const encoded = await encodeScoreBinary(JSON.stringify(mod.createModuleJSON()));
        triggerDownload(encoded.bytes, `${slug()}.${encoded.format}`, 'application/octet-stream');
      } else if (kind === 'rmtzip') {
        const encoded = await encodeScoreBinary(JSON.stringify(mod.createModuleJSON())).catch(() => null);
        triggerDownload(exportPortableRmtZip(mod, title(), encoded?.format === 'rmtb' ? encoded.bytes : null), `${slug()}.rmt.zip`, 'application/zip');
      }
      bridge.notify(`Exported ${kind}`, 'success');
    });
  });

  overlay.querySelector('[data-wm-mode]')?.addEventListener('change', (e) => {
    setWebMidiTuningMode((e.target as HTMLSelectElement).value as '12-tet' | 'ji-5' | 'ji-7');
  });
  overlay.querySelector('[data-webmidi]')?.addEventListener('click', async () => {
    const st = overlay.querySelector<HTMLElement>('[data-wm-status]')!;
    try {
      const { inputNames } = await connectWebMidi();
      st.textContent = inputNames.length ? `Connected: ${inputNames.join(', ')}` : 'Web MIDI granted (no input devices plugged in).';
    } catch (e) {
      st.textContent = e instanceof Error ? e.message : 'Web MIDI failed.';
    }
  });
}

export function initInteropModals(): void {
  eventBus.on('midi:openImportWizard', openMidiImportWizard);
  document.getElementById('openExportBridgeBtn')?.addEventListener('click', () => {
    const gw = document.getElementById('general-widget');
    if (gw && getComputedStyle(gw).display !== 'none') {
      document.querySelector<HTMLButtonElement>('.dropdown-button')?.click();
    }
    openExportBridgeModal();
  });
}
