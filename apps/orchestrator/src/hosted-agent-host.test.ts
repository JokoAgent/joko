import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import type { AdapterContext, BackendAdapter, NativeSessionBinding } from "@joko/core";
import { managedSubagentRunRoot, managedSubagentSessionKey, type PiHostedBackgroundScope } from "@joko/adapter-pi";
import { expect, it, vi, afterEach } from "vitest";
import { HostedAgentStore, OperationalStore } from "@joko/store";
import { HostedAgentExchange } from "./hosted-agent-exchange.js";
import { HostedAgentHost, type HostedAgentOpen, type HostedAgentPrincipal } from "./hosted-agent-host.js";
import { HostedAgentSessionSlots } from "./hosted-agent-limits.js";
import { HostedAgentPoller } from "./hosted-agent-poller.js";
import type { HostedAgentRun, HostedAgentRunOptions } from "./hosted-agent-run.js";
import { decodeHostedAgentCall, decodeHostedAgentOpen, encodeHostedAgentValue } from "./hosted-agent-wire.js";
import { HostedAgentRun as NativeRun } from "./hosted-agent-run.js";
import { createClient, createRouterTransport, Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { createHostedAgentConnectService } from "./hosted-agent-connect-service.js";
import { HostedAgentConnectClient } from "./hosted-agent-connect-client.js";
const databases: OperationalStore[] = [];
afterEach(() => { for (const store of databases.splice(0)) store.close(); });

it.each(["same", "opaqueRef", "nativeSessionId", "generation"] as const)("confirms a persisted Side Chat child binding by native identity (%s)", async change => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-side-chat-binding-")), database = new OperationalStore(":memory:"), store = new HostedAgentStore(database);
  const sourceBinding = { opaqueRef: "native-source", nativeSessionId: "source-native", generation: 1 };
  // Pi reserves this order; durable Store JSON sorts the fields on readback.
  const childBinding = { opaqueRef: "native-child", nativeSessionId: "child-native", generation: 1 };
  const returned = change === "opaqueRef" ? { ...childBinding, opaqueRef: "other-native-reference" }
    : change === "nativeSessionId" ? { ...childBinding, nativeSessionId: "other-native-child" }
      : change === "generation" ? { ...childBinding, generation: 2 } : childBinding;
  let forks = 0;
  const adapter = { id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
    createSession: async () => sourceBinding,
    describe: async () => ({ id: "native", adapterKind: "controlled", instanceGeneration: 1, displayName: "Native", version: "1",
      health: "healthy", installationState: "installed", authenticationState: "not_required",
      capabilities: new Map([["session.side_chat", { key: "session.side_chat", supported: true }]]), models: [], tools: [], diagnostics: [] }),
    fork: async (_entry, context, derivation) => {
      forks++; expect(context.binding).toEqual(sourceBinding);
      expect(derivation.completedSnapshot).toEqual({ kind: "completed_assistant", nativeBoundaryId: "completed-reply" });
      derivation.recordBinding(childBinding); return { binding: returned };
    }, dispose: async () => {}
  } satisfies Partial<BackendAdapter>;
  let run: NativeRun | undefined;
  try {
    run = await NativeRun.create({ root, runId: "source-run", nativeSessionId: "source-alias", start: "create", store, slots: new HostedAgentSessionSlots(),
      source: { authorityId: "approved-share", deviceId: "source-device", sessionId: "source-task", targetId: "source-target", generation: 1 },
      trust: "guest", backendId: "native", providerId: "provider", modelId: "model", modelIds: ["model"], permissionMode: "ask", fastMode: false,
      workspace: { platform: process.platform as "win32" | "darwin" | "linux", shell: "native", isGitRepository: false }, artifactCapacityBytes: 1024,
      assertCurrent: () => {}, assertModelAllowed: () => {}, createAdapter: () => adapter as unknown as BackendAdapter });
    const command = { kind: "derive" as const, derivationKind: "fork" as const, sessionId: "side-chat-task", targetId: "source-target",
      nativeSessionId: "child-alias", entryId: "completed-reply", completedSnapshot: { kind: "completed_assistant" as const, nativeBoundaryId: "completed-reply" } };
    if (change === "same") {
      await expect(run.call("side-chat-fork", command)).resolves.toEqual({});
      await expect(run.call("side-chat-fork", command)).resolves.toEqual({});
    } else {
      await expect(run.call("side-chat-fork", command)).rejects.toThrow("exact child binding");
      await expect(run.call("side-chat-fork", command)).rejects.toThrow("exact child binding");
    }
    expect(forks).toBe(1);
    const child = store.list().find(record => record.owner.sessionId === "side-chat-task")!;
    expect(child.binding).toEqual(childBinding);
    expect(child.derivation).toMatchObject({ state: change === "same" ? "settled" : "unknown", nativeAdopted: change === "same", adopted: false,
      completedSnapshot: { kind: "completed_assistant", nativeBoundaryId: "completed-reply" } });
    expect(() => store.claim(child.owner, "unadopted-child-process", "resume")).toThrow("cannot");
  } finally {
    await run?.close(); run?.disposeExchange(); database.close();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});

it("keeps the recipient's shared context bound to the granted route through refresh and withdrawal", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-window-")), database = new OperationalStore(":memory:");
  const route = { providerId: "provider", modelId: "model" };
  const observed: Array<number | undefined> = [];
  let allowed = true;
  const read = (context: AdapterContext) => {
    observed.push(context.resolveModelWorkingContext?.(route));
    expect(context.resolveModelWorkingContext?.({ ...route, providerId: "other" })).toBeUndefined();
  };
  const adapter = { id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
    createSession: async (_input, context) => { read(context); return { opaqueRef: "window", nativeSessionId: "window", generation: 1 }; },
    refreshModelWorkingContext: async context => { read(context); },
    send: async (_input, context) => { read(context); },
    dispose: async () => {} } satisfies Partial<BackendAdapter>;
  let run: NativeRun | undefined;
  try {
    run = await NativeRun.create({ root, runId: "shared-window", nativeSessionId: "window", start: "create",
      store: new HostedAgentStore(database), slots: new HostedAgentSessionSlots(),
      source: { authorityId: "approved-share", deviceId: "source", sessionId: "task", targetId: "workspace", generation: 1 },
      trust: "guest", backendId: "native", ...route, workingContextTokens: 200_000, modelIds: ["model"], permissionMode: "ask", fastMode: false,
      workspace: { platform: process.platform as "win32" | "darwin" | "linux", shell: "bash", isGitRepository: false }, artifactCapacityBytes: 1024,
      assertCurrent: () => {}, assertModelAllowed: () => { if (!allowed) throw new Error("withdrawn"); },
      settleWorkingContext: selection => Math.min(selection.workingContextTokens!, 80_000),
      createAdapter: () => adapter as unknown as BackendAdapter });
    const update = { kind: "refresh_working_context" as const, ...route, workingContextTokens: 32_000 };
    await expect(run.call("stale", { ...update, modelId: "other" })).rejects.toThrow();
    await run.call("selected", decodeHostedAgentCall(encodeHostedAgentValue(update)));
    await run.call("selected", update);
    const send = { kind: "send" as const, durableFence: false, input: { text: "prompt", images: [], files: [], mentions: [], disposition: "prompt" as const } };
    await expect(run.call("wrong", { ...send, workingContext: { ...route, modelId: "wrong", workingContextTokens: 8_000 } })).rejects.toThrow();
    await run.call("next", { ...send, workingContext: { ...route, workingContextTokens: 16_000 } });
    allowed = false;
    expect(() => run!.call("revoked", update)).toThrow("withdrawn");
    expect(observed).toEqual([80_000, 32_000, 16_000]);
  } finally {
    allowed = true;
    await run?.close(); run?.disposeExchange(); database.close();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});

it("rechecks the executing subscription's Fast permission before every hosted prompt and after a delayed setter", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-speed-")), database = new OperationalStore(":memory:");
  let allowed = false, speed: boolean | "ultrafast" = false, failDuringChange = false;
  const delivered: (boolean | "ultrafast")[] = [];
  const adapter = { id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
    createSession: async input => { speed = input.fastMode; return { opaqueRef: "speed", nativeSessionId: "speed", generation: 1 }; },
    setFastMode: async value => { speed = value; if (failDuringChange) { await Promise.resolve(); allowed = false; } },
    send: async (_input, context) => { delivered.push(speed); await context.emit({ type: "done", outcome: "completed" }); },
    dispose: async () => {} } satisfies Partial<BackendAdapter>;
  let run: NativeRun | undefined;
  try {
    run = await NativeRun.create({ root, runId: "speed-host", nativeSessionId: "speed-alias", start: "create",
      store: new HostedAgentStore(database), slots: new HostedAgentSessionSlots(),
      source: { authorityId: "owner", deviceId: "source", sessionId: "task", targetId: "workspace", generation: 1 },
      trust: "owner", backendId: "native", providerId: "provider", modelId: "model", modelIds: ["model"], permissionMode: "ask", fastMode: "ultrafast",
      workspace: { platform: process.platform as "win32" | "darwin" | "linux", shell: "bash", isGitRepository: false }, artifactCapacityBytes: 1024,
      allowFast: (providerId: string) => providerId === "provider" && allowed,
      assertCurrent: () => {}, assertModelAllowed: () => {}, createAdapter: () => adapter as unknown as BackendAdapter });
    const prompt = (id: string) => run!.call(id, { kind: "send", durableFence: false, input: { text: id, images: [], files: [], mentions: [], disposition: "prompt" } });
    expect(speed).toBe(false);
    await prompt("disabled");
    allowed = true;
    await prompt("restored");
    allowed = false;
    await run.call("explicit", { kind: "set_fast", enabled: true });
    expect(speed).toBe(false);
    await prompt("disabled-again");
    allowed = true; failDuringChange = true;
    await expect(prompt("raced")).rejects.toThrow(/Fast/);
    failDuringChange = false;
    await expect(prompt("raced")).rejects.toThrow(/Fast/);
    await prompt("retry");
    allowed = true;
    await prompt("explicit-restored");
    expect(delivered).toEqual([false, "ultrafast", false, false, true]);
  } finally {
    await run?.close(); run?.disposeExchange(); database.close();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});

it("preserves the original sharing usage turn through steer and queued follow-up without inventing missing usage", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-usage-turn-")), database = new OperationalStore(":memory:");
  const store = new HostedAgentStore(database), contexts = new Map<string, AdapterContext>();
  const binding = { opaqueRef: "native-usage", nativeSessionId: "native-usage", generation: 1 };
  const usage = (totalTokens: number) => ({ inputTokens: totalTokens - 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens, cost: 0 });
  const ledger = { begin: vi.fn(), finish: vi.fn() }; let streaming = false;
  const adapter = { id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
    createSession: async () => binding,
    inspectSession: async () => ({ binding, streaming, compacting: false, pendingMessages: 0, usage: usage(10), fastMode: false, permissionMode: "ask" }),
    send: async (_input, context) => { contexts.set(context.operationId!, context); streaming = true; }, dispose: async () => {} } satisfies Partial<BackendAdapter>;
  let run: NativeRun | undefined;
  try {
    run = await NativeRun.create({ root, runId: "usage-host", nativeSessionId: "usage-alias", start: "create", store, slots: new HostedAgentSessionSlots(),
      source: { authorityId: "owner", deviceId: "source", sessionId: "task", targetId: "workspace", generation: 1 },
      trust: "owner", backendId: "native", providerId: "provider", modelId: "model", modelIds: ["model"], permissionMode: "ask", fastMode: false,
      workspace: { platform: process.platform as "win32" | "darwin" | "linux", shell: "bash", isGitRepository: false }, artifactCapacityBytes: 1024,
      usage: ledger, assertCurrent: () => {}, assertModelAllowed: () => {}, createAdapter: () => adapter as unknown as BackendAdapter });
    const send = (id: string, disposition: "prompt" | "steer" | "follow_up") => run!.call(id, { kind: "send", durableFence: false,
      input: { text: id, images: [], files: [], mentions: [], disposition } });
    await send("original-turn", "prompt"); await contexts.get("original-turn")!.emit({ type: "usage", usage: usage(20) });
    await send("steering-input", "steer"); await send("queued-follow-up", "follow_up");
    expect(ledger.begin).toHaveBeenCalledExactlyOnceWith("original-turn", "model", usage(10), "provider");
    await contexts.get("original-turn")!.emit({ type: "run_state", state: "completed" });
    await contexts.get("original-turn")!.emit({ type: "done", outcome: "completed" });
    expect(ledger.finish).toHaveBeenCalledExactlyOnceWith("original-turn", usage(20));
    await contexts.get("queued-follow-up")!.emit({ type: "run_state", state: "running" });
    expect(ledger.begin).toHaveBeenLastCalledWith("queued-follow-up", "model", usage(20), "provider");
    await contexts.get("queued-follow-up")!.emit({ type: "run_state", state: "completed" });
    expect(ledger.finish).toHaveBeenLastCalledWith("queued-follow-up", undefined);
    expect(ledger.finish).toHaveBeenCalledTimes(2);
  } finally {
    await run?.close(); run?.disposeExchange(); database.close();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});

it("keeps image reads and MCP calls with their original hosted inputs during a queued follow-up", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-input-owners-")), database = new OperationalStore(":memory:");
  const store = new HostedAgentStore(database), binding = { opaqueRef: "hosted-context", nativeSessionId: "native", generation: 1 };
  let markOriginalEntered!: () => void, finishOriginal!: () => void;
  const enteredOriginal = new Promise<void>(resolve => { markOriginalEntered = resolve; });
  const originalCanRead = new Promise<void>(resolve => { finishOriginal = resolve; });
  const contexts = new Map<string, AdapterContext>(), read = new Map<string, string>();
  const bridgeRequests: Array<{ operationId?: string; kind: string; blob?: string }> = [];
  const exchangeTool = vi.spyOn(HostedAgentExchange.prototype, "tool").mockImplementation(async (request, _signal, operationId) => {
    const input = request as { operation: string; request?: { kind: string }; blob?: { id: string } };
    const kind = input.request?.kind ?? input.operation;
    bridgeRequests.push({ operationId, kind, blob: input.blob?.id });
    if (kind === "catalog") return { catalog: { tools: [], modelServerIds: [] } };
    if (kind === "input.blob") return { data: Buffer.from(input.blob!.id).toString("base64") };
    return { result: { content: [{ type: "text", text: "OK" }], isError: false } };
  });
  let callTool!: (requestId: string) => Promise<unknown>;
  let run: NativeRun | undefined;
  try {
    run = await NativeRun.create({ root, runId: "hosted-run", nativeSessionId: "source-alias", start: "create", store, slots: new HostedAgentSessionSlots(),
      source: { authorityId: "owner", deviceId: "source", sessionId: "task", targetId: "workspace", generation: 1 },
      trust: "owner", backendId: "native", providerId: "provider", modelId: "model", modelIds: ["model"], permissionMode: "ask", fastMode: false,
      workspace: { platform: process.platform as "win32" | "darwin" | "linux", shell: "bash", isGitRepository: false, mcpEnabled: true },
      artifactCapacityBytes: 1024, assertCurrent: () => {}, assertModelAllowed: () => {}, createAdapter: ({ readBlob, sourceMcp, nativeOwner, signal }) => {
        const lease = sourceMcp!.claude().open({ ...nativeOwner, signal });
        callTool = requestId => lease.call({ requestId, serverId: "notes", toolName: "lookup", arguments: {}, signal });
        return { id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
          createSession: async () => binding,
          send: async (input, context) => {
            contexts.set(context.operationId!, context);
            if (input.disposition === "prompt") {
              markOriginalEntered();
              await originalCanRead;
            }
            read.set(context.operationId!, Buffer.from(await readBlob(input.images[0]!.blob)).toString());
          }, dispose: async () => { lease.release(); }
        } satisfies Partial<BackendAdapter> as unknown as BackendAdapter;
      } });
    const send = (id: string, disposition: "prompt" | "follow_up") => run!.call(id, { kind: "send", durableFence: false,
      input: { text: id, images: [{ blob: { id, sha256: createHash("sha256").update(id).digest("hex"), byteLength: Buffer.byteLength(id), mimeType: "image/png" } }],
        files: [], mentions: [], disposition } });
    const original = send("original-image", "prompt");
    await Promise.race([enteredOriginal, original]);
    await send("queued-image", "follow_up");
    await callTool("original-tool");
    finishOriginal();
    await original;
    await contexts.get("original-image")!.emit({ type: "done", outcome: "completed" });
    await contexts.get("queued-image")!.emit({ type: "run_state", state: "running" });
    await callTool("follow-up-tool");
    expect(read).toEqual(new Map([["queued-image", "queued-image"], ["original-image", "original-image"]]));
    expect(bridgeRequests.filter(request => request.kind !== "catalog")).toEqual([
      { kind: "input.blob", operationId: "queued-image", blob: "queued-image" },
      { kind: "call", operationId: "original-image" },
      { kind: "input.blob", operationId: "original-image", blob: "original-image" },
      { kind: "call", operationId: "queued-image" }
    ]);
  } finally {
    finishOriginal();
    await run?.close(); run?.disposeExchange(); exchangeTool.mockRestore(); database.close();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});

it("keeps effect receipts available across repeated fresh hosted state reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-observation-")), database = new OperationalStore(":memory:");
  const store = new HostedAgentStore(database);
  const binding = { opaqueRef: "native-observation", nativeSessionId: "native-observation", generation: 1 };
  const inspectSession = vi.fn(async () => ({ binding, streaming: false, compacting: false, pendingMessages: 0,
    fastMode: false, permissionMode: "ask" as const }));
  const abort = vi.fn(async () => {});
  const adapter = { id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
    createSession: async () => binding, inspectSession, abort, dispose: async () => {} } satisfies Partial<BackendAdapter>;
  let run: NativeRun | undefined;
  try {
    run = await NativeRun.create({ root, runId: "observation-host", nativeSessionId: "observation-alias", start: "create", store,
      slots: new HostedAgentSessionSlots(), source: { authorityId: "owner", deviceId: "source", sessionId: "task", targetId: "workspace", generation: 1 },
      trust: "owner", backendId: "native", providerId: "provider", modelId: "model", modelIds: ["model"], permissionMode: "ask", fastMode: false,
      workspace: { platform: process.platform as "win32" | "darwin" | "linux", shell: "native", isGitRepository: false }, artifactCapacityBytes: 1024,
      assertCurrent: () => {}, assertModelAllowed: () => {}, createAdapter: () => adapter as unknown as BackendAdapter });
    inspectSession.mockClear();
    await expect(run.call("original-abort", { kind: "abort" })).resolves.toBeNull();
    for (let index = 0; index < 300; index++) await run.call(`observe-${index}`, { kind: "state" });
    await expect(run.call("original-abort", { kind: "abort" })).resolves.toBeNull();
    expect(abort).toHaveBeenCalledOnce();
    expect(() => run!.call("original-abort", { kind: "state" })).toThrow(/identity conflicts/u);
    await expect(run.call("observe-0", { kind: "state" })).resolves.toMatchObject({ binding });
    expect(inspectSession).toHaveBeenCalledTimes(301);
    expect(store.call(run.id, "observe-0")).toBeUndefined();
    await expect(run.call("new-abort", { kind: "abort" })).resolves.toBeNull();
    expect(abort).toHaveBeenCalledTimes(2);
  } finally {
    await run?.close(); run?.disposeExchange(); database.close();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});

