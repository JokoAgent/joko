import { create, type MessageInitShape } from "@bufbuild/protobuf";
import type { Transport } from "@connectrpc/connect";
import {
  GetSnapshotResponseSchema,
  GetSessionWorktreeRemovalPreviewResponseSchema,
  ListTargetWorktreeSourcesResponseSchema,
  NewTaskCheckoutMode,
  OperationState,
  PrepareTargetWorkspaceResponseSchema,
  ProbeTargetWorktreeResponseSchema,
  SnapshotSchema,
  SubmitOperationResponseSchema,
  TaskBatchScopeSchema,
  WatchTaskActivityResponseSchema,
  WorktreeEligibility
} from "@joko/contracts";
import { AskHelpResponseSchema, CreateHelpFeedbackDraftResponseSchema, ListWorktreeRecycleStatusResponseSchema, ControlWorktreeRecycleResponseSchema, WorktreeRecycleState, WorktreeRecycleReason, WorktreeRecycleAction } from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";

import { createOrchestratorGateway } from "./gateway.js";

describe("isolated-workspace gateway", () => {
  it("observes on-demand preferences through activity without holding a per-window stream or accepting another repository", async () => {
    const targetId = "target-1", projectBinding = "d".repeat(64);
    const initial = { projectBinding, revision: "a".repeat(64), sequence: 0n };
    const mode = { ...initial, atRepositoryRoot: true, mode: "on-demand" as const };
    let read = 0;
    const probe = vi.fn(async (method: any, input: any) => {
      expect(input.targetId).toBe(targetId);
      read++;
      const binding = read === 3 ? "e".repeat(64) : projectBinding;
      return response(method, create(ProbeTargetWorktreeResponseSchema, {
        targetId, eligibility: WorktreeEligibility.ELIGIBLE,
        sourcePreference: { ...initial, targetId, projectBinding: binding },
        checkoutDefault: { targetId, projectBinding: binding, atRepositoryRoot: true,
          mode: read === 1 ? NewTaskCheckoutMode.ON_DEMAND : NewTaskCheckoutMode.MAIN,
          revision: read === 1 ? initial.revision : "b".repeat(64), sequence: read === 1 ? 0n : 1n }
      }));
    });
    const transport = transportWithSnapshot(async (method, input) => {
      if (method.localName !== "probeTargetWorktree") throw new Error(method.localName);
      return probe(method, input);
    });
    async function* activity() {
      for (const [revision, worktreePreferencesRevision] of [[1n, 0n], [2n, 0n], [3n, 1n], [4n, 2n]] as const) {
        yield create(WatchTaskActivityResponseSchema, { state: { generation: 1n, revision, worktreePreferencesRevision } });
      }
    }
    vi.mocked(transport.stream).mockImplementation(async method =>
      response(method, method.localName === "watchTaskActivity" ? activity() : idleStream(), true));
    const gateway = createOrchestratorGateway(profile("preferences"), "secret", {}, () => transport);
    const abort = new AbortController();
    try {
      await gateway.connect({ snapshotOnly: true });
      const events = gateway.taskActivity!().watch([], abort.signal)[Symbol.asyncIterator]();
      await events.next();
      const updates = gateway.watchTargetWorktreePreferences(targetId, initial, mode, abort.signal)[Symbol.asyncIterator]();
      const next = updates.next();
      await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
      await events.next();
      expect(probe).toHaveBeenCalledOnce();
      await events.next();
      await expect(next).resolves.toMatchObject({ done: false, value: { checkoutDefault: { mode: "main", sequence: 1n } } });
      expect(probe).toHaveBeenCalledTimes(2);
      // An invalidation can arrive while the form is applying the last value.
      await events.next();
      await expect(updates.next()).rejects.toThrow("original connection");
      expect(probe).toHaveBeenCalledTimes(3);
      expect(vi.mocked(transport.stream).mock.calls.map(([method]) => method.localName)).not.toContain("watchTargetWorktreePreferences");
      await events.return?.();
    } finally { abort.abort(); gateway.disconnect(); }
  });

  it("submits a pinned task only for an explicit selection with its reviewed revision", async () => {
    const submits: unknown[] = [];
    const transport = transportWithSnapshot(async (method, input) => {
      if (method.localName !== "submitOperation") throw new Error(method.localName);
      submits.push(input.mutation);
      return response(method, create(SubmitOperationResponseSchema, {
        operation: { operationId: input.operationId, connectionId: input.connectionId, state: OperationState.SUCCEEDED,
          result: { payload: { case: "acknowledgement", value: { accepted: true } } } }
      }));
    }, [{ sessionId: "pinned", targetId: "target-1", projectId: "target-1", pinned: true, version: { revision: { value: 9n } },
      location: { kind: { case: "serviceNode", value: {} } } }]);
    const gateway = createOrchestratorGateway(profile("selection"), "secret", {}, () => transport);
    await gateway.connect();
    const project = create(TaskBatchScopeSchema, { group: { case: "project", value: { targetId: "target-1", targetRevision: { value: 1n } } } });
    const scope = create(TaskBatchScopeSchema, { group: { case: "selection", value: true } });
    await expect(gateway.archiveSession("pinned", true, "", { scope: project, sessionRevision: 9n })).rejects.toThrow("task changed");
    expect(submits).toHaveLength(0);
    await gateway.archiveSession("pinned", true, "", { scope, sessionRevision: 7n });
    expect(submits).toMatchObject([{
      preconditions: [{ entity: { id: "pinned" }, expectedRevision: { value: 7n } }],
      payload: { case: "archiveSession", value: { sessionId: "pinned", archived: true, taskBatch: scope } }
    }]);
    gateway.disconnect();
  });

  it("rejects ambiguous extra-directory approval before dispatch and preserves the exact service root", async () => {
    const submits: unknown[] = [];
    const transport = transportWithSnapshot(async (method, input) => {
      if (method.localName !== "submitOperation") throw new Error(method.localName);
      submits.push(input.mutation?.payload);
      return response(method, create(SubmitOperationResponseSchema, {
        operation: { operationId: input.operationId, connectionId: input.connectionId, state: OperationState.SUCCEEDED,
          result: { payload: { case: "acknowledgement", value: { accepted: true } } } }
      }));
    });
    const gateway = createOrchestratorGateway(profile("grant"), "secret", {}, () => transport);
    await gateway.connect();
    for (const path of ["/work ", " /work", "/data/../work", "D:\\work ", "D:\\work \\other", "/work\u202e"])
      await expect(gateway.addExtraDirectory("workspace-1", path, "readOnly")).rejects.toThrow("directory path");
    expect(submits).toHaveLength(0);
    for (const path of ["/work/\\notes", "D:/My Work"]) {
      await gateway.addExtraDirectory("workspace-1", path, "readOnly");
      expect(submits.at(-1)).toMatchObject({ case: "addExtraDirectory", value: { workspaceId: "workspace-1", serverPath: path } });
    }
    expect(submits).toHaveLength(2);
    gateway.disconnect();
  });

  it("maps private Help replies and replayable drafts while discarding arbitrary navigation actions", async () => {
    let section = "providers";
    const drafts: unknown[] = [];
    const transport = transportWithSnapshot(async (method, input) => {
      if (method.localName === "askHelp") return response(method, create(AskHelpResponseSchema, { result: { case: "answer", value: { text: "An answer", settingsSection: section } } }));
      if (method.localName === "createHelpFeedbackDraft") { drafts.push(input); return response(method, create(CreateHelpFeedbackDraftResponseSchema, { draftId: "draft-1" })); }
      throw new Error(`Unexpected method ${method.localName}`);
    });
    const gateway = createOrchestratorGateway(profile("help"), "secret", {}, () => transport); await gateway.connect();
    await expect(gateway.askHelp([{ role: "user", content: "Question" }], "en")).resolves.toEqual({ kind: "answer", text: "An answer", settingsSection: "providers" });
    section = "https://example.com";
    await expect(gateway.askHelp([{ role: "user", content: "Question" }], "en")).resolves.toEqual({ kind: "answer", text: "An answer" });
    const draft = { requestId: "request-1", question: "Question", answer: "", title: "Feedback", body: "Missing answer", locale: "en" };
    await expect(gateway.createHelpFeedbackDraft(draft)).resolves.toBe("draft-1");
    expect(drafts).toEqual([draft]); gateway.disconnect();
  });

  it("pages recovery status and sends exact generation controls without accepting another record's receipt", async () => {
    const requests: unknown[] = [];
    const record = { id: "lease", generation: "gen-1", sessionId: "task", displayName: "Task", pathDisplay: "D:/tree", state: WorktreeRecycleState.PAUSED, reason: WorktreeRecycleReason.FAILED, failures: 3, nextAttemptAtMs: 0n };
    let returnedId = "lease";
    const transport = transportWithSnapshot(async (method, input) => {
      if (method.localName === "listWorktreeRecycleStatus") return response(method, create(ListWorktreeRecycleStatusResponseSchema, { records: [record], page: { totalSize: 1n } }));
      if (method.localName === "controlWorktreeRecycle") { requests.push(input); return response(method, create(ControlWorktreeRecycleResponseSchema, { record: { ...record, id: returnedId, generation: "gen-2", state: WorktreeRecycleState.KEPT, reason: WorktreeRecycleReason.KEPT } })); }
      throw new Error(`Unexpected method ${method.localName}`);
    });
    const gateway = createOrchestratorGateway(profile("recycle"), "secret", {}, () => transport); await gateway.connect();
    const [row] = await gateway.listWorktreeRecycleStatus();
    expect(row).toEqual({ id: "lease", generation: "gen-1", sessionId: "task", displayName: "Task", pathDisplay: "D:/tree", state: "paused", reason: "failed", failures: 3, nextAttemptAt: 0 });
    await expect(gateway.controlWorktreeRecycle({ id: row!.id, generation: row!.generation }, "keep")).resolves.toMatchObject({ generation: "gen-2", state: "kept" });
    expect(requests).toEqual([{ id: "lease", generation: "gen-1", action: WorktreeRecycleAction.KEEP }]);
    returnedId = "another-lease";
    await expect(gateway.controlWorktreeRecycle(row!, "retry")).rejects.toThrow("another record"); gateway.disconnect();
  });

  it("prepares only the requested Target workspace revision", async () => {
    const requests: unknown[] = [];
    let returnedTargetId = "target-1";
    const transport = transportWithSnapshot(async (method, input) => {
      if (method.localName !== "prepareTargetWorkspace") throw new Error(`Unexpected method: ${method.localName}`);
      requests.push(input);
      return response(method, create(PrepareTargetWorkspaceResponseSchema, {
        workspace: {
          workspaceId: "workspace-1",
          targetId: returnedTargetId,
          displayName: "Workspace",
          serverPathDisplay: "D:\\workspace",
          location: { kind: { case: "serviceNode", value: {} } },
          version: { revision: { value: 1n } }
        }
      }));
    });
    const gateway = createOrchestratorGateway(profile("workspace-prepare"), "secret", {}, () => transport);
    await gateway.connect();

    await expect(gateway.prepareTargetWorkspace("target-1", 1n)).resolves.toBeUndefined();
    expect(requests).toEqual([{ targetId: "target-1", expectedTargetRevision: { value: 1n } }]);
    returnedTargetId = "different-target";
    await expect(gateway.prepareTargetWorkspace("target-1", 1n)).rejects.toThrow("different project workspace revision");
    gateway.disconnect();
  });

  it("keeps Git-not-found distinct from an unavailable worktree service", async () => {
    const transport = transportWithSnapshot(async (method) => response(method, create(ProbeTargetWorktreeResponseSchema, {
      targetId: "target-1",
      eligibility: WorktreeEligibility.GIT_NOT_FOUND,
      canRefreshRemote: false
    })));
    const gateway = createOrchestratorGateway(profile("worktree-git-missing"), "secret", {}, () => transport);
    await gateway.connect();

    await expect(gateway.probeTargetWorktree("target-1")).resolves.toEqual({
      targetId: "target-1",
      eligibility: "gitNotFound",
      canRefreshRemote: false
    });
    gateway.disconnect();
  });

  it("maps an exact Session removal preview and rejects contradictory identities", async () => {
    let preview = create(GetSessionWorktreeRemovalPreviewResponseSchema, {
      sessionId: "session-1",
      hasWorktree: true, gitOperation: true,
      dirty: true,
      activeBoundScheduleCount: 1,
      activeBoundScheduleNames: ["Nightly"],
      archiveConfirmation: "a".repeat(64)
    });
    const requests: unknown[] = [];
    const transport = transportWithSnapshot(async (method, input) => {
      if (method.localName !== "getSessionWorktreeRemovalPreview") {
        throw new Error(`Unexpected method: ${method.localName}`);
      }
      requests.push(input);
      return response(method, preview);
    });
    const gateway = createOrchestratorGateway(profile("worktree-removal"), "secret", {}, () => transport);
    await gateway.connect();

    await expect(gateway.getSessionWorktreeRemovalPreview("session-1")).resolves.toEqual({
      hasWorktree: true, gitOperation: true,
      dirty: true,
      activeBoundScheduleCount: 1,
      activeBoundScheduleNames: ["Nightly"],
      archiveConfirmation: "a".repeat(64)
    });
    expect(requests).toEqual([{ sessionId: "session-1" }]);

    preview = create(GetSessionWorktreeRemovalPreviewResponseSchema, {
      sessionId: "session-1", hasWorktree: true, dirty: false, gitOperation: true, archiveConfirmation: "a".repeat(64)
    });
    await expect(gateway.getSessionWorktreeRemovalPreview("session-1")).rejects.toThrow("archive preview is incomplete");

    preview = create(GetSessionWorktreeRemovalPreviewResponseSchema, {
      sessionId: "different-session",
      hasWorktree: true, gitOperation: false,
      dirty: false
    });
    await expect(gateway.getSessionWorktreeRemovalPreview("session-1"))
      .rejects.toThrow("invalid Worktree removal preview");

    preview = create(GetSessionWorktreeRemovalPreviewResponseSchema, {
      sessionId: "session-1",
      hasWorktree: false, gitOperation: false,
      dirty: true
    });
    await expect(gateway.getSessionWorktreeRemovalPreview("session-1"))
      .rejects.toThrow("invalid Worktree removal preview");
    gateway.disconnect();
  });

  it("probes and completely pages only the exact selected Target", async () => {
    const requests: Array<{ readonly method: string; readonly input: unknown }> = [];
    const transport = transportWithSnapshot(async (method, input) => {
      requests.push({ method: method.localName, input });
      if (method.localName === "probeTargetWorktree") {
        return response(method, create(ProbeTargetWorktreeResponseSchema, {
          targetId: "target-1",
          eligibility: WorktreeEligibility.ELIGIBLE,
          repositoryRootDisplay: "D:\\workspace",
          currentBranch: "main",
          headCommit: "0123456789abcdef",
          canRefreshRemote: true
        }));
      }
      if (method.localName === "listTargetWorktreeSources") {
        return response(method, create(ListTargetWorktreeSourcesResponseSchema, input.page?.pageToken === ""
          ? {
              sources: [{ ref: "refs/heads/main", commit: "0123456789abcdef", displayName: "main", current: true }],
              page: { nextPageToken: "source-page-2", totalSize: 2n }
            }
          : {
              sources: [{ ref: "refs/remotes/origin/release", commit: "fedcba9876543210", displayName: "origin/release", remote: true }],
              page: { totalSize: 2n }
            }));
      }
      throw new Error(`Unexpected method: ${method.localName}`);
    });
    const gateway = createOrchestratorGateway(profile("worktree-query"), "secret", {}, () => transport);
    await gateway.connect();
    requests.length = 0;

    await expect(gateway.probeTargetWorktree("target-1")).resolves.toEqual({
      targetId: "target-1",
      eligibility: "eligible",
      repositoryRoot: "D:\\workspace",
      currentBranch: "main",
      headCommit: "0123456789abcdef",
      canRefreshRemote: true
    });
    await expect(gateway.listTargetWorktreeSources("target-1")).resolves.toEqual([
      { ref: "refs/heads/main", commit: "0123456789abcdef", name: "main", remote: false, current: true },
      { ref: "refs/remotes/origin/release", commit: "fedcba9876543210", name: "origin/release", remote: true, current: false }
    ]);
    expect(requests).toEqual([
      { method: "probeTargetWorktree", input: { targetId: "target-1", includeSparseProfiles: true } },
      { method: "listTargetWorktreeSources", input: { targetId: "target-1", page: { pageSize: 500, pageToken: "" } } },
      { method: "listTargetWorktreeSources", input: { targetId: "target-1", page: { pageSize: 500, pageToken: "source-page-2" } } }
    ]);
    gateway.disconnect();
  });

  it("validates the sparse profile on the connected node before dispatch and on the creation receipt", async () => {
    const selection = { id: "code", revision: "a".repeat(64) };
    const catalog = { profiles: [{ selection, label: "Code", summary: "Source", pathCount: 2 }], defaultProfile: "code", unavailable: false };
    let available = false, confirmed = false, onDemandAvailable = false, checkoutPending = false;
    const submits: unknown[] = [];
    const transport = transportWithSnapshot(async (method, input) => {
      if (method.localName === "probeTargetWorktree") {
        expect(input).toEqual({ targetId: "target-1", includeSparseProfiles: true });
        return response(method, create(ProbeTargetWorktreeResponseSchema, {
          targetId: "target-1", eligibility: WorktreeEligibility.ELIGIBLE,
          onDemandAvailable, ...(available ? { sparseProfiles: catalog } : {})
        }));
      }
      if (method.localName === "prepareTargetWorkspace") return response(method, create(PrepareTargetWorkspaceResponseSchema, {
        workspace: { workspaceId: "workspace-1", targetId: input.targetId, displayName: "Project",
          serverPathDisplay: "/project", location: { kind: { case: "serviceNode", value: {} } }, version: { revision: input.expectedTargetRevision } }
      }));
      if (method.localName !== "submitOperation") throw new Error(method.localName);
      submits.push(input.mutation?.payload);
      return response(method, create(SubmitOperationResponseSchema, {
        operation: { operationId: input.operationId, connectionId: input.connectionId, state: OperationState.SUCCEEDED,
          result: { payload: { case: "session", value: {
            sessionId: "scoped", backendId: "pi", targetId: "target-1", nativeBinding: { runtimeGeneration: 1n },
            ...(confirmed ? { worktree: { sparseProfile: selection, checkoutPending } } : {})
          } } } }
      }));
    });
    const gateway = createOrchestratorGateway(profile("worktree-profiles"), "secret", {}, () => transport);
    await gateway.connect();
    const draft = { targetId: "target-1", name: "Code", nativeStart: { kind: "fresh" as const },
      providerId: "", modelId: "", fastMode: false, permissionMode: "ask" as const, planMode: false,
      worktree: { refreshRemote: false, sparseProfile: selection } };
    await expect(gateway.createSession(draft)).rejects.toThrow("unavailable");
    available = true;
    expect((await gateway.probeTargetWorktree("target-1")).sparseProfiles).toEqual(catalog);
    await expect(gateway.createSession({ ...draft, worktree: { refreshRemote: false,
      sparseProfile: { ...selection, revision: "b".repeat(64) } } })).rejects.toThrow("changed");
    expect(submits).toHaveLength(0);
    await expect(gateway.createSession(draft)).rejects.toThrow("confirm");
    confirmed = true;
    await expect(gateway.createSession(draft)).resolves.toEqual({ sessionId: "scoped", generation: 1n });
    expect(submits).toHaveLength(2);
    for (const payload of submits) expect(payload).toMatchObject({
      case: "createSession", value: { useWorktree: true, worktreeSparseProfile: selection }
    });
    const deferred = { ...draft, worktree: { ...draft.worktree, onDemand: true as const } };
    await expect(gateway.createSession(deferred)).rejects.toThrow("unavailable");
    expect(submits).toHaveLength(2);
    onDemandAvailable = true;
    await expect(gateway.createSession(deferred)).rejects.toThrow("confirm");
    checkoutPending = true;
    await expect(gateway.createSession(deferred)).resolves.toEqual({ sessionId: "scoped", generation: 1n });
    expect(submits.at(-1)).toMatchObject({ case: "createSession", value: { useWorktree: true, worktreeOnDemand: true, worktreeSparseProfile: selection } });
    await expect(gateway.createSession(draft)).rejects.toThrow("confirm");
    gateway.disconnect();
  });

  it("submits one fresh-task isolation intent and never silently attaches it to native history", async () => {
    const payloads: any[] = [];
    const workspacePreparations: any[] = [];
    const transport = transportWithSnapshot(async (method, input) => {
      if (method.localName === "prepareTargetWorkspace") {
        workspacePreparations.push(input);
        return response(method, create(PrepareTargetWorkspaceResponseSchema, {
          workspace: {
            workspaceId: "workspace-1",
            targetId: input.targetId,
            displayName: "Workspace",
            serverPathDisplay: "D:\\workspace",
            location: { kind: { case: "serviceNode", value: {} } },
            version: { revision: input.expectedTargetRevision }
          }
        }));
      }
      if (method.localName !== "submitOperation") throw new Error(`Unexpected method: ${method.localName}`);
      payloads.push(input.mutation?.payload);
      return response(method, create(SubmitOperationResponseSchema, {
        operation: {
          operationId: input.operationId,
          connectionId: input.connectionId,
          state: OperationState.SUCCEEDED,
          result: {
            payload: {
              case: "session",
              value: {
                sessionId: "session-isolated",
                backendId: "pi",
                targetId: "target-1",
                displayName: "Isolated",
                location: { kind: { case: "serviceNode", value: {} } },
                nativeBinding: { runtimeGeneration: 1n }
              }
            }
          }
        }
      }));
    });
    const gateway = createOrchestratorGateway(profile("worktree-create"), "secret", {}, () => transport);
    await gateway.connect();

    await expect(gateway.createSession({
      targetId: "target-1",
      name: "Isolated",
      nativeStart: { kind: "fresh" },
      providerId: "",
      modelId: "",
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      worktree: { sourceRef: "refs/remotes/origin/release", refreshRemote: true }
    })).resolves.toEqual({ sessionId: "session-isolated", generation: 1n });
    expect(workspacePreparations).toEqual([{
      targetId: "target-1",
      expectedTargetRevision: { value: 1n }
    }]);
    expect(payloads[0]).toMatchObject({
      case: "createSession",
      value: {
        targetId: "target-1",
        useWorktree: true,
        worktreeSourceRef: "refs/remotes/origin/release",
        refreshWorktreeRemote: true
      }
    });

    await expect(gateway.createSession({
      targetId: "target-1",
      name: "Existing",
      nativeStart: { kind: "attach", reference: "native-existing" },
      providerId: "",
      modelId: "",
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      worktree: { refreshRemote: false }
    })).rejects.toThrow("requires a fresh task");
    expect(payloads).toHaveLength(1);
    gateway.disconnect();
  });
});

function profile(id: string) {
  return { id, deviceId: `device-${id}`, serverId: `server-${id}`, name: "Browser", origin: "https://orchestrator.example" } as const;
}

function transportWithSnapshot(
  handler: (method: any, input: any) => Promise<any>,
  sessions: NonNullable<MessageInitShape<typeof SnapshotSchema>["sessions"]> = []
): Transport {
  return {
    unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
      if (method.localName === "getSnapshot") {
        return response(method, create(GetSnapshotResponseSchema, {
          snapshot: create(SnapshotSchema, {
            generation: 1n,
            sessions,
            resumeCursor: { generation: 1n, sequence: 0n },
            targets: [{
              targetId: "target-1",
              backendId: "pi",
              displayName: "Workspace",
              workspaceId: "workspace-1",
              location: { kind: { case: "serviceNode", value: {} } },
              version: { revision: { value: 1n } }
            }]
          })
        }));
      }
      return handler(method, input);
    }),
    stream: vi.fn(async (method: any) => response(method, idleStream(), true))
  } as unknown as Transport;
}

function response(method: any, message: unknown, stream = false): any {
  return { stream, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
}

async function* idleStream(): AsyncIterable<never> {
  await new Promise<never>(() => undefined);
}
