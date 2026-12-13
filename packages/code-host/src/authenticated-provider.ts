import { createHmac } from "node:crypto";
import {
  CODE_HOST_PULL_REQUEST_CAPABILITY,
  CodeHostProviderRetryableError,
  CodeHostProviderUnavailableError,
  CodeHostPullRequestNotFoundError,
  type CodeHostProvider,
  type CodeHostProviderResult,
  type CodeHostPullRequestReference
} from "./types.js";
import {
  createGhCliTokenSource,
  type GhCliCredentialLease,
  type GhCliTokenSource
} from "./gh-cli-token-source.js";
import { isSupportedPublicReference } from "./public-provider.js";
import { githubScriptObservation, type ScriptPageRequest } from "./github-script-observation.js";
import { githubGraphQlActivity, githubGraphQlChecks, githubPullRequestActivity, githubRestHasConflicts } from "./github-pull-request-activity.js";
import { boundedCodeHostHeadBranch, boundedCodeHostPullRequestTitle } from "./validation.js";

const API_ORIGIN = "https://api.github.com";
const API_VERSION = "2022-11-28";
const USER_AGENT = "Joko-Code-Host/0.1";
const AUTHENTICATED_PROJECTION_TTL_MS = 60_000;
const DEFAULT_REST_TIMEOUT_MS = 10_000;
const DEFAULT_GRAPHQL_TIMEOUT_MS = 3_000;
const DEFAULT_REST_BODY_BYTES = 256 * 1024;
const DEFAULT_GRAPHQL_BODY_BYTES = 256 * 1024;
const MAXIMUM_REVIEW_THREADS = 100;

const PULL_REQUEST_CHECK_FIELDS = (script: boolean) => `
      headRefOid
      mergeable
      commits(last: 1) {
        nodes { commit { oid statusCheckRollup {
          contexts(first: 100) {
            totalCount
            checkRunCountsByState { state count }
            statusContextCountsByState { state count }
            pageInfo { hasNextPage${script ? " endCursor" : ""} }
            nodes {
              __typename
              ... on CheckRun {
                databaseId name status conclusion
                checkSuite { databaseId app { slug } workflowRun { workflow { databaseId } } }
              }
              ... on StatusContext { state ${script ? "id context createdAt" : ""} }
            }
          }
        } } }
      }`;

const PULL_REQUEST_REVIEW_QUERY = (follow: boolean, script = false) => `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes { isResolved ${script ? "id isOutdated path line comments(first: 1) { nodes { id databaseId body createdAt updatedAt author { login } } totalCount pageInfo { hasNextPage endCursor } }" : ""} }
        pageInfo { hasNextPage${script ? " endCursor" : ""} }
      }
      ${PULL_REQUEST_CHECK_FIELDS(script)}
      ${script ? `
      baseRef { name branchProtectionRule { id requiresApprovingReviews requiredApprovingReviewCount requiresStatusChecks } }
      comments(first: 100) { nodes { id databaseId body createdAt updatedAt author { login } } pageInfo { hasNextPage endCursor } }
      reviews(first: 100) { nodes { id databaseId body state submittedAt updatedAt author { login } } pageInfo { hasNextPage endCursor } }
      ` : ""}
      ${follow ? "mergeStateStatus reviewDecision" : ""}
    }
  }
}`;

type FetchPort = typeof globalThis.fetch;

export interface CodeHostSessionAuthorization {
  readonly sessionOwnerId: string;
  readonly referenceKey: string;
  readonly ownerRevision: string;
  readonly associationRevision?: string;
}

/** Orchestrator-owned port that fences a reference to its current durable Session owner. */
export interface CodeHostSessionAuthorizationPort {
  authorize(
    sessionOwnerId: string,
    reference: CodeHostPullRequestReference
  ): CodeHostSessionAuthorization | undefined;
  isCurrent(
    authorization: CodeHostSessionAuthorization,
    reference: CodeHostPullRequestReference
  ): boolean;
}

export interface CodeHostCredentialSource {
  readCredential(): Promise<GhCliCredentialLease | undefined>;
  isCurrent(credential: GhCliCredentialLease): boolean;
  invalidate?(): void;
  invalidateCredential?(credential: GhCliCredentialLease): void;
}

