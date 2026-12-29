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
export const SLEEP_SCHEDULER_RESUME_FALLBACK_MS = 120_000;
export const SLEEP_SCHEDULER_NETWORK_WAIT_MS = 90_000;
export const SLEEP_SCHEDULER_RECHECK_MS = 3_000;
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

/** A real power suspension has a stricter recovery boundary than a diagnostic clock jump. */
export interface DesktopWakeRecovery {
  readonly suspendedAt: number;
  readonly confirmedAt?: number;
  readonly remoteHeld: boolean;
  readonly networkReady: boolean;
}

export interface SleepAwareDeps {
  readonly platform: string;
  readonly mode?: SleepAwareMode;
  subscribe?(event: SleepEvent, listener: () => void): () => void;
  now(): number;
  monotonicNow?(): number;
  getSystemIdleTime?(): number;
  isScreenLocked?(): boolean | undefined;
  onStateChange?(state: SleepState): void;
  onPowerChange?(state: SleepState, recovery: DesktopWakeRecovery | undefined): void;
  isOnline?(): boolean;
  startSampling(listener: () => void, intervalMs: number): () => void;
  log(message: string, fields: SleepLogFields): void;
}

export interface SleepAwareController {
  readonly mode: SleepAwareMode;
  getState(): SleepState;
  getRecovery(): DesktopWakeRecovery | undefined;
  powerSleepTime(): { readonly suspended: boolean; readonly suspendedMs: number; readonly lastPowerEventAt?: number };
  isScreenLocked(): boolean;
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
  const monotonic = deps.monotonicNow ?? (() => performance.now());
  let powerStart: number | undefined, suspendedMs = 0;
  let lastPowerEventAt: number | undefined;
  let tentative: { start: number; duration: number } | undefined;
  const finishPower = (awakeMs = 0) => {
    if (powerStart === undefined) return;
    const start = powerStart, duration = Math.max(0, monotonic() - start - awakeMs);
    suspendedMs += duration;
    powerStart = undefined;
    return { start, duration };
  };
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
  let recovery: DesktopWakeRecovery | undefined;
  let pending: { resumed: boolean; previous: number; stable: number; boundary: number; input?: number } | undefined;
  let nextNetworkCheck: number | undefined;
  let published: DesktopWakeRecovery | undefined, publishedState: SleepState = "awake";

  function publish(observationChanged = false): void {
    if (!observationChanged && recovery === published && state === publishedState) return;
    published = recovery;
    publishedState = state;
    try { deps.onPowerChange?.(state, recovery); } catch { /* The next host registration reads the live snapshot. */ }
  }

  function beginWait(at: number, resumed: boolean): void {
    if (!deps.onPowerChange) return;
    const suspendedAt = recovery && (pending || resumed) ? recovery.suspendedAt : at;
    recovery = { suspendedAt, remoteHeld: true, networkReady: false };
    pending = { resumed, previous: at, stable: at, boundary: at + (resumed ? 0 : SLEEP_CANCEL_INPUT_GRACE_MS) };
    nextNetworkCheck = undefined;
    updateSampling();
  }

  function checkNetwork(at: number): void {
    if (recovery?.confirmedAt === undefined || nextNetworkCheck === undefined) return;
    const elapsed = at - recovery.confirmedAt;
    if (elapsed < 0 || elapsed >= SLEEP_SCHEDULER_NETWORK_WAIT_MS) nextNetworkCheck = undefined;
    else if (at >= nextNetworkCheck) {
      nextNetworkCheck = at + SLEEP_SCHEDULER_RECHECK_MS;
      try {
        if (deps.isOnline?.()) {
          recovery = { ...recovery, networkReady: true };
          nextNetworkCheck = undefined;
        }
      } catch { /* A missing system verdict does not prove connectivity. */ }
    }
    updateSampling();
  }

  function confirmWake(at: number): void {
    if (!pending || !recovery) return;
    pending = undefined;
    recovery = { ...recovery, confirmedAt: at, remoteHeld: false };
    nextNetworkCheck = at;
    checkNetwork(at);
  }

