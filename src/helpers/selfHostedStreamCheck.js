const { OrukeetStreaming, streamingUrl } = require("./orukeetStreaming");
const { VoiceSttStreaming, LIVE_STREAM_CODES } = require("./voiceSttStreaming");

// Settings → Self-hosted → Test connection: asks the server the same two
// questions a dictation would, and how long each took. Main process only, so
// the key never reaches the renderer.
const CHECK_TIMEOUT_MS = 8000;

function modelsUrl(baseUrl) {
  const url = new URL(streamingUrl(baseUrl));
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = url.pathname.replace(/\/audio\/transcriptions\/stream$/, "/models");
  return url.toString();
}

// Error codes the panel words; anything unrecognised reads as unreachable.
function classifyStreamError(error) {
  const message = String(error?.message || "");
  if (/\b(401|403)\b/.test(message)) return "unauthorized";
  if (/timed out/i.test(message)) return "timeout";
  if (/HTTPS|credentials or query|Invalid URL/i.test(message)) return "invalid_url";
  if (/does not support|ready message|Unexpected server response: 404/i.test(message)) {
    return "not_supported";
  }
  return "unreachable";
}

async function checkHttp({ baseUrl, apiKey, headers, fetchImpl, now }) {
  const started = now();
  try {
    const response = await fetchImpl(modelsUrl(baseUrl), {
      headers: { ...headers, ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    const ms = Math.round(now() - started);
    if (response.status === 401 || response.status === 403) {
      return { ok: false, ms, status: response.status, error: "unauthorized" };
    }
    return {
      ok: response.ok,
      ms,
      status: response.status,
      error: response.ok ? null : "http_error",
    };
  } catch (error) {
    const ms = Math.round(now() - started);
    return { ok: false, ms, status: null, error: classifyStreamError(error) };
  }
}

async function checkStream({ baseUrl, apiKey, headers, createStreaming, now }) {
  if (!apiKey) return { ok: false, ms: null, error: "key_missing" };
  const started = now();
  const streaming = createStreaming();
  try {
    await streaming.connect({ apiKey, baseUrl, headers });
    return { ok: true, ms: Math.round(now() - started), error: null };
  } catch (error) {
    return { ok: false, ms: Math.round(now() - started), error: classifyStreamError(error) };
  } finally {
    // No audio was sent, so this closes without a commit.
    await streaming.disconnect().catch(() => {});
  }
}

// voice-stt v2's live stream. A server without it, or one that answers the
// handshake with an ambiguous 403 while its HTTP endpoint takes the key, reads
// as not supported, which dictation also detects by itself and falls back from.
async function checkLiveStream({ baseUrl, apiKey, headers, createLiveStreaming, now, http }) {
  const started = now();
  const streaming = createLiveStreaming();
  try {
    await streaming.connect({ apiKey, baseUrl, headers });
    return {
      ok: true,
      ms: Math.round(now() - started),
      error: null,
      version: streaming.serverVersion ?? null,
    };
  } catch (error) {
    const ms = Math.round(now() - started);
    const code = error?.code;
    let reason;
    if (code === LIVE_STREAM_CODES.UNSUPPORTED) reason = "not_supported";
    else if (code === LIVE_STREAM_CODES.UNAUTHORIZED) reason = "unauthorized";
    else if (code === LIVE_STREAM_CODES.REFUSED) {
      reason = http.ok
        ? "not_supported"
        : http.error === "unauthorized"
          ? "unauthorized"
          : "unreachable";
    } else if (code === LIVE_STREAM_CODES.NOT_READY) reason = "not_ready";
    else reason = classifyStreamError(error);
    return { ok: false, ms, error: reason, version: null };
  } finally {
    await streaming.disconnect().catch(() => {});
  }
}

async function checkSelfHostedStreaming({
  baseUrl,
  apiKey,
  headers = {},
  live = false,
  fetchImpl = fetch,
  createStreaming = () => new OrukeetStreaming({ timeoutMs: CHECK_TIMEOUT_MS }),
  createLiveStreaming = () => new VoiceSttStreaming({ timeoutMs: CHECK_TIMEOUT_MS }),
  now = () => performance.now(),
}) {
  const trimmedUrl = typeof baseUrl === "string" ? baseUrl.trim() : "";
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  try {
    streamingUrl(trimmedUrl);
  } catch (error) {
    const invalid = { ok: false, ms: null, error: classifyStreamError(error) };
    return {
      http: { ...invalid, status: null },
      stream: invalid,
      ...(live ? { live: { ...invalid, version: null } } : {}),
    };
  }
  const httpCheck = checkHttp({ baseUrl: trimmedUrl, apiKey: key, headers, fetchImpl, now });
  const [http, stream, liveResult] = await Promise.all([
    httpCheck,
    checkStream({ baseUrl: trimmedUrl, apiKey: key, headers, createStreaming, now }),
    live
      ? httpCheck.then((http) =>
          checkLiveStream({
            baseUrl: trimmedUrl,
            apiKey: key,
            headers,
            createLiveStreaming,
            now,
            http,
          })
        )
      : null,
  ]);
  return { http, stream, ...(liveResult ? { live: liveResult } : {}) };
}

module.exports = { checkSelfHostedStreaming, classifyStreamError, modelsUrl };
