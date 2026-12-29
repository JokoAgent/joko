import { create, fromBinary, isMessage, toBinary } from "@bufbuild/protobuf";
import { EntityVersionSchema, equalSetupProviderReview, ModelInputModality, OperationMutationSchema, ProviderApiCompatibility, ProviderConfigurationField, ProviderConfigurationSchema, ProviderKind,
  type ProviderConfiguration, type ProviderRuntimeConfiguration, type ProviderRuntimeSupport, type SetupProvider, type SetupProviderCredentialTransferReview } from "@joko/contracts";
import { createSetupMarketOperations, type SetupMarketJournal, type SetupMarketOperations } from "./setup-market-operation.js";
import type { SetupCredentialProgress, SetupCredentialReviews } from "./setup-credential-migration.js";
import { randomUuid } from "./web-crypto.js";

export interface SetupProviderOperation {
  operationId: string;
  itemKey: string;
  name: string;
  provider: ProviderConfiguration;
  expiresAt: number;
}

function providerIdentity(value: ProviderConfiguration | undefined): value is ProviderConfiguration {
  return value !== undefined && isMessage(value, ProviderConfigurationSchema) && /^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(value.providerId)
    && typeof value.displayName === "string" && Boolean(value.displayName.trim());
}

function portableProvider(value: ProviderConfiguration | undefined): value is ProviderConfiguration {
  if (!providerIdentity(value) || value.version || value.geminiImageBackendId !== undefined
    || ![ProviderKind.CUSTOM_ENDPOINT, ProviderKind.API_KEY].includes(value.kind) || !Array.isArray(value.runtimes) || value.runtimes.length === 0) return false;
  const backends = new Set<string>();
  const cleanUrl = (value: string) => {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || /^127\./u.test(url.hostname) || ["localhost", "localhost.", "[::1]", "0.0.0.0", "[::]"].includes(url.hostname)) throw new Error("Non-portable endpoint.");
    return url;
  };
  try {
    return value.runtimes.every(runtime => {
      if (!runtime.backendId || backends.has(runtime.backendId) || runtime.credentialOrigin || runtime.credentialReferenceId
        || runtime.apiKeyEnvironment || runtime.headers.length || !runtime.models.length) return false;
      backends.add(runtime.backendId);
      const { origin } = cleanUrl(runtime.endpoint);
      return (runtime.requestPath === undefined || /^\/(?!\/)[^?#\s]*$/u.test(runtime.requestPath) && new URL(runtime.requestPath, origin).origin === origin)
        && (runtime.modelsEndpoint === undefined || cleanUrl(runtime.modelsEndpoint).origin === origin)
        && runtime.models.every(model => !!model.modelId && !model.inheritedFields.length && model.contextWindowMaxTokens === undefined
          && (model.endpoint === undefined || cleanUrl(model.endpoint).origin === origin));
    });
  } catch {
    return false;
  }
}

export function validSetupProviderOperation(value: unknown): value is SetupProviderOperation {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<SetupProviderOperation>;
  return typeof row.operationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(row.operationId)
    && portableProvider(row.provider) && row.itemKey === row.provider.providerId && row.name === row.provider.displayName
    && Number.isSafeInteger(row.expiresAt) && (!row.provider.enabled || providerSetupCanEnable(row.provider));
}

function providerSetupCanEnable(provider: ProviderConfiguration): boolean {
  return provider.runtimes.every(runtime => runtime.keyless && new URL(runtime.endpoint).protocol === "https:");
}

export function setupProviderMutation({ provider }: SetupProviderOperation) {
  return create(OperationMutationSchema, { payload: { case: "upsertProvider", value: { createOnly: true,
    provider: create(ProviderConfigurationSchema, { ...provider, version: create(EntityVersionSchema, { revision: { value: 0n } }) }) }
  } });
}

export function createSetupProviderOperations(journal: SetupMarketJournal<SetupProviderOperation>) {
  return createSetupMarketOperations(journal, setupProviderMutation, (original, operation) => {
    const result = operation.result?.payload;
    if (result?.case !== "acknowledgement" || !result.value.accepted) throw new Error("The node did not confirm the original Provider setup.");
    return { state: "configured", operationId: original.operationId };
  }, original => Date.now() >= original.expiresAt);
}

export interface SetupProviderPreviewItem {
  id: string;
  name: string;
  status: "existing" | "local" | "nativeSignIn" | "unsupported" | "ready";
}

export interface SetupProviderPreview {
  items: readonly SetupProviderPreviewItem[];
  review(id: string, signal: AbortSignal): Promise<{ provider: ProviderConfiguration; credentialsRequired: boolean; addressChanged: boolean;
    apply(signal: AbortSignal): ReturnType<SetupMarketOperations<SetupProviderOperation>["submit"]>;
    transferCredentials?(signal: AbortSignal): Promise<SetupProviderCredentialProgress>; close(): void }>;
}
export type SetupProviderCredentialProgress = SetupCredentialProgress<SetupProviderCredentialTransferReview>;
export type SetupProviderCredentialReviews = SetupCredentialReviews<SetupProviderCredentialTransferReview>;

export interface SetupProviderDestination {
  ids: ReadonlySet<string>;
  supports(configuration: ProviderConfiguration): boolean;
}

export function setupProviderRuntimeSupported(runtime: ProviderRuntimeConfiguration, support: ProviderRuntimeSupport): boolean {
  const { fields, protocols } = support;
  const supported = (property: ProviderConfigurationField, used: boolean) => !used || fields.includes(property);
  const field = ProviderConfigurationField;
  return protocols.includes(runtime.apiCompatibility)
    && (runtime.supportsDeferredTools !== true || runtime.apiCompatibility === ProviderApiCompatibility.ANTHROPIC_MESSAGES
      && fields.includes(field.DEFERRED_TOOLS))
    && (!runtime.supportsImageGeneration || fields.includes(field.IMAGE_GENERATION)
      && runtime.models.some(model => (model.apiCompatibility ?? runtime.apiCompatibility) === ProviderApiCompatibility.OPENAI_RESPONSES))
    && supported(field.REQUEST_PATH, runtime.requestPath !== undefined)
    && supported(field.MODELS_ENDPOINT, runtime.modelsEndpoint !== undefined)
    && supported(field.KEYLESS, runtime.keyless)
    && supported(field.AUTH_HEADER, runtime.authHeader)
    && runtime.models.every(model => protocols.includes(model.apiCompatibility ?? runtime.apiCompatibility)
      && supported(field.MODEL_LIMITS, model.contextWindowTokens !== 0n || model.maximumOutputTokens !== 0n)
      && supported(field.MODEL_COSTS, [model.inputCostMicrosPerMillion, model.outputCostMicrosPerMillion,
        model.cacheReadCostMicrosPerMillion, model.cacheWriteCostMicrosPerMillion].some(cost => cost !== 0n))
      && supported(field.MODEL_INPUT_MODALITIES, model.inputModalities.includes(ModelInputModality.IMAGE))
      && supported(field.MODEL_THINKING_LEVELS, model.reasoning || model.defaultEffort !== undefined || model.thinkingLevels.length > 0)
      && supported(field.MODEL_SAMPLING, model.sampling !== undefined)
      && supported(field.MODEL_COMPATIBILITY, model.compatibility !== undefined)
      && supported(field.MODEL_FAST_MODE, model.supportsFastMode)
      && supported(field.MODEL_ENDPOINT, model.endpoint !== undefined));
}

export function createSetupProviderPreview(
  entries: readonly SetupProvider[], destination: SetupProviderDestination,
  readSource: (signal: AbortSignal) => Promise<readonly SetupProvider[] | undefined>,
  readDestination: (signal: AbortSignal) => Promise<SetupProviderDestination>,
  operations: SetupMarketOperations<SetupProviderOperation>, assertCurrent: () => void,
  transfer?: (provider: SetupProvider, transferId: string, signal: AbortSignal) => Promise<SetupProviderCredentialProgress>
): SetupProviderPreview {
  const source = new Map<string, SetupProvider>();
  const items = entries.flatMap(entry => {
    const configuration = entry.configuration;
    if (!providerIdentity(configuration) || source.has(configuration.providerId)) return [];
    const id = configuration.providerId;
    source.set(id, entry);
    const status = destination.ids.has(id) ? "existing" : entry.localOnly ? "local" : entry.nativeSignInRequired ? "nativeSignIn"
      : portableProvider(configuration) && destination.supports(configuration) ? "ready" : "unsupported";
    return [{ id, name: configuration.displayName, status } satisfies SetupProviderPreviewItem];
  });
  const expiresAt = Date.now() + 30 * 60_000;
  return { items, async review(id, signal) {
    const original = source.get(id);
    if (!original || items.find(item => item.id === id)?.status !== "ready") throw new Error("The original Provider is unavailable for setup.");
    const configuration = original.configuration!;
    let active = true;
    const current = (signal: AbortSignal) => {
      signal.throwIfAborted(); assertCurrent();
      if (!active || Date.now() >= expiresAt) throw new Error("The Provider preview expired.");
    };
    const requireOriginal = async (signal: AbortSignal) => {
      current(signal);
      const [from, to] = await Promise.all([readSource(signal), readDestination(signal)]);
      current(signal);
      const still = from?.find(entry => entry.configuration?.providerId === id);
      if (!still || !equalSetupProviderReview(original, still) || to.ids.has(id) || !to.supports(configuration)) {
        throw new Error("The original Provider or the receiving configuration changed. Preview the source again.");
      }
    };
    await requireOriginal(signal);
    const { credentialsRequired, addressChanged } = original;
    const provider = fromBinary(ProviderConfigurationSchema, toBinary(ProviderConfigurationSchema, configuration, { writeUnknownFields: false }));
    provider.enabled = configuration.enabled && !credentialsRequired && !addressChanged && providerSetupCanEnable(configuration);
    const transferId = transfer && original.credentialTransferRevision ? randomUuid() : undefined;
    return { provider, credentialsRequired, addressChanged, close: () => { active = false; },
      transferCredentials: transferId && transfer ? async signal => {
        current(signal);
        const progress = await transfer(original, transferId, signal);
        current(signal);
        return progress;
      } : undefined,
      async apply(signal) {
      await requireOriginal(signal);
      return operations.submit({ provider, itemKey: id, name: provider.displayName, expiresAt, operationId: randomUuid() }, signal);
    } };
  } };
}
