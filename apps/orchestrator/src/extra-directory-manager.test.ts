import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OperationalStore, type RemoteHostRecord } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ExtraDirectoryManager } from "./extra-directory-manager.js";
import type { RemoteFileAuthority } from "./remote-execution-router.js";
import { SshProjectDirectories } from "./ssh-project-directories.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("ExtraDirectoryManager", () => {
  it("keeps SSH approvals separate from local paths, including on reconnect, reordering and regrant", async () => {
    const { store, root, target, manager, host, execution, files } = sshFixture();
    const id = target.id;
    const paths = ["/opt/Docs", "/opt/docs"].map(path => ({ path, access: "read_write" as const }));
    await expect(manager.add({ workspaceId: "ssh-workspace", serverPath: root, access: "read_write" }))
      .rejects.toMatchObject({ publicError: { code: "EXTRA_DIRECTORY_REMOTE_REVIEW_REQUIRED" } });
    const prepare = () => manager.prepareProjectReplacement(id, manager.projectSnapshot(id).stamp, paths, vi.fn());
    const replace = await prepare();
    expect(manager.list()).toEqual([]);
    expect(execution.files).toHaveBeenCalledWith(target.remoteWorkspace, expect.any(AbortSignal));
    expect(files.realpath.mock.calls.map(row => row[0])).toEqual(paths.map(row => row.path));
    expect(replace()).toBe(true);
    const records = manager.resolveSelection(id, undefined);
    expect(records.map(row => row.path)).toEqual(paths.map(row => row.path));
    expect(manager.listForTarget(id)).toEqual([]);
    expect(manager.listForWorkspace("ssh-workspace")).toEqual(records);
    expect(() => manager.remove(records[0]!.id)).toThrow();
    const validate = () => manager.validateSsh(target, records, new AbortController().signal);
    await validate();
    expect(files.realpath).toHaveBeenCalledTimes(4);
    files.realpath.mockResolvedValueOnce("/tmp/substitute");
    await expect(validate()).rejects.toThrow();
    expect(() => manager.assertCurrent(id, [{ ...records[0]!, path: "/opt/docs" }])).toThrow();
    const initial = manager.projectSnapshot(id);
    host.current = { ...host.current, revision: 3n, status: { state: "disconnected", changedAt: 3 } };
    expect(manager.resolveSelection(id, undefined)).toEqual([]);
    await expect(manager.prepareProjectReplacement(id, initial.stamp, [], vi.fn())).rejects.toThrow();
    paths.reverse();
    expect((await prepare())()).toBe(true);
    host.current = { ...host.current, revision: 4n, status: { state: "ready", changedAt: 4 } };
    expect(manager.resolveSelection(id, undefined).map(row => row.id)).toEqual(records.map(row => row.id).reverse());
    await validate();
    (await manager.prepareProjectReplacement(id, manager.projectSnapshot(id).stamp, [], vi.fn()))();
    expect((await prepare())()).toBe(true);
    expect(() => manager.assertCurrent(id, records)).toThrow();
    await expect(validate()).rejects.toThrow();
    const renewed = manager.resolveSelection(id, undefined);
    host.current = { ...host.current, user: "different" };
    expect(manager.list()).toEqual([]);
    expect(() => manager.assertCurrent(id, renewed)).toThrow();
    host.current = { ...host.current, user: "original", trust: { ...host.current.trust!, pinnedAt: 5 } };
    expect(manager.projectSnapshot(id).records).toEqual([]);
    store.upsertTarget({ ...target, remoteWorkspace: { ...target.remoteWorkspace, hostId: "other" } }, { workspaceId: "ssh-workspace" });
    expect(manager.list()).toEqual([]);
  });

  it("rejects SSH path ambiguity, retired file leases, replaced accounts and unsupported Backends before saving", async () => {
    const { store, target, manager, host, execution, files, assertCurrent } = sshFixture();
    const prepare = (...paths: string[]) => manager.prepareProjectReplacement(target.id, manager.projectSnapshot(target.id).stamp,
      paths.map(path => ({ path, access: "read_write" })), vi.fn());
    for (const paths of [["/"], ["C:\\work"], ["/home/../opt"], ["/home"], ["/home/project/lib"], ["/a", "/a/b"], ["/a", "/a"]]) {
      await expect(prepare(...paths)).rejects.toThrow();
    }
    expect(execution.files).not.toHaveBeenCalled();
    files.stat.mockResolvedValueOnce({ kind: "file" });
    await expect(prepare("/file")).rejects.toThrow();
    const first = await prepare("/home/lib");
    assertCurrent.mockImplementationOnce(() => { throw new Error("File lease retired"); });
    expect(first).toThrow("File lease retired");
    const second = await prepare("/home/lib");
    host.current = { ...host.current, user: "new" };
    expect(second).toThrow();
    store.upsertBackend({ ...store.getBackend(target.backendId).descriptor, capabilities: new Map() });
    await expect(prepare("/home/lib")).rejects.toThrow();
    expect(manager.list()).toEqual([]);
  });

  it("rejects a swapped directory and rolls back a partial replacement with its project transaction", async () => {
    const { store, root } = createFixture();
    const target = store.getTarget("target-one");
    const id = target.descriptor.id;
    store.upsertTarget({ ...target.descriptor, managed: false }, target.metadata);
    const manager = new ExtraDirectoryManager(store);
    const paths = [join(root, "first"), join(root, "second")];
    for (const path of paths) mkdirSync(path);
    const prepare = () => manager.prepareProjectReplacement(id, manager.projectSnapshot(id).stamp,
      paths.map(path => ({ path, access: "read_write" as const })), () => {});
    const commit = await prepare();
    renameSync(paths[1]!, join(root, "old"));
    mkdirSync(paths[1]!);
    expect(() => store.transaction(commit)).toThrow("changed");
    expect(manager.list()).toEqual([]);
    const replaced = await prepare();
    const added = await manager.add({ workspaceId: "workspace-one", serverPath: paths[1]!, access: "read_only" });
    expect(() => store.transaction(replaced)).toThrow("changed");
    expect(manager.list()).toEqual([added]);
  });
  it("derives all 50 workbench grants without consuming ordinary approvals, and revokes them with their owner", async () => {
    const fixture = createFixture(); const manager = new ExtraDirectoryManager(fixture.store); let current = true;
    const directories = Array.from({ length: 50 }, (_, index) => ({ path: join(fixture.root, `project-${index}`), addedAt: index + 1 }));
    for (const entry of directories) mkdirSync(entry.path);
    manager.replaceWorkbenchGrant({ targetId: "target-one", revision: 2n, directories, current: () => current });
    expect(manager.resolveSelection("target-one", undefined)).toHaveLength(50);
    expect(fixture.store.listSettings("target")).toEqual([]);
    const ordinary = join(fixture.root, "ordinary"); mkdirSync(ordinary);
    await manager.add({ workspaceId: "workspace-one", serverPath: ordinary, access: "read_only" });
    expect(manager.listForTarget("target-one")).toHaveLength(51);
    const selected = manager.listForTarget("target-one").find((row) => row.path === directories[0]!.path)!;
    const retained = manager.listForTarget("target-one").find((row) => row.path === directories[1]!.path)!;
    manager.replaceWorkbenchGrant({ targetId: "target-one", revision: 3n, directories: directories.slice(1), current: () => current });
    await expect(async () => manager.resolveSelection("target-one", [selected.id])).rejects.toMatchObject({ publicError: { code: "EXTRA_DIRECTORY_NOT_APPROVED" } });
    expect(() => manager.assertCurrent("target-one", [retained])).not.toThrow();
    expect(() => manager.assertCurrent("target-one", [selected])).toThrow();
    manager.replaceWorkbenchGrant({ targetId: "target-one", revision: 2n, directories, current: () => current });
    expect(manager.listForTarget("target-one")).toHaveLength(50);
    current = false;
    expect(manager.listForTarget("target-one")).toHaveLength(1);
  });
  it("projects only canonical explicit approvals and removes them by authoritative ID", async () => {
    const fixture = createFixture();
    const directory = join(fixture.root, "reference");
    mkdirSync(directory);
    const manager = new ExtraDirectoryManager(fixture.store);
    const approved = await manager.add({
      workspaceId: "workspace-one",
      serverPath: join(fixture.root, "ignored", "..", "reference"),
      access: "read_only"
    });
    expect(approved).toMatchObject({
      workspaceId: "workspace-one",
      targetId: "target-one",
      path: directory,
      access: "read_only",
      approved: true
    });
    expect(manager.resolveSelection("target-one", [approved.id])).toEqual([approved]);

    expect(manager.list()).toEqual([approved]);
    expect(manager.remove(approved.id)).toEqual(approved);
    expect(manager.list()).toEqual([]);
    const renewed = await manager.add({ workspaceId: "workspace-one", serverPath: directory, access: "read_only" });
    expect(renewed.id).toBe(approved.id);
    expect(() => manager.assertCurrent("target-one", [approved])).toThrow();
    expect(() => manager.assertCurrent("target-one", [renewed])).not.toThrow();
  });

  it("fails closed for files and missing paths", async () => {
    const fixture = createFixture();
    const manager = new ExtraDirectoryManager(fixture.store);
    const file = join(fixture.root, "not-a-directory.txt");
    writeFileSync(file, "no");
    await expect(manager.add({ workspaceId: "workspace-one", serverPath: file, access: "read_only" }))
      .rejects.toMatchObject({ publicError: { code: "EXTRA_DIRECTORY_UNSAFE_TYPE" } });
    await expect(manager.add({ workspaceId: "workspace-one", serverPath: join(fixture.root, "missing"), access: "read_write" }))
      .rejects.toMatchObject({ publicError: { code: "EXTRA_DIRECTORY_UNAVAILABLE" } });
  });

  it("never redirects an extra-directory approval to a sibling by trimming or resolving an alias", async () => {
    const { store, root } = createFixture();
    const manager = new ExtraDirectoryManager(store);
    const directory = join(root, "docs");
    mkdirSync(directory);
    if (process.platform !== "win32") mkdirSync(directory + " ");
    const changed = vi.fn();
    const grant = (serverPath: string) => manager.add({ workspaceId: "workspace-one", serverPath, access: "read_only" }, changed);
    for (const raw of [directory + " ", " " + directory, directory + "\n", directory + " /", directory + "/sub/.."]) {
      await expect(grant(raw)).rejects.toMatchObject({ publicError: { code: "EXTRA_DIRECTORY_ALIAS_DENIED" } });
    }
    expect(changed).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
    expect((await grant(directory)).path).toBe(directory);
    expect(manager.list()).toHaveLength(1);
    expect(changed).toHaveBeenCalledOnce();
  });
});

