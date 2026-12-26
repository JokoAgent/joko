import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthenticatedCodeHostProvider, CodeHostProviderRetryableError, CodeHostProviderUnavailableError, PublicCodeHostProvider, type CodeHostProvider, type CodeHostProviderResult } from "@joko/code-host";
import type { SchedulePullRequestRule } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { SchedulePullRequestAuthorization, SchedulePullRequestWatcher } from "./schedule-pull-request-watcher.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function createFixture(
  responses: CodeHostProviderResult[] | ((authority: SchedulePullRequestAuthorization) => readonly CodeHostProvider[]),
  rule: SchedulePullRequestRule = { url: "https://github.com/acme/repo/pull/42", change: "any" },
  timed = false
) {
  const dir = mkdtempSync(join(tmpdir(), "joko-pr-watch-"));
  const store = new OperationalStore(join(dir, "store.db"));
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.upsertBackend({
    id: "b1", adapterKind: "fixture", displayName: "B1", version: "1", instanceGeneration: 0,
    health: "healthy", installationState: "installed", authenticationState: "not_required",
    capabilities: new Map(), models: [], tools: [], diagnostics: []
  });
  store.upsertTarget({
    id: "t1", backendId: "b1", displayName: "T1", workspaceRoot: dir, managed: false, trusted: true
  });
  store.createSession({
    id: "s1", targetId: "t1", backendId: "b1",
    binding: { opaqueRef: "ref", nativeSessionId: "nat", generation: 1 },
    title: "PR task", fastMode: false, permissionMode: "ask", planMode: false,
    archived: false, pinned: false, createdAt: 1, updatedAt: 1
  });
  store.upsertSchedule({
    id: "sched-pr",
    name: "Watch PR",
    kind: timed ? "interval" : "manual",
    ...(timed ? { anchorAt: 1, expression: "300000", nextRunAt: 900_001 } : {}),
    now: 1,
    timezone: "UTC",
    enabled: true,
    sessionMode: "bound",
    sessionId: "s1",
    targetId: "t1",
    backendId: "b1",
    prompt: { text: "Check PR", images: [], files: [], mentions: [], disposition: "prompt" },
    overlapPolicy: "skip",
    misfirePolicy: "skip",
    executionSnapshot: {
      scheduler: {
        format: 1,
        silentWhenIdle: false,
        notify: { desktop: false },
        executionMode: "agent",
        followPullRequest: rule
      }
    }
  });

  let index = 0;
  let clock = 1_000_000;
  const dispatch = vi.fn<ConstructorParameters<typeof SchedulePullRequestWatcher>[0]["dispatch"]>().mockResolvedValue(true);
  const authority = new SchedulePullRequestAuthorization(
    store,
    { canFollowPullRequestInTask: () => true },
    () => clock
  );
  const providers: readonly CodeHostProvider[] = typeof responses === "function" ? responses(authority) : [{
    capability: "code-host.pull-request",
    minimumTimeToLiveMs: 60_000,
    supports: () => true,
    getPullRequest: vi.fn(async () => responses[Math.min(index++, responses.length - 1)]!)
  }];
  const endMergedFollow = vi.fn();
  const watcher = new SchedulePullRequestWatcher({
    store,
    authority,
    providers,
    now: () => clock,
    ownsScheduler: () => true,
    dispatch,
    endMergedFollow
  });
  return {
    watcher,
    store,
    endMergedFollow,
    dispatch,
    async pollOnce() {
      await watcher.tick();
    },
    advance(ms: number) { clock += ms; }
  };
}

function prResult(overrides: Partial<CodeHostProviderResult>): CodeHostProviderResult {
  return {
    state: "open",
    draft: false,
    title: "PR 42",
    headBranch: "feat/x",
    checks: { total: 4, passed: 1, failed: 0, pending: 3, skipped: 0 },
    activity: {
      headSha: "abc123",
      checks: ["a:pass", "b:pending", "c:pending", "d:pending"],
      mergeState: "CLEAN"
    },
    ...overrides
  };
}

