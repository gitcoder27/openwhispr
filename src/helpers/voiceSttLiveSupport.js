const { LIVE_STREAM_CODES } = require("./voiceSttStreaming");

// Which self-hosted servers have no voice-stt v2 live stream, so a dictation
// skips straight to the upload (or the v1 stream) instead of paying a failed
// handshake each time. Remembered per address and saved-key generation, for
// a while only: a server can be upgraded without the app noticing, and
// Settings' connection test forgets it at once.
const UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
const SETTLE_TIMEOUT_MS = 3000;

function createLiveStreamSupport({ ttlMs = UNSUPPORTED_TTL_MS, now = () => Date.now() } = {}) {
  const unsupportedUntil = new Map();
  const keyOf = (baseUrl, generation) => JSON.stringify([String(baseUrl || "").trim(), generation]);
  return {
    isUnsupported(baseUrl, generation) {
      const key = keyOf(baseUrl, generation);
      const until = unsupportedUntil.get(key);
      if (until === undefined) return false;
      if (until > now()) return true;
      unsupportedUntil.delete(key);
      return false;
    },
    markUnsupported(baseUrl, generation) {
      unsupportedUntil.set(keyOf(baseUrl, generation), now() + ttlMs);
    },
    forget(baseUrl) {
      const prefix = JSON.stringify([String(baseUrl || "").trim()]).slice(0, -1);
      for (const key of unsupportedUntil.keys()) {
        if (baseUrl === undefined || key.startsWith(prefix)) unsupportedUntil.delete(key);
      }
    },
  };
}

/**
 * Settles a 403 on the live stream. Starlette answers a WebSocket route it
 * doesn't have with 403, the same status voice-stt uses for a refused key, so
 * the HTTP endpoint is asked with the same key: accepted there means the
 * server has no live stream; refused there means the key is wrong.
 */
async function settleRefusedLiveStream({
  modelsUrl,
  apiKey,
  headers = {},
  fetchImpl = fetch,
  timeoutMs = SETTLE_TIMEOUT_MS,
}) {
  try {
    const response = await fetchImpl(modelsUrl, {
      headers: { ...headers, ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (response.status === 401 || response.status === 403) return LIVE_STREAM_CODES.UNAUTHORIZED;
    if (response.ok) return LIVE_STREAM_CODES.UNSUPPORTED;
  } catch {
    // Unreachable now: leave it unsettled, so nothing is remembered.
  }
  return LIVE_STREAM_CODES.REFUSED;
}

module.exports = { createLiveStreamSupport, settleRefusedLiveStream, UNSUPPORTED_TTL_MS };
