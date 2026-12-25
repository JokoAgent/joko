import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createGitLabCodeHostProvider,
  createGlabCliTokenSource,
  glabConfigPaths,
  parseCodeHostPullRequestReference,
  parseGlabConfigHosts,
  type GlabExecCommand
} from "./index.js";

it.each(["gitlab.com", "git.room.example"] as const)("reads the exact authorized GitLab host %s and fences changes", async host => {
  const reference = parseCodeHostPullRequestReference(`https://${host}/group/sub/project/-/merge_requests/7`)!;
  let owner = true, state = "opened";
  let approved: boolean | null = false, mergedAt: string | null = null, closedAt: string | null = null;
  const pipeline = { id: "gid://gitlab/Ci::Pipeline/17", status: "RUNNING", finishedAt: null as string | null };
  let currentToken: string | undefined = "first-test-token";
  let hasNextPage = false, conflicts: boolean | undefined = true;
  const authorize = vi.fn(() => owner ? { sessionOwnerId: "test-task", referenceKey: reference.key, ownerRevision: "1" } : undefined);
  const readToken = vi.fn(async (requestedHost: string) => requestedHost === host ? currentToken : undefined);
  const response = () => Response.json({ data: { project: { mergeRequest: {
    state, conflicts, title: "Exact merge request", draft: false, sourceBranch: "feature/ordered", resolvableDiscussionsCount: 4, resolvedDiscussionsCount: 3,
    approved, userNotesCount: 3, mergedAt, closedAt,
    diffHeadSha: "a".repeat(40), headPipeline: { ...pipeline, jobs: { count: 4, pageInfo: { hasNextPage },
      nodes: [{ status: "SUCCESS" }, { status: "FAILED" }, { status: "MANUAL", allowFailure: true }, { status: "RUNNING" }] } }
  } } } });
  const fetcher = vi.fn<typeof fetch>(async () => response());
  const provider = createGitLabCodeHostProvider({ authorization: { authorize, isCurrent: () => owner }, readToken, fetch: fetcher });
  const input = { sessionOwnerId: "test-task", signal: new AbortController().signal };
  await expect(provider.getPullRequest(reference, input)).resolves.toEqual({ state: "open", title: "Exact merge request",
    draft: false, headBranch: "feature/ordered", unresolvedReviewThreadCount: 1, hasConflicts: true,
    checks: { total: 4, passed: 1, failed: 1, skipped: 1, pending: 1 } });
  expect(fetcher).toHaveBeenCalledWith(`https://${host}/api/graphql`, expect.objectContaining({ redirect: "error", credentials: "omit" }));
  expect(readToken.mock.calls).toEqual([[host, expect.any(AbortSignal)], [host, expect.any(AbortSignal)]]);
  const { query, variables } = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
  expect(query).toMatch(/\bconflicts\b/);
  expect(query).not.toMatch(/\bhasConflicts\b/);
  expect(variables).toEqual({ path: "group/sub/project", iid: "7" });
  const follow = { ...input, purpose: "follow" as const };
  const open = await provider.getPullRequest(reference, follow);
  expect(open.activity).toMatchObject({
    headSha: "a".repeat(40), reviewDecision: "not_approved", commentCount: 3, mergeState: "conflicts",
    checks: expect.arrayContaining(["failed:1", "pending:1"])
  });
  expect(open.activity).not.toHaveProperty("mergedAt");
  expect(open.activity).toMatchObject({ pipelineId: pipeline.id, pipelineStatus: "RUNNING" });
  expect(open.activity).not.toHaveProperty("pipelineFinishedAt");
  const followRequest = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
  expect(followRequest.variables).toEqual(variables);
  expect(followRequest.query.match(/\w+/gu)).toEqual(expect.arrayContaining(["approved", "userNotesCount", "mergedAt", "closedAt"]));
  expect(followRequest.query).toMatch(/headPipeline\s*\{\s*id finishedAt status\b/u);
  state = "merged";
  approved = true;
  mergedAt = "2026-11-27T01:00:00Z";
  hasNextPage = true;
  conflicts = false;
  const merged = await provider.getPullRequest(reference, follow);
  expect(merged.state).toBe("merged");
  expect(merged.activity).toMatchObject({ mergedAt: Date.parse(mergedAt), reviewDecision: "approved", mergeState: "no_conflicts" });
  expect(merged.checks).toBeUndefined();
  expect(merged.hasConflicts).toBe(false);
  state = "closed";
  closedAt = pipeline.finishedAt = "2026-11-27T02:00:00Z";
  pipeline.status = "SUCCESS";
  const closed = await provider.getPullRequest(reference, follow);
  expect(closed.activity).toMatchObject({ closedAt: Date.parse(closedAt), pipelineId: pipeline.id,
    pipelineStatus: "SUCCESS", pipelineFinishedAt: Date.parse(pipeline.finishedAt) });
  expect(closed.activity).not.toHaveProperty("mergedAt");
  closedAt = "unknown";
  conflicts = undefined;
  approved = null;
  mergedAt = null;
  const unknown = await provider.getPullRequest(reference, follow);
  expect(unknown).not.toHaveProperty("hasConflicts");
  expect(unknown.activity).not.toHaveProperty("mergedAt");
  expect(unknown.activity).not.toHaveProperty("closedAt");
  expect(unknown.activity).not.toHaveProperty("reviewDecision");
  fetcher.mockImplementationOnce(async () => { currentToken = "rotated-test-token"; return response(); });
  await expect(provider.getPullRequest(reference, follow)).rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
  owner = false;
  await expect(provider.getPullRequest(reference, input)).rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
  owner = true;
  currentToken = undefined;
  await expect(provider.getPullRequest(reference, input)).rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
  expect(fetcher).toHaveBeenCalledTimes(6);
});

it("keeps self-managed merge requests readable when their GraphQL schema lacks the summary fields", async () => {
  const host = "git.room.example", reference = parseCodeHostPullRequestReference(`https://${host}/group/sub/project/-/merge_requests/7`)!;
  const graphql = `https://${host}/api/graphql`, rest = `https://${host}/api/v4/projects/group%2Fsub%2Fproject/merge_requests/7`;
  const auth = { sessionOwnerId: "original-task", referenceKey: reference.key, ownerRevision: "1" };
  const input = { sessionOwnerId: auth.sessionOwnerId, signal: new AbortController().signal };
  const finishedAt = "2026-11-27T02:00:00Z";
  let token = "fixture-account", iid = 7;
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (url === graphql) return Response.json({ errors: [{ message: "Field is not available on this instance" }] });
    expect(url).toBe(rest);
    return Response.json({ iid, state: "closed", title: "Older GitLab merge request", work_in_progress: true,
      has_conflicts: false, blocking_discussions_resolved: false, source_branch: "feature/older", sha: "b".repeat(40), closed_at: finishedAt,
      user_notes_count: 2, head_pipeline: { id: 17, status: "success", finished_at: finishedAt } });
  });
  const provider = createGitLabCodeHostProvider({ authorization: { authorize: () => auth, isCurrent: () => true },
    readToken: async name => name === host ? token : undefined, fetch: fetcher });
  const basic = { state: "closed", title: "Older GitLab merge request", headBranch: "feature/older", draft: true, hasConflicts: false };
  await expect(provider.getPullRequest(reference, input)).resolves.toEqual(basic);
  expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([[graphql, "POST"], [rest, "GET"]]);
  expect(fetcher.mock.calls[1]?.[1]).toMatchObject({ redirect: "error", credentials: "omit", headers: { authorization: "Bearer fixture-account" } });
  await expect(provider.getPullRequest(reference, { ...input, purpose: "follow" })).resolves.toEqual({ ...basic, activity: {
    headSha: "b".repeat(40), closedAt: Date.parse(finishedAt), commentCount: 2, mergeState: "no_conflicts", blockingDiscussionsResolved: false,
    pipelineId: "gid://gitlab/Ci::Pipeline/17", pipelineStatus: "SUCCESS", pipelineFinishedAt: Date.parse(finishedAt)
  } });
  iid = 8;
  await expect(provider.getPullRequest(reference, input)).rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
  fetcher.mockClear().mockImplementationOnce(async () => {
    token = "rotated-fixture-account";
    return Response.json({ errors: [{ message: "Field is not available on this instance" }] });
  });
  await expect(provider.getPullRequest(reference, input)).rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
  expect(fetcher).toHaveBeenCalledOnce();
});

