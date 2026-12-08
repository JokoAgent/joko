import type { CollaborationGoalTreeView, CollaborationGoalView, SessionView } from "./model.js";
import { sameSessionProjectPlacement, sessionProjectMoveBlock, type SessionProjectNavigationPlacement } from "./session-project-navigation.js";

export type RunningTaskMoveMode = "afterTurn" | "stopNow";

export interface PendingRunningTaskMove {
  readonly owner: string | undefined;
  readonly sessionId: string;
  readonly sessionName: string;
  readonly placement: SessionProjectNavigationPlacement;
  readonly destinationName: string;
  readonly mode: RunningTaskMoveMode;
  readonly teamSessionIds: readonly string[];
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
