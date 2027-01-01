import type {
  AppSnapshot,
  ScheduleDeletionResultView,
  ScheduleGeneratedSessionDispositionView,
  ScheduleHistoryPageView,
  SchedulerRuntimeView,
  ScheduleView,
  SessionView
} from "./model.js";
import type { WorktreeRemovalPreflightSummary } from "./worktree-removal-preflight.js";

export type GeneratedSessionDisposition = ScheduleGeneratedSessionDispositionView;

export interface ScheduleDeletionAccess {
  listScheduleRunHistory(scheduleId: string, pageToken?: string, pageSize?: number): Promise<ScheduleHistoryPageView>;
  getSchedulerRuntime(signal?: AbortSignal): Promise<SchedulerRuntimeView>;
  deleteSchedule(scheduleId: string, disposition: GeneratedSessionDisposition): Promise<ScheduleDeletionResultView>;
}

export type ScheduleDeletionResult = ScheduleDeletionResultView;

export interface ScheduleDeletionReview {
  preview(): Promise<ScheduleDeletionPreview>;
  remove(disposition: GeneratedSessionDisposition): Promise<ScheduleDeletionResult>;
}

/** Keep one deletion dialog on its original connection, schedule and generated tasks. */
export function beginScheduleDeletionReview(
  schedule: ScheduleView,
  access: ScheduleDeletionAccess,
  current: () => AppSnapshot | undefined,
  prepare: SessionRemovalPreparer
): ScheduleDeletionReview {
  const generation = current()?.generation;
  const taskGenerations = new Map<string, bigint>();
  const read = () => {
    const snapshot = current();
    const live = snapshot?.schedules.find(item => item.id === schedule.id);
    if (!snapshot || snapshot.generation !== generation || !live || live.revision !== schedule.revision
      || live.targetId !== schedule.targetId || live.backendId !== schedule.backendId || live.source !== schedule.source) {
      throw new Error("The original schedule or computer changed. Review it again.");
    }
    const sessions = snapshot.sessions.filter(task => task.automationOrigin?.scheduleId === schedule.id);
    for (const task of sessions) {
      const expected = taskGenerations.get(task.id);
      if (expected !== undefined && expected !== task.generation) throw new Error("The generated task changed. Review the schedule again.");
      taskGenerations.set(task.id, task.generation);
    }
    const identities = sessions.map(task => JSON.stringify([task.id, !!task.activeCollaborationLead]));
    return { sessions, key: JSON.stringify(identities.sort()) };
  };
  let reviewed: string | undefined;
  let request = 0;
  return {
    async preview() {
      const sequence = ++request;
      reviewed = undefined;
      const before = read();
      const check = () => {
        if (sequence !== request || read().key !== before.key) throw new Error("The generated tasks changed. Review them again.");
      };
      const result = await prepareScheduleDeletion(access, schedule, before.sessions, sessions => {
        check();
        return prepare(sessions);
      });
      check();
      reviewed = before.key;
      return result;
    },
    async remove(disposition) {
      const latest = read();
      if (latest.key !== reviewed) throw new Error("The generated tasks changed. Review them again.");
      reviewed = undefined;
      return deleteScheduleWithGeneratedSessions(access, schedule, disposition, latest.sessions);
    }
  };
}

export interface ScheduleDeletionPreview {
  readonly generatedSessionIds: readonly string[];
  readonly inflightCount: number;
  readonly worktreeRemoval: WorktreeRemovalPreflightSummary;
}

export type SessionRemovalPreparer = (
  sessions: readonly SessionView[]
) => Promise<WorktreeRemovalPreflightSummary | undefined>;

/** Preview only Sessions carrying the authoritative automation origin. A history
 * primary may be a pre-existing task selected by a script and is never ownership proof. */
export async function collectScheduleGeneratedSessionIds(
  _access: Pick<ScheduleDeletionAccess, "listScheduleRunHistory">,
  schedule: ScheduleView,
  knownSessions?: readonly SessionView[]
): Promise<readonly string[]> {
  const ids = new Set<string>();
  for (const session of knownSessions ?? []) {
    if (session.automationOrigin?.scheduleId === schedule.id) {
      ids.add(session.id);
    }
  }
  return [...ids];
}

export async function prepareScheduleDeletion(
  access: Pick<ScheduleDeletionAccess, "listScheduleRunHistory" | "getSchedulerRuntime">,
  schedule: ScheduleView,
  knownSessions: readonly SessionView[],
  prepareSessionRemoval: SessionRemovalPreparer
): Promise<ScheduleDeletionPreview> {
  const [generatedSessionIds, runtime] = await Promise.all([
    collectScheduleGeneratedSessionIds(access, schedule, knownSessions),
    access.getSchedulerRuntime()
  ]);
  const generated = new Set(generatedSessionIds);
  const worktreeRemoval = await prepareSessionRemoval(
    knownSessions.filter((session) => generated.has(session.id))
  );
  if (worktreeRemoval === undefined) {
    throw new Error("The Schedule deletion preview is no longer current.");
  }
  return {
    generatedSessionIds,
    inflightCount: runtime.runs.filter((run) => run.scheduleId === schedule.id).length,
    worktreeRemoval
  };
}

/**
 * Submit one durable service operation. The service re-collects generated tasks at commit time,
 * fences active occurrences, and persists the cleanup manifest before removing the Schedule.
 */
export async function deleteScheduleWithGeneratedSessions(
  access: ScheduleDeletionAccess,
  schedule: ScheduleView,
  disposition: GeneratedSessionDisposition,
  _knownSessions?: readonly SessionView[]
): Promise<ScheduleDeletionResult> {
  return access.deleteSchedule(schedule.id, disposition);
}
