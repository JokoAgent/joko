import type { TaskMessageOrigin } from "@joko/core";
import { operationBodyHash, TaskShareStore, type OperationalStore, type StoredSession } from "@joko/store";
import type { ScheduleRunNotificationController } from "./schedule-run-notifications.js";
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

export function localDispatchHint(source: TaskMessageOrigin, zh: boolean): string {
  const sender = JSON.stringify(source.senderSessionId);
  const status = source.dispatchReceipt;
  if (!status) return zh
    ? `仅在有结果或确实需要回复时，使用 send_to_session 向 target_session_id=${sender} 回传，可附 receipt_status="done"、"failed" 或 "blocked"。发起方能查看进度。不要只回复收到，也不要自动重试。`
    : `If a reply is needed, use send_to_session with target_session_id=${sender} and optional receipt_status="done", "failed" or "blocked". The dispatcher can already see progress. Do not send acknowledgements or automatically retry.`;
  const report = zh ? `这是一条派单回执（${status}）。不要自动回复。`
    : `This task report has status ${status}. Do not send an automatic reply.`;
  if (status === "blocked" || status === "failed") return report;
  return report + (zh
    ? `核实结果并确认无需跟进后，可调用 complete_sessions 标记子任务完成，session_ids=[${sender}]。`
    : ` After verifying the result and confirming no further work is needed, you can mark the task complete with complete_sessions and session_ids=[${sender}].`);
}

export function supportsQuietTurn(store: OperationalStore, sessionId: string) {
  const task = store.getSession(sessionId).descriptor;
  return !task.remoteWorkspace && !store.getTarget(task.targetId).descriptor.remoteWorkspace
    && !store.hasAdmittedTaskGuestInput(sessionId) && !store.findSessionRuntimePolicy(sessionId)
    && !new TaskShareStore(store).list().some(row => row.sessionId === sessionId
      && row.sessionCreatedAt === task.createdAt && row.status === "active");
}

export function setTurnNotification(store: OperationalStore, context: BridgeToolCallContext, mode: "notify" | "silent",
  schedules: ScheduleRunNotificationController | undefined, now: number) {
  return store.transaction(() => {
    const { sessionId, inputQueueItem: input } = context;
    if (!input || !context.assertCurrent || !context.localProductScope || !supportsQuietTurn(store, sessionId)) {
      throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "Only the current local task can change turn notifications.");
    }
    context.assertCurrent();
    const run = store.findRun(input.runId)?.descriptor;
    const item = store.findQueueItemByRunId(sessionId, input.runId, { includeCleared: true });
    if (!item || input.id !== item.id || !input.attemptId || item.attemptId !== input.attemptId
      || (item.state !== "dispatching" && item.state !== "backend_accepted")
      || !run || run.sessionId !== sessionId || run.activeAttemptId !== input.attemptId || run.state !== "running"
      || store.listInteractions({ sessionId, status: "open", limit: 1 }).length) {
      throw new SessionHelperError("STALE_SCOPE", "The current task turn is no longer available.");
    }
    if (run.source === "schedule") {
      if (!schedules) throw new SessionHelperError("HOST_NOT_READY", "The schedule owner is unavailable.");
      const request = { sessionId, targetId: context.targetId, generation: context.generation, inputQueueItem: input };
      if (mode === "silent") schedules.silence(request);
      else schedules.notify(request);
    } else {
      store.setRunNotification(sessionId, run.id, mode);
      if (store.findLatestTaskActivityRun(sessionId)?.descriptor.id === run.id) {
        persistSessionTaskActivity(store, sessionId, { runId: run.id, inboxPolicy: mode });
      }
    }
    if (mode === "notify") {
      if (store.findSetting<QuietReturn>("service", scope, sessionId)?.value.runId === run.id) {
        store.deleteSetting("service", scope, sessionId);
      }
      if (store.getSession(sessionId).descriptor.snooze) store.setSessionSnooze(sessionId, "wake", now);
    }
    return { session_id: sessionId, mode, ...(mode === "silent" ? { silenced: true } : { notified: true }) };
  });
}

export function admitSilentReturn(store: OperationalStore, result: EnqueueResult, archive: boolean) {
  const { sessionId, runId } = result;
  store.setRunNotification(sessionId, runId, "silent");
  persistSessionTaskActivity(store, sessionId, { runId, inboxPolicy: "silent", completionNotification: "none" });
  if (archive) store.setSetting("service", scope, sessionId, { runId, since: store.readRevision().toString(),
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
