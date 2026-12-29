import { timestampMs } from "@bufbuild/protobuf/wkt";
import { isProviderSharingBackendId, projectProviderSharingInsights, type MenubarFact, type MenubarWindowInput,
  type ProviderAccountUsageSnapshot, type ProviderAccountUsageWindow, type ProviderSharingApi, type ProviderSharingReceived } from "@joko/contracts";
import type { ProviderRuntimeView } from "./model.js";
import { menuProviderKey } from "./desktop-menu-bar-routes.js";

type QuotaApi = Pick<ProviderSharingApi, "list" | "insights">;
type Member = { readonly windows: MenubarWindowInput[]; readonly observed: number; readonly plan?: string };
export type SharedMenuQuotas = ReadonlyMap<string, readonly Member[]>;

function member(usage: ProviderAccountUsageSnapshot): Member | undefined {
  if (usage.providerId !== "shared-provider" || !usage.observedAt) return;
  const windows: MenubarWindowInput[] = [];
  const add = (input: ProviderAccountUsageWindow | undefined, kind: "session" | "week", label?: string) => {
    if (!input) return;
    windows.push({ kind: label ? "custom" : kind, label, windowMinutes: input.windowMinutes ?? 0,
      usedPercent: input.usedPercent, resetsAtMs: input.resetAt ? timestampMs(input.resetAt) : null });
  };
  if (usage.buckets.length) {
    // The top-level pair can mirror two of these buckets. Never charge them again.
    for (const bucket of usage.buckets) {
      add(bucket.primaryWindow, "session", bucket.displayName);
      add(bucket.secondaryWindow, "week", bucket.displayName);
    }
  } else {
    add(usage.primaryWindow, (usage.primaryWindow?.windowMinutes ?? 0) >= 1440 ? "week" : "session");
    add(usage.secondaryWindow, "week");
  }
  return windows.length ? { windows, observed: timestampMs(usage.observedAt), plan: usage.planType } : undefined;
}

function sameGrant(a: ProviderSharingReceived, b: ProviderSharingReceived): boolean {
  return a.joinId === b.joinId && a.shareId === b.shareId && a.memberId === b.memberId && a.hostServerId === b.hostServerId
    && a.nativeBackendId === b.nativeBackendId && a.generation === b.generation && a.accessRevision === b.accessRevision;
}

/** Read the owner's opt-in aggregate only. A transient failure must never retain a revoked quota. */
export async function readSharedMenuQuotas(owner: { providerSharingApi?: () => QuotaApi }, providers: readonly ProviderRuntimeView[],
  signal: AbortSignal, check: () => void): Promise<SharedMenuQuotas> {
  const routes = new Set(providers.filter(provider => provider.routingEnabled !== false && isProviderSharingBackendId(provider.backendId)
    && ["notRequired", "authenticated"].includes(provider.authenticationState)).map(provider => menuProviderKey(provider.backendId, provider.id)));
  const result = new Map<string, Member[]>();
  if (!routes.size || !owner.providerSharingApi) return result;
  try {
    check();
    const api = owner.providerSharingApi();
    const directory = async () => {
      const { received } = await api.list(signal);
      check();
      const grants = new Map<string, ProviderSharingReceived | undefined>();
      for (const row of received) {
        const key = menuProviderKey(row.backendId, row.providerId);
        if (!routes.has(key)) continue;
        grants.set(key, !grants.has(key) && row.state === "active" && row.joinId && row.shareId && row.memberId && row.generation > 0n
          && row.visibility?.quota ? row : undefined);
      }
      return grants;
    };
    const grants = await directory();
    for (const [key, grant] of grants) {
      if (!grant) continue;
      try {
        check();
        const { insights } = await api.insights(grant.joinId, false, signal);
        check();
        const approved = insights && projectProviderSharingInsights(insights);
        if (!approved?.visibility?.quota || approved.quotaStatus !== "ready" || approved.quotaPartial) continue;
        const accounts = approved.accounts.map(row => row.usage && member(row.usage));
        if (accounts.length && accounts.every(row => row !== undefined)) result.set(key, accounts);
      } catch { check(); }
    }
    if (result.size) {
      const live = await directory();
      for (const key of result.keys()) {
        const original = grants.get(key), current = live.get(key);
        if (!original || !current || !sameGrant(original, current)) result.delete(key);
      }
    }
  } catch { check(); result.clear(); }
  return result;
}

