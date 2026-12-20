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
  assert.equal(graceMs("I chose a transaction because..."), 3500);
  assert.equal(
    graceMs("The database enforces uniqueness for each request."),
    2500,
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
  await new Promise((resolve) => setTimeout(resolve, 1400));
  assert.equal(sent.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 1250));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].signature, "last");
});

function simulateMic(t) {
  const oldSocket = global.WebSocket,
    oldLocation = global.location;
  global.location = { protocol: "https:", host: "voice.test" };
  global.WebSocket = class {
    sent = [];
    readyState = 1;
    bufferedAmount = 0;
    send(packet) {
      this.sent.push(packet);
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
    event(type, data = {}) {
      this.onmessage({ data: JSON.stringify({ type, ...data }) });
    }
  };
  const state = session(),
    v = state.voice;
  v.useGnani = true;
  v.node = { port: {}, disconnect() {} };
  v.listen(1, 0, 0, 7);
  const socket = v.ws;
  socket.onopen();
  const frame = (amplitude) =>
    v.node.port.onmessage({ data: new Int16Array(512).fill(amplitude).buffer });
  t.after(() => {
    v.pause();
    global.WebSocket = oldSocket;
    global.location = oldLocation;
  });
  return { ...state, socket, frame };
}
test("soft opening syllables survive the handshake, stale sockets are ignored", (t) => {
  const { voice, socket, frame } = simulateMic(t);
  for (let i = 0; i < 18; i++) frame(0);
  frame(82);
  frame(215);
  assert.equal(socket.sent.length, 1);
  assert.equal(JSON.parse(socket.sent[0]).revision, 7);
  socket.event("connected");
  frame(840);
  assert.deepEqual(
    socket.sent.slice(1).map((b) => new Int16Array(b)[0]),
    [...Array(8).fill(0), 82, 215, 840],
  );
  voice.pause();
  socket.event("transcript", { text: "old answer" });
  assert.equal(voice.draft, undefined);
});
test("a second utterance already in progress prevents the first final being sent", async (t) => {
  const { voice, socket, sent } = simulateMic(t);
  socket.event("connected");
  socket.event("speech_start", { utterance_id: "one" });
  socket.event("processing");
  socket.event("speech_start", { utterance_id: "two" });
  socket.event("transcript", { utterance_id: "one", text: "Skip" });
  await new Promise((r) => setTimeout(r, 340));
  assert.equal(sent.length, 0);
  socket.event("transcript", {
    utterance_id: "two",
    text: "Skip irrelevant records",
    signature: "both",
  });
  voice.finish();
  assert.deepEqual(
    sent.map((x) => x.signature),
    ["both"],
  );
});
test("an empty follow-on transcript holds the previous draft for explicit review", async (t) => {
  const { socket, sent, events, voice } = simulateMic(t);
  socket.event("connected");
  socket.event("transcript", { text: "Repeat" });
  socket.event("empty");
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(sent.length, 0);
  assert.ok(events.some((s) => s.includes("no words")));
  voice.finish();
  assert.equal(sent.length, 1);
});
test("the connection queue stays bounded and a clipped draft cannot auto-send", (t) => {
  const { voice, socket, frame, events } = simulateMic(t);
  for (let i = 0; i < 175; i++) frame(200);
  socket.event("connected");
  assert.equal(socket.sent.length, 76);
  socket.event("transcript", { text: "Skip" });
  assert.equal(voice.blocked, true);
  assert.ok(events.some((s) => s.includes("audio was lost")));
});
test("worklet keeps a 512-sample frame boundary through silence, clamping and a muted track", () => {
  let Processor;
  new Function(
    "AudioWorkletProcessor",
    "registerProcessor",
    fs.readFileSync(path.join(__dirname, "../web/public/mic.js"), "utf8"),
  )(class {}, (_, p) => {
    Processor = p;
  });
  const processor = new Processor(),
    chunks = [];
  processor.port = { postMessage: (b) => chunks.push(new Int16Array(b)) };
  processor.process([[new Float32Array(128).fill(1.5)]]);
  processor.process([[new Float32Array(128).fill(-2)]]);
  for (let i = 0; i < 6; i++) processor.process([[]]);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].byteLength, 1024);
  assert.equal(chunks[0][0], 32767);
  assert.equal(chunks[0][128], -32767);
  assert.ok(chunks[1].every((v) => v === 0));
});
test("generated audio check never opens a mic, triggers a browser fallback or submits", async (t) => {
  const { voice, sent } = simulateMic(t);
  voice.pause();
  const original = {
    AudioContext: global.AudioContext,
    AudioWorkletNode: global.AudioWorkletNode,
    fetch: global.fetch,
  };
  let result = "",
    starts = 0;
  const chain = {
    connect(next) {
      return next;
    },
    start() {
      starts++;
    },
    disconnect() {},
    gain: {},
  };
  global.AudioContext = class {
    audioWorklet = { addModule: async () => {} };
    resume() {}
    close() {}
    createGain() {
      return chain;
    }
    createBufferSource() {
      return chain;
    }
    decodeAudioData() {
      return {};
    }
  };
  global.AudioWorkletNode = class {
    port = {};
    connect() {}
    disconnect() {}
  };
  global.fetch = async (url) => {
    assert.match(url, /room\/room\/sample$/);
    return new Response("sample");
  };
  voice.options = {
    check: {
      invite: "link",
      sample: true,
      result: (text) => (result = text),
      fail: assert.fail,
    },
    profile: "quiet",
  };
  try {
    await voice.open(true);
    assert.equal(voice.mic, undefined);
    voice.startCheck();
    const ws = voice.ws;
    ws.onopen();
    const auth = JSON.parse(ws.sent[0]);
    assert.deepEqual(
      [auth.check, auth.profile, auth.consent],
      [true, "quiet", true],
    );
    assert.equal(starts, 0);
    ws.event("connected");
    assert.equal(starts, 1);
    ws.event("transcript", { text: "I built a voice assistant." });
    assert.equal(result, "I built a voice assistant.");
    assert.equal(sent.length, 0);
    assert.equal(voice.draft, undefined);
  } finally {
    voice.close();
    Object.assign(global, original);
  }
});

