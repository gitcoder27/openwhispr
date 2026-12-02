const { OrukeetStreaming, streamingUrl, BYTES_PER_SECOND } = require("./orukeetStreaming");

// voice-stt's v2 live stream (PROTOCOL.md in the voice-stt repository):
//
//   client → server   upgrade to /ws/stream, subprotocol "voice-stt.v2"
//   server → client   {"type":"ready", "protocol":"voice-stt.v2", "sample_rate":16000, …}
//   client → server   {"type":"start", "priority":"dictation", "client":"openwhispr", …}
//   client → server   16 kHz mono PCM16 binary frames
//   server → client   {"type":"vad", speaking, prob} / {"type":"partial", text,
//                     stable_text, unstable_text, seq} while the user speaks
//   client → server   {"type":"stop"} on release
//   server → client   {"type":"final", text, raw_text, latency_ms, …}
//
// Partials only ever reach the live HUD: the transcript that is pasted is the
// final, or, when there is none, an upload of the kept recording.
const VOICE_STT_V2_PROTOCOL = "voice-stt.v2";
const LIVE_STREAM_PATH = "/ws/stream";
const CLIENT_LABEL = "openwhispr";
const PRIORITY = Object.freeze({ DICTATION: "dictation", MEETING: "meeting" });
const MAX_LEXICON_TERMS = 200;
const MAX_LEXICON_TERM_LENGTH = 64;
// The server keeps a socket open after the user's final, so a recording that
// outlives this would be cut into a second utterance. One recording is one
// utterance: past this the upload is the fallback, as on the v1 stream.
const MAX_UTTERANCE_SECONDS = 600;

// Error codes the start result carries, so the renderer and the support cache
// can tell a server without the live stream from one that refused this request.
const LIVE_STREAM_CODES = Object.freeze({
  UNSUPPORTED: "LIVE_STREAM_UNSUPPORTED",
  REFUSED: "LIVE_STREAM_REFUSED",
  UNAUTHORIZED: "LIVE_STREAM_UNAUTHORIZED",
  NOT_READY: "LIVE_STREAM_NOT_READY",
  FAILED: "LIVE_STREAM_FAILED",
});

// Server errors that end the stream. The rest (a frame with half a sample, a
// config field the server didn't take) leave the stream running.
const FATAL_SERVER_ERRORS = new Set(["not_ready", "server_error"]);

/**
 * The live stream's address on the user's server. Same rules as the v1
 * stream (HTTPS unless loopback, no credentials or query in the address); a
 * pasted /ws/stream or /v2/stream path is taken as the server's root.
 */
function liveStreamUrl(baseUrl) {
  const parsed = new URL(baseUrl);
  parsed.pathname = parsed.pathname.replace(/\/(?:ws|v2)\/stream\/?$/, "");
  const url = new URL(streamingUrl(parsed.toString()));
  url.pathname =
    url.pathname.replace(/\/v1\/audio\/transcriptions\/stream$/, "") + LIVE_STREAM_PATH;
  return url.toString();
}

const statusOf = (error) => {
  const match = /Unexpected server response: (\d{3})/.exec(String(error?.message || ""));
  return match ? Number(match[1]) : null;
};

/**
 * What a failed connect means for the next recording. A 404 or a server that
 * answers without the v2 subprotocol has no live stream; a 403 is ambiguous,
 * since Starlette answers both an unknown WebSocket route and a refused key
 * with one, so the caller settles it against the HTTP endpoints.
 */
function classifyLiveStreamError(error) {
  if (Object.values(LIVE_STREAM_CODES).includes(error?.code)) return error.code;
  const status = statusOf(error);
  if (status === 404 || status === 405 || status === 426) return LIVE_STREAM_CODES.UNSUPPORTED;
  if (status === 401) return LIVE_STREAM_CODES.UNAUTHORIZED;
  if (status === 403) return LIVE_STREAM_CODES.REFUSED;
  if (/subprotocol/i.test(String(error?.message || ""))) return LIVE_STREAM_CODES.UNSUPPORTED;
  return null;
}

function lexiconTerms(keyterms) {
  if (!Array.isArray(keyterms)) return [];
  const seen = new Set();
  const terms = [];
  for (const term of keyterms) {
    if (typeof term !== "string") continue;
    const trimmed = term.trim();
    if (!trimmed || trimmed.length > MAX_LEXICON_TERM_LENGTH) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(trimmed);
    if (terms.length >= MAX_LEXICON_TERMS) break;
  }
  return terms;
}

