import { create } from "@bufbuild/protobuf";
import type { Transport } from "@connectrpc/connect";
import {
  GetSnapshotResponseSchema,
  GetGitStatusResponseSchema,
  GetWorkspaceDiffResponseSchema,
  GitFileStatus,
  GitDiffSource,
  OperationState,
  PreviewWorkspaceLocalMergeResponseSchema,
  ReadWorkspaceDiffFileResponseSchema,
  ReadWorkspaceDiffImageResponseSchema,
  SnapshotSchema,
  SubmitOperationResponseSchema,
  WorkspaceBranchBaseWarningCode,
  WorkspaceDiffTarget,
  WorkspaceLocalMergeState,
  WorkspaceGitPushOutcome
} from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { createOrchestratorGateway } from "./gateway.js";

describe("exact Git Review gateway", () => {
  it("reads the current workspace Git status without relying on the lightweight task snapshot", async () => {
    let present = true;
    const transport = transportFor(async (method, input) => {
      expect(method.localName).toBe("getGitStatus");
      expect(input.workspaceId).toBe("workspace-1");
      return response(method, create(GetGitStatusResponseSchema, present ? { git: {
        repository: true, branchName: "feature/local", headCommit: "a".repeat(40), operationInProgress: true,
        changes: [{ relativePath: "elsewhere.txt", indexStatus: GitFileStatus.CONFLICTED }]
      } } : {}));
    });
    const gateway = await connectedGateway(transport);
    await expect(gateway.getWorkspaceGitStatus("workspace-1", new AbortController().signal)).resolves.toEqual({
      repository: true, branch: "feature/local", head: "a".repeat(40), detachedHead: false, operationInProgress: true, unmerged: true
    });
    present = false;
    await expect(gateway.getWorkspaceGitStatus("workspace-1", new AbortController().signal)).rejects.toThrow(/Git status/iu);
    gateway.disconnect();
  });

  it("sends a local merge only after the typed task and branch preview", async () => {
    const request = { workspaceId: "ws", sessionId: "task", targetBranch: "release" };
    const transport = transportFor(async (method, input) => {
      if (method.localName === "previewWorkspaceLocalMerge") {
        expect(input).toMatchObject(request);
        return response(method, create(PreviewWorkspaceLocalMergeResponseSchema, { preview: {
          state: WorkspaceLocalMergeState.READY, sourceBranch: "feature", targetBranch: "release",
          sourceOid: "a", targetOid: "b", commitCount: 2, excludesUncommitted: true, lease: "original"
        } }));
      }
      expect(method.localName).toBe("submitOperation");
      expect(input.mutation?.payload).toMatchObject({ case: "mergeWorkspaceBranch", value: { ...request, lease: "original" } });
      return response(method, create(SubmitOperationResponseSchema, { operation: {
        operationId: input.operationId, state: OperationState.SUCCEEDED, result: { payload: { case: "acknowledgement", value: {} } }
      } }));
    });
    const gateway = await connectedGateway(transport);
    const preview = await gateway.previewWorkspaceLocalMerge("ws", "task", "release");
    expect(preview).toMatchObject({ state: "ready", excludesUncommitted: true, commitCount: 2, lease: "original" });
    if (preview.state !== "ready") throw new Error("Missing local branch preview.");
    await gateway.mergeWorkspaceBranch("ws", "task", "release", preview.lease);
    gateway.disconnect();
  });

  it("round-trips exact source, repository/source/merge fences, text, and authenticated image refs", async () => {
    const transport = transportFor(async (method, input) => {
      if (method.localName === "getWorkspaceDiff") {
        expect(input).toMatchObject({
          workspaceId: "workspace-1",
          source: GitDiffSource.BRANCH,
          sourceRevision: "origin/main",
          expectedRepositoryRevision: "repo-before",
          expectedMergeBaseRevision: "merge-before",
          ignoreWhitespace: true
        });
        return response(method, create(GetWorkspaceDiffResponseSchema, { diff: {
          workspaceId: "workspace-1",
          source: GitDiffSource.BRANCH,
          sourceRevision: "b".repeat(40),
          requestedBaseRef: "origin/main",
          resolvedBaseRef: "origin/trunk",
          branchBaseWarning: {
            code: WorkspaceBranchBaseWarningCode.REQUESTED_BASE_MISSING,
            requestedBaseRef: "origin/main",
            resolvedBaseRef: "origin/trunk"
          },
          repositoryRevision: "repo-1",
          mergeBaseRevision: "merge-1",
          headRevision: "h".repeat(40),
          pushTarget: { remote: "team/upstream", remoteRef: "refs/heads/published/topic", hasUpstream: true },
          files: [{ relativePath: "docs/readme.md", source: GitDiffSource.BRANCH, binary: false }]
        } }));
      }
      if (method.localName === "readWorkspaceDiffFile") {
        expect(input).toMatchObject({
          source: GitDiffSource.BRANCH,
          sourceRevision: "b".repeat(40),
          expectedRepositoryRevision: "repo-1",
          expectedMergeBaseRevision: "merge-1"
        });
        return response(method, create(ReadWorkspaceDiffFileResponseSchema, {
          text: { utf8Text: "# Review\n", languageId: "markdown" },
          repositoryRevision: "repo-1",
          mergeBaseRevision: "merge-1"
        }));
      }
      if (method.localName === "readWorkspaceDiffImage") {
        expect(input).toMatchObject({
          source: GitDiffSource.BRANCH,
          sourceRevision: "b".repeat(40),
          expectedRepositoryRevision: "repo-1",
          expectedMergeBaseRevision: "merge-1"
        });
        return response(method, create(ReadWorkspaceDiffImageResponseSchema, {
          oldImage: { present: true, image: { blob: { blobId: "old-image", mediaType: "image/png" } } },
          newImage: { present: true, image: { blob: { blobId: "new-image", mediaType: "image/png" } } },
          repositoryRevision: "repo-1",
          mergeBaseRevision: "merge-1",
          maximumBytes: 4_194_304n
        }));
      }
      throw new Error(`Unexpected RPC ${method.localName}`);
    });
    const gateway = await connectedGateway(transport);
    const diff = await gateway.getWorkspaceDiff("workspace-1", {
      source: "branch",
      sourceRevision: "origin/main",
      expectedRepositoryRevision: "repo-before",
      expectedMergeBaseRevision: "merge-before",
      ignoreWhitespace: true
    });
    expect(diff).toMatchObject({
      source: "branch",
      sourceRevision: "b".repeat(40),
      requestedBaseRef: "origin/main",
      resolvedBaseRef: "origin/trunk",
      branchBaseWarning: {
        code: "requestedBaseMissing",
        requestedBaseRef: "origin/main",
        resolvedBaseRef: "origin/trunk"
      },
      repositoryRevision: "repo-1",
      mergeBaseRevision: "merge-1"
    });
    expect(diff.pushTarget).toEqual({ remote: "team/upstream", remoteRef: "refs/heads/published/topic", hasUpstream: true });
    const file = diff.files[0]!;
    await expect(gateway.readWorkspaceDiffFile("workspace-1", file, diff)).resolves.toMatchObject({ text: "# Review\n" });
    await expect(gateway.readWorkspaceDiffImage("workspace-1", { ...file, path: "image.png", binary: true }, diff)).resolves.toMatchObject({
      oldImage: { blobId: "old-image" },
      newImage: { blobId: "new-image" },
      maximumBytes: 4_194_304
    });
    gateway.disconnect();
  });

  it("submits side-specific Review line positions with the displayed revision and whitespace mode", async () => {
    const transport = transportFor(async (method, input) => {
      expect(method.localName).toBe("submitOperation");
      expect(input.mutation?.payload).toMatchObject({
        case: "applyWorkspaceDiffHunk", value: { source: GitDiffSource.STAGED, target: WorkspaceDiffTarget.LINES,
          expectedRepositoryRevision: "repo-1", relativePath: "src/lines.ts", ignoreWhitespace: true,
          lines: { removedLines: [1], addedLines: [1, 4] }, confirmRevert: false }
      });
      return operationResponse(method, input.operationId);
    });
    const gateway = await connectedGateway(transport);
    await gateway.applyWorkspaceDiffHunk("workspace-1", {
      action: "unstage", source: "staged", target: "lines", path: "src/lines.ts", expectedRepositoryRevision: "repo-1",
      lines: { removedLines: [1], addedLines: [1, 4] }, ignoreWhitespace: true, confirmRevert: false
    });
    gateway.disconnect();
  });

  it("submits file mutations, commit, and two-stage force-with-lease under distinct operation IDs", async () => {
    const operationIds: string[] = [];
    let pushes = 0;
    const transport = transportFor(async (method, input) => {
      if (method.localName !== "submitOperation") throw new Error(`Unexpected RPC ${method.localName}`);
      operationIds.push(input.operationId);
      const mutation = input.mutation?.payload;
      if (mutation?.case === "applyWorkspaceDiffHunk") {
        expect(mutation.value).toMatchObject({ source: GitDiffSource.UNSTAGED, target: WorkspaceDiffTarget.FILE, expectedRepositoryRevision: "repo-1", confirmRevert: true });
        return operationResponse(method, input.operationId);
      }
      if (mutation?.case === "commitWorkspaceDiff") {
        expect(mutation.value).toMatchObject({ message: "review commit", includeUnstaged: true, expectedRepositoryRevision: "repo-2" });
        return response(method, create(SubmitOperationResponseSchema, { operation: {
          operationId: input.operationId, state: OperationState.SUCCEEDED,
          result: { payload: { case: "workspaceGitCommit", value: { repositoryRevision: "repo-3", headRevision: "a".repeat(40) } } }
        } }));
      }
      if (mutation?.case === "pushWorkspaceBranch") {
        pushes += 1;
        expect(mutation.value.remote).toBe("origin");
        expect(mutation.value.remoteRef).toBe("refs/heads/feature/review");
        if (pushes === 1) {
          expect(mutation.value).toMatchObject({ confirmForceWithLease: false, expectedRemoteOid: "" });
          return operationResponse(method, input.operationId, WorkspaceGitPushOutcome.NEEDS_FORCE);
        }
        expect(mutation.value).toMatchObject({ confirmForceWithLease: true, expectedRemoteOid: "remote-oid" });
        return operationResponse(method, input.operationId, WorkspaceGitPushOutcome.PUSHED);
      }
      throw new Error(`Unexpected mutation ${mutation?.case}`);
    });
    const gateway = await connectedGateway(transport);
    await gateway.applyWorkspaceDiffHunk("workspace-1", {
      action: "revert", source: "unstaged", target: "file", path: "src/a.ts", expectedRepositoryRevision: "repo-1", ignoreWhitespace: false, confirmRevert: true
    });
    await expect(gateway.commitWorkspaceDiff("workspace-1", { message: "review commit", includeUnstaged: true, expectedRepositoryRevision: "repo-2" }))
      .resolves.toEqual({ repositoryRevision: "repo-3", headRevision: "a".repeat(40) });
    const first = await gateway.pushWorkspaceBranch("workspace-1", {
      remote: "origin", remoteRef: "refs/heads/feature/review", expectedRepositoryRevision: "repo-3", expectedHeadRevision: "head-3", confirmForceWithLease: false
    });
    expect(first).toMatchObject({ outcome: "needsForce", remoteOid: "remote-oid", ahead: 2, behind: 1 });
    await expect(gateway.pushWorkspaceBranch("workspace-1", {
      remote: "origin", remoteRef: "refs/heads/feature/review", expectedRepositoryRevision: "repo-4", expectedHeadRevision: "head-4", confirmForceWithLease: true, expectedRemoteOid: first.remoteOid
    })).resolves.toMatchObject({ outcome: "pushed" });
    expect(new Set(operationIds).size).toBe(4);
    expect(operationIds.every((id) => id.length > 0)).toBe(true);
    gateway.disconnect();
  });
});

