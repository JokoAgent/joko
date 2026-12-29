import { create } from "@bufbuild/protobuf";
import { TaskModelGroupQuotaSchema, type TaskModelGroupQuota } from "./gen/joko/v1/provider_group_pb.js";
import { capacityDollars, capacityTokens } from "./subscription-capacity.js";

/** Only measurements for this exact window. Never a dispatch or pricing rule. */
export interface QuotaCapacity {
  readonly fullUsd?: number;
  readonly fullTokens?: number;
  readonly fullWeightedTokens?: number;
}
export interface SubscriptionQuotaWindow {
  readonly usedPercent: number;
  readonly windowMinutes?: number;
  readonly resetAt?: number;
  readonly measured?: QuotaCapacity;
}
export interface SubscriptionQuotaAccount {
  /** Private, stable equality proof from a single authenticated directory. */
  readonly identity: string;
  readonly family: string;
  readonly scope?: string;
  readonly plan?: string;
  readonly observedAt: number;
  readonly windows: readonly SubscriptionQuotaWindow[];
}

const minute = 60_000;
const positive = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0;
const percent = (n: number) => Math.round(Math.max(0, Math.min(100, n)));
function median(input: (number | undefined)[]) {
  const values = input.filter(positive).sort((a, b) => a - b);
  return values.length ? (values[Math.floor(values.length / 2)]! + values[Math.floor((values.length - 1) / 2)]!) / 2 : undefined;
}

/** Relative priors affect percentages only. They are never presented as observed USD. */
export function subscriptionPlanWeight(family: string, value?: string): number | undefined {
  const plan = value?.toLowerCase().replaceAll("×", "x") ?? "";
  if (family === "claude-agent-sdk-stdio" || family === "anthropic" || family === "claude") {
    if (/\b20x\b|max[_\s-]*20|\bultra\b/u.test(plan)) return 2000;
    if (/\b5x\b|max[_\s-]*5|\bmax\b|\bpremium\b/u.test(plan)) return 1000;
    if (/\b(team|enterprise)\b/u.test(plan)) return 400;
    if (/\bpro\b/u.test(plan)) return 200;
  } else if (family === "codex" || family === "openai") {
    if (/\bpro[\s_-]*max\b/u.test(plan)) return 1650;
    if (/\bpro[\s_-]*lite\b/u.test(plan)) return 330;
    if (/\bpro\b/u.test(plan)) return 660;
    if (/\b(team|enterprise|business|edu)\b/u.test(plan)) return 66;
    if (/\bplus\b/u.test(plan)) return 33;
  } else if (family === "plugin" || family.startsWith("plugin:") || family === "google" || family === "gemini") {
    if (/\bultra\b/u.test(plan)) return 6000;
    if (/\bpro\b/u.test(plan)) return 600;
  } else if (family === "zhipu") {
    if (/\bmax\b/u.test(plan)) return 1200;
    if (/\bpro\b/u.test(plan)) return 300;
    if (/\blite\b/u.test(plan)) return 60;
  } else if (family === "grok" || family === "xai") {
    if (/\bheavy\b/u.test(plan)) return 600;
    if (/\b(supergrok|pro|premium)\b/u.test(plan)) return 120;
  } else {
    if (/\b(ultra|heavy|max)\b/u.test(plan)) return 240;
    if (/\bpro\b/u.test(plan)) return 120;
    if (/\b(plus|lite|basic|starter)\b/u.test(plan)) return 60;
  }
  return undefined;
}

function prepare(input: SubscriptionQuotaAccount, now: number) {
  if (!input.identity || !positive(input.observedAt) || input.observedAt > now + minute || input.observedAt + 10 * minute <= now) return;
  const windows = input.windows.filter(window => window.resetAt === undefined || window.resetAt > now);
  if (!windows.length || windows.some(window => !Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100
    || window.resetAt !== undefined && (!Number.isSafeInteger(window.resetAt) || window.resetAt > 8.64e15))) return;
  const cycle = windows.filter(window => !positive(window.windowMinutes) || window.windowMinutes > 360);
  if (!cycle.length) cycle.push(...windows);
  const primary = cycle.reduce((a, b) => b.usedPercent > a.usedPercent ? b : a);
  const measurement = positive(primary.windowMinutes) ? primary.measured : undefined;
  const cohort = JSON.stringify([input.family, input.scope, primary.windowMinutes]);
  return { windows, cycle, measurement, cohort, prior: subscriptionPlanWeight(input.family, input.plan),
    expires: input.observedAt + 10 * minute };
}

