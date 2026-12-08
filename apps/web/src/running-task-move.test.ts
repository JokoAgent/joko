import { describe, expect, it, vi } from "vitest";
import type { SessionView } from "./model.js";
import {
  busyTeamSessionsForMove,
  discoverActiveCollaborationWorkerSessionIds,
  resolvePendingRunningTaskMove,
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
});
