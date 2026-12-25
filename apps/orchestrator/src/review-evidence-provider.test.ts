import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventPayload, PiEventMetadata, PromptInput } from "@joko/core";
import { OperationalStore, WORKER_WORKSPACE_BINDING_KEY, type PersistedEvent } from "@joko/store";
import { extractPdfText, PdfTextExtractionError, PDF_TEXT_MAX_BYTES, PDF_TEXT_TIMEOUT_MS, type PdfTextWorkerResult } from "@joko/tool-document";

import { OperationalArtifactRepository } from "./artifact-repository.js";
import type { ArtifactStore } from "./artifact-store.js";
import { ArtifactStore as RealArtifactStore } from "./artifact-store.js";
import { fromProtoBlobRef, toProtoBlobRef } from "./proto-mapper.js";
import { buildReviewEvidence } from "./review-evidence.js";
import { DurableReviewEvidenceProvider, ReviewEvidenceCaptureError } from "./review-evidence-provider.js";
import { buildReviewPrompt } from "./review-prompt.js";
import type { WorkspaceChangeSetService } from "./workspace-change-set.js";
import { workspaceIdFor } from "./workspace-run-capture.js";
import { WorkspaceService } from "./workspace-service.js";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).reverse().forEach((cleanup) => cleanup()));