type Row = NonNullable<ReturnType<typeof prepare>>;
function weightRows(rows: Row[]) {
  // A token-only account is comparable in relative units, never as a cash value.
  const direct = rows.map(row => {
    const { fullUsd, fullWeightedTokens } = row.measurement ?? {};
    if (positive(fullUsd)) return fullUsd;
    if (!positive(fullWeightedTokens)) return;
    const rates = rows.map(peer => {
      const basis = peer.measurement;
      if (row.cohort === peer.cohort && positive(basis?.fullUsd) && positive(basis?.fullWeightedTokens)) {
        return basis.fullUsd / basis.fullWeightedTokens;
      }
    });
    return Math.max(.5, fullWeightedTokens * (median(rates) ?? 3 / 1e6));
  });
  const estimates = rows.map((row, i) => {
    if (direct[i]) return { weight: direct[i], amounts: row.measurement };
    if (!row.prior) return;
    const peers = rows.flatMap((peer, j) => peer.cohort === row.cohort && peer.prior && direct[j]
      ? [{ weight: direct[j]!, ratio: row.prior! / peer.prior, amounts: peer.measurement }] : []);
    if (!peers.length) return;
    const sameTier = peers.filter(peer => peer.ratio === 1), pool = sameTier.length ? sameTier : peers;
    const estimate = (metric: "fullUsd" | "fullTokens") => median(pool.map(({ ratio, amounts }) =>
      positive(amounts?.[metric]) ? amounts![metric]! * ratio : undefined));
    const tokens = estimate("fullTokens");
    return { weight: median(pool.map(peer => peer.weight * peer.ratio)),
      amounts: { fullUsd: estimate("fullUsd"), fullTokens: tokens && Math.round(tokens) } };
  });
  const weights = rows.map((row, i) => estimates[i]?.weight ?? row.prior);
  const central = median(weights) ?? 1;
  const values = rows.map((row, i) => weights[i] ?? median(rows.map((other, j) => row.cohort === other.cohort ? weights[j] : undefined)) ?? central);
  const sum = values.reduce((total, value) => total + value, 0);
  return { measured: direct.filter(positive).length, calibrated: estimates.filter(Boolean).length,
    amounts: estimates.map(entry => entry?.amounts), shares: values.map(value => value / sum) };
}

const remaining = (window: SubscriptionQuotaWindow, until: number) => window.resetAt !== undefined && window.resetAt <= until
  ? 100 : 100 - window.usedPercent;
function knownSum(values: (number | undefined)[]) {
  if (!values.every((value): value is number => value !== undefined && Number.isFinite(value) && value >= 0)) return;
  const sum = values.reduce((total, value) => total + value, 0);
  return Number.isFinite(sum) ? sum : undefined;
}

/** Cycle quota is usable across members while any account can run. When every
 * account is blocked, report the locked cycle separately from usable quota. */
export function subscriptionQuotaPool(groupId: string, inputs: readonly SubscriptionQuotaAccount[], now: number): TaskModelGroupQuota | undefined {
  const distinct = new Map<string, Row>();
  for (const input of inputs) {
    const row = prepare(input, now);
    if (!row) continue;
    const key = JSON.stringify([input.identity, input.scope]);
    const old = distinct.get(key);
    if (!old || !old.measurement && row.measurement) distinct.set(key, row);
  }
  const rows = [...distinct.values()];
  if (!rows.length) return;
  const { measured, calibrated, amounts, shares } = weightRows(rows);
  if (!shares.every(positive)) return;
  const levels = (until: number) => {
    const left = rows.map(row => Math.min(...row.cycle.map(window => remaining(window, until))));
    const cycle = percent(left.reduce((total, value, i) => total + value * shares[i]!, 0));
    const blocked = cycle > 0 && !rows.some(row => row.windows.every(window => remaining(window, until) > 0));
    const quantity = (metric: "fullUsd" | "fullTokens", usable: boolean) => knownSum(rows.map((row, i) => {
      const full = amounts[i]?.[metric];
      if (!positive(full)) return;
      let amount = full * left[i]! / 100;
      if (usable && (blocked || rows.length === 1)) {
        if (row.windows.some(window => remaining(window, until) === 0)) return 0;
        for (const short of row.windows.filter(window => !row.cycle.includes(window))) {
          if (!positive(short.measured?.[metric])) return;
          amount = Math.min(amount, short.measured![metric]! * remaining(short, until) / 100);
        }
      }
      return metric === "fullTokens" ? Math.round(amount) : amount;
    }));
    return { cycle, blocked, available: blocked ? 0 : cycle,
      usableUsd: quantity("fullUsd", true), usableTokens: quantity("fullTokens", true),
      remainingUsd: quantity("fullUsd", false), remainingTokens: quantity("fullTokens", false) };
  };
  const current = levels(now);
  const resets = rows.flatMap(row => row.windows.flatMap(window => window.resetAt ?? [])).sort((a, b) => a - b);
  const recovery = [];
  let previous = current;
  for (let i = 0; i < resets.length;) {
    const atMs = resets[i]!, until = atMs + 30 * minute;
    do { i++; } while (i < resets.length && resets[i]! <= until);
    const after = levels(until), gain = after.available - previous.available;
    if (gain > 0) recovery.push({ atMs, deltaPercent: gain, projectedPercent: after.available,
      deltaTokens: difference(after.usableTokens, previous.usableTokens), deltaUsd: difference(after.usableUsd, previous.usableUsd) });
    previous = after;
  }
  return create(TaskModelGroupQuotaSchema, { groupId, accountCount: rows.length, measuredCount: measured, calibratedCount: calibrated, shortBlocked: current.blocked,
    availablePercent: current.available, cyclePercent: current.cycle,
    fullUsd: knownSum(amounts.map(row => row?.fullUsd)), remainingUsd: current.remainingUsd,
    fullTokens: knownSum(amounts.map(row => row?.fullTokens)), remainingTokens: current.remainingTokens,
    usableTokens: current.usableTokens, recovery,
    validUntilMs: Math.min(resets[0] ?? Infinity, ...rows.map(row => row.expires)) });
}