describe("ending recurring PR follows", () => {
  const mergedAt = 900_000;
  const rule = { url: "https://github.com/acme/repo/pull/42", change: "review" } as const;
  const merged = prResult({ state: "merged", activity: { mergedAt } });

  it.each([
    ["success", -1, false], ["skipped", 0, false], ["failed", 1, false], ["completed", 0, true], ["success", 1, true]
  ] as const)("checks %s by fire time at merge offset %i before running the timer", async (status, offset, ends) => {
    const f = createFixture([merged], rule, true);
    f.store.recordScheduleOccurrence({ scheduleId: "sched-pr", runId: "check", status,
      firedAt: mergedAt + offset, finishedAt: mergedAt + 1_000 });
    const schedule = f.store.getSchedule("sched-pr");
    const fire = vi.fn(async () => undefined);
    await f.watcher.tick(new Map([[schedule.id, { revision: schedule.revision, fire }]]));
    expect(f.endMergedFollow).toHaveBeenCalledTimes(ends ? 1 : 0);
    expect(fire).toHaveBeenCalledTimes(ends ? 0 : 1);
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("ends at two hours only on a verified merge after creation and leaves manual watches alone", async () => {
    const f = createFixture([merged], rule, true);
    f.advance(mergedAt + 7_200_000 - 1_000_000 - 5_000);
    await f.pollOnce();
    expect(f.endMergedFollow).not.toHaveBeenCalled();
    f.advance(5_000);
    await f.pollOnce();
    expect(f.endMergedFollow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "sched-pr" }), rule, mergedAt);
    for (const [result, timed] of [
      [merged, false], [prResult({ state: "closed", activity: { mergedAt } }), true],
      [prResult({ state: "merged", activity: { mergedAt: 1 } }), true], [prResult({ state: "merged", activity: {} }), true]
    ] as const) {
      const other = createFixture([result], rule, timed);
      other.advance(8_000_000);
      await other.pollOnce();
      expect(other.endMergedFollow).not.toHaveBeenCalled();
    }
  });

  it("discards a late merge when the original schedule is edited during the read", async () => {
    let resolve!: (result: CodeHostProviderResult) => void;
    const response = new Promise<CodeHostProviderResult>(complete => { resolve = complete; });
    const read = vi.fn(() => response);
    const f = createFixture(() => [{ capability: "code-host.pull-request", supports: () => true, getPullRequest: read }], rule, true);
    f.advance(8_000_000);
    const pending = f.watcher.tick();
    expect(read).toHaveBeenCalledOnce();
    const current = f.store.getSchedule("sched-pr");
    f.store.upsertSchedule({ ...current, name: "Revised", expectedRevision: current.revision });
    resolve(merged);
    await pending;
    expect(f.endMergedFollow).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
  });
});

