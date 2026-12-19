import asyncio
import json
import unittest
from unittest.mock import patch

import httpx

from api import agent, voice


def client_returning(response):
    # Keep mocked provider calls fully offline, including on machines with a system proxy.
    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _request: response))
    return patch.object(httpx, "AsyncClient", return_value=client)


class SpeechTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.session = {"id": "room-a", "turns": [], "seal": "test-secret"}
        self.state = {
            "criterion": {
                "name": "Storage",
                "probe": "How is the invariant enforced?",
                "rubric": "Unique constraints with concurrent requests",
            },
            "question": "Can two requests both succeed?",
            "answer": "The database rejects concurrent requests using a unique constraint.",
            "prior": "",
        }

    async def test_stream_forwards_final_only(self):
        output = []
        sent = asyncio.Event()

        class Downstream:
            async def send_json(self, message):
                output.append(message)

            async def receive_bytes(self):
                if sent.is_set():
                    await asyncio.sleep(2)
                return bytes(1024)

        class Upstream:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_):
                pass

            async def send(self, frame):
                assert len(frame) == 1024
                sent.set()

            async def __aiter__(self):
                yield json.dumps({"type": "connected"})
                await sent.wait()
                yield json.dumps({"type": "speech_start"})
                yield json.dumps(
                    {"type": "transcript", "text": "draft", "is_final": False}
                )
                yield json.dumps(
                    {
                        "type": "transcript",
                        "text": "final",
                        "is_final": True,
                        "latency": 212,
                    }
                )

        with patch.object(voice, "connect", return_value=Upstream()):
            await voice.stream(Downstream(), self.session, 1)
        self.assertEqual(
            ["connected", "speech_start", "preview", "transcript"],
            [m["type"] for m in output],
        )
        self.assertEqual(output[2], {"type": "preview", "text": "draft"})
        self.assertEqual(212, output[-1]["ms"])
        self.assertEqual(voice.proof(self.session, "final"), output[-1]["signature"])
        self.session["turns"].append({})
        self.assertNotEqual(voice.proof(self.session, "final"), output[-1]["signature"])

    async def test_unavailable_provider_never_grades_keyword_matches(self):
        denied = httpx.Response(
            403, request=httpx.Request("POST", "https://provider.invalid/")
        )
        with client_returning(denied):
            finding = await agent.extract(self.state, "test")
        self.assertEqual("unreviewed", finding["level"])
        self.assertEqual(self.state["answer"], finding["quote"])
        self.assertEqual("Transcript match", finding["source"])

    async def test_model_quote_roundtrip(self):
        raw = {
            "level": "partial",
            "quote": "using a unique constraint",
            "note": "There is a safeguard, but no test.",
            "probe": "validation",
        }
        response = httpx.Response(
            200,
            request=httpx.Request("POST", "https://provider.invalid/"),
            json={"choices": [{"message": {"content": json.dumps(raw)}}]},
        )
        with client_returning(response):
            finding = await agent.extract(self.state, "test")
        self.assertEqual("partial", finding["level"])
        self.assertIn(finding["quote"], self.state["answer"])
        state = {
            **self.state,
            "seconds": 90,
            "left": 1,
            "followup": False,
            "finding": finding,
        }
        self.assertEqual("probe", agent.route(state)["action"])
        self.assertIn("test", agent.route(state)["next_question"])

    async def test_refuse_invalid_audio(self):
        bad = httpx.Response(
            200,
            content=b"no speech",
            request=httpx.Request("POST", "https://provider.invalid/"),
        )
        with (
            client_returning(bad),
            self.assertRaises(ValueError),
        ):
            await voice.speak("Example prompt")
