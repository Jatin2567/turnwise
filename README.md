# Turnwise

A structured first-round AI voice interviewer. A recruiter chooses technical questions and evidence criteria, shares one invitation, and checks each finding against the candidate’s exact words. A person makes and records the hiring decision.

[Open the demo](https://turnwise-jatin-ega4.onrender.com/) · [Architecture](https://turnwise-jatin-ega4.onrender.com/architecture/) · [Service checks](https://turnwise-jatin-ega4.onrender.com/api/health)

The free service can take a moment to wake up. For an interview use a browser with microphone access and headphones. The candidate invitation is single-use, so share the workspace URL with reviewers who want to try both sides.

## Try a screen

1. Open the workspace and expand the three example criteria. Edit the role, time limit, questions, probes or rubric. Create a fresh link for each candidate.
2. Open the invitation in a separate tab or browser. Use a fictional alias. No microphone request happens before explicit consent. Use headphones for the best interruption experience.
3. Try a vague answer, then give a precise explanation. Say “repeat that” or “skip”. Interrupt the voice. After a saved answer, refresh and resume in the same browser. The original deadline continues.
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
python -m uvicorn api.main:app --port 8000 --ws-max-size 16384 --no-access-log
```

Open http://localhost:8000. Build the web export before starting the server. For Docker, run `docker build -t turnwise .` and `docker run --rm -p 8000:8000 --env-file .env turnwise`. Use a database reachable from the container. The production image contains the compiled UI and FastAPI, with one origin for HTTP and WebSocket traffic.

## Design

- Next.js and TypeScript use an AudioWorklet to send 1,024-byte PCM frames to FastAPI. [Prisma v3](https://docs.gnani.ai/api/STT/stt-websocket) transcribes each utterance. [Timbre v3](https://docs.gnani.ai/api/TTS/tts-inference) speaks one short question at a time. Server-side credentials never enter the browser. On failure the UI discloses browser speech fallback. Speech recognition support varies. Text mode remains available.
- A LangGraph workflow extracts evidence using Groq GPT-OSS 20B when GROQ_API_KEY is set, otherwise [Evon](https://docs.gnani.ai/api/LLM/chat-completions) and selects a bounded probe or advances. No model controls the timer or hiring decision. The model sees no display name field. A verbatim span check rejects invented citations, but cannot establish technical correctness. A reviewer should read the complete answer. Prompt-injection pattern checks are an additional signal, not a guarantee.
- A server signature binds a Prisma result to its question and session. Typed and browser-sourced text remain unverified. Neither signature nor voice proves identity. No facial, sentiment, accent or personality analysis.
- Each turn has an ID and sequence number. The application saves a new document version only if the previous version still matches. Network retries resume the last committed state, including the original deadline. Partial speech is transient. Say it again after a disconnection. An acknowledged turn is never replayed as the next answer.
- Timing includes provider STT latency where reported, client playback preparation, and server agent processing. Each report covers only that session. There is no claim of 10,000 tested users.

## Running the public demo

The Render Blueprint provisions one free Singapore web service and one free PostgreSQL database with external connections disabled. Set GNANI_API_KEY for speech and optionally GROQ_API_KEY for assessment as private service variables outside the Blueprint. The demo keeps Prisma and Timbre for speech and selects Groq for text because access to the Evon endpoint returned HTTP 403. An unavailable model can surface a clearly labelled transcript match. It cannot award a rating. The on-boot check uses a short synthetic sentence for TTS and STT and a sample technical answer for the model. Without a working key, unassessed answers stay in manual review. A successful health HTTP status reports database readiness only. Inspect the individual checks and perform a real interview before a demo.

To bound exposure on a shared account, the demo reserves up to 3,600 STT connection seconds, 24,000 TTS characters and 180 assessment calls per UTC day across sessions. The STT budget reserves up to 90 seconds per connection, even if the answer ends sooner. Boot checks are separate. These are application limits, not a billing guarantee. Set provider-side limits too.

This is a demonstration using fictional details. Invitations are bearer links, claimed on first consent and bound to that browser. Treat them as private. No raw audio is stored by the app. Speech providers may process audio remotely. Access to transcripts expires seven days after invite creation, with hourly and startup cleanup. Public workspaces use browser-held tokens, not enterprise accounts. Deployments for real applicants need authentication, organisational isolation, retention and consent review, accessibility testing, provider agreements and a calibrated human evaluation process.

## Walkthrough plan · about four minutes

- **0:00–0:35** Show the status checks, a role, the rubric and the share link.
- **0:35–1:15** Join as a candidate, consent and answer out loud. Start with a vague retry strategy to invite a probe.
- **1:15–2:15** Interrupt the follow-up and explain concurrent retries with a unique key. Refresh after the turn saves. Resume and show the remaining time.
- **2:15–3:05** Answer the React and AI questions, or explicitly skip one to demonstrate an evidence gap.
- **3:05–3:40** Review the original answers, quote checks, timing and a human decision with rationale.
- **3:40–4:00** Show the architecture diagrams and explain the limit of the free deployment.