it("pins the approved host connection through GraphQL and REST and rejects only that account", async () => {
  const host = "git.room.example", reference = parseCodeHostPullRequestReference("https://" + host + "/group/sub/project/-/merge_requests/7")!;
  const input = { sessionOwnerId: "task", signal: new AbortController().signal };
  const auth = { sessionOwnerId: input.sessionOwnerId, referenceKey: reference.key, ownerRevision: "1" };
  let connection: string | undefined = "first", active = true;
  const readToken = vi.fn(async () => "cli-fixture");
  const reject = vi.fn(() => { connection = undefined; });
  const readPluginCredential = vi.fn((name: string) => name === host && connection
    ? { token: "plugin-fixture", identity: connection, reject } : undefined);
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith("/api/graphql") ? Response.json({ errors: [{}] })
    : Response.json({ iid: 7, state: "closed", title: "Original", source_branch: "topic", draft: false }));
  const provider = createGitLabCodeHostProvider({ authorization: { authorize: () => active ? auth : undefined, isCurrent: () => active },
    readToken, readPluginCredential, fetch: fetcher });
  await expect(provider.getPullRequest(reference, input)).resolves.toMatchObject({ title: "Original", state: "closed" });
  expect(readToken).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetcher.mock.calls) {
    expect(new URL(String(url)).host).toBe(host);
    expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
    const headers = new Headers(init?.headers);
    expect(headers.get("PRIVATE-TOKEN")).toBe("plugin-fixture");
    expect(headers.has("authorization")).toBe(false);
  }
  fetcher.mockClear().mockImplementationOnce(async () => {
    connection = "replacement";
    return new Response(null, { status: 401 });
  });
  await expect(provider.getPullRequest(reference, input)).rejects.toThrow();
  expect(reject).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledOnce();
  fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(provider.getPullRequest(reference, input)).rejects.toThrow();
  expect(reject).toHaveBeenCalledOnce();
  expect(readToken).not.toHaveBeenCalled();
  fetcher.mockClear();
  await expect(provider.getPullRequest(reference, input)).resolves.toMatchObject({ title: "Original" });
  for (const [, init] of fetcher.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer cli-fixture");
    expect(headers.has("PRIVATE-TOKEN")).toBe(false);
  }
  fetcher.mockClear();
  readToken.mockImplementationOnce(async () => { connection = "restored"; return "cli-fixture"; });
  await expect(provider.getPullRequest(reference, input)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  readPluginCredential.mockClear();
  active = false;
  await expect(provider.getPullRequest(reference, input)).rejects.toThrow();
  expect(readPluginCredential).not.toHaveBeenCalled();
});

