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
          <h2>01 · Building the interview</h2>
          <div className="flow">
            <div>
              <b>Hiring brief</b>
              <small>Role, level, focus and time</small>
            </div>
            <ArrowRight />
            <div>
              <b>AI planner</b>
              <small>One project · 2 to 5 topics</small>
            </div>
            <ArrowRight />
            <div>
              <b>Review</b>
              <small>Optional edits to the rubric</small>
            </div>
            <ArrowRight />
            <div>
              <b>Invitation</b>
              <small>Saved plan and question order</small>
            </div>
          </div>
          <p>
            The recruiter can preview the plan or generate it when creating a
            link. A change to the brief clears the draft. The model receives the
            job description during planning. The interview stores the resulting
            criteria, role and level. If the planner fails, the recruiter sees a
            labelled project template to review.
          </p>
        </section>
        <section className="panel">
          <h2>02 · Live conversation</h2>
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
            The microphone starts only after explicit consent. Before the timer
            starts, candidates can check what Prisma transcribes from their mic
            or run generated speech through the same browser audio path. A check
            has no answer signature and never enters the interview transcript.
          </p>
          <p>
            The browser streams 16 kHz mono PCM in 32 ms frames over a
            WebSocket. It can hold up to 2.4 seconds of opening speech while
            Prisma connects. FastAPI waits for provider readiness and paces
            those frames. The input profile adjusts local interruption
            sensitivity. Browser noise suppression and automatic gain control
            stay enabled. The relay logs frame and transcript counts, peak level
            and gaps without logging audio or words. During playback, the
            browser holds up to 448 ms of input. It checks for sustained,
            varying voiced sound before interrupting and forwards the buffered
            onset. The Interrupt button works immediately. Each new turn opens a
            fresh recognition stream. Timbre sends small audio chunks over SSE.
            FastAPI relays 16 kHz PCM for scheduled playback. A WAV retry is
            possible before playback begins.
          </p>
          <p>
            Prisma segments accumulate into a signed draft. Each active
            utterance holds submission until its transcript arrives. Missing
            words or a buffer overflow can require candidate review. A 600 ms
            pause or 20 seconds of speech closes a segment. The client counts
            silence spent waiting for transcription toward a 2.5 to 3.5 second
            thinking pause and allows longer pauses for slower speakers. Resumed
            speech cancels submission and candidates can choose manual sending.
            Repeat, clarification and thinking requests leave the evidence
            unchanged. The server binds the exact text to the session and
            question with a signature. Browser recognition and typed answers
            have separate, unverified labels. A verified segment confirms its
            source only. It cannot prove who spoke or whether they used
            assistance.
          </p>
        </section>
        <section className="panel">
          <h2>03 · Questions and evidence</h2>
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
            In one request, the model proposes evidence, a follow-up and a short
            project description from the opening answer. A personalized
            follow-up must reuse a meaningful word from the current answer. When
            the skill changes, the server keeps the planned question. It can
            replace “that project” with a verified project phrase from the first
            answer. Earlier topics retain short verbatim excerpts. A request for
            simpler wording can trigger a separate, checked rephrasing of the
            same question. Simple checks reject repeats, certain personal
            requests and unexpected tools. These checks cannot guarantee
            relevance, so the recruiter can inspect the exact exchange.
          </p>
          <p>
            The server chooses whether to probe or move on. An incomplete answer
            can receive one follow-up. Interviews of eight minutes or longer may
            include a second if there is specific missing evidence and enough
            time. Each remaining topic has a 30-second reserve before probing.
            If a proposal fails validation, the interviewer uses the saved
            question or backup probe. Missing evidence stays unrated. The
            recruiter records a decision and rationale. The model never sets the
            hiring outcome.
          </p>
        </section>
        <section className="panel">
          <h2>Checks after each answer</h2>
          <div className="flow">
            <div>
              <b>Turn saved</b>
              <small>Answer + proposed finding</small>
            </div>
            <ArrowRight />
            <div>
              <b>Second assessment</b>
              <small>Fresh prompt · same provider</small>
            </div>
            <ArrowRight />
            <div>
              <b>Compare</b>
              <small>Quote, reasoning, earlier claims</small>
            </div>
            <ArrowRight />
            <div>
              <b>Report</b>
              <small>Agreement or manual review</small>
            </div>
          </div>
          <p>
            A background task reviews the proposed rationale without seeing the
            first rating. It checks whether the answer supports the rationale,
            looks for contradictions, and independently classifies the answer.
            Both passes share a model and can share mistakes. The reviewer
            always has the original text.
          </p>
          <p>
            PostgreSQL stores each result separately from the conversation. A
            30-second processing lease prevents duplicate work. Opening the
            report retries unfinished checks after a restart. Until
            confirmation, the recruiter sees no proposed rating.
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
              A clarification saves the revised wording without grading a turn.
              Playback, microphone input and submitted answers share the same
              question revision. A refresh restores the exact wording and
              original deadline. Audio still in flight is lost and must be
              repeated. Closing a tab can discard an unsent answer.
            </p>
          </section>
          <section className="panel">
            <h3>Signals and limitations</h3>
            <p>
              Each report shows model processing time, available STT latency,
              playback start, interruptions and reconnects. Voice latency
              estimates run from the last loud microphone frame to scheduled
              playback. The health endpoint separates database readiness from a
              synthetic speech and model check.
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
          <h2>04 · A path to 10,000 active interviews</h2>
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
