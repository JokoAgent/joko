import { once } from "node:events";
import type { ServerResponse } from "node:http";
import type { NativeUsageRequest } from "@joko/core";
import type { ProviderInferenceRoute } from "./credential-manager.js";

const MAX_EVENT = 4 * 1024 * 1024;
const MAX_JSON = 32 * 1024 * 1024;
const rejected = () => new Error("The model response was unavailable.");

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// Only forward parsed messages and complete events. Provider diagnostics,
// cookies, arbitrary SSE fields and unvalidated byte fragments stay private.
export async function forwardEngineModelResponse(input: {
  readonly upstream: Response;
  readonly route: ProviderInferenceRoute;
  readonly response: ServerResponse;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly account: (tokens: Pick<NativeUsageRequest, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "totalTokens">) => void;
}): Promise<void> {
  const { upstream, route, response, signal, assertCurrent } = input;
  const type = upstream.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const stream = type === "text/event-stream";
  if (!upstream.body || !stream && type !== "application/json") throw rejected();
  const secrets = [route.authorization, ...Object.values(route.headers)].flatMap(value =>
    value ? [value, value.replace(/^Bearer /iu, "")] : []).filter(Boolean);
  const counters: Record<string, number> = {};
  const validate = (raw: string) => {
    const data = object(JSON.parse(raw));
    if (!data || data["type"] === "error" || data["error"] !== undefined) throw rejected();
    const serialized = JSON.stringify(data);
    // Compare normalized strings as well as serialized text. A split read or
    // JSON/URL escaping must not turn a reflected credential into output.
    const normalized = serialized.replace(/%([a-f0-9]{2})/giu, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (secrets.some(value => normalized.includes(value) || serialized.includes(JSON.stringify(value).slice(1, -1)))) throw rejected();
    const usage = object(data["usage"]) ?? object(object(data["message"])?.["usage"]);
    if (usage) for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
      const value = usage[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) counters[key] = value;
    }
    return serialized;
  };
  const write = async (text: string) => {
    signal.throwIfAborted();
    assertCurrent();
    if (!response.headersSent) response.writeHead(200, {
      "content-type": stream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8", "cache-control": "no-store"
    });
    if (!response.write(text)) await once(response, "drain", { signal });
  };
  const event = async (frame: string) => {
    if (frame.length > MAX_EVENT) throw rejected();
    const lines = frame.split(/\r?\n/u);
    const name = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
    const payload = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!payload) return;
    if (name && (!/^[a-z_]{1,64}$/u.test(name) || name === "error" || secrets.some(value => name.includes(value)))) throw rejected();
    await write((name ? "event: " + name + "\n" : "") + "data: " + validate(payload) + "\n\n");
  };
  const reader = upstream.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      assertCurrent();
      pending += decoder.decode(chunk.value, { stream: !chunk.done });
      if (stream) {
        const frames = pending.split(/\r?\n\r?\n/u);
        pending = frames.pop()!;
        for (const frame of frames) await event(frame);
      }
      if (pending.length > (stream ? MAX_EVENT : MAX_JSON)) throw rejected();
      if (chunk.done) break;
    }
    if (!stream) await write(validate(pending));
    else if (pending.trim()) await event(pending);
    if (!response.headersSent) throw rejected();
    assertCurrent();
    const inputTokens = counters["input_tokens"], outputTokens = counters["output_tokens"];
    const cacheReadTokens = counters["cache_read_input_tokens"] ?? 0, cacheWriteTokens = counters["cache_creation_input_tokens"] ?? 0;
    if (inputTokens !== undefined && outputTokens !== undefined) {
      const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
      if (Number.isSafeInteger(totalTokens)) input.account({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens });
    }
    response.end();
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