it("reads the blocking discussion flag only on the same authorized open MR head", async () => {
  const reference = parseCodeHostPullRequestReference("https://git.room.example/group/sub/project/-/merge_requests/7")!;
  const auth = { sessionOwnerId: "schedule", referenceKey: reference.key, ownerRevision: "1" };
  const head = "b".repeat(40);
  let token = "fixture-account", rotate = false;
  const mr = { iid: 7, state: "opened", sha: head, blocking_discussions_resolved: false as unknown };
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (url === "https://git.room.example/api/graphql") return Response.json({ data: { project: { mergeRequest: {
      state: "opened", draft: false, title: "Check discussion", sourceBranch: "feature", diffHeadSha: head,
      resolvableDiscussionsCount: 0, resolvedDiscussionsCount: 0
    } } } });
    expect(url).toBe("https://git.room.example/api/v4/projects/group%2Fsub%2Fproject/merge_requests/7");
    if (rotate) token = "another-account";
    return Response.json(mr);
  });
  const provider = createGitLabCodeHostProvider({ authorization: { authorize: () => auth, isCurrent: () => true },
    readToken: async () => token, fetch: fetcher });
  const input = { sessionOwnerId: auth.sessionOwnerId, signal: new AbortController().signal };
  const follow = () => provider.getPullRequest(reference, { ...input, purpose: "follow" });
  expect((await provider.getPullRequest(reference, input)).activity).toBeUndefined();
  expect(fetcher).toHaveBeenCalledOnce();
  expect((await follow()).activity?.blockingDiscussionsResolved).toBe(false);
  mr.blocking_discussions_resolved = "false";
  expect((await follow()).activity).not.toHaveProperty("blockingDiscussionsResolved");
  mr.blocking_discussions_resolved = true;
  mr.sha = "c".repeat(40);
  await expect(follow()).rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
  mr.sha = head;
  rotate = true;
  await expect(follow()).rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
});

