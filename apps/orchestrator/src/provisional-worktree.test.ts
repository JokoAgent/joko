import { execFile } from "node:child_process";
import { access, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AdapterContext, CreateNativeSessionInput } from "@joko/core";
import { OperationalStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { SessionHost } from "./session-host.js";
import { advanceSessionLifecycleCleanup } from "./session-lifecycle-cleanup.js";
import { readProvisionalSession } from "./session-prewarm.js";
import { SessionWorktreeCoordinator } from "./session-worktree-coordinator.js";
import { mkdtempSync } from "./test-paths.js";
import { WorkspaceService } from "./workspace-service.js";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync("git", args, {
    cwd,
    windowsHide: true,
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" }
  })).stdout.trim();

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

class PrewarmWorktreeAdapter extends FakeBackendAdapter {
  creations = 0;
  override async describe() {
    const value = await super.describe();
    return {
      ...value,
      adapterKind: "pi",
      capabilities: new Map(value.capabilities).set("session.prewarm", { key: "session.prewarm", supported: true })
    };
  }
  override async createSession(input: CreateNativeSessionInput, context: AdapterContext) {
    this.creations += 1;
    return super.createSession(input, context);
  }
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function createWorktreePrewarmFixture() {
  const root = await realpath(mkdtempSync(join(tmpdir(), "joko-provisional-wt-")));
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.email", "wt@example.test");
  await git(repo, "config", "user.name", "WT Test");
  await writeFile(join(repo, "README.md"), "hello\n");
  await writeFile(join(repo, ".gitignore"), ".env.local\n");
  await writeFile(join(repo, ".worktreeinclude"), ".env.local\n");
  await writeFile(join(repo, ".env.local"), "SECRET_KEY=dev\n");
  await git(repo, "add", "README.md", ".gitignore", ".worktreeinclude");
  await git(repo, "commit", "-m", "initial");

  const store = new OperationalStore(join(root, "state.sqlite"));
  const artifacts = new ArtifactStore({
    rootDirectory: join(root, "artifacts"),
    repository: new OperationalArtifactRepository(store),
    ingestRoots: [root]
  });
  const workspaces = new WorkspaceService();
  const worktrees = new SessionWorktreeCoordinator({
    store,
    workspaces,
    storageRoot: join(root, "worktrees")
  });
  await worktrees.initialize();

  const adapter = new PrewarmWorktreeAdapter(PI_LIKE_PROFILE);
  const host = new SessionHost(store, artifacts, [adapter], {
    worktrees,
    assertPrewarmResources: () => "approved"
  });
  await host.initialize();

  const connection = store.createConnection({
    id: "owner-conn",
    name: "Owner",
    authKeyDigest: "owner-digest"
  });
  await host.registerTarget({
    id: "target-git",
    backendId: adapter.id,
    displayName: "Git Project",
    workspaceRoot: repo,
    trusted: true,
    managed: false
  });

  cleanups.push(async () => {
    await host.dispose();
    worktrees.dispose();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  return { root, repo, store, host, worktrees, adapter, connection, model: PI_LIKE_PROFILE.models[0]! };
}

describe("Provisional worktree precreation and discard reclamation", () => {
  it("adopts only the original sparse profile after verifying the project and the precreated checkout", { timeout: 45_000 }, async () => {
    const f = await createWorktreePrewarmFixture(), target = f.store.getTarget("target-git").descriptor;
    await mkdir(join(f.repo, ".joko"));
    for (const dir of ["src", "other"]) {
      await mkdir(join(f.repo, dir));
      await writeFile(join(f.repo, dir, "index.txt"), dir);
    }
    const configure = (dir: string) => writeFile(join(f.repo, ".joko", "worktree-profiles.json"),
      JSON.stringify({ profiles: { code: { sparse_paths: [dir] } } }));
    await configure("src");
    await git(f.repo, "add", "."); await git(f.repo, "commit", "-m", "two scopes");
    const { id, revision } = (await f.worktrees.sparseProfiles(target, {})).profiles[0]!;
    const input = {
      operationId: "prepare-scoped", connection: f.connection, targetId: target.id, title: "Scoped draft",
      provisionalDraftId: "provisional_wt_sparse_01", providerId: f.model.providerId, modelId: f.model.modelId,
      permissionMode: "ask" as const, planMode: false, fastMode: false,
      worktree: { sourceRef: "main", refreshRemote: false, sparseProfile: { id, revision } }
    };
    const sessionId = (await f.host.createSession(input)).value.sessionId;
    const binding = f.store.findSessionWorktree(sessionId)!;
    expect(binding.sparseProfile).toEqual({ id, revision });
    expect(await pathExists(join(binding.path, "other"))).toBe(false);
    const adopt = { ...input, reuseProvisionalSessionId: sessionId };
    await expect(f.host.createSession({ ...adopt, operationId: "adopt-scoped-as-full",
      worktree: { sourceRef: "main", refreshRemote: false } })).rejects.toThrow("configuration changed");
    await configure("other");
    const changed = (await f.worktrees.sparseProfiles(target, {})).profiles[0]!.revision;
    await expect(f.host.createSession({ ...adopt, operationId: "adopt-different-profile",
      worktree: { ...input.worktree, sparseProfile: { id, revision: changed } } })).rejects.toThrow("configuration changed");
    await expect(f.host.createSession({ ...adopt, operationId: "adopt-stale-profile" })).rejects.toThrow();
    expect(readProvisionalSession(f.store, sessionId)?.draftId).toBe(input.provisionalDraftId);
    await configure("src");
    await git(binding.path, "sparse-checkout", "add", "other");
    await expect(f.host.createSession({ ...adopt, operationId: "adopt-changed-checkout" })).rejects.toThrow();
    await git(binding.path, "sparse-checkout", "set", "--cone", "src");
    const result = await f.host.createSession({ ...adopt, operationId: "adopt-scoped" });
    expect(result.value.sessionId).toBe(sessionId);
    expect(f.adapter.creations).toBe(1);
    expect(readProvisionalSession(f.store, sessionId)).toBeUndefined();
    expect(f.store.findSessionWorktree(sessionId)).toEqual(binding);
    expect(await pathExists(join(binding.path, "other"))).toBe(false);
  });

  it("precreates an isolated worktree before first input and adopts it without creating a second worktree", { timeout: 30_000 }, async () => {
    const f = await createWorktreePrewarmFixture();
    const input = {
      operationId: "prepare-wt-task",
      connection: f.connection,
      targetId: "target-git",
      title: "Unsent task",
      provisionalDraftId: "provisional_wt_draft_01",
      providerId: f.model.providerId,
      modelId: f.model.modelId,
      permissionMode: "ask" as const,
      planMode: false,
      fastMode: false,
      worktree: { sourceRef: "main", refreshRemote: false }
    };

    const prepared = await f.host.createSession(input);
    const sessionId = prepared.value.sessionId;
    expect(readProvisionalSession(f.store, sessionId)?.draftId).toBe(input.provisionalDraftId);

    const preparedSession = f.store.getSession(sessionId).descriptor;
    expect(preparedSession.worktree).toBeDefined();
    expect(preparedSession.worktree?.state).toBe("active");
    const wtPath = preparedSession.worktree!.path;
    const wtBranch = preparedSession.worktree!.branch;
    expect(await pathExists(wtPath)).toBe(true);
    expect(await pathExists(join(wtPath, ".env.local"))).toBe(true);

    // Prewarm touch succeeds while provisional with worktree.
    await f.host.prewarmSession(sessionId, f.connection, input.provisionalDraftId);

    // Mismatched worktree choice (toggling worktree off) must reject adoption of the worktree session.
    await expect(f.host.createSession({
      ...input,
      worktree: undefined,
      operationId: "adopt-mismatch",
      title: "Mismatch",
      reuseProvisionalSessionId: sessionId
    })).rejects.toThrow("configuration changed");

    // Adopting with matching worktree configuration reuses the exact precreated session & worktree.
    const adopted = await f.host.createSession({
      ...input,
      operationId: "adopt-wt-task",
      title: "Real task with worktree",
      reuseProvisionalSessionId: sessionId
    });
    expect(adopted.value.sessionId).toBe(sessionId);
    expect(f.adapter.creations).toBe(1);
    expect(readProvisionalSession(f.store, sessionId)).toBeUndefined();
    expect(f.store.getSession(sessionId).descriptor.worktree?.path).toBe(wtPath);
    expect(f.store.getSession(sessionId).descriptor.worktree?.branch).toBe(wtBranch);

    // First input runs inside the adopted precreated worktree session.
    f.host.enqueueInput({
      operationId: "wt-first-input",
      connection: f.connection,
      sessionId,
      prompt: { text: "Verify precreated worktree", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await vi.waitFor(() => expect(f.store.listRuns({ sessionId })[0]?.descriptor.state).toBe("completed"));
    expect(f.adapter.creations).toBe(1);
  });

  it("completely removes the precreated worktree directory and temporary branch on provisional discard", { timeout: 30_000 }, async () => {
    const f = await createWorktreePrewarmFixture();
    const prepared = await f.host.createSession({
      operationId: "prepare-discard-wt",
      connection: f.connection,
      targetId: "target-git",
      title: "Unsent task",
      provisionalDraftId: "provisional_wt_discard_01",
      providerId: f.model.providerId,
      modelId: f.model.modelId,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      worktree: { sourceRef: "main", refreshRemote: false }
    });
    const sessionId = prepared.value.sessionId;
    const wt = f.store.getSession(sessionId).descriptor.worktree!;
    expect(await pathExists(wt.path)).toBe(true);
    expect(await git(f.repo, "branch", "--list")).toContain(wt.branch);

    // Discard via provisional delete lifecycle cleanup (same path as Connect deleteSession + provisionalDraftId).
    f.host.assertProvisionalDiscard(sessionId, f.connection, "provisional_wt_discard_01");
    let cleanup = f.store.prepareSessionLifecycleCleanup({
      operationId: "discard-wt-op",
      sessionId,
      disposition: "delete",
      deleteNativeSession: true,
      deleteArtifacts: false,
      releaseWorktree: true,
      cleanupGitSafety: false,
      at: Date.now()
    });
    cleanup = await advanceSessionLifecycleCleanup({
      store: f.store,
      sessionHost: f.host,
      sessionWorktrees: f.worktrees
    }, cleanup);
    f.store.finalizeSessionLifecycleCleanup({ operationId: cleanup.operationId, at: Date.now() });

    expect(await pathExists(wt.path)).toBe(false);
    expect(await git(f.repo, "branch", "--list")).not.toContain(wt.branch);
    expect(f.store.findSession(sessionId)?.descriptor.deletedAt).toBeDefined();
  });
});
