//! RMT DSP — Pure-pitch stereo synthesis & mastering engine compiled to standalone WASM.
//!
//! Zero external crates so `rmt_dsp.wasm` compiles cleanly for `wasm32-unknown-unknown`
//! and instantiates directly inside a browser `AudioWorkletProcessor` OR offline worker
//! with identical, bit-deterministic floating-point behavior.
//!
//! Programs:
//!   0 — Studio Grand (velocity-shaped harmonic strike + brightness decay + sympathetic bloom)
//!   1 — Virtual Analog (PolyBLEP saw/pulse + Cytomic ZDF 2-pole lowpass SVF)
//!   2 — Through-Zero 4-Op FM (exact integer modulator ratios, tine/bell envelope)
//!   3 — Pure Pipe Organ (exact harmonic drawbars incl. optional septimal 7th stop)
//!   4 — Retunable Spectral Synth (stretches harmonic partials to `spectral_period`, e.g. 3.0 for Bohlen-Pierce)
//!   5 — Plucked/Bowed Waveguide (fractional-delay modal string)

use core::f64::consts::TAU;

const MAX_VOICES: usize = 96;
const MAX_BLOCK: usize = 512;
const FDN_LEN: [usize; 4] = [1487, 1823, 2179, 2633];
const WG_SLOTS: usize = 24;

#[derive(Clone, Copy)]
struct Voice {
    active: bool,
    releasing: bool,
    id: u32,
    program: u8,
    freq: f64,
    phase: f64,
    phase2: f64,
    phase3: f64,
    gain: f32,
    pan_l: f32,
    pan_r: f32,
    brightness: f32,
    attack_sec: f32,
    decay_sec: f32,
    sustain: f32,
    release_sec: f32,
    env: f32,
    rel_start_env: f32,
    age_sec: f64,
    rel_sec: f64,
    vib_depth_cents: f32,
    vib_rate_hz: f32,
    vib_phase: f64,
    rev_send: f32,
    dly_send: f32,
    spec_r2: f64,
    spec_r3: f64,
    // Cytomic ZDF SVF state
    ic1eq: f32,
    ic2eq: f32,
    // Just-tuned sympathetic resonator state (2-pole bandpass resonator at voice freq)
    sym_y1: f32,
    sym_y2: f32,
    // Compact waveguide delay cursor + cached pole-compensated period (recomputed only when pitch or release state changes)
    wg_slot: u8,
    wg_pos: u16,
    wg_lp: f32,
    wg_period: f64,
    wg_cached_freq: f64,
    wg_cached_releasing: bool,
    wg_ctrl: u8,
}

impl Voice {
    const fn empty() -> Self {
        Self {
            active: false,
            releasing: false,
            id: 0,
            program: 0,
            freq: 263.0,
            phase: 0.0,
            phase2: 0.0,
            phase3: 0.0,
            gain: 0.0,
            pan_l: 0.7071,
            pan_r: 0.7071,
            brightness: 0.75,
            attack_sec: 0.005,
            decay_sec: 0.4,
            sustain: 0.6,
            release_sec: 0.22,
            env: 0.0,
            rel_start_env: 0.0,
            age_sec: 0.0,
            rel_sec: 0.0,
            vib_depth_cents: 0.0,
            vib_rate_hz: 5.2,
            vib_phase: 0.0,
            rev_send: 0.25,
            dly_send: 0.0,
            spec_r2: 2.0,
            spec_r3: 3.0,
            ic1eq: 0.0,
            ic2eq: 0.0,
            sym_y1: 0.0,
            sym_y2: 0.0,
            wg_slot: 0,
            wg_pos: 0,
            wg_lp: 0.0,
            wg_period: 100.0,
            wg_cached_freq: 0.0,
            wg_cached_releasing: false,
            wg_ctrl: 0,
        }
    }
}

#[inline]
fn poly_blep(t: f64, dt: f64) -> f64 {
    if t < dt {
        let x = t / dt;
        x + x - x * x - 1.0
    } else if t > 1.0 - dt {
        let x = (t - 1.0) / dt;
        x * x + x + x + 1.0
    } else {
        0.0
    }
}

#[inline]
fn flush_denorm(x: f32) -> f32 {
    if !x.is_finite() || x.abs() < 1.0e-20 { 0.0 } else { x }
}

pub struct DspEngine {
    sr: f64,
    inv_sr: f32,
    inv_sr_f64: f64,
    sym_r: f32,
    dc_r: f32,
    tilt_alpha: f32,
    lim_rel_alpha: f32,
    voices: Vec<Voice>,
    wg_len: usize,
    wg_bufs: Vec<f32>, // WG_SLOTS * wg_len
    rng: u32,
    // Reverb (4-line Hadamard FDN)
    fdn: [Vec<f32>; 4],
    fdn_idx: [usize; 4],
    fdn_lp: [f32; 4],
    rev_feedback: f32,
    rev_damp: f32,
    rev_wet: f32,
    rev_active: bool,
    // Stereo delay
    dly_len: usize,
    dly_l: Vec<f32>,
    dly_r: Vec<f32>,
    dly_idx: usize,
    dly_samples: usize,
    dly_feedback: f32,
    dly_wet: f32,
    dly_active: bool,
    // Sympathetic resonance excitation amount & zero-DC delay taps
    sym_amount: f32,
    prev_bus_mono: f32,
    prev_excite1: f32,
    prev_excite2: f32,
    // Master tilt EQ + ceiling limiter + meters
    master_gain: f32,
    tilt_db: f32,
    tilt_lp_l: f32,
    tilt_lp_r: f32,
    ceiling: f32,
    lim_env: f32,
    dc_x_l: f32,
    dc_y_l: f32,
    dc_x_r: f32,
    dc_y_r: f32,
    meter_peak: f32,
    meter_rms: f32,
    // Interleaved/planar export scratch buffers for zero-copy JS reading
    out_l: [f32; MAX_BLOCK],
    out_r: [f32; MAX_BLOCK],
}

#[inline]
fn finite_clamp_f32(v: f32, lo: f32, hi: f32, fallback: f32) -> f32 {
    if v.is_finite() { v.clamp(lo, hi) } else { fallback }
}

#[inline]
fn finite_clamp_f64(v: f64, lo: f64, hi: f64, fallback: f64) -> f64 {
    if v.is_finite() { v.clamp(lo, hi) } else { fallback }
}

