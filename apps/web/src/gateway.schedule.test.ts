import { create } from "@bufbuild/protobuf";
import type { Transport } from "@connectrpc/connect";
import {
  GetSchedulerRuntimeResponseSchema,
  GetSnapshotResponseSchema,
  ListSchedulesResponseSchema,
  ProjectAutomationReview_State,
  PrepareScheduleHookResponseSchema,
  TestScheduleHookResponseSchema,
  GetScheduleHookOperationResponseSchema,
  ManualRecurrenceSchema,
  OperationState,
  PermissionMode,
  ScheduleExecutionSnapshotSchema,
  ScheduleExecutionMode,
  ScheduleFireSource,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
  ScheduleRecurrenceSchema,
  ScheduleRunPhase,
  ScheduleSchema,
  ScheduleScriptCapability,
  ScheduleSessionMode,
  ScheduleSource,
  ScheduleState,
  SchedulerRuntimeSnapshotSchema,
  SnapshotSchema,
  SubmitOperationResponseSchema
} from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";

import { createOrchestratorGateway, mapSnapshot } from "./gateway.js";
import { scheduleDraft } from "./components/SchedulesPage.js";
import type { ScheduleDraft } from "./model.js";

describe("schedule gateway snapshots", () => {
  it("submits Run now with the caller's operation identity and returns its definitive rejection", async () => {
    const rejected = "Schedule has expired and cannot be triggered.";
    const submitted = vi.fn();
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") return response(method, create(GetSnapshotResponseSchema, {
          snapshot: { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } }
        }));
        if (method.localName === "submitOperation") {
          submitted(input);
          return response(method, create(SubmitOperationResponseSchema, {
            operation: { operationId: input.operationId, connectionId: input.connectionId,
              state: OperationState.FAILED, error: { message: rejected } }
          }));
        }
        throw new Error(method.localName);
      }), stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway({ id: "schedule-connection", deviceId: "device", name: "Browser",
      origin: "https://node.example", serverId: "node" }, "secret", {}, () => transport);
    await gateway.connect();

    await expect(gateway.runSchedule("schedule-1", "original-run-request")).rejects.toThrow(rejected);
    expect(submitted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      operationId: "original-run-request", connectionId: "schedule-connection",
      mutation: expect.objectContaining({ payload: { case: "triggerSchedule", value: expect.objectContaining({ scheduleId: "schedule-1" }) } })
    }));
    gateway.disconnect();
  });

  it("binds preparation, testing, and recovery to typed Schedule hook requests", async () => {
    const requests: Array<{ method: string; input: any }> = [];
    const hook = { command: "joko-node gate.mjs", filePath: "gate.mjs", timeout: { seconds: 2n } };
    const result = { status: "skipped", decision: "skip", exitCode: 2, duration: { seconds: 0n, nanos: 4_000_000 }, stdout: "idle" };
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") return response(method, create(GetSnapshotResponseSchema, { snapshot: { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } } }));
        requests.push({ method: method.localName, input });
        if (method.localName === "prepareScheduleHook") return response(method, create(PrepareScheduleHookResponseSchema, { hook, content: "process.exit(2)", test: result }));
        if (method.localName === "testScheduleHook") return response(method, create(TestScheduleHookResponseSchema, { result }));
        if (method.localName === "getScheduleHookOperation") return response(method, create(GetScheduleHookOperationResponseSchema, {
          operation: { operationId: input.operationId, state: OperationState.SUCCEEDED }, result: { case: "test", value: { result } }
        }));
        throw new Error(method.localName);
      }), stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway({ id: "hook-connection", deviceId: "device", name: "Browser", origin: "https://node.example", serverId: "node" }, "secret", {}, () => transport);
    await gateway.connect();
    const draft = { ...scheduleDraft(undefined, [], [], []), name: "Check", backendId: "backend", targetId: "target", providerId: "provider", modelId: "model", preRunHook: { command: "node old.mjs", filePath: "", timeoutMs: 2000 } };
    const prepared = await gateway.prepareScheduleHook("schedule", draft, { kind: "description", value: "Skip when idle" }, undefined, "prepare-hook-request");
    expect(prepared).toMatchObject({ content: "process.exit(2)", hook: { command: hook.command, filePath: hook.filePath, timeoutMs: 2000 }, test: { status: "skipped", durationMs: 4 } });
    expect(requests.find(request => request.method === "prepareScheduleHook")).toMatchObject({ method: "prepareScheduleHook", input: { operationId: "prepare-hook-request", context: { targetId: "target", backendId: "backend", scheduleId: "schedule", model: { providerId: "provider", modelId: "model" } }, source: { case: "description", value: "Skip when idle" } } });
    expect(await gateway.testScheduleHook("schedule", draft, undefined, "test-hook-request")).toMatchObject({ decision: "skip", stdout: "idle" });
    expect(await gateway.getScheduleHookOperation("test-hook-request")).toMatchObject({ state: "completed", test: { status: "skipped" } });
    gateway.disconnect();
  });
  it("serializes a one-shot wall clock in its IANA timezone and retains scoped directories", async () => {
    const payloads: any[] = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        if (method.localName === "submitOperation") {
          payloads.push(input.mutation?.payload);
          return response(method, create(SubmitOperationResponseSchema, {
            operation: { operationId: input.operationId, connectionId: input.connectionId, state: OperationState.SUCCEEDED }
          }));
        }
        throw new Error(`Unexpected method: ${method.localName}`);
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway({ id: "connection-schedule", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example" , serverId: "server-test" }, "secret", {}, () => transport);
    await gateway.connect();

    await gateway.saveSchedule(undefined, {
      name: "Shanghai morning",
      resultDelivery: { groupKey: "owner-selected-group-and-sender", channelKey: "" },
      backendId: "backend-one",
      targetId: "target-one",
      sessionMode: "fresh",
      sessionId: "",
      enabled: true,
      kind: "once",
      expression: "2026-08-24T09:30",
      timezone: "Asia/Shanghai",
      inputText: "Continue",
      executionMode: "agent",
      useWorktree: true,
      worktreeSourceRef: "refs/heads/feature/schedule",
      refreshWorktreeRemote: true,
      scriptCommand: "",
      scriptDispatchSessions: false,
      providerId: "provider-one",
      modelId: "model-one",
      effort: "high",
      fastMode: true,
      permissionMode: "auto",
      planMode: true,
      extraDirectoryIds: ["extra-worktree"],
      silentWhenIdle: true,
      notifyDesktop: false,
      expireAtExpression: "2026-08-25T09:30",
      overlapPolicy: "queue",
      misfirePolicy: "runOnce"
    });

    const schedule = payloads[0]?.value.schedule;
    expect(schedule.execution.extraDirectoryIds).toEqual(["extra-worktree"]);
    expect(schedule.execution).toMatchObject({
      executionMode: 1,
      useWorktree: true,
      worktreeSourceRef: "refs/heads/feature/schedule",
      refreshWorktreeRemote: true,
      silentWhenIdle: true,
      notify: { desktop: false }
    });
    expect(schedule.recurrence.kind.case).toBe("oneShot");
    expect(schedule.recurrence.kind.value.triggerAt.seconds).toBe(BigInt(Date.UTC(2026, 7, 24, 1, 30) / 1_000));

    const scriptDraft: ScheduleDraft = {
      name: "Local script",
      backendId: "backend-one",
      targetId: "target-one",
      sessionMode: "bound",
      sessionId: "session-bound",
      enabled: true,
      kind: "manual",
      expression: "",
      timezone: "UTC",
      inputText: "",
      executionMode: "script",
      useWorktree: false,
      refreshWorktreeRemote: false,
      scriptCommand: "node scripts/report.mjs",
      scriptTimeoutMs: 45_000,
      scriptDispatchSessions: true,
      scriptReadUsage: true,
      scriptReadGithub: true,
      scriptReadFeishu: true,
      providerId: "provider-must-not-dispatch",
      modelId: "model-must-not-dispatch",
      taskModelGroupId: "work",
      fastMode: true,
      permissionMode: "ask",
      planMode: true,
      extraDirectoryIds: ["extra-must-not-dispatch"],
      silentWhenIdle: true,
      notifyDesktop: true,
      expireAtExpression: "",
      overlapPolicy: "skip",
      misfirePolicy: "skip"
    };
    await gateway.saveSchedule(undefined, scriptDraft);
    expect(payloads[0]?.value.resultDelivery).toMatchObject({ groupKey: "owner-selected-group-and-sender", channelKey: "" });
    expect(payloads[0]?.value.schedule).not.toHaveProperty("resultDelivery");
    expect(payloads[1]?.value.resultDelivery).toBeUndefined();
    const scriptSchedule = payloads[1]?.value.schedule;
    expect(scriptSchedule).toMatchObject({ sessionId: "session-bound", sessionMode: 3 });
    expect(scriptSchedule.execution).toMatchObject({
      executionMode: 2,
      planMode: false,
      extraDirectoryIds: [],
      silentWhenIdle: false,
      script: {
        command: "node scripts/report.mjs",
        timeout: { seconds: 45n },
        capabilities: [1, 2, 3, 4]
      }
    });
    expect(scriptSchedule.execution.model).toBeUndefined();
    expect(scriptSchedule.execution.taskModelGroupId).toBeUndefined();
    await gateway.saveSchedule(undefined, { ...scriptDraft, executionMode: "agent", sessionMode: "fresh", sessionId: "",
      providerId: "", modelId: "", fastMode: false, inputText: "Resolve the group when this runs." });
    expect(payloads[2]?.value.schedule.execution.taskModelGroupId).toBe("work");
    expect(payloads[2]?.value.schedule.execution.model).toBeUndefined();
    await expect(gateway.saveSchedule(undefined, { ...scriptDraft, sessionMode: "persistent" })).rejects.toThrow(/fresh or bound/);
    await gateway.saveSchedule(undefined, { ...scriptDraft, sessionMode: "fresh", sessionId: "" });
    expect(payloads[3]?.value.schedule.execution.script.capabilities).toEqual([1, 2, 3]);
    gateway.disconnect();
  });

  it.each([false, true])("maps the bounded scheduler snapshot with precheck metadata present = %s", async withPrechecks => {
    const transport = {
      unary: vi.fn(async (method: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        if (method.localName === "getSchedulerRuntime") {
          return response(method, create(GetSchedulerRuntimeResponseSchema, {
            runtime: create(SchedulerRuntimeSnapshotSchema, {
              schedulerInstanceId: "scheduler-a",
              processId: 4_242,
              inFlight: 4,
              slotsInUse: 2,
              maxConcurrentRuns: 8,
              ...(withPrechecks ? { prechecksInUse: 1, maxConcurrentPrechecks: 24 } : {}),
              inFlightRuns: [
                {
                  scheduleId: "schedule-running",
                  scheduleName: "Nightly checks",
                  runId: "run-one",
                  source: ScheduleFireSource.AUTOMATIC,
                  executionMode: ScheduleExecutionMode.SCRIPT,
                  startedAt: { seconds: 1_000n, nanos: 500_000_000 },
                  slotWait: { seconds: 2n, nanos: 250_000_000 },
                  phase: withPrechecks ? ScheduleRunPhase.CLAIMING : ScheduleRunPhase.RUNNING,
                  ...(withPrechecks ? { inPrecheck: true } : {}),
                  lastProgressAt: { seconds: 1_003n, nanos: 0 }
                },
                {
                  scheduleId: "schedule-queued",
                  source: ScheduleFireSource.RUN_NOW,
                  executionMode: ScheduleExecutionMode.AGENT,
                  startedAt: { seconds: 1_004n, nanos: 0 },
                  phase: ScheduleRunPhase.QUEUED,
                  lastProgressAt: { seconds: 1_005n, nanos: 0 }
                },
                {
                  scheduleId: "schedule-stalled",
                  source: ScheduleFireSource.AUTOMATIC,
                  executionMode: ScheduleExecutionMode.AGENT,
                  startedAt: { seconds: 1_006n, nanos: 0 },
                  phase: ScheduleRunPhase.STALLED,
                  lastProgressAt: { seconds: 1_007n, nanos: 0 }
                },
                {
                  scheduleId: "schedule-recovering",
                  source: ScheduleFireSource.AUTOMATIC,
                  executionMode: ScheduleExecutionMode.AGENT,
                  startedAt: { seconds: 1_008n, nanos: 0 },
                  phase: ScheduleRunPhase.RECOVERING,
                  lastProgressAt: { seconds: 1_009n, nanos: 0 }
                }
              ],
              waitingTasks: [{
                scheduleId: "schedule-waiting",
                scheduleName: "Capacity wait",
                ...(withPrechecks ? { waitingForPrecheck: true } : {}),
                waitingSince: { seconds: 1_006n, nanos: 0 }
              }]
            })
          }));
        }
        throw new Error(`Unexpected method: ${method.localName}`);
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway({ id: "connection-runtime", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example" , serverId: "server-test" }, "secret", {}, () => transport);
    await gateway.connect();

    await expect(gateway.getSchedulerRuntime()).resolves.toEqual({
      instanceId: "scheduler-a",
      processId: 4_242,
      inFlight: 4,
      slotsInUse: 2,
      maxConcurrentRuns: 8,
      ...(withPrechecks ? { prechecksInUse: 1, maxConcurrentPrechecks: 24 } : {}),
      runs: [
        {
          scheduleId: "schedule-running",
          scheduleName: "Nightly checks",
          runId: "run-one",
          source: "automatic",
          executionMode: "script",
          startedAt: 1_000_500,
          slotWaitMs: 2_250,
          phase: withPrechecks ? "precheck" : "running",
          lastProgressAt: 1_003_000
        },
        {
          scheduleId: "schedule-queued",
          source: "runNow",
          executionMode: "agent",
          startedAt: 1_004_000,
          phase: "queued",
          lastProgressAt: 1_005_000
        },
        {
          scheduleId: "schedule-stalled",
          source: "automatic",
          executionMode: "agent",
          startedAt: 1_006_000,
          phase: "stalled",
          lastProgressAt: 1_007_000
        },
        {
          scheduleId: "schedule-recovering",
          source: "automatic",
          executionMode: "agent",
          startedAt: 1_008_000,
          phase: "recovering",
          lastProgressAt: 1_009_000
        }
      ],
      waiting: [{ scheduleId: "schedule-waiting", scheduleName: "Capacity wait", waitingSince: 1_006_000,
        ...(withPrechecks ? { waitingForPrecheck: true } : {}) }]
    });
    gateway.disconnect();
  });

  it("maps isolated workspace fields from the authoritative Schedule snapshot", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      schedules: [create(ScheduleSchema, {
        scheduleId: "schedule-isolated",
        displayName: "Isolated review",
        source: ScheduleSource.PROJECT,
        projectConfigId: "release-review",
        projectConfigPath: ".joko/automations/schedules.json",
        state: ScheduleState.ENABLED,
        backendId: "backend-one",
        targetId: "target-one",
        sessionMode: ScheduleSessionMode.FRESH,
        recurrence: create(ScheduleRecurrenceSchema, {
          kind: { case: "manual", value: create(ManualRecurrenceSchema, {}) }
        }),
        timeZone: "UTC",
        execution: create(ScheduleExecutionSnapshotSchema, {
          executionMode: ScheduleExecutionMode.AGENT,
          permissionMode: PermissionMode.ASK,
          useWorktree: true,
          worktreeSourceRef: "refs/heads/release",
          refreshWorktreeRemote: true
        }),
        overlapPolicy: ScheduleOverlapPolicy.QUEUE,
        misfirePolicy: ScheduleMisfirePolicy.RUN_ONCE
      })]
    }));

    expect(snapshot.schedules).toEqual([
      expect.objectContaining({
        id: "schedule-isolated",
        source: "project",
        projectConfigId: "release-review",
        projectConfigPath: ".joko/automations/schedules.json",
        sessionMode: "fresh",
        executionMode: "agent",
        useWorktree: true,
        worktreeSourceRef: "refs/heads/release",
        refreshWorktreeRemote: true
      })
    ]);
  });

  it("submits project automation reconcile, promote, clone, and demote mutations", async () => {
    const payloads: any[] = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "listSchedules") {
          expect(input).toMatchObject({ targetId: "target-one", includeProjectAutomationReview: true });
          return response(method, create(ListSchedulesResponseSchema, { projectAutomationReview: {
            targetId: "target-one", configHash: "hash", reviewToken: "review", state: ProjectAutomationReview_State.PENDING,
            entries: [{ configId: "job", added: true, schedule: { targetId: "target-one", displayName: "Nightly" } }]
          } }));
        }
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        if (method.localName === "submitOperation") {
          payloads.push(input.mutation?.payload);
          return response(method, create(SubmitOperationResponseSchema, {
            operation: { operationId: input.operationId, connectionId: input.connectionId, state: OperationState.SUCCEEDED,
              result: { payload: { case: "acknowledgement", value: { accepted: true } } } }
          }));
        }
        throw new Error(`Unexpected method: ${method.localName}`);
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway({ id: "connection-project-schedule", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example", serverId: "server-test" }, "secret", {}, () => transport);
    await gateway.connect();

    await gateway.reconcileProjectAutomations("target-one");
    const preview = await gateway.reviewProjectAutomations("target-one");
    expect(preview.entries[0]?.details).toContain("Nightly");
    await expect(gateway.reconcileProjectAutomations("target-one", { preview: { ...preview, serverId: "other" }, revoke: false }))
      .rejects.toThrow("original device");
    await gateway.reconcileProjectAutomations("target-one", { preview, revoke: false });
    await gateway.promoteScheduleToProject("schedule-user");
    await gateway.cloneProjectScheduleToUser("schedule-project", "Copy of Nightly");
    await gateway.removeProjectSchedule("schedule-project", true);

    expect(payloads).toEqual([
      { case: "reconcileProjectAutomations", value: expect.objectContaining({ targetId: "target-one" }) },
      { case: "reconcileProjectAutomations", value: expect.objectContaining({ targetId: "target-one", approvedConfigHash: "hash", reviewToken: "review" }) },
      { case: "promoteScheduleToProject", value: expect.objectContaining({ scheduleId: "schedule-user" }) },
      { case: "cloneProjectScheduleToUser", value: expect.objectContaining({ scheduleId: "schedule-project", displayName: "Copy of Nightly" }) },
      { case: "removeProjectSchedule", value: expect.objectContaining({ scheduleId: "schedule-project", keepPersonalCopy: true }) }
    ]);
    gateway.disconnect();
  });

  it("round-trips settings.read, jira.read, jira.comment, and bound feishu.read script capabilities", async () => {
    const payloads: any[] = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        if (method.localName === "submitOperation") {
          payloads.push(input.mutation?.payload);
          return response(method, create(SubmitOperationResponseSchema, {
            operation: { operationId: input.operationId, connectionId: input.connectionId, state: OperationState.SUCCEEDED }
          }));
        }
        throw new Error(`Unexpected method: ${method.localName}`);
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway({ id: "connection-script-caps", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example", serverId: "server-test" }, "secret", {}, () => transport);
    await gateway.connect();

    const draft = {
      ...scheduleDraft({
        id: "sched-1",
        name: "Script caps",
        source: "user",
        backendId: "backend-one",
        targetId: "target-one",
        sessionMode: "bound",
        sessionId: "session-1",
        enabled: true,
        kind: "manual",
        expression: "",
        timezone: "UTC",
        inputText: "",
        executionMode: "script",
        script: {
          command: "node probe.mjs",
          capabilities: ["sessions.dispatch", "usage.read", "settings.read", "github.read", "jira.read", "jira.comment", "feishu.read"]
        },
        permissionMode: "ask",
        planMode: false,
        useWorktree: false,
        refreshWorktreeRemote: false,
        extraDirectoryIds: [],
        silentWhenIdle: false,
        notifyDesktop: true,
        overlapPolicy: "queue",
        misfirePolicy: "runOnce",
        revision: 1,
        generation: 1,
        unreadRunCount: 0,
        recentRuns: []
      } as any, [], [], [])
    };
    expect(draft.scriptReadSettings).toBe(true);
    expect(draft.scriptPairedProviderRead).toBe(false);
    expect(draft.scriptReadJira).toBe(true);
    expect(draft.scriptCommentJira).toBe(true);
    expect(draft.scriptReadFeishu).toBe(true);

    await gateway.saveSchedule(undefined, draft);
    expect(payloads[0]?.value?.schedule?.execution?.script?.capabilities).toEqual([
      ScheduleScriptCapability.SESSIONS_DISPATCH,
      ScheduleScriptCapability.USAGE_READ,
      ScheduleScriptCapability.SETTINGS_READ,
      ScheduleScriptCapability.GITHUB_READ,
      ScheduleScriptCapability.JIRA_READ,
      ScheduleScriptCapability.JIRA_COMMENT,
      ScheduleScriptCapability.FEISHU_READ
    ]);

    await gateway.saveSchedule(undefined, { ...draft, sessionMode: "fresh", sessionId: "" });
    expect(payloads[1]?.value?.schedule?.execution?.script?.capabilities).toEqual([
      ScheduleScriptCapability.SESSIONS_DISPATCH,
      ScheduleScriptCapability.USAGE_READ,
      ScheduleScriptCapability.SETTINGS_READ,
      ScheduleScriptCapability.GITHUB_READ,
      ScheduleScriptCapability.JIRA_READ,
      ScheduleScriptCapability.JIRA_COMMENT
    ]);
    await gateway.saveSchedule(undefined, { ...draft, scriptPairedProviderRead: true });
    expect(payloads[2]?.value?.schedule?.execution?.script?.capabilities).toContain(ScheduleScriptCapability.PAIRED_PROVIDER_READ);
    await gateway.saveSchedule(undefined, { ...draft, scriptPairedProviderRead: true, scriptReadUsage: false, scriptReadSettings: false });
    expect(payloads[3]?.value?.schedule?.execution?.script?.capabilities).not.toContain(ScheduleScriptCapability.PAIRED_PROVIDER_READ);
    gateway.disconnect();
  });
});

function response(method: any, message: unknown, stream = false): any {
  return { stream, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
}

async function* idleStream(): AsyncIterable<never> {
  await new Promise<never>(() => undefined);
}
