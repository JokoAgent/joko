import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { fastifyConnectPlugin } from "@connectrpc/connect-fastify";
import Fastify from "fastify";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { BackendAdapter, NativeSessionBinding, ProviderModel } from "@joko/core";
import { OperationalStore } from "@joko/store";
import { expect, it, vi } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { createHostedAgentConnectService } from "./hosted-agent-connect-service.js";
import { HostedAgentRuntime, type HostedAgentBackendCreation } from "./hosted-agent-runtime.js";
import { encodeHostedAgentValue } from "./hosted-agent-wire.js";
import { LocalAgentApplications, registerLocalAgentServices } from "./local-agent-service.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { SessionHost } from "./session-host.js";
import { mapSession, type ConnectServiceDependencies } from "./connect-services.js";

it("keeps independently approved same-name applications isolated through a native host restart and revocation", async () => {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "joko-local-agent-"));
  const database = join(root, "node.db");
  const hostKey = "k".repeat(43);
  const model: ProviderModel = { providerId: "provider", modelId: "model", displayName: "Model", api: "openai-completions",
    contextWindow: 32768, maxOutputTokens: 1024, supportsImages: false, thinkingLevels: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const sends = vi.fn(async () => {});
  const resumes = vi.fn<(binding: NativeSessionBinding) => void>();
  const homes: string[] = [];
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
    await registerLocalAgentServices(server, new LocalAgentApplications({ store, connections, runtime, now: () => now }), false);
    await server.register(fastifyConnectPlugin, { routes: router => {
      router.service(contract.HostedAgentService, createHostedAgentConnectService(runtime.connectOptions()));
    } });
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const transport = createConnectTransport({ baseUrl: origin, httpVersion: "1.1", useBinaryFormat: true });
    return { connections, runtime, application: createClient(contract.LocalAgentService, transport),
      desktop: createClient(contract.DesktopLocalAgentService, transport), hosted: createClient(contract.HostedAgentService, transport),
      close: async () => { await server.close(); await runtime.close(); store.close(); } };
  };
  let host: Awaited<ReturnType<typeof start>> | undefined;
  try {
    host = await start();
    const owner = host.connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
      defaultDeviceName: "Local desktop", platform: process.platform, appVersion: "0.1.0", desktopHostAuthKey: hostKey });
    const headers = { authorization: `Bearer ${owner.authKey}`, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${hostKey}` };
    host.connections.confirmTrustedDesktopConnection(owner.connection.id, owner.authKey);
    const request = (clientId: string) => host!.application.requestLocalAgentAccess({ application: { clientId, displayName: "Local reports" } });
    const read = (value: contract.RequestLocalAgentAccessResponse) => host!.application.readLocalAgentAccess({ requestId: value.requestId, claim: value.claim });
    const decide = (value: contract.RequestLocalAgentAccessResponse, allow: boolean) =>
      host!.desktop.decideDesktopLocalAgentAccess({ requestId: value.requestId, allow }, { headers });
    const [first, second, rejected, cancelled, expired] = await Promise.all([
      request("reports.first"), request("reports.second"), request("reports.denied"), request("reports.cancelled"), request("reports.expired")
    ]);
    expect((await read(first)).state).toBe(contract.LocalAgentAccessState.PENDING);
    await expect(host.desktop.decideDesktopLocalAgentAccess({ requestId: first.requestId, allow: true },
      { headers: { authorization: headers.authorization } })).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(host.application.readLocalAgentAccess({ requestId: first.requestId, claim: second.claim })).rejects.toMatchObject({ code: Code.NotFound });
    await decide(first, true);
    await decide(second, true);
    await decide(rejected, false);
    expect(await read(rejected)).toMatchObject({ state: contract.LocalAgentAccessState.DENIED, token: "" });
    await host.application.cancelLocalAgentAccess({ requestId: cancelled.requestId, claim: cancelled.claim });
    await expect(decide(cancelled, true)).rejects.toMatchObject({ code: Code.NotFound });
    const [a, b] = await Promise.all([read(first), read(second)]);
    now = Number(expired.expiresAtUnixMs);
    await expect(decide(expired, true)).rejects.toMatchObject({ code: Code.NotFound });
    const credentials = (grant: contract.ReadLocalAgentAccessResponse) =>
      ({ headers: { authorization: `LocalAgent ${grant.grantId}.${grant.token}` } });
    expect(a.grantId).not.toBe(b.grantId);
    const directory = await host.desktop.listDesktopLocalAgents({}, { headers });
    expect(directory.requests).toHaveLength(0);
    expect(directory.grants.map(grant => grant.application?.clientId).sort()).toEqual(["reports.first", "reports.second"]);
    expect(JSON.stringify(directory.grants, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(a.token);
    await expect(host.hosted.getHostedAgentSettings({}, credentials(a))).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(host.desktop.listDesktopLocalAgents({}, credentials(a))).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(await host.application.listLocalAgentModels({}, credentials(a))).toMatchObject({ backends: [{ backendId: "native" }] });

    const open = (runId: string, start: "create" | "resume") => ({
      open: { format: 1, openJson: encodeHostedAgentValue({ runId, nativeSessionId: "local-task", start, sessionId: "task", targetId: "workspace",
        generation: 1, backendId: "native", providerId: "provider", modelId: "model", permissionMode: "ask", fastMode: false,
        workspace: { platform: process.platform, shell: "sh", isGitRepository: false } }) }
    });
    const state = (runId: string) => ({ call: { format: 1, runId, callId: "read", commandJson: encodeHostedAgentValue({ kind: "state" }) } });
    await host.application.openLocalAgent(open("shared-name", "create"), credentials(a));
    await host.application.callLocalAgent(state("shared-name"), credentials(a));
    await expect(host.application.callLocalAgent(state("shared-name"), credentials(b))).rejects.toMatchObject({ code: Code.Unavailable });
    await host.application.openLocalAgent(open("shared-name", "create"), credentials(b));
    await host.application.callLocalAgent(state("shared-name"), credentials(b));
    expect(homes).toHaveLength(2);
    expect(homes[0]).not.toBe(homes[1]);
    const send = { call: { format: 1, runId: "shared-name", callId: "message-1", commandJson: encodeHostedAgentValue({
      kind: "send", durableFence: false, input: { text: "Summarize this report.", images: [], files: [], mentions: [], disposition: "prompt" }
    }) } };
    await host.application.callLocalAgent(send, credentials(a));
    await host.application.callLocalAgent(send, credentials(a));
    expect(sends).toHaveBeenCalledTimes(1);

    await host.close();
    host = undefined;
    host = await start();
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
  } finally {
    await host?.close();
    if (dirname(root) !== parent || !basename(root).startsWith("joko-local-agent-") || await realpath(root) !== root) throw new Error("Unsafe test cleanup.");
    await rm(root, { recursive: true, force: true });
  }
});

it("creates visible sessions when enabled, locks manual permission changes, and releases policy on user takeover", async () => {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "joko-local-agent-visible-"));
  const database = join(root, "node.db");
  const artifactsRoot = join(root, "artifacts");
  const hostKey = "v".repeat(43);
  const model: ProviderModel = {
    providerId: "provider", modelId: "model", displayName: "Model", api: "openai-completions",
    contextWindow: 32768, maxOutputTokens: 1024, supportsImages: false, thinkingLevels: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  };
  let permissionApplied = "ask";
  const closeHostedRun = vi.fn(async () => {});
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
      const sessionHost = new SessionHost(store, new ArtifactStore({ rootDirectory: artifactsRoot, repository: new OperationalArtifactRepository(store), ingestRoots: [root] }), [adapter]);
      let runs = 0;
      const runtime = new HostedAgentRuntime({
        store, root, connections, artifactCapacityBytes: 1_024,
        factories: [{
          backendId: "native", isolatedGuests: () => true, models: () => [model], providerIds: () => ["provider"],
          create: () => ({
            id: "native", hostedExecutionCapabilities: { toolsOnSource: true, isolatedGuests: true },
            createSession: async () => ({ opaqueRef: `hosted-${++runs}`, nativeSessionId: `hosted-${runs}`, generation: 1 }),
            resumeSession: async (binding: NativeSessionBinding) => ({
              binding, streaming: false, providerId: "provider", modelId: "model", fastMode: false, permissionMode: "ask"
            }),
            inspectSession: async (binding: unknown) => ({ binding }),
            send: async () => {},
            closeSession: closeHostedRun,
            dispose: async () => {}
          } as unknown as BackendAdapter)
        }]
      });
      const server = Fastify();
      await registerLocalAgentServices(server, new LocalAgentApplications({ store, connections, runtime, sessionHost }), false);
      const origin = await server.listen({ host: "127.0.0.1", port: 0 });
      const transport = createConnectTransport({ baseUrl: origin, httpVersion: "1.1", useBinaryFormat: true });
      return {
        store, connections, runtime, sessionHost,
        application: createClient(contract.LocalAgentService, transport),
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
    const req = await host.application.requestLocalAgentAccess({ application: { clientId: "visible.app", displayName: "Visible App" } });
    await host.desktop.decideDesktopLocalAgentAccess({ requestId: req.requestId, allow: true }, { headers });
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

    // Sending input via local app records visible user message.
    await host.application.callLocalAgent({
      call: {
        format: 1, runId: "vis-run-1", callId: "msg-1",
        commandJson: encodeHostedAgentValue({
          kind: "send", durableFence: false,
          input: { text: "Draft status summary", images: [], files: [], mentions: [], disposition: "prompt" }
        })
      }
    }, appHeaders);
    expect(host.store.listEvents({ sessionId }).some(e => e.payload.type === "message_complete" && e.payload.role === "user")).toBe(true);

    // Manual permission mode edits are rejected while local app owns the session.
    await expect(host.sessionHost.applySessionSettings(sessionId, { permissionMode: "auto" }))
      .rejects.toThrow(/local application controls permissions/iu);
    expect(permissionApplied).toBe("ask");

    // User takeover closes the local-app run, releases the lock, and restores permission edits.
    await host.sessionHost.takeOverLocalAgentVisibleSession(sessionId);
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
  } finally {
    await host?.close();
    if (dirname(root) !== parent || !basename(root).startsWith("joko-local-agent-visible-") || await realpath(root) !== root) throw new Error("Unsafe test cleanup.");
    await rm(root, { recursive: true, force: true });
  }
});
