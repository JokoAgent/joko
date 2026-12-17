export type SleepAwareMode = "off" | "shadow" | "enforce";
export type SleepState = "awake" | "asleep" | "waking";
export type SleepEvent = "suspend" | "resume" | "unlock-screen";
export type SleepTransitionReason =
  | "suspend"
  | "resume"
  | "unlock"
  | "user-input"
  | "stable"
  | "clock-fallback"
  | "clock-jump";

export const SLEEP_AWARE_MODE: Readonly<Record<"darwin" | "other", SleepAwareMode>> = Object.freeze({
  darwin: "shadow",
  other: "off"
});

export const SLEEP_WAKE_STABLE_MS = 45_000;
export const SLEEP_CLOCK_FALLBACK_MS = 10 * 60_000;
export const SLEEP_SAMPLE_INTERVAL_MS = 1_000;
const CLOCK_GAP_MS = 3 * SLEEP_SAMPLE_INTERVAL_MS;
const IDLE_TIME_PRECISION_MS = 1_000;

export type SleepLogFields = Record<string, string | number | boolean>;
export type SleepDecision =
  | "would-hold"
  | "would-not-count"
  | "would-not-switch"
  | "would-defer"
  | "would-keep-holding";

export type ObserveSleepDecision = (decision: SleepDecision, fields?: SleepLogFields) => void;

export interface SleepAwareDeps {
  readonly platform: NodeJS.Platform;
  readonly mode?: SleepAwareMode;
  subscribe?(event: SleepEvent, listener: () => void): () => void;
  now(): number;
  getSystemIdleTime?(): number;
  desktopState?(): SleepState | undefined;
  startSampling(listener: () => void, intervalMs: number): () => void;
  log(message: string, fields: SleepLogFields): void;
}

export interface SleepAwareController {
  readonly mode: SleepAwareMode;
  getState(): SleepState;
  /** Report an observed wall-clock/suspend gap (e.g. from scheduler pulse drift) to enter waking shadow window. */
  noteClockJump(gapMs: number): void;
  readonly observe: ObserveSleepDecision;
  dispose(): void;
}

/**
 * Shadow-mode OS sleep, Dark Wake, and clock-jump diagnostic tracker for Orchestrator.
 * Never blocks or alters runtime decisions while in shadow mode.
 */
export function createSleepAware(deps: SleepAwareDeps): SleepAwareController {
  const mode = deps.mode ?? SLEEP_AWARE_MODE[deps.platform === "darwin" ? "darwin" : "other"];
  let state: SleepState = "awake";
  let lastSampleAt = 0;
  let continuousSince = 0;
  let resumedAt = 0;
  let asleepSegmentStartedAt: number | undefined;
  let stopSampling: (() => void) | undefined;

  const log = (message: string, fields: SleepLogFields): void => {
    try {
      deps.log(message, fields);
    } catch {
      // Diagnostics must never interfere with task execution or scheduling.
    }
  };

  function closeAsleepSample(): void {
    if (asleepSegmentStartedAt !== undefined) {
      log("asleep wake segment", { durationMs: Math.max(0, lastSampleAt - asleepSegmentStartedAt) });
      asleepSegmentStartedAt = undefined;
    }
  }

  function transition(next: SleepState, reason: SleepTransitionReason, extra?: SleepLogFields): void {
    if (state === next) return;
    const previous = state;
    closeAsleepSample();
    if (previous === "waking" && next === "asleep") {
      log("interrupted wake segment", { durationMs: Math.max(0, deps.now() - resumedAt) });
    }
    state = next;
    continuousSince = lastSampleAt = deps.now();
    log("state changed", {
      from: previous,
      to: next,
      reason,
      ...(previous === "waking" && next === "awake"
        ? { sinceResumeMs: Math.max(0, lastSampleAt - resumedAt) }
        : {}),
      ...extra
    });
    if (next === "awake") {
      stopSampling?.();
      stopSampling = undefined;
    } else if (!stopSampling) {
      stopSampling = deps.startSampling(sample, SLEEP_SAMPLE_INTERVAL_MS);
    }
  }

  function sample(): void {
    if (state === "awake") return;
    const now = deps.now();
    const gap = now - lastSampleAt;
    if (gap < 0 || gap > CLOCK_GAP_MS) {
      closeAsleepSample();
      continuousSince = now;
    }
    lastSampleAt = now;
    if (state === "asleep") {
      asleepSegmentStartedAt ??= now;
      if (now - continuousSince >= SLEEP_CLOCK_FALLBACK_MS) {
        transition("awake", "clock-fallback");
      }
      return;
    }
    let idleSeconds = Number.POSITIVE_INFINITY;
    try {
      idleSeconds = deps.getSystemIdleTime?.() ?? Number.POSITIVE_INFINITY;
    } catch {
      idleSeconds = Number.POSITIVE_INFINITY;
    }
    if (idleSeconds >= 0 && idleSeconds * 1_000 + IDLE_TIME_PRECISION_MS < now - continuousSince) {
      transition("awake", "user-input", { idleSeconds });
    } else if (now - continuousSince >= SLEEP_WAKE_STABLE_MS) {
      transition("awake", "stable");
    }
  }

  const stops = mode === "off" || deps.subscribe === undefined
    ? []
    : [
        deps.subscribe("suspend", () => {
          if (state === "asleep") {
            closeAsleepSample();
            continuousSince = lastSampleAt = deps.now();
          } else {
            transition("asleep", "suspend");
          }
        }),
        deps.subscribe("resume", () => {
          if (state !== "asleep") return;
          resumedAt = deps.now();
          transition("waking", "resume");
        }),
        deps.subscribe("unlock-screen", () => {
          if (state === "waking") transition("awake", "unlock");
        })
      ];

  function observedState(): SleepState {
    if (mode === "off") return "awake";
    try { return deps.desktopState?.() ?? state; }
    catch { return state; }
  }
  const observe: ObserveSleepDecision = (decision, fields) => {
    if (mode !== "shadow") return;
    const current = observedState();
    if (current !== "awake") log(decision, { ...fields, state: current });
  };

  return {
    mode,
    getState: observedState,
    noteClockJump(gapMs: number) {
      if (mode === "off" || !Number.isFinite(gapMs) || gapMs <= CLOCK_GAP_MS) return;
      resumedAt = deps.now();
      if (state === "awake") {
        transition("waking", "clock-jump", { gapMs: Math.round(gapMs) });
      } else {
        closeAsleepSample();
        continuousSince = lastSampleAt = resumedAt;
        log("clock jump observed", { state, gapMs: Math.round(gapMs) });
      }
    },
    observe,
    dispose() {
      for (const stop of stops) stop();
      stopSampling?.();
      stopSampling = undefined;
      state = "awake";
    }
  };
}
