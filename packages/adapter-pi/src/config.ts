import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import type { ModelTokenPrices, PermissionMode, PolicySubjectKind, ProviderModel } from "@joko/core";
import { isSameOriginModelEndpoint, providerRouteReferencePricing } from "@joko/core";
import { piError } from "./errors.js";
import { defaultWorkingContextForPiModel } from "./model-catalog-additions.js";
import { isManagedChatModel, isManagedSpeechModel } from "./model-purpose.js";
import { copilotClientHeaders, copilotModelsUrl } from "./copilot-account.js";

export type PiSupportedApi =
  | "anthropic-messages"
  | "openai-responses"
  | "openai-completions"
  | "google-generative-ai";

/** Host-owned discovery facts. Undefined inherits; false, null and [] replace. */
export interface PiModelDiscoveryMetadata {
  /** Inference endpoint that produced this model's Magpie identity. */
  readonly magpieBaseUrl?: string;
  readonly tokenQuote?: { readonly baseUrl: string; readonly prices: ModelTokenPrices };
  readonly mode?: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly contextWindowMax?: number;
  readonly maxOutputTokens?: number;
  readonly description?: string;
  readonly nativeApi?: PiSupportedApi | null;
  readonly inputModalities?: readonly string[];
  readonly outputModalities?: readonly string[];
  readonly efforts?: readonly string[];
  readonly reasoningOffEffort?: "none";
  readonly defaultEffort?: string | null;
  readonly supportsImages?: boolean;
  readonly supportsAudioInput?: boolean;
  readonly supportsReasoning?: boolean;
  readonly supportsTools?: boolean;
  readonly supportsFastMode?: boolean;
}

export const PI_EDITABLE_MODEL_METADATA_FIELDS = [
  "name", "contextWindow", "maxTokens", "input", "reasoning", "thinkingLevelMap", "supportsFastMode", "supportsTools", "mode"
] as const;
export const PI_MODEL_METADATA_FIELDS = [
  ...PI_EDITABLE_MODEL_METADATA_FIELDS, "description", "defaultEffort", "referenceApi", "declaredOutputModalities", "contextWindowMax"
] as const;
export type PiModelMetadataField = typeof PI_MODEL_METADATA_FIELDS[number];

export interface PiManagedModel {
  readonly id: string;
  /** Host-owned purpose; never interpreted as a native chat wire protocol. */
  readonly mode?: string;
  /** Joko-owned identity used to merge route-specific copies in settings. */
  readonly logicalId?: string;
  readonly name?: string;
  /** Product metadata; never passed to the native model configuration. */
  readonly description?: string;
  readonly defaultEffort?: string;
  readonly displayThinkingLevels?: readonly string[];
  readonly referenceApi?: PiSupportedApi;
  readonly declaredOutputModalities?: readonly string[];
  readonly declaredInputModalities?: readonly string[];
  readonly discoveredMetadata?: PiModelDiscoveryMetadata;
  readonly metadataOverrides?: readonly PiModelMetadataField[];
  /** Host-owned catalog selection. The native process receives the resolved protocol and endpoint. */
  readonly catalogInterfaceId?: string;
  readonly api?: PiSupportedApi;
  readonly baseUrl?: string;
  readonly reasoning?: boolean;
  /** Explicit BYOM declaration; never inferred from an arbitrary endpoint. */
  readonly supportsFastMode?: boolean;
  /** Host-owned tool-call support metadata; stripped from Pi's models.json. */
  readonly supportsTools?: boolean;
  /** Host-owned picker default; stripped from Pi's models.json. */
  readonly defaultVisible?: boolean;
  readonly thinkingLevelMap?: Readonly<Record<string, string | null>>;
  readonly input?: readonly ("text" | "image")[];
  readonly contextWindow?: number;
  readonly contextWindowMax?: number;
  readonly maxTokens?: number;
  readonly contextWindowSource?: "declared" | "estimated";
  readonly maxOutputTokensSource?: "declared" | "estimated";
  readonly cost?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
  };
  readonly compat?: Readonly<Record<string, unknown>>;
  readonly samplingParams?: Readonly<Record<string, unknown>>;
}

export interface PiManagedProvider {
  readonly id: string;
  /** Public billing product selected by the owner, independent of the account ID. */
  readonly catalogPresetId?: string;
  readonly baseUrl?: string;
  /** Host route used to qualify pricing. The native models.json has no request-path field. */
  readonly requestPath?: string;
  readonly api?: PiSupportedApi;
  /** Name only. The secret value is supplied to the child through the managed credential channel. */
  readonly apiKeyEnv?: string;
  /** For local servers that require only an auth-presence marker. */
  readonly keyless?: boolean;
  readonly authHeader?: boolean;
  readonly headers?: Readonly<Record<string, { readonly env: string }>>;
  readonly models: readonly PiManagedModel[];
  readonly modelOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly compat?: Readonly<Record<string, unknown>>;
}

export interface PiManagedSettings {
  readonly compaction?: {
    readonly enabled?: boolean;
    readonly reserveTokens?: number;
    readonly keepRecentTokens?: number;
    /** Joko-owned relative trigger; the Adapter evaluates it against the active model window. */
    readonly thresholdPercent?: number;
  };
  readonly retry?: {
    readonly enabled?: boolean;
    readonly maxRetries?: number;
    readonly baseDelayMs?: number;
    readonly provider?: {
      readonly timeoutMs?: number;
      readonly maxRetries?: number;
      readonly maxRetryDelayMs?: number;
    };
  };
  readonly steeringMode?: "all" | "one-at-a-time";
  readonly followUpMode?: "all" | "one-at-a-time";
  readonly images?: {
    readonly autoResize?: boolean;
    readonly blockImages?: boolean;
  };
  readonly defaultTools?: readonly string[];
}

/**
 * Compatibility ceiling for routes that do not publish an authoritative
 * output limit. Pi still clamps every request to the remaining context window.
 */
export function piModelOutputTokenLimit(
  explicitLimit: number | undefined,
  contextWindow: number | undefined
): number {
  if (explicitLimit !== undefined && Number.isSafeInteger(explicitLimit) && explicitLimit > 0) {
    return explicitLimit;
  }
  return contextWindow !== undefined && Number.isSafeInteger(contextWindow) && contextWindow > 0
    ? Math.min(contextWindow, 65_536)
    : 65_536;
}

export interface PiRuntimeControl {
  readonly generation: number;
  readonly policyGeneration: number;
  readonly permissionMode: PermissionMode;
  readonly planMode: boolean;
  readonly fastMode: boolean;
  readonly fastModeRoute?: { readonly providerId: string; readonly modelId: string };
  readonly approvedRoots: readonly PiApprovedRoot[];
  readonly runtimePolicy: "standard" | "review_read_only";
  readonly writtenAt: string;
}

export interface PiApprovedRoot {
  readonly path: string;
  readonly access: "read_only" | "read_write";
}

export interface PiMcpToolDescriptor {
  readonly serverId: string;
  readonly name: string;
  /** Optional service-owned direct Pi tool name. User MCP servers never set it. */
  readonly runtimeName?: string;
  /** Capability-neutral policy subject supplied by the service-owned Provider. */
  readonly policySubject?: PolicySubjectKind;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Exact provider declaration retained for standard MCP facades. The Pi
   * runtime never interprets this schema as result or Artifact authority. */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** Service-owned policy hint. Only an explicit false is treated as read-only. */
  readonly requiresPermission: boolean;
  /** Owner assistance can only originate in the authenticated native root turn. */
  readonly requiresNativeRoot?: true;
  readonly nativeRootActions?: readonly string[];
  readonly nativeRootRemoteSessionActions?: readonly string[];
  /** Reintroduce a newly authorized, scoped tool on this Pi generation only. */
  readonly activateOnGrant?: true;
  /** Hint for Claude Code MCP tool search to load the tool eagerly. */
  readonly alwaysLoad?: true;
}

