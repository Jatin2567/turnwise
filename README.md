# Turnwise

A structured first-round AI voice interviewer. A recruiter chooses technical questions and evidence criteria, shares one invitation, and checks each finding against the candidate’s exact words. A person makes and records the hiring decision.

[Open the demo](https://turnwise-jatin-ega4.onrender.com/) · [Architecture](https://turnwise-jatin-ega4.onrender.com/architecture/) · [Service checks](https://turnwise-jatin-ega4.onrender.com/api/health)

The free service can take a moment to wake up. For an interview use a browser with microphone access and headphones. The candidate invitation is single-use, so share the workspace URL with reviewers who want to try both sides.

## Try a screen

1. Open the workspace and expand the three example criteria. Edit the role, time limit, questions, probes or rubric. Create a fresh link for each candidate.
2. Open the invitation in a separate tab or browser. Use a fictional alias. No microphone request happens before explicit consent. Use headphones for the best interruption experience.
3. Use the microphone check. Ask “Could you clarify the question?” or “Let me think”. These requests keep the same question and leave the clock running. Try “I would use Redis to prevent duplicate charges.” A partial answer can trigger a question about a lost Redis key. Interrupt the voice. Use **Send manually** to retain a longer pause, then finish your answer. After a saved turn, refresh and resume in the same browser. The original deadline continues.
4. Return to **Interviews** in the original recruiter browser. Open the completed session and inspect individual quotes, response sources, timing and review gaps. Record a decision with your own reasoning. Delete the interview when finished.
5. Open **/architecture/** for diagrams, failure behavior and capacity estimates. **/api/health** shows the database, agent and speech checks without credentials. Browser storage is the workspace key. Clearing it loses access.

## Run locally

Use Node 22 and Python 3.12 or 3.13. From the repository root, install dependencies into a virtual environment and create a local .env from .env.example. Set GNANI_API_KEY from [Gnani](https://app.gnani.ai/) and DATABASE_URL to a PostgreSQL connection string. A local SQLite file is used only for rehearsals without DATABASE_URL. The Render service refuses to boot without PostgreSQL.

```sh
python -m venv .venv
# Activate .venv for your shell before the next commands
python -m pip install -r requirements.txt
npm --prefix web install
npm --prefix web run build
python -m unittest discover -s tests -v
node --test tests/voice_client.cjs
python -m tests.load_rehearsal
python -m uvicorn api.main:app --port 8000 --ws-max-size 16384 --no-access-log
```

Open http://localhost:8000. Build the web export before starting the server. For Docker, run `docker build -t turnwise .` and `docker run --rm -p 8000:8000 --env-file .env turnwise`. Use a database reachable from the container. The production image contains the compiled UI and FastAPI, with one origin for HTTP and WebSocket traffic.

## What the tests cover

Python tests cover consent, turn ordering, recovery, scenario selection, manual review, verified evidence, background checks and speech adapters. The Node suite simulates pauses, stale transcripts, interruptions and split PCM samples without a microphone. Run the automated tests without any live provider credentials.

The optional rehearsal creates 100 synthetic sessions in a temporary SQLite database and concurrently sends an answer, a duplicate retry and a resume request per session. Two local runs each completed 300 requests in 2.00 and 3.21 seconds respectively, with first-reply p50 of 702 and 779 ms and p95 of 1,647 and 2,590 ms. Each session retained exactly one answer. This in-process ASGI exercise excludes network transit, audio, PostgreSQL and external models. Use the session report to inspect actual voice timings. See the architecture page for a proposed 10,000-session design and its assumptions.

## Design

- Next.js and TypeScript use an AudioWorklet to send 1,024-byte PCM frames to FastAPI. [Prisma v3](https://docs.gnani.ai/api/STT/stt-websocket) transcribes each utterance. [Timbre v3](https://docs.gnani.ai/api/TTS/tts-sse) streams 16 kHz PCM chunks through FastAPI to Web Audio. If synthesis fails before any audio arrives, the server can retry with WAV. Check `last_timbre_transport` in health to distinguish the last successful path. New speech cancels queued playback. An English heuristic gives unfinished phrases extra time after the provider detects silence. The manual option disables automatic send. Server-side credentials never enter the browser. On failure the UI discloses browser speech fallback. Speech recognition support varies. Text mode remains available.
- A LangGraph workflow extracts evidence using Groq GPT-OSS 20B when GROQ_API_KEY is set, otherwise [Evon](https://docs.gnani.ai/api/LLM/chat-completions). Server rules choose at most one follow-up per topic, with a time reserve for remaining questions. Curated probes test a proposed mechanism in a concrete failure scenario. Neither the timer nor the hiring decision is delegated to a model.
- The model receives the rubric and answer text without the display name field. A local exact-quote check precedes a separate assessment in the background. The second call uses the same model with a different prompt and sees the proposed rationale and quote without the first rating. It compares the answer with recent statements. Disagreement, unsupported claims and unverified conflicts require human review. Confirmed quotes can still be misinterpreted. Prompt-injection pattern checks can also miss attacks. A human should read the entire response.
- Each pending check has a recoverable database lease. Refreshing reports can restart interrupted work after 30 seconds. An unfinished check hides the proposed rating and holds the decision until the check resolves. Provider failure leaves the answer available for manual review.
- A server signature binds a Prisma result to its question and session. Typed and browser-sourced text remain unverified. Neither signature nor voice proves identity. No facial, sentiment, accent or personality analysis.
- Each turn has an ID and sequence number. The application saves a new document version only if the previous version still matches. Network retries resume the last committed state, including the original deadline. If a connection drops, a visible draft can be submitted or completed in text. A refresh loses unsubmitted speech. An acknowledged turn is never replayed as the next answer.
- Reports show agent latency, provider STT timing when available, interruptions, reconnects and estimated speech-to-reply p50/p95. The browser estimates the interval from the last qualifying microphone frame to scheduled playback. Noise, device buffering and manual send affect the estimate. It is recorded with the following submitted turn.

## Running the public demo

The Render Blueprint provisions one free Singapore web service and one free PostgreSQL database with external connections disabled. Set GNANI_API_KEY for speech and optionally GROQ_API_KEY for assessment as private service variables outside the Blueprint. The demo keeps Prisma and Timbre for speech and selects Groq for text because access to the Evon endpoint returned HTTP 403. An unavailable model can surface a clearly labelled transcript match. It cannot award a rating. The on-boot check uses a short synthetic sentence for TTS and STT and a sample technical answer for the model. Without a working key, unassessed answers stay in manual review. A successful health HTTP status reports database readiness only. Inspect the individual checks and perform a real interview before a demo.

To bound exposure on a shared account, the demo reserves up to 3,600 STT connection seconds, 24,000 TTS characters and 180 assessment calls per UTC day across sessions. STT is metered in blocks of up to 10 seconds. A model assessment and its follow-up check each consume one reservation. Boot probes are separate, except that a WAV retry uses the speech budget. These are application limits, not a billing guarantee. Set provider-side limits too.

This is a demonstration using fictional details. Invitations are bearer links, claimed on first consent and bound to that browser. Treat them as private. No raw audio is stored by the app. Speech providers may process audio remotely. Access to transcripts expires seven days after invite creation, with hourly and startup cleanup. Public workspaces use browser-held tokens, not enterprise accounts. Deployments for real applicants need authentication, organisational isolation, retention and consent review, accessibility testing, provider agreements and a calibrated human evaluation process.

## Walkthrough plan · about four minutes

- **0:00–0:35** Show the status checks, a role, the rubric and the share link.
- **0:35–1:15** Join as a candidate, consent and answer out loud. Start with a vague retry strategy to invite a probe.
- **1:15–2:15** Interrupt the follow-up and explain concurrent retries with a unique key. Refresh after the turn saves. Resume and show the remaining time.
- **2:15–3:05** Answer the React and AI questions, or explicitly skip one to demonstrate an evidence gap.
- **3:05–3:40** Review the original answers, quote checks, timing and a human decision with rationale.
- **3:40–4:00** Show the architecture diagrams and explain the limit of the free deployment.
