import { createHash } from "node:crypto";
import { currentCheckRuns, GITHUB_CHECK_RUN_FIELDS } from "./github-pull-request-activity.js";
import type { CodeHostScriptDetailKind, CodeHostScriptFact, CodeHostScriptFields, CodeHostScriptObservation } from "./types.js";
import { boundedCodeHostHeadBranch } from "./validation.js";

type ObjectRow = Readonly<Record<string, unknown>>;
type Page = { items: CodeHostScriptFact[]; partial: boolean };
export interface ScriptPageRequest {
  readonly query: string;
  readonly variables: Readonly<Record<string, string | null>>;
}
interface Transport {
  query(page: ScriptPageRequest, signal: AbortSignal): Promise<ObjectRow | undefined>;
  rules(branch: string, page: number, signal: AbortSignal): Promise<unknown>;
}
function record(value: unknown): ObjectRow | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectRow : undefined;
}

function first(value: unknown) {
  const nodes = record(value)?.["nodes"];
  return Array.isArray(nodes) && nodes.length === 1 ? record(nodes[0]) : undefined;
}

function page(value: unknown, key = "nodes"): Page | undefined {
  const connection = record(value), nodes = connection?.[key];
  if (!connection || !Array.isArray(nodes)) return undefined;
  const items: CodeHostScriptFact[] = [];
  let partial = key === "nodes" ? record(connection["pageInfo"])?.["hasNextPage"] !== false
    : connection["total_count"] !== nodes.length;
  const seen = new Set<string>();
  for (const raw of nodes.slice(0, 100)) {
    const row = record(raw);
    const id = row?.["id"] ?? row?.["databaseId"] ?? row?.["context"];
    if (!row || (typeof id !== "string" && !Number.isSafeInteger(id)) || !id || String(id).length > 256 || seen.has(String(id))) {
      partial = true;
      continue;
    }
    const fields: Record<string, string | number | boolean> = {};
    seen.add(String(id));
    const comments = row["comments"];
    const comment = first(comments);
    const author = record((comment ?? row)["author"])?.["login"];
    if (typeof author === "string") fields["author"] = author.slice(0, 128);
    const count = record(comments)?.["totalCount"];
    if (typeof count === "number" && Number.isSafeInteger(count)) fields["commentCount"] = count;
    for (const field of ["databaseId", "name", "context", "state", "status", "conclusion", "createdAt", "updatedAt",
      "submittedAt", "line", "path", "isResolved", "isOutdated", "body", "requiresApprovingReviews",
      "requiredApprovingReviewCount", "requiresStatusChecks"]) {
      const fieldValue = row[field] ?? comment?.[field];
      if (typeof fieldValue === "string") {
        const maximum = field === "body" ? 4_096 : 512;
        if (fieldValue.length > maximum) {
          fields["truncated"] = true;
          fields[field + "Digest"] = createHash("sha256").update(fieldValue).digest("hex");
        }
        fields[field] = fieldValue.slice(0, maximum);
      } else if (typeof fieldValue === "boolean" || typeof fieldValue === "number" && Number.isSafeInteger(fieldValue)) {
        fields[field] = fieldValue;
      }
    }
    items.push({ id: String(id), ...fields });
  }
  return { items, partial: partial || nodes.length !== items.length };
}

function currentChecks(page: Page, nodes: unknown, total: unknown): Page {
  if (page.partial) return page;
  if (!Array.isArray(nodes) || nodes.length !== total || nodes.length !== page.items.length) return { ...page, partial: true };
  const rows = nodes.map(record);
  if (!rows.every(item => item !== undefined)) return { ...page, partial: true };
  const current = new Set(currentCheckRuns(rows));
  return { items: page.items.filter((_, index) => current.has(rows[index]!)), partial: false };
}

function base(raw: unknown) {
  const baseBranch = boundedCodeHostHeadBranch(record(record(raw)?.["base"])?.["ref"]);
  return baseBranch ? { baseBranch } : {};
}

