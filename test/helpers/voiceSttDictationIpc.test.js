const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { once, EventEmitter } = require("node:events");
const { WebSocketServer } = require("ws");

// Runs the registered dictation IPC handlers against a loopback self-hosted
// server that can speak voice-stt v2 (/ws/stream), the v1 stream, or only one
// of them. Only Electron and account state are stubbed; both stream clients
// are the real ones.
const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "voice-stt-dictation-ipc-"));
const { VoiceSttStreaming, VOICE_STT_V2_PROTOCOL } = require("../../src/helpers/voiceSttStreaming");
const { OrukeetStreaming } = require("../../src/helpers/orukeetStreaming");

const messages = [];
const event = { sender: new EventEmitter() };
event.sender.send = (channel, data) => messages.push([channel, data]);
event.sender.id = 1;

const backendFetch = async (url) => {
  if (url.endsWith("/api/workspace-policy"))
    return Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } });
  throw new Error(`unexpected backend request ${url}`);
};

const electronStub = {
  app: {
    getPath: () => userDataDirectory,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => handlers.set(channel, fn),
    removeHandler: () => {},
  },
  net: { fetch: backendFetch },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: {
    fromPartition: () => ({ webRequest: { onBeforeSendHeaders: () => {} }, fetch: backendFetch }),
  },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    if (request === "./tokenStore") {
      return {
        get: () => "account-a",
        getState: () => ({ token: "account-a", generation: 1 }),
        subscribe: () => () => {},
      };
    }
    if (request === "./windowBroadcast") return { broadcastToWindows: () => {} };
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

// The server's behaviour, switched per test.
const server = {
  v2: true,
  // How /ws/stream answers when v2 is off: 404, or Starlette's 403.
  missingStatus: 404,
  upgrades: [],
  modelsRequests: 0,
};
const previewCalls = [];
let httpServer;
let target;
let baseUrl;

const readyV2 = {
  type: "ready",
  session_id: "s",
  protocol: VOICE_STT_V2_PROTOCOL,
  version: "2.0.0",
  sample_rate: 16000,
  encoding: "pcm_s16le",
  channels: 1,
  max_seconds: 400,
  model: "parakeet-tdt-0.6b-v3",
};

test.before(async () => {
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
  httpServer = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      server.modelsRequests += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":[]}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const v2 = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) =>
      protocols.has(VOICE_STT_V2_PROTOCOL) ? VOICE_STT_V2_PROTOCOL : false,
  });
  const v1 = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (request, socket, head) => {
    server.upgrades.push(request.url);
    if (request.url === "/ws/stream" && server.v2) {
      v2.handleUpgrade(request, socket, head, (ws) => v2.emit("connection", ws, request));
    } else if (request.url === "/v1/audio/transcriptions/stream") {
      v1.handleUpgrade(request, socket, head, (ws) => v1.emit("connection", ws, request));
    } else {
      const status = server.missingStatus === 403 ? "403 Forbidden" : "404 Not Found";
      socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`);
    }
  });
  v2.on("connection", (socket) => {
    socket.send(JSON.stringify(readyV2));
    let bytes = 0;
    socket.on("message", (data, binary) => {
      if (binary) {
        bytes += data.length;
        socket.send(JSON.stringify({ type: "vad", speaking: true, prob: 0.8, utterance: 1 }));
        socket.send(
          JSON.stringify({
            type: "partial",
            utterance: 1,
            seq: 1,
            text: "live words",
            stable_text: "live",
            unstable_text: "words",
          })
        );
        return;
      }
      if (JSON.parse(data).type === "stop") {
        socket.send(
          JSON.stringify({ type: "final", seq: 2, text: `v2 heard ${bytes} bytes`, reason: "stop" })
        );
      }
    });
  });
  v1.on("connection", (socket) => {
    socket.send(
      JSON.stringify({
        type: "ready",
        sample_rate: 16000,
        encoding: "pcm_s16le",
        channels: 1,
        max_seconds: 600,
      })
    );
    let bytes = 0;
    socket.on("message", (data, binary) => {
      if (binary) bytes += data.length;
      else if (JSON.parse(data).type === "commit")
        socket.send(JSON.stringify({ type: "final", text: `v1 heard ${bytes} bytes` }));
    });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  const fake = {
    sessionId: "test-session",
    _dictationStreaming: null,
    _dictationConnectPromise: null,
    _dictationIdleTimer: null,
    environmentManager: {
      getCustomTranscriptionKey: () => "test-key",
      getSelfHostedSttHeaders: () => JSON.stringify({ dictation: [], upload: [] }),
    },
    windowManager: new Proxy(
      {
        showLiveTranscriptionPreview: async (payload) => previewCalls.push(["show", payload]),
        sendLiveTranscriptionPreview: (payload) => previewCalls.push(["send", payload]),
        completeTranscriptionPreview: (text) => previewCalls.push(["complete", text]),
        hideTranscriptionPreview: () => previewCalls.push(["hide"]),
      },
      { get: (value, property) => (property in value ? value[property] : anything()) }
    ),
  };
  target = new Proxy(fake, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
  Ctor.prototype.setupHandlers.call(withDevicePolicy(target));
  await target.refreshEffectivePolicy(event);
});

test.after(async () => {
  await handlers.get("dictation-realtime-stop")();
  await new Promise((resolve) => httpServer.close(resolve));
  httpServer.closeAllConnections?.();
  Module._load = originalLoad;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

const liveOptions = (extra = {}) => ({
  provider: "orukeet",
  mode: "byok",
  model: "orukeet-v0.1.0",
  baseUrl,
  transcriptionMode: "self-hosted",
  liveProtocol: VOICE_STT_V2_PROTOCOL,
  legacyStreaming: false,
  keyterms: ["OpenWhispr"],
  ...extra,
});

const until = async (condition) => {
  for (let i = 0; i < 200 && !condition(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(condition(), "condition never held");
};

async function resetServer({ v2 = true, missingStatus = 404 } = {}) {
  await handlers.get("dictation-realtime-stop")();
  // A connection test forgets what was learned about the server.
  server.v2 = true;
  await handlers.get("check-self-hosted-streaming")(event, { baseUrl, live: true });
  Object.assign(server, { v2, missingStatus, upgrades: [], modelsRequests: 0 });
  messages.length = 0;
}

test("a live dictation streams to /ws/stream; its partials and VAD go to the HUD channel only", async () => {
  await resetServer();
  const start = await handlers.get("dictation-realtime-start")(event, liveOptions());
  assert.equal(start.success, true);
  assert.ok(target._dictationStreaming instanceof VoiceSttStreaming);
  assert.deepEqual(server.upgrades, ["/ws/stream"]);

  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  await until(
    () => messages.filter(([channel]) => channel === "dictation-realtime-live").length >= 2
  );
  const final = await handlers.get("dictation-realtime-finalize")(event);

  assert.equal(final.success, true);
  assert.equal(final.text, "v2 heard 640 bytes");
  assert.equal(final.liveProtocol, VOICE_STT_V2_PROTOCOL);
  const live = messages.filter(([channel]) => channel === "dictation-realtime-live");
  assert.deepEqual(live.slice(0, 2), [
    ["dictation-realtime-live", { kind: "vad", speaking: true, prob: 0.8 }],
    [
      "dictation-realtime-live",
      { kind: "partial", text: "live words", stable: "live", unstable: "words", seq: 1 },
    ],
  ]);
  assert.equal(
    messages.some(([channel]) => channel === "dictation-realtime-partial"),
    false,
    "a live partial is never sent where a failed final could paste it"
  );
  const status = await handlers.get("get-self-hosted-stream-status")();
  assert.equal(status.outcome, "streamed");
});

test("a server without the live stream fails the start once, then without a handshake", async () => {
  await resetServer({ v2: false });
  const first = await handlers.get("dictation-realtime-start")(event, liveOptions());
  assert.equal(first.success, false);
  assert.equal(first.code, "LIVE_STREAM_UNSUPPORTED");
  assert.deepEqual(server.upgrades, ["/ws/stream"]);

  const second = await handlers.get("dictation-realtime-start")(event, liveOptions());
  assert.equal(second.code, "LIVE_STREAM_UNSUPPORTED");
  assert.deepEqual(server.upgrades, ["/ws/stream"], "remembered: no second handshake");
});

test("Starlette's 403 for a missing route is settled through /v1/models and remembered", async () => {
  await resetServer({ v2: false, missingStatus: 403 });
  const first = await handlers.get("dictation-realtime-start")(event, liveOptions());
  assert.equal(first.code, "LIVE_STREAM_UNSUPPORTED");
  assert.equal(server.modelsRequests, 1);
  const second = await handlers.get("dictation-realtime-start")(event, liveOptions());
  assert.equal(second.code, "LIVE_STREAM_UNSUPPORTED");
  assert.deepEqual(server.upgrades, ["/ws/stream"]);
});

test("with the v1 switch on too, a server without the live stream streams over v1 next time", async () => {
  await resetServer({ v2: false });
  const options = liveOptions({ legacyStreaming: true });
  const first = await handlers.get("dictation-realtime-start")(event, options);
  assert.equal(first.code, "LIVE_STREAM_UNSUPPORTED", "this recording uploads instead");

  const second = await handlers.get("dictation-realtime-start")(event, options);
  assert.equal(second.success, true);
  const streaming = target._dictationStreaming;
  assert.ok(streaming instanceof OrukeetStreaming);
  assert.equal(streaming instanceof VoiceSttStreaming, false);
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(320));
  const final = await handlers.get("dictation-realtime-finalize")(event);
  assert.equal(final.text, "v1 heard 320 bytes");
  assert.deepEqual(server.upgrades, ["/ws/stream", "/v1/audio/transcriptions/stream"]);
});

test("the connection test reports the live stream and forgets an old 'unsupported'", async () => {
  await resetServer({ v2: false });
  await handlers.get("dictation-realtime-start")(event, liveOptions());

  const before = await handlers.get("check-self-hosted-streaming")(event, { baseUrl, live: true });
  assert.equal(before.live.ok, false);
  assert.equal(before.live.error, "not_supported");

  // The server is upgraded.
  server.v2 = true;
  const after = await handlers.get("check-self-hosted-streaming")(event, { baseUrl, live: true });
  assert.equal(after.live.ok, true);
  assert.equal(after.live.version, "2.0.0");
  assert.equal(after.stream.ok, true);
  const start = await handlers.get("dictation-realtime-start")(event, liveOptions());
  assert.equal(start.success, true);
  assert.ok(target._dictationStreaming instanceof VoiceSttStreaming);
});

test("a warm live connection is reused by the start it was opened for", async () => {
  await resetServer();
  await handlers.get("dictation-realtime-warmup")(event, liveOptions());
  const warm = target._dictationStreaming;
  assert.ok(warm instanceof VoiceSttStreaming);
  const start = await handlers.get("dictation-realtime-start")(event, liveOptions());
  assert.equal(start.success, true);
  assert.equal(target._dictationStreaming, warm);
  assert.deepEqual(server.upgrades, ["/ws/stream"]);
});

test("the ghost HUD's events reach the pill in order, sanitized, and never after its final", async () => {
  await handlers.get("hide-dictation-preview")();
  previewCalls.length = 0;
  const update = handlers.get("update-dictation-live-preview");

  await update(event, { kind: "vad", speaking: true, prob: 0.9 });
  assert.deepEqual(previewCalls, [], "VAD before any words doesn't open the HUD");

  await update(event, {
    kind: "partial",
    text: "hi there",
    stable: "hi",
    unstable: "there",
    seq: 1,
  });
  await update(event, { kind: "vad", speaking: "yes" });
  await update(event, { kind: "partial", text: "   ", stable: "", unstable: "", seq: 2 });
  await update(event, { kind: "nonsense" });
  await update(event, null);
  await update(event, {
    kind: "partial",
    text: "x".repeat(5000),
    stable: 7,
    unstable: "",
    seq: 1.5,
  });
  await handlers.get("complete-dictation-preview")(event, { text: "Hi there." });

  assert.deepEqual(previewCalls.slice(0, 2), [
    ["show", { kind: "partial", text: "hi there", stable: "hi", unstable: "there", seq: 1 }],
    ["send", { kind: "vad", speaking: false }],
  ]);
  const [kind, long] = previewCalls[2];
  assert.equal(kind, "show");
  assert.equal(long.text.length, 4000, "an oversized partial is cut to its newest words");
  assert.equal(long.stable, "");
  assert.equal(long.seq, undefined);
  assert.deepEqual(previewCalls[3], ["complete", "Hi there."]);
  assert.equal(previewCalls.length, 4);

  await handlers.get("hide-dictation-preview")();
  previewCalls.length = 0;
  await update(event, { kind: "vad", speaking: true });
  assert.deepEqual(previewCalls, [], "a dismissed HUD's VAD doesn't reach the pill");
});