/// Phase-delay compensated Karplus-Strong delay period (in samples) solved on the
/// decaying modal pole `z = r * exp(j * omega)` of the 1-pole loop low-pass filter
/// `H(z) = damp / (1 - (1 - damp) * z^-1)` and linear fractional-delay tap.
#[inline]
fn ks_compensated_period(sr: f64, freq: f64, brightness: f32, decay: f64, wg_len: usize) -> f64 {
    let damp = (0.22 + 0.55 * brightness) as f64;
    let a = 1.0 - damp;
    let omega = TAU * freq / sr;
    let max_p = (wg_len.saturating_sub(3)).max(4) as f64;
    if omega <= 1.0e-5 {
        return (sr / freq - a / (1.0 - a)).clamp(4.0, max_p);
    }
    let cos_w = omega.cos();
    let sin_w = omega.sin();
    let n_ideal = sr / freq;
    let mut r = 1.0_f64;
    let mut period = n_ideal.clamp(4.0, max_p);
    for _ in 0..8 {
        let ar = (a / r).min(0.9999);
        let h_re = 1.0 - ar * cos_w;
        let h_im = ar * sin_w;
        let h_mag = damp / (h_re * h_re + h_im * h_im).sqrt().max(1.0e-9);
        let lp_delay = h_im.atan2(h_re) / omega;
        let rem = (n_ideal - lp_delay).clamp(4.0, max_p);
        let pi = rem.floor();
        let phi = (rem - pi) * omega;
        let sp = phi.sin();
        let swp = (omega - phi).sin();
        let denom = r * sp + swp;
        let frac = if denom.abs() > 1.0e-12 { (r * sp / denom).clamp(0.0, 0.999999) } else { rem - pi };
        let fr = frac / r;
        let l_re = (1.0 - frac) + fr * cos_w;
        let l_im = fr * sin_w;
        let l_mag = (l_re * l_re + l_im * l_im).sqrt().max(1.0e-9);
        period = (pi + frac).clamp(4.0, max_p);
        let loop_gain = (decay * h_mag * l_mag).clamp(0.02, 1.0);
        r = loop_gain.powf(1.0 / pi.max(1.0)).clamp(0.75, 1.0);
    }
    period
}

impl DspEngine {
    pub fn new(sample_rate: f64) -> Self {
        let sr = finite_clamp_f64(sample_rate, 8_000.0, 192_000.0, 48_000.0);
        let scale = (sr / 48_000.0).clamp(0.25, 2.5);
        let wg_len = ((sr / 16.0).ceil() as usize + 8).clamp(4096, 12_288);
        let dly_len = (sr.ceil() as usize).clamp(8_000, 192_000);
        let inv_sr_f64 = 1.0 / sr;
        Self {
            sr,
            inv_sr: inv_sr_f64 as f32,
            inv_sr_f64,
            sym_r: (-1.0_f64 / (0.026 * sr)).exp() as f32,
            dc_r: (-TAU * 11.5 / sr).exp() as f32,
            tilt_alpha: (1.0 - (-TAU * 980.0 / sr).exp()) as f32,
            lim_rel_alpha: (1.0 - (-1.0 / (0.0115 * sr)).exp()) as f32,
            voices: vec![Voice::empty(); MAX_VOICES],
            wg_len,
            wg_bufs: vec![0.0; WG_SLOTS * wg_len],
            rng: 0x1234_5679,
            fdn: [
                vec![0.0; ((FDN_LEN[0] as f64) * scale) as usize],
                vec![0.0; ((FDN_LEN[1] as f64) * scale) as usize],
                vec![0.0; ((FDN_LEN[2] as f64) * scale) as usize],
                vec![0.0; ((FDN_LEN[3] as f64) * scale) as usize],
            ],
            fdn_idx: [0; 4],
            fdn_lp: [0.0; 4],
            rev_feedback: 0.78,
            rev_damp: 0.42,
            rev_wet: 0.24,
            rev_active: false,
            dly_len,
            dly_l: vec![0.0; dly_len],
            dly_r: vec![0.0; dly_len],
            dly_idx: 0,
            dly_samples: ((sr * 0.32) as usize).clamp(64, dly_len - 1),
            dly_feedback: 0.28,
            dly_wet: 0.0,
            dly_active: false,
            sym_amount: 0.045,
            prev_bus_mono: 0.0,
            prev_excite1: 0.0,
            prev_excite2: 0.0,
            master_gain: 0.9,
            tilt_db: 0.0,
            tilt_lp_l: 0.0,
            tilt_lp_r: 0.0,
            ceiling: 0.891_25, // -1.0 dBTP
            lim_env: 1.0,
            dc_x_l: 0.0,
            dc_y_l: 0.0,
            dc_x_r: 0.0,
            dc_y_r: 0.0,
            meter_peak: 0.0,
            meter_rms: 0.0,
            out_l: [0.0; MAX_BLOCK],
            out_r: [0.0; MAX_BLOCK],
        }
    }

    #[inline]
    fn next_noise(&mut self) -> f32 {
        let mut x = self.rng;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.rng = x;
        ((x as i32) as f32) * (1.0 / 2_147_483_648.0)
    }

    pub fn set_space_preset(&mut self, preset: u8, wet: f32) {
        let (fb, damp) = match preset {
            0 => (0.68, 0.48), // chamber
            1 => (0.56, 0.58), // studio wood room
            2 => (0.78, 0.40), // recital hall
            3 => (0.86, 0.34), // concert scoring hall
            4 => (0.93, 0.26), // cathedral
            5 => (0.83, 0.16), // vintage plate
            _ => (0.76, 0.45),
        };
        self.rev_feedback = fb;
        self.rev_damp = damp;
        self.rev_wet = finite_clamp_f32(wet, 0.0, 1.0, self.rev_wet);
    }

    pub fn set_delay(&mut self, time_sec: f32, feedback: f32, wet: f32) {
        let t = finite_clamp_f32(time_sec, 0.02, 0.95, 0.32) as f64;
        self.dly_samples = ((self.sr * t) as usize).clamp(32, self.dly_len - 1);
        self.dly_feedback = finite_clamp_f32(feedback, 0.0, 0.85, self.dly_feedback);
        self.dly_wet = finite_clamp_f32(wet, 0.0, 1.0, self.dly_wet);
    }