it("protects background work from idle release and retries only the approved native close when its outcome is uncertain", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-idle-")), database = new OperationalStore(":memory:"), store = new HostedAgentStore(database);
  let now = 0, context!: AdapterContext, disposals = 0; const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const slots = new HostedAgentSessionSlots(), binding = { opaqueRef: "native-history", nativeSessionId: "history", generation: 1 };
  const adapter = { id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
    createSession: async (_input, input) => { context = input; return binding; },
    inspectSession: async () => ({ binding, streaming: false, compacting: false, pendingMessages: 0, fastMode: false, permissionMode: "ask" }),
    getNativeHistoryProjection: async () => ({ events: [] }),
    dispose: async () => { if (++disposals === 1) throw new Error("Native closure is uncertain."); }
  } satisfies Partial<BackendAdapter>;
  let run: NativeRun | undefined;
  try {
    run = await NativeRun.create({ root, runId: "idle-run", nativeSessionId: "retained", start: "create", store, slots,
      source: { authorityId: "owner", deviceId: "source", sessionId: "task", targetId: "workspace", generation: 1 },
      trust: "owner", backendId: "native", providerId: "provider", modelId: "model", modelIds: ["model"], permissionMode: "ask", fastMode: false,
      workspace: { platform: process.platform as "win32" | "darwin" | "linux", shell: "bash", isGitRepository: false }, artifactCapacityBytes: 1024,
      assertCurrent: () => {}, assertModelAllowed: () => {}, createAdapter: () => adapter as unknown as BackendAdapter });
    await context.emit({ type: "background_task", taskId: "background", title: "Active background work", state: "running" });
    now = 120_000; expect(await run.call("busy-idle", { kind: "idle_release", idleMinutes: 1 })).toBe(false); expect(disposals).toBe(0);
    await context.emit({ type: "background_task", taskId: "background", title: "Finished background work", state: "completed" });
    expect(await run.call("recent-idle", { kind: "idle_release", idleMinutes: 1 })).toBe(false);
    now = 240_000; await expect(run.call("release-idle", { kind: "idle_release", idleMinutes: 1 })).rejects.toThrow("uncertain");
    expect(slots.summary().total).toBe(1);
    expect(await run.call("recover-idle", { kind: "idle_release_status", releaseCallId: "release-idle" })).toBe("released");
    expect(disposals).toBe(2); expect(slots.summary().total).toBe(0); expect(store.find(run.id)?.state).toBe("closed");
    expect(() => run!.call("new-input", { kind: "abort" })).toThrow();
  } finally {
    await run?.close(); run?.disposeExchange(); database.close(); clock.mockRestore();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});

