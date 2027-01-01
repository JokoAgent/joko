import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import * as contract from "@joko/contracts";
import type { BackendDescriptor, BlobRef } from "@joko/core";
import { OperationalStore, type ConnectionRecord } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "./artifact-store.js";
import { ConnectionManager } from "./connection-manager.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import type { ImportPortableSessionResult, SessionHost } from "./session-host.js";
import { TaskCopyHost, type TaskCopyProgress } from "./task-copy-host.js";
import { mkdtemp } from "./test-paths.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!;
    await cleanup().catch(() => undefined);
  }
});

interface NodeHarness {
  readonly root: string;
  readonly dataDir: string;
  readonly workspaceDir: string;
  readonly store: OperationalStore;
  readonly connections: ConnectionManager;
  readonly artifacts: ArtifactStore;
  readonly owner: ConnectionRecord;
  readonly otherOwner: ConnectionRecord;
}

async function createNodeHarness(serverId: string): Promise<NodeHarness> {
  const root = await mkdtemp(join(tmpdir(), `joko-task-copy-${serverId}-`));
  const dataDir = join(root, "data");
  const workspaceDir = join(root, "workspace");
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(workspaceDir, { recursive: true })]);
  const store = new OperationalStore(join(dataDir, "store.sqlite"));
  const connections = new ConnectionManager(store);
  const artifacts = new ArtifactStore({
    rootDirectory: join(dataDir, "artifacts"),
    repository: new OperationalArtifactRepository(store),
    ingestRoots: [root]
  });
  await artifacts.initialize();
  const backend: BackendDescriptor = {
    id: "pi",
    adapterKind: "pi",
    instanceGeneration: 1,
    displayName: "Pi",
    version: "0.1.0",
    health: "healthy",
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map([
      [contract.capabilityNames.sessionPortableTransfer, { key: contract.capabilityNames.sessionPortableTransfer, supported: true, kind: "native", detail: "native-portable-session-v1" }]
    ]),
    providers: [],
    models: [],
    tools: [],
    diagnostics: []
  };
  store.upsertBackend(backend);
  const pair = (name: string): ConnectionRecord => {
    const challenge = connections.issuePairing(name);
    return connections.completePairing({
      challengeId: challenge.id,
      code: challenge.code,
      connectionName: name
    }).connection;
  };
  const owner = pair("Owner");
  const otherOwner = pair("Other owner");
  cleanups.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, dataDir, workspaceDir, store, connections, artifacts, owner, otherOwner };
}

