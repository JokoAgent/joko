import type { CodeHostScriptFact, CodeHostScriptObservation } from "./types.js";
import { boundedCodeHostHeadBranch } from "./validation.js";

type ObjectRow = Readonly<Record<string, unknown>>;
type Page = { items: CodeHostScriptFact[]; partial: boolean };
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
        if (fieldValue.length > maximum) fields["truncated"] = true;
        fields[field] = fieldValue.slice(0, maximum);
      } else if (typeof fieldValue === "boolean" || typeof fieldValue === "number" && Number.isSafeInteger(fieldValue)) {
        fields[field] = fieldValue;
      }
    }
    items.push({ id: String(id), ...fields });
  }
  return { items, partial: partial || nodes.length !== items.length };
}

function base(raw: unknown) {
  const baseBranch = boundedCodeHostHeadBranch(record(record(raw)?.["base"])?.["ref"]);
  return baseBranch ? { baseBranch } : {};
}

export function githubScriptObservation(
  raw: unknown, pull: ObjectRow | undefined, generation: number, assertCurrent: () => void
): CodeHostScriptObservation {
  const details: CodeHostScriptObservation["details"] = {};
  if (pull) {
    for (const [kind, field] of [["threads", "reviewThreads"], ["comments", "comments"], ["reviews", "reviews"]] as const) {
      const rows = page(pull[field]);
      if (rows) details[kind] = rows;
    }
    const commit = record(first(pull["commits"])?.["commit"]);
    if (commit && commit["oid"] === pull["headRefOid"]) {
      const rollup = commit["statusCheckRollup"];
      const checks = rollup === null ? { items: [], partial: false } : page(record(rollup)?.["contexts"]);
      if (checks) details.checks = checks;
    }
    const ref = record(pull["baseRef"]);
    if (ref && ref["name"] === base(raw).baseBranch && record(ref["branchProtectionRule"])) {
      const rule = page({ nodes: [ref["branchProtectionRule"]], pageInfo: { hasNextPage: false } });
      // Classic protection does not enumerate every ruleset applied to the branch.
      if (rule) details.rules = { items: rule.items, partial: true };
    }
  }
  return { ...base(raw), details, generation, assertCurrent };
}

export function githubPublicScriptObservation(raw: unknown, runs: unknown, statuses: unknown): CodeHostScriptObservation {
  const checks = page(runs, "check_runs"), contexts = page(statuses, "statuses");
  return { ...base(raw), generation: 0, assertCurrent() {}, details: {
    checks: { items: [...checks?.items ?? [], ...contexts?.items ?? []], partial: !checks || !contexts || checks.partial || contexts.partial }
  } };
}