describe("timed GitLab work recovery", () => {
  const url = "https://git.team.example/group/project/-/merge_requests/7";
  const rule = { url, change: "any" } as const;
  const headSha = "a".repeat(40);
  it("reports only the current authorized status read and never turns a failed lookup into a successful skip", async () => {
    const read = vi.fn<CodeHostProvider["getPullRequest"]>()
      .mockResolvedValueOnce(prResult({})).mockRejectedValueOnce(new Error("private provider response"))
      .mockResolvedValueOnce(prResult({}));
    const f = createFixture(() => [{ capability: "code-host.pull-request", supports: () => true,
      minimumTimeToLiveMs: 60_000, getPullRequest: read }], rule, true);
    const schedule = f.store.getSchedule("sched-pr");
    const fire = vi.fn(async () => undefined);
    const tick = (revision: bigint) => f.watcher.tick(new Map([[schedule.id, { revision, fire }]]));
    await tick(schedule.revision);
    expect(fire).toHaveBeenLastCalledWith({ succeeded: true, durationMs: 0 });
    const edited = f.store.upsertSchedule({ ...schedule, name: "Changed", expectedRevision: schedule.revision, now: 1_000_001 });
    await tick(edited.revision);
    expect(fire).toHaveBeenLastCalledWith({ succeeded: false, durationMs: 0 });
    await tick(schedule.revision);
    expect(fire).toHaveBeenCalledTimes(2);
    await tick(edited.revision);
    expect(fire).toHaveBeenLastCalledWith({ succeeded: false, durationMs: 0 });
    expect(read).toHaveBeenCalledTimes(2);
    f.advance(60_000);
    await tick(edited.revision);
    expect(fire).toHaveBeenLastCalledWith({ succeeded: true, durationMs: 0 });
    expect(f.dispatch).not.toHaveBeenCalled();
  });
  const due = async (f: ReturnType<typeof createFixture>) => {
    const schedule = f.store.getSchedule("sched-pr");
    const fire = vi.fn(async () => schedule);
    await f.watcher.tick(new Map([[schedule.id, { revision: schedule.revision, fire }]]));
    expect(fire).toHaveBeenCalledOnce();
  };
  it.each([
    ["conflict", { hasConflicts: true }, 1],
    ["failed jobs", { checks: { total: 1, passed: 0, pending: 0, skipped: 0, failed: 1 } }, 1],
    ["discussion", { unresolvedReviewThreadCount: 1 }, 1],
    ["failed pipeline", { activity: { headSha, pipelineStatus: "FAILED" } }, 1],
    ["blocking discussion", { activity: { headSha, blockingDiscussionsResolved: false } }, 1],
    ["draft", { draft: true, hasConflicts: true }, 0],
    ["healthy", { unresolvedReviewThreadCount: 0 }, 0],
    ["unknown", {}, 0]
  ] as const)("reconciles an open MR with %s only on a due any-change check", async (_, changes, expected) => {
    const mr = prResult(changes);
    const f = createFixture([mr], rule, true);
    await f.pollOnce();
    expect(f.dispatch).not.toHaveBeenCalled();
    await due(f);
    expect(f.dispatch).toHaveBeenCalledTimes(expected);
    const checks = createFixture([mr], { url, change: "checks" }, true);
    await due(checks);
    expect(checks.dispatch).not.toHaveBeenCalled();
  });

  it.each([0, 1])("waits for the timer on the first GitLab job summary (%i failures)", async failed => {
    const unknown = { state: "open", draft: false, title: "Test", headBranch: "feat", activity: { headSha } } as const;
    const known = { ...unknown, checks: { total: 1, passed: 1 - failed, failed, pending: 0, skipped: 0 },
      activity: { headSha, checks: [`failed:${failed}`, `passed:${1 - failed}`] } };
    const f = createFixture([unknown, known], rule, true);
    await due(f);
    f.advance(65_000);
    await f.pollOnce();
    expect(f.dispatch).not.toHaveBeenCalled();
    await due(f);
    expect(f.dispatch).toHaveBeenCalledTimes(failed);
  });

  it.each(["success", "queued", "running", "dispatch_unknown", "ambiguous", "failed"])(
    "keeps the original %s observation across restart and incomplete summaries", async status => {
      const mr = prResult({ activity: { headSha, pipelineId: "1" }, unresolvedReviewThreadCount: 1 });
      const f = createFixture([mr, prResult({ activity: { headSha, pipelineId: "1" } }), mr], rule, true);
      await due(f);
      const receipt = f.dispatch.mock.calls[0]![1];
      f.store.recordScheduleOccurrence({ scheduleId: "sched-pr", runId: "original", sessionId: "s1",
        status: status === "ambiguous" ? "failed" : status, firedAt: receipt.observedAt,
        detail: { pullRequestUrl: url, mergeRequest: receipt.mergeRequest,
          ...(status === "ambiguous" ? { error: { stateMayHaveChanged: true } } : {}) } });
      f.watcher.stop();
      f.advance(300_000);
      await due(f);
      expect(f.dispatch).toHaveBeenCalledTimes(1);
      f.advance(300_000);
      await due(f);
      expect(f.dispatch).toHaveBeenCalledTimes(status === "failed" ? 2 : 1);
    });

  it("preserves the pending operation and never carries an old summary onto a new head", async () => {
    const mr = prResult({ activity: { headSha }, unresolvedReviewThreadCount: 1 });
    const pushed = { state: "open", draft: false, title: "Next", headBranch: "next", activity: { headSha: "b".repeat(40) } } as const;
    const f = createFixture([mr, mr, pushed], rule, true);
    f.dispatch.mockResolvedValueOnce(false);
    await due(f);
    f.watcher.stop();
    f.advance(300_000);
    await due(f);
    expect(f.dispatch.mock.calls[1]![1]).toEqual(f.dispatch.mock.calls[0]![1]);
    f.advance(300_000);
    await due(f);
    expect(f.dispatch.mock.calls[2]![1].mergeRequest?.observation).toMatchObject({ headSha: pushed.activity.headSha });
    expect(f.dispatch.mock.calls[2]![1].mergeRequest?.observation).not.toHaveProperty("threads");
    expect(f.dispatch.mock.calls[2]![1].mergeRequest?.observation).not.toHaveProperty("checkCounts");
  });
});