async function startSourceServer(input: {
  readonly serverId: string;
  readonly host: TaskCopyHost;
  readonly chunkDelayMs?: number;
  readonly stallAfterChunk?: { readonly chunkIndex: number; readonly gate: Promise<void> };
  readonly onChunkRead?: (part: contract.PortableTaskCopyPartKind, bytes: number) => void;
}): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  let chunkCounter = 0;
  const routes = (router: ConnectRouter) => {
    router.service(contract.ConnectionService, {
      getServerInfo: () => create(contract.GetServerInfoResponseSchema, {
        server: create(contract.ServerInfoSchema, { serverId: input.serverId, displayName: input.serverId, version: "0.1.0" })
      })
    });
    router.service(contract.PortableSessionService, {
      readPortableTaskCopy: async function* (request, context) {
        const authorization = context.requestHeader.get("authorization");
        const part = request.part === contract.PortableTaskCopyPartKind.SESSION ? "session" : "workspace";
        for await (const chunk of input.host.read({
          transferId: request.transferId,
          operationId: request.operationId,
          destinationServerId: request.destinationServerId,
          part,
          authorization,
          signal: context.signal
        })) {
          // The source renews its lease per host chunk. Delay between those
          // chunks, never several times while holding a single source yield.
          if (chunk.offset > 0n && input.chunkDelayMs) await delay(input.chunkDelayMs, context.signal);
          const sliceSize = 32 * 1024;
          for (let offset = 0; offset < chunk.content.length; offset += sliceSize) {
            context.signal.throwIfAborted();
            if (input.stallAfterChunk !== undefined && chunkCounter === input.stallAfterChunk.chunkIndex) {
              await waitWithSignal(input.stallAfterChunk.gate, context.signal);
            }
            const slice = chunk.content.subarray(offset, offset + sliceSize);
            chunkCounter += 1;
            input.onChunkRead?.(request.part, slice.byteLength);
            yield create(contract.ReadPortableTaskCopyResponseSchema, {
              offset: chunk.offset + BigInt(offset),
              content: slice
            });
          }
        }
      }
    });
  };
  const server: Server = createServer(connectNodeAdapter({ routes }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind test source server.");
  const close = () => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  cleanups.push(close);
  return { origin: `http://127.0.0.1:${address.port}`, close };
}

function createFakeSessionHost(input: {
  readonly source: NodeHarness;
  readonly sessionBytes?: number;
  readonly destination?: NodeHarness;
  readonly onImport?: (operationId: string, targetId: string, signal?: () => void) => Promise<void>;
}): SessionHost {
  const { source, destination, onImport } = input;
  const receipts = new Map<string, ImportPortableSessionResult>();
  return {
    captureTaskCopySource: (sessionId: string) => ({
      lead: { sessionId, title: "Copyable task", backendId: "pi", managed: false, root: source.workspaceDir },
      workers: [],
      excludedRoots: [],
      assertCurrent: () => undefined,
      assertWorkspaceIdle: async () => undefined
    }),
    exportPortableSession: async ({ expiresAt }: { readonly expiresAt?: number }) => {
      const payload = Buffer.alloc(input.sessionBytes ?? 96 * 1024, 0x61);
      const blob = await source.artifacts.ingestBytes(payload, {
        mimeType: "application/vnd.joko.session",
        fileName: "session.jshare",
        ...(expiresAt === undefined ? {} : { expiresAt })
      });
      return {
        artifact: blob as BlobRef,
        fidelity: "full" as const,
        messageCount: 1,
        mediaCount: 0,
        missingMediaCount: 0,
        workerCount: 0,
        mediaBytes: 0
      };
    },
    validateTarget: async () => undefined,
    importPortableSession: async ({ operationId, connection, targetId, assertTaskCopyCurrent }: {
      readonly operationId: string;
      readonly connection: ConnectionRecord;
      readonly targetId: string;
      readonly assertTaskCopyCurrent?: () => void;
    }) => {
      assertTaskCopyCurrent?.();
      await onImport?.(operationId, targetId, assertTaskCopyCurrent);
      assertTaskCopyCurrent?.();
      const result: ImportPortableSessionResult = {
        sessionId: `imported-${operationId}`,
        fidelity: "full",
        messageCount: 1,
        mediaCount: 0,
        workerCount: 0,
        replacedSessionIds: [],
        status: "ready"
      };
      if (destination) {
        const claim = destination.store.claimAuthorizedDeferredEffectOperation<ImportPortableSessionResult>(
          connection.id,
          connection.authKeyDigest,
          { id: operationId, kind: "import_portable_session", body: { targetId } }
        );
        if (claim.claimed) {
          destination.store.completeAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, claim.operation.id, claim.operation.bodyHash, () => result);
        }
      }
      receipts.set(operationId, result);
      return { value: result, replayed: false };
    },
    readPortableTaskCopyReceipt: (operationId: string) => receipts.get(operationId)
  } as unknown as SessionHost;
}

