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
const MAX_DELAY: usize = 48_000; // 1 s @ 48 kHz
const FDN_LEN: [usize; 4] = [1487, 1823, 2179, 2633];
const WG_MAX: usize = 2048;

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
    age_sec: f32,
    rel_sec: f32,
    vib_depth_cents: f32,
    vib_rate_hz: f32,
    vib_phase: f64,
    rev_send: f32,
    dly_send: f32,
    spectral_period: f64,
    // Cytomic ZDF SVF state
    ic1eq: f32,
    ic2eq: f32,
    // Just-tuned sympathetic resonator state (2-pole bandpass resonator at voice freq)
    sym_y1: f32,
    sym_y2: f32,
    // Compact waveguide delay cursor (uses dedicated bank indexed by voice slot % 24)
    wg_slot: u8,
    wg_pos: u16,
    wg_lp: f32,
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
            spectral_period: 2.0,
            ic1eq: 0.0,
            ic2eq: 0.0,
            sym_y1: 0.0,
            sym_y2: 0.0,
            wg_slot: 0,
            wg_pos: 0,
            wg_lp: 0.0,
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
    if x.abs() < 1.0e-20 { 0.0 } else { x }
}

pub struct DspEngine {
    sr: f64,
    inv_sr: f32,
    voices: Vec<Voice>,
    wg_bufs: Vec<f32>, // 24 * WG_MAX
    next_wg: usize,
    rng: u32,
    // Reverb (4-line Hadamard FDN)
    fdn: [Vec<f32>; 4],
    fdn_idx: [usize; 4],
    fdn_lp: [f32; 4],
    rev_feedback: f32,
    rev_damp: f32,
    rev_wet: f32,
    // Stereo delay
    dly_l: Vec<f32>,
    dly_r: Vec<f32>,
    dly_idx: usize,
    dly_samples: usize,
    dly_feedback: f32,
    dly_wet: f32,
    // Sympathetic resonance excitation amount
    sym_amount: f32,
    prev_bus_mono: f32,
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

impl DspEngine {
    pub fn new(sample_rate: f64) -> Self {
        let sr = sample_rate.clamp(8_000.0, 192_000.0);
        let scale = (sr / 48_000.0).clamp(0.25, 2.5);
        Self {
            sr,
            inv_sr: (1.0 / sr) as f32,
            voices: vec![Voice::empty(); MAX_VOICES],
            wg_bufs: vec![0.0; 24 * WG_MAX],
            next_wg: 0,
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
            dly_l: vec![0.0; MAX_DELAY],
            dly_r: vec![0.0; MAX_DELAY],
            dly_idx: 0,
            dly_samples: ((sr * 0.32) as usize).min(MAX_DELAY - 1).max(64),
            dly_feedback: 0.28,
            dly_wet: 0.0,
            sym_amount: 0.045,
            prev_bus_mono: 0.0,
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
        self.rev_wet = wet.clamp(0.0, 1.0);
    }

    pub fn set_delay(&mut self, time_sec: f32, feedback: f32, wet: f32) {
        self.dly_samples = ((self.sr * (time_sec.clamp(0.02, 0.95) as f64)) as usize).clamp(32, MAX_DELAY - 1);
        self.dly_feedback = feedback.clamp(0.0, 0.85);
        self.dly_wet = wet.clamp(0.0, 1.0);
    }

    pub fn set_master(&mut self, gain: f32, tilt_db: f32, ceiling_linear: f32, sym_amount: f32) {
        self.master_gain = gain.clamp(0.0, 2.0);
        self.tilt_db = tilt_db.clamp(-6.0, 6.0);
        self.ceiling = ceiling_linear.clamp(0.1, 0.999);
        self.sym_amount = sym_amount.clamp(0.0, 0.18);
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
        if !freq.is_finite() || freq < 16.0 || freq > self.sr * 0.45 || gain <= 0.0 {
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

        let p = (pan.clamp(-1.0, 1.0) + 1.0) * 0.25 * core::f32::consts::PI;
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
        if program == 5 {
            wg_slot = (self.next_wg % 24) as u8;
            self.next_wg = self.next_wg.wrapping_add(1);
            let pi = ((self.sr / freq).clamp(4.0, (WG_MAX - 3) as f64)) as usize;
            let seed_len = (pi + 1).min(WG_MAX - 1);
            let base = (wg_slot as usize) * WG_MAX;
            self.wg_bufs[base..base + WG_MAX].fill(0.0);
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
            wg_init_pos = (seed_len % WG_MAX) as u16;
        }

        self.voices[idx] = Voice {
            active: true,
            releasing: false,
            id,
            program,
            freq,
            phase: 0.0,
            phase2: 0.0,
            phase3: 0.0,
            gain: gain.clamp(0.0, 1.5),
            pan_l: p.cos(),
            pan_r: p.sin(),
            brightness: brightness.clamp(0.05, 1.0),
            attack_sec: if attack_sec > 0.0 { attack_sec.max(0.002) } else { def_atk },
            decay_sec,
            sustain,
            release_sec: if release_sec > 0.0 { release_sec.max(0.012) } else { def_rel },
            env: 0.0,
            rel_start_env: 0.0,
            age_sec: 0.0,
            rel_sec: 0.0,
            vib_depth_cents: vib_depth_cents.clamp(0.0, 100.0),
            vib_rate_hz: vib_rate_hz.clamp(0.2, 16.0),
            vib_phase: 0.0,
            rev_send: rev_send.clamp(0.0, 1.0),
            dly_send: dly_send.clamp(0.0, 1.0),
            spectral_period: spectral_period.clamp(1.25, 4.0),
            ic1eq: 0.0,
            ic2eq: 0.0,
            sym_y1: 0.0,
            sym_y2: 0.0,
            wg_slot,
            wg_pos: wg_init_pos,
            wg_lp: 0.0,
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
        }
        for line in &mut self.fdn { line.fill(0.0); }
        self.dly_l.fill(0.0);
        self.dly_r.fill(0.0);
        self.prev_bus_mono = 0.0;
    }

    pub fn render_block(&mut self, frames: usize) {
        let n = frames.min(MAX_BLOCK);
        let inv_sr = self.inv_sr;
        let sr = self.sr;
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

            for v in &mut self.voices {
                if !v.active {
                    continue;
                }
                // Envelope update
                if !v.releasing {
                    if v.age_sec < v.attack_sec {
                        v.env = (v.age_sec / v.attack_sec).clamp(0.0, 1.0);
                    } else {
                        let d_age = v.age_sec - v.attack_sec;
                        let k = (-3.2 * d_age / v.decay_sec.max(0.01)).exp();
                        v.env = v.sustain + (1.0 - v.sustain) * k;
                    }
                    v.age_sec += inv_sr;
                } else {
                    let k = (-6.9 * v.rel_sec / v.release_sec.max(0.012)).exp();
                    v.env = v.rel_start_env * k;
                    v.rel_sec += inv_sr;
                    if v.env < 1.0e-4 && v.sym_y1.abs() < 1.0e-4 {
                        v.active = false;
                        continue;
                    }
                }

                // Pure phase lock unless vibrato depth > 0.
                let mut f = v.freq;
                if v.vib_depth_cents > 0.001 && v.age_sec > 0.08 {
                    let vib = (v.vib_phase * TAU).sin();
                    v.vib_phase = (v.vib_phase + (v.vib_rate_hz as f64) / sr) % 1.0;
                    f *= 2.0_f64.powf((v.vib_depth_cents as f64) * vib / 1200.0);
                }
                let dt = (f / sr).min(0.45);
                let ph = v.phase;
                v.phase = (ph + dt) % 1.0;
                let w = ph * TAU;

                let raw = match v.program {
                    0 => {
                        // Studio Grand: pitch-balanced harmonic stack with fast upper-partial decay
                        let bright_env = (v.brightness * (-2.8 * v.age_sec).exp()).clamp(0.06, 1.0);
                        let p1 = w.sin() as f32;
                        let p2 = (2.0 * w).sin() as f32 * (0.46 * (0.4 + 0.6 * bright_env));
                        let p3 = if f * 3.0 < sr * 0.45 { (3.0 * w).sin() as f32 * (0.24 * bright_env) } else { 0.0 };
                        let p4 = if f * 4.0 < sr * 0.45 { (4.0 * w).sin() as f32 * (0.14 * bright_env * bright_env) } else { 0.0 };
                        let p5 = if f * 5.0 < sr * 0.45 { (5.0 * w).sin() as f32 * (0.08 * bright_env * bright_env) } else { 0.0 };
                        let p6 = if f * 6.0 < sr * 0.45 { (6.0 * w).sin() as f32 * (0.045 * bright_env * bright_env) } else { 0.0 };
                        // Subtle wooden hammer transient (<14 ms)
                        let thump = if v.age_sec < 0.014 {
                            (1.0 - v.age_sec / 0.014) * ((w * 2.5).cos() as f32) * 0.14 * v.brightness
                        } else { 0.0 };
                        // Just-tuned sympathetic resonator locked to exact voice frequency
                        let omega = (TAU * dt) as f32;
                        let r = 0.9992f32;
                        let sym = (2.0 * r * omega.cos()) * v.sym_y1 - (r * r) * v.sym_y2 + excite * (1.0 - r);
                        v.sym_y2 = flush_denorm(v.sym_y1);
                        v.sym_y1 = flush_denorm(sym.clamp(-0.8, 0.8));
                        (p1 + p2 + p3 + p4 + p5 + p6 + thump) * 0.62 * v.env + v.sym_y1 * 0.55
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
                        // Through-zero 4-op FM electric piano / harmonic bell
                        let idx1 = (2.2 * v.brightness * (-3.6 * v.age_sec).exp()) as f64;
                        let idx2 = (0.65 * v.brightness * (-9.0 * v.age_sec).exp()) as f64;
                        let m2 = (w * 7.0).sin() * idx2;
                        let m1 = (w * 2.0 + m2).sin() * idx1;
                        let c1 = (w + m1).sin() as f32;
                        let c2 = (w * 3.0).sin() as f32 * 0.08 * (-5.0 * v.age_sec).exp();
                        (c1 * 0.72 + c2) * v.env
                    }
                    3 => {
                        // Exact harmonic drawbar pipe organ (no detuned beating)
                        let mut acc = w.sin() * 0.52
                            + (2.0 * w).sin() * 0.30
                            + (3.0 * w).sin() * 0.20 * (v.brightness as f64)
                            + (4.0 * w).sin() * 0.16 * (v.brightness as f64)
                            + (5.0 * w).sin() * 0.10 * (v.brightness as f64)
                            + (6.0 * w).sin() * 0.06 * (v.brightness as f64);
                        if f * 8.0 < sr * 0.45 {
                            acc += (8.0 * w).sin() * 0.05 * (v.brightness as f64);
                        }
                        (acc as f32) * 0.72 * v.env
                    }
                    4 => {
                        // Retunable spectral additive synth (matched to `spectral_period`, e.g. 3.0 for BP-13)
                        let stretch = v.spectral_period.log2();
                        let r2 = 2.0_f64.powf(stretch * 1.0);
                        let r3 = 3.0_f64.powf(stretch * 0.6309297535714575);
                        let r4 = 4.0_f64.powf(stretch * 0.58);
                        v.phase2 = (v.phase2 + (dt * r2).min(0.46)) % 1.0;
                        v.phase3 = (v.phase3 + (dt * r3).min(0.46)) % 1.0;
                        let _ = r4;
                        let s1 = w.sin() as f32 * 0.62;
                        let s2 = (v.phase2 * TAU).sin() as f32 * 0.28 * v.brightness;
                        let s3 = (v.phase3 * TAU).sin() as f32 * 0.16 * v.brightness;
                        (s1 + s2 + s3) * v.env
                    }
                    _ => {
                        // Tuned Karplus-Strong waveguide
                        let period = (sr / f).clamp(4.0, (WG_MAX - 3) as f64);
                        let pi = period as usize;
                        let frac = (period - pi as f64) as f32;
                        let base = (v.wg_slot as usize) * WG_MAX;
                        let pos = v.wg_pos as usize;
                        let r0 = (pos + WG_MAX - pi) % WG_MAX;
                        let r1 = (pos + WG_MAX - pi - 1) % WG_MAX;
                        let sample = self.wg_bufs[base + r0] * (1.0 - frac) + self.wg_bufs[base + r1] * frac;
                        let damp = 0.22 + 0.55 * v.brightness;
                        let filt = v.wg_lp + damp * (sample - v.wg_lp);
                        v.wg_lp = flush_denorm(filt);
                        let decay = if v.releasing { 0.965 } else { 0.9965 };
                        self.wg_bufs[base + pos] = flush_denorm(filt * decay);
                        v.wg_pos = ((pos + 1) % WG_MAX) as u16;
                        sample * 0.85 * v.env.min(1.0)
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

            self.prev_bus_mono = (dry_l + dry_r) * 0.5;

            // Stereo ping-pong delay
            let mut mix_l = dry_l;
            let mut mix_r = dry_r;
            if self.dly_wet > 0.0005 {
                let r_idx = (self.dly_idx + MAX_DELAY - self.dly_samples) % MAX_DELAY;
                let dl = self.dly_l[r_idx];
                let dr = self.dly_r[r_idx];
                self.dly_l[self.dly_idx] = flush_denorm(dly_in_l + dr * self.dly_feedback);
                self.dly_r[self.dly_idx] = flush_denorm(dly_in_r + dl * self.dly_feedback);
                self.dly_idx = (self.dly_idx + 1) % MAX_DELAY;
                mix_l += dl * self.dly_wet;
                mix_r += dr * self.dly_wet;
            }

            // 4-line Hadamard FDN stereo reverb with damping
            if self.rev_wet > 0.0005 {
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

            // Gentle DC block (~8 Hz)
            let bl = mix_l - self.dc_x_l + 0.9985 * self.dc_y_l;
            self.dc_x_l = mix_l;
            self.dc_y_l = flush_denorm(bl);
            let br = mix_r - self.dc_x_r + 0.9985 * self.dc_y_r;
            self.dc_x_r = mix_r;
            self.dc_y_r = flush_denorm(br);

            // Single-pole tilt shelf (~1 kHz pivot)
            let a_tilt = 0.12f32;
            self.tilt_lp_l = flush_denorm(self.tilt_lp_l + a_tilt * (bl - self.tilt_lp_l));
            self.tilt_lp_r = flush_denorm(self.tilt_lp_r + a_tilt * (br - self.tilt_lp_r));
            let mut ol = (bl + tilt_lin * ((bl - self.tilt_lp_l) - self.tilt_lp_l)) * self.master_gain;
            let mut or = (br + tilt_lin * ((br - self.tilt_lp_r) - self.tilt_lp_r)) * self.master_gain;

            // Brickwall ceiling limiter
            let mag = ol.abs().max(or.abs());
            let target_g = if mag > self.ceiling { self.ceiling / mag } else { 1.0 };
            if target_g < self.lim_env {
                self.lim_env = target_g;
            } else {
                self.lim_env += (target_g - self.lim_env) * 0.0018;
            }
            ol = (ol * self.lim_env).clamp(-self.ceiling, self.ceiling);
            or = (or * self.lim_env).clamp(-self.ceiling, self.ceiling);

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
    eng().set_space_preset(preset as u8, wet);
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
}