test("steady noise cannot keep resetting the caption review deadline", (t) => {
  const { voice, socket, frame } = simulateMic(t);
  socket.event("connected");
  socket.event("transcript", { text: "My answer has a complete thought." });
  const autoSend = voice.timer;
  for (let i = 0; i < 4; i++) frame(380);
  const review = voice.timer;
  assert.notEqual(review, autoSend);
  for (let i = 0; i < 24; i++) frame(380);
  assert.equal(voice.timer, review);
  socket.event("speech_start", { utterance_id: "two" });
  socket.event("transcript", {
    utterance_id: "two",
    text: "My answer has a complete thought. Here is more context.",
  });
  assert.notEqual(voice.timer, review);
});

test("health and interview start omit empty credentials while private calls keep their token", async () => {
  const shared = fs.readFileSync(
    path.join(__dirname, "../web/app/shared.tsx"),
    "utf8",
  );
  const code = ts.transpileModule(shared, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      target: ts.ScriptTarget.ES2020,
    },
  }).outputText;
  const seen = [],
    client = {};
  const fetchMock = async (url, options) => {
    seen.push(options.headers);
    return new Response("{}");
  };
  new Function("exports", "require", "fetch", code)(
    client,
    () => ({}),
    fetchMock,
  );
  await client.request("health", "");
  await client.request("room/test/start", "   ", {});
  await client.request("capacity", "abc");
  assert.deepEqual(
    seen.map((h) => h.Authorization),
    [undefined, undefined, "Bearer abc"],
  );
  assert.equal("Authorization" in seen[0], false);
});
test("device-only words are provisional, disappear on confirmation and never become evidence", async (t) => {
  const { voice, socket, sent, events } = simulateMic(t);
  const track = { readyState: "live" };
  voice.mic = { getAudioTracks: () => [track] };
  let previewer,
    asked,
    provisional = "",
    displayed = "";
  voice.cb.preview = (text) => (provisional = text);
  voice.cb.caption = (text) => (displayed = text);
  window.SpeechRecognition = class {
    static async available(options) {
      asked = options;
      return "available";
    }
    get processLocally() {
      return this.local;
    }
    set processLocally(v) {
      this.local = v;
    }
    abort() {}
    start(input) {
      assert.equal(input, track);
      previewer = this;
    }
  };
  t.after(() => {
    delete window.SpeechRecognition;
  });
  socket.event("connected");
  await Promise.resolve();
  assert.equal(asked.processLocally, true);
  assert.equal(previewer.processLocally, true);
  socket.event("speech_start", { utterance_id: "one" });
  assert.ok(events.includes("Hearing you"));
  const late = previewer.onresult;
  late({ results: [[{ transcript: "draft cache" }]] });
  assert.equal(provisional, "draft cache");
  voice.finish();
  assert.equal(sent.length, 0);
  socket.event("transcript", {
    utterance_id: "one",
    text: "I cached requests.",
    signature: "server",
  });
  assert.equal(provisional, "");
  assert.equal(displayed, "I cached requests.");
  voice.finish();
  assert.equal(sent[0].answer, "I cached requests.");
  assert.equal(sent[0].signature, "server");
  voice.pause();
  late({ results: [[{ transcript: "old recognition" }]] });
  assert.equal(provisional, "");
});
test("no cloud preview or download if the local speech pack is unavailable", async (t) => {
  const { voice, socket } = simulateMic(t);
  voice.mic = { getAudioTracks: () => [{ readyState: "live" }] };
  voice.cb.preview = () => {};
  let starts = 0;
  window.SpeechRecognition = class {
    static async available() {
      return "downloadable";
    }
    get processLocally() {
      return false;
    }
    start() {
      starts++;
    }
  };
  t.after(() => delete window.SpeechRecognition);
  socket.event("connected");
  await new Promise((r) => setImmediate(r));
  assert.equal(starts, 0);
});
test("cancel while permission is pending stops late input without connecting it", async (t) => {
  const { voice } = session();
  const previous = Object.getOwnPropertyDescriptor(global, "navigator");
  const { AudioContext, AudioWorkletNode } = global;
  let grant,
    stops = 0,
    connections = 0;
  global.AudioContext = class {
    resume() {}
    close() {}
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() {
      connections++;
      return { connect() {} };
    }
    createGain() {
      return { gain: {}, connect() {} };
    }
  };
  global.AudioWorkletNode = class {
    port = {};
    connect() {}
    disconnect() {}
  };
  Object.defineProperty(global, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: () => new Promise((resolve) => (grant = resolve)),
      },
    },
  });
  t.after(() => {
    Object.assign(global, { AudioContext, AudioWorkletNode });
    if (previous) Object.defineProperty(global, "navigator", previous);
    else delete global.navigator;
  });
  const waiting = voice.open(true);
  await new Promise((r) => setImmediate(r));
  voice.close();
  grant({
    getTracks: () => [
      {
        stop() {
          stops++;
        },
      },
    ],
  });
  await waiting;
  assert.equal(stops, 1);
  assert.equal(connections, 0);
});
test("browser fallback retains all results and keeps an interim tail out of submitted answers", (t) => {
  const { voice, sent } = session();
  let recognizer,
    preview = "",
    caption = "";
  voice.cb.preview = (s) => (preview = s);
  voice.cb.caption = (s) => (caption = s);
  window.SpeechRecognition = class {
    start() {
      recognizer = this;
    }
    abort() {}
  };
  t.after(() => {
    voice.pause();
    delete window.SpeechRecognition;
  });
  voice.browser(voice.epoch);
  const part = (s, isFinal) => Object.assign([{ transcript: s }], { isFinal });
  recognizer.onresult({ results: [part("I used", true), part("red", false)] });
  assert.equal(caption, "I used");
  assert.equal(preview, "red");
  voice.finish();
  assert.equal(sent.length, 0);
  recognizer.onresult({ results: [part("I used", true), part("Redis", true)] });
  voice.finish();
  assert.equal(sent[0].answer, "I used Redis");
});

