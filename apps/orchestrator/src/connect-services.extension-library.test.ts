import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { mkdtemp, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { OrchestratorApplication } from "./application.js";
import { createConnectServices } from "./connect-services.js";
import { ConnectionManager, digestAuthKey } from "./connection-manager.js";
import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";
import { ExtensionLibraryManager } from "./extension-library-manager.js";
import type { PiResourceDescriptor } from "./resource-manager.js";

const EXTENSION_ID = `extension_${"e".repeat(32)}`;
const CONNECTION_ID = "connection-extension-library";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function context(): unknown {
  return { requestHeader: new Headers({ authorization: "Bearer extension-library-test" }), signal: new AbortController().signal };
}

async function invoke<T>(handler: unknown, request: unknown): Promise<T> {
  if (typeof handler !== "function") throw new Error("RPC handler is missing.");
  return await (handler as (input: unknown, handlerContext: unknown) => T | Promise<T>)(request, context());
}

function stubApplication(overrides: Record<string, unknown>): OrchestratorApplication {
  return {
    config: { publicOrigin: "https://orchestrator.example.test" },
    store: {},
    connections: {},
    artifacts: {},
    blobTransfers: {},
    artifactRepository: {},
    workspaces: {},
    workspaceChanges: {},
    scheduler: {},
    adapters: [],
    browserActivity: [],
    close: async () => undefined,
    ...overrides
  } as unknown as OrchestratorApplication;
}

describe("Connect Extension Library boundary", () => {
  it("keeps a trashed Library restorable when the device is revoked before its queued purge begins", async () => {
    const temporaryPath = await mkdtemp(join(tmpdir(), "joko-connect-library-purge-"));
    cleanups.push(() => rm(temporaryPath, { recursive: true, force: true }));
    const store = new OperationalStore(":memory:");
    cleanups.push(async () => { store.close(); });
    const connections = new ConnectionManager(store);
    const connection = store.createConnection({
      id: CONNECTION_ID, name: "Library owner", authKeyDigest: digestAuthKey("extension-library-test")
    });
    const manager = new ExtensionLibraryManager({
      rootDirectory: join(temporaryPath, "libraries"), freeBytes: async () => 64 * 1024 * 1024 * 1024
    });
    await manager.initialize();
    cleanups.push(() => manager.close());
    const authority = {
      extensionId: EXTENSION_ID, extensionRevision: 7n, name: "Canvas", resourceId: "resource-library",
      resourceRevision: 5n, discoveredRevision: "sha256:library", backendId: "pi", backendRevision: 9n,
      backendGeneration: 3, library: { schemaVersion: 1 as const, extensionEntry: "extensions/canvas.ts" }
    };
    const sessionOptions = {
      authority, surfaceId: `extension_surface_${"5".repeat(32)}`, surfaceExpiresAt: Date.now() + 600_000,
      assertAuthorityCurrent: () => undefined
    };
    const opened = await manager.openSession({ ...sessionOptions, connectionId: CONNECTION_ID });
    await manager.write(opened.sessionId, CONNECTION_ID, { path: "kept.txt", bytes: Buffer.from("kept") });
    const trashed = await manager.trashLibrary({ ...sessionOptions, confirmation: authority.name });
    const services = createConnectServices(stubApplication({ store, connections, extensionLibraries: manager, sessionHost: {} }));

    const lease = await manager.acquireAuthorityChange(EXTENSION_ID);
    try {
      const purge = invoke(services.extension.purgeExtensionLibraryTrash, { trashId: trashed.trashId, confirmation: authority.name });
      const rejected = expect(purge).rejects.toMatchObject({ code: "AUTH_REVOKED" });
      connections.revokeDevice(connection.deviceId);
      await lease.release();
      await rejected;
    } finally {
      await lease.release();
    }

    expect(manager.listTrash()).toEqual([trashed]);
    await manager.restoreTrash({ trashId: trashed.trashId, confirmation: authority.name, assertCurrent: () => {} });
    const recovered = await manager.openSession({ ...sessionOptions, connectionId: "second-owner" });
    await expect(manager.read(recovered.sessionId, "second-owner", { path: "kept.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("kept") });
  });

  it("maps the bounded file and SQL protocol and revokes exact authority and connection sessions", async () => {
    const temporaryPath = await mkdtemp(join(tmpdir(), "joko-connect-extension-library-"));
    cleanups.push(() => rm(temporaryPath, { recursive: true, force: true }));
    const manager = new ExtensionLibraryManager({
      rootDirectory: join(temporaryPath, "libraries"),
      freeBytes: async () => 64 * 1024 * 1024 * 1024
    });
    await manager.initialize();
    cleanups.push(() => manager.close());

    let entry = extensionEntry();
    const resource = extensionResource();
    let revoked: (() => void) | undefined;
    let surfaceCurrent = true;
    const surfaceId = `extension_surface_${"3".repeat(32)}`;
    const fence = vi.fn();
    const services = createConnectServices(stubApplication({
      store: {
        getBackend: () => ({ revision: 9n, descriptor: { id: "pi", instanceGeneration: 3 } })
      },
      connections: {
        authenticate: () => ({
          id: CONNECTION_ID,
          name: "Extension Library tests",
          authKeyDigest: "digest",
          state: "active",
          pairedAt: 1,
          revision: 1n
        }),
        fence,
        onRevoked: (_connectionId: string, listener: () => void) => {
          revoked = listener;
          return () => undefined;
        }
      },
      piResources: { list: () => [resource], get: () => resource },
      extensionCatalog: {
        reconcile: () => ({ revision: 1n, entries: [entry], recoveredFromCorruption: false }),
        get: () => entry
      },
      extensionLibraries: manager,
      extensionMainViews: {
        getSurface: async (id: string, connectionId: string) => {
          if (!surfaceCurrent || id !== surfaceId || connectionId !== CONNECTION_ID) throw new ConnectError("Surface was revoked.", Code.NotFound);
          return { id: surfaceId, extensionId: EXTENSION_ID, expiresAt: Date.now() + 600_000,
            authority: { extensionId: EXTENSION_ID, resourceId: resource.id, resourceRevision: resource.versionNumber,
              discoveredRevision: resource.discoveredRevision, backendId: resource.backendId, backendRevision: 9n,
              backendGeneration: 3, extensionEntry: entry.library!.extensionEntry, library: { schemaVersion: 1 } } };
        },
        closeSurface: async () => { surfaceCurrent = false; return true; },
        closeConnection: async () => { surfaceCurrent = false; }
      },
      sessionHost: {}
    }));

    const overview = await invoke<contract.GetExtensionLibraryOverviewResponse>(
      services.extension.getExtensionLibraryOverview,
      { extensionId: EXTENSION_ID, expectedRevision: { value: 7n } }
    );
    expect(overview.library).toMatchObject({
      extensionId: EXTENSION_ID,
      name: "Canvas",
      state: contract.ExtensionLibraryState.READY,
      files: 0,
      bytes: 0n
    });

    const opened = await invoke<contract.OpenExtensionLibraryResponse>(services.extension.openExtensionLibrary, {
      extensionId: EXTENSION_ID,
      surfaceId,
      expectedRevision: { value: 7n }
    });
    const sessionId = opened.library?.sessionId;
    expect(sessionId).toMatch(/^library_session_[a-f0-9]{32}$/u);
    expect(opened.library).not.toHaveProperty("path");
    expect(opened.library?.limits).toMatchObject({
      maximumReadBytes: 16n * 1024n * 1024n,
      maximumStreamBytes: 8n * 1024n * 1024n * 1024n,
      maximumFiles: 50_000
    });

    const written = await libraryCall(services.extension.callExtensionLibrary, sessionId!, {
      case: "write",
      value: { path: "notes/hello.txt", content: new TextEncoder().encode("hello"), ifNotExists: true }
    });
    expect(written.result).toMatchObject({
      case: "write",
      value: { path: "notes/hello.txt", bytes: 5n }
    });
    const read = await libraryCall(services.extension.callExtensionLibrary, sessionId!, {
      case: "read",
      value: { path: "notes/hello.txt" }
    });
    expect(read.result.case).toBe("read");
    if (read.result.case !== "read") throw new Error("Expected a Library read result.");
    expect(new TextDecoder().decode(read.result.value.content)).toBe("hello");
    expect(read.result.value.path).toBe("notes/hello.txt");

    const client = createClient(contract.ExtensionService, createRouterTransport(router => router.service(contract.ExtensionService, services.extension)));
    const call = (operation: contract.ExtensionLibraryCall["operation"]) => client.callExtensionLibrary({ sessionId: sessionId!, call: { operation } }, {
      headers: { authorization: "Bearer extension-library-test" }
    });
    const upload = (await call({ case: "writeBegin", value: create(contract.ExtensionLibraryWriteBeginOperationSchema, {
      path: "notes/chunks.txt", totalBytes: 4n
    }) })).result?.result;
    if (upload?.case !== "stream") throw new Error("Expected an open Library write stream.");
    const streamId = upload.value.streamId;
    const chunk = (sequence: number, text: string) => call({ case: "writeChunk", value: create(contract.ExtensionLibraryWriteChunkOperationSchema, {
      streamId, sequence, content: new TextEncoder().encode(text)
    }) });
    expect((await chunk(0, "ab")).result?.result).toMatchObject({ case: "stream", value: { streamId, nextSequence: 1, receivedBytes: 2n } });
    const missingFile = await call({ case: "read", value: create(contract.ExtensionLibraryReadOperationSchema, { path: "notes/missing.txt" }) }).catch(ConnectError.from);
    expect(missingFile).toMatchObject({ code: Code.NotFound });
    expect(ConnectError.from(missingFile).findDetails(contract.ErrorInfoSchema)).toMatchObject([{ code: contract.EXTENSION_LIBRARY_FILE_NOT_FOUND }]);
    expect((await chunk(1, "cd")).result?.result).toMatchObject({ case: "stream", value: { streamId, receivedBytes: 4n } });
    expect((await call({ case: "writeCommit", value: create(contract.ExtensionLibraryWriteCommitOperationSchema, { streamId }) })).result?.result)
      .toMatchObject({ case: "write", value: { path: "notes/chunks.txt", bytes: 4n } });
    const missingSession = await client.callExtensionLibrary({ sessionId: `library_session_${"0".repeat(32)}`, call: { operation: {
      case: "read", value: create(contract.ExtensionLibraryReadOperationSchema, { path: "notes/hello.txt" })
    } } }, { headers: { authorization: "Bearer extension-library-test" } }).catch(ConnectError.from);
    expect(missingSession).toMatchObject({ code: Code.NotFound });
    expect(ConnectError.from(missingSession).findDetails(contract.ErrorInfoSchema)).toEqual([]);

    const path = "notes/hello.txt";
    const callExact = (operation: contract.ExtensionLibraryCall["operation"], match: string, onHeader?: (headers: Headers) => void) =>
      client.callExtensionLibrary({ sessionId: sessionId!, call: { operation } }, {
        headers: { authorization: "Bearer extension-library-test", "if-match": match }, ...(onHeader === undefined ? {} : { onHeader })
      });
    let tag: string | null = null;
    const selection = await callExact({ case: "stat", value: create(contract.ExtensionLibraryStatOperationSchema, { path }) }, "*",
      headers => { tag = headers.get("etag"); });
    expect(tag).toMatch(/^"[a-f0-9]{64}"$/u);
    expect(selection.result?.result).toMatchObject({ case: "stat", value: { path, bytes: 5n } });
    expect(selection.result?.result.value).not.toHaveProperty("sourceTag");
    const range = { case: "read", value: create(contract.ExtensionLibraryReadOperationSchema, { path, offset: 1n, length: 3n }) } as const;
    const original = await callExact(range, tag!);
    expect(original.result?.result).toMatchObject({ case: "read", value: { path, content: new TextEncoder().encode("ell") } });

    const bound = await invoke<contract.GetExtensionLibraryOverviewResponse>(
      services.extension.getExtensionLibraryOverview,
      { extensionId: EXTENSION_ID, expectedRevision: { value: 7n } }
    );
    const location = bound.library?.location;
    if (location === undefined) throw new Error("The opened Library must have a bound location.");
    const originalPath = join(location.path, "notes", "hello.txt");
    const originalTime = await stat(originalPath);
    await rename(originalPath, `${originalPath}.original`);
    await writeFile(originalPath, "other");
    await utimes(originalPath, originalTime.atime, originalTime.mtime);
    await expect(callExact(range, tag!)).rejects.toMatchObject({ code: Code.Aborted });
    await callExact({ case: "stat", value: create(contract.ExtensionLibraryStatOperationSchema, { path }) }, "*",
      headers => { tag = headers.get("etag"); });
    const replacement = await callExact(range, tag!);
    expect(replacement.result?.result).toMatchObject({ case: "read", value: { path, content: new TextEncoder().encode("the") } });

    const openedDatabase = await libraryCall(services.extension.callExtensionLibrary, sessionId!, {
      case: "sqlOpen",
      value: { path: "state.sqlite", create: true, readOnly: false }
    });
    if (openedDatabase.result.case !== "sqlHandle") throw new Error("Expected a SQLite handle.");
    const handleId = openedDatabase.result.value.handleId;
    await libraryCall(services.extension.callExtensionLibrary, sessionId!, {
      case: "sqlExecute",
      value: {
        handleId,
        statement: create(contract.ExtensionLibrarySqlStatementSchema, {
          sql: "CREATE TABLE cards(id INTEGER PRIMARY KEY, title TEXT NOT NULL)"
        })
      }
    });
    await libraryCall(services.extension.callExtensionLibrary, sessionId!, {
      case: "sqlExecute",
      value: {
        handleId,
        statement: create(contract.ExtensionLibrarySqlStatementSchema, {
          sql: "INSERT INTO cards(title) VALUES (?)",
          parameters: [create(contract.ExtensionLibrarySqlValueSchema, {
            value: { case: "textValue", value: "first" }
          })]
        })
      }
    });
    const selected = await libraryCall(services.extension.callExtensionLibrary, sessionId!, {
      case: "sqlExecute",
      value: {
        handleId,
        statement: create(contract.ExtensionLibrarySqlStatementSchema, {
          sql: "SELECT id, title FROM cards"
        })
      }
    });
    expect(selected.result).toMatchObject({
      case: "sqlResult",
      value: {
        rows: [{ cells: [
          { name: "id", value: { value: { case: "integerValue", value: "1" } } },
          { name: "title", value: { value: { case: "textValue", value: "first" } } }
        ] }]
      }
    });

    const namedId = create(contract.ExtensionLibrarySqlValueSchema, { value: { case: "numberValue", value: 7 } });
    const namedTitle = create(contract.ExtensionLibrarySqlValueSchema, { value: { case: "textValue", value: "seventh" } });
    await expect(call({ case: "sqlExecute", value: create(contract.ExtensionLibrarySqlExecuteOperationSchema, {
      handleId, statement: { sql: "INSERT INTO cards(id, title) VALUES (:id, :title)", namedParameters: { id: namedId, title: namedTitle } }
    }) })).resolves.toMatchObject({ result: { result: { case: "sqlResult", value: { changes: "1" } } } });
    const namedStatement = { sql: "SELECT title FROM cards WHERE id = :id", namedParameters: { id: namedId } };
    const namedRow = { cells: [{ name: "title", value: { value: { case: "textValue", value: "seventh" } } }] };
    await expect(call({ case: "sqlExecute", value: create(contract.ExtensionLibrarySqlExecuteOperationSchema, {
      handleId, statement: namedStatement
    }) })).resolves.toMatchObject({ result: { result: { case: "sqlResult", value: { rows: [namedRow] } } } });
    await expect(call({ case: "sqlBatch", value: create(contract.ExtensionLibrarySqlBatchOperationSchema, {
      handleId, statements: [namedStatement, { sql: "SELECT title FROM cards WHERE id = ?", parameters: [namedId] }]
    }) })).resolves.toMatchObject({ result: { result: { case: "sqlBatch", value: { results: [{ rows: [namedRow] }, { rows: [namedRow] }] } } } });
    await expect(call({ case: "sqlExecute", value: create(contract.ExtensionLibrarySqlExecuteOperationSchema, {
      handleId, statement: { ...namedStatement, parameters: [namedId] }
    }) })).rejects.toMatchObject({ code: Code.InvalidArgument });

    await expect(libraryCall(services.extension.callExtensionLibrary, sessionId!, {
      case: "read",
      value: { path: "D:\\private.txt" }
    })).rejects.toMatchObject({ code: Code.InvalidArgument });

    entry = { ...entry, revision: 8n };
    await expect(callExact({ case: "stat", value: create(contract.ExtensionLibraryStatOperationSchema, { path }) }, tag!))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(libraryCall(services.extension.callExtensionLibrary, sessionId!, {
      case: "read",
      value: { path: "notes/hello.txt" }
    })).rejects.toMatchObject({ code: Code.NotFound });
    expect(fence).toHaveBeenCalled();

    const reopened = await invoke<contract.OpenExtensionLibraryResponse>(services.extension.openExtensionLibrary, {
      extensionId: EXTENSION_ID,
      surfaceId,
      expectedRevision: { value: 8n }
    });
    await expect(invoke(services.extension.openExtensionLibrary, {
      extensionId: EXTENSION_ID, expectedRevision: { value: 8n }, surfaceId: `extension_surface_${"4".repeat(32)}`
    })).rejects.toMatchObject({ code: Code.NotFound });
    await invoke(services.extension.closeExtensionMainView, { surfaceId });
    await expect(libraryCall(services.extension.callExtensionLibrary, reopened.library!.sessionId, {
      case: "write", value: { path: "notes/late.txt", content: new TextEncoder().encode("late") }
    })).rejects.toMatchObject({ code: Code.NotFound });
    surfaceCurrent = true;
    const connectionSession = await invoke<contract.OpenExtensionLibraryResponse>(services.extension.openExtensionLibrary, {
      extensionId: EXTENSION_ID, expectedRevision: { value: 8n }, surfaceId
    });
    revoked?.();
    await vi.waitFor(async () => {
      await expect(manager.closeSession(connectionSession.library!.sessionId, CONNECTION_ID)).resolves.toBe(false);
    });
  });
});

async function libraryCall(
  handler: unknown,
  sessionId: string,
  operation: { readonly case: string; readonly value: unknown }
): Promise<contract.ExtensionLibraryCallResult> {
  const response = await invoke<contract.CallExtensionLibraryResponse>(handler, {
    sessionId,
    call: create(contract.ExtensionLibraryCallSchema, {
      operation: operation as contract.ExtensionLibraryCall["operation"]
    })
  });
  if (response.result === undefined) throw new Error("Library call response is missing its result.");
  return response.result;
}

function extensionEntry(): ExtensionCatalogDescriptor {
  return {
    id: EXTENSION_ID,
    revision: 7n,
    owner: {
      kind: "resource",
      resourceId: "resource-library",
      discoveredRevision: "sha256:library",
      resourceVersion: 5n
    },
    source: "local",
    installed: true,
    installState: "installed",
    name: "Canvas",
    version: "1.0.0",
    author: "Joko",
    description: "Canvas extension",
    enabled: true,
    library: { schemaVersion: 1, extensionEntry: "extensions/canvas.ts" },
    sidebarSupported: false,
    sidebarVisible: false,
    tools: [],
    permissions: [],
    commands: [],
    setup: { state: "not_required", revision: 0n, fields: [] },
    useSupported: false
  };
}

function extensionResource(): PiResourceDescriptor {
  return {
    id: "resource-library",
    backendId: "pi",
    kind: "package",
    scope: "managed",
    name: "@sample/canvas",
    version: "1.0.0",
    sourceKind: "local",
    sourceIdentity: "local-canvas",
    sourceDisplay: "Canvas package",
    canonicalPathFingerprint: `sha256:${"a".repeat(64)}`,
    symbolicLinkDetected: false,
    specialFileDetected: false,
    discoveredRevision: "sha256:library",
    resourceDetails: [{
      kind: "extension",
      name: "canvas.ts",
      entryPath: "extensions/canvas.ts",
      library: { schemaVersion: 1 },
      compatibility: "supported",
      compatibilityIssues: [],
      detectedApis: [],
      adaptedApis: [],
      unsupportedApis: []
    }],
    runtimeRequirements: [],
    warnings: [],
    disabledLifecycleScripts: [],
    canToggle: true,
    requiresExtensionApproval: false,
    postMutationNotice: false,
    state: "loaded",
    enabled: true,
    versionNumber: 5n,
    updatedAt: 1,
    packageIdentity: "@sample/canvas"
  };
}
