"""Server-only Gnani adapter. Audio is processed in memory and never written to disk."""

import asyncio
import base64
import hashlib
import hmac
import io
import json
import logging
import os
import re
import time
import wave
from array import array

import httpx
import websockets
from fastapi import WebSocket
from starlette.concurrency import run_in_threadpool as worker

from . import db
from .agent import BASE, GROQ_MODEL, MODEL, extract, provider

STT = "wss://api.vachana.ai/stt/v3/stream"
transport = "unverified"
status = {"prisma": "off", "timbre": "off", "evon": "off"}


def key():
    return os.getenv("GNANI_API_KEY", "").strip()


SAMPLE = "I built a voice assistant using Python and a database."
PROFILES = {"standard", "quiet", "noisy"}


def headers(session=None, profile="standard", *, model=None):
    # Shared across profiles. Only the browser's local interruption detector
    # uses the input profile. Send no rubric, keyword hints or custom VAD gates.
    if profile not in PROFILES:
        raise ValueError("Unknown microphone profile")
    config = {
        "x-api-key-id": key(),
        "language_code": "en-IN",
        "format": "transcribe",
        # Compatibility with the gateway configuration used in Charcha.
        "lang_code": "en-IN",
        "x-format": "transcribe",
        "x-sample-rate": "16000",
        "x-min-silence-ms": "600",
        "x-max-speech-s": "20",
        "x-idle-timeout-sec": "120",
    }
    if model is None:
        model = os.getenv("GNANI_STT_MODEL", "").strip()
    if model:
        if model not in ("prisma-v2.5", "prisma-v3.0"):
            raise ValueError("Unsupported speech model")
        config["model"] = model
    return config


def connect(session=None, profile="standard", *, model=None):
    return websockets.connect(
        STT,
        additional_headers=headers(session, profile, model=model),
        open_timeout=15,
        ping_interval=20,
        close_timeout=2,
    )


async def ready_messages(upstream):
    """A WebSocket opening is not the same as the STT service being ready."""
    messages = aiter(upstream)
    async with asyncio.timeout(5):
        message = json.loads(await anext(messages))
    if message.get("type") != "connected":
        raise ValueError("Unexpected speech handshake")
    config = message.get("config") or {}
    if (
        int(config.get("sample_rate", 16000)) != 16000
        or int(config.get("chunk_size", 512)) != 512
    ):
        raise ValueError("Unexpected speech configuration")
    return messages


def new_segment(message, seen):
    # Preserve a numeric index of zero and allow distinct untagged events.
    tags = {
        (name, str(message[name]))
        for name in ("segment_id", "segment_index")
        if message.get(name) not in (None, "")
    }
    duplicate = not seen.isdisjoint(tags)
    seen.update(tags)
    return not duplicate


async def speak(prompt):
    async with httpx.AsyncClient(timeout=7) as client:
        r = await client.post(
            BASE + "/api/v1/tts/inference",
            headers={"X-API-Key-ID": key()},
            json={
                "text": prompt,
                "voice": "Shivani",
                "model": "timbre-v3.0",
                "language": "en-IN",
                "audio_config": {"sample_rate": 16000, "container": "wav"},
            },
        )
        r.raise_for_status()
        if r.content[:4] != b"RIFF":
            raise ValueError("Missing WAV")
        return r.content


async def decode_events(lines):
    # A stream can split PCM samples between events. Keep any trailing byte.
    tail = b""
    async for line in lines:
        if not line.startswith("data:"):
            continue
        raw = line[5:].strip()
        if raw == "[DONE]":
            break
        if not raw:
            continue
        message = json.loads(raw)
        if message.get("error"):
            raise ValueError("Timbre rejected synthesis")
        if message.get("audio"):
            block = tail + base64.b64decode(message["audio"], validate=True)
            n = len(block) & ~1
            if n:
                yield block[:n]
            tail = block[n:]
        if message.get("is_final"):
            break
    if tail:
        raise ValueError("Incomplete PCM sample")