describe("DurableReviewEvidenceProvider", () => {
  it("discards additional Review evidence when a directory grant is revoked during discovery", async () => {
    const { store, root, directory } = setup();
    const extra = path.join(directory, "extra");
    mkdirSync(extra);
    store.appendEvent({
      backendId: "pi", targetId: "workspace", sessionId: "source", generation: 1, traceId: "addition",
      payload: { type: "tool_start", callId: "edit", name: "Edit", input: JSON.stringify({ file_path: path.join(extra, "local.ts") }) }
    });
    let granted = true;
    const provider = new DurableReviewEvidenceProvider({
      store,
      workspaces: workspaceStub(root, cleanGit(), cleanDiff()) as unknown as WorkspaceService,
      workspaceChanges: { listChangeSets: async () => [] } as unknown as WorkspaceChangeSetService,
      artifacts: {} as ArtifactStore,
      extraDirectories: { listForTarget: () => granted ? [{ path: extra }] : [] },
      resolveAdditionalRepoRoot: async dir => { granted = false; return dir; }
    });
    await expect(provider.capture(request())).rejects.toMatchObject({ code: "source-changed" });
    expect(granted).toBe(false);
  });

  it.each([
    ["报告.txt", /^diff --git "a\/\\[0-7]{3}.*\n[\s\S]*\n-old\n\+new\n$/u],
    ["report#1.txt", /^diff --git a\/report#1\.txt b\/report#1\.txt\n[\s\S]*\n-old\n\+new\n$/u]
  ] as const)("captures the file fingerprint and Review prompt for the real Git path %s", async (file, patchPattern) => {
    const fixture = setup();
    const workspaces = new WorkspaceService();
    try {
      const git = initWorkspaceRepository(fixture.root);
      git("config", "core.quotePath", "true");
      writeWorkspaceFile(fixture.root, file, "old\n");
      git("add", "--", file);
      git("commit", "--quiet", "-m", "base");
      writeWorkspaceFile(fixture.root, file, "new\n");
      await workspaces.register({ id: "workspace", root: fixture.root, displayName: "Workspace", trusted: true });

      const capture = await providerFor(fixture.store, workspaces, []).capture(request());
      expect(capture.workspaceEvidence?.diffs).toEqual([{
        relativePath: file, source: "unstaged", status: "modified", additions: 1, deletions: 1,
        patch: expect.stringMatching(patchPattern)
      }]);
      expect(capture.workspace.files).toEqual([{
        relativePath: file, byteLength: 4, sha256: createHash("sha256").update("new\n").digest("hex")
      }]);
      expect(buildReviewPrompt(buildReviewEvidence(capture).promptInput).prompt).toContain(`### ${file} (unstaged`);
    } finally {
      await workspaces.close();
    }
  }, 30_000);

  it.skipIf(process.platform !== "linux")("keeps distinct case-sensitive Git files in the evidence and prompt", async () => {
    const fixture = setup();
    const workspaces = new WorkspaceService();
    try {
      const git = initWorkspaceRepository(fixture.root);
      writeWorkspaceFile(fixture.root, "A.txt", "old upper\n");
      writeWorkspaceFile(fixture.root, "a.txt", "old lower\n");
      git("add", "--", "A.txt", "a.txt");
      git("commit", "--quiet", "-m", "base");
      writeWorkspaceFile(fixture.root, "A.txt", "new upper\n");
      writeWorkspaceFile(fixture.root, "a.txt", "new lower\n");
      await workspaces.register({ id: "workspace", root: fixture.root, displayName: "Workspace", trusted: true });

      const provider = providerFor(fixture.store, workspaces, []);
      const capture = await provider.capture(request());
      expect(new Set(capture.workspace.files.map(file => file.relativePath))).toEqual(new Set(["A.txt", "a.txt"]));
      const evidence = buildReviewEvidence(capture);
      const prompt = buildReviewPrompt(evidence.promptInput).prompt;
      expect(prompt).toContain("### A.txt (unstaged");
      expect(prompt).toContain("+new upper\n");
      expect(prompt).toContain("### a.txt (unstaged");
      expect(prompt).toContain("+new lower\n");
      writeWorkspaceFile(fixture.root, "a.txt", "newer lower\n");
      const refreshed = buildReviewEvidence(await provider.capture(request(), "reobserve"));
      expect(refreshed.freshness.filesSha256).not.toBe(evidence.freshness.filesSha256);
    } finally {
      await workspaces.close();
    }
  }, 30_000);

  it("captures a clean staged submodule update by Git identity", async () => {
    const fixture = setup();
    const workspaces = new WorkspaceService();
    const childSource = path.join(fixture.directory, "submodule-source");
    try {
      mkdirSync(childSource);
      const childGit = initWorkspaceRepository(childSource);
      writeWorkspaceFile(childSource, "version.txt", "one\n");
      childGit("add", "--", "version.txt");
      childGit("commit", "--quiet", "-m", "first child commit");
      const headOid = childGit("rev-parse", "HEAD").trim();

      const git = initWorkspaceRepository(fixture.root);
      git("config", "diff.submodule", "short");
      git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", "--", childSource, "lib");
      git("commit", "--quiet", "-m", "add submodule");
      writeWorkspaceFile(childSource, "version.txt", "two\n");
      childGit("commit", "--quiet", "-am", "second child commit");
      const indexOid = childGit("rev-parse", "HEAD").trim();
      git("-c", "protocol.file.allow=always", "-C", "lib", "fetch", "--quiet", "--no-tags", "origin", "HEAD");
      git("-C", "lib", "checkout", "--quiet", "--detach", indexOid);
      git("add", "--", "lib");
      expect(git("status", "--porcelain=v1", "-z")).toBe("M  lib\0");
      expect(git("-C", "lib", "status", "--porcelain=v1", "-z")).toBe("");
      await workspaces.register({ id: "workspace", root: fixture.root, displayName: "Workspace", trusted: true });

      const provider = providerFor(fixture.store, workspaces, []);
      const capture = await provider.capture(request());
      expect(capture.workspaceEvidence?.diffs).toMatchObject([
        { relativePath: "lib", source: "staged", status: "modified", patch: expect.stringContaining(`-Subproject commit ${headOid}\n+Subproject commit ${indexOid}`) }
      ]);
      expect(capture.workspace.files).toEqual([{
        relativePath: "lib", byteLength: 0,
        sha256: createHash("sha256").update(JSON.stringify(["gitlink", "lib", headOid, indexOid, indexOid])).digest("hex")
      }]);
      expect(buildReviewEvidence(await provider.capture(request(), "reobserve")).freshness).toEqual(buildReviewEvidence(capture).freshness);

      // Parent configuration can hide a dirty checkout from the parent status.
      git("config", "submodule.lib.ignore", "dirty");
      writeWorkspaceFile(fixture.root, "lib/version.txt", "dirty\n");
      expect(git("status", "--porcelain=v1", "-z")).toBe("M  lib\0");
      await expect(provider.capture(request())).rejects.toMatchObject({ code: "artifact-unavailable" });
    } finally {
      await workspaces.close();
    }
  }, 30_000);

  it("captures a worktree rename without treating its old name as another status record", async () => {
    const fixture = setup();
    const workspaces = new WorkspaceService();
    const originalPath = "MM_archive";
    const file = "renamed.txt";
    try {
      const git = initWorkspaceRepository(fixture.root);
      git("config", "status.renames", "true");
      writeWorkspaceFile(fixture.root, originalPath, "renamed file\n");
      writeWorkspaceFile(fixture.root, "archive/keep.txt", "keep\n");
      git("add", "--", originalPath, "archive/keep.txt");
      git("commit", "--quiet", "-m", "base");
      renameSync(path.join(fixture.root, originalPath), path.join(fixture.root, file));
      git("add", "-N", "--", file);
      expect(git("status", "--porcelain=v1", "-z")).toBe(` R ${file}\0${originalPath}\0`);
      await workspaces.register({ id: "workspace", root: fixture.root, displayName: "Workspace", trusted: true });

      await expect(workspaces.gitState("workspace")).resolves.toMatchObject({
        changes: [{ path: file, originalPath, index: " ", worktree: "R" }]
      });
      const capture = await providerFor(fixture.store, workspaces, []).capture(request());
      expect(capture.workspace.files).toEqual(expect.arrayContaining([
        expect.objectContaining({ relativePath: file, byteLength: 13 }),
        expect.objectContaining({ relativePath: originalPath, byteLength: 0 })
      ]));
      expect(capture.workspace.files).toHaveLength(2);
      expect(capture.workspaceEvidence?.diffs).toMatchObject([
        { relativePath: file, oldRelativePath: originalPath, source: "unstaged", status: "renamed" }
      ]);
    } finally {
      await workspaces.close();
    }
  }, 30_000);

  it("fingerprints only reviewed paths so unrelated workspace edits do not stale Review", async () => {
    const fixture = setup();
    writeWorkspaceFile(fixture.root, "src/a.ts", "export const a = 1;\n");
    const workspaces = workspaceStub(fixture.root, {
      ...cleanGit(),
      dirty: true,
      changes: [{ path: "src/a.ts", index: " ", worktree: "M" }]
    }, dirtyDiff("src/a.ts", "revision-1"));
    const provider = providerFor(fixture.store, workspaces, []);
    const first = buildReviewEvidence(await provider.capture(request()));
    writeWorkspaceFile(fixture.root, "unrelated.txt", "not reviewed\n");
    const second = buildReviewEvidence(await provider.capture(request()));
    expect(second.freshness.filesSha256).toBe(first.freshness.filesSha256);
    expect(second.freshness.workspaceSha256).toBe(first.freshness.workspaceSha256);
    expect(workspaces.list).not.toHaveBeenCalled();
  });

  it("fingerprints a selected ignored deliverable from the fallback change-set", async () => {
    const fixture = setup();
    writeWorkspaceFile(fixture.root, "dist/result.txt", "one\n");
    const changeSet = {
      id: "change-1", baselineId: "base-1", workspaceId: "workspace", workspaceRoot: fixture.root,
      sessionId: "source", runId: "run-old", complete: true, gaps: [], capturedAt: 1,
      changes: [{ path: "dist/result.txt", kind: "updated" as const }]
    };
    const provider = providerFor(fixture.store, workspaceStub(fixture.root, cleanGit(), cleanDiff()), [changeSet]);
    const first = buildReviewEvidence(await provider.capture(request()));
    writeWorkspaceFile(fixture.root, "dist/result.txt", "two\n");
    const second = buildReviewEvidence(await provider.capture(request()));
    expect(second.freshness.filesSha256).not.toBe(first.freshness.filesSha256);
  });

  it("rejects an active source before reading workspace evidence", async () => {
    const fixture = setup();
    fixture.store.createRun({ id: "active", sessionId: "source", source: "user", state: "running", createdAt: 2 });
    const workspaces = workspaceStub(fixture.root, cleanGit(), cleanDiff());
    await expect(providerFor(fixture.store, workspaces, []).capture(request()))
      .rejects.toMatchObject({ code: "source-busy" } satisfies Partial<ReviewEvidenceCaptureError>);
    expect(workspaces.gitState).not.toHaveBeenCalled();
  });

  it("reobserves a focus-only Review from its durable source identity without retaining focus text", async () => {
    const fixture = setup();
    const provider = providerFor(fixture.store, workspaceStub(fixture.root, cleanGit(), cleanDiff()), []);
    const initial = buildReviewEvidence(await provider.capture({
      sourceSessionId: "source",
      focus: "transient review focus",
      attachments: []
    }));
    const reobserved = buildReviewEvidence(await provider.capture({
      sourceSessionId: "source",
      attachments: []
    }, "reobserve"));
    expect(reobserved.freshness).toEqual(initial.freshness);
  });

  it("captures a visible prompt from a continuation page after its queue row is gone", { timeout: 20_000 }, async () => {
    const fixture = setup();
    fixture.store.createRun({
      id: "review-tail-run",
      sessionId: "source",
      source: "user",
      state: "completed",
      createdAt: 2
    });
    const tail = fixture.store.appendEvent({
      id: "review-tail-message",
      backendId: "pi",
      targetId: "workspace",
      sessionId: "source",
      runId: "review-tail-run",
      generation: 1,
      emittedAt: 3,
      traceId: "review-tail-message",
      payload: {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "tail review evidence" }]
      }
    });
    const fillerEvent: PersistedEvent = {
      ...tail,
      id: "review-event-filler",
      globalCursor: 100_000n,
      runId: undefined,
      payload: { type: "status", key: "test.review_event_filler", text: "" }
    };
    const privateMessage: PersistedEvent = {
      ...tail, id: "private-partner-message", globalCursor: 100_002n,
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "private conversation" }],
        partnerPrivateOrigin: { messageId: "original", threadId: "thread", senderPartnerId: "sender", recipientPartnerId: "recipient", senderDisplayName: "Sender" } }
    };
    const events = vi.spyOn(fixture.store, "listEvents").mockImplementation((query = {}) => {
      if (query.afterCursor === undefined) return Array<PersistedEvent>(100_000).fill(fillerEvent);
      if (query.afterCursor === 100_000n) return [{ ...tail, globalCursor: 100_001n }, privateMessage];
      return [];
    });
    try {
      const captured = await providerFor(
        fixture.store,
        workspaceStub(fixture.root, cleanGit(), cleanDiff()),
        []
      ).capture(request());
      expect(captured.conversation.messages).toEqual([{
        id: tail.id,
        ordinal: 0,
        role: "user",
        text: "tail review evidence"
      }]);
    } finally {
      events.mockRestore();
    }
  });

  it("captures Review and run output against the registered worker subproject", async () => {
    const fixture = setup(), root = path.join(fixture.root, "subproject"), workspaceId = "worker-project";
    writeWorkspaceFile(root, "report.txt", "Worker deliverable");
    fixture.store.setSetting("service", "source", WORKER_WORKSPACE_BINDING_KEY, {
      format: 1, targetId: "workspace", targetRoot: fixture.root, projectRoot: fixture.root, workspaceId, path: root
    });
    const workspaces = workspaceStub(fixture.root, cleanGit(), cleanDiff());
    workspaces.listRegistrations.mockReturnValue([...workspaces.listRegistrations(), { id: workspaceId, root, displayName: "Worker", trusted: true }]);
    const captured = await providerFor(fixture.store, workspaces, []).capture({ sourceSessionId: "source", focus: "report.txt", attachments: [] });
    expect(workspaceIdFor(fixture.store, fixture.store.getTarget("workspace").descriptor, "source")).toBe(workspaceId);
    expect(captured.workspace.workspaceId).toBe(workspaceId);
    expect(captured.focusedWorkspaceFile).toBe("report.txt");
    expect(workspaces.gitState).toHaveBeenCalledWith(workspaceId);
  });

  it("includes clean branch base and merge-base movement in freshness", async () => {
    const fixture = setup();
    let base = "b".repeat(40);
    const workspaces = workspaceStub(fixture.root, cleanGit(), cleanDiff());
    workspaces.gitReviewDiff.mockImplementation(async () => ({
      index: "", workingTree: "", comparison: "", repositoryRevision: `branch-${base}`,
      baseRevision: base, headRevision: "a".repeat(40), mergeBaseRevision: base,
      source: "branch", sourceRevision: base, resolvedBaseRef: "origin/main"
    }));
    const provider = providerFor(fixture.store, workspaces, []);
    const firstCapture = await provider.capture(request());
    expect(firstCapture.branchEvidence?.baseRefLabel).toBe("origin/main");
    const first = buildReviewEvidence(firstCapture);
    base = "c".repeat(40);
    const second = buildReviewEvidence(await provider.capture(request()));
    expect(second.freshness.workspaceSha256).not.toBe(first.freshness.workspaceSha256);
  });

  it("captures both a real branch commit and independent uncommitted edits", async () => {
    const fixture = setup();
    const workspaces = new WorkspaceService();
    try {
      const git = initWorkspaceRepository(fixture.root);
      git("symbolic-ref", "HEAD", "refs/heads/main");
      writeWorkspaceFile(fixture.root, "committed.txt", "base committed\n");
      writeWorkspaceFile(fixture.root, "draft.txt", "base draft\n");
      git("add", "--", "committed.txt", "draft.txt");
      git("commit", "--quiet", "-m", "base");
      const base = git("rev-parse", "HEAD").trim();
      git("checkout", "--quiet", "-b", "feature");
      writeWorkspaceFile(fixture.root, "committed.txt", "committed deliverable\n");
      git("commit", "--quiet", "-am", "deliverable");
      writeWorkspaceFile(fixture.root, "draft.txt", "uncommitted deliverable\n");
      await workspaces.register({ id: "workspace", root: fixture.root, displayName: "Workspace", trusted: true });

      const provider = providerFor(fixture.store, workspaces, []);
      const review = { sourceSessionId: "source", attachments: [] };
      const capture = await provider.capture(review);
      expect(capture.branchEvidence).toMatchObject({ baseRefLabel: "main", fileCount: 1,
        diffs: [{ relativePath: "committed.txt", source: "branch" }] });
      expect(capture.workspaceEvidence?.diffs).toMatchObject([{ relativePath: "draft.txt", source: "unstaged" }]);
      expect(capture.workspace.git).toMatchObject({ baseOid: base, mergeBaseOid: base });
      expect(capture.workspace.files.map(file => file.relativePath)).toEqual(["committed.txt", "draft.txt"]);
      const initial = buildReviewEvidence(capture);
      const built = buildReviewPrompt(initial.promptInput);
      expect(built.targetKind).toBe("changes");
      expect(built.prompt).toContain("+committed deliverable\n");
      expect(built.prompt).toContain("+uncommitted deliverable\n");
      expect(built.prompt).not.toContain("no uncommitted changes");

      git("branch", "-D", "main");
      const withoutBase = await provider.capture(review);
      expect(withoutBase.branchEvidence).toBeUndefined();
      const partial = buildReviewEvidence(withoutBase);
      expect(partial.freshness.workspaceSha256).not.toBe(initial.freshness.workspaceSha256);
      const partialPrompt = buildReviewPrompt(partial.promptInput).prompt;
      expect(partialPrompt).toContain("+uncommitted deliverable\n");
      expect(partialPrompt).toContain("branch comparison is unavailable");
    } finally {
      await workspaces.close();
    }
  }, 30_000);

  it("fails closed instead of routing an unmatched target to the first workspace", async () => {
    const fixture = setup("unmatched-target");
    const workspaces = workspaceStub(fixture.root, cleanGit(), cleanDiff());
    await expect(providerFor(fixture.store, workspaces, []).capture(request()))
      .rejects.toMatchObject({ code: "artifact-unavailable" } satisfies Partial<ReviewEvidenceCaptureError>);
    expect(workspaces.gitState).not.toHaveBeenCalled();
  });

  it.each([
    ["small text", "text/plain", Buffer.from("original text")],
    ["image", "image/png", Buffer.from("\x89PNG\r\nreview-image")],
    ["binary", "application/octet-stream", Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])],
    ["large file", "application/octet-stream", Buffer.alloc(64 * 1024, 0x61)]
  ])("rejects same-length content tampering for %s artifacts", async (_label, mimeType, original) => {
    const fixture = setup();
    const artifacts = new RealArtifactStore({
      rootDirectory: path.join(fixture.directory, "artifacts"),
      repository: new OperationalArtifactRepository(fixture.store),
      ingestRoots: [fixture.directory]
    });
    await artifacts.initialize();
    const stored = await artifacts.ingestBytes(original, { fileName: "evidence.bin", mimeType });
    const provider = providerFor(
      fixture.store,
      workspaceStub(fixture.root, cleanGit(), cleanDiff()),
      [],
      artifacts
    );
    const reviewRequest = request({ kind: mimeType === "image/png" ? "image" : "file", displayName: "evidence.bin", blob: stored });
    await expect(provider.capture(reviewRequest)).resolves.toBeDefined();
    const tampered = Buffer.from(original);
    tampered[0] = tampered[0] === 0xff ? 0xfe : tampered[0]! + 1;
    writeFileSync(stored.storagePath, tampered);
    await expect(provider.capture(reviewRequest)).rejects.toMatchObject({ code: "artifact-unavailable" });
  });

  it("includes a BOM-marked UTF-16LE text attachment in the Review prompt using its original Blob identity", async () => {
    const fixture = setup();
    const artifacts = new RealArtifactStore({ rootDirectory: path.join(fixture.directory, "artifacts"),
      repository: new OperationalArtifactRepository(fixture.store), ingestRoots: [fixture.directory] });
    await artifacts.initialize();
    const provider = providerFor(fixture.store, workspaceStub(fixture.root, cleanGit(), cleanDiff()), [], artifacts);
    const bytes = Buffer.from([0xff, 0xfe, 0x41, 0, 0x42, 0, 0x0a, 0]);
    const stored = await artifacts.ingestBytes(bytes, { fileName: "evidence.txt", mimeType: "text/plain" });
    const blob = fromProtoBlobRef(toProtoBlobRef(stored));
    const captured = await provider.capture(request({ kind: "file", displayName: "evidence.txt", blob }));
    expect(captured.artifacts[0]).toMatchObject({ blob: { id: blob.id, byteLength: 8, sha256: createHash("sha256").update(bytes).digest("hex") },
      excerpt: { format: "text/plain", coverage: "full file", content: "AB\n" } });
    const evidence = buildReviewEvidence(captured);
    expect(buildReviewPrompt(evidence.promptInput).prompt).toContain("<untrusted-artifact-content>\nAB\n");
    expect(evidence.promptInput.artifactWarnings).toBeUndefined();

    const malformed = fromProtoBlobRef(toProtoBlobRef(await artifacts.ingestBytes(bytes.subarray(0, -1), {
      fileName: "malformed.txt", mimeType: "text/plain"
    })));
    const unavailable = await provider.capture(request({ kind: "file", displayName: "malformed.txt", blob: malformed }));
    expect(unavailable.artifacts[0]?.excerpt).toBeUndefined();
    expect(unavailable.artifacts[0]?.warning).toContain("no textual Review excerpt");
  });

  it("keeps the newest retained attachments when the Review history budget fills", async () => {
    const fixture = setup();
    const artifacts = new RealArtifactStore({ rootDirectory: path.join(fixture.directory, "artifacts"),
      repository: new OperationalArtifactRepository(fixture.store), ingestRoots: [fixture.directory] });
    await artifacts.initialize();
    const blobs = [];
    for (let index = 1; index <= 21; index += 1) {
      const label = `A${index}.txt`;
      const stored = await artifacts.ingestBytes(Buffer.from(`Deliverable ${index}\n`), { fileName: label, mimeType: "text/plain" });
      const blob = fromProtoBlobRef(toProtoBlobRef(stored));
      blobs.push(blob);
      recordCompletedPrompt(fixture.store, index, { text: "Review this deliverable", images: [], files: [{ blob }], mentions: [], disposition: "prompt" });
    }

    const provider = providerFor(fixture.store, workspaceStub(fixture.root, cleanGit(), cleanDiff()), [], artifacts);
    const captured = await provider.capture(request());
    expect(captured.artifacts.map(({ blob }) => blob.id)).toEqual(blobs.slice(1).reverse().map(({ id }) => id));
    expect(captured.artifactsOmitted).toBe(true);
    const prompt = buildReviewPrompt(buildReviewEvidence(captured).promptInput).prompt;
    expect(prompt).toContain("Deliverable 21\n");
    expect(prompt).not.toContain("Deliverable 1\n");
    expect(prompt).toContain("additional task-history attachments were omitted");

    const withExplicit = await provider.capture(request({ kind: "file", displayName: "A1.txt", blob: blobs[0]! }));
    expect(withExplicit.artifacts.map(({ blob }) => blob.id)).toEqual([
      blobs[0]!.id, ...blobs.slice(2).reverse().map(({ id }) => id)
    ]);
    expect(withExplicit.artifactsOmitted).toBe(true);
  });

  it("retains a user's constraint and the final Pi reply when tool progress would exhaust the context budget", async () => {
    const fixture = setup();
    const artifacts = new RealArtifactStore({ rootDirectory: path.join(fixture.directory, "artifacts"),
      repository: new OperationalArtifactRepository(fixture.store), ingestRoots: [fixture.directory] });
    await artifacts.initialize();
    const stored = await artifacts.ingestBytes(Buffer.from("Artifact from a tool round\n"), { fileName: "draft.txt", mimeType: "text/plain" });
    const blob = fromProtoBlobRef(toProtoBlobRef(stored));
    const messageEnd: PiEventMetadata = { rpcEventType: "message_end", payload: { case: "messageLifecycle", value: {
      kind: "message_end", nativeMessageId: "", nativeEntryId: "", parentEntryId: "", role: "assistant", contentIndex: 0
    } } };
    const settled: PiEventMetadata = { rpcEventType: "agent_settled", payload: { case: "diagnostic", value: {
      command: "unknown", nativeEventType: "agent_settled"
    } } };
    recordCompletedPrompt(fixture.store, 1, { text: "Keep the ledger append-only", images: [], files: [], mentions: [], disposition: "prompt" }, emit => {
      for (let index = 1; index <= 13; index += 1) {
        emit({ type: "message_complete", role: "assistant", blocks: [
          { kind: "text", text: `Tool progress ${index}: `.padEnd(2_000, "x") },
          { kind: "tool_call", callId: `read-${index}`, name: "read", input: "{}" },
          ...(index === 1 ? [{ kind: "artifact" as const, blob, label: "draft.txt" }] : [])
        ] }, messageEnd);
      }
      emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "The ledger is ready for review" }] }, messageEnd);
      emit({ type: "done", outcome: "completed" }, settled);
    });
    recordCompletedPrompt(fixture.store, 2, { text: "Also retain the older trace", images: [], files: [], mentions: [], disposition: "prompt" }, emit => {
      emit({ type: "message_complete", role: "assistant", blocks: [
        { kind: "text", text: "An unclassified tool round" }, { kind: "tool_call", callId: "legacy", name: "read", input: "{}" }
      ] });
      emit({ type: "done", outcome: "completed" });
    });

    const provider = providerFor(fixture.store, workspaceStub(fixture.root, cleanGit(), cleanDiff()), [], artifacts);
    const capture = await provider.capture(request());
    const built = buildReviewEvidence(capture);
    const prompt = buildReviewPrompt(built.promptInput).prompt;
    expect(prompt).toContain("Keep the ledger append-only");
    expect(prompt).toContain("The ledger is ready for review");
    expect(prompt).toContain("Artifact from a tool round");
    expect(prompt).toContain("An unclassified tool round");
    expect(prompt).not.toContain("Tool progress");
    const fullHistory = { ...capture.conversation, messages: capture.conversation.messages.map(({ id, ordinal, role, text }) => ({ id, ordinal, role, text })) };
    expect(built.freshness).toEqual(buildReviewEvidence({ ...capture, conversation: fullHistory }).freshness);
  });

  it("rejects per-artifact and aggregate Review byte budgets before artifact I/O", async () => {
    const fixture = setup();
    const provider = providerFor(fixture.store, workspaceStub(fixture.root, cleanGit(), cleanDiff()), []);
    const blob = (id: string, byteLength: number) => ({
      id,
      sha256: id.padEnd(64, "a").slice(0, 64),
      byteLength,
      mimeType: "application/octet-stream",
      fileName: `${id}.bin`
    });
    await expect(provider.capture({
      sourceSessionId: "source",
      focus: "review",
      attachments: [{ kind: "file", displayName: "huge.bin", blob: blob("b", 64 * 1024 * 1024 + 1) }]
    })).rejects.toMatchObject({ code: "artifact-unavailable" });
    await expect(provider.capture({
      sourceSessionId: "source",
      focus: "review",
      attachments: ["c", "d", "e"].map((id) => ({
        kind: "file" as const,
        displayName: `${id}.bin`,
        blob: blob(id, 48 * 1024 * 1024)
      }))
    })).rejects.toMatchObject({ code: "artifact-unavailable" });
  });

  it("adopts bounded PDF text only after worker retirement and preserves exact Blob and Task authority", { timeout: 30_000 }, async () => {
    const pdf = buildTextPdf(Array.from({ length: 41 }, (_, index) => `Evidence page ${index + 1}`));
    const extracted = await extractPdfText(pdf, 48_000);
    expect(extracted).toMatchObject({ numPages: 41, pagesInspected: 40, clipped: false });
    expect(extracted.sections.join("\n\n")).toContain("Evidence page 40");
    expect(extracted.sections.join("\n\n")).not.toContain("Evidence page 41");
    const clipped = await extractPdfText(pdf, 60);
    expect(clipped.clipped).toBe(true);
    expect(clipped.sections.join("\n\n").length).toBeLessThanOrEqual(60);
    expect(await extractPdfText(buildTextPdf([null]), 100)).toMatchObject({ sections: [], numPages: 1, pagesInspected: 1 });
    await expect(extractPdfText(Buffer.from("not a PDF"), 100)).rejects.toMatchObject({ code: "FAILED" });

    class UnknownWorker extends EventEmitter {
      terminate(): Promise<number> { return Promise.reject(new Error("private worker detail")); }
    }
    const unknownWorker = new UnknownWorker();
    const unknownResult = extractPdfText(pdf, 100, { workerFactory: () => unknownWorker });
    unknownWorker.emit("message", { ok: true, result: { sections: ["unconfirmed text"], numPages: 1, pagesInspected: 1, clipped: false } });
    await expect(unknownResult).rejects.toMatchObject({ code: "RETIREMENT_UNKNOWN" });
    class HungWorker extends EventEmitter {
      terminate(): Promise<number> { return new Promise(() => undefined); }
    }
    vi.useFakeTimers();
    try {
      const timedOut = extractPdfText(pdf, 100, { workerFactory: () => new HungWorker() });
      const rejected = expect(timedOut).rejects.toMatchObject({ code: "RETIREMENT_UNKNOWN" });
      await vi.advanceTimersByTimeAsync(PDF_TEXT_TIMEOUT_MS + 1_000);
      await rejected;
      const retired = extractPdfText(pdf, 100, { workerFactory: () => {
        const worker = new HungWorker();
        worker.terminate = () => Promise.resolve(0);
        return worker;
      } });
      const retiredTimeout = expect(retired).rejects.toMatchObject({ code: "TIMEOUT" });
      await vi.advanceTimersByTimeAsync(PDF_TEXT_TIMEOUT_MS);
      await retiredTimeout;
    } finally { vi.useRealTimers(); }

    const fixture = setup();
    const bytes = new Map<string, Uint8Array>();
    const attachment = (id: string, data = pdf) => {
      bytes.set(id, data);
      return { kind: "file" as const, displayName: `${id}.pdf`, blob: {
        id, sha256: createHash("sha256").update(data).digest("hex"), byteLength: data.byteLength,
        mimeType: "application/pdf", fileName: `${id}.pdf`
      } };
    };
    const files = Array.from({ length: 5 }, (_, index) => attachment(`report-${index}`));
    const artifacts = {
      get: async (id: string) => {
        const data = bytes.get(id)!;
        return { id, sha256: createHash("sha256").update(data).digest("hex"), byteLength: data.byteLength, mimeType: "application/pdf" };
      },
      readBlob: async (blob: import("@joko/core").BlobRef) => ({ data: bytes.get(blob.id)!, mimeType: "application/pdf" })
    } as unknown as ArtifactStore;
    const workspaces = workspaceStub(fixture.root, cleanGit(), cleanDiff());
    const capture = await providerFor(fixture.store, workspaces, [], artifacts).capture(request(files[0]));
    const built = buildReviewEvidence(capture);
    expect(built.promptInput.artifactExcerpts?.[0]).toMatchObject({ format: "pdf-text", coverage: "Bounded text from 40 of 41 pages; later or clipped text is not covered." });
    expect(built.promptInput.artifactExcerpts?.[0]?.content).toContain("Evidence page 40");
    expect(built.promptInput.artifactWarnings?.[0]?.message).toContain("does not prove page layout");
    expect(JSON.stringify(built.freshness)).not.toContain("Evidence page");

    const parser = vi.fn(async () => extracted);
    const bounded = providerFor(fixture.store, workspaces, [], artifacts, parser);
    const counted = await bounded.capture({ ...request(), attachments: files });
    expect(parser).toHaveBeenCalledTimes(4);
    expect(counted.artifacts[4]).toMatchObject({ blob: files[4]!.blob, warning: expect.stringContaining("contents were not read") });
    expect(counted.artifacts[4]?.excerpt).toBeUndefined();
    const large = attachment("large", Buffer.alloc(PDF_TEXT_MAX_BYTES + 1));
    const oversized = await bounded.capture(request(large));
    expect(parser).toHaveBeenCalledTimes(4);
    expect(oversized.artifacts[0]).toMatchObject({ blob: large.blob, warning: expect.stringContaining("20 MiB") });
    expect(oversized.artifacts[0]?.excerpt).toBeUndefined();

    const unavailable = await providerFor(fixture.store, workspaces, [], artifacts, async () => {
      throw new PdfTextExtractionError("RETIREMENT_UNKNOWN");
    }).capture(request(files[0]));
    expect(unavailable.artifacts[0]).toMatchObject({ blob: files[0]!.blob, warning: expect.stringContaining("no text was adopted") });
    expect(unavailable.artifacts[0]?.excerpt).toBeUndefined();
    bytes.set(files[0]!.blob.id, Buffer.from(pdf).fill(0, 0, 1));
    await expect(bounded.capture(request(files[0]))).rejects.toMatchObject({ code: "artifact-unavailable" });
    bytes.set(files[0]!.blob.id, pdf);
    const changedPdf = buildTextPdf(["Changed evidence"]);
    const changedAttachment = attachment("changed", changedPdf);
    const changed = buildReviewEvidence(await bounded.capture(request(changedAttachment)));
    expect(changed.freshness.artifactsSha256).not.toBe(built.freshness.artifactsSha256);
    await expect(providerFor(fixture.store, workspaces, [], artifacts, async () => {
      const session = fixture.store.getSession("source");
      fixture.store.updateSession("source", { binding: { ...session.descriptor.binding, generation: 2 } }, session.revision, 3);
      return extracted;
    }).capture(request(files[0]))).rejects.toMatchObject({ code: "source-changed" });
  });
});