describe("TaskCopyHost progress, liveness, and cancellation settlement", () => {
  it("keeps a slow progressing transfer alive past the idle timeout and reports live byte progress", async () => {
    const source = await createNodeHarness("src-progress");
    const destination = await createNodeHarness("dst-progress");
    await writeFile(join(source.workspaceDir, "notes.txt"), "progressing workspace payload\n".repeat(400));

    // At least four 256 KiB host chunks, even when the file stream coalesces
    // reads. Three 90 ms intervals exceed the original 240 ms idle budget.
    const sourceSessionHost = createFakeSessionHost({ source, sessionBytes: 4 * 256 * 1024 });
    const destSessionHost = createFakeSessionHost({ source, destination });
    const idleTimeoutMs = 240;
    const sourceHost = new TaskCopyHost({
      store: source.store, host: sourceSessionHost, connections: source.connections, artifacts: source.artifacts,
      dataDirectory: source.dataDir, serverId: "server-source", applicationVersion: "0.1.0",
      allowInsecureLoopback: true, allowInsecureLan: false, transferIdleTimeoutMs: idleTimeoutMs
    });
    const destHost = new TaskCopyHost({
      store: destination.store, host: destSessionHost, connections: destination.connections, artifacts: destination.artifacts,
      dataDirectory: destination.dataDir, serverId: "server-destination", applicationVersion: "0.1.0",
      allowInsecureLoopback: true, allowInsecureLan: false, transferIdleTimeoutMs: idleTimeoutMs
    });
    cleanups.push(() => sourceHost.close(), () => destHost.close());

    const observedProgress: TaskCopyProgress[] = [];
    const operationId = randomUUID();
    const server = await startSourceServer({
      serverId: "server-source",
      host: sourceHost,
      chunkDelayMs: 90,
      onChunkRead: () => {
        const snapshot = destHost.status(operationId, destination.owner).progress;
        if (snapshot) observedProgress.push(snapshot);
      }
    });

    const grant = await sourceHost.prepare(
      { operationId, sessionId: "session-1", generation: 1, destinationServerId: "server-destination" },
      source.owner,
      new AbortController().signal
    );

    const startedAt = Date.now();
    const receipt = await destHost.receive(
      { grant, sourceOrigin: server.origin, backendId: "pi" },
      destination.owner,
      new AbortController().signal
    );
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeGreaterThan(idleTimeoutMs);
    expect(receipt.operationId).toBe(operationId);
    expect(receipt.task.sessionId).toBe(`imported-${operationId}`);
    const partials = observedProgress.filter(item => item.state === "transferring"
      && item.bytesTransferred > 0 && item.bytesTransferred < item.totalBytes);
    expect(new Set(partials.map(item => item.bytesTransferred)).size).toBeGreaterThanOrEqual(2);
    const finalStatus = destHost.status(operationId, destination.owner);
    expect(finalStatus.receipt?.operationId).toBe(operationId);
    expect(finalStatus.progress).toMatchObject({
      operationId,
      state: "completed",
      bytesTransferred: grant.sessionPackage.size + grant.workspaceArchive.size,
      totalBytes: grant.sessionPackage.size + grant.workspaceArchive.size
    });
  });

  it("aborts a genuinely stalled transfer after the idle timeout and cleans up staging", async () => {
    const source = await createNodeHarness("src-stall");
    const destination = await createNodeHarness("dst-stall");
    await writeFile(join(source.workspaceDir, "notes.txt"), "stalled workspace payload\n".repeat(100));

    const sourceHost = new TaskCopyHost({
      store: source.store, host: createFakeSessionHost({ source }), connections: source.connections, artifacts: source.artifacts,
      dataDirectory: source.dataDir, serverId: "server-source", applicationVersion: "0.1.0",
      allowInsecureLoopback: true, allowInsecureLan: false, transferIdleTimeoutMs: 5_000
    });
    const destHost = new TaskCopyHost({
      store: destination.store, host: createFakeSessionHost({ source, destination }), connections: destination.connections, artifacts: destination.artifacts,
      dataDirectory: destination.dataDir, serverId: "server-destination", applicationVersion: "0.1.0",
      allowInsecureLoopback: true, allowInsecureLan: false, transferIdleTimeoutMs: 180
    });
    cleanups.push(() => sourceHost.close(), () => destHost.close());

    let releaseStall!: () => void;
    const stallGate = new Promise<void>(resolve => { releaseStall = resolve; });
    cleanups.push(async () => releaseStall());
    const server = await startSourceServer({
      serverId: "server-source",
      host: sourceHost,
      stallAfterChunk: { chunkIndex: 1, gate: stallGate }
    });

    const operationId = randomUUID();
    const grant = await sourceHost.prepare(
      { operationId, sessionId: "session-1", generation: 1, destinationServerId: "server-destination" },
      source.owner,
      new AbortController().signal
    );

    await expect(destHost.receive(
      { grant, sourceOrigin: server.origin, backendId: "pi" },
      destination.owner,
      new AbortController().signal
    )).rejects.toSatisfy((error: unknown) => {
      const connect = ConnectError.from(error);
      return connect.code === Code.DeadlineExceeded || connect.code === Code.Canceled || /stalled/iu.test(connect.message);
    });

    const status = destHost.status(operationId, destination.owner);
    expect(status.receipt).toBeUndefined();
    expect(status.progress?.state).toBe("failed");
    const staging = await readdir(join(destination.dataDir, "task-copy-staging")).catch(() => []);
    expect(staging).toEqual([]);
  });

  it("settles server-side cancellation cleanly mid-transfer and fences other connections", async () => {
    const source = await createNodeHarness("src-cancel");
    const destination = await createNodeHarness("dst-cancel");
    await writeFile(join(source.workspaceDir, "notes.txt"), "cancellable workspace payload\n".repeat(100));

    const sourceHost = new TaskCopyHost({
      store: source.store, host: createFakeSessionHost({ source }), connections: source.connections, artifacts: source.artifacts,
      dataDirectory: source.dataDir, serverId: "server-source", applicationVersion: "0.1.0",
      allowInsecureLoopback: true, allowInsecureLan: false, transferIdleTimeoutMs: 10_000
    });
    const destHost = new TaskCopyHost({
      store: destination.store, host: createFakeSessionHost({ source, destination }), connections: destination.connections, artifacts: destination.artifacts,
      dataDirectory: destination.dataDir, serverId: "server-destination", applicationVersion: "0.1.0",
      allowInsecureLoopback: true, allowInsecureLan: false, transferIdleTimeoutMs: 10_000
    });
    cleanups.push(() => sourceHost.close(), () => destHost.close());

    let chunkEntered!: () => void;
    const entered = new Promise<void>(resolve => { chunkEntered = resolve; });
    let releaseHold!: () => void;
    const holdGate = new Promise<void>(resolve => { releaseHold = resolve; });
    cleanups.push(async () => releaseHold());

    const server = await startSourceServer({
      serverId: "server-source",
      host: sourceHost,
      stallAfterChunk: { chunkIndex: 1, gate: holdGate },
      onChunkRead: () => chunkEntered()
    });

    const operationId = randomUUID();
    const grant = await sourceHost.prepare(
      { operationId, sessionId: "session-1", generation: 1, destinationServerId: "server-destination" },
      source.owner,
      new AbortController().signal
    );

    const receivePromise = destHost.receive(
      { grant, sourceOrigin: server.origin, backendId: "pi" },
      destination.owner,
      new AbortController().signal
    );
    await entered;

    expect(() => destHost.status(operationId, destination.otherOwner)).toThrow(expect.objectContaining({ code: Code.Aborted }));
    await expect(destHost.cancelReceive(operationId, destination.otherOwner)).rejects.toMatchObject({ code: Code.Aborted });

    const cancelled = await destHost.cancelReceive(operationId, destination.owner);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.receipt).toBeUndefined();
    expect(cancelled.progress?.state).toBe("cancelled");
    await expect(receivePromise).rejects.toMatchObject({ code: Code.Canceled });
    const cancelledStatus = destHost.status(operationId, destination.owner);
    expect(cancelledStatus.receipt).toBeUndefined();
    expect(cancelledStatus.progress).toMatchObject({ operationId, state: "cancelled" });
    expect(destination.store.listTargets()).toEqual([]);
  });

  it("retires staged destination targets immediately when cancelled during import before commit", async () => {
    const source = await createNodeHarness("src-import-cancel");
    const destination = await createNodeHarness("dst-import-cancel");
    await writeFile(join(source.workspaceDir, "notes.txt"), "staged before commit\n");

    let importStarted!: () => void;
    const inImport = new Promise<void>(resolve => { importStarted = resolve; });
    let releaseImport!: () => void;
    const holdImport = new Promise<void>(resolve => { releaseImport = resolve; });
    cleanups.push(async () => releaseImport());

    const sourceHost = new TaskCopyHost({
      store: source.store, host: createFakeSessionHost({ source }), connections: source.connections, artifacts: source.artifacts,
      dataDirectory: source.dataDir, serverId: "server-source", applicationVersion: "0.1.0",
      allowInsecureLoopback: true, allowInsecureLan: false
    });
    const destHost = new TaskCopyHost({
      store: destination.store,
      host: createFakeSessionHost({
        source,
        destination,
        onImport: async () => {
          importStarted();
          await holdImport;
        }
      }),
      connections: destination.connections,
      artifacts: destination.artifacts,
      dataDirectory: destination.dataDir,
      serverId: "server-destination",
      applicationVersion: "0.1.0",
      allowInsecureLoopback: true,
      allowInsecureLan: false
    });
    cleanups.push(() => sourceHost.close(), () => destHost.close());

    const server = await startSourceServer({ serverId: "server-source", host: sourceHost });
    const operationId = randomUUID();
    const grant = await sourceHost.prepare(
      { operationId, sessionId: "session-1", generation: 1, destinationServerId: "server-destination" },
      source.owner,
      new AbortController().signal
    );

    const receivePromise = destHost.receive(
      { grant, sourceOrigin: server.origin, backendId: "pi" },
      destination.owner,
      new AbortController().signal
    );
    await inImport;

    const targetId = `task-copy-${operationId}`;
    const copiedDir = destination.store.getTarget(targetId).descriptor.workspaceRoot;
    expect(destHost.status(operationId, destination.owner).progress?.state).toBe("importing");

    const cancelPromise = destHost.cancelReceive(operationId, destination.owner);
    releaseImport();
    const cancelled = await cancelPromise;
    await expect(receivePromise).rejects.toMatchObject({ code: Code.Canceled });

    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.receipt).toBeUndefined();
    expect(destination.store.findSetting("target", targetId, "portable-task-copy.v1")).toBeUndefined();
    await expect(lstat(copiedDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  async function prepareDelivery(onImport?: (destination: NodeHarness, id: string, targetId: string) => Promise<void>) {
    const source = await createNodeHarness("src-settlement");
    const destination = await createNodeHarness("dst-settlement");
    await writeFile(join(source.workspaceDir, "notes.txt"), "committed copy\n");

    const sourceHost = new TaskCopyHost({
      store: source.store, host: createFakeSessionHost({ source }), connections: source.connections, artifacts: source.artifacts,
      dataDirectory: source.dataDir, serverId: "server-source", applicationVersion: "0.1.0",
      allowInsecureLoopback: true, allowInsecureLan: false
    });
    const destHost = new TaskCopyHost({
      store: destination.store,
      host: createFakeSessionHost({ source, destination,
        ...(onImport && { onImport: (id, targetId) => onImport(destination, id, targetId) }) }),
      connections: destination.connections, artifacts: destination.artifacts,
      dataDirectory: destination.dataDir, serverId: "server-destination", applicationVersion: "0.1.0",
      allowInsecureLoopback: true, allowInsecureLan: false
    });
    cleanups.push(() => sourceHost.close(), () => destHost.close());

    const server = await startSourceServer({ serverId: "server-source", host: sourceHost });
    const operationId = randomUUID();
    const grant = await sourceHost.prepare(
      { operationId, sessionId: "session-1", generation: 1, destinationServerId: "server-destination" },
      source.owner,
      new AbortController().signal
    );

    return { source, sourceHost, destination, server, destHost, grant, operationId };
  }

  it("recovers only the original owner's outgoing route without persisting the grant or accepting stale acknowledgements", async () => {
    const { source, sourceHost, grant, operationId } = await prepareDelivery();
    const route = { backendId: "pi", destinationDeviceId: "device", parent: { id: "project", revision: "5" } };
    const identify = (owner: ConnectionRecord) => sourceHost.outgoing("session-1", "server-destination", owner);
    expect(() => sourceHost.trackOutgoing(grant.transferId, operationId, route, source.otherOwner)).toThrow();
    expect(() => sourceHost.trackOutgoing(grant.transferId, randomUUID(), route, source.owner)).toThrow();
    sourceHost.trackOutgoing(grant.transferId, operationId, route, source.owner);
    sourceHost.trackOutgoing(grant.transferId, operationId, route, source.owner);
    expect(() => sourceHost.trackOutgoing(grant.transferId, operationId, { ...route, backendId: "different" }, source.owner)).toThrow();
    expect(identify(source.otherOwner)).toBeUndefined();
    expect(identify(source.owner)).toEqual({ operationId, generation: 1, sessionId: "session-1", destinationServerId: "server-destination", route });
    await sourceHost.close();
    source.store.close();
    const store = new OperationalStore(join(source.dataDir, "store.sqlite"));
    cleanups.push(async () => store.close());
    const restarted = new TaskCopyHost({
      store, host: createFakeSessionHost({ source }), connections: new ConnectionManager(store), artifacts: source.artifacts,
      dataDirectory: source.dataDir, serverId: "server-source", applicationVersion: "0.1.0", allowInsecureLoopback: true, allowInsecureLan: false
    });
    cleanups.push(() => restarted.close());
    const scope = ["session-1", "server-destination"] as const;
    expect(() => restarted.acknowledgeOutgoing(...scope, randomUUID(), source.owner)).toThrow();
    restarted.acknowledgeOutgoing(...scope, operationId, source.otherOwner);
    expect(restarted.outgoing(...scope, source.owner)).toMatchObject({ operationId, route });
    restarted.acknowledgeOutgoing(...scope, operationId, source.owner);
    expect(restarted.outgoing(...scope, source.owner)).toBeUndefined();
  });

  it("remembers a cancellation ahead of the import across restart and rejects a late delivery before fetching", async () => {
    const { source, destination, server, destHost, grant, operationId } = await prepareDelivery();
    const cancelled = await destHost.cancelReceive(operationId, destination.owner);
    expect(cancelled.state).toBe("cancelled");
    await destHost.close();
    destination.store.close();
    const store = new OperationalStore(join(destination.dataDir, "store.sqlite"));
    cleanups.push(async () => store.close());
    const connections = new ConnectionManager(store);
    const host = createFakeSessionHost({ source, destination: { ...destination, store, connections } });
    const restarted = new TaskCopyHost({
      store, host, connections, artifacts: destination.artifacts, dataDirectory: destination.dataDir,
      serverId: "server-destination", applicationVersion: "0.1.0", allowInsecureLoopback: true, allowInsecureLan: false
    });
    cleanups.push(() => restarted.close());
    const receive = async (owner: ConnectionRecord) =>
      restarted.receive({ grant, sourceOrigin: server.origin, backendId: "pi" }, owner, new AbortController().signal);
    expect(restarted.status(operationId, destination.owner).progress).toEqual(cancelled.progress);
    await expect(restarted.cancelReceive(operationId, destination.owner)).resolves.toEqual(cancelled);
    await expect(receive(destination.owner)).rejects.toMatchObject({ code: Code.Canceled });
    expect(() => restarted.status(operationId, destination.otherOwner)).toThrow(expect.objectContaining({ code: Code.Aborted }));
    await expect(restarted.cancelReceive(operationId, destination.otherOwner)).rejects.toMatchObject({ code: Code.Aborted });
    await expect(receive(destination.otherOwner)).rejects.toMatchObject({ code: Code.Aborted });
    expect(store.listTargets()).toHaveLength(0);
    expect(store.listSessions()).toHaveLength(0);
    expect(store.getOperation(operationId)).toMatchObject({ connectionId: destination.owner.id, status: "completed" });
  });

  it("does not declare an unresolved staged import cancelled or accept a second transfer", async () => {
    const { destination, destHost, server, grant, operationId } = await prepareDelivery(async (node, id, targetId) => {
      node.store.claimAuthorizedDeferredEffectOperation(node.owner.id, node.owner.authKeyDigest,
        { id, kind: "import_portable_session", body: { targetId } });
      throw new Error("Missing native response");
    });
    const receive = async () =>
      destHost.receive({ grant, sourceOrigin: server.origin, backendId: "pi" }, destination.owner, new AbortController().signal);
    await expect(receive()).rejects.toThrow("Missing native response");
    await expect(destHost.cancelReceive(operationId, destination.owner)).rejects.toMatchObject({ code: Code.Unavailable });
    expect(() => destHost.status(operationId, destination.owner)).toThrow(expect.objectContaining({ code: Code.Unavailable }));
    await expect(receive()).rejects.toMatchObject({ code: Code.Unavailable });
    expect(destination.store.getOperation(operationId).status).toBe("started");
    expect(destination.store.listTargets()).toHaveLength(1);
  });

  it("never drops a committed copy when cancellation races with or follows commit", async () => {
    const { destination, destHost, server, grant, operationId } = await prepareDelivery();
    const committed = await destHost.receive(
      { grant, sourceOrigin: server.origin, backendId: "pi" },
      destination.owner,
      new AbortController().signal
    );
    const cancelResult = await destHost.cancelReceive(operationId, destination.owner);
    expect(cancelResult.state).toBe("completed");
    expect(cancelResult.receipt).toEqual(committed);
    expect(cancelResult.progress?.state).toBe("completed");
    expect(vi.isMockFunction(destHost.cancelReceive)).toBe(false);
  });
});

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function waitWithSignal(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, error => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}
