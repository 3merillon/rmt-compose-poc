/**
 * Audio signal graph (ROADMAP.md Phase 5b).
 *
 * Owns every node downstream of the per-note voices and is the single runtime
 * consumer of the `audio.*` settings section. Topology:
 *
 *   voice → voiceGain(env) → [StereoPanner] → instrumentBus ─┬─ dry ───────────────┐
 *                                                            └─ reverbSend ─┐       │
 *   reverbInput → preDelay(DelayNode) → Convolver(algo IR) → reverbReturn(wet) ─────┤
 *                                                                                   ▼
 *                                          masterGain → [limiter] → destination
 *
 * The per-note part (voice → voiceGain → panner) is built by the AudioEngine's
 * `_scheduleNote`; this class exposes `getBus(name)` as the connection point and
 * `panPosition()`/stereo state for the panner.
 *
 * Settings mapping (all default so today's behavior is preserved — reverb/stereo
 * OFF, master 1.0):
 *   audio.masterVolume     → masterGain.gain (ramped)
 *   audio.limiter.enabled  → limiter in/out of the master chain (configured
 *                            −6 dB / knee 6 / ratio 12; a real peak catcher,
 *                            not the old accidental −24 dB heavy compression)
 *   audio.reverb.enabled   → send + return gains (0 when off, click-free)
 *   audio.reverb.wet       → reverbReturn.gain
 *   audio.reverb.preDelayMs→ preDelay.delayTime (live, no IR regen)
 *   audio.reverb.{roomSize,decaySec,damping} → IR regen (debounced 250 ms)
 *   audio.stereo.{enabled,width} → per-voice StereoPanner (applied at schedule)
 *   audio.tempered.enabled → which of a note's two pitches its voice is given
 *                            (applied at schedule; see AudioEngine._scheduleNote)
 */

import type { ChannelMixState, ScoreMixState } from '../model-types.ts';
import { settingsStore, type SettingsChange } from '../settings/settings-store.ts';
import type { Settings } from '../settings/settings-schema.ts';
import { generateImpulseResponse } from './reverb.ts';

const REGEN_DEBOUNCE_MS = 250;

const IR_PRESET_PARAMS: Record<string, { roomSize: number; decaySec: number; damping: number; preDelayMs: number }> = {
  chamber: { roomSize: 0.28, decaySec: 1.05, damping: 0.45, preDelayMs: 10 },
  studio: { roomSize: 0.18, decaySec: 0.65, damping: 0.65, preDelayMs: 6 },
  recital: { roomSize: 0.48, decaySec: 1.65, damping: 0.42, preDelayMs: 16 },
  hall: { roomSize: 0.68, decaySec: 2.45, damping: 0.36, preDelayMs: 24 },
  cathedral: { roomSize: 0.94, decaySec: 4.2, damping: 0.30, preDelayMs: 38 },
  plate: { roomSize: 0.36, decaySec: 2.15, damping: 0.18, preDelayMs: 4 },
  algorithmic: { roomSize: 0.5, decaySec: 1.8, damping: 0.5, preDelayMs: 20 },
};

interface InstrumentBusEntry {
  input: GainNode;
  channelGain: GainNode;
  channelPan: StereoPannerNode | null;
  reverbSend: GainNode;
  delaySend: GainNode;
}

