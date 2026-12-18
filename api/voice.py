"""Server-only Gnani adapter. Audio is processed in memory and never written to disk."""

import asyncio
import hashlib
import hmac
import io
import json
import os
import wave

import httpx
import websockets
from fastapi import WebSocket

from .agent import BASE, MODEL, GROQ_MODEL, extract, provider

STT = "wss://api.vachana.ai/stt/v3/stream"
status = {"prisma": "off", "timbre": "off", "evon": "off"}


def key():
    return os.getenv("GNANI_API_KEY", "").strip()


def headers():
    return {
        "x-api-key-id": key(),
        "model": "prisma-v3.0",
        "language_code": "en-IN",
        "x-sample-rate": "16000",
        "x-min-silence-ms": "850",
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


def proof(s, answer):
    msg = json.dumps([s["id"], len(s["turns"]), answer], ensure_ascii=False).encode()
    return hmac.new(s["seal"].encode(), msg, hashlib.sha256).hexdigest()


async def stream(ws: WebSocket, s, seconds):
    async with connect() as upstream:

        async def upload():
            # Limit burst size at the transport and bound the total amount sent.
            for _ in range(int(seconds * 32) + 20):
                chunk = await ws.receive_bytes()
                if len(chunk) != 1024:
                    break
                await upstream.send(chunk)

        async def receive():
            async for raw in upstream:
                m = json.loads(raw)
                kind = m.get("type")
                if kind == "error":
                    raise ValueError("Speech service declined request")
                if kind in ("speech_start", "processing", "connected"):
                    await ws.send_json({"type": kind})
                if kind == "transcript" and m.get("is_final", True):
                    phrase = m.get("text", "").strip()
                    if phrase:
                        await ws.send_json(
                            {
                                "type": "transcript",
                                "text": phrase,
                                "signature": proof(s, phrase),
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
        audio = await speak("Our database stores each payment exactly once.")
        status["timbre"] = "ok"
        with wave.open(io.BytesIO(audio)) as f:
            pcm = f.readframes(f.getnframes()) + bytes(48000)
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
    except Exception:
        pass
    for name in ("prisma", "timbre"):
        if status[name] == "checking":
            status[name] = "unverified"
    finding = await extract(
        dict(
            criterion={"name": "Retry safety"},
            question="How do you prevent duplicates?",
            prior="",
            answer="I use a unique request key in a transaction and test two concurrent requests.",
        ),
        key(),
    )
    status[provider()] = (
        "ok" if finding["source"] in (MODEL, GROQ_MODEL) else "unverified"
    )
