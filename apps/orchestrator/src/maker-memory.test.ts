import { rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import path from "node:path";

import { OperationalStore } from "@joko/store";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { SavedMemory } from "./saved-memory.js";
import { ExtensionMemorySearch } from "./extension-memory-search.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MAKER_MEMORY_SETTING_KEY, MakerMemoryBridgeProvider, MakerMemoryController } from "./maker-memory.js";
import type { AuxiliaryTextRouting } from "./auxiliary-text-routing.js";
import type { BridgeToolCallContext } from "./mcp-router.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("MakerMemoryController", () => {
  it("uses the same curated entries in two registered Git worktrees and isolates clones, guests and old identities", async () => {
    const { memory, store, directory } = createFixture();
    const main = path.join(directory, "main"), linked = path.join(directory, "linked"), clone = path.join(directory, "clone");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { windowsHide: true, stdio: "pipe" });
    await mkdir(main);
    git(main, "init"); git(main, "-c", "user.name=Owner", "-c", "user.email=owner@example.test", "commit", "--allow-empty", "-m", "root");
    git(main, "worktree", "add", "--detach", linked);
    git(directory, "clone", "--local", main, clone);
    git(main, "remote", "add", "origin", main);
    const target = store.getTarget("target-a").descriptor;
    store.upsertTarget({ ...target, workspaceRoot: main });
    store.upsertTarget({ ...target, id: "target-b", workspaceRoot: linked });
    store.upsertTarget({ ...target, id: "target-clone", workspaceRoot: clone });
    const bridge = new MakerMemoryBridgeProvider(memory);
    const call = (id: string, name: string, args: Record<string, unknown>, repositoryMemory?: true) =>
      bridge.callTool(name, args, undefined, { sessionId: "owner", generation: 1, targetId: id, localProductScope: true, repositoryMemory });
    const fields = { type: "project", name: "shared-policy", title: "Shared", description: "Release policy", body: "cohortneedle" };
    const legacy = memory.write("target-a", { ...fields, kind: "reference", name: "legacy" });
    await call("target-a", "memory_write", fields, true);
    const shared = store.findMakerMemoryEntry("target-a", "project", fields.name)!;
    expect(store.makerMemoryRepositoryKey(shared.id)).toMatch(/^sha256:/u);
    expect(store.makerMemoryRepositoryKey(legacy.id)).toBeUndefined();
    const list = (id: string, owner?: true) => call(id, "memory_list", { scope: "project" }, owner);
    expect((await list("target-b", true)).structuredContent).toMatchObject({ entries: [{ id: shared.id }] });
    expect((await list("target-clone", true)).structuredContent).toEqual({ entries: [] });
    expect((await list("target-b")).structuredContent).toEqual({ entries: [] });
    expect((await call("target-b", "memory_search", { query: "cohortneedle" }, true)).structuredContent)
      .toMatchObject({ hits: [{ id: shared.id }] });
    await call("target-b", "memory_write", { ...fields, mode: "append", body: "second line" }, true);
    expect(memory.read("target-a", shared.id).body).toBe("cohortneedle\n\nsecond line");
    expect(memory.list("target-b")).toEqual([]);
    const personal = memory.personal.write({ ...fields, kind: "user", name: "review-preference", body: "Personal review preference." });
    const startup = (targetId: string) => memory.ordinaryRuntimeIndex(targetId, target.backendId);
    const linkedIndex = (await startup("target-b"))!;
    expect(linkedIndex.prompt).toContain(personal.id);
    expect(linkedIndex.prompt).toContain(shared.id);
    expect(linkedIndex.prompt.indexOf(personal.id)).toBeLessThan(linkedIndex.prompt.indexOf(shared.id));
    for (const hidden of [personal.body, fields.body, legacy.id]) expect(linkedIndex.prompt).not.toContain(hidden);
    const cloneIndex = (await startup("target-clone"))!;
    expect(cloneIndex.prompt).toContain(personal.id);
    expect(cloneIndex.prompt).not.toContain(shared.id);
    expect(memory.runtimePrompt("target-b")).not.toContain(personal.id);
    expect(memory.runtimePrompt("target-b")).not.toContain(shared.id);
    expect(memory.runtimePrompt("target-a")).toContain(legacy.id);
    expect(memory.runtimePrompt("target-a")).not.toContain(shared.id);
    const sharedProject = (await memory.ordinaryRuntimeIndex("target-a", target.backendId, "shared"))!;
    expect(sharedProject.prompt).toContain(shared.id);
    expect(sharedProject.prompt).toContain(legacy.id);
    expect(sharedProject.prompt).not.toContain(personal.id);
    expect(await memory.ordinaryRuntimeIndex("target-b", target.backendId, "shared")).toBeUndefined();
    expect(await memory.ordinaryRuntimeIndex("target-clone", target.backendId, "shared")).toBeUndefined();
    const { provider: reviewer, run: reviewRun } = reviewFixture(memory);
    const review = (id: string, scoped: boolean) => reviewer.callTool("memory_review", {}, undefined, {
      ...maintenanceContext(id), targetId: "target-b", localProductScope: true,
      ...(scoped ? { personalMemory: true as const, repositoryMemory: true as const } : {})
    });
    await expect(review("unscoped-worktree-review", false)).resolves.toMatchObject({ structuredContent: {
      suggestions: "This workspace has no curated memories to review."
    } });
    expect(reviewRun).not.toHaveBeenCalled();
    await review("owner-worktree-review", true);
    expect(JSON.parse(reviewRun.mock.calls[0]![1].user)).toMatchObject({ entries: expect.arrayContaining([
      expect.objectContaining({ id: shared.id, scope: "project", body: "cohortneedle\n\nsecond line" }),
      expect.objectContaining({ id: personal.id, scope: "user", body: "Personal review preference." })
    ]) });
    expect(reviewRun.mock.calls[0]![1].user).not.toContain(legacy.id);
    const saved = new SavedMemory(store, memory);
    const scope = create(contract.SavedMemoryScopeSchema, { targetId: "target-b", targetRevision: store.getTarget("target-b").revision });
    const browse = () => saved.browse(create(contract.BrowseSavedMemoryRequestSchema, { scope, selection: { case: "query", value: "" } }));
    expect((await browse()).entries.map(row => row.entryId)).toEqual([shared.id]);
    const change = create(contract.ChangeSavedMemoryRequestSchema, { scope, entryId: shared.id,
      expectedRevision: memory.read("target-a", shared.id).revision, change: { case: "edit", value: { title: "Revised", body: "Revised owner note" } } });
    await expect(saved.change(change, () => { throw new Error("Owner disconnected"); })).rejects.toThrow("Owner disconnected");
    const edited = await saved.change(change);
    expect(() => linkedIndex.assertCurrent()).toThrow("changed");
    expect(() => sharedProject.assertCurrent()).toThrow("changed");
    expect(memory.read("target-a", shared.id).title).toBe("Revised");
    expect(memory.list("target-b")).toEqual([]);
    await expect(call("target-clone", "memory_read", { entry_id: shared.id }, true)).rejects.toThrow("outside");
    const captured = await memory.repositoryScope("target-b", "memory_read", true);
    const beforeReplacement = (await startup("target-b"))!;
    const pointer = path.join(linked, ".git"), original = path.join(linked, ".git-original");
    await rename(pointer, original);
    await writeFile(pointer, "gitdir: ../clone/.git\n");
    expect(() => captured!.assertCurrent()).toThrow("changed");
    expect(() => beforeReplacement.assertCurrent()).toThrow("changed");
    expect((await startup("target-b"))?.prompt).not.toContain(shared.id);
    expect((await browse()).entries).toEqual([]);
    expect(edited).toMatchObject({ updated: { entryId: shared.id } });
    const remove = { ...change, expectedRevision: memory.read("target-a", shared.id).revision, change: { case: "deleteEntry" as const, value: true } };
    await expect(saved.change(remove)).rejects.toThrow("no longer exists");
    expect((await list("target-b", true)).structuredContent).toEqual({ entries: [] });
    await unlink(pointer); await rename(original, pointer);
    const beforeRevocation = (await startup("target-b"))!;
    expect(beforeRevocation.prompt).toContain(shared.id);
    store.upsertTarget({ ...target, workspaceRoot: main, trusted: false });
    expect(() => beforeRevocation.assertCurrent()).toThrow("changed");
    expect((await startup("target-b"))?.prompt).not.toContain(shared.id);
    expect(await startup("target-a")).toBeUndefined();
    expect((await list("target-b", true)).structuredContent).toEqual({ entries: [] });
    store.upsertTarget({ ...target, workspaceRoot: main }, { kind: "partner_home" });
    expect(await startup("target-a")).toBeUndefined();
    expect((await list("target-b", true)).structuredContent).toEqual({ entries: [] });
    store.upsertTarget({ ...target, workspaceRoot: main }, {});
    await saved.change(remove);
    expect(store.makerMemoryRepositoryKey(shared.id)).toBeUndefined();
    expect(memory.read("target-a", legacy.id).body).toBe(fields.body);
    memory.dispose();
  }, 30_000);
  it("only indexes personal hooks for a managed dialogue and invalidates them after a change", async () => {
    const { memory, store } = createFixture();
    const target = store.getTarget("target-a").descriptor;
    store.upsertTarget({ ...target, managed: true });
    const fields = { kind: "user" as const, name: "language", title: "Language", description: "Owner marker", body: "Prefer Spanish." };
    const personal = memory.personal.write(fields);
    const local = memory.write(target.id, { ...fields, description: "Local marker" });
    const index = (await memory.ordinaryRuntimeIndex(target.id, target.backendId))!;
    expect(index.prompt).toContain(personal.id);
    expect(index.prompt).not.toContain(personal.body);
    expect(index.prompt).not.toContain(local.id);
    expect(memory.runtimePrompt(target.id)).not.toContain(personal.id);
    expect(memory.runtimePrompt(target.id)).not.toContain(local.id);
    expect(memory.runtimePrompt(target.id)).not.toContain(local.description);
    expect(memory.runtimePrompt(target.id)).not.toContain(local.body);
    memory.personal.write({ ...fields, mode: "update", description: "Changed marker" });
    expect(() => index.assertCurrent()).toThrow("changed");
    await memory.update({ backendId: target.backendId, backendEnabled: false });
    expect(await memory.ordinaryRuntimeIndex(target.id, target.backendId)).toBeUndefined();
  });

  it("edits the owner's saved memories by scope and revision without exposing private task or digest entries", async () => {
    const { memory, store } = createFixture();
    const saved = new SavedMemory(store, memory);
    try {
      const fields = { kind: "reference" as const, name: "release", title: "Release", description: "Owner note", body: "Stable policy" };
      const personal = memory.personal.write(fields), project = memory.write("target-a", fields);
      store.upsertTarget(store.getTarget("target-b").descriptor, { kind: "partner_home" });
      memory.write("target-b", fields);
      store.putMakerMemoryEntry({ targetId: "target-a", backendId: "workspace-adapter", kind: "digest", slug: "digest",
        title: "Private digest", description: "Internal", body: "Hidden from settings" });
      const scopes = await saved.scopes();
      expect(scopes.map(scope => [scope.targetId, scope.count])).toEqual([[undefined, 1], ["target-a", 1]]);
      const browse = async (scope: contract.SavedMemoryScope, query: string) => (await saved.browse(create(contract.BrowseSavedMemoryRequestSchema,
        { scope, selection: { case: "query", value: query } }))).entries;
      const [personalScope, projectScope] = scopes;
      expect(personalScope?.projectPath).toBeUndefined();
      expect(projectScope?.projectPath).toBe(store.getTarget("target-a").descriptor.workspaceRoot);
      const [summary] = await browse(personalScope!, "stable");
      expect(summary!.entryId).toBe(personal.id);
      expect(summary!.updatedAt).toMatchObject({ seconds: BigInt(Math.floor(personal.updatedAt / 1000)), nanos: personal.updatedAt % 1000 * 1_000_000 });
      expect(summary).not.toHaveProperty("body");
      const projectRows = await browse({ ...projectScope!, projectPath: store.getTarget("target-b").descriptor.workspaceRoot }, "");
      expect(projectRows.map(row => row.entryId)).toEqual([project.id]);
      expect(projectRows[0]?.updatedAt?.seconds).toBe(BigInt(Math.floor(memory.read("target-a", project.id).updatedAt / 1000)));
      const edit = create(contract.ChangeSavedMemoryRequestSchema, { scope: personalScope, entryId: personal.id, expectedRevision: summary!.revision,
        change: { case: "edit", value: { title: "Edited", body: "A new preference" } } });
      const updated = await saved.change(edit);
      expect(updated).toMatchObject({ updated: { body: "A new preference", updatedAt: { seconds: expect.any(BigInt) } } });
      await expect(saved.change(edit)).rejects.toThrow("changed");
      await expect(saved.change({ ...edit, scope: projectScope })).rejects.toThrow("no longer exists");
      const [current] = await browse(personalScope!, "");
      await saved.change({ ...edit, expectedRevision: current!.revision, change: { case: "deleteEntry", value: true } });
      expect(await browse(personalScope!, "")).toEqual([]);
      expect(memory.read("target-a", project.id).body).toBe("Stable policy");
      store.upsertTarget({ ...store.getTarget("target-a").descriptor, trusted: false });
      await expect(browse(projectScope!, "")).rejects.toThrow("unavailable");
    } finally { memory.dispose(); }
  });
  it("consolidates exact same-Target sources, updates search and records the learning receipt only once", async () => {
    const { store, memory } = createFixture();
    const target = { type: "project", name: "merged-policy", title: "Merged policy", description: "Project policy", body: "durablepolicy" };
    const previous = memory.write("target-a", { ...target, kind: "project", body: "previouspolicy" });
    const source = memory.write("target-a", { ...target, kind: "project", name: "obsolete-policy", body: "obsoletecitation" });
    const olderSources = Array.from({ length: 20 }, (_, index) => memory.write("target-a", {
      ...target, kind: "project", name: `older-policy-${index}`, description: "Old policy detail. ".repeat(10).trim()
    }).id);
    const other = memory.write("target-b", { ...target, kind: "project", body: "foreignpolicy" });
    expect(memory.search("target-a", "obsoletecitation")).toHaveLength(1);
    expect(memory.writeWarning(previous)?.kind).toBe("index-size-exceeded");
    const recordSaved = vi.fn();
    const approve = vi.fn(async () => undefined);
    const provider = new MakerMemoryBridgeProvider(memory);
    const context = { ...maintenanceContext("merge"), partnerLearningSave: { recordSaved },
      memoryMaintenance: { sourceOperationId: "send-input-a", authorize: approve } };
    const request = { sources: [previous.id, source.id, source.id, ...olderSources], target };
    const receipt = await provider.callTool("memory_consolidate", request, undefined, context);
    expect(receipt.structuredContent).toEqual({
      entryId: previous.id, deletedSources: [source.id, ...olderSources], operation_id: "mcp-memory:merge"
    });
    expect(memory.read("target-a", previous.id).body).toBe("durablepolicy");
    expect(memory.search("target-a", "obsoletecitation")).toEqual([]);
    expect(memory.search("target-a", "durablepolicy")).toHaveLength(1);
    expect(memory.read("target-b", other.id)).toEqual(other);
    const adopted = memory.read("target-a", previous.id);
    await expect(provider.callTool("memory_consolidate", request, undefined, context)).resolves.toEqual(receipt);
    expect(memory.read("target-a", previous.id)).toEqual(adopted);
    expect(recordSaved).toHaveBeenCalledExactlyOnceWith(store, { kind: "memory", entryId: previous.id, title: "Merged policy", action: "updated" });
    expect(approve).toHaveBeenCalledOnce();
    await expect(provider.callTool("memory_consolidate", { ...request, target: { ...target, body: "changed" } }, undefined,
      { ...context, requestBodyHash: "changed-merge-body" })).rejects.toThrow();
    expect(memory.read("target-a", previous.id)).toEqual(adopted);
    expect(store.getOperation("mcp-memory:merge")).toMatchObject({ status: "completed", response: {
      entryId: previous.id, deletedSources: [source.id, ...olderSources]
    } });
  });

  it.each(["local", "project", "user"] as const)("rejects an absent consolidation source before writing a %s destination", async destination => {
    const { memory, store } = createFixture();
    const provider = new MakerMemoryBridgeProvider(memory);
    const target = { type: "project", name: "merged-policy", title: "Merged", description: "Policy", body: "Proposed" };
    const source = memory.write("target-a", { ...target, kind: "project", name: "original" });
    const other = memory.write("target-a", { ...target, kind: "project", name: "other" });
    const authorize = vi.fn(async () => { if (destination === "user") memory.delete("target-a", other.id); });
    const request = { target, sources: [source.id, destination === "user" ? other.id : "missing-source"],
      ...(destination === "local" ? {} : { scope: destination }) };
    const context: BridgeToolCallContext = { ...maintenanceContext("missing-" + destination), localProductScope: true, personalMemory: true,
      repositoryMemory: true, memoryMaintenance: { sourceOperationId: "send-input-a", authorize } };
    const merge = () => provider.callTool("memory_consolidate", request, undefined, context);
    await expect(merge()).rejects.toThrow("curated memory entry in this workspace");
    await expect(merge()).rejects.toThrow("curated memory entry in this workspace");
    expect(authorize).toHaveBeenCalledOnce();
    expect(store.getOperation("mcp-memory:missing-" + destination)).toMatchObject({
      status: "failed", error: { stateMayHaveChanged: false }
    });
    expect(memory.read("target-a", source.id)).toEqual(source);
    expect(memory.hasEntry("target-a", "project", target.name)).toBe(false);
    expect(memory.personal.list()).toEqual([]);
  });

  it("rechecks the original checkout for local-only consolidation, reads and edits even at the same path", async () => {
    const { memory, store, directory } = createFixture();
    const root = path.join(directory, "current"), other = path.join(directory, "other"), retired = path.join(directory, "retired");
    for (const checkout of [root, other]) {
      await mkdir(checkout);
      const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { windowsHide: true, stdio: "pipe" });
      git("init");
      git("-c", "user.name=Owner", "-c", "user.email=owner@example.test", "commit", "--allow-empty", "-m", "root");
    }
    const targetId = "target-a";
    store.upsertTarget({ ...store.getTarget(targetId).descriptor, workspaceRoot: root });
    const provider = new MakerMemoryBridgeProvider(memory);
    const local = { targetId, generation: 1, sessionId: "session-a", localProductScope: true } as const;
    const input = { name: "original", type: "project", title: "Original", description: "Local release", body: "cobalt" };
    const write = async (name: string) => {
      await provider.callTool("memory_write", { ...input, name }, undefined, { ...local, repositoryMemory: true });
      return store.findMakerMemoryEntry(targetId, "project", name)!;
    };
    const source = await write("source"), destination = await write(input.name);
    const key = store.makerMemoryRepositoryKey(destination.id);
    expect(key).toMatch(/^sha256:/u);
    expect(store.hasRepositoryMemory(targetId)).toBe(true);
    expect(store.hasRepositoryMemory("target-b")).toBe(false);
    const approve = vi.fn(async () => { await rename(root, retired); await rename(other, root); });
    const merge = (id: string, authorize?: () => Promise<void>) => provider.callTool("memory_consolidate", {
      sources: [source.id], target: { ...input, body: "merged" }
    }, undefined, { ...local, ...maintenanceContext(id), memoryMaintenance: { sourceOperationId: "send-input-a", authorize } });
    await expect(merge("changed-checkout", approve)).rejects.toThrow("changed");
    expect(approve).toHaveBeenCalledOnce();
    expect(memory.read(targetId, source.id)).toEqual(source);
    expect(memory.read(targetId, destination.id)).toEqual(destination);
    expect(store.getOperation("mcp-memory:changed-checkout").status).toBe("failed");
    await expect(provider.callTool("memory_list", {}, undefined, local)).resolves.toMatchObject({ structuredContent: { entries: [] } });
    await expect(provider.callTool("memory_search", { query: "cobalt" }, undefined, local)).resolves.toMatchObject({ structuredContent: { hits: [] } });
    for (const name of ["memory_read", "memory_delete"]) {
      await expect(provider.callTool(name, { entry_id: source.id }, undefined, local)).rejects.toThrow("outside");
    }
    await expect(provider.callTool("memory_write", { ...input, mode: "update" }, undefined, local)).rejects.toThrow("another workspace");
    await expect(merge("other-checkout")).rejects.toThrow("another workspace");
    await rename(root, other); await rename(retired, root);
    await expect(merge("changed-checkout", approve)).rejects.toThrow("changed");
    expect(approve).toHaveBeenCalledOnce();
    const success = await merge("original-checkout");
    expect(success.structuredContent).toEqual({ entryId: destination.id, deletedSources: [source.id], operation_id: "mcp-memory:original-checkout" });
    expect(store.makerMemoryRepositoryKey(destination.id)).toBe(key);
    expect(memory.read(targetId, destination.id).body).toBe("merged");
    await expect(merge("original-checkout")).resolves.toEqual(success);
    await provider.callTool("memory_write", { ...input, name: "local-only" }, undefined, local);
    const unshared = store.findMakerMemoryEntry(targetId, "project", "local-only")!;
    expect(store.makerMemoryRepositoryKey(unshared.id)).toBeUndefined();
    memory.dispose();
  }, 30_000);

  it("promotes authorized worktree notes and keeps sources edited during approval on the original receipt", async () => {
    const { memory, store, directory } = createFixture();
    const main = path.join(directory, "main"), linked = path.join(directory, "linked");
    const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { windowsHide: true, stdio: "pipe" });
    await mkdir(main);
    git("init");
    git("-c", "user.name=Owner", "-c", "user.email=owner@example.test", "commit", "--allow-empty", "-m", "root");
    git("worktree", "add", "--detach", linked);
    store.upsertTarget({ ...store.getTarget("target-a").descriptor, workspaceRoot: main });
    store.upsertTarget({ ...store.getTarget("target-b").descriptor, workspaceRoot: linked });
    const provider = new MakerMemoryBridgeProvider(memory);
    const local = { localProductScope: true, personalMemory: true, repositoryMemory: true } as const;
    const fields = { title: "Preference", description: "Release checklist", body: "Original version." };
    await provider.callTool("memory_write", { ...fields, type: "project", name: "shared" }, undefined, {
      ...local, targetId: "target-a", sessionId: "owner", generation: 1
    });
    const shared = store.findMakerMemoryEntry("target-a", "project", "shared")!;
    expect(store.makerMemoryRepositoryKey(shared.id)).toMatch(/^sha256:/u);
    const changeProject = { ...fields, name: "edited", kind: "project" as const };
    const changeUser = { ...fields, name: "edited", kind: "user" as const };
    const project = memory.write("target-b", changeProject);
    const user = memory.personal.write(changeUser);
    const remove = memory.personal.write({ ...changeUser, name: "obsolete" });
    const approve = vi.fn(async () => {
      memory.write("target-b", { ...changeProject, mode: "update", body: "Concurrent project edit." });
      memory.personal.write({ ...changeUser, mode: "update", body: "Concurrent personal edit." });
    });
    const context = { ...maintenanceContext("promote"), ...local, targetId: "target-b",
      memoryMaintenance: { sourceOperationId: "send-input-a", authorize: approve } };
    const request = { scope: "user", sources: [shared.id, project.id, shared.id, user.id, remove.id],
      target: { ...fields, type: "user", name: "summary", body: "Consolidated preference." } };
    const merge = () => provider.callTool("memory_consolidate", request, undefined, context);
    const receipt = await merge();
    const summary = memory.personal.list().find(entry => entry.slug === "summary")!;
    expect(summary.body).toBe("Consolidated preference.");
    expect(receipt.structuredContent).toEqual({ entryId: summary.id, scope: "user", operation_id: "mcp-memory:promote",
      deletedSources: [shared.id, remove.id], retainedSources: [project.id, user.id] });
    expect(memory.read("target-b", project.id).body).toBe("Concurrent project edit.");
    expect(memory.personal.list().find(entry => entry.id === user.id)?.body).toBe("Concurrent personal edit.");
    expect(memory.personal.list().some(entry => entry.id === remove.id)).toBe(false);
    expect(memory.search("target-a", "Original")).toEqual([]);
    expect(store.makerMemoryRepositoryKey(shared.id)).toBeUndefined();
    await expect(merge()).resolves.toEqual(receipt);
    expect(approve).toHaveBeenCalledOnce();
    memory.dispose();
  }, 30_000);

  it("fences scoped destinations, rejects foreign sources and rolls back a failed cross-scope write", async () => {
    const { memory, store } = createFixture();
    const provider = new MakerMemoryBridgeProvider(memory);
    const fields = { name: "notes", title: "Notes", description: "Policy", body: "Original." };
    const privateNote = memory.personal.write({ ...fields, kind: "user" });
    const foreign = memory.write("target-b", { ...fields, kind: "project" });
    const local = memory.write("target-a", { ...fields, kind: "project" });
    const owner = { localProductScope: true, personalMemory: true, repositoryMemory: true } as const;
    const target = { ...fields, type: "project", body: "Merged policy." };
    const request = { scope: "project", target, sources: [privateNote.id, ` ${local.id} `] };
    const call = (id: string, args: Record<string, unknown>, extra: Partial<BridgeToolCallContext> = {}) =>
      provider.callTool("memory_consolidate", args, undefined, { ...maintenanceContext(id), ...owner, ...extra });
    await expect(call("no-owner", request, { personalMemory: undefined })).rejects.toThrow("private owner");
    await expect(call("wrong-project", { ...request, sources: [privateNote.id, foreign.id] })).rejects.toThrow("this workspace");
    await expect(call("conflict", request, { memoryMaintenance: { sourceOperationId: "send-input-a", authorize: async () => {
      memory.write("target-a", { ...fields, kind: "project", mode: "update", body: "Owner edited this." });
    } } })).rejects.toThrow("target changed");
    await expect(call("too-large", { ...request, target: { ...target, body: "界".repeat(3000) } })).rejects.toThrow("private storage boundary");
    expect(memory.personal.list()).toEqual([privateNote]);
    expect(memory.read("target-a", local.id).body).toBe("Owner edited this.");
    expect(memory.read("target-b", foreign.id)).toEqual(foreign);
    expect(store.getOperation("mcp-memory:too-large")).toMatchObject({ status: "failed", error: { stateMayHaveChanged: false } });
    const saved = await call("merge-project", request);
    expect(saved.structuredContent).toMatchObject({ entryId: local.id, scope: "project", deletedSources: [privateNote.id] });
    expect(memory.personal.list()).toEqual([]);
    expect(memory.read("target-a", local.id).body).toBe(target.body);
  });

  it("uses only the explicitly selected project and its current owner grant for consolidation", async () => {
    const { memory, store } = createFixture();
    const fields = { name: "notes", title: "Notes", description: "Policy", body: "Original." };
    const source = memory.write("target-b", { ...fields, kind: "project" });
    const project = memory.toolMemoryProjects().find(row => row.target.descriptor.id === "target-b")!.key;
    const provider = new MakerMemoryBridgeProvider(memory);
    const request = { project, sources: [source.id], target: { ...fields, type: "reference", name: "merged" } };
    const owner = { ...maintenanceContext("saved-project"), localProductScope: true, personalMemory: true, repositoryMemory: true,
      ownerMemoryProjects: { selectedTargetId: "target-b" } } as const;
    await expect(provider.callTool("memory_consolidate", request, undefined,
      { ...owner, ownerMemoryProjects: undefined })).rejects.toThrow("unavailable");
    await expect(provider.callTool("memory_consolidate", { ...request, scope: "user" }, undefined, owner)).rejects.toThrow("unavailable");
    const result = await provider.callTool("memory_consolidate", request, undefined, owner);
    const merged = store.findMakerMemoryEntry("target-b", "reference", "merged")!;
    expect(result.structuredContent).toMatchObject({ entryId: merged.id, scope: "project", deletedSources: [source.id] });
    expect(memory.list("target-a")).toEqual([]);
    expect(memory.list("target-b")).toEqual([merged]);
  });

  it("rejects foreign and digest sources, and rolls back the target, source and FTS on a failed commit", async () => {
    const { memory, store } = createFixture();
    const target = { type: "project", name: "merged-policy", title: "Merged policy", description: "Project policy", body: "proposedpolicy" };
    const source = memory.write("target-a", { ...target, kind: "project", name: "source", body: "originalsource" });
    const foreign = memory.write("target-b", { ...target, kind: "project" });
    memory.writeCompactionDigest({ backendId: "memory-capable", targetId: "target-a", sessionId: "session-a",
      summary: "The private digest stays in its own scope.", reason: "manual" });
    const digest = memory.list("target-a", "digest")[0]!;
    const provider = new MakerMemoryBridgeProvider(memory);
    for (const bad of [foreign.id, digest.id]) {
      await expect(provider.callTool("memory_consolidate", { sources: [source.id, bad], target }, undefined,
        maintenanceContext(`bad-${bad}`))).rejects.toThrow(/curated memory entry in this workspace/u);
    }
    await expect(provider.callTool("memory_consolidate", { sources: [source.id], target }, undefined, {
      ...maintenanceContext("rollback"),
      partnerLearningSave: { recordSaved: () => { throw new Error("The original learning owner retired."); } }
    })).rejects.toThrow(/learning owner retired/u);
    expect(memory.list("target-a", "project")).toEqual([source]);
    expect(memory.read("target-a", digest.id)).toEqual(digest);
    expect(memory.search("target-a", "originalsource")).toHaveLength(1);
    expect(memory.search("target-a", "proposedpolicy")).toHaveLength(0);
    expect(store.getOperation("mcp-memory:rollback")).toMatchObject({ status: "failed", error: { stateMayHaveChanged: false } });
  });

  it("reviews the complete curated scope through one auxiliary plan, returns advice and replays without another request", async () => {
    const { memory, store } = createFixture();
    const input = { kind: "project", name: "workspace-policy", title: "Policy", description: "Index text", body: "workspacepolicy" } as const;
    const first = memory.write("target-a", input);
    const second = memory.write("target-a", { ...input, kind: "feedback", name: "feedback", body: "redact-me" });
    memory.write("target-b", { ...input, body: "foreignmemory" });
    memory.writeCompactionDigest({ backendId: "memory-capable", targetId: "target-a", sessionId: "session-a",
      summary: "privatecompactiondigest", reason: "manual" });
    const before = memory.list("target-a");
    const { provider, run, capture } = reviewFixture(memory);
    const call = () => provider.callTool("memory_review", {}, undefined, maintenanceContext("review"));
    const review = await call();
    expect(review.structuredContent).toEqual({ suggestions: "Review the project policy.", operation_id: "mcp-memory:review" });
    expect(await call()).toEqual(review);
    expect(capture).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    const request = run.mock.calls[0]![1];
    expect(request).toMatchObject({ maxTokens: 800, stopOnUnknownOutcome: true });
    expect(request.user).toContain(first.id);
    expect(request.user).toContain(second.id);
    expect(request.user).toContain("[redacted]");
    expect(request.user).not.toMatch(/redact-me|foreignmemory|privatecompactiondigest/u);
    expect(memory.list("target-a")).toEqual(before);
    expect(store.getOperation("mcp-memory:review")).toMatchObject({ status: "completed" });
  });

  it("reviews the newest authorized memories within the escaped request budget", async () => {
    const { memory, store } = createFixture();
    const common = { title: "Project entry", description: "Memory for review", kind: "project" as const };
    const latestFirst = Array.from({ length: 10 }, (_, index) => store.putMakerMemoryEntry({ ...common,
      targetId: "target-a", slug: `review-${index}`, updatedAt: 10 - index,
      body: `Entry ${index} ${index === 0 ? "redact-me" : ""}\n${'"\\\n'.repeat(2_000)}${index === 0 ? "redact-me" : "End of entry"}`
    }));
    store.putMakerMemoryEntry({ ...common, targetId: "target-b", slug: "foreign", updatedAt: 12, body: "foreign review note" });
    memory.writeCompactionDigest({ backendId: "memory-capable", targetId: "target-a", sessionId: "session-a",
      summary: "digest review note", reason: "manual" });
    const { provider, run } = reviewFixture(memory);
    const call = () => provider.callTool("memory_review", {}, undefined, maintenanceContext("budgeted-review"));
    const result = await call();
    expect(await call()).toEqual(result);
    expect(run).toHaveBeenCalledOnce();
    const request = run.mock.calls[0]![1];
    expect(request.user.length).toBeLessThanOrEqual(48_000);
    const body = JSON.parse(request.user) as { entries: { id: string; body: string; bodyTruncated?: true }[]; omittedOlderEntries: number };
    expect(body.entries.map(({ id }) => id)).toEqual(latestFirst.slice(0, 4).map(({ id }) => id));
    expect(body.omittedOlderEntries).toBe(6);
    expect(body.entries[0]?.bodyTruncated).toBe(true);
    expect(body.entries[0]?.body.length).toBeGreaterThan(2_048);
    expect(body.entries.slice(1).map(entry => entry.body)).toEqual(latestFirst.slice(1, 4).map(entry => entry.body));
    expect(body.entries[0]?.body).toContain("[redacted]");
    expect(request.user).not.toMatch(/redact-me|foreign review note|digest review note/u);
    expect(memory.list("target-a", "project")).toHaveLength(10);
  });

  it("includes short older entries and an exact-sized preview of the first skipped memory in timestamp order", async () => {
    const { memory, store } = createFixture();
    const bodies = ["Current", "📋".repeat(1_948), '"'.repeat(7_500), '"'.repeat(7_500), '"'.repeat(7_500), "Short older note."];
    const entries = bodies.map((body, index) => store.putMakerMemoryEntry({
      targetId: "target-a", slug: "note-" + index, kind: "project", title: "Title", description: "Description",
      updatedAt: 30 - index, body
    }));
    const { provider, run } = reviewFixture(memory);
    await provider.callTool("memory_review", {}, undefined, maintenanceContext("mixed-budget"));
    const request = run.mock.calls[0]![1].user;
    const result = JSON.parse(request) as { entries: { id: string; body: string; bodyTruncated?: true }[]; omittedOlderEntries: number };
    expect(request.length).toBeLessThanOrEqual(48_000);
    expect(request.length).toBeGreaterThanOrEqual(47_997);
    expect(result.entries.map(row => row.id)).toEqual(entries.map(row => row.id));
    expect(result.omittedOlderEntries).toBe(0);
    expect(result.entries.map(row => row.bodyTruncated === true)).toEqual([false, false, false, false, true, false]);
    expect(result.entries[4]?.body).toMatch(/^"+…$/u);
    expect(result.entries[5]?.body).toBe("Short older note.");
  });

  it("replays an empty review, fences late results and records the original unknown request", async () => {
    const { memory, store } = createFixture();
    const { provider, run } = reviewFixture(memory);
    const empty = () => provider.callTool("memory_review", {}, undefined, maintenanceContext("empty"));
    const receipt = await empty();
    expect(receipt.structuredContent).toMatchObject({ suggestions: "This workspace has no curated memories to review." });
    memory.write("target-a", { kind: "project", name: "entry", title: "Entry", description: "Description", body: "Project preference." });
    expect(await empty()).toEqual(receipt);
    expect(run).not.toHaveBeenCalled();
    run.mockImplementationOnce(async (_plan, request) => {
      expect(request.stillCurrent?.()).toBe(true);
      memory.write("target-a", { kind: "project", name: "entry", title: "Entry", description: "Description", body: "Revised preference.", mode: "update" });
      expect(request.stillCurrent?.()).toBe(false);
      return { status: "ok", text: "Stale review." };
    });
    const stale = () => provider.callTool("memory_review", {}, undefined, maintenanceContext("stale"));
    await expect(stale()).rejects.toMatchObject({ publicError: { code: "EFFECT_OUTCOME_UNKNOWN", stateMayHaveChanged: true } });
    await expect(stale()).rejects.toThrow(/mcp-memory:stale/u);
    expect(run).toHaveBeenCalledOnce();
    const failed = store.getOperation("mcp-memory:stale");
    expect(failed).toMatchObject({ status: "failed", error: { code: "EFFECT_OUTCOME_UNKNOWN" } });
    expect(failed.response).toBeUndefined();
  });

  it("rejects advice computed from a changed personal memory revision", async () => {
    const { memory } = createFixture();
    const note = { kind: "user" as const, name: "preference", title: "Preference", description: "Personal choice", body: "Prefer the original setting." };
    const entry = memory.personal.write(note);
    const { provider, run } = reviewFixture(memory);
    run.mockImplementationOnce(async (_plan, request) => {
      expect(request.user).toContain(entry.id);
      expect(request.stillCurrent?.()).toBe(true);
      memory.personal.write({ ...note, mode: "update", body: "Prefer the new setting." });
      expect(request.stillCurrent?.()).toBe(false);
      return { status: "ok", text: "Stale review." };
    });
    await expect(provider.callTool("memory_review", {}, undefined, {
      ...maintenanceContext("personal-review-changed"), localProductScope: true, personalMemory: true
    })).rejects.toMatchObject({ publicError: { code: "EFFECT_OUTCOME_UNKNOWN", stateMayHaveChanged: true } });
    expect(run).toHaveBeenCalledOnce();
  });

  it("uses capability-assigned Backend roles without recognizing Backend IDs", () => {
    const { store, memory } = createFixture();
    expect(memory.writeCompactionDigest({
      backendId: "memory-capable",
      targetId: "target-a",
      sessionId: "session-a",
      reason: "auto",
      summary: "Remember the alpha release discussion."
    })).toBe(true);
    expect(memory.writeCompactionDigest({
      backendId: "another-memory",
      targetId: "target-b",
      sessionId: "session-b",
      reason: "manual",
      summary: "Remember the beta release discussion."
    })).toBe(true);

    const snapshot = memory.snapshot([
      { backendId: "memory-capable", role: "compaction_digest" },
      { backendId: "another-memory", role: "compaction_digest" },
      { backendId: "native-memory", role: "native_auto_memory" },
      { backendId: "native-memory-default-off", role: "native_auto_memory", defaultEnabled: false }
    ]);
    expect(snapshot.backendEntryCount).toEqual({
      "memory-capable": 1,
      "another-memory": 1,
      "native-memory": 0,
      "native-memory-default-off": 0
    });
    expect(snapshot.backendEnabled).toEqual({
      "memory-capable": true,
      "another-memory": true,
      "native-memory": true,
      "native-memory-default-off": false
    });
    expect(memory.reset("backend", "memory-capable")).toEqual({ removedEntries: 1, removedTargets: 1 });
    expect(store.countMakerMemoryEntries("digest", "another-memory")).toBe(1);
  });

  it("resets curated Maker Memory across Targets without deleting Backend digests", () => {
    const { store, memory } = createFixture();
    for (const targetId of ["target-a", "target-b"]) {
      memory.write(targetId, {
        kind: "project",
        name: `project-${targetId}`,
        title: `Project ${targetId}`,
        description: "Curated project context",
        body: "Keep this workspace-specific project fact."
      });
    }
    memory.writeCompactionDigest({
      backendId: "memory-capable",
      targetId: "target-a",
      sessionId: "session-a",
      reason: "auto",
      summary: "Private compaction history that Maker reset must retain."
    });

    expect(memory.reset("curated")).toEqual({ removedEntries: 2, removedTargets: 2 });
    expect(store.countMakerMemoryEntries("project")).toBe(0);
    expect(store.countMakerMemoryEntries("digest", "memory-capable")).toBe(1);
  });

  it("injects only curated workspace memory into a future-runtime prompt", () => {
    const { memory } = createFixture();
    memory.write("target-a", {
      kind: "project",
      name: "release-policy",
      title: "Release policy",
      description: "Green verification is required",
      body: "Run verification before release."
    });
    memory.writeCompactionDigest({
      backendId: "memory-capable",
      targetId: "target-a",
      sessionId: "session-a",
      reason: "auto",
      summary: "SECRET-DIGEST-MARKER from a compacted conversation."
    });

    const prompt = memory.runtimePrompt("target-a")!;
    expect(prompt).toContain("Release policy");
    expect(prompt).not.toContain("SECRET-DIGEST-MARKER");
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThan(12_000);
  });

  it("limits create hints to five recent listable titles in the written scope without changing the write receipt", async () => {
    const { memory, store, directory } = createFixture();
    const bridge = new MakerMemoryBridgeProvider(memory);
    const targetId = "target-a";
    store.upsertTarget({ ...store.getTarget(targetId).descriptor, workspaceRoot: directory });
    const context: BridgeToolCallContext = {
      sessionId: "owner", generation: 1, targetId, localProductScope: true, personalMemory: true, repositoryMemory: true,
      assertCurrent: () => {}, canListRecentMemory: () => true
    };
    const fields = { title: "Checklist", description: "Private description", body: "Private body" };
    const write = async (name: string, extra: Record<string, unknown> = {}, access = context) =>
      (await bridge.callTool("memory_write", { ...fields, type: "project", name, ...extra }, undefined, access)).structuredContent;
    const now = Date.now();
    store.putMakerMemoryEntry({ ...fields, targetId, kind: "project", slug: "old", updatedAt: now - 86_400_001 });
    store.putMakerMemoryEntry({ ...fields, targetId, kind: "digest", slug: "digest", backendId: "memory-capable" });
    store.putMakerMemoryEntry({ ...fields, targetId, kind: "reference", slug: "former-repository", repositoryKey: "sha256:" + "f".repeat(64) });
    store.putMakerMemoryEntry({ ...fields, targetId: "target-b", kind: "user", slug: "other-project" });
    memory.personal.write({ ...fields, kind: "user", name: "personal" });
    expect(await write("first")).not.toHaveProperty("savedRecently");
    const first = store.findMakerMemoryEntry(targetId, "project", "first")!;
    const previous = Array.from({ length: 7 }, (_, index) => store.putMakerMemoryEntry({
      ...fields, targetId, kind: index % 2 ? "feedback" : "reference", slug: `note-${index}`, title: `Note ${index}`,
      updatedAt: now - (index + 1) * 1_000
    }));
    const created = await write("second", { body: "界".repeat(700) });
    expect(created?.["warning"]).toBe("shard-size-exceeded");
    expect(created?.["savedRecently"]).toEqual([first, ...previous.slice(0, 4)].map(({ id, title }) => ({ id, title })));
    for (const mode of ["update", "append"]) expect(await write("second", { mode })).not.toHaveProperty("savedRecently");
    const missing = await write("without-proof", {}, { ...context, canListRecentMemory: undefined });
    expect(missing).not.toHaveProperty("savedRecently");
    const unavailable = await write("unavailable", {}, { ...context, canListRecentMemory: () => { throw new Error("No proof"); } });
    expect(unavailable).not.toHaveProperty("savedRecently");
    expect(store.findMakerMemoryEntry(targetId, "project", "unavailable")?.body).toBe(fields.body);
  });

  it("returns successful body-size warnings using the final UTF-8 append size and preserves the hard limit", async () => {
    const { memory } = createFixture();
    const bridge = new MakerMemoryBridgeProvider(memory);
    const context = { sessionId: "session-a", targetId: "target-a", generation: 0 };
    const base = { type: "project", name: "sized-entry", title: "Sized entry", description: "Size boundary" };
    const body = `${"界".repeat(682)}xx`;
    expect(Buffer.byteLength(body)).toBe(2_048);
    const exact = await bridge.callTool("memory_write", { ...base, body }, undefined, context);
    expect(exact.isError).toBe(false);
    expect(exact.structuredContent?.["warning"]).toBeUndefined();
    const appended = await bridge.callTool("memory_write", { ...base, mode: "append", body: "界" }, undefined, context);
    expect(appended.structuredContent).toMatchObject({ warning: "shard-size-exceeded", warningDetail: {
      kind: "shard-size-exceeded", sizeBytes: 2_053, softLimitBytes: 2_048, hardLimitBytes: 8_192
    } });
    const hard = "x".repeat(8_192);
    await bridge.callTool("memory_write", { ...base, mode: "update", body: hard }, undefined, context);
    await expect(bridge.callTool("memory_write", { ...base, mode: "append", body: "x" }, undefined, context)).rejects.toThrow();
    expect(memory.list("target-a")[0]?.body).toBe(hard);
  });

  it("keeps the complete curated index and reports its exact soft-limit excess without exposing digests or another Target", async () => {
    const { memory } = createFixture();
    const entries = Array.from({ length: 11 }, (_, index) => memory.write("target-a", {
      kind: "project", name: `index-${index}`, title: "标".repeat(33), description: "描".repeat(66), body: "Durable content."
    }));
    const last = memory.write("target-a", { kind: "project", name: "index-boundary", title: "T", description: "x", body: "Boundary." });
    const indexText = () => memory.runtimePrompt("target-a")!.slice(memory.runtimePrompt("target-a")!.indexOf("## Current index"));
    const extra = 4_096 - Buffer.byteLength(indexText());
    expect(extra).toBeGreaterThan(0); expect(extra).toBeLessThan(199);
    const bridge = new MakerMemoryBridgeProvider(memory);
    const context = { sessionId: "session-a", targetId: "target-a", generation: 0 };
    const input = { type: "project", name: last.slug, title: "T", body: "Boundary.", mode: "update", description: "x".repeat(extra + 1) };
    const exact = await bridge.callTool("memory_write", input, undefined, context);
    expect(Buffer.byteLength(indexText())).toBe(4_096);
    expect(exact.structuredContent?.["warning"]).toBeUndefined();
    const exceeded = await bridge.callTool("memory_write", { ...input, description: `${input.description}x` }, undefined, context);
    expect(exceeded.isError).toBe(false);
    expect(exceeded.structuredContent).toMatchObject({ warning: "index-size-exceeded", warningDetail: {
      kind: "index-size-exceeded", sizeBytes: 4_097, softLimitBytes: 4_096
    } });
    expect(exceeded.structuredContent?.["warningDetail"]).not.toHaveProperty("hardLimitBytes");
    memory.write("target-b", { kind: "project", name: "foreign", title: "FOREIGN-INDEX", description: "Other target", body: "Private." });
    memory.writeCompactionDigest({ targetId: "target-a", backendId: "memory-capable", sessionId: "digest", reason: "auto", summary: "PRIVATE-DIGEST" });
    const prompt = memory.runtimePrompt("target-a")!;
    for (const entry of [...entries, last]) expect(prompt).toContain(`(id: ${entry.id})`);
    expect(prompt.match(new RegExp("描".repeat(66), "gu"))).toHaveLength(11);
    expect(Buffer.byteLength(indexText())).toBe(4_097);
    expect(prompt).not.toContain("FOREIGN-INDEX"); expect(prompt).not.toContain("PRIVATE-DIGEST");
  });

  it("interleaves only elected providers with private owner memory results and retires a late selection", async () => {
    const { memory, store, directory } = createFixture();
    store.upsertTarget({ ...store.getTarget("target-a").descriptor, workspaceRoot: directory });
    const task = { sessionId: "session-a", runtimeGeneration: 1n };
    const local = memory.write("target-a", { kind: "project", name: "local", title: "Checklist", description: "Local", body: "Private" });
    const personal = memory.personal.write({ kind: "user", name: "personal", title: "Checklist", description: "Personal", body: "Private" });
    const entry = { id: "external", title: "Remote", content: "Extra material", type: "project" };
    const search = vi.fn(async () => [entry, { ...entry, id: "other", type: "feedback" }]);
    const source = { name: "Notes", extensionId: "notes", installationId: "original", assertCurrent: vi.fn(), search };
    const providers = new ExtensionMemorySearch(store, (id, generation) => id === task.sessionId && generation === 1n ? "target-a" : undefined,
      () => [source], text => text.replace("confidential", "hidden"));
    const bridge = new MakerMemoryBridgeProvider(memory, { auxiliary: vi.fn(), redact: value => value,
      searchProviders: (...args) => providers.search(...args) });
    const context: BridgeToolCallContext = { sessionId: task.sessionId, targetId: "target-a", generation: 1, localProductScope: true,
      personalMemory: true, repositoryMemory: true, assertCurrent: vi.fn(), memorySearchOwner: () => "owner" };
    const run = async (args = {}, owner = context) =>
      (await bridge.callTool("memory_search", { query: "Checklist", ...args }, undefined, owner)).structuredContent;
    expect(await run()).toMatchObject({ count: 2 });
    const enable = create(contract.SetMemorySearchProviderRequestSchema, { ...task, extensionId: source.extensionId,
      installationId: source.installationId, enabled: true });
    expect(providers.get(task).providers[0]?.enabled).toBe(false);
    expect(() => providers.set({ ...enable, runtimeGeneration: 2n })).toThrow("changed");
    const saved = providers.set(enable);
    expect(saved.providers[0]?.enabled).toBe(true);
    expect(() => providers.set(enable)).toThrow("changed");
    for (const args of [{ scope: "user" }, { scope: "project" }, { type: "digest" }, { query: "confidential" }]) await run(args);
    await run({}, { ...context, memorySearchOwner: () => undefined });
    expect(search).not.toHaveBeenCalled();
    expect(await run({ limit: 3 })).toMatchObject({ count: 3, hits: [{ id: local.id },
      { ...entry, sourcePlugin: { id: "notes", name: "Notes" } }, { id: personal.id }] });
    expect(search).toHaveBeenCalledWith({ sessionId: task.sessionId, query: "Checklist", limit: 3 }, expect.any(AbortSignal), expect.any(Function));
    expect(await run({ type: "project" })).toMatchObject({ count: 2, hits: [{ id: local.id }, { id: entry.id }] });
    search.mockRejectedValueOnce(new Error("plugin unavailable"));
    expect(await run()).toMatchObject({ count: 2 });
    search.mockResolvedValueOnce([entry, entry]).mockResolvedValueOnce([{ ...entry, content: "confidential" }]);
    expect(await run()).toMatchObject({ count: 2 });
    expect(await run()).toMatchObject({ count: 2 });
    search.mockImplementationOnce(async () => {
      providers.set({ ...enable, enabled: false, expectedRevision: saved.revision });
      return [entry];
    });
    expect(await run()).toMatchObject({ count: 2, hits: [{ id: local.id }, { id: personal.id }] });
    expect(providers.get(task).providers[0]?.enabled).toBe(false);
    providers.set({ ...enable, expectedRevision: providers.get(task).revision });
    source.installationId = "replacement";
    expect(providers.get(task).providers[0]?.enabled).toBe(false);
    expect(await run()).toMatchObject({ count: 2 });
  });

  it("shares the provider search budget across installations without splitting a code point", async () => {
    const { store } = createFixture();
    const task = { sessionId: "session-a", runtimeGeneration: 1n };
    const sources = ["x".repeat(32_766), "y🌍"].map((content, index) => ({
      name: "Notes", extensionId: String(index), installationId: "plugin-" + index, assertCurrent: vi.fn(),
      search: async () => [{ id: "same", title: "Title", content }]
    }));
    const providers = new ExtensionMemorySearch(store, () => "target-a", () => sources, text => text);
    for (const source of sources) providers.set(create(contract.SetMemorySearchProviderRequestSchema, {
      ...task, extensionId: source.extensionId, installationId: source.installationId, enabled: true,
      expectedRevision: providers.get(task).revision
    }));
    const results = await providers.search({ sessionId: task.sessionId, query: "Title", limit: 10 }, 1, undefined, vi.fn());
    expect(results).toMatchObject({ truncated: true, hits: [{ sourcePlugin: { id: "0" } },
      { sourcePlugin: { id: "1" }, truncated: true, content: "y" }] });
  });

  it("ranks personal and project memory on one scale before applying the tool limit", async () => {
    const { memory } = createFixture();
    const bridge = new MakerMemoryBridgeProvider(memory);
    const context: BridgeToolCallContext = {
      sessionId: "session-a", targetId: "target-a", generation: 1, localProductScope: true, personalMemory: true
    };
    const search = async (input: Record<string, unknown>, owner = true) => (await bridge.callTool("memory_search", input,
      undefined, owner ? context : { sessionId: "session-a", targetId: "target-a", generation: 1 })).structuredContent;
    const fields = { kind: "reference" as const, name: "release", title: "Release checklist", description: "Shipping", body: "Checklist" };
    const project = memory.write("target-a", fields);
    memory.write("target-b", fields);
    const personal = memory.personal.write({ ...fields, kind: "user", title: "Preference", body: "Release checklist" });
    const partial = memory.personal.write({ ...fields, name: "partial", title: "Scheduling", body: "Release timing" });
    const query = "release checklist";
    expect(await search({ query, limit: 1 })).toMatchObject({ count: 1, hits: [{ id: project.id, scope: "project" }] });
    expect(await search({ query })).toMatchObject({ count: 2, hits: [
      { id: project.id, scope: "project", snippet: "<mark>Release checklist</mark>" },
      { id: personal.id, scope: "user", score: expect.any(Number), snippet: "<mark>Release checklist</mark>" }
    ] });
    expect(await search({ query: "timing release", limit: 1 })).toMatchObject({ hits: [{ id: partial.id }] });
    expect(await search({ query, type: "reference" })).toMatchObject({ hits: [
      { id: project.id, scope: "project" }, { id: partial.id, scope: "user", snippet: "<mark>Release</mark> timing" }
    ] });
    expect(await search({ query, scope: "user", type: "reference" })).toMatchObject({ hits: [{ id: partial.id }] });
    expect(await search({ query, scope: "project" })).toMatchObject({ hits: [{ id: project.id }] });
    expect(await search({ query }, false)).toMatchObject({ hits: [{ id: project.id }] });
    await expect(search({ query, scope: "user" }, false)).rejects.toThrow("unavailable");
    for (const scope of ["user", "project"]) {
      for (const invalid of ["   ", "a\0b"]) await expect(search({ query: invalid, scope })).rejects.toThrow("query");
    }
  });

  it("filters weak keyword matches per scope and keeps partial results when none reach half the terms", async () => {
    const { memory } = createFixture();
    const bridge = new MakerMemoryBridgeProvider(memory);
    const search = async (query: string) => (await bridge.callTool("memory_search", { query },
      undefined, { sessionId: "session-a", targetId: "target-a", generation: 1 })).structuredContent;
    const fields = { kind: "project" as const, description: "Testing", title: "Work", body: "cobalt" };
    const weak = memory.write("target-a", { ...fields, name: "weak" });
    const strong = memory.write("target-a", { ...fields, name: "strong", title: "Cobalt" });
    expect(await search("cobalt missing")).toMatchObject({ count: 1, hits: [{ id: strong.id }] });
    expect(await search("cobalt missing absent")).toMatchObject({ count: 2, hits: [{ id: strong.id }, { id: weak.id }] });
    const mixed = memory.write("target-a", { ...fields, name: "mixed", body: "Cobalt <mark>raw</mark> " + "例".repeat(300) + "边界!" });
    expect(await search("cobalt missing 边界")).toMatchObject({ count: 1, hits: [{ id: mixed.id,
      snippet: expect.stringMatching(/^<mark>Cobalt<\/mark> &lt;mark&gt;raw&lt;\/mark&gt;.*….*<mark>边界<\/mark>!$/u) }] });
    expect(await search("missing absent blue green red black yellow white cobalt")).toEqual({ count: 0, hits: [] });
    const literal = memory.write("target-a", { ...fields, name: "literal", body: "a[b] $& + ?." });
    expect(await search("a[b] $& + ?")).toMatchObject({ hits: [{ id: literal.id, snippet: "<mark>a[b] $&amp; + ?</mark>." }] });
  });

  it("validates memory_search page sizes and filters digests before taking a full page", async () => {
    const { memory } = createFixture();
    const bridge = new MakerMemoryBridgeProvider(memory);
    const context = { sessionId: "session-a", targetId: "target-a", generation: 1 };
    const search = async (input: Record<string, unknown>) => (await bridge.callTool("memory_search",
      { query: "compassneedle", ...input }, undefined, context)).structuredContent;
    expect(bridge.tools.find(tool => tool.name === "memory_search")?.inputSchema).toMatchObject({
      properties: { limit: { type: "integer", minimum: 1, maximum: 50, default: 10 } }
    });
    for (const limit of [0, -1, 1.5, 51, "10", null]) await expect(search({ limit })).rejects.toThrow("limit");
    for (let i = 0; i < 51; i++) memory.write("target-a", {
      kind: "project", name: `item-${i}`, title: "Compassneedle", description: "A curated note", body: "Useful."
    });
    for (const targetId of ["target-a", "target-b"]) memory.writeCompactionDigest({
      targetId, backendId: "memory-capable", sessionId: "session-a", reason: "auto", summary: "Compassneedle."
    });
    expect(await search({})).toMatchObject({ count: 10 });
    const page = await search({ limit: 50 });
    expect(page?.["hits"]).toHaveLength(50);
    expect(JSON.stringify(page)).not.toMatch(/digest|"body"/u);
    expect(await search({ type: "digest" })).toMatchObject({ count: 1, hits: [{ kind: "digest", targetId: "target-a" }] });
  });

  it("ranks short-term-only matches alongside FTS candidates and shows the matching excerpt", async () => {
    const { memory } = createFixture();
    const fields = { kind: "project" as const, title: "Needle", description: "Matched", body: "A distinct body" };
    for (let i = 0; i < 4; i++) memory.write("target-a", { ...fields, name: `ranked-${i}` });
    const short = memory.write("target-a", { ...fields, name: "short", title: "Short", body: "例".repeat(200) + "边界说明" });
    const bridge = new MakerMemoryBridgeProvider(memory);
    const search = async (limit: number) => (await bridge.callTool("memory_search", { query: "needle 边界", limit },
      undefined, { sessionId: "session-a", targetId: "target-a", generation: 1 })).structuredContent;
    expect(await search(2)).toMatchObject({ count: 2, hits: [{ title: "Needle" }, { title: "Needle" }] });
    expect(await search(5)).toMatchObject({ count: 5, hits: expect.arrayContaining([
      expect.objectContaining({ id: short.id, snippet: expect.stringContaining("<mark>边界</mark>说明") })
    ]) });
  });

  it("returns short native-script search hits through the original scoped memory tool", async () => {
    const { memory } = createFixture();
    const input = { kind: "project" as const, name: "boundary", title: "Boundary", description: "Searchable", body: "边界索引配置说明" };
    const entry = memory.write("target-a", input); memory.write("target-b", input);
    const result = await new MakerMemoryBridgeProvider(memory).callTool("memory_search", { query: "边界", type: "project" }, undefined,
      { sessionId: "session-a", targetId: "target-a", generation: 0 });
    expect(result.structuredContent?.["hits"]).toEqual([expect.objectContaining({ id: entry.id, targetId: "target-a" })]);
  });

  it("keeps a full phrase ahead of a full candidate page of scattered terms", { timeout: 20_000 }, async () => {
    const { memory, store } = createFixture();
    const base = { kind: "project" as const, title: "Field guide", description: "Testing" };
    const exact = memory.write("target-a", { ...base, name: "exact", body: "long ".repeat(1_000) + "cobalt compass" });
    store.transaction(() => {
      for (let i = 0; i < 510; i++) memory.write("target-a", { ...base, name: "scattered-" + i, body: "cobalt and compass" });
    });
    const result = await new MakerMemoryBridgeProvider(memory).callTool("memory_search", { query: "cobalt compass" }, undefined,
      { sessionId: "session-a", targetId: "target-a", generation: 1 });
    expect(result.structuredContent).toMatchObject({ count: 1, hits: [
      { id: exact.id, snippet: expect.stringContaining("<mark>cobalt compass</mark>") }
    ] });
  });

  it("pages every workspace memory entry past the thousand-entry boundary", { timeout: 20_000 }, async () => {
    const { memory } = createFixture();
    for (let index = 0; index < 1_001; index += 1) {
      memory.write("target-a", {
        kind: "project",
        name: `paged-${index}`,
        title: `Paged ${index}`,
        description: `Durable entry ${index}`,
        body: `Workspace fact ${index}.`
      });
    }

    expect(memory.list("target-a")).toHaveLength(1_001);
    const result = await new MakerMemoryBridgeProvider(memory).callTool("memory_list", {}, undefined, {
      sessionId: "session-a",
      targetId: "target-a",
      generation: 0
    });
    expect((result.structuredContent?.["entries"] as readonly unknown[])).toHaveLength(1_001);
  });

  it("matches a memory query term after the former sixteen-token window", () => {
    const { memory } = createFixture();
    memory.write("target-a", {
      kind: "reference",
      name: "later-token",
      title: "Later token",
      description: "Searchable reference",
      body: "lateronlyterm"
    });
    const ignoredTerms = Array.from({ length: 16 }, (_, index) => `absent${index + 1}`);
    expect(memory.search("target-a", [...ignoredTerms, "lateronlyterm"].join(" ")))
      .toEqual([expect.objectContaining({ title: "Later token" })]);
  });

  it("persists toggles before refreshing future generations and preserves active semantics", async () => {
    const refreshed = vi.fn(async () => undefined);
    const { memory } = createFixture(refreshed);

    await memory.update({ backendId: "memory-capable", backendEnabled: false });
    expect(memory.enabledForBackend("memory-capable")).toBe(false);
    expect(memory.enabledForBackend("another-memory")).toBe(true);
    expect(memory.nativeEnabledForBackend("native-memory")).toBe(false);
    expect(memory.nativeEnabledForBackend("codex-memory")).toBe(false);
    await memory.update({ makerEnabled: false });
    expect(memory.available).toBe(false);
    expect(memory.enabledForBackend("another-memory")).toBe(false);
    expect(memory.nativeEnabledForBackend("native-memory")).toBe(true);
    expect(memory.nativeEnabledForBackend("codex-memory")).toBe(true);
    await memory.update({ backendId: "codex-memory", backendEnabled: false });
    expect(memory.nativeEnabledForBackend("codex-memory")).toBe(false);
    await memory.update({ backendId: "native-memory", backendEnabled: false });
    expect(memory.nativeEnabledForBackend("native-memory")).toBe(false);
    expect(refreshed).toHaveBeenCalledTimes(4);
  });

  it("distinguishes a legacy effective Maker default from an explicit default across Backend edits", async () => {
    const { memory, store } = createFixture();
    const legacy = (makerEnabled: boolean) => store.setSetting("service", "orchestrator", MAKER_MEMORY_SETTING_KEY,
      { format: 1, makerEnabled, backendEnabled: { "memory-capable": false } });
    legacy(true);
    expect(memory.settings().makerCustomized).toBeUndefined();
    await memory.update({ backendId: "another-memory", backendEnabled: true });
    expect(memory.settings().makerCustomized).toBeUndefined();
    legacy(false);
    expect(memory.settings()).toMatchObject({ makerEnabled: false, makerCustomized: true });
    await memory.update({ makerEnabled: true });
    await memory.update({ backendId: "another-memory", backendEnabled: false });
    expect(memory.settings()).toMatchObject({ makerEnabled: true, makerCustomized: true });
    await memory.restoreDefaults();
    expect(memory.settings().makerCustomized).toBeUndefined();
  });

  it("only suppresses a delivered memory body for the original reader, binding and content", async () => {
    const { memory } = createFixture();
    const provider = new MakerMemoryBridgeProvider(memory);
    expect(provider.tools.find(tool => tool.name === "memory_read")?.inputSchema).toMatchObject({
      properties: { force: { type: "boolean" } }
    });
    const fields = { kind: "project" as const, name: "checklist", title: "Checklist", description: "Release", body: "First body." };
    const entry = memory.write("target-a", fields);
    let reader: string | undefined = "paired-a", sequence = 0;
    const read = async (options: { generation?: number; omitted?: boolean; sessionId?: string; force?: unknown } = {}) => {
      let accept: ((output: unknown) => void) | undefined;
      const result = await provider.callTool("memory_read", { entry_id: entry.id, force: options.force }, undefined, {
        targetId: "target-a", generation: options.generation ?? 1, sessionId: options.sessionId ?? "session-a",
        requestIdentity: String(++sequence), localProductScope: true,
        memoryReadReceipt: { reader: () => reader, onInline: callback => { accept = callback; } }
      });
      accept?.(options.omitted ? { entry: { id: entry.id, scope: "project" } } : result.structuredContent);
      return result.structuredContent;
    };
    const full = { entry: { body: fields.body } };
    await expect(read({ force: "true" })).rejects.toThrow("force");
    expect(await read({ omitted: true })).toMatchObject(full);
    expect(await read()).toMatchObject(full);
    expect(await read({ force: false })).toMatchObject({ unchanged: true });
    expect(await read({ generation: 2 })).toMatchObject(full);
    expect(await read({ sessionId: "session-b" })).toMatchObject(full);
    reader = "paired-b";
    expect(await read()).toMatchObject(full);
    expect(await read()).toMatchObject({ unchanged: true });
    reader = undefined;
    expect(await read()).toMatchObject(full);
    expect(await read()).toMatchObject(full);
    reader = "paired-a";
    memory.write("target-a", { ...fields, mode: "update", body: "Revised." });
    expect(await read()).toMatchObject({ entry: { body: "Revised." } });
    expect(await read()).toMatchObject({ unchanged: true });
    memory.delete("target-a", entry.id);
    await expect(read()).rejects.toThrow();
  });

  it("scopes bridge reads to the authenticated product Target", async () => {
    const { memory } = createFixture();
    const entry = memory.write("target-b", {
      kind: "user",
      name: "preference",
      title: "Private preference",
      description: "Only target B may read this",
      body: "Prefer target-B-specific behavior."
    });
    const provider = new MakerMemoryBridgeProvider(memory);

    await expect(provider.callTool("memory_read", { entry_id: entry.id }, undefined, {
      sessionId: "session-a",
      targetId: "target-a",
      generation: 0
    })).rejects.toThrow(/outside this workspace scope/u);
    await expect(provider.callTool("memory_read", { entry_id: entry.id }, undefined, {
      sessionId: "session-b",
      targetId: "target-b",
      generation: 0
    })).resolves.toMatchObject({ isError: false });
  });

  it("persists a digest from a previously enabled runtime while honoring a current Maker revocation", async () => {
    const { memory } = createFixture();
    const input = { backendId: "memory-capable", targetId: "target-a", sessionId: "session-a", reason: "manual", summary: "The original runtime produced this digest." };
    expect(memory.enabledForBackend(input.backendId)).toBe(true);
    await memory.update({ backendId: input.backendId, backendEnabled: false });
    expect(memory.enabledForBackend(input.backendId)).toBe(false);
    expect(memory.writeCompactionDigest(input)).toBe(true);
    expect(memory.search(input.targetId, "produced", "digest")).toHaveLength(1);

    await memory.update({ makerEnabled: false });
    expect(memory.writeCompactionDigest(input)).toBe(false);
  });

  it("rejects credential-shaped curated memory without storing or echoing it", () => {
    const { store, memory } = createFixture();
    expect(() => memory.write("target-a", {
      kind: "reference",
      name: "credential",
      title: "Provider credential",
      description: "Must never enter durable memory",
      body: "sk-abcdefghijklmnopqrstuvwxyz012345"
    })).toThrow(/credential-like content/u);
    expect(store.countMakerMemoryEntries()).toBe(0);
  });
});