async def pcm_blocks(prompt):
    global transport
    started = False
    try:
        async with (
            httpx.AsyncClient(timeout=4) as client,
            client.stream(
                "POST",
                BASE + "/api/v1/tts/sse",
                headers={"X-API-Key-ID": key(), "Accept": "text/event-stream"},
                json={
                    "text": prompt,
                    "voice": "Shivani",
                    "model": "timbre-v3.0",
                    "language": "en-IN",
                    "audio_config": {"sample_rate": 16000, "container": "raw"},
                },
            ) as response,
        ):
            response.raise_for_status()
            async for block in decode_events(response.aiter_lines()):
                started = True
                yield block
        if started:
            transport = "sse"
            return
    except (httpx.HTTPError, ValueError, TypeError, AttributeError):
        if started:
            raise
    # Retry in WAV mode only before any audio was played and within the same daily ceiling.
    if not await worker(db.reserve, "speech", len(prompt), 24000):
        return
    wav = await speak(prompt)
    with wave.open(io.BytesIO(wav)) as f:
        if (f.getsampwidth(), f.getframerate(), f.getnchannels()) != (2, 16000, 1):
            raise ValueError("Unexpected audio format")
        audio = f.readframes(f.getnframes())
        if audio:
            transport = "wav_fallback"
            yield audio


def proof(s, answer):
    msg = json.dumps(
        [s["id"], len(s["turns"]), s.get("version"), answer], ensure_ascii=False
    ).encode()
    return hmac.new(s["seal"].encode(), msg, hashlib.sha256).hexdigest()


async def stream(
    ws: WebSocket, s, seconds, metered=False, *, profile="standard", check=False
):
    stats = {"frames": 0, "peak": 0, "segments": 0, "empty": 0, "gaps": 0}
    open_started = time.monotonic()
    async with connect(s, profile) as upstream:
        messages = await ready_messages(upstream)
        budget = seconds if check else seconds - (time.monotonic() - open_started)
        if budget <= 0:
            return
        await ws.send_json({"type": "connected"})

        async def upload():
            # Limit burst size at the transport and bound the total amount sent.
            started = time.monotonic()
            paid = min(10, seconds)
            next_frame = started
            previous = started
            for frame in range(int(seconds * 31.25)):
                chunk = await ws.receive_bytes()
                if len(chunk) != 1024:
                    break
                if (
                    metered
                    and max(time.monotonic() - started, (frame + 1) * 0.032) > paid
                ):
                    extra = min(10, seconds - paid)
                    if extra <= 0 or not await worker(
                        db.reserve, "listen", extra, 3600
                    ):
                        await ws.send_json({"type": "unavailable"})
                        break
                    paid += extra
                # A browser can deliver its initial audio or a network backlog all at once.
                # Restore real-time cadence at the provider edge without dropping syllables.
                delay = next_frame - time.monotonic()
                if delay > 0:
                    await asyncio.sleep(delay)
                stamp = time.monotonic()
                if frame and stamp - previous > 0.25:
                    stats["gaps"] += 1
                previous = stamp
                next_frame = max(next_frame + 0.032, stamp + 0.030)
                stats["frames"] += 1
                if frame % 3 == 0:
                    stats["peak"] = max(stats["peak"], max(map(abs, array("h", chunk))))
                await upstream.send(chunk)

        async def receive():
            # A later segment may finish decoding first. Keep speech-start order.
            order: dict[str, int] = {}
            phrases: dict[int, list[str]] = {}
            seen = set()
            total = 0
            async for raw in messages:
                m = json.loads(raw)
                kind = m.get("type")
                uid = m.get("utterance_id")
                if uid is not None and kind in (
                    "speech_start",
                    "processing",
                    "transcript",
                ):
                    order.setdefault(str(uid), len(order))
                if kind == "error":
                    raise ValueError("Speech service declined request")
                if kind in ("speech_start", "processing"):
                    event = {"type": kind}
                    if m.get("utterance_id") is not None:
                        event["utterance_id"] = str(m["utterance_id"])
                    await ws.send_json(event)
                if kind == "transcript" and m.get("is_final", True):
                    phrase = (m.get("text") or "").strip()
                    if not new_segment(m, seen):
                        continue
                    if not phrase:
                        stats["empty"] += 1
                        await ws.send_json(
                            {"type": "empty", "utterance_id": m.get("utterance_id")}
                        )
                        continue
                    if phrase:
                        stats["segments"] += 1
                        total += len(phrase) + (1 if total else 0)
                        if total > 4500:
                            await ws.send_json({"type": "too_long"})
                            return
                        index = order[str(uid)] if uid is not None else len(order)
                        if uid is None:
                            order[f"untracked-{index}"] = index
                        phrases.setdefault(index, []).append(phrase)
                        transcript = " ".join(
                            part for n in sorted(phrases) for part in phrases[n]
                        )
                        await ws.send_json(
                            {
                                "type": "transcript",
                                "text": transcript,
                                "signature": "" if check else proof(s, transcript),
                                "utterance_id": m.get("utterance_id"),
                                "ms": m.get("latency"),
                            }
                        )

        jobs = [asyncio.create_task(task()) for task in (upload, receive)]
        try:
            done, _ = await asyncio.wait(
                jobs, timeout=budget, return_when=asyncio.FIRST_COMPLETED
            )
            for task in done:
                task.result()
        finally:
            for job in jobs:
                job.cancel()
            await asyncio.gather(*jobs, return_exceptions=True)
            # Audio and transcribed words never enter application logs.
            logging.getLogger("uvicorn.error").info(
                "capture kind=%s profile=%s frames=%d peak_pct=%d segments=%d empty=%d gaps=%d",
                "test" if check else "interview",
                profile,
                stats["frames"],
                round(stats["peak"] * 100 / 32768),
                stats["segments"],
                stats["empty"],
                stats["gaps"],
            )


