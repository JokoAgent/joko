import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { UsageSnapshot } from "@joko/core";
import { localProviderOwnerTokens, ownerUsageTokens, ProviderGroupUsageStore, usageLocalDay, type OperationalStore } from "@joko/store";

type Account = { readonly backendId: string; readonly providerId: string };
const scope = "provider-owner-limit.v1";

// Device runs are measured on the Provider computer. This private ledger must
// never participate in a member report or an onward usage sync.
export class ProviderOwnerTokenLimits {
  readonly #devices: ProviderGroupUsageStore;
  constructor(private readonly store: OperationalStore, private readonly ownerId: string) {
    this.#devices = new ProviderGroupUsageStore(store, "provider-owner:" + ownerId);
  }
  begin(turn: string, account: Account, modelId: string, baseline: UsageSnapshot | undefined): void {
    const { backendId, providerId } = account;
    this.#devices.captureNative(turn, [{ group: { backendId, providerId }, memberKey: "owner", nodeId: this.ownerId,
      nodeName: "Provider", partyId: "owner", partyName: "Owner", agentKind: "native", backendId, providerId, modelId }], baseline, false);
  }
  finish(turn: string, observation: UsageSnapshot | undefined, at: number): void {
    this.#devices.finishNative(turn, observation, at);
  }
  #key(account: Account): string {
    return createHash("sha256").update(JSON.stringify([this.ownerId, account.backendId, account.providerId])).digest("hex");
  }
  #policy(account: Account) {
    const row = this.store.findSetting<{ format: number; limit: number | null }>("service", scope, this.#key(account));
    if (!row) return { revision: 0n, limit: null };
    const value = row.value;
    if (value?.format !== 1 || value.limit !== null && (!Number.isSafeInteger(value.limit)
      || value.limit < 1 || BigInt(value.limit) > contract.MAX_PROVIDER_MEMBER_TOKENS)) {
      throw new ConnectError("The Provider limit cannot be read.", Code.Unavailable);
    }
    return { revision: row.revision, limit: value.limit };
  }
  set(account: contract.ProviderSharingOwnerAccount, operationId: string, expected: bigint,
    change: contract.SetProviderShareOwnerTokenLimitRequest["change"]): void {
    if (change.case === "maxTokens" ? change.value < 1n || change.value > contract.MAX_PROVIDER_MEMBER_TOKENS
      : change.case !== "clear" || !change.value) throw new ConnectError("Invalid owner token limit.", Code.InvalidArgument);
    const key = this.#key(account), limit = change.case === "maxTokens" ? Number(change.value) : null;
    this.store.runOperation({ id: operationId, kind: "provider_share_owner_token_limit",
      body: { key, generation: account.backendInstanceGeneration.toString(), expected: expected.toString(), limit } }, () => {
      if (this.#policy(account).revision !== expected) throw new ConnectError("Refresh the Provider limit.", Code.FailedPrecondition);
      // A clear keeps its revision, so an old form cannot recreate the policy.
      return this.store.setSetting("service", scope, key, { format: 1, limit }).revision.toString();
    });
  }
  status(account: contract.ProviderSharingOwnerAccount, at: number) {
    const { revision, limit } = this.#policy(account);
    return create(contract.ProviderSharingOwnerTokenLimitSchema, { account, revision, ...this.#usage(account, limit, at) });
  }
  assertAllowed(account: Account, at = Date.now()): void {
    const { limit } = this.#policy(account);
    if (limit !== null && this.#usage(account, limit, at).blocked) {
      throw new ConnectError("The owner's token limit has paused device use of this Provider.",
        Code.PermissionDenied, { "x-joko-share-limit": "owner-30d" });
    }
  }
  #usage(account: Account, limit: number | null, at: number) {
    // The owner's rolling cutoff is 30 elapsed days ago, inclusive of
    // its local calendar day. Member input/output limits have a different basis.
    const start = usageLocalDay(at - 30 * 86_400_000), end = usageLocalDay(at), date = new Date(at);
    const period = { windowStart: start, windowEnd: end,
      nextWindowAtMs: BigInt(new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime()),
      ...(limit === null ? {} : { limitTokens: BigInt(limit) }) };
    try {
      const group = { backendId: account.backendId, providerId: account.providerId };
      let total = localProviderOwnerTokens(this.store, { ...group, ownerId: this.ownerId }, start, end);
      for (const row of this.#devices.rows({ group, partyId: "owner", memberWindow: { start, end } })) {
        if (!row.tokensComplete) throw new Error("Incomplete device usage.");
        total += ownerUsageTokens(row);
      }
      if (!Number.isSafeInteger(total)) throw new Error("Invalid owner usage.");
      return { ...period, state: total ? "recorded" : "empty", usedTokens: BigInt(total), blocked: limit !== null && total >= limit };
    } catch {
      return { ...period, state: "unavailable", blocked: limit !== null };
    }
  }
}
