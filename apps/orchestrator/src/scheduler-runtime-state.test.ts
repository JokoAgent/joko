import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_SCHEDULE_MAX_CONCURRENT_RUNS,
  hostScheduleExecutionLimit,
  SchedulerRuntimeState
} from "./scheduler-runtime-state.js";

describe("SchedulerRuntimeState", () => {
  it("uses the current execution limit for admission and display while keeping active runs and prechecks", () => {
    let limit = 2;
    const state = new SchedulerRuntimeState({ maxConcurrentRuns: () => limit });
    state.begin({ scheduleId: "schedule", runId: "first", source: "automatic" });
    expect(state.hasCapacity()).toBe(true);
    limit = 1;
    expect(state.hasCapacity()).toBe(false);
    expect(state.hasCapacity("precheck")).toBe(true);
    expect(state.snapshot()).toMatchObject({ inFlight: 1, slotsInUse: 1, maxConcurrentRuns: 1, maxConcurrentPrechecks: 24 });
    limit = NaN;
    expect(state.snapshot().maxConcurrentRuns).toBe(DEFAULT_SCHEDULE_MAX_CONCURRENT_RUNS);
  });

  it("derives the host execution limit from CPUs, platform memory pressure and the explicit override", () => {
    const GiB = 1024 ** 3;
    const host = { totalBytes: 64 * GiB, freeBytes: 8 * GiB, cpus: 16, platform: "linux" as NodeJS.Platform };
    expect(hostScheduleExecutionLimit(host, "")).toBe(20);
    expect(hostScheduleExecutionLimit({ ...host, cpus: 6 }, "")).toBe(12);
    expect(hostScheduleExecutionLimit({ ...host, totalBytes: 32 * GiB, freeBytes: GiB / 2 }, "")).toBe(7);
    expect(hostScheduleExecutionLimit({ ...host, platform: "darwin", freeBytes: GiB / 2 }, "")).toBe(20);
    expect(hostScheduleExecutionLimit({ ...host, platform: "darwin", freeBytes: GiB / 8 }, "")).toBe(10);
    expect(hostScheduleExecutionLimit(host, "2")).toBe(2);
    expect(hostScheduleExecutionLimit(host, "100")).toBe(64);
  });

  it("uses the eight-slot default and records automatic slot wait", () => {
    let now = 10_000;
    const state = new SchedulerRuntimeState({ instanceId: "scheduler-a", processId: 42, now: () => now });
    state.begin({ scheduleId: "schedule-a", scheduleName: "A", runId: "run-a", source: "automatic", scheduledAt: 7_000 });
    expect(state.snapshot()).toMatchObject({
      schedulerInstanceId: "scheduler-a",
      processId: 42,
      inFlight: 1,
      slotsInUse: 1,
      maxConcurrentRuns: DEFAULT_SCHEDULE_MAX_CONCURRENT_RUNS,
      inFlightRuns: [{ scheduleId: "schedule-a", runId: "run-a", slotWaitMs: 3_000, phase: "loading" }]
    });
    now += 1;
  });

  it("accounts for 24 prechecks independently through promotion, queue wait and cleanup", () => {
    const state = new SchedulerRuntimeState();
    for (let i = 0; i < 24; i++) {
      expect(state.hasCapacity("precheck")).toBe(true);
      state.begin({ scheduleId: "schedule", runId: String(i), source: "automatic", reservePrecheck: true });
    }
    expect(state.hasCapacity("precheck")).toBe(false);
    expect(state.hasCapacity()).toBe(true);
    expect(state.snapshot()).toMatchObject({
      inFlight: 24, prechecksInUse: 24, maxConcurrentPrechecks: 24, slotsInUse: 0, maxConcurrentRuns: 8
    });
    state.transition("0", "claiming");
    state.transition("0", "precheck");
    expect(state.snapshot()).toMatchObject({ prechecksInUse: 24, slotsInUse: 0 });
    state.transition("0", "running");
    expect(state.hasCapacity("precheck")).toBe(true);
    expect(state.snapshot()).toMatchObject({ prechecksInUse: 23, slotsInUse: 1 });
    state.transition("0", "queued");
    state.transition("1", "stalled");
    state.transition("1", "recovering");
    expect(state.snapshot()).toMatchObject({ prechecksInUse: 23, slotsInUse: 0 });
    state.transition("2", "cancelling");
    state.transition("2", "finalizing");
    expect(state.snapshot()).toMatchObject({ prechecksInUse: 22, slotsInUse: 0 });
    state.finish("1");
    state.finish("2");
    expect(state.snapshot()).toMatchObject({ prechecksInUse: 21, slotsInUse: 0 });
    state.clear();
    expect(state.snapshot()).toMatchObject({ inFlight: 0, prechecksInUse: 0, slotsInUse: 0 });
  });

  it("releases queue waiting slots while cancellation keeps its slot until settlement", () => {
    const state = new SchedulerRuntimeState({ instanceId: "scheduler-a", maxConcurrentRuns: 1 });
    state.begin({ scheduleId: "schedule-a", runId: "run-a", source: "automatic", phase: "queued" });
    state.begin({ scheduleId: "schedule-b", runId: "run-b", source: "run-now", phase: "cancelling" });
    expect(state.snapshot()).toMatchObject({ inFlight: 2, slotsInUse: 1 });
    expect(state.hasCapacity()).toBe(false);
    state.finish("run-b");
    expect(state.hasCapacity()).toBe(true);
    state.transition("run-a", "running");
    expect(state.snapshot().slotsInUse).toBe(1);
    expect(state.hasCapacity()).toBe(false);
  });

  it("keeps stalled and recovering work counted until its actual owner releases it", () => {
    const state = new SchedulerRuntimeState({ instanceId: "scheduler-a", maxConcurrentRuns: 1 });
    state.begin({ scheduleId: "schedule-a", runId: "run-a", source: "automatic", phase: "stalled" });
    expect(state.snapshot()).toMatchObject({ inFlight: 1, slotsInUse: 1 });
    state.begin({ scheduleId: "schedule-b", runId: "run-b", source: "automatic", phase: "recovering" });
    expect(state.snapshot()).toMatchObject({ inFlight: 2, slotsInUse: 2 });
  });

  it("keeps manual runs visible and lets them exceed the automatic gate", () => {
    const state = new SchedulerRuntimeState({ instanceId: "scheduler-a", maxConcurrentRuns: 1 });
    state.begin({ scheduleId: "schedule-a", runId: "run-a", source: "automatic", phase: "running" });
    expect(state.hasCapacity()).toBe(false);
    state.begin({ scheduleId: "schedule-b", runId: "run-b", source: "run-now", phase: "running" });
    expect(state.snapshot()).toMatchObject({ inFlight: 2, slotsInUse: 2, maxConcurrentRuns: 1 });
  });

  it("tracks progress without broadcasting the hot path", () => {
    let now = 1;
    const onChange = vi.fn();
    const state = new SchedulerRuntimeState({ instanceId: "scheduler-a", now: () => now, onChange });
    state.begin({ scheduleId: "schedule-a", runId: "run-a", source: "automatic" });
    now = 8;
    state.progress("run-a");
    expect(state.snapshot().inFlightRuns[0]?.lastProgressAt).toBe(8);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("updates phase metadata and emits immutable snapshots", () => {
    let now = 5;
    const snapshots: unknown[] = [];
    const state = new SchedulerRuntimeState({ instanceId: "scheduler-a", now: () => now, onChange: (value) => snapshots.push(value) });
    state.begin({ scheduleId: "schedule-a", runId: "run-a", source: "automatic" });
    now = 7;
    state.transition("run-a", "running", { scheduleName: "Named", executionMode: "script" });
    expect(state.snapshot().inFlightRuns[0]).toMatchObject({
      scheduleName: "Named",
      executionMode: "script",
      phase: "running",
      lastProgressAt: 7
    });
    expect(snapshots).toHaveLength(2);
  });

  it("orders gated schedules by oldest due time and suppresses unchanged broadcasts", () => {
    const onChange = vi.fn();
    const state = new SchedulerRuntimeState({ instanceId: "scheduler-a", onChange });
    const schedules = [
      { scheduleId: "b", scheduleName: "B", waitingSince: 20 },
      { scheduleId: "a", scheduleName: "A", waitingSince: 10 }
    ];
    state.syncWaiting(schedules);
    state.syncWaiting([...schedules].reverse());
    expect(state.snapshot().waitingSchedules).toEqual([
      { scheduleId: "a", scheduleName: "A", waitingSince: 10 },
      { scheduleId: "b", scheduleName: "B", waitingSince: 20 }
    ]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("pairs finish and clear idempotently", () => {
    const onChange = vi.fn();
    const state = new SchedulerRuntimeState({ instanceId: "scheduler-a", onChange });
    state.begin({ scheduleId: "schedule-a", runId: "run-a", source: "automatic" });
    state.finish("run-a");
    state.finish("run-a");
    state.clear();
    expect(state.snapshot()).toMatchObject({ inFlight: 0, slotsInUse: 0, waitingSchedules: [] });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("rejects invalid limits, identifiers, timestamps, and unbounded names", () => {
    expect(() => new SchedulerRuntimeState({ maxConcurrentRuns: 0 })).toThrow(/concurrency/);
    expect(() => new SchedulerRuntimeState({ maxConcurrentRuns: 257 })).toThrow(/concurrency/);
    expect(() => new SchedulerRuntimeState({ maxConcurrentPrechecks: 0 })).toThrow(/concurrency/);
    expect(() => new SchedulerRuntimeState({ maxConcurrentPrechecks: 1.5 })).toThrow(/concurrency/);
    const state = new SchedulerRuntimeState({ instanceId: "scheduler-a" });
    expect(() => state.begin({ scheduleId: "", runId: "run", source: "automatic" })).toThrow(/ID/);
    expect(() => state.syncWaiting([{ scheduleId: "schedule-a", scheduleName: "A", waitingSince: -1 }])).toThrow(/timestamp/);
    expect(() => state.syncWaiting([{ scheduleId: "schedule-a", scheduleName: "x".repeat(513), waitingSince: 1 }])).toThrow(/name/);
  });
});
