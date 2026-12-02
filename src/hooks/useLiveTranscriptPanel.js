import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createLatestValueScheduler } from "../utils/latestValueScheduler";
import { EMPTY_LIVE_HUD, liveHudText, reduceLiveHud } from "../utils/liveGhostText";
import {
  getLiveTranscriptEntranceTimeline,
  LIVE_TRANSCRIPT_ENTRANCE_TIMING,
  LIVE_TRANSCRIPT_SURFACE_LIMITS,
  shouldOfferLiveTranscriptReopen,
} from "../helpers/voicePillPresentation";

const LIVE_TRANSCRIPT_RENDER_INTERVAL_MS = 50;
const LIVE_TRANSCRIPT_SHELL_GROW_MS = 180;
const LIVE_TRANSCRIPT_CLOSE_UNMOUNT_MS = 320;
const LIVE_TRANSCRIPT_FINAL_HIDE_MS = 4000;
// The ghost HUD's final text is already in the app it was dictated into, so
// it only lingers long enough to read as committed.
const LIVE_GHOST_FINAL_HIDE_MS = 1500;

/**
 * Owns the live transcript panel: its open/close/entrance choreography, the
 * buffered text scheduler, and the measure-then-reveal pipeline that keeps a
 * new transcript line from pushing the panel up before its BrowserWindow
 * catches up.
 */
