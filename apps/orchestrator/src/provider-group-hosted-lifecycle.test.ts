import { createHash } from "node:crypto";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import { ProviderOwnerTokenLimits } from "./provider-owner-token-limit.js";
import { HostedAgentService, ProviderSharingOwnerAccountSchema, ProviderGroupService as ProviderGroupRpc } from "@joko/contracts";
import type { NativeSessionState, ProviderModel } from "@joko/core";
import { OperationalStore, ProviderGroupStore, ProviderGroupUsageStore, type ProviderGroupMember } from "@joko/store";
import { afterEach, expect, it, vi } from "vitest";
import { HostedAgentHost, type HostedAgentOpen, type HostedAgentPrincipal, type HostedAgentPollCursor, type HostedAgentPollRun } from "./hosted-agent-host.js";
import type { HostedAgentCall } from "./hosted-agent-run.js";
import type { HostedAgentFrame } from "./hosted-agent-exchange.js";
import { ProviderGroupDirectory, type ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { ProviderGroupHostedEndpoint, type ProviderGroupNativeCapture } from "./provider-group-hosted.js";
import { ProviderGroupLeases } from "./provider-group-leases.js";
import { ProviderGroupQuotaReader, type ProviderGroupQuotaReaderOptions } from "./provider-group-quota.js";
import { ProviderGroupRouter } from "./provider-group-router.js";
import type { ProviderGroupRuntime } from "./provider-group-runtime.js";
import { ProviderGroupService } from "./provider-group-service.js";
import { ProviderGroupUsage } from "./provider-group-usage.js";
import { fromGroupAccountUsage, toGroupAccountUsage } from "./provider-group-wire.js";
import { HostedAgentConnectClient } from "./hosted-agent-connect-client.js";
import { createHostedAgentConnectService, type HostedAgentLifecycleEndpointPort } from "./hosted-agent-connect-service.js";
import { decodeHostedWorkflowProgress } from "./hosted-agent-workflow-wire.js";
import type { HostedWorkflowProgressCommand } from "./hosted-agent-workflow-progress.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fixture(localMember = false, readRemote: ProviderGroupQuotaReaderOptions["readRemote"] = async () => undefined,
  reservePercent?: number, readLocal: ProviderGroupQuotaReaderOptions["readLocal"] = async () => undefined) {
  const store = new OperationalStore(":memory:"), groups = new ProviderGroupStore(store, "local-node"), leases = new ProviderGroupLeases();
  const model: ProviderModel = { providerId: "provider", modelId: "model", displayName: "Model", api: "openai-completions",
    contextWindow: 32768, maxOutputTokens: 4096, supportsImages: false, thinkingLevels: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const sources: ProviderGroupDirectorySource[] = [
    { key: "local", kind: "local", backendId: "anchor", nativeBackendId: "native-local", nativeBackendInstanceGeneration: 1,
      providerId: "provider", nodeId: "local-node", displayName: "This computer", providerName: "Provider", agentKind: "pi", available: true,
      remotelyEnabled: true, models: [model], assertCurrent() {} },
    { key: "remote", kind: "device", controllerDeviceId: "paired-desktop", backendId: "remote", nativeBackendId: "native-remote", nativeBackendInstanceGeneration: 1,
      providerId: "provider", nodeId: "remote-node", displayName: "Other computer", providerName: "Provider", agentKind: "pi", available: true,
      remotelyEnabled: true, models: [model], assertCurrent() {} }
  ];
  const member = (source: ProviderGroupDirectorySource): ProviderGroupMember => ({ key: source.key, kind: source.kind,
    backendId: source.backendId, nativeBackendId: source.nativeBackendId, providerId: source.providerId, nodeId: source.nodeId,
    displayName: source.displayName, capacity: 1, weight: 1, paused: false });
  groups.update({ backendId: "anchor", providerId: "provider" }, { strategy: "ordered", autoSwitch: true,
    members: localMember ? [member(sources[0]!), member(sources[1]!)] : [member(sources[1]!), member(sources[0]!)] }, 0n);
  const staged = vi.spyOn(groups, "stageHostedBinding");
  const quotas = new ProviderGroupQuotaReader({ readLocal, readRemote });
  const directory = new ProviderGroupDirectory({ sources: () => sources, quotas, running: () => 0, ownerGeneration: () => "original-owner" });
  const runtime = { store: groups, directory, leases, router: new ProviderGroupRouter(groups, directory, leases),
    usage: new ProviderGroupUsage(groups, new ProviderGroupUsageStore(store, "local-node")), nodeName: () => "This computer" } as unknown as ProviderGroupRuntime;
  const base: HostedAgentLifecycleEndpointPort = new HostedAgentHost({ authorize: () => { throw new Error("This original route must stay on its selected remote member."); } });
  let live = true, closeUnknown = false, nativeAlive = false, nativeClosures = 0;
  const principal: HostedAgentPrincipal = { id: "approved-guest", deviceId: "source-device", trust: "guest", assertCurrent: () => {
    if (!live) throw new Error("The original authorization was retired.");
  }, providerGrant: { backendId: "anchor", providerId: "provider", modelIds: ["model"], cleanupKey: "a".repeat(64),
    cleanupOwner: { shareId: "group-share", memberId: "original-person", incarnation: 1, cleanupKey: "a".repeat(64) },
    assertCurrent: () => { if (!live) throw new Error("The original authorization was retired."); } } };
  let resolvePollStarted!: () => void;
  const pollStarted = new Promise<void>(resolve => { resolvePollStarted = resolve; });
  let completePoll!: (error?: Error, events?: readonly HostedAgentFrame["payload"][]) => void;
  const opened = vi.fn(async (_input: HostedAgentOpen, _signal: AbortSignal) => { nativeAlive = true; return { virtualRoot: "/native/workspace" }; });
  const close = vi.fn(async (_runId: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (closeUnknown) throw new Error("The original native close is unconfirmed.");
    if (nativeAlive) { nativeAlive = false; nativeClosures++; }
  });
  const nativeState: NativeSessionState = { binding: { opaqueRef: "native-reference", nativeSessionId: "native-task", generation: 1 },
    streaming: false, compacting: false, pendingMessages: 0, providerId: "provider", modelId: "model", fastMode: false, permissionMode: "ask" };
  const workflow = { output: { status: "available", text: "", totalBytes: 321, truncated: false, capturedAtMs: 100,
    workflow: { runId: "original-workflow", status: "done", phases: [], agents: [{ label: "Original worker", state: "done", model: "past-model" }], logs: ["Original durable log"] } }, virtualRoot: "/native/workspace" };
  const called = vi.fn(async (_runId: string, _callId: string, command: HostedAgentCall, _signal: AbortSignal): Promise<unknown> => {
    if (command.kind === "state") return nativeState;
    if (command.kind === "send") return null;
    if (command.kind === "workflow_progress") { expect(_signal.aborted).toBe(false); return workflow; }
    throw new Error("This native fixture permits only the original state and turn calls.");
  });
  const client: ProviderGroupNativeCapture["client"] = { open: opened, call: called,
    poll: vi.fn(async (cursors: readonly HostedAgentPollCursor[], signal: AbortSignal) => new Promise<readonly HostedAgentPollRun[]>((resolve, reject) => {
      const abort = () => { signal.removeEventListener("abort", abort); reject(new Error("The original native poll was cancelled.")); };
      completePoll = (error, events = []) => {
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(cursors.map(cursor => ({ runId: cursor.runId, cursor: cursor.after + events.length + 1, finished: false,
          frames: [...events.map((payload, i) => ({ sequence: cursor.after + i + 1, payload })),
            { sequence: cursor.after + events.length + 1, payload: { kind: "event", event: { type: "done", outcome: "completed" } } }] })));
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      resolvePollStarted();
    })), reply: async () => {}, readArtifact: async () => ({ data: "" }) };
  const localPrincipals: HostedAgentPrincipal[] = [];
  if (localMember) {
    vi.spyOn(base, "begin").mockImplementation(async (current, input) => { localPrincipals.push(current); return { workspaceRoot: (await client.open(input, new AbortController().signal)).virtualRoot }; });
    vi.spyOn(base, "call").mockImplementation(async (current, run, call, command, signal) => { current.assertCurrent(); localPrincipals.push(current); return client.call(run, call, command, signal ?? new AbortController().signal); });
    vi.spyOn(base, "poll").mockImplementation((...args) => client.poll(args[1], args[2]));
    vi.spyOn(base, "closePrincipal").mockImplementation(async () => close("original-run", new AbortController().signal));
  }
  const capture = vi.fn((_member: ProviderGroupMember, _principal: HostedAgentPrincipal, _models: readonly string[], assertCurrent: () => void) => ({ client, assertCurrent, close }));
  const options = { base, runtime, root: "/group-host", capture,
    effectiveReserve: () => reservePercent,
    assertSelection: (current: HostedAgentPrincipal) => current.assertCurrent(),
    captureWorkflowReadAccess: (current: HostedAgentPrincipal) => () => current.assertCurrent() };
  const endpoint = new ProviderGroupHostedEndpoint(options);
  const input: HostedAgentOpen = { runId: "original-run", nativeSessionId: "original-alias", start: "create", sessionId: "source-task", targetId: "source-target",
    generation: 1, backendId: "anchor", providerId: "provider", modelId: "model", permissionMode: "ask", fastMode: false,
    workspace: { platform: "linux", shell: "native", isGitRepository: false } };
  cleanups.push(async () => { closeUnknown = false; await endpoint.dispose(); await base.dispose(); store.close(); });
  const start = async () => {
    await endpoint.begin(principal, input);
    await endpoint.call(principal, input.runId, "original-state", { kind: "state" });
    await pollStarted;
    await endpoint.call(principal, input.runId, "original-send", { kind: "send", durableFence: false,
      input: { text: "One original turn", images: [], files: [], mentions: [], disposition: "prompt" } });
    expect(leases.count(localMember ? "local" : "remote")).toBe(1);
  };
  const command: HostedWorkflowProgressCommand = { kind: "workflow_progress", backendId: input.backendId, providerId: input.providerId,
    sessionId: input.sessionId, targetId: input.targetId, nativeSessionId: input.nativeSessionId, taskId: `claude-task-${"b".repeat(32)}`, maximumBytes: 16_384 };
  return { endpoint, leases, principal, input, opened, called, close, start, groups, sources, usage: runtime.usage.usage, router: runtime.router, capture, command, workflow, localPrincipals, nativeAlive: () => nativeAlive, nativeClosures: () => nativeClosures,
    restart() { const cold = new ProviderGroupHostedEndpoint(options); cleanups.push(() => cold.dispose()); return cold; },
    read(current = principal, target = endpoint, change: Partial<HostedWorkflowProgressCommand> = {}, signal = new AbortController().signal) {
      const connection = new HostedAgentConnectClient(createClient(HostedAgentService, createRouterTransport(router => router.service(HostedAgentService,
        createHostedAgentConnectService({ host: target, authenticate: () => current })))), current.assertCurrent);
      return connection.call("no-active-workflow-run", "original-workflow-read", { ...command, ...change }, signal);
    },
    binding: () => { const original = staged.mock.calls[0]?.[0]; return original === undefined ? undefined : groups.hostedBinding(original.id); },
    revoke: () => { live = false; }, closeUnknown: (value: boolean) => { closeUnknown = value; },
    completePoll: (...args: Parameters<typeof completePoll>) => completePoll(...args) };
}

function application(id: string, assertCurrent = () => {}): HostedAgentPrincipal {
  return { id, deviceId: id, trust: "guest", localApplication: true, localApplicationController: "paired-desktop", assertCurrent };
}
const tools = { policy: "client-only", tools: [] } as const;

const receipt = (operationId: string, inputTokens: number): HostedAgentFrame["payload"] => ({
  kind: "event", operationId, event: { type: "message_complete", role: "assistant", blocks: [],
    usage: { inputTokens, outputTokens: 2, cacheReadTokens: 20, cacheWriteTokens: 1, totalTokens: inputTokens + 23, cost: 0 } },
  metadata: { namespace: "pi", fields: { usageTokensComplete: true }, pi: { rpcEventType: "message_end",
    payload: { case: "messageLifecycle", value: { kind: "message_end", role: "assistant", nativeMessageId: "",
      nativeEntryId: "", parentEntryId: "", contentIndex: 0 } } } }
});

it("clamps the original group's Fast choice at guest open, explicit changes and relay dispatch", async () => {
  const f = fixture();
  const remote = f.sources[1]!, model = { ...remote.models[0]!, supportsFastMode: true, supportsUltrafastMode: true };
  f.sources[1] = { ...remote, models: [model] };
  const key = { backendId: "anchor", providerId: "provider" };
  f.groups.store.upsertBackend({ id: "anchor", adapterKind: "pi", instanceGeneration: 1, displayName: "Anchor", version: "test",
    health: "healthy", installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [model], tools: [], diagnostics: [],
    providers: [{ providerId: "provider", displayName: "Primary", api: model.api, authenticationState: "authenticated", accessKind: "subscription",
      accessProduct: "ChatGPT", loginMethods: [], supportsLogin: false, supportsLogout: false, supportsModelRefresh: false, supportsRefresh: false }] });
  const configure = (allowFast: boolean) => {
    const snapshot = f.groups.snapshot(key);
    f.groups.update(key, { ...snapshot.config!, allowFast }, snapshot.revision);
  };
  const invoke = f.called.getMockImplementation()!;
  f.called.mockImplementation(async (runId, id, command, signal) =>
    command.kind === "set_fast" ? null : invoke(runId, id, command, signal));
  configure(false);
  await f.endpoint.begin(f.principal, { ...f.input, fastMode: "ultrafast" });
  const call = (id: string, command: HostedAgentCall) => f.endpoint.call(f.principal, f.input.runId, id, command);
  await call("ready", { kind: "state" });
  expect(f.opened.mock.calls[0]?.[0]).toMatchObject({ backendId: "native-remote", fastMode: false });
  await call("explicit", { kind: "set_fast", enabled: true });
  expect(f.called.mock.calls.at(-1)?.[2]).toEqual({ kind: "set_fast", enabled: false });
  configure(true);
  const prompt = { kind: "send", durableFence: false, input: { text: "Group message", images: [], files: [], mentions: [], disposition: "prompt" } } as const;
  await call("allowed", prompt);
  await call("allowed", prompt);
  expect(f.called.mock.calls.map(row => row[2]).filter(command => command.kind !== "state")).toEqual([
    { kind: "set_fast", enabled: false }, { kind: "set_fast", enabled: true }, prompt
  ]);
  f.revoke();
  await expect(call("revoked", { kind: "set_fast", enabled: "ultrafast" })).rejects.toThrow();
  expect(f.called.mock.calls.filter(row => row[2].kind === "set_fast")).toHaveLength(2);
});

it("settles the shared selection and the actual group model against one native turn", async () => {
  const f = fixture();
  const remote = f.sources[1]!;
  f.sources[1] = { ...remote, models: [{ ...remote.models[0]!, logicalId: "model", modelId: "native-id" }] };
  const recipient = { shareId: "group-share", memberId: "original-person", generation: 1, name: "Original", avatarUrl: null };
  const principal = { ...f.principal, providerGrant: { ...f.principal.providerGrant!, recipient } };
  await f.endpoint.begin(principal, f.input);
  await f.endpoint.call(principal, f.input.runId, "ready", { kind: "state" });
  expect(f.opened.mock.calls[0]?.[0]).toMatchObject({ modelId: "native-id" });
  await f.endpoint.call(principal, f.input.runId, "allowed", { kind: "send", durableFence: false,
    input: { text: "Group message", images: [], files: [], mentions: [], disposition: "prompt" } });
  f.completePoll(undefined, [receipt("allowed", 7), receipt("old-call", 900),
    { kind: "event", operationId: "old-call", event: { type: "done", outcome: "completed" } }, receipt("allowed", 3)]);
  const query = { group: { backendId: "anchor", providerId: "provider" }, partyId: "original-person" };
  const usage = { turns: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 40, cacheWriteTokens: 2,
    totalTokens: 56, tokensComplete: true, costComplete: false };
  await vi.waitFor(() => expect(f.usage.rows(query)).toMatchObject([{ modelId: "native-id", ...usage }]));
  expect(f.usage.rows({ ...query, sharedModels: true })).toMatchObject([{ modelId: "model", ...usage }]);
});

it("keeps the host reserve when routing a guest, skips a tight local member and never forwards the guest override", async () => {
  let left = 31;
  const quota = (remaining: number) => ({ providerId: "provider", observedAt: Date.now(),
    primaryWindow: { usedPercent: 100 - remaining, windowMinutes: 300, resetAt: Date.now() + 60_000 } });
  const f = fixture(true, async () => quota(left), 30, async () => quota(30));
  await f.endpoint.begin(f.principal, { ...f.input, controllerReservePercent: 99 });
  await f.endpoint.call(f.principal, f.input.runId, "ready", { kind: "state" });
  expect(f.opened.mock.calls[0]?.[0]).toMatchObject({ backendId: "native-remote" });
  expect(f.opened.mock.calls[0]?.[0]).not.toHaveProperty("controllerReservePercent");
  const send = { kind: "send", durableFence: false, controllerReservePercent: 0,
    input: { text: "One message", images: [], files: [], mentions: [], disposition: "prompt" } } as const;
  left = 30;
  await expect(f.endpoint.call(f.principal, f.input.runId, "low", send)).rejects.toThrow("unavailable");
  expect(f.called.mock.calls.some(([, , call]) => call.kind === "send")).toBe(false);
  expect(f.leases.count("remote")).toBe(0);
});

it("charges the paired owner exactly once on the selected group and checks the limit before another member opens", async () => {
  const f = fixture();
  const owner: HostedAgentPrincipal = { id: "paired-owner", deviceId: "source-device", trust: "owner", assertCurrent: f.principal.assertCurrent };
  const limits = new ProviderOwnerTokenLimits(f.groups.store, "local-node");
  const account = create(ProviderSharingOwnerAccountSchema, { backendId: "anchor", providerId: "provider", backendInstanceGeneration: 1n });
  limits.set(account, "cap", 0n, { case: "maxTokens", value: 30n });
  await f.endpoint.begin(owner, f.input);
  await f.endpoint.call(owner, f.input.runId, "ready", { kind: "state" });
  const send = { kind: "send", durableFence: false, input: { text: "Owner message", images: [], files: [], mentions: [], disposition: "prompt" } } as const;
  await f.endpoint.call(owner, f.input.runId, "allowed", send);
  f.completePoll(undefined, [receipt("allowed", 7), receipt("old-call", 900)]);
  const status = () => limits.status(account, Date.now());
  await vi.waitFor(() => expect(status()).toMatchObject({ usedTokens: 30n, blocked: true }));
  expect(f.usage.rows({ group: account, partyId: "local-node" })).toMatchObject([{ turns: 1, totalTokens: 30 }]);
  await expect(f.endpoint.begin(owner, { ...f.input, runId: "next", sessionId: "next-task" })).rejects.toThrow(/paused/u);
  expect(f.opened).toHaveBeenCalledTimes(1);
  limits.set(account, "clear", status().revision, { case: "clear", value: true });
  expect(status()).toMatchObject({ usedTokens: 30n, blocked: false });
});

it("rechecks the original guest's model limit before the selected group member receives a new turn", async () => {
  const f = fixture();
  let blocked = true;
  const assertBudget = vi.fn((modelId: string) => {
    if (blocked && modelId === "model") throw new Error("Member model paused");
  });
  const principal = { ...f.principal, providerGrant: { ...f.principal.providerGrant!, assertBudget } };
  await expect(f.endpoint.begin(principal, f.input)).rejects.toThrow("Member model paused");
  expect(assertBudget).toHaveBeenCalledWith("model");
  expect(f.opened).not.toHaveBeenCalled();
  blocked = false;
  await f.endpoint.begin(principal, f.input);
  await f.endpoint.call(principal, f.input.runId, "ready", { kind: "state" });
  blocked = true;
  const send = { kind: "send", durableFence: false, input: { text: "Group message", images: [], files: [], mentions: [], disposition: "prompt" } } as const;
  await expect(f.endpoint.call(principal, f.input.runId, "blocked", send)).rejects.toThrow("Member model paused");
  expect(f.called.mock.calls.some(([, , command]) => command.kind === "send")).toBe(false);
  await f.endpoint.call(principal, f.input.runId, "observe", { kind: "state" });
  blocked = false;
  await f.endpoint.call(principal, f.input.runId, "allowed", send);
  expect(f.called.mock.calls.filter(([, , command]) => command.kind === "send")).toHaveLength(1);
});

it.each(["group", "paired"] as const)("binds the approved application to its %s source and resumes only its original native member", async kind => {
  const f = fixture();
  const principal = application("local-application:one", f.principal.assertCurrent);
  const routes = f.endpoint.localApplicationRoutes(principal);
  expect(routes.map(row => [row.backendId, row.group, row.models[0]?.key?.modelId])).toEqual([["anchor", true, "model"], ["remote", false, "model"]]);
  const route = routes.find(row => row.group === (kind === "group"))!;
  const input = { ...f.input, backendId: route.backendId, localApplicationRoute: route.routeId, localApplicationTools: tools };
  await expect(f.endpoint.begin(application("local-application:other"), input)).rejects.toThrow();
  await expect(f.endpoint.begin(principal, { ...input, modelId: "unlisted" })).rejects.toThrow();
  await expect(f.endpoint.begin(principal, { ...input, groupMember: true })).rejects.toThrow();
  await expect(f.endpoint.begin(principal, { ...input, permissionMode: "auto" })).rejects.toThrow();
  await f.endpoint.begin(principal, input);
  await f.endpoint.call(principal, input.runId, "ready", { kind: "state" });
  expect(f.opened).toHaveBeenCalledOnce();
  const original = f.opened.mock.calls[0]![0];
  expect(original).toMatchObject({ backendId: "native-remote", modelId: "model", start: "create", localApplicationTools: tools });
  expect(original.localApplicationRoute).toBeUndefined();
  expect(original.nativeSessionId).not.toBe(input.nativeSessionId);
  expect(f.capture.mock.calls[0]![2]).toEqual(["model"]);
  await expect(f.endpoint.begin(principal, f.input)).rejects.toThrow();
  const steer = { kind: "send" as const, durableFence: false,
    input: { text: "One correction", images: [], files: [], mentions: [], disposition: "steer" as const } };
  await expect(f.endpoint.call(principal, input.runId, "too-early", steer)).rejects.toThrow();
  await f.endpoint.call(principal, input.runId, "turn", { kind: "send", durableFence: false,
    input: { text: "One application turn", images: [], files: [], mentions: [], disposition: "prompt" } });
  await f.endpoint.call(principal, input.runId, "steer", steer);
  expect(f.called).toHaveBeenLastCalledWith(input.runId, "steer", steer, expect.any(AbortSignal));
  expect(f.leases.count("remote")).toBe(1);
  await f.endpoint.close(principal, input.runId);
  expect(f.binding()?.phase).toBe("closed");
  const restarted = f.restart(), resume = { ...input, start: "resume" as const, runId: "resumed" };
  await restarted.begin(principal, resume);
  await restarted.call(principal, resume.runId, "ready", { kind: "state" });
  expect(f.opened.mock.calls[1]![0]).toMatchObject({ start: "resume", nativeSessionId: original.nativeSessionId });
  f.sources[1] = { ...f.sources[1]!, nativeBackendInstanceGeneration: 2 };
  await expect(restarted.call(principal, resume.runId, "stale", { kind: "state" })).rejects.toThrow();
  f.revoke();
  await restarted.closePrincipal(principal);
  expect(f.nativeClosures()).toBe(2);
});

it("keeps two same-name application runs distinct on one received Provider through polling and cleanup", async () => {
  const f = fixture();
  f.sources[1] = { ...f.sources[1]!, kind: "share", received: { joinId: "join", shareId: "shared", memberId: "member",
    generation: 1, hostServerId: "remote-node", nativeBackendId: "native-remote", providerId: "provider" } };
  const runs = [];
  for (const id of ["first", "second"]) {
    const app = application("local-application:" + id);
    const route = f.endpoint.localApplicationRoutes(app).find(row => row.backendId === "remote")!;
    const input = { ...f.input, backendId: route.backendId, localApplicationRoute: route.routeId, localApplicationTools: tools };
    await f.endpoint.begin(app, input);
    await f.endpoint.call(app, input.runId, "ready", { kind: "state" });
    const sent = f.opened.mock.calls.at(-1)![0];
    expect(sent.runId).not.toBe(input.runId);
    expect(sent.targetId).not.toBe(input.targetId);
    expect(sent.sessionId).not.toBe(input.sessionId);
    runs.push(sent);
    await vi.waitFor(() => expect(f.capture.mock.results.at(-1)?.value.client.poll).toHaveBeenCalledWith(
      [expect.objectContaining({ runId: sent.runId })], expect.any(AbortSignal)));
    f.completePoll();
    const data = await f.endpoint.poll(app, [{ runId: input.runId, after: 0 }], new AbortController().signal, 1000);
    expect(data[0]).toMatchObject({ runId: input.runId, cursor: 1 });
    await f.endpoint.close(app, input.runId);
    expect(f.close).toHaveBeenLastCalledWith(sent.runId, expect.any(AbortSignal));
  }
  for (const field of ["runId", "nativeSessionId", "sessionId", "targetId"] as const) {
    expect(new Set(runs.map(row => row[field])).size).toBe(2);
  }
});

it("filters other controllers, refuses a stale group revision and retains guest trust on the selected local member", async () => {
  const f = fixture(true), principal = application("local-application:reviewed");
  const other = { ...principal, localApplicationController: "other-desktop" };
  expect(f.endpoint.localApplicationRoutes(other).map(row => row.backendId)).toEqual(["anchor"]);
  const route = f.endpoint.localApplicationRoutes(principal)[0]!;
  const input = { ...f.input, localApplicationRoute: route.routeId, localApplicationTools: tools };
  await f.endpoint.begin(principal, input);
  await f.endpoint.call(principal, input.runId, "ready", { kind: "state" });
  expect(f.localPrincipals[0]).toMatchObject({ localApplication: true, trust: "guest", id: expect.stringMatching(/^local-application:reviewed:member:/u) });
  expect(f.localPrincipals[0]?.providerGrant).toBeUndefined();
  const key = { backendId: input.backendId, providerId: input.providerId };
  const group = f.groups.snapshot(key);
  f.groups.update(key, { ...group.config!, members: group.config!.members.slice(1) }, group.revision);
  await expect(f.endpoint.call(principal, input.runId, "changed", { kind: "state" })).rejects.toThrow();
  await expect(f.endpoint.begin(principal, { ...input, runId: "second" })).rejects.toThrow();
  expect(f.capture).not.toHaveBeenCalled();
});

it("opens the owner's prepared native member after the pick request completes", async () => {
  const f = fixture();
  const owner: HostedAgentPrincipal = { id: "paired-owner", deviceId: "source-device", trust: "owner", assertCurrent: f.principal.assertCurrent };
  const group = { backendId: f.input.backendId, providerId: f.input.providerId }, request = new AbortController();
  const pick = vi.spyOn(f.router, "pick");
  const selected = await f.router.pick({ sessionId: JSON.stringify([owner.deviceId, f.input.sessionId]), group, profile: f.input,
    agentKind: "pi", modelId: f.input.modelId, ownTask: false }, request.signal);
  expect(selected.member.key).toBe("remote");
  f.router.rememberRemoteSelection(owner.deviceId, f.input.sessionId, f.input.modelId, selected);
  request.abort();
  await f.endpoint.begin(owner, f.input);
  await f.endpoint.call(owner, f.input.runId, "initial-state", { kind: "state" });
  expect(f.opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ backendId: "native-remote", sessionId: f.input.sessionId, modelId: f.input.modelId }), expect.any(AbortSignal));
  expect(pick).toHaveBeenCalledTimes(1);
  expect(f.leases.count("remote")).toBe(0);
});

