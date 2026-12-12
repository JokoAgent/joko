import { create } from "@bufbuild/protobuf";
import {
  SchedulePullRequestChange,
  SchedulePullRequestTriggerSchema,
  type SchedulePullRequestTrigger
} from "./gen/joko/v1/runtime_pb.js";

export const schedulePullRequestChanges = ["any", "merged", "review", "checks"] as const;
export type SchedulePullRequestCondition = typeof schedulePullRequestChanges[number];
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
