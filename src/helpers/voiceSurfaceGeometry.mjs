import geometry from "./voiceSurfaceGeometry.json" with { type: "json" };

export const ASSISTANT_PANEL_SIZE_LIMITS = Object.freeze(geometry.ASSISTANT_PANEL_SIZE_LIMITS);
export const LIVE_TRANSCRIPT_SURFACE_LIMITS = Object.freeze(
  geometry.LIVE_TRANSCRIPT_SURFACE_LIMITS
);
// The ghost-text HUD of a voice-stt v2 stream grows to about three lines, then
// keeps the latest ones in view.
export const LIVE_GHOST_HUD_LIMITS = Object.freeze(geometry.LIVE_GHOST_HUD_LIMITS);
