import { z } from "zod";
import { selectProviderGroupMember, type ProviderGroupCandidate } from "./provider-group-scheduler.js";
import { quotaUrgency } from "./provider-group-quota.js";
import type { EngineQuota } from "./extension-engine-account-worker.js";

export const accountStrategy = z.enum(["expiring", "order", "rotate", "drain", "weighted", "cheapest", "headroom"]);
export type AccountStrategy = z.infer<typeof accountStrategy>;
export const separateProviderId = z.string().regex(/^plugin-acp-[a-f0-9]{32}-[a-f0-9]{8}$/u);
export const savedEngineProvider = z.strictObject({ id: separateProviderId, strategy: accountStrategy });
export type SavedEngineProvider = z.infer<typeof savedEngineProvider>;
export interface EnginePoolLayout { readonly strategy: AccountStrategy; readonly providers: readonly SavedEngineProvider[] }
type Member = ProviderGroupCandidate & { readonly headroom?: number };

export function eligibleEngineAccount(member: Member): boolean {
  return member.available && !member.paused && member.running < member.capacity;
}

const BRAND_GROUP_TOKENS = new Set([
  "claude", "gpt", "codex", "gemini", "deepseek", "qwen", "glm", "kimi", "minimax", "llama", "mimo", "step", "grok"
]);
const BRAND_GROUP_FILLER_TOKENS = new Set([
  "model", "models", "week", "weekly", "7d", "5h", "session", "quota", "limit", "and", "or"
]);
const CLAUDE_FAMILIES = ["fable", "mythos", "opus", "sonnet", "haiku"] as const;

function claudeModelFamily(value: string | undefined): string | undefined {
  const normalized = (value ?? "").trim().toLowerCase().replace(/\[[^\]]*\]$/u, "");
  return CLAUDE_FAMILIES.find(family => normalized.includes(family));
}

function brandGroupTokensOf(label: string): string[] | null {
  const prefix = label.split(/\s*[·•|:]\s*/u)[0] ?? label;
  const tokens = prefix
    .toLowerCase()
    .split(/[\s&/,+()-]+/u)
    .filter(token => token.length > 0 && !BRAND_GROUP_FILLER_TOKENS.has(token));
  if (tokens.length === 0) return null;
  return tokens.every(token => BRAND_GROUP_TOKENS.has(token)) ? tokens : null;
}

export function labelHasModelScope(label: string | undefined): boolean {
  const trimmed = label?.trim();
  if (!trimmed) return false;
  return claudeModelFamily(trimmed) !== undefined || brandGroupTokensOf(trimmed) !== null;
}

export function scopedLabelAppliesToModel(
  label: string | undefined,
  model: { readonly id: string; readonly displayName?: string }
): boolean {
  const trimmed = label?.trim();
  if (!trimmed) return false;
  const modelFamily = claudeModelFamily(model.id) ?? claudeModelFamily(model.displayName);
  const labelFamily = claudeModelFamily(trimmed);
  if (labelFamily !== undefined) return modelFamily === labelFamily;
  const brandTokens = brandGroupTokensOf(trimmed);
  if (brandTokens !== null) {
    const haystack = `${model.id} ${model.displayName ?? ""}`.toLowerCase();
    return brandTokens.some(token => (token === "claude" && modelFamily !== undefined) || haystack.includes(token));
  }
  const needle = trimmed.toLowerCase().replace(/[-_\s]+/gu, " ");
  const normalize = (value: string) => value.toLowerCase().replace(/[-_\s]+/gu, " ");
  return Boolean(
    (model.displayName && normalize(model.displayName).includes(needle))
    || normalize(model.id).includes(needle)
  );
}

export function engineWindowApplies(row: { readonly label: string; readonly models?: readonly string[] }, model?: string, displayName?: string) {
  if (row.models !== undefined) return row.models.length > 0 && (model === undefined || row.models.includes(model));
  return model === undefined || !labelHasModelScope(row.label) || scopedLabelAppliesToModel(row.label, { id: model, displayName });
}

export function engineAccountQuota(
  quota: EngineQuota | undefined,
  model: string | undefined,
  now: number,
  running: number,
  modelDisplayName?: string
) {
  const live = (quota?.windows ?? []).filter(row => {
    if (row.resetsAt !== undefined && row.resetsAt <= now) return false;
    return engineWindowApplies(row, model, modelDisplayName);
  });
  const timed = live.filter(row => row.windowMinutes !== undefined);
  const long = timed.filter(row => row.windowMinutes! > 300), paced = long.length ? long : timed;
  const urgency = paced.map(row => quotaUrgency({ usedPercent: 100 - row.remainingPercent, resetAt: row.resetsAt, windowMs: row.windowMinutes! * 60_000 }, now));
  return { limited: live.some(row => row.remainingPercent === 0),
    minWindowLeft: live.length ? Math.min(...live.map(row => row.remainingPercent)) : undefined,
    headroom: paced.length ? Math.min(...paced.map(row => row.remainingPercent)) : undefined,
    urgency: urgency.length && urgency.every(value => value !== undefined) ? Math.min(...urgency) : undefined,
    fiveHourTight: timed.some(row => row.windowMinutes! <= 300 && (row.resetsAt === undefined || row.resetsAt - now > 60 * 60_000)
      && row.remainingPercent / (running + 1) <= 15) };
}

export function providerStrategy(layout: EnginePoolLayout, backendId: string, providerId: string): AccountStrategy {
  if (providerId === backendId) return layout.strategy;
  const provider = layout.providers.find(item => item.id === providerId);
  if (!provider || !provider.id.startsWith(`${backendId}-`)) throw new Error("The engine account provider is unavailable.");
  return provider.strategy;
}

/** Per-provider selection history is used only for fresh assignments. Restores
 * follow their persisted account even after that account was moved or merged. */
export class EngineAccountRouting {
  private readonly last = new Map<string, string>();
  private readonly scores = new Map<string, Map<string, number>>();

  pick(providerId: string, strategy: AccountStrategy, members: readonly Member[], now: number): string | undefined {
    const candidates = members.filter(eligibleEngineAccount);
    if (!candidates.length) return undefined;
    let winner: string;
    const last = this.last.get(providerId);
    if (strategy === "expiring") {
      winner = selectProviderGroupMember(members, "least_busy", { now, ...(last === undefined ? {} : { lastPicked: last }) })!;
    } else if (strategy === "weighted") {
      const weightScores = new Map(this.scores.get(providerId));
      winner = selectProviderGroupMember(candidates, "weighted", { now, weightScores })!;
      this.scores.set(providerId, weightScores);
    } else if (strategy === "rotate" || strategy === "drain") {
      const lastIndex = members.findIndex(row => row.id === last);
      const next = candidates.find(row => members.indexOf(row) > lastIndex) ?? candidates[0]!;
      winner = strategy === "drain" ? (candidates.find(row => row.id === last) ?? next).id : next.id;
    } else if (strategy === "headroom") {
      winner = candidates.reduce((best, row) => (row.headroom ?? -1) > (best.headroom ?? -1) ? row : best).id;
    } else {
      // Accounts in this engine run the same provider model and have the same price.
      winner = candidates[0]!.id;
    }
    this.last.set(providerId, winner);
    return winner;
  }
}
