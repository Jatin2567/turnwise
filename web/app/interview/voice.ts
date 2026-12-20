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
  preview?: (s: string) => void;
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
    return 3500;
  if (/^(skip|pass|repeat|next question|repeat that)$/.test(phrase)) return 250;
  return phrase.split(/\s+/).length < 6 ? 3000 : 2500;
}

export type Profile = "standard" | "quiet" | "noisy";
type Options = {
  // The isolated rehearsal feeds a fixed generated clip through the worklet.
  // Never request a microphone or start a browser speech service in this mode.
  rehearsal?: {
    clip: () => string;
    questionAudio: (pcm: Float32Array) => void;
  };
  profile?: Profile;
  input?: string;
  devices?: (mics: MediaDeviceInfo[]) => void;
  check?: {
    invite: string;
    sample: boolean;
    result: (text: string) => void;
    fail: (why: string) => void;
  };
};

// Capture immediately, even before the provider acknowledges the stream.
// Trim leading silence only. If speech overflows, require candidate review.
export class PreRoll {
  private frames: ArrayBuffer[] = [];
  private started = false;
  lost = false;
  push(frame: ArrayBuffer, rms: number) {
    if (rms >= 55) this.started = true;
    this.frames.push(frame);
    if (this.frames.length > (this.started ? 75 : 8)) {
      this.frames.shift();
      if (this.started) this.lost = true;
    }
  }
  drain(send: (frame: ArrayBuffer) => void) {
    for (const f of this.frames) send(f);
    this.frames = [];
    this.started = false;
    this.lost = false;
  }
}

// Only used while the interviewer is speaking. At 16 kHz each packet is
// 32 ms. Preserve the onset, including softer consonants, while deciding
// whether to yield the floor. Outside playback every frame goes to STT.
export class PlaybackGuard {
  private recent: { frame: ArrayBuffer; level: number; at: number }[] = [];
  constructor(
    private profile: Profile,
    private opening: boolean,
  ) {}

  private voiced(pcm: Int16Array, rms: number) {
    if (rms < { quiet: 210, standard: 360, noisy: 780 }[this.profile])
      return false;
    // Reject DC, short impulses and broadband clicks. Look for periodic
    // energy over a broad voice pitch range, without assuming a fixed pitch.
    let mean = 0;
    for (const x of pcm) mean += x;
    mean /= pcm.length;
    if (rms * rms - mean * mean < rms * rms * 0.5) return false;
    for (let lag = 36; lag <= 240; lag += 2) {
      let a = 0,
        b = 0,
        cross = 0;
      for (let j = lag; j < pcm.length; j += 2) {
        const x = pcm[j] - mean,
          y = pcm[j - lag] - mean;
        a += x * x;
        b += y * y;
        cross += x * y;
      }
      if (a && b && cross > 0.52 * Math.sqrt(a * b)) return true;
    }
    return false;
  }

  push(frame: ArrayBuffer, rms: number, now: number) {
    const level = this.voiced(new Int16Array(frame), rms) ? rms : 0;
    const window = this.recent;
    if (window.length && now - window[window.length - 1].at > 180) this.clear();
    window.push({ frame, level, at: now });
    if (window.length > 14) window.shift();
    if (!level) return null;
    const voiced = window
      .slice(this.opening ? -12 : -10)
      .filter((x) => x.level);
    if (voiced.length < (this.opening ? 8 : 6)) return null;
    const levels = voiced.map((x) => x.level);
    // Steady fan hum can be periodic too. Speech varies across syllables.
    const tail = levels.slice(-4);
    if (
      Math.max(...levels) < 1.27 * Math.min(...levels) ||
      Math.max(...tail) < 1.12 * Math.min(...tail)
    )
      return null;
    return voiced[0].at;
  }

  drain(send: (frame: ArrayBuffer) => void, interrupted: boolean) {
    // A speaker may start just before the last syllable of the question.
    const tail = interrupted ? this.recent : this.recent.slice(-6);
    if (interrupted || tail.some((x) => x.level)) {
      for (const x of tail) send(x.frame);
    }
    this.clear();
  }
  clear() {
    this.recent.length = 0;
  }
}

