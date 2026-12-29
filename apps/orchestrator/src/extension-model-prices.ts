import { modelPricesWithOverride, publicProviderPriceRoutes, type ModelPriceOverride, type ModelTokenPrices, type ProviderModel } from "@joko/core";
import { z } from "zod";
import { safeUsageId } from "./provider-usage-history.js";

type PriceModel = Pick<ProviderModel, "cost" | "pricing">;
interface Route {
  readonly providerId: string;
  readonly modelId: string;
  readonly agents: readonly string[];
  readonly model?: PriceModel;
  readonly override?: ModelPriceOverride;
}
export type ExtensionPriceOverride = Route & { readonly override: ModelPriceOverride };
const catalog: readonly Route[] = publicProviderPriceRoutes().map(({ pricing, ...identity }) =>
  ({ ...identity, model: { pricing, cost: {} } }));
const providers = new Set(catalog.map(row => row.providerId));
const payload = z.strictObject({
  type: z.literal("model-prices"),
  callId: z.string().min(1).max(256).optional(),
  args: z.strictObject({ models: z.array(z.unknown()).nullish() })
});

function rates(cost: ModelTokenPrices) {
  return { inputPerMtok: cost.input ?? null, outputPerMtok: cost.output ?? null,
    cacheReadPerMtok: cost.cacheRead ?? null, cacheCreatePerMtok: cost.cacheWrite ?? null,
    cacheCreate1hPerMtok: cost.cacheWrite1h ?? null };
}

function tier(route: Route, at: number, fastMode: boolean) {
  const { model, override } = route;
  const edges = new Set<number>([0]);
  const addPrices = (pricing: ProviderModel["pricing"], when: number) => {
    const day = new Date(when).toISOString().slice(0, 10);
    for (const row of pricing?.tariffs ?? []) {
      if (row.effectiveFrom > day || row.effectiveUntil && day >= row.effectiveUntil) continue;
      if (fastMode ? row.variant !== "fast" && row.variant !== "priority" : row.variant !== "standard") continue;
      if (row.minInputTokens !== undefined) edges.add(row.minInputTokens);
      if (row.maxInputTokens !== undefined) edges.add(row.maxInputTokens);
    }
    const long = pricing?.longContext;
    if (long) edges.add(1 + (fastMode ? long.fastInputTokenThreshold ?? long.inputTokenThreshold : long.inputTokenThreshold));
  };
  if (fastMode && !model?.pricing?.tariffs && model?.pricing?.fastModeMultiplier === undefined
    && model?.pricing?.longContext?.fastModeMultiplier === undefined) return null;
  const base = modelPricesWithOverride(model, override, { at, fastMode });
  if (!base) return null;
  addPrices(model?.pricing, at);
  if (!fastMode && override?.baseReference) addPrices(override.baseReference.model.pricing, override.baseReference.at);
  const bands = [...edges].sort((a, b) => a - b).flatMap((minInputTokens, index, list) => {
    const price = modelPricesWithOverride(model, override, { at, fastMode, inputTokens: minInputTokens });
    return price?.currencyCode === base.currencyCode
      ? [{ minInputTokens, maxInputTokens: list[index + 1] ?? null, ...rates(price.cost) }] : [];
  });
  return { currency: base.currencyCode, ...rates(base.cost), inputTokenPriceBands: edges.size > 1 ? bands : null };
}

function quote(route: Route, at: number) {
  const standard = tier(route, at, false);
  if (!standard) return [];
  const fast = tier(route, at, true);
  const { currency, ...priority } = fast ?? {};
  return [{ providerId: route.providerId, modelId: route.modelId, agents: route.agents, ...standard,
    priority: currency === standard.currency ? priority : null,
    source: route.override ? "user-override" : "provider-reference", approximate: !route.override }];
}

function matches(name: string, rows: readonly Route[], known: ReadonlySet<string>) {
  const slash = name.indexOf("/");
  const qualifier = slash > 0 ? name.slice(0, slash) : "";
  const result = new Map<string, { rank: number; route: Route }>();
  for (const route of rows) {
    const provider = route.providerId.toLowerCase(), model = route.modelId.toLowerCase();
    if (known.has(qualifier) && qualifier !== provider) continue;
    const rank = (value: string) => {
      if (model === value) return 0;
      if (provider === "openai" && value === "chatgpt/" + model) return 1;
      if (provider === "anthropic" && value.replace(/-\d{8}$/u, "") === model) return 1;
      if (provider === "anthropic" && ["opus", "sonnet", "haiku"].includes(value) && model.startsWith("claude-" + value + "-")) return 2;
      return Infinity;
    };
    const bare = qualifier !== "" && (!route.override || qualifier === provider) ? rank(name.slice(slash + 1)) : Infinity;
    const score = Math.min(rank(name), 3 + bare);
    if (score < (result.get(provider)?.rank ?? Infinity)) result.set(provider, { rank: score, route });
  }
  return [...result.values()].map(item => item.route).sort((a, b) => a.providerId.localeCompare(b.providerId));
}

/** Public responses are derived solely from the shipped model directory.
 * The owner-supplied lookup is never invoked without a separate usage grant. */
export function quoteExtensionModels(input: unknown, authorized?: () => readonly ExtensionPriceOverride[], at = Date.now()) {
  const parsed = payload.safeParse(input);
  if (!parsed.success) return { ok: false, errorCode: "INVALID_REQUEST" };
  const names = new Set((parsed.data.args.models ?? []).slice(0, 64).flatMap(value =>
    typeof value === "string" && value.trim() ? [value.trim().toLowerCase()] : []));
  const overrides = authorized?.().filter(row => safeUsageId(row.providerId) && safeUsageId(row.modelId)) ?? [];
  const known = new Set([...providers, ...overrides.map(row => row.providerId.toLowerCase())]);
  const quotes = [...names].map(model => ({ model, quotes: [
    ...matches(model, catalog, providers), ...matches(model, overrides, known)
  ].flatMap(row => quote(row, at)) }));
  return { ok: true, result: { ok: true, at: new Date(at).toISOString(), source: "model-registry", quotes,
    ...(authorized ? { capabilities: { userOverrides: true } } : {}) } };
}
