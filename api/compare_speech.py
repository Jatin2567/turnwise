"""Opt-in Gnani comparison using synthetic speech only. Run with python -m api.compare_speech."""

import asyncio
import io
import json
import logging
import re
import wave
from array import array

from . import voice

FIRST = "I built a payment service in Python that stores each request in a database before sending the result to the client."
SECOND = "Then I added a queue so that a failed request could be retried safely."
PAUSE_MS = 1400
log = logging.getLogger("uvicorn.error")


def words(line):
    return re.findall(r"[a-z0-9]+", line.lower())


def edits(reference, actual):
    row = list(range(len(actual) + 1))
    for i, a in enumerate(reference, 1):
        following = [i]
        for j, b in enumerate(actual, 1):
            following.append(min(row[j] + 1, following[-1] + 1, row[j - 1] + (a != b)))
        row = following
    return row[-1]


async def clip(sentence, attenuation=1):
    with wave.open(io.BytesIO(await voice.speak(sentence))) as file:
        if (file.getnchannels(), file.getframerate(), file.getsampwidth()) != (
            1,
            16000,
            2,
        ):
            raise ValueError("Unexpected WAV")
        raw = file.readframes(file.getnframes())
        return array("h", (int(v / attenuation) for v in array("h", raw))).tobytes()


async def measure(model, pcm):
    results = []
    seen = set()
    async with asyncio.timeout(43), voice.connect(model=model) as speech:
        messages = await voice.ready_messages(speech)
        for start in range(0, len(pcm), 1024):
            await speech.send(pcm[start : start + 1024].ljust(1024, b"\0"))
            await asyncio.sleep(0.032)
        try:
            async with asyncio.timeout(6):
                async for raw in messages:
                    event = json.loads(raw)
                    if event.get("type") == "error":
                        raise ValueError("Provider rejected audio")
                    if (
                        event.get("type") == "transcript"
                        and event.get("is_final", True)
                        and voice.new_segment(event, seen)
                    ):
                        results.append(
                            (
                                event.get("segment_index", len(results) + 1),
                                event.get("text") or "",
                            )
                        )
        except TimeoutError:
            pass
    reference = words(FIRST + " " + SECOND)
    actual = words(" ".join(line for _, line in sorted(results)))
    return len(results), len(reference), len(actual), edits(reference, actual)


async def compare(metered=False):
    if not voice.key():
        raise ValueError("Set GNANI_API_KEY")
    if metered and not await voice.worker(
        voice.db.reserve, "speech", len(FIRST) + len(SECOND), 24000
    ):
        return
    first = await clip(FIRST)
    quiet = await clip(SECOND, 4)
    pcm = first + bytes(32 * PAUSE_MS) + quiet + bytes(64000)
    if len(pcm) > 32000 * 29:
        raise ValueError("Sample too long")
    for model in ("", "prisma-v3.0"):
        if metered and not await voice.worker(voice.db.reserve, "listen", 36, 3600):
            return
        try:
            measurements = await measure(model, pcm)
            log.info(
                "comparison model=%s first_ms=%d quiet_ms=%d pause_ms=%d segments=%d expected=%d heard=%d edits=%d",
                model or "default",
                len(first) // 32,
                len(quiet) // 32,
                PAUSE_MS,
                *measurements,
            )
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "comparison model=%s error=%s", model or "default", type(exc).__name__
            )


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    asyncio.run(compare())