async def probe():
    """A bounded synthetic loopback once on boot, never on a public health request."""
    if not key():
        return
    status.pop("evon", None)
    status[provider()] = "checking"
    status.update(dict.fromkeys(status, "checking"))
    try:
        pcm = b"".join(
            [
                block
                async for block in pcm_blocks(
                    "Our database stores each payment exactly once."
                )
            ]
        )
        if len(pcm) < 1024:
            raise ValueError("Missing speech")
        status["timbre"] = "ok"
        pcm += bytes(48000)
        async with asyncio.timeout(28), connect() as upstream:
            messages = await ready_messages(upstream)
            for i in range(0, len(pcm), 1024):
                await upstream.send(pcm[i : i + 1024].ljust(1024, b"\0"))
                await asyncio.sleep(0.032)
            async for raw in messages:
                msg = json.loads(raw)
                if msg.get("type") == "error":
                    break
                if (
                    msg.get("type") == "transcript"
                    and len(
                        {"database", "stores", "payment", "exactly", "once"}
                        & set(re.findall(r"[a-z]+", (msg.get("text") or "").lower()))
                    )
                    >= 3
                ):
                    status["prisma"] = "ok"
                    break
    except Exception as exc:  # noqa: BLE001 - a failed probe must not stop maintenance
        logging.getLogger(__name__).warning(
            "voice_probe_failed type=%s", type(exc).__name__
        )
    for name in ("prisma", "timbre"):
        if status[name] == "checking":
            status[name] = "unverified"
    finding = await extract(
        {
            "criterion": {"name": "Retry safety"},
            "question": "How do you prevent duplicates?",
            "prior": "",
            "answer": "I use a unique request key in a transaction and test two concurrent requests.",
        },
        key(),
    )
    status[provider()] = (
        "ok" if finding["source"] in (MODEL, GROQ_MODEL) else "unverified"
    )

    # One deployment only. Never compare candidate recordings.
    if os.getenv("RENDER") and await worker(db.reserve, "speech-compare-release", 1, 1):
        from .compare_speech import compare

        try:
            await compare(metered=True)
        except Exception as exc:  # noqa: BLE001
            logging.getLogger("uvicorn.error").warning(
                "comparison model=setup error=%s", type(exc).__name__
            )
