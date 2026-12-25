import { assertJsonResponse, readBoundedJson, type CodeHostSessionAuthorizationPort } from "./authenticated-provider.js";
import { createGlabCliTokenSource, type GlabCliTokenSource } from "./glab-cli-token-source.js";
import { parseCodeHostPullRequestReference } from "./reference.js";
import { CODE_HOST_PULL_REQUEST_CAPABILITY, CodeHostCredentialRejectedError, CodeHostProviderRetryableError, CodeHostProviderUnavailableError,
  CodeHostPullRequestNotFoundError, type CodeHostProvider, type CodeHostProviderResult, type CodeHostPullRequestChecks, type CodeHostPullRequestReference } from "./types.js";
import { boundedCodeHostChecks, boundedCodeHostHeadBranch, boundedCodeHostPullRequestTitle } from "./validation.js";

const query = (follow: boolean) => `query MergeRequest($path: ID!, $iid: String!) {
  project(fullPath: $path) {
    mergeRequest(iid: $iid) {
      state draft title sourceBranch diffHeadSha resolvableDiscussionsCount resolvedDiscussionsCount conflicts
      ${follow ? "mergedAt closedAt approved userNotesCount" : ""}
      headPipeline { ${follow ? "id finishedAt status" : ""} jobs(retried: false, first: 100) { count nodes { status allowFailure } pageInfo { hasNextPage } } }
    }
  }
}`;

/** Host-only connection. The identity changes on replacement even if token bytes happen to match. */
export interface GitLabPluginCredential {
  readonly token: string;
  readonly identity: string;
  reject(): void;
}

export function createGitLabCodeHostProvider(options: {
  readonly authorization: CodeHostSessionAuthorizationPort;
  readonly readToken?: (host: string, signal: AbortSignal) => Promise<string | undefined>;
  readonly readPluginCredential?: (host: string) => GitLabPluginCredential | undefined;
  readonly tokenSource?: GlabCliTokenSource;
  readonly fetch?: typeof fetch;
}): CodeHostProvider {
  const tokenSource = options.readToken === undefined ? (options.tokenSource ?? createGlabCliTokenSource()) : undefined;
  const readToken = options.readToken ?? ((host: string, signal: AbortSignal) => tokenSource!.readToken(host, signal));
  const request = options.fetch ?? fetch;
  return {
    capability: CODE_HOST_PULL_REQUEST_CAPABILITY,
    minimumTimeToLiveMs: 60_000,
    supports: isGitLabReference,
    async getPullRequest(reference, input) {
      if (!isGitLabReference(reference)) throw new CodeHostProviderUnavailableError();
      const follow = input.purpose === "follow";
      const authorization = options.authorization.authorize(input.sessionOwnerId, reference);
      if (authorization === undefined) throw new CodeHostProviderUnavailableError();
      const signal = AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]);
      signal.throwIfAborted();
      const readPlugin = () => {
        try { return options.readPluginCredential?.(reference.host); }
        catch { throw new CodeHostProviderUnavailableError(); }
      };
      const plugin = readPlugin();
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (!options.authorization.isCurrent(authorization, reference)) throw new CodeHostProviderUnavailableError();
        const current = readPlugin();
        if (current?.identity !== plugin?.identity || current?.token !== plugin?.token) throw new CodeHostProviderUnavailableError();
      };
      const token = plugin ? plugin.token : await readToken(reference.host, signal);
      if (!token || !/^[\x21-\x7e]{1,4096}$/u.test(token)) throw new CodeHostProviderUnavailableError();
      const sameAccount = plugin ? undefined : tokenSource?.bindAccount(reference.host, token);
      const confirmToken = async () => {
        if (plugin) return assertCurrent();
        if (tokenSource !== undefined) {
          const valid = await tokenSource.confirmToken(reference.host, token, signal);
          assertCurrent();
          if (!valid || !sameAccount?.()) throw new CodeHostProviderUnavailableError();
          return;
        }
        const confirmed = await readToken(reference.host, signal);
        assertCurrent();
        if (confirmed !== token) throw new CodeHostProviderUnavailableError();
      };
      const project = `${reference.repositoryOwner}/${reference.repositoryName}`;
      const send = async (path: string, init: RequestInit) => {
        assertCurrent();
        const response = await request(`https://${reference.host}${path}`, {
          redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", ...init
        }).catch(() => undefined);
        assertCurrent();
        if (response?.status === 401 || response?.status === 403) {
          if (plugin) plugin.reject();
          else if (tokenSource) {
            if (!sameAccount?.() || !tokenSource.rejectToken(reference.host, token)) throw new CodeHostProviderUnavailableError();
          } else await confirmToken();
          throw new CodeHostCredentialRejectedError();
        }
        if (response?.status === 429) throw new CodeHostProviderRetryableError();
        return response;
      };
      const headers: Record<string, string> = { accept: "application/json" };
      if (plugin) headers["PRIVATE-TOKEN"] = token;
      else headers["authorization"] = `Bearer ${token}`;
      const summary = await send("/api/graphql", { method: "POST", headers: { ...headers, "content-type": "application/json" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
        body: JSON.stringify({ query: query(follow), variables: { path: project, iid: String(reference.number) } }) });
      const result = summary?.ok ? await readGitLabResponse(summary).then(raw => parseMergeRequest(raw, follow)).catch(async error => {
        if (error instanceof CodeHostPullRequestNotFoundError) { await confirmToken(); throw error; }
        return undefined;
      }) : undefined;
      // A discussion count is not a merge gate. An open MR may still be
      // blocked even when the summary has no unresolved threads to show.
      if (result && (!follow || result.state !== "open" || result.draft || !result.activity?.headSha
        || (result.unresolvedReviewThreadCount ?? 0) > 0)) {
        await confirmToken();
        return result;
      }

      // REST also supplies the summary on older self-managed instances.
      await confirmToken();
      const rest = await send(`/api/v4/projects/${encodeURIComponent(project)}/merge_requests/${reference.number}`, {
        method: "GET", headers, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      });
      if (!rest || rest.status >= 500) throw new CodeHostProviderRetryableError();
      if (rest.status === 404) { await confirmToken(); throw new CodeHostPullRequestNotFoundError(); }
      if (!rest.ok) throw new CodeHostProviderUnavailableError();
      const raw = await readGitLabResponse(rest);
      await confirmToken();
      if (result) {
        const mr = record(raw);
        if (mr?.["iid"] !== reference.number || mr["state"] !== "opened" || mr["sha"] !== result.activity?.headSha
          || (mr["draft"] ?? mr["work_in_progress"]) === true) throw new CodeHostProviderUnavailableError();
        const resolved = mr["blocking_discussions_resolved"];
        return typeof resolved === "boolean" ? { ...result, activity: { ...result.activity, blockingDiscussionsResolved: resolved } } : result;
      }
      return parseRestMergeRequest(raw, reference.number, follow);
    }
  };
}

