import { scheduleCheckSucceeded, schedulePullRequestUrl } from "@joko/contracts";
import type { SessionDescriptor } from "@joko/core";
import type { OperationalStore, ScheduleRunRecord } from "@joko/store";
import { isPartnerRoutineSchedule } from "./partner-routine-schedule.js";
import { hasExplicitTaskNotification } from "./session-task-activity.js";

const followUpWindow = 10 * 60_000;
const startGrace = 60_000;
const timingSyncGrace = 30_000;

/** Only the execution node knows the exact binding, late checks and one-run notice. */
export function inboxAutoRunHoldUntil(store: OperationalStore, task: SessionDescriptor, now = Date.now()): number | undefined {
  const delivered = task.updatedAt;
  if (task.archived || task.hidden || task.deletedAt !== undefined || !Number.isSafeInteger(delivered)
    || delivered <= 0 || delivered + followUpWindow + startGrace <= now) return;
  const bound = store.listSchedules({ sessionId: task.id, enabledOnly: true })
    .filter(schedule => schedule.sessionId === task.id && schedule.targetId === task.targetId
      && schedule.sessionMode !== "fresh" && !isPartnerRoutineSchedule(schedule));
  let until = 0;
  for (const schedule of bound) {
    if (schedule.kind === "manual") continue;
    const fire = schedule.nextRunAt ?? 0;
    if (!Number.isSafeInteger(fire) || fire > delivered + followUpWindow) continue;
    until = Math.max(until, fire > delivered ? fire + startGrace : delivered + timingSyncGrace);
  }
  if (until <= now || hasExplicitTaskNotification(store, task.id)
    || bound.some(schedule => hasActiveFailure(store, schedule.id))) return;
  return until;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function succeeded(status: string) {
  return status === "completed" || status === "succeeded" || status === "success";
}

/** Feed one schedule newest first. Only a positive check for the original
 * source or a confirmed merge can retire a blocked precheck. */
function failureReader() {
  const healthy = new Set<unknown>();
  let merged = false;
  return (run: Pick<ScheduleRunRecord, "status" | "detail" | "failureDismissedAt">) => {
    const detail = record(run.detail), gate = record(detail["preRunHook"]);
    const source = gate["checkSource"];
    const failed = run.status === "failed" || run.status === "interrupted";
    const quiet = run.status === "failed" && detail["transientQuiet"] === true;
    const recovered = gate["decision"] === "block" && (merged || healthy.has(source));
    if (run.status === "skipped" && detail["reason"] === "PR_FOLLOW_MERGED"
      && schedulePullRequestUrl(detail["pullRequestUrl"])) merged = true;
    if ((run.status === "skipped" || run.status === "failed") && scheduleCheckSucceeded({
      ...gate, status: gate["status"], decision: gate["decision"]
    })) healthy.add(source);
    return failed && run.failureDismissedAt === undefined && !quiet && !recovered;
  };
}

function hasActiveFailure(store: OperationalStore, id: string): boolean {
  const active = failureReader();
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const rows = store.listScheduleRuns(id, limit, offset);
    for (const run of rows) {
      if (succeeded(run.status)) return false;
      if (active(run)) return true;
    }
    if (rows.length < limit) return false;
  }
}

/** The task list has a recent unread window plus each task's latest result
 * and unresolved failure. History acknowledgement has a wider scope. */
export function taskScheduleAttention(runs: ReturnType<OperationalStore["scheduleRunsForInbox"]>) {
  const notices = new Map<string, "done" | "error">();
  const readers = new Map<string, ReturnType<typeof failureReader>>();
  const successful = new Set<string>();
  const latest = new Set<string>();
  const latestFailure = new Set<string>();
  const latestFailureOrInterrupt = new Set<string>();
  let unreadCount = 0;
  for (const run of runs) {
    const { sessionId, scheduleId, status } = run;
    const done = succeeded(status);
    if (done) successful.add(scheduleId);
    let active = false;
    if (!successful.has(scheduleId)) {
      let reader = readers.get(scheduleId);
      if (!reader) {
        reader = failureReader();
        readers.set(scheduleId, reader);
      }
      active = reader(run);
    }
    const unread = run.readAt === undefined && (done || status === "failed" || status === "interrupted"
      || status === "aborted" || status === "cancelled");
    const recent = unread && ++unreadCount <= 200;
    if (!sessionId) continue;
    if (active) {
      const current = status === "failed" ? !latestFailure.has(sessionId) : !latestFailureOrInterrupt.has(sessionId);
      if (unread && (current || recent)) notices.set(sessionId, "error");
      if (status === "failed") latestFailure.add(sessionId);
      latestFailureOrInterrupt.add(sessionId);
    }
    if (done && unread && (!latest.has(sessionId) || recent) && !notices.has(sessionId)) notices.set(sessionId, "done");
    latest.add(sessionId);
  }
  return notices;
}