export class AudioGraph {
  declare ctx: BaseAudioContext;
  declare webMixSum: GainNode;
  declare dcBlocker: BiquadFilterNode | null;
  declare tiltLow: BiquadFilterNode | null;
  declare tiltHigh: BiquadFilterNode | null;
  declare ceilingTrim: GainNode;
  declare masterGain: GainNode;
  declare limiter: DynamicsCompressorNode;
  declare peakLimiter: DynamicsCompressorNode;
  declare outputTrim: GainNode;
  declare analyser: AnalyserNode | null;
  declare _meterBuf: Float32Array<ArrayBuffer> | null;
  declare reverbInput: GainNode;
  declare preDelay: DelayNode;
  declare convolver: ConvolverNode;
  declare reverbReturn: GainNode;
  declare delayInput: GainNode;
  declare delayNode: DelayNode | null;
  declare delaySpreadR: DelayNode | null;
  declare delayFeedbackGain: GainNode | null;
  declare delayDamp: BiquadFilterNode | null;
  declare delayReturn: GainNode;
  declare _limiterEnabled: boolean;
  declare _reverbEnabled: boolean;
  declare _studioMix: ScoreMixState | null;
  declare _isChannelAudible: ((instrument: string) => boolean) | null;
  declare _irKey: string;
  declare _irToken: number;
  declare _regenTimer: ReturnType<typeof setTimeout> | null;
  declare _buses: Map<string, InstrumentBusEntry>;
  declare _unsub: () => void;
  declare stereoEnabled: boolean;
  declare stereoWidth: number;
  declare temperedEnabled: boolean;
  declare maxVoices: number;
  constructor(audioContext: BaseAudioContext) {
    const ctx = (this.ctx = audioContext);
    const s: Partial<Settings['audio']> = settingsStore.get('audio') || {};
    const rv: Partial<Settings['audio']['reverb']> = s.reverb || {};
    const st: Partial<Settings['audio']['stereo']> = s.stereo || {};

    this._studioMix = null;
    this._isChannelAudible = null;

    // --- master + WebAudio mix bus (Tilt EQ + Ceiling before masterGain) ----
    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = clamp01(s.masterVolume != null ? s.masterVolume : 1);

    this.webMixSum = ctx.createGain();
    this.ceilingTrim = ctx.createGain();
    this.ceilingTrim.gain.value = 1;
    this.dcBlocker = null;
    this.tiltLow = null;
    this.tiltHigh = null;
    if (typeof ctx.createBiquadFilter === 'function') {
      try {
        const dc = ctx.createBiquadFilter();
        dc.type = 'highpass';
        dc.frequency.value = 18;
        dc.Q.value = Math.SQRT1_2;
        const low = ctx.createBiquadFilter();
        low.type = 'lowshelf';
        low.frequency.value = 250;
        low.gain.value = 0;
        const high = ctx.createBiquadFilter();
        high.type = 'highshelf';
        high.frequency.value = 2500;
        high.gain.value = 0;
        this.webMixSum.connect(dc);
        dc.connect(low);
        low.connect(high);
        high.connect(this.ceilingTrim);
        this.dcBlocker = dc;
        this.tiltLow = low;
        this.tiltHigh = high;
      } catch {
        this.webMixSum.connect(this.ceilingTrim);
      }
    } else {
      this.webMixSum.connect(this.ceilingTrim);
    }
    this.ceilingTrim.connect(this.masterGain);

    this.limiter = ctx.createDynamicsCompressor();
    this._configureLimiter();
    // The musical compressor can still pass peaks above full scale on a dense
    // chord. Catch those with a second lookahead stage before the device clips.
    this.peakLimiter = ctx.createDynamicsCompressor();
    const thresholdDb = -3;
    const ratio = 20;
    this.peakLimiter.threshold.value = thresholdDb;
    this.peakLimiter.knee.value = 0;
    this.peakLimiter.ratio.value = ratio;
    this.peakLimiter.attack.value = 0;
    this.peakLimiter.release.value = 0.1;
    this.outputTrim = ctx.createGain();
    // Cancel Web Audio's automatic makeup gain for a zero-knee compressor.
    // Below threshold the second stage therefore keeps the original level.
    const fullScaleReductionDb = thresholdDb * (1 - 1 / ratio);
    this.outputTrim.gain.value = 10 ** (0.6 * fullScaleReductionDb / 20);
    this.limiter.connect(this.peakLimiter);
    this.peakLimiter.connect(this.outputTrim);

    this.analyser = null;
    this._meterBuf = null;
    if (typeof ctx.createAnalyser === 'function') {
      try {
        const an = ctx.createAnalyser();
        an.fftSize = 1024;
        an.smoothingTimeConstant = 0.6;
        this.analyser = an;
        this._meterBuf = new Float32Array(new ArrayBuffer(1024 * 4));
      } catch {
        this.analyser = null;
        this._meterBuf = null;
      }
    }

    this._limiterEnabled = !(s.limiter && s.limiter.enabled === false); // default ON
    this._connectMasterChain();

    // --- shared reverb send/return -----------------------------------------
    this.reverbInput = ctx.createGain();
    this.preDelay = ctx.createDelay(0.5);
    this.convolver = ctx.createConvolver();
    this.convolver.normalize = true;
    this.reverbReturn = ctx.createGain();

    this.reverbInput.connect(this.preDelay);
    this.preDelay.connect(this.convolver);
    this.convolver.connect(this.reverbReturn);
    this.reverbReturn.connect(this.webMixSum);

    this._reverbEnabled = !!rv.enabled;
    this.reverbReturn.gain.value = this._reverbEnabled ? clamp01(rv.wet != null ? rv.wet : 0.25) : 0;
    this.preDelay.delayTime.value = clampNum(rv.preDelayMs != null ? rv.preDelayMs : 20, 0, 200) / 1000;

    // --- shared stereo feedback delay send/return --------------------------
    this.delayInput = ctx.createGain();
    this.delayReturn = ctx.createGain();
    this.delayReturn.gain.value = 0;
    this.delayNode = null;
    this.delaySpreadR = null;
    this.delayFeedbackGain = null;
    this.delayDamp = null;
    if (typeof ctx.createDelay === 'function') {
      try {
        const dly = ctx.createDelay(1.5);
        dly.delayTime.value = 0.32;
        const fb = ctx.createGain();
        fb.gain.value = 0.28;
        let loopHead: AudioNode = dly;
        if (typeof ctx.createBiquadFilter === 'function') {
          const damp = ctx.createBiquadFilter();
          damp.type = 'lowpass';
          damp.frequency.value = 3000;
          damp.Q.value = 0.5;
          this.delayInput.connect(damp);
          damp.connect(dly);
          dly.connect(fb);
          fb.connect(damp);
          this.delayDamp = damp;
          loopHead = dly;
        } else {
          this.delayInput.connect(dly);
          dly.connect(fb);
          fb.connect(dly);
        }
        if (typeof ctx.createStereoPanner === 'function') {
          const panL = ctx.createStereoPanner();
          panL.pan.value = -0.55;
          const tapL = ctx.createGain();
          tapL.gain.value = 0.75;
          const spreadR = ctx.createDelay(0.1);
          spreadR.delayTime.value = 0.019;
          const panR = ctx.createStereoPanner();
          panR.pan.value = 0.55;
          const tapR = ctx.createGain();
          tapR.gain.value = 0.75;
          loopHead.connect(tapL);
          tapL.connect(panL);
          panL.connect(this.delayReturn);
          loopHead.connect(spreadR);
          spreadR.connect(tapR);
          tapR.connect(panR);
          panR.connect(this.delayReturn);
          this.delaySpreadR = spreadR;
        } else {
          loopHead.connect(this.delayReturn);
        }
        this.delayNode = dly;
        this.delayFeedbackGain = fb;
      } catch {}
    }
    this.delayReturn.connect(this.webMixSum);

    // Remember the params that require an IR re-render.
    this._irKey = irKey(rv);
    this._irToken = 0;
    this._regenTimer = null;
    // Generate an IR up front (even if reverb is off) so the first enable is
    // instant and pop-free. Offline render works while the ctx is suspended.
    this._regenIR(rv);

    // --- stereo -------------------------------------------------------------
    this.stereoEnabled = !!st.enabled;
    this.stereoWidth = clamp01(st.width != null ? st.width : 0.6);

    // --- tempered playback (read by the engine as each voice is scheduled) ---
    this.temperedEnabled = !!(s.tempered && s.tempered.enabled);
    // The voice limit the engine keeps (Settings > Audio > Most voices at once).
    this.maxVoices = Number(s.maxVoices) > 0 ? Number(s.maxVoices) : 256;

    // --- per-instrument buses (created lazily) -----------------------------
    this._buses = new Map();

    this._unsub = settingsStore.subscribe((p) => {
      try { this._onSettings(p); } catch (e) { console.warn('[audio-graph] settings apply failed', e); }
    });
  }

