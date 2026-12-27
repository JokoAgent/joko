import { scheduleCheckSucceeded, schedulePullRequestUrl } from "@joko/contracts";
import type { SessionDescriptor } from "@joko/core";
import type { OperationalStore } from "@joko/store";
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

/** Read newest first. Skipped probes cannot retire a failure without a positive check receipt. */
function hasActiveFailure(store: OperationalStore, id: string): boolean {
  const healthy = new Set<unknown>();
  let merged = false;
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const rows = store.listScheduleRuns(id, limit, offset);
    for (const run of rows) {
      if (["completed", "succeeded", "success"].includes(run.status)) return false;
      const detail = record(run.detail), gate = record(detail["preRunHook"]);
      const source = gate["checkSource"];
      if (run.status === "failed" || run.status === "interrupted") {
        const quiet = run.status === "failed" && run.readAt !== undefined && detail["transientQuiet"] === true;
        const recovered = gate["decision"] === "block" && (merged || healthy.has(source));
        if (run.failureDismissedAt === undefined && !quiet && !recovered) return true;
      }
      if (run.status === "skipped" && detail["reason"] === "PR_FOLLOW_MERGED"
        && schedulePullRequestUrl(detail["pullRequestUrl"])) merged = true;
      if ((run.status === "skipped" || run.status === "failed") && scheduleCheckSucceeded({
        ...gate, status: gate["status"], decision: gate["decision"]
      })) healthy.add(source);
    }
    if (rows.length < limit) return false;
  }
}
