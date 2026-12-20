"use client";
import { useEffect, useRef, useState } from "react";
import { Header, Wave, request, type Screen } from "../shared";
import { Duplex, type Utterance } from "./voice";

// A fresh, isolated screen for every run. Never accept an invitation, a room
// ID or an audio URL from the address bar. No access to recruiter accounts.
const criteria = [
  {
    name: "Retry safety",
    question:
      "Tell me about a service you built that had to handle duplicate requests. What did you personally implement?",
    rubric:
      "Identify a real failure, explain an atomic idempotency mechanism and how it behaves if two requests race.",
    probe: "How did you prevent two workers from creating the same order?",
  },
  {
    name: "Validation",
    question: "How did you prove the service was safe to release?",
    rubric:
      "A reproducible concurrency test, an observable invariant and a measurable result.",
    probe: "What did you measure during the test?",
  },
];
type Room = {
  phase: string;
  seq: number;
  revision: number;
  index: number;
  prompt: string;
  followup: boolean;
  history: { question: string; answer: string }[];
};

function questionWav(chunks: Float32Array[]) {
  const bytes = chunks.reduce((n, x) => n + x.length * 2, 0);
  const view = new DataView(new ArrayBuffer(bytes + 44));
  function label(offset: number, value: string) {
    for (let i = 0; i < value.length; i++)
      view.setUint8(offset + i, value.charCodeAt(i));
  }
  label(0, "RIFF");
  view.setUint32(4, bytes + 36, true);
  label(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, bytes, true);
  let at = 44;
  for (const chunk of chunks) {
    for (const value of chunk) {
      view.setInt16(at, Math.max(-32768, Math.min(32767, value * 32768)), true);
      at += 2;
    }
  }
  return URL.createObjectURL(new Blob([view.buffer], { type: "audio/wav" }));
}

