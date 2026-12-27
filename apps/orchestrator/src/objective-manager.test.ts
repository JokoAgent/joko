import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { publicNativeTurnError } from "@joko/adapter-codex";
import type { PublicError, PromptInput, UsageSnapshot } from "@joko/core";
import { OperationalStore, TaskShareStore, type OperationExecution } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ObjectiveManager } from "./objective-manager.js";
import { createSleepWorkGate, type SleepState, type SleepWorkHeld } from "./sleep-aware.js";
import { sessionBindingKey } from "./paired-worker-binding.js";
import { providerRateLimitSettingKey } from "./provider-rate-limit.js";
import type { EnqueueResult, SessionHost } from "./session-host.js";
import { mkdtempSync } from "./test-paths.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("ObjectiveManager", () => {
  it("holds only enforced local work and excludes paired workers, remote workspaces and shared input authors", () => {
    const { store, sessionId } = createFixture();
    for (const mode of ["off", "shadow"] as const) {
      expect(createSleepWorkGate({ mode, getState: () => "asleep" }, store)(sessionId)).toBe(false);
    }
    let state: SleepState = "awake";
    const held = createSleepWorkGate({ mode: "enforce", getState: () => state }, store);
    expect(held(sessionId)).toBe(false);
    state = "asleep";
    expect(held(sessionId)).toBe(true);
    state = "waking";
    new TaskShareStore(store).recordAuthor("guest-input", { sessionId, shareId: "share-1", shareGeneration: 1,
      memberId: "member-1", memberGeneration: 1, displayName: "Guest" });
    expect(held(sessionId, "guest-input")).toBe(false);
    expect(held(sessionId, "own-input")).toBe(true);
    const local = store.getSession(sessionId);
    vi.spyOn(store, "findSession").mockReturnValueOnce({ ...local, descriptor: { ...local.descriptor,
      remoteWorkspace: { hostId: "host" } as NonNullable<typeof local.descriptor.remoteWorkspace> } });
    expect(held(sessionId)).toBe(false);
    store.setSetting("service", sessionId, sessionBindingKey, "paired-worker");
    expect(held(sessionId)).toBe(false);
  });

  it.each(["NETWORK_ERROR", "UPSTREAM_OVERLOADED"])("preserves the original local Objective allowance across sleep-interrupted %s and restart", async code => {
    vi.useFakeTimers();
    let held = true;
    const value = createFixture({ sleepWorkHeld: () => held });
    await value.manager.set({ ...setInput("sleep-first", value), maximumTurns: 1 });
    const first = value.host.admissions[0]!;
    expect(first).toBeDefined();
    failRun(value.store, first, { ...overloadError(), code });
    const settled = value.manager.onRunSettled({ sessionId: value.sessionId, runId: first.runId, outcome: "failed" });
    held = false;
    await settled;
    const paused = value.store.getObjective(value.sessionId);
    expect(paused).toMatchObject({ status: "usage_limited", turnsUsed: 0, dispatchRejections: 0,
      lastReason: "provider connection interrupted during desktop sleep" });
    held = true;
    await value.manager.close();
    const restarted = new ObjectiveManager({ store: value.store, sessionHost: value.host, sleepWorkHeld: () => held });
    value.managers.push(restarted);
    await restarted.initialize();
    await vi.advanceTimersByTimeAsync(18_000);
    expect(value.host.admissions).toHaveLength(1);
    expect(value.store.getObjective(value.sessionId).revision).toBe(paused.revision);
    held = false;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(value.host.admissions).toHaveLength(2);
    const second = value.host.admissions[1]!;
    expect(second.runId).not.toBe(first.runId);
    expect(value.store.getObjective(value.sessionId)).toMatchObject({ status: "active", pendingRunId: second.runId, turnsUsed: 0 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(value.host.admissions).toHaveLength(2);
  });

  it.each(["wake", "pause", "close"] as const)("rechecks the active Objective owner after a held continuation and %s", async action => {
    vi.useFakeTimers();
    let held = false;
    const value = createFixture({ sleepWorkHeld: () => held });
    await value.manager.set(setInput("auto-first", value));
    const pending = value.host.admissions[0]!;
    makeRunning(value.store, pending);
    settleRun(value.store, pending, "completed", verdict("continue", "More steps"));
    held = true;
    await value.manager.onRunSettled({ sessionId: value.sessionId, runId: pending.runId, outcome: "completed" });
    await vi.advanceTimersByTimeAsync(4_500);
    const still = value.store.getObjective(value.sessionId);
    expect(still).toMatchObject({ status: "active", turnsUsed: 1, dispatchRejections: 0 });
    expect(value.host.admissions).toHaveLength(1);
    if (action === "pause") await value.manager.pause({ operationId: "hold-stop", sessionId: value.sessionId,
      expectedOwnerGeneration: still.ownerGeneration, expectedRevision: still.revision });
    if (action === "close") await value.manager.close();
    held = false;
    await vi.advanceTimersByTimeAsync(4_500);
    expect(value.host.admissions).toHaveLength(action === "wake" ? 2 : 1);
  });

  it("resumes only the existing quota wait after its account is freshly proven restored", async () => {
    const fixture = createFixture(), original = fixture.store.putObjective({ sessionId: fixture.sessionId, text: "Continue the existing work" });
    fixture.store.updateObjective({ sessionId: fixture.sessionId, expectedRevision: original.revision, expectedOwnerGeneration: original.ownerGeneration,
      status: "usage_limited", lastReason: "usage limit reached", usageResetAt: null });
    await fixture.manager.resumeRestoredQuota("a".repeat(64), async () => false, () => {});
    expect(fixture.host.admissions).toHaveLength(0); expect(fixture.store.getObjective(fixture.sessionId).status).toBe("usage_limited");
    await fixture.manager.resumeRestoredQuota("a".repeat(64), async (_sessionId, assertCurrent) => { assertCurrent(); return true; }, () => {});
    expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({ status: "active", text: original.text });
    expect(fixture.host.admissions).toHaveLength(1);
    await fixture.manager.resumeRestoredQuota("a".repeat(64), async () => true, () => {});
    expect(fixture.host.admissions).toHaveLength(1);
  });

  it("rejects a late quota-restored result after account authority ends and leaves overload waits alone", async () => {
    const fixture = createFixture(), original = fixture.store.putObjective({ sessionId: fixture.sessionId, text: "Original quota wait" });
    let current = fixture.store.updateObjective({ sessionId: fixture.sessionId, expectedRevision: original.revision, expectedOwnerGeneration: original.ownerGeneration,
      status: "usage_limited", lastReason: "usage limit reached", usageResetAt: null });
    let allowed = true;
    await expect(fixture.manager.resumeRestoredQuota("a".repeat(64), async () => { allowed = false; return true; }, () => { if (!allowed) throw new Error("Account retired"); })).rejects.toThrow("Account retired");
    expect(fixture.host.admissions).toHaveLength(0); expect(fixture.store.getObjective(fixture.sessionId).revision).toBe(current.revision);
    current = fixture.store.updateObjective({ sessionId: fixture.sessionId, expectedRevision: current.revision, expectedOwnerGeneration: current.ownerGeneration,
      status: "usage_limited", lastReason: "upstream capacity is temporarily unavailable" });
    const inspect = vi.fn(async () => true);
    await fixture.manager.resumeRestoredQuota("a".repeat(64), inspect, () => {});
    expect(inspect).not.toHaveBeenCalled(); expect(fixture.store.getObjective(fixture.sessionId).revision).toBe(current.revision);
  });

  it("resumes a later quota wait when the first session cannot be inspected", async () => {
    const { store, host, manager, sessionId } = createFixture();
    const now = Date.now() + 60_000;
    const original = store.getSession(sessionId).descriptor;
    const second = "second-objective";
    store.createSession({ ...original, id: second, binding: { opaqueRef: "second-native", generation: 1 } });
    for (const [id, updatedAt] of [[sessionId, now + 10], [second, now + 20]] as const) {
      const saved = store.putObjective({ sessionId: id, text: "Continue the approved work" });
      store.updateObjective({ sessionId: id, expectedRevision: saved.revision, expectedOwnerGeneration: saved.ownerGeneration,
        status: "usage_limited", lastReason: "usage limit reached", usageResetAt: null, updatedAt });
    }
    const inspect = vi.fn(async (id: string, assertCurrent: () => void) => {
      if (id === sessionId) throw new Error("Original task workspace is unavailable");
      assertCurrent(); return true;
    });
    await manager.resumeRestoredQuota("a".repeat(64), inspect, () => {});
    expect(inspect.mock.calls.map(([id]) => id)).toEqual([sessionId, second]);
    expect(store.getObjective(sessionId).status).toBe("usage_limited");
    expect(store.getObjective(second).status).toBe("active");
    expect(host.admissions).toHaveLength(1);
  });

  it("checks the original caller after the quota query lock and resets rejections on a permitted update", async () => {
    const { store, manager, sessionId } = createFixture();
    const original = store.putObjective({ sessionId, text: "Original Objective" });
    const limited = store.updateObjective({ sessionId, expectedRevision: original.revision, expectedOwnerGeneration: original.ownerGeneration,
      status: "usage_limited", lastReason: "usage limit reached", dispatchRejections: 4 });
    let markEntered!: () => void, finish!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    const finishCheck = new Promise<void>(resolve => { finish = resolve; });
    const checking = manager.resumeRestoredQuota("a".repeat(64), async () => {
      markEntered(); await finishCheck; return false;
    }, () => {});
    await entered;
    let active = true;
    const update = { sessionId, operationId: "replace-objective", text: "Updated Objective",
      expectedRevision: limited.revision, expectedOwnerGeneration: limited.ownerGeneration,
      assertCaller: () => { if (!active) throw new Error("Original caller retired"); } };
    const denied = expect(manager.update(update)).rejects.toThrow("Original caller retired");
    active = false; finish();
    await checking; await denied;
    expect(store.findOperation(update.operationId)).toBeUndefined();
    expect(store.getObjective(sessionId).revision).toBe(limited.revision);
    active = true;
    await expect(manager.update(update)).resolves.toMatchObject({ status: "active", text: update.text, dispatchRejections: 0 });
  });

  it("starts with default no-progress protection or explicitly unlimited turns without a second mutation", async () => {
    const fixture = createFixture();
    const defaults = await fixture.manager.set(setInput("default-limits", fixture));
    expect(defaults.noProgressTurnLimit).toBe(3);
    const unlimited = await fixture.manager.set({ ...setInput("unlimited-limits", fixture), noProgressTurnLimit: null });
    expect(unlimited.noProgressTurnLimit).toBeUndefined();
    expect(fixture.store.getOperation("unlimited-limits").body).toMatchObject({ noProgressTurnLimit: null });
    expect(unlimited.ownerGeneration).toBeGreaterThan(defaults.ownerGeneration);
  });

  it("settles a previously admitted turn at the persisted counter ceiling on startup", async () => {
    const fixture = createFixture();
    const current = await fixture.manager.set({ ...setInput("settle-at-ceiling", fixture), noProgressTurnLimit: null });
    const pending = fixture.host.admissions[0]!;
    fixture.store.updateObjective({ sessionId: current.sessionId, expectedRevision: current.revision,
      expectedOwnerGeneration: current.ownerGeneration, turnsUsed: 10_000, noProgressTurns: 1_000,
      tokensUsed: Number.MAX_SAFE_INTEGER });
    makeRunning(fixture.store, pending);
    recordTokens(fixture.store, { sourceId: "native-accounting:session", totalTokens: 2, measuredAt: 1, runId: pending.runId });
    appendAssistant(fixture.store, pending.runId, verdict("continue", "More work remains"), usage(2));
    finishRunning(fixture.store, pending, "completed");

    await fixture.manager.initialize();

    const settled = fixture.store.getObjective(current.sessionId);
    expect(settled).toMatchObject({ status: "budget_limited", turnsUsed: 10_000, noProgressTurns: 1_000,
      tokensUsed: Number.MAX_SAFE_INTEGER });
    expect(settled.pendingRunId).toBeUndefined();
    expect(fixture.host.admissions).toHaveLength(1);
  });

  it("cancels the usage timer and clears the watched objective when its task is deleted", async () => {
    vi.useFakeTimers();
    const fixture = createFixture({ now: Date.now });
    const original = fixture.store.putObjective({ sessionId: fixture.sessionId, text: "Wait for quota" });
    fixture.store.updateObjective({ sessionId: fixture.sessionId, expectedRevision: original.revision,
      expectedOwnerGeneration: original.ownerGeneration, status: "usage_limited", usageResetAt: Date.now() + 60_000 });
    const previousTimers = vi.getTimerCount();
    await fixture.manager.initialize();
    expect(vi.getTimerCount()).toBe(previousTimers + 1);
    const receive = vi.fn();
    const unsubscribe = fixture.manager.subscribe(fixture.sessionId, receive);
    const session = fixture.store.getSession(fixture.sessionId);

    fixture.store.updateSession(fixture.sessionId, { deletedAt: Date.now() }, session.revision);

    expect(vi.getTimerCount()).toBe(previousTimers);
    expect(receive).toHaveBeenCalledExactlyOnceWith(undefined);
    unsubscribe();
  });
  it("cancels and clears an accepted Objective Queue owner when paused", async () => {
    const fixture = createFixture();
    const started = await fixture.manager.set(setInput("set-accepted", fixture));
    const oldQueueId = started.pendingQueueItemId!;

    const paused = await fixture.manager.pause({
      operationId: "pause-accepted",
      sessionId: fixture.sessionId,
      expectedRevision: started.revision,
      expectedOwnerGeneration: started.ownerGeneration
    });

    expect(fixture.store.getQueueItem(oldQueueId).state).toBe("cancelled");
    const oldRun = fixture.store.getRun(started.pendingRunId!).descriptor;
    expect(oldRun.state).toBe("aborted");
    expect(fixture.store.getAttempt(oldRun.activeAttemptId ?? fixture.host.admissions[0]!.attemptId).descriptor.endedAt)
      .toEqual(expect.any(Number));
    expect(paused).toMatchObject({ status: "paused" });
    expect(paused.pendingRunId).toBeUndefined();
  });

  it("settles an old dispatch-unknown owner, activates its replacement, and dispatches exactly once", async () => {
    const fixture = createFixture();
    const first = await fixture.manager.set(setInput("set-old-owner", fixture));
    const old = fixture.host.admissions[0]!;
    makeDispatchUnknown(fixture.store, old);

    const replacement = await fixture.manager.set({
      ...setInput("replace-unknown-owner", fixture),
      text: "Replacement objective"
    });
    expect(replacement).toMatchObject({ status: "dispatch_unknown", pendingRunId: old.runId });
    expect(fixture.host.admissions).toHaveLength(1);

    settleRun(fixture.store, old, "completed", verdict("continue", "old owner settled"));
    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: old.runId, outcome: "completed" });

    const current = fixture.store.getObjective(fixture.sessionId);
    expect(current).toMatchObject({ status: "active", text: "Replacement objective" });
    expect(current.pendingRunId).not.toBe(old.runId);
    expect(fixture.host.admissions).toHaveLength(2);
    expect(first.ownerGeneration).toBeLessThan(current.ownerGeneration);
    expect(fixture.store.listEvents({ sessionId: fixture.sessionId }).some((event) =>
      event.payload.type === "objective_lifecycle" && event.payload.action === "replaced"
      && event.payload.objectiveText === "Replacement objective")).toBe(true);
  });

  it("resumes a paused Goal as dispatch unknown after restart until its original attempt settles", async () => {
    const fixture = createFixture();
    const active = await fixture.manager.set(setInput("set-before-objective-restart", fixture));
    const original = fixture.host.admissions[0]!;
    makeRunning(fixture.store, original);
    const paused = await fixture.manager.pause({ operationId: "pause-original-goal", sessionId: fixture.sessionId,
      expectedRevision: active.revision, expectedOwnerGeneration: active.ownerGeneration });
    expect(paused).toMatchObject({ status: "paused", pendingRunId: original.runId });
    expect(fixture.store.getQueueItem(original.queueItemId).state).toBe("backend_accepted");
    await fixture.manager.close();
    fixture.store.close();

    const store = new OperationalStore(fixture.databasePath);
    const host = new FakeObjectiveHost(store);
    const manager = new ObjectiveManager({ store, sessionHost: host });
    try {
      store.recoverStartup();
      await manager.initialize();
      expect(store.getRun(original.runId).descriptor.state).toBe("dispatch_unknown");
      const resume = { operationId: "resume-original-goal", sessionId: fixture.sessionId,
        expectedRevision: paused.revision, expectedOwnerGeneration: paused.ownerGeneration };
      const resumed = await manager.resume(resume);
      expect(resumed).toMatchObject({ status: "dispatch_unknown", text: active.text, pendingRunId: original.runId,
        pendingAttemptId: original.attemptId, pendingQueueItemId: original.queueItemId, pendingOwnerGeneration: active.ownerGeneration });
      expect(await manager.resume(resume)).toEqual(resumed);
      expect(host.admissions).toEqual([]);
      expect(store.getQueueItem(original.queueItemId).state).toBe("dispatch_unknown");

      settleRun(store, original, "completed", verdict("continue", "The original attempt settled"));
      await manager.onRunSettled({ sessionId: fixture.sessionId, runId: original.runId, outcome: "completed" });
      await vi.waitFor(() => expect(host.admissions).toHaveLength(1));
      expect(store.getObjective(fixture.sessionId)).toMatchObject({ status: "active", text: active.text, pendingRunId: host.admissions[0]!.runId });
      expect(host.admissions[0]!.runId).not.toBe(original.runId);
    } finally { await manager.close(); store.close(); }
  });

  it.each(["refinement", "original"] as const)("completes the initial Claude Goal after the user selects %s", async choiceId => {
    const fixture = createFixture({ adapterKind: "claude-agent-sdk-stdio" });
    const session = fixture.store.getSession(fixture.sessionId).descriptor;
    const originalText = "Improve the README", refinedText = "Document the CLI flags in README.md";
    await fixture.manager.set({ operationId: "set-clarified-goal", sessionId: fixture.sessionId, text: originalText });
    const pending = fixture.host.admissions[0]!;
    makeRunning(fixture.store, pending);
    const question = fixture.store.openInteraction({ sessionId: fixture.sessionId, runId: pending.runId, attemptId: pending.attemptId,
      generation: session.binding.generation, traceId: "goal-clarification", payload: { id: "clarify-original-goal",
        kind: "question", title: "Clarify the Goal", prompt: "Which goal should I complete?", fields: [{ id: "goal", label: "Goal",
          required: true, kind: "single", allowOther: false, choices: [{ id: "original", label: originalText }, { id: "refinement", label: refinedText }] }] } });
    fixture.store.resolveInteraction(question.id, question.generation,
      { kind: "question", answers: { goal: { kind: "single", selection: { kind: "choice", choiceId } } } }, "answered-goal-clarification");
    settleRun(fixture.store, pending, "completed", verdict("complete", "The README now documents the flags", refinedText));
    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "completed" });
    const text = choiceId === "refinement" ? refinedText : originalText;
    const objective = fixture.store.getObjective(fixture.sessionId);
    expect(objective).toMatchObject({ status: "complete", text, turnsUsed: 1 });
    const completions = fixture.store.listEvents({ sessionId: fixture.sessionId }).filter(({ payload }) =>
      payload.type === "objective_lifecycle" && payload.action === "completed");
    expect(completions).toMatchObject([{ payload: { status: "complete", ownerGeneration: objective.ownerGeneration, turnsUsed: 1 } }]);
    expect(fixture.host.admissions).toHaveLength(1);
  });

  it("keeps the original Objective when an unanswered refinement appears on the first or a later turn", async () => {
    const fixture = createFixture();
    const original = await fixture.manager.set({ ...setInput("keep-original-objective", fixture), noProgressTurnLimit: null });
    for (const index of [0, 1]) {
      const pending = fixture.host.admissions[index]!;
      makeRunning(fixture.store, pending);
      settleRun(fixture.store, pending, "completed", verdict("continue", "Work remains", "A different Objective"));
      await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "completed" });
      expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({ text: original.text, turnsUsed: index + 1 });
    }
  });

  it("uses a new incarnation after clear so the old turn cannot replay or settle the rebuilt Objective", async () => {
    const fixture = createFixture();
    await fixture.manager.set(setInput("set-before-clear", fixture));
    const oldPending = fixture.host.admissions[0]!;
    makeDispatchUnknown(fixture.store, oldPending);
    await fixture.manager.onRunSettled({
      sessionId: fixture.sessionId,
      runId: oldPending.runId,
      outcome: "failed"
    });
    const oldObjective = fixture.store.getObjective(fixture.sessionId);

    await fixture.manager.clear({
      operationId: "clear-old-incarnation",
      sessionId: fixture.sessionId,
      expectedRevision: oldObjective.revision,
      expectedOwnerGeneration: oldObjective.ownerGeneration
    });
    const rebuilt = await fixture.manager.set(setInput("set-after-clear", fixture));
    const newPending = fixture.host.admissions[1]!;

    expect(rebuilt.ownerGeneration).toBeGreaterThan(oldObjective.ownerGeneration);
    expect(newPending.runId).not.toBe(oldPending.runId);
    expect(rebuilt.pendingRunId).toBe(newPending.runId);
    expect(fixture.host.admissions).toHaveLength(2);

    settleRun(fixture.store, oldPending, "completed", verdict("continue", "late cleared incarnation"));
    await fixture.manager.onRunSettled({
      sessionId: fixture.sessionId,
      runId: oldPending.runId,
      outcome: "completed"
    });
    expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({
      ownerGeneration: rebuilt.ownerGeneration,
      pendingRunId: newPending.runId,
      status: "active"
    });
    expect(fixture.host.admissions).toHaveLength(2);
  });

  it("recomputes lowered and raised budgets in the same CAS and resumes only when allowed", async () => {
    const fixture = createFixture();
    let objective = fixture.store.putObjective({ sessionId: fixture.sessionId, text: "Budget objective" });
    objective = fixture.store.updateObjective({
      sessionId: fixture.sessionId,
      expectedRevision: objective.revision,
      expectedOwnerGeneration: objective.ownerGeneration,
      turnsUsed: 2
    });

    objective = await fixture.manager.update({
      operationId: "lower-budget",
      sessionId: fixture.sessionId,
      expectedRevision: objective.revision,
      expectedOwnerGeneration: objective.ownerGeneration,
      maximumTurns: 2
    });
    expect(objective.status).toBe("budget_limited");
    expect(fixture.host.admissions).toHaveLength(0);

    objective = await fixture.manager.update({
      operationId: "raise-budget",
      sessionId: fixture.sessionId,
      expectedRevision: objective.revision,
      expectedOwnerGeneration: objective.ownerGeneration,
      maximumTurns: 3
    });
    expect(objective.status).toBe("active");
    expect(fixture.host.admissions).toHaveLength(1);
  });

  it("recovers an eligible dormant active Objective during initialization without a client watch", async () => {
    const fixture = createFixture();
    fixture.store.putObjective({ sessionId: fixture.sessionId, text: "Always-on objective" });

    await fixture.manager.initialize();

    expect(fixture.host.active).toBe(false);
    expect(fixture.host.admissions).toHaveLength(1);
    expect(fixture.store.getObjective(fixture.sessionId).pendingRunId).toBe(fixture.host.admissions[0]!.runId);
  });

  it("fails closed when a pending attempt belongs to an older Session generation", async () => {
    const fixture = createFixture();
    const objective = await fixture.manager.set(setInput("generation-start", fixture));
    const session = fixture.store.getSession(fixture.sessionId);
    fixture.store.updateSession(fixture.sessionId, {
      binding: { opaqueRef: "native-two", generation: 2 }
    }, session.revision);

    await fixture.manager.onRunSettled({
      sessionId: fixture.sessionId,
      runId: objective.pendingRunId!,
      outcome: "failed"
    });

    expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({
      status: "dispatch_unknown",
      sessionGeneration: 2,
      pendingRunId: objective.pendingRunId
    });
    expect(fixture.host.admissions).toHaveLength(1);
  });

  it("waits through the claimed activation window and observes the exact renewed Objective Attempt", async () => {
    const fixture = createFixture();
    await fixture.manager.initialize();
    const observed: Array<ReturnType<typeof fixture.store.getObjective>> = [];
    fixture.manager.subscribe(fixture.sessionId, (objective) => {
      if (objective !== undefined) observed.push(objective);
    });
    const objective = await fixture.manager.set(setInput("generation-renewal", fixture));
    const pending = fixture.host.admissions[0]!;
    fixture.store.claimNextQueueItem({
      sessionId: fixture.sessionId,
      backendInstanceGeneration: 1,
      traceId: "generation-renewal:claim"
    });
    const session = fixture.store.getSession(fixture.sessionId);
    fixture.store.updateSession(fixture.sessionId, {
      binding: { ...session.descriptor.binding, generation: 2 }
    }, session.revision);

    await vi.waitFor(() => {
      expect(observed.at(-1)).toMatchObject({
        status: "active",
        sessionGeneration: 2,
        pendingAttemptId: pending.attemptId
      });
    });
    const renewed = fixture.store.renewQueueAttemptGeneration({
      queueItemId: pending.queueItemId,
      attemptId: "attempt-generation-renewed",
      generation: 2,
      at: Date.now()
    });

    expect(renewed.attemptId).toBe("attempt-generation-renewed");
    expect(fixture.store.getAttempt(pending.attemptId).descriptor.endedAt).toEqual(expect.any(Number));
    expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({
      status: "active",
      ownerGeneration: objective.ownerGeneration,
      pendingOwnerGeneration: objective.ownerGeneration,
      pendingAttemptId: "attempt-generation-renewed",
      sessionGeneration: 2
    });
  });

  it("observes an accepted context-rebuild generation only after its exact Attempt is atomically renewed", async () => {
    const fixture = createFixture();
    await fixture.manager.initialize();
    const objective = await fixture.manager.set(setInput("accepted-generation-gap", fixture));
    const pending = fixture.host.admissions[0]!;
    const session = fixture.store.getSession(fixture.sessionId);
    fixture.store.transaction((store) => {
      store.updateSession(fixture.sessionId, {
        binding: { ...session.descriptor.binding, generation: 2 }
      }, session.revision);
      store.renewQueueAttemptGeneration({
        queueItemId: pending.queueItemId,
        attemptId: "attempt-context-rebuild-renewed",
        generation: 2
      });
    });

    await vi.waitFor(() => {
      expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({
        status: "active",
        ownerGeneration: objective.ownerGeneration,
        pendingAttemptId: "attempt-context-rebuild-renewed",
        sessionGeneration: 2
      });
    });
  });

  it("re-arms a reset timer beyond the platform maximum delay", async () => {
    vi.useFakeTimers();
    const now = new Date("2030-01-01T00:00:00.000Z").getTime();
    vi.setSystemTime(now);
    const fixture = createFixture();
    let objective = fixture.store.putObjective({ sessionId: fixture.sessionId, text: "Long reset objective" });
    const resetAt = now + 2_147_483_647 + 10_000;
    objective = fixture.store.updateObjective({
      sessionId: fixture.sessionId,
      expectedRevision: objective.revision,
      expectedOwnerGeneration: objective.ownerGeneration,
      status: "usage_limited",
      usageResetAt: resetAt
    });
    await fixture.manager.initialize();

    await vi.advanceTimersByTimeAsync(2_147_483_647);
    expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({ status: "usage_limited", usageResetAt: resetAt });
    expect(fixture.host.admissions).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(fixture.store.getObjective(fixture.sessionId).status).toBe("active");
    expect(fixture.host.admissions).toHaveLength(1);
  });

  it("pauses atomically on ordinary user admission and lets a text edit recover a paused owner", async () => {
    const fixture = createFixture();
    const started = await fixture.manager.set(setInput("user-pause-start", fixture));
    const userResult = admitUserInput(fixture.store, fixture.sessionId, "ordinary-user-input");
    fixture.store.transaction((store) => fixture.manager.onUserInputAdmitted(store, userResult));

    let current = fixture.store.getObjective(fixture.sessionId);
    expect(current).toMatchObject({ status: "paused", lastReason: expect.stringContaining("user sent") });
    expect(current.pendingRunId).toBeUndefined();
    expect(fixture.store.getQueueItem(started.pendingQueueItemId!).state).toBe("cancelled");

    current = await fixture.manager.update({
      operationId: "edit-paused-owner",
      sessionId: fixture.sessionId,
      expectedRevision: current.revision,
      expectedOwnerGeneration: current.ownerGeneration,
      text: "Revised objective after user input"
    });
    expect(current).toMatchObject({ status: "active", text: "Revised objective after user input", noProgressTurns: 0 });
    expect(fixture.host.admissions).toHaveLength(2);
  });

  it("retires a dispatch-unknown owner on ordinary user input and never resumes it after late settlement", async () => {
    const fixture = createFixture();
    await fixture.manager.set(setInput("dispatch-unknown-user-pause", fixture));
    const pending = fixture.host.admissions[0]!;
    makeDispatchUnknown(fixture.store, pending);
    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "failed" });
    expect(fixture.store.getObjective(fixture.sessionId).status).toBe("dispatch_unknown");

    const userResult = admitUserInput(fixture.store, fixture.sessionId, "after-dispatch-unknown");
    fixture.store.transaction((store) => fixture.manager.onUserInputAdmitted(store, userResult));
    let current = fixture.store.getObjective(fixture.sessionId);
    expect(current).toMatchObject({ status: "paused", pendingRunId: pending.runId });

    settleRun(fixture.store, pending, "completed", verdict("continue", "late old owner result"));
    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "completed" });
    current = fixture.store.getObjective(fixture.sessionId);
    expect(current).toMatchObject({ status: "paused" });
    expect(current.pendingRunId).toBeUndefined();
    expect(fixture.host.admissions).toHaveLength(1);
  });

  it("honors a durable provider limit before dispatch and schedules the known reset", async () => {
    const now = 1_900_000_000_000;
    const fixture = createFixture({ now: () => now });
    fixture.store.setSetting("service", "orchestrator", providerRateLimitSettingKey("backend-one", "provider-one"), {
      limited: true,
      observedAt: now,
      resetsAt: now + 60_000
    });
    fixture.store.putObjective({ sessionId: fixture.sessionId, text: "Rate-limited objective" });

    await fixture.manager.initialize();

    expect(fixture.host.admissions).toHaveLength(0);
    expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({
      status: "usage_limited",
      usageResetAt: now + 60_000
    });
  });

  it.each([
    { name: "Pi", error: overloadError() },
    { name: "Codex overload", error: publicNativeTurnError({ codexErrorInfo: "serverOverloaded" }) },
    { name: "Codex HTTP 529", error: publicNativeTurnError({ codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 529 } } }) }
  ])("persists $name failures across manager restart and blocks at the bounded threshold", async ({ error }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    const fixture = createFixture();
    await fixture.manager.set(setInput("overload-start", fixture));
    let pending = fixture.host.admissions.at(-1)!;
    failRun(fixture.store, pending, error);
    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "failed" });
    expect(fixture.store.getObjective(fixture.sessionId).dispatchRejections).toBe(1);

    await fixture.manager.close();
    const recovered = new ObjectiveManager({ store: fixture.store, sessionHost: fixture.host });
    fixture.managers.push(recovered);
    await recovered.initialize();

    for (const expectedFailureCount of [2, 3]) {
      await vi.advanceTimersByTimeAsync(60_000);
      pending = fixture.host.admissions.at(-1)!;
      expect(fixture.store.getObjective(fixture.sessionId).lastReason).toBe("upstream capacity wait ended; resuming objective");
      failRun(fixture.store, pending, error);
      await recovered.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "failed" });
      const current = fixture.store.getObjective(fixture.sessionId);
      if (expectedFailureCount < 3) expect(current.dispatchRejections).toBe(expectedFailureCount);
      else expect(current).toMatchObject({ status: "blocked", dispatchRejections: 0 });
    }
  });

  it("resumes the current Pi Goal after a budget edit during the original capacity wait", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    const fixture = createFixture();
    await fixture.manager.set({ ...setInput("set-capacity-wait-edit", fixture), maximumTurns: 5 });
    const pending = fixture.host.admissions[0]!;
    failRun(fixture.store, pending, overloadError());
    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "failed" });
    const interrupted = fixture.store.getObjective(fixture.sessionId);
    expect(interrupted).toMatchObject({ status: "usage_limited", usageResetAt: Date.now() + 60_000, maximumTurns: 5 });
    await vi.advanceTimersByTimeAsync(20_000);
    const edited = await fixture.manager.update({ operationId: "extend-waiting-budget", sessionId: fixture.sessionId,
      expectedRevision: interrupted.revision, expectedOwnerGeneration: interrupted.ownerGeneration, maximumTurns: 8 });
    expect(edited).toMatchObject({ status: "usage_limited", usageResetAt: interrupted.usageResetAt, maximumTurns: 8, text: interrupted.text });
    expect(edited.ownerGeneration).toBeGreaterThan(interrupted.ownerGeneration);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(fixture.host.admissions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.host.admissions).toHaveLength(2);
    expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({ status: "active", maximumTurns: 8,
      pendingRunId: fixture.host.admissions[1]!.runId, lastReason: "upstream capacity wait ended; resuming objective" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fixture.host.admissions).toHaveLength(2);
  });

  it.each([
    { info: "usageLimitExceeded", status: "usage_limited" },
    { info: { httpConnectionFailed: { httpStatusCode: 429 } }, status: "usage_limited" },
    { info: "sessionBudgetExceeded", status: "blocked" },
    { info: { httpConnectionFailed: { httpStatusCode: 402 } }, status: "blocked" },
    { info: "unknownNativeFailure", status: "blocked" }
  ])("retains the native Codex category $info through the durable failed Run", async ({ info, status }) => {
    const fixture = createFixture();
    await fixture.manager.set(setInput("native-failure", fixture));
    const pending = fixture.host.admissions[0]!;
    const error = publicNativeTurnError({ codexErrorInfo: info });
    failRun(fixture.store, pending, error);
    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "failed" });
    expect(fixture.store.getRun(pending.runId).descriptor.error).toEqual(error);
    expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({ status });
    expect(fixture.store.getObjective(fixture.sessionId).usageResetAt).toBeUndefined();
    expect(fixture.host.admissions).toHaveLength(1);
  });

  it("uses the exact Run ledger, ignores unsafe refinement, and persists lifecycle evidence", async () => {
    const fixture = createFixture();
    const initial = await fixture.manager.set(setInput("lifecycle-start", fixture));
    const pending = fixture.host.admissions[0]!;
    makeRunning(fixture.store, pending);
    const unsafeRefinement = `bad\u0000${"x".repeat(32_001)}`;
    appendAssistant(fixture.store, pending.runId, verdict("complete", "z".repeat(3_000), unsafeRefinement), usage(11));
    recordTokens(fixture.store, { sourceId: "native-accounting:session", totalTokens: 11, measuredAt: 1, runId: pending.runId });
    fixture.store.appendEvent({
      backendId: "backend-one",
      targetId: "target-one",
      sessionId: fixture.sessionId,
      runId: pending.runId,
      generation: 1,
      traceId: "objective-test:cumulative-usage",
      payload: { type: "usage", usage: usage(999) }
    });
    finishRunning(fixture.store, pending, "completed");

    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "completed" });

    const complete = fixture.store.getObjective(fixture.sessionId);
    expect(complete).toMatchObject({ status: "complete", text: initial.text, tokensUsed: 11 });
    expect(complete.lastReason?.length).toBe(2_048);
    const lifecycle = fixture.store.listEvents({ sessionId: fixture.sessionId })
      .flatMap((event) => event.payload.type === "objective_lifecycle" ? [event.payload] : []);
    expect(lifecycle).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "started", objectiveText: initial.text, ownerGeneration: initial.ownerGeneration }),
      expect.objectContaining({ action: "completed", turnsUsed: 1, tokensUsed: 11 })
    ]));
  });

  it("counts every request and separately billed child once, excluding earlier Session totals and repeated snapshots", async () => {
    const fixture = createFixture();
    recordTokens(fixture.store, { sourceId: "native-accounting:session", totalTokens: 100, measuredAt: 1 });
    await fixture.manager.set({ ...setInput("multi-request-budget", fixture), tokenBudget: 20 });
    const pending = fixture.host.admissions[0]!;
    makeRunning(fixture.store, pending);
    appendAssistant(fixture.store, pending.runId, "Inspecting the task", usage(7));
    recordTokens(fixture.store, { sourceId: "native-accounting:session", totalTokens: 107, measuredAt: 2, runId: pending.runId });
    appendAssistant(fixture.store, pending.runId, verdict("continue", "More work remains"), usage(11));
    recordTokens(fixture.store, { sourceId: "native-accounting:session", totalTokens: 118, measuredAt: 3, runId: pending.runId });
    recordTokens(fixture.store, { sourceId: "native-accounting:session", totalTokens: 118, measuredAt: 4, runId: pending.runId });
    recordTokens(fixture.store, { sourceId: "delegated-run:child", totalTokens: 5, measuredAt: 5, runId: pending.runId });
    recordTokens(fixture.store, { sourceId: "delegated-run:child", totalTokens: 5, measuredAt: 6, runId: pending.runId });
    fixture.store.appendEvent({ backendId: "backend-one", targetId: "target-one", sessionId: fixture.sessionId,
      runId: pending.runId, generation: 1, traceId: "objective-session-snapshot",
      payload: { type: "usage", usage: usage(118) } });
    finishRunning(fixture.store, pending, "completed");

    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "completed" });
    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "completed" });

    expect(fixture.store.getRun(pending.runId).descriptor.usage).toMatchObject({ totalTokens: 23 });
    expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({ status: "budget_limited", tokensUsed: 23, turnsUsed: 1 });
    expect(fixture.host.admissions).toHaveLength(1);
  });

  it("does not manufacture Run accounting from message or Session snapshots when no ledger evidence exists", async () => {
    const fixture = createFixture();
    await fixture.manager.set({ ...setInput("unknown-run-usage", fixture), maximumTurns: 1 });
    const pending = fixture.host.admissions[0]!;
    makeRunning(fixture.store, pending);
    appendAssistant(fixture.store, pending.runId, verdict("continue", "More work remains"), usage(11));
    fixture.store.appendEvent({ backendId: "backend-one", targetId: "target-one", sessionId: fixture.sessionId,
      runId: pending.runId, generation: 1, traceId: "objective-unowned-session-usage",
      payload: { type: "usage", usage: usage(999) } });
    finishRunning(fixture.store, pending, "completed");

    await fixture.manager.onRunSettled({ sessionId: fixture.sessionId, runId: pending.runId, outcome: "completed" });

    expect(fixture.store.getObjective(fixture.sessionId)).toMatchObject({ status: "budget_limited", tokensUsed: 0, turnsUsed: 1 });
  });
});

