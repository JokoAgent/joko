import { createHash } from "node:crypto";
import type { AdapterEventMetadata, EventPayload, UsageSnapshot } from "@joko/core";

const counts = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"] as const;

/** Pi reports each assistant response, Codex the last closed request alongside
 * thread totals. Neither per-request receipt includes the session baseline. */
export class HostedTurnUsage {
  #tokens = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
  #cost = 0;
  #complete = true;
  #observed = false;
  #thread?: UsageSnapshot;
  #unconfirmedThread = false;
  constructor(readonly id: string) {}

  observe(event: EventPayload, metadata?: AdapterEventMetadata): void {
    if (event.type === "usage" && !event.usage.nativeAccounting) {
      const previous = this.#thread;
      if (previous && counts.every(key => event.usage[key] <= previous[key])) return;
      this.#thread = event.usage;
      if (!event.usage.lastRequestTokens) { this.#unconfirmedThread = true; return; }
      this.#add(event.usage.lastRequestTokens, 0);
      return;
    }
    if (event.type !== "message_complete" || event.role !== "assistant" || metadata?.namespace !== "pi"
      || metadata.pi?.rpcEventType !== "message_end") return;
    this.#add(metadata.fields.usageTokensComplete === true ? event.usage : undefined, event.usage?.cost ?? 0);
  }

  #add(usage: UsageSnapshot["lastRequestTokens"], cost: number): void {
    this.#observed = true;
    if (!usage || usage.totalTokens === 0
      || counts.some(key => !Number.isSafeInteger(usage[key]) || usage[key] < 0 || !Number.isSafeInteger(this.#tokens[key] + usage[key]))) {
      this.#complete = false;
      return;
    }
    for (const key of counts) this.#tokens[key] += usage[key];
    if (cost >= 0 && Number.isSafeInteger(Math.round((this.#cost + cost) * 1_000_000))) this.#cost += cost;
  }

  result(cumulative?: UsageSnapshot, settled = true): UsageSnapshot | undefined {
    if (!this.#observed || cumulative?.nativeAccounting) return cumulative;
    return { ...this.#tokens, cost: this.#cost, nativeAccounting: {
      sourceId: "hosted-turn:" + createHash("sha256").update(this.id).digest("hex"),
      tokensComplete: settled && this.#complete && !this.#unconfirmedThread, costComplete: false, costEstimated: true
    } };
  }
}
