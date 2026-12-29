import { describe, expect, it, vi } from "vitest";
import {
  SLEEP_CLOCK_FALLBACK_MS,
  SLEEP_CANCEL_INPUT_GRACE_MS,
  SLEEP_INPUT_CONFIRMATION_MS,
  SLEEP_SAMPLE_INTERVAL_MS,
  SLEEP_WAKE_STABLE_MS,
  SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS,
  createSleepAware,
  installSleepAware,
  observeSleepDecision,
  type SleepEvent,
  type SleepLogFields
} from "./sleep-aware.js";

function createHarness(platform: NodeJS.Platform = "darwin", mode?: "off" | "enforce", online?: () => boolean) {
  let now = 10_000;
  let idleSeconds = 120;
  const listeners = new Map<SleepEvent, Set<() => void>>();
  let sampler: (() => void) | undefined;
  let samplingActive = false;
  const logs: Array<{ message: string; fields: SleepLogFields }> = [];

  const published: string[] = [];
  const observations: string[] = [];
  const controller = createSleepAware({
    platform,
    mode,
    onStateChange: state => { published.push(state); },
    ...(online && { isOnline: online, onPowerChange(state, recovery) {
      observations.push([state, recovery?.remoteHeld, recovery?.confirmedAt, recovery?.networkReady].join("/"));
    } }),
    subscribe(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return () => { set?.delete(listener); };
    },
    now: () => now, monotonicNow: () => now,
    getSystemIdleTime: () => idleSeconds,
    startSampling(listener) {
      sampler = listener;
      samplingActive = true;
      return () => {
        samplingActive = false;
        sampler = undefined;
      };
    },
    log(message, fields) {
      logs.push({ message, fields });
    }
  });

  const emit = (event: SleepEvent) => {
    for (const listener of listeners.get(event) ?? []) listener();
  };
  const step = (ms = SLEEP_SAMPLE_INTERVAL_MS) => {
    now += ms;
    sampler?.();
  };

  return {
    controller,
    published,
    observations,
    logs,
    emit,
    step,
    setNow: (value: number) => { now = value; },
    setIdleSeconds: (value: number) => { idleSeconds = value; },
    isSampling: () => samplingActive
  };
}