export interface PiMcpBridgeDescriptor {
  readonly endpoint: string;
  readonly generation: number;
  readonly sessionId: string;
  readonly targetId: string;
  readonly tools: readonly PiMcpToolDescriptor[];
  /**
   * Credential-free routing metadata for the host-owned native-auth lease
   * channel. The bearer stays in the process environment and is never written
   * into this descriptor.
   */
  readonly nativeAuthLease?: {
    readonly endpoint: string;
    readonly catalogGeneration: number;
    readonly providerIds: readonly string[];
    readonly authenticatedProviderIds: readonly string[];
  };
}

export interface ManagedCatalogResult {
  readonly models: readonly ProviderModel[];
  readonly keylessEnvironment: Readonly<Record<string, string>>;
  readonly secretEnvironmentNames: readonly string[];
}

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MODEL_ID = /^\S{1,256}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const PI_CANONICAL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const PI_AUTO_COMPACTION_THRESHOLD_PERCENT_DEFAULT = 75;
export const PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MINIMUM = 50;
export const PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MAXIMUM = 95;

/**
 * Return Pi's supported thinking levels while omitting selectable effort for
 * models that do not support reasoning.
 */
export function supportedPiThinkingLevels(
  reasoning: boolean | undefined,
  thinkingLevelMap?: Readonly<Record<string, string | null>>
): readonly string[] {
  if (reasoning !== true) return [];
  return PI_CANONICAL_THINKING_LEVELS.filter((level) => {
    const mapped = thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/** Keep the untrusted RPC projection ordered and inside Pi's public enum. */
export function canonicalPiThinkingLevels(levels: readonly unknown[]): readonly string[] {
  const available = new Set(levels.filter((level): level is string => typeof level === "string"));
  return PI_CANONICAL_THINKING_LEVELS.filter((level) => available.has(level));
}

export async function provisionManagedCatalog(
  agentHome: string,
  providers: readonly PiManagedProvider[],
  settings: PiManagedSettings = {}
): Promise<ManagedCatalogResult> {
  assertAbsoluteManagedPath(agentHome, "agent home");
  validateSettings(settings);
  await mkdir(agentHome, { recursive: true }).catch((error) => {
    throw asProvisionError(error, "PI_AGENT_HOME_CREATE_FAILED", "Failed to create managed Pi Agent Home");
  });
  const agentHomeInfo = await lstat(agentHome).catch((error) => {
    throw asProvisionError(error, "PI_AGENT_HOME_INSPECT_FAILED", "Failed to inspect managed Pi Agent Home");
  });
  if (!agentHomeInfo.isDirectory() || agentHomeInfo.isSymbolicLink()) {
    throw piError("PI_AGENT_HOME_UNSAFE", "Managed Pi Agent Home must be a regular directory, not a symlink or junction", "provision");
  }
  const canonicalAgentHome = await realpath(agentHome).catch((error) => {
    throw asProvisionError(error, "PI_AGENT_HOME_RESOLUTION_FAILED", "Failed to resolve managed Pi Agent Home");
  });
  if (!sameManagedPath(canonicalAgentHome, agentHome)) {
    throw piError("PI_AGENT_HOME_ALIAS_DENIED", "Managed Pi Agent Home contains a path alias or parent junction", "provision", {
      recovery: "Use the canonical service-owned Agent Home path."
    });
  }
  await Promise.all([
    mkdir(join(agentHome, "runtime"), { recursive: true }),
    mkdir(join(agentHome, "managed"), { recursive: true })
  ]);

  const providerObject: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const coreModels: ProviderModel[] = [];
  const keylessEnvironment: Record<string, string> = {};
  const secretEnvironmentNames = new Set<string>();
  const providerIds = new Set<string>();
  const keylessNames = new Set<string>();
  const secretEnvironmentOwners = new Map<string, string>();

  for (const provider of providers) {
    validatePiManagedProvider(provider);
    if (providerIds.has(provider.id)) throw piError("PI_MODEL_DUPLICATE_PROVIDER", `Duplicate provider '${provider.id}'`, "provision");
    providerIds.add(provider.id);
    const chatModels = provider.models.filter(isManagedChatModel);
    if (chatModels.length === 0) continue;
    for (const name of providerCredentialEnvironmentNames(provider)) {
      const owner = secretEnvironmentOwners.get(name);
      if (owner !== undefined && owner !== provider.id) {
        throw piError(
          "PI_MODEL_AUTH_ENV_COLLISION",
          `Provider '${provider.id}' reuses credential environment name '${name}' owned by Provider '${owner}'`,
          "provision"
        );
      }
      secretEnvironmentOwners.set(name, provider.id);
    }
    const apiKeyEnv = provider.apiKeyEnv ?? (provider.keyless ? keylessEnvName(provider.id) : undefined);
    if (apiKeyEnv) {
      assertEnvironmentName(apiKeyEnv);
      if (provider.keyless && !provider.apiKeyEnv) {
        if (keylessNames.has(apiKeyEnv) || secretEnvironmentNames.has(apiKeyEnv)) {
          throw piError("PI_MODEL_KEYLESS_ENV_COLLISION", `Provider '${provider.id}' collides on managed keyless environment name '${apiKeyEnv}'`, "provision");
        }
        keylessNames.add(apiKeyEnv);
        keylessEnvironment[apiKeyEnv] = "joko-local-provider";
      }
      else {
        if (keylessNames.has(apiKeyEnv)) {
          throw piError("PI_MODEL_AUTH_ENV_COLLISION", `Provider '${provider.id}' reuses managed keyless environment name '${apiKeyEnv}'`, "provision");
        }
        secretEnvironmentNames.add(apiKeyEnv);
      }
    }
    const headers: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [name, reference] of Object.entries(provider.headers ?? {})) {
      assertHeaderName(name);
      if (!isPlainObject(reference) || typeof reference.env !== "string") {
        throw piError("PI_MODEL_INVALID_HEADER_REFERENCE", `Provider '${provider.id}' header '${name}' has an invalid environment reference`, "provision");
      }
      assertEnvironmentName(reference.env);
      if (keylessNames.has(reference.env)) {
        throw piError("PI_MODEL_AUTH_ENV_COLLISION", `Provider '${provider.id}' header reuses managed keyless environment name '${reference.env}'`, "provision");
      }
      headers[name] = `$${reference.env}`;
      secretEnvironmentNames.add(reference.env);
    }

    providerObject[provider.id] = compactObject({
      baseUrl: provider.baseUrl,
      api: provider.api,
      apiKey: apiKeyEnv ? `$${apiKeyEnv}` : undefined,
      authHeader: provider.authHeader,
      headers: Object.keys(headers).length === 0 ? undefined : headers,
      compat: provider.compat,
      models: chatModels.map(model => managedPiModelConfiguration(provider, model)),
      modelOverrides: materializeModelOverrides(provider.modelOverrides, secretEnvironmentNames)
    });

    for (const model of chatModels) coreModels.push(piProviderModel(provider, model));
  }

  const managedSettings = compactObject({
    defaultProjectTrust: "never",
    enableInstallTelemetry: false,
    enableAnalytics: false,
    modelThinkingLevels: Object.fromEntries(coreModels.filter(model => model.defaultEffort !== undefined)
      .map(model => [`${model.providerId}/${model.modelId}`, model.defaultEffort])),
    // Pi exposes only an absolute reserveTokens setting and does not provide an
    // RPC setter for it. A single absolute reserve cannot represent the same
    // percentage across model switches, so leave native threshold compaction at
    // the context boundary (while retaining its overflow recovery) and let the
    // Adapter enforce the relative threshold against the active model window.
    compaction: compactObject({
      enabled: settings.compaction?.enabled,
      reserveTokens: 0,
      keepRecentTokens: settings.compaction?.keepRecentTokens
    }),
    retry: settings.retry,
    steeringMode: settings.steeringMode ?? "one-at-a-time",
    followUpMode: settings.followUpMode ?? "one-at-a-time",
    images: settings.images,
    defaultTools: settings.defaultTools
  });

  await Promise.all([
    atomicWriteJson(join(agentHome, "models.json"), { providers: providerObject }),
    atomicWriteJson(join(agentHome, "settings.json"), managedSettings)
  ]);
  return { models: coreModels, keylessEnvironment, secretEnvironmentNames: [...secretEnvironmentNames].sort() };
}

export async function writeRuntimeControl(path: string, control: Omit<PiRuntimeControl, "writtenAt">, ssh = false): Promise<void> {
  if (!Number.isSafeInteger(control.generation) || control.generation < 0) {
    throw piError("PI_CONTROL_INVALID_GENERATION", "Pi runtime control generation must be a non-negative safe integer", "provision");
  }
  if (!Number.isSafeInteger(control.policyGeneration) || control.policyGeneration < 0) {
    throw piError("PI_CONTROL_INVALID_POLICY_GENERATION", "Pi runtime policy generation must be a non-negative safe integer", "provision");
  }
  if (!(["ask", "acceptEdits", "auto", "bypassPermissions"] as const).includes(control.permissionMode)) {
    throw piError("PI_CONTROL_INVALID_PERMISSION", "Pi runtime control contains an invalid permission mode", "provision");
  }
  if (typeof control.planMode !== "boolean" || typeof control.fastMode !== "boolean") {
    throw piError("PI_CONTROL_INVALID_MODE", "Pi runtime control contains an invalid Plan or Fast Mode value", "provision");
  }
  if (control.runtimePolicy !== "standard" && control.runtimePolicy !== "review_read_only") {
    throw piError("PI_CONTROL_INVALID_RUNTIME_POLICY", "Pi runtime control contains an invalid immutable runtime policy", "provision");
  }
  const seenRoots = new Set<string>();
  for (const root of control.approvedRoots) {
    if (ssh ? !posix.isAbsolute(root.path) || posix.resolve(root.path) !== root.path || root.path === "/"
      || /[\p{C}\\]/u.test(root.path) : !isAbsolute(root.path) || resolve(root.path) !== root.path) {
      throw piError("PI_CONTROL_INVALID_ROOT", "Pi runtime control contains a non-canonical approved root", "provision");
    }
    if (root.access !== "read_only" && root.access !== "read_write") {
      throw piError("PI_CONTROL_INVALID_ROOT_ACCESS", "Pi runtime control contains an invalid root access level", "provision");
    }
    const key = !ssh && process.platform === "win32" ? root.path.toLowerCase() : root.path;
    if (seenRoots.has(key)) throw piError("PI_CONTROL_DUPLICATE_ROOT", "Pi runtime control contains a duplicate approved root", "provision");
    seenRoots.add(key);
  }
  // This engine does not advertise edit-only approval. Match the native
  // reference's strict Ask normalization instead of widening it into Auto.
  await atomicWriteJson(path, { ...control, permissionMode: control.permissionMode === "acceptEdits" ? "ask" : control.permissionMode, writtenAt: new Date().toISOString() } satisfies PiRuntimeControl);
}

export async function writeMcpDescriptor(path: string, descriptor: PiMcpBridgeDescriptor): Promise<void> {
  validateMcpEndpoint(descriptor.endpoint);
  if (!Number.isSafeInteger(descriptor.generation) || descriptor.generation < 0) {
    throw piError("PI_MCP_INVALID_GENERATION", "MCP descriptor generation must be a non-negative safe integer", "provision");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(descriptor.sessionId) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(descriptor.targetId)) {
    throw piError("PI_MCP_INVALID_SCOPE", "MCP descriptor contains an invalid product Session or Target scope", "provision");
  }
  if (descriptor.nativeAuthLease !== undefined) {
    validateMcpEndpoint(descriptor.nativeAuthLease.endpoint);
    if (!Number.isSafeInteger(descriptor.nativeAuthLease.catalogGeneration) || descriptor.nativeAuthLease.catalogGeneration < 0) {
      throw piError("PI_NATIVE_AUTH_INVALID_GENERATION", "Native auth lease catalog generation is invalid", "provision");
    }
    const providerIds = new Set<string>();
    for (const providerId of descriptor.nativeAuthLease.providerIds) {
      if (!PROVIDER_ID.test(providerId) || providerIds.has(providerId)) {
        throw piError("PI_NATIVE_AUTH_INVALID_PROVIDER", "Native auth lease Provider allowlist is invalid", "provision");
      }
      providerIds.add(providerId);
    }
    const authenticatedProviderIds = new Set<string>();
    for (const providerId of descriptor.nativeAuthLease.authenticatedProviderIds) {
      if (!providerIds.has(providerId) || authenticatedProviderIds.has(providerId)) {
        throw piError("PI_NATIVE_AUTH_INVALID_PROVIDER", "Native auth lease authenticated Provider allowlist is invalid", "provision");
      }
      authenticatedProviderIds.add(providerId);
    }
  }
  const seen = new Set<string>();
  for (const tool of descriptor.tools) {
    if (!PROVIDER_ID.test(tool.serverId)) throw piError("PI_MCP_INVALID_SERVER", `Invalid MCP server id '${tool.serverId}'`, "provision");
    if (!TOOL_NAME.test(tool.name)) throw piError("PI_MCP_INVALID_TOOL", `Invalid MCP tool name '${tool.name}'`, "provision");
    if (tool.runtimeName !== undefined && !TOOL_NAME.test(tool.runtimeName)) {
      throw piError("PI_MCP_INVALID_TOOL", `Invalid managed runtime tool name '${tool.runtimeName}'`, "provision");
    }
    if (tool.policySubject !== undefined && !POLICY_SUBJECTS.has(tool.policySubject)) {
      throw piError("PI_MCP_INVALID_POLICY_SUBJECT", `MCP tool '${tool.name}' has an invalid policy subject`, "provision");
    }
    const fullName = tool.runtimeName ?? `mcp__${tool.serverId}__${tool.name}`;
    if (seen.has(fullName)) throw piError("PI_MCP_DUPLICATE_TOOL", `Duplicate MCP tool '${fullName}'`, "provision");
    seen.add(fullName);
    if (!isPlainObject(tool.inputSchema)) throw piError("PI_MCP_INVALID_SCHEMA", `MCP tool '${fullName}' has an invalid input schema`, "provision");
    if (tool.outputSchema !== undefined && (
      !isPlainObject(tool.outputSchema) || tool.outputSchema["type"] !== "object"
    )) {
      throw piError("PI_MCP_INVALID_SCHEMA", `MCP tool '${fullName}' has an invalid output schema`, "provision");
    }
    if (typeof tool.requiresPermission !== "boolean") {
      throw piError("PI_MCP_INVALID_PERMISSION_HINT", `MCP tool '${fullName}' has an invalid permission hint`, "provision");
    }
    for (const actions of [tool.nativeRootActions, tool.nativeRootRemoteSessionActions]) {
      if (actions !== undefined && (!Array.isArray(actions) || !actions.length || actions.length > 128
        || actions.some(name => typeof name !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/u.test(name)))) {
        throw piError("PI_MCP_INVALID_ROOT_HINT", "Invalid native root tool actions", "provision");
      }
    }
    if (tool.requiresNativeRoot !== undefined && tool.requiresNativeRoot !== true) throw piError("PI_MCP_INVALID_ROOT_HINT", "Invalid native root tool requirement", "provision");
    if (tool.activateOnGrant !== undefined && (tool.activateOnGrant !== true || tool.runtimeName !== undefined || tool.policySubject !== "mcp")) {
      throw piError("PI_MCP_INVALID_TOOL", "Invalid activation of a newly approved MCP tool", "provision");
    }
    if (tool.alwaysLoad !== undefined && tool.alwaysLoad !== true) throw piError("PI_MCP_INVALID_ROOT_HINT", "Invalid always-load tool hint", "provision");
  }
  await atomicWriteJson(path, descriptor);
}

const POLICY_SUBJECTS = new Set<PolicySubjectKind>([
  "file_read", "file_write", "command", "network", "mcp", "browser", "resource", "extra_directory"
]);

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value, null, 2);
  } catch (error) {
    throw piError("PI_CONFIG_SERIALIZE_FAILED", "Failed to serialize managed Pi configuration", "provision", { cause: error });
  }
  if (serialized === undefined) throw piError("PI_CONFIG_SERIALIZE_FAILED", "Managed Pi configuration is not JSON serializable", "provision");
  await atomicWriteFile(path, `${serialized}\n`);
}

