import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { lstat, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { nativeFileActionRequestId, workspaceFileMetadataRevision } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import type { DesktopWorkspaceFileSourceRequest } from "../src/channels.js";
import { NativeWorkspaceFileSource } from "../src/native-workspace-file-source.js";
import { mkdtemp } from "./test-paths.js";

class SourceWindow extends EventEmitter {
  focused = true;
  isFocused(): boolean { return this.focused; }
  isDestroyed(): boolean { return false; }
}

function request(ordinal: number, action: DesktopWorkspaceFileSourceRequest["action"]): DesktopWorkspaceFileSourceRequest {
  return {
    requestId: nativeFileActionRequestId(ordinal, randomUUID()),
    profileId: "managed-local",
    serverId: "orchestrator-owner",
    workspaceId: "project",
    path: "manual.pdf",
    revision: "fixture-revision",
    action
  };
}

it("opens the verified original PDF and its folder only while the same source and window are current", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-native-workspace-pdf-")));
  try {
    const path = join(root, "manual.pdf");
    await writeFile(path, "%PDF-1.7\n%%EOF\n");
    let managedAuthorityCurrent = true;
    const owner = new SourceWindow();
    const source = {
      path,
      metadataRevision: workspaceFileMetadataRevision(await lstat(path)),
      isCurrent: () => managedAuthorityCurrent
    };
    const resolveSource = vi.fn(async () => source);
    const openPath = vi.fn(async () => "");
    const native = new NativeWorkspaceFileSource({ resolveSource, openPath });
    const scope = { id: randomUUID(), isCurrent: () => true };
    const open = request(1, "open");
    await expect(native.execute(open, scope, owner)).resolves.toEqual({ status: "opened" });
    await expect(native.execute(open, scope, owner)).resolves.toEqual({ status: "opened" });
    await expect(native.execute(request(2, "reveal"), scope, owner)).resolves.toEqual({ status: "revealed" });
    expect(openPath.mock.calls).toEqual([[path], [dirname(path)]]);
    expect(resolveSource).toHaveBeenCalledTimes(2);

    resolveSource.mockImplementationOnce(async () => { owner.focused = false; return source; });
    await expect(native.execute(request(3, "open"), scope, owner)).resolves.toEqual({ status: "cancelled" });
    owner.focused = true;
    resolveSource.mockImplementationOnce(async () => { managedAuthorityCurrent = false; return source; });
    await expect(native.execute(request(4, "reveal"), scope, owner)).resolves.toEqual({ status: "cancelled" });
    managedAuthorityCurrent = true;
    await writeFile(path, "%PDF-1.7\n% changed original\n%%EOF\n");
    await expect(native.execute(request(5, "open"), scope, owner)).resolves.toEqual({ status: "unavailable" });
    expect(openPath).toHaveBeenCalledTimes(2);
    expect(owner.listenerCount("blur")).toBe(0);
    native.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["open", "reveal"] as const)("retires only the pending PDF %s on blur, not a dispatched shell receipt", async (action) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-native-workspace-pdf-")));
  try {
    const path = join(root, "manual.pdf");
    await writeFile(path, "%PDF-1.7\n%%EOF\n");
    const source = { path, metadataRevision: workspaceFileMetadataRevision(await lstat(path)), isCurrent: () => true };
    const owner = new SourceWindow(), peer = new SourceWindow();
    const scope = { id: randomUUID(), isCurrent: () => true };
    const peerScope = { id: randomUUID(), isCurrent: () => true };
    const first = request(1, action);
    const resolving = deferred<AbortSignal>(), release = deferred<void>();
    const resolveSource = vi.fn(async (input: DesktopWorkspaceFileSourceRequest, signal: AbortSignal) => {
      if (input.requestId === first.requestId) {
        resolving.resolve(signal);
        await release.promise; // A late resolver may still return a valid path after cancellation.
      }
      return source;
    });
    const openPath = vi.fn(async (_target: string) => "");
    const native = new NativeWorkspaceFileSource({ resolveSource, openPath });
    const pending = native.execute(first, scope, owner);
    const signal = await resolving.promise;
    const replay = native.execute(first, scope, owner);
    expect(owner.listenerCount("blur")).toBe(1);
    const other = native.execute(request(1, "reveal"), peerScope, peer);
    owner.focused = false;
    owner.emit("blur");
    owner.focused = true;
    expect(signal.aborted).toBe(true);
    release.resolve();
    await expect(other).resolves.toEqual({ status: "revealed" });
    for (const result of [pending, replay, native.execute(first, scope, owner)]) {
      await expect(result).resolves.toEqual({ status: "cancelled" });
    }
    expect(resolveSource).toHaveBeenCalledTimes(2);
    expect(openPath.mock.calls).toEqual([[dirname(path)]]);
    expect(peer.listenerCount("blur")).toBe(0);
    expect(owner.listenerCount("blur")).toBe(0);

    const next = request(2, action);
    const submitted = deferred<void>(), shell = deferred<string>();
    openPath.mockImplementationOnce(() => { submitted.resolve(); return shell.promise; });
    const dispatched = native.execute(next, scope, owner);
    await submitted.promise;
    expect(owner.listenerCount("blur")).toBe(0);
    owner.focused = false;
    owner.emit("blur");
    expect(resolveSource.mock.calls.at(-1)?.[1].aborted).toBe(false);
    shell.resolve("");
    const receipt = { status: action === "open" ? "opened" : "revealed" };
    await expect(dispatched).resolves.toEqual(receipt);
    owner.focused = true;
    await expect(native.execute(next, scope, owner)).resolves.toEqual(receipt);
    expect(openPath.mock.calls).toEqual([[dirname(path)], [action === "open" ? path : dirname(path)]]);
    native.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

it.each(["close", "hide", "minimize"])("retires only the initiating window's preview on %s even if the document survives", async event => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-preview-owner-")));
  try {
    const path = join(root, "notes.txt");
    await writeFile(path, "Original notes");
    const metadataRevision = workspaceFileMetadataRevision(await lstat(path));
    const scope = { id: randomUUID(), isCurrent: () => true };
    const owner = new SourceWindow(), other = new SourceWindow(), close = vi.fn();
    const previewPath = vi.fn(async () => ({ ready: Promise.resolve(true), close }));
    const native = new NativeWorkspaceFileSource({ resolveSource: async () => ({ path, metadataRevision, isCurrent: () => true }),
      openPath: vi.fn(), previewPath });
    const original = { ...request(1, "preview"), path: "notes.txt", revision: metadataRevision };
    await expect(native.execute(original, scope, owner)).resolves.toEqual({ status: "previewed" });
    other.emit(event);
    owner.emit("blur");
    expect(close).not.toHaveBeenCalled();
    owner.emit(event);
    expect(close).toHaveBeenCalledOnce();
    expect(owner.eventNames()).toEqual([]);
    await native.execute(original, scope, owner);
    expect(previewPath).toHaveBeenCalledOnce();
    await expect(native.execute({ ...original, requestId: request(2, "preview").requestId }, scope, owner)).resolves.toEqual({ status: "previewed" });
    native.dispose();
    expect(close).toHaveBeenCalledTimes(2);
    expect(owner.eventNames()).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("retires a refocused preview during its last file check but allows the dispatched viewer to take focus", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-preview-focus-")));
  const owner = new SourceWindow(), scope = { id: randomUUID(), isCurrent: () => true };
  const opened = vi.fn(), close = vi.fn();
  let interrupt = true;
  const native = new NativeWorkspaceFileSource({
    resolveSource: async input => ({ path: join(root, input.path), metadataRevision: input.revision, isCurrent: () => true }),
    openPath: vi.fn(),
    previewPath: async (path, _window, assertCurrent) => {
      const verified = assertCurrent();
      if (interrupt) {
        interrupt = false;
        owner.focused = false;
        owner.emit("blur");
        owner.focused = true;
      }
      await verified;
      opened(path);
      owner.focused = false;
      owner.emit("blur");
      return { ready: Promise.resolve(true), close };
    }
  });
  try {
    const path = join(root, "preview.txt");
    await writeFile(path, "Original file");
    const input = { ...request(1, "preview"), path: "preview.txt", revision: workspaceFileMetadataRevision(await lstat(path)) };
    await expect(native.execute(input, scope, owner)).resolves.toEqual({ status: "cancelled" });
    const replay = native.execute(input, scope, owner);
    await expect(replay).resolves.toEqual({ status: "cancelled" });
    expect(opened).not.toHaveBeenCalled();
    expect(owner.eventNames()).toEqual([]);
    const next = { ...input, requestId: request(2, "preview").requestId };
    await expect(native.execute(next, scope, owner)).resolves.toEqual({ status: "previewed" });
    expect(opened).toHaveBeenCalledExactlyOnceWith(path);
    expect(owner.listenerCount("blur")).toBe(0);
    expect(close).not.toHaveBeenCalled();
    owner.emit("close");
    expect(close).toHaveBeenCalledOnce();
    expect(owner.eventNames()).toEqual([]);
  } finally {
    native.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps a second original preview alive after a rejected download and late cancellation of its predecessors", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-preview-reopen-")));
  const owner = new SourceWindow(), scope = { id: randomUUID(), isCurrent: () => true };
  const handles = new Map<string, ReturnType<typeof vi.fn>>();
  const openPath = vi.fn(async () => "");
  const native = new NativeWorkspaceFileSource({
    resolveSource: async input => ({ path: join(root, input.path), metadataRevision: input.revision, isCurrent: () => true }),
    openPath,
    previewPath: async (path, window, assertCurrent) => {
      expect(window).toBe(owner);
      await assertCurrent();
      const close = vi.fn();
      handles.set(path, close);
      return { ready: Promise.resolve(path !== join(root, "download.txt")), close };
    }
  });
  try {
    const make = async (path: string, ordinal: number) => {
      const source = join(root, path);
      await writeFile(source, path);
      return { ...request(ordinal, "preview"), path, revision: workspaceFileMetadataRevision(await lstat(source)) };
    };
    const original = await make("first.txt", 1), blocked = await make("download.txt", 2), next = await make("next.txt", 3);
    await expect(native.execute(original, scope, owner)).resolves.toEqual({ status: "previewed" });
    native.cancel(original.requestId, scope.id);
    await expect(native.execute(blocked, scope, owner)).resolves.toEqual({ status: "unavailable" });
    await expect(native.execute(next, scope, owner)).resolves.toEqual({ status: "previewed" });
    for (const prior of [original, blocked]) {
      native.cancel(prior.requestId, scope.id);
      expect(handles.get(join(root, prior.path))).toHaveBeenCalledOnce();
    }
    const close = handles.get(join(root, next.path));
    expect(close).not.toHaveBeenCalled();
    owner.emit("close");
    expect(close).toHaveBeenCalledOnce();
    expect(openPath).not.toHaveBeenCalled();
  } finally { native.dispose(); await rm(root, { recursive: true, force: true }); }
});

it("keeps system preview bound to the exact file and initiating window until retirement", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-native-workspace-preview-")));
  try {
    const path = join(root, "notes.txt");
    await writeFile(path, "Original notes");
    const metadataRevision = workspaceFileMetadataRevision(await lstat(path));
    const owner = new SourceWindow(), other = new SourceWindow();
    const scope = { id: randomUUID(), isCurrent: () => true }, otherScope = { id: randomUUID(), isCurrent: () => true };
    const closeOwner = vi.fn(), closeOther = vi.fn();
    const previewPath = vi.fn<NonNullable<ConstructorParameters<typeof NativeWorkspaceFileSource>[0]["previewPath"]>>(
      async (_path, window, assertCurrent) => {
        await assertCurrent();
        return { ready: Promise.resolve(true), close: window === owner ? closeOwner : closeOther };
      }
    );
    const openPath = vi.fn(async () => "");
    const native = new NativeWorkspaceFileSource({ resolveSource: async () => ({ path, metadataRevision, isCurrent: () => true }), openPath, previewPath });
    const original = { ...request(1, "preview"), path: "notes.txt", revision: metadataRevision };
    await expect(native.execute(original, scope, owner)).resolves.toEqual({ status: "previewed" });
    await expect(native.execute(original, otherScope, other)).resolves.toEqual({ status: "previewed" });
    expect(previewPath).toHaveBeenNthCalledWith(2, path, other, expect.any(Function));
    native.cancel(original.requestId, scope.id);
    expect(closeOwner).toHaveBeenCalledOnce();
    expect(closeOther).not.toHaveBeenCalled();

    previewPath.mockImplementationOnce(async (_path, _window, assertCurrent) => {
      await writeFile(path, "Changed after preparing the preview action");
      await assertCurrent();
      throw new Error("The stale file reached the native handler.");
    });
    await expect(native.execute({ ...request(2, "preview"), path: "notes.txt" }, scope, owner)).resolves.toEqual({ status: "failed" });
    expect(closeOther).not.toHaveBeenCalled();
    native.retireScope(otherScope.id);
    expect(closeOther).toHaveBeenCalledOnce();
    expect(openPath).not.toHaveBeenCalled();
    native.dispose();
  } finally { await rm(root, { recursive: true, force: true }); }
});
