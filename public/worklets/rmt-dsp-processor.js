// AudioWorkletProcessor wrapping standalone Rust rmt_dsp.wasm with zero bundler deps.
class RmtDspProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.exports = null;
    this.ready = false;
    this.meterCounter = 0;
    this.queue = [];
    const wasmBytes = options?.processorOptions?.wasmBytes;
    if (wasmBytes) {
      WebAssembly.instantiate(wasmBytes, {}).then(({ instance }) => {
        this.exports = instance.exports;
        this.exports.dsp_init(sampleRate);
        this.ready = true;
        for (const msg of this.queue) this.handleMessage(msg);
        this.queue.length = 0;
        this.port.postMessage({ type: 'ready', sampleRate });
      }).catch((err) => {
        this.port.postMessage({ type: 'error', message: String(err) });
      });
    }
    this.reportedFault = false;
    this.port.onmessage = (e) => {
      if (!this.ready) {
        if (this.queue.length < 512) this.queue.push(e.data);
        return;
      }
      this.handleMessage(e.data);
    };
  }

  reportFault(err) {
    if (this.reportedFault) return;
    this.reportedFault = true;
    this.ready = false;
    try { this.port.postMessage({ type: 'error', message: `Studio DSP fault: ${String(err)}` }); } catch {}
  }

  handleMessage(m) {
    const ex = this.exports;
    if (!ex || !m) return;
    const numOr = (v, def) => {
      if (v === undefined || v === null || v === '') return def;
      const n = Number(v);
      return Number.isFinite(n) ? n : def;
    };
    try {
      switch (m.type) {
        case 'noteOn':
          ex.dsp_note_on(
            m.id | 0,
            m.program | 0,
            numOr(m.freq, 263),
            numOr(m.gain, 0.25),
            numOr(m.pan, 0),
            numOr(m.brightness, 0.75),
            numOr(m.attack, 0.005),
            numOr(m.release, 0.22),
            numOr(m.revSend, 0.25),
            numOr(m.dlySend, 0),
            numOr(m.vibDepth, 0),
            numOr(m.vibRate, 5.2),
            numOr(m.spectralPeriod, 2.0),
          );
          break;
        case 'noteOff':
          ex.dsp_note_off(m.id | 0);
          break;
        case 'space':
          ex.dsp_set_space(m.preset | 0, numOr(m.wet, 0));
          break;
        case 'delay':
          ex.dsp_set_delay(numOr(m.timeSec, 0.32), numOr(m.feedback, 0.28), numOr(m.wet, 0));
          break;
        case 'master':
          ex.dsp_set_master(numOr(m.gain, 0.9), numOr(m.tiltDb, 0), numOr(m.ceiling, 0.89125), numOr(m.symAmount, 0.045));
          break;
        case 'panic':
          ex.dsp_panic();
          break;
      }
    } catch (err) {
      this.reportFault(err);
    }
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output[1] || output[0];
    if (!this.ready || !this.exports) {
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
      return true;
    }
    try {
      const frames = outL.length;
      const ex = this.exports;
      ex.dsp_render(frames);
      const mem = ex.memory.buffer;
      const ptrL = ex.dsp_out_l_ptr();
      const ptrR = ex.dsp_out_r_ptr();
      outL.set(new Float32Array(mem, ptrL, frames));
      if (outR !== outL) outR.set(new Float32Array(mem, ptrR, frames));
      if (++this.meterCounter >= 18) {
        this.meterCounter = 0;
        this.port.postMessage({ type: 'meter', peak: ex.dsp_meter_peak(), rms: ex.dsp_meter_rms() });
      }
    } catch (err) {
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
      this.reportFault(err);
    }
    return true;
  }
}

registerProcessor('rmt-dsp-processor', RmtDspProcessor);
