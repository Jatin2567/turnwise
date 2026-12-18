import { Header } from "../shared";
import { ArrowRight, ArrowLeftRight, Network } from "lucide-react";
export default function Architecture() {
  return (
    <>
      <Header mode="design" />
      <main className="arch">
        <span className="eyebrow">
          <Network />
          System architecture
        </span>
        <h1>From voice to evidence</h1>
        <p className="lead">
          One web service hosts the Next.js export and FastAPI. PostgreSQL keeps
          interview state across deploys. Gnani handles speech. A separate model
          evaluates the technical evidence in each answer.
        </p>
        <section className="panel">
          <h2>01 · Live conversation</h2>
          <div className="flow">
            <div>
              <b>Next.js client</b>
              <small>Consent · AudioWorklet</small>
            </div>
            <ArrowLeftRight />
            <div>
              <b>FastAPI</b>
              <small>Session and quota checks</small>
            </div>
            <ArrowLeftRight />
            <div>
              <b>Gnani speech</b>
              <small>Prisma STT · Timbre TTS</small>
            </div>
          </div>
          <p>
            The microphone starts only after explicit consent. The browser
            streams 16 kHz mono PCM in 32 ms frames over a WebSocket. A speech
            onset stops playback locally. Each new turn cancels stale playback
            and opens a fresh recognition stream. Short questions use complete
            WAV responses.
          </p>
          <p>
            Prisma returns a transcript. The server binds the exact text to the
            session and question with a signature. Browser recognition and typed
            answers have separate, unverified labels. A verified segment
            confirms its source only. It cannot prove who spoke or whether they
            used assistance.
          </p>
        </section>
        <section className="panel">
          <h2>02 · The decision boundary</h2>
          <div className="flow">
            <div>
              <b>Answer</b>
              <small>Question + rubric</small>
            </div>
            <ArrowRight />
            <div>
              <b>LangGraph</b>
              <small>Extract · check · route</small>
            </div>
            <ArrowRight />
            <div>
              <b>PostgreSQL</b>
              <small>Versioned turn</small>
            </div>
            <ArrowRight />
            <div>
              <b>Recruiter</b>
              <small>Review + reason</small>
            </div>
          </div>
          <p>
            The configured evaluator (Groq GPT-OSS or Gnani Evon) receives one
            topic, the current answer and relevant prior context. It proposes a
            finding and a verbatim quote. The service rejects invented quotes
            and sends uncertain answers to manual review. Only approved
            questions can be spoken.
          </p>
          <p>
            Each topic gets one core question and at most one follow-up. The
            agent reserves 30 seconds for each remaining topic before probing.
            Missing evidence stays unrated. The recruiter records a decision and
            rationale. The model never sets the hiring outcome.
          </p>
        </section>
        <div className="pair">
          <section className="panel">
            <h3>Reconnect and retry</h3>
            <p>
              A browser capability claims the invite. A pending answer stays in
              session storage until acknowledged. The server checks its ID and
              question number, then saves the answer and next question together
              with a version check.
            </p>
            <p>
              After a refresh, resume with the original deadline. Audio still in
              flight is lost and must be repeated. Closing a tab can discard an
              unsent answer.
            </p>
          </section>
          <section className="panel">
            <h3>Signals and limitations</h3>
            <p>
              Each report shows model processing time, available STT latency,
              playback start, interruptions and reconnects. The health endpoint
              separates database readiness from a synthetic speech and model
              check.
            </p>
            <p>
              Only transcripts and metadata persist here. Access expires seven
              days after creation. Browser capabilities are suitable for this
              demo. A hiring deployment needs organisation access controls,
              audit exports, retention review and human calibration.
            </p>
          </section>
        </div>
        <section className="panel">
          <h2>03 · A path to 10,000 active interviews</h2>
          <p>
            Capacity estimate only. The free demo runs one instance with a daily
            provider budget. It has not been load-tested at this scale.
          </p>
          <div className="flow">
            <div>
              <b>Regional edge</b>
              <small>Admission + rate limits</small>
            </div>
            <ArrowRight />
            <div>
              <b>Voice gateways</b>
              <small>Bounded PCM buffers</small>
            </div>
            <ArrowRight />
            <div>
              <b>Turn workers</b>
              <small>Provider concurrency</small>
            </div>
            <ArrowRight />
            <div>
              <b>Data tier</b>
              <small>Pooled writes + outbox</small>
            </div>
          </div>
          <p>
            At 32 KB/s per active microphone, 10,000 simultaneous streams need
            320 MB/s inbound before overhead, plus a similar provider uplink.
            One answer every 30 seconds implies about 333 turn commits per
            second. Provision speech concurrency separately from HTTP capacity.
          </p>
          <p>
            Split sockets from stateless turn workers. Replace full document
            rewrites with append-only turns and a transactional outbox.
            Partition by session, cap provider queues, and drain gateways on
            deploy. Load-test with synthetic audio and forced reconnects, then
            gate rollout on p95 end-of-speech to playback, drop rate and
            duplicate writes.
          </p>
        </section>
      </main>
    </>
  );
}