  _configureLimiter() {
    const c = this.limiter;
    const t = this.ctx.currentTime;
    // Peak-catching limiter: gentle threshold, small knee, high ratio, fast.
    try { c.threshold.setValueAtTime(-6, t); } catch { c.threshold.value = -6; }
    try { c.knee.setValueAtTime(6, t); } catch { c.knee.value = 6; }
    try { c.ratio.setValueAtTime(12, t); } catch { c.ratio.value = 12; }
    try { c.attack.setValueAtTime(0.003, t); } catch { c.attack.value = 0.003; }
    try { c.release.setValueAtTime(0.25, t); } catch { c.release.value = 0.25; }
  }

  // Wire masterGain → [limiter] → destination (+ passive analyser tap), honoring the enable flag.
  _connectMasterChain() {
    const dest = this.ctx.destination;
    try { this.masterGain.disconnect(); } catch {}
    try { this.outputTrim.disconnect(); } catch {}
    if (this._limiterEnabled) {
      this.masterGain.connect(this.limiter);
      this.outputTrim.connect(dest);
      if (this.analyser) {
        try { this.outputTrim.connect(this.analyser); } catch {}
      }
    } else {
      this.masterGain.connect(dest);
      if (this.analyser) {
        try { this.masterGain.connect(this.analyser); } catch {}
      }
    }
  }

