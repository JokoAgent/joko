import type { OperationalStore, UsageReportTotal } from "@joko/store";
import type { CollaborationGoalTreeView } from "./collaboration-goal-manager.js";

function sessionUsage(rows: readonly UsageReportTotal[] = []) {
  const tokens = rows.reduce((sum, item) => sum + item.totalTokens, 0);
  const amounts = rows.map(({ currencyCode, costMicros, costComplete, estimated }) => ({
    currencyCode, costMicros, costComplete, estimated
  }));
  const common = { scope: "session-total" as const, tokens: rows.length && Number.isSafeInteger(tokens) ? tokens : null, amounts };
  const unknown = (reason: string) => ({ ...common, costUSD: null, costBasis: "unknown", approximate: false, reason });
  if (!rows.length) return unknown("No recorded usage.");
  if (!rows.every(item => item.costComplete)) return unknown("The task contains unpriced usage.");
  // The service ledger is authoritative. Never reprice an unknown native
  // request, invent an exchange rate or combine unlike currencies.
  if (!rows.every(item => item.currencyCode === "USD")) return unknown("Costs are available in their original currencies.");
  const micros = rows.reduce((sum, item) => sum + item.costMicros, 0);
  if (!Number.isSafeInteger(micros)) return unknown("The total exceeds the supported range.");
  const approximate = rows.some(item => item.estimated);
  return { ...common, costUSD: micros / 1_000_000, costBasis: !approximate ? "actual" : rows.every(item => item.estimated) ? "reference" : "mixed",
    approximate, reason: null };
}

/** The caller must own the original Lead and goal. Only local Workers still
 * assigned to this goal may contribute usage. Paired receipts have no local
 * task authority. */
export function extensionTeamSnapshot(store: OperationalStore, ownerId: string, tree: CollaborationGoalTreeView,
  enabled: (targetId: string) => boolean) {
  const lead = tree.goal.leadSessionId;
  const sessions = new Map(tree.workers.flatMap(worker => {
    if (!worker.sessionId || worker.goalId !== tree.goal.id) return [];
    const task = store.findSession(worker.sessionId)?.descriptor;
    if (!task || task.deletedAt !== undefined || task.remoteWorkspace || task.targetId !== worker.targetId
      || store.findCollaborationWorkerBySession(task.id)?.id !== worker.id || !enabled(task.targetId)) return [];
    return [[worker.id, task] as const];
  }));
  const usage = store.sessionUsageTotals(ownerId, [lead, ...Array.from(sessions.values(), session => session.id)]);
  const pending = (sessionId: string) => store.listInteractions({ sessionId, status: "open", limit: 1 }).length > 0;
  const waitingForUser = pending(lead);
  const leadWorking = waitingForUser || store.listRuns({ sessionId: lead, activeOnly: true, limit: 1 }).length > 0
    || store.listQueueItems({ sessionId: lead, states: ["accepted", "dispatching", "dispatch_unknown", "backend_accepted"], limit: 1 }).length > 0;
  const completedRuns = new Map<string, string>();
  const times = new Map<string, { acceptedAt: number; startedAt?: number }>();
  for (const { dispatch, queueItem } of tree.queue) {
    if (!queueItem || sessions.get(dispatch.workerId)?.id !== queueItem.sessionId) continue;
    if (queueItem.state === "completed") completedRuns.set(queueItem.runId, dispatch.workerId);
    const time = times.get(dispatch.workerId) ?? { acceptedAt: queueItem.createdAt };
    time.acceptedAt = Math.min(time.acceptedAt, queueItem.createdAt);
    const start = queueItem.backendAcceptedAt;
    if (start !== undefined) time.startedAt = Math.min(time.startedAt ?? start, start);
    times.set(dispatch.workerId, time);
  }
  return { ...tree, coordinatorUsage: sessionUsage(usage.get(lead)), waitingForUser, leadWorking,
    workers: tree.workers.map(worker => {
      const session = sessions.get(worker.id);
      if (!session) return worker;
      const run = store.listRuns({ sessionId: session.id, limit: 1 })[0]?.descriptor;
      const completed = !worker.runtimeReleased && (worker.status === "idle" || worker.status === "completed")
        && run?.state === "completed" && run.endedAt !== undefined && completedRuns.get(run.id) === worker.id;
      return { ...worker, ...times.get(worker.id), timingBasis: "service-queue",
        waitingForUser: !session.archived && !worker.runtimeReleased && pending(session.id),
        usage: sessionUsage(usage.get(session.id)),
        ...(run?.startedAt !== undefined && { lastTurnStartedAt: run.startedAt }),
        ...(run?.endedAt !== undefined && { lastTurnEndedAt: run.endedAt }),
        ...(completed && { completedAt: run.endedAt }) };
    }) };
}