it("keeps paused members out of hosted sends and records the confirmed native model", async () => {
  const f = fixture();
  const group = { backendId: f.input.backendId, providerId: f.input.providerId };
  await f.endpoint.begin(f.principal, f.input);
  await f.endpoint.call(f.principal, f.input.runId, "initial-model-state", { kind: "state" });
  const selected = f.binding()!;
  expect(selected.member.key).toBe("remote");
  const initial = f.groups.snapshot(group);
  const config = initial.config!;
  const paused = f.groups.update(group, { ...config, members: config.members.map(member => member.key === selected.member.key
    ? { ...member, paused: true } : member) }, initial.revision);
  await expect(f.endpoint.call(f.principal, f.input.runId, "paused-send", { kind: "send", durableFence: false,
    input: { text: "Ordinary turn", images: [], files: [], mentions: [], disposition: "prompt" } })).rejects.toMatchObject({ publicError: { code: "HOSTED_AGENT_UNAVAILABLE" } });
  await expect(f.endpoint.call(f.principal, f.input.runId, "paused-model", { kind: "set_model", providerId: "provider", modelId: "model" }))
    .rejects.toMatchObject({ publicError: { code: "HOSTED_AGENT_UNAVAILABLE" } });
  expect(f.called.mock.calls.some(([, , call]) => call.kind === "send" || call.kind === "set_model")).toBe(false);

  f.groups.update(group, config, paused.revision);
  const source = f.sources[1]!;
  f.sources[1] = { ...source, models: [...source.models, { ...source.models[0]!, modelId: "second-model", displayName: "Second Model" }] };
  f.called.mockResolvedValueOnce({ modelId: "second-model", providerId: "provider" });
  await expect(f.endpoint.call(f.principal, f.input.runId, "accepted-model", { kind: "set_model", providerId: "provider", modelId: "second-model" }))
    .resolves.toMatchObject({ modelId: "second-model" });
  expect(f.binding()).toMatchObject({ modelId: "second-model", outerModelId: "second-model", phase: "ready" });
});

