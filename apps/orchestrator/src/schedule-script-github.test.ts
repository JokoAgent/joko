import { CODE_HOST_PULL_REQUEST_CAPABILITY, type CodeHostProvider, type CodeHostScriptFact } from "@joko/code-host";
import type { OperationalStore, ScheduleRecord } from "@joko/store";
import { describe, expect, it, vi } from "vitest";
import { HostScheduleScriptCapabilityBroker } from "./schedule-script-capability-broker.js";
import { ScheduleScriptGithub } from "./schedule-script-github.js";
import type { SessionHost } from "./session-host.js";

function fixture() {
  let now = 1_000, revision = "owner-1", generation = 1;
  let comments: readonly CodeHostScriptFact[] = [{ id: "c1", body: "First" }, { id: "c2", body: "Second" }];
  let partial = false;
  const capabilities = ["github.read"];
  const schedule = { id: "schedule", targetId: "project", backendId: "pi", sessionMode: "bound", sessionId: "task",
    createdAt: 123, executionSnapshot: { scheduler: { format: 1, silentWhenIdle: false, notify: { desktop: false }, executionMode: "script",
      scriptConfig: { command: "node probe.mjs", capabilities } } } } as unknown as ScheduleRecord;
  const store = {
    findSchedule: () => schedule, getSchedule: () => schedule,
    getTarget: () => ({ descriptor: { trusted: true } }),
    findSession: () => ({ descriptor: { id: "task" } }), scheduleMatchesSession: () => true
  } as unknown as OperationalStore;
  const host = { canFollowPullRequestInTask: () => true } as unknown as SessionHost;
  const result = () => {
    const original = generation;
    const complete = { items: [], partial: false };
    return {
      state: "open" as const, draft: false, title: "Bound PR", headBranch: "topic",
      checks: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 }, unresolvedReviewThreadCount: 0,
      activity: { headSha: "a".repeat(40) }, scriptObservation: { generation, baseBranch: "main",
        details: { comments: { items: comments, partial }, threads: complete, reviews: complete, checks: complete },
        assertCurrent() { if (original !== generation) throw new Error("Rotated"); } }
    };
  };
  const authorized = vi.fn<CodeHostProvider["getPullRequest"]>(async () => result());
  const anonymous = vi.fn<CodeHostProvider["getPullRequest"]>(async () => ({
    state: "open", draft: true, title: "Public only", headBranch: "public"
  }));
  const provider = (getPullRequest: CodeHostProvider["getPullRequest"]): CodeHostProvider => ({
    capability: CODE_HOST_PULL_REQUEST_CAPABILITY, minimumTimeToLiveMs: 100, supports: () => true, getPullRequest
  });
  const reader = new ScheduleScriptGithub({
    store, host, now: () => now, providers: [provider(authorized)], publicProviders: [provider(anonymous)],
    authorization: {
      authorize: (sessionOwnerId, reference) => reference.key === "github.com/acme/project#7" && sessionOwnerId === "task" ?
        { sessionOwnerId, referenceKey: reference.key, ownerRevision: revision } : undefined,
      isCurrent: value => value.ownerRevision === revision
    }
  });
  const broker = new HostScheduleScriptCapabilityBroker(store, host, undefined, reader);
  const call = (method: string, params: Record<string, unknown> = {}, grant = true) => broker.call({
    id: "call", method: "github.get_pr_" + method, params: { pr: { repo: "Acme/Project", number: 7 }, ...params }
  }, grant ? new Set(["github.read"] as const) : new Set(["sessions.dispatch"] as const), {
    schedule, signal: new AbortController().signal, runId: "run", assertCurrent() {}
  }) as Promise<{ next_cursor: string }>;
  return { call, anonymous, authorized, result, capabilities, advance: () => { now += 1_000; },
    rotate: () => { generation++; }, reassociate: () => { revision = "next"; },
    replace: (items: readonly CodeHostScriptFact[], incomplete = false) => { comments = items; partial = incomplete; } };
}

describe("GitHub script observations", () => {
  it("uses credentials only for the exact associated task and rejects mixed or remote selectors", async () => {
    const { call, anonymous, authorized } = fixture();
    await expect(call("status", {}, false)).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    for (const params of [{ device: "peer" }, { pr: { url: "https://gitlab.com/group/name/-/merge_requests/3" } },
      { pr: { url: "https://github.com/acme/project/pull/7", number: 2 } }, { limit: 101 }, { token: "secret" }]) {
      await expect(call("status", params)).rejects.toMatchObject({ code: "INVALID_ARGS" });
    }
    expect(anonymous).not.toHaveBeenCalled();
    expect(authorized).not.toHaveBeenCalled();
    expect(await call("status", { pr: { url: "https://github.com/acme/project/pull/8" } })).toMatchObject({
      pr: { title: "Public only" }, checks: null, partial: true
    });
    expect(anonymous).toHaveBeenCalledTimes(1);
    expect(await call("status")).toMatchObject({ pr: { title: "Bound PR" }, partial: false });
    await call("status", { freshness: "refresh" });
    expect(authorized).toHaveBeenCalledTimes(1);
    expect(authorized).toHaveBeenCalledWith(expect.objectContaining({ number: 7 }),
      expect.objectContaining({ sessionOwnerId: "task", scriptObservation: true }));
  });

  it("rejects association changes and revoked grants during a read", async () => {
    const f = fixture();
    f.authorized.mockImplementationOnce(async () => { f.reassociate(); return f.result(); });
    await expect(f.call("status")).rejects.toThrow("association changed");
    f.authorized.mockImplementationOnce(async () => { f.capabilities.length = 0; return f.result(); });
    await expect(f.call("status")).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    expect(f.anonymous).not.toHaveBeenCalled();
  });

  it("pages details by exact revision and reports only complete observed changes without consuming the cursor", async () => {
    const f = fixture();
    const first = await f.call("details", { kind: "comments", limit: 1 });
    expect(first).toMatchObject({ items: [{ id: "c1" }], has_more: true });
    expect(await f.call("details", { kind: "comments", after: first.next_cursor })).toMatchObject({ items: [{ id: "c2" }], has_more: false });
    const baseline = await f.call("changes");
    expect(baseline).toMatchObject({ baseline: true, events: [] });
    f.advance();
    f.replace([], true);
    expect(await f.call("changes", { after: baseline.next_cursor, freshness: "refresh" })).toMatchObject({ errorCode: "GITHUB_OBSERVATION_INCOMPLETE" });
    f.advance();
    f.replace([{ id: "c2", body: "Edited" }]);
    const options = { after: baseline.next_cursor, freshness: "refresh", limit: 1 };
    const changes = await f.call("changes", options);
    expect(changes).toMatchObject({ has_more: true, events: [{ kind: "comments", item_id: "c2", fact: { body: "Edited" } }] });
    expect(await f.call("changes", options)).toEqual(changes);
    expect(await f.call("changes", { after: changes.next_cursor })).toMatchObject({
      has_more: false, events: [{ item_id: "c1", fact: { deleted: true } }]
    });
    expect(await f.call("details", { kind: "comments", after: first.next_cursor })).toMatchObject({ errorCode: "RESYNC_REQUIRED" });
    f.rotate();
    expect(await f.call("changes", options)).toMatchObject({ errorCode: "RESYNC_REQUIRED" });
  });
});
