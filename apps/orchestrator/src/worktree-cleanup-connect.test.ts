import { execFile } from "node:child_process";
import { mkdir, rm, statfs, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { create } from "@bufbuild/protobuf";
import { Code, type HandlerContext } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { describe, expect, it, vi } from "vitest";

import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { SessionHost } from "./session-host.js";
import { SessionWorktreeCoordinator } from "./session-worktree-coordinator.js";
import { mkdtemp } from "./test-paths.js";
import { createWorktreeConnectService } from "./worktree-connect-service.js";
import { WorkspaceService } from "./workspace-service.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd });
  return stdout.trim();
}

describe("WorktreeService idle auto-cleanup & main-checkout RPCs", () => {
  async function withRepository(run: (fixture: {
    baseDir: string; repoDir: string; coordinator: SessionWorktreeCoordinator; host: SessionHost;
    store: OperationalStore; backendId: string; owner: { id: string; authKeyDigest: string };
    service: ReturnType<typeof createWorktreeConnectService>; ctx: HandlerContext;
  }) => Promise<void>) {
    const baseDir = await mkdtemp(join(tmpdir(), "joko-wt-cleanup-connect-"));
    const repoDir = join(baseDir, "repo");
    const storageRoot = join(baseDir, "isolated");
    const store = new OperationalStore(join(baseDir, "store.db"));
    const artifacts = new ArtifactStore({
      rootDirectory: join(baseDir, "artifacts"),
      repository: new OperationalArtifactRepository(store),
      ingestRoots: [baseDir]
    });
    const workspaceService = new WorkspaceService();
    const coordinator = new SessionWorktreeCoordinator({
      store,
      workspaces: workspaceService,
      storageRoot
    });
    const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
    const host = new SessionHost(store, artifacts, [adapter], { worktrees: coordinator });

    try {
      await execFileAsync("git", ["init", "-b", "main", repoDir]);
      await git(repoDir, ["config", "user.email", "dev@example.com"]);
      await git(repoDir, ["config", "user.name", "Dev"]);
      await writeFile(join(repoDir, "README.md"), "# Main\n");
      await git(repoDir, ["add", "README.md"]);
      await git(repoDir, ["commit", "-m", "init"]);
      await git(repoDir, ["branch", "feature/login"]);

      await artifacts.initialize();
      await coordinator.initialize();
      await host.initialize();
      await host.registerTarget({
        id: "target-main",
        backendId: adapter.id,
        displayName: "Repo",
        workspaceRoot: repoDir,
        managed: false,
        trusted: true
      });
      await workspaceService.register({
        id: "target-main",
        root: repoDir,
        displayName: "Repo",
        trusted: true
      });

      // Create one managed worktree under coordinator's storageRoot slot layout on an already-merged ephemeral branch and backdate its mtimes + reflogs
      const repoSlotDir = join(storageRoot, "repo-0123456789abcdef0123");
      const slotName = `wt-${"1".repeat(24)}`;
      await mkdir(repoSlotDir, { recursive: true });
      const safeWtPath = join(repoSlotDir, slotName);
      await git(repoDir, ["worktree", "add", "-b", "joko/ephemeral/task-old", safeWtPath, "main"]);
      const oldDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
      await utimes(safeWtPath, oldDate, oldDate);
      const gitCommonLogs = join(repoDir, ".git", "worktrees", slotName, "logs", "HEAD");
      const branchLog = join(repoDir, ".git", "logs", "refs", "heads", "joko", "ephemeral", "task-old");
      const oldEpochSec = Math.floor(oldDate.getTime() / 1000);
      const headSha = await git(repoDir, ["rev-parse", "HEAD"]);
      const backdatedReflog = `${"0".repeat(40)} ${headSha} Dev <dev@example.com> ${oldEpochSec} +0000\tworktree: add\n`;
      await writeFile(gitCommonLogs, backdatedReflog);
      await writeFile(branchLog, backdatedReflog);

      // Create one active linked worktree on feature/topic for ResolveTargetLinkedWorktree
      const topicWtPath = join(repoSlotDir, `wt-${"2".repeat(24)}`);
      await git(repoDir, ["worktree", "add", "-b", "feature/topic", topicWtPath, "main"]);

      const owner = store.createConnection({ id: "conn-1", name: "Test Client", authKeyDigest: "digest-1" });
      const service = createWorktreeConnectService(coordinator, store, () => {
        const current = store.authorizeConnection(owner.id, owner.authKeyDigest);
        return { connectionId: current.id, authKeyDigest: current.authKeyDigest };
      });
      const ctx = { signal: new AbortController().signal } as HandlerContext;

      await run({ baseDir, repoDir, coordinator, host, store, backendId: adapter.id, owner, service, ctx });
    } finally {
      await host.dispose().catch(() => undefined);
      coordinator.dispose();
      await workspaceService.close();
      store.close();
      await rm(baseDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  it("shares the computer checkout default across trusted projects and fences edits on the reviewed target",
    { timeout: 30_000 }, () => withRepository(async ({ service, store, repoDir, coordinator, ctx, host, backendId }) => {
      const targetId = "target-main";
      const first = await service.probeTargetWorktree(create(contract.ProbeTargetWorktreeRequestSchema, { targetId }), ctx);
      const { IMMEDIATE, MAIN, ON_DEMAND, UNSPECIFIED } = contract.NewTaskCheckoutMode;
      expect(first.checkoutDefault).toMatchObject({ sequence: 0n, atRepositoryRoot: true, mode: ON_DEMAND,
        projectBinding: first.sourcePreference!.projectBinding });
      const revision = first.checkoutDefault!.revision!;
      const phone = store.createConnection({ id: "phone-default", name: "Phone", authKeyDigest: "digest-default" });
      const onPreferencesChanged = vi.fn();
      const other = createWorktreeConnectService(coordinator, store, () => ({ connectionId: phone.id, authKeyDigest: phone.authKeyDigest }),
        { onPreferencesChanged });
      const write = (expectedRevision: string, mode: contract.NewTaskCheckoutMode, id = targetId) =>
        other.setNewTaskCheckoutDefault(create(contract.SetNewTaskCheckoutDefaultRequestSchema, { targetId: id, expectedRevision, mode }), ctx);
      const project = { id: "nested", backendId, displayName: "Nested", workspaceRoot: join(repoDir, "sub"), managed: false };
      await mkdir(project.workspaceRoot);
      await host.registerTarget({ ...project, trusted: false });
      const nested = create(contract.ProbeTargetWorktreeRequestSchema, { targetId: project.id });
      expect((await service.probeTargetWorktree(nested, ctx)).checkoutDefault).toBeUndefined();
      await expect(write(revision, MAIN, project.id)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await host.registerTarget({ ...project, trusted: true });
      const before = await service.probeTargetWorktree(nested, ctx);
      expect(before.checkoutDefault).toMatchObject({ atRepositoryRoot: false, mode: ON_DEMAND });
      await expect(write(revision, MAIN, project.id)).rejects.toMatchObject({ code: Code.Aborted });
      await expect(write(revision, UNSPECIFIED)).rejects.toMatchObject({ code: Code.InvalidArgument });
      const stream = service.watchTargetWorktreePreferences(create(contract.WatchTargetWorktreePreferencesRequestSchema, {
        targetId: project.id, projectBinding: before.sourcePreference!.projectBinding
      }), ctx)[Symbol.asyncIterator]();
      expect((await stream.next()).value.checkoutDefault).toEqual(before.checkoutDefault);
      const next = stream.next();
      expect(onPreferencesChanged).not.toHaveBeenCalled();
      const saved = (await write(revision, IMMEDIATE)).checkoutDefault!;
      expect(onPreferencesChanged.mock.calls).toEqual([[]]);
      expect(saved.sequence).toBeGreaterThan(first.checkoutDefault!.sequence!);
      expect(saved).toMatchObject({ mode: IMMEDIATE, sequence: store.getSetting("service", "new-task", "checkout-default").revision,
        atRepositoryRoot: true });
      const notice = (await next).value;
      expect(notice.checkoutDefault).toMatchObject({ mode: IMMEDIATE, sequence: saved.sequence, atRepositoryRoot: false });
      expect(notice.sourcePreference).toEqual(before.sourcePreference);
      await stream.return?.();
      await expect(write(revision, MAIN)).rejects.toMatchObject({ code: Code.Aborted });
      expect((await write(saved.revision!, IMMEDIATE)).checkoutDefault).toEqual(saved);
      expect(onPreferencesChanged).toHaveBeenCalledOnce();
      const off = (await write(saved.revision!, MAIN)).checkoutDefault!;
      expect(off.sequence).toBeGreaterThan(saved.sequence!);
      expect(off).toMatchObject({ mode: MAIN, sequence: store.getSetting("service", "new-task", "checkout-default").revision });
      store.revokeConnection(phone.id);
      await expect(write(off.revision!, ON_DEMAND)).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect(onPreferencesChanged).toHaveBeenCalledTimes(2);
      expect((await service.probeTargetWorktree(nested, ctx)).checkoutDefault).toMatchObject({ mode: MAIN, sequence: off.sequence });
      expect(await git(repoDir, ["status", "--porcelain"])).toBe("");
    }));

  it("streams only the original repository source preference and closes on revocation",
    { timeout: 30_000 }, () => withRepository(async ({ service, store, repoDir, coordinator, ctx }) => {
      const targetId = "target-main";
      const first = (await service.probeTargetWorktree(create(contract.ProbeTargetWorktreeRequestSchema, { targetId }), ctx)).sourcePreference!;
      const phone = store.createConnection({ id: "phone-watch", name: "Phone", authKeyDigest: "digest-watch" });
      let revoke: (() => void) | undefined;
      const other = createWorktreeConnectService(coordinator, store, () => ({ connectionId: phone.id, authKeyDigest: phone.authKeyDigest }),
        { onRevoked: (id, stop) => { expect(id).toBe(phone.id); revoke = stop; return () => { revoke = undefined; }; } });
      const watch = (projectBinding: string) => other.watchTargetWorktreePreferences(
        create(contract.WatchTargetWorktreePreferencesRequestSchema, { targetId, projectBinding }), ctx)[Symbol.asyncIterator]();
      await expect(watch("0".repeat(64)).next()).rejects.toMatchObject({ code: Code.Aborted });
      const stream = watch(first.projectBinding!);
      const write = async (expectedRevision: string, sourceRef?: string) => (await service.setTargetWorktreeSourcePreference(
        create(contract.SetTargetWorktreeSourcePreferenceRequestSchema, { targetId, sourceRef, expectedRevision }), ctx)).preference!;
      const saved = await write(first.revision!, "refs/heads/main");
      expect((await stream.next()).value).toMatchObject({ sourcePreference: { revision: saved.revision, sourceRef: "refs/heads/main" } });
      const clearing = stream.next();
      const cleared = await write(saved.revision!);
      const notification = await clearing;
      expect(notification.value.sourcePreference).toEqual(cleared);
      expect(cleared.sequence).toBeGreaterThan(saved.sequence!);
      const end = stream.next();
      store.revokeConnection(phone.id);
      revoke!();
      expect((await end).done).toBe(true);
      expect(revoke).toBeUndefined();
      expect(await git(repoDir, ["branch", "--show-current"])).toBe("main");
    }));

  it("shares the repository source preference across authorized connections and rejects stale or missing refs",
    { timeout: 30_000 }, () => withRepository(async ({ service, store, repoDir, coordinator, ctx }) => {
      const targetId = "target-main";
      await git(repoDir, ["branch", "feature/preferred"]);
      const sourceRef = "refs/heads/feature/preferred";
      const request = create(contract.ProbeTargetWorktreeRequestSchema, { targetId, includeSparseProfiles: true });
      const first = (await service.probeTargetWorktree(request, ctx)).sourcePreference;
      if (!first?.revision) throw new Error("Missing source revision.");
      expect(first?.revision).toMatch(/^[a-f0-9]{64}$/u);
      expect(first?.sourceRef).toBeUndefined();
      const write = async (expectedRevision: string, value?: string) => (await service.setTargetWorktreeSourcePreference(
        create(contract.SetTargetWorktreeSourcePreferenceRequestSchema, { targetId, expectedRevision, sourceRef: value }), ctx)).preference!;
      await expect(write(first.revision, "refs/heads/gone")).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(write(first.revision, "feature/preferred")).rejects.toMatchObject({ code: Code.InvalidArgument });
      const saved = await write(first.revision, sourceRef);
      expect(saved).toMatchObject({ targetId, sourceRef });
      if (!saved.revision) throw new Error("Missing saved source revision.");
      expect(saved.revision).not.toBe(first.revision);
      const phone = store.createConnection({ id: "phone-2", name: "Phone", authKeyDigest: "digest-phone" });
      const onPreferencesChanged = vi.fn();
      const other = createWorktreeConnectService(coordinator, store, () => ({ connectionId: phone.id, authKeyDigest: phone.authKeyDigest }),
        { onPreferencesChanged });
      expect((await other.probeTargetWorktree(request, ctx)).sourcePreference).toEqual(saved);
      await expect(write(first.revision)).rejects.toMatchObject({ code: Code.Aborted });
      await git(repoDir, ["branch", "-D", "feature/preferred"]);
      expect((await other.probeTargetWorktree(request, ctx)).sourcePreference).toEqual(saved);
      await expect(write(saved.revision, sourceRef)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      const cleared = (await other.setTargetWorktreeSourcePreference(create(contract.SetTargetWorktreeSourcePreferenceRequestSchema,
        { targetId, expectedRevision: saved.revision }), ctx)).preference!;
      expect(onPreferencesChanged.mock.calls).toEqual([[]]);
      expect(cleared.sourceRef).toBeUndefined();
      expect(cleared.revision).not.toBe(first.revision);
      expect((await other.probeTargetWorktree(request, ctx)).sourcePreference).toEqual(cleared);
      store.revokeConnection(phone.id);
      await expect(other.setTargetWorktreeSourcePreference(create(contract.SetTargetWorktreeSourcePreferenceRequestSchema,
        { targetId, expectedRevision: cleared.revision, sourceRef: "refs/heads/main" }), ctx)).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect((await service.probeTargetWorktree(request, ctx)).sourcePreference).toEqual(cleared);
      expect(onPreferencesChanged).toHaveBeenCalledOnce();
      expect(await git(repoDir, ["branch", "--show-current"])).toBe("main");
      expect(await git(repoDir, ["status", "--porcelain"])).toBe("");
    }));

  it("persists 7/14/30d auto-cleanup policy, scans & cleans only registered cleanupIds and resolves linked Targets",
    { timeout: 30_000 }, () => withRepository(async ({ baseDir, repoDir, host, backendId, service, ctx }) => {
      // 1. Default policy & invalid threshold rejection
      const initialPolicy = await service.getWorktreeAutoCleanupPolicy(
        create(contract.GetWorktreeAutoCleanupPolicyRequestSchema),
        ctx
      );
      expect(initialPolicy.policy).toMatchObject({
        enabled: false,
        idleDays: 14,
        deleteMergedBranches: true,
        customized: false
      });

      await expect(
        service.setWorktreeAutoCleanupPolicy(
          create(contract.SetWorktreeAutoCleanupPolicyRequestSchema, { idleDays: 10 }),
          ctx
        )
      ).rejects.toMatchObject({ code: Code.InvalidArgument });

      const updatedPolicy = await service.setWorktreeAutoCleanupPolicy(
        create(contract.SetWorktreeAutoCleanupPolicyRequestSchema, {
          enabled: false,
          idleDays: 7,
          deleteMergedBranches: true
        }),
        ctx
      );
      expect(updatedPolicy.policy).toMatchObject({
        enabled: false,
        idleDays: 7,
        deleteMergedBranches: true,
        customized: true
      });

      // 2. Overview scan & forged cleanupId protection
      const overview = await service.listWorktreeCleanupOverview(
        create(contract.ListWorktreeCleanupOverviewRequestSchema, { targetIds: ["target-main"] }),
        ctx
      );
      const repos = overview.repos ?? [];
      expect(repos).toHaveLength(1);
      const disk = await statfs(repoDir, { bigint: true });
      expect(repos[0]?.volume?.totalBytes).toBe(disk.blocks * disk.bsize);
      expect(repos[0]?.volume?.freeBytes).toBeGreaterThanOrEqual(0n);
      expect(repos[0]?.volume?.freeBytes).toBeLessThanOrEqual(disk.blocks * disk.bsize);
      const otherRoot = join(baseDir, "other");
      await git(baseDir, ["clone", "--no-hardlinks", repoDir, otherRoot]);
      const other = { id: "another-project", backendId, displayName: "Other", workspaceRoot: otherRoot, managed: false };
      const inspectOther = () => service.listWorktreeCleanupOverview(
        create(contract.ListWorktreeCleanupOverviewRequestSchema, { targetIds: ["another-project"] }), ctx
      );
      await host.registerTarget({ ...other, trusted: false });
      expect((await inspectOther()).repos).toHaveLength(0);
      await host.registerTarget({ ...other, trusted: true });
      expect((await inspectOther()).repos?.[0]?.volume?.totalBytes).toBe(disk.blocks * disk.bsize);
      const safeCandidate = (repos[0]?.candidates ?? []).find((c) => c.branch === "joko/ephemeral/task-old");
      expect(safeCandidate).toBeDefined();
      expect(safeCandidate!.category).toBe("safe");
      const safeCleanupId = safeCandidate!.cleanupId ?? "";
      expect(safeCleanupId).toMatch(/^[a-f0-9]{64}$/u);

      // Forged cleanupId is rejected/skipped without touching arbitrary paths
      const forgedRes = await service.cleanupIdleWorktrees(
        create(contract.CleanupIdleWorktreesRequestSchema, {
          cleanupIds: ["f".repeat(64)],
          allowUnpushed: false,
          deleteMergedBranches: true
        }),
        ctx
      );
      expect(forgedRes.removedCleanupIds ?? []).toHaveLength(0);
      expect((forgedRes.skipped ?? [])[0]?.reason).toBe("not-found");

      // Valid registered cleanupId removes the idle worktree and merged ephemeral branch
      const cleanRes = await service.cleanupIdleWorktrees(
        create(contract.CleanupIdleWorktreesRequestSchema, {
          cleanupIds: [safeCleanupId],
          allowUnpushed: false,
          deleteMergedBranches: true
        }),
        ctx
      );
      expect(cleanRes.removedCleanupIds).toEqual([safeCleanupId]);
      expect(cleanRes.deletedBranches).toContain("joko/ephemeral/task-old");

      // 3. Summary + ResolveTargetLinkedWorktree reuses Target on second call
      const summary = await service.getTargetWorktreeWorkspaceSummary(
        create(contract.GetTargetWorktreeWorkspaceSummaryRequestSchema, { targetId: "target-main" }),
        ctx
      );
      expect(summary.mainCheckout?.branch).toBe("main");
      const linkedTopic = (summary.linkedWorktrees ?? []).find((w) => w.branch === "feature/topic");
      expect(linkedTopic).toBeDefined();

      const resolved1 = await service.resolveTargetLinkedWorktree(
        create(contract.ResolveTargetLinkedWorktreeRequestSchema, {
          targetId: "target-main",
          worktreeKey: linkedTopic!.worktreeKey ?? ""
        }),
        ctx
      );
      const resolved2 = await service.resolveTargetLinkedWorktree(
        create(contract.ResolveTargetLinkedWorktreeRequestSchema, {
          targetId: "target-main",
          worktreeKey: linkedTopic!.worktreeKey ?? ""
        }),
        ctx
      );
      expect(resolved1.branch).toBe("feature/topic");
      const resolvedTarget1 = resolved1.target as contract.Target | undefined;
      const resolvedTarget2 = resolved2.target as contract.Target | undefined;
      expect(resolvedTarget1?.targetId).toBeTruthy();
      expect(resolvedTarget2?.targetId).toBe(resolvedTarget1?.targetId);
    }));

  it("switches/undoes main branch checkout using the original receipt across service recreation",
    { timeout: 30_000 }, () => withRepository(async ({ repoDir, coordinator, store, service, owner, ctx }) => {
      const targetId = "target-main";
      const sourceRef = "refs/heads/feature/login";
      await writeFile(join(repoDir, "dirty.txt"), "local-draft\n");
      const review = async () => (await service.reviewTargetBranchCheckout(
        create(contract.ReviewTargetBranchCheckoutRequestSchema, { targetId, sourceRef }), ctx)).review!;
      const preview = await review();
      expect(preview.files).toMatchObject([{ path: "dirty.txt", status: "??" }]);
      const request = (operationId: string, strategy: contract.TargetBranchCheckoutStrategy) =>
        create(contract.ApplyTargetBranchCheckoutRequestSchema, { targetId, operationId, expectedRevision: preview.revision,
          action: { case: "switchBranch", value: { sourceRef, strategy } } });
      const cleanAttempt = (await service.applyTargetBranchCheckout(request("clean-review", contract.TargetBranchCheckoutStrategy.CLEAN), ctx)).operation!;
      expect(cleanAttempt.ok).toBe(false);
      expect(cleanAttempt.conflictCode).toBe("DIRTY_TREE");
      const stash = request("stash-review", contract.TargetBranchCheckoutStrategy.STASH);
      const stashCheckout = (await service.applyTargetBranchCheckout(stash, ctx)).operation!;
      expect(stashCheckout.ok).toBe(true);
      expect(stashCheckout.previousBranch).toBe("main");
      expect(stashCheckout.stashCommit).toMatch(/^[0-9a-f]{40}$/u);
      expect(stashCheckout.review?.status?.branch).toBe("feature/login");
      expect((await service.applyTargetBranchCheckout(stash, ctx)).operation).toEqual(stashCheckout);
      await expect(service.applyTargetBranchCheckout(request(stash.operationId, contract.TargetBranchCheckoutStrategy.CARRY), ctx))
        .rejects.toMatchObject({ code: Code.AlreadyExists });
      const read = create(contract.GetTargetBranchCheckoutOperationRequestSchema, { targetId, operationId: stash.operationId });
      const second = store.createConnection({ id: "conn-2", name: "Other", authKeyDigest: "digest-2" });
      const otherDevice = createWorktreeConnectService(coordinator, store, () => ({ connectionId: second.id, authKeyDigest: second.authKeyDigest }));
      await expect(otherDevice.getTargetBranchCheckoutOperation(read, ctx)).rejects.toMatchObject({ code: Code.NotFound });
      const reopened = createWorktreeConnectService(coordinator, store, () => ({ connectionId: owner.id, authKeyDigest: owner.authKeyDigest }));
      expect((await reopened.getTargetBranchCheckoutOperation(read, ctx)).operation).toEqual(stashCheckout);
      const undo = create(contract.ApplyTargetBranchCheckoutRequestSchema, { targetId, operationId: "undo-stash",
        expectedRevision: stashCheckout.review!.revision, action: { case: "undoOperationId", value: stash.operationId } });
      await expect(otherDevice.applyTargetBranchCheckout(undo, ctx)).rejects.toMatchObject({ code: Code.NotFound });
      const undone = (await reopened.applyTargetBranchCheckout(undo, ctx)).operation!;
      expect(undone.ok).toBe(true);
      expect(undone.undoApplied).toBe(true);
      expect(undone.review?.status?.branch).toBe("main");
      expect(undone.review?.status?.dirtyFiles).toBeGreaterThanOrEqual(1);
      expect((await reopened.applyTargetBranchCheckout(undo, ctx)).operation).toEqual(undone);
      await expect(reopened.applyTargetBranchCheckout({ ...undo, operationId: "undo-drifted" }, ctx))
        .rejects.toMatchObject({ code: Code.Aborted });
      expect(await git(repoDir, ["branch", "--show-current"])).toBe("main");
    }));

  it("does not list or switch outside the trusted project subdirectory", { timeout: 30_000 },
    () => withRepository(async ({ repoDir, host, backendId, service, ctx }) => {
      const workspaceRoot = join(repoDir, "nested");
      await mkdir(workspaceRoot);
      await host.registerTarget({ id: "nested", backendId, displayName: "Nested", workspaceRoot, trusted: true, managed: false });
      await writeFile(join(repoDir, "other.txt"), "not in nested");
      await expect(service.reviewTargetBranchCheckout(create(contract.ReviewTargetBranchCheckoutRequestSchema, {
        targetId: "nested", sourceRef: "refs/heads/feature/login"
      }), ctx)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(await git(repoDir, ["branch", "--show-current"])).toBe("main");
    }));
});
