const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

// The ghost-text HUD a self-hosted voice-stt v2 stream drives in the dictation
// pill: the pure reducer, the panel hook's ghost mode, and the panel's markup.

async function loadGhostText() {
  return import("../../src/utils/liveGhostText.ts");
}

test("a partial splits into the server's stable part and ghost tail", async () => {
  const { splitGhostText } = await loadGhostText();
  assert.deepEqual(splitGhostText("hello wor", "hello", "wor"), {
    stable: "hello",
    unstable: "wor",
  });
  assert.deepEqual(splitGhostText("hello world", "hello", ""), {
    stable: "hello",
    unstable: "world",
  });
  assert.deepEqual(splitGhostText("  all  tail ", "", ""), { stable: "", unstable: "all tail" });
  assert.deepEqual(splitGhostText(null, undefined, 3), { stable: "", unstable: "" });
});

test("the reducer keeps the newest partial, tracks VAD, and freezes on the final", async () => {
  const { EMPTY_LIVE_HUD, reduceLiveHud, liveHudText } = await loadGhostText();
  let state = reduceLiveHud(EMPTY_LIVE_HUD, {
    kind: "partial",
    text: "the quick",
    stable: "the",
    unstable: "quick",
    seq: 2,
  });
  assert.equal(liveHudText(state), "the quick");
  assert.equal(state.seq, 2);

  const stale = reduceLiveHud(state, {
    kind: "partial",
    text: "old",
    stable: "",
    unstable: "old",
    seq: 1,
  });
  assert.equal(stale, state, "an older partial never puts its words back");

  state = reduceLiveHud(state, { kind: "vad", speaking: true });
  assert.equal(state.speaking, true);
  assert.equal(reduceLiveHud(state, { kind: "vad", speaking: true }), state);

  state = reduceLiveHud(state, { kind: "final", text: "The quick fox." });
  assert.deepEqual(
    {
      stable: state.stable,
      unstable: state.unstable,
      speaking: state.speaking,
      final: state.final,
    },
    { stable: "The quick fox.", unstable: "", speaking: false, final: true }
  );
  assert.equal(
    reduceLiveHud(state, { kind: "partial", text: "late", unstable: "late", seq: 9 }),
    state,
    "a partial after the final changes nothing"
  );
  assert.equal(reduceLiveHud(state, { kind: "vad", speaking: true }), state);
  assert.equal(reduceLiveHud(state, { kind: "reset" }), EMPTY_LIVE_HUD);
  assert.equal(reduceLiveHud(state, { kind: "bogus" }), state);
});

test("a partial without a sequence number still advances", async () => {
  const { EMPTY_LIVE_HUD, reduceLiveHud } = await loadGhostText();
  const first = reduceLiveHud(EMPTY_LIVE_HUD, { kind: "partial", text: "a" });
  const second = reduceLiveHud(first, { kind: "partial", text: "a b" });
  assert.equal(second.unstable, "a b");
  assert.equal(second.seq, 2);
});

test("the split is taken against the text on screen, which may lag the HUD state", async () => {
  const { ghostPartsFor } = await loadGhostText();
  assert.deepEqual(ghostPartsFor("hello world again", "hello world"), {
    stable: "hello world",
    unstable: "again",
  });
  // The screen still shows an older line than the newest stable part.
  assert.deepEqual(ghostPartsFor("hello wor", "hello world again"), {
    stable: "hello",
    unstable: "wor",
  });
  assert.deepEqual(ghostPartsFor("hello world", "hello world again"), {
    stable: "hello world",
    unstable: "",
  });
  assert.deepEqual(ghostPartsFor("The quick fox.", "The quick fox."), {
    stable: "The quick fox.",
    unstable: "",
  });
  assert.deepEqual(ghostPartsFor("totally different", "hello"), {
    stable: "",
    unstable: "totally different",
  });
  assert.deepEqual(ghostPartsFor("anything", ""), { stable: "", unstable: "anything" });
});