export async function atomicWriteFile(path: string, value: string | Uint8Array): Promise<void> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true });
  const temporary = join(parent, `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, value, { mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600).catch(() => undefined);
    await rename(temporary, path);
    await chmod(path, 0o600).catch(() => undefined);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw piError("PI_CONFIG_WRITE_FAILED", `Failed to atomically write managed Pi file '${path}'`, "provision", {
      recovery: "Ensure the Orchestrator service account owns and can write the managed Pi Agent Home.",
      cause: error
    });
  }
}

export function assertAbsoluteManagedPath(path: string, label: string): void {
  if (!isAbsolute(path) || resolve(path) !== path) {
    throw piError("PI_INVALID_MANAGED_PATH", `${label} must be a normalized absolute path`, "provision");
  }
}

export function validateMcpEndpoint(endpoint: string): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch (error) {
    throw piError("PI_MCP_INVALID_ENDPOINT", "MCP bridge endpoint is not a valid URL", "provision", { cause: error });
  }
  if (url.username || url.password || url.hash) {
    throw piError("PI_MCP_UNSAFE_ENDPOINT", "MCP bridge endpoint must not contain credentials or a fragment", "provision");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1" || url.hostname === "localhost";
  if (url.search || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw piError("PI_MCP_UNSAFE_ENDPOINT", "MCP bridge must use HTTPS or an HTTP loopback endpoint", "provision");
  }
}

export function validatePiManagedProvider(provider: PiManagedProvider): void {
  if (!hasPlainObjectPrototype(provider)) throw piError("PI_MODEL_INVALID_PROVIDER", "Managed provider must be a plain object", "provision");
  if (!PROVIDER_ID.test(provider.id)) throw piError("PI_MODEL_INVALID_PROVIDER", `Invalid provider id '${provider.id}'`, "provision");
  if (provider.api !== undefined && !["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai"].includes(provider.api)) {
    throw piError("PI_MODEL_INVALID_API", `Provider '${provider.id}' has an invalid API type`, "provision");
  }
  if (provider.apiKeyEnv && provider.keyless) {
    throw piError("PI_MODEL_AMBIGUOUS_AUTH", `Provider '${provider.id}' cannot set both apiKeyEnv and keyless`, "provision");
  }
  if (provider.baseUrl) {
    let url: URL;
    try {
      url = new URL(provider.baseUrl);
    } catch (error) {
      throw piError("PI_MODEL_INVALID_BASE_URL", `Provider '${provider.id}' has an invalid base URL`, "provision", { cause: error });
    }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash || url.search) {
      throw piError("PI_MODEL_UNSAFE_BASE_URL", `Provider '${provider.id}' base URL must be HTTP(S) without embedded credentials`, "provision");
    }
    const loopback = isLoopbackHostname(url.hostname);
    const overrideHeaders = Object.values(provider.modelOverrides ?? {}).some(
      (override) => isPlainObject(override) && override.headers !== undefined
    );
    const explicitlyCredentialFree = provider.keyless === true &&
      provider.apiKeyEnv === undefined &&
      provider.authHeader !== true &&
      Object.keys(provider.headers ?? {}).length === 0 &&
      !overrideHeaders;
    if (url.protocol === "http:" && !loopback && !explicitlyCredentialFree) {
      throw piError(
        "PI_MODEL_INSECURE_CREDENTIAL_TRANSPORT",
        `Provider '${provider.id}' cannot send credentials to a non-loopback HTTP endpoint`,
        "provision",
        { recovery: "Use HTTPS, an HTTP loopback endpoint, or an explicitly keyless provider without auth headers." }
      );
    }
  }
  if (!Array.isArray(provider.models) || provider.models.length === 0) {
    throw piError("PI_MODEL_EMPTY_PROVIDER", `Provider '${provider.id}' has no models`, "provision");
  }
  if (provider.headers !== undefined && !hasPlainObjectPrototype(provider.headers)) {
    throw piError("PI_MODEL_INVALID_HEADERS", `Provider '${provider.id}' has invalid headers`, "provision");
  }
  if (provider.modelOverrides !== undefined && !hasPlainObjectPrototype(provider.modelOverrides)) {
    throw piError("PI_MODEL_INVALID_OVERRIDE", `Provider '${provider.id}' has invalid model overrides`, "provision");
  }
  const ids = new Set<string>();
  for (const model of provider.models as readonly PiManagedModel[]) {
    if (!hasPlainObjectPrototype(model)) throw piError("PI_MODEL_INVALID", `Provider '${provider.id}' contains an invalid model`, "provision");
    if (!MODEL_ID.test(model.id)) throw piError("PI_MODEL_INVALID_ID", `Invalid model id for provider '${provider.id}'`, "provision");
    if (model.logicalId !== undefined && !MODEL_ID.test(model.logicalId)) {
      throw piError("PI_MODEL_INVALID_LOGICAL_ID", `Invalid logical model id for provider '${provider.id}'`, "provision");
    }
    if (model.api !== undefined && !["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai"].includes(model.api)) {
      throw piError("PI_MODEL_INVALID_API", `Model '${provider.id}/${model.id}' has an invalid API type`, "provision");
    }
    if (model.baseUrl !== undefined && !isSameOriginModelEndpoint(provider.baseUrl, model.baseUrl)) {
      throw piError("PI_MODEL_UNSAFE_BASE_URL", `Model '${provider.id}/${model.id}' must use the Provider origin`, "provision");
    }
    if (model.mode !== undefined && (typeof model.mode !== "string" || !/^[a-z][a-z0-9_]{0,63}$/u.test(model.mode))
      || model.description !== undefined && (typeof model.description !== "string" || model.description.length > 16_384)
      || model.referenceApi !== undefined && !["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai"].includes(model.referenceApi)
      || model.defaultEffort !== undefined && !supportedPiThinkingLevels(model.reasoning, model.thinkingLevelMap).includes(model.defaultEffort)
      || model.displayThinkingLevels !== undefined && (!Array.isArray(model.displayThinkingLevels) || model.displayThinkingLevels.length > 16
        || model.displayThinkingLevels.some(level => typeof level !== "string" || level.length === 0 || level.length > 128))
      || model.declaredOutputModalities !== undefined && (!Array.isArray(model.declaredOutputModalities) || model.declaredOutputModalities.length > 16
        || model.declaredOutputModalities.some(value => typeof value !== "string" || value.length === 0 || value.length > 128))
      || model.contextWindowSource !== undefined && !["declared", "estimated"].includes(model.contextWindowSource)
      || model.maxOutputTokensSource !== undefined && !["declared", "estimated"].includes(model.maxOutputTokensSource)) {
      throw piError("PI_MODEL_INVALID_METADATA", `Model '${provider.id}/${model.id}' has invalid declared metadata`, "provision");
    }
    if (ids.has(model.id)) throw piError("PI_MODEL_DUPLICATE", `Duplicate model '${provider.id}/${model.id}'`, "provision");
    ids.add(model.id);
    if (!isPositiveSafeInteger(model.contextWindow ?? 1) || !isPositiveSafeInteger(model.maxTokens ?? 1)
      || !isPositiveSafeInteger(model.contextWindowMax ?? 1)) {
      throw piError("PI_MODEL_INVALID_LIMIT", `Model '${provider.id}/${model.id}' has invalid token limits`, "provision");
    }
    validateModelDiscoveryMetadata(model);
    if (model.input && (model.input.length === 0 || model.input.some((input) => input !== "text" && input !== "image"))) {
      throw piError("PI_MODEL_INVALID_INPUT", `Model '${provider.id}/${model.id}' has invalid input modalities`, "provision");
    }
    if (model.thinkingLevelMap !== undefined && !hasPlainObjectPrototype(model.thinkingLevelMap)) {
      throw piError("PI_MODEL_INVALID_THINKING_MAP", `Model '${provider.id}/${model.id}' has an invalid thinking level map`, "provision");
    }
    for (const [level, value] of Object.entries(model.thinkingLevelMap ?? {})) {
      if (!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level) || (value !== null && typeof value !== "string")) {
        throw piError("PI_MODEL_INVALID_THINKING_MAP", `Model '${provider.id}/${model.id}' has an invalid thinking level map`, "provision");
      }
    }
    if (model.cost !== undefined && !hasPlainObjectPrototype(model.cost)) {
      throw piError("PI_MODEL_INVALID_COST", `Model '${provider.id}/${model.id}' has invalid cost metadata`, "provision");
    }
    for (const value of Object.values(model.cost ?? {})) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw piError("PI_MODEL_INVALID_COST", `Model '${provider.id}/${model.id}' has invalid cost metadata`, "provision");
      }
    }
    if (model.compat !== undefined && !hasPlainObjectPrototype(model.compat)) {
      throw piError("PI_MODEL_INVALID_COMPAT", `Model '${provider.id}/${model.id}' has invalid compatibility metadata`, "provision");
    }
    if (model.samplingParams !== undefined && !hasPlainObjectPrototype(model.samplingParams)) {
      throw piError("PI_MODEL_INVALID_SAMPLING", `Model '${provider.id}/${model.id}' has invalid sampling parameters`, "provision");
    }
    if (model.supportsFastMode !== undefined && typeof model.supportsFastMode !== "boolean") {
      throw piError("PI_MODEL_INVALID_FAST_MODE", `Model '${provider.id}/${model.id}' has invalid Fast Mode metadata`, "provision");
    }
    if (model.supportsTools !== undefined && typeof model.supportsTools !== "boolean") {
      throw piError("PI_MODEL_INVALID_TOOL_SUPPORT", `Model '${provider.id}/${model.id}' has invalid tool support metadata`, "provision");
    }
    if (model.defaultVisible !== undefined && typeof model.defaultVisible !== "boolean") {
      throw piError("PI_MODEL_INVALID_VISIBILITY", `Model '${provider.id}/${model.id}' has invalid visibility metadata`, "provision");
    }
    assertNoInlineSecrets(model.compat, `model '${provider.id}/${model.id}' compatibility`);
    assertNoInlineSecrets(model.samplingParams, `model '${provider.id}/${model.id}' sampling parameters`);
  }
  if (provider.compat !== undefined && !hasPlainObjectPrototype(provider.compat)) {
    throw piError("PI_MODEL_INVALID_COMPAT", `Provider '${provider.id}' has invalid compatibility metadata`, "provision");
  }
  assertNoInlineSecrets(provider.compat, `provider '${provider.id}' compatibility`);
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]";
}

export function piProviderModel(provider: PiManagedProvider, model: PiManagedModel, clientProtocol?: PiSupportedApi): ProviderModel {
  if (clientProtocol === undefined) model = piMessagesModel(provider, model);
  const api = model.api ?? provider.api ?? "openai-completions";
  const referencePricing = model.cost !== undefined ? {
    source: "upstream" as const, currencyCode: "USD", cacheReadAvailable: true, cacheWriteAvailable: true
  } : provider.apiKeyEnv === undefined || provider.keyless === true ? undefined : providerRouteReferencePricing({
    baseUrl: model.baseUrl ?? provider.baseUrl, api, requestPath: provider.requestPath, modelId: model.id, catalogPresetId: provider.catalogPresetId,
    backend: clientProtocol === "anthropic-messages" ? "claude-code" : clientProtocol === "openai-responses" ? "codex" : "pi",
    selectedModelRoute: model.api !== undefined || model.baseUrl !== undefined
  });
  const quote = model.discoveredMetadata?.tokenQuote;
  const base = (model.baseUrl ?? provider.baseUrl)?.replace(/\/*$/u, "/");
  const wirePath = api === "openai-responses"
    ? "responses"
    : api === "openai-completions"
      ? "chat/completions"
      : api === "anthropic-messages"
        ? (base?.endsWith("/v1/") ? "messages" : "v1/messages")
        : undefined;
  const quoteMatchesRoute = quote !== undefined && base !== undefined
    && (quote.baseUrl === base || (api === "anthropic-messages" && !base.endsWith("/v1/") && quote.baseUrl === `${base}v1/`));
  const selectedOverride = provider.modelOverrides?.[model.id];
  const discovered = referencePricing === undefined && quote && isManagedChatModel(model)
    && (clientProtocol === "openai-responses" || clientProtocol === "anthropic-messages") && wirePath
    && quoteMatchesRoute && selectedOverride?.["baseUrl"] === undefined && selectedOverride?.["api"] === undefined
    && (provider.requestPath === undefined || provider.requestPath === new URL(wirePath, base!).pathname)
    && quote.prices.input !== undefined && quote.prices.output !== undefined ? quote.prices : undefined;
  const pricing = referencePricing ?? (discovered && { source: "upstream" as const, currencyCode: "USD",
    cacheReadAvailable: discovered.cacheRead !== undefined, cacheWriteAvailable: discovered.cacheWrite !== undefined });
  const thinkingLevels = supportedPiThinkingLevels(model.reasoning, model.thinkingLevelMap);
  const contextWindow = model.contextWindow ?? 128_000;
  const explicitWindow = model.contextWindow !== undefined
    && (model.discoveredMetadata === undefined || model.metadataOverrides?.includes("contextWindow") === true);
  const defaultWorkingContextTokens = explicitWindow || !isManagedChatModel(model) ? undefined
    : defaultWorkingContextForPiModel({ id: model.id, api, baseUrl: model.baseUrl ?? provider.baseUrl, mode: model.mode }, contextWindow);
  const speech = isManagedSpeechModel(model);
  return {
    providerId: provider.id,
    modelId: model.id,
    logicalId: model.logicalId ?? model.id,
    displayName: model.name ?? model.id,
    api,
    ...(model.description === undefined ? {} : { description: model.description }),
    ...(model.defaultEffort === undefined || !thinkingLevels.includes(model.defaultEffort) ? {} : { defaultEffort: model.defaultEffort }),
    ...(model.displayThinkingLevels === undefined ? {} : { displayThinkingLevels: [...model.displayThinkingLevels] }),
    ...(model.referenceApi === undefined ? {} : {
      referenceApi: model.referenceApi,
      protocolMode: clientProtocol === undefined || clientProtocol === api ? "matching" as const : "compatibility" as const
    }),
    ...(model.declaredInputModalities === undefined && model.input === undefined ? {} : {
      declaredInputModalities: [...(model.declaredInputModalities ?? model.input!)], declaredSupportsImages: model.input?.includes("image") === true
    }),
    ...(speech ? { outputModalities: ["audio"] as const } : {}),
    ...(model.declaredOutputModalities === undefined
      ? speech ? { declaredOutputModalities: ["audio"] } : {}
      : { declaredOutputModalities: [...model.declaredOutputModalities] }),
    ...(model.supportsFastMode === undefined ? {} : { declaredSupportsFastMode: model.supportsFastMode }),
    contextWindow,
    ...(defaultWorkingContextTokens === undefined ? {} : { defaultWorkingContextTokens }),
    ...(model.contextWindowMax === undefined ? {} : { contextWindowMax: model.contextWindowMax }),
    maxOutputTokens: piModelOutputTokenLimit(model.maxTokens, contextWindow),
    ...(model.contextWindow === undefined ? {} : { contextWindowSource: model.contextWindowSource ?? "declared" as const }),
    ...(model.maxTokens === undefined ? {} : { maxOutputTokensSource: model.maxOutputTokensSource ?? "declared" as const }),
    supportsImages: model.input?.includes("image") ?? false,
    ...(model.supportsTools === undefined ? {} : { supportsTools: model.supportsTools }),
    defaultVisible: model.defaultVisible ?? isManagedChatModel(model),
    supportsFastMode: model.supportsFastMode === true,
    thinkingLevels,
    cost: model.cost ?? discovered ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(pricing === undefined ? {} : { pricing })
  };
}

export function rootForV1Endpoint(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    if ((url.protocol !== "http:" && url.protocol !== "https:")
      || !/\/v1\/?$/u.test(url.pathname) || url.search || url.hash || url.username || url.password) {
      return undefined;
    }
    return url.origin + url.pathname.replace(/\/v1\/?$/u, "");
  } catch {
    return undefined;
  }
}

function officialCommandCodeEndpoint(endpoint: string | undefined): boolean {
  const url = endpoint === undefined ? null : URL.parse(endpoint);
  return url?.origin === "https://api.commandcode.ai" && /^\/provider(?:\/v1)?\/?$/u.test(url.pathname)
    && !url.username && !url.password && !url.search && !url.hash;
}

function officialGoogleApiPath(endpoint: string | undefined): string | undefined {
  const url = endpoint === undefined ? null : URL.parse(endpoint);
  if (url?.origin !== "https://generativelanguage.googleapis.com"
    || url.username || url.password || url.search || url.hash) return undefined;
  const path = url.pathname.replace(/\/+$/u, "");
  return /^\/v1(?:beta)?(?:\/openai)?$/u.test(path) ? path : undefined;
}

function managedPiModelBaseUrl(provider: PiManagedProvider, model: PiManagedModel): string | undefined {
  const api = model.api ?? provider.api ?? "openai-completions";
  const endpoint = (model.baseUrl ?? provider.baseUrl)?.replace(/\/+$/u, "");
  if (provider.requestPath !== undefined) return model.baseUrl;
  const googlePath = officialGoogleApiPath(endpoint);
  if (googlePath !== undefined && (api === "google-generative-ai" || api === "openai-completions")) {
    const nativePath = googlePath.replace(/\/openai$/u, "");
    const path = api === "openai-completions" ? nativePath + "/openai" : nativePath;
    return path === googlePath ? model.baseUrl : "https://generativelanguage.googleapis.com" + path;
  }
  if (endpoint !== undefined && model.id === "step-5" && api === "anthropic-messages"
    && /^https:\/\/api\.stepfun\.com(?:\/step_plan)?(?:\/v1)?$/u.test(endpoint)) {
    // The published Anthropic client appends /v1/messages to the model base.
    return endpoint.replace(/\/v1$/u, "");
  }
  if (model.baseUrl === undefined && provider.baseUrl !== undefined) {
    if (api === "anthropic-messages") {
      const root = rootForV1Endpoint(provider.baseUrl);
      if (root !== undefined) return root;
    } else if (api === "google-generative-ai") {
      if (provider.api === undefined || provider.api === "openai-completions" || provider.api === "openai-responses") {
        const root = rootForV1Endpoint(provider.baseUrl);
        if (root !== undefined && root !== "https://generativelanguage.googleapis.com") return `${root}/v1beta`;
      }
    }
  }
  return model.baseUrl;
}

export function effectiveManagedPiModelBaseUrl(provider: PiManagedProvider, model: PiManagedModel): string | undefined {
  return managedPiModelBaseUrl(provider, piMessagesModel(provider, model)) ?? provider.baseUrl;
}

/** Keep Joko-only capability metadata out of Pi's models.json schema. */
function managedPiModelConfiguration(provider: PiManagedProvider, model: PiManagedModel): Record<string, unknown> {
  model = piMessagesModel(provider, model);
  const {
    mode: _mode,
    supportsFastMode: _supportsFastMode,
    supportsTools: _supportsTools,
    defaultVisible: _defaultVisible,
    logicalId: _logicalId,
    description: _description,
    defaultEffort: _defaultEffort,
    displayThinkingLevels: _displayThinkingLevels,
    referenceApi: _referenceApi,
    declaredOutputModalities: _declaredOutputModalities,
    declaredInputModalities: _declaredInputModalities,
    discoveredMetadata: _discoveredMetadata,
    metadataOverrides: _metadataOverrides,
    catalogInterfaceId: _catalogInterfaceId,
    contextWindowMax: _contextWindowMax,
    contextWindowSource: _contextWindowSource,
    maxOutputTokensSource: _maxOutputTokensSource,
    ...piModel
  } = model;
  const api = model.api ?? provider.api ?? "openai-completions";
  const endpoint = (model.baseUrl ?? provider.baseUrl)?.replace(/\/+$/u, "");
  const resolvedBaseUrl = managedPiModelBaseUrl(provider, model);
  if (resolvedBaseUrl !== undefined) piModel.baseUrl = resolvedBaseUrl;
  if (provider.requestPath === undefined && endpoint !== undefined) {
    const override = provider.modelOverrides?.[model.id];
    if ((api === "openai-completions" || api === "anthropic-messages")
      && override?.["baseUrl"] === undefined && override?.["api"] === undefined
      && officialCommandCodeEndpoint(model.baseUrl ?? provider.baseUrl)) {
      piModel.compat = { sendSessionAffinityHeaders: true, ...provider.compat, ...model.compat };
    } else if (model.id === "step-5" && api === "anthropic-messages"
      && /^https:\/\/api\.stepfun\.com(?:\/step_plan)?(?:\/v1)?$/u.test(endpoint)) {
      piModel.compat = { forceAdaptiveThinking: true, ...provider.compat, ...model.compat };
      if (piModel.compat.forceAdaptiveThinking === true && model.thinkingLevelMap) {
        const levels = model.thinkingLevelMap;
        piModel.thinkingLevelMap = { ...levels,
          ...(levels.minimal === "minimal" ? { minimal: "low" } : {}),
          ...(levels.xhigh === "xhigh" ? { xhigh: "max" } : {}) };
      }
    } else if (api === "openai-completions") {
      const effectiveEndpoint = resolvedBaseUrl ?? endpoint;
      const url = URL.parse(effectiveEndpoint);
      if (officialGoogleApiPath(effectiveEndpoint)?.endsWith("/openai")) {
        piModel.compat = { supportsStore: false, ...provider.compat, ...model.compat };
      } else if (url?.origin === "https://api.openai.com" && /^\/v1\/?$/u.test(url.pathname)
        && !url.username && !url.password && !url.search && !url.hash) {
        piModel.compat = { maxToolCallIdLength: 64, ...provider.compat, ...model.compat };
      }
    }
  }
  if (provider.catalogPresetId === "vllm" && api === "openai-completions" && piModel.reasoning) {
    const override = provider.modelOverrides?.[model.id];
    const explicit = override?.["compat"];
    const compat = { ...provider.compat, ...piModel.compat };
    if ((override?.["api"] ?? api) === api && override?.["reasoning"] !== false
      && compat["thinkingTokenBudgetField"] === undefined && compat["supportsThinkingTokenBudget"] === undefined
      && (!isPlainObject(explicit) || explicit["thinkingTokenBudgetField"] === undefined && explicit["supportsThinkingTokenBudget"] === undefined)) {
      piModel.compat = { ...compat, thinkingTokenBudgetField: "thinking_token_budget" };
    }
  }
  const contextWindow = model.contextWindow ?? 128_000;
  return compactObject({
    ...piModel,
    ...(provider.requestPath === undefined && copilotModelsUrl(endpoint) ? { headers: copilotClientHeaders(provider.headers) } : {}),
    contextWindow,
    maxTokens: piModelOutputTokenLimit(model.maxTokens, contextWindow)
  });
}

function piMessagesModel(provider: PiManagedProvider, model: PiManagedModel): PiManagedModel {
  if (model.id !== "MiniMax-M4" || (model.api ?? provider.api) !== "anthropic-messages" || provider.requestPath !== undefined) return model;
  const endpoint = (model.baseUrl ?? provider.baseUrl)?.replace(/\/+$/u, "");
  const mainland = endpoint === "https://api.minimaxi.com/anthropic";
  if (!mainland && endpoint !== "https://api.minimax.io/anthropic") return model;
  const levels = ["low", "medium", "high", "xhigh", "max"];
  const selected = model.thinkingLevelMap === undefined ? levels
    : supportedPiThinkingLevels(true, model.thinkingLevelMap).filter(level => levels.includes(level));
  const available = selected.length ? selected : levels;
  const preferred = model.defaultEffort ?? "max";
  return {
    ...model, reasoning: true,
    defaultEffort: available.includes(preferred) ? preferred : available[0]!,
    thinkingLevelMap: Object.fromEntries(PI_CANONICAL_THINKING_LEVELS.map(level => [level, available.includes(level) ? level : null])),
    compat: { ...provider.compat, ...model.compat, forceAdaptiveThinking: true },
    ...(mainland && model.maxTokens !== undefined ? { maxTokens: Math.min(model.maxTokens, 262_144) } : {})
  };
}

function validateModelDiscoveryMetadata(model: PiManagedModel): void {
  const invalid = (): never => { throw piError("PI_MODEL_INVALID_METADATA", `Model '${model.id}' has invalid discovery metadata`, "provision"); };
  if (model.metadataOverrides !== undefined && (!Array.isArray(model.metadataOverrides)
    || new Set(model.metadataOverrides).size !== model.metadataOverrides.length
    || model.metadataOverrides.some(field => !PI_MODEL_METADATA_FIELDS.includes(field)))) invalid();
  const metadata = model.discoveredMetadata;
  if (metadata === undefined) return;
  if (!hasPlainObjectPrototype(metadata) || model.metadataOverrides === undefined) invalid();
  const keys = ["mode", "name", "contextWindow", "contextWindowMax", "maxOutputTokens", "description", "nativeApi", "inputModalities",
    "outputModalities", "efforts", "reasoningOffEffort", "defaultEffort", "supportsImages", "supportsAudioInput", "supportsReasoning", "supportsTools", "supportsFastMode", "tokenQuote", "magpieBaseUrl"];
  if (Object.keys(metadata).some(key => !keys.includes(key))) invalid();
  if (metadata.magpieBaseUrl !== undefined) {
    const url = typeof metadata.magpieBaseUrl === "string" && URL.parse(metadata.magpieBaseUrl);
    if (!url || url.username || url.password || url.search || url.hash
      || !(url.protocol === "https:" || url.protocol === "http:" && isLoopbackHostname(url.hostname))) invalid();
  }
  const quote = metadata.tokenQuote;
  if (quote !== undefined) {
    if (!hasPlainObjectPrototype(quote) || typeof quote.baseUrl !== "string" || !URL.canParse(quote.baseUrl)) invalid();
    const url = new URL(quote.baseUrl);
    const allowedProtocol = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname));
    if (!allowedProtocol || url.username || url.password || url.search || url.hash
      || !url.pathname.endsWith("/") || !hasPlainObjectPrototype(quote.prices) || !Object.keys(quote.prices).length
      || Object.entries(quote.prices).some(([field, amount]) => !["input", "output", "cacheRead", "cacheWrite"].includes(field)
        || typeof amount !== "number" || amount < 0 || !Number.isSafeInteger(Math.round(amount * 1_000_000)))) invalid();
  }
  if (metadata.mode !== undefined && (typeof metadata.mode !== "string" || !/^[a-z][a-z0-9_]{0,63}$/u.test(metadata.mode))) invalid();
  for (const value of [metadata.contextWindow, metadata.contextWindowMax, metadata.maxOutputTokens]) if (value !== undefined && !isPositiveSafeInteger(value)) invalid();
  for (const value of [metadata.name, metadata.description]) if (value !== undefined && (typeof value !== "string" || value.length > 16_384 || /[\0-\x1f\x7f]/u.test(value))) invalid();
  for (const value of [metadata.inputModalities, metadata.outputModalities, metadata.efforts]) {
    if (value !== undefined && (!Array.isArray(value) || value.length > 16 || new Set(value).size !== value.length
      || value.some(item => typeof item !== "string" || !/^[a-z][a-z0-9_]{0,63}$/u.test(item)))) invalid();
  }
  if (metadata.nativeApi != null && !["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai"].includes(metadata.nativeApi)) invalid();
  if (metadata.reasoningOffEffort !== undefined && metadata.reasoningOffEffort !== "none") invalid();
  for (const value of [metadata.supportsImages, metadata.supportsAudioInput, metadata.supportsReasoning, metadata.supportsTools, metadata.supportsFastMode]) if (value !== undefined && typeof value !== "boolean") invalid();
  if (metadata.defaultEffort !== undefined && metadata.defaultEffort !== null
    && !["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"].includes(metadata.defaultEffort)) invalid();
}

function assertEnvironmentName(value: string): void {
  if (!ENV_NAME.test(value)) throw piError("PI_INVALID_ENV_REFERENCE", `Invalid managed environment reference '${value}'`, "provision");
}

function assertHeaderName(value: string): void {
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value)) throw piError("PI_INVALID_HEADER", `Invalid provider header name '${value}'`, "provision");
}

export function keylessEnvName(providerId: string): string {
  return `JOKO_PI_KEYLESS_${providerId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
}

function materializeModelOverrides(
  overrides: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
  secretEnvironmentNames: Set<string>
): Record<string, unknown> | undefined {
  if (!overrides) return undefined;
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [modelId, rawOverride] of Object.entries(overrides)) {
    if (!MODEL_ID.test(modelId) || !isPlainObject(rawOverride)) {
      throw piError("PI_MODEL_INVALID_OVERRIDE", `Invalid managed model override '${modelId}'`, "provision");
    }
    const override: Record<string, unknown> = { ...rawOverride };
    if ("apiKey" in override || "oauth" in override || "baseUrl" in override) {
      throw piError("PI_MODEL_UNSAFE_OVERRIDE", `Model override '${modelId}' contains a credential or endpoint field`, "provision");
    }
    if (override.headers !== undefined) {
      if (!isPlainObject(override.headers)) throw piError("PI_MODEL_INVALID_OVERRIDE_HEADERS", `Model override '${modelId}' has invalid headers`, "provision");
      const headers: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [name, rawReference] of Object.entries(override.headers)) {
        assertHeaderName(name);
        const env = managedEnvironmentReferenceName(rawReference);
        if (!env) {
          throw piError("PI_MODEL_INLINE_SECRET_DENIED", `Model override '${modelId}' header '${name}' must use an environment reference`, "provision");
        }
        assertEnvironmentName(env);
        headers[name] = `$${env}`;
        secretEnvironmentNames.add(env);
      }
      override.headers = headers;
    }
    assertNoInlineSecrets(override, `model override '${modelId}'`);
    result[modelId] = override;
  }
  return result;
}

