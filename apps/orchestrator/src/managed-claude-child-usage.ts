import type { IncomingMessage } from "node:http";
import type { ManagedClaudeChildRequest } from "@joko/core";
import { ClaudeMessageUsage } from "@joko/adapter-claude-code";
import { createManagedSseRepair } from "./managed-responses-sse-repair.js";

const counter = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const identity = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\s\u0000-\u001f\u007f,]/u.test(value);
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

interface Receipt {
  readonly session: string;
  readonly task: string;
  readonly usage: ManagedClaudeChildRequest;
}

export interface ClaudeUsageObserver {
  write(chunk: Uint8Array): void;
  finish(): void;
}

/** Operation-local evidence. No request prompts, tools or response text leave the observer. */
export class ManagedClaudeChildUsage {
  readonly #receipts = new Map<string, Receipt | null>();
  readonly #dispatches = new Map<string, number>();

  requests(session: string, task: string): ManagedClaudeChildRequest[] {
    const matched: ManagedClaudeChildRequest[] = [];
    const single = this.#dispatches.get(JSON.stringify([session, task])) === 1;
    for (const receipt of this.#receipts.values()) {
      if (receipt?.session !== session || receipt.task !== task) continue;
      const { promptEstimate, ...usage } = receipt.usage;
      matched.push(single && promptEstimate ? { ...usage, promptEstimate: { ...promptEstimate } } : usage);
    }
    return matched;
  }

  dispatch(request: IncomingMessage, requestedAt: number, requestedFast: boolean) {
    const session = request.headers["x-claude-code-session-id"];
    const task = request.headers["x-claude-code-agent-id"];
    if (!identity(session) || !identity(task)) return;
    const owner = JSON.stringify([session, task]);
    if (this.#dispatches.size >= 4096 && !this.#dispatches.has(owner)) return;
    this.#dispatches.set(owner, (this.#dispatches.get(owner) ?? 0) + 1);
    return (contentType: string | null) => this.#observe(session, task, requestedAt, requestedFast, contentType);
  }

  #observe(session: string, task: string, requestedAt: number, requestedFast: boolean, contentType: string | null): ClaudeUsageObserver | undefined {
    if (this.#receipts.size >= 4096) return;
    let message: { id: string; model: string; counts: ClaudeMessageUsage } | undefined;
    let invalid = false, stopped = false, outputConfirmed = false;
    const start = (raw: unknown, final: boolean) => {
      const value = object(raw);
      const usage = object(value?.["usage"]);
      if (!identity(value?.["id"]) || !identity(value["model"]) || value["error"] != null || !usage) { invalid = true; return; }
      if (message) {
        if (value["id"] !== message.id || value["model"] !== message.model) { invalid = true; return; }
        message.counts.replay(usage);
      } else {
        message = { id: value["id"], model: value["model"], counts: new ClaudeMessageUsage(usage) };
      }
      if (final && counter(usage["output_tokens"])) outputConfirmed = true;
    };
    const event = (raw: unknown) => {
      const value = object(raw);
      if (value?.["type"] === "ping") return;
      if (!value || stopped || value["type"] === "error" || value["error"] != null) invalid = true;
      else if (value["type"] === "message_start") start(value["message"], false);
      else if (!message) invalid = true;
      else if (value["type"] === "message_delta" && value["usage"] != null) {
        const usage = object(value["usage"]);
        if (!usage) { invalid = true; return; }
        message.counts.delta(usage);
        if (counter(usage["output_tokens"])) outputConfirmed = true;
      }
      else if (value["type"] === "message_stop") stopped = true;
    };
    const stream = createManagedSseRepair(contentType, raw => { event(raw); return undefined; });
    if (!stream && !/^application\/json(?:\s*;|$)/iu.test(contentType ?? "")) return;
    const chunks: Buffer[] = [];
    let bytes = 0;
    return {
      write: (chunk: Uint8Array) => {
        if (invalid) return;
        bytes += chunk.byteLength;
        if (bytes > 2 * 1024 * 1024) { invalid = true; return; }
        if (stream) stream.write(chunk);
        else chunks.push(Buffer.from(chunk));
      },
      finish: () => {
        if (invalid) return;
        if (stream) stream.finish();
        else {
          try {
            const value = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
            if (value?.["type"] !== "message") return;
            start(value, true);
            stopped = true;
          } catch { return; }
        }
        if (invalid || !message || !stopped || !outputConfirmed || this.#receipts.size >= 4096) return;
        const usage = message.counts.snapshot();
        if (!usage || message.counts.priceConflict || usage.service_tier != null && usage.service_tier !== "standard"
          || usage.speed != null && usage.speed !== "fast" && usage.speed !== "standard") return;
        const promptEstimate = message.counts.estimate();
        const { input_tokens: inputTokens, output_tokens: outputTokens, cache_read_input_tokens: cacheReadTokens,
          cache_creation_input_tokens: cacheWriteTokens, cache_creation: {
            ephemeral_1h_input_tokens: hour, ephemeral_5m_input_tokens: minutes } } = usage;
        if (!counter(inputTokens) || !counter(outputTokens) || !counter(cacheReadTokens) || !counter(cacheWriteTokens)) return;
        const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
        if (!counter(totalTokens)) return;
        const cacheWrite1hTokens = cacheWriteTokens === 0 ? 0
          : hour !== undefined && hour + (minutes ?? 0) === cacheWriteTokens ? hour : undefined;
        // Ambiguous message IDs cannot authorize either owner's request.
        this.#receipts.set(message.id, this.#receipts.has(message.id) ? null : { session, task, usage: {
          requestId: message.id, modelId: message.model, requestedAt, fastMode: usage.speed == null ? requestedFast : usage.speed === "fast",
          ...(promptEstimate ? { promptEstimate } : {}),
          inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens,
          ...(cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens })
        } });
      }
    };
  }
}
