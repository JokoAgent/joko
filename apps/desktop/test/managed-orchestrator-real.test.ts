import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { ConnectionService, DesktopHostedAgentService, EntityKind, EventService, GetHostedAgentCatalogRequestSchema,
  GetHostedAgentCatalogResponseSchema, GetHostedAgentSettingsRequestSchema, GetHostedAgentSettingsResponseSchema, HostedAgentPeerMethod,
  LocalAgentService, OperationService, OperationState, type Device } from "@joko/contracts";
import { createDesktopHostedAgentDelegate } from "../src/hosted-agent-delegate.js";

import {
  MANAGED_ORCHESTRATOR_START_TIMEOUT_MS,
  ManagedOrchestratorDatabaseCorruptionError,
  isManagedOrchestratorDatabaseQuarantined,
  probeManagedOrchestratorConnection,
  resolveManagedOrchestratorEntry,
  selectManagedOrchestratorPorts,
  startManagedOrchestrator,
  type ManagedOrchestratorRuntime
} from "../src/managed-orchestrator.js";
import { mkdtempSync } from "./test-paths.js";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const orchestratorEntryPath = resolveManagedOrchestratorEntry(resolve(repositoryRoot, "apps/desktop/dist"), {
  developmentWorkspace: true
});
const cleanups: Array<() => Promise<void> | void> = [];
// Each of the two real starts keeps its own production deadline.
const restartTestBudgetMs = 2 * MANAGED_ORCHESTRATOR_START_TIMEOUT_MS + 15_000;

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("real managed Orchestrator child", () => {
  it("reports an actual startup database failure to Desktop and preserves the original bytes", async () => {
    const fixture = createFixture();
    mkdirSync(fixture.dataDirectory, { recursive: true });
    const path = resolve(fixture.dataDirectory, "orchestrator.db");
    const damaged = Buffer.alloc(8192, 0x41);
    writeFileSync(path, damaged);
    await expect(startRealManagedOrchestrator(fixture)).rejects.toMatchObject({
      cause: expect.any(ManagedOrchestratorDatabaseCorruptionError)
    });
    expect(await isManagedOrchestratorDatabaseQuarantined(fixture.dataDirectory)).toBe(true);
    expect(readFileSync(path)).toEqual(damaged);
  }, 45_000);

  it("delegates the Desktop route to the actual managed native factories using its private committed proof", async () => {
    const fixture = createFixture(), runtime = await startRealManagedOrchestrator(fixture), authKey = runtime.takeAuthKey();
    await runtime.commit();
    let current = true;
    const ownerOnly = createClient(DesktopHostedAgentService, createConnectTransport({ baseUrl: runtime.connection.origin, httpVersion: "1.1" }));
    await expect(ownerOnly.openDesktopHostedAgentDelegate({ format: 1, routeInstanceId: randomUUID() },
      { headers: { authorization: `Bearer ${authKey}` } })).rejects.toMatchObject({ code: Code.Unauthenticated });
    const port = await createDesktopHostedAgentDelegate({ connection: runtime.connection,
      readAuthKey: async () => authKey, readHostKey: async () => runtime.readDesktopHostAuthKey(), isAuthorityCurrent: () => current });
    try {
      const signal = new AbortController().signal, authority = { controllerDeviceId: "original-task-device" };
      const catalog = fromBinary(GetHostedAgentCatalogResponseSchema, await port.invoke(HostedAgentPeerMethod.GET_CATALOG,
        toBinary(GetHostedAgentCatalogRequestSchema, create(GetHostedAgentCatalogRequestSchema, { format: 1 })), signal, authority));
      expect(catalog).toMatchObject({ format: 1, remoteControlEnabled: false });
      expect(catalog.backends.some(backend => backend.backendId === "pi" && backend.capabilities.length > 0)).toBe(true);
      const settings = fromBinary(GetHostedAgentSettingsResponseSchema, await port.invoke(HostedAgentPeerMethod.GET_SETTINGS,
        toBinary(GetHostedAgentSettingsRequestSchema, create(GetHostedAgentSettingsRequestSchema)), signal, authority));
      expect(settings.settings).toMatchObject({ remoteControlEnabled: false, limits: { perDevice: 16, total: 64 }, usage: { total: 0 } });
      current = false;
      await port.retire(); await port.retire();
      await expect(port.invoke(HostedAgentPeerMethod.GET_CATALOG, new Uint8Array(), signal, authority)).rejects.toBeDefined();
    } finally { await port.retire(); await runtime.stop(); }
  }, 45_000);

  it("survives persistent Desktop release after the durable ACK and then stops explicitly", async (context) => {
    const fixture = createFixture();
    const startedAt = performance.now();
    const phases: Array<{ readonly phase: string; readonly elapsedMs: number }> = [];
    const checkpoint = (phase: string): void => {
      phases.push({ phase, elapsedMs: Math.round(performance.now() - startedAt) });
    };
    context.onTestFailed(() => {
      // Fixed phases and process state only: neither bootstrap credentials nor RPC bodies are diagnostic output.
      console.error(`Real managed Orchestrator lifecycle failed: ${JSON.stringify({ phases, children: fixture.children })}`);
    });
    checkpoint("first_start");
    const runtime = await startRealManagedOrchestrator(fixture);
    const file = resolve(fixture.root, "local-agent", "discovery.json");
    const discover = (host: ManagedOrchestratorRuntime, previous?: string) => vi.waitFor(() => {
      const record = JSON.parse(readFileSync(file, "utf8"));
      expect(record).toEqual({ protocol: 1, port: Number(new URL(host.connection.origin).port), instance: expect.any(String) });
      expect(record.instance).not.toEqual(previous);
      return record as { port: number; instance: string };
    });
    expect(existsSync(file)).toBe(false);
    checkpoint("first_commit");
    const authKey = runtime.takeAuthKey();
    await runtime.commit();
    const first = await discover(runtime);
    const local = createClient(LocalAgentService, createConnectTransport({
      baseUrl: "http://127.0.0.1:" + first.port, httpVersion: "1.1", useBinaryFormat: true
    }));
    await expect(local.listLocalAgentModels({})).rejects.toMatchObject({ code: Code.Unauthenticated });
    const request = await local.requestLocalAgentAccess({ application: { clientId: "test.reports", displayName: "Reports" } });
    await local.cancelLocalAgentAccess({ requestId: request.requestId, claim: request.claim });
    checkpoint("initial_device");
    const clients = authenticatedClients(runtime, authKey);
    const initial = (await clients.connections.getDevice({ deviceId: fixture.deviceId })).device!;
    expect(initial).toMatchObject({ displayName: "Joko Desktop integration", defaultDisplayName: "Joko Desktop integration" });
    expect(initial.manualDisplayName).toBeUndefined();
    checkpoint("manual_name");
    await updateName(clients, runtime, initial, "Manual desktop");
    checkpoint("hostname_snapshot");
    const sourceSnapshot = (await clients.events.getSnapshot({
      scope: { kind: { case: "owner", value: {} } },
      currentDeviceNameSource: { defaultDisplayName: "Changed OS hostname" }
    })).snapshot!;
    const latest = sourceSnapshot.devices.find((device) => device.deviceId === fixture.deviceId)!;
    expect(latest).toMatchObject({ displayName: "Manual desktop", manualDisplayName: "Manual desktop", defaultDisplayName: "Changed OS hostname" });
    checkpoint("reset_name");
    const reset = await updateName(clients, runtime, latest);
    expect(reset.displayName).toBe("Changed OS hostname");
    expect(reset.manualDisplayName).toBeUndefined();
    checkpoint("retain_name");
    await updateName(clients, runtime, reset, reset.displayName);
    checkpoint("release");
    runtime.release();

    checkpoint("released_probe");
    expect(await discover(runtime)).toEqual(first);
    const probe = await probeManagedOrchestratorConnection({
      connection: runtime.connection,
      readAuthKey: async () => authKey
    });
    if (probe !== "authenticated") {
      const identity = await rawConnect(runtime.connection.origin, "joko.v1.ConnectionService/GetServerInfo");
      const authenticated = await rawConnect(
        runtime.connection.origin,
        "joko.v1.ConnectionService/ListConnections",
        authKey
      );
      throw new Error(`Managed probe failed (${probe}; identity=${identity}; authenticated=${authenticated}).`);
    }

    checkpoint("first_stop");
    await runtime.stop();
    checkpoint("first_absent");
    await expectEventuallyAbsent(runtime);
    checkpoint("restart");
    const restarted = await startRealManagedOrchestrator(fixture, {
      defaultDeviceName: "Second OS hostname",
      previousConnection: { connectionId: runtime.connection.profileId, authKey }
    });
    checkpoint("restart_commit");
    const restartedClients = authenticatedClients(restarted, restarted.takeAuthKey());
    await restarted.commit();
    await discover(restarted, first.instance);
    checkpoint("retained_device");
    const retained = (await restartedClients.connections.getDevice({ deviceId: fixture.deviceId })).device!;
    expect(retained).toMatchObject({ displayName: "Changed OS hostname", manualDisplayName: "Changed OS hostname", defaultDisplayName: "Second OS hostname" });
    checkpoint("restart_reset_name");
    expect((await updateName(restartedClients, restarted, retained)).displayName).toBe("Second OS hostname");
    checkpoint("restart_stop");
    await restarted.stop();
    checkpoint("completed");
    // Two native bootstraps may each use 30s, with explicit shutdown between them.
  }, restartTestBudgetMs);

  it("recovers persisted metadata when the commit ACK was lost and fences an ephemeral smoke child", async () => {
    const fixture = createFixture();
    const interrupted = await startRealManagedOrchestrator(fixture);
    const file = resolve(fixture.root, "local-agent", "discovery.json");
    expect(existsSync(file)).toBe(false);
    const interruptedAuthKey = interrupted.takeAuthKey();
    await interrupted.stop();
    await expectEventuallyAbsent(interrupted);

    const recovered = await startRealManagedOrchestrator(fixture, {
      previousConnection: {
        connectionId: interrupted.connection.profileId,
        authKey: interruptedAuthKey
      },
      ephemeral: true
    });
    const recoveredAuthKey = recovered.takeAuthKey();
    await recovered.commit();
    expect(existsSync(file)).toBe(false);
    recovered.release();

    // Ephemeral packaged-smoke ownership intentionally keeps the liveness
    // lease after commit. Releasing/crashing the Desktop must close the child.
    await expectEventuallyAbsent(recovered);
    await recovered.stop();
    expect(recoveredAuthKey).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  }, restartTestBudgetMs);
});

