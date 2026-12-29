import { createHash, randomUUID } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, normalize, posix as posixPath, relative, resolve, sep, win32 as win32Path } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CODEX_APP_SERVER_VERSION, CODEX_RESPONSES_EFFORTS } from "./cli-version.js";
import { createChildRuntimeEnvironment } from "@joko/runtime-governance";
import {
  CAPABILITIES,
  catalogModelReferencePricing,
  CapabilityDrivenBackendAdapter,
  HOST_COMPOSED_CAPABILITIES,
  isProductSlashCommand,
  JokoError,
  MAXIMUM_EDITABLE_PLAN_LENGTH,
  NATIVE_HISTORY_REPLACES_TRANSIENT_FIELD,
  NATIVE_PROMPT_IMAGE_MEDIA_TYPES,
  SESSION_REWIND_SERVICE_NODE_ONLY_OPTION,
  snapshotNativeSkills,
  nativeTextInferenceImages,
  validNativeTextInferenceTimeout,
  modelAutoCompactionThreshold,
  modelImageInputOverride,
  assertHostedExecution,
  type ApprovedSkillResolver,
  type ApprovedSkillSeed,
  type NativeSkillPolicy,
  type NativeSkillPolicyResolver,
  type NativeSkillSnapshot,
  type RuntimeResource,
  type RuntimeCommand,
  MEMORY_NATIVE_LIVE_LOCAL_OPTION,
  MEMORY_NATIVE_RESET_LOCAL_OPTION,
  projectSnapshotInstructions,
  projectSnapshotTools,
  snapshotQueryName,
  snapshotCheckoutName,
  invokeProjectSnapshotTool,
  type AdapterContext,
  type AcceptedNativeTurnOutcome,
  type PartnerLearningTurnHandle,
  type PartnerLearningToolAuthority,
  type BackendDescriptor,
  type Capability,
  type CreateNativeSessionInput,
  type DurableNativeDispatchPreparation,
  type HostComposedCapability,
  type ImportPortableNativeSessionInput,
  type ImportPortableNativeSessionResult,
  type KnownCapability,
  type ManagedProviderRuntimePort,
  type ManagedProviderRouteBinding,
  type ManagedProviderSmartRoutingBinding,
  type ManagedProviderSmartRoutingRoute,
  type ManagedProviderOperationLease,
  type ProviderRuntimeSupport,
  type NativeSessionBinding,
  type SessionDescriptor,
  type NativeSessionDerivation,
  type NativeSessionCandidate,
  type NativeSessionCatalogEntry,
  type NativeSessionCatalogResult,
  type NativeSessionPreview,
  type NativeSessionForkResult,
  type NativeSessionNavigation,
  type NativeSessionNavigationResult,
  type NativeMemoryResetResult,
  type NativeMemoryStatus,
  type NativeAccountRateLimitResetOperations,
  type NativeAccountRateLimitResetRead,
  type NativeAccountRateLimitResetSnapshot,
  type NativeAccountRateLimitResetConsume,
  type NativeAccountRateLimitResetOutcome,
  type NativeTextInferenceInput,
  type NativeHistoryProjection,
  type NativeNavigationTarget,
  type NativeSessionState,
  type NativeSubscriptionAuthority,
  type PermissionMode,
  type PortableNativeSession,
  type PromptInput,
  type PublicError,
  type ProviderModel,
  type RuntimeProcessUsageSnapshot,
  type StoredPortableNativeSessionInput,
  type TargetDescriptor
} from "@joko/core";
import { AppServerHost, type AppServerHostOptions, type HostSubscription } from "./host.js";
import { nativeSummaryKey, nativeSummaryProvider, SUMMARY_HOST_PREFIX, SUMMARY_PROVIDER, type NativeSummaryProcess } from "./native-summary-provider.js";
import { adapterError, isAmbiguousDispatchFailure, isCodexRequestBudgetRejection, publicNativeTurnError, RpcRemoteFault, TransportFault } from "./errors.js";
import { codexRejectedTurnBackoff, codexRejectedTurnKind, isRejectedTurnRetryClientId,
  rejectedTurnRetryClientId, type CodexRejectedTurnKind } from "./rejected-turn-retry.js";
import {
  isJsonObject,
  objectValue,
  optionalString,
  parseAccountRateLimits,
  parseFullTurnPage,
  parseModels,
  parseThreadList,
  parseThreadResult,
  parseTurnList,
  parseTurn,
  parseTurnStart,
  parseTurnSteer,
  ProtocolShapeError,
  stringValue,
  type JsonObject,
  type JsonValue,
  type NativeAccountUsageSnapshot,
  type NativeModel,
  type NativeThread,
  type NativeTurn
} from "./protocol.js";
import { codexLegacyRewindAnchor, codexNativeDispatchFingerprint, materializeCodexHistoryImages, projectCodexNativeHistory } from "./native-history.js";
import { readCodexNativeSessionPreview } from "./native-session-preview.js";
import { readCodexCatalogRolloutMessages } from "./catalog-rollout-history.js";
import { readCodexCatalogAccount, readCodexModelContextCatalog, type CodexModelContext } from "./model-context-catalog.js";
import { readCodexPortableRollout, stageCodexPortableRollout } from "./portable-rollout.js";
import { codexAccountResetFacts } from "./account-rate-limit-resets.js";
import {
  inspectCodexCatalogMaterialization,
  materializeCodexCatalogSession,
  validateCodexCatalogSource
} from "./session-materialization.js";
import {
  codexProfileKey,
  readCodexCatalogHistorySource,
  scanCodexSessionCatalog,
  type CodexCatalogSource
} from "./session-catalog.js";
import { CODEX_MODEL_ESTIMATES_UPDATED_AT, codexModelEstimate } from "./model-estimates.js";
import { projectCodexFileApproval, projectCodexFileChanges } from "./file-change.js";
import {
  CodexNativeTaskProjection,
  type CodexNativeTaskEffects
} from "./native-task-projection.js";
import {
  CodexEventTranslator,
  CODEX_SAMPLING_INTERRUPTED_PREFIX,
  createTranslatorState,
  interactionFromServerRequest,
  safeText,
  translatePromptInput,
  type CodexInputResolvers,
  type ResolvedCodexSkill,
  type TranslatorState
} from "./translator.js";
import {
  dedupeYieldedExecCells,
  extractAliveYieldCellsFromCodexItem,
  extractSettledYieldCellIdsFromCodexItem,
  extractYieldedExecCellsFromCodexItem,
  formatYieldContinuationPrompt,
  isYieldContinuationClientId,
  YIELD_CONTINUATION_CLIENT_ID_PREFIX,
  type YieldedExecCell
} from "./yielded-exec-cell.js";
import {
  type CodexModelCatalog,
  codexAutoCompactLimit,
  needsCustomCodexModelCatalog,
  prepareCodexCustomContextCatalog
} from "./custom-model-catalog.js";
import {
  inspectCodexSmartRouting,
  type CodexSmartRoutingInspection,
  type CodexSmartRoutingGeneration,
  type CodexSmartRoutingPreparation
} from "./smart-subagent-routing.js";
import { CodexHostedExecution, type CodexHostedExecutionOptions } from "./hosted-execution.js";
import { CodexNativeExecutionEnvironment, type CodexNativeExecutionOptions, type CodexNativeProcess } from "./native-execution.js";
import { nativeWebPolicy, nativeWebPolicyConfiguration } from "./native-web-policy.js";
import { withoutCodexSpawnModelOverrides } from "./hosted-guest.js";
import { captureCodexHostedAuthentication, captureCodexSubscriptionFingerprint, readCodexOwnedAuthentication, type CodexHostedAuthenticationAuthority } from "./hosted-authentication.js";
import { useCodexHistoryHome } from "./external-auth.js";
import { localCodexThreadHistory, type LocalCodexHistory, type PreparedCodexRollout } from "./local-thread-history.js";

export interface CodexAdapterOptions extends Omit<CodexInputResolvers, "resolveSkillMention"> {
  readonly taskShellEnv?: (context: AdapterContext) => Readonly<Record<string, string>>;
  /** Dedicated native process whose files and commands belong to the Source. */
  readonly hostedExecution?: CodexHostedExecutionOptions;
  /** Owner-private, same-task native fs/process authorization boundary. */
  readonly nativeExecution?: CodexNativeExecutionOptions;
  readonly managedProviders?: ManagedProviderRuntimePort;
  /** Spawn-time catalog and runtime revision owned by this exact Backend instance. */
  readonly smartRouting?: CodexSmartRoutingPreparation;
  readonly id?: string;
  readonly instanceGeneration: number;
  readonly providerId?: string;
  readonly host?: AppServerHost;
  readonly appServer?: AppServerHostOptions;
  readonly maximumModels?: number;
  readonly maximumDiscoveredThreads?: number;
  readonly maximumCatalogEntries?: number;
  readonly maximumPaginationPages?: number;
  readonly maximumHistoryTurns?: number;
  readonly maximumHistoryItems?: number;
  readonly maximumHistoryBytes?: number;
  readonly maximumHistoryEvents?: number;
  readonly maximumHistoryPages?: number;
  readonly historyReadTimeoutMs?: number;
  readonly now?: () => number;
  /** Product Host capabilities that do not require Adapter runtime integration. */
  readonly hostCapabilities?: readonly HostComposedCapability[];
  readonly compactionTimeoutMs?: number;
  /** Profile directory that owns native task placement metadata. */
  readonly profileDirectory?: string;
  readonly localThreadHistory?: LocalCodexHistory;
  /** Exact profile roots used by the read-only local task catalog. */
  readonly catalogProfileDirectories?: readonly string[];
  /** Owner-private resolver for a Target-bound remote Codex runtime. */
  readonly remoteRuntimes?: CodexRemoteRuntimePort;
  /** Owner-private standard MCP facade for local Codex Sessions. */
  readonly localMcpBridge?: (input: CodexMcpOpenInput) => Promise<CodexMcpRuntimeLease>;
  /** Prepare a local Session's catalog before its new native thread has an ID. */
  readonly prepareLocalMcpBridge?: (input: CodexMcpSessionInput) => Promise<CodexMcpRuntimeLease>;
  /** Durable service-owned effective preference for Codex native memory. */
  readonly resolveNativeMemoryEnabled?: () => boolean | Promise<boolean>;
  /** Applies only to new local, native account threads on the pinned app-server. */
  readonly resolveServerCompaction?: () => boolean;
  readonly resolveNativeSkills?: ApprovedSkillResolver;
  readonly resolveNativeSkillPolicy?: NativeSkillPolicyResolver;
}

export interface CodexRemoteRuntime {
  readonly host: AppServerHost;
  /** Canonical absolute POSIX workspace root observed on the remote host. */
  readonly workspaceRoot: string;
  /** Stable digest for the remote host and isolated Codex profile. */
  readonly profileKey: string;
  /** Bounded opaque execution-domain identity, never persisted in a native reference. */
  readonly executionDomain: string;
  /** Synchronous target/host/transport generation fence. */
  readonly assertCurrent: () => void;
  /** Rechecks installation admission when opening or discovering native sessions. */
  readonly assertNewSessionAdmitted?: (signal?: AbortSignal) => Promise<void>;
  /** Uses the exact installed executable and transport authority of this runtime. */
  readonly openExecServerProcess?: (signal: AbortSignal) => Promise<CodexNativeProcess>;
  /** Owner-private, Target-bound standard MCP route factory. */
  readonly openMcpBridge?: (input: CodexMcpOpenInput) => Promise<CodexMcpRuntimeLease>;
  /** Uploads service-owned approved generations through this exact SSH lease. */
  readonly prepareNativeSkills?: (seeds: readonly ApprovedSkillSeed[], signal: AbortSignal, policy?: NativeSkillPolicy) => Promise<NativeSkillSnapshot>;
}

/** Fixed project roots; native catalog paths do not grant additional roots. */
export const CODEX_PROJECT_SKILL_ROOTS = Object.freeze([".agents/skills", ".codex/skills"] as const);

export interface CodexMcpCallLease {
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly release: () => void;
  readonly partnerLearningAuthority?: PartnerLearningToolAuthority;
  /** Present only for the original local native root turn. */
  readonly assertNativeRoot?: () => void;
}

export interface CodexMcpRoute {
  readonly serverId: string;
  /** Codex-safe per-Session server name. */
  readonly name: string;
  /** Private remote-loopback route. It never contains the McpRouter bearer. */
  readonly url: string;
  /** One built-in tool whose action approval is owned by the local Host. */
  readonly hostApprovalTool?: string;
  /** Exact tools confirmed interactively by the original local Session owner. */
  readonly hostApprovalTools?: readonly string[];
  /** Optional positive startup timeout override in whole seconds for Codex app-server. */
  readonly startupTimeoutSec?: number;
  /** Optional positive tool call timeout override in whole seconds for Codex app-server. */
  readonly toolTimeoutSec?: number;
}

export interface CodexMcpRuntimeLease {
  readonly routes: readonly CodexMcpRoute[];
  readonly assertCurrent: () => void;
  readonly release: () => Promise<void>;
}

export interface CodexMcpSessionInput {
  readonly sessionId: string;
  readonly targetId: string;
  readonly generation: number;
  readonly signal?: AbortSignal;
  /** Rechecks the Adapter/Session/Target authority without requiring an installed runtime. */
  readonly assertSessionCurrent: () => void;
  /** Acquires the active native root-or-descendant turn fence for one call. */
  readonly beginToolCall: (threadId: string, request: { readonly requestId: string; readonly serverId: string; readonly toolName: string }) => CodexMcpCallLease;
}

export interface CodexMcpOpenInput extends CodexMcpSessionInput {
  readonly threadId: string;
}

export interface CodexRemoteRuntimePort {
  validateRegistration?(target: TargetDescriptor, assertCurrent: () => void): Promise<void>;
  adoptTargetDisplayNameChange?(targetId: string, previousRevision: bigint, currentRevision: bigint): void;
  resolve(target: TargetDescriptor, signal?: AbortSignal): Promise<CodexRemoteRuntime>;
  shutdown(): Promise<void>;
  forceShutdown?(): Promise<void>;
}

export const CODEX_MANAGED_PROVIDER_SUPPORT: ProviderRuntimeSupport = Object.freeze<ProviderRuntimeSupport>({
  protocols: ["openai-responses", "openai-completions"],
  fields: [
    "image_generation",
    "request_path",
    "models_endpoint",
    "headers",
    "keyless",
    "model_limits",
    "model_costs",
    "model_input_modalities",
    "model_thinking_levels",
    "model_fast_mode",
    "model_endpoint"
  ]
});

const CODEX_NATIVE_EFFORT_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh"]);

export function codexManagedThinkingLevels(
  levels: readonly string[],
  mapping: Readonly<Record<string, string | null>> = {},
  version = CODEX_APP_SERVER_VERSION
): string[] {
  for (const [level, mapped] of Object.entries(mapping)) {
    if (mapped === null) continue;
    if (level === mapped && CODEX_RESPONSES_EFFORTS.includes(level)) continue;
    if (!CODEX_NATIVE_EFFORT_LEVELS.has(mapped)) {
      throw new Error(`Unsupported Codex native reasoning effort: ${mapped}`);
    }
  }
  return levels.filter((level) => {
    const mapped = mapping[level];
    if (mapped === null) return false;
    if (CODEX_RESPONSES_EFFORTS.includes(level) && level === mapped) return version === CODEX_APP_SERVER_VERSION;
    return CODEX_NATIVE_EFFORT_LEVELS.has(mapped ?? level);
  });
}

export interface CodexAccountSnapshot {
  readonly authenticated: boolean;
  readonly requiresAuthentication: boolean;
  readonly authenticationState: BackendDescriptor["authenticationState"];
  readonly supportsLogin: boolean;
  readonly supportsLogout: boolean;
  readonly loginMethods: readonly ["api_key", "oauth_browser", "device_code"];
  readonly authMode?: string;
}

export interface CodexAccountUsageSnapshot extends NativeAccountUsageSnapshot {
  readonly providerId: string;
}

export type CodexLoginInput =
  | { readonly method: "api_key"; readonly apiKey: string }
  | { readonly method: "oauth_browser" }
  | { readonly method: "device_code" };

export type CodexLoginResult =
  | { readonly method: "api_key" }
  | { readonly method: "oauth_browser"; readonly loginId: string; readonly url: string }
  | { readonly method: "device_code"; readonly loginId: string; readonly url: string; readonly userCode: string };

/** Adapter-local port that callers can capability-detect without branching on a Backend ID. */
export interface CodexNativeAccountOperations extends NativeAccountRateLimitResetOperations {
  captureHostedAuthentication(): Promise<CodexHostedAuthenticationAuthority>;
  readAccount(refreshToken?: boolean): Promise<CodexAccountSnapshot>;
  readAccountUsage(providerId: string, signal?: AbortSignal): Promise<CodexAccountUsageSnapshot>;
  peekAccountUsage?(providerId: string): CodexAccountUsageSnapshot | undefined;
  listModels(): Promise<readonly ProviderModel[]>;
  beginLogin(input: CodexLoginInput): Promise<CodexLoginResult>;
  cancelLogin(loginId: string): Promise<void>;
  logout(): Promise<void>;
}

/** Capability-neutral seam used before one Provider credential is revoked. */
export interface ProviderAuthenticationRevocation {
  revokeProviderAuthentication(providerId: string): Promise<void>;
}

interface LoadedCodexSkill {
  readonly name: string;
  readonly path: string;
  readonly description: string;
  readonly defaultPrompt?: string;
}

interface SessionRuntime {
  readonly host: AppServerHost;
  readonly processProviderId?: string;
  readonly profileKey: string;
  readonly remote: boolean;
  readonly prepareNativeSkills?: CodexRemoteRuntime["prepareNativeSkills"];
  readonly openExecServerProcess?: CodexRemoteRuntime["openExecServerProcess"];
  readonly nativeAuthenticationAdmission: number | undefined;
  readonly assertExecutionCurrent: () => void;
  readonly assertRemoteShutdownCurrent?: () => void;
  managedRoute: ManagedProviderRouteBinding | undefined;
  smartRoute: ManagedProviderSmartRoutingBinding | undefined;
  managedOperation: { readonly id: string; lease?: ManagedProviderOperationLease } | undefined;
  routeUnknown: boolean;
  readonly sessionId: string;
  readonly threadId: string;
  readonly targetId: string;
  readonly targetWorkspaceRoot: string;
  readonly binding: NativeSessionBinding;
  readonly sessionGeneration: number;
  readonly backendInstanceGeneration: number;
  readonly dispatchLifetime: AbortController;
  context: AdapterContext;
  activeTurnContext?: AdapterContext;
  partnerLearningTurn?: PartnerLearningTurnHandle;
  hostGeneration: number;
  subscription?: HostSubscription;
  subscriptionFlight?: Promise<HostSubscription>;
  state: TranslatorState;
  readonly pendingServerRequests: Map<string, PendingServerRequest>;
  readonly pendingMcpCalls: Set<PendingMcpCall>;
  readonly nativeTasks: CodexNativeTaskProjection;
  readonly openMcpBridge?: CodexReadScope["openMcpBridge"];
  readonly mcp?: CodexMcpRuntimeLease;
  /** Local create isolated the native profile before the durable Session existed. */
  readonly mcpPending: boolean;
  readonly nativeConfiguration?: JsonObject;
  readonly workingContextWindow: number | undefined;
  nativeWebMode?: JsonValue;
  policyRevoked?: boolean;
  readonly nativeSkills?: NativeSkillSnapshot | undefined;
  readonly nativeMemoryDirectory?: string;
  providerId?: string;
  modelId?: string;
  effort?: string;
  fastMode: boolean | "ultrafast";
  name?: string;
  permissionMode: PermissionMode;
  planMode: boolean;
  collaborationTouched: boolean;
  defaultCollaborationMarkerPending: boolean;
  pendingTurnStart?: {
    readonly planMode: boolean;
    readonly context: AdapterContext;
    readonly yieldClaim?: YieldContinuationClaim;
    readonly partnerLearningTurn?: PartnerLearningTurnHandle;
  };
  readonly planTurnIds: Set<string>;
  readonly planTextByTurn: Map<string, string>;
  readonly planContextByTurn: Map<string, AdapterContext>;
  readonly nativeFileChanges: Map<string, { readonly review: JsonValue | undefined; readonly approval: string | undefined }>;
  readonly yieldedExecCellsByTurnId: Map<string, Map<string, YieldedExecCell[]>>;
  rejectedTurnRetry?: RejectedTurnRetry;
  yieldContinuation?: YieldContinuationClaim;
  yieldContinuationStartFlight?: Promise<void>;
  yieldTerminalOwner?: YieldContinuationClaim;
  readonly retiredYieldContinuationsByClientId: Map<string, RetiredYieldContinuation>;
  readonly retiredYieldContinuationsByTurnId: Map<string, RetiredYieldContinuation>;
  planReview?: {
    readonly interactionId: string;
    readonly turnId: string;
    readonly abort: AbortController;
  };
  readonly runtimePolicy: "standard" | "review_read_only";
  readonly reviewWorkingDirectory?: string;
  closed: boolean;
  disconnectTerminalEmitted: boolean;
  compaction?: CompactionWaiter;
  rewindUnknown: boolean;
}

interface RejectedTurnRetry {
  readonly context: AdapterContext;
  readonly request: JsonObject;
  readonly hostGeneration: number;
  turnId?: string;
  failure?: CodexRejectedTurnKind;
  kind?: CodexRejectedTurnKind;
  attempts: number;
  unsafe: boolean;
  startingNativeTurn: boolean;
  confirmed?: boolean;
  stopRequested?: boolean;
  wait?: AbortController;
  start?: Promise<void>;
}

interface YieldContinuationClaim {
  readonly partnerLearningTurn?: PartnerLearningTurnHandle;
  readonly originTurnId: string;
  readonly context: AdapterContext;
  cells: YieldedExecCell[];
  readonly settledCellIds: Set<string>;
  attemptsStarted: number;
  dispatchStarted: boolean;
  stopRequested: boolean;
  terminalClaimed: boolean;
  state: "awaiting" | "starting" | "active" | "cancelled" | "settled";
  continuationTurnId?: string;
  clientUserMessageId?: string;
  abort?: AbortController;
  deferredPlan?: {
    readonly turnId: string;
    readonly markdown: string;
    readonly context: AdapterContext;
  };
  retired?: RetiredYieldContinuation;
}

interface RetiredYieldContinuation {
  readonly clientUserMessageId: string;
  readonly context: AdapterContext;
  readonly turnIds: Set<string>;
  readonly interruptFlights: Map<string, Promise<void>>;
  readonly terminalClaimed: boolean;
}

interface YieldContinuationDispatch {
  readonly claim: YieldContinuationClaim;
  readonly attempt: number;
  readonly clientUserMessageId: string;
  readonly signal: AbortSignal;
}

type CompletedPlan = {
  readonly turnId: string;
  readonly markdown: string;
  readonly context: AdapterContext;
};

interface YieldTurnResolution {
  readonly events: readonly import("@joko/core").EventPayload[];
  readonly logicalTerminal: boolean;
  readonly startClaim?: YieldContinuationClaim;
  readonly plan?: CompletedPlan;
  readonly failure?: "no_progress" | "retry_exhausted";
}

interface CodexReadScope {
  readonly host: AppServerHost;
  readonly hostGeneration?: number;
  readonly processProviderId?: string;
  readonly workspaceRoot: string;
  readonly profileKey: string;
  readonly remote: boolean;
  readonly pathStyle: "posix" | "win32";
  readonly assertNewSessionAdmitted?: CodexRemoteRuntime["assertNewSessionAdmitted"];
  readonly openExecServerProcess?: CodexRemoteRuntime["openExecServerProcess"];
  readonly openMcpBridge?: CodexRemoteRuntime["openMcpBridge"];
  readonly prepareNativeSkills?: CodexRemoteRuntime["prepareNativeSkills"];
  readonly assertRemoteShutdownCurrent?: () => void;
  readonly assertAuthorityCurrent: () => void;
  readonly assertCurrent: () => void;
}

interface PendingServerRequest {
  readonly threadId: string;
  readonly turnId: string;
  readonly cancel: () => void;
  cancelled: boolean;
}

interface CompactionWaiter {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly timer: NodeJS.Timeout;
}

const NATIVE_REFERENCE_PREFIX = "codex-thread:";
const NATIVE_REFERENCE_VERSION = 1;
export { CODEX_APP_SERVER_VERSION };
const MANAGED_PROCESS_PROVIDER = "joko-managed";
const SMART_PROCESS_PROVIDER = "joko-smart";
const REVIEW_PERMISSION_PROFILE = "joko-review-readonly";
const REVIEW_MAXIMUM_INVENTORY_ITEMS = 4_096;
const REVIEW_MAXIMUM_INVENTORY_PAGES = 100;
const REVIEW_MAXIMUM_READ_BYTES = 512 * 1024;
const REVIEW_MAXIMUM_OUTPUT_BYTES = 64 * 1024;
const REVIEW_MAXIMUM_WALK_ENTRIES = 5_000;
const REVIEW_MAXIMUM_GREP_FILES = 2_000;
const REVIEW_MAXIMUM_GREP_BYTES = 16 * 1024 * 1024;
const REVIEW_MAXIMUM_RESULTS = 500;
const MAXIMUM_PLAN_REVIEW_BYTES = 1024 * 1024;
const YIELD_CONTINUATION_MAX_ATTEMPTS = 2;
const REVIEW_DYNAMIC_TOOL_NAMES = new Set(["joko_read", "joko_grep", "joko_find", "joko_ls"]);
const REVIEW_DISABLED_FEATURES = [
  "apps",
  "artifact",
  "auth_elicitation",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "chronicle",
  "code_mode",
  "code_mode_host",
  "code_mode_only",
  "computer_use",
  "default_mode_request_user_input",
  "deferred_executor",
  "enable_mcp_apps",
  "executor_capability_discovery",
  "external_agent_memory_import",
  "fast_mode",
  "goals",
  "hooks",
  "image_generation",
  "in_app_browser",
  "in_app_chat",
  "in_app_dictation",
  "in_app_local_automation",
  "in_app_updates",
  "memories",
  "multi_agent",
  "multi_agent_v2",
  "network_proxy",
  "plugin_sharing",
  "plugins",
  "prevent_idle_sleep",
  "realtime_conversation",
  "recommended_plugins",
  "remote_plugin",
  "request_permissions_tool",
  "shell_snapshot",
  "shell_tool",
  "skill_mcp_dependency_install",
  "skill_search",
  "sleep_tool",
  "standalone_web_search",
  "tool_call_mcp_elicitation",
  "tool_suggest",
  "unified_exec",
  "view_image",
  "web_search_cached",
  "web_search_request",
  "workspace_dependencies"
] as const;
const REVIEW_SENSITIVE_PATH_SEGMENTS = new Set([
  ".agents",
  ".aws",
  ".azure",
  ".claude",
  ".codex",
  ".config",
  ".docker",
  ".git",
  ".gnupg",
  ".kube",
  ".ssh",
  ".joko-server",
  "node_modules"
]);
const REVIEW_CREDENTIAL_GLOB_PATTERNS = [
  "**/.env",
  "**/.env.*",
  "**/.ssh/**",
  "**/.aws/**",
  "**/.gnupg/**",
  "**/.kube/**",
  "**/.docker/**",
  "**/.azure/**",
  "**/.claude/**",
  "**/.codex/**",
  "**/.netrc",
  "**/.npmrc",
  "**/.pgpass",
  "**/.pypirc",
  "**/.git-credentials",
  "**/.cargo/credentials*",
  "**/.m2/settings*.xml",
  "**/credentials.json",
  "**/auth.json",
  "**/environ",
  "**/*.pem",
  "**/*.p12",
  "**/*.pfx",
  "**/*.key",
  "**/id_rsa",
  "**/id_ed25519",
  "**/id_ecdsa",
  "**/id_dsa",
  "**/.git/**",
  "**/node_modules/**"
] as const;

export class CodexBackendAdapter extends CapabilityDrivenBackendAdapter implements CodexNativeAccountOperations, ProviderAuthenticationRevocation {
  readonly hostedExecutionCapabilities = { toolsOnSource: true, isolatedGuests: true } as const;
  readonly nativeTextInferenceCapabilities = { pluginOneshot: true, maxTokens: false } as const;
  readonly id: string;
  readonly #instanceGeneration: number;
  readonly #providerId: string;
  readonly #hosted: CodexHostedExecution | undefined;
  readonly #nativeExecution: CodexNativeExecutionOptions | undefined;
  readonly #nativeEnvironments = new Map<string, { readonly generation: number; readonly host: AppServerHost;
    readonly targetId: string; readonly root: string; readonly environment: CodexNativeExecutionEnvironment }>();
  readonly #nativePreparationContexts = new Map<string, Set<{ readonly context: AdapterContext }>>();
  #host: AppServerHost;
  readonly #ownsHost: boolean;
  readonly #ownedHostOptions: AppServerHostOptions | undefined;
  readonly #accountHostOptions: AppServerHostOptions;
  readonly #accountResetHosts = new Set<AppServerHost>();
  readonly #providerHosts = new Map<string, AppServerHost>();
  readonly #summaryProviders = new WeakMap<AppServerHost, JsonObject>();
  readonly #resolveServerCompaction: CodexAdapterOptions["resolveServerCompaction"];
  #accountResetQueue: Promise<void> = Promise.resolve();
  #accountResetPending = 0;
  readonly #resolvers: CodexInputResolvers;
  readonly #translator = new CodexEventTranslator();
  readonly #maximumModels: number;
  readonly #maximumDiscoveredThreads: number;
  readonly #maximumCatalogEntries: number;
  readonly #maximumPaginationPages: number;
  readonly #maximumHistoryTurns: number;
  readonly #maximumHistoryItems: number;
  readonly #maximumHistoryBytes: number;
  readonly #maximumHistoryEvents: number;
  readonly #maximumHistoryPages: number;
  readonly #historyReadTimeoutMs: number;
  readonly #now: () => number;
  readonly #hostCapabilities: ReadonlySet<HostComposedCapability>;
  readonly #compactionTimeoutMs: number;
  readonly #profileDirectory: string;
  readonly #localThreadHistory: LocalCodexHistory | undefined;
  readonly #customCatalogHome: string | undefined;
  readonly #activeProfileKey: Promise<string>;
  readonly #catalogProfileDirectories: readonly string[] | undefined;
  readonly #catalogSources = new Map<string, CodexCatalogSource>();
  readonly #catalogEntrySources = new WeakMap<NativeSessionCatalogEntry, CodexCatalogSource>();
  readonly #remoteRuntimes: CodexRemoteRuntimePort | undefined;
  readonly #localMcpBridge: CodexAdapterOptions["localMcpBridge"];
  readonly #prepareLocalMcpBridge: CodexAdapterOptions["prepareLocalMcpBridge"];
  readonly #hostedMcpBridge: CodexHostedExecutionOptions["openMcpBridge"];
  readonly #resolveNativeMemoryEnabled: CodexAdapterOptions["resolveNativeMemoryEnabled"];
  readonly #resolveNativeSkills: ApprovedSkillResolver | undefined;
  readonly #resolveNativeSkillPolicy: NativeSkillPolicyResolver | undefined;
  readonly #taskShellEnv: CodexAdapterOptions["taskShellEnv"];
  #catalogMaterializationTail: Promise<void> = Promise.resolve();
  #nativeMemoryReconcileTail: Promise<void> = Promise.resolve();
  readonly #nativeMemoryOverrides = new Map<AppServerHost, {
    readonly hostGeneration: number;
    readonly enabled: boolean;
    readonly threadsPrepared: boolean;
  }>();
  readonly #sessions = new Map<string, SessionRuntime>();
  readonly #freshNativeHistory = new WeakMap<SessionRuntime, { readonly thread: NativeThread; readonly revision: bigint }>();
  readonly #sessionMutations = new Map<string, { count: number; rewinding: boolean }>();
  #models: readonly ProviderModel[] = [];
  readonly #managedProviders: ManagedProviderRuntimePort | undefined;
  readonly #smartRouting: CodexSmartRoutingPreparation | undefined;
  #smartRoutingRoutes: readonly ManagedProviderSmartRoutingRoute[] = [];
  #smartModelCatalog?: CodexModelCatalog;
  #smartRoutingApplied = false;
  #smartRoutingUnavailableReason: string;
  #smartRoutingRuntimeRevision: string;
  #smartRoutingHostReady = false;
  #smartLaunchArgs: readonly string[] = [];
  #smartRoutingHostFlight: Promise<number> | undefined;
  #account: CodexAccountSnapshot | undefined;
  #nativeAuthenticationEpoch = 0;
  #modelContextCatalogOwner?: { readonly accountKey: string; readonly identity: string };
  #accountUsageLoginEpoch = 0;
  #accountUsageLoginRequests = 0;
  #accountUsageRequest = 0;
  #accountUsageSnapshot?: { readonly host: AppServerHost; readonly generation: number; readonly epoch: number;
    readonly loginEpoch: number; readonly request: number; readonly value: CodexAccountUsageSnapshot };
  #hostedAuthenticationRefreshTail: Promise<void> = Promise.resolve();
  readonly #nativeTextFlights = new Set<AbortController>();
  #nativeAuthenticationRevoked = false;
  #nativeAuthenticationLogoutCompletedEpoch: number | undefined;
  #disposed = false;
  readonly #releasedRemoteSkillSnapshots = new WeakSet<NativeSkillSnapshot>();
  #disposeFlight: Promise<void> | undefined;
  #forceDisposeFlight: Promise<void> | undefined;

  constructor(options: CodexAdapterOptions) {
    super();
    this.id = options.id ?? "codex";
    this.#instanceGeneration = options.instanceGeneration;
    this.#providerId = options.providerId ?? "openai";
    this.#hosted = options.hostedExecution === undefined ? undefined : new CodexHostedExecution(options.hostedExecution);
    this.#nativeExecution = options.nativeExecution;
    if (this.#hosted && (options.host !== undefined || options.remoteRuntimes !== undefined
      || options.localMcpBridge !== undefined || options.prepareLocalMcpBridge !== undefined
      || options.resolveNativeSkills !== undefined || options.resolveNativeSkillPolicy !== undefined
      || options.resolveNativeMemoryEnabled !== undefined || options.resolveServerCompaction !== undefined || options.smartRouting !== undefined)) {
      throw new TypeError("A hosted native process cannot borrow a local runtime, resources or subagent routing.");
    }
    const hostedGuest = this.#hosted?.execution.trust === "guest" ? this.#hosted.execution : undefined;
    if (hostedGuest && (!options.appServer?.transport?.env
      || options.appServer.transport.env["CODEX_HOME"] !== hostedGuest.guestHome
      || options.managedProviders?.listProviders().some(provider => provider.providerId !== hostedGuest.providerId))) {
      throw new TypeError("A shared native process requires its own Codex home and Provider snapshot.");
    }
    this.#managedProviders = options.managedProviders;
    this.#smartRouting = options.smartRouting;
    const transportArgs = options.appServer?.transport?.args ?? ["app-server", "--listen", "stdio://"];
    const ownedHostOptions: AppServerHostOptions = {
      ...options.appServer,
      transport: {
        ...options.appServer?.transport,
        args: this.#hosted?.execution.trust === "guest" ? withoutCodexSpawnModelOverrides(transportArgs) : [...transportArgs],
        ...(options.managedProviders === undefined ? {} : { managedEnvironment: options.managedProviders.environment })
      }
    };
    this.#host = options.host ?? new AppServerHost(ownedHostOptions);
    this.#ownsHost = options.host === undefined;
    this.#ownedHostOptions = options.host === undefined ? ownedHostOptions : undefined;
    this.#accountHostOptions = options.appServer ?? {};
    this.#smartRoutingUnavailableReason = options.smartRouting?.unavailableReason
      ?? "Smart subagent routing is not configured on this Orchestrator node.";
    this.#smartRoutingRuntimeRevision = options.smartRouting?.revision ?? "unconfigured";
    this.#resolvers = {
      ...(options.readBlob === undefined ? {} : { readBlob: options.readBlob }),
      ...(options.resolveFile === undefined ? {} : { resolveFile: options.resolveFile }),
      ...(options.resolveArtifactMention === undefined ? {} : { resolveArtifactMention: options.resolveArtifactMention }),
      ...(options.maximumBlobBytes === undefined ? {} : { maximumBlobBytes: options.maximumBlobBytes }),
      ...(options.maximumAggregateBlobBytes === undefined ? {} : { maximumAggregateBlobBytes: options.maximumAggregateBlobBytes }),
      ...(options.maximumFileBytes === undefined ? {} : { maximumFileBytes: options.maximumFileBytes }),
      ...(options.maximumPromptTextBytes === undefined ? {} : { maximumPromptTextBytes: options.maximumPromptTextBytes }),
      ...(options.maximumInputItems === undefined ? {} : { maximumInputItems: options.maximumInputItems })
    };
    this.#maximumModels = options.maximumModels ?? 1_000;
    this.#maximumDiscoveredThreads = options.maximumDiscoveredThreads ?? 1_000;
    this.#maximumCatalogEntries = options.maximumCatalogEntries ?? 10_000;
    this.#maximumPaginationPages = options.maximumPaginationPages ?? 100;
    this.#maximumHistoryTurns = options.maximumHistoryTurns ?? 10_000;
    this.#maximumHistoryItems = options.maximumHistoryItems ?? 100_000;
    this.#maximumHistoryBytes = options.maximumHistoryBytes ?? 32 * 1024 * 1024;
    this.#maximumHistoryEvents = options.maximumHistoryEvents ?? 250_000;
    this.#maximumHistoryPages = options.maximumHistoryPages ?? 100;
    this.#historyReadTimeoutMs = options.historyReadTimeoutMs ?? 30_000;
    this.#now = options.now ?? Date.now;
    this.#hostCapabilities = validatedHostCapabilities(options.hostCapabilities);
    this.#compactionTimeoutMs = options.compactionTimeoutMs ?? 120_000;
    const explicitProfileDirectory = options.profileDirectory
      ?? options.appServer?.transport?.env?.["CODEX_HOME"]
      ?? process.env["CODEX_HOME"];
    this.#profileDirectory = resolve(explicitProfileDirectory ?? join(homedir(), ".codex"));
    this.#localThreadHistory = options.hostedExecution ? undefined : options.localThreadHistory;
    this.#customCatalogHome = explicitProfileDirectory === undefined ? undefined : this.#profileDirectory;
    this.#activeProfileKey = realpath(this.#profileDirectory)
      .catch(() => this.#profileDirectory)
      .then((directory) => codexProfileKey(directory));
    this.#catalogProfileDirectories = options.catalogProfileDirectories === undefined
      ? undefined
      : [...options.catalogProfileDirectories];
    this.#remoteRuntimes = options.remoteRuntimes;
    this.#resolveNativeSkills = options.resolveNativeSkills;
    this.#resolveNativeSkillPolicy = options.resolveNativeSkillPolicy;
    this.#taskShellEnv = options.taskShellEnv;
    this.#localMcpBridge = options.hostedExecution?.openMcpBridge ?? options.localMcpBridge;
    this.#prepareLocalMcpBridge = options.prepareLocalMcpBridge;
    this.#hostedMcpBridge = options.hostedExecution?.openMcpBridge;
    this.#resolveNativeMemoryEnabled = options.resolveNativeMemoryEnabled;
    this.#resolveServerCompaction = options.resolveServerCompaction;
    if (!Number.isSafeInteger(this.#instanceGeneration) || this.#instanceGeneration < 1) {
      throw new TypeError("Codex Backend instance generation must be a positive integer.");
    }
    if (!Number.isSafeInteger(this.#maximumModels) || this.#maximumModels < 1
      || !Number.isSafeInteger(this.#maximumDiscoveredThreads) || this.#maximumDiscoveredThreads < 1
      || !Number.isSafeInteger(this.#maximumCatalogEntries) || this.#maximumCatalogEntries < 1
      || !Number.isSafeInteger(this.#maximumPaginationPages) || this.#maximumPaginationPages < 1
      || !Number.isSafeInteger(this.#maximumHistoryTurns) || this.#maximumHistoryTurns < 1
      || !Number.isSafeInteger(this.#maximumHistoryItems) || this.#maximumHistoryItems < 1
      || !Number.isSafeInteger(this.#maximumHistoryBytes) || this.#maximumHistoryBytes < 1
      || !Number.isSafeInteger(this.#maximumHistoryEvents) || this.#maximumHistoryEvents < 1
      || !Number.isSafeInteger(this.#maximumHistoryPages) || this.#maximumHistoryPages < 1
      || !Number.isSafeInteger(this.#historyReadTimeoutMs) || this.#historyReadTimeoutMs < 1
      || !Number.isSafeInteger(this.#compactionTimeoutMs) || this.#compactionTimeoutMs < 1) {
      throw new TypeError("Codex bounds and timeouts must be positive integers.");
    }
    for (const bound of [
      options.maximumBlobBytes,
      options.maximumAggregateBlobBytes,
      options.maximumPromptTextBytes,
      options.maximumInputItems
    ]) {
      if (bound !== undefined && (!Number.isSafeInteger(bound) || bound < 1)) {
        throw new TypeError("Codex input bounds must be positive integers.");
      }
    }
  }

  async describe(): Promise<BackendDescriptor> {
    this.#assertOpen();
    try {
      await this.#ensureLocalHostStarted();
    } catch (error) {
      const notInstalled = error instanceof TransportFault && error.code === "spawn_failed";
      return this.#descriptor({
        version: "unavailable",
        health: "unavailable",
        installationState: notInstalled ? "not_installed" : "error",
        authenticationState: "error",
        diagnostics: ["The Codex stable app-server handshake is unavailable."],
        error: {
          code: notInstalled ? "CODEX_NOT_INSTALLED" : "CODEX_APP_SERVER_UNAVAILABLE",
          message: notInstalled ? "The Codex executable is not installed." : "The Codex app-server is unavailable.",
          phase: "probe",
          retryable: true,
          stateMayHaveChanged: false,
          recovery: notInstalled ? "Install a compatible Codex CLI and retry." : "Restart the Codex app-server and retry the stable handshake."
        }
      });
    }
    const diagnostics: string[] = [];
    let account: CodexAccountSnapshot | undefined;
    try {
      account = await this.readAccount();
    } catch {
      diagnostics.push("Codex account state could not be refreshed.");
    }
    if (account !== undefined && codexAccountModelsAvailable(account.authenticationState)) {
      try {
        await this.listModels();
      } catch {
        diagnostics.push("Codex model catalog could not be refreshed.");
      }
    }
    this.#models = this.#withManagedModels(this.#models);
    const authenticationState = this.#account?.authenticationState ?? "error";
    return this.#descriptor({
      version: versionFromUserAgent(this.#host.initializeResult?.userAgent),
      health: diagnostics.length === 0 ? "healthy" : "degraded",
      installationState: "installed",
      authenticationState,
      diagnostics
    });
  }

  async getRuntimeProcessUsage(): Promise<RuntimeProcessUsageSnapshot> {
    this.#assertOpen();
    const host = this.#host;
    if (!host.processInspectionSupported) {
      throw adapterError({
        code: "CODEX_RUNTIME_PROCESS_USAGE_UNAVAILABLE",
        message: "The local Codex control-plane process cannot be inspected.",
        phase: "probe",
        retryable: true,
        recovery: "Use a service node with exact local process inspection support."
      });
    }
    const usage = (await Promise.all([host, ...this.#providerHosts.values(), ...this.#accountResetHosts].filter(candidate => candidate.processInspectionSupported)
      .map(candidate => candidate.inspectProcessUsage()))).flat();
    if (host !== this.#host) return { capturedAt: this.#now(), processes: [] };
    return {
      capturedAt: this.#now(),
      processes: usage.map((process) => ({
        role: "control-plane" as const,
        pid: process.pid,
        cpuPercent: process.cpuPercent,
        memoryKb: process.memoryKb,
        processCount: process.processCount,
        terminable: false as const
      }))
    };
  }

  /**
   * Smart-routing flags are process-wide. Probe the executable without them,
   * then install them only after the exact audited app-server has identified
   * itself. No product Session can receive the provisional host.
   */
  async #ensureLocalHostStarted(signal?: AbortSignal): Promise<number> {
    this.#assertOpen();
    signal?.throwIfAborted();
    if (this.#smartRoutingHostReady) return await waitForAbortable(this.#host.ensureStarted(), signal);
    if (this.#smartRoutingHostFlight !== undefined) return await waitForAbortable(this.#smartRoutingHostFlight, signal);
    const flight = this.#configureSmartRoutingHost().then((generation) => {
      this.#smartRoutingHostReady = true;
      return generation;
    }).finally(() => {
      if (this.#smartRoutingHostFlight === flight) this.#smartRoutingHostFlight = undefined;
    });
    this.#smartRoutingHostFlight = flight;
    return await waitForAbortable(flight, signal);
  }

  async #configureSmartRoutingHost(): Promise<number> {
    const baseHost = this.#host;
    const baseGeneration = await baseHost.ensureStarted();
    this.#assertOpen();
    const preparation = this.#smartRouting;
    if (preparation?.applied !== true) {
      this.#smartRoutingApplied = false;
      this.#smartRoutingUnavailableReason = preparation?.unavailableReason
        ?? "Smart subagent routing is not configured on this Orchestrator node.";
      return baseGeneration;
    }
    if (!supportsNativeCollaboration(baseHost.initializeResult?.userAgent)) {
      this.#smartRoutingApplied = false;
      this.#smartRoutingUnavailableReason = unsupportedSmartRoutingRuntime(baseHost.initializeResult?.userAgent);
      return baseGeneration;
    }
    let generation: Pick<CodexSmartRoutingGeneration, "revision" | "routes" | "nativeRoutes" | "launchArgs" | "modelCatalog"> = preparation;
    const nativeAccountAvailable = await this.#probeNativeAccountAvailability(baseHost);
    if (!nativeAccountAvailable) {
      if (preparation.managedOnly === undefined) {
        this.#smartRoutingApplied = false;
        this.#smartRoutingRoutes = [];
        this.#smartRoutingRuntimeRevision = preparation.managedOnlyInspection?.revision ?? preparation.revision;
        this.#smartRoutingUnavailableReason = "The current Codex native account is unavailable and no authorized managed smart-routing candidate remains.";
        return baseGeneration;
      }
      generation = preparation.managedOnly;
    }
    this.#smartRoutingRoutes = [
      ...generation.routes,
      ...(nativeAccountAvailable ? generation.nativeRoutes : [])
    ];
    this.#smartRoutingRuntimeRevision = generation.revision;
    this.#smartModelCatalog = generation.modelCatalog;
    if (!this.#ownsHost) {
      // An injected host is caller-owned; the caller also owns its launch
      // contract. The exact handshake is still required before route use.
      this.#smartRoutingApplied = true;
      this.#smartRoutingUnavailableReason = "";
      return baseGeneration;
    }

    const ownedOptions = this.#ownedHostOptions;
    if (ownedOptions === undefined) throw new TransportFault("closed", "The Codex app-server launch owner is unavailable.");
    await baseHost.shutdown();
    this.#assertOpen();
    const smartHost = new AppServerHost({
      ...ownedOptions,
      transport: {
        ...ownedOptions.transport,
        args: [...(ownedOptions.transport?.args ?? ["app-server", "--listen", "stdio://"]), ...generation.launchArgs]
      }
    });
    this.#host = smartHost;
    let smartFailureReason: string | undefined;
    try {
      const smartGeneration = await smartHost.ensureStarted();
      this.#assertOpen();
      if (supportsNativeCollaboration(smartHost.initializeResult?.userAgent)) {
        this.#smartLaunchArgs = generation.launchArgs;
        this.#smartRoutingApplied = true;
        this.#smartRoutingUnavailableReason = "";
        return smartGeneration;
      }
      smartFailureReason = unsupportedSmartRoutingRuntime(smartHost.initializeResult?.userAgent);
    } catch (error) {
      if (this.#disposed) throw error;
      smartFailureReason = "The audited Codex smart-routing process generation could not be started; native routing remains active.";
    }

    await smartHost.forceShutdown().catch(() => undefined);
    this.#assertOpen();
    const fallbackHost = new AppServerHost(ownedOptions);
    this.#host = fallbackHost;
    const fallbackGeneration = await fallbackHost.ensureStarted();
    this.#assertOpen();
    this.#smartRoutingApplied = false;
    this.#smartRoutingUnavailableReason = smartFailureReason;
    return fallbackGeneration;
  }

  async #probeNativeAccountAvailability(host: AppServerHost): Promise<boolean> {
    const observationEpoch = this.#nativeAuthenticationEpoch;
    const replacementEvidenceEpoch = this.#nativeAuthenticationLogoutCompletedEpoch === observationEpoch
      ? observationEpoch
      : undefined;
    try {
      const response = await host.request("account/read", { refreshToken: false });
      const record = objectValue(response.value, "account read result");
      const snapshot = accountSnapshot(record["account"], record["requiresOpenaiAuth"] === true);
      this.#observeNativeAccountSnapshot(observationEpoch, replacementEvidenceEpoch, snapshot);
      if (!codexAccountModelsAvailable(snapshot.authenticationState)) this.#models = [];
      return codexAccountModelsAvailable(snapshot.authenticationState);
    } catch {
      if (observationEpoch === this.#nativeAuthenticationEpoch
        && replacementEvidenceEpoch === this.#nativeAuthenticationLogoutCompletedEpoch) {
        this.#account = undefined;
        this.#models = [];
      }
      return false;
    }
  }

  subagentSmartRoutingState(): {
    readonly desired: boolean;
    readonly applied: boolean;
    readonly unavailableReason: string;
    readonly runtimeRevision: string;
    readonly instanceGeneration: number;
  } {
    return {
      desired: this.#smartRouting?.desired === true,
      applied: this.#smartRoutingApplied,
      unavailableReason: this.#smartRoutingUnavailableReason,
      runtimeRevision: this.#smartRoutingRuntimeRevision,
      instanceGeneration: this.#instanceGeneration
    };
  }

  /** Re-read only the bounded, credential-free inputs that determine the next process generation. */
  async inspectDesiredSubagentSmartRouting(desired: boolean): Promise<CodexSmartRoutingInspection> {
    this.#assertOpen();
    const inspected = await inspectCodexSmartRouting({
      desired,
      codexHome: this.#profileDirectory,
      executable: this.#ownedHostOptions?.transport?.command,
      nativeProviderId: this.#providerId,
      managedCandidates: this.#managedProviders?.listSmartRoutingCandidates?.() ?? [],
      includeNativeCandidates: this.#account !== undefined
        && codexAccountModelsAvailable(this.#account.authenticationState)
    });
    if (desired && this.#smartRoutingHostReady && this.#host.initializeResult !== undefined
      && !supportsNativeCollaboration(this.#host.initializeResult.userAgent)) {
      return {
        revision: this.#smartRoutingRuntimeRevision,
        candidateCount: 0,
        unavailableReason: unsupportedSmartRoutingRuntime(this.#host.initializeResult.userAgent)
      };
    }
    return inspected;
  }

  async reconcileNativeMemory(): Promise<"immediate" | "next_session"> {
    if (this.#resolveNativeMemoryEnabled === undefined) return this.unsupported("memory.native");
    return this.#withNativeMemoryReconcile(async () => {
      this.#assertOpen();
      const hostGeneration = this.#host.generation;
      if (this.#host.initializeResult === undefined || !this.#host.isActiveGeneration(hostGeneration)) {
        return "next_session";
      }
      if (!supportsNativeMemoryRuntime(this.#host)) return this.unsupported("memory.native");
      const enabled = await this.#readNativeMemoryPreference();
      this.#assertOpen();
      if ([...this.#nativeMemoryOverrides].some(([host, value]) => host.isActiveGeneration(value.hostGeneration)
        && value.threadsPrepared && value.enabled !== enabled)) return "next_session";
      for (const host of [this.#host, ...this.#providerHosts.values()]) {
        if (!host.isActiveGeneration(host.generation)) continue;
        const result = await this.#applyNativeMemoryPreference(host, enabled, false, () => this.#assertOpen());
        if (result !== "immediate") return result;
      }
      return "immediate";
    });
  }

  nativeMemoryHasPreparedThreads(): boolean {
    return [...this.#nativeMemoryOverrides].some(([host, value]) => value.threadsPrepared && host.isActiveGeneration(value.hostGeneration));
  }

  async readNativeMemoryStatus(signal?: AbortSignal): Promise<NativeMemoryStatus> {
    if (this.#resolveNativeMemoryEnabled === undefined) return this.unsupported("memory.native");
    return this.#withNativeMemoryReconcile(async () => {
      this.#assertOpen();
      if (signal?.aborted) {
        throw this.#requestFailure(
          new TransportFault("closed", "The native-memory status read was cancelled."),
          "probe",
          "CODEX_NATIVE_MEMORY_STATUS_FAILED",
          false
        );
      }
      let hostGeneration: number;
      try {
        hostGeneration = await this.#ensureLocalHostStarted();
      } catch (error) {
        throw this.#requestFailure(error, "probe", "CODEX_NATIVE_MEMORY_STATUS_FAILED", false);
      }
      const assertCurrent = () => {
        this.#assertOpen();
        if (signal?.aborted) {
          throw new TransportFault("closed", "The native-memory status read was cancelled.");
        }
        if (!this.#host.isActiveGeneration(hostGeneration)) {
          throw new TransportFault("process_exited", "The native-memory status owner changed.");
        }
      };
      assertCurrent();
      if (!supportsNativeMemoryRuntime(this.#host)) return this.unsupported("memory.native");
      let response;
      try {
        response = await this.#host.request("config/read", { includeLayers: false }, {
          signal,
          beforeDispatch: assertCurrent
        });
        assertCurrent();
      } catch (error) {
        throw this.#requestFailure(error, "probe", "CODEX_NATIVE_MEMORY_STATUS_FAILED", false);
      }
      let enabled: boolean;
      try {
        const record = objectValue(response.value, "native memory status response");
        const config = objectValue(record["config"], "native memory effective config");
        const features = objectValue(config["features"], "native memory effective features");
        if (typeof features["memories"] !== "boolean") {
          throw new ProtocolShapeError("Native memory enablement is missing");
        }
        enabled = features["memories"];
      } catch {
        throw adapterError({
          code: "CODEX_NATIVE_MEMORY_STATUS_INVALID",
          message: "Codex returned an invalid native-memory status.",
          phase: "probe",
          retryable: false,
          stateMayHaveChanged: false,
          recovery: "Keep the runtime status unavailable until Codex returns the fixed effective configuration shape."
        });
      }
      // config/read describes the process defaults, not the configuration of
      // already loaded threads. A drifted default cannot confirm their state.
      const applied = this.#nativeMemoryOverrides.get(this.#host);
      if ([...this.#nativeMemoryOverrides].some(([host, value]) => host.isActiveGeneration(value.hostGeneration)
        && (host === this.#host || value.threadsPrepared) && value.enabled !== enabled)) return {};
      if (applied?.hostGeneration !== hostGeneration) {
        const desiredEnabled = await this.#readNativeMemoryPreference();
        assertCurrent();
        if (desiredEnabled !== enabled) return {};
      }
      return { enabled };
    });
  }

  async resetNativeMemory(): Promise<NativeMemoryResetResult> {
    if (this.#resolveNativeMemoryEnabled === undefined) return this.unsupported("memory.native");
    return this.#withNativeMemoryReconcile(async () => {
      this.#assertOpen();
      try {
        await this.#ensureLocalHostStarted();
      } catch (error) {
        throw this.#requestFailure(error, "dispatch", "CODEX_NATIVE_MEMORY_RESET_FAILED", false);
      }
      this.#assertOpen();
      if (!supportsNativeMemoryRuntime(this.#host)) return this.unsupported("memory.native");
      let response;
      try {
        response = await this.#host.request("memory/reset", {}, {
          mutation: true,
          beforeDispatch: () => this.#assertOpen()
        });
      } catch (error) {
        throw this.#requestFailure(error, "dispatch", "CODEX_NATIVE_MEMORY_RESET_FAILED", false);
      }
      try {
        objectValue(response.value, "native memory reset response");
      } catch {
        throw adapterError({
          code: "CODEX_NATIVE_MEMORY_RESET_ACK_INVALID",
          message: "Codex did not confirm the native-memory reset.",
          phase: "dispatch",
          retryable: false,
          stateMayHaveChanged: true,
          recovery: "Inspect native memory state before explicitly issuing a new reset operation."
        });
      }
      // The fixed app-server confirms completion but exposes no trustworthy counts.
      return {};
    });
  }

  async validateTarget(target: TargetDescriptor, assertPreparedRemoteCurrent?: () => void): Promise<void> {
    // Registering a local Target validates only its path authority. A missing
    // optional Codex executable must not prevent the Orchestrator from
    // starting; the first runtime-bearing operation performs the audited
    // smart-generation handshake and can retry after installation.
    if (target.remoteWorkspace !== undefined && assertPreparedRemoteCurrent !== undefined) {
      this.#assertOpen();
      this.#assertTargetBackend(target);
      validatedRemoteCodexPathStyle(target);
      if (!this.#remoteRuntimes?.validateRegistration) throw remoteTargetUnsupported();
      await this.#remoteRuntimes.validateRegistration(target, assertPreparedRemoteCurrent);
      return;
    }
    await this.#readScope(target, undefined, { startLocalHost: false });
  }

  adoptTargetDisplayNameChange(targetId: string, previousRevision: bigint, currentRevision: bigint): void {
    this.#assertOpen();
    this.#remoteRuntimes?.adoptTargetDisplayNameChange?.(targetId, previousRevision, currentRevision);
  }

  async createSession(input: CreateNativeSessionInput, context: AdapterContext): Promise<NativeSessionBinding> {
    return this.#withNativeMutation(context, () => this.#createSession(input, context), input);
  }

  async requiresModelProviderHandoff(providerId: string, context: AdapterContext): Promise<boolean> {
    if (this.#hosted !== undefined || context.target.remoteWorkspace !== undefined || context.runtimePolicy === "review_read_only"
      || this.#ownedHostOptions?.transport?.command === undefined) return false;
    const scope = await this.#readScope(context.target, context.signal);
    if (versionFromUserAgent(scope.host.initializeResult?.userAgent) !== CODEX_APP_SERVER_VERSION || !context.binding) return false;
    const current = this.#sessions.get(context.sessionId);
    const saved = current !== undefined && this.#matchesCoreFence(current, context) && this.#isRuntimeCurrent(current, current.hostGeneration)
      ? current.processProviderId ?? current.providerId
      : (await this.#readValidatedNativeThread(threadIdFromBinding(context.binding), context.target, "provision",
          context.signal, parseNativeReference(context.binding.opaqueRef).profileKey, scope)).processProviderId;
    if (!saved) throw invalidNativeReference();
    if (this.#smartRoutingApplied) return saved !== SMART_PROCESS_PROVIDER && !/^joko-smart-[0-9a-f]{32}$/u.test(saved);
    if (this.#managedProviders?.hasProvider(providerId)) {
      return saved !== MANAGED_PROCESS_PROVIDER && saved !== providerId && saved !== nativeManagedChatProviderId(providerId);
    }
    if (saved === SUMMARY_PROVIDER && this.#resolveServerCompaction && providerId === this.#providerId) return false;
    return saved !== providerId;
  }

  hasEmptyModelProviderHandoffSource(binding: NativeSessionBinding, context: AdapterContext): boolean {
    const runtime = this.#sessions.get(context.sessionId);
    if (runtime === undefined || runtime.binding.opaqueRef !== binding.opaqueRef
      || !this.#matchesCoreFence(runtime, context) || !this.#isRuntimeCurrent(runtime, runtime.hostGeneration)
      || runtimeHasProductWork(runtime) || runtime.compaction !== undefined || runtime.nativeTasks.hasActiveTasks()) return false;
    const proof = this.#freshNativeHistory.get(runtime);
    return proof !== undefined && runtime.host.contentRevision(runtime.threadId, runtime.hostGeneration) === proof.revision;
  }

  async forkSessionForModel(source: NativeSessionBinding, input: CreateNativeSessionInput, context: AdapterContext): Promise<NativeSessionBinding> {
    const fork = { ...input, nativeStart: { kind: "new" as const, parentNativeReference: source.opaqueRef } };
    return this.#withNativeMutation(context, async () => {
      this.#assertContextTarget(context, input.target);
      assertStandardReviewContext(context, "fork native history for a new Provider");
      if (!input.target.trusted || input.target.remoteWorkspace !== undefined || this.#hosted !== undefined
        || source.generation + 1 !== context.generation) throw managedRouteUnavailable();
      const threadId = threadIdFromBinding(source);
      const inspected = await this.#readValidatedNativeThread(threadId, input.target, "provision", context.signal,
        parseNativeReference(source.opaqueRef).profileKey).catch(error => { throw this.#nativeThreadReadFailure(error, "provision"); });
      if (inspected.thread.status?.["type"] === "active") throw managedRouteUnavailable();
      inspected.scope.assertCurrent();
      return this.#createSession(fork, context, threadId);
    }, fork);
  }

  async #createSession(input: CreateNativeSessionInput, context: AdapterContext, providerForkSource?: string): Promise<NativeSessionBinding> {
    this.#assertOpen();
    const nativeAuthenticationEpoch = this.#nativeAuthenticationEpoch;
    const runtimePolicy = reviewRuntimePolicy(input, context);
    this.#assertContextTarget(context, input.target);
    if (input.target.remoteWorkspace !== undefined && input.nativeStart?.kind !== "attach") {
      throw remoteMutationUnsupported("create or fork a native Session");
    }
    if (input.nativeStart?.kind === "attach") {
      await this.#readScope(input.target, context.signal, { requireNewSessionAdmission: true });
      const binding = bindingFromReference(input.nativeStart.nativeReference, context.generation);
      const resumed = await this.#resumeSession(binding, context, true);
      return resumed.binding;
    }
    await this.#validateModelSelection(
      input.providerId,
      input.modelId,
      input.effort,
      input.fastMode
    );
    this.#hosted?.assertModel(input.providerId, input.modelId);
    const scope = await this.#taskReadScope(context, input);
    if (input.permissionMode === "bypassPermissions" && !input.target.trusted && this.#hosted === undefined) {
      throw adapterError({
        code: "CODEX_FULL_ACCESS_REQUIRES_TRUST",
        message: "Full access requires a trusted Target.",
        phase: "provision",
        recovery: "Use ask mode or explicitly trust the Target through the product policy flow."
      });
    }
    const cwd = await realpath(input.target.workspaceRoot);
    const forkThreadId = input.nativeStart?.kind === "new" && input.nativeStart.parentNativeReference !== undefined
      ? nativeThreadId(input.nativeStart.parentNativeReference) : undefined;
    const snapshotPrompt = projectSnapshotInstructions(context, true);
    const reviewWorkingDirectory = runtimePolicy === "review_read_only" && !snapshotPrompt
      ? await createReviewWorkingDirectory()
      : undefined;
    let reviewThreadProfile: JsonObject | undefined;
    try {
      if (snapshotPrompt) {
        reviewThreadProfile = snapshotThreadProfile(await this.#buildReviewThreadProfile(cwd, cwd, context.signal, scope.assertCurrent), snapshotPrompt);
      } else if (reviewWorkingDirectory !== undefined) {
        reviewThreadProfile = await this.#buildReviewThreadProfile(cwd, reviewWorkingDirectory);
      }
    } catch (error) {
      if (reviewWorkingDirectory !== undefined) await removeReviewWorkingDirectory(reviewWorkingDirectory);
      throw error;
    }
    try {
      if (!context.privateMemoryDisabled) await this.#prepareNativeMemory(scope, runtimePolicy, context.signal);
    } catch (error) {
      if (reviewWorkingDirectory !== undefined) await removeReviewWorkingDirectory(reviewWorkingDirectory);
      throw error;
    }
    const request = forkThreadId !== undefined
      ? {
          method: "thread/fork",
          params: {
            threadId: forkThreadId,
            cwd,
            excludeTurns: true,
            ...(input.modelId === undefined ? {} : { model: input.modelId }),
            ...(input.providerId === undefined ? {} : { modelProvider: input.providerId }),
            serviceTier: fastServiceTier(input.fastMode),
            ...(providerForkSource === undefined || (input.appendSystemPrompt === undefined && context.appendSystemPrompt === undefined)
              ? {} : { developerInstructions: input.appendSystemPrompt ?? context.appendSystemPrompt }),
            ...permissionParams(input.permissionMode)
          }
        }
      : {
          method: "thread/start",
          params: {
            cwd,
            historyMode: "paginated",
            ...(input.modelId === undefined ? {} : { model: input.modelId }),
            ...(input.providerId === undefined ? {} : { modelProvider: input.providerId }),
            ...(reviewThreadProfile === undefined
              ? { serviceTier: fastServiceTier(input.fastMode) }
              : reviewThreadProfile),
            ...(runtimePolicy === "review_read_only"
              || (input.appendSystemPrompt === undefined && context.appendSystemPrompt === undefined)
              ? {}
              : { developerInstructions: input.appendSystemPrompt ?? context.appendSystemPrompt }),
            ...(runtimePolicy === "review_read_only" ? {} : permissionParams(input.permissionMode))
          }
        };
    const smartRoute = await this.#prepareSmartRoute(input.providerId, input.modelId, context).catch(async (error) => {
      if (reviewWorkingDirectory !== undefined) await removeReviewWorkingDirectory(reviewWorkingDirectory);
      throw error;
    });
    const managedRoute = smartRoute === undefined
      ? await this.#prepareManagedRoute(input.providerId, input.modelId, context).catch(async (error) => {
          if (reviewWorkingDirectory !== undefined) await removeReviewWorkingDirectory(reviewWorkingDirectory);
          throw error;
        })
      : undefined;
    const nativeAuthenticationAdmission = this.#nativeAuthenticationAdmission(
      scope.remote,
      managedRoute,
      smartRoute,
      nativeAuthenticationEpoch
    );
    let nativeConfiguration: JsonObject | undefined;
    let initialMcp: CodexMcpRuntimeLease | undefined;
    if (runtimePolicy === "standard" && (scope.remote || scope.openMcpBridge !== undefined)) {
      try {
        if (this.#hostedMcpBridge || (!scope.remote && this.#prepareLocalMcpBridge)) {
          // A fresh native thread has no rollout to resume. Install the private
          // Source routes at creation; tool admission still requires its live turn.
          const prepared = await this.#openMcpRuntime(scope, undefined, context);
          initialMcp = prepared.mcp;
          nativeConfiguration = prepared.nativeConfiguration;
        } else nativeConfiguration = await this.#buildMcpConfiguration(scope, [], context.signal);
      } catch (error) {
        managedRoute?.dispose();
        smartRoute?.dispose();
        if (reviewWorkingDirectory !== undefined) await removeReviewWorkingDirectory(reviewWorkingDirectory);
        throw error;
      }
    }
    let nativeSkills: NativeSkillSnapshot | undefined;
    if (runtimePolicy === "standard") {
      try {
        const prepared = await this.#prepareSkills(scope, context, nativeConfiguration);
        nativeSkills = prepared.nativeSkills;
        nativeConfiguration = prepared.nativeConfiguration;
      } catch (error) { managedRoute?.dispose(); smartRoute?.dispose(); await initialMcp?.release(); throw error; }
    }
    let response;
    let requesting = false;
    try {
      if (smartRoute !== undefined) (request.params as JsonObject)["modelProvider"] = scope.processProviderId ?? smartRoute.modelProviderId;
      else if (managedRoute !== undefined) (request.params as JsonObject)["modelProvider"] = scope.processProviderId ?? nativeManagedProviderId(managedRoute);
      else if (this.#summaryProviders.has(scope.host)) (request.params as JsonObject)["modelProvider"] = SUMMARY_PROVIDER;
      const managedConfiguration = this.#nativeRouteConfiguration(scope.host, managedRoute, smartRoute, scope.processProviderId);
      const customCatalogConfiguration = await this.#customModelCatalogConfiguration(
        scope.remote, context, input.providerId, input.modelId, managedRoute, smartRoute
      );
      nativeConfiguration = workingContextConfiguration({ ...(nativeConfiguration ?? {}), ...this.#taskLaunchConfiguration(context),
        ...nativeWebPolicyConfiguration(context.nativeToolAuthorization?.snapshot?.() ?? context.policySnapshot),
        ...(customCatalogConfiguration ?? {}) }, context, input.providerId, input.modelId);
      const initialConfiguration: JsonObject = {
        ...(managedConfiguration ?? {}),
        ...(nativeConfiguration ?? {}),
        ...(this.#hosted?.configuration() ?? {}),
        // Product Objectives own continuation, budgets, and pause/resume.
        "features.goals": false
      };
      const previousConfig = (request.params as JsonObject)["config"];
      Object.assign(request.params, {
        config: { ...(isJsonObject(previousConfig) ? previousConfig : {}), ...initialConfiguration },
        ...this.#executionEnvironments(context),
        ...(this.#hosted === undefined ? {} : { developerInstructions: this.#hosted.instructions(input.appendSystemPrompt ?? context.appendSystemPrompt) })
      });
      requesting = true;
      response = await scope.host.request(request.method, request.params, {
        mutation: true,
        signal: context.signal,
        beforeDispatch: () => {
          input.assertNativeCreationCurrent?.();
          scope.assertCurrent();
          this.#assertNativeAuthenticationAdmission(nativeAuthenticationAdmission);
          nativeSkills?.assertCurrent();
        }
      });
    } catch (error) {
      await Promise.allSettled([
        Promise.resolve().then(() => nativeSkills?.dispose()),
        Promise.resolve().then(() => initialMcp?.release()),
        Promise.resolve().then(() => managedRoute?.dispose()),
        Promise.resolve().then(() => smartRoute?.dispose()),
        Promise.resolve().then(() => reviewWorkingDirectory === undefined ? undefined : removeReviewWorkingDirectory(reviewWorkingDirectory))
      ]);
      if (!requesting) throw error;
      throw this.#requestFailure(error, "provision", "CODEX_SESSION_CREATE_FAILED", true);
    }
    let thread: NativeThread;
    let record: JsonObject;
    let binding: NativeSessionBinding;
    let runtime: SessionRuntime;
    let createdThreadId: string | undefined;
    try {
      this.#assertNativeAuthenticationAdmission(nativeAuthenticationAdmission);
      thread = parseThreadResult(response.value);
      if (thread.id === providerForkSource) throw invalidNativeReference();
      createdThreadId = thread.id;
      if (request.method === "thread/start" && thread.historyMode !== "paginated") {
        throw adapterError({
          code: "CODEX_HISTORY_MODE_UNCONFIRMED",
          message: "Codex did not confirm the requested paginated history mode.",
          phase: "provision",
          stateMayHaveChanged: true,
          recovery: "Inspect native Session discovery before explicitly creating another Session."
        });
      }
      record = objectValue(response.value, "session response");
      this.#assertManagedRouteResponse(record, managedRoute, scope.processProviderId);
      if (providerForkSource !== undefined) {
        const expectedProvider = (request.params as JsonObject)["modelProvider"];
        await assertNativeThreadTarget(thread, thread.id, cwd, "provision");
        if (typeof expectedProvider !== "string" || record["modelProvider"] !== expectedProvider
          || record["model"] !== input.modelId) throw managedRouteUnavailable(true);
      }
      const observedModelId = optionalString(record["model"]) ?? input.modelId;
      if (smartRoute !== undefined) {
        if (record["modelProvider"] !== (scope.processProviderId ?? smartRoute.modelProviderId) || observedModelId === undefined) throw smartRouteUnavailable(true);
        smartRoute.bindRoot({
          threadId: thread.id,
          providerId: input.providerId ?? this.#providerId,
          modelId: observedModelId
        });
      }
      if (snapshotPrompt) {
        assertReviewThreadStarted(record, thread, cwd, cwd, false);
      } else if (runtimePolicy === "review_read_only") {
        if (reviewWorkingDirectory === undefined) throw invalidReviewProfile();
        assertReviewThreadStarted(record, thread, cwd, reviewWorkingDirectory);
      }
      binding = bindingForThread(thread.id, context.generation, scope.profileKey);
      runtime = await this.#installRuntime({
        scope,
        thread,
        binding,
        context,
        hostGeneration: response.hostGeneration,
        initialEmptyStart: request.method === "thread/start" && thread.historyMode === "paginated" && thread.turns.length === 0,
        permissionMode: input.permissionMode,
        managedRoute,
        smartRoute,
        mcp: initialMcp,
        mcpPending: runtimePolicy === "standard" && !scope.remote && scope.openMcpBridge !== undefined && initialMcp === undefined,
        nativeConfiguration,
        providerId: managedRoute?.providerId ?? (smartRoute === undefined
          ? this.#publicProviderId(scope.host, record) ?? input.providerId
          : input.providerId ?? this.#providerId),
        modelId: observedModelId,
        effort: input.effort ?? optionalString(record["reasoningEffort"]) ?? optionalString(record["effort"]),
        fastMode: Object.hasOwn(record, "serviceTier")
          ? isFastServiceTier(record["serviceTier"])
          : input.fastMode,
        observedFastMode: observedFastServiceTier(record),
        name: input.name ?? thread.name ?? undefined,
        nativeAuthenticationAdmission,
        nativeSkills,
        ...(reviewWorkingDirectory === undefined ? {} : { reviewWorkingDirectory })
      });
      if (request.method === "thread/start" && thread.historyMode === "paginated" && thread.turns.length === 0) {
        const revision = scope.host.contentRevision(thread.id, response.hostGeneration);
        if (revision !== undefined) this.#freshNativeHistory.set(runtime, { thread, revision });
      }
    } catch (error) {
      managedRoute?.dispose();
      smartRoute?.dispose();
      await nativeSkills?.dispose();
      await initialMcp?.release();
      if (createdThreadId !== undefined) {
        await scope.host.releaseUnboundThread(createdThreadId, response.hostGeneration).catch(() => undefined);
      }
      if (reviewWorkingDirectory !== undefined) await removeReviewWorkingDirectory(reviewWorkingDirectory);
      throw error;
    }
    if (input.name !== undefined) {
      await scope.host.request("thread/name/set", { threadId: thread.id, name: input.name }, {
        mutation: true,
        signal: context.signal,
        beforeDispatch: () => {
          scope.assertCurrent();
          this.#assertNativeAuthenticationAdmission(nativeAuthenticationAdmission);
        }
      }).catch(() => undefined);
      if (this.#isRuntimeCurrent(runtime, response.hostGeneration)) runtime.name = input.name;
    }
    try {
      this.#assertNativeAuthenticationAdmission(nativeAuthenticationAdmission);
    } catch (error) {
      await this.#retireNativeAuthenticationRuntime(runtime).catch(() => undefined);
      throw error;
    }
    return binding;
  }

  async resumeSession(binding: NativeSessionBinding, context: AdapterContext): Promise<NativeSessionState> {
    return this.#withNativeMutation(context, () => this.#resumeSession(binding, context));
  }

  async #resumeSession(
    binding: NativeSessionBinding,
    context: AdapterContext,
    deferLocalMcpUntilSessionCommit = false
  ): Promise<NativeSessionState> {
    this.#assertOpen();
    const nativeAuthenticationEpoch = this.#nativeAuthenticationEpoch;
    const snapshotPrompt = projectSnapshotInstructions(context, true);
    const persistentReadOnly = context.runtimePolicy === "review_read_only" && (context.persistentReadOnly === "side_chat" || !!snapshotPrompt);
    if (!persistentReadOnly) assertStandardReviewContext(context, "resume native Session history");
    this.#assertContextTarget(context, context.target);
    await this.validateTarget(context.target);
    const resumedBinding = this.#resumeBindingForContext(binding, context);
    const threadId = threadIdFromBinding(resumedBinding);
    const reference = parseNativeReference(resumedBinding.opaqueRef);
    const inspect = async () => {
      const current = this.#sessions.get(context.sessionId);
      const live = current && this.#matchesCoreFence(current, context) && this.#isRuntimeCurrent(current, current.hostGeneration);
      const rollout = live || context.target.remoteWorkspace || reference.profileKey !== await this.#activeProfileKey ? undefined
        : await localCodexThreadHistory(this.#localThreadHistory, this.#profileDirectory, context, resumedBinding,
          () => this.#assertOpen())?.prepare();
      const scope = await this.#taskReadScope(context, context.modelSelection, rollout?.external);
      if (rollout?.external) {
        // The current profile cannot read a different slot by ID. The unique
        // SQLite row, native header and completed turn prove the target.
        if (scope.remote || scope.profileKey !== reference.profileKey || scope.hostGeneration === undefined
          || [...this.#sessions.values()].some(runtime => !runtime.remote && runtime.threadId === threadId && !runtime.closed)) {
          throw invalidNativeReference();
        }
        const loaded = await scope.host.request("thread/loaded/list", { limit: 100 }, {
          signal: context.signal, beforeDispatch: () => { scope.assertCurrent(); rollout.check(); }
        });
        scope.assertCurrent();
        const page = objectValue(loaded.value);
        if (loaded.hostGeneration !== scope.hostGeneration || page["nextCursor"] != null
          || !Array.isArray(page["data"]) || page["data"].some(id => typeof id !== "string" || id === threadId)) throw invalidNativeReference();
        return { scope, profileKey: scope.profileKey, hostGeneration: scope.hostGeneration, workspaceRoot: scope.workspaceRoot, thread: undefined, rollout };
      }
      const result = await this.#readValidatedNativeThread(threadId, context.target, "provision", context.signal, reference.profileKey, scope);
      // A newer native placement (including archival) supersedes a cached file.
      return { ...result, rollout: result.thread.path === rollout?.path ? rollout : undefined };
    };
    const inspection = await inspect().catch((error) => { throw this.#nativeThreadReadFailure(error, "provision"); });
    const current = this.#sessions.get(context.sessionId);
    if (current !== undefined
      && current.threadId === threadId
      && current.host === inspection.scope.host
      && current.profileKey === inspection.profileKey
      && current.hostGeneration === inspection.hostGeneration
      && this.#matchesCoreFence(current, context)
      && this.#isRuntimeCurrent(current, current.hostGeneration)
      && this.#mcpCanRemain(current)) {
      this.#assertNativeAuthenticationAdmission(this.#runtimeNativeAuthenticationAdmission(current));
      if (!runtimeHasProductWork(current)) current.context = context;
      return stateFromRuntime(current);
    }
    if (!context.privateMemoryDisabled) await this.#prepareNativeMemory(inspection.scope, persistentReadOnly ? "review_read_only" : "standard", context.signal);
    let readOnlyProfile: JsonObject | undefined;
    if (persistentReadOnly) {
      const profile = await this.#buildReviewThreadProfile(inspection.workspaceRoot, inspection.workspaceRoot, context.signal, inspection.scope.assertCurrent);
      readOnlyProfile = snapshotPrompt ? snapshotThreadProfile(profile, snapshotPrompt) : { ...profile, ephemeral: false };
    }
    const smartRoute = inspection.scope.remote
      ? undefined
      : await this.#prepareSmartRoute(context.modelSelection?.providerId, context.modelSelection?.modelId, context);
    const managedRoute = inspection.scope.remote || smartRoute !== undefined
      ? undefined
      : await this.#prepareManagedRoute(context.modelSelection?.providerId, context.modelSelection?.modelId, context);
    const nativeAuthenticationAdmission = this.#nativeAuthenticationAdmission(
      inspection.scope.remote,
      managedRoute,
      smartRoute,
      nativeAuthenticationEpoch
    );
    let mustReloadConfiguration: boolean;
    try {
      const workingContextWindow = resolveWorkingContext(context, context.modelSelection?.providerId, context.modelSelection?.modelId);
      mustReloadConfiguration = this.#hosted !== undefined || this.#nativeExecution !== undefined
        || context.privateMemoryDisabled === true || current?.context.privateMemoryDisabled !== context.privateMemoryDisabled
        || nativeWebPolicy(context.nativeToolAuthorization?.snapshot?.() ?? context.policySnapshot) !== undefined
        || workingContextWindow !== undefined || managedRoute !== undefined || smartRoute !== undefined
        || (!inspection.scope.remote && (inspection.scope.openMcpBridge !== undefined || this.#resolveNativeSkills !== undefined))
        || (inspection.scope.remote && current?.mcp !== undefined && inspection.scope.openMcpBridge !== undefined)
        || (inspection.scope.prepareNativeSkills !== undefined && this.#resolveNativeSkills !== undefined);
    } catch (error) {
      managedRoute?.dispose();
      smartRoute?.dispose();
      throw error;
    }
    if (mustReloadConfiguration) {
      if (inspection.thread?.status?.["type"] === "active") {
        managedRoute?.dispose(); smartRoute?.dispose();
        throw smartRoute !== undefined ? smartRouteUnavailable(true)
          : managedRoute !== undefined ? managedRouteUnavailable(true)
          : mcpUnavailable(inspection.scope.remote);
      }
    }
    const mcpPending = !snapshotPrompt && deferLocalMcpUntilSessionCommit
      && !inspection.scope.remote && inspection.scope.openMcpBridge !== undefined;
    const preparedMcp = await (snapshotPrompt ? Promise.resolve({ mcp: undefined, nativeConfiguration: undefined }) : mcpPending
      ? this.#buildMcpConfiguration(inspection.scope, [], context.signal)
        .then((nativeConfiguration) => ({ mcp: undefined, nativeConfiguration }))
      : this.#openMcpRuntime(inspection.scope, threadId, context)).catch((error) => {
      managedRoute?.dispose();
      smartRoute?.dispose();
      throw error;
    });
    const mcp = preparedMcp.mcp;
    const preparedSkills = await this.#prepareSkills(inspection.scope, context, preparedMcp.nativeConfiguration).catch(async (error) => {
      managedRoute?.dispose(); smartRoute?.dispose(); await mcp?.release().catch(() => undefined); throw error;
    });
    const nativeSkills = preparedSkills.nativeSkills;
    const cleanupBeforeResume = async (): Promise<void> => {
      await Promise.allSettled([
        Promise.resolve().then(() => nativeSkills?.dispose()),
        Promise.resolve().then(() => mcp?.release()),
        Promise.resolve().then(() => managedRoute?.dispose()),
        Promise.resolve().then(() => smartRoute?.dispose())
      ]);
    };
    let nativeConfiguration: JsonObject;
    let environments: JsonObject;
    try {
      const customCatalogConfiguration = await this.#customModelCatalogConfiguration(
        inspection.scope.remote, context, context.modelSelection?.providerId, context.modelSelection?.modelId, managedRoute, smartRoute
      );
      nativeConfiguration = workingContextConfiguration({ ...preparedSkills.nativeConfiguration, ...this.#taskLaunchConfiguration(context),
        ...(isJsonObject(readOnlyProfile?.["config"]) ? readOnlyProfile["config"] : {}),
        ...nativeWebPolicyConfiguration(context.nativeToolAuthorization?.snapshot?.() ?? context.policySnapshot),
        ...(customCatalogConfiguration ?? {}) }, context,
        context.modelSelection?.providerId, context.modelSelection?.modelId);
      environments = this.#executionEnvironments(context);
    } catch (error) {
      await cleanupBeforeResume();
      throw error;
    }
    if (mustReloadConfiguration) {
      try {
        if (current?.mcpPending === true && !inspection.scope.remote && current.host === inspection.scope.host
          && current.threadId === threadId && current.hostGeneration === inspection.hostGeneration) {
          // Keep the loaded, paginated thread until its native history is durable.
          const persisted = await inspection.scope.host.request("thread/read", { threadId, includeTurns: true }, {
            mutation: true, signal: context.signal, beforeDispatch: () => {
              context.signal.throwIfAborted();
              inspection.scope.assertCurrent();
            }
          });
          if (persisted.hostGeneration !== inspection.hostGeneration) throw remoteRuntimeStale();
          await assertNativeThreadTarget(parseThreadResult(persisted.value), threadId, inspection.workspaceRoot, "provision");
        }
        if (current !== undefined) await this.#releaseRuntimeSubscription(current, false);
        if (!inspection.rollout?.external) await inspection.scope.host.releaseUnboundThread(threadId, inspection.hostGeneration);
        inspection.scope.assertCurrent();
        if (current?.remote && current.nativeSkills !== undefined && current.host === inspection.scope.host
          && current.hostGeneration === inspection.hostGeneration) this.#releasedRemoteSkillSnapshots.add(current.nativeSkills);
      } catch {
        await cleanupBeforeResume();
        throw smartRoute !== undefined ? smartRouteUnavailable(true)
          : managedRoute !== undefined ? managedRouteUnavailable(true)
          : mcpUnavailable(inspection.scope.remote, true);
      }
    }
    const response = await this.#resumeNativeThread(
      { ...inspection.scope, assertCurrent: () => { context.signal.throwIfAborted(); inspection.scope.assertCurrent(); nativeSkills?.assertCurrent(); } },
      threadId,
      inspection.workspaceRoot,
      inspection.hostGeneration,
      inspection.scope.remote ? undefined : context.modelSelection,
      managedRoute,
      nativeConfiguration,
      smartRoute,
      context.appendSystemPrompt,
      nativeAuthenticationAdmission,
      undefined,
      environments,
      readOnlyProfile,
      undefined,
      inspection.rollout
    ).catch(async (error) => {
      managedRoute?.dispose();
      smartRoute?.dispose();
      await this.#disposePreparedSkillsAfterNativeRelease(inspection.scope, threadId, inspection.hostGeneration, nativeSkills);
      await mcp?.release().catch(() => undefined);
      if (!inspection.scope.remote && inspection.scope.openMcpBridge !== undefined) {
        throw mcpUnavailable(false, true);
      }
      throw this.#nativeThreadResumeFailure(error);
    });
    try {
      let thread = parseThreadResult(response.value);
      if (persistentReadOnly) assertPersistentReadOnlyThread(objectValue(response.value, "read-only resume"), thread, inspection.workspaceRoot);
      if (thread.status?.["type"] === "active" && thread.turns.length === 0) {
        const latest = await inspection.scope.host.request("thread/turns/list", {
          threadId,
          limit: 1,
          sortDirection: "desc",
          itemsView: "notLoaded"
        }, { signal: context.signal, beforeDispatch: inspection.scope.assertCurrent });
        if (latest.hostGeneration !== response.hostGeneration) {
          throw adapterError({
            code: "CODEX_RUNTIME_GENERATION_STALE",
            message: "The Codex app-server generation changed while recovering the active turn.",
            phase: "provision",
            stateMayHaveChanged: true,
            recovery: "Resume the native thread through the current Backend instance."
          });
        }
        thread = { ...thread, turns: parseTurnList(latest.value) };
      }
      const normalized = bindingForThread(thread.id, context.generation, inspection.profileKey);
      const record = objectValue(response.value, "resume response");
      const observedModelId = optionalString(record["model"]) ?? context.modelSelection?.modelId;
      if (smartRoute !== undefined) {
        if (record["modelProvider"] !== (inspection.scope.processProviderId ?? smartRoute.modelProviderId) || observedModelId === undefined) throw smartRouteUnavailable(true);
        smartRoute.bindRoot({
          threadId: thread.id,
          providerId: context.modelSelection?.providerId ?? this.#providerId,
          modelId: observedModelId
        });
      }
      const runtime = await this.#installRuntime({
        scope: inspection.scope,
        thread,
        binding: normalized,
        context,
        hostGeneration: response.hostGeneration,
        permissionMode: persistentReadOnly ? "ask" : permissionModeFromResponse(record),
        managedRoute,
        smartRoute,
        mcp,
        mcpPending,
        nativeConfiguration,
        nativeSkills,
        providerId: managedRoute?.providerId ?? (smartRoute === undefined
          ? this.#publicProviderId(inspection.scope.host, record)
          : context.modelSelection?.providerId ?? this.#providerId),
        modelId: observedModelId,
        effort: optionalString(record["reasoningEffort"]) ?? optionalString(record["effort"]),
        fastMode: persistentReadOnly ? false : isFastServiceTier(record["serviceTier"]),
        observedFastMode: observedFastServiceTier(record),
        name: thread.name ?? undefined,
        nativeAuthenticationAdmission
      });
      return stateFromRuntime(runtime);
    } catch (error) {
      managedRoute?.dispose();
      smartRoute?.dispose();
      await mcp?.release().catch(() => undefined);
      await this.#disposePreparedSkillsAfterNativeRelease(inspection.scope, threadId, inspection.hostGeneration, nativeSkills);
      throw error;
    }
  }

  readLiveTurnRunning(binding: NativeSessionBinding, context: AdapterContext): boolean | undefined {
    const runtime = this.#sessions.get(context.sessionId);
    if (!runtime || binding.generation !== context.generation || threadIdFromBinding(binding) !== runtime.threadId
      || !this.#matchesCoreFence(runtime, context) || !this.#isRuntimeCurrent(runtime, runtime.hostGeneration)) return undefined;
    return runtimeHasProductWork(runtime);
  }

  async inspectSession(binding: NativeSessionBinding, context: AdapterContext): Promise<NativeSessionState> {
    this.#assertOpen();
    this.#assertContextTarget(context, context.target);
    await this.validateTarget(context.target);
    const threadId = threadIdFromBinding(binding);
    if (binding.generation !== context.generation) {
      throw adapterError({
        code: "CODEX_SESSION_BINDING_MISMATCH",
        message: "The Codex native Session binding belongs to another Session generation.",
        phase: "probe",
        recovery: "Refresh the durable Session binding before inspecting the native thread."
      });
    }
    if (context.runtimePolicy === "review_read_only") {
      const runtime = this.#sessions.get(context.sessionId);
      if (runtime === undefined) throw invalidReviewProfile();
      this.#assertRuntimeFence(runtime, context, runtime.hostGeneration, false);
      if (threadId !== runtime.threadId) throw invalidReviewProfile();
      return stateFromRuntime(runtime);
    }
    const candidate = this.#sessions.get(context.sessionId);
    const live = candidate !== undefined && this.#matchesCoreFence(candidate, context)
      && this.#isRuntimeCurrent(candidate, candidate.hostGeneration) ? candidate : undefined;
    const inspected = await this.#readValidatedNativeThread(
      threadId,
      context.target,
      "probe",
      context.signal,
      parseNativeReference(binding.opaqueRef).profileKey,
      live === undefined ? undefined : this.#scopeForRuntime(live)
    ).catch((error) => {
      throw this.#requestFailure(error, "probe", "CODEX_NATIVE_SESSION_UNAVAILABLE", false);
    });
    const thread = inspected.thread;
    const runtime = this.#sessions.get(context.sessionId);
    if (runtime !== undefined
      && runtime.host === inspected.scope.host
      && runtime.hostGeneration === inspected.hostGeneration
      && runtime.profileKey === inspected.profileKey
      && this.#matchesCoreFence(runtime, context)
      && this.#isRuntimeCurrent(runtime, runtime.hostGeneration)) {
      if (!runtimeHasProductWork(runtime)) runtime.context = context;
      runtime.name = thread.name ?? runtime.name;
      return stateFromRuntime(runtime, thread);
    }
    return stateFromThread(bindingFromReference(binding.opaqueRef, context.generation), thread);
  }

  async inspectNativeSessionDeletion(
    binding: NativeSessionBinding,
    context: AdapterContext
  ): Promise<"present" | "absent" | "unknown"> {
    try {
      this.#assertOpen();
      this.#assertContextTarget(context, context.target);
      if (binding.generation !== context.generation
        || context.binding?.opaqueRef !== binding.opaqueRef
        || context.binding.generation !== binding.generation
        || context.binding.nativeSessionId !== binding.nativeSessionId) return "unknown";
      const reference = parseNativeReference(binding.opaqueRef);
      await this.#readValidatedNativeThread(
        reference.threadId,
        context.target,
        "probe",
        context.signal,
        reference.profileKey
      );
      return "present";
    } catch {
      // A missing app-server thread is not proof that its durable profile data
      // was deleted; the thread may simply not be materialized in this host.
      return "unknown";
    }
  }

  async resolveNativeSessionReference(
    nativeReference: string,
    target: TargetDescriptor,
    generation: number
  ): Promise<NativeSessionBinding> {
    const parsed = parseNativeReference(nativeReference);
    try {
      await this.#readValidatedNativeThread(parsed.threadId, target, "probe", undefined, parsed.profileKey);
      return bindingFromReference(nativeReference, generation);
    } catch (error) {
      throw this.#nativeThreadReadFailure(error, "probe");
    }
  }

  async listNativeSessions(target: TargetDescriptor): Promise<readonly NativeSessionCandidate[]> {
    const scope = await this.#readScope(target, undefined, { requireNewSessionAdmission: true });
    const cwd = scope.workspaceRoot;
    const candidates: NativeSessionCandidate[] = [];
    const nativeIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    try {
      do {
        if (pages >= this.#maximumPaginationPages) {
          throw paginationError("CODEX_THREAD_PAGINATION_LIMIT", "native Session discovery");
        }
        const pageLimit = Math.min(100, this.#maximumDiscoveredThreads - candidates.length);
        scope.assertCurrent();
        const response = await scope.host.request("thread/list", {
          limit: pageLimit,
          cwd,
          useStateDbOnly: true,
          ...(cursor === undefined ? {} : { cursor })
        }, { beforeDispatch: scope.assertCurrent });
        scope.assertCurrent();
        if (scope.hostGeneration !== undefined && response.hostGeneration !== scope.hostGeneration) throw remoteRuntimeStale();
        pages += 1;
        const page = parseThreadList(response.value, pageLimit);
        for (const thread of page.threads) {
          if (nativeIds.has(thread.id)
            || !isValidNativeThreadId(thread.id)
            || !(await nativeThreadMatchesWorkspace(thread, cwd, scope.remote))) continue;
          nativeIds.add(thread.id);
          candidates.push({
            nativeReference: referenceForThread(thread.id, scope.profileKey),
            nativeSessionId: thread.id,
            ...(thread.name === null || thread.name === undefined ? {} : { name: thread.name }),
            ...(thread.cwd === undefined ? {} : { workspaceRoot: thread.cwd }),
            messageCount: thread.turns.length,
            modifiedAt: Math.max(0, Math.trunc((thread.updatedAt ?? thread.createdAt ?? 0) * 1_000)),
            state: thread.status?.["type"] === "systemError" ? "error" : "ready"
          });
          if (candidates.length >= this.#maximumDiscoveredThreads) break;
        }
        if (candidates.length >= this.#maximumDiscoveredThreads) break;
        cursor = nextPaginationCursor(page.nextCursor, seenCursors, "CODEX_THREAD_PAGINATION_INVALID", "native Session discovery");
      } while (cursor !== undefined);
      await scope.assertNewSessionAdmitted?.();
      scope.assertCurrent();
      return candidates;
    } catch (error) {
      throw this.#requestFailure(error, "probe", "CODEX_THREAD_DISCOVERY_FAILED", false);
    }
  }

  async scanNativeSessionCatalog(): Promise<NativeSessionCatalogResult> {
    this.#assertOpen();
    const [scan, activeProfileKey] = await Promise.all([
      scanCodexSessionCatalog({
        ...(this.#catalogProfileDirectories === undefined
          ? {}
          : { profileDirectories: this.#catalogProfileDirectories }),
        activeProfileDirectory: this.#profileDirectory,
        maximumEntries: Math.min(this.#maximumCatalogEntries, 1_000),
        maximumTotalEntries: this.#maximumCatalogEntries
      }),
      this.#activeProfileKey
    ]);
    const sources = new Map<string, CodexCatalogSource>();
    const entries = scan.summaries.map((summary) => {
        const materialized = summary.observedProfileKeys.includes(activeProfileKey);
        const nativeReference = referenceForThread(
          summary.nativeSessionId,
          materialized ? activeProfileKey : summary.source.profileKey,
          materialized ? undefined : summary.source.fingerprint
        );
        if (!materialized) sources.set(nativeReference, summary.source);
        const sourceSizeBytes = summary.source.rollout?.size;
        const entry: NativeSessionCatalogEntry = {
          nativeReference,
          nativeSessionId: summary.nativeSessionId,
          ...(sourceSizeBytes !== undefined && Number.isSafeInteger(sourceSizeBytes) && sourceSizeBytes >= 0
            ? { sourceSizeBytes } : {}),
          ...(summary.title === undefined ? {} : { title: summary.title }),
          ...(summary.workingDirectory === undefined ? {} : { workingDirectory: summary.workingDirectory }),
          ...(summary.projectDirectory === undefined ? {} : { projectDirectory: summary.projectDirectory }),
          createdAt: summary.createdAt,
          modifiedAt: summary.modifiedAt,
          archived: summary.archived,
          placement: summary.placement,
          existingMatch: "binding_and_placement" as const
        };
        this.#catalogEntrySources.set(entry, summary.source);
        return entry;
      });
    for (const [reference, source] of sources) this.#catalogSources.set(reference, source);
    if (this.#catalogSources.size > 32_000) {
      const retained = new Set(sources.keys());
      for (const reference of this.#catalogSources.keys()) {
        if (!retained.has(reference)) this.#catalogSources.delete(reference);
      }
    }
    return {
      entries,
      rejectedCount: scan.rejectedCount
    };
  }

  async scanNativeSessionPreviewCatalog(): Promise<NativeSessionCatalogResult> {
    return this.scanNativeSessionCatalog();
  }

  async readNativeSessionPreview(entry: NativeSessionCatalogEntry): Promise<NativeSessionPreview> {
    this.#assertOpen();
    const source = this.#catalogEntrySources.get(entry);
    const nativeId = parseNativeReference(entry.nativeReference).threadId;
    if (source === undefined || entry.nativeSessionId !== nativeId) throw expiredCatalogReference();
    return readCodexNativeSessionPreview(source, nativeId);
  }

  async readBoundNativeCatalogHistory({ binding, target, signal }: {
    readonly binding: NativeSessionBinding;
    readonly target: TargetDescriptor;
    readonly signal: AbortSignal;
  }): Promise<NativeSessionPreview["messages"] | undefined> {
    if (target.remoteWorkspace !== undefined || !target.trusted || this.#hosted !== undefined) return undefined;
    signal.throwIfAborted();
    const scope = await this.#readScope(target, signal, { startLocalHost: false });
    const reference = parseNativeReference(binding.opaqueRef);
    if (reference.profileKey !== scope.profileKey || reference.sourceFingerprint !== undefined || reference.threadId !== binding.nativeSessionId) {
      return undefined;
    }
    const owned = await readCodexCatalogHistorySource(this.#profileDirectory, scope.profileKey, reference.threadId);
    if (owned === undefined || relative(scope.workspaceRoot, await realpath(owned.workingDirectory)) !== "") return undefined;
    signal.throwIfAborted();
    const messages = await readCodexCatalogRolloutMessages(owned.source, reference.threadId, scope.workspaceRoot);
    signal.throwIfAborted();
    scope.assertAuthorityCurrent();
    return messages;
  }

  async bindCatalogSession(
    entry: NativeSessionCatalogEntry,
    generation: number,
    claimMaterialization: (claim: {
      readonly binding: NativeSessionBinding;
      readonly recoveryReference: string;
    }) => Promise<void>
  ): Promise<NativeSessionBinding> {
    this.#assertOpen();
    const activeProfileKey = await this.#activeProfileKey;
    const parsed = parseNativeReference(entry.nativeReference);
    if (entry.nativeSessionId !== undefined && entry.nativeSessionId !== parsed.threadId) {
      throw invalidNativeReference();
    }
    const entrySource = this.#catalogEntrySources.get(entry);
    if (parsed.profileKey === activeProfileKey && parsed.sourceFingerprint === undefined) {
      if (entrySource === undefined || entrySource.profileKey !== activeProfileKey) {
        throw expiredCatalogReference();
      }
      await validateCodexCatalogSource(entrySource, parsed.threadId);
      return bindingForThread(parsed.threadId, generation, activeProfileKey);
    }
    const source = entrySource ?? this.#catalogSources.get(entry.nativeReference);
    if (source === undefined
      || parsed.profileKey !== source.profileKey
      || parsed.sourceFingerprint !== source.fingerprint) {
      throw expiredCatalogReference();
    }
    const binding = bindingForThread(parsed.threadId, generation, activeProfileKey);
    await this.#withCatalogMaterializationLock(() => materializeCodexCatalogSession({
      activeProfileDirectory: this.#profileDirectory,
      source,
      entry,
      claim: async (recoveryReference) => claimMaterialization({ binding, recoveryReference })
    }));
    return binding;
  }

  async inspectCatalogSessionMaterialization(
    binding: NativeSessionBinding,
    recoveryReference: string
  ): Promise<"present" | "absent" | "unknown"> {
    try {
      this.#assertOpen();
      const parsed = parseNativeReference(binding.opaqueRef);
      if (binding.nativeSessionId !== parsed.threadId
        || parsed.profileKey !== await this.#activeProfileKey) return "unknown";
      return await inspectCodexCatalogMaterialization(
        recoveryReference, this.#profileDirectory, parsed.threadId
      );
    } catch {
      return "unknown";
    }
  }

  async getNativeHistoryProjection(context: AdapterContext): Promise<NativeHistoryProjection> {
    this.#assertOpen();
    if (context.signal.aborted) throw nativeHistoryReadFailure("CANCELLED");
    assertStandardReviewContext(context, "read persisted native history");
    this.#assertContextTarget(context, context.target);
    await this.validateTarget(context.target);
    if (context.signal.aborted) throw nativeHistoryReadFailure("CANCELLED");
    const binding = context.binding;
    if (binding === undefined) {
      throw adapterError({
        code: "CODEX_SESSION_BINDING_REQUIRED",
        message: "Codex native history requires an attached native thread.",
        phase: "probe",
        recovery: "Resume or attach the Session before reading native history."
      });
    }
    const currentBinding = this.#resumeBindingForContext(binding, context);
    if (context.target.remoteWorkspace !== undefined) {
      try {
        const scope = await this.#readScope(context.target, context.signal);
        if (parseNativeReference(currentBinding.opaqueRef).profileKey !== scope.profileKey) throw invalidNativeReference();
        const history = await this.#readRemoteCompleteHistory(scope, currentBinding, context);
        history.assertCurrent();
        const projection = projectCodexNativeHistory(history.thread, { maximumEvents: this.#maximumHistoryEvents });
        history.assertCurrent();
        return projection;
      } catch (error) {
        throw this.#requestFailure(error, "probe", "CODEX_NATIVE_HISTORY_UNAVAILABLE", false);
      }
    }
    const runtime = await this.#requireRuntime(context);
    this.#assertStandardRuntime(runtime, "read native history");
    this.#assertHistoryRuntimeFence(runtime, context, currentBinding, runtime.hostGeneration);
    try {
      const history = await this.#readCompleteHistory(runtime, context);
      history.assertCurrent();
      if (history.thread.path && !history.thread.ephemeral) {
        // Index maintenance cannot turn an otherwise successful native read
        // into a failed task, or replace a damaged index without its proof.
        await localCodexThreadHistory(this.#localThreadHistory, this.#profileDirectory, context, currentBinding, history.assertCurrent)
          ?.record(history.thread.path).catch(() => undefined);
        history.assertCurrent();
      }
      const projection = projectCodexNativeHistory(history.thread, {
        maximumEvents: this.#maximumHistoryEvents,
        legacyDialogueRewind: this.#supportsLegacyDialogueRewind(runtime)
      });
      history.assertCurrent();
      return this.#hosted === undefined
        ? await materializeCodexHistoryImages(history.thread, projection, context, history.assertCurrent)
        : projection;
    } catch (error) {
      throw this.#requestFailure(error, "probe", "CODEX_NATIVE_HISTORY_UNAVAILABLE", false);
    }
  }

  captureSteerTurnId(sessionId: string, owner: import("@joko/core").NativeTurnOwner): string | undefined {
    const runtime = this.#sessions.get(sessionId);
    const turnId = runtime?.state.activeTurnId;
    const context = runtime?.activeTurnContext;
    return runtime !== undefined && turnId !== undefined && !runtime.routeUnknown
      && !runtime.state.terminalTurnIds.has(turnId) && context?.generation === owner.generation
      && context.inputQueueItemId === owner.queueItemId && context.inputAttemptId === owner.attemptId
      ? turnId : undefined;
  }

  async send(input: PromptInput, context: AdapterContext): Promise<void> {
    return this.#withNativeMutation(context, () => this.#send(input, context));
  }

  async sendWithDurableNativeDispatchFence(input: PromptInput, context: AdapterContext,
    persistFence: (preparation: DurableNativeDispatchPreparation) => Promise<void>): Promise<void> {
    return this.#withNativeMutation(context, () => this.#send(input, context, undefined, persistFence));
  }

  async #send(
    input: PromptInput,
    context: AdapterContext,
    yieldDispatch?: YieldContinuationDispatch,
    persistFence?: (preparation: DurableNativeDispatchPreparation) => Promise<void>
  ): Promise<void> {
    this.#assertOpen();
    assertDispatchNotCancelled(context.signal);
    this.#assertBackendContext(context);
    const nativePolicyRevision = context.nativeToolAuthorization?.capture();
    if (yieldDispatch === undefined && isYieldContinuationClientId(context.operationId)) {
      throw reservedYieldContinuationClientId();
    }
    if (isRejectedTurnRetryClientId(context.operationId)) throw adapterError({
      code: "CODEX_RESERVED_RETRY_ID", message: "The input identity belongs to native retry handling.", phase: "dispatch",
      recovery: "Submit a new input through the ordinary task queue."
    });
    if (context.target.remoteWorkspace !== undefined
      && (input.images.length !== 0 || input.files.length !== 0
        || input.mentions.some(mention => mention.kind !== "resource"))) {
      throw remoteMutationUnsupported("dispatch attachments or typed mentions");
    }
    // Steering owns the currently attached turn before any asynchronous preparation.
    let runtime = input.disposition === "steer"
      ? this.#sessions.get(context.sessionId)
      : await this.#requireRuntime(context, "bound");
    if (runtime === undefined) {
      throw adapterError({
        code: "CODEX_ACTIVE_TURN_REQUIRED",
        message: "The Codex turn selected for steering is no longer attached.",
        phase: "dispatch",
        recovery: "Keep the input and explicitly send it as a new prompt after refreshing the task."
      });
    }
    if (input.images.length && modelImageInputOverride(context, context.modelSelection?.providerId ?? runtime.providerId,
      context.modelSelection?.modelId ?? runtime.modelId) === false) {
      throw adapterError({ code: "CODEX_MODEL_IMAGE_INPUT_DISABLED", message: "Image input is disabled for this model.", phase: "dispatch",
        recovery: "Select an image-capable model or change this model's image input setting." });
    }
    if (yieldDispatch === undefined && (runtime.yieldContinuation !== undefined
      || runtime.yieldContinuationStartFlight !== undefined)) {
      throw yieldContinuationBusy();
    }
    if (input.disposition !== "steer" && runtime.rejectedTurnRetry !== undefined) assertRuntimeProductIdle(runtime);
    if (yieldDispatch === undefined) runtime.yieldTerminalOwner = undefined;
    if (yieldDispatch !== undefined && (runtime.yieldContinuation !== yieldDispatch.claim
      || yieldDispatch.claim.state !== "starting")) {
      throw yieldContinuationCancelled();
    }
    if (input.disposition !== "steer" && runtime.smartRoute !== undefined) {
      try { runtime.smartRoute.assertCurrent(); }
      catch { throw smartRouteUnavailable(); }
    } else if (input.disposition !== "steer" && runtime.managedRoute !== undefined) {
      try { runtime.managedRoute.assertCurrent(); }
      catch {
        runtime = await this.#switchNativeRoute(runtime, runtime.managedRoute.providerId, runtime.managedRoute.model.modelId, context);
      }
    }
    if (input.disposition !== "steer" && yieldDispatch === undefined) {
      await this.refreshModelWorkingContext(context);
      runtime = this.#sessions.get(context.sessionId)!;
    }
    if (input.disposition !== "steer" && runtime.runtimePolicy === "standard") await this.#prepareNativeWebTurn(runtime, context);
    if (runtime.routeUnknown) throw managedRouteUnavailable(true);
    const hostGeneration = runtime.hostGeneration;
    const dispatchSignal = AbortSignal.any([
      context.signal,
      runtime.dispatchLifetime.signal,
      ...(yieldDispatch === undefined ? [] : [yieldDispatch.signal])
    ]);
    const steerTarget = input.nativeSteerTarget;
    const expectedTurnId = input.disposition === "steer" ? steerTarget?.nativeTurnId ?? runtime.state.activeTurnId : undefined;
    const assertDispatchReady = () => {
      assertDispatchNotCancelled(dispatchSignal);
      this.#assertRuntimeDispatchFence(runtime, context, hostGeneration);
      if (yieldDispatch !== undefined && (runtime.yieldContinuation !== yieldDispatch.claim
        || yieldDispatch.claim.state !== "starting")) throw yieldContinuationCancelled();
      if (input.disposition === "steer" && (expectedTurnId === undefined
        || runtime.state.activeTurnId !== expectedTurnId
        || runtime.state.terminalTurnIds.has(expectedTurnId)
        || steerTarget !== undefined && this.captureSteerTurnId(context.sessionId, steerTarget) !== expectedTurnId)) {
        throw adapterError({
          code: "CODEX_ACTIVE_TURN_REQUIRED",
          message: "The Codex turn selected for steering is no longer active.",
          phase: "dispatch",
          recovery: "Keep the input and explicitly send it as a new prompt after refreshing the task."
        });
      }
    };
    assertDispatchReady();
    await runtime.nativeSkills?.assertFilesCurrent(dispatchSignal);
    assertDispatchReady();
    // Steering has its own Queue receipt. Native events still belong to the turn it steers.
    if (input.disposition !== "steer") runtime.context = context;
    if (runtime.runtimePolicy === "review_read_only" && (
      input.disposition !== "prompt"
      || input.files.length !== 0
      || input.mentions.length !== 0
    )) throw invalidReviewProfile();
    if (context.operationId === undefined || context.operationId.length === 0) {
      throw adapterError({
        code: "CODEX_OPERATION_ID_REQUIRED",
        message: "Codex dispatch requires the durable host operation identity.",
        phase: "dispatch",
        recovery: "Retry through the durable Joko Queue so the native client message can be reconciled."
      });
    }
    const { providerId: audioProvider, modelId: audioModel } = runtime;
    const acceptsAudio = () => input.files.length > 0 && audioModel === runtime.modelId && audioProvider === runtime.providerId
      && this.#acceptsPromptAudio(runtime, context);
    const richAnswerLiteral = isRichAnswerOperationId(context.operationId);
    const nativeInput = await waitForDispatchPreparation(translatePromptInput(input, context, {
      ...this.#resolvers,
      ...(context.assertNativeSkillInvocationCurrent === undefined || yieldDispatch !== undefined || richAnswerLiteral ? {} : {
        resolveLeadingSkill: (name) => this.#resolveLeadingSkill(runtime, name, { ...context, signal: dispatchSignal })
      }),
      ...(this.#resolveNativeSkills === undefined ? {} : {
        resolveSkillMention: (mention, dispatchContext) => this.#resolveSkillMention(runtime, mention, dispatchContext)
      })
    }, acceptsAudio()), dispatchSignal);
    const sendsAudio = nativeInput.input.some(part => part.type === "localAudio");
    const assertNativeDispatchReady = (): void => {
      assertDispatchReady();
      nativeInput.assertCurrent();
      if (sendsAudio && !acceptsAudio()) {
        throw adapterError({ code: "CODEX_AUDIO_ROUTE_CHANGED", message: "The selected model's audio input changed during dispatch.",
          phase: "dispatch", recovery: "Refresh the model catalog and retry the attachment." });
      }
      context.nativeToolAuthorization?.assertCurrent(nativePolicyRevision);
    };
    assertNativeDispatchReady();
    // Read native history before entering the record-write queue. Its returned
    // revision fence remains valid while the Source persists this occurrence.
    // The write-queue proof below never issues another native RPC.
    const durableHistory = persistFence === undefined ? undefined : await this.#readDispatchHistory(runtime, context);
    const preparation = durableHistory === undefined ? undefined : {
      inputFingerprint: codexNativeDispatchFingerprint(nativeInput.input),
      nativeHistory: projectCodexNativeHistory(durableHistory.thread, { maximumEvents: this.#maximumHistoryEvents })
    };
    const beforeDispatchAsync = persistFence !== undefined || sendsAudio || nativeInput.input.some(part => part.type === "skill")
      ? async (signal: AbortSignal) => {
          assertNativeDispatchReady(); await nativeInput.assertFilesCurrent(signal); durableHistory?.assertCurrent();
          if (persistFence !== undefined && preparation !== undefined) {
            await persistFence(preparation);
            if (sendsAudio) await nativeInput.assertFilesCurrent(signal);
          }
          durableHistory?.assertCurrent(); assertNativeDispatchReady();
        }
      : undefined;
    const clientUserMessageId = yieldDispatch?.clientUserMessageId ?? context.operationId;
    const collaborationMode = runtime.runtimePolicy === "standard"
      && supportsNativeCollaboration(runtime.host.initializeResult?.userAgent)
      ? collaborationModeForTurn(runtime)
      : undefined;
    const pendingTurnStart = input.disposition === "steer" ? undefined : {
        planMode: collaborationMode?.mode === "plan",
        context,
        ...(yieldDispatch === undefined ? {} : { yieldClaim: yieldDispatch.claim })
      };
    if (pendingTurnStart !== undefined) {
      const partnerLearningTurn = yieldDispatch === undefined
        ? context.capturePartnerLearningTurn?.({ nativeOccurrence: `codex:${runtime.threadId}:${randomUUID()}` })
        : runtime.partnerLearningTurn;
      runtime.partnerLearningTurn = partnerLearningTurn;
      if (partnerLearningTurn !== undefined) Object.assign(pendingTurnStart, { partnerLearningTurn });
    }
    if (pendingTurnStart !== undefined) runtime.pendingTurnStart = pendingTurnStart;
    let acceptedResponseShapePending = false;
    let rejectedTurnRetry: RejectedTurnRetry | undefined;
    try {
      if (input.disposition === "steer") {
        if (runtime.rejectedTurnRetry) runtime.rejectedTurnRetry.unsafe = true;
        const response = await runtime.host.request("turn/steer", {
          threadId: runtime.threadId,
          clientUserMessageId,
          input: [...nativeInput.input],
          expectedTurnId: expectedTurnId!
        }, { mutation: true, signal: dispatchSignal, beforeDispatch: () => { durableHistory?.assertCurrent(); assertNativeDispatchReady(); },
          ...(beforeDispatchAsync === undefined ? {} : { beforeDispatchAsync }) });
        this.#assertRuntimeFence(runtime, context, response.hostGeneration);
        acceptedResponseShapePending = true;
        if (parseTurnSteer(response.value) !== expectedTurnId) {
          throw new ProtocolShapeError("turn steer result does not match the active turn");
        }
        acceptedResponseShapePending = false;
        return;
      }
      await this.#activateManagedOperation(runtime, context);
      assertNativeDispatchReady();
      const turnStartRequest: JsonObject = {
        threadId: runtime.threadId,
        clientUserMessageId,
        input: [...nativeInput.input],
        cwd: runtime.reviewWorkingDirectory ?? runtime.targetWorkspaceRoot,
        ...this.#executionEnvironments(context),
        ...(runtime.modelId === undefined ? {} : { model: runtime.modelId }),
        ...(runtime.effort === undefined ? {} : { effort: runtime.effort }),
        ...(collaborationMode === undefined ? {} : { collaborationMode }),
        ...(runtime.runtimePolicy === "review_read_only"
          ? {
              approvalPolicy: "never",
              environments: [],
              runtimeWorkspaceRoots: [runtime.targetWorkspaceRoot],
              serviceTierForTurn: "default"
            }
          : {
              serviceTier: fastServiceTier(runtime.fastMode),
              ...(context.nativeToolAuthorization?.required ? { approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly" } } : {}),
              ...(context.nativeToolAuthorization?.required || runtime.permissionMode === "bypassPermissions" || runtime.nativeMemoryDirectory === undefined
                ? {}
                : {
                    sandboxPolicy: {
                      type: "workspaceWrite",
                      writableRoots: [runtime.nativeMemoryDirectory]
                    }
                  })
            })
      };
      if (context.rejectedRequestRecovery?.codexTurnBackoff === true && yieldDispatch === undefined
        && !runtime.remote && runtime.runtimePolicy === "standard" && !runtime.planMode && runtime.managedRoute === undefined
        && runtime.smartRoute === undefined && !input.text.trimStart().startsWith("/")
        && input.mentions.length === 0 && input.files.length === 0 && input.images.length === 0
        && nativeInput.input.length === 1 && nativeInput.input[0]?.type === "text") {
        rejectedTurnRetry = { context, request: structuredClone(turnStartRequest), hostGeneration, attempts: 0, unsafe: false, startingNativeTurn: false };
        runtime.rejectedTurnRetry = rejectedTurnRetry;
      }
      const response = await runtime.host.request("turn/start", turnStartRequest, {
        mutation: true,
        signal: dispatchSignal,
        ...(yieldDispatch === undefined && context.onNativeTurnDispatch !== undefined
          ? { onDispatch: context.onNativeTurnDispatch }
          : {}),
        ...(beforeDispatchAsync === undefined ? {} : { beforeDispatchAsync }),
        beforeDispatch: () => {
          durableHistory?.assertCurrent();
          assertNativeDispatchReady();
          if (rejectedTurnRetry) rejectedTurnRetry.startingNativeTurn = true;
          if (yieldDispatch !== undefined) yieldDispatch.claim.dispatchStarted = true;
        }
      });
      this.#assertRuntimeFence(runtime, context, response.hostGeneration);
      acceptedResponseShapePending = true;
      const startedTurn = parseTurnStart(response.value);
      if (yieldDispatch !== undefined && yieldDispatch.claim.state === "cancelled") {
        this.#bindRetiredYieldTurn(runtime, yieldDispatch.claim, startedTurn.id, hostGeneration);
        acceptedResponseShapePending = false;
        return;
      }
      if (yieldDispatch !== undefined && (runtime.yieldContinuation !== yieldDispatch.claim
        || yieldDispatch.claim.attemptsStarted !== yieldDispatch.attempt
        || yieldDispatch.claim.clientUserMessageId !== yieldDispatch.clientUserMessageId)) {
        acceptedResponseShapePending = false;
        return;
      }
      if (startedTurn.status !== "inProgress" && !runtime.state.terminalTurnIds.has(startedTurn.id)) {
        throw new ProtocolShapeError("turn start result is not in progress");
      }
      if (!runtime.state.terminalTurnIds.has(startedTurn.id)
        && (runtime.state.activeTurnId === undefined || runtime.state.activeTurnId === startedTurn.id)) {
        runtime.state.activeTurnId = startedTurn.id;
        runtime.activeTurnContext = context;
      } else if (!runtime.state.terminalTurnIds.has(startedTurn.id)) {
        throw new ProtocolShapeError("turn start result conflicts with the active turn");
      }
      if (rejectedTurnRetry && runtime.rejectedTurnRetry === rejectedTurnRetry && !runtime.state.terminalTurnIds.has(startedTurn.id)) {
        rejectedTurnRetry.turnId = startedTurn.id;
        rejectedTurnRetry.startingNativeTurn = false;
        rejectedTurnRetry.confirmed = true;
      }
      bindPlanTurnIntent(runtime, startedTurn.id, collaborationMode?.mode === "plan", context);
      if (yieldDispatch !== undefined) bindYieldContinuationTurn(runtime, yieldDispatch.claim, startedTurn.id);
      if (collaborationMode?.mode === "default") runtime.defaultCollaborationMarkerPending = false;
      acceptedResponseShapePending = false;
    } catch (error) {
      if (rejectedTurnRetry && runtime.rejectedTurnRetry === rejectedTurnRetry) {
        rejectedTurnRetry.wait?.abort();
        runtime.rejectedTurnRetry = undefined;
      }
      if (yieldDispatch !== undefined && yieldDispatch.claim.state !== "cancelled"
        && (runtime.yieldContinuation !== yieldDispatch.claim
          || yieldDispatch.claim.attemptsStarted !== yieldDispatch.attempt
          || yieldDispatch.claim.clientUserMessageId !== yieldDispatch.clientUserMessageId)) return;
      if (isAmbiguousDispatchFailure(error)
        || (acceptedResponseShapePending && error instanceof ProtocolShapeError)) {
        const reconciled = await this.#reconcileClientMessage(runtime, context, clientUserMessageId, expectedTurnId);
        if (reconciled !== undefined) {
          if (yieldDispatch !== undefined && yieldDispatch.claim.state !== "cancelled"
            && (runtime.yieldContinuation !== yieldDispatch.claim
              || yieldDispatch.claim.attemptsStarted !== yieldDispatch.attempt
              || yieldDispatch.claim.clientUserMessageId !== yieldDispatch.clientUserMessageId)) return;
          if (input.disposition !== "steer") {
            bindPlanTurnIntent(runtime, reconciled.id, collaborationMode?.mode === "plan", context);
            if (reconciled.status === "inProgress") runtime.activeTurnContext = context;
          }
          if (yieldDispatch !== undefined) {
            if (yieldDispatch.claim.state === "cancelled") {
              this.#bindRetiredYieldTurn(runtime, yieldDispatch.claim, reconciled.id, hostGeneration);
              return;
            }
            bindYieldContinuationTurn(runtime, yieldDispatch.claim, reconciled.id);
            if (reconciled.status !== "inProgress"
              && runtime.yieldContinuation === yieldDispatch.claim) {
              await this.#settleReconciledYieldTurn(runtime, yieldDispatch.claim, reconciled, hostGeneration);
            }
          }
          if (collaborationMode?.mode === "default") runtime.defaultCollaborationMarkerPending = false;
          return;
        }
        if (input.disposition !== "steer") this.#releaseManagedOperation(runtime);
        throw adapterError({
          code: "CODEX_DISPATCH_UNKNOWN",
          message: "Codex may have accepted the input, but the durable outcome could not be proven.",
          phase: "dispatch",
          retryable: false,
          stateMayHaveChanged: true,
          recovery: "Refresh the native thread and resolve the unknown dispatch before explicitly retrying."
        });
      }
      if (input.disposition !== "steer") this.#releaseManagedOperation(runtime);
      if (error instanceof Error && "publicError" in error) throw error;
      throw this.#requestFailure(error, "dispatch", "CODEX_TURN_START_FAILED", false);
    } finally {
      if (input.disposition !== "steer" && runtime.pendingTurnStart === pendingTurnStart) {
        runtime.pendingTurnStart = undefined;
      }
    }
  }

  async abort(context: AdapterContext): Promise<void> {
    const runtime = await this.#requireRuntime(context);
    const yieldClaim = runtime.yieldContinuation;
    const originalStopRequested = yieldClaim?.stopRequested;
    let controlDenied: unknown;
    const assertControl = () => {
      try { context.assertRunControlCurrent?.(); }
      catch (error) {
        controlDenied = error;
        if (yieldClaim && runtime.yieldContinuation === yieldClaim) yieldClaim.stopRequested = originalStopRequested ?? false;
        throw error;
      }
    };
    assertControl();
    const rejected = runtime.rejectedTurnRetry;
    if (rejected) {
      rejected.unsafe = true;
      rejected.stopRequested = true;
      if (rejected.wait) {
        rejected.wait.abort();
        runtime.rejectedTurnRetry = undefined;
        await rejected.context.emit({ type: "done", outcome: "aborted" });
        return;
      }
      if (rejected.start) {
        await rejected.start;
        if (runtime.rejectedTurnRetry !== rejected) return;
        assertControl();
      }
    }
    if (yieldClaim !== undefined) {
      yieldClaim.stopRequested = true;
      let yieldTurnId = yieldClaim.continuationTurnId;
      if (yieldTurnId === undefined) {
        const startFlight = runtime.yieldContinuationStartFlight;
        if (yieldClaim.state === "awaiting" && startFlight === undefined) {
          if (!claimYieldProductTerminal(runtime, yieldClaim)) return;
          this.#cancelYieldContinuation(runtime, false);
          this.#releaseManagedOperation(runtime);
          await (yieldClaim.partnerLearningTurn?.emit ?? yieldClaim.context.emit)({ type: "done", outcome: "aborted" }, {
            namespace: "codex.yield_continuation",
            fields: { reason: "stopped" }
          });
          return;
        }
        if (startFlight !== undefined) { await startFlight; assertControl(); }
        if (runtime.yieldContinuation !== yieldClaim) return;
        yieldTurnId = yieldClaim.continuationTurnId;
        if (yieldTurnId === undefined) {
          if (context.gracefulStop) {
            yieldClaim.stopRequested = originalStopRequested ?? false;
            throw yieldContinuationStopUnknown();
          }
          throw await this.#failYieldContinuationStop(runtime, yieldClaim, runtime.hostGeneration);
        }
      }
      const hostGeneration = runtime.hostGeneration;
      try {
        assertControl();
        const response = await runtime.host.request("turn/interrupt", {
          threadId: runtime.threadId,
          turnId: yieldTurnId
        }, {
          mutation: true,
          signal: AbortSignal.any([context.signal, runtime.dispatchLifetime.signal]),
          beforeDispatch: () => {
            assertControl();
            this.#assertRuntimeDispatchFence(runtime, yieldClaim.context, hostGeneration);
          }
        });
        this.#assertRuntimeFence(runtime, yieldClaim.context, response.hostGeneration);
      } catch {
        if (controlDenied !== undefined) throw controlDenied;
        if (context.gracefulStop) {
          if (runtime.yieldContinuation === yieldClaim) yieldClaim.stopRequested = originalStopRequested ?? false;
          throw yieldContinuationStopUnknown();
        }
        throw await this.#failYieldContinuationStop(runtime, yieldClaim, hostGeneration);
      }
      if (runtime.yieldContinuation !== yieldClaim) return;
      if (!claimYieldProductTerminal(runtime, yieldClaim)) return;
      this.#cancelYieldContinuation(runtime, false);
      this.#cancelPendingServerRequests(
        runtime,
        (pending) => pending.threadId === runtime.threadId && pending.turnId === yieldTurnId
      );
      this.#cancelPendingMcpCalls(runtime, (pending) => pending.threadId === runtime.threadId);
      this.#releaseManagedOperation(runtime);
      await (yieldClaim.partnerLearningTurn?.emit ?? yieldClaim.context.emit)({ type: "done", outcome: "aborted" }, {
        namespace: "codex.yield_continuation",
        fields: { reason: "stopped" }
      });
      return;
    }
    this.#releaseManagedOperation(runtime);
    const turnId = runtime.state.activeTurnId;
    if (turnId === undefined) return;
    const hostGeneration = runtime.hostGeneration;
    const signal = AbortSignal.any([context.signal, runtime.dispatchLifetime.signal]);
    const beforeDispatch = () => {
      assertControl();
      this.#assertRuntimeDispatchFence(runtime, context, hostGeneration);
    };
    try {
      const response = await runtime.host.request("turn/interrupt", {
        threadId: runtime.threadId,
        turnId
      }, {
        mutation: true, signal, beforeDispatch,
        ...(context.onNativeInterruptDispatch === undefined ? {} : { onDispatch: context.onNativeInterruptDispatch })
      });
      this.#assertRuntimeFence(runtime, context, response.hostGeneration);
      this.#cancelPendingServerRequests(runtime, (pending) => pending.turnId === turnId);
      this.#cancelPendingMcpCalls(runtime, (pending) => pending.threadId === runtime.threadId);
    } catch (error) {
      if (controlDenied !== undefined) throw controlDenied;
      throw this.#requestFailure(error, "dispatch", "CODEX_TURN_INTERRUPT_FAILED", false);
    }
  }

  override async closeSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void> {
    this.#assertBackendContext(context);
    const runtime = this.#sessions.get(context.sessionId);
    if (runtime === undefined) {
      if (this.#nativeEnvironments.get(context.sessionId)?.generation === context.generation) await this.#closeNativeEnvironment(context.sessionId);
      return;
    }
    this.#assertRuntimeFence(runtime, context, runtime.hostGeneration, false);
    if (threadIdFromBinding(binding) !== runtime.threadId) {
      throw adapterError({
        code: "CODEX_SESSION_BINDING_MISMATCH",
        message: "The Codex close request does not match the active native thread.",
        phase: "shutdown",
        recovery: "Refresh the Session binding before closing it."
      });
    }
    runtime.dispatchLifetime.abort();
    await this.#emitNativeTaskPayloads(
      runtime,
      runtime.nativeTasks.terminateActive("stopped"),
      runtime.hostGeneration,
      "runtime/closed",
      false,
      false
    ).catch(() => undefined);
    runtime.closed = true;
    this.#settleCompaction(runtime, adapterError({
      code: "CODEX_COMPACTION_INTERRUPTED",
      message: "The Codex Session closed during native compaction.",
      phase: "shutdown",
      stateMayHaveChanged: true,
      recovery: "Resume the native thread and inspect its compaction state."
    }));
    this.#sessions.delete(context.sessionId);
    this.#cancelPendingServerRequests(runtime);
    await this.#releaseRuntimeSubscription(runtime, true);
    await this.#closeNativeEnvironment(context.sessionId);
  }

  async detachSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void> {
    this.#assertBackendContext(context);
    const runtime = this.#sessions.get(context.sessionId);
    if (runtime === undefined || threadIdFromBinding(binding) !== runtime.threadId) return;
    this.#assertRuntimeFence(runtime, context, runtime.hostGeneration, false);
    runtime.dispatchLifetime.abort();
    await this.#emitNativeTaskPayloads(
      runtime,
      runtime.nativeTasks.terminateActive("stopped"),
      runtime.hostGeneration,
      "runtime/detached",
      false,
      false
    ).catch(() => undefined);
    runtime.closed = true;
    this.#settleCompaction(runtime, adapterError({
      code: "CODEX_COMPACTION_INTERRUPTED",
      message: "The Codex Session detached during native compaction.",
      phase: "shutdown",
      stateMayHaveChanged: true,
      recovery: "Resume the native thread and inspect its compaction state."
    }));
    this.#sessions.delete(context.sessionId);
    this.#cancelPendingServerRequests(runtime);
    await this.#releaseRuntimeSubscription(runtime, true);
    await this.#closeNativeEnvironment(context.sessionId);
  }

  override async deleteSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void> {
    assertStandardReviewContext(context, "delete native Session state");
    this.#assertOpen();
    this.#assertBackendContext(context);
    if (context.target.remoteWorkspace !== undefined) throw remoteMutationUnsupported("delete native Session state");
    const threadId = threadIdFromBinding(binding);
    const profileKey = await this.#activeProfileKey;
    this.#assertOpen();
    this.#assertBackendContext(context);
    if (parseNativeReference(binding.opaqueRef).profileKey !== profileKey) throw invalidNativeReference();
    if (context.target.backendId !== this.id
      || binding.generation !== context.generation
      || context.binding?.opaqueRef !== binding.opaqueRef
      || context.binding.generation !== binding.generation) {
      throw adapterError({
        code: "CODEX_SESSION_BINDING_MISMATCH",
        message: "The Codex delete request does not match its owning Session binding.",
        phase: "shutdown",
        recovery: "Refresh the durable Session binding before deleting native state."
      });
    }
    if ([...this.#sessions.values()].some((runtime) => runtime.threadId === threadId && runtime.sessionId !== context.sessionId)) {
      throw adapterError({
        code: "CODEX_SESSION_ACTIVE",
        message: "Another product Session is still using the native Codex thread.",
        phase: "shutdown",
        recovery: "Detach the owning Session before deleting native state."
      });
    }
    await this.closeSession(binding, context);
    try {
      await this.#host.request("thread/delete", { threadId }, { mutation: true, signal: context.signal });
    } catch (error) {
      throw this.#requestFailure(error, "shutdown", "CODEX_SESSION_DELETE_FAILED", true);
    }
  }

  override async setName(name: string, context: AdapterContext): Promise<void> {
    return this.#withNativeMutation(context, () => this.#setName(name, context));
  }

  async #setName(name: string, context: AdapterContext): Promise<void> {
    if (name.trim().length === 0) {
      throw adapterError({
        code: "CODEX_SESSION_NAME_INVALID",
        message: "The Codex session name cannot be empty.",
        phase: "dispatch",
        recovery: "Choose a non-empty session name."
      });
    }
    const runtime = await this.#requireRuntime(context);
    this.#assertStandardRuntime(runtime, "rename the native thread");
    const hostGeneration = runtime.hostGeneration;
    const response = await runtime.host.request("thread/name/set", { threadId: runtime.threadId, name }, {
      mutation: true,
      signal: context.signal,
      beforeDispatch: () => this.#assertRuntimeDispatchFence(runtime, context, hostGeneration)
    }).catch((error) => { throw this.#requestFailure(error, "dispatch", "CODEX_SESSION_RENAME_FAILED", false); });
    this.#assertRuntimeFence(runtime, context, response.hostGeneration);
    runtime.name = name;
  }

  override async compact(customInstructions: string | undefined, context: AdapterContext): Promise<"compacted" | "noop"> {
    return this.#withNativeMutation(context, () => this.#compact(customInstructions, context));
  }

  async #compact(customInstructions: string | undefined, context: AdapterContext): Promise<"compacted" | "noop"> {
    if (context.target.remoteWorkspace !== undefined) throw remoteMutationUnsupported("compact native history");
    if (customInstructions !== undefined && customInstructions.trim().length > 0) {
      return this.unsupported("context.compact.custom_instructions");
    }
    const runtime = await this.#requireRuntime(context);
    this.#assertStandardRuntime(runtime, "compact native history");
    assertRuntimeProductIdle(runtime);
    if (runtime.compaction !== undefined) {
      throw adapterError({
        code: "CODEX_COMPACTION_IN_PROGRESS",
        message: "Codex is already compacting this native thread.",
        phase: "dispatch",
        retryable: true,
        recovery: "Wait for the active native compaction to finish."
      });
    }
    const completion = this.#beginCompactionWait(runtime);
    void completion.catch(() => undefined);
    let response;
    try {
      await this.#activateManagedOperation(runtime, context);
      response = await runtime.host.request("thread/compact/start", { threadId: runtime.threadId }, {
        mutation: true, signal: context.signal, beforeDispatch: () => this.#assertRuntimeFence(runtime, context, runtime.hostGeneration)
      });
      this.#assertRuntimeFence(runtime, context, response.hostGeneration);
      await completion;
      this.#assertRuntimeFence(runtime, context, response.hostGeneration);
    } catch (error) {
      this.#settleCompaction(runtime, error);
      if (error instanceof Error && "publicError" in error) throw error;
      throw this.#requestFailure(error, "dispatch", "CODEX_COMPACTION_FAILED", true);
    }
    return "compacted";
  }

  override async fork(entryId: string, context: AdapterContext, derivation: NativeSessionDerivation): Promise<NativeSessionForkResult> {
    return this.#withNativeMutation(context, () => this.#fork(entryId, context, derivation));
  }

  supportsPortableNativeSession(target: TargetDescriptor): boolean {
    if (this.#hosted !== undefined || target.backendId !== this.id || target.remoteWorkspace !== undefined) {
      return false;
    }
    const userAgent = this.#host.initializeResult?.userAgent;
    return userAgent === undefined || versionFromUserAgent(userAgent) === CODEX_APP_SERVER_VERSION;
  }

  async exportPortableNativeSession(context: AdapterContext): Promise<PortableNativeSession> {
    assertStandardReviewContext(context, "export portable native history");
    this.#assertBackendContext(context);
    if (context.binding === undefined || context.binding.generation !== context.generation) throw invalidNativeReference();
    const result = await this.readStoredPortableNativeSession({ target: context.target, binding: context.binding,
      assertCurrent: () => { context.signal.throwIfAborted(); this.#assertOpen(); this.#assertBackendContext(context); } });
    if (result === undefined) throw codexPortableUnavailable("This Codex task has no persisted native rollout.");
    return result;
  }

  async readStoredPortableNativeSession(input: StoredPortableNativeSessionInput): Promise<PortableNativeSession | undefined> {
    input.assertCurrent();
    const scope = await this.#portableReadScope(input.target);
    const parsed = parseNativeReference(input.binding.opaqueRef);
    if (parsed.profileKey !== scope.profileKey || input.binding.nativeSessionId !== parsed.threadId) throw invalidNativeReference();
    const assertCurrent = (): void => { input.assertCurrent(); scope.assertCurrent(); };
    assertCurrent();
    const response = await scope.host.request("thread/read", { threadId: parsed.threadId, includeTurns: false }, { beforeDispatch: assertCurrent });
    if (response.hostGeneration !== scope.hostGeneration) throw nativeHistoryReadFailure("STALE");
    const thread = parseThreadResult(response.value);
    if (thread.ephemeral === true) return undefined;
    await assertNativeThreadTarget(thread, parsed.threadId, scope.workspaceRoot, "probe");
    assertCurrent();
    const path = optionalString(objectValue(objectValue(response.value, "portable thread result")["thread"], "portable thread")["path"]);
    if (path === undefined) return undefined;
    const { sourceNativeSessionIds, ...portable } = await readCodexPortableRollout(this.#profileDirectory, path, parsed.threadId, assertCurrent);
    return { ...portable, sourceNativeReferences: sourceNativeSessionIds.filter(id => id !== parsed.threadId)
      .map(id => bindingForThread(id, input.binding.generation, scope.profileKey).opaqueRef) };
  }

  async importPortableNativeSession(input: ImportPortableNativeSessionInput, signal: AbortSignal): Promise<ImportPortableNativeSessionResult> {
    signal.throwIfAborted();
    const originalScope = await this.#portableReadScope(input.target, signal);
    const smart = this.#smartRoutingApplied;
    const processProviderId = this.#ownedHostOptions?.transport?.command === undefined
      ? undefined : this.#defaultTaskProviderProcess(input.modelSelection, smart);
    const scope = processProviderId === undefined ? originalScope : await this.#providerProcessScope(originalScope, processProviderId, smart);
    const hostGeneration = scope.hostGeneration;
    const assertCurrent = (): void => { signal.throwIfAborted(); scope.assertCurrent(); };
    const currentConfig = await scope.host.request("config/read", { cwd: scope.workspaceRoot, includeLayers: false }, { signal, beforeDispatch: assertCurrent });
    assertCurrent();
    const provider = objectValue(objectValue(currentConfig.value, "receiving configuration")["config"], "effective configuration")["model_provider"] ?? "openai";
    if (currentConfig.hostGeneration !== hostGeneration || typeof provider !== "string" || provider.trim() === ""
      || provider.length > 256 || /[\u0000-\u001F\u007F]/u.test(provider) || processProviderId !== undefined && provider !== processProviderId) {
      throw codexPortableUnavailable("Codex did not confirm the receiving workspace's active Provider.");
    }
    const staged = await stageCodexPortableRollout({ home: this.#profileDirectory, workspace: scope.workspaceRoot, bytes: input.bytes, provider,
      ...(input.nativeSessionId === undefined ? {} : { operationIdentity: input.nativeSessionId }), assertCurrent });
    let resumed = false;
    try {
      // Cold resume validates both the saved route and requested route against the receiving workspace.
      const receipt = await scope.host.request("thread/resume", { threadId: staged.threadId, path: staged.path, cwd: scope.workspaceRoot,
        modelProvider: provider, excludeTurns: true, approvalPolicy: "never", sandbox: "read-only", config: { "features.goals": false } },
        { signal, beforeDispatch: assertCurrent });
      const adopted = objectValue(receipt.value, "adopted portable thread result");
      const raw = objectValue(adopted["thread"], "adopted portable thread");
      const receiptPath = optionalString(raw["path"]);
      resumed = receipt.hostGeneration === hostGeneration && raw["id"] === staged.threadId;
      if (!resumed || adopted["modelProvider"] !== provider || receiptPath === undefined
        || !equalNativePaths(await realpath(receiptPath), staged.path)) {
        throw codexPortableUnavailable("Codex did not resolve the receiving task's original staged rollout.");
      }
      await assertNativeThreadTarget(parseThreadResult(receipt.value), staged.threadId, scope.workspaceRoot, "provision");
      const history = await this.#readCompleteHistoryFromHost({ host: scope.host, hostGeneration, threadId: staged.threadId,
        workspaceRoot: scope.workspaceRoot, remote: false, signal, assertOwner: assertCurrent });
      const projection = projectCodexNativeHistory(history.thread, { maximumEvents: this.#maximumHistoryEvents });
      if (input.activeEntryId !== undefined && (projection.activeEntryId ?? null) !== input.activeEntryId) {
        throw codexPortableUnavailable("Codex did not restore the selected task history position.");
      }
      const messages = new Set(projection.events.flatMap(event => event.payload.type === "message_complete"
        ? [`${event.payload.role}\0${event.nativeEntryId}`] : []));
      if (input.messageIdentities?.some(message => !messages.has(`${message.role}\0${message.entryId}`))) {
        throw codexPortableUnavailable("Codex did not restore all verified messages in the selected history.");
      }
      history.assertCurrent();
      await scope.host.releaseUnboundThread(staged.threadId, hostGeneration);
      resumed = false;
      assertCurrent();
      return { ...bindingForThread(staged.threadId, input.generation, scope.profileKey),
        ...(input.reportImportedEntryIds ? { importedEntryIds: [...new Set(projection.events.map(event => event.nativeEntryId))] } : {}),
        ...(input.messageIdentities === undefined ? {} : { confirmedMessageIdentities: input.messageIdentities }) };
    } catch (error) {
      try {
        if (resumed) await scope.host.releaseUnboundThread(staged.threadId, hostGeneration);
        await staged.rollback();
      } catch (cleanup) { throw new AggregateError([error, cleanup], "Could not retire the unadopted portable Codex rollout."); }
      throw error;
    }
  }

  async #portableReadScope(target: TargetDescriptor, signal?: AbortSignal): Promise<CodexReadScope & { readonly hostGeneration: number }> {
    if (this.#hosted !== undefined || target.remoteWorkspace !== undefined) {
      throw codexPortableUnavailable("Portable Codex history requires the owning service-node Target.");
    }
    const scope = await this.#readScope(target, signal);
    if (scope.hostGeneration === undefined || versionFromUserAgent(scope.host.initializeResult?.userAgent) !== CODEX_APP_SERVER_VERSION) {
      throw codexPortableUnavailable("Portable Codex history requires the audited App Server version.");
    }
    const { hostGeneration } = scope;
    return { ...scope, hostGeneration, assertCurrent: () => {
      scope.assertCurrent();
      if (!scope.host.isActiveGeneration(hostGeneration)) throw nativeHistoryReadFailure("STALE");
    } };
  }

  async #fork(entryId: string, context: AdapterContext, derivation: NativeSessionDerivation): Promise<NativeSessionForkResult> {
    if (context.target.remoteWorkspace !== undefined) throw remoteMutationUnsupported("fork the native thread");
    const runtime = await this.#requireRuntime(context, "bound");
    this.#assertStandardRuntime(runtime, "fork the native thread");
    if (!derivation.completedSnapshot) assertRuntimeProductIdle(runtime);
    return {
      binding: (await this.#forkThread(runtime, context, derivation, entryId)).binding
    };
  }

  override async clone(context: AdapterContext, derivation: NativeSessionDerivation): Promise<NativeSessionBinding> {
    return this.#withNativeMutation(context, () => this.#clone(context, derivation));
  }

  async #clone(context: AdapterContext, derivation: NativeSessionDerivation): Promise<NativeSessionBinding> {
    if (context.target.remoteWorkspace !== undefined) throw remoteMutationUnsupported("clone the native thread");
    const runtime = await this.#requireRuntime(context, "bound");
    this.#assertStandardRuntime(runtime, "clone the native thread");
    assertRuntimeProductIdle(runtime);
    return (await this.#forkThread(runtime, context, derivation)).binding;
  }

  #supportsLegacyDialogueRewind(runtime: SessionRuntime): boolean {
    return !runtime.remote && this.#hosted === undefined
      && versionFromUserAgent(runtime.host.initializeResult?.userAgent) === CODEX_APP_SERVER_VERSION;
  }

  override async navigateTree(target: NativeNavigationTarget, summarize: boolean, context: AdapterContext, customInstructions: string | undefined, navigation: NativeSessionNavigation): Promise<NativeSessionNavigationResult> {
    this.#assertOpen();
    this.#assertBackendContext(context);
    assertDispatchNotCancelled(context.signal);
    if (context.target.remoteWorkspace !== undefined) throw remoteMutationUnsupported("rewind native history");
    if (summarize || customInstructions !== undefined) return this.unsupported("session.tree.summary");
    const runtime = this.#sessions.get(context.sessionId);
    if (runtime === undefined || !this.#matchesCoreFence(runtime, context)) throw nativeHistoryReadFailure("STALE");
    this.#assertStandardRuntime(runtime, "rewind native history");
    if (runtime.rewindUnknown) throw rewindUnknown();
    const existing = this.#sessionMutations.get(context.sessionId);
    if (existing !== undefined) throw rewindBusy();
    const admission = { count: 0, rewinding: true };
    this.#sessionMutations.set(context.sessionId, admission);
    const hostGeneration = runtime.hostGeneration;
    const host = runtime.host;
    const signal = AbortSignal.any([context.signal, runtime.dispatchLifetime.signal]);
    const assertIdle = (checkNotifications = true) => {
      assertDispatchNotCancelled(signal);
      if (!this.#matchesCoreFence(runtime, context) || runtime.hostGeneration !== hostGeneration
        || !host.isActiveGeneration(hostGeneration)) throw nativeHistoryReadFailure("STALE");
      if (runtimeHasProductWork(runtime) || runtime.compaction !== undefined
        || runtime.pendingServerRequests.size !== 0 || runtime.nativeTasks.hasActiveTasks()
        || checkNotifications && host.hasPendingThreadNotifications(runtime.threadId, hostGeneration)) throw rewindBusy();
    };
    try {
      assertIdle(false);
      await host.waitForThreadNotifications(runtime.threadId, hostGeneration, AbortSignal.any([signal, AbortSignal.timeout(this.#historyReadTimeoutMs)]));
      assertIdle();
      const history = await this.#readCompleteHistory(runtime, context);
      assertIdle();
      const legacy = history.thread.historyMode === "legacy" && this.#supportsLegacyDialogueRewind(runtime);
      if (!legacy) assertRewindableHistory(history.thread);
      for (const lineage of runtime.nativeTasks.mergeHistory(history.thread)) {
        await host.registerDescendantThread(lineage.childThreadId, lineage.parentThreadId, hostGeneration);
        history.assertCurrent();
      }
      assertIdle();
      const index = target.kind === "session_start" ? -1
        : history.thread.turns.findIndex((turn) => turn.id === target.entryId || turn.items.some((item) => item.id === target.entryId));
      if (target.kind === "native_entry") {
        if (index < 0) throw rewindBoundaryUnavailable();
        const selected = history.thread.turns[index]!;
        if (selected.id !== target.entryId && selected.items.at(-1)?.id !== target.entryId) throw rewindBoundaryUnavailable();
      }
      const excluded = history.thread.turns[index + 1];
      const beforeDispatch = () => { assertIdle(); history.assertCurrent(); };
      beforeDispatch();
      if (legacy) {
        if (target.kind !== "native_entry" || codexLegacyRewindAnchor(history.thread, index + 1) !== target.entryId) {
          throw rewindBoundaryUnavailable();
        }
        const fork = await this.#forkThread(runtime, context, {
          sessionId: context.sessionId, target: context.target, recordBinding: navigation.recordBinding
        }, undefined, {
          expectedPrefix: history.thread.turns.slice(0, index + 1), assertCurrent: beforeDispatch
        });
        if (fork.confirmed === undefined) throw rewindUnknown();
        return { kind: "replacement", binding: fork.binding, nativeHistory: projectCodexNativeHistory(fork.confirmed, {
          maximumEvents: this.#maximumHistoryEvents, legacyDialogueRewind: true
        }) };
      }
      if (excluded === undefined) return { kind: "in_place" };
      const expectedPrefix = history.thread.turns.slice(0, index + 1).map(fullTurnSignature);
      let response;
      try {
        response = await host.request("thread/revert", { threadId: runtime.threadId, beforeTurnId: excluded.id }, {
          mutation: true, signal, beforeDispatch
        });
      } catch (error) {
        if (!isAmbiguousDispatchFailure(error)) {
          throw this.#requestFailure(error, "dispatch", "CODEX_REWIND_REJECTED", false);
        }
      }
      try {
        const confirmationSignal = AbortSignal.any([signal, AbortSignal.timeout(this.#historyReadTimeoutMs)]);
        const confirmationContext = { ...context, signal: confirmationSignal };
        if (response !== undefined) {
          const rawThread = objectValue(objectValue(response.value, "revert result")["thread"], "revert metadata");
          if (!Array.isArray(rawThread["turns"]) || rawThread["turns"].length !== 0) throw new ProtocolShapeError("revert result must contain metadata only");
          const thread = parseThreadResult(response.value);
          if (thread.id !== runtime.threadId || thread.historyMode !== "paginated") throw new ProtocolShapeError("revert thread identity changed");
          this.#assertRuntimeFence(runtime, context, response.hostGeneration);
          await waitForAbortable(assertNativeThreadTarget(thread, runtime.threadId, runtime.targetWorkspaceRoot, "probe"),
            confirmationSignal, rewindUnknown);
        }
        // A lost acknowledgement is never resent. Only the exact retained
        // prefix, read from the same live owner, can confirm the desired state.
        const confirm = async () => {
          await host.waitForThreadNotifications(runtime.threadId, hostGeneration, confirmationSignal);
          assertIdle();
          return this.#readCompleteHistory(runtime, confirmationContext);
        };
        let retained;
        try { retained = await confirm(); }
        catch (error) {
          if (!(error instanceof JokoError) || error.publicError.code !== "CODEX_NATIVE_HISTORY_STALE") throw error;
          // The native acknowledgement can precede its own reverted/status
          // notification. Retry only the read, within the same total deadline.
          retained = await confirm();
        }
        assertIdle();
        assertRewindableHistory(retained.thread);
        if (JSON.stringify(retained.thread.turns.map(fullTurnSignature)) !== JSON.stringify(expectedPrefix)) throw new ProtocolShapeError("revert retained prefix differs");
        retained.assertCurrent();
        const retainedDescendants = runtime.nativeTasks.replaceHistory(retained.thread);
        host.retainDescendantThreads(runtime.threadId, hostGeneration, new Set(retainedDescendants.map((lineage) => lineage.childThreadId)));
        runtime.state.activeTurnId = undefined;
        runtime.state.usage = undefined;
        runtime.state.itemNames.clear();
        runtime.state.terminalTurnIds.clear();
        for (const turn of retained.thread.turns) runtime.state.terminalTurnIds.add(turn.id);
      } catch {
        runtime.rewindUnknown = true;
        throw rewindUnknown();
      }
    } finally {
      if (this.#sessionMutations.get(context.sessionId) === admission) this.#sessionMutations.delete(context.sessionId);
    }
    return { kind: "in_place" };
  }

  override async setModel(providerId: string, modelId: string, context: AdapterContext): Promise<ProviderModel> {
    return this.#withNativeMutation(context, () => this.#setModel(providerId, modelId, context));
  }

  async #setModel(providerId: string, modelId: string, context: AdapterContext): Promise<ProviderModel> {
    this.#hosted?.assertModel(providerId, modelId);
    let runtime = await this.#requireRuntime(context, "bound");
    this.#assertStandardRuntime(runtime, "change the model");
    assertYieldContinuationIdle(runtime);
    const models = runtime.remote
      ? await this.#listRuntimeModels(runtime, context)
      : this.#withManagedModels(this.#models.length === 0 ? await this.listModels() : this.#models);
    const model = models.find((candidate) => candidate.providerId === providerId && candidate.modelId === modelId);
    if (model === undefined) {
      throw adapterError({
        code: "CODEX_MODEL_UNAVAILABLE",
        message: "The selected model is not present in the current Codex catalog.",
        phase: "dispatch",
        recovery: "Refresh the model catalog and choose an available model."
      });
    }
    if (runtime.remote && providerId !== this.#providerId) throw managedRouteUnavailable();
    if (!runtime.remote
      && (runtime.providerId !== providerId || runtime.managedRoute !== undefined || runtime.smartRoute !== undefined
        || this.#managedProviders?.hasProvider(providerId))) {
      runtime = await this.#switchNativeRoute(runtime, providerId, modelId, context);
    }
    const nextEffort = runtime.effort !== undefined && model.thinkingLevels.includes(runtime.effort)
      ? runtime.effort
      : undefined;
    const collaborationMode = runtime.collaborationTouched
      ? collaborationModeValue(runtime.planMode, modelId, nextEffort, runtime.planMode ? null : "")
      : undefined;
    const hostGeneration = runtime.hostGeneration;
    const response = await runtime.host.request("thread/settings/update", {
      threadId: runtime.threadId,
      model: modelId,
      serviceTier: fastServiceTier(modelSupportsSpeed(model, runtime.fastMode) ? runtime.fastMode : false),
      ...(collaborationMode === undefined ? {} : { collaborationMode })
    }, {
      mutation: true,
      signal: context.signal,
      beforeDispatch: () => this.#assertRuntimeDispatchFence(runtime, context, hostGeneration)
    }).catch((error) => { throw this.#requestFailure(error, "dispatch", "CODEX_MODEL_SWITCH_FAILED", false); });
    this.#assertRuntimeFence(runtime, context, response.hostGeneration);
    runtime.providerId = providerId;
    runtime.modelId = modelId;
    runtime.effort = nextEffort;
    if (!modelSupportsSpeed(model, runtime.fastMode)) runtime.fastMode = false;
    runtime.nativeTasks.updateRoute(runtime.providerId, runtime.modelId, runtime.effort);
    return model;
  }

  override async setEffort(level: string, context: AdapterContext): Promise<void> {
    return this.#withNativeMutation(context, () => this.#setEffort(level, context));
  }

  async #setEffort(level: string, context: AdapterContext): Promise<void> {
    const runtime = await this.#requireRuntime(context);
    this.#assertStandardRuntime(runtime, "change reasoning effort");
    assertYieldContinuationIdle(runtime);
    const model = await this.#requireRuntimeModel(runtime, context);
    if (!model.thinkingLevels.includes(level)) {
      throw adapterError({
        code: "CODEX_EFFORT_UNAVAILABLE",
        message: "The selected reasoning effort is not supported by the active Codex model.",
        phase: "dispatch",
        recovery: "Choose one of the reasoning levels advertised for the active model."
      });
    }
    const collaborationMode = runtime.collaborationTouched
      ? collaborationModeValue(runtime.planMode, runtime.modelId!, level, runtime.planMode ? null : "")
      : undefined;
    const hostGeneration = runtime.hostGeneration;
    const response = await runtime.host.request("thread/settings/update", {
      threadId: runtime.threadId,
      effort: level,
      ...(collaborationMode === undefined ? {} : { collaborationMode })
    }, {
      mutation: true,
      signal: context.signal,
      beforeDispatch: () => this.#assertRuntimeDispatchFence(runtime, context, hostGeneration)
    }).catch((error) => {
      throw this.#requestFailure(error, "dispatch", "CODEX_EFFORT_SWITCH_FAILED", false);
    });
    this.#assertRuntimeFence(runtime, context, response.hostGeneration);
    runtime.effort = level;
    runtime.nativeTasks.updateRoute(runtime.providerId, runtime.modelId, runtime.effort);
  }

  override async setFastMode(enabled: boolean | "ultrafast", context: AdapterContext): Promise<void> {
    return this.#withNativeMutation(context, () => this.#setFastMode(enabled, context));
  }

  async #setFastMode(enabled: boolean | "ultrafast", context: AdapterContext): Promise<void> {
    const runtime = await this.#requireRuntime(context);
    this.#assertStandardRuntime(runtime, "change Fast Mode");
    assertYieldContinuationIdle(runtime);
    if (enabled) {
      const model = await this.#requireRuntimeModel(runtime, context);
      if (!modelSupportsSpeed(model, enabled)) {
        throw adapterError({
          code: "CODEX_FAST_MODE_UNAVAILABLE",
          message: "The selected speed is not supported by the active Codex model.",
          phase: "dispatch",
          recovery: "Choose a model that advertises Fast Mode or leave it disabled."
        });
      }
    }
    const hostGeneration = runtime.hostGeneration;
    const response = await runtime.host.request("thread/settings/update", {
      threadId: runtime.threadId,
      serviceTier: fastServiceTier(enabled)
    }, {
      mutation: true,
      signal: context.signal,
      beforeDispatch: () => this.#assertRuntimeDispatchFence(runtime, context, hostGeneration)
    }).catch((error) => {
      throw this.#requestFailure(error, "dispatch", "CODEX_FAST_MODE_SWITCH_FAILED", false);
    });
    this.#assertRuntimeFence(runtime, context, response.hostGeneration);
    runtime.fastMode = enabled;
  }

  override async setPermissionMode(mode: PermissionMode, context: AdapterContext): Promise<void> {
    return this.#withNativeMutation(context, () => this.#setPermissionMode(mode, context));
  }

  async #setPermissionMode(mode: PermissionMode, context: AdapterContext): Promise<void> {
    if (mode === "acceptEdits") return this.unsupported("permission.modes");
    if (mode === "bypassPermissions" && !context.target.trusted && this.#hosted === undefined) {
      throw adapterError({
        code: "CODEX_FULL_ACCESS_REQUIRES_TRUST",
        message: "Full access requires a trusted Target.",
        phase: "dispatch",
        recovery: "Use ask mode or explicitly trust the Target through the product policy flow."
      });
    }
    const runtime = await this.#requireRuntime(context);
    this.#assertStandardRuntime(runtime, "change permission mode");
    assertYieldContinuationIdle(runtime);
    const hostGeneration = runtime.hostGeneration;
    const scope = this.#scopeForRuntime(runtime);
    const response = await this.#resumeNativeThread({ ...scope, assertCurrent: () => {
      scope.assertCurrent();
      this.#assertRuntimeDispatchFence(runtime, context, hostGeneration);
    } }, runtime.threadId, runtime.targetWorkspaceRoot, hostGeneration,
      runtime.providerId && runtime.modelId ? { providerId: runtime.providerId, modelId: runtime.modelId } : undefined,
      runtime.managedRoute, { ...runtime.nativeConfiguration, ...this.#taskLaunchConfiguration(context),
        ...(runtime.nativeWebMode === undefined ? {} : { web_search: runtime.nativeWebMode }) },
      runtime.smartRoute, context.appendSystemPrompt ?? runtime.context.appendSystemPrompt, runtime.nativeAuthenticationAdmission,
      mode, this.#executionEnvironments(context), undefined, context.signal
    ).catch((error) => { throw this.#requestFailure(error, "dispatch", "CODEX_PERMISSION_MODE_FAILED", false); });
    this.#assertRuntimeFence(runtime, context, response.hostGeneration);
    runtime.permissionMode = mode;
  }

  supportsDetachedSessionDeletion(context: AdapterContext): boolean {
    return (context.runtimePolicy !== "review_read_only" || context.persistentReadOnly === "side_chat" || !!context.projectSnapshot)
      && context.target.remoteWorkspace === undefined
      && context.target.backendId === this.id
      && context.backendInstanceGeneration === this.#instanceGeneration;
  }

  override async setPlanMode(enabled: boolean, context: AdapterContext): Promise<void> {
    return this.#withNativeMutation(context, () => this.#setPlanMode(enabled, context));
  }

  async #setPlanMode(enabled: boolean, context: AdapterContext): Promise<void> {
    const runtime = await this.#requireRuntime(context, "bound");
    if (!supportsNativeCollaboration(runtime.host.initializeResult?.userAgent)) {
      return this.unsupported("plan_mode");
    }
    this.#assertStandardRuntime(runtime, "change Plan mode");
    assertYieldContinuationIdle(runtime);
    const model = await this.#requireRuntimeModel(runtime, context);
    const effort = runtime.effort !== undefined && model.thinkingLevels.includes(runtime.effort)
      ? runtime.effort
      : undefined;
    runtime.state.observedFastMode = undefined;
    const hostGeneration = runtime.hostGeneration;
    const response = await runtime.host.request("thread/settings/update", {
      threadId: runtime.threadId,
      collaborationMode: collaborationModeValue(enabled, model.modelId, effort, null)
    }, {
      mutation: true,
      signal: context.signal,
      beforeDispatch: () => this.#assertRuntimeDispatchFence(runtime, context, hostGeneration)
    }).catch((error) => {
      throw this.#requestFailure(error, "dispatch", "CODEX_PLAN_MODE_FAILED", false);
    });
    this.#assertRuntimeFence(runtime, context, response.hostGeneration);
    runtime.planMode = enabled;
    runtime.collaborationTouched = true;
    runtime.defaultCollaborationMarkerPending = !enabled;
  }

  async readAccount(refreshToken = false, signal?: AbortSignal): Promise<CodexAccountSnapshot> {
    signal?.throwIfAborted();
    let observationEpoch = this.#nativeAuthenticationEpoch;
    let replacementEvidenceEpoch: number | undefined;
    try {
      await this.#ensureLocalHostStarted(signal);
      observationEpoch = this.#nativeAuthenticationEpoch;
      replacementEvidenceEpoch = this.#nativeAuthenticationLogoutCompletedEpoch === observationEpoch
        ? observationEpoch
        : undefined;
      signal?.throwIfAborted();
      const response = await this.#host.request("account/read", { refreshToken }, { signal });
      signal?.throwIfAborted();
      const record = objectValue(response.value, "account read result");
      const account = record["account"];
      const requiresAuthentication = record["requiresOpenaiAuth"] === true;
      const snapshot = accountSnapshot(account, requiresAuthentication);
      this.#observeNativeAccountSnapshot(observationEpoch, replacementEvidenceEpoch, snapshot);
      if (!codexAccountModelsAvailable(snapshot.authenticationState)) this.#models = [];
      return snapshot;
    } catch (error) {
      signal?.throwIfAborted();
      if (observationEpoch === this.#nativeAuthenticationEpoch
        && replacementEvidenceEpoch === this.#nativeAuthenticationLogoutCompletedEpoch) {
        this.#account = undefined;
        this.#models = [];
      }
      throw error;
    }
  }
  async captureHostedAuthentication(): Promise<CodexHostedAuthenticationAuthority> {
    this.#assertOpen();
    if (this.#hosted) throw new Error("A hosted native process cannot delegate its account again.");
    const epoch = this.#nativeAuthenticationEpoch;
    const assertCurrent = () => { this.#assertOpen(); this.#assertNativeAuthenticationAdmission(epoch); };
    await this.#ensureLocalHostStarted(); assertCurrent();
    const home = this.#host.initializeResult?.codexHome;
    if (!home) throw new Error("The native account profile is unavailable.");
    const sourceEnvironment = this.#ownedHostOptions?.transport?.env ?? process.env;
    const environmentApiKey = sourceEnvironment["OPENAI_API_KEY"] ?? sourceEnvironment["CODEX_API_KEY"];
    return captureCodexHostedAuthentication({ home, ...(environmentApiKey === undefined ? {} : { environmentApiKey }), assertCurrent,
      refresh: staleAccessToken => {
        const refresh = this.#hostedAuthenticationRefreshTail.then(async () => {
          assertCurrent(); const current = await readCodexOwnedAuthentication(home, environmentApiKey); assertCurrent();
          if (current.kind !== "chatgpt") throw new Error("The native account changed.");
          if (current.tokens.accessToken !== staleAccessToken) return;
          await this.readAccount(true); assertCurrent();
        });
        this.#hostedAuthenticationRefreshTail = refresh.catch(() => undefined); return refresh;
      } });
  }

  localOpenAiSubscriptionGeneration(providerId: string, modelId: string): string | undefined {
    if (this.#hosted || this.#disposed || providerId !== this.#providerId || this.#nativeAuthenticationRevoked
      || this.#accountUsageLoginRequests > 0 || this.#account?.authenticationState !== "authenticated"
      || this.#account.authMode !== "chatgpt" || !this.#host.isActiveGeneration(this.#host.generation)
      || !this.#models.some(model => model.providerId === providerId && model.modelId === modelId)) return undefined;
    return [this.#instanceGeneration, this.#host.generation, this.#nativeAuthenticationEpoch, this.#accountUsageLoginEpoch].join("/");
  }

  async captureNativeSubscriptionAuthority(providerId: string, signal?: AbortSignal): Promise<NativeSubscriptionAuthority | undefined> {
    const source = await this.#localSubscriptionSource(providerId, signal);
    if (!source) return undefined;
    const assertCurrent = () => { signal?.throwIfAborted(); source.assertCurrent(); };
    const account = await readCodexOwnedAuthentication(source.home, source.environmentApiKey);
    assertCurrent();
    return account.kind === "chatgpt" ? { accountKey: codexSubscriptionAccountKey(this.id, providerId, account.principal), assertCurrent } : undefined;
  }

  async captureSubscriptionFingerprint(providerId: string, audience: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const source = await this.#localSubscriptionSource(providerId, signal);
    signal?.throwIfAborted();
    if (!source) return undefined;
    const account = await this.readAccount(false, signal); source.assertCurrent();
    if (account.authMode !== "chatgpt" || !account.authenticated) return undefined;
    const proof = await captureCodexSubscriptionFingerprint(source.home, source.environmentApiKey, audience, () => {
      source.assertCurrent();
      if (this.#account?.authMode !== "chatgpt" || !this.#account.authenticated) throw nativeAuthenticationObservationStale();
    });
    signal?.throwIfAborted(); return proof;
  }

  async #localSubscriptionSource(providerId: string, signal?: AbortSignal) {
    if (this.#hosted !== undefined || providerId !== this.#providerId) return undefined;
    this.#assertOpen();
    signal?.throwIfAborted();
    const epoch = this.#nativeAuthenticationEpoch, loginEpoch = this.#accountUsageLoginEpoch;
    const generation = await this.#ensureLocalHostStarted(signal), host = this.#host;
    signal?.throwIfAborted();
    const assertCurrent = () => {
      this.#assertOpen();
      this.#assertNativeAuthenticationAdmission(epoch);
      if (host !== this.#host || !host.isActiveGeneration(generation) || loginEpoch !== this.#accountUsageLoginEpoch
        || this.#accountUsageLoginRequests > 0 || this.#account?.authenticationState === "pending") throw nativeAuthenticationObservationStale();
    };
    assertCurrent();
    const home = host.initializeResult?.codexHome;
    if (!home) throw new Error("The native account profile is unavailable.");
    const environment = this.#ownedHostOptions?.transport?.env ?? process.env;
    return { home, environmentApiKey: environment["OPENAI_API_KEY"] ?? environment["CODEX_API_KEY"], assertCurrent };
  }

  async inferNativeText(input: NativeTextInferenceInput): Promise<string> {
    this.#assertOpen();
    this.#hosted?.assertModel(input.providerId, input.modelId);
    if (input.backendInstanceGeneration !== this.#instanceGeneration) throw nativeAuthenticationObservationStale();
    if (!validNativeTextInferenceTimeout(input)
      || input.system.length > 80_000 || input.user.length > 300_000) throw new RangeError("Native text inference input is invalid.");
    if ((input.providerId === undefined) !== (input.modelId === undefined)) {
      throw new Error("The selected native text model is unavailable on this Backend.");
    }
    const owner = new AbortController();
    this.#nativeTextFlights.add(owner);
    const signal = AbortSignal.any([input.signal, owner.signal, AbortSignal.timeout(input.timeoutMs)]);
    const epoch = this.#nativeAuthenticationEpoch;
    const model = input.modelId ?? "gpt-5.4-mini";
    const assertOwner = () => {
      signal.throwIfAborted(); this.#assertOpen(); input.assertCurrent();
      this.#assertNativeAuthenticationAdmission(epoch);
      if (input.providerId !== undefined && (input.providerId !== this.#providerId
        || !this.#models.some(candidate => candidate.providerId === input.providerId && candidate.modelId === model))) {
        throw new Error("The selected native text model is unavailable on this Backend.");
      }
      input.assertModelAllowed(this.#providerId, model);
    };
    let directory: string | undefined, subscription: HostSubscription | undefined;
    let threadId: string | undefined, turnId: string | undefined, hostGeneration: number | undefined;
    let host = this.#host;
    try {
      assertOwner();
      const account = await this.readAccount();
      assertOwner();
      if (!account.authenticated) throw nativeAuthenticationObservationStale();
      host = this.#host;
      directory = await createReviewWorkingDirectory();
      // Reuse the audited isolation profile, then remove even the Review read tools.
      const profile = await this.#buildReviewThreadProfile(directory, directory, signal, assertOwner);
      assertOwner();
      if (host !== this.#host) throw nativeAuthenticationObservationStale();
      hostGeneration = host.generation;
      const assertDispatch = () => { assertOwner(); if (!host.isActiveGeneration(hostGeneration!)) throw nativeAuthenticationObservationStale(); };
      const started = await host.request("thread/start", { ...profile, dynamicTools: [], model, modelProvider: "openai",
        config: { ...(isJsonObject(profile["config"]) ? profile["config"] : {}), ...this.#nativeRouteConfiguration(host) },
        developerInstructions: input.system, baseInstructions: "Answer the supplied text only. Do not invoke tools, skills, or external services." },
      { signal, mutation: true, beforeDispatch: assertDispatch });
      const thread = objectValue(objectValue(started.value, "temporary text thread")["thread"]!, "temporary text thread");
      threadId = stringValue(thread["id"], "temporary text thread ID");
      assertDispatch();
      type Result = { text: string } | { failed: true };
      let finish: (value: Result) => void = () => {};
      const result = new Promise<Result>(resolve => { finish = resolve; });
      const aborted = () => finish({ failed: true });
      let lastText = "", finalText: string | undefined;
      const readMessage = (item: unknown) => {
        if (!isJsonObject(item) || item["type"] !== "agentMessage" || typeof item["text"] !== "string") return;
        const text = item["text"].length <= 24_000 ? item["text"].trim() : "";
        if (item["phase"] === "final_answer") finalText = text;
        else if (item["phase"] == null) lastText = text;
      };
      signal.addEventListener("abort", aborted, { once: true });
      try {
        subscription = await host.subscribe(threadId, hostGeneration, {
          onNotification: (method, params) => {
            if (!isJsonObject(params)) return;
            const turn = params["turn"];
            if (method === "turn/started" && isJsonObject(turn)) turnId ??= optionalString(turn["id"]);
            if (method === "item/completed" && turnId && params["turnId"] === turnId) readMessage(params["item"]);
            if (method === "turn/completed" && isJsonObject(turn)) {
              const completedTurn = optionalString(turn["id"]);
              if (!completedTurn || turnId && turnId !== completedTurn) return;
              turnId ??= completedTurn;
              if (turn["status"] !== "completed" || turn["error"] != null) { finish({ failed: true }); return; }
              if (Array.isArray(turn["items"])) for (const item of turn["items"]) readMessage(item);
              finish({ text: finalText ?? lastText });
            }
            if (method === "error" && params["willRetry"] !== true) finish({ failed: true });
          },
          onRequest: async () => { finish({ failed: true }); return undefined; },
          onDisconnect: () => { finish({ failed: true }); }
        });
        assertDispatch();
        const images = nativeTextInferenceImages(input);
        if (images.length && !this.#models.some(candidate => candidate.providerId === this.#providerId && candidate.modelId === model && candidate.supportsImages)) throw new Error("The selected model does not accept images.");
        const dispatched = await host.request("turn/start", { threadId, input: [{ type: "text", text: input.user }, ...images.map(image => ({ type: "image", url: `data:${image.mimeType};base64,${Buffer.from(image.data).toString("base64")}` }))] },
          { signal, mutation: true, beforeDispatch: assertDispatch });
        const startedTurn = objectValue(objectValue(dispatched.value, "temporary text turn")["turn"]!, "temporary text turn");
        const dispatchedId = stringValue(startedTurn["id"], "temporary text turn ID");
        if (turnId && turnId !== dispatchedId) throw new Error("The native text inference turn changed.");
        turnId = dispatchedId;
        const answer = await result;
        assertDispatch();
        if (!("text" in answer) || !answer.text) throw new Error("Native text inference produced no answer.");
        return answer.text;
      } finally { signal.removeEventListener("abort", aborted); }
    } finally {
      this.#nativeTextFlights.delete(owner);
      owner.abort();
      if (threadId !== undefined && turnId !== undefined && hostGeneration !== undefined && host.isActiveGeneration(hostGeneration)) {
        await host.request("turn/interrupt", { threadId, turnId }, { timeoutMs: 5_000, mutation: true }).catch(() => undefined);
      }
      if (subscription !== undefined) await subscription.release().catch(() => undefined);
      else if (threadId !== undefined && hostGeneration !== undefined) await host.releaseUnboundThread(threadId, hostGeneration).catch(() => undefined);
      if (directory !== undefined) await removeReviewWorkingDirectory(directory);
    }
  }

  async readAccountUsage(providerId: string, signal?: AbortSignal): Promise<CodexAccountUsageSnapshot> {
    this.#assertOpen();
    if (providerId !== this.#providerId) {
      throw adapterError({
        code: "CODEX_PROVIDER_ID_MISMATCH",
        message: "The selected Provider does not belong to this Codex Backend instance.",
        phase: "probe",
        recovery: "Refresh the Backend Provider catalog before reading account usage."
      });
    }
    const generation = await this.#ensureLocalHostStarted();
    const host = this.#host, epoch = this.#nativeAuthenticationEpoch, loginEpoch = this.#accountUsageLoginEpoch;
    const request = ++this.#accountUsageRequest;
    const assertCurrent = () => {
      this.#assertOpen();
      signal?.throwIfAborted();
      if (host !== this.#host || !host.isActiveGeneration(generation) || epoch !== this.#nativeAuthenticationEpoch
        || loginEpoch !== this.#accountUsageLoginEpoch || this.#accountUsageLoginRequests > 0
        || this.#nativeAuthenticationRevoked || this.#account?.authenticationState === "pending"
        || this.#account?.authenticationState === "signed_out") throw nativeAuthenticationObservationStale();
    };
    assertCurrent();
    const response = await host.request("account/rateLimits/read", undefined, { signal, beforeDispatch: assertCurrent });
    assertCurrent();
    const value = {
      providerId: this.#providerId,
      ...parseAccountRateLimits(response.value, this.#now())
    };
    if (request > (this.#accountUsageSnapshot?.request ?? 0)) {
      this.#accountUsageSnapshot = { host, generation, epoch, loginEpoch, request, value };
    }
    return value;
  }

  peekAccountUsage(providerId: string): CodexAccountUsageSnapshot | undefined {
    const snapshot = this.#accountUsageSnapshot;
    if (providerId !== this.#providerId || snapshot === undefined || snapshot.host !== this.#host
      || !snapshot.host.isActiveGeneration(snapshot.generation) || snapshot.epoch !== this.#nativeAuthenticationEpoch
      || snapshot.loginEpoch !== this.#accountUsageLoginEpoch || this.#nativeAuthenticationRevoked || this.#disposed
      || this.#account === undefined || !codexAccountModelsAvailable(this.#account.authenticationState)) return undefined;
    const age = this.#now() - snapshot.value.observedAt;
    return age >= 0 && age <= 60_000 ? snapshot.value : undefined;
  }

  async readAccountRateLimitResets(input: NativeAccountRateLimitResetRead): Promise<NativeAccountRateLimitResetSnapshot> {
    return this.#withAccountResetControl(input, async () => {
      let owner = await this.#accountResetOwner(input);
      const read = async () => {
        const response = await owner.host.request("account/rateLimits/read", undefined, { signal: input.signal,
          beforeDispatch: owner.assertCurrent, beforeDispatchAsync: async () => { await owner.readAccount(); } });
        const account = await owner.readAccount();
        const usage = { providerId: input.providerId, ...parseAccountRateLimits(response.value, this.#now()) };
        owner.assertCurrent(); return { providerId: input.providerId, ...account, usage, ...codexAccountResetFacts(response.value, usage) };
      };
      try {
        try { return await read(); }
        catch (error) {
          if (!(error instanceof RpcRemoteFault) || !error.accountTokenExpired) throw error;
          const account = await owner.readAccount(); await owner.refreshAuthentication(); await owner.close();
          owner = await this.#accountResetOwner(input, account.accountKey);
          return await read();
        }
      } finally { await owner.close().catch(() => undefined); }
    });
  }

  async consumeAccountRateLimitReset(input: NativeAccountRateLimitResetConsume): Promise<NativeAccountRateLimitResetOutcome> {
    if (!/^[a-f0-9]{64}$/u.test(input.accountKey) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(input.idempotencyKey)
      || input.creditId !== undefined && (!input.creditId.trim() || input.creditId.length > 1024 || /[\0\r\n]/u.test(input.creditId))) throw new TypeError("The account reset attempt is invalid.");
    let mayHaveDispatched = false;
    try {
      return await this.#withAccountResetControl(input, async () => {
        const owner = await this.#accountResetOwner(input, input.accountKey);
        try {
          const response = await owner.host.request("account/rateLimitResetCredit/consume", { idempotencyKey: input.idempotencyKey,
            ...(input.creditId === undefined ? {} : { creditId: input.creditId }) }, { mutation: true, signal: input.signal,
            beforeDispatch: owner.assertCurrent, beforeDispatchAsync: async () => { await owner.readAccount(); owner.assertCurrent(); mayHaveDispatched = true; } });
          const outcome = objectValue(response.value, "account reset outcome")["outcome"];
          if (outcome !== "reset" && outcome !== "nothingToReset" && outcome !== "noCredit" && outcome !== "alreadyRedeemed") throw new ProtocolShapeError("account reset outcome is invalid");
          await owner.readAccount(); owner.assertCurrent(); return outcome;
        } finally { await owner.close().catch(() => undefined); }
      });
    } catch {
      throw adapterError({ code: "CODEX_ACCOUNT_RESET_FAILED", message: "The account reset could not be confirmed.", phase: "dispatch", retryable: true,
        stateMayHaveChanged: mayHaveDispatched, recovery: "Keep the original reset offer and retry it after verifying the same account." });
    }
  }

  async #withAccountResetControl<T>(input: NativeAccountRateLimitResetRead, action: () => Promise<T>): Promise<T> {
    this.#assertOpen(); input.signal?.throwIfAborted(); input.assertCurrent();
    if (this.#accountResetPending >= 32) throw adapterError({ code: "CODEX_ACCOUNT_CONTROL_BUSY", message: "The native account control plane is busy.",
      phase: "probe", retryable: true, recovery: "Wait for the original account checks to finish, then refresh." });
    const epoch = this.#nativeAuthenticationEpoch; this.#accountResetPending++;
    const flight = this.#accountResetQueue.then(async () => {
      // A failed close keeps its process owner. Do not start another control SDK
      // until the preceding owned process has confirmed its exit.
      try { for (const host of this.#accountResetHosts) await this.#closeAccountResetHost(host); }
      catch { throw adapterError({ code: "CODEX_ACCOUNT_CONTROL_BUSY", message: "The previous native account check is still closing.",
        phase: "probe", retryable: true, recovery: "Wait for the original account check to close, then refresh." }); }
      this.#assertOpen(); input.signal?.throwIfAborted(); input.assertCurrent(); this.#assertNativeAuthenticationAdmission(epoch); return action();
    });
    this.#accountResetQueue = flight.then(() => undefined, () => undefined);
    try { return await flight; } finally { this.#accountResetPending--; }
  }

  async #closeAccountResetHost(host: AppServerHost): Promise<void> {
    // forceShutdown also retries an unconfirmed previous close. These isolated
    // hosts own no model threads; completed SDK receipts survive cleanup faults.
    await host.forceShutdown(); this.#accountResetHosts.delete(host);
  }

  async #accountResetOwner(input: NativeAccountRateLimitResetRead, expectedAccountKey?: string) {
    this.#assertOpen(); input.signal?.throwIfAborted(); input.assertCurrent();
    if (this.#hosted || input.providerId !== this.#providerId || !this.#ownsHost
      && this.#accountHostOptions.transportFactory === undefined && this.#accountHostOptions.transport?.command === undefined) throw new Error("The selected native account reset is unavailable.");
    const generation = await this.#ensureLocalHostStarted(), originalHost = this.#host, epoch = this.#nativeAuthenticationEpoch;
    const home = originalHost.initializeResult?.codexHome;
    if (!home || versionFromUserAgent(originalHost.initializeResult?.userAgent) !== CODEX_APP_SERVER_VERSION) throw new Error("The selected native account reset protocol is unavailable.");
    const assertCurrent = () => {
      this.#assertOpen(); input.signal?.throwIfAborted(); input.assertCurrent(); this.#assertNativeAuthenticationAdmission(epoch);
      if (this.#host !== originalHost || !originalHost.isActiveGeneration(generation) || this.#account?.authenticationState === "pending") throw nativeAuthenticationObservationStale();
    };
    const environment = this.#ownedHostOptions?.transport?.env ?? process.env, environmentApiKey = environment["OPENAI_API_KEY"] ?? environment["CODEX_API_KEY"];
    let originalKey = expectedAccountKey;
    const readAccount = async () => {
      assertCurrent(); const account = await readCodexOwnedAuthentication(home, environmentApiKey); assertCurrent();
      if (account.kind !== "chatgpt") throw new Error("The account reset requires the original subscription account.");
      const accountKey = codexSubscriptionAccountKey(this.id, this.#providerId, account.principal);
      if (originalKey !== undefined && originalKey !== accountKey) throw new Error("The original reset account changed.");
      originalKey = accountKey; return { accountKey, accountLabel: `…${account.tokens.chatgptAccountId.slice(-6)}` };
    };
    await readAccount();
    const authority = await this.captureHostedAuthentication(); assertCurrent();
    if (authority.kind !== "chatgpt") throw new Error("The account reset requires the original subscription account.");
    const base = this.#accountHostOptions, transport = base.transport ?? {};
    const processOwner = originalHost.processOwner;
    if (transport.processOwner !== undefined && processOwner === undefined) throw new Error("The original native process owner is unavailable.");
    let accessTokenUsed: string | undefined;
    const environmentValues: Record<string, string> = {};
    for (const [name, value] of Object.entries(transport.env ?? createChildRuntimeEnvironment().environment)) if (value !== undefined) environmentValues[name] = value;
    // A control-plane request has its own frozen account. It cannot borrow the
    // model host's cached auth or the managed Provider's proxy credentials.
    const host = new AppServerHost({
      ...(base.transportFactory === undefined ? {} : { transportFactory: base.transportFactory }),
      ...(base.clientName === undefined ? {} : { clientName: base.clientName }),
      ...(base.clientTitle === undefined ? {} : { clientTitle: base.clientTitle }),
      ...(base.clientVersion === undefined ? {} : { clientVersion: base.clientVersion }),
      requireEphemeralAuth: true,
      externalAuth: { readTokens: async (refresh, staleAccessToken) => {
        await readAccount(); const tokens = await authority.readTokens(refresh, staleAccessToken); await readAccount(); accessTokenUsed = tokens.accessToken; return tokens;
      } },
      transport: { ...(transport.command === undefined ? {} : { command: transport.command }), cwd: home,
        args: ["app-server", "--listen", "stdio://", "-c", 'cli_auth_credentials_store="ephemeral"'],
        env: useCodexHistoryHome(environmentValues, home),
        ...(processOwner === undefined ? {} : { processOwner }) }
    });
    this.#accountResetHosts.add(host);
    const cancel = () => { void host.forceShutdown().catch(() => undefined); };
    input.signal?.addEventListener("abort", cancel, { once: true });
    const close = async () => { input.signal?.removeEventListener("abort", cancel); await this.#closeAccountResetHost(host); };
    try {
      input.signal?.throwIfAborted();
      const isolatedGeneration = await host.ensureStarted(); await readAccount();
      if (versionFromUserAgent(host.initializeResult?.userAgent) !== CODEX_APP_SERVER_VERSION) throw new Error("The selected native account reset protocol is unavailable.");
      const assertIsolated = () => { assertCurrent(); if (!host.isActiveGeneration(isolatedGeneration)) throw nativeAuthenticationObservationStale(); };
      const refreshAuthentication = async () => {
        assertIsolated(); await readAccount();
        if (!accessTokenUsed) throw new Error("The original account refresh is unavailable.");
        await authority.readTokens(true, accessTokenUsed); await readAccount(); assertIsolated();
      };
      assertIsolated(); return { host, assertCurrent: assertIsolated, readAccount, close, refreshAuthentication };
    } catch (error) { await close(); throw error; }
  }

  async beginLogin(input: CodexLoginInput): Promise<CodexLoginResult> {
    await this.#ensureLocalHostStarted();
    const authenticationEpoch = this.#nativeAuthenticationEpoch;
    this.#accountUsageLoginEpoch += 1;
    const params: JsonObject = input.method === "api_key"
      ? { type: "apiKey", apiKey: input.apiKey }
      : input.method === "oauth_browser"
        ? { type: "chatgpt" }
        : { type: "chatgptDeviceCode" };
    this.#accountUsageLoginRequests += 1;
    const response = await this.#host.request("account/login/start", params, { mutation: true })
      .finally(() => { this.#accountUsageLoginRequests -= 1; });
    if (authenticationEpoch !== this.#nativeAuthenticationEpoch) throw nativeAuthenticationObservationStale();
    const record = objectValue(response.value, "account login result");
    const type = stringValue(record["type"], "account login type");
    let result: CodexLoginResult;
    if (type === "apiKey" && input.method === "api_key") result = { method: "api_key" };
    else if (type === "chatgpt" && input.method === "oauth_browser") {
      result = {
        method: "oauth_browser",
        loginId: stringValue(record["loginId"], "login id"),
        url: loginUrl(record["authUrl"])
      };
    } else if (type === "chatgptDeviceCode" && input.method === "device_code") {
      result = {
        method: "device_code",
        loginId: stringValue(record["loginId"], "login id"),
        url: loginUrl(record["verificationUrl"]),
        userCode: stringValue(record["userCode"], "device code")
      };
    } else {
      throw adapterError({
        code: "CODEX_AUTH_PROTOCOL_INCOMPATIBLE",
        message: "The Codex app-server returned an unsupported stable login result.",
        phase: "probe",
        recovery: "Upgrade the adapter after reviewing the stable auth schema."
      });
    }
    this.#account = pendingAccountSnapshot(this.#account);
    this.#models = [];
    return result;
  }

  async cancelLogin(loginId: string): Promise<void> {
    if (loginId.length === 0 || loginId.length > 512 || /[\u0000-\u001f]/.test(loginId)) {
      throw adapterError({
        code: "CODEX_LOGIN_ID_INVALID",
        message: "The Codex login identity is invalid.",
        phase: "probe",
        recovery: "Start a new native login flow."
      });
    }
    await this.#ensureLocalHostStarted();
    await this.#host.request("account/login/cancel", { loginId }, { mutation: true });
    await this.readAccount(true).catch(() => { this.#account = undefined; });
  }

  async logout(): Promise<void> {
    await this.revokeProviderAuthentication(this.#providerId);
    const revocationEpoch = this.#nativeAuthenticationEpoch;
    await this.#ensureLocalHostStarted();
    await this.#host.request("account/logout", undefined, { mutation: true });
    if (!this.#nativeAuthenticationRevoked || revocationEpoch !== this.#nativeAuthenticationEpoch) {
      throw nativeAuthenticationObservationStale();
    }
    this.#nativeAuthenticationLogoutCompletedEpoch = revocationEpoch;
    this.#account = accountSnapshot(null, true);
    this.#models = [];
  }

  async revokeProviderAuthentication(providerId: string): Promise<void> {
    if (providerId !== this.#providerId) return;
    this.#nativeAuthenticationEpoch += 1;
    for (const flight of this.#nativeTextFlights) flight.abort();
    this.#nativeAuthenticationRevoked = true;
    this.#nativeAuthenticationLogoutCompletedEpoch = undefined;
    const runtimes = [...this.#sessions.values()].filter((runtime) =>
      this.#runtimeUsesProviderAuthentication(runtime, providerId));
    for (const runtime of runtimes) await this.#retireNativeAuthenticationRuntime(runtime);
    for (const [id, host] of this.#providerHosts) {
      if (id.startsWith(SUMMARY_HOST_PREFIX)) await this.#closeProviderHost(id, host, true);
    }
  }

  #nativeAuthenticationAdmission(
    remote: boolean,
    managedRoute: ManagedProviderRouteBinding | undefined,
    smartRoute: ManagedProviderSmartRoutingBinding | undefined,
    epoch: number
  ): number | undefined {
    if (remote || managedRoute !== undefined) return undefined;
    if (smartRoute !== undefined && !smartRoute.routes.some((route) =>
      route.native && route.providerId === this.#providerId)) return undefined;
    return epoch;
  }

  #runtimeNativeAuthenticationAdmission(runtime: SessionRuntime): number | undefined {
    return this.#runtimeUsesProviderAuthentication(runtime, this.#providerId)
      ? runtime.nativeAuthenticationAdmission
      : undefined;
  }

  #runtimeUsesProviderAuthentication(runtime: SessionRuntime, providerId: string): boolean {
    return providerId === this.#providerId && runtime.nativeAuthenticationAdmission !== undefined;
  }

  #assertNativeAuthenticationAdmission(admission: number | undefined): void {
    if (admission === undefined) return;
    if (!this.#nativeAuthenticationRevoked && admission === this.#nativeAuthenticationEpoch) return;
    throw adapterError({
      code: "CODEX_PROVIDER_AUTHENTICATION_REVOKED",
      message: "The native Codex Provider credential is unavailable for this runtime.",
      phase: "provision",
      retryable: true,
      stateMayHaveChanged: false,
      recovery: "Complete native sign-in, refresh the Backend descriptor, and explicitly resume the Session."
    });
  }

  #observeNativeAccountSnapshot(
    observationEpoch: number,
    replacementEvidenceEpoch: number | undefined,
    snapshot: CodexAccountSnapshot
  ): void {
    if (observationEpoch !== this.#nativeAuthenticationEpoch) throw nativeAuthenticationObservationStale();
    if (this.#nativeAuthenticationRevoked
      && this.#nativeAuthenticationLogoutCompletedEpoch === observationEpoch
      && replacementEvidenceEpoch !== observationEpoch) throw nativeAuthenticationObservationStale();
    this.#account = snapshot;
    if (!this.#nativeAuthenticationRevoked
      || replacementEvidenceEpoch !== observationEpoch
      || !codexAccountModelsAvailable(snapshot.authenticationState)) return;
    this.#nativeAuthenticationRevoked = false;
    this.#nativeAuthenticationLogoutCompletedEpoch = undefined;
    this.#nativeAuthenticationEpoch += 1;
  }

  async listModels(): Promise<readonly ProviderModel[]> {
    this.#assertOpen();
    const generation = await this.#ensureLocalHostStarted();
    const account = this.#account ?? await this.readAccount();
    if (!codexAccountModelsAvailable(account.authenticationState)) {
      this.#models = this.#withManagedModels([]);
      return this.#models;
    }
    const models: ProviderModel[] = [];
    const nativeIds = new Set<string>();
    const seenCursors = new Set<string>();
    const host = this.#host, epoch = this.#nativeAuthenticationEpoch, loginEpoch = this.#accountUsageLoginEpoch;
    const home = account.authMode === "chatgpt" && this.#hosted === undefined ? host.initializeResult?.codexHome : undefined;
    const stillCurrent = () => !this.#disposed && host === this.#host && host.isActiveGeneration(generation)
      && epoch === this.#nativeAuthenticationEpoch && loginEpoch === this.#accountUsageLoginEpoch
      && this.#accountUsageLoginRequests === 0 && this.#account?.authenticationState !== "pending";
    const nativeAccount = home === undefined ? undefined : await readCodexCatalogAccount(home);
    const publish = async () => {
      const catalog = home === undefined || nativeAccount === undefined ? undefined : await readCodexModelContextCatalog(home);
      const currentAccount = home === undefined || catalog === undefined ? undefined : await readCodexCatalogAccount(home);
      if (!stillCurrent()) throw nativeAuthenticationObservationStale();
      if (nativeAccount !== undefined && currentAccount !== undefined && catalog !== undefined && nativeAccount.key === currentAccount.key) {
        const prior = this.#modelContextCatalogOwner;
        const owned = prior?.identity === catalog.identity && prior.accountKey === currentAccount.key
          || prior?.identity !== catalog.identity && catalog.fetchedAt >= currentAccount.modifiedAt && catalog.fetchedAt <= Date.now() + 60_000;
        if (owned) {
          this.#modelContextCatalogOwner = { accountKey: currentAccount.key, identity: catalog.identity };
          this.#models = this.#withManagedModels(models.map(model => withCodexModelContext(model, catalog.models.get(model.modelId))));
          return this.#models;
        }
      }
      this.#models = this.#withManagedModels(models);
      return this.#models;
    };
    let cursor: string | undefined;
    let pages = 0;
    try {
      do {
        if (pages >= this.#maximumPaginationPages) {
          throw paginationError("CODEX_MODEL_PAGINATION_LIMIT", "model discovery");
        }
        const pageLimit = Math.min(100, this.#maximumModels - models.length);
        if (!stillCurrent()) throw nativeAuthenticationObservationStale();
        const response = await host.request("model/list", {
          limit: pageLimit,
          includeHidden: true,
          ...(cursor === undefined ? {} : { cursor })
        });
        if (!stillCurrent() || response.hostGeneration !== generation) throw nativeAuthenticationObservationStale();
        pages += 1;
        const page = parseModels(response.value, pageLimit);
        for (const native of page.models) {
          const identity = `${native.id}\0${native.model}`;
          if (nativeIds.has(identity)) continue;
          nativeIds.add(identity);
          models.push(modelFromNative(native, this.#providerId));
          if (models.length >= this.#maximumModels) {
            return await publish();
          }
        }
        cursor = nextPaginationCursor(page.nextCursor, seenCursors, "CODEX_MODEL_PAGINATION_INVALID", "model discovery");
      } while (cursor !== undefined);
      return await publish();
    } catch (error) {
      if (stillCurrent()) this.#models = [];
      throw this.#requestFailure(error, "probe", "CODEX_MODEL_DISCOVERY_FAILED", false);
    }
  }

  dispose(): Promise<void> {
    if (this.#disposeFlight !== undefined) return this.#disposeFlight;
    if (this.#disposed && this.#nativeEnvironments.size === 0 && this.#accountResetHosts.size === 0 && this.#providerHosts.size === 0) return Promise.resolve();
    this.#disposed = true;
    for (const flight of this.#nativeTextFlights) flight.abort();
    this.#managedProviders?.dispose();
    const flight = this.#disposeRuntimes().finally(async () => { await this.#closeNativeEnvironments(); await this.#hosted?.close(); await this.#smartRouting?.cleanup(); });
    this.#disposeFlight = flight;
    void flight.catch(() => { if (this.#disposeFlight === flight) this.#disposeFlight = undefined; });
    return flight;
  }

  forceDispose(): Promise<void> {
    if (this.#forceDisposeFlight !== undefined) return this.#forceDisposeFlight;
    this.#disposed = true;
    for (const flight of this.#nativeTextFlights) flight.abort();
    this.#managedProviders?.dispose();
    const flight = this.#forceDisposeRuntimes().finally(async () => { await this.#closeNativeEnvironments(); await this.#hosted?.close(); await this.#smartRouting?.cleanup(); });
    this.#forceDisposeFlight = flight;
    void flight.catch(() => { if (this.#forceDisposeFlight === flight) this.#forceDisposeFlight = undefined; });
    return flight;
  }

  async #disposeRuntimes(): Promise<void> {
    const runtimes = [...this.#sessions.values()];
    const idleMounts = new Set(runtimes.filter(runtime => runtime.assertRemoteShutdownCurrent !== undefined
      && runtime.nativeSkills !== undefined && !runtimeHasProductWork(runtime)
      && runtime.pendingTurnStart === undefined && runtime.compaction === undefined
      && !runtime.nativeTasks.hasActiveTasks() && runtime.pendingServerRequests.size === 0 && runtime.pendingMcpCalls.size === 0
      && !runtime.routeUnknown && !runtime.rewindUnknown));
    for (const runtime of runtimes) runtime.dispatchLifetime.abort();
    await Promise.allSettled(runtimes.map((runtime) => this.#emitNativeTaskPayloads(
      runtime,
      runtime.nativeTasks.terminateActive("stopped"),
      runtime.hostGeneration,
      "runtime/disposed",
      false,
      false
    )));
    this.#sessions.clear();
    for (const runtime of runtimes) {
      runtime.closed = true;
      this.#settleCompaction(runtime, adapterError({
        code: "CODEX_COMPACTION_INTERRUPTED",
        message: "The Codex Backend instance closed during native compaction.",
        phase: "shutdown",
        stateMayHaveChanged: true,
        recovery: "Resume the native thread and inspect its compaction state."
      }));
      this.#cancelPendingServerRequests(runtime);
    }
    await Promise.allSettled(runtimes.map(async runtime => {
      const assertCurrent = idleMounts.has(runtime) ? runtime.assertRemoteShutdownCurrent : undefined;
      const unsubscribe = assertCurrent !== undefined && await this.#confirmIdleRemoteThread(runtime, assertCurrent);
      await this.#releaseRuntimeSubscription(runtime, unsubscribe, assertCurrent);
    }));
    await Promise.all([
      ...(this.#ownsHost ? [this.#host.shutdown()] : []),
      ...[...this.#providerHosts].map(([id, host]) => this.#closeProviderHost(id, host, false)),
      ...[...this.#accountResetHosts].map(host => this.#closeAccountResetHost(host)),
      ...(this.#remoteRuntimes === undefined ? [] : [this.#remoteRuntimes.shutdown()])
    ]);
  }

  async #confirmIdleRemoteThread(runtime: SessionRuntime, assertAuthority: () => void): Promise<boolean> {
    const assertCurrent = (): void => {
      assertAuthority();
      if (!runtime.host.isActiveGeneration(runtime.hostGeneration)) throw remoteRuntimeStale();
    };
    try {
      assertCurrent();
      const response = await runtime.host.request("thread/read", { threadId: runtime.threadId, includeTurns: false },
        { timeoutMs: 5_000, beforeDispatch: assertCurrent });
      assertCurrent();
      if (response.hostGeneration !== runtime.hostGeneration) return false;
      const thread = parseThreadResult(response.value);
      await assertNativeThreadTarget(thread, runtime.threadId, runtime.targetWorkspaceRoot, "probe", true);
      assertCurrent();
      return thread.status?.["type"] === "idle";
    } catch {
      return false;
    }
  }

  async #forceDisposeRuntimes(): Promise<void> {
    const runtimes = [...this.#sessions.values()];
    for (const runtime of runtimes) runtime.dispatchLifetime.abort();
    await Promise.allSettled(runtimes.map((runtime) => this.#emitNativeTaskPayloads(
      runtime,
      runtime.nativeTasks.terminateActive("stopped"),
      runtime.hostGeneration,
      "runtime/force_disposed",
      false,
      false
    )));
    this.#sessions.clear();
    for (const runtime of runtimes) {
      runtime.closed = true;
      this.#settleCompaction(runtime, adapterError({
        code: "CODEX_COMPACTION_INTERRUPTED",
        message: "The Codex Backend instance was hard-retired during native compaction.",
        phase: "shutdown",
        stateMayHaveChanged: true,
        recovery: "Resume the native thread and inspect its compaction state."
      }));
      this.#cancelPendingServerRequests(runtime);
    }
    await Promise.allSettled(runtimes.map((runtime) => this.#releaseRuntimeSubscription(runtime, false)));
    await Promise.all([
      ...(this.#ownsHost ? [this.#host.forceShutdown()] : []),
      ...[...this.#providerHosts].map(([id, host]) => this.#closeProviderHost(id, host, true)),
      ...[...this.#accountResetHosts].map(host => this.#closeAccountResetHost(host)),
      ...(this.#remoteRuntimes === undefined
        ? []
        : [this.#remoteRuntimes.forceShutdown?.() ?? this.#remoteRuntimes.shutdown()])
    ]);
  }

  async #resumeNativeThread(
    scope: CodexReadScope,
    threadId: string,
    workspaceRoot: string,
    expectedHostGeneration: number,
    selection?: { readonly providerId: string; readonly modelId: string },
    managedRoute?: ManagedProviderRouteBinding,
    nativeConfiguration?: JsonObject,
    smartRoute?: ManagedProviderSmartRoutingBinding,
    developerInstructions?: string,
    nativeAuthenticationAdmission?: number,
    permissionMode?: PermissionMode,
    executionEnvironments?: JsonObject,
    readOnlyProfile?: JsonObject,
    loadedThreadMutationSignal?: AbortSignal,
    rollout?: PreparedCodexRollout
  ) {
    const assertCurrent = () => {
      scope.assertCurrent();
      this.#assertNativeAuthenticationAdmission(nativeAuthenticationAdmission);
      if (!scope.host.isActiveGeneration(expectedHostGeneration)) throw remoteRuntimeStale();
    };
    assertCurrent();
    const managedConfiguration = this.#nativeRouteConfiguration(scope.host, managedRoute, smartRoute, scope.processProviderId);
    const configuration: JsonObject = {
      ...(managedConfiguration ?? {}),
      ...(nativeConfiguration ?? {}),
      ...(this.#hosted?.configuration() ?? {}),
      "features.goals": false
    };
    const params: JsonObject = {
      threadId,
      cwd: workspaceRoot,
      ...(executionEnvironments ?? this.#hosted?.environments() ?? {}),
      ...(permissionMode === undefined ? {} : permissionParams(permissionMode)),
      excludeTurns: true,
      ...(selection === undefined
        ? smartRoute === undefined ? this.#summaryProviders.has(scope.host) ? { modelProvider: SUMMARY_PROVIDER } : {}
          : { modelProvider: scope.processProviderId ?? smartRoute.modelProviderId }
        : { modelProvider: scope.processProviderId ?? smartRoute?.modelProviderId ?? (managedRoute === undefined ? selection.providerId : nativeManagedProviderId(managedRoute)), model: selection.modelId }),
      ...(this.#hosted === undefined
        ? developerInstructions === undefined ? {} : { developerInstructions }
        : { developerInstructions: this.#hosted.instructions(developerInstructions) }),
      ...(readOnlyProfile ?? {}),
      config: { ...configuration, ...(isJsonObject(readOnlyProfile?.["config"]) ? readOnlyProfile["config"] : {}) }
    };
    if (loadedThreadMutationSignal !== undefined) {
      return scope.host.request("thread/resume", params, { mutation: true, signal: loadedThreadMutationSignal, beforeDispatch: assertCurrent });
    }
    if (rollout) params["path"] = rollout.path;
    const resume = () => scope.host.request("thread/resume", params, { mutation: false, beforeDispatch: () => {
      assertCurrent();
      if (rollout && params["path"] === rollout.path) rollout.check();
    } });
    const response = await resume().catch(async (error: unknown) => {
      if (!(error instanceof RpcRemoteFault) || error.archivedResumeThreadId !== threadId) throw error;
      assertCurrent();
      if (!scope.host.isActiveGeneration(expectedHostGeneration)) throw error;
      const read = async () => {
        const result = await scope.host.request("thread/read", { threadId, includeTurns: false }, { beforeDispatch: assertCurrent });
        assertCurrent();
        if (result.hostGeneration !== expectedHostGeneration) throw error;
        const thread = parseThreadResult(result.value);
        await assertNativeThreadTarget(thread, threadId, workspaceRoot, "provision", scope.remote);
        assertCurrent();
        const raw = objectValue(objectValue(result.value, "archive result")["thread"], "archive thread");
        const path = raw["path"];
        const bucket = typeof path === "string" ? path.split(/[\\/]/u).slice(0, -1).reverse()
          .find(part => part === "sessions" || part === "archived_sessions") : undefined;
        if (!bucket || thread.status?.["type"] === "active") throw error;
        return { path: path as string, archived: bucket === "archived_sessions" };
      };
      const before = await read();
      if (before.archived) {
        assertCurrent();
        const restored = await scope.host.request("thread/unarchive", { threadId }, { mutation: true, beforeDispatch: assertCurrent });
        assertCurrent();
        if (restored.hostGeneration !== expectedHostGeneration) throw error;
      }
      const after = await read();
      if (after.archived) throw error;
      params["path"] = after.path;
      // The exact refusal proves no writer was loaded; retry preparation once, before any user turn.
      return resume();
    });
    assertCurrent();
    if (response.hostGeneration !== expectedHostGeneration) {
      throw adapterError({
        code: "CODEX_RUNTIME_GENERATION_STALE",
        message: "The Codex app-server generation changed while proving native Session continuity.",
        phase: "provision",
        stateMayHaveChanged: false,
        recovery: "Retry native Session resume through the current Backend instance."
      });
    }
    const thread = parseThreadResult(response.value);
    await assertNativeThreadTarget(thread, threadId, workspaceRoot, "provision", scope.remote);
    assertCurrent();
    if (rollout && thread.path !== params["path"]) throw invalidNativeReference();
    this.#assertManagedRouteResponse(objectValue(response.value, "resume response"), managedRoute, scope.processProviderId);
    return response;
  }

  async #readScope(
    target: TargetDescriptor,
    signal?: AbortSignal,
    options?: { readonly startLocalHost?: boolean; readonly requireNewSessionAdmission?: boolean }
  ): Promise<CodexReadScope> {
    this.#assertOpen();
    this.#assertTargetBackend(target);
    if (target.remoteWorkspace === undefined) {
      this.#hosted?.assertCurrent();
      if (!isAbsolute(target.workspaceRoot)) {
        throw adapterError({
          code: "CODEX_TARGET_PATH_INVALID",
          message: "The Target workspace root must be absolute.",
          phase: "provision",
          recovery: "Repair the Target workspace binding."
        });
      }
      const info = await stat(target.workspaceRoot).catch(() => undefined);
      if (info?.isDirectory() !== true) {
        throw adapterError({
          code: "CODEX_TARGET_UNAVAILABLE",
          message: "The Target workspace is unavailable.",
          phase: "provision",
          retryable: true,
          recovery: "Restore the Target workspace and retry."
        });
      }
      const hostGeneration = options?.startLocalHost === false ? undefined : await this.#ensureLocalHostStarted();
      return {
        host: this.#host,
        ...(hostGeneration === undefined ? {} : { hostGeneration }),
        workspaceRoot: await realpath(target.workspaceRoot),
        profileKey: await this.#activeProfileKey,
        remote: false,
        pathStyle: nativeRuntimePathStyle(this.#host),
        ...(this.#localMcpBridge === undefined ? {} : { openMcpBridge: this.#localMcpBridge }),
        assertAuthorityCurrent: () => {
          this.#assertOpen();
          this.#hosted?.assertCurrent();
          if (target.backendId !== this.id) throw remoteRuntimeStale();
        },
        assertCurrent: () => {
          this.#assertOpen();
          this.#hosted?.assertCurrent();
          if (target.backendId !== this.id) throw remoteRuntimeStale();
        }
      };
    }
    const pathStyle = validatedRemoteCodexPathStyle(target);
    if (this.#remoteRuntimes === undefined) throw remoteTargetUnsupported();
    try {
      if (signal?.aborted) throw remoteRuntimeCancelled();
      const runtime = await this.#remoteRuntimes.resolve(target, signal);
      if (!isNormalizedAbsoluteRemotePath(runtime.workspaceRoot, pathStyle)
        || runtime.workspaceRoot !== target.remoteWorkspace.workspaceRoot
        || !validReferenceDigest(runtime.profileKey)
        || !validExecutionDomain(runtime.executionDomain)) {
        throw new ProtocolShapeError("remote Codex runtime scope is invalid");
      }
      runtime.assertCurrent();
      if (options?.requireNewSessionAdmission) await runtime.assertNewSessionAdmitted?.(signal);
      const hostGeneration = await runtime.host.ensureStarted();
      runtime.assertCurrent();
      if (!runtime.host.isActiveGeneration(hostGeneration)
        || versionFromUserAgent(runtime.host.initializeResult?.userAgent) !== CODEX_APP_SERVER_VERSION) {
        throw adapterError({
          code: "CODEX_REMOTE_VERSION_INCOMPATIBLE",
          message: `The remote Codex runtime must match the audited ${CODEX_APP_SERVER_VERSION} app-server protocol.`,
          phase: "provision",
          recovery: "Install the fixed Joko-owned Codex runtime on the remote host and retry."
        });
      }
      return {
        host: runtime.host,
        hostGeneration,
        workspaceRoot: runtime.workspaceRoot,
        profileKey: runtime.profileKey,
        remote: true,
        pathStyle,
        ...(runtime.assertNewSessionAdmitted === undefined ? {} : { assertNewSessionAdmitted: runtime.assertNewSessionAdmitted }),
        ...(runtime.openExecServerProcess === undefined ? {} : { openExecServerProcess: runtime.openExecServerProcess }),
        ...(runtime.openMcpBridge === undefined ? {} : { openMcpBridge: runtime.openMcpBridge }),
        ...(target.remoteWorkspace.kind === "ssh" && runtime.prepareNativeSkills !== undefined
          ? { prepareNativeSkills: runtime.prepareNativeSkills, assertRemoteShutdownCurrent: () => runtime.assertCurrent() } : {}),
        assertAuthorityCurrent: () => {
          this.#assertOpen();
          try {
            runtime.assertCurrent();
          } catch {
            throw remoteRuntimeStale();
          }
        },
        assertCurrent: () => {
          this.#assertOpen();
          try {
            runtime.assertCurrent();
          } catch {
            throw remoteRuntimeStale();
          }
          if (!runtime.host.isActiveGeneration(hostGeneration)) throw remoteRuntimeStale();
        }
      };
    } catch (error) {
      if (error instanceof Error && "publicError" in error) throw error;
      if (signal?.aborted) throw remoteRuntimeCancelled();
      throw adapterError({
        code: "CODEX_REMOTE_TARGET_UNAVAILABLE",
        message: "The remote Codex runtime is unavailable for this exact Target binding.",
        phase: "provision",
        retryable: true,
        recovery: "Reconnect the remote host, verify the fixed Codex runtime, and retry."
      });
    }
  }

  async #taskReadScope(context: AdapterContext, selection: { readonly providerId?: string; readonly modelId?: string } | undefined = context.modelSelection, externalHistory = false): Promise<CodexReadScope> {
    const current = this.#sessions.get(context.sessionId);
    if (current !== undefined && this.#matchesCoreFence(current, context) && this.#isRuntimeCurrent(current, current.hostGeneration)) {
      return this.#scopeForRuntime(current);
    }
    const scope = await this.#readScope(context.target, context.signal);
    if (scope.remote || this.#ownedHostOptions?.transport?.command === undefined
      || versionFromUserAgent(scope.host.initializeResult?.userAgent) !== CODEX_APP_SERVER_VERSION) return scope;
    const smart = this.#smartRoutingApplied && context.runtimePolicy !== "review_read_only";
    let processProviderId = this.#defaultTaskProviderProcess(selection, smart);
    if (processProviderId === undefined) {
      if (!this.#resolveServerCompaction || this.#hosted || context.hostedExecution || context.runtimePolicy === "review_read_only"
        || externalHistory || this.#providerId !== "openai" || (selection?.providerId ?? this.#providerId) !== this.#providerId) return scope;
      // Changing provider IDs on a native resume is rejected by the app-server.
      // Preserve the saved protocol even if a later owner changed the default.
      if (context.binding) {
        const saved = await this.#readValidatedNativeThread(threadIdFromBinding(context.binding), context.target,
          "provision", context.signal, parseNativeReference(context.binding.opaqueRef).profileKey, scope);
        if (saved.processProviderId !== SUMMARY_PROVIDER) return scope;
      } else if (this.#resolveServerCompaction() || this.#account?.authMode !== "chatgpt") return scope;
      return this.#nativeSummaryScope(scope, context);
    }
    if (context.binding !== undefined && !externalHistory) {
      const stored = await this.#readValidatedNativeThread(threadIdFromBinding(context.binding), context.target,
        "provision", context.signal, parseNativeReference(context.binding.opaqueRef).profileKey, scope);
      const previous = stored.processProviderId;
      const providerId = selection?.providerId;
      const previousManaged = !smart && providerId !== undefined && (previous === providerId
        || previous === nativeManagedChatProviderId(providerId));
      if (previous !== undefined && (previousManaged || smart && /^joko-smart-[0-9a-f]{32}$/u.test(previous))) {
        processProviderId = previous;
      }
    }
    return this.#providerProcessScope(scope, processProviderId, smart);
  }

  #defaultTaskProviderProcess(selection: { readonly providerId?: string; readonly modelId?: string } | undefined, smart: boolean): string | undefined {
    if (smart) return SMART_PROCESS_PROVIDER;
    if (selection?.providerId !== undefined && selection.modelId !== undefined && this.#managedProviders?.hasProvider(selection.providerId)) {
      return MANAGED_PROCESS_PROVIDER;
    }
    return undefined;
  }

  async #nativeSummaryScope(scope: CodexReadScope, context: AdapterContext): Promise<CodexReadScope> {
    try {
      const generation = scope.hostGeneration, home = scope.host.initializeResult?.codexHome;
      if (!generation || !home || this.#managedProviders?.hasProvider(SUMMARY_PROVIDER) || this.#account?.authMode !== "chatgpt") throw invalidNativeReference();
      const source = await this.captureNativeSubscriptionAuthority(this.#providerId);
      if (!source) throw nativeAuthenticationObservationStale();
      const assertAuthorityCurrent = () => { scope.assertAuthorityCurrent(); source.assertCurrent(); };
      const assertCurrent = () => { scope.assertCurrent(); source.assertCurrent(); };
      const provider = await nativeSummaryProvider(scope.host, generation, scope.workspaceRoot, context.signal, assertCurrent);
      const authority = await this.captureHostedAuthentication();
      const confirmed = await this.captureNativeSubscriptionAuthority(this.#providerId);
      assertCurrent();
      if (authority.kind !== "chatgpt" || source.accountKey !== confirmed?.accountKey) throw nativeAuthenticationObservationStale();
      const externalAuth = { readTokens: async (refresh: boolean, stale?: string) => {
        source.assertCurrent();
        const tokens = await authority.readTokens(refresh, stale);
        source.assertCurrent();
        return tokens;
      } };
      return await this.#providerProcessScope({ ...scope, assertAuthorityCurrent, assertCurrent }, SUMMARY_PROVIDER, false,
        { key: nativeSummaryKey(source.accountKey, generation, this.#accountUsageLoginEpoch, provider), home, externalAuth, provider });
    } catch {
      context.signal.throwIfAborted();
      throw adapterError({ code: "CODEX_LOCAL_COMPACTION_UNAVAILABLE", phase: "provision", stateMayHaveChanged: false,
        message: "Codex could not confirm the original account and endpoint for local summaries.",
        recovery: "Check the native account and its provider settings on the original computer." });
    }
  }

  #publicProviderId(host: AppServerHost, record: JsonObject): string | undefined {
    if (!this.#summaryProviders.has(host)) return optionalString(record["modelProvider"]);
    if (record["modelProvider"] !== SUMMARY_PROVIDER) throw managedRouteUnavailable(true);
    return this.#providerId;
  }

  async #providerProcessScope(scope: CodexReadScope, providerId: string, smart: boolean,
    summary?: NativeSummaryProcess): Promise<CodexReadScope & { readonly hostGeneration: number }> {
    scope.assertCurrent();
    const launch = this.#ownedHostOptions;
    if (launch?.transport?.command === undefined || scope.remote || !/^[A-Za-z0-9_.-]{1,128}$/u.test(providerId)) {
      throw managedRouteUnavailable();
    }
    const key = summary?.key ?? providerId;
    let host = this.#providerHosts.get(key);
    if (host === undefined) {
      const processOwner = scope.host.processOwner;
      if (launch.transport.processOwner !== undefined && processOwner === undefined) throw managedRouteUnavailable();
      const quotedId = JSON.stringify(providerId);
      // The published app-server validates the process selection on every input.
      // Only a Session-scoped configuration can make this placeholder routable.
      // The CLI splits override paths at every dot, so put the ID in a TOML table value.
      const endpoint = !summary || summary.provider["base_url"] ? 'base_url = "http://127.0.0.1:0", ' : "";
      const authentication = summary ? "requires_openai_auth = true, supports_websockets = false, " : "";
      const environmentValues: Record<string, string> = {};
      if (summary) {
        for (const [name, value] of Object.entries(launch.transport.env ?? createChildRuntimeEnvironment().environment)) {
          if (value !== undefined) environmentValues[name] = value;
        }
      }
      host = new AppServerHost({ ...launch, ...(summary && { requireEphemeralAuth: true, externalAuth: summary.externalAuth }), transport: { ...launch.transport,
        ...(summary && { managedEnvironment: {}, env: useCodexHistoryHome(environmentValues, summary.home) }),
        ...(processOwner === undefined ? {} : { processOwner }),
        args: [...(launch.transport.args ?? []), ...(smart ? this.#smartLaunchArgs : []),
          ...(summary ? ["-c", 'cli_auth_credentials_store="ephemeral"'] : []),
          "-c", `model_provider=${quotedId}`,
          "-c", `model_providers={ ${quotedId} = { name = ${quotedId}, ${endpoint}${authentication}wire_api = "responses" } }`]
      } });
      if (summary) this.#summaryProviders.set(host, summary.provider);
      this.#providerHosts.set(key, host);
    }
    const owned = host;
    const hostGeneration = await owned.ensureStarted();
    const assertCurrent = () => {
      scope.assertAuthorityCurrent();
      if (this.#providerHosts.get(key) !== owned || !owned.isActiveGeneration(hostGeneration)
        || versionFromUserAgent(owned.initializeResult?.userAgent) !== CODEX_APP_SERVER_VERSION) throw managedRouteUnavailable();
    };
    assertCurrent();
    return { ...scope, host: owned, hostGeneration, processProviderId: providerId, assertCurrent };
  }

  async #closeProviderHost(id: string, host: AppServerHost, force: boolean): Promise<void> {
    if (force) await host.forceShutdown();
    else await host.shutdown().catch(() => host.forceShutdown());
    if (this.#providerHosts.get(id) === host) this.#providerHosts.delete(id);
    this.#nativeMemoryOverrides.delete(host);
  }

  async #readValidatedNativeThread(
    threadId: string,
    target: TargetDescriptor,
    phase: "probe" | "provision",
    signal?: AbortSignal,
    expectedProfileKey?: string,
    suppliedScope?: CodexReadScope
  ): Promise<{
    readonly thread: NativeThread;
    readonly hostGeneration: number;
    readonly workspaceRoot: string;
    readonly profileKey: string;
    readonly scope: CodexReadScope;
    readonly processProviderId?: string;
  }> {
    const scope = suppliedScope ?? await this.#readScope(target, signal);
    if (expectedProfileKey !== undefined && expectedProfileKey !== scope.profileKey) throw invalidNativeReference();
    scope.assertCurrent();
    const response = await scope.host.request("thread/read", { threadId, includeTurns: false }, {
      beforeDispatch: scope.assertCurrent,
      ...(signal === undefined ? {} : { signal })
    });
    scope.assertCurrent();
    if (scope.hostGeneration !== undefined && response.hostGeneration !== scope.hostGeneration) throw remoteRuntimeStale();
    const thread = parseThreadResult(response.value);
    const processProviderId = optionalString(objectValue(objectValue(response.value)["thread"])["modelProvider"]);
    await assertNativeThreadTarget(thread, threadId, scope.workspaceRoot, phase, scope.remote);
    scope.assertCurrent();
    return {
      thread,
      hostGeneration: response.hostGeneration,
      workspaceRoot: scope.workspaceRoot,
      profileKey: scope.profileKey,
      scope,
      ...(processProviderId === undefined ? {} : { processProviderId })
    };
  }

  #scopeForRuntime(runtime: SessionRuntime): CodexReadScope {
    const assertAuthorityCurrent = () => runtime.assertExecutionCurrent();
    return {
      host: runtime.host,
      hostGeneration: runtime.hostGeneration,
      ...(runtime.processProviderId === undefined ? {} : { processProviderId: runtime.processProviderId }),
      workspaceRoot: runtime.targetWorkspaceRoot,
      profileKey: runtime.profileKey,
      remote: runtime.remote,
      pathStyle: runtime.remote
        ? remoteWorkspacePathStyle(runtime.context.target.remoteWorkspace) ?? "posix"
        : nativeRuntimePathStyle(runtime.host),
      ...(runtime.openMcpBridge === undefined ? {} : { openMcpBridge: runtime.openMcpBridge }),
      ...(runtime.prepareNativeSkills === undefined ? {} : { prepareNativeSkills: runtime.prepareNativeSkills }),
      ...(runtime.assertRemoteShutdownCurrent === undefined ? {} : { assertRemoteShutdownCurrent: runtime.assertRemoteShutdownCurrent }),
      ...(runtime.openExecServerProcess === undefined ? {} : { openExecServerProcess: runtime.openExecServerProcess }),
      assertAuthorityCurrent,
      assertCurrent: () => {
        assertAuthorityCurrent();
        if (!runtime.host.isActiveGeneration(runtime.hostGeneration)) throw remoteRuntimeStale();
      }
    };
  }

  async #requireRuntime(
    context: AdapterContext,
    mcpRequirement: "allow_pending" | "bound" = "allow_pending"
  ): Promise<SessionRuntime> {
    this.#assertBackendContext(context);
    const runtime = this.#sessions.get(context.sessionId);
    if (runtime !== undefined
      && this.#matchesCoreFence(runtime, context)
      && this.#isRuntimeCurrent(runtime, runtime.hostGeneration)
      && this.#mcpCanRemain(runtime, mcpRequirement === "allow_pending")) {
      if (!runtimeHasProductWork(runtime)) runtime.context = context;
      return runtime;
    }
    if (context.runtimePolicy === "review_read_only") throw invalidReviewProfile();
    const binding = context.binding;
    if (binding === undefined) {
      throw adapterError({
        code: "CODEX_SESSION_BINDING_REQUIRED",
        message: "The Codex operation requires an attached native thread.",
        phase: "provision",
        recovery: "Resume or create the Session before dispatching work."
      });
    }
    await this.resumeSession(binding, context);
    const resumed = this.#sessions.get(context.sessionId);
    if (resumed === undefined) {
      throw adapterError({
        code: "CODEX_SESSION_RESUME_FAILED",
        message: "The Codex native thread did not become active.",
        phase: "provision",
        recovery: "Refresh the native Session binding and retry."
      });
    }
    return resumed;
  }

  #acceptsPromptAudio(runtime: SessionRuntime, context: AdapterContext): boolean {
    if (runtime.runtimePolicy !== "standard" || runtime.remote || this.#hosted
      || context.hostedExecution || context.target.remoteWorkspace
      || versionFromUserAgent(runtime.host.initializeResult?.userAgent) !== CODEX_APP_SERVER_VERSION
      || !runtime.modelId || !runtime.providerId
      || (context.modelSelection && (context.modelSelection.providerId !== runtime.providerId
        || context.modelSelection.modelId !== runtime.modelId))) return false;
    const models = runtime.providerId === this.#providerId ? this.#models : this.#managedProviders?.listModels();
    return models?.some(model => model.providerId === runtime.providerId && model.modelId === runtime.modelId
      && this.#supportsAudio(model)) === true;
  }

  #supportsAudio(model: ProviderModel): boolean {
    return this.#hosted === undefined && versionFromUserAgent(this.#host.initializeResult?.userAgent) === CODEX_APP_SERVER_VERSION
      && model.api === "openai-responses" && model.declaredInputModalities?.includes("audio") === true;
  }

  #withManagedModels(models: readonly ProviderModel[]): readonly ProviderModel[] {
    const managed = (this.#managedProviders?.listModels() ?? []).map((model) => {
      const mapping = (() => {
        try {
          return this.#managedProviders?.getThinkingLevelMap?.(model.providerId, model.modelId) ?? {};
        } catch {
          return {};
        }
      })();
      const thinkingLevels = codexManagedThinkingLevels(model.thinkingLevels, mapping,
        versionFromUserAgent(this.#host.initializeResult?.userAgent));
      const { defaultEffort, ...rest } = model;
      return { ...rest, thinkingLevels, ...(defaultEffort && thinkingLevels.includes(defaultEffort) ? { defaultEffort } : {}) };
    });
    if (managed.some((model) => model.providerId === this.#providerId)) throw managedRouteUnavailable();
    const available = [...models.filter((model) => model.providerId === this.#providerId), ...managed].map(model => {
      const { supportsAudio: _previous, ...rest } = model;
      return this.#supportsAudio(model) ? { ...rest, supportsAudio: true } : rest;
    });
    const execution = this.#hosted?.execution;
    if (execution?.trust !== "guest") return available;
    const allowed = new Set(execution.modelIds);
    return available.filter(model => model.providerId === execution.providerId && allowed.has(model.modelId));
  }

  async #prepareSmartRoute(
    providerId: string | undefined,
    modelId: string | undefined,
    context: AdapterContext
  ): Promise<ManagedProviderSmartRoutingBinding | undefined> {
    const smartRouting = this.#smartRouting;
    if (!this.#smartRoutingApplied || smartRouting === undefined
      || !supportsNativeCollaboration(this.#host.initializeResult?.userAgent)
      || context.target.remoteWorkspace !== undefined
      || context.runtimePolicy === "review_read_only") return undefined;
    const prepare = this.#managedProviders?.prepareSmartRouting;
    if (prepare === undefined || this.#smartRoutingRoutes.length === 0) throw smartRouteUnavailable();
    if ((providerId === undefined) !== (modelId === undefined)) throw smartRouteUnavailable();
    const route = await prepare({
      backendId: this.id,
      backendInstanceGeneration: this.#instanceGeneration,
      targetId: context.target.id,
      sessionId: context.sessionId,
      sessionGeneration: context.generation,
      nativeProviderId: this.#providerId,
      ...(providerId === undefined ? {} : { rootProviderId: providerId }),
      ...(modelId === undefined ? {} : { rootModelId: modelId }),
      routes: this.#smartRoutingRoutes,
      revision: this.#smartRoutingRuntimeRevision
    });
    try {
      this.#assertBackendContext(context);
      assertDispatchNotCancelled(context.signal);
      if (route.revision !== this.#smartRoutingRuntimeRevision
        || route.routes.length !== this.#smartRoutingRoutes.length
        || route.routes.some((candidate, index) => {
          const expected = this.#smartRoutingRoutes[index];
          return expected === undefined
            || candidate.providerId !== expected.providerId
            || candidate.modelId !== expected.modelId
            || candidate.revision !== expected.revision
            || candidate.native !== expected.native;
        })) {
        throw smartRouteUnavailable();
      }
      route.assertCurrent();
      return route;
    } catch (error) {
      route.dispose();
      throw error;
    }
  }

  async #prepareManagedRoute(providerId: string | undefined, modelId: string | undefined, context: AdapterContext): Promise<ManagedProviderRouteBinding | undefined> {
    if (providerId === undefined) return undefined;
    if (!this.#managedProviders?.hasProvider(providerId)) {
      if (providerId !== this.#providerId) throw managedRouteUnavailable();
      return undefined;
    }
    if (providerId === this.#providerId || modelId === undefined) throw managedRouteUnavailable();
    const route = await this.#managedProviders.prepare({
      backendId: this.id,
      backendInstanceGeneration: this.#instanceGeneration,
      targetId: context.target.id,
      sessionId: context.sessionId,
      sessionGeneration: context.generation,
      providerId,
      modelId
    });
    try {
      this.#assertBackendContext(context);
      assertDispatchNotCancelled(context.signal);
      if (route.providerId !== providerId || route.model.providerId !== providerId || route.model.modelId !== modelId
        || route.model.api !== route.protocol || !CODEX_MANAGED_PROVIDER_SUPPORT.protocols.includes(route.protocol)) throw managedRouteUnavailable();
      route.assertCurrent();
      if (route.supportsImageGeneration && (route.protocol !== "openai-responses" || this.#hosted
        || context.hostedExecution || context.target.remoteWorkspace || context.runtimePolicy === "review_read_only")) {
        return { ...route, supportsImageGeneration: undefined };
      }
      return route;
    } catch (error) {
      route.dispose();
      throw error;
    }
  }

  async #customModelCatalogConfiguration(
    remote: boolean,
    context: AdapterContext,
    providerId: string | undefined,
    modelId: string | undefined,
    managedRoute: ManagedProviderRouteBinding | undefined,
    smartRoute: ManagedProviderSmartRoutingBinding | undefined
  ): Promise<JsonObject | undefined> {
    if (remote || this.#customCatalogHome === undefined || modelId === undefined) return undefined;
    // Keep an injected host's process-wide catalog if it does not supply the exact generation snapshot.
    if (smartRoute && !this.#smartModelCatalog) return undefined;
    const rawModel = managedRoute?.model ?? (smartRoute ? this.#managedProviders?.listModels().find(
      item => item.providerId === providerId && item.modelId === modelId
    ) : undefined);
    const model = rawModel === undefined
      ? undefined
      : {
          ...rawModel,
          supportsAudio: this.#supportsAudio(rawModel),
          thinkingLevels: codexManagedThinkingLevels(
            rawModel.thinkingLevels,
            (() => {
              try {
                return this.#managedProviders?.getThinkingLevelMap?.(rawModel.providerId, rawModel.modelId) ?? {};
              } catch {
                return {};
              }
            })(),
            versionFromUserAgent(this.#host.initializeResult?.userAgent)
          )
        };
    const workingContext = resolveWorkingContext(context, providerId, modelId);
    const effectiveWindow = workingContext ?? model?.contextWindow;
    const declareFastMode = model?.supportsFastMode === true;
    const declareUltrafastMode = model?.supportsUltrafastMode === true;
    const execution = this.#hosted?.execution;
    const guest = execution?.trust === "guest" ? execution : undefined;
    if (!guest && !smartRoute && !needsCustomCodexModelCatalog({
      modelId,
      isManagedProvider: managedRoute !== undefined,
      ...(effectiveWindow === undefined ? {} : { contextWindow: effectiveWindow }),
      declareFastMode,
      declareUltrafastMode
    })) return undefined;
    const compactionPct = modelAutoCompactionThreshold(context, providerId, modelId);
    let prepared: Awaited<ReturnType<typeof prepareCodexCustomContextCatalog>>;
    try {
      prepared = await prepareCodexCustomContextCatalog({
        codexHome: this.#customCatalogHome,
        sharedModelIds: guest?.modelIds,
        // Code mode replaces the tools negotiated by the Source or the managed provider bridge with exec/wait.
        directTools: execution !== undefined || managedRoute !== undefined || smartRoute !== undefined,
        baseCatalog: smartRoute ? this.#smartModelCatalog : undefined,
        routeBudget: smartRoute ? slug => {
          const selected = smartRoute.routes.find(route => route.modelId === slug);
          if (!selected) return undefined;
          return {
            tokens: resolveWorkingContext(context, selected.providerId, slug),
            compactionPct: modelAutoCompactionThreshold(context, selected.providerId, slug)
          };
        } : undefined,
        executable: this.#ownedHostOptions?.transport?.command,
        modelId,
        ...(model === undefined ? {} : { model }),
        ...(effectiveWindow === undefined ? {} : { contextWindow: effectiveWindow }),
        ...(compactionPct === undefined ? {} : { compactionPct }),
        declareFastMode,
        declareUltrafastMode
      });
    } catch (error) {
      if (error instanceof JokoError) throw error;
      throw adapterError({
        code: "CODEX_MODEL_CATALOG_UNAVAILABLE",
        message: "The selected Codex model catalog could not be prepared.",
        phase: "provision",
        retryable: false,
        recovery: "Check the active Codex profile and its model catalog, then try again."
      });
    }
    smartRoute?.assertCurrent();
    this.#hosted?.assertCurrent();
    return { model_catalog_json: prepared.catalogPath };
  }

  #nativeRouteConfiguration(
    host: AppServerHost,
    route?: ManagedProviderRouteBinding,
    smartRoute?: ManagedProviderSmartRoutingBinding,
    processProviderId?: string
  ): JsonObject | undefined {
    const summary = this.#summaryProviders.get(host);
    if (summary && (route || smartRoute || processProviderId !== SUMMARY_PROVIDER)) throw managedRouteUnavailable();
    if (this.#managedProviders === undefined && !summary) return undefined;
    return {
      ...(this.#managedProviders && { "shell_environment_policy.exclude": [...this.#managedProviders.secretEnvironmentNames] }),
      ...(summary && { model_providers: { [SUMMARY_PROVIDER]: summary } }),
      ...(smartRoute === undefined ? {} : {
        model_providers: { [processProviderId ?? smartRoute.modelProviderId]: {
          name: processProviderId ?? smartRoute.modelProviderId,
          base_url: smartRoute.baseUrl,
          wire_api: "responses",
          requires_openai_auth: true,
          env_http_headers: { "x-joko-provider-proxy-token": smartRoute.proxyTokenEnvironment },
          supports_websockets: false,
          request_max_retries: 0,
          stream_max_retries: 0
        } }
      }),
      ...(route === undefined ? {} : {
        model_providers: { [processProviderId ?? nativeManagedProviderId(route)]: {
          name: processProviderId ?? nativeManagedProviderId(route),
          base_url: route.baseUrl,
          wire_api: "responses",
          env_key: route.apiKeyEnvironment,
          ...(route.supportsImageGeneration ? { http_headers: { "x-openai-actor-authorization": "local-image-extension" } } : {}),
          requires_openai_auth: false,
          supports_websockets: false,
          request_max_retries: 0,
          stream_max_retries: 0
        } }
      })
    };
  }

  #taskLaunchConfiguration(context: AdapterContext): JsonObject {
    const config: JsonObject = context.privateMemoryDisabled
      ? { "features.memories": false, "memories.generate_memories": false, "memories.use_memories": false } : {};
    if (this.#hosted !== undefined || context.hostedExecution !== undefined || context.target.remoteWorkspace !== undefined
      || context.runtimePolicy === "review_read_only") return config;
    const allowed = new Set(["JOKO_INPUT_HANDOFF_ROUTE", "SUDO_ASKPASS", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "GIT_ASKPASS"]);
    for (const [name, value] of Object.entries(this.#taskShellEnv?.(context) ?? {})) {
      if (!allowed.has(name)) continue;
      if (typeof value !== "string" || value.includes("\0")) throw new TypeError("The task shell environment is invalid.");
      config[`shell_environment_policy.set.${name}`] = value;
    }
    return config;
  }

  async #buildMcpConfiguration(
    scope: CodexReadScope,
    routes: readonly CodexMcpRoute[],
    signal?: AbortSignal
  ): Promise<JsonObject> {
    if (scope.hostGeneration === undefined) throw mcpUnavailable(scope.remote);
    scope.assertCurrent();
    let config: JsonObject;
    try {
      const response = await scope.host.request("config/read", {
        cwd: scope.workspaceRoot,
        includeLayers: false
      }, { signal, beforeDispatch: scope.assertCurrent });
      if (response.hostGeneration !== scope.hostGeneration) throw mcpRuntimeGenerationStale();
      config = reviewEffectiveConfig(response.value);
    } catch (error) {
      if (error instanceof Error && "publicError" in error) throw error;
      throw mcpUnavailable(scope.remote);
    }

    const configuredMcp = optionalReviewObject(config["mcp_servers"]);
    const configuredPlugins = optionalReviewObject(config["plugins"]);
    const configuredMcpNames = new Set<string>();
    const transportMcpNames = new Set<string>();
    for (const [name, rawConfig] of Object.entries(configuredMcp)) {
      if (!validMcpConfigIdentity(name)) throw mcpUnavailable(scope.remote);
      if (!hasReviewMcpTransport(rawConfig)) continue;
      configuredMcpNames.add(name);
      transportMcpNames.add(name);
    }
    const pluginMcp = new Map<string, Set<string>>();
    for (const [pluginId, rawPlugin] of Object.entries(configuredPlugins)) {
      if (!validMcpConfigIdentity(pluginId)) throw mcpUnavailable(scope.remote);
      const servers = optionalReviewObject(optionalReviewObject(rawPlugin)["mcp_servers"]);
      const names = new Set<string>();
      for (const [name, rawConfig] of Object.entries(servers)) {
        if (!validMcpConfigIdentity(name)) throw mcpUnavailable(scope.remote);
        if (!hasReviewMcpTransport(rawConfig)) continue;
        names.add(name);
        transportMcpNames.add(name);
      }
      if (names.size > 0) pluginMcp.set(pluginId, names);
    }

    const observedMcpNames = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < REVIEW_MAXIMUM_INVENTORY_PAGES; page += 1) {
      let response;
      try {
        response = await scope.host.request("mcpServerStatus/list", {
          cursor,
          limit: 100,
          detail: "toolsAndAuthOnly",
          threadId: null
        }, { signal, beforeDispatch: scope.assertCurrent });
      } catch {
        throw mcpUnavailable(scope.remote);
      }
      if (response.hostGeneration !== scope.hostGeneration) throw mcpRuntimeGenerationStale();
      const pageResult = reviewMcpStatusPage(response.value);
      for (const name of pageResult.names) {
        observedMcpNames.add(name);
        if (observedMcpNames.size > REVIEW_MAXIMUM_INVENTORY_ITEMS) throw mcpUnavailable(scope.remote);
      }
      if (pageResult.nextCursor === null) break;
      if (cursors.has(pageResult.nextCursor)) throw mcpUnavailable(scope.remote);
      cursors.add(pageResult.nextCursor);
      cursor = pageResult.nextCursor;
      if (page + 1 === REVIEW_MAXIMUM_INVENTORY_PAGES) throw mcpUnavailable(scope.remote);
    }

    const staleJokoNames = [...observedMcpNames].filter((name) =>
      name.startsWith("joko_") && !transportMcpNames.has(name));
    const unknownMcpNames = [...observedMcpNames].filter((name) =>
      name !== "codex_apps" && !transportMcpNames.has(name) && !staleJokoNames.includes(name));
    if (unknownMcpNames.length > 0) throw mcpUnavailable(scope.remote);
    const routeNames = new Set<string>();
    for (const route of routes) {
      if (!validMcpRoute(route)
        || (scope.remote && (route.hostApprovalTool !== undefined || route.hostApprovalTools !== undefined))
        || routeNames.has(route.name)
        || configuredMcpNames.has(route.name)
        || observedMcpNames.has(route.name)) throw mcpUnavailable(scope.remote);
      routeNames.add(route.name);
    }

    const isolatedConfig: JsonObject = {
      "features.apps": false,
      "features.enable_mcp_apps": false,
      "features.remote_plugin": false
    };
    for (const name of [...configuredMcpNames, ...staleJokoNames]) {
      isolatedConfig[`mcp_servers.${renderReviewConfigSegment(name)}.enabled`] = false;
    }
    for (const [pluginId, names] of pluginMcp) {
      for (const name of names) {
        isolatedConfig[
          `plugins.${quoteReviewConfigSegment(pluginId)}.mcp_servers.${renderReviewConfigSegment(name)}.enabled`
        ] = false;
      }
    }
    for (const route of routes) {
      const prefix = `mcp_servers.${route.name}`;
      isolatedConfig[`${prefix}.url`] = route.url;
      isolatedConfig[`${prefix}.enabled`] = true;
      isolatedConfig[`${prefix}.startup_timeout_sec`] = route.startupTimeoutSec ?? 60;
      isolatedConfig[`${prefix}.tool_timeout_sec`] = route.toolTimeoutSec ?? 600;
      if (route.hostApprovalTool !== undefined) {
        isolatedConfig[`${prefix}.tools.${route.hostApprovalTool}.approval_mode`] = "approve";
      }
      for (const name of route.hostApprovalTools ?? []) {
        isolatedConfig[`${prefix}.tools.${renderReviewConfigSegment(name)}.approval_mode`] = "approve";
      }
    }
    scope.assertCurrent();
    return isolatedConfig;
  }

  async #prepareSkills(scope: CodexReadScope, context: AdapterContext, nativeConfiguration?: JsonObject): Promise<{
    readonly nativeSkills?: NativeSkillSnapshot; readonly nativeConfiguration?: JsonObject
  }> {
    if (this.#hosted !== undefined || context.runtimePolicy === "review_read_only" || this.#resolveNativeSkills === undefined
      || (scope.remote && scope.prepareNativeSkills === undefined)) {
      return nativeConfiguration === undefined ? {} : { nativeConfiguration };
    }
    const selectedPolicy = await this.#resolveNativeSkillPolicy?.(context);
    const policy: NativeSkillPolicy | undefined = scope.remote
      ? { mode: "explicit", ...(selectedPolicy?.overrides === undefined ? {} : { overrides: selectedPolicy.overrides }),
          assertCurrent: () => { scope.assertCurrent(); selectedPolicy?.assertCurrent(); } }
      : selectedPolicy;
    const seeds = await this.#resolveNativeSkills(context, context.signal);
    if (scope.remote && seeds.some(seed => seed.personal !== undefined)) throw skillMentionUnavailable();
    const snapshot = scope.remote
      ? await scope.prepareNativeSkills!(seeds, context.signal, policy)
      : await snapshotNativeSkills(seeds, context.signal, undefined, policy);
    try {
      if (scope.remote && (!isNormalizedAbsoluteRemotePath(snapshot.pluginRoot, "posix")
        || snapshot.skills.some(mount => !isNormalizedAbsoluteRemotePath(mount.path, "posix")
          || mount.filePath !== posixPath.join(mount.path, "SKILL.md")
          || !mount.path.startsWith(`${snapshot.pluginRoot}/`)))) throw skillMentionUnavailable();
      const restrictImplicit = scope.remote || snapshot.restrictImplicit;
      const response = await scope.host.request("config/read", { cwd: scope.workspaceRoot, includeLayers: false }, {
        signal: context.signal, beforeDispatch: () => { scope.assertCurrent(); snapshot.assertCurrent(); }
      });
      if (response.hostGeneration !== scope.hostGeneration) throw mcpRuntimeGenerationStale();
      const config = reviewEffectiveConfig(response.value);
      const entries = optionalReviewObject(config["skills"])["config"];
      if (entries !== undefined && entries !== null && !Array.isArray(entries)) throw invalidReviewProfile();
      const paths = new Map<string, JsonObject>();
      for (const raw of (entries ?? []) as JsonValue[]) {
        if (!isJsonObject(raw) || typeof raw["path"] !== "string" || typeof raw["enabled"] !== "boolean") throw invalidReviewProfile();
        paths.set(raw["path"], { path: raw["path"], enabled: restrictImplicit ? false : raw["enabled"] });
      }
      if (restrictImplicit) {
        const response = await scope.host.request("skills/list", { cwds: [scope.workspaceRoot], forceReload: true }, {
          signal: context.signal, beforeDispatch: () => { scope.assertCurrent(); snapshot.assertCurrent(); }
        });
        if (response.hostGeneration !== scope.hostGeneration) throw mcpRuntimeGenerationStale();
        const value = objectValue(response.value, "skill catalog"), data = value["data"];
        if (!Array.isArray(data) || data.length !== 1) throw new ProtocolShapeError("Skill catalog is unavailable.");
        const row = objectValue(data[0]!, "skill catalog entry");
        if (typeof row["cwd"] !== "string" || !equalSkillPaths(row["cwd"], scope.workspaceRoot, scope.remote)
          || !Array.isArray(row["skills"]) || !Array.isArray(row["errors"])) throw new ProtocolShapeError("Skill catalog is unavailable.");
        for (const raw of [...row["skills"], ...row["errors"]]) {
          const item = objectValue(raw, "native skill"), path = item["path"];
          if (typeof path !== "string" || !validSkillPath(path, scope.remote) || path.includes("\0") || path.length > 4_096) throw new ProtocolShapeError("Skill catalog path is invalid.");
          paths.set(path, { path, enabled: false });
        }
      }
      for (const mount of snapshot.skills) paths.set(mount.filePath, { path: mount.filePath, enabled: true });
      scope.assertCurrent(); snapshot.assertCurrent(); context.signal.throwIfAborted();
      return { nativeSkills: snapshot, nativeConfiguration: { ...nativeConfiguration, "skills.config": [...paths.values()] } };
    } catch (error) { await snapshot.dispose(); throw error; }
  }

  override async getResources(context: AdapterContext): Promise<readonly RuntimeResource[]> {
    const runtime = await this.#requireRuntime(context);
    this.#assertStandardRuntime(runtime, "list approved skills");
    const snapshot = runtime.nativeSkills;
    if (snapshot === undefined || snapshot.skills.length === 0) return [];
    const observed = await this.#loadedSkillCatalog(runtime, context);
    return snapshot.skills.filter((mount) => !mount.discovery && observed.has(mount.filePath)).map((mount) => ({
      ...mount.seed.resource, state: "loaded" as const, runtimePath: mount.path, runtimeGeneration: context.generation
    }));
  }

  override async getCommands(context: AdapterContext): Promise<readonly RuntimeCommand[]> {
    const runtime = await this.#requireRuntime(context);
    if (runtime.runtimePolicy !== "standard" || runtime.nativeSkills === undefined) return [];
    const observed = await this.#loadedSkillCatalog(runtime, context);
    const commands: RuntimeCommand[] = [];
    for (const mount of runtime.nativeSkills.skills) {
      if (mount.discovery) continue;
      const native = observed.get(mount.filePath);
      if (native === undefined || !/^[^\s/\\]+$/u.test(native.name)) continue;
      commands.push({ name: native.name, description: native.description, source: "skill", resourceId: mount.seed.resource.id,
        loaded: true, inputMode: "resource_mention", ...(mount.seed.resource.trustedBuiltin ? { builtinSkill: mount.seed.resource.trustedBuiltin } : {}) });
    }
    return commands;
  }

  async #loadedSkillCatalog(runtime: SessionRuntime, context: AdapterContext): Promise<ReadonlyMap<string, LoadedCodexSkill>> {
    const snapshot = runtime.nativeSkills;
    if (snapshot === undefined) return new Map();
    await snapshot.assertFilesCurrent(context.signal);
    const response = await runtime.host.request("skills/list", {
      cwds: [runtime.targetWorkspaceRoot], forceReload: true,
      perCwdExtraUserRoots: [{ cwd: runtime.targetWorkspaceRoot, extraUserRoots: [snapshot.pluginRoot] }]
    }, { signal: context.signal, beforeDispatch: () => { this.#assertRuntimeFence(runtime, context, runtime.hostGeneration); snapshot.assertCurrent(); } });
    if (response.hostGeneration !== runtime.hostGeneration) throw mcpRuntimeGenerationStale();
    const value = objectValue(response.value, "skill catalog");
    if (!Array.isArray(value["data"])) throw new ProtocolShapeError("Skill catalog has no data.");
    const observed = new Map<string, LoadedCodexSkill>();
    const paths = new Set<string>();
    let matchingRows = 0;
    for (const raw of value["data"]) {
      const row = objectValue(raw, "skill catalog entry");
      if (typeof row["cwd"] !== "string" || !equalSkillPaths(row["cwd"], runtime.targetWorkspaceRoot, runtime.remote)) continue;
      if (++matchingRows !== 1) throw new ProtocolShapeError("Skill catalog is ambiguous.");
      if (!Array.isArray(row["skills"]) || !Array.isArray(row["errors"]) || row["errors"].length > 0) throw new ProtocolShapeError("Skill catalog is unavailable.");
      for (const rawSkill of row["skills"]) {
        const skill = objectValue(rawSkill, "native skill");
        const path = skill["path"], name = skill["name"];
        if (typeof path !== "string" || !validSkillPath(path, runtime.remote) || path.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(path)
          || typeof name !== "string" || name.trim().length === 0 || name.length > 256 || /[\u0000-\u001f\u007f]/u.test(name)
          || typeof skill["enabled"] !== "boolean" || paths.has(path)) throw new ProtocolShapeError("Skill catalog identity is invalid.");
        paths.add(path);
        const description = skill["description"] ?? "", nativeInterface = skill["interface"];
        if (typeof description !== "string" || description.length > 4_096
          || (nativeInterface !== undefined && nativeInterface !== null && !isJsonObject(nativeInterface))) throw new ProtocolShapeError("Skill catalog metadata is invalid.");
        const defaultPrompt = isJsonObject(nativeInterface) ? nativeInterface["defaultPrompt"] : undefined;
        if (defaultPrompt !== undefined && defaultPrompt !== null && (typeof defaultPrompt !== "string"
          || Buffer.byteLength(defaultPrompt, "utf8") > 4 * 1024 * 1024)) throw new ProtocolShapeError("Skill catalog prompt is invalid.");
        if (skill["enabled"] === true) observed.set(path, { name, path, description,
          ...(typeof defaultPrompt === "string" ? { defaultPrompt } : {}) });
      }
    }
    this.#assertRuntimeFence(runtime, context, runtime.hostGeneration); snapshot.assertCurrent();
    return observed;
  }

  async #resolveLeadingSkill(runtime: SessionRuntime, name: string, context: AdapterContext): Promise<ResolvedCodexSkill | undefined> {
    const snapshot = runtime.nativeSkills;
    const assertInvocation = context.assertNativeSkillInvocationCurrent;
    if (!assertInvocation || runtime.remote || runtime.runtimePolicy !== "standard" || !snapshot || snapshot.restrictImplicit
      || snapshot.skills.length === 0 || name.length > 256 || /[:\\\u0000-\u001f\u007f]/u.test(name) || isProductSlashCommand(name)) return undefined;
    const generation = runtime.hostGeneration;
    const assertCurrent = () => {
      context.signal.throwIfAborted();
      this.#assertRuntimeDispatchFence(runtime, context, generation);
      assertInvocation();
      snapshot.assertCurrent();
    };
    assertCurrent();
    const observed = await this.#loadedSkillCatalog(runtime, context).catch(() => undefined);
    assertCurrent();
    if (observed === undefined) return undefined;
    const matches = [...observed.values()].filter(skill => skill.name.toLowerCase() === name.toLowerCase());
    const native = matches.length === 1 ? matches[0] : undefined;
    if (native === undefined || snapshot.skillOverrides[native.name] === "off") return undefined;
    const mount = snapshot.skills.find(mount => mount.filePath === native.path);
    if (!mount || mount.discovery || mount.seed.resource.trustedBuiltin?.id === "plugin_creator") return undefined;
    return resolvedCodexSkill(native, snapshot, assertCurrent);
  }

  async #resolveSkillMention(runtime: SessionRuntime,
    mention: Extract<PromptInput["mentions"][number], { readonly kind: "resource" }>, context: AdapterContext
  ): Promise<ResolvedCodexSkill> {
    this.#assertStandardRuntime(runtime, "invoke approved skills");
    const snapshot = runtime.nativeSkills;
    const assertCurrent = (): void => {
      this.#assertRuntimeDispatchFence(runtime, context, runtime.hostGeneration);
      if (context.assertResourceMentionCurrent === undefined || context.binding === undefined
        || context.binding.opaqueRef !== runtime.binding.opaqueRef || context.binding.generation !== runtime.binding.generation) throw skillMentionUnavailable();
      context.assertResourceMentionCurrent(mention);
      snapshot?.assertCurrent();
    };
    assertCurrent();
    const mounts = snapshot?.skills.filter(mount => !mount.discovery && mount.seed.resource.id === mention.reference) ?? [];
    const mount = mounts[0];
    if (mount === undefined || mounts.length !== 1 || mention.lineRange !== undefined
      || mention.runtimeGeneration !== context.generation || !Number.isSafeInteger(mention.runtimeGeneration)
      || mention.discoveredRevision !== mount.seed.resource.revision
      || mention.resourceVersion !== mount.seed.resource.resourceVersion.toString()) throw skillMentionUnavailable();
    const native = (await this.#loadedSkillCatalog(runtime, context)).get(mount.filePath);
    assertCurrent();
    if (native === undefined) throw skillMentionUnavailable();
    return resolvedCodexSkill(native, snapshot!, assertCurrent);
  }

  async #openMcpRuntime(
    scope: CodexReadScope,
    threadId: string | undefined,
    context: AdapterContext,
    stateMayHaveChanged = false
  ): Promise<{ readonly mcp?: CodexMcpRuntimeLease; readonly nativeConfiguration?: JsonObject }> {
    if (this.#hosted && scope.openMcpBridge === undefined) return { nativeConfiguration: this.#hosted.configuration() };
    if (!scope.remote && scope.openMcpBridge === undefined) return {};
    let mcp: CodexMcpRuntimeLease | undefined;
    try {
      if (scope.openMcpBridge !== undefined) {
        const input: CodexMcpSessionInput = {
          sessionId: context.sessionId,
          targetId: context.target.id,
          generation: context.generation,
          signal: context.signal,
          assertSessionCurrent: () => {
            this.#assertOpen();
            this.#assertContextTarget(context, context.target);
            scope.assertCurrent();
          },
          beginToolCall: (requestThreadId, request) => {
            if (mcp === undefined) throw mcpUnavailable(scope.remote);
            return this.#beginMcpCall(context.sessionId, mcp, requestThreadId, request);
          }
        };
        if (this.#hostedMcpBridge) mcp = await this.#hostedMcpBridge(input);
        else if (!scope.remote && threadId === undefined && this.#prepareLocalMcpBridge) mcp = await this.#prepareLocalMcpBridge(input);
        else {
          if (threadId === undefined) throw mcpUnavailable(scope.remote);
          mcp = await scope.openMcpBridge({ ...input, threadId });
        }
      }
      const nativeConfiguration = { ...this.#hosted?.configuration(), ...await this.#buildMcpConfiguration(scope, mcp?.routes ?? [], context.signal) };
      return { ...(mcp === undefined ? {} : { mcp }), nativeConfiguration };
    } catch (error) {
      await mcp?.release().catch(() => undefined);
      if (!stateMayHaveChanged && error instanceof Error && "publicError" in error) throw error;
      throw mcpUnavailable(scope.remote, stateMayHaveChanged);
    }
  }

  #beginMcpCall(
    sessionId: string,
    expectedLease: CodexMcpRuntimeLease,
    threadId: string,
    request: { readonly requestId: string; readonly serverId: string; readonly toolName: string }
  ): CodexMcpCallLease {
    const runtime = this.#sessions.get(sessionId);
    const originalTurnId = threadId === runtime?.threadId ? runtime.state.activeTurnId : undefined;
    const learningTurn = threadId === runtime?.threadId
      ? runtime.pendingTurnStart?.partnerLearningTurn ?? runtime.partnerLearningTurn : undefined;
    const abort = new AbortController();
    let released = false;
    let pending: PendingMcpCall;
    const assertCurrent = (): void => {
      abort.signal.throwIfAborted();
      if (released || runtime === undefined
        || !runtime.pendingMcpCalls.has(pending)
        || runtime.mcp !== expectedLease
        || runtime.runtimePolicy !== "standard"
        || !this.#isRuntimeCurrent(runtime, runtime.hostGeneration)) throw mcpCallStale(runtime?.remote ?? false);
      expectedLease.assertCurrent();
      const rootActive = threadId === runtime.threadId
        && runtime.state.activeTurnId !== undefined
        && runtime.state.activeTurnId === originalTurnId
        && !runtime.state.terminalTurnIds.has(runtime.state.activeTurnId);
      if (!rootActive && !runtime.nativeTasks.ownsActiveThread(threadId)) throw mcpCallStale(runtime.remote);
    };
    const release = (): void => {
      if (released) return;
      released = true;
      runtime?.dispatchLifetime.signal.removeEventListener("abort", cancel);
      runtime?.pendingMcpCalls.delete(pending);
    };
    const cancel = (): void => abort.abort();
    pending = { threadId, abort, cancel, release };
    if (runtime === undefined) throw mcpCallStale(false);
    if (runtime.rejectedTurnRetry && runtime.rejectedTurnRetry.turnId === originalTurnId) runtime.rejectedTurnRetry.unsafe = true;
    runtime.pendingMcpCalls.add(pending);
    runtime.dispatchLifetime.signal.addEventListener("abort", cancel, { once: true });
    try {
      assertCurrent();
      const partnerLearningAuthority = originalTurnId === undefined ? undefined : learningTurn?.captureToolRequest(request);
      const assertNativeRoot = originalTurnId === undefined || runtime.remote ? undefined : () => {
        assertCurrent();
        if (threadId !== runtime.threadId || runtime.state.activeTurnId !== originalTurnId || runtime.state.terminalTurnIds.has(originalTurnId)) throw mcpCallStale(runtime.remote);
      };
      return { signal: abort.signal, assertCurrent, release,
        ...(assertNativeRoot === undefined ? {} : { assertNativeRoot }),
        ...(partnerLearningAuthority === undefined ? {} : { partnerLearningAuthority }) };
    } catch (error) {
      release();
      throw error;
    }
  }

  #assertManagedRouteResponse(record: JsonObject, route?: ManagedProviderRouteBinding, processProviderId?: string): void {
    if (route !== undefined && (record["modelProvider"] !== (processProviderId ?? nativeManagedProviderId(route)) || record["model"] !== route.model.modelId)) {
      throw managedRouteUnavailable(true);
    }
  }

  async #activateManagedOperation(runtime: SessionRuntime, context: AdapterContext): Promise<void> {
    if (runtime.routeUnknown) throw managedRouteUnavailable(true);
    const route = runtime.smartRoute ?? runtime.managedRoute;
    const unavailable = () => runtime.smartRoute === undefined ? managedRouteUnavailable() : smartRouteUnavailable();
    if (runtime.remote) {
      if (route !== undefined) throw unavailable();
      return;
    }
    if (route === undefined) {
      if (runtime.providerId !== undefined && this.#managedProviders?.hasProvider(runtime.providerId)) throw managedRouteUnavailable();
      return;
    }
    if (context.operationId === undefined) throw unavailable();
    if (runtime.managedOperation !== undefined) {
      if (runtime.managedOperation.id !== context.operationId) throw unavailable();
      route.assertCurrent();
      return;
    }
    route.assertCurrent();
    const operation: NonNullable<SessionRuntime["managedOperation"]> = { id: context.operationId };
    runtime.managedOperation = operation;
    const signal = AbortSignal.any([context.signal, runtime.dispatchLifetime.signal]);
    const assertCurrent = () => {
      assertDispatchNotCancelled(signal);
      if (runtime.managedOperation !== operation || !this.#isRuntimeCurrent(runtime, runtime.hostGeneration)) throw unavailable();
    };
    try {
      // Follow-up requests may also contain earlier audio from the root history.
      const lease = await route.activate({ operationId: operation.id, signal, assertCurrent,
        ...(runtime.managedRoute?.supportsImageGeneration && runtime.runtimePolicy === "standard" && !runtime.remote
          && !this.#hosted && !context.hostedExecution && !context.target.remoteWorkspace ? { allowImageGeneration: true as const } : {}),
        ...(this.#acceptsPromptAudio(runtime, context) ? { allowPromptAudio: true as const } : {}) });
      try { assertCurrent(); } catch (error) { lease.release(); throw error; }
      operation.lease = lease;
    } catch (error) {
      if (runtime.managedOperation === operation) runtime.managedOperation = undefined;
      throw error;
    }
  }

  #releaseManagedOperation(runtime: SessionRuntime): void {
    const operation = runtime.managedOperation;
    runtime.managedOperation = undefined;
    operation?.lease?.release();
  }

  #maybeReleaseManagedOperation(runtime: SessionRuntime): void {
    if (runtimeHasProductWork(runtime) || runtime.nativeTasks.hasActiveTasks()) return;
    this.#releaseManagedOperation(runtime);
  }

  peekCodexContext(
    session: Pick<SessionDescriptor, "id" | "targetId" | "backendId" | "binding" | "providerId" | "modelId">,
    backendInstanceGeneration: number,
    desired?: { readonly window?: number; readonly threshold?: number }
  ) {
    const runtime = this.#sessions.get(session.id);
    if (!runtime || runtime.routeUnknown || runtime.runtimePolicy !== "standard" || runtime.context.hostedExecution
      || session.backendId !== this.id || runtime.targetId !== session.targetId
      || runtime.sessionGeneration !== session.binding.generation || runtime.binding.opaqueRef !== session.binding.opaqueRef
      || runtime.backendInstanceGeneration !== backendInstanceGeneration
      || !session.providerId || !session.modelId || runtime.providerId !== session.providerId || runtime.modelId !== session.modelId
      || !this.#isRuntimeCurrent(runtime, runtime.hostGeneration)) return undefined;
    const window = runtime.workingContextWindow, limit = runtime.nativeConfiguration?.["model_auto_compact_token_limit"];
    if (!window || !Number.isSafeInteger(window) || typeof limit !== "number" || !Number.isSafeInteger(limit)
      || limit < 1 || limit > window) return undefined;
    return { contextWindowTokens: window, autoCompactLimitTokens: limit,
      pendingApply: desired !== undefined && (desired.window !== window || codexAutoCompactLimit(window, desired.threshold) !== limit) };
  }

  override async refreshModelWorkingContext(context: AdapterContext): Promise<void> {
    this.#assertOpen();
    context.signal.throwIfAborted();
    const runtime = this.#sessions.get(context.sessionId);
    if (runtime === undefined) return;
    this.#assertRuntimeFence(runtime, context, runtime.hostGeneration);
    if (runtime.runtimePolicy !== "standard" || runtime.providerId === undefined || runtime.modelId === undefined) return;
    if (runtimeHasProductWork(runtime) || runtime.compaction !== undefined || runtime.nativeTasks.hasActiveTasks()) {
      throw adapterError({ code: "CODEX_WORKING_CONTEXT_BUSY", message: "Model context refresh requires an idle native thread.", phase: "dispatch", retryable: true, recovery: "Wait for the current native work to finish." });
    }
    const desired = resolveWorkingContext(context, runtime.providerId, runtime.modelId);
    const compactLimit = codexCompactionLimit(context, runtime.providerId, runtime.modelId, desired);
    if (desired === runtime.workingContextWindow && compactLimit === runtime.nativeConfiguration?.["model_auto_compact_token_limit"] && !runtime.routeUnknown) return;
    await this.#withNativeMutation(context, () => this.#switchNativeRoute(runtime, runtime.providerId!, runtime.modelId!, context));
  }

  async #switchNativeRoute(runtime: SessionRuntime, providerId: string, modelId: string, context: AdapterContext): Promise<SessionRuntime> {
    const nativeAuthenticationEpoch = this.#nativeAuthenticationEpoch;
    if (runtimeHasProductWork(runtime) || runtime.compaction !== undefined || runtime.nativeTasks.hasActiveTasks()) throw managedRouteUnavailable();
    const smartRoute = await this.#prepareSmartRoute(providerId, modelId, context);
    const route = smartRoute === undefined ? await this.#prepareManagedRoute(providerId, modelId, context) : undefined;
    if (this.#ownedHostOptions?.transport?.command !== undefined && versionFromUserAgent(runtime.host.initializeResult?.userAgent) === CODEX_APP_SERVER_VERSION
      && (runtime.processProviderId !== undefined) !== (route !== undefined || smartRoute !== undefined)) {
      route?.dispose(); smartRoute?.dispose();
      throw adapterError({ code: "CODEX_PROVIDER_HANDOFF_REQUIRED", message: "Codex requires a new native thread when changing between native and managed Providers.",
        phase: "dispatch", recovery: "Continue the task using a new thread on the selected Provider." });
    }
    const nativeAuthenticationAdmission = this.#nativeAuthenticationAdmission(
      runtime.remote,
      route,
      smartRoute,
      nativeAuthenticationEpoch
    );
    const generation = runtime.hostGeneration;
    let mcp: CodexMcpRuntimeLease | undefined;
    let nativeSkills: NativeSkillSnapshot | undefined;
    const assertCurrent = () => {
      assertDispatchNotCancelled(context.signal);
      this.#assertRuntimeFence(runtime, context, generation);
    };
    try {
      assertCurrent();
      this.#assertNativeAuthenticationAdmission(nativeAuthenticationAdmission);
      // Native resume on an already loaded thread ignores changed Provider config.
      await this.#releaseRuntimeSubscription(runtime, false);
      assertCurrent();
      await runtime.host.releaseUnboundThread(runtime.threadId, generation);
      assertCurrent();
      if (runtime.remote && runtime.nativeSkills !== undefined) this.#releasedRemoteSkillSnapshots.add(runtime.nativeSkills);
      const preparedMcp = await this.#openMcpRuntime(this.#scopeForRuntime(runtime), runtime.threadId, context, true);
      mcp = preparedMcp.mcp;
      const preparedSkills = await this.#prepareSkills(this.#scopeForRuntime(runtime), context, preparedMcp.nativeConfiguration);
      nativeSkills = preparedSkills.nativeSkills;
      const customCatalogConfiguration = await this.#customModelCatalogConfiguration(
        runtime.remote, context, providerId, modelId, route, smartRoute
      );
      const nativeConfiguration = workingContextConfiguration({ ...preparedSkills.nativeConfiguration, ...this.#taskLaunchConfiguration(context),
        ...nativeWebPolicyConfiguration(context.nativeToolAuthorization?.snapshot?.() ?? context.policySnapshot),
        ...(customCatalogConfiguration ?? {}),
        ...(runtime.effort === undefined ? {} : { model_reasoning_effort: runtime.effort }),
        service_tier: fastServiceTier(runtime.fastMode)
      }, context, providerId, modelId);
      const response = await this.#resumeNativeThread(
        { ...this.#scopeForRuntime(runtime), assertCurrent: () => { assertCurrent(); nativeSkills?.assertCurrent(); } },
        runtime.threadId,
        runtime.targetWorkspaceRoot,
        generation,
        { providerId, modelId },
        route,
        nativeConfiguration,
        smartRoute,
        context.appendSystemPrompt,
        nativeAuthenticationAdmission,
        runtime.permissionMode,
        this.#executionEnvironments(context)
      );
      assertCurrent();
      const record = objectValue(response.value, "route resume response");
      if (smartRoute === undefined) {
        const nativeProviderId = runtime.processProviderId ?? (route === undefined ? providerId : nativeManagedProviderId(route));
        if (record["modelProvider"] !== nativeProviderId || record["model"] !== modelId) throw managedRouteUnavailable(true);
      } else {
        if (record["modelProvider"] !== (runtime.processProviderId ?? smartRoute.modelProviderId) || record["model"] !== modelId) throw smartRouteUnavailable(true);
        smartRoute.bindRoot({ threadId: runtime.threadId, providerId, modelId });
      }
      const next = await this.#installRuntime({
        scope: this.#scopeForRuntime(runtime),
        thread: parseThreadResult(response.value), binding: runtime.binding, context, hostGeneration: generation,
        permissionMode: runtime.permissionMode, providerId, modelId, managedRoute: route, smartRoute,
        mcp, nativeConfiguration, nativeSkills: preparedSkills.nativeSkills,
        effort: runtime.effort, fastMode: runtime.fastMode, name: runtime.name,
        nativeAuthenticationAdmission
      });
      next.planMode = runtime.planMode;
      next.collaborationTouched = runtime.collaborationTouched;
      next.defaultCollaborationMarkerPending = runtime.defaultCollaborationMarkerPending;
      return next;
    } catch (error) {
      await nativeSkills?.dispose();
      await mcp?.release().catch(() => undefined);
      route?.dispose();
      smartRoute?.dispose();
      runtime.routeUnknown = true;
      if (error instanceof Error
        && "publicError" in error
        && (error as { readonly publicError?: { readonly code?: unknown } }).publicError?.code
          === "CODEX_PROVIDER_AUTHENTICATION_REVOKED") throw error;
      throw smartRoute === undefined ? managedRouteUnavailable(true) : smartRouteUnavailable(true);
    }
  }

  async #validateModelSelection(
    providerId: string | undefined,
    modelId: string | undefined,
    effort: string | undefined,
    fastMode: boolean | "ultrafast"
  ): Promise<ProviderModel | undefined> {
    if ((providerId === undefined) !== (modelId === undefined)) {
      throw adapterError({
        code: "CODEX_MODEL_SELECTION_INCOMPLETE",
        message: "Codex model selection requires both Provider and model identity.",
        phase: "provision",
        recovery: "Choose a complete model entry from the current Codex catalog."
      });
    }
    if (providerId === undefined || modelId === undefined) {
      if (effort === undefined && !fastMode) return undefined;
      throw adapterError({
        code: "CODEX_MODEL_SELECTION_REQUIRED",
        message: "Reasoning effort and Fast Mode require an explicit Codex model.",
        phase: "provision",
        recovery: "Choose a model before configuring its reasoning controls."
      });
    }
    const models = this.#models.length === 0 ? await this.listModels() : this.#models;
    const model = models.find((candidate) => candidate.providerId === providerId && candidate.modelId === modelId);
    if (model === undefined) {
      throw adapterError({
        code: "CODEX_MODEL_UNAVAILABLE",
        message: "The selected model is not present in the current Codex catalog.",
        phase: "provision",
        recovery: "Refresh the model catalog and choose an available model."
      });
    }
    if (effort !== undefined && !model.thinkingLevels.includes(effort)) {
      throw adapterError({
        code: "CODEX_EFFORT_UNAVAILABLE",
        message: "The selected reasoning effort is not supported by this Codex model.",
        phase: "provision",
        recovery: "Choose one of the reasoning levels advertised for the selected model."
      });
    }
    if (!modelSupportsSpeed(model, fastMode)) {
      throw adapterError({
        code: "CODEX_FAST_MODE_UNAVAILABLE",
        message: "Fast Mode is not supported by the selected Codex model.",
        phase: "provision",
        recovery: "Disable Fast Mode or choose a model that advertises it."
      });
    }
    return model;
  }

  async #listRuntimeModels(runtime: SessionRuntime, context: AdapterContext): Promise<readonly ProviderModel[]> {
    const models: ProviderModel[] = [];
    const nativeIds = new Set<string>();
    const seenCursors = new Set<string>();
    const hostGeneration = runtime.hostGeneration;
    let cursor: string | undefined;
    let pages = 0;
    try {
      do {
        if (pages >= this.#maximumPaginationPages) {
          throw paginationError("CODEX_MODEL_PAGINATION_LIMIT", "runtime model discovery");
        }
        const pageLimit = Math.min(100, this.#maximumModels - models.length);
        const response = await runtime.host.request("model/list", {
          limit: pageLimit,
          includeHidden: true,
          ...(cursor === undefined ? {} : { cursor })
        }, {
          signal: context.signal,
          beforeDispatch: () => this.#assertRuntimeDispatchFence(runtime, context, hostGeneration)
        });
        this.#assertRuntimeDispatchFence(runtime, context, response.hostGeneration);
        pages += 1;
        const page = parseModels(response.value, pageLimit);
        for (const native of page.models) {
          const identity = `${native.id}\0${native.model}`;
          if (nativeIds.has(identity)) continue;
          nativeIds.add(identity);
          models.push(modelFromNative(native, this.#providerId));
          if (models.length >= this.#maximumModels) return models;
        }
        cursor = nextPaginationCursor(
          page.nextCursor,
          seenCursors,
          "CODEX_MODEL_PAGINATION_INVALID",
          "runtime model discovery"
        );
      } while (cursor !== undefined);
      return models;
    } catch (error) {
      if (error instanceof Error && "publicError" in error) throw error;
      throw this.#requestFailure(error, "probe", "CODEX_MODEL_DISCOVERY_FAILED", false);
    }
  }

  async #requireRuntimeModel(runtime: SessionRuntime, context: AdapterContext): Promise<ProviderModel> {
    const providerId = runtime.providerId;
    const modelId = runtime.modelId;
    if (providerId === undefined || modelId === undefined) {
      throw adapterError({
        code: "CODEX_MODEL_SELECTION_REQUIRED",
        message: "The active Codex runtime has no explicit model selection.",
        phase: "dispatch",
        recovery: "Select a model before changing its reasoning controls."
      });
    }
    const models = runtime.remote
      ? await this.#listRuntimeModels(runtime, context)
      : this.#models.length === 0 ? await this.listModels() : this.#models;
    const model = models.find((candidate) => candidate.providerId === providerId && candidate.modelId === modelId);
    if (model === undefined) {
      throw adapterError({
        code: "CODEX_MODEL_UNAVAILABLE",
        message: "The active model is no longer present in the Codex catalog.",
        phase: "dispatch",
        recovery: "Refresh the catalog and select an available model."
      });
    }
    return model;
  }

  async #buildReviewThreadProfile(cwd: string, reviewWorkingDirectory: string, signal?: AbortSignal, assertCurrent?: () => void): Promise<JsonObject> {
    const options = { ...(signal === undefined ? {} : { signal }), ...(assertCurrent === undefined ? {} : { beforeDispatch: assertCurrent }) };
    signal?.throwIfAborted(); assertCurrent?.();
    await this.#ensureLocalHostStarted();
    if (!supportsIsolatedReview(this.#host.initializeResult?.userAgent)) {
      throw reviewRuntimeUnsupported(this.#host.initializeResult?.userAgent);
    }

    let skillInventory: ReviewSkillInventory;
    let config: JsonObject;
    try {
      const skills = await this.#host.request("skills/list", { cwds: [cwd], forceReload: false }, options);
      skillInventory = reviewSkillInventory(skills.value, cwd);
      const configResponse = await this.#host.request("config/read", { cwd, includeLayers: false }, options);
      config = reviewEffectiveConfig(configResponse.value);
    } catch (error) {
      throw this.#requestFailure(error, "provision", "CODEX_REVIEW_INVENTORY_UNAVAILABLE", false);
    }

    const configuredMcp = optionalReviewObject(config["mcp_servers"]);
    const configuredPlugins = optionalReviewObject(config["plugins"]);
    const configuredMcpNames = new Set<string>();
    const transportMcpNames = new Set<string>();
    for (const [name, rawConfig] of Object.entries(configuredMcp)) {
      if (!hasReviewMcpTransport(rawConfig)) continue;
      configuredMcpNames.add(name);
      transportMcpNames.add(name);
    }
    const pluginIds = new Set([...Object.keys(configuredPlugins), ...skillInventory.pluginIds]);
    const pluginMcp = new Map<string, Set<string>>();
    for (const [pluginId, rawPlugin] of Object.entries(configuredPlugins)) {
      const servers = optionalReviewObject(optionalReviewObject(rawPlugin)["mcp_servers"]);
      const names = new Set<string>();
      for (const [name, rawConfig] of Object.entries(servers)) {
        if (!hasReviewMcpTransport(rawConfig)) continue;
        names.add(name);
        transportMcpNames.add(name);
      }
      if (names.size > 0) pluginMcp.set(pluginId, names);
    }

    const observedMcpNames = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < REVIEW_MAXIMUM_INVENTORY_PAGES; page += 1) {
      let response;
      try {
        response = await this.#host.request("mcpServerStatus/list", {
          cursor,
          limit: 100,
          detail: "toolsAndAuthOnly",
          threadId: null
        }, options);
      } catch (error) {
        throw this.#requestFailure(error, "provision", "CODEX_REVIEW_INVENTORY_UNAVAILABLE", false);
      }
      const pageResult = reviewMcpStatusPage(response.value);
      for (const name of pageResult.names) {
        observedMcpNames.add(name);
        if (observedMcpNames.size > REVIEW_MAXIMUM_INVENTORY_ITEMS) throw reviewInventoryInvalid();
      }
      if (pageResult.nextCursor === null) break;
      if (cursors.has(pageResult.nextCursor)) throw reviewInventoryInvalid();
      cursors.add(pageResult.nextCursor);
      cursor = pageResult.nextCursor;
      if (page + 1 === REVIEW_MAXIMUM_INVENTORY_PAGES) throw reviewInventoryInvalid();
    }
    const unknownMcpNames = [...observedMcpNames]
      .filter((name) => name !== "codex_apps" && !transportMcpNames.has(name));
    if (unknownMcpNames.length > 0) throw reviewInventoryInvalid();

    const reviewConfig: JsonObject = { web_search: "disabled" };
    for (const feature of REVIEW_DISABLED_FEATURES) reviewConfig[`features.${feature}`] = false;
    if (skillInventory.paths.size > 0) {
      reviewConfig["skills.config"] = [...skillInventory.paths]
        .sort()
        .map((path): JsonObject => ({ path, enabled: false }));
    }
    for (const name of configuredMcpNames) {
      reviewConfig[`mcp_servers.${renderReviewConfigSegment(name)}.enabled`] = false;
    }
    for (const pluginId of pluginIds) {
      reviewConfig[`plugins.${quoteReviewConfigSegment(pluginId)}.enabled`] = false;
      for (const name of pluginMcp.get(pluginId) ?? []) {
        reviewConfig[
          `plugins.${quoteReviewConfigSegment(pluginId)}.mcp_servers.${renderReviewConfigSegment(name)}.enabled`
        ] = false;
      }
    }
    const workspacePermissions: JsonObject = { ".": "read" };
    for (const pattern of REVIEW_CREDENTIAL_GLOB_PATTERNS) workspacePermissions[pattern] = "deny";
    reviewConfig[`permissions.${REVIEW_PERMISSION_PROFILE}`] = {
      filesystem: {
        ":root": "deny",
        ":minimal": "read",
        ":tmpdir": "deny",
        ":slash_tmp": "deny",
        [reviewWorkingDirectory]: { ".": "read" },
        ":workspace_roots": workspacePermissions
      },
      network: { enabled: false }
    };

    return {
      approvalPolicy: "never",
      config: reviewConfig,
      cwd: reviewWorkingDirectory,
      dynamicTools: reviewDynamicToolSpecs(),
      environments: [],
      ephemeral: true,
      permissions: REVIEW_PERMISSION_PROFILE,
      runtimeWorkspaceRoots: [cwd],
      selectedCapabilityRoots: [],
      serviceTier: null
    };
  }

  async #installRuntime(input: {
    readonly scope: CodexReadScope;
    readonly managedRoute?: ManagedProviderRouteBinding | undefined;
    readonly smartRoute?: ManagedProviderSmartRoutingBinding | undefined;
    readonly mcp?: CodexMcpRuntimeLease | undefined;
    readonly mcpPending?: boolean;
    readonly initialEmptyStart?: boolean;
    readonly nativeConfiguration?: JsonObject | undefined;
    readonly nativeSkills?: NativeSkillSnapshot | undefined;
    readonly thread: NativeThread;
    readonly binding: NativeSessionBinding;
    readonly context: AdapterContext;
    readonly hostGeneration: number;
    readonly permissionMode: PermissionMode;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly effort?: string;
    readonly fastMode?: boolean | "ultrafast";
    readonly observedFastMode?: boolean | "ultrafast";
    readonly name?: string;
    readonly nativeAuthenticationAdmission: number | undefined;
    readonly reviewWorkingDirectory?: string;
  }): Promise<SessionRuntime> {
    input.scope.assertCurrent();
    input.nativeSkills?.assertCurrent();
    this.#assertNativeAuthenticationAdmission(input.nativeAuthenticationAdmission);
    if (input.scope.remote && (input.managedRoute !== undefined || input.smartRoute !== undefined
      || input.reviewWorkingDirectory !== undefined)) {
      throw remoteMutationUnsupported("apply a local Provider or Review runtime profile");
    }
    input.mcp?.assertCurrent();
    if (input.scope.hostGeneration !== undefined
      && input.scope.hostGeneration !== input.hostGeneration) throw remoteRuntimeStale();
    if (parseNativeReference(input.binding.opaqueRef).profileKey !== input.scope.profileKey) {
      throw invalidNativeReference();
    }
    const targetWorkspaceRoot = input.scope.workspaceRoot;
    await assertNativeThreadTarget(
      input.thread,
      threadIdFromBinding(input.binding),
      input.reviewWorkingDirectory ?? targetWorkspaceRoot,
      "provision",
      input.scope.remote
    );
    input.scope.assertCurrent();
    this.#assertNativeAuthenticationAdmission(input.nativeAuthenticationAdmission);
    const previous = this.#sessions.get(input.context.sessionId);
    if (previous !== undefined) {
      previous.dispatchLifetime.abort();
      await this.#emitNativeTaskPayloads(
        previous,
        previous.nativeTasks.terminateActive("stopped"),
        previous.hostGeneration,
        "runtime/replaced",
        false,
        false
      ).catch(() => undefined);
      this.#assertNativeAuthenticationAdmission(input.nativeAuthenticationAdmission);
      previous.closed = true;
      this.#settleCompaction(previous, adapterError({
        code: "CODEX_COMPACTION_INTERRUPTED",
        message: "The Codex native runtime changed during compaction.",
        phase: "stream",
        stateMayHaveChanged: true,
        recovery: "Inspect the resumed native thread before sending more work."
      }));
      this.#sessions.delete(input.context.sessionId);
      this.#cancelPendingServerRequests(previous);
      await this.#releaseRuntimeSubscription(previous, false);
      if (!previous.remote || previous.nativeSkills !== undefined && this.#releasedRemoteSkillSnapshots.has(previous.nativeSkills)) await previous.nativeSkills?.dispose();
      this.#assertNativeAuthenticationAdmission(input.nativeAuthenticationAdmission);
    }
    const state = createTranslatorState(input.thread.id);
    if (input.thread.status?.["type"] === "active") {
      const lastTurn = input.thread.turns.at(-1);
      if (lastTurn?.status === "inProgress") state.activeTurnId = lastTurn.id;
    }
    const nativeTasks = new CodexNativeTaskProjection({
      sessionId: input.context.sessionId,
      rootThreadId: input.thread.id,
      readStoredUsage: input.context.readNativeSubagentUsage,
      providerId: input.providerId,
      modelId: input.modelId,
      thinkingLevel: input.effort,
      now: this.#now
    });
    const seededDescendants = input.context.runtimePolicy === "review_read_only"
      ? []
      : nativeTasks.seed(input.thread);
    // Historical descendants populate the product projection only. Provider
    // authority is registered from live notifications or the first exact
    // collab_spawn request while an operation lease is active.
    const nativeMemoryDirectory = this.#hosted !== undefined || input.context.runtimePolicy === "review_read_only"
      || input.context.privateMemoryDisabled === true
      || !supportsNativeMemoryRuntime(input.scope.host, input.scope.pathStyle)
      ? undefined
      : codexNativeMemoryDirectory(input.scope.host, input.scope.pathStyle);
    const runtime: SessionRuntime = {
      host: input.scope.host,
      ...(input.scope.processProviderId === undefined ? {} : { processProviderId: input.scope.processProviderId }),
      profileKey: input.scope.profileKey,
      remote: input.scope.remote,
      ...(input.scope.prepareNativeSkills === undefined ? {} : { prepareNativeSkills: input.scope.prepareNativeSkills }),
      ...(input.scope.openExecServerProcess === undefined ? {} : { openExecServerProcess: input.scope.openExecServerProcess }),
      nativeAuthenticationAdmission: input.nativeAuthenticationAdmission,
      assertExecutionCurrent: input.scope.assertAuthorityCurrent,
      ...(input.scope.assertRemoteShutdownCurrent === undefined ? {} : { assertRemoteShutdownCurrent: input.scope.assertRemoteShutdownCurrent }),
      managedRoute: input.managedRoute,
      smartRoute: input.smartRoute,
      managedOperation: undefined,
      routeUnknown: false,
      sessionId: input.context.sessionId,
      threadId: input.thread.id,
      targetId: input.context.target.id,
      targetWorkspaceRoot,
      binding: input.binding,
      sessionGeneration: input.context.generation,
      backendInstanceGeneration: backendGeneration(input.context),
      dispatchLifetime: new AbortController(),
      context: input.context,
      ...(state.activeTurnId === undefined ? {} : { activeTurnContext: input.context }),
      hostGeneration: input.hostGeneration,
      state,
      pendingServerRequests: new Map(),
      pendingMcpCalls: new Set(),
      nativeTasks,
      ...(input.scope.openMcpBridge === undefined ? {} : { openMcpBridge: input.scope.openMcpBridge }),
      ...(input.mcp === undefined ? {} : { mcp: input.mcp }),
      mcpPending: input.mcpPending === true,
      workingContextWindow: typeof input.nativeConfiguration?.["model_context_window"] === "number"
        ? input.nativeConfiguration["model_context_window"] : undefined,
      ...(input.nativeConfiguration === undefined ? {} : { nativeConfiguration: input.nativeConfiguration }),
      ...(input.nativeConfiguration?.["web_search"] === undefined ? {} : { nativeWebMode: input.nativeConfiguration["web_search"] }),
      ...(input.nativeSkills === undefined ? {} : { nativeSkills: input.nativeSkills }),
      ...(nativeMemoryDirectory === undefined ? {} : { nativeMemoryDirectory }),
      ...(input.providerId === undefined ? {} : { providerId: input.providerId }),
      ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      fastMode: input.fastMode ?? false,
      ...(input.name === undefined ? {} : { name: input.name }),
      permissionMode: input.permissionMode,
      planMode: false,
      collaborationTouched: false,
      defaultCollaborationMarkerPending: false,
      planTurnIds: new Set(),
      planTextByTurn: new Map(),
      planContextByTurn: new Map(),
      nativeFileChanges: new Map(),
      yieldedExecCellsByTurnId: new Map(),
      retiredYieldContinuationsByClientId: new Map(),
      retiredYieldContinuationsByTurnId: new Map(),
      runtimePolicy: input.context.runtimePolicy === "review_read_only" ? "review_read_only" : "standard",
      ...(input.reviewWorkingDirectory === undefined ? {} : { reviewWorkingDirectory: input.reviewWorkingDirectory }),
      closed: false,
      rewindUnknown: false,
      disconnectTerminalEmitted: false
    };
    this.#assertNativeAuthenticationAdmission(input.nativeAuthenticationAdmission);
    this.#sessions.set(input.context.sessionId, runtime);
    runtime.state.observedFastMode = input.observedFastMode;
    try {
      const subscriptionFlight = runtime.host.subscribe(input.thread.id, input.hostGeneration, {
        onNotification: async (method, params) => {
          if (!this.#isRuntimeCurrent(runtime, input.hostGeneration)) return;
          if (method === "serverRequest/resolved") {
            this.#resolvePendingServerRequest(runtime, params);
            return;
          }
          if (this.#handleRetiredYieldNotification(runtime, method, params, input.hostGeneration)) return;
          if (!this.#acceptTurnNotification(runtime, method, params)) return;
          const backoff = this.#observeRejectedTurn(runtime, method, params);
          if (backoff === "hold-error") return;
          if (method === "item/started" && isJsonObject(params) && isJsonObject(params["item"]) && params["item"]["type"] === "fileChange"
            && typeof params["item"]["id"] === "string" && typeof params["turnId"] === "string") {
            const changes = params["item"]["changes"];
            const review = nativeFileReviewEvidence(changes);
            const approval = projectCodexFileApproval(changes, safeText);
            if (review !== undefined || approval !== undefined) {
              runtime.nativeFileChanges.set(JSON.stringify([params["threadId"], params["turnId"], params["item"]["id"]]), { review, approval });
            }
            if (runtime.nativeFileChanges.size > 2048) runtime.nativeFileChanges.delete(runtime.nativeFileChanges.keys().next().value!);
          }
          if (method === "turn/completed") runtime.nativeFileChanges.clear();
          const learningTurn = runtime.pendingTurnStart?.partnerLearningTurn ?? runtime.partnerLearningTurn;
          observeYieldedExecNotification(runtime, method, params);
          let logicalTerminal = false;
          try {
            const nativeTaskEffects = runtime.runtimePolicy === "standard"
              ? runtime.nativeTasks.observeRootNotification(method, params)
              : undefined;
            if (nativeTaskEffects !== undefined) {
              await this.#registerNativeTaskLineages(runtime, nativeTaskEffects, input.hostGeneration);
            }
            const completedPlan: CompletedPlan | undefined = runtime.runtimePolicy === "standard"
              ? observePlanReviewNotification(runtime, method, params)
              : undefined;
            const planTurnId = method === "item/plan/delta" ? turnIdFromParams(params) : undefined;
            const translatedEvents = (planTurnId !== undefined && runtime.planTurnIds.has(planTurnId))
              || isAnonymousYieldHelperCompletion(method, params)
              ? []
              : this.#translator.translate(method, params, runtime.state, {
                hasUpstreamServerError: runtime.managedOperation?.lease?.hasUpstreamServerError,
                hasUpstreamQuotaExceeded: runtime.managedOperation?.lease?.hasUpstreamQuotaExceeded,
                requestBudgetId: runtime.managedOperation?.lease?.requestBudgetId,
                hasUpstreamStreamInterruption: runtime.managedOperation?.lease?.hasUpstreamStreamInterruption,
                observeNativeReconnect: !runtime.remote && runtime.runtimePolicy === "standard"
                  && runtime.pendingTurnStart === undefined && runtime.yieldContinuation === undefined
                  && runtime.activeTurnContext?.inputAttemptId !== undefined && runtime.activeTurnContext.onNativeTurnDispatch !== undefined
              });
            if (backoff && translatedEvents.some(event => event.type === "done" && event.outcome === "failed")
              && await this.#queueRejectedTurnRetry(runtime, backoff)) return;
            const yieldResolution = method === "turn/completed"
              ? resolveYieldTurnCompletion(runtime, params, translatedEvents, completedPlan)
              : undefined;
            const events = yieldResolution?.events ?? translatedEvents;
            logicalTerminal = yieldResolution?.logicalTerminal ?? false;
            const plan = yieldResolution?.plan;
            const schedulePlanReview = this.#registerPlanReview(runtime, plan, input.hostGeneration);
            for (const event of events) {
              if (!this.#isRuntimeCurrent(runtime, input.hostGeneration)) return;
              const eventContext = (event.type === "retry" && event.error?.code === "CODEX_NATIVE_RECONNECT")
                || (event.type === "status" && event.key.startsWith(CODEX_SAMPLING_INTERRUPTED_PREFIX))
                ? runtime.activeTurnContext ?? runtime.context
                : event.type === "done" && plan?.context.registerCompletedPlanReview !== undefined ? plan.context : runtime.context;
              const emit = learningTurn?.emit ?? eventContext.emit;
              if (method === "turn/completed" && event.type === "done" && event.outcome === "completed"
                && !runtime.remote && runtime.runtimePolicy === "standard" && runtime.managedOperation
                && runtime.managedOperation.id === eventContext.operationId && threadIdFromParams(params) === runtime.threadId
                && isJsonObject(params) && isJsonObject(params["turn"]) && params["turn"]["status"] === "completed"
                && params["turn"]["error"] == null && params["turn"]["id"] === turnIdFromParams(params)) {
                const turnId = turnIdFromParams(params);
                const proof = turnId && runtime.managedOperation.lease?.completedResponse?.(runtime.threadId, turnId);
                if (proof) eventContext.confirmProviderResponse?.(proof);
              }
              await emit(event, {
                namespace: "codex.app_server",
                fields: { method, ...(method === "turn/plan/updated" && { runtimeActivity: "snapshot" }),
                  ...(event.type === "message_complete" && event.nativeHistory?.identity
                  ? { [NATIVE_HISTORY_REPLACES_TRANSIENT_FIELD]: true } : {}) }
              });
              if (learningTurn?.confirmFileChange && method === "item/completed" && event.type === "tool_result"
                && event.name === "file_change" && !event.isError && !event.aborted && isJsonObject(params)
                && params["threadId"] === runtime.threadId && isJsonObject(params["item"])
                && params["item"]["id"] === event.callId && params["item"]["type"] === "fileChange"
                && params["item"]["status"] === "completed") {
                const changes = projectCodexFileChanges(params["item"]["changes"], safeText)?.changes;
                if (changes) learningTurn.confirmFileChange(event.callId, changes.flatMap(change =>
                  change.kind.type === "update" ? [change.kind.movePath ?? change.path] : change.kind.type === "add" ? [change.path] : []));
              }
            }
            reconcileRuntimeSettings(runtime, method, params);
            if (events.some((event) => event.type === "done") && runtime.partnerLearningTurn === learningTurn) {
              runtime.partnerLearningTurn = undefined;
            }
            if (nativeTaskEffects !== undefined) {
              await this.#emitNativeTaskPayloads(
                runtime,
                nativeTaskEffects.emissions,
                input.hostGeneration,
                method,
                false,
                true
              );
            }
            const compaction = compactionTerminal(method, params);
            if (compaction === "completed") this.#settleCompaction(runtime);
            if (compaction === "failed") {
              this.#settleCompaction(runtime, adapterError({
                code: "CODEX_COMPACTION_FAILED",
                message: "The Codex native compaction did not complete.",
                phase: "stream",
                stateMayHaveChanged: true,
                recovery: "Inspect the native thread before retrying compaction."
              }));
            }
            if (yieldResolution?.failure !== undefined) {
              await this.#emitYieldContinuationFailure(
                runtime,
                yieldResolution.failure,
                input.hostGeneration
              );
            }
            schedulePlanReview?.();
            if (yieldResolution?.startClaim !== undefined) {
              this.#scheduleYieldContinuation(runtime, yieldResolution.startClaim, input.hostGeneration);
            }
          } finally {
            if (method === "turn/completed" && logicalTerminal) this.#maybeReleaseManagedOperation(runtime);
          }
        },
        onDescendantThreadStarted: async (params) => {
          if (!this.#isRuntimeCurrent(runtime, input.hostGeneration) || runtime.runtimePolicy !== "standard") return;
          await this.#applyNativeTaskEffects(
            runtime,
            runtime.nativeTasks.observeDescendantThreadStarted(params),
            input.hostGeneration,
            "thread/started",
            true
          );
        },
        onDescendantNotification: async (threadId, method, params) => {
          if (!this.#isRuntimeCurrent(runtime, input.hostGeneration) || runtime.runtimePolicy !== "standard") return;
          if (method === "serverRequest/resolved") {
            this.#resolvePendingServerRequest(runtime, params);
            return;
          }
          try {
            const turnId = turnIdFromParams(params);
            if (method === "turn/completed" && turnId !== undefined) {
              this.#cancelPendingServerRequests(
                runtime,
                (pending) => pending.threadId === threadId && pending.turnId === turnId
              );
              this.#cancelPendingMcpCalls(runtime, (pending) => pending.threadId === threadId);
            }
            await this.#applyNativeTaskEffects(
              runtime,
              runtime.nativeTasks.observeDescendantNotification(threadId, method, params),
              input.hostGeneration,
              method,
              true
            );
          } finally {
            if (method === "turn/completed") runtime.smartRoute?.completeDescendant(threadId);
            this.#maybeReleaseManagedOperation(runtime);
          }
        },
        onRequest: async (requestId, method, params) => {
          if (!this.#isRuntimeCurrent(runtime, input.hostGeneration)) return undefined;
          const turnId = turnIdFromParams(params);
          const requestThreadId = threadIdFromParams(params);
          const rootRequest = requestThreadId === runtime.threadId
            && turnId !== undefined
            && runtime.state.activeTurnId === turnId
            && !runtime.state.terminalTurnIds.has(turnId);
          const descendantRequest = requestThreadId !== undefined
            && turnId !== undefined
            && runtime.nativeTasks.ownsActiveTurn(requestThreadId, turnId);
          if (!rootRequest && !descendantRequest) return undefined;
          const rejected = runtime.rejectedTurnRetry;
          if (rootRequest && rejected && rejected.turnId === turnId) rejected.unsafe = true;
          if (runtime.runtimePolicy === "review_read_only") {
            const response = method === "item/tool/call"
              ? runtime.context.projectSnapshot
                ? await executeSnapshotTool(params, rootRequest ? runtime.activeTurnContext : undefined)
                : await executeReviewDynamicTool(runtime.targetWorkspaceRoot, params, runtime.activeTurnContext ?? runtime.context)
              : reviewDeniedServerRequest(method, params);
            if (!this.#isRuntimeCurrent(runtime, input.hostGeneration)
              || runtime.state.activeTurnId !== turnId
              || runtime.state.terminalTurnIds.has(turnId)) return undefined;
            return response;
          }
          // Some native threads remember dynamic tool names from their
          // creation profile. A resumed writable turn has no snapshot grant.
          if (method === "item/tool/call" && isJsonObject(params) && params["namespace"] == null
            && (params["tool"] === snapshotQueryName || params["tool"] === snapshotCheckoutName)) {
            return reviewToolResponse(false, "The project is already checked out. Use normal project tools.");
          }
          if (descendantRequest && method === "item/tool/requestUserInput") return { answers: {} };
          const cachedFile = method === "item/fileChange/requestApproval" && isJsonObject(params)
            ? runtime.nativeFileChanges.get(JSON.stringify([params["threadId"], params["turnId"], params["itemId"]])) : undefined;
          const interaction = interactionFromServerRequest(requestId, method, params, cachedFile?.approval);
          if (interaction === undefined) return undefined;
          const key = rpcRequestKey(requestId);
          if (runtime.pendingServerRequests.has(key)) return undefined;
          const abort = new AbortController();
          let cancel!: () => void;
          const cancelled = new Promise<void>((resolve) => { cancel = resolve; });
          const pending: PendingServerRequest = {
            threadId: requestThreadId!,
            turnId,
            cancelled: false,
            cancel: () => {
              if (pending.cancelled) return;
              pending.cancelled = true;
              abort.abort();
              cancel();
            }
          };
          runtime.pendingServerRequests.set(key, pending);
          const requestContext = runtime.context;
          let authorizationRevision: string | undefined;
          try {
            authorizationRevision = requestContext.nativeToolAuthorization?.capture();
            if (interaction.payload.kind === "permission" && requestContext.nativeToolAuthorization) {
              const authority = requestContext.nativeToolAuthorization;
              const payload = isJsonObject(params) ? params : {};
              const fileEvidence = method === "item/fileChange/requestApproval"
                ? nativeFileReviewEvidence(payload["changes"]) ?? cachedFile?.review : undefined;
              const reviewInput = method === "item/fileChange/requestApproval" ? { grantRoot: payload["grantRoot"] ?? null,
                ...(fileEvidence ? { changes: fileEvidence } : { evidenceUnavailable: true }) } : payload;
              const reviewed = await authority.review({ toolName: interaction.payload.toolName, input: reviewInput, signal: abort.signal });
              authority.assertCurrent(reviewed.authorizationRevision);
              authorizationRevision = reviewed.authorizationRevision;
              if (pending.cancelled || runtime.pendingServerRequests.get(key) !== pending || !this.#isRuntimeCurrent(runtime, input.hostGeneration)
                || !(requestThreadId === runtime.threadId ? runtime.state.activeTurnId === turnId && !runtime.state.terminalTurnIds.has(turnId) : runtime.nativeTasks.ownsActiveTurn(requestThreadId!, turnId!))) return undefined;
              if (reviewed.verdict === "block") return interaction.toResponse({ kind: "selected", value: "deny_once" });
              if (reviewed.verdict === "allow") return interaction.toResponse({ kind: "selected", value: "allow_once" });
            }
            const outcome = await Promise.race([
              Promise.resolve().then(() => requestContext.requestInteraction(
                interaction.payload,
                { signal: abort.signal, ...(rootRequest && isJsonObject(params) && typeof params["itemId"] === "string"
                  && { toolCallId: params["itemId"] }) }
              )).then(
                (decision) => ({ kind: "decision" as const, decision }),
                () => ({ kind: "cancelled" as const })
              ),
              cancelled.then(() => ({ kind: "cancelled" as const }))
            ]);
            if (outcome.kind !== "decision"
              || pending.cancelled
              || runtime.pendingServerRequests.get(key) !== pending
              || !this.#isRuntimeCurrent(runtime, input.hostGeneration)
              || !(requestThreadId === runtime.threadId
                ? runtime.state.activeTurnId === turnId && !runtime.state.terminalTurnIds.has(turnId)
                : runtime.nativeTasks.ownsActiveTurn(requestThreadId!, turnId!))) return undefined;
            requestContext.nativeToolAuthorization?.assertCurrent(authorizationRevision);
            return interaction.toResponse(outcome.decision);
          } finally {
            if (runtime.pendingServerRequests.get(key) === pending) {
              runtime.pendingServerRequests.delete(key);
            }
          }
        },
        onDisconnect: async (fault) => {
          if (!this.#matchesCallbackFence(runtime, input.hostGeneration) || runtime.disconnectTerminalEmitted) return;
          const activeYieldClaim = runtime.yieldContinuation;
          const activeTurnId = runtime.state.activeTurnId;
          const pendingTurnStart = runtime.pendingTurnStart;
          const ownsRootTerminal = activeYieldClaim === undefined
            ? runtime.yieldTerminalOwner === undefined && (runtimeHasProductWork(runtime) || pendingTurnStart !== undefined)
            : claimYieldProductTerminal(runtime, activeYieldClaim);
          runtime.dispatchLifetime.abort();
          runtime.rejectedTurnRetry = undefined;
          this.#cancelYieldContinuation(runtime);
          runtime.managedRoute?.dispose();
          runtime.managedRoute = undefined;
          runtime.smartRoute?.dispose();
          runtime.smartRoute = undefined;
          runtime.disconnectTerminalEmitted = true;
          this.#cancelPendingServerRequests(runtime);
          // An unacknowledged start owns this disconnect if the last turn
          // has finished and no new native turn is bound yet.
          const context = activeTurnId === undefined && pendingTurnStart !== undefined
            ? pendingTurnStart.context : runtime.activeTurnContext ?? runtime.context;
          const emit = runtime.partnerLearningTurn?.emit ?? context.emit;
          const observe = activeYieldClaim === undefined && activeTurnId !== undefined && fault.code === "process_exited"
            && context.observeAcceptedNativeTurn !== undefined
            ? () => context.observeAcceptedNativeTurn!(activeTurnId).catch(() => undefined) : undefined;
          if (observe === undefined) runtime.state.activeTurnId = undefined;
          await this.#emitNativeTaskPayloads(
            runtime,
            runtime.nativeTasks.terminateActive("failed", {
              code: "CODEX_SUBAGENT_RUNTIME_LOST",
              message: "The native delegated run lost its owning app-server connection.",
              phase: "stream",
              retryable: true,
              stateMayHaveChanged: true,
              recovery: "Reconnect and inspect the parent native thread before starting new delegated work."
            }),
            input.hostGeneration,
            "runtime/disconnected",
            true,
            false
          );
          if (ownsRootTerminal && this.#matchesCallbackFence(runtime, input.hostGeneration)) {
            const current = () => this.#matchesCallbackFence(runtime, input.hostGeneration);
            const settle = async (outcome: AcceptedNativeTurnOutcome | "retired" | undefined) => {
              if (!current() || outcome === "in_progress") return;
              runtime.state.activeTurnId = undefined;
              if (outcome === "retired") return;
              const metadata = { namespace: "codex.app_server", fields: { state: outcome === undefined ? "disconnected" : "reconciled" } };
              if (outcome === undefined || outcome === "failed") await emit({ type: "error", terminal: true, error: {
                code: outcome === undefined ? "CODEX_APP_SERVER_DISCONNECTED" : "CODEX_NATIVE_TURN_FAILED",
                message: outcome === undefined ? "The Codex app-server disconnected during the native Session."
                  : "The original Codex turn failed on the remote Host.",
                phase: "stream", retryable: true, stateMayHaveChanged: outcome === "failed" || fault.stateMayHaveChanged,
                recovery: outcome === undefined ? "Reconnect and resume the native thread before sending additional work."
                  : "Inspect the original native turn before sending additional work."
              } }, metadata);
              if (current()) await emit({ type: "done", outcome: outcome ?? "failed" }, metadata);
            };
            const observed = await observe?.();
            if (observed === "in_progress" && observe !== undefined) {
              // Keep the original accepted Run in its queue position while
              // observing the same native turn through the read-only route.
              void observeDisconnectedTurn(observe, current, context.signal).then(settle).catch(() => undefined);
            } else {
              await settle(observed);
            }
          } else runtime.state.activeTurnId = undefined;
          this.#settleCompaction(runtime, adapterError({
            code: "CODEX_COMPACTION_INTERRUPTED",
            message: "The Codex app-server disconnected during native compaction.",
            phase: "stream",
            retryable: true,
            stateMayHaveChanged: true,
            recovery: "Reconnect and inspect the native thread before sending more work."
          }));
        }
      }, input.initialEmptyStart ? { initialEmptyStart: { cwd: input.thread.cwd } } : undefined);
      runtime.subscriptionFlight = subscriptionFlight;
      const subscription = await subscriptionFlight;
      runtime.subscriptionFlight = undefined;
      runtime.subscription = subscription;
      this.#assertNativeAuthenticationAdmission(input.nativeAuthenticationAdmission);
      if (!this.#isRuntimeCurrent(runtime, input.hostGeneration)) {
        await subscription.release({ unsubscribe: false });
        this.#assertOpen();
        throw adapterError({
          code: "CODEX_RUNTIME_GENERATION_STALE",
          message: "The Codex runtime changed while its native subscription was being installed.",
          phase: "provision",
          stateMayHaveChanged: false,
          recovery: "Resume the native Session through the current Backend instance."
        });
      }
      for (const lineage of seededDescendants) {
        await runtime.host.registerDescendantThread(
          lineage.childThreadId,
          lineage.parentThreadId,
          input.hostGeneration
        );
        this.#assertNativeAuthenticationAdmission(input.nativeAuthenticationAdmission);
      }
      this.#assertNativeAuthenticationAdmission(input.nativeAuthenticationAdmission);
      return runtime;
    } catch (error) {
      runtime.dispatchLifetime.abort();
      runtime.closed = true;
      if (this.#sessions.get(input.context.sessionId) === runtime) this.#sessions.delete(input.context.sessionId);
      this.#cancelPendingServerRequests(runtime);
      await this.#releaseRuntimeSubscription(runtime, false).catch(() => undefined);
      if (this.#disposed) this.#assertOpen();
      throw error;
    }
  }

  #scheduleYieldContinuation(
    runtime: SessionRuntime,
    claim: YieldContinuationClaim,
    hostGeneration: number
  ): void {
    if (runtime.yieldContinuation !== claim || claim.state !== "awaiting"
      || runtime.yieldContinuationStartFlight !== undefined) return;
    let flight!: Promise<void>;
    flight = new Promise<void>((resolve) => { setTimeout(resolve, 0); })
      .then(() => this.#startYieldContinuation(runtime, claim, hostGeneration))
      .finally(() => {
        if (runtime.yieldContinuationStartFlight === flight) {
          runtime.yieldContinuationStartFlight = undefined;
          const pending = runtime.yieldContinuation;
          if (pending?.state === "awaiting") {
            this.#scheduleYieldContinuation(runtime, pending, hostGeneration);
          } else {
            this.#maybeReleaseManagedOperation(runtime);
          }
        }
      });
    runtime.yieldContinuationStartFlight = flight;
  }

  async #startYieldContinuation(
    runtime: SessionRuntime,
    claim: YieldContinuationClaim,
    hostGeneration: number
  ): Promise<void> {
    if (runtime.yieldContinuation !== claim || claim.state !== "awaiting"
      || !this.#isRuntimeCurrent(runtime, hostGeneration)) return;
    claim.state = "starting";
    claim.dispatchStarted = false;
    claim.attemptsStarted += 1;
    const abort = new AbortController();
    claim.abort = abort;
    const clientUserMessageId = yieldContinuationClientUserMessageId(runtime, claim);
    claim.clientUserMessageId = clientUserMessageId;
    try {
      await this.#send({
        text: formatYieldContinuationPrompt(claim.cells),
        images: [],
        files: [],
        mentions: [],
        disposition: "prompt"
      }, claim.context, {
        claim,
        attempt: claim.attemptsStarted,
        clientUserMessageId,
        signal: abort.signal
      });
      if (runtime.yieldContinuation === claim && claim.state === "starting") {
        claim.state = "active";
      }
    } catch (error) {
      if (runtime.yieldContinuation !== claim || abort.signal.aborted) return;
      const retireUnknownStart = isUnknownYieldContinuationStart(error);
      claim.state = "settled";
      await this.#emitYieldContinuationFailure(runtime, "start_failed", hostGeneration);
      if (retireUnknownStart) {
        await this.#retireUnknownTurnStart(runtime, hostGeneration);
        return;
      }
      this.#maybeReleaseManagedOperation(runtime);
    } finally {
      if (claim.abort === abort) claim.abort = undefined;
    }
  }

  async #emitYieldContinuationFailure(
    runtime: SessionRuntime,
    reason: "start_failed" | "no_progress" | "retry_exhausted",
    hostGeneration: number
  ): Promise<void> {
    const claim = runtime.yieldContinuation;
    if (claim === undefined || claim.state !== "settled") return;
    const ownsTerminal = claimYieldProductTerminal(runtime, claim);
    this.#retireYieldContinuation(runtime, claim, true);
    runtime.yieldContinuation = undefined;
    claim.deferredPlan = undefined;
    claim.abort?.abort();
    claim.abort = undefined;
    runtime.yieldedExecCellsByTurnId.clear();
    if (!ownsTerminal) return;
    const startFailed = reason === "start_failed";
    const context = claim.context;
    if (!this.#matchesCallbackFence(runtime, hostGeneration)) return;
    await (claim.partnerLearningTurn?.emit ?? context.emit)({
      type: "error",
      error: {
        code: startFailed ? "CODEX_YIELD_CONTINUATION_START_FAILED" : "CODEX_YIELD_CONTINUATION_INCOMPLETE",
        message: startFailed
          ? "Codex could not start the bounded execution-result continuation."
          : "Codex could not confirm the result of the existing execution cell.",
        phase: "stream",
        retryable: false,
        stateMayHaveChanged: true,
        recovery: "Inspect the existing native execution result before explicitly continuing; do not rerun the original command."
      },
      terminal: true
    }, {
      namespace: "codex.yield_continuation",
      fields: { reason, attempts: claim.attemptsStarted }
    });
    if (!this.#matchesCallbackFence(runtime, hostGeneration)) return;
    await (claim.partnerLearningTurn?.emit ?? context.emit)({ type: "done", outcome: "failed" }, {
      namespace: "codex.yield_continuation",
      fields: { reason, attempts: claim.attemptsStarted }
    });
  }

  async #retireUnknownTurnStart(runtime: SessionRuntime, hostGeneration: number): Promise<void> {
    if (!this.#matchesCallbackFence(runtime, hostGeneration)) return;
    runtime.dispatchLifetime.abort();
    runtime.closed = true;
    if (this.#sessions.get(runtime.sessionId) === runtime) this.#sessions.delete(runtime.sessionId);
    this.#cancelPendingServerRequests(runtime);
    this.#cancelPendingMcpCalls(runtime);
    await this.#releaseRuntimeSubscription(runtime, false).catch(() => undefined);
  }

  async #failYieldContinuationStop(
    runtime: SessionRuntime,
    claim: YieldContinuationClaim,
    hostGeneration: number
  ): Promise<JokoError> {
    const failure = yieldContinuationStopUnknown();
    const ownsTerminal = claimYieldProductTerminal(runtime, claim);
    if (runtime.yieldContinuation === claim) this.#cancelYieldContinuation(runtime, false);
    try {
      if (ownsTerminal && this.#matchesCallbackFence(runtime, hostGeneration)) {
        await (claim.partnerLearningTurn?.emit ?? claim.context.emit)({ type: "error", error: failure.publicError, terminal: true }, {
          namespace: "codex.yield_continuation",
          fields: { reason: "stop_unknown" }
        });
      }
      if (ownsTerminal && this.#matchesCallbackFence(runtime, hostGeneration)) {
        await (claim.partnerLearningTurn?.emit ?? claim.context.emit)({ type: "done", outcome: "failed" }, {
          namespace: "codex.yield_continuation",
          fields: { reason: "stop_unknown" }
        });
      }
    } finally {
      await this.#retireUnknownTurnStart(runtime, hostGeneration);
    }
    return failure;
  }

  #registerPlanReview(
    runtime: SessionRuntime,
    plan: CompletedPlan | undefined,
    hostGeneration: number
  ): (() => void) | undefined {
    if (plan === undefined) return undefined;
    const open = () => this.#openPlanReview(runtime, plan, hostGeneration);
    const register = plan.context.registerCompletedPlanReview;
    if (register !== undefined) {
      register(open);
      return undefined;
    }
    return () => {
      const timer = setTimeout(open, 0);
      timer.unref?.();
    };
  }

  #openPlanReview(runtime: SessionRuntime, plan: CompletedPlan, hostGeneration: number): void {
    if (!this.#isRuntimeCurrent(runtime, hostGeneration)) return;
    runtime.planReview?.abort.abort();
    const interactionId = `codex-plan-review-${createHash("sha256")
      .update(runtime.sessionId).update("\0")
      .update(String(runtime.sessionGeneration)).update("\0")
      .update(plan.turnId)
      .digest("hex")}`;
    const pending = {
      interactionId,
      turnId: plan.turnId,
      abort: new AbortController()
    };
    runtime.planReview = pending;
    void this.#runPlanReview(runtime, pending, plan.markdown, plan.context, hostGeneration);
  }

  async #runPlanReview(
    runtime: SessionRuntime,
    pending: NonNullable<SessionRuntime["planReview"]>,
    markdown: string,
    context: AdapterContext,
    hostGeneration: number
  ): Promise<void> {
    try {
      if (runtime.planReview !== pending || !this.#isRuntimeCurrent(runtime, hostGeneration)) return;
      const decision = await context.requestInteraction({
        id: pending.interactionId,
        kind: "plan_review",
        title: "Review plan",
        markdown,
        choices: ["execute", "stay", "refine"],
        ...(markdown.trim() !== "" && markdown.length <= MAXIMUM_EDITABLE_PLAN_LENGTH ? { editable: true } : {})
      }, { signal: pending.abort.signal });
      if (runtime.planReview !== pending || !this.#isRuntimeCurrent(runtime, hostGeneration)) return;
      if (decision.kind === "plan_review" && decision.decision === "execute") {
        // Host commits the resolved Interaction, plan-mode state change, and
        // durable continuation Queue item before releasing this waiter. Update
        // the native runtime state so queued implementation work sends
        // the explicit sticky reset marker instead of another plan turn.
        runtime.planMode = false;
        runtime.collaborationTouched = true;
        runtime.defaultCollaborationMarkerPending = true;
      }
    } catch {
      if (!pending.abort.signal.aborted && this.#isRuntimeCurrent(runtime, hostGeneration)) {
        await context.emit({
          type: "status",
          key: "plan_review_unavailable",
          text: "The completed Codex plan could not be opened for review."
        }, { namespace: "codex.plan_review", fields: { turnId: pending.turnId } }).catch(() => undefined);
      }
    } finally {
      if (runtime.planReview === pending) runtime.planReview = undefined;
    }
  }

  async #applyNativeTaskEffects(
    runtime: SessionRuntime,
    effects: CodexNativeTaskEffects,
    hostGeneration: number,
    method: string,
    descendant: boolean
  ): Promise<void> {
    await this.#registerNativeTaskLineages(runtime, effects, hostGeneration);
    await this.#emitNativeTaskPayloads(
      runtime,
      effects.emissions,
      hostGeneration,
      method,
      descendant,
      true
    );
  }

  async #registerNativeTaskLineages(
    runtime: SessionRuntime,
    effects: CodexNativeTaskEffects,
    hostGeneration: number
  ): Promise<void> {
    for (const lineage of effects.lineages) {
      if (!this.#isRuntimeCurrent(runtime, hostGeneration)) return;
      await runtime.host.registerDescendantThread(
        lineage.childThreadId,
        lineage.parentThreadId,
        hostGeneration
      );
      runtime.smartRoute?.registerDescendant(lineage.childThreadId, lineage.parentThreadId);
    }
  }

  async #emitNativeTaskPayloads(
    runtime: SessionRuntime,
    payloads: readonly Extract<import("@joko/core").EventPayload, {
      readonly type: "background_task" | "subagent_run" | "subagent_transcript";
    }>[],
    hostGeneration: number,
    method: string,
    descendant: boolean,
    requireHostActive: boolean
  ): Promise<void> {
    for (const payload of payloads) {
      if (!this.#matchesCallbackFence(runtime, hostGeneration)
        || (requireHostActive && !runtime.host.isActiveGeneration(hostGeneration))) return;
      await runtime.context.emit(payload, {
        namespace: "codex.native_tasks",
        fields: { method, descendant }
      });
    }
  }

  #acceptTurnNotification(runtime: SessionRuntime, method: string, params: JsonValue): boolean {
    const turnId = turnIdFromParams(params);
    const yieldClaim = runtime.yieldContinuation;
    if (yieldClaim !== undefined && turnId !== undefined) {
      const exactPrivateClientId = yieldContinuationClientIdFromNotification(params);
      if (yieldClaim.continuationTurnId !== turnId
        && exactPrivateClientId === yieldClaim.clientUserMessageId) {
        bindYieldContinuationTurn(runtime, yieldClaim, turnId);
      }
      if (yieldClaim.continuationTurnId !== turnId) return false;
    }
    if (method === "turn/started") {
      if (turnId === undefined || runtime.state.terminalTurnIds.has(turnId)) return false;
      if (runtime.state.activeTurnId !== undefined && runtime.state.activeTurnId !== turnId) return false;
      this.#cancelPendingServerRequests(
        runtime,
        (pending) => pending.threadId === runtime.threadId && pending.turnId !== turnId
      );
      return true;
    }
    if (method === "turn/completed") {
      if (turnId === undefined) return false;
      this.#cancelPendingServerRequests(
        runtime,
        (pending) => pending.threadId === runtime.threadId && pending.turnId === turnId
      );
      this.#cancelPendingMcpCalls(runtime, (pending) => pending.threadId === runtime.threadId);
      return true;
    }
    if (method === "turn/plan/updated") {
      return isJsonObject(params) && params["threadId"] === runtime.threadId
        && turnId !== undefined && runtime.state.activeTurnId === turnId
        && !runtime.state.terminalTurnIds.has(turnId);
    }
    if (method.startsWith("item/")) {
      return turnId !== undefined
        && runtime.state.activeTurnId === turnId
        && !runtime.state.terminalTurnIds.has(turnId);
    }
    return true;
  }

  #observeRejectedTurn(runtime: SessionRuntime, method: string, params: JsonValue):
    "hold-error" | { retry: RejectedTurnRetry; kind: CodexRejectedTurnKind; error: PublicError; maxAttempts: number; delayMs: number } | undefined {
    const retry = runtime.rejectedTurnRetry;
    if (!retry || !isJsonObject(params) || params["threadId"] !== runtime.threadId) return undefined;
    const turnId = turnIdFromParams(params);
    if (!turnId) return undefined;
    if (method === "turn/started" && retry.startingNativeTurn && retry.turnId === undefined) retry.turnId = turnId;
    if (method === "error" && runtime.state.terminalTurnIds.has(turnId) && codexRejectedTurnKind(params["error"])) return "hold-error";
    if (retry.turnId !== turnId) return undefined;
    const lease = runtime.managedOperation?.lease;
    const limitConfirmed = (error: unknown) => lease?.hasUpstreamQuotaExceeded?.(runtime.threadId, turnId)
      || isCodexRequestBudgetRejection(error, lease?.requestBudgetId?.(runtime.threadId, turnId));
    if (method === "error" && (params["willRetry"] === false || params["willRetry"] === undefined)) {
      const kind = codexRejectedTurnKind(params["error"], limitConfirmed(params["error"]));
      if (kind && retry.confirmed && !retry.unsafe && (retry.kind === undefined || retry.kind === kind)) {
        retry.failure = kind;
        return "hold-error";
      }
      retry.unsafe = true;
    }
    if (method === "turn/completed") {
      if (!retry.failure || retry.unsafe || turnId !== runtime.state.activeTurnId) {
        runtime.rejectedTurnRetry = undefined;
        return undefined;
      }
      const turn = parseTurn(params["turn"]);
      const kind = codexRejectedTurnKind(turn.error, limitConfirmed(turn.error));
      const backoff = kind === undefined ? undefined : codexRejectedTurnBackoff(kind, retry.attempts + 1);
      if (turn.status === "failed" && kind && retry.failure === kind
        && turn.items.every(item => item.type === "userMessage") && !runtime.nativeTasks.hasActiveTasks()
        && runtime.yieldContinuation === undefined && backoff) {
        return { retry, kind, error: publicNativeTurnError(turn.error), ...backoff };
      }
      runtime.rejectedTurnRetry = undefined;
    } else if (method === "turn/plan/updated" || method.startsWith("item/")
      && (!(method === "item/started" || method === "item/completed") || !isJsonObject(params["item"]) || params["item"]["type"] !== "userMessage")) {
      retry.unsafe = true;
    }
    return undefined;
  }

  async #queueRejectedTurnRetry(runtime: SessionRuntime, confirmed: {
    retry: RejectedTurnRetry; kind: CodexRejectedTurnKind; error: PublicError; maxAttempts: number; delayMs: number;
  }): Promise<boolean> {
    const { retry, kind, error, maxAttempts, delayMs } = confirmed;
    if (runtime.rejectedTurnRetry !== retry || retry.unsafe || !this.#isRuntimeCurrent(runtime, retry.hostGeneration)) {
      if (runtime.rejectedTurnRetry === retry) runtime.rejectedTurnRetry = undefined;
      return false;
    }
    try { retry.context.rejectedRequestRecovery!.assertCurrent(); }
    catch { runtime.rejectedTurnRetry = undefined; return false; }
    const attempt = ++retry.attempts;
    const notice = { ...error, code: kind === "capacity" ? "CODEX_CAPACITY_BACKOFF" : "CODEX_RATE_LIMIT_BACKOFF" };
    const wait = new AbortController();
    const signal = AbortSignal.any([wait.signal, retry.context.signal, runtime.dispatchLifetime.signal]);
    retry.kind = kind;
    retry.failure = undefined;
    retry.turnId = undefined;
    retry.startingNativeTurn = false;
    retry.confirmed = false;
    retry.wait = wait;
    const previousStart = retry.start;
    try {
      await retry.context.emit({ type: "retry", state: "waiting", attempt, maxAttempts, delayMs, error: notice }, {
        namespace: "codex.rejected_turn_retry", fields: { kind }
      });
    } catch {
      if (runtime.rejectedTurnRetry === retry) runtime.rejectedTurnRetry = undefined;
      return false;
    }
    void (async () => {
      await delay(delayMs, undefined, { signal });
      await previousStart;
      if (runtime.rejectedTurnRetry !== retry || retry.wait !== wait || signal.aborted) return;
      retry.wait = undefined;
      const start = this.#startRejectedTurnRetry(runtime, retry, { attempt, maxAttempts, error, notice });
      retry.start = start;
      try { await start; }
      finally { if (retry.start === start) retry.start = undefined; }
    })().catch(() => { if (runtime.rejectedTurnRetry === retry && retry.wait === wait) runtime.rejectedTurnRetry = undefined; });
    return true;
  }

  async #startRejectedTurnRetry(runtime: SessionRuntime, retry: RejectedTurnRetry, input: {
    attempt: number; maxAttempts: number; error: PublicError; notice: PublicError;
  }): Promise<void> {
    const { context, hostGeneration } = retry;
    const { attempt, maxAttempts, error, notice } = input;
    const signal = AbortSignal.any([context.signal, runtime.dispatchLifetime.signal]);
    const clientUserMessageId = rejectedTurnRetryClientId(context.operationId!, attempt);
    const current = () => runtime.rejectedTurnRetry === retry && this.#isRuntimeCurrent(runtime, hostGeneration);
    const assertReady = () => {
      signal.throwIfAborted();
      this.#assertRuntimeDispatchFence(runtime, context, hostGeneration);
      context.rejectedRequestRecovery!.assertCurrent();
      if (!current() || retry.unsafe || runtime.pendingTurnStart || runtime.state.activeTurnId !== undefined) {
        throw new Error("The original Codex input can no longer retry.");
      }
    };
    let turn: NativeTurn | undefined;
    let acceptedReply = false;
    let unknown = false;
    try {
      assertReady();
      await context.emit({ type: "retry", state: "started", attempt, maxAttempts, error: notice }, { namespace: "codex.rejected_turn_retry", fields: {} });
      const response = await runtime.host.request("turn/start", { ...retry.request, clientUserMessageId }, {
        mutation: true, signal, beforeDispatch: () => { assertReady(); retry.startingNativeTurn = true; }
      });
      this.#assertRuntimeFence(runtime, context, response.hostGeneration);
      acceptedReply = true;
      turn = parseTurnStart(response.value);
      if (current() && runtime.state.activeTurnId !== undefined && runtime.state.activeTurnId !== turn.id) {
        turn = undefined;
        throw new ProtocolShapeError("retry turn conflicts with the active turn");
      }
    } catch (failure) {
      if (!current()) return;
      if (isAmbiguousDispatchFailure(failure) || acceptedReply && failure instanceof ProtocolShapeError) {
        turn = await this.#reconcileClientMessage(runtime, context, clientUserMessageId);
        unknown = turn === undefined;
      }
    }
    if (!current() || retry.wait) return;
    if (turn?.status === "inProgress" && !runtime.state.terminalTurnIds.has(turn.id)) {
      retry.turnId = turn.id;
      retry.startingNativeTurn = false;
      retry.confirmed = true;
      runtime.state.activeTurnId = turn.id;
      runtime.context = runtime.activeTurnContext = context;
      await context.emit({ type: "retry", state: "succeeded", attempt, maxAttempts, error: notice }, { namespace: "codex.rejected_turn_retry", fields: {} });
      return;
    }
    runtime.rejectedTurnRetry = undefined;
    const outcome = turn?.status === "completed" ? "completed"
      : turn?.status === "interrupted" || !turn && retry.stopRequested && !unknown ? "aborted" : "failed";
    try {
      if (outcome === "failed") await context.emit({ type: "error", terminal: true, error: unknown ? {
        code: "CODEX_DISPATCH_UNKNOWN", message: "The new Codex turn's delivery could not be confirmed.", phase: "dispatch",
        retryable: false, stateMayHaveChanged: true, recovery: "Inspect the native thread before sending another input."
      } : turn?.error ? publicNativeTurnError(turn.error) : error });
      await context.emit({ type: "done", outcome });
    } finally {
      if (unknown) await this.#retireUnknownTurnStart(runtime, hostGeneration);
    }
  }

  #resolvePendingServerRequest(runtime: SessionRuntime, params: JsonValue): void {
    if (!isJsonObject(params)) return;
    const requestId = params["requestId"];
    if (typeof requestId !== "string" && typeof requestId !== "number") return;
    const pending = runtime.pendingServerRequests.get(rpcRequestKey(requestId));
    if (pending === undefined) return;
    runtime.pendingServerRequests.delete(rpcRequestKey(requestId));
    pending.cancel();
  }

  #cancelPendingServerRequests(
    runtime: SessionRuntime,
    predicate: (pending: PendingServerRequest) => boolean = () => true
  ): void {
    for (const [key, pending] of runtime.pendingServerRequests) {
      if (!predicate(pending)) continue;
      runtime.pendingServerRequests.delete(key);
      pending.cancel();
    }
  }

  #cancelPendingMcpCalls(
    runtime: SessionRuntime,
    predicate: (pending: PendingMcpCall) => boolean = () => true
  ): void {
    for (const pending of runtime.pendingMcpCalls) {
      if (!predicate(pending)) continue;
      pending.cancel();
    }
  }

  #handleRetiredYieldNotification(
    runtime: SessionRuntime,
    method: string,
    params: JsonValue,
    hostGeneration: number
  ): boolean {
    const turnId = turnIdFromParams(params);
    if (turnId === undefined) return false;
    let retired = runtime.retiredYieldContinuationsByTurnId.get(turnId);
    if (retired === undefined) {
      const clientUserMessageId = yieldContinuationClientIdFromNotification(params);
      if (clientUserMessageId !== undefined) {
        retired = runtime.retiredYieldContinuationsByClientId.get(clientUserMessageId);
      }
    }
    if (retired === undefined || !retired.terminalClaimed) return false;
    retired.turnIds.add(turnId);
    runtime.retiredYieldContinuationsByTurnId.set(turnId, retired);
    runtime.state.terminalTurnIds.add(turnId);
    if (runtime.state.activeTurnId === turnId) {
      runtime.state.activeTurnId = undefined;
      runtime.activeTurnContext = undefined;
    }
    this.#cancelPendingServerRequests(
      runtime,
      (pending) => pending.threadId === runtime.threadId && pending.turnId === turnId
    );
    this.#cancelPendingMcpCalls(runtime, (pending) => pending.threadId === runtime.threadId);
    runtime.yieldedExecCellsByTurnId.delete(turnId);
    runtime.planTurnIds.delete(turnId);
    runtime.planTextByTurn.delete(turnId);
    runtime.planContextByTurn.delete(turnId);
    if (method !== "turn/completed") {
      this.#scheduleRetiredYieldInterrupt(runtime, retired, turnId, hostGeneration);
    }
    return true;
  }

  #retireYieldContinuation(
    runtime: SessionRuntime,
    claim: YieldContinuationClaim,
    terminalClaimed: boolean,
    scheduleKnownInterrupt = true
  ): RetiredYieldContinuation | undefined {
    claim.deferredPlan = undefined;
    const clientUserMessageId = claim.clientUserMessageId;
    if (clientUserMessageId === undefined) return undefined;
    let retired = claim.retired;
    if (retired === undefined) {
      retired = {
        clientUserMessageId,
        context: claim.context,
        turnIds: new Set(),
        interruptFlights: new Map(),
        terminalClaimed
      };
      claim.retired = retired;
    }
    runtime.retiredYieldContinuationsByClientId.set(clientUserMessageId, retired);
    if (claim.continuationTurnId !== undefined) {
      retired.turnIds.add(claim.continuationTurnId);
      runtime.retiredYieldContinuationsByTurnId.set(claim.continuationTurnId, retired);
      runtime.state.terminalTurnIds.add(claim.continuationTurnId);
      if (runtime.state.activeTurnId === claim.continuationTurnId) {
        runtime.state.activeTurnId = undefined;
        runtime.activeTurnContext = undefined;
        if (scheduleKnownInterrupt) {
          this.#scheduleRetiredYieldInterrupt(
            runtime,
            retired,
            claim.continuationTurnId,
            runtime.hostGeneration
          );
        }
      }
    }
    return retired;
  }

  #bindRetiredYieldTurn(
    runtime: SessionRuntime,
    claim: YieldContinuationClaim,
    turnId: string,
    hostGeneration: number
  ): void {
    const retired = claim.retired ?? this.#retireYieldContinuation(runtime, claim, true);
    if (retired === undefined) return;
    retired.turnIds.add(turnId);
    runtime.retiredYieldContinuationsByTurnId.set(turnId, retired);
    runtime.state.terminalTurnIds.add(turnId);
    if (runtime.state.activeTurnId === turnId) {
      runtime.state.activeTurnId = undefined;
      runtime.activeTurnContext = undefined;
    }
    this.#scheduleRetiredYieldInterrupt(runtime, retired, turnId, hostGeneration);
  }

  #scheduleRetiredYieldInterrupt(
    runtime: SessionRuntime,
    retired: RetiredYieldContinuation,
    turnId: string,
    hostGeneration: number
  ): Promise<void> {
    const existing = retired.interruptFlights.get(turnId);
    if (existing !== undefined) return existing;
    const flight = Promise.resolve().then(async () => {
      if (!this.#isRuntimeCurrent(runtime, hostGeneration)) return;
      const response = await runtime.host.request("turn/interrupt", {
        threadId: runtime.threadId,
        turnId
      }, {
        mutation: true,
        signal: runtime.dispatchLifetime.signal,
        beforeDispatch: () => {
          if (!this.#isRuntimeCurrent(runtime, hostGeneration)) throw yieldContinuationCancelled();
        }
      });
      if (response.hostGeneration !== hostGeneration) throw yieldContinuationCancelled();
    });
    retired.interruptFlights.set(turnId, flight);
    void flight.catch(() => undefined);
    return flight;
  }

  #cancelYieldContinuation(
    runtime: SessionRuntime,
    scheduleKnownInterrupt = true
  ): YieldContinuationClaim | undefined {
    const claim = runtime.yieldContinuation;
    if (claim === undefined) return undefined;
    claimYieldProductTerminal(runtime, claim);
    this.#retireYieldContinuation(runtime, claim, claim.terminalClaimed, scheduleKnownInterrupt);
    runtime.yieldContinuation = undefined;
    claim.state = "cancelled";
    claim.deferredPlan = undefined;
    claim.abort?.abort();
    claim.abort = undefined;
    runtime.yieldedExecCellsByTurnId.clear();
    if (claim.continuationTurnId !== undefined) {
      runtime.planTurnIds.delete(claim.continuationTurnId);
      runtime.planTextByTurn.delete(claim.continuationTurnId);
      runtime.planContextByTurn.delete(claim.continuationTurnId);
    }
    return claim;
  }

  async #releaseRuntimeSubscription(
    runtime: SessionRuntime,
    unsubscribe: boolean,
    assertAuthority = runtime.assertExecutionCurrent
  ): Promise<void> {
    this.#cancelYieldContinuation(runtime);
    this.#releaseManagedOperation(runtime);
    runtime.managedRoute?.dispose();
    runtime.smartRoute?.dispose();
    this.#cancelPendingMcpCalls(runtime);
    await runtime.mcp?.release().catch(() => undefined);
    runtime.planReview?.abort.abort();
    runtime.planReview = undefined;
    runtime.planTurnIds.clear();
    runtime.planTextByTurn.clear();
    runtime.planContextByTurn.clear();
    try {
      const flight = runtime.subscriptionFlight;
      const subscription = runtime.subscription ?? (flight === undefined ? undefined : await flight.catch(() => undefined));
      runtime.subscriptionFlight = undefined;
      if (subscription !== undefined) {
        runtime.subscription = subscription;
        await subscription.release({ unsubscribe: unsubscribe && !(runtime.remote && runtime.nativeSkills !== undefined) });
      }
      if (unsubscribe && runtime.remote && runtime.nativeSkills !== undefined) {
        const assertCurrent = (): void => {
          assertAuthority();
          if (!runtime.host.isActiveGeneration(runtime.hostGeneration)) throw remoteRuntimeStale();
        };
        assertCurrent();
        await runtime.host.releaseUnboundThread(runtime.threadId, runtime.hostGeneration, assertCurrent);
        assertCurrent();
        this.#releasedRemoteSkillSnapshots.add(runtime.nativeSkills);
      }
    } finally {
      if (unsubscribe && (!runtime.remote || runtime.nativeSkills !== undefined && this.#releasedRemoteSkillSnapshots.has(runtime.nativeSkills))) await runtime.nativeSkills?.dispose();
      if (runtime.reviewWorkingDirectory !== undefined) {
        await removeReviewWorkingDirectory(runtime.reviewWorkingDirectory);
      }
    }
  }

  async #disposePreparedSkillsAfterNativeRelease(scope: CodexReadScope, threadId: string, generation: number,
    snapshot: NativeSkillSnapshot | undefined): Promise<void> {
    if (snapshot === undefined) return;
    if (scope.remote) {
      try {
        scope.assertCurrent();
        if (!scope.host.isActiveGeneration(generation)) return;
        await scope.host.releaseUnboundThread(threadId, generation);
        scope.assertCurrent();
        if (!scope.host.isActiveGeneration(generation)) return;
      } catch {
        // The remote factory retains this exact mount when native release is unknown.
        return;
      }
    }
    await snapshot.dispose();
  }

  async #reconcileClientMessage(
    runtime: SessionRuntime,
    context: AdapterContext,
    clientId: string,
    expectedTurnId?: string
  ): Promise<NativeTurn | undefined> {
    try {
      const history = await this.#readCompleteHistory(runtime, context);
      history.assertCurrent();
      for (const turn of history.thread.turns) {
        if (expectedTurnId !== undefined && turn.id !== expectedTurnId) continue;
        for (const item of turn.items) {
          if (item.type === "userMessage" && item["clientId"] === clientId) {
            history.assertCurrent();
            if (expectedTurnId === undefined) {
              if (turn.status === "inProgress" && !runtime.state.terminalTurnIds.has(turn.id)
                && (runtime.state.activeTurnId === undefined || runtime.state.activeTurnId === turn.id)) {
                runtime.state.activeTurnId = turn.id;
              } else if (runtime.state.activeTurnId === turn.id) {
                runtime.state.activeTurnId = undefined;
              }
            }
            return turn;
          }
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  async #settleReconciledYieldTurn(
    runtime: SessionRuntime,
    claim: YieldContinuationClaim,
    turn: NativeTurn,
    hostGeneration: number
  ): Promise<void> {
    if (runtime.yieldContinuation !== claim || claim.continuationTurnId !== turn.id) return;
    const params: JsonObject = { threadId: runtime.threadId, turn: turn as unknown as JsonValue };
    observeYieldedExecNotification(runtime, "turn/completed", params);
    const completedPlan = runtime.runtimePolicy === "standard"
      ? observePlanReviewNotification(runtime, "turn/completed", params)
      : undefined;
    const translatedEvents = this.#translator.translate("turn/completed", params, runtime.state);
    const resolution = resolveYieldTurnCompletion(runtime, params, translatedEvents, completedPlan);
    const plan = resolution.plan;
    const schedulePlanReview = this.#registerPlanReview(runtime, plan, hostGeneration);
    for (const event of resolution.events) {
      if (!this.#matchesCallbackFence(runtime, hostGeneration)) return;
      const eventContext = event.type === "done" && plan?.context.registerCompletedPlanReview !== undefined
        ? plan.context : claim.context;
      await (claim.partnerLearningTurn?.emit ?? eventContext.emit)(event, {
        namespace: "codex.app_server",
        fields: { method: "turn/completed", reconciled: true }
      });
    }
    if (resolution.failure !== undefined) {
      await this.#emitYieldContinuationFailure(runtime, resolution.failure, hostGeneration);
    }
    schedulePlanReview?.();
    if (resolution.startClaim !== undefined) {
      this.#scheduleYieldContinuation(runtime, resolution.startClaim, hostGeneration);
    }
    if (resolution.logicalTerminal) this.#maybeReleaseManagedOperation(runtime);
  }

  #beginCompactionWait(runtime: SessionRuntime): Promise<void> {
    let resolveWait!: () => void;
    let rejectWait!: (error: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveWait = resolve;
      rejectWait = reject;
    });
    const timer = setTimeout(() => {
      this.#settleCompaction(runtime, adapterError({
        code: "CODEX_COMPACTION_TIMEOUT",
        message: "Codex did not confirm the native compaction boundary in time.",
        phase: "stream",
        retryable: false,
        stateMayHaveChanged: true,
        recovery: "Inspect the native thread before explicitly retrying compaction."
      }));
    }, this.#compactionTimeoutMs);
    timer.unref?.();
    runtime.compaction = { promise, resolve: resolveWait, reject: rejectWait, timer };
    return promise;
  }

  #settleCompaction(runtime: SessionRuntime, error?: unknown): void {
    const waiter = runtime.compaction;
    if (waiter === undefined) return;
    this.#releaseManagedOperation(runtime);
    runtime.compaction = undefined;
    clearTimeout(waiter.timer);
    if (error === undefined) waiter.resolve();
    else waiter.reject(error);
  }

  async #forkThread(runtime: SessionRuntime, context: AdapterContext, derivation: NativeSessionDerivation, nativeBoundaryId?: string,
    replacement?: { readonly expectedPrefix: readonly NativeTurn[]; readonly assertCurrent: () => void }
  ): Promise<{ readonly binding: NativeSessionBinding; readonly confirmed?: NativeThread }> {
    assertCodexDerivationTarget(context.target, derivation.target);
    await this.validateTarget(derivation.target);
    const hostGeneration = runtime.hostGeneration;
    const dispatchSignal = AbortSignal.any([context.signal, runtime.dispatchLifetime.signal]);
    const completedBoundary = replacement !== undefined ? {
      ...replacement, turnId: replacement.expectedPrefix.at(-1)!.id
    } : nativeBoundaryId !== undefined && derivation.completedSnapshot
      ? await this.#completedSnapshotBoundary(runtime, context, nativeBoundaryId) : undefined;
    const boundary = completedBoundary ?? (nativeBoundaryId === undefined ? undefined
      : await this.#resolveForkTurnId(runtime, context, nativeBoundaryId));
    const profileKey = await this.#activeProfileKey;
    const assertForkDispatch = () => {
      assertDispatchNotCancelled(dispatchSignal);
      if (!this.#matchesCoreFence(runtime, context)
        || runtime.hostGeneration !== hostGeneration
        || !runtime.host.isActiveGeneration(hostGeneration)) {
        throw adapterError({
          code: "CODEX_RUNTIME_GENERATION_STALE",
          message: "The Codex runtime changed before the derived Session could be dispatched.",
          phase: "dispatch",
          recovery: "Refresh the source Session before explicitly deriving a new Session."
        });
      }
      boundary?.assertCurrent();
    };
    assertForkDispatch();
    let response;
    try {
      const { managedRoute, smartRoute, processProviderId } = runtime;
      const modelProvider = processProviderId ?? smartRoute?.modelProviderId ?? (managedRoute && nativeManagedProviderId(managedRoute));
      const forkConfiguration: JsonObject = {
        ...(modelProvider === undefined ? {} : this.#nativeRouteConfiguration(runtime.host, managedRoute, smartRoute, processProviderId)),
        ...runtime.nativeConfiguration
      };
      for (const route of runtime.mcp?.routes ?? []) {
        delete forkConfiguration[`mcp_servers.${route.name}.url`];
        forkConfiguration[`mcp_servers.${route.name}.enabled`] = false;
      }
      response = await runtime.host.request("thread/fork", {
        threadId: runtime.threadId,
        ...(modelProvider === undefined ? {} : { modelProvider, ...(runtime.modelId === undefined ? {} : { model: runtime.modelId }) }),
        ...(boundary === undefined ? {} : { lastTurnId: boundary.turnId }),
        cwd: derivation.target.workspaceRoot,
        ...this.#executionEnvironments(context),
        excludeTurns: true,
        ...(Object.keys(forkConfiguration).length === 0 ? {} : { config: forkConfiguration })
      }, { mutation: true, signal: dispatchSignal, beforeDispatch: assertForkDispatch });
    } catch (error) {
      throw this.#requestFailure(error, "dispatch", "CODEX_SESSION_FORK_FAILED",
        error instanceof TransportFault ? error.stateMayHaveChanged : replacement === undefined || !(error instanceof RpcRemoteFault));
    }
    let threadId: string;
    try {
      threadId = stringValue(objectValue(objectValue(response.value, "fork result")["thread"], "fork thread")["id"], "fork thread id");
      if (!isValidNativeThreadId(threadId)) throw new ProtocolShapeError("Invalid fork thread identity");
    } catch (error) {
      throw this.#requestFailure(error, "dispatch", "CODEX_SESSION_FORK_INVALID_RESPONSE", true);
    }
    if (threadId === runtime.threadId || [...this.#sessions.values()].some((session) => session.threadId === threadId)) {
      throw adapterError({
        code: "CODEX_SESSION_FORK_IDENTITY_MISMATCH",
        message: "Codex did not return a distinct native thread for the fork.",
        phase: "dispatch",
        stateMayHaveChanged: true,
        recovery: "Refresh native Session discovery before explicitly retrying the fork."
      });
    }
    const binding = bindingForThread(threadId, context.generation + (replacement === undefined ? 0 : 1), profileKey);
    try {
      derivation.recordBinding(binding);
      this.#assertRuntimeFence(runtime, context, response.hostGeneration);
      let thread: NativeThread;
      try {
        thread = parseThreadResult(response.value);
      } catch (error) {
        throw this.#requestFailure(error, "dispatch", "CODEX_SESSION_FORK_INVALID_RESPONSE", true);
      }
      if (!(await nativeThreadMatchesWorkspace(thread, derivation.target.workspaceRoot))) {
        throw adapterError({
          code: "CODEX_SESSION_FORK_TARGET_MISMATCH",
          message: "The derived Codex native thread does not match the derived Target workspace.",
          phase: "dispatch",
          stateMayHaveChanged: true,
          recovery: "Inspect native Session discovery for the selected Target before explicitly retrying the fork."
        });
      }
      this.#assertRuntimeFence(runtime, context, response.hostGeneration);
      if (completedBoundary) {
        const copied = await this.#readCompleteHistoryFromHost({ host: runtime.host, hostGeneration: response.hostGeneration,
          threadId, workspaceRoot: derivation.target.workspaceRoot, remote: runtime.remote, signal: dispatchSignal, assertOwner: assertForkDispatch });
        if (copied.thread.turns.length !== completedBoundary.expectedPrefix.length
          || copied.thread.turns.some((turn, index) => fullTurnSignature(turn) !== fullTurnSignature(completedBoundary.expectedPrefix[index]))) {
          throw adapterError({ code: "CODEX_COMPLETED_SNAPSHOT_MISMATCH", message: "The native child did not preserve the exact completed history prefix.",
            phase: "dispatch", stateMayHaveChanged: true, recovery: replacement === undefined
              ? "Reconcile the original native derivation before creating another Side Chat."
              : "Reconcile the original native rewind before repeating the action." });
        }
        return { binding, confirmed: copied.thread };
      }
      return { binding };
    } finally {
      await runtime.host.releaseUnboundThread(threadId, response.hostGeneration).catch((error) => {
        throw this.#requestFailure(error, "shutdown", "CODEX_SESSION_FORK_DETACH_FAILED", true);
      });
      replacement?.assertCurrent();
    }
  }

  async #completedSnapshotBoundary(runtime: SessionRuntime, context: AdapterContext, entryId: string): Promise<{
    readonly turnId: string; readonly expectedPrefix: readonly NativeTurn[]; readonly assertCurrent: () => void;
  }> {
    if (!entryId || entryId.length > 512 || /[\u0000-\u001f]/u.test(entryId)) throw adapterError({ code: "CODEX_COMPLETED_SNAPSHOT_BOUNDARY_INVALID",
      message: "The completed native boundary is invalid.", phase: "probe", recovery: "Choose a completed assistant reply from the current native history." });
    const generation = runtime.hostGeneration, source = runtime.binding;
    const assertCurrent = () => {
      context.signal.throwIfAborted();
      if (!this.#matchesCoreFence(runtime, context) || runtime.binding.opaqueRef !== source.opaqueRef
        || runtime.hostGeneration !== generation || !runtime.host.isActiveGeneration(generation)) throw nativeHistoryReadFailure("STALE");
    };
    const readPrefix = async (): Promise<NativeTurn[]> => {
      const turns: NativeTurn[] = [], cursors = new Set<string>(); let cursor: string | undefined, bytes = 0;
      for (let pages = 0; pages < this.#maximumHistoryPages; pages++) {
        assertCurrent();
        const response = await runtime.host.request("thread/turns/list", { threadId: runtime.threadId, sortDirection: "asc", itemsView: "full", limit: 100,
          ...(cursor === undefined ? {} : { cursor }) }, { signal: context.signal, timeoutMs: this.#historyReadTimeoutMs, beforeDispatch: assertCurrent });
        assertCurrent(); bytes += serializedByteLength(response.value);
        if (response.hostGeneration !== generation || bytes > this.#maximumHistoryBytes) throw nativeHistoryReadFailure("SIZE_LIMIT");
        const page = parseFullTurnPage(response.value, { maximumTurns: 100, maximumItems: this.#maximumHistoryItems });
        for (const turn of page.turns) {
          if (turns.some(previous => previous.id === turn.id) || turns.length >= this.#maximumHistoryTurns) throw nativeHistoryReadFailure("SIZE_LIMIT");
          turns.push(turn);
          if (turn.id === entryId || turn.items.some(item => item.id === entryId)) {
            if (turn.status !== "completed" || !turn.items.some(item => item.type === "agentMessage")) throw adapterError({ code: "CODEX_COMPLETED_SNAPSHOT_BOUNDARY_INVALID",
              message: "The native boundary is not a completed assistant turn.", phase: "dispatch", recovery: "Choose a completed assistant reply from the current native history." });
            return turns;
          }
        }
        cursor = page.nextCursor;
        if (!cursor || cursors.has(cursor) || page.turns.length === 0) break; cursors.add(cursor);
      }
      throw adapterError({ code: "CODEX_COMPLETED_SNAPSHOT_BOUNDARY_MISSING", message: "The completed native boundary is unavailable.", phase: "probe",
        recovery: "Refresh the source's completed native history before opening a Side Chat." });
    };
    const expectedPrefix = await readPrefix(), confirmed = await readPrefix(); assertCurrent();
    if (expectedPrefix.length !== confirmed.length || expectedPrefix.some((turn, index) => fullTurnSignature(turn) !== fullTurnSignature(confirmed[index]))) throw nativeHistoryReadFailure("STALE");
    return { turnId: expectedPrefix.at(-1)!.id, expectedPrefix, assertCurrent };
  }

  async #resolveForkTurnId(runtime: SessionRuntime, context: AdapterContext, nativeBoundaryId: string): Promise<{ readonly turnId: string; readonly assertCurrent: () => void }> {
    if (nativeBoundaryId.length === 0 || nativeBoundaryId.length > 512 || /[\u0000-\u001f]/.test(nativeBoundaryId)) {
      throw adapterError({
        code: "CODEX_FORK_BOUNDARY_INVALID",
        message: "The selected Codex fork boundary is invalid.",
        phase: "dispatch",
        recovery: "Choose a durable message from the current native thread."
      });
    }
    let history;
    try {
      history = await this.#readCompleteHistory(runtime, context);
    } catch (error) {
      throw this.#requestFailure(error, "probe", "CODEX_FORK_BOUNDARY_UNAVAILABLE", false);
    }
    history.assertCurrent();
    const turn = history.thread.turns.find((candidate) => candidate.id === nativeBoundaryId || candidate.items.some((item) =>
      item.id === nativeBoundaryId || (item.type === "userMessage" && item["clientId"] === nativeBoundaryId)
    ));
    if (turn === undefined) {
      throw adapterError({
        code: "CODEX_FORK_BOUNDARY_NOT_FOUND",
        message: "The selected message is not present in the durable Codex thread.",
        phase: "dispatch",
        retryable: true,
        recovery: "Refresh the native thread and choose a visible durable message."
      });
    }
    if (turn.status === "inProgress") {
      throw adapterError({
        code: "CODEX_FORK_BOUNDARY_BUSY",
        message: "Codex cannot fork through an in-progress turn.",
        phase: "dispatch",
        retryable: true,
        recovery: "Wait for the turn to finish or interrupt it before forking."
      });
    }
    return { turnId: turn.id, assertCurrent: history.assertCurrent };
  }

  async #readCompleteHistory(runtime: SessionRuntime, context: AdapterContext): Promise<{
    readonly thread: NativeThread;
    readonly assertCurrent: () => void;
  }> {
    const binding = runtime.binding;
    const hostGeneration = runtime.hostGeneration;
    const threadId = runtime.threadId;
    const historyRevision = runtime.host.historyRevision(threadId, hostGeneration);
    return this.#readCompleteHistoryFromHost({
      host: runtime.host,
      hostGeneration,
      threadId,
      workspaceRoot: runtime.reviewWorkingDirectory ?? runtime.targetWorkspaceRoot,
      remote: runtime.remote,
      signal: AbortSignal.any([context.signal, runtime.dispatchLifetime.signal]),
      assertOwner: () => {
      this.#assertHistoryRuntimeFence(runtime, context, binding, hostGeneration);
      if (historyRevision === undefined || runtime.host.historyRevision(threadId, hostGeneration) !== historyRevision) {
        throw nativeHistoryReadFailure("STALE");
      }
      }
    });
  }
  async #readDispatchHistory(runtime: SessionRuntime, context: AdapterContext): Promise<{ readonly thread: NativeThread; readonly assertCurrent: () => void }> {
    const fresh = this.#freshNativeHistory.get(runtime), generation = runtime.hostGeneration, binding = runtime.binding;
    if (fresh && runtime.host.contentRevision(runtime.threadId, generation) === fresh.revision) {
      // A new paginated native thread has no rollout to enumerate until its
      // first user entry. The actual thread/start response proves its empty
      // history; any subsequent entry notification invalidates that proof at
      // wire arrival, including while the Source is persisting its fence.
      const assertCurrent = () => {
        this.#assertHistoryRuntimeFence(runtime, context, binding, generation);
        if (runtime.host.contentRevision(runtime.threadId, generation) !== fresh.revision) throw nativeHistoryReadFailure("STALE");
      };
      assertCurrent(); return { thread: fresh.thread, assertCurrent };
    }
    return this.#readCompleteHistory(runtime, context);
  }

  async #retireNativeAuthenticationRuntime(runtime: SessionRuntime): Promise<void> {
    if (runtime.closed || this.#sessions.get(runtime.sessionId) !== runtime) return;
    const activeTurnId = runtime.state.activeTurnId;
    const yieldClaim = runtime.yieldContinuation;
    if (activeTurnId === undefined && (yieldClaim?.state === "starting"
      || yieldClaim?.state === "active"
      || (yieldClaim === undefined && runtime.yieldContinuationStartFlight !== undefined))) {
      throw adapterError({
        code: "CODEX_AUTH_RUNTIME_RETIREMENT_UNKNOWN",
        message: "The credential-bearing Codex runtime may own a continuation turn without a confirmed native identity.",
        phase: "shutdown",
        retryable: true,
        stateMayHaveChanged: true,
        recovery: "Keep the Provider fenced and inspect the exact native thread before retrying sign-out."
      });
    }
    const ownedProductWork = runtimeHasProductWork(runtime);
    const revokedTurnFailure = ownedProductWork ? nativeAuthenticationRevokedTurnFailure() : undefined;
    if (activeTurnId !== undefined) {
      try {
        const response = await runtime.host.request("turn/interrupt", {
          threadId: runtime.threadId,
          turnId: activeTurnId
        }, {
          mutation: true,
          signal: runtime.dispatchLifetime.signal,
          beforeDispatch: () => {
            runtime.assertExecutionCurrent();
            if (runtime.closed || this.#sessions.get(runtime.sessionId) !== runtime) {
              throw new Error("The credential-bearing Codex runtime is no longer current.");
            }
          }
        });
        if (response.hostGeneration !== runtime.hostGeneration) {
          throw new Error("The credential-bearing Codex runtime generation changed during retirement.");
        }
      } catch (error) {
        throw adapterError({
          code: "CODEX_AUTH_RUNTIME_RETIREMENT_UNKNOWN",
          message: "The credential-bearing Codex runtime did not confirm native turn retirement.",
          phase: "shutdown",
          retryable: true,
          stateMayHaveChanged: true,
          recovery: "Keep the Provider fenced and inspect the exact native thread before retrying sign-out."
        });
      }
    } else if (runtime.nativeTasks.hasActiveTasks()) {
      throw adapterError({
        code: "CODEX_AUTH_RUNTIME_RETIREMENT_UNKNOWN",
        message: "The credential-bearing Codex runtime still owns native background work without a stoppable root turn.",
        phase: "shutdown",
        retryable: true,
        stateMayHaveChanged: true,
        recovery: "Keep the Provider fenced and inspect the exact native thread before retrying sign-out."
      });
    }
    let terminalContext: AdapterContext | undefined;
    const ownsRootTerminal = yieldClaim === undefined
      ? runtime.yieldTerminalOwner === undefined
      : claimYieldProductTerminal(runtime, yieldClaim);
    if (activeTurnId !== undefined
      && runtime.state.activeTurnId === activeTurnId
      && !runtime.state.terminalTurnIds.has(activeTurnId)) {
      // Claim the exact root terminal before any awaited publication so a
      // late native turn/completed notification cannot publish a second one.
      runtime.state.terminalTurnIds.add(activeTurnId);
      runtime.state.activeTurnId = undefined;
      terminalContext = yieldClaim?.context ?? runtime.activeTurnContext ?? runtime.context;
      runtime.activeTurnContext = undefined;
    } else if (yieldClaim !== undefined && yieldClaim.state === "awaiting") {
      terminalContext = yieldClaim.context;
    }
    if (yieldClaim !== undefined) this.#cancelYieldContinuation(runtime);
    runtime.dispatchLifetime.abort();
    await this.#emitNativeTaskPayloads(
      runtime,
      runtime.nativeTasks.terminateActive(
        revokedTurnFailure === undefined ? "stopped" : "failed",
        revokedTurnFailure
      ),
      runtime.hostGeneration,
      "runtime/auth_revoked",
      false,
      false
    ).catch(() => undefined);
    if (ownsRootTerminal && terminalContext !== undefined && revokedTurnFailure !== undefined) {
      await (runtime.partnerLearningTurn?.emit ?? terminalContext.emit)({
        type: "error",
        error: revokedTurnFailure,
        terminal: true
      }, {
        namespace: "codex.app_server",
        fields: { method: "runtime/auth_revoked" }
      }).catch(() => undefined);
      await (runtime.partnerLearningTurn?.emit ?? terminalContext.emit)({ type: "done", outcome: "failed" }, {
        namespace: "codex.app_server",
        fields: { method: "runtime/auth_revoked" }
      }).catch(() => undefined);
    }
    runtime.closed = true;
    this.#settleCompaction(runtime, adapterError({
      code: "CODEX_COMPACTION_INTERRUPTED",
      message: "The Codex Provider credential was revoked during native compaction.",
      phase: "shutdown",
      stateMayHaveChanged: true,
      recovery: "Sign in again, resume the native thread, and inspect its compaction state."
    }));
    if (this.#sessions.get(runtime.sessionId) === runtime) this.#sessions.delete(runtime.sessionId);
    this.#cancelPendingServerRequests(runtime);
    await this.#releaseRuntimeSubscription(runtime, true);
    await this.#closeNativeEnvironment(runtime.sessionId);
  }

  async #readRemoteCompleteHistory(
    scope: CodexReadScope,
    binding: NativeSessionBinding,
    context: AdapterContext
  ): Promise<{ readonly thread: NativeThread; readonly assertCurrent: () => void }> {
    const hostGeneration = scope.hostGeneration;
    if (hostGeneration === undefined) throw remoteRuntimeStale();
    const threadId = threadIdFromBinding(binding);
    return this.#readCompleteHistoryFromHost({
      host: scope.host,
      hostGeneration,
      threadId,
      workspaceRoot: scope.workspaceRoot,
      remote: true,
      signal: context.signal,
      assertOwner: () => this.#assertRemoteHistoryFence(scope, binding, context, hostGeneration)
    });
  }

  async #readCompleteHistoryFromHost(input: {
    readonly host: AppServerHost;
    readonly hostGeneration: number;
    readonly threadId: string;
    readonly workspaceRoot: string;
    readonly remote: boolean;
    readonly signal: AbortSignal;
    readonly assertOwner: () => void;
  }): Promise<{ readonly thread: NativeThread; readonly assertCurrent: () => void }> {
    const deadline = performance.now() + this.#historyReadTimeoutMs;
    const timedOut = new AbortController();
    const signal = AbortSignal.any([input.signal, timedOut.signal]);
    const timer = setTimeout(() => timedOut.abort(), this.#historyReadTimeoutMs);
    timer.unref?.();
    const assertCurrent = (): void => {
      if (timedOut.signal.aborted || performance.now() >= deadline) throw nativeHistoryReadFailure("TIMEOUT");
      if (signal.aborted) throw nativeHistoryReadFailure("CANCELLED");
      input.assertOwner();
      if (!input.host.isActiveGeneration(input.hostGeneration)) throw nativeHistoryReadFailure("STALE");
    };
    let bytes = 0;
    const request = async (method: string, params: JsonObject): Promise<JsonValue> => {
      assertCurrent();
      const result = await waitForAbortable(input.host.request(method, params, {
        signal, timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())), beforeDispatch: assertCurrent
      }), signal, () => nativeHistoryReadFailure(timedOut.signal.aborted ? "TIMEOUT" : "CANCELLED"));
      assertCurrent();
      if (result.hostGeneration !== input.hostGeneration) throw nativeHistoryReadFailure("STALE");
      bytes += serializedByteLength(result.value);
      if (bytes > this.#maximumHistoryBytes) throw nativeHistoryReadFailure("SIZE_LIMIT");
      return result.value;
    };
    const readMetadata = async (): Promise<NativeThread> => {
      const value = await request("thread/read", { threadId: input.threadId, includeTurns: false });
      const raw = objectValue(objectValue(value, "thread metadata result")["thread"], "thread metadata");
      if (!Array.isArray(raw["turns"]) || raw["turns"].length !== 0) {
        throw new ProtocolShapeError("thread metadata must not contain history turns");
      }
      const thread = parseThreadResult(value);
      await waitForAbortable(assertNativeThreadTarget(
        thread, input.threadId, input.workspaceRoot, "probe", input.remote
      ), signal, () => nativeHistoryReadFailure(timedOut.signal.aborted ? "TIMEOUT" : "CANCELLED"));
      assertCurrent();
      return thread;
    };
    try {
      assertCurrent();
      const metadata = await readMetadata();
      const turns: NativeTurn[] = [];
      const turnIds = new Set<string>();
      const itemIds = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      let items = 0;
      do {
        if (++pages > this.#maximumHistoryPages) throw nativeHistoryReadFailure("SIZE_LIMIT");
        const page = parseFullTurnPage(await request("thread/turns/list", {
          threadId: input.threadId, sortDirection: "asc", itemsView: "full", limit: 100,
          ...(cursor === undefined ? {} : { cursor })
        }), { maximumTurns: 100, maximumItems: this.#maximumHistoryItems });
        assertCurrent();
        if (turns.length + page.turns.length > this.#maximumHistoryTurns) throw nativeHistoryReadFailure("SIZE_LIMIT");
        for (const turn of page.turns) {
          if (turnIds.has(turn.id) || itemIds.has(turn.id)) throw new ProtocolShapeError("native history contains duplicate identities");
          turnIds.add(turn.id);
          items += turn.items.length;
          if (items > this.#maximumHistoryItems) throw nativeHistoryReadFailure("SIZE_LIMIT");
          for (const item of turn.items) {
            if (itemIds.has(item.id) || turnIds.has(item.id)) throw new ProtocolShapeError("native history contains duplicate identities");
            itemIds.add(item.id);
          }
          turns.push(turn);
        }
        cursor = page.nextCursor;
        if (cursor !== undefined) {
          if (page.turns.length === 0 || cursors.has(cursor)) throw new ProtocolShapeError("native history pagination did not advance");
          cursors.add(cursor);
        }
      } while (cursor !== undefined);

      // Public pages have no atomic snapshot token. Re-read the newest full turn
      // and metadata as optimistic evidence, in addition to the wire-arrival fence.
      const tail = parseFullTurnPage(await request("thread/turns/list", {
        threadId: input.threadId, sortDirection: "desc", itemsView: "full", limit: 1
      }), { maximumTurns: 1, maximumItems: this.#maximumHistoryItems });
      const latestMetadata = await readMetadata();
      assertCurrent();
      if (JSON.stringify(metadata) !== JSON.stringify(latestMetadata)
        || (turns.length > 1) !== (tail.nextCursor !== undefined)
        || fullTurnSignature(turns.at(-1)) !== fullTurnSignature(tail.turns[0])) {
        throw nativeHistoryReadFailure("STALE");
      }
      return { thread: { ...latestMetadata, turns }, assertCurrent };
    } finally {
      clearTimeout(timer);
    }
  }

  #descriptor(input: {
    readonly version: string;
    readonly health: BackendDescriptor["health"];
    readonly installationState: NonNullable<BackendDescriptor["installationState"]>;
    readonly authenticationState: NonNullable<BackendDescriptor["authenticationState"]>;
    readonly diagnostics: readonly string[];
    readonly error?: NonNullable<BackendDescriptor["error"]>;
  }): BackendDescriptor {
    return {
      id: this.id,
      adapterKind: "codex",
      instanceGeneration: this.#instanceGeneration,
      displayName: "Codex",
      version: input.version,
      health: input.health,
      installationState: input.installationState,
      authenticationState: input.authenticationState,
      ...(input.error === undefined ? {} : { error: input.error }),
      capabilities: this.#capabilities(input.installationState === "installed"),
      providers: [{
        providerId: this.#providerId,
        displayName: "OpenAI",
        accessKind: codexProviderAccessKind(this.#account),
        ...(codexProviderAccessKind(this.#account) === "subscription" ? { accessProduct: "ChatGPT" } : {}),
        providesModelPricing: true,
        api: "openai-responses",
        authenticationState: input.authenticationState,
        loginMethods: this.#account?.loginMethods ?? [],
        supportsLogin: this.#account?.supportsLogin === true,
        supportsLogout: this.#account?.supportsLogout === true,
        supportsRefresh: input.installationState === "installed",
        supportsModelRefresh: input.installationState === "installed",
        credentialSurfaces: [{
          surfaceId: "image-generation",
          capability: "image_generation",
          kind: "api_key",
          executionApi: "openai-images",
          models: [{ modelId: "gpt-image-2", displayName: "GPT Image 2" }]
        }]
      }, ...(this.#managedProviders?.listProviders().filter((provider) => provider.providerId !== this.#providerId) ?? [])],
      models: this.#withManagedModels(this.#models),
      ...(this.#managedProviders === undefined ? {} : { providerRuntimeSupport: CODEX_MANAGED_PROVIDER_SUPPORT }),
      tools: [],
      diagnostics: input.diagnostics
    };
  }

  #capabilities(installed: boolean): ReadonlyMap<string, Capability> {
    const supported = new Set<KnownCapability>([
      "model.working_context",
      "session.discovery",
      "session.catalog",
      "session.preview",
      "session.ai_rename",
      "session.resume",
      "session.detach",
      "session.fork",
      "session.side_chat",
      "session.prewarm",
      "session.clone",
      "workspace.derive",
      "session.rewind",
      "session.rewind_to_start",
      "turn.stream",
      "turn.abort",
      "turn.graceful_stop",
      "turn.steer",
      "input.text",
      "input.file",
      "input.mention",
      "model.list",
      "model.switch",
      "provider.refresh",
      "provider.model_refresh",
      "provider.account_usage",
      "permission.modes",
      "permission.change",
      "context.usage",
      "context.compact",
      "interaction.permission",
      "interaction.question"
    ]);
    if (this.#hosted === undefined) supported.add("session.message_delete");
    if (this.#hosted === undefined && versionFromUserAgent(this.#host.initializeResult?.userAgent) === CODEX_APP_SERVER_VERSION) {
      supported.add("session.portable_transfer");
    }
    if (this.#managedProviders !== undefined) supported.add("provider.managed_catalog");
    if (this.#resolveNativeSkills !== undefined) { supported.add("runtime.resources"); supported.add("runtime.commands"); }
    if (this.#resolveNativeMemoryEnabled !== undefined && supportsNativeMemoryRuntime(this.#host)) {
      supported.add("memory.native");
    }
    if (this.#models.some((model) => model.thinkingLevels.length > 0)) supported.add("model.effort");
    if (this.#models.some((model) => model.supportsFastMode || model.supportsUltrafastMode)) supported.add("model.fast_mode");
    if (this.#account?.supportsLogin === true) supported.add("provider.login");
    if (this.#account?.supportsLogout === true) supported.add("provider.logout");
    if (this.#hosted === undefined && this.#account?.authenticationState === "authenticated" && this.#account.authMode === "chatgpt"
      && (this.#ownsHost || this.#accountHostOptions.transportFactory !== undefined || this.#accountHostOptions.transport?.command !== undefined)
      && versionFromUserAgent(this.#host.initializeResult?.userAgent) === CODEX_APP_SERVER_VERSION) supported.add("provider.account_resets");
    if (this.#resolvers.readBlob !== undefined) supported.add("input.image");
    if (this.#host.processInspectionSupported) supported.add("runtime.process_usage");
    const isolatedReviewSupported = supportsIsolatedReview(this.#host.initializeResult?.userAgent);
    if (isolatedReviewSupported) supported.add("review.isolated");
    const nativeCollaborationSupported = supportsNativeCollaboration(this.#host.initializeResult?.userAgent);
    if (nativeCollaborationSupported) {
      supported.add("plan_mode");
      supported.add("interaction.plan_review");
      supported.add("background.tasks");
      supported.add("subagents.list");
      supported.add("subagents.detail");
      supported.add("subagents.transcript");
      if (this.#smartRouting !== undefined && this.#managedProviders?.prepareSmartRouting !== undefined) {
        supported.add("subagents.smart_routing");
      }
    }
    for (const capability of this.#hostCapabilities) supported.add(capability);
    return new Map(CAPABILITIES.map((key): [string, Capability] => {
      const implemented = supported.has(key);
      const available = key === "session.catalog" || key === "session.preview" || (installed && implemented);
      return [key, {
        key,
        supported: available,
        ...(!available && !installed
          ? { reason: "upstream_missing" as const }
          : key === "review.isolated" && !isolatedReviewSupported
            ? { reason: "upstream_missing" as const }
          : key === "memory.native" && this.#resolveNativeMemoryEnabled !== undefined
              && !supportsNativeMemoryRuntime(this.#host)
            ? { reason: "upstream_missing" as const }
          : key === "runtime.process_usage" && !this.#host.processInspectionSupported
            ? { reason: "platform_limited" as const }
          : (key === "plan_mode"
              || key === "interaction.plan_review"
              || key === "background.tasks"
              || key === "subagents.list"
              || key === "subagents.detail"
              || key === "subagents.transcript"
              || key === "subagents.smart_routing")
              && !nativeCollaborationSupported
            ? { reason: "upstream_missing" as const }
          : !available && !implemented
            ? { reason: "not_implemented" as const }
            : {}),
        ...(key === "permission.modes" ? { options: ["ask", "auto", "bypassPermissions"] } : {}),
        ...(key === "turn.steer" && available && this.#hosted === undefined ? {
          options: ["same_turn", "files", ...(this.#resolvers.readBlob === undefined ? [] : ["images"])]
        } : {}),
        ...(key === "session.message_delete" && available ? { options: [SESSION_REWIND_SERVICE_NODE_ONLY_OPTION] } : {}),
        ...(key === "session.portable_transfer" && available ? { options: [SESSION_REWIND_SERVICE_NODE_ONLY_OPTION] } : {}),
        ...(key === "model.fast_mode" ? { options: [
          ...(this.#models.some(model => model.supportsFastMode) ? ["fast"] : []),
          ...(this.#models.some(model => model.supportsUltrafastMode) ? ["ultrafast"] : [])
        ] } : {}),
        ...(key === "runtime.resources" && available ? { options: ["skill"] } : {}),
        ...(key === "input.image" && available ? { options: NATIVE_PROMPT_IMAGE_MEDIA_TYPES } : {}),
        ...(key === "input.mention" && available
          ? { options: ["workspace_file", "workspace_directory_local", ...(this.#resolvers.resolveArtifactMention === undefined ? [] : ["artifact"]),
              ...(this.#resolveNativeSkills === undefined ? [] : ["resource"])] }
          : {}),
        ...(key === "provider.login" && this.#account?.supportsLogin === true
          ? { options: [...this.#account.loginMethods] }
          : {}),
        ...(key === "memory.native" && available && this.#resolveNativeMemoryEnabled !== undefined
          && supportsNativeMemoryRuntime(this.#host)
          ? { options: [
              MEMORY_NATIVE_LIVE_LOCAL_OPTION,
              MEMORY_NATIVE_RESET_LOCAL_OPTION
            ] }
          : {})
      }];
    }));
  }

  #matchesCoreFence(runtime: SessionRuntime, context: AdapterContext): boolean {
    return !runtime.closed
      && runtime.policyRevoked !== true
      && runtime.sessionId === context.sessionId
      && runtime.targetId === context.target.id
      && context.target.backendId === this.id
      && runtime.remote === (context.target.remoteWorkspace !== undefined)
      && (runtime.remote || equalNativePaths(runtime.targetWorkspaceRoot, context.target.workspaceRoot))
      && sameRemoteWorkspace(runtime.context.target.remoteWorkspace, context.target.remoteWorkspace)
      && parseNativeReference(runtime.binding.opaqueRef).profileKey === runtime.profileKey
      && runtime.sessionGeneration === context.generation
      && runtime.runtimePolicy === (context.runtimePolicy === "review_read_only" ? "review_read_only" : "standard")
      && runtime.context.projectSnapshot?.commit === context.projectSnapshot?.commit
      && runtime.context.privateMemoryDisabled === context.privateMemoryDisabled
      && runtime.backendInstanceGeneration === this.#instanceGeneration
      && runtime.backendInstanceGeneration === backendGeneration(context)
      && this.#sessions.get(context.sessionId) === runtime;
  }

  #isRuntimeCurrent(runtime: SessionRuntime, hostGeneration: number): boolean {
    return this.#matchesCallbackFence(runtime, hostGeneration)
      && runtime.host.isActiveGeneration(hostGeneration);
  }

  #matchesCallbackFence(runtime: SessionRuntime, hostGeneration: number): boolean {
    return this.#isExecutionAuthorityCurrent(runtime)
      && !runtime.closed
      && runtime.policyRevoked !== true
      && runtime.hostGeneration === hostGeneration
      && runtime.targetId === runtime.context.target.id
      && runtime.context.target.backendId === this.id
      && runtime.remote === (runtime.context.target.remoteWorkspace !== undefined)
      && (runtime.remote || equalNativePaths(runtime.targetWorkspaceRoot, runtime.context.target.workspaceRoot))
      && parseNativeReference(runtime.binding.opaqueRef).profileKey === runtime.profileKey
      && runtime.sessionGeneration === runtime.context.generation
      && runtime.runtimePolicy === (runtime.context.runtimePolicy === "review_read_only" ? "review_read_only" : "standard")
      && runtime.backendInstanceGeneration === this.#instanceGeneration
      && runtime.backendInstanceGeneration === backendGeneration(runtime.context)
      && this.#sessions.get(runtime.sessionId) === runtime;
  }

  #isExecutionAuthorityCurrent(runtime: SessionRuntime): boolean {
    try { runtime.assertExecutionCurrent(); return true; }
    catch { return false; }
  }

  #mcpCanRemain(runtime: SessionRuntime, allowPending = false): boolean {
    if (runtime.mcpPending) return allowPending;
    if (runtime.mcp === undefined) return true;
    if (!runtime.remote && !this.#hostedMcpBridge && runtime.mcp.routes.length === 0) {
      const fresh = this.#freshNativeHistory.get(runtime);
      if (this.#prepareLocalMcpBridge === undefined || fresh === undefined
        || runtime.host.contentRevision(runtime.threadId, runtime.hostGeneration) !== fresh.revision) {
        return runtimeHasProductWork(runtime) || runtime.nativeTasks.hasActiveTasks();
      }
    }
    try {
      runtime.mcp.assertCurrent();
      return true;
    } catch {
      return runtimeHasProductWork(runtime) || runtime.nativeTasks.hasActiveTasks();
    }
  }

  #assertRuntimeFence(
    runtime: SessionRuntime,
    context: AdapterContext,
    hostGeneration: number,
    requireHostActive = true
  ): void {
    if (!this.#isExecutionAuthorityCurrent(runtime)
      || !this.#matchesCoreFence(runtime, context)
      || runtime.hostGeneration !== hostGeneration
      || (requireHostActive && !runtime.host.isActiveGeneration(hostGeneration))) {
      throw adapterError({
        code: "CODEX_RUNTIME_GENERATION_STALE",
        message: "The Codex runtime generation changed before the result could be committed.",
        phase: "stream",
        stateMayHaveChanged: true,
        recovery: "Refresh the Session and Backend instance before retrying."
      });
    }
  }

  #assertHistoryRuntimeFence(
    runtime: SessionRuntime,
    context: AdapterContext,
    binding: NativeSessionBinding,
    hostGeneration: number
  ): void {
    this.#assertRuntimeFence(runtime, context, hostGeneration);
    const contextBinding = context.binding;
    if (contextBinding === undefined
      || contextBinding.generation !== context.generation
      || contextBinding.generation !== binding.generation
      || contextBinding.opaqueRef !== binding.opaqueRef
      || runtime.binding.generation !== binding.generation
      || runtime.binding.opaqueRef !== binding.opaqueRef
      || threadIdFromBinding(contextBinding) !== runtime.threadId
      || threadIdFromBinding(binding) !== runtime.threadId
      || threadIdFromBinding(runtime.binding) !== runtime.threadId) {
      throw adapterError({
        code: "CODEX_SESSION_BINDING_MISMATCH",
        message: "The Codex native history binding changed before the read could be committed.",
        phase: "probe",
        recovery: "Refresh the durable Session binding before reading native history."
      });
    }
  }

  #assertRuntimeDispatchFence(
    runtime: SessionRuntime,
    context: AdapterContext,
    hostGeneration: number
  ): void {
    runtime.nativeSkills?.assertCurrent();
    this.#assertNativeAuthenticationAdmission(runtime.nativeAuthenticationAdmission);
    let executionCurrent = true;
    try { runtime.assertExecutionCurrent(); }
    catch { executionCurrent = false; }
    if (executionCurrent
      && this.#matchesCoreFence(runtime, context)
      && runtime.hostGeneration === hostGeneration
      && runtime.host.isActiveGeneration(hostGeneration)) return;
    throw adapterError({
      code: "CODEX_RUNTIME_GENERATION_STALE",
      message: "The Codex runtime changed before input dispatch.",
      phase: "dispatch",
      stateMayHaveChanged: false,
      recovery: "Refresh the Session and Backend instance before sending the input."
    });
  }

  #assertRemoteHistoryFence(
    scope: CodexReadScope,
    binding: NativeSessionBinding,
    context: AdapterContext,
    hostGeneration: number
  ): void {
    this.#assertContextTarget(context, context.target);
    scope.assertCurrent();
    const currentBinding = context.binding;
    if (currentBinding === undefined
      || currentBinding.generation !== context.generation
      || binding.generation !== context.generation
      || currentBinding.opaqueRef !== binding.opaqueRef
      || threadIdFromBinding(currentBinding) !== threadIdFromBinding(binding)) {
      throw adapterError({
        code: "CODEX_SESSION_BINDING_MISMATCH",
        message: "The remote Codex native history binding changed before the read could be committed.",
        phase: "probe",
        recovery: "Refresh the durable Session binding before reading native history."
      });
    }
    if (parseNativeReference(binding.opaqueRef).profileKey !== scope.profileKey
      || !scope.host.isActiveGeneration(hostGeneration)) {
      throw nativeHistoryReadFailure("STALE");
    }
  }

  #assertStandardRuntime(runtime: SessionRuntime, operation: string): void {
    if ((runtime.context.persistentReadOnly === "side_chat" || runtime.context.projectSnapshot) && operation === "read native history") return;
    if (runtime.runtimePolicy === "standard") return;
    throw adapterError({
      code: "CODEX_REVIEW_OPERATION_DENIED",
      message: `The isolated Codex reviewer cannot ${operation}.`,
      phase: "dispatch",
      recovery: "Perform this operation in a standard Session instead."
    });
  }

  #resumeBindingForContext(binding: NativeSessionBinding, context: AdapterContext): NativeSessionBinding {
    this.#assertBackendContext(context);
    if (!Number.isSafeInteger(context.generation) || context.generation < 1) {
      throw adapterError({
        code: "CODEX_SESSION_BINDING_MISMATCH",
        message: "The Codex Session generation is invalid.",
        phase: "provision",
        recovery: "Refresh the durable Session binding before resuming the native thread."
      });
    }
    const threadId = threadIdFromBinding(binding);
    const sameGeneration = binding.generation === context.generation;
    const nextGeneration = binding.generation === context.generation - 1;
    if (!sameGeneration && !nextGeneration) {
      throw adapterError({
        code: "CODEX_SESSION_BINDING_MISMATCH",
        message: "The Codex native Session binding belongs to another Session generation.",
        phase: "provision",
        recovery: "Refresh the durable Session binding before resuming the native thread."
      });
    }
    const currentBinding = context.binding;
    if (currentBinding === undefined) {
      if (!sameGeneration) {
        throw adapterError({
          code: "CODEX_SESSION_BINDING_MISMATCH",
          message: "The next Codex Session generation has no current binding proof.",
          phase: "provision",
          recovery: "Refresh the durable Session binding before resuming the native thread."
        });
      }
      return binding;
    }
    const currentThreadId = threadIdFromBinding(currentBinding);
    if (currentBinding.generation !== context.generation
      || currentBinding.opaqueRef !== binding.opaqueRef
      || currentThreadId !== threadId) {
      throw adapterError({
        code: "CODEX_SESSION_BINDING_MISMATCH",
        message: "The Codex native Session binding does not prove same-thread generation continuity.",
        phase: "provision",
        recovery: "Refresh the durable Session binding before resuming the native thread."
      });
    }
    return currentBinding;
  }

  #assertContextTarget(context: AdapterContext, target: TargetDescriptor): void {
    this.#assertBackendContext(context);
    if (context.target.id !== target.id
      || context.target.backendId !== this.id
      || target.backendId !== this.id
      || !equalNativePaths(context.target.workspaceRoot, target.workspaceRoot)
      || !sameRemoteWorkspace(context.target.remoteWorkspace, target.remoteWorkspace)) {
      throw adapterError({
        code: "CODEX_CONTEXT_TARGET_MISMATCH",
        message: "The Codex operation context does not match the requested Target.",
        phase: "provision",
        recovery: "Retry through the owning Session and Target."
      });
    }
  }

  #assertTargetBackend(target: TargetDescriptor): void {
    if (target.backendId === this.id) return;
    throw adapterError({ code: "CODEX_TARGET_BACKEND_MISMATCH", message: "The selected Target belongs to another Backend instance.",
      phase: "provision", recovery: "Choose a Target owned by this Codex Backend instance." });
  }

  #assertBackendContext(context: AdapterContext): void {
    if (this.#hosted) this.#hosted.assertContext(context);
    else if (context.hostedExecution) throw new TypeError("The selected native Adapter has no hosted executor.");
    if (backendGeneration(context) !== this.#instanceGeneration) {
      throw adapterError({
        code: "CODEX_BACKEND_GENERATION_STALE",
        message: "The operation belongs to a different Codex Backend instance generation.",
        phase: "provision",
        stateMayHaveChanged: false,
        recovery: "Acquire the current Backend instance before retrying the operation."
      });
    }
  }

  #requestFailure(
    error: unknown,
    phase: "probe" | "provision" | "dispatch" | "shutdown",
    code: string,
    stateMayHaveChanged: boolean
  ) {
    if (error instanceof Error && "publicError" in error) return error;
    const retryable = error instanceof TransportFault
      || (error instanceof RpcRemoteFault && error.rpcCode === -32001);
    return adapterError({
      code,
      message: phase === "probe"
        ? "The Codex app-server could not provide the requested stable state."
        : phase === "shutdown"
          ? "The Codex native Session cleanup did not complete."
          : phase === "provision"
            ? "The Codex native Session could not be prepared."
            : "The Codex app-server rejected the native operation.",
      phase,
      retryable,
      stateMayHaveChanged: stateMayHaveChanged || (error instanceof TransportFault && error.stateMayHaveChanged),
      recovery: stateMayHaveChanged
        ? "Refresh the native thread before explicitly retrying the operation."
        : "Verify Codex health and stable protocol availability before retrying."
    });
  }

  #nativeThreadReadFailure(error: unknown, phase: "probe" | "provision") {
    if (error instanceof RpcRemoteFault && error.rpcCode === -32602) {
      return adapterError({
        code: "NATIVE_SESSION_CONTINUITY_GAP",
        message: "The validated Codex native thread is not materialized in the current app-server state.",
        phase,
        retryable: false,
        stateMayHaveChanged: false,
        recovery: "Recreate only when the product task is durably proven to have accepted no input."
      });
    }
    return this.#requestFailure(error, phase, "CODEX_NATIVE_SESSION_UNAVAILABLE", false);
  }

  #nativeThreadResumeFailure(error: unknown) {
    if (error instanceof RpcRemoteFault && error.rpcCode === -32600) {
      return adapterError({
        code: "NATIVE_SESSION_CONTINUITY_GAP",
        message: "The validated Codex native thread cannot be resumed by the current app-server state.",
        phase: "provision",
        retryable: false,
        stateMayHaveChanged: false,
        recovery: "Recreate only when the product task is durably proven to have accepted no input."
      });
    }
    return this.#requestFailure(error, "provision", "CODEX_NATIVE_SESSION_UNAVAILABLE", false);
  }

  async #prepareNativeMemory(
    scope: CodexReadScope,
    runtimePolicy: "standard" | "review_read_only",
    signal?: AbortSignal
  ): Promise<void> {
    if (this.#hosted !== undefined || scope.remote || runtimePolicy === "review_read_only" || this.#resolveNativeMemoryEnabled === undefined) return;
    await this.#withNativeMemoryReconcile(async () => {
      scope.assertCurrent();
      try {
        await scope.host.ensureStarted();
      } catch (error) {
        throw this.#requestFailure(error, "provision", "CODEX_NATIVE_MEMORY_RECONCILE_FAILED", false);
      }
      scope.assertCurrent();
      if (!supportsNativeMemoryRuntime(scope.host)) return;
      const enabled = await this.#readNativeMemoryPreference();
      scope.assertCurrent();
      await this.#applyNativeMemoryPreference(scope.host, enabled, true, scope.assertCurrent, signal);
      // Claim the configuration before thread/start or thread/resume can load
      // it. A concurrent settings change must not mutate this generation while
      // native thread creation is in flight, even before runtime publication.
      const applied = this.#nativeMemoryOverrides.get(scope.host);
      if (applied !== undefined && scope.host.isActiveGeneration(applied.hostGeneration)) {
        this.#nativeMemoryOverrides.set(scope.host, { ...applied, threadsPrepared: true });
      }
    });
  }

  async #readNativeMemoryPreference(): Promise<boolean> {
    const resolver = this.#resolveNativeMemoryEnabled;
    if (resolver === undefined) return false;
    let enabled: unknown;
    try {
      enabled = await resolver();
    } catch (error) {
      if (error instanceof Error && "publicError" in error) throw error;
      throw adapterError({
        code: "CODEX_NATIVE_MEMORY_SETTING_UNAVAILABLE",
        message: "The durable Codex native-memory setting could not be resolved.",
        phase: "provision",
        retryable: true,
        stateMayHaveChanged: false,
        recovery: "Restore the Orchestrator settings owner before starting a Codex Session."
      });
    }
    if (typeof enabled !== "boolean") {
      throw adapterError({
        code: "CODEX_NATIVE_MEMORY_SETTING_INVALID",
        message: "The durable Codex native-memory setting is invalid.",
        phase: "provision",
        retryable: false,
        stateMayHaveChanged: false,
        recovery: "Repair the current v1 Memory setting before starting a Codex Session."
      });
    }
    return enabled;
  }

  async #applyNativeMemoryPreference(
    host: AppServerHost,
    enabled: boolean,
    startIfNeeded: boolean,
    assertCurrent: () => void,
    signal?: AbortSignal
  ): Promise<"immediate" | "next_session"> {
    assertCurrent();
    const observedGeneration = host.generation;
    const running = host.initializeResult !== undefined && host.isActiveGeneration(observedGeneration);
    if (!running && !startIfNeeded) return "next_session";
    const applied = this.#nativeMemoryOverrides.get(host);
    if (running && applied?.hostGeneration === observedGeneration) {
      // Native feature updates do not replace loaded threads' execution
      // configuration. Keep one preference for this process generation until
      // the owning Host can retire it without interrupting accepted work.
      if (applied.enabled === enabled) return "immediate";
      if (applied.threadsPrepared) return "next_session";
    }
    // A failed or unconfirmed write can still change an empty process. Its
    // previous confirmed value must not authorize a later reverted setting.
    this.#nativeMemoryOverrides.delete(host);
    let response;
    try {
      response = await host.request("experimentalFeature/enablement/set", {
        enablement: { memories: enabled }
      }, {
        mutation: true,
        signal,
        beforeDispatch: assertCurrent
      });
    } catch (error) {
      throw this.#requestFailure(
        error,
        startIfNeeded ? "provision" : "dispatch",
        "CODEX_NATIVE_MEMORY_RECONCILE_FAILED",
        true
      );
    }
    assertCurrent();
    let acknowledged = false;
    try {
      const record = objectValue(response.value, "native memory response");
      const enablement = objectValue(record["enablement"], "native memory enablement");
      acknowledged = enablement["memories"] === enabled;
    } catch {
      acknowledged = false;
    }
    if (!acknowledged) {
      throw adapterError({
        code: "CODEX_NATIVE_MEMORY_ACK_INVALID",
        message: "Codex did not confirm the requested native-memory state.",
        phase: startIfNeeded ? "provision" : "dispatch",
        retryable: false,
        stateMayHaveChanged: true,
        recovery: "Refresh the Backend and inspect native memory state before explicitly retrying."
      });
    }
    // The feature ACK echoes the accepted runtime override. Protected native
    // configuration can still prevent that override from taking effect. Do
    // not cache it or admit the first thread until the effective config agrees.
    const assertAppliedGeneration = () => {
      assertCurrent();
      if (!host.isActiveGeneration(response.hostGeneration)) {
        throw new TransportFault("process_exited", "The native-memory configuration owner changed.");
      }
    };
    try {
      assertAppliedGeneration();
      const effective = await host.request("config/read", { includeLayers: false }, {
        signal, beforeDispatch: assertAppliedGeneration
      });
      assertAppliedGeneration();
      const config = objectValue(objectValue(effective.value, "native memory response")["config"], "native memory config");
      const features = objectValue(config["features"], "native memory features");
      if (features["memories"] !== enabled) throw new ProtocolShapeError("Native memory configuration did not adopt the preference");
    } catch (error) {
      throw this.#requestFailure(error, startIfNeeded ? "provision" : "dispatch", "CODEX_NATIVE_MEMORY_RECONCILE_FAILED", true);
    }
    this.#nativeMemoryOverrides.set(host, {
      hostGeneration: response.hostGeneration,
      enabled,
      threadsPrepared: false
    });
    return "immediate";
  }

  async #withNativeMemoryReconcile<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.#nativeMemoryReconcileTail;
    let release!: () => void;
    this.#nativeMemoryReconcileTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  async #withCatalogMaterializationLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.#catalogMaterializationTail;
    let release!: () => void;
    this.#catalogMaterializationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  async setPolicySnapshot(context: AdapterContext): Promise<void> {
    this.#assertOpen(); this.#assertBackendContext(context);
    const runtime = this.#sessions.get(context.sessionId), policy = nativeWebPolicy(context.nativeToolAuthorization?.snapshot?.() ?? context.policySnapshot);
    if (!runtime || runtime.runtimePolicy !== "standard" || runtime.policyRevoked || runtime.nativeWebMode === "disabled"
      || policy?.action !== "deny" && policy?.action !== "ask"
      || !runtimeHasProductWork(runtime) && !runtime.nativeTasks.hasActiveTasks()) return;
    // This synchronous fence precedes the first awaited interrupt. Late text,
    // native reads, and descendant events from the old turn cannot be adopted.
    runtime.policyRevoked = true;
    await this.#retirePolicyRuntime(runtime, context);
  }

  async #prepareNativeWebTurn(runtime: SessionRuntime, context: AdapterContext): Promise<void> {
    const policy = nativeWebPolicy(context.nativeToolAuthorization?.snapshot?.() ?? context.policySnapshot), authority = context.nativeToolAuthorization, revision = authority?.capture();
    const assert = () => { context.signal.throwIfAborted(); this.#assertRuntimeFence(runtime, context, runtime.hostGeneration); authority?.assertCurrent(revision); };
    assert(); let disabled = policy?.action === "deny" || policy?.action === "ask";
    if (policy?.action === "ask") {
      const answer = await context.requestInteraction({ id: `codex-web-policy-${randomUUID()}`, kind: "permission",
        title: "Allow web search for this turn?", toolName: "web_search",
        summary: "The current owner policy requires permission for native web search. Allowing it enables searches and page reads chosen by this turn; the permission expires when the turn finishes.",
        risk: "medium", choices: ["allow_once", "deny_once"] }, { signal: context.signal });
      assert(); disabled = !(answer.kind === "confirmed" && answer.confirmed || answer.kind === "selected" && answer.value === "allow_once");
    }
    if (disabled && runtime.nativeWebMode === "disabled" || !disabled && runtime.nativeWebMode === undefined) return;
    let mode: JsonValue = "disabled";
    if (!disabled) {
      const baseline = await runtime.host.request("config/read", { cwd: runtime.targetWorkspaceRoot, includeLayers: false }, { signal: context.signal, beforeDispatch: assert });
      assert(); if (baseline.hostGeneration !== runtime.hostGeneration) throw remoteRuntimeStale();
      const config = objectValue(objectValue(baseline.value, "native web configuration")["config"]!, "native web configuration");
      const value = config["web_search"];
      if (value !== undefined && value !== null && !["disabled", "cached", "indexed", "live"].includes(String(value))) throw new ProtocolShapeError("Native web configuration is invalid");
      mode = value ?? null;
    }
    if (mode === runtime.nativeWebMode) return;
    assert();
    await this.#resumeNativeThread(this.#scopeForRuntime(runtime), runtime.threadId, runtime.targetWorkspaceRoot, runtime.hostGeneration,
      runtime.providerId && runtime.modelId ? { providerId: runtime.providerId, modelId: runtime.modelId } : undefined,
      runtime.managedRoute, { ...runtime.nativeConfiguration, web_search: mode }, runtime.smartRoute, context.appendSystemPrompt,
      runtime.nativeAuthenticationAdmission, runtime.permissionMode, this.#executionEnvironments(context));
    assert(); runtime.nativeWebMode = mode;
  }

  async #retirePolicyRuntime(runtime: SessionRuntime, context: AdapterContext): Promise<void> {
    const turnId = runtime.state.activeTurnId, owner = runtime.activeTurnContext ?? runtime.pendingTurnStart?.context ?? runtime.context;
    const owned = runtimeHasProductWork(runtime), generation = runtime.hostGeneration, host = runtime.host;
    let confirmed = false;
    try {
      if (turnId !== undefined) {
        const interrupted = await runtime.host.request("turn/interrupt", { threadId: runtime.threadId, turnId }, { mutation: true,
          signal: context.signal, beforeDispatch: () => {
            context.signal.throwIfAborted(); this.#assertOpen(); runtime.assertExecutionCurrent();
            if (this.#sessions.get(runtime.sessionId) !== runtime || !runtime.host.isActiveGeneration(generation)) throw remoteRuntimeStale();
          } });
        confirmed = interrupted.hostGeneration === generation;
      } else confirmed = !owned && !runtime.nativeTasks.hasActiveTasks();
    } catch { /* Keep the fenced runtime when the native outcome is unknown. */ }
    const error = adapterError({ code: "CODEX_NATIVE_POLICY_CHANGED", message: confirmed
      ? "The native turn was stopped because its web policy changed." : "The native turn lost policy authority; its stop could not be confirmed.",
      phase: "dispatch", retryable: false, stateMayHaveChanged: true,
      recovery: "Inspect the existing native thread under the current policy before explicitly sending further work." }).publicError;
    if (turnId !== undefined) runtime.state.terminalTurnIds.add(turnId);
    runtime.state.activeTurnId = undefined; runtime.activeTurnContext = undefined; runtime.pendingTurnStart = undefined;
    this.#cancelYieldContinuation(runtime); runtime.dispatchLifetime.abort(); this.#cancelPendingServerRequests(runtime);
    await this.#emitNativeTaskPayloads(runtime, runtime.nativeTasks.terminateActive("failed", error), generation, "runtime/policy_changed", false, false).catch(() => undefined);
    if (owned) {
      await owner.emit({ type: "error", error, terminal: true }, { namespace: "codex.app_server", fields: { method: "runtime/policy_changed" } }).catch(() => undefined);
      await owner.emit({ type: "done", outcome: "failed" }, { namespace: "codex.app_server", fields: { method: "runtime/policy_changed" } }).catch(() => undefined);
    }
    try {
      if (!confirmed && host.isActiveGeneration(generation)) {
        // An unknown stop cannot leave an engine issuing fresh hosted effects.
        // Retire only the captured process generation, using ordinary host-fault
        // projection for its other Sessions. Never shut down a replacement host.
        await host.forceShutdown();
      }
    } finally { await this.#closeNativeEnvironment(runtime.sessionId); }
    if (confirmed) {
      runtime.closed = true; this.#sessions.delete(runtime.sessionId);
      await this.#releaseRuntimeSubscription(runtime, true);
    } else throw new JokoError(error);
  }

  async #withNativeMutation<T>(context: AdapterContext, action: () => Promise<T>, selection?: { readonly providerId?: string; readonly modelId?: string }): Promise<T> {
    this.#assertOpen();
    this.#assertBackendContext(context);
    assertDispatchNotCancelled(context.signal);
    const preparation = { context }, preparations = this.#nativePreparationContexts.get(context.sessionId) ?? new Set<{ readonly context: AdapterContext }>();
    preparations.add(preparation); this.#nativePreparationContexts.set(context.sessionId, preparations);
    try {
      return await this.#withPreparedNativeMutation(context, action, selection);
    } finally {
      preparations.delete(preparation);
      if (preparations.size === 0 && this.#nativePreparationContexts.get(context.sessionId) === preparations) this.#nativePreparationContexts.delete(context.sessionId);
    }
  }

  async #withPreparedNativeMutation<T>(context: AdapterContext, action: () => Promise<T>, selection?: { readonly providerId?: string; readonly modelId?: string }): Promise<T> {
    if (this.#hosted) {
      if (context.runtimePolicy === "review_read_only" && context.persistentReadOnly !== "side_chat" || context.target.remoteWorkspace) throw new TypeError("This hosted native execution does not accept another runtime domain.");
      this.#hosted.assertModel(context.modelSelection?.providerId, context.modelSelection?.modelId);
      const scope = await this.#taskReadScope(context, selection);
      if (versionFromUserAgent(scope.host.initializeResult?.userAgent) !== CODEX_APP_SERVER_VERSION) {
        throw adapterError({ code: "CODEX_HOSTED_PROTOCOL_UNSUPPORTED", message: `Hosted Codex requires the audited ${CODEX_APP_SERVER_VERSION} native protocol.`,
          phase: "provision", recovery: "Select the supported native runtime before opening this task's hosted Agent." });
      }
      await this.#hosted.prepare(scope.host, this.#profileDirectory, context.signal);
    } else if (this.#nativeExecution !== undefined && context.runtimePolicy !== "review_read_only") {
      await this.#prepareNativeExecution(await this.#taskReadScope(context, selection), context);
    }
    if (this.#sessions.get(context.sessionId)?.rewindUnknown) throw rewindUnknown();
    const admission = this.#sessionMutations.get(context.sessionId) ?? { count: 0, rewinding: false };
    if (admission.rewinding) throw rewindBusy();
    admission.count++;
    this.#sessionMutations.set(context.sessionId, admission);
    try {
      return await action();
    } catch (error) {
      // A provisional create has no durable binding for SessionHost to close.
      // Even an uncertain native start must lose its executor lease here.
      if (context.binding === undefined && !this.#sessions.has(context.sessionId)
        && this.#nativeEnvironments.get(context.sessionId)?.generation === context.generation) {
        try { await this.#closeNativeEnvironment(context.sessionId); }
        catch (cleanup) { throw new AggregateError([error, cleanup], "The provisional native task failed and its executor cleanup is unconfirmed."); }
      }
      throw error;
    } finally {
      admission.count--;
      if (admission.count === 0 && this.#sessionMutations.get(context.sessionId) === admission) this.#sessionMutations.delete(context.sessionId);
    }
  }

  async #prepareNativeExecution(scope: CodexReadScope, context: AdapterContext): Promise<void> {
    if (this.#nativeExecution === undefined) return;
    if (versionFromUserAgent(scope.host.initializeResult?.userAgent) !== CODEX_APP_SERVER_VERSION) {
      await this.#closeNativeEnvironment(context.sessionId);
      throw adapterError({ code: "CODEX_NATIVE_EXECUTION_PROTOCOL_UNSUPPORTED", message: `Native execution requires the audited ${CODEX_APP_SERVER_VERSION} protocol.`,
        phase: "provision", recovery: "Install the supported native runtime before opening this task." });
    }
    let entry = this.#nativeEnvironments.get(context.sessionId);
    while (entry !== undefined) {
      let stale: unknown;
      try { entry.environment.assertCurrent(); } catch (error) { stale = error; }
      if (stale === undefined && entry.generation === context.generation && entry.host === scope.host
        && entry.targetId === context.target.id && entry.root === scope.workspaceRoot) break;
      const runtime = this.#sessions.get(context.sessionId);
      if (runtime && (runtime.closed || runtime.policyRevoked || runtimeHasProductWork(runtime)
        || runtime.pendingTurnStart !== undefined || runtime.nativeTasks.hasActiveTasks() || runtime.compaction !== undefined)) {
        throw stale ?? remoteRuntimeStale();
      }
      // A fresh explicit idle mutation may acquire the latest Target lease.
      // Retire the old listener first: queued records retain only that owner.
      await this.#closeNativeEnvironment(context.sessionId);
      context.signal.throwIfAborted(); scope.assertCurrent();
      entry = this.#nativeEnvironments.get(context.sessionId);
    }
    if (entry === undefined) {
      const generation = context.generation, sessionId = context.sessionId;
      const assert = () => {
        this.#assertOpen(); scope.assertAuthorityCurrent(); this.#assertBackendContext(context);
        const current = this.#nativeEnvironments.get(sessionId), runtime = this.#sessions.get(sessionId);
        if (!current || current !== entry || current.generation !== generation || current.host !== scope.host
          || runtime !== undefined && (runtime.closed || runtime.policyRevoked || runtime.sessionGeneration !== generation
            || runtime.targetId !== context.target.id || runtime.host !== scope.host
              && (runtimeHasProductWork(runtime) || runtime.pendingTurnStart !== undefined || runtime.nativeTasks.hasActiveTasks() || runtime.compaction !== undefined))) throw remoteRuntimeStale();
      };
      const currentContext = () => {
        assert(); const runtime = this.#sessions.get(sessionId);
        const preparation = [...(this.#nativePreparationContexts.get(sessionId) ?? [])].at(-1)?.context;
        const active = runtime && (runtimeHasProductWork(runtime) || runtime.nativeTasks.hasActiveTasks())
          ? runtime.yieldContinuation?.context ?? runtime.activeTurnContext : undefined;
        return active ?? runtime?.pendingTurnStart?.context ?? preparation ?? runtime?.context ?? context;
      };
      const environment = new CodexNativeExecutionEnvironment({ context, workspaceRoot: scope.workspaceRoot,
        pathStyle: scope.pathStyle, remote: scope.remote, assertCurrent: assert, currentContext,
        hasActiveTurn: () => {
          assert(); const runtime = this.#sessions.get(sessionId);
          return runtime !== undefined && (runtime.pendingTurnStart !== undefined
            || runtimeHasProductWork(runtime) || runtime.nativeTasks.hasActiveTasks());
        },
        ...(scope.openExecServerProcess === undefined ? {} : { openExecServerProcess: scope.openExecServerProcess }) }, this.#nativeExecution);
      entry = { generation, host: scope.host, targetId: context.target.id, root: scope.workspaceRoot, environment };
      this.#nativeEnvironments.set(sessionId, entry);
    }
    try { await entry.environment.prepare(scope.host, context.signal); }
    catch (error) {
      if (!this.#sessions.has(context.sessionId) && this.#nativeEnvironments.get(context.sessionId) === entry) {
        try { await this.#closeNativeEnvironment(context.sessionId); }
        catch (cleanup) { throw new AggregateError([error, cleanup], "The native environment failed and its executor cleanup is unconfirmed."); }
      }
      throw error;
    }
  }

  #executionEnvironments(context: AdapterContext): JsonObject {
    if (this.#hosted) return this.#hosted.environments();
    if (this.#nativeExecution === undefined || context.runtimePolicy === "review_read_only") return {};
    const entry = this.#nativeEnvironments.get(context.sessionId);
    if (!entry || entry.generation !== context.generation) throw new Error("The task's native execution environment is not prepared.");
    return entry.environment.environments(context);
  }

  async #closeNativeEnvironment(sessionId: string): Promise<void> {
    const entry = this.#nativeEnvironments.get(sessionId);
    await entry?.environment.close();
    if (this.#nativeEnvironments.get(sessionId) === entry) this.#nativeEnvironments.delete(sessionId);
  }

  async #closeNativeEnvironments(): Promise<void> {
    await Promise.all([...this.#nativeEnvironments.keys()].map(sessionId => this.#closeNativeEnvironment(sessionId)));
  }

  #assertOpen(): void {
    if (this.#disposed) {
      throw adapterError({
        code: "CODEX_ADAPTER_CLOSED",
        message: "The Codex Backend instance is closed.",
        phase: "shutdown",
        recovery: "Acquire the current Backend instance generation."
      });
    }
  }
}

function resolvedCodexSkill(native: LoadedCodexSkill, snapshot: NativeSkillSnapshot, assertCurrent: () => void): ResolvedCodexSkill {
  return {
    name: native.name, path: native.path, defaultPrompt: native.defaultPrompt, assertCurrent,
    assertFilesCurrent: async signal => {
      assertCurrent();
      await snapshot.assertFilesCurrent(signal);
      signal.throwIfAborted();
      assertCurrent();
    }
  };
}

function skillMentionUnavailable(): JokoError {
  return adapterError({ code: "CODEX_SKILL_MENTION_UNAVAILABLE",
    message: "The selected Skill is unavailable in this task's current native runtime.",
    phase: "dispatch", recovery: "Refresh the task's Skill catalog and explicitly select the Skill again." });
}

function nativeManagedProviderId(route: ManagedProviderRouteBinding): string {
  // App Server reserves built-in provider names for their own inference and compaction protocols.
  return route.protocol === "openai-completions"
    ? nativeManagedChatProviderId(route.providerId)
    : route.providerId;
}

function nativeManagedChatProviderId(providerId: string): string {
  return `joko-chat-${createHash("sha256").update(providerId).digest("hex").slice(0, 24)}`;
}

function codexPortableUnavailable(message: string): JokoError {
  return adapterError({ code: "CODEX_PORTABLE_NATIVE_UNAVAILABLE", message, phase: "provision", stateMayHaveChanged: false,
    recovery: "Choose a portable Codex package and an available local Codex workspace." });
}

function managedRouteUnavailable(stateMayHaveChanged = false): JokoError {
  return adapterError({
    code: stateMayHaveChanged ? "CODEX_PROVIDER_ROUTE_UNKNOWN" : "CODEX_PROVIDER_ROUTE_UNAVAILABLE",
    message: stateMayHaveChanged ? "The native Provider route could not be confirmed." : "The selected Provider route is not available for this operation.",
    phase: "dispatch", retryable: false, stateMayHaveChanged,
    recovery: "Keep the input, refresh the task, and explicitly select an available model before sending again."
  });
}

function yieldContinuationCancelled(): JokoError {
  return adapterError({
    code: "CODEX_YIELD_CONTINUATION_CANCELLED",
    message: "The bounded Codex execution-result continuation no longer owns this Session.",
    phase: "dispatch",
    retryable: false,
    stateMayHaveChanged: false,
    recovery: "Keep the current Session state; do not replay the original command."
  });
}

function yieldContinuationBusy(): JokoError {
  return adapterError({
    code: "CODEX_YIELD_CONTINUATION_ACTIVE",
    message: "This Session is still retrieving the result of an existing execution cell.",
    phase: "dispatch",
    retryable: true,
    stateMayHaveChanged: false,
    recovery: "Wait for the existing execution-result continuation to finish, or stop it before sending different work."
  });
}

function yieldContinuationStopUnknown(): JokoError {
  return adapterError({
    code: "CODEX_YIELD_CONTINUATION_STOP_UNKNOWN",
    message: "Codex could not prove that the execution-result continuation stopped.",
    phase: "shutdown",
    retryable: false,
    stateMayHaveChanged: true,
    recovery: "Refresh the native thread and inspect the existing execution result before sending more work."
  });
}

function reservedYieldContinuationClientId(): JokoError {
  return adapterError({
    code: "CODEX_OPERATION_ID_RESERVED",
    message: "The operation identity is reserved for adapter-owned continuation work.",
    phase: "dispatch",
    retryable: false,
    stateMayHaveChanged: false,
    recovery: "Dispatch the input through the durable Joko Queue with a new public operation identity."
  });
}

function isUnknownYieldContinuationStart(error: unknown): boolean {
  return error instanceof JokoError
    && (error.publicError.code === "CODEX_DISPATCH_UNKNOWN"
      || error.publicError.stateMayHaveChanged === true);
}

export function createCodexAdapter(options: CodexAdapterOptions): CodexBackendAdapter {
  return new CodexBackendAdapter(options);
}

function permissionParams(mode: PermissionMode): JsonObject {
  if (mode === "bypassPermissions") return { approvalPolicy: "never", sandbox: "danger-full-access" };
  if (mode === "auto") return { approvalPolicy: "never", sandbox: "workspace-write" };
  return { approvalPolicy: "on-request", sandbox: "workspace-write" };
}

function reviewRuntimePolicy(
  input: CreateNativeSessionInput,
  context: AdapterContext
): "standard" | "review_read_only" {
  const inputPolicy = input.runtimePolicy ?? "standard";
  const contextPolicy = context.runtimePolicy ?? "standard";
  if (inputPolicy !== contextPolicy) throw invalidReviewProfile();
  if (inputPolicy === "standard") return "standard";
  const start = input.nativeStart ?? { kind: "new" as const };
  if (start.kind !== "new"
    || start.parentNativeReference !== undefined
    || input.permissionMode !== "ask"
    || input.fastMode
    || input.name !== undefined
    || input.appendSystemPrompt !== undefined
    || context.appendSystemPrompt !== undefined
    || (context.extraDirectories?.length ?? 0) !== 0) {
    throw invalidReviewProfile();
  }
  return "review_read_only";
}

function assertStandardReviewContext(context: AdapterContext, operation: string): void {
  if ((context.persistentReadOnly === "side_chat" || context.projectSnapshot) && ["read persisted native history", "delete native Session state", "inspect native Session deletion"].includes(operation)) return;
  if (context.runtimePolicy !== "review_read_only") return;
  throw adapterError({
    code: "CODEX_REVIEW_OPERATION_DENIED",
    message: `The isolated reviewer cannot ${operation}.`,
    phase: "dispatch",
    recovery: "Perform this operation in a standard Session instead."
  });
}

function invalidReviewProfile() {
  return adapterError({
    code: "CODEX_REVIEW_PROFILE_INVALID",
    message: "Isolated review requires a fresh immutable read-only Session profile.",
    phase: "provision",
    recovery: "Create a fresh reviewer in ask mode with no inherited history or additional directories."
  });
}

function reviewRuntimeUnsupported(userAgent: string | undefined) {
  return adapterError({
    code: "CODEX_REVIEW_RUNTIME_UNSUPPORTED",
    message: `The installed Codex app-server cannot enforce the isolated reviewer profile (${versionFromUserAgent(userAgent)}).`,
    phase: "provision",
    recovery: "Install the Joko-supported Codex app-server before starting Review."
  });
}

function reviewInventoryInvalid() {
  return adapterError({
    code: "CODEX_REVIEW_INVENTORY_INVALID",
    message: "Codex exposed an unbounded or unclassified customization surface during Review isolation.",
    phase: "provision",
    recovery: "Remove the unclassified native customization and retry Review."
  });
}

function supportsIsolatedReview(userAgent: string | undefined): boolean {
  return matchesExactAppServerVersion(userAgent);
}

function supportsNativeCollaboration(userAgent: string | undefined): boolean {
  return matchesExactAppServerVersion(userAgent);
}

function unsupportedSmartRoutingRuntime(userAgent: string | undefined): string {
  return `Smart subagent routing requires the audited Codex app-server ${CODEX_APP_SERVER_VERSION}; `
    + `the active runtime is ${versionFromUserAgent(userAgent)}.`;
}

function matchesExactAppServerVersion(userAgent: string | undefined): boolean {
  const version = /^[^/\s]+\/([^\s]+)(?:\s|$)/u.exec(userAgent ?? "")?.[1];
  return version === CODEX_APP_SERVER_VERSION;
}

interface ReviewSkillInventory {
  readonly paths: ReadonlySet<string>;
  readonly pluginIds: ReadonlySet<string>;
}

function reviewSkillInventory(value: JsonValue, cwd: string): ReviewSkillInventory {
  const response = isJsonObject(value) ? value : undefined;
  const data = response?.["data"];
  if (!Array.isArray(data) || data.length !== 1 || !isJsonObject(data[0])) throw reviewInventoryInvalid();
  const entry = data[0];
  if (typeof entry["cwd"] !== "string" || !equalNativePaths(entry["cwd"], cwd)) throw reviewInventoryInvalid();
  const skills = entry["skills"];
  const errors = entry["errors"];
  if (!Array.isArray(skills) || !Array.isArray(errors)
    || skills.length + errors.length > REVIEW_MAXIMUM_INVENTORY_ITEMS) throw reviewInventoryInvalid();
  const paths = new Set<string>();
  const pluginIds = new Set<string>();
  for (const skill of skills) {
    if (!isJsonObject(skill)
      || typeof skill["path"] !== "string"
      || !isAbsolute(skill["path"])
      || skill["path"].length > 4_096) throw reviewInventoryInvalid();
    paths.add(skill["path"]);
    const pluginId = skill["pluginId"];
    if (pluginId !== null && pluginId !== undefined) {
      if (typeof pluginId !== "string" || pluginId.length === 0 || pluginId.length > 512) throw reviewInventoryInvalid();
      pluginIds.add(pluginId);
    }
  }
  for (const error of errors) {
    if (!isJsonObject(error)
      || typeof error["path"] !== "string"
      || !isAbsolute(error["path"])
      || error["path"].length > 4_096) throw reviewInventoryInvalid();
    paths.add(error["path"]);
  }
  return { paths, pluginIds };
}

function reviewEffectiveConfig(value: JsonValue): JsonObject {
  if (!isJsonObject(value) || !isJsonObject(value["config"])) throw reviewInventoryInvalid();
  return value["config"];
}

function optionalReviewObject(value: JsonValue | undefined): JsonObject {
  if (value === undefined || value === null) return {};
  if (!isJsonObject(value)) throw reviewInventoryInvalid();
  return value;
}

function hasReviewMcpTransport(value: JsonValue): boolean {
  if (!isJsonObject(value)) return false;
  return typeof value["command"] === "string"
    || typeof value["url"] === "string"
    || typeof value["transport"] === "string"
    || isJsonObject(value["transport"]);
}

function reviewMcpStatusPage(value: JsonValue): {
  readonly names: readonly string[];
  readonly nextCursor: string | null;
} {
  if (!isJsonObject(value) || !Array.isArray(value["data"])
    || value["data"].length > REVIEW_MAXIMUM_INVENTORY_ITEMS) throw reviewInventoryInvalid();
  const names = value["data"].map((entry) => {
    if (!isJsonObject(entry)
      || typeof entry["name"] !== "string"
      || entry["name"].length === 0
      || entry["name"].length > 512) throw reviewInventoryInvalid();
    return entry["name"];
  });
  const nextCursor = value["nextCursor"];
  if (nextCursor !== undefined && nextCursor !== null
    && (typeof nextCursor !== "string" || nextCursor.length === 0 || nextCursor.length > 4_096)) {
    throw reviewInventoryInvalid();
  }
  return { names, nextCursor: typeof nextCursor === "string" ? nextCursor : null };
}

function quoteReviewConfigSegment(value: string): string {
  return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, "\\\"")}"`;
}

function renderReviewConfigSegment(value: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(value) ? value : quoteReviewConfigSegment(value);
}

function assertReviewThreadStarted(
  response: JsonObject,
  thread: NativeThread,
  workspaceRoot: string,
  reviewWorkingDirectory: string,
  ephemeral = true
): void {
  const profile = response["activePermissionProfile"];
  const runtimeRoots = response["runtimeWorkspaceRoots"];
  const instructionSources = response["instructionSources"];
  const rawThread = response["thread"];
  if (!isJsonObject(profile)
    || profile["id"] !== REVIEW_PERMISSION_PROFILE
    || !Array.isArray(runtimeRoots)
    || runtimeRoots.length !== 1
    || typeof runtimeRoots[0] !== "string"
    || !equalNativePaths(runtimeRoots[0], workspaceRoot)
    || !Array.isArray(instructionSources)
    || instructionSources.length !== 0
    || response["approvalPolicy"] !== "never"
    || response["serviceTier"] !== null
    || typeof response["cwd"] !== "string"
    || !equalNativePaths(response["cwd"], reviewWorkingDirectory)
    || thread.cwd === undefined
    || !equalNativePaths(thread.cwd, reviewWorkingDirectory)
    || thread.ephemeral !== ephemeral
    || thread.turns.length !== 0
    || (thread.parentThreadId !== undefined && thread.parentThreadId !== null)
    || (thread.agentRole !== undefined && thread.agentRole !== null)
    || !isJsonObject(rawThread)
    || (rawThread["forkedFromId"] !== undefined && rawThread["forkedFromId"] !== null)) {
    throw invalidReviewProfile();
  }

}

function assertPersistentReadOnlyThread(response: JsonObject, thread: NativeThread, root: string): void {
  const profile = response["activePermissionProfile"], roots = response["runtimeWorkspaceRoots"];
  if (!isJsonObject(profile) || profile["id"] !== REVIEW_PERMISSION_PROFILE || response["approvalPolicy"] !== "never"
    || response["serviceTier"] !== null || thread.ephemeral === true || typeof response["cwd"] !== "string"
    || !equalNativePaths(response["cwd"], root) || thread.cwd === undefined || !equalNativePaths(thread.cwd, root)
    || !Array.isArray(roots) || roots.length !== 1 || typeof roots[0] !== "string" || !equalNativePaths(roots[0], root)) throw invalidReviewProfile();
}

function rewindBusy() {
  return adapterError({ code: "CODEX_REWIND_BUSY", message: "Native history cannot be rewound while this Session has pending work.", phase: "dispatch", recovery: "Wait for input, controls, compaction and background tasks to settle before rewinding." });
}

function rewindBoundaryUnavailable() {
  return adapterError({ code: "CODEX_REWIND_BOUNDARY_UNAVAILABLE", message: "The selected entry is not the end of a retained native turn.", phase: "dispatch", recovery: "Choose the final entry of a completed turn. An interior entry cannot be rewound precisely." });
}

function rewindUnknown() {
  return adapterError({ code: "CODEX_REWIND_UNKNOWN", message: "The native dialogue may have changed, but its retained history could not be confirmed.", phase: "dispatch", stateMayHaveChanged: true, retryable: false, recovery: "Inspect native history and explicitly close and reattach this Session before further changes. Do not repeat the rewind automatically." });
}

function assertRewindableHistory(thread: NativeThread): void {
  if (thread.historyMode !== "paginated") {
    throw adapterError({ code: "CODEX_REWIND_MODE_UNAVAILABLE", message: "This native Session does not use the paginated history contract required for rewind.", phase: "dispatch", recovery: "Use a newly created paginated Session. Existing native history is not converted." });
  }
  if (thread.status?.["type"] !== "idle" || thread.turns.some((turn) => turn.status === "inProgress")) throw rewindBusy();
}

function snapshotThreadProfile(profile: JsonObject, instructions: string): JsonObject {
  return {
    ...profile,
    ephemeral: false,
    developerInstructions: instructions,
    dynamicTools: projectSnapshotTools(true).map(tool => ({ type: "function", ...tool }))
  };
}

async function executeSnapshotTool(params: JsonValue, context?: AdapterContext): Promise<JsonObject> {
  const text = context && isJsonObject(params) && params["namespace"] == null
    ? await invokeProjectSnapshotTool(context, params["tool"], params["callId"], params["arguments"], undefined, true) : undefined;
  return text === undefined ? reviewToolResponse(false, "Project request unavailable. Respect any denial. Check the pinned tool descriptions before continuing.")
    : { success: true, contentItems: [{ type: "inputText", text }] };
}

function reviewDynamicToolSpecs(): JsonValue[] {
  const boundedPath = {
    type: "string",
    minLength: 1,
    maxLength: 4_096,
    description: "Workspace-relative path. Absolute paths and sensitive paths are rejected."
  } satisfies JsonObject;
  return [
    {
      type: "function",
      name: "joko_read",
      description: "Read bounded text lines from one non-sensitive workspace file.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: boundedPath,
          startLine: { type: "integer", minimum: 1, maximum: 1_000_000 },
          lineCount: { type: "integer", minimum: 1, maximum: 1_000 }
        },
        required: ["path"]
      }
    },
    {
      type: "function",
      name: "joko_grep",
      description: "Search for a literal text fragment in bounded non-sensitive workspace files.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string", minLength: 1, maxLength: 512 },
          path: boundedPath,
          caseSensitive: { type: "boolean" }
        },
        required: ["query"]
      }
    },
    {
      type: "function",
      name: "joko_find",
      description: "Find bounded workspace paths by a simple * and ? wildcard pattern.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          pattern: { type: "string", minLength: 1, maxLength: 256 },
          path: boundedPath
        },
        required: ["pattern"]
      }
    },
    {
      type: "function",
      name: "joko_ls",
      description: "List one non-sensitive workspace directory without following symbolic links.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { path: boundedPath }
      }
    }
  ] as JsonValue[];
}

async function createReviewWorkingDirectory(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "joko-review-")));
}

async function removeReviewWorkingDirectory(directory: string): Promise<void> {
  const base = await realpath(tmpdir());
  const candidate = resolve(directory);
  const relativePath = relative(base, candidate);
  if (relativePath.length === 0
    || relativePath.startsWith(`..${sep}`)
    || relativePath === ".."
    || isAbsolute(relativePath)
    || !basename(candidate).startsWith("joko-review-")) {
    throw new Error("Review working-directory cleanup target is invalid.");
  }
  await rm(candidate, { recursive: true, force: true });
}

class ReviewToolInputError extends Error {}

interface ReviewResolvedPath {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly info: Stats;
}

function nativeFileReviewEvidence(value: JsonValue | undefined): JsonValue | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 256) return;
  const changes: JsonValue[] = [];
  for (const change of value) {
    if (!isJsonObject(change) || typeof change["path"] !== "string" || !change["path"].trim() || change["path"].length > 4096 || !isJsonObject(change["kind"])
      || !["add", "delete", "update"].includes(String(change["kind"]["type"]))) return;
    const move = change["kind"]["move_path"] ?? change["kind"]["movePath"];
    if (move !== undefined && move !== null && (typeof move !== "string" || !move.trim() || move.length > 4096)) return;
    changes.push({ path: change["path"], kind: { type: change["kind"]["type"]!, ...(typeof move === "string" ? { move_path: move } : {}) } });
  }
  return JSON.stringify(changes).length <= 8192 ? changes : undefined;
}

function reviewDeniedServerRequest(method: string, _params: JsonValue): JsonValue | undefined {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "decline" };
    case "item/permissions/requestApproval":
      return { permissions: {}, scope: "turn" };
    case "item/tool/requestUserInput":
      return { answers: {} };
    case "mcpServer/elicitation/request":
      return { action: "decline", content: null };
    default:
      return undefined;
  }
}

async function executeReviewDynamicTool(workspaceRoot: string, params: JsonValue, context?: AdapterContext): Promise<JsonValue> {
  try {
    if (!isJsonObject(params)
      || typeof params["tool"] !== "string"
      || !REVIEW_DYNAMIC_TOOL_NAMES.has(params["tool"])
      || (params["namespace"] !== undefined && params["namespace"] !== null)
      || !isJsonObject(params["arguments"])) {
      throw new ReviewToolInputError("The read-only tool request is invalid.");
    }
    const args = params["arguments"];
    const authority = context?.nativeToolAuthorization, revision = authority?.capture();
    authority?.assertCurrent(revision);
    const decision = await authority?.review({ toolName: params["tool"].slice("joko_".length), input: args, signal: context!.signal });
    authority?.assertCurrent(revision);
    if (decision?.verdict === "block" || decision?.verdict === "ask" || decision?.unavailable) throw new ReviewToolInputError("The current policy does not authorize this read-only operation.");
    const output = context?.persistentReadOnly === "side_chat" && context.hostedExecution
      ? await executeHostedReviewTool(context, params["tool"], args)
      : await executeCodexReadOnlyWorkspaceTool(workspaceRoot, params["tool"], args);
    authority?.assertCurrent(revision);
    return reviewToolResponse(true, output);
  } catch (error) {
    return reviewToolResponse(
      false,
      error instanceof ReviewToolInputError
        ? error.message
        : "The bounded read-only workspace operation failed."
    );
  }
}

/** Shared only with the Source's closed read-only executor. No Backend native
 * references or filesystem authority are inferred from the tool arguments. */
export async function executeCodexReadOnlyWorkspaceTool(workspaceRoot: string, tool: string, args: unknown): Promise<string> {
  if (!REVIEW_DYNAMIC_TOOL_NAMES.has(tool) || !isJsonObject(args)) throw new ReviewToolInputError("The read-only workspace tool is invalid.");
  const output = tool === "joko_read" ? await executeReviewRead(workspaceRoot, args)
    : tool === "joko_grep" ? await executeReviewGrep(workspaceRoot, args)
      : tool === "joko_find" ? await executeReviewFind(workspaceRoot, args) : await executeReviewList(workspaceRoot, args);
  return boundedReviewOutput(output);
}

async function executeHostedReviewTool(context: AdapterContext, tool: string, args: JsonObject): Promise<string> {
  const hosted = context.hostedExecution!;
  assertHostedExecution(hosted);
  const rawPath = args["path"] ?? ".";
  if (typeof rawPath !== "string" || !rawPath || rawPath.length > 4096 || isAbsolute(rawPath) || rawPath.includes("\0")
    || rawPath.replace(/\\/gu, "/").split("/").includes("..") || reviewPathSegmentsAreSensitive(rawPath.split(/[\\/]/gu))) throw new ReviewToolInputError("The read-only Source path is invalid.");
  const callId = "side-chat-read-" + randomUUID(); let sequence = 0;
  const call = async (operation: string, payload: JsonObject): Promise<JsonObject> => {
    assertHostedExecution(hosted); context.signal.throwIfAborted();
    const response = await fetch(hosted.channel.endpoint.replace(/\/$/u, "") + "/execute", { method: "POST", redirect: "error", signal: context.signal,
      headers: { authorization: "Bearer " + hosted.channel.bearer, "content-type": "application/json" },
      body: JSON.stringify({ format: 1, callId, requestId: `${callId}:${++sequence}`, origin: "agent", operation, payload }) });
    if (!response.ok || !response.body) throw new ReviewToolInputError("The original Source rejected the read-only operation.");
    const reader = response.body.getReader(), parts: Uint8Array[] = []; let bytes = 0;
    try { for (;;) { const next = await reader.read(); if (next.done) break; bytes += next.value.byteLength;
      if (bytes > 1024 * 1024) throw new ReviewToolInputError("The read-only Source response exceeded its bound."); parts.push(next.value); } }
    finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    assertHostedExecution(hosted); context.signal.throwIfAborted();
    const value: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (!isJsonObject(value) || value["format"] !== 1 || value["ok"] !== true || !isJsonObject(value["value"])) throw new ReviewToolInputError("The original Source read-only response is invalid.");
    return value["value"];
  };
  await call("tool.begin", { name: "read", input: { path: resolve(hosted.workspace.root, rawPath) } });
  try {
    const value = await call("review.call", { tool, arguments: args });
    if (typeof value["text"] !== "string") throw new ReviewToolInputError("The Source did not return a bounded read-only result."); return boundedReviewOutput(value["text"]);
  } finally { await call("tool.end", {}).catch(() => {}); }
}

function reviewToolResponse(success: boolean, text: string): JsonObject {
  return {
    success,
    contentItems: [{ type: "inputText", text: boundedReviewOutput(text) }]
  };
}

function boundedReviewOutput(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= REVIEW_MAXIMUM_OUTPUT_BYTES) return value;
  return `${bytes.subarray(0, REVIEW_MAXIMUM_OUTPUT_BYTES - 64).toString("utf8")}\n[output truncated by reviewer boundary]`;
}

async function resolveReviewToolPath(
  workspaceRoot: string,
  rawPath: JsonValue | undefined,
  fallback = "."
): Promise<ReviewResolvedPath> {
  const value = rawPath ?? fallback;
  if (typeof value !== "string"
    || value.length === 0
    || value.length > 4_096
    || value.includes("\0")
    || isAbsolute(value)) {
    throw new ReviewToolInputError("The workspace-relative path is invalid.");
  }
  const lexicalSegments = value.replace(/\\/gu, "/").split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (lexicalSegments.includes("..") || reviewPathSegmentsAreSensitive(lexicalSegments)) {
    throw new ReviewToolInputError("The requested path is outside the reviewer evidence boundary.");
  }
  const canonicalRoot = await realpath(workspaceRoot);
  const absolutePath = await realpath(resolve(canonicalRoot, value)).catch(() => {
    throw new ReviewToolInputError("The requested workspace path does not exist.");
  });
  const relativePath = relative(canonicalRoot, absolutePath);
  if (relativePath === ".."
    || relativePath.startsWith(`..${sep}`)
    || isAbsolute(relativePath)
    || reviewPathSegmentsAreSensitive(relativePath.split(/[\\/]/gu))) {
    throw new ReviewToolInputError("The requested path is outside the reviewer evidence boundary.");
  }
  const info = await stat(absolutePath).catch(() => {
    throw new ReviewToolInputError("The requested workspace path is unavailable.");
  }) as Stats;
  return {
    absolutePath,
    relativePath: relativePath.length === 0 ? "." : relativePath.replace(/\\/gu, "/"),
    info
  };
}

function reviewPathSegmentsAreSensitive(segments: readonly string[]): boolean {
  return segments.some((segment) => {
    const lower = segment.toLocaleLowerCase("en-US");
    if (REVIEW_SENSITIVE_PATH_SEGMENTS.has(lower)) return true;
    if (lower === ".env" || lower.startsWith(".env.")) return true;
    if ([
      ".netrc",
      ".npmrc",
      ".pgpass",
      ".pypirc",
      ".git-credentials",
      "auth.json",
      "credentials.json",
      "id_rsa",
      "id_ed25519",
      "id_ecdsa",
      "id_dsa"
    ].includes(lower)) return true;
    return /\.(?:key|p12|pem|pfx)$/iu.test(lower);
  });
}

function optionalReviewInteger(
  value: JsonValue | undefined,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || typeof value !== "number" || value < minimum || value > maximum) {
    throw new ReviewToolInputError("A numeric read-only tool bound is invalid.");
  }
  return value;
}

async function executeReviewRead(workspaceRoot: string, args: JsonObject): Promise<string> {
  const target = await resolveReviewToolPath(workspaceRoot, args["path"]);
  if (!target.info.isFile() || target.info.size > REVIEW_MAXIMUM_READ_BYTES) {
    throw new ReviewToolInputError("The requested file is not a bounded text file.");
  }
  const bytes = await readFile(target.absolutePath);
  if (bytes.includes(0)) throw new ReviewToolInputError("Binary files are not readable through this reviewer tool.");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ReviewToolInputError("The requested file is not valid UTF-8 text.");
  }
  const startLine = optionalReviewInteger(args["startLine"], 1, 1, 1_000_000);
  const lineCount = optionalReviewInteger(args["lineCount"], 400, 1, 1_000);
  const lines = text.split(/\r?\n/gu);
  const selected = lines.slice(startLine - 1, startLine - 1 + lineCount);
  if (selected.length === 0) return `${target.relativePath}: no lines in the requested range.`;
  return selected.map((line, index) => `${startLine + index}: ${line}`).join("\n");
}

async function executeReviewList(workspaceRoot: string, args: JsonObject): Promise<string> {
  const target = await resolveReviewToolPath(workspaceRoot, args["path"]);
  if (!target.info.isDirectory()) throw new ReviewToolInputError("The requested path is not a directory.");
  const entries = await readdir(target.absolutePath, { withFileTypes: true });
  if (entries.length > REVIEW_MAXIMUM_RESULTS) throw new ReviewToolInputError("The directory exceeds the bounded listing limit.");
  const visible = entries
    .filter((entry) => !reviewPathSegmentsAreSensitive([entry.name]))
    .sort((left, right) => left.name.localeCompare(right.name, "en-US"))
    .map((entry) => `${reviewDirentKind(entry)}\t${entry.name}`);
  return visible.length === 0 ? `${target.relativePath}: empty` : visible.join("\n");
}

function reviewDirentKind(entry: Dirent): "dir" | "file" | "link" | "other" {
  if (entry.isDirectory()) return "dir";
  if (entry.isFile()) return "file";
  if (entry.isSymbolicLink()) return "link";
  return "other";
}

interface ReviewWalkFile {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly size: number;
}

async function walkReviewFiles(
  workspaceRoot: string,
  start: ReviewResolvedPath,
  visit: (file: ReviewWalkFile) => Promise<boolean> | boolean
): Promise<boolean> {
  const canonicalRoot = await realpath(workspaceRoot);
  const canonicalStart = await resolveReviewWalkEntry(canonicalRoot, start.absolutePath);
  if (canonicalStart === undefined) {
    throw new ReviewToolInputError("The requested path is outside the reviewer evidence boundary.");
  }
  if (canonicalStart.info.isFile()) {
    return !(await visit({
      absolutePath: canonicalStart.absolutePath,
      relativePath: canonicalStart.relativePath,
      size: canonicalStart.info.size
    }));
  }
  if (!canonicalStart.info.isDirectory()) throw new ReviewToolInputError("The requested path cannot be scanned.");
  const queue: { readonly absolutePath: string; readonly relativePath: string }[] = [{
    absolutePath: canonicalStart.absolutePath,
    relativePath: canonicalStart.relativePath === "." ? "" : canonicalStart.relativePath
  }];
  const visitedDirectories = new Set<string>();
  let entriesObserved = 0;
  while (queue.length > 0) {
    const queuedDirectory = queue.shift()!;
    const directory = await resolveReviewWalkEntry(canonicalRoot, queuedDirectory.absolutePath);
    if (directory === undefined || !directory.info.isDirectory()) continue;
    const directoryKey = process.platform === "win32"
      ? normalize(directory.absolutePath).toLocaleLowerCase("en-US")
      : normalize(directory.absolutePath);
    if (visitedDirectories.has(directoryKey)) continue;
    visitedDirectories.add(directoryKey);
    const entries = await readdir(directory.absolutePath, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, "en-US"));
    for (const entry of entries) {
      entriesObserved += 1;
      if (entriesObserved > REVIEW_MAXIMUM_WALK_ENTRIES) return true;
      if (entry.isSymbolicLink() || reviewPathSegmentsAreSensitive([entry.name])) continue;
      const resolvedEntry = await resolveReviewWalkEntry(canonicalRoot, resolve(directory.absolutePath, entry.name));
      if (resolvedEntry === undefined) continue;
      if (resolvedEntry.info.isDirectory()) {
        queue.push({ absolutePath: resolvedEntry.absolutePath, relativePath: resolvedEntry.relativePath });
        continue;
      }
      if (!resolvedEntry.info.isFile()) continue;
      if (!(await visit({
        absolutePath: resolvedEntry.absolutePath,
        relativePath: resolvedEntry.relativePath,
        size: resolvedEntry.info.size
      }))) return true;
    }
  }
  return false;
}

async function resolveReviewWalkEntry(
  canonicalRoot: string,
  candidatePath: string
): Promise<ReviewResolvedPath | undefined> {
  const absolutePath = await realpath(candidatePath).catch(() => undefined);
  if (absolutePath === undefined) return undefined;
  const relativePath = relative(canonicalRoot, absolutePath);
  if (relativePath === ".."
    || relativePath.startsWith(`..${sep}`)
    || isAbsolute(relativePath)
    || reviewPathSegmentsAreSensitive(relativePath.split(/[\\/]/gu))) return undefined;
  const info = await stat(absolutePath).catch(() => undefined);
  if (info === undefined) return undefined;
  return {
    absolutePath,
    relativePath: relativePath.length === 0 ? "." : relativePath.replace(/\\/gu, "/"),
    info
  };
}

async function executeReviewGrep(workspaceRoot: string, args: JsonObject): Promise<string> {
  const query = args["query"];
  if (typeof query !== "string" || query.length === 0 || query.length > 512 || query.includes("\0")) {
    throw new ReviewToolInputError("The literal search query is invalid.");
  }
  if (args["caseSensitive"] !== undefined && typeof args["caseSensitive"] !== "boolean") {
    throw new ReviewToolInputError("The case-sensitivity option is invalid.");
  }
  const caseSensitive = args["caseSensitive"] === true;
  const needle = caseSensitive ? query : query.toLocaleLowerCase("en-US");
  const target = await resolveReviewToolPath(workspaceRoot, args["path"]);
  const results: string[] = [];
  let filesObserved = 0;
  let bytesObserved = 0;
  const truncated = await walkReviewFiles(workspaceRoot, target, async (file) => {
    filesObserved += 1;
    if (filesObserved > REVIEW_MAXIMUM_GREP_FILES) return false;
    if (file.size > REVIEW_MAXIMUM_READ_BYTES) return true;
    bytesObserved += file.size;
    if (bytesObserved > REVIEW_MAXIMUM_GREP_BYTES) return false;
    const bytes = await readFile(file.absolutePath);
    if (bytes.includes(0)) return true;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return true;
    }
    const lines = text.split(/\r?\n/gu);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      const haystack = caseSensitive ? line : line.toLocaleLowerCase("en-US");
      if (!haystack.includes(needle)) continue;
      results.push(`${file.relativePath}:${index + 1}: ${line}`);
      if (results.length >= REVIEW_MAXIMUM_RESULTS) return false;
    }
    return true;
  });
  if (results.length === 0) return truncated ? "No match before the bounded scan limit." : "No match.";
  return `${results.join("\n")}${truncated ? "\n[scan truncated by reviewer boundary]" : ""}`;
}

async function executeReviewFind(workspaceRoot: string, args: JsonObject): Promise<string> {
  const pattern = args["pattern"];
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > 256 || pattern.includes("\0")) {
    throw new ReviewToolInputError("The path wildcard is invalid.");
  }
  const matcher = reviewWildcardMatcher(pattern);
  const target = await resolveReviewToolPath(workspaceRoot, args["path"]);
  const results: string[] = [];
  const truncated = await walkReviewFiles(workspaceRoot, target, (file) => {
    if (matcher.test(file.relativePath.replace(/\\/gu, "/")) || matcher.test(basename(file.relativePath))) {
      results.push(file.relativePath);
    }
    return results.length < REVIEW_MAXIMUM_RESULTS;
  });
  if (results.length === 0) return truncated ? "No path matched before the bounded scan limit." : "No path matched.";
  return `${results.join("\n")}${truncated ? "\n[scan truncated by reviewer boundary]" : ""}`;
}

function reviewWildcardMatcher(pattern: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        source += ".*";
        index += 1;
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += character.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
    }
  }
  return new RegExp(`${source}$`, process.platform === "win32" ? "iu" : "u");
}

function validatedHostCapabilities(
  values: readonly HostComposedCapability[] | undefined
): ReadonlySet<HostComposedCapability> {
  const capabilities = new Set<HostComposedCapability>();
  for (const value of values ?? []) {
    if (!(HOST_COMPOSED_CAPABILITIES as readonly string[]).includes(value)) {
      throw new TypeError("Codex Host-composed capability is invalid.");
    }
    capabilities.add(value);
  }
  return capabilities;
}

function permissionModeFromResponse(value: JsonObject): PermissionMode {
  if (value["approvalPolicy"] !== "never") return "ask";
  const sandbox = value["sandbox"];
  if (isJsonObject(sandbox) && sandbox["type"] === "dangerFullAccess") return "bypassPermissions";
  if (sandbox === "danger-full-access") return "bypassPermissions";
  return "auto";
}

const CODEX_LOGIN_METHODS = Object.freeze([
  "api_key",
  "oauth_browser",
  "device_code"
] as const);

function nativeAuthenticationObservationStale() {
  return adapterError({
    code: "CODEX_PROVIDER_AUTHENTICATION_STATE_STALE",
    message: "The native Codex authentication state changed while it was being observed.",
    phase: "probe",
    retryable: true,
    stateMayHaveChanged: false,
    recovery: "Refresh the current Backend descriptor before continuing the authentication flow."
  });
}

function nativeAuthenticationRevokedTurnFailure() {
  return adapterError({
    code: "CODEX_PROVIDER_AUTHENTICATION_REVOKED",
    message: "The Codex Provider credential was revoked after native dispatch may have started.",
    phase: "dispatch",
    retryable: true,
    stateMayHaveChanged: true,
    recovery: "Inspect the native Session, sign in again, and explicitly resend only after its outcome is known."
  }).publicError;
}

function accountSnapshot(account: JsonValue | undefined, requiresAuthentication: boolean): CodexAccountSnapshot {
  const authenticated = isJsonObject(account) || !requiresAuthentication;
  return {
    authenticated,
    requiresAuthentication,
    authenticationState: authenticated ? "authenticated" : requiresAuthentication ? "signed_out" : "not_required",
    supportsLogin: requiresAuthentication,
    supportsLogout: authenticated && requiresAuthentication,
    loginMethods: CODEX_LOGIN_METHODS,
    ...(isJsonObject(account) && typeof account["type"] === "string" ? { authMode: account["type"] } : {})
  };
}

function codexSubscriptionAccountKey(backendId: string, providerId: string, principal: string): string {
  return createHash("sha256").update(JSON.stringify([backendId, providerId, principal])).digest("hex");
}

function codexAccountModelsAvailable(state: BackendDescriptor["authenticationState"]): boolean {
  return state === "authenticated" || state === "not_required";
}

function codexProviderAccessKind(account: CodexAccountSnapshot | undefined): "managed" | "apiKey" | "subscription" {
  if (account?.authMode === "apiKey") return "apiKey";
  return "subscription";
}

function pendingAccountSnapshot(current: CodexAccountSnapshot | undefined): CodexAccountSnapshot {
  return {
    ...(current ?? accountSnapshot(null, true)),
    authenticationState: "pending",
    supportsLogin: true
  };
}

function nextPaginationCursor(
  nextCursor: string | undefined,
  seen: Set<string>,
  code: string,
  operation: string
): string | undefined {
  if (nextCursor === undefined) return undefined;
  if (nextCursor.length > 4_096
    || /[\u0000-\u001f\u007f]/.test(nextCursor)
    || seen.has(nextCursor)) {
    throw paginationError(code, operation);
  }
  seen.add(nextCursor);
  return nextCursor;
}

function paginationError(code: string, operation: string) {
  return adapterError({
    code,
    message: `The Codex app-server returned an invalid cursor sequence during ${operation}.`,
    phase: "probe",
    stateMayHaveChanged: false,
    recovery: "Verify the stable app-server protocol before retrying discovery."
  });
}

function bindingForThread(
  threadId: string,
  generation: number,
  profileKey: string
): NativeSessionBinding {
  return {
    opaqueRef: referenceForThread(threadId, profileKey),
    nativeSessionId: threadId,
    generation
  };
}

function bindingFromReference(reference: string, generation: number): NativeSessionBinding {
  const parsed = parseNativeReference(reference);
  return {
    opaqueRef: reference,
    nativeSessionId: parsed.threadId,
    generation
  };
}

function referenceForThread(
  threadId: string,
  profileKey: string,
  sourceFingerprint?: string
): string {
  if (!isValidNativeThreadId(threadId) || !validReferenceDigest(profileKey)
    || (sourceFingerprint !== undefined && !validReferenceDigest(sourceFingerprint))) {
    throw invalidNativeReference();
  }
  const payload = {
    v: NATIVE_REFERENCE_VERSION,
    p: profileKey,
    t: threadId,
    ...(sourceFingerprint === undefined ? {} : { s: sourceFingerprint })
  };
  return `${NATIVE_REFERENCE_PREFIX}${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

function nativeThreadId(reference: string): string {
  return parseNativeReference(reference).threadId;
}

function parseNativeReference(reference: string): {
  readonly threadId: string;
  readonly profileKey: string;
  readonly sourceFingerprint?: string;
} {
  if (!reference.startsWith(NATIVE_REFERENCE_PREFIX)) throw invalidNativeReference();
  try {
    const encoded = reference.slice(NATIVE_REFERENCE_PREFIX.length);
    if (encoded.length === 0 || encoded.length > 2_048 || !/^[A-Za-z0-9_-]+$/u.test(encoded)) {
      throw new Error("invalid encoded reference");
    }
    const value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid reference");
    const record = value as Readonly<Record<string, unknown>>;
    const keys = Object.keys(record).sort().join(",");
    const hasSource = record["s"] !== undefined;
    if (record["v"] !== NATIVE_REFERENCE_VERSION
      || keys !== (hasSource ? "p,s,t,v" : "p,t,v")
      || typeof record["p"] !== "string"
      || typeof record["t"] !== "string"
      || !validReferenceDigest(record["p"])
      || !isValidNativeThreadId(record["t"])
      || (hasSource && (typeof record["s"] !== "string" || !validReferenceDigest(record["s"])))) {
      throw new Error("invalid reference fields");
    }
    return {
      threadId: record["t"],
      profileKey: record["p"],
      ...(hasSource ? { sourceFingerprint: record["s"] as string } : {})
    };
  } catch (error) {
    if (error !== null && typeof error === "object" && "publicError" in error) throw error;
    throw invalidNativeReference();
  }
}

function validReferenceDigest(value: string): boolean {
  return /^[0-9a-f]{64}$/u.test(value);
}

function invalidNativeReference() {
  return adapterError({
    code: "CODEX_NATIVE_REFERENCE_INVALID",
    message: "The Codex native Session reference is invalid or belongs to another profile.",
    phase: "probe",
    recovery: "Refresh native Session discovery."
  });
}

function expiredCatalogReference() {
  return adapterError({
    code: "CODEX_CATALOG_REFERENCE_EXPIRED",
    message: "The selected Codex catalog reference is no longer available.",
    phase: "provision",
    retryable: true,
    recovery: "Scan local tasks again and retry the import."
  });
}

function threadIdFromBinding(binding: NativeSessionBinding): string {
  const referenceThreadId = nativeThreadId(binding.opaqueRef);
  if (binding.nativeSessionId === undefined) return referenceThreadId;
  if (!isValidNativeThreadId(binding.nativeSessionId) || binding.nativeSessionId !== referenceThreadId) {
    throw adapterError({
      code: "CODEX_SESSION_BINDING_MISMATCH",
      message: "The Codex native Session binding contains conflicting thread identities.",
      phase: "probe",
      recovery: "Refresh the durable Session binding from native Session discovery."
    });
  }
  return binding.nativeSessionId;
}

function isValidNativeThreadId(value: string): boolean {
  return value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
}

function assertCodexDerivationTarget(source: TargetDescriptor, derived: TargetDescriptor): void {
  if (source.id !== derived.id
    || source.backendId !== derived.backendId
    || source.managed !== derived.managed
    || source.trusted !== derived.trusted
    || !sameRemoteWorkspace(source.remoteWorkspace, derived.remoteWorkspace)) {
    throw adapterError({
      code: "CODEX_SESSION_DERIVATION_TARGET_MISMATCH",
      message: "The derived workspace does not preserve the source Target identity.",
      phase: "provision",
      stateMayHaveChanged: false,
      recovery: "Retry through the owning Session and its derived workspace lease."
    });
  }
}

async function assertNativeThreadTarget(
  thread: NativeThread,
  expectedThreadId: string,
  workspaceRoot: string,
  phase: "probe" | "provision",
  remote = false
): Promise<void> {
  if (thread.id !== expectedThreadId || !(await nativeThreadMatchesWorkspace(thread, workspaceRoot, remote))) {
    throw adapterError({
      code: "CODEX_NATIVE_SESSION_TARGET_MISMATCH",
      message: "The Codex native Session identity or workspace does not match the selected Target.",
      phase,
      recovery: "Choose a native thread discovered for this exact Target workspace."
    });
  }
}

async function nativeThreadMatchesWorkspace(thread: NativeThread, workspaceRoot: string, remote = false): Promise<boolean> {
  if (thread.cwd === undefined) return false;
  if (remote) {
    return isNormalizedAbsolutePosixPath(thread.cwd)
      && isNormalizedAbsolutePosixPath(workspaceRoot)
      && thread.cwd === workspaceRoot;
  }
  if (!isAbsolute(thread.cwd)) return false;
  let nativeWorkspace: string;
  try {
    nativeWorkspace = await realpath(thread.cwd);
  } catch {
    return false;
  }
  return equalNativePaths(nativeWorkspace, workspaceRoot);
}

function equalNativePaths(left: string, right: string): boolean {
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);
  return process.platform === "win32"
    ? normalizedLeft.toLocaleLowerCase("en-US") === normalizedRight.toLocaleLowerCase("en-US")
    : normalizedLeft === normalizedRight;
}

function equalSkillPaths(left: string, right: string, remote: boolean): boolean {
  return remote ? left === right : equalNativePaths(left, right);
}

function validSkillPath(path: string, remote: boolean): boolean {
  return remote ? isNormalizedAbsoluteRemotePath(path, "posix") : isAbsolute(path);
}

function smartRouteUnavailable(stateMayHaveChanged = false): JokoError {
  return adapterError({
    code: stateMayHaveChanged ? "CODEX_SMART_ROUTING_UNKNOWN" : "CODEX_SMART_ROUTING_UNAVAILABLE",
    message: stateMayHaveChanged
      ? "The Codex smart-subagent route could not be confirmed."
      : "The exact Codex smart-subagent route is unavailable for this operation.",
    phase: "dispatch",
    retryable: false,
    stateMayHaveChanged,
    recovery: "Keep the input, refresh Backend settings, and retry only after the current runtime generation is available."
  });
}

interface PendingMcpCall {
  readonly threadId: string;
  readonly abort: AbortController;
  readonly cancel: () => void;
  readonly release: () => void;
}

function isNormalizedAbsolutePosixPath(value: string): boolean {
  return value.length > 0
    && value.length <= 16_384
    && !/[\u0000-\u001f\u007f\\]/u.test(value)
    && posixPath.isAbsolute(value)
    && posixPath.normalize(value) === value;
}

function isNormalizedAbsoluteWin32Path(value: string): boolean {
  return value.length > 0
    && value.length <= 16_384
    && !/[\u0000-\u001f\u007f]/u.test(value)
    && win32Path.isAbsolute(value)
    && win32Path.normalize(value) === value;
}

function isNormalizedAbsoluteRemotePath(value: string, pathStyle: "posix" | "win32"): boolean {
  return pathStyle === "posix" ? isNormalizedAbsolutePosixPath(value) : isNormalizedAbsoluteWin32Path(value);
}

function isNormalizedAbsoluteLocalPath(value: string): boolean {
  return value.length > 0
    && value.length <= 16_384
    && !/[\u0000-\u001f\u007f]/u.test(value)
    && isAbsolute(value)
    && normalize(value) === value;
}

function validatedRemoteCodexPathStyle(target: TargetDescriptor): "posix" | "win32" {
  const binding = target.remoteWorkspace;
  const pathStyle = remoteWorkspacePathStyle(binding);
  if (binding === undefined || !validRemoteWorkspaceIdentity(binding) || pathStyle === undefined
    || !isNormalizedAbsoluteRemotePath(binding.workspaceRoot, pathStyle)
    || (target.workspaceRoot === binding.workspaceRoot
      ? !isNormalizedAbsoluteRemotePath(target.workspaceRoot, pathStyle)
      : !isNormalizedAbsoluteLocalPath(target.workspaceRoot))) {
    throw adapterError({ code: "CODEX_REMOTE_TARGET_PATH_INVALID",
      message: "The remote Target workspace binding must contain an exact execution identity and canonical native paths.",
      phase: "provision", recovery: "Repair the remote Target workspace binding." });
  }
  return pathStyle;
}

function remoteTargetUnsupported() {
  return adapterError({ code: "CODEX_REMOTE_TARGET_UNSUPPORTED",
    message: "This Codex Backend instance does not provide a remote app-server transport.",
    phase: "provision", recovery: "Configure the remote Codex runtime before opening this Target." });
}

function remoteWorkspacePathStyle(
  binding: TargetDescriptor["remoteWorkspace"]
): "posix" | "win32" | undefined {
  if (binding === undefined) return process.platform === "win32" ? "win32" : "posix";
  if (binding.kind === "ssh") return "posix";
  if (isNormalizedAbsolutePosixPath(binding.workspaceRoot)) return "posix";
  if (isNormalizedAbsoluteWin32Path(binding.workspaceRoot)) return "win32";
  return undefined;
}

function validRemoteWorkspaceIdentity(binding: NonNullable<TargetDescriptor["remoteWorkspace"]>): boolean {
  const bounded = (value: string): boolean => value.length > 0
    && value.length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(value);
  return binding.kind === "ssh"
    ? bounded(binding.hostTargetId) && bounded(binding.hostId)
    : bounded(binding.controllerDeviceId)
      && bounded(binding.targetDeviceId)
      && binding.controllerDeviceId !== binding.targetDeviceId;
}

function codexNativeMemoryDirectory(
  host: AppServerHost,
  pathStyle: "posix" | "win32" = nativeRuntimePathStyle(host)
): string | undefined {
  const codexHome = host.initializeResult?.codexHome;
  if (codexHome === undefined
    || codexHome.length > 16_384
    || /[\u0000-\u001f\u007f]/u.test(codexHome)) return undefined;
  const paths = pathStyle === "win32" ? win32Path : posixPath;
  return isNormalizedAbsoluteRemotePath(codexHome, pathStyle)
    ? paths.join(codexHome, "memories")
    : undefined;
}

function supportsNativeMemoryRuntime(
  host: AppServerHost,
  pathStyle: "posix" | "win32" = nativeRuntimePathStyle(host)
): boolean {
  return versionFromUserAgent(host.initializeResult?.userAgent) === CODEX_APP_SERVER_VERSION
    && codexNativeMemoryDirectory(host, pathStyle) !== undefined;
}

function nativeRuntimePathStyle(host: AppServerHost): "posix" | "win32" {
  return host.initializeResult?.platformFamily.toLocaleLowerCase("en-US") === "windows"
    ? "win32"
    : "posix";
}

function validExecutionDomain(value: string): boolean {
  return value.length > 0 && value.length <= 4_096 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validMcpRoute(route: CodexMcpRoute): boolean {
  if (route.serverId.length === 0 || route.serverId.length > 512
    || !/^joko_[A-Za-z0-9_-]{1,64}$/u.test(route.name)
    || (route.hostApprovalTool !== undefined && !/^[A-Za-z0-9_-]{1,128}$/u.test(route.hostApprovalTool))
    || route.hostApprovalTools?.some(name => !/^[A-Za-z0-9_.-]{1,128}$/u.test(name))
    || (route.startupTimeoutSec !== undefined && (!Number.isSafeInteger(route.startupTimeoutSec) || route.startupTimeoutSec < 1 || route.startupTimeoutSec > 2_147_484))
    || (route.toolTimeoutSec !== undefined && (!Number.isSafeInteger(route.toolTimeoutSec) || route.toolTimeoutSec < 1 || route.toolTimeoutSec > 2_147_484))) return false;
  try {
    const url = new URL(route.url);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1" || url.hostname === "localhost";
    return url.protocol === "http:" && loopback && url.username === "" && url.password === ""
      && url.search === "" && url.hash === "" && url.pathname.length > 1;
  } catch {
    return false;
  }
}

function validMcpConfigIdentity(value: string): boolean {
  return value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function sameRemoteWorkspace(
  left: TargetDescriptor["remoteWorkspace"],
  right: TargetDescriptor["remoteWorkspace"]
): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.kind !== right.kind) return false;
  return left.kind === "ssh" && right.kind === "ssh"
    ? left.hostTargetId === right.hostTargetId
      && left.hostId === right.hostId
      && left.workspaceRoot === right.workspaceRoot
    : left.kind === "device_peer" && right.kind === "device_peer"
      && left.controllerDeviceId === right.controllerDeviceId
      && left.targetDeviceId === right.targetDeviceId && left.workspaceRoot === right.workspaceRoot;
}

function remoteMutationUnsupported(operation: string) {
  return adapterError({
    code: "CODEX_REMOTE_MUTATION_UNSUPPORTED",
    message: `The remote Codex runtime cannot ${operation}.`,
    phase: "dispatch",
    stateMayHaveChanged: false,
    recovery: "Use the supported remote text controls, or choose a local Codex Target for this operation."
  });
}

function remoteRuntimeStale() {
  return adapterError({
    code: "CODEX_REMOTE_RUNTIME_STALE",
    message: "The remote Codex Target, host, or transport authority changed during the read.",
    phase: "probe",
    retryable: true,
    stateMayHaveChanged: false,
    recovery: "Refresh the remote Target and retry the read."
  });
}

function remoteRuntimeCancelled() {
  return adapterError({
    code: "CODEX_REMOTE_READ_CANCELLED",
    message: "The remote Codex runtime operation was cancelled.",
    phase: "probe",
    retryable: true,
    stateMayHaveChanged: false,
    recovery: "Retry the read when the remote Target is still current."
  });
}

function mcpUnavailable(remote: boolean, stateMayHaveChanged = false) {
  return adapterError({
    code: remote ? "CODEX_REMOTE_MCP_UNAVAILABLE" : "CODEX_LOCAL_MCP_UNAVAILABLE",
    message: `The ${remote ? "remote" : "local"} Codex MCP route could not be isolated for this Session.`,
    phase: "provision",
    retryable: true,
    stateMayHaveChanged,
    recovery: remote
      ? "Reconnect the exact remote Target and retry after its MCP inventory and SSH forwarding are available."
      : "Retry after the local Codex runtime and MCP inventory are available."
  });
}

function mcpRuntimeGenerationStale() {
  return adapterError({
    code: "CODEX_RUNTIME_GENERATION_STALE",
    message: "The Codex app-server generation changed while isolating MCP configuration.",
    phase: "provision",
    retryable: true,
    stateMayHaveChanged: false,
    recovery: "Retry through the current Codex Backend instance."
  });
}

function mcpCallStale(remote: boolean) {
  return adapterError({
    code: remote ? "CODEX_REMOTE_MCP_CALL_STALE" : "CODEX_LOCAL_MCP_CALL_STALE",
    message: `The ${remote ? "remote" : "local"} Codex tool call no longer belongs to an active native turn.`,
    phase: "stream",
    retryable: false,
    stateMayHaveChanged: false,
    recovery: "Continue only from the current Session, Target, and native turn."
  });
}

function backendGeneration(context: AdapterContext): number {
  return context.backendInstanceGeneration ?? -1;
}

function serializedByteLength(value: JsonValue): number {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new ProtocolShapeError("native history is not serializable");
    return Buffer.byteLength(serialized, "utf8");
  } catch (error) {
    if (error instanceof ProtocolShapeError) throw error;
    throw new ProtocolShapeError("native history is not serializable");
  }
}

function turnIdFromParams(params: JsonValue): string | undefined {
  if (!isJsonObject(params)) return undefined;
  const direct = params["turnId"];
  if (typeof direct === "string" && isValidNativeThreadId(direct)) return direct;
  const turn = params["turn"];
  if (!isJsonObject(turn)) return undefined;
  const nested = turn["id"];
  return typeof nested === "string" && isValidNativeThreadId(nested) ? nested : undefined;
}

function threadIdFromParams(params: JsonValue): string | undefined {
  if (!isJsonObject(params)) return undefined;
  const direct = params["threadId"];
  if (typeof direct === "string" && isValidNativeThreadId(direct)) return direct;
  const thread = params["thread"];
  if (!isJsonObject(thread)) return undefined;
  const nested = thread["id"];
  return typeof nested === "string" && isValidNativeThreadId(nested) ? nested : undefined;
}

function observeYieldedExecNotification(runtime: SessionRuntime, method: string, params: JsonValue): void {
  const turnId = turnIdFromParams(params);
  if (turnId === undefined) return;
  const record = isJsonObject(params) ? params : undefined;
  if (method === "item/updated" || method === "item/completed") {
    rememberYieldedExecItem(runtime, turnId, record?.["item"], method === "item/updated" ? "updated" : "completed");
    return;
  }
  if (method !== "turn/completed") return;
  const turn = isJsonObject(record?.["turn"]) ? record["turn"] : undefined;
  if (!Array.isArray(turn?.["items"])) return;
  for (const item of turn["items"]) rememberYieldedExecItem(runtime, turnId, item, "completed");
}

function isAnonymousYieldHelperCompletion(method: string, params: JsonValue): boolean {
  if (method !== "item/completed" || !isJsonObject(params) || !isJsonObject(params["item"])) return false;
  const item = params["item"];
  if (yieldItemLedgerKey(item).length > 0) return false;
  return extractYieldedExecCellsFromCodexItem(item).length > 0
    || extractAliveYieldCellsFromCodexItem(item).length > 0
    || extractSettledYieldCellIdsFromCodexItem(item).length > 0;
}

function rememberYieldedExecItem(
  runtime: SessionRuntime,
  turnId: string,
  item: unknown,
  phase: "updated" | "completed"
): void {
  const record = isJsonObject(item) ? item : undefined;
  const itemId = yieldItemLedgerKey(record);
  const cells = dedupeYieldedExecCells([
    ...extractYieldedExecCellsFromCodexItem(item),
    ...extractAliveYieldCellsFromCodexItem(item)
  ]);
  const existing = runtime.yieldedExecCellsByTurnId.get(turnId) ?? new Map<string, YieldedExecCell[]>();
  if (cells.length === 0) {
    if (phase === "completed" && itemId.length > 0) existing.delete(itemId);
  } else if (itemId.length > 0) {
    existing.set(itemId, cells);
  } else if (phase === "completed") {
    existing.set("", dedupeYieldedExecCells([...(existing.get("") ?? []), ...cells]));
  }
  if (existing.size === 0) runtime.yieldedExecCellsByTurnId.delete(turnId);
  else runtime.yieldedExecCellsByTurnId.set(turnId, existing);

  const settledIds = extractSettledYieldCellIdsFromCodexItem(item);
  if (settledIds.length === 0) return;
  for (const [key, remembered] of [...existing.entries()]) {
    const remaining = remembered.filter((cell) => !settledIds.includes(cell.cellId));
    if (remaining.length === 0) existing.delete(key);
    else existing.set(key, remaining);
  }
  if (existing.size === 0) runtime.yieldedExecCellsByTurnId.delete(turnId);
  const claim = runtime.yieldContinuation;
  if (claim !== undefined) {
    for (const cellId of settledIds) claim.settledCellIds.add(cellId);
  }
}

function yieldItemLedgerKey(record: JsonObject | undefined): string {
  if (record === undefined) return "";
  for (const key of ["id", "call_id", "callId"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return "";
}

function yieldedCellsForTurn(runtime: SessionRuntime, turnId: string): YieldedExecCell[] {
  const byItem = runtime.yieldedExecCellsByTurnId.get(turnId);
  return byItem === undefined ? [] : dedupeYieldedExecCells([...byItem.values()].flat());
}

function resolveYieldTurnCompletion(
  runtime: SessionRuntime,
  params: JsonValue,
  events: readonly import("@joko/core").EventPayload[],
  completedPlan: CompletedPlan | undefined
): YieldTurnResolution {
  const turnId = turnIdFromParams(params);
  const record = isJsonObject(params) ? params : undefined;
  const turn = isJsonObject(record?.["turn"]) ? record["turn"] : undefined;
  if (turnId === undefined || turn === undefined || !events.some((event) => event.type === "done")) {
    return { events, logicalTerminal: false };
  }
  const yieldedCells = yieldedCellsForTurn(runtime, turnId);
  runtime.yieldedExecCellsByTurnId.delete(turnId);
  const claim = runtime.yieldContinuation;
  if (turn["status"] !== "completed") {
    if (claim !== undefined && claim.continuationTurnId === turnId) {
      claimYieldProductTerminal(runtime, claim);
      claim.deferredPlan = undefined;
      claim.state = "settled";
      runtime.yieldContinuation = undefined;
      claim.abort?.abort();
    }
    return { events, logicalTerminal: true };
  }

  if (claim !== undefined && claim.continuationTurnId === turnId
    && (claim.state === "starting" || claim.state === "active")) {
    const outstanding = dedupeYieldedExecCells([...claim.cells, ...yieldedCells])
      .filter((cell) => !claim.settledCellIds.has(cell.cellId));
    claim.abort = undefined;
    claim.deferredPlan = completedPlan ?? claim.deferredPlan;
    if (outstanding.length === 0) {
      claimYieldProductTerminal(runtime, claim);
      claim.state = "settled";
      runtime.yieldContinuation = undefined;
      return {
        events,
        logicalTerminal: true,
        ...((completedPlan ?? claim.deferredPlan) === undefined
          ? {}
          : { plan: (completedPlan ?? claim.deferredPlan)! })
      };
    }
    claim.cells = outstanding;
    if (claim.stopRequested) {
      return {
        events: withoutSuccessfulDone(events),
        logicalTerminal: false
      };
    }
    if (yieldedCells.length === 0 || claim.attemptsStarted >= YIELD_CONTINUATION_MAX_ATTEMPTS) {
      claim.state = "settled";
      return {
        events: withoutSuccessfulDone(events),
        logicalTerminal: true,
        failure: yieldedCells.length === 0 ? "no_progress" : "retry_exhausted"
      };
    }
    claim.state = "awaiting";
    claim.continuationTurnId = undefined;
    claim.clientUserMessageId = undefined;
    return {
      events: withoutSuccessfulDone(events),
      logicalTerminal: false,
      startClaim: claim
    };
  }

  if (claim === undefined && yieldedCells.length > 0) {
    const next: YieldContinuationClaim = {
      originTurnId: turnId,
      ...(runtime.partnerLearningTurn === undefined ? {} : { partnerLearningTurn: runtime.partnerLearningTurn }),
      context: runtime.activeTurnContext ?? runtime.context,
      cells: yieldedCells,
      settledCellIds: new Set(),
      attemptsStarted: 0,
      dispatchStarted: false,
      stopRequested: false,
      terminalClaimed: false,
      state: "awaiting",
      ...(completedPlan === undefined ? {} : { deferredPlan: completedPlan })
    };
    runtime.yieldTerminalOwner = undefined;
    runtime.yieldContinuation = next;
    return {
      events: withoutSuccessfulDone(events),
      logicalTerminal: false,
      startClaim: next
    };
  }

  return {
    events,
    logicalTerminal: true,
    ...(completedPlan === undefined ? {} : { plan: completedPlan })
  };
}

function withoutSuccessfulDone(
  events: readonly import("@joko/core").EventPayload[]
): readonly import("@joko/core").EventPayload[] {
  return events.filter((event) => event.type !== "done" || event.outcome !== "completed");
}

function bindYieldContinuationTurn(
  runtime: SessionRuntime,
  claim: YieldContinuationClaim,
  turnId: string
): void {
  if (runtime.yieldContinuation !== claim || claim.state === "cancelled" || claim.state === "settled") return;
  if (claim.continuationTurnId !== undefined && claim.continuationTurnId !== turnId) return;
  claim.continuationTurnId = turnId;
  claim.state = "active";
}

function yieldContinuationClientUserMessageId(
  runtime: SessionRuntime,
  claim: YieldContinuationClaim
): string {
  const digest = createHash("sha256")
    .update(runtime.sessionId).update("\0")
    .update(String(runtime.sessionGeneration)).update("\0")
    .update(runtime.threadId).update("\0")
    .update(claim.context.operationId ?? "").update("\0")
    .update(claim.originTurnId).update("\0")
    .update(String(claim.attemptsStarted))
    .digest("hex");
  return `${YIELD_CONTINUATION_CLIENT_ID_PREFIX}${digest}:${claim.attemptsStarted}`;
}

function yieldContinuationClientIdFromNotification(params: JsonValue): string | undefined {
  if (!isJsonObject(params)) return undefined;
  const candidates: unknown[] = [params["item"]];
  const turn = isJsonObject(params["turn"]) ? params["turn"] : undefined;
  if (Array.isArray(turn?.["items"])) candidates.push(...turn["items"]);
  for (const candidate of candidates) {
    if (!isJsonObject(candidate) || candidate["type"] !== "userMessage") continue;
    const clientId = candidate["clientId"];
    if (isYieldContinuationClientId(clientId)) return clientId;
  }
  return undefined;
}

function bindPlanTurnIntent(
  runtime: SessionRuntime,
  turnId: string,
  planMode: boolean,
  context?: AdapterContext
): void {
  if (planMode) {
    runtime.planTurnIds.add(turnId);
    if (context !== undefined) runtime.planContextByTurn.set(turnId, context);
  }
  else {
    runtime.planTurnIds.delete(turnId);
    runtime.planTextByTurn.delete(turnId);
    runtime.planContextByTurn.delete(turnId);
  }
}

function observePlanReviewNotification(
  runtime: SessionRuntime,
  method: string,
  params: JsonValue
): { readonly turnId: string; readonly markdown: string; readonly context: AdapterContext } | undefined {
  const turnId = turnIdFromParams(params);
  if (turnId === undefined) return undefined;
  if (method === "turn/started") {
    if (runtime.pendingTurnStart !== undefined) {
      bindPlanTurnIntent(
        runtime,
        turnId,
        runtime.pendingTurnStart.planMode,
        runtime.pendingTurnStart.context
      );
    }
    return undefined;
  }
  const record = isJsonObject(params) ? params : undefined;
  if (method === "item/completed") {
    const item = isJsonObject(record?.["item"]) ? record["item"] : undefined;
    if (item?.["type"] !== "plan" || typeof item["text"] !== "string") return undefined;
    if (!runtime.planTurnIds.has(turnId)) {
      if (runtime.pendingTurnStart?.planMode !== true) return undefined;
      bindPlanTurnIntent(runtime, turnId, true, runtime.pendingTurnStart.context);
    }
    const markdown = boundedPlanReviewText(item["text"]);
    if (markdown !== undefined) runtime.planTextByTurn.set(turnId, markdown);
    return undefined;
  }
  if (method !== "turn/completed") return undefined;
  const planTurn = runtime.planTurnIds.delete(turnId);
  let markdown = runtime.planTextByTurn.get(turnId);
  const context = runtime.planContextByTurn.get(turnId);
  runtime.planTextByTurn.delete(turnId);
  runtime.planContextByTurn.delete(turnId);
  if (!planTurn || context === undefined) return undefined;
  const turn = isJsonObject(record?.["turn"]) ? record["turn"] : undefined;
  if (turn?.["status"] !== "completed") return undefined;
  if (markdown === undefined && Array.isArray(turn["items"])) {
    for (const item of turn["items"]) {
      if (isJsonObject(item) && item["type"] === "plan" && typeof item["text"] === "string") {
        markdown = boundedPlanReviewText(item["text"]);
      }
    }
  }
  const trimmed = markdown?.trim();
  return trimmed === undefined || trimmed.length === 0
    ? undefined
    : { turnId, markdown: trimmed, context };
}

function boundedPlanReviewText(value: string): string | undefined {
  return Buffer.byteLength(value, "utf8") <= MAXIMUM_PLAN_REVIEW_BYTES ? value : undefined;
}

function collaborationModeForTurn(runtime: SessionRuntime): JsonObject | undefined {
  if (!runtime.planMode && !runtime.collaborationTouched) return undefined;
  if (runtime.modelId === undefined) {
    throw adapterError({
      code: "CODEX_MODEL_SELECTION_REQUIRED",
      message: "Codex Plan mode requires an explicit active model.",
      phase: "dispatch",
      recovery: "Select a model before sending a Plan-mode turn."
    });
  }
  return collaborationModeValue(
    runtime.planMode,
    runtime.modelId,
    runtime.effort,
    runtime.planMode || runtime.defaultCollaborationMarkerPending ? null : ""
  );
}

function collaborationModeValue(
  enabled: boolean,
  modelId: string,
  effort: string | undefined,
  developerInstructions: string | null
): JsonObject {
  return {
    mode: enabled ? "plan" : "default",
    settings: {
      model: modelId,
      reasoning_effort: effort ?? null,
      developer_instructions: developerInstructions
    }
  };
}

function reconcileRuntimeSettings(runtime: SessionRuntime, method: string, params: JsonValue): void {
  if (method !== "thread/settings/updated" || !isJsonObject(params) || !isJsonObject(params["threadSettings"])) return;
  const settings = params["threadSettings"];
  if (typeof settings["model"] === "string" && settings["model"].length > 0) runtime.modelId = settings["model"];
  if (Object.hasOwn(settings, "effort")) {
    runtime.effort = typeof settings["effort"] === "string" ? settings["effort"] : undefined;
  }
  if (Object.hasOwn(settings, "serviceTier")) {
    runtime.fastMode = isFastServiceTier(settings["serviceTier"]);
    runtime.state.observedFastMode = observedFastServiceTier(settings);
  }
  const collaboration = isJsonObject(settings["collaborationMode"])
    ? settings["collaborationMode"]
    : undefined;
  if (collaboration?.["mode"] === "plan" || collaboration?.["mode"] === "default") {
    runtime.planMode = collaboration["mode"] === "plan";
    runtime.collaborationTouched = true;
    if (runtime.planMode) runtime.defaultCollaborationMarkerPending = false;
  }
  runtime.nativeTasks.updateRoute(runtime.providerId, runtime.modelId, runtime.effort);
}

function rpcRequestKey(requestId: string | number): string {
  return `${typeof requestId}:${String(requestId)}`;
}

function compactionTerminal(method: string, params: JsonValue): "completed" | "failed" | undefined {
  if (method === "item/completed") {
    const record = isJsonObject(params) ? params : undefined;
    const item = isJsonObject(record?.["item"]) ? record["item"] : undefined;
    return item?.["type"] === "contextCompaction" ? "completed" : undefined;
  }
  if (method !== "turn/completed") return undefined;
  const record = isJsonObject(params) ? params : undefined;
  const turn = isJsonObject(record?.["turn"]) ? record["turn"] : undefined;
  const items = Array.isArray(turn?.["items"]) ? turn["items"] : [];
  if (!items.some((item) => isJsonObject(item) && item["type"] === "contextCompaction")) return undefined;
  return turn?.["status"] === "completed" ? "completed" : "failed";
}

function stateFromRuntime(runtime: SessionRuntime, thread?: NativeThread): NativeSessionState {
  return {
    binding: runtime.binding,
    ...(thread?.name === null || (thread?.name === undefined && runtime.name === undefined)
      ? {}
      : { name: thread?.name ?? runtime.name }),
    streaming: runtimeHasProductWork(runtime) || thread?.status?.["type"] === "active",
    compacting: false,
    pendingMessages: 0,
    ...(runtime.providerId === undefined ? {} : { providerId: runtime.providerId }),
    ...(runtime.modelId === undefined ? {} : { modelId: runtime.modelId }),
    ...(runtime.effort === undefined ? {} : { effort: runtime.effort }),
    fastMode: runtime.fastMode,
    permissionMode: runtime.permissionMode,
    planMode: runtime.planMode,
    ...(runtime.state.usage === undefined ? {} : { usage: runtime.state.usage.snapshot })
  };
}

async function observeDisconnectedTurn(
  observe: () => Promise<AcceptedNativeTurnOutcome | "retired" | undefined>,
  current: () => boolean,
  signal: AbortSignal
): Promise<AcceptedNativeTurnOutcome | "retired"> {
  let interval = 1_000;
  while (current() && !signal.aborted) {
    await delay(interval, undefined, { signal, ref: false });
    if (!current()) break;
    const observed = await observe();
    if (observed !== undefined && observed !== "in_progress") return observed;
    interval = Math.min(interval * 2, 15_000);
  }
  return "retired";
}

function runtimeHasProductWork(runtime: SessionRuntime): boolean {
  return runtime.state.activeTurnId !== undefined
    || runtime.rejectedTurnRetry !== undefined
    || runtime.yieldContinuation !== undefined
    || runtime.yieldContinuationStartFlight !== undefined;
}

function claimYieldProductTerminal(runtime: SessionRuntime, claim: YieldContinuationClaim): boolean {
  if (claim.terminalClaimed) return false;
  const owner = runtime.yieldTerminalOwner;
  if (owner !== undefined && owner !== claim && owner.terminalClaimed) return false;
  claim.terminalClaimed = true;
  runtime.yieldTerminalOwner = claim;
  return true;
}

function assertRuntimeProductIdle(runtime: SessionRuntime): void {
  if (!runtimeHasProductWork(runtime)) return;
  assertYieldContinuationIdle(runtime);
  throw adapterError({
    code: "CODEX_SESSION_BUSY",
    message: "This Session still owns active product work.",
    phase: "dispatch",
    retryable: true,
    stateMayHaveChanged: false,
    recovery: "Wait for the active work to finish or stop it before changing Session execution settings."
  });
}

function assertYieldContinuationIdle(runtime: SessionRuntime): void {
  if (runtime.yieldContinuation !== undefined || runtime.yieldContinuationStartFlight !== undefined) {
    throw yieldContinuationBusy();
  }
}

function stateFromThread(binding: NativeSessionBinding, thread: NativeThread): NativeSessionState {
  return {
    binding,
    ...(thread.name === null || thread.name === undefined ? {} : { name: thread.name }),
    streaming: thread.status?.["type"] === "active",
    compacting: false,
    pendingMessages: 0,
    fastMode: false,
    permissionMode: "ask"
  };
}

function modelFromNative(model: NativeModel, providerId: string): ProviderModel {
  const estimate = codexModelEstimate(model.model);
  const pricing = catalogModelReferencePricing(model.model.startsWith("openai/") ? model.model : `openai/${model.model}`);
  return {
    providerId,
    modelId: model.model,
    displayName: model.displayName,
    api: "openai-responses",
    referenceApi: "openai-responses",
    protocolMode: "matching",
    ...(model.description === undefined ? {} : { description: model.description }),
    ...(model.defaultReasoningEffort === undefined ? {} : { defaultEffort: model.defaultReasoningEffort }),
    ...(model.inputModalitiesDeclared !== true ? {} : {
      declaredInputModalities: [...model.inputModalities],
      declaredSupportsImages: model.inputModalities.includes("image")
    }),
    ...(model.serviceTiersDeclared !== true ? {} : {
      declaredSupportsFastMode: model.serviceTiers.some((tier) => tier.id === "fast" || tier.id === "priority"),
      declaredSupportsUltrafastMode: model.serviceTiers.some((tier) => tier.id === "ultrafast")
    }),
    contextWindow: estimate?.contextWindow ?? 0,
    maxOutputTokens: estimate?.maximumOutputTokens ?? 0,
    ...(estimate === undefined ? {} : { contextWindowSource: "estimated" as const, maxOutputTokensSource: "estimated" as const }),
    supportsImages: model.inputModalities.includes("image"),
    defaultVisible: estimate?.defaultVisible ?? !model.hidden,
    supportsFastMode: model.serviceTiers.some((tier) => tier.id === "fast" || tier.id === "priority")
      || model.serviceTiersDeclared !== true && estimate?.fastModeMultiplier !== undefined,
    supportsUltrafastMode: model.serviceTiers.some((tier) => tier.id === "ultrafast"),
    thinkingLevels: model.supportedReasoningEfforts.map((effort) => effort.reasoningEffort),
    cost: estimate?.price === undefined ? {} : {
      input: estimate.price.input,
      output: estimate.price.output,
      cacheRead: estimate.price.cacheRead,
      cacheWrite: estimate.price.cacheWrite
    },
    ...(estimate?.price === undefined && pricing === undefined ? {} : {
      pricing: pricing ?? {
        source: "providerReference" as const,
        currencyCode: "USD",
        updatedAt: estimate?.updatedAt ?? CODEX_MODEL_ESTIMATES_UPDATED_AT,
        cacheReadAvailable: estimate?.price?.cacheRead !== undefined,
        cacheWriteAvailable: estimate?.price?.cacheWrite !== undefined,
        ...(estimate?.fastModeMultiplier === undefined ? {} : { fastModeMultiplier: estimate.fastModeMultiplier }),
        ...(estimate?.longContext === undefined ? {} : { longContext: estimate.longContext })
      }
    })
  };
}

function withCodexModelContext(model: ProviderModel, native: CodexModelContext | undefined): ProviderModel {
  if (native === undefined) return model;
  const displayOnly = native.contextWindow === undefined && native.contextWindowMax !== undefined && model.contextWindow === 0;
  const fallback = displayOnly ? 272_000 : model.contextWindow;
  const contextWindow = native.contextWindow ?? Math.min(fallback, native.contextWindowMax ?? fallback);
  return { ...model, contextWindow,
    ...(displayOnly ? { contextWindowSource: "estimated" as const, contextWindowDisplayOnly: true as const } : {}),
    ...(native.contextWindow === undefined ? {} : { contextWindowSource: "declared" as const, defaultWorkingContextTokens: native.contextWindow }),
    ...(native.contextWindowMax === undefined ? {} : { contextWindowMax: native.contextWindowMax }) };
}

function resolveWorkingContext(context: AdapterContext, providerId: string | undefined, modelId: string | undefined): number | undefined {
  if (providerId === undefined || modelId === undefined) return undefined;
  const value = context.resolveModelWorkingContext?.({ providerId, modelId });
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1_000 || value > 100_000_000)) {
    throw adapterError({ code: "CODEX_WORKING_CONTEXT_INVALID", message: "The committed model working context is invalid.", phase: "provision", recovery: "Reload the committed model configuration." });
  }
  return value;
}

function workingContextConfiguration(configuration: JsonObject | undefined, context: AdapterContext,
  providerId: string | undefined, modelId: string | undefined): JsonObject {
  const result = { ...configuration };
  delete result["model_context_window"];
  delete result["model_auto_compact_token_limit"];
  const tokens = resolveWorkingContext(context, providerId, modelId);
  if (tokens !== undefined) {
    result["model_context_window"] = tokens;
    result["model_auto_compact_token_limit"] = codexCompactionLimit(context, providerId, modelId, tokens)!;
  }
  return result;
}

function codexCompactionLimit(context: AdapterContext, providerId: string | undefined, modelId: string | undefined, tokens: number | undefined) {
  return tokens === undefined ? undefined : codexAutoCompactLimit(tokens, modelAutoCompactionThreshold(context, providerId, modelId));
}

function isFastServiceTier(value: JsonValue | undefined): boolean | "ultrafast" {
  if (value === "ultrafast") return "ultrafast";
  if (value === "fast" || value === "priority") return true;
  if (value === undefined || value === null || value === "default" || value === "standard" || value === "auto") return false;
  throw adapterError({ code: "CODEX_SERVICE_TIER_UNSUPPORTED", message: "The native model returned an unsupported service tier.",
    phase: "probe", recovery: "Refresh the current model and runtime capabilities before retrying." });
}

function fastServiceTier(value: boolean | "ultrafast"): "fast" | "ultrafast" | null {
  if (value === "ultrafast") return "ultrafast";
  if (typeof value !== "boolean") throw adapterError({ code: "CODEX_SERVICE_TIER_INVALID", message: "The requested model speed is invalid.", phase: "provision",
    recovery: "Choose Standard, Fast, or Ultrafast from the model's declared capabilities." });
  return value ? "fast" : null;
}

function modelSupportsSpeed(model: ProviderModel, value: boolean | "ultrafast"): boolean {
  return value === false || (value === "ultrafast" ? model.supportsUltrafastMode === true : value === true && model.supportsFastMode === true);
}

function cancelledDispatch() {
  return adapterError({
    code: "CODEX_DISPATCH_CANCELLED",
    message: "The Codex input was cancelled before dispatch.",
    phase: "dispatch",
    recovery: "Keep the input and explicitly send it when ready."
  });
}

function assertDispatchNotCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw cancelledDispatch();
}

function waitForDispatchPreparation<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelledDispatch());
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      signal.removeEventListener("abort", onAbort);
      onAbort();
    }
    pending.then(
      (result) => { signal.removeEventListener("abort", onAbort); resolve(result); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
}

function nativeHistoryReadFailure(reason: "TIMEOUT" | "CANCELLED" | "STALE" | "SIZE_LIMIT") {
  return adapterError({
    code: `CODEX_NATIVE_HISTORY_${reason}`,
    message: reason === "STALE"
      ? "The Codex native history changed while its complete history was being read."
      : reason === "SIZE_LIMIT"
        ? "The Codex native history exceeds the configured safe read limit."
        : reason === "TIMEOUT"
          ? "The complete Codex native history read exceeded its deadline."
          : "The Codex native history read was cancelled.",
    phase: "probe",
    recovery: "Refresh the current native Session before explicitly reading its history again."
  });
}

function fullTurnSignature(turn: NativeTurn | undefined): string | undefined {
  return turn === undefined ? undefined : JSON.stringify({ ...turn, itemsView: "full" });
}

function waitForAbortable<T>(pending: Promise<T>, signal?: AbortSignal, cancelled?: () => unknown): Promise<T> {
  if (signal === undefined) return pending;
  return new Promise<T>((resolveWait, reject) => {
    const onAbort = (): void => reject(cancelled === undefined ? signal.reason : cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      signal.removeEventListener("abort", onAbort);
      onAbort();
    }
    pending.then(
      (result) => { signal.removeEventListener("abort", onAbort); resolveWait(result); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
}

function observedFastServiceTier(record: JsonObject): boolean | "ultrafast" | undefined {
  const tier = record["serviceTier"];
  return tier === undefined ? undefined : isFastServiceTier(tier);
}

function versionFromUserAgent(userAgent: string | undefined): string {
  if (userAgent === undefined) return "unknown";
  return userAgent.match(/\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/)?.[0] ?? "unknown";
}

function loginUrl(value: JsonValue | undefined): string {
  const raw = stringValue(value, "login URL");
  if (raw.length > 4_096) {
    throw adapterError({
      code: "CODEX_AUTH_PROTOCOL_INCOMPATIBLE",
      message: "The Codex app-server returned an invalid login URL.",
      phase: "probe",
      recovery: "Restart the native login flow with a compatible Codex version."
    });
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw adapterError({
      code: "CODEX_AUTH_PROTOCOL_INCOMPATIBLE",
      message: "The Codex app-server returned an invalid login URL.",
      phase: "probe",
      recovery: "Restart the native login flow with a compatible Codex version."
    });
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw adapterError({
      code: "CODEX_AUTH_PROTOCOL_INCOMPATIBLE",
      message: "The Codex login URL uses an unsafe scheme.",
      phase: "probe",
      recovery: "Use a compatible native login flow."
    });
  }
  return raw;
}

function isRichAnswerOperationId(operationId: string | undefined): boolean {
  return operationId !== undefined && /^rich-[a-f0-9]{64}$/u.test(operationId);
}