    pub fn set_master(&mut self, gain: f32, tilt_db: f32, ceiling_linear: f32, sym_amount: f32) {
        self.master_gain = finite_clamp_f32(gain, 0.0, 2.0, self.master_gain);
        self.tilt_db = finite_clamp_f32(tilt_db, -6.0, 6.0, self.tilt_db);
        self.ceiling = finite_clamp_f32(ceiling_linear, 0.1, 0.999, self.ceiling);
        self.sym_amount = finite_clamp_f32(sym_amount, 0.0, 0.18, self.sym_amount);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn note_on(
        &mut self,
        id: u32,
        program: u8,
        freq: f64,
        gain: f32,
        pan: f32,
        brightness: f32,
        attack_sec: f32,
        release_sec: f32,
        rev_send: f32,
        dly_send: f32,
        vib_depth_cents: f32,
        vib_rate_hz: f32,
        spectral_period: f64,
    ) {
        if program > 5 || !freq.is_finite() || freq < 16.0 || freq > self.sr * 0.45 || !gain.is_finite() || gain <= 0.0 {
            return;
        }
        // Pick first inactive slot, else steal quietest releasing voice, else quietest overall.
        let mut slot = None;
        for (i, v) in self.voices.iter().enumerate() {
            if !v.active {
                slot = Some(i);
                break;
            }
        }
        let idx = slot.unwrap_or_else(|| {
            let mut best = 0usize;
            let mut best_score = f32::MAX;
            for (i, v) in self.voices.iter().enumerate() {
                let score = if v.releasing { v.env * 0.25 } else { v.env + 1.0 };
                if score < best_score {
                    best_score = score;
                    best = i;
                }
            }
            best
        });

        let p = (finite_clamp_f32(pan, -1.0, 1.0, 0.0) + 1.0) * 0.25 * core::f32::consts::PI;
        let safe_brightness = finite_clamp_f32(brightness, 0.05, 1.0, 0.75);
        let (decay_sec, sustain, def_atk, def_rel) = match program {
            0 => (2.4_f32 * (261.6 / freq.clamp(40.0, 2000.0) as f32).powf(0.55), 0.08, 0.003, 0.24),
            1 => (0.28, 0.72, 0.008, 0.16),
            2 => (1.5, 0.18, 0.002, 0.28),
            3 => (0.05, 1.0, 0.022, 0.09),
            4 => (0.5, 0.78, 0.025, 0.35),
            _ => (2.0, 0.12, 0.002, 0.3),
        };

        let mut wg_slot = 0u8;
        let mut wg_init_pos = 0u16;
        let mut wg_init_period = 100.0f64;
        if program == 5 {
            // Release the voice slot we are about to overwrite so its waveguide slot can be reused immediately.
            self.voices[idx].active = false;
            let mut in_use = [false; WG_SLOTS];
            for v in &self.voices {
                if v.active && v.program == 5 && (v.wg_slot as usize) < WG_SLOTS {
                    in_use[v.wg_slot as usize] = true;
                }
            }
            let free_slot = in_use.iter().position(|&used| !used);
            let chosen = if let Some(s) = free_slot {
                s
            } else {
                let mut quiet_idx: Option<usize> = None;
                let mut quiet_env = f32::MAX;
                for (i, v) in self.voices.iter().enumerate() {
                    if v.active && v.program == 5 && v.env < quiet_env {
                        quiet_env = v.env;
                        quiet_idx = Some(i);
                    }
                }
                if let Some(qi) = quiet_idx {
                    let s = (self.voices[qi].wg_slot as usize).min(WG_SLOTS - 1);
                    self.voices[qi].active = false;
                    s
                } else {
                    0
                }
            };
            wg_slot = chosen as u8;
            let wg_len = self.wg_len;
            wg_init_period = ks_compensated_period(self.sr, freq, safe_brightness, 0.9965, wg_len);
            let pi = wg_init_period as usize;
            let seed_len = (pi + 1).min(wg_len - 1);
            let base = chosen * wg_len;
            self.wg_bufs[base..base + wg_len].fill(0.0);
            let mut sum = 0.0f32;
            for k in 0..seed_len {
                let s = self.next_noise();
                self.wg_bufs[base + k] = s;
                sum += s;
            }
            let mean = sum / (seed_len as f32);
            for k in 0..seed_len {
                self.wg_bufs[base + k] -= mean;
            }
            // Start write cursor immediately past the seeded noise so the backward delay tap
            // reads indices [0..seed_len) instead of zeros overwriting the pluck burst.
            wg_init_pos = (seed_len % wg_len) as u16;
        }

        let safe_spectral_period = finite_clamp_f64(spectral_period, 1.25, 4.0, 2.0);
        let spec_r2 = safe_spectral_period;
        let spec_r3 = 3.0_f64.powf(safe_spectral_period.log2());

        self.voices[idx] = Voice {
            active: true,
            releasing: false,
            id,
            program,
            freq,
            phase: 0.0,
            phase2: 0.0,
            phase3: 0.0,
            gain: finite_clamp_f32(gain, 0.0, 1.5, 0.25),
            pan_l: p.cos(),
            pan_r: p.sin(),
            brightness: safe_brightness,
            attack_sec: if attack_sec.is_finite() && attack_sec > 0.0 { attack_sec.clamp(0.002, 10.0) } else { def_atk },
            decay_sec,
            sustain,
            release_sec: if release_sec.is_finite() && release_sec > 0.0 { release_sec.clamp(0.012, 20.0) } else { def_rel },
            env: 0.0,
            rel_start_env: 0.0,
            age_sec: 0.0,
            rel_sec: 0.0,
            vib_depth_cents: finite_clamp_f32(vib_depth_cents, 0.0, 100.0, 0.0),
            vib_rate_hz: finite_clamp_f32(vib_rate_hz, 0.2, 16.0, 5.2),
            vib_phase: 0.0,
            rev_send: finite_clamp_f32(rev_send, 0.0, 1.0, 0.0),
            dly_send: finite_clamp_f32(dly_send, 0.0, 1.0, 0.0),
            spec_r2,
            spec_r3,
            ic1eq: 0.0,
            ic2eq: 0.0,
            sym_y1: 0.0,
            sym_y2: 0.0,
            wg_slot,
            wg_pos: wg_init_pos,
            wg_lp: 0.0,
            wg_period: wg_init_period,
            wg_cached_freq: freq,
            wg_cached_releasing: false,
            wg_ctrl: 0,
        };
    }

    pub fn note_off(&mut self, id: u32) {
        for v in &mut self.voices {
            if v.active && !v.releasing && v.id == id {
                v.releasing = true;
                v.rel_start_env = v.env;
                v.rel_sec = 0.0;
            }
        }
    }

    pub fn panic(&mut self) {
        for v in &mut self.voices {
            v.active = false;
            v.env = 0.0;
            v.wg_lp = 0.0;
            v.ic1eq = 0.0;
            v.ic2eq = 0.0;
            v.sym_y1 = 0.0;
            v.sym_y2 = 0.0;
        }
        self.wg_bufs.fill(0.0);
        for line in &mut self.fdn { line.fill(0.0); }
        self.fdn_idx = [0; 4];
        self.fdn_lp = [0.0; 4];
        self.rev_active = false;
        self.dly_l.fill(0.0);
        self.dly_r.fill(0.0);
        self.dly_idx = 0;
        self.dly_active = false;
        self.prev_bus_mono = 0.0;
        self.prev_excite1 = 0.0;
        self.prev_excite2 = 0.0;
        self.tilt_lp_l = 0.0;
        self.tilt_lp_r = 0.0;
        self.dc_x_l = 0.0;
        self.dc_y_l = 0.0;
        self.dc_x_r = 0.0;
        self.dc_y_r = 0.0;
        self.lim_env = 1.0;
        self.meter_peak = 0.0;
        self.meter_rms = 0.0;
    }

    pub fn render_block(&mut self, frames: usize) {
        let n = frames.min(MAX_BLOCK);
        let inv_sr = self.inv_sr;
        let inv_sr_f64 = self.inv_sr_f64;
        let sr = self.sr;
        let nyq = sr * 0.45;
        let sym_r = self.sym_r as f64;
        let sym_in_scale = (1.0 - self.sym_r) * 0.5;
        let dc_r = self.dc_r;
        let a_tilt = self.tilt_alpha;
        let lim_rel = self.lim_rel_alpha;
        let wg_len = self.wg_len;
        let dly_len = self.dly_len;
        let dly_on = self.dly_wet > 0.0005;
        if dly_on {
            self.dly_active = true;
        } else if self.dly_active {
            self.dly_l.fill(0.0);
            self.dly_r.fill(0.0);
            self.dly_idx = 0;
            self.dly_active = false;
        }
        let rev_on = self.rev_wet > 0.0005;
        if rev_on {
            self.rev_active = true;
        } else if self.rev_active {
            for line in &mut self.fdn { line.fill(0.0); }
            self.fdn_idx = [0; 4];
            self.fdn_lp = [0.0; 4];
            self.rev_active = false;
        }
        let tilt_lin = (self.tilt_db * 0.055).clamp(-0.4, 0.4);
        let mut peak = 0.0f32;
        let mut sum_sq = 0.0f32;

        for s in 0..n {
            let mut dry_l = 0.0f32;
            let mut dry_r = 0.0f32;
            let mut rev_in = 0.0f32;
            let mut dly_in_l = 0.0f32;
            let mut dly_in_r = 0.0f32;
            let excite = self.prev_bus_mono * self.sym_amount;
            let sym_drive = ((excite - self.prev_excite2) * sym_in_scale) as f64;

            for v in &mut self.voices {
                if !v.active {
                    continue;
                }
                // Envelope update
                if !v.releasing {
                    let atk = v.attack_sec as f64;
                    if v.age_sec < atk {
                        v.env = (v.age_sec / atk).clamp(0.0, 1.0) as f32;
                    } else {
                        let d_age = v.age_sec - atk;
                        let k = (-3.2 * d_age / (v.decay_sec as f64).max(0.01)).exp() as f32;
                        v.env = v.sustain + (1.0 - v.sustain) * k;
                    }
                    v.age_sec += inv_sr_f64;
                } else {
                    let rel = (v.release_sec as f64).max(0.012);
                    let k = (-6.9 * v.rel_sec / rel).exp() as f32;
                    v.env = v.rel_start_env * k;
                    v.rel_sec += inv_sr_f64;
                    if v.env < 1.0e-4 && (v.sym_y1.abs() < 1.0e-4 || v.rel_sec > (v.release_sec as f64).max(0.05) * 3.0 + 1.0) {
                        v.active = false;
                        continue;
                    }
                }

                // Pure phase lock unless vibrato depth > 0.
                let mut f = v.freq;
                if v.vib_depth_cents > 0.001 && v.age_sec > 0.08 {
                    let vib = (v.vib_phase * TAU).sin();
                    v.vib_phase = (v.vib_phase + (v.vib_rate_hz as f64) * inv_sr_f64) % 1.0;
                    f *= 2.0_f64.powf((v.vib_depth_cents as f64) * vib / 1200.0);
                }
                let dt = (f * inv_sr_f64).min(0.45);
                let ph = v.phase;
                v.phase = (ph + dt) % 1.0;
                let w = ph * TAU;

                let raw = match v.program {
                    0 => {
                        // Studio Grand: pitch-balanced harmonic stack with fast upper-partial decay
                        let bright_env = ((v.brightness as f64) * (-2.8 * v.age_sec).exp()).clamp(0.06, 1.0) as f32;
                        let p1 = w.sin() as f32;
                        let p2 = if f * 2.0 < nyq { (2.0 * w).sin() as f32 * (0.46 * (0.4 + 0.6 * bright_env)) } else { 0.0 };
                        let p3 = if f * 3.0 < nyq { (3.0 * w).sin() as f32 * (0.24 * bright_env) } else { 0.0 };
                        let p4 = if f * 4.0 < nyq { (4.0 * w).sin() as f32 * (0.14 * bright_env * bright_env) } else { 0.0 };
                        let p5 = if f * 5.0 < nyq { (5.0 * w).sin() as f32 * (0.08 * bright_env * bright_env) } else { 0.0 };
                        let p6 = if f * 6.0 < nyq { (6.0 * w).sin() as f32 * (0.045 * bright_env * bright_env) } else { 0.0 };
                        // Subtle wooden hammer transient (<14 ms)
                        let thump = if v.age_sec < 0.014 && f * 2.5 < nyq {
                            ((1.0 - v.age_sec / 0.014) as f32) * ((w * 2.5).cos() as f32) * 0.14 * v.brightness
                        } else { 0.0 };
                        // Zero-DC just-tuned sympathetic bandpass resonator locked to exact voice frequency
                        let omega = TAU * dt;
                        let sym = (2.0 * sym_r * omega.cos()) * (v.sym_y1 as f64) - (sym_r * sym_r) * (v.sym_y2 as f64) + sym_drive;
                        v.sym_y2 = flush_denorm(v.sym_y1);
                        v.sym_y1 = flush_denorm((sym as f32).clamp(-0.8, 0.8));
                        let sym_gate = if v.releasing { (v.env * 4.0).min(1.0) } else { 1.0 };
                        (p1 + p2 + p3 + p4 + p5 + p6 + thump) * 0.62 * v.env + v.sym_y1 * 0.55 * sym_gate
                    }
                    1 => {
                        // PolyBLEP Virtual Analog saw + ZDF SVF lowpass
                        let saw = (2.0 * ph - 1.0 - poly_blep(ph, dt)) as f32;
                        let cut = ((f as f32) * (1.8 + 8.5 * v.brightness * (0.35 + 0.65 * v.env))).clamp(90.0, (sr as f32) * 0.42);
                        let g = (core::f32::consts::PI * cut * inv_sr).tan();
                        let k = 0.65f32;
                        let a1 = 1.0 / (1.0 + g * (g + k));
                        let a2 = g * a1;
                        let a3 = g * a2;
                        let v3 = saw - v.ic2eq;
                        let v1 = a1 * v.ic1eq + a2 * v3;
                        let v2 = v.ic2eq + a2 * v.ic1eq + a3 * v3;
                        v.ic1eq = flush_denorm(2.0 * v1 - v.ic1eq);
                        v.ic2eq = flush_denorm(2.0 * v2 - v.ic2eq);
                        v2 * 0.58 * v.env
                    }
                    2 => {
                        // Through-zero 4-op FM electric piano / harmonic bell with upper-register index roll-off
                        let fm_lo = 0.16 * sr;
                        let fm_hi = 0.35 * sr;
                        let fm_scale = if f <= fm_lo {
                            1.0_f64
                        } else if f >= fm_hi {
                            0.0_f64
                        } else {
                            (fm_hi - f) / (fm_hi - fm_lo)
                        };
                        let idx1 = 2.2 * (v.brightness as f64) * (-3.6 * v.age_sec).exp() * fm_scale;
                        let idx2 = 0.65 * (v.brightness as f64) * (-9.0 * v.age_sec).exp() * fm_scale;
                        let m2 = (w * 7.0).sin() * idx2;
                        let m1 = (w * 2.0 + m2).sin() * idx1;
                        let c1 = (w + m1).sin() as f32;
                        let c2 = if f * 3.0 < nyq {
                            (w * 3.0).sin() as f32 * 0.08 * ((-5.0 * v.age_sec).exp() as f32)
                        } else {
                            0.0
                        };
                        (c1 * 0.72 + c2) * v.env
                    }
                    3 => {
                        // Exact harmonic drawbar pipe organ (no detuned beating, band-limited per partial)
                        let br = v.brightness as f64;
                        let mut acc = w.sin() * 0.52;
                        if f * 2.0 < nyq { acc += (2.0 * w).sin() * 0.30; }
                        if f * 3.0 < nyq { acc += (3.0 * w).sin() * 0.20 * br; }
                        if f * 4.0 < nyq { acc += (4.0 * w).sin() * 0.16 * br; }
                        if f * 5.0 < nyq { acc += (5.0 * w).sin() * 0.10 * br; }
                        if f * 6.0 < nyq { acc += (6.0 * w).sin() * 0.06 * br; }
                        if f * 8.0 < nyq { acc += (8.0 * w).sin() * 0.05 * br; }
                        (acc as f32) * 0.72 * v.env
                    }
                    4 => {
                        // Retunable spectral additive synth (precomputed stretched partial ratios, muted above Nyquist)
                        let s1 = w.sin() as f32 * 0.62;
                        let s2 = if dt * v.spec_r2 < 0.45 {
                            v.phase2 = (v.phase2 + dt * v.spec_r2) % 1.0;
                            (v.phase2 * TAU).sin() as f32 * 0.28 * v.brightness
                        } else {
                            0.0
                        };
                        let s3 = if dt * v.spec_r3 < 0.45 {
                            v.phase3 = (v.phase3 + dt * v.spec_r3) % 1.0;
                            (v.phase3 * TAU).sin() as f32 * 0.16 * v.brightness
                        } else {
                            0.0
                        };
                        (s1 + s2 + s3) * v.env
                    }
                    _ => {
                        if sr / f < 6.5 {
                            // High-register pure band-limited sine pluck where short delay lines hit lower clamp.
                            (w.sin() as f32) * ((-12.0 * v.age_sec).exp() as f32) * 0.55 * v.env
                        } else {
                            // Phase-delay compensated Karplus-Strong waveguide (H5).
                            // Period is solved once at note-on and only refreshed on release or every 8 samples when vibrato modulates pitch.
                            let decay = if v.releasing { 0.965f32 } else { 0.9965f32 };
                            if v.releasing != v.wg_cached_releasing {
                                v.wg_period = ks_compensated_period(sr, f, v.brightness, decay as f64, wg_len);
                                v.wg_cached_freq = f;
                                v.wg_cached_releasing = v.releasing;
                                v.wg_ctrl = 7;
                            } else if f != v.wg_cached_freq {
                                if v.wg_ctrl == 0 {
                                    v.wg_period = ks_compensated_period(sr, f, v.brightness, decay as f64, wg_len);
                                    v.wg_cached_freq = f;
                                    v.wg_ctrl = 7;
                                } else {
                                    v.wg_ctrl -= 1;
                                }
                            }
                            let period = v.wg_period;
                            let pi = period as usize;
                            let frac = (period - pi as f64) as f32;
                            let base = (v.wg_slot as usize) * wg_len;
                            let pos = v.wg_pos as usize;
                            let r0 = (pos + wg_len - pi) % wg_len;
                            let r1 = (pos + wg_len - pi - 1) % wg_len;
                            let sample = self.wg_bufs[base + r0] * (1.0 - frac) + self.wg_bufs[base + r1] * frac;
                            let damp = 0.22 + 0.55 * v.brightness;
                            let filt = v.wg_lp + damp * (sample - v.wg_lp);
                            v.wg_lp = flush_denorm(filt);
                            self.wg_bufs[base + pos] = flush_denorm(filt * decay);
                            v.wg_pos = ((pos + 1) % wg_len) as u16;
                            sample * 0.85 * v.env.min(1.0)
                        }
                    }
                };

                let amp = raw * v.gain;
                let sl = amp * v.pan_l;
                let sr_out = amp * v.pan_r;
                dry_l += sl;
                dry_r += sr_out;
                rev_in += amp * v.rev_send;
                dly_in_l += sl * v.dly_send;
                dly_in_r += sr_out * v.dly_send;
            }

            self.prev_excite2 = self.prev_excite1;
            self.prev_excite1 = flush_denorm(excite);
            self.prev_bus_mono = flush_denorm((dry_l + dry_r) * 0.5);

            // Stereo ping-pong delay
            let mut mix_l = dry_l;
            let mut mix_r = dry_r;
            if dly_on {
                let r_idx = (self.dly_idx + dly_len - self.dly_samples) % dly_len;
                let dl = self.dly_l[r_idx];
                let dr = self.dly_r[r_idx];
                self.dly_l[self.dly_idx] = flush_denorm(dly_in_l + dr * self.dly_feedback);
                self.dly_r[self.dly_idx] = flush_denorm(dly_in_r + dl * self.dly_feedback);
                self.dly_idx = (self.dly_idx + 1) % dly_len;
                mix_l += dl * self.dly_wet;
                mix_r += dr * self.dly_wet;
            }

            // 4-line Hadamard FDN stereo reverb with damping
            if rev_on {
                let mut t = [0.0f32; 4];
                for i in 0..4 {
                    let raw_d = self.fdn[i][self.fdn_idx[i]];
                    self.fdn_lp[i] = flush_denorm(raw_d * (1.0 - self.rev_damp) + self.fdn_lp[i] * self.rev_damp);
                    t[i] = self.fdn_lp[i];
                }
                let h = [
                    0.5 * (t[0] + t[1] + t[2] + t[3]),
                    0.5 * (t[0] - t[1] + t[2] - t[3]),
                    0.5 * (t[0] + t[1] - t[2] - t[3]),
                    0.5 * (t[0] - t[1] - t[2] + t[3]),
                ];
                let fb = self.rev_feedback;
                for i in 0..4 {
                    let sign = if i % 2 == 0 { 1.0 } else { -1.0 };
                    self.fdn[i][self.fdn_idx[i]] = flush_denorm(rev_in * 0.35 * sign + h[i] * fb);
                    self.fdn_idx[i] = (self.fdn_idx[i] + 1) % self.fdn[i].len();
                }
                mix_l += (t[0] + t[2]) * 0.5 * self.rev_wet;
                mix_r += (t[1] + t[3]) * 0.5 * self.rev_wet;
            }

            // Gentle DC block (~11.5 Hz, scaled by sample rate)
            let bl = mix_l - self.dc_x_l + dc_r * self.dc_y_l;
            self.dc_x_l = mix_l;
            self.dc_y_l = flush_denorm(bl);
            let br = mix_r - self.dc_x_r + dc_r * self.dc_y_r;
            self.dc_x_r = mix_r;
            self.dc_y_r = flush_denorm(br);

            // Single-pole tilt shelf (~980 Hz pivot, scaled by sample rate)
            self.tilt_lp_l = flush_denorm(self.tilt_lp_l + a_tilt * (bl - self.tilt_lp_l));
            self.tilt_lp_r = flush_denorm(self.tilt_lp_r + a_tilt * (br - self.tilt_lp_r));
            let mut ol = (bl + tilt_lin * ((bl - self.tilt_lp_l) - self.tilt_lp_l)) * self.master_gain;
            let mut or = (br + tilt_lin * ((br - self.tilt_lp_r) - self.tilt_lp_r)) * self.master_gain;

            // Brickwall ceiling limiter
            let ceil = finite_clamp_f32(self.ceiling, 0.1, 0.999, 0.89125);
            let mag = ol.abs().max(or.abs());
            let target_g = if !mag.is_finite() { 1.0 } else if mag > ceil { ceil / mag } else { 1.0 };
            if !self.lim_env.is_finite() {
                self.lim_env = 1.0;
            }
            if target_g < self.lim_env {
                self.lim_env = target_g;
            } else {
                self.lim_env += (target_g - self.lim_env) * lim_rel;
            }
            ol = finite_clamp_f32(ol * self.lim_env, -ceil, ceil, 0.0);
            or = finite_clamp_f32(or * self.lim_env, -ceil, ceil, 0.0);

            self.out_l[s] = ol;
            self.out_r[s] = or;
            let p_now = ol.abs().max(or.abs());
            if p_now > peak { peak = p_now; }
            sum_sq += 0.5 * (ol * ol + or * or);
        }

        self.meter_peak = peak;
        self.meter_rms = if n > 0 { (sum_sq / (n as f32)).sqrt() } else { 0.0 };
    }
}

// ---- Minimal flat C ABI exports (usable directly in AudioWorklet without wasm-bindgen glue) ----

static mut ENGINE: Option<DspEngine> = None;

fn eng() -> &'static mut DspEngine {
    unsafe {
        if ENGINE.is_none() {
            ENGINE = Some(DspEngine::new(48_000.0));
        }
        ENGINE.as_mut().unwrap()
    }
}

