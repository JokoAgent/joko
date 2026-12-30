import { timestampMs } from "@bufbuild/protobuf/wkt";
import { ScheduleRunOutcome, type Schedule } from "./gen/joko/v1/runtime_pb.js";
import { scheduleCheckSucceeded, schedulePullRequestUrl } from "./schedule-pull-request.js";

type Check = Parameters<typeof scheduleCheckSucceeded>[0] & { readonly transientQuiet?: boolean };

/** Feed one schedule newest first, including read results and taskless probes. */
export function createScheduleFailureReader() {
  const healthy = new Set<unknown>();
  let merged = false;
  let succeeded = false;
  return (run: {
    readonly state: string;
    readonly preRun?: Check;
    readonly pullRequestSkipReason?: unknown;
    readonly pullRequestUrl?: unknown;
    readonly failureDismissedAt?: unknown;
  }): boolean => {
    if (run.state === "completed") succeeded = true;
    if (succeeded) return false;
    const gate = run.preRun;
    const recovered = gate?.decision === "block" && (merged || healthy.has(gate.checkSource));
    if (run.state === "skipped" && run.pullRequestSkipReason === "PR_FOLLOW_MERGED"
      && schedulePullRequestUrl(run.pullRequestUrl)) merged = true;
    if ((run.state === "skipped" || run.state === "failed") && gate && scheduleCheckSucceeded(gate)) healthy.add(gate.checkSource);
    return (run.state === "interrupted" || run.state === "failed" && !gate?.transientQuiet)
      && run.failureDismissedAt === undefined && !recovered;
  };
}

export type ScheduleInboxNotice = "done" | "error";
interface ScheduleInboxActivity {
  /** Completion acknowledges all observed terminal results, including a stop. */
  readonly at: number;
  readonly notice?: ScheduleInboxNotice;
}

interface InboxRun {
  readonly id: string;
  readonly sessionId: string;
  readonly state: "running" | "skipped" | "completed" | "failed" | "interrupted" | "aborted";
  readonly triggeredAt: number;
  readonly finishedAt?: number;
  readonly readAt?: unknown;
  readonly failureDismissedAt?: unknown;
  readonly preRun?: Check;
  readonly pullRequestUrl?: string;
  readonly pullRequestSkipReason?: string;
}

export function scheduleInboxActivity(schedules: readonly { readonly sessionId?: string; readonly history: readonly InboxRun[] }[]) {
  const activity = new Map<string, ScheduleInboxActivity>();
  for (const schedule of schedules) {
    const active = createScheduleFailureReader();
    // The trigger ID is the decimal store sequence. Do not lose bigint precision on equal fire times.
    const history = [...schedule.history].sort((a, b) => b.triggeredAt - a.triggeredAt
      || b.id.length - a.id.length || b.id.localeCompare(a.id));
    for (const run of history) {
      if (run.finishedAt === undefined || run.state === "running") continue;
      const failed = active(run);
      if (!run.sessionId || run.readAt !== undefined || run.state === "skipped") continue;
      const previous = activity.get(run.sessionId);
      let notice = previous?.notice;
      if (!schedule.sessionId || schedule.sessionId === run.sessionId) {
        if (failed) notice = "error";
        else if (run.state === "completed") notice ??= "done";
      }
      activity.set(run.sessionId, { at: Math.max(previous?.at ?? 0, run.finishedAt), notice });
    }
  }
  return activity;
}

export function scheduleRunHistoryState(outcome: ScheduleRunOutcome): InboxRun["state"] {
  switch (outcome) {
    case ScheduleRunOutcome.SUCCEEDED: return "completed";
    case ScheduleRunOutcome.SKIPPED: return "skipped";
    case ScheduleRunOutcome.ABORTED: return "aborted";
    case ScheduleRunOutcome.INTERRUPTED: return "interrupted";
    case ScheduleRunOutcome.FAILED: return "failed";
    default: return "running";
  }
}

export function inboxActivityFromSchedules(schedules: readonly Schedule[]) {
  return scheduleInboxActivity(schedules.map(schedule => ({
    sessionId: schedule.sessionId,
    history: schedule.recentRuns.map(run => ({
      id: run.triggerId, state: scheduleRunHistoryState(run.outcome), sessionId: run.sessionId,
      triggeredAt: run.triggeredAt ? timestampMs(run.triggeredAt) : 0,
      finishedAt: run.finishedAt && timestampMs(run.finishedAt), readAt: run.readAt, failureDismissedAt: run.failureDismissedAt,
      preRun: run.preRun, pullRequestUrl: run.pullRequestUrl, pullRequestSkipReason: run.pullRequestSkipReason
    }))
  })));
}
