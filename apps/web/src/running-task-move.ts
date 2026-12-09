import type { CollaborationGoalTreeView, CollaborationGoalView, SessionView } from "./model.js";
import { sameSessionProjectPlacement, sessionProjectMoveBlock, type SessionProjectNavigationPlacement } from "./session-project-navigation.js";

export type RunningTaskMoveMode = "afterTurn" | "stopNow";

export const RUNNING_TASK_MOVE_SETTLE_MS = 500;
export const RUNNING_TASK_MOVE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

export interface PendingRunningTaskMove {
  readonly owner: string | undefined;
  readonly sessionId: string;
  readonly sessionName: string;
  readonly placement: SessionProjectNavigationPlacement;
  readonly destinationName: string;
  readonly mode: RunningTaskMoveMode;
  readonly teamSessionIds: readonly string[];
  readonly retryCount?: number;
}

export interface CollaborationTeamReader {
  listCollaborationGoals?(sessionId: string, includeArchived?: boolean, signal?: AbortSignal): Promise<readonly CollaborationGoalView[]>;
  getCollaborationGoalTree?(goalId: string, signal?: AbortSignal): Promise<CollaborationGoalTreeView>;
}

export function isSessionMoveBusy(session: Pick<SessionView, "state" | "activeRunId">): boolean {
  return session.state === "running" || session.state === "waiting" || session.state === "retrying" || session.activeRunId !== undefined;
}

export async function discoverActiveCollaborationWorkerSessionIds(
  sessionId: string,
  reader: CollaborationTeamReader
): Promise<readonly string[]> {
  if (!reader.listCollaborationGoals || !reader.getCollaborationGoalTree) return [];
  try {
    const goals = await reader.listCollaborationGoals(sessionId, false);
    const activeGoals = goals.filter((goal) => goal.status === "active");
    if (activeGoals.length === 0) return [];
    const ids = new Set<string>();
    const trees = await Promise.allSettled(activeGoals.map((goal) => reader.getCollaborationGoalTree!(goal.id)));
    for (const outcome of trees) {
      if (outcome.status !== "fulfilled") continue;
      for (const worker of outcome.value.workers) {
        if (worker.sessionId === undefined || worker.sessionId === sessionId) continue;
        if (worker.status === "archived" || worker.status === "completed" || worker.status === "failed") continue;
        ids.add(worker.sessionId);
      }
    }
    return [...ids];
  } catch {
    return [];
  }
}

export function busyTeamSessionsForMove(
  session: SessionView,
  teamSessionIds: readonly string[],
  sessions: readonly SessionView[]
): readonly SessionView[] {
  const byId = new Map(sessions.map((candidate) => [candidate.id, candidate] as const));
  const result: SessionView[] = [];
  if (isSessionMoveBusy(session)) result.push(session);
  for (const workerSessionId of teamSessionIds) {
    const workerSession = byId.get(workerSessionId);
    if (workerSession === undefined || workerSession.archived || workerSession.state === "closed") continue;
    if (isSessionMoveBusy(workerSession)) result.push(workerSession);
  }
  return result;
}

export function resolvePendingRunningTaskMove(
  pending: PendingRunningTaskMove,
  sessions: readonly SessionView[]
): "wait" | "dispatch" | "cancel" {
  const session = sessions.find((candidate) => candidate.id === pending.sessionId);
  if (session === undefined) return "cancel";
  if (sameSessionProjectPlacement(session, pending.placement)) return "cancel";
  const block = sessionProjectMoveBlock(session);
  if (block !== undefined && block !== "busy") return "cancel";
  if (busyTeamSessionsForMove(session, pending.teamSessionIds, sessions).length > 0) return "wait";
  return "dispatch";
}

export function runningTaskMoveDelayMs(pending: Pick<PendingRunningTaskMove, "retryCount">): number {
  const retryCount = pending.retryCount ?? 0;
  if (retryCount <= 0) return RUNNING_TASK_MOVE_SETTLE_MS;
  return RUNNING_TASK_MOVE_RETRY_DELAYS_MS[Math.min(retryCount - 1, RUNNING_TASK_MOVE_RETRY_DELAYS_MS.length - 1)]!;
}

/**
 * Determines whether a failed move dispatched from `pendingRunningMoves` should
 * re-enter the waiting/retry queue instead of dropping on a turn-end race.
 */
export function nextRunningTaskMoveRetry(
  pending: PendingRunningTaskMove,
  sessions: readonly SessionView[]
): PendingRunningTaskMove | undefined {
  const outcome = resolvePendingRunningTaskMove(pending, sessions);
  if (outcome === "cancel") return undefined;
  if (outcome === "wait") return { ...pending, retryCount: 0 };
  const retryCount = (pending.retryCount ?? 0) + 1;
  if (retryCount > RUNNING_TASK_MOVE_RETRY_DELAYS_MS.length) return undefined;
  return { ...pending, retryCount };
}