it.each(["model", "codex"])("selects the newly authorized device account for the next ordinary task using the same route and %s bucket", async bucketId => {
  let usedPercent = 100;
  const replies = vi.fn(() => ({ activeTurns: 0, accountUsage: toGroupAccountUsage({ providerId: "provider", observedAt: Date.now(),
    buckets: [{ id: bucketId, primaryWindow: { usedPercent, windowMinutes: 300, resetAt: Date.now() + 60_000 } }] }) }));
  const client = createClient(ProviderGroupRpc, createRouterTransport(router => router.service(ProviderGroupRpc, {
    getProviderSchedulingState: request => {
      expect(request.key).toMatchObject({ backendId: "native-remote", providerId: "provider" });
      return replies();
    }
  })));
  const f = fixture(false, async (member, signal) => fromGroupAccountUsage((await client.getProviderSchedulingState({
    key: { backendId: member.nativeBackendId, providerId: member.providerId }
  }, { signal })).accountUsage, { includeBuckets: true }));
  const service = new ProviderGroupService({ router: f.router, sessions: { read: () => undefined,
    handoff: async () => { throw new Error("First selection must not hand off a previous task."); },
    continue: async () => { throw new Error("First selection must not continue a previous task."); }, status() {} } });
  cleanups.push(() => service.close());
  const group = { backendId: "anchor", providerId: "provider" }, signal = new AbortController().signal;
  const start = (sessionId: string) => service.assignBeforeStart({ sessionId, agentKind: "pi", profile: { ...group, modelId: "model", fastMode: false } }, signal);
  const first = await start("ordinary-first");
  expect(first?.profile.backendId).toBe("anchor");
  first!.commit(); first!.release();
  expect(f.groups.binding("ordinary-first")).toMatchObject({ memberKey: "local", backendId: "anchor" });
  expect(replies).toHaveBeenCalledOnce();

  // The original device, Backend and group revision all survive the account change.
  usedPercent = 9;
  const second = await start("ordinary-second");
  expect(second?.member.key).toBe("remote");
  expect(second?.snapshot.revision).toBe(first?.snapshot.revision);
  second!.commit(); second!.release();
  expect(f.groups.binding("ordinary-second")).toMatchObject({ memberKey: "remote", backendId: "remote", providerId: "provider" });
  expect(f.groups.binding("ordinary-first")?.memberKey).toBe("local");
  expect(replies).toHaveBeenCalledTimes(2);
});

