"""Regression coverage for the microphone path. No live credentials or real audio."""

import asyncio
import json
import os
import tempfile
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from api import db, dialogue, voice
from api.main import app
from tests.test_interview import SETUP, candidate, owner


class Capture(unittest.IsolatedAsyncioTestCase):
    def test_profiles_and_headers(self):
        with patch.dict(os.environ, GNANI_STT_MODEL=""):
            for name in voice.PROFILES:
                config = voice.headers(
                    {"role": "FastAPI Redis", "alias": "Secret"}, name
                )
                self.assertEqual(config["language_code"], "en-IN")
                self.assertEqual(config["lang_code"], config["language_code"])
                self.assertEqual(config["format"], "transcribe")
                self.assertEqual(config["x-format"], config["format"])
                self.assertEqual(config["x-min-silence-ms"], "600")
                self.assertEqual(config["x-max-speech-s"], "20")
                for key in (
                    "topic",
                    "keyterms",
                    "model",
                    "x-min-speech-ms",
                    "x-vad-threshold",
                    "x-min-energy-threshold",
                ):
                    self.assertNotIn(key, config)
                self.assertNotIn("Secret", str(config))
            self.assertEqual(voice.headers(model="prisma-v3.0")["model"], "prisma-v3.0")
        with patch.object(voice.websockets, "connect") as opened:
            voice.connect()
            self.assertEqual(opened.call_args.kwargs["open_timeout"], 15)
            self.assertEqual(opened.call_args.kwargs["ping_interval"], 20)

    async def test_no_audio_before_ready_and_invalid_config_rejected(self):
        class Client:
            async def receive_bytes(self):
                raise AssertionError("premature mic read")

            async def send_json(self, _event):
                raise AssertionError("unexpected notification")

        class Provider:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                pass

            async def __aiter__(self):
                await asyncio.sleep(0.01)
                yield json.dumps(self.first)

        for hello in [
            {"type": "error"},
            {"type": "speech_start"},
            {"type": "connected", "config": {"chunk_size": 256}},
        ]:
            provider = Provider()
            provider.first = hello
            with (
                patch.object(voice, "connect", return_value=provider),
                self.assertRaises(ValueError),
            ):
                await voice.stream(Client(), {}, 1)

    def test_dedup_including_missing_id_and_zero_index(self):
        seen = set()
        self.assertTrue(voice.new_segment({"segment_index": 0}, seen))
        self.assertFalse(voice.new_segment({"segment_index": 0}, seen))
        self.assertTrue(
            voice.new_segment({"segment_id": "a", "segment_index": 1}, seen)
        )
        self.assertFalse(voice.new_segment({"segment_id": "a"}, seen))
        self.assertFalse(
            voice.new_segment({"segment_id": "", "segment_index": 1}, seen)
        )
        self.assertTrue(voice.new_segment({}, seen))
        self.assertTrue(voice.new_segment({}, seen))

    def test_echo_allows_short_shared_phrases(self):
        self.assertFalse(
            dialogue.echo(
                "the database in my application",
                "How did you test the database in my application for durability and consistency?",
            )
        )

    async def test_caption_order_uses_onset_not_delivery_time(self):
        self.assertEqual(voice.headers()["x-max-speech-s"], "20")
        events = []

        class Client:
            async def receive_bytes(self):
                await asyncio.sleep(10)

            async def send_json(self, event):
                events.append(event)

        class Provider:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                pass

            async def __aiter__(self):
                yield json.dumps({"type": "connected"})
                for uid in ("first", "second"):
                    yield json.dumps({"type": "speech_start", "utterance_id": uid})
                yield json.dumps(
                    {
                        "type": "transcript",
                        "utterance_id": "first",
                        "segment_id": "first",
                        "is_final": False,
                        "text": "tentative",
                    }
                )
                for uid in ("second", "first"):
                    yield json.dumps(
                        {
                            "type": "transcript",
                            "utterance_id": uid,
                            "text": uid,
                            "segment_id": uid,
                        }
                    )

        session = {"id": "test", "turns": [], "seal": "fake"}
        with patch.object(voice, "connect", return_value=Provider()):
            await voice.stream(Client(), session, 1)
        self.assertIn({"type": "preview", "text": "tentative"}, events)
        self.assertEqual(events[-1]["text"], "first second")
        self.assertEqual(events[-1]["signature"], voice.proof(session, "first second"))

    async def test_backlog_relay_and_unsigned_check(self):
        frames = []
        events = []
        ready = asyncio.Event()

        class Client:
            async def receive_bytes(self):
                return bytes(1024)

            async def send_json(self, data):
                events.append(data)

        class Provider:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                pass

            async def send(self, frame):
                frames.append(time.monotonic())
                if len(frames) >= 4:
                    ready.set()

            async def __aiter__(self):
                yield json.dumps(
                    {
                        "type": "connected",
                        "config": {"sample_rate": 16000, "chunk_size": 512},
                    }
                )
                await ready.wait()
                yield json.dumps({"type": "speech_start", "utterance_id": "a"})
                for message in [
                    ("a", 0, "first"),
                    ("a", 0, "first"),
                    ("b", 1, ""),
                    ("c", 2, "last"),
                ]:
                    uid, segment, words = message
                    yield json.dumps(
                        {
                            "type": "transcript",
                            "text": words,
                            "segment_id": segment,
                            "utterance_id": uid,
                        }
                    )

        with (
            patch.object(voice, "connect", return_value=Provider()),
            self.assertLogs("uvicorn.error", level="INFO") as records,
        ):
            await voice.stream(Client(), {}, 1, check=True)
        self.assertGreater(frames[3] - frames[0], 0.078)
        self.assertEqual(
            [m["type"] for m in events],
            ["connected", "speech_start", "transcript", "empty", "transcript"],
        )
        self.assertEqual(events[1]["utterance_id"], "a")
        self.assertEqual(events[-1]["text"], "first last")
        self.assertEqual(events[-1]["signature"], "")
        self.assertNotIn("first", str(records.output))
        self.assertIn("segments=2 empty=1", str(records.output))


