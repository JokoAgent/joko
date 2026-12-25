import {
  createSleepAware as createLocalSleepAware,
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
