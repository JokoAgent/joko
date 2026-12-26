import { createHash } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { mkdtemp } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  WorkspaceChangeSetService,
  type HistoryRewindScope,
  type RewindPreviewRecord,
  type WorkspaceBaseline,
  type WorkspaceChangeSetRecord,
  type WorkspaceSnapshotRepository
} from "./workspace-change-set.js";

class MemoryRepository implements WorkspaceSnapshotRepository {
  readonly baselines = new Map<string, WorkspaceBaseline>();
  readonly changes = new Map<string, WorkspaceChangeSetRecord>();
  readonly previews = new Map<string, RewindPreviewRecord>();
  readonly consumed = new Set<string>();
  onConsume: (() => Promise<void>) | undefined;
  historyCommitState?: WorkspaceSnapshotRepository["historyCommitState"];
  recordHistoryCompensation?: WorkspaceSnapshotRepository["recordHistoryCompensation"];
  async putBaseline(value: WorkspaceBaseline): Promise<void> { this.baselines.set(value.id, value); }
  async getBaseline(id: string): Promise<WorkspaceBaseline | undefined> { return this.baselines.get(id); }
  async listBaselines(): Promise<readonly WorkspaceBaseline[]> { return [...this.baselines.values()]; }
  async putChangeSet(value: WorkspaceChangeSetRecord): Promise<void> { this.changes.set(value.id, value); }
  async getChangeSet(id: string): Promise<WorkspaceChangeSetRecord | undefined> { return this.changes.get(id); }
  async listChangeSets(): Promise<readonly WorkspaceChangeSetRecord[]> { return [...this.changes.values()]; }
  async putRewindPreview(value: RewindPreviewRecord): Promise<void> { this.previews.set(value.id, value); }
  async getRewindPreview(id: string): Promise<RewindPreviewRecord | undefined> { return this.previews.get(id); }
  async consumeRewindPreview(id: string, now: number): Promise<boolean> {
    const value = this.previews.get(id);
    if (value === undefined || value.expiresAt <= now || this.consumed.has(id)) return false;
    this.consumed.add(id);
    await this.onConsume?.();
    return true;
  }
}

function rewindJournalPath(snapshotDirectory: string, previewId: string): string {
  const name = createHash("sha256").update(previewId).digest("hex");
  return join(snapshotDirectory, "rewind-journals", `${name}.json`);
}

