import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it } from "vitest";

import { ExtraDirectoryManager } from "./extra-directory-manager.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("ExtraDirectoryManager", () => {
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
});

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "joko-extra-directory-"));
  const store = new OperationalStore(join(root, "store.db"));
  store.upsertBackend({
    id: "backend-one",
    displayName: "Backend",
    version: "1",
    health: "healthy",
    adapterKind: "fixture",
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
