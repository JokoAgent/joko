import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, mkdir, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, createClient, createContextValues, createHandlerContext, createRouterTransport } from "@connectrpc/connect";
import { defaultClassifyEnv, type NormalizedMessage, type SourceAdapter } from "@joko/agent-import";
import { PiSessionStore } from "@joko/adapter-pi";
import { EventSchema, ExternalSessionImportService, WatchExternalSessionImportRequestSchema } from "@joko/contracts";
import { EXTERNAL_IMPORT_NATIVE_PREFIX, OperationalStore, SESSION_RUNTIME_HANDOFF_SCOPE } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BackendDescriptor } from "@joko/core";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ConnectionManager } from "./connection-manager.js";
import { captureExternalNativeSource } from "./external-import-native-source.js";
import { ExternalSessionImportManager, createExternalSessionImportService } from "./external-session-import.js";
import { fromProtoEvent, toProtoEvent } from "./proto-mapper.js";
import { WorkspaceService } from "./workspace-service.js";

const tempDirs: string[] = [];
const workspaceServices: WorkspaceService[] = [];

function destinationServices(dataDirectory: string) {
  const service = new WorkspaceService();
  workspaceServices.push(service);
  return { root: join(dataDirectory, "managed-workspaces"), workspaces: () => service,
    models: (backend: BackendDescriptor) => backend.models, validate: vi.fn(async () => {}) };
}

afterEach(async () => {
  for (const service of workspaceServices.splice(0)) await service.close();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
});

async function makeTempDir(prefix = "joko-ext-import-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function registerLocalBackends(store: OperationalStore) {
  store.upsertBackend({
    id: "pi",
    displayName: "Pi",
    version: "1.0.0",
    health: "healthy",
    adapterKind: "pi",
    instanceGeneration: 1,
    installationState: "installed",
    authenticationState: "not_required",
    capabilities: new Map(),
    models: [{
      providerId: "anthropic",
      modelId: "claude-sonnet",
      displayName: "Claude Sonnet",
      api: "anthropic-messages",
      contextWindow: 200_000,
      maxOutputTokens: 8192,
      supportsImages: true,
      defaultVisible: true,
      thinkingLevels: [],
      cost: {}
    }],
    tools: [],
    diagnostics: []
  });
  store.upsertBackend({
    id: "claude-code",
    displayName: "Claude Code",
    version: "1.0.0",
    health: "healthy",
    adapterKind: "claude-code",
    instanceGeneration: 1,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [{
      providerId: "anthropic",
      modelId: "claude-sonnet",
      displayName: "Claude Sonnet",
      api: "anthropic-messages",
      contextWindow: 200_000,
      maxOutputTokens: 8192,
      supportsImages: true,
      defaultVisible: true,
      thinkingLevels: [],
      cost: {}
    }],
    tools: [],
    diagnostics: []
  });
}

function syntheticAdapters(projectDir: string, missingDir: string, onParseDelay?: () => Promise<void>): SourceAdapter[] {
  const claudeAdapter: SourceAdapter = {
    id: "claude",
    label: "Claude Code",
    native: "claude",
    async scan() {
      return {
        sessions: [
          {
            source: "claude",
            sourceSessionId: "cl-1",
            title: "Fix login race",
            cwd: projectDir,
            createdAt: 1000,
            updatedAt: 2000,
            archived: false,
            sizeBytes: 2048,
            locator: "synthetic:cl-1"
          }
        ],
        internalCount: 0,
        unreadableCount: 0
      };
    },
    async *parse(): AsyncGenerator<NormalizedMessage> {
      if (onParseDelay) await onParseDelay();
      yield { key: "m1", role: "user", content: "Please fix login race", createdAt: 1000 };
      yield { key: "m2", role: "assistant", content: "Fixed in auth.ts.", createdAt: 1500 };
    }
  };
  const cursorAdapter: SourceAdapter = {
    id: "cursor",
    label: "Cursor",
    async scan() {
      return {
        sessions: [
          {
            source: "cursor",
            sourceSessionId: "cur-missing",
            title: "Refactor billing",
            cwd: missingDir,
            createdAt: 1100,
            updatedAt: 2100,
            archived: false,
            sizeBytes: 4096,
            locator: "synthetic:cur-missing"
          },
          {
            source: "cursor",
            sourceSessionId: "cur-empty",
            title: "Empty chat",
            cwd: projectDir,
            createdAt: 1200,
            updatedAt: 1900,
            archived: false,
            sizeBytes: 128,
            locator: "synthetic:cur-empty"
          }
        ],
        internalCount: 1,
        unreadableCount: 0
      };
    },
    async *parse(session): AsyncGenerator<NormalizedMessage> {
      if (session.sourceSessionId === "cur-empty") return;
      yield { key: "c1", role: "user", content: "Refactor billing service", createdAt: 1100 };
      yield { key: "c2", role: "tool_use", toolUseId: "tc-1", content: { name: "read", input: { path: "billing.ts" } }, createdAt: 1200 };
      yield { key: "c3", role: "tool_result", toolUseId: "tc-1", content: { name: "read", output: "export const ok = true;", isError: false }, createdAt: 1300 };
      yield { key: "c4", role: "assistant", content: "Refactored cleanly.", createdAt: 1400 };
    }
  };
  return [claudeAdapter, cursorAdapter];
}

