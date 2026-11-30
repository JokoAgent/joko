import { create, toJsonString } from "@bufbuild/protobuf";
import { timestampFromMs, timestampMs, type Timestamp } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  ModelPriceCurrency, ModelPriceSource, ModelReferenceTariffSchema, SetupModelPriceEntrySchema, SetupModelPriceOverridesSchema,
  type SetupModelPriceEntry, type SetupModelPriceOverrides, type SetupPriceReference, type SetupTokenPrices
} from "@joko/contracts";
import { knownModelTokenPrices, validateModelPriceOverrideValues, type ModelPriceReferenceSnapshot, type ModelTokenPrices } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import { fromProtoModelReferenceTariff } from "./model-pricing-projection.js";
import { checkSetupSettingsSize } from "./setup-settings-limits.js";

function priceSourceUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid reference price source.");
  // Only the public document location is portable. Query parameters may
  // contain expiring grants to the source computer.
  url.search = "";
  url.hash = "";
  return url.href;
}

function portableReference(reference: ModelPriceReferenceSnapshot) {
  const { pricing, cost } = reference.model, long = pricing?.longContext;
  return { capturedAt: timestampFromMs(reference.at), cost: knownModelTokenPrices(cost), pricing: pricing ? {
    source: pricing.source === "providerReference" ? ModelPriceSource.PROVIDER_REFERENCE : ModelPriceSource.UPSTREAM,
    currencyCode: pricing.currencyCode, updatedAt: pricing.updatedAt == null ? undefined : timestampFromMs(pricing.updatedAt),
    cacheReadAvailable: pricing.cacheReadAvailable ?? undefined, cacheWriteAvailable: pricing.cacheWriteAvailable ?? undefined,
    fastModeMultiplier: pricing.fastModeMultiplier ?? undefined,
    tariffs: pricing.tariffs ? { values: pricing.tariffs.map(tariff => ({
      ...tariff, cost: knownModelTokenPrices(tariff.cost), sourceUrl: priceSourceUrl(tariff.sourceUrl), effectiveUntil: tariff.effectiveUntil ?? undefined,
      minInputTokens: tariff.minInputTokens == null ? undefined : BigInt(tariff.minInputTokens),
      maxInputTokens: tariff.maxInputTokens == null ? undefined : BigInt(tariff.maxInputTokens)
    })) } : undefined,
    longContext: long ? { ...long, inputTokenThreshold: BigInt(long.inputTokenThreshold), fastModeMultiplier: long.fastModeMultiplier ?? undefined,
      fastInputTokenThreshold: long.fastInputTokenThreshold == null ? undefined : BigInt(long.fastInputTokenThreshold) } : undefined
  } : undefined };
}

export function setupModelPriceOverrides(store: OperationalStore, ownerId: string): SetupModelPriceOverrides {
  const group = create(SetupModelPriceOverridesSchema);
  let bytes = Buffer.byteLength('{"entries":[]}');
  for (const row of store.iterateModelPriceOverrides(ownerId)) {
    const values = row.values;
    const entry = create(SetupModelPriceEntrySchema, { route: { backendId: row.backendId, providerId: row.providerId, modelId: row.modelId }, updatedAt: timestampFromMs(row.updatedAt),
      currency: values.currencyCode === undefined ? undefined : values.currencyCode === "CNY" ? ModelPriceCurrency.CNY : ModelPriceCurrency.USD,
      values: { input: values.input, output: values.output, cacheRead: values.cacheRead ?? undefined, cacheWrite: values.cacheWrite ?? undefined },
      clearCacheRead: values.cacheRead === null, clearCacheWrite: values.cacheWrite === null,
      baseReference: row.baseReference && portableReference(row.baseReference) });
    nativeEntry(entry);
    bytes += Buffer.byteLength(toJsonString(SetupModelPriceEntrySchema, entry)) + Number(group.entries.length > 0);
    checkSetupSettingsSize(bytes);
    group.entries.push(entry);
  }
  return group;
}

function priceNumber(value: number | undefined): number | undefined {
  if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new Error("Invalid reference price.");
  return value;
}

function priceTime(value: Timestamp | undefined) {
  if (!value || value.nanos < 0 || value.nanos >= 1_000_000_000 || value.nanos % 1_000_000 !== 0) throw new Error("Invalid price reference time.");
  const ms = timestampMs(value);
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 8_640_000_000_000_000) throw new Error("Invalid price reference time.");
  return ms;
}

function priceBound(value: bigint) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error("Invalid price reference threshold.");
  return number;
}

function nativeCost(cost: SetupTokenPrices | undefined): ModelTokenPrices {
  if (!cost) throw new Error("Missing price reference costs.");
  return knownModelTokenPrices({ input: priceNumber(cost.input), output: priceNumber(cost.output), cacheRead: priceNumber(cost.cacheRead),
    cacheWrite: priceNumber(cost.cacheWrite), cacheWrite1h: priceNumber(cost.cacheWrite1h) });
}