  private _setParamSmooth(param: AudioParam | undefined | null, target: number, tau = 0.016) {
    if (!param) return;
    if (this.ctx.state !== 'running') {
      try { param.value = target; } catch {}
      return;
    }
    try {
      const now = this.ctx.currentTime;
      param.cancelScheduledValues(now);
      param.setTargetAtTime(target, now, tau);
    } catch {
      try { param.value = target; } catch {}
    }
  }

  private _computeChannelTargets(key: string): {
    gain: number;
    pan: number;
    revSend: number;
    dlySend: number;
  } {
    const mix = this._studioMix;
    if (!mix) {
      return {
        gain: 1,
        pan: 0,
        revSend: this._reverbEnabled ? 1 : 0,
        dlySend: 0,
      };
    }
    const audible = this._isChannelAudible ? this._isChannelAudible(key) : true;
    const rawCh: Partial<ChannelMixState> | undefined =
      mix.channels && Object.hasOwn(mix.channels, key) ? mix.channels[key] : undefined;
    const chGain = clampNum(rawCh?.gain != null ? rawCh.gain : 1, 0, 2);
    const chPan = clampNum(rawCh?.pan != null ? rawCh.pan : 0, -1, 1);
    const rawRev = rawCh?.reverbSend != null ? clamp01(rawCh.reverbSend) : 0.55;
    const rawDly = rawCh?.delaySend != null ? clamp01(rawCh.delaySend) : 0.5;
    if (!audible) {
      return { gain: 0, pan: chPan, revSend: 0, dlySend: 0 };
    }
    const revActive = (mix.reverbWet != null ? mix.reverbWet : 0) > 0.001 || this._reverbEnabled;
    const dlyActive = (mix.delayWet != null ? mix.delayWet : 0) > 0.001;
    // Normalize send so legacy saved channels with 0.26 default still drive the convolver naturally.
    const revSend = revActive ? clampNum(rawRev * 1.5, 0, 1.5) : 0;
    const dlySend = dlyActive ? clampNum(rawDly * 1.4, 0, 1.4) : 0;
    return { gain: chGain, pan: chPan, revSend, dlySend };
  }