interface FixtureOptions {
  readonly sleepWorkHeld?: SleepWorkHeld;
  readonly now?: () => number;
  readonly adapterKind?: string;
}

function createFixture(options: FixtureOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), "joko-objective-"));
  const databasePath = join(directory, "operational.db"), store = new OperationalStore(databasePath);
  store.upsertBackend({
    id: "backend-one",
    displayName: "Backend",
    version: "test",
    adapterKind: options.adapterKind ?? "fixture",
    instanceGeneration: 1,
    installationState: "installed",
    authenticationState: "not_required",
    health: "healthy",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-one",
    backendId: "backend-one",
    displayName: "Target",
    workspaceRoot: directory,
    managed: false,
    trusted: true
  });
  const sessionId = "session-one";
  store.createSession({
    id: sessionId,
    backendId: "backend-one",
    targetId: "target-one",
    title: "Objective task",
    binding: { opaqueRef: "native-one", generation: 1 },
    providerId: "provider-one",
    modelId: "model-one",
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: options.now?.() ?? Date.now(),
    updatedAt: options.now?.() ?? Date.now()
  });
  const host = new FakeObjectiveHost(store);
  const manager = new ObjectiveManager({ store, sessionHost: host, sleepWorkHeld: options.sleepWorkHeld,
    ...(options.now === undefined ? {} : { now: options.now }) });
  const managers = [manager];
  cleanups.push(async () => {
    for (const current of [...managers].reverse()) await current.close().catch(() => undefined);
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, host, manager, managers, sessionId, databasePath };
}