function difference(next?: number, previous?: number) {
  return next === undefined || previous === undefined ? undefined : Math.max(0, next - previous);
}

/** Show only a matching live owner result. The picker never needs an account name. */
export function subscriptionQuotaText(quota: TaskModelGroupQuota | undefined, locale: string, now: number) {
  if (!quota || !Number.isSafeInteger(quota.accountCount) || quota.accountCount < 2
    || !Number.isSafeInteger(quota.measuredCount) || quota.measuredCount < 0
    || !Number.isSafeInteger(quota.validUntilMs) || quota.validUntilMs <= now || quota.validUntilMs > now + 11 * minute
    || (quota.shortBlocked ? quota.availablePercent !== 0 || quota.cyclePercent <= 0 : quota.availablePercent !== quota.cyclePercent)
    || !Number.isSafeInteger(quota.calibratedCount) || quota.measuredCount > quota.calibratedCount || quota.calibratedCount > quota.accountCount
    || !Number.isFinite(quota.availablePercent) || !Number.isFinite(quota.cyclePercent)
    || quota.availablePercent < 0 || quota.availablePercent > quota.cyclePercent || quota.cyclePercent > 100) return;
  const zh = locale.startsWith("zh");
  const parts = [zh ? `${quota.accountCount} 个账户 · 可用 ${quota.availablePercent}%` : `${quota.accountCount} accounts · ${quota.availablePercent}% available`];
  if (quota.shortBlocked) parts.push(zh ? `短时受限，周期剩余 ${quota.cyclePercent}%` : `Short limit reached, ${quota.cyclePercent}% left this cycle`);
  if (quota.measuredCount < quota.accountCount) parts.push(zh ? `实测 ${quota.measuredCount}/${quota.accountCount}` : `${quota.measuredCount}/${quota.accountCount} measured`);
  const complete = quota.measuredCount > 0 && quota.calibratedCount === quota.accountCount;
  if (complete && positive(quota.fullUsd) && quota.remainingUsd !== undefined
    && Number.isFinite(quota.remainingUsd) && quota.remainingUsd >= 0 && quota.remainingUsd <= quota.fullUsd) {
    const amount = capacityDollars(quota.remainingUsd, locale);
    parts.push(zh ? "周期剩余 " + amount : amount + " left this cycle");
  }
  if (complete && positive(quota.fullTokens) && quota.usableTokens !== undefined && Number.isFinite(quota.usableTokens)
    && quota.usableTokens >= 0 && quota.usableTokens <= quota.fullTokens && (!quota.shortBlocked || quota.usableTokens === 0))
    parts.push("~" + capacityTokens(quota.usableTokens) + " tokens");
  const next = quota.recovery[0];
  if (next && Number.isSafeInteger(next.atMs) && next.atMs > now && next.atMs <= 8.64e15
    && positive(next.deltaPercent) && next.deltaPercent <= 100 - quota.availablePercent) {
    const time = new Date(next.atMs).toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    parts.push(zh ? `预计 ${time} 恢复 ${next.deltaPercent}%` : `+${next.deltaPercent}% expected ${time}`);
  }
  return parts.join(" · ");
}

export function currentSubscriptionQuotas(quotas: readonly TaskModelGroupQuota[], locale: string, now: number) {
  const values = new Map<string, string>();
  let expires = Infinity;
  const seen = new Set<string>();
  for (const quota of quotas) {
    if (!quota.groupId || seen.has(quota.groupId)) {
      values.delete(quota.groupId);
      continue;
    }
    seen.add(quota.groupId);
    const text = subscriptionQuotaText(quota, locale, now);
    if (!text) continue;
    values.set(quota.groupId, text);
    expires = Math.min(expires, quota.validUntilMs);
  }
  return { values, expires };
}
