import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { JokoError } from "@joko/core";
import type { HostedAgentConnectClient } from "./hosted-agent-connect-client.js";
import { sharingBudgetModelKey, usageLocalDay, validateProviderSharingBudget,
  type ProviderGroupUsageRow, type ProviderSharingBudget, type ProviderSharingMemberRecord } from "@joko/store";

export function readBudget(input: contract.ProviderSharingBudgetPolicy): ProviderSharingBudget {
  if (input.basis !== "member-input-output-7d") throw new ConnectError("Unknown member limit basis.", Code.InvalidArgument);
  const policy = { basis: input.basis, enabled: input.enabled, recommendedModel: input.recommendedModel,
    rules: input.rules.map(({ id, modelId, maxPercent }) => ({ id, modelId, maxPercent })) } satisfies ProviderSharingBudget;
  validateProviderSharingBudget(policy);
  return policy;
}

export function checkBudgetModels(policy: ProviderSharingBudget, previous: ProviderSharingBudget | undefined, catalog: readonly string[]): void {
  const retained = new Set(previous?.rules.map(rule => rule.modelId));
  const models = new Set(catalog);
  for (const { modelId } of policy.rules) {
    const key = sharingBudgetModelKey(modelId);
    if (!retained.has(modelId) && (!models.has(modelId) || key !== modelId && models.has(key))) {
      throw new ConnectError("Choose an available model for the limit.", Code.InvalidArgument);
    }
  }
  if (policy.recommendedModel && policy.recommendedModel !== previous?.recommendedModel && !models.has(policy.recommendedModel)) {
    throw new ConnectError("Choose an available recommended model.", Code.InvalidArgument);
  }
}