async function connectedGateway(transport: Transport) {
  const gateway = createOrchestratorGateway({ id: "connection-review", deviceId: "device-test", name: "Review", origin: "https://orchestrator.example" , serverId: "server-test" }, "secret", {}, () => transport);
  await gateway.connect();
  return gateway;
}

function transportFor(handler: (method: any, input: any) => Promise<any>): Transport {
  return {
    unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
      if (method.localName === "getSnapshot") return response(method, create(GetSnapshotResponseSchema, { snapshot: create(SnapshotSchema) }));
      return handler(method, input);
    }),
    stream: vi.fn(async (method: any) => response(method, idleStream(), true))
  } as unknown as Transport;
}

function operationResponse(method: any, operationId: string, pushOutcome?: WorkspaceGitPushOutcome): any {
  return response(method, create(SubmitOperationResponseSchema, { operation: {
    operationId,
    state: OperationState.SUCCEEDED,
    ...(pushOutcome === undefined ? {} : { result: { payload: { case: "workspaceGitPush", value: {
      outcome: pushOutcome,
      remote: "origin",
      remoteRef: "refs/heads/feature/review",
      remoteOid: pushOutcome === WorkspaceGitPushOutcome.NEEDS_FORCE ? "remote-oid" : "",
      ahead: 2,
      behind: 1,
      repositoryRevision: "repo-result",
      headRevision: "head-result"
    } } } })
  } }));
}

function response(method: any, message: unknown, stream = false): any {
  return { stream, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
}

async function* idleStream(): AsyncIterable<never> {
  await new Promise<never>(() => undefined);
}
