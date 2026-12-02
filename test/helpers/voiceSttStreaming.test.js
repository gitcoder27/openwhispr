const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { WebSocketServer } = require("ws");
const {
  VoiceSttStreaming,
  VOICE_STT_V2_PROTOCOL,
  LIVE_STREAM_CODES,
  PRIORITY,
  liveStreamUrl,
  classifyLiveStreamError,
  lexiconTerms,
} = require("../../src/helpers/voiceSttStreaming");
const {
  createLiveStreamSupport,
  settleRefusedLiveStream,
} = require("../../src/helpers/voiceSttLiveSupport");

const READY = {
  type: "ready",
  session_id: "abc",
  protocol: VOICE_STT_V2_PROTOCOL,
  version: "2.0.0",
  sample_rate: 16000,
  encoding: "pcm_s16le",
  channels: 1,
  max_seconds: 400,
  model: "parakeet-tdt-0.6b-v3",
};

// A stand-in for voice-stt's /ws/stream, following server.py's V2Stream: ready
// on accept; audio before `start` opens the utterance, after which a start is
// refused; stop answers with the utterance's final.
async function v2Server(t, { onMessage, ready = READY, path = "/ws/stream", key = null } = {}) {
  const httpServer = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) =>
      protocols.has(VOICE_STT_V2_PROTOCOL) ? VOICE_STT_V2_PROTOCOL : false,
  });
  const state = { seen: [], requests: [], sockets: [] };
  httpServer.on("upgrade", (request, socket, head) => {
    state.requests.push(request);
    if (request.url !== path) {
      socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (key && request.headers.authorization !== `Bearer ${key}`) {
      // Starlette answers a close before accept with 403.
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });
  wss.on("connection", (socket) => {
    state.sockets.push(socket);
    let utteranceSamples = 0;
    let seq = 0;
    const send = (message) => socket.send(JSON.stringify(message));
    socket.server = {
      send,
      partial: (stable, unstable, at = ++seq) =>
        send({
          type: "partial",
          utterance: 1,
          seq: at,
          text: [stable, unstable].filter(Boolean).join(" "),
          stable_text: stable,
          unstable_text: unstable,
          ts_ms: 100,
        }),
      vad: (speaking, prob) => send({ type: "vad", speaking, prob, ts_ms: 50, utterance: 1 }),
      final: (text) =>
        send({
          type: "final",
          utterance: 1,
          seq: ++seq,
          text,
          raw_text: text.toLowerCase(),
          duration_ms: 1000,
          latency_ms: 42,
          inference_ms: 30,
          queue_ms: 5,
          reason: "stop",
          model: "parakeet-tdt-0.6b-v3",
        }),
    };
    if (ready) send(ready);
    socket.on("message", (data, isBinary) => {
      const event = isBinary ? Buffer.from(data) : JSON.parse(data.toString());
      state.seen.push(event);
      if (isBinary) utteranceSamples += data.length / 2;
      else if (event.type === "start") {
        if (utteranceSamples) {
          send({ type: "error", code: "utterance_active", message: "stop first" });
        } else send({ type: "started", utterance: 1, config: { priority: event.priority } });
      } else if (event.type === "ping") send({ type: "pong", ts_ms: 0 });
      else if (event.type === "cancel") send({ type: "cancelled", utterance: 1 });
      onMessage?.(socket, event, state);
    });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const adapters = [];
  t.after(async () => {
    for (const adapter of adapters) await adapter.disconnect().catch(() => {});
    for (const socket of wss.clients) socket.terminate();
    await new Promise((resolve) => httpServer.close(resolve));
  });
  const create = (options = {}) => {
    const adapter = new VoiceSttStreaming({ timeoutMs: 1000, ...options });
    adapters.push(adapter);
    return adapter;
  };
  return { state, create, baseUrl: `http://127.0.0.1:${httpServer.address().port}` };
}

const pcm = (value) => Buffer.from([value, 0]);
const finalOnStop = (text) => (socket, event) => {
  if (event.type === "stop") setTimeout(() => socket.server.final(text), 5);
};

test("start goes ahead of buffered audio, then frames, then stop; the final is the transcript", async (t) => {
  const server = await v2Server(t, { onMessage: finalOnStop("Hello there.") });
  const adapter = server.create();
  adapter.beginConnecting();
  adapter.sendAudio(pcm(1));
  await adapter.connect({
    baseUrl: server.baseUrl,
    apiKey: "k",
    headers: { "X-Gateway": "gw" },
    keyterms: ["OpenWhispr", "openwhispr", " Parakeet ", ""],
  });
  adapter.sendAudio(pcm(2));
  const result = await adapter.finalize();

  const [request] = server.state.requests;
  assert.equal(request.url, "/ws/stream");
  assert.equal(request.headers.authorization, "Bearer k");
  assert.equal(request.headers["x-gateway"], "gw");
  assert.equal(request.headers["sec-websocket-protocol"], VOICE_STT_V2_PROTOCOL);
  assert.deepEqual(server.state.seen, [
    {
      type: "start",
      priority: "dictation",
      client: "openwhispr",
      sample_rate: 16000,
      partials: true,
      vad_events: true,
      lexicon: ["OpenWhispr", "Parakeet"],
    },
    pcm(1),
    pcm(2),
    { type: "stop" },
  ]);
  assert.equal(result.text, "Hello there.");
  assert.equal(result.rawText, "hello there.");
  assert.equal(result.latencyMs, 42);
  assert.equal(result.audioBytesSent, 4);
  assert.equal(result.liveProtocol, VOICE_STT_V2_PROTOCOL);
  assert.equal(adapter.serverVersion, "2.0.0");
});

test("partials reach only the live callback, in order; VAD is reported", async (t) => {
  const server = await v2Server(t, {
    onMessage: (socket, event) => {
      if (Buffer.isBuffer(event)) {
        socket.server.vad(true, 0.91);
        socket.server.partial("Hello", "wor", 2);
        // An older partial arriving late never replaces a newer one.
        socket.server.partial("Hel", "", 1);
        socket.server.partial("Hello world", "and", 3);
      }
      if (event.type === "stop") {
        socket.server.final("Hello world and more.");
        socket.server.partial("too late", "", 9);
      }
    },
  });
  const adapter = server.create();
  const partials = [];
  const vads = [];
  const legacyPartials = [];
  adapter.onLivePartial = (partial) => partials.push(partial);
  adapter.onVad = (vad) => vads.push(vad);
  adapter.onPartialTranscript = (text) => legacyPartials.push(text);
  await adapter.connect({ baseUrl: server.baseUrl });
  adapter.sendAudio(pcm(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const result = await adapter.finalize();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(vads, [{ speaking: true, prob: 0.91 }]);
  assert.deepEqual(partials, [
    { text: "Hello wor", stable: "Hello", unstable: "wor", seq: 2 },
    { text: "Hello world and", stable: "Hello world", unstable: "and", seq: 3 },
  ]);
  assert.deepEqual(legacyPartials, [], "a partial is never a transcript");
  assert.equal(result.text, "Hello world and more.");
});

test("a keyless server takes a keyless connection", async (t) => {
  const server = await v2Server(t, { onMessage: finalOnStop("ok") });
  const adapter = server.create();
  await adapter.connect({ baseUrl: server.baseUrl, apiKey: "" });
  assert.equal(server.state.requests[0].headers.authorization, undefined);
});

test("meeting streams say so in their start", async (t) => {
  const server = await v2Server(t);
  const adapter = server.create({ priority: PRIORITY.MEETING });
  await adapter.connect({ baseUrl: server.baseUrl });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(server.state.seen[0].priority, "meeting");
});

test("a server without /ws/stream is unsupported; a 403 is left for the caller to settle", async (t) => {
  const missing = await v2Server(t, { path: "/elsewhere" });
  await assert.rejects(missing.create().connect({ baseUrl: missing.baseUrl }), {
    code: LIVE_STREAM_CODES.UNSUPPORTED,
  });

  const refused = await v2Server(t, { key: "right" });
  await assert.rejects(refused.create().connect({ baseUrl: refused.baseUrl, apiKey: "wrong" }), {
    code: LIVE_STREAM_CODES.REFUSED,
  });
});

test("a ready without the v2 protocol is unsupported", async (t) => {
  const { protocol, ...v1Ready } = READY;
  void protocol;
  const server = await v2Server(t, { ready: v1Ready });
  await assert.rejects(server.create().connect({ baseUrl: server.baseUrl }), {
    code: LIVE_STREAM_CODES.UNSUPPORTED,
  });
});

test("a server still loading its model fails the start as not ready", async (t) => {
  const server = await v2Server(t, { ready: null });
  const adapter = server.create();
  const connecting = adapter.connect({ baseUrl: server.baseUrl });
  await new Promise((resolve) => setTimeout(resolve, 30));
  server.state.sockets[0].server.send({
    type: "error",
    code: "not_ready",
    message: "model is still loading",
  });
  await assert.rejects(connecting, { code: LIVE_STREAM_CODES.NOT_READY });
});

test("non-fatal server notices leave the stream running", async (t) => {
  const server = await v2Server(t, {
    onMessage: (socket, event) => {
      if (Buffer.isBuffer(event)) {
        socket.server.send({ type: "error", code: "invalid_audio", message: "odd frame" });
      }
      if (event.type === "stop") socket.server.final("Still here.");
    },
  });
  const adapter = server.create();
  const notices = [];
  adapter.onServerNotice = (notice) => notices.push(notice);
  await adapter.connect({ baseUrl: server.baseUrl });
  adapter.sendAudio(pcm(1));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal((await adapter.finalize()).text, "Still here.");
  assert.deepEqual(notices, [{ code: "invalid_audio" }]);
});

test("a server error after stop rejects the final instead of pasting a partial", async (t) => {
  const server = await v2Server(t, {
    onMessage: (socket, event) => {
      if (Buffer.isBuffer(event)) socket.server.partial("Half a", "sen", 1);
      if (event.type === "stop")
        socket.server.send({ type: "error", code: "server_error", message: "boom" });
    },
  });
  const adapter = server.create();
  await adapter.connect({ baseUrl: server.baseUrl });
  adapter.sendAudio(pcm(1));
  await new Promise((resolve) => setTimeout(resolve, 30));
  await assert.rejects(adapter.finalize(), { code: LIVE_STREAM_CODES.FAILED });
  assert.equal(adapter.result, null);
});

test("a final the server sends on its own fails the stream, so the recording uploads", async (t) => {
  const server = await v2Server(t, {
    onMessage: (socket, event) => {
      if (Buffer.isBuffer(event)) socket.server.final("The first half.");
      if (event.type === "stop") socket.server.final("The second half.");
    },
  });
  const adapter = server.create();
  const errors = [];
  adapter.onError = (error) => errors.push(error);
  await adapter.connect({ baseUrl: server.baseUrl });
  adapter.sendAudio(pcm(1));
  await new Promise((resolve) => setTimeout(resolve, 30));
  await assert.rejects(adapter.finalize(), { code: LIVE_STREAM_CODES.FAILED });
  assert.equal(adapter.result, null, "only the second half is never pasted as the whole");
  assert.equal(errors.length, 1);
});

test("an empty final the server sends on its own is ignored", async (t) => {
  const server = await v2Server(t, {
    onMessage: (socket, event) => {
      if (Buffer.isBuffer(event)) socket.server.final("");
      if (event.type === "stop") socket.server.final("Asked for.");
    },
  });
  const adapter = server.create();
  await adapter.connect({ baseUrl: server.baseUrl });
  adapter.sendAudio(pcm(1));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal((await adapter.finalize()).text, "Asked for.");
});

test("a cancelled recording tells the server to drop its utterance", async (t) => {
  const server = await v2Server(t);
  const adapter = server.create();
  await adapter.connect({ baseUrl: server.baseUrl });
  adapter.sendAudio(pcm(1));
  await adapter.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(server.state.seen.at(-1), { type: "cancel" });
});

test("a warm connection that sent no audio closes without a cancel", async (t) => {
  const server = await v2Server(t);
  const adapter = server.create();
  await adapter.connect({ baseUrl: server.baseUrl });
  await adapter.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(
    server.state.seen.map((event) => event.type),
    ["start"]
  );
});

test("liveStreamUrl keeps the v1 stream's address rules", () => {
  assert.equal(liveStreamUrl("https://stt.example.com"), "wss://stt.example.com/ws/stream");
  assert.equal(liveStreamUrl("https://stt.example.com/v1/"), "wss://stt.example.com/ws/stream");
  assert.equal(
    liveStreamUrl("https://example.com/stt/v1/audio/transcriptions"),
    "wss://example.com/stt/ws/stream"
  );
  assert.equal(
    liveStreamUrl("https://stt.example.com/ws/stream"),
    "wss://stt.example.com/ws/stream"
  );
  assert.equal(
    liveStreamUrl("https://stt.example.com/v2/stream"),
    "wss://stt.example.com/ws/stream"
  );
  assert.equal(liveStreamUrl("http://127.0.0.1:8770"), "ws://127.0.0.1:8770/ws/stream");
  assert.throws(() => liveStreamUrl("http://192.168.1.5:8770"), /HTTPS/);
  assert.throws(() => liveStreamUrl("https://user:pw@stt.example.com"), /credentials/);
});

test("classifyLiveStreamError reads handshake statuses", () => {
  const status = (code) => new Error(`Unexpected server response: ${code}`);
  assert.equal(classifyLiveStreamError(status(404)), LIVE_STREAM_CODES.UNSUPPORTED);
  assert.equal(classifyLiveStreamError(status(426)), LIVE_STREAM_CODES.UNSUPPORTED);
  assert.equal(classifyLiveStreamError(status(401)), LIVE_STREAM_CODES.UNAUTHORIZED);
  assert.equal(classifyLiveStreamError(status(403)), LIVE_STREAM_CODES.REFUSED);
  assert.equal(
    classifyLiveStreamError(new Error("Server sent no subprotocol")),
    LIVE_STREAM_CODES.UNSUPPORTED
  );
  assert.equal(classifyLiveStreamError(new Error("connect ECONNREFUSED 127.0.0.1:1")), null);
});

test("lexiconTerms trims, de-duplicates and caps the dictionary", () => {
  assert.deepEqual(lexiconTerms(["a", " A ", "", 3, "b", "x".repeat(65)]), ["a", "b"]);
  assert.equal(lexiconTerms(Array.from({ length: 500 }, (_, i) => `w${i}`)).length, 200);
  assert.deepEqual(lexiconTerms(undefined), []);
});

test("the support cache remembers an unsupported server per address and key, for a while", () => {
  let now = 1000;
  const support = createLiveStreamSupport({ ttlMs: 100, now: () => now });
  assert.equal(support.isUnsupported("https://a", 1), false);
  support.markUnsupported("https://a", 1);
  assert.equal(support.isUnsupported("https://a", 1), true);
  assert.equal(support.isUnsupported("https://a", 2), false, "a new key asks again");
  assert.equal(support.isUnsupported("https://b", 1), false);
  now += 101;
  assert.equal(support.isUnsupported("https://a", 1), false, "expired");
  support.markUnsupported("https://a", 1);
  support.markUnsupported("https://b", 1);
  support.forget("https://a");
  assert.equal(support.isUnsupported("https://a", 1), false);
  assert.equal(support.isUnsupported("https://b", 1), true);
  support.forget();
  assert.equal(support.isUnsupported("https://b", 1), false);
});

test("a 403 is settled against the HTTP endpoint with the same key", async () => {
  const answer = (status) => async (url, init) => {
    assert.equal(url, "https://stt.example.com/v1/models");
    assert.equal(init.headers.Authorization, "Bearer k");
    assert.equal(init.headers["X-Gateway"], "gw");
    return { status, ok: status >= 200 && status < 300 };
  };
  const settle = (fetchImpl) =>
    settleRefusedLiveStream({
      modelsUrl: "https://stt.example.com/v1/models",
      apiKey: "k",
      headers: { "X-Gateway": "gw" },
      fetchImpl,
    });
  assert.equal(await settle(answer(200)), LIVE_STREAM_CODES.UNSUPPORTED);
  assert.equal(await settle(answer(401)), LIVE_STREAM_CODES.UNAUTHORIZED);
  assert.equal(await settle(answer(403)), LIVE_STREAM_CODES.UNAUTHORIZED);
  assert.equal(await settle(answer(500)), LIVE_STREAM_CODES.REFUSED);
  assert.equal(
    await settle(async () => {
      throw new Error("offline");
    }),
    LIVE_STREAM_CODES.REFUSED
  );
});
