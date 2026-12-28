import { execFile } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  CODE_HOST_PULL_REQUEST_CAPABILITY,
  parseCodeHostPullRequestReference,
  type CodeHostProvider,
  type CodeHostProviderResult,
  type CodeHostScriptDetailKind,
  type CodeHostScriptFact
} from "@joko/code-host";
import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CredentialVault } from "./credential-vault.js";
import { GithubReadService, SharedRead } from "./github-read-service.js";
import { PrMergedAutoSync, createStorePrMergedAutoSync, type PrMergedAutoSyncEvent } from "./pr-merged-auto-sync.js";
import {
  OperationalCodeHostSessionAuthorization,
  SessionCodeHostContextRuntime
} from "./session-code-host-context.js";
import { SessionHelperToolBridgeProvider } from "./session-helper-tool-provider.js";
import { mkdtempSync } from "./test-paths.js";

const execFileAsync = promisify(execFile);
const NOW = Date.UTC(2026, 7, 25, 9, 0, 0);
const openStores: OperationalStore[] = [];
const tempRoots: string[] = [];

const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync("git", args, {
    cwd,
    windowsHide: true,
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" }
  })).stdout.trim();

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function createGitFixture(root: string) {
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const local = join(root, "local");
  return {
    remote,
    seed,
    local,
    async init() {
      await git(root, "init", "--bare", remote);
      await git(root, "clone", remote, seed);
      await git(seed, "config", "user.email", "sync@example.test");
      await git(seed, "config", "user.name", "Sync Test");
      await git(seed, "checkout", "-b", "main");
      await writeFile(join(seed, "README.md"), "initial\n");
      await git(seed, "add", ".");
      await git(seed, "commit", "-m", "initial");
      await git(seed, "push", "-u", "origin", "main");
      await git(root, "clone", "--branch", "main", remote, local);
      await git(local, "config", "user.email", "sync@example.test");
      await git(local, "config", "user.name", "Sync Test");
      return git(local, "rev-parse", "HEAD");
    },
    async advanceRemote(content: string) {
      await writeFile(join(seed, "README.md"), content);
      await git(seed, "add", ".");
      await git(seed, "commit", "-m", "remote advance");
      await git(seed, "push", "origin", "main");
      return git(seed, "rev-parse", "HEAD");
    }
  };
}