export interface AuthenticatedCodeHostProviderOptions {
  readonly authorization: CodeHostSessionAuthorizationPort;
  readonly credentialSource?: CodeHostCredentialSource;
  readonly fetch?: FetchPort;
  readonly restTimeoutMs?: number;
  readonly graphQlTimeoutMs?: number;
  readonly maximumRestBodyBytes?: number;
  readonly maximumGraphQlBodyBytes?: number;
  readonly now?: () => number;
}

/** Owner-fenced authenticated adapter for private and public pull requests. */
export class AuthenticatedCodeHostProvider implements CodeHostProvider {
  readonly capability = CODE_HOST_PULL_REQUEST_CAPABILITY;
  readonly minimumTimeToLiveMs = AUTHENTICATED_PROJECTION_TTL_MS;
  readonly #authorization: CodeHostSessionAuthorizationPort;
  readonly #credentialSource: CodeHostCredentialSource;
  readonly #fetch: FetchPort;
  readonly #restTimeoutMs: number;
  readonly #graphQlTimeoutMs: number;
  readonly #maximumRestBodyBytes: number;
  readonly #maximumGraphQlBodyBytes: number;
  readonly #now: () => number;

  constructor(options: AuthenticatedCodeHostProviderOptions) {
    this.#authorization = options.authorization;
    this.#credentialSource = options.credentialSource ?? createGhCliTokenSource();
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#restTimeoutMs = boundedPositiveInteger(options.restTimeoutMs ?? DEFAULT_REST_TIMEOUT_MS, 60_000, "REST timeout");
    this.#graphQlTimeoutMs = boundedPositiveInteger(options.graphQlTimeoutMs ?? DEFAULT_GRAPHQL_TIMEOUT_MS, 60_000, "GraphQL timeout");
    this.#maximumRestBodyBytes = boundedPositiveInteger(options.maximumRestBodyBytes ?? DEFAULT_REST_BODY_BYTES, 2 * 1024 * 1024, "REST response limit");
    this.#maximumGraphQlBodyBytes = boundedPositiveInteger(options.maximumGraphQlBodyBytes ?? DEFAULT_GRAPHQL_BODY_BYTES, 2 * 1024 * 1024, "GraphQL response limit");
    this.#now = options.now ?? Date.now;
  }

  supports(reference: CodeHostPullRequestReference): boolean {
    return isSupportedPublicReference(reference);
  }

  async getPullRequest(
    reference: CodeHostPullRequestReference,
    options: { readonly signal: AbortSignal; readonly sessionOwnerId: string; readonly purpose?: "follow"; readonly scriptObservation?: boolean }
  ): Promise<CodeHostProviderResult> {
    if (!isSupportedPublicReference(reference)) {
      throw new TypeError("The authenticated code-host reference is outside the outbound policy.");
    }
    let authorization: CodeHostSessionAuthorization | undefined;
    try {
      authorization = this.#authorization.authorize(options.sessionOwnerId, reference);
    } catch {
      throw new Error("The code-host Session authorization is invalid.");
    }
    if (authorization === undefined) throw new Error("The code-host Session authorization is invalid.");
    let credential: GhCliCredentialLease | undefined;
    try {
      credential = await this.#credentialSource.readCredential();
    } catch {
      throw new CodeHostProviderRetryableError();
    }
    if (credential === undefined) throw new CodeHostProviderUnavailableError();
    assertCredential(credential);
    this.#assertFences(authorization, credential, reference);

    return await this.#getPullRequestWithCredential(reference, authorization, credential, options, false);
  }

