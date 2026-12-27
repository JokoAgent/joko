import { describe, expect, it, vi } from "vitest";
import { OperationalStore } from "@joko/store";

import {
  SCHEDULE_GATE_LOG_HEARTBEAT_MS,
  SCHEDULE_GATE_LOG_THROTTLE_MS,
  ScheduleCoordinator,
  type ScheduleConcurrencyGateDiagnostic
} from "./schedule-coordinator.js";
import type { SessionHost } from "./session-host.js";

function seedDueScripts(store: OperationalStore, now: number): SessionHost {
  store.upsertBackend({
    id: "backend-a",
    displayName: "Backend A",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-a",
    backendId: "backend-a",
    displayName: "Project A",
    workspaceRoot: "/tmp/project-a",
    managed: false,
    trusted: true
  });
  for (const id of ["sched-1", "sched-2", "sched-3"]) {
    store.upsertSchedule({
      id,
      backendId: "backend-a",
      targetId: "target-a",
      sessionMode: "fresh",
      name: `Schedule ${id}`,
      kind: "manual",
      timezone: "UTC",
      enabled: true,
      prompt: { text: `Run ${id}`, images: [], files: [], mentions: [], disposition: "prompt" },
      executionSnapshot: {
        permissionMode: "ask",
        planMode: false,
        useWorktree: false,
        refreshWorktreeRemote: false,
        scheduler: {
          format: 1,
          executionMode: "script",
          silentWhenIdle: false,
          notify: { desktop: false },
          scriptConfig: { command: "echo ok", capabilities: [] }
        }
      },
      overlapPolicy: "queue",
      misfirePolicy: "run_once",
      nextRunAt: now - 1_000,
      now
    });
  }

  const host = {
    setScheduleDispatchGate: vi.fn(() => () => undefined),
    requestQueueDrain: vi.fn(),
    reconcileScheduledWorktrees: vi.fn(async () => undefined)
  } as unknown as SessionHost;
  return host;
}

it("does not claim automatic timers before a verified wake and releases delayed jobs one at a time", async () => {
  const store = new OperationalStore(":memory:");
  let now = 1_700_000_000_000;
  const host = seedDueScripts(store, now);
  const wake = { hostGeneration: 1n, suspendedAt: now - 60_000, remoteHeld: true, networkReady: false, confirmedAt: undefined as number | undefined };
  const script = vi.fn(async () => ({ resultText: "ok", durationMs: 1, stderr: "", stderrTruncated: false }));
  const coordinator = new ScheduleCoordinator(store, host, { now: () => now, readHostWake: () => wake, executeScript: script });
  try {
    await coordinator.tick();
    wake.remoteHeld = false;
    now += 20_000;
    await coordinator.tick();
    expect(store.listDueSchedules(now, 10, 0)).toHaveLength(3);
    now += 100_000;
    wake.confirmedAt = now;
    await coordinator.tick();
    expect(script).not.toHaveBeenCalled();
    wake.networkReady = true;
    await coordinator.tick();
    expect(script).toHaveBeenCalledTimes(1);
    now += 2_999;
    await coordinator.tick();
    expect(script).toHaveBeenCalledTimes(1);
    now += 1;
    await coordinator.tick();
    expect(script).toHaveBeenCalledTimes(2);
    now += 3_000;
    await coordinator.tick();
    expect(script).toHaveBeenCalledTimes(3);
    expect(store.listDueSchedules(now, 10, 0)).toHaveLength(0);
  } finally { coordinator.stop(); store.close(); }
});

describe("ScheduleCoordinator concurrency gate diagnostic throttling", () => {
  it("throttles unchanged congestion to a 5-minute heartbeat with suppressedCount and resets cleanly on clear and stop", async () => {
    const store = new OperationalStore(":memory:");
    const diagnostics: ScheduleConcurrencyGateDiagnostic[] = [];
    let now = 1_700_000_000_000;
    const blockers: Array<() => void> = [];

    const host = seedDueScripts(store, now);
    const coordinator = new ScheduleCoordinator(store, host, {
      maxConcurrentRuns: 1,
      now: () => now,
      onConcurrencyGateHolding: (entry) => diagnostics.push(entry),
      executeScript: () => new Promise((resolve) => {
        blockers.push(() => resolve({
          resultText: "ok",
          durationMs: 10,
          stderr: "",
          stderrTruncated: false
        }));
      })
    });

    try {
      // First tick dispatches sched-1 into executeScript and holds sched-2 + sched-3 at the concurrency gate.
      const firstTick = coordinator.tick();
      await Promise.resolve();
      await Promise.resolve();
      expect(blockers).toHaveLength(1);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatchObject({
        maxConcurrentRuns: 1,
        slotsInUse: 1,
        inFlightRuns: [{ scheduleId: "sched-1", phase: "running" }],
        gatedSchedules: [
          { scheduleId: "sched-2" },
          { scheduleId: "sched-3" }
        ]
      });
      expect(diagnostics[0]?.suppressedCount).toBeUndefined();

      // Within 30s throttle window, nothing logs or increments suppressedCount.
      now += SCHEDULE_GATE_LOG_THROTTLE_MS - 1_000;
      await coordinator.tick();
      expect(diagnostics).toHaveLength(1);

      // Reversed DB row ordering must not break the deterministic signature.
      const originalListDue = store.listDueSchedules.bind(store);
      let reverseRows = true;
      vi.spyOn(store, "listDueSchedules").mockImplementation((at, limit, offset) => {
        const rows = originalListDue(at, limit, offset);
        return reverseRows ? [...rows].reverse() : rows;
      });

      // Every 30s while unchanged is suppressed until the 5m heartbeat.
      for (let step = 1; step <= 9; step += 1) {
        now += SCHEDULE_GATE_LOG_THROTTLE_MS;
        await coordinator.tick();
      }
      expect(diagnostics).toHaveLength(1);

      // Crossing the 5m heartbeat emits one diagnostic with suppressedCount.
      now += SCHEDULE_GATE_LOG_HEARTBEAT_MS - 9 * SCHEDULE_GATE_LOG_THROTTLE_MS;
      await coordinator.tick();
      expect(diagnostics).toHaveLength(2);
      expect(diagnostics[1]?.suppressedCount).toBe(9);

      // Clock step-back re-baselines and logs immediately without wedging the throttle.
      reverseRows = false;
      now -= 10_000;
      await coordinator.tick();
      expect(diagnostics).toHaveLength(3);

      // Clearing congestion resets signature/suppression, and stop() resets throttle for a fresh cycle.
      for (const release of blockers.splice(0)) release();
      await firstTick;
      coordinator.stop();

      // Restarting after stop logs immediately on the next congested tick even before 30s elapses.
      const againTick = coordinator.tick();
      await Promise.resolve();
      await Promise.resolve();
      expect(diagnostics).toHaveLength(4);
      for (const release of blockers.splice(0)) release();
      await againTick;
    } finally {
      for (const release of blockers.splice(0)) release();
      coordinator.stop();
      store.close();
    }
  });
});