class FakeObjectiveHost {
  readonly admissions: EnqueueResult[] = [];
  readonly drains: string[] = [];
  readonly aborted: string[] = [];
  active = false;
  readonly #store: OperationalStore;

  constructor(store: OperationalStore) { this.#store = store; }

  enqueueServiceInput(
    input: Parameters<SessionHost["enqueueServiceInput"]>[0]
  ): OperationExecution<EnqueueResult> {
    const suffix = input.operationId.replace(/[^a-z0-9]/giu, "-");
    const result = this.#store.runOperation(
      { id: input.operationId, kind: "objective_test_input", body: { sessionId: input.sessionId } },
      (store) => {
        const value = {
          sessionId: input.sessionId,
          runId: `run-${suffix}`,
          attemptId: `attempt-${suffix}`,
          queueItemId: `queue-${suffix}`
        };
        store.createRun({ id: value.runId, sessionId: input.sessionId, source: input.source, state: "queued", createdAt: Date.now() }, { operationId: input.operationId });
        store.createAttempt({ id: value.attemptId, runId: value.runId, ordinal: 1, generation: 1, startedAt: Date.now() });
        store.enqueueQueueItem({
          id: value.queueItemId,
          sessionId: input.sessionId,
          runId: value.runId,
          attemptId: value.attemptId,
          operationId: input.operationId,
          disposition: input.prompt.disposition,
          body: input.prompt,
          createdAt: Date.now()
        });
        input.onAdmitted?.(store, value);
        return value;
      }
    );
    if (!result.replayed) this.admissions.push(result.value);
    return result;
  }