function nativeReference(reference: SetupPriceReference): ModelPriceReferenceSnapshot {
  const at = priceTime(reference.capturedAt), cost = nativeCost(reference.cost), pricing = reference.pricing;
  if (!pricing) return { at, model: { cost } };
  if (!/^[A-Z]{3}$/u.test(pricing.currencyCode) || (pricing.source !== ModelPriceSource.PROVIDER_REFERENCE && pricing.source !== ModelPriceSource.UPSTREAM)) {
    throw new Error("Invalid price reference currency or source.");
  }
  const long = pricing.longContext;
  return { at, model: { cost, pricing: {
    source: pricing.source === ModelPriceSource.PROVIDER_REFERENCE ? "providerReference" : "upstream", currencyCode: pricing.currencyCode,
    ...(pricing.updatedAt && { updatedAt: priceTime(pricing.updatedAt) }),
    ...(pricing.fastModeMultiplier !== undefined && { fastModeMultiplier: priceNumber(pricing.fastModeMultiplier) }),
    ...(pricing.cacheReadAvailable !== undefined && { cacheReadAvailable: pricing.cacheReadAvailable }),
    ...(pricing.cacheWriteAvailable !== undefined && { cacheWriteAvailable: pricing.cacheWriteAvailable }),
    ...(pricing.tariffs && { tariffs: pricing.tariffs.values.map(tariff => {
      const meta = fromProtoModelReferenceTariff(create(ModelReferenceTariffSchema, {
        currencyCode: tariff.currencyCode, variant: tariff.variant, minInputTokens: tariff.minInputTokens, maxInputTokens: tariff.maxInputTokens,
        effectiveFrom: tariff.effectiveFrom, effectiveUntil: tariff.effectiveUntil, sourceUrl: priceSourceUrl(tariff.sourceUrl), verifiedAt: tariff.verifiedAt
      }));
      return { currencyCode: meta.currencyCode, variant: meta.variant, cost: nativeCost(tariff.cost),
        effectiveFrom: meta.effectiveFrom, sourceUrl: meta.sourceUrl, verifiedAt: meta.verifiedAt,
        ...(meta.effectiveUntil !== undefined && { effectiveUntil: meta.effectiveUntil }),
        ...(meta.minInputTokens !== undefined && { minInputTokens: meta.minInputTokens }),
        ...(meta.maxInputTokens !== undefined && { maxInputTokens: meta.maxInputTokens }) };
    }) }),
    ...(long && { longContext: { inputTokenThreshold: priceBound(long.inputTokenThreshold),
      ...(long.fastInputTokenThreshold !== undefined && { fastInputTokenThreshold: priceBound(long.fastInputTokenThreshold) }),
      ...(long.fastModeMultiplier !== undefined && { fastModeMultiplier: priceNumber(long.fastModeMultiplier) }), inputMultiplier: priceNumber(long.inputMultiplier)!,
      outputMultiplier: priceNumber(long.outputMultiplier)!, cacheReadMultiplier: priceNumber(long.cacheReadMultiplier)!,
      cacheWriteMultiplier: priceNumber(long.cacheWriteMultiplier)! } })
  } } };
}

function nativeEntry(entry: SetupModelPriceEntry) {
  const values = entry.values;
  if (!values || values.cacheWrite1h !== undefined || entry.clearCacheRead && values.cacheRead !== undefined
    || entry.clearCacheWrite && values.cacheWrite !== undefined || entry.currency !== undefined
      && entry.currency !== ModelPriceCurrency.CNY && entry.currency !== ModelPriceCurrency.USD) throw new Error("Invalid model price override fields.");
  const override = validateModelPriceOverrideValues({
    currencyCode: entry.currency === undefined ? undefined : entry.currency === ModelPriceCurrency.CNY ? "CNY" : "USD",
    input: values.input, output: values.output, cacheRead: entry.clearCacheRead ? null : values.cacheRead,
    cacheWrite: entry.clearCacheWrite ? null : values.cacheWrite
  });
  if (!Object.keys(override).length) throw new Error("A model price override needs a changed field.");
  return { values: override, baseReference: entry.baseReference && nativeReference(entry.baseReference), updatedAt: priceTime(entry.updatedAt) };
}

export function applySetupModelPrices(store: OperationalStore, ownerId: string, group: SetupModelPriceOverrides) {
  if (!group.entries.length || group.entries.length > 4_096) throw new ConnectError("Choose a supported set of price overrides.", Code.InvalidArgument);
  checkSetupSettingsSize(Buffer.byteLength(toJsonString(SetupModelPriceOverridesSchema, group)));
  for (const _ of store.iterateModelPriceOverrides(ownerId)) return { appliedFields: 0, retainedFields: 1 };
  const seen = new Set<string>();
  const catalogs = new Map<string, Set<string>>();
  for (const entry of group.entries) {
    const route = entry.route;
    if (!route) throw new ConnectError("A model price route is required.", Code.InvalidArgument);
    const { backendId, providerId, modelId } = route, id = JSON.stringify([backendId, providerId, modelId]);
    if (seen.has(id)) throw new ConnectError("Duplicate model price route.", Code.InvalidArgument);
    seen.add(id);
    let models = catalogs.get(backendId);
    if (!models) {
      models = new Set(store.getBackend(backendId).descriptor.models.map(model => JSON.stringify([model.providerId, model.modelId])));
      catalogs.set(backendId, models);
    }
    if (!models.has(JSON.stringify([providerId, modelId]))) throw new ConnectError("This Backend does not advertise the price override model.", Code.FailedPrecondition);
    let settings;
    try { settings = nativeEntry(entry); }
    catch (error) { throw new ConnectError(error instanceof Error ? error.message : "Invalid model price override.", Code.InvalidArgument); }
    store.upsertModelPriceOverride({ ownerId, backendId, providerId, modelId, ...settings });
  }
  return { appliedFields: 1, retainedFields: 0 };
}