// Take one snapshot per share. Disabled drafts still have a live preview, but
// the private model breakdown and the draft never enter the guest response.
type ReadUsage = (window: { start: string; end: string }) => readonly ProviderGroupUsageRow[];
function usageWindow(at: number, days: 7 | 30, read: ReadUsage) {
  const date = new Date(at);
  const midnight = (offset: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();
  const window = { start: usageLocalDay(midnight(1 - days)), end: usageLocalDay(at) };
  const totals = new Map<string, Map<string, number>>(), incomplete = new Set<string>();
  let available = true;
  try {
    for (const row of read(window)) {
      const key = sharingBudgetModelKey(row.modelId);
      if (!key || !row.tokensComplete || !Number.isSafeInteger(row.inputTokens) || !Number.isSafeInteger(row.outputTokens)
        || row.inputTokens < 0 || row.outputTokens < 0) { incomplete.add(row.partyId); continue; }
      const models = totals.get(row.partyId) ?? new Map<string, number>();
      models.set(key, (models.get(key) ?? 0) + row.inputTokens + row.outputTokens);
      totals.set(row.partyId, models);
    }
  } catch { available = false; }

  return (member: ProviderSharingMemberRecord) => {
    const models = totals.get(member.id) ?? new Map<string, number>();
    const sum = [...models.values()].reduce((sum, value) => sum + value, 0);
    const valid = available && !incomplete.has(member.id) && Number.isSafeInteger(sum);
    const period = { state: !valid ? "unavailable" : sum ? "recorded" : "empty",
      windowStart: window.start, windowEnd: window.end, nextWindowAtMs: BigInt(midnight(1)) };
    return { valid, models, sum, period };
  };
}

export function tokenLimitSnapshot(at: number, read: ReadUsage) {
  const usage = usageWindow(at, 30, read);
  return (member: ProviderSharingMemberRecord) => {
    const { valid, sum, period } = usage(member);
    return create(contract.ProviderSharingTokenLimitStatusSchema, { ...period,
      ...(valid ? { usedTokens: BigInt(sum) } : {}),
      ...(member.tokenLimit === undefined ? {} : { limitTokens: BigInt(member.tokenLimit) }),
      blocked: member.tokenLimit !== undefined && (!valid || sum >= member.tokenLimit)
    });
  };
}

export function budgetSnapshot(at: number, read: ReadUsage) {
  const usage = usageWindow(at, 7, read);
  return (member: ProviderSharingMemberRecord, allowed: readonly string[]) => {
    const { valid, models, sum, period } = usage(member);
    const policy = member.budget;
    const rules = (policy?.rules ?? []).map(rule => {
      const tokens = models.get(sharingBudgetModelKey(rule.modelId)) ?? 0;
      const wouldBlock = rule.maxPercent < 100 && (!valid || sum > 0 && BigInt(tokens) * 100n >= BigInt(sum) * BigInt(rule.maxPercent));
      return { rule, ...(valid ? { tokens: BigInt(tokens) } : {}), ...(valid && sum > 0 ? { usedPercent: tokens / sum * 100 } : {}),
        wouldBlock, blocked: policy?.enabled === true && wouldBlock };
    });
    const recommended = policy?.recommendedModel;
    const recommendedModel = recommended && allowed.includes(recommended) && (!member.modelIds || member.modelIds.includes(recommended))
      && !rules.some(row => row.wouldBlock && sharingBudgetModelKey(row.rule.modelId) === sharingBudgetModelKey(recommended)) ? recommended : "";
    return create(contract.ProviderSharingMemberBudgetSchema, {
      memberId: member.id, ...(policy ? { policy: { ...policy, rules: [...policy.rules] } } : {}),
      modelUsage: valid ? [...models].map(([modelId, tokens]) => ({ modelId, tokens: BigInt(tokens) })) : [],
      status: { ...period, enabled: policy?.enabled === true, rules, ...(valid ? { totalTokens: BigInt(sum) } : {}), recommendedModel }
    });
  };
}

export function assertMemberBudget(member: ProviderSharingMemberRecord, modelId: string, at: number, read: ReadUsage): void {
  if (member.tokenLimit !== undefined && tokenLimitSnapshot(at, read)(member).blocked) {
    throw new ConnectError("The owner's 30-day token limit has paused this shared account. Check your usage in Account sharing.",
      Code.PermissionDenied, { "x-joko-share-limit": "member-input-output-30d" });
  }
  const key = sharingBudgetModelKey(modelId);
  const rule = member.budget?.enabled && member.budget.rules.find(item => sharingBudgetModelKey(item.modelId) === key);
  if (!rule || rule.maxPercent === 100) return;
  if (budgetSnapshot(at, read)(member, []).status?.rules.find(item => item.rule?.id === rule.id)?.blocked !== false) {
    throw new ConnectError("This model is paused by your shared account limit. Choose another model and check your usage in Account sharing.",
      Code.PermissionDenied, { "x-joko-share-limit": "member-input-output-7d" });
  }
}

// Keep the generated guest API's PermissionDenied contract. Only the original
// Source translates the typed admission failure into a task recovery action.
type ModelCommands = Pick<HostedAgentConnectClient, "open" | "call" | "infer">;
export function sharedModelSource(client: ModelCommands): ModelCommands {
  const denied = (phase: "session_start" | "dispatch") => (error: unknown): never => {
    if (!(error instanceof ConnectError) || error.code !== Code.PermissionDenied) throw error;
    const basis = error.metadata.get("x-joko-share-limit");
    if (basis === "owner-30d") {
      throw new JokoError({ code: "HOSTED_AGENT_OWNER_TOKEN_LIMIT_PAUSED", phase, retryable: false, stateMayHaveChanged: false,
        message: "Your token limit has paused device use of this Provider.",
        recovery: "Check your 30-day usage and owner limit in Account sharing." }, { cause: error });
    }
    if (basis === "member-input-output-30d") {
      throw new JokoError({ code: "HOSTED_AGENT_MEMBER_TOKEN_LIMIT_PAUSED", phase, retryable: false, stateMayHaveChanged: false,
        message: "The owner's 30-day token limit has paused this shared account.",
        recovery: "Check your usage in Account sharing or ask the owner to adjust the limit." }, { cause: error });
    }
    if (basis !== "member-input-output-7d") throw error;
    throw new JokoError({ code: "HOSTED_AGENT_MEMBER_BUDGET_PAUSED", phase, retryable: false, stateMayHaveChanged: false,
      message: "This model is paused by your shared account limit.",
      recovery: "Choose another model and check your usage in Account sharing." }, { cause: error });
  };
  return {
    open: (input, signal) => client.open(input, signal).catch(denied("session_start")),
    call: (runId, callId, command, signal) => client.call(runId, callId, command, signal).catch(denied("dispatch")),
    infer: (request, signal) => client.infer(request, signal).catch(denied("dispatch"))
  };
}
