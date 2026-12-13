import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE_HOST_PULL_REQUEST_CAPABILITY, type CodeHostProvider, type CodeHostScriptFact } from "@joko/code-host";
import { OperationalStore, type ScheduleRecord } from "@joko/store";
import { describe, expect, it, vi } from "vitest";
import { CredentialVault } from "./credential-vault.js";
import { HostScheduleScriptCapabilityBroker } from "./schedule-script-capability-broker.js";
import { ScheduleScriptGithub } from "./schedule-script-github.js";
import type { SessionHost } from "./session-host.js";

function fixture(persistent?: { store: OperationalStore; vault: CredentialVault }) {
  let now = 1_000, revision = "owner-1", generation = 1;
  let credential = "original-observation-scope";
  let comments: readonly CodeHostScriptFact[] = [{ id: "c1", body: "First" }, { id: "c2", body: "Second" }];
  let partial = false;
  const capabilities = ["github.read"];
  const schedule = { id: "schedule", targetId: "project", backendId: "pi", sessionMode: "bound", sessionId: "task",
    createdAt: 123, executionSnapshot: { scheduler: { format: 1, silentWhenIdle: false, notify: { desktop: false }, executionMode: "script",
      scriptConfig: { command: "node probe.mjs", capabilities } } } } as unknown as ScheduleRecord;
  const store = {
    transaction: persistent?.store.transaction.bind(persistent.store),
    findSetting: persistent?.store.findSetting.bind(persistent.store),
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
      activity: { headSha: "a".repeat(40) }, scriptObservation: { generation, baseBranch: "main", journalScope: () => credential,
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
    ...(persistent && { vault: persistent.vault }),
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
    switchAccount: () => { credential = "another-observation-scope"; generation++; },
    rotate: () => { generation++; }, reassociate: () => { revision = "next"; },
    replace: (items: readonly CodeHostScriptFact[], incomplete = false) => { comments = items; partial = incomplete; } };
}

describe("GitHub script observations", () => {
  it("replays encrypted changes after reopening the store and renewing a lease, but fences a different credential", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-pr-journal-"));
    const db = join(root, "store.db"), key = join(root, "master.key");
    let store = new OperationalStore(db);
    try {
      const first = fixture({ store, vault: await CredentialVault.open(key) });
      const start = await first.call("changes");
      const request = { after: start.next_cursor, freshness: "refresh" };
      first.advance();
      first.replace([{ id: "c2", body: "Confidential review edit" }]);
      const change = await first.call("changes", request);
      expect(change).toMatchObject({ events: [
        { item_id: "c2", fact: { body: "Confidential review edit" } },
        { item_id: "c1", fact: { deleted: true } }
      ] });
      const values = store.listSettings("service", "schedule").map(row => row.value);
      expect(values).toEqual([expect.objectContaining({ algorithm: "aes-256-gcm" })]);
      expect(JSON.stringify(values)).not.toMatch(/Confidential review edit|original-observation-scope|acme\/project/iu);
      store.close();
      store = new OperationalStore(db);
      const next = fixture({ store, vault: await CredentialVault.open(key) });
      next.advance();
      next.replace([{ id: "c2", body: "Confidential review edit" }]);
      expect(await next.call("changes", request)).toEqual(change);
      next.rotate();
      expect(await next.call("changes", request)).toEqual(change);
      next.advance();
      next.replace([], true);
      expect(await next.call("changes", request)).toMatchObject({ errorCode: "GITHUB_OBSERVATION_INCOMPLETE" });
      next.advance();
      next.replace([{ id: "c1", body: "First" }, { id: "c2", body: "Confidential review edit" }]);
      expect(await next.call("changes", { ...request, after: change.next_cursor })).toMatchObject({
        events: [{ item_id: "c1", fact: { body: "First" } }]
      });
      next.switchAccount();
      const reset = await next.call("changes", request);
      expect(reset).toMatchObject({ errorCode: "RESYNC_REQUIRED" });
      expect(reset).not.toHaveProperty("events");
      expect(await next.call("changes", { after: reset.next_cursor })).toMatchObject({ events: [] });
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses credentials only for the exact associated task and rejects mixed or remote selectors", async () => {
    const { call, anonymous, authorized } = fixture();
    await expect(call("status", {}, false)).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    for (const params of [{ device: "peer" }, { pr: { url: "https://gitlab.com/group/name/-/merge_requests/3" } },
      { pr: { url: "https://github.com/acme/project/pull/7", number: 2 } }, { limit: 101 }, { token: "secret" },
      { view: "panel", kind: "threads" }, { pr: { host: "invalid.example", repo: "Acme/Project", number: 7 } }]) {
      await expect(call("status", params)).rejects.toMatchObject({ code: "INVALID_ARGS" });
    }
    expect(anonymous).not.toHaveBeenCalled();
    expect(authorized).not.toHaveBeenCalled();
    expect(await call("status", { pr: { url: "https://github.com/acme/project/pull/8" } })).toMatchObject({
      pr: { title: "Public only" }, checks: null, partial: true
    });
    expect(anonymous).toHaveBeenCalledTimes(1);
    expect(await call("status")).toMatchObject({ pr: { title: "Bound PR" }, partial: false });
    expect(await call("status", { pr: { provider: "github", url: "https://github.com/acme/project/pull/7/files#diff" } }))
      .toMatchObject({ pr: { title: "Bound PR", url: "https://github.com/acme/project/pull/7" } });
    await call("status", { freshness: "refresh" });
    expect(authorized).toHaveBeenCalledTimes(1);
    expect(authorized).toHaveBeenCalledWith(expect.objectContaining({ number: 7 }),
      expect.objectContaining({ sessionOwnerId: "task", scriptObservation: true }));
  });

  it("rechecks the grant between detail pages and redacts nested replies before presentation", async () => {
    const f = fixture();
    const source = f.result();
    const loadDetails = vi.fn(async (_kind: string, _signal: AbortSignal, _panel: boolean, assertAccess?: () => void) => {
      assertAccess?.();
      return { partial: false, items: [{ id: "thread", comments: [{ id: "reply", body: "Authorization: Bearer private" }] }] };
    });
    f.authorized.mockResolvedValueOnce({ ...source, scriptObservation: { ...source.scriptObservation, loadDetails } });
    const value = await f.call("details", { kind: "threads" });
    expect(value).toMatchObject({ items: [{ id: "thread", comments: [{ id: "reply", body: "Authorization: [REDACTED]" }] }] });
    expect(JSON.stringify(value)).not.toContain("private");
    loadDetails.mockImplementationOnce(async (_kind, _signal, _panel, assertAccess) => {
      f.capabilities.length = 0;
      assertAccess!();
      throw new Error("A second page must not start.");
    });
    await expect(f.call("changes")).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    expect(loadDetails).toHaveBeenCalledTimes(2);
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
    const last = await f.call("details", { kind: "comments", after: first.next_cursor });
    expect(last).toMatchObject({ items: [{ id: "c2" }], has_more: false, head_sha: "a".repeat(40), source_device: "local", errors: [] });
    expect(await f.call("details", { kind: "comments", after: last.next_cursor })).toMatchObject({ items: [], has_more: false });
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
