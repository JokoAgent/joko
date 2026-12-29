import {
  createSleepAware,
  resolveSleepAwareMode,
  type DesktopWakeRecovery,
  type ObserveSleepDecision,
  type SleepAwareController,
  type SleepAwareDeps,
  type SleepState
} from "@joko/contracts/desktop-sleep";

export {
  createSleepAware,
  SLEEP_CANCEL_INPUT_GRACE_MS,
  SLEEP_CLOCK_FALLBACK_MS,
  SLEEP_INPUT_CONFIRMATION_MS,
  SLEEP_SAMPLE_INTERVAL_MS,
  SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS,
  SLEEP_WAKE_STABLE_MS,
  type SleepEvent,
  type SleepLogFields,
  type SleepState
} from "@joko/contracts/desktop-sleep";

let activeSleepAware: SleepAwareController | undefined;

export function installSleepAware(deps: SleepAwareDeps): () => void {
  const tracker = createSleepAware({ ...deps,
    mode: deps.mode ?? resolveSleepAwareMode(deps.platform, process.env["JOKO_SLEEP_AWARE_MODE"]) });
  activeSleepAware = tracker;
  return () => {
    tracker.dispose();
    if (activeSleepAware === tracker) activeSleepAware = undefined;
  };
}

export function getSleepAwareState(): SleepState {
  return activeSleepAware?.getState() ?? "awake";
}

export function getDesktopPowerSleep() {
  const snapshot = activeSleepAware?.powerSleepTime();
  return snapshot && { suspended: snapshot.suspended, suspendedMs: BigInt(Math.floor(snapshot.suspendedMs)),
    screenLocked: activeSleepAware!.isScreenLocked(),
    ...(snapshot.lastPowerEventAt === undefined ? {} : { lastPowerEventAtMs: BigInt(snapshot.lastPowerEventAt) }) };
}

export function getDesktopWakeRecovery(): DesktopWakeRecovery | undefined {
  return activeSleepAware?.getRecovery();
}

export const observeSleepDecision: ObserveSleepDecision = (decision, fields) => {
  activeSleepAware?.observe(decision, fields);
};
