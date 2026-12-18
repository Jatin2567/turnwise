export type Utterance = {
  answer: string;
  method: "browser" | "gnani" | "keyboard";
  signature?: string;
  recognition_ms?: number;
};
type Callbacks = {
  status: (s: string) => void;
  warn: (s: string) => void;
  submit: (u: Utterance) => void;
  interrupt: () => void;
  playback: (ms: number) => void;
  lost: () => void;
};
export class Duplex {
  private ctx?: AudioContext;
  private mic?: MediaStream;
  private node?: AudioWorkletNode;
  private ws?: WebSocket;
  private output?: AudioBufferSourceNode;
  private recognizer: any;
  private epoch = 0;
  private talking = false;
  private useGnani = false;
  private stopped = false;
  private fallback = false;
  constructor(
    private room: string,
    private device: string,
    private cb: Callbacks,
  ) {}
  async open(gnani: boolean) {
    this.useGnani = gnani;
    this.ctx = new AudioContext({ sampleRate: 16000 });
    await this.ctx.resume();
    if (gnani) {
      await this.ctx.audioWorklet.addModule("/mic.js");
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      if (this.stopped) {
        this.releaseMic();
        return;
      }
      this.node = new AudioWorkletNode(this.ctx, "pcm-frames");
      this.ctx.createMediaStreamSource(this.mic).connect(this.node);
      this.node.connect(this.ctx.destination);
    } else if (!this.browserAvailable())
      throw new Error("Speech recognition unavailable");
  }
  private browserAvailable() {
    return (
      (window as any).SpeechRecognition ||
      (window as any).webkitSpeechRecognition
    );
  }
  private releaseMic() {
    this.mic?.getTracks().forEach((t) => t.stop());
    this.node?.disconnect();
  }
  interrupt() {
    if (!this.talking) return;
    this.talking = false;
    this.output?.stop();
    this.output = undefined;
    window.speechSynthesis?.cancel();
    this.cb.interrupt();
    this.cb.status("Listening");
  }
  pause() {
    this.epoch++;
    this.talking = false;
    this.output?.stop();
    this.output = undefined;
    window.speechSynthesis?.cancel();
    this.ws?.close();
    this.recognizer?.abort();
    if (this.node) this.node.port.onmessage = null;
  }
  close() {
    this.stopped = true;
    this.pause();
    this.releaseMic();
    void this.ctx?.close();
  }
  private browser(epoch: number) {
    const R = this.browserAvailable();
    if (!R) {
      this.cb.status("Use text");
      this.cb.warn(
        "Browser speech is unavailable. Switch to text to continue.",
      );
      return;
    }
    const r = (this.recognizer = new R());
    r.lang = "en-IN";
    r.interimResults = true;
    let done = false;
    r.onspeechstart = () => {
      if (this.epoch === epoch) this.interrupt();
    };
    r.onresult = (e: any) => {
      if (epoch !== this.epoch || done) return;
      const result = e.results[e.resultIndex];
      if (result.isFinal && result[0].transcript.trim()) {
        done = true;
        this.cb.submit({
          answer: result[0].transcript.trim(),
          method: "browser",
        });
      }
    };
    r.onerror = (e: any) => {
      if (
        epoch !== this.epoch ||
        e.error === "no-speech" ||
        e.error === "aborted"
      )
        return;
      done = true;
      this.cb.status("Use text");
      this.cb.warn(
        "Browser speech could not start (" +
          e.error +
          "). Use text or retry the microphone.",
      );
    };
    r.onend = () => {
      if (this.epoch === epoch && !done)
        setTimeout(() => {
          if (this.epoch === epoch) this.browser(epoch);
        }, 300);
    };
    try {
      r.start();
    } catch {
      this.cb.warn("Microphone busy. Switch to text or retry.");
    }
  }
  private listen(seq: number, epoch: number, attempt = 0) {
    if (this.epoch !== epoch) return;
    if (!this.useGnani || this.fallback) {
      this.browser(epoch);
      return;
    }
    const socket = (this.ws = new WebSocket(
      (location.protocol === "https:" ? "wss:" : "ws:") +
        "//" +
        location.host +
        "/api/listen/" +
        this.room,
    ));
    let connected = false,
      failed = false,
      loud = 0;
    const timer = setTimeout(() => {
      if (!connected) socket.close();
    }, 8500);
    socket.onopen = () =>
      socket.send(JSON.stringify({ device: this.device, seq }));
    socket.onmessage = (e) => {
      if (epoch !== this.epoch) return;
      const event = JSON.parse(e.data);
      if (event.type === "connected") {
        connected = true;
        clearTimeout(timer);
        if (!this.talking) this.cb.status("Listening");
        if (this.node)
          this.node.port.onmessage = (frame) => {
            if (
              epoch !== this.epoch ||
              socket.readyState !== 1 ||
              socket.bufferedAmount > 64000
            )
              return;
            socket.send(frame.data);
            if (this.talking) {
              const data = new Int16Array(frame.data);
              let energy = 0;
              for (const value of data) energy += value * value;
              loud = Math.sqrt(energy / data.length) > 1750 ? loud + 1 : 0;
              if (loud >= 4) this.interrupt();
            }
          };
      }
      if (event.type === "speech_start") this.interrupt();
      if (event.type === "processing") this.cb.status("Transcribing");
      if (event.type === "transcript")
        this.cb.submit({
          answer: event.text,
          method: "gnani",
          signature: event.signature,
          recognition_ms: Math.max(0, Math.round(event.ms || 0)),
        });
      if (event.type === "unavailable") failed = true;
    };
    socket.onclose = () => {
      clearTimeout(timer);
      if (epoch !== this.epoch) return;
      this.cb.lost();
      if (attempt < 2 && !failed) {
        this.cb.status("Reconnecting");
        this.cb.warn(
          "Audio connection lost. Please repeat any unfinished answer when listening resumes.",
        );
        setTimeout(
          () => this.listen(seq, epoch, attempt + 1),
          600 * (attempt + 1),
        );
      } else {
        this.fallback = true;
        this.releaseMic();
        this.cb.warn(
          "Prisma unavailable. Browser recognition is active if supported. You can switch to text.",
        );
        this.cb.status("Browser voice");
        this.browser(epoch);
      }
    };
  }
  async ask(prompt: string, seq: number) {
    this.pause();
    const epoch = this.epoch,
      start = performance.now();
    this.talking = true;
    this.cb.status("Preparing audio");
    this.listen(seq, epoch);
    const played = () => {
      if (epoch === this.epoch && this.talking) {
        this.cb.status("Speaking");
        this.cb.playback(Math.round(performance.now() - start));
      }
    };
    const done = () => {
      if (epoch === this.epoch && this.talking) {
        this.talking = false;
        this.cb.status(
          this.useGnani && !this.fallback && this.ws?.readyState !== 1
            ? "Connecting"
            : "Listening",
        );
      }
    };
    if (this.useGnani) {
      try {
        const res = await fetch(
          "/api/room/" + this.room + "/audio?seq=" + seq,
          {
            headers: { Authorization: "Bearer " + this.device },
            signal: AbortSignal.timeout(6500),
          },
        );
        if (!res.ok) throw new Error();
        const buffer = await this.ctx!.decodeAudioData(await res.arrayBuffer());
        if (epoch !== this.epoch || !this.talking) return;
        const src = (this.output = this.ctx!.createBufferSource());
        src.buffer = buffer;
        src.connect(this.ctx!.destination);
        src.onended = done;
        src.start();
        played();
        return;
      } catch {
        if (epoch !== this.epoch || !this.talking) return;
        this.cb.warn("Timbre unavailable. Using your browser’s voice.");
      }
    }
    if (epoch !== this.epoch || !this.talking) return;
    if (!window.speechSynthesis) {
      done();
      return;
    }
    const utterance = new SpeechSynthesisUtterance(prompt);
    utterance.lang = "en-IN";
    utterance.onstart = played;
    utterance.onend = done;
    utterance.onerror = done;
    window.speechSynthesis.speak(utterance);
  }
}