function providerCredentialEnvironmentNames(provider: PiManagedProvider): readonly string[] {
  const names = new Set<string>();
  if (provider.apiKeyEnv !== undefined) names.add(provider.apiKeyEnv);
  for (const reference of Object.values(provider.headers ?? {})) names.add(reference.env);
  for (const override of Object.values(provider.modelOverrides ?? {})) {
    if (!isPlainObject(override) || !isPlainObject(override.headers)) continue;
    for (const reference of Object.values(override.headers)) {
      const name = managedEnvironmentReferenceName(reference);
      if (name !== undefined) names.add(name);
    }
  }
  return [...names];
}

/** Resolve the two credential-reference shapes accepted in model overrides. */
export function managedEnvironmentReferenceName(value: unknown): string | undefined {
  return isPlainObject(value) && typeof value.env === "string"
    ? value.env
    : typeof value === "string" && /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value)
      ? value.slice(1)
      : undefined;
}

function assertNoInlineSecrets(value: unknown, label: string): void {
  if (value === undefined || value === null) return;
  const active = new WeakSet<object>();
  const visit = (candidate: unknown, key: string | undefined): void => {
    if (typeof candidate === "string" && key && /^(?:api[_-]?key|access[_-]?token|authorization|password|secret|credential)$/i.test(key)) {
      if (!/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(candidate)) {
        throw piError("PI_MODEL_INLINE_SECRET_DENIED", `${label} contains an inline secret-like field`, "provision");
      }
      return;
    }
    if (Array.isArray(candidate)) {
      if (active.has(candidate)) throw piError("PI_CONFIG_CIRCULAR_VALUE", `${label} contains a circular value`, "provision");
      active.add(candidate);
      for (const item of candidate) visit(item, key);
      active.delete(candidate);
      return;
    }
    if (!isPlainObject(candidate)) return;
    if (active.has(candidate)) throw piError("PI_CONFIG_CIRCULAR_VALUE", `${label} contains a circular value`, "provision");
    active.add(candidate);
    for (const [childKey, child] of Object.entries(candidate)) visit(child, childKey);
    active.delete(candidate);
  };
  visit(value, undefined);
}

