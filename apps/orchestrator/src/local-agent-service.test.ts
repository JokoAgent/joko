import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { fastifyConnectPlugin } from "@connectrpc/connect-fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Fastify from "fastify";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { AdapterContext, BackendAdapter, NativeSessionBinding, ProviderModel } from "@joko/core";
import { HostedAgentStore, OperationalStore } from "@joko/store";
import { expect, it, vi } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { createHostedAgentConnectService } from "./hosted-agent-connect-service.js";
import { HostedAgentRuntime, type HostedAgentBackendCreation } from "./hosted-agent-runtime.js";
import { encodeHostedAgentValue } from "./hosted-agent-wire.js";
import { LocalAgentApplications, registerLocalAgentServices } from "./local-agent-service.js";
import { LocalAgentDiscovery } from "./local-agent-discovery.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { SessionHost } from "./session-host.js";
import { mapSession, type ConnectServiceDependencies } from "./connect-services.js";

it("recovers a dead host and a partial lock but preserves a suspended owner and the next publisher's record", async () => {
  const directory = await mkdtemp(join(tmpdir(), "joko-agent-discovery-"));
  const lock = join(directory, "host.lock"), file = join(directory, "discovery.json");
  const address = { address: "127.0.0.1", family: "IPv4", port: 43210 };
  const first = new LocalAgentDiscovery(directory), next = new LocalAgentDiscovery(directory);
  vi.useFakeTimers();
  try {
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    expect(exited.status).toBe(0);
    writeFileSync(lock, JSON.stringify({ pid: exited.pid, nonce: "previous", startedAt: Date.now() }));
    writeFileSync(file, JSON.stringify({ instance: "previous", port: 9999, protocol: 1 }));
    first.start(address);
    expect(first.instance).toBeTruthy();
    const original = readFileSync(file, "utf8");
    expect(JSON.parse(original)).toEqual({ instance: first.instance, protocol: 1, port: address.port });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    utimesSync(lock, 1, 1);
    next.start({ ...address, port: 43211 });
    expect(next.instance).toBeUndefined();
    expect(readFileSync(file, "utf8")).toEqual(original);
    unlinkSync(lock);
    writeFileSync(lock, "{");
    vi.advanceTimersByTime(1_000);
    expect(next.instance).toBeUndefined();
    utimesSync(lock, 1, 1);
    vi.advanceTimersByTime(2_000);
    expect(next.instance).toBeTruthy();
    expect(first.instance).toBeUndefined();
    first.close();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ instance: next.instance, protocol: 1, port: 43211 });
    writeFileSync(file, JSON.stringify({ instance: "replacement" }));
    next.close();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ instance: "replacement" });
    expect(existsSync(lock)).toBe(false);
  } finally { first.close(); next.close(); vi.useRealTimers(); await rm(directory, { recursive: true, force: true }); }
});

it("never publishes a public endpoint or follows a redirected discovery directory and cancels pending retries", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-agent-path-"));
  const directory = join(root, "local-agent"), other = join(root, "other");
  const unsafe = new LocalAgentDiscovery(directory), redirected = new LocalAgentDiscovery(directory);
  vi.useFakeTimers();
  try {
    unsafe.start({ address: "0.0.0.0", family: "IPv4", port: 4777 });
    expect(existsSync(directory)).toBe(false);
    mkdirSync(other, { mode: 0o700 });
    symlinkSync(other, directory, process.platform === "win32" ? "junction" : "dir");
    redirected.start({ address: "127.0.0.1", family: "IPv4", port: 4777 });
    expect(redirected.instance).toBeUndefined();
    expect(existsSync(join(other, "host.lock"))).toBe(false);
    expect(existsSync(join(other, "discovery.json"))).toBe(false);
    redirected.close();
    await rm(directory, { recursive: true });
    vi.advanceTimersByTime(60_000);
    expect(existsSync(directory)).toBe(false);
  } finally { unsafe.close(); redirected.close(); vi.useRealTimers(); await rm(root, { recursive: true, force: true }); }
});

