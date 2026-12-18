"""Run from the repository root with python -m tests.load_rehearsal.
Isolated SQLite and in-process ASGI only. No sockets, model calls or provider credits."""

import asyncio
import os
import statistics
import tempfile
import time
from unittest.mock import patch

import httpx

from api import db
from api.main import app, digest


async def run(count=100):
    with (
        tempfile.TemporaryDirectory() as tmp,
        patch.dict(
            os.environ,
            LOCAL_DB=tmp + "/load.sqlite",
            DATABASE_URL="",
            GNANI_API_KEY="",
            GROQ_API_KEY="",
            RENDER="",
            REQUIRE_POSTGRES="",
        ),
    ):
        db.init()
        start = int(time.time())
        for i in range(count):
            db.insert(
                {
                    "id": str(i),
                    "alias": "fixture",
                    "role": "Demo",
                    "start": start,
                    "deadline": start + 300,
                    "created": start,
                    "end": 0,
                    "minutes": 5,
                    "index": 0,
                    "version": 1,
                    "device": digest(str(i).zfill(40)),
                    "criteria": [
                        {
                            "name": "Transactions",
                            "question": "How do you prevent duplicate payments?",
                            "probe": "Describe a failure.",
                            "rubric": "Atomicity",
                        }
                    ],
                    "turns": [],
                    "followup": False,
                    "prompt": "How do you prevent duplicate payments?",
                },
                "owner",
            )
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://local.test"
        ) as http:

            async def session(i):
                url = "/api/room/" + str(i)
                h = {"Authorization": "Bearer " + str(i).zfill(40)}
                payload = {
                    "method": "keyboard",
                    "seq": 0,
                    "uid": "answer-" + str(i).zfill(4),
                    "answer": "I would use Redis.",
                }
                t = time.monotonic()
                initial = await http.post(url + "/reply", json=payload, headers=h)
                elapsed = (time.monotonic() - t) * 1000
                retry = await http.post(url + "/reply", json=payload, headers=h)
                resume = await http.get(url, headers=h)
                for resp in (initial, retry, resume):
                    resp.raise_for_status()
                    state = resp.json()
                    assert (
                        state["seq"] == 1
                        and state["followup"]
                        and state["last"] == payload["uid"]
                    )
                return elapsed

            begin = time.monotonic()
            values = sorted(await asyncio.gather(*(session(i) for i in range(count))))
            print(
                f"{count} concurrent sessions, {3 * count} requests, {time.monotonic() - begin:.2f}s elapsed"
            )
            print(
                f"First reply p50 {statistics.median(values):.0f} ms, p95 {values[int(0.95 * count) - 1]:.0f} ms. All retries preserved one answer."
            )


if __name__ == "__main__":
    asyncio.run(run())