  requestQueueDrain(sessionId: string): void { this.drains.push(sessionId); }
  async abort(_sessionId: string, runId: string): Promise<void> { this.aborted.push(runId); }
  isSessionActive(_sessionId: string): boolean { return this.active; }
}

function setInput(operationId: string, fixture: ReturnType<typeof createFixture>) {
  return { operationId, sessionId: fixture.sessionId, text: "Finish the full objective" };
}

function admitUserInput(_store: OperationalStore, sessionId: string, suffix: string): EnqueueResult {
  return {
    sessionId,
    runId: `run-${suffix}`,
    attemptId: `attempt-${suffix}`,
    queueItemId: `queue-${suffix}`
  };
}

function makeRunning(store: OperationalStore, pending: EnqueueResult): void {
  store.claimNextQueueItem({ sessionId: pending.sessionId, backendInstanceGeneration: 1, traceId: `claim:${pending.runId}` });
  store.updateRunState({ runId: pending.runId, state: "running", activeAttemptId: pending.attemptId, traceId: `running:${pending.runId}` });
  store.updateQueueState({ queueItemId: pending.queueItemId, state: "backend_accepted", attemptId: pending.attemptId, traceId: `accepted:${pending.runId}` });
}

function makeDispatchUnknown(store: OperationalStore, pending: EnqueueResult): void {
  makeRunning(store, pending);
  const error = { ...overloadError(), code: "DISPATCH_UNKNOWN", stateMayHaveChanged: true };
  store.updateQueueState({ queueItemId: pending.queueItemId, state: "dispatch_unknown", attemptId: pending.attemptId, error, traceId: `unknown:${pending.runId}` });
  store.updateRunState({ runId: pending.runId, state: "dispatch_unknown", activeAttemptId: pending.attemptId, error, traceId: `unknown-run:${pending.runId}` });
}

