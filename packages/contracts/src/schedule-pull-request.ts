import { create } from "@bufbuild/protobuf";
import {
  SchedulePullRequestChange,
  SchedulePullRequestTriggerSchema,
  type SchedulePullRequestTrigger
} from "./gen/joko/v1/runtime_pb.js";

export const schedulePullRequestChanges = ["any", "merged", "review", "checks"] as const;
export type SchedulePullRequestCondition = typeof schedulePullRequestChanges[number];
export type SchedulePullRequestSkipReason = "PR_STATUS_ONLY" | "PR_HOOK_STATUS_ONLY" | "PR_FOLLOW_MERGED";
export type ScheduleCheckDiagnosis = "auth" | "dns" | "timeout" | "rate-limit" | "plugin-disabled" | "plugin-removed";

export function schedulePullRequestSkipReason(value: unknown): SchedulePullRequestSkipReason | undefined {
  return value === "PR_STATUS_ONLY" || value === "PR_HOOK_STATUS_ONLY" || value === "PR_FOLLOW_MERGED" ? value : undefined;
}

export function scheduleCheckPluginName(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(value)
    ? value : undefined;
}

export interface SchedulePrecheckContext {
  readonly precheckScript?: string;
  readonly precheckCode?: string;
  readonly precheckFailures?: number;
}

export function scheduleCheckDetails(result: {
  readonly status: unknown;
  readonly decision: unknown;
  readonly stdoutTruncated?: unknown;
  readonly aborted?: unknown;
  readonly checkDiagnosis?: unknown;
  readonly checkPluginName?: unknown;
  readonly precheckScript?: unknown;
  readonly precheckCode?: unknown;
  readonly precheckFailures?: unknown;
}): SchedulePrecheckContext & { readonly checkDiagnosis?: ScheduleCheckDiagnosis; readonly checkPluginName?: string } {
  if (result.decision !== "block" || result.aborted !== false || (result.status !== "failed" && result.status !== "timed_out")) return {};
  const { precheckScript, precheckCode, precheckFailures } = result;
  const context: SchedulePrecheckContext = {
    ...(typeof precheckScript === "string" && /^[\p{L}\p{N}_. -]{1,128}\.(?:js|mjs|cjs|py|sh|ps1|bat|cmd|exe)$/iu.test(precheckScript)
      && [...precheckScript].length <= 128 ? { precheckScript } : {}),
    ...(typeof precheckCode === "string" && /^(?:HTTP [45]\d{2}|exit -?\d{1,10}|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|EACCES|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|SyntaxError|TypeError|ReferenceError)$/u.test(precheckCode)
      ? { precheckCode } : {}),
    ...(typeof precheckFailures === "number" && Number.isInteger(precheckFailures) && precheckFailures > 0 && precheckFailures <= 0xffff_ffff
      ? { precheckFailures } : {})
  };
  const checkDiagnosis = result.checkDiagnosis;
  if (checkDiagnosis === "plugin-disabled" || checkDiagnosis === "plugin-removed") {
    const checkPluginName = scheduleCheckPluginName(result.checkPluginName);
    return checkPluginName ? { ...context, checkDiagnosis, checkPluginName } : context;
  }
  return result.status === "failed" && result.stdoutTruncated === false &&
    (checkDiagnosis === "auth" || checkDiagnosis === "dns" || checkDiagnosis === "timeout" || checkDiagnosis === "rate-limit")
    ? { ...context, checkDiagnosis } : context;
}

export function schedulePrecheckSummary(result: Parameters<typeof scheduleCheckDetails>[0] | undefined,
  streak: (failures: number) => string): string {
  if (!result) return "";
  const { precheckScript, precheckCode, precheckFailures } = scheduleCheckDetails(result);
  return [precheckScript, precheckCode, precheckFailures && precheckFailures > 1 ? streak(precheckFailures) : undefined]
    .filter(Boolean).join(" · ");
}

