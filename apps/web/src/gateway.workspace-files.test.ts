import { unicodeCorpus } from "./i18n/test-corpus.js";
import { deferred } from "./deferred.test-support.js";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type Transport } from "@connectrpc/connect";
import {
  ErrorInfoSchema,
  EventCursorSchema,
  DiffLineKind,
  FileChangeKind,
  FileKind,
  GetSnapshotResponseSchema,
  GitFileStatus,
  GitDiffSource,
  ListWorkspaceChangeSetsResponseSchema,
  ListWorkspaceEntriesResponseSchema,
  ListWorkspaceFilesResponseSchema,
  OperationState,
  PreviewWorkspaceRewindResponseSchema,
  ReadWorkspaceFileResponseSchema,
  SearchWorkspaceResponseSchema,
  SnapshotSchema,
  StreamEventsResponseSchema,
  SubmitOperationResponseSchema,
  StreamWorkspaceSearchResponseSchema,
  TargetState,
  WorkspaceEntryCreateKind,
  WorkspaceEntryListingPolicy,
  WorkspaceFileChangeKind,
  WatchWorkspaceFileChangesResponseSchema,
  type Snapshot,
  workspaceEntryAbsentRevision
} from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { createOrchestratorGateway } from "./gateway.js";

describe("formal Workspace Files gateway", () => {
  it.each([true, false])("projects committed workspace trust past an in-flight owner snapshot (trusted=%s)", async trusted => {
    let serverTrusted = !trusted;
    let delayListing = false;
    let releaseListing: (() => void) | undefined;
    const writes: boolean[] = [];
    const shown: (boolean | undefined)[] = [];
    const transport = transportFor(async (method, input) => {
      if (method.localName === "listWorkspaceEntries") {
        if (delayListing) {
          delayListing = false;
          await new Promise<void>(resolve => { releaseListing = resolve; });
        }
        return create(ListWorkspaceEntriesResponseSchema);
      }
      if (method.localName !== "submitOperation") throw new Error(`Unexpected RPC ${method.localName}`);
      expect(input.mutation.payload).toMatchObject({ case: "setWorkspaceTrust", value: { workspaceId: "workspace-1", trusted } });
      serverTrusted = input.mutation.payload.value.trusted;
      writes.push(serverTrusted);
      return create(SubmitOperationResponseSchema, { operation: {
        operationId: input.operationId, connectionId: input.connectionId, state: OperationState.SUCCEEDED,
        result: { payload: { case: "workspace", value: { workspaceId: "workspace-1", targetId: "target-1", trusted: serverTrusted } } }
      } });
    }, () => {
      const snapshot = snapshotWithProject();
      snapshot.workspaces[0]!.trusted = serverTrusted;
      return snapshot;
    });
    const gateway = createOrchestratorGateway(
      { id: "connection-trust", deviceId: "device-test", serverId: "server-test", name: "Browser", origin: "https://orchestrator.example" },
      "secret", { onSnapshot: snapshot => shown.push(snapshot.workspaces.find(workspace => workspace.id === "workspace-1")?.trusted) },
      () => transport
    );
    try {
      await gateway.connect({ snapshotOnly: true });
      expect(shown.at(-1)).toBe(!trusted);
      delayListing = true;
      const earlier = gateway.refresh();
      await vi.waitFor(() => expect(releaseListing).toBeTypeOf("function"));
      const update = gateway.setWorkspaceTrust("workspace-1", trusted);
      await vi.waitFor(() => expect(writes).toEqual([trusted]));
      releaseListing!();
      await Promise.all([earlier, update]);
      await vi.waitFor(() => expect(shown.at(-1)).toBe(trusted));
      expect(writes).toEqual([trusted]);
    } finally { releaseListing?.(); gateway.disconnect(); }
  });

  it.each([true, false])("projects committed workspace trust after an unrelated event overtakes the owner's refreshed catalog (trusted=%s)", async trusted => {
    let serverTrusted = !trusted, sequence = 1n, catalogs = 0;
    const listingStarted = deferred<void>(), finishListing = deferred<void>();
    const sendEvent = deferred<void>(), finishStream = deferred<void>();
    const writes: boolean[] = [];
    const shown: { cursor: bigint; trusted: boolean | undefined }[] = [];
    const transport = transportFor(async (method, input) => {
      if (method.localName === "listWorkspaceEntries") {
        if (catalogs === 2) { listingStarted.resolve(); await finishListing.promise; }
        return create(ListWorkspaceEntriesResponseSchema);
      }
      if (method.localName !== "submitOperation") throw new Error(`Unexpected RPC ${method.localName}`);
      expect(input.mutation.payload).toMatchObject({ case: "setWorkspaceTrust", value: { workspaceId: "workspace-1", trusted } });
      serverTrusted = input.mutation.payload.value.trusted;
      writes.push(serverTrusted);
      return create(SubmitOperationResponseSchema, { operation: { operationId: input.operationId, state: OperationState.SUCCEEDED,
        result: { payload: { case: "workspace", value: { workspaceId: "workspace-1", targetId: "target-1", trusted: serverTrusted } } } } });
    }, () => {
      catalogs += 1;
      const snapshot = snapshotWithProject();
      snapshot.generation = 1n;
      snapshot.resumeCursor = create(EventCursorSchema, { generation: 1n, sequence });
      snapshot.workspaces[0]!.trusted = serverTrusted;
      return snapshot;
    }, async function* (method) {
      expect(method.localName).toBe("streamEvents");
      await sendEvent.promise;
      yield create(StreamEventsResponseSchema, { event: { cursor: { generation: 1n, sequence },
        payload: { kind: { case: "operationChanged", value: { operation: { operationId: "another-operation", state: OperationState.SUCCEEDED } } } } } });
      await finishStream.promise;
    });
    const gateway = createOrchestratorGateway(
      { id: "connection-trust", deviceId: "device-test", serverId: "server-test", name: "Browser", origin: "https://orchestrator.example" },
      "secret", { onSnapshot: snapshot => shown.push({ cursor: snapshot.cursor, trusted: snapshot.workspaces[0]?.trusted }) }, () => transport
    );
    try {
      await gateway.connect();
      await gateway.setWorkspaceTrust("workspace-1", trusted);
      await listingStarted.promise;
      sequence = 2n; sendEvent.resolve();
      await vi.waitFor(() => expect(shown.at(-1)).toEqual({ cursor: 2n, trusted: !trusted }));
      finishListing.resolve();
      await vi.waitFor(() => expect(shown.at(-1)).toEqual({ cursor: 2n, trusted }));
      expect(catalogs).toBe(3);
      expect(writes).toEqual([trusted]);
    } finally { gateway.disconnect(); sendEvent.resolve(); finishStream.resolve(); finishListing.resolve(); }
  });

  it("paints previous text immediately while actual reads still revalidate the original source", async () => {
    let body = "first", reads = 0;
    const transport = transportFor(method => {
      if (method.localName !== "readWorkspaceFile") throw new Error("Unexpected file request");
      reads++;
      return textResponse("src/a.ts", body);
    }, snapshotWithWorkspace());
    const gateway = await connectedGateway(transport);
    expect(gateway.peekWorkspaceFile?.("workspace-1", "src/a.ts")).toBeUndefined();
    await gateway.readWorkspaceFile("workspace-1", "src/a.ts");
    body = "second";
    expect(gateway.peekWorkspaceFile?.("workspace-1", "src/a.ts")?.text).toBe("first");
    expect(reads).toBe(1);
    expect((await gateway.readWorkspaceFile("workspace-1", "src/a.ts")).text).toBe("second");
    expect(gateway.peekWorkspaceFile?.("workspace-1", "src/a.ts")?.text).toBe("second");
    const other = await connectedGateway(transport);
    expect(other.peekWorkspaceFile?.("workspace-1", "src/a.ts")).toBeUndefined();
    gateway.disconnect(); other.disconnect();
    expect(gateway.peekWorkspaceFile?.("workspace-1", "src/a.ts")).toBeUndefined();
  });

  it("retires only the replaced text preview after a successful Blob read without a watcher event", async () => {
    const path = "src/data.txt", sibling = "src/other.txt";
    let current = textResponse(path, "before");
    const gateway = await connectedGateway(transportFor((method, input) => {
      if (method.localName !== "readWorkspaceFile") throw new Error("Unexpected file request");
      return input.relativePath === sibling ? textResponse(sibling, "unchanged") : current;
    }, snapshotWithWorkspace()));
    try {
      await gateway.readWorkspaceFile("workspace-1", path);
      await gateway.readWorkspaceFile("workspace-1", sibling);
      expect(gateway.peekWorkspaceFile?.("workspace-1", path)?.text).toBe("before");

      current = blobResponse(path);
      await expect(gateway.readWorkspaceFile("workspace-1", path)).resolves.toMatchObject({ kind: "blob", blobId: "replacement" });
      expect(gateway.peekWorkspaceFile?.("workspace-1", path)).toBeUndefined();
      expect(gateway.peekWorkspaceFile?.("workspace-1", sibling)?.text).toBe("unchanged");

      current = textResponse(path, "after");
      await gateway.readWorkspaceFile("workspace-1", path);
      expect(gateway.peekWorkspaceFile?.("workspace-1", path)?.text).toBe("after");
    } finally { gateway.disconnect(); }
  });

  describe("workspace preview read ordering", () => {
    type Reply = ReturnType<typeof textResponse>;
    const path = "src/data.txt", sibling = "src/other.txt";
    const queuedGateway = (...replies: (Reply | Promise<Reply>)[]) => connectedGateway(transportFor((method, input) => {
      if (method.localName !== "readWorkspaceFile") throw new Error("Unexpected file request");
      if (input.relativePath === sibling) return textResponse(sibling, "independent");
      if (input.relativePath !== path || !replies.length) throw new Error("Unexpected preview read");
      return replies.shift();
    }, snapshotWithWorkspace()));

    it.each([["text", "blob"], ["blob", "text"], ["text", "text"]])(
      "returns the earlier %s response without overwriting a newer %s result", async (earlier, newer) => {
        const slow = deferred<Reply>();
        const gateway = await queuedGateway(textResponse(path, "seed"), slow.promise, newer === "blob" ? blobResponse(path) : textResponse(path, "fresh"));
        try {
          await gateway.readWorkspaceFile("workspace-1", path);
          const pending = gateway.readWorkspaceFile("workspace-1", path);
          await expect(gateway.readWorkspaceFile("workspace-1", path)).resolves.toMatchObject({ kind: newer });
          slow.resolve(earlier === "blob" ? blobResponse(path) : textResponse(path, "old"));
          await expect(pending).resolves.toMatchObject(earlier === "blob" ? { kind: "blob", blobId: "replacement" } : { kind: "text", text: "old" });
          const cached = gateway.peekWorkspaceFile?.("workspace-1", path);
          if (newer === "blob") expect(cached).toBeUndefined();
          else expect(cached?.text).toBe("fresh");
        } finally { gateway.disconnect(); }
      }
    );

    it("keeps the active read when an intermediate read fails and another path completes", async () => {
      const old = deferred<Reply>(), middle = deferred<Reply>(), latest = deferred<Reply>();
      const gateway = await queuedGateway(textResponse(path, "seed"), old.promise, middle.promise, latest.promise);
      try {
        await gateway.readWorkspaceFile("workspace-1", path);
        const first = gateway.readWorkspaceFile("workspace-1", path);
        const failure = expect(gateway.readWorkspaceFile("workspace-1", path)).rejects.toMatchObject({ code: Code.Unavailable });
        const current = gateway.readWorkspaceFile("workspace-1", path);
        await gateway.readWorkspaceFile("workspace-1", sibling);
        expect(gateway.peekWorkspaceFile?.("workspace-1", sibling)?.text).toBe("independent");
        middle.reject(new ConnectError("offline", Code.Unavailable));
        await failure;
        old.resolve(textResponse(path, "stale"));
        await expect(first).resolves.toMatchObject({ text: "stale" });
        expect(gateway.peekWorkspaceFile?.("workspace-1", path)?.text).toBe("seed");
        latest.resolve(textResponse(path, "current"));
        await current;
        expect(gateway.peekWorkspaceFile?.("workspace-1", path)?.text).toBe("current");
      } finally { gateway.disconnect(); }
    });

    it.each([Code.Unavailable, Code.PermissionDenied, Code.Canceled])("never promotes an older read after the latest fails (%i)", async code => {
      const slow = deferred<Reply>(), latest = deferred<Reply>();
      const gateway = await queuedGateway(textResponse(path, "seed"), slow.promise, latest.promise, textResponse(path, "retry"));
      try {
        await gateway.readWorkspaceFile("workspace-1", path);
        const pending = gateway.readWorkspaceFile("workspace-1", path);
        const failure = expect(gateway.readWorkspaceFile("workspace-1", path)).rejects.toMatchObject({ code });
        latest.reject(new ConnectError("read failed", code));
        await failure;
        slow.resolve(textResponse(path, "stale"));
        await expect(pending).resolves.toMatchObject({ text: "stale" });
        expect(gateway.peekWorkspaceFile?.("workspace-1", path)?.text).toBe(code === Code.Unavailable ? "seed" : undefined);
        await gateway.readWorkspaceFile("workspace-1", path);
        expect(gateway.peekWorkspaceFile?.("workspace-1", path)?.text).toBe("retry");
      } finally { gateway.disconnect(); }
    });
  });

  it("keeps transient failure copies but retires cache on denied reads and workspace replacement", async () => {
    let failure: Code | undefined;
    const snapshot = snapshotWithWorkspace();
    const gateway = await connectedGateway(transportFor(method => {
      if (method.localName !== "readWorkspaceFile") throw new Error("Unexpected file request");
      if (failure) throw new ConnectError("file request failed", failure);
      return textResponse("src/a.ts", "authorized");
    }, snapshot));
    await gateway.readWorkspaceFile("workspace-1", "src/a.ts");
    failure = Code.Unavailable;
    await expect(gateway.readWorkspaceFile("workspace-1", "src/a.ts")).rejects.toThrow();
    expect(gateway.peekWorkspaceFile?.("workspace-1", "src/a.ts")?.text).toBe("authorized");
    failure = Code.PermissionDenied;
    await expect(gateway.readWorkspaceFile("workspace-1", "src/a.ts")).rejects.toThrow();
    expect(gateway.peekWorkspaceFile?.("workspace-1", "src/a.ts")).toBeUndefined();
    failure = undefined; await gateway.readWorkspaceFile("workspace-1", "src/a.ts");
    snapshot.workspaces[0]!.serverPathDisplay = "different-root"; await gateway.refresh();
    expect(gateway.peekWorkspaceFile?.("workspace-1", "src/a.ts")).toBeUndefined();
    gateway.disconnect();
  });

  it("discards a late response after reconnecting the same Gateway", async () => {
    let finish!: (value: unknown) => void;
    const gateway = await connectedGateway(transportFor(method => {
      if (method.localName !== "readWorkspaceFile") throw new Error("Unexpected file request");
      return new Promise(resolve => { finish = resolve; });
    }, snapshotWithWorkspace()));
    const pending = gateway.readWorkspaceFile("workspace-1", "src/a.ts");
    const rejected = expect(pending).rejects.toThrow();
    await gateway.connect(); finish(textResponse("src/a.ts", "old connection")); await rejected;
    expect(gateway.peekWorkspaceFile?.("workspace-1", "src/a.ts")).toBeUndefined();
    gateway.disconnect();
  });

  it("invalidates watcher paths and cannot repopulate them from an earlier in-flight read", async () => {
    let finish: ((value: unknown) => void) | undefined;
    let waiting = false;
    const gateway = await connectedGateway(transportFor(method => {
      if (method.localName !== "readWorkspaceFile") throw new Error("Unexpected file request");
      return waiting ? new Promise(resolve => { finish = resolve; }) : textResponse("src/a.ts", "old");
    }, snapshotWithWorkspace(), method => method.localName === "watchWorkspaceFileChanges"
      ? workspaceChanges([create(WatchWorkspaceFileChangesResponseSchema, { change: { workspaceId: "workspace-1", kind: WorkspaceFileChangeKind.MODIFIED,
          relativePath: "src/a.ts", sequence: 1n, streamRevision: "watch-1" } })]) : idleStream()));
    await gateway.readWorkspaceFile("workspace-1", "src/a.ts"); waiting = true;
    const pending = gateway.readWorkspaceFile("workspace-1", "src/a.ts");
    for await (const _change of gateway.watchWorkspaceFileChanges({ kind: "workspace", workspaceId: "workspace-1" })) { /* consume the real invalidation */ }
    expect(gateway.peekWorkspaceFile?.("workspace-1", "src/a.ts")).toBeUndefined();
    finish!(textResponse("src/a.ts", "earlier read")); await pending;
    expect(gateway.peekWorkspaceFile?.("workspace-1", "src/a.ts")).toBeUndefined(); gateway.disconnect();
  });

  it("maps the typed workspace watcher stream and rejects absolute path leakage", async () => {
    const streamInputs: any[] = [];
    const transport = transportFor(
      async (method) => { throw new Error(`Unexpected unary RPC ${method.localName}`); },
      create(SnapshotSchema),
      (method, input) => {
        if (method.localName !== "watchWorkspaceFileChanges") return idleStream();
        streamInputs.push(input);
        return workspaceChanges([
          create(WatchWorkspaceFileChangesResponseSchema, {
            change: {
              workspaceId: "workspace-1",
              kind: WorkspaceFileChangeKind.RESYNC,
              sequence: 1n,
              streamRevision: "stream-1",
              observedAt: { seconds: 10n, nanos: 0 }
            }
          }),
          create(WatchWorkspaceFileChangesResponseSchema, {
            change: {
              workspaceId: "workspace-1",
              kind: WorkspaceFileChangeKind.MODIFIED,
              relativePath: "src/App.tsx",
              revision: {
                sha256Hex: "",
                opaqueRevision: "meta:2",
                byteSize: 42n,
                modifiedAt: { seconds: 11n, nanos: 500_000_000 }
              },
              sequence: 2n,
              streamRevision: "stream-2",
              observedAt: { seconds: 12n, nanos: 0 }
            }
          })
        ]);
      }
    );
    const gateway = await connectedGateway(transport);
    const values = [];
    for await (const change of gateway.watchWorkspaceFileChanges({ kind: "workspace", workspaceId: "workspace-1" })) {
      values.push(change);
    }
    expect(streamInputs).toEqual([{
      scope: { kind: { case: "workspace", value: { workspaceId: "workspace-1" } } }
    }]);
    expect(values).toEqual([
      expect.objectContaining({ kind: "resync", sequence: 1n, workspaceId: "workspace-1" }),
      expect.objectContaining({
        kind: "modified",
        path: "src/App.tsx",
        revision: "meta:2",
        byteSize: 42,
        modifiedAt: 11_500,
        sequence: 2n
      })
    ]);
    gateway.disconnect();

    const unsafeTransport = transportFor(
      async (method) => { throw new Error(`Unexpected unary RPC ${method.localName}`); },
      create(SnapshotSchema),
      (method) => method.localName === "watchWorkspaceFileChanges"
        ? workspaceChanges([create(WatchWorkspaceFileChangesResponseSchema, {
            change: {
              workspaceId: "workspace-1",
              kind: WorkspaceFileChangeKind.CREATED,
              relativePath: "C:\\secrets.txt",
              sequence: 1n,
              streamRevision: "stream-unsafe"
            }
          })])
        : idleStream()
    );
    const unsafeGateway = await connectedGateway(unsafeTransport);
    const unsafe = unsafeGateway.watchWorkspaceFileChanges({ kind: "owner" })[Symbol.asyncIterator]();
    await expect(unsafe.next()).rejects.toThrow(/non-canonical workspace file change path/u);
    unsafeGateway.disconnect();
  });

  it("fails closed on cross-scope and same-path rename watcher responses", async () => {
    const scopedTransport = transportFor(
      async (method) => { throw new Error(`Unexpected unary RPC ${method.localName}`); },
      create(SnapshotSchema),
      (method) => method.localName === "watchWorkspaceFileChanges"
        ? workspaceChanges([create(WatchWorkspaceFileChangesResponseSchema, {
            change: {
              workspaceId: "workspace-other",
              kind: WorkspaceFileChangeKind.RESYNC,
              sequence: 1n,
              streamRevision: "stream-other"
            }
          })])
        : idleStream()
    );
    const scopedGateway = await connectedGateway(scopedTransport);
    const scoped = scopedGateway.watchWorkspaceFileChanges({ kind: "workspace", workspaceId: "workspace-1" })[Symbol.asyncIterator]();
    await expect(scoped.next()).rejects.toThrow(/outside the requested scope/u);
    scopedGateway.disconnect();

    const renameTransport = transportFor(
      async (method) => { throw new Error(`Unexpected unary RPC ${method.localName}`); },
      create(SnapshotSchema),
      (method) => method.localName === "watchWorkspaceFileChanges"
        ? workspaceChanges([create(WatchWorkspaceFileChangesResponseSchema, {
            change: {
              workspaceId: "workspace-1",
              kind: WorkspaceFileChangeKind.RENAMED,
              relativePath: "src/same.ts",
              previousRelativePath: "src/same.ts",
              sequence: 1n,
              streamRevision: "stream-same"
            }
          })])
        : idleStream()
    );
    const renameGateway = await connectedGateway(renameTransport);
    const renamed = renameGateway.watchWorkspaceFileChanges({ kind: "owner" })[Symbol.asyncIterator]();
    await expect(renamed.next()).rejects.toThrow(/identical paths/u);
    renameGateway.disconnect();
  });

  it("keeps literal POSIX workspace paths in the filename index and rename events", async () => {
    const previousPath = "\\notes/file.txt", path = "\\notes/renamed.txt";
    const gateway = await connectedGateway(transportFor(async (method) => {
      expect(method.localName).toBe("listWorkspaceFiles");
      return create(ListWorkspaceFilesResponseSchema, {
        relativePaths: [previousPath, "notes/file.txt"], revision: { etag: "index-1" }
      });
    }, snapshotWithWorkspace("/project"), (method) => method.localName === "watchWorkspaceFileChanges"
      ? workspaceChanges([create(WatchWorkspaceFileChangesResponseSchema, { change: {
        kind: WorkspaceFileChangeKind.RENAMED, workspaceId: "workspace-1", sequence: 1n,
        streamRevision: "stream-1", relativePath: path, previousRelativePath: previousPath
      } })]) : idleStream()));
    try {
      await expect(gateway.listWorkspaceFiles("workspace-1")).resolves.toMatchObject({ paths: [previousPath, "notes/file.txt"] });
      const watcher = gateway.watchWorkspaceFileChanges({ kind: "workspace", workspaceId: "workspace-1" })[Symbol.asyncIterator]();
      await expect(watcher.next()).resolves.toMatchObject({ value: { kind: "renamed", previousPath, path } });
      await watcher.return?.();
    } finally { gateway.disconnect(); }
  });

  it("forwards one directory page and preserves every public entry field", async () => {
    const calls: any[] = [];
    const transport = transportFor(async (method, input) => {
      if (method.localName !== "listWorkspaceEntries") throw new Error(`Unexpected RPC ${method.localName}`);
      calls.push(input);
      return create(ListWorkspaceEntriesResponseSchema, {
        entries: [{
          workspaceId: "workspace-1",
          relativePath: "src/generated",
          displayName: "generated",
          kind: FileKind.DIRECTORY,
          revision: {
            sha256Hex: "a".repeat(64),
            byteSize: 42n,
            modifiedAt: { seconds: 123n, nanos: 456_000_000 },
            opaqueRevision: "entry-revision"
          },
          generated: true,
          ignored: true,
          hidden: true,
          mediaType: "inode/directory"
        }],
        page: { nextPageToken: "directory-next", totalSize: 7n },
        revision: { value: 31n, etag: "directory-revision" }
      });
    }, snapshotWithWorkspace());
    const gateway = await connectedGateway(transport);

    await expect(gateway.listWorkspaceEntryPage("workspace-1", "src", "directory-input", 900, {
      policy: "documentTree",
      includeHidden: true
    })).resolves.toEqual({
      entries: [{
        path: "src/generated",
        name: "generated",
        kind: "directory",
        size: 42,
        modifiedAt: 123_456,
        revision: "entry-revision",
        mediaType: "inode/directory",
        ignored: true,
        hidden: true,
        generated: true,
        status: "modified"
      }],
      nextPageToken: "directory-next",
      totalSize: 7,
      revision: "directory-revision"
    });
    expect(calls.filter((call) => call.parentRelativePath === "src")).toEqual([{
      workspaceId: "workspace-1",
      parentRelativePath: "src",
      includeHidden: true,
      listingPolicy: WorkspaceEntryListingPolicy.DOCUMENT_TREE,
      page: { pageSize: 500, pageToken: "directory-input" }
    }]);
    gateway.disconnect();
  });

  it("collects every directory page and rejects a revision change between pages", async () => {
    const requestedTokens: string[] = [];
    const requestedPolicies: Array<{ readonly includeHidden: boolean; readonly listingPolicy: WorkspaceEntryListingPolicy }> = [];
    const transport = transportFor(async (method, input) => {
      if (method.localName !== "listWorkspaceEntries") throw new Error(`Unexpected RPC ${method.localName}`);
      requestedTokens.push(input.page.pageToken);
      requestedPolicies.push({ includeHidden: input.includeHidden, listingPolicy: input.listingPolicy });
      if (input.parentRelativePath === "stable") {
        return create(ListWorkspaceEntriesResponseSchema, input.page.pageToken === "page-2"
          ? {
              entries: [entry("stable/b.ts", "b.ts", "b-revision")],
              page: { totalSize: 2n },
              revision: { etag: "tree-revision" }
            }
          : {
              entries: [entry("stable/a.ts", "a.ts", "a-revision")],
              page: { nextPageToken: "page-2", totalSize: 2n },
              revision: { etag: "tree-revision" }
            });
      }
      return create(ListWorkspaceEntriesResponseSchema, input.page.pageToken === "drift-2"
        ? {
            entries: [entry("drift/b.ts", "b.ts", "b-revision")],
            page: { totalSize: 2n },
            revision: { etag: "tree-after" }
          }
        : {
            entries: [entry("drift/a.ts", "a.ts", "a-revision")],
            page: { nextPageToken: "drift-2", totalSize: 2n },
            revision: { etag: "tree-before" }
          });
    });
    const gateway = await connectedGateway(transport);

    await expect(gateway.listWorkspaceEntries("workspace-1", "stable")).resolves.toMatchObject([
      { path: "stable/a.ts", revision: "a-revision" },
      { path: "stable/b.ts", revision: "b-revision" }
    ]);
    await expect(gateway.listWorkspaceEntries("workspace-1", "drift")).rejects.toMatchObject({
      name: "GatewayError",
      code: "WORKSPACE_ENTRY_RESULT_CHANGED"
    });
    expect(requestedTokens).toEqual(["", "page-2", "", "drift-2"]);
    expect(requestedPolicies).toEqual(Array.from({ length: 4 }, () => ({
      includeHidden: false,
      listingPolicy: WorkspaceEntryListingPolicy.UNSPECIFIED
    })));
    gateway.disconnect();
  });

  it("collects every root page before publishing the initial Workspace snapshot", async () => {
    const snapshot = snapshotWithProject();
    snapshot.workspaces.push({ ...snapshot.workspaces[0]!, workspaceId: "task-checkout" });
    snapshot.targets.push({ ...snapshot.targets[0]!, targetId: "target-2", workspaceId: "workspace-2" });
    snapshot.workspaces.push({ ...snapshot.workspaces[0]!, workspaceId: "workspace-2", trusted: true });
    const requested: string[] = [];
    const tokens: string[] = [];
    let projected: import("./model.js").AppSnapshot | undefined;
    const transport = transportFor(async (method, input) => {
      if (method.localName !== "listWorkspaceEntries") throw new Error(`Unexpected RPC ${method.localName}`);
      requested.push(input.workspaceId);
      tokens.push(input.page.pageToken);
      return create(ListWorkspaceEntriesResponseSchema, input.page.pageToken === ""
        ? {
            entries: [entry("a.ts", "a.ts", "a-revision")],
            page: { nextPageToken: "root-page-2", totalSize: 2n },
            revision: { etag: "root-revision" }
          }
        : {
            entries: [entry("z.ts", "z.ts", "z-revision")],
            page: { totalSize: 2n },
            revision: { etag: "root-revision" }
          });
    }, snapshot);
    const gateway = createOrchestratorGateway(
      { id: "connection-root-pages", deviceId: "device-test", name: "Workspace Files", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      { onSnapshot: (snapshot) => { projected = snapshot; } },
      () => transport
    );
    await gateway.connect();

    expect(tokens).toEqual(["", "root-page-2"]);
    expect(requested).toEqual(["workspace-1", "workspace-1"]);
    expect(projected?.targets[1]?.trusted).toBe(false);
    expect(projected?.workspaces.slice(1).map(row => row.entries)).toEqual([[], []]);
    expect(projected?.workspaces[0]?.entries).toMatchObject([
      { path: "a.ts", revision: "a-revision" },
      { path: "z.ts", revision: "z-revision" }
    ]);
    gateway.disconnect();
  });

  it("rejects foreign change-set pages and binds the inverse path list to the requested rewind preview", async () => {
    const change = { workspaceId: "workspace-1", sessionId: "session-1", changeSetId: "change-1" };
    const preview = { workspaceId: "workspace-1", changeSetId: "change-1", previewId: "preview-1",
      inverseChanges: [{ relativePath: "src/one.txt" }, { relativePath: "other/one.txt" }],
      diff: { workspaceId: "workspace-1", truncated: true } };
    const gateway = await connectedGateway(transportFor((method, input) => {
      if (method.localName === "listWorkspaceChangeSets") return create(ListWorkspaceChangeSetsResponseSchema, { changeSets: [change] });
      if (method.localName !== "previewWorkspaceRewind") throw new Error(`Unexpected RPC ${method.localName}`);
      expect(input).toMatchObject({ workspaceId: change.workspaceId, changeSetId: change.changeSetId });
      return create(PreviewWorkspaceRewindResponseSchema, { preview });
    }));
    try {
      await expect(gateway.listWorkspaceChangeSets("workspace-1", "other")).rejects.toThrow(/workspace and task/u);
      await expect(gateway.listWorkspaceChangeSets("other", "session-1")).rejects.toThrow(/workspace and task/u);
      const request = () => gateway.previewWorkspaceRewind(change.workspaceId, change.changeSetId);
      await expect(request()).resolves.toMatchObject({ id: "preview-1", inversePaths: ["src/one.txt", "other/one.txt"] });
      for (const key of ["workspaceId", "changeSetId", "previewId"] as const) {
        const previous = preview[key];
        preview[key] = key === "previewId" ? " " : "other";
        await expect(request()).rejects.toThrow(/workspace and change set/u);
        preview[key] = previous;
      }
      preview.diff.workspaceId = "other";
      await expect(request()).rejects.toThrow(/workspace and change set/u);
    } finally { gateway.disconnect(); }
  });

  it("collects every Workspace change-set page for complete rewind history", async () => {
    const tokens: string[] = [];
    const transport = transportFor(async (method, input) => {
      if (method.localName !== "listWorkspaceChangeSets") throw new Error(`Unexpected RPC ${method.localName}`);
      tokens.push(input.page.pageToken);
      return create(ListWorkspaceChangeSetsResponseSchema, input.page.pageToken === ""
        ? {
            changeSets: [{
              changeSetId: "change-new",
              workspaceId: "workspace-1",
              sessionId: "session-1",
              runId: "run-new",
              turnId: "turn-new",
              completeBaseline: true
            }],
            page: { nextPageToken: "change-page-2", totalSize: 2n }
          }
        : {
            changeSets: [{
              changeSetId: "change-old",
              workspaceId: "workspace-1",
              sessionId: "session-1",
              runId: "run-old",
              turnId: "turn-old",
              completeBaseline: true,
              changes: [{ relativePath: "report.txt", kind: FileChangeKind.UPDATED, diff: {
                relativePath: "report.txt", source: GitDiffSource.TURN_SET, status: GitFileStatus.MODIFIED, oldMode: "100644", newMode: "100755",
                hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [
                  { kind: DiffLineKind.REMOVED, oldLine: 1, text: "one" },
                  { kind: DiffLineKind.ADDED, newLine: 1, text: "two" }
                ] }]
              } }]
            }],
            page: { totalSize: 2n }
          });
    });
    const gateway = await connectedGateway(transport);

    await expect(gateway.listWorkspaceChangeSets("workspace-1", "session-1")).resolves.toMatchObject([
      { id: "change-new", runId: "run-new" },
      { id: "change-old", runId: "run-old", changes: [{ path: "report.txt", kind: "updated", diff: {
        source: "turnSet", evidenceId: "change-old:0", oldMode: "100644", newMode: "100755", text: "@@ -1,1 +1,1 @@\n-one\n+two"
      } }] }
    ]);
    expect(tokens).toEqual(["", "change-page-2"]);
    gateway.disconnect();
  });

  it("maps the rg filename index and progressive fixed-string search stream", async () => {
    const streamInputs: any[] = [];
    const transport = transportFor(
      async (method, input) => {
        if (method.localName !== "listWorkspaceFiles") throw new Error(`Unexpected RPC ${method.localName}`);
        expect(input).toEqual({ workspaceId: "workspace-1" });
        return create(ListWorkspaceFilesResponseSchema, {
          relativePaths: [".env", "src/App.tsx"],
          truncated: true,
          revision: { etag: "sha256:index-fence" }
        });
      },
      snapshotWithWorkspace(),
      (method, input) => {
        if (method.localName !== "streamWorkspaceSearch") return idleStream();
        streamInputs.push(input);
        return workspaceChanges([
          create(StreamWorkspaceSearchResponseSchema, {
            event: {
              case: "match",
              value: {
                relativePath: "src/App.tsx",
                range: { startByte: 8n, endByte: 14n, startLine: 2, startColumn: 3, endLine: 2, endColumn: 9 },
                linePreview: unicodeCorpus.utf8SearchPreview,
                submatches: [
                  { startByte: 5n, endByte: 9n },
                  { startByte: 12n, endByte: 16n }
                ],
                revision: { opaqueRevision: "sha256:file-fence" }
              }
            }
          }),
          create(StreamWorkspaceSearchResponseSchema, {
            event: {
              case: "end",
              value: {
                truncated: false,
                totalMatches: 1n,
                totalFiles: 1n,
                revision: { etag: "sha256:search-fence" }
              }
            }
          })
        ]);
      }
    );
    const gateway = await connectedGateway(transport);
    await expect(gateway.listWorkspaceFiles("workspace-1")).resolves.toEqual({
      paths: [".env", "src/App.tsx"],
      truncated: true,
      revision: "sha256:index-fence"
    });

    const events = [];
    for await (const event of gateway.streamWorkspaceSearch("workspace-1", "Need(le)?", true)) events.push(event);
    expect(streamInputs).toEqual([{ workspaceId: "workspace-1", query: "Need(le)?", caseSensitive: true }]);
    expect(events).toEqual([
      {
        kind: "match",
        match: {
          path: "src/App.tsx",
          line: 2,
          preview: unicodeCorpus.utf8SearchPreview,
          submatches: [
            { startByte: 5, endByte: 9 },
            { startByte: 12, endByte: 16 }
          ],
          range: { startByte: 8, endByte: 14, startLine: 2, startColumn: 3, endLine: 2, endColumn: 9 },
          revision: "sha256:file-fence"
        }
      },
      {
        kind: "end",
        truncated: false,
        totalMatches: 1,
        totalFiles: 1,
        revision: "sha256:search-fence"
      }
    ]);
    gateway.disconnect();
  });

  it("preserves a terminal workspace-search error code and user-visible reason", async () => {
    const transport = transportFor(
      async (method) => { throw new Error(`Unexpected unary RPC ${method.localName}`); },
      snapshotWithWorkspace(),
      (method) => method.localName === "streamWorkspaceSearch"
        ? workspaceChanges([create(StreamWorkspaceSearchResponseSchema, {
            event: {
              case: "error",
              value: create(ErrorInfoSchema, {
                code: "RG_UNAVAILABLE",
                phase: "workspace_search",
                message: "ripgrep is unavailable.",
                retryable: true,
                recoveryActions: [],
                diagnosticId: ""
              })
            }
          })])
        : idleStream()
    );
    const gateway = await connectedGateway(transport);
    const events = [];
    for await (const event of gateway.streamWorkspaceSearch("workspace-1", "needle", false)) events.push(event);
    expect(events).toEqual([{
      kind: "error",
      code: "RG_UNAVAILABLE",
      message: "ripgrep is unavailable."
    }]);
    gateway.disconnect();
  });

  it.each([["^", 0n, 1], ["$", 5n, 4]] as const)("preserves the zero-width %s UTF-8 submatch", async (query, byte, column) => {
    const transport = transportFor((method, input) => {
      if (method.localName !== "searchWorkspace") throw new Error(`Unexpected RPC ${method.localName}`);
      expect(input.regularExpression).toBe(true);
      return create(SearchWorkspaceResponseSchema, {
        matches: [{ relativePath: "unicode.txt", linePreview: "😀x", revision: { opaqueRevision: "file-revision" },
          range: { startByte: byte, endByte: byte, startLine: 1, endLine: 1, startColumn: column, endColumn: column },
          submatches: [{ startByte: byte, endByte: byte }] }],
        revision: { value: 1n, etag: "search-revision" }, totalFiles: 1n, page: { totalSize: 1n }
      });
    });
    const gateway = await connectedGateway(transport);
    await expect(gateway.searchWorkspacePage("workspace-1", { query, caseSensitive: false, regularExpression: true })).resolves.toMatchObject({
      matches: [{ submatches: [{ startByte: Number(byte), endByte: Number(byte) }],
        range: { startByte: Number(byte), endByte: Number(byte), startColumn: column, endColumn: column } }]
    });
    gateway.disconnect();
  });

  it("forwards exact search options, wraps the server cursor with its revision, and maps full ranges", async () => {
    const calls: any[] = [];
    const transport = transportFor(async (method, input) => {
      if (method.localName !== "searchWorkspace") throw new Error(`Unexpected RPC ${method.localName}`);
      calls.push(input);
      const secondPage = input.page.pageToken === "server-page-2";
      return create(SearchWorkspaceResponseSchema, {
        matches: [{
          relativePath: secondPage ? "src/second.ts" : "src/first.ts",
          range: secondPage
            ? { startByte: 91n, endByte: 101n, startLine: 9, startColumn: 4, endLine: 10, endColumn: 2 }
            : { startByte: 12n, endByte: 27n, startLine: 3, startColumn: 5, endLine: 4, endColumn: 7 },
          linePreview: secondPage ? "SECOND Match" : "FIRST Match",
          revision: { opaqueRevision: secondPage ? "second-file-revision" : "first-file-revision" }
        }],
        page: secondPage
          ? { totalSize: 23n }
          : { nextPageToken: "server-page-2", totalSize: 23n },
        revision: { value: 41n, etag: "search-revision" },
        totalFiles: 2n,
        truncated: !secondPage
      });
    });
    const gateway = await connectedGateway(transport);

    const first = await gateway.searchWorkspacePage("workspace-1", {
      query: "[A-Z]+ Match",
      caseSensitive: true,
      regularExpression: true,
      pageSize: 900
    });
    expect(first).toMatchObject({
      matches: [{
        path: "src/first.ts",
        line: 3,
        preview: "FIRST Match",
        range: {
          startByte: 12,
          endByte: 27,
          startLine: 3,
          startColumn: 5,
          endLine: 4,
          endColumn: 7
        },
        revision: "first-file-revision"
      }],
      truncated: true,
      totalMatches: 23,
      totalFiles: 2,
      revision: "search-revision"
    });
    expect(first.nextPageToken).toMatch(/^joko-workspace-search-v1:/u);

    const second = await gateway.searchWorkspacePage("workspace-1", {
      query: "[A-Z]+ Match",
      caseSensitive: true,
      regularExpression: true,
      pageSize: 25,
      pageToken: first.nextPageToken
    });
    expect(second).toMatchObject({
      matches: [{
        path: "src/second.ts",
        line: 9,
        range: {
          startByte: 91,
          endByte: 101,
          startLine: 9,
          startColumn: 4,
          endLine: 10,
          endColumn: 2
        },
        revision: "second-file-revision",
        pageToken: first.nextPageToken
      }],
      truncated: false,
      totalMatches: 23,
      totalFiles: 2,
      revision: "search-revision"
    });
    expect(calls).toEqual([
      {
        workspaceId: "workspace-1",
        query: "[A-Z]+ Match",
        relativePathPrefix: "",
        caseSensitive: true,
        regularExpression: true,
        page: { pageSize: 500, pageToken: "" }
      },
      {
        workspaceId: "workspace-1",
        query: "[A-Z]+ Match",
        relativePathPrefix: "",
        caseSensitive: true,
        regularExpression: true,
        page: { pageSize: 25, pageToken: "server-page-2" }
      }
    ]);
    gateway.disconnect();
  });

  it("rejects a later search page when the workspace revision fence changes", async () => {
    const transport = transportFor(async (method, input) => {
      if (method.localName !== "searchWorkspace") throw new Error(`Unexpected RPC ${method.localName}`);
      const secondPage = input.page.pageToken === "server-next";
      return create(SearchWorkspaceResponseSchema, {
        matches: [{
          relativePath: "src/a.ts",
          range: { startByte: 0n, endByte: 1n, startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
          linePreview: "a",
          revision: { opaqueRevision: "file-revision" }
        }],
        page: secondPage ? {} : { nextPageToken: "server-next" },
        revision: { etag: secondPage ? "search-after" : "search-before" }
      });
    });
    const gateway = await connectedGateway(transport);
    const first = await gateway.searchWorkspacePage("workspace-1", {
      query: "a",
      caseSensitive: false,
      regularExpression: false
    });

    await expect(gateway.searchWorkspacePage("workspace-1", {
      query: "a",
      caseSensitive: false,
      regularExpression: false,
      pageToken: first.nextPageToken
    })).rejects.toMatchObject({
      name: "GatewayError",
      code: "WORKSPACE_SEARCH_RESULT_CHANGED"
    });
    gateway.disconnect();
  });

  it("collects every convenience-search page and fails closed on cyclic or terminally truncated results", async () => {
    const pageTokens: string[] = [];
    const transport = transportFor(async (method, input) => {
      if (method.localName !== "searchWorkspace") throw new Error(`Unexpected RPC ${method.localName}`);
      pageTokens.push(input.page.pageToken);
      const secondPage = input.page.pageToken === "server-page-2";
      return create(SearchWorkspaceResponseSchema, {
        matches: [{
          relativePath: secondPage ? "src/second.ts" : "src/first.ts",
          range: { startByte: 0n, endByte: 1n, startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
          linePreview: secondPage ? "second" : "first",
          revision: { opaqueRevision: secondPage ? "file-2" : "file-1" }
        }],
        page: secondPage ? { totalSize: 2n } : { nextPageToken: "server-page-2", totalSize: 2n },
        revision: { etag: "search-fence" },
        totalFiles: 2n
      });
    }, snapshotWithWorkspace());
    const gateway = await connectedGateway(transport);
    await expect(gateway.searchWorkspace("workspace-1", "match")).resolves.toMatchObject([
      { path: "src/first.ts" },
      { path: "src/second.ts" }
    ]);
    expect(pageTokens).toEqual(["", "server-page-2"]);
    gateway.disconnect();

    let cyclicCalls = 0;
    const cyclicGateway = await connectedGateway(transportFor(async (method) => {
      if (method.localName !== "searchWorkspace") throw new Error(`Unexpected RPC ${method.localName}`);
      cyclicCalls += 1;
      return create(SearchWorkspaceResponseSchema, {
        page: { nextPageToken: "loop" },
        revision: { etag: "search-fence" }
      });
    }, snapshotWithWorkspace()));
    await expect(cyclicGateway.searchWorkspace("workspace-1", "match")).rejects.toThrow("cyclic Workspace search page token");
    expect(cyclicCalls).toBe(2);
    cyclicGateway.disconnect();

    const truncatedGateway = await connectedGateway(transportFor(async (method) => {
      if (method.localName !== "searchWorkspace") throw new Error(`Unexpected RPC ${method.localName}`);
      return create(SearchWorkspaceResponseSchema, {
        page: { totalSize: 1n },
        revision: { etag: "search-fence" },
        truncated: true
      });
    }, snapshotWithWorkspace()));
    await expect(truncatedGateway.searchWorkspace("workspace-1", "match")).rejects.toThrow("truncated before every match");
    truncatedGateway.disconnect();
  });

  it("submits exact create, move, delete, and copy mutations with public revision fences", async () => {
    const mutations: any[] = [];
    const transport = transportFor(async (method, input) => {
      if (method.localName !== "submitOperation") throw new Error(`Unexpected RPC ${method.localName}`);
      mutations.push(input.mutation.payload);
      return create(SubmitOperationResponseSchema, {
        operation: {
          operationId: input.operationId,
          connectionId: input.connectionId,
          state: OperationState.SUCCEEDED
        }
      });
    });
    const gateway = await connectedGateway(transport);

    await gateway.createWorkspaceEntry({ workspaceId: "workspace-1", path: "src/new", kind: "directory" });
    await gateway.createWorkspaceEntry({ workspaceId: "workspace-1", path: "src/new/a.ts", kind: "file" });
    await gateway.moveWorkspaceEntry({
      workspaceId: "workspace-1",
      sourcePath: "src/old.ts",
      destinationPath: "src/new.ts",
      expectedRevision: "move-revision"
    });
    await gateway.deleteWorkspaceEntry({
      workspaceId: "workspace-1",
      path: "src/obsolete",
      expectedRevision: "delete-revision",
      confirmRecursive: true
    });
    await gateway.copyWorkspaceEntry({
      workspaceId: "workspace-1",
      sourcePath: "src/original.ts",
      destinationPath: "src/copy.ts",
      expectedRevision: "copy-revision"
    });

    expect(mutations).toMatchObject([
      {
        case: "createWorkspaceEntry",
        value: {
          workspaceId: "workspace-1",
          relativePath: "src/new",
          kind: WorkspaceEntryCreateKind.DIRECTORY,
          expectedRevision: workspaceEntryAbsentRevision
        }
      },
      {
        case: "createWorkspaceEntry",
        value: {
          workspaceId: "workspace-1",
          relativePath: "src/new/a.ts",
          kind: WorkspaceEntryCreateKind.FILE,
          expectedRevision: workspaceEntryAbsentRevision
        }
      },
      {
        case: "moveWorkspaceEntry",
        value: {
          workspaceId: "workspace-1",
          sourceRelativePath: "src/old.ts",
          destinationRelativePath: "src/new.ts",
          expectedRevision: "move-revision"
        }
      },
      {
        case: "deleteWorkspaceEntry",
        value: {
          workspaceId: "workspace-1",
          relativePath: "src/obsolete",
          expectedRevision: "delete-revision",
          confirmRecursive: true
        }
      },
      {
        case: "copyWorkspaceEntry",
        value: {
          workspaceId: "workspace-1",
          sourceRelativePath: "src/original.ts",
          destinationRelativePath: "src/copy.ts",
          expectedRevision: "copy-revision"
        }
      }
    ]);
    gateway.disconnect();
  });

  it("preserves a typed operation failure code for Files UI recovery", async () => {
    const transport = transportFor(async (method, input) => {
      if (method.localName !== "submitOperation") throw new Error(`Unexpected RPC ${method.localName}`);
      return create(SubmitOperationResponseSchema, {
        operation: {
          operationId: input.operationId,
          connectionId: input.connectionId,
          state: OperationState.CONFLICT,
          error: {
            code: "WORKSPACE_ENTRY_STALE",
            message: "The selected file changed."
          }
        }
      });
    });
    const gateway = await connectedGateway(transport);

    await expect(gateway.moveWorkspaceEntry({
      workspaceId: "workspace-1",
      sourcePath: "src/a.ts",
      destinationPath: "src/b.ts",
      expectedRevision: "stale-revision"
    })).rejects.toMatchObject({
      name: "GatewayError",
      code: "WORKSPACE_ENTRY_STALE",
      message: "The selected file changed."
    });
    gateway.disconnect();
  });
});

function entry(relativePath: string, displayName: string, opaqueRevision: string): any {
  return {
    workspaceId: "workspace-1",
    relativePath,
    displayName,
    kind: FileKind.REGULAR,
    revision: { opaqueRevision },
    generated: false
  };
}

function textResponse(path: string, text: string) {
  return create(ReadWorkspaceFileResponseSchema, { preview: { entry: entry(path, path, `revision-${text}`), content: { case: "text", value: { utf8Text: text } } } });
}

function blobResponse(path: string) {
  const fileName = path.split("/").at(-1) ?? path;
  return create(ReadWorkspaceFileResponseSchema, { preview: {
    entry: entry(path, fileName, "revision-binary"),
    content: { case: "blob", value: { blobId: "replacement", fileName, mediaType: "application/octet-stream", byteSize: 8n, sha256Hex: "c".repeat(64) } }
  } });
}

function snapshotWithProject(): Snapshot {
  const { workspaces } = snapshotWithWorkspace();
  return create(SnapshotSchema, { workspaces, targets: [{
    targetId: "target-1", workspaceId: "workspace-1", backendId: "backend-1", displayName: "Workspace",
    state: TargetState.ACTIVE, location: { kind: { case: "serviceNode", value: {} } }, version: { revision: { value: 1n } }
  }] });
}

function snapshotWithWorkspace(serverPathDisplay = ""): ReturnType<typeof create<typeof SnapshotSchema>> {
  return create(SnapshotSchema, {
    workspaces: [{
      workspaceId: "workspace-1",
      targetId: "target-1",
      displayName: "Workspace",
      serverPathDisplay,
      location: { kind: { case: "serviceNode", value: {} } },
      git: {
        changes: [{
          relativePath: "src/generated",
          indexStatus: GitFileStatus.UNMODIFIED,
          workingTreeStatus: GitFileStatus.MODIFIED
        }]
      }
    }]
  });
}

function transportFor(
  handle: (method: any, input: any) => Promise<unknown> | unknown,
  snapshot: Snapshot | (() => Snapshot) = create(SnapshotSchema),
  handleStream?: (method: any, input: any) => AsyncIterable<unknown>
): Transport {
  return {
    unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
      if (method.localName === "getSnapshot") {
        return response(method, create(GetSnapshotResponseSchema, { snapshot: typeof snapshot === "function" ? snapshot() : snapshot }));
      }
      return response(method, await handle(method, input));
    }),
    stream: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: AsyncIterable<any>) => {
      const request = handleStream === undefined ? undefined : (await input[Symbol.asyncIterator]().next()).value;
      return response(method, handleStream?.(method, request) ?? idleStream(), true);
    })
  } as unknown as Transport;
}

async function connectedGateway(transport: Transport) {
  const gateway = createOrchestratorGateway(
    { id: "connection-workspace-files", deviceId: "device-test", name: "Workspace Files", origin: "https://orchestrator.example" , serverId: "server-test" },
    "secret",
    {},
    () => transport
  );
  await gateway.connect();
  return gateway;
}

function response(method: any, message: unknown, stream = false): any {
  return { stream, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
}

async function* idleStream(): AsyncIterable<never> {
  await new Promise<never>(() => undefined);
}

async function* workspaceChanges(values: readonly unknown[]): AsyncIterable<unknown> {
  yield* values;
}
