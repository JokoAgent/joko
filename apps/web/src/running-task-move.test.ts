import { describe, expect, it, vi } from "vitest";
import type { SessionView } from "./model.js";
import {
  RUNNING_TASK_MOVE_RETRY_DELAYS_MS,
  RUNNING_TASK_MOVE_SETTLE_MS,
  busyTeamSessionsForMove,
  discoverActiveCollaborationWorkerSessionIds,
  nextRunningTaskMoveRetry,
  resolvePendingRunningTaskMove,
  runningTaskMoveDelayMs,
  type PendingRunningTaskMove
} from "./running-task-move.js";

function session(id: string, patch: Partial<SessionView> = {}): SessionView {
  return {
    id, backendId: "backend-1", targetId: "target-1", projectId: "project-a",
    name: `Task ${id}`, state: "idle", pinned: false, archived: false, generation: 1n,
    fastMode: false, permissionMode: "ask", planMode: false, updatedAt: 1,
    ...patch
  };
}

describe("running task move orchestration", () => {
  it("discovers active collaboration worker session IDs for a lead task", async () => {
    const reader = {
      listCollaborationGoals: vi.fn(async () => [{
        id: "goal-1", revision: 1n, leadId: "lead-1", leadSessionId: "lead", backendId: "b", targetId: "t",
        sessionGeneration: 1n, backendInstanceGeneration: 1n, title: "G", objective: "O",
        status: "active" as const, createdAt: 1, updatedAt: 1
      }]),
      getCollaborationGoalTree: vi.fn(async () => ({
        goal: { id: "goal-1", revision: 1n, leadId: "lead-1", leadSessionId: "lead", backendId: "b", targetId: "t",
          sessionGeneration: 1n, backendInstanceGeneration: 1n, title: "G", objective: "O",
          status: "active" as const, createdAt: 1, updatedAt: 1 },
        workers: [
          { id: "w1", revision: 1n, goalId: "goal-1", sessionId: "worker-1", route: { backendId: "b", targetId: "t", fastMode: false, permissionMode: "ask" as const, planMode: false }, label: "W1", role: "coder", assignment: "a", status: "running" as const, focused: false, runtimeReleased: false, softLimitWarning: false, createdAt: 1, updatedAt: 1 },
          { id: "w2", revision: 1n, goalId: "goal-1", sessionId: "worker-done", route: { backendId: "b", targetId: "t", fastMode: false, permissionMode: "ask" as const, planMode: false }, label: "W2", role: "coder", assignment: "b", status: "completed" as const, focused: false, runtimeReleased: true, softLimitWarning: false, createdAt: 1, updatedAt: 1 }
        ],
        queue: []
      }))
    };
    await expect(discoverActiveCollaborationWorkerSessionIds("lead", reader)).resolves.toEqual(["worker-1"]);
  });

  it("waits until both the lead task and its active workers are idle, then dispatches", () => {
    const pending: PendingRunningTaskMove = {
      owner: "owner-1",
      sessionId: "lead",
      sessionName: "Lead",
      placement: { kind: "project", projectId: "project-b" },
      destinationName: "Project B",
      mode: "afterTurn",
      teamSessionIds: ["worker-1"]
    };

    const leadRunning = session("lead", { state: "running", activeRunId: "run-1" });
    const workerRunning = session("worker-1", { state: "running", activeRunId: "run-2" });
    const leadIdle = session("lead", { state: "idle" });
    const workerIdle = session("worker-1", { state: "idle" });

    expect(busyTeamSessionsForMove(leadRunning, ["worker-1"], [leadRunning, workerRunning]).map((s) => s.id)).toEqual(["lead", "worker-1"]);
    expect(resolvePendingRunningTaskMove(pending, [leadRunning, workerIdle])).toBe("wait");
    expect(resolvePendingRunningTaskMove(pending, [leadIdle, workerRunning])).toBe("wait");
    expect(resolvePendingRunningTaskMove(pending, [leadIdle, workerIdle])).toBe("dispatch");
    expect(resolvePendingRunningTaskMove(pending, [session("lead", { archived: true }), workerIdle])).toBe("cancel");
    expect(resolvePendingRunningTaskMove(pending, [session("lead", { projectId: "project-b" }), workerIdle])).toBe("cancel");
  });

  it("applies settle delay before initial dispatch and bounded backoff retries across turn-end races", () => {
    const base: PendingRunningTaskMove = {
      owner: "owner-1",
      sessionId: "lead",
      sessionName: "Lead",
      placement: { kind: "project", projectId: "project-b" },
      destinationName: "Project B",
      mode: "afterTurn",
      teamSessionIds: []
    };
    expect(runningTaskMoveDelayMs(base)).toBe(RUNNING_TASK_MOVE_SETTLE_MS);

    const idle = [session("lead", { state: "idle" })];
    const retry1 = nextRunningTaskMoveRetry(base, idle)!;
    expect(retry1.retryCount).toBe(1);
    expect(runningTaskMoveDelayMs(retry1)).toBe(RUNNING_TASK_MOVE_RETRY_DELAYS_MS[0]);

    const retry2 = nextRunningTaskMoveRetry(retry1, idle)!;
    expect(retry2.retryCount).toBe(2);
    expect(runningTaskMoveDelayMs(retry2)).toBe(RUNNING_TASK_MOVE_RETRY_DELAYS_MS[1]);

    // If the session resumed another turn mid-race, keep waiting and reset retryCount to 0
    const resumed = nextRunningTaskMoveRetry(retry2, [session("lead", { state: "running", activeRunId: "run-9" })])!;
    expect(resumed.retryCount).toBe(0);
    expect(runningTaskMoveDelayMs(resumed)).toBe(RUNNING_TASK_MOVE_SETTLE_MS);

    const retry3 = nextRunningTaskMoveRetry(retry2, idle)!;
    expect(retry3.retryCount).toBe(3);
    expect(runningTaskMoveDelayMs(retry3)).toBe(RUNNING_TASK_MOVE_RETRY_DELAYS_MS[2]);

    // Exhausted after 3 bounded retries
    expect(nextRunningTaskMoveRetry(retry3, idle)).toBeUndefined();
    // Never retries when cancelled (e.g. archived)
    expect(nextRunningTaskMoveRetry(base, [session("lead", { archived: true })])).toBeUndefined();
  });
});
