"use client";
import { useEffect, useRef, useState } from "react";
import {
  LoaderCircle,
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
import { Duplex, type Profile, type Utterance } from "./voice";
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
import Rehearsal from "./rehearsal";
export default function Interview() {
  const [demo, setDemo] = useState<boolean>();
  useEffect(() => {
    setDemo(
      !location.hash &&
        new URLSearchParams(location.search).get("demo") === "1",
    );
  }, []);
  if (demo === undefined) return null;
  return demo ? <Rehearsal /> : <Candidate />;
}

function Candidate() {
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
    [preview, setPreview] = useState(""),
    [savingCaption, setSavingCaption] = useState(""),
    [voicePending, setVoicePending] = useState(false),
    [manual, setManual] = useState(false),
    [letFinish, setLetFinish] = useState(false),
    [level, setLevel] = useState(0),
    [checking, setChecking] = useState(false),
    [testResult, setTestResult] = useState("");
  const manualRef = useRef(false);
  const lastCheck = useRef("");
  const cancelOpen = useRef<null | (() => void)>(null);
  const transcript = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const area = transcript.current;
    if (area) area.scrollTop = area.scrollHeight;
  }, [caption, preview, savingCaption]);
  const permissionNotice = voicePending && (
    <div className="permission-notice">
      <span role="status">
        <LoaderCircle className="permission-spinner" aria-hidden="true" />
        Waiting for microphone access…
      </span>
      <button type="button" onClick={() => cancelOpen.current?.()}>
        Cancel
      </button>
    </div>
  );
  const [input, setInput] = useState(""),
    [profile, setProfile] = useState<Profile>("standard"),
    [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const testAudio = useRef<Duplex | null>(null);
  const checkTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  function stopCheck() {
    clearTimeout(checkTimer.current);
    testAudio.current?.close();
    testAudio.current = null;
    setChecking(false);
    setLevel(0);
  }
  async function checkMic(sample: boolean) {
    if (!consent || checking || busy || !info?.gnani || testAudio.current)
      return;
    setChecking(true);
    setTestResult(
      sample ? "Preparing the sample…" : "Waiting for microphone access…",
    );
    const { sid, device, invite } = endpoint.current;
    function finishCheck(message: string) {
      if (testAudio.current !== test) return;
      stopCheck();
      setTestResult(message);
    }
    const test = (testAudio.current = new Duplex(
      sid,
      device,
      {
        status: (state) => {
          if (state === "Connecting") setTestResult("Connecting to Gnani…");
          if (state === "Listening")
            setTestResult(
              sample
                ? "Transcribing the sample…"
                : "Speak now, then pause for a moment.",
            );
          if (state === "Transcribing") setTestResult("Transcribing…");
        },
        level: setLevel,
        warn: setTestResult,
        caption: () => {},
        submit: () => {},
        lost: () => {},
        interrupt: () => {},
        playback: () => {},
      },
      {
        profile,
        input,
        devices: setDevices,
        check: {
          invite,
          sample,
          fail: finishCheck,
          result: (line) => {
            if (testAudio.current !== test) return;
            lastCheck.current =
              (sample ? "Sample transcript" : "Gnani heard") +
              " · “" +
              line +
              "”";
            finishCheck(lastCheck.current);
          },
        },
      },
    ));
    checkTimer.current = setTimeout(
      () =>
        finishCheck(
          "Speech check timed out. Verify your connection and microphone permissions.",
        ),
      24000,
    );
    try {
      await test.open(true);
      test.startCheck();
    } catch {
      finishCheck(
        sample
          ? "Sample unavailable. Check the connection or try again later."
          : "Couldn’t open this microphone. Check permissions or try a different input.",
      );
    }
  }
  const inputSettings = (
    <div className="voice-settings">
      <label>
        Microphone
        <select
          name="microphone"
          value={input}
          disabled={checking || busy}
          onChange={(e) => {
            setInput(e.target.value);
            lastCheck.current = "";
            setTestResult("");
          }}
        >
          <option value="">System default</option>
          {devices.map((m, i) => (
            <option key={m.deviceId} value={m.deviceId}>
              {m.label || "Input " + (i + 1)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Input profile
        <select
          disabled={checking || busy}
          name="inputProfile"
          value={profile}
          onChange={(e) => {
            setProfile(e.target.value as Profile);
            lastCheck.current = "";
            setTestResult("");
          }}
        >
          <option value="standard">Standard</option>
          <option value="quiet">Quiet voice</option>
          <option value="noisy">Noisy room</option>
        </select>
      </label>
    </div>
  );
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
    cancelOpen.current?.();
    audio.current?.close();
    audio.current = undefined;
  }
  function accept(s: Session) {
    live.current = s;
    setSavingCaption("");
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
    setSavingCaption(u.method === "keyboard" ? "" : u.answer);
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
    if (cancelOpen.current) return false;
    release();
    setVoicePending(true);
    setStatus("Connecting voice");
    warn("");
    const { sid, device } = endpoint.current;
    const d = (audio.current = new Duplex(
      sid,
      device,
      {
        status: setStatus,
        warn,
        submit,
        caption: setCaption,
        preview: setPreview,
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
      },
      { input, profile, devices: setDevices },
    ));
    d.setLetFinish(letFinish);
    let canceled = false;
    let cancel!: () => void;
    const canceledOpen = new Promise<false>((resolve) => {
      cancel = () => {
        canceled = true;
        resolve(false);
      };
    });
    cancelOpen.current = cancel;
    try {
      const ready = await Promise.race([
        d.open(gnani).then(() => true),
        canceledOpen,
      ]);
      if (!ready || canceled || audio.current !== d || !active.current)
        return false;
      setSpoken(true);
      return true;
    } catch {
      if (audio.current === d && !canceled)
        warn(
          "Microphone unavailable. Check browser permissions or continue in text.",
        );
      canceled = true;
      return false;
    } finally {
      if (cancelOpen.current === cancel) {
        cancelOpen.current = null;
        setVoicePending(false);
        if (canceled && audio.current === d) {
          release();
          setSpoken(false);
          setStatus("Text mode");
        }
      }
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
      stopCheck();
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
    if (!info || !consent || testAudio.current) return;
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
              can review your {room?.seq} saved{" "}
              {room?.seq === 1 ? "answer" : "answers"}. You can close this tab.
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
                  name="displayName"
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
                  disabled={checking || busy}
                  onClick={() => setSpoken(true)}
                >
                  <Mic />
                  Voice
                </button>
                <button
                  className={!spoken ? "selected" : ""}
                  disabled={checking || busy}
                  onClick={() => setSpoken(false)}
                >
                  <Keyboard />
                  Text only
                </button>
              </div>
              <label className="check">
                <input
                  type="checkbox"
                  name="recordingConsent"
                  checked={consent}
                  disabled={checking || busy}
                  onChange={(e) => {
                    setConsent(e.target.checked);
                    lastCheck.current = "";
                    setTestResult("");
                  }}
                />
                I understand this is AI and consent to transcript storage,
                evaluation and audio processing if I use voice.
              </label>
              {spoken && consent && (
                <label className="check">
                  <input
                    name="finishBeforeListening"
                    type="checkbox"
                    checked={letFinish}
                    disabled={busy}
                    onChange={(e) => setLetFinish(e.target.checked)}
                  />
                  <span>
                    Let AI finish each question. In a noisy room, use the
                    Interrupt button to speak early.
                  </span>
                </label>
              )}
              {spoken && consent && info.gnani && (
                <div className="mic-check">
                  <div className="row between">
                    <b>Speech check</b>
                    <label className="input-level">
                      Input level
                      <meter id="check-level" min={0} max={1} value={level} />
                    </label>
                  </div>
                  {inputSettings}
                  <small>
                    Say “I built a voice assistant using Python and a database.”
                    Gnani transcribes this check without starting the interview
                    or saving an answer. After granting access you can select
                    another microphone.
                  </small>
                  <div className="row wrap check-actions">
                    {checking ? (
                      <button
                        onClick={() => {
                          stopCheck();
                          setTestResult(lastCheck.current);
                        }}
                      >
                        Stop check
                      </button>
                    ) : (
                      <>
                        <button disabled={busy} onClick={() => checkMic(false)}>
                          <Mic />
                          Test microphone
                        </button>
                        <button disabled={busy} onClick={() => checkMic(true)}>
                          Test with sample
                        </button>
                      </>
                    )}
                  </div>
                  <small role="status" className="check-result">
                    {testResult ||
                      "The sample uses generated speech and leaves your microphone off."}
                  </small>
                </div>
              )}
              {permissionNotice}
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
                  active={[
                    "Speaking",
                    "Listening",
                    "Hearing you",
                    "Transcribing",
                  ].includes(status)}
                />
              </div>
              <p className="current-skill">{room.topic}</p>
              <h2 aria-live="polite">{room.prompt}</h2>
              <small>
                AI interviewer ·{" "}
                {spoken
                  ? manual
                    ? "Send when ready · A pause will not submit your answer"
                    : "Pause to send your answer. Keep talking to add more, or say “repeat”, “clarify” or “skip”."
                  : "Type your answer below"}
              </small>
              {permissionNotice}
              {spoken && (
                <div className="captions">
                  <div className="row between wrap">
                    <b>Live transcript</b>
                    {room.gnani && (
                      <label className="input-level">
                        Input level
                        <meter id="live-level" min={0} max={1} value={level} />
                      </label>
                    )}
                    <label
                      className="manual"
                      title="Only the Interrupt button stops playback while a question is being read"
                    >
                      <input
                        type="checkbox"
                        name="finishQuestions"
                        checked={letFinish}
                        onChange={(e) => {
                          setLetFinish(e.target.checked);
                          audio.current?.setLetFinish(e.target.checked);
                        }}
                      />
                      Let AI finish
                    </label>
                    <label className="manual">
                      <input
                        type="checkbox"
                        name="reviewBeforeSending"
                        checked={manual}
                        disabled={busy}
                        onChange={(e) => {
                          setManual(e.target.checked);
                          manualRef.current = e.target.checked;
                          audio.current?.setManual(e.target.checked);
                        }}
                      />
                      Review before sending
                    </label>
                  </div>
                  <div
                    className="transcript-text"
                    ref={transcript}
                    role="log"
                    aria-label="Your transcript"
                    aria-live="polite"
                  >
                    {savingCaption ? (
                      <>
                        <small>
                          {busy ? "Saving answer…" : "Unsaved answer"}
                        </small>
                        {savingCaption}
                      </>
                    ) : caption || preview ? (
                      <>
                        {caption}
                        {preview && <span className="interim"> {preview}</span>}
                      </>
                    ) : status === "Hearing you" ? (
                      "Hearing you… Pause briefly to see your words."
                    ) : status === "Transcribing" ? (
                      "Transcribing your speech…"
                    ) : room.history.length > 0 ? (
                      <>
                        <small>Last saved answer</small>
                        {room.history[room.history.length - 1].answer}
                      </>
                    ) : (
                      "Captions appear when you pause or after 20 seconds of continuous speech."
                    )}
                  </div>
                  {preview && (
                    <small>Live preview · Waiting for confirmed words</small>
                  )}
                  {!preview &&
                    caption &&
                    (status === "Hearing you" || status === "Transcribing") && (
                      <small role="status">
                        {status === "Hearing you"
                          ? "Hearing more…"
                          : "Transcribing more…"}
                      </small>
                    )}
                  {room.gnani && (
                    <details className="voice-retry">
                      <summary>
                        Missing words? Adjust microphone or retry
                      </summary>
                      {inputSettings}
                      <small>
                        Retry applies these settings and clears this draft. The
                        question stays the same and the timer keeps running.
                      </small>
                      <button
                        disabled={busy}
                        onClick={async () => {
                          if (
                            caption &&
                            !confirm(
                              "Discard this draft and try the same question again?",
                            )
                          )
                            return;
                          const saved = caption;
                          setBusy(true);
                          try {
                            if (await enable(true)) {
                              audio.current?.setManual(manualRef.current);
                              void audio.current?.ask(
                                room.prompt,
                                room.seq,
                                "think",
                                room.revision,
                              );
                            } else if (saved) setText(saved);
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <RotateCcw />
                        Retry answer
                      </button>
                    </details>
                  )}
                  {caption && (
                    <button
                      className="primary"
                      disabled={
                        busy ||
                        status === "Transcribing" ||
                        status === "Hearing you" ||
                        !!preview
                      }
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
                    if (!cancelOpen.current && !busy)
                      submit({ answer: text.trim(), method: "keyboard" });
                  }}
                >
                  <textarea
                    name="answer"
                    aria-label="Answer"
                    disabled={voicePending}
                    value={text}
                    maxLength={4500}
                    placeholder="Your answer…"
                    onChange={(e) => setText(e.target.value)}
                    required
                  />
                  <button
                    className="primary"
                    disabled={busy || voicePending || !text.trim()}
                  >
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
                {spoken &&
                  (status === "Speaking" || status === "Preparing audio") && (
                    <button onClick={() => audio.current?.interrupt()}>
                      <CirclePause />
                      Interrupt
                    </button>
                  )}
                <button
                  disabled={busy || voicePending}
                  aria-busy={voicePending}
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
                <button
                  className="danger"
                  disabled={busy || voicePending}
                  onClick={end}
                >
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
