export type SleepAwareMode = "off" | "shadow" | "enforce";
export type SleepState = "awake" | "asleep" | "waking";
export type SleepEvent = "suspend" | "resume" | "lock-screen" | "unlock-screen";
type SleepTransitionReason =
  | "suspend" | "resume" | "unlock" | "user-input" | "stable"
  | "clock-fallback" | "clock-jump" | "false-wake-reverted";

export const SLEEP_WAKE_STABLE_MS = 20_000;
export const SLEEP_CLOCK_FALLBACK_MS = 30 * 60_000;
export const SLEEP_CANCEL_INPUT_GRACE_MS = 30_000;
export const SLEEP_INPUT_CONFIRMATION_MS = 8_000;
export const SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS = 120_000;
export const SLEEP_SAMPLE_INTERVAL_MS = 1_000;
const CLOCK_GAP_MS = 3 * SLEEP_SAMPLE_INTERVAL_MS;
const FALSE_WAKE_WINDOW_MS = 60_000;

export type SleepLogFields = Record<string, string | number | boolean>;
export type SleepDecision =
  | "would-hold"
  | "would-not-count"
  | "would-not-switch"
  | "would-defer"
  | "would-keep-holding";

export type ObserveSleepDecision = (decision: SleepDecision, fields?: SleepLogFields) => void;

export interface SleepAwareDeps {
  readonly platform: string;
  readonly mode?: SleepAwareMode;
  subscribe?(event: SleepEvent, listener: () => void): () => void;
  now(): number;
  getSystemIdleTime?(): number;
  onStateChange?(state: SleepState): void;
  startSampling(listener: () => void, intervalMs: number): () => void;
  log(message: string, fields: SleepLogFields): void;
}

export interface SleepAwareController {
  readonly mode: SleepAwareMode;
  getState(): SleepState;
  noteClockJump(gapMs: number): void;
  readonly observe: ObserveSleepDecision;
  dispose(): void;
}

export function resolveSleepAwareMode(platform: string, requested?: string): SleepAwareMode {
  if (platform !== "darwin") return "off";
  return requested === "off" || requested === "enforce" ? requested : "shadow";
}

