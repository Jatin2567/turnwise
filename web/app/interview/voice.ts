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
  interrupt: (ms: number | null) => void;
  playback: (ms: number, response: number | null) => void;
  lost: () => void;
  caption: (s: string) => void;
  level: (v: number) => void;
};

// Extra thinking time after provider endpointing. This is a linguistic heuristic.
export function graceMs(text: string) {
  const phrase = text
    .trim()
    .toLowerCase()
    .replace(/[.?!]+$/, "");
  if (
    /\b(and|or|but|so|if|when|because|then|the|a|an|maybe|first|also|with|for|to|is|would|could|like|um|uh|let me think|i think|give me a second)[, ]*$/.test(
      phrase,
    ) ||
    /[,—-]$/.test(phrase)
  )
    return 2300;
  if (/^(skip|pass|repeat|next question|repeat that)$/.test(phrase)) return 250;
  return phrase.split(/\s+/).length < 6 ? 1250 : 650;
}

export class Duplex {
  private ctx?: AudioContext;
  private mic?: MediaStream;
  private node?: AudioWorkletNode;
  private ws?: WebSocket;
  private sources = new Set<AudioBufferSourceNode>();
  private request?: AbortController;
  private recognizer: any;
  private epoch = 0;
  private talking = false;
  private useGnani = false;
  private stopped = false;
  private fallback = false;
  private draft?: Utterance;
  private hold = false;
  private timer?: ReturnType<typeof setTimeout>;
  private lastSpeech = 0;
  private awaitingSpeech = false;
  private waitingSince = 0;
  private endMark = 0;
  private blocked = false;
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
    this.cb.level(0);
  }
  private stopOutput() {
    this.talking = false;
    this.request?.abort();
    for (const src of this.sources) {
      src.onended = null;
      src.stop();
    }
    this.sources.clear();
    window.speechSynthesis?.cancel();
  }
  interrupt(firstFrame = 0) {
    if (!this.talking) return;
    this.stopOutput();
    this.cb.interrupt(
      firstFrame ? Math.round(performance.now() - firstFrame) : null,
    );
    this.cb.status("Listening");
  }
  pause() {
    this.epoch++;
    clearTimeout(this.timer);
    this.stopOutput();
    this.ws?.close();
    this.recognizer?.abort();
    if (this.node) this.node.port.onmessage = null;
    this.draft = undefined;
    this.blocked = false;
    this.awaitingSpeech = false;
    this.cb.caption("");
    this.cb.level(0);
  }
  close() {
    this.stopped = true;
    this.pause();
    this.releaseMic();
    void this.ctx?.close();
  }
  setManual(on: boolean) {
    this.hold = on;
    this.schedule();
  }
  private schedule() {
    clearTimeout(this.timer);
    if (!this.draft || this.blocked || this.awaitingSpeech) return;
    this.cb.status(this.hold ? "Ready to send" : "Listening");
    if (!this.hold)
      this.timer = setTimeout(() => this.finish(), graceMs(this.draft.answer));
  }
  finish() {
    if (!this.draft) return;
    if (this.awaitingSpeech) {
      if (performance.now() - this.waitingSince < 4500) {
        this.cb.warn(
          "Still transcribing. Wait for the next caption or try sending again in a few seconds.",
        );
        return;
      }
      if (
        !window.confirm(
          "The last part may still be transcribing. Send only the words shown?",
        )
      )
        return;
    }
    clearTimeout(this.timer);
    this.endMark = this.draft.method === "gnani" ? this.lastSpeech : 0;
    const answer = this.draft;
    this.draft = undefined;
    this.cb.submit(answer);
  }
  private receive(u: Utterance) {
    this.interrupt();
    this.draft = u;
    this.awaitingSpeech = false;
    this.cb.caption(u.answer);
    this.schedule();
  }
  private onset() {
    this.interrupt();
    this.awaitingSpeech = true;
    this.waitingSince = performance.now();
    clearTimeout(this.timer);
    this.cb.status("Listening");
  }
  private browser(epoch: number) {
    const R = this.browserAvailable();
    if (!R) {
      this.cb.status("Use text");
      this.cb.warn("Speech is unavailable. Switch to text to continue.");
      return;
    }
    const r = (this.recognizer = new R());
    r.lang = "en-IN";
    r.interimResults = true;
    let done = false;
    r.onspeechstart = () => {
      if (this.epoch === epoch) this.onset();
    };
    r.onresult = (e: any) => {
      if (epoch !== this.epoch || done) return;
      const result = e.results[e.resultIndex];
      const line = (
        (this.draft?.answer || "") +
        " " +
        result[0].transcript
      ).trim();
      if (result.isFinal && line) {
        done = true;
        this.receive({ answer: line, method: "browser" });
      } else this.cb.caption(line);
    };
    let failed = false;
    r.onerror = (e: any) => {
      if (
        epoch !== this.epoch ||
        e.error === "no-speech" ||
        e.error === "aborted"
      )
        return;
      failed = true;
      this.cb.status("Use text");
      this.cb.warn(
        "Browser speech failed (" + e.error + "). Switch to text to continue.",
      );
    };
    r.onend = () => {
      if (this.epoch === epoch && !failed)
        setTimeout(() => {
          if (this.epoch === epoch) this.browser(epoch);
        }, 170);
    };
    try {
      r.start();
    } catch {
      this.cb.warn("Microphone busy. Switch to text or retry.");
    }
  }
  private listen(seq: number, epoch: number, attempt = 0, revision?: number) {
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
      loud = 0,
      first = 0,
      frames = 0;
    const timer = setTimeout(() => {
      if (!connected) socket.close();
    }, 8500);
    socket.onopen = () =>
      socket.send(JSON.stringify({ device: this.device, seq, revision }));
    socket.onmessage = (e) => {
      if (epoch !== this.epoch || this.ws !== socket) return;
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
            const data = new Int16Array(frame.data);
            let energy = 0;
            for (const value of data) energy += value * value;
            const rms = Math.sqrt(energy / data.length),
              now = performance.now();
            if (++frames % 3 === 0) this.cb.level(Math.min(1, rms / 4700));
            if (rms > 650) this.lastSpeech = now;
            if (rms > 1200) {
              if (loud++ === 0) first = now;
              if (loud >= 3) {
                this.interrupt(first);
                if (this.draft && !this.awaitingSpeech) this.schedule();
              }
            } else loud = 0;
          };
      }
      if (event.type === "speech_start") this.onset();
      if (event.type === "processing") {
        clearTimeout(this.timer);
        this.awaitingSpeech = true;
        this.waitingSince = performance.now();
        this.cb.status("Transcribing");
      }
      if (event.type === "transcript")
        this.receive({
          answer: event.text,
          method: "gnani",
          signature: event.signature,
          recognition_ms: Math.max(0, Math.round(event.ms || 0)),
        });
      if (event.type === "unavailable" || event.type === "too_long")
        failed = true;
    };
    socket.onclose = () => {
      clearTimeout(timer);
      if (epoch !== this.epoch || this.ws !== socket) return;
      this.cb.lost();
      if (this.draft) {
        clearTimeout(this.timer);
        this.blocked = true;
        this.awaitingSpeech = false;
        this.fallback = true;
        this.releaseMic();
        this.cb.status("Caption saved locally");
        this.cb.warn(
          "Audio stopped. Send the displayed caption, or use text mode to finish it.",
        );
        return;
      }
      if (attempt < 2 && !failed) {
        this.cb.status("Reconnecting");
        this.cb.warn(
          "Audio connection lost. Please repeat any unfinished answer when listening resumes.",
        );
        setTimeout(
          () => this.listen(seq, epoch, attempt + 1, revision),
          600 * (attempt + 1),
        );
      } else {
        this.fallback = true;
        this.releaseMic();
        this.cb.warn(
          "Prisma unavailable. Using browser recognition if supported. You can switch to text.",
        );
        this.cb.status("Browser voice");
        this.browser(epoch);
      }
    };
  }
  async ask(prompt: string, seq: number, repair = "", revision?: number) {
    this.pause();
    const epoch = this.epoch,
      start = performance.now(),
      previousEnd = repair ? 0 : this.endMark;
    this.lastSpeech = 0;
    this.endMark = 0;
    this.talking = repair !== "think" && repair !== "echo";
    this.cb.status(this.talking ? "Preparing audio" : "Listening");
    this.listen(seq, epoch, 0, revision);
    if (!this.talking) return;
    let began = false;
    const current = () => epoch === this.epoch && this.talking;
    const played = (offset = 0) => {
      if (current() && !began) {
        began = true;
        const when = performance.now() + offset;
        this.cb.status("Speaking");
        this.cb.playback(
          Math.round(when - start),
          previousEnd ? Math.min(120000, Math.round(when - previousEnd)) : null,
        );
      }
    };
    const done = () => {
      if (current()) {
        this.talking = false;
        this.cb.status(
          this.useGnani && !this.fallback && this.ws?.readyState !== 1
            ? "Connecting"
            : "Listening",
        );
      }
    };
    if (this.useGnani) {
      const controller = (this.request = new AbortController());
      const timeout = setTimeout(() => controller.abort(), 12000);
      try {
        const res = await fetch(
          "/api/room/" +
            this.room +
            "/audio?seq=" +
            seq +
            "&streaming=true" +
            (revision == null ? "" : "&revision=" + revision),
          {
            headers: { Authorization: "Bearer " + this.device },
            signal: controller.signal,
          },
        );
        if (!current()) return;
        if (res.status === 409 || res.status === 410) {
          this.pause();
          this.cb.status("Question changed");
          this.cb.warn(
            "This question changed in another tab. Refresh to resume the saved interview.",
          );
          return;
        }
        if (!res.ok || !res.body) throw new Error();
        const reader = res.body.getReader(),
          ctx = this.ctx!;
        let next = 0,
          tail: number | undefined,
          complete = false;
        while (current()) {
          const { value, done: ended } = await reader.read();
          if (!current()) return;
          if (ended) break;
          const bytes =
            tail === undefined ? value : new Uint8Array([tail, ...value]);
          tail = bytes.length % 2 ? bytes[bytes.length - 1] : undefined;
          const samples = Math.floor(bytes.length / 2);
          if (!samples) continue;
          const raw = new DataView(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength,
          );
          const buf = ctx.createBuffer(1, samples, 16000),
            data = buf.getChannelData(0);
          for (let i = 0; i < samples; i++)
            data[i] = raw.getInt16(2 * i, true) / 32768;
          const src = ctx.createBufferSource();
          src.buffer = buf;
          src.connect(ctx.destination);
          this.sources.add(src);
          src.onended = () => {
            this.sources.delete(src);
            if (complete && !this.sources.size) done();
          };
          next = Math.max(next, ctx.currentTime + 0.025);
          src.start(next);
          played(Math.max(0, (next - ctx.currentTime) * 1000));
          next += buf.duration;
        }
        if (!current()) return;
        if (!began) throw new Error();
        complete = true;
        if (!this.sources.size) done();
        return;
      } catch {
        if (!current()) return;
        if (began) {
          this.stopOutput();
          this.cb.warn(
            "Playback was interrupted. Select Repeat to hear the question again.",
          );
          this.cb.status("Listening");
          return;
        }
        this.cb.warn("Timbre unavailable. Using your browser’s voice.");
      } finally {
        clearTimeout(timeout);
      }
    }
    if (!current()) return;
    if (!window.speechSynthesis) {
      done();
      return;
    }
    const utterance = new SpeechSynthesisUtterance(prompt);
    utterance.lang = "en-IN";
    utterance.onstart = () => played();
    utterance.onend = done;
    utterance.onerror = done;
    window.speechSynthesis.speak(utterance);
  }
}