it.each([true, false])("discards a late GitLab rejection after a glab account switch (rotated token %s)", async rotated => {
  const reference = parseCodeHostPullRequestReference("https://git.room.example/group/project/-/merge_requests/7")!;
  const auth = { sessionOwnerId: "original-task", referenceKey: reference.key, ownerRevision: "1" };
  let fingerprint = "first";
  const tokenSource = createGlabCliTokenSource({
    readConfigSnapshot: () => ({ hosts: [reference.host], fingerprint }),
    exec: async () => ({ ok: true, stdout: "fixture-" + (rotated ? fingerprint : "same") })
  });
  const provider = createGitLabCodeHostProvider({ authorization: { authorize: () => auth, isCurrent: () => true },
    tokenSource, fetch: async () => {
      fingerprint = "second";
      if (!rotated) await tokenSource.readToken(reference.host, new AbortController().signal);
      return new Response(null, { status: 401 });
    } });
  const signal = new AbortController().signal;
  await expect(provider.getPullRequest(reference, { sessionOwnerId: auth.sessionOwnerId, signal }))
    .rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
  expect(tokenSource.isRejected(reference.host)).toBe(false);
  expect(await tokenSource.readToken(reference.host, signal)).toBe(rotated ? "fixture-second" : "fixture-same");
});

it.each([401, 403, 429])("retains GitLab auth or rate-limit status %s without another outbound request", async status => {
  const reference = parseCodeHostPullRequestReference("https://git.room.example/group/project/-/merge_requests/7")!;
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status }));
  const auth = { sessionOwnerId: "original-task", referenceKey: reference.key, ownerRevision: "1" };
  const provider = createGitLabCodeHostProvider({ authorization: { authorize: () => auth, isCurrent: () => true }, readToken: async () => "fixture-account", fetch: fetcher });
  await expect(provider.getPullRequest(reference, { sessionOwnerId: auth.sessionOwnerId, signal: new AbortController().signal }))
    .rejects.toMatchObject({ name: status === 429 ? "CodeHostProviderRetryableError" : "CodeHostProviderUnavailableError" });
  expect(fetcher).toHaveBeenCalledOnce();
});

it("parses glab config.yml HTTPS hosts and resolves platform config paths", () => {
  const hosts = parseGlabConfigHosts([
    "check_update: false",
    "hosts:",
    "  gitlab.com:",
    "    api_protocol: https",
    "    user: alice",
    "  'git.internal.example':",
    "    user: bob",
    "  insecure.example:",
    "    api_protocol: http",
    "  '*.wildcard.example':",
    "    api_protocol: https",
    "  github.com:",
    "    api_protocol: https",
    "  port.example:8443:",
    "    api_protocol: https",
    "editor: vim"
  ].join("\n"));
  expect(hosts).toEqual(["gitlab.com", "git.internal.example"]);

  expect(glabConfigPaths("linux", "/home/u", { GLAB_CONFIG_DIR: "/custom/glab" })).toEqual([
    expect.stringMatching(/custom[\\/]glab[\\/]config\.yml$/u)
  ]);
  expect(glabConfigPaths("darwin", "/Users/u", {})).toEqual([
    expect.stringMatching(/Library[\\/]Application Support[\\/]glab-cli[\\/]config\.yml$/u),
    expect.stringMatching(/\.config[\\/]glab-cli[\\/]config\.yml$/u)
  ]);
});

