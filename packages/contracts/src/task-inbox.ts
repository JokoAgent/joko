import { create } from "@bufbuild/protobuf";
import { timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import { EntityKind } from "./gen/joko/v1/common_pb.js";
import { OperationMutationSchema, type OperationMutation } from "./gen/joko/v1/operation_pb.js";
import { RunState, ScheduleRunOutcome, ScheduleState, type Schedule, type Session } from "./gen/joko/v1/runtime_pb.js";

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

export function retainedInboxCompletion(session: Session | undefined, schedules: readonly Schedule[], generation: bigint | undefined, observedAt: number): OperationMutation | undefined {
  if (!session?.inboxSnoozeAllowed || session.archived || !session.lastActivityAt || !generation || session.nativeBinding?.runtimeGeneration !== generation
    || !session.version?.revision?.value || !Number.isSafeInteger(observedAt) || observedAt < 1) return undefined;
  const schedule = session.pinned ? undefined : schedules.find(row => activeInboxSchedule(row)
    && (row.sessionId === session.sessionId || row.scheduleId === session.automationOrigin?.scheduleId));
  if (!session.pinned && !schedule?.version?.revision?.value) return undefined;
  return create(OperationMutationSchema, {
    preconditions: [{ entity: { kind: EntityKind.SESSION, id: session.sessionId }, expectedRevision: session.version.revision, expectedGeneration: generation },
      ...(schedule ? [{ entity: { kind: EntityKind.SCHEDULE, id: schedule.scheduleId }, expectedRevision: schedule.version?.revision }] : [])],
    payload: { case: "applyOfflineInboxIntent", value: { sessionId: session.sessionId, backendId: session.backendId, targetId: session.targetId,
      runtimeGeneration: generation, basedOnUserInputAt: session.lastUserInputAt, basedOnActivityAt: timestampFromMs(observedAt), choice: { case: "complete", value: true } } }
  });
}

export const taskInboxSections = ["inbox", "working", "snoozed", "archived"] as const;
export type TaskInboxSection = typeof taskInboxSections[number];
export type TaskSnoozeChoice = number | "indefinitely" | "wake";

export function taskSnoozeDeadline(snooze?: { readonly until?: number }): number {
  return snooze === undefined ? 0 : snooze.until ?? Number.POSITIVE_INFINITY;
}

export function classifyTaskInbox(task: {
  readonly archived: boolean;
  readonly pinned?: boolean;
  readonly snooze?: { readonly until?: number };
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
  if (task.subscribed && !task.unread) return "working";
  return task.pinned && !task.unread ? undefined : "inbox";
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
