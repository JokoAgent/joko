import type { TaskMessageOrigin } from "@joko/core";
import { operationBodyHash, type OperationalStore, type StoredSession } from "@joko/store";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { taskServiceInputOrigin } from "./task-message-origin.js";
import { SessionHelperError } from "./session-helper-error.js";
import { isSilentTaskRun, persistSessionTaskActivity } from "./session-task-activity.js";
import type { EnqueueResult, SessionHost } from "./session-host.js";

type Receipt = NonNullable<TaskMessageOrigin["dispatchReceipt"]>;
const scope = "dispatch.quiet-archive";
interface QuietReturn { runId: string; since: string; binding: string; }

/** Sender text, a historical relationship and a task URL cannot establish an
 * active dispatch. Receipt messages never open a second return route. */
export function dispatchReceipt(store: OperationalStore, context: BridgeToolCallContext, args: Readonly<Record<string, unknown>>,
  targetId: string | undefined, excluded: (id: string) => boolean): Receipt | undefined {
  const status = args["receipt_status"];
  const invalid = () => new SessionHelperError("INVALID_ARGS", "A result can only return to this turn's original local dispatcher.");
  if (status !== undefined && status !== "done" && status !== "failed" && status !== "blocked") throw invalid();
  const input = context.inputQueueItem;
  if (input && context.assertCurrent && targetId && targetId !== context.sessionId
    && Object.keys(args).every(key => ["target_session_id", "message", "delivery", "silent", "receipt_status"].includes(key))) {
    context.assertCurrent();
    const item = store.findQueueItemByRunId(context.sessionId, input.runId, { includeCleared: true });
    if (item && item.id === input.id && input.attemptId && item.attemptId === input.attemptId
      && (item.state === "dispatching" || item.state === "backend_accepted")
      && !store.findCollaborationDispatchByOperation(item.operationId)) {
      const source = taskServiceInputOrigin(store, context.sessionId, item.operationId);
      if (source && source.senderSessionId === targetId && !source.senderDeviceId && !source.dispatchReceipt
        && !excluded(targetId) && !excluded(context.sessionId)) return status ?? "received";
    }
  }
  if (status !== undefined) throw invalid();
  return;
}

function binding(store: OperationalStore, row: StoredSession) {
  const { backendId, targetId, binding: native } = row.descriptor;
  return operationBodyHash({ backendId, targetId, targetRevision: store.getTarget(targetId).revision.toString(),
    opaqueRef: native.opaqueRef, nativeSessionId: native.nativeSessionId ?? null });
}

export function admitSilentReturn(store: OperationalStore, result: EnqueueResult, restored: boolean) {
  const { sessionId, runId } = result;
  persistSessionTaskActivity(store, sessionId, { runId, inboxPolicy: "silent", completionNotification: "none" });
  if (restored) store.setSetting("service", scope, sessionId, { runId, since: store.readRevision().toString(),
    binding: binding(store, store.getSession(sessionId)) } satisfies QuietReturn);
}

/** Reuse the normal idle and lifecycle checks, including after a restart.
 * A user input, approval, binding change or new task owner ends the lease. */
export async function finishDispatchReturns(store: OperationalStore, host: Pick<SessionHost, "prepareHelperTaskArchive">) {
  for (const row of store.listSettings("service", scope)) {
    const id = row.key, receipt = row.value as QuietReturn;
    const run = store.findRun(receipt.runId)?.descriptor;
    if (run && !["completed", "failed", "aborted"].includes(run.state)) continue;
    const session = store.findSession(id);
    const unchanged = () => store.findSetting("service", scope, id)?.revision === row.revision;
    const eligible = () => {
      const current = store.findSession(id);
      return current && !current.descriptor.archived && !current.descriptor.pinned && !current.descriptor.snooze
        && current.descriptor.deletedAt === undefined && binding(store, current) === receipt.binding
        && !store.hasActivitySinceScheduleStart(id, receipt.runId, BigInt(receipt.since))
        && isSilentTaskRun(store, id, receipt.runId) && unchanged();
    };
    if (session && run?.sessionId === id && run.state === "completed" && eligible()) {
      const commit = await host.prepareHelperTaskArchive(session, () => {
        if (!eligible()) throw new Error("The returned task changed before archival.");
      });
      if (commit && eligible()) commit();
    }
    if (unchanged()) store.deleteSetting("service", scope, id);
  }
}