function createStoreFixture(workspaceRoot: string, prUrl: string) {
  const root = mkdtempSync(join(tmpdir(), "joko-pr-auto-sync-store-"));
  tempRoots.push(root);
  const store = new OperationalStore(join(root, "state.sqlite"));
  openStores.push(store);
  store.upsertBackend({
    id: "pi-1",
    displayName: "Pi",
    version: "1",
    health: "healthy",
    adapterKind: "pi-stdio",
    instanceGeneration: 1,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-local",
    backendId: "pi-1",
    displayName: "Local Repo",
    workspaceRoot,
    trusted: true,
    managed: false
  });
  store.createSession({
    id: "session-1",
    backendId: "pi-1",
    targetId: "target-local",
    title: `Review ${prUrl}`,
    binding: { opaqueRef: "native-1", generation: 1 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: NOW,
    updatedAt: NOW
  });
  return { root, store };
}

describe("PrMergedAutoSync", () => {
  it("triggers fast-forward only on non-merged -> merged transitions, deduplicates inflight/cooldown, and respects reset", async () => {
    let now = 10_000;
    const synced: string[] = [];
    const sync = new PrMergedAutoSync({
      findLocalBaseReposForPr: async () => ["/repo/a"],
      fastForwardDefaultBranch: async (repo) => {
        synced.push(repo);
        return { status: "updated", branch: "main", updated: 1 };
      },
      now: () => now,
      cooldownMs: 10_000
    });

    // Cold observation of merged must never trigger sync.
    sync.observe("github:acme/repo#1", "merged");
    await sync.whenIdle();
    expect(synced).toEqual([]);

    // Open -> merged triggers once.
    sync.observe("github:acme/repo#2", "open");
    sync.observe("github:acme/repo#2", "merged");
    await sync.whenIdle();
    expect(synced).toEqual(["/repo/a"]);

    // Within cooldown, another PR merged for the same repo is skipped.
    sync.observe("github:acme/repo#3", "open");
    sync.observe("github:acme/repo#3", "merged");
    await sync.whenIdle();
    expect(synced).toEqual(["/repo/a"]);

    // After cooldown expires, a new non-merged -> merged transition syncs again.
    now += 15_000;
    sync.observe("github:acme/repo#4", "closed");
    sync.observe("github:acme/repo#4", "merged");
    await sync.whenIdle();
    expect(synced).toEqual(["/repo/a", "/repo/a"]);

    // Reset forgets history so a fresh merged observation does not trigger.
    sync.reset();
    now += 20_000;
    sync.observe("github:acme/repo#5", "merged");
    await sync.whenIdle();
    expect(synced).toEqual(["/repo/a", "/repo/a"]);
  });

  it("fast-forwards a real local Git base repo when SessionCodeHostContextRuntime observes open -> merged, and skips active tasks", { timeout: 60_000 }, async () => {
    const gitRoot = await realpath(mkdtempSync(join(tmpdir(), "joko-pr-auto-sync-git-")));
    tempRoots.push(gitRoot);
    const repo = createGitFixture(gitRoot);
    const initialHead = await repo.init();
    const prUrl = "https://github.com/acme/demo/pull/42";
    const { store } = createStoreFixture(repo.local, prUrl);

    let prState: "open" | "merged" = "open";
    let now = NOW;
    let sessionBusy = false;
    const events: PrMergedAutoSyncEvent[] = [];

    const autoSync = createStorePrMergedAutoSync({
      store,
      isSessionActive: () => sessionBusy,
      now: () => now,
      onEvent: (event) => events.push(event)
    });

    const provider: CodeHostProvider = {
      capability: CODE_HOST_PULL_REQUEST_CAPABILITY,
      supports: (reference) => reference.host === "github.com",
      async getPullRequest(): Promise<CodeHostProviderResult> {
        return { state: prState, draft: false, title: "Demo PR", headBranch: "feat/demo" };
      }
    };
    const runtime = new SessionCodeHostContextRuntime({
      store,
      providers: [provider],
      now: () => now,
      onPullRequestObserved: (observation) => autoSync.observePullRequest(observation)
    });

    // Initial refresh observes "open" -> does not sync.
    await runtime.refreshSession("session-1");
    await autoSync.whenIdle();
    expect(events).toEqual([]);
    expect(await git(repo.local, "rev-parse", "HEAD")).toBe(initialHead);

    // Remote advances and PR transitions open -> merged while task is active -> skipped ("busy").
    const mergedHead = await repo.advanceRemote("merged commit\n");
    prState = "merged";
    sessionBusy = true;
    now += 120_000;
    await runtime.refreshSession("session-1");
    await autoSync.whenIdle();
    expect(events).toHaveLength(1);
    expect(events[0]?.result).toEqual({ status: "skipped", reason: "busy" });
    expect(await git(repo.local, "rev-parse", "HEAD")).toBe(initialHead);

    // An unavailable activity read is not evidence that the checkout is idle.
    // Retry from new transitions so a leaked Git lock also fails the test.
    sessionBusy = false;
    for (const failure of ["hasActiveSessionBackgroundTasks", "listActiveSessionBackgroundTaskEvents"] as const) {
      autoSync.reset();
      prState = "open";
      now += 25 * 60 * 60_000;
      await runtime.refreshSession("session-1");
      const unavailable = vi.spyOn(store, failure).mockImplementationOnce(() => { throw new Error("unavailable"); });
      try {
        prState = "merged";
        now += 120_000;
        await runtime.refreshSession("session-1");
        await autoSync.whenIdle();
        expect(unavailable).toHaveBeenCalledWith("session-1");
        expect(events.at(-1)?.result).toEqual({ status: "skipped", reason: "error" });
        expect(await git(repo.local, "rev-parse", "HEAD")).toBe(initialHead);
      } finally { unavailable.mockRestore(); }
    }

    // Once the task is verifiably idle a fresh transition can fast-forward.
    autoSync.reset();
    prState = "open";
    now += 25 * 60 * 60_000;
    await runtime.refreshSession("session-1");
    await autoSync.whenIdle();

    prState = "merged";
    now += 120_000;
    await runtime.refreshSession("session-1");
    await autoSync.whenIdle();
    expect(events).toHaveLength(4);
    expect(events[3]?.result).toEqual({ status: "updated", branch: "main", updated: 1 });
    expect(await git(repo.local, "rev-parse", "HEAD")).toBe(mergedHead);
  });
});

describe("SharedRead and GithubReadService session helper integration", () => {
  it("shares an in-flight read across waiters and only aborts upstream when the last waiter aborts", async () => {
    const shared = new SharedRead();
    let resolveWork!: (value: string) => void;
    const work = new Promise<string>((resolve) => {
      resolveWork = resolve;
    });
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();

    const first = shared.wait(work, firstAbort.signal);
    const second = shared.wait(work, secondAbort.signal);
    firstAbort.abort(new Error("caller-1-cancelled"));
    await expect(first).rejects.toThrow("caller-1-cancelled");
    expect(shared.signal.aborted).toBe(false);

    resolveWork("shared-result");
    expect(await second).toBe("shared-result");

    // When the sole waiter aborts, the shared signal aborts.
    const solo = new SharedRead();
    const soloAbort = new AbortController();
    const pending = solo.wait(new Promise<string>(() => {}), soloAbort.signal);
    soloAbort.abort(new Error("solo-cancelled"));
    await expect(pending).rejects.toThrow("solo-cancelled");
    expect(solo.signal.aborted).toBe(true);
  });

  it("exposes paginated get_pr_status, get_pr_details, and get_pr_changes through SessionHelperToolBridgeProvider", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "joko-gh-helper-"));
    tempRoots.push(workspaceRoot);
    mkdirSync(workspaceRoot, { recursive: true });
    const prUrl = "https://github.com/acme/demo/pull/77";
    const { root, store } = createStoreFixture(workspaceRoot, prUrl);
    const vault = await CredentialVault.open(join(root, "master.key"));

    let now = NOW;
    let comments: CodeHostScriptFact[] = [
      { id: "c1", body: "first comment" },
      { id: "c2", body: "second comment" },
      { id: "c3", body: "third comment" }
    ];
    let headSha = "a".repeat(40);
    let fetchCalls = 0;

    const provider: CodeHostProvider = {
      capability: CODE_HOST_PULL_REQUEST_CAPABILITY,
      supports: (reference) => reference.host === "github.com",
      async getPullRequest(reference): Promise<CodeHostProviderResult> {
        fetchCalls += 1;
        const parsed = parseCodeHostPullRequestReference(prUrl)!;
        expect(reference.key).toBe(parsed.key);
        return {
          state: "open",
          draft: false,
          title: "Paginated PR",
          headBranch: "feat/paginate",
          hasConflicts: false,
          unresolvedReviewThreadCount: 1,
          checks: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 },
          activity: { headSha, reviewDecision: "APPROVED" },
          scriptObservation: {
            baseBranch: "main",
            generation: 1,
            journalScope: () => "token-hash-1",
            assertCurrent: () => {},
            details: {
              checks: { items: [{ id: "chk-1", name: "ci", conclusion: "SUCCESS" }], partial: false },
              threads: { items: [{ id: "thr-1", path: "src/a.ts", isResolved: false }], partial: false },
              comments: { items: comments, partial: false },
              reviews: { items: [{ id: "rev-1", state: "APPROVED" }], partial: false },
              rules: { items: [{ id: "1:pull_request", type: "pull_request", required_approving_review_count: 1 }], partial: false }
            },
            loadDetails: async (kind: CodeHostScriptDetailKind) => {
              const map: Record<CodeHostScriptDetailKind, { items: CodeHostScriptFact[]; partial: boolean }> = {
                checks: { items: [{ id: "chk-1", name: "ci", conclusion: "SUCCESS" }], partial: false },
                threads: { items: [{ id: "thr-1", path: "src/a.ts", isResolved: false }], partial: false },
                comments: { items: comments, partial: false },
                reviews: { items: [{ id: "rev-1", state: "APPROVED" }], partial: false },
                rules: { items: [{ id: "1:pull_request", type: "pull_request", required_approving_review_count: 1 }], partial: false }
              };
              return map[kind];
            }
          }
        };
      }
    };

    const githubRead = new GithubReadService({
      store,
      vault,
      host: { canFollowPullRequestInTask: () => true },
      authorization: new OperationalCodeHostSessionAuthorization(store),
      providers: [provider],
      publicProviders: [provider],
      now: () => now
    });

    const helper = new SessionHelperToolBridgeProvider({
      store,
      host: () => undefined,
      githubRead: () => githubRead
    });
    const ctx = { sessionId: "session-1", targetId: "target-local", generation: 1 };

    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await helper.callTool("call_tool", { name, args }, undefined, ctx);
      expect(result.isError).toBe(false);
      return result.structuredContent?.["data"] as Record<string, unknown>;
    };

    // 1. get_pr_status
    const status = await call("get_pr_status", { pr: { repo: "acme/demo", number: 77 } });
    expect(status).toMatchObject({
      ok: true,
      state: "open",
      head_branch: "feat/paginate",
      base_branch: "main",
      source_device: "local"
    });
    expect(fetchCalls).toBe(1);

    // 2. get_pr_details with cursor pagination across 2 pages + RESYNC_REQUIRED on drift
    const page1 = await call("get_pr_details", { pr: { url: prUrl }, kind: "comments", limit: 2 });
    expect(page1).toMatchObject({
      ok: true,
      kind: "comments",
      has_more: true
    });
    expect((page1["items"] as Array<{ id: string }>).map(i => i.id)).toEqual(["c1", "c2"]);

    const page2 = await call("get_pr_details", {
      pr: { url: prUrl },
      kind: "comments",
      limit: 2,
      after: page1["next_cursor"]
    });
    expect(page2).toMatchObject({ ok: true, has_more: false });
    expect((page2["items"] as Array<{ id: string }>).map(i => i.id)).toEqual(["c3"]);

    // 3. get_pr_changes baseline + incremental event delta + RESYNC_REQUIRED on bad cursor
    const baseline = await call("get_pr_changes", { pr: { url: prUrl } });
    expect(baseline).toMatchObject({ ok: true, baseline: true, events: [], has_more: false });

    // Mutate upstream comments + headSha and refresh
    comments = [...comments, { id: "c4", body: "fourth comment" }];
    headSha = "b".repeat(40);
    now += 120_000;

    // Old page1 details cursor now fails with RESYNC_REQUIRED
    const drifted = await call("get_pr_details", {
      pr: { url: prUrl },
      kind: "comments",
      limit: 2,
      after: page1["next_cursor"],
      freshness: "refresh"
    });
    expect(drifted).toMatchObject({ ok: false, errorCode: "RESYNC_REQUIRED" });

    // get_pr_changes emits the new head + c4 comment event
    const changes = await call("get_pr_changes", {
      pr: { url: prUrl },
      after: baseline["next_cursor"],
      freshness: "refresh"
    });
    expect(changes).toMatchObject({ ok: true, baseline: false });
    const events = changes["events"] as Array<{ kind: string; item_id: string }>;
    expect(events.map(e => `${e.kind}:${e.item_id}`)).toEqual(["head:head", "comments:c4"]);

    // Verify encrypted session journal persisted and reopens cleanly on a fresh GithubReadService instance
    const reopened = new GithubReadService({
      store,
      vault,
      host: { canFollowPullRequestInTask: () => true },
      authorization: new OperationalCodeHostSessionAuthorization(store),
      providers: [provider],
      publicProviders: [provider],
      now: () => now
    });
    const replayed = await reopened.readForSession(
      "get_pr_changes",
      { pr: { url: prUrl }, after: baseline["next_cursor"] },
      { session: store.getSession("session-1").descriptor }
    );
    expect(replayed).toMatchObject({ ok: true });
    expect((replayed["events"] as Array<{ kind: string; item_id: string }>).map(e => `${e.kind}:${e.item_id}`)).toEqual([
      "head:head",
      "comments:c4"
    ]);
  });
});