test("a thinking pause and the following phrase produce one signed answer", async (t) => {
  const { socket, sent } = simulateMic(t);
  socket.event("connected");
  socket.event("speech_start");
  socket.event("processing");
  socket.event("transcript", {
    text: "I wrote the client and the worker.",
    utterance_id: "a",
    signature: "partial",
  });
  await new Promise((r) => setTimeout(r, 1450));
  assert.equal(sent.length, 0);
  socket.event("speech_start");
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(sent.length, 0);
  socket.event("processing");
  const final = "I wrote the client and the worker. Then I added retries.";
  socket.event("transcript", {
    text: final,
    utterance_id: "b",
    signature: "complete",
  });
  await new Promise((r) => setTimeout(r, 2700));
  assert.deepEqual(
    sent.map((x) => [x.answer, x.signature]),
    [[final, "complete"]],
  );
});
test("untagged onset can overlap a tagged final without prematurely sending it", async (t) => {
  const { socket, sent, voice } = simulateMic(t);
  socket.event("connected");
  socket.event("speech_start");
  socket.event("processing");
  socket.event("speech_start");
  socket.event("transcript", { text: "Skip", utterance_id: "first" });
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(sent.length, 0);
  socket.event("processing", { utterance_id: "second" });
  socket.event("transcript", {
    text: "Skip records that are duplicates.",
    utterance_id: "second",
    signature: "two",
  });
  voice.finish();
  assert.equal(sent[0].signature, "two");
});
test("quiet mode requests noise suppression and connects the microphone without extra gain", async (t) => {
  const { voice } = session();
  const original = Object.getOwnPropertyDescriptor(global, "navigator");
  const backup = {
    AudioContext: global.AudioContext,
    AudioWorkletNode: global.AudioWorkletNode,
  };
  let options, connected;
  global.AudioWorkletNode = class {
    port = {};
    connect() {}
    disconnect() {}
  };
  global.AudioContext = class {
    resume() {}
    close() {}
    audioWorklet = { addModule: async () => {} };
    createGain() {
      assert.fail("no extra gain on real microphones");
    }
    createMediaStreamSource() {
      return {
        connect(node) {
          connected = node;
        },
      };
    }
  };
  const track = { stop() {} };
  Object.defineProperty(global, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async (config) => {
          options = config.audio;
          return { getAudioTracks: () => [track], getTracks: () => [track] };
        },
      },
    },
  });
  t.after(() => {
    voice.close();
    Object.assign(global, backup);
    if (original) Object.defineProperty(global, "navigator", original);
    else delete global.navigator;
  });
  voice.options = { profile: "quiet" };
  await voice.open(true);
  assert.equal(options.noiseSuppression, true);
  assert.equal(options.echoCancellation, true);
  assert.equal(options.autoGainControl, true);
  assert.equal(connected, voice.node);
});