export function createSleepAware(deps: SleepAwareDeps): SleepAwareController {
  const mode = resolveSleepAwareMode(deps.platform, deps.mode);
  let state: SleepState = "awake";
  let lastSampleAt = 0;
  let continuousSince = 0;
  let resumedAt = 0;
  let screenLocked = false;
  let observedSleepGap = false;
  let recentInputSince: number | undefined;
  let loggedAsleepInput = false;
  let asleepSegmentStartedAt: number | undefined;
  let unconfirmedWakeUntil: number | undefined;
  let previousWake: { readonly at: number; readonly reason: SleepTransitionReason } | undefined;
  let stopSampling: (() => void) | undefined;

  function log(message: string, fields: SleepLogFields): void {
    try { deps.log(message, fields); } catch { /* Diagnostics cannot interrupt the power lifecycle. */ }
  }

  function closeAsleepSample(): void {
    if (asleepSegmentStartedAt !== undefined) {
      log("asleep wake segment", { durationMs: Math.max(0, lastSampleAt - asleepSegmentStartedAt) });
      asleepSegmentStartedAt = undefined;
    }
    loggedAsleepInput = false;
  }

  function updateSampling(): void {
    if (state === "awake" && unconfirmedWakeUntil === undefined) {
      stopSampling?.();
      stopSampling = undefined;
    } else {
      stopSampling ??= deps.startSampling(sample, SLEEP_SAMPLE_INTERVAL_MS);
    }
  }

  function transition(next: SleepState, reason: SleepTransitionReason, extra?: SleepLogFields): void {
    if (state === next) return;
    const previous = state;
    const at = deps.now();
    closeAsleepSample();
    if (previous === "awake" && next === "asleep" && previousWake) {
      const durationMs = at - previousWake.at;
      if (reason === "suspend" && durationMs >= 0 && durationMs <= FALSE_WAKE_WINDOW_MS) {
        log("possible false wake", { reason: previousWake.reason, durationMs });
      }
      previousWake = undefined;
    }
    if (previous === "waking" && next === "asleep") {
      log("interrupted wake segment", { durationMs: Math.max(0, at - resumedAt) });
    }
    state = next;
    lastSampleAt = continuousSince = at;
    recentInputSince = undefined;
    unconfirmedWakeUntil = undefined;
    if (next === "awake") {
      previousWake = { at, reason };
      if (previous === "asleep") unconfirmedWakeUntil = at + SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS;
    }
    log("state changed", {
      from: previous, to: next, reason,
      ...(previous === "waking" && next === "awake" ? { sinceResumeMs: Math.max(0, at - resumedAt) } : {}),
      ...extra
    });
    updateSampling();
    try { deps.onStateChange?.(state); } catch { /* An observer cannot block power transitions. */ }
  }

  function resetSampleWindow(now: number): void {
    closeAsleepSample();
    lastSampleAt = continuousSince = now;
    recentInputSince = undefined;
    if (state === "asleep") observedSleepGap = true;
  }

  function sampleAwake(now: number, gap: number): void {
    if (unconfirmedWakeUntil === undefined) return;
    if (gap < 0 || gap > CLOCK_GAP_MS) {
      log("false wake reverted", { reason: previousWake?.reason ?? "clock-fallback", durationMs: Math.abs(gap) });
      observedSleepGap = true;
      transition("asleep", "false-wake-reverted");
    } else if (now >= unconfirmedWakeUntil) {
      unconfirmedWakeUntil = undefined;
      updateSampling();
    } else {
      lastSampleAt = now;
    }
  }

  function hasWakeInput(now: number, idleSeconds: number): boolean {
    const inputBoundary = state === "asleep" && !observedSleepGap
      ? continuousSince + SLEEP_CANCEL_INPUT_GRACE_MS : continuousSince;
    const inputAfterBoundary = idleSeconds >= 0 && idleSeconds * 1_000 + 1_000 < now - inputBoundary;
    if (state !== "asleep" || mode !== "enforce") return inputAfterBoundary;
    const recent = idleSeconds >= 0 && idleSeconds <= 1;
    if (recent && !loggedAsleepInput) {
      loggedAsleepInput = true;
      const reason = screenLocked ? "screen-locked" : inputAfterBoundary ? "awaiting-sustained-input" : "before-input-boundary";
      log("wake input observed", { idleSeconds, screenLocked, reason });
    }
    if (!recent || !inputAfterBoundary || screenLocked) {
      recentInputSince = undefined;
      return false;
    }
    recentInputSince ??= now;
    return now - recentInputSince >= SLEEP_INPUT_CONFIRMATION_MS;
  }

  function sample(): void {
    const now = deps.now();
    const gap = now - lastSampleAt;
    if (state === "awake") {
      sampleAwake(now, gap);
      return;
    }
    if (gap < 0 || gap > CLOCK_GAP_MS) resetSampleWindow(now);
    lastSampleAt = now;
    if (state === "asleep") asleepSegmentStartedAt ??= now;
    let idleSeconds = Number.POSITIVE_INFINITY;
    try { idleSeconds = deps.getSystemIdleTime?.() ?? idleSeconds; } catch { /* A failed query supplies no input evidence. */ }
    if (hasWakeInput(now, idleSeconds)) {
      transition("awake", "user-input", { idleSeconds });
    } else if (state === "waking" && now - continuousSince >= SLEEP_WAKE_STABLE_MS) {
      transition("awake", "stable");
    } else if (state === "asleep" && now - continuousSince >= SLEEP_CLOCK_FALLBACK_MS) {
      transition("awake", "clock-fallback");
    }
  }

  const stopEvents = mode === "off" || deps.subscribe === undefined ? [] : [
    deps.subscribe("suspend", () => {
      if (state === "asleep") resetSampleWindow(deps.now());
      observedSleepGap = false;
      transition("asleep", "suspend");
    }),
    deps.subscribe("resume", () => {
      if (state !== "asleep") return;
      resumedAt = deps.now();
      transition("waking", "resume");
    }),
    deps.subscribe("lock-screen", () => {
      screenLocked = true;
      recentInputSince = undefined;
    }),
    deps.subscribe("unlock-screen", () => {
      screenLocked = false;
      transition("awake", "unlock");
    })
  ];

  return {
    mode,
    getState: () => state,
    noteClockJump(gapMs) {
      if (mode === "off" || !Number.isFinite(gapMs) || gapMs <= CLOCK_GAP_MS) return;
      if (state === "awake") {
        if (unconfirmedWakeUntil !== undefined) {
          sampleAwake(deps.now(), gapMs);
        } else {
          resumedAt = deps.now();
          transition("waking", "clock-jump", { gapMs: Math.round(gapMs) });
        }
      } else {
        resetSampleWindow(deps.now());
        log("clock jump observed", { state, gapMs: Math.round(gapMs) });
      }
    },
    observe(decision, fields) {
      if (state !== "awake" && (mode === "shadow" || mode === "enforce" && decision === "would-keep-holding")) {
        log(decision, { ...fields, state });
      }
    },
    dispose() {
      for (const stop of stopEvents) stop();
      state = "awake";
      unconfirmedWakeUntil = undefined;
      updateSampling();
    }
  };
}
