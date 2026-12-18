// Run with Node after npm --prefix web install. No browser, microphone or API keys.
const fs = require("node:fs");
const path = require("node:path");
const ts = require("../web/node_modules/typescript");
const assert = require("node:assert/strict");
const test = require("node:test");
const source = fs.readFileSync(
  path.join(__dirname, "../web/app/interview/voice.ts"),
  "utf8",
);
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS,
  },
});
const api = {};
new Function("exports", compiled.outputText)(api);
const { Duplex, graceMs } = api;
global.window = { speechSynthesis: { cancel() {} } };
function session() {
  const sent = [],
    events = [],
    interruptions = [];
  const voice = new Duplex("room", "device", {
    caption() {},
    warn: (m) => events.push(m),
    status: (m) => events.push(m),
    level() {},
    lost() {},
    playback() {},
    submit: (u) => sent.push(u),
    interrupt: (m) => interruptions.push(m),
  });
  return { voice, sent, events, interruptions };
}
test("an unfinished phrase receives a longer pause than a complete sentence", () => {
  assert.equal(graceMs("I chose a transaction because..."), 2300);
  assert.equal(
    graceMs("The database enforces uniqueness for each request."),
    650,
  );
  assert.equal(graceMs("Skip."), 250);
});
test("new speech cancels submission and manual send keeps the latest signature", async () => {
  const { voice, sent } = session();
  voice.receive({ method: "gnani", answer: "Skip", signature: "draft" });
  voice.onset();
  await new Promise((resolve) => setTimeout(resolve, 320));
  assert.equal(sent.length, 0);
  voice.setManual(true);
  voice.receive({
    method: "gnani",
    answer: "Skip the cache and use SQL.",
    signature: "final",
  });
  await new Promise((resolve) => setTimeout(resolve, 720));
  assert.equal(sent.length, 0);
  voice.finish();
  voice.finish();
  assert.deepEqual(sent, [
    {
      method: "gnani",
      answer: "Skip the cache and use SQL.",
      signature: "final",
    },
  ]);
});
test("barge-in aborts the request and silences all scheduled audio once", () => {
  const { voice, interruptions } = session();
  voice.talking = true;
  voice.request = new AbortController();
  let count = 0;
  for (let i = 0; i < 4; i++)
    voice.sources.add({
      stop() {
        count++;
      },
    });
  voice.onset();
  voice.interrupt();
  assert.equal(count, 4);
  assert.equal(voice.sources.size, 0);
  assert.equal(voice.request.signal.aborted, true);
  assert.equal(interruptions.length, 1);
});
test("streaming keeps split PCM samples intact, and pause cancels pending drafts", async () => {
  const { voice, sent } = session();
  const samples = [];
  voice.ctx = {
    currentTime: 0,
    createBuffer(_, n) {
      const data = new Float32Array(n);
      samples.push(data);
      return { duration: n / 16000, getChannelData: () => data };
    },
    createBufferSource() {
      return { start() {}, stop() {}, connect() {} };
    },
  };
  voice.useGnani = true;
  voice.listen = () => {};
  const prev = global.fetch;
  try {
    global.fetch = async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(Uint8Array.from([0, 128, 0]));
            c.enqueue(Uint8Array.from([64]));
            c.close();
          },
        }),
      );
    await voice.ask("test", 0);
    assert.deepEqual(
      samples.flatMap((a) => [...a]),
      [-1, 0.5],
    );
    voice.receive({ answer: "skip", method: "browser" });
    voice.pause();
    await new Promise((resolve) => setTimeout(resolve, 320));
    assert.equal(sent.length, 0);
  } finally {
    global.fetch = prev;
  }
});

test("a stale speech-start cannot strand a draft or submit it without approval", () => {
  const { voice, sent } = session();
  voice.setManual(true);
  voice.receive({ answer: "First part", method: "gnani", signature: "draft" });
  voice.onset();
  voice.finish();
  assert.equal(sent.length, 0);
  voice.waitingSince = performance.now() - 5500;
  window.confirm = () => false;
  voice.finish();
  assert.equal(sent.length, 0);
  window.confirm = () => true;
  voice.finish();
  assert.equal(sent[0].answer, "First part");
  delete window.confirm;
});

test("the voice request follows the visible question revision and drops stale audio", async () => {
  const { voice, events } = session();
  const calls = [];
  voice.useGnani = true;
  voice.listen = (...args) => calls.push(args);
  const prev = global.fetch;
  let url;
  try {
    global.fetch = async (path) => {
      url = path;
      return new Response(null, { status: 409 });
    };
    await voice.ask("What did you implement?", 2, "clarify", 6);
    assert.equal(calls[0][3], 6);
    assert.match(url, /seq=2&streaming=true&revision=6/);
    assert.equal(voice.talking, false);
    assert.equal(voice.sources.size, 0);
    assert.ok(events.includes("Question changed"));
  } finally {
    global.fetch = prev;
  }
});
test("a normal voice answer sends once without pressing a button", async () => {
  const { voice, sent } = session();
  voice.receive({
    method: "gnani",
    answer: "I streamed each audio frame to the server.",
    signature: "last",
  });
  await new Promise((resolve) => setTimeout(resolve, 810));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].signature, "last");
});