function fixture(options: { readonly beforeAuthorize?: () => Promise<void>; readonly beforeClose?: () => Promise<void> } = {}) {
  let now = 1, enabled = true, connected = true;
  const slots = new HostedAgentSessionSlots(), exchanges = new Map<string, HostedAgentExchange>();
  const database = new OperationalStore(":memory:"); databases.push(database);
  const principal: HostedAgentPrincipal = { id: "connection:source", deviceId: "source-device", trust: "guest",
    assertCurrent: () => { if (!connected) throw new Error("private-auth-grant"); } };
  const createRun = vi.fn(async input => {
    input.assertCurrent(); const slot = input.slots.reserve(input.source.deviceId);
    const exchange = new HostedAgentExchange({ assertCurrent: input.assertCurrent, onOverflow: () => {} }); exchanges.set(input.runId, exchange);
    let closing: Promise<void> | undefined;
    return { id: input.runId, ready: true, checkAuthority: input.assertCurrent, workspaceRoot: join(tmpdir(), "joko-hosted-test", input.runId), exchange,
      close: () => closing ??= (async () => { exchange.finish(); await options.beforeClose?.(); slot.release(); })(),
      disposeExchange: () => exchange.close() } as unknown as HostedAgentRun;
  });
  const authorize = vi.fn(async () => {
    await options.beforeAuthorize?.();
    return { root: tmpdir(), store: new HostedAgentStore(database), artifactCapacityBytes: 1024, slots, modelIds: ["model"],
      assertCurrent: () => { if (!enabled) throw new Error("private-provider-policy"); }, assertModelAllowed: () => {},
      createAdapter: () => { throw new Error("Native creation is controlled by this service-owner fixture."); } };
  });
  const host = new HostedAgentHost({ now: () => now, authorize, createRun });
  const input: HostedAgentOpen = { runId: "first", nativeSessionId: "native-first", start: "create", sessionId: "task", targetId: "workspace", generation: 1, backendId: "native",
    providerId: "provider", modelId: "model", permissionMode: "ask", fastMode: false,
    workspace: { platform: "win32", shell: "bash", isGitRepository: false } };
  return { host, slots, input, principal, createRun, authorize, exchanges, setNow: (value: number) => { now = value; },
    disable: () => { enabled = false; }, disconnect: () => { connected = false; } };
}

