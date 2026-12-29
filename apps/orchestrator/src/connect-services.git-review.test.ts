import { execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, createHash } from "node:crypto";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { operationBodyHash, type OperationRecord } from "@joko/store";
import { describe, expect, it, vi } from "vitest";
import type { OrchestratorApplication } from "./application.js";
import { createConnectServices, outcomeFromRecord, parseWorkspaceDiff } from "./connect-services.js";
import { mkdtemp } from "./test-paths.js";
import { selectDiffFilePatch, selectDiffHunkPatch, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES, WorkspaceService } from "./workspace-service.js";

const connection = {
  id: "connection-git-review",
  name: "Git Review tests",
  authKeyDigest: "digest",
  state: "active" as const,
  pairedAt: 1,
  revision: 1n
};
const imageWorkspace = { id: "workspace-review", root: "/project", displayName: "Review", trusted: true };

function context(): unknown {
  return { requestHeader: new Headers({ authorization: "Bearer review-test" }), signal: new AbortController().signal };
}

function completedRecord(id: string, kind: string, body: unknown, response: unknown): OperationRecord<unknown> {
  return {
    id,
    connectionId: connection.id,
    kind,
    body,
    bodyHash: operationBodyHash(body),
    completionMode: "external_effect",
    status: "completed",
    response,
    createdAt: 1,
    updatedAt: 2,
    revision: 1n
  };
}

function application(input: {
  readonly workspaces: WorkspaceService | Record<string, unknown>;
  readonly capabilities?: readonly string[];
  readonly trace?: string[];
  readonly ingestBytes?: (bytes: Uint8Array, options?: object) => Promise<object>;
  readonly sessions?: readonly object[];
  readonly activeRuns?: (sessionId: string) => readonly object[];
  readonly queueItems?: (sessionId: string) => readonly object[];
  readonly onClaim?: () => void;
}): OrchestratorApplication {
  const trace = input.trace ?? [];
  const capabilities = input.capabilities ?? [
    "workspace.diff",
    "workspace.diff.sources",
    "workspace.diff.image_preview",
    "workspace.diff.commit",
    "workspace.diff.push"
  ];
  const store = {
    findOperation: () => undefined,
    findSetting: () => undefined,
    listTargets: () => [{ descriptor: { id: "target-review", backendId: "backend-review" }, metadata: { workspaceId: "workspace-review" } }],
    getBackend: () => ({ descriptor: { capabilities: new Map(capabilities.map((key) => [key, { key, supported: true }])) } }),
    listSessions: () => input.sessions ?? [],
    listRuns: ({ sessionId }: { readonly sessionId: string }) => input.activeRuns?.(sessionId) ?? [],
    listQueueItems: ({ sessionId }: { readonly sessionId: string }) => input.queueItems?.(sessionId) ?? []
  };
  const sessionHost = {
    mutate: async (mutation: { operationId: string; kind: string; body: unknown; effect?: () => Promise<void>; commit: (value: object) => unknown }) => {
      trace.push("claimed");
      input.onClaim?.();
      await mutation.effect?.();
      const value = mutation.commit(store);
      return { replayed: false, value, operation: completedRecord(mutation.operationId, mutation.kind, mutation.body, value) };
    }
  };
  const ingestBytes = input.ingestBytes ?? (async (bytes: Uint8Array, options?: object) => ({
    id: "blob-review",
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    byteLength: bytes.byteLength,
    mimeType: (options as { mimeType?: string } | undefined)?.mimeType ?? "application/octet-stream",
    fileName: (options as { fileName?: string } | undefined)?.fileName,
    storagePath: "registered-artifact",
    createdAt: 1,
    expiresAt: (options as { expiresAt?: number } | undefined)?.expiresAt
  }));
  return {
    config: { publicOrigin: "https://orchestrator.example.test" },
    store,
    connections: { authenticate: () => connection, fence: () => connection },
    artifacts: { ingestBytes },
    blobTransfers: {},
    artifactRepository: {},
    workspaces: input.workspaces,
    workspaceChanges: {},
    sessionHost,
    scheduler: {},
    adapters: [],
    browserActivity: [],
    close: async () => undefined
  } as unknown as OrchestratorApplication;
}

