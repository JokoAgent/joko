import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ModelDescriptorSchema, ModelPriceOverrideValuesSchema, ModelReferenceTariffSchema, UsageSchema } from "@joko/contracts";
import { catalogModelReferencePricing, modelTokenPricesAt, type BackendDescriptor, type ProviderModel } from "@joko/core";
import { OperationalStore } from "@joko/store";
import { describe, expect, it } from "vitest";
import { toProtoModelDescriptor, toProtoUsage } from "./proto-mapper.js";
import { fromProtoModelReferenceTariff, fromProtoModelTokenPrices, toProtoModelPriceOverrideValues } from "./model-pricing-projection.js";

const model: ProviderModel = { providerId: "official", modelId: "claude-opus-5-5", displayName: "Opus", api: "anthropic-messages",
  contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true, thinkingLevels: [], cost: {} };

describe("reference price contract", () => {
  it("reopens missing paired tariff fields without inventing free rates or accepting malformed prices", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-paired-tariffs-"));
    const path = join(root, "store.db");
    const source = create(ModelReferenceTariffSchema, { currencyCode: "USD", variant: "standard",
      inputCostMicrosPerMillion: 0n, outputCostMicrosPerMillion: 4_500_000n,
      effectiveFrom: "2025-01-01", verifiedAt: "2025-06-01", sourceUrl: "https://example.test/pricing" });
    const tariff = fromProtoModelReferenceTariff(fromBinary(ModelReferenceTariffSchema, toBinary(ModelReferenceTariffSchema, source)));
    const remote: ProviderModel = { ...model, cost: fromProtoModelTokenPrices(source),
      pricing: { source: "providerReference", currencyCode: "USD", tariffs: [tariff] } };
    const backend: BackendDescriptor = { id: "paired", adapterKind: "native", instanceGeneration: 1, displayName: "Paired", version: "1",
      health: "healthy", installationState: "installed", authenticationState: "authenticated", capabilities: new Map(),
      models: [remote], tools: [], diagnostics: [] };
    const verify = (saved: ProviderModel) => {
      const binary = toBinary(ModelDescriptorSchema, create(ModelDescriptorSchema, toProtoModelDescriptor("paired", saved)));
      const restored = fromBinary(ModelDescriptorSchema, binary);
      expect(restored.referenceTariffs?.values).toEqual([source]);
      expect(restored.cacheReadCostMicrosPerMillion).toBeUndefined();
      expect(modelTokenPricesAt(saved, { at: Date.UTC(2026, 9, 29), inputTokens: 25 })?.cost).toEqual({ input: 0, output: 4.5 });
      expect(saved.cost).not.toHaveProperty("cacheWrite1h");
    };
    let store = new OperationalStore(path);
    try {
      verify(store.upsertBackend(backend).descriptor.models[0]!);
      store.close();
      const previous = new DatabaseSync(path);
      try {
        const row = previous.prepare("SELECT models_json FROM backends WHERE id = ?").get("paired")!;
        expect(JSON.parse(String(row["models_json"]))[0].pricing.tariffs[0]).not.toHaveProperty("maxInputTokens");
        const legacy = JSON.stringify([remote], (_key, value) => value === undefined ? null : value);
        previous.prepare("UPDATE backends SET models_json = ? WHERE id = ?").run(legacy, "paired");
      } finally { previous.close(); }
      store = new OperationalStore(path);
      verify(store.getBackend("paired").descriptor.models[0]!);
      verify(store.listBackends()[0]!.descriptor.models[0]!);
      for (const invalid of ["", "0", false, -1, Number.MAX_SAFE_INTEGER, Number.NaN]) {
        const changed = { ...remote, pricing: { ...remote.pricing!, tariffs: [{ ...tariff,
          cost: { ...tariff.cost, cacheWrite1h: invalid as number } }] } };
        const stored = store.upsertBackend({ ...backend, models: [changed] }).descriptor.models[0]!;
        expect(() => toProtoModelDescriptor("paired", stored)).toThrow("outside the supported range");
      }
    } finally { store.close(); await rm(root, { force: true, recursive: true }); }
  });

  it("preserves inherited, cleared and explicit zero override fields over the wire", () => {
    const value = toProtoModelPriceOverrideValues({ input: 0, cacheRead: null });
    const decoded = fromBinary(ModelPriceOverrideValuesSchema, toBinary(ModelPriceOverrideValuesSchema, value));
    expect(decoded).toMatchObject({ inputCostMicrosPerMillion: 0n, clearCacheRead: true, clearCacheWrite: false });
    expect(decoded.currency).toBeUndefined();
    expect(decoded.outputCostMicrosPerMillion).toBeUndefined();
    expect(decoded.cacheReadCostMicrosPerMillion).toBeUndefined();
  });
  it("retains request-time pricing facts in the usage wire contract", () => {
    const value = toProtoUsage({ inputTokens: 10, outputTokens: 1, cacheReadTokens: 4, cacheWriteTokens: 6, totalTokens: 21, cost: 0,
      pricingContext: { inputTokens: 20, requestedAt: Date.UTC(2026, 9, 29), fastMode: true, cacheWrite1hTokens: 3 } });
    expect(fromBinary(UsageSchema, toBinary(UsageSchema, value)).pricingContext).toMatchObject({
      inputTokens: 20n, speed: "fast", cacheWrite1hTokens: 3n, requestedAt: { seconds: BigInt(Date.UTC(2026, 9, 29) / 1000), nanos: 0 }
    });
  });
  it("round trips unknown and free fields independently", () => {
    const wire = create(ModelDescriptorSchema, toProtoModelDescriptor("backend", { ...model, cost: { cacheRead: 0 }, pricing: { source: "upstream", currencyCode: "USD" } }));
    const decoded = fromBinary(ModelDescriptorSchema, toBinary(ModelDescriptorSchema, wire));
    expect(decoded.inputCostMicrosPerMillion).toBeUndefined();
    expect(decoded.outputCostMicrosPerMillion).toBeUndefined();
    expect(decoded.cacheReadCostMicrosPerMillion).toBe(0n);
    expect(fromProtoModelTokenPrices(decoded)).toMatchObject({ input: undefined, output: undefined, cacheRead: 0, cacheWrite: undefined });
  });

  it("keeps complete tariffs through the same projection used by remote and shared sources", () => {
    const original = { ...model, pricing: catalogModelReferencePricing(model.modelId) };
    const wire = create(ModelDescriptorSchema, toProtoModelDescriptor("backend", original));
    const decoded = fromBinary(ModelDescriptorSchema, toBinary(ModelDescriptorSchema, wire));
    const tariffs = decoded.referenceTariffs!.values.map(fromProtoModelReferenceTariff);
    expect(tariffs).toEqual(original.pricing!.tariffs);
    const remote = { ...model, cost: fromProtoModelTokenPrices(decoded), pricing: { ...original.pricing!, tariffs } };
    expect(modelTokenPricesAt(remote, { at: Date.UTC(2026, 9, 29), fastMode: true, cacheWriteTtl: "1h" })?.cost.cacheWrite).toBe(16);
  });

  it("preserves an explicit tariff withdrawal separately from absent metadata", () => {
    const absent = fromBinary(ModelDescriptorSchema, toBinary(ModelDescriptorSchema, toProtoModelDescriptor("backend", model)));
    const withdrawn = fromBinary(ModelDescriptorSchema, toBinary(ModelDescriptorSchema, toProtoModelDescriptor("backend", {
      ...model, cost: { input: 4, output: 20 }, pricing: { source: "providerReference", currencyCode: "USD", tariffs: [] }
    })));
    expect(absent.referenceTariffs).toBeUndefined();
    expect(withdrawn.referenceTariffs?.values).toEqual([]);
    expect(withdrawn.inputCostMicrosPerMillion).toBeUndefined();
  });
});