it("retires a revoked grant before a late native result and retains its original cleanup until closure is confirmed", async () => {
  const f = fixture(); await f.start(); f.closeUnknown(true); f.revoke(); f.completePoll();
  await vi.waitFor(() => expect(f.close).toHaveBeenCalled());
  await expect(f.endpoint.poll(f.principal, [{ runId: f.input.runId, after: 0 }], new AbortController().signal, 0)).rejects.toBeDefined();
  await expect(f.endpoint.poll({ ...f.principal, assertCurrent() {}, providerGrant: { ...f.principal.providerGrant!, assertCurrent() {} } },
    [{ runId: f.input.runId, after: 0 }], new AbortController().signal, 0)).rejects.toBeDefined();
  await expect(f.endpoint.closeProviderGrant("a".repeat(64), f.input.runId)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(f.nativeAlive()).toBe(true); expect(f.nativeClosures()).toBe(0); expect(f.leases.count("remote")).toBe(1);
  expect(f.binding()).toMatchObject({ phase: "ready", member: { key: "remote" } });
  f.closeUnknown(false);
  await f.endpoint.closeProviderGrant("a".repeat(64), f.input.runId);
  expect(f.nativeAlive()).toBe(false); expect(f.nativeClosures()).toBe(1); expect(f.leases.count("remote")).toBe(0);
  expect(f.binding()).toMatchObject({ phase: "closed", member: { key: "remote" } });
  await f.endpoint.closeProviderGrant("a".repeat(64), f.input.runId);
  expect(f.nativeClosures()).toBe(1); expect(f.opened).toHaveBeenCalledOnce();
  expect(f.called.mock.calls.filter(call => call[2].kind === "send")).toHaveLength(1);
});

it("still reports an active member transport failure to its original guest without replaying the native turn", async () => {
  const f = fixture(); await f.start(); f.completePoll(new Error("The original member transport failed."));
  const result = await vi.waitFor(async () => {
    const batch = await f.endpoint.poll(f.principal, [{ runId: f.input.runId, after: 0 }], new AbortController().signal, 0);
    expect(batch[0]?.frames.some(frame => frame.payload.kind === "event" && frame.payload.event.type === "error")).toBe(true);
    return batch[0]!;
  });
  const events = result.frames.flatMap(frame => frame.payload.kind === "event" ? [frame.payload.event] : []);
  expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: "error", terminal: true,
    error: expect.objectContaining({ code: "HOSTED_SOURCE_DISCONNECTED", stateMayHaveChanged: true, retryable: false }) }), { type: "done", outcome: "failed" }]));
  expect(events.filter(event => event.type === "error")).toHaveLength(1);
  expect(events.filter(event => event.type === "done")).toHaveLength(1);
  expect(f.nativeAlive()).toBe(true); expect(f.leases.count("remote")).toBe(1);
  await f.endpoint.closeProviderGrant("a".repeat(64), f.input.runId);
  expect(f.nativeClosures()).toBe(1); expect(f.leases.count("remote")).toBe(0); expect(f.opened).toHaveBeenCalledOnce();
  expect(f.called.mock.calls.filter(call => call[2].kind === "send")).toHaveLength(1);
});

