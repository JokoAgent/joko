import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { pairedSubscriptionCatalog, subscriptionModelCoveredBy } from "./paired-subscription-catalog.js";

const model = create(contract.ModelDescriptorSchema, { key: { providerId: "subscription", modelId: "chat" }, api: "responses", available: true,
  supportsFastMode: true, supportsTools: true, contextWindowTokens: 32_000n, maximumOutputTokens: 1000n, effortLevels: [{ effortId: "high" }],
  declaredModalities: { input: { values: ["image"] } } });

it("requires the same model with every selectable modality, context, speed, tool and effort", () => {
  expect(subscriptionModelCoveredBy(model, { ...model, maximumOutputTokens: 2000n })).toBe(true);
  for (const other of [{ ...model, contextWindowTokens: 31_000n }, { ...model, effortLevels: [] }, { ...model, supportsFastMode: false },
    { ...model, supportsTools: undefined }, { ...model, declaredModalities: undefined }, { ...model, api: "completions" },
    { ...model, key: create(contract.ModelKeySchema, { modelId: "another" }) }]) expect(subscriptionModelCoveredBy(model, other)).toBe(false);
  expect(subscriptionModelCoveredBy({ ...model, supportsTools: undefined }, { ...model, supportsTools: false })).toBe(false);
});

it("drops retired credentials, malformed proofs, denied subscriptions and changed generations after capture", async () => {
  const provider = { providerId: "subscription", accessKind: "subscription", remoteInvocationEnabled: true, connected: true, models: [model] };
  const catalog = create(contract.GetHostedAgentCatalogResponseSchema, { remoteControlEnabled: true, backends: [{ backendId: "pi", instanceGeneration: 4n,
    providers: [provider, { ...provider, providerId: "withdrawn" }, { ...provider, providerId: "invalid" }, { ...provider, providerId: "byok", accessKind: "apiKey" }] }] });
  const capture = vi.fn(async (_backend: string, id: string) => ({
    fingerprint: id === "invalid" ? "unverified" : "c".repeat(64), assertCurrent() { if (id === "withdrawn") throw new Error("account changed"); }
  }));
  const signal = new AbortController().signal;
  const issued = await pairedSubscriptionCatalog(() => catalog, "owned", capture, signal, () => {});
  expect(issued.backends[0]!.providers.map(row => row.subscriptionFingerprint)).toEqual(["c".repeat(64), "", "", ""]);
  expect(catalog.backends[0]!.providers.every(row => !row.subscriptionFingerprint)).toBe(true);
  expect(capture.mock.calls.map(args => args[1])).toEqual(["subscription", "withdrawn", "invalid"]);
  const replacement = { ...catalog, backends: catalog.backends.map(backend => ({ ...backend, instanceGeneration: 5n })) };
  const read = vi.fn().mockReturnValueOnce(catalog).mockReturnValue(replacement);
  const changed = await pairedSubscriptionCatalog(read, "owned", capture, signal, () => {});
  expect(changed.backends[0]!.providers.every(row => !row.subscriptionFingerprint)).toBe(true);
});
