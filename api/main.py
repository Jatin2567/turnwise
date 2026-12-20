import asyncio
import hashlib
import hmac
import logging
import os
import secrets
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Literal

from dotenv import load_dotenv
from fastapi import (
    BackgroundTasks,
    Depends,
    FastAPI,
    Header,
    HTTPException,
    Request,
    Response,
    WebSocket,
)
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool as worker

from . import agent, db, dialogue, planning, voice

load_dotenv()
now = lambda: int(time.time())


async def maintenance():
    await voice.probe()
    while True:
        await asyncio.sleep(3600)
        await worker(db.prune)


@asynccontextmanager
async def lifespan(app):
    if os.getenv("RENDER") and not agent.graph:
        raise RuntimeError("LangGraph missing")
    await worker(db.init)
    task = asyncio.create_task(maintenance())
    yield
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)


log = logging.getLogger(__name__)
app = FastAPI(title="Turnwise", lifespan=lifespan, docs_url=None, redoc_url=None)
hits = defaultdict(deque)


def limit(bucket, count, window=60):
    t = time.monotonic()
    q = hits[bucket]
    while q and q[0] < t - window:
        q.popleft()
    if len(q) >= count:
        raise HTTPException(429, "Demo limit reached. Please try again later.")
    q.append(t)


@app.middleware("http")
async def guard(request: Request, call_next):
    if request.url.path.startswith("/api/"):
        if int(request.headers.get("content-length") or 0) > 32768:
            return Response(status_code=413)
        if (
            request.method != "GET"
            and request.headers.get("sec-fetch-site") == "cross-site"
        ):
            return Response(status_code=403)
    response = await call_next(request)
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(self)"
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    elif not request.url.path.startswith("/_next/static/"):
        # Revalidate HTML and the unversioned worklet after each release.
        # Hashed Next.js chunks remain cacheable.
        response.headers["Cache-Control"] = "no-cache"
    return response


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def workspace(authorization: str = Header(default="")):
    if not authorization.startswith("Bearer ") or not 39 <= len(authorization) <= 140:
        raise HTTPException(401, "Private workspace required.")
    return digest(authorization[7:])


workspace_auth = Depends(workspace)