it("keeps the original paired account observation out of guest, application and delegated group authority", async () => {
  const readEngineAccount = vi.fn(async () => ({ number: 2, disabled: true, blocked: false, available: true }));
  const authorize = vi.fn(() => { throw Error("A status read must not open a native task."); });
  const host = new HostedAgentHost({ readEngineAccount, authorize });
  const principal = { id: "original", deviceId: "original-device", trust: "owner" as const, assertCurrent() {} };
  const command = { kind: "engine_account_state" as const, backendId: "plugin", providerId: "plugin", modelId: "alpha",
    sessionId: "original-task", targetId: "original-project", nativeSessionId: "original-native" };
  try {
    for (const extra of [{ trust: "guest" as const }, { localApplication: true as const }, { providerGrant: {
      backendId: "plugin", providerId: "plugin", modelIds: ["alpha"], groupMember: true as const, assertCurrent() {} } }]) {
      await expect(host.call({ ...principal, ...extra }, "observation", "read", command)).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    }
    expect(readEngineAccount).not.toHaveBeenCalled();
    expect(await host.call(principal, "observation", "read", command)).toEqual({ number: 2, disabled: true, blocked: false, available: true });
    expect(readEngineAccount).toHaveBeenCalledTimes(1); expect(authorize).not.toHaveBeenCalled();
  } finally { await host.dispose(); }
});

it("reserves one open across async authorization and rejects conflicting identities without starting another native process", async () => {
  let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve; });
  const f = fixture({ beforeAuthorize: () => wait });
  try {
    const first = f.host.open(f.principal, f.input); expect(f.host.open(f.principal, f.input)).toBe(first);
    expect(() => f.host.open(f.principal, { ...f.input, modelId: "other" })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    expect(() => f.host.open({ ...f.principal, trust: "owner" }, f.input)).toThrow(expect.objectContaining({ code: "ACCESS_DENIED" }));
    release(); await first; expect(f.authorize).toHaveBeenCalledTimes(1); expect(f.createRun).toHaveBeenCalledTimes(1);
    await expect(f.host.poll({ ...f.principal, deviceId: "other-device" }, [{ runId: "first", after: 0 }], new AbortController().signal, 0))
      .rejects.toMatchObject({ code: "ACCESS_DENIED" });
    expect(f.slots.usage("source-device").device).toBe(1);
  } finally { release(); await f.host.dispose(); }
});

it("rechecks a previously denied open after its original grant becomes available", async () => {
  const f = fixture();
  const principal: HostedAgentPrincipal = { ...f.principal, trust: "owner", pairedControllerNodeId: "source-server" };
  f.authorize.mockRejectedValueOnce(new Error("Provider access is unavailable"));
  try {
    const first = f.host.open(principal, f.input);
    expect(f.host.open(principal, f.input)).toBe(first);
    await expect(first).rejects.toThrow("Provider access is unavailable");
    expect(f.createRun).not.toHaveBeenCalled();
    await expect(f.host.close(principal, f.input.runId)).resolves.toBeUndefined();
    await expect(f.host.close({ ...principal, deviceId: "other-device" }, f.input.runId)).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(f.host.close(f.principal, f.input.runId)).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(f.host.close(principal, "unseen")).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(f.host.call(principal, f.input.runId, "read-close", { kind: "close_status" })).resolves.toBe(false);
    const admitted = await f.host.begin(principal, f.input);
    expect(admitted.id).toBe(f.input.runId);
    expect(f.authorize).toHaveBeenCalledTimes(2);
    expect(f.createRun).toHaveBeenCalledOnce();
    expect(f.slots.summary().total).toBe(1);
    await f.host.close(principal, f.input.runId);
    expect(f.slots.summary().total).toBe(0);
    await expect(f.host.call(principal, f.input.runId, "read-close", { kind: "close_status" })).resolves.toBe(true);
  } finally { await f.host.dispose(); }
});