class CheckAccess(unittest.TestCase):
    def test_consent_device_and_no_mutation(self):
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.dict(
                os.environ,
                LOCAL_DB=folder + "/test.db",
                DATABASE_URL="",
                GNANI_API_KEY="",
                RENDER="",
                REQUIRE_POSTGRES="",
            ),
            TestClient(app) as client,
        ):
            screen = client.post("/api/screens", headers=owner, json=SETUP).json()
            sid = screen["id"]
            path = "/api/room/" + sid
            ws_path = "/api/listen/" + sid
            initial = db.fetch(sid)
            auth = {
                "check": True,
                "invite": screen["invite"],
                "device": "C" * 40,
                "profile": "quiet",
                "consent": True,
            }

            async def recognize(ws, session, seconds, **kwargs):
                self.assertTrue(kwargs["check"])
                self.assertEqual(seconds, 14)
                self.assertEqual(kwargs["profile"], "quiet")
                await ws.send_json({"type": "connected"})

            def handshake(**changes):
                with client.websocket_connect(ws_path) as ws:
                    ws.send_json({**auth, **changes})
                    return ws.receive_json()["type"]

            with (
                patch.object(voice, "key", return_value="fake"),
                patch.object(voice, "speak", return_value=b"RIFF"),
                patch.object(voice, "stream", side_effect=recognize) as relay,
            ):
                self.assertEqual(handshake(consent=False), "unavailable")
                self.assertEqual(handshake(invite="other"), "unavailable")
                self.assertEqual(handshake(profile="arbitrary"), "unavailable")
                self.assertEqual(handshake(), "connected")
                self.assertEqual(relay.await_count, 1)
                for invite, status in [("other", 403), (screen["invite"], 200)]:
                    res = client.post(
                        path + "/sample", headers={**candidate, "X-Invite": invite}
                    )
                    self.assertEqual(res.status_code, status)
                self.assertEqual(initial, db.fetch(sid))
                res = client.post(
                    path + "/start",
                    json={
                        "alias": "Sam",
                        "consent": True,
                        "device": auth["device"],
                        "invite": auth["invite"],
                    },
                )
                self.assertEqual(res.status_code, 200)
                self.assertEqual(handshake(device="Z" * 40), "unavailable")
                self.assertEqual(handshake(), "connected")


class ClientCache(unittest.TestCase):
    def test_shell_and_mic_revalidate(self):
        from fastapi import Request, Response

        from api.main import guard

        async def respond(_request):
            return Response("ok")

        for path, expected in [
            ("/interview/", "no-cache"),
            ("/mic.js", "no-cache"),
            ("/api/health", "no-store"),
            ("/_next/static/chunks/hash.js", None),
        ]:
            request = Request(
                {"type": "http", "method": "GET", "path": path, "headers": []}
            )
            result = asyncio.run(guard(request, respond))
            self.assertEqual(result.headers.get("cache-control"), expected)
