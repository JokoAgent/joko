import { create } from "@bufbuild/protobuf";
import { timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import { EntityKind } from "./gen/joko/v1/common_pb.js";
import { OperationMutationSchema, type OperationMutation } from "./gen/joko/v1/operation_pb.js";
import { RunState, ScheduleRunOutcome, ScheduleState, TaskInboxPolicy, type Schedule, type Session } from "./gen/joko/v1/runtime_pb.js";

export type InboxPolicy = "default" | "silent" | "notify";

export function taskInboxPolicy(policy: TaskInboxPolicy | undefined): InboxPolicy {
  return policy === TaskInboxPolicy.NOTIFY ? "notify" : policy === TaskInboxPolicy.SILENT ? "silent" : "default";
}

export function activeInboxSchedule(schedule: Schedule): boolean {
  return schedule.state === ScheduleState.ENABLED || schedule.state === ScheduleState.RUNNING;
}

export function unreadInboxRunTimes(schedules: readonly Schedule[]): Map<string, number> {
  const times = new Map<string, number>();
  for (const schedule of schedules) {
    for (const run of schedule.recentRuns) {
      if (!run.sessionId || run.readAt || !run.finishedAt) continue;
      const terminal = run.outcome === ScheduleRunOutcome.UNSPECIFIED ? [RunState.SUCCEEDED, RunState.FAILED, RunState.ABORTED].includes(run.state)
        : [ScheduleRunOutcome.SUCCEEDED, ScheduleRunOutcome.FAILED, ScheduleRunOutcome.ABORTED, ScheduleRunOutcome.INTERRUPTED].includes(run.outcome);
      if (!terminal) continue;
      times.set(run.sessionId, Math.max(times.get(run.sessionId) ?? 0, timestampMs(run.finishedAt)));
    }
  }
  return times;
}

export function inboxCompletionTime(session: Session, unreadRunAt?: number): number {
  return Math.max(session.lastActivityAt ? timestampMs(session.lastActivityAt) : 0,
    session.attention?.unread && session.attention.updatedAt ? timestampMs(session.attention.updatedAt) : 0, unreadRunAt ?? 0);
}

export interface InboxCompletionView {
  readonly keepOpen: boolean;
  readonly handledAt?: number;
  readonly showCompleted: boolean;
  readonly retentionKey: string;
}

export function inboxCompletionView(session: Session): InboxCompletionView | undefined {
  const state = session.inboxCompletion;
  return state && { keepOpen: state.keepOpen, showCompleted: state.showCompleted, retentionKey: state.retentionKey,
    ...(state.handledAt ? { handledAt: timestampMs(state.handledAt) } : {}) };
}

export function sameInboxCompletion(a?: InboxCompletionView, b?: InboxCompletionView): boolean {
  return a?.retentionKey === b?.retentionKey && a?.keepOpen === b?.keepOpen
    && a?.showCompleted === b?.showCompleted && a?.handledAt === b?.handledAt;
}

export function retainedInboxCompletion(session: Session | undefined, schedules: readonly Schedule[], generation: bigint | undefined,
  observedAt: number, expected?: InboxCompletionView): OperationMutation | undefined {
  if (!session || !(session.inboxSnoozeAllowed || session.inboxCompletion?.keepOpen) || session.archived || !session.lastActivityAt || !generation || session.nativeBinding?.runtimeGeneration !== generation
    || !session.version?.revision?.value || !Number.isSafeInteger(observedAt) || observedAt < 1) return undefined;
  const receipt = inboxCompletionView(session);
  if (!sameInboxCompletion(receipt, expected)) return undefined;
  if (receipt && (!receipt.keepOpen || !receipt.retentionKey || receipt.showCompleted && !receipt.handledAt)) return undefined;
  const schedule = session.pinned ? undefined : schedules.find(row => activeInboxSchedule(row)
    && (row.sessionId === session.sessionId || row.scheduleId === session.automationOrigin?.scheduleId));
  if (!session.pinned && (!receipt && !schedule || schedule && !schedule.version?.revision?.value)) return undefined;
  return create(OperationMutationSchema, {
    preconditions: [{ entity: { kind: EntityKind.SESSION, id: session.sessionId }, expectedRevision: session.version.revision, expectedGeneration: generation },
      ...(schedule ? [{ entity: { kind: EntityKind.SCHEDULE, id: schedule.scheduleId }, expectedRevision: schedule.version?.revision }] : [])],
    payload: { case: "applyOfflineInboxIntent", value: { sessionId: session.sessionId, backendId: session.backendId, targetId: session.targetId,
      runtimeGeneration: generation, basedOnUserInputAt: session.lastUserInputAt, basedOnActivityAt: timestampFromMs(observedAt),
      ...(receipt ? { retentionKey: receipt.retentionKey } : {}), choice: receipt?.showCompleted
        ? { case: "reopen", value: timestampFromMs(receipt.handledAt!) } : { case: "complete", value: true } } }
  });
}

export const taskInboxSections = ["inbox", "working", "snoozed", "archived"] as const;
export type TaskInboxSection = typeof taskInboxSections[number];
export type TaskSnoozeChoice = number | "indefinitely" | "wake";

export function taskSnoozeDeadline(snooze?: { readonly until?: number }): number {
  return snooze === undefined ? 0 : snooze.until ?? Number.POSITIVE_INFINITY;
}

export function taskInboxWakeAt(task: {
  readonly snooze?: { readonly until?: number };
  readonly inboxAutoRunHoldUntil?: number;
}, now: number): number {
  const snooze = task.snooze?.until ?? 0;
  const followUp = task.inboxAutoRunHoldUntil ?? 0;
  return Math.min(snooze > now ? snooze : Infinity, followUp > now ? followUp : Infinity);
}

export function classifyTaskInbox(task: {
  readonly archived: boolean;
  readonly pinned?: boolean;
  readonly inboxCompletion?: { readonly handledAt?: unknown; readonly showCompleted: boolean };
  readonly snooze?: { readonly until?: number };
  readonly inboxAutoRunHoldUntil?: number;
  readonly inboxPolicy?: InboxPolicy;
  readonly projectMuted?: boolean;
  readonly activityAt?: number;
  readonly lastUserInputAt?: number;
  readonly awaiting: boolean;
  readonly running: boolean;
  readonly unread: boolean;
  readonly subscribed: boolean;
  readonly teammate: boolean;
}, now: number): TaskInboxSection | undefined {
  if (task.archived) return "archived";
  if (taskSnoozeDeadline(task.snooze) > now) return "snoozed";
  if (task.awaiting) return "inbox";
  if (task.running) return "working";
  if (task.teammate) return undefined;
  const held = task.inboxPolicy !== "notify" && (task.inboxAutoRunHoldUntil ?? 0) > now;
  if (task.inboxPolicy === "silent") {
    // The owner invalidates the handled receipt on new activity. Reading
    // a notification alone never creates one.
    if (!task.subscribed && task.inboxCompletion?.showCompleted && task.inboxCompletion.handledAt) return "archived";
    if (!task.activityAt || !Number.isFinite(task.activityAt) || task.activityAt <= (task.lastUserInputAt ?? 0)
      || !task.inboxCompletion || task.inboxCompletion.handledAt) return;
    return held ? "working" : "inbox";
  }
  if (task.projectMuted && task.inboxPolicy !== "notify") return;
  if (task.unread) return held ? "working" : "inbox";
  if (task.inboxCompletion?.showCompleted && task.inboxCompletion.handledAt) return "archived";
  if (held) return "working";
  if (task.inboxCompletion && !task.inboxCompletion.handledAt) return "inbox";
  if (task.subscribed) return "working";
  return task.pinned ? undefined : "inbox";
}

export function taskSnoozeChoices(now: number): readonly {
  readonly id: "oneHour" | "threeHours" | "thisEvening" | "tomorrow" | "nextWeek";
  readonly until: number;
}[] {
  const atLocalHour = (days: number, hour: number) => {
    const date = new Date(now);
    date.setDate(date.getDate() + days);
    return date.setHours(hour, 0, 0, 0);
  };
  const evening = atLocalHour(0, 18);
  const daysUntilMonday = (8 - new Date(now).getDay()) % 7 || 7;
  return [
    { id: "oneHour", until: now + 3_600_000 },
    { id: "threeHours", until: now + 10_800_000 },
    ...(evening > now ? [{ id: "thisEvening" as const, until: evening }] : []),
    { id: "tomorrow", until: atLocalHour(1, 9) },
    { id: "nextWeek", until: atLocalHour(daysUntilMonday, 9) }
  ];
}

export function localTaskSnoozeTime(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function parseLocalTaskSnoozeTime(value: string, now: number): number | undefined {
  const time = new Date(value).getTime();
  return time > now && time <= now + 366 * 86_400_000 && localTaskSnoozeTime(time) === value ? time : undefined;
}
