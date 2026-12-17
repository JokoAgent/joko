export type SleepAwareMode = "off" | "shadow" | "enforce";
export type SleepState = "awake" | "asleep" | "waking";
export type SleepEvent = "suspend" | "resume" | "unlock-screen";
export type SleepTransitionReason =
  | "suspend"
  | "resume"
  | "unlock"
  | "user-input"
  | "stable"
  | "clock-fallback";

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
  subscribe(event: SleepEvent, listener: () => void): () => void;
  now(): number;
  getSystemIdleTime(): number;
  onStateChange?(state: SleepState): void;
  startSampling(listener: () => void, intervalMs: number): () => void;
  log(message: string, fields: SleepLogFields): void;
}

export interface SleepAwareController {
  readonly mode: SleepAwareMode;
  getState(): SleepState;
  readonly observe: ObserveSleepDecision;
  dispose(): void;
}

/**
 * Tracks OS suspend, Dark Wake, clock jumps, and real user wake transitions.
 * Shadow mode only emits diagnostic records and never alters runtime decisions.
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
      // Diagnostic logging must never break power lifecycle handling.
    }
  };

  function closeAsleepSample(): void {
    if (asleepSegmentStartedAt !== undefined) {
      log("asleep wake segment", { durationMs: Math.max(0, lastSampleAt - asleepSegmentStartedAt) });
      asleepSegmentStartedAt = undefined;
    }
  }

  function transition(next: SleepState, reason: SleepTransitionReason, idleSeconds?: number): void {
    if (state === next) return;
    const previous = state;
    closeAsleepSample();
    if (previous === "waking" && next === "asleep") {
      log("interrupted wake segment", { durationMs: Math.max(0, deps.now() - resumedAt) });
    }
    state = next;
    try { deps.onStateChange?.(state); } catch { /* The observer cannot block power transitions. */ }
    continuousSince = lastSampleAt = deps.now();
    log("state changed", {
      from: previous,
      to: next,
      reason,
      ...(previous === "waking" && next === "awake"
        ? { sinceResumeMs: Math.max(0, lastSampleAt - resumedAt) }
        : {}),
      ...(reason === "user-input" && idleSeconds !== undefined ? { idleSeconds } : {})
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
      idleSeconds = deps.getSystemIdleTime();
    } catch {
      // Treat failed idle queries as unknown rather than assuming input.
    }
    if (idleSeconds >= 0 && idleSeconds * 1_000 + IDLE_TIME_PRECISION_MS < now - continuousSince) {
      transition("awake", "user-input", idleSeconds);
    } else if (now - continuousSince >= SLEEP_WAKE_STABLE_MS) {
      transition("awake", "stable");
    }
  }

  const stops = mode === "off"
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

  const observe: ObserveSleepDecision = (decision, fields) => {
    if (mode === "shadow" && state !== "awake") {
      log(decision, { ...fields, state });
    }
  };

  return {
    mode,
    getState: () => state,
    observe,
    dispose() {
      for (const stop of stops) stop();
      stopSampling?.();
      stopSampling = undefined;
      state = "awake";
    }
  };
}

let activeSleepAware: SleepAwareController | undefined;

export function installSleepAware(deps: SleepAwareDeps): () => void {
  const tracker = createSleepAware(deps);
  activeSleepAware = tracker;
  return () => {
    tracker.dispose();
    if (activeSleepAware === tracker) activeSleepAware = undefined;
  };
}

export function getSleepAwareState(): SleepState {
  return activeSleepAware?.getState() ?? "awake";
}

export const observeSleepDecision: ObserveSleepDecision = (decision, fields) => {
  activeSleepAware?.observe(decision, fields);
};