function sshFixture() {
  const { root, store } = createFixture("pi");
  const source = store.getTarget("target-one").descriptor;
  const backend = store.getBackend(source.backendId).descriptor;
  store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set(
    "workspace.extra_dirs", { key: "workspace.extra_dirs", supported: true }) });
  const remoteWorkspace = { kind: "ssh", hostTargetId: source.id, hostId: "host", workspaceRoot: "/home/project" } as const;
  const target = { ...source, id: "ssh-target", managed: false, remoteWorkspace };
  store.upsertTarget(target, { workspaceId: "ssh-workspace" });
  const files = { realpath: vi.fn(async (path: string) => path), stat: vi.fn(async () => ({ kind: "directory" })) };
  const assertCurrent = vi.fn();
  const host: { current: RemoteHostRecord } = { current: { ownerId: "owner", targetId: source.id, id: "host", hostname: "build",
    port: 22, user: "original", source: "manual", authenticationMode: "system_agent", autoConnect: false, autoConnectRevision: 1n,
    trust: { algorithm: "test", fingerprint: "key", pinnedAt: 1 }, status: { state: "ready", changedAt: 1 },
    createdAt: 1, updatedAt: 1, revision: 2n } };
  const execution = { files: vi.fn(async () => ({ files, assertCurrent } as unknown as RemoteFileAuthority)) };
  const manager = new ExtraDirectoryManager(store, new SshProjectDirectories(store, { get: () => host.current }, execution));
  return { root, store, manager, target, host, execution, files, assertCurrent };
}

function createFixture(adapterKind = "fixture") {
  const root = mkdtempSync(join(tmpdir(), "joko-extra-directory-"));
  const store = new OperationalStore(join(root, "store.db"));
  store.upsertBackend({
    id: "backend-one",
    displayName: "Backend",
    version: "1",
    health: "healthy",
    adapterKind,
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-one",
    backendId: "backend-one",
    displayName: "Target",
    workspaceRoot: root,
    managed: true,
    trusted: true
  }, { workspaceId: "workspace-one" });
  cleanups.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store };
}