#[no_mangle]
pub extern "C" fn dsp_init(sample_rate: f64) {
    unsafe { ENGINE = Some(DspEngine::new(sample_rate)); }
}

#[no_mangle]
pub extern "C" fn dsp_set_space(preset: u32, wet: f32) {
    eng().set_space_preset(preset.min(6) as u8, wet);
}

#[no_mangle]
pub extern "C" fn dsp_set_delay(time_sec: f32, feedback: f32, wet: f32) {
    eng().set_delay(time_sec, feedback, wet);
}

#[no_mangle]
pub extern "C" fn dsp_set_master(gain: f32, tilt_db: f32, ceiling: f32, sym_amount: f32) {
    eng().set_master(gain, tilt_db, ceiling, sym_amount);
}

#[no_mangle]
pub extern "C" fn dsp_note_on(
    id: u32,
    program: u32,
    freq: f64,
    gain: f32,
    pan: f32,
    brightness: f32,
    attack_sec: f32,
    release_sec: f32,
    rev_send: f32,
    dly_send: f32,
    vib_depth_cents: f32,
    vib_rate_hz: f32,
    spectral_period: f64,
) {
    if program > 5 {
        return;
    }
    eng().note_on(
        id, program as u8, freq, gain, pan, brightness,
        attack_sec, release_sec, rev_send, dly_send,
        vib_depth_cents, vib_rate_hz, spectral_period,
    );
}