const commentFields = "id databaseId body createdAt updatedAt author { login }";
const pagination = "pageInfo { hasNextPage endCursor }";
const nextPage = (kind: Exclude<CodeHostScriptDetailKind, "rules">, after: string | null, thread?: string): ScriptPageRequest => {
  const args = "(first: 50, after: $after)";
  const field = kind === "checks"
    ? `commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts${args} {
        totalCount nodes { __typename ... on CheckRun { ${GITHUB_CHECK_RUN_FIELDS} } ... on StatusContext { id context state createdAt } }
        ${pagination} } } } } }`
    : kind === "threads"
      ? `reviewThreads${args} { nodes { id isResolved isOutdated path line
          comments(first: 1) { nodes { ${commentFields} } totalCount ${pagination} } } ${pagination} }`
      : `${kind}${args} { nodes { ${commentFields} ${kind === "reviews" ? "state submittedAt" : ""} } ${pagination} }`;
  return {
    query: `query($owner: String!, $repo: String!, $number: Int!, $after: String${thread ? ", $thread: ID!" : ""}) {
      repository(owner: $owner, name: $repo) { pullRequest(number: $number) { headRefOid ${thread ? "" : field} } }
      ${thread ? `node(id: $thread) { ... on PullRequestReviewThread { id comments${args} { nodes { ${commentFields} } ${pagination} } } }` : ""}
    }`,
    variables: { after, ...(thread && { thread }) }
  };
};

function connection(pull: ObjectRow | undefined, kind: Exclude<CodeHostScriptDetailKind, "rules">, thread?: string) {
  if (!pull) return undefined;
  if (thread) {
    const node = record(pull["thread"]);
    return node?.["id"] === thread ? record(node["comments"]) : undefined;
  }
  if (kind !== "checks") return record(pull[kind === "threads" ? "reviewThreads" : kind]);
  const commit = record(first(pull["commits"])?.["commit"]);
  if (!commit || commit["oid"] !== pull["headRefOid"]) return undefined;
  return commit["statusCheckRollup"] === null ? { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } }
    : record(record(commit["statusCheckRollup"])?.["contexts"]);
}

async function collect(kind: Exclude<CodeHostScriptDetailKind, "rules">, seed: ObjectRow | undefined, head: string,
  transport: Transport, guard: () => void, signal: AbortSignal, panel: boolean): Promise<Page> {
  const output: Page = { items: [], partial: false };
  const checks: unknown[] = [];
  let totalChecks: unknown;
  let bytes = 0, requests = panel ? 6 : 100;
  const walk = async (initial: ObjectRow | undefined, thread?: string): Promise<CodeHostScriptFact[]> => {
    const rows: CodeHostScriptFact[] = [];
    const seen = new Set<string>(), cursors = new Set<string>();
    let current = initial;
    let after: string | null = null;
    for (;;) {
      if (!current) {
        if (--requests < 0) { output.partial = true; break; }
        guard();
        const pull = await transport.query(nextPage(kind, after, thread), signal);
        guard();
        if (!pull || pull["headRefOid"] !== head) { output.partial = true; break; }
        current = connection(pull, kind, thread);
      }
      const nodes = current?.["nodes"], info = record(current?.["pageInfo"]);
      if (!Array.isArray(nodes) || nodes.length > 100) { output.partial = true; break; }
      if (kind === "checks") {
        if (after === null) totalChecks = current?.["totalCount"];
        else if (current?.["totalCount"] !== totalChecks) output.partial = true;
        checks.push(...nodes);
      }
      for (const raw of nodes) {
        const parsed = page({ nodes: [raw], pageInfo: { hasNextPage: false } })?.items[0];
        if (!parsed || seen.has(parsed.id)) { output.partial = true; continue; }
        seen.add(parsed.id);
        let fact = parsed;
        if (kind === "threads" && !thread) {
          const comments = record(record(raw)?.["comments"]);
          if (!comments) output.partial = true;
          else {
            const replies = await walk(comments, parsed.id);
            if (comments["totalCount"] !== replies.length) output.partial = true;
            const fields: CodeHostScriptFields[] = [];
            let size = 0;
            for (const reply of replies) {
              size += Buffer.byteLength(JSON.stringify(reply));
              if (size > 128 * 1024) { output.partial = true; break; }
              fields.push(reply as CodeHostScriptFields);
            }
            fact = { ...parsed, comments: fields };
          }
        }
        if (!thread) {
          bytes += Buffer.byteLength(JSON.stringify(fact));
          if (bytes > 4 * 1024 * 1024 || panel && rows.length === 300) { output.partial = true; return rows; }
        }
        rows.push(fact);
      }
      if (info?.["hasNextPage"] === false) break;
      const cursor = info?.["endCursor"];
      if (info?.["hasNextPage"] !== true || typeof cursor !== "string" || !cursor || cursor.length > 2_048 || cursors.has(cursor)) {
        output.partial = true;
        break;
      }
      cursors.add(cursor);
      after = cursor;
      current = undefined;
    }
    return rows;
  };
  output.items = await walk(connection(seed, kind));
  return kind === "checks" ? currentChecks(output, checks, totalChecks) : output;
}