test("provider previews are replaced and never sent as an answer", (t) => {
  const { socket, voice, sent } = simulateMic(t);
  const preview = [];
  voice.cb.preview = (text) => preview.push(text);
  socket.event("connected");
  socket.event("speech_start");
  socket.event("preview", { text: "I build" });
  assert.equal(voice.draft, undefined);
  assert.equal(preview.at(-1), "I build");
  socket.event("transcript", { text: "I built it.", signature: "final" });
  assert.equal(preview.at(-1), "");
  voice.finish();
  assert.deepEqual(
    sent.map((u) => u.answer),
    ["I built it."],
  );
});
test("a rehearsal starts once after both audio and provider are ready", (t) => {
  const { socket, voice } = simulateMic(t);
  let starts = 0;
  voice.ctx = { currentTime: 2 };
  voice.rehearsedAnswer = {
    start(when) {
      starts++;
      assert.equal(when, 2.45);
    },
    disconnect() {},
  };
  voice.readyToAnswer = true;
  voice.playAnswer();
  assert.equal(starts, 0);
  socket.event("connected");
  voice.playAnswer();
  assert.equal(starts, 1);
  voice.pause();
  assert.equal(voice.rehearsedAnswer, undefined);
});

// A deterministic voiced signal with changing amplitude across syllables.
function voicedFrame(i, level = 1350) {
  return Int16Array.from(
    { length: 512 },
    (_, j) =>
      level *
      (1 + (i % 5) * 0.45) *
      Math.sin(((i * 512 + j) * 2 * Math.PI * 185) / 16000),
  ).buffer;
}
function openingPlayback(t) {
  const m = simulateMic(t);
  const { voice } = m;
  voice.pause();
  voice.talking = true;
  voice.request = new AbortController();
  voice.listen(0, voice.epoch, 0, 2);
  const ws = voice.ws;
  ws.onopen();
  ws.event("connected");
  const samples = (frame) => voice.node.port.onmessage({ data: frame });
  return { ...m, ws, samples };
}
test("a desk tap, provider noise and a steady hum cannot stop the opening", (t) => {
  const { voice, ws, samples, sent, interruptions, events } =
    openingPlayback(t);
  const packet = new Int16Array(512);
  packet[42] = 32000;
  samples(packet.buffer);
  for (let i = 0; i < 4; i++) samples(voicedFrame(i));
  ws.event("speech_start", { utterance_id: "noise" });
  ws.event("processing", { utterance_id: "noise" });
  ws.event("empty", { utterance_id: "noise" });
  ws.event("transcript", { text: "uh", signature: "stray" });
  for (let i = 0; i < 40; i++) samples(voicedFrame(0));
  assert.equal(voice.talking, true);
  assert.equal(voice.request.signal.aborted, false);
  assert.equal(voice.awaitingSpeech, false);
  assert.equal(voice.draft, undefined);
  assert.equal(voice.blocked, false);
  assert.deepEqual(
    [interruptions.length, sent.length, events.length],
    [0, 0, 0],
  );
  assert.equal(ws.sent.length, 1);
});
test("real speech during the first prompt yields once and keeps the first consonant", (t) => {
  const { voice, ws, samples, interruptions, sent } = openingPlayback(t);
  const start = new Int16Array(512).fill(84).buffer;
  samples(start);
  for (let i = 0; i < 7; i++) samples(voicedFrame(i));
  assert.equal(voice.talking, true);
  samples(voicedFrame(7));
  assert.equal(voice.request.signal.aborted, true);
  assert.equal(ws.sent[1], start);
  assert.equal(ws.sent.length, 10);
  ws.event("speech_start");
  ws.event("transcript", {
    text: "Let me explain how I built it",
    signature: "complete",
  });
  voice.finish();
  assert.equal(interruptions.length, 1);
  assert.equal(sent[0].signature, "complete");
});
test("let AI finish never auto-interrupts and the button still works", (t) => {
  const { voice, ws, samples, interruptions } = openingPlayback(t);
  voice.setLetFinish(true);
  for (let i = 0; i < 30; i++) samples(voicedFrame(i));
  assert.equal(voice.talking, true);
  voice.interrupt();
  const next = voicedFrame(0, 65);
  samples(next);
  assert.equal(ws.sent[1], next);
  assert.equal(interruptions.length, 1);
});
test("an answer overlapping the end of the last word survives", (t) => {
  const { voice, ws, samples, interruptions } = openingPlayback(t);
  const starting = voicedFrame(1);
  samples(starting);
  voice.talking = false;
  samples(voicedFrame(2));
  assert.equal(ws.sent[1], starting);
  assert.equal(ws.sent.length, 3);
  assert.equal(interruptions.length, 0);
});
test("background energy during later questions never cuts playback on its own", (t) => {
  const { voice, socket, frame, interruptions } = simulateMic(t);
  voice.talking = true;
  socket.event("connected");
  for (let i = 0; i < 35; i++) frame(2450);
  assert.equal(voice.talking, true);
  for (let i = 0; i < 7; i++)
    voice.node.port.onmessage({ data: voicedFrame(i) });
  assert.equal(interruptions.length, 1);
});
test("silence already spent on STT counts, slower speakers get more time", () => {
  const line = "We saved the order and the key together.";
  assert.equal(api.submissionDelay(line, 850, 0), 1650);
  assert.equal(api.submissionDelay(line, 850, 2400), 2200);
  assert.equal(api.submissionDelay(line, 5000, 0), 950);
  assert.equal(
    api.submissionDelay("I added a transaction because", 800, 0),
    2700,
  );
  assert.equal(api.submissionDelay("That's my answer", 900, 0), 550);
  assert.equal(api.submissionDelay("Repeat", 800, 0), 250);
});
test("a greeting does not restart the spoken prompt", async (t) => {
  const { voice } = simulateMic(t);
  let opened = 0;
  voice.listen = () => opened++;
  await voice.ask("What did you build?", 0, "ready", 1);
  assert.equal(voice.talking, false);
  assert.equal(opened, 1);
});
test("browser fallback ignores a noise onset before a real interruption", (t) => {
  const { voice, interruptions, sent } = session();
  let r;
  window.SpeechRecognition = class {
    start() {
      r = this;
    }
    abort() {}
  };
  t.after(() => {
    voice.pause();
    delete window.SpeechRecognition;
  });
  voice.talking = true;
  voice.question = "What did you build?";
  voice.browser(voice.epoch);
  r.onspeechstart();
  const part = (transcript) =>
    Object.assign([{ transcript }], { isFinal: true });
  r.onresult({ results: [part("okay")] });
  assert.equal(voice.talking, true);
  r.onresult({ results: [part("okay"), part("I built a checkout service")] });
  voice.finish();
  assert.equal(interruptions.length, 1);
  assert.equal(sent[0].answer, "I built a checkout service");
});

test("a long question renews its timeout as each audio chunk arrives", async (t) => {
  const { voice } = session();
  const previous = {
    fetch: global.fetch,
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
  };
  voice.useGnani = true;
  voice.listen = () => {};
  voice.ctx = {
    currentTime: 0,
    createBuffer() {
      return { duration: 1, getChannelData: () => new Float32Array(1) };
    },
    createBufferSource() {
      return { start() {}, connect() {}, stop() {} };
    },
  };
  let ticks = 0,
    cleared = 0,
    count = 0;
  t.after(() => {
    Object.assign(global, previous);
    voice.pause();
  });
  global.fetch = async () => ({
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () =>
          ++count <= 3
            ? { value: Uint8Array.from([1, 2]), done: false }
            : { done: true },
      }),
    },
  });
  global.setTimeout = (fn, ms) => {
    assert.equal(ms, 12000);
    return ++ticks;
  };
  global.clearTimeout = (timer) => {
    if (timer) cleared++;
  };
  await voice.ask("How did the recording system work?", 0);
  assert.equal(ticks, 4);
  assert.equal(cleared, 4);
  assert.equal(voice.request.signal.aborted, false);
});
