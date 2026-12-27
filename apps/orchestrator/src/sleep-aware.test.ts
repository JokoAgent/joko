import { describe, expect, it, vi } from "vitest";
import { SessionSilentStop } from "./session-silent-stop.js";
import {
  SLEEP_WAKE_STABLE_MS,
  createSleepAware,
  createSchedulerWakeGate,
  type HostWakeRecovery,
  type SleepDecision,
  type SleepLogFields
} from "./sleep-aware.js";

it("keeps a bounded offline grace only for old timers and discards slots on host replacement", () => {
  let wake: HostWakeRecovery | undefined = { hostGeneration: 1n, suspendedAt: 10_000, confirmedAt: 130_000, remoteHeld: false, networkReady: false };
  const admit = createSchedulerWakeGate(() => wake);
  expect(admit(219_999, 10_000)).toBe("held");
  expect(admit(219_999, 130_001)).toBe("ready");
  expect(admit(220_000, 10_000)).toBe("catch-up");
  expect(admit(220_001, 70_000)).toBe("held");
  expect(admit(223_000, 70_001)).toBe("ready");
  wake = { ...wake, hostGeneration: 2n };
  expect(admit(223_001, 9_999)).toBe("ready");
  wake = undefined;
  expect(admit(223_002, 70_000)).toBe("ready");
});

describe("orchestrator sleep-aware shadow diagnostics", () => {
  it("enters waking state on observed clock jumps and records shadow decisions until wake stabilizes", () => {
    let now = 50_000;
    let sampler: (() => void) | undefined;
    const logs: Array<{ message: string; fields: SleepLogFields }> = [];

    const sleepAware = createSleepAware({
      platform: "darwin",
      now: () => now,
      startSampling: (listener) => {
        sampler = listener;
        return () => { sampler = undefined; };
      },
      log: (message, fields) => logs.push({ message, fields })
    });

    sleepAware.noteClockJump(40_000);
    expect(sleepAware.getState()).toBe("waking");
    expect(logs[0]).toMatchObject({
      message: "state changed",
      fields: { from: "awake", to: "waking", reason: "clock-jump", gapMs: 40_000 }
    });

    sleepAware.observe("would-hold", { dueCount: 2 });
    sleepAware.observe("would-defer", { hostId: "gpu-box", attempt: 1 });
    expect(logs.slice(1)).toEqual([
      { message: "would-hold", fields: { dueCount: 2, state: "waking" } },
      { message: "would-defer", fields: { hostId: "gpu-box", attempt: 1, state: "waking" } }
    ]);

    for (let elapsed = 0; elapsed < SLEEP_WAKE_STABLE_MS; elapsed += 1_000) {
      now += 1_000;
      sampler?.();
    }
    expect(sleepAware.getState()).toBe("awake");
    sleepAware.dispose();
  });

  it("observes silent-stop decisions in shadow mode without altering continuation behavior", async () => {
    const observed: Array<[SleepDecision, SleepLogFields | undefined]> = [];
    let now = 10_000;
    const guard = new SessionSilentStop(
      () => true,
      () => now,
      async () => {},
      (decision, fields) => observed.push([decision, fields])
    );

    guard.userInput("session-1");
    const first = await guard.decide("session-1", "run-1", () => true);
    expect(first).toEqual({ action: "resume", attempt: 1, total: 1 });
    expect(observed).toEqual([
      ["would-not-count", { sessionId: "session-1", runId: "run-1", attempt: 1, total: 1 }]
    ]);

    // Exhausted budget also emits shadow observation cleanly while returning normal exhaustion.
    now += 10_000;
    const second = await guard.decide("session-1", "run-2", () => true);
    expect(second).toEqual({ action: "resume", attempt: 2, total: 2 });
    now += 10_000;
    const third = await guard.decide("session-1", "run-3", () => true);
    expect(third).toEqual({ action: "exhausted", cause: "budget", alreadyReported: false });
    expect(observed.at(-1)).toEqual([
      "would-not-count",
      { sessionId: "session-1", runId: "run-3", cause: "budget" }
    ]);
    guard.dispose();
    expect(vi.fn()).toBeDefined();
  });
});
