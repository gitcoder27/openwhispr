const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createPolicyResponseError,
  toPolicyFailure,
} = require("../../src/helpers/policyResponseError");

const load = () => import("../../src/helpers/transcriptionFallback.js");

test("signed-in OpenWhispr Cloud falls back to cloud", async () => {
  const { resolveStreamingFallbackTarget } = await load();
  assert.equal(
    resolveStreamingFallbackTarget({
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      isSignedIn: true,
    }),
    "cloud"
  );
});

test("signed-out OpenWhispr Cloud skips rather than diverting to a leftover BYOK provider", async () => {
  const { resolveStreamingFallbackTarget } = await load();
  assert.equal(
    resolveStreamingFallbackTarget({
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      isSignedIn: false,
    }),
    "skip"
  );
});

test("BYOK mode falls back to the user's own provider", async () => {
  const { resolveStreamingFallbackTarget } = await load();
  assert.equal(
    resolveStreamingFallbackTarget({
      useLocalWhisper: false,
      cloudTranscriptionMode: "byok",
      isSignedIn: false,
    }),
    "byok"
  );
});

// A managed Orukeet session that the backend cannot or will not issue must
// start a batch recording instead of failing the dictation; denials the user
// has to act on keep surfacing.
const orukeetStart = (result) =>
  import("../../src/helpers/transcriptionFallback.js").then(({ resolveStreamingStartFallback }) =>
    resolveStreamingStartFallback({
      providerName: "orukeet",
      cloudTranscriptionMode: "openwhispr",
      result,
    })
  );

test("a disabled Orukeet rollout falls back to batch as feature_disabled", async () => {
  assert.equal(
    await orukeetStart({ success: false, code: "FEATURE_NOT_ENABLED", status: 403 }),
    "feature_disabled"
  );
});

test("a language exclusion keeps the feature_disabled batch fallback", async () => {
  // The start result the session route's 403 body becomes over IPC.
  const result = toPolicyFailure(
    createPolicyResponseError(
      403,
      {
        error: "Orukeet dictation is not enabled for this account",
        code: "FEATURE_NOT_ENABLED",
        reason: "language_unsupported",
      },
      "Orukeet session unavailable (403)"
    )
  );
  assert.equal(await orukeetStart(result), "feature_disabled");
});

test("an exhausted session mint window falls back to batch as rate_limited", async () => {
  assert.equal(
    await orukeetStart({ success: false, code: "RATE_LIMITED", status: 429 }),
    "rate_limited"
  );
});

test("an unavailable session service falls back to batch as session_unavailable", async () => {
  for (const status of [500, 502, 503, 504]) {
    assert.equal(await orukeetStart({ success: false, status }), "session_unavailable", status);
  }
});