function settleRun(store: OperationalStore, pending: EnqueueResult, outcome: "completed", text: string): void {
  appendAssistant(store, pending.runId, text, usage(1));
  store.updateQueueState({ queueItemId: pending.queueItemId, state: "completed", attemptId: pending.attemptId, traceId: `complete:${pending.runId}` });
  store.updateRunState({ runId: pending.runId, state: outcome, activeAttemptId: pending.attemptId, traceId: `complete-run:${pending.runId}` });
  store.finishAttempt(pending.attemptId);
}

function finishRunning(store: OperationalStore, pending: EnqueueResult, outcome: "completed"): void {
  store.updateQueueState({ queueItemId: pending.queueItemId, state: "completed", attemptId: pending.attemptId, traceId: `complete:${pending.runId}` });
  store.updateRunState({ runId: pending.runId, state: outcome, activeAttemptId: pending.attemptId, traceId: `complete-run:${pending.runId}` });
  store.finishAttempt(pending.attemptId);
}

function failRun(store: OperationalStore, pending: EnqueueResult, error: PublicError): void {
  makeRunning(store, pending);
  store.updateQueueState({ queueItemId: pending.queueItemId, state: "failed", attemptId: pending.attemptId, error, traceId: `fail:${pending.runId}` });
  store.updateRunState({ runId: pending.runId, state: "failed", activeAttemptId: pending.attemptId, error, traceId: `fail-run:${pending.runId}` });
  store.finishAttempt(pending.attemptId, error);
}