function isGitLabReference(reference: CodeHostPullRequestReference): boolean {
  const parsed = parseCodeHostPullRequestReference(reference.webUrl);
  return parsed !== undefined && parsed.host === reference.host && parsed.webUrl === reference.webUrl && parsed.key === reference.key
    && parsed.number === reference.number && parsed.repositoryOwner === reference.repositoryOwner && parsed.repositoryName === reference.repositoryName
    && parsed.webUrl.includes("/-/merge_requests/");
}

async function readGitLabResponse(response: Response): Promise<unknown> {
  assertJsonResponse(response);
  return readBoundedJson(response, 256 * 1024);
}

function parseMergeRequest(value: unknown, follow: boolean): CodeHostProviderResult {
  const envelope = record(value);
  if (Array.isArray(envelope?.["errors"]) && envelope["errors"].length > 0) throw new CodeHostProviderUnavailableError();
  const mr = record(record(record(envelope?.["data"])?.["project"])?.["mergeRequest"]);
  if (mr === undefined) throw new CodeHostPullRequestNotFoundError();
  return projectMergeRequest(mr, follow);
}

function parseRestMergeRequest(value: unknown, number: number, follow: boolean): CodeHostProviderResult {
  const mr = record(value);
  if (!mr || mr["iid"] !== number) throw new CodeHostProviderUnavailableError();
  const pipeline = record(mr["head_pipeline"]), pipelineId = pipeline?.["id"], pipelineStatus = pipeline?.["status"];
  return projectMergeRequest({
    state: mr["state"], draft: (mr["draft"] ?? mr["work_in_progress"]) === true, conflicts: mr["has_conflicts"],
    title: mr["title"], sourceBranch: mr["source_branch"], diffHeadSha: mr["sha"],
    mergedAt: mr["merged_at"], closedAt: mr["closed_at"], userNotesCount: mr["user_notes_count"],
    blockingDiscussionsResolved: mr["blocking_discussions_resolved"],
    headPipeline: pipeline && {
      id: typeof pipelineId === "number" && Number.isSafeInteger(pipelineId) && pipelineId > 0 ? `gid://gitlab/Ci::Pipeline/${pipelineId}` : undefined,
      status: typeof pipelineStatus === "string" ? pipelineStatus.toUpperCase() : undefined,
      finishedAt: pipeline["finished_at"]
    }
  }, follow);
}