it("reads an ended group workflow through the persisted member after the relay closes and the preferred member changes", async () => {
  const f = fixture(); await f.start();
  expect(decodeHostedWorkflowProgress(await f.read()).output.workflow?.logs).toEqual(["Original durable log"]);
  await f.endpoint.closeProviderGrant("a".repeat(64), f.input.runId);
  const cold = f.restart(), pick = vi.spyOn(cold.options.runtime.router, "pick");
  const local = f.groups.snapshot({ backendId: "anchor", providerId: "provider" }).config!.members.find(member => member.key === "local")!;
  f.groups.update({ backendId: "anchor", providerId: "provider" }, { strategy: "ordered", autoSwitch: true, members: [local] }, 1n);
  for (const source of f.sources) (source as { models: readonly ProviderModel[] }).models = [];
  const current = { ...f.principal, providerGrant: { ...f.principal.providerGrant!, modelIds: [] } };
  expect(decodeHostedWorkflowProgress(await f.read(current, cold))).toEqual(f.workflow);
  expect(f.capture.mock.calls.at(-1)!.slice(0, 3)).toEqual([expect.objectContaining({ key: "remote", nativeBackendId: "native-remote" }), current, []]);
  const forwarded = f.called.mock.calls.at(-1)!;
  expect(forwarded[2]).toEqual({ ...f.command, backendId: "native-remote",
    nativeSessionId: createHash("sha256").update(JSON.stringify([f.input.nativeSessionId, "remote"])).digest("hex") });
  expect(forwarded[3].aborted).toBe(true); expect(pick).not.toHaveBeenCalled();
  expect(f.opened).toHaveBeenCalledOnce(); expect(f.nativeClosures()).toBe(1); expect(f.leases.count("remote")).toBe(0);
  expect(f.binding()).toMatchObject({ phase: "closed", member: { key: "remote" } });
});