function setup(targetId = "workspace") {
  const directory = mkdtempSync(path.join(tmpdir(), "joko-review-evidence-provider-"));
  const root = path.join(directory, "workspace");
  mkdirSync(root);
  const store = new OperationalStore(path.join(directory, "store.sqlite"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.upsertBackend({
    id: "pi", adapterKind: "fixture", instanceGeneration: 0,
    displayName: "Pi", version: "1", health: "healthy",
    installationState: "installed", authenticationState: "authenticated",
    capabilities: new Map(), models: [], tools: [], diagnostics: []
  });
  store.upsertTarget({ id: targetId, backendId: "pi", displayName: "Target", workspaceRoot: root, managed: false, trusted: true });
  store.createSession({
    id: "source", backendId: "pi", targetId, title: "Source",
    binding: { opaqueRef: "native/source.jsonl", generation: 1 },
    pinned: false, archived: false, permissionMode: "ask", planMode: false,
    fastMode: false, createdAt: 1, updatedAt: 1
  });
  return { store, root, directory };
}

function initWorkspaceRepository(root: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" });
  git("init", "--quiet");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Review Test");
  git("config", "user.email", "review@example.test");
  return git;
}

function recordCompletedPrompt(
  store: OperationalStore,
  index: number,
  prompt: PromptInput & { readonly disposition: "prompt" },
  results?: (emit: (payload: EventPayload, pi?: PiEventMetadata) => void) => void
): void {
  const sessionId = "source";
  const runId = `history-run-${index}`, attemptId = `history-attempt-${index}`;
  const operationId = `history-send-${index}`, queueItemId = `history-queue-${index}`;
  const at = index * 10;
  store.createRun({ id: runId, sessionId, source: "user", state: "queued", createdAt: at });
  store.createAttempt({ id: attemptId, runId, ordinal: 1, generation: 1, startedAt: at });
  store.runOperation({ id: operationId, kind: "send_input", body: { sessionId, prompt } }, current => {
    current.enqueueQueueItem({ id: queueItemId, sessionId, runId, attemptId, operationId, disposition: "prompt", body: prompt });
    return {};
  });
  store.claimNextQueueItem({ sessionId, backendInstanceGeneration: 0, at });
  store.updateRunState({ runId, state: "running", activeAttemptId: attemptId, traceId: runId, startedAt: at });
  store.updateQueueState({ queueItemId, state: "backend_accepted", traceId: queueItemId, at });
  const emit = (payload: EventPayload, pi?: PiEventMetadata) => {
    store.appendEvent({ backendId: "pi", targetId: "workspace", sessionId, runId, attemptId, operationId, generation: 1,
      emittedAt: at + 1, traceId: operationId, payload,
      ...(pi === undefined ? {} : { pi, metadata: { namespace: "pi", fields: { rpcEventType: pi.rpcEventType } } }) });
  };
  emit({ type: "message_complete", role: "user", blocks: [
    { kind: "text", text: prompt.text },
    ...prompt.files.map(({ blob }) => ({ kind: "artifact" as const, blob, label: blob.fileName ?? "file" }))
  ] });
  results?.(emit);
  store.finishAttempt(attemptId, undefined, at + 2);
  store.updateRunState({ runId, state: "completed", traceId: runId, endedAt: at + 2 });
  store.updateQueueState({ queueItemId, state: "completed", traceId: queueItemId, at: at + 2 });
}

function providerFor(
  store: OperationalStore,
  workspaces: WorkspaceService | ReturnType<typeof workspaceStub>,
  changeSets: readonly unknown[],
  artifacts: ArtifactStore = {} as ArtifactStore,
  pdfText?: (data: Uint8Array, maxChars: number) => Promise<PdfTextWorkerResult>
) {
  return new DurableReviewEvidenceProvider({
    store,
    workspaces: workspaces as unknown as WorkspaceService,
    workspaceChanges: { listChangeSets: async () => changeSets } as unknown as WorkspaceChangeSetService,
    artifacts,
    ...(pdfText === undefined ? {} : { pdfText })
  });
}

function workspaceStub(root: string, state: ReturnType<typeof cleanGit>, diff: ReturnType<typeof cleanDiff>) {
  return {
    listRegistrations: vi.fn(() => [{ id: "workspace", root, displayName: "Workspace", trusted: true }]),
    list: vi.fn(() => { throw new Error("recursive workspace listing is forbidden"); }),
    gitState: vi.fn(async () => state),
    gitDiff: vi.fn(async () => diff),
    gitReviewDiff: vi.fn(async () => ({
      index: "", workingTree: "", comparison: "", repositoryRevision: "branch-clean",
      baseRevision: "b".repeat(40), headRevision: "a".repeat(40), mergeBaseRevision: "b".repeat(40),
      source: "branch" as const, sourceRevision: "b".repeat(40)
    }))
  };
}

function cleanGit() {
  return { repository: true as const, branch: "feature", head: "a".repeat(40), dirty: false, changes: [] as Array<{ path: string; index: string; worktree: string }> };
}

function cleanDiff() {
  return { index: "", workingTree: "", comparison: "", repositoryRevision: "working-clean", headRevision: "a".repeat(40) };
}

function dirtyDiff(file: string, revision: string) {
  return {
    index: "", comparison: "", repositoryRevision: revision, headRevision: "a".repeat(40),
    workingTree: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`
  };
}

function writeWorkspaceFile(root: string, relativePath: string, content: string): void {
  const destination = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, content);
}

function request(attachment?: { readonly kind: "file" | "image"; readonly displayName: string; readonly blob: import("@joko/core").BlobRef }) {
  return {
    sourceSessionId: "source",
    focus: "review the deliverable",
    attachments: attachment === undefined ? [] : [attachment]
  };
}

function buildTextPdf(pages: readonly (string | null)[]): Buffer {
  const objects = ["", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const add = (value: string): number => { objects.push(value); return objects.length; };
  const pageIds = pages.map(text => {
    if (text === null) return add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>");
    const stream = `BT /F1 24 Tf 72 760 Td (${text}) Tj ET`;
    const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    return add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${content} 0 R >>`);
  });
  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  let output = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => { offsets.push(output.length); output += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = output.length;
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) output += `${String(offset).padStart(10, "0")} 00000 n \n`;
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(output, "latin1");
}