/** A successful gate ran. A skipped gate can also mean backoff, so require a complete health receipt. */
export function scheduleCheckSucceeded(result: {
  readonly status: unknown;
  readonly decision: unknown;
  readonly exitCode?: unknown;
  readonly stdoutTruncated?: unknown;
  readonly timedOut?: unknown;
  readonly aborted?: unknown;
  readonly checkSucceeded?: unknown;
  readonly checkSource?: unknown;
}): boolean {
  if (result.checkSucceeded !== true || result.timedOut !== false || result.aborted !== false) return false;
  if (result.checkSource === "pr-status") {
    return result.status === "skipped" && result.decision === "skip" && result.exitCode == null && result.stdoutTruncated === false;
  }
  if (result.checkSource !== undefined) return false;
  return (result.status === "passed" && result.decision === "run" && result.exitCode === 0)
    || (result.status === "skipped" && result.decision === "skip" && result.exitCode === 2 && result.stdoutTruncated === false);
}

export interface SchedulePullRequestRule {
  readonly url: string;
  readonly change: SchedulePullRequestCondition;
}

/** For a normalized binding, only GitHub's "any" gate runs on the timer.
 * GitLab gates run on matching MR changes, even when observing every change. */
export function timedPullRequestCheck(schedule: {
  readonly followPullRequest?: SchedulePullRequestRule;
  readonly preRunHook?: { readonly command: string };
} | undefined): SchedulePullRequestRule | undefined {
  const rule = schedule?.followPullRequest;
  if (rule?.change === "any" && rule.url.startsWith("https://github.com/") && schedule?.preRunHook !== undefined) return undefined;
  return rule;
}

const changes = {
  any: SchedulePullRequestChange.ANY,
  merged: SchedulePullRequestChange.MERGED,
  review: SchedulePullRequestChange.REVIEW,
  checks: SchedulePullRequestChange.CHECKS
};

export function schedulePullRequestUrl(input: unknown): string | undefined {
  if (typeof input !== "string" || input.length > 2048) return undefined;
  const raw = input.trim();
  const mr = /^https:\/\/([a-z\d](?:[a-z\d.-]{0,253}[a-z\d])?)\/((?:[a-z\d][a-z\d._-]{0,99}\/)+[a-z\d][a-z\d._-]{0,99})\/-\/merge_requests\/([1-9]\d{0,9})\/?$/iu.exec(raw);
  if (mr) {
    const host = mr[1]!.toLowerCase(), path = mr[2]!, number = mr[3]!;
    if (host === "github.com" || Number(number) > 2_147_483_647 || `${host}/${path}#${number}`.length > 512) return undefined;
    try {
      if (new URL(raw).hostname !== host) return undefined;
    } catch { return undefined; }
    return `https://${host}/${path}/-/merge_requests/${number}`;
  }
  const match = /^https:\/\/github\.com\/([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)\/([a-z\d][a-z\d._-]{0,99})\/pull\/([1-9]\d{0,9})\/?$/iu.exec(raw);
  if (match === null || Number(match[3]) > 2_147_483_647) return undefined;
  return `https://github.com/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}/pull/${match[3]}`;
}

export function normalizeSchedulePullRequestRule(input: unknown): SchedulePullRequestRule | undefined {
  if (typeof input !== "object" || input === null || !("url" in input) || typeof input.url !== "string" || !("change" in input)) {
    return undefined;
  }
  const url = schedulePullRequestUrl(input.url);
  const change = schedulePullRequestChanges.find(value => value === input.change);
  return url === undefined || change === undefined ? undefined : { url, change };
}

export function schedulePullRequestRuleFromProto(input: SchedulePullRequestTrigger): SchedulePullRequestRule | undefined {
  return normalizeSchedulePullRequestRule({
    url: input.url,
    change: schedulePullRequestChanges.find(value => changes[value] === input.change)
  });
}

export function schedulePullRequestRuleToProto(rule: SchedulePullRequestRule | null): SchedulePullRequestTrigger {
  return create(SchedulePullRequestTriggerSchema, rule === null ? {} : { url: rule.url, change: changes[rule.change] });
}