it("revalidates the actual glab config across same-size rotations, host removal and late probes", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-glab-"));
  const file = join(root, "config.yml"), signal = new AbortController().signal;
  const host = "git.room.example", other = "lab.room.example";
  const configure = async (name: string, user: string) => {
    await writeFile(file, `hosts:\n  ${name}:\n    api_protocol: https\n    user: ${user}\n`);
    await utimes(file, 1700000000, 1700000000);
  };
  let token = "first";
  const exec = vi.fn<GlabExecCommand>(async (_binary, args, options) => {
    expect(options.env["GLAB_CONFIG_DIR"]).toBe(root);
    expect(args).toEqual(["config", "get", "token", "--host", host]);
    return { ok: true, stdout: token };
  });
  const source = createGlabCliTokenSource({ home: root, env: { GLAB_CONFIG_DIR: root }, exec, binary: () => "glab" });
  try {
    await configure(host, "alpha");
    await expect(source.readToken(other, signal)).resolves.toBeUndefined();
    expect(exec).not.toHaveBeenCalled();
    await expect(source.readToken(host, signal)).resolves.toBe("first");
    await configure(host, "bravo");
    token = "second";
    await expect(source.confirmToken(host, "first", signal)).resolves.toBe(false);
    await expect(source.readToken(host, signal)).resolves.toBe("second");
    expect(exec).toHaveBeenCalledTimes(2);
    source.invalidate();
    exec.mockImplementationOnce(async () => {
      await configure(other, "bravo");
      return { ok: true, stdout: "removed" };
    });
    await expect(source.readTokenDetailed(host, signal)).resolves.toEqual({ ok: false, reason: "host-not-configured" });
    await configure(host, "bravo");
    exec.mockImplementationOnce(async () => {
      source.invalidate();
      return { ok: true, stdout: "invalidated" };
    });
    await expect(source.readToken(host, signal)).resolves.toBeUndefined();
    await expect(source.readToken(host, signal)).resolves.toBe("second");
    expect(exec).toHaveBeenCalledTimes(5);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("binds glab tokens to configured hosts, deduplicates concurrent probes, and detects config rotation or 401 rejection", async () => {
  const configured = "git.room.example";
  const unconfigured = "other.room.example";
  let hosts: string[] = [configured];
  let fingerprint = "v1";
  let currentToken = "glpat-host-bound-1";
  let now = 10_000;
  let resolveExec: ((value: { readonly ok: true; readonly stdout: string }) => void) | undefined;

  const exec = vi.fn<GlabExecCommand>((_file, _args, options) => {
    expect(options.env["GITLAB_TOKEN"]).toBeUndefined();
    expect(options.env["GLAB_TOKEN"]).toBeUndefined();
    expect(options.env["GITLAB_HOST"]).toBeUndefined();
    if (resolveExec === undefined) {
      return new Promise((resolve) => { resolveExec = resolve; });
    }
    return Promise.resolve({ ok: true as const, stdout: `${currentToken}\n` });
  });

  const tokenSource = createGlabCliTokenSource({
    exec,
    binary: () => "/usr/bin/glab",
    readConfigSnapshot: () => ({ hosts, fingerprint }),
    env: { PATH: "/usr/bin", GITLAB_TOKEN: "ambient-must-strip", GLAB_TOKEN: "ambient-must-strip", GITLAB_HOST: "evil.example" },
    now: () => now
  });

  const signal = new AbortController().signal;
  // Unconfigured host must fail closed without spawning glab.
  await expect(tokenSource.readTokenDetailed(unconfigured, signal)).resolves.toEqual({ ok: false, reason: "host-not-configured" });
  expect(exec).not.toHaveBeenCalled();

  // Concurrent reads for the configured host share one subprocess probe.
  const first = tokenSource.readToken(configured, signal);
  const second = tokenSource.readToken(configured, signal);
  expect(exec).toHaveBeenCalledTimes(1);
  resolveExec!({ ok: true, stdout: `${currentToken}\n` });
  await expect(Promise.all([first, second])).resolves.toEqual([currentToken, currentToken]);

  // Provider request + confirmToken reuses cached token without spawning another glab process.
  const reference = parseCodeHostPullRequestReference(`https://${configured}/group/project/-/merge_requests/9`)!;
  const auth = { sessionOwnerId: "task-1", referenceKey: reference.key, ownerRevision: "1" };
  const mrResponse = () => Response.json({
    data: {
      project: {
        mergeRequest: {
          state: "opened",
          conflicts: false,
          title: "Host-bound MR",
          draft: false,
          sourceBranch: "feat/glab",
          resolvableDiscussionsCount: 0,
          resolvedDiscussionsCount: 0,
          diffHeadSha: "c".repeat(40),
          headPipeline: null
        }
      }
    }
  });
  const fetcher = vi.fn<typeof fetch>(async () => mrResponse());
  const provider = createGitLabCodeHostProvider({
    authorization: { authorize: () => auth, isCurrent: () => true },
    tokenSource,
    fetch: fetcher
  });

  await expect(provider.getPullRequest(reference, { sessionOwnerId: auth.sessionOwnerId, signal })).resolves.toMatchObject({
    state: "open",
    title: "Host-bound MR"
  });
  expect(exec).toHaveBeenCalledTimes(1);

  // Rotating config.yml mid-request invalidates confirmToken and rejects the stale fetch.
  fetcher.mockImplementationOnce(async () => {
    fingerprint = "v2";
    currentToken = "glpat-host-bound-2";
    return mrResponse();
  });
  await expect(provider.getPullRequest(reference, { sessionOwnerId: auth.sessionOwnerId, signal }))
    .rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
  expect(exec).toHaveBeenCalledTimes(2);

  // 401 marks host rejected for negative TTL so repeat calls do not hammer glab or GitLab.
  fetcher.mockImplementationOnce(async () => new Response(null, { status: 401 }));
  await expect(provider.getPullRequest(reference, { sessionOwnerId: auth.sessionOwnerId, signal }))
    .rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
  expect(tokenSource.isRejected(configured)).toBe(true);
  const fetchCountBeforeRetry = fetcher.mock.calls.length;
  await expect(provider.getPullRequest(reference, { sessionOwnerId: auth.sessionOwnerId, signal }))
    .rejects.toMatchObject({ name: "CodeHostProviderUnavailableError" });
  expect(fetcher).toHaveBeenCalledTimes(fetchCountBeforeRetry);
  expect(exec).toHaveBeenCalledTimes(2);

  // Advancing past negative TTL and updating config recovers cleanly.
  now += 31_000;
  fingerprint = "v3";
  currentToken = "glpat-host-bound-3";
  fetcher.mockImplementationOnce(async () => mrResponse());
  await expect(provider.getPullRequest(reference, { sessionOwnerId: auth.sessionOwnerId, signal })).resolves.toMatchObject({
    state: "open",
    title: "Host-bound MR"
  });
  expect(exec).toHaveBeenCalledTimes(3);

  // Removing host from config fails closed without spawning glab.
  hosts = [];
  fingerprint = "v4";
  await expect(tokenSource.readTokenDetailed(configured, signal)).resolves.toEqual({ ok: false, reason: "host-not-configured" });
  expect(exec).toHaveBeenCalledTimes(3);
});