it("rejects another group grant incarnation and drops reads whose saved route or caller retires in flight", async () => {
  const f = fixture(); await f.start(); await f.endpoint.closeProviderGrant("a".repeat(64), f.input.runId); const cold = f.restart();
  const nextGrant = { ...f.principal, providerGrant: { ...f.principal.providerGrant!, cleanupOwner: { ...f.principal.providerGrant!.cleanupOwner!, incarnation: 2 } } };
  const calls = f.called.mock.calls.length;
  await expect(f.read(nextGrant, cold)).rejects.toBeDefined(); expect(f.called).toHaveBeenCalledTimes(calls);
  const abort = new AbortController(); let release!: (value: unknown) => void;
  f.called.mockImplementationOnce(async () => new Promise(resolve => { release = resolve; }));
  const pending = f.read(f.principal, cold, {}, abort.signal);
  await vi.waitFor(() => expect(release).toBeTypeOf("function")); abort.abort(); release(f.workflow);
  await expect(pending).rejects.toBeDefined();
  let releaseRoute!: (value: unknown) => void;
  f.called.mockImplementationOnce(async () => new Promise(resolve => { releaseRoute = resolve; }));
  const staleRoute = f.read(f.principal, cold); await vi.waitFor(() => expect(releaseRoute).toBeTypeOf("function"));
  const original = f.binding()!; f.groups.stageHostedBinding({ ...original, member: { ...original.member, key: "replacement" } });
  f.groups.settleHostedBinding(original.id, "closed"); releaseRoute(f.workflow); await expect(staleRoute).rejects.toBeDefined();
  expect(f.opened).toHaveBeenCalledOnce(); expect(f.leases.count("remote")).toBe(0);
});

