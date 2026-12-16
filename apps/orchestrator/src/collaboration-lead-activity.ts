import { StoreClosedError, type OperationalStore } from "@joko/store";
import type { PairedWorkerController } from "./paired-worker-controller.js";

const OBSERVE_INTERVAL_MS = 2_000;
const MAX_OBSERVATION_AGE_MS = 6_000;

/** Navigation activity is read separately from the Lead's Run, Queue and lifecycle. */
export function observeCollaborationLeadActivity(
  store: OperationalStore,
  paired: Pick<PairedWorkerController, "observeLeadActivity">,
  changed: (leadSessionIds: readonly string[]) => void
): () => void {
  const abort = new AbortController();
  let pairedTurns: Awaited<ReturnType<PairedWorkerController["observeLeadActivity"]>> = [];
  let observedAt = 0;
  let polling = false;
  let scheduled = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  const stop = () => {
    if (abort.signal.aborted) return;
    abort.abort();
    if (timer !== undefined) { clearInterval(timer); timer = undefined; }
    unsubscribe?.();
    unsubscribe = undefined;
  };
  const publish = () => {
    if (abort.signal.aborted) return;
    let active: Set<string>;
    try {
      active = localCollaborationLeadActivity(store);
    } catch (error) {
      if (error instanceof StoreClosedError) {
        stop();
        return;
      }
      throw error;
    }
    if (Date.now() - observedAt < MAX_OBSERVATION_AGE_MS) {
      for (const turn of pairedTurns) if (turn.current()) active.add(turn.leadSessionId);
    }
    changed([...active].sort());
  };
  unsubscribe = store.subscribe(event => {
    if (abort.signal.aborted || scheduled || !["run_state", "session_changed", "device_changed"].includes(event.payload.type)) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; publish(); });
  });
  const refresh = () => {
    publish();
    if (abort.signal.aborted || polling) return;
    polling = true;
    void paired.observeLeadActivity(abort.signal).catch(() => []).then(turns => {
      if (abort.signal.aborted) return;
      pairedTurns = turns;
      observedAt = Date.now();
      publish();
    }).finally(() => { polling = false; });
  };
  timer = setInterval(refresh, OBSERVE_INTERVAL_MS);
  timer.unref?.();
  refresh();
  return stop;
}

function localCollaborationLeadActivity(store: OperationalStore): Set<string> {
  const active = new Set<string>();
  for (const goal of store.listCollaborationGoals({ statuses: ["active"] })) {
    const lead = store.findSession(goal.leadSessionId)?.descriptor;
    if (!lead || lead.archived || lead.deletedAt !== undefined || lead.targetId !== goal.targetId || lead.backendId !== goal.backendId) continue;
    const hasWorkingMember = store.listCollaborationWorkers({ goalId: goal.id }).some(worker => {
      if (!worker.sessionId || worker.runtimeReleased || ["provisioning", "stopping", "stopped", "archived"].includes(worker.status)) return false;
      const task = store.findSession(worker.sessionId)?.descriptor;
      if (!task || task.archived || task.deletedAt !== undefined || task.binding.generation !== worker.sessionGeneration) return false;
      return store.listRuns({ sessionId: task.id, activeOnly: true }).some(({ descriptor: run }) =>
        (run.state === "running" || run.state === "retrying") && (run.activeAttemptId === undefined
          || store.getAttempt(run.activeAttemptId).descriptor.generation === task.binding.generation));
    });
    if (hasWorkingMember) active.add(goal.leadSessionId);
  }
  return active;
}
