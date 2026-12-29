import type { ManagedClaudeChildRequest } from "@joko/core";

type Usage = Record<string, unknown>;
const fields = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens",
  "ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"] as const;
type Counts = Partial<Record<typeof fields[number], number>>;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

function counters(usage: Usage): Counts | undefined {
  const cache = usage["cache_creation"];
  if (cache != null && (typeof cache !== "object" || Array.isArray(cache))) return;
  const values: Counts = {};
  for (const key of fields) {
    const value = key.startsWith("ephemeral_") ? (cache as Usage | undefined)?.[key] : usage[key];
    if (value == null) continue;
    if (!count(value)) return;
    values[key] = value;
  }
  return values;
}

/** One Messages response, shared by the SDK stream and the private HTTP observer. */
export class ClaudeMessageUsage {
  readonly #initial: Counts;
  readonly #confirmed: Counts = {};
  readonly #maxima: Counts = {};
  #invalid = false;
  #speed?: unknown;
  #tier?: unknown;
  #priceConflict = false;

  constructor(start: Usage) {
    this.#initial = counters(start) ?? {};
    this.#merge(start, false);
  }

  replay(start: Usage): void {
    const next = counters(start);
    if (!next || fields.some(key => this.#initial[key] !== next[key])) this.#invalid = true;
    this.#merge(start, false);
  }

  delta(usage: Usage): void {
    this.#merge(usage, true);
  }

  #merge(usage: Usage, delta: boolean): void {
    const values = counters(usage);
    if (!values) { this.#invalid = true; return; }
    // A partial delta can repeat a provisional prompt or omit cache hits.
    // Only a full snapshot can replace the opening estimate. Replays never add.
    const confirmed = delta && values.input_tokens !== undefined && values.output_tokens !== undefined
      && values.cache_read_input_tokens !== undefined;
    for (const key of fields) {
      const value = values[key];
      if (value === undefined) continue;
      this.#maxima[key] = Math.max(this.#maxima[key] ?? 0, value);
      if (confirmed && key !== "output_tokens") this.#confirmed[key] = Math.max(this.#confirmed[key] ?? 0, value);
    }
    const speed = usage["speed"], tier = usage["service_tier"];
    if (speed != null && this.#speed != null && this.#speed !== speed || tier != null && this.#tier != null && this.#tier !== tier) {
      this.#priceConflict = true;
    }
    this.#speed = speed ?? this.#speed;
    this.#tier = tier ?? this.#tier;
  }

  get priceConflict(): boolean { return this.#priceConflict; }

  snapshot() {
    if (this.#invalid) return;
    const { ephemeral_1h_input_tokens, ephemeral_5m_input_tokens, ...usage } = { ...this.#maxima, ...this.#confirmed };
    if (!count((usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)
      + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0))) return;
    return { ...usage, cache_creation: { ephemeral_1h_input_tokens, ephemeral_5m_input_tokens },
      speed: this.#speed, service_tier: this.#tier };
  }

  estimate(): ManagedClaudeChildRequest["promptEstimate"] {
    // Missing opening cache fields describe a zero estimate. A correction
    // still needs all three resolved counters, including any write count
    // retained from the opening event when the final delta omits it.
    const { input_tokens: input, cache_read_input_tokens: read = 0, cache_creation_input_tokens: write = 0,
      ephemeral_1h_input_tokens: hour = 0 } = this.#initial;
    const final = this.snapshot();
    if (!final || input === undefined || hour > write ||
        final.input_tokens === undefined || final.cache_read_input_tokens === undefined || final.cache_creation_input_tokens === undefined ||
        input <= final.input_tokens && read <= final.cache_read_input_tokens && write <= final.cache_creation_input_tokens) return;
    return { inputTokens: input, cacheReadTokens: read, cacheWriteTokens: write, cacheWrite1hTokens: hour };
  }
}