const finiteOrUndefined = (value) => (Number.isFinite(value) && value >= 0 ? value : undefined);

// A v2 dictation stream. It keeps OrukeetStreaming's buffering, upload caps,
// keepalive, liveness, timeouts and failure handling, so main's dictation
// plumbing (warm reuse, finalize, retire, idle close) treats both alike.
class VoiceSttStreaming extends OrukeetStreaming {
  constructor({ priority = PRIORITY.DICTATION, ...options } = {}) {
    // A busy server queues the final behind other work by priority instead of
    // refusing it, so there is no capacity retry.
    super({ retryCapacity: false, ...options });
    this.priority = priority;
    this.liveProtocol = VOICE_STT_V2_PROTOCOL;
    this.lastPartialSeq = 0;
    this.speaking = false;
  }

  async connect({ baseUrl, apiKey = "", headers = {}, keyterms } = {}) {
    if (this.intentionalClose || this.failure || this.ws) {
      throw new Error("Create a new voice-stt adapter for each recording");
    }
    const url = liveStreamUrl(baseUrl);
    this.pipeline = false;
    this.requireAccountLimits = false;
    const lexicon = lexiconTerms(keyterms);
    this.startMessage = {
      type: "start",
      priority: this.priority,
      client: CLIENT_LABEL,
      sample_rate: 16000,
      partials: true,
      vad_events: true,
      ...(lexicon.length ? { lexicon } : {}),
    };
    this.beginConnecting();
    const socketHeaders = new Headers(headers);
    // A keyless server is allowed: v2 authenticates only when the server has a key.
    if (apiKey) socketHeaders.set("Authorization", `Bearer ${apiKey}`);
    this.ws = this.createSocket(
      url,
      {
        headers: Object.fromEntries(socketHeaders),
        perMessageDeflate: false,
        handshakeTimeout: this.timeoutMs,
        maxPayload: 1024 * 1024,
      },
      [VOICE_STT_V2_PROTOCOL]
    );
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          this.fail(
            Object.assign(new Error("voice-stt live stream connection timed out"), {
              code: LIVE_STREAM_CODES.FAILED,
            })
          ),
        this.timeoutMs
      );
      this.connectResolve = () => {
        clearTimeout(timer);
        resolve();
      };
      this.connectReject = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      this.ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        try {
          this.handleMessage(JSON.parse(data.toString()));
        } catch (error) {
          this.fail(error);
        }
      });
      this.ws.on("error", (error) => this.fail(error));
      this.ws.on("close", () => {
        if (!this.intentionalClose)
          this.fail(new Error("voice-stt live stream closed before completion"));
        this.isConnected = false;
      });
    });
  }

  handleMessage(message) {
    if (this.intentionalClose || this.failure || !message || typeof message !== "object") return;
    switch (message.type) {
      case "ready":
        return this.handleReady(message);
      case "vad":
        if (!this.isConnected || this.result || typeof message.speaking !== "boolean") return;
        this.speaking = message.speaking;
        this.onVad?.({
          speaking: message.speaking,
          prob: Number.isFinite(message.prob) ? Math.min(1, Math.max(0, message.prob)) : null,
        });
        return;
      case "partial":
        return this.handlePartial(message);
      case "final":
        return this.handleFinal(message);
      case "error":
        if (FATAL_SERVER_ERRORS.has(message.code)) {
          throw Object.assign(
            new Error(message.message || `voice-stt live stream failed: ${message.code}`),
            {
              code:
                message.code === "not_ready"
                  ? LIVE_STREAM_CODES.NOT_READY
                  : LIVE_STREAM_CODES.FAILED,
            }
          );
        }
        this.onServerNotice?.({ code: String(message.code || "unknown").slice(0, 40) });
        return;
      default:
        // started, configured, pong, cancelled: nothing to act on.
        return;
    }
  }

  handleReady(message) {
    if (this.isConnected) throw new Error("Duplicate voice-stt ready message");
    if (message.protocol !== VOICE_STT_V2_PROTOCOL) {
      throw Object.assign(new Error("Server does not speak the voice-stt v2 live protocol"), {
        code: LIVE_STREAM_CODES.UNSUPPORTED,
      });
    }
    if (
      message.sample_rate !== 16000 ||
      message.encoding !== "pcm_s16le" ||
      message.channels !== 1 ||
      !Number.isFinite(message.max_seconds) ||
      message.max_seconds <= 0
    ) {
      throw Object.assign(new Error("voice-stt server does not take mono 16 kHz PCM"), {
        code: LIVE_STREAM_CODES.UNSUPPORTED,
      });
    }
    this.serverVersion = typeof message.version === "string" ? message.version.slice(0, 40) : null;
    if (typeof message.model === "string") this.currentModel = message.model.slice(0, 120);
    this.maxAudioBytes = Math.min(message.max_seconds, MAX_UTTERANCE_SECONDS) * BYTES_PER_SECOND;
    this.isConnected = true;
    this.connecting = false;
    // `start` goes ahead of any buffered audio: a frame that reached the
    // server first would open the utterance, and the server refuses a start
    // on an utterance that already has audio.
    this.sendControl(this.startMessage);
    if (this.failure) return;
    for (const data of this.pendingAudio) this.writeAudio(data);
    this.pendingAudio = [];
    this.pendingBytes = 0;
    this.connectResolve?.();
    this.connectResolve = this.connectReject = null;
    this.keepAlive = setInterval(() => {
      if (this.isConnected) this.sendControl({ type: "ping" });
    }, 15000);
    this.keepAlive.unref?.();
    this.startLivenessCheck();
  }

  handlePartial(message) {
    if (!this.isConnected || this.result) return;
    const seq = Number.isInteger(message.seq) ? message.seq : null;
    // Partials can overtake each other only across a reconnect, which this
    // client never does; still, an older one must never replace a newer one.
    if (seq !== null) {
      if (seq <= this.lastPartialSeq) return;
      this.lastPartialSeq = seq;
    }
    const stable = typeof message.stable_text === "string" ? message.stable_text : "";
    const unstable = typeof message.unstable_text === "string" ? message.unstable_text : "";
    const text =
      typeof message.text === "string"
        ? message.text
        : [stable, unstable].filter(Boolean).join(" ");
    this.onLivePartial?.({ text, stable, unstable, seq });
  }

  handleFinal(message) {
    // A duplicate final must never result in a second paste.
    if (this.result) return;
    if (typeof message.text !== "string") throw new Error("Unexpected voice-stt final transcript");
    if (!this.finalResolve) {
      // The server ended an utterance on its own (an endpoint, or its length
      // cap). The final at stop would then hold only what came after, pasted
      // as if it were everything, so the recording uploads instead. An empty
      // one lost nothing.
      if (!message.text.trim()) return;
      throw Object.assign(new Error("voice-stt ended the utterance before the recording stopped"), {
        code: LIVE_STREAM_CODES.FAILED,
      });
    }
    if (Number.isInteger(message.seq)) this.lastPartialSeq = message.seq;
    this.result = {
      text: message.text,
      rawText: typeof message.raw_text === "string" ? message.raw_text : undefined,
      model: typeof message.model === "string" ? message.model : this.currentModel,
      audioBytesSent: this.audioBytesSent,
      latencyMs: finiteOrUndefined(message.latency_ms),
      inferenceMs: finiteOrUndefined(message.inference_ms),
      queueMs: finiteOrUndefined(message.queue_ms),
      liveProtocol: VOICE_STT_V2_PROTOCOL,
    };
    this.settleFinal();
  }

  commitMessage() {
    return { type: "stop" };
  }

  fail(error) {
    if (!this.failure && !this.result && error && !error.code) {
      const code = classifyLiveStreamError(error);
      if (code) error.code = code;
    }
    super.fail(error);
  }

  async disconnect() {
    // A cancelled recording tells the server to drop its utterance rather
    // than leave it to notice the closed socket.
    if (this.isConnected && !this.result && this.audioBytesSent > 0) {
      try {
        this.ws.send(JSON.stringify({ type: "cancel" }));
      } catch {
        // Closing anyway.
      }
    }
    return super.disconnect();
  }
}

module.exports = {
  VoiceSttStreaming,
  VOICE_STT_V2_PROTOCOL,
  LIVE_STREAM_PATH,
  LIVE_STREAM_CODES,
  PRIORITY,
  liveStreamUrl,
  classifyLiveStreamError,
  lexiconTerms,
};