// Account observations are anonymous. Plan tiers determine relative shares only,
// never a token or currency estimate, and never an account identity.
function planWeight(adapter: string, value: string | undefined): number | undefined {
  const plan = value?.toLowerCase().replaceAll("×", "x") ?? "";
  if (adapter === "claude-agent-sdk-stdio") {
    if (/\b20x\b|max[_\s-]*20|\bultra\b/u.test(plan)) return 10;
    if (/\b5x\b|max[_\s-]*5|\bmax\b|\bpremium\b/u.test(plan)) return 5;
    if (/\b(team|enterprise)\b/u.test(plan)) return 2;
    if (/\bpro\b/u.test(plan)) return 1;
  } else if (adapter === "codex") {
    if (/\bpro[\s_-]*max\b/u.test(plan)) return 50;
    if (/\bpro[\s_-]*lite\b/u.test(plan)) return 10;
    if (/\bpro\b/u.test(plan)) return 20;
    if (/\b(team|enterprise|business|edu)\b/u.test(plan)) return 2;
    if (/\bplus\b/u.test(plan)) return 1;
  }
  return undefined;
}

export function sharedMenuQuotaAt(accounts: readonly Member[], adapter: string, now: number, locale: string) {
  const members = accounts.map(account => ({ weight: planWeight(adapter, account.plan),
    windows: account.windows.filter(row => row.resetsAtMs === null || row.resetsAtMs > now) }));
  if (!members.length || members.some(row => !row.windows.length)) return;
  const known = members.flatMap(row => row.weight ?? []).sort((a, b) => a - b);
  const middle = Math.floor(known.length / 2);
  const fallback = !known.length ? 1 : known.length % 2 ? known[middle]! : (known[middle - 1]! + known[middle]!) / 2;
  const total = members.reduce((sum, row) => sum + (row.weight ?? fallback), 0);
  const memberLevel = ({ windows, weight }: typeof members[number], cutoff: number) => {
    let cycle = 100, short = 100, hasCycle = false;
    for (const window of windows) {
      const left = window.resetsAtMs !== null && window.resetsAtMs <= cutoff ? 100 : 100 - window.usedPercent;
      if (window.kind === "session" || (window.kind === "custom" && window.windowMinutes > 0 && window.windowMinutes <= 360)) {
        short = Math.min(short, left);
      } else {
        hasCycle = true;
        cycle = Math.min(cycle, left);
      }
    }
    if (!hasCycle) cycle = short;
    return { amount: (weight ?? fallback) * cycle, runnable: short > 0 && cycle > 0 };
  };
  const levels = members.map(row => memberLevel(row, now));
  let amount = levels.reduce((sum, level) => sum + level.amount, 0), runnable = levels.some(level => level.runnable);
  const initial = runnable ? amount / total : 0, zh = locale === "zh-CN";
  let recovery: MenubarFact | undefined;
  if (initial <= 50) {
    const resets = members.flatMap(({ windows }, index) => windows.flatMap(window =>
      window.resetsAtMs === null ? [] : [{ at: window.resetsAtMs, index }])).sort((a, b) => a.at - b.at);
    // Project each recovery cluster against the same starting pool. A reset
    // can release a short block on all members, even with no cycle refill.
    for (let cursor = 0; cursor < resets.length;) {
      const at = resets[cursor]!.at, cutoff = at + 30 * 60_000;
      const changed = new Set<number>();
      while (cursor < resets.length && resets[cursor]!.at <= cutoff) changed.add(resets[cursor++]!.index);
      for (const index of changed) {
        const next = memberLevel(members[index]!, cutoff);
        amount += next.amount - levels[index]!.amount;
        runnable ||= next.runnable;
        levels[index] = next;
      }
      const gain = Math.round((runnable ? amount / total : 0) - initial);
      if (gain < 1) continue;
      const minutes = Math.ceil((at - now) / 60_000);
      if (gain >= 5) recovery = { label: zh ? "下一次恢复" : "Next recovery", value: `+${gain}%`,
        sub: minutes < 60 ? `${minutes}${zh ? " 分钟" : "m"}` : `${Math.floor(minutes / 60)}${zh ? " 小时" : "h"} ${minutes % 60}${zh ? " 分钟" : "m"}` };
      break;
    }
  }
  const windows: MenubarWindowInput[] = members.length === 1 ? members[0]!.windows : [{
    kind: "custom", label: zh ? "共享额度" : "Shared quota", windowMinutes: 0,
    usedPercent: 100 - initial, resetsAtMs: null
  }];
  return { windows, recovery, observed: Math.min(...accounts.map(account => account.observed)), single: members.length === 1 };
}
