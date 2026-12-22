import type { IncomingMessage } from "node:http";
import type { NativeUsageRequest } from "@joko/core";
import { createManagedSseRepair } from "./managed-responses-sse-repair.js";

const counter = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const identity = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\s\u0000-\u001f\u007f,]/u.test(value);
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

interface Receipt {
  readonly session: string;
  readonly task: string;
  readonly usage: NativeUsageRequest;
}

/** Operation-local evidence. No request prompts, tools or response text leave the observer. */
export class ManagedClaudeChildUsage {
  readonly #receipts = new Map<string, Receipt | null>();

  requests(session: string, task: string): NativeUsageRequest[] {
    const matched: NativeUsageRequest[] = [];
    for (const receipt of this.#receipts.values()) {
      if (receipt?.session === session && receipt.task === task) matched.push({ ...receipt.usage });
    }
    return matched;
  }

  observe(request: IncomingMessage, requestedAt: number, requestedFast: boolean, contentType: string | null) {
    const session = request.headers["x-claude-code-session-id"];
    const task = request.headers["x-claude-code-agent-id"];
    if (!identity(session) || !identity(task) || this.#receipts.size >= 4096) return;
    let message: { id: string; model: string } | undefined;
    let invalid = false, stopped = false, outputConfirmed = false;
    const counts: Record<string, number> = {};
    let speed: boolean | undefined;
    const merge = (raw: unknown, final: boolean) => {
      const usage = object(raw);
      if (!usage) { invalid = true; return; }
      const split = object(usage["cache_creation"]);
      for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens",
        "ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"]) {
        const value = key.startsWith("ephemeral_") ? split?.[key] : usage[key];
        if (value == null) continue;
        if (!counter(value) || value < (counts[key] ?? 0)) { invalid = true; return; }
        counts[key] = value;
      }
      if (final && counter(usage["output_tokens"])) outputConfirmed = true;
      if (usage["service_tier"] != null && usage["service_tier"] !== "standard") invalid = true;
      if (usage["speed"] != null) {
        const fast = usage["speed"] === "fast";
        if (!fast && usage["speed"] !== "standard" || speed !== undefined && speed !== fast) invalid = true;
        speed = fast;
      }
    };
    const start = (raw: unknown, final: boolean) => {
      const value = object(raw);
      if (message || !identity(value?.["id"]) || !identity(value["model"]) || value["error"] != null) { invalid = true; return; }
      message = { id: value["id"], model: value["model"] };
      merge(value["usage"], final);
    };
    const event = (raw: unknown) => {
      const value = object(raw);
      if (value?.["type"] === "ping") return;
      if (!value || stopped || value["type"] === "error" || value["error"] != null) invalid = true;
      else if (value["type"] === "message_start") start(value["message"], false);
      else if (!message) invalid = true;
      else if (value["type"] === "message_delta" && value["usage"] != null) merge(value["usage"], true);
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
        const { input_tokens: inputTokens, output_tokens: outputTokens, cache_read_input_tokens: cacheReadTokens,
          cache_creation_input_tokens: cacheWriteTokens, ephemeral_1h_input_tokens: hour, ephemeral_5m_input_tokens: minutes } = counts;
        if (!counter(inputTokens) || !counter(outputTokens) || !counter(cacheReadTokens) || !counter(cacheWriteTokens)) return;
        const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
        if (!counter(totalTokens)) return;
        const cacheWrite1hTokens = cacheWriteTokens === 0 ? 0
          : hour !== undefined && hour + (minutes ?? 0) === cacheWriteTokens ? hour : undefined;
        // Ambiguous message IDs cannot authorize either owner's request.
        this.#receipts.set(message.id, this.#receipts.has(message.id) ? null : { session, task, usage: {
          requestId: message.id, modelId: message.model, requestedAt, fastMode: speed ?? requestedFast,
          inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens,
          ...(cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens })
        } });
      }
    };
  }
}