#[no_mangle]
pub extern "C" fn dsp_note_off(id: u32) {
    eng().note_off(id);
}

#[no_mangle]
pub extern "C" fn dsp_panic() {
    eng().panic();
}

#[no_mangle]
pub extern "C" fn dsp_render(frames: u32) {
    eng().render_block(frames as usize);
}

#[no_mangle]
pub extern "C" fn dsp_out_l_ptr() -> *const f32 {
    eng().out_l.as_ptr()
}

#[no_mangle]
pub extern "C" fn dsp_out_r_ptr() -> *const f32 {
    eng().out_r.as_ptr()
}

#[no_mangle]
pub extern "C" fn dsp_meter_peak() -> f32 {
    eng().meter_peak
}

#[no_mangle]
pub extern "C" fn dsp_meter_rms() -> f32 {
    eng().meter_rms
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pure_pitch_accuracy_under_half_cent() {
        let sr = 48_000.0;
        let target_hz = 263.0 * (7.0 / 4.0); // 460.25 Hz harmonic seventh
        let mut e = DspEngine::new(sr);
        e.set_space_preset(0, 0.0);
        e.set_master(1.0, 0.0, 0.99, 0.0);
        e.note_on(1, 0, target_hz, 0.7, 0.0, 0.05, 0.005, 0.2, 0.0, 0.0, 0.0, 5.0, 2.0);
        let mut samples = Vec::new();
        for _ in 0..80 {
            e.render_block(256);
            samples.extend_from_slice(&e.out_l[..256]);
        }
        // Measure rising zero crossings after transient stabilizes
        let slice = &samples[2048..18432];
        let mut crossings = Vec::new();
        for i in 1..slice.len() {
            if slice[i - 1] <= 0.0 && slice[i] > 0.0 {
                let frac = -slice[i - 1] / (slice[i] - slice[i - 1]);
                crossings.push((i - 1) as f64 + frac as f64);
            }
        }
        let span = crossings.last().unwrap() - crossings.first().unwrap();
        let measured = ((crossings.len() - 1) as f64) * sr / span;
        let cents_err = (1200.0 * (measured / target_hz).log2()).abs();
        assert!(cents_err < 0.5, "pitch drift too large: {} cents (got {} vs {})", cents_err, measured, target_hz);
    }

    #[test]
    fn deterministic_offline_output_and_brickwall_ceiling() {
        let run = || {
            let mut e = DspEngine::new(48_000.0);
            e.set_space_preset(3, 0.3);
            for i in 0..24 {
                e.note_on(i, (i % 6) as u32 as u8, 110.0 * (1.0 + i as f64 * 0.25), 0.9, 0.0, 0.9, 0.002, 0.2, 0.3, 0.2, 0.0, 5.0, 2.0);
            }
            let mut out = Vec::new();
            for _ in 0..16 {
                e.render_block(256);
                out.extend_from_slice(&e.out_l[..256]);
            }
            out
        };
        let a = run();
        let b = run();
        assert_eq!(a, b, "DSP render must be bit-deterministic");
        let max_abs = a.iter().fold(0.0f32, |m, &x| m.max(x.abs()));
        assert!(max_abs <= 0.892 && max_abs > 0.1, "ceiling violated or silent: {}", max_abs);
    }

    #[test]
    fn all_six_programs_produce_audible_finite_signal() {
        for prog in 0..=5u8 {
            let mut e = DspEngine::new(48_000.0);
            e.set_space_preset(0, 0.0);
            e.set_master(0.92, 0.0, 0.89, 0.0);
            let period = if prog == 4 { 3.0 } else { 2.0 };
            e.note_on(1, prog, 263.0, 0.35, 0.0, 0.75, 0.004, 0.22, 0.0, 0.0, 0.0, 5.2, period);
            let mut peak = 0.0f32;
            for _ in 0..40 {
                e.render_block(128);
                for &s in &e.out_l[..128] {
                    assert!(s.is_finite(), "program {} produced non-finite sample", prog);
                    peak = peak.max(s.abs());
                }
            }
            assert!(peak > 0.05 && peak <= 0.895, "program {} unexpected peak {}", prog, peak);
        }
    }

    #[test]
    fn plucked_waveguide_pitch_is_accurate_across_registers() {
        let cases: &[(f64, f64, f32, usize, usize)] = &[
            (48_000.0, 440.0, 0.75, 2048, 1024),
            (48_000.0, 1000.0, 0.75, 2048, 1024),
            (48_000.0, 2000.0, 0.75, 2048, 1024),
            (48_000.0, 1000.0, 0.10, 768, 384),
            (48_000.0, 1500.0, 0.10, 512, 256),
            (48_000.0, 2000.0, 0.10, 384, 192),
            (44_100.0, 1000.0, 0.10, 768, 384),
            (44_100.0, 2000.0, 0.10, 384, 192),
        ];
        for &(sr, target_hz, bright, len, hop) in cases {
            let mut e = DspEngine::new(sr);
            e.set_space_preset(0, 0.0);
            e.set_master(1.0, 0.0, 0.99, 0.0);
            e.note_on(1, 5, target_hz, 0.5, 0.0, bright, 0.001, 0.5, 0.0, 0.0, 0.0, 5.0, 2.0);
            let mut buf = Vec::with_capacity(8192);
            for _ in 0..64 {
                e.render_block(128);
                buf.extend_from_slice(&e.out_l[..128]);
            }
            let dft_phase = |start: usize, win_len: usize| -> f64 {
                let w = TAU * target_hz / sr;
                let mut re = 0.0;
                let mut im = 0.0;
                for i in 0..win_len {
                    let x = buf[start + i] as f64;
                    let win_w = 0.5 - 0.5 * (TAU * (i as f64) / (win_len as f64)).cos();
                    let ang = w * (i as f64);
                    re += x * win_w * ang.cos();
                    im -= x * win_w * ang.sin();
                }
                im.atan2(re)
            };
            let start = if bright <= 0.15 { 192 } else { 2048 };
            let p1 = dft_phase(start, len);
            let p2 = dft_phase(start + hop, len);
            let expected_adv = (TAU * target_hz * (hop as f64) / sr).rem_euclid(TAU);
            let mut dphi = (p2 - p1 - expected_adv).rem_euclid(TAU);
            if dphi > core::f64::consts::PI { dphi -= TAU; }
            let measured = target_hz + dphi * sr / (TAU * (hop as f64));
            let cents_err = (1200.0 * (measured / target_hz).log2()).abs();
            assert!(
                cents_err < 1.0,
                "plucked WG sr={} f={} bright={} drifted {:.2} cents (got {:.2} Hz)",
                sr, target_hz, bright, cents_err, measured
            );
        }
        // 96 kHz low bass note (40 Hz -> ~2400 samples) and 192 kHz 16 Hz (~12000 samples) must not clip.
        let e96 = DspEngine::new(96_000.0);
        let p_low = ks_compensated_period(96_000.0, 40.0, 0.75, 0.9965, e96.wg_len);
        assert!(p_low > 2390.0 && p_low < 2405.0, "96 kHz 40 Hz waveguide period clamped: {}", p_low);
        let e192 = DspEngine::new(192_000.0);
        let p_sub = ks_compensated_period(192_000.0, 16.0, 0.75, 0.9965, e192.wg_len);
        assert!(p_sub > 11_995.0 && p_sub < 12_005.0, "192 kHz 16 Hz waveguide period clamped: {}", p_sub);
    }

    #[test]
    fn sympathetic_resonator_decays_cleanly_without_dc_latch() {
        let mut e = DspEngine::new(48_000.0);
        e.set_space_preset(0, 0.0);
        e.set_master(1.0, 0.0, 0.99, 0.14);
        for id in 1..=4u32 {
            e.note_on(id, 0, 41.2, 0.8, 0.0, 0.78, 0.003, 0.24, 0.0, 0.0, 0.0, 5.0, 2.0);
        }
        // Hold for 1.0 s
        for _ in 0..375 {
            e.render_block(128);
        }
        for id in 1..=4u32 {
            e.note_off(id);
        }
        // Render 2.0 s release tail
        for _ in 0..750 {
            e.render_block(128);
        }
        e.render_block(256);
        let tail_peak = e.out_l[..256].iter().chain(&e.out_r[..256]).fold(0.0f32, |m, &x| m.max(x.abs()));
        assert!(tail_peak < 1.0e-3, "sympathetic resonator latched or failed to decay: {}", tail_peak);
        assert!(e.voices.iter().all(|v| !v.active), "all sympathetic voices should retire after release");
    }

    #[test]
    fn invalid_program_ignored_and_wet_disable_clears_ghost_tails() {
        let mut e = DspEngine::new(48_000.0);
        e.set_space_preset(2, 0.5);
        e.set_delay(0.2, 0.6, 0.5);
        e.note_on(1, 6, 440.0, 0.8, 0.0, 0.8, 0.002, 0.1, 0.5, 0.5, 0.0, 5.0, 2.0);
        e.render_block(256);
        assert!(e.meter_peak == 0.0, "program >= 6 must be ignored");
        // Seed reverb and delay buffers with valid voice
        e.note_on(2, 0, 440.0, 0.7, 0.0, 0.7, 0.002, 0.02, 0.9, 0.9, 0.0, 5.0, 2.0);
        for _ in 0..60 { e.render_block(256); }
        e.note_off(2);
        for _ in 0..60 { e.render_block(256); }
        // Disable both wet mixes and render one block so buffers zero out immediately.
        e.set_space_preset(2, 0.0);
        e.set_delay(0.2, 0.6, 0.0);
        e.render_block(128);
        assert!(e.fdn.iter().all(|line| line.iter().all(|&x| x == 0.0)), "FDN reverb buffer was not cleared");
        assert!(e.fdn_lp.iter().all(|&x| x == 0.0), "FDN LP state was not cleared");
        assert!(e.dly_l.iter().chain(&e.dly_r).all(|&x| x == 0.0), "delay buffer was not cleared");
        // Let the master 11.5 Hz DC blocker settle after muting wet sends, then re-enable wet.
        for _ in 0..40 { e.render_block(256); }
        e.set_space_preset(2, 0.8);
        e.set_delay(0.2, 0.6, 0.8);
        let mut ghost_peak = 0.0f32;
        for _ in 0..80 {
            e.render_block(256);
            ghost_peak = ghost_peak.max(e.meter_peak);
        }
        assert!(ghost_peak < 1.0e-5, "ghost reverb/delay tail resurfaced: {}", ghost_peak);
    }

    #[test]
    fn waveguide_high_freq_and_slot_stealing_are_clean() {
        let mut e = DspEngine::new(48_000.0);
        e.set_space_preset(0, 0.0);
        e.set_master(1.0, 0.0, 0.99, 0.0);
        // 8 kHz @ 48 kHz (sr/f = 6.0 < 6.5) should fall back to exact pure sine pluck
        e.note_on(1, 5, 8_000.0, 0.6, 0.0, 0.75, 0.002, 0.2, 0.0, 0.0, 0.0, 5.0, 2.0);
        let mut buf = Vec::with_capacity(1024);
        for _ in 0..8 {
            e.render_block(128);
            buf.extend_from_slice(&e.out_l[..128]);
        }
        let target_hz = 8_000.0;
        let sr = 48_000.0;
        let dft_phase = |start: usize, win_len: usize| -> f64 {
            let w = TAU * target_hz / sr;
            let (mut re, mut im) = (0.0, 0.0);
            for i in 0..win_len {
                let x = buf[start + i] as f64;
                let win_w = 0.5 - 0.5 * (TAU * (i as f64) / (win_len as f64)).cos();
                let ang = w * (i as f64);
                re += x * win_w * ang.cos();
                im -= x * win_w * ang.sin();
            }
            im.atan2(re)
        };
        let p1 = dft_phase(256, 256);
        let p2 = dft_phase(384, 256);
        let expected_adv = (TAU * target_hz * 128.0 / sr).rem_euclid(TAU);
        let mut dphi = (p2 - p1 - expected_adv).rem_euclid(TAU);
        if dphi > core::f64::consts::PI { dphi -= TAU; }
        let measured = target_hz + dphi * sr / (TAU * 128.0);
        let cents_err = (1200.0 * (measured / target_hz).log2()).abs();
        assert!(cents_err < 0.5, "8 kHz waveguide sine pluck drifted {} cents", cents_err);

        // Trigger 30 active waveguide voices: at most WG_SLOTS remain active with distinct slots.
        e.panic();
        for i in 1..=30u32 {
            e.note_on(i, 5, 220.0 + i as f64 * 10.0, 0.3, 0.0, 0.7, 0.002, 0.5, 0.0, 0.0, 0.0, 5.0, 2.0);
            e.render_block(16);
        }
        let mut seen = [false; WG_SLOTS];
        let mut active_wg = 0;
        for v in &e.voices {
            if v.active && v.program == 5 {
                let s = v.wg_slot as usize;
                assert!(!seen[s], "duplicate waveguide slot {} owned by multiple active voices", s);
                seen[s] = true;
                active_wg += 1;
            }
        }
        assert_eq!(active_wg, WG_SLOTS);
    }

    #[test]
    fn nan_parameters_never_panic_or_poison_engine() {
        let mut e = DspEngine::new(f64::NAN);
        e.set_space_preset(2, f32::NAN);
        e.set_delay(f32::NAN, f32::INFINITY, f32::NEG_INFINITY);
        e.set_master(f32::NAN, f32::NAN, f32::NAN, f32::NAN);
        e.note_on(1, 0, 440.0, 0.4, f32::NAN, f32::NAN, f32::NAN, f32::NAN, f32::NAN, f32::NAN, f32::NAN, f32::NAN, f64::NAN);
        e.render_block(128);
        for &s in &e.out_l[..128] {
            assert!(s.is_finite(), "non-finite sample after NaN params: {}", s);
        }
        e.panic();
        assert_eq!(e.lim_env, 1.0);
        assert_eq!(e.meter_peak, 0.0);
        e.note_on(2, 0, 440.0, 0.4, 0.0, 0.75, 0.002, 0.2, 0.0, 0.0, 0.0, 5.0, 2.0);
        let mut peak = 0.0f32;
        for _ in 0..8 {
            e.render_block(128);
            for &s in &e.out_l[..128] {
                assert!(s.is_finite());
                peak = peak.max(s.abs());
            }
        }
        assert!(peak > 0.05, "engine stayed silent after NaN + panic recovery");
    }
}
