import { expect, it } from "vitest";
import { SessionSilentStop } from "./session-silent-stop.js";

it("charges at most two continuations per input and six before a visible reply", async () => {
  let now = 0;
  const guard = new SessionSilentStop(() => true, () => now, async () => {});
  const decide = () => guard.decide("original", "run", () => true);
  expect(await decide()).toEqual({ action: "skip" });
  for (let input = 0; input < 3; input++) {
    guard.userInput("original");
    for (const attempt of [1, 2]) {
      expect(await decide()).toEqual({ action: "resume", attempt, total: input * 2 + attempt });
      now += 5_000;
    }
    if (input < 2) expect(await decide()).toEqual({ action: "exhausted", cause: "budget", alreadyReported: false });
  }
  guard.userInput("original");
  expect(await decide()).toEqual({ action: "exhausted", cause: "session", alreadyReported: false });
  expect(await decide()).toEqual({ action: "exhausted", cause: "session", alreadyReported: true });
  guard.visibleReply("original");
  expect(await decide()).toEqual({ action: "resume", attempt: 1, total: 1 });
  expect(await decide()).toEqual({ action: "exhausted", cause: "interval", alreadyReported: false });
});

it("keeps a local sleep interruption pending without charging the input or session after wake", async () => {
  let release!: () => void, held = false;
  const guard = new SessionSilentStop(() => true, () => 10_000, () => new Promise(resolve => { release = resolve; }));
  const decide = () => guard.decide("original", "source", () => true, () => held);
  guard.userInput("original");
  const interrupted = decide();
  held = true;
  release(); await Promise.resolve();
  expect(guard.isPending("original", "source")).toBe(true);
  expect(await decide()).toEqual({ action: "skip" });
  held = false;
  release();
  expect(await interrupted).toEqual({ action: "resume", sleepInterrupted: true, attempt: 0, total: 0 });
  const ordinary = decide(); release();
  expect(await ordinary).toEqual({ action: "resume", attempt: 1, total: 1 });
  held = true;
  const duringInterval = decide();
  held = false; release();
  expect(await duringInterval).toEqual({ action: "resume", sleepInterrupted: true, attempt: 1, total: 1 });
  held = true;
  const cancelled = decide();
  release(); await Promise.resolve();
  guard.userInput("original");
  held = false; release();
  expect(await cancelled).toEqual({ action: "skip" });
});

it("lets newer input, cancellation and a changed owner supersede the delayed decision", async () => {
  let release!: () => void, enabled = true, current = true;
  const guard = new SessionSilentStop(() => enabled, () => 10_000, () => new Promise(resolve => { release = resolve; }));
  const decide = () => guard.decide("original", "source", () => current);
  guard.userInput("original");
  for (const supersede of [() => guard.userInput("original"), () => guard.cancel("original"), () => { enabled = false; }, () => { current = false; }]) {
    const first = decide();
    expect(guard.isPending("original", "source")).toBe(true);
    expect(await decide()).toEqual({ action: "skip" });
    supersede(); release();
    expect(await first).toEqual({ action: "skip" });
    enabled = true; current = true;
  }
  const final = decide(); release();
  expect(await final).toEqual({ action: "resume", attempt: 1, total: 1 });
});

it("fences an observed native completion before asynchronous history and usage reads", () => {
  const guard = new SessionSilentStop(() => true);
  guard.userInput("task");
  const first = guard.observe("task", "first")!;
  expect(guard.observe("task", "first")).toBe(first);
  guard.userInput("task");
  expect(first).toMatchObject({ superseded: true, stopped: false });
  const current = guard.observe("task", "second")!;
  guard.forget("task", first);
  expect(guard.stopObserved("task", "first")).toBe(false);
  expect(() => guard.stopObserved("task", "second", () => { throw new Error("owner retired"); })).toThrow("owner retired");
  expect(current).toMatchObject({ superseded: false, stopped: false });
  expect(guard.stopObserved("task", "second")).toBe(true);
  expect(current).toMatchObject({ superseded: true, stopped: true });
  guard.forget("task", current);
  expect(guard.stopObserved("task", "second")).toBe(false);
});

it("releases retired task budgets and supersedes only the original pending continuation", async () => {
  const guard = new SessionSilentStop(() => true, () => 10_000, signal =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
  guard.userInput("active");
  const active = guard.observe("active", "run")!;
  for (let index = 0; index < 200; index += 1) {
    const task = `settled-${index}`;
    guard.userInput(task);
    const observed = guard.observe(task, "run")!;
    const decision = guard.decide(task, "run", () => true);
    guard.retireSession(task);
    expect(observed.superseded).toBe(true);
    expect(await decision).toEqual({ action: "skip" });
    expect(await guard.decide(task, "run", () => true)).toEqual({ action: "skip" });
  }
  expect(active.superseded).toBe(false);
});
