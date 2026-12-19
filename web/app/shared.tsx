import { AudioLines, Workflow, ArrowLeft } from "lucide-react";
export type Criterion = {
  name: string;
  question: string;
  rubric: string;
  probe: string;
};
export type Setup = { role: string; minutes: number; criteria: Criterion[] };
export type Turn = {
  uid: string;
  topic: number;
  question: string;
  answer: string;
  followup: boolean;
  at: number;
  method: string;
  recognition_ms: number | null;
  playback_ms: number | null;
  agent_ms: number;
  route?: string;
  skipped?: boolean;
  audit?: { status: string; reason: string; at?: number; earlier?: string };
  response_ms?: number | null;
  interruption_ms?: number | null;
  interruptions: number;
  reconnects: number;
  finding: { level: string; quote: string; note: string; source: string };
};
export type Screen = Setup & {
  id: string;
  created: number;
  invite: string;
  alias: string;
  phase: string;
  start: number;
  deadline: number;
  end: number;
  turns: Turn[];
  reviews: { reason: string; decision: string; time: number }[];
};
export type Health = {
  gnani: boolean;
  checks: Record<string, string>;
  database: string;
  agent: string;
};
export const clock = (sec: number) =>
  String(Math.floor(sec / 60)).padStart(2, "0") +
  ":" +
  String(sec % 60).padStart(2, "0");
export function id(key: string) {
  let v = localStorage.getItem(key);
  if (!v) {
    v = crypto.randomUUID();
    localStorage.setItem(key, v);
  }
  return v;
}
export async function request<T>(
  path: string,
  token: string,
  body?: unknown,
  method?: string,
): Promise<T> {
  const res = await fetch("/api/" + path, {
    method: method || (body ? "POST" : "GET"),
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      ...(token.trim() ? { Authorization: "Bearer " + token.trim() } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12500),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw Object.assign(
      new Error(
        typeof data.detail === "string"
          ? data.detail
          : res.status === 422
            ? "Check the length of your answers and fields."
            : "Connection unavailable. Try again.",
      ),
      { status: res.status },
    );
  return data;
}
export function Header({ mode = "workspace" }: { mode?: string }) {
  return (
    <header>
      <nav>
        <a className="brand" href="/">
          <span>
            <AudioLines size={23} />
          </span>
          Turnwise
        </a>
        {mode === "room" ? (
          <span className="quiet">Candidate interview</span>
        ) : (
          <div className="row">
            <a
              className="navlink"
              href={mode === "workspace" ? "/architecture/" : "/"}
            >
              {mode === "workspace" ? (
                <>
                  <Workflow />
                  Architecture
                </>
              ) : (
                <>
                  <ArrowLeft />
                  Workspace
                </>
              )}
            </a>
            <span className="avatar" aria-label="Recruiter">
              R
            </span>
          </div>
        )}
      </nav>
    </header>
  );
}
export function Wave({ active = false }: { active?: boolean }) {
  return (
    <div aria-hidden="true" className={"wave " + (active ? "playing" : "")}>
      {Array.from({ length: 72 }, (_, i) => (
        <i
          key={i}
          style={{
            height:
              4 +
              Math.round(
                85 *
                  Math.pow(Math.sin((Math.PI * i) / 72), 1.7) *
                  (0.25 +
                    0.75 * Math.abs(Math.cos(i * 0.21) * Math.sin(i * 0.88))),
              ) +
              "%",
            animationDelay: -(i % 11) * 0.093 + "s",
          }}
        />
      ))}
    </div>
  );
}