function captureClock(t) {
  const original = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  const timers = new Map();
  let time = 0;
  let nextId = 1;
  globalThis.setTimeout = (callback, delay = 0) => {
    const id = nextId++;
    timers.set(id, { at: time + delay, delay, callback });
    return id;
  };
  globalThis.clearTimeout = (id) => timers.delete(id);
  globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(time), 16);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  t.after(() => Object.assign(globalThis, original));
  return {
    pendingDelays: () => [...timers.values()].map((timer) => timer.delay),
    advance: async (duration) => {
      const end = time + duration;
      for (let steps = 0; steps < 1000; steps += 1) {
        const next = [...timers]
          .filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) {
          time = end;
          return;
        }
        const [id, timer] = next;
        time = timer.at;
        timers.delete(id);
        await React.act(async () => {
          // Not awaited: an async measurement callback waits on a frame this
          // clock advances only in a later step.
          timer.callback();
        });
      }
      assert.fail("clock did not settle");
    },
  };
}

async function mountPanel(t, initialProps = {}) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const listeners = new Map();
  installBrowserGlobals(t, {
    window: {
      electronAPI: Object.fromEntries(
        [
          "onPreviewText",
          "onPreviewAppend",
          "onPreviewResult",
          "onPreviewHide",
          "onPreviewLive",
        ].map((method) => [
          method,
          (listener) => {
            listeners.set(method, listener);
            return () => listeners.delete(method);
          },
        ])
      ),
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-live-ghost-hud-test-" });
  const { useLiveTranscriptPanel } = await vite.ssrLoadModule("/hooks/useLiveTranscriptPanel.js");
  let props = {
    resizeToContent: async () => ({ success: true }),
    onWillOpen: () => {},
    isRecording: true,
    isProcessing: false,
    isAssistantVoice: false,
    ...initialProps,
  };
  let panel;
  function Harness() {
    panel = useLiveTranscriptPanel(props);
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  return {
    getPanel: () => panel,
    emit: async (method, payload) => {
      assert.ok(listeners.has(method), `missing listener ${method}`);
      await React.act(async () => listeners.get(method)(payload));
    },
    rerender: async (next) => {
      props = { ...props, ...next };
      await React.act(async () => root.render(React.createElement(Harness)));
    },
  };
}

test("live partials open the panel as a ghost HUD with the stable split and VAD", async (t) => {
  const { getPanel, emit } = await mountPanel(t);
  const clock = captureClock(t);

  await emit("onPreviewLive", { kind: "vad", speaking: true });
  assert.equal(getPanel().ghost, false, "VAD alone doesn't open the HUD");
  assert.equal(getPanel().openRef.current, false);

  await emit("onPreviewLive", {
    kind: "partial",
    text: "send the report",
    stable: "send the",
    unstable: "report",
    seq: 1,
  });
  await emit("onPreviewLive", { kind: "vad", speaking: true });
  await clock.advance(2400);

  const panel = getPanel();
  assert.equal(panel.ghost, true);
  assert.equal(panel.open, true);
  assert.equal(panel.phase, "live");
  assert.equal(panel.text, "send the report");
  assert.equal(panel.hud.stable, "send the");
  assert.equal(panel.hud.speaking, true);

  await emit("onPreviewLive", { kind: "partial", text: "stale", unstable: "stale", seq: 1 });
  await clock.advance(200);
  assert.equal(getPanel().text, "send the report", "a stale partial is dropped");
});

test("the HUD's final text replaces the ghost tail and closes sooner than the classic panel", async (t) => {
  const { getPanel, emit } = await mountPanel(t);
  const clock = captureClock(t);
  await emit("onPreviewLive", {
    kind: "partial",
    text: "send it",
    stable: "",
    unstable: "send it",
    seq: 1,
  });
  await clock.advance(2400);

  await emit("onPreviewResult", { text: "Send it." });
  assert.equal(getPanel().phase, "final");
  assert.equal(getPanel().hud.final, true);
  assert.equal(getPanel().hud.stable, "Send it.");
  assert.ok(clock.pendingDelays().includes(1500), "the ghost HUD hides 1.5 s after its final");
  assert.equal(clock.pendingDelays().includes(4000), false);

  await emit("onPreviewLive", { kind: "partial", text: "late", unstable: "late", seq: 5 });
  assert.equal(getPanel().hud.stable, "Send it.", "a late partial can't cover the final");

  await clock.advance(1500 + 400);
  assert.equal(getPanel().mounted, false);
  assert.equal(getPanel().ghost, false, "closing clears the ghost mode");
});

test("classic preview text turns ghost mode off; a back-to-back recording keeps the HUD, not its words", async (t) => {
  const { getPanel, emit, rerender } = await mountPanel(t);
  const clock = captureClock(t);
  await emit("onPreviewLive", { kind: "partial", text: "a", unstable: "a", seq: 1 });
  assert.equal(getPanel().ghost, true);
  await emit("onPreviewText", "from another provider");
  assert.equal(getPanel().ghost, false);
  assert.equal(getPanel().hud.seq, 0);

  await emit("onPreviewLive", { kind: "partial", text: "b", unstable: "b", seq: 3 });
  await emit("onPreviewLive", { kind: "vad", speaking: true });
  assert.equal(getPanel().ghost, true);
  await rerender({ isRecording: false });
  await rerender({ isRecording: true });
  assert.equal(
    getPanel().ghost,
    true,
    "an open HUD doesn't flash the classic panel's controls before the next partial"
  );
  assert.equal(getPanel().hud.seq, 0, "the next stream's seq 1 isn't stale");
  assert.equal(getPanel().hud.speaking, false);
  await emit("onPreviewLive", { kind: "partial", text: "next", unstable: "next", seq: 1 });
  assert.equal(getPanel().hud.unstable, "next");

  await emit("onPreviewHide");
  await clock.advance(400);
  assert.equal(getPanel().mounted, false);
  assert.equal(getPanel().ghost, false, "a hidden HUD leaves no ghost mode behind");
});

async function renderPanel(t, props) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-live-ghost-markup-" });
  const [{ default: i18next }, { initReactI18next }] = await Promise.all([
    vite.ssrLoadModule("i18next"),
    vite.ssrLoadModule("react-i18next"),
  ]);
  if (!i18next.isInitialized) {
    const translation = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../../src/locales/en/translation.json"), "utf8")
    );
    await i18next.use(initReactI18next).init({
      lng: "en",
      resources: { en: { translation } },
      interpolation: { escapeValue: false },
    });
  }
  const { LiveTranscriptPanel } = await vite.ssrLoadModule(
    "/components/dictation/LiveTranscriptPanel.tsx"
  );
  return renderToStaticMarkup(
    React.createElement(LiveTranscriptPanel, {
      text: "",
      measurementText: "",
      phase: "live",
      processing: false,
      controlsVisible: true,
      contentVisible: true,
      onCollapse: () => {},
      ...props,
    })
  );
}

test("the ghost HUD renders solid stable words, a ghost tail, a VAD dot and no controls", async (t) => {
  const markup = await renderPanel(t, {
    ghost: true,
    text: "send the report",
    measurementText: "send the report",
    stableText: "send the",
    speaking: true,
  });
  assert.match(markup, /<span class="live-ghost-stable">send the<\/span>/);
  assert.match(markup, /<span class="live-ghost-unstable">report<\/span>/);
  assert.match(markup, /class="live-ghost-vad" data-speaking="true"/);
  assert.equal(/<button/.test(markup), false, "nothing in the HUD takes a click or focus");
  assert.match(markup, /data-live-ghost/);
  assert.match(markup, /pointer-events-none/);
});

test("the ghost HUD's final reads solid and stops the VAD pulse", async (t) => {
  const markup = await renderPanel(t, {
    ghost: true,
    phase: "final",
    text: "Send the report.",
    stableText: "Send the report.",
    speaking: true,
  });
  assert.match(markup, /<span class="live-ghost-stable">Send the report\.<\/span>/);
  assert.equal(/live-ghost-unstable">/.test(markup), false);
  assert.match(markup, /data-speaking="false" data-final="true"/);
});

test("without the live stream the classic panel keeps its controls", async (t) => {
  const markup = await renderPanel(t, { text: "classic words", measurementText: "classic words" });
  assert.match(markup, /<button/);
  assert.equal(/live-ghost/.test(markup), false);
});