function appendAssistant(store: OperationalStore, runId: string, text: string, messageUsage: UsageSnapshot): void {
  store.appendEvent({
    backendId: "backend-one",
    targetId: "target-one",
    sessionId: "session-one",
    runId,
    generation: 1,
    traceId: `assistant:${runId}`,
    payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }], usage: messageUsage }
  });
}

function usage(totalTokens: number): UsageSnapshot {
  return { inputTokens: totalTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens, cost: 0 };
}

function recordTokens(store: OperationalStore, input: {
  readonly sourceId: string;
  readonly totalTokens: number;
  readonly measuredAt: number;
  readonly runId?: string;
}): void {
  store.recordUsageObservation({ ownerId: "objective-owner", sessionId: "session-one", sourceId: input.sourceId,
    generation: 1, backendId: "backend-one", providerId: "provider-one", modelId: "model-one",
    measuredAt: input.measuredAt, inputTokens: input.totalTokens, outputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: 0, totalTokens: input.totalTokens, reportedCostMicros: 0, currencyCode: "USD",
    ...(input.runId === undefined ? {} : { runUsage: { runId: input.runId, currencyCode: "USD" } }) });
}

function verdict(status: "complete" | "continue" | "blocked", reason: string, refinedObjective?: string): string {
  return `\`\`\`json\n${JSON.stringify({ goal_status: status, reason, ...(refinedObjective === undefined ? {} : { refined_objective: refinedObjective }) })}\n\`\`\``;
}

function overloadError(): PublicError {
  return {
    code: "UPSTREAM_OVERLOAD",
    message: "Provider capacity is temporarily unavailable.",
    phase: "stream",
    retryable: true,
    stateMayHaveChanged: false,
    recovery: "Retry later."
  };
}
