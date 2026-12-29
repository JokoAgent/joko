import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AdapterContext,
  PartnerLearningTurnSource,
  PartnerLearningToolAuthority,
  ApprovedSkillSeed,
  CreateNativeSessionInput,
  EventPayload,
  InteractionDecision,
  InteractionPayload,
  MentionInput,
  NativeSessionBinding,
  NativeSkillSnapshot,
  ManagedProviderRuntimePort,
  ManagedProviderRouteBinding,
  ManagedProviderSmartRoutingBinding,
  ProviderModel,
  TargetDescriptor
} from "@joko/core";
import { CAPABILITIES, modelTokenPricesAt, nativePromptAudioSuffix } from "@joko/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CodexBackendAdapter,
  codexManagedThinkingLevels,
  CODEX_MANAGED_PROVIDER_SUPPORT,
  CODEX_PROJECT_SKILL_ROOTS,
  type CodexAdapterOptions,
  type CodexMcpOpenInput,
  type CodexRemoteRuntime
} from "./adapter.js";
import type { CodexSmartRoutingPreparation } from "./smart-subagent-routing.js";
import { AppServerHost } from "./host.js";
import { CodexHostedExecution, type CodexHostedExecServerLease } from "./hosted-execution.js";
import { remoteRpcFault, RpcRemoteFault, TransportFault } from "./errors.js";
import type { JsonObject } from "./protocol.js";
import { FakeCodexAppServer } from "./testing.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("CodexBackendAdapter", () => {
  it.each(["current", "stale-owner", "changed-file", "ambiguous", "wrong-turn", "wrong-workspace", "linked-rollout"] as const)(
    "repairs an adopted local Codex thread across account slots before native resume (%s)", async scenario => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "joko-native-account-history-")));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const accounts = join(root, "accounts"), profile = join(root, "shared");
      const source = join(accounts, "subscription-a"), history = join(accounts, "subscription-b");
      await mkdir(source, { recursive: true });
      await mkdir(join(history, "sessions"), { recursive: true });
      await mkdir(join(profile, "sessions"), { recursive: true });
      let current = true;
      const setup = await createSetup(7, { profileDirectory: profile, localThreadHistory: {
        accountsDirectory: accounts, capture: () => ({
          check() { if (!current) throw new Error("owner retired"); },
          completedTurn: () => scenario === "wrong-turn" ? "older" : "latest"
        })
      } });
      const initial = context(setup.target, [], { backendInstanceGeneration: 7 });
      const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
      const active = { ...initial, binding };
      const id = binding.nativeSessionId!;
      const thread = setup.fake.threads.get(id)!;
      const file = (home: string) => join(home, "sessions", "rollout-" + id + ".jsonl");
      const contents = (cwd: string) => [
        { type: "session_meta", payload: { id, cwd } },
        { type: "event_msg", payload: { type: "task_complete", turn_id: "latest" } }
      ].map(item => JSON.stringify(item)).join("\n") + "\n";
      thread.path = file(profile);
      await writeFile(thread.path, contents(setup.target.workspaceRoot));
      await setup.adapter.getNativeHistoryProjection(active);
      const index = join(accounts, "thread-index", "locations", id + ".json");
      expect(JSON.parse(await readFile(index, "utf8"))).toEqual({ threadId: id, path: file(profile), sqliteHome: profile });
      await setup.adapter.closeSession(binding, active);
      await setup.adapter.resumeSession(binding, active);
      expect(setup.fake.transport!.requests.findLast(request => request.method === "thread/resume")?.params)
        .toMatchObject({ threadId: id, path: file(profile) });
      await setup.adapter.closeSession(binding, active);
      await setup.fake.transport!.exit();
      await setup.host.ensureStarted();
      const transport = setup.fake.transport!;
      await writeFile(index, "truncated");
      thread.path = file(history);
      await writeFile(thread.path, contents(scenario === "wrong-workspace" ? root : setup.target.workspaceRoot));
      if (scenario === "linked-rollout") await link(thread.path, join(root, "unowned.jsonl"));
      for (const home of scenario === "ambiguous" ? [source, profile] : [source]) {
        const db = new DatabaseSync(join(home, "state_5.sqlite"));
        try {
          db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
          db.prepare("INSERT INTO threads VALUES (?, ?)").run(id, file(history));
        } finally { db.close(); }
      }
      const request = transport.request.bind(transport);
      let attempted = false;
      transport.request = async (method, params, options) => {
        if (method === "thread/resume") {
          attempted = true;
          if (scenario === "stale-owner") current = false;
          if (scenario === "changed-file") await writeFile(file(history), contents(root));
        }
        return request(method, params, options);
      };
      const resume = setup.adapter.resumeSession(binding, active);
      if (scenario === "current") {
        await resume;
        expect(transport.requests.filter(item => item.method === "thread/resume").map(item => item.params))
          .toEqual([expect.objectContaining({ threadId: id, path: file(history), cwd: setup.target.workspaceRoot })]);
        expect(JSON.parse(await readFile(index, "utf8"))).toEqual({ threadId: id, path: file(history), sqliteHome: source });
      } else {
        await expect(resume).rejects.toThrow();
        expect(transport.requests.some(item => item.method === "thread/resume")).toBe(false);
        expect(attempted).toBe(scenario === "stale-owner" || scenario === "changed-file");
        if (!attempted) expect(await readFile(index, "utf8")).toBe("truncated");
      }
      expect(transport.requests.some(item => item.method === "turn/start" || item.method === "thread/start")).toBe(false);
    }
  );

  it("rechecks the shared member limit before a guest model selection", async () => {
    const budget = vi.fn(() => { throw new Error("Model paused"); });
    const guest = new CodexHostedExecution({
      execution: {
        trust: "guest", guestHome: process.cwd(), providerId: "shared", modelIds: ["selected"], assertModelBudget: budget,
        workspace: { root: process.cwd(), additionalRoots: [], platform: "linux", shell: "bash", isGitRepository: false },
        channel: { endpoint: "http://127.0.0.1:8123", bearer: "a".repeat(32) },
        source: { sessionId: "original-session", targetId: "project", generation: 1 }, assertCurrent: () => undefined
      },
      openExecServer: async () => { throw new Error("Unexpected native launch"); }
    });
    try {
      expect(() => guest.assertModel("other", "selected")).toThrow("not shared");
      expect(() => guest.assertModel("shared", "selected")).toThrow("Model paused");
      expect(budget).toHaveBeenCalledExactlyOnceWith("selected");
      expect(() => guest.assertCurrent()).not.toThrow();
    } finally { await guest.close(); }
  });

  it("waits for the original hosted execution lease acquired during close", async () => {
    const setup = await createSetup();
    let finish!: (lease: CodexHostedExecServerLease) => void;
    const openExecServer = vi.fn(() => new Promise<CodexHostedExecServerLease>(resolve => { finish = resolve; }));
    const close = vi.fn(async () => undefined);
    const owner = new CodexHostedExecution({
      execution: {
        trust: "owner", workspace: { root: setup.target.workspaceRoot, additionalRoots: [], platform: "linux", shell: "bash", isGitRepository: false },
        channel: { endpoint: "http://127.0.0.1:8123", bearer: "a".repeat(32) },
        source: { sessionId: "original-session", targetId: setup.target.id, generation: 1 }, assertCurrent: () => undefined
      },
      openExecServer
    });
    const preparing = owner.prepare(setup.host, setup.target.workspaceRoot, new AbortController().signal);
    const rejected = expect(preparing).rejects.toThrow("closed");
    await vi.waitFor(() => expect(openExecServer).toHaveBeenCalledOnce());
    let closed = false;
    const closing = owner.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    finish({ execServerUrl: "ws://127.0.0.1:9123/ws/exec-server", authBearerToken: "a".repeat(32), assertCurrent: () => undefined, close });
    await rejected;
    await closing;
    expect(close).toHaveBeenCalledOnce();
    expect(setup.fake.transport!.requests.some(request => request.method === "environment/add")).toBe(false);
  });

  it("releases the staged MCP lease when session configuration retires before dispatch", async () => {
    const release = vi.fn(async () => undefined);
    const prepare = vi.fn(async () => ({ routes: [], assertCurrent: () => undefined, release }));
    const setup = await createSetup(7, { localMcpBridge: prepare, prepareLocalMcpBridge: prepare });
    const source = context(setup.target, [], { backendInstanceGeneration: 7 });
    await expect(setup.adapter.createSession(sessionInput(setup.target), {
      ...source,
      resolveModelWorkingContext: () => {
        if (prepare.mock.calls.length > 0) throw new Error("The original configuration retired.");
        return undefined;
      }
    })).rejects.toThrow("The original configuration retired.");
    expect(prepare).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(setup.fake.transport!.requests.some(request => request.method === "thread/start")).toBe(false);
  });

  it("keeps ordered web Ask disabled until a real bounded owner permission and restores the profile after allowance", async () => {
    const setup = await createSetup(); setup.fake.reviewConfig["web_search"] = "cached";
    const policy = (effect: "ask" | "allow", generation = "1") => ({ generation, backendId: setup.adapter.id, targetId: setup.target.id, workspaceRoot: setup.target.workspaceRoot,
      rules: [{ id: "web-owner", effect, subjectKind: "network" as const, ceiling: "critical" as const, priority: 1, order: 0 }] });
    const initial = { ...context(setup.target, [], { backendInstanceGeneration: 7 }), policySnapshot: policy("ask") };
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
    expect(setup.fake.transport!.requests.find(request => request.method === "thread/start")!.params).toMatchObject({ config: { web_search: "disabled" } });
    const permission = vi.fn(async (): Promise<InteractionDecision> => ({ kind: "selected", value: "allow_once" }));
    const first = { ...initial, binding, operationId: "web-allow-one-turn", requestInteraction: permission };
    await setup.adapter.send(prompt("Read from the web"), first);
    expect(permission).toHaveBeenCalledOnce();
    expect(setup.fake.transport!.requests.findLast(request => request.method === "thread/resume")!.params).toMatchObject({ config: { web_search: "cached" } });
    const thread = setup.fake.threads.get(binding.nativeSessionId!)!, completed = thread.turns.at(-1)!;
    completed["status"] = "completed"; thread.status = { type: "idle" };
    await setup.fake.transport!.emitNotification("turn/completed", { threadId: thread.id, turn: completed });
    const deny = vi.fn(async (): Promise<InteractionDecision> => ({ kind: "selected", value: "deny_once" }));
    await setup.adapter.send(prompt("Work without searching"), { ...first, operationId: "web-deny-next-turn", requestInteraction: deny });
    expect(deny).toHaveBeenCalledOnce();
    expect(setup.fake.transport!.requests.findLast(request => request.method === "thread/resume")!.params).toMatchObject({ config: { web_search: "disabled" } });
    const next = thread.turns.at(-1)!; next["status"] = "completed"; thread.status = { type: "idle" };
    await setup.fake.transport!.emitNotification("turn/completed", { threadId: thread.id, turn: next });
    await setup.adapter.setPermissionMode("auto", { ...first, operationId: "permission-with-web-denied" });
    expect(setup.fake.transport!.requests.findLast(request => request.method === "thread/resume")!.params)
      .toMatchObject({ config: { web_search: "disabled", "features.goals": false } });
    await setup.adapter.send(prompt("Owner policy now allows searching"), { ...first, operationId: "web-policy-allowed", policySnapshot: policy("allow", "2") });
    expect(permission).toHaveBeenCalledOnce();
    expect(setup.fake.transport!.requests.findLast(request => request.method === "thread/resume")!.params).toMatchObject({ config: { web_search: "cached" } });
  });

  it("hot-fences an active native turn before interrupting a new web deny and rejects its late output", async () => {
    const setup = await createSetup(), events: EventPayload[] = [];
    const initial = context(setup.target, events, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
    const active = { ...initial, binding, operationId: "before-web-policy" };
    await setup.adapter.send(prompt("Use the web"), active);
    const thread = setup.fake.threads.get(binding.nativeSessionId!)!, turnId = String(thread.turns.at(-1)!["id"]);
    const denied = { ...active, policySnapshot: { generation: "2", backendId: setup.adapter.id, targetId: setup.target.id, workspaceRoot: setup.target.workspaceRoot,
      rules: [{ id: "deny-web", effect: "deny" as const, subjectKind: "network" as const, ceiling: "critical" as const, priority: 0, order: 0 }] } };
    await setup.adapter.setPolicySnapshot(denied);
    expect(setup.fake.transport!.requests.findLast(request => request.method === "turn/interrupt")!.params).toMatchObject({ threadId: thread.id, turnId });
    const beforeLate = events.length;
    await setup.fake.transport!.emitNotification("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: "late-web", delta: "must not be adopted" });
    expect(events).toHaveLength(beforeLate);
    expect(events).toContainEqual(expect.objectContaining({ type: "error", error: expect.objectContaining({ code: "CODEX_NATIVE_POLICY_CHANGED" }) }));
    thread.status = { type: "idle" };
    await setup.adapter.send(prompt("Continue under the new policy"), { ...denied, operationId: "after-web-policy" });
    expect(setup.fake.transport!.requests.findLast(request => request.method === "thread/resume")!.params).toMatchObject({ config: { web_search: "disabled" } });
  });

  it.each([false, true])("retires only the captured host generation when a web policy interrupt is unknown (replacement=%s)", async replacement => {
    const setup = await createSetup(), events: EventPayload[] = [];
    const initial = context(setup.target, events, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
    await setup.adapter.send(prompt("Native work"), { ...initial, binding, operationId: "web-unknown-interrupt" });
    const transport = setup.fake.transport!, request = transport.request.bind(transport), force = vi.spyOn(setup.host, "forceShutdown");
    transport.request = async (method, params, options) => {
      if (method !== "turn/interrupt") return request(method, params, options);
      if (replacement) { await transport.exit(); await setup.host.ensureStarted(); }
      throw remoteRpcFault(-32000, "interrupt unavailable", undefined);
    };
    const generation = setup.host.generation;
    await expect(setup.adapter.setPolicySnapshot({ ...initial, binding, policySnapshot: {
      generation: "2", backendId: setup.adapter.id, targetId: setup.target.id, workspaceRoot: setup.target.workspaceRoot,
      rules: [{ id: "deny-web", effect: "deny", subjectKind: "network", ceiling: "critical", priority: 0, order: 0 }]
    } })).rejects.toMatchObject({ publicError: { code: "CODEX_NATIVE_POLICY_CHANGED", stateMayHaveChanged: true } });
    expect(force).toHaveBeenCalledTimes(replacement ? 0 : 1);
    expect(setup.host.isActiveGeneration(generation)).toBe(false);
    if (replacement) expect(setup.host.isActiveGeneration(setup.host.generation)).toBe(true);
    expect(events.filter(event => event.type === "done" && event.outcome === "failed")).toHaveLength(1);
  });

  it("keeps ordinary native execution environments task-owned across start, turn, resume, and close", async () => {
    const opened: import("./native-execution.js").CodexNativeExecutionInput[] = [], closed: string[] = [];
    const setup = await createSetup(7, { nativeExecution: { openExecServer: async input => {
      opened.push(input);
      return { execServerUrl: "ws://127.0.0.1:43123/ws/exec-server", authBearerToken: "x".repeat(43), assertCurrent: () => {}, close: async () => { closed.push(input.context.sessionId); } };
    } } });
    const initial = context(setup.target, [], { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
    const other = { ...initial, sessionId: "second-native-task" };
    await setup.adapter.createSession(sessionInput(setup.target), other);
    const starts = setup.fake.transport!.requests.filter(request => request.method === "thread/start");
    const firstEnvironments = (starts[0]!.params as JsonObject)["environments"];
    expect(firstEnvironments).toMatchObject([{ cwd: setup.target.workspaceRoot, runtimeWorkspaceRoots: [setup.target.workspaceRoot] }]);
    expect((starts[1]!.params as JsonObject)["environments"]).not.toEqual(firstEnvironments);
    const turn = context(setup.target, [], { binding, backendInstanceGeneration: 7, operationId: "native-current-turn" });
    await setup.adapter.send(prompt("Work in the project"), turn);
    expect(setup.fake.transport!.requests.findLast(request => request.method === "turn/start")!.params).toMatchObject({ environments: firstEnvironments });
    expect(opened[0]!.currentContext().operationId).toBe("native-current-turn");
    const thread = setup.fake.threads.get(binding.nativeSessionId!)!, completed = thread.turns.at(-1)!;
    completed["status"] = "completed"; thread.status = { type: "idle" };
    await setup.fake.transport!.emitNotification("turn/completed", { threadId: thread.id, turn: completed });
    const transport = setup.fake.transport!, request = transport.request.bind(transport);
    transport.request = (method, params, options) => {
      if (method === "thread/resume") {
        expect(opened[0]!.currentContext().operationId).toBe("native-preparation-owner");
        expect(opened[0]!.hasActiveTurn!()).toBe(false);
      }
      return request(method, params, options);
    };
    await setup.adapter.setPermissionMode("auto", { ...turn, operationId: "native-preparation-owner" });
    transport.request = request;
    await setup.adapter.closeSession(binding, { ...initial, binding });
    expect(closed).toEqual([initial.sessionId]);
    expect(() => opened[0]!.assertCurrent()).toThrow();
    await setup.adapter.resumeSession(binding, { ...initial, binding });
    expect(opened).toHaveLength(3);
    const resumed = setup.fake.transport!.requests.findLast(request => request.method === "thread/resume")!.params as JsonObject;
    expect(resumed["environments"]).not.toEqual(firstEnvironments);
    expect(setup.fake.transport!.requests.filter(request => request.method === "environment/add")).toHaveLength(3);
  });

  it("renews an invalidated native Target lease on the next idle turn after closing its original environment", async () => {
    let revision = 1;
    const opened: import("./native-execution.js").CodexNativeExecutionInput[] = [], close = vi.fn(async () => {});
    const setup = await createSetup(7, { nativeExecution: { openExecServer: async input => {
      const original = revision; opened.push(input);
      return { execServerUrl: "ws://127.0.0.1:43123/ws/exec-server", authBearerToken: "x".repeat(43),
        assertCurrent: () => { if (original !== revision) throw new Error("Target revision changed"); }, close };
    } } });
    const initial = context(setup.target, [], { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
    const first = (setup.fake.transport!.requests.find(request => request.method === "thread/start")!.params as JsonObject)["environments"];
    revision++;
    await setup.adapter.send(prompt("Use the current Target metadata"), { ...initial, binding, operationId: "renewed-idle-turn" });
    expect(close).toHaveBeenCalledOnce(); expect(opened).toHaveLength(2);
    expect(opened[0]!.signal!.aborted).toBe(true); expect(() => opened[0]!.assertCurrent()).toThrow();
    expect(opened[1]!.currentContext().operationId).toBe("renewed-idle-turn");
    const next = setup.fake.transport!.requests.findLast(request => request.method === "turn/start")!.params as JsonObject;
    expect(next["environments"]).not.toEqual(first);
    expect(setup.fake.transport!.requests.filter(request => request.method === "environment/add")).toHaveLength(2);
  });

  it("does not renew an invalidated Target lease while its original native turn still owns work", async () => {
    let revision = 1;
    const close = vi.fn(async () => {}), openExecServer = vi.fn(async () => {
      const original = revision;
      return { execServerUrl: "ws://127.0.0.1:43123/ws/exec-server", authBearerToken: "x".repeat(43),
        assertCurrent: () => { if (original !== revision) throw new Error("Target revision changed"); }, close };
    });
    const setup = await createSetup(7, { nativeExecution: { openExecServer } });
    const initial = context(setup.target, [], { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
    await setup.adapter.send(prompt("Original accepted work"), { ...initial, binding, operationId: "original-turn" });
    revision++;
    await expect(setup.adapter.send({ ...prompt("Cannot borrow a fresh environment"), disposition: "steer" },
      { ...initial, binding, operationId: "stale-steer" })).rejects.toThrow("Target revision changed");
    expect(openExecServer).toHaveBeenCalledOnce(); expect(close).not.toHaveBeenCalled();
    expect(setup.fake.transport!.requests.filter(request => request.method === "environment/add")).toHaveLength(1);
    expect(setup.fake.transport!.requests.some(request => request.method === "turn/steer")).toBe(false);
  });

  it("fails closed before starting a native thread if its owned execution environment cannot register", async () => {
    const setup = await createSetup(7, { nativeExecution: { openExecServer: async () => { throw new Error("Execution authority unavailable"); } } });
    await expect(setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }))).rejects.toThrow("Execution authority unavailable");
    expect(setup.fake.transport!.requests.some(request => request.method === "thread/start")).toBe(false);
  });

  it("revokes a provisional executor when native thread creation rejects after environment registration", async () => {
    let opened: import("./native-execution.js").CodexNativeExecutionInput | undefined;
    const close = vi.fn(async () => {});
    const setup = await createSetup(7, { nativeExecution: { openExecServer: async input => {
      opened = input; return { execServerUrl: "ws://127.0.0.1:43123/ws/exec-server", authBearerToken: "x".repeat(43), assertCurrent: () => {}, close };
    } } });
    await setup.host.ensureStarted();
    const transport = setup.fake.transport!, request = transport.request.bind(transport);
    transport.request = (method, params, options) => method === "thread/start" ? Promise.reject(remoteRpcFault(-32000, "start denied", undefined)) : request(method, params, options);
    await expect(setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }))).rejects.toBeDefined();
    expect(close).toHaveBeenCalledOnce(); expect(opened!.signal!.aborted).toBe(true);
    expect(() => opened!.assertCurrent()).toThrow();
  });

  it("cancels a pending executor factory and joins cleanup of its late lease during backend disposal", async () => {
    let factory!: () => void, entered!: () => void, cancelled!: () => void;
    const gate = new Promise<void>(resolve => { factory = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; }), aborted = new Promise<void>(resolve => { cancelled = resolve; });
    const close = vi.fn(async () => {});
    const setup = await createSetup(7, { nativeExecution: { openExecServer: async input => {
      input.signal!.addEventListener("abort", cancelled, { once: true }); entered(); await gate;
      return { execServerUrl: "ws://127.0.0.1:43123/ws/exec-server", authBearerToken: "x".repeat(43), assertCurrent: () => {}, close };
    } } });
    const creation = setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }));
    const rejected = expect(creation).rejects.toBeDefined(); await ready;
    let disposed = false; const disposal = setup.adapter.dispose().then(() => { disposed = true; });
    await aborted; expect(disposed).toBe(false); factory(); await rejected; await disposal;
    expect(close).toHaveBeenCalledOnce();
  });

  it("retains the executor cleanup owner when closing fails and retries that same lease", async () => {
    let attempts = 0;
    const close = vi.fn(async () => { if (++attempts === 1) throw new Error("Native cleanup is unconfirmed"); });
    const setup = await createSetup(7, { nativeExecution: { openExecServer: async () => ({
      execServerUrl: "ws://127.0.0.1:43123/ws/exec-server", authBearerToken: "x".repeat(43), assertCurrent: () => {}, close
    }) } });
    await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }));
    await expect(setup.adapter.dispose()).rejects.toMatchObject({ errors: [expect.objectContaining({ message: "Native cleanup is unconfirmed" })] });
    await expect(setup.adapter.dispose()).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("retains partial factory resources even when initialization cannot return a lease", async () => {
    let attempts = 0;
    const cleanup = vi.fn(async () => { if (++attempts === 1) throw new Error("Partial forwarding cleanup is unconfirmed"); });
    const setup = await createSetup(7, { nativeExecution: { openExecServer: async input => {
      input.retainCleanup!(cleanup); throw new Error("Remote forwarding initialization failed");
    } } });
    await expect(setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 })))
      .rejects.toBeInstanceOf(AggregateError);
    expect(cleanup).toHaveBeenCalledOnce();
    await expect(setup.adapter.dispose()).resolves.toBeUndefined();
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it.each(["success", "unarchive-fails", "resume-fails-again", "other-thread", "missing-path", "busy", "cancel", "stale-host", "ambiguous"] as const)(
    "recovers only a proven archived native resume before any user turn (%s)", async outcome => {
      const setup = await createSetup(), owner = new AbortController();
      const initial = { ...context(setup.target, [], { backendInstanceGeneration: 7 }), signal: owner.signal };
      const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
      await setup.adapter.closeSession(binding, { ...initial, binding });
      const transport = setup.fake.transport!, request = transport.request.bind(transport), methods: string[] = [];
      let archived = true, resumes = 0;
      transport.request = async (method, params, options) => {
        options?.beforeDispatch?.(); methods.push(method);
        if (method === "thread/resume") {
          resumes++;
          if (archived || outcome === "resume-fails-again") {
            if (outcome === "cancel") owner.abort();
            if (outcome === "stale-host") await setup.host.forceShutdown();
            if (outcome === "ambiguous") throw new TransportFault("request_timeout", "Unknown preparation outcome", { stateMayHaveChanged: true });
            const id = outcome === "other-thread" ? "unrelated-thread" : binding.nativeSessionId!;
            throw remoteRpcFault(-32600, `session ${id} is archived. Run \`codex unarchive ${id}\` to unarchive it first.`, undefined, binding.nativeSessionId!);
          }
        }
        if (method === "thread/unarchive") {
          expect(params).toEqual({ threadId: binding.nativeSessionId });
          if (outcome === "unarchive-fails") throw new Error("Native unarchive unavailable");
          archived = false; return {};
        }
        const result = await request(method, params, options);
        if (method !== "thread/read") return result;
        const raw = result as JsonObject;
        return { ...raw, thread: { ...raw["thread"] as JsonObject,
          ...(outcome === "missing-path" ? {} : { path: `/history/${archived ? "archived_sessions" : "sessions"}/thread.jsonl` }),
          ...(outcome === "busy" ? { status: { type: "active" } } : {}) } };
      };
      const resuming = setup.adapter.resumeSession(binding, { ...initial, binding });
      if (outcome === "success") {
        await expect(resuming).resolves.toMatchObject({ binding });
        expect(transport.requests.findLast(item => item.method === "thread/resume")?.params)
          .toMatchObject({ threadId: binding.nativeSessionId, path: "/history/sessions/thread.jsonl" });
      } else await expect(resuming).rejects.toBeDefined();
      expect(resumes).toBe(outcome === "success" || outcome === "resume-fails-again" ? 2 : 1);
      expect(methods.filter(method => method === "thread/unarchive")).toHaveLength(
        ["success", "unarchive-fails", "resume-fails-again"].includes(outcome) ? 1 : 0);
      expect(methods).not.toContain("thread/start"); expect(methods).not.toContain("turn/start");
    }
  );
  it("keeps input handoff on each local thread configuration across start and resume", async () => {
    let revision = 1;
    const taskShellEnv = vi.fn((ctx: AdapterContext) => ({ JOKO_INPUT_HANDOFF_ROUTE: `private-route-${ctx.sessionId}-${revision}`,
      GIT_ASKPASS: "private-askpass", UNRELATED_HOST_SECRET: "never-forward" }));
    const setup = await createSetup(7, { taskShellEnv });
    const first = context(setup.target, [], { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), first);
    const second = { ...first, sessionId: "second-session" };
    await setup.adapter.createSession(sessionInput(setup.target), second);
    const starts = setup.fake.transport!.requests.filter(request => request.method === "thread/start");
    expect(starts[0]!.params).toMatchObject({ config: { "shell_environment_policy.set.JOKO_INPUT_HANDOFF_ROUTE": `private-route-${first.sessionId}-1`, "shell_environment_policy.set.GIT_ASKPASS": "private-askpass" } });
    expect(starts[1]!.params).toMatchObject({ config: { "shell_environment_policy.set.JOKO_INPUT_HANDOFF_ROUTE": "private-route-second-session-1" } });
    expect(JSON.stringify(starts)).not.toContain("never-forward");
    await setup.adapter.closeSession(binding, { ...first, binding }); revision = 2;
    await setup.adapter.resumeSession(binding, { ...first, binding });
    expect(setup.fake.transport!.requests.findLast(request => request.method === "thread/resume")!.params)
      .toMatchObject({ config: { "shell_environment_policy.set.JOKO_INPUT_HANDOFF_ROUTE": `private-route-${first.sessionId}-2` } });
  });
  it("does not request local input handoff for a remote thread", async () => {
    const taskShellEnv = vi.fn(() => ({ GIT_ASKPASS: "local-secret-route" }));
    const setup = await createRemoteSetup({ taskShellEnv });
    setup.remoteFake.seedThread("/srv/joko-project");
    const candidate = (await setup.adapter.listNativeSessions(setup.target))[0]!;
    await setup.adapter.createSession({ ...sessionInput(setup.target), nativeStart: { kind: "attach", nativeReference: candidate.nativeReference } }, context(setup.target, [], { backendInstanceGeneration: 7 }));
    expect(taskShellEnv).not.toHaveBeenCalled();
    expect(JSON.stringify(setup.remoteFake.transport!.requests)).not.toContain("local-secret-route");
  });
  it.each([false, true])("persists a native dispatch fence at the write queue and rejects changed history before dispatch (changed=%s)", async changed => {
    const setup = await createSetup(), events: EventPayload[] = [];
    const initial = context(setup.target, events, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
    const active = { ...initial, binding, operationId: "fenced-native-input" };
    let release!: () => void;
    const persist = vi.fn(async preparation => {
      expect(preparation.inputFingerprint).toMatch(/^[a-f0-9]{64}$/u);
      expect(preparation.nativeHistory.activeLineage).toEqual([]);
      expect(setup.fake.transport!.requests.filter(request => request.method === "turn/start")).toHaveLength(0);
      await new Promise<void>(resolve => { release = resolve; });
    });
    const sending = setup.adapter.sendWithDurableNativeDispatchFence(prompt("Fenced input"), active, persist);
    const observed = sending.catch(error => error);
    await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
    await setup.fake.transport!.emitNotification(changed ? "thread/reverted" : "thread/name/updated", {
      threadId: binding.nativeSessionId!, ...(changed ? {} : { threadName: "New metadata name" })
    });
    release();
    const result = await observed;
    if (changed) {
      expect(result).toBeInstanceOf(Error);
      expect(setup.fake.transport!.requests.filter(request => request.method === "turn/start")).toHaveLength(0);
    } else {
      expect(result).toBeUndefined();
      expect(setup.fake.transport!.requests.filter(request => request.method === "turn/start")).toHaveLength(1);
    }
  });
  it.each(["before send", "while persisting"] as const)("keeps a new empty native proof when its matching start notification arrives %s", async timing => {
    const setup = await createSetup();
    await setup.adapter.listModels();
    const transport = setup.fake.transport!, emit = transport.emitNotification.bind(transport), request = transport.request.bind(transport);
    let started: Parameters<typeof emit>[1] | undefined;
    vi.spyOn(transport, "emitNotification").mockImplementation(async (method, params) => {
      if (method === "thread/started") { started = params; return; }
      await emit(method, params);
    });
    const requests = vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      if (method === "thread/turns/list") throw new RpcRemoteFault(-32600, undefined, false, method);
      return request(method, params, options);
    });
    const initial = context(setup.target, [], { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
    expect(started).toBeDefined();
    if (timing === "before send") await emit("thread/started", started!);
    let release!: () => void;
    const persist = vi.fn(async preparation => {
      expect(preparation.nativeHistory.activeLineage).toEqual([]);
      await new Promise<void>(resolve => { release = resolve; });
    });
    const sending = setup.adapter.sendWithDurableNativeDispatchFence(prompt("First native input"), { ...initial, binding, operationId: "late-native-start" }, persist);
    const observed = sending.catch(error => error);
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
    if (timing === "while persisting") await emit("thread/started", started!);
    release();
    expect(await observed).toBeUndefined();
    expect(requests.mock.calls.filter(([method]) => method === "thread/turns/list")).toHaveLength(0);
    expect(transport.requests.filter(entry => entry.method === "turn/start")).toHaveLength(1);
  });

  it.each(["buffered mutation", "late mutation", "duplicate start", "different workspace", "nonempty start"] as const)(
    "never adopts a new empty native proof after %s", async boundary => {
      const setup = await createSetup();
      await setup.adapter.listModels();
      const transport = setup.fake.transport!, emit = transport.emitNotification.bind(transport), request = transport.request.bind(transport);
      let started: Parameters<typeof emit>[1] | undefined;
      vi.spyOn(transport, "emitNotification").mockImplementation(async (method, params) => {
        if (method === "thread/started") {
          started = params;
          if (boundary === "buffered mutation") await emit("thread/reverted", { threadId: String(((params as JsonObject)["thread"] as JsonObject)["id"]) });
          return;
        }
        await emit(method, params);
      });
      const requests = vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
        if (method === "thread/turns/list") throw new RpcRemoteFault(-32600, undefined, false, method);
        return request(method, params, options);
      });
      const initial = context(setup.target, [], { backendInstanceGeneration: 7 });
      const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
      expect(started).toBeDefined();
      const thread = (started! as JsonObject)["thread"] as JsonObject;
      if (boundary === "late mutation") await emit("thread/reverted", { threadId: binding.nativeSessionId! });
      if (boundary === "duplicate start") { await emit("thread/started", started!); await emit("thread/started", started!); }
      else await emit("thread/started", { thread: { ...thread,
        ...(boundary === "different workspace" ? { cwd: "/different-workspace" } : {}),
        ...(boundary === "nonempty start" ? { turns: [{ id: "unexpected-turn", status: "completed", items: [] }] } : {}) } });
      const persist = vi.fn(async () => undefined);
      await expect(setup.adapter.sendWithDurableNativeDispatchFence(prompt("Keep this input"),
        { ...initial, binding, operationId: "unproven-empty-native-history" }, persist)).rejects.toMatchObject({ requestMethod: "thread/turns/list" });
      expect(persist).not.toHaveBeenCalled();
      expect(requests.mock.calls.filter(([method]) => method === "thread/turns/list")).toHaveLength(1);
      expect(transport.requests.filter(entry => entry.method === "turn/start")).toHaveLength(0);
    }
  );

  it.each([[false, false], [true, false], [false, true]])("keeps native one-shot inference on an isolated exact-model protocol and original owner (cancelled=%s, images=%s)", async (cancelled, withImage) => {
    const setup = await createSetup(), owner = new AbortController(), allowed = vi.fn();
    setup.fake.modelList = setup.fake.modelList.map(model => ({ ...model, inputModalities: ["text", "image"] })); await setup.adapter.describe();
    expect(setup.adapter.nativeTextInferenceCapabilities).toEqual({ pluginOneshot: true, maxTokens: false });
    const result = setup.adapter.inferNativeText({ providerId: "openai", modelId: "gpt-test", system: "Answer exactly", user: "Question", images: withImage ? [{ data: new Uint8Array([1, 2, 3]), mimeType: "image/png" }] : [], maxTokens: 512,
      timeoutMs: 10_000, signal: owner.signal, backendInstanceGeneration: 7, assertCurrent: () => owner.signal.throwIfAborted(), assertModelAllowed: allowed });
    await vi.waitFor(() => expect(setup.fake.transport?.requests.some(request => request.method === "turn/start")).toBe(true));
    const start = setup.fake.transport!.requests.find(request => request.method === "thread/start")!.params as JsonObject;
    expect(start).toMatchObject({ model: "gpt-test", dynamicTools: [], developerInstructions: "Answer exactly" });
    expect(JSON.stringify(start)).not.toContain("max_output_tokens");
    if (cancelled) { owner.abort(); await expect(result).rejects.toThrow(); }
    else {
      const turn = setup.fake.transport!.requests.find(request => request.method === "turn/start")!.params as JsonObject;
      expect(turn["input"]).toEqual([{ type: "text", text: "Question" }, ...withImage ? [{ type: "image", url: "data:image/png;base64,AQID" }] : []]);
      await setup.fake.completeTurn(turn["threadId"] as string, "Exact answer"); await expect(result).resolves.toBe("Exact answer");
    }
    expect(allowed).toHaveBeenCalledWith("openai", "gpt-test");
    expect(setup.fake.transport!.requests.some(request => request.method === "thread/unsubscribe")).toBe(true);
  });
  it("routes a delegated turn through observable native approval and fences a review revoked before response", async () => {
    const setup = await createSetup(), events: EventPayload[] = []; let current = true, pause = false, release!: () => void;
    const review = vi.fn(async () => { if (pause) await new Promise<void>(resolve => { release = resolve; }); return { verdict: "allow" as const, authorizationRevision: "original" }; });
    const nativeToolAuthorization = { required: true, capture: () => "original", assertCurrent: () => { if (!current) throw new Error("Revoked"); }, review };
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const active = { ...context(setup.target, events, { binding, backendInstanceGeneration: 7, operationId: "delegated-action" }), nativeToolAuthorization };
    await setup.adapter.send(prompt("Do the exact task"), active);
    expect(setup.fake.transport!.requests.find(request => request.method === "turn/start")?.params).toMatchObject({ approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly" } });
    await expect(setup.fake.requestCommandApproval(binding.nativeSessionId!, "turn-1")).resolves.toMatchObject({ decision: "accept" });
    pause = true; const pending = setup.fake.requestCommandApproval(binding.nativeSessionId!, "turn-1");
    await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(2)); current = false; release();
    await expect(pending).resolves.toMatchObject({ decision: "cancel" });
  });
  it("preserves native model metadata presence and marks known capacity estimates without inventing declarations", async () => {
    const setup = await createSetup(); const original = setup.fake.modelList[0]!;
    setup.fake.modelList = [{ ...original, model: "gpt-5.4", description: "Native description", inputModalities: [], serviceTiers: [] },
      { id: "unknown-record", model: "future-model", displayName: "Future", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }], defaultReasoningEffort: "medium" }];
    const models = await setup.adapter.listModels();
    expect(models[0]).toMatchObject({ description: "Native description", defaultEffort: "medium", declaredInputModalities: [], declaredSupportsImages: false, declaredSupportsFastMode: false, contextWindowSource: "estimated", maxOutputTokensSource: "estimated", protocolMode: "matching" });
    expect(models[1]!.defaultEffort).toBeUndefined(); expect(models[1]!.declaredSupportsFastMode).toBeUndefined();
    expect(models[1]!.declaredInputModalities).toBeUndefined(); expect(models[1]!.contextWindowSource).toBeUndefined();
    expect(models).toHaveLength(2);
  });
  it("applies working context only at a safe turn through confirmed cold resume of the same thread", async () => {
    const setup = await createSetup(); let budget: number | undefined = 10_000, pct: number | undefined;
    const base = { ...context(setup.target, [], { backendInstanceGeneration: 7 }),
      resolveModelWorkingContext: () => budget, resolveModelAutoCompactionThreshold: () => pct };
    const binding = await setup.adapter.createSession(sessionInput(setup.target), base);
    const bound = { ...base, binding, operationId: "budget-first" };
    expect(setup.fake.transport!.requests.find(request => request.method === "thread/start")!.params)
      .toMatchObject({ config: { model_context_window: 10_000, model_auto_compact_token_limit: 9_000 } });
    const source = { id: bound.sessionId, backendId: setup.target.backendId, targetId: setup.target.id, binding, providerId: "openai", modelId: "gpt-test" };
    expect(setup.adapter.peekCodexContext(source, 7)).toEqual({ contextWindowTokens: 10_000, autoCompactLimitTokens: 9_000, pendingApply: false });
    expect(setup.adapter.peekCodexContext({ ...source, binding: { ...binding, generation: 2 } }, 7)).toBeUndefined();
    expect(setup.adapter.peekCodexContext({ ...source, modelId: "other" }, 7)).toBeUndefined();
    expect(setup.adapter.peekCodexContext(source, 8)).toBeUndefined();
    await setup.adapter.send(prompt("first"), bound);
    budget = 100_000_000; pct = 78;
    expect(setup.adapter.peekCodexContext(source, 7, { window: budget, threshold: pct })).toMatchObject({ autoCompactLimitTokens: 9_000, pendingApply: true });
    await expect(setup.adapter.refreshModelWorkingContext(bound)).rejects.toMatchObject({ publicError: { code: "CODEX_WORKING_CONTEXT_BUSY" } });
    await setup.adapter.send({ ...prompt("steer"), disposition: "steer" }, { ...bound, operationId: "budget-steer" });
    expect(setup.fake.transport!.requests.filter(request => request.method === "thread/resume")).toHaveLength(0);
    await setup.fake.completeTurn(binding.nativeSessionId!);
    await setup.adapter.send(prompt("second"), { ...bound, operationId: "budget-second" });
    const requests = setup.fake.transport!.requests;
    const resume = requests.findLastIndex(request => request.method === "thread/resume");
    expect(requests[resume - 1]).toMatchObject({ method: "thread/unsubscribe", params: { threadId: binding.nativeSessionId } });
    expect(requests[resume]!.params).toMatchObject({ threadId: binding.nativeSessionId, config: { model_context_window: 100_000_000, model_auto_compact_token_limit: 78_000_000 } });
    await setup.fake.completeTurn(binding.nativeSessionId!);
    pct = 61; await setup.adapter.refreshModelWorkingContext(bound);
    expect(requests.findLast(request => request.method === "thread/resume")?.params).toMatchObject({ threadId: binding.nativeSessionId,
      config: { model_context_window: 100_000_000, model_auto_compact_token_limit: 61_000_000 } });
    expect(setup.adapter.peekCodexContext(source, 7)?.autoCompactLimitTokens).toBe(61_000_000);
    pct = 95; budget = 91_113; await setup.adapter.refreshModelWorkingContext(bound);
    expect(requests.findLast(request => request.method === "thread/resume")?.params).toMatchObject({
      config: { model_context_window: 91_113, model_auto_compact_token_limit: 82_001 }
    });
    expect(setup.adapter.peekCodexContext(source, 7)).toEqual({ contextWindowTokens: 91_113, autoCompactLimitTokens: 82_001, pendingApply: false });
    budget = undefined; await setup.adapter.refreshModelWorkingContext(bound);
    expect(setup.adapter.peekCodexContext(source, 7)).toBeUndefined();
    const reset = requests.findLast(request => request.method === "thread/resume")!.params as JsonObject;
    expect((reset["config"] as JsonObject)["model_context_window"]).toBeUndefined();
    expect((reset["config"] as JsonObject)["model_auto_compact_token_limit"]).toBeUndefined();
    expect(requests.filter(request => request.method === "thread/start")).toHaveLength(1);
    expect(await setup.adapter.inspectSession(binding, bound)).toMatchObject({ binding, modelId: "gpt-test" });
  });

  it("injects custom model_catalog_json with unclamped >272K window and non-OpenAI edit guidance on non-smartRouting sessions", async () => {
    const profileDirectory = await mkdtemp(join(tmpdir(), "joko-codex-custom-profile-"));
    cleanups.push(() => rm(profileDirectory, { recursive: true, force: true }));
    await writeFile(join(profileDirectory, "config.toml"), "profile = 'work'\nmodel_catalog_json = 'missing.json'");
    await writeFile(join(profileDirectory, "work.config.toml"), "model_catalog_json = 'base.json'");
    await writeFile(join(profileDirectory, "base.json"), JSON.stringify({
      models: [{ slug: "gpt-5.4", base_instructions: "Original work profile" }]
    }));
    const setup = await createSetup(7, { profileDirectory });
    setup.fake.modelList = [...setup.fake.modelList, {
      ...setup.fake.modelList[0]!,
      id: "deepseek-v4.1-flash",
      model: "deepseek-v4.1-flash",
      displayName: "DeepSeek V4.1 Flash",
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "high", description: "" }],
      inputModalities: ["text"]
    }];
    const base = {
      ...context(setup.target, [], { backendInstanceGeneration: 7 }),
      resolveModelWorkingContext: () => 512_000,
      resolveModelAutoCompactionThreshold: () => 85
    };
    const binding = await setup.adapter.createSession({
      ...sessionInput(setup.target),
      modelId: "deepseek-v4.1-flash"
    }, base);
    const startParams = setup.fake.transport!.requests.find((request) => request.method === "thread/start")!.params as JsonObject;
    const config = startParams["config"] as JsonObject;
    expect(typeof config["model_catalog_json"]).toBe("string");
    const catalog = JSON.parse(await readFile(config["model_catalog_json"] as string, "utf8")) as {
      models: Array<Record<string, unknown> & { slug: string }>;
    };
    expect(catalog.models.find(item => item.slug === "gpt-5.4")?.["base_instructions"]).toBe("Original work profile");
    const entry = catalog.models.find((item) => item.slug === "deepseek-v4.1-flash")!;
    expect(entry).toMatchObject({
      slug: "deepseek-v4.1-flash",
      tool_mode: "code_mode_only",
      context_window: 512_000,
      max_context_window: 512_000,
      auto_compact_token_limit: 435_200
    });
    expect(entry["apply_patch_tool_type"]).toBeUndefined();
    expect(String(entry["base_instructions"])).toContain("Follow the current tool declarations for file edits.");
    expect(binding.nativeSessionId).toBeTruthy();
  });

  it("retains exact thread cleanup responsibility when working context unload is unconfirmed", async () => {
    const setup = await createSetup(); let budget = 12_000;
    const base = { ...context(setup.target, [], { backendInstanceGeneration: 7 }), resolveModelWorkingContext: () => budget };
    const binding = await setup.adapter.createSession(sessionInput(setup.target), base), bound = { ...base, binding };
    const transport = setup.fake.transport!, request = transport.request.bind(transport); let deny = true;
    transport.request = async (method, params, options) => method === "thread/unsubscribe" && deny
      ? { status: "unknown" } : request(method, params, options);
    budget = 20_000;
    await expect(setup.adapter.refreshModelWorkingContext(bound)).rejects.toBeDefined();
    expect(transport.requests.filter(entry => entry.method === "thread/resume")).toHaveLength(0);
    budget = 12_000; deny = false;
    await setup.adapter.refreshModelWorkingContext(bound);
    expect(transport.requests.findLast(entry => entry.method === "thread/resume")!.params).toMatchObject({ threadId: binding.nativeSessionId, config: { model_context_window: 12_000 } });
    await setup.adapter.send(prompt("recovered"), { ...bound, operationId: "recovered-budget" });
    expect(setup.fake.threads.size).toBe(1);
  });
  it("isolates explicit skill mounts from a refreshed ambient native catalog and fails closed on invalid paths", async () => {
    const source = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-explicit-"))); cleanups.push(() => rm(source, { recursive: true, force: true }));
    const body = "---\nname: report\ndescription: Reports\n---\nFull instructions.\n"; await writeFile(join(source, "SKILL.md"), body);
    const revision = `sha256:${createHash("sha256").update(`D\0\0F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
    const options = { resolveNativeSkills: async () => [{ sourcePath: source, resource: { id: "shared-report", name: "Report", kind: "skill" as const, source: "managed", state: "approved" as const, revision, resourceVersion: 2n }, assertCurrent: () => undefined }],
      resolveNativeSkillPolicy: () => ({ mode: "explicit" as const, assertCurrent: () => undefined }) };
    const setup = await createSetup(7, options), ambient = join(source, "ambient", "SKILL.md");
    setup.fake.reviewSkills.push({ path: ambient, name: "Ambient", enabled: true }); setup.fake.reviewConfig["skills"] = { config: [{ path: ambient, enabled: true }] };
    const ctx = context(setup.target, [], { backendInstanceGeneration: 7 }), binding = await setup.adapter.createSession(sessionInput(setup.target), ctx);
    const configuration = (setup.fake.transport!.requests.find(request => request.method === "thread/start")!.params as JsonObject)["config"] as JsonObject;
    const entries = configuration["skills.config"] as JsonObject[]; expect(entries.find(item => item["path"] === ambient)).toEqual({ path: ambient, enabled: false });
    const mounted = entries.find(item => item["enabled"] === true)!["path"] as string; expect(await readFile(mounted, "utf8")).toBe(body);
    expect(setup.fake.transport!.requests.some(request => request.method === "skills/list" && (request.params as JsonObject)["forceReload"] === true)).toBe(true);
    await setup.adapter.closeSession(binding, { ...ctx, binding });
    const invalid = await createSetup(7, options); invalid.fake.reviewSkills.push({ path: "relative/SKILL.md", name: "Invalid", enabled: true });
    await expect(invalid.adapter.createSession(sessionInput(invalid.target), context(invalid.target, [], { backendInstanceGeneration: 7 }))).rejects.toBeDefined();
    expect(invalid.fake.transport!.requests.some(request => request.method === "thread/start")).toBe(false);
  });
  it("mounts personal skill discovery per thread without reporting indexed originals as loaded", async () => {
    const source = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-personal-"))); cleanups.push(() => rm(source, { recursive: true, force: true }));
    const body = "---\nname: report\ndescription: Prepare reports\n---\nComplete instructions.\n";
    await writeFile(join(source, "SKILL.md"), body);
    const revision = `sha256:${createHash("sha256").update(`D\0\0F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
    const setup = await createSetup(7, { resolveNativeSkills: async () => [{ sourcePath: source,
      resource: { id: "personal-report", name: "Report", kind: "skill", source: "managed", state: "approved", revision, resourceVersion: 3n }, assertCurrent: () => undefined,
      personal: { slug: "report", name: "Report", description: "Long metadata ".repeat(2_000), updatedAt: "2026-10-12", frontmatterBytes: 30_000, bodyStartLine: 5 } }] });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }));
    const configuration = (setup.fake.transport!.requests.find(request => request.method === "thread/start")!.params as JsonObject)["config"] as JsonObject;
    const entries = configuration["skills.config"] as JsonObject[]; expect(entries).toHaveLength(1);
    const path = entries[0]!["path"] as string; expect(path).toContain("personal-skill-library");
    setup.fake.reviewSkills.push({ path, name: "personal-skill-library", enabled: true });
    const active = context(setup.target, [], { binding, backendInstanceGeneration: 7 }); expect(await setup.adapter.getResources(active)).toEqual([]);
    expect(await setup.adapter.getCommands(active)).toEqual([]);
    const sourceText = await readFile(path, "utf8"); expect(sourceText).toContain("list_partner_skills");
    await setup.adapter.closeSession(binding, active); await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(source, "SKILL.md"), "utf8")).toBe(body);
  });

  it("publishes Resource commands only for exact enabled approved Skill mounts without private metadata", async () => {
    const setup = await createSkillInputSetup();
    setup.fake.reviewSkills[0]!["description"] = "Prepare reports";
    setup.fake.reviewSkills[0]!["interface"] = { defaultPrompt: "Private default invocation" };
    expect((await setup.adapter.describe()).capabilities.get("runtime.commands")?.supported).toBe(true);
    expect(await setup.adapter.getCommands(setup.active)).toEqual([{ name: "native-report", description: "Prepare reports", source: "skill",
      resourceId: "approved-report", loaded: true, inputMode: "resource_mention" }]);
    setup.fake.reviewSkills[0]!["enabled"] = false;
    expect(await setup.adapter.getCommands(setup.active)).toEqual([]);
    setup.fake.reviewSkills[0]!["enabled"] = true;
    setup.fake.reviewSkills[0]!["path"] = join(setup.source, "SKILL.md");
    expect(await setup.adapter.getCommands(setup.active)).toEqual([]);
    const unconfigured = await createSetup();
    expect((await unconfigured.adapter.describe()).capabilities.get("runtime.commands")?.supported).toBe(false);
  });

  it("attests only a built-in native mount and reads the actual remote Skill command catalog", async () => {
    const builtin = await createSkillInputSetup(false, true);
    expect((await builtin.adapter.getCommands(builtin.active))[0]?.builtinSkill).toEqual({ id: "plugin_creator", revision: builtin.mention.discoveredRevision });
    builtin.fake.reviewSkills[0]!["path"] = join(builtin.source, "SKILL.md");
    expect(await builtin.adapter.getCommands(builtin.active)).toEqual([]);
    const remote = await createRemoteSkillInputSetup();
    const commands = await remote.adapter.getCommands(remote.active);
    expect(commands).toHaveLength(1); expect(commands[0]?.resourceId).toBe(remote.mention.reference);
    expect(commands[0]?.builtinSkill).toBeUndefined();
  });

  it("keeps same-name Skill identities separate and rejects malformed private native defaults", async () => {
    const duplicate = await createSkillInputSetup(true);
    expect(await duplicate.adapter.getCommands(duplicate.active)).toEqual([
      { name: "native-report", description: "", source: "skill", resourceId: "approved-report", loaded: true, inputMode: "resource_mention" },
      { name: "native-report", description: "", source: "skill", resourceId: "second-report", loaded: true, inputMode: "resource_mention" }
    ]);
    const setup = await createSkillInputSetup();
    setup.fake.reviewSkills[0]!["interface"] = { defaultPrompt: 42 };
    await expect(setup.adapter.getCommands(setup.active)).rejects.toBeDefined();
  });

  it("consumes only a selected whole leading Skill token and preserves args, native defaults and skill-only start or steer", async () => {
    const setup = await createSkillInputSetup(), token = "/native-report";
    setup.fake.reviewSkills[0]!["interface"] = { defaultPrompt: "  Private native default  \n" };
    await setup.adapter.send({ ...prompt(` \t${token}  \n  User arguments  \n`), mentions: [setup.mention],
      mentionRanges: [{ start: 2, end: 2 + token.length, mentionIndex: 0 }] }, setup.active);
    await setup.adapter.send({ ...prompt(`${token} \n `), disposition: "steer", mentions: [setup.mention],
      mentionRanges: [{ start: 0, end: token.length, mentionIndex: 0 }] }, { ...setup.active, operationId: "slash-steer" });
    await setup.fake.completeTurn(setup.active.binding!.nativeSessionId!);
    setup.fake.reviewSkills[0]!["interface"] = { defaultPrompt: " \n " };
    await setup.adapter.send({ ...prompt(token), mentions: [setup.mention], mentionRanges: [{ start: 0, end: token.length, mentionIndex: 0 }] },
      { ...setup.active, operationId: "slash-skill-only" });
    const requests = setup.fake.transport!.requests.filter(request => request.method === "turn/start" || request.method === "turn/steer");
    expect(requests.map(request => ((request.params as JsonObject)["input"] as JsonObject[]).filter(part => part["type"] === "text").map(part => part["text"])))
      .toEqual([["User arguments"], ["Private native default"], []]);
    for (const request of requests) expect((request.params as JsonObject)["input"]).toContainEqual({ type: "skill", name: "native-report", path: setup.mountedPath });
  });

  it("keeps unselected slash, ordinary mentions and middle or partial Resource occurrences as their original text", async () => {
    const setup = await createSkillInputSetup(), token = "/native-report";
    setup.fake.reviewSkills[0]!["interface"] = { defaultPrompt: "Must not replace ordinary text" };
    const scenarios = [
      { text: token, mentions: [], mentionRanges: [] },
      { text: "@Report", mentions: [setup.mention], mentionRanges: [{ start: 0, end: 7, mentionIndex: 0 }] },
      { text: `Explain ${token} now`, mentions: [setup.mention], mentionRanges: [{ start: 8, end: 8 + token.length, mentionIndex: 0 }] },
      { text: `${token} arguments`, mentions: [setup.mention], mentionRanges: [{ start: 0, end: 4, mentionIndex: 0 }] },
      { text: token, mentions: [setup.mention] }
    ];
    for (const [index, scenario] of scenarios.entries()) {
      await setup.adapter.send({ ...prompt(scenario.text), ...scenario }, { ...setup.active, operationId: `literal-${index}` });
      await setup.fake.completeTurn(setup.active.binding!.nativeSessionId!);
    }
    const requests = setup.fake.transport!.requests.filter(request => request.method === "turn/start");
    expect(requests.map(request => ((request.params as JsonObject)["input"] as JsonObject[]).filter(part => part["type"] === "text").map(part => part["text"])))
      .toEqual(scenarios.map(scenario => [scenario.text]));
    expect(((requests[0]!.params as JsonObject)["input"] as JsonObject[]).some(part => part["type"] === "skill")).toBe(false);
    for (const ranges of [[{ start: 0, end: token.length + 1, mentionIndex: 0 }], [{ start: 0, end: token.length, mentionIndex: 9 }]]) {
      await expect(setup.adapter.send({ ...prompt(token), mentions: [setup.mention], mentionRanges: ranges }, setup.active))
        .rejects.toMatchObject({ publicError: { code: "CODEX_MENTION_RANGE_INVALID" } });
    }
    expect(setup.fake.transport!.requests.filter(request => request.method === "turn/start")).toHaveLength(scenarios.length);
  });

  it("dispatches an ordinary owner's leading Skill by the exact loaded mount and preserves the arguments", async () => {
    const setup = await createSkillInputSetup();
    const assertNativeSkillInvocationCurrent = vi.fn();
    await setup.adapter.send(prompt(" /native-report  review src\nsecond line "), { ...setup.active, assertNativeSkillInvocationCurrent });
    const request = setup.fake.transport!.requests.find(value => value.method === "turn/start")!;
    expect(request.params).toMatchObject({ input: [
      { type: "skill", name: "native-report", path: setup.mountedPath },
      { type: "text", text: "review src\nsecond line", text_elements: [] }
    ] });
    expect(request.options.beforeDispatchAsync).toBeTypeOf("function");
    expect(assertNativeSkillInvocationCurrent).toHaveBeenCalled();
  });

  it("keeps ambiguous native short names literal and rechecks the owner at native write", async () => {
    const setup = await createSkillInputSetup();
    const transport = setup.fake.transport!;
    const token = "/native-report review src";
    setup.fake.reviewSkills.push({ path: join(setup.source, "SKILL.md"), name: "native-report", enabled: true });
    let ownsInput = true;
    const active = { ...setup.active, assertNativeSkillInvocationCurrent: () => {
      if (!ownsInput) throw new Error("The queue owner no longer owns the Skill command.");
    } };
    await setup.adapter.send(prompt(token), active);
    expect(transport.requests.find(value => value.method === "turn/start")?.params).toMatchObject({
      input: [{ type: "text", text: token, text_elements: [] }]
    });
    await setup.fake.completeTurn(setup.active.binding!.nativeSessionId!);
    setup.fake.reviewSkills.pop();
    const request = transport.request.bind(transport);
    transport.request = async (method, params, options) => {
      if (method === "turn/start" && options?.beforeDispatchAsync !== undefined) ownsInput = false;
      return request(method, params, options);
    };
    await expect(setup.adapter.send(prompt(token), { ...active, operationId: "retired-short-skill-owner" })).rejects.toBeDefined();
    expect(transport.requests.filter(value => value.method === "turn/start")).toHaveLength(1);
  });

  it("dispatches an approved Skill with its exact loaded native name and file path for start and steer", async () => {
    const setup = await createSkillInputSetup();
    const authority = vi.fn();
    const active = { ...setup.active, assertResourceMentionCurrent: authority };
    expect((await setup.adapter.describe()).capabilities.get("input.mention")?.options).toContain("resource");
    await setup.adapter.send({ ...prompt("Use it"), mentions: [setup.mention] }, active);
    await setup.adapter.send({ ...prompt("Continue"), disposition: "steer", mentions: [setup.mention] }, { ...active, operationId: "skill-steer" });
    const requests = setup.fake.transport!.requests.filter(request => request.method === "turn/start" || request.method === "turn/steer");
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect((request.params as JsonObject)["input"]).toContainEqual({ type: "skill", name: "native-report", path: setup.mountedPath });
      expect(JSON.stringify(request.params)).not.toContain("Untrusted client label");
      expect(JSON.stringify(request.params)).not.toContain("Complete private instructions");
      expect(request.options.beforeDispatchAsync).toBeTypeOf("function");
    }
    expect(authority).toHaveBeenCalledWith(setup.mention);
  });

  it("loads approved remote Skill generations through the same SSH factory and consumes Resource input for start and steer", async () => {
    const setup = await createRemoteSkillInputSetup();
    expect(CODEX_PROJECT_SKILL_ROOTS).toEqual([".agents/skills", ".codex/skills"]);
    expect(Object.isFrozen(CODEX_PROJECT_SKILL_ROOTS)).toBe(true);
    expect(setup.prepareNativeSkills).toHaveBeenCalledWith([setup.seed], expect.any(AbortSignal), expect.objectContaining({ mode: "explicit" }));
    expect(setup.seed.sourcePath).not.toBe(setup.snapshots[0]!.snapshot.pluginRoot);
    const resume = setup.remoteFake.transport!.requests.find(request => request.method === "thread/resume")!;
    const entries = ((resume.params as JsonObject)["config"] as JsonObject)["skills.config"] as JsonObject[];
    expect(entries).toContainEqual({ path: "/home/remote/.agents/skills/ambient/SKILL.md", enabled: false });
    expect(entries).toContainEqual({ path: setup.snapshots[0]!.filePath, enabled: true });
    const methods = setup.remoteFake.transport!.requests.map(request => request.method);
    expect(methods.indexOf("thread/unsubscribe")).toBeLessThan(methods.indexOf("thread/resume"));
    expect(await setup.adapter.getCommands(setup.active)).toEqual([expect.objectContaining({
      name: "RemoteReport", source: "skill", loaded: true, resourceId: setup.seed.resource.id
    })]);
    await setup.adapter.send({ ...prompt("@selected use it"), mentions: [setup.mention] }, setup.active);
    await setup.adapter.send({ ...prompt("continue"), disposition: "steer", mentions: [setup.mention] }, { ...setup.active, operationId: "remote-skill-steer" });
    const turns = setup.remoteFake.transport!.requests.filter(request => request.method === "turn/start" || request.method === "turn/steer");
    expect(turns).toHaveLength(2);
    for (const request of turns) {
      expect((request.params as JsonObject)["input"]).toContainEqual({ type: "skill", name: "RemoteReport", path: setup.snapshots[0]!.filePath });
      expect(request.options.beforeDispatchAsync).toBeTypeOf("function");
      expect(JSON.stringify(request.params)).not.toContain(setup.seed.sourcePath);
    }
    await setup.remoteFake.completeTurn(setup.binding.nativeSessionId!, "completed");
    await setup.adapter.closeSession(setup.binding, setup.active);
    expect(setup.snapshots[0]!.dispose).toHaveBeenCalledOnce();
    expect(setup.localFake.transport?.requests.filter(request => request.method === "turn/start") ?? []).toEqual([]);
  });

  it("rebuilds remote Skill mounts on cold resume and retains a mount when native release is unconfirmed", async () => {
    const setup = await createRemoteSkillInputSetup();
    await setup.adapter.closeSession(setup.binding, setup.active);
    await setup.adapter.resumeSession(setup.binding, setup.active);
    expect(setup.prepareNativeSkills).toHaveBeenCalledTimes(2);
    expect(setup.snapshots[1]!.filePath).not.toBe(setup.snapshots[0]!.filePath);
    expect((await setup.adapter.getResources(setup.active))[0]!.runtimePath).toBe(setup.snapshots[1]!.snapshot.skills[0]!.path);
    const transport = setup.remoteFake.transport!, request = transport.request.bind(transport);
    transport.request = async (method, params, options) => method === "thread/unsubscribe" ? { status: "unknown" } : request(method, params, options);
    await expect(setup.adapter.closeSession(setup.binding, setup.active)).rejects.toMatchObject({ code: "protocol_violation", stateMayHaveChanged: true });
    expect(setup.snapshots[1]!.dispose).not.toHaveBeenCalled();
    transport.request = request;
  });

  it("requires exact POSIX loaded remote Skill identity and rejects all other remote typed input", async () => {
    const setup = await createRemoteSkillInputSetup();
    const transport = setup.remoteFake.transport!, request = transport.request.bind(transport);
    const mount = { path: setup.snapshots[0]!.filePath, name: "RemoteReport", enabled: true };
    for (const native of [{ ...mount, enabled: false }, { ...mount, path: mount.path.toLowerCase() }]) {
      setup.remoteFake.reviewSkills.splice(0, setup.remoteFake.reviewSkills.length, native);
      await expect(setup.adapter.send({ ...prompt("use it"), mentions: [setup.mention] }, setup.active)).rejects.toBeDefined();
    }
    setup.remoteFake.reviewSkills.splice(0, setup.remoteFake.reviewSkills.length, mount);
    transport.request = async (method, params, options) => {
      const value = await request(method, params, options);
      return method === "skills/list" ? { data: [{ cwd: "/srv/joko-project", skills: [mount], errors: [] }] } : value;
    };
    await expect(setup.adapter.send({ ...prompt("case mismatch"), mentions: [setup.mention] }, setup.active)).rejects.toBeDefined();
    transport.request = request;
    await expect(setup.adapter.send({ ...prompt("wrong revision"), mentions: [{ ...setup.mention, discoveredRevision: `sha256:${"0".repeat(64)}` }] }, setup.active)).rejects.toBeDefined();
    await expect(setup.adapter.send({ ...prompt("file"), mentions: [{ kind: "workspace_file", reference: "notes.txt", label: "notes" }] }, setup.active))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REMOTE_MUTATION_UNSUPPORTED" } });
    expect(transport.requests.filter(value => value.method === "turn/start" || value.method === "turn/steer")).toEqual([]);
    const noFactory = await createRemoteSetup({ resolveNativeSkills: async () => [setup.seed] });
    const threadId = noFactory.remoteFake.seedThread("/srv/joko-project");
    const candidate = (await noFactory.adapter.listNativeSessions(noFactory.target))[0]!;
    const binding = await noFactory.adapter.resolveNativeSessionReference(candidate.nativeReference, noFactory.target, 1);
    const active = { ...context(noFactory.target, [], { binding, operationId: "missing-remote-factory", backendInstanceGeneration: 7 }), assertResourceMentionCurrent: () => undefined };
    await noFactory.adapter.resumeSession(binding, active);
    expect(await noFactory.adapter.getResources(active)).toEqual([]);
    await expect(noFactory.adapter.send({ ...prompt("not granted"), mentions: [setup.mention] }, active)).rejects.toBeDefined();
    expect(noFactory.remoteFake.threads.get(threadId)!.turns).toHaveLength(0);
  });

  it.each(["mounted copy", "approval", "Queue owner"] as const)("rechecks remote Skill %s after asynchronous preparation", async boundary => {
    const setup = await createRemoteSkillInputSetup();
    const transport = setup.remoteFake.transport!, request = transport.request.bind(transport);
    let entered!: () => void, release!: () => void;
    const queued = new Promise<void>(resolve => { release = resolve; }), atQueue = new Promise<void>(resolve => { entered = resolve; });
    transport.request = async (method, params, options) => {
      if (method === "turn/start") { entered(); await queued; }
      return request(method, params, options);
    };
    const pending = setup.adapter.send({ ...prompt("use it"), mentions: [setup.mention] }, setup.active).catch((error: unknown) => error);
    await atQueue;
    if (boundary === "mounted copy") setup.authority.files = false;
    if (boundary === "approval") setup.authority.approved = false;
    if (boundary === "Queue owner") setup.authority.queue = false;
    release();
    expect(await pending).toBeInstanceOf(Error);
    expect(transport.requests.filter(value => value.method === "turn/start")).toEqual([]);
  });

  it("admits only one enabled native mount with the original complete Resource identity", async () => {
    const setup = await createSkillInputSetup();
    const catalog = { path: setup.mountedPath, name: "native-report", enabled: true };
    const attempts: { readonly catalog: JsonObject[]; readonly mention: typeof setup.mention }[] = [
      { catalog: [{ ...catalog, enabled: false }], mention: setup.mention },
      { catalog: [{ ...catalog, path: join(setup.source, "SKILL.md") }], mention: setup.mention },
      { catalog: [{ path: setup.mountedPath, enabled: true }], mention: setup.mention },
      { catalog: [catalog, catalog], mention: setup.mention },
      { catalog: [catalog], mention: { ...setup.mention, discoveredRevision: `sha256:${"0".repeat(64)}` } },
      { catalog: [catalog], mention: { ...setup.mention, resourceVersion: "03" } },
      { catalog: [catalog], mention: { ...setup.mention, runtimeGeneration: 2 } },
      { catalog: [catalog], mention: { ...setup.mention, reference: "foreign-resource" } }
    ];
    for (const attempt of attempts) {
      setup.fake.reviewSkills.splice(0, setup.fake.reviewSkills.length, ...attempt.catalog);
      await expect(setup.adapter.send({ ...prompt(""), mentions: [attempt.mention] }, setup.active)).rejects.toBeDefined();
    }
    setup.fake.reviewSkills.splice(0, setup.fake.reviewSkills.length, catalog);
    const { assertResourceMentionCurrent: _authority, ...missingAuthority } = setup.active;
    await expect(setup.adapter.send({ ...prompt(""), mentions: [setup.mention] }, missingAuthority)).rejects.toMatchObject({ publicError: { code: "CODEX_MENTION_KIND_UNSUPPORTED" } });
    expect(setup.fake.transport!.requests.filter(request => request.method === "turn/start" || request.method === "turn/steer")).toEqual([]);
  });

  it.each(["source incarnation", "mounted file", "approval", "Queue owner", "cancel"] as const)("rechecks Skill %s after preparation and before native dispatch", async boundary => {
    const setup = await createSkillInputSetup();
    const transport = setup.fake.transport!, request = transport.request.bind(transport);
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }), atWrite = new Promise<void>(resolve => { entered = resolve; });
    const cancellation = new AbortController();
    const steer = boundary === "Queue owner";
    if (steer) await setup.adapter.send(prompt("Running"), { ...setup.active, operationId: "initial-text" });
    transport.request = async (method, params, options) => {
      if ((method === "turn/start" || method === "turn/steer") && options?.beforeDispatchAsync !== undefined) {
        entered(); await held;
      }
      return request(method, params, options);
    };
    const pending = setup.adapter.send({ ...prompt("Use it"), disposition: steer ? "steer" : "prompt", mentions: [setup.mention] },
      { ...setup.active, signal: cancellation.signal }).catch((error: unknown) => error);
    await atWrite;
    if (boundary === "source incarnation") setup.authority.sourceIncarnation += 1;
    if (boundary === "mounted file") await writeFile(join(dirname(setup.mountedPath), "helper.txt"), "Replaced mounted helper");
    if (boundary === "approval") setup.authority.approved = false;
    if (boundary === "Queue owner") setup.authority.dispatch = false;
    if (boundary === "cancel") cancellation.abort();
    release();
    expect(await pending).toBeInstanceOf(Error);
    expect(transport.requests.filter(request => (request.params as JsonObject | undefined)?.["clientUserMessageId"] === setup.active.operationId)).toEqual([]);
  });

  it("mounts approved native skills per thread, confirms exact paths and rebuilds them on resume", async () => {
    let current = true;
    const source = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-skill-")));
    cleanups.push(() => rm(source, { recursive: true, force: true }));
    const body = "---\nname: report\ndescription: Prepare reports\n---\nComplete instructions.\n";
    await writeFile(join(source, "SKILL.md"), body);
    const revision = `sha256:${createHash("sha256").update(`D\0\0F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
    const setup = await createSetup(7, { resolveNativeSkills: async () => [{ sourcePath: source,
      resource: { id: "approved-report", name: "Report", kind: "skill", source: "managed", state: "approved", revision, resourceVersion: 3n },
      assertCurrent: () => { if (!current) throw new Error("retired private approval"); }
    }] });
    setup.fake.reviewConfig["skills"] = { config: [{ path: "/old/disabled/SKILL.md", enabled: false }] };
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }));
    const configuration = (setup.fake.transport!.requests.find((request) => request.method === "thread/start")!.params as JsonObject)["config"] as JsonObject;
    const entries = configuration["skills.config"] as JsonObject[];
    expect(entries[0]).toEqual({ path: "/old/disabled/SKILL.md", enabled: false });
    const path = entries[1]!["path"] as string;
    expect(await readFile(path, "utf8")).toBe(body);
    expect(path).not.toBe(join(source, "SKILL.md"));
    const active = context(setup.target, [], { binding, operationId: "approved-skill-turn", backendInstanceGeneration: 7 });
    await expect(setup.adapter.getResources(active)).resolves.toEqual([]);
    setup.fake.reviewSkills.push({ path, name: "report", description: "Prepare reports", scope: "user", enabled: true });
    expect(await setup.adapter.getResources(active)).toEqual([expect.objectContaining({ id: "approved-report", state: "loaded", revision, resourceVersion: 3n, runtimeGeneration: 1 })]);
    current = false;
    await expect(setup.adapter.send(prompt("Use the report skill."), active)).rejects.toMatchObject({ publicError: { code: "SKILL_RUNTIME_AUTHORITY_INVALID" } });
    current = true;
    await setup.adapter.closeSession(binding, active);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await setup.adapter.resumeSession(binding, active);
    const resume = setup.fake.transport!.requests.findLast((request) => request.method === "thread/resume")!.params as JsonObject;
    const nextPath = ((resume["config"] as JsonObject)["skills.config"] as JsonObject[])[1]!["path"] as string;
    expect(nextPath).not.toBe(path);
    expect(await readFile(nextPath, "utf8")).toBe(body);
    await setup.adapter.closeSession(binding, active);
    await expect(stat(nextPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(source, "SKILL.md"), "utf8")).toBe(body);
  });

  it("keeps Objective continuation under product ownership for start, fork, and resume", async () => {
    const setup = await createSetup();
    const sourceContext = context(setup.target, [], { backendInstanceGeneration: 7 });
    const source = await setup.adapter.createSession(sessionInput(setup.target), sourceContext);

    expect(setup.fake.transport!.requests.find((request) => request.method === "thread/start")?.params)
      .toMatchObject({ config: { "features.goals": false } });

    const derivedContext = {
      ...context(setup.target, [], { backendInstanceGeneration: 7 }),
      sessionId: "derived-goal-owner"
    };
    await setup.adapter.createSession({
      ...sessionInput(setup.target),
      nativeStart: { kind: "new", parentNativeReference: source.opaqueRef }
    }, derivedContext);
    expect(setup.fake.transport!.requests.find((request) => request.method === "thread/fork")?.params)
      .toMatchObject({ config: { "features.goals": false } });

    const bound = context(setup.target, [], {
      binding: source,
      backendInstanceGeneration: 7
    });
    await setup.adapter.closeSession(source, bound);
    await setup.adapter.resumeSession(source, bound);
    expect(setup.fake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ config: { "features.goals": false } });
  });

  it("projects the shared local app-server as a read-only control-plane process", async () => {
    const fake = new FakeCodexAppServer();
    const inspectProcessUsage = vi.fn(async () => [{
      ownerToken: "10000000-0000-4000-8000-000000000001",
      pid: 91,
      cpuPercent: 4.5,
      memoryKb: 8_192,
      processCount: 2
    }]);
    const host = new AppServerHost({
      transportFactory: () => {
        const transport = fake.createTransport();
        Object.defineProperties(transport, {
          processInspectionSupported: { value: true },
          inspectProcessUsage: { value: inspectProcessUsage }
        });
        return transport;
      }
    });
    const adapter = new CodexBackendAdapter({
      id: "codex-test",
      instanceGeneration: 7,
      host,
      now: () => 1_000
    });
    cleanups.push(async () => {
      await adapter.dispose();
      await host.shutdown();
    });

    const descriptor = await adapter.describe();
    expect(descriptor.capabilities.get("runtime.process_usage")?.supported).toBe(true);
    expect(descriptor.capabilities.get("runtime.process_terminate")?.supported).toBe(false);
    await expect(adapter.getRuntimeProcessUsage()).resolves.toEqual({
      capturedAt: 1_000,
      processes: [{
        role: "control-plane",
        pid: 91,
        cpuPercent: 4.5,
        memoryKb: 8_192,
        processCount: 2,
        terminable: false
      }]
    });
    expect(inspectProcessUsage).toHaveBeenCalledOnce();
  });

  it.each(["openai-responses", "openai-completions"] as const)(
    "keeps managed %s on the original thread, authorizes only the active operation, and adopts revisions before new input", async protocol => {
    let revision = "1";
    let enabled = true;
    const providerId = protocol === "openai-completions" ? "ollama" : "custom";
    const model: ProviderModel = { providerId, modelId: "custom-model", displayName: "Custom", api: protocol, contextWindow: 0, maxOutputTokens: 0, supportsImages: false, supportsFastMode: false, thinkingLevels: [], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const released = vi.fn();
    const confirmProviderResponse = vi.fn();
    const completedResponse = vi.fn((_thread: string, _turn: string) => protocol === "openai-responses"
      ? { providerId, modelId: model.modelId, generationId: "private-generation" } : undefined);
    const retired = vi.fn();
    const operations: Parameters<ManagedProviderRouteBinding["activate"]>[0][] = [];
    const port: ManagedProviderRuntimePort = {
      support: CODEX_MANAGED_PROVIDER_SUPPORT, environment: { JOKO_PROVIDER_PROXY_TOKEN: "private-fixture-token" }, secretEnvironmentNames: ["JOKO_PROVIDER_PROXY_TOKEN"],
      dispose: retired, hasProvider: (id) => id === providerId, listModels: () => enabled ? [model] : [], listProviders: () => [], getThinkingLevelMap: () => ({}),
      prepare: vi.fn(async (owner: Parameters<ManagedProviderRuntimePort["prepare"]>[0]): Promise<ManagedProviderRouteBinding> => {
        expect(owner).toMatchObject({ backendId: "codex-test", backendInstanceGeneration: 7, targetId: "target-codex", sessionId: "session-codex", sessionGeneration: 1, providerId, modelId: "custom-model" });
        if (!enabled) throw new Error("route disabled");
        const captured = revision;
        let disposed = false;
        return {
          providerId, model, protocol, revision: captured, baseUrl: `http://127.0.0.1:1234/managed/route-${captured}`, apiKeyEnvironment: "JOKO_PROVIDER_PROXY_TOKEN", thinkingLevelMap: {},
          assertCurrent: () => { if (disposed || captured !== revision || !enabled) throw new Error("route changed"); },
          activate: async (operation) => { operation.assertCurrent(); operations.push(operation); return { release: released, completedResponse }; },
          dispose: () => { disposed = true; }
        };
      })
    };
    const setup = await createSetup(7, { managedProviders: port });
    const binding = await setup.adapter.createSession({ ...sessionInput(setup.target), providerId: model.providerId, modelId: model.modelId }, context(setup.target, [], { backendInstanceGeneration: 7 }));
    const nativeStart = setup.fake.transport!.requests.find((request) => request.method === "thread/start")!;
    const nativeProviderId = (nativeStart.params as JsonObject)["modelProvider"] as string;
    if (protocol === "openai-completions") expect(nativeProviderId).toMatch(/^joko-chat-[a-f0-9]{24}$/u);
    else expect(nativeProviderId).toBe(providerId);
    expect(nativeStart.params).toMatchObject({ modelProvider: nativeProviderId, config: { model_providers: {
      [nativeProviderId]: { name: nativeProviderId, env_key: "JOKO_PROVIDER_PROXY_TOKEN", wire_api: "responses", request_max_retries: 0 }
    }, "shell_environment_policy.exclude": ["JOKO_PROVIDER_PROXY_TOKEN"] } });
    expect(JSON.stringify(nativeStart)).not.toContain("private-fixture-token");
    const operationContext = (id: string) => context(setup.target, [], { binding, backendInstanceGeneration: 7, operationId: id });
    await setup.adapter.setPermissionMode("auto", operationContext("managed-permission"));
    expect(setup.fake.transport!.requests.findLast(request => request.method === "thread/resume")?.params).toMatchObject({
      modelProvider: nativeProviderId, model: model.modelId,
      config: { "features.goals": false, "shell_environment_policy.exclude": ["JOKO_PROVIDER_PROXY_TOKEN"],
        model_providers: { [nativeProviderId]: { env_key: "JOKO_PROVIDER_PROXY_TOKEN" } } }
    });
    await setup.adapter.send(prompt("first"), operationContext("one"));
    expect(operations).toHaveLength(1);
    revision = "2";
    expect(() => operations[0]!.assertCurrent()).not.toThrow();
    await setup.adapter.send({ ...prompt("steer"), disposition: "steer" }, operationContext("steer"));
    expect(operations).toHaveLength(1);
    await setup.fake.completeTurn(binding.nativeSessionId!, "done");
    expect(released).toHaveBeenCalledTimes(1);
    expect(() => operations[0]!.assertCurrent()).toThrow();
    const requests = setup.fake.transport!.requests;
    const secondDispatchStart = requests.length;
    await setup.adapter.send(prompt("second"), { ...operationContext("two"), confirmProviderResponse });
    expect(confirmProviderResponse).not.toHaveBeenCalled();
    const secondDispatch = requests.slice(secondDispatchStart);
    const resumeIndex = secondDispatch.findIndex(request => request.method === "thread/resume");
    expect(secondDispatch[resumeIndex - 1]?.method).toBe("thread/unsubscribe");
    expect(secondDispatch[resumeIndex]?.params).toMatchObject({ threadId: binding.nativeSessionId, modelProvider: nativeProviderId, model: "custom-model",
      config: { model_providers: { [nativeProviderId]: { base_url: "http://127.0.0.1:1234/managed/route-2" } } } });
    expect(requests.filter((request) => request.method === "thread/start")).toHaveLength(1);
    expect(requests.filter((request) => request.method === "turn/start")).toHaveLength(2);
    await setup.fake.completeTurn(binding.nativeSessionId!, "done again");
    expect(completedResponse).toHaveBeenLastCalledWith(binding.nativeSessionId, expect.any(String));
    if (protocol === "openai-responses") expect(confirmProviderResponse).toHaveBeenCalledExactlyOnceWith({
      providerId, modelId: model.modelId, generationId: "private-generation"
    });
    else expect(confirmProviderResponse).not.toHaveBeenCalled();
    await expect(setup.adapter.inspectSession(binding, operationContext("inspect"))).resolves.toMatchObject({ providerId, modelId: "custom-model" });
    enabled = false;
    await expect(setup.adapter.send(prompt("retained input"), operationContext("three"))).rejects.toThrow();
    expect(requests.filter((request) => request.method === "turn/start")).toHaveLength(2);
    await setup.adapter.dispose();
    expect(retired).toHaveBeenCalledOnce();
  });

  it("installs one smart route on the original thread and retains its operation through descendant completion", async () => {
    const released = vi.fn();
    const retired = vi.fn();
    const routeDisposed = vi.fn();
    const bindRoot = vi.fn<ManagedProviderSmartRoutingBinding["bindRoot"]>();
    const registerDescendant = vi.fn<ManagedProviderSmartRoutingBinding["registerDescendant"]>();
    const completeDescendant = vi.fn<ManagedProviderSmartRoutingBinding["completeDescendant"]>();
    const operations: Parameters<ManagedProviderSmartRoutingBinding["activate"]>[0][] = [];
    let routeCurrent = true;
    const routes = [{ providerId: "custom", modelId: "worker-model", revision: "provider-a", native: false }] as const;
    const nativeRoutes = [{ providerId: "openai", modelId: "gpt-5.6-sol", revision: "native-a", native: true }] as const;
    const proxyRoutes = [...routes, ...nativeRoutes] as const;
    let returnedRoutes: ManagedProviderSmartRoutingBinding["routes"] = proxyRoutes;
    const prepareSmartRouting = vi.fn(async (
      owner: Parameters<NonNullable<ManagedProviderRuntimePort["prepareSmartRouting"]>>[0]
    ): Promise<ManagedProviderSmartRoutingBinding> => {
      expect(owner).toMatchObject({
        backendId: "codex-test",
        backendInstanceGeneration: 7,
        targetId: "target-codex",
        sessionId: "session-codex",
        sessionGeneration: 1,
        nativeProviderId: "openai",
        rootProviderId: "openai",
        rootModelId: "gpt-test",
        revision: "catalog-a",
        routes: proxyRoutes
      });
      return {
        modelProviderId: "joko-smart-fixture",
        baseUrl: "http://127.0.0.1:1234/smart/fixture",
        proxyTokenEnvironment: "JOKO_PROVIDER_PROXY_TOKEN",
        revision: "catalog-a",
        routes: returnedRoutes,
        assertCurrent: () => { if (!routeCurrent) throw new Error("route changed"); },
        bindRoot,
        registerDescendant,
        completeDescendant,
        activate: async (operation) => {
          operation.assertCurrent();
          operations.push(operation);
          return { release: released };
        },
        dispose: routeDisposed
      };
    });
    const port: ManagedProviderRuntimePort = {
      support: CODEX_MANAGED_PROVIDER_SUPPORT,
      environment: { JOKO_PROVIDER_PROXY_TOKEN: "private-fixture-token" },
      secretEnvironmentNames: ["JOKO_PROVIDER_PROXY_TOKEN"],
      dispose: retired,
      hasProvider: () => false,
      listModels: () => [],
      listProviders: () => [],
      getThinkingLevelMap: () => ({}),
      prepare: async () => { throw new Error("ordinary route must not be prepared"); },
      prepareSmartRouting
    };
    const cleanup = vi.fn(async () => undefined);
    const smartRouting: CodexSmartRoutingPreparation = {
      desired: true,
      applied: true,
      revision: "catalog-a",
      routes,
      nativeRoutes,
      launchArgs: ["-c", "fixture=true"],
      catalogPath: "C:/private/catalog.json",
      unavailableReason: "",
      cleanup
    };
    const setup = await createSetup(7, { managedProviders: port, smartRouting });
    const descriptor = await setup.adapter.describe();
    expect(descriptor.capabilities.get("subagents.smart_routing")).toMatchObject({ supported: true });
    returnedRoutes = [{ ...routes[0], modelId: "forged-worker-model" }];
    await expect(setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, [], { backendInstanceGeneration: 7, operationId: "mismatched-smart-create" })
    )).rejects.toMatchObject({ publicError: { code: "CODEX_SMART_ROUTING_UNAVAILABLE" } });
    expect(setup.fake.transport!.requests.some((request) => request.method === "thread/start")).toBe(false);
    returnedRoutes = proxyRoutes;
    routeDisposed.mockClear();
    const events: EventPayload[] = [];
    let rejectProjection = false;
    const emit: AdapterContext["emit"] = async (event) => {
      events.push(event);
      if (rejectProjection) throw new Error("fixture projection failure");
    };
    const createContext = {
      ...context(setup.target, events, { backendInstanceGeneration: 7 }),
      emit
    };
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      createContext
    );
    expect(bindRoot).toHaveBeenCalledExactlyOnceWith({
      threadId: binding.nativeSessionId,
      providerId: "openai",
      modelId: "gpt-test"
    });
    const nativeStart = setup.fake.transport!.requests.find((request) => request.method === "thread/start")!;
    expect(nativeStart.params).toMatchObject({
      modelProvider: "joko-smart-fixture",
      model: "gpt-test",
      config: {
        model_providers: {
          "joko-smart-fixture": {
            base_url: "http://127.0.0.1:1234/smart/fixture",
            wire_api: "responses",
            requires_openai_auth: true,
            env_http_headers: { "x-joko-provider-proxy-token": "JOKO_PROVIDER_PROXY_TOKEN" },
            supports_websockets: false,
            request_max_retries: 0,
            stream_max_retries: 0
          }
        },
        "shell_environment_policy.exclude": ["JOKO_PROVIDER_PROXY_TOKEN"]
      }
    });
    expect(JSON.stringify(nativeStart)).not.toContain("private-fixture-token");

    const active = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "smart-root-operation"
    });
    await setup.adapter.send(prompt("delegate"), { ...active, emit });
    expect(operations).toHaveLength(1);
    const rootThreadId = binding.nativeSessionId!;
    const childThreadId = "smart-child-thread";
    rejectProjection = true;
    await expect(setup.fake.transport!.emitNotification("item/started", {
      threadId: rootThreadId,
      turnId: "turn-1",
      item: {
        type: "collabAgentToolCall",
        id: "smart-spawn-call",
        tool: "spawnAgent",
        status: "inProgress",
        senderThreadId: rootThreadId,
        receiverThreadIds: [childThreadId],
        agentsStates: { [childThreadId]: { status: "running", message: null } },
        prompt: "Inspect independently",
        model: "worker-model",
        reasoningEffort: "low"
      }
    })).rejects.toThrow("fixture projection failure");
    rejectProjection = false;
    expect(registerDescendant).toHaveBeenCalledWith(childThreadId, rootThreadId);
    await setup.fake.transport!.emitNotification("thread/started", {
      thread: { id: childThreadId, parentThreadId: rootThreadId, agentRole: "worker", agentNickname: "Scout" }
    });
    await setup.fake.transport!.emitNotification("turn/started", {
      threadId: childThreadId,
      turn: { id: "smart-child-turn", status: "inProgress", items: [], error: null }
    });
    await setup.fake.completeTurn(rootThreadId);
    expect(released).not.toHaveBeenCalled();

    rejectProjection = true;
    await expect(setup.fake.transport!.emitNotification("turn/completed", {
      threadId: childThreadId,
      turn: { id: "smart-child-turn", status: "completed", items: [], error: null }
    })).rejects.toThrow("fixture projection failure");
    rejectProjection = false;
    expect(completeDescendant).toHaveBeenCalledWith(childThreadId);
    expect(released).toHaveBeenCalledTimes(1);

    routeCurrent = false;
    await expect(setup.adapter.send(prompt("stale route"), {
      ...active,
      operationId: "stale-smart-operation"
    })).rejects.toMatchObject({ publicError: { code: "CODEX_SMART_ROUTING_UNAVAILABLE" } });
    expect(setup.fake.transport!.requests.filter((request) => request.method === "turn/start")).toHaveLength(1);
    await setup.fake.transport!.exit();
    expect(routeDisposed).toHaveBeenCalledOnce();
    await setup.adapter.dispose();
    expect(routeDisposed).toHaveBeenCalledOnce();
    expect(retired).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it.each([
    ["codex/0.159.1", true, 1, false, false, "requires the audited Codex app-server"],
    ["codex/0.177.0", true, 2, true, true, ""],
    ["codex/0.177.0", false, 1, false, true, "native account is unavailable"]
  ] as const)("probes runtime %s without smart flags before deciding its process generation", async (
    userAgent,
    nativeAccountAvailable,
    expectedStarts,
    expectedApplied,
    expectedCapability,
    unavailableReason
  ) => {
    const fake = new FakeCodexAppServer();
    fake.userAgent = userAgent;
    if (!nativeAccountAvailable) fake.account = null;
    let starts = 0;
    const route = { providerId: "openai", modelId: "native-worker", revision: "native-a", native: true } as const;
    const managedProviders: ManagedProviderRuntimePort = {
      support: CODEX_MANAGED_PROVIDER_SUPPORT,
      environment: { JOKO_PROVIDER_PROXY_TOKEN: "private-fixture-token" },
      secretEnvironmentNames: ["JOKO_PROVIDER_PROXY_TOKEN"],
      dispose: () => undefined,
      hasProvider: () => false,
      listModels: () => [],
      listProviders: () => [],
      getThinkingLevelMap: () => ({}),
      prepare: async () => { throw new Error("ordinary route must not be prepared"); },
      prepareSmartRouting: async () => { throw new Error("smart route must not be prepared during probe"); }
    };
    const adapter = new CodexBackendAdapter({
      id: "codex-probe",
      instanceGeneration: 1,
      managedProviders,
      appServer: { transportFactory: () => { starts += 1; return fake.createTransport(); } },
      smartRouting: {
        desired: true,
        applied: true,
        revision: "catalog-a",
        routes: [route],
        nativeRoutes: [],
        launchArgs: ["-c", "fixture=true"],
        unavailableReason: "",
        cleanup: async () => undefined
      }
    });
    cleanups.push(() => adapter.dispose());

    const descriptor = await adapter.describe();

    expect(starts).toBe(expectedStarts);
    expect(adapter.subagentSmartRoutingState()).toMatchObject({
      desired: true,
      applied: expectedApplied,
      runtimeRevision: "catalog-a",
      unavailableReason: expectedApplied ? "" : expect.stringContaining(unavailableReason)
    });
    expect(descriptor.capabilities.get("subagents.smart_routing")).toMatchObject({
      supported: expectedCapability,
      ...(expectedCapability ? {} : { reason: "upstream_missing" })
    });
  });

  it("starts the managed-only smart generation when the exact runtime has no native account", async () => {
    const fake = new FakeCodexAppServer();
    fake.account = null;
    let starts = 0;
    const managedProviders: ManagedProviderRuntimePort = {
      support: CODEX_MANAGED_PROVIDER_SUPPORT,
      environment: { JOKO_PROVIDER_PROXY_TOKEN: "private-fixture-token" },
      secretEnvironmentNames: ["JOKO_PROVIDER_PROXY_TOKEN"],
      dispose: () => undefined,
      hasProvider: () => true,
      listModels: () => [],
      listProviders: () => [],
      getThinkingLevelMap: () => ({}),
      prepare: async () => { throw new Error("ordinary route must not be prepared"); },
      prepareSmartRouting: async () => { throw new Error("smart route must not be prepared during probe"); }
    };
    const adapter = new CodexBackendAdapter({
      id: "codex-managed-only-probe",
      instanceGeneration: 1,
      managedProviders,
      appServer: { transportFactory: () => { starts += 1; return fake.createTransport(); } },
      smartRouting: {
        desired: true,
        applied: true,
        revision: "native-catalog",
        routes: [{ providerId: "openai", modelId: "native-worker", revision: "native-a", native: true }],
        nativeRoutes: [{ providerId: "openai", modelId: "gpt-5.6-sol", revision: "native-a", native: true }],
        launchArgs: ["-c", "catalog=native"],
        managedOnly: {
          revision: "managed-catalog",
          routes: [{ providerId: "managed", modelId: "managed-worker", revision: "managed-a", native: false }],
          nativeRoutes: [],
          launchArgs: ["-c", "catalog=managed"],
          catalogPath: "C:/private/managed-catalog.json"
        },
        managedOnlyInspection: { revision: "managed-catalog", candidateCount: 1, unavailableReason: "" },
        unavailableReason: "",
        cleanup: async () => undefined
      }
    });
    cleanups.push(() => adapter.dispose());

    const descriptor = await adapter.describe();

    expect(starts).toBe(2);
    expect(adapter.subagentSmartRoutingState()).toMatchObject({
      desired: true,
      applied: true,
      runtimeRevision: "managed-catalog",
      unavailableReason: ""
    });
    expect(descriptor.capabilities.get("subagents.smart_routing")).toMatchObject({ supported: true });
  });

  it("rejects every unsupported mention kind before native dispatch", async () => {
    const setup = await createSetup();
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }));
    for (const mention of [
      {
        kind: "resource",
        label: "Skill",
        reference: "resource-one",
        discoveredRevision: "sha256:resource-one",
        resourceVersion: "1",
        runtimeGeneration: 1
      },
      {
        kind: "artifact",
        label: "Export",
        reference: "artifact-one",
        sourceSessionId: "session-artifact-source"
      },
      { kind: "workspace_file", label: "lines", reference: "src/main.ts", lineRange: { startLine: 1, endLine: 2 } }
    ] as const) {
      await expect(setup.adapter.send({ ...prompt(""), mentions: [mention] }, context(setup.target, [], { binding, backendInstanceGeneration: 7, operationId: "unsupported-mention" })))
        .rejects.toMatchObject({ publicError: { code: "CODEX_MENTION_KIND_UNSUPPORTED", stateMayHaveChanged: false } });
    }
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/start")).toEqual([]);
  });

  it.each(process.platform === "win32" ? ["docs"] : ["docs", "docs\\archive"])("rechecks the selected local directory after persisting the native dispatch fence for %s", async reference => {
    const setup = await createSetup();
    const selected = join(setup.target.workspaceRoot, reference);
    await mkdir(selected);
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }));
    const owner = context(setup.target, [], { binding, backendInstanceGeneration: 7, operationId: "retired-directory" });
    const input = { ...prompt(`Summarize @${reference}/.`), mentions: [{ kind: "workspace_directory" as const, label: reference, reference }] };
    const persist = vi.fn(async () => {
      await rename(selected, join(setup.target.workspaceRoot, "original-docs"));
      await writeFile(selected, "A regular file at the selected directory's old path.");
    });
    await expect(setup.adapter.sendWithDurableNativeDispatchFence(input, owner, persist)).rejects.toMatchObject({
      publicError: { code: "CODEX_WORKSPACE_DIRECTORY_UNAVAILABLE", stateMayHaveChanged: false }
    });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(setup.fake.transport?.requests.filter(request => request.method === "turn/start")).toEqual([]);
  });

  it("admits local audio only on the exact native route and rechecks both start and steer", async () => {
    let path = "";
    const bytes = Buffer.from("native wav test");
    const blob = { id: "audio-artifact", fileName: "voice.WAV", mimeType: "audio/wav", byteLength: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex") };
    const resolveFile = vi.fn(async () => path);
    const { adapter, target, fake } = await createSetup(7, { resolveFile });
    fake.modelList = fake.modelList.map(model => ({ ...model, inputModalities: ["text", "audio"] }));
    await adapter.describe();
    expect((await adapter.listModels()).find(model => model.modelId === "gpt-test")).toMatchObject({ supportsAudio: true });
    path = join(target.workspaceRoot, "managed.wav");
    await writeFile(path, bytes);
    const base = context(target, [], { backendInstanceGeneration: 7 });
    const binding = await adapter.createSession(sessionInput(target), base);
    const input = { ...prompt("Transcribe."), files: [{ blob }] };
    const bound = { ...base, binding, operationId: "local-audio-start" };
    await adapter.send(input, bound);
    await adapter.send({ ...input, disposition: "steer" }, { ...bound, operationId: "local-audio-steer" });
    expect(resolveFile).toHaveBeenCalledTimes(4);
    expect(resolveFile).toHaveBeenCalledWith(blob, expect.objectContaining({ binding }), "audio");
    for (const method of ["turn/start", "turn/steer"]) {
      expect(fake.transport!.requests.filter(request => request.method === method)).toMatchObject([
        { params: { input: [{ type: "text", text: "Transcribe." }, { type: "localAudio", path }] } }
      ]);
    }
    resolveFile.mockResolvedValueOnce(path).mockImplementationOnce(async () => {
      await writeFile(path, Buffer.alloc(bytes.length));
      return path;
    });
    await expect(adapter.send({ ...input, disposition: "steer" }, { ...bound, operationId: "local-audio-changed" }))
      .rejects.toMatchObject({ publicError: { code: "CODEX_FILE_INTEGRITY_FAILED" } });
    expect(fake.transport!.requests.filter(request => request.method === "turn/steer")).toHaveLength(1);
  });

  it.each([
    ["old", "voice.wav", "audio/wav", false], ["different", "voice.m4a", "audio/mp4", false],
    ["video", "clip.webm", "video/webm", false], ["generic", "clip.webm", "application/octet-stream", true],
    ["mixed", "clip.webm", "application/octet-stream", false], ["truncated", "clip.webm", "application/octet-stream", false],
    ["unknown", "voice.opus", "audio/opus", false], ["supported", "voice.mp3", "audio/mpeg", true],
    ["explicit", "voice.webm", "audio/webm", true], ["ogg", "voice.ogg", "audio/ogg", true]
  ] as const)("preserves local audio file semantics for %s", async (scenario, fileName, mimeType, native) => {
    const { adapter, target, fake } = await createSetup();
    if (scenario === "old") fake.userAgent = "codex/0.166.0";
    fake.modelList = fake.modelList.map(model => ({ ...model, inputModalities: scenario === "different" ? ["text"] : ["text", "audio"] }));
    await adapter.describe();
    const prefix = "1a45dfa3874282847765626d18538067ff1654ae6b";
    const bytes = Buffer.from(prefix + (scenario === "mixed" ? "8aae83838102ae83838101"
      : scenario === "truncated" || scenario === "explicit" ? "85ae838381" : "85ae83838102"), "hex");
    const blob = { id: "voice", fileName, mimeType, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    const path = join(target.workspaceRoot, fileName);
    await writeFile(path, bytes);
    const base = context(target, [], { backendInstanceGeneration: 7 });
    const binding = await adapter.createSession(sessionInput(target), base);
    await adapter.send({ ...prompt("Read."), files: [{ blob, workspacePath: fileName }] }, { ...base, binding, operationId: "voice-" + scenario });
    const start = fake.transport!.requests.find(request => request.method === "turn/start")!.params as JsonObject;
    expect(start["input"]).toEqual(native
      ? [{ type: "text", text: "Read.", text_elements: [] }, { type: "localAudio", path }]
      : [{ type: "text", text: `Read.\n\nAttached file: ${JSON.stringify({ name: fileName, path })}`, text_elements: [] }]);
  });

  it("keeps local audio bounds inclusive and refuses disguised paths", () => {
    const file = { fileName: "speech.m4a", mimeType: "application/octet-stream", byteLength: 50 * 1024 * 1024 };
    expect(nativePromptAudioSuffix(file)).toBe(".m4a");
    for (const byteLength of [0, -1, file.byteLength + 1]) expect(nativePromptAudioSuffix({ ...file, byteLength })).toBeUndefined();
    for (const fileName of [".wav", "https://example.test/a.mp3", "voice.mp3.exe"]) {
      expect(nativePromptAudioSuffix({ ...file, fileName })).toBeUndefined();
    }
  });

  it("carries the full original two-frame GIF as a file alongside its native image preview", async () => {
    const data = Buffer.from("47494638396101000100800000000000ffffff21f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b", "hex");
    const blob = { id: "animated-artifact", fileName: "original.gif", mimeType: "image/gif", byteLength: data.length,
      sha256: createHash("sha256").update(data).digest("hex") };
    let path = "";
    const resolveFile = vi.fn(async () => path);
    const { adapter, target, fake } = await createSetup(7, { readBlob: async () => ({ data, mimeType: blob.mimeType }), resolveFile });
    path = join(target.workspaceRoot, "original.gif");
    await writeFile(path, data);
    const binding = await adapter.createSession(sessionInput(target), context(target, [], { backendInstanceGeneration: 7 }));
    const imagePrompt = { ...prompt("Read the second frame."), images: [{ blob }] };
    const owner = context(target, [], { binding, backendInstanceGeneration: 7, operationId: "full-gif-original" });
    const disabled = vi.fn(() => false);
    await expect(adapter.send(imagePrompt, { ...owner, resolveModelImageInputOverride: disabled }))
      .rejects.toMatchObject({ publicError: { code: "CODEX_MODEL_IMAGE_INPUT_DISABLED", stateMayHaveChanged: false } });
    expect(disabled).toHaveBeenCalledWith({ providerId: "openai", modelId: "gpt-test" });
    expect(fake.transport?.requests.filter(request => request.method === "turn/start")).toEqual([]);
    await adapter.send(imagePrompt, { ...owner, resolveModelImageInputOverride: () => true });
    expect(resolveFile).toHaveBeenCalledExactlyOnceWith(blob, expect.objectContaining({ binding }));
    expect(fake.transport?.requests.filter(request => request.method === "turn/start")).toMatchObject([{ params: { input: [
      { type: "text", text: `Read the second frame.\n\nAttached file: ${JSON.stringify({ name: "original.gif", path })}` },
      { type: "image", url: `data:image/gif;base64,${data.toString("base64")}` }
    ] } }]);
  });

  it("resolves a canonical Artifact through its service authority and rechecks it at native dispatch", async () => {
    const bytes = Buffer.from("canonical artifact", "utf8");
    const sourceSessionId = "session-artifact-source";
    let artifactPath = "";
    let current = true;
    const assertCurrent = vi.fn(() => { if (!current) throw new Error("retired authority"); });
    const resolveArtifactMention = vi.fn(async () => ({
      blob: {
        id: "artifact-one",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byteLength: bytes.byteLength,
        mimeType: "text/plain",
        fileName: "report.txt"
      },
      path: artifactPath,
      assertCurrent
    }));
    const setup = await createSetup(7, { resolveArtifactMention });
    artifactPath = join(setup.target.workspaceRoot, "canonical-artifact.txt");
    await writeFile(artifactPath, bytes);
    const descriptor = await setup.adapter.describe();
    expect(descriptor.capabilities.get("input.mention")).toMatchObject({
      supported: true,
      options: ["workspace_file", "workspace_directory_local", "artifact"]
    });
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, [], { backendInstanceGeneration: 7 })
    );
    const owner = context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "canonical-artifact"
    });
    await expect(setup.adapter.send({
      ...prompt("Inspect lines"),
      mentions: [{
        kind: "artifact",
        label: "Report",
        reference: "artifact-one",
        sourceSessionId,
        lineRange: { startLine: 1, endLine: 2 }
      } as unknown as MentionInput]
    }, { ...owner, operationId: "artifact-line-range" })).rejects.toMatchObject({
      publicError: { code: "CODEX_ARTIFACT_REFERENCE_INVALID", stateMayHaveChanged: false }
    });
    expect(resolveArtifactMention).not.toHaveBeenCalled();
    await setup.adapter.send({
      ...prompt("Inspect"),
      mentions: [{ kind: "artifact", label: "Report", reference: "artifact-one", sourceSessionId }]
    }, owner);
    expect(resolveArtifactMention).toHaveBeenCalledWith("artifact-one", sourceSessionId, owner, owner.signal);
    expect(assertCurrent.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(setup.fake.transport?.requests.find((request) => request.method === "turn/start")?.params).toMatchObject({
      input: [{
        type: "text",
        text: `Inspect\n\nArtifact reference: ${JSON.stringify({ name: "Report", path: artifactPath })}`,
        text_elements: []
      }]
    });
    await setup.fake.completeTurn(binding.nativeSessionId!, "done");

    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    transport.request = async (...args: Parameters<typeof transport.request>) => {
      if (args[0] === "turn/start") current = false;
      return request(...args);
    };
    await expect(setup.adapter.send({
      ...prompt("Again"),
      mentions: [{ kind: "artifact", label: "Report", reference: "artifact-one", sourceSessionId }]
    }, { ...owner, operationId: "retired-artifact" })).rejects.toMatchObject({
      message: "The referenced Artifact changed in its source task while input was prepared.",
      publicError: { code: "CODEX_ARTIFACT_UNAVAILABLE", stateMayHaveChanged: false }
    });
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/start")).toHaveLength(1);
  });

  it("rejects an Artifact whose service-owned file no longer matches its immutable digest", async () => {
    const expected = Buffer.from("expected", "utf8");
    let artifactPath = "";
    const setup = await createSetup(7, {
      resolveArtifactMention: async () => ({
        blob: {
          id: "artifact-tampered",
          sha256: createHash("sha256").update(expected).digest("hex"),
          byteLength: expected.byteLength,
          mimeType: "text/plain"
        },
        path: artifactPath,
        assertCurrent: () => undefined
      })
    });
    artifactPath = join(setup.target.workspaceRoot, "tampered-artifact.txt");
    await writeFile(artifactPath, "tampered", "utf8");
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, [], { backendInstanceGeneration: 7 })
    );
    await expect(setup.adapter.send({
      ...prompt("Inspect"),
      mentions: [{
        kind: "artifact",
        label: "Report",
        reference: "artifact-tampered",
        sourceSessionId: "session-artifact-source"
      }]
    }, context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "tampered-artifact"
    }))).rejects.toMatchObject({
      publicError: { code: "CODEX_FILE_INTEGRITY_FAILED", stateMayHaveChanged: false }
    });
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/start")).toEqual([]);
  });

  it.each(process.platform === "win32" ? ["notes.txt"] : ["notes.txt", "..notes\\original.txt"])("probes stable account/models, drains pre-subscription events, and translates a complete turn with %s", async reference => {
    const setup = await createSetup();
    setup.fake.emitNameBeforeStartResponse = true;
    const descriptor = await setup.adapter.describe();
    expect(descriptor).toMatchObject({
      id: "codex-test",
      adapterKind: "codex",
      instanceGeneration: 7,
      version: "0.177.0",
      health: "healthy",
      authenticationState: "authenticated"
    });
    expect(descriptor.models).toHaveLength(1);
    expect(descriptor.capabilities.size).toBe(CAPABILITIES.length);
    expect(descriptor.capabilities.get("input.mention")).toMatchObject({ supported: true, options: ["workspace_file", "workspace_directory_local"] });
    expect(descriptor.capabilities.get("session.catalog")?.supported).toBe(true);
    expect(descriptor.capabilities.get("turn.steer")?.supported).toBe(true);
    expect(descriptor.capabilities.get("model.effort")?.supported).toBe(true);
    expect(descriptor.capabilities.get("model.fast_mode")?.supported).toBe(true);
    expect(descriptor.capabilities.get("provider.account_usage")?.supported).toBe(true);
    expect(descriptor.capabilities.get("review.isolated")).toMatchObject({
      supported: true
    });
    expect(descriptor.capabilities.get("plan_mode")?.supported).toBe(true);
    expect(descriptor.capabilities.get("background.tasks")?.supported).toBe(true);
    expect(descriptor.capabilities.get("subagents.list")?.supported).toBe(true);
    expect(descriptor.capabilities.get("subagents.detail")?.supported).toBe(true);
    expect(descriptor.capabilities.get("subagents.transcript")?.supported).toBe(true);
    expect(descriptor.capabilities.get("subagents.stop")).toMatchObject({
      supported: false,
      reason: "not_implemented"
    });
    expect(descriptor.providers).toEqual([expect.objectContaining({
      accessKind: "subscription",
      accessProduct: "ChatGPT",
      providesModelPricing: true
    })]);
    const initialize = setup.fake.transport?.requests.find((request) => request.method === "initialize");
    expect(initialize?.params).toMatchObject({ capabilities: { experimentalApi: true, requestAttestation: false } });
    expect(setup.fake.transport?.notifications).toContainEqual({ method: "initialized" });

    const events: EventPayload[] = [];
    const createContext = context(setup.target, events, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), createContext);
    expect(events).toContainEqual({ type: "session_changed" });

    const attachmentPath = join(setup.target.workspaceRoot, reference);
    await writeFile(attachmentPath, "notes", "utf8");
    const sendContext = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "operation-one"
    });
    await setup.adapter.send({
      text: "work on this",
      images: [],
      files: [{
        blob: { id: "blob-file", sha256: createHash("sha256").update("notes").digest("hex"), byteLength: 5, mimeType: "text/plain", fileName: "notes\"\n.txt" },
        workspacePath: reference
      }],
      mentions: [{ kind: "workspace_file", label: "Notes\"\nreference", reference }],
      disposition: "prompt"
    }, sendContext);
    const turnStart = setup.fake.transport?.requests.find((request) => request.method === "turn/start");
    expect(turnStart?.params).toMatchObject({ clientUserMessageId: "operation-one" });
    expect((turnStart?.params as JsonObject | undefined)?.["input"]).toEqual([{
      type: "text",
      text: [
        "work on this",
        `Attached file: ${JSON.stringify({ name: "notes\"\n.txt", path: attachmentPath })}`,
        `Workspace file reference: ${JSON.stringify({ name: "Notes\"\nreference", path: attachmentPath })}`
      ].join("\n\n"),
      text_elements: []
    }]);
    expect(JSON.stringify((turnStart?.params as JsonObject | undefined)?.["input"])).not.toContain('"type":"mention"');

    await setup.fake.completeTurn(binding.nativeSessionId!, "hello from fake");
    expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", delta: "hello from fake" }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "message_complete",
      role: "assistant",
      nativeHistory: { identity: { entryId: "item-turn-1" } }
    }));
    expect(events).toContainEqual(expect.objectContaining({ type: "usage" }));
    expect(events.at(-1)).toEqual({ type: "done", outcome: "completed" });
  });

  it("enriches only runtime-returned GPT-6 models and default-hides the superseded family", async () => {
    const setup = await createSetup();
    const nativeModel = (model: string, displayName: string, efforts = ["high"]): JsonObject => ({
      id: `record-${model}`,
      model,
      displayName,
      hidden: false,
      supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort, description: "" })),
      defaultReasoningEffort: "high",
      inputModalities: ["text", "image"],
      serviceTiers: [{ id: "default", name: "Default", description: "" }],
      defaultServiceTier: "default",
      isDefault: model === "gpt-6.1-sol"
    });
    setup.fake.modelList = [
      nativeModel("gpt-6.3-astra", "GPT-6.3 Astra", ["high", "ultra"]),
      nativeModel("gpt-6.2-sol", "GPT-6.2 Sol", ["high", "ultra"]),
      nativeModel("gpt-6.1-sol", "GPT-6.1 Sol"),
      nativeModel("gpt-6.1-terra", "GPT-6.1 Terra"),
      nativeModel("gpt-6-sol", "GPT-6 Sol"),
      nativeModel("gpt-6-luna", "GPT-6 Luna"),
      { ...nativeModel("gpt-6.2-cyber", "GPT-6.2 Cyber", []), inputModalities: ["text"] },
      nativeModel("gpt-6-cyber", "GPT-6 Cyber", []),
      nativeModel("gpt-5.6-sol", "GPT-5.6 Sol")
    ];

    const descriptor = await setup.adapter.describe();
    expect(descriptor.models.find(model => model.modelId === "gpt-6.3-astra")).toMatchObject({
      contextWindow: 272_000, maxOutputTokens: 128_000, contextWindowSource: "estimated",
      thinkingLevels: ["high", "ultra"], defaultEffort: "high", supportsFastMode: false, supportsUltrafastMode: false
    });
    const sol = descriptor.models.find((model) => model.modelId === "gpt-6.2-sol")!;
    expect(sol).toMatchObject({
      contextWindow: 500_000,
      maxOutputTokens: 128_000,
      contextWindowSource: "estimated",
      thinkingLevels: ["high", "ultra"],
      defaultEffort: "high",
      supportsFastMode: false,
      supportsUltrafastMode: false
    });
    expect(modelTokenPricesAt(sol, { at: Date.UTC(2026, 10, 17), inputTokens: 272_000 }))
      .toMatchObject({ currencyCode: "USD", cost: { input: 2, output: 10 } });
    expect(modelTokenPricesAt(sol, { at: Date.UTC(2026, 10, 17), inputTokens: 272_001 }))
      .toMatchObject({ currencyCode: "USD", cost: { input: 4, output: 15 } });
    expect(descriptor.models.find((model) => model.modelId === "gpt-6.1-sol")).toMatchObject({
      contextWindow: 500_000,
      maxOutputTokens: 128_000,
      supportsFastMode: false,
      declaredSupportsFastMode: false,
      defaultVisible: true,
      cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      pricing: { currencyCode: "USD", source: "providerReference", tariffs: expect.arrayContaining([
        expect.objectContaining({ variant: "standard" }), expect.objectContaining({ variant: "fast" })
      ]) }
    });
    expect(descriptor.models.find((model) => model.modelId === "gpt-6-sol")?.cost)
      .toEqual({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
    expect(descriptor.models.find((model) => model.modelId === "gpt-6-luna")?.cost)
      .toEqual({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 });
    expect(descriptor.models.find((model) => model.modelId === "gpt-6.1-terra"))
      .toMatchObject({ contextWindow: 272_000, maxOutputTokens: 128_000, thinkingLevels: ["high"] });
    const cyber = descriptor.models.find(model => model.modelId === "gpt-6.2-cyber")!;
    expect(cyber).toMatchObject({ contextWindow: 272_000, maxOutputTokens: 128_000, thinkingLevels: [],
      defaultVisible: false, supportsImages: false });
    expect(modelTokenPricesAt(cyber, { at: Date.UTC(2026, 11, 21), inputTokens: 272_000 })).toEqual({
      currencyCode: "USD", cost: { input: 40, output: 200, cacheRead: 2, cacheWrite: 50 }
    });
    expect(descriptor.models.find((model) => model.modelId === "gpt-6-cyber"))
      .toMatchObject({ contextWindow: 272_000, maxOutputTokens: 128_000, thinkingLevels: [], defaultVisible: false });
    expect(descriptor.models.find((model) => model.modelId === "gpt-5.6-sol"))
      .toMatchObject({ defaultVisible: false });
    expect(descriptor.models.some((model) => model.modelId === "gpt-6.2-astra")).toBe(false);
  });

  it("continues an existing yielded exec cell without publishing an intermediate product terminal", async () => {
    const setup = await createSetup();
    await setup.adapter.describe();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const owner = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "yield-owner"
    });
    await setup.adapter.send(prompt("run the check"), owner);
    const thread = setup.fake.threads.get(binding.nativeSessionId!)!;
    const origin = thread.turns.at(-1)!;
    const originTurnId = String(origin["id"]);
    const yielded = {
      id: "yielded-command",
      type: "commandExecution",
      command: "pnpm check",
      status: "completed",
      aggregatedOutput: "Script running with cell ID 226\nWall time 10.0 seconds\nOutput:\n"
    };
    (origin["items"] as JsonObject[]).push(yielded);
    await setup.fake.transport!.emitNotification("item/completed", {
      threadId: binding.nativeSessionId!, turnId: originTurnId, item: yielded
    });
    origin["status"] = "completed";
    thread.status = { type: "idle" };
    await setup.fake.transport!.emitNotification("turn/completed", {
      threadId: binding.nativeSessionId!, turn: origin
    });

    await vi.waitFor(() => expect(setup.fake.transport!.requests
      .filter((request) => request.method === "turn/start")).toHaveLength(2));
    expect(events.filter((event) => event.type === "done")).toEqual([]);
    const continuationRequest = setup.fake.transport!.requests
      .filter((request) => request.method === "turn/start").at(-1)!;
    expect((continuationRequest.params as JsonObject)["clientUserMessageId"])
      .toMatch(/^joko-internal-yield:v1:[0-9a-f]{64}:1$/);
    expect((continuationRequest.params as JsonObject)["clientUserMessageId"]).not.toBe("yield-owner");
    expect(JSON.stringify((continuationRequest.params as JsonObject)["input"]))
      .toContain("Do not rerun the command");

    const continuation = thread.turns.at(-1)!;
    const continuationTurnId = String(continuation["id"]);
    const settled = {
      id: "wait-for-yielded-command",
      type: "function_call",
      name: "wait",
      arguments: JSON.stringify({ cell_id: "226" }),
      content: [{ type: "output_text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }]
    };
    (continuation["items"] as JsonObject[]).push(settled);
    await setup.fake.transport!.emitNotification("item/completed", {
      threadId: binding.nativeSessionId!, turnId: continuationTurnId, item: settled
    });
    continuation["status"] = "completed";
    thread.status = { type: "idle" };
    await setup.fake.transport!.emitNotification("turn/completed", {
      threadId: binding.nativeSessionId!, turn: continuation
    });

    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "completed" }
    ]);
    await expect(setup.adapter.inspectSession(binding, owner)).resolves.toMatchObject({ streaming: false });
  });

  it("keeps the yielded-product gap busy and preserves the originating execution controls", async () => {
    const setup = await createSetup();
    await setup.adapter.describe();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const owner = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "yield-controls-owner"
    });
    await setup.adapter.setPlanMode(true, { ...owner, operationId: "enable-plan-before-yield" });
    await setup.adapter.send(prompt("run in the fixed mode"), owner);
    await completeCurrentTurnWithYield(setup.fake, binding.nativeSessionId!);
    await vi.waitFor(() => expect(setup.fake.transport!.requests
      .filter((request) => request.method === "turn/start")).toHaveLength(2));

    const busy = { publicError: { code: "CODEX_YIELD_CONTINUATION_ACTIVE", stateMayHaveChanged: false } };
    await expect(setup.adapter.send(prompt("replacement"), {
      ...owner,
      operationId: "replacement-during-yield"
    })).rejects.toMatchObject(busy);
    await expect(setup.adapter.send({ ...prompt("steer"), disposition: "steer" }, {
      ...owner,
      operationId: "steer-during-yield"
    })).rejects.toMatchObject(busy);
    await expect(setup.adapter.setModel("openai", "gpt-test", {
      ...owner,
      operationId: "model-during-yield"
    })).rejects.toMatchObject(busy);
    await expect(setup.adapter.setPermissionMode("bypassPermissions", {
      ...owner,
      operationId: "permission-during-yield"
    })).rejects.toMatchObject(busy);
    await expect(setup.adapter.setPlanMode(false, {
      ...owner,
      operationId: "plan-during-yield"
    })).rejects.toMatchObject(busy);

    const continuation = setup.fake.transport!.requests
      .filter((request) => request.method === "turn/start").at(-1)!;
    expect(continuation.params).toMatchObject({
      model: "gpt-test",
      collaborationMode: { mode: "plan" },
      sandboxPolicy: { type: "workspaceWrite" }
    });
    await completeCurrentYieldWait(setup.fake, binding.nativeSessionId!);
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "completed" }
    ]);
  });

  it("reserves only the exact adapter-private continuation operation identity", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const exact = `joko-internal-yield:v1:${"a".repeat(64)}:1`;
    await expect(setup.adapter.send(prompt("must stay public"), context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: exact
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_OPERATION_ID_RESERVED" } });
    expect(setup.fake.transport!.requests.filter((request) => request.method === "turn/start")).toEqual([]);

    const nearPrefix = `joko-internal-yield:v1:${"b".repeat(64)}:3`;
    await setup.adapter.send(prompt("ordinary operation"), context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: nearPrefix
    }));
    expect(setup.fake.transport!.requests.find((request) => request.method === "turn/start")?.params)
      .toMatchObject({ clientUserMessageId: nearPrefix });
    await setup.fake.completeTurn(binding.nativeSessionId!);
  });

  it("does not let foreign root notifications take ownership from a starting yield continuation", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const owner = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "yield-foreign-owner"
    });
    await setup.adapter.send(prompt("run once"), owner);
    const transport = setup.fake.transport!;
    const nativeRequest = transport.request.bind(transport);
    let releaseContinuation!: () => void;
    let markContinuationEntered!: () => void;
    const continuationRelease = new Promise<void>((resolve) => { releaseContinuation = resolve; });
    const continuationEntered = new Promise<void>((resolve) => { markContinuationEntered = resolve; });
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const clientId = (params as JsonObject | undefined)?.["clientUserMessageId"];
      if (method === "turn/start" && typeof clientId === "string" && clientId.startsWith("joko-internal-yield:v1:")) {
        markContinuationEntered();
        await continuationRelease;
      }
      return nativeRequest(method, params, options);
    });

    await completeCurrentTurnWithYield(setup.fake, binding.nativeSessionId!);
    await continuationEntered;
    await transport.emitNotification("turn/started", {
      threadId: binding.nativeSessionId!,
      turn: { id: "foreign-turn", status: "inProgress", items: [], error: null }
    });
    await transport.emitNotification("turn/completed", {
      threadId: binding.nativeSessionId!,
      turn: {
        id: "foreign-turn",
        status: "completed",
        items: [{ id: "foreign-user", type: "userMessage", clientId: "foreign-operation", content: [] }],
        error: null
      }
    });
    expect(events.filter((event) => event.type === "done")).toEqual([]);

    releaseContinuation();
    await vi.waitFor(() => expect(transport.requests
      .filter((request) => request.method === "turn/start")).toHaveLength(2));
    await completeCurrentYieldWait(setup.fake, binding.nativeSessionId!);
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "completed" }
    ]);
  });

  it("settles a private completion before its start response and schedules the bounded alive retry", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const owner = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "yield-early-terminal-owner"
    });
    await setup.adapter.send(prompt("run once"), owner);
    const transport = setup.fake.transport!;
    const nativeRequest = transport.request.bind(transport);
    let intercepted = false;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const record = params as JsonObject | undefined;
      const clientId = record?.["clientUserMessageId"];
      if (!intercepted && method === "turn/start" && typeof clientId === "string"
        && clientId.startsWith("joko-internal-yield:v1:")) {
        intercepted = true;
        const requestOptions = options ?? {};
        requestOptions.beforeDispatch?.();
        transport.requests.push({ method, params, options: requestOptions });
        const thread = setup.fake.threads.get(binding.nativeSessionId!)!;
        const turn: JsonObject = {
          id: "private-completed-before-response",
          status: "completed",
          items: [
            { id: "private-early-user", type: "userMessage", clientId, content: record?.["input"] ?? [] },
            {
              id: "private-early-wait",
              type: "function_call",
              name: "wait",
              arguments: JSON.stringify({ cell_id: "226" }),
              content: [{
                type: "output_text",
                text: "Script running with cell ID 226\nWall time 2.0 seconds\nOutput:\n"
              }]
            }
          ],
          error: null
        };
        thread.turns.push(turn);
        thread.status = { type: "idle" };
        await transport.emitNotification("turn/completed", { threadId: thread.id, turn });
        return { turn };
      }
      return nativeRequest(method, params, options);
    });

    await completeCurrentTurnWithYield(setup.fake, binding.nativeSessionId!);
    await vi.waitFor(() => expect(transport.requests
      .filter((request) => request.method === "turn/start")).toHaveLength(3));
    const privateIds = transport.requests
      .filter((request) => request.method === "turn/start")
      .map((request) => (request.params as JsonObject)["clientUserMessageId"])
      .filter((value): value is string => typeof value === "string" && value.startsWith("joko-internal-yield:v1:"));
    expect(privateIds).toEqual([
      expect.stringMatching(/:1$/),
      expect.stringMatching(/:2$/)
    ]);
    expect(events.filter((event) => event.type === "done")).toEqual([]);
    await completeCurrentYieldWait(setup.fake, binding.nativeSessionId!);
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "completed" }
    ]);
  });

  it("stops an active yielded continuation with one authoritative aborted terminal", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const owner = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "yield-stop-owner"
    });
    await setup.adapter.send(prompt("run once"), owner);
    await completeCurrentTurnWithYield(setup.fake, binding.nativeSessionId!);
    await vi.waitFor(() => expect(setup.fake.transport!.requests
      .filter((request) => request.method === "turn/start")).toHaveLength(2));
    const continuation = setup.fake.threads.get(binding.nativeSessionId!)!.turns.at(-1)!;
    const continuationTurnId = String(continuation["id"]);

    await setup.adapter.abort(owner);
    expect(setup.fake.transport!.requests.findLast((request) => request.method === "turn/interrupt")?.params)
      .toMatchObject({ threadId: binding.nativeSessionId, turnId: continuationTurnId });
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "aborted" }
    ]);

    continuation["status"] = "interrupted";
    await setup.fake.transport!.emitNotification("turn/completed", {
      threadId: binding.nativeSessionId!,
      turn: continuation
    });
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "aborted" }
    ]);
  });

  it("does not schedule another yielded attempt while Stop awaits the interrupt acknowledgement", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const owner = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "yield-stop-ack-race-owner"
    });
    await setup.adapter.send(prompt("run once"), owner);
    await completeCurrentTurnWithYield(setup.fake, binding.nativeSessionId!);
    await vi.waitFor(() => expect(setup.fake.transport!.requests
      .filter((request) => request.method === "turn/start")).toHaveLength(2));

    const transport = setup.fake.transport!;
    const nativeRequest = transport.request.bind(transport);
    let markInterruptEntered!: () => void;
    let releaseInterrupt!: () => void;
    const interruptEntered = new Promise<void>((resolve) => { markInterruptEntered = resolve; });
    const interruptRelease = new Promise<void>((resolve) => { releaseInterrupt = resolve; });
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      if (method === "turn/interrupt") {
        markInterruptEntered();
        await interruptRelease;
      }
      return nativeRequest(method, params, options);
    });

    const stopping = setup.adapter.abort(owner);
    await interruptEntered;
    await completeCurrentYieldWait(setup.fake, binding.nativeSessionId!, "226", true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(transport.requests.filter((request) => request.method === "turn/start")).toHaveLength(2);
    expect(events.filter((event) => event.type === "done")).toEqual([]);

    releaseInterrupt();
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(transport.requests.filter((request) => request.method === "turn/start")).toHaveLength(2);
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "aborted" }
    ]);
  });

  it("waits for an accepted continuation start identity before completing Stop", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const owner = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "yield-stop-starting-owner"
    });
    await setup.adapter.send(prompt("run once"), owner);
    const transport = setup.fake.transport!;
    const nativeRequest = transport.request.bind(transport);
    let releaseStart!: () => void;
    let markStartEntered!: () => void;
    const startRelease = new Promise<void>((resolve) => { releaseStart = resolve; });
    const startEntered = new Promise<void>((resolve) => { markStartEntered = resolve; });
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const clientId = (params as JsonObject | undefined)?.["clientUserMessageId"];
      if (method === "turn/start" && typeof clientId === "string" && clientId.startsWith("joko-internal-yield:v1:")) {
        markStartEntered();
        await startRelease;
      }
      return nativeRequest(method, params, options);
    });

    await completeCurrentTurnWithYield(setup.fake, binding.nativeSessionId!);
    await startEntered;
    const stopping = setup.adapter.abort(owner);
    expect(events.filter((event) => event.type === "done")).toEqual([]);
    releaseStart();
    await stopping;
    expect(setup.fake.transport!.requests.findLast((request) => request.method === "turn/interrupt")?.params)
      .toMatchObject({ threadId: binding.nativeSessionId, turnId: "turn-2" });
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "aborted" }
    ]);
  });

  it.each([false, true])("fails closed without an aborted terminal when a yielded Stop acknowledgement is unknown (soft=%s)", async soft => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const owner = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "yield-stop-unknown-owner"
    });
    await setup.adapter.send(prompt("run once"), owner);
    await completeCurrentTurnWithYield(setup.fake, binding.nativeSessionId!);
    await vi.waitFor(() => expect(setup.fake.transport!.requests
      .filter((request) => request.method === "turn/start")).toHaveLength(2));
    const transport = setup.fake.transport!;
    const nativeRequest = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      if (method === "turn/interrupt") {
        options?.beforeDispatch?.();
        transport.requests.push({ method, params, options: options ?? {} });
        throw new TransportFault("request_timeout", "interrupt acknowledgement lost", {
          stateMayHaveChanged: true
        });
      }
      return nativeRequest(method, params, options);
    });

    await expect(setup.adapter.abort({ ...owner, ...(soft && { gracefulStop: true as const }) })).rejects.toMatchObject({
      publicError: { code: "CODEX_YIELD_CONTINUATION_STOP_UNKNOWN", stateMayHaveChanged: true }
    });
    if (soft) {
      expect(events.filter(event => event.type === "done" || event.type === "error" && event.terminal)).toEqual([]);
      expect(setup.fake.transport).toBe(transport);
      expect(transport.requests.filter(request => request.method === "turn/interrupt")).toHaveLength(1);
      return;
    }
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "failed" }
    ]);
    expect(events.filter((event) => event.type === "error" && event.terminal)).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: "CODEX_YIELD_CONTINUATION_STOP_UNKNOWN" }) })
    ]);
  });

  it("retires an awaiting yielded gap exactly once when native authentication is revoked", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const owner = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "yield-auth-gap-owner"
    });
    await setup.adapter.send(prompt("run once"), owner);
    const thread = setup.fake.threads.get(binding.nativeSessionId!)!;
    const turn = thread.turns.at(-1)!;
    const turnId = String(turn["id"]);
    const yielded = {
      id: "yield-auth-gap-command",
      type: "commandExecution",
      status: "completed",
      aggregatedOutput: "Script running with cell ID 226\nWall time 1.0 seconds\nOutput:\n"
    };
    (turn["items"] as JsonObject[]).push(yielded);
    await setup.fake.transport!.emitNotification("item/completed", {
      threadId: binding.nativeSessionId!, turnId, item: yielded
    });
    turn["status"] = "completed";
    thread.status = { type: "idle" };
    await setup.fake.transport!.emitNotification("turn/completed", {
      threadId: binding.nativeSessionId!, turn
    });
    await setup.adapter.revokeProviderAuthentication("openai");

    expect(events.filter((event) => event.type === "error" && event.terminal)).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: "CODEX_PROVIDER_AUTHENTICATION_REVOKED" }) })
    ]);
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "failed" }
    ]);
    expect(setup.fake.transport!.requests.filter((request) => {
      const clientId = (request.params as JsonObject | undefined)?.["clientUserMessageId"];
      return request.method === "turn/start" && typeof clientId === "string"
        && clientId.startsWith("joko-internal-yield:v1:");
    })).toEqual([]);
  });

  it("reconciles a lost turn/start response by clientUserMessageId without retrying", async () => {
    const setup = await createSetup();
    await setup.adapter.describe();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    setup.fake.timeoutNextTurnStart = true;
    await expect(setup.adapter.send({
      text: "lost response",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "durable-operation-lost-response"
    }))).resolves.toBeUndefined();
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/start")).toHaveLength(1);
    expect(setup.fake.threads.get(binding.nativeSessionId!)?.turns).toHaveLength(1);
    expect(setup.fake.transport?.requests.some((request) => request.method === "thread/read")).toBe(true);
  });

  it("keeps native completion events on the active dispatch context after inspection and history reads", async () => {
    const setup = await createSetup();
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, [], { backendInstanceGeneration: 7 })
    );
    const dispatchEvents: EventPayload[] = [];
    const dispatchContext = context(setup.target, dispatchEvents, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "active-dispatch"
    });
    await setup.adapter.send(prompt("keep the dispatch owner"), dispatchContext);

    const inspectEvents: EventPayload[] = [];
    await expect(setup.adapter.inspectSession(binding, context(setup.target, inspectEvents, {
      binding,
      backendInstanceGeneration: 7
    }))).resolves.toMatchObject({ streaming: true });
    const historyEvents: EventPayload[] = [];
    await setup.adapter.getNativeHistoryProjection(context(setup.target, historyEvents, {
      binding,
      backendInstanceGeneration: 7
    }));

    await setup.fake.completeTurn(binding.nativeSessionId!, "owned completion");

    expect(dispatchEvents).toContainEqual(expect.objectContaining({ type: "text_delta", delta: "owned completion" }));
    expect(dispatchEvents).toContainEqual(expect.objectContaining({ type: "message_complete", role: "assistant" }));
    expect(dispatchEvents).toContainEqual(expect.objectContaining({ type: "usage" }));
    expect(dispatchEvents.at(-1)).toEqual({ type: "done", outcome: "completed" });
    expect(inspectEvents).toEqual([]);
    expect(historyEvents).toEqual([]);
  });

  it("keeps an accepted send unknown when its complete history lookup becomes stale without resending input", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    setup.fake.timeoutNextTurnStart = true;
    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const result = await request(method, params, options);
      if (method === "thread/turns/list") await transport.emitNotification("thread/reverted", { threadId: binding.nativeSessionId! });
      return result;
    });
    await expect(setup.adapter.send(prompt("Keep the unconfirmed input"), context(setup.target, events, {
      binding, backendInstanceGeneration: 7, operationId: "unconfirmed-paginated-send"
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_DISPATCH_UNKNOWN", stateMayHaveChanged: true, retryable: false } });
    expect(transport.requests.filter((value) => value.method === "turn/start")).toHaveLength(1);
    expect(transport.requests.filter((value) => value.method === "turn/steer")).toHaveLength(0);
    expect(setup.fake.threads.get(binding.nativeSessionId!)!.turns).toHaveLength(1);
  });

  it("reconciles a malformed accepted turn/start response through the durable client id", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    setup.fake.malformedNextTurnStartResponse = true;
    await expect(setup.adapter.send({
      text: "malformed accepted response",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "malformed-response-reconciled"
    }))).resolves.toBeUndefined();
    expect(setup.fake.transport?.requests.some((request) => request.method === "thread/read")).toBe(true);
  });

  it("classifies an unprovable malformed accepted response as dispatch unknown", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    setup.fake.malformedNextTurnStartResponse = true;
    setup.fake.dropNextTurnClientId = true;
    await expect(setup.adapter.send({
      text: "unprovable accepted response",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "malformed-response-unknown"
    }))).rejects.toMatchObject({
      publicError: { code: "CODEX_DISPATCH_UNKNOWN", stateMayHaveChanged: true, retryable: false }
    });
  });

  it("does not reconcile an accepted response against a foreign native thread", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    setup.fake.malformedNextTurnStartResponse = true;
    setup.fake.nextThreadReadOverride = {
      id: "foreign-thread",
      cwd: setup.target.workspaceRoot,
      turns: [{
        id: "foreign-turn",
        status: "inProgress",
        items: [{
          type: "userMessage",
          id: "foreign-message",
          clientId: "foreign-reconciliation"
        }]
      }]
    };
    await expect(setup.adapter.send({
      text: "do not trust a foreign thread",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "foreign-reconciliation"
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_DISPATCH_UNKNOWN" } });
  });

  it("does not revive a turn completed before the turn/start response", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const active = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "terminal-before-response"
    });
    setup.fake.completeTurnBeforeStartResponse = true;
    await setup.adapter.send({
      text: "complete before response",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, active);
    expect(events.filter((event) => event.type === "done")).toEqual([{ type: "done", outcome: "completed" }]);

    await setup.adapter.abort(active);
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/interrupt")).toHaveLength(0);
  });

  it("defaults an unowned server approval to the stable safe cancel decision", async () => {
    const setup = await createSetup();
    await setup.host.ensureStarted();
    const threadId = "unowned-thread";
    setup.fake.threads.set(threadId, {
      id: threadId,
      historyMode: "paginated",
      cwd: setup.target.workspaceRoot,
      name: null,
      turns: [],
      status: { type: "idle" },
      createdAt: 1,
      updatedAt: 1,
      config: {},
      memoryEnabled: setup.fake.nativeMemoryEnabled
    });
    await expect(setup.fake.requestCommandApproval(threadId, "turn-unowned")).resolves.toEqual({ decision: "cancel" });
  });

  it("never fabricates a denial decision excluded by availableDecisions", async () => {
    const setup = await createSetup();
    await setup.host.ensureStarted();
    const threadId = "unowned-restricted-thread";
    setup.fake.threads.set(threadId, {
      id: threadId,
      historyMode: "paginated",
      cwd: setup.target.workspaceRoot,
      name: null,
      turns: [],
      status: { type: "idle" },
      createdAt: 1,
      updatedAt: 1,
      config: {},
      memoryEnabled: setup.fake.nativeMemoryEnabled
    });
    await expect(setup.fake.requestCommandApproval(threadId, "turn-unowned", ["accept"]))
      .rejects.toMatchObject({ rpcCode: -32602 });
  });

  it("rechecks Backend instance generation after a pending approval decision", async () => {
    let releaseDecision: ((decision: InteractionDecision) => void) | undefined;
    let interactionStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { interactionStarted = resolve; });
    const setup = await createSetup(11);
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 11 })
    );
    const decisionContext = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 11,
      operationId: "approval-generation",
      requestInteraction: async () => {
        interactionStarted?.();
        return new Promise<InteractionDecision>((resolve) => { releaseDecision = resolve; });
      }
    });
    await setup.adapter.send({
      text: "start an approval turn",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, decisionContext);
    const approval = setup.fake.requestCommandApproval(binding.nativeSessionId!, "turn-1");
    await started;

    Object.defineProperty(decisionContext, "backendInstanceGeneration", { value: 12 });
    releaseDecision?.({ kind: "selected", value: "allow_once" });
    await expect(approval).resolves.toEqual({ decision: "cancel" });
  });

  it("shows the original file-change item in a Codex approval and keeps other items separate", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const requestInteraction = vi.fn<AdapterContext["requestInteraction"]>(async () => ({ kind: "selected", value: "allow_once" }));
    const binding = await setup.adapter.createSession(sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 }));
    await setup.adapter.send(prompt("Update the report"), context(setup.target, events, {
      binding, backendInstanceGeneration: 7, operationId: "file-change-approval", requestInteraction
    }));
    const threadId = binding.nativeSessionId!;
    const transport = setup.fake.transport!;
    const turnId = "turn-1", itemId = "report-patch";
    const secret = "ghp_123456789012345678901234567890";
    await transport.emitNotification("item/started", { threadId, turnId, item: {
      type: "fileChange", id: itemId, status: "inProgress",
      changes: [{ path: "report.txt", kind: { type: "update", move_path: "reports/report.txt" },
        diff: `-previous\n+replacement\n+token=${secret}` }]
    } });
    const approval = { threadId, turnId, itemId, reason: "Update the report" };
    await expect(transport.requestFromServer("item/fileChange/requestApproval", approval)).resolves.toEqual({ decision: "accept" });
    expect(requestInteraction).toHaveBeenNthCalledWith(1, expect.objectContaining({
      kind: "permission", summary: "move: report.txt -> reports/report.txt\n\nreport.txt\n-previous\n+replacement\n+token=[REDACTED]\n\nUpdate the report"
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));

    await expect(transport.requestFromServer("item/fileChange/requestApproval", { ...approval, itemId: "other-item" }))
      .resolves.toEqual({ decision: "accept" });
    expect(requestInteraction).toHaveBeenNthCalledWith(2, expect.objectContaining({
      kind: "permission", summary: "Update the report"
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    await setup.fake.completeTurn(threadId);
  });

  it("shows the active native permission scope and denies retired or undisplayable requests", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const requestInteraction = vi.fn<AdapterContext["requestInteraction"]>(async () => ({ kind: "selected", value: "allow_once" }));
    const base = context(setup.target, events, { backendInstanceGeneration: 7, requestInteraction });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), base);
    const threadId = binding.nativeSessionId!;
    const transport = setup.fake.transport!;
    try {
      await setup.adapter.send(prompt("Read the selected reports"), { ...base, binding, operationId: "runtime-permission" });
      const permissions = { fileSystem: { read: null, write: null, entries: [
        { access: "read", path: { type: "path", path: "/source/read-only/reports" } }
      ] } };
      const request = { threadId, turnId: "turn-1", itemId: "read-reports", permissions,
        cwd: "/source/work", reason: "Read the selected reports" };
      const method = "item/permissions/requestApproval";
      const denied = { permissions: {}, scope: "turn" };
      await expect(transport.requestFromServer(method, { ...request, turnId: "retired-turn" })).resolves.toEqual(denied);
      await expect(transport.requestFromServer(method, { ...request, itemId: "unknown-scope", permissions: {
        fileSystem: { entries: [{ access: "read", path: { type: "unsupported" } }] }
      } })).resolves.toEqual(denied);
      expect(requestInteraction).not.toHaveBeenCalled();

      await expect(transport.requestFromServer(method, request)).resolves.toEqual({ permissions, scope: "turn" });
      expect(requestInteraction).toHaveBeenCalledOnce();
      expect(requestInteraction).toHaveBeenCalledWith(expect.objectContaining({
        kind: "permission", toolName: "permissions", choices: ["allow_once", "deny_once"],
        summary: "Read /source/read-only/reports\n\nScope\nThis turn\n\nWorking directory\n/source/work\n\nReason\nRead the selected reports"
      }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
      await setup.fake.completeTurn(threadId);
    } finally { await setup.adapter.dispose(); }
  });

  it("refuses secret native user input without opening a durable Interaction", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    let interactionCount = 0;
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const active = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "secret-question-turn",
      requestInteraction: async () => {
        interactionCount += 1;
        return { kind: "question", answers: { secret: { kind: "text", value: "must-not-be-persisted" } } };
      }
    });
    await setup.adapter.send({
      text: "request a credential",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, active);

    await expect(setup.fake.requestUserInput(binding.nativeSessionId!, "turn-1", [{
      id: "secret",
      question: "Token?",
      isSecret: true
    }])).resolves.toEqual({ answers: { secret: { answers: [] } } });
    expect(interactionCount).toBe(0);
  });

  it("fails closed when the app-server resolves a pending approval before the user", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    let releaseDecision: ((decision: InteractionDecision) => void) | undefined;
    let interactionSignal: AbortSignal | undefined;
    let interactionStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { interactionStarted = resolve; });
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const active = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "resolved-approval-turn",
      requestInteraction: async (_interaction, requestOptions) => {
        interactionSignal = requestOptions?.signal;
        interactionStarted?.();
        return new Promise<InteractionDecision>((resolve) => { releaseDecision = resolve; });
      }
    });
    await setup.adapter.send({
      text: "start a pending approval",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, active);
    const approval = setup.fake.requestCommandApproval(binding.nativeSessionId!, "turn-1");
    await started;
    const requestId = setup.fake.transport?.lastServerRequestId;
    expect(requestId).toBeDefined();
    await setup.fake.resolveServerRequest(binding.nativeSessionId!, requestId!);
    await expect(approval).resolves.toEqual({ decision: "cancel" });
    expect(interactionSignal?.aborted).toBe(true);

    releaseDecision?.({ kind: "selected", value: "allow_once" });
    await Promise.resolve();
    expect(setup.fake.transport?.lastServerRequestId).toBe(requestId);
  });

  it("denies approval requests that do not belong to the active turn", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    let interactionCount = 0;
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const active = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "terminal-approval-turn",
      requestInteraction: async () => {
        interactionCount += 1;
        return { kind: "selected", value: "allow_once" };
      }
    });
    await setup.adapter.send({
      text: "finish before approval",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, active);
    await setup.fake.completeTurn(binding.nativeSessionId!);

    await expect(setup.fake.requestCommandApproval(binding.nativeSessionId!, "turn-1"))
      .resolves.toEqual({ decision: "cancel" });
    expect(interactionCount).toBe(0);
  });

  it("does not advertise image input unless an immutable blob reader is configured", async () => {
    const setup = await createSetup();
    expect((await setup.adapter.describe()).capabilities.get("input.image")).toMatchObject({
      supported: false,
      reason: "not_implemented"
    });
    const withImages = new CodexBackendAdapter({
      id: "codex-images",
      instanceGeneration: 8,
      host: setup.host,
      readBlob: async () => ({ data: new Uint8Array([1]), mimeType: "image/png" })
    });
    cleanups.push(() => withImages.dispose());
    expect((await withImages.describe()).capabilities.get("input.image")?.supported).toBe(true);
  });

  it("rejects oversized user or generated prompt text before native mutation dispatch", async () => {
    const setup = await createSetup(7, { maximumPromptTextBytes: 8 });
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const before = setup.fake.transport?.requests.filter((request) => request.method === "turn/start").length ?? 0;
    await expect(setup.adapter.send({
      text: "this prompt is too large",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "oversized-prompt"
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_PROMPT_TOO_LARGE", stateMayHaveChanged: false } });
    const attachmentPath = join(setup.target.workspaceRoot, "bounded.txt");
    await writeFile(attachmentPath, "bounded", "utf8");
    await expect(setup.adapter.send({
      text: "",
      images: [],
      files: [{
        blob: { id: "bounded-file", sha256: createHash("sha256").update("bounded").digest("hex"), byteLength: 7, mimeType: "text/plain" },
        workspacePath: "bounded.txt"
      }],
      mentions: [],
      disposition: "prompt"
    }, context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "oversized-generated-prompt"
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_PROMPT_TOO_LARGE", stateMayHaveChanged: false } });
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/start")).toHaveLength(before);
  });

  it("fails typed and bounded on cyclic model and thread pagination cursors", async () => {
    const setup = await createSetup();
    setup.fake.modelNextCursor = "model-cycle";
    await expect(setup.adapter.listModels())
      .rejects.toMatchObject({ publicError: { code: "CODEX_MODEL_PAGINATION_INVALID" } });
    setup.fake.modelNextCursor = null;

    const events: EventPayload[] = [];
    await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    setup.fake.threadNextCursor = "thread-cycle";
    await expect(setup.adapter.listNativeSessions(setup.target))
      .rejects.toMatchObject({ publicError: { code: "CODEX_THREAD_PAGINATION_INVALID" } });
  });

  it("keeps local catalog scanning available when the executable is unavailable", async () => {
    const profileDirectory = await mkdtemp(join(tmpdir(), "joko-codex-offline-profile-"));
    cleanups.push(() => rm(profileDirectory, { recursive: true, force: true }));
    const adapter = new CodexBackendAdapter({
      id: "codex-missing",
      instanceGeneration: 9,
      profileDirectory,
      catalogProfileDirectories: [profileDirectory],
      appServer: {
        transport: {
          command: join(tmpdir(), `joko-codex-missing-${process.pid}`),
          requestTimeoutMs: 500
        }
      }
    });
    cleanups.push(() => adapter.dispose());
    const descriptor = await adapter.describe();
    expect(descriptor.installationState).toBe("not_installed");
    expect(descriptor.capabilities.size).toBe(CAPABILITIES.length);
    expect(descriptor.capabilities.get("session.catalog")).toEqual({
      key: "session.catalog",
      supported: true
    });
    expect(descriptor.capabilities.get("turn.stream")).toMatchObject({
      supported: false,
      reason: "upstream_missing"
    });
    await expect(adapter.scanNativeSessionCatalog()).resolves.toEqual({ entries: [], rejectedCount: 0 });
  });

  it("materializes an external profile task once and returns the active profile identity", async () => {
    const fixture = await catalogProfileFixture("11111111-1111-4111-8111-111111111111", true);
    const adapter = catalogOnlyAdapter(fixture.active, fixture.source);
    cleanups.push(() => adapter.dispose());

    const scanned = await adapter.scanNativeSessionCatalog();
    expect(scanned.entries).toHaveLength(1);
    const entry = scanned.entries[0]!;
    expect(entry).toMatchObject({
      nativeSessionId: fixture.nativeSessionId,
      sourceSizeBytes: Buffer.byteLength(fixture.rolloutContent),
      createdAt: 1_000,
      modifiedAt: 2_000,
      placement: "dialogue"
    });

    let claimCount = 0;
    const claim = vi.fn(async (value: { readonly binding: NativeSessionBinding; readonly recoveryReference: string }) => {
      claimCount += 1;
      expect(value.binding.nativeSessionId).toBe(fixture.nativeSessionId);
      if (claimCount === 1) expect(readCatalogThread(fixture.active, fixture.nativeSessionId)).toBeUndefined();
      expect(JSON.parse(value.recoveryReference)).toMatchObject({ version: 1 });
    });
    const first = await adapter.bindCatalogSession(entry, 3, claim);
    const second = await adapter.bindCatalogSession(entry, 3, claim);
    expect(claim).toHaveBeenCalledTimes(2);
    expect(second).toEqual(first);
    expect(first.nativeSessionId).toBe(fixture.nativeSessionId);
    expect(first.opaqueRef).not.toBe(entry.nativeReference);

    const activeRow = readCatalogThread(fixture.active, fixture.nativeSessionId);
    expect(activeRow?.["rollout_path"]).toEqual(expect.any(String));
    const copied = String(activeRow?.["rollout_path"]);
    await expect(readFile(copied, "utf8")).resolves.toBe(fixture.rolloutContent);
    await expect(stat(copied)).resolves.toMatchObject({ size: Buffer.byteLength(fixture.rolloutContent) });
    const profileState = JSON.parse(await readFile(join(fixture.active, ".codex-global-state.json"), "utf8")) as {
      readonly "projectless-thread-ids"?: readonly string[];
    };
    expect(profileState["projectless-thread-ids"]).toContain(fixture.nativeSessionId);

    const rescanned = await adapter.scanNativeSessionCatalog();
    expect(rescanned.entries[0]?.nativeReference).toBe(first.opaqueRef);
    expect(rescanned.entries[0]?.sourceSizeBytes).toBe(Buffer.byteLength(fixture.rolloutContent));
  });

  it("reports only the chosen catalog rollout size without borrowing an external duplicate", async () => {
    const fixture = await catalogProfileFixture("11111111-1111-4111-8111-111111111112", false);
    const activeRollout = join(fixture.active, "sessions", "active.jsonl");
    await mkdir(join(fixture.active, "sessions"));
    insertCatalogThread(fixture.active, {
      nativeSessionId: fixture.nativeSessionId, rolloutPath: activeRollout,
      workspace: fixture.active, title: "Active", createdAt: 500, modifiedAt: 1_000
    });
    const adapter = catalogOnlyAdapter(fixture.active, fixture.source);
    cleanups.push(() => adapter.dispose());
    const initial = await adapter.scanNativeSessionCatalog();
    expect(initial.entries).toMatchObject([{ title: "Active" }]);
    expect(initial.entries[0]).not.toHaveProperty("sourceSizeBytes");
    await writeFile(activeRollout, "");
    expect((await adapter.scanNativeSessionCatalog()).entries).toMatchObject([{ title: "Active", sourceSizeBytes: 0 }]);
    await writeFile(activeRollout, "一\n");
    expect((await adapter.scanNativeSessionCatalog()).entries).toMatchObject([
      { title: "Active", sourceSizeBytes: Buffer.byteLength("一\n") }
    ]);
  });

  it("classifies a claimed cross-profile placement without repeating or creating native state", async () => {
    const fixture = await catalogProfileFixture("77777777-7777-4777-8777-777777777777", false);
    const adapter = catalogOnlyAdapter(fixture.active, fixture.source);
    cleanups.push(() => adapter.dispose());
    const entry = (await adapter.scanNativeSessionCatalog()).entries[0]!;
    let claimed: { readonly binding: NativeSessionBinding; readonly recoveryReference: string } | undefined;
    await expect(adapter.bindCatalogSession(entry, 2, async (value) => {
      claimed = value;
      throw new Error("The durable claim was rejected.");
    })).rejects.toThrow("The durable claim was rejected.");
    if (claimed === undefined) throw new Error("Expected a pre-effect claim.");
    expect(readCatalogThread(fixture.active, fixture.nativeSessionId)).toBeUndefined();
    expect(await adapter.inspectCatalogSessionMaterialization(claimed.binding, claimed.recoveryReference))
      .toBe("absent");
    const binding = await adapter.bindCatalogSession(entry, 2, async () => undefined);
    expect(binding).toEqual(claimed.binding);
    expect(await adapter.inspectCatalogSessionMaterialization(binding, claimed.recoveryReference))
      .toBe("present");
    const row = readCatalogThread(fixture.active, fixture.nativeSessionId);
    await writeFile(String(row?.["rollout_path"]), "external replacement\n", "utf8");
    expect(await adapter.inspectCatalogSessionMaterialization(binding, claimed.recoveryReference))
      .toBe("unknown");
    expect(await adapter.inspectCatalogSessionMaterialization({ ...binding, nativeSessionId: "other" }, claimed.recoveryReference))
      .toBe("unknown");
  });

  it("fails closed when an external rollout changes after scanning", async () => {
    const fixture = await catalogProfileFixture("22222222-2222-4222-8222-222222222222", false);
    const adapter = catalogOnlyAdapter(fixture.active, fixture.source);
    cleanups.push(() => adapter.dispose());
    const entry = (await adapter.scanNativeSessionCatalog()).entries[0]!;

    await writeFile(fixture.sourceRollout, `${fixture.rolloutContent}changed\n`, "utf8");

    await expect(adapter.bindCatalogSession(entry, 2, async () => undefined)).rejects.toMatchObject({
      publicError: { code: "CODEX_CATALOG_SOURCE_CHANGED" }
    });
  });

  it("fails closed when an active task row or rollout changes after scanning", async () => {
    const mutations = ["row", "rollout"] as const;
    for (const [index, mutation] of mutations.entries()) {
      const nativeSessionId = `66666666-6666-4666-8666-66666666666${index}`;
      const fixture = await catalogProfileFixture(nativeSessionId, false);
      const activeRollout = join(fixture.active, "sessions", `${nativeSessionId}.jsonl`);
      await mkdir(join(activeRollout, ".."), { recursive: true });
      await writeFile(activeRollout, fixture.rolloutContent, "utf8");
      insertCatalogThread(fixture.active, {
        nativeSessionId,
        rolloutPath: activeRollout,
        workspace: fixture.active,
        title: "Active native task",
        createdAt: 500,
        modifiedAt: 1_000
      });
      const adapter = catalogOnlyAdapter(fixture.active, fixture.source);
      cleanups.push(() => adapter.dispose());
      const entry = (await adapter.scanNativeSessionCatalog()).entries[0]!;
      expect(entry.title).toBe("Active native task");

      if (mutation === "rollout") {
        await writeFile(activeRollout, `${fixture.rolloutContent}changed\n`, "utf8");
      } else {
        const database = new DatabaseSync(join(fixture.active, "state_5.sqlite"));
        try {
          database.prepare("UPDATE threads SET title = ? WHERE id = ?")
            .run("Changed active task", nativeSessionId);
        } finally {
          database.close();
        }
      }

      await expect(adapter.scanNativeSessionCatalog()).resolves.toMatchObject({ entries: [{}] });
      await expect(adapter.bindCatalogSession(entry, 2, async () => undefined)).rejects.toMatchObject({
        publicError: { code: "CODEX_CATALOG_SOURCE_CHANGED" }
      });
    }
  });

  it("does not overwrite a native identity that appears in the active profile after scanning", async () => {
    const fixture = await catalogProfileFixture("33333333-3333-4333-8333-333333333333", false);
    const adapter = catalogOnlyAdapter(fixture.active, fixture.source);
    cleanups.push(() => adapter.dispose());
    const entry = (await adapter.scanNativeSessionCatalog()).entries[0]!;
    const conflictingRollout = join(fixture.active, "sessions", "conflicting.jsonl");
    await mkdir(join(fixture.active, "sessions"), { recursive: true });
    await writeFile(conflictingRollout, "conflict\n", "utf8");
    insertCatalogThread(fixture.active, {
      nativeSessionId: fixture.nativeSessionId,
      rolloutPath: conflictingRollout,
      workspace: fixture.active,
      title: "conflict",
      createdAt: 1_000,
      modifiedAt: 2_000
    });

    await expect(adapter.bindCatalogSession(entry, 2, async () => undefined)).rejects.toMatchObject({
      publicError: { code: "CODEX_CATALOG_TARGET_CONFLICT" }
    });
    await expect(readFile(conflictingRollout, "utf8")).resolves.toBe("conflict\n");
  });

  it("rejects a catalog publication path that traverses a symbolic link", async () => {
    const fixture = await catalogProfileFixture("44444444-4444-4444-8444-444444444444", false);
    const adapter = catalogOnlyAdapter(fixture.active, fixture.source);
    cleanups.push(() => adapter.dispose());
    const entry = (await adapter.scanNativeSessionCatalog()).entries[0]!;
    const outside = join(dirname(fixture.active), "outside");
    const sessions = join(fixture.active, "sessions");
    await mkdir(outside, { recursive: true });
    let linked = false;
    try {
      await symlink(outside, sessions, process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe("EPERM");
    }
    if (!linked) return;
    try {
      await expect(adapter.bindCatalogSession(entry, 2, async () => undefined)).rejects.toMatchObject({
        publicError: { code: "CODEX_CATALOG_TARGET_CONFLICT" }
      });
      await expect(readdir(outside)).resolves.toEqual([]);
    } finally {
      await unlink(sessions);
    }
  });

  it("removes a newly published rollout when the state transaction fails", async () => {
    const fixture = await catalogProfileFixture("55555555-5555-4555-8555-555555555555", false);
    const adapter = catalogOnlyAdapter(fixture.active, fixture.source);
    cleanups.push(() => adapter.dispose());
    const entry = (await adapter.scanNativeSessionCatalog()).entries[0]!;
    const database = new DatabaseSync(join(fixture.active, "state_5.sqlite"));
    try {
      database.exec(`
        CREATE TRIGGER reject_catalog_insert
        BEFORE INSERT ON threads
        BEGIN
          SELECT RAISE(ABORT, 'blocked');
        END
      `);
    } finally {
      database.close();
    }

    await expect(adapter.bindCatalogSession(entry, 2, async () => undefined)).rejects.toMatchObject({
      publicError: { code: "CODEX_CATALOG_MATERIALIZATION_UNAVAILABLE" }
    });
    const published = await readdir(join(fixture.active, "sessions", "catalog-imports"), {
      recursive: true
    }).catch(() => []);
    expect(published.filter((name) => name.endsWith(".jsonl"))).toEqual([]);
  });

  it("proves binding identity and native cwd before resolve, resume, or discovery", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const otherWorkspace = await mkdtemp(join(tmpdir(), "joko-codex-other-target-"));
    cleanups.push(() => rm(otherWorkspace, { recursive: true, force: true }));
    const otherTarget: TargetDescriptor = {
      ...setup.target,
      id: "target-codex-other",
      workspaceRoot: otherWorkspace
    };

    await expect(setup.adapter.resolveNativeSessionReference(binding.opaqueRef, otherTarget, 1))
      .rejects.toMatchObject({ publicError: { code: "CODEX_NATIVE_SESSION_TARGET_MISMATCH" } });
    const resumeCount = setup.fake.transport?.requests.filter((request) => request.method === "thread/resume").length ?? 0;
    await expect(setup.adapter.resumeSession(binding, context(otherTarget, events, {
      binding,
      backendInstanceGeneration: 7
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_NATIVE_SESSION_TARGET_MISMATCH" } });
    expect(setup.fake.transport?.requests.filter((request) => request.method === "thread/resume")).toHaveLength(resumeCount);

    await expect(setup.adapter.resumeSession({
      ...binding,
      nativeSessionId: "conflicting-thread-id"
    }, context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_SESSION_BINDING_MISMATCH" } });

    setup.fake.threads.set("foreign-thread", {
      id: "foreign-thread",
      historyMode: "paginated",
      cwd: otherWorkspace,
      name: "Foreign",
      turns: [],
      status: { type: "idle" },
      createdAt: 1,
      updatedAt: 1,
      config: {},
      memoryEnabled: setup.fake.nativeMemoryEnabled
    });
    const discovered = await setup.adapter.listNativeSessions(setup.target);
    expect(discovered.map((candidate) => candidate.nativeSessionId)).toEqual([binding.nativeSessionId]);
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "thread/list")?.params)
      .toMatchObject({ cwd: setup.target.workspaceRoot, useStateDbOnly: true });
  });

  it("uses one independently fenced remote Host for discovery, subscribed runtime, text controls, and history", async () => {
    const setup = await createRemoteSetup();
    const nativeSessionId = setup.remoteFake.seedThread("/srv/joko-project", [historyTurn(0, "remote answer")]);
    const candidates = await setup.adapter.listNativeSessions(setup.target);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ nativeSessionId, workspaceRoot: "/srv/joko-project", messageCount: 0 });
    const binding = await setup.adapter.resolveNativeSessionReference(candidates[0]!.nativeReference, setup.target, 1);
    const events: EventPayload[] = [];
    const bound = context(setup.target, events, { binding, backendInstanceGeneration: 7 });
    const resumed = await setup.adapter.resumeSession(binding, bound);
    expect(resumed.binding).toEqual(binding);
    expect(setup.remoteFake.transport!.requests.filter((request) => request.method === "thread/resume")).toHaveLength(1);
    const projection = await setup.adapter.getNativeHistoryProjection(bound);
    expect(projection.events.length).toBeGreaterThan(0);

    await setup.adapter.send(prompt("remote prompt"), context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "remote-send"
    }));
    await setup.adapter.send({ ...prompt("remote steer"), disposition: "steer" }, context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "remote-steer"
    }));
    expect(setup.remoteFake.transport!.requests.find((request) => request.method === "turn/start")?.params)
      .toMatchObject({ threadId: nativeSessionId, cwd: "/srv/joko-project", clientUserMessageId: "remote-send" });
    expect(setup.remoteFake.transport!.requests.find((request) => request.method === "turn/steer")?.params)
      .toMatchObject({ threadId: nativeSessionId, expectedTurnId: "turn-1", clientUserMessageId: "remote-steer" });
    await setup.remoteFake.completeTurn(nativeSessionId, "remote completion");
    expect(events).toContainEqual({ type: "done", outcome: "completed" });

    await setup.adapter.setName("Remote task", bound);
    await setup.adapter.setModel("openai", "gpt-test", bound);
    await setup.adapter.setEffort("high", bound);
    await setup.adapter.setFastMode(true, bound);
    await setup.adapter.setPermissionMode("auto", bound);
    await setup.adapter.setPlanMode(true, bound);
    await setup.adapter.send(prompt("interrupt me"), context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "remote-interrupt-turn"
    }));
    await setup.adapter.abort(bound);
    expect(setup.remoteFake.transport!.requests.map((request) => request.method)).toEqual(expect.arrayContaining([
      "thread/name/set", "model/list", "thread/settings/update", "thread/resume", "turn/interrupt"
    ]));
    expect(setup.localFake.transport).toBeUndefined();
    expect(setup.resolveRemote).toHaveBeenCalled();
  });

  it("leaves remote Codex native-memory policy owned by the remote host", async () => {
    const resolveNativeMemoryEnabled = vi.fn(() => true);
    const setup = await createRemoteSetup({ resolveNativeMemoryEnabled });
    const nativeSessionId = setup.remoteFake.seedThread("/srv/joko-project");
    const candidate = (await setup.adapter.listNativeSessions(setup.target))[0]!;
    const binding = await setup.adapter.resolveNativeSessionReference(candidate.nativeReference, setup.target, 1);
    await setup.adapter.resumeSession(binding, context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7
    }));
    expect(resolveNativeMemoryEnabled).not.toHaveBeenCalled();
    expect(setup.remoteFake.transport!.requests.some((request) =>
      request.method === "experimentalFeature/enablement/set")).toBe(false);
    expect(setup.remoteFake.memoryEnabledForThread(nativeSessionId)).toBe(false);
    await setup.adapter.send(prompt("remote host memory"), context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "remote-host-memory"
    }));
    expect(setup.remoteFake.transport!.requests.findLast((request) => request.method === "turn/start")?.params)
      .toMatchObject({
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: ["/private/memories"]
        }
    });
  });

  it("keeps original Partner tool and reply authority across a native steer", async () => {
    const opened: CodexMcpOpenInput[] = [], events: EventPayload[] = [];
    const setup = await createSetup(7, { localMcpBridge: async (input) => {
      opened.push(input);
      return { routes: [{ serverId: "tools", name: "joko_tools", url: "http://127.0.0.1:4100/private" }],
        assertCurrent: input.assertSessionCurrent, release: async () => undefined };
    } });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }));
    const original = context(setup.target, events, { binding, operationId: "original-root", backendInstanceGeneration: 7 });
    const source: PartnerLearningTurnSource = { occurrenceId: "root-occurrence", sessionId: original.sessionId, targetId: setup.target.id,
      backendId: setup.adapter.id, backendInstanceGeneration: 7, bindingGeneration: 1, bindingFingerprint: "root-binding",
      sourceRunId: "original-root", sourceAttemptId: "original-attempt", sourceQueueItemId: "original-queue", nativeOccurrence: "native-root" };
    const capture = vi.fn((request: { readonly requestId: string; readonly serverId: string; readonly toolName: string }): PartnerLearningToolAuthority =>
      ({ source, ...request, assertCurrent: () => undefined }));
    const confirmFileChange = vi.fn();
    const captureTurn = vi.fn(() => ({ source, emit: original.emit, captureToolRequest: capture, confirmFileChange, observeNativeReply: () => undefined }));
    await setup.adapter.send(prompt("original"), { ...original, capturePartnerLearningTurn: captureTurn });
    const steerEvents: EventPayload[] = [];
    await setup.adapter.send({ ...prompt("steer"), disposition: "steer" }, { ...context(setup.target, steerEvents, {
      binding, operationId: "different-steer", backendInstanceGeneration: 7
    }), capturePartnerLearningTurn: () => { throw new Error("A steer cannot replace the root learning source."); } });
    const request = { requestId: "original-save", serverId: "tools", toolName: "save" };
    const call = opened[0]!.beginToolCall(binding.nativeSessionId!, request);
    expect(call.partnerLearningAuthority?.source).toBe(source);
    expect(capture).toHaveBeenCalledWith(request);
    expect(captureTurn).toHaveBeenCalledOnce();
    for (const status of ["failed", "declined", "completed"]) {
      const file: JsonObject = { id: "patch-" + status, type: "fileChange", changes: [
        { path: "old.md", kind: { type: "update", move_path: ".joko/memory/new.md" }, diff: "+moved" },
        { path: ".joko/memory/added.md", kind: { type: "add" }, diff: "+added" },
        { path: ".joko/memory/deleted.md", kind: { type: "delete" }, diff: "-old" }
      ] };
      const turn = { threadId: binding.nativeSessionId!, turnId: "turn-1" };
      await setup.fake.transport!.emitNotification("item/started", { ...turn, item: { ...file, status: "inProgress" } });
      await setup.fake.transport!.emitNotification("item/completed", { ...turn, item: { ...file, status } });
    }
    expect(confirmFileChange.mock.calls).toEqual([["patch-completed", [".joko/memory/new.md", ".joko/memory/added.md"]]]);
    await setup.fake.completeTurn(binding.nativeSessionId!);
    expect(events.some((event) => event.type === "message_complete" && event.role === "assistant")).toBe(true);
    expect(events.some((event) => event.type === "done")).toBe(true);
    expect(steerEvents.some((event) => event.type === "message_complete" && event.role === "assistant")).toBe(false);
    expect(() => call.assertCurrent()).toThrow();
    call.release();
  });

  it("isolates local MCP config and binds the frozen route to active native turns", async () => {
    const opened: CodexMcpOpenInput[] = [];
    const released = vi.fn(async () => undefined);
    const setup = await createSetup(7, {
      localMcpBridge: async (input) => {
        opened.push(input);
        let retired = false;
        return {
          routes: [{
            serverId: "tools",
            name: "joko_local_tools",
            url: "http://127.0.0.1:4100/private-local",
            hostApprovalTools: ["mark", "read.own"]
          }],
          assertCurrent: () => {
            if (retired) throw new Error("local MCP route retired");
            input.assertSessionCurrent();
          },
          release: async () => {
            if (retired) return;
            retired = true;
            await released();
          }
        };
      }
    });
    setup.fake.reviewConfig = {
      mcp_servers: { docs: { command: "docs-server" } },
      plugins: { "plugin@local": { mcp_servers: { plugin_docs: { url: "https://example.invalid/mcp" } } } }
    };
    setup.fake.reviewMcpStatuses.push(
      { name: "docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} },
      { name: "plugin_docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} },
      { name: "codex_apps", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} }
    );
    const threadId = setup.fake.seedThread(setup.target.workspaceRoot);
    const candidate = (await setup.adapter.listNativeSessions(setup.target))[0]!;
    const binding = await setup.adapter.resolveNativeSessionReference(candidate.nativeReference, setup.target, 1);
    const bound = context(setup.target, [], { binding, backendInstanceGeneration: 7 });
    await setup.adapter.resumeSession(binding, bound);

    const resume = setup.fake.transport!.requests.findLast((request) => request.method === "thread/resume")!;
    expect(resume.params).toMatchObject({ config: {
      "features.apps": false,
      "features.enable_mcp_apps": false,
      "features.remote_plugin": false,
      "mcp_servers.docs.enabled": false,
      "plugins.\"plugin@local\".mcp_servers.plugin_docs.enabled": false,
      "mcp_servers.joko_local_tools.enabled": true,
      "mcp_servers.joko_local_tools.url": "http://127.0.0.1:4100/private-local",
      "mcp_servers.joko_local_tools.tools.mark.approval_mode": "approve",
      'mcp_servers.joko_local_tools.tools."read.own".approval_mode': "approve"
    } });
    expect(JSON.stringify(resume.params)).not.toContain("docs-server");
    expect(JSON.stringify(resume.params)).not.toContain("example.invalid");

    await setup.adapter.send(prompt("use a local tool"), context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "local-mcp-turn"
    }));
    const call = opened[0]!.beginToolCall(threadId, { requestId: "local-tool", serverId: "tools", toolName: "read" });
    expect(() => call.assertCurrent()).not.toThrow();
    expect(call.assertNativeRoot).toBeTypeOf("function"); expect(() => call.assertNativeRoot!()).not.toThrow();
    const childThreadId = "local-owned-tool-child";
    await setup.fake.transport!.emitNotification("thread/started", { thread: { id: childThreadId, parentThreadId: threadId, agentRole: "worker" } });
    await setup.fake.transport!.emitNotification("turn/started", { threadId: childThreadId, turn: { id: "local-child-turn", status: "inProgress", items: [], error: null } });
    await setup.fake.transport!.emitNotification("item/started", { threadId, turnId: "turn-1", item: { type: "collabAgentToolCall", id: "local-spawn", tool: "spawnAgent",
      status: "inProgress", senderThreadId: threadId, receiverThreadIds: [childThreadId], agentsStates: { [childThreadId]: { status: "running", message: null } } } });
    const child = opened[0]!.beginToolCall(childThreadId, { requestId: "local-child-tool", serverId: "tools", toolName: "read" });
    expect(child.assertNativeRoot).toBeUndefined(); child.release();
    await setup.fake.transport!.emitNotification("turn/completed", { threadId: childThreadId, turn: { id: "local-child-turn", status: "completed", items: [], error: null } });
    expect(() => opened[0]!.beginToolCall("foreign-thread", { requestId: "foreign-tool", serverId: "tools", toolName: "read" })).toThrow();
    await setup.fake.completeTurn(threadId);
    expect(call.signal.aborted).toBe(true);
    expect(() => call.assertNativeRoot!()).toThrow();
    call.release();

    await setup.adapter.setPermissionMode("auto", bound);
    expect(setup.fake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ config: expect.objectContaining({
        "mcp_servers.docs.enabled": false,
        "mcp_servers.joko_local_tools.url": "http://127.0.0.1:4100/private-local"
      }) });
    expect(opened).toHaveLength(1);
    expect(released).not.toHaveBeenCalled();
  });

  it("creates and forks local standard threads in isolation before the durable Session can authorize tools", async () => {
    let durable = false;
    const opened: CodexMcpOpenInput[] = [];
    const setup = await createSetup(7, {
      localMcpBridge: async (input) => {
        if (!durable) throw new Error("MCP was opened before the Session commit");
        opened.push(input);
        return {
          routes: [{ serverId: "tools", name: `joko_${input.sessionId.replace(/-/gu, "_")}_tools`, url: "http://127.0.0.1:4100/private" }],
          assertCurrent: input.assertSessionCurrent,
          release: async () => undefined
        };
      }
    });
    setup.fake.reviewConfig = {
      mcp_servers: { docs: { command: "private-docs-command" } },
      plugins: { "plugin@local": { mcp_servers: { plugin_docs: { url: "https://example.invalid/private" } } } }
    };
    setup.fake.reviewMcpStatuses.push(
      { name: "docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} },
      { name: "plugin_docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} },
      { name: "codex_apps", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} }
    );

    const source = await setup.adapter.createSession(sessionInput(setup.target),
      context(setup.target, [], { backendInstanceGeneration: 7 }));
    const start = setup.fake.transport!.requests.find((request) => request.method === "thread/start")!;
    expect(start.params).toMatchObject({ config: {
      "features.apps": false,
      "features.enable_mcp_apps": false,
      "features.remote_plugin": false,
      "mcp_servers.docs.enabled": false,
      "plugins.\"plugin@local\".mcp_servers.plugin_docs.enabled": false
    } });
    expect(JSON.stringify(start.params)).not.toContain("private-docs-command");
    expect(JSON.stringify(start.params)).not.toContain("example.invalid");
    expect(JSON.stringify(start.params)).not.toContain("joko_session_codex_tools");
    expect(opened).toHaveLength(0);
    durable = true;

    await setup.adapter.send(prompt("source turn"), context(setup.target, [], {
      binding: source, backendInstanceGeneration: 7, operationId: "local-source-turn"
    }));
    const sourceResume = setup.fake.transport!.requests.find((request) => request.method === "thread/resume")!;
    expect(sourceResume.params).toMatchObject({ threadId: source.nativeSessionId, config: {
      "mcp_servers.docs.enabled": false,
      "mcp_servers.joko_session_codex_tools.enabled": true,
      "mcp_servers.joko_session_codex_tools.url": "http://127.0.0.1:4100/private"
    } });
    expect(setup.fake.transport!.requests.findIndex((request) => request.method === "turn/start"))
      .toBeGreaterThan(setup.fake.transport!.requests.findIndex((request) => request.method === "thread/resume"));
    expect(opened[0]).toMatchObject({ sessionId: "session-codex", targetId: setup.target.id, generation: 1, threadId: source.nativeSessionId });
    await setup.fake.completeTurn(source.nativeSessionId!);

    const derivedContext = { ...context(setup.target, [], { backendInstanceGeneration: 7 }), sessionId: "derived-session" };
    const derived = await setup.adapter.createSession({
      ...sessionInput(setup.target), nativeStart: { kind: "new", parentNativeReference: source.opaqueRef }
    }, derivedContext);
    const fork = setup.fake.transport!.requests.find((request) => request.method === "thread/fork")!;
    expect(fork.params).toMatchObject({ threadId: source.nativeSessionId, config: {
      "features.apps": false,
      "mcp_servers.docs.enabled": false,
      "plugins.\"plugin@local\".mcp_servers.plugin_docs.enabled": false
    } });
    expect(JSON.stringify(fork.params)).not.toContain("joko_session_codex_tools");
    expect(opened).toHaveLength(1);

    await setup.adapter.send(prompt("derived turn"), {
      ...derivedContext, binding: derived, operationId: "local-derived-turn"
    });
    expect(opened[1]).toMatchObject({ sessionId: "derived-session", threadId: derived.nativeSessionId });
    expect(setup.fake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ threadId: derived.nativeSessionId, config: {
        "mcp_servers.joko_derived_session_tools.enabled": true,
        "mcp_servers.joko_derived_session_tools.url": "http://127.0.0.1:4100/private"
      } });
  });

  it("keeps local no-tool sessions isolated without installing a route and fails before native work on MCP uncertainty", async () => {
    const opened: CodexMcpOpenInput[] = [];
    let toolsAvailable = false;
    const setup = await createSetup(7, {
      localMcpBridge: async (input) => {
        opened.push(input);
        return {
          routes: toolsAvailable
            ? [{ serverId: "tools", name: "joko_newly_available", url: "http://127.0.0.1:4100/newly-available" }]
            : [],
          assertCurrent: input.assertSessionCurrent,
          release: async () => undefined
        };
      }
    });
    setup.fake.reviewConfig = { mcp_servers: { docs: { command: "private-command" } } };
    setup.fake.reviewMcpStatuses.push({ name: "docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} });
    const binding = await setup.adapter.createSession(sessionInput(setup.target),
      context(setup.target, [], { backendInstanceGeneration: 7 }));
    expect(opened).toHaveLength(0);
    expect(setup.fake.transport!.requests.find((request) => request.method === "thread/start")?.params)
      .toMatchObject({ config: { "mcp_servers.docs.enabled": false, "features.apps": false } });
    await setup.adapter.send(prompt("text-only"), context(setup.target, [], {
      binding, backendInstanceGeneration: 7, operationId: "local-no-tools"
    }));
    expect(opened).toHaveLength(1);
    const resumeConfig = setup.fake.transport!.requests.findLast((request) => request.method === "thread/resume")!.params as JsonObject;
    expect(resumeConfig["config"]).toMatchObject({ "mcp_servers.docs.enabled": false, "features.apps": false });
    expect(JSON.stringify(resumeConfig)).not.toContain("joko_");
    expect(JSON.stringify(resumeConfig)).not.toContain("private-command");
    await setup.fake.completeTurn(binding.nativeSessionId!);
    toolsAvailable = true;
    await setup.adapter.send(prompt("tool now available"), context(setup.target, [], {
      binding, backendInstanceGeneration: 7, operationId: "local-new-tool"
    }));
    expect(opened).toHaveLength(2);
    expect(setup.fake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ config: {
        "mcp_servers.docs.enabled": false,
        "mcp_servers.joko_newly_available.enabled": true
      } });

    const invalid = await createSetup(7, { localMcpBridge: async () => { throw new Error("must not open"); } });
    invalid.fake.reviewConfig = { mcp_servers: { "invalid\nname": { command: "secret" } } };
    await expect(invalid.adapter.createSession(sessionInput(invalid.target),
      context(invalid.target, [], { backendInstanceGeneration: 7 }))).rejects.toMatchObject({
      publicError: { code: "CODEX_LOCAL_MCP_UNAVAILABLE", stateMayHaveChanged: false }
    });
    expect(invalid.fake.transport!.requests.some((request) => request.method === "thread/start")).toBe(false);
  });

  it("does not dispatch a first local turn after a route bind failure", async () => {
    const released = vi.fn(async () => undefined);
    const setup = await createSetup(7, {
      localMcpBridge: async (input) => ({
        routes: [{ serverId: "tools", name: "joko_local_tools", url: "http://127.0.0.1:4100/private" }],
        assertCurrent: input.assertSessionCurrent,
        release: released
      })
    });
    const binding = await setup.adapter.createSession(sessionInput(setup.target),
      context(setup.target, [], { backendInstanceGeneration: 7 }));
    setup.fake.failNextThreadResumeCode = -32001;
    await expect(setup.adapter.send(prompt("must stay queued"), context(setup.target, [], {
      binding, backendInstanceGeneration: 7, operationId: "local-bind-failure"
    }))).rejects.toMatchObject({
      publicError: { code: "CODEX_LOCAL_MCP_UNAVAILABLE", stateMayHaveChanged: true }
    });
    expect(released).toHaveBeenCalledOnce();
    expect(setup.fake.transport!.requests.some((request) => request.method === "thread/unsubscribe"
      && (request.params as JsonObject)["threadId"] === binding.nativeSessionId)).toBe(true);
    expect(setup.fake.transport!.requests.some((request) => request.method === "turn/start")).toBe(false);
  });

  it("isolates an imported local thread before Session commit and binds its route only on later work", async () => {
    let durable = false;
    const opened: CodexMcpOpenInput[] = [];
    const setup = await createSetup(7, {
      localMcpBridge: async (input) => {
        if (!durable) throw new Error("Imported Session is not durable");
        opened.push(input);
        return {
          routes: [{ serverId: "tools", name: "joko_imported_tools", url: "http://127.0.0.1:4100/private" }],
          assertCurrent: input.assertSessionCurrent,
          release: async () => undefined
        };
      }
    });
    setup.fake.reviewConfig = { mcp_servers: { docs: { command: "private-command" } } };
    setup.fake.reviewMcpStatuses.push({ name: "docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} });
    const threadId = setup.fake.seedThread(setup.target.workspaceRoot);
    const reference = (await setup.adapter.listNativeSessions(setup.target))[0]!.nativeReference;
    const binding = await setup.adapter.createSession({
      ...sessionInput(setup.target), nativeStart: { kind: "attach", nativeReference: reference }
    }, context(setup.target, [], { backendInstanceGeneration: 7 }));
    expect(binding.nativeSessionId).toBe(threadId);
    expect(opened).toHaveLength(0);
    expect(setup.fake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ threadId, config: { "mcp_servers.docs.enabled": false, "features.apps": false } });
    const bound = context(setup.target, [], { binding, backendInstanceGeneration: 7 });
    await expect(setup.adapter.inspectSession(binding, bound)).resolves.toMatchObject({ binding });
    await expect(setup.adapter.getNativeHistoryProjection(bound)).resolves.toBeDefined();
    expect(opened).toHaveLength(0);
    durable = true;
    await setup.adapter.send(prompt("first imported turn"), { ...bound, operationId: "imported-first" });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ sessionId: "session-codex", threadId });
    expect(setup.fake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ config: { "mcp_servers.joko_imported_tools.enabled": true } });

    const active = await createSetup(7, { localMcpBridge: async () => { throw new Error("must not open"); } });
    const activeId = active.fake.seedThread(active.target.workspaceRoot);
    active.fake.threads.get(activeId)!.status = { type: "active", activeFlags: [] };
    const activeReference = (await active.adapter.listNativeSessions(active.target))[0]!.nativeReference;
    await expect(active.adapter.createSession({
      ...sessionInput(active.target), nativeStart: { kind: "attach", nativeReference: activeReference }
    }, context(active.target, [], { backendInstanceGeneration: 7 }))).rejects.toMatchObject({
      publicError: { code: "CODEX_LOCAL_MCP_UNAVAILABLE", stateMayHaveChanged: false }
    });
    expect(active.fake.transport!.requests.some((request) => request.method === "thread/resume")).toBe(false);
  });

  it("rebinds local MCP isolation when a native model route changes", async () => {
    const model: ProviderModel = {
      providerId: "custom", modelId: "custom-model", displayName: "Custom", api: "openai-responses",
      contextWindow: 0, maxOutputTokens: 0, supportsImages: false, supportsFastMode: false,
      thinkingLevels: [], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    };
    const managedProviders: ManagedProviderRuntimePort = {
      support: CODEX_MANAGED_PROVIDER_SUPPORT,
      environment: { JOKO_PROVIDER_PROXY_TOKEN: "private-token" },
      secretEnvironmentNames: ["JOKO_PROVIDER_PROXY_TOKEN"],
      dispose: () => undefined, hasProvider: (id) => id === "custom",
      listModels: () => [model], listProviders: () => [], getThinkingLevelMap: () => ({}),
      prepare: async (): Promise<ManagedProviderRouteBinding> => ({
        providerId: "custom", model, protocol: "openai-responses", revision: "one",
        baseUrl: "http://127.0.0.1:4101/managed", apiKeyEnvironment: "JOKO_PROVIDER_PROXY_TOKEN",
        thinkingLevelMap: {}, assertCurrent: () => undefined,
        activate: async () => ({ release: () => undefined }), dispose: () => undefined
      })
    };
    const opened: CodexMcpOpenInput[] = [];
    const released: number[] = [];
    const setup = await createSetup(7, {
      managedProviders,
      localMcpBridge: async (input) => {
        const ordinal = opened.push(input);
        let retired = false;
        return {
          routes: [{ serverId: "tools", name: `joko_local_${ordinal}`, url: `http://127.0.0.1:4100/${ordinal}` }],
          assertCurrent: () => {
            if (retired) throw new Error("retired");
            input.assertSessionCurrent();
          },
          release: async () => { retired = true; released.push(ordinal); }
        };
      }
    });
    const binding = await setup.adapter.createSession(sessionInput(setup.target),
      context(setup.target, [], { backendInstanceGeneration: 7 }));
    const bound = context(setup.target, [], { binding, backendInstanceGeneration: 7 });
    await setup.adapter.send(prompt("first"), { ...bound, operationId: "local-before-model-switch" });
    await setup.fake.completeTurn(binding.nativeSessionId!);
    await setup.adapter.setModel("custom", "custom-model", bound);
    expect(released).toContain(1);
    expect(opened).toHaveLength(2);
    expect(setup.fake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ threadId: binding.nativeSessionId, modelProvider: "custom", config: {
        "features.apps": false,
        "mcp_servers.joko_local_2.enabled": true,
        "mcp_servers.joko_local_2.url": "http://127.0.0.1:4100/2"
      } });
    await setup.adapter.send(prompt("second"), { ...bound, operationId: "local-after-model-switch" });
    expect(() => opened[0]!.beginToolCall(binding.nativeSessionId!, { requestId: "old-tool", serverId: "tools", toolName: "read" })).toThrow();
    const call = opened[1]!.beginToolCall(binding.nativeSessionId!, { requestId: "new-tool", serverId: "tools", toolName: "read" });
    expect(() => call.assertCurrent()).not.toThrow();
    call.release();
  });

  it("isolates remote MCP config and fences calls to the active native thread without replacing a busy runtime", async () => {
    let bridgeGeneration = 1;
    const opened: CodexMcpOpenInput[] = [];
    const released: number[] = [];
    const setup = await createRemoteSetup({
      openMcpBridge: async (input) => {
        const capturedGeneration = bridgeGeneration;
        let retired = false;
        opened.push(input);
        return {
          routes: [{
            serverId: "tools",
            name: `joko_tools_generation_${capturedGeneration}`,
            url: `http://127.0.0.1:4100/private-${capturedGeneration}`
          }],
          assertCurrent: () => {
            if (retired || bridgeGeneration !== capturedGeneration) throw new Error("bridge changed");
            input.assertSessionCurrent();
          },
          release: async () => {
            if (retired) return;
            retired = true;
            released.push(capturedGeneration);
          }
        };
      }
    });
    setup.remoteFake.reviewConfig = {
      mcp_servers: { docs: { command: "docs-server" } },
      plugins: { "plugin@remote": { mcp_servers: { plugin_docs: { url: "https://example.invalid/mcp" } } } }
    };
    setup.remoteFake.reviewMcpStatuses.push(
      { name: "docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} },
      { name: "plugin_docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} },
      { name: "codex_apps", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} }
    );
    const threadId = setup.remoteFake.seedThread("/srv/joko-project");
    const candidate = (await setup.adapter.listNativeSessions(setup.target))[0]!;
    const binding = await setup.adapter.resolveNativeSessionReference(candidate.nativeReference, setup.target, 1);
    const bound = context(setup.target, [], { binding, backendInstanceGeneration: 7 });
    await setup.adapter.resumeSession(binding, bound);

    const resume = setup.remoteFake.transport!.requests.find((request) => request.method === "thread/resume")!;
    expect(resume.params).toMatchObject({
      config: {
        "features.apps": false,
        "features.enable_mcp_apps": false,
        "features.remote_plugin": false,
        "mcp_servers.docs.enabled": false,
        "plugins.\"plugin@remote\".mcp_servers.plugin_docs.enabled": false,
        "mcp_servers.joko_tools_generation_1.enabled": true,
        "mcp_servers.joko_tools_generation_1.url": "http://127.0.0.1:4100/private-1"
      }
    });
    expect(JSON.stringify(resume.params)).not.toContain("docs-server");
    expect(JSON.stringify(resume.params)).not.toContain("example.invalid");

    await setup.adapter.setPermissionMode("auto", bound);
    expect(setup.remoteFake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ config: expect.objectContaining({
        "mcp_servers.docs.enabled": false,
        "mcp_servers.joko_tools_generation_1.url": "http://127.0.0.1:4100/private-1"
      }) });

    await setup.adapter.send(prompt("use a remote tool"), context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "remote-mcp-turn"
    }));
    const call = opened[0]!.beginToolCall(threadId, { requestId: "remote-tool", serverId: "tools", toolName: "read" });
    expect(() => call.assertCurrent()).not.toThrow();
    expect(call.assertNativeRoot).toBeUndefined();
    expect(() => opened[0]!.beginToolCall("unowned-native-thread", { requestId: "unowned-tool", serverId: "tools", toolName: "read" })).toThrow();

    bridgeGeneration = 2;
    const resumeCountWhileBusy = setup.remoteFake.transport!.requests.filter((request) => request.method === "thread/resume").length;
    await setup.adapter.setName("Busy route stays attached", bound);
    expect(opened).toHaveLength(1);
    expect(setup.remoteFake.transport!.requests.filter((request) => request.method === "thread/resume"))
      .toHaveLength(resumeCountWhileBusy);
    expect(() => call.assertCurrent()).toThrow();

    await setup.remoteFake.completeTurn(threadId);
    expect(call.signal.aborted).toBe(true);
    call.release();
    await setup.adapter.send(prompt("replace at the idle boundary"), context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "remote-mcp-next-turn"
    }));
    expect(opened).toHaveLength(2);
    expect(released).toContain(1);
    expect(setup.remoteFake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ config: expect.objectContaining({
        "mcp_servers.joko_tools_generation_2.url": "http://127.0.0.1:4100/private-2"
      }) });
    const childThreadId = "remote-owned-child";
    await setup.remoteFake.transport!.emitNotification("thread/started", {
      thread: { id: childThreadId, parentThreadId: threadId, agentRole: "worker" }
    });
    await setup.remoteFake.transport!.emitNotification("turn/started", {
      threadId: childThreadId,
      turn: { id: "remote-child-turn", status: "inProgress", items: [], error: null }
    });
    await setup.remoteFake.transport!.emitNotification("item/started", {
      threadId,
      turnId: "turn-2",
      item: {
        type: "collabAgentToolCall",
        id: "remote-spawn-call",
        tool: "spawnAgent",
        status: "inProgress",
        senderThreadId: threadId,
        receiverThreadIds: [childThreadId],
        agentsStates: { [childThreadId]: { status: "running", message: null } }
      }
    });
    const childCall = opened[1]!.beginToolCall(childThreadId, { requestId: "child-tool", serverId: "tools", toolName: "read" });
    expect(() => childCall.assertCurrent()).not.toThrow();
    await setup.remoteFake.transport!.emitNotification("turn/completed", {
      threadId: childThreadId,
      turn: { id: "remote-child-turn", status: "completed", items: [], error: null }
    });
    expect(childCall.signal.aborted).toBe(true);
    childCall.release();
  });

  it("rejects unsupported remote Codex mutations and attachments before native effect", async () => {
    const setup = await createRemoteSetup();
    const nativeSessionId = setup.remoteFake.seedThread("/srv/joko-project");
    const candidate = (await setup.adapter.listNativeSessions(setup.target))[0]!;
    const binding = await setup.adapter.resolveNativeSessionReference(candidate.nativeReference, setup.target, 1);
    const bound = context(setup.target, [], { binding, backendInstanceGeneration: 7 });
    await setup.adapter.resumeSession(binding, bound);
    const beforeRejectedMutations = setup.remoteFake.transport!.requests.length;
    await expect(setup.adapter.send({
      ...prompt("must not dispatch"),
      images: [{ blob: { id: "remote-image", byteLength: 1, sha256: "a".repeat(64), mimeType: "image/png" } }]
    }, context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "remote-attachment"
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_REMOTE_MUTATION_UNSUPPORTED", stateMayHaveChanged: false } });
    await expect(setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 })))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REMOTE_MUTATION_UNSUPPORTED", stateMayHaveChanged: false } });
    await expect(setup.adapter.deleteSession(binding, bound))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REMOTE_MUTATION_UNSUPPORTED", stateMayHaveChanged: false } });
    expect(setup.remoteFake.transport!.requests).toHaveLength(beforeRejectedMutations);
    expect(setup.remoteFake.transport!.requests.filter((request) => request.method === "turn/start")).toEqual([]);
    expect(setup.remoteFake.threads.has(nativeSessionId)).toBe(true);
  });

  it("validates a canonical Windows device-peer Target and fences same-name SSH hosts by source Target", async () => {
    const peerBinding: NonNullable<TargetDescriptor["remoteWorkspace"]> = {
      kind: "device_peer",
      controllerDeviceId: "controller-device",
      targetDeviceId: "windows-device",
      workspaceRoot: "C:\\Joko\\Workspace"
    };
    const peer = await createRemoteSetup({
      targetWorkspaceRoot: peerBinding.workspaceRoot,
      remoteWorkspace: peerBinding
    });
    await expect(peer.adapter.validateTarget(peer.target)).resolves.toBeUndefined();
    expect(peer.resolveRemote).toHaveBeenCalledWith(peer.target, undefined);
    await expect(peer.adapter.validateTarget({ ...peer.target, workspaceRoot: "C:/Joko/Workspace" }))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REMOTE_TARGET_PATH_INVALID" } });

    const ssh = await createRemoteSetup();
    const nativeSessionId = ssh.remoteFake.seedThread(ssh.target.remoteWorkspace!.workspaceRoot);
    const candidate = (await ssh.adapter.listNativeSessions(ssh.target))[0]!;
    const binding = await ssh.adapter.resolveNativeSessionReference(candidate.nativeReference, ssh.target, 1);
    const bound = context(ssh.target, [], { binding, backendInstanceGeneration: 7 });
    await ssh.adapter.resumeSession(binding, bound);
    const sshWorkspace = ssh.target.remoteWorkspace;
    if (sshWorkspace?.kind !== "ssh") throw new Error("Expected the remote Codex fixture to use an SSH workspace.");
    const reboundTarget: TargetDescriptor = {
      ...ssh.target,
      remoteWorkspace: { ...sshWorkspace, hostTargetId: "other-source-target" }
    };
    await expect(ssh.adapter.send(prompt("must not cross source Target authority"), {
      ...bound,
      target: reboundTarget,
      operationId: "cross-source-host-name"
    })).rejects.toMatchObject({ publicError: { code: "CODEX_REMOTE_TARGET_UNAVAILABLE" } });
    expect(ssh.remoteFake.threads.get(nativeSessionId)?.turns).toHaveLength(0);
  });

  it("never resends uncertain remote input and rejects authority drift at the final pre-write fence", async () => {
    const setup = await createRemoteSetup();
    const nativeSessionId = setup.remoteFake.seedThread("/srv/joko-project");
    const candidate = (await setup.adapter.listNativeSessions(setup.target))[0]!;
    const binding = await setup.adapter.resolveNativeSessionReference(candidate.nativeReference, setup.target, 1);
    const bound = context(setup.target, [], { binding, backendInstanceGeneration: 7 });
    await setup.adapter.resumeSession(binding, bound);

    setup.remoteFake.dropNextTurnClientId = true;
    setup.remoteFake.timeoutNextTurnStart = true;
    await expect(setup.adapter.send(prompt("uncertain remote input"), context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "remote-unknown"
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_DISPATCH_UNKNOWN", stateMayHaveChanged: true } });
    expect(setup.remoteFake.transport!.requests.filter((request) => request.method === "turn/start")).toHaveLength(1);

    const transport = setup.remoteFake.transport!;
    const request = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation((method, params, options) => {
      if (method === "turn/steer") setup.setCurrent(false);
      return request(method, params, options);
    });
    const beforeSteer = transport.requests.filter((value) => value.method === "turn/steer").length;
    await expect(setup.adapter.send({ ...prompt("stale steer"), disposition: "steer" }, context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "remote-stale-steer"
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_RUNTIME_GENERATION_STALE", stateMayHaveChanged: false } });
    expect(transport.requests.filter((value) => value.method === "turn/steer")).toHaveLength(beforeSteer);
    expect(setup.remoteFake.threads.get(nativeSessionId)?.turns).toHaveLength(1);
  });

  it.each([false, true])("terminalizes the subscribed remote turn only while unfinished (completed=%s)", async completed => {
    const setup = await createRemoteSetup();
    const nativeSessionId = setup.remoteFake.seedThread("/srv/joko-project");
    const candidate = (await setup.adapter.listNativeSessions(setup.target))[0]!;
    const binding = await setup.adapter.resolveNativeSessionReference(candidate.nativeReference, setup.target, 1);
    const events: EventPayload[] = [];
    const bound = context(setup.target, events, { binding, backendInstanceGeneration: 7, operationId: "remote-disconnect" });
    await setup.adapter.resumeSession(binding, bound);
    await setup.adapter.send(prompt("disconnect after acceptance"), bound);
    if (completed) await setup.remoteFake.completeTurn(nativeSessionId);
    await setup.remoteFake.transport!.exit(true);

    if (completed) {
      expect(events.filter(event => event.type === "done")).toEqual([{ type: "done", outcome: "completed" }]);
      expect(events.some(event => event.type === "error" && event.error.code === "CODEX_APP_SERVER_DISCONNECTED")).toBe(false);
      return;
    }
    expect(events).toContainEqual(expect.objectContaining({
      type: "error",
      terminal: true,
      error: expect.objectContaining({ code: "CODEX_APP_SERVER_DISCONNECTED", stateMayHaveChanged: true })
    }));
    expect(events).toContainEqual({ type: "done", outcome: "failed" });
  });

  it.each([false, true])("keeps a local completed turn terminal after process exit (new start pending=%s)", async pendingStart => {
    const setup = await createSetup();
    const previousEvents: EventPayload[] = [];
    const initial = context(setup.target, previousEvents, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
    const previous = { ...initial, binding, operationId: "completed-turn-before-exit" };
    await setup.adapter.send(prompt("Original turn"), previous);
    await setup.fake.completeTurn(binding.nativeSessionId!);
    expect(previousEvents.filter(event => event.type === "done")).toEqual([{ type: "done", outcome: "completed" }]);
    const transport = setup.fake.transport!;
    const currentEvents: EventPayload[] = [];
    if (pendingStart) {
      const originalRequest = transport.request.bind(transport);
      vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
        if (method !== "turn/start") return originalRequest(method, params, options);
        // The input reached the wire. Exit before the fixture sends a response or notification.
        options?.beforeDispatch?.();
        options?.onDispatch?.();
        await transport.exit();
        throw new TransportFault("process_exited", "Lost the pending turn response.", { stateMayHaveChanged: true });
      });
      const current = context(setup.target, currentEvents, { binding, backendInstanceGeneration: 7, operationId: "pending-turn-at-exit" });
      await expect(setup.adapter.send(prompt("New turn with no native response"), current))
        .rejects.toMatchObject({ publicError: { code: "CODEX_DISPATCH_UNKNOWN", stateMayHaveChanged: true } });
      expect(currentEvents.filter(event => event.type === "error" || event.type === "done")).toEqual([
        expect.objectContaining({ type: "error", terminal: true, error: expect.objectContaining({ code: "CODEX_APP_SERVER_DISCONNECTED" }) }),
        { type: "done", outcome: "failed" }
      ]);
    } else await transport.exit();
    expect(previousEvents.filter(event => event.type === "error" || event.type === "done"))
      .toEqual([{ type: "done", outcome: "completed" }]);
  });

  it("reports a side-effect-free continuity gap for validated missing or unresumable native threads", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    setup.fake.threads.delete(binding.nativeSessionId!);
    const nextBinding = { ...binding, generation: binding.generation + 1 };

    await expect(setup.adapter.resumeSession(binding, context(setup.target, events, {
      binding: nextBinding,
      generation: nextBinding.generation,
      backendInstanceGeneration: 7
    }))).rejects.toMatchObject({
      publicError: {
        code: "NATIVE_SESSION_CONTINUITY_GAP",
        retryable: false,
        stateMayHaveChanged: false
      }
    });
    await expect(setup.adapter.resolveNativeSessionReference(
      binding.opaqueRef,
      setup.target,
      nextBinding.generation
    )).rejects.toMatchObject({
      publicError: {
        code: "NATIVE_SESSION_CONTINUITY_GAP",
        retryable: false,
        stateMayHaveChanged: false
      }
    });
    await expect(setup.adapter.inspectSession(binding, context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7
    }))).rejects.toMatchObject({
      publicError: { code: "CODEX_NATIVE_SESSION_UNAVAILABLE" }
    });

    const restartSetup = await createSetup();
    const restartBinding = await restartSetup.adapter.createSession(
      sessionInput(restartSetup.target),
      context(restartSetup.target, events, { backendInstanceGeneration: 7 })
    );
    await restartSetup.adapter.closeSession(restartBinding, context(restartSetup.target, events, {
      binding: restartBinding,
      backendInstanceGeneration: 7
    }));
    restartSetup.fake.failNextThreadResumeCode = -32600;
    const restartedBinding = { ...restartBinding, generation: restartBinding.generation + 1 };
    await expect(restartSetup.adapter.resumeSession(restartBinding, context(restartSetup.target, events, {
      binding: restartedBinding,
      generation: restartedBinding.generation,
      backendInstanceGeneration: 7
    }))).rejects.toMatchObject({
      publicError: {
        code: "NATIVE_SESSION_CONTINUITY_GAP",
        retryable: false,
        stateMayHaveChanged: false
      }
    });
  });

  it("retires a subscription installed after dispose without emitting late callbacks", async () => {
    const setup = await createSetup();
    setup.fake.emitNameBeforeStartResponse = true;
    const events: EventPayload[] = [];
    let releaseEmit: (() => void) | undefined;
    let emitStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { emitStarted = resolve; });
    const blocked = new Promise<void>((resolve) => { releaseEmit = resolve; });
    const createContext = {
      ...context(setup.target, events, { backendInstanceGeneration: 7 }),
      emit: async (event: EventPayload) => {
        if (event.type === "session_changed") {
          emitStarted?.();
          await blocked;
        }
        events.push(event);
      }
    };
    const creation = setup.adapter.createSession(sessionInput(setup.target), createContext);
    await started;

    const disposal = setup.adapter.dispose();
    releaseEmit?.();
    await expect(disposal).resolves.toBeUndefined();
    await expect(creation).rejects.toMatchObject({ publicError: { code: "CODEX_ADAPTER_CLOSED" } });
    expect(events).toEqual([{ type: "session_changed" }]);
    const threadId = [...setup.fake.threads.keys()][0]!;
    await expect(setup.fake.requestCommandApproval(threadId, "turn-late"))
      .resolves.toEqual({ decision: "cancel" });
  });

  it.each(["joko-managed", "joko-smart"] as const)("forks, verifies Side Chat history and releases each child on its %s host", async processProvider => {
    const account = new FakeCodexAppServer(), provider = new FakeCodexAppServer();
    const { managedProviders, smartRouting, managedModel } = smartAuthenticationOptions(true);
    const smart = processProvider === "joko-smart";
    const workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-provider-fork-")));
    const target: TargetDescriptor = { id: "target-codex", backendId: "codex-test", displayName: "Project", workspaceRoot, managed: false, trusted: true };
    const adapter = new CodexBackendAdapter({ id: target.backendId, instanceGeneration: 7,
      appServer: { transport: { command: "codex" }, transportFactory: options =>
        (options?.args?.includes(`model_provider=${JSON.stringify(processProvider)}`) ? provider : account).createTransport() },
      ...(smart ? { smartRouting, managedProviders } : { managedProviders: { ...managedProviders,
        hasProvider: id => id === managedModel.providerId,
        prepare: async (): Promise<ManagedProviderRouteBinding> => ({
          providerId: managedModel.providerId, model: managedModel, protocol: "openai-responses", revision: "managed-revision",
          baseUrl: "http://127.0.0.1:1234/managed", apiKeyEnvironment: "JOKO_PROVIDER_PROXY_TOKEN", thinkingLevelMap: {},
          assertCurrent: () => undefined, dispose: () => undefined, activate: async () => ({ release: () => undefined })
        })
      } })
    });
    cleanups.push(async () => { try { await adapter.dispose(); } finally { await rm(workspaceRoot, { recursive: true, force: true }); } });
    const input = smart ? sessionInput(target) : { ...sessionInput(target), providerId: managedModel.providerId, modelId: managedModel.modelId };
    const original = context(target, [], { backendInstanceGeneration: 7 });
    const binding = await adapter.createSession(input, original);
    const bound = { ...original, binding };
    const started = provider.transport!.requests.find(request => request.method === "thread/start")!.params as JsonObject;
    expect(started["modelProvider"]).toBe(processProvider);
    const routes = (started["config"] as JsonObject)["model_providers"];
    expect(routes).toHaveProperty(processProvider);
    const parent = provider.threads.get(binding.nativeSessionId!)!;
    parent.turns.push(historyTurn(0), historyTurn(1));
    const recordBinding = vi.fn();
    const cloned = await adapter.clone(bound, { sessionId: "cloned", target, recordBinding });
    const side = await adapter.fork("history-turn-0", bound, { sessionId: "side", target, recordBinding,
      completedSnapshot: { kind: "completed_assistant", nativeBoundaryId: "history-turn-0" } });
    expect(recordBinding.mock.calls).toEqual([[cloned], [side.binding]]);
    expect(provider.threads.get(side.binding.nativeSessionId!)!.turns).toEqual(parent.turns.slice(0, 1));
    const requests = provider.transport!.requests;
    const forks = requests.filter(request => request.method === "thread/fork");
    expect(forks).toHaveLength(2);
    for (const fork of forks) expect(fork.params).toMatchObject({ threadId: binding.nativeSessionId, modelProvider: processProvider,
      model: input.modelId, config: { model_providers: routes, "shell_environment_policy.exclude": managedProviders.secretEnvironmentNames } });
    expect(requests.filter(request => request.method === "thread/unsubscribe").map(request => request.params))
      .toEqual([{ threadId: cloned.nativeSessionId }, { threadId: side.binding.nativeSessionId }]);
    expect(account.transport!.requests.some(request => request.method === "thread/fork" || request.method === "thread/unsubscribe")).toBe(false);
  });

  it("forks only through a proven native turn boundary and detaches the derived binding without closing the source", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const sourceContext = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "fork-source-message"
    });
    setup.fake.threads.get(binding.nativeSessionId!)!.turns.push(...Array.from({ length: 100 }, (_, index) => historyTurn(index)));
    await setup.adapter.send({
      text: "create a fork point",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, sourceContext);
    await setup.fake.completeTurn(binding.nativeSessionId!);

    const recordBinding = vi.fn((derived: NativeSessionBinding) => {
      expect(derived.nativeSessionId).not.toBe(binding.nativeSessionId);
      expect(setup.fake.transport?.requests.some((request) => request.method === "thread/unsubscribe")).toBe(false);
    });
    const derivedWorkspace = join(setup.target.workspaceRoot, "derived-workspace");
    await mkdir(derivedWorkspace);
    const derivedTarget = { ...sourceContext.target, workspaceRoot: derivedWorkspace };
    expect((await setup.adapter.describe()).capabilities.get("workspace.derive")).toMatchObject({ supported: true });
    const forkRequestsBeforeMismatch = setup.fake.transport?.requests.filter((request) => request.method === "thread/fork").length;
    await expect(setup.adapter.clone(sourceContext, {
      sessionId: "mismatched-target-session",
      target: { ...derivedTarget, trusted: !derivedTarget.trusted },
      recordBinding: vi.fn()
    })).rejects.toMatchObject({
      publicError: {
        code: "CODEX_SESSION_DERIVATION_TARGET_MISMATCH",
        stateMayHaveChanged: false
      }
    });
    expect(setup.fake.transport?.requests.filter((request) => request.method === "thread/fork"))
      .toHaveLength(forkRequestsBeforeMismatch ?? 0);
    const derived = await setup.adapter.fork("fork-source-message", sourceContext, {
      sessionId: "derived-session",
      target: derivedTarget,
      recordBinding
    });
    expect(recordBinding).toHaveBeenCalledExactlyOnceWith(derived.binding);
    const forkRequest = setup.fake.transport?.requests.find((request) => request.method === "thread/fork");
    expect(forkRequest?.params).toMatchObject({
      threadId: binding.nativeSessionId,
      lastTurnId: "turn-1",
      cwd: derivedWorkspace
    });
    await expect(setup.adapter.detachSession(derived.binding, {
      ...sourceContext,
      target: derivedTarget,
      binding: derived.binding
    })).resolves.toBeUndefined();

    await expect(setup.adapter.send({
      text: "source remains attached",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, { ...sourceContext, operationId: "source-after-fork" })).resolves.toBeUndefined();
    await setup.fake.completeTurn(binding.nativeSessionId!);
    expect(events.at(-1)).toEqual({ type: "done", outcome: "completed" });
    const cleanupContext = { ...sourceContext, sessionId: "derived-session", binding: derived.binding };
    expect(setup.adapter.supportsDetachedSessionDeletion(cleanupContext)).toBe(true);
    const nativeStarts = setup.fake.transport!.requests.filter((entry) => entry.method === "thread/start" || entry.method === "thread/resume");
    await setup.adapter.deleteSession(derived.binding, cleanupContext);
    expect(setup.fake.threads.has(derived.binding.nativeSessionId!)).toBe(false);
    expect(setup.fake.threads.has(binding.nativeSessionId!)).toBe(true);
    expect(setup.fake.transport!.requests.filter((entry) => entry.method === "thread/start" || entry.method === "thread/resume")).toEqual(nativeStarts);
  });

  it("snapshots only a completed assistant prefix while the parent keeps streaming and rejects an in-progress boundary", async () => {
    const setup = await createSetup(), events: EventPayload[] = [];
    const initial = context(setup.target, events, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initial);
    const parent = setup.fake.threads.get(binding.nativeSessionId!)!;
    parent.turns.push(historyTurn(0, "Completed assistant context"));
    const active = { ...initial, binding, operationId: "active-parent-turn" };
    await setup.adapter.send(prompt("Still running parent work"), active);
    const activeTurn = parent.turns.at(-1)!, before = setup.fake.transport!.requests.length;
    const recordBinding = vi.fn();
    const derived = await setup.adapter.fork("history-turn-0", { ...active, operationId: "completed-side-chat" }, { sessionId: "side-chat",
      target: setup.target, completedSnapshot: { kind: "completed_assistant", nativeBoundaryId: "history-turn-0" }, recordBinding });
    expect(recordBinding).toHaveBeenCalledExactlyOnceWith(derived.binding);
    expect(setup.fake.threads.get(derived.binding.nativeSessionId!)!.turns).toEqual([parent.turns[0]]);
    expect(parent.status["type"]).toBe("active"); expect(parent.turns.at(-1)).toBe(activeTurn);
    expect(setup.fake.transport!.requests.slice(before).some(request => request.method === "turn/interrupt")).toBe(false);
    const starts = setup.fake.transport!.requests.filter(request => request.method === "thread/fork").length;
    await expect(setup.adapter.fork(String(activeTurn["id"]), { ...active, operationId: "unfinished-side-chat" }, { sessionId: "invalid-side-chat",
      target: setup.target, completedSnapshot: { kind: "completed_assistant", nativeBoundaryId: String(activeTurn["id"]) }, recordBinding: vi.fn() }))
      .rejects.toMatchObject({ publicError: { code: "CODEX_COMPLETED_SNAPSHOT_BOUNDARY_INVALID", stateMayHaveChanged: false } });
    expect(setup.fake.transport!.requests.filter(request => request.method === "thread/fork")).toHaveLength(starts);
    const persistent = { ...initial, sessionId: "side-chat", binding: derived.binding, generation: derived.binding.generation,
      runtimePolicy: "review_read_only" as const, persistentReadOnly: "side_chat" as const };
    await expect(setup.adapter.resumeSession(derived.binding, persistent)).resolves.toMatchObject({ permissionMode: "ask", fastMode: false });
    await expect(setup.adapter.getNativeHistoryProjection(persistent)).resolves.toMatchObject({ events: expect.any(Array) });
    await expect(setup.adapter.getNativeHistoryProjection({ ...persistent, persistentReadOnly: undefined }))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_OPERATION_DENIED" } });
    await expect(setup.adapter.setFastMode(true, persistent))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_OPERATION_DENIED" } });
    expect(setup.fake.transport!.requests.findLast(request => request.method === "thread/resume")!.params).toMatchObject({ ephemeral: false,
      approvalPolicy: "never", permissions: "joko-review-readonly", environments: [] });
    await setup.fake.completeTurn(binding.nativeSessionId!);
  });

  it("rewinds paginated history to an exact retained turn and treats the retained tail as a no-op", async () => {
    const setup = await createRewindSetup();
    expect(setup.transport.requests.find((entry) => entry.method === "thread/start")?.params).toMatchObject({ historyMode: "paginated" });
    expect((await setup.adapter.describe()).capabilities.get("session.rewind")?.supported).toBe(true);
    const retained = structuredClone(setup.thread.turns.slice(0, 1));
    await setup.adapter.navigateTree({ kind: "native_entry", entryId: "history-item-0" }, false, setup.bound, undefined, navigationAuthority);
    expect(setup.transport.requests.filter((entry) => entry.method === "thread/revert").map((entry) => entry.params))
      .toEqual([{ threadId: setup.binding.nativeSessionId, beforeTurnId: "history-turn-1" }]);
    expect(setup.thread.turns).toEqual(retained);
    const projection = await setup.adapter.getNativeHistoryProjection(setup.bound);
    expect(projection.activeEntryId).toBe("history-item-0");
    await setup.adapter.navigateTree({ kind: "native_entry", entryId: "history-turn-0" }, false, setup.bound, undefined, navigationAuthority);
    expect(setup.transport.requests.filter((entry) => entry.method === "thread/revert")).toHaveLength(1);
    await setup.adapter.send(prompt("Continue the confirmed prefix"), { ...setup.bound, operationId: "after-confirmed-rewind" });
  });

  it("clears the first turn with an explicit start target, preserves its binding, and resumes the empty prefix", async () => {
    const setup = await createRewindSetup();
    expect((await setup.adapter.describe()).capabilities.get("session.rewind_to_start")?.supported).toBe(true);
    await setup.adapter.navigateTree({ kind: "session_start" }, false, setup.bound, undefined, navigationAuthority);
    expect(setup.transport.requests.filter((entry) => entry.method === "thread/revert").map((entry) => entry.params))
      .toEqual([{ threadId: setup.binding.nativeSessionId, beforeTurnId: "history-turn-0" }]);
    expect(setup.thread.turns).toEqual([]);
    expect(await setup.adapter.getNativeHistoryProjection(setup.bound)).toMatchObject({ activeNavigationTarget: { kind: "session_start" }, activeLineage: [] });
    await setup.adapter.navigateTree({ kind: "session_start" }, false, setup.bound, undefined, navigationAuthority);
    expect(setup.transport.requests.filter((entry) => entry.method === "thread/revert")).toHaveLength(1);
    await setup.adapter.closeSession(setup.binding, setup.bound);
    await setup.adapter.resumeSession(setup.binding, setup.bound);
    expect((await setup.adapter.getNativeHistoryProjection(setup.bound)).activeNavigationTarget).toEqual({ kind: "session_start" });
    await setup.adapter.send(prompt("Continue the empty prefix"), { ...setup.bound, operationId: "after-start-rewind" });
    expect(setup.thread.turns).toHaveLength(1);
  });

  it.each(["middle-item", "missing", "empty", "mode", "busy", "background", "summary", "instructions"] as const)("rejects an inexact or unavailable %s rewind without native mutation", async (boundary) => {
    const setup = await createRewindSetup();
    let entryId = "history-item-0";
    if (boundary === "middle-item") (setup.thread.turns[0]!["items"] as JsonObject[]).push({ id: "later-item", type: "agentMessage", text: "Later output" });
    if (boundary === "missing") entryId = "missing-item";
    if (boundary === "empty") entryId = "";
    if (boundary === "mode") setup.thread.historyMode = "legacy";
    if (boundary === "busy") setup.thread.status = { type: "active", activeFlags: [] };
    if (boundary === "background") (setup.thread.turns[1]!["items"] as JsonObject[]).push({
      id: "active-spawn", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", receiverThreadIds: ["active-child"], agentsStates: { "active-child": { status: "running", message: null } }
    });
    await expect(setup.adapter.navigateTree({ kind: "native_entry", entryId: entryId }, boundary === "summary", setup.bound, boundary === "instructions" ? "Summary instruction" : undefined, navigationAuthority))
      .rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(setup.transport.requests.some((entry) => entry.method === "thread/revert")).toBe(false);
    expect(setup.thread.turns).toHaveLength(3);
  });

  it.each(["lost-ack-confirmed", "lost-ack-unchanged", "hydrate-failed", "invalid-reply", "cancelled-after-write"] as const)("keeps the exact rewind outcome across %s without replay", async (boundary) => {
    const setup = await createRewindSetup();
    const cancellation = new AbortController();
    const request = setup.transport.request.bind(setup.transport);
    let reverted = false;
    const intercepted = vi.spyOn(setup.transport, "request").mockImplementation(async (method, params, options) => {
      if (method === "thread/revert" && boundary === "lost-ack-unchanged") throw new TransportFault("request_timeout", "Fixture outcome is unknown.", { stateMayHaveChanged: true });
      if (method === "thread/read" && reverted && boundary === "hydrate-failed") throw new TransportFault("request_timeout", "Fixture hydration failed.");
      const result = await request(method, params, options);
      if (method !== "thread/revert") return result;
      reverted = true;
      if (boundary === "lost-ack-confirmed") throw new TransportFault("request_timeout", "Fixture acknowledgement lost.", { stateMayHaveChanged: true });
      if (boundary === "invalid-reply") return { thread: { id: "foreign-thread", turns: [], historyMode: "paginated" } };
      if (boundary === "cancelled-after-write") cancellation.abort();
      return result;
    });
    const result = setup.adapter.navigateTree({ kind: "native_entry", entryId: "history-item-0" }, false, { ...setup.bound, signal: cancellation.signal }, undefined, navigationAuthority);
    if (boundary === "lost-ack-confirmed") await expect(result).resolves.toEqual({ kind: "in_place" });
    else await expect(result).rejects.toMatchObject({ publicError: { code: "CODEX_REWIND_UNKNOWN", stateMayHaveChanged: true, retryable: false } });
    expect(intercepted.mock.calls.filter(([method]) => method === "thread/revert")).toHaveLength(1);
    intercepted.mockRestore();
    if (boundary !== "lost-ack-confirmed") {
      await setup.adapter.getNativeHistoryProjection(setup.bound);
      await expect(setup.adapter.send(prompt("Do not guess the outcome"), { ...setup.bound, operationId: "after-unknown-rewind" }))
        .rejects.toMatchObject({ publicError: { code: "CODEX_REWIND_UNKNOWN" } });
      await expect(setup.adapter.navigateTree({ kind: "native_entry", entryId: "history-item-0" }, false, setup.bound, undefined, navigationAuthority))
        .rejects.toMatchObject({ publicError: { code: "CODEX_REWIND_UNKNOWN" } });
    }
  });

  it.each([false, true])("bounds read-only rewind confirmation after continuing native arrivals: %s", async (continuing) => {
    const setup = await createRewindSetup();
    const request = setup.transport.request.bind(setup.transport);
    let reverted = false;
    let confirmationReads = 0;
    const intercepted = vi.spyOn(setup.transport, "request").mockImplementation(async (method, params, options) => {
      const result = await request(method, params, options);
      if (method === "thread/revert") reverted = true;
      if (method === "thread/read" && reverted) {
        confirmationReads++;
        if (continuing || confirmationReads === 1) {
          await setup.transport.emitNotification("thread/reverted", { threadId: setup.binding.nativeSessionId! });
        }
      }
      return result;
    });
    const pending = setup.adapter.navigateTree({ kind: "native_entry", entryId: "history-item-0" }, false, setup.bound, undefined, navigationAuthority);
    if (continuing) {
      await expect(pending).rejects.toMatchObject({ publicError: { code: "CODEX_REWIND_UNKNOWN", stateMayHaveChanged: true } });
      expect(confirmationReads).toBe(2);
    } else {
      await expect(pending).resolves.toEqual({ kind: "in_place" });
      expect(confirmationReads).toBe(3);
    }
    expect(intercepted.mock.calls.filter(([method]) => method === "thread/revert")).toHaveLength(1);
  });

  it("fences new input and controls while rewind preparation is pending and retires its source before write", async () => {
    const setup = await createRewindSetup();
    const request = setup.transport.request.bind(setup.transport);
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const intercepted = vi.spyOn(setup.transport, "request").mockImplementationOnce(async (method, params, options) => {
      entered(); await held; return request(method, params, options);
    });
    const pending = setup.adapter.navigateTree({ kind: "native_entry", entryId: "history-item-0" }, false, setup.bound, undefined, navigationAuthority).catch((error: unknown) => error);
    await waiting;
    for (const mutation of [
      () => setup.adapter.send(prompt("Pending input"), { ...setup.bound, operationId: "during-rewind" }),
      () => setup.adapter.setFastMode(false, setup.bound),
      () => setup.adapter.compact(undefined, setup.bound),
      () => setup.adapter.clone(setup.bound, { sessionId: "derived", target: setup.bound.target, recordBinding: () => undefined })
    ]) await expect(mutation()).rejects.toMatchObject({ publicError: { code: "CODEX_REWIND_BUSY", stateMayHaveChanged: false } });
    await setup.adapter.closeSession(setup.binding, setup.bound);
    release();
    expect(await pending).toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(intercepted.mock.calls.some(([method]) => method === "thread/revert")).toBe(false);
  });

  it.each(["reverted", "cancel", "close"] as const)("rechecks a prepared rewind across %s at the final host dispatch boundary", async (boundary) => {
    const setup = await createRewindSetup();
    const cancellation = new AbortController();
    const request = setup.host.request.bind(setup.host);
    const ensureStarted = setup.host.ensureStarted.bind(setup.host);
    vi.spyOn(setup.host, "request").mockImplementation((method, params, options) => {
      if (method === "thread/revert") vi.spyOn(setup.host, "ensureStarted").mockImplementationOnce(async () => {
        if (boundary === "reverted") await setup.transport.emitNotification("thread/reverted", { threadId: setup.binding.nativeSessionId! });
        if (boundary === "cancel") cancellation.abort();
        if (boundary === "close") await setup.adapter.closeSession(setup.binding, setup.bound);
        return ensureStarted();
      });
      return request(method, params, options);
    });
    await expect(setup.adapter.navigateTree({ kind: "native_entry", entryId: "history-item-0" }, false, { ...setup.bound, signal: cancellation.signal }, undefined, navigationAuthority))
      .rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(setup.transport.requests.some((entry) => entry.method === "thread/revert")).toBe(false);
    expect(setup.thread.turns).toHaveLength(3);
  });

  it("requires explicit confirmation of paginated mode on new native threads", async () => {
    const setup = await createSetup();
    setup.fake.threadStartResponseOverrides = { thread: { id: "thread-1", cwd: setup.target.workspaceRoot, turns: [], historyMode: "legacy" } };
    await expect(setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 })))
      .rejects.toMatchObject({ publicError: { code: "CODEX_HISTORY_MODE_UNCONFIRMED", stateMayHaveChanged: true } });
    expect(setup.fake.transport!.requests.filter((entry) => entry.method === "thread/start")).toHaveLength(1);
  });

  it("refuses rewind when earlier input is still preparing before its native request", async () => {
    let entered!: () => void;
    let release!: (value: { data: Uint8Array; mimeType: string }) => void;
    const preparing = new Promise<void>((resolve) => { entered = resolve; });
    const data = new Uint8Array([1, 2, 3]);
    const setup = await createRewindSetup({ readBlob: async () => { entered(); return new Promise((resolve) => { release = resolve; }); } });
    const cancellation = new AbortController();
    const pending = setup.adapter.send({ ...prompt("Prepared input"), images: [{ blob: { id: "held-image", byteLength: data.byteLength, sha256: createHash("sha256").update(data).digest("hex"), mimeType: "image/png" } }] }, { ...setup.bound, operationId: "prepared-before-rewind", signal: cancellation.signal }).catch((error: unknown) => error);
    await preparing;
    await expect(setup.adapter.navigateTree({ kind: "native_entry", entryId: "history-item-0" }, false, setup.bound, undefined, navigationAuthority)).rejects.toMatchObject({ publicError: { code: "CODEX_REWIND_BUSY" } });
    cancellation.abort(); release({ data, mimeType: "image/png" }); await pending;
    expect(setup.transport.requests.some((entry) => entry.method === "thread/revert")).toBe(false);
  });

  it.each([
    { wait: "host", boundary: "reverted" },
    { wait: "host", boundary: "cancel" },
    { wait: "host", boundary: "close" },
    { wait: "transport", boundary: "reverted" },
    { wait: "transport", boundary: "cancel" },
    { wait: "transport", boundary: "close" }
  ] as const)("does not dispatch a selected fork after $boundary during the $wait wait", async ({ wait, boundary }) => {
    const setup = await createSetup();
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }));
    const base = context(setup.target, [], { binding, backendInstanceGeneration: 7, operationId: "selected-fork-boundary" });
    await setup.adapter.send(prompt("Completed fork point"), base);
    await setup.fake.completeTurn(binding.nativeSessionId!);
    const cancellation = new AbortController();
    const transport = setup.fake.transport!;
    const invalidate = async () => {
      if (boundary === "reverted") await transport.emitNotification("thread/reverted", { threadId: binding.nativeSessionId! });
      if (boundary === "cancel") cancellation.abort();
      if (boundary === "close") await setup.adapter.closeSession(binding, base);
    };
    if (wait === "host") {
      const request = setup.host.request.bind(setup.host);
      const ensureStarted = setup.host.ensureStarted.bind(setup.host);
      vi.spyOn(setup.host, "request").mockImplementation((method, params, options) => {
        if (method === "thread/fork") {
          vi.spyOn(setup.host, "ensureStarted").mockImplementationOnce(async () => {
            await invalidate();
            return ensureStarted();
          });
        }
        return request(method, params, options);
      });
    } else {
      const request = transport.request.bind(transport);
      vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
        if (method === "thread/fork") await invalidate();
        return request(method, params, options);
      });
    }
    const recordBinding = vi.fn();
    await expect(setup.adapter.fork("selected-fork-boundary", { ...base, signal: cancellation.signal }, {
      sessionId: "derived-session", target: base.target, recordBinding
    })).rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(recordBinding).not.toHaveBeenCalled();
    expect(transport.requests.some((request) => request.method === "thread/fork")).toBe(false);
    expect(setup.fake.threads.size).toBe(1);
  });

  it.each([
    { response: "source", code: "CODEX_SESSION_FORK_IDENTITY_MISMATCH" },
    { response: "foreign-target", code: "CODEX_SESSION_FORK_TARGET_MISMATCH" },
    { response: "missing-target", code: "CODEX_SESSION_FORK_TARGET_MISMATCH" },
    { response: "malformed", code: "CODEX_SESSION_FORK_INVALID_RESPONSE" },
    { response: "malformed-history", code: "CODEX_SESSION_FORK_INVALID_RESPONSE" }
  ])("rejects a $response fork reply without detaching the source thread", async ({ response, code }) => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const bound = context(setup.target, events, { binding, backendInstanceGeneration: 7 });
    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    const foreignRoot = await realpath(tmpdir());
    const interceptor = vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const result = await request(method, params, options);
      if (method !== "thread/fork") return result;
      if (response === "malformed") return { thread: { id: null } };
      const envelope = result as JsonObject;
      const thread = { ...(envelope["thread"] as JsonObject) };
      if (response === "source") thread["id"] = binding.nativeSessionId!;
      if (response === "foreign-target") thread["cwd"] = foreignRoot;
      if (response === "missing-target") delete thread["cwd"];
      if (response === "malformed-history") thread["turns"] = "invalid";
      return { ...envelope, thread };
    });

    const recordBinding = vi.fn();
    const failure: unknown = await setup.adapter.clone(bound, { sessionId: "derived-session", target: bound.target, recordBinding }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ publicError: { code, stateMayHaveChanged: true, retryable: false } });
    expect(JSON.stringify(failure)).not.toContain(foreignRoot);
    expect(JSON.stringify(failure)).not.toContain(binding.nativeSessionId);
    const knownDerived = response !== "source" && response !== "malformed";
    expect(recordBinding).toHaveBeenCalledTimes(knownDerived ? 1 : 0);
    const released = transport.requests.filter((entry) => entry.method === "thread/unsubscribe");
    expect(released).toHaveLength(knownDerived ? 1 : 0);
    expect(released.some((entry) => (entry.params as JsonObject)["threadId"] === binding.nativeSessionId)).toBe(false);
    expect(transport.requests.some((entry) => entry.method === "thread/delete")).toBe(false);
    interceptor.mockRestore();

    await expect(setup.adapter.send(prompt("source remains attached"), {
      ...bound,
      operationId: "source-after-invalid-fork"
    })).resolves.toBeUndefined();
    await setup.fake.completeTurn(binding.nativeSessionId!);
    expect(events.at(-1)).toEqual({ type: "done", outcome: "completed" });
  });

  it.each(["source-closed", "receipt-rejected", "detach-rejected"] as const)("retains the exact clone receipt across %s and never releases the source by derived identity", async (boundary) => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const bound = context(setup.target, events, { binding, backendInstanceGeneration: 7 });
    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    let nativeDerivedId: string | undefined;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      if (method === "thread/unsubscribe" && (params as JsonObject)["threadId"] === nativeDerivedId && boundary === "detach-rejected") {
        throw new TransportFault("request_timeout", "Unsubscribe response unavailable", { stateMayHaveChanged: true });
      }
      const response = await request(method, params, options);
      if (method === "thread/fork") {
        nativeDerivedId = ((response as JsonObject)["thread"] as JsonObject)["id"] as string;
        if (boundary === "source-closed") await setup.adapter.closeSession(binding, bound);
      }
      return response;
    });
    const recordBinding = vi.fn((derived: NativeSessionBinding) => {
      expect(derived.nativeSessionId).toBe(nativeDerivedId);
      if (boundary === "receipt-rejected") throw new Error("Receipt storage unavailable");
    });
    const failure = await setup.adapter.clone(bound, { sessionId: "derived-session", target: bound.target, recordBinding }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(recordBinding).toHaveBeenCalledTimes(1);
    if (boundary === "source-closed") expect(failure).toMatchObject({ publicError: { code: "CODEX_RUNTIME_GENERATION_STALE", stateMayHaveChanged: true } });
    if (boundary === "detach-rejected") expect(failure).toMatchObject({ publicError: { code: "CODEX_SESSION_FORK_DETACH_FAILED", stateMayHaveChanged: true } });
    if (boundary !== "source-closed") {
      expect(transport.requests.some((entry) => entry.method === "thread/unsubscribe" && (entry.params as JsonObject)["threadId"] === binding.nativeSessionId)).toBe(false);
      await setup.adapter.send(prompt("source still owns its event sink"), { ...bound, operationId: "after-clone-failure" });
      await setup.fake.completeTurn(binding.nativeSessionId!);
      expect(events.at(-1)).toEqual({ type: "done", outcome: "completed" });
    }
  });

  it("rejects detached deletion through another owner or profile before issuing native deletion", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const bound = context(setup.target, events, { binding, backendInstanceGeneration: 7 });
    await expect(setup.adapter.deleteSession(binding, { ...bound, sessionId: "another-product-session" }))
      .rejects.toMatchObject({ publicError: { code: "CODEX_SESSION_ACTIVE", stateMayHaveChanged: false } });
    const profileDirectory = await mkdtemp(join(tmpdir(), "joko-codex-delete-profile-"));
    cleanups.push(() => rm(profileDirectory, { recursive: true, force: true }));
    const otherProfile = await createSetup(7, { profileDirectory });
    await expect(otherProfile.adapter.deleteSession(binding, context(otherProfile.target, [], { binding, backendInstanceGeneration: 7 })))
      .rejects.toMatchObject({ publicError: { code: "CODEX_NATIVE_REFERENCE_INVALID", stateMayHaveChanged: false } });
    expect(setup.fake.transport!.requests.some((entry) => entry.method === "thread/delete")).toBe(false);
    expect(otherProfile.fake.transport?.requests.some((entry) => entry.method === "thread/delete") ?? false).toBe(false);
  });

  it("reads an exact previous thread without treating an unmaterialized thread as deleted", async () => {
    const setup = await createSetup();
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 })
    );
    const bound = context(setup.target, [], { binding, backendInstanceGeneration: 7 });
    expect(await setup.adapter.inspectNativeSessionDeletion(binding, bound)).toBe("present");
    expect(await setup.adapter.inspectNativeSessionDeletion(binding, {
      ...bound, binding: { ...binding, generation: binding.generation + 1 }
    })).toBe("unknown");
    setup.fake.threads.delete(binding.nativeSessionId!);
    expect(await setup.adapter.inspectNativeSessionDeletion(binding, bound)).toBe("unknown");
    expect(setup.fake.transport?.requests.filter((entry) => entry.method === "thread/delete")).toEqual([]);
  });

  it("keeps the steer target selected at entry when native turns change before the first continuation", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const base = context(setup.target, events, { binding, backendInstanceGeneration: 7, operationId: "entry-first-turn" });
    await setup.adapter.send(prompt("First turn"), base);
    const transport = setup.fake.transport!;
    const thread = setup.fake.threads.get(binding.nativeSessionId!)!;
    const firstTurn = thread.turns.at(-1)!;
    const pending = setup.adapter.send({ ...prompt("Steer the first turn"), disposition: "steer" }, {
      ...base,
      operationId: "entry-steer-first-turn"
    }).catch((error: unknown) => error);

    firstTurn["status"] = "completed";
    thread.status = { type: "idle" };
    const completed = transport.emitNotification("turn/completed", { threadId: thread.id, turn: firstTurn });
    const started = transport.request("turn/start", {
      threadId: thread.id,
      input: [],
      clientUserMessageId: "native-second-turn"
    });
    await Promise.all([completed, started]);

    expect(await pending).toMatchObject({ publicError: { code: "CODEX_ACTIVE_TURN_REQUIRED", stateMayHaveChanged: false } });
    expect(transport.requests.filter((request) => request.method === "turn/steer")).toEqual([]);
    expect(thread.turns.at(-1)?.["id"]).toBe("turn-2");
    expect(thread.turns.flatMap((turn) => turn["items"] as JsonObject[])
      .some((item) => item["clientId"] === "entry-steer-first-turn")).toBe(false);
  });

  it.each(["closed", "disconnected"] as const)("does not restore a %s runtime to select a steer target", async (boundary) => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const base = context(setup.target, events, { binding, backendInstanceGeneration: 7, operationId: "bound-steer-start" });
    await setup.adapter.send(prompt("First turn"), base);
    if (boundary === "closed") await setup.adapter.closeSession(binding, base);
    else await setup.fake.transport!.exit();
    const resume = vi.spyOn(setup.adapter, "resumeSession");

    await expect(setup.adapter.send({ ...prompt("Keep the selected turn"), disposition: "steer" }, {
      ...base,
      operationId: "retired-runtime-steer"
    })).rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });

    expect(resume).not.toHaveBeenCalled();
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/steer")).toEqual([]);
  });

  it.each(["next_turn", "cancel", "close", "generation"] as const)("does not dispatch a prepared steer across %s", async (boundary) => {
    const data = Buffer.from("bounded image fixture");
    let releaseImage!: (value: { readonly data: Uint8Array; readonly mimeType: string }) => void;
    let imageRequested!: () => void;
    const requested = new Promise<void>((resolve) => { imageRequested = resolve; });
    const image = new Promise<{ readonly data: Uint8Array; readonly mimeType: string }>((resolve) => { releaseImage = resolve; });
    const setup = await createSetup(7, { readBlob: async () => { imageRequested(); return image; } });
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const base = context(setup.target, events, { binding, backendInstanceGeneration: 7, operationId: "first-turn" });
    await setup.adapter.send(prompt("First turn"), base);
    const cancellation = new AbortController();
    const pending = setup.adapter.send({
      ...prompt("Steer the first turn"),
      disposition: "steer",
      images: [{ blob: { id: "steer-image", byteLength: data.byteLength, sha256: createHash("sha256").update(data).digest("hex"), mimeType: "image/png" } }]
    }, { ...base, operationId: "steer-first-turn", signal: cancellation.signal }).catch((error: unknown) => error);
    await requested;
    if (boundary === "next_turn") {
      await setup.fake.completeTurn(binding.nativeSessionId!);
      await setup.adapter.send(prompt("Second turn"), { ...base, operationId: "second-turn" });
    } else if (boundary === "cancel") {
      cancellation.abort();
    } else {
      await setup.adapter.closeSession(binding, base);
      if (boundary === "generation") {
        await setup.adapter.resumeSession(binding, { ...base, generation: 2, binding: { ...binding, generation: 2 } });
      }
    }
    if (boundary !== "next_turn") expect(await pending).toMatchObject({ publicError: { stateMayHaveChanged: false } });
    releaseImage({ data, mimeType: "image/png" });
    expect(await pending).toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/steer")).toEqual([]);
    expect(setup.fake.threads.get(binding.nativeSessionId!)?.turns.flatMap((turn) => turn["items"] as JsonObject[])
      .some((item) => item["clientId"] === "steer-first-turn")).toBe(false);
  });

  it("steers only the active native turn and forwards cancellation to the RPC wait", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const base = context(setup.target, events, { binding, backendInstanceGeneration: 7, operationId: "steer-owner-start" });
    await setup.adapter.send(prompt("First turn"), base);
    const cancellation = new AbortController();
    await setup.adapter.send({ ...prompt("Same turn"), disposition: "steer" }, { ...base, operationId: "steer-owner-message", signal: cancellation.signal });
    const requests = setup.fake.transport!.requests.filter((request) => request.method === "turn/steer");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.params).toMatchObject({ threadId: binding.nativeSessionId, expectedTurnId: "turn-1", clientUserMessageId: "steer-owner-message" });
    expect(requests[0]?.options.signal?.aborted).toBe(false);
    cancellation.abort();
    expect(requests[0]?.options.signal?.aborted).toBe(true);
    expect(setup.fake.threads.get(binding.nativeSessionId!)?.turns).toHaveLength(1);
    await expect(setup.fake.transport!.request("turn/steer", { threadId: binding.nativeSessionId!, expectedTurnId: "another-turn", input: [] }))
      .rejects.toMatchObject({ rpcCode: -32602 });
    await setup.fake.completeTurn(binding.nativeSessionId!);
    await expect(setup.fake.transport!.request("turn/steer", { threadId: binding.nativeSessionId!, expectedTurnId: "turn-1", input: [] }))
      .rejects.toMatchObject({ rpcCode: -32602 });
  });

  it("cancels steer admission when the runtime closes during the host readiness wait", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const base = context(setup.target, events, { binding, backendInstanceGeneration: 7, operationId: "before-admission-close" });
    await setup.adapter.send(prompt("First turn"), base);
    const ensureStarted = setup.host.ensureStarted.bind(setup.host);
    vi.spyOn(setup.host, "ensureStarted").mockImplementationOnce(async () => {
      await setup.adapter.closeSession(binding, base);
      return ensureStarted();
    });
    await expect(setup.adapter.send({ ...prompt("Stop before dispatch"), disposition: "steer" }, { ...base, operationId: "closed-at-admission" }))
      .rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/steer")).toEqual([]);
  });

  it("keeps an in-flight cancelled steer unknown and does not send it again after a late response", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const base = context(setup.target, events, { binding, backendInstanceGeneration: 7, operationId: "inflight-steer-start" });
    await setup.adapter.send(prompt("First turn"), base);
    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    let entered!: () => void;
    const admitted = new Promise<void>((resolve) => { entered = resolve; });
    let lateAck!: (value: JsonObject) => void;
    const intercepted = vi.spyOn(transport, "request").mockImplementation((method, params, options) => {
      if (method !== "turn/steer") return request(method, params, options);
      return new Promise((resolve, reject) => {
        lateAck = resolve;
        options!.signal!.addEventListener("abort", () => reject(new TransportFault("closed", "Scripted delivery is uncertain.", { stateMayHaveChanged: true })), { once: true });
        entered();
      });
    });
    const cancellation = new AbortController();
    const pending = setup.adapter.send({ ...prompt("Unconfirmed input"), disposition: "steer" }, { ...base, operationId: "inflight-steer", signal: cancellation.signal });
    await admitted;
    cancellation.abort();
    await expect(pending).rejects.toMatchObject({ publicError: { code: "CODEX_DISPATCH_UNKNOWN", stateMayHaveChanged: true } });
    lateAck({ turnId: "turn-1" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(intercepted.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
    expect(transport.requests.filter((value) => value.method === "turn/start")).toHaveLength(1);
  });

  it("reconciles a lost steer ACK only in its original turn without replacing a later active turn", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const base = context(setup.target, events, { binding, backendInstanceGeneration: 7, operationId: "lost-steer-start" });
    await setup.adapter.send(prompt("First turn"), base);
    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    let loseResponse = true;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const response = await request(method, params, options);
      if (method === "turn/steer" && loseResponse) {
        loseResponse = false;
        await setup.fake.completeTurn(binding.nativeSessionId!);
        setup.fake.threads.get(binding.nativeSessionId!)!.turns.push(...Array.from({ length: 100 }, (_, index) => historyTurn(index)));
        await setup.adapter.send(prompt("Second turn"), { ...base, operationId: "lost-steer-second-turn" });
        throw new TransportFault("request_timeout", "Scripted acknowledgement was lost.", { stateMayHaveChanged: true });
      }
      return response;
    });
    await setup.adapter.send({ ...prompt("Accepted in first turn"), disposition: "steer" }, { ...base, operationId: "lost-steer-first-turn" });
    await expect(setup.adapter.inspectSession(binding, base)).resolves.toMatchObject({ streaming: true });
    expect(transport.requests.filter((value) => value.method === "turn/steer")).toHaveLength(1);
    expect(transport.requests.filter((value) => value.method === "thread/turns/list" && (value.params as JsonObject)["sortDirection"] === "asc")).toHaveLength(2);
    await setup.adapter.send({ ...prompt("Explicit new steer"), disposition: "steer" }, { ...base, operationId: "explicit-second-steer" });
    expect(transport.requests.filter((value) => value.method === "turn/steer").at(-1)?.params).toMatchObject({ expectedTurnId: "turn-2" });
  });

  it("does not clear a newer active turn when an older accepted start is confirmed by complete history", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const base = context(setup.target, events, { binding, backendInstanceGeneration: 7, operationId: "lost-start-first" });
    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    let first = true;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const result = await request(method, params, options);
      if (method === "turn/start" && first) {
        first = false;
        await setup.fake.completeTurn(binding.nativeSessionId!);
        await setup.adapter.send(prompt("New active turn"), { ...base, operationId: "new-active-second" });
        throw new TransportFault("request_timeout", "The earlier start acknowledgement was lost.", { stateMayHaveChanged: true });
      }
      return result;
    });
    await setup.adapter.send(prompt("Earlier completed turn"), base);
    await expect(setup.adapter.inspectSession(binding, base)).resolves.toMatchObject({ streaming: true });
    await setup.adapter.send({ ...prompt("Steer the current turn"), disposition: "steer" }, { ...base, operationId: "new-current-steer" });
    expect(transport.requests.filter((value) => value.method === "turn/start")).toHaveLength(2);
    expect(transport.requests.filter((value) => value.method === "turn/steer")).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ expectedTurnId: "turn-2" }) })
    ]);
  });

  it("holds manual compaction until the native compaction item is durably emitted", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const bound = context(setup.target, events, { binding, backendInstanceGeneration: 7 });
    await expect(setup.adapter.compact(undefined, bound)).resolves.toBe("compacted");
    const compactions = events.filter((event) => event.type === "compaction");
    expect(compactions).toEqual([
      expect.objectContaining({ state: "started", compactionId: "compaction-turn-1" }),
      expect.objectContaining({ state: "completed", compactionId: "compaction-turn-1" })
    ]);
  });

  it("recovers the exact active turn id before interrupting a resumed thread", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const bound = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "active-before-resume"
    });
    await setup.adapter.send({
      text: "keep this turn active",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, bound);
    await setup.adapter.closeSession(binding, bound);
    await setup.adapter.resumeSession(binding, bound);
    await setup.adapter.abort(bound);

    expect(setup.fake.transport?.requests.some((request) => request.method === "thread/turns/list")).toBe(true);
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "turn/interrupt")?.params)
      .toMatchObject({ threadId: binding.nativeSessionId, turnId: "turn-1" });
  });

  it("resumes only the same native identity across exactly one durable generation", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const nextBinding = { ...binding, generation: 2 };
    await expect(setup.adapter.resumeSession(binding, context(setup.target, events, {
      binding: nextBinding,
      backendInstanceGeneration: 7,
      generation: 2
    }))).resolves.toMatchObject({ binding: nextBinding });

    const resumeRequests = setup.fake.transport?.requests.filter((request) => request.method === "thread/resume").length ?? 0;
    const failures: readonly [NativeSessionBinding, AdapterContext][] = [
      [binding, context(setup.target, events, {
        binding: { ...binding, generation: 3 },
        backendInstanceGeneration: 7,
        generation: 3
      })],
      [nextBinding, context(setup.target, events, {
        backendInstanceGeneration: 7,
        generation: 3
      })],
      [nextBinding, context(setup.target, events, {
        binding: { ...nextBinding, nativeSessionId: "foreign", generation: 3 },
        backendInstanceGeneration: 7,
        generation: 3
      })]
    ];
    for (const [candidate, resumeContext] of failures) {
      await expect(setup.adapter.resumeSession(candidate, resumeContext))
        .rejects.toMatchObject({ publicError: { code: "CODEX_SESSION_BINDING_MISMATCH" } });
    }
    await expect(setup.adapter.resumeSession(nextBinding, context(setup.target, events, {
      binding: { opaqueRef: "codex-thread:foreign", nativeSessionId: "foreign", generation: 3 },
      backendInstanceGeneration: 7,
      generation: 3
    }))).rejects.toMatchObject({ publicError: { code: "CODEX_NATIVE_REFERENCE_INVALID" } });
    expect(setup.fake.transport?.requests.filter((request) => request.method === "thread/resume"))
      .toHaveLength(resumeRequests);
  });

  it("reads complete bounded native history only through the current thread and cwd fence", async () => {
    const setup = await createSetup(7, { maximumHistoryItems: 2, maximumHistoryEvents: 16 });
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    setup.fake.threads.get(binding.nativeSessionId!)!.turns.push({
      id: "history-turn",
      status: "completed",
      items: [
        { type: "userMessage", id: "history-user", clientId: null, content: [{ type: "text", text: "hello" }] },
        { type: "agentMessage", id: "history-assistant", text: "answer", phase: null, memoryCitation: null, delivery: null }
      ],
      error: null,
      durationMs: 4
    });
    const bound = context(setup.target, events, { binding, backendInstanceGeneration: 7 });
    await expect(setup.adapter.getNativeHistoryProjection(bound)).resolves.toMatchObject({
      activeEntryId: "history-assistant",
      activeLineage: [
        { entryId: "history-user" },
        { entryId: "history-assistant", parentEntryId: "history-user" }
      ]
    });
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "thread/read")?.params)
      .toMatchObject({ threadId: binding.nativeSessionId, includeTurns: false });

    setup.fake.nextThreadReadOverride = {
      id: binding.nativeSessionId!,
      cwd: join(setup.target.workspaceRoot, "foreign"),
      turns: []
    };
    await expect(setup.adapter.getNativeHistoryProjection(bound))
      .rejects.toMatchObject({ publicError: { code: "CODEX_NATIVE_SESSION_TARGET_MISMATCH" } });

    setup.fake.threads.get(binding.nativeSessionId!)!.turns[0]!["items"] = [
      { type: "userMessage", id: "one", content: [] },
      { type: "agentMessage", id: "two", text: "two" },
      { type: "agentMessage", id: "three", text: "three" }
    ];
    await expect(setup.adapter.getNativeHistoryProjection(bound))
      .rejects.toMatchObject({ publicError: { code: "CODEX_NATIVE_HISTORY_UNAVAILABLE" } });
  });

  it("hydrates every full history page in order and ignores unrelated or usage-only wire notifications", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    setup.fake.threads.get(binding.nativeSessionId!)!.turns.push(...Array.from({ length: 201 }, (_, index) => historyTurn(index)));
    const bound = context(setup.target, events, { binding, backendInstanceGeneration: 7 });
    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const value = await request(method, params, options);
      if (method === "thread/turns/list" && (params as JsonObject)["sortDirection"] === "asc") {
        await transport.emitNotification("thread/reverted", { threadId: "another-thread" });
        await transport.emitNotification("thread/tokenUsage/updated", {
          threadId: binding.nativeSessionId!, turnId: "history-turn-200",
          tokenUsage: { total: { totalTokens: 1, inputTokens: 1, outputTokens: 0, cachedInputTokens: 0 }, last: { totalTokens: 1, inputTokens: 1, outputTokens: 0, cachedInputTokens: 0 } }
        });
      }
      return value;
    });
    const projection = await setup.adapter.getNativeHistoryProjection(bound);
    expect(projection.activeEntryId).toBe("history-item-200");
    expect(projection.activeLineage?.map((entry) => entry.entryId)).toEqual(Array.from({ length: 201 }, (_, index) => `history-item-${index}`));
    const pages = transport.requests.filter((value) => value.method === "thread/turns/list");
    expect(pages.map((value) => value.params)).toEqual([
      { threadId: binding.nativeSessionId, sortDirection: "asc", itemsView: "full", limit: 100 },
      { threadId: binding.nativeSessionId, sortDirection: "asc", itemsView: "full", limit: 100, cursor: "turn-page-100" },
      { threadId: binding.nativeSessionId, sortDirection: "asc", itemsView: "full", limit: 100, cursor: "turn-page-200" },
      { threadId: binding.nativeSessionId, sortDirection: "desc", itemsView: "full", limit: 1 }
    ]);
    expect(pages.every((value) => value.options.signal !== undefined && value.options.timeoutMs! <= 30_000)).toBe(true);
    expect(transport.requests.filter((value) => value.method === "thread/read").every((value) => (value.params as JsonObject)["includeTurns"] === false)).toBe(true);
  });

  it.each(["cursor-loop", "duplicate-turn", "duplicate-item", "pages", "turns", "items", "aggregate-bytes"] as const)(
    "rejects incomplete full history at the %s boundary without returning a truncated projection", async (boundary) => {
      const setup = await createSetup(7, {
        ...(boundary === "pages" ? { maximumHistoryPages: 1 } : {}),
        ...(boundary === "turns" ? { maximumHistoryTurns: 100 } : {}),
        ...(boundary === "items" ? { maximumHistoryItems: 100 } : {}),
        ...(boundary === "aggregate-bytes" ? { maximumHistoryBytes: 1_200 } : {})
      });
      const events: EventPayload[] = [];
      const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
      const thread = setup.fake.threads.get(binding.nativeSessionId!)!;
      thread.turns.push(...Array.from({ length: boundary === "aggregate-bytes" ? 1 : 101 }, (_, index) => historyTurn(index, boundary === "aggregate-bytes" ? "x".repeat(400) : "answer")));
      const transport = setup.fake.transport!;
      const request = transport.request.bind(transport);
      let fullPages = 0;
      const responseBytes: number[] = [];
      const intercepted = vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
        let result = await request(method, params, options);
        if (method === "thread/turns/list" && (params as JsonObject)["sortDirection"] === "asc") {
          fullPages += 1;
          if (boundary === "cursor-loop") result = { data: [historyTurn(fullPages)], nextCursor: "turn-page-1", backwardsCursor: null };
          if (fullPages === 2 && boundary === "duplicate-turn") result = { data: [historyTurn(0)], nextCursor: null };
          if (fullPages === 2 && boundary === "duplicate-item") result = { data: [{ ...historyTurn(100), items: (historyTurn(0))["items"]! }], nextCursor: null };
        }
        responseBytes.push(Buffer.byteLength(JSON.stringify(result)));
        return result;
      });
      await expect(setup.adapter.getNativeHistoryProjection(context(setup.target, events, { binding, backendInstanceGeneration: 7 })))
        .rejects.toMatchObject({ publicError: { code: ["cursor-loop", "duplicate-turn", "duplicate-item"].includes(boundary) ? "CODEX_NATIVE_HISTORY_UNAVAILABLE" : "CODEX_NATIVE_HISTORY_SIZE_LIMIT" } });
      expect(fullPages).toBe(boundary === "pages" || boundary === "aggregate-bytes" ? 1 : 2);
      if (boundary === "aggregate-bytes") {
        expect(responseBytes.every((bytes) => bytes < 1_200)).toBe(true);
        expect(responseBytes.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(1_200);
      }
      expect(intercepted.mock.calls.some(([method]) => method === "turn/start" || method === "turn/steer")).toBe(false);
    }
  );

  it("does not activate a detached runtime for an already cancelled history read", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const bound = context(setup.target, events, { binding, backendInstanceGeneration: 7 });
    await setup.adapter.closeSession(binding, bound);
    const before = setup.fake.transport!.requests.length;
    const cancellation = new AbortController();
    cancellation.abort();
    await expect(setup.adapter.getNativeHistoryProjection({ ...bound, signal: cancellation.signal }))
      .rejects.toMatchObject({ publicError: { code: "CODEX_NATIVE_HISTORY_CANCELLED" } });
    expect(setup.fake.transport!.requests).toHaveLength(before);
  });

  it.each(["cancel", "close", "replace", "disconnect", "timeout"] as const)(
    "settles a paginated read on %s even when its transport ignores cancellation and returns late", async (boundary) => {
      const setup = await createSetup(7, { historyReadTimeoutMs: boundary === "timeout" ? 60 : 1_000 });
      const events: EventPayload[] = [];
      const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
      setup.fake.threads.get(binding.nativeSessionId!)!.turns.push(...Array.from({ length: 101 }, (_, index) => historyTurn(index)));
      const cancellation = new AbortController();
      const bound = { ...context(setup.target, events, { binding, backendInstanceGeneration: 7 }), signal: cancellation.signal };
      const transport = setup.fake.transport!;
      const request = transport.request.bind(transport);
      let entered!: () => void;
      let release!: () => void;
      const admitted = new Promise<void>((resolve) => { entered = resolve; });
      const held = new Promise<void>((resolve) => { release = resolve; });
      let hold = true;
      const intercepted = vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
        const result = await request(method, params, options);
        if (hold && method === "thread/turns/list" && (params as JsonObject)["cursor"] !== undefined) {
          hold = false;
          entered();
          await held;
        }
        return result;
      });
      const pending = setup.adapter.getNativeHistoryProjection(bound).catch((error: unknown) => error);
      await admitted;
      if (boundary === "cancel") cancellation.abort();
      if (boundary === "close" || boundary === "replace") await setup.adapter.closeSession(binding, bound);
      if (boundary === "replace") await setup.adapter.resumeSession(binding, bound);
      if (boundary === "disconnect") await transport.exit();
      expect(await pending).toMatchObject({ publicError: { code: boundary === "timeout" ? "CODEX_NATIVE_HISTORY_TIMEOUT" : "CODEX_NATIVE_HISTORY_CANCELLED" } });
      const calls = intercepted.mock.calls.length;
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(intercepted.mock.calls).toHaveLength(calls);
    }
  );

  it.each(["thread/reverted", "turn/completed", "item/agentMessage/delta", "silent-tail-change", "silent-prefix-change"] as const)(
    "rejects history changed during hydration by %s", async (boundary) => {
      const setup = await createSetup();
      const events: EventPayload[] = [];
      const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
      setup.fake.threads.get(binding.nativeSessionId!)!.turns.push(historyTurn(0));
      const transport = setup.fake.transport!;
      const request = transport.request.bind(transport);
      vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
        const result = await request(method, params, options);
        if (method === "thread/turns/list" && (params as JsonObject)["sortDirection"] === "asc") {
          if (boundary === "silent-tail-change") setup.fake.threads.get(binding.nativeSessionId!)!.turns[0] = historyTurn(0, "updated between pages");
          else if (boundary === "silent-prefix-change") setup.fake.threads.get(binding.nativeSessionId!)!.turns.unshift(historyTurn(1));
          else await transport.emitNotification(boundary, { threadId: binding.nativeSessionId!, turnId: "history-turn-0", turn: historyTurn(0), itemId: "history-item-0", delta: "changed" });
        }
        return result;
      });
      await expect(setup.adapter.getNativeHistoryProjection(context(setup.target, events, { binding, backendInstanceGeneration: 7 })))
        .rejects.toMatchObject({ publicError: { code: "CODEX_NATIVE_HISTORY_STALE" } });
    }
  );

  it("publishes only Adapter-safe Host-composed capabilities", async () => {
    const setup = await createSetup(7, {
      hostCapabilities: ["workspace.generated_files", "session.attention"]
    });
    const descriptor = await setup.adapter.describe();
    expect(descriptor.capabilities.get("workspace.generated_files")).toMatchObject({ supported: true });
    expect(descriptor.capabilities.get("session.attention")).toMatchObject({ supported: true });
    expect(descriptor.capabilities.get("tool.browser")).toMatchObject({ supported: false });
    expect(descriptor.capabilities.get("tool.computer")).toMatchObject({ supported: false });
    expect(descriptor.capabilities.get("tool.android")).toMatchObject({ supported: false });
    expect(descriptor.capabilities.get("workspace.extra_dirs")).toMatchObject({ supported: false });
    expect(() => new CodexBackendAdapter({
      instanceGeneration: 7,
      host: setup.host,
      hostCapabilities: ["workspace.extra_dirs" as never]
    })).toThrow("Codex Host-composed capability is invalid");
  });

  it("keeps Codex native memory fixed until a new local process adopts the saved preference", async () => {
    let enabled = false;
    const resolveNativeMemoryEnabled = vi.fn(async () => enabled);
    const setup = await createSetup(7, { resolveNativeMemoryEnabled });

    await expect(setup.adapter.reconcileNativeMemory()).resolves.toBe("next_session");
    expect(setup.fake.transport).toBeUndefined();
    const descriptor = await setup.adapter.describe();
    expect(descriptor.capabilities.get("memory.native")).toEqual({
      key: "memory.native",
      supported: true,
      options: ["live_local", "reset_local"]
    });

    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, [], { backendInstanceGeneration: 7 })
    );
    const transport = setup.fake.transport!;
    const initialOverride = transport.requests.findIndex((request) =>
      request.method === "experimentalFeature/enablement/set");
    const initialStart = transport.requests.findIndex((request) => request.method === "thread/start");
    expect(initialOverride).toBeGreaterThan(-1);
    expect(initialOverride).toBeLessThan(initialStart);
    expect(transport.requests[initialOverride]?.params).toEqual({ enablement: { memories: false } });
    expect(setup.fake.memoryEnabledForThread(binding.nativeSessionId!)).toBe(false);
    await setup.adapter.send(prompt("memory sandbox"), context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "memory-sandbox"
    }));
    expect(transport.requests.findLast((request) => request.method === "turn/start")?.params)
      .toMatchObject({
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: ["/private/memories"]
        }
      });
    await setup.fake.completeTurn(binding.nativeSessionId!, "memory sandbox ready");

    enabled = true;
    await expect(setup.adapter.reconcileNativeMemory()).resolves.toBe("next_session");
    expect(setup.fake.memoryEnabledForThread(binding.nativeSessionId!)).toBe(false);

    const reviewContext: AdapterContext = {
      ...context(setup.target, [], { backendInstanceGeneration: 7 }),
      sessionId: "session-codex-review",
      runtimePolicy: "review_read_only",
      extraDirectories: []
    };
    const reviewBinding = await setup.adapter.createSession({
      ...sessionInput(setup.target),
      nativeStart: { kind: "new" },
      runtimePolicy: "review_read_only"
    }, reviewContext);
    expect(setup.fake.memoryEnabledForThread(reviewBinding.nativeSessionId!)).toBe(false);

    enabled = false;
    await setup.adapter.reconcileNativeMemory();
    expect(setup.fake.memoryEnabledForThread(binding.nativeSessionId!)).toBe(false);
    expect(setup.fake.memoryEnabledForThread(reviewBinding.nativeSessionId!)).toBe(false);

    await setup.adapter.send(prompt("finish accepted work"), context(setup.target, [], {
      binding, backendInstanceGeneration: 7, operationId: "memory-active-turn"
    }));
    enabled = true;
    await expect(setup.adapter.reconcileNativeMemory()).resolves.toBe("next_session");
    await expect(setup.adapter.readNativeMemoryStatus()).resolves.toEqual({ enabled: false });
    expect(transport.requests.filter(request => request.method === "experimentalFeature/enablement/set")).toHaveLength(1);
    expect(setup.fake.nativeMemoryEnabled).toBe(false);
    expect(setup.fake.memoryEnabledForThread(binding.nativeSessionId!)).toBe(false);
    await setup.fake.completeTurn(binding.nativeSessionId!, "accepted work completed");
    await expect(setup.adapter.reconcileNativeMemory()).resolves.toBe("next_session");

    await setup.fake.transport!.exit(false);
    enabled = true;
    await expect(setup.adapter.reconcileNativeMemory()).resolves.toBe("next_session");
    const restartedContext = {
      ...context(setup.target, [], { backendInstanceGeneration: 7 }),
      sessionId: "session-codex-after-memory-restart"
    };
    const restartedBinding = await setup.adapter.createSession(sessionInput(setup.target), restartedContext);
    const restartedRequests = setup.fake.transport!.requests;
    const restartedOverride = restartedRequests.findIndex((request) =>
      request.method === "experimentalFeature/enablement/set");
    const restartedStart = restartedRequests.findIndex((request) => request.method === "thread/start");
    expect(restartedOverride).toBeGreaterThan(-1);
    expect(restartedOverride).toBeLessThan(restartedStart);
    expect(restartedRequests[restartedOverride]?.params).toEqual({ enablement: { memories: true } });
    expect(setup.fake.memoryEnabledForThread(restartedBinding.nativeSessionId!)).toBe(true);
    await setup.adapter.resumeSession(binding, context(setup.target, [], { binding, backendInstanceGeneration: 7 }));
    expect(setup.fake.memoryEnabledForThread(binding.nativeSessionId!)).toBe(true);
  });

  it("isolates native memory for a restricted Codex thread through cold resume and dispatch", async () => {
    const resolveNativeMemoryEnabled = vi.fn(async () => true);
    const setup = await createSetup(7, { resolveNativeMemoryEnabled });
    const ownerContext = context(setup.target, [], { backendInstanceGeneration: 7 });
    const guest = { ...ownerContext, sessionId: "restricted-memory-thread", privateMemoryDisabled: true as const };
    const scope = { "features.memories": false, "memories.generate_memories": false, "memories.use_memories": false };
    try {
      const owner = await setup.adapter.createSession(sessionInput(setup.target), ownerContext);
      const transport = setup.fake.transport!;
      const binding = await setup.adapter.createSession(sessionInput(setup.target), guest);
      expect(transport.requests.findLast(request => request.method === "thread/start")?.params).toMatchObject({ config: scope });
      expect(setup.fake.memoryEnabledForThread(owner.nativeSessionId!)).toBe(true);
      expect(setup.fake.memoryEnabledForThread(binding.nativeSessionId!)).toBe(false);
      await setup.adapter.closeSession(binding, { ...guest, binding });
      const resumed = { ...guest, binding, operationId: "private-memory-restricted-turn" };
      await setup.adapter.resumeSession(binding, resumed);
      expect(transport.requests.findLast(request => request.method === "thread/resume")?.params).toMatchObject({ config: scope });
      await setup.adapter.send(prompt("Use only the current thread."), resumed);
      const receipt = transport.requests.findLast(request => request.method === "turn/start")?.params;
      expect(JSON.stringify(receipt)).not.toContain("/private/memories");
      await setup.fake.completeTurn(binding.nativeSessionId!, "Restricted thread finished");
      expect(transport.requests.filter(request => request.method === "experimentalFeature/enablement/set").map(request => request.params))
        .toEqual([{ enablement: { memories: true } }]);
      expect(setup.fake.memoryEnabledForThread(owner.nativeSessionId!)).toBe(true);
    } finally { await setup.adapter.dispose(); }
  });

  it("resets only the fixed local Codex native-memory owner and preserves unknown counts", async () => {
    const setup = await createSetup(7, { resolveNativeMemoryEnabled: () => true });

    await expect(setup.adapter.resetNativeMemory()).resolves.toEqual({});
    expect(setup.fake.nativeMemoryResetCount).toBe(1);
    expect(setup.fake.transport?.requests.find((request) => request.method === "memory/reset"))
      .toMatchObject({ params: {}, options: { mutation: true } });

    setup.fake.failNextNativeMemoryReset = true;
    await expect(setup.adapter.resetNativeMemory()).rejects.toMatchObject({
      publicError: {
        code: "CODEX_NATIVE_MEMORY_RESET_FAILED",
        stateMayHaveChanged: false
      }
    });
    expect(setup.fake.nativeMemoryResetCount).toBe(1);

    setup.fake.malformedNextNativeMemoryReset = true;
    await expect(setup.adapter.resetNativeMemory()).rejects.toMatchObject({
      publicError: {
        code: "CODEX_NATIVE_MEMORY_RESET_ACK_INVALID",
        stateMayHaveChanged: true
      }
    });
    expect(setup.fake.nativeMemoryResetCount).toBe(2);
  });

  it("keeps a completed Codex native-memory reset authoritative across Adapter disposal", async () => {
    const setup = await createSetup(7, { resolveNativeMemoryEnabled: () => true });
    await setup.adapter.describe();
    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    let releaseResponse!: () => void;
    let markResetCompleted!: () => void;
    const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
    const resetCompleted = new Promise<void>((resolve) => { markResetCompleted = resolve; });
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const result = await request(method, params, options);
      if (method === "memory/reset") {
        markResetCompleted();
        await responseGate;
      }
      return result;
    });

    const reset = setup.adapter.resetNativeMemory();
    await resetCompleted;
    expect(setup.fake.nativeMemoryResetCount).toBe(1);
    await setup.adapter.dispose();
    releaseResponse();

    await expect(reset).resolves.toEqual({});
  });

  it("reads Codex native-memory status without applying saved settings or touching a remote host", async () => {
    let enabled = true;
    const setup = await createRemoteSetup({ resolveNativeMemoryEnabled: () => enabled });

    await expect(setup.adapter.readNativeMemoryStatus()).resolves.toEqual({});
    let requests = setup.localFake.transport!.requests;
    expect(requests.some(request => request.method === "experimentalFeature/enablement/set")).toBe(false);
    await expect(setup.adapter.reconcileNativeMemory()).resolves.toBe("immediate");
    await expect(setup.adapter.readNativeMemoryStatus()).resolves.toEqual({ enabled: true });
    expect(setup.resolveRemote).not.toHaveBeenCalled();
    expect(setup.remoteFake.transport).toBeUndefined();

    enabled = false;
    await expect(setup.adapter.readNativeMemoryStatus()).resolves.toEqual({ enabled: true });
    expect(setup.adapter.nativeMemoryHasPreparedThreads()).toBe(false);
    await expect(setup.adapter.reconcileNativeMemory()).resolves.toBe("immediate");
    expect(setup.localFake.nativeMemoryEnabled).toBe(false);

    await setup.localFake.transport!.exit(false);
    setup.localFake.nativeMemoryEnabled = false;
    await expect(setup.adapter.readNativeMemoryStatus()).resolves.toEqual({ enabled: false });
    requests = setup.localFake.transport!.requests;
    expect(requests.some(request => request.method === "experimentalFeature/enablement/set")).toBe(false);
    enabled = true;
    await expect(setup.adapter.reconcileNativeMemory()).resolves.toBe("immediate");
    await expect(setup.adapter.readNativeMemoryStatus()).resolves.toEqual({ enabled: true });
    requests = setup.localFake.transport!.requests;
    expect(requests.filter(request => request.method === "experimentalFeature/enablement/set")).toHaveLength(1);
    expect(setup.resolveRemote).not.toHaveBeenCalled();
    expect(setup.remoteFake.transport).toBeUndefined();
  });

  it("fails closed for unconfirmed, malformed, failed, or cancelled Codex native-memory status", async () => {
    const setup = await createSetup(7, { resolveNativeMemoryEnabled: () => true });

    await setup.adapter.describe();
    setup.fake.malformedNextNativeMemoryEnablement = true;
    await expect(setup.adapter.reconcileNativeMemory()).rejects.toMatchObject({
      publicError: { code: "CODEX_NATIVE_MEMORY_ACK_INVALID", stateMayHaveChanged: true }
    });
    expect(setup.fake.transport?.requests.some((request) => request.method === "config/read")).toBe(false);

    await expect(setup.adapter.reconcileNativeMemory()).resolves.toBe("immediate");
    setup.fake.nextNativeMemoryStatusResponse = { config: { features: {} } };
    await expect(setup.adapter.readNativeMemoryStatus()).rejects.toMatchObject({
      publicError: { code: "CODEX_NATIVE_MEMORY_STATUS_INVALID", stateMayHaveChanged: false }
    });

    setup.fake.failNextNativeMemoryStatus = true;
    await expect(setup.adapter.readNativeMemoryStatus()).rejects.toMatchObject({
      publicError: { code: "CODEX_NATIVE_MEMORY_STATUS_FAILED", stateMayHaveChanged: false }
    });

    setup.fake.nextNativeMemoryStatusResponse = { config: { features: { memories: false } } };
    await expect(setup.adapter.readNativeMemoryStatus()).resolves.toEqual({});
    const reconcileCount = setup.fake.transport!.requests.filter((request) =>
      request.method === "experimentalFeature/enablement/set").length;
    await expect(setup.adapter.readNativeMemoryStatus()).resolves.toEqual({ enabled: true });
    expect(setup.fake.transport!.requests.filter((request) =>
      request.method === "experimentalFeature/enablement/set")).toHaveLength(reconcileCount);

    const cancelled = new AbortController();
    cancelled.abort();
    const requestsBeforeCancel = setup.fake.transport!.requests.length;
    await expect(setup.adapter.readNativeMemoryStatus(cancelled.signal)).rejects.toMatchObject({
      publicError: { code: "CODEX_NATIVE_MEMORY_STATUS_FAILED", stateMayHaveChanged: false }
    });
    expect(setup.fake.transport!.requests).toHaveLength(requestsBeforeCancel);
  });

  it("marks a lost Codex native-memory reset acknowledgement unknown and never touches a remote runtime", async () => {
    const setup = await createRemoteSetup({ resolveNativeMemoryEnabled: () => true });
    await setup.adapter.describe();
    const transport = setup.localFake.transport!;
    const request = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      if (method === "memory/reset") {
        options?.beforeDispatch?.();
        transport.requests.push({ method, params, options: options ?? {} });
        throw new TransportFault("request_timeout", "Fixture acknowledgement was lost.", {
          stateMayHaveChanged: true
        });
      }
      return request(method, params, options);
    });

    await expect(setup.adapter.resetNativeMemory()).rejects.toMatchObject({
      publicError: {
        code: "CODEX_NATIVE_MEMORY_RESET_FAILED",
        stateMayHaveChanged: true,
        retryable: true
      }
    });
    expect(setup.remoteFake.transport).toBeUndefined();
  });

  it("fails closed before native Session mutation when Codex memory authority or acknowledgement is unavailable", async () => {
    const unavailable = await createSetup(7, {
      resolveNativeMemoryEnabled: async () => { throw new Error("private setting failure"); }
    });
    await expect(unavailable.adapter.createSession(
      sessionInput(unavailable.target),
      context(unavailable.target, [], { backendInstanceGeneration: 7 })
    )).rejects.toMatchObject({
      publicError: {
        code: "CODEX_NATIVE_MEMORY_SETTING_UNAVAILABLE",
        stateMayHaveChanged: false
      }
    });
    expect(unavailable.fake.transport?.requests.some((request) => request.method === "thread/start")).toBe(false);

    const malformed = await createSetup(7, { resolveNativeMemoryEnabled: () => true });
    malformed.fake.malformedNextNativeMemoryEnablement = true;
    await expect(malformed.adapter.createSession(
      sessionInput(malformed.target),
      context(malformed.target, [], { backendInstanceGeneration: 7 })
    )).rejects.toMatchObject({
      publicError: {
        code: "CODEX_NATIVE_MEMORY_ACK_INVALID",
        stateMayHaveChanged: true
      }
    });
    expect(malformed.fake.transport?.requests.some((request) => request.method === "thread/start")).toBe(false);
  });

  it("does not admit a native thread when the feature ACK disagrees with effective memory configuration", async () => {
    const setup = await createSetup(7, { resolveNativeMemoryEnabled: () => false });
    setup.fake.nextNativeMemoryStatusResponse = { config: { features: { memories: true } } };
    await expect(setup.adapter.createSession(
      sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 })
    )).rejects.toMatchObject({ publicError: { code: "CODEX_NATIVE_MEMORY_RECONCILE_FAILED", stateMayHaveChanged: true } });
    expect(setup.adapter.nativeMemoryHasPreparedThreads()).toBe(false);
    expect(setup.fake.transport!.requests.some(request => request.method === "thread/start")).toBe(false);
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 })
    );
    expect(setup.fake.transport!.requests.filter(request => request.method === "experimentalFeature/enablement/set")).toHaveLength(2);
    expect(setup.fake.memoryEnabledForThread(binding.nativeSessionId!)).toBe(false);
  });

  it("reconfirms a reverted cold preference after a write changed defaults but lost effective-config confirmation", async () => {
    let enabled = false;
    const setup = await createSetup(7, { resolveNativeMemoryEnabled: () => enabled });
    await setup.adapter.describe();
    await expect(setup.adapter.reconcileNativeMemory()).resolves.toBe("immediate");
    enabled = true;
    setup.fake.failNextNativeMemoryStatus = true;
    await expect(setup.adapter.reconcileNativeMemory()).rejects.toMatchObject({
      publicError: { code: "CODEX_NATIVE_MEMORY_RECONCILE_FAILED", stateMayHaveChanged: true }
    });
    expect(setup.fake.nativeMemoryEnabled).toBe(true);
    enabled = false;
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 })
    );
    expect(setup.fake.transport!.requests.filter(request => request.method === "experimentalFeature/enablement/set")).toHaveLength(3);
    expect(setup.fake.memoryEnabledForThread(binding.nativeSessionId!)).toBe(false);
  });

  it.each([
    {
      boundary: "an unaudited app-server version",
      configure: (fake: FakeCodexAppServer) => { fake.userAgent = "codex/0.153.5"; }
    },
    {
      boundary: "a non-absolute codexHome",
      configure: (fake: FakeCodexAppServer) => { fake.codexHome = "relative-private"; }
    }
  ])("keeps native memory unavailable without disturbing standard Codex for $boundary", async ({ configure }) => {
    const resolveNativeMemoryEnabled = vi.fn(() => true);
    const setup = await createSetup(7, { resolveNativeMemoryEnabled });
    configure(setup.fake);

    const descriptor = await setup.adapter.describe();
    expect(descriptor.capabilities.get("memory.native")).toEqual({
      key: "memory.native",
      supported: false,
      reason: "upstream_missing"
    });
    await expect(setup.adapter.resetNativeMemory()).rejects.toMatchObject({
      publicError: { code: "BACKEND_CAPABILITY_UNAVAILABLE", stateMayHaveChanged: false }
    });
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, [], { backendInstanceGeneration: 7 })
    );
    await setup.adapter.send(prompt("standard Codex remains available"), context(setup.target, [], {
      binding,
      backendInstanceGeneration: 7,
      operationId: "unsupported-native-memory"
    }));

    expect(resolveNativeMemoryEnabled).not.toHaveBeenCalled();
    expect(setup.fake.transport?.requests.some((request) =>
      request.method === "experimentalFeature/enablement/set")).toBe(false);
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "turn/start")?.params)
      .not.toHaveProperty("sandboxPolicy");
  });

  it.each(["task", "external_read"])("keeps an on-demand Codex thread persistent with only pinned tools until checkout (%s)", async purpose => {
    const localMcpBridge = vi.fn(async (): Promise<never> => { throw new Error("Unrelated MCP connection"); });
    const setup = await createSetup(7, { localMcpBridge });
    const { target, adapter, fake } = setup;
    const commit = "b".repeat(40);
    const base = context(target, [], { backendInstanceGeneration: 7 });
    const isolated: AdapterContext = { ...base, runtimePolicy: "review_read_only", privateMemoryDisabled: true, projectSnapshot: { commit } };
    const input = { ...sessionInput(target), runtimePolicy: "review_read_only" as const };
    await expect(adapter.createSession(input, { ...isolated, persistentReadOnly: "side_chat" })).rejects.toThrow();
    const binding = await adapter.createSession(input, isolated);
    const threadId = binding.nativeSessionId!;
    const start = fake.transport!.requests.findLast(request => request.method === "thread/start")!;
    expect(start.params).toMatchObject({
      ephemeral: false, developerInstructions: expect.stringContaining(commit), cwd: target.workspaceRoot,
      permissions: "joko-review-readonly", approvalPolicy: "never", environments: [],
      dynamicTools: [{ name: "joko_project_query" }, { name: "joko_request_worktree",
        description: expect.stringContaining("user confirmation"),
        inputSchema: { properties: { purpose: { enum: ["task", "external_read"] } }, additionalProperties: false, required: [] }
      }]
    });
    expect(start.params).toMatchObject({ developerInstructions: expect.stringContaining("desktop actions") });
    const invoke = vi.fn(async () => "pinned result");
    const active: AdapterContext = { ...isolated, projectSnapshot: { commit, invoke }, binding, operationId: "read-pin" };
    await expect(adapter.inspectSession(binding, { ...active, projectSnapshot: { commit: "a".repeat(40) } })).rejects.toThrow();
    await adapter.send(prompt("inspect pinned file"), active);
    const turnId = String(fake.threads.get(threadId)!.turns.at(-1)!["id"]);
    const query = { operation: "snapshot_read", arguments_json: '{"path":"readme.md"}' };
    await expect(fake.requestDynamicTool(threadId, turnId, "joko_read", { path: "readme.md" })).resolves.toMatchObject({ success: false });
    const badInputs: JsonObject[] = [{ path: ".." }, { purpose: "wrong" }, { purpose: "task", path: "." }];
    for (const invalid of badInputs) {
      await expect(fake.requestDynamicTool(threadId, turnId, "joko_request_worktree", invalid)).resolves.toMatchObject({ success: false });
    }
    await expect(fake.transport!.requestFromServer("item/tool/call", {
      threadId, turnId, callId: "foreign", namespace: "plugin", tool: "joko_project_query", arguments: query
    })).resolves.toMatchObject({ success: false });
    expect(invoke).not.toHaveBeenCalled();
    await expect(fake.requestDynamicTool(threadId, turnId, "joko_project_query", query))
      .resolves.toMatchObject({ success: true, contentItems: [{ text: "pinned result" }] });
    expect(invoke).toHaveBeenCalledWith({ kind: "query", callId: "call-" + turnId + "-joko_project_query",
      operation: "snapshot_read", args: { path: "readme.md" } }, active.signal);
    await fake.completeTurn(threadId);
    await adapter.closeSession(binding, active);
    expect(await realpath(target.workspaceRoot)).toBe(target.workspaceRoot);
    await expect(adapter.resumeSession(binding, { ...isolated, binding })).resolves.toMatchObject({ permissionMode: "ask", fastMode: false });
    expect(fake.transport!.requests.findLast(request => request.method === "thread/resume")!.params).toMatchObject({
      threadId, ephemeral: false, permissions: "joko-review-readonly", developerInstructions: expect.stringContaining(commit),
      dynamicTools: [{ name: "joko_project_query" }, { name: "joko_request_worktree" }]
    });
    expect(localMcpBridge).not.toHaveBeenCalled();
    await adapter.send(prompt("make the change"), { ...active, operationId: "needs-checkout" });
    const next = String(fake.threads.get(threadId)!.turns.at(-1)!["id"]);
    const checkout: JsonObject = purpose === "task" ? {} : { purpose };
    await expect(fake.requestDynamicTool(threadId, next, "joko_request_worktree", checkout)).resolves.toMatchObject({ success: true });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith({ kind: "checkout", confirmation: purpose, callId: "call-" + next + "-joko_request_worktree" }, active.signal);
    await fake.completeTurn(threadId);
  });

  it("reopens an on-demand Codex thread without retaining access to its old snapshot tools", async () => {
    const { target, adapter, fake } = await createSetup(7);
    const base = context(target, [], { backendInstanceGeneration: 7 });
    const invoke = vi.fn(async () => "old");
    const pin: AdapterContext = { ...base, runtimePolicy: "review_read_only", privateMemoryDisabled: true,
      projectSnapshot: { commit: "a".repeat(40), invoke } };
    const binding = await adapter.createSession({ ...sessionInput(target), runtimePolicy: "review_read_only" }, pin);
    const threadId = binding.nativeSessionId!;
    await adapter.send(prompt("inspect"), { ...pin, binding, operationId: "before" });
    await fake.completeTurn(threadId);
    await adapter.closeSession(binding, { ...pin, binding });
    const active = { ...base, binding, operationId: "after" };
    await adapter.resumeSession(binding, active);
    const resumed = fake.transport!.requests.findLast(request => request.method === "thread/resume")!;
    expect(resumed.params).toMatchObject({ threadId });
    expect(resumed.params).not.toHaveProperty("dynamicTools");
    expect(resumed.params).not.toHaveProperty("permissions", "joko-review-readonly");
    await adapter.send(prompt("continue"), active);
    const turnId = String(fake.threads.get(threadId)!.turns.at(-1)!["id"]);
    await expect(fake.requestDynamicTool(threadId, turnId, "joko_request_worktree", {})).resolves.toMatchObject({ success: false });
    expect(invoke).not.toHaveBeenCalled();
    await fake.completeTurn(threadId);
  });

  it("runs Review through a fresh native profile with only bounded Host-owned readers", async () => {
    const localMcpBridge = vi.fn(async (): Promise<never> => { throw new Error("Review must not open MCP"); });
    const setup = await createSetup(7, { localMcpBridge });
    const skillPath = join(setup.target.workspaceRoot, "review-skill.md");
    await writeFile(skillPath, "skill", "utf8");
    setup.fake.reviewSkills.push({
      name: "review-skill",
      description: "must be disabled",
      enabled: true,
      path: skillPath,
      pluginId: "review-plugin@local",
      scope: "repo"
    });
    setup.fake.reviewConfig = {
      mcp_servers: { docs: { command: "docs-server" } },
      plugins: {
        "review-plugin@local": {
          enabled: true,
          mcp_servers: { plugin_docs: { url: "https://example.invalid/mcp" } }
        }
      }
    };
    setup.fake.reviewMcpStatuses.push(
      { name: "codex_apps", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} },
      { name: "docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} },
      { name: "plugin_docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} }
    );
    const descriptor = await setup.adapter.describe();
    expect(descriptor.capabilities.get("review.isolated")).toMatchObject({
      supported: true
    });
    const events: EventPayload[] = [];
    let interactionRequests = 0;
    const reviewContext: AdapterContext = {
      ...context(setup.target, events, {
        backendInstanceGeneration: 7,
        requestInteraction: async () => {
          interactionRequests += 1;
          return { kind: "cancelled" };
        }
      }),
      runtimePolicy: "review_read_only",
      extraDirectories: []
    };
    const invalidReviewInputs: CreateNativeSessionInput[] = [{
      ...sessionInput(setup.target),
      nativeStart: { kind: "new", parentNativeReference: "codex:thread:source" },
      runtimePolicy: "review_read_only"
    }, {
      ...sessionInput(setup.target),
      nativeStart: { kind: "attach", nativeReference: "codex:thread:source" },
      runtimePolicy: "review_read_only"
    }, {
      ...sessionInput(setup.target),
      permissionMode: "auto",
      runtimePolicy: "review_read_only"
    }, {
      ...sessionInput(setup.target),
      appendSystemPrompt: "mutable reviewer instructions",
      runtimePolicy: "review_read_only"
    }];
    for (const input of invalidReviewInputs) {
      await expect(setup.adapter.createSession(input, reviewContext))
        .rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_PROFILE_INVALID" } });
    }
    await expect(setup.adapter.createSession({
      ...sessionInput(setup.target),
      nativeStart: { kind: "new" },
      runtimePolicy: "review_read_only"
    }, context(setup.target, events, { backendInstanceGeneration: 7 })))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_PROFILE_INVALID" } });

    await writeFile(join(setup.target.workspaceRoot, "review.txt"), "first line\nneedle line\nlast line", "utf8");
    await writeFile(join(setup.target.workspaceRoot, ".env"), "SECRET=hidden", "utf8");
    const outsideReviewRoot = await realpath(await mkdtemp(join(tmpdir(), "joko-review-outside-")));
    cleanups.push(async () => {
      await rm(outsideReviewRoot, { recursive: true, force: true });
    });
    await writeFile(join(outsideReviewRoot, "outside.txt"), "outside-only-secret", "utf8");
    await symlink(
      outsideReviewRoot,
      join(setup.target.workspaceRoot, "linked-outside"),
      process.platform === "win32" ? "junction" : "dir"
    );
    const binding = await setup.adapter.createSession({
      ...sessionInput(setup.target),
      nativeStart: { kind: "new" },
      runtimePolicy: "review_read_only"
    }, reviewContext);
    const threadStart = setup.fake.transport?.requests.findLast((request) => request.method === "thread/start");
    expect(localMcpBridge).not.toHaveBeenCalled();
    expect(threadStart?.params).toMatchObject({
      approvalPolicy: "never",
      environments: [],
      ephemeral: true,
      permissions: "joko-review-readonly",
      runtimeWorkspaceRoots: [setup.target.workspaceRoot],
      selectedCapabilityRoots: [],
      serviceTier: null
    });
    const startParams = threadStart?.params as Readonly<Record<string, unknown>>;
    const reviewCwd = startParams["cwd"];
    expect(typeof reviewCwd).toBe("string");
    expect(reviewCwd).not.toBe(setup.target.workspaceRoot);
    expect(startParams["developerInstructions"]).toBeUndefined();
    expect(startParams["dynamicTools"]).toEqual([
      expect.objectContaining({ name: "joko_read", type: "function" }),
      expect.objectContaining({ name: "joko_grep", type: "function" }),
      expect.objectContaining({ name: "joko_find", type: "function" }),
      expect.objectContaining({ name: "joko_ls", type: "function" })
    ]);
    const reviewConfig = startParams["config"] as Readonly<Record<string, unknown>>;
    expect(reviewConfig).toMatchObject({
      "features.apps": false,
      "features.browser_use": false,
      "features.hooks": false,
      "features.memories": false,
      "features.multi_agent": false,
      "features.plugins": false,
      "features.remote_plugin": false,
      "features.shell_tool": false,
      "features.unified_exec": false,
      "features.view_image": false,
      "mcp_servers.docs.enabled": false,
      "plugins.\"review-plugin@local\".enabled": false,
      "plugins.\"review-plugin@local\".mcp_servers.plugin_docs.enabled": false,
      web_search: "disabled"
    });
    expect(reviewConfig["skills.config"]).toEqual([{ path: skillPath, enabled: false }]);
    expect(reviewConfig["permissions.joko-review-readonly"]).toMatchObject({
      filesystem: {
        ":root": "deny",
        ":tmpdir": "deny",
        ":workspace_roots": { ".": "read", "**/.env": "deny", "**/.git/**": "deny" }
      },
      network: { enabled: false }
    });

    const boundReview = { ...reviewContext, binding, operationId: "review-prompt" };
    await expect(setup.adapter.resumeSession(binding, boundReview))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_OPERATION_DENIED" } });
    await expect(setup.adapter.inspectSession(binding, boundReview)).resolves.toMatchObject({
      binding,
      permissionMode: "ask",
      fastMode: false
    });
    await expect(setup.adapter.getNativeHistoryProjection(boundReview))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_OPERATION_DENIED" } });
    await setup.adapter.send({
      text: "Review the captured evidence",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, boundReview);
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "turn/start")?.params)
      .toMatchObject({
        approvalPolicy: "never",
        cwd: reviewCwd,
        environments: [],
        runtimeWorkspaceRoots: [setup.target.workspaceRoot],
        serviceTierForTurn: "default"
      });
    const turnId = String(setup.fake.threads.get(binding.nativeSessionId!)?.turns.at(-1)?.["id"]);
    await expect(setup.fake.requestDynamicTool(binding.nativeSessionId!, turnId, "joko_read", {
      path: "review.txt",
      startLine: 2,
      lineCount: 1
    })).resolves.toMatchObject({ success: true, contentItems: [{ text: "2: needle line" }] });
    await expect(setup.fake.requestDynamicTool(binding.nativeSessionId!, turnId, "joko_grep", {
      path: ".",
      query: "needle"
    })).resolves.toMatchObject({ success: true });
    await expect(setup.fake.requestDynamicTool(binding.nativeSessionId!, turnId, "joko_grep", {
      path: ".",
      query: "outside-only-secret"
    })).resolves.toMatchObject({
      success: true,
      contentItems: [{ text: "No match." }]
    });
    await expect(setup.fake.requestDynamicTool(binding.nativeSessionId!, turnId, "joko_find", {
      path: ".",
      pattern: "*.txt"
    })).resolves.toMatchObject({ success: true });
    await expect(setup.fake.requestDynamicTool(binding.nativeSessionId!, turnId, "joko_ls", {
      path: "."
    })).resolves.toMatchObject({ success: true });
    await expect(setup.fake.requestDynamicTool(binding.nativeSessionId!, turnId, "joko_read", {
      path: "../outside.txt"
    })).resolves.toMatchObject({ success: false });
    await expect(setup.fake.requestDynamicTool(binding.nativeSessionId!, turnId, "joko_read", {
      path: ".env"
    })).resolves.toMatchObject({ success: false });
    await expect(setup.fake.requestCommandApproval(binding.nativeSessionId!, turnId))
      .resolves.toEqual({ decision: "decline" });
    expect(interactionRequests).toBe(0);
    await expect(setup.adapter.setName("review", boundReview))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_OPERATION_DENIED" } });
    await expect(setup.adapter.navigateTree({ kind: "native_entry", entryId: "review-entry" }, false, boundReview, undefined, navigationAuthority))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_OPERATION_DENIED", stateMayHaveChanged: false } });
    await expect(setup.adapter.deleteSession(binding, boundReview))
      .rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_OPERATION_DENIED" } });
    await expect(setup.adapter.abort(boundReview)).resolves.toBeUndefined();
    await expect(setup.adapter.closeSession(binding, boundReview)).resolves.toBeUndefined();
    expect(await stat(String(reviewCwd)).catch(() => undefined)).toBeUndefined();
  });

  it("publishes running step plans only for the current thread and turn without creating plan review", async () => {
    const setup = await createSetup();
    await setup.adapter.describe();
    const events: EventPayload[] = [];
    const requestInteraction = vi.fn<AdapterContext["requestInteraction"]>(async () => ({ kind: "cancelled" }));
    const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, events, { backendInstanceGeneration: 7 }));
    const active = context(setup.target, events, { binding, backendInstanceGeneration: 7,
      operationId: "running-step-plan", requestInteraction });
    await setup.adapter.send(prompt("Inspect and implement"), active);
    const threadId = binding.nativeSessionId!;
    const turnId = String(setup.fake.threads.get(threadId)?.turns.at(-1)?.["id"]);
    const transport = setup.fake.transport!;
    const initial = { threadId, turnId, explanation: "Start with evidence", plan: [
      { step: "Inspect", status: "inProgress" }, { step: "Implement", status: "pending" }
    ] };
    await transport.emitNotification("turn/plan/updated", initial);
    await transport.emitNotification("turn/plan/updated", { ...initial, threadId: "old-thread" });
    await transport.emitNotification("turn/plan/updated", { ...initial, turnId: "old-turn" });
    const latest = { threadId, turnId, plan: [{ step: "Inspect", status: "completed" }, { step: "Implement", status: "pending" }] };
    await transport.emitNotification("turn/plan/updated", latest);
    const toolEvents = events.filter((event) => event.type === "tool_start" || event.type === "tool_update");
    expect(toolEvents).toEqual([
      { type: "tool_start", callId: `plan:${turnId}`, name: "update_plan", input: JSON.stringify({
        explanation: "Start with evidence", plan: [{ step: "Inspect", status: "in_progress" }, { step: "Implement", status: "pending" }]
      }) },
      { type: "tool_update", callId: `plan:${turnId}`, name: "update_plan", output: "", outputMode: "replace",
        input: JSON.stringify({ plan: latest.plan }) }
    ]);
    await setup.fake.completeTurn(threadId);
    expect(events).toContainEqual({ type: "tool_result", callId: `plan:${turnId}`, name: "update_plan", output: "", isError: false });
    expect(events.at(-1)).toMatchObject({ type: "done", outcome: "completed" });
    const terminalCount = events.length;
    await transport.emitNotification("turn/plan/updated", initial);
    expect(events).toHaveLength(terminalCount);
    await setup.adapter.send(prompt("Next turn"), { ...active, operationId: "next-step-plan" });
    const nextTurnId = String(setup.fake.threads.get(threadId)?.turns.at(-1)?.["id"]);
    await transport.emitNotification("turn/plan/updated", initial);
    await transport.emitNotification("turn/plan/updated", { ...initial, turnId: nextTurnId });
    expect(events.filter((event) => event.type === "tool_start" && event.name === "update_plan")).toHaveLength(2);
    expect(requestInteraction).not.toHaveBeenCalled();
    await setup.fake.completeTurn(threadId);
  });

  it("opens a completed native plan through the shared review Interaction and resets execution to default", async () => {
    const setup = await createSetup();
    const descriptor = await setup.adapter.describe();
    expect(descriptor.capabilities.get("interaction.plan_review")).toMatchObject({ supported: true });
    const events: EventPayload[] = [];
    const requests: InteractionPayload[] = [];
    let resolveDecision!: (decision: InteractionDecision) => void;
    const decision = new Promise<InteractionDecision>((resolve) => { resolveDecision = resolve; });
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const active = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "plan-review-source",
      requestInteraction: async (request) => {
        requests.push(request);
        expect(events.at(-1)).toMatchObject({ type: "done", outcome: "completed" });
        return decision;
      }
    });

    await setup.adapter.setPlanMode(true, { ...active, operationId: "plan-review-enable" });
    await setup.adapter.send(prompt("make a plan"), active);
    await setup.fake.completePlanTurn(binding.nativeSessionId!, "1. Inspect\n2. Implement");
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toEqual(expect.objectContaining({
      kind: "plan_review",
      title: "Review plan",
      markdown: "1. Inspect\n2. Implement",
      choices: ["execute", "stay", "refine"]
    }));
    expect(events.some((event) => event.type === "text_delta")).toBe(false);

    resolveDecision({ kind: "plan_review", decision: "execute", feedback: "" });
    await vi.waitFor(async () => {
      await expect(setup.adapter.inspectSession(binding, { ...active, operationId: "inspect-plan-review" }))
        .resolves.toMatchObject({ planMode: false });
    });
    await setup.adapter.send(prompt("Implement the plan."), {
      ...active,
      operationId: "plan-review-continuation"
    });
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/start").at(-1)?.params)
      .toMatchObject({
        collaborationMode: {
          mode: "default",
          settings: { developer_instructions: null }
        }
      });
    await setup.fake.completeTurn(binding.nativeSessionId!);
  });

  it("does not open plan review for a native plan item from a non-plan turn", async () => {
    const setup = await createSetup();
    await setup.adapter.describe();
    const events: EventPayload[] = [];
    const requestInteraction = vi.fn<AdapterContext["requestInteraction"]>(async () => ({ kind: "cancelled" }));
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    await setup.adapter.send(prompt("normal work"), context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "normal-plan-item",
      requestInteraction
    }));
    await setup.fake.completePlanTurn(binding.nativeSessionId!, "native plan-like output");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(requestInteraction).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      type: "text_delta",
      delta: "native plan-like output"
    }));
  });

  it("keeps the originating Run context when a native plan completes before turn/start responds", async () => {
    const setup = await createSetup();
    await setup.adapter.describe();
    const events: EventPayload[] = [];
    const requestInteraction = vi.fn<AdapterContext["requestInteraction"]>(async () => ({
      kind: "plan_review",
      decision: "stay",
      feedback: ""
    }));
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const active = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "early-plan-owner",
      requestInteraction
    });
    await setup.adapter.setPlanMode(true, { ...active, operationId: "early-plan-enable" });
    setup.fake.completePlanTurnBeforeStartResponse = "1. Capture the early plan";

    await setup.adapter.send(prompt("plan early"), active);
    await vi.waitFor(() => expect(requestInteraction).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "plan_review",
        markdown: "1. Capture the early plan"
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    ));
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "completed" }
    ]);
  });

  it("applies exact sticky Plan collaboration settings and explicitly resets later turns", async () => {
    const setup = await createSetup();
    await setup.adapter.describe();
    const events: EventPayload[] = [];
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const bound = (operationId: string) => context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId
    });

    await setup.adapter.setPlanMode(true, bound("plan-setting"));
    expect(setup.fake.transport?.requests.filter((request) => request.method === "thread/settings/update").at(-1)?.params)
      .toMatchObject({
        collaborationMode: {
          mode: "plan",
          settings: {
            model: "gpt-test",
            reasoning_effort: "medium",
            developer_instructions: null
          }
        }
      });
    expect(await setup.adapter.inspectSession(binding, bound("inspect-plan"))).toMatchObject({ planMode: true });

    await setup.adapter.send(prompt("plan this"), bound("plan-turn"));
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/start").at(-1)?.params)
      .toMatchObject({ collaborationMode: { mode: "plan" } });
    await setup.fake.completeTurn(binding.nativeSessionId!);

    await setup.adapter.setPlanMode(false, bound("default-setting"));
    await setup.adapter.send(prompt("implement this"), bound("default-marker-turn"));
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/start").at(-1)?.params)
      .toMatchObject({
        collaborationMode: {
          mode: "default",
          settings: { developer_instructions: null }
        }
      });
    await setup.fake.completeTurn(binding.nativeSessionId!);

    await setup.adapter.send(prompt("continue normally"), bound("default-steady-turn"));
    expect(setup.fake.transport?.requests.filter((request) => request.method === "turn/start").at(-1)?.params)
      .toMatchObject({
        collaborationMode: {
          mode: "default",
          settings: { developer_instructions: "" }
        }
      });
    await setup.fake.completeTurn(binding.nativeSessionId!);
    expect(await setup.adapter.inspectSession(binding, bound("inspect-default"))).toMatchObject({ planMode: false });
  });

  it("projects buffered, nested native child threads without contaminating the parent timeline", async () => {
    const setup = await createSetup(7, { now: () => 1_700_000_000_000 });
    await setup.adapter.describe();
    const events: EventPayload[] = [];
    let childInteractionRequests = 0;
    const binding = await setup.adapter.createSession(
      sessionInput(setup.target),
      context(setup.target, events, { backendInstanceGeneration: 7 })
    );
    const active = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "delegated-root-turn",
      requestInteraction: async () => {
        childInteractionRequests += 1;
        return { kind: "cancelled" };
      }
    });
    await setup.adapter.send(prompt("delegate this"), active);
    const rootThreadId = binding.nativeSessionId!;
    const transport = setup.fake.transport!;
    const childThreadId = "native-child-sensitive-id";
    const grandchildThreadId = "native-grandchild-sensitive-id";

    await transport.emitNotification("thread/started", {
      thread: {
        id: childThreadId,
        parentThreadId: rootThreadId,
        agentRole: "reviewer",
        agentNickname: "Scout"
      }
    });
    await transport.emitNotification("turn/started", {
      threadId: childThreadId,
      turn: { id: "child-turn", status: "inProgress", items: [], error: null }
    });
    const spawnItem = {
      type: "collabAgentToolCall",
      id: "spawn-call-sensitive-id",
      tool: "spawnAgent",
      status: "inProgress",
      senderThreadId: rootThreadId,
      receiverThreadIds: [childThreadId],
      agentsStates: { [childThreadId]: { status: "running", message: null } },
      prompt: "Inspect the implementation",
      model: "gpt-test",
      reasoningEffort: "high"
    };
    await transport.emitNotification("item/started", {
      threadId: rootThreadId,
      turnId: "turn-1",
      item: spawnItem,
      startedAtMs: 1_700_000_000_010
    });
    await transport.emitNotification("thread/started", {
      thread: {
        id: grandchildThreadId,
        parentThreadId: childThreadId,
        agentRole: "researcher",
        agentNickname: "Mapper"
      }
    });
    await expect(transport.requestFromServer("item/tool/requestUserInput", {
      threadId: childThreadId,
      turnId: "child-turn",
      itemId: "child-question",
      isBlocking: true,
      questions: [{ id: "choice", header: "Choice", question: "Choose", options: [] }]
    })).resolves.toEqual({ answers: {} });
    expect(childInteractionRequests).toBe(0);

    const nestedSpawn = {
      type: "collabAgentToolCall",
      id: "nested-spawn-sensitive-id",
      tool: "spawnAgent",
      status: "completed",
      senderThreadId: childThreadId,
      receiverThreadIds: [grandchildThreadId],
      agentsStates: { [grandchildThreadId]: { status: "running", message: null } },
      prompt: "Inspect one module",
      model: "gpt-test",
      reasoningEffort: "medium"
    };
    await transport.emitNotification("item/completed", {
      threadId: childThreadId,
      turnId: "child-turn",
      item: nestedSpawn,
      completedAtMs: 1_700_000_000_020
    });
    await transport.emitNotification("turn/started", {
      threadId: grandchildThreadId,
      turn: { id: "grandchild-turn", status: "inProgress", items: [], error: null }
    });
    const generated = { threadId: grandchildThreadId, turnId: "grandchild-turn",
      item: { type: "imageGeneration", id: "image-sensitive-id", status: "completed", revisedPrompt: "Mountain valley", result: "raw-image-bytes" } };
    await transport.emitNotification("item/completed", generated);
    await transport.emitNotification("item/completed", generated);
    const grandchildMessage = { type: "agentMessage", id: "grandchild-message", text: "Nested result" };
    await transport.emitNotification("item/started", {
      threadId: grandchildThreadId,
      turnId: "grandchild-turn",
      item: grandchildMessage,
      startedAtMs: 1_700_000_000_030
    });
    await transport.emitNotification("item/completed", {
      threadId: grandchildThreadId,
      turnId: "grandchild-turn",
      item: grandchildMessage,
      completedAtMs: 1_700_000_000_040
    });
    await transport.emitNotification("turn/completed", {
      threadId: grandchildThreadId,
      turn: { id: "grandchild-turn", status: "completed", items: [grandchildMessage], error: null }
    });

    const childMessage = { type: "agentMessage", id: "child-message", text: "Top-level delegated result" };
    await transport.emitNotification("item/started", {
      threadId: childThreadId,
      turnId: "child-turn",
      item: childMessage,
      startedAtMs: 1_700_000_000_050
    });
    await transport.emitNotification("item/agentMessage/delta", {
      threadId: childThreadId,
      turnId: "child-turn",
      itemId: "child-message",
      delta: "Top-level delegated result"
    });
    await transport.emitNotification("item/completed", {
      threadId: childThreadId,
      turnId: "child-turn",
      item: childMessage,
      completedAtMs: 1_700_000_000_060
    });
    await transport.emitNotification("thread/tokenUsage/updated", {
      threadId: childThreadId,
      turnId: "child-turn",
      tokenUsage: {
        total: { totalTokens: 15, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheWriteInputTokens: 0 },
        last: { totalTokens: 15, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheWriteInputTokens: 0 },
        modelContextWindow: 128_000
      }
    });
    await transport.emitNotification("turn/completed", {
      threadId: childThreadId,
      turn: { id: "child-turn", status: "completed", items: [childMessage, nestedSpawn], error: null }
    });

    const taskEvents = events.filter((event) =>
      event.type === "background_task" || event.type === "subagent_run" || event.type === "subagent_transcript"
    );
    const latestRuns = new Map(events.flatMap((event) => event.type === "subagent_run" ? [[event.run.id, event.run] as const] : []));
    expect(latestRuns.size).toBe(2);
    const rootRun = [...latestRuns.values()].find((run) => run.parentSubagentRunId === undefined)!;
    const nestedRun = [...latestRuns.values()].find((run) => run.parentSubagentRunId !== undefined)!;
    expect(rootRun).toMatchObject({
      state: "completed",
      returnedResult: "Top-level delegated result",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      capabilities: {
        viewActivity: true,
        viewReturnedResult: true,
        viewFullTranscript: true,
        stop: false
      },
      children: [expect.objectContaining({ role: "reviewer", title: "Scout" })]
    });
    expect(nestedRun).toMatchObject({
      parentSubagentRunId: rootRun.id,
      parentTaskId: rootRun.id,
      state: "completed",
      returnedResult: "Nested result",
      children: [expect.objectContaining({ role: "researcher", title: "Mapper" })]
    });
    expect(events).not.toContainEqual(expect.objectContaining({ type: "text_delta", delta: "Nested result" }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: "text_delta", delta: "Top-level delegated result" }));
    const serialized = JSON.stringify(taskEvents);
    expect(serialized).not.toContain(childThreadId);
    expect(serialized).not.toContain(grandchildThreadId);
    expect(serialized).not.toContain("spawn-call-sensitive-id");
    expect(taskEvents.flatMap(event => event.type === "subagent_transcript" && event.entry.toolName === "image_generation"
      ? [event.entry.content] : [])).toEqual(["image_generation completed (Mountain valley)."]);
    expect(nestedRun.children?.[0]?.usage?.toolUses).toBe(1);
    expect(serialized).not.toMatch(/image-sensitive-id|raw-image-bytes/u);
    expect(serialized).not.toContain("nested-spawn-sensitive-id");

    const rootThread = setup.fake.threads.get(rootThreadId)!;
    const rootItems = rootThread.turns[0]!["items"] as JsonObject[];
    rootItems.push({ ...spawnItem, status: "completed" });
    await setup.fake.completeTurn(rootThreadId);
    const retainedEntryId = (rootThread.turns[0]!["items"] as JsonObject[]).at(-1)!["id"] as string;
    await setup.adapter.send(prompt("A later root turn"), { ...active, operationId: "later-root-turn" });
    await setup.fake.completeTurn(rootThreadId);
    await setup.adapter.navigateTree({ kind: "native_entry", entryId: retainedEntryId }, false, active, undefined, navigationAuthority);
    const afterRewind = events.length;
    await transport.emitNotification("turn/started", {
      threadId: grandchildThreadId,
      turn: { id: "grandchild-resumed", status: "inProgress", items: [], error: null }
    });
    expect(events.slice(afterRewind)).toContainEqual(expect.objectContaining({
      type: "subagent_run", run: expect.objectContaining({ id: nestedRun.id, state: "running" })
    }));
    await expect(setup.adapter.navigateTree({ kind: "native_entry", entryId: retainedEntryId }, false, active, undefined, navigationAuthority)).rejects.toMatchObject({
      publicError: { code: "CODEX_REWIND_BUSY", stateMayHaveChanged: false }
    });
  });

  it.each([
    "codex/0.153.4",
    "codex/0.159.1",
    "codex/0.159.2",
    "codex/0.166.0",
    "codex/0.177.0-alpha.1",
    "codex/0.177.0+unverified",
    "codex/0.159.3",
    "codex/0.160.0",
    "unknown"
  ])("fails audited capabilities closed for runtime %s", async (userAgent) => {
    const old = await createSetup();
    old.fake.userAgent = userAgent;
    const oldDescriptor = await old.adapter.describe();
    expect(oldDescriptor.capabilities.get("review.isolated")).toMatchObject({
      supported: false,
      reason: "upstream_missing"
    });
    expect(oldDescriptor.capabilities.get("plan_mode")).toMatchObject({ supported: false, reason: "upstream_missing" });
    expect(oldDescriptor.capabilities.get("background.tasks")).toMatchObject({ supported: false, reason: "upstream_missing" });
    expect(oldDescriptor.capabilities.get("subagents.list")).toMatchObject({ supported: false, reason: "upstream_missing" });
    expect(oldDescriptor.capabilities.get("subagents.smart_routing")).toMatchObject({ supported: false, reason: "upstream_missing" });
    await expect(old.adapter.createSession({
      ...sessionInput(old.target),
      runtimePolicy: "review_read_only"
    }, {
      ...context(old.target, [], { backendInstanceGeneration: 7 }),
      runtimePolicy: "review_read_only"
    })).rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_RUNTIME_UNSUPPORTED" } });
    expect(old.fake.transport?.requests.some((request) => request.method === "thread/start")).toBe(false);
  });

  it("fails Review closed for unknown MCP inventory or inherited instructions", async () => {
    const unknown = await createSetup();
    unknown.fake.reviewMcpStatuses.push({
      name: "unclassified_runtime_server",
      authStatus: "unsupported",
      resourceTemplates: [],
      resources: [],
      tools: {}
    });
    await unknown.adapter.describe();
    await expect(unknown.adapter.createSession({
      ...sessionInput(unknown.target),
      runtimePolicy: "review_read_only"
    }, {
      ...context(unknown.target, [], { backendInstanceGeneration: 7 }),
      runtimePolicy: "review_read_only"
    })).rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_INVENTORY_INVALID" } });
    expect(unknown.fake.transport?.requests.some((request) => request.method === "thread/start")).toBe(false);

    const inherited = await createSetup();
    inherited.fake.threadStartResponseOverrides = { instructionSources: ["AGENTS.md"] };
    await inherited.adapter.describe();
    await expect(inherited.adapter.createSession({
      ...sessionInput(inherited.target),
      runtimePolicy: "review_read_only"
    }, {
      ...context(inherited.target, [], { backendInstanceGeneration: 7 }),
      runtimePolicy: "review_read_only"
    })).rejects.toMatchObject({ publicError: { code: "CODEX_REVIEW_PROFILE_INVALID" } });
  });

  it("exposes current native account/login/model operations without retaining stale observations", async () => {
    const setup = await createSetup(7, { now: () => 1_700_000_000_000 });
    const initial = await setup.adapter.readAccount();
    expect(initial).toMatchObject({
      authenticationState: "authenticated",
      supportsLogin: true,
      supportsLogout: true,
      loginMethods: ["api_key", "oauth_browser", "device_code"]
    });

    await expect(setup.adapter.readAccountUsage("openai")).resolves.toEqual({
      providerId: "openai",
      primaryWindow: { usedPercent: 25, windowMinutes: 300, resetAt: 1_800_000_000_000 },
      secondaryWindow: { usedPercent: 50, windowMinutes: 10_080 },
      planType: "plus",
      credits: { hasCredits: true, unlimited: false, balance: "12.5", observedAt: 1_700_000_000_000 },
      observedAt: 1_700_000_000_000
    });
    const quotaReads = setup.fake.transport?.requests.filter((request) =>
      request.method === "account/rateLimits/read").length;
    await expect(setup.adapter.readAccountUsage("foreign-provider"))
      .rejects.toMatchObject({ publicError: { code: "CODEX_PROVIDER_ID_MISMATCH" } });
    expect(setup.fake.transport?.requests.filter((request) =>
      request.method === "account/rateLimits/read")).toHaveLength(quotaReads ?? 0);

    await setup.adapter.logout();
    const signedOut = await setup.adapter.readAccount(true);
    expect(signedOut).toMatchObject({ authenticationState: "signed_out", supportsLogout: false });
    const modelReadsAfterLogout = setup.fake.transport?.requests.filter((request) => request.method === "model/list").length;
    await expect(setup.adapter.listModels()).resolves.toEqual([]);
    expect(setup.fake.transport?.requests.filter((request) => request.method === "model/list"))
      .toHaveLength(modelReadsAfterLogout ?? 0);
    await expect(setup.adapter.beginLogin({ method: "oauth_browser" })).resolves.toMatchObject({
      method: "oauth_browser",
      loginId: "login-browser"
    });
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "account/login/start")?.params)
      .toEqual({ type: "chatgpt" });
    await setup.adapter.cancelLogin("login-browser");
    await expect(setup.adapter.beginLogin({ method: "device_code" })).resolves.toMatchObject({
      method: "device_code",
      loginId: "login-device",
      userCode: "ABCD"
    });
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "account/login/start")?.params)
      .toEqual({ type: "chatgptDeviceCode" });

    setup.fake.failNextAccountRead = true;
    setup.fake.failNextModelList = true;
    const degraded = await setup.adapter.describe();
    expect(degraded.authenticationState).toBe("error");
    expect(degraded.models).toEqual([]);
    expect(degraded.health).toBe("degraded");
  });

  it.each(["unchanged", "signed out", "replaced"] as const)("fences a native quota reply when the original account is %s", async (change) => {
    const setup = await createSetup();
    await setup.adapter.readAccount();
    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    let returned!: () => void, release!: () => void;
    const replyReady = new Promise<void>(resolve => { returned = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let quotaReads = 0;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const reply = await request(method, params, options);
      if (method === "account/rateLimits/read" && ++quotaReads === 1) { returned(); await gate; }
      return reply;
    });
    const original = setup.adapter.readAccountUsage("openai");
    try {
      await replyReady;
      if (change !== "unchanged") await setup.adapter.logout();
      if (change === "replaced") {
        expect(setup.adapter.peekAccountUsage("openai")).toBeUndefined();
        await setup.adapter.beginLogin({ method: "oauth_browser" });
        setup.fake.account = { type: "chatgpt", email: "replacement@example.test", planType: "team" };
        setup.fake.accountRateLimits = { rateLimits: { planType: "team", primary: { usedPercent: 7, windowDurationMins: 300 } } };
        await expect(setup.adapter.readAccount(true)).resolves.toMatchObject({ authenticationState: "authenticated" });
        await expect(setup.adapter.readAccountUsage("openai")).resolves.toMatchObject({ providerId: "openai", planType: "team",
          primaryWindow: { usedPercent: 7 } });
        expect(quotaReads).toBe(2);
      } else if (change === "unchanged") {
        await expect(setup.adapter.readAccount()).resolves.toMatchObject({ authenticationState: "authenticated" });
      }
    } finally { release(); }
    if (change === "unchanged") {
      await expect(original).resolves.toMatchObject({ providerId: "openai", primaryWindow: { usedPercent: 25 } });
    } else {
      await expect(original).rejects.toMatchObject({ publicError: { code: "CODEX_PROVIDER_AUTHENTICATION_STATE_STALE" } });
      if (change === "replaced") expect(setup.adapter.peekAccountUsage("openai")).toMatchObject({ planType: "team", primaryWindow: { usedPercent: 7 } });
      else expect(setup.adapter.peekAccountUsage("openai")).toBeUndefined();
    }
  });

  it("keeps the newer native quota observation in a nonblocking snapshot and expires it", async () => {
    let now = 1_700_000_000_000;
    const setup = await createSetup(7, { now: () => now });
    await setup.adapter.readAccount();
    const transport = setup.fake.transport!;
    const request = transport.request.bind(transport);
    let returned!: () => void, release!: () => void;
    const oldReply = new Promise<void>(resolve => { returned = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let hold = true;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      const reply = await request(method, params, options);
      if (method === "account/rateLimits/read" && hold) { hold = false; returned(); await gate; }
      return reply;
    });
    expect(setup.adapter.peekAccountUsage("openai")).toBeUndefined();
    const older = setup.adapter.readAccountUsage("openai");
    try {
      await oldReply;
      now += 1_000;
      setup.fake.accountRateLimits = { rateLimits: { primary: { usedPercent: 70, windowDurationMins: 300 } } };
      await expect(setup.adapter.readAccountUsage("openai")).resolves.toMatchObject({ primaryWindow: { usedPercent: 70 } });
    } finally { release(); }
    await expect(older).resolves.toMatchObject({ primaryWindow: { usedPercent: 25 } });
    expect(setup.adapter.peekAccountUsage("openai")).toMatchObject({ primaryWindow: { usedPercent: 70 } });
    expect(setup.adapter.peekAccountUsage("foreign-provider")).toBeUndefined();
    now += 60_001;
    expect(setup.adapter.peekAccountUsage("openai")).toBeUndefined();
  });

  it("retires native-auth runtimes before logout without disturbing an independent managed route", async () => {
    const managedModel: ProviderModel = {
      providerId: "managed", modelId: "managed-model", displayName: "Managed", api: "openai-responses",
      contextWindow: 32_000, maxOutputTokens: 4_000, supportsImages: false, supportsFastMode: false,
      thinkingLevels: [], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    };
    const routeDispose = vi.fn();
    const managedProviders: ManagedProviderRuntimePort = {
      support: CODEX_MANAGED_PROVIDER_SUPPORT,
      environment: { JOKO_PROVIDER_PROXY_TOKEN: "managed-private-token" },
      secretEnvironmentNames: ["JOKO_PROVIDER_PROXY_TOKEN"],
      dispose: () => undefined,
      hasProvider: (providerId) => providerId === managedModel.providerId,
      listModels: () => [managedModel],
      listProviders: () => [],
      getThinkingLevelMap: () => ({}),
      prepare: async (): Promise<ManagedProviderRouteBinding> => ({
        providerId: managedModel.providerId,
        model: managedModel,
        protocol: "openai-responses",
        revision: "managed-revision",
        baseUrl: "http://127.0.0.1:1234/managed",
        apiKeyEnvironment: "JOKO_PROVIDER_PROXY_TOKEN",
        thinkingLevelMap: {},
        assertCurrent: () => undefined,
        activate: async () => ({ release: () => undefined }),
        dispose: routeDispose
      })
    };
    const setup = await createSetup(7, { managedProviders });
    const nativeEvents: EventPayload[] = [];
    const managedEvents: EventPayload[] = [];
    const nativeContext = { ...context(setup.target, nativeEvents, { backendInstanceGeneration: 7 }), sessionId: "native-auth-session" };
    const managedContext = { ...context(setup.target, managedEvents, { backendInstanceGeneration: 7 }), sessionId: "managed-session" };
    const nativeBinding = await setup.adapter.createSession(sessionInput(setup.target), nativeContext);
    const managedBinding = await setup.adapter.createSession({
      ...sessionInput(setup.target), providerId: managedModel.providerId, modelId: managedModel.modelId
    }, managedContext);

    await setup.adapter.logout();

    const requests = setup.fake.transport!.requests;
    const logoutIndex = requests.findIndex((request) => request.method === "account/logout");
    const nativeUnsubscribeIndex = requests.findIndex((request) =>
      request.method === "thread/unsubscribe" && (request.params as JsonObject)?.["threadId"] === nativeBinding.nativeSessionId);
    expect(nativeUnsubscribeIndex).toBeGreaterThanOrEqual(0);
    expect(nativeUnsubscribeIndex).toBeLessThan(logoutIndex);
    expect(requests.some((request) =>
      request.method === "thread/unsubscribe" && (request.params as JsonObject)?.["threadId"] === managedBinding.nativeSessionId)).toBe(false);
    expect(routeDispose).not.toHaveBeenCalled();

    await setup.adapter.send(prompt("managed route remains usable"), {
      ...managedContext,
      binding: managedBinding,
      operationId: "managed-after-native-logout"
    });
    expect(requests.findLast((request) => request.method === "turn/start")?.params)
      .toMatchObject({ threadId: managedBinding.nativeSessionId });
  });

  it("blocks an existing native runtime at its final adapter dispatch fence once revocation starts", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const createContext = context(setup.target, events, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), createContext);
    const activeContext = {
      ...createContext,
      binding,
      operationId: "active-before-native-revocation"
    };
    await setup.adapter.send(prompt("keep one root turn active"), activeContext);
    const transport = setup.fake.transport!;
    const nativeRequest = transport.request.bind(transport);
    let markSteerEntered!: () => void;
    let releaseSteer!: () => void;
    let markInterruptEntered!: () => void;
    let releaseInterrupt!: () => void;
    const steerEntered = new Promise<void>((resolve) => { markSteerEntered = resolve; });
    const steerRelease = new Promise<void>((resolve) => { releaseSteer = resolve; });
    const interruptEntered = new Promise<void>((resolve) => { markInterruptEntered = resolve; });
    const interruptRelease = new Promise<void>((resolve) => { releaseInterrupt = resolve; });
    let blockSteer = true;
    let blockInterrupt = true;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      if (method === "turn/steer" && blockSteer) {
        blockSteer = false;
        markSteerEntered();
        await steerRelease;
      }
      if (method === "turn/interrupt" && blockInterrupt) {
        blockInterrupt = false;
        markInterruptEntered();
        await interruptRelease;
      }
      return nativeRequest(method, params, options);
    });
    const steerEvents: EventPayload[] = [];
    const send = setup.adapter.send({
      ...prompt("must remain outside native acceptance"),
      disposition: "steer"
    }, context(setup.target, steerEvents, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "steer-racing-native-revocation"
    }));
    await steerEntered;

    const revoking = setup.adapter.revokeProviderAuthentication("openai");
    await interruptEntered;
    releaseSteer();

    await expect(send).rejects.toMatchObject({
      publicError: { code: "CODEX_PROVIDER_AUTHENTICATION_REVOKED", stateMayHaveChanged: false }
    });
    expect(transport.requests.some((request) => request.method === "turn/steer")).toBe(false);
    releaseInterrupt();
    await revoking;
    expect(events.filter((event) => event.type === "error" && event.terminal)).toEqual([
      expect.objectContaining({
        type: "error",
        terminal: true,
        error: expect.objectContaining({
          code: "CODEX_PROVIDER_AUTHENTICATION_REVOKED",
          stateMayHaveChanged: true
        })
      })
    ]);
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", outcome: "failed" }
    ]);
    expect(steerEvents).toEqual([]);

    await setup.fake.completeTurn(binding.nativeSessionId!, "late native completion");
    expect(events.filter((event) => event.type === "error" && event.terminal)).toHaveLength(1);
    expect(events.filter((event) => event.type === "done")).toHaveLength(1);
  });

  it("keeps the active smart catalog and independent child budgets when customizing a root model", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "joko-smart-context-")));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    await writeFile(join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "stale-from-disk" }] }));
    const { managedProviders, smartRouting, managedModel } = smartAuthenticationOptions(true);
    const modelCatalog = { models: [
      { slug: managedModel.modelId, multi_agent_version: "v2", base_instructions: "Worker", max_context_window: 128_000 },
      { slug: "gpt-test", multi_agent_version: "v2", base_instructions: "Native" },
      { slug: "unrouted", context_window: 8_000, visibility: "hide" }
    ] };
    const setup = await createSetup(7, { profileDirectory: home, smartRouting: { ...smartRouting, modelCatalog }, managedProviders });
    const base: AdapterContext = {
      ...context(setup.target, [], { backendInstanceGeneration: 7 }),
      resolveModelWorkingContext: ({ providerId, modelId }) =>
        providerId === "openai" && modelId === "gpt-test" ? 600_000 :
        providerId === managedModel.providerId && modelId === managedModel.modelId ? 48_000 : 999_000,
      resolveModelAutoCompactionThreshold: ({ providerId }) => providerId === "openai" ? 85 : 72
    };
    await setup.adapter.createSession({ ...sessionInput(setup.target), providerId: "openai", modelId: "gpt-test" }, base);
    const start = setup.fake.transport!.requests.find(request => request.method === "thread/start")!.params as JsonObject;
    const config = start["config"] as JsonObject;
    expect(config["model_context_window"]).toBe(600_000);
    expect(typeof config["model_catalog_json"]).toBe("string");
    const catalog = JSON.parse(await readFile(config["model_catalog_json"] as string, "utf8"));
    expect(catalog.models).toMatchObject([
      { slug: managedModel.modelId, multi_agent_version: "v2", context_window: 48_000, max_context_window: 128_000, auto_compact_token_limit: 34_560 },
      { slug: "gpt-test", multi_agent_version: "v2", context_window: 600_000, max_context_window: 600_000, auto_compact_token_limit: 510_000 },
      { slug: "unrouted", context_window: 8_000, visibility: "hide" }
    ]);
    expect(modelCatalog.models[0]).not.toHaveProperty("context_window");
    expect(JSON.stringify(catalog)).not.toContain("stale-from-disk");
  });

  it("stops a custom turn before thread creation when the configured catalog cannot be read", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "joko-invalid-context-")));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    await writeFile(join(home, "config.toml"), "model_catalog_json = 'missing-private.json'");
    const setup = await createSetup(7, { profileDirectory: home });
    const base = { ...context(setup.target, [], { backendInstanceGeneration: 7 }), resolveModelWorkingContext: () => 512_000 };
    await expect(setup.adapter.createSession({ ...sessionInput(setup.target), providerId: "openai", modelId: "gpt-test" }, base))
      .rejects.toMatchObject({ publicError: { code: "CODEX_MODEL_CATALOG_UNAVAILABLE" } });
    expect(setup.fake.transport!.requests.some(request => request.method === "thread/start")).toBe(false);
  });

  it("retires a smart runtime and its descendant authority when its route catalog carries native authentication", async () => {
    const setup = await createSmartAuthenticationSetup(true);
    const events: EventPayload[] = [];
    const createContext = context(setup.target, events, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), createContext);
    const active = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "native-smart-operation"
    });
    await setup.adapter.send(prompt("delegate through the smart route"), active);
    const rootThreadId = binding.nativeSessionId!;
    const childThreadId = "native-smart-child";
    await setup.fake.transport!.emitNotification("item/started", {
      threadId: rootThreadId,
      turnId: "turn-1",
      item: {
        type: "collabAgentToolCall",
        id: "native-smart-spawn",
        tool: "spawnAgent",
        status: "inProgress",
        senderThreadId: rootThreadId,
        receiverThreadIds: [childThreadId],
        agentsStates: { [childThreadId]: { status: "running", message: null } },
        prompt: "Inspect independently",
        model: "managed-worker",
        reasoningEffort: "low"
      }
    });
    expect(setup.registerDescendant).toHaveBeenCalledWith(childThreadId, rootThreadId);

    await setup.adapter.logout();

    const requests = setup.fake.transport!.requests;
    const interruptIndex = requests.findIndex((request) => request.method === "turn/interrupt");
    const unsubscribeIndex = requests.findIndex((request) =>
      request.method === "thread/unsubscribe" && (request.params as JsonObject)?.["threadId"] === binding.nativeSessionId);
    const descendantUnsubscribeIndex = requests.findIndex((request) =>
      request.method === "thread/unsubscribe" && (request.params as JsonObject)?.["threadId"] === childThreadId);
    const logoutIndex = requests.findIndex((request) => request.method === "account/logout");
    expect(interruptIndex).toBeGreaterThanOrEqual(0);
    expect(unsubscribeIndex).toBeGreaterThan(interruptIndex);
    expect(descendantUnsubscribeIndex).toBeGreaterThan(interruptIndex);
    expect(descendantUnsubscribeIndex).toBeLessThan(logoutIndex);
    expect(logoutIndex).toBeGreaterThan(unsubscribeIndex);
    expect(setup.routeDispose).toHaveBeenCalledOnce();
  });

  it("keeps a managed-only smart runtime active when native authentication logs out", async () => {
    const setup = await createSmartAuthenticationSetup(false);
    const events: EventPayload[] = [];
    const createContext = {
      ...context(setup.target, events, { backendInstanceGeneration: 7 }),
      sessionId: "managed-only-smart-session"
    };
    const binding = await setup.adapter.createSession({
      ...sessionInput(setup.target),
      providerId: setup.managedModel.providerId,
      modelId: setup.managedModel.modelId
    }, createContext);

    await setup.adapter.logout();

    const requests = setup.fake.transport!.requests;
    expect(requests.some((request) =>
      request.method === "thread/unsubscribe" && (request.params as JsonObject)?.["threadId"] === binding.nativeSessionId)).toBe(false);
    expect(setup.routeDispose).not.toHaveBeenCalled();
    await setup.adapter.send(prompt("managed-only smart route remains usable"), {
      ...createContext,
      binding,
      operationId: "managed-only-smart-after-logout"
    });
    expect(requests.findLast((request) => request.method === "turn/start")?.params)
      .toMatchObject({ threadId: binding.nativeSessionId });
  });

  it("rejects an in-flight local native resume after revocation and reopens only from a post-logout account refresh", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const initialContext = context(setup.target, events, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession(sessionInput(setup.target), initialContext);
    await setup.adapter.closeSession(binding, { ...initialContext, binding });
    const resumedBinding = { ...binding, generation: 2 };
    const resumeContext = context(setup.target, events, {
      binding: resumedBinding,
      backendInstanceGeneration: 7,
      generation: 2
    });
    const transport = setup.fake.transport!;
    const nativeRequest = transport.request.bind(transport);
    let markResumeReturned!: () => void;
    let releaseResume!: () => void;
    let markLogoutStarted!: () => void;
    let releaseLogout!: () => void;
    let markAccountReadReturned!: () => void;
    let releaseAccountRead!: () => void;
    const resumeReturned = new Promise<void>((resolve) => { markResumeReturned = resolve; });
    const resumeRelease = new Promise<void>((resolve) => { releaseResume = resolve; });
    const logoutStarted = new Promise<void>((resolve) => { markLogoutStarted = resolve; });
    const logoutRelease = new Promise<void>((resolve) => { releaseLogout = resolve; });
    const accountReadReturned = new Promise<void>((resolve) => { markAccountReadReturned = resolve; });
    const accountReadRelease = new Promise<void>((resolve) => { releaseAccountRead = resolve; });
    let blockNextResume = true;
    let blockLogout = true;
    let blockNextAccountRead = false;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, options) => {
      if (method === "account/logout" && blockLogout) {
        blockLogout = false;
        markLogoutStarted();
        await logoutRelease;
      }
      const result = await nativeRequest(method, params, options);
      if (method === "thread/resume" && blockNextResume) {
        blockNextResume = false;
        markResumeReturned();
        await resumeRelease;
      }
      if (method === "account/read" && blockNextAccountRead) {
        blockNextAccountRead = false;
        markAccountReadReturned();
        await accountReadRelease;
      }
      return result;
    });

    const inFlightResume = setup.adapter.resumeSession(binding, resumeContext);
    await resumeReturned;
    const logout = setup.adapter.logout();
    await logoutStarted;
    blockNextAccountRead = true;
    const staleAccountRead = setup.adapter.readAccount(true);
    await accountReadReturned;
    releaseLogout();
    await logout;
    releaseAccountRead();
    await expect(staleAccountRead).rejects.toMatchObject({
      publicError: { code: "CODEX_PROVIDER_AUTHENTICATION_STATE_STALE" }
    });
    releaseResume();
    await expect(inFlightResume).rejects.toMatchObject({
      publicError: { code: "CODEX_PROVIDER_AUTHENTICATION_REVOKED", stateMayHaveChanged: false }
    });
    expect(transport.requests.filter((request) => request.method === "thread/resume")).toHaveLength(1);

    const nativeStarts = transport.requests.filter((request) => request.method === "thread/start").length;
    await expect(setup.adapter.createSession({
      target: setup.target,
      fastMode: false,
      permissionMode: "ask"
    }, {
      ...context(setup.target, events, { backendInstanceGeneration: 7 }),
      sessionId: "native-create-while-revoked"
    })).rejects.toMatchObject({ publicError: { code: "CODEX_PROVIDER_AUTHENTICATION_REVOKED" } });
    expect(transport.requests.filter((request) => request.method === "thread/start")).toHaveLength(nativeStarts);
    await expect(setup.adapter.send(prompt("must not recover the partial owner"), {
      ...resumeContext,
      operationId: "send-while-native-auth-revoked"
    })).rejects.toMatchObject({ publicError: { code: "CODEX_PROVIDER_AUTHENTICATION_REVOKED" } });
    expect(transport.requests.filter((request) => request.method === "thread/resume")).toHaveLength(1);

    setup.fake.account = { type: "chatgpt", email: null, planType: "plus" };
    await expect(setup.adapter.readAccount(true)).resolves.toMatchObject({ authenticationState: "authenticated" });
    await expect(setup.adapter.resumeSession(binding, resumeContext)).resolves.toMatchObject({
      binding: resumedBinding
    });
    expect(transport.requests.filter((request) => request.method === "thread/resume")).toHaveLength(2);
  });

  it("keeps an independently owned remote runtime active when local native authentication logs out", async () => {
    const setup = await createRemoteSetup();
    const nativeSessionId = setup.remoteFake.seedThread("/srv/joko-project");
    const candidate = (await setup.adapter.listNativeSessions(setup.target))[0]!;
    const binding = await setup.adapter.resolveNativeSessionReference(candidate.nativeReference, setup.target, 1);
    const events: EventPayload[] = [];
    const bound = context(setup.target, events, { binding, backendInstanceGeneration: 7 });
    await setup.adapter.resumeSession(binding, bound);

    await setup.adapter.logout();

    expect(setup.localFake.transport?.requests.some((request) => request.method === "account/logout")).toBe(true);
    expect(setup.remoteFake.transport?.requests.some((request) =>
      request.method === "thread/unsubscribe" && (request.params as JsonObject)?.["threadId"] === nativeSessionId)).toBe(false);
    await setup.adapter.send(prompt("remote authority remains usable"), {
      ...bound,
      operationId: "remote-after-local-auth-logout"
    });
    expect(setup.remoteFake.transport?.requests.findLast((request) => request.method === "turn/start")?.params)
      .toMatchObject({ threadId: nativeSessionId, clientUserMessageId: "remote-after-local-auth-logout" });
    await setup.remoteFake.completeTurn(nativeSessionId);
    expect(events).toContainEqual({ type: "done", outcome: "completed" });
  });

  it("round-trips declared Ultrafast through native creation, turns, settings and capability withdrawal", async () => {
    const setup = await createSetup();
    setup.fake.modelList = setup.fake.modelList.map(model => ({ ...model, additionalSpeedTiers: ["ultrafast"] }));
    const descriptor = await setup.adapter.describe();
    expect(descriptor.models[0]).toMatchObject({ supportsUltrafastMode: true, declaredSupportsUltrafastMode: true });
    expect(descriptor.capabilities.get("model.fast_mode")?.options).toContain("ultrafast");
    const events: EventPayload[] = [], base = context(setup.target, events, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession({ ...sessionInput(setup.target), fastMode: "ultrafast" }, base);
    expect(setup.fake.transport?.requests.findLast(request => request.method === "thread/start")?.params).toMatchObject({ serviceTier: "ultrafast" });
    const active = { ...base, binding, operationId: "ultrafast-send" };
    await expect(setup.adapter.inspectSession(binding, active)).resolves.toMatchObject({ fastMode: "ultrafast" });
    await setup.adapter.send(prompt("Keep the exact speed"), active);
    expect(setup.fake.transport?.requests.findLast(request => request.method === "turn/start")?.params).toMatchObject({ serviceTier: "ultrafast" });
    await setup.fake.completeTurn(binding.nativeSessionId!);
    for (const speed of [true, "ultrafast", false] as const) {
      await setup.adapter.setFastMode(speed, active);
      expect(setup.fake.transport?.requests.findLast(request => request.method === "thread/settings/update")?.params)
        .toMatchObject({ serviceTier: speed === "ultrafast" ? "ultrafast" : speed ? "fast" : null });
      await expect(setup.adapter.inspectSession(binding, active)).resolves.toMatchObject({ fastMode: speed });
    }
    setup.fake.modelList = setup.fake.modelList.map(model => ({ ...model, serviceTiers: [], additionalSpeedTiers: [] }));
    await setup.adapter.listModels();
    expect((await setup.adapter.describe()).models[0]?.supportsUltrafastMode).toBe(false);
    await expect(setup.adapter.setFastMode("ultrafast", active)).rejects.toMatchObject({ publicError: { code: "CODEX_FAST_MODE_UNAVAILABLE" } });
  });

  it("uses persistent effort for declared managed models only on the verified app-server", () => {
    const levels = ["low", "max", "ultra", "persistent"];
    const declared = { max: "max", ultra: "ultra", persistent: "persistent" };
    expect(codexManagedThinkingLevels(levels, declared)).toEqual(levels);
    for (const version of ["unknown", "0.166.0", "0.177.0-alpha.1", "0.177.0+private"]) {
      expect(codexManagedThinkingLevels(levels, declared, version)).toEqual(["low"]);
    }
    expect(codexManagedThinkingLevels(levels, {})).toEqual(["low"]);
    expect(codexManagedThinkingLevels(levels, { ...declared, persistent: null })).toEqual(["low", "max", "ultra"]);
    expect(() => codexManagedThinkingLevels(levels, { low: "persistent" })).toThrow("Unsupported Codex");
  });

  it("uses persistent effort only while the native Codex model advertises it", async () => {
    const setup = await createSetup();
    const original = setup.fake.modelList;
    setup.fake.modelList = original.map(model => ({ ...model, supportedReasoningEfforts: [
      { reasoningEffort: "high", description: "" }, { reasoningEffort: "persistent", description: "" }
    ] }));
    expect((await setup.adapter.describe()).models[0]?.thinkingLevels).toContain("persistent");
    const base = context(setup.target, [], { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession({ ...sessionInput(setup.target), effort: "high" }, base);
    const active = { ...base, binding, operationId: "native-persistent" };
    await setup.adapter.setEffort("persistent", active);
    expect(setup.fake.transport?.requests.findLast(request => request.method === "thread/settings/update")?.params)
      .toMatchObject({ threadId: binding.nativeSessionId, effort: "persistent" });
    await setup.adapter.send(prompt("Keep the requested effort"), active);
    expect(setup.fake.transport?.requests.findLast(request => request.method === "turn/start")?.params).toMatchObject({ effort: "persistent" });
    await setup.fake.completeTurn(binding.nativeSessionId!);
    setup.fake.modelList = original;
    await setup.adapter.listModels();
    await expect(setup.adapter.setEffort("persistent", active)).rejects.toMatchObject({ publicError: { code: "CODEX_EFFORT_UNAVAILABLE" } });
    expect(setup.fake.transport?.requests.filter(request => request.method === "thread/settings/update")).toHaveLength(1);
  });

  it("applies advertised reasoning effort and Fast Mode to creation, turns, and live settings", async () => {
    const setup = await createSetup();
    await setup.adapter.describe();
    const events: EventPayload[] = [];
    const createContext = context(setup.target, events, { backendInstanceGeneration: 7 });
    const binding = await setup.adapter.createSession({
      ...sessionInput(setup.target),
      effort: "high",
      fastMode: true
    }, createContext);
    expect(setup.fake.transport?.requests.find((request) => request.method === "thread/start")?.params)
      .toMatchObject({ model: "gpt-test", modelProvider: "openai", serviceTier: "fast" });

    const active = context(setup.target, events, {
      binding,
      backendInstanceGeneration: 7,
      operationId: "model-controls"
    });
    await setup.adapter.send({
      text: "use the selected controls",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    }, active);
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "turn/start")?.params)
      .toMatchObject({ effort: "high", serviceTier: "fast" });

    await setup.adapter.setEffort("medium", active);
    await setup.adapter.setFastMode(false, active);
    expect(setup.fake.transport?.requests
      .filter((request) => request.method === "thread/settings/update")
      .map((request) => request.params))
      .toEqual([
        { threadId: binding.nativeSessionId, effort: "medium" },
        { threadId: binding.nativeSessionId, serviceTier: null }
      ]);
    await expect(setup.adapter.inspectSession(binding, active)).resolves.toMatchObject({
      effort: "medium",
      fastMode: false
    });
  });

  it("applies the current private developer instructions when a thread resumes", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const initialContext = {
      ...context(setup.target, events, { backendInstanceGeneration: 7 }),
      appendSystemPrompt: "Version one identity."
    };
    const binding = await setup.adapter.createSession({
      ...sessionInput(setup.target),
      appendSystemPrompt: "Version one identity."
    }, initialContext);
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "thread/start")?.params)
      .toMatchObject({ developerInstructions: "Version one identity." });

    await setup.adapter.closeSession(binding, { ...initialContext, binding });
    const nextBinding = { ...binding, generation: 2 };
    await setup.adapter.resumeSession(binding, {
      ...context(setup.target, events, {
        binding: nextBinding,
        backendInstanceGeneration: 7,
        generation: 2
      }),
      appendSystemPrompt: "Version two identity."
    });
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ developerInstructions: "Version two identity." });
  });

  it("attaches to native truth without applying fresh-task defaults", async () => {
    const setup = await createSetup();
    const events: EventPayload[] = [];
    const originalContext = context(setup.target, events, { backendInstanceGeneration: 7 });
    const original = await setup.adapter.createSession(sessionInput(setup.target), originalContext);
    await setup.adapter.closeSession(original, { ...originalContext, binding: original });
    const settingsBefore = setup.fake.transport?.requests.filter((request) =>
      request.method === "thread/settings/update").length ?? 0;

    const attached = await setup.adapter.createSession({
      ...sessionInput(setup.target),
      providerId: "draft-provider",
      modelId: "draft-model",
      effort: "draft-effort",
      fastMode: true,
      permissionMode: "bypassPermissions",
      appendSystemPrompt: "draft instructions",
      nativeStart: { kind: "attach", nativeReference: original.opaqueRef }
    }, context(setup.target, events, { backendInstanceGeneration: 7, generation: 2 }));

    expect(attached).toMatchObject({
      opaqueRef: original.opaqueRef,
      nativeSessionId: original.nativeSessionId,
      generation: 2
    });
    expect(setup.fake.transport?.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toEqual({
        threadId: original.nativeSessionId,
        cwd: setup.target.workspaceRoot,
        excludeTurns: true,
        config: { "features.goals": false }
      });
    expect(setup.fake.transport?.requests.filter((request) => request.method === "thread/settings/update"))
      .toHaveLength(settingsBefore);
    await expect(setup.adapter.inspectSession(attached, context(setup.target, events, {
      binding: attached,
      backendInstanceGeneration: 7,
      generation: 2
    }))).resolves.toMatchObject({
      binding: attached,
      fastMode: false,
      permissionMode: "ask"
    });
  });
});

interface CatalogProfileFixture {
  readonly active: string;
  readonly source: string;
  readonly nativeSessionId: string;
  readonly sourceRollout: string;
  readonly rolloutContent: string;
}

async function catalogProfileFixture(
  nativeSessionId: string,
  projectless: boolean
): Promise<CatalogProfileFixture> {
  const root = await mkdtemp(join(tmpdir(), "joko-codex-profile-import-"));
  const active = join(root, "active");
  const source = join(root, "external");
  await Promise.all([mkdir(active, { recursive: true }), mkdir(source, { recursive: true })]);
  createCatalogDatabase(active);
  createCatalogDatabase(source);
  const sourceRollout = join(source, "sessions", "2026", "08", `${nativeSessionId}.jsonl`);
  await mkdir(join(sourceRollout, ".."), { recursive: true });
  const rolloutContent = `${JSON.stringify({
    type: "session_meta",
    payload: { id: nativeSessionId, cwd: source, timestamp: 1 }
  })}\n${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "hello" } })}\n`;
  await writeFile(sourceRollout, rolloutContent, "utf8");
  insertCatalogThread(source, {
    nativeSessionId,
    rolloutPath: sourceRollout,
    workspace: source,
    title: "Imported native task",
    createdAt: 1_000,
    modifiedAt: 2_000
  });
  if (projectless) {
    await writeFile(join(source, ".codex-global-state.json"), JSON.stringify({
      "projectless-thread-ids": [nativeSessionId]
    }), "utf8");
  }
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return { active, source, nativeSessionId, sourceRollout, rolloutContent };
}

function catalogOnlyAdapter(active: string, source: string): CodexBackendAdapter {
  return new CodexBackendAdapter({
    id: "codex-catalog-test",
    instanceGeneration: 1,
    profileDirectory: active,
    catalogProfileDirectories: [source],
    appServer: {
      transport: {
        command: join(tmpdir(), `joko-codex-catalog-missing-${process.pid}`),
        requestTimeoutMs: 500
      }
    }
  });
}

function createCatalogDatabase(profile: string): void {
  const database = new DatabaseSync(join(profile, "state_5.sqlite"));
  try {
    database.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        model_provider TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        sandbox_policy TEXT NOT NULL,
        approval_mode TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER,
        updated_at_ms INTEGER,
        thread_source TEXT
      )
    `);
  } finally {
    database.close();
  }
}

function insertCatalogThread(profile: string, input: {
  readonly nativeSessionId: string;
  readonly rolloutPath: string;
  readonly workspace: string;
  readonly title: string;
  readonly createdAt: number;
  readonly modifiedAt: number;
}): void {
  const database = new DatabaseSync(join(profile, "state_5.sqlite"));
  try {
    database.prepare(`
      INSERT INTO threads (
        id, rollout_path, created_at, updated_at, source, model_provider,
        cwd, title, sandbox_policy, approval_mode, archived,
        created_at_ms, updated_at_ms, thread_source
      ) VALUES (?, ?, ?, ?, 'cli', 'openai', ?, ?, '{"type":"disabled"}', 'on-request', 0, ?, ?, 'user')
    `).run(
      input.nativeSessionId,
      input.rolloutPath,
      Math.floor(input.createdAt / 1_000),
      Math.floor(input.modifiedAt / 1_000),
      input.workspace,
      input.title,
      input.createdAt,
      input.modifiedAt
    );
  } finally {
    database.close();
  }
}

function readCatalogThread(profile: string, nativeSessionId: string): Readonly<Record<string, unknown>> | undefined {
  const database = new DatabaseSync(join(profile, "state_5.sqlite"), { readOnly: true });
  try {
    return database.prepare("SELECT * FROM threads WHERE id = ?").get(nativeSessionId) as
      | Readonly<Record<string, unknown>>
      | undefined;
  } finally {
    database.close();
  }
}

async function createSetup(
  instanceGeneration = 7,
  adapterOptions: Omit<CodexAdapterOptions, "id" | "instanceGeneration" | "host"> = {}
) {
  const workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-adapter-")));
  const fake = new FakeCodexAppServer();
  const host = new AppServerHost({ transportFactory: () => fake.createTransport() });
  const adapter = new CodexBackendAdapter({ ...adapterOptions, id: "codex-test", instanceGeneration, host });
  const target: TargetDescriptor = {
    id: "target-codex",
    backendId: "codex-test",
    displayName: "Codex target",
    workspaceRoot,
    managed: false,
    trusted: true
  };
  cleanups.push(async () => {
    await adapter.dispose();
    await host.shutdown();
    await rm(workspaceRoot, { recursive: true, force: true });
  });
  return { adapter, fake, host, target };
}

async function createSkillInputSetup(duplicateCommandName = false, builtin = false) {
  const source = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-input-skill-")));
  cleanups.push(() => rm(source, { recursive: true, force: true }));
  const body = "---\nname: seed-name\ndescription: Private reports\n---\nComplete private instructions.\n", helper = "Private helper";
  await writeFile(join(source, "SKILL.md"), body); await writeFile(join(source, "helper.txt"), helper);
  const revision = `sha256:${createHash("sha256").update(`D\0\0F\0helper.txt\0${Buffer.byteLength(helper)}\0`).update(helper)
    .update(`F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
  const authority = { approved: true, dispatch: true, sourceIncarnation: 1 };
  const capturedSourceIncarnation = authority.sourceIncarnation;
  const seed = { sourcePath: source,
    resource: { id: "approved-report", name: "Resource label", kind: "skill", source: "managed", state: "approved", revision, resourceVersion: 3n,
      ...(builtin ? { trustedBuiltin: { id: "plugin_creator" as const, revision } } : {}) },
    assertCurrent: () => { if (!authority.approved || authority.sourceIncarnation !== capturedSourceIncarnation) throw new Error("Approval or source incarnation retired"); } } as const;
  const setup = await createSetup(7, { resolveNativeSkills: async () => duplicateCommandName
    ? [seed, { ...seed, resource: { ...seed.resource, id: "second-report" } }] : [seed] });
  const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }));
  const config = (setup.fake.transport!.requests.find(request => request.method === "thread/start")!.params as JsonObject)["config"] as JsonObject;
  const mountedPath = (config["skills.config"] as JsonObject[])[0]!["path"] as string;
  setup.fake.reviewSkills.push({ path: mountedPath, name: "native-report", enabled: true });
  if (duplicateCommandName) setup.fake.reviewSkills.push({ path: (config["skills.config"] as JsonObject[])[1]!["path"] as string, name: "native-report", enabled: true });
  const mention = { kind: "resource" as const, reference: "approved-report", label: "Untrusted client label", discoveredRevision: revision, resourceVersion: "3", runtimeGeneration: 1 };
  const active = { ...context(setup.target, [], { binding, backendInstanceGeneration: 7, operationId: "skill-start" }),
    assertResourceMentionCurrent: () => { if (!authority.dispatch) throw new Error("Queue owner retired"); } };
  expect(await setup.adapter.getResources(active)).toHaveLength(duplicateCommandName ? 2 : 1);
  return { ...setup, active, mention, source, mountedPath, authority };
}

function smartAuthenticationOptions(includeNativeRoute: boolean) {
  const managedModel: ProviderModel = {
    providerId: "managed-smart",
    modelId: "managed-worker",
    displayName: "Managed worker",
    api: "openai-responses",
    contextWindow: 32_000,
    maxOutputTokens: 4_000,
    supportsImages: false,
    supportsFastMode: false,
    thinkingLevels: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  };
  const routes: CodexSmartRoutingPreparation["routes"] = [{
    providerId: managedModel.providerId,
    modelId: managedModel.modelId,
    revision: "managed-smart-revision",
    native: false
  }];
  const nativeRoutes: CodexSmartRoutingPreparation["nativeRoutes"] = includeNativeRoute
    ? [{ providerId: "openai", modelId: "gpt-test", revision: "native-smart-revision", native: true }]
    : [];
  const proxyRoutes = [...routes, ...nativeRoutes];
  const routeDispose = vi.fn();
  const registerDescendant = vi.fn<ManagedProviderSmartRoutingBinding["registerDescendant"]>();
  const port: ManagedProviderRuntimePort = {
    support: CODEX_MANAGED_PROVIDER_SUPPORT,
    environment: { JOKO_PROVIDER_PROXY_TOKEN: "smart-private-token" },
    secretEnvironmentNames: ["JOKO_PROVIDER_PROXY_TOKEN"],
    dispose: () => undefined,
    hasProvider: () => false,
    listModels: () => [managedModel],
    listProviders: () => [],
    getThinkingLevelMap: () => ({}),
    prepare: async () => { throw new Error("ordinary managed route must not be prepared"); },
    prepareSmartRouting: async (): Promise<ManagedProviderSmartRoutingBinding> => ({
      modelProviderId: "joko-smart-auth-fixture",
      baseUrl: "http://127.0.0.1:1234/smart/auth-fixture",
      proxyTokenEnvironment: "JOKO_PROVIDER_PROXY_TOKEN",
      revision: "smart-auth-catalog",
      routes: proxyRoutes,
      assertCurrent: () => undefined,
      bindRoot: () => undefined,
      registerDescendant,
      completeDescendant: () => undefined,
      activate: async (operation) => {
        operation.assertCurrent();
        return { release: () => undefined };
      },
      dispose: routeDispose
    })
  };
  const smartRouting: CodexSmartRoutingPreparation = {
    desired: true,
    applied: true,
    revision: "smart-auth-catalog",
    routes,
    nativeRoutes,
    launchArgs: ["-c", "smart_auth_fixture=true"],
    catalogPath: "C:/private/smart-auth-catalog.json",
    unavailableReason: "",
    cleanup: async () => undefined
  };
  return { managedProviders: port, smartRouting, managedModel, routeDispose, registerDescendant };
}

async function createSmartAuthenticationSetup(includeNativeRoute: boolean) {
  const { managedProviders, smartRouting, ...fixture } = smartAuthenticationOptions(includeNativeRoute);
  return { ...await createSetup(7, { managedProviders, smartRouting }), ...fixture };
}

async function createRemoteSkillInputSetup() {
  const sourcePath = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-remote-approved-")));
  cleanups.push(() => rm(sourcePath, { recursive: true, force: true }));
  const body = "---\nname: source-name\ndescription: Remote private report\n---\nComplete instructions.\n";
  await writeFile(join(sourcePath, "SKILL.md"), body);
  const revision = `sha256:${createHash("sha256").update(`D\0\0F\0SKILL.md\0${Buffer.byteLength(body)}\0`).update(body).digest("hex")}`;
  const authority = { approved: true, files: true, queue: true };
  const seed: ApprovedSkillSeed = { sourcePath, resource: { id: "remote-approved-report", kind: "skill", name: "Source label", source: "managed", state: "approved", revision, resourceVersion: 4n },
    assertCurrent: () => { if (!authority.approved) throw new Error("Remote approval retired"); } };
  const snapshots: { readonly snapshot: NativeSkillSnapshot; readonly filePath: string; readonly dispose: ReturnType<typeof vi.fn> }[] = [];
  let setup: Awaited<ReturnType<typeof createRemoteSetup>>;
  const prepareNativeSkills = vi.fn<NonNullable<CodexRemoteRuntime["prepareNativeSkills"]>>(async (seeds, signal, policy) => {
    signal.throwIfAborted();
    const root = `/home/remote/.joko/runtime/v1/codex-home/approved-skills/Owned-${snapshots.length}`;
    const path = `${root}/skills/Report`, filePath = `${path}/SKILL.md`;
    let disposed = false;
    const assertCurrent = () => { if (disposed) throw new Error("Remote mount retired"); policy?.assertCurrent(); for (const approved of seeds) approved.assertCurrent(); };
    const dispose = vi.fn(async () => { disposed = true; });
    const snapshot: NativeSkillSnapshot = { restrictImplicit: false, skillOverrides: {}, pluginRoot: root,
      skills: [{ seed: seeds[0]!, path, filePath }], indexedResourceIds: [], assertCurrent,
      assertFilesCurrent: async inputSignal => { inputSignal.throwIfAborted(); assertCurrent(); if (!authority.files) throw new Error("Remote immutable copy changed"); }, dispose };
    snapshots.push({ snapshot, filePath, dispose });
    setup.remoteFake.reviewSkills.push({ path: filePath, name: "RemoteReport", description: "Native report", scope: "repo", enabled: true });
    return snapshot;
  });
  setup = await createRemoteSetup({ targetWorkspaceRoot: "/srv/Joko-project", prepareNativeSkills, resolveNativeSkills: async () => [seed] });
  setup.remoteFake.reviewConfig = { skills: { config: [{ path: "/home/remote/.agents/skills/ambient/SKILL.md", enabled: true }] } };
  setup.remoteFake.reviewSkills.push({ path: "/home/remote/.agents/skills/ambient/SKILL.md", name: "ambient", scope: "user", enabled: true });
  setup.remoteFake.seedThread("/srv/Joko-project");
  const candidate = (await setup.adapter.listNativeSessions(setup.target))[0]!;
  const binding = await setup.adapter.createSession({ ...sessionInput(setup.target), nativeStart: { kind: "attach", nativeReference: candidate.nativeReference } }, context(setup.target, [], { backendInstanceGeneration: 7 }));
  const active = { ...context(setup.target, [], { binding, operationId: "remote-resource-start", backendInstanceGeneration: 7 }),
    assertResourceMentionCurrent: () => { if (!authority.queue) throw new Error("Remote Queue owner retired"); } };
  const mention = { kind: "resource" as const, reference: seed.resource.id, label: "Untrusted display", discoveredRevision: revision, resourceVersion: "4", runtimeGeneration: 1 };
  expect(await setup.adapter.getResources(active)).toHaveLength(1);
  return { ...setup, seed, active, binding, mention, snapshots, authority, prepareNativeSkills };
}

async function createRemoteSetup(options: {
  readonly taskShellEnv?: CodexAdapterOptions["taskShellEnv"];
  readonly openMcpBridge?: CodexRemoteRuntime["openMcpBridge"];
  readonly resolveNativeMemoryEnabled?: CodexAdapterOptions["resolveNativeMemoryEnabled"];
  readonly targetWorkspaceRoot?: string;
  readonly remoteWorkspace?: NonNullable<TargetDescriptor["remoteWorkspace"]>;
  readonly prepareNativeSkills?: CodexRemoteRuntime["prepareNativeSkills"];
  readonly resolveNativeSkills?: CodexAdapterOptions["resolveNativeSkills"];
} = {}) {
  const serviceRoot = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-remote-target-")));
  const localFake = new FakeCodexAppServer();
  const remoteFake = new FakeCodexAppServer();
  const localHost = new AppServerHost({ transportFactory: () => localFake.createTransport() });
  const remoteHost = new AppServerHost({ transportFactory: () => remoteFake.createTransport() });
  const profileKey = "a".repeat(64);
  const targetWorkspaceRoot = options.targetWorkspaceRoot ?? "/srv/joko-project";
  const remoteWorkspace = options.remoteWorkspace ?? {
    kind: "ssh" as const,
    hostTargetId: "target-codex",
    hostId: "remote-host",
    workspaceRoot: targetWorkspaceRoot
  };
  let current = true;
  const resolveRemote = vi.fn(async (selected: TargetDescriptor) => {
    if (JSON.stringify(selected.remoteWorkspace) !== JSON.stringify(remoteWorkspace)) {
      throw new Error("remote binding changed");
    }
    return {
      host: remoteHost,
      workspaceRoot: targetWorkspaceRoot,
      profileKey,
      executionDomain: "ssh-codex-profile-fixture",
      assertCurrent: () => { if (!current) throw new Error("remote authority changed"); },
      ...(options.openMcpBridge === undefined ? {} : { openMcpBridge: options.openMcpBridge }),
      ...(options.prepareNativeSkills === undefined ? {} : { prepareNativeSkills: options.prepareNativeSkills })
    };
  });
  const adapter = new CodexBackendAdapter({
    id: "codex-test",
    instanceGeneration: 7,
    ...(options.taskShellEnv === undefined ? {} : { taskShellEnv: options.taskShellEnv }),
    host: localHost,
    remoteRuntimes: {
      resolve: resolveRemote,
      shutdown: async () => remoteHost.shutdown(),
      forceShutdown: async () => remoteHost.forceShutdown()
    },
    ...(options.resolveNativeMemoryEnabled === undefined
      ? {}
      : { resolveNativeMemoryEnabled: options.resolveNativeMemoryEnabled }),
    ...(options.resolveNativeSkills === undefined ? {} : { resolveNativeSkills: options.resolveNativeSkills })
  });
  const target: TargetDescriptor = {
    id: "target-codex",
    backendId: "codex-test",
    displayName: "Remote Codex target",
    workspaceRoot: serviceRoot,
    managed: false,
    trusted: true,
    remoteWorkspace
  };
  cleanups.push(async () => {
    await adapter.dispose();
    await localHost.shutdown();
    await remoteHost.shutdown();
    await rm(serviceRoot, { recursive: true, force: true });
  });
  return {
    adapter,
    localFake,
    remoteFake,
    localHost,
    remoteHost,
    resolveRemote,
    target,
    setCurrent: (value: boolean) => { current = value; }
  };
}

async function createRewindSetup(adapterOptions: Omit<CodexAdapterOptions, "id" | "instanceGeneration" | "host"> = {}) {
  const setup = await createSetup(7, adapterOptions);
  const binding = await setup.adapter.createSession(sessionInput(setup.target), context(setup.target, [], { backendInstanceGeneration: 7 }));
  const bound = context(setup.target, [], { binding, backendInstanceGeneration: 7 });
  const thread = setup.fake.threads.get(binding.nativeSessionId!)!;
  thread.turns.push(historyTurn(0), historyTurn(1), historyTurn(2));
  return { ...setup, binding, bound, thread, transport: setup.fake.transport! };
}

function historyTurn(index: number, text = "answer"): JsonObject {
  return { id: `history-turn-${index}`, status: "completed", items: [{ type: "agentMessage", id: `history-item-${index}`, text }], error: null };
}

async function completeCurrentTurnWithYield(
  fake: FakeCodexAppServer,
  threadId: string,
  cellId = "226"
): Promise<{ readonly turn: JsonObject; readonly turnId: string }> {
  const thread = fake.threads.get(threadId)!;
  const turn = thread.turns.at(-1)!;
  const turnId = String(turn["id"]);
  const item = {
    id: `yielded-${turnId}-${cellId}`,
    type: "commandExecution",
    command: "pnpm check",
    status: "completed",
    aggregatedOutput: `Script running with cell ID ${cellId}\nWall time 1.0 seconds\nOutput:\n`
  };
  (turn["items"] as JsonObject[]).push(item);
  await fake.transport!.emitNotification("item/completed", { threadId, turnId, item });
  turn["status"] = "completed";
  thread.status = { type: "idle" };
  await fake.transport!.emitNotification("turn/completed", { threadId, turn });
  return { turn, turnId };
}

async function completeCurrentYieldWait(
  fake: FakeCodexAppServer,
  threadId: string,
  cellId = "226",
  alive = false
): Promise<{ readonly turn: JsonObject; readonly turnId: string }> {
  const thread = fake.threads.get(threadId)!;
  const turn = thread.turns.at(-1)!;
  const turnId = String(turn["id"]);
  const item = {
    id: `wait-${turnId}-${cellId}`,
    type: "function_call",
    name: "wait",
    arguments: JSON.stringify({ cell_id: cellId }),
    content: [{ type: "output_text", text: alive
      ? `Script running with cell ID ${cellId}\nWall time 2.0 seconds\nOutput:\n`
      : "Script completed\nWall time 0.1 seconds\nOutput:\n" }]
  };
  (turn["items"] as JsonObject[]).push(item);
  await fake.transport!.emitNotification("item/completed", { threadId, turnId, item });
  turn["status"] = "completed";
  thread.status = { type: "idle" };
  await fake.transport!.emitNotification("turn/completed", { threadId, turn });
  return { turn, turnId };
}

function sessionInput(target: TargetDescriptor): CreateNativeSessionInput {
  return {
    target,
    modelId: "gpt-test",
    providerId: "openai",
    fastMode: false,
    permissionMode: "ask"
  };
}

function prompt(text: string) {
  return {
    text,
    images: [],
    files: [],
    mentions: [],
    disposition: "prompt" as const
  };
}

function context(
  target: TargetDescriptor,
  events: EventPayload[],
  options: {
    readonly binding?: NativeSessionBinding;
    readonly backendInstanceGeneration?: number;
    readonly generation?: number;
    readonly operationId?: string;
    readonly requestInteraction?: AdapterContext["requestInteraction"];
  } = {}
): AdapterContext {
  return {
    sessionId: "session-codex",
    generation: options.generation ?? 1,
    ...(options.backendInstanceGeneration === undefined ? {} : { backendInstanceGeneration: options.backendInstanceGeneration }),
    target,
    ...(options.binding === undefined ? {} : { binding: options.binding }),
    ...(options.operationId === undefined ? {} : { operationId: options.operationId }),
    signal: new AbortController().signal,
    emit: async (event) => { events.push(event); },
    requestInteraction: options.requestInteraction ?? (async () => ({ kind: "cancelled" })),
    artifactCapacityBytes: 1024 * 1024,
    storeArtifact: async () => ({ id: "artifact", sha256: "0".repeat(64), byteLength: 0, mimeType: "application/octet-stream" })
  };
}

const navigationAuthority = { recordBinding: (): never => { throw new Error("Unexpected native context replacement."); } };
