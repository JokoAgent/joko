import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { operationBodyHash, type OperationRecord } from "@joko/store";
import { describe, expect, it, vi } from "vitest";
import type { OrchestratorApplication } from "./application.js";
import { createConnectServices } from "./connect-services.js";

const connection = {
  id: "connection-review",
  name: "Review tests",
  authKeyDigest: "digest",
  state: "active" as const,
  pairedAt: 1,
  revision: 1n
};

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

function application(capabilities: readonly string[], applyGitDiff: (workspaceId: string, input: unknown) => Promise<string>): OrchestratorApplication {
  const store = {
    findOperation: () => undefined,
    listTargets: () => [{ descriptor: { id: "target-review", backendId: "backend-review" }, metadata: { workspaceId: "workspace-review" } }],
    listSessions: () => [],
    listRuns: () => [],
    listQueueItems: () => [],
    getBackend: () => ({ descriptor: { capabilities: new Map(capabilities.map((key) => [key, { key, supported: true }])) } })
  };
  const sessionHost = {
    mutate: async (input: { operationId: string; kind: string; body: unknown; effect?: () => Promise<void>; commit: (value: object) => unknown }) => {
      await input.effect?.();
      const value = input.commit(store);
      return { replayed: false, value, operation: completedRecord(input.operationId, input.kind, input.body, value) };
    }
  };
  return {
    config: { publicOrigin: "https://orchestrator.example.test" },
    store,
    connections: { authenticate: () => connection, fence: () => connection },
    artifacts: {},
    blobTransfers: {},
    artifactRepository: {},
    workspaces: { applyGitDiff },
    workspaceChanges: {},
    sessionHost,
    scheduler: {},
    adapters: [],
    browserActivity: [],
    close: async () => undefined
  } as unknown as OrchestratorApplication;
}

async function submit(app: OrchestratorApplication, value: contract.ApplyWorkspaceDiffHunkMutation): Promise<contract.SubmitOperationResponse> {
  const services = createConnectServices(app);
  return (services.operation.submitOperation as (request: unknown, handlerContext: unknown) => Promise<contract.SubmitOperationResponse>)({
    operationId: `operation-${value.action}-${value.confirmRevert}`,
    connectionId: connection.id,
    mutation: create(contract.OperationMutationSchema, {
      payload: { case: "applyWorkspaceDiffHunk", value }
    })
  }, context());
}