async function collectRules(baseBranch: string, transport: Transport, guard: () => void, signal: AbortSignal): Promise<Page> {
  const items: CodeHostScriptFact[] = [];
  let partial = false;
  for (let index = 1; index <= 100; ++index) {
    guard();
    const rows = await transport.rules(baseBranch, index, signal);
    guard();
    if (!Array.isArray(rows) || rows.length > 100) return { items, partial: true };
    for (const raw of rows) {
      const row = record(raw), type = row?.["type"], ruleset = row?.["ruleset_id"];
      if (typeof type !== "string" || !/^[a-z_]{1,128}$/u.test(type) || !Number.isSafeInteger(ruleset)) { partial = true; continue; }
      const fields: Record<string, string | number | boolean> = { type, ruleset_id: Number(ruleset) };
      const parameters = record(row?.["parameters"]);
      for (const key of ["required_approving_review_count", "dismiss_stale_reviews_on_push", "require_code_owner_review",
        "require_last_push_approval", "required_review_thread_resolution", "strict_required_status_checks_policy"]) {
        const value = parameters?.[key];
        if (typeof value === "boolean" || typeof value === "number" && Number.isSafeInteger(value)) fields[key] = value;
      }
      const checks = parameters?.["required_status_checks"];
      const contexts: CodeHostScriptFields[] = [];
      if (Array.isArray(checks)) {
        if (checks.length > 100) partial = true;
        for (const check of checks.slice(0, 100)) {
          const context = record(check)?.["context"];
          if (typeof context === "string" && context.length <= 256) contexts.push({ context });
          else partial = true;
        }
      }
      items.push({ id: `${String(ruleset)}:${type}`, ...fields, ...(contexts.length && { checks: contexts }) });
    }
    if (rows.length < 100) return { items, partial };
  }
  return { items, partial: true };
}

export function githubScriptObservation(
  raw: unknown, pull: ObjectRow | undefined, generation: number, assertCurrent: () => void, transport: Transport
): CodeHostScriptObservation {
  const details: CodeHostScriptObservation["details"] = {};
  if (pull) {
    for (const [kind, field] of [["threads", "reviewThreads"], ["comments", "comments"], ["reviews", "reviews"]] as const) {
      const rows = page(pull[field]);
      if (rows) details[kind] = rows;
    }
    const contexts = connection(pull, "checks");
    const checks = page(contexts);
    if (checks) details.checks = currentChecks(checks, contexts?.["nodes"], contexts?.["totalCount"]);
    const ref = record(pull["baseRef"]);
    if (ref && ref["name"] === base(raw).baseBranch && record(ref["branchProtectionRule"])) {
      const rule = page({ nodes: [ref["branchProtectionRule"]], pageInfo: { hasNextPage: false } });
      // Classic protection does not enumerate every ruleset applied to the branch.
      if (rule) details.rules = { items: rule.items, partial: true };
    }
  }
  const { baseBranch } = base(raw);
  const head = record(record(raw)?.["head"])?.["sha"];
  const cache = new Map<string, Page | undefined>();
  return { ...base(raw), details, generation, assertCurrent, async loadDetails(kind, signal, panel, assertAccess) {
    const guard = () => { signal.throwIfAborted(); assertAccess?.(); assertCurrent(); };
    guard();
    const key = kind + (panel ? ":panel" : "");
    if (cache.has(key)) return cache.get(key);
    let result: Page | undefined;
    try {
      if (kind === "rules" && baseBranch) {
        result = await collectRules(baseBranch, transport, guard, signal);
      } else if (kind !== "rules" && typeof head === "string" && /^[0-9a-f]{40}$/u.test(head)) {
        result = await collect(kind, pull, head, transport, guard, signal, panel);
      }
    } catch {
      const initial = details[kind];
      if (initial) result = { items: [...initial.items], partial: true };
    }
    guard();
    cache.set(key, result);
    return result;
  } };
}

export function githubPublicScriptObservation(raw: unknown, runs: unknown, statuses: unknown): CodeHostScriptObservation {
  const checks = page(runs, "check_runs"), contexts = page(statuses, "statuses");
  return { ...base(raw), generation: 0, assertCurrent() {}, details: {
    checks: { items: [...checks?.items ?? [], ...contexts?.items ?? []], partial: !checks || !contexts || checks.partial || contexts.partial }
  } };
}
