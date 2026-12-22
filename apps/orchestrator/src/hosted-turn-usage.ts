import { createHash } from "node:crypto";
import type { AdapterEventMetadata, EventPayload, UsageSnapshot } from "@joko/core";

const counts = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"] as const;

/** Pi reports one receipt per assistant response, including tool round trips.
 * These counters belong to just this turn, never to the session baseline. */
export class HostedTurnUsage {
  #tokens = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
  #cost = 0;
  #complete = true;
  #observed = false;
  constructor(readonly id: string) {}

  observe(event: EventPayload, metadata?: AdapterEventMetadata): void {
    if (event.type !== "message_complete" || event.role !== "assistant" || metadata?.namespace !== "pi"
      || metadata.pi?.rpcEventType !== "message_end") return;
    this.#observed = true;
    const usage = event.usage;
    if (!usage || metadata.fields.usageTokensComplete !== true || usage.totalTokens === 0
      || counts.some(key => !Number.isSafeInteger(usage[key]) || usage[key] < 0 || !Number.isSafeInteger(this.#tokens[key] + usage[key]))) {
      this.#complete = false;
      return;
    }
    for (const key of counts) this.#tokens[key] += usage[key];
    if (usage.cost >= 0 && Number.isSafeInteger(Math.round((this.#cost + usage.cost) * 1_000_000))) this.#cost += usage.cost;
  }

  result(cumulative?: UsageSnapshot, settled = true): UsageSnapshot | undefined {
    if (!this.#observed || cumulative?.nativeAccounting) return cumulative;
    return { ...this.#tokens, cost: this.#cost, nativeAccounting: {
      sourceId: "hosted-turn:" + createHash("sha256").update(this.id).digest("hex"),
      tokensComplete: settled && this.#complete, costComplete: false, costEstimated: true
    } };
  }
}