  /**
   * The node a voice (or its pitch panner) should connect into for a given
   * instrument. Lazily builds the live channel strip (gain, pan, dry, reverbSend, delaySend).
   */
  getBus(name: string) {
    const key = String(name || '').toLowerCase();
    let entry = this._buses.get(key);
    if (!entry) {
      const input = this.ctx.createGain();
      const channelGain = this.ctx.createGain();
      let channelPan: StereoPannerNode | null = null;
      if (typeof this.ctx.createStereoPanner === 'function') {
        try { channelPan = this.ctx.createStereoPanner(); } catch { channelPan = null; }
      }
      const reverbSend = this.ctx.createGain();
      const delaySend = this.ctx.createGain();
      const t = this._computeChannelTargets(key);
      channelGain.gain.value = t.gain;
      if (channelPan) channelPan.pan.value = t.pan;
      reverbSend.gain.value = t.revSend;
      delaySend.gain.value = t.dlySend;

      input.connect(channelGain);
      const postChannel: AudioNode = channelPan ? (channelGain.connect(channelPan), channelPan) : channelGain;
      postChannel.connect(this.webMixSum); // dry path
      postChannel.connect(reverbSend);
      reverbSend.connect(this.reverbInput);
      postChannel.connect(delaySend);
      delaySend.connect(this.delayInput);

      entry = { input, channelGain, channelPan, reverbSend, delaySend };
      this._buses.set(key, entry);
    }
    return entry.input;
  }

  /**
   * Apply Studio Mixer state live across all WebAudio / Multisample / SF2 / SFZ buses,
   * acoustic space IR convolver, stereo delay, tilt EQ, and ceiling trim.
   */
  applyStudioMix(mix: ScoreMixState, isChannelAudible?: (instrument: string) => boolean): void {
    this._studioMix = mix;
    if (isChannelAudible) this._isChannelAudible = isChannelAudible;

    // 1. Acoustic Space IR + Reverb Return
    const presetName = typeof mix.irPreset === 'string' && Object.hasOwn(IR_PRESET_PARAMS, mix.irPreset)
      ? mix.irPreset
      : 'hall';
    const irParams = IR_PRESET_PARAMS[presetName];
    const revWet = clamp01(mix.reverbWet != null ? mix.reverbWet : 0.25);
    const effectiveWet = revWet > 0.001 ? revWet : (this._reverbEnabled ? clamp01(settingsStore.get('audio')?.reverb?.wet ?? 0.25) : 0);
    this._setParamSmooth(this.reverbReturn.gain, effectiveWet, 0.02);
    this._setParamSmooth(this.preDelay.delayTime, irParams.preDelayMs / 1000, 0.02);
    const nextIrKey = irKey(irParams);
    if (nextIrKey !== this._irKey) {
      this._irKey = nextIrKey;
      this._scheduleRegen(irParams);
    }

    // 2. Stereo Feedback Delay
    const dlyTime = clampNum(mix.delayTimeSec != null ? mix.delayTimeSec : 0.32, 0.02, 1.2);
    const dlyFb = clampNum(mix.delayFeedback != null ? mix.delayFeedback : 0.30, 0, 0.85);
    const dlyWet = clamp01(mix.delayWet != null ? mix.delayWet : 0);
    if (this.delayNode) this._setParamSmooth(this.delayNode.delayTime, dlyTime, 0.025);
    if (this.delayFeedbackGain) this._setParamSmooth(this.delayFeedbackGain.gain, dlyFb, 0.02);
    this._setParamSmooth(this.delayReturn.gain, dlyWet, 0.02);

    // 3. Master Tilt EQ & Ceiling
    const tiltDb = clampNum(mix.masterTiltDb != null ? mix.masterTiltDb : 0, -6, 6);
    if (this.tiltLow) this._setParamSmooth(this.tiltLow.gain, -tiltDb * 0.55, 0.02);
    if (this.tiltHigh) this._setParamSmooth(this.tiltHigh.gain, tiltDb * 0.55, 0.02);
    const ceilDb = clampNum(mix.masterCeilingDb != null ? mix.masterCeilingDb : -1.0, -12, -0.1);
    // Reference -1.0 dBTP as unity; lower ceilings (e.g. -6 dB or sandbox -3 dB) attenuate smoothly + tighten peakLimiter threshold.
    const trimLinear = Math.pow(10, Math.min(0, ceilDb + 1.0) / 20);
    this._setParamSmooth(this.ceilingTrim.gain, trimLinear, 0.02);
    this._setParamSmooth(this.peakLimiter.threshold, Math.min(-1.0, ceilDb - 1.5), 0.02);

    // 4. Per-channel live faders, pan, mute/solo, and reverb/delay sends
    for (const [key, entry] of this._buses.entries()) {
      const t = this._computeChannelTargets(key);
      this._setParamSmooth(entry.channelGain.gain, t.gain, 0.015);
      if (entry.channelPan) this._setParamSmooth(entry.channelPan.pan, t.pan, 0.015);
      this._setParamSmooth(entry.reverbSend.gain, t.revSend, 0.02);
      this._setParamSmooth(entry.delaySend.gain, t.dlySend, 0.02);
    }
  }

