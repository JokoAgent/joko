import type { CodeHostPullRequestActivity, CodeHostPullRequestChecks } from "./types.js";
import { boundedCodeHostChecks } from "./validation.js";

const CHECK_PAGE_SIZE = 100;
export const GITHUB_CHECK_RUN_FIELDS = `databaseId name status conclusion
  checkSuite { databaseId conclusion app { slug } workflowRun { event runNumber workflow { databaseId } } }`;
const CHECK_BUCKETS = new Map<string, keyof Omit<CodeHostPullRequestChecks, "total">>([
  ["success", "passed"],
  ["neutral", "skipped"], ["skipped", "skipped"],
  ["error", "failed"], ["failure", "failed"], ["cancelled", "failed"], ["timed_out", "failed"],
  ["action_required", "failed"], ["startup_failure", "failed"], ["stale", "failed"],
  ["expected", "pending"], ["pending", "pending"], ["queued", "pending"], ["waiting", "pending"],
  ["requested", "pending"], ["in_progress", "pending"]
]);

interface GithubChecks {
  readonly states?: readonly string[];
  readonly summary?: CodeHostPullRequestChecks;
}

export function githubPullRequestActivity(value: unknown): CodeHostPullRequestActivity {
  const pr = record(value);
  const sha = record(pr?.["head"])?.["sha"];
  const merged = pr?.["merged_at"];
  const mergedAt = typeof merged === "string" ? Date.parse(merged) : undefined;
  const mergeState = status(pr?.["mergeable_state"]);
  const commentCount = count(pr?.["comments"]);
  const reviewCommentCount = count(pr?.["review_comments"]);
  return {
    ...(typeof sha === "string" && /^[a-f0-9]{40}$/u.test(sha) ? { headSha: sha } : {}),
    ...(mergedAt !== undefined && Number.isSafeInteger(mergedAt) && mergedAt > 0 ? { mergedAt } : {}),
    ...(mergeState === undefined || mergeState === "unknown" ? {} : { mergeState }),
    ...(commentCount === undefined ? {} : { commentCount }),
    ...(reviewCommentCount === undefined ? {} : { reviewCommentCount })
  };
}

export function githubRestHasConflicts(value: unknown): boolean | undefined {
  const pull = record(value);
  const mergeable = pull?.["mergeable"];
  return typeof mergeable === "boolean" ? !mergeable
    : pull?.["mergeable_state"] === "dirty" ? true : undefined;
}

export function githubPublicChecks(runs: unknown, combined: unknown): GithubChecks | undefined {
  const checks = record(runs);
  const statuses = record(combined);
  const runStates = exactStates(exactPage(checks?.["check_runs"], checks?.["total_count"]), checkRunState);
  const statusStates = exactStates(exactPage(statuses?.["statuses"], statuses?.["total_count"]), statusContextState);
  return runStates === undefined || statusStates === undefined ? undefined : summarizeStates([...runStates, ...statusStates]);
}

export function githubGraphQlChecks(pull: Readonly<Record<string, unknown>>, headSha: string): GithubChecks | undefined {
  const commits = record(pull["commits"])?.["nodes"];
  const commit = Array.isArray(commits) && commits.length === 1 ? record(record(commits[0])?.["commit"]) : undefined;
  if (commit === undefined || commit["oid"] !== headSha) return undefined;
  const rollup = commit["statusCheckRollup"];
  if (rollup === null) return summarizeStates([]);
  const contexts = record(rollup)?.["contexts"];
  const connection = record(contexts);
  const hasNextPage = record(connection?.["pageInfo"])?.["hasNextPage"];
  const page = hasNextPage === false ? exactPage(connection?.["nodes"], connection?.["totalCount"]) : undefined;
  if (page !== undefined) {
    const states = exactStates(currentCheckRuns(page), item => item["__typename"] === "StatusContext"
      ? statusContextState(item) : item["__typename"] === "CheckRun" ? checkRunState(item) : undefined);
    return states === undefined ? undefined : summarizeStates(states);
  }
  const runCounts = connection?.["checkRunCountsByState"];
  const statusCounts = connection?.["statusContextCountsByState"];
  if (!Array.isArray(runCounts) || !Array.isArray(statusCounts)) return undefined;
  const summary = summarizeCounts(connection?.["totalCount"], [...runCounts, ...statusCounts]);
  return summary === undefined ? undefined : { summary };
}

export function githubGraphQlActivity(pull: Readonly<Record<string, unknown>> | undefined): CodeHostPullRequestActivity {
  const reviewDecision = pull?.["reviewDecision"] === null ? "none" : status(pull?.["reviewDecision"]);
  const mergeState = status(pull?.["mergeStateStatus"]);
  return {
    ...(reviewDecision === undefined ? {} : { reviewDecision }),
    ...(mergeState === undefined || mergeState === "unknown" ? {} : { mergeState })
  };
}

