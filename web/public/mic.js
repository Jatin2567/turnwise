class PCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Int16Array(512);
    this.ptr = 0;
    this.silence = new Float32Array(128);
  }
  process(inputs) {
    // Keep the provider clock running when a source ends or a track is muted.
    const input = inputs[0]?.[0] || this.silence;
    for (const v of input) {
      this.buf[this.ptr++] = Math.max(-1, Math.min(1, v)) * 32767;
      if (this.ptr === 512) {
        this.port.postMessage(this.buf.buffer, [this.buf.buffer]);
        this.buf = new Int16Array(512);
        this.ptr = 0;
      }
    }
    return true;
  }
}
registerProcessor("pcm-frames", PCM);
