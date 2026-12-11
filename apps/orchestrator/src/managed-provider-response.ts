const MAXIMUM_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAXIMUM_EVENT_CHARACTERS = 1024 * 1024;
const CONTEXT_ERROR_CODES = new Set(["context_length_exceeded", "context_length", "exceed_context_size_error", "prompt_too_long"]);
const OVERLOAD_ERROR_CODES = new Set(["server_overloaded", "server_is_overloaded", "overloaded_error"]);

interface ManagedProviderFailure {
  readonly code: "context_length_exceeded" | "server_is_overloaded";
  readonly message: string;
}

/** Project only declared error categories across provider protocol boundaries. */
export function managedProviderFailure(value: unknown, status?: number): ManagedProviderFailure | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { code, type, message } = value as Record<string, unknown>;
  const codes = [code, type].filter((entry): entry is string => typeof entry === "string");
  if ((status === undefined || [400, 413, 422].includes(status))
    && (codes.some(entry => CONTEXT_ERROR_CODES.has(entry))
      || (type === "invalid_request_error" && typeof message === "string" && /^\s*prompt is too long\b/iu.test(message)))) {
    return { code: "context_length_exceeded", message: "The request exceeds the context window." };
  }
  if ((status === undefined || status >= 500) && codes.some(entry => OVERLOAD_ERROR_CODES.has(entry))) {
    return { code: "server_is_overloaded", message: "The server is overloaded." };
  }
  return undefined;
}

/** Read bounded SSE data events or the complete JSON body under the current request authority. */
export async function* readManagedProviderResponse(input: {
  readonly body: ReadableStream<Uint8Array>;
  readonly sse: boolean;
  readonly assertCurrent: () => void;
  readonly maximumBytes?: number;
  readonly signal?: AbortSignal;
}): AsyncGenerator<string> {
  const reader = input.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  input.signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let pending = "";
  let bytes = 0;
  let ended = false;
  let data: string[] = [];
  let eventCharacters = 0;
  try {
    for (;;) {
      input.signal?.throwIfAborted();
      input.assertCurrent();
      const chunk = await reader.read();
      input.signal?.throwIfAborted();
      input.assertCurrent();
      if (chunk.done) {
        ended = true;
        pending += decoder.decode();
      } else {
        bytes += chunk.value.byteLength;
        if (bytes > (input.maximumBytes ?? MAXIMUM_RESPONSE_BYTES)) throw new Error("The Provider response exceeded its size limit.");
        pending += decoder.decode(chunk.value, { stream: true });
      }
      if (!input.sse) {
        if (ended) { yield pending; return; }
        continue;
      }
      if (ended) pending += "\n\n";
      let start = 0;
      let newline: number;
      while ((newline = pending.indexOf("\n", start)) >= 0) {
        const line = pending.slice(start, newline).replace(/\r$/u, "");
        start = newline + 1;
        if (line === "") {
          if (data.length > 0) yield data.join("\n");
          data = [];
          eventCharacters = 0;
        } else if (line.startsWith("data:")) {
          const value = line.slice(5).replace(/^ /u, "");
          eventCharacters += value.length + 1;
          if (eventCharacters > MAXIMUM_EVENT_CHARACTERS) throw new Error("A Provider stream event exceeded its size limit.");
          data.push(value);
        }
      }
      if (start > 0) pending = pending.slice(start);
      if (pending.length > MAXIMUM_EVENT_CHARACTERS) throw new Error("A Provider stream line exceeded its size limit.");
      if (ended) return;
    }
  } finally {
    input.signal?.removeEventListener("abort", cancel);
    if (!ended) cancel();
    reader.releaseLock();
  }
}
