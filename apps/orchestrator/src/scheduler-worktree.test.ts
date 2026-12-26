import { mkdirSync, rmSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type {
  AdapterContext,
  CreateNativeSessionInput,
  PromptInput,
  SessionWorktreeBinding,
  TargetDescriptor
} from "@joko/core";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { OperationalStore, operationBodyHash, type StoredSession } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { withScheduleProjectAutomationOrigin } from "./project-automation-config.js";
import { ScheduleCoordinator } from "./schedule-coordinator.js";
import { ScheduleCatalogReads, UnsentScheduleCatalogTimeout } from "./schedule-engine-catalog.js";
import { toProtoSchedule } from "./proto-mapper.js";
import { ScheduleHookScriptInstaller } from "./schedule-hook-script-installer.js";
import { SchedulerToolBridgeProvider } from "./scheduler-tool-provider.js";
import { ScheduleRunNotificationController } from "./schedule-run-notifications.js";
import {
  SCHEDULED_WORKTREE_OWNER_SETTING_KEY,
  type AcquireSessionWorktreeInput,
  type SessionWorktreeCoordinator
} from "./session-worktree-coordinator.js";
import { SessionHost } from "./session-host.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("scheduled isolated workspaces", () => {
  it("keeps a registered project Schedule available for re-trust and blocks task creation while trust is withdrawn", async () => {
    const fixture = await createFixture();
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    const input = worktreeSchedule("project-trust");
    fixture.store.upsertSchedule({ ...input, executionSnapshot: withScheduleProjectAutomationOrigin(
      input.executionSnapshot, { targetId: input.targetId, configId: "project-trust" }
    ) });
    const target = fixture.store.getTarget(input.targetId);
    fixture.store.upsertTarget({ ...target.descriptor, trusted: false }, target.metadata);

    const blocked = await scheduler.runNowWithResult(input.id, "untrusted-project-occurrence");
    expect(blocked.status).toBe("failed");
    expect(fixture.store.findScheduleRunByRunId(blocked.runId)).toMatchObject({ status: "failed", detail: { costAttribution: "zero" } });
    expect(fixture.adapter.creationRoots).toEqual([]);
    expect(fixture.worktrees.acquisitions).toEqual([]);

    fixture.store.upsertTarget(target.descriptor, target.metadata);
    const accepted = await scheduler.runNowWithResult(input.id, "trusted-project-occurrence");
    expect(accepted.status).toBe("queued");
    await eventually(() => fixture.store.getRun(accepted.runId).descriptor.state === "completed");
  });

  it("retires queued project Schedule input when its original project loses trust", async () => {
    const fixture = await createFixture();
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    const created = await fixture.host.createServiceSession({ operationId: "project-queue-task", serviceKind: "session_handoff",
      targetId: "target-one", title: "Project task", providerId: "test", modelId: "text", fastMode: false, permissionMode: "ask", planMode: false });
    const { sessionId } = created.value;
    const input = worktreeSchedule("project-queue", { sessionMode: "bound", sessionId });
    fixture.store.upsertSchedule({ ...input, executionSnapshot: withScheduleProjectAutomationOrigin(
      withoutNewWorktree(input.executionSnapshot), { targetId: input.targetId, configId: "project-queue" }
    ) });
    fixture.store.setQueuePaused({ sessionId, paused: true, traceId: "project-queue-pause" });
    const send = vi.spyOn(fixture.adapter, "send");
    const accepted = await scheduler.runNowWithResult(input.id, "trusted-project-queue");
    expect(accepted.status).toBe("queued");
    const queued = fixture.store.listQueueItems({ sessionId, states: ["accepted"] })[0]!;
    expect(queued.runId).toBe(accepted.runId);

    const target = fixture.store.getTarget(input.targetId);
    fixture.store.upsertTarget({ ...target.descriptor, trusted: false }, target.metadata);
    fixture.store.setQueuePaused({ sessionId, paused: false, traceId: "project-queue-resume" });
    fixture.host.drainQueuedInput(sessionId, "schedule");
    await eventually(() => fixture.store.getRun(accepted.runId).descriptor.state === "failed");
    expect(fixture.store.getQueueItem(queued.id)).toMatchObject({ state: "failed", error: { code: "SCHEDULE_PROJECT_TRUST_CHANGED" } });
    expect(send).not.toHaveBeenCalled();
  });

  it("creates and binds a dedicated native task before the first run, replays its receipt and rolls back an unadopted task", async () => {
    const f = await createFixture();
    const source = await f.host.createServiceSession({ operationId: "source-new", serviceKind: "session_handoff", targetId: "target-one",
      title: "Caller", providerId: "test", modelId: "text", fastMode: false, permissionMode: "ask", planMode: false });
    const caller = f.store.getSession(source.value.sessionId).descriptor;
    const scheduler = new ScheduleCoordinator(f.store, f.host);
    const bridge = new SchedulerToolBridgeProvider({ store: f.store, coordinator: () => scheduler, runNotifications: f.notifications,
      hookScripts: new ScheduleHookScriptInstaller(), dedicatedSessions: () => ({ host: f.host, groupSession: () => false,
        worktrees: { probe: async () => ({ targetId: caller.targetId, eligibility: "eligible", canRefreshRemote: false }) } }) });
    const fields = { name: "Separate task", manual: true, prompt: "Do the scheduled work", dedicatedSession: { baseRef: "main" } };
    const call = (input: Record<string, unknown>, id: string, owner = caller) => bridge.callTool("schedule_create", input, undefined, { sessionId: owner.id,
      generation: owner.binding.generation, targetId: owner.targetId, requestIdentity: id.repeat(64), requestBodyHash: operationBodyHash(input) });
    const before = f.adapter.creationRoots.length;
    for (const invalid of [{ targetSessionId: caller.id }, { persistentSession: true }, { useWorktree: true }, { permissionMode: "bypassPermissions" },
      { dedicatedSession: { sourceSessionId: "elsewhere" } }, { dedicatedSession: { useWorktree: false, baseRef: "main" } }]) {
      expect((await call({ ...fields, ...invalid }, "2")).isError).toBe(true);
    }
    expect(f.adapter.creationRoots).toHaveLength(before);
    const first = await call(fields, "1");
    expect(first.isError, JSON.stringify(first.structuredContent)).toBe(false);
    const data = first.structuredContent!.data as { id: string; targetSessionId: string; dedicatedSession: { worktreeStatus: string; sessionId: string } };
    expect(data.dedicatedSession).toMatchObject({ worktreeStatus: "ready", sessionId: data.targetSessionId });
    const target = f.store.getSession(data.targetSessionId).descriptor;
    expect(target).toMatchObject({ title: "Separate task", permissionMode: "ask", providerId: "test", projectId: caller.projectId, worktree: { sourceRef: "main" } });
    expect(f.store.listRuns({ sessionId: target.id })).toHaveLength(0);
    expect((await call(fields, "1")).structuredContent).toEqual(first.structuredContent);
    expect((await call({ ...fields, name: "Changed body" }, "1")).isError).toBe(true);
    expect(f.adapter.creationRoots).toHaveLength(before + 1);
    mkdirSync(target.worktree!.path, { recursive: true });
    const gate = await bridge.callTool("schedule_set_pre_run_hook", { scheduleId: data.id, script: "process.exit(0);" }, undefined,
      { sessionId: caller.id, generation: caller.binding.generation, targetId: caller.targetId });
    expect(gate.isError, JSON.stringify(gate.structuredContent)).toBe(false);
    expect((await scheduler.runNowWithResult(data.id, "first-dedicated-tick")).sessionId).toBe(target.id);
    expect(f.adapter.creationRoots).toHaveLength(before + 1);
    await eventually(() => f.store.listRuns({ sessionId: target.id })[0]?.descriptor.state === "completed");
    const liveCount = f.store.listSessions().length;
    const fail = vi.spyOn(f.store, "upsertSchedule").mockImplementationOnce(() => { throw new Error("Cannot adopt schedule"); });
    try { expect((await call(fields, "3")).isError).toBe(true); } finally { fail.mockRestore(); }
    expect(f.store.listSessions()).toHaveLength(liveCount);
    expect(f.store.listSchedules()).toHaveLength(1);
    expect(f.worktrees.releases).toContain(f.worktrees.acquisitions.at(-1)!.sessionId);
    const isolated = target.worktree!;
    expect((await call({ ...fields, dedicatedSession: { workingDir: isolated.path, useWorktree: false } }, "4", target)).isError).toBe(true);
    expect((await call({ ...fields, dedicatedSession: { workingDir: isolated.path } }, "5", target)).isError).toBe(false);
    expect(f.worktrees.acquisitions.at(-1)?.sourceRef).toBe(isolated.branch);
    const root = process.platform === "win32" ? f.directory.toUpperCase() : f.directory;
    expect((await call({ ...fields, dedicatedSession: { workingDir: root } }, "6", target)).isError).toBe(false);
    expect(f.worktrees.acquisitions.at(-1)?.sourceRef).toBeUndefined();
  });
  it("restores an archived ordinary task without creating another native context", async () => {
    const fixture = await createFixture(), scheduler = new ScheduleCoordinator(fixture.store, fixture.host), id = "restore-plain";
    const executionSnapshot = withoutNewWorktree(worktreeSchedule(id).executionSnapshot);
    fixture.store.upsertSchedule(worktreeSchedule(id, { sessionMode: "persistent", executionSnapshot }));
    const first = await scheduler.runNowWithResult(id, "initial-plain");
    expect(first.status).toBe("queued");
    await eventually(() => fixture.store.getRun(first.runId).descriptor.state === "completed");
    await fixture.host.closeIfActive(first.sessionId!);
    const stored = fixture.store.getSession(first.sessionId!);
    fixture.store.updateSession(first.sessionId!, { archived: true }, stored.revision);
    const second = await scheduler.runNowWithResult(id, "restored-plain");
    expect(second.status).toBe("queued");
    expect(second.sessionId).toBe(first.sessionId);
    await eventually(() => fixture.store.getRun(second.runId).descriptor.state === "completed");
    expect(fixture.store.getSession(first.sessionId!).descriptor.archived).toBe(false);
    expect(fixture.adapter.creationRoots).toHaveLength(1);
    expect(fixture.worktrees.restores).toEqual([]);
  });
  it.each(["bound", "persistent"] as const)("restores the original archived %s task and worktree before dispatch and leaves it restored", async sessionMode => {
    const fixture = await createFixture(), scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    const id = `restore-${sessionMode}`;
    fixture.store.upsertSchedule(worktreeSchedule(id));
    const first = await scheduler.runNowWithResult(id, `initial-${sessionMode}`);
    await eventually(() => fixture.store.getRun(first.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();
    expect(fixture.store.getSession(first.sessionId!).descriptor).toMatchObject({ archived: true, worktree: { state: "preserved" } });
    const current = fixture.store.getSchedule(id);
    fixture.store.upsertSchedule(worktreeSchedule(id, { sessionMode, sessionId: first.sessionId, expectedRevision: current.revision,
      executionSnapshot: withoutNewWorktree(current.executionSnapshot) }));
    const second = await scheduler.runNowWithResult(id, `restored-${sessionMode}`);
    expect(second.status).toBe("queued");
    expect(second.sessionId).toBe(first.sessionId);
    expect(fixture.worktrees.restores).toEqual([first.sessionId]);
    await eventually(() => fixture.store.getRun(second.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();
    expect(fixture.store.getSession(first.sessionId!).descriptor).toMatchObject({ archived: false, worktree: { state: "active" } });
    expect(fixture.adapter.creationRoots).toHaveLength(1);
    expect(fixture.store.getSchedule(id).sessionId).toBe(first.sessionId);
  });

  it.each(["quiet", "notify", "pinned", "owner input", "failed"] as const)("settles a fresh workspace after %s", async outcome => {
    const adapter = new GatedSendAdapter();
    const fixture = await createFixture(adapter);
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    fixture.store.upsertSchedule(worktreeSchedule("fresh-attention"));
    const send = vi.spyOn(adapter, "send");
    const result = await scheduler.runNowWithResult("fresh-attention", "attention");
    await adapter.entered;
    const sessionId = result.sessionId!;
    const session = fixture.store.getSession(sessionId);
    try {
      expect(send.mock.calls[0]?.[1]).toMatchObject({
        activeLocalWorktree: true, target: { workspaceRoot: session.descriptor.worktree!.path }
      });
      if (outcome === "notify") {
        const queue = fixture.store.findQueueItemByRunId(sessionId, result.runId)!;
        expect(fixture.store.getRun(result.runId).descriptor).toMatchObject({ state: "queued", activeAttemptId: queue.attemptId });
        expect(queue.state).toBe("dispatching");
        fixture.notifications.notify({ sessionId, runId: result.runId, targetId: session.descriptor.targetId,
          generation: session.descriptor.binding.generation, inputQueueItem: { id: queue.id, runId: queue.runId, attemptId: queue.attemptId! } });
      }
      if (outcome === "pinned") fixture.store.updateSession(sessionId, { pinned: true }, session.revision);
      if (outcome === "owner input") fixture.store.appendEvent({
        sessionId, backendId: session.descriptor.backendId, targetId: session.descriptor.targetId,
        generation: session.descriptor.binding.generation, traceId: "owner-input",
        payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Keep this task open" }] }
      });
      if (outcome === "failed") adapter.injectFault(sessionId, "crash");
    } finally { adapter.release(); }
    await eventually(() => fixture.store.getRun(result.runId).descriptor.state === (outcome === "failed" ? "failed" : "completed"));
    await fixture.host.reconcileScheduledWorktrees();
    expect(fixture.store.getSession(sessionId).descriptor).toMatchObject({
      archived: outcome === "quiet", worktree: { state: outcome === "quiet" ? "preserved" : "active" }
    });
    expect(ownerSettings(fixture.store)).toEqual([]);
  });

  it("only identifies a catalog request as unsent while still waiting on its own Device route", async () => {
    const reads = new ScheduleCatalogReads(), route = {}, signal = new AbortController().signal;
    const deadline = new AbortController(), sent = vi.fn(async () => 1);
    let release!: () => void;
    const occupied = reads.read(route, signal, () => {}, () => new Promise<void>(resolve => { release = resolve; }));
    const waiting = reads.read(route, signal, () => {}, sent, deadline.signal);
    const revoked = reads.read(route, signal, () => { throw new Error("revoked"); }, sent, deadline.signal);
    expect(await reads.read({}, signal, () => {}, async () => 42)).toBe(42);
    deadline.abort();
    await expect(waiting).rejects.toBeInstanceOf(UnsentScheduleCatalogTimeout);
    await expect(revoked).rejects.toThrow("revoked");
    expect(sent).not.toHaveBeenCalled();
    release();
    await occupied;
    const inFlight = new AbortController();
    await expect(reads.read(route, signal, () => {}, async () => {
      inFlight.abort(); return 1;
    }, inFlight.signal)).rejects.not.toBeInstanceOf(UnsentScheduleCatalogTimeout);
    expect(await reads.read(route, signal, () => {}, sent)).toBe(1);
  });

  it.each(["unsent", "sent", "revoked", "manual", "missing marker", "expired horizon", "slow cadence", "prior failure", "history unavailable", "edited"] as const)(
    "keeps a failed bound engine check and only quiets a first unsent occurrence with a committed recheck (%s)", async mode => {
      const { store, host } = await createFixture();
      const id = "engine-recheck", interval = mode === "slow cadence" ? 300_001 : 60_000;
      let now = Date.now();
      const coordinator = () => new ScheduleCoordinator(store, host, { now: () => now,
        executePreRunHook: async () => ({ status: "passed", decision: "run", exitCode: 0, durationMs: 1,
          stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
          checkSucceeded: true, ...(mode !== "missing marker" && { recheckPending: true as const }) }),
        checkScheduledEngine: async () => {
          if (mode === "sent") throw new Error("The scheduled engine catalog read expired before dispatch.");
          if (mode === "edited") {
            const current = store.getSchedule(id);
            store.upsertSchedule(worktreeSchedule(id, { ...current, enabled: false, expectedRevision: current.revision }));
          }
          throw new UnsentScheduleCatalogTimeout(() => { if (mode === "revoked") throw new Error("route retired"); });
        }
      });
      const scheduler = coordinator();
      store.upsertSchedule(worktreeSchedule(id, { sessionMode: "persistent",
        executionSnapshot: withoutNewWorktree(worktreeSchedule(id).executionSnapshot) }));
      const first = await scheduler.runNowWithResult(id, "seed-check");
      await eventually(() => store.getRun(first.runId).descriptor.state === "completed");
      const sessionId = first.sessionId!, current = store.getSchedule(id);
      const execution = withoutNewWorktree(current.executionSnapshot);
      if (mode === "prior failure") {
        store.recordScheduleOccurrence({ scheduleId: id, runId: "previous", sessionId, status: "interrupted", firedAt: now + 1, finishedAt: now + 1 });
        store.recordScheduleOccurrence({ scheduleId: id, runId: "skip", sessionId, status: "skipped", firedAt: now + 2, finishedAt: now + 2 });
      }
      if (mode === "history unavailable") vi.spyOn(store, "hasScheduleFailureSinceSuccess").mockImplementation(() => { throw new Error("not readable"); });
      now += 1_000;
      store.upsertSchedule(worktreeSchedule(id, { kind: "interval", expression: String(interval), anchorAt: now, nextRunAt: now,
        sessionMode: "bound", sessionId, expectedRevision: store.getSchedule(id).revision,
        executionSnapshot: { ...execution, scheduler: { ...(execution["scheduler"] as object),
          ...(mode === "expired horizon" && { expireAt: now + 2 * interval }), preRunHook: { command: "node check.mjs", filePath: "" } } } }));
      if (mode === "manual") await scheduler.runNowWithResult(id, "manual-check");
      else await scheduler.tick();
      await eventually(() => store.listScheduleRuns(id).some(run => run.firedAt === now && run.finishedAt !== undefined));
      const [run] = store.listScheduleRuns(id);
      expect(run?.status).toBe(mode === "edited" ? "aborted" : "failed");
      expect(run?.readAt).toBe(mode === "unsent" ? now : undefined);
      const receipt = toProtoSchedule(store.getSchedule(id), [run!]);
      expect(receipt.recentRuns[0]?.preRun?.transientQuiet).toBe(mode === "unsent" ? true : undefined);
      if (mode === "edited") expect(store.getSchedule(id).enabled).toBe(false);
      if (mode === "unsent") {
        expect(run?.sessionId).toBe(sessionId);
        expect(receipt.unreadRunCount).toBe(0);
        expect(store.getSchedule(id).nextRunAt).toBe(now + interval);
        const owner = store.getSchedulerRuntimeOwner()!;
        scheduler.stop();
        now += interval;
        expect(owner.leaseExpiresAt).toBeLessThanOrEqual(now);
        const successor = coordinator();
        await successor.tick();
        expect(store.getSchedulerRuntimeOwner()!.generation).toBeGreaterThan(owner.generation);
        await eventually(() => store.listScheduleRuns(id)[0]?.status === "failed" && store.listScheduleRuns(id)[0]?.firedAt === now);
        expect(store.listScheduleRuns(id)[0]?.readAt).toBeUndefined();
        expect(toProtoSchedule(store.getSchedule(id), store.listScheduleRuns(id).slice(0, 2)).unreadRunCount).toBe(1);
      }
      expect(store.listRuns({ sessionId })).toHaveLength(1);
    });

  it.each(["skipped", "aborted", "failed"] as const)("returns only a skipped precheck's restored target to archive (%s)", async status => {
    const fixture = await createFixture();
    const scheduleHookPluginIssue = vi.fn(() => ({ checkDiagnosis: "plugin-disabled" as const, checkPluginName: "sample" }));
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host, {
      hookResources: { scheduleHookPluginIssue },
      executePreRunHook: async () => ({ status, decision: status === "skipped" ? "skip" : "block",
        exitCode: status === "skipped" ? 2 : 1, durationMs: 1, stdout: "", stderr: "",
        stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: status === "aborted" })
    });
    const id = "restored-precheck";
    fixture.store.upsertSchedule(worktreeSchedule(id, { sessionMode: "persistent",
      executionSnapshot: withoutNewWorktree(worktreeSchedule(id).executionSnapshot, true) }));
    const first = await scheduler.runNowWithResult(id, "create-persistent");
    const sessionId = first.sessionId!;
    await eventually(() => fixture.store.getRun(first.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();
    expect(fixture.store.getSession(sessionId).descriptor.archived).toBe(false);
    await fixture.host.closeIfActive(sessionId);
    fixture.store.updateSession(sessionId, { archived: true }, fixture.store.getSession(sessionId).revision);
    const schedule = fixture.store.getSchedule(id);
    const execution = withoutNewWorktree(schedule.executionSnapshot);
    fixture.store.upsertSchedule(worktreeSchedule(id, { sessionMode: "bound", sessionId, expectedRevision: schedule.revision,
      executionSnapshot: { ...execution, scheduler: { ...(execution["scheduler"] as object), preRunHook: { command: "node ./private/check.mjs", filePath: "" } } } }));
    const checked = await scheduler.runNowWithResult(id, "bound-precheck");
    expect(checked.status).toBe(status);
    expect(scheduleHookPluginIssue).toHaveBeenCalledTimes(status === "failed" ? 1 : 0);
    if (status === "failed") {
      expect(fixture.store.listScheduleRuns(id).find(run => run.runId === checked.runId)?.detail)
        .toMatchObject({ preRunSourceSessionId: sessionId, preRunHook: { decision: "block", checkDiagnosis: "plugin-disabled", checkPluginName: "sample",
          precheckScript: "check.mjs", precheckCode: "exit 1", precheckFailures: 1 } });
    }
    await fixture.host.reconcileScheduledWorktrees();
    expect(fixture.store.getSession(sessionId).descriptor.archived).toBe(status === "skipped");
    expect(fixture.store.listRuns({ sessionId })).toHaveLength(1);
  });

  it("re-archives a restored bound task after a quiet agent run on its original native binding", async () => {
    const fixture = await createFixture(), scheduler = new ScheduleCoordinator(fixture.store, fixture.host), id = "restored-quiet";
    fixture.store.upsertSchedule(worktreeSchedule(id));
    const first = await scheduler.runNowWithResult(id, "create-quiet");
    const sessionId = first.sessionId!;
    await eventually(() => fixture.store.getRun(first.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();
    const schedule = fixture.store.getSchedule(id);
    fixture.store.upsertSchedule(worktreeSchedule(id, { sessionMode: "bound", sessionId, expectedRevision: schedule.revision,
      executionSnapshot: withoutNewWorktree(schedule.executionSnapshot, true) }));
    const second = await scheduler.runNowWithResult(id, "run-restored-quiet");
    expect(second.sessionId).toBe(sessionId);
    await eventually(() => fixture.store.getRun(second.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();
    expect(fixture.worktrees.restores).toEqual([sessionId]);
    expect(fixture.store.getSession(sessionId).descriptor).toMatchObject({ archived: true, worktree: { state: "preserved" } });
    expect(fixture.adapter.creationRoots).toHaveLength(1);
  });

  it("keeps an unconfirmed worktree restore on its original operation and does not repeat it", async () => {
    const fixture = await createFixture(), scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    const id = "restore-unknown";
    fixture.store.upsertSchedule(worktreeSchedule(id));
    const first = await scheduler.runNowWithResult(id, "initial-unknown");
    await eventually(() => fixture.store.getRun(first.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();
    const current = fixture.store.getSchedule(id);
    fixture.store.upsertSchedule(worktreeSchedule(id, { sessionMode: "bound", sessionId: first.sessionId, expectedRevision: current.revision,
      executionSnapshot: withoutNewWorktree(current.executionSnapshot) }));
    const restore = vi.spyOn(fixture.worktrees, "restore").mockRejectedValueOnce(new Error("restore result unknown"));
    await expect(scheduler.runNowWithResult(id, "same-restore")).rejects.toThrow("restore result unknown");
    await expect(scheduler.runNowWithResult(id, "same-restore")).rejects.toThrow();
    expect(restore).toHaveBeenCalledOnce();
    expect(fixture.store.getSession(first.sessionId!).descriptor.archived).toBe(true);
    expect(fixture.store.getOperation("manual-schedule-same-restore-restore").status).toBe("started");
    fixture.store.recoverStartup();
    expect(fixture.store.getOperation("manual-schedule-same-restore-restore")).toMatchObject({
      status: "failed", error: { code: "EFFECT_OUTCOME_UNKNOWN" }
    });
    await expect(scheduler.runNowWithResult(id, "same-restore")).rejects.toThrow();
    expect(restore).toHaveBeenCalledOnce();
    expect(fixture.store.listRuns({ sessionId: first.sessionId! })).toHaveLength(1);
    expect(fixture.adapter.creationRoots).toHaveLength(1);
  });

  it.each(["renew", "before", "singleton", "occurrence", "singleton-expired", "occurrence-expired", "after", "admission"] as const)(
    "fences the original bound restore and its dispatch transaction at %s", async boundary => {
      const { store, host, adapter, worktrees } = await createFixture();
      let now = Date.now();
      const scheduler = new ScheduleCoordinator(store, host, { now: () => now, schedulerInstanceId: "restore-owner" });
      const id = "restore-lease", operationId = "manual-schedule-original";
      store.upsertSchedule(worktreeSchedule(id));
      const first = await scheduler.runNowWithResult(id, "initial");
      await eventually(() => store.getRun(first.runId).descriptor.state === "completed");
      await host.reconcileScheduledWorktrees();
      const sessionId = first.sessionId!, schedule = store.getSchedule(id);
      store.upsertSchedule(worktreeSchedule(id, { sessionMode: "bound", sessionId, expectedRevision: schedule.revision,
        executionSnapshot: withoutNewWorktree(schedule.executionSnapshot) }));
      const owner = store.getSchedulerRuntimeOwner()!;
      const takeOver = () => store.claimSchedulerRuntimeOwner({ ownerId: owner.ownerId, startedAt: now, leaseExpiresAt: now + 120_000 });
      const restoreTarget = host.restoreScheduledTarget.bind(host);
      vi.spyOn(host, "restoreScheduledTarget").mockImplementationOnce(async input => {
        if (boundary === "before") takeOver();
        const restored = await restoreTarget(input);
        if (boundary === "after") takeOver();
        return restored;
      });
      const restore = worktrees.restore.bind(worktrees);
      let recoveredRunId: string | undefined;
      vi.spyOn(worktrees, "restore").mockImplementationOnce(async taskId => {
        await restore(taskId);
        // The Session's automationOrigin is from the first fire, not the restoring one.
        const row = store.listScheduleRuntimeOccurrences({ scheduleId: id }).find(item => item.runId !== first.runId)!;
        const fence = { runId: row.runId, ownerId: row.ownerId, ownerGeneration: row.ownerGeneration };
        if (boundary === "singleton") takeOver();
        if (boundary === "occurrence") {
          store.markScheduleRuntimeOccurrenceStalled({ ...fence, expectedLastProgressAt: row.lastProgressAt, stalledAt: now, leaseExpiresAt: now + 60_000 });
          const claimed = store.claimStalledScheduleRuntimeOccurrence({ runId: row.runId, expectedOwnerId: row.ownerId,
            expectedOwnerGeneration: row.ownerGeneration, expectedLastProgressAt: row.lastProgressAt, recoveryOwnerId: row.ownerId,
            recoveryGenerationFloor: owner.generation, claimedAt: now, leaseExpiresAt: now + 60_000 });
          expect(claimed?.ownerGeneration).toBe(row.ownerGeneration + 1);
          recoveredRunId = row.runId;
        }
        if (boundary === "renew" || boundary === "singleton-expired" || boundary === "occurrence-expired") {
          const touch = { heartbeatAt: now + 1, leaseExpiresAt: now + 120_000 };
          if (boundary !== "singleton-expired") expect(store.touchSchedulerRuntimeOwner({ ...touch, ownerId: owner.ownerId, generation: owner.generation })).toBe(true);
          if (boundary !== "occurrence-expired") expect(store.touchScheduleRuntimeOccurrence({ ...touch, ...fence })).toBeDefined();
          now = Math.max(owner.leaseExpiresAt, row.leaseExpiresAt);
        }
      });
      const createRun = vi.spyOn(store, "createRun"), enqueueItem = vi.spyOn(store, "enqueueQueueItem");
      const enqueue = host.enqueueScheduledInput.bind(host);
      let dispatchAtCheck: string | undefined;
      const admission = vi.spyOn(host, "enqueueScheduledInput").mockImplementationOnce(input => {
        if (boundary !== "admission") return enqueue(input);
        takeOver();
        return enqueue({ ...input, assertOccurrenceCurrent: () => {
          dispatchAtCheck = store.findOperation(operationId)?.status;
          input.assertOccurrenceCurrent?.();
        } });
      });
      const pending = scheduler.runNowWithResult(id, "original");
      if (boundary === "renew") {
        await expect(pending).resolves.toMatchObject({ sessionId, status: "queued" });
        expect(createRun).toHaveBeenCalledOnce();
        expect(enqueueItem).toHaveBeenCalledOnce();
        await eventually(() => store.getRun(createRun.mock.calls[0]![0].id).descriptor.state === "completed");
      } else {
        await expect(pending).rejects.toThrow(/occurrence authority/u);
        expect(createRun).not.toHaveBeenCalled();
        expect(enqueueItem).not.toHaveBeenCalled();
        expect(store.listRuns({ sessionId }).map(item => item.descriptor.id)).toEqual([first.runId]);
        if (boundary === "admission") expect(dispatchAtCheck).toBe("started");
        else expect(admission).not.toHaveBeenCalled();
        if (boundary === "occurrence") expect(store.getScheduleRuntimeOccurrence(recoveredRunId!).phase).toBe("recovering");
      }
      const committed = boundary === "after" || boundary === "admission" || boundary === "renew";
      expect(store.findOperation(operationId + "-restore")?.status).toBe(boundary === "before" ? undefined : committed ? "completed" : "started");
      expect(store.getSession(sessionId).descriptor.archived).toBe(!committed);
      expect(worktrees.restores).toEqual(boundary === "before" ? [] : [sessionId]);
      expect(adapter.creationRoots).toHaveLength(1);
    });

  it.each(["current", "superseded"] as const)("checks bound restore authority inside the overlap skip transaction (%s)", async mode => {
    const { store, host, adapter, worktrees } = await createFixture();
    const scheduler = new ScheduleCoordinator(store, host);
    cleanups.push(() => scheduler.stop());
    const id = "restore-overlap", operationId = "manual-schedule-overlap";
    store.upsertSchedule(worktreeSchedule(id));
    const first = await scheduler.runNowWithResult(id, "initial-overlap");
    await eventually(() => store.getRun(first.runId).descriptor.state === "completed");
    await host.reconcileScheduledWorktrees();
    const sessionId = first.sessionId!, schedule = store.getSchedule(id);
    const bound = store.upsertSchedule(worktreeSchedule(id, { sessionMode: "bound", sessionId, overlapPolicy: "skip",
      expectedRevision: schedule.revision, executionSnapshot: withoutNewWorktree(schedule.executionSnapshot) }));
    const historyCount = store.countScheduleRuns(id);
    const send = vi.spyOn(adapter, "send"), create = vi.spyOn(store, "createRun"), enqueue = vi.spyOn(store, "enqueueQueueItem");
    let busyRun!: ReturnType<OperationalStore["getRun"]>, busyItem!: ReturnType<OperationalStore["getQueueItem"]>;
    const restore = host.restoreScheduledTarget.bind(host);
    vi.spyOn(host, "restoreScheduledTarget").mockImplementationOnce(async input => {
      const restored = await restore(input);
      // A separate input wins the task after the archive lock is released, without editing the Schedule.
      const busy = host.enqueueServiceInput({ sessionId, operationId: "busy-input", source: "system", prompt: bound.prompt, deferDispatch: true }).value;
      busyRun = store.getRun(busy.runId);
      busyItem = store.getQueueItem(busy.queueItemId);
      return restored;
    });
    let checkedAt: string | undefined;
    const skip = host.skipScheduledOccurrence.bind(host);
    vi.spyOn(host, "skipScheduledOccurrence").mockImplementationOnce(input => {
      if (mode === "superseded") {
        const owner = store.getSchedulerRuntimeOwner()!, now = Date.now();
        store.claimSchedulerRuntimeOwner({ ownerId: owner.ownerId, startedAt: now, leaseExpiresAt: now + 60_000 });
      }
      return skip({ ...input, assertOccurrenceCurrent: () => {
        checkedAt = store.findOperation(operationId)?.status;
        input.assertOccurrenceCurrent?.();
      } });
    });
    const pending = scheduler.runNowWithResult(id, "overlap");
    if (mode === "current") {
      const skipped = await pending;
      expect(skipped).toMatchObject({ sessionId, status: "skipped" });
      expect(store.getRun(skipped.runId).descriptor).toMatchObject({ source: "schedule", state: "aborted" });
      expect(store.findScheduleRunByRunId(skipped.runId)).toMatchObject({ status: "skipped", detail: { reason: "task is busy; overlap policy is skip" } });
      expect(store.countScheduleRuns(id)).toBe(historyCount + 1);
      expect(store.getSchedule(id).revision).toBeGreaterThan(bound.revision);
    } else {
      await expect(pending).rejects.toThrow(/occurrence authority/u);
      expect(store.countScheduleRuns(id)).toBe(historyCount);
      expect(store.getSchedule(id).revision).toBe(bound.revision);
    }
    expect(checkedAt).toBe("started");
    expect(store.getOperation(operationId)).toMatchObject({ kind: "schedule_skip", status: mode === "current" ? "completed" : "failed" });
    expect(create.mock.calls.map(([run]) => run.source)).toEqual(mode === "current" ? ["system", "schedule"] : ["system"]);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(store.getRun(busyRun.descriptor.id)).toEqual(busyRun);
    expect(store.getQueueItem(busyItem.id)).toEqual(busyItem);
    expect(store.getOperation(operationId + "-restore").status).toBe("completed");
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false, worktree: { state: "active" } });
    expect(worktrees.restores).toEqual([sessionId]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["accepted", "backend_accepted"] as const)(
    "drops the old scheduler's local slot without cancelling a restored Run adopted at %s", async state => {
      const { store, host, adapter, worktrees } = await createFixture();
      let oldNow: number | undefined;
      const before = new ScheduleCoordinator(store, host, { schedulerInstanceId: "before-adoption", now: () => oldNow ?? Date.now() });
      cleanups.push(() => before.stop());
      const id = "adopt-restored";
      store.upsertSchedule(worktreeSchedule(id));
      const first = await before.runNowWithResult(id, "first");
      await eventually(() => store.getRun(first.runId).descriptor.state === "completed");
      await host.reconcileScheduledWorktrees();
      const sessionId = first.sessionId!, schedule = store.getSchedule(id);
      store.upsertSchedule(worktreeSchedule(id, { sessionMode: "bound", sessionId, expectedRevision: schedule.revision,
        executionSnapshot: withoutNewWorktree(schedule.executionSnapshot) }));
      const send = vi.spyOn(adapter, "send");
      if (state === "accepted") store.setQueuePaused({ sessionId, paused: true, traceId: "hold-adoption" });
      else send.mockResolvedValueOnce(undefined);
      const { runId } = await before.runNowWithResult(id, "adopt-original");
      await eventually(() => store.findQueueItemByRunId(sessionId, runId)?.state === state);
      const item = store.findQueueItemByRunId(sessionId, runId)!;
      const original = store.getScheduleRuntimeOccurrence(runId);
      const cancel = vi.spyOn(store, "cancelQueueItem"), abort = vi.spyOn(host, "abort");

      // One file-backed Store, two coordinators. Construction adopts the durable
      // queue or observes the active Run before the old coordinator's next pulse.
      const after = new ScheduleCoordinator(store, host, { schedulerInstanceId: "after-adoption" });
      cleanups.push(() => after.stop());
      const adopted = store.getScheduleRuntimeOccurrence(runId);
      expect(adopted.ownerId).toBe("after-adoption");
      expect(adopted.ownerGeneration).toBeGreaterThan(original.ownerGeneration);
      const heartbeat = vi.spyOn(store, "touchSchedulerRuntimeOwner");
      const drain = vi.spyOn(host, "requestQueueDrain");
      before.start();
      expect(heartbeat).toHaveReturnedWith(false);
      expect(cancel).not.toHaveBeenCalled();
      expect(abort).not.toHaveBeenCalled();
      expect(drain).not.toHaveBeenCalled();
      expect(before.runtimeSnapshot().inFlight).toBe(0);
      expect(after.runtimeSnapshot().inFlightRuns.map(run => run.runId)).toEqual([runId]);
      expect(store.getScheduleRuntimeOccurrence(runId)).toEqual(adopted);
      if (state === "accepted") {
        // Even a subsequent direct scan past the old scheduler's busy grace cannot expire the adopted item.
        oldNow = item.createdAt + 30 * 60_000 + 1;
        await before.tick();
        expect(cancel).not.toHaveBeenCalled();
        expect(abort).not.toHaveBeenCalled();
        expect(drain).not.toHaveBeenCalled();
        expect(store.getScheduleRuntimeOccurrence(runId)).toEqual(adopted);
      }
      expect(store.getRun(runId).descriptor.state).toBe(state === "accepted" ? "queued" : "running");
      expect(store.getQueueItem(item.id)).toMatchObject({ runId, state, operationId: "manual-schedule-adopt-original" });
      expect(store.listQueueItems({ sessionId }).filter(row => row.runId === runId)).toHaveLength(1);
      expect(store.listRuns({ sessionId })).toHaveLength(2);
      expect(store.getOperation("manual-schedule-adopt-original-restore").status).toBe("completed");
      expect(worktrees.restores).toEqual([sessionId]);
      before.stop();
      if (state === "accepted") {
        expect(send).not.toHaveBeenCalled();
        store.setQueuePaused({ sessionId, paused: false, traceId: "release-adoption" });
        await after.tick();
        expect(drain).toHaveBeenCalledWith(sessionId);
        await eventually(() => store.getRun(runId).descriptor.state === "completed");
      } else {
        await after.abortSchedule(id);
        await eventually(() => store.getRun(runId).descriptor.state === "aborted");
      }
      expect(send).toHaveBeenCalledOnce();
    });

  it.each(["current", "adopted"] as const)("checks stall abort authority again at Host control (%s)", async mode => {
    const { store, host, adapter } = await createFixture();
    let now = Date.now();
    const before = new ScheduleCoordinator(store, host, { schedulerInstanceId: "stall-owner", now: () => now, runStallMs: 100 });
    cleanups.push(() => before.stop());
    vi.spyOn(adapter, "send").mockResolvedValueOnce(undefined);
    const id = "stall-adoption";
    store.upsertSchedule(worktreeSchedule(id));
    const { runId } = await before.runNowWithResult(id, "stall-original");
    await eventually(() => store.getRun(runId).descriptor.state === "running");
    const nativeAbort = vi.spyOn(adapter, "abort");
    const abort = host.abort.bind(host);
    let control: Promise<void> | undefined;
    vi.spyOn(host, "abort").mockImplementationOnce((...args) => {
      if (mode === "adopted") {
        const after = new ScheduleCoordinator(store, host, { schedulerInstanceId: "stall-successor", now: () => now });
        cleanups.push(() => after.stop());
      }
      control = abort(...args);
      return control;
    });
    now += 101;
    before.start();
    expect(control).toBeDefined();
    if (mode === "current") {
      await control;
      expect(nativeAbort).toHaveBeenCalledOnce();
      await eventually(() => store.getRun(runId).descriptor.state === "aborted");
    } else {
      await expect(control).rejects.toThrow(/stall authority/u);
      expect(nativeAbort).not.toHaveBeenCalled();
      expect(store.getRun(runId).descriptor.state).toBe("running");
      expect(store.getScheduleRuntimeOccurrence(runId)).toMatchObject({ ownerId: "stall-successor", phase: "running" });
    }
  });

  it("does not unarchive or dispatch when the Schedule changes during worktree recovery", async () => {
    const fixture = await createFixture(), scheduler = new ScheduleCoordinator(fixture.store, fixture.host), id = "restore-revoked";
    fixture.store.upsertSchedule(worktreeSchedule(id));
    const first = await scheduler.runNowWithResult(id, "initial-revoked");
    await eventually(() => fixture.store.getRun(first.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();
    const current = fixture.store.getSchedule(id), executionSnapshot = withoutNewWorktree(current.executionSnapshot);
    fixture.store.upsertSchedule(worktreeSchedule(id, { sessionMode: "bound", sessionId: first.sessionId, expectedRevision: current.revision, executionSnapshot }));
    const restore = fixture.worktrees.restore.bind(fixture.worktrees);
    vi.spyOn(fixture.worktrees, "restore").mockImplementationOnce(async sessionId => {
      await restore(sessionId);
      fixture.store.upsertSchedule(worktreeSchedule(id, { sessionMode: "bound", sessionId, enabled: false,
        expectedRevision: fixture.store.getSchedule(id).revision, executionSnapshot }));
    });
    await expect(scheduler.runNowWithResult(id, "revoked-restore")).rejects.toThrow(/changed|cancelled/u);
    expect(fixture.store.getSession(first.sessionId!).descriptor.archived).toBe(true);
    expect(fixture.adapter.creationRoots).toHaveLength(1);
    expect(fixture.store.listRuns({ sessionId: first.sessionId! })).toHaveLength(1);
  });
  it("acquires a distinct checkout for every fresh fire and preserves the binding after safe release", async () => {
    const fixture = await createFixture();
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    fixture.store.upsertSchedule(worktreeSchedule("schedule-unique"));

    const first = await scheduler.runNowWithResult("schedule-unique", "unique-one");
    await eventually(() => fixture.store.getRun(first.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();
    const second = await scheduler.runNowWithResult("schedule-unique", "unique-two");
    await eventually(() => fixture.store.getRun(second.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();

    expect(new Set(fixture.worktrees.acquisitions.map((entry) => entry.sessionId)).size).toBe(2);
    expect(new Set(fixture.adapter.creationRoots).size).toBe(2);
    expect(fixture.worktrees.acquisitions).toEqual([
      expect.objectContaining({ sourceRef: "refs/heads/main", refreshRemote: true }),
      expect.objectContaining({ sourceRef: "refs/heads/main", refreshRemote: true })
    ]);
    expect(new Set(fixture.worktrees.releases)).toEqual(
      new Set(fixture.worktrees.acquisitions.map((entry) => entry.sessionId))
    );
    const history = fixture.store.listScheduleRuns("schedule-unique");
    expect(new Set(history.map((entry) => entry.sessionId)).size).toBe(2);
    for (const entry of history) {
      expect(fixture.store.getSession(entry.sessionId!).descriptor).toMatchObject({
        archived: true,
        worktree: { state: "preserved" }
      });
    }
    expect(ownerSettings(fixture.store)).toEqual([]);
  });

  it("retains ownership while durable queue or Run work is active, then releases at terminal", async () => {
    const adapter = new GatedSendAdapter();
    const fixture = await createFixture(adapter);
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    fixture.store.upsertSchedule(worktreeSchedule("schedule-active-owner"));

    const dispatched = await scheduler.runNowWithResult("schedule-active-owner", "active-owner");
    await adapter.entered;
    await fixture.host.reconcileScheduledWorktrees();

    expect(fixture.worktrees.releases).toEqual([]);
    expect(ownerSettings(fixture.store)).toEqual([
      expect.objectContaining({ scopeId: dispatched.sessionId })
    ]);
    expect(fixture.store.getSession(dispatched.sessionId!).descriptor.archived).toBe(false);

    adapter.release();
    await eventually(() => fixture.store.getRun(dispatched.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();
    expect(fixture.worktrees.releases).toEqual([dispatched.sessionId]);
    expect(fixture.worktrees.parked).toEqual([]);
    expect(fixture.store.getSession(dispatched.sessionId!).descriptor).toMatchObject({
      archived: true,
      worktree: { state: "preserved" }
    });
  });

  it("confirms interactive terminal cleanup before releasing a completed run worktree", async () => {
    const closeSessionTerminals = vi.fn(async (_sessionId: string) => undefined);
    const fixture = await createFixture(new CaptureCreateAdapter(), closeSessionTerminals);
    const releaseWorktree = vi.spyOn(fixture.worktrees, "archive");
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    fixture.store.upsertSchedule(worktreeSchedule("schedule-terminal-cleanup"));

    const dispatched = await scheduler.runNowWithResult("schedule-terminal-cleanup", "terminal-cleanup");
    await eventually(() => fixture.store.getRun(dispatched.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();

    expect(closeSessionTerminals).toHaveBeenCalledExactlyOnceWith(dispatched.sessionId);
    expect(releaseWorktree).toHaveBeenCalledExactlyOnceWith(dispatched.sessionId);
    expect(closeSessionTerminals.mock.invocationCallOrder[0]).toBeLessThan(releaseWorktree.mock.invocationCallOrder[0]!);
  });

  it("leaves an admitted fresh task and checkout open after an explicit schedule abort", async () => {
    const adapter = new CaptureCreateAdapter();
    // The Backend has accepted the turn and will finish only when the host sends Abort.
    vi.spyOn(adapter, "send").mockResolvedValue(undefined);
    const fixture = await createFixture(adapter);
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    fixture.store.upsertSchedule(worktreeSchedule("abort-workspace"));
    const result = await scheduler.runNowWithResult("abort-workspace", "abort-run");
    const sessionId = result.sessionId!;
    await eventually(() => fixture.store.findQueueItemByRunId(sessionId, result.runId)?.state === "backend_accepted");
    await scheduler.abortSchedule("abort-workspace");
    await eventually(() => fixture.store.getRun(result.runId).descriptor.state === "aborted");
    await fixture.host.reconcileScheduledWorktrees();
    expect(fixture.store.getSession(sessionId).descriptor).toMatchObject({ archived: false, worktree: { state: "active" } });
    expect(ownerSettings(fixture.store)).toEqual([]);
  });

  it("resumes a claimed quiet archive after restart without repeating terminal shutdown", async () => {
    const closeTerminals = vi.fn(async (_sessionId: string) => undefined);
    const fixture = await createFixture(new CaptureCreateAdapter(), closeTerminals);
    const archive = fixture.worktrees.archive.bind(fixture.worktrees);
    let available = false;
    vi.spyOn(fixture.worktrees, "archive").mockImplementation(async id => {
      if (!available) throw new Error("Workspace archive unavailable");
      await archive(id);
    });
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    fixture.store.upsertSchedule(worktreeSchedule("recover-archive"));
    const result = await scheduler.runNowWithResult("recover-archive", "quiet-restart");
    const sessionId = result.sessionId!;
    await eventually(() => fixture.store.getRun(result.runId).descriptor.state === "completed");
    await fixture.host.reconcileScheduledWorktrees();
    expect(fixture.store.findPendingSessionLifecycleCleanup(sessionId)).toMatchObject({ closeCompleted: true, worktreeCompleted: false });
    await fixture.host.dispose();
    available = true;
    const recovered = new SessionHost(fixture.store, fixture.artifacts, [new CaptureCreateAdapter()], {
      worktrees: fixture.worktrees as unknown as SessionWorktreeCoordinator, closeSessionTerminals: closeTerminals
    });
    cleanups.push(() => recovered.dispose());
    await recovered.initialize();
    expect(fixture.store.getSession(sessionId).descriptor).toMatchObject({ archived: true, worktree: { state: "preserved" } });
    expect(fixture.store.findPendingSessionLifecycleCleanup(sessionId)).toBeUndefined();
    expect(closeTerminals).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(fixture.store.listRuns({ sessionId })).toHaveLength(1);
  });

  it("compensates a failed native creation without leaving an owner marker or Session", async () => {
    const fixture = await createFixture(new FailingCreateAdapter());
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    fixture.store.upsertSchedule(worktreeSchedule("schedule-create-failure"));

    await expect(scheduler.runNowWithResult("schedule-create-failure", "create-failure"))
      .rejects.toThrow("previously failed");

    expect(fixture.worktrees.acquisitions).toHaveLength(1);
    expect(fixture.worktrees.releases).toEqual([fixture.worktrees.acquisitions[0]!.sessionId]);
    expect(fixture.worktrees.parked).toEqual(["lease-1"]);
    expect(fixture.store.listSessions({ includeArchived: true, includeDeleted: true })).toEqual([]);
    expect(ownerSettings(fixture.store)).toEqual([]);
    expect(fixture.store.listDiagnostics({ component: "create_scheduled_session" })).toEqual([
      expect.objectContaining({ message: "native creation failed" })
    ]);
  });

  it("keeps the adopted workspace open after a restart before admission", async () => {
    const fixture = await createFixture();
    fixture.store.upsertSchedule(worktreeSchedule("schedule-restart"));
    const session = await fixture.host.createScheduledSession({
      operationId: "restart-owned-session",
      targetId: "target-one",
      title: "Restart owned",
      automationOrigin: {
        scheduleId: "schedule-restart",
        scheduleName: "Restart",
        runId: "run-restart",
        scheduleRevision: fixture.store.getSchedule("schedule-restart").revision
      },
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      worktree: { sourceRef: "refs/heads/main", refreshRemote: false },
      worktreeOwner: { scheduleId: "schedule-restart", runId: "run-restart" }
    });
    const sessionId = session.value.sessionId;
    expect(fixture.store.getSession(sessionId).descriptor.automationOrigin).toEqual({
      kind: "scheduler",
      scheduleId: "schedule-restart",
      scheduleName: "Restart",
      runId: "run-restart"
    });
    expect(ownerSettings(fixture.store)).toHaveLength(1);

    await fixture.host.dispose();
    const restartedAdapter = new CaptureCreateAdapter();
    const restarted = new SessionHost(fixture.store, fixture.artifacts, [restartedAdapter], {
      worktrees: fixture.worktrees as unknown as SessionWorktreeCoordinator
    });
    cleanups.push(() => restarted.dispose());
    await restarted.initialize();

    expect(fixture.worktrees.releases).toEqual([]);
    expect(ownerSettings(fixture.store)).toEqual([]);
    expect(fixture.store.getSession(sessionId).descriptor).toMatchObject({
      archived: false,
      worktree: { state: "active" }
    });
  });

  it("fails closed before checkout for script, persistent, and bound configurations", async () => {
    const fixture = await createFixture();
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host);
    fixture.store.upsertSchedule(worktreeSchedule("schedule-bound", {
      executionSnapshot: { useWorktree: false, refreshWorktreeRemote: false }
    }));
    const boundSessionId = (await fixture.host.createScheduledSession({
      operationId: "bound-compatibility-session",
      targetId: "target-one",
      title: "Bound compatibility",
      automationOrigin: {
        scheduleId: "schedule-bound",
        scheduleName: "Bound",
        runId: "run-bound",
        scheduleRevision: fixture.store.getSchedule("schedule-bound").revision
      },
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    })).value.sessionId;
    const variants = [
      worktreeSchedule("schedule-script", {
        sessionMode: "fresh",
        executionSnapshot: {
          useWorktree: true,
          refreshWorktreeRemote: false,
          scheduler: {
            format: 1,
            silentWhenIdle: false,
            notify: { desktop: true },
            executionMode: "script",
            scriptConfig: { command: "node check.mjs", capabilities: [] }
          }
        }
      }),
      worktreeSchedule("schedule-persistent", { sessionMode: "persistent" }),
      worktreeSchedule("schedule-bound", { sessionMode: "bound", sessionId: boundSessionId })
    ] as const;
    for (const schedule of variants) fixture.store.upsertSchedule(schedule);

    for (const schedule of variants) {
      await expect(scheduler.runNowWithResult(schedule.id, schedule.id)).resolves.toMatchObject({ status: "failed" });
      expect(fixture.store.listScheduleRuns(schedule.id)).toEqual([
        expect.objectContaining({
          status: "failed",
          detail: { reason: "Isolated workspace Schedules require agent execution with a fresh task for every run." }
        })
      ]);
    }
    expect(fixture.worktrees.acquisitions).toEqual([]);
  });

  it("holds the scheduler concurrency slot across immediate fresh dispatch and soft-deletes unused 0-message fresh sessions aborted before dispatch", async () => {
    const adapter = new GatedSendAdapter();
    const fixture = await createFixture(adapter);
    const scheduler = new ScheduleCoordinator(fixture.store, fixture.host, { maxConcurrentRuns: 1 });
    await scheduler.start();
    cleanups.push(() => scheduler.stop());

    const dueAt = Date.now() - 1_000;
    fixture.store.upsertSchedule(worktreeSchedule("slot-holder", {
      kind: "one_shot",
      nextRunAt: dueAt
    }));
    await scheduler.tick();
    await adapter.entered;

    const activeRuns = fixture.store.listScheduleRuns("slot-holder");
    expect(activeRuns).toHaveLength(1);
    const activeSessionId = activeRuns[0]!.sessionId!;
    expect(fixture.store.getQueueItem(fixture.store.findQueueItemByRunId(activeSessionId, activeRuns[0]!.runId)!.id).state).not.toBe("accepted");

    adapter.release();
    await eventually(() => fixture.store.getRun(activeRuns[0]!.runId).descriptor.state === "completed");

    // Pause a fresh session's queue after creation or cancel its queued item before dispatch -> soft-deletes unused 0-message fresh session and releases worktree.
    fixture.store.upsertSchedule(worktreeSchedule("aborted-fresh"));
    const originalEnqueue = fixture.host.enqueueScheduledInput.bind(fixture.host);
    vi.spyOn(fixture.host, "enqueueScheduledInput").mockImplementationOnce((input) => {
      fixture.store.setQueuePaused({ sessionId: input.sessionId, paused: true, traceId: "hold-fresh-before-dispatch" });
      return originalEnqueue(input);
    });
    const queuedFresh = await scheduler.runNowWithResult("aborted-fresh", "cancel-before-dispatch");
    const unusedSessionId = queuedFresh.sessionId!;
    expect(fixture.store.getSession(unusedSessionId).descriptor.deletedAt).toBeUndefined();

    await scheduler.abortSchedule("aborted-fresh");
    await fixture.host.reconcileScheduledWorktrees();

    const cleaned = fixture.store.getSession(unusedSessionId).descriptor;
    expect(cleaned.deletedAt).toBeDefined();
    expect(fixture.worktrees.releases).toContain(unusedSessionId);
  });
});

async function createFixture(
  adapter: CaptureCreateAdapter = new CaptureCreateAdapter(),
  closeSessionTerminals?: (sessionId: string) => Promise<void>
) {
  const directory = mkdtempSync(join(tmpdir(), "joko-scheduler-worktree-"));
  const store = new OperationalStore(join(directory, "store.db"));
  const repository = new OperationalArtifactRepository(store);
  const artifacts = new ArtifactStore({
    rootDirectory: join(directory, "artifacts"),
    repository,
    ingestRoots: [directory]
  });
  await artifacts.initialize();
  const worktrees = new FakeSessionWorktrees(store, join(directory, "isolated"));
  const notifications = new ScheduleRunNotificationController(store);
  const host = new SessionHost(store, artifacts, [adapter], {
    worktrees: worktrees as unknown as SessionWorktreeCoordinator,
    ...(closeSessionTerminals === undefined ? {} : { closeSessionTerminals })
  });
  await host.initialize();
  await host.registerTarget({
    id: "target-one",
    backendId: adapter.id,
    displayName: "Project",
    workspaceRoot: directory,
    managed: false,
    trusted: true
  });
  cleanups.push(async () => {
    await host.dispose();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, store, artifacts, adapter, worktrees, host, notifications };
}

class FakeSessionWorktrees implements Pick<SessionWorktreeCoordinator, "activeWorkspacePath"> {
  readonly acquisitions: AcquireSessionWorktreeInput[] = [];
  readonly releases: string[] = [];
  readonly parked: string[] = [];
  readonly restores: string[] = [];
  readonly #store: OperationalStore;
  readonly #root: string;
  #sequence = 0;

  constructor(store: OperationalStore, root: string) {
    this.#store = store;
    this.#root = root;
  }

  async acquire(input: AcquireSessionWorktreeInput): Promise<SessionWorktreeBinding> {
    this.acquisitions.push(input);
    this.#sequence += 1;
    const now = Date.now();
    return {
      leaseId: `lease-${this.#sequence}`,
      workspaceId: `isolated-${input.sessionId}`,
      path: join(this.#root, `${this.#sequence}-${input.sessionId}`),
      repositoryRoot: input.target.workspaceRoot,
      branch: `joko/scheduled-${this.#sequence}`,
      sourceRef: input.sourceRef ?? "HEAD",
      sourceCommit: `${this.#sequence}`.padStart(40, "0"),
      sourceStrategy: "explicit",
      sourceRefreshed: input.refreshRemote === true,
      state: "active",
      acquiredAt: now,
      updatedAt: now
    };
  }

  activeWorkspacePath(sessionId: string, expected: SessionWorktreeBinding): string | undefined {
    const current = this.#store.findSessionWorktree(sessionId);
    return current?.state === "active" && !current.remote && !current.checkoutPending && isDeepStrictEqual(current, expected)
      ? current.path : undefined;
  }

  effectiveTarget(session: StoredSession): TargetDescriptor {
    const target = this.#store.getTarget(session.descriptor.targetId).descriptor;
    const binding = session.descriptor.worktree;
    if (binding === undefined) return target;
    if (binding.state !== "active") throw new Error("Preserved isolated workspace cannot be resumed.");
    return { ...target, workspaceRoot: binding.path };
  }

  async archive(sessionId: string): Promise<void> {
    await this.release(sessionId);
  }

  async release(sessionId: string, _binding?: SessionWorktreeBinding, options?: { readonly parkUnadoptedLeaseId?: string }): Promise<void> {
    if (options?.parkUnadoptedLeaseId) this.parked.push(options.parkUnadoptedLeaseId);
    this.releases.push(sessionId);
    const binding = this.#store.findSessionWorktree(sessionId);
    if (binding?.state === "active") this.#store.updateSessionWorktreeState(sessionId, "preserved");
  }

  async restore(sessionId: string): Promise<void> {
    this.restores.push(sessionId);
    this.#store.updateSessionWorktreeState(sessionId, "active");
  }
}

class CaptureCreateAdapter extends FakeBackendAdapter {
  readonly creationRoots: string[] = [];

  constructor() {
    super(PI_LIKE_PROFILE);
  }

  override async createSession(input: CreateNativeSessionInput, context: AdapterContext) {
    this.creationRoots.push(input.target.workspaceRoot);
    return super.createSession(input, context);
  }
}

class FailingCreateAdapter extends CaptureCreateAdapter {
  override async createSession(_input: CreateNativeSessionInput, _context: AdapterContext): Promise<never> {
    throw new Error("native creation failed");
  }
}

class GatedSendAdapter extends CaptureCreateAdapter {
  readonly entered: Promise<void>;
  readonly #markEntered: () => void;
  readonly #gate: Promise<void>;
  readonly #releaseGate: () => void;

  constructor() {
    super();
    let markEntered!: () => void;
    let releaseGate!: () => void;
    this.entered = new Promise<void>((resolve) => { markEntered = resolve; });
    this.#gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    this.#markEntered = markEntered;
    this.#releaseGate = releaseGate;
  }

  release(): void {
    this.#releaseGate();
  }

  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    this.#markEntered();
    await this.#gate;
    await super.send(input, context);
  }
}

function worktreeSchedule(
  id: string,
  patch: Partial<Parameters<OperationalStore["upsertSchedule"]>[0]> = {}
): Parameters<OperationalStore["upsertSchedule"]>[0] {
  return {
    id,
    backendId: PI_LIKE_PROFILE.id,
    targetId: "target-one",
    sessionMode: "fresh",
    name: id,
    kind: "manual",
    timezone: "UTC",
    enabled: true,
    prompt: { text: "Inspect this checkout", images: [], files: [], mentions: [], disposition: "prompt" },
    executionSnapshot: {
      permissionMode: "ask",
      planMode: false,
      useWorktree: true,
      worktreeSourceRef: "refs/heads/main",
      refreshWorktreeRemote: true,
      scheduler: {
        format: 1,
        silentWhenIdle: true,
        notify: { desktop: true },
        executionMode: "agent"
      }
    },
    overlapPolicy: "queue",
    misfirePolicy: "run_once",
    ...patch
  };
}

function ownerSettings(store: OperationalStore) {
  return store.listSettings("service")
    .filter((setting) => setting.key === SCHEDULED_WORKTREE_OWNER_SETTING_KEY);
}

function withoutNewWorktree(value: unknown, silentWhenIdle = false): Record<string, unknown> {
  const execution: Record<string, unknown> = { ...(value as Record<string, unknown>), useWorktree: false, refreshWorktreeRemote: false };
  execution["scheduler"] = { ...(execution["scheduler"] as object), silentWhenIdle };
  delete execution["worktreeSourceRef"];
  return execution;
}

async function eventually(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(predicate()).toBe(true);
}