it("retains each principal's inference receipts and releases them at expiry", async () => {
  let now = 1;
  const infer = vi.fn(async () => "reply");
  const host = new HostedAgentHost({ now: () => now, infer, authorize: () => { throw new Error("No native session requested"); } });
  const guest: HostedAgentPrincipal = { id: "guest", deviceId: "guest-device", trust: "guest", assertCurrent: () => {} };
  const owner: HostedAgentPrincipal = { id: "owner", deviceId: "owner-device", trust: "owner", assertCurrent: () => {} };
  const request = { backendId: "native", backendInstanceGeneration: 1, providerId: "provider", modelId: "model",
    system: "", user: "Summarize this task", timeoutMs: 1_000 };
  const read = (principal: HostedAgentPrincipal, requestId: string) =>
    host.infer(principal, { ...request, requestId }, new AbortController().signal);
  try {
    for (let i = 0; i < 16; i++) await expect(read(guest, String(i))).resolves.toBe("reply");
    await expect(read(guest, "next")).rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
    await expect(read(guest, "0")).resolves.toBe("reply");
    await expect(read(owner, "0")).resolves.toBe("reply");
    expect(infer).toHaveBeenCalledTimes(17);
    now += 180_000;
    await host.sweep();
    await expect(read(guest, "next")).resolves.toBe("reply");
    await expect(read(owner, "0")).resolves.toBe("reply");
    expect(infer).toHaveBeenCalledTimes(19);
  } finally { await host.dispose(); }
});

it("carries native admission rejection through the generated service while keeping payload failures outside that retry authority", async () => {
  const f = fixture(), occupied = Array.from({ length: 16 }, () => f.slots.reserve(f.principal.deviceId));
  const generated = createClient(contract.HostedAgentService, createRouterTransport(router => router.service(contract.HostedAgentService,
    createHostedAgentConnectService({ host: f.host, authenticate: () => f.principal }))));
  const client = new HostedAgentConnectClient(generated, f.principal.assertCurrent);
  try {
    const response = await generated.openHostedAgent({ format: 1, openJson: encodeHostedAgentValue(f.input) });
    expect(response.capacityRejection).toBe(contract.HostedAgentCapacityRejection.DEVICE_LIMIT); expect(response.virtualRoot).toBe("");
    await expect(generated.closeHostedAgent({ format: 1, runId: f.input.runId })).resolves.toMatchObject({ format: 1 });
    await expect(client.open({ ...f.input, runId: "another-rejected-open" }, new AbortController().signal)).rejects.toMatchObject({ code: Code.ResourceExhausted });
    expect(f.slots.summary().total).toBe(16); expect(f.exchanges.size).toBe(0);
    occupied.pop()!.release();
    const admitted = await generated.openHostedAgent({ format: 1, openJson: encodeHostedAgentValue(f.input) });
    expect(admitted.capacityRejection).toBe(contract.HostedAgentCapacityRejection.UNSPECIFIED);
    expect(admitted.virtualRoot).toBeTruthy();
    expect(f.exchanges.size).toBe(1);
    f.setNow(180_002); await f.host.sweep();
    await expect(f.host.close(f.principal, "another-rejected-open")).rejects.toMatchObject({ code: "UNAVAILABLE" });
  } finally { occupied.forEach(slot => slot.release()); await f.host.dispose(); }
});

it("waits out a real remote wake only for interrupted reads and preserves the exact cursor", async () => {
  let held = true;
  const poll = vi.fn(async (_cursors: readonly unknown[]) => [{ runId: "source", cursor: 9, frames: [], finished: true }]);
  const reply = vi.fn(async () => {});
  const poller = new HostedAgentPoller({ poll, reply, readArtifact: async () => ({ data: "" }) },
    () => ({ hostGeneration: 1n, suspendedAt: 1_000, remoteHeld: held, networkReady: false }));
  const port = poller.attach("source", () => true);
  try {
    poll.mockRejectedValueOnce(new ConnectError("asleep", Code.Unavailable));
    const reading = port.poll(9, new AbortController().signal);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(poll).toHaveBeenCalledTimes(1);
    held = false;
    await expect(reading).resolves.toMatchObject({ cursor: 9, finished: true });
    expect(poll.mock.calls.map(call => call[0])).toEqual(Array(2).fill([{ runId: "source", after: 9, holdsNative: true }]));
    held = true;
    poll.mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));
    await expect(port.poll(9, new AbortController().signal)).rejects.toThrow("unavailable");
    poll.mockRejectedValueOnce(new ConnectError("timeout", Code.DeadlineExceeded));
    const abort = new AbortController();
    const cancelled = port.poll(9, abort.signal);
    await new Promise(resolve => setTimeout(resolve, 20));
    abort.abort();
    await expect(cancelled).rejects.toThrow("cancelled");
    expect(reply).not.toHaveBeenCalled();
    expect(poll).toHaveBeenCalledTimes(4);
  } finally { port.detach(); await poller.close(); }
});

it("multiplexes two task cursors over one pending poll and cancels only the departing task", async () => {
  const f = fixture(), signal = new AbortController().signal;
  await f.host.open(f.principal, f.input); await f.host.open(f.principal, { ...f.input, runId: "second", nativeSessionId: "native-second" });
  let active = 0, maximum = 0;
  const held: boolean[] = [];
  const poller = new HostedAgentPoller({ poll: async (cursors, pollSignal) => {
    const second = cursors.find(cursor => cursor.runId === "second"); if (second) held.push(second.holdsNative === true);
    maximum = Math.max(maximum, ++active); try { return await f.host.poll(f.principal, cursors, pollSignal); } finally { active--; }
  }, reply: async () => {}, readArtifact: async () => ({ data: "" }) });
  let sourceBusy = true;
  const first = poller.attach("first"), second = poller.attach("second", () => sourceBusy), leaving = new AbortController();
  try {
    const a = first.poll(0, leaving.signal); void a.catch(() => {}); const b = second.poll(0, signal);
    await vi.waitFor(() => expect(active).toBe(1)); leaving.abort(); await expect(a).rejects.toThrow("cancelled");
    f.exchanges.get("second")!.emit({ type: "status", key: "native", text: "second task output" });
    expect((await b).frames[0]?.payload).toMatchObject({ kind: "event", event: { text: "second task output" } });
    expect(held).toContain(true); sourceBusy = false;
    expect(maximum).toBe(1);
    expect((await f.host.poll(f.principal, [{ runId: "second", after: 0 }], signal, 0))[0]?.frames).toHaveLength(1);
    const acknowledged = second.poll(1, signal); void acknowledged.catch(() => {});
    await vi.waitFor(async () => { await expect(f.exchanges.get("second")!.poll(0, signal, 0)).rejects.toMatchObject({ code: "INVALID_CURSOR" }); });
    expect(held.at(-1)).toBe(false);
    second.detach(); await expect(acknowledged).rejects.toThrow("detached");
  } finally { first.detach(); second.detach(); await poller.close(); await f.host.dispose(); }
});

it("expires a disconnected controller, retains closing output, and holds its quota until native cleanup confirms closure", async () => {
  let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve; });
  const f = fixture({ beforeClose: () => wait }); await f.host.open(f.principal, f.input);
  try {
    f.setNow(180_001); const sweeping = f.host.sweep();
    await vi.waitFor(() => expect(f.exchanges.get("first")!.poll(0, new AbortController().signal, 0)).resolves.toMatchObject({ finished: true }));
    expect(f.slots.usage("source-device").device).toBe(1); release(); await sweeping;
    expect(f.slots.usage("source-device").device).toBe(0);
    f.setNow(240_001); await f.host.sweep();
    expect(() => f.host.open(f.principal, f.input)).toThrow(expect.objectContaining({ code: "UNAVAILABLE" }));
    expect(f.createRun).toHaveBeenCalledTimes(1);
  } finally { release(); await f.host.dispose(); }
});

