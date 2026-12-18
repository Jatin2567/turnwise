class PCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Int16Array(512);
    this.ptr = 0;
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (input)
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