describe("sleep-aware tracker", () => {
  it("counts a real suspend once without deducting a clock jump, stabilization or continuous fallback", () => {
    const h = createHarness("darwin", undefined, () => true);
    h.controller.noteClockJump(250_000);
    h.step(5_000);
    expect(h.controller.powerSleepTime()).toEqual({ suspended: false, suspendedMs: 0 });
    h.emit("suspend");
    h.step(251_000);
    h.emit("suspend");
    h.step();
    expect(h.controller.powerSleepTime()).toEqual({ suspended: true, suspendedMs: 252_000, lastPowerEventAt: 266_000 });
    h.emit("resume");
    for (let i = 0; i < 21; ++i) h.step();
    expect(h.controller.powerSleepTime()).toEqual({ suspended: false, suspendedMs: 252_000, lastPowerEventAt: 267_000 });
    h.emit("suspend");
    h.setIdleSeconds(Number.POSITIVE_INFINITY);
    h.step(105_000);
    for (let i = 0; i < SLEEP_CLOCK_FALLBACK_MS; i += 1000) h.step();
    expect(h.controller.powerSleepTime()).toEqual({ suspended: false, suspendedMs: 357_000, lastPowerEventAt: 288_000 });
    h.controller.dispose();
    expect(h.controller.powerSleepTime()).toEqual({ suspended: false, suspendedMs: 0 });
  });

  it("stays off on non-darwin platforms by default without subscribing or logging decisions", () => {
    const h = createHarness("win32");
    expect(h.controller.mode).toBe("off");
    h.emit("suspend");
    expect(h.controller.getState()).toBe("awake");
    h.controller.observe("would-hold", { dueCount: 2 });
    expect(h.logs).toEqual([]);
    expect(h.published).toEqual([]);
    h.controller.dispose();
  });

  it("reports real Mac suspend and resume timestamps even with enforcement off, independently of idle probes and clock jumps", () => {
    const h = createHarness("darwin", "off", () => true);
    expect(h.controller.powerSleepTime().lastPowerEventAt).toBeUndefined();
    h.emit("suspend");
    expect(h.controller.powerSleepTime()).toMatchObject({ suspended: false, suspendedMs: 0, lastPowerEventAt: 10_000 });
    h.step(100_000);
    h.emit("resume");
    h.controller.noteClockJump(120_000);
    expect(h.controller.powerSleepTime().lastPowerEventAt).toBe(110_000);
    expect(h.controller.getState()).toBe("awake");
    expect(h.controller.getRecovery()).toBeUndefined();
    expect(h.isSampling()).toBe(false);
    expect(h.published).toEqual([]);
    h.controller.dispose();
    expect(h.controller.powerSleepTime().lastPowerEventAt).toBeUndefined();
  });

  it("tracks suspend -> Dark Wake clock jumps -> resume -> unlock and shadow decision logs on darwin", () => {
    const h = createHarness("darwin");
    expect(h.controller.mode).toBe("shadow");
    expect(h.controller.getState()).toBe("awake");

    // Suspend transitions to asleep and starts sampling.
    h.emit("suspend");
    expect(h.controller.getState()).toBe("asleep");
    expect(h.isSampling()).toBe(true);

    // Shadow observation logs while asleep.
    h.controller.observe("would-hold", { dueCount: 3 });
    expect(h.logs.at(-1)).toEqual({
      message: "would-hold",
      fields: { dueCount: 3, state: "asleep" }
    });

    // Dark Wake sampling: 2 normal ticks then a clock jump closes the asleep wake segment.
    h.step(1_000);
    h.step(1_000);
    h.step(10_000); // > 3s gap -> clock jump
    expect(h.logs.some(entry => entry.message === "asleep wake segment" && entry.fields["durationMs"] === 1_000)).toBe(true);
    expect(h.controller.getState()).toBe("asleep");

    // Resume enters waking; another suspend logs an interrupted wake segment.
    h.emit("resume");
    expect(h.controller.getState()).toBe("waking");
    h.step(2_000);
    h.emit("suspend");
    expect(h.controller.getState()).toBe("asleep");
    expect(h.logs.some(entry => entry.message === "interrupted wake segment")).toBe(true);

    // Resume then unlock returns to awake and stops sampling.
    h.emit("resume");
    expect(h.controller.getState()).toBe("waking");
    h.controller.observe("would-defer", { source: "reconnect" });
    expect(h.logs.at(-1)).toEqual({
      message: "would-defer",
      fields: { source: "reconnect", state: "waking" }
    });
    h.step(1_000);
    h.emit("unlock-screen");
    expect(h.controller.getState()).toBe("awake");
    expect(h.isSampling()).toBe(false);

    // Observations while awake emit nothing.
    const countBefore = h.logs.length;
    h.controller.observe("would-not-count", { attempt: 1 });
    expect(h.logs.length).toBe(countBefore);
    h.controller.dispose();
  });

  it("recognizes user input, a stable 20-second resume and a 30-minute missing-resume fallback", () => {
    const h = createHarness("darwin");

    // 1. User-input wake: idleSeconds * 1000 + 1000 < elapsed continuous time.
    h.emit("suspend");
    h.emit("resume");
    h.setIdleSeconds(0);
    h.step(1_000);
    h.step(1_000); // continuous elapsed = 2000ms > 0 + 1000ms
    expect(h.controller.getState()).toBe("awake");
    expect(h.logs.at(-1)).toMatchObject({
      message: "state changed",
      fields: { from: "waking", to: "awake", reason: "user-input", idleSeconds: 0 }
    });

    expect(h.published).toEqual(["asleep", "waking", "awake"]);

    // Keep counting a continuous resume without idle evidence.
    h.setIdleSeconds(300);
    h.emit("suspend");
    h.emit("resume");
    for (let elapsed = 1_000; elapsed < SLEEP_WAKE_STABLE_MS; elapsed += 1_000) {
      h.step(1_000);
    }
    expect(h.controller.getState()).toBe("waking");
    h.step(1_000);
    expect(h.controller.getState()).toBe("awake");
    expect(h.logs.at(-1)).toMatchObject({
      message: "state changed",
      fields: { from: "waking", to: "awake", reason: "stable" }
    });

    // A missed resume requires a longer continuous window.
    h.setIdleSeconds(Number.POSITIVE_INFINITY);
    h.emit("suspend");
    for (let elapsed = 1_000; elapsed < SLEEP_CLOCK_FALLBACK_MS; elapsed += 1_000) {
      h.step(1_000);
    }
    expect(h.controller.getState()).toBe("asleep");
    h.step(1_000);
    expect(h.controller.getState()).toBe("awake");
    expect(h.logs.at(-1)).toMatchObject({
      message: "state changed",
      fields: { from: "asleep", to: "awake", reason: "clock-fallback" }
    });
    h.controller.dispose();
  });

  it("reverts an unconfirmed wake after a clock gap and stops sampling after a continuous observation window", () => {
    const h = createHarness();
    h.emit("suspend");
    h.setIdleSeconds(0);
    for (let elapsed = 0; elapsed <= SLEEP_CANCEL_INPUT_GRACE_MS; elapsed += 1_000) h.step();
    expect(h.controller.getState()).toBe("asleep");
    h.step();
    expect(h.controller.getState()).toBe("awake");
    expect(h.isSampling()).toBe(true);

    h.step(4_000);
    expect(h.controller.getState()).toBe("asleep");
    expect(h.published).toEqual(["asleep", "awake", "asleep"]);
    expect(h.controller.powerSleepTime()).toEqual({ suspended: true, suspendedMs: 36_000, lastPowerEventAt: 10_000 });
    expect(h.logs).toContainEqual({ message: "false wake reverted", fields: { reason: "user-input", durationMs: 4_000 } });

    h.step();
    h.step();
    expect(h.controller.getState()).toBe("awake");
    h.setIdleSeconds(300);
    for (let elapsed = 0; elapsed < SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS; elapsed += 1_000) h.step();
    expect(h.isSampling()).toBe(false);
    h.controller.dispose();
  });

  it("ignores locked-screen input and requires sustained recent input when enforcing", () => {
    const h = createHarness("darwin", "enforce");
    h.emit("lock-screen");
    h.emit("suspend");
    h.step(5_000);
    h.setIdleSeconds(0);
    for (let elapsed = 0; elapsed <= SLEEP_INPUT_CONFIRMATION_MS + 2_000; elapsed += 1_000) h.step();
    expect(h.controller.getState()).toBe("asleep");
    expect(h.logs).toContainEqual({
      message: "wake input observed",
      fields: { idleSeconds: 0, screenLocked: true, reason: "screen-locked" }
    });
    h.emit("unlock-screen");
    expect(h.controller.getState()).toBe("awake");
    h.controller.dispose();

    const unlocked = createHarness("darwin", "enforce");
    unlocked.emit("suspend");
    unlocked.step(5_000);
    unlocked.setIdleSeconds(0);
    for (let elapsed = 0; elapsed <= SLEEP_INPUT_CONFIRMATION_MS; elapsed += 1_000) unlocked.step();
    expect(unlocked.controller.getState()).toBe("asleep");
    unlocked.step();
    expect(unlocked.controller.getState()).toBe("awake");
    unlocked.controller.dispose();
  });

  it("keeps scheduler and remote recovery independent after a real suspend even in shadow mode", () => {
    let checks = 0;
    const h = createHarness("darwin", undefined, () => ++checks === 2);
    h.emit("suspend");
    h.emit("resume");
    h.setIdleSeconds(0);
    h.step(); h.step();
    expect(h.controller.getState()).toBe("awake");
    expect(h.controller.getRecovery()).toEqual({ suspendedAt: 10_000, remoteHeld: true, networkReady: false });
    h.emit("lock-screen");
    expect(h.controller.isScreenLocked()).toBe(true);
    for (let i = 2; i < 20; ++i) h.step();
    expect(h.controller.getRecovery()).toEqual({ suspendedAt: 10_000, remoteHeld: false, networkReady: false });
    expect(checks).toBe(0);
    for (let i = 20; i < 119; ++i) h.step();
    expect(h.controller.getRecovery()?.confirmedAt).toBeUndefined();
    h.step();
    expect(h.controller.getRecovery()?.confirmedAt).toBe(130_000);
    h.step(); h.step();
    expect(checks).toBe(1);
    h.step();
    expect(h.observations).toEqual(["asleep/true//false", "waking/true//false", "awake/true//false",
      "awake/true//false", "awake/false//false", "awake/false/130000/false", "awake/false/130000/true"]);
    expect(h.isSampling()).toBe(false);
    h.controller.dispose();
    expect(h.controller.getRecovery()).toBeUndefined();
  });

  it("resets sustained input across clock gaps, re-arms a false wake and bounds offline sampling", () => {
    const h = createHarness("darwin", "enforce", () => false);
    h.emit("suspend");
    h.setIdleSeconds(0);
    for (let i = 0; i < 36; ++i) h.step();
    h.step(4_000);
    for (let i = 0; i < 9; ++i) h.step();
    expect(h.controller.getRecovery()?.confirmedAt).toBeUndefined();
    h.step();
    expect(h.controller.getRecovery()?.confirmedAt).toBe(60_000);
    h.step(4_000);
    expect(h.controller.getRecovery()).toEqual({ suspendedAt: 10_000, remoteHeld: true, networkReady: false });
    h.emit("unlock-screen");
    expect(h.controller.getRecovery()).toEqual({ suspendedAt: 10_000, confirmedAt: 64_000, remoteHeld: false, networkReady: false });
    for (let i = 0; i < 120; ++i) h.step();
    expect(h.isSampling()).toBe(false);
    h.emit("suspend");
    h.setIdleSeconds(Number.POSITIVE_INFINITY);
    for (let i = 0; i < 1_800; ++i) h.step();
    expect(h.controller.getRecovery()?.confirmedAt).toBe(1_984_000);
    h.controller.dispose();
    expect(h.isSampling()).toBe(false);
  });

  it.each([
    ["darwin", "enforce", true, false], ["darwin", "off", true, false],
    ["darwin", "unknown", true, true], ["win32", "enforce", false, false]
  ] as const)("applies explicit %s sleep mode %s only to the installed Desktop tracker", (platform, requested, enabled, shadow) => {
    vi.stubEnv("JOKO_SLEEP_AWARE_MODE", requested);
    const handlers = new Map<SleepEvent, () => void>();
    const log = vi.fn();
    const uninstall = installSleepAware({ platform, log, now: () => 1_000,
      subscribe(event, listener) { handlers.set(event, listener); return () => handlers.delete(event); },
      getSystemIdleTime: () => 60, startSampling: () => () => {} });
    try {
      expect(handlers.has("suspend")).toBe(enabled);
      handlers.get("suspend")?.();
      log.mockClear();
      observeSleepDecision("would-hold", { dueCount: 1 });
      expect(log).toHaveBeenCalledTimes(shadow ? 1 : 0);
    } finally { uninstall(); vi.unstubAllEnvs(); }
  });

  it("exposes singleton installSleepAware / observeSleepDecision lifecycle", () => {
    const logs: Array<{ message: string; fields: SleepLogFields }> = [];
    const handlers = new Map<SleepEvent, () => void>();
    const uninstall = installSleepAware({
      platform: "darwin",
      subscribe: (event, listener) => {
        handlers.set(event, listener);
        return () => { handlers.delete(event); };
      },
      now: () => 5_000,
      getSystemIdleTime: () => 60,
      startSampling: () => () => {},
      log: (message, fields) => logs.push({ message, fields })
    });
    handlers.get("suspend")?.();
    observeSleepDecision("would-keep-holding", { scope: "device-peer" });
    expect(logs.at(-1)).toEqual({
      message: "would-keep-holding",
      fields: { scope: "device-peer", state: "asleep" }
    });
    uninstall();
    const afterDispose = logs.length;
    observeSleepDecision("would-hold", { dueCount: 1 });
    expect(logs.length).toBe(afterDispose);
  });
});
