import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { Transport } from "@connectrpc/connect";
import {
  GetSnapshotResponseSchema, GitSafetyMode, ModelInputModality, OperationState, ProviderApiCompatibility,
  ProviderConfigurationField, ProviderKind, ProviderModelInheritedField, ProviderRuntimeConfigurationSchema, ProviderRuntimeSupportSchema,
  SnapshotSchema, SubmitOperationRequestSchema, SubmitOperationResponseSchema, type SubmitOperationRequest
} from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { createOrchestratorGateway, mapSnapshot } from "./gateway.js";
import { updateProviderModelMetadata } from "./provider-runtime-draft.js";
import { setupProviderRuntimeSupported } from "./setup-provider-migration.js";

it("round-trips inherited discovery fields through the real Gateway and submits only the edited override", async () => {
  const inheritedFields = [ProviderModelInheritedField.DISPLAY_NAME, ProviderModelInheritedField.CONTEXT_WINDOW,
    ProviderModelInheritedField.MAXIMUM_OUTPUT, ProviderModelInheritedField.INPUT_MODALITIES, ProviderModelInheritedField.MODE];
  const snapshot = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n },
    settings: { auxiliaryText: { revision: { value: 0n }, runtimeRevision: "fixture:0" }, agentResource: {}, collaboration: {},
      gitSafety: { mode: GitSafetyMode.EXISTING_GIT }, modelFavorites: { revision: { value: 0n } },
      providers: [{ providerId: "local", displayName: "Local", kind: ProviderKind.LOCAL_KEYLESS, enabled: true, version: { revision: { value: 5n } },
        runtimes: [{ backendId: "pi", endpoint: "http://127.0.0.1:11434/v1", apiCompatibility: ProviderApiCompatibility.OPENAI_CHAT_COMPLETIONS,
          keyless: true, models: [{ modelId: "same", displayName: "Discovered", mode: "audio_speech", contextWindowTokens: 128_000n, contextWindowMaxTokens: 1_000_000n,
            maximumOutputTokens: 8_000n, inputModalities: [ModelInputModality.TEXT], inheritedFields }] },
          { backendId: "claude-code", endpoint: "http://127.0.0.1:11434/tenant//", apiCompatibility: ProviderApiCompatibility.ANTHROPIC_MESSAGES,
            keyless: true, supportsDeferredTools: true, models: [{ modelId: "chat", displayName: "Chat", inputModalities: [ModelInputModality.TEXT] }] }] }] } });
  const view = mapSnapshot(fromBinary(SnapshotSchema, toBinary(SnapshotSchema, snapshot)));
  const provider = view.settings.providers[0]!;
  expect(provider.runtimes[0]!.models[0]).toMatchObject({ contextWindowTokens: 128_000, contextWindowMaxTokens: 1_000_000,
    mode: "audio_speech", inheritedFields: ["name", "contextWindowTokens", "maximumOutputTokens", "inputModalities", "mode"] });
  const writes: SubmitOperationRequest[] = [];
  const transport = {
    unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
      const message = method.localName === "getSnapshot" ? create(GetSnapshotResponseSchema, { snapshot })
        : method.localName === "submitOperation" ? (() => {
          writes.push(fromBinary(SubmitOperationRequestSchema, toBinary(SubmitOperationRequestSchema, create(SubmitOperationRequestSchema, input))));
          return create(SubmitOperationResponseSchema, { operation: { operationId: input.operationId, connectionId: input.connectionId, state: OperationState.SUCCEEDED } });
        })() : (() => { throw new Error("Optional service unavailable"); })();
      return { stream: false, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
    }),
    stream: vi.fn(async (method: any) => ({ stream: true, service: method.parent, method, header: new Headers(), trailer: new Headers(), message: idleStream() }))
  } as unknown as Transport;
  const gateway = createOrchestratorGateway({ id: "connection", deviceId: "device", serverId: "server", name: "Node", origin: "https://node.invalid" }, "test-key", {}, () => transport);
  await gateway.connect();
  try {
    const withProjectedImageSource = { ...provider, geminiImageBackendId: "pi" };
    await gateway.saveProvider(withProjectedImageSource);
    const updated = { ...provider, runtimes: provider.runtimes.map(runtime => ({ ...runtime,
      ...(runtime.backendId === "claude-code" ? { supportsDeferredTools: false } : {}),
      models: runtime.models.map(model => updateProviderModelMetadata(model, { name: "Owner label" })) })) };
    await gateway.saveProvider(updated);
    const model = (index: number) => {
      const payload = writes[index]!.mutation!.payload;
      if (payload.case !== "upsertProvider") throw new Error("Expected the original Provider mutation");
      return payload.value.provider!.runtimes[0]!.models[0]!;
    };
    expect(model(0).inheritedFields).toEqual(inheritedFields);
    expect(model(0).mode).toBe("audio_speech");
    expect(model(1)).toMatchObject({ displayName: "Owner label", contextWindowTokens: 128_000n,
      inheritedFields: inheritedFields.filter(field => field !== ProviderModelInheritedField.DISPLAY_NAME) });
    expect(model(1).contextWindowMaxTokens).toBeUndefined();
    expect(model(1).mode).toBe("audio_speech");
    const first = writes[0]!.mutation!.payload;
    expect(first.case === "upsertProvider" && first.value.provider?.runtimes.map(runtime => runtime.supportsDeferredTools)).toEqual([undefined, true]);
    expect(first.case === "upsertProvider" && first.value.provider?.runtimes[1]?.endpoint).toBe("http://127.0.0.1:11434/tenant//");
    const second = writes[1]!.mutation!.payload;
    expect(second.case === "upsertProvider" && second.value.provider?.runtimes[1]?.supportsDeferredTools).toBe(false);
    expect(first.case === "upsertProvider" && first.value.geminiImageBackendId).toBeUndefined();
    await gateway.saveProvider({ ...updated, geminiImageBackendSelection: "pi" });
    const explicit = writes[2]!.mutation!.payload;
    expect(explicit.case === "upsertProvider" && explicit.value.geminiImageBackendId).toBe("pi");
  } finally { gateway.disconnect(); }
});

it("requires an opted-in Provider's receiving Backend to support deferred tools on Messages", () => {
  const runtime = create(ProviderRuntimeConfigurationSchema, { apiCompatibility: ProviderApiCompatibility.ANTHROPIC_MESSAGES, supportsDeferredTools: true });
  const support = create(ProviderRuntimeSupportSchema, { protocols: [ProviderApiCompatibility.ANTHROPIC_MESSAGES, ProviderApiCompatibility.OPENAI_RESPONSES] });
  expect(setupProviderRuntimeSupported(runtime, support)).toBe(false);
  expect(setupProviderRuntimeSupported({ ...runtime, supportsDeferredTools: undefined }, support)).toBe(true);
  support.fields.push(ProviderConfigurationField.DEFERRED_TOOLS);
  expect(setupProviderRuntimeSupported(runtime, support)).toBe(true);
  expect(setupProviderRuntimeSupported({ ...runtime, apiCompatibility: ProviderApiCompatibility.OPENAI_RESPONSES }, support)).toBe(false);
});

async function* idleStream(): AsyncGenerator<never> { await new Promise<never>(() => undefined); }