async function localApplicationFixture() {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "joko-local-agent-"));
  const database = join(root, "node.db");
  const hostKey = "k".repeat(43);
  const model: ProviderModel = { providerId: "provider", modelId: "model", displayName: "Model", api: "openai-completions",
    contextWindow: 32768, maxOutputTokens: 1024, supportsImages: false, thinkingLevels: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const sends = vi.fn(async (_input: unknown) => {});
  const resumes = vi.fn<(binding: NativeSessionBinding) => void>();
  const homes: string[] = [];
  const nativeTools: HostedAgentBackendCreation[] = [];
  let now = Date.now(), runs = 0;
  const start = async () => {
    const store = new OperationalStore(database);
    const connections = new ConnectionManager(store);
    store.upsertBackend({ id: "native", adapterKind: "native", instanceGeneration: 1, displayName: "Native", version: "1",
      health: "healthy", installationState: "installed", authenticationState: "not_required", capabilities: new Map(),
      models: [model], tools: [], diagnostics: [] });
    const runtime = new HostedAgentRuntime({ store, root, connections, artifactCapacityBytes: 1_024, factories: [{
      backendId: "native", isolatedGuests: () => true, models: () => [model], providerIds: () => ["provider"],
      create: (creation: HostedAgentBackendCreation) => {
        expect(creation.trust).toBe("guest");
        expect(creation.providerIds).toEqual(["provider"]);
        homes.push(creation.home);
          if (creation.sourceMcp) nativeTools.push(creation);
        return {
          id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
          createSession: async () => {
            const id = `native-${++runs}`;
            return { opaqueRef: id, nativeSessionId: id, generation: 1 };
          },
          resumeSession: async (binding: NativeSessionBinding) => {
            resumes(binding);
            return { binding, streaming: false, providerId: "provider", modelId: "model", fastMode: false, permissionMode: "ask" };
          },
          inspectSession: async (binding: unknown) => ({ binding }),
          send: sends, dispose: async () => {}
        } as unknown as BackendAdapter;
      }
    }] });
    const server = Fastify();
    const discovery = new LocalAgentDiscovery(join(root, "local-agent"));
    await registerLocalAgentServices(server, new LocalAgentApplications({ store, connections, runtime, discovery, now: () => now }), false);
    await server.register(fastifyConnectPlugin, { routes: router => {
      router.service(contract.HostedAgentService, createHostedAgentConnectService(runtime.connectOptions()));
    } });
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const transport = createConnectTransport({ baseUrl: origin, httpVersion: "1.1", useBinaryFormat: true });
    const local = createClient(contract.LocalAgentService, transport);
    await expect(local.requestLocalAgentAccess({ application: { clientId: "test.client", displayName: "Not committed" } }))
      .rejects.toMatchObject({ code: Code.Unavailable });
    discovery.start(server.server.address());
    expect(discovery.instance).toBeTruthy();
    expect(await local.getLocalAgentCapabilities({})).toMatchObject({
      version: expect.stringMatching(/^\d+\./u), protocol: 1, instance: discovery.instance, isolatedSessions: true,
      sessionInstructions: true, individualRevocation: true, nativeReadOnly: false, singleRunAccess: true,
      toolPolicies: [contract.LocalAppToolPolicy.CLIENT_ONLY, contract.LocalAppToolPolicy.NATIVE]
    });
    return { store, connections, runtime, application: createClient(contract.LocalAgentService, transport),
      desktop: createClient(contract.DesktopLocalAgentService, transport), hosted: createClient(contract.HostedAgentService, transport),
      close: async () => {
        await server.close(); await runtime.close(); store.close();
        expect(existsSync(join(root, "local-agent", "discovery.json"))).toBe(false);
        expect(existsSync(join(root, "local-agent", "host.lock"))).toBe(false);
      } };
  };
  let host: Awaited<ReturnType<typeof start>> | undefined;
  const dispose = async () => {
    await host?.close();
    if (dirname(root) !== parent || !basename(root).startsWith("joko-local-agent-") || await realpath(root) !== root) throw new Error("Unsafe test cleanup.");
    await rm(root, { recursive: true, force: true });
  };
  try {
    host = await start();
    const owner = host.connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
      defaultDeviceName: "Local desktop", platform: process.platform, appVersion: "0.1.0", desktopHostAuthKey: hostKey });
    const headers = { authorization: `Bearer ${owner.authKey}`, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${hostKey}` };
    host.connections.confirmTrustedDesktopConnection(owner.connection.id, owner.authKey);
    const request = (clientId: string) => host!.application.requestLocalAgentAccess({ application: { clientId, displayName: "Local reports", version: "3.2" } });
    const read = (value: contract.RequestLocalAgentAccessResponse) => host!.application.readLocalAgentAccess({ requestId: value.requestId, claim: value.claim });
    const { ONCE } = contract.LocalAgentAccessDecision;
    const decide = (value: contract.RequestLocalAgentAccessResponse, decision: contract.LocalAgentAccessDecision) =>
      host!.desktop.decideDesktopLocalAgentAccess({ requestId: value.requestId, decision }, { headers });
    const credentials = (grant: contract.ReadLocalAgentAccessResponse) =>
      ({ headers: { authorization: `LocalAgent ${grant.grantId}.${grant.token}` } });
    const open = (runId: string, start: "create" | "resume") => ({
      open: { format: 1, openJson: encodeHostedAgentValue({ runId, nativeSessionId: "local-task", start, sessionId: "task", targetId: "workspace",
        generation: 1, backendId: "native", providerId: "provider", modelId: "model", permissionMode: "ask", fastMode: false,
        workspace: { platform: process.platform, shell: "sh", isGitRepository: false } }) }
    });
    const state = (runId: string) => ({ call: { format: 1, runId, callId: "read", commandJson: encodeHostedAgentValue({ kind: "state" }) } });
    const single = async () => {
      const pending = await request("reports.once");
      await decide(pending, ONCE);
      return read(pending);
    };
    return { host, headers, request, read, decide, single, credentials, open, state, homes, resumes, sends, nativeTools, dispose,
      setTime: (value: number) => { now = value; }, advance: (delta: number) => { now += delta; },
      restart: async () => {
        await host!.close();
        host = undefined;
        host = await start();
        return host;
      } };
  } catch (error) {
    await dispose();
    throw error;
  }
}

it("keeps independently approved same-name applications isolated through a native host restart and revocation", async () => {
  const { headers, request, read, decide, single, credentials, open, state, homes, resumes, sends, nativeTools, dispose,
    restart, setTime, host: originalHost } = await localApplicationFixture();
  const { ALWAYS, DENY, ONCE } = contract.LocalAgentAccessDecision;
  let host = originalHost;
  try {
    const [first, second, rejected, cancelled, expired] = await Promise.all([
      request("reports.first"), request("reports.second"), request("reports.denied"), request("reports.cancelled"), request("reports.expired")
    ]);
    expect((await read(first)).state).toBe(contract.LocalAgentAccessState.PENDING);
    await expect(host.desktop.decideDesktopLocalAgentAccess({ requestId: first.requestId, decision: ALWAYS },
      { headers: { authorization: headers.authorization } })).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(host.application.readLocalAgentAccess({ requestId: first.requestId, claim: second.claim })).rejects.toMatchObject({ code: Code.NotFound });
    await expect(host.desktop.decideDesktopLocalAgentAccess({ requestId: first.requestId, decision: ALWAYS, allowModelRoutes: true },
      { headers })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(host.desktop.decideDesktopLocalAgentAccess({ requestId: first.requestId },
      { headers })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(host.desktop.decideDesktopLocalAgentAccess({ requestId: first.requestId, decision: DENY, createVisibleSessions: true },
      { headers })).rejects.toMatchObject({ code: Code.InvalidArgument });
    const expanded = await host.application.requestLocalAgentAccess({ application: { clientId: "reports.expanded", displayName: "Local reports" },
      requestModelRoutes: true });
    expect((await host.desktop.listDesktopLocalAgents({}, { headers })).requests.find(value => value.requestId === expanded.requestId)?.requestModelRoutes).toBe(true);
    await expect(decide(expanded, ALWAYS)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(decide(expanded, ONCE)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await host.desktop.decideDesktopLocalAgentAccess({ requestId: expanded.requestId, decision: ALWAYS, allowModelRoutes: true,
      createVisibleSessions: true }, { headers });
    const expandedGrant = await read(expanded);
    expect(expandedGrant).toMatchObject({ createVisibleSessions: true, singleRun: false });
    for (const createVisibleSessions of [true, false]) {
      expect((await host.desktop.setDesktopLocalAgentVisibleSessions({ grantId: expandedGrant.grantId, createVisibleSessions }, { headers })).grant)
        .toMatchObject({ createVisibleSessions, allowModelRoutes: true });
    }
    await host.desktop.revokeDesktopLocalAgentAccess({ grantId: expandedGrant.grantId }, { headers });
    await decide(first, ALWAYS);
    await decide(second, ALWAYS);
    await decide(rejected, DENY);
    expect(await read(rejected)).toMatchObject({ state: contract.LocalAgentAccessState.DENIED, token: "" });
    await expect(read(rejected)).rejects.toMatchObject({ code: Code.NotFound });
    await host.application.cancelLocalAgentAccess({ requestId: cancelled.requestId, claim: cancelled.claim });
    await expect(decide(cancelled, ALWAYS)).rejects.toMatchObject({ code: Code.NotFound });
    const [a, b] = await Promise.all([read(first), read(second)]);
    setTime(Number(expired.expiresAtUnixMs));
    await expect(decide(expired, ALWAYS)).rejects.toMatchObject({ code: Code.NotFound });
    expect(a.grantId).not.toBe(b.grantId);
    const directory = await host.desktop.listDesktopLocalAgents({}, { headers });
    expect(directory.requests).toHaveLength(0);
    expect(directory.grants.map(grant => grant.application?.clientId).sort()).toEqual(["reports.first", "reports.second"]);
    expect(directory.grants.map(grant => grant.application?.version)).toEqual(["3.2", "3.2"]);
    expect(JSON.stringify(directory.grants, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(a.token);
    await expect(host.hosted.getHostedAgentSettings({}, credentials(a))).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(host.desktop.listDesktopLocalAgents({}, credentials(a))).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(await host.application.listLocalAgentModels({}, credentials(a))).toMatchObject({ backends: [{ backendId: "native" }] });

    const declaration = { name: "lookup", description: "Read a report", inputSchemaJson: encodeHostedAgentValue({
      type: "object", properties: { report: { type: "string" } }, required: ["report"]
    }) };
    const declared = { ...open("shared-name", "create"), clientTools: { policy: contract.LocalAppToolPolicy.CLIENT_ONLY, tools: [declaration] } };
    await expect(host.application.openLocalAgent({ ...declared, routeId: "a".repeat(64) }, credentials(a)))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(host.application.openLocalAgent({ ...declared, clientTools: { ...declared.clientTools, tools: [declaration, declaration] } },
      credentials(a))).rejects.toMatchObject({ code: Code.InvalidArgument });
    await host.application.openLocalAgent(declared, credentials(a));
    await host.application.openLocalAgent(declared, credentials(a));
    await expect(host.application.openLocalAgent(open("shared-name", "create"), credentials(a))).rejects.toMatchObject({ code: Code.Aborted });
    await host.application.callLocalAgent(state("shared-name"), credentials(a));
    await expect(host.application.callLocalAgent(state("shared-name"), credentials(b))).rejects.toMatchObject({ code: Code.Unavailable });
    await host.application.openLocalAgent(open("shared-name", "create"), credentials(b));
    await host.application.callLocalAgent(state("shared-name"), credentials(b));
    expect(homes).toHaveLength(2);
    expect(homes[0]).not.toBe(homes[1]);
    expect(nativeTools).toHaveLength(1);
    const creation = nativeTools[0]!, bridge = creation.sourceMcp!;
    const pi = bridge.pi();
    expect(pi.tools).toEqual([{ name: "lookup", serverId: "client", requiresPermission: true, description: "Read a report",
      inputSchema: { type: "object", properties: { report: { type: "string" } }, required: ["report"] } }]);
    const callTool = (requestId: string, toolName: string) => fetch(pi.endpoint, { method: "POST",
      headers: { authorization: "Bearer " + pi.token, "content-type": "application/json" },
      body: JSON.stringify({ ...creation.nativeOwner, requestId, serverId: "client", toolName, arguments: { report: "42" } }) });
    expect((await callTool("unregistered", "other")).ok).toBe(false);
    let cursor = 0n;
    const answer = async (text: string) => {
      const { result } = await host!.application.pollLocalAgents({ poll: { format: 1, cursors: [{ runId: "shared-name", after: cursor }] } },
        { ...credentials(a), timeoutMs: 5_000 });
      const run = result!.runs[0]!;
      cursor = run.cursor;
      const frames = JSON.parse(new TextDecoder().decode(run.framesJson));
      expect(frames).toHaveLength(1);
      expect(frames[0].payload).toMatchObject({ kind: "request", request: { kind: "tool", input: {
        operation: "mcp.request", request: { kind: "call", serverId: "client", toolName: "lookup", arguments: { report: "42" } }
      } } });
      expect(JSON.stringify(frames)).not.toContain(pi.token);
      const reply = { reply: { format: 1, runId: "shared-name", requestId: frames[0].payload.id, resultJson: encodeHostedAgentValue({
        ok: true, value: { result: { content: [{ type: "text", text }], isError: false } }
      }) } };
      await expect(host!.application.replyLocalAgent(reply, credentials(b))).rejects.toThrow();
      await host!.application.replyLocalAgent(reply, credentials(a));
      await host!.application.replyLocalAgent(reply, credentials(a));
    };
    const pending = callTool("original", "lookup");
    await answer("pi response");
    expect(await (await pending).json()).toEqual({ content: [{ type: "text", text: "pi response" }], isError: false });
    expect((await callTool("original", "lookup")).ok).toBe(false);
    const acp = bridge.acp(creation.nativeOwner, creation.signal, () => creation.signal.throwIfAborted());
    const route = acp.servers[0]!;
    const mcp = new Client({ name: "test-engine", version: "1" });
    try {
      await mcp.connect(new StreamableHTTPClientTransport(new URL(route.url), {
        requestInit: { headers: Object.fromEntries(route.headers.map(row => [row.name, row.value])) }
      }));
      expect((await mcp.listTools()).tools.map(row => row.name)).toEqual(["lookup"]);
      const result = mcp.callTool({ name: "lookup", arguments: { report: "42" } });
      await answer("acp response");
      await expect(result).resolves.toMatchObject({ content: [{ type: "text", text: "acp response" }], isError: false });
    } finally { await mcp.close(); await acp.release(); }
    const send = { call: { format: 1, runId: "shared-name", callId: "message-1", commandJson: encodeHostedAgentValue({
      kind: "send", durableFence: false, input: { text: "/status", images: [], files: [], mentions: [], disposition: "prompt" }
    }) } };
    await host.application.callLocalAgent(send, credentials(a));
    await host.application.callLocalAgent(send, credentials(a));
    expect(sends).toHaveBeenCalledTimes(1);
    expect(sends.mock.calls[0]?.[0]).toMatchObject({ text: " /status" });

    const unused = await single();
    expect(unused).toMatchObject({ singleRun: true, createVisibleSessions: false });
    host = await restart();
    expect(() => bridge.pi()).toThrow();
    await expect(host.application.listLocalAgentModels({}, credentials(unused))).rejects.toMatchObject({ code: Code.Unauthenticated });
    await host.application.openLocalAgent(open("original-after-restart", "resume"), credentials(a));
    await host.application.callLocalAgent(state("original-after-restart"), credentials(a));
    await host.application.openLocalAgent(open("original-after-restart", "resume"), credentials(b));
    await host.application.callLocalAgent(state("original-after-restart"), credentials(b));
    expect(homes.slice(2)).toEqual(homes.slice(0, 2));
    expect(resumes.mock.calls.map(call => call[0].nativeSessionId)).toEqual(["native-1", "native-2"]);
    await host.desktop.revokeDesktopLocalAgentAccess({ grantId: a.grantId }, { headers });
    await expect(host.application.listLocalAgentModels({}, credentials(a))).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(host.runtime.slots.summary().total).toBe(1);
    expect((await host.desktop.listDesktopLocalAgents({}, { headers })).grants.map(grant => grant.grantId)).toEqual([b.grantId]);
    expect(await host.application.listLocalAgentModels({}, credentials(b))).toMatchObject({ backends: [{ backendId: "native" }] });
    await host.application.revokeLocalAgentAccess({}, credentials(b));
    await expect(host.application.listLocalAgentModels({}, credentials(b))).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(host.runtime.slots.summary().total).toBe(0);
    expect((await host.desktop.listDesktopLocalAgents({}, { headers })).grants).toEqual([]);
  } finally { await dispose(); }
});

it("reserves one run across competing opens, refuses resume and removes its grant and native execution on close", async () => {
  const { host, headers, single, credentials, open, state, dispose } = await localApplicationFixture();
  try {
    const temporary = await single(), access = credentials(temporary);
    await expect(host.desktop.setDesktopLocalAgentVisibleSessions({ grantId: temporary.grantId, createVisibleSessions: true }, { headers }))
      .rejects.toMatchObject({ code: Code.NotFound });
    expect(host.store.listSettings("service", "local-agent-applications")).toEqual([]);
    await expect(host.application.openLocalAgent(open("original-after-restart", "resume"), access)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(host.application.openLocalAgent({ open: { ...open("bad", "create").open, format: 90 } }, access))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    expect(await host.application.listLocalAgentModels({}, access)).toMatchObject({ backends: [{ backendId: "native" }] });
    const opened = await Promise.allSettled(["first", "second"].map(runId => host!.application.openLocalAgent(open(runId, "create"), access)));
    const accepted = opened.find(row => row.status === "fulfilled");
    const runId = accepted!.value.result!.runId;
    expect(opened.filter(row => row.status === "rejected")).toMatchObject([{ reason: { code: Code.PermissionDenied } }]);
    await host.application.callLocalAgent(state(runId), access);
    await expect(host.application.listLocalAgentModels({}, access)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(host.application.openLocalAgent(open(runId, "create"), access)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(host.application.closeLocalAgent({ close: { runId: "other", format: 1 } }, access))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    await host.application.closeLocalAgent({ close: { runId, format: 1 } }, access);
    await expect(host.application.callLocalAgent(state(runId), access)).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(host.runtime.slots.summary().total).toBe(0);
    expect(host.store.listSettings("service", "local-agent-applications")).toEqual([]);
  } finally { await dispose(); }
});

it("renews the single-run idle deadline only for the approved task and fences it before the cleanup tick", async () => {
  const { host, single, credentials, open, state, dispose, advance } = await localApplicationFixture();
  try {
    const access = credentials(await single());
    await host.application.openLocalAgent(open("approved", "create"), access);
    advance(179_999);
    await host.application.callLocalAgent(state("approved"), access);
    advance(179_999);
    await expect(host.application.callLocalAgent(state("other"), access)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(host.application.pollLocalAgents({ poll: { format: 1, cursors: [{ runId: "approved" }, { runId: "other" }] } }, access))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    advance(1);
    await expect(host.application.callLocalAgent(state("approved"), access)).rejects.toMatchObject({ code: Code.Unauthenticated });
  } finally { await dispose(); }
});

it("fences a failed single-run close before retrying cleanup with the original desktop authority", async () => {
  const { host, headers, single, credentials, open, state, dispose } = await localApplicationFixture();
  try {
    const grant = await single(), access = credentials(grant);
    await host.application.openLocalAgent(open("retry-close", "create"), access);
    await host.application.callLocalAgent(state("retry-close"), access);
    const retirement = vi.spyOn(host.runtime, "retireLocalApplication").mockRejectedValueOnce(new Error("Native close pending"));
    await expect(host.application.closeLocalAgent({ close: { runId: "retry-close", format: 1 } }, access))
      .rejects.toMatchObject({ code: Code.Unavailable });
    await expect(host.application.openLocalAgent(open("retry-open", "create"), access)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await host.desktop.revokeDesktopLocalAgentAccess({ grantId: grant.grantId }, { headers });
    expect(retirement.mock.calls[0]![0]).toBe(retirement.mock.calls[1]![0]);
    expect(host.runtime.slots.summary().total).toBe(0);
    expect(host.store.listSettings("service", "local-agent-applications")).toEqual([]);
  } finally { await dispose(); }
});

it("bounds waiting and single-run grants separately and expires each unused grant and denied receipt", async () => {
  const { host, headers, request, read, decide, single, credentials, dispose, advance } = await localApplicationFixture();
  const { DENY } = contract.LocalAgentAccessDecision;
  try {
    // Completed decisions have their own bounded pool and never occupy the eight waiting slots.
    const timedOut = await request("reports.denied");
    await decide(timedOut, DENY);
    const pool = await Promise.all(Array.from({ length: 8 }, () => request("reports.pending")));
    await expect(request("reports.ninth")).rejects.toMatchObject({ code: Code.ResourceExhausted });
    await Promise.all(pool.map(row => decide(row, DENY)));
    advance(10_000);
    await expect(read(timedOut)).rejects.toMatchObject({ code: Code.NotFound });
    const grants = [];
    for (let batch = 0; batch < 2; ++batch) grants.push(...await Promise.all(Array.from({ length: 8 }, single)));
    await expect(single()).rejects.toMatchObject({ code: Code.ResourceExhausted });
    expect((await host.desktop.listDesktopLocalAgents({}, { headers })).grants).toEqual([]);
    await host.application.revokeLocalAgentAccess({}, credentials(grants[0]!));
    const expiring = credentials(await single());
    advance(10 * 60_000);
    await expect(host.application.listLocalAgentModels({}, expiring)).rejects.toMatchObject({ code: Code.Unauthenticated });
  } finally { await dispose(); }
});

it("creates visible sessions when enabled, keeps accepted original attachments once, locks permissions and cancels in-flight input on takeover", async () => {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "joko-local-agent-visible-"));
  const database = join(root, "node.db");
  const artifactsRoot = join(root, "artifacts");
  const hostKey = "v".repeat(43);
  const original = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const model: ProviderModel = {
    providerId: "provider", modelId: "model", displayName: "Model", api: "openai-completions",
    contextWindow: 32768, maxOutputTokens: 1024, supportsImages: true, thinkingLevels: ["low", "high"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  };
  let permissionApplied = "ask";
  const closeHostedRun = vi.fn(async () => {});
  const setEffort = vi.fn(async () => {});
  let holdNativeStartup = false;
  const start = async () => {
    const store = new OperationalStore(database);
    try {
      const connections = new ConnectionManager(store);
      const capabilities = new Map([
        ["permission.change", { key: "permission.change", supported: true, options: ["ask", "auto"] }],
        ["permission.modes", { key: "permission.modes", supported: true, options: ["ask", "auto"] }]
      ]);
      const descriptor = {
        id: "native", adapterKind: "native", instanceGeneration: 1, displayName: "Native", version: "1",
        health: "healthy" as const, installationState: "installed" as const, authenticationState: "not_required" as const,
        capabilities, models: [model], tools: [], diagnostics: []
      };
      store.upsertBackend(descriptor);
      store.upsertTarget({
        id: "dialogue-target", backendId: "native", displayName: "Dialogue",
        workspaceRoot: root, managed: true, trusted: true
      });
      const adapter = {
        id: "native",
        describe: async () => descriptor,
        createSession: async () => ({ opaqueRef: "vis-1", nativeSessionId: "vis-1", generation: 1 }),
        resumeSession: async (binding: NativeSessionBinding) => ({
          binding, streaming: false, providerId: "provider", modelId: "model", fastMode: false, permissionMode: permissionApplied as "ask" | "auto"
        }),
        inspectSession: async (binding: NativeSessionBinding) => ({
          binding, streaming: false, providerId: "provider", modelId: "model", fastMode: false, permissionMode: permissionApplied as "ask" | "auto"
        }),
        setPermissionMode: async (mode: string) => { permissionApplied = mode; },
        send: async () => {},
        abort: async () => {},
        closeSession: async () => {},
        dispose: async () => {}
      } as unknown as BackendAdapter;
      const artifacts = new ArtifactStore({ rootDirectory: artifactsRoot, repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
      await artifacts.initialize();
      const sessionHost = new SessionHost(store, artifacts, [adapter]);
      let runs = 0;
      const applied: (string | undefined)[] = [];
      const runtime = new HostedAgentRuntime({
        store, root, connections, artifactCapacityBytes: 1_024,
        factories: [{
          backendId: "native", isolatedGuests: () => true, models: () => [model], providerIds: () => ["provider"],
          create: ({ readBlob, signal }) => ({
            id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
            createSession: async () => {
              if (holdNativeStartup && !signal.aborted) await new Promise<void>(resolve => {
                signal.addEventListener("abort", () => resolve(), { once: true });
              });
              signal.throwIfAborted();
              return { opaqueRef: `hosted-${++runs}`, nativeSessionId: `hosted-${runs}`, generation: 1 };
            },
            resumeSession: async (binding: NativeSessionBinding) => ({
              binding, streaming: false, providerId: "provider", modelId: "model", fastMode: false, permissionMode: "ask"
            }),
            inspectSession: async (binding: unknown) => ({ binding }),
            send: async (input: import("@joko/core").PromptInput, context: AdapterContext) => {
              if (input.images[0]) expect(await readBlob(input.images[0].blob)).toEqual(original);
              if (input.text === "decline") throw new Error("Declined before acceptance");
              applied.push(context.hostedExecution?.workspace.personalInstructions);
              await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Report " }, { kind: "text", text: "ready" }] });
              await context.emit({ type: "done", outcome: "completed" });
            },
            closeSession: closeHostedRun,
            setEffort,
            dispose: async () => {}
          } as unknown as BackendAdapter)
        }]
      });
      const server = Fastify();
      await registerLocalAgentServices(server, new LocalAgentApplications({ store, connections, runtime, sessionHost }), false);
      const origin = await server.listen({ host: "127.0.0.1", port: 0 });
      const transport = createConnectTransport({ baseUrl: origin, httpVersion: "1.1", useBinaryFormat: true });
      return {
        store, connections, runtime, sessionHost, artifacts,
        applied, application: createClient(contract.LocalAgentService, transport),
        desktop: createClient(contract.DesktopLocalAgentService, transport),
        close: async () => { await server.close(); await runtime.close(); await sessionHost.dispose(); store.close(); }
      };
    } catch (error) {
      store.close();
      throw error;
    }
  };
  let host: Awaited<ReturnType<typeof start>> | undefined;
  try {
    host = await start();
    const owner = host.connections.issueTrustedDesktopConnection({
      desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
      defaultDeviceName: "Local desktop", platform: process.platform, appVersion: "0.1.0", desktopHostAuthKey: hostKey
    });
    const headers = { authorization: `Bearer ${owner.authKey}`, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${hostKey}` };
    host.connections.confirmTrustedDesktopConnection(owner.connection.id, owner.authKey);
    expect((await host.application.getLocalAgentCapabilities({})).visibleInputBlobs).toBe(true);
    const req = await host.application.requestLocalAgentAccess({ application: { clientId: "visible.app", displayName: "Visible App" } });
    await host.desktop.decideDesktopLocalAgentAccess({ requestId: req.requestId, decision: contract.LocalAgentAccessDecision.ALWAYS }, { headers });
    const approved = await host.application.readLocalAgentAccess({ requestId: req.requestId, claim: req.claim });
    const appHeaders = { headers: { authorization: `LocalAgent ${approved.grantId}.${approved.token}` } };

    expect((await host.desktop.listDesktopLocalAgents({}, { headers })).grants[0]?.createVisibleSessions).toBe(false);
    const enabled = await host.desktop.setDesktopLocalAgentVisibleSessions({ grantId: approved.grantId, createVisibleSessions: true }, { headers });
    expect(enabled.grant?.createVisibleSessions).toBe(true);

    // Persists across restart.
    await host.close();
    host = undefined;
    host = await start();
    expect((await host.desktop.listDesktopLocalAgents({}, { headers })).grants[0]?.createVisibleSessions).toBe(true);

    // Open a visible run with mcpEnabled omitted -> CLIENT_ONLY policy.
    await host.application.openLocalAgent({
      open: {
        format: 1,
        openJson: encodeHostedAgentValue({
          runId: "vis-run-1", nativeSessionId: "local-vis-1", start: "create", sessionId: "task", targetId: "workspace",
          generation: 1, backendId: "native", providerId: "provider", modelId: "model", permissionMode: "ask", fastMode: false,
          workspace: { platform: process.platform, shell: "sh", isGitRepository: false }
        })
      }
    }, appHeaders);

    const visibleSessions = host.store.listSessions().filter(item => item.descriptor.title === "Visible App");
    expect(visibleSessions).toHaveLength(1);
    const visibleSession = visibleSessions[0]!;
    const sessionId = visibleSession.descriptor.id;
    const deps = { store: host.store, sessionHost: host.sessionHost } as unknown as ConnectServiceDependencies;
    expect(mapSession(deps, visibleSession).localAppToolPolicy).toBe(contract.LocalAppToolPolicy.CLIENT_ONLY);

    const instructions = { runId: "vis-run-1", callId: "update", instructions: "Use short sentences" };
    const effort = (value: string) => host!.application.callLocalAgent({ call: { format: 1, runId: "vis-run-1", callId: "effort-" + value,
      commandJson: encodeHostedAgentValue({ kind: "set_effort", effort: value }) } }, appHeaders);
    await expect(effort("unavailable")).rejects.toThrow();
    await effort("high");
    await effort("high");
    expect(setEffort).toHaveBeenCalledExactlyOnceWith("high", expect.any(Object));
    await host.application.setLocalAgentInstructions(instructions, appHeaders);
    await host.application.setLocalAgentInstructions(instructions, appHeaders);
    await expect(host.application.setLocalAgentInstructions({ ...instructions, instructions: "Another value" }, appHeaders)).rejects.toThrow();
    expect(closeHostedRun).not.toHaveBeenCalled();
    const prompt = {
      call: {
        format: 1, runId: "vis-run-1", callId: "msg-1",
        commandJson: encodeHostedAgentValue({
          kind: "send", durableFence: false,
          input: { text: "Draft status summary", images: [], files: [], mentions: [], disposition: "prompt" }
        })
      }
    };
    await host.application.callLocalAgent(prompt, appHeaders);
    await host.application.callLocalAgent(prompt, appHeaders);
    expect(host.applied).toEqual(["Use short sentences"]);
    expect(closeHostedRun).toHaveBeenCalledTimes(1);
    expect(host.store.listEvents({ sessionId }).flatMap(e => e.payload.type === "message_complete" ? [[e.payload.role, e.payload.blocks]] : []))
      .toEqual([["user", [{ kind: "text", text: "Draft status summary" }]], ["assistant", [{ kind: "text", text: "Report ready" }]]]);
    await host.application.setLocalAgentInstructions({ runId: "vis-run-1", callId: "clear" }, appHeaders);
    await host.application.callLocalAgent({ call: { ...prompt.call, callId: "msg-2" } }, appHeaders);
    expect(host.applied).toEqual(["Use short sentences", undefined]);
    expect(closeHostedRun).toHaveBeenCalledTimes(2);

    // The LocalAgent owns its Blob IDs. Only verified bytes from this exact
    // call can become permanent artifacts of the visible task.
    const blob = (id: string, bytes: Buffer, mimeType: string, fileName: string) => ({
      id, sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.length, mimeType, fileName
    });
    const image = blob("source-photo", original, "image/png", "photo.png");
    const note = Buffer.from("notes");
    const document = blob("source-document", note, "text/plain", "notes.txt");
    let cursor = 0n;
    const withAttachments = async (callId: string, text = "", corrupt = false) => {
      const request = { call: { ...prompt.call, callId, commandJson: encodeHostedAgentValue({
        kind: "send", durableFence: false, input: { text, disposition: "prompt", mentions: [],
          images: [{ blob: image, alt: "Portrait" }], files: [{ blob: document }] }
      }) } };
      const pending = host!.application.callLocalAgent(request, appHeaders).then(() => true, () => false);
      for (const [expected, bytes] of [[image, original], [document, corrupt ? Buffer.from("other") : note]] as const) {
        let frame;
        do {
          const { result } = await host!.application.pollLocalAgents({ poll: { format: 1, cursors: [{ runId: "vis-run-1", after: cursor }] } },
            { ...appHeaders, timeoutMs: 3_000 });
          const run = result!.runs[0]!;
          cursor = run.cursor;
          frame = JSON.parse(new TextDecoder().decode(run.framesJson)).find((item: { payload: { kind: string } }) => item.payload.kind === "request");
          if (!frame && await Promise.race([pending, Promise.resolve("pending")]) !== "pending") throw new Error("Missing attachment request");
        } while (!frame);
        expect(frame.payload.request.input).toMatchObject({ operation: "input.blob", blob: expected, offset: 0, maximum: bytes.length });
        const reply = { reply: { format: 1, runId: "vis-run-1", requestId: frame.payload.id,
          resultJson: encodeHostedAgentValue({ ok: true, value: { data: bytes.toString("base64") } }) } };
        if (callId === "takeover" && expected === document) {
          await host!.sessionHost.takeOverLocalAgentVisibleSession(sessionId);
          // A cancelled exchange still acknowledges delivery. The original
          // send must fail and the late bytes must never reach the adapter.
          expect(await pending).toBe(false);
          expect((await host!.application.replyLocalAgent(reply, appHeaders)).result?.format).toBe(1);
          expect(host!.applied).toEqual(["Use short sentences", undefined, undefined]);
          return;
        }
        await host!.application.replyLocalAgent(reply, appHeaders);
      }
      expect(await pending).toBe(!corrupt && text !== "decline");
      if (!corrupt && !text) await host!.application.callLocalAgent(request, appHeaders);
    };
    const messages = () => host!.store.listEvents({ sessionId }).flatMap(e => e.payload.type === "message_complete" ? [e.payload] : []);
    await withAttachments("corrupt", "", true);
    await withAttachments("declined", "decline");
    expect(messages()).toHaveLength(4);
    expect(host.store.listArtifacts({ sessionId })).toHaveLength(0);
    await withAttachments("accepted");
    expect(host.applied).toEqual(["Use short sentences", undefined, undefined]);
    expect(messages()).toHaveLength(6);
    expect(messages().slice(-2)).toMatchObject([{ role: "user", blocks: [
      { kind: "image", alt: "Portrait", blob: { sha256: image.sha256 } },
      { kind: "artifact", label: "notes.txt", blob: { sha256: document.sha256 } }
    ] }, { role: "assistant" }]);
    const records = host.store.listArtifacts({ sessionId });
    expect(records).toHaveLength(2);
    for (const record of records) {
      expect([image.id, document.id]).not.toContain(record.blob.id);
      expect((await host.artifacts.readBlob(record.blob)).data).toEqual(record.blob.sha256 === image.sha256 ? original : note);
    }

    // Manual permission mode edits are rejected while local app owns the session.
    await expect(host.sessionHost.applySessionSettings(sessionId, { permissionMode: "auto" }))
      .rejects.toThrow(/local application controls permissions/iu);
    expect(permissionApplied).toBe("ask");

    // User takeover closes the local-app run, releases the lock, and restores permission edits.
    await withAttachments("takeover");
    expect(messages()).toHaveLength(6);
    expect(host.store.listArtifacts({ sessionId })).toHaveLength(2);
    expect(host.sessionHost.hasLocalAgentVisibleRuntime(sessionId)).toBe(false);
    expect(mapSession(deps, host.store.getSession(sessionId)).localAppToolPolicy).toBe(contract.LocalAppToolPolicy.UNSPECIFIED);
    await host.sessionHost.applySessionSettings(sessionId, { permissionMode: "auto" });
    expect(permissionApplied).toBe("auto");

    // Open a second run with mcpEnabled: true -> NATIVE policy, released on closeLocalAgent.
    await host.application.openLocalAgent({
      open: {
        format: 1,
        openJson: encodeHostedAgentValue({
          runId: "vis-run-2", nativeSessionId: "local-vis-2", start: "create", sessionId: "task", targetId: "workspace",
          generation: 1, backendId: "native", providerId: "provider", modelId: "model", permissionMode: "ask", fastMode: false,
          workspace: { platform: process.platform, shell: "sh", isGitRepository: false, mcpEnabled: true }
        })
      }
    }, appHeaders);
    const second = host.store.listSessions().find(item => item.descriptor.id !== sessionId)!;
    expect(mapSession(deps, second).localAppToolPolicy).toBe(contract.LocalAppToolPolicy.NATIVE);
    await host.application.closeLocalAgent({ close: { format: 1, runId: "vis-run-2" } }, appHeaders);
    expect(mapSession(deps, host.store.getSession(second.descriptor.id)).localAppToolPolicy).toBe(contract.LocalAppToolPolicy.UNSPECIFIED);

    for (const decision of [contract.LocalAgentAccessDecision.ONCE, contract.LocalAgentAccessDecision.ALWAYS]) {
      const displayName = "From review " + decision;
      const access = await host.application.requestLocalAgentAccess({ application: { clientId: "visible.app", displayName } });
      await host.desktop.decideDesktopLocalAgentAccess({ requestId: access.requestId, decision, createVisibleSessions: true }, { headers });
      const grant = await host.application.readLocalAgentAccess({ requestId: access.requestId, claim: access.claim });
      const credentials = { headers: { authorization: `LocalAgent ${grant.grantId}.${grant.token}` } };
      expect(grant).toMatchObject({ singleRun: decision === contract.LocalAgentAccessDecision.ONCE, createVisibleSessions: true });
      holdNativeStartup = grant.singleRun;
      await host.application.openLocalAgent({ open: { format: 1, openJson: encodeHostedAgentValue({
        runId: "from-review", nativeSessionId: "review", start: "create", sessionId: "task", targetId: "workspace",
        generation: 1, backendId: "native", providerId: "provider", modelId: "model", permissionMode: "ask", fastMode: false,
        workspace: { platform: process.platform, shell: "sh", isGitRepository: false }
      }) } }, credentials);
      const visible = host.store.listSessions().find(item => item.descriptor.title === displayName)!;
      expect(mapSession(deps, visible).localAppToolPolicy).toBe(contract.LocalAppToolPolicy.CLIENT_ONLY);
      const nativeSessions = () => new HostedAgentStore(host!.store).list().filter(record =>
        record.owner.authorityId === "local-application:" + grant.grantId);
      if (grant.singleRun) {
        expect(nativeSessions()).toHaveLength(1);
        expect(nativeSessions()[0]!.binding).toBeUndefined();
      }
      await host.sessionHost.takeOverLocalAgentVisibleSession(visible.descriptor.id);
      expect(host.sessionHost.hasLocalAgentVisibleRuntime(visible.descriptor.id)).toBe(false);
      const list = host.application.listLocalAgentModels({}, credentials);
      if (grant.singleRun) {
        expect(nativeSessions()).toEqual([]);
        await expect(list).rejects.toMatchObject({ code: Code.Unauthenticated });
      }
      else await expect(list).resolves.toMatchObject({ backends: [{ backendId: "native" }] });
    }
  } finally {
    await host?.close();
    if (dirname(root) !== parent || !basename(root).startsWith("joko-local-agent-visible-") || await realpath(root) !== root) throw new Error("Unsafe test cleanup.");
    await rm(root, { recursive: true, force: true });
  }
});
