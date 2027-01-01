import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { create } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import {
  EntityKind, OperationMutationSchema, OperationState, ProjectArchiveBlocker, RunState, ScheduleSessionMode,
  TargetState, WorktreeEligibility, WorktreeRecycleReason, WorktreeRecycleState,
  type GetProjectArchivePreviewResponse, type GetTaskBatchPreviewResponse, type ProjectArchiveMember
} from "@joko/contracts";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";

import { OrchestratorE2eFixture, waitFor } from "./fixture.js";
import {
  archiveMutation,
  createManualScheduleMutation,
  createSessionMutation,
  pauseQueueMutation,
  pinMutation,
  queueRunIdFrom,
  scheduleIdFrom,
  sendInputMutation,
  sessionIdFrom,
  submit,
  triggerScheduleMutation
} from "./operations.js";

const execFile = promisify(execFileCallback);

describe("managed worktree removal preflight", () => {
  let fixture: OrchestratorE2eFixture | undefined;

  afterEach(async () => {
    await fixture?.close({ removeRoot: true });
    fixture = undefined;
  });

  it.each([
    { archiveMode: "with the original branch preserved", removeBranch: false, keepCheckout: false },
    { archiveMode: "with the original branch deleted", removeBranch: true, keepCheckout: false },
    { archiveMode: "with the original checkout kept", removeBranch: false, keepCheckout: true }
  ])("archives and restores the exact worktree after a service restart $archiveMode", { timeout: 60_000 }, async ({ removeBranch, keepCheckout }) => {
    fixture = await OrchestratorE2eFixture.start();
    await initializeRepository(fixture.workspaceDirectory);
    const paired = await fixture.pair("Worktree preflight owner");
    const backendId = fixture.adapter().id;
    const targetId = fixture.targetId(backendId);

    await expect(fixture.anonymous.worktree.getSessionWorktreeRemovalPreview({
      sessionId: "not-authorized"
    })).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(paired.clients.worktree.probeTargetWorktree({ targetId })).resolves.toMatchObject({
      targetId,
      eligibility: WorktreeEligibility.ELIGIBLE
    });

    const ordinarySessionId = sessionIdFrom(await submit(
      paired.clients.operation,
      paired.connectionId,
      createSessionMutation({ backendId, targetId, displayName: "Ordinary checkout" })
    ));
    await expect(paired.clients.worktree.getSessionWorktreeRemovalPreview({
      sessionId: ordinarySessionId
    })).resolves.toMatchObject({
      sessionId: ordinarySessionId,
      hasWorktree: false, gitOperation: false,
      dirty: false
    });

    const sessionId = sessionIdFrom(await submit(
      paired.clients.operation,
      paired.connectionId,
      createSessionMutation({
        backendId,
        targetId,
        displayName: "Managed checkout",
        useWorktree: true
      })
    ));
    const initialBinding = fixture.application.store.getSession(sessionId).descriptor.worktree;
    if (initialBinding === undefined) throw new Error("Managed task has no worktree binding.");
    const checkout = async (clients: typeof paired.clients, task?: string) => {
      const { snapshot } = await clients.event.getSnapshot(task
        ? { scope: { kind: { case: "session", value: { sessionId: task } } } } : {});
      return snapshot!.workspaces.filter(row => row.workspaceId === initialBinding.workspaceId);
    };
    const expected = [{ targetId, trusted: true, serverPathDisplay: initialBinding.path, location: { kind: { case: "serviceNode" } } }];
    expect(await checkout(paired.clients)).toMatchObject(expected);
    expect(await checkout(paired.clients, sessionId)).toMatchObject(expected);
    expect(await checkout(paired.clients, ordinarySessionId)).toEqual([]);
    const originalHead = (await git(initialBinding.path, ["rev-parse", "HEAD"])).trim();
    expect(initialBinding).toMatchObject({ state: "active" });
    await expect(paired.clients.worktree.getSessionWorktreeRemovalPreview({ sessionId })).resolves.toMatchObject({
      sessionId,
      hasWorktree: true, gitOperation: false,
      dirty: false
    });

    // A real, pending merge may leave the working tree and index identical to HEAD.
    const otherHead = (await git(initialBinding.path, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "same tree"])).trim();
    await git(initialBinding.path, ["merge", "--no-ff", "--no-commit", otherHead]);
    try {
      expect(await git(initialBinding.path, ["status", "--porcelain"])).toBe("");
      await expect(paired.clients.worktree.getSessionWorktreeRemovalPreview({ sessionId })).resolves.toMatchObject({
        sessionId, hasWorktree: true, dirty: true, gitOperation: true
      });
      expect((await git(initialBinding.path, ["rev-parse", "MERGE_HEAD"])).trim()).toBe(otherHead);
    } finally {
      await git(initialBinding.path, ["merge", "--abort"]);
    }
    expect((await git(initialBinding.path, ["rev-parse", "HEAD"])).trim()).toBe(originalHead);

    const trackedPath = join(initialBinding.path, "README.md");
    const untrackedPath = join(initialBinding.path, "recovery-note.txt");
    const keepPath = join(initialBinding.path, ".worktree-keep");
    await writeFile(trackedPath, "staged worktree content\n", "utf8");
    await git(initialBinding.path, ["add", "README.md"]);
    await writeFile(trackedPath, "unstaged worktree content\n", "utf8");
    await writeFile(untrackedPath, "untracked worktree content\n", "utf8");
    if (keepCheckout) await writeFile(keepPath, "Keep this checkout\n", "utf8");
    await expect(paired.clients.worktree.getSessionWorktreeRemovalPreview({ sessionId })).resolves.toMatchObject({
      sessionId,
      hasWorktree: true, gitOperation: false,
      dirty: true
    });

    const archived = await submit(
      paired.clients.operation,
      paired.connectionId,
      archiveMutation(sessionId, true)
    );
    expect(archived.state).toBe(OperationState.SUCCEEDED);
    expect(await checkout(paired.clients)).toEqual([]);
    expect(await checkout(paired.clients, sessionId)).toEqual([]);
    expect(fixture.application.store.getSession(sessionId).descriptor).toMatchObject({
      archived: true,
      worktree: { leaseId: initialBinding.leaseId, path: initialBinding.path, state: "preserved" }
    });
    if (keepCheckout) {
      expect(await readFile(keepPath, "utf8")).toBe("Keep this checkout\n");
      expect(await readFile(untrackedPath, "utf8")).toBe("untracked worktree content\n");
      await expect(paired.clients.worktree.listWorktreeRecycleStatus({})).resolves.toMatchObject({
        records: [expect.objectContaining({ sessionId, id: initialBinding.leaseId,
          state: WorktreeRecycleState.KEPT, reason: WorktreeRecycleReason.KEPT })]
      });
    } else await expect(access(initialBinding.path)).rejects.toMatchObject({ code: "ENOENT" });
    const branchRef = `refs/heads/${initialBinding.branch}`;
    if (removeBranch) {
      await git(initialBinding.repositoryRoot, ["branch", "-D", "--", initialBinding.branch]);
      await expect(git(initialBinding.repositoryRoot, ["show-ref", "--verify", "--quiet", branchRef])).rejects.toThrow();
    }

    const rootDirectory = fixture.rootDirectory;
    await fixture.close({ removeRoot: false });
    fixture = await OrchestratorE2eFixture.start({ rootDirectory });
    const restartedClients = fixture.clients(paired.authKey);
    expect(await checkout(restartedClients)).toEqual([]);
    expect(fixture.application.store.getSession(sessionId).descriptor).toMatchObject({
      archived: true, worktree: { state: "preserved", leaseId: initialBinding.leaseId }
    });
    if (!removeBranch) {
      await expect(restartedClients.worktree.getSessionWorktreeRemovalPreview({ sessionId })).resolves.toMatchObject({
        sessionId,
        hasWorktree: true, gitOperation: false,
        dirty: true
      });
    }

    const restored = await submit(
      restartedClients.operation,
      paired.connectionId,
      archiveMutation(sessionId, false)
    );
    expect(restored.state).toBe(OperationState.SUCCEEDED);
    expect(await checkout(restartedClients)).toMatchObject(expected);
    expect(await checkout(restartedClients, sessionId)).toMatchObject(expected);
    const restoredBinding = fixture.application.store.getSession(sessionId).descriptor.worktree;
    expect(restoredBinding).toMatchObject({
      leaseId: initialBinding.leaseId,
      path: initialBinding.path,
      branch: initialBinding.branch,
      state: "active"
    });
    expect(resolve(restoredBinding!.path)).toBe(resolve(initialBinding.path));
    expect((await git(initialBinding.path, ["symbolic-ref", "HEAD"])).trim()).toBe(branchRef);
    expect((await git(initialBinding.path, ["rev-parse", "HEAD"])).trim()).toBe(originalHead);
    expect((await readFile(trackedPath, "utf8")).replaceAll("\r\n", "\n"))
      .toBe("unstaged worktree content\n");
    expect((await git(initialBinding.path, ["show", ":README.md"])).replaceAll("\r\n", "\n"))
      .toBe("staged worktree content\n");
    expect((await readFile(untrackedPath, "utf8")).replaceAll("\r\n", "\n"))
      .toBe("untracked worktree content\n");
    expect((await git(initialBinding.path, ["status", "--porcelain=v1"]))
      .replaceAll("\r\n", "\n"))
      .toBe(`MM README.md\n${keepCheckout ? "?? .worktree-keep\n" : ""}?? recovery-note.txt\n`);
    if (keepCheckout) {
      expect(await readFile(keepPath, "utf8")).toBe("Keep this checkout\n");
      await expect(restartedClients.worktree.listWorktreeRecycleStatus({})).resolves.toMatchObject({ records: [] });
    }
    await expect(restartedClients.worktree.getSessionWorktreeRemovalPreview({ sessionId })).resolves.toMatchObject({
      sessionId,
      hasWorktree: true, gitOperation: false,
      dirty: true
    });
  });

  it("archives an explicitly selected pin only at its reviewed revision", async () => {
    fixture = await OrchestratorE2eFixture.start();
    const { clients, connectionId } = await fixture.pair("Selected tasks");
    const { store } = fixture.application;
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: fixture.adapter().id, targetId: fixture.targetId(), displayName: "Selected task"
    })));
    const scope = { group: { case: "selection" as const, value: true } };
    const review = () => clients.session.getTaskBatchPreview({ scope, archived: true, sessionIds: [sessionId] });
    const archive = (preview: GetTaskBatchPreviewResponse) => submit(clients.operation, connectionId, create(OperationMutationSchema, {
      preconditions: [{ entity: { kind: EntityKind.SESSION, id: sessionId }, expectedRevision: preview.members[0]!.revision }],
      payload: { case: "archiveSession", value: { sessionId, archived: true, taskBatch: scope } }
    }));
    await expect(clients.session.getTaskBatchPreview({ scope: { group: { case: "selection", value: false } },
      archived: true, sessionIds: [sessionId] })).rejects.toMatchObject({ code: Code.InvalidArgument });
    const stale = await review();
    await submit(clients.operation, connectionId, pinMutation(sessionId, true));
    await expect(archive(stale)).rejects.toMatchObject({ code: Code.Aborted });
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false, pinned: true });
    const confirmed = await review();
    expect(confirmed.members).toMatchObject([{ sessionId, blocker: ProjectArchiveBlocker.UNSPECIFIED }]);
    expect((await archive(confirmed)).state).toBe(OperationState.SUCCEEDED);
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: true, pinned: false });
    await expect(clients.session.getTaskBatchPreview({ scope, archived: false, sessionIds: [sessionId] }))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
  });

  it("archives only generated tasks of the reviewed automation without changing its schedule", async () => {
    fixture = await OrchestratorE2eFixture.start();
    const { clients, connectionId } = await fixture.pair("Automation group");
    const backendId = fixture.adapter().id, targetId = fixture.targetId();
    const { store } = fixture.application;
    const other = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({ backendId, targetId })));
    const scheduleId = scheduleIdFrom(await submit(clients.operation, connectionId, createManualScheduleMutation({
      backendId, targetId, sessionMode: ScheduleSessionMode.FRESH, text: "Verify a generated task"
    })));
    expect((await submit(clients.operation, connectionId, triggerScheduleMutation(scheduleId))).state).toBe(OperationState.SUCCEEDED);
    const result = await waitFor(() => clients.scheduler.listScheduleRunHistory({ scheduleId }),
      ({ history }) => history[0]?.state === RunState.SUCCEEDED, "the generated task to finish");
    const sessionId = result.history[0]!.sessionId;
    const schedule = store.getSchedule(scheduleId);
    const scope = (revision = schedule.revision) => ({ group: { case: "schedule" as const,
      value: { scheduleId, scheduleRevision: { value: revision } } } });
    const preview = (ids: string[], archived = true) => clients.session.getTaskBatchPreview({ scope: scope(), archived, sessionIds: ids });
    await expect(preview([sessionId, other])).rejects.toMatchObject({ code: Code.Aborted });
    await expect(preview([sessionId], false)).rejects.toMatchObject({ code: Code.InvalidArgument });
    const reviewed = await preview([sessionId]);
    expect(reviewed.members).toMatchObject([{ sessionId, blocker: ProjectArchiveBlocker.UNSPECIFIED }]);
    const apply = (id: string, revision: bigint) => submit(clients.operation, connectionId, create(OperationMutationSchema, {
      preconditions: [{ entity: { kind: EntityKind.SESSION, id }, expectedRevision: { value: store.getSession(id).revision } }],
      payload: { case: "archiveSession", value: { sessionId: id, archived: true, taskBatch: scope(revision) } }
    }));
    await expect(apply(other, schedule.revision)).rejects.toMatchObject({ code: Code.Aborted });
    await expect(apply(sessionId, schedule.revision + 1n)).rejects.toMatchObject({ code: Code.Aborted });
    expect((await apply(sessionId, schedule.revision)).state).toBe(OperationState.SUCCEEDED);
    expect(store.getSession(sessionId).descriptor.archived).toBe(true);
    expect(store.getSession(other).descriptor.archived).toBe(false);
    expect(store.getSchedule(scheduleId)).toEqual(schedule);
  });

  it("guards project task batches and restores the original dirty checkout without removing its project", { timeout: 60_000 }, async () => {
    fixture = await OrchestratorE2eFixture.start();
    await initializeRepository(fixture.workspaceDirectory);
    const { clients, connectionId } = await fixture.pair("Confirm task batch");
    const backendId = fixture.adapter().id;
    const targetId = fixture.targetId(backendId);
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId,
      createSessionMutation({ backendId, targetId, displayName: "Batch checkout", useWorktree: true })));
    const { store } = fixture.application;
    const original = store.getSession(sessionId).descriptor.worktree!;
    const note = join(original.path, "batch-dirty.txt");
    await writeFile(note, "Keep this change\n", "utf8");
    const targetRevision = store.getTarget(targetId).revision;
    const project = { targetId, targetRevision: { value: targetRevision } };
    const scope = { group: { case: "project" as const, value: project } };
    const review = (archived: boolean) => clients.session.getTaskBatchPreview({ scope, archived, sessionIds: [sessionId] });
    const apply = (archived: boolean, preview: GetTaskBatchPreviewResponse,
      options: { stale?: boolean; missing?: boolean; mixed?: boolean; operationId?: string } = {}) => {
      const guard = { targetId, targetRevision: { value: targetRevision + (options.stale ? 1n : 0n) } };
      return submit(clients.operation, connectionId, create(OperationMutationSchema, {
        preconditions: options.missing ? [] : [{ entity: { kind: EntityKind.SESSION, id: sessionId },
          expectedRevision: preview.members.find(member => member.sessionId === sessionId)!.revision }],
        payload: { case: "archiveSession", value: { sessionId, archived, taskBatch: { group: { case: "project", value: guard } },
          ...(options.mixed ? { projectArchive: guard } : {}) } }
      }), options.operationId);
    };
    await expect(fixture.anonymous.session.getTaskBatchPreview({ scope, archived: true, sessionIds: [sessionId] }))
      .rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(review(false)).rejects.toMatchObject({ code: Code.Aborted });
    await submit(clients.operation, connectionId, pinMutation(sessionId, true));
    const pinned = await review(true);
    expect(pinned.members[0]?.blocker).toBe(ProjectArchiveBlocker.PINNED);
    await expect(apply(true, pinned)).rejects.toMatchObject({ code: Code.Aborted });
    await submit(clients.operation, connectionId, pinMutation(sessionId, false));
    await expect(apply(true, pinned)).rejects.toMatchObject({ code: Code.Aborted });
    const active = await review(true);
    await expect(apply(true, active, { missing: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(apply(true, active, { mixed: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(apply(true, active, { stale: true })).rejects.toMatchObject({ code: Code.Aborted });
    expect(store.getSession(sessionId).descriptor.worktree).toEqual(original);
    const archiveId = randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await apply(true, active, { operationId: archiveId })).state).toBe(OperationState.SUCCEEDED);
    }
    await expect(review(true)).rejects.toMatchObject({ code: Code.Aborted });
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: true, worktree: { state: "preserved" } });
    await expect(access(original.path)).rejects.toMatchObject({ code: "ENOENT" });
    const archived = await review(false);
    expect(archived.members.map(member => member.sessionId)).toEqual([sessionId]);
    await expect(apply(false, archived, { stale: true })).rejects.toMatchObject({ code: Code.Aborted });
    await expect(access(original.path)).rejects.toMatchObject({ code: "ENOENT" });
    const restoreId = randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await apply(false, archived, { operationId: restoreId })).state).toBe(OperationState.SUCCEEDED);
    }
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false, projectId: targetId,
      worktree: { leaseId: original.leaseId, path: original.path, state: "active" } });
    expect(await readFile(note, "utf8")).toBe("Keep this change\n");
    expect((await clients.target.getTarget({ targetId })).target?.state).toBe(TargetState.ACTIVE);
  });

  it("reviews local grouping membership, preserves both tasks and the dirty worktree, and fences partial removals", { timeout: 60_000 }, async () => {
    fixture = await OrchestratorE2eFixture.start();
    await initializeRepository(fixture.workspaceDirectory);
    const { clients, connectionId } = await fixture.pair("Review project removal");
    const backendId = fixture.adapter().id;
    const targetId = fixture.targetId(backendId);
    const createTask = async (displayName: string, useWorktree = false) => sessionIdFrom(await submit(
      clients.operation, connectionId, createSessionMutation({ backendId, targetId, displayName, useWorktree })
    ));
    const worktreeId = await createTask("Worktree task", true);
    const ordinaryId = await createTask("Ordinary task");
    const pinnedId = await createTask("Pinned task");
    const busyId = await createTask("Queued task");
    const dialogueId = await createTask("Dialogue task");
    const original = fixture.application.store.getSession(worktreeId).descriptor.worktree;
    if (original === undefined) throw new Error("Missing worktree.");
    const note = join(original.path, "uncommitted-note.txt");
    await writeFile(note, "Owner's uncommitted note\n", "utf8");
    expect((await submit(clients.operation, connectionId, createManualScheduleMutation({
      backendId, targetId, sessionId: worktreeId, sessionMode: ScheduleSessionMode.BOUND, text: "Run the check"
    }))).state).toBe(OperationState.SUCCEEDED);
    await submit(clients.operation, connectionId, pinMutation(pinnedId, true));
    const control = (await clients.queue.getQueueControl({ sessionId: busyId })).queueControl!;
    await submit(clients.operation, connectionId, pauseQueueMutation(control));
    const busyRunId = queueRunIdFrom(await submit(clients.operation, connectionId, sendInputMutation(
      busyId, BigInt(fixture.application.store.getSession(busyId).descriptor.binding.generation), "Keep this queued"
    )));
    const move = (sessionId: string, projectId?: string) => submit(clients.operation, connectionId,
      create(OperationMutationSchema, { payload: { case: "moveSessionProject", value: { sessionId, projectId } } }));
    await move(dialogueId);
    await expect(fixture.anonymous.target.getProjectArchivePreview({ targetId })).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(clients.target.getTarget({ targetId })).resolves.toMatchObject({ target: { projectArchivePreservesFiles: true } });
    const review = () => clients.target.getProjectArchivePreview({ targetId });
    const dialogueScope = { group: { case: "dialogue" as const, value: true } };
    const checkDialogues = (sessionIds: string[]) => clients.session.getTaskBatchPreview({ scope: dialogueScope, archived: true, sessionIds });
    await expect(checkDialogues([dialogueId, ordinaryId])).rejects.toMatchObject({ code: Code.Aborted });
    await expect(checkDialogues([dialogueId, dialogueId])).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect((await checkDialogues([dialogueId])).members.map(member => member.sessionId)).toEqual([dialogueId]);
    const selection = await clients.session.getTaskBatchPreview({ scope: { group: { case: "selection", value: true } },
      archived: true, sessionIds: [pinnedId, busyId, dialogueId] });
    expect(selection.members).toMatchObject([
      { sessionId: pinnedId, blocker: ProjectArchiveBlocker.UNSPECIFIED },
      { sessionId: busyId, blocker: ProjectArchiveBlocker.RUNNING },
      { sessionId: dialogueId, blocker: ProjectArchiveBlocker.UNSPECIFIED }
    ]);
    const first = await review();
    expect(first.members).toHaveLength(4);
    expect(first.members).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: worktreeId, blocker: ProjectArchiveBlocker.UNSPECIFIED,
        activeScheduleCount: 1, activeScheduleNames: ["E2E unattended schedule"] }),
      expect.objectContaining({ sessionId: ordinaryId, blocker: ProjectArchiveBlocker.UNSPECIFIED }),
      expect.objectContaining({ sessionId: pinnedId, blocker: ProjectArchiveBlocker.PINNED }),
      expect.objectContaining({ sessionId: busyId, blocker: ProjectArchiveBlocker.RUNNING })
    ]));
    const archiveReviewed = (preview: GetProjectArchivePreviewResponse, member: ProjectArchiveMember) => submit(clients.operation,
      connectionId, create(OperationMutationSchema, {
        preconditions: [{ entity: { kind: EntityKind.SESSION, id: member.sessionId }, expectedRevision: member.revision }],
        payload: { case: "archiveSession", value: { sessionId: member.sessionId, archived: true,
          archiveConfirmation: member.archiveConfirmation, projectArchive: { targetId, targetRevision: preview.targetRevision } } }
      }));
    await move(ordinaryId);
    await expect(archiveReviewed(first, first.members.find(member => member.sessionId === ordinaryId)!))
      .rejects.toMatchObject({ code: Code.Aborted });
    await move(ordinaryId, targetId);
    await expect(submit(clients.operation, connectionId, create(OperationMutationSchema, {
      preconditions: [{ entity: { kind: EntityKind.SESSION, id: ordinaryId }, expectedRevision: { value: fixture.application.store.getSession(ordinaryId).revision } }],
      payload: { case: "archiveSession", value: { sessionId: ordinaryId, archived: true, taskBatch: dialogueScope } }
    }))).rejects.toMatchObject({ code: Code.Aborted });
    const approved = await review();
    for (const member of approved.members.filter(member => member.blocker === ProjectArchiveBlocker.UNSPECIFIED)) {
      expect((await archiveReviewed(approved, member)).state).toBe(OperationState.SUCCEEDED);
    }
    expect(fixture.application.store.getSession(worktreeId).descriptor.worktree).toEqual(original);
    expect(await readFile(note, "utf8")).toBe("Owner's uncommitted note\n");
    const remove = create(OperationMutationSchema, {
      preconditions: [{ entity: { kind: EntityKind.TARGET, id: targetId }, expectedRevision: approved.targetRevision }],
      payload: { case: "archiveTarget", value: { targetId, archived: true, projectArchive: { reviewedSkippedSessionIds: [pinnedId, busyId] } } }
    });
    const lateId = await createTask("Joined after review");
    await expect(submit(clients.operation, connectionId, remove)).rejects.toMatchObject({ code: Code.Aborted });
    await move(lateId);
    const removalId = randomUUID();
    expect((await submit(clients.operation, connectionId, remove, removalId)).state).toBe(OperationState.SUCCEEDED);
    expect((await submit(clients.operation, connectionId, remove, removalId)).state).toBe(OperationState.SUCCEEDED);
    expect((await clients.target.getTarget({ targetId })).target?.state).toBe(TargetState.ARCHIVED);
    expect((await clients.session.listSessions({ targetId, archived: true })).sessions.map(task => task.sessionId).sort())
      .toEqual([ordinaryId, worktreeId].sort());
    expect((await clients.session.listSessions({ targetId, archived: false })).sessions.map(task => task.sessionId).sort())
      .toEqual([busyId, dialogueId, lateId, pinnedId].sort());
    expect(fixture.application.store.getRun(busyRunId).descriptor.state).toBe("queued");

    const remoteId = "project-removal-ssh";
    const local = fixture.application.store.getTarget(targetId).descriptor;
    fixture.application.store.upsertTarget({ ...local, id: remoteId, managed: false,
      remoteWorkspace: { kind: "ssh", hostTargetId: remoteId, hostId: "project-removal-host", workspaceRoot: "/srv/project" } });
    expect((await clients.target.getTarget({ targetId: remoteId })).target?.projectArchivePreservesFiles).toBe(false);
    await expect(clients.target.getProjectArchivePreview({ targetId: remoteId })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await submit(clients.operation, connectionId, create(OperationMutationSchema, {
      payload: { case: "archiveTarget", value: { targetId: remoteId, archived: true } }
    }))).state).toBe(OperationState.SUCCEEDED);
  });

  const browserPath = process.env.JOKO_BROWSER_EXECUTABLE?.trim();
  const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR?.trim();
  it.skipIf(!browserPath || !webDirectory)("uses the sidebar's optional archive and shows the archived worktree in Processed tasks", { timeout: 90_000 }, async () => {
    fixture = await OrchestratorE2eFixture.start({ webDirectory });
    await initializeRepository(fixture.workspaceDirectory);
    const owner = await fixture.pair("Sidebar archive observer");
    const targetId = fixture.targetId();
    const targetName = fixture.application.store.getTarget(targetId).descriptor.displayName;
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      backendId: fixture.adapter().id, targetId, useWorktree: true, displayName: "Keep the project checkout"
    })));
    const workspace = fixture.application.store.getSession(sessionId).descriptor.worktree!;
    const note = join(workspace.path, "sidebar-note.txt");
    await writeFile(note, "The existing checkout stays here.\n", "utf8");
    const challenge = (await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Project archive Web" })).challenge!;
    const browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    try {
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 960 }, reducedMotion: "reduce" });
      await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
      await page.locator(".connection-tabs > button").nth(2).click();
      await page.locator("details.device-authorization__manual > summary").click();
      await page.getByLabel("Joko node address").fill(fixture.baseUrl);
      await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId));
      await page.getByLabel("Device name").fill("Project archive Web");
      await page.locator("form.pair-form button[type=submit]").click();
      const heading = page.locator(".sidebar .project-group__heading").filter({ hasText: targetName }).first();
      await heading.hover();
      await heading.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Remove from sidebar", exact: true }).click();
      const dialog = page.getByRole("alertdialog", { name: `Remove ${targetName} from the sidebar?` });
      const checkbox = dialog.getByRole("checkbox", { name: "Also archive project tasks and keep their worktrees (1)" });
      await checkbox.waitFor();
      expect(await checkbox.isChecked()).toBe(false);
      await checkbox.press("Space");
      await dialog.getByRole("button", { name: "Remove and archive tasks", exact: true }).press("Enter");
      await expect.poll(async () => (await owner.clients.target.getTarget({ targetId })).target?.state).toBe(TargetState.ARCHIVED);
      await page.evaluate(() => { location.hash = "#/task-inbox"; });
      await page.getByRole("region", { name: "Processed", exact: true }).getByRole("button", { name: "Keep the project checkout" }).waitFor();
      expect(await readFile(note, "utf8")).toBe("The existing checkout stays here.\n");
    } finally { await browser.close(); }
  });
});

async function initializeRepository(repositoryRoot: string): Promise<void> {
  await git(repositoryRoot, ["init"]);
  await git(repositoryRoot, ["config", "user.email", "e2e@joko.invalid"]);
  await git(repositoryRoot, ["config", "user.name", "Joko E2E"]);
  await git(repositoryRoot, ["add", "README.md"]);
  await git(repositoryRoot, ["commit", "-m", "fixture baseline"]);
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const environment: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const key of ["GIT_COMMON_DIR", "GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) delete environment[key];
  const result = await execFile("git", [...args], {
    cwd,
    encoding: "utf8",
    env: environment,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true
  });
  return result.stdout;
}
