import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { SetSessionRuntimeMutationSchema } from "@joko/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COLLABORATION_SETTINGS } from "@joko/runtime-governance";
import { EXTENSION_TASK_OWNER_SCOPE, OperationalStore } from "@joko/store";

import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import {
  COLLABORATION_GOAL_NESTED_TOOLS,
  CollaborationToolBridgeProvider
} from "./collaboration-tool-provider.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { SessionRuntimeControlError } from "./session-host.js";
import { assertWorkerRuntimeTarget } from "./worker-runtime-target.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), "joko-set-worker-runtime-"));
  const store = new OperationalStore(join(dir, "store.db"));

  store.upsertBackend({
    id: "pi",
    displayName: "Pi",
    adapterKind: "pi",
    version: "1.0.0",
    health: "healthy",
    installationState: "installed",
    authenticationState: "authenticated",
    models: [
      {
        providerId: "anthropic",
        modelId: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        api: "anthropic-messages",
        contextWindow: 200_000,
        maxOutputTokens: 16_000,
        supportsImages: true,
        thinkingLevels: ["low", "medium", "high"],
        cost: {},
        supportsFastMode: true
      },
      {
        providerId: "openai",
        modelId: "gpt-5.4",
        displayName: "GPT-5.4",
        api: "openai-responses",
        contextWindow: 200_000,
        maxOutputTokens: 16_000,
        supportsImages: true,
        thinkingLevels: ["low", "medium", "high"],
        cost: {},
        supportsFastMode: true,
        supportsUltrafastMode: true
      }
    ],
    tools: [],
    diagnostics: [],
    capabilities: new Map(),
    instanceGeneration: 1
  });
  store.upsertBackend({
    id: "codex",
    displayName: "Codex",
    adapterKind: "codex",
    version: "1.0.0",
    health: "healthy",
    installationState: "installed",
    authenticationState: "authenticated",
    models: [
      {
        providerId: "openai",
        modelId: "gpt-5.4",
        displayName: "GPT-5.4",
        api: "openai-responses",
        contextWindow: 200_000,
        maxOutputTokens: 16_000,
        supportsImages: true,
        thinkingLevels: ["low", "medium", "high"],
        cost: {},
        supportsFastMode: true,
        supportsUltrafastMode: true
      }
    ],
    tools: [],
    diagnostics: [],
    capabilities: new Map(),
    instanceGeneration: 1
  });
  store.upsertTarget({ id: "target-pi", backendId: "pi", displayName: "Project Pi", workspaceRoot: dir, managed: false, trusted: true });
  store.upsertTarget({ id: "target-codex", backendId: "codex", displayName: "Project Codex", workspaceRoot: dir, managed: false, trusted: true });

  store.createSession({
    id: "lead-session",
    backendId: "pi",
    targetId: "target-pi",
    title: "Lead",
    pinned: false,
    archived: false,
    providerId: "anthropic",
    modelId: "claude-sonnet-4-6",
    effort: "medium",
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    createdAt: 1,
    updatedAt: 1,
    binding: { opaqueRef: "native:lead", generation: 1 }
  });

  let runtimeGeneration = 4;
  const setSessionRuntimeControl = vi.fn(async (input: {
    readonly sessionId: string;
    readonly expectedGeneration: number;
    readonly patch: {
      readonly backendId?: string;
      readonly providerId?: string | null;
      readonly modelId?: string;
      readonly effort?: string;
      readonly fastMode?: boolean | "ultrafast";
    };
  }) => {
    if (input.expectedGeneration !== runtimeGeneration) {
      throw new SessionRuntimeControlError("CONFLICT", "Runtime generation mismatch.");
    }
    runtimeGeneration += 1;
    if (input.patch.backendId && input.patch.backendId !== "pi") {
      return {
        status: "deferred" as const,
        effectiveBoundary: "next_send" as const,
        generation: runtimeGeneration,
        effective: {
          backendId: "pi",
          providerId: "anthropic",
          modelId: "claude-sonnet-4-6",
          effort: "low",
          fastMode: false
        },
        pending: {
          generation: runtimeGeneration,
          source: "agent" as const,
          profile: {
            backendId: input.patch.backendId,
            providerId: input.patch.providerId ?? "openai",
            modelId: input.patch.modelId ?? "gpt-5.4",
            ...(input.patch.effort === undefined ? {} : { effort: input.patch.effort }),
            fastMode: input.patch.fastMode ?? false
          }
        }
      };
    }
    const current = store.getSession(input.sessionId).descriptor;
    const nextProvider = input.patch.providerId === null ? "openai" : (input.patch.providerId ?? current.providerId ?? "anthropic");
    const nextModel = input.patch.modelId ?? current.modelId ?? "claude-sonnet-4-6";
    const nextEffort = input.patch.effort ?? current.effort;
    const nextFast = input.patch.fastMode ?? current.fastMode;
    store.updateSession(input.sessionId, {
      providerId: nextProvider,
      modelId: nextModel,
      ...(nextEffort === undefined ? {} : { effort: nextEffort }),
      fastMode: nextFast
    });
    return {
      status: "applied" as const,
      generation: runtimeGeneration,
      effective: {
        backendId: current.backendId,
        providerId: nextProvider,
        modelId: nextModel,
        ...(nextEffort === undefined ? {} : { effort: nextEffort }),
        fastMode: nextFast
      }
    };
  });

  const selectWorkerTaskModelGroup = vi.fn(async (input: {
    readonly sessionId: string;
    readonly groupId: string;
    readonly expectedGeneration: number;
    readonly effort?: string;
    readonly fastMode?: boolean | "ultrafast";
  }) => {
    runtimeGeneration += 1;
    return {
      status: "applied" as const,
      generation: runtimeGeneration,
      effective: {
        backendId: "pi",
        providerId: "openai",
        modelId: "gpt-5.4",
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        fastMode: input.fastMode ?? false
      }
    };
  });

  const getSessionRuntimeControl = vi.fn((sessionId: string) => {
    const { backendId, providerId, modelId, effort, fastMode } = store.getSession(sessionId).descriptor;
    return { generation: runtimeGeneration, effective: { backendId, providerId, modelId, effort, fastMode } };
  });

  const createServiceSession = vi.fn(async (input: {
    readonly targetId: string;
    readonly title: string;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly effort?: string;
    readonly fastMode: boolean | "ultrafast";
    readonly permissionMode: "ask" | "acceptEdits" | "auto" | "bypassPermissions";
    readonly planMode: boolean;
  }) => {
    const id = "worker-session";
    store.createSession({
      id,
      backendId: "pi",
      targetId: input.targetId,
      title: input.title,
      pinned: false,
      archived: false,
      ...(input.providerId === undefined ? {} : { providerId: input.providerId }),
      ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      fastMode: input.fastMode,
      permissionMode: input.permissionMode,
      planMode: input.planMode,
      createdAt: 2,
      updatedAt: 2,
      binding: { opaqueRef: "native:worker", generation: 1 }
    });
    return { value: { sessionId: id, generation: 1 } };
  });

  const manager = new CollaborationGoalManager({
    store,
    sessionHost: {
      createServiceSession: createServiceSession as never,
      enqueueServiceInput: vi.fn(),
      resume: vi.fn(),
      abort: vi.fn(),
      closeIfActive: vi.fn(),
      isSessionActive: () => false,
      getSessionRuntimeControl: getSessionRuntimeControl as never,
      setSessionRuntimeControl: setSessionRuntimeControl as never,
      selectWorkerTaskModelGroup: selectWorkerTaskModelGroup as never
    },
    readSettings: () => DEFAULT_COLLABORATION_SETTINGS
  });
  await manager.initialize();
  cleanups.push(async () => {
    await manager.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const goalTree = manager.createGoal({
    operationId: "op-goal-1",
    leadSessionId: "lead-session",
    expectedSessionGeneration: 1,
    title: "Ship parity",
    objective: "Verify runtime switching"
  });
  const createdWorker = await manager.createWorker({
    operationId: "op-worker-1",
    goalId: goalTree.goal.id,
    callerLeadSessionId: "lead-session",
    expectedGoalRevision: goalTree.goal.revision,
    label: "Reviewer",
    role: "reviewer",
    assignment: "",
    route: {
      targetId: "target-pi",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      effort: "low",
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    }
  });
  const worker = createdWorker.worker;
  const provider = new CollaborationToolBridgeProvider({ store, manager });

  let seq = 0;
  const makeCtx = (sessionId: string): BridgeToolCallContext => {
    const session = store.getSession(sessionId).descriptor;
    const seed = `s${++seq}`;
    return {
      sessionId,
      targetId: session.targetId,
      generation: session.binding.generation,
      providerGeneration: 1,
      requestIdentity: seed.padEnd(64, "a"),
      effectIdentity: seed.padEnd(64, "b"),
      requestBodyHash: `sha256:${seed.padEnd(64, "c")}`
    };
  };

  const callTool = (sessionId: string, toolName: string, input: Record<string, unknown>) =>
    provider.callTool("call_tool", { name: toolName, args: input }, undefined, makeCtx(sessionId));

  return { store, goal: goalTree.goal, worker, manager, provider, makeCtx, callTool, setSessionRuntimeControl, selectWorkerTaskModelGroup };
}

it("revalidates the original team and Worker under the runtime lock without fencing ordinary task changes", async () => {
  const f = await createFixture();
  const goal = f.store.getCollaborationGoal(f.goal.id), worker = f.store.getCollaborationWorker(f.worker.id);
  const change = create(SetSessionRuntimeMutationSchema, {
    sessionId: worker.sessionId!, expectedRuntimeGeneration: 4n, backendId: "pi", modelId: "gpt-5.4",
    workerTarget: { goalId: goal.id, leadSessionId: goal.leadSessionId, expectedGoalRevision: { value: goal.revision },
      workerId: worker.id, expectedWorkerRevision: { value: worker.revision }, expectedSessionGeneration: BigInt(worker.sessionGeneration!) }
  });
  const target = change.workerTarget!;
  const group = create(SetSessionRuntimeMutationSchema, {
    sessionId: change.sessionId, expectedRuntimeGeneration: 4n, workerTarget: target,
    taskModelGroup: { groupId: "work", expectedRevision: 7n }, taskModelGroupSessionGeneration: target.expectedSessionGeneration
  });
  expect(() => assertWorkerRuntimeTarget(f.store, group)).not.toThrow();
  for (const patch of [{ taskModelGroupSessionGeneration: target.expectedSessionGeneration + 1n },
    { backendId: "pi" }, { modelId: "text" }, { fastMode: false }, { taskModelGroup: { ...group.taskModelGroup!, hasImages: true } }]) {
    expect(() => assertWorkerRuntimeTarget(f.store, { ...group, ...patch })).toThrow(/original team/);
  }
  expect(() => assertWorkerRuntimeTarget(f.store, change)).not.toThrow();
  for (const patch of [{ leadSessionId: worker.sessionId! }, { workerId: "another" },
    { expectedGoalRevision: { ...target.expectedGoalRevision!, value: goal.revision + 1n } },
    { expectedSessionGeneration: target.expectedSessionGeneration + 1n }]) {
    expect(() => assertWorkerRuntimeTarget(f.store, { ...change, workerTarget: { ...target, ...patch } })).toThrow(/changed/);
  }
  expect(() => assertWorkerRuntimeTarget(f.store, { ...change, sessionId: goal.leadSessionId })).toThrow(/changed/);
  expect(() => assertWorkerRuntimeTarget(f.store, { ...change, workerTarget: { ...target, expectedSessionGeneration: 0n } })).toThrow(/original team/);
  f.store.setSetting("service", EXTENSION_TASK_OWNER_SCOPE, goal.leadSessionId, {
    version: 1, extensionId: "ext.demo", resourceId: "res-1", installation: "inst-1",
    operationId: "op-ext-1", fingerprint: "fp-1", sessionId: goal.leadSessionId
  });
  expect(() => assertWorkerRuntimeTarget(f.store, group)).toThrow(/approved Backend/);
  expect(() => assertWorkerRuntimeTarget(f.store, { ...change, backendId: "codex" })).toThrow(/approved Backend/);
  f.store.updateCollaborationWorkerAssignment({ workerId: worker.id, callerLeadSessionId: goal.leadSessionId,
    expectedRevision: worker.revision, assignment: "Recheck the edited task" });
  expect(() => assertWorkerRuntimeTarget(f.store, change)).toThrow(/changed/);
  expect(() => assertWorkerRuntimeTarget(f.store, create(SetSessionRuntimeMutationSchema, { sessionId: worker.sessionId! }))).not.toThrow();
});

describe("set_worker_runtime collaboration tool (D3-A3)", () => {
  it("passes persistent effort to the requested Codex Worker route without changing the running route", async () => {
    const f = await createFixture();
    const tool = COLLABORATION_GOAL_NESTED_TOOLS.find(item => item.name === "set_worker_runtime");
    expect(tool).toMatchObject({ inputSchema: { properties: { effort: { enum: expect.arrayContaining(["persistent"]) } } } });
    const result = await f.callTool("lead-session", "set_worker_runtime", {
      worker_id: f.worker.id, backend_id: "codex", model: "native", effort: "persistent", expected_generation: 4
    });
    expect(result.isError, JSON.stringify(result.structuredContent)).toBe(false);
    expect(result.structuredContent).toMatchObject({ data: {
      status: "deferred", effective_boundary: "next_send", effective: { backend_id: "pi", effort: "low" },
      pending: { profile: { backend_id: "codex", model: "native", effort: "persistent" } }
    } });
    expect(f.setSessionRuntimeControl).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "worker-session", expectedGeneration: 4, patch: expect.objectContaining({ effort: "persistent" })
    }));
  });

  it("rejects a Worker revision change while waiting for the worker lock", async () => {
    const f = await createFixture();
    const worker = f.store.getCollaborationWorker(f.worker.id);
    const pending = f.manager.setWorkerRuntime({ goalId: f.goal.id, callerLeadSessionId: f.goal.leadSessionId,
      workerRef: worker.id, patch: { effort: "high" } });
    f.store.updateCollaborationWorkerAssignment({ workerId: worker.id, callerLeadSessionId: f.goal.leadSessionId,
      expectedRevision: worker.revision, assignment: "Re-evaluate the new assignment" });
    await expect(pending).rejects.toMatchObject({ code: "WORKER_NOT_MUTABLE" });
    expect(f.setSessionRuntimeControl).not.toHaveBeenCalled();
  });

  it("exposes set_worker_runtime to leads, applies in-place model/effort/fast switches, stages cross-backend handoffs, and supports model_group", async () => {
    expect(COLLABORATION_GOAL_NESTED_TOOLS.some((tool) => tool.name === "set_worker_runtime" && tool.role === "lead")).toBe(true);
    const f = await createFixture();

    const listed = await f.provider.callTool("list_tools", {}, undefined, f.makeCtx("lead-session"));
    const listedTools = ((listed.structuredContent as { data: { tools: Array<{ name: string }> } }).data.tools).map((item) => item.name);
    expect(listedTools).toContain("set_worker_runtime");

    // In-place provider/model/effort/fast update using worker_id.
    const applied = await f.callTool("lead-session", "set_worker_runtime", {
      worker_id: f.worker.id,
      provider_id: "openai",
      model: "gpt-5.4",
      effort: "high",
      fast: "ultrafast"
    });
    expect(applied.isError, JSON.stringify(applied.structuredContent)).toBe(false);
    expect((applied.structuredContent as { data: unknown }).data).toMatchObject({
      worker_id: f.worker.id,
      session_id: "worker-session",
      status: "applied",
      effective_boundary: "immediate",
      generation: 5,
      effective: {
        backend_id: "pi",
        provider_id: "openai",
        model: "gpt-5.4",
        effort: "high",
        fast: "ultrafast"
      },
      pending: null
    });

    // projectWorker reflects live session route after runtime update.
    const projected = f.manager.projectWorker(f.store.getCollaborationWorker(f.worker.id));
    expect(projected).toMatchObject({
      providerId: "openai",
      modelId: "gpt-5.4",
      effort: "high",
      fastMode: "ultrafast"
    });

    // Cross-backend handoff using worker session_id stages for next_send.
    const staged = await f.callTool("lead-session", "set_worker_runtime", {
      worker_id: "worker-session",
      backend_id: "codex",
      model: "gpt-5.4",
      expected_generation: 5
    });
    expect(staged.isError, JSON.stringify(staged.structuredContent)).toBe(false);
    expect((staged.structuredContent as { data: unknown }).data).toMatchObject({
      worker_id: f.worker.id,
      session_id: "worker-session",
      status: "deferred",
      effective_boundary: "next_send",
      generation: 6,
      pending: {
        generation: 6,
        profile: { backend_id: "codex", model: "gpt-5.4" }
      }
    });

    // Stale expected_generation surfaces CONFLICT cleanly.
    const conflict = await f.callTool("lead-session", "set_worker_runtime", {
      worker_id: f.worker.id,
      effort: "low",
      expected_generation: 1
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.structuredContent).toMatchObject({ errorCode: "CONFLICT" });

    // model_group binds through selectWorkerTaskModelGroup.
    const grouped = await f.callTool("lead-session", "set_worker_runtime", {
      worker_id: f.worker.id,
      model_group: "fast-review",
      effort: "medium"
    });
    expect(grouped.isError, JSON.stringify(grouped.structuredContent)).toBe(false);
    expect(f.selectWorkerTaskModelGroup).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "worker-session",
      groupId: "fast-review",
      effort: "medium"
    }));
    expect((grouped.structuredContent as { data: unknown }).data).toMatchObject({
      worker_id: f.worker.id,
      model_group: "fast-review",
      status: "applied"
    });
  });

  it("rejects invalid argument combinations, worker callers, remote paired workers, and plugin plan escapes", async () => {
    const f = await createFixture();

    const empty = await f.callTool("lead-session", "set_worker_runtime", { worker_id: f.worker.id });
    expect(empty.isError).toBe(true);
    expect(empty.structuredContent).toMatchObject({ errorCode: "INVALID_ARGS" });

    const noModel = await f.callTool("lead-session", "set_worker_runtime", { worker_id: f.worker.id, backend_id: "codex" });
    expect(noModel.isError).toBe(true);
    expect(noModel.structuredContent).toMatchObject({ errorCode: "INVALID_ARGS" });

    const mixed = await f.callTool("lead-session", "set_worker_runtime", {
      worker_id: f.worker.id,
      model_group: "fast-review",
      model: "gpt-5.4"
    });
    expect(mixed.isError).toBe(true);
    expect(mixed.structuredContent).toMatchObject({ errorCode: "INVALID_ARGS" });

    const fromWorker = await f.callTool("worker-session", "set_worker_runtime", {
      worker_id: f.worker.id,
      effort: "high"
    });
    expect(fromWorker.isError).toBe(true);

    // Remote paired worker is rejected with REMOTE_WORKER_NOT_SUPPORTED.
    f.store.setSetting("service", "paired-collaboration-workers-v1", "pw-1", {
      goalId: f.goal.id,
      workerId: "pw-1",
      deviceId: "peer-1",
      deviceName: "Remote Mac",
      label: "Remote",
      role: "developer",
      sessionId: "remote-sess-1",
      state: "ready",
      revision: "1",
      createdAt: 1,
      updatedAt: 1
    });
    const remoteRes = await f.callTool("lead-session", "set_worker_runtime", {
      worker_id: "pw-1",
      effort: "high"
    });
    expect(remoteRes.isError).toBe(true);
    expect(remoteRes.structuredContent).toMatchObject({ errorCode: "REMOTE_WORKER_NOT_SUPPORTED" });

    // Extension-task controlled Lead cannot switch Worker backend or model_group outside approved plan.
    f.store.setSetting("service", EXTENSION_TASK_OWNER_SCOPE, "lead-session", {
      version: 1,
      extensionId: "ext.demo",
      resourceId: "res-1",
      installation: "inst-1",
      operationId: "op-ext-1",
      fingerprint: "fp-1",
      sessionId: "lead-session"
    });
    const escaped = await f.callTool("lead-session", "set_worker_runtime", {
      worker_id: f.worker.id,
      backend_id: "codex",
      model: "gpt-5.4"
    });
    expect(escaped.isError).toBe(true);
    expect(escaped.structuredContent).toMatchObject({ errorCode: "AuthorizationError" });
  });
});