  async #getPullRequestWithCredential(
    reference: CodeHostPullRequestReference,
    authorization: CodeHostSessionAuthorization,
    credential: GhCliCredentialLease,
    options: { readonly signal: AbortSignal; readonly sessionOwnerId: string; readonly purpose?: "follow"; readonly scriptObservation?: boolean },
    retriedAfterSaml: boolean
  ): Promise<CodeHostProviderResult> {
    const follow = options.purpose === "follow";
    const calls = new AbortController();
    const signal = AbortSignal.any([options.signal, calls.signal]);
    let sawGraphQlSaml = false;
    let observedCredential = credential;
    const graphQl = this.#readReview(reference, credential, signal, follow, options.scriptObservation)
      .catch((error: unknown) => {
        if (options.signal.aborted) throw options.signal.reason ?? error;
        if (error instanceof CodeHostProviderUnavailableError) throw error;
        if (error instanceof GithubSamlSsoError) {
          sawGraphQlSaml = true;
          return undefined;
        }
        return undefined;
      });
    const rest = this.#readPullRequest(reference, credential, signal).catch((error: unknown) => {
      if (error instanceof CodeHostPullRequestNotFoundError) this.#assertFences(authorization, credential, reference);
      throw error;
    });
    let raw: unknown;
    let review: Readonly<Record<string, unknown>> | undefined;
    try {
      [raw, review] = await Promise.all([rest, graphQl]).finally(() => calls.abort());
    } catch (error: unknown) {
      if (error instanceof GithubSamlSsoError) {
        this.#assertReferenceOwner(authorization, reference);
        const refreshed = await this.#refreshSamlCredential(credential, retriedAfterSaml);
        if (refreshed !== undefined) {
          this.#assertFences(authorization, refreshed, reference);
          return await this.#getPullRequestWithCredential(reference, authorization, refreshed, options, true);
        }
        throw new CodeHostProviderRetryableError(error.retryAfterMs);
      }
      if (error instanceof CodeHostProviderUnavailableError) this.#assertReferenceOwner(authorization, reference);
      throw error;
    }
    this.#assertFences(authorization, credential, reference);
    if (sawGraphQlSaml) {
      const refreshed = await this.#refreshSamlCredential(credential, retriedAfterSaml);
      if (refreshed !== undefined) {
        this.#assertFences(authorization, refreshed, reference);
        observedCredential = refreshed;
        review = await this.#readReview(reference, refreshed, options.signal, follow, options.scriptObservation).catch((error: unknown) => {
          if (options.signal.aborted) throw options.signal.reason ?? error;
          if (error instanceof CodeHostProviderUnavailableError) {
            this.#assertReferenceOwner(authorization, reference);
            throw error;
          }
          return undefined;
        });
        this.#assertFences(authorization, refreshed, reference);
      }
    }
    const result = parsePullRequest(raw);
    const activity = githubPullRequestActivity(raw);
    const currentReview = activity.headSha !== undefined && review?.["headRefOid"] === activity.headSha ? review : undefined;
    // Concurrent reads can straddle a push. Only follow observations may wake a task.
    const threadSource = follow ? currentReview : review;
    const unresolvedReviewThreadCount = threadSource === undefined ? undefined : parseUnresolvedReviewThreadCount(threadSource);
    const checks = currentReview === undefined || activity.headSha === undefined
      ? undefined : githubGraphQlChecks(currentReview, activity.headSha);
    const mergeable = currentReview?.["mergeable"];
    const hasConflicts = mergeable === "CONFLICTING" ? true : mergeable === "MERGEABLE" ? false : githubRestHasConflicts(raw);
    return {
      ...result,
      ...(unresolvedReviewThreadCount === undefined ? {} : { unresolvedReviewThreadCount }),
      ...(hasConflicts === undefined ? {} : { hasConflicts }),
      ...(checks?.summary === undefined ? {} : { checks: checks.summary }),
      ...(options.scriptObservation ? { scriptObservation: {
        ...githubScriptObservation(raw, currentReview, observedCredential.generation,
          () => this.#assertFences(authorization, observedCredential, reference), {
            query: (page, signal) => this.#readReview(reference, observedCredential, signal, true, true, page),
            rules: (branch, page, signal) => this.#readPullRequest(reference, observedCredential, signal, { branch, page })
          }),
        journalScope: () => {
          this.#assertFences(authorization, observedCredential, reference);
          // A renewed lease may have a new generation for the same credential.
          // Use only as associated data for this caller and PR, never as a stored key.
          return createHmac("sha256", observedCredential.token)
            .update(JSON.stringify(["schedule-github-v1", authorization.sessionOwnerId, reference.key])).digest("hex");
        }
      } } : {}),
      ...(follow ? { activity: {
        ...activity,
        ...githubGraphQlActivity(currentReview),
        ...(checks?.states === undefined ? {} : { checks: checks.states })
      } } : {})
    };
  }

  async #refreshSamlCredential(
    previous: GhCliCredentialLease,
    retriedAfterSaml: boolean
  ): Promise<GhCliCredentialLease | undefined> {
    try { this.#credentialSource.invalidate?.(); }
    catch { /* Cache eviction is best-effort and never blacklists the token for non-SAML repos. */ }
    if (retriedAfterSaml) return undefined;
    let refreshed: GhCliCredentialLease | undefined;
    try {
      refreshed = await this.#credentialSource.readCredential();
    } catch {
      return undefined;
    }
    if (refreshed === undefined || refreshed.token === previous.token) return undefined;
    assertCredential(refreshed);
    return refreshed;
  }

  async #readPullRequest(
    reference: CodeHostPullRequestReference,
    credential: GhCliCredentialLease,
    signal: AbortSignal,
    rules?: { branch: string; page: number }
  ): Promise<unknown> {
    const request = combinedAbortSignal(signal, this.#restTimeoutMs, "REST");
    try {
      let response: Response;
      try {
        response = await this.#fetch(rules ? branchRulesUrl(reference, rules.branch, rules.page) : restApiUrl(reference), {
          method: "GET",
          headers: authenticatedHeaders(credential.token, false),
          credentials: "omit",
          redirect: "error",
          referrerPolicy: "no-referrer",
          signal: request.signal
        });
      } catch {
        if (request.signal.aborted) throw request.signal.reason ?? new Error("The authenticated code-host REST request was aborted.");
        throw new Error("The authenticated code-host REST request failed.");
      }
      this.#rejectInvalidCredential(response, credential);
      if (response.status === 404) throw new CodeHostPullRequestNotFoundError();
      if (response.status === 403 && isGithubSamlSsoRequiredHeader(response.headers.get("x-github-sso"))) {
        void response.body?.cancel().catch(() => undefined);
        throw new GithubSamlSsoError(retryAfterMs(response.headers, this.#now()));
      }
      if (response.status === 403 || response.status === 429 || response.status >= 500) {
        throw new CodeHostProviderRetryableError(retryAfterMs(response.headers, this.#now()));
      }
      if (!response.ok) throw new Error("The authenticated code-host REST request failed.");
      assertJsonResponse(response);
      return await readBoundedJson(response, this.#maximumRestBodyBytes);
    } finally {
      request.dispose();
    }
  }

  async #readReview(
    reference: CodeHostPullRequestReference,
    credential: GhCliCredentialLease,
    signal: AbortSignal,
    follow: boolean,
    script = false,
    page?: ScriptPageRequest
  ): Promise<Readonly<Record<string, unknown>> | undefined> {
    const request = combinedAbortSignal(signal, this.#graphQlTimeoutMs, "GraphQL");
    try {
      const body = JSON.stringify({
        query: page?.query ?? PULL_REQUEST_REVIEW_QUERY(follow, script),
        variables: {
          ...page?.variables,
          owner: reference.repositoryOwner,
          repo: reference.repositoryName,
          number: reference.number
        }
      });
      const url = new URL("/graphql", API_ORIGIN);
      assertApiUrl(url, "graphql");
      let response: Response;
      try {
        response = await this.#fetch(url, {
          method: "POST",
          headers: authenticatedHeaders(credential.token, true),
          body,
          credentials: "omit",
          redirect: "error",
          referrerPolicy: "no-referrer",
          signal: request.signal
        });
      } catch {
        if (request.signal.aborted) throw request.signal.reason ?? new Error("The authenticated code-host GraphQL request was aborted.");
        throw new Error("The authenticated code-host GraphQL request failed.");
      }
      this.#rejectInvalidCredential(response, credential);
      if (!response.ok) throw new Error("The authenticated code-host GraphQL request failed.");
      assertJsonResponse(response);
      const root = objectValue(await readBoundedJson(response, this.#maximumGraphQlBodyBytes));
      if (root === undefined) return undefined;
      if (isGraphqlSamlSsoErrorPayload(root)) throw new GithubSamlSsoError(undefined);
      if (root["errors"] !== undefined) return undefined;
      const data = objectValue(root["data"]);
      const pull = objectValue(objectValue(data?.["repository"])?.["pullRequest"]);
      return pull && page && data?.["node"] ? { ...pull, thread: data["node"] } : pull;
    } finally {
      request.dispose();
    }
  }

  #rejectInvalidCredential(response: Response, credential: GhCliCredentialLease): void {
    if (response.status !== 401) return;
    void response.body?.cancel().catch(() => undefined);
    try { this.#credentialSource.invalidateCredential?.(credential); }
    catch { /* An unusable credential still permits the anonymous provider. */ }
    throw new CodeHostProviderUnavailableError();
  }

  #assertFences(
    authorization: CodeHostSessionAuthorization,
    credential: GhCliCredentialLease,
    reference: CodeHostPullRequestReference
  ): void {
    this.#assertReferenceOwner(authorization, reference);
    let current: boolean;
    try { current = this.#credentialSource.isCurrent(credential); }
    catch { throw new Error("The code-host authorization changed during the request."); }
    if (!current) throw new CodeHostProviderUnavailableError("The code-host authorization changed during the request.");
  }

  #assertReferenceOwner(authorization: CodeHostSessionAuthorization, reference: CodeHostPullRequestReference): void {
    let current = false;
    try {
      current = this.#authorization.isCurrent(authorization, reference);
    } catch {
      current = false;
    }
    if (!current) throw new Error("The code-host authorization changed during the request.");
  }
}

export function createAuthenticatedCodeHostProvider(
  options: AuthenticatedCodeHostProviderOptions
): CodeHostProvider {
  return new AuthenticatedCodeHostProvider(options);
}

function authenticatedHeaders(token: string, graphQl: boolean): Headers {
  if (token.length === 0 || token.length > 8 * 1024 || !/^[\x21-\x7e]+$/u.test(token)) {
    throw new Error("The code-host credential is invalid.");
  }
  const headers = new Headers({
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": USER_AGENT,
    "x-github-api-version": API_VERSION
  });
  if (graphQl) headers.set("content-type", "application/json");
  return headers;
}

function assertCredential(credential: GhCliCredentialLease): void {
  if (!Number.isSafeInteger(credential.generation) || credential.generation < 1) {
    throw new Error("The code-host credential generation is invalid.");
  }
  authenticatedHeaders(credential.token, false);
}

function restApiUrl(reference: CodeHostPullRequestReference): URL {
  const url = new URL(
    `/repos/${encodeURIComponent(reference.repositoryOwner)}/${encodeURIComponent(reference.repositoryName)}/pulls/${reference.number}`,
    API_ORIGIN
  );
  assertApiUrl(url, "rest");
  return url;
}

function branchRulesUrl(reference: CodeHostPullRequestReference, branch: string, page: number): URL {
  if (!boundedCodeHostHeadBranch(branch) || !Number.isSafeInteger(page) || page < 1 || page > 100) {
    throw new Error("Invalid branch rules request.");
  }
  const url = restApiUrl(reference);
  const repository = url.pathname.slice(0, url.pathname.lastIndexOf("/pulls/"));
  url.pathname = `${repository}/rules/branches/${encodeURIComponent(branch)}`;
  url.searchParams.set("per_page", "100");
  url.searchParams.set("page", String(page));
  return url;
}

function assertApiUrl(url: URL, kind: "rest" | "graphql"): void {
  const validPath = kind === "graphql"
    ? url.pathname === "/graphql"
    : /^\/repos\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/pulls\/[1-9][0-9]{0,9}$/u.test(url.pathname);
  if (
    url.origin !== API_ORIGIN
    || url.username !== ""
    || url.password !== ""
    || url.hash !== ""
    || url.search !== ""
    || !validPath
  ) throw new Error("The authenticated code-host destination is outside the outbound policy.");
}

function parsePullRequest(value: unknown): Pick<CodeHostProviderResult, "state" | "draft" | "title" | "headBranch"> {
  const record = objectValue(value);
  const state = record?.["state"];
  const draft = record?.["draft"];
  const merged = record?.["merged"];
  const mergedAt = record?.["merged_at"];
  const title = boundedCodeHostPullRequestTitle(record?.["title"]);
  const headBranch = boundedCodeHostHeadBranch(objectValue(record?.["head"])?.["ref"]);
  if (
    (state !== "open" && state !== "closed")
    || typeof draft !== "boolean"
    || typeof merged !== "boolean"
    || (mergedAt !== null && typeof mergedAt !== "string")
    || title === undefined
    || headBranch === undefined
  ) throw new Error("The authenticated code-host pull request response is invalid.");
  return {
    state: merged || (typeof mergedAt === "string" && mergedAt.length > 0) ? "merged" : state,
    draft,
    title,
    headBranch
  };
}

function parseUnresolvedReviewThreadCount(pullRequest: Readonly<Record<string, unknown>>): number | undefined {
  const reviewThreads = objectValue(pullRequest?.["reviewThreads"]);
  const nodes = reviewThreads?.["nodes"];
  const hasNextPage = objectValue(reviewThreads?.["pageInfo"])?.["hasNextPage"];
  if (
    !Array.isArray(nodes)
    || nodes.length > MAXIMUM_REVIEW_THREADS
    || hasNextPage !== false
  ) {
    return undefined;
  }
  let unresolved = 0;
  for (const node of nodes) {
    const isResolved = objectValue(node)?.["isResolved"];
    if (typeof isResolved !== "boolean") return undefined;
    if (!isResolved) unresolved += 1;
  }
  return unresolved;
}

export function assertJsonResponse(response: Response): void {
  const contentType = response.headers.get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLocaleLowerCase("en-US") ?? "";
  if (response.redirected || contentType !== "application/json") {
    throw new Error("The authenticated code-host response is not JSON.");
  }
}

export async function readBoundedJson(response: Response, maximumBytes: number): Promise<unknown> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const length = Number(declaredLength);
    if (!Number.isSafeInteger(length) || length < 0 || length > maximumBytes) {
      throw new Error("The authenticated code-host response exceeds the body limit.");
    }
  }
  if (response.body === null) throw new Error("The authenticated code-host response is empty.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("The authenticated code-host response exceeds the body limit.");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw new Error("The authenticated code-host response is not valid UTF-8.");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("The authenticated code-host response is not valid JSON.");
  }
}