describe("Connect Git Review contracts", () => {
  it("counts a Git type change once across both patches and keeps an adjacent conflict independent", () => {
    const raw = [
      "diff --cc conflict.ts", "index 1111111,2222222..0000000", "@@@ -1 -1 +1 @@@", "++unresolved",
      "diff --git a/name b/name", "deleted file mode 100644", "index 1111111..0000000",
      "--- a/name", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-old", "-text",
      "diff --git a/name b/name", "new file mode 120000", "index 0000000..2222222",
      "--- /dev/null", "+++ b/name", "@@ -0,0 +1 @@", "+target",
      "diff --git a/other b/other", "old mode 100644", "new mode 100755",
      "diff --git a/vendor b/vendor", "index 1111111..2222222 160000", "@@ -1 +1 @@", "-old pointer", "+next pointer", ""
    ].join("\n");
    const read = (options = {}) => parseWorkspaceDiff("project", raw, contract.GitDiffSource.STAGED, options);
    const full = read();
    expect(full.files.map(file => file.relativePath)).toEqual(["conflict.ts", "name", "other", "vendor"]);
    expect(full.files[0]).toMatchObject({ status: contract.GitFileStatus.CONFLICTED, hunks: [] });
    expect(full.files[1]).toMatchObject({ oldMode: "100644", newMode: "120000", status: contract.GitFileStatus.MODIFIED });
    expect(full.files[1]!.hunks.flatMap(h => h.lines.map(line => line.text))).toEqual(["old", "text", "target"]);
    expect(full.files[2]).toMatchObject({ oldMode: "100644", newMode: "100755" });
    expect(full.files[3]).toMatchObject({ oldMode: "160000", newMode: "160000" });
    expect(read({ maxSingleFileLines: 2 })).toMatchObject({ totalFileCount: 4, omittedFileCount: 1, omittedLineCount: 3 });
    expect(read({ hardMaxFiles: 1 })).toMatchObject({ totalFileCount: 4, omittedFileCount: 3, omittedLineCount: 5 });
    const pair = raw.slice(raw.indexOf("diff --git a/name"), raw.indexOf("diff --git a/other"));
    expect(selectDiffFilePatch(pair, "name")).toBe(pair);
    expect(() => selectDiffFilePatch(pair, "other")).toThrow(/ambiguous/u);
    expect(() => selectDiffFilePatch(pair.replace("b/name", "b/another"), "name")).toThrow(/ambiguous/u);
    expect(() => selectDiffFilePatch(pair + pair, "name")).toThrow(/ambiguous/u);
    expect(() => selectDiffHunkPatch(raw.slice(raw.indexOf("diff --git a/vendor")), 0)).toThrow(/whole-file/u);
  });

  it("unstages only a complete Git type change and leaves adjacent paths and working bytes intact", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-review-type-"));
    const workspaces = new WorkspaceService();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" }).trim();
    try {
      git("init", "--quiet");
      git("config", "core.autocrlf", "false");
      const path = "notes diff --git item";
      await writeFile(join(root, path), "regular file\n");
      git("add", "--", path);
      git("-c", "user.name=Review Test", "-c", "user.email=review@example.test", "commit", "--quiet", "-m", "base");
      await writeFile(join(root, "adjacent"), "target");
      git("add", "adjacent");
      const oid = git("rev-parse", ":adjacent");
      git("update-index", "--cacheinfo", `120000,${oid},${path}`);
      await workspaces.register({ id: "ws", root, displayName: "Review", trusted: true });
      const services = createConnectServices(application({ workspaces }));
      const { diff } = await services.workspace.getWorkspaceDiff(create(contract.GetWorkspaceDiffRequestSchema, {
        workspaceId: "ws", source: contract.GitDiffSource.STAGED, relativePaths: [path]
      }), context() as never);
      if (!diff?.repositoryRevision || !diff.files) throw new Error("Missing Git type change or repository revision.");
      expect(diff.files).toHaveLength(1);
      expect(diff.files[0]).toMatchObject({ relativePath: path, oldMode: "100644", newMode: "120000" });
      const input = { source: "staged", path, action: "unstage", expectedRepositoryRevision: diff.repositoryRevision } as const;
      await expect(workspaces.applyGitDiff("ws", { ...input, target: "hunk", hunkIndex: 0 })).rejects.toMatchObject({ kind: "unsupported" });
      expect(git("rev-parse", ":" + path)).toBe(oid);
      await workspaces.applyGitDiff("ws", { ...input, target: "file" });
      expect(git("diff", "--cached", "--name-only")).toBe("adjacent");
      expect(git("show", ":" + path)).toBe("regular file");
      expect(git("diff", "--", path)).toBe("");
    } finally {
      await workspaces.close();
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it.each([
    { path: "space name.txt", binary: false },
    { path: "preview-🧪.bin", binary: true }
  ])("shows and stages the original filename for $path", async ({ path, binary }) => {
    const root = await mkdtemp(join(tmpdir(), "joko-connect-review-path-"));
    const workspaces = new WorkspaceService();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" });
    try {
      git("init", "--quiet");
      git("config", "core.autocrlf", "false");
      if (!binary) {
        await writeFile(join(root, path), "old\n");
        git("add", "--", path);
      }
      git("-c", "user.name=Review Test", "-c", "user.email=review@example.test", "commit", "--quiet", "--allow-empty", "-m", "base");
      await writeFile(join(root, path), binary ? Buffer.alloc(WORKSPACE_TEXT_FILE_MAXIMUM_BYTES + 1) : "new\n");
      await workspaces.register({ id: "workspace-review", root, displayName: "Review", trusted: true });
      const services = createConnectServices(application({ workspaces, capabilities: ["workspace.diff", "workspace.diff.sources", "workspace.diff.stage"] }));
      const workspace = create(contract.GetWorkspaceDiffRequestSchema, {
        workspaceId: "workspace-review", source: contract.GitDiffSource.UNSTAGED
      });
      const { diff } = await services.workspace.getWorkspaceDiff(workspace, context() as never);
      expect(diff?.files).toMatchObject([{ relativePath: path, oldRelativePath: path, binary }]);
      const file = diff?.files?.[0];
      if (diff === undefined || file === undefined) throw new Error("Git Review did not return the expected file diff.");
      expect(file.hunks).toHaveLength(binary ? 0 : 1);

      const result = await services.operation.submitOperation(create(contract.SubmitOperationRequestSchema, {
        operationId: "stage-review-path",
        connectionId: connection.id,
        mutation: create(contract.OperationMutationSchema, {
          payload: { case: "applyWorkspaceDiffHunk", value: create(contract.ApplyWorkspaceDiffHunkMutationSchema, {
            workspaceId: workspace.workspaceId, source: workspace.source,
            action: contract.WorkspaceDiffAction.STAGE, target: contract.WorkspaceDiffTarget.FILE,
            relativePath: file.relativePath, expectedRepositoryRevision: diff.repositoryRevision
          }) }
        })
      }), context() as never);
      expect(result.operation?.result?.payload?.case).toBe("acknowledgement");
      expect(git("diff", "--cached", "--name-only", "-z")).toBe(`${path}\0`);
      expect(git("diff", "--name-only", "-z")).toBe("");
    } finally {
      await workspaces.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("stages the visible and hidden whitespace changes when Review stages the entire file", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-connect-review-whitespace-"));
    const workspaces = new WorkspaceService();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" });
    const path = "notes.txt";
    const middle = Array.from({ length: 50 }, (_, index) => `stable line ${index + 1}`).join("\n");
    const before = `state: old\n${middle}\n  indented\n`;
    const after = `state: current\n${middle}\n    indented\n`;
    try {
      git("init", "--quiet");
      git("config", "core.autocrlf", "false");
      git("config", "diff.context", "3");
      await writeFile(join(root, path), before);
      git("add", "--", path);
      git("-c", "user.name=Review Test", "-c", "user.email=review@example.test", "commit", "--quiet", "-m", "base");
      await writeFile(join(root, path), after);
      await workspaces.register({ id: "workspace-review", root, displayName: "Review", trusted: true });
      const services = createConnectServices(application({ workspaces, capabilities: ["workspace.diff", "workspace.diff.sources", "workspace.diff.stage"] }));
      const request = create(contract.GetWorkspaceDiffRequestSchema, {
        workspaceId: "workspace-review", source: contract.GitDiffSource.UNSTAGED, ignoreWhitespace: true
      });
      const { diff } = await services.workspace.getWorkspaceDiff(request, context() as never);
      const file = diff?.files?.[0];
      if (diff === undefined || file === undefined) throw new Error("The filtered change is missing from Review.");
      expect(file.relativePath).toBe(path);
      expect(file.hunks).toHaveLength(1);

      const result = await services.operation.submitOperation(create(contract.SubmitOperationRequestSchema, {
        operationId: "stage-complete-file",
        connectionId: connection.id,
        mutation: create(contract.OperationMutationSchema, {
          payload: { case: "applyWorkspaceDiffHunk", value: create(contract.ApplyWorkspaceDiffHunkMutationSchema, {
            workspaceId: request.workspaceId, source: request.source, ignoreWhitespace: true,
            action: contract.WorkspaceDiffAction.STAGE, target: contract.WorkspaceDiffTarget.FILE,
            relativePath: file.relativePath, expectedRepositoryRevision: diff.repositoryRevision
          }) }
        })
      }), context() as never);
      expect(result.operation?.result?.payload?.case).toBe("acknowledgement");
      expect(git("show", `:${path}`)).toBe(after);
      expect(git("diff", "--", path)).toBe("");
    } finally {
      await workspaces.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("acknowledges staging a binary file after the combined literal patches exceed the process read cap", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-connect-review-large-index-"));
    const workspaces = new WorkspaceService();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, maxBuffer: 48 * 1024 * 1024 });
    const existing = ["b1.bin", "b2.bin"];
    const added = "c.bin";
    const paths = [...existing, added];
    const mib = 1024 * 1024;
    try {
      git("init", "--quiet");
      git("-c", "user.name=Review Test", "-c", "user.email=review@example.test", "commit", "--quiet", "--allow-empty", "-m", "base");
      for (const [index, path] of paths.entries()) {
        const cipher = createCipheriv("aes-256-ctr", Buffer.alloc(32), Buffer.alloc(16, index + 1));
        const bytes = Buffer.concat([cipher.update(Buffer.alloc((path === added ? 9 : 10) * mib)), cipher.final()]);
        bytes[0] = 0;
        await writeFile(join(root, path), bytes);
      }
      git("add", "--", ...existing);
      const patchBytesBefore = git("diff", "--binary", "--cached").byteLength;
      expect(patchBytesBefore).toBeLessThan(32 * mib);
      await workspaces.register({ id: "workspace-review", root, displayName: "Review", trusted: true });
      const services = createConnectServices(application({ workspaces, capabilities: ["workspace.diff", "workspace.diff.sources", "workspace.diff.stage"] }));
      const request = create(contract.GetWorkspaceDiffRequestSchema, {
        workspaceId: "workspace-review", source: contract.GitDiffSource.UNSTAGED
      });
      const { diff } = await services.workspace.getWorkspaceDiff(request, context() as never);
      if (diff === undefined) throw new Error("Review did not return an unstaged diff.");
      expect(diff.files).toMatchObject([{ relativePath: added, binary: true, hunks: [] }]);

      const result = await services.operation.submitOperation(create(contract.SubmitOperationRequestSchema, {
        operationId: "stage-binary-with-large-index",
        connectionId: connection.id,
        mutation: create(contract.OperationMutationSchema, {
          payload: { case: "applyWorkspaceDiffHunk", value: create(contract.ApplyWorkspaceDiffHunkMutationSchema, {
            workspaceId: request.workspaceId, source: request.source,
            action: contract.WorkspaceDiffAction.STAGE, target: contract.WorkspaceDiffTarget.FILE,
            relativePath: added, expectedRepositoryRevision: diff.repositoryRevision
          }) }
        })
      }), context() as never);
      expect(result.operation?.result?.payload?.case).toBe("acknowledgement");
      const patchBytesAfter = git("diff", "--binary", "--cached").byteLength;
      expect(patchBytesAfter).toBeGreaterThan(32 * mib);
      console.info(`Literal Git index patches grew from ${patchBytesBefore} to ${patchBytesAfter} bytes.`);
      expect(git("rev-parse", `:${added}`).toString()).toBe(git("hash-object", "--no-filters", "--", added).toString());

      const { diff: staged } = await services.workspace.getWorkspaceDiff(create(contract.GetWorkspaceDiffRequestSchema, {
        workspaceId: request.workspaceId, source: contract.GitDiffSource.STAGED
      }), context() as never);
      expect(staged?.files).toMatchObject(paths.map(path => ({ relativePath: path, binary: true, hunks: [] })));
      const { diff: unstaged } = await services.workspace.getWorkspaceDiff(request, context() as never);
      expect(unstaged?.files).toEqual([]);
      expect(staged?.repositoryRevision).toBe(unstaged?.repositoryRevision);
      expect(staged?.repositoryRevision).not.toBe(diff.repositoryRevision);
    } finally {
      await workspaces.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 45_000);

  it.skipIf(process.platform === "win32")("stages a local symbolic link as an index entry without staging its target", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-connect-review-symlink-"));
    const root = join(directory, "repository");
    const workspaces = new WorkspaceService();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" });
    const path = "guide-link.txt";
    const outside = "sibling-link.txt";
    try {
      await mkdir(root);
      git("init", "--quiet");
      git("config", "core.symlinks", "true");
      await writeFile(join(root, "guide.txt"), "Original guide contents.\n");
      git("add", "--", "guide.txt");
      git("-c", "user.name=Review Test", "-c", "user.email=review@example.test", "commit", "--quiet", "-m", "base");
      await writeFile(join(directory, "sibling.txt"), "Another workspace.\n");
      await symlink("guide.txt", join(root, path));
      await symlink("../sibling.txt", join(root, outside));
      await workspaces.register({ id: "workspace-review", root, displayName: "Review", trusted: true });
      const services = createConnectServices(application({ workspaces, capabilities: [
        "workspace.diff", "workspace.diff.sources", "workspace.diff.stage", "workspace.diff.revert"
      ] }));
      const request = create(contract.GetWorkspaceDiffRequestSchema, {
        workspaceId: "workspace-review", source: contract.GitDiffSource.UNSTAGED
      });
      const { diff } = await services.workspace.getWorkspaceDiff(request, context() as never);
      if (diff === undefined) throw new Error("Review did not return an unstaged diff.");
      expect(diff.files).toMatchObject([path, outside].map(relativePath => ({ relativePath, binary: true, hunks: [] })));

      const mutate = (relativePath: string, action: contract.WorkspaceDiffAction) => services.operation.submitOperation(
        create(contract.SubmitOperationRequestSchema, {
          operationId: `symlink-review-${action}-${relativePath}`,
          connectionId: connection.id,
          mutation: create(contract.OperationMutationSchema, {
            payload: { case: "applyWorkspaceDiffHunk", value: create(contract.ApplyWorkspaceDiffHunkMutationSchema, {
              workspaceId: request.workspaceId, source: request.source, action, target: contract.WorkspaceDiffTarget.FILE,
              relativePath, expectedRepositoryRevision: diff.repositoryRevision, confirmRevert: true
            }) }
          })
        }), context() as never);
      await expect(mutate(outside, contract.WorkspaceDiffAction.STAGE)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(mutate(path, contract.WorkspaceDiffAction.REVERT)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      const result = await mutate(path, contract.WorkspaceDiffAction.STAGE);
      expect(result.operation?.result?.payload?.case).toBe("acknowledgement");
      expect(git("ls-files", "--stage", "--", path)).toMatch(/^120000 [a-f0-9]{40,64} 0\tguide-link\.txt\n$/u);
      expect(git("show", `:${path}`)).toBe("guide.txt");
      expect(git("diff", "--cached", "--name-only", "-z")).toBe(`${path}\0`);
      expect(git("status", "--porcelain=v1", "-z", "--", outside)).toBe(`?? ${outside}\0`);
    } finally {
      await workspaces.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("lists the conflicted file in a real combined diff without treating it as an ordinary hunk", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-connect-review-conflict-"));
    const workspaces = new WorkspaceService();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" });
    const path = "conflict.txt";
    try {
      git("init", "--quiet", "-b", "main");
      git("config", "user.name", "Review Test");
      git("config", "user.email", "review@example.test");
      git("config", "core.autocrlf", "false");
      await writeFile(join(root, path), "base\n");
      git("add", "--", path);
      git("commit", "--quiet", "-m", "base");
      git("switch", "--quiet", "-c", "other");
      await writeFile(join(root, path), "other\n");
      git("commit", "--quiet", "-am", "other");
      git("switch", "--quiet", "main");
      await writeFile(join(root, path), "main\n");
      git("commit", "--quiet", "-am", "main");
      expect(spawnSync("git", ["merge", "other"], { cwd: root, windowsHide: true }).status).toBe(1);
      expect(git("diff", "--binary")).toContain(`diff --cc ${path}\n`);

      await workspaces.register({ id: "workspace-review", root, displayName: "Review", trusted: true });
      const services = createConnectServices(application({ workspaces }));
      const { diff } = await services.workspace.getWorkspaceDiff(create(contract.GetWorkspaceDiffRequestSchema, {
        workspaceId: "workspace-review", source: contract.GitDiffSource.UNSTAGED
      }), context() as never);
      expect(diff?.files).toMatchObject([{
        relativePath: path, status: contract.GitFileStatus.CONFLICTED, source: contract.GitDiffSource.UNSTAGED, hunks: []
      }]);
      await expect(workspaces.gitState("workspace-review")).resolves.toMatchObject({ unmerged: true, operationInProgress: true });
    } finally {
      await workspaces.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps commit, branch, staged, and unstaged sources typed and rejects change-set sources as Git layers", async () => {
    const gitReviewDiff = vi.fn(async () => ({
      index: "",
      workingTree: "",
      comparison: "diff --git \"a/space name.txt\" \"b/space name.txt\"\n--- \"a/space name.txt\"\n+++ \"b/space name.txt\"\n@@ -1 +1 @@\n-a\n+b\n",
      repositoryRevision: "repo-fence",
      baseRevision: "a".repeat(40),
      headRevision: "b".repeat(40),
      mergeBaseRevision: "a".repeat(40),
      source: "commit" as const,
      sourceRevision: "b".repeat(40),
      pushTarget: { remote: "team/upstream", remoteRef: "refs/heads/published/topic", hasUpstream: true }
    }));
    const services = createConnectServices(application({ workspaces: { gitReviewDiff } }));
    const response = await services.workspace.getWorkspaceDiff(create(contract.GetWorkspaceDiffRequestSchema, {
      workspaceId: "workspace-review",
      source: contract.GitDiffSource.COMMIT,
      sourceRevision: "HEAD"
    }), context() as never);
    expect(response.diff).toMatchObject({
      source: contract.GitDiffSource.COMMIT,
      sourceRevision: "b".repeat(40),
      repositoryRevision: "repo-fence",
      pushTarget: { remote: "team/upstream", remoteRef: "refs/heads/published/topic", hasUpstream: true }
    });
    expect(response.diff?.files?.[0]?.source).toBe(contract.GitDiffSource.COMMIT);
    expect(response.diff?.files?.[0]?.relativePath).toBe("space name.txt");
    expect(gitReviewDiff).toHaveBeenCalledWith("workspace-review", expect.objectContaining({ source: "commit", sourceRevision: "HEAD" }));

    await expect(services.workspace.getWorkspaceDiff(create(contract.GetWorkspaceDiffRequestSchema, {
      workspaceId: "workspace-review",
      source: contract.GitDiffSource.LAST_TURN
    }), context() as never)).rejects.toMatchObject({ code: Code.FailedPrecondition } satisfies Partial<ConnectError>);
  });

  it("returns a typed warning when a missing branch base safely falls back", async () => {
    const gitReviewDiff = vi.fn(async () => ({
      index: "",
      workingTree: "",
      comparison: "",
      repositoryRevision: "branch-fence",
      baseRevision: "a".repeat(40),
      headRevision: "b".repeat(40),
      mergeBaseRevision: "a".repeat(40),
      source: "branch" as const,
      sourceRevision: "a".repeat(40),
      requestedBaseRef: "missing-base",
      resolvedBaseRef: "main",
      branchBaseWarning: {
        kind: "requested_base_missing" as const,
        requestedBaseRef: "missing-base",
        resolvedBaseRef: "main"
      }
    }));
    const services = createConnectServices(application({ workspaces: { gitReviewDiff } }));
    const response = await services.workspace.getWorkspaceDiff(create(contract.GetWorkspaceDiffRequestSchema, {
      workspaceId: "workspace-review",
      source: contract.GitDiffSource.BRANCH,
      sourceRevision: "missing-base"
    }), context() as never);

    expect(response.diff).toMatchObject({
      sourceRevision: "a".repeat(40),
      requestedBaseRef: "missing-base",
      resolvedBaseRef: "main",
      branchBaseWarning: {
        code: contract.WorkspaceBranchBaseWarningCode.REQUESTED_BASE_MISSING,
        requestedBaseRef: "missing-base",
        resolvedBaseRef: "main"
      }
    });
  });

  it("reports omitted file and line counts in getWorkspaceDiff and permits on-demand single-file loads up to the single-file limit", async () => {
    const bigLines = Array.from({ length: 10_000 }, (_, index) => `+line ${index}`).join("\n");
    const bigFilePatch = [
      "diff --git a/src/large.ts b/src/large.ts",
      "--- a/src/large.ts",
      "+++ b/src/large.ts",
      "@@ -1,0 +1,10000 @@",
      bigLines
    ].join("\n");
    const smallFilePatch = [
      "diff --git a/src/small.ts b/src/small.ts",
      "--- a/src/small.ts",
      "+++ b/src/small.ts",
      "@@ -1,1 +1,2 @@",
      " const ok = true;",
      "+const more = true;"
    ].join("\n");
    const gitReviewDiff = vi.fn(async (_workspaceId: string, input: { readonly paths?: readonly string[] }) => ({
      index: "",
      workingTree: input.paths?.includes("src/large.ts")
        ? bigFilePatch
        : `${bigFilePatch}\n${smallFilePatch}\n`,
      comparison: "",
      repositoryRevision: "fence-large-1",
      source: "unstaged" as const
    }));
    const services = createConnectServices(application({ workspaces: { gitReviewDiff } }));

    // Initial full diff exceeds the 9,000-line multi-file budget and omits src/large.ts cleanly while keeping src/small.ts.
    const full = await services.workspace.getWorkspaceDiff(create(contract.GetWorkspaceDiffRequestSchema, {
      workspaceId: "workspace-review",
      source: contract.GitDiffSource.UNSTAGED
    }), context() as never);
    expect(full.diff).toMatchObject({
      truncated: true,
      omittedFileCount: 1,
      omittedLineCount: 10_000,
      totalFileCount: 2
    });
    expect(full.diff?.files?.map((file) => ({
      path: file.relativePath,
      hunks: file.hunks?.length ?? 0,
      patchOmitted: file.patchOmitted,
      omittedLineCount: file.omittedLineCount
    }))).toEqual([
      { path: "src/large.ts", hunks: 0, patchOmitted: true, omittedLineCount: 10_000 },
      { path: "src/small.ts", hunks: 1, patchOmitted: undefined, omittedLineCount: undefined }
    ]);

    // On-demand single-file request under the same repository fence honors the 15,000-line single-file limit.
    const single = await services.workspace.getWorkspaceDiff(create(contract.GetWorkspaceDiffRequestSchema, {
      workspaceId: "workspace-review",
      source: contract.GitDiffSource.UNSTAGED,
      relativePaths: ["src/large.ts"],
      expectedRepositoryRevision: "fence-large-1"
    }), context() as never);
    expect(single.diff?.truncated).toBe(false);
    expect(single.diff?.omittedFileCount).toBeUndefined();
    expect(single.diff?.files).toHaveLength(1);
    const loaded = single.diff?.files?.[0];
    expect(loaded?.patchOmitted).toBeUndefined();
    expect(loaded?.hunks?.[0]?.lines).toHaveLength(10_000);
  });

  it("reports omitted file and line counts before materializing oversized single-file text or headings", async () => {
    const path = "diff --git staged-many.txt";
    const prefix = "diff --git a/" + path + " b/" + path + "\nnew file mode 100644\n--- /dev/null\n+++ b/" + path + "\n";
    const wide = "界".repeat(370_000);
    for (const [body, count] of [
      ["@@ -0,0 +1,16000 @@\n" + "+short\n".repeat(16_000), 16_000],
      ["@@ -0,0 +1,2 @@\n+short\n+" + wide + "\n", 2],
      ["@@ -0,0 +1 @@ " + wide + "\n+short\n", 1],
      ["@@ -0,0 +1,4 @@\n" + ("+" + "a".repeat(800_000) + "\n").repeat(4), 4]
    ] as const) {
      const gitReviewDiff = vi.fn(async () => ({
        index: prefix + body, workingTree: "", comparison: "", source: "staged" as const, repositoryRevision: "same"
      }));
      const services = createConnectServices(application({ workspaces: { gitReviewDiff } }));
      const { diff } = await services.workspace.getWorkspaceDiff(create(contract.GetWorkspaceDiffRequestSchema, {
        workspaceId: "workspace-review", source: contract.GitDiffSource.STAGED, relativePaths: [path], expectedRepositoryRevision: "same"
      }), context() as never);
      expect(diff?.truncated).toBe(true);
      expect(diff).toMatchObject({ totalFileCount: 1, omittedFileCount: 1, omittedLineCount: count,
        files: [{ relativePath: path, patchOmitted: true, hunks: [], omittedLineCount: count }] });
    }
  });

  it("materializes raster bytes as a registered expiring INLINE BlobRef", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const ingestBytes = vi.fn(async (value: Uint8Array, options?: object) => ({
      id: "blob-image",
      sha256: `sha256:${createHash("sha256").update(value).digest("hex")}`,
      byteLength: value.byteLength,
      mimeType: "image/png",
      fileName: (options as { fileName?: string }).fileName,
      storagePath: "registered-image",
      createdAt: 10,
      expiresAt: (options as { expiresAt?: number }).expiresAt
    }));
    const readGitDiffImage = vi.fn(async () => ({
      oldImage: { present: false, tooLarge: false },
      newImage: { present: true, tooLarge: false, path: "assets/photo.png", mediaType: "image/png", bytes },
      repositoryRevision: "image-fence"
    }));
    const services = createConnectServices(application({ workspaces: { listRegistrations: () => [imageWorkspace], readGitDiffImage }, ingestBytes }));
    const response = await services.workspace.readWorkspaceDiffImage(create(contract.ReadWorkspaceDiffImageRequestSchema, {
      workspaceId: "workspace-review",
      relativePath: "assets/photo.png",
      source: contract.GitDiffSource.UNSTAGED,
      expectedRepositoryRevision: "image-fence"
    }), context() as never);

    expect(ingestBytes).toHaveBeenCalledWith(bytes, expect.objectContaining({ fileName: "photo.png", mimeType: "image/png" }));
    expect(response.newImage?.image?.blob).toMatchObject({
      blobId: "blob-image",
      mediaType: "image/png",
      disposition: contract.BlobDisposition.INLINE
    });
    expect(response.newImage?.image?.blob?.fileName).not.toContain("assets/");
  });

  it("drops an in-flight Review image after its workspace trust changes during staging", async () => {
    let registration = imageWorkspace;
    const readGitDiffImage = vi.fn(async () => ({
      oldImage: { present: false, tooLarge: false },
      newImage: { present: true, tooLarge: false, path: "photo.png", mediaType: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
      repositoryRevision: "original-commit"
    }));
    let finishIngest!: (record: object) => void;
    const ingestBytes = vi.fn(() => new Promise<object>((resolve) => { finishIngest = resolve; }));
    const services = createConnectServices(application({ workspaces: { listRegistrations: () => [registration], readGitDiffImage }, ingestBytes }));
    const result = services.workspace.readWorkspaceDiffImage(create(contract.ReadWorkspaceDiffImageRequestSchema, {
      workspaceId: registration.id,
      relativePath: "photo.png",
      source: contract.GitDiffSource.COMMIT,
      sourceRevision: "a".repeat(40),
      expectedRepositoryRevision: "original-commit"
    }), context() as never);
    await vi.waitFor(() => expect(ingestBytes).toHaveBeenCalledOnce());
    registration = { ...registration, trusted: false };
    finishIngest({ id: "blob-before-revoke", sha256: `sha256:${"a".repeat(64)}`, byteLength: 4, mimeType: "image/png",
      fileName: "photo.png", createdAt: 1, expiresAt: Date.now() + 60_000 });
    await expect(result).rejects.toMatchObject({ code: Code.Aborted, rawMessage: expect.stringContaining("workspace authority changed") });
    expect(readGitDiffImage).toHaveBeenCalledOnce();
  });

  it("redacts unexpected backend details from public Review errors", async () => {
    const readGitDiffImage = vi.fn(async () => {
      throw new Error("SECRET_IMAGE_BODY C:\\private\\workspace token@example.test");
    });
    const services = createConnectServices(application({ workspaces: { listRegistrations: () => [imageWorkspace], readGitDiffImage } }));
    await expect(services.workspace.readWorkspaceDiffImage(create(contract.ReadWorkspaceDiffImageRequestSchema, {
      workspaceId: "workspace-review",
      relativePath: "photo.png",
      source: contract.GitDiffSource.UNSTAGED,
      expectedRepositoryRevision: "image-fence"
    }), context() as never)).rejects.toMatchObject({
      code: Code.Internal,
      rawMessage: "Workspace Git operation failed."
    } satisfies Partial<ConnectError>);
  });

  it("persists the operation claim before commit/push effects and returns durable NEEDS_FORCE data", async () => {
    const trace: string[] = [];
    const commitGitReview = vi.fn(async () => {
      trace.push("commit-effect");
      return { previousRepositoryRevision: "old", repositoryRevision: "new", headRevision: "a".repeat(40) };
    });
    const pushGitReview = vi.fn(async () => {
      trace.push("push-effect");
      return {
        kind: "needs_force" as const,
        repositoryRevision: "repo-fence",
        headRevision: "a".repeat(40),
        remote: "origin",
        remoteRef: "refs/heads/topic",
        remoteOid: "b".repeat(40),
        ahead: 2,
        behind: 1
      };
    });
    const services = createConnectServices(application({ workspaces: { commitGitReview, pushGitReview }, trace }));
    const commitMutation = create(contract.OperationMutationSchema, {
      payload: {
        case: "commitWorkspaceDiff",
        value: create(contract.CommitWorkspaceDiffMutationSchema, {
          workspaceId: "workspace-review",
          message: "Commit body",
          expectedRepositoryRevision: "repo-fence"
        })
      }
    });
    const committed = await services.operation.submitOperation(create(contract.SubmitOperationRequestSchema, {
      operationId: "operation-review-commit",
      connectionId: connection.id,
      mutation: commitMutation
    }), context() as never);
    expect(trace.slice(0, 2)).toEqual(["claimed", "commit-effect"]);
    expect(committed.operation?.result?.payload).toMatchObject({
      case: "workspaceGitCommit", value: { repositoryRevision: "new", headRevision: "a".repeat(40) }
    });
    expect(outcomeFromRecord(completedRecord("operation-review-commit", "commitWorkspaceDiff", commitMutation, {
      accepted: true, resultCase: "workspaceGitCommit", workspaceGitCommit: { repositoryRevision: "new", headRevision: "a".repeat(40) }
    })).workspaceGitCommit).toEqual({ repositoryRevision: "new", headRevision: "a".repeat(40) });

    const pushMutation = create(contract.OperationMutationSchema, {
      payload: {
        case: "pushWorkspaceBranch",
        value: create(contract.PushWorkspaceBranchMutationSchema, {
          workspaceId: "workspace-review",
          remote: "origin",
          remoteRef: "refs/heads/topic",
          expectedRepositoryRevision: "repo-fence",
          expectedHeadRevision: "a".repeat(40)
        })
      }
    });
    const response = await services.operation.submitOperation(create(contract.SubmitOperationRequestSchema, {
      operationId: "operation-review-push",
      connectionId: connection.id,
      mutation: pushMutation
    }), context() as never);
    expect(trace.slice(2)).toEqual(["claimed", "push-effect"]);
    expect(response.operation?.result?.payload).toMatchObject({
      case: "workspaceGitPush",
      value: {
        outcome: contract.WorkspaceGitPushOutcome.NEEDS_FORCE,
        remoteOid: "b".repeat(40),
        ahead: 2,
        behind: 1
      }
    });

    const confirmedPushMutation = create(contract.OperationMutationSchema, {
      payload: {
        case: "pushWorkspaceBranch",
        value: create(contract.PushWorkspaceBranchMutationSchema, {
          workspaceId: "workspace-review",
          remote: "origin",
          remoteRef: "refs/heads/topic",
          expectedRepositoryRevision: "repo-fence",
          expectedHeadRevision: "a".repeat(40),
          confirmForceWithLease: true,
          expectedRemoteOid: "b".repeat(40)
        })
      }
    });
    await services.operation.submitOperation(create(contract.SubmitOperationRequestSchema, {
      operationId: "operation-review-push-confirmed",
      connectionId: connection.id,
      mutation: confirmedPushMutation
    }), context() as never);
    expect(pushGitReview).toHaveBeenLastCalledWith("workspace-review", expect.objectContaining({
      confirmForceWithLease: true,
      expectedRemoteOid: "b".repeat(40)
    }));
  });

  it("blocks Git mutations for durable active or queued work on any task bound to the workspace Target", async () => {
    const commitGitReview = vi.fn(async () => ({
      previousRepositoryRevision: "old",
      repositoryRevision: "new",
      headRevision: "a".repeat(40)
    }));
    const mutation = create(contract.OperationMutationSchema, {
      payload: {
        case: "commitWorkspaceDiff",
        value: create(contract.CommitWorkspaceDiffMutationSchema, {
          workspaceId: "workspace-review",
          message: "Safe commit",
          expectedRepositoryRevision: "repo-fence"
        })
      }
    });
    const sessions = [{ descriptor: { id: "session-other", targetId: "target-review" } }];

    const activeServices = createConnectServices(application({
      workspaces: { commitGitReview },
      sessions,
      activeRuns: () => [{ descriptor: { id: "run-active", state: "running" } }]
    }));
    await expect(activeServices.operation.submitOperation(create(contract.SubmitOperationRequestSchema, {
      operationId: "operation-review-active-block",
      connectionId: connection.id,
      mutation
    }), context() as never)).rejects.toMatchObject({ code: Code.FailedPrecondition } satisfies Partial<ConnectError>);

    const queuedServices = createConnectServices(application({
      workspaces: { commitGitReview },
      sessions,
      queueItems: () => [{ id: "queue-pending", state: "accepted" }]
    }));
    await expect(queuedServices.operation.submitOperation(create(contract.SubmitOperationRequestSchema, {
      operationId: "operation-review-queue-block",
      connectionId: connection.id,
      mutation
    }), context() as never)).rejects.toMatchObject({ code: Code.FailedPrecondition } satisfies Partial<ConnectError>);
    expect(commitGitReview).not.toHaveBeenCalled();
  });

  it("rechecks workspace activity after the durable operation claim and before the Git effect", async () => {
    let busy = false;
    const trace: string[] = [];
    const commitGitReview = vi.fn();
    const services = createConnectServices(application({
      workspaces: { commitGitReview },
      trace,
      sessions: [{ descriptor: { id: "session-other", targetId: "target-review" } }],
      activeRuns: () => busy ? [{ descriptor: { id: "run-raced", state: "running" } }] : [],
      onClaim: () => { busy = true; }
    }));
    const mutation = create(contract.OperationMutationSchema, {
      payload: {
        case: "commitWorkspaceDiff",
        value: create(contract.CommitWorkspaceDiffMutationSchema, {
          workspaceId: "workspace-review",
          message: "Safe commit",
          expectedRepositoryRevision: "repo-fence"
        })
      }
    });
    await expect(services.operation.submitOperation(create(contract.SubmitOperationRequestSchema, {
      operationId: "operation-review-raced-block",
      connectionId: connection.id,
      mutation
    }), context() as never)).rejects.toMatchObject({ code: Code.FailedPrecondition } satisfies Partial<ConnectError>);
    expect(trace).toEqual(["claimed"]);
    expect(commitGitReview).not.toHaveBeenCalled();
  });
});