test("a start that fails without a denial to act on falls back instead of losing the dictation", async () => {
  const failures = [
    // Network error.
    { success: false, code: "NETWORK_ERROR" },
    // The 10 s session request timeout, as it crosses IPC.
    toPolicyFailure(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    // WebSocket handshake failure or a rejected session body.
    { success: false, error: "Orukeet connection closed before completion" },
    { success: false, error: "Invalid Orukeet cloud session" },
    // A cookie-only session with no bearer for the managed route.
    { success: false, code: "AUTH_CONTEXT_UNVALIDATED", status: 0 },
    { success: false, status: 429 },
    { success: false },
  ];
  for (const result of failures) {
    assert.equal(await orukeetStart(result), "session_unavailable", JSON.stringify(result));
  }
});

test("denials the user must act on do not fall back", async () => {
  const denials = [
    { success: false, code: "AUTH_EXPIRED", status: 401 },
    { success: false, code: "AUTH_REQUIRED" },
    { success: false, code: "AUTH_CONTEXT_CHANGED", status: 0 },
    { success: false, code: "POLICY_MODE_BLOCKED", status: 403 },
    { success: false, code: "POLICY_UNRESOLVABLE", status: 403 },
    { success: false, code: "DEVICE_POLICY_BLOCKED" },
    { success: false, code: "ACCOUNT_REQUIRED", status: 403 },
    { success: false, code: "UPGRADE_REQUIRED", status: 426, minAppVersion: "2.0.0" },
    { success: false, code: "LIMIT_REACHED", status: 429 },
  ];
  for (const result of denials) {
    assert.equal(await orukeetStart(result), null, JSON.stringify(result));
  }
});

test("a custom Orukeet endpoint and managed Deepgram keep their session failures", async () => {
  const { resolveStreamingStartFallback } =
    await import("../../src/helpers/transcriptionFallback.js");
  const result = { success: false, status: 503 };
  assert.equal(
    resolveStreamingStartFallback({
      providerName: "orukeet",
      cloudTranscriptionMode: "byok",
      result,
    }),
    null
  );
  assert.equal(
    resolveStreamingStartFallback({
      providerName: "deepgram",
      cloudTranscriptionMode: "openwhispr",
      result,
    }),
    null
  );
});

test("a device policy's refusal is a policy refusal, so local fallback doesn't run", async () => {
  const { isTranscriptionPolicyRefusal } =
    await import("../../src/helpers/transcriptionFallback.js");
  assert.equal(isTranscriptionPolicyRefusal({ code: "DEVICE_POLICY_BLOCKED" }), true);
  assert.equal(isTranscriptionPolicyRefusal({ code: "POLICY_MODE_BLOCKED" }), true);
  assert.equal(isTranscriptionPolicyRefusal({ code: "NETWORK_POLICY_ERROR" }), false);
});

test("a refused Sarvam key or spent budget is shown at start instead of failing over", async () => {
  const { resolveStreamingStartFallback } = await load();
  const start = (code) =>
    resolveStreamingStartFallback({
      providerName: "sarvam",
      cloudTranscriptionMode: "byok",
      result: { success: false, code },
    });
  for (const code of [
    "API_KEY_MISSING",
    "PROVIDER_AUTH_FAILED",
    "PROVIDER_ACCESS_DENIED",
    "PROVIDER_QUOTA_EXHAUSTED",
  ])
    assert.equal(start(code), null, code);
  for (const code of [undefined, "PROVIDER_UNREACHABLE", "PROVIDER_TIMEOUT"])
    assert.equal(start(code), "session_unavailable", code);
});

const SELF_HOSTED = {
  useLocalWhisper: false,
  transcriptionMode: "self-hosted",
  remoteTranscriptionUrl: "https://stt.example.com",
};

test("a self-hosted server gets its own fallback upload, whatever cloud mode was left saved", async () => {
  const { resolveStreamingFallbackTarget } = await load();
  for (const cloudTranscriptionMode of ["openwhispr", "byok"]) {
    for (const isSignedIn of [true, false]) {
      assert.equal(
        resolveStreamingFallbackTarget({ ...SELF_HOSTED, cloudTranscriptionMode, isSignedIn }),
        "byok",
        `${cloudTranscriptionMode} signed ${isSignedIn ? "in" : "out"}`
      );
    }
  }
  // Without an address the self-hosted mode isn't in effect.
  assert.equal(
    resolveStreamingFallbackTarget({
      ...SELF_HOSTED,
      remoteTranscriptionUrl: " ",
      cloudTranscriptionMode: "openwhispr",
      isSignedIn: true,
    }),
    "cloud"
  );
});

test("a self-hosted stream that can't start keeps the capture for an upload", async () => {
  const { resolveStreamingStartFallback } = await load();
  const start = (result) =>
    resolveStreamingStartFallback({
      providerName: "orukeet",
      cloudTranscriptionMode: "byok",
      selfHosted: true,
      result,
    });
  for (const result of [
    { success: false, status: 503 },
    { success: false, error: "Orukeet connection closed before completion" },
    { success: false, error: "Unexpected server response: 401" },
    { success: false, code: "NETWORK_ERROR" },
    { success: false },
  ]) {
    assert.equal(start(result), "session_unavailable", JSON.stringify(result));
  }
  assert.equal(start({ success: false, code: "LIVE_STREAM_UNSUPPORTED" }), "live_unsupported");
  // Policy and account denials still surface.
  assert.equal(start({ success: false, code: "POLICY_MODE_BLOCKED" }), null);
  assert.equal(start({ success: false, code: "TRANSCRIPTION_CANCELLED" }), null);
});

test("isSelfHostedStream is the Orukeet route to a configured self-hosted server", async () => {
  const { isSelfHostedStream } = await load();
  assert.equal(isSelfHostedStream({ providerName: "orukeet", settings: SELF_HOSTED }), true);
  assert.equal(isSelfHostedStream({ providerName: "deepgram", settings: SELF_HOSTED }), false);
  assert.equal(
    isSelfHostedStream({
      providerName: "orukeet",
      settings: { ...SELF_HOSTED, transcriptionMode: "cloud" },
    }),
    false
  );
});