export default function Rehearsal() {
  const [status, setStatus] = useState("Ready");
  const [message, setMessage] = useState("");
  const [room, setRoom] = useState<Room>();
  const [report, setReport] = useState<Screen>();
  const [caption, setCaption] = useState("");
  const [recordings, setRecordings] = useState<string[]>([]);
  const stop = useRef<(() => void) | null>(null);
  const urls = useRef<string[]>([]);
  useEffect(() => {
    const cleanup = () => {
      stop.current?.();
      urls.current.forEach((url) => URL.revokeObjectURL(url));
    };
    window.addEventListener("pagehide", cleanup);
    return () => {
      window.removeEventListener("pagehide", cleanup);
      cleanup();
    };
  }, []);

  async function run() {
    if (stop.current) return;
    let active = true;
    let audio: Duplex | undefined;
    let timeout: ReturnType<typeof setTimeout>;
    const owner = crypto.randomUUID();
    const device = crypto.randomUUID();
    const finish = (label = "Stopped") => {
      if (!active) return;
      active = false;
      clearTimeout(timeout);
      audio?.close();
      setStatus(label);
    };
    stop.current = finish;
    const fail = (e: unknown) => {
      if (!active) return;
      setMessage(e instanceof Error ? e.message : "Rehearsal interrupted.");
      finish();
    };
    setStatus("Creating a separate interview");
    try {
      const screen = await request<Screen>("screens", owner, {
        role: "Backend Engineer",
        minutes: 6,
        level: "Mid",
        adaptive: true,
        criteria,
      });
      if (!active) return;
      const path = "room/" + screen.id;
      let current: Room;
      let clip = "";
      let chunks: Float32Array[] = [];
      let pending = false;
      let playback_ms: number | null = null;
      let response_ms: number | null = null;
      async function ask(next: Room) {
        if (!active) return;
        setRoom(next);
        current = next;
        if (next.phase === "Completed") {
          audio?.close();
          setStatus("Checking the evidence");
          for (let i = 0; i < 6 && active; i++) {
            const [result] = await request<Screen[]>("screens", owner);
            if (!active) return;
            setReport(result);
            if (!result.turns.some((t) => t.audit?.status === "pending")) break;
            await new Promise((resolve) => setTimeout(resolve, 1600));
          }
          finish("Complete");
          return;
        }
        if (next.seq >= 4 || next.index > 1)
          throw Error("The sample has ended.");
        clip =
          (next.index === 0
            ? next.followup
              ? "/race"
              : "/first"
            : next.followup
              ? "/monitor"
              : "/proof") + ".mp3";
        chunks = [];
        pending = false;
        timeout = setTimeout(
          () =>
            fail(
              Error(
                "No complete answer arrived. Check speech availability and try again.",
              ),
            ),
          65000,
        );
        await audio!.ask(next.prompt, next.seq, "", next.revision);
      }
      async function submit(answer: Utterance) {
        if (!active || pending) return;
        pending = true;
        clearTimeout(timeout);
        audio?.pause();
        setCaption(answer.answer);
        setStatus("Saving the transcript");
        urls.current.push(questionWav(chunks));
        setRecordings([...urls.current]);
        try {
          const next = await request<Room>(path + "/reply", device, {
            ...answer,
            playback_ms,
            response_ms,
            uid: crypto.randomUUID(),
            seq: current.seq,
            revision: current.revision,
          });
          if (!active) return;
          // Reload from durable storage as a returning client would.
          const saved = await request<Room>(path, device);
          if (
            saved.revision !== next.revision ||
            saved.prompt !== next.prompt ||
            saved.history[saved.seq - 1]?.answer !== answer.answer
          )
            throw Error("Saved interview did not match the submitted turn.");
          await ask(saved);
        } catch (e) {
          fail(e);
        }
      }
      audio = new Duplex(
        screen.id,
        device,
        {
          status: setStatus,
          caption: setCaption,
          submit,
          warn: (why) => {
            if (why) fail(Error(why));
          },
          lost: () => fail(Error("Speech connection closed.")),
          level() {},
          playback(ms, response) {
            playback_ms = ms;
            response_ms = response;
          },
          interrupt() {},
        },
        {
          rehearsal: {
            clip: () => clip,
            questionAudio: (chunk) => chunks.push(chunk),
          },
        },
      );
      await audio.open(true);
      if (!active) return;
      await ask(
        await request<Room>(path + "/start", "", {
          invite: screen.invite,
          device,
          alias: "Sam (synthetic demo)",
          consent: true,
        }),
      );
    } catch (e) {
      fail(e);
    }
  }

  const ended = status === "Complete" || status === "Stopped";
  return (
    <>
      <Header mode="room" />
      <main className="room">
        <div className="row between">
          <span className="eyebrow">Live rehearsal · Synthetic candidate</span>
          <span className="badge">Microphone off</span>
        </div>
        <section className="panel stage">
          {!stop.current ? (
            <>
              <h2>Try a backend interview</h2>
              <p>
                Listen to an AI interviewer and a generated candidate discuss
                duplicate orders. Gnani transcribes the audio live. Questions
                and findings can vary.
              </p>
              <p>
                This creates a separate demo with two criteria and up to four
                answers. The generated transcript is stored and sent for
                evaluation. No microphone access is needed.
              </p>
              <button style={{ margin: "24px auto 0" }} onClick={run}>
                Start sample interview
              </button>
            </>
          ) : (
            <>
              <span className="live" role="status">
                {status}
              </span>
              {message && <p className="alert">{message}</p>}
              {!ended && room?.prompt && (
                <>
                  <Wave
                    active={status === "Speaking" || status === "Hearing you"}
                  />
                  <span className="eyebrow">
                    {criteria[room.index]?.name} ·{" "}
                    {room.followup ? "Follow-up" : "Question"}
                  </span>
                  <h2>{room.prompt}</h2>
                  <div className="captions" aria-live="polite">
                    <b>Live transcript</b>
                    <p>{caption || "Waiting for the sample answer…"}</p>
                  </div>
                </>
              )}
              {!ended ? (
                <button
                  style={{ margin: "20px auto 0" }}
                  className="secondary"
                  onClick={() => stop.current?.()}
                >
                  Stop rehearsal
                </button>
              ) : (
                <p>
                  <a href="/">Open the workspace</a> ·{" "}
                  <a href="/architecture/">Explore the architecture</a>
                </p>
              )}
            </>
          )}
        </section>
        {room?.history.map((t, i) => {
          const turn = report?.turns[i];
          return (
            <section
              className="panel"
              style={{ padding: 24, marginBottom: 16 }}
              key={i}
            >
              <span className="eyebrow">
                Saved answer {i + 1} · {turn?.method || "Gnani"}
              </span>
              <h3>{t.question}</h3>
              <p>{t.answer}</p>
              {turn && (
                <>
                  <b>
                    {turn.finding.level} ·{" "}
                    {turn.audit?.status || turn.finding.source}
                  </b>
                  {turn.finding.quote && (
                    <blockquote>{turn.finding.quote}</blockquote>
                  )}
                  <p>{turn.finding.note}</p>
                  <p className="quiet">
                    Agent processing {turn.agent_ms} ms
                    {turn.response_ms != null && (
                      <>
                        {" "}
                        · Previous answer to this question’s audio{" "}
                        {(turn.response_ms / 1000).toFixed(1)} s
                      </>
                    )}
                  </p>
                </>
              )}
              {recordings[i] && (
                <a
                  href={recordings[i]}
                  download={"turnwise-question-" + (i + 1) + ".wav"}
                >
                  Download question {i + 1} audio
                </a>
              )}
            </section>
          );
        })}
        <p className="quiet">
          A rehearsal uses fixed responses for each topic. Use a personal
          invitation to answer in your own words. Response time includes the
          rehearsal’s saved-state check and sample loading.
        </p>
      </main>
    </>
  );
}