describe("ExternalSessionImportManager and ConnectRPC service", () => {
  it("does not lose an editor revocation while the import stream is parked on its first frame", async () => {
    const root = await makeTempDir(), requestId = randomUUID();
    const store = new OperationalStore(":memory:");
    const connections = new ConnectionManager(store);
    const device = { kind: "web" as const, defaultName: "Web" };
    const challenge = connections.issuePairing("web", device);
    const owner = connections.completePairing({ challengeId: challenge.id, code: challenge.code, device, connectionName: "web" });
    const manager = new ExternalSessionImportManager({ store, dataDirectory: root, destinations: destinationServices(root) });
    store.setSetting("service", "external-session-import-jobs", requestId, { keys: ["claude:cl-1"],
      view: { requestId, status: "running", startedAt: Date.now(), finishedAt: null, items: [] } });
    const shutdown = new AbortController();
    const service = createExternalSessionImportService({ manager, connections, store }, shutdown.signal);
    const context = createHandlerContext({ service: ExternalSessionImportService, method: ExternalSessionImportService.method.watchExternalSessionImport,
      protocolName: "connect", requestMethod: "POST", url: "http://localhost", contextValues: createContextValues() });
    context.requestHeader.set("authorization", "Bearer " + owner.authKey);
    const stream = service.watchExternalSessionImport(create(WatchExternalSessionImportRequestSchema, { requestId }), context)[Symbol.asyncIterator]();
    try {
      expect((await stream.next()).value).toMatchObject({ job: { requestId, status: "running" } });
      connections.revokeDevice(owner.connection.deviceId);
      const next = stream.next();
      await Promise.resolve();
      shutdown.abort();
      await expect(next).rejects.toMatchObject({ code: Code.Unauthenticated });
    } finally { shutdown.abort(); await stream.return?.(); manager.close(); store.close(); }
  });

  it("binds a supplied batch ID to the original editor and keys across discovery, restart and revocation", async () => {
    const root = await makeTempDir(), database = join(root, "store.db");
    let store = new OperationalStore(database);
    registerLocalBackends(store);
    let connections = new ConnectionManager(store);
    const pair = () => {
      const device = { kind: "web" as const, defaultName: "Web" };
      const issue = connections.issuePairing("web", device);
      const paired = connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: "web" });
      return { deviceId: paired.connection.deviceId, auth: { headers: { authorization: `Bearer ${paired.authKey}` } } };
    };
    const first = pair(), other = pair();
    const [claude] = syntheticAdapters(root, root);
    let release!: () => void, entered!: () => void;
    const discovered = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const scan = vi.fn(async () => { entered(); await gate; return claude!.scan({ homeDir: root }); });
    const options = { destinations: destinationServices(root), dataDirectory: root, classifyEnv: { ...defaultClassifyEnv({ homeDir: root }), tempRoots: [] },
      adapters: [{ ...claude!, scan }] };
    let manager = new ExternalSessionImportManager({ store, ...options });
    const connect = () => createClient(ExternalSessionImportService, createRouterTransport(router =>
      router.service(ExternalSessionImportService, createExternalSessionImportService({ manager, connections, store }))));
    let client = connect();
    const requestId = randomUUID(), request = { requestId, keys: ["claude:cl-1"] };
    try {
      await expect(client.startExternalSessionImport({ ...request, requestId: "" }, first.auth))
        .rejects.toMatchObject({ code: Code.InvalidArgument });
      const admission = client.startExternalSessionImport(request, first.auth);
      await discovered;
      await expect(client.startExternalSessionImport({ requestId, keys: ["claude:other"] }, other.auth))
        .rejects.toMatchObject({ code: Code.Aborted });
      await expect(client.startExternalSessionImport({ keys: request.keys }, first.auth))
        .rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(client.startExternalSessionImport({ requestId: randomUUID(), keys: request.keys }, first.auth))
        .rejects.toMatchObject({ code: Code.FailedPrecondition });
      release();
      expect((await admission).job?.requestId).toBe(requestId);
      const completed = await manager.waitForJob(requestId);
      expect(completed?.items).toMatchObject([{ status: "ready" }]);
      manager.close();
      store.close();
      store = new OperationalStore(database);
      connections = new ConnectionManager(store);
      manager = new ExternalSessionImportManager({ store, ...options });
      manager.recoverInterruptedImports();
      client = connect();
      const replay = await client.startExternalSessionImport(request, first.auth);
      expect(replay.job).toMatchObject({ requestId, status: "done", items: [{ sessionId: completed!.items[0]!.sessionId }] });
      await expect(client.startExternalSessionImport(request, other.auth)).rejects.toMatchObject({ code: Code.AlreadyExists });
      await expect(client.startExternalSessionImport({ requestId, keys: ["claude:other"] }, first.auth))
        .rejects.toMatchObject({ code: Code.AlreadyExists });
      connections.revokeDevice(first.deviceId);
      await expect(client.startExternalSessionImport(request, first.auth)).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect(scan).toHaveBeenCalledOnce();
      expect(store.listSessions()).toHaveLength(1);
    } finally { release(); manager.close(); store.close(); }
  });

  it("does not accept an import without a durable first receipt or leave an invisible worker", async () => {
    const root = await makeTempDir();
    const store = new OperationalStore(":memory:");
    registerLocalBackends(store);
    const parsed = vi.fn(async () => {});
    const manager = new ExternalSessionImportManager({ store, destinations: destinationServices(root), dataDirectory: root,
      classifyEnv: { ...defaultClassifyEnv({ homeDir: root }), tempRoots: [] },
      adapters: syntheticAdapters(root, root, parsed) });
    const writes = vi.spyOn(store, "setSetting");
    try {
      for (const key of ["claude:cl-1", "claude:not-found"]) {
        writes.mockImplementationOnce(() => { throw new Error("private receipt file"); });
        await expect(manager.start([key])).rejects.toMatchObject({ code: Code.Internal, rawMessage: "Could not save the import receipt." });
        expect(manager.getJob()).toBeNull();
        expect(store.listSettings("service", "external-session-import-jobs")).toHaveLength(0);
      }
      expect(parsed).not.toHaveBeenCalled();
      const retry = await manager.start(["claude:cl-1"]);
      expect(await manager.waitForJob(retry.requestId)).toMatchObject({ status: "done", items: [{ status: "ready" }] });
      expect(parsed).toHaveBeenCalledOnce();
    } finally { writes.mockRestore(); manager.close(); store.close(); }
  });

  it("commits cancellation before abort, preserves completed items and never resumes cancelled work after a crash", async () => {
    const root = await makeTempDir(), database = join(root, "store.db");
    const store = new OperationalStore(database);
    registerLocalBackends(store);
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const [claude] = syntheticAdapters(root, root, () => pause);
    const [, cursor] = syntheticAdapters(root, root);
    const options = { destinations: destinationServices(root), dataDirectory: root, classifyEnv: { ...defaultClassifyEnv({ homeDir: root }), tempRoots: [] },
      adapters: [claude!, cursor!] };
    const manager = new ExternalSessionImportManager({ ...options, store });
    let reopen: OperationalStore | undefined, recovered: ExternalSessionImportManager | undefined;
    const writes = vi.spyOn(store, "setSetting");
    try {
      const job = await manager.start(["claude:cl-1", "cursor:cur-missing"]);
      const id = job.requestId;
      await new Promise<void>(resolve => {
        const unsubscribe = manager.subscribeJob(id, view => {
          if (view.items[1]?.status === "ready") { unsubscribe(); resolve(); }
        });
      });
      const committed = manager.getJob(id)!.items[1];
      writes.mockImplementationOnce(() => { throw new Error("private receipt file"); });
      expect(() => manager.cancel(id)).toThrow("Could not save the import receipt.");
      expect(manager.getJob(id)).toMatchObject({ status: "running", items: [{ status: "running" }, committed] });
      const cancelled = manager.cancel(id);
      expect(cancelled).toMatchObject({ cancelled: true, job: { status: "cancelled", finishedAt: expect.any(Number),
        items: [{ status: "cancelled", step: null, sessionId: null }, committed] } });
      expect(manager.cancel(id)).toEqual({ cancelled: false, job: cancelled.job });
      manager.close();
      release();
      await manager.waitForJob(id);
      store.close();
      reopen = new OperationalStore(database);
      const rescan = vi.spyOn(claude!, "scan");
      recovered = new ExternalSessionImportManager({ ...options, store: reopen });
      recovered.recoverInterruptedImports();
      expect(await recovered.waitForJob(id)).toEqual(cancelled.job);
      expect(rescan).not.toHaveBeenCalled();
      expect(reopen.listSessions().map(row => row.descriptor.id)).toEqual([committed?.sessionId]);
    } finally {
      release();
      writes.mockRestore();
      manager.close();
      recovered?.close();
      reopen?.close();
      store.close();
    }
  });

  it("excludes current and earlier local native histories from discovery, wrapper fallback and direct import", async () => {
    const root = await makeTempDir();
    const store = new OperationalStore(":memory:");
    registerLocalBackends(store);
    const { descriptor: target } = store.upsertTarget({ id: "local-project", backendId: "claude-code", workspaceRoot: root,
      displayName: "Project", managed: false, trusted: true });
    const binding = (nativeSessionId: string, generation: number) => ({ generation, nativeSessionId, opaqueRef: "local:" + nativeSessionId });
    store.createSession({ id: "original", backendId: target.backendId, targetId: target.id, title: "Native task",
      binding: binding("cl-1", 1), permissionMode: "ask", pinned: false, archived: false, planMode: false, fastMode: false,
      createdAt: 1, updatedAt: 1 });
    store.updateSession("original", { binding: binding("cl-2", 2), archived: true });
    const [claude] = syntheticAdapters(root, root);
    const manager = new ExternalSessionImportManager({ store, destinations: destinationServices(root), dataDirectory: root,
      classifyEnv: { ...defaultClassifyEnv({ homeDir: root }), tempRoots: [] },
      adapters: [{ ...claude!, async scan(context) {
        const result = await claude!.scan(context), base = result.sessions[0]!;
        return { ...result, sessions: [base, { ...base, sourceSessionId: "cl-2" },
          { ...base, source: "pi", sourceSessionId: "cl-1" },
          { ...base, source: "t3", sourceSessionId: "wrapper", underlyingNativeKey: "claude:cl-1" }] };
      } }] });
    try {
      const scan = await manager.scan({ includeHidden: true });
      expect(scan.candidates.map(item => item.key)).toEqual(["pi:cl-1"]);
      expect(scan.hiddenCounts.imported).toBe(2);
      const job = await manager.start(["claude:cl-1", "claude:cl-2", "t3:wrapper"]);
      expect(job.status).toBe("done");
      expect(job.items.map(item => item.issue)).toEqual(["not-found", "not-found", "not-found"]);
      expect(store.listSessions({ includeArchived: true })).toHaveLength(1);
      store.updateSession("original", { deletedAt: Date.now() });
      const deleted = await manager.scan();
      expect(deleted.candidates.map(item => item.key)).toEqual(["pi:cl-1"]);
      expect(deleted.hiddenCounts.imported).toBe(0);
      const revealed = await manager.scan({ includeHidden: true, source: "claude" });
      expect(revealed.candidates.map(item => [item.key, item.hidden])).toEqual([["claude:cl-1", "joko"], ["claude:cl-2", "joko"]]);
      const selected = await manager.start(["claude:cl-1"]);
      const restored = await manager.waitForJob(selected.requestId);
      expect(restored?.items).toMatchObject([{ status: "ready", mode: "handoff" }]);
      expect(restored!.items[0]!.sessionId).not.toBe("original");
      expect(store.getSession("original").descriptor.deletedAt).toBeDefined();
      expect((await manager.scan({ includeHidden: true, source: "claude" })).candidates.map(item => item.key)).toEqual(["claude:cl-2"]);
    } finally { manager.close(); store.close(); }
  });

  it("rechecks native adoption after parsing and remembers wrapper identity when the wrapper later disappears", async () => {
    const root = await makeTempDir();
    const store = new OperationalStore(":memory:");
    registerLocalBackends(store);
    const { descriptor: target } = store.upsertTarget({ id: "local-project", backendId: "claude-code", workspaceRoot: root,
      displayName: "Project", managed: false, trusted: true });
    const [claude] = syntheticAdapters(root, root, async () => {
      store.createSession({ id: "adopted", backendId: target.backendId, targetId: target.id, title: "Native task",
        binding: { nativeSessionId: "cl-1", opaqueRef: "local:cl-1", generation: 1 }, permissionMode: "ask", pinned: false,
        archived: false, planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    });
    const [, cursor] = syntheticAdapters(root, root);
    let wrapperPresent = true;
    const manager = new ExternalSessionImportManager({ store, destinations: destinationServices(root), dataDirectory: root,
      classifyEnv: { ...defaultClassifyEnv({ homeDir: root }), tempRoots: [] },
      adapters: [claude!, { ...cursor!, id: "t3", async scan(context) {
        const result = await cursor!.scan(context), base = result.sessions[0]!;
        return { ...result, sessions: wrapperPresent
          ? [{ ...base, source: "t3", sourceSessionId: "wrapper", underlyingNativeKey: "claude:cl-2" }]
          : [{ ...base, source: "claude", sourceSessionId: "cl-2" }] };
      } }] });
    try {
      const { requestId } = await manager.start(["claude:cl-1", "t3:wrapper"]);
      expect(await manager.waitForJob(requestId)).toMatchObject({
        items: [{ status: "failed", sessionId: null }, { status: "ready", sessionId: expect.any(String) }]
      });
      wrapperPresent = false;
      expect((await manager.scan({ force: true, includeHidden: true })).candidates).toEqual([]);
      expect(store.listSessions()).toHaveLength(2);
    } finally { manager.close(); store.close(); }
  });

  it("keeps project scans within the selected directory on POSIX and Windows", async () => {
    const root = await makeTempDir();
    const store = new OperationalStore(":memory:");
    const [claude] = syntheticAdapters(root, root);
    const folders = [["posix-child", "/repos/Alpha/nested"], ["posix-prefix", "/repos/Alphabet"], ["posix-case", "/repos/alpha"],
      ["posix-padded", "/repos/Alpha "], ["posix-other", "/repos/Alpha  "], ["literal", "/repos/Alpha\\nested"],
      ["windows-child", "C:\\repos\\Alpha\\nested"], ["windows-prefix", "C:\\repos\\Alphabet"], ["no-project", null]] as const;
    const manager = new ExternalSessionImportManager({ store, destinations: destinationServices(root), dataDirectory: root,
      classifyEnv: { ...defaultClassifyEnv({ homeDir: root, platform: "linux" }), tempRoots: [], exists: () => true },
      adapters: [{ ...claude!, async scan(context) {
        const result = await claude!.scan(context);
        return { ...result, sessions: folders.map(([sourceSessionId, cwd]) => ({ ...result.sessions[0]!, sourceSessionId, cwd })) };
      } }] });
    try {
      expect((await manager.scan({ projectDir: "/repos/Alpha/", force: true })).candidates.map(item => item.sourceSessionId)).toEqual(["posix-child"]);
      expect((await manager.scan({ projectDir: "/repos/Alpha ", force: true })).candidates.map(item => item.sourceSessionId)).toEqual(["posix-padded"]);
      expect((await manager.scan({ projectDir: "/repos/Alpha\\nested", force: true })).candidates.map(item => item.sourceSessionId)).toEqual(["literal"]);
      expect((await manager.scan({ projectDir: "c:/repos/alpha/", force: true })).candidates.map(item => item.sourceSessionId)).toEqual(["windows-child"]);
      await expect(manager.scan({ projectDir: "../Alpha" })).rejects.toMatchObject({ code: Code.InvalidArgument });
    } finally { manager.close(); store.close(); }
  });

  it("captures Claude subagent transcripts and tool bytes from the exact source and rejects changes during staging", async () => {
    const root = await realpath(await makeTempDir());
    const id = randomUUID();
    const transcript = join(root, `${id}.jsonl`);
    const sidecars = join(root, id);
    const tool = join(sidecars, "tool-results", "original.dat");
    const subagent = Buffer.from(JSON.stringify({ type: "assistant", sessionId: id }) + "\n");
    const toolBytes = Buffer.from([0x00, 0xcb, 0xde]);
    const transcriptBytes = Buffer.from(JSON.stringify({ type: "user", sessionId: id, message: { content: "Keep the source message" } }) + "\n");
    await writeFile(transcript, transcriptBytes);
    await mkdir(join(sidecars, "subagents"), { recursive: true });
    await mkdir(join(sidecars, "tool-results"));
    await writeFile(join(sidecars, "subagents", "trace.jsonl"), subagent);
    await writeFile(tool, toolBytes);
    const stats = await lstat(transcript);
    const source = await captureExternalNativeSource({
      source: "claude", sourceSessionId: id, title: "Imported discussion", cwd: root,
      createdAt: stats.birthtimeMs, updatedAt: stats.mtimeMs, archived: false,
      sizeBytes: stats.size + subagent.byteLength + toolBytes.byteLength, locator: "source-test",
      nativeTranscript: { profileRoot: root, path: transcript, size: stats.size, modifiedAt: stats.mtimeMs }
    }, new AbortController().signal);
    if (!source) throw new Error("The source locator was absent.");
    expect(await source.read()).toEqual({ bytes: transcriptBytes, localSidecars: expect.arrayContaining([
      { path: ["subagents", "trace.jsonl"], bytes: subagent }, { path: ["tool-results", "original.dat"], bytes: toolBytes }
    ]) });
    await writeFile(tool, Buffer.from([0xaa, 0xbb, 0xcc]));
    await expect(source.assertCurrent()).rejects.toThrow("changed during import");
  });

  it("does not grant file access to a later history just because a transcript created the first import target", async () => {
    const root = await realpath(await makeTempDir());
    const project = join(root, "repo");
    await mkdir(project);
    const store = new OperationalStore(":memory:");
    registerLocalBackends(store);
    const [claude] = syntheticAdapters(project, join(root, "missing"));
    const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store),
      ingestRoots: [root], maximumBlobBytes: 1024 });
    await artifacts.initialize();
    const readWorkspaceFile = vi.fn(async () => Buffer.alloc(0));
    const manager = new ExternalSessionImportManager({ store, destinations: destinationServices(join(root, "data")), dataDirectory: join(root, "data"), homeDir: root,
      classifyEnv: { ...defaultClassifyEnv({ homeDir: root, platform: process.platform }), tempRoots: [] },
      images: { artifacts, readWorkspaceFile }, adapters: [{
        ...claude!, async scan(context) {
          const result = await claude!.scan(context);
          return { ...result, sessions: [...result.sessions, { ...result.sessions[0]!, sourceSessionId: "cl-2" }] };
        },
        async *parse(source) {
          yield { key: "text", role: "user", content: "Ordinary text", createdAt: 1_000,
            images: source.sourceSessionId === "cl-2" ? [{ mimeType: "image/png", filePath: join(project, "diagram.png") }] : [] };
        }
      }] });
    try {
      for (const key of ["claude:cl-1", "claude:cl-2"]) {
        const job = await manager.start([key]);
        expect((await manager.waitForJob(job.requestId))?.items).toMatchObject([{ key, status: "ready", messagesWritten: 1 }]);
      }
      expect(store.listSessions()).toHaveLength(2);
      expect(readWorkspaceFile).not.toHaveBeenCalled();
    } finally { manager.close(); store.close(); }
  });

  it.each(["active", "archived", "cancelled", "replaced-root", "retired-target"] as const)("keeps imported image bytes and ownership consistent for %s history", async outcome => {
    const archived = outcome === "archived";
    const root = await realpath(await makeTempDir());
    const project = join(root, "repo"), outside = join(root, "outside");
    await Promise.all([mkdir(project), mkdir(outside)]);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    await Promise.all([writeFile(join(project, "diagram.png"), png), writeFile(join(outside, "outside.png"), png),
      symlink(outside, join(project, "linked"), "junction")]);
    const store = new OperationalStore(":memory:");
    const workspaces = new WorkspaceService();
    registerLocalBackends(store);
    store.upsertTarget({ id: "known-project", backendId: "claude-code", workspaceRoot: project,
      displayName: "Trusted import project", managed: false, trusted: true });
    const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store),
      ingestRoots: [root], maximumBlobBytes: png.length + 1 });
    await artifacts.initialize();
    const [claude] = syntheticAdapters(project, join(root, "missing"));
    let markImageStaged!: () => void, releaseParser!: () => void;
    const imageStaged = new Promise<void>(resolve => { markImageStaged = resolve; });
    const parserGate = new Promise<void>(resolve => { releaseParser = resolve; });
    const manager = new ExternalSessionImportManager({ store, destinations: destinationServices(join(root, "data")), dataDirectory: join(root, "data"), homeDir: root,
      classifyEnv: { ...defaultClassifyEnv({ homeDir: root, platform: process.platform }), tempRoots: [] },
      images: { artifacts, readWorkspaceFile: (...args) => workspaces.readToolWorkspaceFile(...args) }, adapters: [{
        ...claude!, async scan(context) {
          const result = await claude!.scan(context);
          return { ...result, sessions: result.sessions.map(session => ({ ...session, archived })) };
        },
        async *parse() {
          yield { key: "image-only", role: "user", content: "", createdAt: 1_000,
            images: [
              { mimeType: "image/png", base64Data: png.toString("base64") },
              { mimeType: "image/png", filePath: join(project, "diagram.png") },
              { mimeType: "image/png", filePath: join(outside, "outside.png") },
              { mimeType: "image/png", filePath: join(project, "linked", "outside.png") },
              { mimeType: "image/jpeg", base64Data: png.toString("base64") },
              { mimeType: "image/png", base64Data: Buffer.concat([png, Buffer.alloc(2)]).toString("base64") }
            ] };
          if (outcome !== "active" && outcome !== "archived") { markImageStaged(); await parserGate; }
          yield { key: "text", role: "assistant", content: "The diagram is ready.", createdAt: 1_500 };
        }
      }] });
    try {
      const request = await manager.start(["claude:cl-1"]);
      if (outcome === "cancelled" || outcome === "replaced-root" || outcome === "retired-target") {
        await imageStaged;
        if (outcome === "replaced-root") {
          await rename(project, join(root, "previous-project"));
          await mkdir(project);
          await writeFile(join(project, "diagram.png"), png);
        } else if (outcome === "retired-target") {
          const target = store.getTarget("known-project");
          store.upsertTarget({ ...target.descriptor, trusted: false }, target.metadata);
        } else expect(manager.cancel(request.requestId).cancelled).toBe(true);
        releaseParser();
        expect((await manager.waitForJob(request.requestId))!.items[0]).toMatchObject(outcome === "cancelled"
          ? { status: "cancelled", sessionId: null } : { status: "failed", issue: "read-failed", sessionId: null });
        expect(store.listSessions({ includeArchived: true })).toEqual([]);
        const staged = store.listArtifacts();
        expect(staged).toHaveLength(2);
        for (const artifact of staged) {
          expect(artifact.sessionId).toBeUndefined();
          expect(artifact.metadata).toMatchObject({ expiresAt: 0 });
        }
        return;
      }
      const imported = (await manager.waitForJob(request.requestId))!.items[0]!;
      expect(imported).toMatchObject({ status: "ready", messagesWritten: 2 });
      const sessionId = imported.sessionId!;
      expect(store.getSession(sessionId).descriptor).toMatchObject({ archived, targetId: "known-project" });
      const history = store.listEvents({ sessionId, activeNativeTimeline: true });
      expect(history.map(event => event.payload.type)).toEqual([
        "external_history_import_boundary", "message_complete", "message_complete", "external_history_import_boundary"
      ]);
      expect(history.map(event => event.emittedAt)).toEqual([999, 1_000, 1_500, 1_501]);
      expect(history[0]?.payload).toMatchObject({ sourceLabel: "Claude Code", finished: false, nativeSession: false });
      expect(history.at(-1)?.payload).toMatchObject({ sourceLabel: "Claude Code", finished: true, nativeSession: false });
      for (const boundary of [history[0]!, history.at(-1)!]) {
        const decoded = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent(boundary)));
        expect(fromProtoEvent(decoded).payload).toEqual(boundary.payload);
      }
      const message = history.find(event => event.payload.type === "message_complete" && event.payload.role === "user");
      if (message?.payload.type !== "message_complete") throw new Error("The imported image-only message is missing.");
      const images = message.payload.blocks.filter(block => block.kind === "image");
      expect(message.payload.blocks).toEqual(images);
      expect(images.map(image => ({ kind: image.kind, name: image.blob.fileName }))).toEqual([
        { kind: "image", name: "imported-image-1-1.png" }, { kind: "image", name: "diagram.png" }
      ]);
      expect(store.listArtifacts().map(artifact => artifact.blob.id).sort()).toEqual(images.map(image => image.blob.id).sort());
      for (const { blob } of images) {
        expect(store.getVisibleSessionArtifact(sessionId, blob.id)).toMatchObject({ sessionId, blob, metadata: {} });
        expect((await artifacts.readBlob(blob)).data).toEqual(png);
      }
    } finally {
      releaseParser();
      manager.close();
      await workspaces.close();
      store.close();
    }
  });

  it.each(["scan", "start"] as const)("rechecks the original paired editor after discovery before returning or starting a batch (%s)", async phase => {
    const root = await makeTempDir();
    const store = new OperationalStore(":memory:");
    registerLocalBackends(store);
    const connections = new ConnectionManager(store);
    const device = { kind: "mobile" as const, defaultName: "Phone" };
    const issue = connections.issuePairing("web", device);
    const paired = connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: "Phone" });
    const auth = { headers: { authorization: `Bearer ${paired.authKey}` } };
    const [source] = syntheticAdapters(root, join(root, "gone"));
    let discovered = false;
    const manager = new ExternalSessionImportManager({
      store, destinations: destinationServices(join(root, "data")), dataDirectory: join(root, "data"), homeDir: root,
      adapters: [{ ...source!, async scan(ctx) {
        const found = await source!.scan(ctx);
        discovered = true;
        connections.revokeDevice(paired.connection.deviceId);
        return found;
      } }]
    });
    try {
      const client = createClient(ExternalSessionImportService, createRouterTransport(router =>
        router.service(ExternalSessionImportService, createExternalSessionImportService({ manager, connections, store }))));
      const request = phase === "scan" ? client.scanExternalSessions({ force: true }, auth)
        : client.startExternalSessionImport({ requestId: randomUUID(), keys: ["claude:cl-1"] }, auth);
      await expect(request).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect(discovered).toBe(true);
      expect(manager.getJob(null)).toBeNull();
      expect(store.listSessions({ includeArchived: true, includeDeleted: true })).toEqual([]);
    } finally {
      manager.close();
      store.close();
    }
  });

  it.each(["deepseek", "antigravity", "selected", "unavailable", "retired"] as const)(
    "uses eligible local providers and rechecks the exact import route (%s)", async scenario => {
      const home = await realpath(await makeTempDir()), dataDirectory = join(home, "data");
      const store = new OperationalStore(":memory:");
      registerLocalBackends(store);
      const base = store.getBackend("pi").descriptor, model = base.models[0]!;
      const pluginId = scenario === "antigravity" ? "acp-plugin:agy-acp:agy" : "acp-plugin:local:dsh";
      store.upsertBackend({ ...base, id: pluginId, displayName: "Local plugin", adapterKind: "plugin-acp",
        capabilities: new Map(["model.effort", "model.fast_mode"].map(key => [key, { key, supported: true }])), models: [
        { ...model, providerId: "disabled" },
        { ...model, providerId: pluginId, modelId: "selected", thinkingLevels: ["high"], supportsFastMode: true }
      ] });
      const [, cursor] = syntheticAdapters(home, home);
      let retired = false;
      const adapter: SourceAdapter = { ...cursor!, preferredPluginEngine: scenario === "selected" ? undefined
        : scenario === "antigravity" ? "antigravity" : "deepseek", async *parse(source, context) {
          yield* cursor!.parse(source, context);
          if (scenario === "retired") retired = true;
        } };
      const manager = new ExternalSessionImportManager({ store, dataDirectory, homeDir: home, adapters: [adapter],
        destinations: { ...destinationServices(dataDirectory), models: backend => backend.id !== pluginId ? backend.models
          : retired || scenario === "unavailable" ? [] : backend.models.filter(candidate => candidate.providerId !== "disabled") },
        defaultModel: () => scenario === "selected" ? {
          backendId: pluginId, providerId: pluginId, modelId: "selected", effort: "high", fastMode: true
        } : undefined
      });
      try {
        const job = await manager.start(["cursor:cur-missing"]);
        const imported = (await manager.waitForJob(job.requestId))!.items[0]!;
        if (scenario === "retired") {
          expect(imported.status).toBe("failed");
          expect(store.listSessions()).toEqual([]);
          return;
        }
        expect(imported.status).toBe("ready");
        expect(store.getSession(imported.sessionId!).descriptor).toMatchObject(scenario === "unavailable"
          ? { backendId: "pi", providerId: model.providerId } : { backendId: pluginId, providerId: pluginId,
            modelId: "selected", permissionMode: "ask", ...(scenario === "selected" ? { effort: "high", fastMode: true } : {}) });
      } finally { manager.close(); store.close(); }
    }
  );

  it("registers an unknown source project once without granting workspace trust to concurrent transcripts", async () => {
    const home = await realpath(await makeTempDir()), project = join(home, "unknown"), dataDirectory = join(home, "data");
    await mkdir(project);
    const store = new OperationalStore(":memory:");
    registerLocalBackends(store);
    const [base] = syntheticAdapters(project, project);
    const destinations = destinationServices(dataDirectory);
    const adapter: SourceAdapter = { ...base!, async scan(context) {
      const result = await base!.scan(context);
      return { ...result, sessions: [...result.sessions, { ...result.sessions[0]!, sourceSessionId: "cl-2" }] };
    } };
    const manager = new ExternalSessionImportManager({ store, dataDirectory, destinations, homeDir: home, adapters: [adapter] });
    try {
      const job = await manager.start(["claude:cl-1", "claude:cl-2"]);
      expect((await manager.waitForJob(job.requestId))?.items).toMatchObject([
        { status: "ready", mode: "handoff" }, { status: "ready", mode: "handoff" }
      ]);
      const targets = store.listTargets();
      expect(targets).toHaveLength(1);
      const target = targets[0]!;
      expect(target.descriptor).toMatchObject({ trusted: false, managed: false, workspaceRoot: project });
      const { workspaceId } = target.metadata as { workspaceId: string };
      expect(workspaceId).toBeTruthy();
      expect(destinations.workspaces().listRegistrations()).toMatchObject([{ id: workspaceId, root: project, trusted: false }]);
      expect(store.listSessions().map(row => row.descriptor.targetId)).toEqual([target.descriptor.id, target.descriptor.id]);
      expect(store.listRuns({})).toEqual([]);
    } finally { manager.close(); store.close(); }
  });

  it.each(["archived", "deleted", "managed", "untrusted", "transaction"] as const)(
    "preserves a %s project boundary while importing a transcript", async state => {
      const home = await realpath(await makeTempDir()), dataDirectory = join(home, "data"), project = join(home, "project");
      await mkdir(project);
      const store = new OperationalStore(":memory:");
      registerLocalBackends(store);
      const destinations = destinationServices(dataDirectory);
      if (state !== "transaction") store.upsertTarget({
        id: "project", backendId: "claude-code", workspaceRoot: project, displayName: "Project",
        managed: state === "managed", trusted: state !== "untrusted"
      }, state === "archived" ? { state } : state === "deleted" ? { deletedAt: Date.now() } : {});
      const before = store.listTargets();
      if (state === "transaction") vi.spyOn(store, "createSession").mockImplementationOnce(() => { throw new Error("interrupted"); });
      const manager = new ExternalSessionImportManager({ store, dataDirectory, destinations, homeDir: home,
        adapters: syntheticAdapters(project, project) });
      try {
        const job = await manager.start(["claude:cl-1"]);
        const imported = (await manager.waitForJob(job.requestId))!.items[0]!;
        if (state === "untrusted") {
          expect(imported.status).toBe("ready");
          expect(store.getSession(imported.sessionId!).descriptor.targetId).toBe("project");
        } else {
          expect(imported.status).toBe("failed");
          expect(store.listSessions()).toEqual([]);
        }
        expect(store.listTargets()).toEqual(before);
        expect(destinations.workspaces().listRegistrations()).toEqual([]);
      } finally { manager.close(); store.close(); }
    }
  );

  it("gives each imported dialogue and unresolved folder a separate registered workspace without adopting the source", async () => {
    const home = await realpath(await makeTempDir());
    const dataDirectory = join(home, "data"), root = join(dataDirectory, "managed-workspaces");
    const previous = join(root, "target-" + randomUUID());
    await mkdir(previous, { recursive: true });
    await writeFile(join(previous, "private.txt"), "existing project");
    const store = new OperationalStore(":memory:");
    registerLocalBackends(store);
    const [original] = syntheticAdapters(home, join(home, "missing"));
    const destinations = destinationServices(dataDirectory);
    const records = [
      { sourceSessionId: "blank", cwd: null },
      { sourceSessionId: "marked", cwd: home, dialogue: true },
      { sourceSessionId: "managed", cwd: previous },
      { sourceSessionId: "dated", cwd: join(home, "Documents", "Codex", "2026-01-03", "topic") },
      { sourceSessionId: "missing", cwd: join(home, "missing") },
    ];
    const adapter: SourceAdapter = { ...original!, async scan(context) {
      const result = await original!.scan(context);
      return { ...result, sessions: records.map(record => ({ ...result.sessions[0]!, ...record })) };
    } };
    const manager = new ExternalSessionImportManager({ store, dataDirectory, destinations, homeDir: home, adapters: [adapter] });
    try {
      const keys = records.map(record => "claude:" + record.sourceSessionId);
      const job = await manager.start(keys);
      const completed = await manager.waitForJob(job.requestId);
      expect(completed?.items.map(item => item.status)).toEqual(["ready", "ready", "ready", "ready", "action"]);
      const targets = completed!.items.map(item => {
        const session = store.getSession(item.sessionId!).descriptor;
        expect(session.projectId).toBe(session.targetId);
        return store.getTarget(session.targetId);
      });
      expect(new Set(targets.map(t => t.descriptor.id)).size).toBe(records.length);
      expect(new Set(targets.map(t => t.descriptor.workspaceRoot)).size).toBe(records.length);
      expect(destinations.validate).toHaveBeenCalledTimes(records.length);
      for (const { descriptor, metadata } of targets) {
        expect(descriptor).toMatchObject({ backendId: "claude-code", workspaceRoot: join(root, descriptor.id), trusted: true, managed: true });
        expect(await readdir(descriptor.workspaceRoot)).toEqual([]);
        expect(destinations.workspaces().listRegistrations()).toContainEqual(expect.objectContaining({
          root: descriptor.workspaceRoot, id: (metadata as { workspaceId: string }).workspaceId, trusted: true
        }));
      }
      const replay = await manager.start(keys);
      expect(replay.items.map(item => item.sessionId)).toEqual(completed?.items.map(item => item.sessionId));
      expect(destinations.workspaces().listRegistrations()).toHaveLength(records.length);
      expect(await readFile(join(previous, "private.txt"), "utf8")).toBe("existing project");
    } finally { manager.close(); store.close(); }
  });

  it.each(["changed", "cancelled", "disabled", "transaction"] as const)(
    "releases only the uncommitted dialogue registration when an import is %s", async outcome => {
      const home = await realpath(await makeTempDir()), dataDirectory = join(home, "data");
      const store = new OperationalStore(":memory:");
      registerLocalBackends(store);
      const [original] = syntheticAdapters(home, join(home, "missing"));
      const adapter: SourceAdapter = { ...original!, async scan(context) {
        const result = await original!.scan(context);
        return { ...result, sessions: result.sessions.map(session => ({ ...session, cwd: null })) };
      } };
      let enabled = true, replaced = "";
      const destinations = destinationServices(dataDirectory);
      const manager = new ExternalSessionImportManager({ store, dataDirectory, destinations, homeDir: home,
        adapters: [adapter], isBackendEnabled: () => enabled });
      const registration = destinations.workspaces().register.bind(destinations.workspaces());
      const register = vi.spyOn(destinations.workspaces(), "register").mockImplementation(async input => {
        const result = await registration(input);
        if (outcome === "cancelled") manager.cancel(manager.getJob()!.requestId);
        if (outcome === "disabled") enabled = false;
        if (outcome === "changed") {
          replaced = input.root;
          await rename(replaced, replaced + "-original");
          await mkdir(replaced);
          await writeFile(join(replaced, "personal.txt"), "do not remove");
        }
        return result;
      });
      const createSession = store.createSession.bind(store);
      if (outcome === "transaction") vi.spyOn(store, "createSession").mockImplementationOnce((...args) => {
        createSession(...args);
        throw new Error("Interrupted after creating the task.");
      });
      try {
        const job = await manager.start(["claude:cl-1"]);
        const completed = await manager.waitForJob(job.requestId);
        expect(register).toHaveBeenCalledOnce();
        expect(completed?.items[0]).toMatchObject({ status: outcome === "cancelled" ? "cancelled" : "failed", sessionId: null });
        expect(destinations.workspaces().listRegistrations()).toEqual([]);
        expect(store.listTargets()).toEqual([]);
        expect(store.listSessions({ includeDeleted: true, excludeHidden: false })).toEqual([]);
        if (replaced) expect(await readFile(join(replaced, "personal.txt"), "utf8")).toBe("do not remove");
        else expect((await readdir(join(dataDirectory, "managed-workspaces"))).filter(name => name !== ".trash")).toEqual([]);
      } finally { manager.close(); store.close(); }
    });

  it.each(["adopted", "source-changed", "receipt-failed", "revoked", "replaced", "used"] as const)(
    "rebuilds the verified original Pi history only with its relocation receipt (%s)", async scenario => {
      const home = await realpath(await makeTempDir()), dataDirectory = join(home, "data");
      const sessions = join(home, ".pi", "agent", "sessions"), destination = join(home, "destination");
      await mkdir(sessions, { recursive: true });
      await mkdir(destination);
      const sourceId = randomUUID(), key = "pi:" + sourceId, source = join(sessions, sourceId + ".jsonl");
      const timestamp = new Date().toISOString();
      const bytes = JSON.stringify({ type: "session", version: 3, id: sourceId, timestamp, cwd: join(home, "gone") }) + "\n"
        + JSON.stringify({ type: "message", id: "original", parentId: null, timestamp, message: {
          role: "user", content: "Remember the waterfall.", timestamp: Date.parse(timestamp)
        } }) + "\n";
      await writeFile(source, bytes);
      const store = new OperationalStore(join(home, "database"));
      registerLocalBackends(store);
      const connections = new ConnectionManager(store);
      const device = { kind: "web" as const, defaultName: "Web" };
      const pairing = connections.issuePairing("web", device);
      const owner = connections.completePairing({ challengeId: pairing.id, code: pairing.code, device, connectionName: "web" });
      const auth = { headers: { authorization: "Bearer " + owner.authKey } };
      const destinations = destinationServices(dataDirectory);
      const releases: boolean[] = [];
      const pi = new PiSessionStore(join(dataDirectory, "pi"));
      let nativeCopy: string | undefined;
      const manager = new ExternalSessionImportManager({ store, dataDirectory, destinations, homeDir: home, env: {},
        stageNativeHistory: async input => {
          expect(input.originalNativeId).toBe(sourceId);
          expect(input.target.workspaceRoot).toBe(destination);
          expect(destinations.workspaces().listRegistrations().find(row => row.root === destination)?.trusted).toBe(false);
          expect(Buffer.from(input.bytes).toString()).toBe(bytes);
          if (scenario === "revoked") connections.revokeDevice(owner.connection.deviceId);
          if (scenario === "replaced") {
            await rename(destination, destination + "-previous");
            await mkdir(destination);
          }
          const { importedEntryIds, ...binding } = await pi.importPortableSession(input.bytes, {
            workspaceRoot: input.target.workspaceRoot, generation: input.generation,
            nativeSessionId: "owned", reportImportedEntryIds: true
          });
          nativeCopy = binding.opaqueRef;
          return { binding, entryIds: importedEntryIds!, assertCurrent() {}, async release(adopted) {
            releases.push(adopted);
            if (!adopted) await pi.moveToTrash(binding.opaqueRef);
          } };
        }
      });
      const client = createClient(ExternalSessionImportService, createRouterTransport(router =>
        router.service(ExternalSessionImportService, createExternalSessionImportService({ manager, connections, store }))));
      try {
        const job = await manager.start([key]);
        const original = (await manager.waitForJob(job.requestId))!;
        expect(original.items[0]).toMatchObject({ status: "action", mode: "handoff", issue: "missing-dir" });
        const sessionId = original.items[0]!.sessionId!;
        const duplicate = await manager.start([key]);
        const request = { sessionId, requestId: randomUUID(), workingDir: destination, trustNewProject: true };
        const beforeTargets = store.listTargets();
        const handoff = () => store.findSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId);
        if (scenario === "used") store.deleteSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId);
        const originalHandoff = handoff();
        const before = store.getSession(sessionId);
        if (scenario === "source-changed") await writeFile(source, bytes.replace("waterfall", "different"));
        if (scenario === "receipt-failed") {
          const set = store.setSetting.bind(store);
          vi.spyOn(store, "setSetting").mockImplementation((...args) => {
            if (args[1] === "external-session-import-jobs") throw new Error("Cannot write the import receipt");
            return set(...args);
          });
        }
        const move = () => client.relocateExternalImportedSession(request, auth);
        if (scenario === "adopted") {
          const receipt = await move();
          expect(await move()).toEqual(receipt);
          expect(releases).toEqual([true]);
          expect(store.getOperation(request.requestId)).toMatchObject({ status: "completed", connectionId: owner.connection.id });
          const binding = store.getSession(sessionId).descriptor.binding;
          expect(binding).toMatchObject({ generation: 2, opaqueRef: nativeCopy, nativeSessionId: "owned" });
          expect(store.getSession(sessionId).descriptor.targetId).toBe(receipt.targetId);
          const copy = await readFile(binding.opaqueRef, "utf8");
          expect(JSON.parse(copy.split("\n")[0]!)).toMatchObject({ id: "owned", cwd: destination });
          expect(copy.split("\n").slice(1)).toEqual(bytes.split("\n").slice(1));
          const history = store.listEvents({ sessionId, activeNativeTimeline: true });
          expect(history.filter(event => event.payload.type === "external_history_import_boundary").map(event => event.payload))
            .toMatchObject([{ finished: false, nativeSession: true }, { finished: true, nativeSession: true }]);
          expect(history.filter(event => event.metadata?.namespace === "joko.external_import")).toMatchObject([
            { metadata: { fields: { mode: "native" } } }
          ]);
          expect(store.findSetting("session", sessionId, EXTERNAL_IMPORT_NATIVE_PREFIX)?.value).toMatchObject({ entryIds: ["original"] });
          expect(handoff()).toBeUndefined();
          expect(await readFile(source, "utf8")).toBe(bytes);
          for (const id of [job.requestId, duplicate.requestId]) {
            expect(manager.getJob(id)?.items[0]).toMatchObject({ status: "ready", mode: "native", issue: null });
            expect(store.findSetting("service", "external-session-import-jobs", id)?.value)
              .toMatchObject({ view: { items: [{ status: "ready", mode: "native", issue: null }] } });
          }
          expect(destinations.workspaces().listRegistrations()).toMatchObject([{ root: destination, trusted: true }]);
          await expect(client.relocateExternalImportedSession({ ...request, requestId: randomUUID(), workingDir: home }, auth)).rejects.toThrow();
          expect(store.getSession(sessionId).descriptor.binding).toEqual(binding);
        } else {
          await expect(move()).rejects.toThrow();
          expect(store.getSession(sessionId)).toEqual(before);
          expect(store.listTargets()).toEqual(beforeTargets);
          expect(handoff()).toEqual(originalHandoff);
          expect(manager.getJob(job.requestId)).toEqual(original);
          expect(destinations.workspaces().listRegistrations()).toHaveLength(1);
          expect(releases).toEqual(["source-changed", "used"].includes(scenario) ? [] : [false]);
          if (nativeCopy) await expect(lstat(nativeCopy)).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally { manager.close(); store.close(); }
    }
  );

  it.runIf(process.env.JOKO_TEST_MAPPED_IMPORT === "1")(
    "keeps a disconnected SMB drive unconfirmed and rebinds the original import after the share recovers",
    { timeout: 120_000 }, async () => {
      expect(process.platform).toBe("win32");
      const id = randomUUID(), root = await makeTempDir();
      const shared = join(tmpdir(), id);
      await mkdir(shared);
      tempDirs.push(shared);
      await mkdir(join(shared, "project"));
      await writeFile(join(shared, "project", "marker"), id);
      const script = fileURLToPath(new URL("../../../scripts/ci/windows-import-drive.ps1", import.meta.url));
      let drive = "";
      const changeShare = async (action: "connect" | "interrupt" | "restore" | "cleanup") => {
        const { stdout } = await promisify(execFile)("pwsh.exe", [
          "-NoProfile", "-NonInteractive", "-File", script, "-Action", action, "-Id", id, "-Directory", shared,
          ...(drive ? ["-Drive", drive] : [])
        ], { windowsHide: true, timeout: 20_000 });
        return stdout.trim();
      };
      const store = new OperationalStore(":memory:");
      registerLocalBackends(store);
      const connections = new ConnectionManager(store);
      const device = { kind: "web" as const, defaultName: "Web" };
      const challenge = connections.issuePairing("web", device);
      const owner = connections.completePairing({ challengeId: challenge.id, code: challenge.code, device, connectionName: "web" });
      const auth = { headers: { authorization: `Bearer ${owner.authKey}` } };
      let manager: ExternalSessionImportManager | undefined;
      try {
        drive = await changeShare("connect");
        expect(drive).toMatch(/^[D-Z]:$/u);
        const project = join(drive + "\\", "project"), marker = join(project, "marker");
        expect(await readFile(marker, "utf8")).toBe(id);
        manager = new ExternalSessionImportManager({
          store, destinations: destinationServices(join(root, "data")), dataDirectory: join(root, "data"),
          homeDir: root, adapters: syntheticAdapters(root, project)
        });
        const service = createExternalSessionImportService({ manager, connections, store });
        const client = createClient(ExternalSessionImportService, createRouterTransport(router =>
          router.service(ExternalSessionImportService, service)));
        const key = "cursor:cur-missing";
        const scan = async () => (await client.scanExternalSessions({ force: true }, auth)).candidates.find(row => row.key === key);
        const reachable = await scan();
        expect(reachable).toMatchObject({ missingDir: false });
        expect(reachable!.directoryUnconfirmed).toBeUndefined();
        await changeShare("interrupt");
        await expect(readFile(marker, "utf8")).rejects.toThrow();
        expect(await scan()).toMatchObject({ missingDir: false, directoryUnconfirmed: true });
        const { job } = await client.startExternalSessionImport({ requestId: randomUUID(), keys: [key] }, auth);
        const item = (await manager.waitForJob(job!.requestId))!.items[0]!;
        expect(item).toMatchObject({ status: "action", mode: "handoff", issue: "directory-unconfirmed", messagesWritten: 4 });
        const sessionId = item.sessionId!;
        await expect(client.relocateExternalImportedSession({
          sessionId, requestId: randomUUID(), workingDir: project, trustNewProject: true
        }, auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect(store.getSession(sessionId).descriptor.binding.generation).toBe(1);
        expect(await changeShare("restore")).toBe(drive);
        expect(await readFile(marker, "utf8")).toBe(id);
        const workingDir = await realpath(project);
        const request = { sessionId, requestId: randomUUID(), workingDir, trustNewProject: true };
        const result = await client.relocateExternalImportedSession(request, auth);
        expect(await client.relocateExternalImportedSession(request, auth)).toEqual(result);
        expect(result.sessionId).toBe(sessionId);
        expect(store.getTarget(result.targetId).descriptor).toMatchObject({ workspaceRoot: workingDir, trusted: true });
        expect(store.getSession(sessionId).descriptor.binding.generation).toBe(2);
        const refreshed = await client.getExternalSessionImportJob({ requestId: job!.requestId }, auth);
        expect(refreshed.job?.items[0]).toMatchObject({ status: "ready", sessionId, messagesWritten: 4 });
        expect(refreshed.job?.items[0]?.issue).toBeUndefined();
      } finally {
        manager?.close();
        store.close();
        await changeShare("cleanup");
      }
    });

  it("keeps an unconfirmed folder distinct over RPC and rechecks the owner before rebinding its handoff", async () => {
    const root = await makeTempDir();
    const store = new OperationalStore(":memory:");
    registerLocalBackends(store);
    const connections = new ConnectionManager(store);
    const device = { kind: "web" as const, defaultName: "Web" };
    const challenge = connections.issuePairing("web", device);
    const owner = connections.completePairing({ challengeId: challenge.id, code: challenge.code, device, connectionName: "web" });
    const auth = { headers: { authorization: `Bearer ${owner.authKey}` } };
    const manager = new ExternalSessionImportManager({
      store, destinations: destinationServices(join(root, "data")), dataDirectory: join(root, "data"), homeDir: root, adapters: syntheticAdapters(root, "relative-location")
    });
    try {
      const client = createClient(ExternalSessionImportService, createRouterTransport(router =>
        router.service(ExternalSessionImportService, createExternalSessionImportService({ manager, connections, store }))));
      const scan = await client.scanExternalSessions({ force: true }, auth);
      const key = "cursor:cur-missing";
      expect(scan.candidates.find(row => row.key === key)).toMatchObject({ missingDir: false, directoryUnconfirmed: true });
      const { job } = await client.startExternalSessionImport({ requestId: randomUUID(), keys: [key] }, auth);
      const item = (await manager.waitForJob(job!.requestId))!.items[0]!;
      expect(item).toMatchObject({ status: "action", mode: "handoff", issue: "directory-unconfirmed", messagesWritten: 4 });
      const sessionId = item.sessionId!;
      expect(store.getSession(sessionId).descriptor.binding.generation).toBe(1);
      await expect(manager.relocateImportedSession(sessionId, root, {
        connection: owner.connection, trustNewProject: true, requestId: randomUUID(),
        signal: new AbortController().signal, assertCurrent: () => { throw new Error("owner retired"); }
      })).rejects.toThrow("owner retired");
      expect(store.getSession(sessionId).descriptor.binding.generation).toBe(1);
      await expect(client.relocateExternalImportedSession({ sessionId, requestId: randomUUID(), workingDir: root }, auth))
        .rejects.toMatchObject({ code: Code.PermissionDenied });
      const current = store.getSession(sessionId).descriptor;
      const privateFile = join(store.getTarget(current.targetId).descriptor.workspaceRoot, "keep.txt");
      await writeFile(privateFile, "user files must survive");
      const blocked = join(await realpath(root), "not-approved");
      await mkdir(blocked);
      const untrusted = store.upsertTarget({ id: "revoked", backendId: current.backendId, managed: false,
        trusted: false, displayName: "Not approved", workspaceRoot: blocked });
      await expect(client.relocateExternalImportedSession({
        sessionId, requestId: randomUUID(), workingDir: blocked, trustNewProject: true
      }, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(store.getTarget("revoked")).toEqual(untrusted);
      await client.relocateExternalImportedSession({ sessionId, requestId: randomUUID(), workingDir: await realpath(root), trustNewProject: true }, auth);
      expect(await readFile(privateFile, "utf8")).toBe("user files must survive");
      expect(store.getSession(sessionId).descriptor.binding.generation).toBe(2);
      const updated = await client.getExternalSessionImportJob({ requestId: job!.requestId }, auth);
      expect(updated.job?.items[0]).toMatchObject({ status: "ready", sessionId });
      expect(updated.job?.items[0]?.issue).toBeUndefined();
    } finally { await manager.close(); store.close(); }
  });

  it.each(process.platform === "win32" ? [""] : ["", " "])("scans, falls back on unverified native imports, relocates missing directories, and prevents duplicates (suffix %j)", async suffix => {
    const root = await makeTempDir();
    const projectDir = join(root, "repo-a" + suffix);
    const relocatedDir = join(root, "repo-relocated" + suffix);
    if (suffix) {
      await mkdir(projectDir.trimEnd());
      await mkdir(relocatedDir.trimEnd());
    }
    const missingDir = join(root, "deleted-repo");
    await mkdir(projectDir, { recursive: true });
    await mkdir(relocatedDir, { recursive: true });

    const store = new OperationalStore(":memory:");
    try {
      registerLocalBackends(store);
      const connections = new ConnectionManager(store);
      const device = { kind: "web" as const, defaultName: "Web" };
      const issue = connections.issuePairing("web", device);
      const paired = connections.completePairing({ challengeId: issue.id, code: issue.code, device, connectionName: "web" });
      const auth = { headers: { authorization: `Bearer ${paired.authKey}` } };

      const classifyEnv = { ...defaultClassifyEnv({ homeDir: root, platform: process.platform }), tempRoots: [] };
      const manager = new ExternalSessionImportManager({
        store,
        dataDirectory: join(root, "data"),
        homeDir: root,
        classifyEnv,
        destinations: destinationServices(join(root, "data")),
        adapters: syntheticAdapters(projectDir, missingDir)
      });
      const client = createClient(
        ExternalSessionImportService,
        createRouterTransport(router => router.service(
          ExternalSessionImportService,
          createExternalSessionImportService({ manager, connections, store })
        ))
      );

      // Unauthenticated scan is rejected.
      await expect(client.scanExternalSessions({})).rejects.toThrow();

      const scan = await client.scanExternalSessions({}, auth);
      expect(scan.candidates.map(c => c.key).sort()).toEqual(["claude:cl-1", "cursor:cur-empty", "cursor:cur-missing"]);
      expect(scan.candidates.find(c => c.key === "cursor:cur-missing")?.missingDir).toBe(true);
      expect(scan.hiddenCounts?.internal).toBe(1);

      const started = await client.startExternalSessionImport({ requestId: randomUUID(), keys: ["claude:cl-1", "cursor:cur-missing", "cursor:cur-empty"] }, auth);
      expect(started.job?.requestId).toBeTruthy();

      const finalJob = await manager.waitForJob(started.job!.requestId);
      expect(finalJob?.status).toBe("done");

      const claudeItem = finalJob!.items.find(i => i.key === "claude:cl-1")!;
      expect(claudeItem).toMatchObject({ status: "ready", mode: "handoff", issue: "native-unloadable", harness: "claude", messagesWritten: 2 });
      expect(store.getTarget(store.getSession(claudeItem.sessionId!).descriptor.targetId).descriptor)
        .toMatchObject({ workspaceRoot: await realpath(projectDir), trusted: false });
      expect(store.getSession(claudeItem.sessionId!).descriptor.binding).toEqual({ opaqueRef: `import:${claudeItem.sessionId}`, generation: 1 });
      expect(store.findSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, claudeItem.sessionId!)?.value).toBeDefined();

      const cursorItem = finalJob!.items.find(i => i.key === "cursor:cur-missing")!;
      expect(cursorItem).toMatchObject({ status: "action", mode: "handoff", issue: "missing-dir", messagesWritten: 4 });
      expect(cursorItem.sessionId).toBeTruthy();
      expect(store.findSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, cursorItem.sessionId!)?.value).toBeDefined();

      const emptyItem = finalJob!.items.find(i => i.key === "cursor:cur-empty")!;
      expect(emptyItem).toMatchObject({ status: "failed", issue: "empty", sessionId: null });

      // Subsequent scan hides already-imported sessions.
      const rescan = await client.scanExternalSessions({}, auth);
      expect(rescan.candidates.map(c => c.key)).toEqual(["cursor:cur-empty"]);
      expect(rescan.hiddenCounts?.imported).toBe(2);

      // Relocating missing-dir session rebinds Target, advances generation, and transitions item action -> ready.
      await expect(client.relocateExternalImportedSession({ sessionId: cursorItem.sessionId!, requestId: randomUUID(), workingDir: missingDir }, auth))
        .rejects.toMatchObject({ code: Code.InvalidArgument });
      const moveRequest = { sessionId: cursorItem.sessionId!, requestId: randomUUID(), workingDir: await realpath(relocatedDir), trustNewProject: true };
      const relocated = await client.relocateExternalImportedSession(moveRequest, auth);
      expect(await client.relocateExternalImportedSession(moveRequest, auth)).toEqual(relocated);
      expect(store.getTarget(relocated.targetId).descriptor).toMatchObject({ workspaceRoot: moveRequest.workingDir, trusted: true });
      if (suffix) {
        expect(relocated.workingDir).toBe(moveRequest.workingDir);
        await expect(client.relocateExternalImportedSession({ ...moveRequest, workingDir: moveRequest.workingDir.trimEnd() }, auth)).rejects.toThrow();
        expect(store.listTargets().some(row => [projectDir.trimEnd(), relocatedDir.trimEnd()].includes(row.descriptor.workspaceRoot))).toBe(false);
      }
      await expect(client.relocateExternalImportedSession({ ...moveRequest, workingDir: projectDir }, auth)).rejects.toThrow();
      await expect(client.relocateExternalImportedSession({ ...moveRequest, sessionId: claudeItem.sessionId!, requestId: randomUUID() }, auth)).rejects.toThrow();
      expect(relocated.sessionId).toBe(cursorItem.sessionId);
      expect(store.getSession(cursorItem.sessionId!).descriptor.binding.generation).toBe(2);

      const refreshed = await client.getExternalSessionImportJob({ requestId: started.job!.requestId }, auth);
      expect(refreshed.job?.items.find(i => i.key === "cursor:cur-missing")).toMatchObject({ status: "ready" });
      expect(refreshed.job?.items.find(i => i.key === "cursor:cur-missing")?.issue).toBeUndefined();

      // Revoked device is rejected.
      connections.revokeDevice(paired.connection.deviceId);
      await expect(client.scanExternalSessions({}, auth)).rejects.toThrow();

      manager.close();
    } finally {
      store.close();
    }
  });

  it("resumes interrupted running import jobs across orchestrator restarts and supports cancellation", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "repo-b");
    await mkdir(projectDir, { recursive: true });
    const store = new OperationalStore(":memory:");
    try {
      registerLocalBackends(store);
      let releaseParse!: () => void;
      const pause = new Promise<void>(resolve => { releaseParse = resolve; });

      const classifyEnv = { ...defaultClassifyEnv({ homeDir: root, platform: process.platform }), tempRoots: [] };
      // First manager instance starts a job and closes mid-import.
      const first = new ExternalSessionImportManager({
        store,
        dataDirectory: join(root, "data"),
        homeDir: root,
        classifyEnv,
        destinations: destinationServices(join(root, "data")),
        adapters: syntheticAdapters(projectDir, join(root, "missing"), () => pause)
      });
      const started = await first.start(["claude:cl-1"]);
      expect(started.status).toBe("running");
      first.close();
      releaseParse();
      await first.waitForJob(started.requestId);

      // A sibling can persist the latest in-flight progress before this transaction commits.
      const { requestId } = started;
      const progress = { ...started.items[0]!, status: "running", step: "messages", messagesWritten: 25 };
      store.setSetting("service", "external-session-import-jobs", requestId, {
        keys: [progress.key], view: { ...started, items: [progress] }
      });

      const recovered = new ExternalSessionImportManager({
        store,
        dataDirectory: join(root, "data"),
        homeDir: root,
        classifyEnv,
        destinations: destinationServices(join(root, "data")),
        adapters: syntheticAdapters(projectDir, join(root, "missing"))
      });
      recovered.recoverInterruptedImports();
      expect(recovered.getJob(requestId)?.items[0]).toMatchObject({ status: "queued", step: null, messagesWritten: 0 });
      const finished = await recovered.waitForJob(requestId);
      expect(finished?.status).toBe("done");
      expect(finished?.items[0]).toMatchObject({ key: "claude:cl-1", status: "ready", messagesWritten: 2 });
      recovered.close();
    } finally {
      store.close();
    }
  });

  it("recovers the atomic committed receipt without its source after interruption during native cleanup", async () => {
    const root = await realpath(await makeTempDir()), projectDir = join(root, "project"), nativeId = randomUUID();
    const sourceFile = join(root, `${nativeId}.jsonl`), key = `claude:${nativeId}`;
    await mkdir(projectDir);
    await writeFile(sourceFile, JSON.stringify({ type: "user", uuid: randomUUID(), sessionId: nativeId, cwd: projectDir,
      message: { role: "user", content: "original" } }) + "\n");
    const { size, mtimeMs } = await lstat(sourceFile);
    const databasePath = join(root, "operations.db");
    const store = new OperationalStore(databasePath);
    registerLocalBackends(store);
    store.upsertTarget({ id: "original", backendId: "claude-code", workspaceRoot: projectDir, displayName: "Project", trusted: true, managed: false });
    const [original] = syntheticAdapters(projectDir, join(root, "missing"));
    let sourceAvailable = true, scans = 0;
    const adapter: SourceAdapter = { ...original!, async scan(options) {
      scans++;
      const observed = await original!.scan(options);
      return { ...observed, sessions: sourceAvailable ? observed.sessions.map(session => ({ ...session, sourceSessionId: nativeId, locator: sourceFile,
        nativeTranscript: { profileRoot: root, path: sourceFile, size, modifiedAt: mtimeMs } })) : [] };
    } };
    let cleanupStarted!: (adopted: boolean) => void, finishCleanup!: () => void;
    const reachedCleanup = new Promise<boolean>(resolve => { cleanupStarted = resolve; });
    const cleanup = new Promise<void>(resolve => { finishCleanup = resolve; });
    const options = { destinations: destinationServices(join(root, "data")), dataDirectory: join(root, "data"), homeDir: root, adapters: [adapter],
      classifyEnv: { ...defaultClassifyEnv({ homeDir: root, platform: process.platform }), tempRoots: [] } };
    const binding = { generation: 1, opaqueRef: "claude-code:session:owned-import", nativeSessionId: "owned-import" };
    const first = new ExternalSessionImportManager({ ...options, store, stageNativeHistory: async () => ({ binding,
      entryIds: ["native-1"], assertCurrent() {}, async release(adopted) { cleanupStarted(adopted); await cleanup; } }) });
    let restoredStore: OperationalStore | undefined, reopened: ExternalSessionImportManager | undefined;
    try {
      const originalJob = await first.start([key]);
      expect(await Promise.race([reachedCleanup, first.waitForJob(originalJob.requestId)])).toBe(true);
      const [originalSession] = store.listSessions().map(row => row.descriptor);
      if (!originalSession) throw new Error("The imported native Session was not committed.");
      const expectedEvents = store.listEvents({ sessionId: originalSession.id });
      expect(originalSession.binding).toEqual(binding);
      expect(expectedEvents).toHaveLength(4);
      expect(store.findSetting("service", "external-session-import-jobs", originalJob.requestId)?.value).toMatchObject({
        view: { items: [{ status: "ready", mode: "native", messagesWritten: 2, sessionId: originalSession.id }] }
      });
      first.close();
      sourceAvailable = false;
      await rm(sourceFile);
      finishCleanup();
      await first.waitForJob(originalJob.requestId);
      store.close();
      const scansBeforeRecovery = scans;

      restoredStore = new OperationalStore(databasePath);
      reopened = new ExternalSessionImportManager({ ...options, store: restoredStore });
      const reads = vi.spyOn(restoredStore, "listSettings");
      reopened.recoverInterruptedImports();
      const restored = await reopened.waitForJob(originalJob.requestId);
      expect(reads).not.toHaveBeenCalledWith("service", "external-session-import-records");
      expect(restoredStore.getSession(originalSession.id).descriptor.binding).toEqual(binding);
      expect(restoredStore.findSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, originalSession.id)).toBeUndefined();
      expect(restored).toMatchObject({ status: "done", items: [{ key, title: "Fix login race", status: "ready",
        mode: "native", messagesWritten: 2, step: null, issue: null, sessionId: originalSession.id }] });
      expect(scans).toBe(scansBeforeRecovery);
      expect(restoredStore.listSessions().map(row => row.descriptor.id)).toEqual([originalSession.id]);
      expect(restoredStore.listEvents({ sessionId: originalSession.id })).toEqual(expectedEvents);
    } finally {
      first.close(); finishCleanup(); reopened?.close(); restoredStore?.close(); store.close();
    }
  });

  it.each([true, false])("recovers an interruption inside native adoption with source available = %s", async sourceAvailable => {
    const root = await realpath(await makeTempDir()), project = join(root, "project"), nativeId = randomUUID();
    const path = join(root, `${nativeId}.jsonl`), key = `claude:${nativeId}`;
    const original = JSON.stringify({ type: "user", uuid: randomUUID(), sessionId: nativeId, cwd: project,
      message: { role: "user", content: "Keep the original transcript." } }) + "\n";
    await mkdir(project);
    await writeFile(path, original);
    const { size, mtimeMs } = await lstat(path);
    const [base] = syntheticAdapters(project, join(root, "missing"));
    let sourcePresent = true;
    const adapter: SourceAdapter = { ...base!, async scan(options) {
      const observed = await base!.scan(options);
      return { ...observed, sessions: sourcePresent ? observed.sessions.map(session => ({ ...session, sourceSessionId: nativeId,
        locator: path, nativeTranscript: { profileRoot: root, path, size, modifiedAt: mtimeMs } })) : [] };
    } };
    const databasePath = join(root, "operations.db"), firstStore = new OperationalStore(databasePath);
    registerLocalBackends(firstStore);
    firstStore.upsertTarget({ id: "original", backendId: "claude-code", workspaceRoot: project, displayName: "Project", trusted: true, managed: false });
    const adoption: boolean[] = [];
    const binding = { generation: 1, opaqueRef: "owned:interrupted-native", nativeSessionId: "interrupted-native" };
    const options = { destinations: destinationServices(join(root, "data")), homeDir: root, dataDirectory: join(root, "data"), adapters: [adapter],
      classifyEnv: { ...defaultClassifyEnv({ homeDir: root, platform: process.platform }), tempRoots: [] },
      async stageNativeHistory() {
        return { binding, entryIds: ["native-1"], assertCurrent() {}, async release(adopted: boolean) { adoption.push(adopted); } };
      } };
    const first = new ExternalSessionImportManager({ ...options, store: firstStore });
    const createSession = firstStore.createSession.bind(firstStore);
    const interrupted = vi.spyOn(firstStore, "createSession").mockImplementationOnce((...args) => {
      createSession(...args);
      first.close();
      throw new Error("Fixture interrupted the open adoption transaction.");
    });
    let reopenedStore: OperationalStore | undefined, reopened: ExternalSessionImportManager | undefined;
    try {
      const { requestId } = await first.start([key]);
      await first.waitForJob(requestId);
      expect(interrupted).toHaveBeenCalledOnce();
      expect(adoption).toEqual([false]);
      expect(firstStore.listSessions({ includeDeleted: true, excludeHidden: false })).toEqual([]);
      expect(firstStore.findSetting("service", "external-session-import-records", key)).toBeUndefined();
      expect(firstStore.findSetting("service", "external-session-import-jobs", requestId)?.value).toMatchObject({
        view: { status: "running", items: [{ status: "queued", sessionId: null, messagesWritten: 0 }] }
      });
      firstStore.close();
      if (!sourceAvailable) { await rm(path); sourcePresent = false; }
      reopenedStore = new OperationalStore(databasePath);
      reopened = new ExternalSessionImportManager({ ...options, store: reopenedStore });
      reopened.recoverInterruptedImports();
      const job = await reopened.waitForJob(requestId);
      expect(job?.status).toBe("done");
      if (sourceAvailable) {
        const sessions = reopenedStore.listSessions({ includeDeleted: true, excludeHidden: false });
        expect(sessions).toHaveLength(1);
        const { id: sessionId, binding: adopted } = sessions[0]!.descriptor;
        expect(job?.items).toMatchObject([{ key, status: "ready", mode: "native", messagesWritten: 2, sessionId }]);
        expect(adopted).toEqual(binding);
        const originalEvents = reopenedStore.listEvents({ sessionId });
        expect(originalEvents).toHaveLength(4);
        // A cold attach advances the execution fence before the Backend confirms the original native history.
        const resumed = reopenedStore.updateSession(sessionId, { binding: { ...adopted, generation: adopted.generation + 1 } }, sessions[0]!.revision);
        const originalIds = originalEvents.map(event => event.id);
        const visibleOriginals = () => reopenedStore!.listEvents({ sessionId, activeNativeTimeline: true }).filter(event => originalIds.includes(event.id));
        expect(visibleOriginals()).toEqual(originalEvents);
        expect(reopenedStore.getRetainedSessionContextCursors(sessionId)).toEqual(new Set(originalEvents.map(event => event.globalCursor)));
        reopenedStore.updateSession(sessionId, { binding: { opaqueRef: "owned:replacement", nativeSessionId: "replacement", generation: adopted.generation + 2 } }, resumed.revision);
        expect(visibleOriginals()).toEqual([]);
        expect(reopenedStore.countRuns({ sessionId, includeCleared: true })).toBe(0);
        expect(adoption).toEqual([false, true]);
        expect(await readFile(path, "utf8")).toBe(original);
      } else {
        expect(job?.items).toMatchObject([{ key, status: "failed", issue: "not-found", sessionId: null, messagesWritten: 0 }]);
        expect(reopenedStore.listSessions({ includeDeleted: true, excludeHidden: false })).toEqual([]);
        expect(adoption).toEqual([false]);
      }
    } finally { interrupted.mockRestore(); first.close(); reopened?.close(); reopenedStore?.close(); firstStore.close(); }
  });

  it("captures native transcripts at 2026 nanosecond timestamps without float truncation and rejects 1ms drift", async () => {
    const root = await realpath(await makeTempDir()), id = "pi-high-precision-mtime";
    const path = join(root, `${id}.jsonl`);
    const bytes = JSON.stringify({ type: "session", version: 3, id, cwd: root }) + "\n";
    await writeFile(path, bytes);
    // 1796889373098ms -> 1796889373098000000n rounds down to 1796889373097 under Number(mtimeNs) / 1e6.
    const exactMs = 1796889373098;
    await utimes(path, exactMs / 1000, exactMs / 1000);
    const stat = await lstat(path);
    const base = {
      source: "pi" as const,
      sourceSessionId: id,
      title: "High precision timestamp",
      cwd: root,
      createdAt: exactMs,
      updatedAt: exactMs,
      archived: false,
      sizeBytes: stat.size,
      locator: JSON.stringify({ file: path }),
      nativeTranscript: { profileRoot: root, path, size: stat.size, modifiedAt: stat.mtimeMs }
    };
    const captured = await captureExternalNativeSource(base, new AbortController().signal);
    expect(captured).toBeDefined();
    expect(Buffer.from((await captured!.read()).bytes).toString("utf8")).toBe(bytes);
    await expect(captureExternalNativeSource({
      ...base,
      nativeTranscript: { ...base.nativeTranscript, modifiedAt: stat.mtimeMs + 1 }
    }, new AbortController().signal)).rejects.toThrow(/changed or is unavailable/u);
  });

  it("retains handoff-imported history across generation bumps, relocation, and fresh native rebinding", async () => {
    const root = await realpath(await makeTempDir());
    const project = join(root, "project"), missing = join(root, "missing"), relocated = join(root, "relocated");
    await Promise.all([mkdir(project), mkdir(relocated)]);
    const store = new OperationalStore(":memory:");
    registerLocalBackends(store);
    const manager = new ExternalSessionImportManager({
      store,
      dataDirectory: join(root, "data"),
      homeDir: root,
      destinations: destinationServices(join(root, "data")),
      adapters: syntheticAdapters(project, missing),
      classifyEnv: { ...defaultClassifyEnv({ homeDir: root, platform: process.platform }), tempRoots: [] }
    });
    try {
      const { requestId } = await manager.start(["claude:cl-1", "cursor:cur-missing"]);
      const job = await manager.waitForJob(requestId);
      expect(job?.status).toBe("done");
      const claudeId = job?.items.find(item => item.key === "claude:cl-1")?.sessionId;
      const cursorId = job?.items.find(item => item.key === "cursor:cur-missing")?.sessionId;
      expect(claudeId).toBeTruthy();
      expect(cursorId).toBeTruthy();

      const original = store.listEvents({ sessionId: claudeId! });
      expect(original).toHaveLength(4);
      const originalIds = original.map(event => event.id);
      const visibleOriginalIds = (sessionId: string) =>
        store.listEvents({ sessionId, activeNativeTimeline: true }).filter(event => originalIds.includes(event.id)).map(event => event.id);

      // Simulate cold attachment advancing gen 1 -> 2 and rebinding to a fresh native binding at gen 3.
      const attached = store.updateSession(claudeId!, { binding: { opaqueRef: `import:${claudeId!}`, generation: 2 } }, store.getSession(claudeId!).revision);
      expect(visibleOriginalIds(claudeId!)).toEqual(originalIds);
      store.updateSession(claudeId!, { binding: { opaqueRef: "fresh-native-binding", nativeSessionId: "fresh-native-binding", generation: 3 } }, attached.revision);
      expect(visibleOriginalIds(claudeId!)).toEqual(originalIds);

      // Relocating a missing-directory handoff import bumps generation and must keep its imported messages visible.
      const cursorOriginals = store.listEvents({ sessionId: cursorId! }).map(event => event.id);
      const connections = new ConnectionManager(store);
      const device = { kind: "web" as const, defaultName: "Web" };
      const pairing = connections.issuePairing("web", device);
      const owner = connections.completePairing({ challengeId: pairing.id, code: pairing.code, device, connectionName: "web" });
      await manager.relocateImportedSession(cursorId!, relocated, { requestId: randomUUID(), connection: owner.connection,
        trustNewProject: true, signal: new AbortController().signal, assertCurrent: () => connections.authenticate("Bearer " + owner.authKey) });
      expect(store.listEvents({ sessionId: cursorId!, activeNativeTimeline: true }).map(event => event.id))
        .toEqual(expect.arrayContaining(cursorOriginals));
    } finally { manager.close(); store.close(); }
  });
});