describe("WorkspaceChangeSetService", () => {
  async function historyFixture() {
    const root = await mkdtemp(join(tmpdir(), "joko-rewind-history-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-rewind-journal-"));
    const repository = new MemoryRepository();
    const options = { snapshotDirectory: snapshots, repository };
    const service = new WorkspaceChangeSetService(options);
    await service.initialize();
    const file = (name: string) => join(root, name);
    await writeFile(file("a"), "before");
    await writeFile(file("b"), "deleted");
    const first = await service.captureBaseline("ws", root);
    await writeFile(file("a"), "middle");
    await rm(file("b"));
    await writeFile(file("ephemeral"), "temporary");
    const initial = await service.captureChangeSet(first.id, "task", "first");
    const last = await service.captureBaseline("ws", root);
    await writeFile(file("a"), "after");
    await writeFile(file("c"), "created");
    await rm(file("ephemeral"));
    const final = await service.captureChangeSet(last.id, "task", "last");
    await writeFile(file("unrelated"), "user edit");
    const scope: HistoryRewindScope = { sessionId: "task", workspaceRoot: first.workspaceRoot, workspaceId: "ws",
      fence: "original-fence", runs: [initial, final].map(row => ({ runId: row.runId, changeSetId: row.id, baselineId: row.baselineId })) };
    const { preview, changeSet } = (await service.previewHistoryRewind(scope))!;
    const read = async () => Object.fromEntries(await Promise.all((await readdir(root)).map(async name => [name, await readFile(file(name), "utf8")])));
    return { scope, preview, changeSet, service, repository, options, file, read, snapshots, initial, final,
      dispose: () => Promise.all([root, snapshots].map(path => rm(path, { recursive: true, force: true }))) };
  }

  it("binds a single-use history preview to every original run and commits their net file changes together", async () => {
    const f = await historyFixture();
    const { preview, service, scope } = f;
    try {
      expect(preview.safe).toBe(true);
      expect(f.changeSet.changes.map(row => [row.path, row.kind])).toEqual([["a", "updated"], ["b", "deleted"], ["c", "created"]]);
      await expect(service.applyRewind(preview.id)).rejects.toThrow("combined history");
      await expect(service.consumeDialogueOnlyRewind(preview.id)).rejects.toThrow("combined history");
      const commit = vi.fn(() => "committed");
      for (const other of [{ ...scope, fence: "replaced" }, { ...scope, runs: scope.runs.slice(0, 1) }]) {
        await expect(service.commitHistoryRewind(preview.id, "wrong", other, () => {}, commit)).rejects.toThrow("stale");
      }
      const filesOnly = await service.previewRewind(f.final.id);
      await expect(service.commitHistoryRewind(filesOnly.id, "wrong", scope, () => {}, commit)).rejects.toThrow("stale");
      expect(commit).not.toHaveBeenCalled();
      await expect(service.commitHistoryRewind(preview.id, "operation", scope, () => {}, commit)).resolves.toBe("committed");
      expect(await f.read()).toEqual({ a: "before", b: "deleted", unrelated: "user edit" });
      await expect(service.commitHistoryRewind(preview.id, "another", scope, () => {}, commit)).rejects.toThrow();
      await expect(service.applyRewind(preview.id)).rejects.toThrow("combined history");
      expect(commit).toHaveBeenCalledOnce();
    } finally { await f.dispose(); }
  });

  it.each(["success", "revoked", "rejected"] as const)("keeps staged history under the original seal through native navigation (%s)", async mode => {
    const f = await historyFixture();
    try {
      const original = await f.read();
      const restored = { a: "before", b: "deleted", unrelated: "user edit" };
      let permitted = true, staged: unknown;
      const commit = vi.fn(() => "committed");
      const dispatch = vi.fn(async () => {
        staged = await f.read();
        if (mode === "rejected") throw new Error("Native navigation rejected");
        if (mode === "revoked") permitted = false;
      });
      const execution = f.service.commitHistoryRewind(f.preview.id, "native", f.scope, () => {
        if (!permitted) throw new Error("Original device revoked");
      }, commit, dispatch);
      if (mode === "success") await expect(execution).resolves.toBe("committed");
      else await expect(execution).rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
      expect(dispatch).toHaveBeenCalledOnce();
      expect(staged).toMatchObject(restored);
      expect(staged).not.toHaveProperty("c");
      expect(Object.entries(staged as Record<string, string>).filter(([path]) => path.endsWith(".bak")).map(([, text]) => text).sort())
        .toEqual(["after", "created"]);
      expect(commit).toHaveBeenCalledTimes(mode === "success" ? 1 : 0);
      expect(await f.read()).toEqual(mode === "success" ? restored : original);
    } finally { await f.dispose(); }
  });

  it.each(["transaction", "permission", "missing blob"] as const)("compensates a combined rewind after a late %s failure", async failure => {
    const f = await historyFixture();
    try {
      if (failure === "missing blob") await rm(f.changeSet.changes[1]!.before!.blobPath);
      let checked = 0;
      const commit = vi.fn(() => { throw new Error("Store admission changed"); });
      await expect(f.service.commitHistoryRewind(f.preview.id, "operation", f.scope, () => {
        if (failure === "permission" && ++checked === 7) throw new Error("revoked");
      }, commit)).rejects.toMatchObject({ publicError: { stateMayHaveChanged: false } });
      expect(commit).toHaveBeenCalledTimes(failure === "transaction" ? 1 : 0);
      expect(await f.read()).toEqual({ a: "after", c: "created", unrelated: "user edit" });
      await new WorkspaceChangeSetService(f.options).initialize();
      await expect(f.service.applyRewind(f.preview.id)).rejects.toThrow();
      expect(await f.read()).toEqual({ a: "after", c: "created", unrelated: "user edit" });
    } finally { await f.dispose(); }
  });

  it.each(["committed", "uncommitted", "unknown"] as const)("recovers interrupted file staging only against the original %s history receipt", async state => {
    const f = await historyFixture();
    try {
      const { preview, service, repository, scope } = f;
      const recovered = repository.recordHistoryCompensation = vi.fn();
      const receipt = repository.historyCommitState = vi.fn((operationId, previewId) =>
        operationId === "original" && previewId === preview.id && state !== "unknown" ? state : undefined);
      // Interrupt immediately after the synchronous Store decision, leaving
      // the persisted entries and their real original inodes for startup.
      const interrupted = service as unknown as { finishHistoryJournal(): Promise<boolean> };
      vi.spyOn(interrupted, "finishHistoryJournal").mockRejectedValue(new Error("Service stopped"));
      const operation = service.commitHistoryRewind(preview.id, "original", scope, () => {}, () => {
        if (state !== "committed") throw new Error("Store transaction interrupted");
        return "committed";
      });
      if (state === "committed") await expect(operation).resolves.toBe("committed");
      else await expect(operation).rejects.toThrow("Service stopped");
      expect(await readFile(f.file("a"), "utf8")).toBe("before");
      expect(Object.keys(await f.read()).some(name => name.endsWith(".bak"))).toBe(true);
      receipt.mockClear();
      await new WorkspaceChangeSetService(f.options).initialize();
      expect(receipt).toHaveBeenCalledExactlyOnceWith("original", preview.id);
      const status = JSON.parse(await readFile(rewindJournalPath(f.snapshots, preview.id), "utf8")).status;
      if (state === "committed") {
        expect(status).toBe("succeeded");
        expect(await f.read()).toEqual({ a: "before", b: "deleted", unrelated: "user edit" });
      } else if (state === "uncommitted") {
        expect(status).toBe("compensated");
        expect(recovered).toHaveBeenCalledExactlyOnceWith("original", preview.id);
        expect(await f.read()).toEqual({ a: "after", c: "created", unrelated: "user edit" });
      } else {
        expect(status).toBe("outcome_unknown");
        expect(Object.keys(await f.read()).some(name => name.endsWith(".bak"))).toBe(true);
        expect(await readFile(f.file("a"), "utf8")).toBe("before");
      }
      if (state !== "uncommitted") expect(recovered).not.toHaveBeenCalled();
      const after = await f.read();
      const restarted = new WorkspaceChangeSetService(f.options);
      await restarted.initialize();
      await expect(restarted.applyRewind(preview.id)).rejects.toThrow();
      expect(await f.read()).toEqual(after);
    } finally { await f.dispose(); }
  });

  it.each(["edit", "same bytes"] as const)("keeps a later editor's %s and compensates independent history paths", async replacement => {
    const f = await historyFixture();
    try {
      await expect(f.service.commitHistoryRewind(f.preview.id, "original", f.scope, () => {}, () => {
        if (replacement === "same bytes") renameSync(f.file("a"), f.file("other"));
        writeFileSync(f.file("a"), replacement === "edit" ? "manual" : "before");
        throw new Error("Store transaction interrupted");
      })).rejects.toMatchObject({ publicError: { stateMayHaveChanged: true } });
      const files = await f.read();
      expect(files).toMatchObject({ a: replacement === "edit" ? "manual" : "before", c: "created", unrelated: "user edit" });
      expect(files.b).toBeUndefined();
      expect(Object.entries(files).filter(([name]) => name.endsWith(".bak")).map(([, bytes]) => bytes)).toEqual(["after"]);
      expect(Object.keys(files).some(name => name.endsWith(".tmp"))).toBe(false);
      await new WorkspaceChangeSetService(f.options).initialize();
      expect(await f.read()).toEqual(files);
    } finally { await f.dispose(); }
  });

  it("rejects a replaced restore blob and an expired confirmation before adopting a replacement", async () => {
    const f = await historyFixture();
    try {
      const [row, other] = f.initial.changes;
      const commit = vi.fn();
      f.repository.changes.set(f.initial.id, { ...f.initial, changes: [
        { ...row!, before: { ...other!.before!, path: row!.path } }, ...f.initial.changes.slice(1)
      ] });
      await expect(f.service.commitHistoryRewind(f.preview.id, "one", f.scope, () => {}, commit)).rejects.toMatchObject({
        publicError: { code: "HISTORY_REWIND_STALE", stateMayHaveChanged: false }
      });
      f.repository.changes.set(f.initial.id, f.initial);
      f.repository.previews.set(f.preview.id, { ...f.preview, expiresAt: 0 });
      await expect(f.service.checkHistoryRewind(f.preview.id, f.scope)).rejects.toThrow("stale");
      await expect(f.service.commitHistoryRewind(f.preview.id, "two", f.scope, () => {}, commit)).rejects.toThrow("stale");
      expect(f.repository.consumed.size).toBe(0);
      expect(commit).not.toHaveBeenCalled();
      expect(await f.read()).toEqual({ a: "after", c: "created", unrelated: "user edit" });
    } finally { await f.dispose(); }
  });

  it.each([false, true])("rolls back only directories created by the history rewind, preserving external files (%s)", async edited => {
    const f = await historyFixture();
    try {
      const dir = f.file("nested");
      await mkdir(join(dir, "deep"), { recursive: true });
      await writeFile(join(dir, "deep", "first"), "original");
      await writeFile(join(dir, "deep", "second"), "original");
      const baseline = await f.service.captureBaseline("ws", f.scope.workspaceRoot);
      await rm(dir, { recursive: true });
      const deleted = await f.service.captureChangeSet(baseline.id, "task", "removed");
      const scope = { ...f.scope, runs: [{ runId: "removed", changeSetId: deleted.id, baselineId: baseline.id }] };
      const { preview } = (await f.service.previewHistoryRewind(scope))!;
      const commit = vi.fn(() => {
        if (edited) writeFileSync(join(dir, "external"), "manual");
        throw new Error("transaction");
      });
      await expect(f.service.commitHistoryRewind(preview.id, "operation", scope, () => {}, commit)).rejects.toMatchObject({
        publicError: { stateMayHaveChanged: false }
      });
      expect(commit).toHaveBeenCalledOnce();
      if (edited) {
        expect(await readdir(dir)).toEqual(["external"]);
        expect(await readFile(join(dir, "external"), "utf8")).toBe("manual");
      } else await expect(readdir(dir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await f.dispose(); }
  });

  it("refuses a history gap, a missing run and a same-byte replacement after confirmation", async () => {
    const f = await historyFixture();
    try {
      const row = f.final.changes[0]!;
      f.repository.changes.set(f.final.id, { ...f.final, changes: [{ ...row, before: f.initial.changes[1]!.before }] });
      await expect(f.service.previewHistoryRewind(f.scope)).rejects.toThrow("between");
      f.repository.changes.delete(f.final.id);
      await expect(f.service.previewHistoryRewind(f.scope)).rejects.toThrow("complete");
      f.repository.changes.set(f.final.id, f.final);
      await rename(f.file("a"), f.file("other"));
      await writeFile(f.file("a"), "after");
      const commit = vi.fn();
      await expect(f.service.commitHistoryRewind(f.preview.id, "operation", f.scope, () => {}, commit)).rejects.toThrow("identity");
      expect(commit).not.toHaveBeenCalled();
      expect(await f.read()).toEqual({ a: "after", other: "after", c: "created", unrelated: "user edit" });
    } finally { await f.dispose(); }
  });

  it("keeps another workspace's captured blob alive while its baseline receipt is still committing", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-workspace-capture-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-snapshot-collection-"));
    const repository = new MemoryRepository();
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository });
    let beginCommit!: () => void;
    let finishCommit!: () => void;
    const committed = new Promise<void>(resolve => { finishCommit = resolve; });
    const inCommit = new Promise<void>(resolve => { beginCommit = resolve; });
    const keep = repository.putBaseline.bind(repository);
    vi.spyOn(repository, "putBaseline").mockImplementation(async baseline => {
      beginCommit();
      await committed;
      await keep(baseline);
    });
    const enumerated = vi.spyOn(repository, "listBaselines");
    try {
      await service.initialize();
      await writeFile(join(root, "file.txt"), "an unrelated task's original file");
      const capture = service.captureBaseline("live-workspace", root);
      await inCommit;
      const collection = service.removeSessionHistory(["archived-task"]);
      try {
        await Promise.resolve();
        expect(enumerated).not.toHaveBeenCalled();
      } finally { finishCommit(); await Promise.all([capture, collection]); }
      const baseline = await capture;
      expect((await service.readChangeSetFile(baseline.files["file.txt"]!, 512)).toString()).toBe("an unrelated task's original file");
    } finally { await Promise.all([root, snapshots].map(path => rm(path, { recursive: true, force: true }))); }
  });

  it("previews and explicitly rewinds a stable turn change", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-rewind-workspace-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-rewind-snapshots-"));
    await mkdir(join(root, "src"));
    const file = join(root, "src", "value.txt");
    await writeFile(file, "before\n");
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository: new MemoryRepository() });
    await service.initialize();
    const baseline = await service.captureBaseline("workspace", root);
    await writeFile(file, "after\n");
    const changeSet = await service.captureChangeSet(baseline.id, "session", "run");
    const preview = await service.previewRewind(changeSet.id);
    expect(preview.safe).toBe(true);
    await service.applyRewind(preview.id);
    expect(await readFile(file, "utf8")).toBe("before\n");
  });

  it("restores deleted files through securely recreated parents and removes created regular files", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-rewind-workspace-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-rewind-snapshots-"));
    const removedDirectory = join(root, "removed");
    await mkdir(removedDirectory);
    const deletedFile = join(removedDirectory, "old.txt");
    const secondDeletedFile = join(removedDirectory, "second.txt");
    await writeFile(deletedFile, "old-content");
    await writeFile(secondDeletedFile, "second-old-content");
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository: new MemoryRepository() });
    await service.initialize();
    const baseline = await service.captureBaseline("workspace", root);
    await rename(removedDirectory, join(root, "removed-during-run"));
    const createdDirectory = join(root, "created");
    await mkdir(createdDirectory);
    const createdFile = join(createdDirectory, "new.txt");
    await writeFile(createdFile, "new-content");
    const changeSet = await service.captureChangeSet(baseline.id, "session", "run");
    const preview = await service.previewRewind(changeSet.id);

    await service.applyRewind(preview.id);
    await expect(readFile(createdFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(deletedFile, "utf8")).toBe("old-content");
    expect(await readFile(secondDeletedFile, "utf8")).toBe("second-old-content");
  }, 15_000);

  it("fails closed when a file changes after preview", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-rewind-workspace-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-rewind-snapshots-"));
    const file = join(root, "value.txt");
    await writeFile(file, "one");
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository: new MemoryRepository() });
    await service.initialize();
    const baseline = await service.captureBaseline("workspace", root);
    await writeFile(file, "two");
    const changeSet = await service.captureChangeSet(baseline.id, "session", "run");
    const preview = await service.previewRewind(changeSet.id);
    await writeFile(file, "external");
    await expect(service.applyRewind(preview.id)).rejects.toThrow(/changed after preview/);
  });

  it("carries the pre-run native leaf into a one-shot dialogue-only rewind claim", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-dialogue-rewind-workspace-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-dialogue-rewind-snapshots-"));
    await writeFile(join(root, "value.txt"), "before");
    const repository = new MemoryRepository();
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository });
    await service.initialize();
    const baseline = await service.captureBaseline("workspace", root, { target: { kind: "native_entry", entryId: "native-leaf-before-run" }, generation: 1 });
    await writeFile(join(root, "value.txt"), "after");
    const changeSet = await service.captureChangeSet(baseline.id, "session", "run");
    expect(changeSet.dialogueAnchor).toEqual({ target: { kind: "native_entry", entryId: "native-leaf-before-run" }, generation: 1 });
    const preview = await service.previewRewind(changeSet.id);

    await expect(service.consumeDialogueOnlyRewind(preview.id)).resolves.toMatchObject({
      id: changeSet.id,
      dialogueAnchor: { target: { kind: "native_entry", entryId: "native-leaf-before-run" }, generation: 1 }
    });
    await expect(service.consumeDialogueOnlyRewind(preview.id)).rejects.toThrow(/already consumed/);
    expect(await readFile(join(root, "value.txt"), "utf8")).toBe("after");
  });

  it("rejects an ancestor directory exchange even when replacement content has the expected hash", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-rewind-workspace-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-rewind-snapshots-"));
    const source = join(root, "src");
    await mkdir(source);
    await writeFile(join(source, "value.txt"), "before");
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository: new MemoryRepository() });
    await service.initialize();
    const baseline = await service.captureBaseline("workspace", root);
    await writeFile(join(source, "value.txt"), "after");
    const changeSet = await service.captureChangeSet(baseline.id, "session", "run");
    const preview = await service.previewRewind(changeSet.id);

    await rename(source, join(root, "original-src"));
    await mkdir(source);
    await writeFile(join(source, "value.txt"), "after");

    await expect(service.applyRewind(preview.id)).rejects.toThrow(/identity changed after preview/);
    expect(await readFile(join(source, "value.txt"), "utf8")).toBe("after");
    expect(await readFile(join(root, "original-src", "value.txt"), "utf8")).toBe("after");
  });

  it("revalidates the sealed ancestor boundary after preview consumption and before the first mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-rewind-workspace-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-rewind-snapshots-"));
    const repository = new MemoryRepository();
    const source = join(root, "src");
    await mkdir(source);
    await writeFile(join(source, "value.txt"), "before");
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository });
    await service.initialize();
    const baseline = await service.captureBaseline("workspace", root);
    await writeFile(join(source, "value.txt"), "after");
    const changeSet = await service.captureChangeSet(baseline.id, "session", "run");
    const preview = await service.previewRewind(changeSet.id);
    repository.onConsume = async () => {
      await rename(source, join(root, "source-exchanged-during-claim"));
      await mkdir(source);
      await writeFile(join(source, "value.txt"), "after");
    };

    await expect(service.applyRewind(preview.id)).rejects.toThrow(/identity changed after preview/);
    expect(await readFile(join(source, "value.txt"), "utf8")).toBe("after");
    const journal = JSON.parse(await readFile(rewindJournalPath(snapshots, preview.id), "utf8")) as { status: string };
    expect(journal.status).toBe("outcome_unknown");
  });

  it.skipIf(process.platform === "win32")("fails closed on a symlinked workspace ancestor", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-rewind-workspace-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-rewind-snapshots-"));
    const outside = await mkdtemp(join(tmpdir(), "joko-rewind-outside-"));
    const source = join(root, "src");
    await mkdir(source);
    await writeFile(join(source, "value.txt"), "before");
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository: new MemoryRepository() });
    await service.initialize();
    const baseline = await service.captureBaseline("workspace", root);
    await writeFile(join(source, "value.txt"), "after");
    const changeSet = await service.captureChangeSet(baseline.id, "session", "run");
    const preview = await service.previewRewind(changeSet.id);

    await rename(source, join(root, "original-src"));
    await writeFile(join(outside, "value.txt"), "after");
    await symlink(outside, source, "dir");

    await expect(service.applyRewind(preview.id)).rejects.toThrow(/changed after preview/);
    expect(await readFile(join(outside, "value.txt"), "utf8")).toBe("after");
  });

  it.skipIf(process.platform !== "win32")("fails closed on a Windows junction/reparse ancestor", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-rewind-workspace-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-rewind-snapshots-"));
    const outside = await mkdtemp(join(tmpdir(), "joko-rewind-outside-"));
    const source = join(root, "src");
    await mkdir(source);
    await writeFile(join(source, "value.txt"), "before");
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository: new MemoryRepository() });
    await service.initialize();
    const baseline = await service.captureBaseline("workspace", root);
    await writeFile(join(source, "value.txt"), "after");
    const changeSet = await service.captureChangeSet(baseline.id, "session", "run");
    const preview = await service.previewRewind(changeSet.id);

    await rename(source, join(root, "original-src"));
    await writeFile(join(outside, "value.txt"), "after");
    await symlink(outside, source, "junction");

    await expect(service.applyRewind(preview.id)).rejects.toThrow(/changed after preview/);
    expect(await readFile(join(outside, "value.txt"), "utf8")).toBe("after");
  });

  it("durably records a partial apply and resumes only the remaining file after restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-rewind-workspace-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-rewind-snapshots-"));
    const repository = new MemoryRepository();
    const a = join(root, "a.txt");
    const b = join(root, "b.txt");
    await writeFile(a, "a-before");
    await writeFile(b, "b-before");
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository });
    await service.initialize();
    const baseline = await service.captureBaseline("workspace", root);
    await writeFile(a, "a-after");
    await writeFile(b, "b-after");
    const changeSet = await service.captureChangeSet(baseline.id, "session", "run");
    const preview = await service.previewRewind(changeSet.id);
    const secondBlob = changeSet.changes.find((change) => change.path === "b.txt")?.before?.blobPath;
    if (secondBlob === undefined) throw new Error("Test baseline blob is missing.");
    const heldBlob = `${secondBlob}.held`;
    await rename(secondBlob, heldBlob);

    await expect(service.applyRewind(preview.id)).rejects.toThrow();
    expect(await readFile(a, "utf8")).toBe("a-before");
    expect(await readFile(b, "utf8")).toBe("b-after");
    const partial = JSON.parse(await readFile(rewindJournalPath(snapshots, preview.id), "utf8")) as {
      status: string;
      entries: Array<{ path: string; state: string }>;
    };
    expect(partial.status).toBe("partial");
    expect(partial.entries.find((entry) => entry.path === "a.txt")?.state).toBe("applied");
    expect(partial.entries.find((entry) => entry.path === "b.txt")?.state).toBe("applying");

    await rename(heldBlob, secondBlob);
    const restarted = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository });
    await restarted.initialize();
    await restarted.applyRewind(preview.id);
    expect(await readFile(a, "utf8")).toBe("a-before");
    expect(await readFile(b, "utf8")).toBe("b-before");
    await expect(restarted.applyRewind(preview.id)).resolves.toBeUndefined();
    const completed = JSON.parse(await readFile(rewindJournalPath(snapshots, preview.id), "utf8")) as { status: string };
    expect(completed.status).toBe("succeeded");
  }, 15_000);

  it("marks an indeterminate interrupted file outcome unknown at startup and never blindly replays it", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-rewind-workspace-"));
    const snapshots = await mkdtemp(join(tmpdir(), "joko-rewind-snapshots-"));
    const repository = new MemoryRepository();
    const file = join(root, "value.txt");
    await writeFile(file, "before");
    const service = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository });
    await service.initialize();
    const baseline = await service.captureBaseline("workspace", root);
    await writeFile(file, "after");
    const changeSet = await service.captureChangeSet(baseline.id, "session", "run");
    const preview = await service.previewRewind(changeSet.id);
    const blob = changeSet.changes[0]?.before?.blobPath;
    if (blob === undefined) throw new Error("Test baseline blob is missing.");
    const heldBlob = `${blob}.held`;
    await rename(blob, heldBlob);
    await expect(service.applyRewind(preview.id)).rejects.toThrow();

    await writeFile(file, "indeterminate-external-content");
    await rename(heldBlob, blob);
    const restarted = new WorkspaceChangeSetService({ snapshotDirectory: snapshots, repository });
    await restarted.initialize();
    const recovered = JSON.parse(await readFile(rewindJournalPath(snapshots, preview.id), "utf8")) as { status: string };
    expect(recovered.status).toBe("outcome_unknown");
    await expect(restarted.applyRewind(preview.id)).rejects.toThrow(/unknown prior outcome/);
    expect(await readFile(file, "utf8")).toBe("indeterminate-external-content");
  });
});