export function useLiveTranscriptPanel({
  resizeToContent,
  onWillOpen,
  isRecording,
  isProcessing,
  isAssistantVoice,
}) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [text, setText] = useState("");
  const [measurementText, setMeasurementText] = useState("");
  const [phase, setPhase] = useState("listening");
  const [entrancePhase, setEntrancePhase] = useState("idle");
  const [manuallyCollapsed, setManuallyCollapsed] = useState(false);
  // A self-hosted voice-stt v2 stream drives the panel as a ghost-text HUD:
  // compact, click-through, no controls, stable words solid, the tail ghosted.
  const [ghost, setGhost] = useState(false);
  const [hud, setHud] = useState(EMPTY_LIVE_HUD);
  const ghostRef = useRef(false);
  const hudRef = useRef(EMPTY_LIVE_HUD);

  const openRef = useRef(open);
  const suppressedRef = useRef(false);
  const reopenEligibleRef = useRef(false);
  const closeTimerRef = useRef(null);
  const finalHideTimerRef = useRef(null);
  const finalHoldRef = useRef(false);
  const phaseRef = useRef("listening");
  const openFrameRef = useRef(null);
  const openPromiseRef = useRef(null);
  const openGenerationRef = useRef(0);
  const entranceTimersRef = useRef([]);
  const sourceTextRef = useRef("");
  const contentReadyRef = useRef(false);
  const textSchedulerRef = useRef(null);
  const resizePromiseRef = useRef(Promise.resolve({ success: true }));
  const measurementResizeRef = useRef({
    revision: null,
    promise: Promise.resolve({ success: true }),
  });
  const presentationGenerationRef = useRef(0);

  if (textSchedulerRef.current === null) {
    textSchedulerRef.current = createLatestValueScheduler(
      setMeasurementText,
      LIVE_TRANSCRIPT_RENDER_INTERVAL_MS
    );
  }

  useLayoutEffect(() => {
    openRef.current = open;
  }, [open]);

  useLayoutEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const requestHeight = useCallback(
    (height, revision = null) => {
      const resize = resizeToContent(height);
      resizePromiseRef.current = resize;
      if (revision !== null) {
        measurementResizeRef.current = { revision, promise: resize };
      }
      return resize;
    },
    [resizeToContent]
  );

  const updateText = useCallback((value, { immediate = false } = {}) => {
    sourceTextRef.current = value;
    if (contentReadyRef.current) {
      textSchedulerRef.current.push(value, { immediate });
    }
  }, []);

  const prepareBufferedText = useCallback(() => {
    textSchedulerRef.current.cancel();
    setMeasurementText(sourceTextRef.current);
  }, []);

  const resumeText = useCallback(() => {
    contentReadyRef.current = true;
    setMeasurementText(sourceTextRef.current);
    setText(sourceTextRef.current);
  }, []);

  const applyHud = useCallback((event) => {
    const next = reduceLiveHud(hudRef.current, event);
    if (next === hudRef.current) return false;
    hudRef.current = next;
    setHud(next);
    return true;
  }, []);

  const setGhostMode = useCallback(
    (value) => {
      ghostRef.current = value;
      setGhost(value);
      if (!value) applyHud({ kind: "reset" });
    },
    [applyHud]
  );

  const resetText = useCallback(() => {
    textSchedulerRef.current.cancel();
    sourceTextRef.current = "";
    contentReadyRef.current = false;
    presentationGenerationRef.current += 1;
    measurementResizeRef.current = {
      revision: null,
      promise: Promise.resolve({ success: true }),
    };
    setText("");
    setMeasurementText("");
  }, []);

  // Pending transcript text is rendered invisibly first. Its real wrapping is
  // measured at the final panel width, the native window settles to that
  // height, and only then does the visible line update. This prevents a new
  // line from pushing the panel upward before its BrowserWindow catches up.
  useLayoutEffect(() => {
    if (!open || !contentReadyRef.current) return undefined;

    const generation = ++presentationGenerationRef.current;
    let firstFrame = 0;
    let measurementFrame = 0;
    let revealFrame = 0;
    firstFrame = requestAnimationFrame(() => {
      measurementFrame = requestAnimationFrame(async () => {
        let measurementResize = null;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const pending = measurementResizeRef.current;
          if (pending.revision === measurementText) {
            measurementResize = pending.promise;
            break;
          }
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        const resizeResult = await (measurementResize ?? resizePromiseRef.current);
        if (resizeResult?.changed) {
          await new Promise((resolve) => setTimeout(resolve, LIVE_TRANSCRIPT_SHELL_GROW_MS));
        }
        if (generation !== presentationGenerationRef.current) return;
        revealFrame = requestAnimationFrame(() => {
          if (generation === presentationGenerationRef.current) {
            setText(measurementText);
          }
        });
      });
    });

    return () => {
      cancelAnimationFrame(firstFrame);
      cancelAnimationFrame(measurementFrame);
      cancelAnimationFrame(revealFrame);
    };
  }, [measurementText, open]);

  const clearEntranceTimers = useCallback(() => {
    for (const timer of entranceTimersRef.current) clearTimeout(timer);
    entranceTimersRef.current = [];
  }, []);

  const clearFinalHide = useCallback(() => {
    clearTimeout(finalHideTimerRef.current);
    finalHideTimerRef.current = null;
  }, []);

  const close = useCallback(
    ({ suppress = false, clear = false } = {}) => {
      clearFinalHide();
      finalHoldRef.current = false;
      if (suppress) {
        suppressedRef.current = true;
        setManuallyCollapsed(reopenEligibleRef.current);
      }
      if (clear) {
        setManuallyCollapsed(false);
        textSchedulerRef.current.flush();
      }
      openGenerationRef.current += 1;
      cancelAnimationFrame(openFrameRef.current);
      clearEntranceTimers();
      openRef.current = false;
      setOpen(false);
      setEntrancePhase("idle");
      contentReadyRef.current = false;
      textSchedulerRef.current.cancel();
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = setTimeout(() => {
        setMounted(false);
        if (clear) {
          resetText();
          setPhase("listening");
          setGhostMode(false);
        }
      }, LIVE_TRANSCRIPT_CLOSE_UNMOUNT_MS);
    },
    [clearEntranceTimers, clearFinalHide, resetText, setGhostMode]
  );

  const openPanel = useCallback(() => {
    clearFinalHide();
    if (suppressedRef.current || openRef.current) {
      return;
    }
    if (openPromiseRef.current) return;

    clearTimeout(closeTimerRef.current);
    clearEntranceTimers();
    const generation = ++openGenerationRef.current;
    // Reserve adaptive sizing immediately. The generic size ladder must not
    // issue a recording resize while this entrance is awaiting the
    // native compositor.
    openRef.current = true;
    const openPromise = (async () => {
      // Live Transcript owns an adaptive footprint. Enter at its footer-sized
      // surface instead of flashing a full-size window before measurement.
      await requestHeight(LIVE_TRANSCRIPT_SURFACE_LIMITS.minHeight);
      if (generation !== openGenerationRef.current || suppressedRef.current) {
        if (generation === openGenerationRef.current) {
          openRef.current = false;
        }
        return;
      }
      onWillOpen?.();
      setManuallyCollapsed(false);
      contentReadyRef.current = false;
      textSchedulerRef.current.cancel();
      setText("");
      setEntrancePhase("encapsulate");
      setMounted(true);
      cancelAnimationFrame(openFrameRef.current);
      openFrameRef.current = requestAnimationFrame(() => {
        if (generation !== openGenerationRef.current) return;
        setOpen(true);
        const timeline = getLiveTranscriptEntranceTimeline();
        entranceTimersRef.current = [
          setTimeout(() => setEntrancePhase("horizontal"), timeline.horizontalAtMs),
          setTimeout(() => setEntrancePhase("controls"), timeline.controlsAtMs),
          setTimeout(() => {
            prepareBufferedText();
            setEntrancePhase("prepare");
          }, timeline.prepareAtMs),
        ];

        const finishEntrance = setTimeout(async () => {
          // ResizeObserver has now seen the hidden buffered transcript. Wait
          // for its latest native resize rather than guessing that a fixed
          // measurement delay was long enough on this computer.
          await resizePromiseRef.current;
          if (generation !== openGenerationRef.current) return;
          setEntrancePhase("panel");

          const contentTimer = setTimeout(() => {
            if (generation !== openGenerationRef.current) return;
            setEntrancePhase("content");
          }, LIVE_TRANSCRIPT_ENTRANCE_TIMING.panelExpansionMs + LIVE_TRANSCRIPT_ENTRANCE_TIMING.contentRevealDelayMs);
          const streamTimer = setTimeout(
            () => {
              if (generation !== openGenerationRef.current) return;
              resumeText();
            },
            LIVE_TRANSCRIPT_ENTRANCE_TIMING.panelExpansionMs +
              LIVE_TRANSCRIPT_ENTRANCE_TIMING.contentRevealDelayMs +
              LIVE_TRANSCRIPT_ENTRANCE_TIMING.contentSettleMs
          );
          entranceTimersRef.current.push(contentTimer, streamTimer);
        }, timeline.panelAtMs);
        entranceTimersRef.current.push(finishEntrance);
      });
    })().catch(() => {
      if (generation === openGenerationRef.current) openRef.current = false;
    });
    openPromiseRef.current = openPromise;
    void openPromise.finally(() => {
      if (openPromiseRef.current === openPromise) {
        openPromiseRef.current = null;
      }
    });
  }, [
    clearEntranceTimers,
    clearFinalHide,
    onWillOpen,
    prepareBufferedText,
    requestHeight,
    resumeText,
  ]);

  const reopen = useCallback(() => {
    suppressedRef.current = false;
    openPanel();
  }, [openPanel]);

  const scheduleFinalHide = useCallback(() => {
    clearFinalHide();
    finalHideTimerRef.current = setTimeout(
      () => {
        finalHideTimerRef.current = null;
        if (finalHoldRef.current || phaseRef.current !== "final" || !openRef.current) return;
        close({ clear: true });
      },
      ghostRef.current ? LIVE_GHOST_FINAL_HIDE_MS : LIVE_TRANSCRIPT_FINAL_HIDE_MS
    );
  }, [clearFinalHide, close]);

  const holdFinal = useCallback(
    (held) => {
      finalHoldRef.current = held;
      if (held) {
        clearFinalHide();
        return;
      }
      if (phaseRef.current === "final" && openRef.current && finalHideTimerRef.current === null) {
        scheduleFinalHide();
      }
    },
    [clearFinalHide, scheduleFinalHide]
  );

  const showFinalText = useCallback(
    (value) => {
      const finalText = typeof value === "string" ? value.trim() : "";
      if (!finalText) return;
      suppressedRef.current = false;
      setManuallyCollapsed(false);
      if (ghostRef.current) applyHud({ kind: "final", text: finalText });
      updateText(finalText, { immediate: true });
      setPhase("final");
      openPanel();
      scheduleFinalHide();
    },
    [applyHud, openPanel, scheduleFinalHide, updateText]
  );

  // Errors replace the live transcript surface, so unmount it immediately
  // and suppress late preview events until the next recording begins.
  const dismissForError = useCallback(() => {
    clearFinalHide();
    finalHoldRef.current = false;
    suppressedRef.current = true;
    openGenerationRef.current += 1;
    openPromiseRef.current = null;
    setManuallyCollapsed(false);
    cancelAnimationFrame(openFrameRef.current);
    clearTimeout(closeTimerRef.current);
    clearEntranceTimers();
    openRef.current = false;
    setOpen(false);
    setMounted(false);
    resetText();
    setPhase("listening");
    setEntrancePhase("idle");
    setGhostMode(false);
  }, [clearEntranceTimers, clearFinalHide, resetText, setGhostMode]);

  useEffect(() => {
    const reveal = () => {
      if (!suppressedRef.current) openPanel();
    };

    const disposeText = window.electronAPI?.onPreviewText?.((incoming) => {
      clearFinalHide();
      if (ghostRef.current) setGhostMode(false);
      const value = incoming?.trim?.() || "";
      updateText(value);
      setPhase(value ? "live" : "listening");
      reveal();
    });
    const disposeAppend = window.electronAPI?.onPreviewAppend?.((chunk) => {
      clearFinalHide();
      if (ghostRef.current) setGhostMode(false);
      const value = chunk?.trim?.();
      if (!value) return;
      const current = sourceTextRef.current;
      updateText(current ? `${current} ${value}` : value);
      setPhase("live");
      reveal();
    });
    const disposeHold = window.electronAPI?.onPreviewHold?.((payload) => {
      textSchedulerRef.current.flush();
      setPhase(payload?.showCleanup ? "cleanup" : "final");
      reveal();
    });
    const disposeResult = window.electronAPI?.onPreviewResult?.((payload) => {
      const value = payload?.text?.trim?.();
      if (!value) {
        close({ clear: true });
        return;
      }
      if (ghostRef.current) applyHud({ kind: "final", text: value });
      updateText(value, { immediate: true });
      setPhase("final");
      reveal();
      scheduleFinalHide();
    });
    const disposeLive = window.electronAPI?.onPreviewLive?.((event) => {
      if (event?.kind === "vad") {
        if (ghostRef.current) applyHud(event);
        return;
      }
      if (event?.kind !== "partial" || phaseRef.current === "final") return;
      if (!ghostRef.current) setGhostMode(true);
      if (!applyHud(event)) return;
      clearFinalHide();
      const value = liveHudText(hudRef.current);
      updateText(value);
      setPhase(value ? "live" : "listening");
      reveal();
    });
    const disposeHide = window.electronAPI?.onPreviewHide?.(() => {
      close({ clear: true });
    });

    return () => {
      disposeText?.();
      disposeAppend?.();
      disposeHold?.();
      disposeResult?.();
      disposeLive?.();
      disposeHide?.();
    };
  }, [applyHud, clearFinalHide, close, openPanel, scheduleFinalHide, setGhostMode, updateText]);

  useLayoutEffect(() => {
    reopenEligibleRef.current = shouldOfferLiveTranscriptReopen({
      manuallyCollapsed: true,
      isRecording,
      isProcessing,
      isAssistantVoice,
    });
  }, [isAssistantVoice, isProcessing, isRecording]);

  const previousNormalRecordingRef = useRef(false);
  useLayoutEffect(() => {
    const normalRecording = isRecording && !isAssistantVoice;
    if (normalRecording && !previousNormalRecordingRef.current) {
      clearFinalHide();
      finalHoldRef.current = false;
    }
  }, [clearFinalHide, isAssistantVoice, isRecording]);

  useEffect(() => {
    const normalRecording = isRecording && !isAssistantVoice;
    if (normalRecording && !previousNormalRecordingRef.current) {
      suppressedRef.current = false;
      setManuallyCollapsed(false);
      const contentWasReady = openRef.current && contentReadyRef.current;
      resetText();
      // An open panel is reused without another entrance to resume its text.
      contentReadyRef.current = contentWasReady;
      setPhase("listening");
      // An open ghost HUD stays a ghost HUD for the next recording, rather than
      // flashing the classic panel's controls until its first partial; classic
      // preview text turns it off. Only the previous stream's words and seq go.
      applyHud({ kind: "reset" });
    }
    previousNormalRecordingRef.current = normalRecording;

    if (isRecording && isAssistantVoice && mounted) {
      close({ clear: true });
    }
  }, [isAssistantVoice, isRecording, mounted, close, resetText, applyHud]);

  useEffect(() => {
    if (!isAssistantVoice && (isRecording || isProcessing)) return;
    setManuallyCollapsed(false);
  }, [isAssistantVoice, isProcessing, isRecording]);

  useEffect(
    () => () => {
      clearTimeout(closeTimerRef.current);
      clearFinalHide();
      cancelAnimationFrame(openFrameRef.current);
      clearEntranceTimers();
      textSchedulerRef.current.cancel();
    },
    [clearEntranceTimers, clearFinalHide]
  );

  return {
    open,
    mounted,
    text,
    measurementText,
    phase,
    entrancePhase,
    manuallyCollapsed,
    ghost,
    hud,
    openRef,
    requestHeight,
    close,
    reopen,
    holdFinal,
    showFinalText,
    dismissForError,
  };
}
