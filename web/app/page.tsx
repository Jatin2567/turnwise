"use client";
import { useState, useEffect } from "react";
import {
  ArrowUpRight,
  ArrowRight,
  AudioLines,
  Check,
  ChevronDown,
  CirclePlus,
  Clock3,
  ClipboardList,
  Copy,
  FileText,
  Link2,
  Trash2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  LockKeyhole,
  Mic,
  X,
} from "lucide-react";
import {
  Header,
  Wave,
  id,
  request,
  clock,
  type Health,
  type Screen,
  type Criterion,
} from "./shared";

type Plan = { criteria: Criterion[]; source: string };
const when = (stamp: number) =>
  new Date(stamp * 1000).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
const url = (s: Screen) =>
  location.origin + "/interview/#" + s.id + "." + s.invite;
const labels: Record<string, string> = {
  supported: "Supported",
  partial: "Partial evidence",
  concern: "Check accuracy",
  unreviewed: "Needs review",
};
function percentile(values: number[], q: number) {
  const a = [...values].sort((x, y) => x - y);
  return a.length ? a[Math.ceil(a.length * q) - 1] + " ms" : "—";
}
function Passage({ answer, quote }: { answer: string; quote: string }) {
  const index = quote ? answer.indexOf(quote) : -1;
  if (index < 0) return <>{answer}</>;
  return (
    <>
      {answer.slice(0, index)}
      <mark>{quote}</mark>
      {answer.slice(index + quote.length)}
    </>
  );
}
function Review({ s, onUpdate }: { s: Screen; onUpdate: (s: Screen) => void }) {
  const [reason, setReason] = useState(""),
    [decision, setDecision] = useState("Revisit"),
    [error, setError] = useState("");
  const samples = s.turns.map((t) => t.agent_ms).sort((a, b) => a - b);
  const latency = samples.length
    ? samples[Math.ceil(samples.length * 0.95) - 1] + " ms"
    : "—";
  const speech = s.turns.flatMap((t) =>
    t.recognition_ms === null ? [] : [t.recognition_ms],
  );
  const play = s.turns.flatMap((t) =>
    t.playback_ms === null ? [] : [t.playback_ms],
  );
  const mean = (a: number[]) =>
    a.length
      ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) + " ms"
      : "—";
  const latest = s.reviews.at(-1);
  const replies = s.turns.flatMap((t) =>
    t.response_ms == null ? [] : [t.response_ms],
  );
  const stops = s.turns.flatMap((t) =>
    t.interruption_ms == null ? [] : [t.interruption_ms],
  );
  const pending = s.turns.some((t) => t.audit?.status === "pending");
  const checked = s.turns.filter((t) => t.audit?.status === "confirmed").length;
  return (
    <div className="columns">
      <section>
        <div className="row between">
          <h2>Interview evidence</h2>
          <span className="badge">{s.turns.length} answers</span>
        </div>
        <p>
          Open any answer to check the exact wording and how it was captured.
        </p>
        {pending && (
          <div role="status" className="hint">
            Checking evidence. This report updates automatically.
          </div>
        )}
        <div className="timeline" aria-label="Jump to a saved answer">
          {s.turns.map((t, i) => (
            <a key={t.uid} href={"#turn-" + s.turns.indexOf(t)}>
              {clock(t.at)} · {t.followup ? "Probe" : "Q" + (t.topic + 1)}
            </a>
          ))}
        </div>
        {s.criteria.map((c, i) => {
          const answers = s.turns.filter((t) => t.topic === i);
          return (
            <article className="panel evidence" key={i}>
              <div className="row">
                <span className="number">0{i + 1}</span>
                <h3>{c.name}</h3>
              </div>
              <p>{c.rubric}</p>
              {!answers.length && (
                <div className="hint">
                  No answer recorded. Leave this criterion unrated.
                </div>
              )}
              {answers.map((t) => (
                <div
                  className="finding"
                  id={"turn-" + s.turns.indexOf(t)}
                  key={t.uid}
                >
                  <div className="row between">
                    <span className={"badge " + t.finding.level}>
                      {labels[t.finding.level]}
                    </span>
                    <small>
                      {clock(t.at)} · {t.followup ? "Probe" : "Core question"}
                    </small>
                  </div>
                  <p className="question">{t.question}</p>
                  {t.finding.quote && (
                    <blockquote>“{t.finding.quote}”</blockquote>
                  )}
                  {(!t.audit || t.audit.status === "confirmed") && (
                    <p>{t.finding.note}</p>
                  )}
                  {t.audit && (
                    <div className={"audit-note " + t.audit.status}>
                      <b>
                        {t.audit.status === "confirmed" ? (
                          <>
                            <ShieldCheck />
                            Quote checked · second assessment agrees
                          </>
                        ) : t.audit.status === "conflict" ? (
                          "Compare with an earlier statement"
                        ) : t.audit.status === "pending" ? (
                          "Checking evidence"
                        ) : (
                          "Human review required"
                        )}
                      </b>
                      {t.audit.earlier && (
                        <blockquote>
                          “{t.audit.earlier}” · {clock(t.audit.at || 0)}
                        </blockquote>
                      )}
                      <p>{t.audit.reason}</p>
                    </div>
                  )}
                  {t.route && <small>Interview logic · {t.route}</small>}
                  <details open={!t.finding.quote}>
                    <summary>
                      <FileText />
                      Full answer ·{" "}
                      {t.method === "gnani"
                        ? "Prisma verified segment"
                        : t.method === "browser"
                          ? "Browser speech · unverified"
                          : "Typed · unverified"}
                    </summary>
                    <p className="original">
                      <Passage answer={t.answer} quote={t.finding.quote} />
                    </p>
                  </details>
                  <small>
                    {t.finding.source} · {t.agent_ms} ms
                  </small>
                </div>
              ))}
            </article>
          );
        })}
      </section>
      <aside>
        <div className="panel">
          <h3>Hiring team decision</h3>
          <p>
            Weigh the evidence yourself. Treat missing or mistranscribed answers
            as gaps.
          </p>
          {latest && (
            <div className="hint">
              <b>{latest.decision}</b>
              <br />
              {latest.reason}
            </div>
          )}
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                onUpdate(
                  await request(
                    "screens/" + s.id + "/review",
                    id("workspace"),
                    { decision, reason },
                  ),
                );
                setReason("");
                setError("");
              } catch (e: any) {
                setError(e.message);
              }
            }}
          >
            <div className="pills">
              {["Advance", "Revisit", "Reject"].map((x) => (
                <button
                  type="button"
                  className={decision === x ? "selected" : ""}
                  onClick={() => setDecision(x)}
                  key={x}
                >
                  {x}
                </button>
              ))}
            </div>
            <textarea
              required
              minLength={5}
              maxLength={1200}
              name="reviewReason"
              aria-label="Reason"
              placeholder="Which answer informed your decision?"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            <button disabled={pending} className="primary full">
              {pending ? "Checking evidence…" : "Save decision"}
            </button>
            {error && <p role="alert">{error}</p>}
          </form>
          {s.reviews.length > 0 && (
            <details>
              <summary>Decision history</summary>
              {s.reviews.map((r, i) => (
                <p key={i}>
                  {when(r.time)} · {r.decision} · {r.reason}
                </p>
              ))}
            </details>
          )}
        </div>
        <div className="panel">
          <h3>Conversation quality</h3>
          <dl>
            {[
              ["Consent recorded", when(s.start)],
              [
                "Topics answered",
                new Set(s.turns.filter((t) => !t.skipped).map((t) => t.topic))
                  .size +
                  " / " +
                  s.criteria.length,
              ],
              ["Confirmed findings", checked + " / " + s.turns.length],
              ["Speech to reply · p50", percentile(replies, 0.5)],
              ["Speech to reply · p95", percentile(replies, 0.95)],
              ["Voice timing samples", replies.length],
              ["Stop playback · p95", percentile(stops, 0.95)],
              ["Agent p95", latency],
              ["Mean STT latency", mean(speech)],
              ["Mean playback start", mean(play)],
              [
                "Interruptions",
                s.turns.reduce((a, b) => a + b.interruptions, 0),
              ],
              ["Reconnects", s.turns.reduce((a, b) => a + b.reconnects, 0)],
            ].map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          <small>
            Speech to reply estimates the time from the last loud microphone
            frame to scheduled playback. Stop timing starts at the first loud
            frame. Samples are saved with the next answer. A dash means no
            sample.
          </small>
        </div>
      </aside>
    </div>
  );
}