// Credit silence already spent waiting for the provider. Keep time to
// continue after a late caption, and learn a speaker's longer pauses.
export function submissionDelay(
  text: string,
  silence: number,
  observedPause: number,
) {
  const base = graceMs(text);
  if (base === 250) return base;
  if (
    /\b(that'?s (?:all|it|my answer)|that is all|i(?:'m| am) done|end of (?:my )?answer)[.!? ]*$/i.test(
      text,
    )
  )
    return 550;
  const target = Math.max(base, Math.min(3900, observedPause + 650));
  return Math.max(base >= 3500 ? 1650 : 950, target - Math.max(0, silence));
}

export class Duplex {
  private ctx?: AudioContext;
  private sample?: AudioBufferSourceNode;
  private providerReady = false;
  private rehearsedAnswer?: AudioBufferSourceNode;
  private readyToAnswer = false;
  private playAnswer() {
    if (!this.readyToAnswer || !this.providerReady || !this.rehearsedAnswer)
      return;
    this.readyToAnswer = false;
    this.rehearsedAnswer.start(this.ctx!.currentTime + 0.45);
    this.cb.status("Sample answer");
  }
  private watchdog?: ReturnType<typeof setInterval>;
  private handshake?: ReturnType<typeof setTimeout>;
  private pending = new Set<string>();
  // Some gateways omit utterance_id on speech_start and include it on the final.
  private anonymousStarts = 0;
  private clearPending() {
    this.pending.clear();
    this.anonymousStarts = 0;
  }
  private mic?: MediaStream;
  private node?: AudioWorkletNode;
  private ws?: WebSocket;
  private sources = new Set<AudioBufferSourceNode>();
  private request?: AbortController;
  private recognizer: any;
  private localRecognizer: any;
  private localResultCount = 0;
  private previewFrom = 0;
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
  private letFinish = false;
  private pauseLength = 0;
  private question = "";
  private playbackGuard?: PlaybackGuard;
  setLetFinish(enabled: boolean) {
    this.letFinish = enabled;
    this.playbackGuard?.clear();
  }
  constructor(
    private room: string,
    private device: string,
    private cb: Callbacks,
    private options: Options = {},
  ) {}
  async open(gnani: boolean) {
    if (this.options.rehearsal && !gnani)
      throw Error("Speech service unavailable");
    this.useGnani = gnani;
    this.ctx = new AudioContext({ sampleRate: 16000 });
    await this.ctx.resume();
    if (this.stopped) return;
    if (gnani) {
      const ctx = this.ctx;
      await ctx.audioWorklet.addModule("/mic.js");
      if (this.stopped) return;
      const node = (this.node = new AudioWorkletNode(ctx, "pcm-frames"));
      node.port.onmessage = () => {};
      node.connect(ctx.destination);
      if (this.options.rehearsal) return;
      const { input, check } = this.options;
      if (check?.sample) {
        const controller = (this.request = new AbortController());
        const res = await fetch("/api/room/" + this.room + "/sample", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + this.device,
            "X-Invite": check.invite,
          },
          signal: controller.signal,
        });
        if (!res.ok) throw Error("Sample unavailable");
        const buffer = await ctx.decodeAudioData(await res.arrayBuffer());
        if (this.stopped) return;
        const source = (this.sample = ctx.createBufferSource());
        source.buffer = buffer;
        const attenuate = ctx.createGain();
        attenuate.gain.value = 0.25;
        source.connect(attenuate).connect(node);
        return;
      }
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(input ? { deviceId: { exact: input } } : {}),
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
      const track = this.mic.getAudioTracks()[0];
      track.onended = () => {
        if (this.stopped) return;
        const msg =
          "Microphone disconnected. Reconnect it and retry, or switch to text.";
        if (check) {
          check.fail(msg);
          return;
        }
        this.protect(msg);
        this.cb.status("Microphone disconnected");
      };
      // The capture device already applies automatic gain. Preserve headroom.
      ctx.createMediaStreamSource(this.mic).connect(node);
      if (this.options.devices && navigator.mediaDevices.enumerateDevices)
        void navigator.mediaDevices
          .enumerateDevices()
          .then((devices) => {
            if (!this.stopped)
              this.options.devices?.(
                devices.filter((d) => d.kind === "audioinput" && d.deviceId),
              );
          })
          .catch(() => {});
    } else if (!this.browserAvailable())
      throw new Error("Speech recognition unavailable");
  }
  startCheck() {
    if (!this.options.check || this.stopped || !this.useGnani) return;
    this.cb.status("Connecting");
    this.listen(0, this.epoch);
  }
  private protect(message: string) {
    clearTimeout(this.timer);
    this.blocked = true;
    this.cb.warn(message);
  }
  private browserAvailable() {
    return (
      (window as any).SpeechRecognition ||
      (window as any).webkitSpeechRecognition
    );
  }
  private clearPreview() {
    this.previewFrom = this.localResultCount;
    this.cb.preview?.("");
  }
  private stopPreview() {
    const r = this.localRecognizer;
    this.localRecognizer = undefined;
    if (r) {
      r.onresult = null;
      r.onend = null;
      r.onerror = null;
      try {
        r.abort();
      } catch {}
    }
    this.localResultCount = 0;
    this.clearPreview();
  }
  // Opportunistic device-only interim words. Never use a network recognizer
  // here, request another microphone, or put these words in the signed draft.
  private async startPreview(current: () => boolean) {
    const track = this.mic?.getAudioTracks()[0];
    if (
      !this.cb.preview ||
      this.options.check ||
      !track ||
      track.readyState !== "live"
    )
      return;
    try {
      const R = this.browserAvailable();
      if (
        !R ||
        typeof R.available !== "function" ||
        !("processLocally" in R.prototype)
      )
        return;
      for (const lang of ["en-IN", "en-US"]) {
        const options = {
          langs: [lang],
          processLocally: true,
          quality: "dictation",
        };
        const state = await R.available(options);
        if (!current() || !this.providerReady || track.readyState !== "live")
          return;
        if (state !== "available") continue;
        const r = new R();
        r.processLocally = true;
        if (r.processLocally !== true) return;
        this.localRecognizer = r;
        r.lang = lang;
        r.interimResults = true;
        r.continuous = true;
        r.onresult = (e: any) => {
          if (!current() || r !== this.localRecognizer) return;
          this.localResultCount = e.results.length;
          if (this.talking || !this.awaitingSpeech) return;
          const part = Array.from(e.results as ArrayLike<any>)
            .slice(this.previewFrom)
            .map((x) => x[0].transcript.trim())
            .join(" ");
          this.cb.preview?.(part);
        };
        r.onerror = r.onend = () => {
          if (r === this.localRecognizer) {
            this.localRecognizer = undefined;
            this.clearPreview();
          }
        };
        r.start(track);
        return;
      }
    } catch {
      if (current()) this.stopPreview();
    }
  }
  private releaseMic() {
    this.stopPreview();
    this.mic?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    if (this.sample) {
      this.sample.disconnect();
    }
    this.sample = undefined;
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
    this.playbackGuard = undefined;
    this.readyToAnswer = false;
    if (this.rehearsedAnswer) {
      this.rehearsedAnswer.disconnect();
      this.rehearsedAnswer = undefined;
    }
    this.providerReady = false;
    this.clearPending();
    clearTimeout(this.handshake);
    clearInterval(this.watchdog);
    clearTimeout(this.timer);
    this.stopOutput();
    this.ws?.close();
    this.stopPreview();
    this.recognizer?.abort();
    if (this.node) this.node.port.onmessage = () => {};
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
    if (!this.hold) {
      const elapsed = this.lastSpeech ? performance.now() - this.lastSpeech : 0;
      this.timer = setTimeout(
        () => this.finish(),
        submissionDelay(this.draft.answer, elapsed, this.pauseLength),
      );
    }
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
    this.awaitingSpeech = this.pending.size > 0 || this.anonymousStarts > 0;
    this.cb.caption(u.answer);
    if (this.awaitingSpeech) this.cb.status("Hearing you");
    this.schedule();
  }
  private onset() {
    if (this.talking) return;
    this.awaitingSpeech = true;
    this.waitingSince = performance.now();
    clearTimeout(this.timer);
    this.cb.status(this.options.check ? "Listening" : "Hearing you");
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
    const prefix = this.draft?.answer || "";
    let finalLine = "";
    let ignored = 0;
    r.onspeechstart = () => {
      if (this.epoch === epoch) this.onset();
    };
    r.onresult = (e: any) => {
      if (epoch !== this.epoch || this.recognizer !== r) return;
      const all = Array.from(e.results as ArrayLike<any>);
      if (this.talking) {
        // Browser fallback has no PCM gate. Wait for actual words, and
        // discard backchannels and recognizer pickup of the question.
        const words = all
          .slice(ignored)
          .map((x) => x[0].transcript)
          .join(" ")
          .toLowerCase()
          .replace(/[^\w' ]/g, "")
          .trim();
        const echo = this.question
          .toLowerCase()
          .replace(/[^\w' ]/g, "")
          .includes(words);
        if (
          this.letFinish ||
          echo ||
          /^(uh|um|hmm|yes|yeah|ok|okay|hello|hi|right)$/.test(words) ||
          (words.split(/\s+/).length < 2 &&
            !/^(repeat|skip|stop|wait|clarify)$/.test(words))
        ) {
          while (ignored < all.length && all[ignored].isFinal) ignored++;
          return;
        }
        this.interrupt();
      }
      const results = all.slice(ignored);
      const join = (final: boolean) =>
        results
          .filter((x) => !!x.isFinal === final)
          .map((x) => x[0].transcript.trim())
          .join(" ")
          .trim();
      const stable = join(true),
        provisional = join(false);
      if (stable && stable !== finalLine) {
        finalLine = stable;
        this.receive({
          answer: (prefix + " " + stable).trim(),
          method: "browser",
        });
      }
      if (provisional && !this.awaitingSpeech) this.onset();
      this.cb.preview?.(provisional);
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
      if (this.epoch !== epoch || this.recognizer !== r) return;
      this.cb.preview?.("");
      if (this.awaitingSpeech && !failed) {
        this.awaitingSpeech = false;
        this.cb.status("Listening");
        this.cb.warn(
          "No final words came through. Please repeat the last phrase.",
        );
      }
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
    const { profile = "standard", check } = this.options;
    const current = () => this.epoch === epoch && this.ws === socket;
    const queue = new PreRoll();
    const threshold = { standard: 195, quiet: 115, noisy: 480 }[profile];
    const guard = (this.playbackGuard = new PlaybackGuard(profile, seq === 0));
    const missing =
      "Some audio was lost. Check your caption before sending, or retry this answer.";
    let failed = false,
      loud = 0,
      frames = 0,
      quietSince = performance.now(),
      warned = false;
    let localEnd = 0,
      detectedSound = false,
      reviewTimerArmed = false,
      waitingForFinal = 0;
    this.providerReady = false;
    this.handshake = setTimeout(() => {
      if (current() && !this.providerReady) socket.close();
    }, 22000);
    socket.onopen = () => {
      if (current())
        socket.send(
          JSON.stringify({
            device: this.device,
            seq,
            revision,
            profile,
            ...(check
              ? { check: true, consent: true, invite: check.invite }
              : {}),
          }),
        );
    };
    const write = (frame: ArrayBuffer) => {
      if (socket.readyState !== 1 || socket.bufferedAmount > 96000) {
        if (!this.blocked) this.protect(missing);
        return;
      }
      socket.send(frame);
    };
    const forward = (frame: ArrayBuffer, rms = 55) => {
      if (this.providerReady) write(frame);
      else queue.push(frame, rms);
    };
    if (this.node)
      this.node.port.onmessage = ({ data }) => {
        if (!current()) return;
        const pcm = new Int16Array(data);
        let energy = 0;
        for (const value of pcm) energy += value * value;
        const rms = Math.sqrt(energy / pcm.length),
          now = performance.now();
        if (++frames % 3 === 0)
          this.cb.level(Math.min(1, Math.sqrt(rms / 4700)));
        if (this.talking) {
          if (this.letFinish) return;
          const first = guard.push(data, rms, now);
          if (first === null) return;
          this.interrupt(first);
          guard.drain(forward, true);
          this.lastSpeech = localEnd = quietSince = now;
          detectedSound = true;
          return;
        }
        guard.drain(forward, false);
        forward(data, rms);
        if (rms > threshold) {
          if (++loud >= 3) {
            if (loud === 3 && this.draft && localEnd && now - localEnd > 700) {
              this.pauseLength = Math.max(
                this.pauseLength * 0.85,
                Math.min(3250, now - localEnd),
              );
            }
            quietSince = now;
            if (!this.talking) detectedSound = true;
            this.lastSpeech = now;
            localEnd = now;
            if (
              this.draft &&
              !this.awaitingSpeech &&
              !this.hold &&
              !this.blocked &&
              !reviewTimerArmed
            ) {
              // A constant background hum must not reset this timer every frame.
              reviewTimerArmed = true;
              clearTimeout(this.timer);
              this.timer = setTimeout(() => {
                if (!current() || this.awaitingSpeech || !this.draft) return;
                this.protect(
                  "More sound came through without any words. Check the caption or retry.",
                );
                this.cb.status("Check transcript");
              }, 3500);
            }
          }
        } else loud = 0;
      };
    this.watchdog = setInterval(() => {
      if (!current() || !this.providerReady) return;
      const now = performance.now();
      if (this.talking) quietSince = now;
      if (
        !warned &&
        !this.draft &&
        !this.awaitingSpeech &&
        !check &&
        !this.blocked &&
        now - quietSince > (detectedSound ? 3500 : 5500)
      ) {
        warned = true;
        this.cb.warn(
          detectedSound
            ? "The microphone picked up sound but Gnani returned no words. Try Quiet voice, or change your microphone and retry."
            : "Very little microphone input. Check mute and the input meter. Retry with Quiet voice if needed.",
        );
      }
      if (
        this.awaitingSpeech &&
        ((waitingForFinal &&
          now - waitingForFinal > 6500 &&
          now - localEnd > 1500) ||
          (!waitingForFinal &&
            now - this.waitingSince > 25000 &&
            now - localEnd > 5500) ||
          now - this.waitingSince > 30000)
      ) {
        this.clearPending();
        this.clearPreview();
        this.awaitingSpeech = false;
        waitingForFinal = 0;
        this.cb.status("Check transcript");
        this.protect(
          "No transcript arrived for the last phrase. Retry this answer or use text.",
        );
      }
    }, 500);
    socket.onmessage = (e) => {
      if (!current()) return;
      const event = JSON.parse(e.data);
      const id =
        event.utterance_id == null ? undefined : String(event.utterance_id);
      if (event.type === "connected" && !this.providerReady) {
        this.providerReady = true;
        clearTimeout(this.handshake);
        if (queue.lost) this.protect(missing);
        queue.drain(write);
        quietSince = performance.now();
        if (!this.talking) this.cb.status("Listening");
        this.sample?.start();
        this.playAnswer();
        if (!check) void this.startPreview(current);
      }
      // No answer audio has been released during protected playback.
      // A stray provider event must not cancel speech or leave a pending turn.
      if (
        this.talking &&
        [
          "speech_start",
          "processing",
          "preview",
          "empty",
          "transcript",
        ].includes(event.type)
      )
        return;
      if (event.type === "preview" && !check) {
        // Unconfirmed words are display-only. Never sign or submit them.
        this.cb.preview?.(event.text);
      }
      if (event.type === "speech_start") {
        if (id) this.pending.add(id);
        else this.anonymousStarts++;
        waitingForFinal = 0;
        this.onset();
      }
      if (event.type === "processing") {
        if (id && !this.pending.has(id)) {
          if (this.anonymousStarts > 0) this.anonymousStarts--;
          this.pending.add(id);
        }
        clearTimeout(this.timer);
        this.awaitingSpeech = true;
        this.waitingSince = waitingForFinal = performance.now();
        this.cb.status("Transcribing");
      }
      if (event.type === "empty" || event.type === "transcript") {
        if (!id || !this.pending.delete(id)) {
          if (this.anonymousStarts > 0) this.anonymousStarts--;
          else if (!id && this.pending.size > 0) {
            const oldest = this.pending.values().next().value;
            if (oldest !== undefined) this.pending.delete(oldest);
          }
        }
        waitingForFinal = 0;
        reviewTimerArmed = false;
        this.clearPreview();
        if (event.type === "empty" || !event.text?.trim()) {
          const message =
            "Speech detected, but no words came through. Try Quiet voice or a different microphone.";
          if (check) {
            check.fail(message);
            return;
          }
          this.awaitingSpeech =
            this.pending.size > 0 || this.anonymousStarts > 0;
          if (this.draft) this.protect(message);
          else {
            warned = true;
            this.cb.warn(message);
          }
          this.cb.status("Listening");
          return;
        }
        if (check) {
          check.result(event.text);
          return;
        }
        if (warned && !this.blocked) this.cb.warn("");
        this.receive({
          answer: event.text,
          method: "gnani",
          signature: event.signature,
          recognition_ms: Math.max(0, Math.round(event.ms || 0)),
        });
        if (this.blocked) this.cb.status("Check transcript");
      }
      if (["unavailable", "too_long", "quota"].includes(event.type)) {
        failed = true;
        if (check)
          check.fail(
            event.type === "quota"
              ? "Speech budget reached. Try again later."
              : "Gnani could not connect. Try again or use text.",
          );
      }
    };
    socket.onclose = () => {
      if (!current()) return;
      this.providerReady = false;
      this.stopPreview();
      clearTimeout(this.handshake);
      clearInterval(this.watchdog);
      this.clearPending();
      this.awaitingSpeech = false;
      if (check) {
        check.fail(
          "No words came through. Check mute, choose Quiet voice or try another input.",
        );
        return;
      }
      this.cb.lost();
      if (this.options.rehearsal) return;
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
    this.question = prompt;
    this.talking = !["think", "echo", "ready"].includes(repair);
    this.cb.status(
      this.talking
        ? "Preparing audio"
        : this.useGnani && !this.fallback
          ? "Connecting"
          : "Listening",
    );
    const rehearsal = this.options.rehearsal;
    if (rehearsal) {
      const ctx = this.ctx!;
      const res = await fetch(rehearsal.clip());
      if (!res.ok) throw Error("Sample unavailable");
      const buffer = await ctx.decodeAudioData(await res.arrayBuffer());
      if (epoch !== this.epoch) return;
      const source = (this.rehearsedAnswer = ctx.createBufferSource());
      source.buffer = buffer;
      source.connect(this.node!);
      source.connect(ctx.destination);
    }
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
        if (rehearsal) {
          this.readyToAnswer = true;
          this.playAnswer();
          return;
        }
        this.cb.status(
          this.useGnani && !this.fallback && !this.providerReady
            ? "Connecting"
            : "Listening",
        );
      }
    };
    if (this.useGnani) {
      const controller = (this.request = new AbortController());
      // Limit inactivity, not the length of a healthy streamed question.
      const idle = () => setTimeout(() => controller.abort(), 12000);
      let timeout = idle();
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
          clearTimeout(timeout);
          timeout = idle();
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
          rehearsal?.questionAudio(new Float32Array(data));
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
        if (rehearsal) throw Error("Interviewer audio unavailable");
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