  /**
   * Read real-time master Peak & RMS across ALL audio sources (WebAudio, Sampled Piano/Violin,
   * SF2/SFZ, and the Rust DSP AudioWorklet) from the post-master AnalyserNode.
   */
  readMasterLevel(): { peak: number; rms: number } {
    if (!this.analyser || !this._meterBuf || this.ctx.state !== 'running') {
      return { peak: 0, rms: 0 };
    }
    try {
      this.analyser.getFloatTimeDomainData(this._meterBuf);
      let peak = 0;
      let sumSq = 0;
      const buf = this._meterBuf;
      const n = buf.length;
      for (let i = 0; i < n; i++) {
        const v = buf[i];
        const a = v < 0 ? -v : v;
        if (a > peak) peak = a;
        sumSq += v * v;
      }
      return { peak, rms: n > 0 ? Math.sqrt(sumSq / n) : 0 };
    } catch {
      return { peak: 0, rms: 0 };
    }
  }

  /**
   * Normalized pitch pan position in [-1, 1] before width scaling:
   * clamp(log2(f / baseF) / 3, -1, 1). Three octaves span full L↔R.
   */
  panPosition(freq: number, baseF: number) {
    if (!(freq > 0) || !(baseF > 0)) return 0;
    const p = Math.log2(freq / baseF) / 3;
    return p < -1 ? -1 : p > 1 ? 1 : p;
  }

  /** Ramp the master volume (immediate if the ctx isn't running yet). */
  setMasterVolume(value: number) {
    const v = clamp01(value);
    const g = this.masterGain.gain;
    if (this.ctx.state !== 'running') {
      g.value = v;
      return;
    }
    try {
      const now = this.ctx.currentTime;
      // Anchor the CURRENT value at `now` before ramping. cancelScheduledValues
      // alone does not hold the current value: a bare linearRamp would then
      // interpolate from the last *surviving* (past) event and jump on the
      // 2nd+ change. Snapshotting g.value + setValueAtTime fixes the zipper.
      const cur = g.value;
      g.cancelScheduledValues(now);
      g.setValueAtTime(cur, now);
      g.linearRampToValueAtTime(v, now + 0.05);
    } catch {
      g.value = v;
    }
  }

  // --- settings reactions ---------------------------------------------------

