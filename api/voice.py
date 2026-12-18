"""Server-only Gnani adapter. Audio is processed in memory and never written to disk."""

import asyncio
import base64
import hashlib
import hmac
import io
import json
import logging
import os
import time
import wave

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


def headers():
    return {
        "x-api-key-id": key(),
        "model": "prisma-v3.0",
        "language_code": "en-IN",
        "x-sample-rate": "16000",
        "x-min-silence-ms": "580",
        "format": "transcribe",
    }


def connect():
    return websockets.connect(
        STT, additional_headers=headers(), open_timeout=6, close_timeout=1
    )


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


async def stream(ws: WebSocket, s, seconds, metered=False):
    async with connect() as upstream:

        async def upload():
            # Limit burst size at the transport and bound the total amount sent.
            started = time.monotonic()
            paid = min(10, seconds)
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
                await upstream.send(chunk)

        async def receive():
            transcript = ""
            seen = set()
            async for raw in upstream:
                m = json.loads(raw)
                kind = m.get("type")
                if kind == "error":
                    raise ValueError("Speech service declined request")
                if kind in ("speech_start", "processing", "connected"):
                    await ws.send_json({"type": kind})
                if kind == "transcript" and m.get("is_final", True):
                    phrase = m.get("text", "").strip()
                    ident = m.get("segment_id")
                    if ident and ident in seen:
                        continue
                    if ident:
                        seen.add(ident)
                    if phrase:
                        transcript = (transcript + " " + phrase).strip()
                        if len(transcript) > 4500:
                            await ws.send_json({"type": "too_long"})
                            return
                        await ws.send_json(
                            {
                                "type": "transcript",
                                "text": transcript,
                                "signature": proof(s, transcript),
                                "ms": m.get("latency"),
                            }
                        )

        jobs = [asyncio.create_task(task()) for task in (upload, receive)]
        try:
            done, _ = await asyncio.wait(
                jobs, timeout=seconds, return_when=asyncio.FIRST_COMPLETED
            )
            for task in done:
                task.result()
        finally:
            for job in jobs:
                job.cancel()
            await asyncio.gather(*jobs, return_exceptions=True)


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
        async with asyncio.timeout(14), connect() as upstream:
            for i in range(0, len(pcm), 1024):
                await upstream.send(pcm[i : i + 1024].ljust(1024, b"\0"))
                await asyncio.sleep(0.032)
            async for raw in upstream:
                msg = json.loads(raw)
                if msg.get("type") == "error":
                    break
                if msg.get("type") == "transcript" and msg.get("text"):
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