function projectMergeRequest(mr: Record<string, unknown>, follow: boolean): CodeHostProviderResult {
  const state = mr["state"] === "opened" ? "open" : mr["state"] === "merged" ? "merged"
    : mr["state"] === "closed" || mr["state"] === "locked" ? "closed" : undefined;
  const title = boundedCodeHostPullRequestTitle(mr["title"]);
  const headBranch = boundedCodeHostHeadBranch(mr["sourceBranch"]);
  if (!state || typeof mr["draft"] !== "boolean" || title === undefined || headBranch === undefined) throw new CodeHostProviderUnavailableError();
  const total = mr["resolvableDiscussionsCount"], resolved = mr["resolvedDiscussionsCount"];
  const unresolved = typeof total === "number" && typeof resolved === "number" && Number.isSafeInteger(total)
    && Number.isSafeInteger(resolved) && total >= resolved && resolved >= 0 && total - resolved <= 100 ? total - resolved : undefined;
  const checks = gitlabChecks(mr);
  const headSha = mr["diffHeadSha"], approved = mr["approved"], comments = mr["userNotesCount"];
  const mergedAt = typeof mr["mergedAt"] === "string" ? Date.parse(mr["mergedAt"]) : NaN;
  const closedAt = typeof mr["closedAt"] === "string" ? Date.parse(mr["closedAt"]) : NaN;
  const pipeline = record(mr["headPipeline"]);
  const pipelineId = pipeline?.["id"], pipelineStatus = pipeline?.["status"], finishedAt = pipeline?.["finishedAt"];
  const pipelineFinishedAt = typeof finishedAt === "string" ? Date.parse(finishedAt) : NaN;
  return { state, draft: mr["draft"], title, headBranch,
    ...(follow ? { activity: {
      ...(typeof headSha === "string" && /^[0-9a-f]{40,64}$/iu.test(headSha) ? { headSha } : {}),
      ...(state === "merged" && Number.isSafeInteger(mergedAt) ? { mergedAt } : {}),
      ...(state === "closed" && Number.isSafeInteger(closedAt) ? { closedAt } : {}),
      ...(typeof pipelineId === "string" && /^[!-~]{1,256}$/u.test(pipelineId) ? { pipelineId } : {}),
      ...(typeof pipelineStatus === "string" && /^[A-Z_]{1,64}$/u.test(pipelineStatus) ? { pipelineStatus } : {}),
      ...(Number.isSafeInteger(pipelineFinishedAt) ? { pipelineFinishedAt } : {}),
      ...(typeof approved === "boolean" ? { reviewDecision: approved ? "approved" : "not_approved" } : {}),
      ...(typeof mr["blockingDiscussionsResolved"] === "boolean" ? { blockingDiscussionsResolved: mr["blockingDiscussionsResolved"] } : {}),
      ...(typeof comments === "number" && Number.isSafeInteger(comments) && comments >= 0 ? { commentCount: comments } : {}),
      ...(checks ? { checks: Object.entries(checks).map(([status, count]) => `${status}:${count}`) } : {}),
      ...(typeof mr["conflicts"] === "boolean" ? { mergeState: mr["conflicts"] ? "conflicts" : "no_conflicts" } : {})
    } } : {}),
    ...(typeof mr["conflicts"] === "boolean" ? { hasConflicts: mr["conflicts"] } : {}),
    ...(unresolved === undefined ? {} : { unresolvedReviewThreadCount: unresolved }), ...(checks === undefined ? {} : { checks }) };
}

const pendingJobs = new Set(["CREATED", "WAITING_FOR_RESOURCE", "PREPARING", "PENDING", "RUNNING", "MANUAL", "SCHEDULED"]);

function gitlabChecks(mr: Record<string, unknown>): CodeHostPullRequestChecks | undefined {
  if (typeof mr["diffHeadSha"] !== "string" || !/^[0-9a-f]{40,64}$/iu.test(mr["diffHeadSha"])) return undefined;
  const pipeline = mr["headPipeline"];
  if (pipeline === null) return { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 };
  const jobs = record(record(pipeline)?.["jobs"]);
  const nodes = jobs?.["nodes"];
  if (!Array.isArray(nodes) || nodes.length > 100 || jobs?.["count"] !== nodes.length
    || record(jobs?.["pageInfo"])?.["hasNextPage"] !== false) return undefined;
  const checks = { total: nodes.length, passed: 0, failed: 0, pending: 0, skipped: 0 };
  for (const node of nodes) {
    const job = record(node);
    const status = typeof job?.["status"] === "string" ? job["status"].toUpperCase() : "";
    if (status === "SUCCESS") checks.passed++;
    else if (status === "FAILED" || status === "CANCELED") checks.failed++;
    else if (status === "SKIPPED" || status === "MANUAL" && job?.["allowFailure"] === true) checks.skipped++;
    else if (pendingJobs.has(status)) checks.pending++;
    else return undefined;
  }
  return boundedCodeHostChecks(checks);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