export default function Workspace() {
  const [mode, setMode] = useState("new"),
    [role, setRole] = useState("Full-Stack + AI Engineer"),
    [minutes, setMinutes] = useState(5),
    [criteria, setCriteria] = useState<Criterion[]>([]),
    [level, setLevel] = useState("Mid"),
    [description, setDescription] = useState(""),
    [source, setSource] = useState(""),
    [building, setBuilding] = useState(false),
    [active, setActive] = useState(-1);
  const [list, setList] = useState<Screen[]>([]),
    [selected, select] = useState<Screen | null>(null),
    [health, setHealth] = useState<Health>(),
    [err, setErr] = useState(""),
    [copied, setCopied] = useState(false),
    [loading, setLoading] = useState(false);
  const [capacity, setCapacity] = useState<{
    listen: number;
    model: number;
    speech: number;
  }>();
  const checking =
    selected?.turns.some((t) => t.audit?.status === "pending") &&
    selected?.phase === "Completed";
  useEffect(() => {
    if (!checking) return;
    let alive = true;
    const timer = setInterval(async () => {
      try {
        const data = await request<Screen[]>("screens", id("workspace"));
        if (alive) {
          setList(data);
          select((old) => data.find((x) => x.id === old?.id) || null);
        }
      } catch {
        /* Keep saved evidence visible through brief disconnects. */
      }
    }, 2800);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [checking, selected?.id]);
  async function refresh() {
    try {
      const data = await request<Screen[]>("screens", id("workspace"));
      setList(data);
      select((old) => data.find((x) => x.id === old?.id) || null);
      setHealth(await request("health", ""));
      setCapacity(await request("capacity", id("workspace")));
      setErr("");
    } catch (e: any) {
      setErr(e.message);
    }
  }
  useEffect(() => {
    refresh();
    const sync = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  function change(m: string, s: Screen | null = null) {
    setMode(m);
    select(s);
    setCopied(false);
    setErr("");
    window.scrollTo(0, 0);
  }
  const count = minutes < 3 ? 2 : minutes < 8 ? 3 : minutes < 10 ? 4 : 5;
  function resetPlan() {
    setCriteria([]);
    setActive(-1);
    setSource("");
    setErr("");
  }
  async function generate() {
    setBuilding(true);
    setErr("");
    try {
      const plan = await request<Plan>("plan", id("workspace"), {
        role,
        description,
        minutes,
        level,
      });
      setCriteria(plan.criteria);
      setSource(plan.source);
      setActive(-1);
      return plan;
    } catch (e: any) {
      setErr(e.message);
      return null;
    } finally {
      setBuilding(false);
    }
  }
  async function create() {
    setLoading(true);
    setErr("");
    try {
      const plan = criteria.length ? { criteria, source } : await generate();
      if (!plan) return;
      if (!criteria.length && plan.source === "Project template") {
        setErr(
          "AI planning is unavailable. Review the project template below before creating the link.",
        );
        return;
      }
      const s = await request<Screen>("screens", id("workspace"), {
        role,
        minutes,
        level,
        adaptive: true,
        criteria: plan.criteria,
      });
      setList([s, ...list]);
      change("list", s);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setLoading(false);
    }
  }
  const ready =
    role.trim().length > 1 &&
    criteria.length <= minutes + 1 &&
    criteria.every(
      (c) =>
        c.name.trim().length > 1 &&
        c.question.trim().length >= 8 &&
        c.probe.trim().length >= 8 &&
        c.rubric.trim().length >= 6,
    );
  const pending = selected?.phase === "Invited";
  return (
    <>
      <Header />
      <main>
        <div className="tabs">
          <button
            className={mode === "new" ? "current" : ""}
            onClick={() => change("new")}
          >
            <CirclePlus />
            New interview
          </button>
          <button
            className={mode === "list" ? "current" : ""}
            onClick={() => {
              change("list");
              refresh();
            }}
          >
            <ClipboardList />
            Interviews <span>{list.length}</span>
          </button>
        </div>
        {err && (
          <div className="alert" role="alert">
            {err} <button onClick={refresh}>Retry</button>
          </div>
        )}
        {mode === "new" ? (
          <>
            <h1>Build an interview</h1>
            <p className="lead">
              Describe the role. Turnwise plans the questions and follows up on
              what each candidate says.{" "}
              <a
                href="/interview/?demo=1"
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: "var(--accent)", fontWeight: 600 }}
              >
                Hear a sample interview
              </a>
            </p>
            <div className="columns">
              <section className="panel setup">
                <fieldset className="planner" disabled={loading || building}>
                  <label>
                    Role
                    <input
                      name="role"
                      value={role}
                      maxLength={85}
                      onChange={(e) => {
                        setRole(e.target.value);
                        resetPlan();
                      }}
                    />
                  </label>
                  <div className="fields">
                    <label>
                      Experience
                      <select
                        name="experience"
                        value={level}
                        onChange={(e) => {
                          setLevel(e.target.value);
                          resetPlan();
                        }}
                      >
                        <option value="Entry">Entry level</option>
                        <option value="Mid">Mid level</option>
                        <option value="Senior">Senior</option>
                      </select>
                    </label>
                    <label>
                      Time limit
                      <select
                        name="duration"
                        value={minutes}
                        onChange={(e) => {
                          setMinutes(+e.target.value);
                          resetPlan();
                        }}
                      >
                        {[2, 3, 5, 8, 10, 12].map((n) => (
                          <option key={n} value={n}>
                            {n} minutes
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <label>
                    Job description or focus{" "}
                    <span className="optional">Optional</span>
                    <textarea
                      maxLength={3200}
                      rows={4}
                      name="jobDescription"
                      value={description}
                      placeholder="For example, build a voice assistant with React and FastAPI. Focus on interruptions, reconnects and answer quality."
                      onChange={(e) => {
                        setDescription(e.target.value);
                        resetPlan();
                      }}
                    />
                  </label>
                  <small>
                    Use job requirements only. The model uses this text to draft
                    the plan. Leave out personal details and links.
                  </small>
                  <div className="plan-row">
                    <button
                      type="button"
                      className="draft-plan"
                      disabled={role.trim().length < 2}
                      onClick={generate}
                    >
                      <Sparkles />
                      {building
                        ? "Building plan…"
                        : criteria.length
                          ? "Regenerate plan"
                          : "Preview AI plan"}
                    </button>
                    <span aria-live="polite">
                      {criteria.length ? criteria.length : count} topics ·{" "}
                      {minutes} min
                    </span>
                  </div>
                  {!criteria.length && (
                    <div className="plan-note">
                      <b>Start with their work</b>
                      <p>
                        Ask about a project, probe one decision, then explore
                        the next skill using the same example.
                      </p>
                      <small>
                        Preview and edit the plan here, or create a link
                        directly.
                      </small>
                    </div>
                  )}
                  {criteria.length > 0 && (
                    <>
                      <div className="rule" />
                      <div className="row between wrap">
                        <h3>Interview plan</h3>
                        <small>
                          {source === "Project template"
                            ? "Project template"
                            : "AI draft · " + source}
                        </small>
                      </div>
                      <p>
                        {source === "Project template"
                          ? "AI planning was unavailable. Check these fallback questions against your requirements."
                          : "Review the questions and evidence criteria. During the interview, phrasing adapts to the candidate’s answers."}
                      </p>
                      {criteria.map((c, i) => (
                        <div
                          className={
                            "topic " + (active === i ? "expanded" : "")
                          }
                          key={i}
                        >
                          <button
                            aria-expanded={active === i}
                            className="topicHeader"
                            onClick={() => setActive(active === i ? -1 : i)}
                          >
                            <span className="number">0{i + 1}</span>
                            <span className="topic-copy">
                              {c.name || "New criterion"}
                              {active !== i && <small>{c.question}</small>}
                            </span>
                            <ChevronDown />
                          </button>
                          {active === i && (
                            <div className="editor">
                              {(
                                ["name", "question", "probe", "rubric"] as const
                              ).map((k, j) => {
                                const attrs = {
                                  name: `criteria[${i}].${k}`,
                                  value: c[k],
                                  maxLength: [65, 340, 260, 300][j],
                                  onChange: (
                                    e: React.ChangeEvent<
                                      HTMLInputElement | HTMLTextAreaElement
                                    >,
                                  ) =>
                                    setCriteria(
                                      criteria.map((old, index) =>
                                        i === index
                                          ? { ...old, [k]: e.target.value }
                                          : old,
                                      ),
                                    ),
                                };
                                return (
                                  <label key={k}>
                                    {
                                      [
                                        "Topic",
                                        "Opening question",
                                        "Backup follow-up",
                                        "Evidence to look for",
                                      ][j]
                                    }
                                    {j === 0 ? (
                                      <input {...attrs} />
                                    ) : (
                                      <textarea {...attrs} />
                                    )}
                                  </label>
                                );
                              })}
                              <button
                                disabled={criteria.length === 1}
                                className="danger"
                                onClick={() => {
                                  setCriteria(
                                    criteria.filter((_, j) => j !== i),
                                  );
                                  setActive(-1);
                                }}
                              >
                                <Trash2 />
                                Remove topic
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                      {criteria.length < Math.min(5, minutes + 1) && (
                        <button
                          className="link add"
                          onClick={() => {
                            setCriteria([
                              ...criteria,
                              { name: "", question: "", probe: "", rubric: "" },
                            ]);
                            setActive(criteria.length);
                          }}
                        >
                          <CirclePlus />
                          Add criterion
                        </button>
                      )}
                    </>
                  )}
                </fieldset>
              </section>
              <aside>
                <div className="panel preview">
                  <div className="cover">
                    <div className="row between">
                      <span className="overline">Candidate preview</span>
                      <AudioLines />
                    </div>
                    <Wave />
                    <h2>{role || "Your role"}</h2>
                    <div className="row meta">
                      <Clock3 />
                      {minutes} min<span>·</span>
                      <Mic />
                      {criteria.length || count} topics<span>·</span>English
                    </div>
                  </div>
                  <div className="pad">
                    <div className="info">
                      <Sparkles />
                      <div>
                        <b>Adaptive voice interview</b>
                        <p>
                          {criteria.length
                            ? "Your chosen criteria stay fixed. Follow-ups adapt to the answer."
                            : "The link includes an interview plan generated from this role."}
                        </p>
                      </div>
                    </div>
                    <div className="info">
                      <ShieldCheck />
                      <div>
                        <b>Consent before recording</b>
                        <p>
                          Candidates can interrupt, switch to text or resume in
                          the same browser.
                        </p>
                      </div>
                    </div>
                    <button
                      disabled={!ready || loading || building}
                      className="primary full"
                      onClick={create}
                    >
                      <Link2 />
                      {building
                        ? "Building plan…"
                        : loading
                          ? "Creating…"
                          : "Create interview link"}
                      <ArrowRight />
                    </button>
                    <small className="center">
                      One candidate per link · Expires in 7 days
                    </small>
                  </div>
                </div>
                <details className="service">
                  <summary>
                    <span
                      className={"dot " + (health?.gnani ? "online" : "")}
                    />
                    {health
                      ? health.gnani
                        ? "Gnani voice configured"
                        : "Browser voice fallback"
                      : "Checking services…"}
                    <ChevronDown />
                  </summary>
                  {health && (
                    <p>
                      {health.database} · {health.agent}
                      <br />
                      {Object.entries(health.checks)
                        .map(([k, v]) => k + " " + v)
                        .join(" · ")}
                    </p>
                  )}
                  {capacity && (
                    <small className="capacity">
                      Demo budget remaining today (UTC)
                      <br />
                      {Math.floor(capacity.listen / 60)} min of speech input ·{" "}
                      {capacity.model} model calls ·{" "}
                      {capacity.speech.toLocaleString()} speech output
                      characters
                    </small>
                  )}
                </details>
              </aside>
            </div>
          </>
        ) : selected ? (
          <>
            <button className="link" onClick={() => change("list")}>
              ← All interviews
            </button>
            <h1>{selected.alias || "Interview link ready"}</h1>
            <p className="lead">
              {selected.role} · {selected.phase} · {selected.minutes} min
            </p>
            {selected.phase === "Completed" ? (
              <Review
                s={selected}
                onUpdate={(s) => {
                  select(s);
                  refresh();
                }}
              />
            ) : (
              <section className="panel share">
                {pending ? (
                  <>
                    <h3>Share the private invitation</h3>
                    <p>
                      Anyone with the link can start this interview once. Use a
                      separate invitation for each person.
                    </p>
                    <input
                      readOnly
                      value={url(selected)}
                      onFocus={(e) => e.target.select()}
                      name="interviewLink"
                      aria-label="Interview link"
                    />
                    <div className="row wrap">
                      <button
                        className="primary"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(url(selected));
                            setCopied(true);
                          } catch {
                            setErr(
                              "Select the invitation and copy it manually.",
                            );
                          }
                        }}
                      >
                        {copied ? <Check /> : <Copy />}
                        {copied ? "Copied" : "Copy link"}
                      </button>
                      <a
                        className="secondary"
                        target="_blank"
                        rel="noreferrer"
                        href={url(selected)}
                      >
                        Open interview
                        <ArrowUpRight />
                      </a>
                    </div>
                  </>
                ) : (
                  <>
                    <h3>Interview in progress</h3>
                    <p>
                      {selected.turns.length} answers saved. The report will
                      appear after the session ends.
                    </p>
                  </>
                )}
                <button className="link" onClick={refresh}>
                  <RefreshCw />
                  Check status
                </button>
              </section>
            )}
          </>
        ) : (
          <>
            <div className="row between">
              <h1>Interviews</h1>
              <button className="secondary" onClick={refresh}>
                <RefreshCw />
                Refresh
              </button>
            </div>
            <p className="lead">
              Invitations and completed interviews in this browser’s workspace.
            </p>
            {list.length > 0 && (
              <div className="ops" aria-label="Workspace activity">
                {[
                  [
                    "In progress",
                    list.filter((s) => s.phase === "In progress").length,
                  ],
                  [
                    "Completed",
                    list.filter((s) => s.phase === "Completed").length,
                  ],
                  [
                    "Confirmed findings",
                    list
                      .flatMap((s) => s.turns)
                      .filter((t) => t.audit?.status === "confirmed").length,
                  ],
                  [
                    "Voice reply p95",
                    percentile(
                      list.flatMap((s) =>
                        s.turns.flatMap((t) =>
                          t.response_ms == null ? [] : [t.response_ms],
                        ),
                      ),
                      0.95,
                    ),
                  ],
                ].map(([k, v]) => (
                  <div key={k}>
                    <small>{k}</small>
                    <h2>{v}</h2>
                  </div>
                ))}
              </div>
            )}
            <section className="panel list">
              {!list.length && (
                <div className="empty">
                  <ClipboardList />
                  <h3>No interviews yet</h3>
                  <p>Create a link to invite your first candidate.</p>
                  <button className="primary" onClick={() => change("new")}>
                    New interview
                  </button>
                </div>
              )}
              {list.map((s) => (
                <div className="row item" key={s.id}>
                  <button className="row" onClick={() => change("list", s)}>
                    <div>
                      <h3>{s.alias || s.role}</h3>
                      <small>
                        {s.alias ? s.role + " · " : ""}
                        {when(s.created)}
                      </small>
                    </div>
                    <span className="badge">
                      {s.reviews.at(-1)?.decision || s.phase}
                    </span>
                    <ArrowRight />
                  </button>
                  <button
                    aria-label="Delete interview"
                    onClick={async () => {
                      if (
                        confirm("Delete this interview and all its answers?")
                      ) {
                        try {
                          await request(
                            "screens/" + s.id,
                            id("workspace"),
                            undefined,
                            "DELETE",
                          );
                          refresh();
                        } catch (e: any) {
                          setErr(e.message);
                        }
                      }
                    }}
                  >
                    <Trash2 />
                  </button>
                </div>
              ))}
            </section>
          </>
        )}
        <footer>
          <LockKeyhole />
          Private to this browser · Demo data expires after 7 days. Please use
          fictional details.
        </footer>
      </main>
    </>
  );
}