function combinedAbortSignal(parent: AbortSignal, timeoutMs: number, operation: string): {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
} {
  const controller = new AbortController();
  const forward = (): void => controller.abort(parent.reason);
  if (parent.aborted) forward(); else parent.addEventListener("abort", forward, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error(`The authenticated code-host ${operation} request timed out.`)),
    timeoutMs
  );
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", forward);
    }
  };
}

function retryAfterMs(headers: Headers, now: number): number | undefined {
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter !== undefined && retryAfter !== "") {
    if (/^[1-9][0-9]{0,4}$/u.test(retryAfter)) return Math.min(Number(retryAfter) * 1_000, 86_400_000);
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at) && at > now) return Math.min(Math.ceil(at - now), 86_400_000);
  }
  const reset = headers.get("x-ratelimit-reset")?.trim();
  if (reset !== undefined && /^[1-9][0-9]{0,10}$/u.test(reset)) {
    const at = Number(reset) * 1_000;
    if (Number.isSafeInteger(at) && at > now) return Math.min(at - now, 86_400_000);
  }
  return undefined;
}

function objectValue(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

class GithubSamlSsoError extends Error {
  constructor(readonly retryAfterMs: number | undefined) {
    super("The GitHub organization requires SAML SSO authorization.");
    this.name = "GithubSamlSsoError";
  }
}

function isGithubSamlSsoRequiredHeader(header: string | null): boolean {
  if (header === null) return false;
  return header.split(";", 1)[0]?.trim().toLocaleLowerCase("en-US") === "required";
}

function isGraphqlSamlSsoErrorPayload(root: Readonly<Record<string, unknown>>): boolean {
  const errors = root["errors"];
  if (!Array.isArray(errors) || errors.length === 0) return false;
  const data = objectValue(root["data"]);
  if (data !== undefined && Object.values(data).some((value) => value !== null && value !== undefined)) {
    return false;
  }
  return errors.every((entry) => {
    const record = objectValue(entry);
    if (record === undefined) return false;
    const message = typeof record["message"] === "string" ? record["message"] : "";
    const type = record["type"];
    return /organization SAML enforcement|enabled or enforced SAML SSO/iu.test(message)
      && (type === undefined || String(type).toLocaleUpperCase("en-US") === "FORBIDDEN");
  });
}

function boundedPositiveInteger(value: number, maximum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(`The authenticated code-host ${label} is invalid.`);
  }
  return value;
}