function exactPage(nodes: unknown, total: unknown): Readonly<Record<string, unknown>>[] | undefined {
  if (!Array.isArray(nodes) || nodes.length > CHECK_PAGE_SIZE || nodes.length !== total) return undefined;
  const records = nodes.map(record);
  return records.every(node => node !== undefined) ? records : undefined;
}

function exactStates(
  nodes: readonly Readonly<Record<string, unknown>>[] | undefined,
  stateOf: (node: Readonly<Record<string, unknown>>) => string | undefined
): string[] | undefined {
  const states = nodes?.map(stateOf);
  return states?.every(state => state !== undefined) ? states : undefined;
}

function checkRunState(run: Readonly<Record<string, unknown>>): string | undefined {
  const current = status(run["status"]);
  return current === undefined ? undefined : `check:${current}:${status(run["conclusion"]) ?? ""}`;
}

function statusContextState(context: Readonly<Record<string, unknown>>): string | undefined {
  const current = status(context["state"]);
  return current === undefined ? undefined : `status:${current}`;
}

function summarizeStates(states: string[]): GithubChecks {
  const entries = states.map(value => {
    const [kind, current, conclusion] = value.split(":");
    return { state: kind === "check" && current === "completed" ? conclusion : current, count: 1 };
  });
  const summary = summarizeCounts(states.length, entries);
  return { states: states.sort(), ...(summary === undefined ? {} : { summary }) };
}

function summarizeCounts(total: unknown, entries: readonly unknown[]): CodeHostPullRequestChecks | undefined {
  const counts = { passed: 0, failed: 0, pending: 0, skipped: 0 };
  for (const value of entries) {
    const entry = record(value);
    const quantity = count(entry?.["count"]);
    const bucket = CHECK_BUCKETS.get(status(entry?.["state"]) ?? "");
    if (quantity === undefined || (quantity > 0 && bucket === undefined)) return undefined;
    if (bucket !== undefined) counts[bucket] += quantity;
  }
  return boundedCodeHostChecks({ total, ...counts });
}

type CheckNode = Readonly<Record<string, unknown>>;

// Only compare a complete connection from a single head. A replacement workflow
// run can drop or rename a job, and an older cancelled job can finish with a higher ID.
export function currentCheckRuns(nodes: readonly CheckNode[]): readonly CheckNode[] {
  const latest = new Map<number, number>();
  const cancelled = new Map<CheckNode, { workflowId: number; run: number }>();
  const identities = new Map<CheckNode, { key: string; suiteId: number; id: number }>();
  for (const node of nodes) {
    if (node["__typename"] !== "CheckRun") continue;
    const suite = record(node["checkSuite"]);
    const app = record(suite?.["app"])?.["slug"];
    const workflow = record(suite?.["workflowRun"]);
    const workflowId = count(record(workflow?.["workflow"])?.["databaseId"]);
    const run = count(workflow?.["runNumber"]);
    if (app === "github-actions" && workflow?.["event"] === "pull_request" && workflowId !== undefined && run !== undefined) {
      latest.set(workflowId, Math.max(latest.get(workflowId) ?? run, run));
      if (suite?.["conclusion"] === "CANCELLED" && node["conclusion"] === "CANCELLED") {
        cancelled.set(node, { workflowId, run });
      }
    }
    const suiteId = count(suite?.["databaseId"]);
    const id = count(node["databaseId"]);
    const name = node["name"];
    if (suiteId === undefined || id === undefined || typeof name !== "string" || !name || typeof app !== "string" || !app
      || ((workflow !== undefined || app === "github-actions") && workflowId === undefined)) continue;
    const key = JSON.stringify([app, workflowId ?? null, name]);
    identities.set(node, { key, suiteId, id });
  }
  const current = nodes.filter(node => {
    const prior = cancelled.get(node);
    return !prior || latest.get(prior.workflowId) === prior.run;
  });
  const newest = new Map<string, number>();
  const suites = new Map<string, Map<number, number>>();
  for (const node of current) {
    const identity = identities.get(node);
    if (!identity) continue;
    const { key, suiteId, id } = identity;
    const group = suites.get(key) ?? new Map<number, number>();
    group.set(suiteId, Math.max(group.get(suiteId) ?? id, id));
    suites.set(key, group);
    newest.set(key, Math.max(newest.get(key) ?? id, id));
  }
  return current.filter(node => {
    const identity = identities.get(node);
    return !identity || suites.get(identity.key)?.get(identity.suiteId) === newest.get(identity.key);
  });
}

function status(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z_]{1,40}$/iu.test(value) ? value.toLowerCase() : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