function createFixture() {
  const root = mkdtempSync(resolve(tmpdir(), "joko-managed-real-"));
  const workspaceRoot = resolve(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const runtimes: ManagedOrchestratorRuntime[] = [];
  const children: Array<{
    spawned: boolean;
    exitAfterMs?: number;
    responseEndedAfterMs?: number;
    exitCode?: number | null;
    signalCode?: NodeJS.Signals | null;
  }> = [];
  cleanups.push(async () => {
    for (const runtime of runtimes.reverse()) await runtime.stop().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    workspaceRoot,
    dataDirectory: resolve(root, "data"),
    deviceId: randomUUID(),
    runtimes,
    children
  };
}

async function startRealManagedOrchestrator(
  fixture: ReturnType<typeof createFixture>,
  options: {
    readonly previousConnection?: { readonly connectionId: string; readonly authKey: string };
    readonly ephemeral?: boolean;
    readonly defaultDeviceName?: string;
  } = {}
): Promise<ManagedOrchestratorRuntime> {
  const ports = await selectManagedOrchestratorPorts();
  const startedAt = performance.now();
  const startup: {
    spawned: boolean;
    exitAfterMs?: number;
    responseEndedAfterMs?: number;
    exitCode?: number | null;
    signalCode?: NodeJS.Signals | null;
  } = { spawned: false };
  fixture.children.push(startup);
  let runtime: ManagedOrchestratorRuntime;
  try {
    runtime = await startManagedOrchestrator({
      orchestratorEntryPath,
      nodeImportPath: fileURLToPath(import.meta.resolve("tsx")),
      dataDirectory: fixture.dataDirectory,
      workspaceRoot: fixture.workspaceRoot,
      deviceId: fixture.deviceId,
      defaultDeviceName: options.defaultDeviceName ?? "Joko Desktop integration",
      appVersion: "0.1.0-test",
      publicPort: ports.publicPort,
      internalPort: ports.internalPort,
      environment: {
        ...process.env,
        JOKO_BROWSER_ENABLED: "0"
      },
      ...(options.previousConnection === undefined ? {} : { previousConnection: options.previousConnection }),
      ...(options.ephemeral === undefined ? {} : { ephemeral: options.ephemeral }),
      spawnChild(_executable: string, args: readonly string[], spawnOptions: SpawnOptions) {
        const child = spawn(process.execPath, [...args], spawnOptions);
        child.once("spawn", () => { startup.spawned = true; });
        child.once("exit", (code, signal) => {
          startup.exitAfterMs = Math.round(performance.now() - startedAt);
          startup.exitCode = code;
          startup.signalCode = signal;
        });
        const requestPipe = child.stdio[3];
        const responsePipe = child.stdio[4];
        if (!isWritable(requestPipe) || !isReadable(responsePipe)) {
          child.kill("SIGKILL");
          throw new Error("Real managed Orchestrator pipes were unavailable.");
        }
        responsePipe.once("end", () => { startup.responseEndedAfterMs = Math.round(performance.now() - startedAt); });
        return { child, requestPipe, responsePipe };
      }
    });
  } catch (cause) {
    // Record process/pipe timing only; bootstrap frames and child output can contain credentials.
    throw new Error(`Real managed Orchestrator startup failed: ${JSON.stringify({ elapsedMs: Math.round(performance.now() - startedAt), ...startup })}`, { cause });
  }
  fixture.runtimes.push(runtime);
  return runtime;
}

async function expectEventuallyAbsent(runtime: ManagedOrchestratorRuntime): Promise<void> {
  const deadline = Date.now() + 5_000;
  do {
    const result = await probeManagedOrchestratorConnection({
      connection: runtime.connection,
      readAuthKey: async () => undefined
    });
    if (result === "absent") return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  } while (Date.now() < deadline);
  throw new Error("Managed Orchestrator remained reachable after confirmed shutdown.");
}

function authenticatedClients(runtime: ManagedOrchestratorRuntime, authKey: string) {
  const transport = createConnectTransport({ baseUrl: runtime.connection.origin, httpVersion: "1.1", interceptors: [
    (next) => async (request) => { request.header.set("authorization", `Bearer ${authKey}`); return next(request); }
  ] });
  return {
    connections: createClient(ConnectionService, transport),
    events: createClient(EventService, transport),
    operations: createClient(OperationService, transport)
  };
}

async function updateName(clients: ReturnType<typeof authenticatedClients>, runtime: ManagedOrchestratorRuntime, device: Device, manualName?: string): Promise<Device> {
  const result = (await clients.operations.submitOperation({
    operationId: randomUUID(), connectionId: runtime.connection.profileId,
    mutation: {
      payload: manualName === undefined
        ? { case: "resetDeviceName", value: { deviceId: device.deviceId } }
        : { case: "renameDevice", value: { deviceId: device.deviceId, displayName: manualName } },
      preconditions: [{ entity: { kind: EntityKind.DEVICE, id: device.deviceId }, expectedRevision: { value: device.version!.revision!.value } }]
    }
  })).operation!;
  expect(result.state).toBe(OperationState.SUCCEEDED);
  expect(result.result?.payload.case).toBe("device");
  if (result.result?.payload.case !== "device") throw new Error("Device name result is missing.");
  return result.result.payload.value;
}

function isWritable(value: ChildProcess["stdio"][number]): value is Writable {
  return value !== null && value !== undefined && "write" in value && typeof value.write === "function";
}

function isReadable(value: ChildProcess["stdio"][number]): value is Readable {
  return value !== null && value !== undefined && "on" in value && typeof value.on === "function";
}

async function rawConnect(origin: string, method: string, authKey?: string): Promise<string> {
  const response = await fetch(`${origin}/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "connect-protocol-version": "1",
      ...(authKey === undefined ? {} : { authorization: `Bearer ${authKey}` })
    },
    body: "{}"
  });
  return `${response.status}:${(await response.text()).slice(0, 200)}`;
}