describe("Connect workspace Review mutations", () => {
  it("binds local branch preview and confirmation to the active task, generation, permissions and queue", async () => {
    const caps = ["workspace.diff.local_merge"];
    const app = application(caps, vi.fn());
    const task = { descriptor: { id: "session", targetId: "target-review", backendId: "backend-review", binding: { generation: 1n } } };
    const target = { descriptor: { id: "target-review", trusted: true }, metadata: { workspaceId: "workspace-review" }, revision: 1n };
    let queued = false;
    Object.assign(app.store, {
      listTargets: () => [target], findSession: (id: string) => id === "session" ? task : undefined,
      findSetting: () => undefined, listSessions: () => [task], listQueueItems: () => queued ? [{}] : []
    });
    const localMerge = vi.fn(async (_id: string, branch: string, authorize: () => string, lease?: string) => {
      authorize();
      if (!lease) return { state: "ready", sourceBranch: "task", targetBranch: branch, sourceOid: "s", targetOid: "t",
        commitCount: 1, fileCount: 2, excludesUncommitted: true, lease: "preview" };
      task.descriptor.binding.generation++;
      authorize();
      return { state: "merged" };
    });
    Object.assign(app.workspaces, { localMerge });
    const services = createConnectServices(app);
    const input = { workspaceId: "workspace-review", sessionId: "session", targetBranch: "target" };
    const preview = (sessionId = "session") => services.workspace.previewWorkspaceLocalMerge(
      create(contract.PreviewWorkspaceLocalMergeRequestSchema, { ...input, sessionId }), context() as never);
    await expect(preview()).resolves.toMatchObject({ preview: { state: contract.WorkspaceLocalMergeState.READY, lease: "preview" } });
    await expect(preview("other")).rejects.toMatchObject({ code: Code.PermissionDenied });
    const merge = (lease: string) => services.operation.submitOperation(create(contract.SubmitOperationRequestSchema, {
      operationId: "merge-task", connectionId: connection.id, mutation: {
        payload: { case: "mergeWorkspaceBranch", value: { ...input, lease } }
      }
    }), context() as never);
    await expect(merge("")).rejects.toMatchObject({ code: Code.InvalidArgument });
    queued = true;
    await expect(merge("preview")).rejects.toMatchObject({ code: Code.FailedPrecondition });
    queued = false;
    await expect(merge("preview")).rejects.toMatchObject({ code: Code.Aborted });
    caps.pop();
    await expect(preview()).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(localMerge).toHaveBeenCalledTimes(2);
  });

  it("passes a typed revision-fenced stage request only when its capability is supported", async () => {
    const applyGitDiff = vi.fn(async () => "next-revision");
    const value = create(contract.ApplyWorkspaceDiffHunkMutationSchema, {
      workspaceId: "workspace-review",
      action: contract.WorkspaceDiffAction.STAGE,
      source: contract.GitDiffSource.UNSTAGED,
      target: contract.WorkspaceDiffTarget.HUNK,
      relativePath: "src/review.ts",
      hunkIndex: 2,
      expectedRepositoryRevision: "fence",
      ignoreWhitespace: true
    });
    const response = await submit(application(["workspace.diff.stage"], applyGitDiff), value);
    expect(response.operation?.result?.payload.case).toBe("acknowledgement");
    expect(applyGitDiff).toHaveBeenCalledWith("workspace-review", {
      action: "stage",
      source: "unstaged",
      target: "hunk",
      path: "src/review.ts",
      hunkIndex: 2,
      expectedRepositoryRevision: "fence",
      ignoreWhitespace: true,
      confirmRevert: false
    }, expect.any(Function));
  });

  it("binds changed lines to the explicit side and rechecks capability before applying them", async () => {
    const request = {
      workspaceId: "workspace-review", action: contract.WorkspaceDiffAction.UNSTAGE,
      source: contract.GitDiffSource.STAGED, target: contract.WorkspaceDiffTarget.LINES, relativePath: "a.txt",
      lines: { removedLines: [2], addedLines: [2, 4] }, expectedRepositoryRevision: "fence"
    };
    const value = create(contract.ApplyWorkspaceDiffHunkMutationSchema, request);
    const capabilities = ["workspace.diff.unstage"];
    const apply = vi.fn(async (_id: string, _input: unknown, assertCurrent?: () => void) => {
      capabilities.pop();
      assertCurrent!();
      return "updated";
    });
    const app = application(capabilities, apply);
    await expect(submit(app, value)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(apply).toHaveBeenCalledWith("workspace-review", expect.objectContaining({
      action: "unstage", source: "staged", target: "lines", lines: { removedLines: [2], addedLines: [2, 4] }
    }), expect.any(Function));
    apply.mockClear();
    capabilities.push("workspace.diff.unstage");
    for (const invalid of [
      { lines: {} }, { lines: { addedLines: [0] } }, { lines: { removedLines: [1, 1] } },
      { target: contract.WorkspaceDiffTarget.FILE }, { hunkIndex: 1 }, { source: contract.GitDiffSource.UNSTAGED }
    ]) {
      await expect(submit(app, create(contract.ApplyWorkspaceDiffHunkMutationSchema, { ...request, ...invalid })))
        .rejects.toMatchObject({ code: Code.InvalidArgument });
    }
    expect(apply).not.toHaveBeenCalled();
  });

  it("fails closed when revert is not explicitly confirmed", async () => {
    const applyGitDiff = vi.fn(async () => "next-revision");
    const value = create(contract.ApplyWorkspaceDiffHunkMutationSchema, {
      workspaceId: "workspace-review",
      action: contract.WorkspaceDiffAction.REVERT,
      source: contract.GitDiffSource.UNSTAGED,
      target: contract.WorkspaceDiffTarget.FILE,
      relativePath: "src/review.ts",
      expectedRepositoryRevision: "fence",
      confirmRevert: false
    });
    await expect(submit(application(["workspace.diff.revert"], applyGitDiff), value)).rejects.toMatchObject({
      code: Code.FailedPrecondition
    } satisfies Partial<ConnectError>);
    expect(applyGitDiff).not.toHaveBeenCalled();
  });

  it("does not dispatch a write when the Backend capability is absent", async () => {
    const applyGitDiff = vi.fn(async () => "next-revision");
    const value = create(contract.ApplyWorkspaceDiffHunkMutationSchema, {
      workspaceId: "workspace-review",
      action: contract.WorkspaceDiffAction.UNSTAGE,
      source: contract.GitDiffSource.STAGED,
      target: contract.WorkspaceDiffTarget.FILE,
      relativePath: "src/review.ts",
      expectedRepositoryRevision: "fence"
    });
    const response = await submit(application([], applyGitDiff), value);
    expect(response.operation?.state).toBe(contract.OperationState.FAILED);
    expect(response.operation?.error?.code).toBe("UNSUPPORTED_CAPABILITY");
    expect(response.operation?.error?.message).toContain("workspace.diff.unstage");
    expect(applyGitDiff).not.toHaveBeenCalled();
  });
});
