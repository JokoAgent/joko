import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { mkdtemp } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import { CodexBackendAdapter } from "@joko/adapter-codex";
import { PiBackendAdapter } from "@joko/adapter-pi";
import { createGhCliTokenSource, GhCliCommandError, parseCodeHostPullRequestReference } from "@joko/code-host";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { OperationService, RemoteHostAuthenticationMode, RemoteHostService, RemoteHostStatus, SshKeyService } from "@joko/contracts";
import { SshKeyManager, type ResolvedAgentAuthConnectorRequest } from "@joko/remote-ssh";
import { OperationalStore, StaleGenerationError, VoiceDictionaryPeerStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  availableBackendProviderIds,
  composeCodeHostProviders,
  composeSessionContextDefaultsResolver,
  createOrchestratorApplication,
  providerUsageMoneyKind
} from "./application.js";
import { BackendInstanceRegistry } from "./backend-instance-registry.js";
import { loadConfig, type OrchestratorConfig } from "./config.js";
import { MAKER_MEMORY_PROVIDER_ID } from "./maker-memory.js";
import { ManagedProviderProxy } from "./managed-provider-proxy.js";
import { portableProviderFastPolicies, writeProviderFastPolicies } from "./provider-fast-policy.js";
import { createInternalServer, createPublicServer } from "./server.js";
import { VoiceDictionaryPeerManager } from "./voice-dictionary-peer-manager.js";
import { VoiceDictionarySyncRepository } from "./voice-dictionary-sync-repository.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("Orchestrator application composition", () => {
  it("binds the Pi subscription Fast preference to the current native account catalog", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-pi-speed-"));
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const workspace = join(root, "workspace"), dataDirectory = join(root, "data");
    await mkdir(workspace);
    const app = await createOrchestratorApplication({
      host: "127.0.0.1", port: 0, internalPort: 4327,
      publicOrigin: "http://127.0.0.1", internalOrigin: "http://127.0.0.1:4327",
      dataDirectory, databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true, allowInsecureLan: false, lanDiscoveryEnabled: false, voiceDictionaryLanDiscoveryEnabled: false,
      codexExecutable: join(root, "missing-codex"), piAgentHome: join(dataDirectory, "pi"),
      workspace: { id: "workspace-pi-speed", root: workspace, displayName: "Pi Fast", trusted: true },
      artifactDirectory: join(dataDirectory, "artifacts"), webDirectory: join(root, "no-web-build"), corsOrigins: []
    });
    cleanups.push(() => app.close());
    const key = { backendId: "pi", providerId: "openai-codex" };
    const descriptor = () => app.store.getBackend(key.backendId).descriptor;
    const eligible = () => app.providerGroups!.service.supportsFastPolicy(key);
    const rows = () => portableProviderFastPolicies(app.store, [descriptor()]).entries;
    const models = () => app.sessionHost.listSelectableTaskModels("pi").filter(model => model.providerId === key.providerId);
    const providers = app.providers!;
    const credential = { type: "oauth", access: "fixture-speed-access", refresh: "fixture-speed-refresh",
      expires: Date.now() + 3_600_000, accountId: "fixture-speed-identity" };
    const login = async () => {
      await providers.writeNativeCredential({ providerId: key.providerId, serializedCredential: JSON.stringify(credential),
        expiresAt: credential.expires, expectedCatalogGeneration: providers.generation });
      await app.refreshPiGeneration!();
    };
    expect(eligible()).toBe(false);
    await login();
    expect(providers.get("pi", key.providerId)).toMatchObject({ kind: "subscription", authenticationState: "authenticated" });
    expect(models().some(model => model.supportsFastMode)).toBe(true);
    expect(eligible()).toBe(true);
    expect(rows()).toMatchObject([key]);
    expect(rows()[0]?.allowFast).toBeUndefined();
    expect(descriptor().providers?.filter(row => row.providerId === key.providerId)).toMatchObject([{ accessKind: "subscription" }]);
    expect(JSON.stringify(descriptor())).not.toContain("fixture-speed-");
    const off = { ...key, allowFast: false };
    expect(writeProviderFastPolicies(app.store, [off], false).appliedFields).toBe(1);
    expect(models().length).toBeGreaterThan(0);
    expect(models().every(model => !model.supportsFastMode && !model.supportsUltrafastMode)).toBe(true);
    expect(await providers.deleteNativeCredential(key.providerId)).toBe(true);
    await app.refreshPiGeneration!();
    expect(eligible()).toBe(false);
    expect(rows()).toEqual([]);
    expect(() => writeProviderFastPolicies(app.store, [{ ...key, allowFast: true }], false)).toThrow(/unavailable/);
    await login();
    expect(rows()).toMatchObject([off]);
    expect(models().length).toBeGreaterThan(0);
    expect(models().every(model => !model.supportsFastMode)).toBe(true);
  }, 90_000);

  it("omits ordinary Maker Memory from a restored Pi runtime after the owner disables Pi memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-pi-memory-"));
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const workspace = join(root, "workspace");
    const dataDirectory = join(root, "data");
    await mkdir(workspace);
    const config: OrchestratorConfig = {
      host: "127.0.0.1", port: 0, internalPort: 4327,
      publicOrigin: "http://127.0.0.1", internalOrigin: "http://127.0.0.1:4327",
      dataDirectory, databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true, allowInsecureLan: false, lanDiscoveryEnabled: false, voiceDictionaryLanDiscoveryEnabled: false,
      codexExecutable: join(root, "missing-codex"), piAgentHome: join(dataDirectory, "pi"),
      workspace: { id: "workspace-pi-memory", root: workspace, displayName: "Pi Memory", trusted: true },
      artifactDirectory: join(dataDirectory, "artifacts"), webDirectory: join(root, "no-web-build"), corsOrigins: []
    };
    const application = await createOrchestratorApplication(config);
    cleanups.push(() => application.close());
    const providerId = "pi-memory-fixture";
    const modelId = "memory-test";
    await application.providers!.upsert({
      backendId: "pi", credentialOrigin: "http://127.0.0.1:1", displayName: "Pi memory fixture", enabled: true,
      kind: "local_keyless", credentialBindings: {}, supportsLogin: false, supportsLogout: false, supportsRefresh: false,
      provider: { id: providerId, baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", keyless: true,
        models: [{ id: modelId, contextWindow: 32_000, maxTokens: 4_000, input: ["text"] }] }
    });
    await application.refreshPiGeneration?.();
    const server = await createPublicServer(application);
    cleanups.push(() => server.close());
    server.log.level = "silent";
    const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
    const challenge = application.connections.issuePairing("Pi memory owner");
    const paired = application.connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Pi memory owner" });
    const operations = createClient(OperationService, createConnectTransport({
      baseUrl, httpVersion: "1.1", defaultTimeoutMs: 20_000,
      interceptors: [next => request => {
        request.header.set("authorization", `Bearer ${paired.authKey}`);
        return next(request);
      }]
    }));
    const targetId = config.workspace.id;
    const memory = application.makerMemory!;
    const preference = memory.personal.write({ kind: "user", name: "pi-preference", title: "Language",
      description: "Pi owner index marker", body: "Personal details stay out of the index." });
    const entry = memory.write(targetId, { kind: "project", name: "report-style", title: "Report style",
      description: "Curated startup index marker", body: "Keep reports concise." });
    const indexEntries = Array.from({ length: 12 }, (_, index) => memory.write(targetId, {
      kind: "project", name: `full-index-${index}`, title: `Index ${index}`, description: "目录描述".repeat(25), body: "Durable fact."
    }));
    const router = application.mcpRouter!;
    const snapshots = vi.spyOn(router, "createPiBridgeSnapshot");
    cleanups.push(async () => { snapshots.mockRestore(); });
    const { sessionId } = (await application.sessionHost.createSession({
      operationId: "pi-memory-task", connection: paired.connection, targetId, title: "Memory preference task",
      providerId, modelId, fastMode: false, permissionMode: "ask", planMode: false
    })).value;
    const original = application.store.getSession(sessionId).descriptor.binding;
    // Seed the original native file without sending a Provider request.
    await writeFile(original.opaqueRef, `${JSON.stringify({
      type: "session", version: 3, id: original.nativeSessionId, timestamp: new Date().toISOString(), cwd: workspace
    })}\n`);
    const startupPrompt = async (generation: number): Promise<string> => {
      const runtimeId = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
      const generationRoot = join(config.piAgentHome, "generations");
      const runtimePath = join("runtime", `${runtimeId}-g${generation}`, "append-system-prompt.md");
      const paths = (await readdir(generationRoot, { recursive: true })).filter(path => path.endsWith(runtimePath));
      expect(paths).toHaveLength(1);
      return readFile(join(generationRoot, paths[0]!), "utf8");
    };
    const readCurated = (generation: number) => {
      const index = snapshots.mock.calls.findIndex(([input]) => input.sessionId === sessionId && input.expectedPiGeneration === generation);
      const result = snapshots.mock.results[index];
      if (result?.type !== "return") throw new Error("The Pi runtime has no scoped tool grant.");
      return router.executeBridgeCall({ authorization: `Bearer ${result.value.mcpBridge.token}`, requestId: randomUUID(),
        sessionId, targetId, generation, serverId: MAKER_MEMORY_PROVIDER_ID, toolName: "memory_read", arguments: { entry_id: entry.id } });
    };
    const initialPrompt = await startupPrompt(original.generation);
    expect(initialPrompt).toContain(preference.description);
    expect(initialPrompt.indexOf(preference.id)).toBeLessThan(initialPrompt.indexOf(entry.id));
    expect(initialPrompt).not.toContain(preference.body);
    expect(initialPrompt.match(/# Maker Memory/gu)).toHaveLength(1);
    expect(initialPrompt).toContain(entry.description);
    for (const item of [entry, ...indexEntries]) expect(initialPrompt).toContain(`(id: ${item.id})`);
    const updated = await operations.submitOperation({
      operationId: "disable-pi-memory", connectionId: paired.connection.id,
      mutation: { payload: { case: "updateMemorySettings", value: { patch: { backendId: "pi", backendEnabled: false } } } }
    });
    expect(updated.operation?.error).toBeUndefined();
    expect(memory.enabledForBackend("pi")).toBe(false);
    await expect(readCurated(original.generation)).resolves.toMatchObject({ isError: false,
      details: { mcpStructuredContent: { entry: { id: entry.id, body: entry.body } } } });

    await application.sessionHost.restart(sessionId);
    const restored = application.store.getSession(sessionId).descriptor.binding;
    expect(restored).toMatchObject({ ...original, generation: original.generation + 1 });
    expect(await startupPrompt(restored.generation)).not.toContain(entry.description);
    expect(await startupPrompt(restored.generation)).not.toContain(preference.description);
    await expect(readCurated(restored.generation)).rejects.toThrow("MCP server is not present in this Pi runtime snapshot.");
    expect(memory.read(targetId, entry.id)).toEqual(entry);
  }, 60_000);

  it("reports a stale startup interaction as operational data corruption before probing a Backend", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-stale-interaction-"));
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const config = loadConfig({ JOKO_DATA_DIR: join(root, "data"), JOKO_WORKSPACE_ROOT: workspace,
      JOKO_ALLOW_INSECURE_LOOPBACK: "1", JOKO_LAN_DISCOVERY: "0", JOKO_VOICE_DICTIONARY_LAN_DISCOVERY: "0" });
    const stale = new StaleGenerationError(1, 2);
    const dismiss = vi.spyOn(OperationalStore.prototype, "dismissStartupInteractions").mockImplementationOnce(() => { throw stale; });
    const probe = vi.spyOn(PiBackendAdapter.prototype, "describe");
    try {
      await expect(createOrchestratorApplication(config)).rejects.toMatchObject({
        name: "OperationalStoreCorruptionError", phase: "startup", cause: stale
      });
      expect(probe).not.toHaveBeenCalled();
    } finally { dismiss.mockRestore(); probe.mockRestore(); }
  });

  it("dismisses old interactions before probing and keeps a healthy Backend and the connection service available when Pi initialization fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-pi-unavailable-"));
    const workspace = join(root, "workspace"), dataDirectory = join(root, "data");
    await mkdir(workspace, { recursive: true });
    const config: OrchestratorConfig = {
      host: "127.0.0.1", port: 4318, internalPort: 4317,
      publicOrigin: "http://127.0.0.1:4318", internalOrigin: "http://127.0.0.1:4317",
      dataDirectory, databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true, allowInsecureLan: false, lanDiscoveryEnabled: false, voiceDictionaryLanDiscoveryEnabled: false,
      piAgentHome: join(dataDirectory, "pi"), artifactDirectory: join(dataDirectory, "artifacts"),
      workspace: { id: "workspace-healthy-backend", root: workspace, displayName: "Healthy Backend", trusted: true },
      webDirectory: join(root, "no-web-build"), corsOrigins: []
    };
    const previous = new OperationalStore(config.databasePath);
    try {
      previous.upsertBackend({ id: "previous", displayName: "Previous Backend", adapterKind: "fixture", instanceGeneration: 1,
        version: "fixture", health: "healthy", installationState: "installed", authenticationState: "not_required",
        capabilities: new Map(), models: [], tools: [], diagnostics: [] });
      previous.upsertTarget({ id: "previous-project", backendId: "previous", displayName: "Previous project", workspaceRoot: workspace,
        trusted: true, managed: false });
      previous.createSession({ id: "previous-task", backendId: "previous", targetId: "previous-project", title: "Previous task",
        binding: { opaqueRef: "previous-native", generation: 1 }, pinned: false, archived: false, permissionMode: "ask", planMode: true,
        fastMode: false, createdAt: 1, updatedAt: 1 });
      previous.openInteraction({ sessionId: "previous-task", generation: 1, traceId: "before-restart", payload:
        { id: "previous-plan", kind: "plan_review", title: "Review plan", markdown: "Review the plan.", choices: ["execute", "stay"] } });
      expect(previous.findSessionAttention("previous-task")?.unread).toBe(true);
    } finally { previous.close(); }
    const reservations = vi.spyOn(OperationalStore.prototype, "reserveBackendInstanceGeneration");
    const failure = "controlled Pi session directory provisioning failure";
    let observedAtProbe: { status: string; unread: boolean; sameRevision: boolean } | undefined;
    const failPi = vi.spyOn(PiBackendAdapter.prototype, "describe").mockImplementationOnce(async () => {
      const owner = reservations.mock.contexts[0];
      if (!(owner instanceof OperationalStore)) throw new Error("The Backend probe ran before the Store reserved its generation.");
      const interaction = owner.getInteraction("previous-plan");
      const attention = owner.getSessionAttention(interaction.sessionId);
      observedAtProbe = { status: interaction.status, unread: attention.unread, sameRevision: interaction.revision === attention.revision };
      throw new Error(failure);
    });
    const healthyCodex = vi.spyOn(CodexBackendAdapter.prototype, "describe").mockResolvedValue({
      id: "codex", adapterKind: "codex", instanceGeneration: 1, displayName: "Codex", version: "fixture",
      health: "healthy", installationState: "installed", authenticationState: "not_required",
      capabilities: new Map(), models: [], tools: [], diagnostics: []
    });
    let application: Awaited<ReturnType<typeof createOrchestratorApplication>> | undefined;
    let server: Awaited<ReturnType<typeof createPublicServer>> | undefined;
    try {
      application = await createOrchestratorApplication(config);
      expect(failPi).toHaveBeenCalledTimes(1);
      await expect(failPi.mock.results[0]!.value).rejects.toThrow(failure);
      expect(observedAtProbe).toEqual({ status: "dismissed", unread: false, sameRevision: true });
      expect(application.store.getBackend("pi").descriptor).toMatchObject({ health: "unavailable",
        error: { code: "BACKEND_INSTANCE_INITIALIZATION_FAILED", retryable: true } });
      expect(application.store.getBackend("codex").descriptor.health).toBe("healthy");
      expect(application.adapters.some((adapter) => adapter.id === "codex")).toBe(true);
      expect(application.adapters.some((adapter) => adapter.id === "pi")).toBe(false);
      expect(application.store.getTarget("workspace-healthy-backend:codex").descriptor.backendId).toBe("codex");
      await expect(application.refreshPiGeneration?.()).resolves.toBeUndefined();
      server = await createPublicServer(application);
      server.log.level = "silent";
      expect((await server.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
      const challenge = application.connections.issuePairing("Pi unavailable observer");
      expect(application.connections.completePairing({ challengeId: challenge.id, code: challenge.code,
        connectionName: "Pi unavailable observer" }).authKey).not.toBe("");
      await application.restartBackend("pi");
      expect(application.store.getBackend("pi").descriptor).toMatchObject({ health: "healthy", instanceGeneration: 2 });
    } finally {
      reservations.mockRestore(); failPi.mockRestore(); healthyCodex.mockRestore();
      await server?.close();
      await application?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 30_000);

  it("restores only opted-in Hosts through the persisted service and authenticated Connect watch after restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-host-autoconnect-"));
    const dataDirectory = join(root, "data");
    const workspace = join(root, "workspace");
    if (process.platform === "win32") {
      await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; $acl = New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true, $false); $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); [System.IO.Directory]::SetAccessControl($env:JOKO_HOST_STARTUP_FIXTURE, $acl)"], {
        windowsHide: true, env: { ...process.env, JOKO_HOST_STARTUP_FIXTURE: root }
      });
    }
    await mkdir(workspace, { recursive: true });
    const config: OrchestratorConfig = {
      host: "127.0.0.1", port: 0, internalPort: 4327,
      publicOrigin: "http://127.0.0.1", internalOrigin: "http://127.0.0.1:4327",
      dataDirectory, databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true, allowInsecureLan: false, lanDiscoveryEnabled: false,
      voiceDictionaryLanDiscoveryEnabled: false,
      codexExecutable: join(root, "missing-codex"), piAgentHome: join(dataDirectory, "pi"),
      workspace: { id: "workspace-autoconnect", root: workspace, displayName: "Auto connect", trusted: true },
      artifactDirectory: join(dataDirectory, "artifacts"), webDirectory: join(root, "no-web-build"), corsOrigins: []
    };
    const capabilities = {
      commandExecution: false, processStreaming: false, fileTransfer: false,
      interactiveTerminal: false, tcpForwarding: false
    };
    let releaseConnection = (): void => undefined;
    const connectionGate = new Promise<void>((resolve) => { releaseConnection = resolve; });
    const closeConnection = vi.fn(async () => undefined);
    let expectedPublicKey = "";
    const connect = vi.fn(async (request: ResolvedAgentAuthConnectorRequest) => {
      expect(request.authentication.kind).toBe("agent_key");
      if (request.authentication.kind !== "agent_key") throw new Error("Startup must use the selected agent identity.");
      expect(Buffer.from(request.authentication.publicKey).toString()).toBe(expectedPublicKey);
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(1, 2, 3) });
      request.onAuthenticating();
      await connectionGate;
      return { capabilities, close: closeConnection };
    });
    const agentCommand = vi.fn(async (): Promise<never> => { throw new Error("Startup must not load or change the SSH agent."); });
    const dependencies = () => ({
      sshKeys: new SshKeyManager({ directory: join(root, "ssh"), agentCommand }),
      remoteSshConnector: { capabilities, connect },
      remoteSshConfig: {
        importHosts: async () => [],
        read: async (): Promise<never> => { throw new Error("The startup journey must not read SSH config."); },
        upsert: async (): Promise<never> => { throw new Error("The startup journey must not edit SSH config."); },
        remove: async (): Promise<never> => { throw new Error("The startup journey must not edit SSH config."); }
      }
    });
    let application = await createOrchestratorApplication(config, dependencies());
    let server = await createPublicServer(application);
    server.log.level = "silent";
    let baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
    const challenge = application.connections.issuePairing("Host startup observer");
    const paired = application.connections.completePairing({
      challengeId: challenge.id, code: challenge.code, connectionName: "Host startup observer"
    });
    const transport = () => createConnectTransport({
      baseUrl, httpVersion: "1.1", defaultTimeoutMs: 10_000,
      interceptors: [next => request => {
        request.header.set("authorization", `Bearer ${paired.authKey}`);
        return next(request);
      }]
    });
    const client = () => createClient(RemoteHostService, transport());
    const watchAbort = new AbortController();
    try {
      const targetId = config.workspace.id;
      const keyClient = createClient(SshKeyService, transport());
      const key = (await keyClient.generateSshKey({ name: "startup_identity", comment: "Isolated startup test" }, { timeoutMs: 60_000 })).key!;
      expectedPublicKey = (await keyClient.readSshPublicKey({ keyId: key.id, expectedFingerprint: key.sha256Fingerprint }, { timeoutMs: 30_000 })).publicKey;
      const host = (await client().createRemoteHost({
        requestId: "host-startup-opt-in", targetId, hostId: "automatic-host",
        hostname: "automatic.example.test", user: "fixture", port: 22,
        authenticationMode: RemoteHostAuthenticationMode.NODE_KEY,
        nodeKey: { id: key.id, expectedFingerprint: key.sha256Fingerprint }
      })).host!;
      await client().createRemoteHost({
        requestId: "host-startup-manual", targetId, hostId: "manual-host",
        hostname: "manual.example.test", user: "fixture", port: 22,
        authenticationMode: RemoteHostAuthenticationMode.SYSTEM_AGENT
      });
      const optedIn = (await client().setRemoteHostAutoConnect({
        targetId, hostId: host.hostId, expectedHostRevision: host.revision,
        expectedAutoConnectRevision: host.autoConnectRevision, enabled: true
      })).host!;
      expect(optedIn).toMatchObject({ autoConnect: true, autoConnectRevision: { value: 2n }, revision: host.revision });
      expect(connect).not.toHaveBeenCalled();
      await server.close();
      await application.close();

      // Reopen the actual Store and production composition, not a copied catalog.
      application = await createOrchestratorApplication(config, dependencies());
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce(), { timeout: 30_000, interval: 100 });
      expect(connect.mock.calls[0]![0].hostname).toBe("automatic.example.test");
      server = await createPublicServer(application);
      server.log.level = "silent";
      baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
      const stream = client().watchRemoteHosts({ targetId }, { signal: watchAbort.signal });
      const iterator = stream[Symbol.asyncIterator]();
      const initial = await iterator.next();
      expect(initial.value?.update.case).toBe("snapshot");
      if (initial.value?.update.case !== "snapshot") throw new Error("The Host watch returned no initial snapshot.");
      expect(initial.value.update.value.hosts).toContainEqual(expect.objectContaining({
        hostId: "automatic-host", autoConnect: true, autoConnectRevision: expect.objectContaining({ value: 2n }),
        status: expect.objectContaining({ state: RemoteHostStatus.AUTHENTICATING })
      }));
      expect(initial.value.update.value.hosts).toContainEqual(expect.objectContaining({
        hostId: "manual-host", autoConnect: false,
        status: expect.objectContaining({ state: RemoteHostStatus.DISCONNECTED })
      }));
      const next = iterator.next();
      releaseConnection();
      const ready = await next;
      expect(ready.value).toMatchObject({
        sequence: 2n, update: { case: "change", value: { host: {
          hostId: "automatic-host", autoConnect: true, status: { state: RemoteHostStatus.READY }
        } } }
      });
      await application.remoteHosts!.startAutoConnect();
      expect(connect).toHaveBeenCalledOnce();
      expect((await client().getRemoteHost({ targetId, hostId: "automatic-host" })).host)
        .toMatchObject({ autoConnect: true, autoConnectRevision: { value: 2n }, status: { state: RemoteHostStatus.READY } });
    } finally {
      releaseConnection();
      watchAbort.abort();
      await server.close();
      await application.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
    expect(closeConnection).toHaveBeenCalledOnce();
    expect(agentCommand).not.toHaveBeenCalled();
  }, 90_000);

  it("uses a managed Provider catalog only for its declaring Backend and isolates native Provider state", () => {
    const provider = (
      providerId: string,
      authenticationState: "authenticated" | "not_required" | "signed_out"
    ) => ({
      providerId,
      displayName: providerId,
      api: "test",
      authenticationState,
      loginMethods: [],
      supportsLogin: false,
      supportsLogout: false,
      supportsRefresh: true,
      supportsModelRefresh: true
    });
    const managedCatalog = [
      { provider: { id: "managed-authenticated" }, enabled: true, authenticationState: "authenticated" as const },
      { provider: { id: "managed-keyless" }, enabled: true, authenticationState: "not_required" as const },
      { provider: { id: "managed-disabled" }, enabled: false, authenticationState: "authenticated" as const },
      { provider: { id: "managed-signed-out" }, enabled: true, authenticationState: "signed_out" as const },
      { provider: { id: "managed-route-disabled" }, enabled: true, authenticationState: "authenticated" as const }
    ].map((entry) => ({ ...entry, backendId: "managed" }));
    managedCatalog.push({ backendId: "other", provider: { id: "foreign-only" }, enabled: true, authenticationState: "authenticated" });
    const managedBackend = availableBackendProviderIds({
      id: "managed",
      providers: [provider("native-authenticated", "authenticated"), provider("managed-disabled", "authenticated")],
      capabilities: new Map([["provider.managed_catalog", {
        key: "provider.managed_catalog",
        supported: true
      }]])
    }, managedCatalog, (providerId) => providerId !== "managed-route-disabled");
    const signedOutNativeBackend = availableBackendProviderIds({
      id: "native",
      capabilities: new Map(),
      providers: [
        provider("shared-provider", "signed_out")
      ]
    }, managedCatalog);
    const authenticatedNativeBackend = availableBackendProviderIds({
      id: "native",
      capabilities: new Map(),
      providers: [
        provider("shared-provider", "authenticated"),
        provider("local", "not_required"),
        provider("native-route-disabled", "authenticated")
      ]
    }, [{ backendId: "managed", provider: { id: "shared-provider" }, enabled: false, authenticationState: "signed_out" }],
    (providerId) => providerId !== "native-route-disabled");

    expect(managedBackend).toEqual(new Set(["managed-authenticated", "managed-keyless", "native-authenticated"]));
    expect(signedOutNativeBackend).toEqual(new Set());
    expect(authenticatedNativeBackend).toEqual(new Set(["shared-provider", "local"]));
  });

  it("classifies usage money only through the exact Backend's managed Provider catalog", () => {
    const classify = (
      managedCatalog: boolean,
      kind?: "managed" | "api_key" | "oauth" | "subscription" | "local_keyless" | "custom_endpoint"
    ) =>
      providerUsageMoneyKind({
        list: backendId => {
          expect(backendId).toBe("owned-backend");
          return kind === undefined ? [] : [{ backendId, provider: { id: "provider" }, kind } as never];
        }
      }, {
        id: "owned-backend",
        adapterKind: "pi",
        models: [],
        capabilities: managedCatalog
          ? new Map([["provider.managed_catalog", { key: "provider.managed_catalog", supported: true }]])
          : new Map()
      }, "provider");

    expect(classify(true, "subscription")).toBe("subscription-value");
    expect(classify(true, "api_key")).toBe("actual-cost");
    expect(classify(true, "managed")).toBe("actual-cost");
    expect(classify(true, "local_keyless")).toBe("reference-value");
    expect(classify(true)).toBe("reference-value");
    // A native Backend can advertise the same Provider/model IDs. It does not
    // inherit metered or subscription provenance from another Backend's catalog.
    expect(classify(false, "api_key")).toBe("reference-value");
    expect(classify(false, "subscription")).toBe("reference-value");
  });

  it("refreshes a granted workbench project immediately after the host GitHub sign-in", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-workbench-login-"));
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const workspace = join(root, "project");
    await mkdir(workspace);
    const git = promisify(execFile);
    await git("git", ["-C", workspace, "init"]);
    await git("git", ["-C", workspace, "remote", "add", "origin", "https://github.com/acme/work.git"]);
    vi.stubEnv("GH_CONFIG_DIR", join(root, "gh"));
    cleanups.push(async () => { vi.unstubAllEnvs(); });
    let signedIn = false;
    const credentials = createGhCliTokenSource({
      now: () => 1_000,
      command: async () => {
        if (!signedIn) throw new GhCliCommandError("notSignedIn");
        return Buffer.from("workbench-fixture-token\n");
      },
      loginCommand: async () => { signedIn = true; }
    });
    const originalFetch = globalThis.fetch;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== "https://api.github.com") return originalFetch(input, init);
      if (new Headers(init?.headers).get("authorization") !== "Bearer workbench-fixture-token") return new Response(null, { status: 401 });
      if (url.pathname === "/user") return Response.json({ login: "reviewer" });
      const assigned = url.pathname === "/search/issues" && url.searchParams.get("q") === "repo:acme/work is:open is:issue assignee:reviewer";
      return Response.json({ items: assigned ? [{ number: 7, title: "Assigned work", html_url: "https://github.com/Acme/Work/issues/7" }] : [] });
    });
    cleanups.push(async () => { fetch.mockRestore(); });
    const config = loadConfig({ JOKO_DATA_DIR: join(root, "data"), JOKO_WORKSPACE_ROOT: workspace,
      JOKO_ALLOW_INSECURE_LOOPBACK: "1", JOKO_LAN_DISCOVERY: "0", JOKO_VOICE_DICTIONARY_LAN_DISCOVERY: "0" });
    const app = await createOrchestratorApplication(config, { codeHostCredentials: credentials });
    cleanups.push(() => app.close());
    const providerId = "workbench-fixture", modelId = "review";
    await app.providers!.upsert({ backendId: "pi", credentialOrigin: "", displayName: "Workbench fixture", enabled: true,
      kind: "local_keyless", credentialBindings: {}, supportsLogin: false, supportsLogout: false, supportsRefresh: false,
      provider: { id: providerId, baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", keyless: true,
        models: [{ id: modelId, contextWindow: 16_384, maxTokens: 1_024 }] } });
    await app.refreshPiGeneration!();
    const partner = await app.partners!.createPartner({ requestId: randomUUID(), expectedDirectoryRevision: app.partners!.directory().state.revision,
      displayName: "Reviewer", avatar: "mint-crane", identitySource: "Review the project.", templateId: "general", usesDirectoryDefaults: false,
      capabilities: { modelChain: [{ backendId: "pi", providerId, modelId, fastMode: false }], permissionMode: "ask", planMode: false } });
    const workbench = app.partnerWorkbenches!;
    const initial = await workbench.readState(partner.id);
    const granted = await workbench.addProject(initial.owner, initial.state.revision, workspace);
    expect(granted.briefs[0]?.codeHost.unavailable).toBe("no_credential");
    await app.codeHostCredentials!.signIn(new AbortController().signal, () => {}, () => {});
    const refreshed = await workbench.readState(partner.id);
    expect(refreshed.briefs[0]?.codeHost.issues).toMatchObject([{ number: 7, title: "Assigned work" }]);
    signedIn = false;
    credentials.invalidate();
    expect((await workbench.readState(partner.id)).briefs[0]?.codeHost).toMatchObject({ unavailable: "no_credential", issues: [] });
  }, 60_000);

  it("installs the fixed public code-host capability unless composition explicitly overrides it", () => {
    const defaults = composeCodeHostProviders(undefined);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]?.supports({
      key: "github.com/acme/widgets#42",
      host: "github.com",
      repositoryOwner: "acme",
      repositoryName: "widgets",
      number: 42,
      webUrl: "https://github.com/acme/widgets/pull/42"
    })).toBe(true);
    expect(defaults[0]?.supports({
      key: "github.com.evil.example/acme/widgets#42",
      host: "github.com.evil.example",
      repositoryOwner: "acme",
      repositoryName: "widgets",
      number: 42,
      webUrl: "https://github.com.evil.example/acme/widgets/pull/42"
    })).toBe(false);

    const ownerFencedDefaults = composeCodeHostProviders(undefined, {
      authorize: () => ({ sessionOwnerId: "session-a", referenceKey: "github.com/acme/widgets#42", ownerRevision: "1" }),
      isCurrent: () => true
    });
    expect(ownerFencedDefaults).toHaveLength(3);
    expect(ownerFencedDefaults[0]?.minimumTimeToLiveMs).toBe(60_000);
    expect(ownerFencedDefaults[1]?.supports({ key: "gitlab.com/acme/widgets#42", host: "gitlab.com", repositoryOwner: "acme",
      repositoryName: "widgets", number: 42, webUrl: "https://gitlab.com/acme/widgets/-/merge_requests/42" })).toBe(true);
    expect(ownerFencedDefaults[2]?.minimumTimeToLiveMs).toBe(60 * 60_000);

    const replacement = {
      capability: "code-host.pull-request" as const,
      supports: () => false,
      getPullRequest: async () => ({
        state: "open" as const,
        draft: false,
        title: "Application provider",
        headBranch: "feature/application-provider"
      })
    };
    expect(composeCodeHostProviders([replacement])).toEqual([replacement]);
    expect(composeCodeHostProviders([])).toEqual([]);
  });

  it("dispatches context defaults through capability-neutral Adapter registrations", () => {
    const resolve = composeSessionContextDefaultsResolver([
      {
        adapter: { id: "fixture-alpha" },
        resolve: () => ({ autoCompaction: false, autoRetry: true })
      },
      {
        adapter: { id: "fixture-beta" },
        resolve: ({ targetId }) => ({ autoRetry: targetId === "target-enabled" })
      }
    ]);

    expect(resolve({ sessionId: "session-a", backendId: "fixture-alpha", targetId: "target-a" }))
      .toEqual({ autoCompaction: false, autoRetry: true });
    expect(resolve({ sessionId: "session-b", backendId: "fixture-beta", targetId: "target-enabled" }))
      .toEqual({ autoRetry: true });
    expect(resolve({ sessionId: "session-c", backendId: "fixture-unknown", targetId: "target-a" }))
      .toBeUndefined();
  });

  it("retries exact candidate cleanup when post-provision initialization fails before Host ownership", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-initialization-cleanup-"));
    const workspace = join(root, "workspace");
    const dataDirectory = join(root, "data");
    await mkdir(workspace, { recursive: true });
    await mkdir(dataDirectory, { recursive: true });
    await writeFile(join(dataDirectory, "workspace-snapshots"), "blocks the snapshot directory");
    const config: OrchestratorConfig = {
      host: "127.0.0.1",
      port: 4218,
      internalPort: 4217,
      publicOrigin: "http://127.0.0.1:4218",
      internalOrigin: "http://127.0.0.1:4217",
      dataDirectory,
      databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true,
      allowInsecureLan: false,
      lanDiscoveryEnabled: false,
      codexExecutable: join(root, "missing-codex"),
      piAgentHome: join(dataDirectory, "pi"),
      workspace: { id: "workspace-initialization-cleanup", root: workspace, displayName: "Cleanup", trusted: true },
      artifactDirectory: join(dataDirectory, "artifacts"),
      webDirectory: join(root, "no-web-build"),
      corsOrigins: []
    };
    const probeCandidate = vi.spyOn(CodexBackendAdapter.prototype, "describe")
      .mockRejectedValue(new Error("controlled candidate probe failure"));
    const disposeCandidate = vi.spyOn(CodexBackendAdapter.prototype, "dispose")
      .mockRejectedValue(new Error("controlled candidate dispose failure"));
    const forceDisposeCandidate = vi.spyOn(CodexBackendAdapter.prototype, "forceDispose")
      .mockRejectedValue(new Error("controlled candidate force-dispose failure"));
    const closeProviderProxy = vi.spyOn(ManagedProviderProxy.prototype, "close");
    const closeDictionaryPeers = vi.spyOn(VoiceDictionaryPeerManager.prototype, "close");
    const closeDictionary = vi.spyOn(VoiceDictionarySyncRepository.prototype, "close");
    const closeDictionaryPeerStore = vi.spyOn(VoiceDictionaryPeerStore.prototype, "close");

    try {
      await expect(createOrchestratorApplication(config))
        .rejects.toThrow("Orchestrator initialization failed and cleanup remained incomplete.");
      expect(disposeCandidate).toHaveBeenCalledTimes(4);
      expect(forceDisposeCandidate).toHaveBeenCalledTimes(4);
      expect(closeProviderProxy).toHaveBeenCalledOnce();
      expect(closeDictionaryPeers).toHaveBeenCalled();
      expect(closeDictionary).toHaveBeenCalled();
      expect(closeDictionaryPeerStore).toHaveBeenCalled();
      expect(closeDictionaryPeers.mock.invocationCallOrder[0])
        .toBeLessThan(closeDictionary.mock.invocationCallOrder[0]!);
      expect(closeDictionary.mock.invocationCallOrder[0])
        .toBeLessThan(closeDictionaryPeerStore.mock.invocationCallOrder[0]!);
    } finally {
      probeCandidate.mockRestore();
      disposeCandidate.mockRestore();
      forceDisposeCandidate.mockRestore();
      closeProviderProxy.mockRestore();
      closeDictionaryPeers.mockRestore();
      closeDictionary.mockRestore();
      closeDictionaryPeerStore.mockRestore();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 20_000);

  it("composes a private dictionary peer identity, preserves its sole dictionary owner across restart, and closes its peer manager before SQLite", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-dictionary-peers-"));
    const workspace = join(root, "workspace");
    const dataDirectory = join(root, "data");
    await mkdir(workspace, { recursive: true });
    const config: OrchestratorConfig = {
      host: "127.0.0.1", port: 4328, internalPort: 4327,
      publicOrigin: "http://127.0.0.1:4328", internalOrigin: "http://127.0.0.1:4327",
      dataDirectory, databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true, allowInsecureLan: false, lanDiscoveryEnabled: false,
      voiceDictionaryLanDiscoveryEnabled: false,
      codexExecutable: join(root, "missing-codex"), piAgentHome: join(dataDirectory, "pi"),
      workspace: { id: "workspace-dictionary-peers", root: workspace, displayName: "Dictionary", trusted: true },
      artifactDirectory: join(dataDirectory, "artifacts"), webDirectory: join(root, "no-web-build"), corsOrigins: []
    };
    let application = await createOrchestratorApplication(config);
    cleanups.push(async () => { await application.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
    const manager = application.voiceDictionaryPeers!;
    const dictionary = application.voiceDictionary!;
    expect(manager.status()).toMatchObject({ available: true, enabled: false, nodeId: application.serverId, phase: "off" });
    expect(manager.status().fingerprint).not.toBe(application.contactSync?.status().fingerprint);
    const fingerprint = manager.status().fingerprint;
    const reader = new DatabaseSync(join(dataDirectory, "voice-dictionary-peers.db"), { readOnly: true });
    let sealed: string;
    try {
      const identity = reader.prepare("SELECT sealed_key_json FROM dictionary_peer_identity").get()!;
      sealed = identity["sealed_key_json"] as string;
      expect(JSON.parse(sealed)).toMatchObject({ algorithm: "aes-256-gcm", ciphertext: expect.any(String) });
    } finally { reader.close(); }
    const exposed = JSON.stringify({ settings: application.store.listSettings(), diagnostics: application.store.listDiagnostics(), status: manager.status() },
      (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
    expect(exposed).not.toContain(JSON.parse(sealed)["ciphertext"]);
    dictionary.setEnabled(dictionary.snapshot().revision, true);
    await manager.syncNow();
    dictionary.addManualTerm(dictionary.snapshot().revision, "Durable application term");
    const snapshot = dictionary.snapshot();
    const closeManager = vi.spyOn(manager, "close");
    const closeDictionary = vi.spyOn(dictionary, "close");
    const closePrivateStore = vi.spyOn(VoiceDictionaryPeerStore.prototype, "close");
    const closeOperationalStore = vi.spyOn(application.store, "close");
    try {
      await application.close();
      expect(closeManager).toHaveBeenCalledOnce();
      expect(closeDictionary).toHaveBeenCalledOnce();
      expect(closePrivateStore).toHaveBeenCalledOnce();
      expect(closeManager.mock.invocationCallOrder[0]).toBeLessThan(closePrivateStore.mock.invocationCallOrder[0]!);
      expect(closeManager.mock.invocationCallOrder[0]).toBeLessThan(closeDictionary.mock.invocationCallOrder[0]!);
      expect(closeDictionary.mock.invocationCallOrder[0]).toBeLessThan(closePrivateStore.mock.invocationCallOrder[0]!);
      expect(closePrivateStore.mock.invocationCallOrder[0]).toBeLessThan(closeOperationalStore.mock.invocationCallOrder[0]!);
    } finally { closeManager.mockRestore(); closeDictionary.mockRestore(); closePrivateStore.mockRestore(); closeOperationalStore.mockRestore(); }
    application = await createOrchestratorApplication(config);
    expect(application.voiceDictionaryPeers!.status()).toMatchObject({ available: true, enabled: true, fingerprint });
    expect(application.voiceDictionary!.snapshot()).toEqual(snapshot);
    await application.voiceDictionaryPeers!.syncNow();
  }, 20_000);

  it("finalizes retained Backend cleanup owners after current Adapters and before native dependencies", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-close-candidate-cleanup-"));
    const workspace = join(root, "workspace");
    const dataDirectory = join(root, "data");
    await mkdir(workspace, { recursive: true });
    const config: OrchestratorConfig = {
      host: "127.0.0.1",
      port: 4268,
      internalPort: 4267,
      publicOrigin: "http://127.0.0.1:4268",
      internalOrigin: "http://127.0.0.1:4267",
      dataDirectory,
      databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true,
      allowInsecureLan: false,
      lanDiscoveryEnabled: false,
      codexExecutable: join(root, "missing-codex"),
      piAgentHome: join(dataDirectory, "pi"),
      workspace: { id: "workspace-close-candidate-cleanup", root: workspace, displayName: "Cleanup", trusted: true },
      artifactDirectory: join(dataDirectory, "artifacts"),
      webDirectory: join(root, "no-web-build"),
      corsOrigins: []
    };
    const application = await createOrchestratorApplication(config);
    const disposeCurrent = vi.spyOn(application.sessionHost, "dispose");
    const retryRetained = vi.spyOn(BackendInstanceRegistry.prototype, "disposeRetainedCleanups")
      .mockRejectedValueOnce(new Error("Backend retained cleanup remained unconfirmed."));
    const closeProviderProxy = vi.spyOn(ManagedProviderProxy.prototype, "close");
    const closeStore = vi.spyOn(application.store, "close");

    try {
      await expect(application.close()).rejects.toThrow("Backend retained cleanup remained unconfirmed.");
      expect(disposeCurrent).toHaveBeenCalledOnce();
      expect(retryRetained).toHaveBeenCalledOnce();
      expect(closeProviderProxy).toHaveBeenCalledOnce();
      expect(closeStore).toHaveBeenCalledOnce();
      expect(disposeCurrent.mock.invocationCallOrder[0])
        .toBeLessThan(retryRetained.mock.invocationCallOrder[0]!);
      expect(retryRetained.mock.invocationCallOrder[0])
        .toBeLessThan(closeProviderProxy.mock.invocationCallOrder[0]!);
      expect(closeProviderProxy.mock.invocationCallOrder[0])
        .toBeLessThan(closeStore.mock.invocationCallOrder[0]!);
    } finally {
      disposeCurrent.mockRestore();
      retryRetained.mockRestore();
      closeProviderProxy.mockRestore();
      closeStore.mockRestore();
      await application.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 20_000);

  it("boots the managed provisioning stack and rotates Pi without moving native sessions", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-"));
    const workspace = join(root, "workspace");
    const dataDirectory = join(root, "data");
    await mkdir(workspace, { recursive: true });
    const config: OrchestratorConfig = {
      host: "127.0.0.1",
      port: 4318,
      internalPort: 4317,
      publicOrigin: "http://127.0.0.1:4318",
      internalOrigin: "http://127.0.0.1:4317",
      dataDirectory,
      databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true,
      allowInsecureLan: false,
      lanDiscoveryEnabled: false,
      codexExecutable: join(root, "missing-codex"),
      piAgentHome: join(dataDirectory, "pi"),
      workspace: { id: "workspace-test", root: workspace, displayName: "Fixture", trusted: true },
      artifactDirectory: join(dataDirectory, "artifacts"),
      webDirectory: join(root, "no-web-build"),
      corsOrigins: []
    };

    const application = await createOrchestratorApplication(config);
    const durableServerId = application.serverId;
    cleanups.push(async () => {
      await application.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });

    expect(application.credentials?.list()).toEqual([]);
    const pull = parseCodeHostPullRequestReference("https://github.com/acme/widgets/pull/42");
    const merge = parseCodeHostPullRequestReference("https://gitlab.com/acme/widgets/-/merge_requests/42");
    if (!pull || !merge) throw new Error("Code-host fixture links did not parse.");
    expect(application.codeHostProviders?.map(provider => provider.supports(pull))).toEqual([true, false, true]);
    expect(application.codeHostProviders?.map(provider => provider.supports(merge))).toEqual([false, true, false]);
    expect(application.providers?.list().map((item) => item.provider.id)).toEqual(expect.arrayContaining([
      "openai-codex",
      "github-copilot"
    ]));
    expect(application.mcpRouter?.list()).toEqual([]);
    expect(application.mcpRouter?.toolPolicyDeclarations()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "joko-contacts-tools", productDefaultEnabled: true })
    ]));
    const contactBridgeTools = application.mcpRouter?.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4317/internal/mcp",
      targetId: "workspace-test"
    }).mcpBridge.tools.filter((tool) => tool.serverId === "joko_contacts");
    expect(contactBridgeTools?.map((tool) => ({ name: tool.name, permission: tool.requiresPermission }))).toEqual([
      { name: "call_sensitive_tool", permission: true },
      { name: "call_tool", permission: false },
      { name: "list_tools", permission: false }
    ]);
    expect(application.partners?.listPartners()).toEqual([]);
    expect(application.partners?.directory().state).toMatchObject({ activeCount: 0, archivedCount: 0, errorCount: 0 });
    expect(application.piResources?.list()).toEqual([]);
    expect(application.skillMarket?.snapshot()).toEqual({ revision: 0n, sources: [], recoveredFromCorruption: false });
    expect(application.skillMarketSync?.listPolicies()).toEqual([]);
    expect(application.skillMarketSync?.listJobs()).toEqual([]);
    expect(application.skillPublication?.list()).toEqual([]);
    expect((await stat(join(dataDirectory, "skill-market"))).isDirectory()).toBe(true);
    expect((await stat(join(dataDirectory, "skill-publications", ".working"))).isDirectory()).toBe(true);
    expect(application.extensionSources?.snapshot()).toEqual({ revision: 0n, sources: [], recoveredFromCorruption: false });
    expect((await stat(join(dataDirectory, "extension-sources"))).isDirectory()).toBe(true);
    expect(application.extensionPackagePublisher?.list()).toEqual([]);
    expect(application.extensionPackagePublisher?.recoveredFromCorruption).toBe(false);
    expect((await stat(join(dataDirectory, "extension-package-exports", ".working"))).isDirectory()).toBe(true);
    const adapter = application.adapters[0];
    expect(adapter).toBeInstanceOf(PiBackendAdapter);
    expect(application.adapters.map((item) => item.id)).toEqual(["pi", "codex", "claude-code"]);
    expect(application.store.listBackends().map((item) => item.descriptor.id)).toEqual(
      expect.arrayContaining(["pi", "codex", "claude-code"])
    );
    expect(application.store.listTargets().map((item) => item.descriptor)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "workspace-test", backendId: "pi" }),
      expect.objectContaining({ id: "workspace-test:codex", backendId: "codex" }),
      expect.objectContaining({ id: "workspace-test:claude-code", backendId: "claude-code" })
    ]));
    expect(application.remoteBackendRuntimeSetup?.supportsTarget("workspace-test:codex")).toBe(true);
    expect(application.remoteBackendRuntimeSetup?.supportsTarget("workspace-test")).toBe(false);
    expect(application.remoteBackendRuntimeSetup?.supportsTarget("workspace-test:claude-code")).toBe(true);
    expect(application.store.getBackend("pi").descriptor).toMatchObject({
      instanceGeneration: 1,
      health: "healthy"
    });
    expect(application.store.getBackend("pi").descriptor.capabilities.get("input.mention")?.options)
      .toContain("session");
    expect(application.store.getBackend("codex").descriptor).toMatchObject({
      instanceGeneration: 1,
      health: "unavailable",
      installationState: "not_installed",
      error: { code: "CODEX_NOT_INSTALLED" }
    });
    expect(application.store.getBackend("claude-code").descriptor).toMatchObject({
      instanceGeneration: 1,
      installationState: "installed"
    });
    expect(application.store.getBackend("claude-code").descriptor.providerRuntimeSupport).toMatchObject({
      protocols: ["anthropic-messages", "openai-responses", "openai-completions"],
      fields: expect.arrayContaining(["model_limits"])
    });
    const claudeCapabilities = application.store.getBackend("claude-code").descriptor.capabilities;
    expect(claudeCapabilities.get("memory.native")?.supported).toBe(true);
    expect(claudeCapabilities.get("memory.native")?.options).toEqual(["reset_local"]);
    expect(claudeCapabilities.get("workspace.extra_dirs")?.supported).toBe(true);
    expect(claudeCapabilities.get("workspace.derive")?.supported).toBe(true);
    expect(claudeCapabilities.get("runtime.resources")).toMatchObject({
      supported: true,
      options: ["skill", "prompt"]
    });
    expect(claudeCapabilities.get("input.mention")?.options).toContain("resource");
    expect(claudeCapabilities.get("session.ai_rename")?.supported).toBe(true);
    expect(claudeCapabilities.get("tool.browser")?.supported).toBe(false);
    expect(claudeCapabilities.get("tool.computer")?.supported).toBe(false);
    expect(claudeCapabilities.get("tool.android")?.supported).toBe(false);
    const firstCodex = application.adapters.find((item) => item.id === "codex");
    await expect(application.restartBackend("codex")).rejects.toThrow("failed validation");
    expect(application.store.getBackend("codex").descriptor.instanceGeneration).toBe(1);
    expect(application.store.getBackendInstanceGenerationAuthority("codex")).toMatchObject({
      currentGeneration: 1,
      highWaterGeneration: 2
    });
    expect(application.adapters.find((item) => item.id === "codex")).toBe(firstCodex);
    expect((await stat(join(config.piAgentHome, "sessions"))).isDirectory()).toBe(true);
    expect(await (adapter as PiBackendAdapter).listNativeSessions()).toEqual([]);

    application.store.setSetting("service", "orchestrator", "settings.pi.pi", {
      autoCompaction: false,
      autoCompactionThresholdPercent: 70,
      autoRetry: false,
      steeringMode: 2,
      followUpMode: 1
    });
    await expect(application.refreshPiGeneration?.()).resolves.toBeUndefined();
    await expect(application.refreshPiGeneration?.()).resolves.toBeUndefined();
    expect(application.store.getBackend("pi").descriptor.capabilities.get("input.mention")?.options)
      .toContain("session");
    const generationRoots = await readdir(join(config.piAgentHome, "generations"), { withFileTypes: true });
    expect(generationRoots.filter((entry) => entry.isDirectory() && entry.name.startsWith("runtime-"))).toHaveLength(1);
    const generationFiles = await readdir(join(config.piAgentHome, "generations"), { recursive: true });
    const generatedSettings = await Promise.all(generationFiles
      .filter((path) => path.endsWith("settings.json"))
      .map((path) => readFile(join(config.piAgentHome, "generations", path), "utf8")));
    expect(generatedSettings).toHaveLength(1);
    expect(generatedSettings.some((body) => {
      const value = JSON.parse(body) as Record<string, unknown>;
      return value["steeringMode"] === "one-at-a-time" && value["followUpMode"] === "all" &&
        (value["compaction"] as Record<string, unknown> | undefined)?.["enabled"] === false &&
        (value["compaction"] as Record<string, unknown> | undefined)?.["reserveTokens"] === 0 &&
        (value["compaction"] as Record<string, unknown> | undefined)?.["thresholdPercent"] === undefined &&
        (value["retry"] as Record<string, unknown> | undefined)?.["enabled"] === false;
    })).toBe(true);
    const generatedModels = await Promise.all(generationFiles
      .filter((path) => path.endsWith("models.json"))
      .map((path) => readFile(join(config.piAgentHome, "generations", path), "utf8")));
    expect(generatedModels.length).toBeGreaterThan(0);
    expect(generatedModels.every((body) => {
      const value = JSON.parse(body) as { providers?: Readonly<Record<string, unknown>> };
      return Object.keys(value.providers ?? {}).length === 0;
    })).toBe(true);
    expect(application.store.listBackends()).toHaveLength(3);
    const backendModels = application.store.getBackend("pi").descriptor.models;
    expect(backendModels).toEqual([]);
    expect(application.store.listTargets()).toHaveLength(3);

    const challenge = application.connections.issuePairing("test owner");
    const paired = application.connections.completePairing({
      challengeId: challenge.id,
      code: challenge.code,
      connectionName: "Test client"
    });
    const ticket = application.credentials!.createUploadTicket({
      kind: "api_key",
      connectionId: paired.connection.id
    });
    const server = await createPublicServer(application);
    const internalServer = await createInternalServer(application);
    server.log.level = "silent";
    internalServer.log.level = "silent";
    cleanups.push(() => server.close());
    cleanups.push(() => internalServer.close());
    expect((await server.inject({ method: "POST", url: "/internal/mcp", payload: {} })).statusCode).toBe(404);
    expect((await internalServer.inject({ method: "POST", url: "/internal/mcp", payload: {} })).statusCode).toBe(400);
    expect((await server.inject({ method: "POST", url: "/internal/pi-native-auth", payload: {} })).statusCode).toBe(404);
    expect((await internalServer.inject({ method: "POST", url: "/internal/pi-native-auth", payload: {} })).statusCode).toBe(400);
    expect((await server.inject({ method: "GET", url: "/healthz", remoteAddress: "203.0.113.10" })).statusCode).toBe(403);
    const desktopPreflight = await server.inject({
      method: "OPTIONS",
      url: "/healthz",
      headers: { origin: "joko://app", "access-control-request-method": "GET" }
    });
    expect(desktopPreflight.statusCode).toBe(204);
    expect(desktopPreflight.headers["access-control-allow-origin"]).toBe("joko://app");
    expect(desktopPreflight.headers["access-control-allow-credentials"]).toBeUndefined();
    const desktopConnectPreflight = await server.inject({
      method: "OPTIONS",
      url: "/joko.v1.WorkspaceService/ListWorkspaceEntries",
      headers: {
        origin: "joko://app",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,connect-protocol-version,content-type,traceparent,x-joko-client-version,x-joko-extension-main-view-keepalive"
      }
    });
    expect(desktopConnectPreflight.statusCode).toBe(204);
    expect(desktopConnectPreflight.headers["access-control-allow-origin"]).toBe("joko://app");
    expect(desktopConnectPreflight.headers["access-control-allow-methods"]).toContain("POST");
    expect(desktopConnectPreflight.headers["access-control-allow-headers"]).toBe(
      "authorization, content-type, connect-protocol-version, connect-timeout-ms, traceparent, x-joko-client-version, x-joko-isolated-document, if-match, x-joko-extension-main-view-keepalive"
    );
    const disabledLanCors = await server.inject({
      method: "OPTIONS",
      url: "/healthz",
      headers: { origin: "http://192.168.1.30:4319", "access-control-request-method": "GET" }
    });
    expect(disabledLanCors.headers["access-control-allow-origin"]).toBeUndefined();
    const missingExtensionSurface = await server.inject({
      method: "GET",
      url: `/v1/extensions/main-views/extension_surface_${"a".repeat(32)}/${"b".repeat(64)}/index.html`
    });
    expect(missingExtensionSurface.statusCode).toBe(404);
    expect(missingExtensionSurface.headers["access-control-allow-origin"]).toBe("null");
    expect(missingExtensionSurface.headers["x-frame-options"]).toBeUndefined();
    expect(missingExtensionSurface.headers["content-security-policy"]).toContain("frame-ancestors *");
    expect(missingExtensionSurface.headers["content-security-policy"]).toContain("connect-src 'none'");
    const lanServer = await createPublicServer({
      ...application,
      config: {
        ...config,
        allowInsecureLan: true,
        corsOrigins: ["http://192.168.1.30:4319"]
      }
    });
    lanServer.log.level = "silent";
    cleanups.push(() => lanServer.close());
    expect((await lanServer.inject({ method: "GET", url: "/healthz", remoteAddress: "192.168.1.30" })).statusCode).toBe(200);
    const corsPreflight = await lanServer.inject({
      method: "OPTIONS",
      url: "/healthz",
      remoteAddress: "192.168.1.30",
      headers: {
        origin: "http://192.168.1.30:4319",
        "access-control-request-method": "GET"
      }
    });
    expect(corsPreflight.statusCode).toBe(204);
    expect(corsPreflight.headers["access-control-allow-origin"]).toBe("http://192.168.1.30:4319");
    expect(corsPreflight.headers["access-control-allow-credentials"]).toBeUndefined();
    const unlistedLanCors = await lanServer.inject({
      method: "OPTIONS", url: "/healthz", remoteAddress: "192.168.1.30",
      headers: { origin: "http://192.168.1.99:8080", "access-control-request-method": "GET" }
    });
    expect(unlistedLanCors.headers["access-control-allow-origin"]).toBeUndefined();
    const emptyAllowlistServer = await createPublicServer({ ...application,
      config: { ...config, allowInsecureLan: true, corsOrigins: [] } });
    emptyAllowlistServer.log.level = "silent";
    cleanups.push(() => emptyAllowlistServer.close());
    const emptyAllowlistCors = await emptyAllowlistServer.inject({
      method: "OPTIONS", url: "/healthz", remoteAddress: "192.168.1.30",
      headers: { origin: "http://192.168.1.30:4319", "access-control-request-method": "GET" }
    });
    expect(emptyAllowlistCors.headers["access-control-allow-origin"]).toBeUndefined();
    const rejectedPublicCors = await lanServer.inject({
      method: "OPTIONS",
      url: "/healthz",
      remoteAddress: "192.168.1.30",
      headers: { origin: "http://example.com:4319", "access-control-request-method": "GET" }
    });
    expect(rejectedPublicCors.headers["access-control-allow-origin"]).toBeUndefined();
    const removedLocalPairing = await server.inject({
      method: "POST",
      url: "/v1/local/pairing",
      headers: { "x-joko-local-pairing": "1", "content-type": "application/json" },
      payload: { label: "Desktop recovery", deviceName: "Desktop", deviceKind: "desktop" }
    });
    expect(removedLocalPairing.statusCode).toBe(404);
    const upload = await server.inject({
      method: "PUT",
      url: `/v1/credentials/upload/${ticket.credentialUploadTicketId}`,
      headers: { authorization: `Bearer ${paired.authKey}`, "content-type": "application/octet-stream" },
      payload: Buffer.from("fixture-secret")
    });
    expect(upload.statusCode).toBe(204);
    const credential = await application.credentials!.commitUpload({
      credentialUploadTicketId: ticket.credentialUploadTicketId,
      credentialReferenceId: "cred_fixture_route",
      displayName: "Fixture route credential",
      kind: "api_key",
      connectionId: paired.connection.id
    });
    expect(application.credentials!.resolve(credential.credentialReferenceId)).toBe("fixture-secret");
    const unauthorized = await server.inject({
      method: "PUT",
      url: "/v1/credentials/upload/not-a-ticket",
      headers: { authorization: "Bearer invalid", "content-type": "application/octet-stream" },
      payload: Buffer.from("ignored")
    });
    expect(unauthorized.statusCode).toBe(401);

    const restoredWorkspaceRoot = join(root, "restored-workspace");
    await mkdir(restoredWorkspaceRoot, { recursive: true });
    await application.sessionHost.registerTarget({
      id: "target-restored",
      backendId: "pi",
      displayName: "Restored workspace",
      workspaceRoot: restoredWorkspaceRoot,
      managed: true,
      trusted: false
    }, { workspaceId: "workspace-restored" });
    const defaultTarget = application.store.getTarget(config.workspace.id);
    application.store.upsertTarget({ ...defaultTarget.descriptor, displayName: "Personal project", trusted: false }, {
      ...defaultTarget.metadata as Record<string, unknown>, pinned: true
    });
    const archiveResponse = await server.inject({
      method: "POST", url: "/joko.v1.OperationService/SubmitOperation",
      headers: { authorization: `Bearer ${paired.authKey}`, "content-type": "application/json", "connect-protocol-version": "1" },
      payload: {
        operationId: "hide-configured-project", connectionId: paired.connection.id,
        mutation: { archiveTarget: { targetId: config.workspace.id, archived: true } }
      }
    });
    expect(archiveResponse.statusCode, archiveResponse.body).toBe(200);
    const archivedMetadata = application.store.getTarget(config.workspace.id).metadata;
    expect(archivedMetadata).toMatchObject({ state: "archived", pinned: true });
    await server.close();
    await internalServer.close();
    await lanServer.close();
    await application.close();

    const reopened = await createOrchestratorApplication(config);
    cleanups.push(() => reopened.close());
    expect(reopened.serverId).toBe(durableServerId);
    expect(reopened.partners?.listPartners()).toEqual([]);
    expect(reopened.store.listBackends().map((backend) => ({
      id: backend.descriptor.id,
      generation: backend.descriptor.instanceGeneration
    }))).toEqual(expect.arrayContaining([
      { id: "pi", generation: 2 },
      { id: "codex", generation: 3 },
      { id: "claude-code", generation: 2 }
    ]));
    expect(reopened.workspaces.listRegistrations()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "workspace-restored", root: restoredWorkspaceRoot }),
      expect.objectContaining({ id: config.workspace.id, displayName: "Personal project", trusted: false })
    ]));
    expect(reopened.store.getTarget(config.workspace.id)).toMatchObject({
      descriptor: { displayName: "Personal project", trusted: false, workspaceRoot: workspace },
      metadata: archivedMetadata
    });
    const reopenedServer = await createPublicServer(reopened);
    reopenedServer.log.level = "silent";
    cleanups.push(() => reopenedServer.close());
    const restoreResponse = await reopenedServer.inject({
      method: "POST", url: "/joko.v1.OperationService/SubmitOperation",
      headers: { authorization: `Bearer ${paired.authKey}`, "content-type": "application/json", "connect-protocol-version": "1" },
      payload: {
        operationId: "restore-configured-project", connectionId: paired.connection.id,
        mutation: { archiveTarget: { targetId: config.workspace.id, archived: false } }
      }
    });
    expect(restoreResponse.statusCode, restoreResponse.body).toBe(200);
    expect(reopened.store.getTarget(config.workspace.id)).toMatchObject({
      descriptor: { displayName: "Personal project", trusted: false },
      metadata: { state: "active", pinned: true }
    });
    expect(reopened.store.listTargets()).toHaveLength(4);
    await reopenedServer.close();
    await reopened.close();
    const differentRoot = join(root, "different-workspace");
    await mkdir(differentRoot, { recursive: true });
    const probeCandidate = vi.spyOn(CodexBackendAdapter.prototype, "describe")
      .mockRejectedValue(new Error("controlled startup candidate probe failure"));
    const disposeCandidate = vi.spyOn(CodexBackendAdapter.prototype, "dispose")
      .mockRejectedValue(new Error("controlled startup candidate dispose failure"));
    const forceDisposeCandidate = vi.spyOn(CodexBackendAdapter.prototype, "forceDispose")
      .mockRejectedValue(new Error("controlled startup candidate force-dispose failure"));
    const closeProviderProxy = vi.spyOn(ManagedProviderProxy.prototype, "close");
    let startupFailure: unknown;
    let disposeCalls = 0;
    let forceDisposeCalls = 0;
    let proxyCloseCalls = 0;
    try {
      await createOrchestratorApplication({ ...config, workspace: { ...config.workspace, root: differentRoot } });
    } catch (error) {
      startupFailure = error;
    } finally {
      disposeCalls = disposeCandidate.mock.calls.length;
      forceDisposeCalls = forceDisposeCandidate.mock.calls.length;
      proxyCloseCalls = closeProviderProxy.mock.calls.length;
      probeCandidate.mockRestore();
      disposeCandidate.mockRestore();
      forceDisposeCandidate.mockRestore();
      closeProviderProxy.mockRestore();
    }
    expect(startupFailure).toBeInstanceOf(AggregateError);
    expect((startupFailure as AggregateError).errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining("does not match its persisted Target") })
    ]));
    expect(disposeCalls).toBe(4);
    expect(forceDisposeCalls).toBe(4);
    expect(proxyCloseCalls).toBe(1);
  }, 20_000);

  it("rejects a busy Pi replacement before refreshing or republishing its retained instance", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-pi-busy-replacement-"));
    const workspace = join(root, "workspace");
    const dataDirectory = join(root, "data");
    await mkdir(workspace, { recursive: true });
    const config: OrchestratorConfig = {
      host: "127.0.0.1",
      port: 4518,
      internalPort: 4517,
      publicOrigin: "http://127.0.0.1:4518",
      internalOrigin: "http://127.0.0.1:4517",
      dataDirectory,
      databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true,
      allowInsecureLan: false,
      lanDiscoveryEnabled: false,
      codexExecutable: join(root, "missing-codex"),
      piAgentHome: join(dataDirectory, "pi"),
      workspace: { id: "workspace-pi-busy-replacement", root: workspace, displayName: "Busy Pi replacement", trusted: true },
      artifactDirectory: join(dataDirectory, "artifacts"),
      webDirectory: join(root, "no-web-build"),
      corsOrigins: []
    };

    const application = await createOrchestratorApplication(config);
    cleanups.push(async () => {
      await application.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    const store = application.store;
    const sessionId = "pi-dispatch-unknown-session";
    const runId = "pi-dispatch-unknown-run";
    const attemptId = "pi-dispatch-unknown-attempt";
    const queueItemId = "pi-dispatch-unknown-queue";
    const operationId = "pi-dispatch-unknown-operation";
    const binding = {
      opaqueRef: join(config.piAgentHome, "sessions", "dispatch-unknown.jsonl"),
      nativeSessionId: "pi-dispatch-unknown-native",
      generation: 7
    };
    store.createSession({
      id: sessionId,
      backendId: "pi",
      targetId: config.workspace.id,
      title: "Dispatch unknown",
      binding,
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    store.createRun({
      id: runId,
      sessionId,
      source: "user",
      state: "queued",
      createdAt: 2
    });
    store.createAttempt({ id: attemptId, runId, ordinal: 1, generation: binding.generation, startedAt: 2 });
    const prompt = { text: "Consumed without a receipt", images: [], files: [], mentions: [], disposition: "prompt" as const };
    store.runOperation({ id: operationId, kind: "prompt", body: prompt }, (transaction) => {
      transaction.enqueueQueueItem({
        id: queueItemId,
        sessionId,
        runId,
        attemptId,
        operationId,
        disposition: "prompt",
        body: prompt,
        createdAt: 2
      });
      return { accepted: true };
    });
    const backendInstanceGeneration = store.getBackend("pi").descriptor.instanceGeneration;
    expect(store.claimNextQueueItem({ sessionId, backendInstanceGeneration })).toMatchObject({
      state: "dispatching",
      attemptId,
      backendInstanceGeneration
    });
    const error = {
      code: "PI_PROCESS_EXITED",
      message: "Pi consumed the prompt before its receipt was lost.",
      phase: "dispatch" as const,
      retryable: true,
      stateMayHaveChanged: true,
      recovery: "Inspect native state before retrying."
    };
    store.updateQueueState({
      queueItemId,
      state: "dispatch_unknown",
      attemptId,
      error,
      traceId: "test:pi-dispatch-unknown:queue"
    });
    store.updateRunState({
      runId,
      state: "dispatch_unknown",
      activeAttemptId: attemptId,
      error,
      traceId: "test:pi-dispatch-unknown:run"
    });
    store.finishAttempt(attemptId, error);

    const pi = application.adapters.find((candidate) => candidate.id === "pi");
    expect(pi).toBeInstanceOf(PiBackendAdapter);
    const currentPi = pi as PiBackendAdapter;
    const updateManagedGeneration = vi.spyOn(currentPi, "updateManagedGeneration");
    const describe = vi.spyOn(currentPi, "describe");
    const backendBefore = store.getBackend("pi");
    const authorityBefore = store.getBackendInstanceGenerationAuthority("pi");
    const sessionBefore = store.getSession(sessionId);

    expect(application.sessionHost.canReplaceBackendInstance("pi")).toBe(false);
    await expect(application.restartBackend("pi")).rejects.toThrow("only after every affected task");

    expect(updateManagedGeneration).not.toHaveBeenCalled();
    expect(describe).not.toHaveBeenCalled();
    expect(application.adapters.find((candidate) => candidate.id === "pi")).toBe(currentPi);
    expect(store.getBackend("pi")).toEqual(backendBefore);
    expect(store.getBackendInstanceGenerationAuthority("pi")).toEqual(authorityBefore);
    expect(store.getSession(sessionId)).toEqual(sessionBefore);
    expect(store.getQueueItem(queueItemId).state).toBe("dispatch_unknown");
    expect(store.getRun(runId).descriptor.state).toBe("dispatch_unknown");
  }, 20_000);

  it("refreshes only the retained Pi generation after a candidate probe fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-pi-probe-failure-"));
    const workspace = join(root, "workspace");
    const dataDirectory = join(root, "data");
    await mkdir(workspace, { recursive: true });
    const config: OrchestratorConfig = {
      host: "127.0.0.1",
      port: 4618,
      internalPort: 4617,
      publicOrigin: "http://127.0.0.1:4618",
      internalOrigin: "http://127.0.0.1:4617",
      dataDirectory,
      databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true,
      allowInsecureLan: false,
      lanDiscoveryEnabled: false,
      codexExecutable: join(root, "missing-codex"),
      piAgentHome: join(dataDirectory, "pi"),
      workspace: { id: "workspace-pi-probe-failure", root: workspace, displayName: "Pi probe failure", trusted: true },
      artifactDirectory: join(dataDirectory, "artifacts"),
      webDirectory: join(root, "no-web-build"),
      corsOrigins: []
    };

    const application = await createOrchestratorApplication(config);
    cleanups.push(async () => {
      await application.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    const providers = application.providers!;
    const credentialExpiry = Date.now() + 2 * 60 * 60_000;
    const initialCredential = {
      type: "oauth" as const,
      access: "retained-probe-access",
      refresh: "retained-probe-refresh",
      expires: credentialExpiry,
      accountId: "retained-probe-account"
    };
    await providers.writeNativeCredential({
      providerId: "openai-codex",
      serializedCredential: JSON.stringify(initialCredential),
      expiresAt: credentialExpiry,
      expectedCatalogGeneration: providers.generation
    });
    await application.refreshPiGeneration?.();
    const model = application.store.getBackend("pi").descriptor.models
      .find((candidate) => candidate.providerId === "openai-codex");
    expect(model).toBeDefined();
    const challenge = application.connections.issuePairing("Pi probe failure owner");
    const paired = application.connections.completePairing({
      challengeId: challenge.id,
      code: challenge.code,
      connectionName: "Pi probe failure test"
    });
    const sessionId = (await application.sessionHost.createSession({
      operationId: "create-pi-probe-failure-idle-session",
      connection: paired.connection,
      targetId: config.workspace.id,
      title: "Idle Pi probe failure",
      providerId: model!.providerId,
      modelId: model!.modelId,
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    })).value.sessionId;
    const binding = application.store.getSession(sessionId).descriptor.binding;
    await writeFile(binding.opaqueRef, `${JSON.stringify({
      type: "session",
      version: 3,
      id: binding.nativeSessionId,
      timestamp: new Date().toISOString(),
      cwd: workspace
    })}\n`);

    const publishedCatalogGeneration = providers.generation;
    expect(await providers.deleteNativeCredential("openai-codex")).toBe(true);
    expect(providers.generation).toBeGreaterThan(publishedCatalogGeneration);
    application.store.setSetting("service", "orchestrator", "settings.pi.pi", {
      autoCompaction: false,
      autoCompactionThresholdPercent: 70,
      autoRetry: false,
      steeringMode: 2,
      followUpMode: 1
    });

    const retainedPi = application.adapters.find((candidate) => candidate.id === "pi");
    expect(retainedPi).toBeInstanceOf(PiBackendAdapter);
    const retainedAdapter = retainedPi as PiBackendAdapter;
    const updateRetainedGeneration = vi.spyOn(retainedAdapter, "updateManagedGeneration");
    const describeRetained = vi.spyOn(retainedAdapter, "describe");
    const closeRetainedSession = vi.spyOn(retainedAdapter, "closeSession");
    const resumeRetainedSession = vi.spyOn(retainedAdapter, "resumeSession");
    const disposeRetained = vi.spyOn(retainedAdapter, "dispose");
    const backendBefore = application.store.getBackend("pi");
    const authorityBefore = application.store.getBackendInstanceGenerationAuthority("pi");
    const sessionBefore = application.store.getSession(sessionId);
    expect(backendBefore.descriptor.authenticationState).toBe("authenticated");
    Object.assign(config, { piExecutable: join(root, "missing-pi-candidate") });
    try {
      await expect(application.restartBackend("pi"))
        .rejects.toThrow("Backend replacement candidate failed validation: pi");
    } finally {
      Reflect.deleteProperty(config, "piExecutable");
    }

    expect(updateRetainedGeneration).toHaveBeenCalledOnce();
    expect(updateRetainedGeneration.mock.calls[0]?.[0]).toMatchObject({
      catalogGeneration: providers.generation,
      settings: {
        compaction: { enabled: false, thresholdPercent: 70 },
        retry: { enabled: false },
        steeringMode: "one-at-a-time",
        followUpMode: "all"
      }
    });
    expect(updateRetainedGeneration.mock.calls[0]?.[0].nativeAuthenticatedProviderIds)
      .not.toContain("openai-codex");
    expect(providers.generation).toBeGreaterThan(publishedCatalogGeneration);
    expect(describeRetained).toHaveBeenCalledOnce();
    expect(closeRetainedSession).not.toHaveBeenCalled();
    expect(resumeRetainedSession).not.toHaveBeenCalled();
    expect(disposeRetained).not.toHaveBeenCalled();
    expect(application.adapters.find((candidate) => candidate.id === "pi")).toBe(retainedAdapter);
    const backendAfter = application.store.getBackend("pi");
    expect(backendAfter.descriptor).toMatchObject({
      instanceGeneration: backendBefore.descriptor.instanceGeneration,
      authenticationState: "signed_out"
    });
    expect(backendAfter.revision).toBeGreaterThan(backendBefore.revision);
    expect(application.store.getBackendInstanceGenerationAuthority("pi")).toMatchObject({
      adapterKind: authorityBefore.adapterKind,
      currentGeneration: authorityBefore.currentGeneration,
      highWaterGeneration: authorityBefore.highWaterGeneration + 1
    });
    expect(application.store.getSession(sessionId)).toEqual(sessionBefore);
    expect(application.sessionHost.isSessionActive(sessionId)).toBe(true);

    const generationFiles = await readdir(join(config.piAgentHome, "generations"), { recursive: true });
    const generationManifests = generationFiles.filter((path) => path.endsWith("joko-generation.json"));
    expect(generationManifests).toHaveLength(2);
    const generations = await Promise.all(generationManifests.map(async (path) =>
      JSON.parse(await readFile(join(config.piAgentHome, "generations", path), "utf8")) as { generation?: number }
    ));
    expect(generations.map((snapshot) => snapshot.generation).sort((left, right) =>
      (left ?? 0) - (right ?? 0)
    )).toEqual([publishedCatalogGeneration, providers.generation]);
    const privateState = JSON.stringify({
      diagnostics: application.store.listDiagnostics(),
      backend: backendAfter,
      events: application.store.listEvents({ sessionId })
    }, (_key, value: unknown) => typeof value === "bigint" ? value.toString(10) : value);
    expect(privateState).not.toContain("missing-pi-candidate");
    expect(privateState).not.toContain(initialCredential.access);
    expect(privateState).not.toContain(initialCredential.refresh);
  }, 30_000);

  it("replaces an idle Pi runtime after native auth write-back without stale generation or fence", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-application-pi-replacement-"));
    const workspace = join(root, "workspace");
    const dataDirectory = join(root, "data");
    await mkdir(workspace, { recursive: true });
    const config: OrchestratorConfig = {
      host: "127.0.0.1",
      port: 4418,
      internalPort: 4417,
      publicOrigin: "http://127.0.0.1:4418",
      internalOrigin: "http://127.0.0.1:4417",
      dataDirectory,
      databasePath: join(dataDirectory, "orchestrator.db"),
      allowInsecureLoopback: true,
      allowInsecureLan: false,
      lanDiscoveryEnabled: false,
      codexExecutable: join(root, "missing-codex"),
      piAgentHome: join(dataDirectory, "pi"),
      workspace: { id: "workspace-pi-replacement", root: workspace, displayName: "Pi replacement", trusted: true },
      artifactDirectory: join(dataDirectory, "artifacts"),
      webDirectory: join(root, "no-web-build"),
      corsOrigins: []
    };

    const application = await createOrchestratorApplication(config);
    cleanups.push(async () => {
      await application.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    const providers = application.providers!;
    const initialExpiry = Date.now() + 2 * 60 * 60_000;
    const initialCredential = {
      type: "oauth" as const,
      access: "runtime-access-before-replacement",
      refresh: "runtime-refresh-before-replacement",
      expires: initialExpiry,
      accountId: "replacement-regression-account"
    };
    await providers.writeNativeCredential({
      providerId: "openai-codex",
      serializedCredential: JSON.stringify(initialCredential),
      expiresAt: initialExpiry,
      expectedCatalogGeneration: providers.generation
    });
    await application.refreshPiGeneration?.();

    const model = application.store.getBackend("pi").descriptor.models
      .find((candidate) => candidate.providerId === "openai-codex");
    expect(model).toBeDefined();
    const challenge = application.connections.issuePairing("Pi replacement owner");
    const paired = application.connections.completePairing({
      challengeId: challenge.id,
      code: challenge.code,
      connectionName: "Pi replacement test"
    });
    const firstSessionId = (await application.sessionHost.createSession({
      operationId: "create-pi-replacement-idle-session",
      connection: paired.connection,
      targetId: config.workspace.id,
      title: "Idle Pi replacement",
      providerId: model!.providerId,
      modelId: model!.modelId,
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    })).value.sessionId;
    expect(application.sessionHost.isSessionActive(firstSessionId)).toBe(true);
    const firstBinding = application.store.getSession(firstSessionId).descriptor.binding;
    await writeFile(firstBinding.opaqueRef, `${JSON.stringify({
      type: "session",
      version: 3,
      id: firstBinding.nativeSessionId,
      timestamp: new Date().toISOString(),
      cwd: workspace
    })}\n`);

    const runtimeAuthFiles = async (): Promise<string[]> => (await readdir(
      join(config.piAgentHome, "generations"),
      { recursive: true }
    ))
      .filter((path) => path.endsWith("auth.json"))
      .map((path) => join(config.piAgentHome, "generations", path));
    const beforeAuthFiles = await runtimeAuthFiles();
    expect(beforeAuthFiles).toHaveLength(1);
    const refreshedExpiry = initialExpiry + 60 * 60_000;
    const refreshedCredential = {
      ...initialCredential,
      access: "runtime-access-after-replacement",
      refresh: "runtime-refresh-after-replacement",
      expires: refreshedExpiry
    };
    await writeFile(beforeAuthFiles[0]!, `${JSON.stringify({ "openai-codex": refreshedCredential })}\n`, {
      mode: 0o600
    });

    const catalogGenerationBeforeReplacement = providers.generation;
    const previousAdapter = application.adapters.find((candidate) => candidate.id === "pi");
    await application.restartBackend("pi");

    expect(providers.generation).toBeGreaterThan(catalogGenerationBeforeReplacement);
    expect(application.store.getBackend("pi").descriptor).toMatchObject({
      instanceGeneration: 2,
      authenticationState: "authenticated"
    });
    expect(application.adapters.find((candidate) => candidate.id === "pi")).not.toBe(previousAdapter);
    expect(application.sessionHost.isSessionActive(firstSessionId)).toBe(true);
    const replacementGenerationFiles = await readdir(join(config.piAgentHome, "generations"), { recursive: true });
    const replacementGenerationManifests = replacementGenerationFiles
      .filter((path) => path.endsWith("joko-generation.json"));
    expect(replacementGenerationManifests).toHaveLength(1);
    expect(JSON.parse(await readFile(
      join(config.piAgentHome, "generations", replacementGenerationManifests[0]!),
      "utf8"
    ))).toMatchObject({ generation: providers.generation });
    const afterAuthFiles = await runtimeAuthFiles();
    expect(afterAuthFiles).toHaveLength(1);
    expect(JSON.parse(await readFile(afterAuthFiles[0]!, "utf8"))).toEqual({
      "openai-codex": refreshedCredential
    });

    await expect(application.sessionHost.createSession({
      operationId: "create-after-pi-replacement-fence",
      connection: paired.connection,
      targetId: config.workspace.id,
      title: "Admission after Pi replacement",
      providerId: model!.providerId,
      modelId: model!.modelId,
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    })).resolves.toMatchObject({ value: { sessionId: expect.any(String) } });
    const privateState = JSON.stringify({
      diagnostics: application.store.listDiagnostics(),
      events: application.store.listEvents({ sessionId: firstSessionId })
    }, (_key, value: unknown) => typeof value === "bigint" ? value.toString(10) : value);
    expect(privateState).not.toContain(refreshedCredential.access);
    expect(privateState).not.toContain(refreshedCredential.refresh);
  }, 30_000);
});
