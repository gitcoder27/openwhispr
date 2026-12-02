// The live ghost-text HUD a self-hosted voice-stt v2 stream drives in the
// dictation pill. The server's partials come in two parts: stable text it
// will not revise, and an unstable tail that may still change. The HUD shows
// the stable part solid and the tail as ghost text, and pulses while the
// server's VAD hears speech.

export interface LiveHudState {
  stable: string;
  unstable: string;
  speaking: boolean;
  seq: number;
  final: boolean;
}

export type LiveHudEvent =
  | { kind: "partial"; text?: string; stable?: string; unstable?: string; seq?: number }
  | { kind: "vad"; speaking?: boolean }
  | { kind: "final"; text?: string }
  | { kind: "reset" };

export const EMPTY_LIVE_HUD: LiveHudState = Object.freeze({
  stable: "",
  unstable: "",
  speaking: false,
  seq: 0,
  final: false,
});

const clean = (value: unknown) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

/**
 * Splits a partial into its stable part and ghost tail. The server's own split
 * wins; a partial without one is all tail. A stable part that isn't a prefix of
 * the text (a server that rewrote it) is still trusted as sent, since the
 * HUD only shows it and nothing is pasted from it.
 */
export function splitGhostText(
  text: unknown,
  stable?: unknown,
  unstable?: unknown
): { stable: string; unstable: string } {
  const whole = clean(text);
  const stablePart = clean(stable);
  const unstablePart = clean(unstable);
  if (!stablePart && !unstablePart) return { stable: "", unstable: whole };
  if (stablePart && !unstablePart && whole.startsWith(stablePart)) {
    return { stable: stablePart, unstable: whole.slice(stablePart.length).trim() };
  }
  return { stable: stablePart, unstable: unstablePart };
}

export function liveHudText(state: Pick<LiveHudState, "stable" | "unstable">): string {
  return [state.stable, state.unstable].filter(Boolean).join(" ");
}

export function reduceLiveHud(state: LiveHudState, event: LiveHudEvent): LiveHudState {
  switch (event?.kind) {
    case "partial": {
      if (state.final) return state;
      const seq = Number.isFinite(event.seq) ? Number(event.seq) : state.seq + 1;
      // The main process drops stale partials too; a reordered IPC must not
      // put older words back on screen either.
      if (seq <= state.seq) return state;
      const parts = splitGhostText(event.text, event.stable, event.unstable);
      return { ...state, ...parts, seq };
    }
    case "vad": {
      const speaking = Boolean(event.speaking);
      if (speaking === state.speaking || state.final) return state;
      return { ...state, speaking };
    }
    case "final": {
      const text = clean(event.text);
      return { ...state, stable: text, unstable: "", speaking: false, final: true };
    }
    case "reset":
      return EMPTY_LIVE_HUD;
    default:
      return state;
  }
}

/**
 * The live panel reveals text a frame or two behind the HUD state (it measures
 * a line before showing it), so the split is taken against the text on screen:
 * the stable words it shares with the latest stable part stay solid, the rest
 * is ghost.
 */
export function ghostPartsFor(
  text: unknown,
  stable: unknown
): { stable: string; unstable: string } {
  const shown = clean(text);
  const solid = clean(stable);
  if (!shown || !solid) return { stable: "", unstable: shown };
  if (shown === solid || solid.startsWith(`${shown} `)) return { stable: shown, unstable: "" };
  if (shown.startsWith(`${solid} `)) {
    return { stable: solid, unstable: shown.slice(solid.length).trim() };
  }
  const shownWords = shown.split(" ");
  const solidWords = solid.split(" ");
  let shared = 0;
  while (
    shared < shownWords.length &&
    shared < solidWords.length &&
    shownWords[shared] === solidWords[shared]
  ) {
    shared += 1;
  }
  return {
    stable: shownWords.slice(0, shared).join(" "),
    unstable: shownWords.slice(shared).join(" "),
  };
}
