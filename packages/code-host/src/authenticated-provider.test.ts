import { describe, expect, it, vi } from "vitest";

import {
  AuthenticatedCodeHostProvider,
  CodeHostProjectionCoordinator,
  CodeHostProviderUnavailableError,
  GhCliTokenSource,
  PublicCodeHostProvider,
  type CodeHostCredentialSource,
  type CodeHostSessionProjection,
  type CodeHostPullRequestReference,
  type CodeHostSessionAuthorizationPort,
  type GhCliCredentialLease
} from "./index.js";

const reference: CodeHostPullRequestReference = {
  key: "github.com/acme/private-repository#42",
  host: "github.com",
  repositoryOwner: "acme",
  repositoryName: "private-repository",
  number: 42,
  webUrl: "https://github.com/acme/private-repository/pull/42"
};

describe("authenticated code-host Provider", () => {
  it("loads script detail pages, thread replies and branch rules only for the original authorized head", async () => {
    const sha = "a".repeat(40);
    let active = true;
    const finished = { hasNextPage: false, endCursor: null };
    const more = (endCursor: string) => ({ hasNextPage: true, endCursor });
    const routes: string[] = [];
    const graph = (pull: object, node?: object) => jsonResponse({ data: {
      repository: { pullRequest: { headRefOid: sha, ...pull } }, node
    } });
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(), credentialSource: credentialSource("gho_in_memory", () => active),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        routes.push(url.pathname + url.search);
        if (url.pathname.includes("/rules/branches/")) return jsonResponse([{
          ruleset_id: 7, type: "required_status_checks", parameters: {
            required_status_checks: [{ context: "build", private_key: "never return" }], unrecognized: "never return"
          }
        }]);
        if (url.pathname !== "/graphql") return jsonResponse({
          state: "open", draft: false, merged: false, merged_at: null, title: "PR", head: { ref: "topic", sha }, base: { ref: "stable/v1" }
        });
        const { query, variables: vars } = JSON.parse(String(init?.body));
        if (vars.after === undefined) {
          expect(query.match(/pageInfo \{ hasNextPage endCursor \}/gu)).toHaveLength(5);
        }
        if (vars.after === "comments-1") return graph({ comments: { nodes: [{ id: "c2", body: "Second" }], pageInfo: finished } });
        if (vars.thread === "t1" && vars.after === "replies-1") return graph({}, {
          id: "t1", comments: { nodes: [{ id: "r2", body: "Another reply", email: "never return" }], pageInfo: finished }
        });
        if (vars.after === "reviews-1") return graph({
          headRefOid: "b".repeat(40), reviews: { nodes: [{ id: "other-head" }], pageInfo: finished }
        });
        return graph({
          comments: { nodes: [{ id: "c1", body: "First" }], pageInfo: more("comments-1") },
          reviews: { nodes: [{ id: "review" }], pageInfo: more("reviews-1") },
          reviewThreads: { nodes: [{ id: "t1", isResolved: false, comments: {
            nodes: [{ id: "r1", body: "Original" }], pageInfo: more("replies-1"), totalCount: 2
          } }], pageInfo: finished }
        });
      }
    });
    const options = { ...requestOptions(), purpose: "follow" as const, scriptObservation: true };
    const { scriptObservation } = await provider.getPullRequest(reference, options);
    const load = scriptObservation!.loadDetails!;
    expect(routes).toHaveLength(2);
    const comments = await load("comments", options.signal, false);
    expect(comments).toMatchObject({ partial: false, items: [{ id: "c1" }, { id: "c2" }] });
    expect(await load("comments", options.signal, false)).toEqual(comments);
    expect(routes).toHaveLength(3);
    const threads = await load("threads", options.signal, false);
    expect(threads).toMatchObject({ partial: false, items: [
      { id: "t1", comments: [{ id: "r1", body: "Original" }, { id: "r2", body: "Another reply" }] }
    ] });
    expect(await load("reviews", options.signal, false)).toMatchObject({ partial: true, items: [{ id: "review" }] });
    const rules = await load("rules", options.signal, false);
    expect(routes.at(-1)).toBe("/repos/acme/private-repository/rules/branches/stable%2Fv1?per_page=100&page=1");
    expect(rules).toMatchObject({ partial: false, items: [{ ruleset_id: 7, checks: [{ context: "build" }] }] });
    expect(JSON.stringify({ threads, rules })).not.toMatch(/never return|gho_in_memory/u);
    active = false;
    await expect(load("comments", options.signal, false)).rejects.toThrow();
    expect(routes).toHaveLength(6);
  });

  it("limits script observations to the exact GitHub head and rechecks the credential before reuse", async () => {
    const sha = "a".repeat(40);
    let active = true;
    let reviewSha = sha;
    const source = credentialSource("gho_script_memory_only");
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(), credentialSource: { ...source, isCurrent: () => active },
      fetch: async input => {
        if (new URL(String(input)).pathname !== "/graphql") return jsonResponse({
          state: "open", draft: false, merged: false, merged_at: null, title: "PR", head: { ref: "topic", sha }, base: { ref: "main" }
        });
        const pageInfo = { hasNextPage: false };
        return jsonResponse({ data: { repository: { pullRequest: {
          headRefOid: reviewSha,
          reviewThreads: { nodes: [{ id: "thread", isResolved: false, path: "a.ts", line: 5 }], pageInfo },
          comments: { nodes: [{ id: "c", body: "test", rawCredential: "private-token", author: { login: "reviewer", email: "private-email" } }], pageInfo },
          reviews: { nodes: [], pageInfo: { hasNextPage: true } },
          commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: null } }] },
          baseRef: { name: "main", branchProtectionRule: { id: "rule", requiresApprovingReviews: true } }
        } } } });
      }
    });
    const options = { ...requestOptions(), purpose: "follow" as const, scriptObservation: true };
    const value = await provider.getPullRequest(reference, options);
    expect(value.scriptObservation).toMatchObject({ baseBranch: "main", details: {
      comments: { items: [{ id: "c", body: "test", author: "reviewer" }], partial: false },
      reviews: { partial: true }, threads: { items: [{ id: "thread", isResolved: false }] },
      checks: { items: [], partial: false }, rules: { items: [{ id: "rule", requiresApprovingReviews: true }], partial: true }
    } });
    expect(JSON.stringify(value)).not.toMatch(/private-token|private-email|gho_script_memory_only/u);
    const scope = value.scriptObservation!.journalScope!();
    expect(scope).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(value)).not.toContain(scope);
    reviewSha = "b".repeat(40);
    expect((await provider.getPullRequest(reference, options)).scriptObservation?.details).toEqual({});
    active = false;
    expect(() => value.scriptObservation!.assertCurrent()).toThrow();
    expect(() => value.scriptObservation!.journalScope!()).toThrow();
  });

  it("reads a private pull request with an owner-fenced credential and exact GraphQL thread count", async () => {
    const token = "gho_private_memory_only";
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      expect(url.origin).toBe("https://api.github.com");
      expect(headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(init?.credentials).toBe("omit");
      expect(init?.redirect).toBe("error");
      expect(init?.referrerPolicy).toBe("no-referrer");
      if (url.pathname === "/graphql") {
        expect(init?.method).toBe("POST");
        expect(headers.get("content-type")).toBe("application/json");
        const request = JSON.parse(String(init?.body)) as { variables: unknown; query: string };
        expect(request.variables).toEqual({ owner: "acme", repo: "private-repository", number: 42 });
        expect(request.query).toContain("reviewThreads(first: 100)");
        expect(request.query).toContain("pageInfo { hasNextPage }");
        expect(request.query).not.toContain("endCursor");
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [{ isResolved: false }, { isResolved: true }, { isResolved: false }],
                  pageInfo: { hasNextPage: false }
                }
              }
            }
          }
        });
      }
      expect(url.href).toBe("https://api.github.com/repos/acme/private-repository/pulls/42");
      expect(init?.method).toBe("GET");
      return jsonResponse({
        state: "open",
        draft: false,
        merged: false,
        merged_at: null,
        title: "Private status",
        head: { ref: "feature/private-status" }
      });
    });
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource(token),
      fetch
    });

    await expect(provider.getPullRequest(reference, requestOptions())).resolves.toEqual({
      state: "open",
      draft: false,
      title: "Private status",
      headBranch: "feature/private-status",
      unresolvedReviewThreadCount: 2
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(await provider.getPullRequest(reference, requestOptions()))).not.toContain(token);
  });

  it("degrades GraphQL failures to an absent count without losing basic REST status", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => new URL(String(input)).pathname === "/graphql"
      ? new Response("private upstream detail", { status: 500, headers: { "content-type": "text/plain" } })
      : jsonResponse({
        state: "closed",
        draft: false,
        merged: true,
        merged_at: "2026-08-27T01:00:00Z",
        title: "Merged private status",
        head: { ref: "feature/merged" }
      }));
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource("gho_graphql_degrade"),
      fetch
    });

    await expect(provider.getPullRequest(reference, requestOptions())).resolves.toEqual({
      state: "merged",
      draft: false,
      title: "Merged private status",
      headBranch: "feature/merged"
    });
  });

  it("observes the authorized pull request's review and checks, discarding a stale check head", async () => {
    const sha = "b".repeat(40);
    let observedSha = sha;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (new URL(String(input)).pathname !== "/graphql") {
        return jsonResponse({ state: "open", draft: false, merged: false, merged_at: null, title: "Private PR",
          head: { ref: "feature", sha }, review_comments: 5 });
      }
      const body = JSON.parse(String(init?.body)) as { query: string };
      expect(body.query).toContain("statusCheckRollup");
      expect(body.query).toContain("reviewDecision");
      return jsonResponse({ data: { repository: { pullRequest: {
        headRefOid: sha, reviewDecision: "CHANGES_REQUESTED", mergeStateStatus: "BLOCKED", mergeable: "CONFLICTING",
        commits: { nodes: [{ commit: { oid: observedSha, statusCheckRollup: {
          contexts: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }] }
        } } }] },
        reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false } }
      } } } });
    });
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(), credentialSource: credentialSource("gho_private_scheduled_checks"), fetch
    });
    const read = () => provider.getPullRequest(reference, { ...requestOptions(), purpose: "follow" });
    await expect(read()).resolves.toMatchObject({
      unresolvedReviewThreadCount: 1,
      hasConflicts: true,
      checks: { total: 1, passed: 0, failed: 1, pending: 0, skipped: 0 },
      activity: { headSha: sha, checks: ["check:completed:failure"], reviewDecision: "changes_requested", mergeState: "blocked", reviewCommentCount: 5 }
    });
    observedSha = "c".repeat(40);
    const stale = await read();
    expect(stale.checks).toBeUndefined();
    expect(stale.activity?.checks).toBeUndefined();
    expect(stale.unresolvedReviewThreadCount).toBe(1);
  });

  it.each([
    ["different heads", "a", "b", false],
    ["missing REST head", undefined, "a", false],
    ["missing GraphQL head", "a", undefined, false],
    ["both heads missing", undefined, undefined, false],
    ["truncated threads on the current head", "a", "a", true]
  ] as const)("omits unverified follow threads without changing ordinary badges: %s", async (_label, rest, graph, truncated) => {
    const sha = rest?.repeat(40);
    const fetch = vi.fn<typeof globalThis.fetch>(async input => new URL(String(input)).pathname === "/graphql"
      ? jsonResponse({ data: { repository: { pullRequest: {
        headRefOid: graph?.repeat(40),
        reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: truncated } }
      } } } })
      : jsonResponse({ state: "open", draft: false, merged: false, merged_at: null, title: "PR",
        head: { ref: "feature", sha }, review_comments: 5 }));
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(), credentialSource: credentialSource("gho_scheduled_review"), fetch
    });

    const follow = await provider.getPullRequest(reference, { ...requestOptions(), purpose: "follow" });
    expect(follow).toMatchObject({ state: "open", headBranch: "feature", activity: { reviewCommentCount: 5 } });
    expect(follow.activity?.headSha).toBe(sha);
    expect(follow).not.toHaveProperty("unresolvedReviewThreadCount");
    expect(fetch).toHaveBeenCalledTimes(2);
    const badge = await provider.getPullRequest(reference, requestOptions());
    expect(badge.unresolvedReviewThreadCount).toBe(truncated ? undefined : 1);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("projects the current head's check counts for task badges and keeps equally named jobs from other workflows", async () => {
    const sha = "d".repeat(40);
    const run = (databaseId: number, suite: number, workflow: number, conclusion: string) => ({
      __typename: "CheckRun", databaseId, name: "build", status: "COMPLETED", conclusion,
      checkSuite: { databaseId: suite, app: { slug: "github-actions" }, workflowRun: { workflow: { databaseId: workflow } } }
    });
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (new URL(String(input)).pathname !== "/graphql") return jsonResponse({
        state: "open", draft: false, merged: false, merged_at: null, title: "Checks", head: { ref: "feature", sha }
      });
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      expect(query).toContain("workflowRun { event runNumber workflow { databaseId } }");
      return jsonResponse({ data: { repository: { pullRequest: {
        headRefOid: sha, mergeable: "MERGEABLE", commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: {
          contexts: { totalCount: 4, pageInfo: { hasNextPage: false }, nodes: [
            run(1, 10, 100, "FAILURE"), run(2, 20, 200, "FAILURE"), run(3, 30, 100, "SUCCESS"), run(4, 30, 100, "SKIPPED")
          ] }
        } } }] }
      } } } });
    });
    const provider = new AuthenticatedCodeHostProvider({ authorization: authorization(), credentialSource: credentialSource("gho_rerun"), fetch });
    await expect(provider.getPullRequest(reference, requestOptions())).resolves.toEqual({
      state: "open", draft: false, title: "Checks", headBranch: "feature", hasConflicts: false,
      checks: { total: 3, passed: 1, failed: 1, pending: 0, skipped: 1 }
    });
  });

  it.each(["complete", "paged", "changed head", "changed total"] as const)("retires only superseded cancelled PR jobs across badges and details (%s)", async mode => {
    const sha = "b".repeat(40);
    const run = (id: number, name: string, runNumber: number, conclusion: string, suite = conclusion,
      event = "pull_request", workflow = 42, app = "github-actions") => ({
      __typename: "CheckRun", databaseId: id, name, status: "COMPLETED", conclusion,
      checkSuite: { databaseId: id + 50, app: { slug: app }, conclusion: suite,
        workflowRun: { event, runNumber, workflow: { databaseId: workflow } } }
    });
    const old = [
      run(20, "removed job", 6, "CANCELLED"),
      run(21, "same job", 6, "CANCELLED"),
      run(2, "actual failure", 6, "FAILURE", "CANCELLED"),
      run(3, "job only", 6, "CANCELLED", "FAILURE"),
      run(4, "manual", 6, "CANCELLED", "CANCELLED", "workflow_dispatch"),
      run(5, "other workflow", 6, "CANCELLED", "CANCELLED", "pull_request", 43),
      run(6, "other app", 6, "CANCELLED", "CANCELLED", "pull_request", 42, "external"),
      run(7, "invalid", Number.MAX_SAFE_INTEGER + 1, "CANCELLED")
    ];
    const latest = [run(8, "same job", 7, "SUCCESS"), run(9, "cancelled latest", 7, "CANCELLED")];
    const nextPage = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (new URL(String(input)).pathname !== "/graphql") return jsonResponse({
        state: "open", draft: false, merged: false, merged_at: null, title: "PR checks", head: { ref: "feature", sha }
      });
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { after?: string } };
      const after = variables.after === "second", more = mode !== "complete" && !after;
      if (after) nextPage(query);
      const head = after && mode === "changed head" ? "a".repeat(40) : sha;
      return jsonResponse({ data: { repository: { pullRequest: {
        headRefOid: head, mergeable: "CONFLICTING", commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: {
          totalCount: old.length + latest.length + (after && mode === "changed total" ? 1 : 0),
          pageInfo: { hasNextPage: more, endCursor: more ? "second" : null },
          checkRunCountsByState: [{ state: "CANCELLED", count: 8 }, { state: "FAILURE", count: 1 }, { state: "SUCCESS", count: 1 }],
          statusContextCountsByState: [], nodes: mode === "complete" ? [...latest, ...old] : after ? latest : old
        } } } }] }
      } } } });
    });
    const provider = new AuthenticatedCodeHostProvider({ authorization: authorization(), credentialSource: credentialSource("gho_checks"), fetch });
    const result = await provider.getPullRequest(reference, { ...requestOptions(), purpose: "follow", scriptObservation: true });
    expect(result.hasConflicts).toBe(true);
    const observation = result.scriptObservation!;
    if (mode === "complete") {
      expect(result.checks).toEqual({ total: 8, passed: 1, failed: 7, pending: 0, skipped: 0 });
      expect(result.activity?.checks).toEqual([...Array(6).fill("check:completed:cancelled"), "check:completed:failure", "check:completed:success"]);
      expect(observation.details.checks?.items.map(row => row.id)).toEqual(["8", "9", "2", "3", "4", "5", "6", "7"]);
    } else {
      expect(result.checks).toEqual({ total: 10, passed: 1, failed: 9, pending: 0, skipped: 0 });
      expect(result.activity?.checks).toBeUndefined();
      expect(observation.details.checks).toMatchObject({ partial: true });
      expect(observation.details.checks?.items).toHaveLength(8);
    }
    const details = await observation.loadDetails!("checks", new AbortController().signal, true);
    expect(details?.partial).toBe(mode === "changed head" || mode === "changed total");
    const ids = details?.items.map(row => row.id).sort();
    const expected = mode === "changed head" ? old : mode === "changed total" ? [...old, ...latest] : [...old.slice(2), ...latest];
    expect(ids).toEqual(expected.map(row => String(row.databaseId)).sort());
    expect(details?.items.every(row => !("checkSuite" in row))).toBe(true);
    if (mode !== "complete") expect(nextPage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("workflowRun { event runNumber workflow { databaseId } }"));
  });

  it("uses validated GitHub totals beyond the first page without publishing a prefix as all checks", async () => {
    const sha = "e".repeat(40);
    let totalCount = 128;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (new URL(String(input)).pathname !== "/graphql") return jsonResponse({
        state: "open", draft: false, merged: false, merged_at: null, title: "Large rollup", head: { ref: "feature", sha }
      });
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      expect(query).toContain("checkRunCountsByState { state count }");
      expect(query).toContain("statusContextCountsByState { state count }");
      return jsonResponse({ data: { repository: { pullRequest: {
        headRefOid: sha, commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: {
          contexts: {
            totalCount, pageInfo: { hasNextPage: true }, nodes: [{ __typename: "StatusContext", state: "PENDING" }],
            checkRunCountsByState: [{ state: "SUCCESS", count: 120 }, { state: "NEUTRAL", count: 3 }],
            statusContextCountsByState: [{ state: "PENDING", count: 4 }, { state: "ERROR", count: 1 }]
          }
        } } }] }
      } } } });
    });
    const provider = new AuthenticatedCodeHostProvider({ authorization: authorization(), credentialSource: credentialSource("gho_large_rollup"), fetch });
    const read = () => provider.getPullRequest(reference, { ...requestOptions(), purpose: "follow" });
    const full = await read();
    expect(full.checks).toEqual({ total: 128, passed: 120, failed: 1, pending: 4, skipped: 3 });
    expect(full.activity?.checks).toBeUndefined();
    totalCount += 1;
    expect((await read()).checks).toBeUndefined();
  });

  it.each([
    { label: "more than the bounded first page", pageInfo: { hasNextPage: true } },
    { label: "missing pageInfo", pageInfo: undefined },
    { label: "malformed pageInfo", pageInfo: { hasNextPage: "false" } }
  ])("does not publish a prefix count for $label", async ({ pageInfo }) => {
    const nodes = Array.from({ length: 100 }, () => ({ isResolved: false }));
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => new URL(String(input)).pathname === "/graphql"
      ? jsonResponse({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes,
                ...(pageInfo === undefined ? {} : { pageInfo })
              }
            }
          }
        }
      })
      : jsonResponse({
        state: "open",
        draft: false,
        merged: false,
        merged_at: null,
        title: "Bounded review threads",
        head: { ref: "feature/bounded-threads" }
      }));
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource("gho_bounded_threads"),
      fetch
    });

    await expect(provider.getPullRequest(reference, requestOptions())).resolves.toEqual({
      state: "open",
      draft: false,
      title: "Bounded review threads",
      headBranch: "feature/bounded-threads"
    });
  });

  it("reports no credential as provider-unavailable so the coordinator can use public fallback", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource(undefined),
      fetch
    });

    await expect(provider.getPullRequest(reference, requestOptions()))
      .rejects.toBeInstanceOf(CodeHostProviderUnavailableError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("falls through to the anonymous provider only when the host CLI has no credential", async () => {
    const authenticatedFetch = vi.fn<typeof globalThis.fetch>();
    const publicFetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return jsonResponse({
        state: "open",
        draft: true,
        merged: false,
        merged_at: null,
        title: "Public fallback",
        head: { ref: "feature/public-fallback" }
      });
    });
    const authenticated = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource(undefined),
      fetch: authenticatedFetch
    });
    const values = new Map<string, CodeHostSessionProjection>();
    const coordinator = new CodeHostProjectionCoordinator({
      repository: {
        read: (owner) => values.get(owner),
        write: (projection) => { values.set(projection.sessionOwnerId, projection); }
      },
      providers: [authenticated, new PublicCodeHostProvider({ fetch: publicFetch })]
    });

    const result = await coordinator.refreshSession("session-a", [reference]);
    expect(result.projection.references[0]?.projection).toMatchObject({
      state: "open",
      draft: true,
      title: "Public fallback"
    });
    expect(authenticatedFetch).not.toHaveBeenCalled();
    expect(publicFetch).toHaveBeenCalledOnce();
  });

  it("retires the exact rejected CLI credential and uses public fallback immediately", async () => {
    const command = vi.fn(async () => new TextEncoder().encode("gho_rejected_fixture\n"));
    const credentials = new GhCliTokenSource({ command, platform: "linux", exists: () => true });
    const cached = await credentials.readCredential();
    const authenticated = new AuthenticatedCodeHostProvider({
      authorization: authorization(), credentialSource: credentials,
      fetch: async () => new Response(null, { status: 401 })
    });
    const publicFetch = vi.fn(async () => new Response(null, { status: 404 }));
    let projection: CodeHostSessionProjection | undefined;
    const coordinator = new CodeHostProjectionCoordinator({
      repository: { read: () => projection, write: next => { projection = next; } },
      providers: [authenticated, new PublicCodeHostProvider({ fetch: publicFetch })]
    });

    const result = await coordinator.refreshSession("session-a", [reference]);
    expect(credentials.isCurrent(cached!)).toBe(false);
    await expect(credentials.isSignInRequired()).resolves.toBe(true);
    expect(publicFetch).toHaveBeenCalledOnce();
    expect(result.projection.references[0]).toMatchObject({ notFoundUntil: expect.any(Number) });
    expect(result.projection.references[0]?.retryAfterUntil).toBeUndefined();
    command.mockResolvedValue(new TextEncoder().encode("gho_replacement_fixture\n"));
    credentials.invalidate();
    const replacement = await credentials.readCredential();
    credentials.invalidateCredential(cached!);
    expect(credentials.isCurrent(replacement!)).toBe(true);
  });

  it.each([true, false])("uses public fallback for not-found only after the credential retires (%s)", async staysCurrent => {
    let current = true;
    const authenticated = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource("gho_owner_scoped", () => current),
      fetch: async (input) => {
        if (new URL(String(input)).pathname !== "/graphql") current = staysCurrent;
        return new Response(null, { status: 404 });
      }
    });
    const publicFetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 404 }));
    const values = new Map<string, CodeHostSessionProjection>();
    const coordinator = new CodeHostProjectionCoordinator({
      repository: {
        read: (owner) => values.get(owner),
        write: (projection) => { values.set(projection.sessionOwnerId, projection); }
      },
      providers: [authenticated, new PublicCodeHostProvider({ fetch: publicFetch })]
    });

    const result = await coordinator.refreshSession("session-a", [reference]);
    expect(result.projection.references[0]?.projection).toBeUndefined();
    expect(result.projection.references[0]?.notFoundUntil).toBeGreaterThan(0);
    expect(result.projection.references[0]?.retryAfterUntil).toBeUndefined();
    expect(publicFetch).toHaveBeenCalledTimes(staysCurrent ? 0 : 1);
  });

  it("checks the Session authorization before reading credentials or issuing requests", async () => {
    const readCredential = vi.fn(async () => ({ token: "gho_should_not_be_read", generation: 1 }));
    const fetch = vi.fn<typeof globalThis.fetch>();
    const provider = new AuthenticatedCodeHostProvider({
      authorization: { authorize: () => undefined, isCurrent: () => false },
      credentialSource: { readCredential, isCurrent: () => true },
      fetch
    });

    await expect(provider.getPullRequest(reference, requestOptions())).rejects.toThrow(/Session authorization/u);
    expect(readCredential).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects header injection and fences a rotated credential without exposing either token", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => new URL(String(input)).pathname === "/graphql"
      ? jsonResponse({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } })
      : jsonResponse({ state: "open", draft: false, merged: false, merged_at: null, title: "Safe", head: { ref: "safe" } }));
    const injected = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource("safe\r\nx-injected: value"),
      fetch
    });
    const injectedError = await injected.getPullRequest(reference, requestOptions()).catch((error: unknown) => error);
    expect(String(injectedError)).not.toContain("x-injected");
    expect(fetch).not.toHaveBeenCalled();

    let current = true;
    const rotating = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource("gho_rotated_secret", () => current),
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        current = false;
        return response;
      }
    });
    const rotationError = await rotating.getPullRequest(reference, requestOptions()).catch((error: unknown) => error);
    expect(String(rotationError)).toMatch(/authorization changed/u);
    expect(String(rotationError)).not.toContain("gho_rotated_secret");
  });

  it("fails closed on unbounded REST bodies while keeping response and credential content out of errors", async () => {
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource("gho_bounded_secret"),
      maximumRestBodyBytes: 64,
      fetch: async (input) => new URL(String(input)).pathname === "/graphql"
        ? jsonResponse({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } })
        : jsonResponse({
          state: "open",
          draft: false,
          merged: false,
          merged_at: null,
          title: "upstream-private-detail",
          head: { ref: "safe" },
          padding: "x".repeat(128)
        })
    });
    const error = await provider.getPullRequest(reference, requestOptions()).catch((failure: unknown) => failure);
    expect(String(error)).toMatch(/body limit/u);
    expect(String(error)).not.toContain("upstream-private-detail");
    expect(String(error)).not.toContain("gho_bounded_secret");
  });

  it.each([
    {
      label: "a misleading media type",
      response: () => new Response(JSON.stringify({
        state: "open",
        draft: false,
        merged: false,
        merged_at: null,
        title: "Unsafe response",
        head: { ref: "unsafe" }
      }), { status: 200, headers: { "content-type": "application/json-evil" } })
    },
    {
      label: "a response marked as redirected",
      response: () => {
        const response = jsonResponse({
          state: "open",
          draft: false,
          merged: false,
          merged_at: null,
          title: "Unsafe response",
          head: { ref: "unsafe" }
        });
        Object.defineProperty(response, "redirected", { configurable: true, value: true });
        return response;
      }
    }
  ])("rejects $label even when fetch claims success", async ({ response }) => {
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource("gho_response_policy"),
      fetch: async (input) => new URL(String(input)).pathname === "/graphql"
        ? jsonResponse({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } })
        : response()
    });

    await expect(provider.getPullRequest(reference, requestOptions())).rejects.toThrow(/not JSON/u);
  });

  it("propagates caller cancellation instead of treating it as GraphQL degradation", async () => {
    const controller = new AbortController();
    let graphSignal: AbortSignal | undefined;
    const provider = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentialSource("gho_cancelled"),
      fetch: async (input, init) => {
        if (new URL(String(input)).pathname !== "/graphql") {
          return jsonResponse({ state: "open", draft: false, merged: false, merged_at: null, title: "Safe", head: { ref: "safe" } });
        }
        graphSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          graphSignal?.addEventListener("abort", () => reject(graphSignal?.reason), { once: true });
        });
      }
    });
    const pending = provider.getPullRequest(reference, { signal: controller.signal, sessionOwnerId: "session-a" });
    await vi.waitFor(() => expect(graphSignal).toBeDefined());
    controller.abort(new Error("caller cancelled"));
    await expect(pending).rejects.toThrow("caller cancelled");
    expect(graphSignal?.aborted).toBe(true);
  });

  it("evicts stale cached CLI tokens on GitHub SAML SSO 403 or GraphQL FORBIDDEN without blacklisting non-SAML repositories, and retries once when refreshed", async () => {
    let cliToken = "gho_pre_saml_refresh";
    const command = vi.fn(async () => new TextEncoder().encode(`${cliToken}\n`));
    const credentials = new GhCliTokenSource({ command, platform: "linux", exists: () => true });
    const initial = await credentials.readCredential();
    expect(initial?.token).toBe("gho_pre_saml_refresh");

    // 1. Unrefreshed SAML 403 evicts the 5-minute positive cache without blacklisting the token for other repos.
    const unrefreshedFetch = vi.fn<typeof globalThis.fetch>(async (input) => new URL(String(input)).pathname === "/graphql"
      ? jsonResponse({
        data: { repository: null },
        errors: [{ type: "FORBIDDEN", message: "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization." }]
      })
      : new Response(JSON.stringify({ message: "Resource protected by organization SAML enforcement." }), {
        status: 403,
        headers: {
          "content-type": "application/json",
          "x-github-sso": "required; url=https://github.com/orgs/acme/sso"
        }
      }));
    const unrefreshedProvider = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentials,
      fetch: unrefreshedFetch
    });
    await expect(unrefreshedProvider.getPullRequest(reference, requestOptions())).rejects.toThrow();
    expect(command).toHaveBeenCalledTimes(2);
    await expect(credentials.isSignInRequired()).resolves.toBe(false);
    expect((await credentials.readCredential())?.token).toBe("gho_pre_saml_refresh");

    // 2. Once external `gh auth refresh` rotates the token, a SAML 403 on the cached lease immediately refreshes and succeeds in one call.
    cliToken = "gho_post_saml_refresh";
    const refreshedFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const bearer = new Headers(init?.headers).get("authorization");
      if (bearer === "Bearer gho_pre_saml_refresh") {
        return new Response(JSON.stringify({ message: "Resource protected by organization SAML enforcement." }), {
          status: 403,
          headers: {
            "content-type": "application/json",
            "x-github-sso": "required; url=https://github.com/orgs/acme/sso"
          }
        });
      }
      expect(bearer).toBe("Bearer gho_post_saml_refresh");
      if (new URL(String(input)).pathname === "/graphql") {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false } }
              }
            }
          }
        });
      }
      return jsonResponse({
        state: "open",
        draft: false,
        merged: false,
        merged_at: null,
        title: "SAML authorized PR",
        head: { ref: "feature/saml" }
      });
    });
    const refreshedProvider = new AuthenticatedCodeHostProvider({
      authorization: authorization(),
      credentialSource: credentials,
      fetch: refreshedFetch
    });
    await expect(refreshedProvider.getPullRequest(reference, requestOptions())).resolves.toEqual({
      state: "open",
      draft: false,
      title: "SAML authorized PR",
      headBranch: "feature/saml",
      unresolvedReviewThreadCount: 1
    });
  });
});

function authorization(): CodeHostSessionAuthorizationPort {
  return {
    authorize: (sessionOwnerId, candidate) => sessionOwnerId === "session-a" && candidate.key === reference.key
      ? { sessionOwnerId, referenceKey: candidate.key, ownerRevision: "1" }
      : undefined,
    isCurrent: (lease, candidate) => lease.sessionOwnerId === "session-a"
      && lease.referenceKey === candidate.key
      && lease.ownerRevision === "1"
  };
}

function credentialSource(
  token: string | undefined,
  isCurrent: () => boolean = () => true
): CodeHostCredentialSource {
  const credential: GhCliCredentialLease | undefined = token === undefined
    ? undefined
    : { token, generation: 1 };
  return {
    readCredential: async () => credential,
    isCurrent
  };
}

function requestOptions(): { readonly signal: AbortSignal; readonly sessionOwnerId: string } {
  return { signal: new AbortController().signal, sessionOwnerId: "session-a" };
}

function jsonResponse(value: unknown): Response {
  const body = JSON.stringify(value);
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body, "utf8").toString(10)
    }
  });
}