class Clean(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")


class Setup(Clean):
    role: str = Field(min_length=2, max_length=85)
    minutes: int = Field(ge=2, le=12)
    criteria: list[planning.Topic] = Field(min_length=1, max_length=5)
    adaptive: bool = False
    level: Literal["Entry", "Mid", "Senior"] = "Mid"


class Entry(Clean):
    invite: str = Field(min_length=32, max_length=100)
    device: str = Field(min_length=32, max_length=100)
    alias: str = Field(min_length=1, max_length=60)
    consent: Literal[True]


class Reply(Clean):
    seq: int = Field(ge=0, le=15)
    revision: int | None = Field(default=None, ge=1)
    response_ms: int | None = Field(default=None, ge=0, le=120000)
    interruption_ms: int | None = Field(default=None, ge=0, le=120000)
    uid: str = Field(min_length=8, max_length=100)
    answer: str = Field(min_length=1, max_length=4500)
    method: Literal["keyboard", "browser", "gnani"]
    signature: str = Field(default="", max_length=80)
    recognition_ms: int | None = Field(default=None, ge=0, le=120000)
    playback_ms: int | None = Field(default=None, ge=0, le=120000)
    interruptions: int = Field(default=0, ge=0, le=100)
    reconnects: int = Field(default=0, ge=0, le=100)


class Review(Clean):
    decision: Literal["Advance", "Reject", "Revisit"]
    reason: str = Field(min_length=5, max_length=1200)


def ended(s):
    return bool(s["start"] and (s["end"] or s["deadline"] <= now()))


def phase(s):
    return "Completed" if ended(s) else "In progress" if s["start"] else "Invited"


audit_slots = asyncio.Semaphore(3)


async def audit_turn(s, index):
    """Check the committed answer separately from the path that plays the next question."""
    uid = s["turns"][index]["uid"]
    async with audit_slots:
        lease = now()
        if not await worker(db.claim, s["id"], uid, lease):
            return
        try:
            if not voice.key() or not await worker(db.reserve, "model", 1, 180):
                result = {
                    "status": "unavailable",
                    "reason": "Review manually. The model budget is unavailable.",
                }
            else:
                result = await agent.crosscheck(s, index, voice.key())
        except Exception as exc:  # noqa: BLE001 - fail closed on provider errors
            log.warning("verification_unavailable type=%s", type(exc).__name__)
            result = {
                "status": "unavailable",
                "reason": "The second check could not complete. Review manually.",
            }
        await worker(db.checked, s["id"], uid, lease, result)


def report(s, checks=None, tasks=None):
    from copy import deepcopy

    original = s
    s = deepcopy(s)
    for i, t in enumerate(s["turns"]):
        f = t["finding"]
        if not t.get("requires_check"):
            continue
        audit = (checks or {}).get((s["id"], t["uid"]))
        if audit is None:
            audit = {
                "status": "pending",
                "reason": "A second evidence check is in progress.",
            }
            if tasks is not None:
                tasks.add_task(audit_turn, original, i)
        t["audit"] = audit
        if audit["status"] != "confirmed":
            t["finding"] = {
                **agent.manual(audit["reason"]),
                "quote": f["quote"],
                "source": "Manual review",
            }
    return {
        **{k: v for k, v in s.items() if k not in ("device", "seal", "invite")},
        "phase": phase(s),
        "invite": s["invite"] if not s["start"] else "",
    }


def view(s):
    done = ended(s)
    return {
        "role": s["role"],
        "minutes": s["minutes"],
        "count": len(s["criteria"]),
        "index": s["index"],
        "seq": len(s["turns"]),
        "revision": s["version"],
        "topic": s["criteria"][s["index"]]["name"],
        "adaptive": s.get("adaptive", False),
        "prompt": "" if done else s["prompt"],
        "followup": s["followup"],
        "phase": phase(s),
        "remaining": max(0, s["deadline"] - now()),
        "last": s["turns"][-1]["uid"] if s["turns"] else None,
        "gnani": bool(voice.key()),
        "alias": s["alias"],
        "history": [
            {"question": t["question"], "answer": t["answer"]} for t in s["turns"]
        ],
    }


def authorized(sid, device, live=False):
    s = db.fetch(sid)
    if not s["start"] or not hmac.compare_digest(s["device"], device):
        raise HTTPException(403, "This interview belongs to another browser.")
    if live and ended(s):
        raise HTTPException(410, "Interview complete.")
    return s


@app.get("/api/health")
def health():
    with db.transaction() as sql:
        sql("SELECT 1")
    return {
        "database": "PostgreSQL" if db.postgres() else "SQLite rehearsal",
        "agent": "LangGraph" if agent.graph else "Local rehearsal",
        "gnani": bool(voice.key()),
        "checks": voice.status,
        "last_timbre_transport": voice.transport,
        "policy": agent.VERSION,
    }


@app.post("/api/plan")
async def plan(item: planning.Brief, owner=workspace_auth):
    limit("plan:" + owner, 6)
    if (
        dialogue.unsafe(item.role)
        or dialogue.unsafe(" ".join(item.description.split()))
        or agent.CONTROL.search(item.description)
    ):
        raise HTTPException(
            422,
            "Use a role and job responsibilities only. Remove contact details, links and instructions to the interviewer.",
        )

    async def reserve_plan():
        return await worker(db.reserve, "model", 1, 180)

    key = voice.key()
    if key and not await reserve_plan():
        key = ""
    return await planning.generate(item, key, reserve_plan)


@app.post("/api/screens")
def create(item: Setup, owner=workspace_auth):
    limit("create", 40)
    if len(item.criteria) > item.minutes + 1:
        raise HTTPException(
            422, "Give each topic at least 30 seconds plus an opening buffer."
        )
    s = {
        **item.model_dump(),
        "id": secrets.token_urlsafe(16),
        "invite": secrets.token_urlsafe(32),
        "seal": secrets.token_urlsafe(32),
        "device": "",
        "created": now(),
        "version": 1,
        "start": 0,
        "deadline": 0,
        "end": 0,
        "index": 0,
        "followup": False,
        "alias": "",
        "turns": [],
        "reviews": [],
        "prompt": dialogue.opening(item.criteria[0].question)
        if item.adaptive
        else item.criteria[0].question,
        "policy": agent.VERSION,
    }
    db.insert(s, owner)
    return report(s)


@app.get("/api/screens")
def screens(tasks: BackgroundTasks, owner=workspace_auth):
    snapshots = db.recent(owner)
    audits = db.checks(owner)
    return [report(s, audits, tasks) for s in snapshots]


@app.get("/api/capacity")
def capacity(owner=workspace_auth):
    used = db.usage()
    return {
        name: max(0, cap - used.get(name, 0))
        for name, cap in {"listen": 3600, "speech": 24000, "model": 180}.items()
    }


@app.delete("/api/screens/{sid}")
def remove(sid: str, owner=workspace_auth):
    db.delete(sid, owner)
    return {"deleted": True}


@app.post("/api/screens/{sid}/review")
def decide(sid: str, item: Review, owner=workspace_auth):
    s = db.fetch(sid, owner)
    if not ended(s) or len(s["reviews"]) >= 20:
        raise HTTPException(409, "Review unavailable.")
    audits = db.checks(owner)
    if any(
        t.get("requires_check") and (sid, t["uid"]) not in audits for t in s["turns"]
    ):
        raise HTTPException(
            409, "Evidence is still being checked. Refresh the report before deciding."
        )
    s["reviews"].append({**item.model_dump(), "time": now()})
    db.save(s)
    return report(s, db.checks(owner))


@app.get("/api/room/{sid}/preview")
def preview(sid: str, x_invite: str = Header()):
    s = db.fetch(sid)
    if not secrets.compare_digest(digest(s["invite"]), digest(x_invite)):
        raise HTTPException(404, "Check your interview link.")
    return {
        "role": s["role"],
        "minutes": s["minutes"],
        "count": len(s["criteria"]),
        "gnani": bool(voice.key()),
        "started": bool(s["start"]),
        "adaptive": s.get("adaptive", False),
        "topics": [t["name"] for t in s["criteria"]],
        "evaluator": "Groq" if agent.provider() == "groq" else "Gnani Evon",
    }


@app.post("/api/room/{sid}/start")
def start(sid: str, entry: Entry):
    s = db.fetch(sid)
    if not secrets.compare_digest(digest(s["invite"]), digest(entry.invite)):
        raise HTTPException(403, "Invalid invitation.")
    if s["start"]:
        return view(authorized(sid, digest(entry.device)))
    s.update(
        start=now(),
        deadline=now() + s["minutes"] * 60,
        alias=entry.alias,
        device=digest(entry.device),
        consent="AI voice and transcript v1",
    )
    db.save(s)
    return view(s)


@app.get("/api/room/{sid}")
def resume(sid: str, device=workspace_auth):
    return view(authorized(sid, device))


@app.post("/api/room/{sid}/reply")
async def reply(sid: str, item: Reply, tasks: BackgroundTasks, device=workspace_auth):
    s = await worker(authorized, sid, device)
    if ended(s) or any(t["uid"] == item.uid for t in s["turns"]):
        return view(s)
    if item.seq != len(s["turns"]) or (
        item.revision is not None and item.revision != s["version"]
    ):
        raise HTTPException(409, "This answer is for an earlier question.")
    if item.method == "gnani" and not secrets.compare_digest(
        voice.proof(s, item.answer).encode(), item.signature.encode()
    ):
        raise HTTPException(422, "Unverified voice segment. Please repeat or use text.")
    if item.method != "keyboard" and dialogue.echo(item.answer, s["prompt"]):
        return {**view(s), "repair": "echo"}
    cmd = agent.command(item.answer)
    if cmd:
        if cmd == "clarify" and not s.get("base_prompt"):
            key = voice.key() if s.get("adaptive") else ""
            if key and not await worker(db.reserve, "model", 1, 180):
                key = ""
            rephrased = await agent.rephrase(s, key)
            s["base_prompt"] = s["prompt"]
            s["prompt"] = rephrased
            await worker(db.save, s)
        return {**view(s), "repeat": cmd == "repeat", "repair": cmd}
    idx = s["index"]
    received = now()
    remaining = s["deadline"] - received
    begin = time.monotonic()
    state = {
        "role": s["role"],
        "level": s.get("level", "Mid"),
        "minutes": s["minutes"],
        "adaptive": s.get("adaptive", False),
        "depth": sum(t["topic"] == idx for t in s["turns"]),
        "next_criterion": s["criteria"][idx + 1]
        if idx + 1 < len(s["criteria"])
        else None,
        "criterion": s["criteria"][idx],
        "question": s["prompt"],
        "answer": item.answer,
        "prior": s["turns"][-1]["answer"] if s["followup"] else "",
        "project": s.get("project", ""),
        "memory": [
            row
            for row in dialogue.history(s)
            if not agent.CONTROL.search(row["answer"])
        ],
        "seconds": remaining,
        "left": len(s["criteria"]) - idx - 1,
        "followup": s["followup"],
    }
    key = voice.key()
    if agent.SKIP.fullmatch(item.answer) or agent.CONTROL.search(item.answer):
        key = ""
    if key and not await worker(db.reserve, "model", 1, 180):
        key = ""
    result = await agent.run(state, key)
    elapsed = round(1000 * (time.monotonic() - begin))
    t = {
        **item.model_dump(exclude={"signature"}),
        "at": received - s["start"],
        "skipped": bool(agent.SKIP.fullmatch(item.answer)),
        "topic": idx,
        "question": s["prompt"],
        "followup": s["followup"],
        "agent_ms": elapsed,
        "finding": {
            k: v for k, v in result["finding"].items() if not k.startswith("_")
        },
        "requires_check": result["finding"]["level"] != "unreviewed",
        "route": result["reasoning"],
    }
    if result["finding"].get("_project"):
        s["project"] = result["finding"]["_project"]
    s.pop("base_prompt", None)
    s["turns"].append(t)
    if result["action"] == "probe" and s["deadline"] - now() >= 20 + 30 * state["left"]:
        s.update(followup=True, prompt=result["next_question"])
    elif idx + 1 < len(s["criteria"]) and s["deadline"] - now() >= 12:
        if result["action"] == "probe":
            t["route"] = "Time reserved for remaining topics"
        topic = s["criteria"][idx + 1]
        prompt = topic["question"]
        if state["adaptive"]:
            prompt = dialogue.bridge(topic)
            if result["action"] == "advance" and result.get("next_question"):
                prompt = result["next_question"]
                t["route"] += " · Continue with the candidate's example"
        s.update(index=idx + 1, followup=False, prompt=prompt)
    else:
        s["end"] = min(now(), s["deadline"])
    await worker(db.save, s)
    if t["requires_check"]:
        tasks.add_task(audit_turn, s, len(s["turns"]) - 1)
    return view(s)


@app.post("/api/room/{sid}/end")
def finish(sid: str, device=workspace_auth):
    s = authorized(sid, device)
    if not ended(s):
        s["end"] = now()
        db.save(s)
    return view(s)


@app.get("/api/room/{sid}/audio")
async def audio(
    sid: str,
    seq: int,
    streaming: bool = False,
    revision: int | None = None,
    device=workspace_auth,
):
    s = await worker(authorized, sid, device, True)
    if (
        not voice.key()
        or seq != len(s["turns"])
        or (revision is not None and revision != s["version"])
    ):
        raise HTTPException(409, "No speech available")
    limit("tts:" + sid, 6)
    prompt = s["prompt"]
    if not await worker(db.reserve, "speech", len(prompt), 24000):
        raise HTTPException(429, "Speech quota reached")
    try:
        if streaming:
            return StreamingResponse(
                voice.pcm_blocks(prompt),
                media_type="application/octet-stream",
                headers={"X-Accel-Buffering": "no"},
            )
        return Response(await voice.speak(prompt), media_type="audio/wav")
    except Exception as exc:  # noqa: BLE001 - sanitize upstream failures
        log.warning("speech_unavailable type=%s", type(exc).__name__)
        raise HTTPException(503, "Timbre unavailable") from None


def check_access(sid, invite, device_digest):
    session = db.fetch(sid)
    if not secrets.compare_digest(digest(session["invite"]), digest(invite)):
        raise HTTPException(403, "Invalid invitation.")
    if session["start"] and (
        ended(session) or not hmac.compare_digest(session["device"], device_digest)
    ):
        raise HTTPException(403, "Speech check unavailable.")
    return session


@app.post("/api/room/{sid}/sample")
async def sample(sid: str, x_invite: str = Header(), device=workspace_auth):
    await worker(check_access, sid, x_invite, device)
    limit("sample:" + sid, 3, 300)
    if not voice.key() or not await worker(
        db.reserve, "speech", len(voice.SAMPLE), 24000
    ):
        raise HTTPException(429, "Speech budget unavailable.")
    try:
        return Response(await voice.speak(voice.SAMPLE), media_type="audio/wav")
    except Exception as exc:  # noqa: BLE001 - sanitize provider errors
        log.warning("sample_unavailable type=%s", type(exc).__name__)
        raise HTTPException(503, "Sample audio unavailable.") from None


@app.websocket("/api/listen/{sid}")
async def listen(ws: WebSocket, sid: str):
    await ws.accept()
    try:
        auth = await asyncio.wait_for(ws.receive_json(), 5)
        profile = auth.get("profile", "standard")
        if profile not in voice.PROFILES or not voice.key():
            raise ValueError
        if auth.get("check") is True:
            if auth.get("consent") is not True:
                raise ValueError
            s = await worker(check_access, sid, auth["invite"], digest(auth["device"]))
            limit("check:" + sid, 5, 300)
            if not await worker(db.reserve, "listen", 10, 3600):
                await ws.send_json({"type": "quota"})
                return
            await voice.stream(ws, s, 14, metered=True, profile=profile, check=True)
            return
        s = await worker(authorized, sid, digest(auth["device"]), True)
        if (
            not voice.key()
            or auth["seq"] != len(s["turns"])
            or auth.get("revision", s["version"]) != s["version"]
        ):
            raise ValueError
        limit("stt:" + sid, 15)
        seconds = s["deadline"] - now()
        if seconds <= 0 or not await worker(
            db.reserve, "listen", min(seconds, 10), 3600
        ):
            await ws.send_json({"type": "quota"})
            return
        await voice.stream(ws, s, seconds, metered=True, profile=profile)
    except Exception as exc:  # noqa: BLE001 - sanitize failures before closing the socket
        if type(exc).__name__ != "WebSocketDisconnect":
            log.warning("listener_closed type=%s", type(exc).__name__)
        with suppress(Exception):
            await ws.send_json({"type": "unavailable"})
    finally:
        with suppress(Exception):
            await ws.close()


static = Path(__file__).resolve().parent.parent / "web" / "out"
if static.is_dir():
    app.mount("/", StaticFiles(directory=static, html=True), name="web")