it("confirms only the original paired native run after its retiring route finishes cleanup", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture({ beforeClose: () => gate });
  const original: HostedAgentPrincipal = { ...f.principal, trust: "owner", pairedControllerNodeId: "source-server" };
  const restored = { ...original, assertCurrent: () => {} };
  const receipt = (principal: HostedAgentPrincipal, id = f.input.runId) => f.host.call(principal, id, "read-close", { kind: "close_status" });
  try {
    await f.host.open(original, f.input);
    expect(await receipt(restored)).toBe(false);
    const retirement = f.host.closePrincipal(original);
    f.disconnect();
    expect(await receipt(restored)).toBe(false);
    release();
    await retirement;
    expect(await receipt(restored)).toBe(true);
    await expect(receipt(original)).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(receipt({ ...restored, deviceId: "other-device" })).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(receipt({ ...restored, trust: "guest" })).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    expect(await receipt(restored, "other-run")).toBe(false);
    f.setNow(60_002); await f.host.sweep();
    expect(await receipt(restored)).toBe(true);
    f.setNow(240_002); await f.host.sweep();
    expect(await receipt(restored)).toBe(false);
    expect(f.createRun).toHaveBeenCalledOnce();
  } finally { release(); await f.host.dispose(); }
});

it("closes native ownership when Provider permission is revoked even with an otherwise current device connection", async () => {
  const f = fixture(); await f.host.open(f.principal, f.input);
  try { f.disable(); await f.host.sweep(); expect(f.slots.usage("source-device").device).toBe(0); }
  finally { await f.host.dispose(); }
});

