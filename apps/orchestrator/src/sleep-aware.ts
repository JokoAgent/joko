import {
  createSleepAware as createLocalSleepAware,
  SLEEP_SCHEDULER_NETWORK_WAIT_MS,
  SLEEP_SCHEDULER_RECHECK_MS,
  type DesktopWakeRecovery,
  type SleepAwareController,
  type SleepAwareDeps,
  type SleepState
} from "@joko/contracts/desktop-sleep";

export {
  SLEEP_WAKE_STABLE_MS,
  type ObserveSleepDecision,
  type SleepDecision,
  type SleepLogFields,
  type SleepState
} from "@joko/contracts/desktop-sleep";

export interface HostWakeRecovery extends DesktopWakeRecovery {
  readonly hostGeneration: bigint;
}

export type ReadHostWake = () => HostWakeRecovery | undefined;

/** Admit one delayed timer at a time. Newly due work keeps its normal scheduling semantics. */
export function createSchedulerWakeGate(read: ReadHostWake) {
  let previous: HostWakeRecovery | undefined;
  let nextSlot = 0;
  return (now: number, planned?: number): "held" | "ready" | "catch-up" => {
    const current = read();
    if (previous?.hostGeneration !== current?.hostGeneration || previous?.suspendedAt !== current?.suspendedAt
      || previous?.confirmedAt !== current?.confirmedAt) nextSlot = 0;
    previous = current;
    if (!current) return "ready";
    const { suspendedAt, confirmedAt, networkReady } = current;
    if (confirmedAt === undefined) return "held";
    if (planned === undefined || planned > confirmedAt) return "ready";
    const elapsed = now - confirmedAt;
    if (!networkReady && elapsed >= 0 && elapsed < SLEEP_SCHEDULER_NETWORK_WAIT_MS || now < nextSlot) return "held";
    nextSlot = now + SLEEP_SCHEDULER_RECHECK_MS;
    return planned >= suspendedAt && confirmedAt - planned >= 60_000 ? "catch-up" : "ready";
  };
}

type OrchestratorSleepDeps = SleepAwareDeps & { desktopState?(): SleepState | undefined };

export function createSleepAware(deps: OrchestratorSleepDeps): SleepAwareController {
  const local = createLocalSleepAware(deps);

  function desktopState(): SleepState | undefined {
    if (local.mode === "off") return undefined;
    try { return deps.desktopState?.(); } catch { return undefined; }
  }

  return {
    ...local,
    getState: () => desktopState() ?? local.getState(),
    observe(decision, fields) {
      const current = desktopState();
      if (current === undefined) {
        local.observe(decision, fields);
      } else if (current !== "awake" && (local.mode === "shadow" || decision === "would-keep-holding")) {
        try { deps.log(decision, { ...fields, state: current }); } catch { /* Diagnostics cannot interrupt work. */ }
      }
    }
  };
}