function validateSettings(settings: PiManagedSettings): void {
  if (!hasPlainObjectPrototype(settings)) throw piError("PI_SETTINGS_INVALID", "Managed Pi settings must be a plain object", "provision");
  if (settings.compaction !== undefined && !hasPlainObjectPrototype(settings.compaction)) {
    throw piError("PI_SETTINGS_INVALID", "Managed Pi compaction settings must be a plain object", "provision");
  }
  if (settings.retry !== undefined && !hasPlainObjectPrototype(settings.retry)) {
    throw piError("PI_SETTINGS_INVALID", "Managed Pi retry settings must be a plain object", "provision");
  }
  if (settings.retry?.provider !== undefined && !hasPlainObjectPrototype(settings.retry.provider)) {
    throw piError("PI_SETTINGS_INVALID", "Managed Pi provider retry settings must be a plain object", "provision");
  }
  if (settings.images !== undefined && !hasPlainObjectPrototype(settings.images)) {
    throw piError("PI_SETTINGS_INVALID", "Managed Pi image settings must be a plain object", "provision");
  }
  if (settings.defaultTools !== undefined && !Array.isArray(settings.defaultTools)) {
    throw piError("PI_SETTINGS_INVALID", "Managed Pi defaultTools must be an array", "provision");
  }
  const nonNegative = (value: number | undefined, label: string): void => {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw piError("PI_SETTINGS_INVALID_NUMBER", `${label} must be a non-negative safe integer`, "provision");
    }
  };
  nonNegative(settings.compaction?.reserveTokens, "compaction.reserveTokens");
  nonNegative(settings.compaction?.keepRecentTokens, "compaction.keepRecentTokens");
  const thresholdPercent = settings.compaction?.thresholdPercent;
  if (thresholdPercent !== undefined && (
    !Number.isSafeInteger(thresholdPercent)
    || thresholdPercent < PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MINIMUM
    || thresholdPercent > PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MAXIMUM
  )) {
    throw piError(
      "PI_SETTINGS_INVALID_NUMBER",
      `compaction.thresholdPercent must be an integer from ${PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MINIMUM} through ${PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MAXIMUM}`,
      "provision"
    );
  }
  nonNegative(settings.retry?.maxRetries, "retry.maxRetries");
  nonNegative(settings.retry?.baseDelayMs, "retry.baseDelayMs");
  nonNegative(settings.retry?.provider?.maxRetries, "retry.provider.maxRetries");
  nonNegative(settings.retry?.provider?.maxRetryDelayMs, "retry.provider.maxRetryDelayMs");
  const timeoutMs = settings.retry?.provider?.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
    throw piError("PI_SETTINGS_INVALID_NUMBER", "retry.provider.timeoutMs must be a positive safe integer", "provision");
  }
  for (const tool of settings.defaultTools ?? []) {
    if (typeof tool !== "string" || !TOOL_NAME.test(tool)) throw piError("PI_SETTINGS_INVALID_TOOL", "Managed Pi defaultTools contains an invalid tool name", "provision");
  }
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function sameManagedPath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32" ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase() : normalizedLeft === normalizedRight;
}

function asProvisionError(error: unknown, code: string, message: string) {
  return piError(code, message, "provision", {
    retryable: true,
    recovery: "Ensure the Orchestrator service account owns and can access the managed Pi Agent Home.",
    cause: error
  });
}

function compactObject<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return hasPlainObjectPrototype(value);
}

function hasPlainObjectPrototype(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}