describe("SchedulePullRequestWatcher CI jitter and draft filtering", () => {
  it.each([
    ["any", "dirty", undefined, 1],
    ["any", "BEHIND", undefined, 1],
    ["any", undefined, true, 1],
    ["any", "clean", false, 0],
    ["any", "blocked", undefined, 0],
    ["review", "dirty", true, 0],
    ["checks", "behind", true, 0]
  ] as const)("filters first readable GitHub mergeability for %s (%s, conflicts=%s)", async (change, mergeState, hasConflicts, expected) => {
    const headSha = "a".repeat(40);
    const unknown = prResult({ activity: { headSha } });
    const known = prResult({ activity: { headSha, ...(mergeState === undefined ? {} : { mergeState }) },
      ...(hasConflicts === undefined ? {} : { hasConflicts }) });
    const f = createFixture([unknown, known, prResult({ activity: { headSha, mergeState: "UNKNOWN" } }), known],
      { url: "https://github.com/acme/repo/pull/42", change });
    for (const calls of [0, expected, expected, expected]) {
      await f.pollOnce();
      expect(f.dispatch).toHaveBeenCalledTimes(calls);
      f.advance(65_000);
    }
  });

  it("keeps GitHub mergeability on the same head but resets it on a push", async () => {
    const headSha = "b".repeat(40);
    const clean = prResult({ activity: { headSha, mergeState: "clean" }, hasConflicts: false });
    const f = createFixture([
      prResult({ activity: { headSha: "a".repeat(40), mergeState: "dirty" }, hasConflicts: true }),
      prResult({ activity: { headSha } }), clean, { ...clean, hasConflicts: true },
      prResult({ activity: { headSha } }), clean
    ]);
    for (const calls of [0, 1, 1, 2, 2, 3]) {
      await f.pollOnce();
      expect(f.dispatch).toHaveBeenCalledTimes(calls);
      f.advance(65_000);
    }
  });

  it.each([
    ["https://github.com/acme/repo/pull/42", "review", 0],
    ["https://github.com/acme/repo/pull/42", "any", 1],
    ["https://git.team.example/group/project/-/merge_requests/7", "review", 1]
  ] as const)("distinguishes discussion from review activity on %s for %s", async (url, change, afterComment) => {
    const observed = (commentCount: number, unresolvedReviewThreadCount: number) =>
      prResult({ activity: { headSha: "abc", commentCount }, unresolvedReviewThreadCount });
    const f = createFixture([observed(1, 0), observed(2, 0), observed(2, 1)], { url, change });
    await f.pollOnce();
    expect(f.dispatch).not.toHaveBeenCalled();
    f.advance(65_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(afterComment);
    f.advance(65_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(afterComment + 1);
    expect(f.dispatch.mock.calls.at(-1)?.[1]).toMatchObject({ url });
  });

  it.each([
    ["https://github.com/acme/repo/pull/42", "review", 0, 1],
    ["https://github.com/acme/repo/pull/42", "review", 2, 1],
    ["https://github.com/acme/repo/pull/42", "any", 0, 1],
    ["https://github.com/acme/repo/pull/42", "checks", 1, 0],
    ["https://git.team.example/group/project/-/merge_requests/7", "review", 2, 0],
    ["https://git.team.example/group/project/-/merge_requests/7", "any", 0, 0]
  ] as const)("filters first readable review threads on %s for %s (count=%s)", async (url, change, count, expected) => {
    const unknown = prResult({ activity: { headSha: "a".repeat(40), reviewDecision: "none", commentCount: 3, reviewCommentCount: 5 } });
    const known = { ...unknown, unresolvedReviewThreadCount: count };
    const f = createFixture([unknown, known, unknown, known], { url, change });
    for (const calls of [0, expected, expected, expected]) {
      await f.pollOnce();
      expect(f.dispatch).toHaveBeenCalledTimes(calls);
      f.advance(65_000);
    }
  });

  it("keeps cold review threads quiet and clears them only on a confirmed GitHub push", async () => {
    const fixed = { reviewDecision: "none", commentCount: 3, reviewCommentCount: 5 };
    const a = prResult({ activity: { ...fixed, headSha: "a".repeat(40) } });
    const b = prResult({ activity: { ...fixed, headSha: "b".repeat(40) } });
    const known = { ...a, unresolvedReviewThreadCount: 1 };
    const f = createFixture([
      known, a, known, b, { ...b, unresolvedReviewThreadCount: 101 },
      prResult({ activity: fixed, unresolvedReviewThreadCount: 1 }), { ...b, unresolvedReviewThreadCount: 1 }
    ], { url: "https://github.com/acme/repo/pull/42", change: "review" });
    for (const calls of [0, 0, 0, 0, 0, 0, 1]) {
      await f.pollOnce();
      expect(f.dispatch).toHaveBeenCalledTimes(calls);
      f.advance(65_000);
    }
  });

  it("accepts verified GitHub review threads once across stale GraphQL and public fallback", async () => {
    const sha = "a".repeat(40);
    const rest = { state: "open", draft: false, merged: false, merged_at: null, title: "PR",
      head: { ref: "feature", sha }, comments: 3, review_comments: 5 };
    let signedIn = true, truncated = true;
    let headRefOid = sha;
    const authenticated = vi.fn<typeof globalThis.fetch>(async input => new URL(String(input)).pathname === "/graphql"
      ? Response.json({ data: { repository: { pullRequest: { headRefOid, reviewDecision: null,
        reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: truncated } }
      } } } }) : Response.json(rest));
    const anonymous = vi.fn<typeof globalThis.fetch>(async input => new URL(String(input)).pathname.includes("/pulls/")
      ? Response.json({ ...rest, unresolvedReviewThreadCount: 7 }) : Response.json({}));
    const f = createFixture(authorization => [
      new AuthenticatedCodeHostProvider({ authorization, credentialSource: {
        readCredential: async () => signedIn ? { token: "gho_review_fixture", generation: 1 } : undefined,
        isCurrent: () => signedIn
      }, fetch: authenticated }),
      new PublicCodeHostProvider({ fetch: anonymous })
    ], { url: "https://github.com/acme/repo/pull/42", change: "review" });
    const poll = async (ms: number, calls: number) => {
      f.advance(ms);
      await f.pollOnce();
      expect(f.dispatch).toHaveBeenCalledTimes(calls);
    };
    await poll(0, 0);
    truncated = false;
    headRefOid = "b".repeat(40);
    await poll(65_000, 0);
    expect(anonymous).not.toHaveBeenCalled();
    signedIn = false;
    await poll(65_000, 0);
    expect(anonymous).toHaveBeenCalledTimes(3);
    signedIn = true;
    headRefOid = sha;
    await poll(3_600_001, 1);
    signedIn = false;
    await poll(65_000, 1);
    signedIn = true;
    await poll(3_600_001, 1);
    expect(authenticated).toHaveBeenCalledTimes(8);
    expect(anonymous).toHaveBeenCalledTimes(6);
  });

  it("retains the same pending wakeup until its promotion retry time", async () => {
    const f = createFixture([prResult({ draft: true }), prResult({ draft: false })]);
    await f.pollOnce();
    f.dispatch.mockImplementationOnce(async (_schedule, wakeup) => ({ retryAt: wakeup.observedAt + 15_000 }));
    f.advance(65_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    const wakeup = f.dispatch.mock.calls[0]![1];
    f.advance(10_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    f.advance(5_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(2);
    expect(f.dispatch.mock.calls[1]![1]).toMatchObject({ operationId: wakeup.operationId, observedAt: wakeup.observedAt });
    f.advance(5_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(2);
  });

  it("suppresses mid-flight pending CI ticks and triggers when CI completes or fails", async () => {
    const f = createFixture([
      // Baseline
      prResult({ checks: { total: 4, passed: 1, failed: 0, pending: 3, skipped: 0 }, activity: { headSha: "abc", checks: ["a:pass", "b:pending", "c:pending", "d:pending"] } }),
      // Mid-flight tick: another check passed, still pending > 0 and failed unchanged -> suppress
      prResult({ checks: { total: 4, passed: 2, failed: 0, pending: 2, skipped: 0 }, activity: { headSha: "abc", checks: ["a:pass", "b:pass", "c:pending", "d:pending"] } }),
      // Mid-flight failure: failed count increases -> trigger
      prResult({ checks: { total: 4, passed: 2, failed: 1, pending: 1, skipped: 0 }, activity: { headSha: "abc", checks: ["a:pass", "b:pass", "c:fail", "d:pending"] } }),
      // Final completion: pending reaches 0 -> trigger
      prResult({ checks: { total: 4, passed: 3, failed: 1, pending: 0, skipped: 0 }, activity: { headSha: "abc", checks: ["a:pass", "b:pass", "c:fail", "d:pass"] } })
    ]);

    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(0);

    f.advance(65_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(0);

    f.advance(65_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(1);

    f.advance(65_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["https://github.com/acme/repo/pull/42", "checks", false, 1],
    ["https://github.com/acme/repo/pull/42", "any", false, 1],
    ["https://github.com/acme/repo/pull/42", "review", false, 0],
    ["https://github.com/acme/repo/pull/42", "checks", true, 0],
    ["https://git.team.example/group/project/-/merge_requests/7", "checks", false, 0]
  ] as const)("filters the first complete rollup for %s (%s, draft=%s)", async (url, change, draft, expected) => {
    const unknown: CodeHostProviderResult = {
      state: "open", draft, title: "Large PR", headBranch: "feat/x", activity: { headSha: "a".repeat(40) }
    };
    const known = { ...unknown, checks: { total: 128, passed: 120, failed: 1, pending: 4, skipped: 3 } };
    const f = createFixture([unknown, known, unknown, known], { url, change });
    for (const calls of [0, expected, expected, expected]) {
      await f.pollOnce();
      expect(f.dispatch).toHaveBeenCalledTimes(calls);
      f.advance(65_000);
    }
  });

  it("keeps a cold GitHub rollup and equivalent detail transitions quiet", async () => {
    const headSha = "a".repeat(40);
    const passing = prResult({ activity: { headSha }, checks: { total: 1, passed: 1, failed: 0, pending: 0, skipped: 0 } });
    const failing = prResult({ activity: { headSha }, checks: { total: 1, passed: 0, failed: 1, pending: 0, skipped: 0 } });
    const detailed = { ...passing, activity: { headSha, checks: ["check:completed:success"] } };
    const f = createFixture([passing, detailed, passing, detailed, failing,
      { ...failing, activity: { headSha, checks: ["check:completed:failure"] } }]);
    for (const calls of [0, 0, 0, 0, 1, 1]) {
      await f.pollOnce();
      expect(f.dispatch).toHaveBeenCalledTimes(calls);
      f.advance(65_000);
    }
  });

  it("waits for a verified GitHub rollup again after a push without a summary", async () => {
    const unknown: CodeHostProviderResult = {
      state: "open", draft: false, title: "PR", headBranch: "feat/x", activity: { headSha: "a".repeat(40) }
    };
    const pushed = { ...unknown, activity: { headSha: "b".repeat(40) } };
    const checks = { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 };
    const f = createFixture([unknown, { ...unknown, checks: { ...checks, total: 1 } }, { ...unknown, checks, activity: {} },
      { ...unknown, checks }, pushed, { ...pushed, checks }], { url: "https://github.com/acme/repo/pull/42", change: "checks" });
    for (const calls of [0, 0, 0, 1, 1, 2]) {
      await f.pollOnce();
      expect(f.dispatch).toHaveBeenCalledTimes(calls);
      f.advance(65_000);
    }
  });

  it("uses the rollup for a large PR when individual checks are unavailable", async () => {
    const rollup = (failed: number, pending: number) => prResult({
      checks: { total: 150, passed: 150 - failed - pending, failed, pending, skipped: 0 },
      activity: { headSha: "abc" }
    });
    const f = createFixture([rollup(0, 3), rollup(0, 2), rollup(1, 1), rollup(1, 0)]);
    for (const calls of [0, 0, 1, 2]) {
      await f.pollOnce();
      expect(f.dispatch).toHaveBeenCalledTimes(calls);
      f.advance(65_000);
    }
  });

  it("suppresses checks and mergeability churn while a PR stays draft, then fires when marked ready", async () => {
    const f = createFixture([
      prResult({ draft: true, checks: { total: 2, passed: 0, failed: 0, pending: 2, skipped: 0 }, activity: { headSha: "abc", checks: ["a:pending", "b:pending"], mergeState: "CLEAN" } }),
      prResult({ draft: true, checks: { total: 2, passed: 0, failed: 2, pending: 0, skipped: 0 }, activity: { headSha: "abc", checks: ["a:fail", "b:fail"], mergeState: "DIRTY" } }),
      prResult({ draft: false, checks: { total: 2, passed: 0, failed: 2, pending: 0, skipped: 0 }, activity: { headSha: "abc", checks: ["a:fail", "b:fail"], mergeState: "DIRTY" } })
    ]);

    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(0);

    f.advance(65_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(0);

    f.advance(65_000);
    await f.pollOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });

  it("tracks PR watcher health and signals onDegraded immediately on provider outage or stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "joko-pr-health-"));
    const store = new OperationalStore(join(dir, "store.db"));
    cleanups.push(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    store.upsertBackend({
      id: "b1", adapterKind: "fixture", displayName: "B1", version: "1", instanceGeneration: 0,
      health: "healthy", installationState: "installed", authenticationState: "not_required",
      capabilities: new Map(), models: [], tools: [], diagnostics: []
    });
    store.upsertTarget({
      id: "t1", backendId: "b1", displayName: "T1", workspaceRoot: dir, managed: false, trusted: true
    });
    store.createSession({
      id: "s1", targetId: "t1", backendId: "b1",
      binding: { opaqueRef: "ref", nativeSessionId: "nat", generation: 1 },
      title: "PR task", fastMode: false, permissionMode: "ask", planMode: false,
      archived: false, pinned: false, createdAt: 1, updatedAt: 1
    });
    const prUrl = "https://github.com/acme/repo/pull/77";
    store.upsertSchedule({
      id: "sched-health",
      name: "Watch PR health",
      kind: "interval",
      anchorAt: 1,
      expression: "300000",
      nextRunAt: 2_000_000,
      now: 1,
      timezone: "UTC",
      enabled: true,
      sessionMode: "bound",
      sessionId: "s1",
      targetId: "t1",
      backendId: "b1",
      prompt: { text: "Check PR", images: [], files: [], mentions: [], disposition: "prompt" },
      overlapPolicy: "skip",
      misfirePolicy: "skip",
      executionSnapshot: {
        scheduler: {
          format: 1,
          silentWhenIdle: false,
          notify: { desktop: false },
          executionMode: "agent",
          followPullRequest: { url: prUrl, change: "any" }
        }
      }
    });

    let clock = 1_000_000;
    let mode: "ok" | "retryable" | "unavailable" = "ok";
    const degradedCalls: Array<readonly string[]> = [];
    const authority = new SchedulePullRequestAuthorization(store, { canFollowPullRequestInTask: () => true }, () => clock);
    const watcher = new SchedulePullRequestWatcher({
      store,
      authority,
      providers: [{
        capability: "code-host.pull-request",
        minimumTimeToLiveMs: 60_000,
        supports: () => true,
        getPullRequest: async () => {
          if (mode === "retryable") throw new CodeHostProviderRetryableError(60_000);
          if (mode === "unavailable") throw new CodeHostProviderUnavailableError("Offline");
          return prResult({});
        }
      }],
      now: () => clock,
      ownsScheduler: () => true,
      onDegraded: (urls) => degradedCalls.push(urls),
      dispatch: vi.fn().mockResolvedValue(true)
    });

    expect(watcher.isUrlHealthy(prUrl)).toBe(false);
    await watcher.tick();
    expect(watcher.isUrlHealthy(prUrl)).toBe(true);
    expect(degradedCalls).toEqual([]);

    mode = "retryable";
    clock += 65_000;
    await watcher.tick();
    expect(watcher.isUrlHealthy(prUrl)).toBe(false);
    expect(degradedCalls).toEqual([[prUrl]]);

    mode = "ok";
    clock += 65_000;
    await watcher.tick();
    expect(watcher.isUrlHealthy(prUrl)).toBe(true);

    mode = "unavailable";
    clock += 65_000;
    await watcher.tick();
    expect(watcher.isUrlHealthy(prUrl)).toBe(false);
    expect(degradedCalls).toEqual([[prUrl], [prUrl]]);

    mode = "ok";
    clock += 65_000;
    await watcher.tick();
    expect(watcher.isUrlHealthy(prUrl)).toBe(true);
    watcher.stop();
    expect(watcher.isUrlHealthy(prUrl)).toBe(false);
    expect(degradedCalls).toEqual([[prUrl], [prUrl], [prUrl]]);
  });
});