  _onSettings({ path, settings }: SettingsChange) {
    // React only to audio changes (path '' is a full reset).
    if (path && path !== '' && !path.startsWith('audio')) return;
    const s: Partial<Settings['audio']> = (settings && settings.audio) || settingsStore.get('audio') || {};
    const rv: Partial<Settings['audio']['reverb']> = s.reverb || {};
    const st: Partial<Settings['audio']['stereo']> = s.stereo || {};
    const now = this.ctx.currentTime;

    // Master volume.
    this.setMasterVolume(s.masterVolume != null ? s.masterVolume : 1);

    // Limiter enable (reconnect only on change to avoid needless clicks).
    const limOn = !(s.limiter && s.limiter.enabled === false);
    if (limOn !== this._limiterEnabled) {
      this._limiterEnabled = limOn;
      this._connectMasterChain();
    }

    // Stereo (applied to newly-scheduled voices).
    this.stereoEnabled = !!st.enabled;
    this.stereoWidth = clamp01(st.width != null ? st.width : 0.6);

    // Tempered playback (likewise: newly-scheduled voices).
    this.temperedEnabled = !!(s.tempered && s.tempered.enabled);
    // The voice limit the engine keeps (Settings > Audio > Most voices at once).
    this.maxVoices = Number(s.maxVoices) > 0 ? Number(s.maxVoices) : 256;

    // Reverb enable + wet + pre-delay (apply from Settings when Studio Mixer hasn't taken over,
    // or when the user explicitly edits Settings → Audio → Reverb).
    this._reverbEnabled = !!rv.enabled;
    const reverbChangedInSettings = !path || path === '' || path.startsWith('audio.reverb');
    if (!this._studioMix || reverbChangedInSettings) {
      const sendTarget = this._reverbEnabled ? 1 : 0;
      for (const [busKey, entry] of this._buses.entries()) {
        const target = this._studioMix && !this._reverbEnabled
          ? this._computeChannelTargets(busKey).revSend
          : sendTarget;
        try { entry.reverbSend.gain.setTargetAtTime(target, now, 0.02); } catch { entry.reverbSend.gain.value = target; }
      }
      const mixWet = this._studioMix ? clamp01(this._studioMix.reverbWet ?? 0) : 0;
      const wet = this._reverbEnabled
        ? clamp01(rv.wet != null ? rv.wet : 0.25)
        : mixWet;
      try { this.reverbReturn.gain.setTargetAtTime(wet, now, 0.02); } catch { this.reverbReturn.gain.value = wet; }
      if (this._reverbEnabled || !this._studioMix) {
        const pd = clampNum(rv.preDelayMs != null ? rv.preDelayMs : 20, 0, 200) / 1000;
        try { this.preDelay.delayTime.setTargetAtTime(pd, now, 0.02); } catch { this.preDelay.delayTime.value = pd; }
        const key = irKey(rv);
        if (key !== this._irKey) {
          this._irKey = key;
          this._scheduleRegen(rv);
        }
      }
    }
  }

  _scheduleRegen(rv: Partial<Settings['audio']['reverb']>) {
    if (this._regenTimer) clearTimeout(this._regenTimer);
    this._regenTimer = setTimeout(() => {
      this._regenTimer = null;
      this._regenIR(rv);
    }, REGEN_DEBOUNCE_MS);
  }

  async _regenIR(rv: Partial<Settings['audio']['reverb']>) {
    const token = ++this._irToken;
    try {
      const ir = await generateImpulseResponse(this.ctx, {
        roomSize: rv.roomSize != null ? rv.roomSize : 0.5,
        decaySec: rv.decaySec != null ? rv.decaySec : 1.8,
        damping: rv.damping != null ? rv.damping : 0.5,
      });
      // Ignore stale renders (a newer change superseded this one).
      if (token === this._irToken) this.convolver.buffer = ir;
    } catch (e) {
      console.warn('[audio-graph] reverb IR generation failed', e);
    }
  }

  /** Tear down (not used by the singleton, but keeps the class self-contained). */
  dispose() {
    try { this._unsub && this._unsub(); } catch {}
    if (this._regenTimer) { clearTimeout(this._regenTimer); this._regenTimer = null; }
  }
}

// Params that require a fresh impulse response (pre-delay/wet are live).
function irKey(rv: Partial<Settings['audio']['reverb']>) {
  const r = rv || {};
  return `${r.roomSize != null ? r.roomSize : 0.5}|${r.decaySec != null ? r.decaySec : 1.8}|${r.damping != null ? r.damping : 0.5}`;
}

function clamp01(v: number) {
  v = Number(v);
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clampNum(v: number, lo: number, hi: number) {
  v = Number(v);
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}
