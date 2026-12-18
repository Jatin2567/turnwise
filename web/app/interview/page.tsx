"use client";
import { useEffect, useRef, useState } from "react";
import {
  Mic,
  Keyboard,
  ShieldCheck,
  Clock3,
  ArrowRight,
  CheckCircle2,
  Volume2,
  PhoneOff,
  Send,
  CirclePause,
  RotateCcw,
  AudioLines,
} from "lucide-react";
import { Header, Wave, clock, id, request } from "../shared";
import { Duplex, type Utterance } from "./voice";
type Preview = {
  role: string;
  minutes: number;
  count: number;
  gnani: boolean;
  started: boolean;
  evaluator: string;
  adaptive?: boolean;
  topics?: string[];
};
type Session = Preview & {
  phase: string;
  seq: number;
  revision: number;
  topic: string;
  last: string;
  alias: string;
  index: number;
  prompt: string;
  followup: boolean;
  remaining: number;
  history: { question: string; answer: string }[];
  repeat?: boolean;
  repair?: "repeat" | "think" | "clarify" | "echo" | "ready";
};
type Endpoint = { sid: string; invite: string; device: string };
export default function Interview() {
  const [info, setInfo] = useState<Preview>(),
    [room, setRoom] = useState<Session>(),
    [alias, setAlias] = useState(""),
    [consent, setConsent] = useState(false);
  const [spoken, setSpoken] = useState(true),
    [status, setStatus] = useState("Ready"),
    [error, setError] = useState(""),
    [warning, warn] = useState(""),
    [busy, setBusy] = useState(false),
    [text, setText] = useState(""),
    [remaining, setRemaining] = useState(0);
  const [caption, setCaption] = useState(""),
    [manual, setManual] = useState(false),
    [level, setLevel] = useState(0),
    [checking, setChecking] = useState(false),
    [testResult, setTestResult] = useState("");
  const manualRef = useRef(false);
  const testStream = useRef<MediaStream | null>(null);
  async function checkMic() {
    if (!consent || checking) return;
    setChecking(true);
    setTestResult("");
    let context: AudioContext | undefined;
    try {
      context = new AudioContext();
      await context.resume();
      const stream = (testStream.current =
        await navigator.mediaDevices.getUserMedia({ audio: true }));
      if (!active.current) return;
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      context.createMediaStreamSource(stream).connect(analyser);
      const data = new Float32Array(1024);
      let peak = 0;
      for (let i = 0; i < 38 && active.current; i++) {
        analyser.getFloatTimeDomainData(data);
        const rms = Math.sqrt(
          data.reduce((sum, v) => sum + v * v, 0) / data.length,
        );
        peak = Math.max(peak, rms);
        setLevel(Math.min(1, 8 * rms));
        await new Promise((r) => setTimeout(r, 80));
      }
      setTestResult(
        peak > 0.013
          ? "Microphone detected sound."
          : "Little sound detected. Check the input device or try text.",
      );
    } catch {
      setTestResult("No microphone access. Check permissions or choose text.");
    } finally {
      testStream.current?.getTracks().forEach((t) => t.stop());
      await context?.close();
      setChecking(false);
      setLevel(0);
    }
  }
  const endpoint = useRef<Endpoint>({ sid: "", invite: "", device: "" }),
    live = useRef<Session | undefined>(undefined),
    deadline = useRef(0),
    audio = useRef<Duplex | undefined>(undefined),
    lock = useRef(false),
    metrics = useRef({
      interruptions: 0,
      reconnects: 0,
      playback_ms: null as null | number,
      response_ms: null as null | number,
      interruption_ms: null as null | number,
    }),
    active = useRef(true);
  const path = () => "room/" + endpoint.current.sid;
  const cache = () => "turn:" + endpoint.current.sid;
  const complete = room?.phase === "Completed";
  function release() {
    audio.current?.close();
    audio.current = undefined;
  }
  function accept(s: Session) {
    live.current = s;
    setRoom(s);
    setRemaining(s.remaining);
    deadline.current = Date.now() + s.remaining * 1000;
    if (s.phase === "Completed") {
      release();
      sessionStorage.removeItem(cache());
      setStatus("Complete");
      return;
    }
    if (s.repair === "echo")
      warn("I heard my own question. Try headphones and continue when ready.");
    if (s.repair === "ready")
      warn("I’m here. Take your time with this question.");
    if (s.repair === "think")
      warn("Take a moment. The timer is still running. Continue when ready.");
    if (audio.current) {
      audio.current.setManual(manualRef.current);
      void audio.current.ask(s.prompt, s.seq, s.repair, s.revision);
    } else setStatus("Text mode");
  }
  async function sync() {
    const { device } = endpoint.current;
    const s = await request<Session>(path(), device);
    const pending = JSON.parse(sessionStorage.getItem(cache()) || "null");
    if (
      pending &&
      s.phase !== "Completed" &&
      pending.seq === s.seq &&
      (pending.revision == null || pending.revision === s.revision)
    ) {
      const result = await request<Session>(path() + "/reply", device, pending);
      sessionStorage.removeItem(cache());
      accept(result);
    } else {
      sessionStorage.removeItem(cache());
      accept(s);
    }
    setError("");
  }
  async function submit(u: Utterance) {
    if (lock.current || !live.current || live.current.phase === "Completed")
      return;
    lock.current = true;
    setBusy(true);
    audio.current?.pause();
    setStatus("Thinking");
    warn("");
    setError("");
    setText("");
    const payload = {
      ...u,
      ...metrics.current,
      seq: live.current.seq,
      revision: live.current.revision,
      uid: crypto.randomUUID(),
    };
    sessionStorage.setItem(cache(), JSON.stringify(payload));
    metrics.current = {
      interruptions: 0,
      reconnects: 0,
      playback_ms: null,
      response_ms: null,
      interruption_ms: null,
    };
    try {
      for (let i = 0; i < 4 && active.current; i++) {
        try {
          const res = await request<Session>(
            path() + "/reply",
            endpoint.current.device,
            payload,
          );
          sessionStorage.removeItem(cache());
          if (active.current) accept(res);
          return;
        } catch (e: any) {
          if (e.status === 409) {
            await sync();
            return;
          }
          if (e.status === 422) {
            sessionStorage.removeItem(cache());
            setText(u.answer);
            release();
            setSpoken(false);
            throw e;
          }
          if (i === 3 || e.status === 403 || e.status === 404) throw e;
          setStatus("Reconnecting");
          metrics.current.reconnects++;
          await new Promise((r) => setTimeout(r, 700 * 2 ** i));
        }
      }
    } catch (e: any) {
      setError(e.message + " Reconnect to check your last answer.");
      setStatus("Paused");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function enable(gnani: boolean) {
    release();
    warn("");
    const { sid, device } = endpoint.current;
    const d = (audio.current = new Duplex(sid, device, {
      status: setStatus,
      warn,
      submit,
      caption: setCaption,
      level: setLevel,
      interrupt: (ms) => {
        metrics.current.interruptions++;
        if (ms !== null) metrics.current.interruption_ms = ms;
      },
      playback: (ms, response) => {
        metrics.current.playback_ms = ms;
        metrics.current.response_ms = response;
      },
      lost: () => metrics.current.reconnects++,
    }));
    try {
      await d.open(gnani);
      setSpoken(true);
      return true;
    } catch {
      release();
      setSpoken(false);
      setStatus("Text mode");
      warn(
        "Microphone unavailable. Check browser permissions or continue in text.",
      );
      return false;
    }
  }
  useEffect(() => {
    active.current = true;
    const [sid, invite] = location.hash.slice(1).split(".");
    if (!sid || !invite) {
      setError("Open the complete invitation link from your recruiter.");
      return;
    }
    endpoint.current = { sid, invite, device: id("candidate:" + sid) };
    (async () => {
      const res = await fetch("/api/room/" + sid + "/preview", {
        headers: { "X-Invite": invite },
      });
      if (!res.ok)
        throw new Error(
          "Invitation unavailable. Check the link or ask for a new one.",
        );
      const p: Preview = await res.json();
      if (p.started) {
        const prior = await request<Session>(path(), endpoint.current.device);
        setAlias(prior.alias);
        metrics.current.reconnects++;
        if (prior.phase === "Completed") accept(prior);
      }
      setInfo(p);
    })().catch((e) => setError(e.message));
    const stop = () => {
      release();
      testStream.current?.getTracks().forEach((t) => t.stop());
    };
    window.addEventListener("pagehide", stop);
    const timer = setInterval(() => {
      if (!live.current || live.current.phase === "Completed") return;
      const t = Math.max(0, Math.ceil((deadline.current - Date.now()) / 1000));
      setRemaining(t);
      if (!t && !lock.current) {
        release();
        void sync().catch(() =>
          setError("Time is up. Reconnect to confirm completion."),
        );
      }
    }, 1000);
    return () => {
      active.current = false;
      stop();
      clearInterval(timer);
      release();
      window.removeEventListener("pagehide", stop);
    };
  }, []);
  async function begin() {
    if (!info || !consent) return;
    setBusy(true);
    setError("");
    try {
      if (spoken && !(await enable(info.gnani))) return;
      if (info.started) await sync();
      else
        accept(
          await request<Session>(path() + "/start", "", {
            device: endpoint.current.device,
            invite: endpoint.current.invite,
            alias,
            consent: true,
          }),
        );
    } catch (e: any) {
      release();
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function end() {
    if (!confirm("Finish now and submit the answers saved so far?")) return;
    setBusy(true);
    release();
    setSpoken(false);
    try {
      accept(
        await request<Session>(path() + "/end", endpoint.current.device, {}),
      );
      setError("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Header mode="room" />
      <main className="room">
        {error && (
          <div className="alert" role="alert">
            {error}
            <button
              disabled={busy}
              onClick={() =>
                room
                  ? sync().catch((e) => setError(e.message))
                  : location.reload()
              }
            >
              <RotateCcw />
              Reconnect
            </button>
          </div>
        )}
        {warning && !complete && (
          <p className="hint" role="status">
            {warning}
          </p>
        )}
        {complete ? (
          <section className="panel thanks">
            <CheckCircle2 />
            <h1>Interview complete</h1>
            <p>
              Thank you, {room?.alias}. Your microphone is off. The hiring team
              can review your {room?.seq} saved answers. You can close this tab.
            </p>
          </section>
        ) : !room ? (
          info ? (
            <section className="panel entry">
              <span className="eyebrow">
                <AudioLines /> AI voice interview
              </span>
              <h1>{info.role}</h1>
              <div className="row meta">
                <Clock3 />
                {info.minutes} minutes<span>·</span>
                {info.count} topics<span>·</span>English
              </div>
              {info.topics && (
                <ol className="interview-path" aria-label="Interview topics">
                  {info.topics.map((name, i) => (
                    <li key={i}>
                      {i + 1} · {name}
                    </li>
                  ))}
                </ol>
              )}
              <p>
                You’ll speak with an AI interviewer.{" "}
                {info.adaptive
                  ? "Start with a project you know well. I’ll follow up on your answers."
                  : "It may ask a follow-up."}{" "}
                You can interrupt, ask it to repeat, say “skip”, or switch to
                typing. Your time continues if you disconnect.
              </p>
              <div className="info hint">
                <ShieldCheck />
                <div>
                  <b>You control your microphone</b>
                  <p>
                    {info.gnani
                      ? "Gnani processes speech. " +
                        info.evaluator +
                        " processes answer text for questions and assessment. If speech fails, your browser’s speech service may process audio."
                      : "Voice uses your browser’s speech service, which may process audio remotely. A human reviews your answers."}{" "}
                    Turnwise stores transcripts and timing for the recruiter for
                    up to 7 days. It does not save raw audio. Use fictional
                    details in this demo.
                  </p>
                </div>
              </div>
              <label>
                Display name
                <input
                  maxLength={60}
                  placeholder="Name or alias"
                  disabled={info.started}
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                />
              </label>
              <div className="pills">
                <button
                  className={spoken ? "selected" : ""}
                  onClick={() => setSpoken(true)}
                >
                  <Mic />
                  Voice
                </button>
                <button
                  className={!spoken ? "selected" : ""}
                  onClick={() => setSpoken(false)}
                >
                  <Keyboard />
                  Text only
                </button>
              </div>
              <label className="check">
                <input
                  type="checkbox"
                  checked={consent}
                  disabled={checking || busy}
                  onChange={(e) => setConsent(e.target.checked)}
                />
                I understand this is AI and consent to transcript storage,
                evaluation and audio processing if I use voice.
              </label>
              {spoken && consent && (
                <div className="mic-check">
                  <div className="row between">
                    <button disabled={checking || busy} onClick={checkMic}>
                      <Mic />
                      {checking ? "Speak now…" : "Test microphone"}
                    </button>
                    <meter
                      min={0}
                      max={1}
                      value={level}
                      aria-label="Microphone level"
                    />
                  </div>
                  <small role="status">
                    {testResult ||
                      "Three seconds on this device. No audio is sent."}
                  </small>
                </div>
              )}
              <button
                className="primary full"
                disabled={busy || checking || !consent || !alias.trim()}
                onClick={begin}
              >
                {info.started ? "Resume" : "Start"} interview
                <ArrowRight />
              </button>
            </section>
          ) : (
            !error && <p>Opening your invitation…</p>
          )
        ) : (
          <>
            <div className="row between">
              <h3>{room.role}</h3>
              <span className="badge">
                <Clock3 />
                {clock(remaining)}
              </span>
            </div>
            <section className="panel stage">
              <div className="row between">
                <span className="overline">
                  Topic {room.index + 1} / {room.count}
                  {room.followup ? " · Follow-up" : ""}
                </span>
                <span aria-live="polite" className="live">
                  <span className="dot online" />
                  {status}
                </span>
              </div>
              <div className="topic-progress" aria-label="Interview progress">
                {Array.from({ length: room.count }, (_, i) => (
                  <i className={i <= room.index ? "filled" : ""} key={i} />
                ))}
              </div>
              <div
                style={{
                  transform:
                    spoken && status !== "Speaking"
                      ? "scaleY(" + (0.4 + level * 1.1) + ")"
                      : "none",
                  transition: "transform 100ms ease",
                }}
              >
                <Wave
                  active={["Speaking", "Listening", "Transcribing"].includes(
                    status,
                  )}
                />
              </div>
              <p className="current-skill">{room.topic}</p>
              <h2 aria-live="polite">{room.prompt}</h2>
              <small>
                AI interviewer ·{" "}
                {spoken
                  ? manual
                    ? "Send when ready · A pause will not submit your answer"
                    : "Just speak. I’ll wait when you pause. Say “repeat”, “clarify” or “skip”."
                  : "Type your answer below"}
              </small>
              {spoken && (
                <div className="captions">
                  <div className="row between wrap">
                    <b>Live transcript</b>
                    <label className="manual">
                      <input
                        type="checkbox"
                        checked={manual}
                        disabled={busy}
                        onChange={(e) => {
                          setManual(e.target.checked);
                          manualRef.current = e.target.checked;
                          audio.current?.setManual(e.target.checked);
                        }}
                      />
                      Send manually
                    </label>
                  </div>
                  <p aria-live="polite">
                    {caption ||
                      (busy
                        ? "Saving your answer…"
                        : "Your words appear here as you speak.")}
                  </p>
                  {caption && (
                    <button
                      className="primary"
                      disabled={busy || status === "Transcribing"}
                      onClick={() => audio.current?.finish()}
                    >
                      <Send />
                      Send answer
                    </button>
                  )}
                </div>
              )}
              {!spoken && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    submit({ answer: text.trim(), method: "keyboard" });
                  }}
                >
                  <textarea
                    aria-label="Answer"
                    value={text}
                    maxLength={4500}
                    placeholder="Your answer…"
                    onChange={(e) => setText(e.target.value)}
                    required
                  />
                  <button className="primary" disabled={busy || !text.trim()}>
                    <Send />
                    Send answer
                  </button>
                </form>
              )}
              <div className="row controls wrap">
                {spoken && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (
                        !caption ||
                        confirm("Discard this draft and replay the question?")
                      )
                        audio.current?.ask(
                          room.prompt,
                          room.seq,
                          "repeat",
                          room.revision,
                        );
                    }}
                  >
                    <Volume2 />
                    Repeat
                  </button>
                )}
                {spoken && status === "Speaking" && (
                  <button onClick={() => audio.current?.interrupt()}>
                    <CirclePause />
                    Interrupt
                  </button>
                )}
                <button
                  disabled={busy}
                  onClick={async () => {
                    if (spoken) {
                      if (caption) setText(caption);
                      release();
                      setSpoken(false);
                      warn("");
                      setStatus("Text mode");
                    } else if (await enable(room.gnani)) {
                      audio.current?.setManual(manualRef.current);
                      audio.current?.ask(
                        room.prompt,
                        room.seq,
                        "repeat",
                        room.revision,
                      );
                    }
                  }}
                >
                  {spoken ? (
                    <>
                      <Keyboard />
                      Text mode
                    </>
                  ) : (
                    <>
                      <Mic />
                      Use voice
                    </>
                  )}
                </button>
                <button className="danger" disabled={busy} onClick={end}>
                  <PhoneOff />
                  End
                </button>
              </div>
            </section>
            {room.history.length > 0 && (
              <section className="panel">
                <h3>Saved answers · {room.seq}</h3>
                {room.history.map((t, i) => (
                  <details key={i}>
                    <summary>{t.question}</summary>
                    <p className="original">{t.answer}</p>
                  </details>
                ))}
              </section>
            )}
          </>
        )}
      </main>
    </>
  );
}
