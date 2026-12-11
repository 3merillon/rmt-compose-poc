// AudioWorkletProcessor wrapping standalone Rust rmt_dsp.wasm with zero bundler deps.
const MAX_BLOCK = 512;
const MAX_PRE_READY_NOTE_ONS = 512;
const MAX_PENDING_NOTE_ONS = 2048;

function comparePending(a, b) {
  if (a.frame !== b.frame) return a.frame - b.frame;
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.id !== b.id) return a.id - b.id;
  if (a.typeOrder !== b.typeOrder) return a.typeOrder - b.typeOrder;
  return a.seq - b.seq;
}

class RmtDspProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.exports = null;
    this.ready = false;
    this.meterCounter = 0;
    this.queue = [];
    this.preReadyNoteOns = 0;
    this.pending = [];
    this.pendingNoteOns = 0;
    this.seq = 0;
    const wasmBytes = options?.processorOptions?.wasmBytes;
    if (wasmBytes) {
      WebAssembly.instantiate(wasmBytes, {}).then(({ instance }) => {
        this.exports = instance.exports;
        this.exports.dsp_init(sampleRate);
        this.ready = true;
        for (const msg of this.queue) this.handleMessage(msg);
        this.queue.length = 0;
        this.preReadyNoteOns = 0;
        this.port.postMessage({ type: 'ready', sampleRate });
      }).catch((err) => {
        this.port.postMessage({ type: 'error', message: String(err) });
      });
    }
    this.reportedFault = false;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (!m || typeof m !== 'object') return;
      if (!this.ready) {
        if (m.type === 'panic') {
          this.queue = this.queue.filter((q) => q && q.type !== 'noteOn' && q.type !== 'noteOff');
          this.preReadyNoteOns = 0;
          this.queue.push(m);
        } else if (m.type === 'noteOn') {
          if (this.preReadyNoteOns < MAX_PRE_READY_NOTE_ONS) {
            this.queue.push(m);
            this.preReadyNoteOns++;
          }
        } else {
          // Control messages (noteOff/space/delay/master) bypass the noteOn cap.
          this.queue.push(m);
        }
        return;
      }
      this.handleMessage(m);
    };
  }

  reportFault(err) {
    if (this.reportedFault) return;
    this.reportedFault = true;
    this.ready = false;
    this.pending.length = 0;
    this.pendingNoteOns = 0;
    try { this.port.postMessage({ type: 'error', message: `Studio DSP fault: ${String(err)}` }); } catch {}
  }

  insertSorted(entry) {
    let lo = 0;
    let hi = this.pending.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (comparePending(this.pending[mid], entry) <= 0) lo = mid + 1;
      else hi = mid;
    }
    this.pending.splice(lo, 0, entry);
  }

  removePending(id, type) {
    let removed = false;
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const ev = this.pending[i];
      if (ev.id === id && ev.msg.type === type) {
        this.pending.splice(i, 1);
        if (type === 'noteOn' && this.pendingNoteOns > 0) this.pendingNoteOns--;
        removed = true;
      }
    }
    return removed;
  }

  enqueueTimed(m, frame) {
    const id = m.id >>> 0;
    const isOn = m.type === 'noteOn';
    if (isOn) {
      if (this.pendingNoteOns >= MAX_PENDING_NOTE_ONS) return;
      // If a matching noteOff was already scheduled at the exact same frame, elevate it so noteOn precedes noteOff.
      let pairedOff = null;
      for (let i = 0; i < this.pending.length; i++) {
        const ev = this.pending[i];
        if (ev.frame > frame) break;
        if (ev.frame === frame && ev.id === id && ev.msg.type === 'noteOff') {
          pairedOff = this.pending.splice(i, 1)[0];
          break;
        }
      }
      this.insertSorted({ frame, rank: 1, id, typeOrder: 0, seq: this.seq++, msg: m });
      this.pendingNoteOns++;
      if (pairedOff) {
        pairedOff.rank = 1;
        this.insertSorted(pairedOff);
      }
      return;
    }

    // noteOff: supersede any older pending noteOff for this unique voice ID so updates/restores stay deterministic.
    this.removePending(id, 'noteOff');
    let hasSameFrameOn = false;
    for (let i = 0; i < this.pending.length; i++) {
      const ev = this.pending[i];
      if (ev.frame > frame) break;
      if (ev.frame === frame && ev.id === id && ev.msg.type === 'noteOn') {
        hasSameFrameOn = true;
        break;
      }
    }
    // Distinct IDs sort noteOff (rank 0) before noteOn (rank 1); same-ID pairs sort noteOn before noteOff (both rank 1).
    this.insertSorted({ frame, rank: hasSameFrameOn ? 1 : 0, id, typeOrder: 1, seq: this.seq++, msg: m });
  }

  handleMessage(m) {
    if (!this.exports || !m) return;
    if (m.type === 'panic') {
      this.pending.length = 0;
      this.pendingNoteOns = 0;
      this.dispatchMessage(m);
      return;
    }
    if (m.type === 'noteOn' || m.type === 'noteOff') {
      const nowFrame = typeof currentFrame === 'number' ? currentFrame : 0;
      if (typeof m.frame === 'number' && Number.isFinite(m.frame)) {
        const frame = Math.max(0, Math.round(m.frame));
        if (frame > nowFrame) {
          this.enqueueTimed(m, frame);
          return;
        }
        if (m.type === 'noteOff') {
          const id = m.id >>> 0;
          this.removePending(id, 'noteOn');
          this.removePending(id, 'noteOff');
        }
      } else if (m.type === 'noteOff') {
        // Immediate unframed noteOff cancels any future pending noteOn for the same voice ID so it cannot stick.
        const id = m.id >>> 0;
        this.removePending(id, 'noteOn');
        this.removePending(id, 'noteOff');
      }
    }
    this.dispatchMessage(m);
  }

  dispatchMessage(m) {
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
            m.id >>> 0,
            m.program >>> 0,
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
          ex.dsp_note_off(m.id >>> 0);
          break;
        case 'space':
          ex.dsp_set_space(m.preset >>> 0, numOr(m.wet, 0));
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
      const totalFrames = outL.length;
      const blockStart = typeof currentFrame === 'number' ? currentFrame : 0;
      const ex = this.exports;
      let offset = 0;
      let head = 0;
      while (offset < totalFrames) {
        const curFrame = blockStart + offset;
        while (head < this.pending.length && this.pending[head].frame <= curFrame) {
          const ev = this.pending[head++];
          if (ev.msg.type === 'noteOn' && this.pendingNoteOns > 0) this.pendingNoteOns--;
          this.dispatchMessage(ev.msg);
          if (!this.ready) {
            this.pending.length = 0;
            this.pendingNoteOns = 0;
            outL.fill(0, offset);
            if (outR !== outL) outR.fill(0, offset);
            return true;
          }
        }
        const nextEventOffset = head < this.pending.length
          ? Math.min(totalFrames, this.pending[head].frame - blockStart)
          : totalFrames;
        const chunk = Math.min(MAX_BLOCK, Math.max(1, nextEventOffset - offset));
        ex.dsp_render(chunk);
        const mem = ex.memory.buffer;
        const ptrL = ex.dsp_out_l_ptr() >>> 0;
        const ptrR = ex.dsp_out_r_ptr() >>> 0;
        outL.set(new Float32Array(mem, ptrL, chunk), offset);
        if (outR !== outL) outR.set(new Float32Array(mem, ptrR, chunk), offset);
        offset += chunk;
      }
      if (head > 0) this.pending.splice(0, head);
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