it("keeps the original local member principal and alias when reading a closed group workflow", async () => {
  const f = fixture(true); await f.start(); await f.endpoint.closeProviderGrant("a".repeat(64), f.input.runId);
  const cold = f.restart(); expect(decodeHostedWorkflowProgress(await f.read(f.principal, cold))).toEqual(f.workflow);
  const original = f.localPrincipals[0]!, reader = f.localPrincipals.at(-1)!;
  expect(reader.id).toBe(original.id); expect(reader.id).toBe("group-native:" + createHash("sha256").update(JSON.stringify([f.principal.id, "local"])).digest("hex"));
  expect(reader.deviceId).toBe(f.principal.deviceId); expect(reader.trust).toBe("guest");
  expect(reader.providerGrant).toMatchObject({ backendId: "native-local", providerId: "provider", modelIds: [], groupMember: true, cleanupOwner: f.principal.providerGrant!.cleanupOwner });
  expect(f.called.mock.calls.at(-1)![2]).toEqual({ ...f.command, backendId: "native-local",
    nativeSessionId: createHash("sha256").update(JSON.stringify([f.input.nativeSessionId, "local"])).digest("hex") });
  expect(f.capture).not.toHaveBeenCalled(); expect(f.opened).toHaveBeenCalledOnce(); expect(f.leases.count("local")).toBe(0);
});