  function sampleRecovery(at: number, idle: number): void {
    if (!pending || !recovery) { checkNetwork(at); return; }
    if (at < pending.previous || at - pending.previous > CLOCK_GAP_MS) {
      pending.stable = pending.boundary = at;
      pending.input = undefined;
    }
    pending.previous = at;
    if (!screenLocked && idle >= 0 && idle <= 1 && (idle + 1) * 1_000 < at - pending.boundary) pending.input ??= at;
    else pending.input = undefined;
    const stable = at - pending.stable;
    if (pending.input !== undefined && at - pending.input >= SLEEP_INPUT_CONFIRMATION_MS
      || stable >= (pending.resumed ? SLEEP_SCHEDULER_RESUME_FALLBACK_MS : SLEEP_CLOCK_FALLBACK_MS)) {
      confirmWake(at);
    } else if (pending.resumed && stable >= SLEEP_WAKE_STABLE_MS && recovery.remoteHeld) {
      recovery = { ...recovery, remoteHeld: false };
    }
  }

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
    if (state === "awake" && unconfirmedWakeUntil === undefined && !pending && nextNetworkCheck === undefined) {
      stopSampling?.();
      stopSampling = undefined;
    } else {
      stopSampling ??= deps.startSampling(() => { sample(); publish(); }, SLEEP_SAMPLE_INTERVAL_MS);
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
      const closed = finishPower(reason === "clock-fallback" ? SLEEP_CLOCK_FALLBACK_MS : 0);
      tentative = previous === "asleep" ? closed : undefined;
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
      if (tentative && powerStart === undefined) {
        suspendedMs = Math.max(0, suspendedMs - tentative.duration);
        powerStart = tentative.start;
      }
      tentative = undefined;
      observedSleepGap = true;
      if (recovery) beginWait(now, true);
      transition("asleep", "false-wake-reverted");
    } else if (now >= unconfirmedWakeUntil) {
      tentative = undefined;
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
    let idleSeconds = Number.POSITIVE_INFINITY;
    if (pending || state !== "awake") {
      try { idleSeconds = deps.getSystemIdleTime?.() ?? idleSeconds; } catch { /* A failed query supplies no input evidence. */ }
    }
    sampleRecovery(now, idleSeconds);
    if (state === "awake") {
      sampleAwake(now, gap);
      return;
    }
    if (gap < 0 || gap > CLOCK_GAP_MS) resetSampleWindow(now);
    lastSampleAt = now;
    if (state === "asleep") asleepSegmentStartedAt ??= now;
    if (hasWakeInput(now, idleSeconds)) {
      transition("awake", "user-input", { idleSeconds });
    } else if (state === "waking" && now - continuousSince >= SLEEP_WAKE_STABLE_MS) {
      transition("awake", "stable");
    } else if (state === "asleep" && now - continuousSince >= SLEEP_CLOCK_FALLBACK_MS) {
      transition("awake", "clock-fallback");
    }
  }

  const stopEvents = deps.platform !== "darwin" || deps.subscribe === undefined ? [] : [
    deps.subscribe("suspend", () => {
      lastPowerEventAt = deps.now();
      if (mode === "off") return publish(true);
      powerStart ??= monotonic();
      tentative = undefined;
      if (state === "asleep") resetSampleWindow(deps.now());
      observedSleepGap = false;
      beginWait(deps.now(), false);
      transition("asleep", "suspend");
      publish(true);
    }),
    deps.subscribe("resume", () => {
      lastPowerEventAt = deps.now();
      if (mode === "off") return publish(true);
      finishPower();
      tentative = undefined;
      if (pending && !pending.resumed) beginWait(deps.now(), true);
      if (state === "asleep") {
        resumedAt = deps.now();
        transition("waking", "resume");
      }
      publish(true);
    }),
    deps.subscribe("lock-screen", () => {
      screenLocked = true;
      if (pending) pending.input = undefined;
      recentInputSince = undefined;
      publish(true);
    }),
    deps.subscribe("unlock-screen", () => {
      screenLocked = false;
      if (mode === "off") return publish(true);
      confirmWake(deps.now());
      transition("awake", "unlock");
      publish(true);
    })
  ];

  return {
    mode,
    getState: () => state,
    getRecovery: () => recovery,
    isScreenLocked() {
      try { return deps.isScreenLocked?.() ?? screenLocked; } catch { return screenLocked; }
    },
    powerSleepTime: () => ({ suspended: powerStart !== undefined,
      ...(lastPowerEventAt === undefined ? {} : { lastPowerEventAt }),
      suspendedMs: suspendedMs + (powerStart === undefined ? 0 : Math.max(0, monotonic() - powerStart)) }),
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
      publish();
    },
    observe(decision, fields) {
      if (state !== "awake" && (mode === "shadow" || mode === "enforce" && decision === "would-keep-holding")) {
        log(decision, { ...fields, state });
      }
    },
    dispose() {
      for (const stop of stopEvents) stop();
      state = "awake";
      pending = recovery = undefined;
      powerStart = tentative = undefined;
      lastPowerEventAt = undefined;
      screenLocked = false;
      suspendedMs = 0;
      nextNetworkCheck = undefined;
      unconfirmedWakeUntil = undefined;
      updateSampling();
    }
  };
}