it.each(["sweep", "concurrent close"] as const)("keeps an uncertain startup's native owner and quota through %s", async cleanup => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-cleanup-owner-")), database = new OperationalStore(":memory:");
  const slots = new HostedAgentSessionSlots(); let disposalAttempts = 0;
  const adapter = { id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
    createSession: async () => { throw new Error("native startup failed"); },
    dispose: async () => { if (++disposalAttempts === 1) throw new Error("native process closure is uncertain"); } } as unknown as BackendAdapter;
  const principal: HostedAgentPrincipal = { id: "cleanup-owner", deviceId: "cleanup-device", trust: "guest", assertCurrent: () => {} };
  const input: HostedAgentOpen = { runId: "opening", nativeSessionId: "retained", start: "create", sessionId: "task", targetId: "workspace", generation: 1,
    backendId: "native", providerId: "provider", modelId: "model", permissionMode: "ask", fastMode: false,
    workspace: { platform: "win32", shell: "bash", isGitRepository: false } };
  const host = new HostedAgentHost({ authorize: () => ({ root, store: new HostedAgentStore(database), slots, modelIds: ["model"], artifactCapacityBytes: 1024,
    assertCurrent: () => {}, assertModelAllowed: () => {}, createAdapter: () => adapter }) });
  try {
    const opening = host.open(principal, input);
    const closing = cleanup === "concurrent close" ? host.close(principal, input.runId) : undefined;
    expect(() => host.open(principal, { ...input, runId: "overlapping" })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    await expect(opening).rejects.toThrow("cleanup could not be confirmed");
    if (closing) await closing;
    else {
      expect(slots.usage(principal.deviceId).device).toBe(1);
      expect(() => host.open(principal, { ...input, runId: "overlapping" })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
      await host.sweep();
    }
    expect(disposalAttempts).toBe(2); expect(slots.usage(principal.deviceId).device).toBe(0);
    await expect(host.open(principal, { ...input, runId: "uncertain-native-resume", start: "resume" })).rejects.toThrow("cannot");
    expect(disposalAttempts).toBe(2);
  } finally {
    await host.dispose(); database.close();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});

it("accepts only current native commands and source data without inbound trust, callbacks, private grants or unsupported child controls", () => {
  const f = fixture(); void f.host.dispose();
  expect(decodeHostedAgentOpen(encodeHostedAgentValue(f.input))).toEqual(f.input);
  for (const workingContextTokens of [0, 999, 1_000.1, 100_000_001, "1000"]) {
    expect(() => decodeHostedAgentOpen(encodeHostedAgentValue({ ...f.input, workingContextTokens }))).toThrow("invalid");
    expect(() => decodeHostedAgentCall(encodeHostedAgentValue({ kind: "refresh_working_context",
      providerId: "provider", modelId: "model", workingContextTokens }))).toThrow("invalid");
  }
  for (const field of ["trust", "deviceId", "assertCurrent", "createAdapter", "modelIds"]) {
    expect(() => decodeHostedAgentOpen(encodeHostedAgentValue({ ...f.input, [field]: "inbound-authority" }))).toThrow("invalid");
  }
  const command = { kind: "send", durableFence: true, input: { text: "a😀", images: [], files: [], mentions: [], disposition: "prompt",
    pastedTextRanges: [{ start: 1, end: 3, display: "paste" }] } };
  expect(decodeHostedAgentCall(encodeHostedAgentValue(command))).toEqual(command);
  expect(() => decodeHostedAgentCall(encodeHostedAgentValue({ ...command, input: { ...command.input, sessionReferenceSnapshots: [] } }))).toThrow("invalid");
  expect(() => decodeHostedAgentCall(encodeHostedAgentValue({ ...command, input: { ...command.input, pastedTextRanges: [{ start: 1, end: 2, display: "split" }] } }))).toThrow("invalid");
  expect(() => decodeHostedAgentCall(encodeHostedAgentValue({ kind: "control_subagent", input: { runId: "child", action: "remove" } }))).toThrow("invalid");
  expect(() => decodeHostedAgentCall(encodeHostedAgentValue({ kind: "shell", input: { command: "pwd", excludeFromContext: true, env: { TOKEN: "inbound" } } }))).toThrow("invalid");
});

it("persists an SDK binding change before publishing it and resumes that context after closing its native process", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-binding-switch-")), database = new OperationalStore(":memory:"), store = new HostedAgentStore(database);
  const first = { opaqueRef: "native-reference-first", nativeSessionId: "native-first", generation: 1 }, next = { ...first, opaqueRef: "native-reference-next", nativeSessionId: "native-next" };
  let resumed: unknown;
  const state = (binding: NativeSessionBinding) => ({ binding, streaming: false, compacting: false, pendingMessages: 0,
    providerId: "provider", modelId: "model", fastMode: false, permissionMode: "ask" as const });
  const adapter = () => ({ id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
    createSession: async (_input, context) => { await context.emit({ type: "native_session_changed", opaqueRef: first.opaqueRef, nativeSessionId: first.nativeSessionId }); return first; },
    setName: async (_name, context) => { await context.emit({ type: "native_session_changed", opaqueRef: next.opaqueRef, nativeSessionId: next.nativeSessionId }); },
    inspectSession: async binding => state(binding), resumeSession: async binding => { resumed = binding; return state(binding); }, dispose: async () => {}
  }) satisfies Partial<BackendAdapter>;
  const options = { root, runId: "first-run", nativeSessionId: "stable-native", start: "create" as const, store, slots: new HostedAgentSessionSlots(),
    source: { authorityId: "owning-controller", deviceId: "source", sessionId: "task", targetId: "workspace", generation: 1 },
    trust: "owner" as const, backendId: "native", providerId: "provider", modelId: "model", modelIds: ["model"], permissionMode: "ask" as const, fastMode: false,
    workspace: { platform: process.platform as "win32" | "darwin" | "linux", shell: "bash", isGitRepository: false }, artifactCapacityBytes: 1024,
    assertCurrent: () => {}, assertModelAllowed: () => {}, createAdapter: () => adapter() as unknown as BackendAdapter };
  let run: NativeRun | undefined, restored: NativeRun | undefined;
  try {
    run = await NativeRun.create(options);
    let publishedBinding: unknown; const detach = run.exchange.onOutput(() => { publishedBinding = store.find(run!.id)?.binding; });
    await run.call("native-switch", { kind: "set_name", name: "controlled native switch" }); detach();
    expect(publishedBinding).toEqual(next); expect((await run.call("observe-switch", { kind: "state" }) as { binding: unknown }).binding).toEqual(next);
    await run.close();
    restored = await NativeRun.create({ ...options, runId: "resumed-run", start: "resume" });
    const marker = join(restored.workspaceRoot, "current-lease.txt");
    await writeFile(marker, "resumed");
    await run.purge();
    expect(store.find(restored.id)?.state).toBe("ready"); expect(await readFile(marker, "utf8")).toBe("resumed");
    expect(resumed).toEqual(next); expect((await restored.call("observe-resumed", { kind: "state" }) as { binding: unknown }).binding).toEqual(next);
    await restored.purge();
    expect(store.find(restored.id)).toBeUndefined(); await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await restored?.close(); restored?.disposeExchange(); await run?.close(); run?.disposeExchange(); database.close();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});

it("reserves one original child registration before its tool owner arrives and grants no effects to either reserved runner", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-child-registration-")), database = new OperationalStore(":memory:"), store = new HostedAgentStore(database);
  let context!: AdapterContext;
  const binding = { opaqueRef: "controlled-native", nativeSessionId: "controlled-native", generation: 1 };
  const adapter = { id: "pi", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
    createSession: async (_input, current) => { context = current; return binding; },
    send: async (_input, current) => { context = current; }, dispose: async () => {} } satisfies Partial<BackendAdapter>;
  let run: NativeRun | undefined;
  try {
    run = await NativeRun.create({ root, runId: "registered-source", nativeSessionId: "stable-source", start: "create", store, slots: new HostedAgentSessionSlots(),
      source: { authorityId: "controller", deviceId: "source", sessionId: "task", targetId: "workspace", generation: 1 },
      trust: "owner", backendId: "pi", providerId: "provider", modelId: "model", modelIds: ["model"], permissionMode: "ask", fastMode: false,
      workspace: { platform: process.platform as "win32" | "darwin" | "linux", shell: "bash", isGitRepository: false, subagentsEnabled: true },
      artifactCapacityBytes: 1024, assertCurrent: () => {}, assertModelAllowed: () => {}, createAdapter: () => adapter as unknown as BackendAdapter });
    await run.call("original-parent", { kind: "send", durableFence: false, input: { text: "Register the exact child", images: [], files: [], mentions: [], disposition: "prompt" } });
    const original = context, taskId = "native-parent-tool:step-1";
    const reserved = async (): Promise<PiHostedBackgroundScope> => {
      const scope = { taskId, runId: randomUUID(), launchToken: randomUUID(), runnerInstanceId: randomUUID(), nativeSessionId: randomUUID() };
      const directory = join(managedSubagentRunRoot(join(root, run!.id, "native")), managedSubagentSessionKey(context.sessionId), scope.runId);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const runnerScript = join(directory, "joko-managed-subagent-runner.cjs"), transcriptPath = join(directory, "transcript.jsonl"), script = "// controlled runner\n";
      const identity = { format: 1, runId: scope.runId, launchToken: scope.launchToken, runnerInstanceId: scope.runnerInstanceId,
        productSessionId: context.sessionId, taskId, runnerScript, runnerScriptSha256: createHash("sha256").update(script).digest("hex") };
      await Promise.all([writeFile(runnerScript, script), writeFile(transcriptPath, ""),
        writeFile(join(directory, "config.json"), JSON.stringify({ ...identity, productGeneration: 1, nativeSessionId: scope.nativeSessionId,
          parentTaskId: "native-parent-tool", title: "Controlled child", background: true, transcriptPath })),
        writeFile(join(directory, "owner.json"), JSON.stringify({ ...identity, state: "reserved", runnerPid: 0 })),
        writeFile(join(directory, "status.json"), JSON.stringify({ ...identity, state: "queued", runnerPid: 0, nativeSessionId: scope.nativeSessionId,
          transcriptPath, createdAt: Date.now(), heartbeatAt: Date.now() }))]);
      return scope;
    };
    const scopes = await Promise.all([reserved(), reserved()]);
    const post = async (scope: PiHostedBackgroundScope, register: boolean, occurrence?: string, scoped = true) => {
      const callId = occurrence ?? (register ? "background-" + scope.runId : "tool-" + randomUUID());
      const channel = context.hostedExecution!.channel;
      const response = await fetch(channel.endpoint + "/execute", { method: "POST", signal: AbortSignal.timeout(10_000),
        headers: { authorization: "Bearer " + channel.bearer, "content-type": "application/json" },
        body: JSON.stringify({ format: 1, callId, requestId: callId + ":1", origin: "agent", operation: register ? "background.register" : "tool.begin",
          payload: register ? scope : { name: "read", input: { path: "proof.txt" } }, ...(register || !scoped ? {} : { backgroundScope: scope }) }) });
      return await response.json() as { ok: boolean; error?: { code: string } };
    };
    const registering = scopes.map(scope => post(scope, true));
    for (const pending of registering) void pending.catch(() => {});
    const blocked = await Promise.race(registering);
    expect(blocked).toMatchObject({ ok: false, error: { code: "EXECUTOR_FAILED" } });
    // Only the first registration is waiting for this exact native tool event.
    await original.emit({ type: "tool_start", callId: "native-parent-tool", name: "subagent", input: "{}" });
    await original.emit({ type: "done", outcome: "completed" });
    await run.call("later-input", { kind: "send", durableFence: false, input: { text: "Another foreground input", images: [], files: [], mentions: [], disposition: "prompt" } });
    let registration: Extract<import("./hosted-agent-exchange.js").HostedAgentFrame["payload"], { kind: "request" }> | undefined;
    await vi.waitFor(async () => {
      const frames = (await run!.exchange.poll(0, new AbortController().signal, 0)).frames.filter(frame => frame.payload.kind === "request");
      expect(frames).toHaveLength(1);
      const payload = frames[0]!.payload;
      if (payload.kind === "request") registration = payload;
    });
    expect(registration!.operationId).toBe("original-parent");
    run.exchange.reply(registration!.id, { ok: true, value: { registered: true } });
    expect((await Promise.all(registering)).map(reply => reply.ok).sort()).toEqual([false, true]);
    for (const scope of scopes) expect((await post(scope, false)).ok).toBe(false);
    const registeredScopeId = registration!.request.kind === "tool" ? (registration!.request.input as { scopeId: string }).scopeId : undefined;
    const scope = scopes.find(candidate => candidate.runId === registeredScopeId)!;
    const directory = join(managedSubagentRunRoot(join(root, run.id, "native")), managedSubagentSessionKey(context.sessionId), scope.runId);
    const status = JSON.parse(await readFile(join(directory, "status.json"), "utf8"));
    const owner = JSON.parse(await readFile(join(directory, "owner.json"), "utf8"));
    await Promise.all([writeFile(join(directory, "owner.json"), JSON.stringify({ ...owner, state: "running", runnerPid: process.pid })),
      writeFile(join(directory, "status.json"), JSON.stringify({ ...status, state: "running", runnerPid: process.pid })),
      writeFile(join(directory, "runner.claim.json"), JSON.stringify({ format: 1, runId: scope.runId, launchToken: scope.launchToken,
        runnerPid: process.pid, runnerInstanceId: scope.runnerInstanceId, runnerScriptSha256: owner.runnerScriptSha256 }))]);
    let replied = 1;
    const confirmTool = async (expectedOperationId: string) => {
      let request: typeof registration;
      await vi.waitFor(async () => {
        const requests = (await run!.exchange.poll(0, new AbortController().signal, 0)).frames.filter(frame => frame.payload.kind === "request");
        expect(requests).toHaveLength(replied + 1);
        const payload = requests.at(-1)!.payload; if (payload.kind === "request") request = payload;
      });
      expect(request!.operationId).toBe(expectedOperationId);
      run!.exchange.reply(request!.id, { ok: true, value: {} }); replied++;
    };
    const heldCallId = "tool-" + randomUUID(), childBegin = post(scope, false, heldCallId);
    await confirmTool("original-parent"); expect((await childBegin).ok).toBe(true);
    await writeFile(join(directory, "status.json"), JSON.stringify({ ...status, state: "aborted", runnerPid: process.pid, endedAt: Date.now() }));
    await original.emit({ type: "subagent_run", run: { id: taskId, sessionId: original.sessionId, logicalAgentId: taskId,
      identityAliases: [scope.nativeSessionId], providerRunIds: [scope.runId], state: "stopped", title: "Cancelled child",
      startedAt: 1, updatedAt: Date.now(), endedAt: Date.now(), activity: [], capabilities: { viewActivity: true, viewReturnedResult: true,
        viewFullTranscript: true, stop: false, steer: false, followUp: false, resume: true, parentContext: "none" } } });
    expect((await post(scope, false)).ok).toBe(false);
    // Cancellation retired the child occurrence. Its ID is available to an
    // independently owned foreground call, without reviving the old scope.
    const foregroundBegin = post(scope, false, heldCallId, false);
    await confirmTool("later-input"); expect((await foregroundBegin).ok).toBe(true);
  } finally {
    await run?.close(); run?.disposeExchange(); database.close();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});

it.each(["complete", "reserved", "source-retired"] as const)("retains exact native rewind ownership across %s replacement and restart without replaying navigation", async failure => {
  const root = await mkdtemp(join(tmpdir(), "joko-hosted-native-rewind-")), database = new OperationalStore(":memory:"), store = new HostedAgentStore(database);
  const first = { opaqueRef: "native-first", nativeSessionId: "first", generation: 1 }, next = { opaqueRef: "native-next", nativeSessionId: "next", generation: 2 };
  const resumed: NativeSessionBinding[] = [], removed: NativeSessionBinding[] = [];
  let navigations = 0, resumeFailed = false;
  const state = (binding: NativeSessionBinding) => ({ binding, streaming: false, compacting: false, pendingMessages: 0,
    providerId: "provider", modelId: "model", fastMode: false, permissionMode: "ask" as const });
  const adapter = ({ nativeOwner }: Parameters<HostedAgentRunOptions["createAdapter"]>[0]): BackendAdapter => ({ id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
    createSession: async () => first, inspectSession: async binding => state(binding),
    resumeSession: async binding => {
      expect(nativeOwner.generation).toBe(binding.generation);
      resumed.push(binding); if (failure === "source-retired" && !resumeFailed) { resumeFailed = true; throw new Error("Native restore confirmation lost."); } return state(binding);
    },
    send: async (_input, context) => {
      expect(nativeOwner.generation).toBe(context.generation);
      await context.emit({ type: "done", outcome: "completed" });
    },
    navigateTree: async (_target, _summarize, _context, _instructions, navigation) => {
      navigations++; navigation.recordBinding(next); if (failure === "reserved") throw new Error("Native rewind confirmation lost.");
      return { kind: "replacement", binding: next, nativeHistory: { events: [], activeLineage: [] } };
    }, closeSession: async () => {}, deleteSession: async binding => { removed.push(binding); },
    getNativeHistoryProjection: async () => ({ events: [], activeLineage: [] }), dispose: async () => {}
  } satisfies Partial<BackendAdapter>) as unknown as BackendAdapter;
  const options = { root, runId: "first-run", nativeSessionId: "stable-actor", start: "create" as const, store, slots: new HostedAgentSessionSlots(),
    source: { authorityId: "controller", deviceId: "source", sessionId: "task", targetId: "workspace", generation: 1 },
    trust: "owner" as const, backendId: "native", providerId: "provider", modelId: "model", modelIds: ["model"], permissionMode: "ask" as const, fastMode: false,
    workspace: { platform: process.platform as "win32" | "darwin" | "linux", shell: "bash", isGitRepository: false }, artifactCapacityBytes: 1024,
    assertCurrent: () => {}, assertModelAllowed: () => {}, createAdapter: adapter };
  let run: NativeRun | undefined, restored: NativeRun | undefined;
  try {
    run = await NativeRun.create(options);
    const command = { kind: "navigate" as const, target: { kind: "session_start" as const }, summarize: false };
    if (failure === "complete") {
      await expect(run.call("native-rewind", command)).resolves.toBeNull();
      await expect(run.call("native-rewind", command)).resolves.toBeNull();
      expect(store.find(run.id)?.binding).toEqual(next);
      await expect(run.call("after-replacement", { kind: "send", durableFence: false,
        input: { text: "Continue", images: [], files: [], mentions: [], disposition: "prompt" } })).resolves.toBeNull();
    } else await expect(run.call("native-rewind", command)).rejects.toThrow("confirmation lost");
    await run.close();
    restored = await NativeRun.create({ ...options, runId: "restored-run", start: "resume" });
    const expected = failure === "reserved" ? first : next;
    expect((await restored.call("restored-state", { kind: "state" }) as { binding: unknown }).binding).toEqual(expected);
    expect(resumed.at(-1)).toEqual(expected); expect(navigations).toBe(1);
    expect(removed).toEqual(failure === "reserved" ? [next] : []);
    expect(database.listSettingsByKeyPrefix("service", "native-hosted-navigation.v1", "")).toEqual([]);
  } finally {
    await restored?.close(); restored?.disposeExchange(); await run?.close(); run?.disposeExchange(); database.close();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true });
  }
});