function maintenanceContext(id: string): BridgeToolCallContext {
  return {
    sessionId: "session-a", targetId: "target-a", generation: 1, memoryMaintenance: { sourceOperationId: "send-input-a" },
    inputQueueItem: { id: "queue-a", runId: "run-a", attemptId: "attempt-a" },
    requestIdentity: id, requestBodyHash: `body-${id}`, assertCurrent: () => {}
  };
}

function reviewFixture(memory: MakerMemoryController) {
  const plan = { models: [], revision: 0n, runtimeRevision: "fixture-route" };
  const capture = vi.fn(() => plan);
  const run = vi.fn<AuxiliaryTextRouting["run"]>(async (_plan, input) => ({
    status: "ok", text: input.validate("  Review the project policy. ")!
  }));
  const provider = new MakerMemoryBridgeProvider(memory, {
    auxiliary: () => ({ capture, run, isCurrent: value => value === plan }),
    redact: text => text.replaceAll("redact-me", "[redacted]")
  });
  return { provider, run, capture };
}

function createFixture(onSettingsChanged?: () => Promise<void>) {
  const directory = mkdtempSync(path.join(tmpdir(), "joko-orchestrator-memory-"));
  const store = new OperationalStore(path.join(directory, "orchestrator.db"));
  for (const id of ["workspace-adapter", "memory-capable", "another-memory", "native-memory"]) {
    store.upsertBackend({
      id,
      displayName: id,
      version: "test",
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
  }
  for (const id of ["target-a", "target-b"]) {
    store.upsertTarget({
      id,
      backendId: "workspace-adapter",
      displayName: id,
      workspaceRoot: `D:/${id}`,
      managed: false,
      trusted: true
    });
  }
  cleanups.push(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, directory, memory: new MakerMemoryController({ store, onSettingsChanged }) };
}
