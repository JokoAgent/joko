import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, posix as remotePath, relative, resolve, sep, win32 as win32Path } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { locateClaudeNativeRuntime } from "./native-runtime-locator.js";
import type { SpawnClaudeSetupTokenTerminal } from "./setup-token.js";
import {
  createChildRuntimeEnvironment,
  type DurableProcessOwnerOptions
} from "@joko/runtime-governance";
import { invokeProjectSnapshotTool, projectSnapshotInstructions, projectSnapshotTools, snapshotCheckoutName } from "@joko/core";
import { requiresNativeRootCall, MAXIMUM_EDITABLE_PLAN_LENGTH, NATIVE_PROMPT_IMAGE_MEDIA_TYPES, assertHostedExecution, claudeWireModelId, DESKTOP_INPUT_DENIAL, isDesktopInputCommand } from "@joko/core";
import { assertClaudeHostedModel, claudeHostedEnvironment, claudeHostedPrompt, claudeHostedSettings, prepareClaudeHostedExecution, sameClaudeHostedExecution } from "./hosted-execution.js";
import { CLAUDE_HOSTED_DISALLOWED_TOOLS, CLAUDE_HOSTED_EXECUTOR_SERVER, CLAUDE_HOSTED_GUEST_TOOLS, createClaudeHostedTools } from "./hosted-tools.js";
import {
  CAPABILITIES,
  CapabilityDrivenBackendAdapter,
  HOST_COMPOSED_CAPABILITIES,
  isClaudeMemoryTool,
  isProviderRefusalError,
  isProviderRefusalStop,
  isProductSlashCommand,
  JokoError,
  NativeResponseIdentities,
  NATIVE_HISTORY_OBSERVED_ASSISTANT_FIELD,
  NATIVE_HISTORY_ASSISTANT_STREAM_FIELD,
  NATIVE_HISTORY_ASSISTANT_TOOL_RESULT_FIELD,
  NATIVE_HISTORY_REPLACES_TRANSIENT_FIELD,
  redactClaudeMemoryToolEvent,
  snapshotNativeSkills,
  nativeTextInferenceImages,
  validNativeTextInferenceTimeout,
  modelAutoCompactionThreshold,
  modelImageInputOverride,
  type ApprovedSkillResolver,
  type NativeSkillPolicyResolver,
  type NativeSkillSnapshot,
  MEMORY_NATIVE_RESET_LOCAL_OPTION,
  SESSION_REWIND_SERVICE_NODE_ONLY_OPTION,
  type AdapterContext,
  type PartnerLearningTurnHandle,
  type AdapterEventMetadata,
  type ApprovedDirectory,
  type BackendAuthenticationState,
  type BackendDescriptor,
  type BlobRef,
  type BackgroundTaskOutputResult,
  type BackgroundWorkflowReadInput,
  type Capability,
  type CreateNativeSessionInput,
  type DurableNativeDispatchPreparation,
  type EventPayload,
  type HostComposedCapability,
  type InteractionDecision,
  type InteractionPayload,
  type ImportPortableNativeSessionInput,
  type ImportPortableNativeSessionResult,
  type KnownCapability,
  type MessageBlock,
  type ManagedProviderRuntimePort,
  type ManagedProviderRouteBinding,
  type ManagedProviderOperationLease,
  type ManagedProviderSubtaskLease,
  type ProviderRuntimeSupport,
  type NativeHistoryProjectedEvent,
  type NativeHistoryProjection,
  type NativeMemoryResetResult,
  type NativeMemoryStatus,
  type NativeSessionBinding,
  type NativeSessionDerivation,
  type NativeSessionDerivationLifecycle,
  type NativeSessionForkResult,
  type NativeSessionNavigation,
  type NativeSessionNavigationResult,
  type NativeNavigationTarget,
  type NativeSessionCatalogEntry,
  type NativeSessionCatalogResult,
  type NativeSessionPreview,
  type NativeSessionCandidate,
  type NativeSessionState,
  type NativeTextInferenceInput,
  type PermissionMode,
  type PortableNativeSession,
  type PromptInput,
  type ProviderAccountUsageSnapshot,
  type ProviderModel,
  type PublicError,
  type RuntimeProcessUsageSnapshot,
  type RuntimeResource,
  type RuntimeCommand,
  type StoredPortableNativeSessionInput,
  type SubagentControlInput,
  type TargetDescriptor,
  type TerminateRuntimeProcessInput,
  type UsageSnapshot
} from "@joko/core";
import { AsyncInputGate, deferred, type Deferred } from "./async-input-gate.js";
import { NativeModelUsageObserver } from "./model-substitution.js";
import { NativeQueryUsage } from "./native-query-usage.js";
import { ClaudeAccountUsageCache, parseClaudeAccountUsage } from "./account-usage.js";
import type { ClaudeManagedChildWorkspace, ClaudeManagedChildWorkspaceFactory } from "./managed-child-workspace.js";
import { claudeCodeError } from "./errors.js";
import { claudeModelEstimate } from "./model-estimates.js";
import type { ClaudeMcpBridgePort, ClaudeMcpCallResult, ClaudeMcpRuntimeLease, ClaudeMcpTool } from "./mcp-bridge.js";
import { SESSION_SDK_MAXIMUM_RESULT_BYTES, SessionSdkFailure } from "./session-sdk-owner.js";
import { readRegisteredBackgroundTaskOutput } from "./background-task-output.js";
import { readBackgroundWorkflowProgress } from "./workflow-progress.js";
import type { ClaudeFreshContextBindingLookup, ClaudeFreshContextIdentity, ClaudeFreshContextSnapshot } from "./fresh-context-owner.js";
import { prepareClaudePrompt, type ClaudeInputResolvers, type PreparedClaudePrompt } from "./prompt-input.js";
import { claudeNativeDispatchFingerprint } from "./native-dispatch-fingerprint.js";
import { portableClaudeTranscript, readClaudePortableTranscript, repairClaudeStoredTranscript, stageClaudePortableTranscript } from "./portable-transcript.js";
import { extractClaudeMessageErrorText, isClaudeModelDenial } from "./projection.js";
import { isUnparsedToolInput, LiveToolInputs } from "./unparsed-tool-input.js";
import {
  loadedClaudeTextResources,
  snapshotClaudeTextResources,
  type ClaudeRuntimeTextResource,
  type ClaudeTextResourceResolver
} from "./resources.js";
import {
  PartialMessageBuffer,
  ProjectionLimitError,
  SafeProjection,
  finite,
  providerModel,
  record,
  stringValue
} from "./projection.js";
import {
  CLAUDE_AGENT_SDK_CLI_VERSION,
  CLAUDE_AGENT_SDK_PACKAGE,
  CLAUDE_AGENT_SDK_VERSION,
  CLAUDE_MANAGED_AGENT_TOOL_NAME,
  DefaultClaudeSdkRuntime,
  claudeInputDispatchFence,
  claudeMcpServerName,
  type ClaudeCanUseToolOptions,
  type ClaudePermissionResult,
  type ClaudePermissionUpdate,
  type ClaudeSdkAccountInfo,
  type ClaudeSdkManagedAgentInput,
  type ClaudeSdkManagedAgentResult,
  type ClaudeSdkProbe,
  type ClaudeSdkInitializationResult,
  type ClaudeSdkModelInfo,
  type ClaudeSdkPermissionMode,
  type ClaudeSdkQuery,
  type ClaudeSdkHooks,
  type ClaudeSdkHookInput,
  type ClaudeSdkHookOutput,
  type ClaudeRemoteRuntimePort,
  type ClaudeSdkRuntime,
  type ClaudeSdkSessionInfo,
  type ClaudeSdkSessionMessage,
  type ClaudeSdkStoredSessionRuntime,
  type ClaudeTargetRuntime,
  type ClaudeSdkUserMessage
} from "./sdk-runtime.js";
import {
  claudeCatalogSourceIsCurrent,
  scanClaudeSessionCatalog,
  type ClaudeCatalogSource
} from "./session-catalog.js";
import { readClaudeNativeSessionPreview } from "./native-session-preview.js";
import {
  ClaudeCodeOAuthAccount,
  type ClaudeCodeAccountSnapshot,
  type ClaudeCodeCredentialPort
} from "./oauth-account.js";
import {
  ClaudeNativeTaskProjection,
  isNativeTaskSystemSubtype,
  type NativeTaskEmission
} from "./native-task-projection.js";
import {
  ClaudeNativeMemoryFilesystemError,
  resetClaudeNativeMemory,
  scanClaudeNativeMemory
} from "./native-memory.js";
import {
  ClaudeSessionStoreError,
  type ClaudeSessionStoreOperationSnapshot,
  type ClaudeSessionStoreOperationAccess,
  type ClaudeSessionStoreSessionAccess
} from "./claude-session-store.js";

const ADAPTER_ID = "claude-code";
const PROVIDER_ID = "claude-code";
const OPAQUE_REFERENCE_PREFIX = "claude-code:session:";
const STORED_OPAQUE_REFERENCE_PREFIX = "claude-code:stored-session:";
const DEFAULT_INITIALIZATION_TIMEOUT_MS = 20_000;
const DEFAULT_ADMISSION_TIMEOUT_MS = 20_000;
const MANUAL_COMPACTION_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_TEARDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT = 90;
const NATIVE_AUTO_COMPACT_WINDOW_MINIMUM = 100_000;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 5_000;
const DEFAULT_NATIVE_CONTINUATION_GRACE_MS = 60_000;
const DEFAULT_MAXIMUM_DISCOVERED_SESSIONS = 200;
const DEFAULT_MAXIMUM_CATALOG_SESSIONS = 1_000;
const MAX_NATIVE_HISTORY_MESSAGES = 10_000;
const NATIVE_HISTORY_PAGE_LIMIT = MAX_NATIVE_HISTORY_MESSAGES + 1;
const NATIVE_HISTORY_CONTINUATION_TIMEOUT_MS = 30_000;
const MAX_PROMPT_BYTES = 1024 * 1024;
const MAX_MANAGED_AGENT_RESULT_BYTES = 64 * 1024;
const MAX_MCP_COMPLETE_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_INTERACTION_CACHE = 256;
const MAX_PENDING_INTERACTIONS = 256;
const MAX_TURN_FRAMES = 100_000;
const MAX_TURN_IDENTITIES = 8_192;
const MAX_TURN_BLOCKS = 2_048;
const MAX_TURN_PROJECTED_CHARACTERS = 4 * 1024 * 1024;
const MAX_SESSION_TOOL_NAMES = 4_096;
const MAX_DESCRIPTOR_ITEMS = 4_096;
const MAX_PERMISSION_RULES = 256;
const MAX_PERMISSION_RULE_CONTENT = 4_096;
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const PERSISTED_MODEL_EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;
const DEFAULT_SETTING_SOURCES = ["user", "project", "local"] as const;
const NATIVE_CLI_PROFILE_VERSIONS = new Set(["2.1.292", "2.1.321"]);
const MAX_TURN_INPUTS = 64;
const SNAPSHOT_SERVER = "project-snapshot";
const SNAPSHOT_TOOLS: readonly ClaudeMcpTool[] = projectSnapshotTools(true).map(tool => ({
  ...tool, serverId: SNAPSHOT_SERVER, requiresNativeRoot: true, alwaysLoad: true
}));
const REVIEW_READ_TOOLS = ["Read", "Glob", "Grep"] as const;
const REVIEW_DISALLOWED_TOOLS = [
  "Bash",
  "Write",
  "Edit",
  "NotebookEdit",
  "Task",
  "Agent",
  "Skill",
  "AskUserQuestion",
  "ExitPlanMode",
  "CronCreate",
  "ScheduleWakeup",
  "WebFetch",
  "WebSearch",
  "mcp__*"
] as const;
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
const CLAUDE_RUNTIME_ENVIRONMENT_KEYS = Object.freeze([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BETAS",
  "ANTHROPIC_CONFIG_DIR",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_DEFAULT_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_LOG",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_API_BASE_URL",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
  "CLAUDE_CODE_GIT_BASH_PATH",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL",
  "CLAUDE_CODE_MANAGED_SETTINGS_PATH",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  "CLAUDE_CODE_RATE_LIMIT_TIER",
  "CLAUDE_CODE_REMOTE_SETTINGS_PATH",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
  "CLAUDE_CODE_SHELL",
  "CLAUDE_CODE_SUBSCRIPTION_TYPE",
  "CLAUDE_CODE_TMPDIR",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_VERTEX",
  "ANTHROPIC_AWS_API_KEY",
  "ANTHROPIC_AWS_BASE_URL",
  "ANTHROPIC_AWS_WORKSPACE_ID",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
  "ANTHROPIC_BEDROCK_REGION_PREFIX",
  "ANTHROPIC_BEDROCK_SERVICE_TIER",
  "ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION",
  "AWS_ACCESS_KEY_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONFIG_FILE",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_DEFAULT_REGION",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
  "AWS_ENDPOINT_URL",
  "AWS_ENDPOINT_URL_BEDROCK",
  "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
  "ANTHROPIC_GOOGLE_CLOUD_LOCATION",
  "ANTHROPIC_GOOGLE_CLOUD_PROJECT",
  "ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLOUD_ML_REGION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "AZURE_AUTHORITY_HOST",
  "AZURE_CLIENT_CERTIFICATE_PASSWORD",
  "AZURE_CLIENT_CERTIFICATE_PATH",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_FEDERATED_TOKEN_FILE",
  "AZURE_TENANT_ID"
] as const);
const CLAUDE_SENSITIVE_ENVIRONMENT_KEYS = Object.freeze([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy"
] as const);

function managedAuthEnvironmentOverrides(): Readonly<Record<string, string | undefined>> {
  return {
    ...Object.fromEntries(CLAUDE_RUNTIME_ENVIRONMENT_KEYS.map((key) => [key, undefined])),
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1"
  };
}

export interface ClaudeCodeAdapterOptions extends ClaudeInputResolvers {
  readonly instanceGeneration: number;
  readonly accountUsagePresence?: () => "active" | "asleep" | "locked" | undefined;
  readonly id?: string;
  readonly runtime?: ClaudeSdkRuntime;
  /** Resolves an exact SSH-bound SDK runtime for remote Targets. */
  readonly remoteRuntimes?: ClaudeRemoteRuntimePort;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Private owner-only local task shell environment, resolved per SDK runtime. */
  readonly taskShellEnv?: (context: AdapterContext) => Readonly<Record<string, string>>;
  /** Opaque Orchestrator-owned persistence boundary for the native subscription account. */
  readonly credentialPort?: ClaudeCodeCredentialPort;
  readonly managedProviders?: ManagedProviderRuntimePort;
  /** Private native subscription relay, provisioned by the hosted run owner. */
  readonly hostedSubscriptionTransport?: { readonly endpoint: string; readonly bearer: string; readonly assertCurrent: () => void;
    readonly registerModels?: (models: readonly Pick<ClaudeSdkModelInfo, "value" | "resolvedModel">[]) => void };
  readonly oauthFetch?: typeof fetch;
  readonly setupTokenTerminal?: SpawnClaudeSetupTokenTerminal;
  readonly oauthLoginTimeoutMs?: number;
  readonly oauthRefreshTimeoutMs?: number;
  readonly pathToClaudeCodeExecutable?: string;
  /** Adapter-private exact local process authority for crash recovery. */
  readonly processOwner?: DurableProcessOwnerOptions;
  /** Stable service-owned root for opaque native SessionStore data. It must be
   * disjoint from processOwner.rootDirectory. */
  readonly sessionStoreRootDirectory?: string;
  /** Workspace whose project/local native settings own Backend discovery. */
  readonly probeCwd?: string;
  readonly settingSources?: readonly ("user" | "project" | "local")[];
  readonly initializationTimeoutMs?: number;
  readonly admissionTimeoutMs?: number;
  readonly teardownTimeoutMs?: number;
  readonly interruptTimeoutMs?: number;
  readonly nativeContinuationGraceMs?: number;
  readonly maximumDiscoveredSessions?: number;
  readonly maximumCatalogSessions?: number;
  readonly redactValues?: readonly string[];
  /** Monotonic-enough wall clock used for task and streamed generation observations. */
  readonly now?: () => number;
  /** Product Host capabilities that do not require Adapter runtime integration. */
  readonly hostCapabilities?: readonly HostComposedCapability[];
  /** Reads the committed default for new native runtimes on this Provider. */
  readonly resolveSubagentModel?: (providerId: string) => string | undefined;
  /** Reads the committed native auto-memory choice for each new standard Query. */
  readonly resolveNativeMemoryEnabled?: () => boolean;
  /** Resolves approved text resources for one exact product Session runtime. */
  readonly resolveTextResources?: ClaudeTextResourceResolver;
  readonly resolveNativeSkills?: ApprovedSkillResolver;
  readonly resolveNativeSkillPolicy?: NativeSkillPolicyResolver;
  readonly prepareManagedChildWorkspace?: ClaudeManagedChildWorkspaceFactory;
  /** Service-owned Router authority for a committed local standard Session. */
  readonly mcpBridge?: ClaudeMcpBridgePort;
}

interface ActiveTurn {
  readonly selectedModelId?: string;
  readonly providerLease?: ManagedProviderOperationLease;
  readonly context: AdapterContext;
  readonly partnerLearningTurn?: PartnerLearningTurnHandle;
  readonly sessionGeneration: number;
  readonly backendInstanceGeneration: number;
  readonly queryGeneration: number;
  readonly operationId: string;
  readonly manualCompaction: boolean;
  manualCompactionStarted?: true;
  manualCompactionBoundary?: true;
  manualCompactionCancellation?: true;
  mcpCallCancellation: AbortController;
  checkoutConfirmationRequested?: true;
  readonly mcpRootToolWaiters: Map<string, Deferred<void>>;
  readonly nativeMcpToolCalls: Map<string, { readonly name: string; readonly input: Readonly<Record<string, unknown>>;
    claimed: boolean; retainCompleteText?: true }>;
  readonly subtaskRouteLeases: Map<string, ManagedSubtaskRouteGrant>;
  readonly subtaskRouteAdmissions: Map<string, ManagedSubtaskRouteAdmission>;
  readonly subtaskRouteDecisions: Map<string, ManagedSubtaskRouteDecision>;
  readonly managedNotifications: Map<string, ManagedContinuationNotification>;
  readonly managedContinuationUuids: Set<string>;
  readonly managedNotificationCancellation: AbortController;
  readonly userMessageUuid: string;
  readonly admission: Deferred<void>;
  readonly eventsReady: Deferred<void>;
  readonly blocks: MessageBlock[];
  readonly seenFrameUuids: Set<string>;
  readonly responseIdentities: NativeResponseIdentities;
  readonly seenParentMessageIds: Set<string>;
  readonly seenToolStarts: Set<string>;
  readonly seenToolResults: Set<string>;
  toolInputs: LiveToolInputs;
  readonly stream: PartialMessageBuffer;
  textStream?: { readonly blockId: string; readonly messageId: string } | null;
  textAssistant?: { readonly entryId: string; readonly messageId: string } | null;
  proseBeforeTool?: {
    readonly entryId: string;
    readonly messageId: string;
    readonly callId: string;
    readonly toolEntryId: string;
    resultEntryId?: string;
  };
  readonly steers: Map<string, SteerAdmission>;
  stopping: boolean;
  interruptConfirmation?: Deferred<void>;
  inputConsumed: boolean;
  nativeIdentityConfirmed: boolean;
  terminalClaimed: boolean;
  managedAuthorityRevoked: boolean;
  awaitingNativeContinuation: boolean;
  nativeContinuationSegment: boolean;
  managedNotificationDispatched: boolean;
  readonly continuationTaskIds: Set<string>;
  readonly pendingContinuationTaskIds: Set<string>;
  continuationTimer?: ReturnType<typeof setTimeout>;
  managedNotificationPump?: Promise<void>;
  frameCount: number;
  projectedCharacters: number;
  childOutputObserved: boolean;
  visibleParentText?: boolean;
  lastParentAssistantEmpty?: boolean;
  sawCompactionBoundary?: boolean;
  parentRefusal?: boolean;
  parentAssistantMessages: number;
  parentStreamMessages: number;
  parentGenerationDurationMs: number;
  parentGenerationReliable: boolean;
  parentStreamUsage: UsageSnapshot;
  parentStreamSegment?: ParentStreamSegment;
  assistantError?: string;
  assistantErrorText?: string;
  nativeRetry?: { readonly attempt: number; readonly maxAttempts: number; readonly delayMs: number };
}

interface ExplicitClaudeCompaction {
  readonly completion: Deferred<"compacted" | "noop">;
  readonly context: AdapterContext;
  consumed: boolean;
  initialized: boolean;
  boundaryObserved: boolean;
}

interface ManagedSubtaskRouteAdmission {
  readonly modelId: string;
  readonly cancellation: AbortController;
  readonly result: Promise<ManagedSubtaskRouteGrant>;
}

interface ManagedSubtaskRouteDecision {
  readonly modelId: string;
  readonly fingerprint: string;
  closed: boolean;
}

interface ManagedModelLimitSnapshot {
  readonly contextWindow: number | undefined;
  readonly maxOutputTokens: number | undefined;
}

interface ManagedSubtaskRouteGrant {
  readonly modelId: string;
  readonly limits: ManagedModelLimitSnapshot;
  readonly nativeEffort: NativeEffort | undefined;
  readonly cancellation: AbortController;
  readonly lease: ManagedProviderOperationLease | undefined;
}

interface ManagedContinuationNotification {
  readonly rawTaskId: string;
  readonly uuid: string;
  readonly status: "completed" | "failed";
  readonly summary: string;
  delivered: boolean;
}

interface ManagedChildTask {
  readonly nativeUsage: NativeQueryUsage;
  readonly rawTaskId: string;
  readonly toolUseId: string;
  readonly parentRawTaskId?: string;
  readonly turn: ActiveTurn;
  readonly input: ClaudeSdkManagedAgentInput;
  readonly grant: ManagedSubtaskRouteGrant;
  readonly background: boolean;
  readonly childSessionId: string;
  readonly promptUuid: string;
  readonly identity: Deferred<void>;
  readonly result: Promise<ClaudeSdkManagedAgentResult>;
  readonly notifications: Map<string, ManagedContinuationNotification>;
  readonly continuationUuids: Set<string>;
  readonly seenFrameUuids: Set<string>;
  workspaceRoot: string;
  workspace?: ClaudeManagedChildWorkspace;
  gate?: AsyncInputGate<ClaudeSdkUserMessage>;
  awaitingContinuation: boolean;
  notificationDispatched: boolean;
  notificationPump?: Promise<void>;
  continuationTimer?: ReturnType<typeof setTimeout>;
  pendingResult?: { readonly status: "completed" | "failed" | "stopped"; readonly summary: string; readonly usage?: UsageSnapshot; readonly durationMs?: number };
  processRetirementConfirmed: boolean;
  queryCreationAttempted: boolean;
  query?: ClaudeSdkQuery;
  terminalSettlement?: Promise<ClaudeSdkManagedAgentResult>;
  identityConfirmed: boolean;
  terminal: boolean;
  stopping: boolean;
}

interface ManagedChildNativeTaskOwner {
  readonly query: ClaudeSdkQuery;
  readonly rawTaskId: string;
}

interface SteerAdmission {
  readonly context: AdapterContext;
  readonly cancellation: AbortController;
  readonly admission: Deferred<void>;
  readonly eventsReady: Deferred<void>;
  consumed: boolean;
  accepted: boolean;
  resultConfirmed: boolean;
  terminalClaimed: boolean;
}

interface ParentStreamSegment {
  readonly startedAt: number;
  readonly messageId: string | undefined;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  outputTokens?: number;
}

interface PermissionCacheEntry {
  readonly fingerprint: string;
  readonly result: ClaudePermissionResult;
}

interface PendingPermission {
  readonly fingerprint: string;
  readonly promise: Promise<ClaudePermissionResult>;
}

interface WorkingContextRecovery {
  readonly runtime: NativeRuntime;
  readonly providerId: string;
  readonly modelId: string;
  readonly cancellation: AbortController;
  startup?: Promise<NativeRuntime>;
}

interface NativeRuntime {
  readonly nativeUsage: NativeQueryUsage;
  readonly modelUsageObserver: NativeModelUsageObserver;
  readonly accountUsageIdentity?: string;
  readonly mcpLease?: ClaudeMcpRuntimeLease;
  readonly managedRoute?: ManagedProviderRouteBinding;
  readonly managedEffortSnapshot?: ManagedQueryEffortSnapshot;
  readonly productSessionId: string;
  readonly target: TargetDescriptor;
  readonly binding: NativeSessionBinding;
  readonly sessionGeneration: number;
  readonly backendInstanceGeneration: number;
  readonly queryGeneration: number;
  readonly nativeSessionId: string;
  readonly storedSessionAccess?: ClaudeSessionStoreSessionAccess;
  freshContext?: ClaudeFreshContextSnapshot;
  requiresConfirmedRetirement?: boolean;
  processRetirementConfirmed?: boolean;
  readonly storedInitialization?: Deferred<void>;
  readonly gate: AsyncInputGate<ClaudeSdkUserMessage>;
  readonly abortController: AbortController;
  readonly query: ClaudeSdkQuery;
  readonly sdkRuntime: ClaudeSdkRuntime;
  readonly runtimeWorkspaceRoot: string;
  readonly remote: boolean;
  readonly assertRuntimeCurrent: () => void;
  readonly assertRuntimeRetirementCurrent: () => void;
  readonly baseContext: AdapterContext;
  readonly workingContextWindow: number | undefined;
  readonly compactionPct: number | undefined;
  readonly nativeTasks: ClaudeNativeTaskProjection;
  readonly managedChildren: Map<string, ManagedChildTask>;
  readonly managedChildByToolUseId: Map<string, ManagedChildTask>;
  readonly childNativeTaskOwners: Map<string, ManagedChildNativeTaskOwner>;
  readonly runtimePolicy: "standard" | "review_read_only";
  readonly subagentModel: string | undefined;
  readonly nativeMemoryEnabled: boolean | undefined;
  readonly appendSystemPrompt: string | undefined;
  readonly textResources: readonly ClaudeRuntimeTextResource[] | undefined;
  readonly nativeSkills: NativeSkillSnapshot | undefined;
  readonly capabilities: Set<string>;
  readonly pendingPermissions: Map<string, PendingPermission>;
  readonly resolvedPermissions: Map<string, PermissionCacheEntry>;
  readonly toolNames: Map<string, string>;
  readonly systemFrameUuids: Set<string>;
  consumer: Promise<void>;
  closed: boolean;
  externalTermination: boolean;
  retirementConfirmed: boolean;
  nativeTaskProjectionEnabled: boolean;
  systemInitializationConfirmed: boolean;
  compacting: boolean;
  nativeCompaction?: { readonly id: string; completed: boolean; boundaryObserved: boolean };
  explicitCompaction?: ExplicitClaudeCompaction;
  contextTokens?: number;
  steerEnabled: boolean;
  inputPreparation?: AbortController;
  pendingControl?: symbol;
  controlUncertain: boolean;
  freshSessionCanRestart: boolean;
  activeTurn?: ActiveTurn;
  initialization?: ClaudeSdkInitializationResult;
  modelId?: string;
  wireModelId?: string;
  effort?: string;
  fastMode: boolean;
  fastModeObservation?: FastModeObservation;
  publishedFastModeStatus?: string;
  permissionMode: PermissionMode;
  planMode: boolean;
  additionalDirectories: readonly ApprovedDirectory[];
  pendingAdditionalDirectories?: readonly ApprovedDirectory[];
  lastUsage?: UsageSnapshot;
}

type NativeEffort = typeof EFFORT_LEVELS[number];
type PersistedModelEffort = typeof PERSISTED_MODEL_EFFORT_LEVELS[number];

interface ManagedQueryEffortSnapshot {
  readonly productEffort: string | undefined;
  readonly nativeByModel: ReadonlyMap<string, NativeEffort | undefined>;
  readonly limitsByModel: ReadonlyMap<string, ManagedModelLimitSnapshot>;
  readonly limitEnvironment: Readonly<Record<string, string>>;
  readonly parentLimits: ManagedModelLimitSnapshot;
  readonly modelSettings?: Readonly<Record<string, { readonly effortLevel: PersistedModelEffort }>>;
  readonly globalEffort?: NativeEffort;
}

interface CatalogBindingSource {
  readonly source: ClaudeCatalogSource;
  readonly entry: NativeSessionCatalogEntry;
}

/** Capability-neutral seam used before one Provider credential is revoked. */
export interface ProviderAuthenticationRevocation {
  revokeProviderAuthentication(providerId: string): Promise<void>;
}

export class ClaudeCodeAdapter extends CapabilityDrivenBackendAdapter implements ProviderAuthenticationRevocation {
  override readonly id: string;
  readonly hostedExecutionCapabilities = { toolsOnSource: true, isolatedGuests: true } as const;
  readonly nativeTextInferenceCapabilities = { pluginOneshot: true, maxTokens: true } as const;
  readonly #runtime: ClaudeSdkRuntime;
  readonly #remoteRuntimes: ClaudeRemoteRuntimePort | undefined;
  readonly #resolvedTargetRuntimes = new Set<ClaudeSdkRuntime>();
  readonly #instanceGeneration: number;
  readonly #environment: Readonly<Record<string, string>>;
  readonly #taskShellEnv: ClaudeCodeAdapterOptions["taskShellEnv"];
  readonly #managedProviders: ManagedProviderRuntimePort | undefined;
  readonly #hostedSubscriptionTransport: ClaudeCodeAdapterOptions["hostedSubscriptionTransport"];
  readonly #pathToExecutable: string | undefined;
  readonly #setupTokenTerminal: SpawnClaudeSetupTokenTerminal | undefined;
  readonly #probeCwd: string;
  readonly #settingSources: readonly ("user" | "project" | "local")[];
  readonly #initializationTimeoutMs: number;
  readonly #admissionTimeoutMs: number;
  readonly #teardownTimeoutMs: number;
  readonly #interruptTimeoutMs: number;
  readonly #nativeContinuationGraceMs: number;
  readonly #maximumDiscoveredSessions: number;
  readonly #maximumCatalogSessions: number;
  readonly #hostCapabilities: ReadonlySet<HostComposedCapability>;
  readonly #inputResolvers: ClaudeInputResolvers;
  readonly #resolveTextResources: ClaudeTextResourceResolver | undefined;
  readonly #resolveNativeSkills: ApprovedSkillResolver | undefined;
  readonly #resolveNativeSkillPolicy: NativeSkillPolicyResolver | undefined;
  readonly #prepareManagedChildWorkspace: ClaudeManagedChildWorkspaceFactory | undefined;
  readonly #mcpBridge: ClaudeMcpBridgePort | undefined;
  readonly #resolveSubagentModel: ClaudeCodeAdapterOptions["resolveSubagentModel"];
  readonly #resolveNativeMemoryEnabled: ClaudeCodeAdapterOptions["resolveNativeMemoryEnabled"];
  readonly #nativeMemoryConfigDirectory: string;
  readonly #projection: SafeProjection;
  readonly #now: () => number;
  readonly #oauthAccount: ClaudeCodeOAuthAccount | undefined;
  readonly #accountUsage: ClaudeAccountUsageCache;
  readonly #privateManagedWorktreePaths = new Set<string>();
  readonly #sessions = new Map<string, NativeRuntime>();
  readonly #idleSessionExits = new Map<string, NativeSessionBinding>();
  readonly #nativeTextFlights = new Set<AbortController>();
  readonly #workingContextRecoveries = new Map<string, WorkingContextRecovery>();
  readonly #models = new Map<string, ClaudeSdkModelInfo>();
  readonly #toolNames = new Set<string>();
  readonly #catalogSources = new WeakMap<NativeSessionCatalogEntry, CatalogBindingSource>();
  #nextQueryGeneration = 1;
  #lastCliVersion: string | undefined;
  #authenticationState: BackendAuthenticationState = "pending";
  #externalAccountDetected = false;
  #ownsCredential = false;
  #disposed = false;
  #nativeMemoryOperationTail: Promise<void> = Promise.resolve();

  constructor(options: ClaudeCodeAdapterOptions) {
    super();
    if (!Number.isSafeInteger(options.instanceGeneration) || options.instanceGeneration < 0) {
      throw new TypeError("instanceGeneration must be a non-negative safe integer.");
    }
    const id = options.id?.trim() ?? ADAPTER_ID;
    if (id.length === 0 || id.length > 256) throw new TypeError("id must be a non-empty bounded string.");
    this.id = id;
    this.#managedProviders = options.managedProviders;
    this.#hostedSubscriptionTransport = options.hostedSubscriptionTransport;
    this.#taskShellEnv = options.taskShellEnv;
    this.#instanceGeneration = options.instanceGeneration;
    let subscriptionEnvironment: Readonly<Record<string, string>> | undefined;
    if (options.hostedSubscriptionTransport) {
      const transport = options.hostedSubscriptionTransport, endpoint = new URL(transport.endpoint);
      transport.assertCurrent();
      if (endpoint.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(endpoint.hostname)
        || !endpoint.port || endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash
        || !/^[A-Za-z0-9_-]{32,256}$/u.test(transport.bearer)) throw new Error("The hosted subscription transport is invalid.");
      subscriptionEnvironment = { ANTHROPIC_BASE_URL: transport.endpoint, ANTHROPIC_API_KEY: transport.bearer,
        ANTHROPIC_AUTH_TOKEN: transport.bearer, ANTHROPIC_CUSTOM_HEADERS: `x-joko-hosted-native-scope: ${transport.bearer}`,
        NO_PROXY: "127.0.0.1,::1", no_proxy: "127.0.0.1,::1" };
    }
    const childEnvironment = createChildRuntimeEnvironment({
      allowedKeys: [...CLAUDE_RUNTIME_ENVIRONMENT_KEYS, "ENABLE_TOOL_SEARCH"],
      overrides: {
        ...options.environment,
        ...(options.credentialPort === undefined && subscriptionEnvironment === undefined ? {} : managedAuthEnvironmentOverrides()),
        ...subscriptionEnvironment,
        CLAUDE_CODE_SUBAGENT_MODEL: undefined,
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: undefined,
        CLAUDE_AGENT_SDK_CLIENT_APP: "joko/0.1.0"
      },
      sensitiveKeys: [
        ...CLAUDE_SENSITIVE_ENVIRONMENT_KEYS,
        ...Object.keys(options.environment ?? {})
      ]
    });
    const environmentHome = childEnvironment.environment[process.platform === "win32" ? "USERPROFILE" : "HOME"] ?? homedir();
    const configDirectory = childEnvironment.environment["CLAUDE_CONFIG_DIR"] ?? join(environmentHome, ".claude");
    if (!isAbsolute(configDirectory)) throw new TypeError("The native Session configuration directory must be absolute.");
    const nativeMemoryConfigDirectory = resolve(configDirectory).normalize("NFC");
    this.#environment = Object.freeze({ ...childEnvironment.environment, CLAUDE_CONFIG_DIR: nativeMemoryConfigDirectory });
    this.#nativeMemoryConfigDirectory = nativeMemoryConfigDirectory;
    this.#pathToExecutable = options.pathToClaudeCodeExecutable;
    this.#setupTokenTerminal = options.setupTokenTerminal;
    if (options.probeCwd !== undefined && !isAbsolute(options.probeCwd)) {
      throw new TypeError("probeCwd must be an absolute path.");
    }
    this.#probeCwd = resolve(options.probeCwd ?? process.cwd());
    this.#settingSources = [...(options.settingSources ?? DEFAULT_SETTING_SOURCES)];
    this.#initializationTimeoutMs = positiveTimeout(options.initializationTimeoutMs, DEFAULT_INITIALIZATION_TIMEOUT_MS);
    this.#admissionTimeoutMs = positiveTimeout(options.admissionTimeoutMs, DEFAULT_ADMISSION_TIMEOUT_MS);
    this.#teardownTimeoutMs = positiveTimeout(options.teardownTimeoutMs, DEFAULT_TEARDOWN_TIMEOUT_MS);
    this.#runtime = options.runtime ?? new DefaultClaudeSdkRuntime({
      ...(options.processOwner === undefined ? {} : { processOwner: options.processOwner }),
      ...(options.sessionStoreRootDirectory === undefined
        ? {}
        : { sessionStoreRootDirectory: options.sessionStoreRootDirectory }),
      retirementTimeoutMs: this.#teardownTimeoutMs,
      environment: this.#environment,
      sessionOperationTimeoutMs: this.#initializationTimeoutMs
    });
    this.#remoteRuntimes = options.remoteRuntimes;
    this.#resolvedTargetRuntimes.add(this.#runtime);
    this.#interruptTimeoutMs = positiveTimeout(options.interruptTimeoutMs, DEFAULT_INTERRUPT_TIMEOUT_MS);
    this.#nativeContinuationGraceMs = positiveTimeout(
      options.nativeContinuationGraceMs,
      DEFAULT_NATIVE_CONTINUATION_GRACE_MS
    );
    this.#maximumDiscoveredSessions = positiveBound(
      options.maximumDiscoveredSessions,
      DEFAULT_MAXIMUM_DISCOVERED_SESSIONS,
      1_000
    );
    this.#maximumCatalogSessions = positiveBound(
      options.maximumCatalogSessions,
      DEFAULT_MAXIMUM_CATALOG_SESSIONS,
      1_000
    );
    this.#hostCapabilities = validatedHostCapabilities(options.hostCapabilities);
    this.#resolveSubagentModel = options.resolveSubagentModel;
    this.#resolveNativeMemoryEnabled = options.resolveNativeMemoryEnabled;
    this.#resolveTextResources = options.resolveTextResources;
    this.#resolveNativeSkills = options.resolveNativeSkills;
    this.#resolveNativeSkillPolicy = options.resolveNativeSkillPolicy;
    this.#prepareManagedChildWorkspace = options.prepareManagedChildWorkspace;
    this.#mcpBridge = options.mcpBridge;
    this.#inputResolvers = {
      ...(options.readBlob === undefined ? {} : { readBlob: options.readBlob }),
      ...(options.resolveFile === undefined ? {} : { resolveFile: options.resolveFile }),
      ...(options.resolveArtifactMention === undefined ? {} : { resolveArtifactMention: options.resolveArtifactMention })
    };
    this.#now = options.now ?? Date.now;
    this.#projection = new SafeProjection([
      ...(options.redactValues ?? []),
      ...Object.values(options.managedProviders?.environment ?? {}),
      ...childEnvironment.sensitiveValues
    ], () => [...this.#oauthAccount?.redactionValues() ?? [], ...this.#privateManagedWorktreePaths]);
    this.#oauthAccount = options.credentialPort === undefined || this.#hostedSubscriptionTransport !== undefined
      ? undefined
      : new ClaudeCodeOAuthAccount({
          credentials: options.credentialPort,
          ...(options.oauthFetch === undefined ? {} : { fetch: options.oauthFetch }),
          ...(options.oauthLoginTimeoutMs === undefined ? {} : { loginTimeoutMs: options.oauthLoginTimeoutMs }),
          ...(options.oauthRefreshTimeoutMs === undefined
            ? {}
            : { refreshTimeoutMs: options.oauthRefreshTimeoutMs })
        });
    this.#accountUsage = new ClaudeAccountUsageCache({
      readIdentity: () => this.#oauthAccount?.readUsageIdentity() ?? Promise.resolve(undefined),
      fetchSnapshot: signal => this.#fetchAccountUsage(signal),
      ...(options.accountUsagePresence === undefined ? {} : { presence: options.accountUsagePresence }),
      now: this.#now
    });
  }

  override async describe(): Promise<BackendDescriptor> {
    this.#hostedSubscriptionTransport?.assertCurrent();
    let runtimeAuthorization: Awaited<ReturnType<ClaudeCodeOAuthAccount["runtimeAuthorization"]>> = undefined;
    let managedAccount: ClaudeCodeAccountSnapshot | undefined;
    if (this.#oauthAccount !== undefined) {
      try {
        runtimeAuthorization = await this.#oauthAccount.runtimeAuthorization();
        managedAccount = await this.#oauthAccount.readAccount(false);
      } catch {
        managedAccount = {
          authenticated: false,
          authenticationState: "error",
          ownsCredential: this.#ownsCredential
        };
      }
    }
    let authorizationCurrent = true;
    let probe!: ClaudeSdkProbe;
    try {
      probe = await this.#runtime.probe({
        cwd: this.#probeCwd,
        env: {
          ...this.#environment,
          ...runtimeAuthorization?.environment
        },
        ...(runtimeAuthorization === undefined ? {} : { getOAuthToken: runtimeAuthorization.getOAuthToken }),
        ...(this.#pathToExecutable === undefined ? {} : { pathToClaudeCodeExecutable: this.#pathToExecutable }),
        settings: { apiKeyHelper: "" },
        settingSources: [...this.#settingSources],
        initializationTimeoutMs: this.#initializationTimeoutMs
      });
      authorizationCurrent = runtimeAuthorization?.isCurrent() ?? true;
    } finally {
      runtimeAuthorization?.release();
    }
    if (!authorizationCurrent) {
      this.#models.clear();
      managedAccount = await this.#oauthAccount?.readAccount(false).catch(() => ({
        authenticated: false,
        authenticationState: "error" as const,
        ownsCredential: this.#ownsCredential
      }));
    }
    const installed = probe.installed && probe.packageVersion === CLAUDE_AGENT_SDK_VERSION;
    const packageMismatch = probe.installed && probe.packageVersion !== CLAUDE_AGENT_SDK_VERSION;
    this.#observeProbe(probe, installed);
    const initialized = installed && probe.initialization !== undefined;
    if (managedAccount !== undefined) {
      const observedState = probe.initialization === undefined
        ? "error"
        : authenticationStateFor(probe.initialization.account, probe.apiKeySource);
      this.#externalAccountDetected = runtimeAuthorization === undefined
        && (observedState === "authenticated" || observedState === "not_required");
      this.#ownsCredential = managedAccount.ownsCredential;
      this.#authenticationState = managedAccount.authenticationState === "pending"
        ? "pending"
        : !managedAccount.ownsCredential && this.#externalAccountDetected
          ? "signed_out"
          : managedAccount.authenticationState;
      if (!authorizationCurrent || !managedAccount.authenticated || runtimeAuthorization === undefined) {
        this.#models.clear();
      }
    } else {
      this.#externalAccountDetected = false;
      this.#ownsCredential = false;
    }
    const expectedManagedAuthProbeBlock = managedAccount !== undefined
      && (managedAccount.authenticationState === "pending"
        || (!managedAccount.ownsCredential && managedAccount.authenticationState === "signed_out"));
    const descriptorError: PublicError | undefined = !installed ? {
      code: packageMismatch ? "CLAUDE_AGENT_SDK_VERSION_MISMATCH" : "CLAUDE_AGENT_SDK_UNAVAILABLE",
      message: packageMismatch
        ? `Claude Agent SDK ${CLAUDE_AGENT_SDK_VERSION} is required.`
        : "The Claude Agent SDK is unavailable.",
      phase: "backend_probe",
      retryable: false,
      stateMayHaveChanged: false,
      recovery: packageMismatch
        ? `Install exact package version ${CLAUDE_AGENT_SDK_VERSION}.`
        : "Install the declared Backend package dependency."
    } : !initialized && !expectedManagedAuthProbeBlock ? {
      code: "CLAUDE_CODE_STARTUP_PROBE_FAILED",
      message: "The native CLI could not complete startup discovery.",
      phase: "backend_probe",
      retryable: true,
      stateMayHaveChanged: false,
      recovery: "Repair native CLI settings or authentication, then retry discovery."
    } : undefined;
    const diagnostics = [
      `Claude Agent SDK ${CLAUDE_AGENT_SDK_VERSION}.`,
      this.#lastCliVersion === undefined
        ? "Native CLI version was not returned by the bounded startup probe."
        : `Native CLI ${this.#projection.text(this.#lastCliVersion, 128)}.`
    ];
    if (probe.diagnostic !== undefined) diagnostics.push(this.#projection.text(probe.diagnostic, 512));
    if (this.#externalAccountDetected && !this.#ownsCredential) {
      diagnostics.push("A native CLI account was detected outside Joko's credential boundary.");
    }
    const authenticationState = installed ? this.#authenticationState : "error";
    const catalogModels = [...this.#models.values()];
    const supportsLogin = installed && this.#oauthAccount !== undefined;
    const supportsLogout = installed && this.#oauthAccount !== undefined && this.#ownsCredential;
    const supportsSetupToken = supportsLogout && this.#setupTokenTerminal !== undefined
      && await this.#oauthAccount?.canSetupToken().catch(() => false);
    const nativeCliProfileSupported = supportsNativeCliProfile(this.#lastCliVersion);
    const supportsAccountUsage = installed && this.#oauthAccount !== undefined && this.#runtime.supportsAccountUsage === true && this.#runtime.readAccountUsage !== undefined
      && nativeCliProfileSupported;
    const descriptor: BackendDescriptor = {
      id: this.id,
      adapterKind: "claude-agent-sdk-stdio",
      instanceGeneration: this.#instanceGeneration,
      displayName: "Claude Code",
      version: this.#lastCliVersion === undefined
        ? `sdk-${CLAUDE_AGENT_SDK_VERSION}`
        : `sdk-${CLAUDE_AGENT_SDK_VERSION}+cli-${this.#projection.text(this.#lastCliVersion, 128)}`,
      health: installed ? (initialized || expectedManagedAuthProbeBlock ? "healthy" : "degraded") : "unavailable",
      installationState: installed ? "installed" : packageMismatch ? "error" : "not_installed",
      authenticationState,
      error: descriptorError,
      capabilities: capabilityManifest(
        installed,
        this.#runtime.supportsWorkspaceDerivation === true,
        this.#runtime.freshContexts !== undefined && this.#runtime.prepareFreshContextRecovery !== undefined,
        this.#remoteRuntimes?.supportsFreshContexts === true,
        nativeCliProfileSupported,
        this.#resolveSubagentModel !== undefined,
        this.#resolveNativeMemoryEnabled !== undefined,
        catalogModels,
        this.#managedModels().some((model) => model.thinkingLevels.length > 0),
        this.#runtime.processInspectionSupported === true && this.#runtime.inspectQueryProcesses !== undefined,
        this.#runtime.processInspectionSupported === true && this.#runtime.terminateQueryProcess !== undefined,
        this.#hostCapabilities,
        supportsLogin,
        supportsSetupToken === true,
        supportsLogout,
        this.#inputResolvers,
        this.#resolveTextResources !== undefined || this.#resolveNativeSkills !== undefined,
        supportsAccountUsage,
        this.#supportsPortableHistory(),
        this.#managedProviders !== undefined
      ),
      ...(this.#managedProviders === undefined ? {} : { providerRuntimeSupport: managedProviderSupport(this.#managedProviders.support) }),
      providers: [{
        providerId: PROVIDER_ID,
        displayName: "Anthropic",
        api: "anthropic-messages",
        accessKind: "subscription",
        accessProduct: "Claude",
        providesModelPricing: false,
        authenticationState,
        loginMethods: supportsLogin ? supportsSetupToken ? ["oauth_browser", "setup_token"] : ["oauth_browser"] : [],
        supportsLogin,
        supportsLogout,
        supportsRefresh: installed,
        supportsModelRefresh: installed
      }, ...(this.#managedProviders?.listProviders() ?? [])],
      models: [...catalogModels.map((model) => providerModel(model, this.#projection)), ...this.#managedModels()],
      tools: [...this.#toolNames].sort().map((name) => ({
        toolId: name,
        name,
        displayName: name,
        description: "A tool reported by the initialized native runtime.",
        inputSchema: { fields: [], allowsAdditionalFields: true },
        requiresPermission: true,
        streamingUpdates: true,
        enabled: true
      })),
      diagnostics
    };
    return descriptor;
  }

  #managedModels(): readonly ProviderModel[] {
    return (this.#managedProviders?.listModels() ?? []).flatMap((model) => {
      try { return [managedProviderModel(model, this.#managedProviders!.getThinkingLevelMap(model.providerId, model.modelId))]; }
      catch { return []; }
    });
  }

  async readAccount(refreshToken = false): Promise<ClaudeCodeAccountSnapshot> {
    if (this.#oauthAccount === undefined) {
      const authenticated = this.#authenticationState === "authenticated"
        || this.#authenticationState === "not_required";
      return {
        authenticated,
        authenticationState: this.#authenticationState,
        ownsCredential: false
      };
    }
    const account = await this.#oauthAccount.readAccount(refreshToken);
    this.#ownsCredential = account.ownsCredential;
    this.#authenticationState = account.authenticationState === "pending"
      ? "pending"
      : !account.ownsCredential && this.#externalAccountDetected
        ? "signed_out"
        : account.authenticationState;
    if (!account.authenticated) this.#models.clear();
    return {
      ...account,
      authenticated: account.authenticated && this.#authenticationState === "authenticated",
      authenticationState: this.#authenticationState
    };
  }

  async readAccountUsage(providerId: string, signal?: AbortSignal, source?: "background"): Promise<ProviderAccountUsageSnapshot> {
    this.#assertUsable();
    if (providerId !== PROVIDER_ID) throw claudeCodeError("CLAUDE_CODE_PROVIDER_ID_MISMATCH",
      "The selected Provider does not belong to this native account.", "probe");
    if (this.#oauthAccount === undefined || this.#runtime.supportsAccountUsage !== true || this.#runtime.readAccountUsage === undefined || !supportsNativeCliProfile(this.#lastCliVersion)) {
      return this.unsupported("provider.account_usage");
    }
    try {
      const snapshot = await this.#accountUsage.read(signal, source);
      this.#assertUsable();
      signal?.throwIfAborted();
      return snapshot ?? { providerId, observedAt: this.#now() };
    } catch {
      throw claudeCodeError("CLAUDE_CODE_ACCOUNT_USAGE_UNAVAILABLE", "Native account usage could not be read.", "probe",
        { retryable: true, recovery: "Refresh the authorized native account and retry after the usage cooldown." });
    }
  }

  async captureSubscriptionFingerprint(providerId: string, audience: string, signal?: AbortSignal) {
    this.#assertUsable();
    if (providerId !== PROVIDER_ID || this.#hostedSubscriptionTransport) return undefined;
    return this.#oauthAccount?.captureSubscriptionFingerprint(audience, signal);
  }

  async #fetchAccountUsage(signal: AbortSignal): Promise<ProviderAccountUsageSnapshot> {
    const authorization = await this.#oauthAccount?.runtimeAuthorization();
    if (authorization === undefined) throw new Error("Native account usage authorization is unavailable.");
    try {
      this.#assertUsable();
      signal.throwIfAborted();
      if (!authorization.isCurrent()) throw new Error("Native account usage authorization changed.");
      const usage = await this.#runtime.readAccountUsage!({
        cwd: this.#probeCwd,
        env: { ...this.#environment, ...authorization.environment },
        getOAuthToken: authorization.getOAuthToken,
        ...(this.#pathToExecutable === undefined ? {} : { pathToClaudeCodeExecutable: this.#pathToExecutable }),
        signal,
        timeoutMs: 20_000
      });
      this.#assertUsable();
      signal.throwIfAborted();
      if (!authorization.isCurrent()) throw new Error("Native account usage authorization changed.");
      return parseClaudeAccountUsage(usage, PROVIDER_ID, this.#now());
    } finally { authorization.release(); }
  }

  async beginLogin(input: { readonly method: string; readonly signal?: AbortSignal }): Promise<
    | { readonly method: "oauth_browser"; readonly loginId: string; readonly url: string }
    | { readonly method: "setup_token"; readonly loginId: string; readonly completion: Promise<void> }
  > {
    if (input.method === "setup_token" && this.#setupTokenTerminal && this.#oauthAccount
      && await this.#oauthAccount.canSetupToken()) {
      input.signal?.throwIfAborted();
      const binary = this.#pathToExecutable ?? (await locateClaudeNativeRuntime({
        sdkEntry: fileURLToPath(import.meta.resolve(CLAUDE_AGENT_SDK_PACKAGE))
      })).executable;
      if (!isAbsolute(binary) || !(await lstat(binary)).isFile()) {
        throw claudeCodeError("CLAUDE_CODE_CLI_UNAVAILABLE", "The configured native CLI is unavailable.", "authentication");
      }
      const cwd = await mkdtemp(join(tmpdir(), "joko-claude-setup-"));
      const cleanup = () => rm(cwd, { force: true, recursive: true, maxRetries: 3 });
      try {
        const flow = this.#oauthAccount.beginSetupTokenLogin({
          binary, cwd, env: { CLAUDE_CONFIG_DIR: cwd }, spawn: this.#setupTokenTerminal,
          ...(input.signal ? { signal: input.signal } : {}),
          beforeStart: () => this.#retireAuthorizedRuntimes()
        }, cleanup);
        this.#accountUsage.clear();
        this.#authenticationState = "pending";
        this.#models.clear();
        return flow;
      } catch (error) {
        await cleanup();
        throw error;
      }
    }
    if (input.method !== "oauth_browser" || this.#oauthAccount === undefined) {
      throw claudeCodeError(
        "CLAUDE_CODE_LOGIN_METHOD_UNSUPPORTED",
        "The selected login method is not supported by this Backend.",
        "authentication",
        { recovery: "Use the advertised browser sign-in method." }
      );
    }
    this.#accountUsage.clear();
    const result = await this.#oauthAccount.beginLogin(() => this.#retireAuthorizedRuntimes());
    this.#authenticationState = "pending";
    this.#models.clear();
    return result;
  }

  async cancelLogin(loginId: string): Promise<void> {
    if (this.#oauthAccount === undefined) {
      throw claudeCodeError(
        "CLAUDE_CODE_LOGIN_UNSUPPORTED",
        "This Backend has no managed subscription account channel.",
        "authentication"
      );
    }
    await this.#oauthAccount.cancelLogin(loginId);
    const account = await this.#oauthAccount.readAccount(false);
    this.#ownsCredential = account.ownsCredential;
    this.#authenticationState = account.authenticationState;
  }

  async readLoginOutcome(loginId: string): Promise<{
    readonly outcome: "pending" | "completed" | "cancelled" | "error";
    readonly failureReason?: "not_a_subscription";
  }> {
    if (this.#oauthAccount === undefined) return { outcome: "error" };
    return this.#oauthAccount.readLoginOutcome(loginId);
  }

  async logout(): Promise<void> {
    if (this.#oauthAccount === undefined) {
      throw claudeCodeError(
        "CLAUDE_CODE_LOGOUT_UNSUPPORTED",
        "This Backend has no Joko-owned subscription credential to remove.",
        "authentication"
      );
    }
    this.#accountUsage.clear();
    await this.#oauthAccount.logout({
      beforeDelete: () => this.revokeProviderAuthentication(PROVIDER_ID),
      onDeleted: () => {
        this.#ownsCredential = false;
        this.#authenticationState = "signed_out";
        this.#models.clear();
      }
    });
  }

  async revokeProviderAuthentication(providerId: string): Promise<void> {
    for (const flight of this.#nativeTextFlights) flight.abort();
    if (providerId !== PROVIDER_ID) return;
    this.#accountUsage.clear();
    await this.#retireAuthorizedRuntimes();
  }

  async getRuntimeProcessUsage(): Promise<RuntimeProcessUsageSnapshot> {
    const inspect = this.#runtime.inspectQueryProcesses;
    if (this.#runtime.processInspectionSupported !== true || inspect === undefined) {
      throw claudeCodeError(
        "CLAUDE_RUNTIME_PROCESS_USAGE_UNAVAILABLE",
        "Local Claude task-host processes cannot be inspected.",
        "resource",
        { retryable: true, recovery: "Use a service node with exact local process inspection support." }
      );
    }
    const runtimes = [...this.#sessions.values()].filter((runtime) =>
      !runtime.closed
      && !runtime.externalTermination
      && !runtime.remote
      && runtime.sdkRuntime === this.#runtime
      && runtime.backendInstanceGeneration === this.#instanceGeneration);
    let sampled: readonly { readonly runtime: NativeRuntime; readonly query: ClaudeSdkQuery; readonly processes: Awaited<ReturnType<typeof inspect>> }[];
    try {
      sampled = (await Promise.all(runtimes.flatMap((runtime) => runtimeQueries(runtime).map(async (query) => ({
        runtime,
        query,
        processes: await inspect.call(this.#runtime, query)
      })))));
    } catch (error) {
      throw claudeCodeError(
        "CLAUDE_RUNTIME_PROCESS_USAGE_FAILED",
        "Local Claude task-host process usage could not be inspected.",
        "resource",
        { retryable: true, recovery: "Retry after checking service-node process inspection support." }
      );
    }
    const identities = new Set<string>();
    const processes = sampled.flatMap(({ runtime, query, processes: usage }) => {
      if (this.#sessions.get(runtime.productSessionId) !== runtime || runtime.closed || runtime.externalTermination
        || runtime.sdkRuntime !== this.#runtime || !runtimeQueries(runtime).includes(query)) return [];
      return usage.map((process) => {
        const identity = `${process.ownerToken}\u0000${process.pid}`;
        if (identities.has(identity)) {
          throw claudeCodeError(
            "CLAUDE_RUNTIME_PROCESS_USAGE_INVALID",
            "The local Claude process owner returned a duplicate task-host root.",
            "resource"
          );
        }
        identities.add(identity);
        return {
          role: "task-host" as const,
          sessionId: runtime.productSessionId,
          generation: runtime.sessionGeneration,
          pid: process.pid,
          cpuPercent: process.cpuPercent,
          memoryKb: process.memoryKb,
          processCount: process.processCount,
          terminable: true,
          processInstanceId: process.ownerToken
        };
      });
    });
    return { capturedAt: this.#now(), processes };
  }

  async terminateRuntimeProcess(input: TerminateRuntimeProcessInput): Promise<void> {
    const runtime = this.#sessions.get(input.sessionId);
    const inspect = this.#runtime.inspectQueryProcesses;
    const terminate = this.#runtime.terminateQueryProcess;
    if (runtime === undefined || runtime.closed || runtime.externalTermination || runtime.remote || runtime.sdkRuntime !== this.#runtime
      || runtime.sessionGeneration !== input.generation
      || runtime.backendInstanceGeneration !== this.#instanceGeneration
      || this.#runtime.processInspectionSupported !== true || inspect === undefined || terminate === undefined) {
      throw runtimeProcessFenceMismatch();
    }
    let owner: ClaudeSdkQuery | undefined;
    for (const query of runtimeQueries(runtime)) {
      const usage = await inspect.call(this.#runtime, query).catch(() => []);
      if (usage.some((process) => process.pid === input.pid && process.ownerToken === input.processInstanceId)) {
        if (owner !== undefined) throw runtimeProcessFenceMismatch();
        owner = query;
      }
    }
    if (owner === undefined || this.#sessions.get(input.sessionId) !== runtime || runtime.closed || runtime.externalTermination
      || runtime.sessionGeneration !== input.generation || !runtimeQueries(runtime).includes(owner)) {
      throw runtimeProcessFenceMismatch();
    }
    runtime.externalTermination = true;
    try {
      await terminate.call(this.#runtime, owner, {
        pid: input.pid,
        processInstanceId: input.processInstanceId
      }, this.#teardownTimeoutMs);
    } catch {
      await this.#retireRuntime(runtime, false).catch(() => undefined);
      throw claudeCodeError(
        "CLAUDE_RUNTIME_PROCESS_EXIT_UNCONFIRMED",
        "The exact local Claude task-host process did not confirm retirement.",
        "shutdown",
        {
          retryable: true,
          stateMayHaveChanged: true,
          recovery: "Keep this Session generation fenced and refresh process usage before retrying."
        }
      );
    }
    await this.#retireRuntime(runtime, false);
  }

  async listModels(): Promise<readonly ProviderModel[]> {
    return (await this.describe()).models;
  }

  override async validateTarget(target: TargetDescriptor, assertPreparedRemoteCurrent?: () => void): Promise<void> {
    if (target.backendId !== this.id) {
      throw claudeCodeError("TARGET_BACKEND_MISMATCH", "The Target belongs to a different Backend.", "target", {
        recovery: "Select a Target owned by the Claude Code Backend."
      });
    }
    if (target.remoteWorkspace === undefined) {
      await validateCanonicalDirectory(target.workspaceRoot, "Target workspace");
      return;
    }
    validateRemoteTarget(target);
    if (target.workspaceRoot !== target.remoteWorkspace.workspaceRoot) {
      const pathStyle = remoteBindingPathStyle(target.remoteWorkspace)!;
      if (!normalizedAbsoluteRemotePath(target.workspaceRoot, pathStyle)) {
        await validateCanonicalDirectory(target.workspaceRoot, "Target fallback workspace");
      }
    }
    if (assertPreparedRemoteCurrent !== undefined) {
      if (!this.#remoteRuntimes?.validateRegistration) {
        throw claudeCodeError("REMOTE_RUNTIME_UNAVAILABLE", "The remote Claude Code runtime is unavailable.", "target",
          { retryable: true, recovery: "Install the fixed remote runtime for this project, then retry." });
      }
      await this.#remoteRuntimes.validateRegistration(target, assertPreparedRemoteCurrent);
      return;
    }
    const scoped = await this.#targetRuntime(target);
    scoped.assertCurrent();
  }

  async resolveNativeSessionReference(
    nativeReference: string,
    target: TargetDescriptor,
    generation: number
  ): Promise<NativeSessionBinding> {
    await this.validateTarget(target);
    const scoped = await this.#targetRuntime(target);
    const nativeSessionId = parseNativeSessionReference(nativeReference);
    const info = await this.#sessionInfo(nativeSessionId, target, undefined, scoped);
    if (info === undefined) throw continuityGap();
    assertSessionInfo(info, nativeSessionId, scoped.workspaceRoot, scoped.remote);
    return bindingFor(nativeSessionId, generation);
  }

  async listNativeSessions(target: TargetDescriptor): Promise<readonly NativeSessionCandidate[]> {
    this.#assertUsable();
    await this.validateTarget(target);
    const scoped = await this.#targetRuntime(target);
    let sessions: readonly ClaudeSdkSessionInfo[];
    try {
      scoped.assertCurrent();
      sessions = await scoped.runtime.listSessions({
        dir: scoped.workspaceRoot,
        limit: this.#maximumDiscoveredSessions,
        offset: 0,
        includeWorktrees: false,
        includeProgrammatic: true
      });
      scoped.assertCurrent();
    } catch {
      throw claudeCodeError(
        "NATIVE_SESSION_DISCOVERY_FAILED",
        "Native Sessions could not be discovered.",
        "session_discovery",
        {
          retryable: true,
          stateMayHaveChanged: false,
          recovery: "Verify native Session storage and retry discovery."
        }
      );
    }
    if (!Array.isArray(sessions) || sessions.length > this.#maximumDiscoveredSessions) {
      throw claudeCodeError(
        "NATIVE_SESSION_DISCOVERY_INVALID",
        "Native Session discovery returned an invalid or unbounded result.",
        "session_discovery",
        { recovery: "Keep native attachment disabled until discovery can be refreshed safely." }
      );
    }
    const candidates: NativeSessionCandidate[] = [];
    const seen = new Set<string>();
    for (const session of sessions) {
      const candidate = nativeSessionCandidate(session, scoped.workspaceRoot, scoped.remote, this.#projection);
      if (candidate === undefined || seen.has(candidate.nativeReference)) continue;
      seen.add(candidate.nativeReference);
      candidates.push(candidate);
    }
    candidates.sort((left, right) => right.modifiedAt - left.modifiedAt
      || left.nativeReference.localeCompare(right.nativeReference));
    return candidates;
  }

  async scanNativeSessionCatalog(): Promise<NativeSessionCatalogResult> {
    this.#assertUsable();
    const scan = await scanClaudeSessionCatalog({
      configDirectory: this.#environment["CLAUDE_CONFIG_DIR"],
      maximumEntries: this.#maximumCatalogSessions
    });
    const entries = scan.summaries.map((summary): NativeSessionCatalogEntry => {
      const title = summary.title === undefined
        ? undefined
        : this.#projection.text(summary.title, 512).trim();
      const nativeReference = `${OPAQUE_REFERENCE_PREFIX}${summary.nativeSessionId}`;
      const entry: NativeSessionCatalogEntry = {
        nativeReference,
        nativeSessionId: summary.nativeSessionId,
        ...(title === undefined || title.length === 0 ? {} : { title }),
        ...(summary.workingDirectory === undefined ? {} : { workingDirectory: summary.workingDirectory }),
        ...(summary.projectDirectory === undefined ? {} : { projectDirectory: summary.projectDirectory }),
        createdAt: summary.createdAt,
        modifiedAt: summary.modifiedAt,
        archived: false,
        placement: "project",
        existingMatch: "binding"
      };
      this.#catalogSources.set(entry, { source: summary.source, entry: { ...entry } });
      return entry;
    });
    return {
      entries,
      rejectedCount: scan.rejectedCount
    };
  }

  async scanNativeSessionPreviewCatalog(): Promise<NativeSessionCatalogResult> {
    return this.scanNativeSessionCatalog();
  }

  async readNativeSessionPreview(entry: NativeSessionCatalogEntry): Promise<NativeSessionPreview> {
    this.#assertUsable();
    const source = this.#catalogSources.get(entry);
    if (source === undefined || !catalogEntryMatches(entry, source.entry)) throw catalogSourceChanged();
    return readClaudeNativeSessionPreview(source.source, (text) => this.#projection.text(text, 1_200));
  }

  async bindCatalogSession(
    entry: NativeSessionCatalogEntry,
    generation: number
  ): Promise<NativeSessionBinding> {
    this.#assertUsable();
    const bindingSource = this.#catalogSources.get(entry);
    if (bindingSource === undefined
      || !catalogEntryMatches(entry, bindingSource.entry)) {
      throw catalogSourceChanged();
    }
    const nativeSessionId = parseCatalogNativeReference(entry.nativeReference);
    if (nativeSessionId !== bindingSource.entry.nativeSessionId) throw catalogSourceChanged();
    if (!(await claudeCatalogSourceIsCurrent(bindingSource.source))) throw catalogSourceChanged();
    return bindingFor(nativeSessionId, generation);
  }

  override async createSession(
    input: CreateNativeSessionInput,
    context: AdapterContext
  ): Promise<NativeSessionBinding> {
    if (input.fastMode === "ultrafast") throw claudeCodeError("ULTRAFAST_UNSUPPORTED", "Ultrafast requires the Codex runtime", "provision");
    this.#assertUsable();
    this.#assertBackendInstance(context);
    const runtimePolicy = reviewRuntimePolicy(input, context);
    await this.validateTarget(input.target);
    await this.validateTarget(context.target);
    assertSameTarget(input.target, context.target);
    if (context.generation < 0 || !Number.isSafeInteger(context.generation)) {
      throw claudeCodeError("SESSION_GENERATION_INVALID", "The Session generation is invalid.", "session");
    }
    if (this.#sessions.has(context.sessionId)) {
      throw claudeCodeError("SESSION_ALREADY_ATTACHED", "This product Session already has a native runtime.", "session");
    }
    const extraDirectories = await this.#validateExtraDirectories(context.extraDirectories ?? [], context);
    if (input.nativeStart?.kind === "attach") {
      const binding = await this.resolveNativeSessionReference(
        input.nativeStart.nativeReference,
        input.target,
        context.generation
      );
      // An attached task already owns its model and reasoning history. New-task
      // defaults are not proof of a user-requested runtime mutation and must
      // not overwrite that native state. The SDK requires a permission mode,
      // so resume with the least-privileged interactive mode; axes that cannot
      // yet be observed remain absent from NativeSessionState.
      await this.#startRuntime(binding, context, {
        resume: true,
        permissionMode: "ask",
        additionalDirectories: extraDirectories,
        runtimePolicy
      });
      return binding;
    }
    if (context.hostedExecution) assertHostedExecution(context.hostedExecution);
    else assertFullAccessTarget(input.permissionMode, context.target, "session_start");
    if (input.providerId !== undefined && input.providerId !== PROVIDER_ID && !this.#managedProviders?.hasProvider(input.providerId)) {
      throw claudeCodeError("PROVIDER_UNAVAILABLE", "The requested provider is not owned by this Backend.", "model", {
        recovery: "Use the Claude Code provider catalog."
      });
    }
    const effort = normalizeProductEffort(input.effort);
    if (input.effort !== undefined && effort === undefined) {
      throw claudeCodeError("EFFORT_UNAVAILABLE", "The requested effort level is unsupported.", "model", {
        recovery: `Choose one of: ${EFFORT_LEVELS.join(", ")}.`
      });
    }
    if (input.nativeStart?.kind === "new" && input.nativeStart.parentNativeReference !== undefined) {
      throw claudeCodeError("BACKEND_CAPABILITY_UNAVAILABLE", "This Adapter does not provide native parent-session creation.", "capability", {
        recovery: "Create a fresh Session or attach an existing native Session."
      });
    }
    const binding = bindingFor(randomUUID(), context.generation);
    await this.#startRuntime(binding, context, {
      resume: false,
      providerId: input.providerId,
      modelId: input.modelId,
      effort,
      fastMode: input.fastMode,
      permissionMode: input.permissionMode,
      title: input.name,
      appendSystemPrompt: input.appendSystemPrompt ?? context.appendSystemPrompt,
      additionalDirectories: extraDirectories,
      runtimePolicy
    });
    return binding;
  }

  override async resumeSession(binding: NativeSessionBinding, context: AdapterContext): Promise<NativeSessionState> {
    this.#assertUsable();
    const runtimePolicy = reviewResumeRuntimePolicy(context);
    await this.validateTarget(context.target);
    const resumedBinding = this.#resumeBindingForContext(binding, context);
    const recoveringWorkingContext = this.#workingContextRecoveries.has(context.sessionId);
    if (recoveringWorkingContext) {
      await this.refreshModelWorkingContext({ ...context, binding: resumedBinding });
    }
    const existing = this.#sessions.get(context.sessionId);
    if (existing !== undefined) {
      this.#assertCurrent(existing, context, resumedBinding);
      return nativeState(existing);
    }
    if (recoveringWorkingContext) throw continuityGap();
    const runtime = await this.#startRuntime(resumedBinding, context, {
      resume: true,
      permissionMode: "ask",
      additionalDirectories: await this.#validateExtraDirectories(context.extraDirectories ?? [], context),
      appendSystemPrompt: context.appendSystemPrompt,
      runtimePolicy
    });
    return nativeState(runtime);
  }

  hasConfirmedIdleSessionExit(sessionId: string, binding: NativeSessionBinding): boolean {
    const exited = this.#idleSessionExits.get(sessionId);
    return exited !== undefined && !this.#sessions.has(sessionId) && exited.opaqueRef === binding.opaqueRef
      && exited.nativeSessionId === binding.nativeSessionId && exited.generation === binding.generation;
  }

  captureSteerTurnId(sessionId: string, owner: import("@joko/core").NativeTurnOwner): string | undefined {
    const runtime = this.#sessions.get(sessionId), turn = runtime?.activeTurn;
    return runtime && !runtime.closed && !runtime.externalTermination && turn?.nativeIdentityConfirmed && !turn.stopping && !turn.terminalClaimed
      && !turn.awaitingNativeContinuation && turn.context.generation === owner.generation && turn.context.inputQueueItemId === owner.queueItemId
      && turn.context.inputAttemptId === owner.attemptId ? turn.userMessageUuid : undefined;
  }

  readLiveTurnRunning(binding: NativeSessionBinding, context: AdapterContext): boolean | undefined {
    const session = this.#sessions.get(context.sessionId);
    if (!session) return undefined;
    this.#assertCurrent(session, context, binding);
    return session.activeTurn !== undefined;
  }

  override async inspectSession(binding: NativeSessionBinding, context: AdapterContext): Promise<NativeSessionState> {
    await this.validateTarget(context.target);
    this.#assertBindingContext(binding, context);
    const existing = this.#sessions.get(context.sessionId);
    if (existing !== undefined) {
      this.#assertCurrent(existing, context, binding);
      return nativeState(existing);
    }
    assertStandardReviewContext(context, "inspect a detached native Session");
    const route = parseBindingRoute(binding);
    const nativeSessionId = route.nativeSessionId;
    const scoped = await this.#targetRuntime(context.target, context.signal);
    const storedAccess = route.kind === "stored"
      ? await this.#claimStoredSession(route, context.target, scoped)
      : undefined;
    const info = await this.#sessionInfo(nativeSessionId, context.target, context.signal, scoped, storedAccess);
    if (info === undefined) {
      if (storedAccess !== undefined || !this.#supportsFreshContext(context.target)
        || context.binding === undefined || !isDeepStrictEqual(context.binding, binding)) throw continuityGap();
      const lookup = this.#freshContextLookup(binding, context, scoped);
      const snapshot = await scoped.runtime.freshContexts!.getForBinding(lookup);
      if (snapshot?.lifecycle !== "adopted" || snapshot.dispatch !== "never_dispatched") throw continuityGap();
      await scoped.runtime.prepareFreshContextRecovery!();
      context.signal.throwIfAborted();
      await scoped.runtime.freshContexts!.claim(lookup, { retirementConfirmed: true });
      scoped.assertCurrent();
      const messages = await scoped.runtime.getSessionMessages(nativeSessionId, {
        dir: scoped.workspaceRoot, limit: 1, offset: 0, includeSystemMessages: true, signal: context.signal
      });
      if (!Array.isArray(messages) || messages.length !== 0) throw continuityGap();
      return {
        binding, streaming: false, compacting: false, pendingMessages: 0,
        providerId: context.modelSelection?.providerId ?? PROVIDER_ID,
        ...(context.modelSelection?.modelId === undefined ? {} : { modelId: context.modelSelection.modelId }),
        fastMode: false, permissionMode: "ask"
      };
    }
    if (storedAccess === undefined) assertSessionInfo(info, nativeSessionId, scoped.workspaceRoot, scoped.remote);
    else assertSessionInfoIdentity(info, nativeSessionId);
    return {
      binding,
      ...(info.customTitle === undefined ? {} : { name: this.#projection.text(info.customTitle, 512) }),
      streaming: false,
      compacting: false,
      pendingMessages: 0,
      providerId: PROVIDER_ID,
      fastMode: false,
      permissionMode: "ask"
    };
  }

  async inspectNativeSessionDeletion(
    binding: NativeSessionBinding,
    context: AdapterContext
  ): Promise<"present" | "absent" | "unknown"> {
    try {
      assertStandardReviewContext(context, "inspect native Session deletion");
      await this.validateTarget(context.target);
      this.#assertBindingContext(binding, context);
      if (context.binding?.opaqueRef !== binding.opaqueRef
        || context.binding.generation !== binding.generation
        || context.binding.nativeSessionId !== binding.nativeSessionId) return "unknown";
      const route = parseBindingRoute(binding);
      const scoped = await this.#targetRuntime(context.target, context.signal);
      scoped.assertCurrent();
      if (route.kind === "stored") {
        if (route.workspaceAuthority !== claudeWorkspaceAuthority(context.target)
          || scoped.runtime.storedSessions?.inspectDeletion === undefined) return "unknown";
        const result = await scoped.runtime.storedSessions.inspectDeletion({
          workspaceAuthority: route.workspaceAuthority,
          sessionId: route.nativeSessionId
        });
        scoped.assertCurrent();
        await this.validateTarget(context.target);
        this.#assertBindingContext(binding, context);
        return result;
      }
      const info = await scoped.runtime.getSessionInfo(route.nativeSessionId, {
        dir: scoped.workspaceRoot,
        signal: context.signal
      });
      scoped.assertCurrent();
      await this.validateTarget(context.target);
      this.#assertBindingContext(binding, context);
      // The ordinary SDK lookup has no durable profile identity in this
      // binding. A missing result could be a changed profile, not deletion.
      if (info === undefined) {
        if (!this.#supportsFreshContext(context.target)) return "unknown";
        const snapshot = await scoped.runtime.freshContexts!.getForBinding(this.#freshContextLookup(binding, context, scoped));
        if (snapshot?.dispatch !== "never_dispatched" || snapshot.lifecycle === "reserved") return "unknown";
        const messages = await scoped.runtime.getSessionMessages(route.nativeSessionId, {
          dir: scoped.workspaceRoot, limit: 1, offset: 0, includeSystemMessages: true, signal: context.signal
        });
        scoped.assertCurrent();
        if (!Array.isArray(messages) || messages.length !== 0) return "unknown";
        return snapshot.lifecycle === "cleaned" ? "absent" : "present";
      }
      assertSessionInfo(info, route.nativeSessionId, scoped.workspaceRoot, scoped.remote);
      return "present";
    } catch {
      return "unknown";
    }
  }

  async exportPortableNativeSession(context: AdapterContext): Promise<PortableNativeSession> {
    assertStandardReviewContext(context, "export portable native history");
    const binding = context.binding;
    if (binding === undefined) throw continuityGap();
    this.#assertBindingContext(binding, context);
    const snapshot = await this.readStoredPortableNativeSession({ target: context.target, binding, assertCurrent: () => {
      context.signal.throwIfAborted();
      this.#assertBindingContext(binding, context);
    } });
    if (snapshot === undefined) throw claudePortableUnavailable("This Claude task has no persisted native transcript.");
    return snapshot;
  }

  async readStoredPortableNativeSession(input: StoredPortableNativeSessionInput): Promise<PortableNativeSession | undefined> {
    const assertCurrent = (): void => {
      input.assertCurrent();
      this.#assertPortableHistory(input.target);
    };
    assertCurrent();
    await this.validateTarget(input.target);
    const route = parseBindingRoute(input.binding);
    const target = { ...input.target, workspaceRoot: await realpath(input.target.workspaceRoot) };
    assertCurrent();
    if (route.kind === "stored") {
      const store = this.#runtime.storedSessions;
      if (route.workspaceAuthority !== claudeWorkspaceAuthority(input.target)
        || store?.readPortableTranscript === undefined) throw continuityGap();
      const raw = store.readPortableTranscript({ workspaceAuthority: route.workspaceAuthority, sessionId: route.nativeSessionId });
      assertCurrent();
      return raw === undefined ? undefined : portableClaudeTranscript(raw, route.nativeSessionId);
    }
    const info = await this.#sessionInfo(route.nativeSessionId, target);
    assertCurrent();
    if (info === undefined) return undefined;
    assertSessionInfo(info, route.nativeSessionId, target.workspaceRoot);
    const projectDirectoryName = this.#environment["CLAUDE_CODE_PROJECT_DIR_NAME"];
    const snapshot = await readClaudePortableTranscript({ profile: this.#nativeMemoryConfigDirectory, workspace: target.workspaceRoot,
      sessionId: route.nativeSessionId, assertCurrent, ...(projectDirectoryName === undefined ? {} : { projectDirectoryName }) });
    const confirmed = await this.#sessionInfo(route.nativeSessionId, target);
    assertCurrent();
    if (snapshot === undefined || confirmed === undefined || confirmed.lastModified !== info.lastModified) {
      throw claudePortableUnavailable("The original Claude transcript changed during export.");
    }
    assertSessionInfo(confirmed, route.nativeSessionId, target.workspaceRoot);
    return snapshot;
  }

  async importPortableNativeSession(input: ImportPortableNativeSessionInput, signal: AbortSignal): Promise<ImportPortableNativeSessionResult> {
    const assertCurrent = (): void => { signal.throwIfAborted(); this.#assertPortableHistory(input.target); };
    assertCurrent();
    await this.validateTarget(input.target);
    const target = { ...input.target, workspaceRoot: await realpath(input.target.workspaceRoot) };
    const projectDirectoryName = this.#environment["CLAUDE_CODE_PROJECT_DIR_NAME"];
    const staged = await stageClaudePortableTranscript({ profile: this.#nativeMemoryConfigDirectory, workspace: target.workspaceRoot,
      bytes: input.bytes, assertCurrent, ...(projectDirectoryName === undefined ? {} : { projectDirectoryName }),
      ...(input.localSidecars === undefined ? {} : { localSidecars: input.localSidecars }),
      ...(input.nativeSessionId === undefined ? {} : { operationIdentity: input.nativeSessionId }) });
    try {
      const info = await this.#sessionInfo(staged.sessionId, target, signal);
      assertCurrent();
      if (info === undefined) throw claudePortableUnavailable("Claude could not identify the restored transcript.");
      assertSessionInfo(info, staged.sessionId, target.workspaceRoot);
      const readPage = async (offset: number): Promise<readonly ClaudeSdkSessionMessage[]> => {
        const page = await this.#runtime.getSessionMessages(staged.sessionId, { dir: target.workspaceRoot, signal,
          limit: NATIVE_HISTORY_PAGE_LIMIT, offset, includeSystemMessages: true });
        assertCurrent();
        if (!Array.isArray(page) || page.length > NATIVE_HISTORY_PAGE_LIMIT) throw invalidNativeHistory();
        return page;
      };
      const first = await readPage(0);
      const history = first.length === NATIVE_HISTORY_PAGE_LIMIT ? await completeLocalNativeHistory(first, readPage) : first;
      const projection = projectNativeHistory(history, staged.sessionId, this.#projection);
      if (input.activeEntryId !== undefined && (projection.activeEntryId ?? null) !== input.activeEntryId) {
        throw claudePortableUnavailable("Claude did not restore the selected task history position.");
      }
      const messages = new Set(projection.events.flatMap(event => event.payload.type === "message_complete"
        ? [`${event.payload.role}\0${event.nativeEntryId}`] : []));
      const confirmed = await this.#sessionInfo(staged.sessionId, target, signal);
      assertCurrent();
      if (confirmed === undefined || confirmed.lastModified !== info.lastModified) {
        throw claudePortableUnavailable("The receiving Claude transcript changed during verification.");
      }
      assertSessionInfo(confirmed, staged.sessionId, target.workspaceRoot);
      return { ...bindingFor(staged.sessionId, input.generation),
        ...(input.reportImportedEntryIds ? { importedEntryIds: [...new Set(projection.events.map(event => event.nativeEntryId))] } : {}),
        ...(input.localSidecars === undefined ? {} : { rollbackUnadopted: staged.rollback }),
        ...(input.messageIdentities === undefined ? {} : { confirmedMessageIdentities: input.messageIdentities
          .filter(message => messages.has(`${message.role}\0${message.entryId}`)) }) };
    } catch (error) {
      try { await staged.rollback(); }
      catch (cleanup) { throw new AggregateError([error, cleanup], "Could not retire the unadopted Claude transcript."); }
      throw error;
    }
  }

  supportsPortableNativeSession(target: TargetDescriptor): boolean {
    return target.backendId === this.id && target.remoteWorkspace === undefined && this.#supportsPortableHistory();
  }

  #supportsPortableHistory(): boolean {
    return this.#hostedSubscriptionTransport === undefined && (this.#lastCliVersion === CLAUDE_AGENT_SDK_CLI_VERSION
      || (this.#pathToExecutable === undefined && this.#runtime.bundledCliVersion === CLAUDE_AGENT_SDK_CLI_VERSION));
  }

  #assertPortableHistory(target: TargetDescriptor): void {
    this.#assertUsable();
    if (!this.#supportsPortableHistory() || target.backendId !== this.id || target.remoteWorkspace !== undefined) {
      throw claudePortableUnavailable("Portable Claude history requires the fixed native runtime and its service-node workspace.");
    }
  }

  async getNativeHistoryProjection(context: AdapterContext): Promise<NativeHistoryProjection> {
    this.#assertUsable();
    assertStandardReviewContext(context, "read persisted native history");
    const runtime = this.#requireRuntime(context);
    const binding = context.binding;
    if (binding === undefined) throw continuityGap();
    this.#assertBindingContext(binding, context);
    const nativeSessionId = parseBinding(binding);
    if (nativeSessionId !== runtime.nativeSessionId) throw continuityGap();

    const info = await this.#sessionInfo(
      nativeSessionId,
      context.target,
      context.signal,
      targetRuntimeOf(runtime),
      runtime.storedSessionAccess
    );
    this.#assertCurrent(runtime, context, binding);
    if (info === undefined) {
      if (!await this.#hasEmptyHistoryProof(runtime, context)) throw continuityGap();
      const empty = await this.#readForkHistory(runtime, nativeSessionId, context.signal);
      this.#assertCurrent(runtime, context, binding);
      if (empty.messages.length !== 0 || !await this.#hasEmptyHistoryProof(runtime, context)) throw continuityGap();
      return projectNativeHistory([], nativeSessionId, this.#projection);
    }
    if (runtime.storedSessionAccess === undefined) {
      assertSessionInfo(info, nativeSessionId, runtime.runtimeWorkspaceRoot, runtime.remote);
    } else {
      assertSessionInfoIdentity(info, nativeSessionId);
    }

    const readPage = async (offset: number, signal?: AbortSignal): Promise<readonly ClaudeSdkSessionMessage[]> => {
      const options = {
        dir: runtime.runtimeWorkspaceRoot, limit: NATIVE_HISTORY_PAGE_LIMIT, offset, includeSystemMessages: true as const,
        ...(signal === undefined ? {} : { signal })
      };
      let page: readonly ClaudeSdkSessionMessage[];
      try {
        runtime.assertRuntimeCurrent();
        page = runtime.storedSessionAccess === undefined
          ? await runtime.sdkRuntime.getSessionMessages(nativeSessionId, options)
          : await runtime.sdkRuntime.storedSessions!.getSessionMessages(nativeSessionId, { ...options, access: runtime.storedSessionAccess });
        runtime.assertRuntimeCurrent();
      } catch {
        throw nativeHistoryReadFailed("The native Session history could not be read.");
      }
      this.#assertCurrent(runtime, context, binding);
      if (!Array.isArray(page)) throw invalidNativeHistory();
      if (page.length > NATIVE_HISTORY_PAGE_LIMIT) throw nativeHistoryLimitExceeded();
      return page;
    };
    const first = await readPage(0);
    const extended = first.length === NATIVE_HISTORY_PAGE_LIMIT && !runtime.remote && runtime.storedSessionAccess === undefined;
    let messages = first;
    if (extended) {
      const deadline = AbortSignal.timeout(NATIVE_HISTORY_CONTINUATION_TIMEOUT_MS);
      const signal = context.signal === undefined ? deadline : AbortSignal.any([context.signal, deadline]);
      messages = await completeLocalNativeHistory(first, offset => readPage(offset, signal));
    }
    const confirmedInfo = await this.#sessionInfo(
      nativeSessionId,
      context.target,
      context.signal,
      targetRuntimeOf(runtime),
      runtime.storedSessionAccess
    );
    this.#assertCurrent(runtime, context, binding);
    if (confirmedInfo === undefined) throw continuityGap();
    if (runtime.storedSessionAccess === undefined) {
      assertSessionInfo(confirmedInfo, nativeSessionId, runtime.runtimeWorkspaceRoot, runtime.remote);
    } else {
      assertSessionInfoIdentity(confirmedInfo, nativeSessionId);
    }
    if (extended && (!Number.isFinite(info.lastModified) || info.lastModified !== confirmedInfo.lastModified)) {
      throw nativeHistoryReadFailed("The native Session history changed during synchronization.");
    }
    if (!extended && messages.length > MAX_NATIVE_HISTORY_MESSAGES) throw nativeHistoryLimitExceeded();
    try {
      return projectNativeHistory(messages, nativeSessionId, this.#projection, this.#supportsFreshContext(context.target));
    } catch (error) {
      if (error instanceof JokoError) throw error;
      if (error instanceof ProjectionLimitError) {
        throw claudeCodeError(
          "NATIVE_HISTORY_LIMIT_EXCEEDED",
          "The native Session history contains an entry that exceeds projection limits.",
          "session_history",
          {
            stateMayHaveChanged: false,
            recovery: "Start a new native Session before importing additional history."
          }
        );
      }
      throw invalidNativeHistory();
    }
  }

  async detachSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void> {
    await this.validateTarget(context.target);
    this.#assertBindingContext(binding, context);
    const recovery = this.#workingContextRecoveries.get(context.sessionId);
    const runtime = this.#sessions.get(context.sessionId) ?? recovery?.runtime;
    if (runtime === undefined) {
      if (this.hasConfirmedIdleSessionExit(context.sessionId, binding)) this.#idleSessionExits.delete(context.sessionId);
      return;
    }
    if (runtime.closed) this.#assertRetirementContext(runtime, context, binding);
    else this.#assertCurrent(runtime, context, binding);
    if (recovery !== undefined) {
      recovery.cancellation.abort();
      await recovery.startup?.catch(() => undefined);
      const attached = this.#sessions.get(context.sessionId);
      if (attached !== undefined && attached !== runtime) {
        if (attached.closed) this.#assertRetirementContext(attached, context, binding);
        else this.#assertCurrent(attached, context, binding);
        await this.#retireRuntime(attached);
      }
    }
    await this.#retireRuntime(runtime);
    if (recovery !== undefined && this.#workingContextRecoveries.get(context.sessionId) === recovery) {
      this.#workingContextRecoveries.delete(context.sessionId);
    }
  }

  override async closeSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void> {
    await this.detachSession(binding, context);
  }

  nativeUserEntryIdForOperation(operationId: string): string {
    return operationUuid(operationId);
  }

  override async deleteSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void> {
    assertStandardReviewContext(context, "delete native Session state");
    await this.validateTarget(context.target);
    this.#assertBindingContext(binding, context);
    if (context.binding?.opaqueRef !== binding.opaqueRef
      || context.binding.generation !== binding.generation
      || context.binding.nativeSessionId !== binding.nativeSessionId) throw continuityGap();
    const route = parseBindingRoute(binding);
    const nativeSessionId = route.nativeSessionId;
    const targetRuntime = await this.#targetRuntime(context.target, context.signal);
    const storedAccess = route.kind === "stored"
      ? await this.#claimStoredSession(route, context.target, targetRuntime)
      : undefined;
    const freshLookup = storedAccess === undefined && this.#supportsFreshContext(context.target)
      ? this.#freshContextLookup(binding, context, targetRuntime) : undefined;
    if (targetRuntime.runtime.ownsSessionFork(nativeSessionId)
      || [...this.#sessions.values()].some((runtime) => runtime.nativeSessionId === nativeSessionId && runtime.productSessionId !== context.sessionId)) {
      throw claudeCodeError("NATIVE_SESSION_DELETE_BUSY", "The native Session still has an active owner.", "session_delete", {
        retryable: true,
        recovery: "Wait for the owning operation to retire before deleting native state."
      });
    }
    const runtime = this.#sessions.get(context.sessionId) ?? this.#workingContextRecoveries.get(context.sessionId)?.runtime;
    if (runtime !== undefined && runtime.nativeSessionId === nativeSessionId) {
      await this.detachSession(binding, context);
    }
    if (context.signal.aborted) {
      throw claudeCodeError("NATIVE_SESSION_DELETE_CANCELLED", "The native Session delete was cancelled before dispatch.", "session_delete");
    }
    try {
      targetRuntime.assertCurrent();
      const info = storedAccess === undefined
        ? await targetRuntime.runtime.getSessionInfo(nativeSessionId, {
            dir: targetRuntime.workspaceRoot,
            signal: context.signal
          })
        : await targetRuntime.runtime.storedSessions!.getSessionInfo(nativeSessionId, {
            dir: targetRuntime.workspaceRoot,
            access: storedAccess,
            signal: context.signal
          });
      await this.validateTarget(context.target);
      targetRuntime.assertCurrent();
      context.signal.throwIfAborted();
      this.#assertBindingContext(binding, context);
      if (targetRuntime.runtime.ownsSessionFork(nativeSessionId)
        || [...this.#sessions.values()].some((active) => active.nativeSessionId === nativeSessionId)) {
        throw new Error("The native Session acquired another runtime owner.");
      }
      // The SDK may search related worktree stores for this UUID. Metadata is
      // the public authority for the exact workspace selected by this delete.
      if (info === undefined) {
        const owner = targetRuntime.runtime.freshContexts;
        if (owner === undefined || freshLookup === undefined) throw continuityGap();
        await targetRuntime.runtime.prepareFreshContextRecovery!();
        context.signal.throwIfAborted();
        const empty = await owner.getForBinding(freshLookup);
        if (empty?.dispatch !== "never_dispatched" || empty.lifecycle === "reserved") throw continuityGap();
        const messages = await targetRuntime.runtime.getSessionMessages(nativeSessionId, {
          dir: targetRuntime.workspaceRoot, limit: 1, offset: 0, includeSystemMessages: true, signal: context.signal
        });
        await this.validateTarget(context.target);
        this.#assertBindingContext(binding, context);
        context.signal.throwIfAborted();
        if (!Array.isArray(messages) || messages.length !== 0) throw continuityGap();
        await owner.deleteEmptyBinding(freshLookup, { retirementConfirmed: true });
        targetRuntime.assertCurrent();
        return;
      }
      if (storedAccess === undefined) {
        assertSessionInfo(info, nativeSessionId, targetRuntime.workspaceRoot, targetRuntime.remote);
        await targetRuntime.runtime.deleteSession(nativeSessionId, {
          dir: targetRuntime.workspaceRoot,
          signal: context.signal
        });
        if (freshLookup !== undefined
          && (await targetRuntime.runtime.freshContexts!.getForBinding(freshLookup))?.dispatch === "never_dispatched") {
          await targetRuntime.runtime.freshContexts!.deleteEmptyBinding(freshLookup, { retirementConfirmed: true });
        }
      } else {
        assertSessionInfoIdentity(info, nativeSessionId);
        await targetRuntime.runtime.storedSessions!.deleteSession(nativeSessionId, {
          dir: targetRuntime.workspaceRoot,
          access: storedAccess,
          signal: context.signal
        });
      }
      targetRuntime.assertCurrent();
    } catch {
      throw claudeCodeError("NATIVE_SESSION_DELETE_UNKNOWN", "The native Session delete outcome is unknown.", "session_delete", {
        retryable: true,
        stateMayHaveChanged: true,
        recovery: "Inspect native Session availability before retrying the delete."
      });
    }
  }

  supportsDetachedSessionDeletion(context: AdapterContext): boolean {
    return (context.runtimePolicy !== "review_read_only" || context.persistentReadOnly === "side_chat" || !!context.projectSnapshot)
      && context.target.backendId === this.id
      && context.backendInstanceGeneration === this.#instanceGeneration;
  }

  override getResources(context: AdapterContext): Promise<readonly RuntimeResource[]> {
    if (this.#resolveTextResources === undefined && this.#resolveNativeSkills === undefined) return this.unsupported("runtime.resources");
    const runtime = this.#requireRuntime(context);
    if (runtime.runtimePolicy === "review_read_only") return Promise.resolve([]);
    return Promise.resolve(loadedClaudeTextResources((runtime.textResources ?? [])
      .filter(resource => !runtime.nativeSkills?.indexedResourceIds.includes(resource.id))));
  }

  override async getCommands(context: AdapterContext): Promise<readonly RuntimeCommand[]> {
    const runtime = this.#requireRuntime(context), snapshot = runtime.nativeSkills;
    if (runtime.remote || runtime.runtimePolicy !== "standard") return [];
    this.#assertCurrent(runtime, context, runtime.binding);
    const commands: RuntimeCommand[] = hasNativeCompactCommand(runtime.initialization) ? [{
      name: "compact", description: "Compact the conversation context.", source: "backend", inputMode: "text", loaded: true
    }] : [];
    if (!snapshot || runtime.initialization?.plugins_applied !== true) return commands;
    await snapshot.assertFilesCurrent(context.signal);
    this.#assertCurrent(runtime, context, runtime.binding);
    const resources = await this.getResources(context);
    this.#assertCurrent(runtime, context, runtime.binding);
    snapshot.assertCurrent();
    const names = new Map<string, number>();
    for (const { seed, discovery } of snapshot.skills) {
      if (discovery) continue;
      const name = seed.resource.name.toLowerCase();
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    const loadedById = new Map(resources.map(resource => [resource.id, resource]));
    for (const { seed, discovery } of snapshot.skills) {
      const { id, name, revision, resourceVersion, trustedBuiltin } = seed.resource;
      const loaded = loadedById.get(id);
      if (discovery || loaded?.kind !== "skill" || loaded.revision !== revision) continue;
      const command = { name, source: "skill" as const, inputMode: "resource_mention" as const, loaded: true, resourceId: id };
      if (trustedBuiltin !== undefined) {
        const description = trustedBuiltin.id === "skill_creator" ? "Create or update a reusable local Agent Skill."
          : "Create or update a Joko plugin using the shipped authoring instructions.";
        commands.push({ ...command, description, builtinSkill: trustedBuiltin });
      } else if (!snapshot.restrictImplicit && context.target.trusted && loaded.resourceVersion === resourceVersion
        && snapshot.skillOverrides[name] !== "off" && names.get(name.toLowerCase()) === 1
        && name.length <= 256 && /^[^\s/\\\u0000-\u001f\u007f]+$/u.test(name) && !isProductSlashCommand(name)) {
        // The palette selects the approved Resource through the existing input path.
        commands.push({ ...command, description: "" });
      }
    }
    return commands;
  }

  override async compact(customInstructions: string | undefined, context: AdapterContext): Promise<"compacted" | "noop"> {
    const runtime = this.#requireIdleRuntime(context);
    this.#assertStandardRuntime(runtime, "compact the conversation");
    if (runtime.remote || !hasNativeCompactCommand(runtime.initialization)) {
      throw claudeCodeError("BACKEND_CAPABILITY_UNAVAILABLE", "Native compaction is unavailable on this Claude Session.", "compaction");
    }
    if (!runtime.systemInitializationConfirmed || runtime.freshSessionCanRestart) return "noop";
    const instructions = customInstructions?.trim();
    const operationId = context.operationId ?? randomUUID();
    const token = Symbol();
    const compaction: ExplicitClaudeCompaction = { completion: deferred(), context, consumed: false, initialized: false, boundaryObserved: false };
    const cancellation = new AbortController();
    const signal = AbortSignal.any([context.signal, runtime.abortController.signal, cancellation.signal]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      if (runtime.pendingControl !== token || runtime.explicitCompaction !== compaction) throw continuityGap();
    };
    runtime.pendingControl = token;
    runtime.explicitCompaction = compaction;
    void compaction.completion.promise.catch(() => undefined);
    let providerLease: ManagedProviderOperationLease | undefined;
    try {
      assertCurrent();
      await runtime.nativeSkills?.assertFilesCurrent(signal);
      const prepared = await prepareClaudePrompt({
        text: instructions ? `/compact ${instructions}` : "/compact", images: [], files: [], mentions: [], disposition: "prompt"
      }, context, this.#inputResolvers, signal);
      if (runtime.managedRoute !== undefined) {
        runtime.managedRoute.assertCurrent();
        const activation = runtime.managedRoute.activate({ operationId, signal, assertCurrent }).then((lease) => {
          try { assertCurrent(); return lease; }
          catch (error) { lease.release(); throw error; }
        });
        providerLease = await waitFor(activation, this.#admissionTimeoutMs, signal,
          () => dispatchError("The compaction Provider authority could not be prepared in time.", false));
      }
      const assertInputCurrent = () => {
        assertCurrent();
        prepared.assertCurrent();
        runtime.nativeSkills?.assertCurrent();
      };
      await waitFor(runtime.gate.offer({
        type: "user", message: { role: "user", content: prepared.content }, parent_tool_use_id: null,
        origin: { kind: "human" }, uuid: operationUuid(operationId)
      }, () => { compaction.consumed = true; }, signal, assertInputCurrent), this.#admissionTimeoutMs, signal,
      () => dispatchError("The native input stream did not consume the compaction command in time.", false));
      const outcome = await waitFor(compaction.completion.promise, MANUAL_COMPACTION_TIMEOUT_MS, signal,
        () => nativeCompactionOutcomeUnknown());
      assertCurrent();
      return outcome;
    } catch (error) {
      if (compaction.consumed && this.#isRuntimeCurrent(runtime)) await this.#retireRuntime(runtime);
      if (error instanceof JokoError) throw error;
      if (compaction.consumed) throw nativeCompactionOutcomeUnknown();
      throw dispatchError("The native compaction command was not dispatched.", false);
    } finally {
      cancellation.abort();
      providerLease?.release();
      if (runtime.pendingControl === token) runtime.pendingControl = undefined;
      if (runtime.explicitCompaction === compaction) runtime.explicitCompaction = undefined;
    }
  }

  override send(input: PromptInput, context: AdapterContext): Promise<void> {
    return this.#send(input, context);
  }

  sendWithDurableNativeDispatchFence(input: PromptInput, context: AdapterContext,
    persistFence: (preparation: DurableNativeDispatchPreparation) => Promise<void>): Promise<void> {
    return this.#send(input, context, persistFence);
  }

  async #send(input: PromptInput, context: AdapterContext,
    persistFence?: (preparation: DurableNativeDispatchPreparation) => Promise<void>): Promise<void> {
    validatePrompt(input);
    if (input.images.length) {
      const current = this.#sessions.get(context.sessionId);
      if (modelImageInputOverride(context, context.modelSelection?.providerId ?? current?.managedRoute?.providerId ?? PROVIDER_ID,
        context.modelSelection?.modelId ?? current?.modelId) === false) {
        throw claudeCodeError("MODEL_IMAGE_INPUT_DISABLED", "Image input is disabled for this model.", "dispatch", {
          recovery: "Select an image-capable model or change this model's image input setting."
        });
      }
    }
    if (input.disposition === "steer") return this.#steer(input, context, persistFence);
    if (this.#workingContextRecoveries.has(context.sessionId)) await this.refreshModelWorkingContext(context);
    let runtime = this.#requireIdleRuntime(context);
    if (runtime.pendingAdditionalDirectories !== undefined) {
      await this.setExtraDirectories(context.extraDirectories ?? runtime.pendingAdditionalDirectories, context);
      runtime = this.#requireIdleRuntime(context);
    }
    assertRemotePromptSupported(input, runtime);
    if (runtime.managedRoute !== undefined && (context.modelSelection?.providerId !== runtime.managedRoute.providerId
      || context.modelSelection.modelId !== runtime.managedRoute.model.modelId)) throw managedRouteUnavailable();
    const operationId = context.operationId;
    if (operationId === undefined || operationId.length === 0) {
      throw claudeCodeError("OPERATION_ID_REQUIRED", "A durable operation identity is required before native dispatch.", "dispatch", {
        recovery: "Persist the queue item and retry with its operation identity."
      });
    }
    if (input.images.length > 0 || input.files.length > 0 || input.mentions.length > 0) {
      this.#assertStandardRuntime(runtime, "Attachment input");
    }
    if (runtime.managedRoute !== undefined) {
      try { runtime.managedRoute.assertCurrent(); }
      catch {
        await this.#replaceModelRoute(runtime, runtime.managedRoute.providerId, runtime.managedRoute.model.modelId, context);
        runtime = this.#requireIdleRuntime(context);
      }
    }
    await this.refreshModelWorkingContext(context);
    runtime = this.#requireIdleRuntime(context);
    if (runtime.runtimePolicy === "standard" && runtime.mcpLease === undefined
      && this.#mcpBridge !== undefined) {
      runtime = await this.#bindProductMcp(runtime, context);
    }
    const preparation = new AbortController();
    const preparationSignal = AbortSignal.any([context.signal, preparation.signal]);
    runtime.inputPreparation = preparation;
    let prepared: PreparedClaudePrompt;
    let providerLease: ManagedProviderOperationLease | undefined;
    try {
      preparationSignal.throwIfAborted();
      await runtime.nativeSkills?.assertFilesCurrent(preparationSignal);
      prepared = await waitFor(
        prepareClaudePrompt(input, context, this.#inputResolvers, preparationSignal, runtime.textResources),
        this.#admissionTimeoutMs,
        preparationSignal,
        () => claudeCodeError("INPUT_PREPARATION_TIMEOUT", "Native input attachments could not be prepared in time.", "input", {
          retryable: true,
          recovery: "Restore the attachments and retry the prompt."
        })
      );
      preparationSignal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      if (runtime.managedRoute !== undefined) {
        runtime.managedRoute.assertCurrent();
        const activation = runtime.managedRoute.activate({
          operationId, signal: AbortSignal.any([context.signal, runtime.abortController.signal]),
          assertCurrent: () => {
            this.#assertCurrent(runtime, context, context.binding);
            if (runtime.inputPreparation === preparation && !preparationSignal.aborted) return;
            if (runtime.activeTurn?.operationId !== operationId || runtime.activeTurn.terminalClaimed
              || runtime.activeTurn.managedAuthorityRevoked) {
              throw new Error("The managed model operation is no longer active.");
            }
          }
        }).then((lease) => {
          if (preparationSignal.aborted || runtime.inputPreparation !== preparation || !this.#isRuntimeCurrent(runtime)) {
            lease.release();
            throw new Error("The managed model admission was cancelled.");
          }
          return lease;
        });
        providerLease = await waitFor(activation, this.#admissionTimeoutMs, preparationSignal,
          () => dispatchError("The managed model request authority could not be prepared in time.", false));
      }
      if (persistFence !== undefined) await this.#persistNativeDispatchFence(runtime, context, prepared, preparationSignal, persistFence, () => {
        preparationSignal.throwIfAborted();
        this.#assertCurrent(runtime, context, context.binding);
        prepared.assertCurrent();
        if (runtime.inputPreparation !== preparation || runtime.activeTurn !== undefined || runtime.compacting
          || runtime.pendingControl !== undefined || runtime.controlUncertain || runtime.nativeTasks.hasActiveTasks()) {
          throw dispatchError("The native input authority changed before durable dispatch.", false);
        }
      });
    } catch (error) {
      providerLease?.release();
      preparation.abort();
      throw error;
    } finally {
      if (runtime.inputPreparation === preparation) runtime.inputPreparation = undefined;
    }
    try { this.#requireIdleRuntime(context); prepared.assertCurrent(); }
    catch (error) { providerLease?.release(); preparation.abort(); throw error; }
    const turn: ActiveTurn = {
      selectedModelId: context.modelSelection?.modelId ?? runtime.modelId,
      ...(providerLease === undefined ? {} : { providerLease }),
      context,
      ...(context.capturePartnerLearningTurn === undefined ? {} : {
        partnerLearningTurn: context.capturePartnerLearningTurn({
          nativeOccurrence: `claude:${runtime.nativeSessionId}:${runtime.queryGeneration}:${operationUuid(operationId)}`,
          nativeTurnId: operationUuid(operationId)
        })
      }),
      sessionGeneration: context.generation,
      backendInstanceGeneration: this.#instanceGeneration,
      queryGeneration: runtime.queryGeneration,
      operationId,
      manualCompaction: !runtime.remote && runtime.runtimePolicy === "standard" && typeof prepared.content === "string"
        && /^\/compact(?:\s|$)/u.test(prepared.content),
      mcpCallCancellation: new AbortController(),
      mcpRootToolWaiters: new Map(),
      nativeMcpToolCalls: new Map(),
      subtaskRouteLeases: new Map(),
      subtaskRouteAdmissions: new Map(),
      subtaskRouteDecisions: new Map(),
      managedNotifications: new Map(),
      managedContinuationUuids: new Set(),
      managedNotificationCancellation: new AbortController(),
      userMessageUuid: operationUuid(operationId),
      admission: deferred<void>(),
      eventsReady: deferred<void>(),
      blocks: [],
      seenFrameUuids: new Set(),
      responseIdentities: new NativeResponseIdentities(),
      seenParentMessageIds: new Set(),
      seenToolStarts: new Set(),
      seenToolResults: new Set(),
      toolInputs: new LiveToolInputs(MAX_TURN_IDENTITIES),
      stream: new PartialMessageBuffer(operationUuid(operationId)),
      steers: new Map(),
      stopping: false,
      inputConsumed: false,
      nativeIdentityConfirmed: false,
      terminalClaimed: false,
      managedAuthorityRevoked: false,
      awaitingNativeContinuation: false,
      nativeContinuationSegment: false,
      managedNotificationDispatched: false,
      continuationTaskIds: new Set(),
      pendingContinuationTaskIds: new Set(),
      frameCount: 0,
      projectedCharacters: 0,
      childOutputObserved: false,
      parentAssistantMessages: 0,
      parentStreamMessages: 0,
      parentGenerationDurationMs: 0,
      parentGenerationReliable: true,
      parentStreamUsage: emptyUsage()
    };
    // An unread input can lose its resource authority before admission starts.
    // Runtime retirement must also settle the not-yet-awaited admission safely.
    void turn.admission.promise.catch(() => undefined);
    runtime.activeTurn = turn;
    const assertInputCurrent = (): void => {
      prepared.assertCurrent();
      runtime.nativeSkills?.assertCurrent();
      this.#assertCurrent(runtime, context, context.binding);
      if (!this.#isTurnCurrent(runtime, turn) || turn.stopping || turn.terminalClaimed) {
        throw dispatchError("The native input authority ended before consumption.", turn.inputConsumed);
      }
    };
    const markDispatched = (): void => {
      turn.inputConsumed = true;
      runtime.freshSessionCanRestart = false;
    };
    const beforeRemoteWrite = runtime.remote && runtime.sdkRuntime.fencesRemoteInputDispatch === true
      && input.mentions.some(mention => mention.kind === "resource") ? () => {
        try { assertInputCurrent(); }
        catch { throw dispatchError("The original resource authority retired during native dispatch.", turn.inputConsumed); }
        markDispatched();
      } : undefined;
    const nativeInput: ClaudeSdkUserMessage = {
      type: "user",
      message: { role: "user", content: prepared.content },
      parent_tool_use_id: null,
      origin: { kind: "human" },
      uuid: turn.userMessageUuid,
      ...(beforeRemoteWrite === undefined ? {} : { [claudeInputDispatchFence]: beforeRemoteWrite })
    };
    try {
      await waitFor(
        runtime.gate.offer(nativeInput, beforeRemoteWrite === undefined ? markDispatched : undefined, preparationSignal, () => {
          assertInputCurrent();
          if (runtime.freshContext !== undefined && !runtime.remote) {
            // Complete the synchronous durable fence before the SDK iterator
            // can receive this context's first prompt.
            try {
              const mark = runtime.sdkRuntime.freshContexts?.markDispatching;
              if (mark === undefined) throw new Error("The synchronous context fence is unavailable.");
              runtime.freshContext = mark.call(runtime.sdkRuntime.freshContexts, runtime.freshContext);
            }
            catch { throw dispatchError("The durable native input fence could not be recorded.", false); }
          }
        }),
        this.#admissionTimeoutMs,
        context.signal,
        () => dispatchError("The native input stream did not consume the prompt in time.", false)
      );
      await waitFor(
        turn.admission.promise,
        this.#admissionTimeoutMs,
        context.signal,
        () => dispatchError("Native dispatch admission could not be confirmed.", true)
      );
      setImmediate(() => turn.eventsReady.resolve(undefined));
    } catch (error) {
      turn.eventsReady.resolve(undefined);
      await this.#retireRuntime(runtime);
      if (error instanceof JokoError) throw error;
      throw dispatchError(
        turn.inputConsumed
          ? "Native dispatch admission could not be confirmed."
          : "The native prompt was not dispatched.",
        turn.inputConsumed
      );
    } finally {
      preparation.abort();
    }
  }

  async #persistNativeDispatchFence(runtime: NativeRuntime, context: AdapterContext, prepared: PreparedClaudePrompt,
    signal: AbortSignal, persistFence: (preparation: DurableNativeDispatchPreparation) => Promise<void>, assertReady: () => void): Promise<void> {
    assertReady();
    const nativeHistory = await this.getNativeHistoryProjection(context);
    assertReady();
    await waitFor(persistFence({ inputFingerprint: claudeNativeDispatchFingerprint(prepared.content), nativeHistory }),
      this.#admissionTimeoutMs, signal, () => dispatchError("The Source did not confirm durable native input admission in time.", false));
    assertReady();
    const confirmedHistory = await this.getNativeHistoryProjection(context);
    assertReady();
    if (!isDeepStrictEqual(nativeHistory, confirmedHistory) || !this.#isRuntimeCurrent(runtime)) {
      throw dispatchError("The native history changed while the Source was persisting input admission.", false);
    }
  }

  async #steer(input: PromptInput, context: AdapterContext,
    persistFence?: (preparation: DurableNativeDispatchPreparation) => Promise<void>): Promise<void> {
    const runtime = this.#requireRuntime(context);
    assertRemotePromptSupported(input, runtime);
    this.#assertStandardRuntime(runtime, "steer an active turn");
    if (!runtime.steerEnabled || !runtime.capabilities.has("interrupt_receipt_v1")) {
      throw claudeCodeError("BACKEND_CAPABILITY_UNAVAILABLE", "The native runtime cannot acknowledge same-turn input safely.", "dispatch");
    }
    const turn = runtime.activeTurn;
    if (turn === undefined || !turn.nativeIdentityConfirmed || turn.terminalClaimed || turn.stopping || turn.awaitingNativeContinuation
      || input.nativeSteerTarget && this.captureSteerTurnId(context.sessionId, input.nativeSteerTarget) !== input.nativeSteerTarget.nativeTurnId) throw steerNotActive();
    if (runtime.inputPreparation !== undefined || runtime.pendingControl !== undefined || runtime.controlUncertain) {
      throw claudeCodeError("SESSION_BUSY", "Another native input or control is still being admitted.", "dispatch");
    }
    if (context.operationId === undefined || context.operationId.length === 0) {
      throw claudeCodeError("OPERATION_ID_REQUIRED", "A durable operation identity is required before native dispatch.", "dispatch");
    }
    const uuid = operationUuid(context.operationId);
    if (uuid === turn.userMessageUuid || turn.steers.has(uuid)) {
      throw claudeCodeError("NATIVE_INPUT_ALREADY_DISPATCHED", "This operation already belongs to the active native turn.", "dispatch", {
        stateMayHaveChanged: true, recovery: "Inspect the existing operation instead of dispatching it again."
      });
    }
    if (turn.steers.size >= MAX_TURN_INPUTS - 1) {
      throw claudeCodeError("NATIVE_INPUT_LIMIT_EXCEEDED", "The active turn has reached its bounded input limit.", "dispatch");
    }
    const cancellation = new AbortController();
    const signal = AbortSignal.any([context.signal, turn.context.signal, runtime.abortController.signal, cancellation.signal]);
    const steer: SteerAdmission = {
      context, cancellation, admission: deferred<void>(), eventsReady: deferred<void>(),
      consumed: false, accepted: false, resultConfirmed: false, terminalClaimed: false
    };
    // Retirement can reject admission while attachment preparation is still pending.
    void steer.admission.promise.catch(() => undefined);
    turn.steers.set(uuid, steer);
    runtime.inputPreparation = cancellation;
    try {
      signal.throwIfAborted();
      await runtime.nativeSkills?.assertFilesCurrent(signal);
      const prepared = await waitFor(
        prepareClaudePrompt(input, context, this.#inputResolvers, signal, runtime.textResources), this.#admissionTimeoutMs, signal,
        () => claudeCodeError("INPUT_PREPARATION_TIMEOUT", "Same-turn input could not be prepared in time.", "input")
      );
      signal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      if (!this.#isTurnCurrent(runtime, turn) || turn.stopping || turn.terminalClaimed || turn.awaitingNativeContinuation) {
        throw steerNotActive();
      }
      if (persistFence !== undefined) await this.#persistNativeDispatchFence(runtime, context, prepared, signal, persistFence, () => {
        signal.throwIfAborted(); prepared.assertCurrent(); this.#assertCurrent(runtime, context, context.binding);
        if (runtime.inputPreparation !== cancellation || !this.#isTurnCurrent(runtime, turn)
          || turn.stopping || turn.terminalClaimed || turn.awaitingNativeContinuation) throw steerNotActive();
      });
      await waitFor(runtime.gate.offer({
        type: "user", message: { role: "user", content: prepared.content }, parent_tool_use_id: null, origin: { kind: "human" }, uuid
      }, () => { steer.consumed = true; }, signal, () => {
        prepared.assertCurrent();
        runtime.nativeSkills?.assertCurrent();
        this.#assertCurrent(runtime, context, context.binding);
        if (!this.#isTurnCurrent(runtime, turn) || turn.stopping || turn.terminalClaimed || turn.awaitingNativeContinuation) throw steerNotActive();
      }), this.#admissionTimeoutMs, signal,
      () => dispatchError("The native input stream did not consume the same-turn input in time.", false));
      await waitFor(steer.admission.promise, this.#admissionTimeoutMs, signal,
        () => dispatchError("Native same-turn input admission could not be confirmed.", true));
      setImmediate(() => steer.eventsReady.resolve(undefined));
    } catch (error) {
      if (steer.accepted) {
        // A matching native ACK wins a simultaneous caller cancellation.
        setImmediate(() => steer.eventsReady.resolve(undefined));
        return;
      }
      steer.eventsReady.resolve(undefined);
      cancellation.abort(error);
      if (!steer.consumed) {
        turn.steers.delete(uuid);
        if (error instanceof JokoError) throw error;
        throw claudeCodeError("INPUT_PREPARATION_ABORTED", "Same-turn input was cancelled before native dispatch.", "input");
      }
      const unknown = dispatchError("Native same-turn input admission could not be confirmed.", true);
      if (this.#isTurnCurrent(runtime, turn) && !turn.terminalClaimed) await this.#handleStreamFailure(runtime, unknown);
      throw unknown;
    } finally {
      if (runtime.inputPreparation === cancellation) runtime.inputPreparation = undefined;
      cancellation.abort();
    }
  }

  override async abort(context: AdapterContext): Promise<void> {
    const runtime = this.#requireRuntime(context);
    context.assertRunControlCurrent?.();
    if (runtime.inputPreparation !== undefined) {
      runtime.inputPreparation.abort(claudeCodeError(
        "INPUT_PREPARATION_ABORTED",
        "Input preparation was stopped before native dispatch.",
        "input",
        { recovery: "Send a new prompt when ready to continue." }
      ));
      if (runtime.activeTurn === undefined) return;
    }
    const turn = runtime.activeTurn;
    if (turn === undefined) return;
    turn.stopping = true;
    this.#clearNativeContinuationTimer(turn);
    turn.mcpCallCancellation.abort();
    const interruptConfirmation = turn.interruptConfirmation ??= deferred<void>();
    void interruptConfirmation.promise.catch(() => undefined);
    const unconfirmed = async () => {
      if (!context.gracefulStop) return this.#retireAfterUncertainStop(runtime);
      // The soft request did not establish a terminal result. Leave the
      // original stream in charge of settling its own foreground turn.
      if (turn.interruptConfirmation === interruptConfirmation) delete turn.interruptConfirmation;
      interruptConfirmation.resolve(undefined);
    };
    let wakeTaskIds: readonly string[] = [];
    let nativeWakeTaskIds: readonly string[] = [];
    let wakeStopResults = Promise.resolve<PromiseSettledResult<void>[]>([]);
    if (runtime.nativeTaskProjectionEnabled) {
      wakeTaskIds = runtime.nativeTasks.activeWakeTaskIds();
      nativeWakeTaskIds = wakeTaskIds.filter((taskId) => !runtime.managedChildren.has(taskId));
      wakeStopResults = Promise.allSettled(
        nativeWakeTaskIds.map((taskId) => waitFor(
          this.#stopOwnedNativeTask(runtime, taskId),
          this.#interruptTimeoutMs,
          context.signal,
          turnAbortUnknown("A native wake-task stop did not complete within its bounded deadline.")
        ))
      );
    }
    const managedChildren = this.#revokeManagedTurnAuthority(runtime, turn, true);
    const managedStopResults = Promise.allSettled(managedChildren.map((child) => waitFor(
      this.#stopOwnedNativeTask(runtime, child.rawTaskId),
      this.#interruptTimeoutMs,
      context.signal,
      turnAbortUnknown("A delegated Query stop did not complete within its bounded deadline.")
    )));
    let receipt: { readonly still_queued?: readonly string[] } | undefined;
    try {
      receipt = await waitFor(
        runtime.query.interrupt(),
        this.#interruptTimeoutMs,
        context.signal,
        turnAbortUnknown("The native interrupt did not complete within its bounded deadline.")
      );
    } catch (error) {
      await unconfirmed();
      if (error instanceof JokoError && error.publicError.code === "TURN_ABORT_UNKNOWN") throw error;
      throw turnAbortUnknown("The native interrupt outcome is unknown.")();
    }
    if (!this.#matchesContext(runtime, context)) {
      await unconfirmed();
      throw turnAbortUnknown("The native runtime changed before interrupt confirmation.")();
    }
    if (receipt === undefined || !Array.isArray(receipt.still_queued)
      || receipt.still_queued.length > 0) {
      await unconfirmed();
      throw turnAbortUnknown(
        receipt === undefined
          ? "The native interrupt did not return an authoritative receipt."
          : "The native interrupt left queued work whose cancellation cannot be proven."
      )();
    }
    const [stopResults, childStopResults] = await Promise.all([wakeStopResults, managedStopResults]);
    if (stopResults.some((result) => result.status === "rejected")
      || childStopResults.some((result) => result.status === "rejected")) {
      await unconfirmed();
      throw turnAbortUnknown("One or more native delegated tasks could not be stopped authoritatively.")();
    }
    const cleanup = this.#closeManagedTurnChildren(runtime, turn, managedChildren);
    if (cleanup !== undefined) await cleanup;
    for (const taskId of nativeWakeTaskIds) {
      await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.confirmStopped(taskId));
    }
    interruptConfirmation.resolve(undefined);
    if (turn.awaitingNativeContinuation) {
      await this.#settleNativeContinuation(runtime, turn, "aborted");
    }
  }

  async #retireAfterUncertainStop(runtime: NativeRuntime): Promise<void> {
    if (runtime.activeTurn !== undefined && [...runtime.activeTurn.steers.values()].some((steer) => steer.accepted)) {
      await this.#handleStreamFailure(runtime, turnAbortUnknown("The native stop outcome is unknown.")());
    } else {
      await this.#retireRuntime(runtime);
    }
  }

  override async clone(context: AdapterContext, derivation: NativeSessionDerivation): Promise<NativeSessionBinding> {
    return (await this.#deriveSession(context, derivation)).binding;
  }

  override async fork(entryId: string, context: AdapterContext, derivation: NativeSessionDerivation): Promise<NativeSessionForkResult> {
    if (!uuidPattern().test(entryId)) throw invalidForkBoundary();
    return { binding: (await this.#deriveSession(context, derivation, entryId)).binding };
  }

  ownsNativeSessionDerivationLifecycle(lifecycle: NativeSessionDerivationLifecycle): boolean {
    if (lifecycle.kind === "navigate" && lifecycle.navigationTarget?.kind === "session_start") {
      return this.#matchesFreshContextLifecycleAuthority(lifecycle);
    }
    const remote = lifecycle.sourceTarget.remoteWorkspace !== undefined;
    if (remote !== (lifecycle.target.remoteWorkspace !== undefined)
      || (remote ? this.#remoteRuntimes === undefined : this.#runtime.storedSessions === undefined)) return false;
    if (lifecycle.sourceTarget.id !== lifecycle.target.id
      || lifecycle.sourceTarget.backendId !== lifecycle.target.backendId
      || lifecycle.sourceTarget.managed !== lifecycle.target.managed
      || lifecycle.sourceTarget.trusted !== lifecycle.target.trusted
      || !sameClaudeRemoteExecutionBinding(
        lifecycle.sourceTarget.remoteWorkspace,
        lifecycle.target.remoteWorkspace
      )) return false;
    const source = parseBindingRoute(lifecycle.sourceBinding);
    if (source.kind === "stored") {
      return source.workspaceAuthority === claudeWorkspaceAuthority(lifecycle.sourceTarget);
    }
    return !sameEffectiveTargetWorkspace(lifecycle.sourceTarget, lifecycle.target);
  }

  async adoptNativeSessionDerivation(
    lifecycle: NativeSessionDerivationLifecycle & { readonly binding: NativeSessionBinding },
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted();
    const fresh = await this.#freshLifecycleRecord(lifecycle, signal);
    if (fresh?.record !== undefined) {
      const owner = fresh.scoped.runtime.freshContexts!;
      const identity = this.#freshLifecycleIdentity(lifecycle, fresh.record, fresh.scoped);
      const source = this.#sessions.get(lifecycle.sourceSessionId);
      if (source?.binding.opaqueRef === lifecycle.sourceBinding.opaqueRef && !source.retirementConfirmed) {
        throw freshContextUnknown("The source Query has not confirmed retirement.");
      }
      await fresh.scoped.runtime.prepareFreshContextRecovery!();
      signal.throwIfAborted();
      await this.validateTarget(lifecycle.target);
      await owner.recover(identity, { retirementConfirmed: true });
      await owner.adopt(identity, { retirementConfirmed: true });
      fresh.scoped.assertCurrent();
      return;
    }
    if (!this.ownsNativeSessionDerivationLifecycle(lifecycle)) {
      throw claudeCodeError(
        "NATIVE_SESSION_ADOPTION_UNKNOWN",
        "The durable native Session adoption authority is unavailable.",
        "session_adoption",
        { stateMayHaveChanged: true, recovery: "Keep the Product Session and reconcile its exact Store operation." }
      );
    }
    const scoped = await this.#targetRuntime(lifecycle.target, signal);
    const storedSessions = scoped.runtime.storedSessions;
    if (storedSessions === undefined) throw continuityGap();
    const parsed = parseBindingRoute(lifecycle.binding);
    const targetWorkspaceAuthority = claudeWorkspaceAuthority(lifecycle.target);
    if (parsed.kind !== "stored" || parsed.workspaceAuthority !== targetWorkspaceAuthority) throw continuityGap();
    try {
      const access = await storedSessions.recoverOperation({
        operationId: operationUuid(lifecycle.operationId),
        targetWorkspaceAuthority,
        expectedChildSessionId: parsed.nativeSessionId
      });
      const snapshot = await storedSessions.readOperation(access);
      let sessionAccess: ClaudeSessionStoreSessionAccess;
      if (snapshot.state === "cleaned") {
        if (!snapshot.childReservationConfirmed || snapshot.childSessionId !== parsed.nativeSessionId) {
          throw new Error("Stored derivation was cleaned before adoption.");
        }
        sessionAccess = await storedSessions.claim({
          workspaceAuthority: targetWorkspaceAuthority,
          sessionId: parsed.nativeSessionId
        });
      } else {
        sessionAccess = await storedSessions.adopt(access, parsed.nativeSessionId);
        await storedSessions.cleanupOperation(access, { expectedChildSessionId: parsed.nativeSessionId });
      }
      if (sessionAccess.workspaceAuthority !== targetWorkspaceAuthority
        || sessionAccess.sessionId !== parsed.nativeSessionId) throw new Error("Stored adoption returned different authority.");
      scoped.assertCurrent();
      signal.throwIfAborted();
    } catch {
      throw claudeCodeError(
        "NATIVE_SESSION_ADOPTION_UNKNOWN",
        "The durable native Session adoption outcome is unknown.",
        "session_adoption",
        {
          retryable: true,
          stateMayHaveChanged: true,
          recovery: "Keep the Product Session and reconcile its exact Store operation before retrying."
        }
      );
    }
  }

  async cleanupNativeSessionDerivation(
    lifecycle: NativeSessionDerivationLifecycle,
    signal: AbortSignal,
    claim?: { readonly token: string }
  ): Promise<void> {
    signal.throwIfAborted();
    const fresh = await this.#freshLifecycleRecord(lifecycle, signal);
    if (fresh?.record !== undefined) {
      const identity = this.#freshLifecycleIdentity(lifecycle, fresh.record, fresh.scoped);
      // This Owner never starts a reserved Query. Cleanup has no native side
      // effect and must preserve the source Query, including a failed close.
      await fresh.scoped.runtime.freshContexts!.cleanup(identity, { retirementConfirmed: true });
      fresh.scoped.assertCurrent();
      return;
    }
    if (lifecycle.binding === undefined && this.#matchesFreshContextLifecycleAuthority(lifecycle)
      && (lifecycle.navigationTarget?.kind === "session_start" || parseBindingRoute(lifecycle.sourceBinding).kind === "filesystem")
      && fresh !== undefined && fresh.record === undefined) {
      // The exact namespace is healthy and contains no reservation. The Host
      // prepared its receipt before our first read; there is no child effect
      // to retire or delete, including when source validation failed.
      parseBindingRoute(lifecycle.sourceBinding);
      return;
    }
    let storedSessions: Pick<ClaudeSdkStoredSessionRuntime, "recoverOperation" | "cleanupOperation"> | undefined;
    let assertCurrent: () => void = () => undefined;
    try {
      if (claim !== undefined && lifecycle.target.remoteWorkspace?.kind === "ssh"
        && this.#remoteRuntimes?.resolveDerivationCleanup !== undefined) {
        const scoped = await this.#remoteRuntimes.resolveDerivationCleanup(lifecycle.target, {
          operationId: lifecycle.operationId, sessionId: lifecycle.sessionId, token: claim.token
        }, signal);
        storedSessions = scoped.storedSessions;
        assertCurrent = scoped.assertCurrent;
      } else {
        const scoped = await this.#targetRuntime(lifecycle.target, signal);
        storedSessions = scoped.runtime.storedSessions;
        assertCurrent = scoped.assertCurrent;
      }
    } catch {
      throw claudeCodeError(
        "NATIVE_SESSION_DERIVATION_CLEANUP_UNKNOWN",
        "The durable native Session cleanup authority is unavailable.",
        "session_cleanup",
        { stateMayHaveChanged: true, recovery: "Restore the exact Store owner before reconciling cleanup." }
      );
    }
    if (storedSessions === undefined) {
      throw claudeCodeError(
        "NATIVE_SESSION_DERIVATION_CLEANUP_UNKNOWN",
        "The durable native Session cleanup authority is unavailable.",
        "session_cleanup",
        { stateMayHaveChanged: true, recovery: "Restore the exact Store owner before reconciling cleanup." }
      );
    }
    const targetWorkspaceAuthority = claudeWorkspaceAuthority(lifecycle.target);
    const parsed = lifecycle.binding === undefined ? undefined : parseBindingRoute(lifecycle.binding);
    if (parsed !== undefined && (parsed.kind !== "stored" || parsed.workspaceAuthority !== targetWorkspaceAuthority)) {
      throw continuityGap();
    }
    let access: ClaudeSessionStoreOperationAccess;
    try {
      access = await storedSessions.recoverOperation({
        operationId: operationUuid(lifecycle.operationId),
        targetWorkspaceAuthority,
        ...(parsed === undefined ? {} : { expectedChildSessionId: parsed.nativeSessionId })
      });
    } catch (error) {
      // The Host omits the binding only for a prepared receipt that never
      // recorded a child. Once a binding exists, a missing operation can also
      // mean the durable operation catalog was lost, so cleanup must remain
      // unknown and retain the Product receipt and workspace authority.
      if (parsed === undefined && error instanceof ClaudeSessionStoreError && error.code === "NOT_FOUND") return;
      throw claudeCodeError(
        "NATIVE_SESSION_DERIVATION_CLEANUP_UNKNOWN",
        "The durable native Session cleanup outcome is unknown.",
        "session_cleanup",
        { stateMayHaveChanged: true, recovery: "Inspect the exact Store operation before retrying cleanup." }
      );
    }
    try {
      const snapshot: ClaudeSessionStoreOperationSnapshot = await storedSessions.cleanupOperation(access, {
        ...(parsed === undefined ? {} : { expectedChildSessionId: parsed.nativeSessionId })
      });
      if (snapshot.state !== "cleaned") throw new Error("Stored derivation cleanup did not settle.");
      assertCurrent();
      signal.throwIfAborted();
    } catch {
      throw claudeCodeError(
        "NATIVE_SESSION_DERIVATION_CLEANUP_UNKNOWN",
        "The durable native Session cleanup outcome is unknown.",
        "session_cleanup",
        { stateMayHaveChanged: true, recovery: "Inspect the exact Store operation before retrying cleanup." }
      );
    }
  }

  override async navigateTree(target: NativeNavigationTarget, summarize: boolean, context: AdapterContext,
    customInstructions: string | undefined, navigation: NativeSessionNavigation): Promise<NativeSessionNavigationResult> {
    if (summarize || customInstructions !== undefined) return this.unsupported("session.tree.summary");
    if (target.kind === "session_start") return this.#navigateToStart(context, navigation);
    if (!uuidPattern().test(target.entryId)) throw invalidRewindBoundary();
    const result = await this.#deriveSession(context, navigation, target.entryId, true);
    if (result.nativeHistory === undefined) throw new Error("Native navigation lacks its confirmed history.");
    return { kind: "replacement", binding: result.binding, nativeHistory: result.nativeHistory };
  }

  async prepareRestartContext(context: AdapterContext): Promise<NativeSessionBinding> {
    this.#assertUsable(); this.#assertBackendInstance(context);
    assertStandardReviewContext(context, "prepare a restarted native context");
    if (context.binding === undefined || context.operationId === undefined || !this.#supportsFreshContext(context.target)) throw continuityGap();
    this.#assertBindingContext(context.binding, context);
    const source = this.#sessions.get(context.sessionId);
    if (source !== undefined && !source.retirementConfirmed) throw freshContextUnknown("The source Query has not confirmed retirement.");
    await this.validateTarget(context.target);
    const scoped = await this.#targetRuntime(context.target, context.signal);
    await scoped.runtime.prepareFreshContextRecovery!();
    context.signal.throwIfAborted(); scoped.assertCurrent();
    const owner = scoped.runtime.freshContexts!;
    const prior = await owner.getForOperation(context.operationId);
    const binding = prior?.binding ?? bindingFor(randomUUID(), context.generation + 1);
    const identity: ClaudeFreshContextIdentity = { operationId: context.operationId,
      sourceSessionId: context.sessionId, sourceBinding: context.binding,
      ...this.#freshContextLookup(binding, context, scoped) };
    await owner.reserve(identity);
    context.signal.throwIfAborted(); scoped.assertCurrent();
    await owner.recover(identity, { retirementConfirmed: true });
    await owner.adopt(identity, { retirementConfirmed: true });
    context.signal.throwIfAborted(); scoped.assertCurrent();
    return binding;
  }

  async #navigateToStart(context: AdapterContext, navigation: NativeSessionNavigation): Promise<NativeSessionNavigationResult> {
    this.#assertUsable();
    const runtime = this.#requireIdleRuntime(context);
    this.#assertStandardRuntime(runtime, "navigate to the native Session start");
    if (!this.#supportsFreshContext(context.target) || runtime.sdkRuntime.freshContexts === undefined
      || runtime.sdkRuntime.prepareFreshContextRecovery === undefined) return this.unsupported("session.rewind_to_start");
    if (context.operationId === undefined || context.binding === undefined) throw continuityGap();
    if (runtime.nativeTasks.hasActiveTasks() || [...runtime.managedChildren.values()].some((child) => !child.terminal)) {
      throw claudeCodeError("SESSION_BUSY", "Native history still has an active writer.", "session_navigation");
    }
    const token = Symbol();
    runtime.pendingControl = token;
    const signal = AbortSignal.any([context.signal, runtime.abortController.signal]);
    let registered = false;
    try {
      await this.validateTarget(context.target);
      this.#assertCurrent(runtime, context, context.binding);
      const info = await this.#sessionInfo(runtime.nativeSessionId, runtime.target, signal, targetRuntimeOf(runtime), runtime.storedSessionAccess);
      const history = await this.#readForkHistory(runtime, runtime.nativeSessionId, signal);
      if (info === undefined) {
        if ((!runtime.freshSessionCanRestart && !await this.#isProvenEmptyContext(runtime, context)) || history.messages.length !== 0) throw continuityGap();
      } else if (runtime.storedSessionAccess === undefined) {
        assertSessionInfo(info, runtime.nativeSessionId, runtime.runtimeWorkspaceRoot, runtime.remote);
      } else {
        assertSessionInfoIdentity(info, runtime.nativeSessionId);
      }
      const confirmed = await this.#readForkHistory(runtime, runtime.nativeSessionId, signal);
      if (!isDeepStrictEqual(history.messages, confirmed.messages)) throw invalidRewindBoundary();
      if (info !== undefined) await this.#assertForkSourceUnchanged(runtime, context, info, signal);
      else if (await this.#sessionInfo(runtime.nativeSessionId, runtime.target, signal, targetRuntimeOf(runtime), runtime.storedSessionAccess) !== undefined) throw invalidRewindBoundary();
      signal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      if (runtime.nativeTasks.hasActiveTasks() || runtime.sdkRuntime.ownsSessionFork(runtime.nativeSessionId)
        || [...runtime.managedChildren.values()].some((child) => !child.terminal)) {
        throw claudeCodeError("SESSION_BUSY", "Native history still has an active writer.", "session_navigation");
      }
      const binding = bindingFor(randomUUID(), context.generation + 1);
      await runtime.sdkRuntime.freshContexts!.reserve({
        operationId: context.operationId,
        sourceSessionId: context.sessionId,
        sourceBinding: runtime.binding,
        ...this.#freshContextLookup(binding, context, targetRuntimeOf(runtime))
      });
      {
        // The awaitable reservation can cross a transport boundary. The
        // public source snapshot must still be exact before the Host receipt.
        const afterReservation = await this.#readForkHistory(runtime, runtime.nativeSessionId, signal);
        if (!isDeepStrictEqual(history.messages, afterReservation.messages)) throw invalidRewindBoundary();
        if (info !== undefined) await this.#assertForkSourceUnchanged(runtime, context, info, signal);
        else if (await this.#sessionInfo(runtime.nativeSessionId, runtime.target, signal, targetRuntimeOf(runtime), runtime.storedSessionAccess) !== undefined) throw invalidRewindBoundary();
      }
      signal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      navigation.recordBinding(binding);
      registered = true;
      return { kind: "replacement", binding, nativeHistory: projectNativeHistory([], binding.nativeSessionId!, this.#projection) };
    } catch (error) {
      if (!registered && error instanceof JokoError) throw error;
      throw freshContextUnknown("The empty native context did not reach a confirmed reservation.");
    } finally {
      if (runtime.pendingControl === token) runtime.pendingControl = undefined;
    }
  }

  #supportsFreshContext(target: TargetDescriptor): boolean {
    return target.backendId === this.id && (target.remoteWorkspace === undefined
      ? this.#runtime.freshContexts !== undefined && this.#runtime.prepareFreshContextRecovery !== undefined
      : this.#remoteRuntimes?.supportsFreshContexts === true);
  }

  #freshContextLookup(binding: NativeSessionBinding, context: Pick<AdapterContext, "sessionId" | "target">, scoped?: ClaudeTargetRuntime): ClaudeFreshContextBindingLookup {
    if (context.target.remoteWorkspace !== undefined) {
      if (scoped?.remote !== true) throw continuityGap();
      return { sessionId: context.sessionId, binding, targetId: context.target.id,
        workspaceAuthority: claudeWorkspaceAuthority(context.target), workspaceRoot: scoped.workspaceRoot };
    }
    const workspaceAuthority = `workspace-${createHash("sha256")
      .update(claudeWorkspaceAuthority(context.target)).update("\0")
      .update(String(context.target.managed)).update("\0").update(String(context.target.trusted)).update("\0")
      .update(canonicalPathKey(this.#nativeMemoryConfigDirectory)).digest("hex")}`;
    return { sessionId: context.sessionId, binding, targetId: context.target.id, workspaceAuthority, workspaceRoot: context.target.workspaceRoot };
  }

  async #freshLifecycleRecord(lifecycle: NativeSessionDerivationLifecycle, signal: AbortSignal): Promise<{
    readonly scoped: ClaudeTargetRuntime; readonly record?: ClaudeFreshContextSnapshot
  } | undefined> {
    if (!this.#matchesFreshContextLifecycleAuthority(lifecycle)) return undefined;
    const scoped = await this.#targetRuntime(lifecycle.target, signal);
    if (scoped.runtime.freshContexts === undefined || scoped.runtime.prepareFreshContextRecovery === undefined) throw continuityGap();
    const record = await scoped.runtime.freshContexts.getForOperation(lifecycle.operationId);
    scoped.assertCurrent();
    signal.throwIfAborted();
    return { scoped, ...(record === undefined ? {} : { record }) };
  }

  #matchesFreshContextLifecycleAuthority(lifecycle: NativeSessionDerivationLifecycle): boolean {
    return lifecycle.kind === "navigate" && this.#supportsFreshContext(lifecycle.target)
      && lifecycle.sourceSessionId === lifecycle.sessionId
      && sameClaudeRemoteExecutionBinding(lifecycle.sourceTarget.remoteWorkspace, lifecycle.target.remoteWorkspace)
      && lifecycle.sourceTarget.id === lifecycle.target.id
      && lifecycle.sourceTarget.backendId === lifecycle.target.backendId
      && lifecycle.sourceTarget.managed === lifecycle.target.managed
      && lifecycle.sourceTarget.trusted === lifecycle.target.trusted
      && sameEffectiveTargetWorkspace(lifecycle.sourceTarget, lifecycle.target);
  }

  #freshLifecycleIdentity(lifecycle: NativeSessionDerivationLifecycle, record: ClaudeFreshContextSnapshot, scoped: ClaudeTargetRuntime): ClaudeFreshContextIdentity {
    if (!this.#matchesFreshContextLifecycleAuthority(lifecycle)) throw continuityGap();
    return {
      operationId: lifecycle.operationId, sourceSessionId: lifecycle.sourceSessionId,
      sourceBinding: lifecycle.sourceBinding,
      ...this.#freshContextLookup(lifecycle.binding ?? record.binding, { sessionId: lifecycle.sessionId, target: lifecycle.target }, scoped)
    };
  }

  async #isProvenEmptyContext(runtime: NativeRuntime, context: AdapterContext): Promise<boolean> {
    if (runtime.freshContext === undefined || !this.#supportsFreshContext(context.target)) return false;
    const snapshot = await runtime.sdkRuntime.freshContexts!.getForBinding(this.#freshContextLookup(runtime.binding, context, targetRuntimeOf(runtime)));
    this.#assertCurrent(runtime, context, context.binding);
    return snapshot?.lifecycle === "adopted" && snapshot.dispatch === "never_dispatched"
      && snapshot.sourceRetired && snapshot.backendGeneration === this.#instanceGeneration;
  }

  async #hasEmptyHistoryProof(runtime: NativeRuntime, context: AdapterContext): Promise<boolean> {
    // A newly initialized Query owns a freshly generated native UUID. Until its
    // iterator consumes input it can prove an empty journal without inventing a
    // persisted Session. Resumed Sessions must use the existing native proof.
    return (runtime.freshSessionCanRestart && runtime.activeTurn === undefined && !runtime.nativeTasks.hasActiveTasks()
      && !runtime.sdkRuntime.ownsSessionFork(runtime.nativeSessionId)) || await this.#isProvenEmptyContext(runtime, context);
  }

  async #deriveSession(context: AdapterContext, derivation: NativeSessionDerivation | NativeSessionNavigation, entryId?: string, replacement = false): Promise<{
    readonly binding: NativeSessionBinding; readonly nativeHistory?: NativeHistoryProjection;
  }> {
    this.#assertUsable();
    const completedSnapshot = "completedSnapshot" in derivation && derivation.completedSnapshot;
    if (completedSnapshot && (replacement || completedSnapshot.kind !== "completed_assistant" || completedSnapshot.nativeBoundaryId !== entryId)) throw invalidForkBoundary();
    const runtime = completedSnapshot ? this.#requireRuntime(context) : this.#requireIdleRuntime(context);
    const phase = replacement ? "session_navigation" : entryId === undefined ? "session_clone" : "session_fork";
    const derivedTarget = "target" in derivation ? derivation.target : context.target;
    const sourceRoute = parseBindingRoute(runtime.binding);
    const storedSessions = runtime.sdkRuntime.storedSessions;
    const useStoredDerivation = storedSessions !== undefined
      && (sourceRoute.kind === "stored"
        || !sameEffectiveTargetWorkspace(context.target, derivedTarget));
    const derivationStore = useStoredDerivation ? storedSessions! : undefined;
    let targetStore = derivationStore;
    let derivedScoped = targetRuntimeOf(runtime);
    if (sourceRoute.kind === "stored"
      && sourceRoute.workspaceAuthority !== claudeWorkspaceAuthority(context.target)) throw continuityGap();
    if ("target" in derivation) {
      assertClaudeDerivationTarget(
        context.target,
        derivedTarget,
        runtime.sdkRuntime.supportsWorkspaceDerivation === true
      );
    }
    this.#assertStandardRuntime(runtime, "derive native history");
    if (context.signal.aborted) throw claudeCodeError(entryId === undefined ? "NATIVE_SESSION_CLONE_CANCELLED" : "NATIVE_SESSION_FORK_CANCELLED", "The native Session copy was cancelled.", phase);
    if ((!completedSnapshot && runtime.nativeTasks.hasActiveTasks()) || runtime.sdkRuntime.ownsSessionFork(runtime.nativeSessionId)) {
      throw claudeCodeError("SESSION_BUSY", "Native history still has an active writer.", phase, {
        recovery: "Wait for native work to finish before copying this Session."
      });
    }
    const token = Symbol();
    if (!completedSnapshot) runtime.pendingControl = token;
    const signal = AbortSignal.any([context.signal, runtime.abortController.signal]);
    let dispatched = false;
    let registered: NativeSessionBinding | undefined;
    let nativeHistory: NativeHistoryProjection | undefined;
    try {
      if ("target" in derivation) await this.validateTarget(derivedTarget);
      if (useStoredDerivation) {
        derivedScoped = await this.#targetRuntime(derivedTarget, signal);
        targetStore = derivedScoped.runtime.storedSessions;
        if (targetStore === undefined) throw new Error("Stored derivation target lacks Store authority.");
        derivedScoped.assertCurrent();
      }
      await this.validateTarget(runtime.target);
      signal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      const info = await waitFor(this.#sessionInfo(
        runtime.nativeSessionId,
        runtime.target,
        signal,
        undefined,
        runtime.storedSessionAccess
      ), this.#initializationTimeoutMs, signal,
        () => new SessionSdkFailure("TIMEOUT", false));
      signal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      if (info === undefined) throw continuityGap();
      if (runtime.storedSessionAccess === undefined) {
        assertSessionInfo(info, runtime.nativeSessionId, runtime.runtimeWorkspaceRoot, runtime.remote);
      } else {
        assertSessionInfoIdentity(info, runtime.nativeSessionId);
      }
      let sourceHistory: readonly ValidatedHistoryMessage[] | undefined;
      let boundaryId: string | undefined;
      let prefix: readonly ValidatedHistoryMessage[] | undefined;
      if (entryId !== undefined) {
        const history = await this.#readForkHistory(runtime, runtime.nativeSessionId, signal);
        sourceHistory = history.entries;
        const selectedIndex = sourceHistory.findIndex((entry) => entry.uuid === entryId.toLowerCase());
        const selected = sourceHistory[selectedIndex];
        if (selected === undefined || selected.child || selected.type === "system") throw invalidForkBoundary();
        if (completedSnapshot && selected.type !== "assistant") throw invalidForkBoundary();
        if (replacement && rewindBeforeEntry(sourceHistory, selectedIndex + 1) !== selected.uuid) throw invalidRewindBoundary();
        // The product stores normalized UUID identity; dispatch the exact spelling
        // returned by the SDK, whose public boundary lookup is case-sensitive.
        boundaryId = history.messages[selectedIndex]!.uuid;
        prefix = sourceHistory.slice(0, selectedIndex + 1).filter((entry) => !entry.child && entry.type !== "system");
        if (completedSnapshot) await this.#assertCompletedSnapshotPrefix(runtime, context, prefix, signal);
        else await this.#assertForkSourceUnchanged(runtime, context, info, signal);
      }
      signal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      if (!completedSnapshot && runtime.nativeTasks.hasActiveTasks()) throw claudeCodeError("SESSION_BUSY", "Native history still has an active writer.", phase);
      const recordSessionId = (sessionId: string): void => {
        if (!uuidPattern().test(sessionId)) throw new Error("Native Session copy returned an invalid identity.");
        const normalized = sessionId.toLowerCase();
        const binding = useStoredDerivation
          ? storedBindingFor(normalized, claudeWorkspaceAuthority(derivedTarget), context.generation + (replacement ? 1 : 0))
          : bindingFor(normalized, context.generation + (replacement ? 1 : 0));
        if (normalized === runtime.nativeSessionId.toLowerCase()
          || [...this.#sessions.values()].some((session) => session.nativeSessionId.toLowerCase() === normalized)) {
          throw new Error("Native Session copy returned an owned identity.");
        }
        derivation.recordBinding(binding);
        registered = binding;
      };
      let operationAccess: ClaudeSessionStoreOperationAccess | undefined;
      if (useStoredDerivation) {
        const operationId = context.operationId;
        if (operationId === undefined) throw new Error("Stored native derivation requires its durable operation identity.");
        const sourceWorkspaceAuthority = sourceRoute.kind === "stored"
          ? sourceRoute.workspaceAuthority
          : claudeWorkspaceAuthority(context.target);
        const targetWorkspaceAuthority = claudeWorkspaceAuthority(derivedTarget);
        operationAccess = sourceRoute.kind === "stored"
          ? await derivationStore!.prepareDerivation({
              operationId: operationUuid(operationId),
              sourceWorkspaceAuthority,
              sourceSessionId: runtime.nativeSessionId,
              targetWorkspaceAuthority
            })
          : await derivationStore!.prepareImport({
              operationId: operationUuid(operationId),
              sourceWorkspaceAuthority,
              sourceSessionId: runtime.nativeSessionId,
              targetWorkspaceAuthority
            });
        if (sourceRoute.kind !== "stored") {
          await derivationStore!.importSession(runtime.nativeSessionId, {
            dir: runtime.runtimeWorkspaceRoot,
            access: operationAccess,
            signal
          });
        }
      }
      dispatched = true;
      runtime.assertRuntimeCurrent();
      const result = useStoredDerivation
        ? await targetStore!.forkSession(runtime.nativeSessionId, {
            dir: derivedScoped.workspaceRoot,
            access: operationAccess!,
            ...(boundaryId === undefined ? {} : { upToMessageId: boundaryId }),
            signal,
            recordSessionId
          })
        : await runtime.sdkRuntime.forkSession(runtime.nativeSessionId, {
            dir: effectiveTargetWorkspace(derivedTarget),
            ...(boundaryId === undefined ? {} : { upToMessageId: boundaryId }),
            signal,
            recordSessionId
          });
      runtime.assertRuntimeCurrent();
      derivedScoped.assertCurrent();
      signal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      if (registered === undefined || registered.nativeSessionId !== result.sessionId.toLowerCase()) throw new Error("Native Session copy lacks its receipt.");
      const derivedInfo = await waitFor(useStoredDerivation
        ? targetStore!.getSessionInfo(result.sessionId, {
            dir: derivedScoped.workspaceRoot,
            access: operationAccess!,
            signal
          })
        : this.#sessionInfo(result.sessionId, derivedTarget, signal), this.#initializationTimeoutMs, signal,
        () => new SessionSdkFailure("TIMEOUT", true));
      signal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      derivedScoped.assertCurrent();
      if (derivedInfo === undefined) throw continuityGap();
      if (useStoredDerivation) assertSessionInfoIdentity(derivedInfo, result.sessionId);
      else assertSessionInfo(derivedInfo, result.sessionId, effectiveTargetWorkspace(derivedTarget), runtime.remote);
      if (sourceHistory !== undefined && prefix !== undefined) {
        const derivedHistory = useStoredDerivation
          ? await this.#readStoredForkHistory(
              targetStore!,
              operationAccess!,
              result.sessionId,
              signal,
              derivedScoped.workspaceRoot
            )
          : await this.#readForkHistory(runtime, result.sessionId, signal, effectiveTargetWorkspace(derivedTarget));
        const derivedMessages = derivedHistory.entries.filter((entry) => entry.type !== "system");
        const sourceIds = new Set(sourceHistory.map((entry) => entry.uuid));
        if (derivedHistory.entries.some((entry) => entry.child || sourceIds.has(entry.uuid))
          || derivedMessages.length !== prefix.length
          || derivedMessages.some((entry, index) => entry.type !== prefix[index]!.type || !isDeepStrictEqual(entry.message, prefix[index]!.message))) {
          throw new Error("The native Session fork did not preserve its inclusive message boundary.");
        }
        if (completedSnapshot) await this.#assertCompletedSnapshotPrefix(runtime, context, prefix, signal);
        else await this.#assertForkSourceUnchanged(runtime, context, info, signal);
        nativeHistory = projectNativeHistory(derivedHistory.messages, result.sessionId.toLowerCase(), this.#projection);
      } else {
        await this.#assertForkSourceUnchanged(runtime, context, info, signal);
      }
      return { binding: registered, ...(nativeHistory === undefined ? {} : { nativeHistory }) };
    } catch (error) {
      if (!dispatched && error instanceof JokoError) throw error;
      throw claudeCodeError(replacement ? "NATIVE_NAVIGATION_UNKNOWN" : entryId === undefined ? "NATIVE_SESSION_CLONE_UNKNOWN" : "NATIVE_SESSION_FORK_UNKNOWN", "The native Session copy did not reach a confirmed result.", phase, {
        stateMayHaveChanged: registered !== undefined || (dispatched && (!(error instanceof SessionSdkFailure) || error.stateMayHaveChanged)),
        recovery: "Inspect native Session availability before explicitly creating another copy."
      });
    } finally {
      if (runtime.pendingControl === token) runtime.pendingControl = undefined;
    }
  }

  async #readForkHistory(runtime: NativeRuntime, nativeSessionId: string, signal: AbortSignal, workspaceRoot = runtime.runtimeWorkspaceRoot): Promise<{
    readonly messages: readonly ClaudeSdkSessionMessage[];
    readonly entries: readonly ValidatedHistoryMessage[];
  }> {
    runtime.assertRuntimeCurrent();
    const messages = await waitFor(runtime.storedSessionAccess === undefined
      ? runtime.sdkRuntime.getSessionMessages(nativeSessionId, {
          dir: workspaceRoot, limit: MAX_NATIVE_HISTORY_MESSAGES + 1, offset: 0, includeSystemMessages: true, signal
        })
      : runtime.sdkRuntime.storedSessions!.getSessionMessages(nativeSessionId, {
          dir: workspaceRoot,
          limit: MAX_NATIVE_HISTORY_MESSAGES + 1,
          offset: 0,
          includeSystemMessages: true,
          access: runtime.storedSessionAccess,
          signal
        }), this.#initializationTimeoutMs, signal, () => new SessionSdkFailure("TIMEOUT", false));
    runtime.assertRuntimeCurrent();
    signal.throwIfAborted();
    if (!Array.isArray(messages) || messages.length > MAX_NATIVE_HISTORY_MESSAGES) throw invalidNativeHistory();
    const entries = messages.map((message) => validatedHistoryMessage(message, nativeSessionId));
    if (new Set(entries.map((entry) => entry.uuid)).size !== entries.length) throw invalidNativeHistory();
    return { messages, entries };
  }

  async #readStoredForkHistory(
    storedSessions: NonNullable<ClaudeSdkRuntime["storedSessions"]>,
    access: ClaudeSessionStoreOperationAccess,
    nativeSessionId: string,
    signal: AbortSignal,
    workspaceRoot: string
  ): Promise<{
    readonly messages: readonly ClaudeSdkSessionMessage[];
    readonly entries: readonly ValidatedHistoryMessage[];
  }> {
    const messages = await waitFor(storedSessions.getSessionMessages(nativeSessionId, {
      dir: workspaceRoot,
      limit: MAX_NATIVE_HISTORY_MESSAGES + 1,
      offset: 0,
      includeSystemMessages: true,
      access,
      signal
    }), this.#initializationTimeoutMs, signal, () => new SessionSdkFailure("TIMEOUT", false));
    signal.throwIfAborted();
    if (!Array.isArray(messages) || messages.length > MAX_NATIVE_HISTORY_MESSAGES) throw invalidNativeHistory();
    const entries = messages.map((message) => validatedHistoryMessage(message, nativeSessionId));
    if (new Set(entries.map((entry) => entry.uuid)).size !== entries.length) throw invalidNativeHistory();
    return { messages, entries };
  }

  async #assertForkSourceUnchanged(runtime: NativeRuntime, context: AdapterContext, initialInfo: ClaudeSdkSessionInfo, signal: AbortSignal): Promise<void> {
    await this.validateTarget(runtime.target);
    signal.throwIfAborted();
    this.#assertCurrent(runtime, context, context.binding);
    const info = await waitFor(this.#sessionInfo(
      runtime.nativeSessionId,
      runtime.target,
      signal,
      undefined,
      runtime.storedSessionAccess
    ), this.#initializationTimeoutMs, signal,
      () => new SessionSdkFailure("TIMEOUT", false));
    signal.throwIfAborted();
    this.#assertCurrent(runtime, context, context.binding);
    if (info === undefined) throw continuityGap();
    if (runtime.storedSessionAccess === undefined) {
      assertSessionInfo(info, runtime.nativeSessionId, runtime.runtimeWorkspaceRoot, runtime.remote);
    } else {
      assertSessionInfoIdentity(info, runtime.nativeSessionId);
    }
    if (!Number.isFinite(initialInfo.lastModified) || info.lastModified !== initialInfo.lastModified || runtime.nativeTasks.hasActiveTasks()) {
      throw claudeCodeError("NATIVE_SESSION_FORK_SOURCE_CHANGED", "Native history changed while its fork was being prepared.", "session_fork");
    }
  }
  async #assertCompletedSnapshotPrefix(runtime: NativeRuntime, context: AdapterContext, prefix: readonly ValidatedHistoryMessage[], signal: AbortSignal): Promise<void> {
    this.#assertCurrent(runtime, context, context.binding);
    const history = await this.#readForkHistory(runtime, runtime.nativeSessionId, signal);
    this.#assertCurrent(runtime, context, context.binding);
    const boundary = prefix.at(-1);
    if (!boundary || boundary.type !== "assistant") throw invalidForkBoundary();
    const position = history.entries.findIndex(entry => entry.uuid === boundary.uuid);
    const current = history.entries.slice(0, position + 1).filter(entry => !entry.child && entry.type !== "system");
    if (position < 0 || !isDeepStrictEqual(current, prefix)) throw claudeCodeError("NATIVE_COMPLETED_SNAPSHOT_CHANGED", "The completed native history prefix changed.", "session_fork", {
      retryable: true, recovery: "Refresh the completed assistant boundary and open a new Side Chat operation." });
  }

  async getBackgroundWorkflowProgress(input: BackgroundWorkflowReadInput): Promise<BackgroundTaskOutputResult> {
    const absent = (): BackgroundTaskOutputResult => ({ status: "unavailable", text: "", totalBytes: 0, truncated: false, capturedAtMs: Date.now() });
    const assertCurrent = (): void => { this.#assertUsable(); input.signal?.throwIfAborted(); input.assertCurrent(); };
    assertCurrent();
    if (input.target.remoteWorkspace !== undefined) return absent();
    const runtime = this.#sessions.get(input.sessionId);
    if (runtime && (runtime.remote || runtime.runtimePolicy !== "standard" || runtime.nativeTasks.isWorkflowTask(input.taskId) === false)) return absent();
    const result = await readOwnedWorkflowProgress({ ...input, assertCurrent }, { configurationDirectory: this.#nativeMemoryConfigDirectory,
      projectDirectoryName: this.#environment["CLAUDE_CODE_PROJECT_DIR_NAME"],
      project: (value, maximum) => this.#projection.text(value, maximum) });
    assertCurrent(); return result;
  }

  async getBackgroundTaskOutput(context: AdapterContext, taskId: string, maximumBytes: number): Promise<BackgroundTaskOutputResult> {
    const unavailable = (): BackgroundTaskOutputResult => ({ status: "unavailable", text: "", totalBytes: 0, truncated: false, capturedAtMs: Date.now() });
    const runtime = this.#sessions.get(context.sessionId);
    if (!runtime || runtime.remote || runtime.runtimePolicy !== "standard" || !runtime.nativeTaskProjectionEnabled) return unavailable();
    this.#assertCurrent(runtime, context, context.binding);
    const file = runtime.nativeTasks.outputFile(taskId);
    if (!file) return unavailable();
    const output = await readRegisteredBackgroundTaskOutput(file, maximumBytes);
    this.#assertCurrent(runtime, context, context.binding);
    return runtime.nativeTasks.outputFile(taskId) === file ? output : unavailable();
  }

  async cancelBackgroundTask(context: AdapterContext, taskId: string): Promise<void> {
    const normalizedTaskId = boundedNativeTaskControlId(taskId, "Background task ID");
    const runtime = this.#requireRuntime(context);
    this.#assertStandardRuntime(runtime, "stop a background task");
    if (!runtime.nativeTaskProjectionEnabled) throw nativeTaskControlUnavailable();
    let target: { readonly rawTaskId: string; readonly terminal: boolean };
    try {
      target = runtime.nativeTasks.stopTarget(normalizedTaskId, false);
    } catch {
      throw claudeCodeError(
        "CLAUDE_CODE_BACKGROUND_TASK_OWNERSHIP_UNCONFIRMED",
        "The background task does not belong to this native Session.",
        "background_task",
        { recovery: "Reload the current Session's background tasks before retrying." }
      );
    }
    if (target.terminal) return;
    await this.#runControl(runtime, context, "background_task", () => this.#stopOwnedNativeTask(runtime, target.rawTaskId));
    await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.confirmStopped(target.rawTaskId));
    if (runtime.activeTurn !== undefined) {
      await this.#reconcileNativeContinuation(runtime, runtime.activeTurn);
    }
  }

  async controlSubagent(input: SubagentControlInput, context: AdapterContext): Promise<void> {
    if (input.action !== "stop") {
      throw claudeCodeError(
        "CLAUDE_CODE_SUBAGENT_CONTROL_UNSUPPORTED",
        "The native delegated task supports stop control only.",
        "subagent_control",
        { recovery: "Use the controls advertised for this delegated run." }
      );
    }
    const runId = boundedNativeTaskControlId(input.runId, "Subagent run ID");
    const runtime = this.#requireRuntime(context);
    this.#assertStandardRuntime(runtime, "stop a delegated task");
    if (!runtime.nativeTaskProjectionEnabled) throw nativeTaskControlUnavailable();
    let target: { readonly rawTaskId: string; readonly terminal: boolean };
    try {
      target = runtime.nativeTasks.stopTarget(runId, true);
    } catch {
      throw claudeCodeError(
        "CLAUDE_CODE_SUBAGENT_OWNERSHIP_UNCONFIRMED",
        "The delegated run does not belong to this native Session.",
        "subagent_control",
        { recovery: "Reload the current Session's delegated runs before retrying." }
      );
    }
    const expectedChildId = runtime.nativeTasks.childId(runId);
    if (input.childId !== undefined && input.childId !== expectedChildId) {
      throw claudeCodeError(
        "CLAUDE_CODE_SUBAGENT_CHILD_MISMATCH",
        "The delegated child identity does not match this native task.",
        "subagent_control",
        { recovery: "Reload the delegated run detail before retrying." }
      );
    }
    if (target.terminal) return;
    await this.#runControl(runtime, context, "subagent_control", () => this.#stopOwnedNativeTask(runtime, target.rawTaskId));
    await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.confirmStopped(target.rawTaskId));
    if (runtime.activeTurn !== undefined) {
      await this.#reconcileNativeContinuation(runtime, runtime.activeTurn);
    }
  }

  override async setModel(
    providerId: string,
    modelId: string,
    context: AdapterContext
  ): Promise<ProviderModel> {
    assertClaudeHostedModel(context.hostedExecution, providerId, modelId);
    const runtime = this.#requireIdleRuntime(context);
    this.#assertStandardRuntime(runtime, "change the model");
    if (providerId !== PROVIDER_ID && !this.#managedProviders?.hasProvider(providerId)) {
      throw claudeCodeError("PROVIDER_UNAVAILABLE", "The requested provider is not owned by this Backend.", "model", {
        recovery: "Choose a model from the Claude Code catalog."
      });
    }
    if (providerId !== PROVIDER_ID || runtime.managedRoute !== undefined) {
      return this.#replaceModelRoute(runtime, providerId, modelId, context);
    }
    const model = findModel(runtime.initialization?.models ?? [], modelId);
    if (model === undefined) {
      throw claudeCodeError("MODEL_UNAVAILABLE", "The requested model is not in the native catalog.", "model", {
        recovery: "Refresh the Backend descriptor and select an available model."
      });
    }
    const projectedModel = providerModel(model, this.#projection);
    const wireModel = claudeWireModelId(model.value, Math.max(projectedModel.contextWindow, projectedModel.contextWindowMax ?? 0));
    await this.#runIdleControl(runtime, context, "model", async (acknowledge) => {
      if (runtime.fastMode && model.supportsFastMode !== true) {
        await runtime.query.applyFlagSettings({ fastMode: false });
        acknowledge();
        runtime.fastMode = false;
        clearFastModeObservation(runtime);
      }
      await runtime.query.setModel(wireModel);
      acknowledge();
      runtime.modelId = model.value;
      runtime.wireModelId = wireModel;
      clearFastModeObservation(runtime);
    });
    return projectedModel;
  }

  async #replaceModelRoute(
    runtime: NativeRuntime,
    providerId: string,
    modelId: string,
    context: AdapterContext,
    replacementEffort?: string,
    forceWorkingContext = false
  ): Promise<ProviderModel> {
    const managed = providerId !== PROVIDER_ID;
    const model = managed ? this.#managedProviders?.listModels().find((entry) => entry.providerId === providerId && entry.modelId === modelId)
      : (() => {
        const native = findModel(runtime.initialization?.models ?? [], modelId, modelId === runtime.modelId ? runtime.wireModelId : undefined);
        return native === undefined ? undefined : providerModel(native, this.#projection);
      })();
    if (model === undefined) throw managedRouteUnavailable();
    if (managed) {
      managedModelLimitEnvironment(model);
      const mapping = this.#managedProviders!.getThinkingLevelMap(providerId, modelId);
      validateManagedThinkingMap(mapping);
      if (replacementEffort !== undefined) managedNativeEffort(model, mapping, replacementEffort);
    }
    if (!forceWorkingContext && replacementEffort === undefined
      && runtime.managedRoute?.providerId === providerId && runtime.managedRoute.model.modelId === modelId) {
      try {
        runtime.managedRoute.assertCurrent();
        return managedProviderModel(runtime.managedRoute.model, runtime.managedRoute.thinkingLevelMap);
      } catch {
        // Explicitly selecting the durable pair may refresh its route revision.
        // The replacement still has to prove and resume the same native Session.
      }
    }
    const token = Symbol();
    runtime.pendingControl = token;
    const recovery: WorkingContextRecovery | undefined = forceWorkingContext
      ? { runtime, providerId, modelId, cancellation: new AbortController() } : undefined;
    const replacementContext = recovery === undefined ? context : {
      ...context, signal: AbortSignal.any([context.signal, recovery.cancellation.signal])
    };
    let retired = false;
    let replacement: NativeRuntime | undefined;
    try {
      const info = await waitFor(this.#sessionInfo(
        runtime.nativeSessionId,
        runtime.target,
        context.signal,
        undefined,
        runtime.storedSessionAccess
      ),
        this.#initializationTimeoutMs, context.signal, managedRouteUnavailable);
      this.#assertCurrent(runtime, context, context.binding);
      let confirmFreshAfterRetirement = false;
      if (info === undefined) {
        if (!runtime.freshSessionCanRestart) throw continuityGap();
        if (await this.#sessionHasHistory(runtime, context.signal)) throw continuityGap();
        this.#assertCurrent(runtime, context, context.binding);
        confirmFreshAfterRetirement = true;
      } else {
        if (runtime.storedSessionAccess === undefined) {
          assertSessionInfo(info, runtime.nativeSessionId, runtime.runtimeWorkspaceRoot, runtime.remote);
        } else {
          assertSessionInfoIdentity(info, runtime.nativeSessionId);
        }
      }
      retired = true;
      if (recovery !== undefined) {
        runtime.requiresConfirmedRetirement = true;
        this.#workingContextRecoveries.set(context.sessionId, recovery);
      }
      await this.#retireRuntime(runtime);
      if (!runtime.processRetirementConfirmed) {
        await waitFor(runtime.sdkRuntime.retireQuery(runtime.query, this.#teardownTimeoutMs), this.#teardownTimeoutMs,
          context.signal, () => managedRouteUnavailable(true));
        runtime.processRetirementConfirmed = true;
      }
      let restartFresh = false;
      if (confirmFreshAfterRetirement) {
        const confirmedInfo = await waitFor(this.#sessionInfo(
          runtime.nativeSessionId,
          runtime.target,
          context.signal,
          targetRuntimeOf(runtime),
          runtime.storedSessionAccess
        ), this.#initializationTimeoutMs, context.signal, () => managedRouteUnavailable(true));
        if (confirmedInfo === undefined) {
          if (await this.#sessionHasHistory(runtime, context.signal)) throw continuityGap();
          restartFresh = true;
        } else {
          if (runtime.storedSessionAccess === undefined) {
            assertSessionInfo(confirmedInfo, runtime.nativeSessionId, runtime.runtimeWorkspaceRoot, runtime.remote);
          } else {
            assertSessionInfoIdentity(confirmedInfo, runtime.nativeSessionId);
          }
        }
      }
      replacementContext.signal.throwIfAborted();
      if (recovery !== undefined && this.#sessions.has(context.sessionId)) throw continuityGap();
      const retainedEffort = replacementEffort ?? normalizeProductEffort(runtime.effort);
      const starting = this.#startRuntime(runtime.binding, replacementContext, {
        resume: !restartFresh, providerId, modelId,
        requiresConfirmedRetirement: forceWorkingContext,
        permissionMode: runtime.permissionMode, fastMode: forceWorkingContext ? runtime.fastMode : false,
        ...(retainedEffort !== undefined && model.thinkingLevels.includes(retainedEffort) ? { effort: retainedEffort } : {}),
        additionalDirectories: runtime.additionalDirectories,
        ...(context.appendSystemPrompt === undefined ? {} : { appendSystemPrompt: context.appendSystemPrompt }),
        runtimePolicy: runtime.runtimePolicy
      });
      if (recovery !== undefined) recovery.startup = starting;
      replacement = await starting;
      if (runtime.planMode) await this.setPlanMode(true, replacementContext);
      replacementContext.signal.throwIfAborted();
      if (recovery !== undefined && this.#workingContextRecoveries.get(context.sessionId) === recovery) {
        this.#workingContextRecoveries.delete(context.sessionId);
      }
      return replacement.managedRoute === undefined ? model : managedProviderModel(replacement.managedRoute.model, replacement.managedRoute.thinkingLevelMap);
    } catch (error) {
      if (retired) {
        if (replacement !== undefined && this.#sessions.get(context.sessionId) === replacement) {
          await this.#retireRuntime(replacement);
        }
        throw managedRouteUnavailable(true);
      }
      throw error;
    } finally {
      if (runtime.pendingControl === token) runtime.pendingControl = undefined;
    }
  }

  override async refreshModelWorkingContext(context: AdapterContext): Promise<void> {
    this.#assertUsable();
    context.signal.throwIfAborted();
    this.#assertBackendInstance(context);
    const retained = this.#workingContextRecoveries.get(context.sessionId);
    if (retained !== undefined) {
      const previous = retained.runtime;
      if (context.binding === undefined) throw continuityGap();
      this.#assertRetirementContext(previous, context, context.binding);
      if (previous.pendingControl !== undefined) throw managedRouteUnavailable(true);
      const token = Symbol();
      const replacementContext = { ...context, signal: AbortSignal.any([context.signal, retained.cancellation.signal]) };
      previous.pendingControl = token;
      try {
        replacementContext.signal.throwIfAborted();
        const attached = this.#sessions.get(context.sessionId);
        if (attached !== undefined && attached !== previous) {
          if (!attached.closed) throw continuityGap();
          this.#assertRetirementContext(attached, context, previous.binding);
          await this.#retireRuntime(attached);
        }
        await this.#retireRuntime(previous);
        const info = await this.#sessionInfo(previous.nativeSessionId, previous.target, replacementContext.signal, targetRuntimeOf(previous), previous.storedSessionAccess);
        if (info === undefined && (!previous.freshSessionCanRestart || await this.#sessionHasHistory(previous, replacementContext.signal))) throw continuityGap();
        if (info !== undefined) assertSessionInfoIdentity(info, previous.nativeSessionId);
        replacementContext.signal.throwIfAborted();
        if (this.#sessions.has(context.sessionId)) throw continuityGap();
        const starting = this.#startRuntime(previous.binding, replacementContext, { resume: info !== undefined,
          providerId: retained.providerId, modelId: retained.modelId, permissionMode: previous.permissionMode,
          requiresConfirmedRetirement: true,
          fastMode: previous.fastMode, ...(previous.effort === undefined ? {} : { effort: previous.effort }),
          additionalDirectories: previous.additionalDirectories, runtimePolicy: previous.runtimePolicy,
          ...(previous.appendSystemPrompt === undefined ? {} : { appendSystemPrompt: previous.appendSystemPrompt }) });
        retained.startup = starting;
        const replacement = await starting;
        try {
          if (previous.planMode) await this.setPlanMode(true, replacementContext);
          replacementContext.signal.throwIfAborted();
        } catch (error) {
          if (this.#sessions.get(context.sessionId) === replacement) await this.#retireRuntime(replacement);
          throw error;
        }
        if (this.#workingContextRecoveries.get(context.sessionId) === retained) this.#workingContextRecoveries.delete(context.sessionId);
      } finally {
        if (previous.pendingControl === token) previous.pendingControl = undefined;
      }
    }
    const attached = this.#sessions.get(context.sessionId);
    if (attached === undefined) return;
    const runtime = this.#requireIdleRuntime(context);
    if (runtime.runtimePolicy !== "standard" || runtime.modelId === undefined) return;
    const providerId = runtime.managedRoute?.providerId ?? PROVIDER_ID;
    const desired = readClaudeWorkingContext(context, providerId, runtime.modelId);
    const pct = modelAutoCompactionThreshold(context, providerId, runtime.modelId);
    if (desired === runtime.workingContextWindow && pct === runtime.compactionPct) return;
    await this.#replaceModelRoute(runtime, providerId, runtime.modelId, context, undefined, true);
  }

  async #bindProductMcp(runtime: NativeRuntime, context: AdapterContext): Promise<NativeRuntime> {
    const bridge = this.#mcpBridge;
    if (bridge === undefined) return runtime;
    let lease: ClaudeMcpRuntimeLease | undefined;
    try {
      lease = bridge.open({
        sessionId: context.sessionId,
        targetId: context.target.id,
        generation: context.generation,
        signal: context.signal
      });
      lease.assertCurrent();
    } catch {
      lease?.release();
      throw claudeCodeError("MCP_QUERY_BIND_UNAVAILABLE", "Approved tools could not be prepared for this Session.", "dispatch", {
        retryable: true,
        recovery: "Restore the Tool authority and retry the queued input."
      });
    }
    if (lease.tools.length === 0 && (lease.models?.length ?? 0) === 0) {
      lease.release();
      return runtime;
    }
    let retired = false;
    try {
      const info = await waitFor(this.#sessionInfo(
        runtime.nativeSessionId,
        runtime.target,
        context.signal,
        undefined,
        runtime.storedSessionAccess
      ),
        this.#initializationTimeoutMs, context.signal, () => mcpBindUnknown());
      this.#assertCurrent(runtime, context, runtime.binding);
      let confirmFresh = false;
      if (info === undefined) {
        if (!runtime.freshSessionCanRestart || await this.#sessionHasHistory(runtime, context.signal)) throw continuityGap();
        this.#assertCurrent(runtime, context, runtime.binding);
        confirmFresh = true;
      } else if (runtime.storedSessionAccess === undefined) {
        assertSessionInfo(info, runtime.nativeSessionId, runtime.runtimeWorkspaceRoot, runtime.remote);
      } else {
        assertSessionInfoIdentity(info, runtime.nativeSessionId);
      }
      retired = true;
      await this.#retireRuntime(runtime);
      if (!runtime.processRetirementConfirmed) {
        await waitFor(runtime.sdkRuntime.retireQuery(runtime.query, this.#teardownTimeoutMs), this.#teardownTimeoutMs,
          context.signal, () => mcpBindUnknown());
        runtime.processRetirementConfirmed = true;
      }
      let fresh = false;
      if (confirmFresh) {
        const current = await waitFor(this.#sessionInfo(
          runtime.nativeSessionId,
          runtime.target,
          context.signal,
          targetRuntimeOf(runtime),
          runtime.storedSessionAccess
        ), this.#initializationTimeoutMs, context.signal, () => mcpBindUnknown());
        if (current === undefined) {
          if (await this.#sessionHasHistory(runtime, context.signal)) throw continuityGap();
          fresh = true;
        } else if (runtime.storedSessionAccess === undefined) {
          assertSessionInfo(current, runtime.nativeSessionId, runtime.runtimeWorkspaceRoot, runtime.remote);
        } else {
          assertSessionInfoIdentity(current, runtime.nativeSessionId);
        }
      }
      context.signal.throwIfAborted();
      lease.assertCurrent();
      const replacement = await this.#startRuntime(runtime.binding, context, {
        resume: !fresh,
        ...(runtime.managedRoute === undefined ? {} : {
          providerId: runtime.managedRoute.providerId,
          modelId: runtime.managedRoute.model.modelId
        }),
        ...(runtime.modelId === undefined ? {} : { modelId: runtime.modelId }),
        ...(runtime.effort === undefined ? {} : { effort: runtime.effort }),
        permissionMode: runtime.permissionMode,
        fastMode: runtime.fastMode,
        additionalDirectories: runtime.additionalDirectories,
        ...(runtime.appendSystemPrompt === undefined ? {} : { appendSystemPrompt: runtime.appendSystemPrompt }),
        runtimePolicy: "standard",
        mcpLease: lease
      });
      if (runtime.planMode) await this.setPlanMode(true, context);
      return replacement;
    } catch {
      lease.release();
      const replacement = this.#sessions.get(context.sessionId);
      if (retired && replacement !== undefined && replacement !== runtime) await this.#retireRuntime(replacement);
      throw retired ? mcpBindUnknown() : claudeCodeError(
        "MCP_QUERY_BIND_UNAVAILABLE", "Approved tools could not be attached before native input.", "dispatch", {
          retryable: true,
          recovery: "Restore the Tool authority and retry the queued input."
        }
      );
    }
  }

  async #callProductMcp(
    runtime: NativeRuntime,
    tool: ClaudeMcpTool,
    arguments_: Readonly<Record<string, unknown>>,
    options: { readonly toolUseId: string; readonly signal: AbortSignal; readonly modelCallId?: string }
  ): Promise<ClaudeMcpCallResult> {
    const turn = runtime.activeTurn;
    const lease = runtime.mcpLease;
    const project = runtime.runtimePolicy === "review_read_only" && !!runtime.baseContext.projectSnapshot
      && SNAPSHOT_TOOLS.includes(tool) && options.modelCallId === undefined;
    const learningTurn = turn?.partnerLearningTurn;
    const capturedArguments = structuredClone(arguments_);
    const requestId = turn === undefined ? "" : createHash("sha256")
      .update(runtime.nativeSessionId).update("\0")
      .update(String(turn.queryGeneration)).update("\0")
      .update(turn.operationId).update("\0")
      .update(options.toolUseId).digest("hex");
    const name = `mcp__${claudeMcpServerName(tool.serverId)}__${tool.name}`;
    if (turn !== undefined && (lease !== undefined || project) && this.#isTurnCurrent(runtime, turn)
      && !turn.nativeMcpToolCalls.has(options.toolUseId)) {
      let waiter = turn.mcpRootToolWaiters.get(options.toolUseId);
      if (waiter === undefined) {
        if (turn.mcpRootToolWaiters.size >= MAX_PENDING_INTERACTIONS) {
          throw new Error("Too many native root tool owners are pending.");
        }
        waiter = deferred<void>();
        turn.mcpRootToolWaiters.set(options.toolUseId, waiter);
      }
      const signal = AbortSignal.any([options.signal, runtime.abortController.signal, turn.mcpCallCancellation.signal]);
      try {
        await waitFor(waiter.promise, this.#admissionTimeoutMs, signal,
          () => new Error("The native root tool owner was not observed."));
      } finally {
        if (turn.mcpRootToolWaiters.get(options.toolUseId) === waiter) turn.mcpRootToolWaiters.delete(options.toolUseId);
      }
    }
    const assertCurrent = (): void => {
      if (turn === undefined || !project && lease === undefined || !this.#isTurnCurrent(runtime, turn)
        || turn.terminalClaimed || turn.stopping || !turn.nativeIdentityConfirmed
        || turn.nativeMcpToolCalls.get(options.toolUseId)?.name !== name) {
        throw new Error("The product MCP call lacks an active root tool owner.");
      }
      lease?.assertCurrent();
      turn.context.nativeToolAuthorization?.assertCurrent();
    };
    assertCurrent();
    const signal = AbortSignal.any([options.signal, runtime.abortController.signal, turn!.mcpCallCancellation.signal]);
    signal.throwIfAborted();
    const rootRequired = requiresNativeRootCall(tool, capturedArguments);
    const nativeRootCall = rootRequired ? turn!.nativeMcpToolCalls.get(options.toolUseId) : undefined;
    if (rootRequired && (!nativeRootCall || nativeRootCall.claimed || !isDeepStrictEqual(nativeRootCall.input, capturedArguments))) throw new Error("The tool requires its original native root call.");
    if (nativeRootCall) nativeRootCall.claimed = true;
    const assertNativeRoot = (): void => {
      assertCurrent();
      if (!nativeRootCall || turn!.nativeMcpToolCalls.get(options.toolUseId) !== nativeRootCall) {
        throw new Error("The original native root tool call has ended.");
      }
    };
    if (project) {
      assertNativeRoot();
      if (tool.name === snapshotCheckoutName) {
        if (turn!.checkoutConfirmationRequested) return { isError: true, content: [{ type: "text", text: "Checkout confirmation already requested." }] };
        turn!.checkoutConfirmationRequested = true;
      }
      const result = await invokeProjectSnapshotTool(turn!.context, tool.name, options.toolUseId, capturedArguments, signal, true);
      assertNativeRoot();
      signal.throwIfAborted();
      return { isError: result === undefined, content: [{ type: "text", text: result ?? "Project request unavailable. Do not retry a denial." }] };
    }
    const partnerLearningAuthority = learningTurn?.captureToolRequest({ requestId, serverId: tool.serverId, toolName: tool.name });
    const result = await lease!.call({
      serverId: tool.serverId,
      toolName: tool.name,
      requestId,
      arguments: capturedArguments,
      signal,
      ...(nativeRootCall === undefined ? {} : { nativeRootCall: { arguments: nativeRootCall.input, assertCurrent: assertNativeRoot } }),
      ...(options.modelCallId === undefined ? {} : { modelCallId: options.modelCallId }),
      ...(partnerLearningAuthority === undefined ? {} : { partnerLearningAuthority })
    });
    signal.throwIfAborted();
    assertCurrent();
    const metadata = record(result.bridgeMetadata);
    const nativeCall = turn!.nativeMcpToolCalls.get(options.toolUseId);
    if (nativeCall !== undefined && !isClaudeMemoryTool(name) && !runtime.remote && turn!.context.hostedExecution === undefined && !result.isError
      && metadata?.["format"] === 1 && metadata["truncated"] === false) nativeCall.retainCompleteText = true;
    return result;
  }

  override async setEffort(level: string, context: AdapterContext): Promise<void> {
    const effort = normalizeProductEffort(level);
    if (effort === undefined) {
      throw claudeCodeError("EFFORT_UNAVAILABLE", "The requested effort level is unsupported.", "model", {
        recovery: `Choose one of: ${EFFORT_LEVELS.join(", ")}.`
      });
    }
    const runtime = this.#requireIdleRuntime(context);
    this.#assertStandardRuntime(runtime, "change reasoning effort");
    const nativeEffort = assertEffortSupported(runtime, effort);
    if (runtime.managedRoute !== undefined) {
      if (runtime.effort === effort) {
        try {
          runtime.managedRoute.assertCurrent();
          return;
        } catch {
          // Rebuild the exact route below so the next request cannot use a
          // stale per-model effort table.
        }
      }
      await this.#replaceModelRoute(
        runtime,
        runtime.managedRoute.providerId,
        runtime.managedRoute.model.modelId,
        context,
        effort
      );
      return;
    }
    await this.#runIdleControl(runtime, context, "effort", async (acknowledge) => {
      await runtime.query.applyFlagSettings({ effortLevel: nativeEffort });
      acknowledge();
      runtime.effort = effort;
    });
  }

  override async setFastMode(enabled: boolean | "ultrafast", context: AdapterContext): Promise<void> {
    if (enabled === "ultrafast") throw claudeCodeError("ULTRAFAST_UNSUPPORTED", "Ultrafast requires the Codex runtime", "dispatch");
    const runtime = this.#requireIdleRuntime(context);
    this.#assertStandardRuntime(runtime, "change Fast mode");
    if (enabled) assertFastModeSupported(runtime);
    await this.#runIdleControl(runtime, context, "fast_mode", async (acknowledge) => {
      await runtime.query.applyFlagSettings({ fastMode: enabled });
      acknowledge();
      runtime.fastMode = enabled;
      clearFastModeObservation(runtime);
    });
  }

  override async setPermissionMode(mode: PermissionMode, context: AdapterContext): Promise<void> {
    if (context.hostedExecution) assertHostedExecution(context.hostedExecution);
    else assertFullAccessTarget(mode, context.target, "permission");
    const runtime = this.#requireIdleRuntime(context);
    this.#assertStandardRuntime(runtime, "change permission mode");
    await this.#runIdleControl(runtime, context, "permission", async (acknowledge) => {
      if (!runtime.planMode) await runtime.query.setPermissionMode(toSdkPermissionMode(mode));
      acknowledge();
      runtime.permissionMode = mode;
    });
  }

  override async setPlanMode(enabled: boolean, context: AdapterContext): Promise<void> {
    const runtime = this.#requireIdleRuntime(context);
    this.#assertStandardRuntime(runtime, "change Plan mode");
    const nativeMode: ClaudeSdkPermissionMode = enabled ? "plan" : toSdkPermissionMode(runtime.permissionMode);
    await this.#runIdleControl(runtime, context, "plan_mode", async (acknowledge) => {
      await runtime.query.setPermissionMode(nativeMode);
      acknowledge();
      runtime.planMode = enabled;
    });
  }

  async setExtraDirectories(
    directories: readonly ApprovedDirectory[],
    context: AdapterContext
  ): Promise<void> {
    const runtime = this.#requireRuntime(context);
    this.#assertStandardRuntime(runtime, "change additional directories");
    const validated = await this.#validateExtraDirectories(directories, context);
    this.#assertCurrent(runtime, context, context.binding);
    context.signal.throwIfAborted();
    context.assertExtraDirectoriesCurrent?.(validated);
    try {
      this.#requireIdleRuntime(context);
    } catch (error) {
      // An addition changes the next input's scope. Keep the accepted turn and
      // its installed permissions intact; removals still require immediate
      // retirement when the native control cannot be applied safely.
      if (!(error instanceof JokoError) || error.publicError.code !== "SESSION_BUSY"
        || !runtime.additionalDirectories.every(previous => validated.some(next =>
          next.id === previous.id && next.access === previous.access
          && (runtime.remote ? next.path === previous.path : canonicalPathKey(next.path) === canonicalPathKey(previous.path))))) throw error;
      context.assertExtraDirectoriesCurrent?.(runtime.additionalDirectories);
      runtime.pendingAdditionalDirectories = validated;
      return;
    }
    const paths = nativeWritableDirectoryPaths(validated);
    const pending = runtime.pendingAdditionalDirectories;
    await this.#runIdleControl(runtime, context, "extra_directories", async (acknowledge) => {
      context.assertExtraDirectoriesCurrent?.(validated);
      await runtime.query.applyFlagSettings({ permissions: { additionalDirectories: paths } });
      acknowledge();
      runtime.additionalDirectories = validated;
      context.assertExtraDirectoriesCurrent?.(validated);
      if (runtime.pendingAdditionalDirectories === pending) runtime.pendingAdditionalDirectories = undefined;
    });
  }

  async inferNativeText(input: NativeTextInferenceInput): Promise<string> {
    this.#assertUsable();
    if (input.backendInstanceGeneration !== this.#instanceGeneration || input.providerId !== PROVIDER_ID || !input.modelId
      || !validNativeTextInferenceTimeout(input)
      || input.maxTokens !== undefined && (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1)
      || input.system.length > 80_000 || input.user.length > 300_000) throw new Error("Native text inference scope is invalid.");
    const owner = new AbortController(); this.#nativeTextFlights.add(owner);
    const signal = AbortSignal.any([owner.signal, input.signal, AbortSignal.timeout(input.timeoutMs)]);
    const stopped = () => owner.abort(signal.reason); signal.addEventListener("abort", stopped, { once: true });
    let directory: string | undefined, query: ClaudeSdkQuery | undefined;
    let authorization: Awaited<ReturnType<ClaudeCodeOAuthAccount["runtimeAuthorization"]>>;
    const current = () => { signal.throwIfAborted(); this.#assertUsable(); input.assertCurrent(); input.assertModelAllowed(PROVIDER_ID, input.modelId!);
      if (authorization && !authorization.isCurrent()) throw new Error("Native text authorization changed."); };
    try {
      current(); if (!this.#lastCliVersion || !this.#models.has(input.modelId)) await this.describe(); current();
      if (!supportsNativeCliProfile(this.#lastCliVersion) || !this.#models.has(input.modelId)) throw new Error("The selected native text model is unavailable.");
      authorization = await this.#oauthAccount?.runtimeAuthorization(); current();
      if (this.#oauthAccount && !authorization) throw new Error("The native text account is unavailable.");
      directory = await mkdtemp(join(tmpdir(), "joko-text-")); current();
      const images = nativeTextInferenceImages(input);
      const user: ClaudeSdkUserMessage = { type: "user", message: { role: "user", content: images.length ? [{ type: "text", text: input.user },
        ...images.map(image => ({ type: "image", source: { type: "base64", media_type: image.mimeType, data: Buffer.from(image.data).toString("base64") } }))] : input.user }, origin: { kind: "human" }, parent_tool_use_id: null, uuid: randomUUID() };
      query = await this.#runtime.query({ prompt: (async function* () { yield user; })(), options: {
        abortController: owner, additionalDirectories: [], allowDangerouslySkipPermissions: false, agents: {},
        canUseTool: async () => ({ behavior: "deny", message: "This text inference has no tools." }), cwd: directory,
        env: { ...this.#environment, ...authorization?.environment, ...(input.maxTokens === undefined ? {} : { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(input.maxTokens) }) }, ...(authorization ? { getOAuthToken: authorization.getOAuthToken } : {}),
        extraArgs: { "safe-mode": null, "disable-slash-commands": null, "no-chrome": null },
        settings: { allowedMcpServers: [], autoMemoryEnabled: false, autoDreamEnabled: false, disableAllHooks: true,
          disableBundledSkills: true, disableClaudeAiConnectors: true, disableRemoteControl: true, disableWorkflows: true, includeGitInstructions: false },
        includePartialMessages: true, model: input.modelId, permissionMode: "default", persistSession: false, sessionId: randomUUID(),
        ...(this.#pathToExecutable ? { pathToClaudeCodeExecutable: this.#pathToExecutable } : {}),
        settingSources: [], skills: [], tools: [], mcpServers: {}, strictMcpConfig: true,
        systemPrompt: { type: "preset", preset: "claude_code", append: input.system }
      } }); current();
      const iterator = query[Symbol.asyncIterator]();
      for (let count = 0; count < 10_000; count++) {
        const next = await raceAbort(iterator.next(), signal); current(); if (!next || next.done) break;
        const frame = record(next.value);
        if (frame?.["type"] === "result") {
          if (frame["subtype"] !== "success" || typeof frame["result"] !== "string" || !frame["result"].trim() || frame["result"].length > 24_000) throw new Error("Native text inference produced no bounded answer.");
          return frame["result"].trim();
        }
      }
      throw new Error("Native text inference produced no answer.");
    } finally {
      try { query?.close(); } catch { /* Still abort and ask the runtime to retire the Query. */ }
      owner.abort();
      try { if (query) await this.#runtime.retireQuery(query, this.#teardownTimeoutMs); }
      catch { /* The owning runtime retains responsibility for an unconfirmed Query. */ }
      try { authorization?.release(); } catch { /* Preserve the original inference result. */ }
      this.#nativeTextFlights.delete(owner);
      signal.removeEventListener("abort", stopped);
      if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }

  override async dispose(): Promise<void> {
    for (const flight of this.#nativeTextFlights) flight.abort();
    this.#accountUsage.clear();
    const failures: unknown[] = [];
    try { this.#managedProviders?.dispose(); }
    catch (error) { failures.push(error); }
    if (this.#disposed) {
      try { await this.#closeSdkRuntimes(); }
      catch (error) { failures.push(error); }
      throwCombinedFailures(failures, "Claude Code Adapter resources could not all retire.");
      return;
    }
    this.#disposed = true;
    await this.#cancelWorkingContextRecoveries();
    this.#idleSessionExits.clear();
    try {
      await this.#oauthAccount?.dispose();
    } catch (error) {
      failures.push(error);
    }
    const runtimes = [...this.#sessions.values()];
    const retirement = await Promise.allSettled(runtimes.map(async (runtime) => this.#retireRuntime(runtime)));
    failures.push(...retirement.flatMap((result) => result.status === "rejected" ? [result.reason] : []));
    try { await this.#closeSdkRuntimes(); }
    catch (error) { failures.push(error); }
    throwCombinedFailures(failures, "Claude Code Adapter resources could not all retire.");
  }

  async readNativeMemoryStatus(signal?: AbortSignal): Promise<NativeMemoryStatus> {
    if (this.#resolveNativeMemoryEnabled === undefined) return this.unsupported("memory.native");
    return this.#withNativeMemoryOperation(async () => {
      this.#assertUsable();
      try {
        const status = await scanClaudeNativeMemory(this.#nativeMemoryConfigDirectory, signal);
        this.#assertUsable();
        return { entryCount: status.entryCount, sizeBytes: status.sizeBytes };
      } catch (error) {
        throw nativeMemoryFilesystemError(error, "status");
      }
    });
  }

  async resetNativeMemory(assertCurrent?: () => void): Promise<NativeMemoryResetResult> {
    if (this.#resolveNativeMemoryEnabled === undefined) return this.unsupported("memory.native");
    return this.#withNativeMemoryOperation(async () => {
      this.#assertUsable();
      try {
        const result = await resetClaudeNativeMemory(this.#nativeMemoryConfigDirectory, undefined, assertCurrent);
        return result;
      } catch (error) {
        throw nativeMemoryFilesystemError(error, "reset");
      }
    });
  }

  async quiesceForReplacement(): Promise<void> {
    for (const flight of this.#nativeTextFlights) flight.abort();
    this.#accountUsage.clear();
    await this.#oauthAccount?.quiesceForReplacement();
  }

  async forceDispose(): Promise<void> {
    for (const flight of this.#nativeTextFlights) flight.abort();
    this.#accountUsage.clear();
    const failures: unknown[] = [];
    try { this.#managedProviders?.dispose(); }
    catch (error) { failures.push(error); }
    this.#disposed = true;
    await this.#cancelWorkingContextRecoveries();
    this.#idleSessionExits.clear();
    try {
      await this.#oauthAccount?.dispose();
    } catch (error) {
      failures.push(error);
    }
    const runtimes = [...this.#sessions.values()];
    const retirement = await Promise.allSettled(runtimes.map(async (runtime) => this.#retireRuntime(runtime, false)));
    failures.push(...retirement.flatMap((result) => result.status === "rejected" ? [result.reason] : []));
    try { await this.#closeSdkRuntimes(); }
    catch (error) { failures.push(error); }
    throwCombinedFailures(failures, "Claude Code Adapter resources could not all retire.");
  }

  async #cancelWorkingContextRecoveries(): Promise<void> {
    const recoveries = [...this.#workingContextRecoveries.values()];
    for (const recovery of recoveries) recovery.cancellation.abort();
    await Promise.allSettled(recoveries.map(recovery => recovery.startup));
    this.#workingContextRecoveries.clear();
  }

  #withNativeMemoryOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#nativeMemoryOperationTail.then(operation, operation);
    this.#nativeMemoryOperationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  async #startRuntime(
    binding: NativeSessionBinding,
    context: AdapterContext,
    launch: {
      readonly resume: boolean;
      readonly providerId?: string;
      readonly modelId?: string;
      readonly effort?: string;
      readonly fastMode?: boolean;
      readonly permissionMode: PermissionMode;
      readonly title?: string;
      readonly appendSystemPrompt?: string;
      readonly additionalDirectories: readonly ApprovedDirectory[];
      readonly runtimePolicy: "standard" | "review_read_only";
      readonly mcpLease?: ClaudeMcpRuntimeLease;
      readonly requiresConfirmedRetirement?: boolean;
    }
  ): Promise<NativeRuntime> {
    await prepareClaudeHostedExecution(context);
    assertClaudeHostedModel(context.hostedExecution, launch.providerId ?? context.modelSelection?.providerId,
      launch.modelId ?? context.modelSelection?.modelId);
    projectSnapshotInstructions(context, true);
    if (launch.runtimePolicy !== (context.runtimePolicy === "review_read_only" ? "review_read_only" : "standard")) {
      throw invalidReviewProfile();
    }
    if (launch.runtimePolicy === "review_read_only" && (
      launch.resume && context.persistentReadOnly !== "side_chat" && !context.projectSnapshot
      || launch.permissionMode !== "ask"
      || launch.title !== undefined
      || launch.appendSystemPrompt !== undefined
      || launch.additionalDirectories.length !== 0
    )) throw invalidReviewProfile();
    this.#assertBindingContext(binding, context);
    const scoped = await this.#targetRuntime(context.target, context.signal);
    scoped.assertCurrent();
    if (launch.mcpLease !== undefined && launch.runtimePolicy !== "standard") {
      throw claudeCodeError("MCP_QUERY_BIND_UNAVAILABLE", "The MCP Query route does not belong to a standard Session.", "session_start");
    }
    const route = parseBindingRoute(binding);
    const nativeSessionId = route.nativeSessionId;
    const storedSessionAccess = route.kind === "stored"
      ? await this.#claimStoredSession(route, context.target, scoped)
      : undefined;
    if (storedSessionAccess !== undefined && !launch.resume) throw continuityGap();
    let freshContext: ClaudeFreshContextSnapshot | undefined;
    if (launch.runtimePolicy === "standard" && this.#supportsFreshContext(context.target)) {
      const lookup = this.#freshContextLookup(binding, context, scoped);
      const reserved = await scoped.runtime.freshContexts!.getForBinding(lookup);
      if (reserved !== undefined) {
        if (context.binding === undefined || !isDeepStrictEqual(context.binding, binding)
          || reserved.lifecycle !== "adopted") throw continuityGap();
        // The Host binding is the adopted Product authority. A new Backend
        // generation first retires stale process leases, then CAS-claims this
        // exact native identity; generation alone never authorizes a fallback.
        await scoped.runtime.prepareFreshContextRecovery!();
        context.signal.throwIfAborted();
        freshContext = await scoped.runtime.freshContexts!.claim(lookup, { retirementConfirmed: true });
        scoped.assertCurrent();
      }
    }
    if (launch.resume) {
      const info = await this.#sessionInfo(
        nativeSessionId,
        context.target,
        context.signal,
        scoped,
        storedSessionAccess
      );
      if (info === undefined) {
        if (freshContext?.dispatch !== "never_dispatched" || !freshContext.sourceRetired) throw continuityGap();
        const history = await waitFor(scoped.runtime.getSessionMessages(nativeSessionId, {
          dir: scoped.workspaceRoot, limit: 1, offset: 0, includeSystemMessages: true, signal: context.signal
        }), this.#initializationTimeoutMs, context.signal, () => continuityGap());
        if (!Array.isArray(history) || history.length !== 0) throw continuityGap();
        const confirmed = await this.#sessionInfo(nativeSessionId, context.target, context.signal, scoped);
        if (confirmed === undefined) launch = { ...launch, resume: false };
        else assertSessionInfo(confirmed, nativeSessionId, scoped.workspaceRoot, scoped.remote);
      } else if (storedSessionAccess === undefined) {
        assertSessionInfo(info, nativeSessionId, scoped.workspaceRoot, scoped.remote);
        if (!scoped.remote && !context.hostedExecution && launch.runtimePolicy === "standard"
          && this.#runtime === scoped.runtime && ![...this.#sessions.values()].some(runtime => runtime.nativeSessionId === nativeSessionId && !runtime.closed)) {
          const assertCurrent = () => { context.signal.throwIfAborted(); scoped.assertCurrent(); this.#assertBindingContext(binding, context); };
          await repairClaudeStoredTranscript({ profile: this.#nativeMemoryConfigDirectory, workspace: scoped.workspaceRoot, sessionId: nativeSessionId,
            projectDirectoryName: this.#environment["CLAUDE_CODE_PROJECT_DIR_NAME"], assertCurrent }).catch(() => { assertCurrent(); });
        }
      } else {
        assertSessionInfoIdentity(info, nativeSessionId);
      }
    }
    const providerId = launch.providerId ?? context.modelSelection?.providerId;
    const modelId = launch.modelId ?? context.modelSelection?.modelId;
    launch = { ...launch, ...(modelId === undefined ? {} : { modelId }) };
    let managedRoute: ManagedProviderRouteBinding | undefined;
    if (providerId !== undefined && providerId !== PROVIDER_ID) {
      if (!this.#managedProviders?.hasProvider(providerId) || modelId === undefined) throw managedRouteUnavailable();
      let preparingCurrent = true;
      const preparing = this.#managedProviders.prepare({
        backendId: this.id, backendInstanceGeneration: this.#instanceGeneration,
        targetId: context.target.id, sessionId: context.sessionId, sessionGeneration: context.generation,
        providerId, modelId
      }).then((route) => {
        if (!preparingCurrent || context.signal.aborted || this.#disposed) { route.dispose(); throw managedRouteUnavailable(); }
        return route;
      });
      try {
        managedRoute = await waitFor(preparing, this.#initializationTimeoutMs, context.signal, managedRouteUnavailable);
        if (!managedProviderSupport(this.#managedProviders.support).protocols.includes(managedRoute.protocol)
          || (managedRoute.protocol !== "anthropic-messages" && (scoped.remote || context.hostedExecution))
          || managedRoute.providerId !== providerId
          || managedRoute.model.providerId !== providerId || managedRoute.model.modelId !== modelId
          || managedRoute.model.api !== managedRoute.protocol) throw managedRouteUnavailable();
        managedRoute.assertCurrent();
        validateManagedThinkingMap(managedRoute.thinkingLevelMap);
        managedModelLimitEnvironment(managedRoute.model);
        if (launch.effort !== undefined) managedNativeEffort(managedRoute.model, managedRoute.thinkingLevelMap, launch.effort);
      } catch (error) {
        managedRoute?.dispose();
        throw error;
      } finally { preparingCurrent = false; }
    }
    const gate = new AsyncInputGate<ClaudeSdkUserMessage>();
    const abortController = new AbortController();
    let textResources: readonly ClaudeRuntimeTextResource[] | undefined;
    let nativeSkills: NativeSkillSnapshot | undefined;
    let builtinInitializationCurrent: (() => boolean) | undefined;
    try {
      if (!context.hostedExecution && launch.runtimePolicy === "standard" && !scoped.remote && this.#resolveNativeSkills !== undefined) {
        const resourceSignal = AbortSignal.any([context.signal, abortController.signal]);
        const policy = await this.#resolveNativeSkillPolicy?.(context);
        nativeSkills = await snapshotNativeSkills(await this.#resolveNativeSkills(context, resourceSignal), resourceSignal, undefined,
          policy?.mode === "ambient" && !this.#settingSources.includes("project") ? undefined : policy);
      }
      if (!context.hostedExecution && (this.#resolveTextResources !== undefined || nativeSkills?.skills.some(mount => mount.seed.resource.trustedBuiltin))) {
        if (launch.runtimePolicy === "review_read_only") {
          textResources = Object.freeze([]);
        } else {
          const resourceSignal = AbortSignal.any([context.signal, abortController.signal]);
          const seeds = await waitFor(
            Promise.resolve().then(() => this.#resolveTextResources?.(context, resourceSignal) ?? []),
            this.#initializationTimeoutMs,
            resourceSignal,
            () => claudeCodeError(
              "RESOURCE_CATALOG_TIMEOUT",
              "Approved text resources could not be prepared in time.",
              "session_start",
              { retryable: true, recovery: "Restore the managed resource authority and retry this native Session." }
            )
          );
          resourceSignal.throwIfAborted();
          this.#assertUsable();
          this.#assertBackendInstance(context);
          this.#assertBindingContext(binding, context);
          const builtinSeeds = await Promise.all((nativeSkills?.skills ?? []).filter(mount => mount.seed.resource.trustedBuiltin
            && (!nativeSkills?.restrictImplicit || nativeSkills.skillOverrides[mount.seed.resource.name] !== "off")).map(async mount => ({
            id: mount.seed.resource.id, kind: "skill" as const, name: mount.seed.resource.name, revision: mount.seed.resource.revision!, resourceVersion: mount.seed.resource.resourceVersion!,
            content: `Skill base directory: ${JSON.stringify(mount.path)}\nResolve relative references against this exact directory.\n\n${await readFile(mount.filePath, { encoding: "utf8", signal: resourceSignal })}`,
            assertCurrent: () => { nativeSkills!.assertCurrent(); if (builtinInitializationCurrent && !builtinInitializationCurrent()) throw new Error("The native Skill plugin was not acknowledged as loaded."); }
          })));
          textResources = snapshotClaudeTextResources([...seeds, ...builtinSeeds], context.generation, abortController.signal);
        }
      }
    } catch (error) {
      abortController.abort();
      await nativeSkills?.dispose();
      managedRoute?.dispose();
      if (error instanceof JokoError) throw error;
      throw claudeCodeError(
        "RESOURCE_CATALOG_UNAVAILABLE",
        "Approved text resources could not be prepared for this native Session.",
        "session_start",
        { retryable: true, recovery: "Restore the managed resource authority and retry this native Session." }
      );
    }
    let runtime: NativeRuntime | undefined;
    const storedInitialization = storedSessionAccess === undefined ? undefined : deferred<void>();
    // Runtime creation can fail before the explicit initialization wait is
    // installed. Keep rejection observed while preserving the original promise
    // as the authoritative live-cwd proof below.
    void storedInitialization?.promise.catch(() => undefined);
    const accountUsageIdentity = managedRoute === undefined && !scoped.remote && this.#oauthAccount !== undefined
      ? await this.#oauthAccount.readUsageIdentity().catch(() => undefined) : undefined;
    const startedQuery = await this.#createQuery(
      scoped,
      gate,
      abortController,
      nativeSessionId,
      context,
      launch,
      managedRoute,
      storedSessionAccess,
      freshContext,
      (...args) => {
      if (runtime === undefined) {
        return Promise.resolve({ behavior: "deny", message: "The native Session is not ready." });
      }
      return this.#canUseTool(runtime, ...args);
    }, async (input, options) => {
      if (runtime === undefined) return managedAgentError("The native Session is not ready.");
      return this.#runManagedAgent(runtime, undefined, input, options.toolUseId, options.signal);
    }, async (tool, arguments_, options) => {
      if (runtime === undefined) throw new Error("The product MCP Query is not ready.");
      return this.#callProductMcp(runtime, tool, arguments_, options);
    }, nativeSkills, { PreToolUse: [{ hooks: [async (input, toolUseId, options) => {
      if (!runtime) return { continue: false, stopReason: "The originating native runtime is not ready." };
      return this.#nativeToolAuthorizationHook(runtime, input, toolUseId, options.signal);
    }] }] }).catch(async (error: unknown) => { abortController.abort(); await nativeSkills?.dispose(); managedRoute?.dispose(); launch.mcpLease?.release(); throw error; });
    const query = startedQuery.query;
    try {
      runtime = {
        ...(accountUsageIdentity === undefined ? {} : { accountUsageIdentity }),
        ...(launch.mcpLease === undefined ? {} : { mcpLease: launch.mcpLease }),
        productSessionId: context.sessionId,
        ...(managedRoute === undefined ? {} : { managedRoute }),
        ...(startedQuery.managedEffortSnapshot === undefined
          ? {}
          : { managedEffortSnapshot: startedQuery.managedEffortSnapshot }),
        target: context.target,
        binding,
        sessionGeneration: context.generation,
        backendInstanceGeneration: this.#instanceGeneration,
        queryGeneration: this.#nextQueryGeneration++,
        nativeSessionId,
        ...(freshContext === undefined ? {} : { freshContext }),
        ...(storedSessionAccess === undefined ? {} : { storedSessionAccess }),
        ...(storedInitialization === undefined ? {} : { storedInitialization }),
        gate,
        abortController,
        query,
        sdkRuntime: scoped.runtime,
        runtimeWorkspaceRoot: scoped.workspaceRoot,
        remote: scoped.remote,
        assertRuntimeCurrent: scoped.assertCurrent,
        assertRuntimeRetirementCurrent: scoped.assertRetirementCurrent ?? scoped.assertCurrent,
        baseContext: context,
        workingContextWindow: startedQuery.workingContextWindow,
        compactionPct: startedQuery.compactionPct,
        nativeTasks: new ClaudeNativeTaskProjection({
          sessionId: context.sessionId,
          projection: this.#projection,
          now: this.#now
        }),
        managedChildren: new Map(),
        managedChildByToolUseId: new Map(),
        childNativeTaskOwners: new Map(),
        runtimePolicy: launch.runtimePolicy,
        subagentModel: startedQuery.subagentModel,
        nativeMemoryEnabled: startedQuery.nativeMemoryEnabled,
        appendSystemPrompt: launch.appendSystemPrompt,
        textResources,
        nativeSkills,
        // A catalog refresh must not resume the same native Session while its
        // previous tool-bearing process could still be alive.
        ...(launch.requiresConfirmedRetirement || launch.mcpLease !== undefined || (nativeSkills !== undefined && nativeSkills.skills.length > 0)
          ? { requiresConfirmedRetirement: true } : {}),
        capabilities: new Set(),
        pendingPermissions: new Map(),
        resolvedPermissions: new Map(),
        toolNames: new Map(),
        systemFrameUuids: new Set(),
        consumer: Promise.resolve(),
        closed: false,
        externalTermination: false,
        retirementConfirmed: false,
        nativeTaskProjectionEnabled: false,
        systemInitializationConfirmed: false,
        compacting: false,
        steerEnabled: false,
        controlUncertain: false,
        freshSessionCanRestart: !launch.resume,
        modelId: launch.modelId,
        wireModelId: startedQuery.wireModel,
        effort: launch.effort,
        fastMode: false,
        permissionMode: launch.permissionMode,
        planMode: false,
        additionalDirectories: launch.additionalDirectories,
        nativeUsage: new NativeQueryUsage(!launch.resume),
        modelUsageObserver: new NativeModelUsageObserver()
      };
      this.#sessions.set(context.sessionId, runtime);
      this.#idleSessionExits.delete(context.sessionId);
      builtinInitializationCurrent = () => runtime?.initialization?.plugins_applied === true;
    } finally {
      startedQuery.releaseAuthorization();
    }
    runtime.consumer = this.#consume(runtime);
    try {
      const initialization = await waitFor(
        query.initializationResult(),
        this.#initializationTimeoutMs,
        context.signal,
        () => claudeCodeError("NATIVE_INITIALIZATION_TIMEOUT", "Claude Code did not initialize in time.", "session_start", {
          retryable: true,
          stateMayHaveChanged: true,
          recovery: "Inspect native Session availability before retrying."
        })
      );
      if (storedInitialization !== undefined) {
        await waitFor(
          storedInitialization.promise,
          this.#initializationTimeoutMs,
          context.signal,
          () => claudeCodeError(
            "NATIVE_INITIALIZATION_TIMEOUT",
            "Claude Code did not confirm the stored Session workspace in time.",
            "session_start",
            {
              retryable: true,
              stateMayHaveChanged: true,
              recovery: "Keep the product Session blocked and inspect the exact stored Session before retrying."
            }
          )
        );
      }
      this.#assertCurrent(runtime, context, binding);
      runtime.initialization = initialization;
      if (runtime.runtimePolicy === "review_read_only") assertReviewInitialization(initialization);
      this.#observeInitialization(initialization);
      if (runtime.subagentModel !== undefined && (managedRoute === undefined
        ? findModel(initialization.models, runtime.subagentModel, startedQuery.wireSubagentModel) === undefined
        : !this.#managedProviders!.listModels().some((model) => model.providerId === managedRoute.providerId && model.modelId === runtime!.subagentModel))) {
        throw claudeCodeError("SUBAGENT_MODEL_UNAVAILABLE", "The configured subtask model is not in this native Provider catalog.", "session_start", {
          recovery: "Refresh the native model catalog or clear the subtask model default in Settings, then explicitly retry."
        });
      }
      if (managedRoute === undefined && launch.modelId !== undefined
        && findModel(initialization.models, launch.modelId, startedQuery.wireModel) === undefined) {
        throw claudeCodeError("MODEL_UNAVAILABLE", "The requested model is not in the native catalog.", "model", {
          recovery: "Refresh the native model catalog and select an available model."
        });
      }
      if (launch.effort !== undefined) assertEffortSupported(runtime, launch.effort);
      if (launch.fastMode === true) assertFastModeSupported(runtime);
      // This is the acknowledged session selection, not a speed or billing claim.
      // Resume restores the saved selection through the normal Fast control.
      runtime.fastMode = launch.fastMode ?? false;
      const initialFastModeObservation = readFastModeObservation(initialization);
      runtime.fastModeObservation ??= initialFastModeObservation;
      return runtime;
    } catch (error) {
      await this.#retireRuntime(runtime);
      if (error instanceof JokoError) throw error;
      throw claudeCodeError(
        launch.resume ? "NATIVE_SESSION_CONTINUITY_GAP" : "NATIVE_INITIALIZATION_FAILED",
        launch.resume
          ? "The native Session could not be resumed without a continuity gap."
          : "Claude Code could not initialize the native Session.",
        "session_start",
        {
          retryable: !launch.resume,
          stateMayHaveChanged: true,
          recovery: launch.resume
            ? "Keep the product Session blocked and inspect the native Session before retrying."
            : "Inspect the Claude Code installation and retry."
        }
      );
    }
  }

  async #createQuery(
    scoped: ClaudeTargetRuntime,
    gate: AsyncInputGate<ClaudeSdkUserMessage>,
    abortController: AbortController,
    nativeSessionId: string,
    context: AdapterContext,
    launch: {
      readonly resume: boolean;
      readonly providerId?: string;
      readonly modelId?: string;
      readonly effort?: string;
      readonly fastMode?: boolean;
      readonly permissionMode: PermissionMode;
      readonly title?: string;
      readonly appendSystemPrompt?: string;
      readonly additionalDirectories: readonly ApprovedDirectory[];
      readonly runtimePolicy: "standard" | "review_read_only";
      readonly mcpLease?: ClaudeMcpRuntimeLease;
    },
    managedRoute: ManagedProviderRouteBinding | undefined,
    storedSessionAccess: ClaudeSessionStoreSessionAccess | undefined,
    freshContext: ClaudeFreshContextSnapshot | undefined,
    canUseTool: (
      toolName: string,
      input: Readonly<Record<string, unknown>>,
      options: ClaudeCanUseToolOptions
    ) => Promise<ClaudePermissionResult>,
    managedAgentTool: (
      input: ClaudeSdkManagedAgentInput,
      options: { readonly toolUseId: string; readonly signal: AbortSignal }
    ) => Promise<ClaudeSdkManagedAgentResult>,
    productMcpCall: (
      tool: ClaudeMcpTool,
      arguments_: Readonly<Record<string, unknown>>,
      options: { readonly toolUseId: string; readonly signal: AbortSignal; readonly modelCallId?: string }
    ) => Promise<ClaudeMcpCallResult>,
    nativeSkills: NativeSkillSnapshot | undefined,
    nativeToolHooks: ClaudeSdkHooks
  ): Promise<{
    readonly query: ClaudeSdkQuery;
    readonly wireModel: string | undefined;
    readonly wireSubagentModel: string | undefined;
    readonly subagentModel: string | undefined;
    readonly nativeMemoryEnabled: boolean | undefined;
    readonly managedEffortSnapshot: ManagedQueryEffortSnapshot | undefined;
    readonly workingContextWindow: number | undefined;
    readonly compactionPct: number | undefined;
    releaseAuthorization(): void;
  }> {
    let subagentModel: string | undefined;
    try {
      subagentModel = launch.runtimePolicy === "standard" && !context.hostedExecution ? this.#resolveSubagentModel?.(managedRoute?.providerId ?? PROVIDER_ID) : undefined;
    } catch (error) {
      if (error instanceof JokoError) throw error;
      throw claudeCodeError("SUBAGENT_MODEL_DEFAULT_READ_FAILED", "The subtask model setting could not be read.", "session_start", {
        recovery: "Reload the subtask model setting and retry."
      });
    }
    if (subagentModel !== undefined && (typeof subagentModel !== "string" || subagentModel.length === 0 || subagentModel.length > 512
      || /[\s\x00-\x1f\x7f]/u.test(subagentModel))) {
      throw claudeCodeError("SUBAGENT_MODEL_INVALID", "The configured subtask model has an invalid identifier.", "session_start", {
        recovery: "Choose an available subtask model in Settings, then retry."
      });
    }
    const managedEffortSnapshot = launch.runtimePolicy === "standard" && managedRoute !== undefined
      ? managedQueryEffortSnapshot(managedRoute, this.#managedProviders!, launch.effort)
      : undefined;
    // A stored default that this exact Query cannot represent is known to be
    // inapplicable before native startup. Preserve the product setting and let
    // the Query use its native default instead of spawning a request that the
    // route hook would have to deny.
    if (subagentModel !== undefined && managedEffortSnapshot !== undefined
      && !managedEffortSnapshot.nativeByModel.has(subagentModel)) {
      subagentModel = undefined;
    }
    if (subagentModel !== undefined) {
      if (this.#lastCliVersion === undefined && this.#pathToExecutable === undefined) {
        const bundledCliVersion = this.#projection.text(scoped.runtime.bundledCliVersion, 128).trim();
        if (bundledCliVersion.length > 0) this.#lastCliVersion = bundledCliVersion;
      }
      if (this.#lastCliVersion === undefined) await this.describe();
      if (!supportsNativeCliProfile(this.#lastCliVersion)) throw subagentDefaultModelUnavailable();
      this.#assertUsable();
      this.#assertBackendInstance(context);
      context.signal.throwIfAborted();
    }
    let nativeMemoryEnabled: boolean | undefined;
    if (context.privateMemoryDisabled) nativeMemoryEnabled = false;
    else if (!context.hostedExecution && launch.runtimePolicy === "standard" && this.#resolveNativeMemoryEnabled !== undefined) {
      try {
        nativeMemoryEnabled = this.#resolveNativeMemoryEnabled();
      } catch (error) {
        if (error instanceof JokoError) throw error;
        throw claudeCodeError(
          "NATIVE_MEMORY_SETTING_READ_FAILED",
          "The native auto-memory setting could not be read.",
          "session_start",
          { recovery: "Reload Memory settings and retry the native Session." }
        );
      }
      if (typeof nativeMemoryEnabled !== "boolean") {
        throw claudeCodeError(
          "NATIVE_MEMORY_SETTING_INVALID",
          "The native auto-memory setting is invalid.",
          "session_start",
          { recovery: "Restore the native auto-memory setting to its default and retry." }
        );
      }
    }
    let runtimeAuthorization: Awaited<ReturnType<ClaudeCodeOAuthAccount["runtimeAuthorization"]>> = undefined;
    try {
      runtimeAuthorization = managedRoute === undefined ? await this.#oauthAccount?.runtimeAuthorization() : undefined;
      if (managedRoute === undefined && this.#oauthAccount !== undefined && runtimeAuthorization === undefined) {
        throw new Error("A Joko-owned subscription authorization is required for native startup.");
      }
      if (runtimeAuthorization !== undefined && !runtimeAuthorization.isCurrent()) {
        throw new Error("The subscription authorization changed before native startup.");
      }
      scoped.assertCurrent();
      nativeSkills?.assertCurrent();
      const managedLimitEnvironment = managedRoute === undefined
        ? undefined
        : managedEffortSnapshot!.limitEnvironment;
      const providerId = managedRoute?.providerId ?? launch.providerId ?? PROVIDER_ID;
      const workingContextWindow = readClaudeWorkingContext(context, providerId, launch.modelId);
      const compactionPct = modelAutoCompactionThreshold(context, providerId, launch.modelId);
      const resolveWireModel = (candidateId: string | undefined): string | undefined => {
        if (candidateId === undefined) return undefined;
        if (managedRoute !== undefined) {
          const matched = candidateId === managedRoute.model.modelId
            ? managedRoute.model
            : this.#managedProviders?.listModels().find(item => item.providerId === providerId && item.modelId === candidateId);
          const physicalCapacity = Math.max(matched?.contextWindow ?? 0, matched?.contextWindowMax ?? 0);
          return claudeWireModelId(candidateId, physicalCapacity > 0 ? physicalCapacity : undefined);
        }
        const nativeInfo = findModel([...this.#models.values()], candidateId);
        const matched = nativeInfo === undefined ? undefined : providerModel(nativeInfo, this.#projection);
        const estimatedWindow = claudeModelEstimate(candidateId.replace(/^anthropic\//iu, "").replace(/\[1m\]$/iu, ""))?.contextWindow ?? 0;
        const physicalCapacity = Math.max(matched?.contextWindow ?? 0, matched?.contextWindowMax ?? 0, estimatedWindow);
        return claudeWireModelId(candidateId, physicalCapacity > 0 ? physicalCapacity : undefined);
      };
      const wireModel = resolveWireModel(launch.modelId);
      const wireSubagentModel = resolveWireModel(subagentModel);
      const workingEnvironment: Record<string, string> = workingContextWindow === undefined ? {} : {
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(workingContextWindow),
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(workingContextWindow),
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: claudeCompactionPct(workingContextWindow, compactionPct)
      };
      if (workingContextWindow === undefined && compactionPct !== undefined) {
        const managedWindow = Number(managedLimitEnvironment?.["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]);
        workingEnvironment["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"] = claudeCompactionPct(Number.isFinite(managedWindow) ? managedWindow : undefined, compactionPct);
      }
      context.assertExtraDirectoriesCurrent?.(launch.additionalDirectories);
      const query = await scoped.runtime.query({
        prompt: gate,
        options: {
          abortController,
          additionalDirectories: context.hostedExecution ? [] : nativeWritableDirectoryPaths(launch.additionalDirectories),
          allowDangerouslySkipPermissions: launch.runtimePolicy === "standard",
          ...(launch.runtimePolicy === "review_read_only" ? { agents: {} } : {}),
          canUseTool,
          hooks: nativeToolHooks,
          cwd: scoped.workspaceRoot,
          ...(nativeSkills === undefined || nativeSkills.skills.length === 0 ? {} : {
            plugins: [{ type: "local" as const, path: nativeSkills.pluginRoot }]
          }),
          env: {
            ...this.#environment,
            ...runtimeAuthorization?.environment,
            ...(managedRoute === undefined ? {} : await managedQueryEnvironment(
              managedRoute,
              this.#managedProviders!,
              this.#environment,
              managedLimitEnvironment!,
              !context.target.remoteWorkspace && !context.hostedExecution && launch.runtimePolicy === "standard"
                && this.#settingSources.includes("user")
            )),
            CLAUDE_CODE_SUBAGENT_MODEL: wireSubagentModel,
            CLAUDE_CODE_SUBAGENT_MODEL_FORCE: undefined,
            ...workingEnvironment,
            ...(!context.target.remoteWorkspace && !context.hostedExecution && launch.runtimePolicy !== "review_read_only" ? this.#taskShellEnv?.(context) : {}),
            ...(context.hostedExecution ? claudeHostedEnvironment(context.hostedExecution, this.#environment) : {})
          },
          ...(launch.runtimePolicy === "review_read_only"
            ? {
                extraArgs: {
                  "safe-mode": null,
                  "disable-slash-commands": null,
                  "no-chrome": null
                },
                settings: {
                  allowedMcpServers: context.projectSnapshot ? [{ serverName: claudeMcpServerName(SNAPSHOT_SERVER) }]
                    : context.persistentReadOnly === "side_chat" && context.hostedExecution
                    ? [{ serverName: claudeMcpServerName(CLAUDE_HOSTED_EXECUTOR_SERVER) }]
                    : [],
                  autoMemoryEnabled: false,
                  autoDreamEnabled: false,
                  disableAgentView: true,
                  disableAllHooks: true,
                  disableArtifact: true,
                  disableBundledSkills: true,
                  disableClaudeAiConnectors: true,
                  disableRemoteControl: true,
                  disableWorkflows: true,
                  fastMode: false,
                  includeGitInstructions: false,
                  permissions: {
                    additionalDirectories: [],
                    defaultMode: "default",
                    deny: REVIEW_CREDENTIAL_GLOB_PATTERNS.map((pattern) => `Read(${pattern})`),
                    disableBypassPermissionsMode: "disable"
                  }
                }
              }
            : {
                settings: {
                  disableClaudeAiConnectors: true,
                  ...(nativeSkills !== undefined && (nativeSkills.restrictImplicit || Object.keys(nativeSkills.skillOverrides).length > 0)
                    ? { skillOverrides: { ...nativeSkills.skillOverrides } } : {}),
                  // Filesystem settings remain available below, but a native
                  // helper must never replace the Host-owned credential path.
                  // The fixed CLI additionally filters provider-related `env`
                  // keys when CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST is set.
                  apiKeyHelper: "",
                  ...(managedRoute === undefined ? {} : {
                    // Model aliases are part of request authority for a managed
                    // route, so lower-precedence settings cannot remap them.
                    modelOverrides: {},
                    ...(managedEffortSnapshot?.modelSettings === undefined
                      ? {}
                      : { modelSettings: managedEffortSnapshot.modelSettings })
                  }),
                  ...(nativeMemoryEnabled === undefined
                    ? {}
                    : { autoMemoryEnabled: nativeMemoryEnabled, autoDreamEnabled: nativeMemoryEnabled }),
                  ...(managedLimitEnvironment === undefined && workingContextWindow === undefined && compactionPct === undefined
                    ? {}
                    : { env: { ...managedLimitEnvironment, ...workingEnvironment } }),
                  ...(launch.fastMode === undefined ? {} : { fastMode: launch.fastMode }),
                  ...(context.hostedExecution ? claudeHostedSettings(context.hostedExecution) : {})
                }
              }),
          ...(runtimeAuthorization === undefined ? {} : { getOAuthToken: runtimeAuthorization.getOAuthToken }),
          ...(launch.effort === undefined ? {} : managedRoute === undefined
            ? { effort: requiredNativeEffort(launch.effort) }
            : managedEffortSnapshot?.globalEffort === undefined
              ? {}
              : { effort: managedEffortSnapshot.globalEffort }),
          ...(launch.runtimePolicy === "standard" ? { forwardSubagentText: true } : {}),
          ...(launch.runtimePolicy === "standard" && managedRoute !== undefined
            ? { managedAgentTool }
            : {}),
          ...(launch.runtimePolicy === "standard" ? { extraArgs: { "replay-user-messages": null } } : {}),
          includePartialMessages: true,
          mcpTools: context.projectSnapshot || context.hostedExecution || launch.mcpLease ? [...(context.hostedExecution ? createClaudeHostedTools(context.hostedExecution)
            .filter(tool => launch.runtimePolicy !== "review_read_only" || context.persistentReadOnly === "side_chat" && tool.name === "Read") : []), ...((context.projectSnapshot ? SNAPSHOT_TOOLS : launch.mcpLease?.tools)?.map((tool) => ({
            ...tool,
            call: (arguments_: Readonly<Record<string, unknown>>, options: Parameters<typeof productMcpCall>[2]) => productMcpCall(tool, arguments_, options)
          })) ?? [])] : undefined,
          mcpModels: launch.mcpLease?.models?.map(model => ({
            serverId: model.serverId,
            connect: transport => model.connect(transport, call => {
              const tool = launch.mcpLease!.tools.find(tool => tool.serverId === model.serverId && tool.name === call.toolName);
              if (!tool) throw new Error("The model MCP tool is outside its frozen Query catalog.");
              return productMcpCall(tool, call.arguments, { toolUseId: call.toolUseId, signal: call.signal, modelCallId: call.modelCallId });
            })
          })),
          ...(launch.runtimePolicy === "review_read_only"
            ? {
                disallowedTools: context.projectSnapshot ? [...REVIEW_DISALLOWED_TOOLS.filter(tool => tool !== "mcp__*"), ...REVIEW_READ_TOOLS]
                  : context.persistentReadOnly === "side_chat" && context.hostedExecution
                  ? [...REVIEW_DISALLOWED_TOOLS.filter(tool => tool !== "mcp__*"), ...CLAUDE_HOSTED_DISALLOWED_TOOLS] : [...REVIEW_DISALLOWED_TOOLS],
                mcpServers: {},
                skills: []
              }
            : { mcpServers: {}, ...(context.hostedExecution ? { disallowedTools: [...CLAUDE_HOSTED_DISALLOWED_TOOLS] } : {}) }),
          strictMcpConfig: true as const,
          ...(wireModel === undefined ? {} : { model: wireModel }),
          ...(this.#pathToExecutable === undefined ? {} : { pathToClaudeCodeExecutable: this.#pathToExecutable }),
          permissionMode: toSdkPermissionMode(launch.permissionMode),
          persistSession: launch.runtimePolicy !== "review_read_only" || context.persistentReadOnly === "side_chat" || !!context.projectSnapshot,
          ...(storedSessionAccess === undefined ? {} : { sessionStoreAccess: storedSessionAccess }),
          ...(freshContext === undefined ? {} : { freshContextClaim: freshContext }),
          ...(launch.resume ? { resume: nativeSessionId } : { sessionId: nativeSessionId }),
          settingSources: context.hostedExecution || launch.runtimePolicy === "review_read_only" || nativeSkills?.restrictImplicit ? [] : [...this.#settingSources],
          systemPrompt: {
            type: "preset",
            preset: "claude_code",
            ...(context.projectSnapshot ? { append: projectSnapshotInstructions(context, true)! }
              : context.hostedExecution ? { append: claudeHostedPrompt(context.hostedExecution, launch.appendSystemPrompt) }
              : launch.appendSystemPrompt === undefined ? {} : { append: launch.appendSystemPrompt })
          },
          ...(launch.title === undefined || launch.resume ? {} : { title: launch.title }),
          tools: launch.runtimePolicy === "review_read_only"
            ? context.projectSnapshot || context.persistentReadOnly === "side_chat" && context.hostedExecution ? [] : [...REVIEW_READ_TOOLS]
            : context.hostedExecution?.trust === "guest" ? [...CLAUDE_HOSTED_GUEST_TOOLS] : { type: "preset" as const, preset: "claude_code" as const }
        }
      });
      scoped.assertCurrent();
      if (runtimeAuthorization !== undefined && !runtimeAuthorization.isCurrent()) {
        abortController.abort();
        query.close();
        throw new Error("The subscription authorization changed during native startup.");
      }
      return {
        query,
        wireModel,
        wireSubagentModel,
        subagentModel,
        nativeMemoryEnabled,
        managedEffortSnapshot,
        workingContextWindow,
        compactionPct,
        releaseAuthorization: () => runtimeAuthorization?.release()
      };
    } catch (error) {
      runtimeAuthorization?.release();
      throw claudeCodeError("NATIVE_RUNTIME_START_FAILED", "The Claude Code runtime could not start.", "session_start", {
        retryable: true,
        stateMayHaveChanged: runtimeFailureMayHaveChanged(error),
        recovery: "Verify the installed SDK and native CLI, then retry."
      });
    }
  }

  async #consume(runtime: NativeRuntime): Promise<void> {
    try {
      for await (const message of runtime.query) {
        if (!this.#isRuntimeCurrent(runtime)) return;
        await this.#handleMessage(runtime, message);
      }
      if (!runtime.closed) await this.#handleStreamFailure(runtime);
    } catch (error) {
      runtime.storedInitialization?.reject(error);
      if (!runtime.closed) await this.#handleStreamFailure(runtime, error);
    }
  }

  async #handleMessage(runtime: NativeRuntime, message: unknown): Promise<void> {
    if (!this.#isRuntimeCurrent(runtime)) return;
    const envelope = record(message);
    if (envelope === undefined) return;
    const rawNativeSessionId = stringValue(envelope["session_id"]);
    const nativeSessionId = rawNativeSessionId === undefined ? undefined : normalizeNativeSessionId(rawNativeSessionId);
    if (nativeSessionId !== undefined && nativeSessionId !== runtime.nativeSessionId) {
      throw continuityGap();
    }
    const type = stringValue(envelope["type"]);
    const subtype = stringValue(envelope["subtype"]);
    if (type === "system" && subtype === "init") {
      const observedId = nativeSessionId;
      const cliVersion = stringValue(envelope["claude_code_version"]);
      const observedCwd = stringValue(envelope["cwd"]);
      if (observedId === undefined || cliVersion === undefined || observedCwd === undefined) throw continuityGap();
      runtime.assertRuntimeCurrent();
      assertSessionTarget(observedCwd, runtime.runtimeWorkspaceRoot, runtime.remote);
      this.#lastCliVersion = this.#projection.text(cliVersion, 128);
      if (runtime.additionalDirectories.some(directory => directory.access === "read_only")
        && !supportsNativeCliProfile(this.#lastCliVersion)) throw readOnlyExtraDirectoryUnavailable(true);
      if (runtime.subagentModel !== undefined && !supportsNativeCliProfile(this.#lastCliVersion)) {
        throw subagentDefaultModelUnavailable(true);
      }
      runtime.nativeTaskProjectionEnabled = runtime.runtimePolicy === "standard"
        && supportsNativeCliProfile(this.#lastCliVersion);
      runtime.steerEnabled = runtime.runtimePolicy === "standard" && supportsNativeCliProfile(this.#lastCliVersion);
      const observedModel = stringValue(envelope["model"]);
      if (runtime.managedRoute !== undefined) {
        const expectedManagedModel = observedModel === runtime.managedRoute.model.modelId
          || (runtime.wireModelId !== undefined && observedModel === runtime.wireModelId);
        if (!expectedManagedModel) throw managedRouteUnavailable(true);
        runtime.modelId = runtime.managedRoute.model.modelId;
      } else if (observedModel !== undefined) {
        if (runtime.wireModelId !== undefined && observedModel === runtime.wireModelId && runtime.modelId !== undefined) {
          // Retain the selected product model identity when the SDK echoes its [1m] wire spelling.
        } else if (
          runtime.wireModelId?.endsWith("[1m]")
          && /\[1m\]$/iu.test(observedModel)
          && findModel(runtime.initialization?.models ?? [], observedModel) === undefined
          && findModel(runtime.initialization?.models ?? [], observedModel.replace(/\[1m\]$/iu, "")) !== undefined
        ) {
          runtime.modelId = observedModel.replace(/\[1m\]$/iu, "");
        } else {
          runtime.modelId = observedModel;
        }
      }
      if (runtime.managedRoute === undefined) runtime.effort = stringValue(envelope["effort"]) ?? runtime.effort;
      else if (runtime.effort !== undefined && envelope["effort"] !== undefined && runtime.pendingControl === undefined
        && envelope["effort"] !== managedNativeEffort(runtime.managedRoute.model, runtime.managedRoute.thinkingLevelMap, runtime.effort)) {
        throw managedRouteUnavailable(true);
      }
      const observedPermissionMode = stringValue(envelope["permissionMode"]);
      if (runtime.runtimePolicy === "review_read_only" && observedPermissionMode !== "default") {
        throw invalidReviewProfile();
      }
      if (observedPermissionMode === "bypassPermissions") {
        if (runtime.baseContext.hostedExecution) assertHostedExecution(runtime.baseContext.hostedExecution);
        else assertFullAccessTarget("bypassPermissions", runtime.target, "permission");
      }
      observePermissionMode(runtime, observedPermissionMode);
      runtime.systemInitializationConfirmed = true;
      const capabilities = Array.isArray(envelope["capabilities"])
        ? envelope["capabilities"]
        : [];
      runtime.capabilities.clear();
      for (const capability of capabilities) {
        const name = this.#projection.identifier(capability, "");
        if (name.length === 0) continue;
        if (runtime.capabilities.size >= MAX_DESCRIPTOR_ITEMS) throw nativeEventLimit();
        runtime.capabilities.add(name);
      }
      const tools = Array.isArray(envelope["tools"]) ? envelope["tools"] : [];
      if (runtime.runtimePolicy === "review_read_only") assertReviewInitEnvelope(envelope, tools, runtime.baseContext);
      for (const tool of tools) {
        const name = this.#projection.identifier(tool, "");
        if (name.length === 0) continue;
        if (runtime.runtimePolicy === "review_read_only"
          && !readOnlyNativeToolNames(runtime.baseContext).includes(name)) {
          throw invalidReviewProfile();
        }
        if (this.#toolNames.size >= MAX_DESCRIPTOR_ITEMS && !this.#toolNames.has(name)) {
          throw nativeEventLimit();
        }
        this.#toolNames.add(name);
      }
      const apiKeySource = stringValue(envelope["apiKeySource"]);
      if (credentialSourceIsActive(apiKeySource)) this.#authenticationState = "authenticated";
      runtime.storedInitialization?.resolve(undefined);
    }

    const turn = runtime.activeTurn;
    const isTurnInitialization = type === "system" && subtype === "init";
    const explicit = runtime.explicitCompaction;
    if (explicit?.consumed && isTurnInitialization) explicit.initialized = true;
    if (isTurnInitialization && turn !== undefined) {
      turn.nativeIdentityConfirmed = true;
      turn.admission.resolve(undefined);
      await turn.eventsReady.promise;
    }
    if (type === "system" && isNativeTaskSystemSubtype(subtype)) {
      if (runtime.nativeTaskProjectionEnabled) {
        await this.#publishNativeTaskEmissions(
          runtime,
          runtime.nativeTasks.observeSystem(envelope, turn?.context ?? runtime.baseContext, (taskId, toolId) => {
            if (turn?.nativeIdentityConfirmed && this.#isTurnCurrent(runtime, turn) && nativeSessionId === runtime.nativeSessionId) {
              this.#observeManagedChildUsage(runtime, turn, taskId, toolId);
            }
          })
        );
        if (turn !== undefined) await this.#reconcileNativeContinuation(runtime, turn);
      }
      return;
    }
    const parentToolUseId = stringValue(envelope["parent_tool_use_id"]);
    const isChildFrame = parentToolUseId !== undefined && parentToolUseId.length > 0;
    if (isChildFrame) {
      if (turn !== undefined && !turn.nativeIdentityConfirmed) throw continuityGap();
      if (turn !== undefined) turn.childOutputObserved = true;
      if (type === "assistant" && turn !== undefined && this.#isTurnCurrent(runtime, turn)) runtime.nativeUsage.observeAssistant(envelope);
      if (type === "stream_event" && turn !== undefined && this.#isTurnCurrent(runtime, turn)) {
        runtime.nativeUsage.observeStream(envelope, {
          fastMode: nativeRequestFastMode(runtime), requestedAt: () => this.#now(),
          onChildRequest: runtime.nativeTaskProjectionEnabled
            ? (tool, id, prompt, output) => runtime.nativeTasks.observeChildRequest(tool, id, prompt, output)
            : undefined
        });
      }
      if (!runtime.nativeTaskProjectionEnabled || (type === "assistant" && typeof envelope["error"] === "string")) return;
      const emissions = type === "assistant"
        ? runtime.nativeTasks.observeChildAssistant(envelope)
        : type === "user"
          ? runtime.nativeTasks.observeChildUser(envelope)
          : type === "tool_progress"
            ? runtime.nativeTasks.observeChildToolProgress(envelope)
            : [];
      await this.#publishNativeTaskEmissions(runtime, emissions);
      return;
    }
    if (type === "rate_limit_event") {
      if (nativeSessionId === runtime.nativeSessionId && runtime.systemInitializationConfirmed
        && runtime.runtimePolicy === "standard" && !runtime.remote && runtime.managedRoute === undefined) {
        await this.#accountUsage.observeNative(runtime.accountUsageIdentity, PROVIDER_ID, envelope["rate_limit_info"], this.#now())
          .catch(() => undefined);
      }
      return;
    }
    if (type === "system" && (subtype === "status" || subtype === "api_retry" || subtype === "compact_boundary"
      || subtype === "model_refusal_no_fallback")) {
      await this.#handleNativeSystem(runtime, turn, envelope);
      return;
    }
    if (turn === undefined) {
      if (explicit?.consumed && explicit.initialized && nativeSessionId === runtime.nativeSessionId) {
        if (type === "stream_event") {
          runtime.nativeUsage.observeStream(envelope, { fastMode: nativeRequestFastMode(runtime), requestedAt: () => this.#now() });
        } else if (type === "assistant") {
          runtime.nativeUsage.observeAssistant(envelope);
          runtime.modelUsageObserver.observeAssistant(envelope["message"]);
        }
      }
      if (explicit?.consumed && type === "result") {
        if (nativeSessionId !== runtime.nativeSessionId || !explicit.initialized || subtype !== "success" || envelope["is_error"] === true) {
          explicit.completion.reject(nativeCompactionOutcomeUnknown());
          return;
        }
        const output = stringValue(envelope["result"])?.trim();
        if (explicit.boundaryObserved) {
          await this.#emitExplicitCompactionUsage(runtime, explicit, envelope, false);
          explicit.completion.resolve("compacted");
        } else if (output === "Not enough messages to compact." || output === "No messages to compact") {
          if (runtime.compacting && runtime.nativeCompaction !== undefined) {
            runtime.compacting = false;
            runtime.nativeCompaction.completed = true;
            await this.#emitNativeSystem(runtime, undefined, { type: "compaction", compactionId: runtime.nativeCompaction.id,
              state: "no_op", reason: "manual" });
          }
          await this.#emitExplicitCompactionUsage(runtime, explicit, envelope, true);
          explicit.completion.resolve("noop");
        } else {
          explicit.completion.reject(nativeCompactionOutcomeUnknown());
        }
        return;
      }
      if (isTurnInitialization) {
        runtime.fastModeObservation = readFastModeObservation(envelope) ?? runtime.fastModeObservation;
      }
      return;
    }
    // A transport replay can precede init. It cannot establish the CLI/cwd/session
    // initialization fence required by the original prompt's admission.
    if (type === "user" && envelope["isReplay"] === true && !turn.nativeIdentityConfirmed) {
      if (nativeSessionId !== runtime.nativeSessionId || envelope["uuid"] !== turn.userMessageUuid
        || envelope["parent_tool_use_id"] !== null || record(envelope["origin"])?.["kind"] !== "human") {
        throw turnOwnershipGap();
      }
      return;
    }
    const isTurnFrame = type === "stream_event" || type === "assistant" || type === "user"
      || type === "tool_progress" || type === "result";
    if (isTurnFrame && !turn.nativeIdentityConfirmed) throw continuityGap();
    if (!this.#isTurnCurrent(runtime, turn)) return;
    if (isTurnInitialization) await this.#publishFastModeStatus(runtime, turn, envelope);
    if (turn.awaitingNativeContinuation
      && (type === "stream_event" || type === "assistant" || type === "result")) {
      if (turn.stopping || this.#isKnownNativeContinuationPrelude(turn, type, envelope)) return;
      this.#beginNativeContinuationSegment(turn);
    }
    if (isTurnFrame) {
      turn.frameCount += 1;
      if (turn.frameCount > MAX_TURN_FRAMES) throw nativeEventLimit();
    }
    if (type === "stream_event") {
      await this.#handlePartial(runtime, turn, message);
    } else if (type === "assistant") {
      await this.#handleAssistant(runtime, turn, message);
    } else if (type === "user") {
      if (envelope["isReplay"] === true) {
        const uuid = stringValue(envelope["uuid"]);
        const originKind = stringValue(record(envelope["origin"])?.["kind"]);
        if (nativeSessionId !== runtime.nativeSessionId || uuid === undefined
          || envelope["parent_tool_use_id"] !== null) {
          throw turnOwnershipGap();
        }
        if (turn.managedContinuationUuids.has(uuid.toLowerCase())) {
          if (originKind !== undefined && originKind !== "task-notification") throw turnOwnershipGap();
          return;
        }
        if (originKind !== "human") throw turnOwnershipGap();
        const steer = turn.steers.get(uuid);
        if (steer !== undefined) {
          if (!steer.consumed) throw turnOwnershipGap();
          if (!turn.stopping && !steer.cancellation.signal.aborted && this.#matchesContext(runtime, steer.context)) {
            acknowledgeSteer(steer);
          }
        } else if (uuid !== turn.userMessageUuid) throw turnOwnershipGap();
        return;
      }
      await this.#handleUser(runtime, turn, message);
    } else if (type === "tool_progress") {
      await this.#handleToolProgress(runtime, turn, envelope);
    } else if (type === "result") {
      await this.#handleResult(runtime, turn, envelope);
    }
  }

  async #handleNativeSystem(
    runtime: NativeRuntime,
    turn: ActiveTurn | undefined,
    envelope: Readonly<Record<string, unknown>>
  ): Promise<void> {
    const subtype = envelope["subtype"];
    const manualStatusBeforeInit = turn?.manualCompaction === true && turn.inputConsumed && !turn.nativeIdentityConfirmed
      && subtype === "status" && ((!turn.stopping && envelope["status"] === "compacting")
        || (turn.manualCompactionStarted && envelope["status"] === null));
    if (!runtime.systemInitializationConfirmed || envelope["session_id"] !== runtime.nativeSessionId
      || (turn !== undefined && ((!turn.nativeIdentityConfirmed && !manualStatusBeforeInit) || turn.terminalClaimed || !this.#isTurnCurrent(runtime, turn)))) return;
    const uuid = stringValue(envelope["uuid"]);
    if (uuid === undefined || !uuidPattern().test(uuid) || runtime.systemFrameUuids.has(uuid)) return;
    if (manualStatusBeforeInit && turn !== undefined && !turn.manualCompactionStarted) {
      // The locked native command can start compaction before this input's init.
      // Acknowledge that exact consumed input without relaxing subsequent frame identity checks.
      turn.admission.resolve(undefined);
      await turn.eventsReady.promise;
      if (turn.terminalClaimed || !this.#isTurnCurrent(runtime, turn)) return;
    }
    if (subtype === "model_refusal_no_fallback") {
      if (!turn || turn.awaitingNativeContinuation || envelope["parent_agent_id"] != null
        || envelope["parent_tool_use_id"] != null) return;
      const refused = envelope["refused_user_message_uuid"];
      if (refused != null && refused !== turn.userMessageUuid
        && !(typeof refused === "string" && turn.steers.get(refused)?.consumed)) return;
      addBoundedIdentity(runtime.systemFrameUuids, uuid);
      turn.parentRefusal = true;
      return;
    }
    if (subtype === "api_retry") {
      if (turn === undefined) return;
      const attempt = nativeSystemInteger(envelope["attempt"], 0xffff_ffff);
      const maxAttempts = nativeSystemInteger(envelope["max_retries"], 0xffff_ffff);
      const delayMs = nativeSystemInteger(envelope["retry_delay_ms"], 0x7fff_ffff);
      if (attempt === undefined || attempt === 0 || maxAttempts === undefined || maxAttempts < attempt || delayMs === undefined) return;
      addBoundedIdentity(runtime.systemFrameUuids, uuid);
      turn.nativeRetry = { attempt, maxAttempts, delayMs };
      // The SDK owns this retry. Publishing its progress must never offer another prompt.
      await this.#emit(runtime, turn, { type: "retry", state: "waiting", attempt, maxAttempts, delayMs,
        error: { code: "CLAUDE_CODE_API_RETRY", message: "Claude Code is retrying the native request.", phase: "turn",
          retryable: true, stateMayHaveChanged: false, recovery: "Wait for the native retry result." } });
      return;
    }
    if (subtype === "status") {
      const status = envelope["status"];
      if (status !== "compacting" && status !== "requesting" && status !== null) return;
      addBoundedIdentity(runtime.systemFrameUuids, uuid);
      if (status === "compacting") {
        if (turn?.manualCompaction) turn.manualCompactionStarted = true;
        if (runtime.nativeCompaction === undefined || runtime.nativeCompaction.completed) {
          runtime.nativeCompaction = { id: `claude-code.compaction:${uuid}`, completed: false, boundaryObserved: false };
          runtime.contextTokens = undefined;
          runtime.compacting = true;
          await this.#emitNativeSystem(runtime, turn, { type: "compaction", compactionId: runtime.nativeCompaction.id,
            state: "started", reason: "native" });
        }
      } else if (envelope["compact_result"] === "success" || envelope["compact_result"] === "failed") {
        runtime.nativeCompaction ??= { id: `claude-code.compaction:${uuid}`, completed: false, boundaryObserved: false };
        if (!runtime.nativeCompaction.completed) {
          runtime.compacting = false;
          runtime.nativeCompaction.completed = true;
          const failed = envelope["compact_result"] === "failed";
          await this.#emitNativeSystem(runtime, turn, { type: "compaction", compactionId: runtime.nativeCompaction.id,
            state: failed ? "failed" : "completed", reason: "native",
            ...(failed ? { error: { code: "CLAUDE_CODE_COMPACTION_FAILED", message: "Native context compaction failed.",
              phase: "compaction", retryable: false, stateMayHaveChanged: true,
              recovery: "Inspect the exact native Session before sending more input." } } : {}) });
        }
      }
      // A null status alone proves no successful compact boundary. Keep the barrier
      // until the native terminal signal, or retire this Query with an unknown outcome.
      await this.#emitNativeSystem(runtime, turn, { type: "status", key: "claude-code.lifecycle",
        ...(status === null ? {} : { text: status === "compacting" ? "Compacting..." : "Requesting..." }) });
      return;
    }
    const metadata = record(envelope["compact_metadata"]);
    const trigger = metadata?.["trigger"];
    const tokensBefore = nativeSystemInteger(metadata?.["pre_tokens"]);
    const tokensAfter = metadata?.["post_tokens"] === undefined ? undefined : nativeSystemInteger(metadata["post_tokens"]);
    if ((trigger !== "auto" && trigger !== "manual") || tokensBefore === undefined
      || (metadata?.["post_tokens"] !== undefined && tokensAfter === undefined)) return;
    addBoundedIdentity(runtime.systemFrameUuids, uuid);
    if (turn) turn.sawCompactionBoundary = true;
    if (turn?.manualCompaction && trigger === "manual") turn.manualCompactionBoundary = true;
    if (runtime.explicitCompaction?.initialized && trigger === "manual") runtime.explicitCompaction.boundaryObserved = true;
    if (runtime.nativeCompaction === undefined || runtime.nativeCompaction.boundaryObserved) {
      runtime.nativeCompaction = { id: `claude-code.compaction:${uuid}`, completed: false, boundaryObserved: false };
    }
    runtime.nativeCompaction.completed = true;
    runtime.nativeCompaction.boundaryObserved = true;
    runtime.compacting = false;
    runtime.contextTokens = tokensAfter;
    if (runtime.lastUsage !== undefined) {
      const { contextTokens: _previousContextTokens, ...usage } = runtime.lastUsage;
      runtime.lastUsage = { ...usage, ...(tokensAfter === undefined ? {} : { contextTokens: tokensAfter }) };
    }
    await this.#emitNativeSystem(runtime, turn, { type: "compaction", compactionId: runtime.nativeCompaction.id,
      state: "completed", reason: trigger, automatic: trigger === "auto", boundaryEntryId: uuid,
      tokensBefore, ...(tokensAfter === undefined ? {} : { tokensAfter }) });
    await this.#emitNativeSystem(runtime, turn, { type: "status", key: "claude-code.lifecycle" });
  }

  async #emitExplicitCompactionUsage(runtime: NativeRuntime, explicit: ExplicitClaudeCompaction, envelope: Record<string, unknown>, noop: boolean): Promise<void> {
    const accounted = runtime.nativeUsage.observeResult(envelope, noop);
    if (!noop || accounted !== undefined) runtime.modelUsageObserver.observe(envelope["modelUsage"], undefined);
    if (accounted === undefined) return;
    const usage = this.#projection.result(envelope, accounted).usage;
    if (usage === undefined || usage.totalTokens === runtime.lastUsage?.totalTokens && usage.cost === runtime.lastUsage?.cost) return;
    const reported = runtime.contextTokens === undefined ? usage : { ...usage, contextTokens: runtime.contextTokens };
    this.#assertCurrent(runtime, explicit.context, explicit.context.binding);
    explicit.context.signal.throwIfAborted();
    await this.#emitNativeSystem(runtime, undefined, { type: "usage", usage: reported }, explicit.context);
    runtime.lastUsage = reported;
  }

  async #emitNativeSystem(runtime: NativeRuntime, turn: ActiveTurn | undefined, payload: EventPayload, context = runtime.baseContext): Promise<void> {
    if (turn !== undefined) {
      await this.#emit(runtime, turn, payload);
      return;
    }
    if (!this.#isRuntimeCurrent(runtime)) return;
    runtime.assertRuntimeCurrent();
    await context.emit(payload, { namespace: "claude-code", fields: {
      backendInstanceGeneration: runtime.backendInstanceGeneration, queryGeneration: runtime.queryGeneration
    } });
  }

  async #settleNativeRetry(runtime: NativeRuntime, turn: ActiveTurn, state: "succeeded" | "aborted" | "exhausted" | "unknown"): Promise<void> {
    const retry = turn.nativeRetry;
    if (retry === undefined) return;
    delete turn.nativeRetry;
    await this.#emit(runtime, turn, { type: "retry", state, attempt: retry.attempt, maxAttempts: retry.maxAttempts });
  }

  async #handlePartial(runtime: NativeRuntime, turn: ActiveTurn, message: unknown): Promise<void> {
    const envelope = record(message);
    if (stringValue(envelope?.["parent_tool_use_id"]) !== null && envelope?.["parent_tool_use_id"] !== null) return;
    if (record(envelope?.["event"])?.["type"] === "message_start") {
      turn.toolInputs.beginRequest();
      if (turn.proseBeforeTool !== undefined) turn.textStream = undefined;
      await this.#settleNativeRetry(runtime, turn, "succeeded");
    }
    this.#observeParentStream(turn, envelope);
    runtime.nativeUsage.observeStream(envelope, {
      fastMode: nativeRequestFastMode(runtime), requestedAt: () => turn.parentStreamSegment!.startedAt
    });
    const delta = turn.stream.accept(message, this.#projection);
    if (delta === undefined) return;
    if (delta.kind === "text" && delta.delta.length > 0) turn.visibleParentText = true;
    const messageId = turn.parentStreamSegment?.messageId;
    if (turn.textStream === undefined && delta.kind === "text" && messageId !== undefined) {
      turn.textStream = { messageId, blockId: delta.blockId };
    } else if (delta.kind !== "text" || turn.textStream?.blockId !== delta.blockId || turn.textStream?.messageId !== messageId) {
      turn.textStream = null;
    }
    await this.#emit(runtime, turn, delta.kind === "text"
      ? { type: "text_delta", blockId: delta.blockId, delta: delta.delta, contentIndex: delta.contentIndex }
      : { type: "thinking_delta", blockId: delta.blockId, delta: delta.delta, contentIndex: delta.contentIndex });
  }

  async #handleAssistant(runtime: NativeRuntime, turn: ActiveTurn, message: unknown): Promise<void> {
    const envelope = record(message);
    if (envelope?.["parent_tool_use_id"] !== null) return;
    const uuid = stringValue(envelope["uuid"]);
    if (uuid !== undefined && turn.seenFrameUuids.has(uuid)) return;
    if (uuid !== undefined) addBoundedIdentity(turn.seenFrameUuids, uuid);
    await this.#settleNativeRetry(runtime, turn, "succeeded");
    runtime.nativeUsage.observeAssistant(envelope);
    runtime.modelUsageObserver.observeAssistant(envelope["message"]);
    const filtered = turn.toolInputs.assistant(envelope);
    const nativeMessage = record(filtered["message"]);
    const nativeContent = nativeMessage?.["content"];
    if (uuid !== undefined && (filtered === envelope || Array.isArray(nativeContent) && nativeContent.length > 0)) {
      turn.partnerLearningTurn?.observeNativeReply(uuid);
    }
    const error = stringValue(envelope["error"]);
    if (envelope["parent_agent_id"] == null && nativeMessage?.["role"] === "assistant") {
      const stop = nativeMessage["stop_reason"];
      if (isProviderRefusalStop(stop) || isProviderRefusalError({ stop_details: nativeMessage["stop_details"] })) turn.parentRefusal = true;
      else if (error === undefined && (stop === "end_turn" || stop === "stop_sequence")) turn.parentRefusal = false;
    }
    if (error !== undefined && envelope["parent_agent_id"] == null) {
      turn.assistantError = error;
      turn.assistantErrorText = extractClaudeMessageErrorText(envelope["message"]);
      // SDK API failures can be represented as assistant prose. Keep their
      // diagnostics private until the final Result confirms or supersedes them.
      return;
    }
    const nativeMessageId = stringValue(nativeMessage?.["id"]);
    const reportedModel = stringValue(nativeMessage?.["model"]);
    if (error === undefined && typeof envelope["parent_agent_id"] !== "string") {
      turn.responseIdentities.observe(reportedModel && this.#projection.text(reportedModel) === reportedModel ? reportedModel : undefined,
        nativeMessageId && this.#projection.text(nativeMessageId) === nativeMessageId ? nativeMessageId : undefined);
    }
    if (!runtime.remote && runtime.runtimePolicy === "standard" && error === undefined
      && nativeMessageId !== undefined && typeof envelope["parent_agent_id"] !== "string") {
      const contextTokens = nativeAssistantContextTokens(nativeMessage?.["usage"]);
      if (contextTokens !== undefined) runtime.contextTokens = contextTokens;
    }
    if (nativeMessageId !== undefined && !turn.seenParentMessageIds.has(nativeMessageId)) {
      addBoundedIdentity(turn.seenParentMessageIds, nativeMessageId);
      turn.parentAssistantMessages += 1;
    }
    const projected = this.#projection.assistant(filtered);
    appendTurnBlocks(turn, projected.blocks);
    if (typeof envelope["parent_agent_id"] !== "string" && projected.blocks.some(block => block.kind === "text" && block.text.length > 0)) {
      turn.visibleParentText = true;
    }
    // Exact SDK identities attest calls privately. Display redaction can alter
    // both tool names and call IDs and must never decide native authority.
    if (Array.isArray(nativeContent) && typeof envelope["parent_agent_id"] !== "string") {
      turn.lastParentAssistantEmpty = nativeContent.every(value => {
        const block = record(value);
        return block?.["type"] === "thinking" || block?.["type"] === "redacted_thinking"
          || block?.["type"] === "text" && block["text"] === "";
      });
    }
    const entryId = uuid !== undefined && uuidPattern().test(uuid) && error === undefined
      && typeof envelope["parent_agent_id"] !== "string" ? uuid.toLowerCase() : undefined;
    const nativeBlock = Array.isArray(nativeContent) && nativeContent.length === 1 ? record(nativeContent[0]) : undefined;
    const tools = runtime.baseContext.projectSnapshot
      ? envelope["parent_agent_id"] == null && !error && nativeMessage?.["role"] === "assistant" ? SNAPSHOT_TOOLS : undefined
      : runtime.mcpLease?.tools;
    if (tools && Array.isArray(nativeContent)) for (const raw of nativeContent) {
      const block = record(raw), id = stringValue(block?.["id"]), name = stringValue(block?.["name"]), input = record(block?.["input"]);
      if (block?.["type"] !== "tool_use" || !id || !name || !input || id.length > 512 || turn.nativeMcpToolCalls.has(id)
        || !tools.some(tool => name === `mcp__${claudeMcpServerName(tool.serverId)}__${tool.name}`)) continue;
      if (turn.nativeMcpToolCalls.size >= MAX_PENDING_INTERACTIONS) throw nativeEventLimit();
      turn.nativeMcpToolCalls.set(id, { name, input: structuredClone(input), claimed: false });
      turn.mcpRootToolWaiters.get(id)?.resolve(undefined);
    }
    const first = turn.blocks[0];
    const textAssistant = turn.textAssistant;
    const textStream = turn.textStream;
    const toolCall = projected.toolCalls.length === 1 ? projected.toolCalls[0] : undefined;
    if (this.#canObserveOrdinaryProse(runtime, turn) && turn.proseBeforeTool === undefined && !turn.stopping
      && turn.assistantError === undefined && turn.parentStreamMessages === 1 && turn.blocks.length === 2 && first?.kind === "text"
      && textAssistant && textStream && textAssistant.messageId === textStream.messageId && textAssistant.messageId === nativeMessageId
      && entryId !== undefined && entryId !== textAssistant.entryId && nativeBlock?.["type"] === "tool_use" && toolCall !== undefined
      && nativeBlock["id"] === toolCall.callId && nativeBlock["name"] === toolCall.name && turn.nativeMcpToolCalls.has(toolCall.callId)
      && !turn.seenToolStarts.has(toolCall.callId)) {
      // The SDK delivers the standalone text and tool frames in order inside
      // one API message. Finish the text before publishing its following tool.
      if (!await this.#emit(runtime, turn, { type: "message_complete", role: "assistant", blocks: [first], nativeHistory: {} },
        turn.context, {
          [NATIVE_HISTORY_OBSERVED_ASSISTANT_FIELD]: textAssistant.entryId,
          [NATIVE_HISTORY_ASSISTANT_STREAM_FIELD]: textStream.blockId
        })) return;
      turn.proseBeforeTool = { ...textAssistant, callId: toolCall.callId, toolEntryId: entryId };
      turn.textAssistant = undefined;
    } else {
      turn.textAssistant = textAssistant === undefined && entryId !== undefined && nativeMessageId !== undefined
        && nativeBlock?.["type"] === "text" && projected.blocks.length === 1
        && projected.blocks[0]?.kind === "text" && projected.blocks[0].text.trim() !== ""
        ? { entryId, messageId: nativeMessageId } : null;
    }
    for (const tool of projected.toolCalls) {
      if (runtime.toolNames.size >= MAX_SESSION_TOOL_NAMES && !runtime.toolNames.has(tool.callId)) {
        throw nativeEventLimit();
      }
      runtime.toolNames.set(tool.callId, tool.name);
      if (runtime.nativeTaskProjectionEnabled) {
        await this.#publishNativeTaskEmissions(
          runtime,
          runtime.nativeTasks.bindToolScope(turn.context, tool.callId, tool.name)
        );
      }
      if (turn.seenToolStarts.has(tool.callId)) continue;
      addBoundedIdentity(turn.seenToolStarts, tool.callId);
      const boundary = turn.proseBeforeTool;
      const observed = boundary !== undefined && boundary.callId === tool.callId && boundary.toolEntryId === entryId;
      await this.#emit(runtime, turn, {
        type: "tool_start",
        callId: tool.callId,
        name: tool.name,
        input: tool.input,
        ...(observed ? { nativeHistory: { identity: { entryId: boundary.toolEntryId, parentEntryId: boundary.entryId } } } : {})
      }, turn.context, observed ? { [NATIVE_HISTORY_REPLACES_TRANSIENT_FIELD]: true } : undefined);
    }
  }

  async #handleUser(runtime: NativeRuntime, turn: ActiveTurn, message: unknown): Promise<void> {
    const envelope = record(message);
    if (envelope?.["parent_tool_use_id"] !== null) return;
    const uuid = stringValue(envelope["uuid"]);
    if (uuid !== undefined && turn.seenFrameUuids.has(uuid)) return;
    if (uuid !== undefined) addBoundedIdentity(turn.seenFrameUuids, uuid);
    const filtered = turn.toolInputs.user(envelope);
    const projected = this.#projection.user(filtered, (nativeCallId) =>
      turn.nativeMcpToolCalls.get(nativeCallId)?.retainCompleteText === true
        ? Math.min(turn.context.artifactCapacityBytes, MAX_MCP_COMPLETE_TEXT_BYTES) : undefined);
    const nativeContent = record(filtered["message"])?.["content"];
    const localOutput = Array.isArray(nativeContent) && nativeContent.length === 1 ? record(nativeContent[0]) : undefined;
    const localText = typeof nativeContent === "string" ? nativeContent : localOutput?.["type"] === "text" ? localOutput["text"] : undefined;
    if (turn.manualCompaction && localText === "<local-command-stdout>Compaction canceled.</local-command-stdout>") {
      turn.manualCompactionCancellation = true;
    }
    if (Array.isArray(nativeContent)) for (const raw of nativeContent) {
      const block = record(raw), id = stringValue(block?.["tool_use_id"]);
      if (block?.["type"] === "tool_result" && id) turn.nativeMcpToolCalls.delete(id);
    }
    const boundary = turn.proseBeforeTool;
    const nativeBlock = Array.isArray(nativeContent) && nativeContent.length === 1 ? record(nativeContent[0]) : undefined;
    const nativeOutput = nativeBlock?.["content"];
    const inlinePart = Array.isArray(nativeOutput) && nativeOutput.length === 1 ? record(nativeOutput[0]) : undefined;
    const inlineText = typeof nativeOutput === "string" ? nativeOutput : inlinePart?.["type"] === "text" ? inlinePart["text"] : undefined;
    const resultEntryId = uuid !== undefined && uuidPattern().test(uuid) && typeof envelope["parent_agent_id"] !== "string"
      ? uuid.toLowerCase() : undefined;
    for (const result of projected.toolResults) {
      if (runtime.nativeTaskProjectionEnabled) runtime.nativeTasks.completeToolScope(result.callId);
      if (turn.seenToolResults.has(result.callId)) continue;
      addBoundedIdentity(turn.seenToolResults, result.callId);
      appendTurnBlocks(turn, [result.block]);
      const completeText = result.readCompleteText?.();
      const artifact = completeText === undefined ? undefined : await this.#storeCompleteMcpToolOutput(runtime, turn, completeText);
      const observed = boundary !== undefined && boundary.callId === result.callId && nativeBlock?.["tool_use_id"] === result.callId
        && resultEntryId !== undefined && !result.isError && result.output.trim() !== "" && result.output === inlineText && artifact === undefined;
      if (observed) boundary.resultEntryId = resultEntryId;
      await this.#emit(runtime, turn, {
        type: "tool_result",
        callId: result.callId,
        name: runtime.toolNames.get(result.callId) ?? "Tool",
        output: result.output,
        isError: result.isError,
        ...(artifact === undefined ? {} : { artifact }),
        ...(observed ? { nativeHistory: { identity: { entryId: resultEntryId, parentEntryId: boundary.toolEntryId } } } : {})
      }, turn.context, observed ? { [NATIVE_HISTORY_REPLACES_TRANSIENT_FIELD]: true } : undefined);
    }
  }

  async #storeCompleteMcpToolOutput(runtime: NativeRuntime, turn: ActiveTurn, text: string): Promise<BlobRef | undefined> {
    const assertCurrent = async (): Promise<void> => {
      turn.context.signal.throwIfAborted();
      turn.mcpCallCancellation.signal.throwIfAborted();
      if (!this.#isTurnCurrent(runtime, turn) || turn.stopping || turn.terminalClaimed) {
        throw new Error("The original MCP tool turn is no longer active.");
      }
      turn.context.nativeToolAuthorization?.assertCurrent();
    };
    let directory: string | undefined;
    try {
      await assertCurrent();
      directory = await mkdtemp(join(tmpdir(), "joko-claude-tool-output-"));
      const fileName = "mcp-tool-output.txt";
      const path = join(directory, fileName);
      const bytes = Buffer.from(text, "utf8");
      const handle = await open(path, "wx+", 0o600);
      try {
        await handle.writeFile(bytes);
        await assertCurrent();
        return await turn.context.storeArtifact(path, {
          fileName, mimeType: "text/plain",
          openFile: { handle, expectedSize: bytes.byteLength, assertCurrent }
        });
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      if (!turn.stopping && !turn.context.signal.aborted && !turn.mcpCallCancellation.signal.aborted) {
        await this.#emit(runtime, turn, { type: "error", terminal: false, error: {
          code: "CLAUDE_MCP_COMPLETE_OUTPUT_UNAVAILABLE", message: "The complete MCP result file could not be saved.",
          phase: "stream", retryable: false, stateMayHaveChanged: false,
          recovery: "Review the inline MCP result in this turn."
        } });
      }
      return undefined;
    } finally {
      if (directory !== undefined) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async #handleToolProgress(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    envelope: Readonly<Record<string, unknown>>
  ): Promise<void> {
    if (turn.toolInputs.ignored(envelope["tool_use_id"])) return;
    const callId = this.#projection.identifier(envelope["tool_use_id"], "unknown-tool");
    const name = this.#projection.identifier(
      envelope["tool_name"],
      runtime.toolNames.get(callId) ?? "Tool"
    );
    const seconds = finite(envelope["elapsed_time_seconds"]);
    if (seconds === undefined) return;
    const boundary = turn.proseBeforeTool;
    const observed = boundary !== undefined && envelope["parent_tool_use_id"] === null
      && envelope["tool_use_id"] === boundary.callId;
    await this.#emit(runtime, turn, {
      type: "tool_update",
      callId,
      name,
      outputMode: "replace",
      output: `Running for ${Math.max(0, Math.floor(seconds))} seconds.`,
      ...(observed ? { nativeHistory: { identity: { entryId: boundary.toolEntryId, parentEntryId: boundary.entryId } } } : {})
    }, turn.context, observed ? { [NATIVE_HISTORY_REPLACES_TRANSIENT_FIELD]: true } : undefined);
  }

  #canObserveOrdinaryProse(runtime: NativeRuntime, turn: ActiveTurn): boolean {
    return runtime.runtimePolicy === "standard" && !runtime.remote && turn.context.hostedExecution === undefined
      && turn.partnerLearningTurn === undefined && !turn.nativeContinuationSegment && !turn.childOutputObserved
      && turn.steers.size === 0 && turn.pendingContinuationTaskIds.size === 0 && this.#rootWakeTaskIds(runtime).length === 0;
  }

  #observeManagedChildUsage(runtime: NativeRuntime, turn: ActiveTurn, taskId: string, toolId: string): void {
    for (const receipt of turn.providerLease?.claudeChildRequests?.(runtime.nativeSessionId, taskId) ?? []) {
      if (runtime.nativeUsage.observeManagedChild(toolId, receipt)) {
        runtime.nativeTasks.observeChildRequest(toolId, receipt.requestId, receipt.totalTokens - receipt.outputTokens, receipt.outputTokens);
      }
    }
  }

  async #handleResult(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    envelope: Readonly<Record<string, unknown>>
  ): Promise<void> {
    if (!this.#isTurnCurrent(runtime, turn)) return;
    if (turn.interruptConfirmation !== undefined) {
      await turn.interruptConfirmation.promise;
      if (!this.#isTurnCurrent(runtime, turn)) return;
    }
    assertResultOwnership(envelope, turn);
    if (turn.terminalClaimed) return;
    const uuid = stringValue(envelope["uuid"]);
    if (uuid !== undefined) {
      if (turn.seenFrameUuids.has(uuid)) return;
      addBoundedIdentity(turn.seenFrameUuids, uuid);
    }
    // Claim the foreground result before any awaited publication or preparation can enqueue a steer.
    const stopRequested = turn.stopping || turn.interruptConfirmation !== undefined || turn.context.signal.aborted;
    turn.stopping = true;
    turn.mcpCallCancellation.abort();
    for (const steer of turn.steers.values()) {
      if (!steer.consumed) steer.cancellation.abort(steerNotActive());
    }
    if (runtime.runtimePolicy === "review_read_only") assertReviewFastModeDisabled(envelope["fast_mode_state"]);
    await this.#publishFastModeStatus(runtime, turn, envelope);
    if (!this.#isTurnCurrent(runtime, turn) || turn.terminalClaimed) return;
    await this.#projectPermissionDenials(runtime, turn, envelope["permission_denials"]);
    if (!this.#isTurnCurrent(runtime, turn) || turn.terminalClaimed) return;
    const parentAgentId = envelope["parent_agent_id"], parentToolUseId = envelope["parent_tool_use_id"];
    const nativeOutput = stringValue(envelope["result"])?.trim();
    const failedResult = envelope["is_error"] === true || envelope["subtype"] !== "success";
    const provisionalRefusal = turn.assistantError !== undefined && isProviderRefusalError(turn.assistantErrorText);
    const recovered = !failedResult && !!nativeOutput
      && (provisionalRefusal || isClaudeModelDenial(turn.assistantErrorText))
      && !isProviderRefusalError(nativeOutput) && !isClaudeModelDenial(nativeOutput);
    const refusal = parentAgentId == null && parentToolUseId == null
      && (turn.parentRefusal || isProviderRefusalStop(envelope["stop_reason"])
        || (provisionalRefusal && !recovered)
        || (failedResult && (isProviderRefusalError(nativeOutput) || isProviderRefusalError(envelope["error"])
          || (Array.isArray(envelope["errors"]) && envelope["errors"].slice(0, 16).some(isProviderRefusalError)))));
    const ordinaryReply = !stopRequested && !turn.manualCompaction && !turn.sawCompactionBoundary && !refusal && turn.steers.size === 0;
    const apiObserved = turn.parentStreamMessages > 0 || turn.parentAssistantMessages > 0;
    const emptyBody = !turn.visibleParentText && !envelope["result"] && apiObserved && !turn.seenToolStarts.size
      && !turn.parentStreamUsage.totalTokens && envelope["subtype"] === "success" && !envelope["is_error"] && !turn.assistantError;
    // Background children may report their terminal notification after the foreground Result.
    if (!stopRequested && turn.nativeIdentityConfirmed && turn.providerLease?.claudeChildRequests
      && envelope["session_id"] === runtime.nativeSessionId) {
      runtime.nativeTasks.visitUnsettledChildren(turn.operationId, (taskId, toolId) =>
        this.#observeManagedChildUsage(runtime, turn, taskId, toolId));
    }
    const projected = this.#projection.result(envelope, runtime.nativeUsage.observeResult(envelope, ordinaryReply && emptyBody),
      recovered ? undefined : turn.assistantError, recovered ? undefined : turn.assistantErrorText);
    const stoppedManualCompaction = turn.manualCompaction && !turn.manualCompactionBoundary && turn.interruptConfirmation !== undefined
      && (turn.manualCompactionCancellation || nativeOutput === "Compaction canceled."
        || nativeOutput === "<local-command-stdout>Compaction canceled.</local-command-stdout>");
    let result = stoppedManualCompaction && projected.outcome === "completed" ? { ...projected, outcome: "aborted" as const } : projected;
    const parentProse = turn.blocks.filter(block => block.kind === "text").map(block => block.text).join("");
    const visibleParent = turn.visibleParentText === true || parentProse.length > 0 || (result.fallbackText?.length ?? 0) > 0;
    if (ordinaryReply) result = turn.toolInputs.result(result, visibleParent);
    const canObserveEmptyReply = result.outcome === "completed" && ordinaryReply;
    const emptyParent = canObserveEmptyReply && !visibleParent && turn.lastParentAssistantEmpty === true;
    const metered = projected.usage;
    const previous = runtime.lastUsage;
    const knownZero = metered?.nativeAccounting?.tokensComplete === true
      && metered.totalTokens === (previous?.nativeAccounting?.sourceId === metered.nativeAccounting.sourceId ? previous.totalTokens : 0);
    const counters = record(envelope["usage"]);
    const explicitlyZero = counters?.["input_tokens"] === 0 && counters["output_tokens"] === 0
      && (counters["cache_read_input_tokens"] ?? 0) === 0 && (counters["cache_creation_input_tokens"] ?? 0) === 0;
    if (refusal && result.outcome !== "aborted" && !stopRequested) {
      result = { ...projected, outcome: "failed", error: { code: "CONTENT_POLICY", phase: "stream", retryable: false, stateMayHaveChanged: true,
        message: "The model provider declined this response.", recovery: "Review the provider response before sending a new request." } };
    } else if (canObserveEmptyReply && !visibleParent && emptyBody
      && (knownZero || !metered && explicitlyZero)) {
      result = { ...projected, outcome: "failed", error: { code: "CLAUDE_CODE_EMPTY_RESPONSE",
        message: "The model returned an empty response with no token usage.", phase: "stream", retryable: false, stateMayHaveChanged: true,
        recovery: "Review the task and send a new input to retry." } };
    }
    if (stoppedManualCompaction && runtime.compacting && runtime.nativeCompaction !== undefined) {
      runtime.compacting = false;
      runtime.nativeCompaction.completed = true;
      await this.#emitNativeSystem(runtime, turn, { type: "compaction", compactionId: runtime.nativeCompaction.id,
        state: "aborted", reason: "manual" });
    }
    await this.#settleNativeRetry(runtime, turn,
      result.outcome === "completed" ? "succeeded" : result.outcome === "aborted" ? "aborted" : "exhausted");
    await this.#emit(runtime, turn, { type: "status", key: "claude-code.lifecycle" });
    const consumedIds = resultInputIdentities(envelope, turn);
    const interrupted = turn.interruptConfirmation?.settled() === true && result.outcome === "aborted";
    for (const [inputId, steer] of turn.steers) {
      if (!steer.consumed) continue;
      if (!steer.resultConfirmed && !consumedIds.has(inputId) && !interrupted) throw steerOutcomeUnknown();
      steer.resultConfirmed = true;
      if (consumedIds.has(inputId) && !steer.cancellation.signal.aborted) acknowledgeSteer(steer);
    }
    const queuedCount = envelope["queued_turn_count"];
    if (queuedCount !== undefined && (!Number.isSafeInteger(queuedCount) || (queuedCount as number) !== 0)) {
      throw steerOutcomeUnknown();
    }
    const appliedContextWindow = runtime.managedRoute === undefined
      ? undefined
      : managedModelLimit(runtime.managedRoute.model.contextWindow, "context window");
    const observedUsage = appliedContextWindow === undefined || result.usage === undefined
      ? result.usage
      : { ...result.usage, contextWindow: appliedContextWindow };
    const usage = observedUsage === undefined || runtime.contextTokens === undefined
      ? observedUsage
      : { ...observedUsage, contextTokens: runtime.contextTokens };
    if (runtime.compacting) {
      if (usage !== undefined) await this.#emit(runtime, turn, { type: "usage", usage });
      throw nativeCompactionOutcomeUnknown();
    }
    if (result.outcome === "completed" && result.error === undefined && !stopRequested && !failedResult
      && !refusal && !turn.manualCompaction && turn.nativeIdentityConfirmed && this.#isTurnCurrent(runtime, turn)
      && envelope["session_id"] === runtime.nativeSessionId && runtime.systemInitializationConfirmed
      && runtime.runtimePolicy === "standard" && !runtime.remote && runtime.managedRoute === undefined) {
      this.#accountUsage.markActivity(runtime.accountUsageIdentity);
    }
    if (result.error?.code !== "CLAUDE_CODE_EMPTY_RESPONSE") runtime.lastUsage = usage;
    // Keep already observed prose, but never turn a refusal's Result diagnostic into an answer.
    if (!refusal && result.fallbackText && result.fallbackText.startsWith(parentProse) && result.fallbackText.length > parentProse.length) {
      appendTurnBlocks(turn, [{ kind: "text", text: result.fallbackText.slice(parentProse.length) }]);
    }
    const generation = this.#generationProjection(turn, result.messageUsage, result.durationMs);
    const duration = generation.durationMs;
    const generationTiming = duration === undefined ? {}
      : generation.reliable && Number.isSafeInteger(duration) && duration > 0
        ? { generationDurationMs: duration, generationReliable: true } : { generationReliable: false };
    const observedSubstitution = runtime.modelUsageObserver.observe(envelope["modelUsage"], turn.selectedModelId);
    const modelSubstitution = observedSubstitution === undefined ? undefined : {
      selectedModelId: this.#projection.text(observedSubstitution.selectedModelId),
      actualModelId: this.#projection.text(observedSubstitution.actualModelId)
    };
    const textStream = turn.textStream;
    const boundary = turn.proseBeforeTool;
    const ordinaryText = result.outcome === "completed" && result.error === undefined && this.#canObserveOrdinaryProse(runtime, turn)
      && turn.parentStreamSegment === undefined && turn.textAssistant && textStream
      && textStream.messageId === turn.textAssistant.messageId;
    const [, call, receipt, afterTool] = turn.blocks;
    const ordinaryToolReply = ordinaryText && boundary?.resultEntryId !== undefined && turn.parentStreamMessages === 2
      && turn.blocks.length === 4 && call?.kind === "tool_call" && call.callId === boundary.callId
      && receipt?.kind === "tool_result" && receipt.callId === boundary.callId && afterTool?.kind === "text"
      && textStream?.messageId !== boundary.messageId;
    const blocks = turn.blocks.slice(ordinaryToolReply ? 3 : boundary === undefined ? 0 : 1);
    // The Host confirms the exact SDK entry before adopting either live row.
    const textObservation = ordinaryText && turn.textAssistant && textStream && (ordinaryToolReply
      || (boundary === undefined && turn.parentStreamMessages === 1 && blocks.length === 1 && blocks[0]?.kind === "text"))
      ? { entryId: turn.textAssistant.entryId, blockId: textStream.blockId }
      : undefined;
    if (blocks.length > 0) {
      await this.#emit(runtime, turn, {
        type: "message_complete",
        role: "assistant",
        blocks,
        usage: generation.usage,
        ...(textObservation === undefined ? {} : { nativeHistory: {} }),
        ...(modelSubstitution === undefined ? {} : { modelSubstitution }),
        ...generationTiming
      }, turn.context, { ...turn.responseIdentities.metadata(), ...(textObservation === undefined ? {} : {
        [NATIVE_HISTORY_OBSERVED_ASSISTANT_FIELD]: textObservation.entryId,
        [NATIVE_HISTORY_ASSISTANT_STREAM_FIELD]: textObservation.blockId,
        ...(ordinaryToolReply && boundary?.resultEntryId !== undefined
          ? { [NATIVE_HISTORY_ASSISTANT_TOOL_RESULT_FIELD]: boundary.resultEntryId } : {})
      }) });
      if (!this.#isTurnCurrent(runtime, turn) || turn.terminalClaimed) return;
    }
    if (usage !== undefined) await this.#emit(runtime, turn, { type: "usage", usage });
    if (!this.#isTurnCurrent(runtime, turn) || turn.terminalClaimed) return;
    if (result.error !== undefined) {
      if (result.error.code === "CLAUDE_CODE_AUTHENTICATION_FAILED") {
        this.#authenticationState = "signed_out";
      }
      await this.#emit(runtime, turn, { type: "error", error: result.error, terminal: true });
      if (!this.#isTurnCurrent(runtime, turn) || turn.terminalClaimed) return;
    } else if (result.outcome === "completed") {
      if (this.#authenticationState !== "not_required") this.#authenticationState = "authenticated";
    }
    const wakeTaskIds = turn.interruptConfirmation === undefined && result.error === undefined
      && result.outcome === "completed"
      && runtime.nativeTaskProjectionEnabled
      ? [...new Set([
          ...this.#rootWakeTaskIds(runtime),
          ...turn.pendingContinuationTaskIds
        ])]
      : [];
    if (wakeTaskIds.length > 0) {
      await this.#awaitNativeContinuation(runtime, turn, wakeTaskIds);
      return;
    }
    turn.terminalClaimed = true;
    turn.mcpCallCancellation.abort();
    await this.#settleSteers(runtime, turn, result.outcome, result.error);
    const restoration = this.#releaseManagedTurnLeases(runtime, turn, true);
    if (restoration !== undefined) await restoration;
    const nativeReply = result.outcome !== "completed" || !canObserveEmptyReply ? undefined : visibleParent ? "visible" : emptyParent ? "empty" : undefined;
    await this.#emit(runtime, turn, { type: "done", outcome: result.outcome }, turn.context, nativeReply ? { nativeReply } : undefined);
    if (this.#isTurnCurrent(runtime, turn)) {
      this.#clearNativeContinuation(turn);
      runtime.activeTurn = undefined;
    }
  }

  async #awaitNativeContinuation(runtime: NativeRuntime, turn: ActiveTurn, rawTaskIds: readonly string[]): Promise<void> {
    this.#clearNativeContinuationTimer(turn);
    turn.awaitingNativeContinuation = true;
    // The foreground result is only an intermediate provider boundary while
    // an SDK wake task owns an automatic continuation. Keep both parent and
    // delegated route leases current across that gap.
    turn.mcpCallCancellation = new AbortController();
    turn.stopping = false;
    turn.continuationTaskIds.clear();
    for (const rawTaskId of rawTaskIds) addBoundedIdentity(turn.continuationTaskIds, rawTaskId);
    turn.pendingContinuationTaskIds.clear();
    this.#pumpManagedNotifications(runtime, turn);
    await this.#reconcileNativeContinuation(runtime, turn);
  }

  #beginNativeContinuationSegment(turn: ActiveTurn): void {
    this.#clearNativeContinuationTimer(turn);
    turn.awaitingNativeContinuation = false;
    turn.nativeContinuationSegment = true;
    turn.managedNotificationDispatched = false;
    turn.continuationTaskIds.clear();
    turn.pendingContinuationTaskIds.clear();
    for (const notification of turn.managedNotifications.values()) {
      if (!notification.delivered) addBoundedIdentity(turn.pendingContinuationTaskIds, notification.rawTaskId);
    }
    turn.blocks.splice(0);
    turn.stream.reset();
    turn.toolInputs = new LiveToolInputs(MAX_TURN_IDENTITIES);
    turn.textStream = undefined;
    turn.textAssistant = undefined;
    turn.proseBeforeTool = undefined;
    turn.assistantError = undefined;
    turn.assistantErrorText = undefined;
    turn.lastParentAssistantEmpty = undefined;
    turn.parentRefusal = undefined;
    turn.childOutputObserved = false;
    turn.parentAssistantMessages = 0;
    turn.parentStreamMessages = 0;
    turn.parentGenerationDurationMs = 0;
    turn.parentGenerationReliable = true;
    turn.parentStreamUsage = emptyUsage();
    turn.parentStreamSegment = undefined;
  }

  #isKnownNativeContinuationPrelude(
    turn: ActiveTurn,
    type: string | undefined,
    envelope: Readonly<Record<string, unknown>>
  ): boolean {
    const uuid = stringValue(envelope["uuid"]);
    if (uuid !== undefined && turn.seenFrameUuids.has(uuid)) return true;
    if (type !== "assistant") return false;
    const messageId = stringValue(record(envelope["message"])?.["id"]);
    return messageId !== undefined && turn.seenParentMessageIds.has(messageId);
  }

  async #reconcileNativeContinuation(runtime: NativeRuntime, turn: ActiveTurn): Promise<void> {
    if (!this.#isTurnCurrent(runtime, turn) || !turn.awaitingNativeContinuation || turn.stopping
      || turn.continuationTaskIds.size === 0) return;
    for (const rawTaskId of this.#rootWakeTaskIds(runtime)) {
      addBoundedIdentity(turn.continuationTaskIds, rawTaskId);
    }
    const states = [...turn.continuationTaskIds].map((rawTaskId) => runtime.nativeTasks.taskState(rawTaskId));
    if (states.some((state) => state === undefined || state === "queued" || state === "running")) {
      this.#clearNativeContinuationTimer(turn);
      return;
    }
    if (states.every((state) => state === "stopped")) {
      await this.#settleNativeContinuation(runtime, turn, "completed");
      return;
    }
    this.#armNativeContinuationGrace(runtime, turn);
  }

  #armNativeContinuationGrace(runtime: NativeRuntime, turn: ActiveTurn): void {
    if (turn.continuationTimer !== undefined) return;
    turn.continuationTimer = setTimeout(() => {
      turn.continuationTimer = undefined;
      void this.#settleNativeContinuation(runtime, turn, "completed")
        .catch((error: unknown) => this.#handleStreamFailure(runtime, error));
    }, this.#nativeContinuationGraceMs);
    turn.continuationTimer.unref?.();
  }

  async #settleNativeContinuation(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    outcome: "completed" | "aborted"
  ): Promise<void> {
    if (!this.#isTurnCurrent(runtime, turn) || !turn.awaitingNativeContinuation || turn.terminalClaimed
      || (outcome === "completed" && turn.stopping)) return;
    turn.terminalClaimed = true;
    turn.mcpCallCancellation.abort();
    this.#clearNativeContinuation(turn);
    const restoration = this.#releaseManagedTurnLeases(runtime, turn, true);
    if (restoration !== undefined) await restoration;
    await this.#settleSteers(runtime, turn, outcome);
    await this.#emit(runtime, turn, { type: "done", outcome });
    if (this.#isTurnCurrent(runtime, turn)) runtime.activeTurn = undefined;
  }

  #clearNativeContinuationTimer(turn: ActiveTurn): void {
    if (turn.continuationTimer === undefined) return;
    clearTimeout(turn.continuationTimer);
    turn.continuationTimer = undefined;
  }

  #clearNativeContinuation(turn: ActiveTurn): void {
    this.#clearNativeContinuationTimer(turn);
    turn.awaitingNativeContinuation = false;
    turn.continuationTaskIds.clear();
    turn.pendingContinuationTaskIds.clear();
    turn.stream.reset();
  }

  async #projectPermissionDenials(runtime: NativeRuntime, turn: ActiveTurn, rawDenials: unknown): Promise<void> {
    if (!Array.isArray(rawDenials)) return;
    if (rawDenials.length > MAX_TURN_BLOCKS) throw nativeEventLimit();
    for (const rawDenial of rawDenials) {
      const denial = record(rawDenial);
      if (denial === undefined || turn.toolInputs.ignored(denial["tool_use_id"]) || isUnparsedToolInput(denial["tool_input"])) continue;
      const callId = this.#projection.identifier(denial["tool_use_id"], "denied-tool");
      const name = this.#projection.identifier(denial["tool_name"], "Tool");
      if (!turn.seenToolStarts.has(callId)) {
        addBoundedIdentity(turn.seenToolStarts, callId);
        if (runtime.toolNames.size >= MAX_SESSION_TOOL_NAMES && !runtime.toolNames.has(callId)) {
          throw nativeEventLimit();
        }
        runtime.toolNames.set(callId, name);
        const input = this.#projection.json(denial["tool_input"] ?? {});
        appendTurnBlocks(turn, [{ kind: "tool_call", callId, name, input }]);
        await this.#emit(runtime, turn, { type: "tool_start", callId, name, input });
      }
      if (turn.seenToolResults.has(callId)) continue;
      addBoundedIdentity(turn.seenToolResults, callId);
      const output = "Permission was denied.";
      appendTurnBlocks(turn, [{ kind: "tool_result", callId, output, isError: true }]);
      await this.#emit(runtime, turn, { type: "tool_result", callId, name, output, isError: true });
    }
  }

  async #handleStreamFailure(runtime: NativeRuntime, cause?: unknown): Promise<void> {
    const turn = runtime.activeTurn;
    const idleLocalExit = turn === undefined && runtime.initialization !== undefined
      && !runtime.remote && runtime.runtimePolicy === "standard" && runtime.baseContext.hostedExecution === undefined
      && runtime.inputPreparation === undefined && runtime.pendingControl === undefined && !runtime.compacting;
    let pendingAdmissionFailure: unknown;
    const publicError: PublicError = cause instanceof JokoError
      ? cause.publicError
      : cause instanceof ProjectionLimitError
        ? nativeEventLimit().publicError
        : {
            code: "CLAUDE_CODE_STREAM_ENDED",
            message: "The native event stream ended before an authoritative Result.",
            phase: "turn",
            retryable: true,
            stateMayHaveChanged: true,
            recovery: "Inspect the native Session before retrying the turn."
          };
    try {
      if (turn !== undefined) {
        turn.stopping = true;
        for (const steer of turn.steers.values()) {
          if (!steer.accepted) {
            steer.admission.reject(dispatchError("Native same-turn input admission could not be confirmed.", steer.consumed));
            steer.cancellation.abort(cause);
          }
        }
        const admissionError = claudeCodeError(
          "NATIVE_DISPATCH_UNKNOWN",
          "Native dispatch admission could not be confirmed.",
          "dispatch",
          {
            retryable: true,
            stateMayHaveChanged: turn.inputConsumed,
            recovery: "Inspect the native Session before retrying."
          }
        );
        if (!turn.admission.settled()) {
          // Once the SDK input gate consumed the user message, a later stream
          // error cannot prove that native state is unchanged. Preserve a
          // specific pre-consumption failure, but never let its false-state
          // classification release the durable unknown-dispatch fence.
          pendingAdmissionFailure = turn.inputConsumed
            ? admissionError
            : cause instanceof JokoError ? cause : admissionError;
          turn.admission.reject(pendingAdmissionFailure);
        } else if (this.#isTurnCurrent(runtime, turn) && !turn.terminalClaimed) {
          turn.terminalClaimed = true;
          await turn.eventsReady.promise;
          await this.#settleNativeRetry(runtime, turn, "unknown");
          await this.#settleSteers(runtime, turn, "failed", publicError);
          if (turn.nativeIdentityConfirmed && !(cause instanceof JokoError) && !(cause instanceof ProjectionLimitError)) {
            for (const { blockId, delta, contentIndex } of turn.stream.interruptedPlainText(this.#projection)) {
              await this.#emit(runtime, turn, { type: "text_delta", blockId, delta, contentIndex });
            }
          }
          await this.#emit(runtime, turn, { type: "error", error: publicError, terminal: true });
          await this.#emit(runtime, turn, { type: "done", outcome: "failed" });
        }
      }
    } catch {
      // The runtime fence and teardown remain authoritative if Host emission fails.
    } finally {
      if (idleLocalExit) runtime.requiresConfirmedRetirement = true;
      try { await this.#retireRuntime(runtime, false, publicError, undefined, pendingAdmissionFailure); }
      catch (error) {
        if (!idleLocalExit) throw error;
        // Failed process confirmation leaves the exact old runtime fenced for explicit retirement.
      }
      if (idleLocalExit && !this.#disposed && runtime.retirementConfirmed && runtime.processRetirementConfirmed
        && !this.#sessions.has(runtime.productSessionId)) {
        this.#idleSessionExits.set(runtime.productSessionId, runtime.binding);
      }
    }
  }

  async #releaseManagedSubtaskLease(
    _runtime: NativeRuntime,
    turn: ActiveTurn | undefined,
    toolUseId: string
  ): Promise<void> {
    if (turn === undefined) return;
    const decision = turn.subtaskRouteDecisions.get(toolUseId);
    if (decision !== undefined) decision.closed = true;
    const pending = turn.subtaskRouteAdmissions.get(toolUseId);
    if (pending !== undefined) {
      turn.subtaskRouteAdmissions.delete(toolUseId);
      pending.cancellation.abort();
    }
    const granted = turn.subtaskRouteLeases.get(toolUseId);
    if (granted !== undefined) {
      turn.subtaskRouteLeases.delete(toolUseId);
      granted.cancellation.abort();
      granted.lease?.release();
    }
  }

  #releaseManagedTurnLeases(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    _restoreParent: boolean
  ): Promise<void> | undefined {
    const activeChildren = this.#revokeManagedTurnAuthority(runtime, turn, false);
    return this.#closeManagedTurnChildren(runtime, turn, activeChildren);
  }

  #revokeManagedTurnAuthority(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    preserveActiveChildren: boolean
  ): readonly ManagedChildTask[] {
    const turnChildren = [...runtime.managedChildren.values()].filter((child) => child.turn === turn);
    const activeChildren = turnChildren.filter((child) => !child.terminal);
    if (turn.managedAuthorityRevoked) return activeChildren;
    turn.managedAuthorityRevoked = true;
    turn.managedNotificationCancellation.abort();
    for (const pending of turn.subtaskRouteAdmissions.values()) pending.cancellation.abort();
    turn.subtaskRouteAdmissions.clear();
    const preservedGrants = preserveActiveChildren
      ? new Set(activeChildren.map((child) => child.grant))
      : new Set<ManagedSubtaskRouteGrant>();
    for (const granted of turn.subtaskRouteLeases.values()) {
      granted.lease?.release();
      if (!preservedGrants.has(granted)) granted.cancellation.abort();
    }
    turn.subtaskRouteLeases.clear();
    turn.subtaskRouteDecisions.clear();
    turn.managedNotifications.clear();
    turn.managedContinuationUuids.clear();
    turn.pendingContinuationTaskIds.clear();
    turn.providerLease?.release();
    return activeChildren;
  }

  #closeManagedTurnChildren(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    activeChildren: readonly ManagedChildTask[] = [...runtime.managedChildren.values()]
      .filter((child) => child.turn === turn && !child.terminal)
  ): Promise<void> | undefined {
    const turnChildren = [...runtime.managedChildren.values()].filter((child) => child.turn === turn);
    for (const child of activeChildren) {
      child.stopping = true;
      child.grant.cancellation.abort(new Error("The owning turn ended."));
      child.query?.close();
    }
    const cleanup = (): void => {
      for (const child of turnChildren) {
        runtime.managedChildren.delete(child.rawTaskId);
        runtime.managedChildByToolUseId.delete(child.toolUseId);
      }
      for (const [taskId, owner] of [...runtime.childNativeTaskOwners]) {
        if (turnChildren.some((child) => child.query === owner.query)) runtime.childNativeTaskOwners.delete(taskId);
      }
    };
    if (activeChildren.length === 0) {
      cleanup();
      return undefined;
    }
    return settleWithin(Promise.allSettled(activeChildren.map((child) => child.result)), this.#teardownTimeoutMs)
      .then(() => cleanup());
  }

  async #runManagedAgent(
    runtime: NativeRuntime,
    parentRawTaskId: string | undefined,
    input: ClaudeSdkManagedAgentInput,
    callbackToolUseId: string,
    callbackSignal: AbortSignal
  ): Promise<ClaudeSdkManagedAgentResult> {
    const turn = runtime.activeTurn;
    const toolUseId = managedSubtaskToolUseId(callbackToolUseId, callbackToolUseId);
    if (turn === undefined || toolUseId === undefined || !this.#isTurnCurrent(runtime, turn)
      || turn.stopping || turn.terminalClaimed || turn.managedAuthorityRevoked || callbackSignal.aborted) {
      return managedAgentError("The delegated model request no longer belongs to the active turn.");
    }
    const parent = parentRawTaskId === undefined ? undefined : runtime.managedChildren.get(parentRawTaskId);
    if (parentRawTaskId !== undefined) {
      if (parent === undefined || parent.turn !== turn || parent.terminal || parent.stopping) {
        return managedAgentError("The delegated model parent is no longer active.");
      }
    }
    if (input.isolation !== undefined && (input.isolation !== "worktree" || runtime.remote || this.#prepareManagedChildWorkspace === undefined)) {
      return managedAgentError("The requested delegated isolation has no owned checkout authority for this Query route.");
    }
    const explicitModel = input.model;
    if (explicitModel !== undefined && (explicitModel.length > 512 || explicitModel.trim() !== explicitModel
      || (explicitModel !== "inherit" && /[\s\x00-\x1f\x7f]/u.test(explicitModel)))) {
      return managedAgentError("The delegated model identity was invalid.");
    }
    const selectedModel = explicitModel === undefined ? runtime.subagentModel : explicitModel === "inherit" ? undefined : explicitModel;
    const route = runtime.managedRoute;
    if (route === undefined) return managedAgentError("The delegated model route is unavailable.");
    const modelId = selectedModel ?? parent?.grant.modelId ?? route.model.modelId;
    try { assertClaudeHostedModel(turn.context.hostedExecution, route.providerId, modelId); }
    catch { return managedAgentError("The shared Provider does not allow this delegated model."); }
    if (turn.context.hostedExecution && input.isolation !== undefined) {
      return managedAgentError("Delegated isolation requires the task computer's checkout authority.");
    }
    let fingerprint: string;
    try {
      fingerprint = permissionFingerprint(CLAUDE_MANAGED_AGENT_TOOL_NAME, { ...input }, toolUseId);
    } catch {
      return managedAgentError("The delegated model request exceeded safe limits.");
    }
    const existingChild = runtime.managedChildByToolUseId.get(toolUseId);
    if (existingChild !== undefined) {
      const decision = turn.subtaskRouteDecisions.get(toolUseId);
      if (decision?.fingerprint !== fingerprint || decision.modelId !== modelId || existingChild.turn !== turn) {
        return managedAgentError("The repeated delegated model request changed identity.");
      }
      if (existingChild.background) {
        try {
          await waitFor(existingChild.identity.promise, this.#initializationTimeoutMs, callbackSignal,
            () => new Error("The delegated model did not initialize in time."));
          return managedAgentLaunchResult(existingChild.rawTaskId);
        } catch {
          return managedAgentError("The delegated model callback ended before native startup was confirmed.");
        }
      }
      try {
        return await raceAbort(existingChild.result, callbackSignal)
          ?? managedAgentError("The delegated model callback ended before its Result was available.");
      } catch {
        return managedAgentError("The delegated model callback ended before its Result was available.");
      }
    }
    const previousDecision = turn.subtaskRouteDecisions.get(toolUseId);
    if (previousDecision !== undefined
      && (previousDecision.fingerprint !== fingerprint || previousDecision.modelId !== modelId)) {
      return managedAgentError("The repeated delegated model request changed identity.");
    }
    if (previousDecision?.closed === true) {
      return managedAgentError("The repeated delegated model request is no longer active.");
    }
    if (previousDecision === undefined
      && (turn.subtaskRouteDecisions.size >= MAX_SESSION_TOOL_NAMES
        || runtime.managedChildren.size >= MAX_SESSION_TOOL_NAMES)) {
      return managedAgentError("The delegated model request limit was reached.");
    }
    const decision: ManagedSubtaskRouteDecision = previousDecision
      ?? { modelId, fingerprint, closed: false };
    if (previousDecision === undefined) turn.subtaskRouteDecisions.set(toolUseId, decision);
    let grant: ManagedSubtaskRouteGrant;
    let cwd: string;
    try {
      [grant, cwd] = await Promise.all([
        this.#authorizeManagedSubtask(runtime, turn, toolUseId, modelId, callbackSignal, parent?.grant.cancellation.signal),
        this.#managedChildCwd(runtime, input.cwd, parent?.workspaceRoot)
      ]);
    } catch {
      decision.closed = true;
      await this.#releaseManagedSubtaskLease(runtime, turn, toolUseId);
      return managedAgentError("The delegated model route could not be authorized.");
    }
    const admittedChild = runtime.managedChildByToolUseId.get(toolUseId);
    if (admittedChild !== undefined) {
      if (admittedChild.turn !== turn || decision.fingerprint !== fingerprint
        || admittedChild.grant.modelId !== modelId) {
        return managedAgentError("The repeated delegated model request changed identity.");
      }
      if (admittedChild.background) {
        try {
          await waitFor(admittedChild.identity.promise, this.#initializationTimeoutMs, callbackSignal,
            () => new Error("The delegated model did not initialize in time."));
          return managedAgentLaunchResult(admittedChild.rawTaskId);
        } catch {
          return managedAgentError("The delegated model callback ended before native startup was confirmed.");
        }
      }
      try {
        return await raceAbort(admittedChild.result, callbackSignal)
          ?? managedAgentError("The delegated model callback ended before its Result was available.");
      } catch {
        return managedAgentError("The delegated model callback ended before its Result was available.");
      }
    }
    if (callbackSignal.aborted || !this.#isTurnCurrent(runtime, turn) || turn.stopping
      || turn.terminalClaimed || turn.managedAuthorityRevoked) {
      decision.closed = true;
      await this.#releaseManagedSubtaskLease(runtime, turn, toolUseId);
      return managedAgentError("The delegated model request expired before native startup.");
    }
    const rawTaskId = `managed-agent-${randomUUID()}`;
    const childSessionId = randomUUID();
    const promptUuid = randomUUID();
    const identity = deferred<void>();
    void identity.promise.catch(() => undefined);
    let child!: ManagedChildTask;
    const result = Promise.resolve().then(() => this.#executeManagedChild(runtime, child, cwd));
    void result.catch(() => undefined);
    child = {
      nativeUsage: new NativeQueryUsage(true),
      rawTaskId,
      toolUseId,
      ...(parentRawTaskId === undefined ? {} : { parentRawTaskId }),
      turn,
      input: Object.freeze({ ...input }),
      grant,
      background: input.run_in_background === true,
      childSessionId,
      promptUuid,
      identity,
      result,
      workspaceRoot: cwd,
      notifications: new Map(), continuationUuids: new Set(), seenFrameUuids: new Set(),
      awaitingContinuation: false, notificationDispatched: false, processRetirementConfirmed: false, queryCreationAttempted: false,
      identityConfirmed: false,
      terminal: false,
      stopping: false
    };
    runtime.managedChildren.set(rawTaskId, child);
    runtime.managedChildByToolUseId.set(toolUseId, child);
    const cancelBeforeCallbackSettlement = (reason: unknown): void => {
      child.stopping = true;
      child.grant.cancellation.abort(reason);
      child.query?.close();
    };
    if (!child.background) {
      const onAbort = (): void => {
        cancelBeforeCallbackSettlement(callbackSignal.reason);
      };
      callbackSignal.addEventListener("abort", onAbort, { once: true });
      try {
        await waitFor(identity.promise, this.#initializationTimeoutMs, callbackSignal,
          () => new Error("The delegated model did not initialize in time."));
        return await result;
      } catch (error) {
        cancelBeforeCallbackSettlement(error);
        return managedAgentError("The delegated model callback ended before native startup was confirmed.");
      } finally {
        callbackSignal.removeEventListener("abort", onAbort);
      }
    }
    const onAbort = (): void => {
      cancelBeforeCallbackSettlement(callbackSignal.reason);
    };
    callbackSignal.addEventListener("abort", onAbort, { once: true });
    try {
      await waitFor(identity.promise, this.#initializationTimeoutMs, callbackSignal,
        () => new Error("The delegated model did not initialize in time."));
      return managedAgentLaunchResult(rawTaskId);
    } catch (error) {
      cancelBeforeCallbackSettlement(error);
      return managedAgentError("The delegated model callback ended before native startup was confirmed.");
    } finally {
      callbackSignal.removeEventListener("abort", onAbort);
    }
  }

  async #authorizeManagedSubtask(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    toolUseId: string,
    modelId: string,
    callbackSignal: AbortSignal,
    parentSignal?: AbortSignal
  ): Promise<ManagedSubtaskRouteGrant> {
    const existing = turn.subtaskRouteLeases.get(toolUseId);
    if (existing !== undefined) {
      if (existing.modelId !== modelId) throw new Error("The repeated delegated model request changed identity.");
      return existing;
    }
    const pending = turn.subtaskRouteAdmissions.get(toolUseId);
    if (pending !== undefined) {
      if (pending.modelId !== modelId) throw new Error("The repeated delegated model request changed identity.");
      return waitFor(pending.result, this.#admissionTimeoutMs, callbackSignal,
        () => new Error("The delegated model authorization timed out."));
    }
    const route = runtime.managedRoute;
    const configuration = runtime.managedEffortSnapshot;
    const limits = configuration?.limitsByModel.get(modelId);
    if (route === undefined || configuration === undefined || limits === undefined) {
      throw new Error("The delegated model is unavailable from this Query configuration.");
    }
    route.assertCurrent();
    const requiresRouteLease = modelId !== route.model.modelId;
    const authorize = requiresRouteLease ? route.authorizeSubtask : undefined;
    if (requiresRouteLease && authorize === undefined) {
      throw new Error("The delegated model is unavailable from the parent Provider route.");
    }
    const cancellation = linkedAbortController([turn.context.signal, runtime.abortController.signal, ...(parentSignal === undefined ? [] : [parentSignal])]);
    const callbackLifetime = AbortSignal.any([callbackSignal, cancellation.signal]);
    let admission!: ManagedSubtaskRouteAdmission;
    const result = Promise.resolve().then(async (): Promise<ManagedSubtaskRouteGrant> => {
      let lease: ManagedProviderSubtaskLease | undefined;
      try {
        if (authorize !== undefined) {
          let authorization: Promise<ManagedProviderSubtaskLease>;
          try {
            authorization = authorize({
              operationId: turn.operationId,
              requestId: toolUseId,
              modelId,
              signal: cancellation.signal,
              assertCurrent: () => {
                if (!this.#isTurnCurrent(runtime, turn) || turn.terminalClaimed || turn.managedAuthorityRevoked) {
                  throw new Error("The delegated model turn is no longer current.");
                }
                const current = turn.subtaskRouteLeases.get(toolUseId);
                if (current === undefined && turn.subtaskRouteAdmissions.get(toolUseId) !== admission) {
                  throw new Error("The delegated model request is no longer authorized.");
                }
                if (current !== undefined && current.modelId !== modelId) {
                  throw new Error("The delegated model request identity changed.");
                }
              }
            }).then((authorized) => {
              if (callbackLifetime.aborted || !this.#isTurnCurrent(runtime, turn) || turn.stopping || turn.terminalClaimed
                || turn.subtaskRouteAdmissions.get(toolUseId) !== admission
                || turn.subtaskRouteLeases.has(toolUseId)
                || authorized.model.providerId !== route.providerId || authorized.model.modelId !== modelId
                || authorized.model.api !== route.protocol || !managedSubtaskConfigurationCompatible(runtime, authorized)) {
                authorized.release();
                throw new Error("The delegated model authorization expired before admission.");
              }
              return authorized;
            });
          } catch {
            throw new Error("The delegated model route could not be authorized.");
          }
          try {
            lease = await waitFor(
              authorization,
              this.#admissionTimeoutMs,
              callbackLifetime,
              () => new Error("The delegated model authorization timed out.")
            );
          } catch (error) {
            void authorization.then((late) => late.release()).catch(() => undefined);
            throw error;
          }
        }
        if (callbackLifetime.aborted || !this.#isTurnCurrent(runtime, turn) || turn.stopping || turn.terminalClaimed
          || turn.subtaskRouteAdmissions.get(toolUseId) !== admission || turn.subtaskRouteLeases.has(toolUseId)) {
          throw new Error("The delegated model request expired before native spawn.");
        }
        const grant: ManagedSubtaskRouteGrant = {
          modelId,
          limits,
          nativeEffort: configuration.nativeByModel.get(modelId),
          cancellation,
          lease
        };
        turn.subtaskRouteLeases.set(toolUseId, grant);
        turn.subtaskRouteAdmissions.delete(toolUseId);
        return grant;
      } catch {
        cancellation.abort();
        lease?.release();
        throw new Error("The delegated model route could not be authorized.");
      }
    });
    admission = { modelId, cancellation, result };
    turn.subtaskRouteAdmissions.set(toolUseId, admission);
    void result.finally(() => {
      if (turn.subtaskRouteAdmissions.get(toolUseId) === admission) {
        turn.subtaskRouteAdmissions.delete(toolUseId);
      }
    }).catch(() => undefined);
    return result;
  }

  async #executeManagedChild(
    runtime: NativeRuntime,
    child: ManagedChildTask,
    cwd: string
  ): Promise<ClaudeSdkManagedAgentResult> {
    const turn = child.turn;
    let result: ClaudeSdkManagedAgentResult = managedAgentError("The delegated Query did not complete.");
    let retainedWorkspace = false;
    let cleanupUnknown = false;
    try {
      if (child.input.isolation === "worktree") {
        const workspaceParent = managedWorkspaceParent(runtime, child.parentRawTaskId);
        child.workspace = await this.#prepareManagedChildWorkspace!({ context: turn.context, childTaskId: child.rawTaskId,
          childSessionId: child.childSessionId, ...(child.parentRawTaskId === undefined ? {} : { parentTaskId: child.parentRawTaskId }),
          ...(workspaceParent === undefined ? {} : { parentWorkspaceTaskId: workspaceParent.rawTaskId }),
          sourceWorkspaceRoot: cwd, signal: child.grant.cancellation.signal });
        await child.workspace.verify(child.grant.cancellation.signal);
        child.workspace.assertCurrent();
        cwd = child.workspace.workspaceRoot;
        child.workspaceRoot = cwd;
        this.#privateManagedWorktreePaths.add(cwd);
        this.#privateManagedWorktreePaths.add(JSON.stringify(cwd).slice(1, -1));
        this.#privateManagedWorktreePaths.add(cwd.replaceAll("\\", "/"));
      }
      await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.bindToolScope(turn.context, child.toolUseId, "Agent", child.parentRawTaskId));
      await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.observeSystem({
        type: "system",
        subtype: "task_started",
        task_id: child.rawTaskId,
        tool_use_id: child.toolUseId,
        task_type: child.background ? "managed_agent_background" : "managed_agent_foreground",
        subagent_type: child.input.subagent_type,
        description: child.input.description,
        prompt: child.input.prompt,
        is_backgrounded: child.background,
        uuid: randomUUID(),
        session_id: runtime.nativeSessionId
      }, turn.context));
      const route = runtime.managedRoute;
      if (route === undefined || this.#managedProviders === undefined) throw new Error("The managed Provider route is unavailable.");
      const childCompactionPct = modelAutoCompactionThreshold(turn.context, route.providerId, child.grant.modelId);
      const childWorkingContext = readClaudeWorkingContext(turn.context, route.providerId, child.grant.modelId);
      const childWorkingEnv: Record<string, string> = childWorkingContext === undefined ? {} : {
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(childWorkingContext),
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(childWorkingContext),
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: claudeCompactionPct(childWorkingContext, childCompactionPct)
      };
      const baseChildLimitEnv = managedQueryLimitEnvironment(child.grant.limits, [child.grant.limits], childCompactionPct);
      const limitEnvironment = { ...baseChildLimitEnv, ...childWorkingEnv };
      const childCatalogModel = this.#managedProviders.listModels().find(item => item.providerId === route.providerId && item.modelId === child.grant.modelId);
      const childPhysicalCapacity = Math.max(
        childCatalogModel?.contextWindow ?? 0,
        childCatalogModel?.contextWindowMax ?? 0,
        child.grant.limits.contextWindow ?? 0
      );
      const childWireModel = claudeWireModelId(child.grant.modelId, childPhysicalCapacity > 0 ? childPhysicalCapacity : undefined);
      const childSubagentCatalog = runtime.subagentModel === undefined ? undefined
        : this.#managedProviders.listModels().find(item => item.providerId === route.providerId && item.modelId === runtime.subagentModel);
      const childWireSubagentModel = runtime.subagentModel === undefined ? undefined : claudeWireModelId(
        runtime.subagentModel,
        Math.max(
          childSubagentCatalog?.contextWindow ?? 0,
          childSubagentCatalog?.contextWindowMax ?? 0
        ) || undefined
      );
      void (
        modelAutoCompactionThreshold(turn.context, route.providerId, child.grant.modelId));
      const permissionMode = managedChildPermissionMode(child.input.mode, runtime);
      const gate = new AsyncInputGate<ClaudeSdkUserMessage>();
      child.gate = gate;
      const prompt: ClaudeSdkUserMessage = {
        type: "user",
        message: { role: "user", content: child.input.prompt },
        parent_tool_use_id: null,
        origin: {
          kind: "peer",
          from: child.parentRawTaskId === undefined ? runtime.nativeSessionId
            : runtime.managedChildren.get(child.parentRawTaskId)?.childSessionId ?? runtime.nativeSessionId,
          fromMode: runtime.permissionMode === "bypassPermissions" ? "bypass" : "prompting",
          ...(child.parentRawTaskId === undefined ? {} : { senderTaskId: child.parentRawTaskId }),
          body: child.input.prompt
        },
        uuid: child.promptUuid
      };
      await managedWorkspaceParent(runtime, child.parentRawTaskId)?.workspace?.verify(child.grant.cancellation.signal);
      child.workspace?.assertCurrent();
      this.#assertManagedChildParent(runtime, child);
      const additionalDirectories = runtime.additionalDirectories;
      turn.context.assertExtraDirectoriesCurrent?.(additionalDirectories);
      child.queryCreationAttempted = true;
      const query = await runtime.sdkRuntime.query({
        prompt: gate,
        options: {
          abortController: child.grant.cancellation,
          additionalDirectories: turn.context.hostedExecution ? [] : nativeWritableDirectoryPaths(additionalDirectories),
          allowDangerouslySkipPermissions: true,
          ...(child.input.subagent_type === undefined ? {} : { agent: child.input.subagent_type }),
          canUseTool: (toolName, input, options) => this.#canUseTool(runtime, toolName, input, {
            ...options,
            toolUseID: managedChildNativeIdentity(child.rawTaskId, "tool", options.toolUseID),
            requestId: managedChildNativeIdentity(child.rawTaskId, "permission", options.requestId),
            agentID: options.agentID ?? child.rawTaskId
          }),
          hooks: { PreToolUse: [{ hooks: [(input, toolUseId, options) =>
            this.#nativeToolAuthorizationHook(runtime, input, toolUseId, options.signal, additionalDirectories, cwd)] }] },
          cwd,
          env: {
            ...this.#environment,
            ...await managedQueryEnvironment(route, this.#managedProviders, this.#environment, limitEnvironment,
              !turn.context.target.remoteWorkspace && !turn.context.hostedExecution && this.#settingSources.includes("user")),
            CLAUDE_CODE_SUBAGENT_MODEL: childWireSubagentModel,
            CLAUDE_CODE_SUBAGENT_MODEL_FORCE: undefined,
            ...(turn.context.hostedExecution ? claudeHostedEnvironment(turn.context.hostedExecution, this.#environment) : {})
          },
          extraArgs: { "replay-user-messages": null },
          ...(child.grant.nativeEffort === undefined ? {} : { effort: child.grant.nativeEffort }),
          forwardSubagentText: true,
          includePartialMessages: true,
          mcpServers: {},
          ...(turn.context.hostedExecution ? { mcpTools: createClaudeHostedTools(turn.context.hostedExecution), disallowedTools: [...CLAUDE_HOSTED_DISALLOWED_TOOLS] } : {}),
          strictMcpConfig: true,
          managedAgentTool: (input, options) => this.#runManagedAgent(
            runtime,
            child.rawTaskId,
            input,
            managedChildNativeIdentity(child.rawTaskId, "tool", options.toolUseId),
            options.signal
          ),
          model: childWireModel,
          ...(this.#pathToExecutable === undefined ? {} : { pathToClaudeCodeExecutable: this.#pathToExecutable }),
          permissionMode,
          persistSession: false,
          sessionId: child.childSessionId,
          settings: {
            apiKeyHelper: "",
            disableClaudeAiConnectors: true,
            modelOverrides: {},
            ...(runtime.managedEffortSnapshot?.modelSettings === undefined
              ? {}
              : { modelSettings: runtime.managedEffortSnapshot.modelSettings }),
            ...(runtime.nativeMemoryEnabled === undefined
              ? {}
              : {
                  autoMemoryEnabled: runtime.nativeMemoryEnabled,
                  autoDreamEnabled: runtime.nativeMemoryEnabled
                }),
            fastMode: false,
            ...(Object.keys(limitEnvironment).length === 0 ? {} : { env: { ...limitEnvironment } }),
            ...(turn.context.hostedExecution ? claudeHostedSettings(turn.context.hostedExecution) : {})
          },
          settingSources: turn.context.hostedExecution ? [] : [...this.#settingSources],
          systemPrompt: {
            type: "preset",
            preset: "claude_code",
            ...(turn.context.hostedExecution ? { append: claudeHostedPrompt(turn.context.hostedExecution, runtime.appendSystemPrompt) }
              : runtime.appendSystemPrompt === undefined ? {} : { append: runtime.appendSystemPrompt })
          },
          title: child.input.description,
          tools: turn.context.hostedExecution?.trust === "guest" ? [...CLAUDE_HOSTED_GUEST_TOOLS] : { type: "preset", preset: "claude_code" }
        }
      });
      child.query = query;
      await child.workspace?.verify(child.grant.cancellation.signal);
      await managedWorkspaceParent(runtime, child.parentRawTaskId)?.workspace?.verify(child.grant.cancellation.signal);
      const consumption = this.#consumeManagedChild(runtime, child, cwd, permissionMode, childWireModel);
      await waitFor(gate.offer(prompt, () => undefined, child.grant.cancellation.signal, () => {
        if (!this.#isTurnCurrent(runtime, turn) || turn.managedAuthorityRevoked || child.stopping) {
          throw new Error("The delegated Query lost ownership before prompt consumption.");
        }
        route.assertCurrent();
        child.workspace?.assertCurrent();
        this.#assertManagedChildParent(runtime, child);
      }), this.#admissionTimeoutMs, child.grant.cancellation.signal,
      () => new Error("The delegated Query did not consume its prompt in time."));
      result = await consumption;
    } catch (error) {
      child.identity.reject(error);
      const stopped = child.stopping || child.grant.cancellation.signal.aborted;
      const message = stopped
        ? "The delegated model request was stopped."
        : "The delegated model Query did not reach an authoritative Result.";
      try {
        result = await this.#finishManagedChild(runtime, child, stopped ? "stopped" : "failed", message);
      } catch {
        result = managedAgentError(message);
      }
    } finally {
      if (child.continuationTimer !== undefined) clearTimeout(child.continuationTimer);
      child.gate?.close();
      try { child.query?.close(); } catch { /* The child abort fence remains authoritative. */ }
      try {
        if (child.query === undefined) child.processRetirementConfirmed = !child.queryCreationAttempted;
        else {
          await runtime.sdkRuntime.retireQuery(child.query, this.#teardownTimeoutMs);
          child.processRetirementConfirmed = true;
        }
        if (!child.processRetirementConfirmed) cleanupUnknown = true;
        if (child.workspace !== undefined && child.processRetirementConfirmed
          && managedDescendants(runtime, child.rawTaskId).every(descendant => descendant.processRetirementConfirmed)) {
          retainedWorkspace = await child.workspace.release({ writerRetired: true }) === "preserved";
        }
      } catch { cleanupUnknown = true; }
    }
    if (cleanupUnknown) result = managedAgentError("The delegated Query writer or checkout cleanup was not confirmed.");
    if (retainedWorkspace && child.workspace !== undefined) {
      result = { ...result, worktreePath: child.workspace.workspaceRoot, worktreeBranch: child.workspace.branch };
    }
    if (child.background && child.identityConfirmed && !child.stopping && this.#isTurnCurrent(runtime, turn)) {
      const status = result.isError === true ? "failed" : "completed";
      const privateSummary = retainedWorkspace ? `${result.text}\n${JSON.stringify({ worktreePath: result.worktreePath, worktreeBranch: result.worktreeBranch })}` : result.text;
      if (child.parentRawTaskId === undefined) this.#queueManagedNotification(runtime, turn, child.rawTaskId, status, privateSummary);
      else {
        const parent = runtime.managedChildren.get(child.parentRawTaskId);
        if (parent !== undefined && !parent.terminal && !parent.stopping && !parent.grant.cancellation.signal.aborted) {
          if (!parent.notifications.has(child.rawTaskId)) parent.notifications.set(child.rawTaskId,
            { rawTaskId: child.rawTaskId, uuid: randomUUID(), status, summary: privateSummary, delivered: false });
          this.#pumpManagedChildNotifications(runtime, parent);
        }
      }
    }
    if (child.parentRawTaskId !== undefined) {
      const parent = runtime.managedChildren.get(child.parentRawTaskId);
      if (parent !== undefined) this.#reconcileManagedChildContinuation(runtime, parent);
    }
    return result;
  }

  async #consumeManagedChild(
    runtime: NativeRuntime,
    child: ManagedChildTask,
    expectedCwd: string,
    expectedPermissionMode: ClaudeSdkPermissionMode,
    expectedWireModel: string
  ): Promise<ClaudeSdkManagedAgentResult> {
    const query = child.query;
    if (query === undefined) throw new Error("The delegated Query was not created.");
    let toolInputs = new LiveToolInputs(MAX_TURN_IDENTITIES);
    let identityConfirmed = false;
    let assistantError: string | undefined;
    let assistantErrorText: string | undefined;
    const text: string[] = [];
    let frameCount = 0;
    let projectedCharacters = 0;
    for await (const rawMessage of query) {
      frameCount += 1;
      if (frameCount > MAX_TURN_FRAMES) throw nativeEventLimit();
      if (!this.#isTurnCurrent(runtime, child.turn) || child.stopping || child.grant.cancellation.signal.aborted) {
        throw new Error("The delegated Query lost its active owner.");
      }
      const envelope = record(rawMessage);
      if (envelope === undefined) continue;
      const nativeSessionId = stringValue(envelope["session_id"]);
      if (nativeSessionId !== undefined && nativeSessionId.toLowerCase() !== child.childSessionId.toLowerCase()) {
        throw new Error("The delegated Query changed native Session identity.");
      }
      const type = stringValue(envelope["type"]);
      const subtype = stringValue(envelope["subtype"]);
      const frameUuid = stringValue(envelope["uuid"]);
      if (frameUuid !== undefined) {
        if (child.seenFrameUuids.has(frameUuid)) continue;
        addBoundedIdentity(child.seenFrameUuids, frameUuid);
      }
      if (type === "system" && subtype === "init") {
        if (nativeSessionId === undefined || stringValue(envelope["claude_code_version"]) !== this.#lastCliVersion) {
          throw new Error("The delegated Query did not confirm its exact runtime identity.");
        }
        assertSessionTarget(stringValue(envelope["cwd"]), expectedCwd, runtime.remote);
        const observedChildModel = stringValue(envelope["model"]);
        if (observedChildModel !== child.grant.modelId && observedChildModel !== expectedWireModel) {
          throw new Error("The delegated Query initialized with a different model.");
        }
        const observedMode = stringValue(envelope["permissionMode"]);
        if (observedMode !== expectedPermissionMode) {
          throw new Error("The delegated Query initialized with a different permission mode.");
        }
        const observedEffort = stringValue(envelope["effort"]);
        if (observedEffort !== undefined && child.grant.nativeEffort !== undefined
          && observedEffort !== child.grant.nativeEffort) {
          throw new Error("The delegated Query initialized with a different effort.");
        }
        child.identityConfirmed = true;
        identityConfirmed = true;
        child.identity.resolve(undefined);
        continue;
      }
      if (!identityConfirmed && (type === "stream_event" || type === "assistant" || type === "user" || type === "tool_progress" || type === "result"
        || type === "system" && isNativeTaskSystemSubtype(subtype))) {
        throw new Error("The delegated Query emitted work before initialization identity.");
      }
      if (child.awaitingContinuation && (type === "assistant" || type === "result")) {
        if (!child.notificationDispatched) throw new Error("The delegated Query continued without its owned task notification.");
        child.awaitingContinuation = false;
        child.notificationDispatched = false;
        child.pendingResult = undefined;
        if (child.continuationTimer !== undefined) clearTimeout(child.continuationTimer);
        child.continuationTimer = undefined;
        text.splice(0);
        toolInputs = new LiveToolInputs(MAX_TURN_IDENTITIES);
        assistantError = undefined;
        assistantErrorText = undefined;
      }
      if (type === "stream_event") {
        if (record(envelope["event"])?.["type"] === "message_start") toolInputs.beginRequest();
        child.nativeUsage.observeStream(envelope, {
          fastMode: false, requestedAt: () => this.#now(),
          onChildRequest: (tool, id, prompt, output) =>
            runtime.nativeTasks.observeChildRequest(managedChildNativeIdentity(child.rawTaskId, "tool", tool), id, prompt, output)
        });
        continue;
      }
      if (type === "assistant") {
        child.nativeUsage.observeAssistant(envelope);
        const filtered = toolInputs.assistant(envelope);
        const childError = stringValue(envelope["error"]);
        if (childError !== undefined) {
          assistantError = childError;
          assistantErrorText = extractClaudeMessageErrorText(envelope["message"]);
          continue;
        }
        const forwarded = managedChildFrame(child, envelope);
        const projected = this.#projection.assistant(filtered);
        for (const block of projected.blocks) {
          if (block.kind !== "text" || block.text.length === 0) continue;
          projectedCharacters += block.text.length;
          if (projectedCharacters > MAX_TURN_PROJECTED_CHARACTERS) throw nativeEventLimit();
          text.push(block.text);
        }
        await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.observeChildAssistant(forwarded));
        continue;
      }
      if (type === "user") {
        await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.observeChildUser(managedChildFrame(child, envelope)));
        continue;
      }
      if (type === "tool_progress") {
        await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.observeChildToolProgress(managedChildFrame(child, envelope)));
        continue;
      }
      if (type === "system" && isNativeTaskSystemSubtype(subtype)) {
        const childRawTaskId = stringValue(envelope["task_id"]);
        const forwarded = managedChildTaskFrame(child, envelope);
        const projectedRawTaskId = stringValue(forwarded["task_id"]);
        if (childRawTaskId !== undefined && projectedRawTaskId !== undefined) {
          runtime.childNativeTaskOwners.set(projectedRawTaskId, { query, rawTaskId: childRawTaskId });
        }
        await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.observeSystem(forwarded, child.turn.context));
        continue;
      }
      if (type !== "result") continue;
      const resultUuid = stringValue(envelope["user_message_uuid"])?.toLowerCase();
      if (resultUuid !== child.promptUuid.toLowerCase() && (resultUuid === undefined || !child.continuationUuids.has(resultUuid))) {
        throw new Error("The delegated Result does not belong to its exact prompt.");
      }
      if (resultUuid !== child.promptUuid.toLowerCase()) {
        const origin = stringValue(record(envelope["origin"])?.["kind"]);
        if (origin !== undefined && origin !== "task-notification") throw new Error("The delegated continuation Result changed input provenance.");
      }
      const queuedCount = envelope["queued_turn_count"];
      if (queuedCount !== undefined && (!Number.isSafeInteger(queuedCount) || queuedCount !== 0)) {
        throw new Error("The delegated Result retained unowned queued input.");
      }
      const nativeResult = this.#projection.result(envelope, child.nativeUsage.observeResult(envelope), assistantError, assistantErrorText);
      const projected = toolInputs.result(nativeResult, text.length > 0 || !!nativeResult.fallbackText);
      const fallback = projected.fallbackText?.trim();
      const summary = fallback !== undefined && fallback.length > 0
        ? fallback
        : text.join("\n").trim() || projected.error?.message || "The delegated model completed without text.";
      const status = projected.outcome === "completed" ? "completed" : projected.outcome === "aborted" ? "stopped" : "failed";
      if (status === "completed" && (this.#managedChildDescendants(runtime, child).some(descendant => !descendant.terminal)
        || [...child.notifications.values()].some(notification => !notification.delivered))) {
        child.pendingResult = { status, summary, ...(projected.usage === undefined ? {} : { usage: projected.usage }),
          ...(projected.durationMs === undefined ? {} : { durationMs: projected.durationMs }) };
        child.awaitingContinuation = true;
        this.#pumpManagedChildNotifications(runtime, child);
        this.#reconcileManagedChildContinuation(runtime, child);
        continue;
      }
      return await this.#finishManagedChild(runtime, child, status, summary, projected.usage, projected.durationMs);
    }
    throw new Error("The delegated Query stream ended before an authoritative Result.");
  }

  async #finishManagedChild(
    runtime: NativeRuntime,
    child: ManagedChildTask,
    status: "completed" | "failed" | "stopped",
    summary: string,
    usage?: UsageSnapshot,
    durationMs?: number
  ): Promise<ClaudeSdkManagedAgentResult> {
    if (child.terminalSettlement !== undefined) return child.terminalSettlement;
    child.terminal = true;
    if (child.continuationTimer !== undefined) clearTimeout(child.continuationTimer);
    child.continuationTimer = undefined;
    if (!child.identityConfirmed) {
      child.identity.reject(new Error("The delegated Query ended before startup identity was confirmed."));
    }
    const projectedSummary = this.#projection.text(summary, MAX_MANAGED_AGENT_RESULT_BYTES);
    const safeSummary = utf8Prefix(projectedSummary, MAX_MANAGED_AGENT_RESULT_BYTES)
      || (status === "completed" ? "Task completed." : "Task failed.");
    const result = status === "completed" ? { text: safeSummary } : managedAgentError(safeSummary);
    const settlement = Promise.resolve().then(async (): Promise<ClaudeSdkManagedAgentResult> => {
      const descendants = this.#cancelManagedDescendants(runtime, child);
      if (descendants.length > 0) await settleWithin(Promise.allSettled(descendants.map(descendant => descendant.result)), this.#teardownTimeoutMs);
      await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.observeSystem({
        type: "system",
        subtype: "task_notification",
        task_id: child.rawTaskId,
        tool_use_id: child.toolUseId,
        status,
        summary: safeSummary,
        usage: {
          ...(usage === undefined ? {} : { total_tokens: usage.totalTokens }),
          tool_uses: 0,
          ...(durationMs === undefined ? {} : { duration_ms: durationMs })
        },
        uuid: randomUUID(),
        session_id: runtime.nativeSessionId
      }, child.turn.context));
      if (usage !== undefined) await this.#publishNativeTaskEmissions(runtime, runtime.nativeTasks.observeIndependentUsage(child.rawTaskId, {
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens, totalTokens: usage.totalTokens, costUsd: usage.cost,
        ...(usage.nativeAccounting === undefined ? {} : {
          nativeAccounting: usage.nativeAccounting,
          tokensComplete: usage.nativeAccounting.tokensComplete, costComplete: usage.nativeAccounting.costComplete,
          costEstimated: usage.nativeAccounting.costEstimated
        }),
        ...(durationMs === undefined ? {} : { durationMs })
      }));
      return result;
    });
    child.terminalSettlement = settlement;
    return settlement;
  }

  #rootWakeTaskIds(runtime: NativeRuntime): readonly string[] {
    return runtime.nativeTasks.activeWakeTaskIds().filter(id => runtime.managedChildren.get(id)?.parentRawTaskId === undefined
      && !runtime.childNativeTaskOwners.has(id));
  }

  #assertManagedChildParent(runtime: NativeRuntime, child: ManagedChildTask): void {
    if (child.stopping || child.terminal || child.grant.cancellation.signal.aborted || !this.#isTurnCurrent(runtime, child.turn)) {
      throw new Error("The delegated Query no longer owns its input.");
    }
    if (child.parentRawTaskId === undefined) return;
    const parent = runtime.managedChildren.get(child.parentRawTaskId);
    if (parent === undefined || parent.turn !== child.turn || parent.terminal || parent.stopping || parent.grant.cancellation.signal.aborted) {
      throw new Error("The delegated parent Query retired before its child input.");
    }
    parent.workspace?.assertCurrent();
  }

  #managedChildDescendants(runtime: NativeRuntime, child: ManagedChildTask): readonly ManagedChildTask[] {
    return [...runtime.managedChildren.values()].filter(candidate => candidate.parentRawTaskId === child.rawTaskId && candidate.turn === child.turn);
  }

  #cancelManagedDescendants(runtime: NativeRuntime, child: ManagedChildTask): readonly ManagedChildTask[] {
    const descendants = managedDescendants(runtime, child.rawTaskId);
    for (const descendant of descendants) {
      if (descendant.terminal) continue;
      descendant.stopping = true;
      void this.#releaseManagedSubtaskLease(runtime, descendant.turn, descendant.toolUseId);
      descendant.grant.cancellation.abort();
      try { descendant.query?.close(); } catch { /* Exact retirement remains owned by the child. */ }
    }
    return descendants;
  }

  #pumpManagedChildNotifications(runtime: NativeRuntime, child: ManagedChildTask): void {
    if (!child.awaitingContinuation || child.notificationDispatched || child.notificationPump !== undefined
      || child.terminal || child.stopping || child.gate === undefined || child.grant.cancellation.signal.aborted) return;
    const notification = [...child.notifications.values()].find(item => !item.delivered);
    if (notification === undefined) return;
    child.notificationPump = (async () => {
      await child.workspace?.verify(child.grant.cancellation.signal);
      await managedWorkspaceParent(runtime, child.parentRawTaskId)?.workspace?.verify(child.grant.cancellation.signal);
      await waitFor(child.gate!.offer({ type: "user", message: { role: "user", content: managedTaskNotificationText(notification) },
        parent_tool_use_id: null, origin: { kind: "task-notification" }, uuid: notification.uuid }, () => {
        notification.delivered = true;
        child.notificationDispatched = true;
        addBoundedIdentity(child.continuationUuids, notification.uuid.toLowerCase());
      }, child.grant.cancellation.signal, () => {
        this.#assertManagedChildParent(runtime, child);
        child.workspace?.assertCurrent();
        if (!child.awaitingContinuation) throw new Error("The delegated task notification lost its continuation.");
      }), this.#admissionTimeoutMs, child.grant.cancellation.signal, () => new Error("The delegated task notification was not consumed."));
    })().catch(() => {
      if (!child.terminal) {
        child.stopping = true;
        child.grant.cancellation.abort();
        child.query?.close();
      }
    }).finally(() => { child.notificationPump = undefined; });
  }

  #reconcileManagedChildContinuation(runtime: NativeRuntime, child: ManagedChildTask): void {
    if (!child.awaitingContinuation || child.terminal || child.stopping || child.pendingResult === undefined) return;
    if (this.#managedChildDescendants(runtime, child).some(descendant => !descendant.terminal)) return;
    if ([...child.notifications.values()].some(notification => !notification.delivered)) return;
    const finish = (): void => {
      child.continuationTimer = undefined;
      const result = child.pendingResult;
      if (result === undefined || child.terminal || !child.awaitingContinuation) return;
      void this.#finishManagedChild(runtime, child, result.status, result.summary, result.usage, result.durationMs)
        .catch(() => { child.grant.cancellation.abort(); child.query?.close(); });
    };
    if (child.notifications.size === 0) { finish(); return; }
    if (child.continuationTimer === undefined) {
      child.continuationTimer = setTimeout(finish, this.#nativeContinuationGraceMs);
      child.continuationTimer.unref?.();
    }
  }

  #queueManagedNotification(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    rawTaskId: string,
    status: "completed" | "failed",
    summary: string
  ): void {
    if (!this.#isTurnCurrent(runtime, turn) || turn.terminalClaimed || turn.managedAuthorityRevoked) return;
    if (!turn.managedNotifications.has(rawTaskId)) {
      if (turn.managedNotifications.size >= MAX_SESSION_TOOL_NAMES) throw nativeEventLimit();
      turn.managedNotifications.set(rawTaskId, {
        rawTaskId,
        uuid: randomUUID(),
        status,
        summary,
        delivered: false
      });
    }
    addManagedContinuationIdentity(turn, rawTaskId);
    if (turn.awaitingNativeContinuation) this.#pumpManagedNotifications(runtime, turn);
  }

  #pumpManagedNotifications(runtime: NativeRuntime, turn: ActiveTurn): void {
    if (turn.managedNotificationDispatched || turn.managedNotificationPump !== undefined
      || !this.#isTurnCurrent(runtime, turn)
      || !turn.awaitingNativeContinuation || turn.terminalClaimed || turn.managedAuthorityRevoked) return;
    const pending = [...turn.managedNotifications.values()].filter((notification) => !notification.delivered);
    if (pending.length === 0) return;
    const uuid = pending[0]!.uuid.toLowerCase();
    const content = pending.map((notification) => managedTaskNotificationText(notification)).join("\n");
    const signal = AbortSignal.any([
      turn.context.signal,
      runtime.abortController.signal,
      turn.managedNotificationCancellation.signal
    ]);
    turn.managedNotificationPump = waitFor(runtime.gate.offer({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      origin: { kind: "task-notification" },
      uuid
    }, () => {
      turn.managedNotificationDispatched = true;
      addBoundedIdentity(turn.managedContinuationUuids, uuid);
      for (const notification of pending) notification.delivered = true;
    }, signal, () => {
      if (!this.#isTurnCurrent(runtime, turn) || !turn.awaitingNativeContinuation
        || turn.terminalClaimed || turn.managedAuthorityRevoked) {
        throw new Error("The managed task notification no longer owns a continuation.");
      }
    }), this.#admissionTimeoutMs, signal,
    () => new Error("The managed task notification was not consumed in time."))
      .catch((error: unknown) => {
        if (this.#isTurnCurrent(runtime, turn) && !turn.terminalClaimed && !turn.managedAuthorityRevoked) {
          void this.#handleStreamFailure(runtime, error);
        }
      })
      .finally(() => {
        turn.managedNotificationPump = undefined;
      });
  }

  async #managedChildCwd(runtime: NativeRuntime, requested: string | undefined, sourceRoot = runtime.runtimeWorkspaceRoot): Promise<string> {
    if (requested === undefined) return sourceRoot;
    if (requested.length === 0 || requested.length > 16_384 || requested.trim() !== requested || requested.includes("\0")) {
      throw new Error("The delegated working directory is invalid.");
    }
    if (runtime.remote) {
      const paths = normalizedAbsoluteRemotePath(runtime.runtimeWorkspaceRoot, "posix") ? remotePath : win32Path;
      const normalized = paths.normalize(requested);
      if (!paths.isAbsolute(requested) || normalized !== requested
        || !managedPathWithin(requested, [sourceRoot], true)) {
        throw new Error("The delegated working directory is outside the remote Target.");
      }
      return requested;
    }
    await validateCanonicalDirectory(requested, "Delegated working directory");
    const roots = [sourceRoot, ...runtime.additionalDirectories.map((directory) => directory.path)];
    if (!managedPathWithin(requested, roots, false)) {
      throw new Error("The delegated working directory is outside its approved roots.");
    }
    return normalize(requested);
  }

  #hostedToolDenial(runtime: NativeRuntime, toolName: string, input: Readonly<Record<string, unknown>>): string | undefined {
    const hosted = runtime.baseContext.hostedExecution;
    if (!hosted) return undefined;
    try { assertHostedExecution(hosted); } catch { return "The task execution authority is no longer current."; }
    if ((CLAUDE_HOSTED_DISALLOWED_TOOLS as readonly string[]).includes(toolName)) {
      return "Use the Source MCP tools; this native tool would run on the model computer.";
    }
    const sourcePrefix = `mcp__${claudeMcpServerName(CLAUDE_HOSTED_EXECUTOR_SERVER)}__`;
    if (toolName.startsWith(sourcePrefix)) {
      return createClaudeHostedTools(hosted).some(tool => toolName === sourcePrefix + tool.name)
        ? undefined : "The Source tool is outside this Query's frozen catalog.";
    }
    if (toolName === "Agent" || toolName === "Task" || toolName === CLAUDE_MANAGED_AGENT_TOOL_NAME) {
      if (input["isolation"] !== undefined && input["isolation"] !== null) return "Start the subagent without isolation; its checkout belongs to the task computer.";
      const model = input["model"];
      if (hosted.trust === "guest" && model !== undefined && model !== "inherit"
        && (typeof model !== "string" || !hosted.modelIds.includes(model))) return "The shared Provider does not allow this delegated model.";
      return undefined;
    }
    if (toolName.startsWith("mcp__")) {
      try {
        runtime.mcpLease?.assertCurrent();
        if (runtime.mcpLease?.tools.some(tool => toolName === `mcp__${claudeMcpServerName(tool.serverId)}__${tool.name}`)) return undefined;
      } catch { return "The task's Source MCP catalog is no longer current."; }
      return "This MCP service does not belong to the task's Source catalog.";
    }
    if (hosted.trust === "guest" && !(CLAUDE_HOSTED_GUEST_TOOLS as readonly string[]).includes(toolName)) {
      return "This native tool is unavailable in an isolated shared task.";
    }
    return undefined;
  }

  async #nativeToolAuthorizationHook(runtime: NativeRuntime, input: ClaudeSdkHookInput, _toolUseId: string | undefined, signal: AbortSignal,
    directories = runtime.additionalDirectories, cwd = runtime.runtimeWorkspaceRoot): Promise<ClaudeSdkHookOutput> {
    if (input.hook_event_name !== "PreToolUse") return { continue: true };
    const originatingTurn = runtime.activeTurn;
    const context = originatingTurn?.context ?? runtime.baseContext, authority = context.nativeToolAuthorization;
    const denied = (reason: string): ClaudeSdkHookOutput => ({ continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
    try {
      signal.throwIfAborted(); runtime.assertRuntimeCurrent();
      context.assertExtraDirectoriesCurrent?.(directories);
      const toolInput = structuredClone(input.tool_input) as Record<string, unknown>;
      if (isUnparsedToolInput(toolInput)) return denied("The tool input is incomplete.");
      if (input.tool_name === "Bash" && typeof toolInput?.["command"] === "string" && isDesktopInputCommand(toolInput["command"])) {
        return denied(DESKTOP_INPUT_DENIAL);
      }
      if (context.hostedExecution) {
        const reason = this.#hostedToolDenial(runtime, input.tool_name, toolInput);
        if (reason) return denied(reason);
      }
      if (runtime.runtimePolicy === "review_read_only") {
        const review = await persistentSideChatReadDecision(runtime.baseContext, runtime.target.workspaceRoot, input.tool_name, toolInput);
        if (review.behavior === "deny") return denied(review.message);
      }
      const directoryDecision = async (authorizationRevision?: string) => {
        const scope = runtime.runtimePolicy === "standard" && !runtime.remote && !context.hostedExecution
          ? await readOnlyExtraDirectoryToolDecision(cwd, directories, input.tool_name, toolInput) : undefined;
        signal.throwIfAborted();
        runtime.assertRuntimeCurrent();
        context.assertExtraDirectoriesCurrent?.(directories);
        authority?.assertCurrent(authorizationRevision);
        if (JSON.stringify(input.tool_input) !== JSON.stringify(toolInput)
          || (scope?.behavior === "allow" && (originatingTurn === undefined || !this.#isTurnCurrent(runtime, originatingTurn)))) {
          return { behavior: "deny" as const, message: "The native action changed while its authorization was being reviewed." };
        }
        return scope;
      };
      const useDirectoryPermission = (scope: ClaudePermissionResult | undefined): ClaudeSdkHookOutput =>
        scope?.behavior === "deny" ? denied(scope.message) : scope === undefined ? { continue: true }
          : { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow",
            updatedInput: scope.updatedInput, permissionDecisionReason: "The exact file is covered by an approved read-only directory." } };
      signal.throwIfAborted(); runtime.assertRuntimeCurrent();
      if (JSON.stringify(input.tool_input) !== JSON.stringify(toolInput)) return denied("The native action changed while its authorization was being reviewed.");
      if (!authority) return useDirectoryPermission(await directoryDecision());
      authority.assertCurrent();
      const managedMcp = runtime.mcpLease?.tools.find(tool => input.tool_name === `mcp__${claudeMcpServerName(tool.serverId)}__${tool.name}`);
      const result = await authority.review({ toolName: managedMcp ? `mcp__${managedMcp.serverId}__${managedMcp.name}` : input.tool_name, input: toolInput, signal });
      if (result.verdict === "block") return denied(result.reason ?? "The current delegated task authorization denied this action.");
      const scope = await directoryDecision(result.authorizationRevision);
      if (scope?.behavior === "deny") return denied(scope.message);
      if (result.verdict === "default") return result.unavailable ? { continue: true } : useDirectoryPermission(scope);
      if (result.verdict === "ask") {
        // The service MCP facade evaluates the actual catalog identity again
        // immediately before execution and owns its one permission prompt.
        if (managedMcp) return { continue: true };
        const turn = originatingTurn;
        if (!turn || !this.#isTurnCurrent(runtime, turn)) return denied("The native operation has no active owner permission channel.");
        const requestId = `native-policy-${randomUUID()}`, options = { signal, requestId, toolUseID: _toolUseId ?? input.tool_use_id };
        const answer = await this.#requestInteraction(runtime, turn, { id: interactionId(runtime, requestId), kind: "permission", title: "Allow native tool?",
          toolName: input.tool_name, summary: permissionSummary(input.tool_name, toolInput, options, this.#projection, input.cwd), risk: permissionRisk(input.tool_name),
          choices: ["allow_once", "deny_once"] }, signal, options.toolUseID);
        if (permissionSelection(answer) !== "allow_once") return denied("The owner denied this native operation.");
        const currentScope = await directoryDecision(result.authorizationRevision);
        if (currentScope?.behavior === "deny") return denied(currentScope.message);
        if (!this.#isTurnCurrent(runtime, turn)) return denied("The native action changed while permission was pending.");
        return { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: currentScope?.updatedInput ?? toolInput,
          permissionDecisionReason: "The owner approved this exact native operation once." } };
      }
      return { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: result.verdict,
        permissionDecisionReason: result.reason ?? "Host-verified delegated task scope.",
        ...(result.verdict === "allow" ? { updatedInput: scope?.updatedInput ?? toolInput } : {}) } };
    } catch { return denied("The originating delegated task authority changed before native execution."); }
  }

  async #canUseTool(
    runtime: NativeRuntime,
    toolName: string,
    input: Readonly<Record<string, unknown>>,
    options: ClaudeCanUseToolOptions
  ): Promise<ClaudePermissionResult> {
    if (isUnparsedToolInput(input)) return { behavior: "deny", message: "The tool input is incomplete." };
    if (toolName === "Bash" && typeof input["command"] === "string" && isDesktopInputCommand(input["command"])) {
      return { behavior: "deny", message: DESKTOP_INPUT_DENIAL };
    }
    const turn = runtime.activeTurn;
    if (turn === undefined || !this.#isTurnCurrent(runtime, turn) || options.signal.aborted) {
      return { behavior: "deny", message: "The originating turn is no longer active." };
    }
    if (!turn.nativeIdentityConfirmed) {
      return { behavior: "deny", message: "The native Session identity has not been confirmed for this turn." };
    }
    await raceAbort(turn.eventsReady.promise, options.signal);
    if (!this.#isTurnCurrent(runtime, turn) || options.signal.aborted) {
      return { behavior: "deny", message: "The originating turn is no longer active." };
    }
    const directories = runtime.additionalDirectories;
    try { turn.context.assertExtraDirectoriesCurrent?.(directories); }
    catch { return { behavior: "deny", message: "The originating task's extra-directory approvals changed." }; }
    if (runtime.runtimePolicy === "review_read_only") {
      return persistentSideChatReadDecision(runtime.baseContext, runtime.target.workspaceRoot, toolName, input);
    }
    if (turn.context.hostedExecution) {
      const reason = this.#hostedToolDenial(runtime, toolName, input);
      if (reason) return { behavior: "deny", message: reason };
      // The executor on the task computer performs its own current policy and
      // credential review. A second model-computer permission card grants no
      // filesystem authority and would duplicate the Source decision.
      if (toolName.startsWith("mcp__")) {
        return { behavior: "allow", updatedInput: input };
      }
    }
    try { turn.context.nativeToolAuthorization?.assertCurrent(); } catch { return { behavior: "deny", message: "The originating delegated task authority changed." }; }
    const lease = runtime.mcpLease;
    if (!runtime.remote && !turn.context.hostedExecution && lease?.tools.some(tool => tool.approvalInHost
      && toolName === `mcp__${claudeMcpServerName(tool.serverId)}__${tool.name}`)) {
      try { lease.assertCurrent(); } catch { return { behavior: "deny", message: "The approved tool is no longer attached to this task." }; }
      // The original service tool approves the exact selected entries.
      return { behavior: "allow", updatedInput: input };
    }
    const requestId = this.#projection.identifier(options.requestId, "missing-request");
    let fingerprint: string;
    try {
      fingerprint = permissionFingerprint(toolName, input, options.toolUseID) + `:${turn.context.nativeToolAuthorization?.capture() ?? ""}`;
    } catch {
      return { behavior: "deny", message: "The permission request payload exceeded safe limits." };
    }
    const cached = runtime.resolvedPermissions.get(requestId);
    if (cached !== undefined) {
      return cached.fingerprint === fingerprint
        ? cached.result
        : { behavior: "deny", message: "The repeated permission request did not match its original payload." };
    }
    const pending = runtime.pendingPermissions.get(requestId);
    if (pending !== undefined) {
      return pending.fingerprint === fingerprint
        ? pending.promise
        : { behavior: "deny", message: "The repeated permission request did not match its original payload." };
    }
    if (runtime.pendingPermissions.size >= MAX_PENDING_INTERACTIONS) {
      return { behavior: "deny", message: "Too many permission requests are already pending." };
    }
    const decisionPromise = this.#resolveToolInteraction(runtime, turn, toolName, input, options)
      .then((result) => {
        turn.context.assertExtraDirectoriesCurrent?.(directories);
        return result;
      })
      .catch((): ClaudePermissionResult => ({
        behavior: "deny",
        message: "The permission decision could not be completed safely."
      }))
      .then((result) => {
        if (this.#isTurnCurrent(runtime, turn)) {
          runtime.resolvedPermissions.set(requestId, { fingerprint, result });
          trimMap(runtime.resolvedPermissions, MAX_INTERACTION_CACHE);
        }
        return result;
      })
      .finally(() => runtime.pendingPermissions.delete(requestId));
    runtime.pendingPermissions.set(requestId, { fingerprint, promise: decisionPromise });
    return decisionPromise;
  }

  async #resolveToolInteraction(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    toolName: string,
    input: Readonly<Record<string, unknown>>,
    options: ClaudeCanUseToolOptions
  ): Promise<ClaudePermissionResult> {
    if (toolName === "AskUserQuestion") return this.#askUserQuestion(runtime, turn, input, options);
    if (toolName === "ExitPlanMode") return this.#reviewPlan(runtime, turn, input, options);
    const authorizationRevision = turn.context.nativeToolAuthorization?.capture();
    const interaction: InteractionPayload = {
      id: interactionId(runtime, options.requestId),
      kind: "permission",
      title: this.#projection.identifier(options.title, `${toolName} requests permission`),
      toolName: this.#projection.identifier(toolName, "Tool"),
      summary: permissionSummary(toolName, input, options, this.#projection),
      risk: permissionRisk(toolName),
      choices: ["allow_once", "allow_for_session", "deny_once"]
    };
    const decision = await this.#requestInteraction(runtime, turn, interaction, options.signal, options.toolUseID);
    try { turn.context.nativeToolAuthorization?.assertCurrent(authorizationRevision); } catch { return { behavior: "deny", message: "The originating delegated task authority changed while permission was pending." }; }
    if (!this.#isTurnCurrent(runtime, turn) || options.signal.aborted) {
      return { behavior: "deny", message: "The permission request expired." };
    }
    const selected = permissionSelection(decision);
    if (selected === "allow_once" || selected === "allow_for_session") {
      const updatedPermissions = selected === "allow_for_session"
        ? safePermissionUpdates(options.suggestions ?? [], runtime.target.trusted)
        : [];
      return {
        behavior: "allow",
        updatedInput: input,
        ...(updatedPermissions.length === 0 ? {} : { updatedPermissions })
      };
    }
    return { behavior: "deny", message: "The user denied this tool request." };
  }

  async #askUserQuestion(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    input: Readonly<Record<string, unknown>>,
    options: ClaudeCanUseToolOptions
  ): Promise<ClaudePermissionResult> {
    const rawQuestions = Array.isArray(input["questions"]) ? input["questions"].slice(0, 20) : [];
    if (rawQuestions.length === 0) {
      return { behavior: "deny", message: "The native question payload was invalid." };
    }
    const fields: Extract<InteractionPayload, { kind: "question" }>["fields"][number][] = [];
    const originals: { readonly question: string; readonly choices: ReadonlyMap<string, string>; readonly multi: boolean }[] = [];
    for (let index = 0; index < rawQuestions.length; index += 1) {
      const question = record(rawQuestions[index]) ?? {};
      const label = this.#projection.identifier(question["question"], `Question ${index + 1}`);
      const header = this.#projection.text(question["header"], 128);
      const rawOptions = Array.isArray(question["options"]) ? question["options"].slice(0, 50) : [];
      const choices = rawOptions.flatMap((rawOption, optionIndex) => {
        const option = record(rawOption);
        if (option === undefined) return [];
        const optionLabel = this.#projection.identifier(option["label"], `Option ${optionIndex + 1}`);
        return [{
          id: `q${index}o${optionIndex}`,
          label: optionLabel,
          description: this.#projection.text(option["description"], 512)
        }];
      });
      const choiceMap = new Map(choices.map((choice) => [choice.id, choice.label]));
      const multi = question["multiSelect"] === true;
      originals.push({ question: stringValue(question["question"]) ?? label, choices: choiceMap, multi });
      if (choices.length === 0) {
        fields.push({
          id: `q${index}`,
          label,
          description: header,
          required: false,
          kind: "text",
          multiline: false
        });
      } else if (multi) {
        fields.push({
          id: `q${index}`,
          label,
          description: header,
          required: false,
          kind: "multiple",
          choices,
          defaultChoiceIds: [],
          minimumSelections: 1,
          allowOther: true
        });
      } else {
        fields.push({
          id: `q${index}`,
          label,
          description: header,
          required: false,
          kind: "single",
          choices,
          allowOther: true
        });
      }
    }
    const interaction: InteractionPayload = {
      id: interactionId(runtime, options.requestId),
      kind: "question",
      title: this.#projection.identifier(options.title, "Claude Code needs input"),
      prompt: "Answer or skip each question to continue the native turn.",
      fields
    };
    const decision = await this.#requestInteraction(runtime, turn, interaction, options.signal, options.toolUseID);
    if (decision.kind === "cancelled" && decision.questionDenial) {
      return { behavior: "deny", message: decision.questionDenial };
    }
    if (decision.kind !== "question" || !this.#isTurnCurrent(runtime, turn) || options.signal.aborted) {
      return { behavior: "deny", message: "The user did not answer the question." };
    }
    const answers: Record<string, string> = {};
    for (let index = 0; index < originals.length; index += 1) {
      const original = originals[index];
      if (original === undefined) continue;
      const value = decision.answers[`q${index}`];
      const labels = value === undefined
        ? []
        : value.kind === "text"
          ? [value.value]
          : value.kind === "boolean"
            ? [String(value.value)]
            : value.kind === "single"
              ? value.selection.kind === "choice"
                ? [original.choices.get(value.selection.choiceId) ?? value.selection.choiceId]
                : [value.selection.text]
              : [
                  ...value.choiceIds.map((choiceId) => original.choices.get(choiceId) ?? choiceId),
                  ...(value.otherText === undefined ? [] : [value.otherText])
                ];
      answers[original.question] = original.multi && labels.length > 0 ? JSON.stringify(labels) : (labels[0] ?? "");
    }
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }

  async #reviewPlan(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    input: Readonly<Record<string, unknown>>,
    options: ClaudeCanUseToolOptions
  ): Promise<ClaudePermissionResult> {
    const markdown = this.#projection.text(input["plan"] ?? input["content"] ?? "Review the proposed plan.");
    const editable = typeof input["plan"] === "string" && markdown.trim() !== "" && markdown.length <= MAXIMUM_EDITABLE_PLAN_LENGTH;
    const interaction: InteractionPayload = {
      id: interactionId(runtime, options.requestId),
      kind: "plan_review",
      title: this.#projection.identifier(options.title, "Review plan"),
      markdown,
      choices: ["execute", "stay", "refine"],
      ...(editable ? { editable: true } : {})
    };
    const decision = await this.#requestInteraction(runtime, turn, interaction, options.signal, options.toolUseID);
    if (decision.kind === "plan_review" && decision.decision === "execute"
      && this.#isTurnCurrent(runtime, turn) && !options.signal.aborted) {
      return { behavior: "allow", updatedInput: decision.editedPlan === undefined ? input : { ...input, plan: decision.editedPlan } };
    }
    const feedback = decision.kind === "plan_review"
      ? this.#projection.text(decision.feedback, 2048)
      : "";
    return {
      behavior: "deny",
      message: feedback.length === 0 ? "The user chose not to execute the plan." : feedback
    };
  }

  async #requestInteraction(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    interaction: InteractionPayload,
    signal: AbortSignal,
    toolCallId?: string
  ): Promise<InteractionDecision> {
    const decision = await raceAbort(turn.context.requestInteraction(interaction, { signal, ...(toolCallId && { toolCallId }) }), signal);
    if (decision === undefined) return { kind: "cancelled" };
    if (!this.#isTurnCurrent(runtime, turn)) return { kind: "cancelled" };
    return decision;
  }

  #observeParentStream(turn: ActiveTurn, envelope: Readonly<Record<string, unknown>> | undefined): void {
    const event = record(envelope?.["event"]);
    const type = stringValue(event?.["type"]);
    if (type === "message_start") {
      if (turn.parentStreamSegment !== undefined) turn.parentGenerationReliable = false;
      const message = record(event?.["message"]);
      const usage = record(message?.["usage"]);
      const initialOutputTokens = finite(usage?.["output_tokens"]);
      turn.parentStreamSegment = {
        startedAt: this.#now(),
        messageId: stringValue(message?.["id"]),
        inputTokens: nonNegativeFinite(usage?.["input_tokens"]),
        cacheReadTokens: nonNegativeFinite(usage?.["cache_read_input_tokens"]),
        cacheWriteTokens: nonNegativeFinite(usage?.["cache_creation_input_tokens"]),
        ...(initialOutputTokens === undefined || initialOutputTokens < 0
          ? {}
          : { outputTokens: initialOutputTokens })
      };
      turn.parentStreamMessages += 1;
      return;
    }
    if (type === "message_delta") {
      const segment = turn.parentStreamSegment;
      const usage = record(event?.["usage"]);
      const outputTokens = finite(usage?.["output_tokens"]);
      if (segment === undefined || outputTokens === undefined || outputTokens < 0) {
        turn.parentGenerationReliable = false;
        return;
      }
      segment.outputTokens = outputTokens;
      return;
    }
    if (type !== "message_stop") return;
    const segment = turn.parentStreamSegment;
    turn.parentStreamSegment = undefined;
    if (segment === undefined) {
      turn.parentGenerationReliable = false;
      return;
    }
    const endedAt = this.#now();
    if (endedAt < segment.startedAt || segment.outputTokens === undefined) {
      turn.parentGenerationReliable = false;
      return;
    }
    turn.parentGenerationDurationMs += endedAt - segment.startedAt;
    const usage = turn.parentStreamUsage;
    const inputTokens = usage.inputTokens + segment.inputTokens;
    const outputTokens = usage.outputTokens + segment.outputTokens;
    const cacheReadTokens = usage.cacheReadTokens + segment.cacheReadTokens;
    const cacheWriteTokens = usage.cacheWriteTokens + segment.cacheWriteTokens;
    turn.parentStreamUsage = {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
      cost: 0
    };
  }

  #generationProjection(
    turn: ActiveTurn,
    resultUsage: UsageSnapshot,
    resultDurationMs: number | undefined
  ): { readonly usage: UsageSnapshot; readonly durationMs?: number; readonly reliable: boolean } {
    if (!turn.childOutputObserved) {
      return {
        usage: resultUsage,
        ...(resultDurationMs === undefined ? {} : { durationMs: resultDurationMs }),
        reliable: resultDurationMs !== undefined
      };
    }
    if (turn.parentStreamSegment !== undefined) turn.parentGenerationReliable = false;
    if (turn.parentStreamMessages === 0 || turn.parentAssistantMessages > turn.parentStreamMessages) {
      turn.parentGenerationReliable = false;
    }
    const streamedUsageAvailable = turn.parentStreamMessages > 0
      && turn.parentStreamUsage.totalTokens > 0;
    const durationMs = turn.parentGenerationDurationMs > 0
      ? turn.parentGenerationDurationMs
      : undefined;
    return {
      usage: streamedUsageAvailable ? turn.parentStreamUsage : resultUsage,
      ...(durationMs === undefined ? {} : { durationMs }),
      reliable: turn.parentGenerationReliable && streamedUsageAvailable && durationMs !== undefined
    };
  }

  async #publishNativeTaskEmissions(
    runtime: NativeRuntime,
    emissions: readonly NativeTaskEmission[]
  ): Promise<void> {
    try {
      for (const emission of emissions) {
        if (!this.#matchesContext(runtime, emission.context)) return;
        const fields: Record<string, string | number | boolean> = {
          queryGeneration: runtime.queryGeneration,
          sessionGeneration: runtime.sessionGeneration,
          nativeTaskProjection: true
        };
        if (runtime.backendInstanceGeneration !== undefined) {
          fields["backendInstanceGeneration"] = runtime.backendInstanceGeneration;
        }
        await emission.context.emit(emission.payload, { namespace: "claude-code.native_tasks", fields });
      }
    } finally {
      for (const notification of runtime.nativeTasks.takeWakeNotifications()) {
        const turn = runtime.activeTurn;
        if (turn?.context !== notification.context || turn.terminalClaimed) continue;
        if (runtime.managedChildren.get(notification.rawTaskId)?.parentRawTaskId !== undefined || runtime.childNativeTaskOwners.has(notification.rawTaskId)) continue;
        if (notification.state === "stopped") {
          turn.pendingContinuationTaskIds.delete(notification.rawTaskId);
          continue;
        }
        addManagedContinuationIdentity(turn, notification.rawTaskId);
      }
      for (const terminated of runtime.nativeTasks.takeTerminatedTools()) {
        const turn = runtime.activeTurn;
        if (turn?.context === terminated.context) {
          await this.#releaseManagedSubtaskLease(runtime, turn, terminated.toolUseId);
        }
      }
    }
  }

  async #settleSteers(
    runtime: NativeRuntime, turn: ActiveTurn, outcome: "completed" | "aborted" | "failed", error?: PublicError
  ): Promise<void> {
    for (const steer of turn.steers.values()) {
      if (!steer.accepted || steer.terminalClaimed) continue;
      steer.terminalClaimed = true;
      await steer.eventsReady.promise;
      if (error !== undefined) await this.#emit(runtime, turn, { type: "error", error, terminal: true }, steer.context);
      await this.#emit(runtime, turn, { type: "done", outcome }, steer.context);
    }
  }

  async #emit(runtime: NativeRuntime, turn: ActiveTurn, payload: EventPayload, context = turn.context, observations?: AdapterEventMetadata["fields"]): Promise<boolean> {
    if (!this.#isTurnCurrent(runtime, turn) || !this.#matchesContext(runtime, context)) return false;
    const fields: Record<string, string | number | boolean> = {
      ...observations,
      queryGeneration: runtime.queryGeneration,
      sessionGeneration: runtime.sessionGeneration
    };
    if (runtime.backendInstanceGeneration !== undefined) {
      fields["backendInstanceGeneration"] = runtime.backendInstanceGeneration;
    }
    await (context === turn.context ? turn.partnerLearningTurn?.emit ?? context.emit : context.emit)(
      redactClaudeMemoryToolEvent(payload), { namespace: "claude-code", fields });
    return this.#isTurnCurrent(runtime, turn);
  }

  async #runControl(
    runtime: NativeRuntime,
    context: AdapterContext,
    phase: string,
    operation: () => Promise<void>
  ): Promise<void> {
    try {
      await operation();
    } catch {
      throw claudeCodeError("NATIVE_CONTROL_UNKNOWN", "The native control outcome is unknown.", phase, {
        retryable: true,
        stateMayHaveChanged: true,
        recovery: "Inspect the native Session state before retrying."
      });
    }
    this.#assertCurrent(runtime, context);
  }

  async #stopOwnedNativeTask(runtime: NativeRuntime, rawTaskId: string): Promise<void> {
    const managed = runtime.managedChildren.get(rawTaskId);
    if (managed !== undefined) {
      if (managed.terminal) return;
      managed.stopping = true;
      this.#cancelManagedDescendants(runtime, managed);
      const query = managed.query;
      if (query !== undefined) {
        const receipt = await query.interrupt();
        if (receipt === undefined || !Array.isArray(receipt.still_queued) || receipt.still_queued.length > 0) {
          throw new Error("The delegated Query did not confirm interruption.");
        }
      }
      managed.grant.cancellation.abort(new Error("The delegated task was stopped."));
      try { query?.close(); } catch { /* The child cancellation fence remains authoritative. */ }
      await this.#finishManagedChild(runtime, managed, "stopped", "The delegated model request was stopped.");
      await managed.result;
      return;
    }
    const childOwner = runtime.childNativeTaskOwners.get(rawTaskId);
    if (childOwner !== undefined) {
      await childOwner.query.stopTask(childOwner.rawTaskId);
      return;
    }
    await runtime.query.stopTask(rawTaskId);
  }

  async #runIdleControl(
    runtime: NativeRuntime,
    context: AdapterContext,
    phase: string,
    operation: (acknowledge: () => void) => Promise<void>
  ): Promise<void> {
    this.#requireIdleRuntime(context);
    if (context.signal.aborted) {
      throw claudeCodeError("NATIVE_CONTROL_ABORTED", "The native control was cancelled before dispatch.", phase);
    }
    const token = Symbol();
    const lifetime = new AbortController();
    const signal = AbortSignal.any([context.signal, runtime.abortController.signal, lifetime.signal]);
    const unknownOutcome = () => claudeCodeError(
      "NATIVE_CONTROL_UNKNOWN", "The native control outcome is unknown.", phase, {
        retryable: true,
        stateMayHaveChanged: true,
        recovery: "Detach and resume the native Session before restoring its controls."
      }
    );
    runtime.pendingControl = token;
    const acknowledge = () => {
      signal.throwIfAborted();
      this.#assertCurrent(runtime, context, context.binding);
      if (runtime.pendingControl !== token) throw unknownOutcome();
    };
    try {
      await waitFor(operation(acknowledge), this.#initializationTimeoutMs, signal, unknownOutcome);
      acknowledge();
    } catch {
      if (this.#isRuntimeCurrent(runtime)) runtime.controlUncertain = true;
      throw unknownOutcome();
    } finally {
      lifetime.abort();
      if (runtime.pendingControl === token) runtime.pendingControl = undefined;
    }
  }

  async #publishFastModeStatus(
    runtime: NativeRuntime,
    turn: ActiveTurn,
    envelope: Readonly<Record<string, unknown>>
  ): Promise<void> {
    if (!this.#isTurnCurrent(runtime, turn)) return;
    const observation = readFastModeObservation(envelope) ?? runtime.fastModeObservation;
    if (observation === undefined) return;
    runtime.fastModeObservation = observation;
    const text = fastModeStatusText(observation);
    if (runtime.publishedFastModeStatus === text) return;
    if (await this.#emit(runtime, turn, { type: "status", key: "claude-code.fast-mode", text })) {
      runtime.publishedFastModeStatus = text;
    }
  }

  async #retireRuntime(
    runtime: NativeRuntime,
    waitForConsumer = true,
    taskFailure?: PublicError,
    retirementError?: (stateMayHaveChanged: boolean) => JokoError,
    pendingAdmissionFailure?: unknown
  ): Promise<void> {
    if (runtime.retirementConfirmed) return;
    if (!runtime.closed) {
      const retiringTurn = runtime.activeTurn;
      const retiringTurnFailure = retirementError !== undefined
        && retiringTurn?.nativeIdentityConfirmed === true
        && !retiringTurn.terminalClaimed
        ? taskFailure ?? retirementError(true).publicError
        : undefined;
      if (retiringTurn !== undefined) {
        retiringTurn.stopping = true;
        // Own the terminal synchronously before retirement awaits native or
        // Host work. A late Result will observe this latch and be discarded.
        retiringTurn.terminalClaimed = true;
        if (retiringTurnFailure !== undefined) retiringTurn.eventsReady.resolve(undefined);
        retiringTurn.mcpCallCancellation.abort();
        const restoration = this.#releaseManagedTurnLeases(runtime, retiringTurn, false);
        if (restoration !== undefined) await restoration;
        retiringTurn.interruptConfirmation?.reject(turnAbortUnknown("The runtime retired before interrupt confirmation.")());
        for (const steer of retiringTurn.steers.values()) {
          steer.admission.reject(retirementError?.(steer.consumed)
            ?? dispatchError("The runtime retired before same-turn admission was confirmed.", steer.consumed));
          steer.cancellation.abort(retirementError?.(steer.consumed) ?? steerNotActive());
        }
      }
      runtime.inputPreparation?.abort(retirementError?.(false) ?? claudeCodeError(
        "BACKEND_GENERATION_MISMATCH",
        "The native runtime was retired before input preparation finished.",
        "generation",
        { recovery: "Refresh Session state before retrying." }
      ));
      if (runtime.activeTurn !== undefined) this.#clearNativeContinuation(runtime.activeTurn);
      if (runtime.nativeTaskProjectionEnabled) {
        try {
          await this.#publishNativeTaskEmissions(
            runtime,
            runtime.nativeTasks.terminateActive(taskFailure === undefined ? "stopped" : "failed", taskFailure)
          );
        } catch {
          // Runtime retirement remains authoritative when terminal task publication fails.
        }
      }
      if (retiringTurn !== undefined && retiringTurnFailure !== undefined) {
        try {
          await this.#emit(runtime, retiringTurn, {
            type: "error",
            error: retiringTurnFailure,
            terminal: true
          });
        } catch {
          // The claimed terminal still prevents a competing native Result.
        }
        try {
          await this.#emit(runtime, retiringTurn, { type: "done", outcome: "failed" });
        } catch {
          // Retirement remains authoritative if terminal publication fails.
        }
      }
      runtime.managedRoute?.dispose();
      runtime.mcpLease?.release();
      runtime.closed = true;
      const reason = retirementError?.(runtime.activeTurn?.inputConsumed === true)
        ?? pendingAdmissionFailure
        ?? new Error("The native runtime was retired.");
      runtime.storedInitialization?.reject(reason);
      runtime.activeTurn?.admission.reject(reason);
      runtime.activeTurn?.eventsReady.resolve(undefined);
      runtime.gate.close(reason);
      runtime.abortController.abort(reason);
      try {
        runtime.query.close();
      } catch {
        // The AbortController and closed generation fence remain authoritative.
      }
    }
    let sourceReservation = false;
    let sourceFenceUnknown = false;
    try { sourceReservation = await runtime.sdkRuntime.freshContexts?.hasPendingSource({
      sourceSessionId: runtime.productSessionId, sourceBinding: runtime.binding
    }) === true; }
    catch { sourceReservation = true; sourceFenceUnknown = true; }
    if (sourceReservation) runtime.requiresConfirmedRetirement = true;
    if (!runtime.processRetirementConfirmed
      && (runtime.remote || runtime.storedSessionAccess !== undefined || runtime.freshContext !== undefined || runtime.requiresConfirmedRetirement)) {
      try {
        await runtime.sdkRuntime.retireQuery(runtime.query, this.#teardownTimeoutMs);
        runtime.assertRuntimeRetirementCurrent();
        runtime.processRetirementConfirmed = true;
      } catch {
        if (runtime.mcpLease && !runtime.remote && !runtime.storedSessionAccess && !runtime.freshContext && !sourceReservation) {
          throw claudeCodeError(
            "MCP_QUERY_RETIREMENT_UNKNOWN",
            "The MCP-enabled Claude Code Query did not confirm exact process retirement.",
            "session_close",
            { retryable: true, stateMayHaveChanged: true,
              recovery: "Keep the original Session fenced and confirm retirement before reopening its tools." }
          );
        }
        throw runtime.remote
          ? claudeCodeError(
              "REMOTE_QUERY_RETIREMENT_UNKNOWN",
              "The remote Claude Code Query did not confirm exact process retirement.",
              "session_close",
              {
                retryable: true,
                stateMayHaveChanged: true,
                recovery: "Reconnect the exact Remote Host and inspect the native Session before resuming it."
              }
            )
          : claudeCodeError(
              runtime.storedSessionAccess === undefined ? "FRESH_CONTEXT_QUERY_RETIREMENT_UNKNOWN" : "STORED_QUERY_RETIREMENT_UNKNOWN",
              "The durable Claude Code Query did not confirm exact process retirement.",
              "session_close",
              {
                retryable: true,
                stateMayHaveChanged: true,
                recovery: "Keep the exact stored Session fenced and retry retirement before resuming it."
              }
            );
      }
    }
    if (sourceFenceUnknown) throw freshContextUnknown("The source Query retired, but its durable context authority could not be read.");
    if (sourceReservation) {
      try { await runtime.sdkRuntime.freshContexts!.markSourceRetired({
        sourceSessionId: runtime.productSessionId, sourceBinding: runtime.binding
      }); }
      catch { throw freshContextUnknown("The source Query retired, but its durable context fence could not be confirmed."); }
    }
    runtime.retirementConfirmed = true;
    await runtime.nativeSkills?.dispose();
    if (this.#sessions.get(runtime.productSessionId) === runtime) {
      this.#sessions.delete(runtime.productSessionId);
    }
    if (waitForConsumer) await settleWithin(runtime.consumer, this.#teardownTimeoutMs);
  }

  async #retireAuthorizedRuntimes(): Promise<void> {
    const runtimes = [...this.#sessions.values()].filter((runtime) => runtime.managedRoute === undefined);
    await Promise.all(runtimes.map(async (runtime) => {
      await this.#retireRuntime(
        runtime,
        false,
        providerAuthenticationRevoked(true).publicError,
        providerAuthenticationRevoked
      );
      // Remote and Store-backed Queries already receive exact process
      // retirement inside the ordinary runtime-retirement owner. Other local
      // Queries need the additional SDK confirmation before their credential
      // may be deleted.
      if (runtime.remote || runtime.storedSessionAccess !== undefined || runtime.freshContext !== undefined || runtime.requiresConfirmedRetirement) return;
      try {
        await runtime.sdkRuntime.retireQuery(runtime.query, this.#teardownTimeoutMs);
        runtime.assertRuntimeCurrent();
      } catch {
        // Preserve the exact closed runtime as a retry handle until process
        // retirement is confirmed; managed routes remain independently owned.
        if (!this.#sessions.has(runtime.productSessionId)) {
          this.#sessions.set(runtime.productSessionId, runtime);
        }
        throw claudeCodeError(
          "CLAUDE_CODE_AUTH_RUNTIME_RETIREMENT_UNKNOWN",
          "The credential-bearing Claude Code Query did not confirm exact process retirement.",
          "session_close",
          {
            retryable: true,
            stateMayHaveChanged: true,
            recovery: "Keep the Provider fenced and inspect the exact native Query before retrying sign-out."
          }
        );
      }
      if (this.#sessions.get(runtime.productSessionId) === runtime) {
        this.#sessions.delete(runtime.productSessionId);
      }
      await settleWithin(runtime.consumer, this.#teardownTimeoutMs);
    }));
  }

  async #claimStoredSession(
    route: Extract<ParsedBindingRoute, { readonly kind: "stored" }>,
    target: TargetDescriptor,
    scoped: ClaudeTargetRuntime
  ): Promise<ClaudeSessionStoreSessionAccess> {
    if (scoped.runtime.storedSessions === undefined
      || route.workspaceAuthority !== claudeWorkspaceAuthority(target)) throw continuityGap();
    try {
      const access = await scoped.runtime.storedSessions.claim({
        workspaceAuthority: route.workspaceAuthority,
        sessionId: route.nativeSessionId
      });
      if (access.workspaceAuthority !== route.workspaceAuthority
        || access.sessionId !== route.nativeSessionId) throw new Error("Stored Session claim returned different authority.");
      return access;
    } catch {
      throw continuityGap();
    }
  }

  async #sessionInfo(
    nativeSessionId: string,
    target: TargetDescriptor,
    signal?: AbortSignal,
    existing?: ClaudeTargetRuntime,
    storedAccess?: ClaudeSessionStoreSessionAccess | ClaudeSessionStoreOperationAccess
  ) {
    try {
      const scoped = existing ?? await this.#targetRuntime(target, signal);
      scoped.assertCurrent();
      if (storedAccess !== undefined && scoped.runtime.storedSessions === undefined) {
        throw new Error("Claude SessionStore authority is unavailable for this Target.");
      }
      const info = storedAccess === undefined
        ? await scoped.runtime.getSessionInfo(nativeSessionId, {
            dir: scoped.workspaceRoot,
            ...(signal === undefined ? {} : { signal })
          })
        : await scoped.runtime.storedSessions!.getSessionInfo(nativeSessionId, {
            dir: scoped.workspaceRoot,
            access: storedAccess,
            ...(signal === undefined ? {} : { signal })
          });
      scoped.assertCurrent();
      return info;
    } catch {
      throw claudeCodeError("NATIVE_SESSION_INSPECTION_FAILED", "The native Session could not be inspected.", "session_inspect", {
        retryable: true,
        stateMayHaveChanged: false,
        recovery: "Verify the SDK installation and native Session store, then retry."
      });
    }
  }

  async #sessionHasHistory(runtime: NativeRuntime, signal: AbortSignal): Promise<boolean> {
    try {
      runtime.assertRuntimeCurrent();
      const messages = await waitFor(runtime.storedSessionAccess === undefined
        ? runtime.sdkRuntime.getSessionMessages(runtime.nativeSessionId, {
            dir: runtime.runtimeWorkspaceRoot,
            limit: 1,
            offset: 0,
            includeSystemMessages: true,
            signal
          })
        : runtime.sdkRuntime.storedSessions!.getSessionMessages(runtime.nativeSessionId, {
            dir: runtime.runtimeWorkspaceRoot,
            limit: 1,
            offset: 0,
            includeSystemMessages: true,
            access: runtime.storedSessionAccess,
            signal
          }), this.#initializationTimeoutMs, signal, () => claudeCodeError(
        "NATIVE_SESSION_INSPECTION_FAILED",
        "The native Session could not be inspected.",
        "session_inspect",
        {
          retryable: true,
          stateMayHaveChanged: false,
          recovery: "Verify the SDK installation and native Session store, then retry."
        }
      ));
      runtime.assertRuntimeCurrent();
      if (!Array.isArray(messages) || messages.length > 1) throw new Error("Invalid native Session history inspection result.");
      return messages.length > 0;
    } catch (error) {
      if (error instanceof JokoError) throw error;
      throw claudeCodeError("NATIVE_SESSION_INSPECTION_FAILED", "The native Session could not be inspected.", "session_inspect", {
        retryable: true,
        stateMayHaveChanged: false,
        recovery: "Verify the SDK installation and native Session store, then retry."
      });
    }
  }

  async #targetRuntime(target: TargetDescriptor, signal?: AbortSignal): Promise<ClaudeTargetRuntime> {
    if (target.remoteWorkspace === undefined) {
      return Object.freeze({
        runtime: this.#runtime,
        workspaceRoot: target.workspaceRoot,
        remote: false,
        assertCurrent: () => {}
      });
    }
    validateRemoteTarget(target);
    if (this.#remoteRuntimes === undefined) {
      throw claudeCodeError(
        "REMOTE_RUNTIME_UNAVAILABLE",
        "The remote Claude Code runtime is unavailable.",
        "target",
        { retryable: true, recovery: "Install the fixed remote runtime for this Target, then retry." }
      );
    }
    try {
      signal?.throwIfAborted();
      const scoped = await this.#remoteRuntimes.resolve(target, signal);
      signal?.throwIfAborted();
      const pathStyle = remoteBindingPathStyle(target.remoteWorkspace)!;
      const expectedRemoteRoot = scoped.workspaceRoot === target.remoteWorkspace.workspaceRoot
        || normalizedAbsoluteRemotePath(target.workspaceRoot, pathStyle)
          && scoped.workspaceRoot === target.workspaceRoot;
      if (!scoped.remote || !expectedRemoteRoot
        || !normalizedAbsoluteRemotePath(scoped.workspaceRoot, pathStyle)) {
        throw new Error("The remote runtime returned a different workspace authority.");
      }
      scoped.assertCurrent();
      this.#resolvedTargetRuntimes.add(scoped.runtime);
      return scoped;
    } catch (error) {
      if (error instanceof JokoError) throw error;
      throw claudeCodeError(
        "REMOTE_RUNTIME_UNAVAILABLE",
        "The remote Claude Code runtime could not be opened for this Target.",
        "target",
        {
          retryable: true,
          stateMayHaveChanged: false,
          recovery: "Reconnect the exact Remote Host, verify its fixed runtime, and retry."
        }
      );
    }
  }

  async #closeSdkRuntimes(): Promise<void> {
    const runtimes = [...this.#resolvedTargetRuntimes];
    const settled = await Promise.allSettled(runtimes.map(async (runtime) => {
      const failures: unknown[] = [];
      try { await runtime.closeSessionOperations(); }
      catch (error) { failures.push(error); }
      try { await runtime.retireOwnedProcesses?.(this.#teardownTimeoutMs); }
      catch (error) { failures.push(error); }
      throwCombinedFailures(failures, "One Claude SDK runtime could not retire.");
    }));
    const failures = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    try { await this.#remoteRuntimes?.close(); }
    catch (error) { failures.push(error); }
    throwCombinedFailures(failures, "Claude SDK runtimes could not all retire.");
  }

  #observeProbe(probe: ClaudeSdkProbe, installed: boolean): void {
    this.#models.clear();
    this.#lastCliVersion = undefined;
    this.#authenticationState = "error";
    if (!installed || probe.initialization === undefined) return;
    this.#observeInitialization(probe.initialization, probe.apiKeySource);
    const cliVersion = this.#projection.text(probe.cliVersion, 128).trim();
    this.#lastCliVersion = cliVersion.length === 0 ? undefined : cliVersion;
  }

  #observeInitialization(
    initialization: ClaudeSdkInitializationResult,
    apiKeySource?: string
  ): void {
    if (!Array.isArray(initialization.models) || initialization.models.length > MAX_DESCRIPTOR_ITEMS) {
      throw nativeEventLimit();
    }
    const models = new Map<string, ClaudeSdkModelInfo>();
    for (const model of initialization.models) {
      if (typeof model.value !== "string" || model.value.trim().length === 0 || model.value.length > 512) {
        throw nativeEventLimit();
      }
      models.set(model.value, model);
    }
    this.#hostedSubscriptionTransport?.assertCurrent();
    this.#hostedSubscriptionTransport?.registerModels?.([...models.values()].map(model => ({ value: model.value,
      ...(model.resolvedModel === undefined ? {} : { resolvedModel: model.resolvedModel }) })));
    this.#models.clear();
    for (const [modelId, model] of models) this.#models.set(modelId, model);
    this.#authenticationState = authenticationStateFor(initialization.account, apiKeySource);
  }

  async #validateExtraDirectories(
    directories: readonly ApprovedDirectory[],
    context: AdapterContext
  ): Promise<readonly ApprovedDirectory[]> {
    const { target } = context;
    if (target.remoteWorkspace !== undefined && directories.length > 0) {
      if (target.remoteWorkspace.kind === "ssh" && context.validateSshExtraDirectories && context.assertExtraDirectoriesCurrent
        && directories.every(row => row.access === "read_write" && normalizedAbsoluteRemotePath(row.path, "posix"))
        && new Set(directories.map(row => row.path)).size === directories.length) {
        await context.validateSshExtraDirectories(directories, context.signal);
        context.assertExtraDirectoriesCurrent(directories);
        return directories.map(row => ({ ...row }));
      }
      throw claudeCodeError(
        "REMOTE_EXTRA_DIRECTORIES_UNSUPPORTED",
        "Remote additional directories require their own Host-bound authority.",
        "extra_directories",
        { recovery: "Remove additional directories from this remote Session and retry." }
      );
    }
    if (directories.some(directory => directory.access === "read_only")) {
      if (this.#lastCliVersion === undefined) await this.describe();
      if (!supportsNativeCliProfile(this.#lastCliVersion)) throw readOnlyExtraDirectoryUnavailable();
    }
    const seen = new Set<string>();
    const validated: ApprovedDirectory[] = [];
    for (const directory of directories) {
      if (directory.access !== "read_write" && directory.access !== "read_only") {
        throw claudeCodeError(
          "EXTRA_DIRECTORY_ACCESS_UNSUPPORTED",
          "Claude Code does not support this additional-directory access level.",
          "extra_directories",
          { recovery: "Choose a supported access level for this Backend." }
        );
      }
      await validateCanonicalDirectory(directory.path, "Additional directory");
      const identity = canonicalPathKey(directory.path);
      if (seen.has(identity)) {
        throw claudeCodeError("EXTRA_DIRECTORY_DUPLICATE", "The additional directory list contains a duplicate path.", "extra_directories", {
          recovery: "Remove duplicate directory entries and retry."
        });
      }
      seen.add(identity);
      validated.push({ ...directory, path: normalize(directory.path) });
    }
    return validated;
  }

  #requireRuntime(context: AdapterContext): NativeRuntime {
    const runtime = this.#sessions.get(context.sessionId);
    if (runtime === undefined) {
      throw claudeCodeError("SESSION_NOT_ATTACHED", "The product Session has no attached native runtime.", "session", {
        recovery: "Resume the native Session before continuing."
      });
    }
    this.#assertCurrent(runtime, context, context.binding);
    return runtime;
  }

  #requireIdleRuntime(context: AdapterContext): NativeRuntime {
    const runtime = this.#requireRuntime(context);
    if (runtime.sdkRuntime.ownsSessionFork(runtime.nativeSessionId)) {
      throw claudeCodeError("SESSION_BUSY", "A native Session copy still owns this history.", "control", {
        recovery: "Wait for the native Session copy to retire before continuing."
      });
    }
    if (runtime.controlUncertain) {
      throw claudeCodeError("NATIVE_CONTROL_UNKNOWN", "A previous native control outcome is unknown.", "control", {
        retryable: true,
        stateMayHaveChanged: true,
        recovery: "Detach and resume the native Session before restoring its controls."
      });
    }
    if (runtime.compacting || runtime.activeTurn !== undefined || runtime.inputPreparation !== undefined || runtime.pendingControl !== undefined) {
      throw claudeCodeError("SESSION_BUSY", "The native control requires an idle Session.", "control", {
        retryable: true,
        recovery: "Wait for the authoritative Result before changing Session controls."
      });
    }
    return runtime;
  }

  #assertStandardRuntime(runtime: NativeRuntime, operation: string): void {
    if (runtime.runtimePolicy === "standard") return;
    throw claudeCodeError(
      "CLAUDE_CODE_REVIEW_OPERATION_DENIED",
      `The isolated reviewer cannot ${operation}.`,
      "dispatch",
      { recovery: "Perform this operation in a standard Session instead." }
    );
  }

  #assertCurrent(runtime: NativeRuntime, context: AdapterContext, binding?: NativeSessionBinding): void {
    try {
      runtime.assertRuntimeCurrent();
    } catch {
      throw claudeCodeError("BACKEND_GENERATION_MISMATCH", "The remote runtime authority no longer matches this request.", "generation", {
        recovery: "Refresh the Remote Host and Session state before retrying."
      });
    }
    if (!this.#matchesContext(runtime, context, binding)) {
      throw claudeCodeError("BACKEND_GENERATION_MISMATCH", "The native runtime fence no longer matches this request.", "generation", {
        recovery: "Refresh Session state before retrying."
      });
    }
  }

  #assertRetirementContext(runtime: NativeRuntime, context: AdapterContext, binding: NativeSessionBinding): void {
    try {
      runtime.assertRuntimeCurrent();
    } catch {
      throw claudeCodeError(
        "BACKEND_GENERATION_MISMATCH",
        "The remote runtime authority no longer matches this retirement request.",
        "generation",
        { recovery: "Reconnect the exact Remote Host before retrying retirement." }
      );
    }
    if ((this.#sessions.get(runtime.productSessionId) !== runtime
        && this.#workingContextRecoveries.get(runtime.productSessionId)?.runtime !== runtime)
      || runtime.productSessionId !== context.sessionId
      || runtime.sessionGeneration !== context.generation
      || runtime.backendInstanceGeneration !== context.backendInstanceGeneration
      || runtime.baseContext.projectSnapshot?.commit !== context.projectSnapshot?.commit
      || runtime.runtimePolicy !== (context.runtimePolicy === "review_read_only" ? "review_read_only" : "standard")
      || runtime.target.id !== context.target.id
      || runtime.target.backendId !== context.target.backendId
      || runtime.target.managed !== context.target.managed
      || runtime.target.trusted !== context.target.trusted
      || !sameTargetWorkspace(runtime.target, context.target)
      || binding.opaqueRef !== runtime.binding.opaqueRef
      || binding.generation !== runtime.binding.generation) {
      throw claudeCodeError(
        "BACKEND_GENERATION_MISMATCH",
        "The retired native runtime fence no longer matches this request.",
        "generation",
        { recovery: "Refresh Session state before retrying retirement." }
      );
    }
  }

  #matchesContext(runtime: NativeRuntime, context: AdapterContext, binding?: NativeSessionBinding): boolean {
    return this.#isRuntimeCurrent(runtime)
      && runtime.productSessionId === context.sessionId
      && runtime.sessionGeneration === context.generation
      && runtime.backendInstanceGeneration === context.backendInstanceGeneration
      && runtime.baseContext.projectSnapshot?.commit === context.projectSnapshot?.commit
      && runtime.runtimePolicy === (context.runtimePolicy === "review_read_only" ? "review_read_only" : "standard")
      && runtime.target.id === context.target.id
      && runtime.target.backendId === context.target.backendId
      && runtime.target.managed === context.target.managed
      && runtime.target.trusted === context.target.trusted
      && sameClaudeHostedExecution(runtime.baseContext.hostedExecution, context.hostedExecution)
      && sameTargetWorkspace(runtime.target, context.target)
      && (binding === undefined || (
        binding.opaqueRef === runtime.binding.opaqueRef
        && binding.generation === runtime.binding.generation
      ));
  }

  #isRuntimeCurrent(runtime: NativeRuntime): boolean {
    if (runtime.closed || runtime.externalTermination || this.#sessions.get(runtime.productSessionId) !== runtime) return false;
    try {
      runtime.assertRuntimeCurrent();
      return true;
    } catch {
      return false;
    }
  }

  #isTurnCurrent(runtime: NativeRuntime, turn: ActiveTurn): boolean {
    return this.#isRuntimeCurrent(runtime)
      && runtime.activeTurn === turn
      && runtime.queryGeneration === turn.queryGeneration
      && runtime.sessionGeneration === turn.sessionGeneration
      && runtime.backendInstanceGeneration === turn.backendInstanceGeneration
      && turn.context.generation === turn.sessionGeneration
      && turn.context.backendInstanceGeneration === turn.backendInstanceGeneration;
  }

  #assertBindingContext(binding: NativeSessionBinding, context: AdapterContext): void {
    this.#assertBackendInstance(context);
    if (binding.generation !== context.generation) {
      throw claudeCodeError("SESSION_GENERATION_MISMATCH", "The native Session binding generation is stale.", "generation", {
        recovery: "Refresh the Session binding before retrying."
      });
    }
    parseBinding(binding);
  }

  #resumeBindingForContext(binding: NativeSessionBinding, context: AdapterContext): NativeSessionBinding {
    this.#assertBackendInstance(context);
    if (!Number.isSafeInteger(context.generation) || context.generation < 0) {
      throw claudeCodeError("SESSION_GENERATION_INVALID", "The Session generation is invalid.", "generation", {
        recovery: "Refresh the Session binding before retrying."
      });
    }
    const nativeSessionId = parseBinding(binding);
    const sameGeneration = binding.generation === context.generation;
    const hostReactivation = binding.generation === context.generation - 1;
    if (!sameGeneration && !hostReactivation) {
      throw claudeCodeError("SESSION_GENERATION_MISMATCH", "The native Session binding generation is stale.", "generation", {
        recovery: "Refresh the Session binding before retrying."
      });
    }
    const currentBinding = context.binding;
    if (currentBinding === undefined) {
      if (!sameGeneration) {
        throw claudeCodeError("SESSION_GENERATION_MISMATCH", "The resumed Session generation has no current binding proof.", "generation", {
          recovery: "Refresh the Session binding before retrying."
        });
      }
      return binding;
    }
    const currentNativeSessionId = parseBinding(currentBinding);
    if (currentBinding.generation !== context.generation
      || currentBinding.opaqueRef !== binding.opaqueRef
      || currentNativeSessionId !== nativeSessionId) {
      throw continuityGap();
    }
    return currentBinding;
  }

  #assertUsable(): void {
    if (this.#disposed) {
      throw claudeCodeError("BACKEND_DISPOSED", "This Backend Adapter has been disposed.", "backend", {
        recovery: "Create a new Backend instance."
      });
    }
  }

  #assertBackendInstance(context: AdapterContext): void {
    if (context.backendInstanceGeneration !== this.#instanceGeneration) {
      throw claudeCodeError("BACKEND_GENERATION_MISMATCH", "The Backend instance generation is stale or missing.", "generation", {
        recovery: "Refresh the Backend descriptor before retrying."
      });
    }
  }
}

export function createClaudeCodeAdapter(options: ClaudeCodeAdapterOptions): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter(options);
}

function managedAgentError(text: string): ClaudeSdkManagedAgentResult {
  return { text, isError: true };
}

function utf8Prefix(value: string, maximumBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maximumBytes) return value;
  let low = 0;
  let high = Math.min(value.length, maximumBytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maximumBytes) low = middle;
    else high = middle - 1;
  }
  if (low > 0 && low < value.length) {
    const last = value.charCodeAt(low - 1);
    const next = value.charCodeAt(low);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) low -= 1;
  }
  return value.slice(0, low);
}

function managedAgentLaunchResult(rawTaskId: string): ClaudeSdkManagedAgentResult {
  return { text: `Managed child launched in the background as ${rawTaskId}.` };
}

function linkedAbortController(signals: readonly AbortSignal[]): AbortController {
  const controller = new AbortController();
  const subscriptions: { readonly signal: AbortSignal; readonly listener: () => void }[] = [];
  controller.signal.addEventListener("abort", () => {
    for (const subscription of subscriptions) {
      subscription.signal.removeEventListener("abort", subscription.listener);
    }
  }, { once: true });
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    const listener = (): void => controller.abort(signal.reason);
    subscriptions.push({ signal, listener });
    signal.addEventListener("abort", listener, { once: true });
  }
  return controller;
}

function managedChildPermissionMode(
  mode: string | undefined,
  runtime: NativeRuntime
): ClaudeSdkPermissionMode {
  if (mode === undefined) return runtime.planMode ? "plan" : toSdkPermissionMode(runtime.permissionMode);
  if (mode === "default" || mode === "acceptEdits" || mode === "dontAsk" || mode === "auto" || mode === "plan") {
    return mode;
  }
  if (mode === "bypassPermissions") {
    if (runtime.baseContext.hostedExecution) assertHostedExecution(runtime.baseContext.hostedExecution);
    else assertFullAccessTarget("bypassPermissions", runtime.target, "permission");
    return mode;
  }
  throw new Error("The delegated permission mode is invalid.");
}

function managedChildNativeIdentity(parentTaskId: string, kind: string, value: string): string {
  return `managed-${kind}-${createHash("sha256")
    .update(parentTaskId)
    .update("\0")
    .update(value)
    .digest("hex")
    .slice(0, 32)}`;
}

function managedChildFrame(
  child: ManagedChildTask,
  envelope: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const nativeMessage = record(envelope["message"]);
  const rawContent = Array.isArray(nativeMessage?.["content"]) ? nativeMessage["content"] : undefined;
  const content = rawContent?.map((rawBlock) => {
    const block = record(rawBlock);
    if (block === undefined) return rawBlock;
    const type = stringValue(block["type"]);
    if (type === "tool_use") {
      const id = stringValue(block["id"]);
      return id === undefined ? { ...block } : {
        ...block,
        id: managedChildNativeIdentity(child.rawTaskId, "tool", id)
      };
    }
    if (type === "tool_result") {
      const id = stringValue(block["tool_use_id"]);
      return id === undefined ? { ...block } : {
        ...block,
        tool_use_id: managedChildNativeIdentity(child.rawTaskId, "tool", id)
      };
    }
    return { ...block };
  });
  const toolUseId = stringValue(envelope["tool_use_id"]);
  return {
    ...envelope,
    session_id: child.turn.context.binding?.nativeSessionId,
    parent_tool_use_id: child.toolUseId,
    ...(toolUseId === undefined ? {} : {
      tool_use_id: managedChildNativeIdentity(child.rawTaskId, "tool", toolUseId)
    }),
    ...(nativeMessage === undefined ? {} : {
      message: {
        ...nativeMessage,
        ...(content === undefined ? {} : { content })
      }
    })
  };
}

function managedChildTaskFrame(
  child: ManagedChildTask,
  envelope: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const taskId = stringValue(envelope["task_id"]);
  const toolUseId = stringValue(envelope["tool_use_id"]);
  return {
    ...envelope,
    session_id: child.turn.context.binding?.nativeSessionId,
    ...(taskId === undefined ? {} : {
      task_id: managedChildNativeIdentity(child.rawTaskId, "task", taskId)
    }),
    ...(toolUseId === undefined ? {} : {
      tool_use_id: managedChildNativeIdentity(child.rawTaskId, "tool", toolUseId)
    })
  };
}

function managedPathWithin(candidate: string, roots: readonly string[], remote: boolean): boolean {
  if (remote) {
    return roots.some((root) => candidate === root || candidate.startsWith(root.endsWith("/") ? root : `${root}/`));
  }
  const candidateKey = canonicalPathKey(candidate);
  return roots.some((root) => {
    const rootKey = canonicalPathKey(root);
    return candidateKey === rootKey || candidateKey.startsWith(rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`);
  });
}

function managedTaskNotificationText(notification: ManagedContinuationNotification): string {
  return [
    "<task-notification>",
    `<task-id>${xmlText(notification.rawTaskId)}</task-id>`,
    `<status>${notification.status}</status>`,
    `<summary>${xmlText(notification.summary)}</summary>`,
    "</task-notification>"
  ].join("\n");
}

function xmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function managedSubtaskToolUseId(
  inputId: string | undefined,
  callbackId: string | undefined
): string | undefined {
  if (typeof inputId !== "string" || inputId.length === 0 || inputId.length > 512
    || /[\x00-\x1f\x7f]/u.test(inputId)
    || (callbackId !== undefined && callbackId !== inputId)) return undefined;
  return inputId;
}

function addManagedContinuationIdentity(turn: ActiveTurn | undefined, rawTaskId: string): void {
  if (turn === undefined || turn.terminalClaimed || rawTaskId.length === 0 || rawTaskId.length > 512
    || /[\x00-\x1f\x7f]/u.test(rawTaskId)) return;
  const tasks = turn.awaitingNativeContinuation
    ? turn.continuationTaskIds
    : turn.pendingContinuationTaskIds;
  addBoundedIdentity(tasks, rawTaskId);
}

function managedSubtaskConfigurationCompatible(
  runtime: NativeRuntime,
  child: ManagedProviderSubtaskLease
): boolean {
  const parent = runtime.managedRoute;
  const effortSnapshot = runtime.managedEffortSnapshot;
  if (parent === undefined || effortSnapshot === undefined) return false;
  try {
    const expectedLimits = effortSnapshot.limitsByModel.get(child.model.modelId);
    if (expectedLimits === undefined
      || !isDeepStrictEqual(expectedLimits, managedModelLimitSnapshot(child.model))) return false;
    validateManagedThinkingMap(child.thinkingLevelMap);
    if (!effortSnapshot.nativeByModel.has(child.model.modelId)) return false;
    const expected = effortSnapshot.nativeByModel.get(child.model.modelId);
    return effortSnapshot.productEffort === undefined
      ? expected === undefined
      : expected === managedNativeEffort(child.model, child.thinkingLevelMap, effortSnapshot.productEffort);
  } catch {
    return false;
  }
}

function reviewRuntimePolicy(
  input: CreateNativeSessionInput,
  context: AdapterContext
): "standard" | "review_read_only" {
  const inputPolicy = input.runtimePolicy ?? "standard";
  const contextPolicy = context.runtimePolicy ?? "standard";
  if (inputPolicy !== contextPolicy) throw invalidReviewProfile();
  if (inputPolicy === "standard") return "standard";
  const requestedStart = input.nativeStart ?? { kind: "new" as const };
  if (requestedStart.kind !== "new"
    || requestedStart.parentNativeReference !== undefined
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

function reviewResumeRuntimePolicy(context: AdapterContext): "standard" | "review_read_only" {
  if (context.runtimePolicy === "review_read_only" && (context.persistentReadOnly === "side_chat" || context.projectSnapshot)) return "review_read_only";
  if (context.runtimePolicy === "review_read_only") throw invalidReviewProfile();
  return "standard";
}

function assertStandardReviewContext(context: AdapterContext, operation: string): void {
  if ((context.persistentReadOnly === "side_chat" || context.projectSnapshot) && ["inspect a detached native Session", "read persisted native history", "inspect native Session deletion", "delete native Session state"].includes(operation)) return;
  if (context.runtimePolicy !== "review_read_only") return;
  throw claudeCodeError(
    "CLAUDE_CODE_REVIEW_OPERATION_DENIED",
    `The isolated reviewer cannot ${operation}.`,
    "dispatch",
    { recovery: "Perform this operation in a standard Session instead." }
  );
}

function invalidReviewProfile(): JokoError {
  return claudeCodeError(
    "CLAUDE_CODE_REVIEW_PROFILE_INVALID",
    "Isolated review requires a fresh immutable read-only Session profile.",
    "session_start",
    { recovery: "Create a fresh reviewer with ask-mode policy and no mutable workspace grants." }
  );
}

function assertReviewInitialization(initialization: ClaudeSdkInitializationResult): void {
  if (initialization.commands !== undefined && initialization.commands.length !== 0) {
    throw invalidReviewProfile();
  }
  assertReviewFastModeDisabled(initialization.fast_mode_state);
}

function assertReviewInitEnvelope(
  envelope: Readonly<Record<string, unknown>>,
  tools: readonly unknown[],
  context?: AdapterContext
): void {
  const expectedTools = readOnlyNativeToolNames(context);
  if (tools.length !== expectedTools.length) throw invalidReviewProfile();
  const observedTools = new Set(tools.map((tool) => typeof tool === "string" ? tool : ""));
  if (observedTools.size !== expectedTools.length
    || expectedTools.some((tool) => !observedTools.has(tool))) {
    throw invalidReviewProfile();
  }
  for (const key of ["mcp_servers", "slash_commands", "skills", "plugins"] as const) {
    const value = envelope[key];
    if (key === "mcp_servers" && (context?.projectSnapshot || context?.persistentReadOnly === "side_chat" && context.hostedExecution)) {
      if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== "object" || value[0] === null || Array.isArray(value[0])
        || (value[0] as Record<string, unknown>)["name"] !== claudeMcpServerName(context.projectSnapshot ? SNAPSHOT_SERVER : CLAUDE_HOSTED_EXECUTOR_SERVER)) throw invalidReviewProfile();
      continue;
    }
    if (!Array.isArray(value) || value.length !== 0) throw invalidReviewProfile();
  }
  const agents = envelope["agents"];
  if (agents !== undefined && (
    (Array.isArray(agents) && agents.length !== 0)
    || (!Array.isArray(agents) && (typeof agents !== "object" || agents === null || Object.keys(agents).length !== 0))
  )) throw invalidReviewProfile();
  assertReviewFastModeDisabled(envelope["fast_mode_state"]);
}

function readOnlyNativeToolNames(context?: AdapterContext): readonly string[] {
  if (context?.projectSnapshot) return SNAPSHOT_TOOLS.map(tool => `mcp__${claudeMcpServerName(tool.serverId)}__${tool.name}`);
  return context?.persistentReadOnly === "side_chat" && context.hostedExecution
    ? [`mcp__${claudeMcpServerName(CLAUDE_HOSTED_EXECUTOR_SERVER)}__Read`] : REVIEW_READ_TOOLS;
}

async function persistentSideChatReadDecision(context: AdapterContext, root: string, name: string, input: Readonly<Record<string, unknown>>): Promise<ClaudePermissionResult> {
  if (context.projectSnapshot) return readOnlyNativeToolNames(context).includes(name)
    ? { behavior: "allow", updatedInput: { ...input } } : { behavior: "deny", message: "Only pinned project tools are available before checkout." };
  if (context.persistentReadOnly !== "side_chat" || !context.hostedExecution) return reviewToolDecision(root, name, input);
  if (!readOnlyNativeToolNames(context).includes(name)) return { behavior: "deny", message: "The read-only Side Chat permits its Source file reader only." };
  const value = input["file_path"];
  if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0")) return { behavior: "deny", message: "The Source file path is invalid." };
  const suffix = relative(resolve(root), resolve(root, value));
  if (suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix) || reviewPathSegmentsAreSensitive(suffix.split(/[\\/]/gu))) return { behavior: "deny", message: "The Source read is outside the read-only workspace boundary." };
  try { assertHostedExecution(context.hostedExecution); } catch { return { behavior: "deny", message: "The Source workspace authority changed." }; }
  return { behavior: "allow", updatedInput: { ...input } };
}

function assertReviewFastModeDisabled(value: unknown): void {
  if (value === undefined) return;
  if (value !== "off") throw invalidReviewProfile();
}

function hasNativeCompactCommand(initialization: ClaudeSdkInitializationResult | undefined): boolean {
  const commands = initialization?.commands;
  return Array.isArray(commands) && commands.length <= MAX_DESCRIPTOR_ITEMS
    && commands.some((command) => record(command)?.["name"] === "compact");
}

function readOnlyExtraDirectoryUnavailable(stateMayHaveChanged = false): JokoError {
  return claudeCodeError("EXTRA_DIRECTORY_ACCESS_UNSUPPORTED",
    "This Claude Code runtime cannot apply approved read-only directories.", "extra_directories", {
      stateMayHaveChanged,
      recovery: "Use the supported Claude Code runtime or remove the read-only directory from the task selection."
    });
}

function nativeWritableDirectoryPaths(directories: readonly ApprovedDirectory[]): string[] {
  return directories.filter(directory => directory.access === "read_write").map(directory => directory.path);
}

async function readOnlyExtraDirectoryToolDecision(
  cwd: string,
  directories: readonly ApprovedDirectory[],
  toolName: string,
  input: Readonly<Record<string, unknown>>
): Promise<ClaudePermissionResult | undefined> {
  const read = toolName === "Read";
  const write = ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(toolName);
  if ((!read && !write) || !directories.some(directory => directory.access === "read_only")) return undefined;
  const key = toolName === "NotebookEdit" ? "notebook_path" : "file_path";
  const path = input[key];
  if (typeof path !== "string" || path.length === 0 || path.length > 4_096 || path.includes("\0")) return undefined;
  const requested = resolve(cwd, path);
  const readOnly = directories.filter(directory => directory.access === "read_only").map(directory => directory.path);
  if (read) {
    const grant = readOnly.find(root => managedPathWithin(requested, [root], false));
    if (grant === undefined) return undefined;
    const canonical = await realpath(requested).catch(() => undefined);
    if (canonical === undefined || !managedPathWithin(canonical, [grant], false)
      || reviewPathSegmentsAreSensitive(relative(grant, canonical).split(/[\\/]/gu))
      || !(await lstat(canonical).catch(() => undefined))?.isFile()) {
      return { behavior: "deny", message: "The requested file could not be proven within the approved read-only directory." };
    }
    return { behavior: "allow", updatedInput: { ...input, [key]: canonical } };
  }

  const canonical = await nativePathWithExistingAncestor(requested);
  if (!managedPathWithin(requested, readOnly, false)
    && (canonical === undefined || !managedPathWithin(canonical, readOnly, false))) return undefined;
  // An extra read approval does not revoke a separately approved writable root.
  const writable = [cwd, ...nativeWritableDirectoryPaths(directories)];
  if (canonical !== undefined && writable.some(root =>
    managedPathWithin(requested, [root], false) && managedPathWithin(canonical, [root], false))) return undefined;
  return { behavior: "deny", message: "The requested file is covered only by a read-only directory approval." };
}

async function nativePathWithExistingAncestor(path: string): Promise<string | undefined> {
  const suffix: string[] = [];
  let current = path;
  for (;;) {
    try { return join(await realpath(current), ...suffix); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      const parent = dirname(current);
      if (parent === current) return undefined;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

function subagentDefaultModelUnavailable(stateMayHaveChanged = false): JokoError {
  return claudeCodeError("SUBAGENT_MODEL_DEFAULT_UNAVAILABLE", "The native runtime cannot preserve the configured subtask model's default priority.", "session_start", {
    stateMayHaveChanged,
    recovery: "Refresh the supported native CLI or clear the subtask model default in Settings, then explicitly retry."
  });
}

function supportsNativeCliProfile(cliVersion: string | undefined): boolean {
  const release = /^(\d+\.\d+\.\d+)(?=\s|$)/u.exec(cliVersion ?? "")?.[1];
  return release !== undefined && NATIVE_CLI_PROFILE_VERSIONS.has(release);
}

async function reviewToolDecision(
  workspaceRoot: string,
  toolName: string,
  input: Readonly<Record<string, unknown>>
): Promise<ClaudePermissionResult> {
  if (!(REVIEW_READ_TOOLS as readonly string[]).includes(toolName)) {
    return { behavior: "deny", message: "The isolated reviewer permits read-only workspace tools only." };
  }
  const pathKey = toolName === "Read" ? "file_path" : "path";
  const rawPath = input[pathKey];
  if (toolName === "Read" && typeof rawPath !== "string") {
    return { behavior: "deny", message: "The isolated reviewer requires an explicit workspace file." };
  }
  if (rawPath !== undefined) {
    if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > 4_096 || rawPath.includes("\0")) {
      return { behavior: "deny", message: "The requested read path is invalid." };
    }
    try {
      const canonicalRoot = await realpath(workspaceRoot);
      const candidate = await realpath(isAbsolute(rawPath) ? rawPath : resolve(workspaceRoot, rawPath));
      const rootKey = canonicalPathKey(canonicalRoot);
      const candidateKey = canonicalPathKey(candidate);
      const rootPrefix = rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`;
      if (candidateKey !== rootKey && !candidateKey.startsWith(rootPrefix)) {
        return { behavior: "deny", message: "The isolated reviewer cannot read outside its workspace." };
      }
      const relativePath = relative(canonicalRoot, candidate);
      if (reviewPathSegmentsAreSensitive(relativePath.split(/[\\/]/gu))) {
        return { behavior: "deny", message: "The isolated reviewer cannot read credential-bearing workspace paths." };
      }
    } catch {
      return { behavior: "deny", message: "The requested workspace path could not be proven." };
    }
  }
  return { behavior: "allow", updatedInput: { ...input } };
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

function validatedHostCapabilities(
  values: readonly HostComposedCapability[] | undefined
): ReadonlySet<HostComposedCapability> {
  const capabilities = new Set<HostComposedCapability>();
  for (const value of values ?? []) {
    if (!(HOST_COMPOSED_CAPABILITIES as readonly string[]).includes(value)) {
      throw new TypeError("Claude Code Host-composed capability is invalid.");
    }
    capabilities.add(value);
  }
  return capabilities;
}

interface ValidatedHistoryMessage {
  readonly type: "user" | "assistant" | "system";
  readonly uuid: string;
  readonly message: unknown;
  readonly child: boolean;
}

interface HistoryEntryProjection {
  readonly kind: string;
  readonly contentIndex: number;
  readonly payload: EventPayload;
}

async function completeLocalNativeHistory(
  first: readonly ClaudeSdkSessionMessage[],
  readPage: (offset: number) => Promise<readonly ClaudeSdkSessionMessage[]>
): Promise<readonly ClaudeSdkSessionMessage[]> {
  const messages = [...first];
  let bytes = Buffer.byteLength(JSON.stringify(first), "utf8");
  if (bytes > SESSION_SDK_MAXIMUM_RESULT_BYTES) throw nativeHistoryLimitExceeded();
  for (;;) {
    // Repeat the page boundary to detect shifting offsets before combining histories.
    const page = await readPage(messages.length - 1);
    if (page.length === 0 || JSON.stringify(page[0]) !== JSON.stringify(messages.at(-1))) {
      throw nativeHistoryReadFailed("The native Session history changed during synchronization.");
    }
    const tail = page.slice(1);
    if (tail.length > 0) {
      bytes += Buffer.byteLength(JSON.stringify(tail), "utf8") - 1;
      if (bytes > SESSION_SDK_MAXIMUM_RESULT_BYTES) throw nativeHistoryLimitExceeded();
      messages.push(...tail);
    }
    if (page.length < NATIVE_HISTORY_PAGE_LIMIT) return messages;
  }
}

function nativeHistoryReadFailed(message: string): JokoError {
  return claudeCodeError("NATIVE_HISTORY_READ_FAILED", message, "session_history", {
    retryable: true, stateMayHaveChanged: false, recovery: "Verify native Session storage and retry history synchronization."
  });
}

function nativeHistoryLimitExceeded(): JokoError {
  return claudeCodeError("NATIVE_HISTORY_LIMIT_EXCEEDED", "The native Session history exceeds the bounded projection limit.", "session_history", {
    stateMayHaveChanged: false, recovery: "Start a new native Session before importing additional history."
  });
}

function projectNativeHistory(
  messages: readonly ClaudeSdkSessionMessage[],
  nativeSessionId: string,
  projection: SafeProjection,
  startNavigationSupported = false
): NativeHistoryProjection {
  const entries: ValidatedHistoryMessage[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    const validated = validatedHistoryMessage(message, nativeSessionId);
    if (seen.has(validated.uuid)) throw invalidNativeHistory();
    seen.add(validated.uuid);
    entries.push(validated);
  }

  const events: NativeHistoryProjectedEvent[] = [];
  const lineage: { entryId: string; parentEntryId?: string }[] = [];
  const toolNames = new Map<string, string>();
  let parentEntryId: string | undefined;
  for (const [entryIndex, entry] of entries.entries()) {
    if (entry.child) continue;
    lineage.push({
      entryId: entry.uuid,
      ...(parentEntryId === undefined ? {} : { parentEntryId })
    });
    const projected = projectHistoryEntry(entry, projection, toolNames);
    const rewindBefore = rewindBeforeEntry(entries, entryIndex);
    const nativeRewindBefore: NativeNavigationTarget | undefined = rewindBefore === undefined
      ? startNavigationSupported && entryIndex === 0 && isRewindUserEntry(entry)
        ? { kind: "session_start" } : undefined
      : { kind: "native_entry", entryId: rewindBefore };
    const metadata: AdapterEventMetadata = {
      namespace: "claude-code.native_history",
      fields: {
        nativeHydration: true,
        nativeMessageType: entry.type,
        ...(isRewindUserEntry(entry) ? { nativeDispatchFingerprint: claudeNativeDispatchFingerprint(record(entry.message)!["content"]) } : {})
      }
    };
    for (const item of projected) {
      events.push({
        nativeEntryId: entry.uuid,
        ...(parentEntryId === undefined ? {} : { nativeParentEntryId: parentEntryId }),
        ...(nativeRewindBefore === undefined ? {} : { nativeRewindBefore }),
        projectionKind: item.kind,
        contentIndex: item.contentIndex,
        payload: redactClaudeMemoryToolEvent(item.payload),
        metadata
      });
    }
    parentEntryId = entry.uuid;
  }

  return {
    events,
    ...(parentEntryId === undefined ? {} : { activeEntryId: parentEntryId }),
    activeLineage: lineage,
    activeEntryMetadata: {
      namespace: "claude-code.native_history",
      fields: {
        nativeHydration: true,
        activeLeaf: true
      }
    }
  };
}

/** Only a public human message immediately following a text response boundary
 * has an inclusive fork point that can represent "before this user message".
 * End-turn tools, system/compaction entries and unknown carriers stay closed. */
function rewindBeforeEntry(entries: readonly ValidatedHistoryMessage[], index: number): string | undefined {
  const current = entries[index];
  const previous = entries[index - 1];
  if (!isRewindUserEntry(current) || previous?.type !== "assistant" || previous.child) return undefined;
  const assistant = record(previous.message);
  const content = assistant?.["content"];
  if (!Array.isArray(content) || content.length === 0
    || !content.some((block) => record(block)?.["type"] === "text")
    || content.some((block) => !["text", "thinking", "redacted_thinking"].includes(String(record(block)?.["type"])))) return undefined;
  const stop = assistant?.["stop_reason"];
  if (stop !== undefined && stop !== null && stop !== "end_turn" && stop !== "stop_sequence") return undefined;
  return previous.uuid;
}

function isRewindUserEntry(entry: ValidatedHistoryMessage | undefined): boolean {
  if (entry?.type !== "user" || entry.child) return false;
  const content = record(entry.message)?.["content"];
  return typeof content === "string" || (Array.isArray(content) && content.length > 0
    && content.every((block) => ["text", "image", "document"].includes(String(record(block)?.["type"]))));
}

function freshContextUnknown(message: string): JokoError {
  return claudeCodeError("NATIVE_FRESH_CONTEXT_UNKNOWN", message, "session_navigation", {
    retryable: false, stateMayHaveChanged: true,
    recovery: "Keep the exact Session receipt and reconcile its durable context before continuing."
  });
}

function invalidRewindBoundary(): JokoError {
  return claudeCodeError("NATIVE_NAVIGATION_BOUNDARY_UNAVAILABLE", "This native history boundary cannot be confirmed for conversation rewind.", "session_navigation", {
    recovery: "Choose a user message with a confirmed preceding text response."
  });
}

function validatedHistoryMessage(
  value: ClaudeSdkSessionMessage,
  nativeSessionId: string
): ValidatedHistoryMessage {
  const envelope = record(value);
  if (envelope === undefined) throw invalidNativeHistory();
  const type = stringValue(envelope["type"]);
  if (type !== "user" && type !== "assistant" && type !== "system") throw invalidNativeHistory();
  const uuid = stringValue(envelope["uuid"]);
  const sessionId = stringValue(envelope["session_id"]);
  if (uuid === undefined || sessionId === undefined || !uuidPattern().test(uuid)) throw invalidNativeHistory();
  if (!uuidPattern().test(sessionId) || sessionId.toLowerCase() !== nativeSessionId) throw continuityGap();
  const parentToolUseId = envelope["parent_tool_use_id"];
  const parentAgentId = envelope["parent_agent_id"];
  if (parentToolUseId !== null && typeof parentToolUseId !== "string") throw invalidNativeHistory();
  if (parentAgentId !== null && typeof parentAgentId !== "string") throw invalidNativeHistory();
  const child = typeof parentToolUseId === "string" || typeof parentAgentId === "string";
  const message = envelope["message"];
  if (type !== "system") {
    const nativeMessage = record(message);
    if (nativeMessage?.["role"] !== type) throw invalidNativeHistory();
    const content = nativeMessage["content"];
    if (type === "assistant" ? !Array.isArray(content) : typeof content !== "string" && !Array.isArray(content)) {
      throw invalidNativeHistory();
    }
  }
  return { type, uuid: uuid.toLowerCase(), message, child };
}

function projectHistoryEntry(
  entry: ValidatedHistoryMessage,
  projection: SafeProjection,
  toolNames: Map<string, string>
): readonly HistoryEntryProjection[] {
  if (entry.type === "system") {
    return [{
      kind: "system",
      contentIndex: 0,
      payload: {
        type: "status",
        key: "claude-code.history.system",
        text: "Native system event preserved."
      }
    }];
  }
  const envelope = { type: entry.type, uuid: entry.uuid, message: entry.message };
  if (entry.type === "assistant") {
    const assistant = projection.assistant(envelope);
    const projected: HistoryEntryProjection[] = [];
    for (let index = 0; index < assistant.blocks.length; index += 1) {
      const block = assistant.blocks[index];
      if (block?.kind === "text" && block.text.length > 0) {
        projected.push({
          kind: "message_assistant_text",
          contentIndex: index,
          payload: { type: "text_delta", blockId: entry.uuid, delta: block.text, contentIndex: index }
        });
      } else if (block?.kind === "thinking" && !block.redacted && block.text.length > 0) {
        projected.push({
          kind: "message_assistant_thinking",
          contentIndex: index,
          payload: { type: "thinking_delta", blockId: entry.uuid, delta: block.text, contentIndex: index }
        });
      } else if (block?.kind === "tool_call") {
        toolNames.set(block.callId, block.name);
        projected.push({
          kind: "message_assistant_tool_call",
          contentIndex: index,
          payload: { type: "tool_start", callId: block.callId, name: block.name, input: block.input }
        });
      }
    }
    projected.push({
      kind: "message_assistant",
      contentIndex: assistant.blocks.length,
      payload: { type: "message_complete", role: "assistant", blocks: assistant.blocks }
    });
    return projected;
  }

  const nativeMessage = record(entry.message)!;
  if (containsManagedResourceExpansion(nativeMessage["content"])) {
    // The SDK persists the exact expanded native input. Keep the entry identity
    // so Host can bind it to the durable Queue operation, but never project the
    // private managed-resource copy when that durable owner is unavailable
    // (for example, a foreign attach or a derived native Session).
    return [{
      kind: "message_user",
      contentIndex: 0,
      payload: { type: "message_complete", role: "user", blocks: [] }
    }];
  }
  const user = projection.user(envelope);
  const blocks = projectedUserBlocks(nativeMessage["content"], projection);
  const projected: HistoryEntryProjection[] = user.toolResults.map((result, index) => ({
    kind: "tool_result",
    contentIndex: index,
    payload: {
      type: "tool_result",
      callId: result.callId,
      name: toolNames.get(result.callId) ?? "Tool",
      output: result.output,
      isError: result.isError
    }
  }));
  if (blocks.length > 0) {
    projected.push({
      kind: "message_user",
      contentIndex: projected.length,
      payload: { type: "message_complete", role: "user", blocks }
    });
  }
  return projected;
}

function projectedUserBlocks(content: unknown, projection: SafeProjection): readonly MessageBlock[] {
  if (typeof content === "string") {
    const text = projection.text(content);
    return text.length === 0 ? [] : [{ kind: "text", text }];
  }
  if (!Array.isArray(content)) throw invalidNativeHistory();
  const blocks: MessageBlock[] = [];
  for (const rawBlock of content) {
    const block = record(rawBlock);
    const type = stringValue(block?.["type"]);
    if (type === "text") {
      const text = projection.text(block?.["text"]);
      if (text.length > 0) blocks.push({ kind: "text", text });
    } else if (type === "image" || type === "document") {
      blocks.push({ kind: "text", text: `[Native ${type} content withheld.]` });
    }
  }
  return blocks;
}

function capabilityManifest(
  installed: boolean,
  workspaceDerivationSupported: boolean,
  freshContextSupported: boolean,
  remoteFreshContextSupported: boolean,
  nativeCliProfileSupported: boolean,
  subagentDefaultModelConfigured: boolean,
  nativeMemoryConfigured: boolean,
  models: readonly ClaudeSdkModelInfo[],
  managedEffortSupported: boolean,
  processInspectionSupported: boolean,
  processTerminationSupported: boolean,
  hostCapabilities: ReadonlySet<HostComposedCapability>,
  supportsLogin: boolean,
  supportsSetupToken: boolean,
  supportsLogout: boolean,
  inputResolvers: ClaudeInputResolvers,
  textResourcesSupported: boolean,
  accountUsageSupported: boolean,
  portableHistorySupported: boolean,
  managedProviderConfigured: boolean
): ReadonlyMap<string, Capability> {
  const supported = new Set<KnownCapability>([
    "model.working_context",
    "session.resume",
    "session.clone",
    "session.fork",
    "session.side_chat",
    "session.prewarm",
    "session.rewind",
    "session.detach",
    "session.discovery",
    "session.catalog",
    "session.preview",
    "turn.stream",
    "turn.abort",
    "turn.graceful_stop",
    "input.text",
    "input.mention",
    "model.list",
    "model.switch",
    "provider.refresh",
    "provider.model_refresh",
    "permission.modes",
    "permission.change",
    "plan_mode",
    "context.usage",
    "context.compact",
    "runtime.commands",
    "workspace.extra_dirs",
    "interaction.permission",
    "interaction.question",
    "interaction.plan_review"
  ]);
  if (workspaceDerivationSupported) supported.add("workspace.derive");
  if (portableHistorySupported) supported.add("session.portable_transfer");
  if (managedProviderConfigured) supported.add("provider.managed_catalog");
  if (freshContextSupported) {
    supported.add("session.rewind_to_start");
    supported.add("session.message_delete");
  }
  if (inputResolvers.readBlob !== undefined) supported.add("input.image");
  if (inputResolvers.resolveFile !== undefined) supported.add("input.file");
  if (textResourcesSupported) supported.add("runtime.resources");
  if (nativeCliProfileSupported) {
    for (const capability of [
      "review.isolated",
      "turn.steer",
      "background.tasks",
      "background.tasks.cancel",
      "subagents.list",
      "subagents.detail",
      "subagents.transcript",
      "subagents.stop"
    ] as const) supported.add(capability);
  }
  if (supportsLogin) supported.add("provider.login");
  if (supportsLogout) supported.add("provider.logout");
  if (accountUsageSupported) supported.add("provider.account_usage");
  if (nativeCliProfileSupported && subagentDefaultModelConfigured) supported.add("subagents.default_model");
  if (nativeMemoryConfigured) supported.add("memory.native");
  if (processInspectionSupported) supported.add("runtime.process_usage");
  if (processInspectionSupported && processTerminationSupported) supported.add("runtime.process_terminate");
  if (managedEffortSupported || models.some((model) => model.supportsEffort === true)) supported.add("model.effort");
  if (models.some((model) => model.supportsFastMode === true)) supported.add("model.fast_mode");
  for (const capability of hostCapabilities) supported.add(capability);
  return new Map(CAPABILITIES.map((key): [string, Capability] => {
    const implemented = supported.has(key);
    const available = key === "session.catalog" || key === "session.preview" || (installed && implemented);
    const options = key === "context.compact" || key === "session.portable_transfer" && portableHistorySupported
      || key === "session.message_delete" && freshContextSupported
      || key === "session.rewind_to_start" && freshContextSupported && !remoteFreshContextSupported
      ? [SESSION_REWIND_SERVICE_NODE_ONLY_OPTION]
      : key === "provider.login" && supportsLogin
      ? supportsSetupToken ? ["oauth_browser", "setup_token"] : ["oauth_browser"]
      : key === "permission.modes"
      ? ["ask", "acceptEdits", "auto", "bypassPermissions"]
      : key === "input.image" && available
        ? NATIVE_PROMPT_IMAGE_MEDIA_TYPES
      : key === "workspace.extra_dirs"
        ? nativeCliProfileSupported ? ["read_only", "read_write"] : ["read_write"]
        : key === "input.mention"
          ? [
              "workspace_file",
              "workspace_directory",
              "workspace_directory_queue_edit",
              "workspace_line_range",
              ...(inputResolvers.resolveArtifactMention === undefined ? [] : ["artifact"]),
              ...(textResourcesSupported ? ["resource"] : [])
            ]
          : key === "runtime.resources" && textResourcesSupported
            ? ["skill", "prompt"]
          : key === "memory.native" && available && nativeMemoryConfigured
            ? [MEMORY_NATIVE_RESET_LOCAL_OPTION]
        : undefined;
    return [key, {
      key,
      supported: available,
      ...(!available && !installed ? { reason: "upstream_missing" as const }
        : key === "model.fast_mode" && !available ? { reason: "upstream_missing" as const }
        : (key === "review.isolated" || key === "turn.steer" || key === "subagents.default_model") && !nativeCliProfileSupported
          ? { reason: "upstream_missing" as const }
        : key === "subagents.default_model" && !subagentDefaultModelConfigured ? { reason: "not_implemented" as const }
        : (key === "runtime.process_usage" && !processInspectionSupported)
          || (key === "runtime.process_terminate" && (!processInspectionSupported || !processTerminationSupported))
          ? { reason: "platform_limited" as const }
        : (key === "background.tasks"
          || key === "background.tasks.cancel"
          || key.startsWith("subagents.")) && !nativeCliProfileSupported
          ? { reason: "upstream_missing" as const }
        : !available && !implemented ? { reason: "not_implemented" as const }
          : {}),
      ...(options === undefined ? {} : { options })
    }];
  }));
}

function runtimeQueries(runtime: NativeRuntime): readonly ClaudeSdkQuery[] {
  const queries = new Set<ClaudeSdkQuery>([runtime.query]);
  for (const child of runtime.managedChildren.values()) {
    if (child.query !== undefined) queries.add(child.query);
  }
  for (const owner of runtime.childNativeTaskOwners.values()) queries.add(owner.query);
  return [...queries];
}

function managedDescendants(runtime: NativeRuntime, rawTaskId: string): readonly ManagedChildTask[] {
  const parents = new Set([rawTaskId]);
  const descendants: ManagedChildTask[] = [];
  for (let index = 0; index <= runtime.managedChildren.size; index += 1) {
    let added = false;
    for (const child of runtime.managedChildren.values()) {
      if (child.parentRawTaskId === undefined || !parents.has(child.parentRawTaskId) || parents.has(child.rawTaskId)) continue;
      parents.add(child.rawTaskId);
      descendants.push(child);
      added = true;
    }
    if (!added) break;
  }
  return descendants;
}

function managedWorkspaceParent(runtime: NativeRuntime, rawTaskId: string | undefined): ManagedChildTask | undefined {
  for (let index = 0; rawTaskId !== undefined && index <= runtime.managedChildren.size; index += 1) {
    const parent = runtime.managedChildren.get(rawTaskId);
    if (parent === undefined) return undefined;
    if (parent.workspace !== undefined) return parent;
    rawTaskId = parent.parentRawTaskId;
  }
  return undefined;
}

function runtimeProcessFenceMismatch(): JokoError {
  return claudeCodeError(
    "CLAUDE_RUNTIME_PROCESS_FENCE_MISMATCH",
    "The selected local Claude task-host process is no longer current.",
    "shutdown",
    {
      retryable: true,
      stateMayHaveChanged: false,
      recovery: "Refresh runtime process usage before attempting termination again."
    }
  );
}

function nativeState(runtime: NativeRuntime): NativeSessionState {
  return {
    binding: runtime.binding,
    streaming: runtime.activeTurn !== undefined,
    compacting: runtime.compacting,
    pendingMessages: runtime.inputPreparation === undefined ? 0 : 1,
    providerId: runtime.managedRoute?.providerId ?? PROVIDER_ID,
    ...(runtime.modelId === undefined ? {} : { modelId: runtime.modelId }),
    ...(runtime.effort === undefined ? {} : { effort: runtime.effort }),
    fastMode: runtime.fastMode,
    permissionMode: runtime.permissionMode,
    planMode: runtime.planMode,
    ...(runtime.lastUsage === undefined ? {} : { usage: runtime.lastUsage })
  };
}

function nativeSystemInteger(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : undefined;
}

function nativeAssistantContextTokens(value: unknown): number | undefined {
  const usage = record(value);
  if (usage === undefined) return undefined;
  const input = nativeSystemInteger(usage["input_tokens"]);
  const cacheRead = nativeSystemInteger(usage["cache_read_input_tokens"] ?? 0);
  const cacheWrite = nativeSystemInteger(usage["cache_creation_input_tokens"] ?? 0);
  if (input === undefined || cacheRead === undefined || cacheWrite === undefined) return undefined;
  const total = input + cacheRead + cacheWrite;
  return total > 0 ? nativeSystemInteger(total) : undefined;
}

function bindingFor(nativeSessionId: string, generation: number): NativeSessionBinding {
  return {
    opaqueRef: `${OPAQUE_REFERENCE_PREFIX}${nativeSessionId}`,
    nativeSessionId,
    generation
  };
}

type ParsedBindingRoute =
  | { readonly kind: "filesystem"; readonly nativeSessionId: string }
  | { readonly kind: "stored"; readonly nativeSessionId: string; readonly workspaceAuthority: string };

function storedBindingFor(
  nativeSessionId: string,
  workspaceAuthority: string,
  generation: number
): NativeSessionBinding {
  if (!/^workspace-[0-9a-f]{64}$/u.test(workspaceAuthority)) throw continuityGap();
  const normalized = normalizeNativeSessionId(nativeSessionId);
  return {
    opaqueRef: `${STORED_OPAQUE_REFERENCE_PREFIX}${workspaceAuthority}:${normalized}`,
    nativeSessionId: normalized,
    generation
  };
}

function parseBinding(binding: NativeSessionBinding): string {
  return parseBindingRoute(binding).nativeSessionId;
}

function parseBindingRoute(binding: NativeSessionBinding): ParsedBindingRoute {
  let route: ParsedBindingRoute;
  if (binding.opaqueRef.startsWith(STORED_OPAQUE_REFERENCE_PREFIX)) {
    const value = binding.opaqueRef.slice(STORED_OPAQUE_REFERENCE_PREFIX.length);
    const separator = value.indexOf(":");
    if (separator < 0 || value.indexOf(":", separator + 1) >= 0) throw continuityGap();
    const workspaceAuthority = value.slice(0, separator);
    const nativeSessionId = value.slice(separator + 1);
    if (!/^workspace-[0-9a-f]{64}$/u.test(workspaceAuthority) || !uuidPattern().test(nativeSessionId)) {
      throw continuityGap();
    }
    route = {
      kind: "stored",
      workspaceAuthority,
      nativeSessionId: nativeSessionId.toLowerCase()
    };
  } else {
    route = { kind: "filesystem", nativeSessionId: parseNativeSessionReference(binding.opaqueRef) };
  }
  const nativeSessionId = route.nativeSessionId;
  if (binding.nativeSessionId !== undefined && binding.nativeSessionId !== nativeSessionId) throw continuityGap();
  return route;
}

export interface ClaudeWorkflowProfile {
  readonly configurationDirectory: string;
  readonly projectDirectoryName?: string;
  readonly redactValues?: readonly string[];
  readonly redactText?: (value: string) => string;
}

/** Trusted native Host read port. It never constructs an SDK, process owner,
 * credential proxy or writable native SessionStore. */
export async function readClaudeWorkflowProgressFromProfile(input: BackgroundWorkflowReadInput, profile: ClaudeWorkflowProfile): Promise<BackgroundTaskOutputResult> {
  const projection = new SafeProjection([profile.configurationDirectory, ...(profile.redactValues ?? [])]);
  return readOwnedWorkflowProgress(input, { configurationDirectory: profile.configurationDirectory, projectDirectoryName: profile.projectDirectoryName,
    project: (value, maximum) => projection.text(typeof value === "string" && profile.redactText ? profile.redactText(value) : value, maximum) });
}

async function readOwnedWorkflowProgress(input: BackgroundWorkflowReadInput, profile: {
  readonly configurationDirectory: string; readonly projectDirectoryName?: string; readonly project: (value: unknown, maximum: number) => string;
}): Promise<BackgroundTaskOutputResult> {
  const assertCurrent = (): void => { input.signal?.throwIfAborted(); input.assertCurrent(); }; assertCurrent();
  const absent = (): BackgroundTaskOutputResult => ({ status: "unavailable", text: "", totalBytes: 0, truncated: false, capturedAtMs: Date.now() });
  if (input.target.remoteWorkspace !== undefined || input.bindings.length > 200) return absent();
  const authority = claudeWorkspaceAuthority(input.target), ids = new Set<string>();
  for (const binding of input.bindings) {
    try {
      const route = parseBindingRoute(binding);
      if (route.kind === "stored" && route.workspaceAuthority !== authority) continue;
      ids.add(route.nativeSessionId);
    } catch { /* An uninitialized binding does not authorize native files. */ }
  }
  if (ids.size === 0) return absent();
  const result = await readBackgroundWorkflowProgress({ configurationDirectory: profile.configurationDirectory, projectDirectoryName: profile.projectDirectoryName,
    workingDirectory: input.target.workspaceRoot, nativeSessionIds: [...ids], taskId: input.taskId, maximumBytes: input.maximumBytes, project: profile.project, assertCurrent });
  assertCurrent(); return result;
}

export function claudeWorkspaceAuthority(target: TargetDescriptor): string {
  const hash = createHash("sha256")
    .update("joko-claude-workspace\0", "utf8")
    .update(target.backendId, "utf8")
    .update("\0", "utf8")
    .update(target.id, "utf8")
    .update("\0", "utf8");
  if (target.remoteWorkspace === undefined) {
    hash.update("local\0", "utf8").update(canonicalPathKey(target.workspaceRoot), "utf8");
  } else {
    validateRemoteTarget(target);
    hash.update(`remote:${target.remoteWorkspace.kind}\0`, "utf8");
    if (target.remoteWorkspace.kind === "ssh") {
      hash.update(target.remoteWorkspace.hostTargetId, "utf8")
        .update("\0", "utf8")
        .update(target.remoteWorkspace.hostId, "utf8");
    } else {
      hash.update(target.remoteWorkspace.controllerDeviceId, "utf8")
        .update("\0", "utf8")
        .update(target.remoteWorkspace.targetDeviceId, "utf8");
    }
    // The durable remote binding keeps the checkout root used to acquire the
    // worktree, while an active derived Session is resumed with that exact
    // worktree as its current remote root. Both representations identify the
    // same execution route and effective workspace, so authority is scoped by
    // the stable remote peer identity plus the effective Target workspace.
    const pathStyle = remoteBindingPathStyle(target.remoteWorkspace)!;
    const effectiveWorkspaceRoot = normalizedAbsoluteRemotePath(target.workspaceRoot, pathStyle)
      ? target.workspaceRoot
      : target.remoteWorkspace.workspaceRoot;
    hash.update("\0", "utf8").update(effectiveWorkspaceRoot, "utf8");
  }
  const digest = hash.digest("hex");
  return `workspace-${digest}`;
}

function parseNativeSessionReference(reference: string): string {
  const value = reference.startsWith(OPAQUE_REFERENCE_PREFIX)
    ? reference.slice(OPAQUE_REFERENCE_PREFIX.length)
    : reference;
  if (!uuidPattern().test(value)) throw continuityGap();
  return value.toLowerCase();
}

function parseCatalogNativeReference(reference: string): string {
  if (!reference.startsWith(OPAQUE_REFERENCE_PREFIX)) throw catalogSourceChanged();
  const nativeSessionId = reference.slice(OPAQUE_REFERENCE_PREFIX.length);
  if (!uuidPattern().test(nativeSessionId)) throw catalogSourceChanged();
  return nativeSessionId.toLocaleLowerCase("en-US");
}

function catalogEntryMatches(entry: NativeSessionCatalogEntry, expected: NativeSessionCatalogEntry): boolean {
  return entry.nativeReference === expected.nativeReference
    && entry.nativeSessionId === expected.nativeSessionId
    && entry.title === expected.title
    && entry.workingDirectory === expected.workingDirectory
    && entry.projectDirectory === expected.projectDirectory
    && entry.createdAt === expected.createdAt
    && entry.modifiedAt === expected.modifiedAt
    && entry.archived === expected.archived
    && entry.placement === expected.placement
    && entry.existingMatch === expected.existingMatch;
}

function catalogSourceChanged(): JokoError {
  return claudeCodeError(
    "CATALOG_SOURCE_CHANGED",
    "The selected local task changed after it was scanned.",
    "session_resume",
    {
      retryable: true,
      stateMayHaveChanged: false,
      recovery: "Scan local tasks again and retry the import."
    }
  );
}

function normalizeNativeSessionId(value: string): string {
  if (!uuidPattern().test(value)) throw continuityGap();
  return value.toLowerCase();
}

function uuidPattern(): RegExp {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
}

function continuityGap(): JokoError {
  return claudeCodeError(
    "NATIVE_SESSION_CONTINUITY_GAP",
    "The native Session cannot be proven at the requested resume point.",
    "session_resume",
    {
      retryable: false,
      stateMayHaveChanged: false,
      recovery: "Keep the product Session blocked and choose an explicit recovery action."
    }
  );
}

function invalidForkBoundary(): JokoError {
  return claudeCodeError("NATIVE_SESSION_FORK_BOUNDARY_INVALID", "The fork boundary is not a persisted top-level message in this native Session.", "session_fork", {
    stateMayHaveChanged: false,
    recovery: "Refresh native history and select a persisted user or assistant message."
  });
}

function nativeMemoryFilesystemError(error: unknown, operation: "status" | "reset"): JokoError {
  if (error instanceof JokoError) return error;
  const filesystem = error instanceof ClaudeNativeMemoryFilesystemError ? error : undefined;
  if (filesystem?.failure === "authorization_retired") {
    return claudeCodeError(
      "CLAUDE_NATIVE_MEMORY_RESET_AUTHORIZATION_RETIRED",
      "The connection that authorized the Claude native memory reset is no longer active.",
      "memory_reset",
      {
        retryable: false,
        stateMayHaveChanged: filesystem.stateMayHaveChanged,
        recovery: filesystem.stateMayHaveChanged
          ? "Inspect local native memory state before explicitly issuing another reset."
          : "Use an active connection and explicitly confirm a new reset."
      }
    );
  }
  const unsafe = filesystem?.failure === "unsafe_path" || filesystem?.failure === "changed";
  return claudeCodeError(
    unsafe ? "CLAUDE_NATIVE_MEMORY_PATH_UNSAFE" : operation === "status"
      ? "CLAUDE_NATIVE_MEMORY_STATUS_FAILED"
      : "CLAUDE_NATIVE_MEMORY_RESET_FAILED",
    unsafe
      ? "Claude native memory storage could not be proven to belong to the local profile."
      : operation === "status"
        ? "Claude native memory status could not be read."
        : "Claude native memory could not be reset completely.",
    operation === "status" ? "memory_status" : "memory_reset",
    {
      retryable: !unsafe && filesystem?.stateMayHaveChanged !== true,
      stateMayHaveChanged: filesystem?.stateMayHaveChanged ?? false,
      recovery: filesystem?.stateMayHaveChanged === true
        ? "Inspect local native memory state before explicitly issuing another reset."
        : unsafe
          ? "Remove filesystem aliases from the local native profile before retrying."
          : "Verify access to the local native profile and retry."
    }
  );
}

function containsManagedResourceExpansion(content: unknown): boolean {
  const hasFrame = (value: unknown): boolean => typeof value === "string"
    && /(?:^|\n)\[Joko approved (?:skill|prompt) resource\]\n/u.test(value);
  if (hasFrame(content)) return true;
  if (!Array.isArray(content)) return false;
  return content.some((rawBlock) => {
    const block = record(rawBlock);
    return block?.["type"] === "text" && hasFrame(block["text"]);
  });
}

function invalidNativeHistory(): JokoError {
  return claudeCodeError(
    "NATIVE_HISTORY_INVALID",
    "The native Session history failed identity or structure validation.",
    "session_history",
    {
      stateMayHaveChanged: false,
      recovery: "Keep native history synchronization blocked and inspect the native Session."
    }
  );
}

function turnOwnershipGap(): JokoError {
  return claudeCodeError(
    "NATIVE_TURN_OWNERSHIP_GAP",
    "The native Result cannot be attributed to the active human turn.",
    "turn",
    {
      stateMayHaveChanged: true,
      recovery: "Keep the Session blocked and inspect native history before retrying."
    }
  );
}

function nativeEventLimit(): JokoError {
  return claudeCodeError(
    "NATIVE_EVENT_LIMIT_EXCEEDED",
    "The native runtime exceeded an Adapter event or buffer limit.",
    "turn",
    {
      stateMayHaveChanged: true,
      recovery: "Inspect the native Session and retry with a smaller turn."
    }
  );
}

function turnAbortUnknown(message: string): () => JokoError {
  return () => claudeCodeError("TURN_ABORT_UNKNOWN", message, "abort", {
    retryable: true,
    stateMayHaveChanged: true,
    recovery: "The native runtime was retired; inspect the native Session before resuming."
  });
}

function nativeCompactionOutcomeUnknown(): JokoError {
  return claudeCodeError("CLAUDE_CODE_COMPACTION_OUTCOME_UNKNOWN", "The native compaction outcome could not be confirmed.", "compaction", {
    stateMayHaveChanged: true,
    recovery: "Inspect and restore the exact native Session before sending more input."
  });
}

function dispatchError(message: string, stateMayHaveChanged: boolean): JokoError {
  return claudeCodeError("NATIVE_DISPATCH_UNKNOWN", message, "dispatch", {
    retryable: true,
    stateMayHaveChanged,
    recovery: stateMayHaveChanged
      ? "Inspect the native Session before retrying."
      : "Retry the durable queue item."
  });
}

function providerAuthenticationRevoked(stateMayHaveChanged: boolean): JokoError {
  return claudeCodeError(
    "CLAUDE_CODE_PROVIDER_AUTHENTICATION_REVOKED",
    stateMayHaveChanged
      ? "The Claude Code Provider credential was revoked after native dispatch may have started."
      : "The Claude Code Provider credential was revoked before native dispatch.",
    "dispatch",
    {
      retryable: true,
      stateMayHaveChanged,
      recovery: stateMayHaveChanged
        ? "Inspect the native Session, sign in again, and explicitly resend only after its outcome is known."
        : "Sign in again, refresh the Backend descriptor, and explicitly resend this input."
    }
  );
}

function assertResultOwnership(
  envelope: Readonly<Record<string, unknown>>,
  turn: ActiveTurn
): void {
  const origin = record(envelope["origin"]);
  const originKind = stringValue(origin?.["kind"]);
  const userMessageUuid = stringValue(envelope["user_message_uuid"]);
  const subtype = stringValue(envelope["subtype"]);
  const identities = resultInputIdentities(envelope, turn);
  const belongsToTurn = userMessageUuid !== undefined && uuidPattern().test(userMessageUuid)
    && (userMessageUuid.toLowerCase() === turn.userMessageUuid
      || (turn.steers.get(userMessageUuid.toLowerCase())?.consumed === true && identities.has(turn.userMessageUuid)));
  if (turn.nativeContinuationSegment) {
    const normalized = userMessageUuid?.toLowerCase();
    if (normalized !== undefined && turn.managedContinuationUuids.has(normalized)) {
      // The fixed CLI omits `origin` from its Result for a host-supplied
      // task-notification but preserves the exact UUID. That unguessable,
      // Adapter-owned identity is the continuation receipt.
      if ((originKind !== undefined && originKind !== "task-notification") || !identities.has(normalized)) {
        throw turnOwnershipGap();
      }
      return;
    }
    // Native SDK wake continuations have no Host input UUID. Preserve their
    // fixed task-notification provenance contract independently.
    if (originKind !== "task-notification" || userMessageUuid !== undefined || identities.size !== 0) {
      throw turnOwnershipGap();
    }
    return;
  }
  if (originKind !== "human") throw turnOwnershipGap();
  if (subtype === "success") {
    if (!belongsToTurn) throw turnOwnershipGap();
    return;
  }
  if (userMessageUuid !== undefined && !belongsToTurn) throw turnOwnershipGap();
}

function resultInputIdentities(envelope: Readonly<Record<string, unknown>>, turn: ActiveTurn): Set<string> {
  const rawIds = envelope["user_message_uuids"];
  const primary = stringValue(envelope["user_message_uuid"]);
  const ids = new Set<string>();
  if (rawIds === undefined) {
    if (primary !== undefined) ids.add(primary.toLowerCase());
    return ids;
  }
  if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > MAX_TURN_INPUTS) throw turnOwnershipGap();
  for (const id of rawIds) {
    if (typeof id !== "string" || !uuidPattern().test(id)) throw turnOwnershipGap();
    const normalized = id.toLowerCase();
    if (ids.has(normalized) || (normalized !== turn.userMessageUuid
      && turn.steers.get(normalized)?.consumed !== true
      && !turn.managedContinuationUuids.has(normalized))) {
      throw turnOwnershipGap();
    }
    ids.add(normalized);
  }
  if (primary === undefined || !ids.has(primary.toLowerCase())) throw turnOwnershipGap();
  return ids;
}

function acknowledgeSteer(steer: SteerAdmission): void {
  if (steer.accepted || steer.admission.settled()) return;
  steer.accepted = true;
  steer.admission.resolve(undefined);
}

function steerNotActive(): JokoError {
  return claudeCodeError("NATIVE_STEER_NOT_ACTIVE", "The original foreground turn no longer accepts same-turn input.", "dispatch", {
    recovery: "Keep the input and explicitly send a new prompt when ready."
  });
}

function steerOutcomeUnknown(): JokoError {
  return claudeCodeError("NATIVE_STEER_OUTCOME_UNKNOWN", "The native Result did not prove that all dispatched input belonged to the active turn.", "turn", {
    stateMayHaveChanged: true, recovery: "Inspect the native Session before explicitly retrying the input."
  });
}

function addBoundedIdentity(set: Set<string>, value: string): void {
  if (set.has(value)) return;
  if (set.size >= MAX_TURN_IDENTITIES) throw nativeEventLimit();
  set.add(value);
}

function appendTurnBlocks(turn: ActiveTurn, blocks: readonly MessageBlock[]): void {
  if (turn.blocks.length + blocks.length > MAX_TURN_BLOCKS) throw nativeEventLimit();
  let additionalCharacters = 0;
  for (const block of blocks) additionalCharacters += messageBlockCharacters(block);
  if (turn.projectedCharacters + additionalCharacters > MAX_TURN_PROJECTED_CHARACTERS) {
    throw nativeEventLimit();
  }
  turn.projectedCharacters += additionalCharacters;
  turn.blocks.push(...blocks);
}

function messageBlockCharacters(block: MessageBlock): number {
  if (block.kind === "text" || block.kind === "thinking") return block.text.length;
  if (block.kind === "tool_call") return block.callId.length + block.name.length + block.input.length;
  if (block.kind === "tool_result") return block.callId.length + block.output.length;
  if (block.kind === "artifact") return block.label.length + block.blob.sha256.length;
  return (block.alt?.length ?? 0) + block.blob.sha256.length;
}

function nativeSessionCandidate(
  info: ClaudeSdkSessionInfo,
  workspaceRoot: string,
  remote: boolean,
  projection: SafeProjection
): NativeSessionCandidate | undefined {
  try {
    const nativeSessionId = normalizeNativeSessionId(info.sessionId);
    assertSessionTarget(info.cwd, workspaceRoot, remote);
    if (!Number.isSafeInteger(info.lastModified) || info.lastModified < 0) return undefined;
    const name = projection.text(info.customTitle ?? info.summary, 512).trim();
    return {
      nativeReference: `${OPAQUE_REFERENCE_PREFIX}${nativeSessionId}`,
      nativeSessionId,
      ...(name.length === 0 ? {} : { name }),
      workspaceRoot: info.cwd,
      messageCount: 0,
      modifiedAt: info.lastModified,
      state: "ready"
    };
  } catch {
    return undefined;
  }
}

function validatePrompt(input: PromptInput): void {
  if (input.disposition !== "prompt" && input.disposition !== "steer") {
    throw claudeCodeError("BACKEND_CAPABILITY_UNAVAILABLE", "This Adapter does not support follow-up queues.", "dispatch", {
      recovery: "Wait for the current Result, then send a normal prompt."
    });
  }
  if (input.text.length === 0 && input.images.length === 0 && input.files.length === 0 && input.mentions.length === 0) {
    throw claudeCodeError("PROMPT_EMPTY", "The prompt text is empty.", "input", {
      recovery: "Enter prompt text before sending."
    });
  }
  if (Buffer.byteLength(input.text, "utf8") > MAX_PROMPT_BYTES) {
    throw claudeCodeError("PROMPT_TOO_LARGE", "The prompt exceeds the native input limit.", "input", {
      recovery: "Reduce the prompt below 1 MiB before retrying."
    });
  }
}

async function validateCanonicalDirectory(path: string, label: string): Promise<void> {
  if (!isAbsolute(path)) {
    throw claudeCodeError("DIRECTORY_NOT_ABSOLUTE", `${label} must be an absolute path.`, "target", {
      recovery: "Use an absolute, canonical directory path."
    });
  }
  const normalized = normalize(path);
  const resolved = resolve(path);
  if (canonicalPathKey(normalized) !== canonicalPathKey(resolved)) {
    throw claudeCodeError("DIRECTORY_PATH_ALIAS", `${label} contains a non-canonical path alias.`, "target", {
      recovery: "Resolve dot segments before registering the directory."
    });
  }
  try {
    const metadata = await lstat(path);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw claudeCodeError("DIRECTORY_TYPE_INVALID", `${label} must be a regular directory without symbolic links.`, "target", {
        recovery: "Choose a regular canonical directory."
      });
    }
    const canonical = await realpath(path);
    if (canonicalPathKey(canonical) !== canonicalPathKey(resolved)) {
      throw claudeCodeError("DIRECTORY_PATH_ALIAS", `${label} resolves through an alias or junction.`, "target", {
        recovery: "Register the final canonical directory instead."
      });
    }
  } catch (error) {
    if (error instanceof JokoError) throw error;
    throw claudeCodeError("DIRECTORY_UNAVAILABLE", `${label} is not an accessible directory.`, "target", {
      recovery: "Create or select an accessible regular directory."
    });
  }
}

function assertSameTarget(left: TargetDescriptor, right: TargetDescriptor): void {
  if (left.id !== right.id
    || left.backendId !== right.backendId
    || left.managed !== right.managed
    || left.trusted !== right.trusted
    || !sameTargetWorkspace(left, right)) {
    throw claudeCodeError("TARGET_CONTEXT_MISMATCH", "The creation input and Adapter context identify different Targets.", "target", {
      recovery: "Refresh the Target and retry Session creation."
    });
  }
}

function assertRemotePromptSupported(input: PromptInput, runtime: NativeRuntime): void {
  if (!runtime.remote) return;
  const pathBackedMention = input.mentions.some((mention) => mention.kind !== "resource");
  if (input.files.length === 0 && !pathBackedMention) return;
  throw claudeCodeError(
    "REMOTE_FILE_INPUT_UNSUPPORTED",
    "Remote Claude Code file input requires a Host-bound file authority.",
    "input",
    {
      stateMayHaveChanged: false,
      recovery: "Send text, inline images, or approved text resources, or move the file into a supported remote-file flow."
    }
  );
}

function assertClaudeDerivationTarget(
  source: TargetDescriptor,
  derived: TargetDescriptor,
  workspaceDerivationSupported: boolean
): void {
  if (source.id !== derived.id
    || source.backendId !== derived.backendId
    || source.managed !== derived.managed
    || source.trusted !== derived.trusted
    || !sameClaudeRemoteExecutionBinding(source.remoteWorkspace, derived.remoteWorkspace)
    || (!workspaceDerivationSupported
      && canonicalPathKey(source.workspaceRoot) !== canonicalPathKey(derived.workspaceRoot))) {
    throw claudeCodeError(
      "SESSION_DERIVATION_TARGET_MISMATCH",
      "The derived workspace does not preserve the source Target identity.",
      "target",
      { recovery: "Retry through the owning Session and its derived workspace lease." }
    );
  }
}

function claudePortableUnavailable(message: string): Error {
  return claudeCodeError("CLAUDE_PORTABLE_HISTORY_UNAVAILABLE", message, "session", {
    recovery: "Select an ordinary task and a compatible service-node workspace."
  });
}

function assertSessionInfo(
  info: ClaudeSdkSessionInfo,
  expectedSessionId: string,
  expectedCwd: string,
  remote = false
): void {
  assertSessionInfoIdentity(info, expectedSessionId);
  assertSessionTarget(info.cwd, expectedCwd, remote);
}

function assertSessionInfoIdentity(info: ClaudeSdkSessionInfo, expectedSessionId: string): void {
  if (normalizeNativeSessionId(info.sessionId) !== normalizeNativeSessionId(expectedSessionId)) throw continuityGap();
}

function assertSessionTarget(observedCwd: string | undefined, expectedCwd: string, remote = false): void {
  if (observedCwd === undefined) throw continuityGap();
  if (remote) {
    const pathStyle = normalizedAbsoluteRemotePath(expectedCwd, "posix") ? "posix" : "win32";
    if (!normalizedAbsoluteRemotePath(expectedCwd, pathStyle)
      || !normalizedAbsoluteRemotePath(observedCwd, pathStyle)
      || observedCwd !== expectedCwd) throw continuityGap();
    return;
  }
  if (!isAbsolute(observedCwd) || canonicalPathKey(observedCwd) !== canonicalPathKey(expectedCwd)) throw continuityGap();
}

function assertFullAccessTarget(mode: PermissionMode, target: TargetDescriptor, phase: string): void {
  if (mode !== "bypassPermissions" || target.trusted) return;
  throw claudeCodeError(
    "CLAUDE_CODE_FULL_ACCESS_REQUIRES_TRUST",
    "Full access requires a trusted Target.",
    phase,
    { recovery: "Use ask mode or explicitly trust the Target through the product policy flow." }
  );
}

function canonicalPathKey(path: string): string {
  const value = normalize(resolve(path));
  return process.platform === "win32" ? value.toLocaleLowerCase("en-US") : value;
}

function toSdkPermissionMode(mode: PermissionMode): ClaudeSdkPermissionMode {
  if (mode === "ask") return "default";
  if (mode === "acceptEdits") return "acceptEdits";
  if (mode === "auto") return "auto";
  return "bypassPermissions";
}

function observePermissionMode(runtime: NativeRuntime, mode: string | undefined): void {
  if (mode === "plan") {
    runtime.planMode = true;
    return;
  }
  if (mode === "default") runtime.permissionMode = "ask";
  else if (mode === "acceptEdits") runtime.permissionMode = "acceptEdits";
  else if (mode === "auto") runtime.permissionMode = "auto";
  else if (mode === "bypassPermissions") runtime.permissionMode = "bypassPermissions";
  else {
    throw claudeCodeError(
      "NATIVE_PERMISSION_MODE_UNSUPPORTED",
      "The native runtime reported a permission mode this Adapter cannot represent safely.",
      "permission",
      {
        stateMayHaveChanged: true,
        recovery: "Keep the Session blocked until this permission mode is explicitly supported."
      }
    );
  }
  runtime.planMode = false;
}

function normalizeEffort(value: string | undefined): typeof EFFORT_LEVELS[number] | undefined {
  if (value === undefined) return undefined;
  return EFFORT_LEVELS.includes(value as typeof EFFORT_LEVELS[number])
    ? value as typeof EFFORT_LEVELS[number]
    : undefined;
}

function findModel(
  models: readonly ClaudeSdkModelInfo[],
  modelId: string,
  wireModelId?: string
): ClaudeSdkModelInfo | undefined {
  return models.find((model) => model.value === modelId || model.resolvedModel === modelId)
    ?? (wireModelId === undefined || wireModelId === modelId
      ? undefined
      : models.find((model) => model.value === wireModelId || model.resolvedModel === wireModelId));
}

function validateRemoteTarget(target: TargetDescriptor): asserts target is TargetDescriptor & {
  readonly remoteWorkspace: NonNullable<TargetDescriptor["remoteWorkspace"]>;
} {
  const binding = target.remoteWorkspace;
  const validIdentity = binding !== undefined && (binding.kind === "ssh"
    ? boundedRemoteIdentity(binding.hostTargetId) && boundedRemoteIdentity(binding.hostId)
    : boundedRemoteIdentity(binding.controllerDeviceId)
      && boundedRemoteIdentity(binding.targetDeviceId)
      && binding.controllerDeviceId !== binding.targetDeviceId);
  const pathStyle = binding === undefined ? undefined : remoteBindingPathStyle(binding);
  if (!validIdentity
    || pathStyle === undefined
    || !normalizedAbsoluteRemotePath(binding.workspaceRoot, pathStyle)
    || (target.workspaceRoot === binding.workspaceRoot
      && !normalizedAbsoluteRemotePath(target.workspaceRoot, pathStyle))) {
    throw claudeCodeError("REMOTE_TARGET_INVALID", "The remote Claude Code Target binding is invalid.", "target", {
      recovery: "Select a canonical absolute workspace on the exact ready remote execution target."
    });
  }
}

function boundedRemoteIdentity(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function remoteBindingPathStyle(binding: NonNullable<TargetDescriptor["remoteWorkspace"]>): "posix" | "win32" | undefined {
  if (binding.kind === "ssh") return "posix";
  if (normalizedAbsoluteRemotePath(binding.workspaceRoot, "posix")) return "posix";
  if (normalizedAbsoluteRemotePath(binding.workspaceRoot, "win32")) return "win32";
  return undefined;
}

function normalizedAbsoluteRemotePath(value: string, pathStyle: "posix" | "win32"): boolean {
  const paths = pathStyle === "win32" ? win32Path : remotePath;
  return value.length > 0
    && value.length <= 16_384
    && !/[\u0000-\u001f\u007f]/u.test(value)
    && (pathStyle === "win32" || !value.includes("\\"))
    && paths.isAbsolute(value)
    && paths.normalize(value) === value;
}

function effectiveTargetWorkspace(target: TargetDescriptor): string {
  return target.workspaceRoot;
}

function sameEffectiveTargetWorkspace(left: TargetDescriptor, right: TargetDescriptor): boolean {
  if (left.remoteWorkspace !== undefined || right.remoteWorkspace !== undefined) {
    return left.remoteWorkspace !== undefined
      && right.remoteWorkspace !== undefined
      && sameClaudeRemoteExecutionBinding(left.remoteWorkspace, right.remoteWorkspace)
      && left.workspaceRoot === right.workspaceRoot;
  }
  return canonicalPathKey(left.workspaceRoot) === canonicalPathKey(right.workspaceRoot);
}

function sameTargetWorkspace(left: TargetDescriptor, right: TargetDescriptor): boolean {
  if (left.remoteWorkspace === undefined || right.remoteWorkspace === undefined) {
    return left.remoteWorkspace === undefined
      && right.remoteWorkspace === undefined
      && canonicalPathKey(left.workspaceRoot) === canonicalPathKey(right.workspaceRoot);
  }
  return left.workspaceRoot === right.workspaceRoot
    && sameClaudeRemoteWorkspace(left.remoteWorkspace, right.remoteWorkspace);
}

function sameClaudeRemoteWorkspace(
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
      && left.targetDeviceId === right.targetDeviceId
      && left.workspaceRoot === right.workspaceRoot;
}

function sameClaudeRemoteExecutionBinding(
  left: TargetDescriptor["remoteWorkspace"],
  right: TargetDescriptor["remoteWorkspace"]
): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.kind !== right.kind) return false;
  return left.kind === "ssh" && right.kind === "ssh"
    ? left.hostTargetId === right.hostTargetId && left.hostId === right.hostId
    : left.kind === "device_peer" && right.kind === "device_peer"
      && left.controllerDeviceId === right.controllerDeviceId
      && left.targetDeviceId === right.targetDeviceId;
}

function targetRuntimeOf(runtime: NativeRuntime): ClaudeTargetRuntime {
  return {
    runtime: runtime.sdkRuntime,
    workspaceRoot: runtime.runtimeWorkspaceRoot,
    remote: runtime.remote,
    assertCurrent: runtime.assertRuntimeCurrent,
    assertRetirementCurrent: runtime.assertRuntimeRetirementCurrent
  };
}

function assertFastModeSupported(runtime: NativeRuntime): void {
  if (runtime.managedRoute !== undefined) throw managedRouteUnavailable();
  const model = runtime.modelId === undefined
    ? undefined
    : findModel(runtime.initialization?.models ?? [], runtime.modelId, runtime.wireModelId);
  if (model?.supportsFastMode === true) return;
  throw claudeCodeError("FAST_MODE_UNAVAILABLE", "The active model does not advertise Fast mode support.", "model", {
    recovery: "Select a model whose native catalog explicitly supports Fast mode."
  });
}

const FAST_MODE_DISABLED_TEXT = {
  free: "Fast mode is unavailable for this account plan.",
  preference: "Fast mode is disabled by the native preference.",
  extra_usage_disabled: "Fast mode requires extra usage to be enabled.",
  network_error: "Fast mode availability could not be checked because of a network error.",
  unknown: "Fast mode is unavailable for an unspecified native reason.",
  not_first_party: "Fast mode is unavailable through this provider.",
  disabled_by_env: "Fast mode is disabled by the native environment.",
  model_not_allowed: "The native service does not allow Fast mode for this model.",
  sdk_opt_in_required: "Fast mode requires an SDK session opt-in.",
  pending: "Fast mode availability is still being checked."
} as const;

interface FastModeObservation {
  readonly state?: "off" | "on" | "cooldown";
  readonly disabledReason?: keyof typeof FAST_MODE_DISABLED_TEXT;
}

function clearFastModeObservation(runtime: NativeRuntime): void {
  runtime.fastModeObservation = undefined;
  runtime.publishedFastModeStatus = undefined;
}

function nativeRequestFastMode(runtime: NativeRuntime): boolean | undefined {
  const observation = runtime.fastModeObservation;
  if (observation?.state === "on") return true;
  if (observation?.state === "off") return false;
  if (observation?.state === "cooldown" || observation?.disabledReason !== undefined) return undefined;
  return runtime.fastMode;
}

function readFastModeObservation(value: {
  readonly fast_mode_state?: unknown;
  readonly fast_mode_disabled_reason?: unknown;
}): FastModeObservation | undefined {
  const state = value.fast_mode_state;
  const disabledReason = value.fast_mode_disabled_reason;
  if (state === undefined && disabledReason === undefined) return undefined;
  if ((state !== undefined && state !== "off" && state !== "on" && state !== "cooldown")
    || (disabledReason !== undefined && (typeof disabledReason !== "string"
      || !Object.hasOwn(FAST_MODE_DISABLED_TEXT, disabledReason)))) {
    throw claudeCodeError("NATIVE_FAST_MODE_STATE_INVALID", "The native Fast mode observation is invalid.", "model", {
      stateMayHaveChanged: true,
      recovery: "Inspect the installed native runtime before continuing."
    });
  }
  return {
    ...(state === undefined ? {} : { state }),
    ...(disabledReason === undefined ? {} : { disabledReason: disabledReason as keyof typeof FAST_MODE_DISABLED_TEXT })
  };
}

function fastModeStatusText(observation: FastModeObservation): string {
  const stateText = observation.state === "cooldown"
    ? "Fast mode is cooling down; requests may use standard speed."
    : observation.state === "on"
      ? "The native service reports Fast mode is available; individual requests may still use standard speed."
      : observation.state === "off" ? "The native service reports Fast mode is off." : undefined;
  const reasonText = observation.disabledReason === undefined ? undefined : FAST_MODE_DISABLED_TEXT[observation.disabledReason];
  return [stateText, reasonText].filter((text) => text !== undefined).join(" ");
}

function assertEffortSupported(runtime: NativeRuntime, effort: string): typeof EFFORT_LEVELS[number] {
  if (runtime.managedRoute !== undefined) {
    return managedNativeEffort(runtime.managedRoute.model, runtime.managedRoute.thinkingLevelMap, effort);
  }
  const nativeEffort = requiredNativeEffort(effort);
  const model = runtime.modelId === undefined
    ? undefined
    : findModel(runtime.initialization?.models ?? [], runtime.modelId, runtime.wireModelId);
  if (model?.supportsEffort === false
    || (model?.supportedEffortLevels !== undefined && !model.supportedEffortLevels.includes(nativeEffort))) {
    throw claudeCodeError("EFFORT_UNAVAILABLE", "The active model does not support the requested effort level.", "model", {
      recovery: "Choose an effort level advertised for the active model."
    });
  }
  return nativeEffort;
}

export const CLAUDE_MANAGED_PROVIDER_SUPPORT: ProviderRuntimeSupport = Object.freeze({
  protocols: Object.freeze(["anthropic-messages"] as const),
  fields: Object.freeze([
    "request_path", "models_endpoint", "headers", "keyless", "auth_header", "deferred_tools",
    "model_limits", "model_costs", "model_input_modalities", "model_thinking_levels"
  ] as const)
});

export const CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT: ProviderRuntimeSupport = Object.freeze({
  ...CLAUDE_MANAGED_PROVIDER_SUPPORT,
  protocols: Object.freeze(["anthropic-messages", "openai-responses", "openai-completions"] as const),
  fields: Object.freeze([...CLAUDE_MANAGED_PROVIDER_SUPPORT.fields, "model_endpoint"] as const)
});

function managedProviderSupport(support: ProviderRuntimeSupport): ProviderRuntimeSupport {
  return { protocols: support.protocols.filter((protocol) => CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT.protocols.includes(protocol)),
    fields: support.fields.filter((field) => CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT.fields.includes(field)) };
}

function normalizeProductEffort(value: string | undefined): string | undefined {
  const level = value?.trim().toLowerCase();
  return level !== undefined && ["off", "minimal", ...EFFORT_LEVELS].includes(level) ? level : undefined;
}

function requiredNativeEffort(value: string): typeof EFFORT_LEVELS[number] {
  const effort = normalizeEffort(value);
  if (effort === undefined) throw claudeCodeError("EFFORT_UNAVAILABLE", "The requested effort cannot be expressed by this runtime.", "model");
  return effort;
}

function validateManagedThinkingMap(mapping: Readonly<Record<string, string | null>>): void {
  if (Object.entries(mapping).some(([level, native]) => normalizeProductEffort(level) !== level
    || native !== null && (typeof native !== "string" || normalizeEffort(native) !== native))) {
    throw claudeCodeError("MANAGED_PROVIDER_EFFORT_MAPPING_INVALID", "The configured model effort mapping is not supported by this runtime.", "model", {
      recovery: "Choose a supported native effort level or disable the declared effort."
    });
  }
}

function managedQueryEffortSnapshot(
  route: ManagedProviderRouteBinding,
  providers: ManagedProviderRuntimePort,
  productEffort: string | undefined
): ManagedQueryEffortSnapshot {
  try { route.assertCurrent(); }
  catch { throw managedRouteUnavailable(); }
  if (!validManagedModelIdentity(route.model.modelId)) throw managedRouteUnavailable();
  validateManagedThinkingMap(route.thinkingLevelMap);
  const parentLimits = managedModelLimitSnapshot(route.model);
  const parentNative = productEffort === undefined
    ? undefined
    : managedNativeEffort(route.model, route.thinkingLevelMap, productEffort);
  const listed = providers.listModels();
  if (listed.length > MAX_DESCRIPTOR_ITEMS) throw managedRouteUnavailable();
  const counts = new Map<string, number>();
  for (const model of listed) {
    if (model.providerId === route.providerId) {
      counts.set(model.modelId, (counts.get(model.modelId) ?? 0) + 1);
    }
  }
  const candidates: {
    readonly modelId: string;
    readonly nativeEffort: NativeEffort | undefined;
    readonly settingsKey: string | undefined;
    readonly limits: ManagedModelLimitSnapshot;
  }[] = [{
    modelId: route.model.modelId,
    nativeEffort: parentNative,
    settingsKey: productEffort === undefined ? undefined : fixedManagedModelSettingsKey(route.model.modelId),
    limits: parentLimits
  }];
  for (const model of listed) {
    if (model.providerId !== route.providerId || model.modelId === route.model.modelId
      || counts.get(model.modelId) !== 1 || model.api !== route.protocol
      || !validManagedModelIdentity(model.modelId)) continue;
    try {
      const limits = managedModelLimitSnapshot(model);
      if (!managedModelLimitsCompatible(parentLimits, limits)) continue;
      const mapping = providers.getThinkingLevelMap(route.providerId, model.modelId);
      validateManagedThinkingMap(mapping);
      const nativeEffort = productEffort === undefined
        ? undefined
        : managedNativeEffort(model, mapping, productEffort);
      candidates.push({
        modelId: model.modelId,
        nativeEffort,
        settingsKey: productEffort === undefined ? undefined : fixedManagedModelSettingsKey(model.modelId),
        limits
      });
    } catch {
      // One inapplicable catalog entry must not make the exact parent route
      // unusable. It remains outside this Query's delegated-model snapshot.
    }
  }
  try { route.assertCurrent(); }
  catch { throw managedRouteUnavailable(); }
  const finalize = (
    nativeByModel: ReadonlyMap<string, NativeEffort | undefined>,
    fields: {
      readonly modelSettings?: Readonly<Record<string, { readonly effortLevel: PersistedModelEffort }>>;
      readonly globalEffort?: NativeEffort;
    } = {}
  ): ManagedQueryEffortSnapshot => {
    const accepted = candidates.filter((candidate) => nativeByModel.has(candidate.modelId));
    const limitsByModel = new Map(accepted.map((candidate) => [candidate.modelId, candidate.limits]));
    return {
      productEffort,
      nativeByModel,
      limitsByModel,
      parentLimits,
      // Every delegated model now runs in its own Query, so the parent process
      // must retain only its exact limits. The candidate map is authorization
      // metadata, not permission to widen the parent engine configuration.
      limitEnvironment: managedQueryLimitEnvironment(parentLimits, [parentLimits]),
      ...fields
    };
  };
  if (productEffort === undefined) {
    return finalize(new Map(candidates.map((candidate) => [candidate.modelId, undefined])));
  }
  const parentKey = candidates[0]!.settingsKey;
  if (parentNative === undefined) throw managedRouteUnavailable();
  if (parentNative === "max" || parentKey === undefined) {
    return finalize(new Map(candidates
      .filter((candidate) => candidate.nativeEffort === parentNative)
      .map((candidate) => [candidate.modelId, candidate.nativeEffort])), { globalEffort: parentNative });
  }
  const groups = new Map<string, typeof candidates>();
  for (const candidate of candidates) {
    if (candidate.nativeEffort === "max" || candidate.settingsKey === undefined) continue;
    const group = groups.get(candidate.settingsKey) ?? [];
    group.push(candidate);
    groups.set(candidate.settingsKey, group);
  }
  const modelSettings: Record<string, { readonly effortLevel: PersistedModelEffort }> = Object.create(null);
  const nativeByModel = new Map<string, NativeEffort | undefined>();
  for (const [settingsKey, group] of groups) {
    const parent = group.find((candidate) => candidate.modelId === route.model.modelId);
    const selectedNative = parent?.nativeEffort
      ?? (new Set(group.map((candidate) => candidate.nativeEffort)).size === 1 ? group[0]!.nativeEffort : undefined);
    if (selectedNative === undefined || selectedNative === "max") continue;
    modelSettings[settingsKey] = Object.freeze({ effortLevel: selectedNative });
    for (const candidate of group) {
      if (candidate.nativeEffort === selectedNative) nativeByModel.set(candidate.modelId, candidate.nativeEffort);
    }
  }
  if (!nativeByModel.has(route.model.modelId)) throw managedRouteUnavailable();
  return finalize(nativeByModel, { modelSettings: Object.freeze(modelSettings) });
}

function validManagedModelIdentity(value: string): boolean {
  return value.length > 0 && value.length <= 512 && !/[\s\x00-\x1f\x7f]/u.test(value);
}

/** Mirrors the deterministic identity spelling used by the fixed CLI 2.1.292
 * for settings keys. Native tier aliases depend on account configuration and
 * therefore deliberately fall back to a Query-global effort. */
function fixedManagedModelSettingsKey(value: string): string | undefined {
  if (!validManagedModelIdentity(value)) return undefined;
  let key = value.toLowerCase().replace(/\[1m\]$/iu, "");
  if (["sonnet", "opus", "haiku", "fable", "best", "opusplan"].includes(key)
    || Object.hasOwn(Object.prototype, key)) return undefined;
  for (const identity of [
    "claude-fable-5-1", "claude-fable-5", "claude-mythos-5-1", "claude-mythos-5",
    "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6",
    "claude-opus-4-5", "claude-opus-4-1", "claude-sonnet-5", "claude-sonnet-4-6",
    "claude-sonnet-4-5", "claude-haiku-4-5", "claude-3-7-sonnet", "claude-3-5-sonnet",
    "claude-3-5-haiku", "claude-3-opus", "claude-3-sonnet", "claude-3-haiku"
  ]) {
    if (key.includes(identity)) return identity;
  }
  if (/claude-opus-4(?!-\d(?!\d))/u.test(key)) return "claude-opus-4-0";
  if (/claude-sonnet-4(?!-\d(?!\d))/u.test(key)) return "claude-sonnet-4-0";
  key = key.replace(/-\d{8}$/u, "");
  return Object.hasOwn(Object.prototype, key) ? undefined : key;
}

function managedNativeEffort(model: ProviderModel, mapping: Readonly<Record<string, string | null>>, level: string): typeof EFFORT_LEVELS[number] {
  validateManagedThinkingMap(mapping);
  if (!model.thinkingLevels.includes(level) || mapping[level] === null) throw managedRouteUnavailable();
  return requiredNativeEffort(mapping[level] ?? level);
}

export function claudeManagedThinkingLevels(levels: readonly string[], mapping: Readonly<Record<string, string | null>>): string[] {
  validateManagedThinkingMap(mapping);
  return levels.filter(level => mapping[level] !== null && normalizeEffort(mapping[level] ?? level) !== undefined);
}

function managedProviderModel(model: ProviderModel, mapping: Readonly<Record<string, string | null>>): ProviderModel {
  const thinkingLevels = claudeManagedThinkingLevels(model.thinkingLevels, mapping);
  managedModelLimitEnvironment(model);
  return { ...model, supportsFastMode: false, thinkingLevels };
}

function readClaudeWorkingContext(context: AdapterContext, providerId: string, modelId: string | undefined): number | undefined {
  if (modelId === undefined) return undefined;
  const value = context.resolveModelWorkingContext?.({ providerId, modelId });
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1_000 || value > 100_000_000)) {
    throw claudeCodeError("WORKING_CONTEXT_INVALID", "The committed model working context is invalid.", "session_start");
  }
  return value;
}

export function managedModelLimitEnvironment(model: ProviderModel): Readonly<Record<string, string>> {
  const limits = managedModelLimitSnapshot(model);
  return managedQueryLimitEnvironment(limits, [limits]);
}

function managedModelLimitSnapshot(model: ProviderModel): ManagedModelLimitSnapshot {
  return Object.freeze({
    contextWindow: managedModelLimit(model.contextWindow, "context window"),
    maxOutputTokens: managedModelLimit(model.maxOutputTokens, "maximum output")
  });
}

function managedModelLimitsCompatible(
  parent: ManagedModelLimitSnapshot,
  child: ManagedModelLimitSnapshot
): boolean {
  return (parent.contextWindow === child.contextWindow
      || parent.contextWindow !== undefined && child.contextWindow !== undefined)
    && (parent.maxOutputTokens === child.maxOutputTokens
      || parent.maxOutputTokens !== undefined && child.maxOutputTokens !== undefined);
}

function managedQueryLimitEnvironment(
  parent: ManagedModelLimitSnapshot,
  candidates: readonly ManagedModelLimitSnapshot[],
  compactionPct?: number
): Readonly<Record<string, string>> {
  const contextWindows = candidates.flatMap((candidate) => candidate.contextWindow === undefined ? [] : [candidate.contextWindow]);
  const outputLimits = candidates.flatMap((candidate) => candidate.maxOutputTokens === undefined ? [] : [candidate.maxOutputTokens]);
  const contextWindow = contextWindows.length === 0 ? undefined : Math.max(...contextWindows);
  const maxOutputTokens = outputLimits.length === 0 ? undefined : Math.max(...outputLimits);
  const environment: Record<string, string> = {};
  if (contextWindow !== undefined) {
    environment["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] = String(contextWindow);
  }
  if (parent.contextWindow !== undefined) {
    // Claude 2.1.292 resolves known model capacity before MAX_CONTEXT_TOKENS.
    // AUTO_COMPACT_WINDOW is the native working-window control. Its 100K floor
    // is compensated with the native percentage override for smaller budgets.
    environment["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] = String(parent.contextWindow);
  }
  if (parent.contextWindow !== undefined || compactionPct !== undefined) environment["CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"] = claudeCompactionPct(parent.contextWindow, compactionPct);
  if (maxOutputTokens !== undefined) {
    environment["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = String(maxOutputTokens);
  }
  return Object.freeze(environment);
}

function claudeCompactionPct(window: number | undefined, pct = DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT): string {
  return String(pct * (window === undefined ? 1 : Math.min(1, window / NATIVE_AUTO_COMPACT_WINDOW_MINIMUM)));
}

function managedModelLimit(value: number, label: string): number | undefined {
  if (value === 0) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw claudeCodeError(
      "MANAGED_PROVIDER_MODEL_LIMIT_INVALID",
      `The configured model ${label} limit is invalid.`,
      "model",
      { recovery: "Set a positive whole-token limit or clear the optional model limit." }
    );
  }
  return value;
}

function managedRouteUnavailable(stateMayHaveChanged = false): JokoError {
  return claudeCodeError("MANAGED_PROVIDER_ROUTE_UNAVAILABLE", "The configured model route is unavailable or no longer owns this operation.", "model", {
    stateMayHaveChanged,
    recovery: "Refresh the exact Provider and model configuration before retrying. Native requests for other models require their own configured route."
  });
}

function mcpBindUnknown(): JokoError {
  return claudeCodeError("MCP_QUERY_BIND_UNKNOWN", "The native Query could not confirm exact Tool binding after retirement.", "dispatch", {
    retryable: false,
    stateMayHaveChanged: true,
    recovery: "Inspect the exact native Session before retrying this queued input."
  });
}

async function managedQueryEnvironment(route: ManagedProviderRouteBinding, port: ManagedProviderRuntimePort,
  environment: Readonly<Record<string, string>>,
  modelLimits: Readonly<Record<string, string>>,
  readOwnerPreference: boolean): Promise<Readonly<Record<string, string | undefined>>> {
  const token = port.environment[route.apiKeyEnvironment];
  const endpoint = new URL(route.baseUrl);
  if (!managedProviderSupport(port.support).protocols.includes(route.protocol) || token === undefined || token.length === 0
    || !port.secretEnvironmentNames.includes(route.apiKeyEnvironment)
    || endpoint.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(endpoint.hostname)
    || endpoint.username !== "" || endpoint.password !== "" || endpoint.search !== "" || endpoint.hash !== "") throw managedRouteUnavailable();
  const toolSearch = readOwnerPreference ? await claudeToolSearchPreference(environment) : undefined;
  route.assertCurrent();
  return {
    ...managedAuthEnvironmentOverrides(),
    ...Object.fromEntries(port.secretEnvironmentNames.map((key) => [key, undefined])),
    ...modelLimits,
    CLAUDE_CONFIG_DIR: environment["CLAUDE_CONFIG_DIR"],
    CLAUDE_CODE_GIT_BASH_PATH: environment["CLAUDE_CODE_GIT_BASH_PATH"],
    CLAUDE_CODE_SHELL: environment["CLAUDE_CODE_SHELL"],
    CLAUDE_CODE_TMPDIR: environment["CLAUDE_CODE_TMPDIR"],
    HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: undefined,
    http_proxy: undefined, https_proxy: undefined, all_proxy: undefined,
    NO_PROXY: "127.0.0.1,::1", no_proxy: "127.0.0.1,::1",
    ANTHROPIC_API_KEY: token,
    ANTHROPIC_BASE_URL: route.baseUrl,
    ENABLE_TOOL_SEARCH: toolSearch ?? (route.supportsDeferredMcpTools === true ? "true" : "false"),
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1"
  };
}

function normalizedToolSearch(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const mode = value.trim().toLowerCase();
  return /^(?:true|false|auto(?::(?:\d{1,2}|100))?)$/u.test(mode) ? mode : undefined;
}

async function claudeToolSearchPreference(environment: Readonly<Record<string, string>>): Promise<string | undefined> {
  const fromEnvironment = normalizedToolSearch(environment["ENABLE_TOOL_SEARCH"]);
  if (fromEnvironment !== undefined) return fromEnvironment;
  const directory = environment["CLAUDE_CONFIG_DIR"];
  if (directory === undefined) return undefined;
  const limit = 128 * 1024;
  const file = await open(join(directory, "settings.json"), fsConstants.O_RDONLY | fsConstants.O_NONBLOCK).catch(() => undefined);
  if (file === undefined) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) return undefined;
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > limit) return undefined;
    const content = buffer.toString("utf8", 0, size).replace(/^\uFEFF/u, "")
      .replace(/("(?:[^"\\]|\\[\s\S])*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, (_token, literal: string | undefined) => literal ?? " ")
      .replace(/("(?:[^"\\]|\\[\s\S])*")|,(?=\s*[}\]])/gu, (_token, literal: string | undefined) => literal ?? "");
    return normalizedToolSearch(record(record(JSON.parse(content))?.["env"])?.["ENABLE_TOOL_SEARCH"]);
  } catch {
    return undefined;
  } finally {
    await file.close().catch(() => undefined);
  }
}

export function claudeNativeDerivationOperationId(operationId: string): string {
  const digest = createHash("sha256").update("joko-claude-operation\0").update(operationId).digest("hex");
  const variant = ((Number.parseInt(digest[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}
const operationUuid = claudeNativeDerivationOperationId;

function interactionId(runtime: NativeRuntime, requestId: string): string {
  return `claude-interaction-${createHash("sha256")
    .update(String(runtime.queryGeneration))
    .update("\0")
    .update(requestId)
    .digest("hex")
    .slice(0, 24)}`;
}

function permissionFingerprint(toolName: string, input: Readonly<Record<string, unknown>>, toolUseId: string): string {
  const hash = createHash("sha256").update(toolName).update("\0").update(toolUseId).update("\0");
  hashPermissionValue(hash, input, { nodes: 0, bytes: 0 }, new WeakSet(), 0);
  return hash.digest("hex");
}

function hashPermissionValue(
  hash: ReturnType<typeof createHash>,
  value: unknown,
  budget: { nodes: number; bytes: number },
  seen: WeakSet<object>,
  depth: number
): void {
  budget.nodes += 1;
  if (budget.nodes > 8_192 || depth > 64) throw new ProjectionLimitError("Permission input is too complex.");
  if (value === null) return fingerprintChunk(hash, "null", budget);
  if (typeof value === "string") return fingerprintChunk(hash, `s:${value}`, budget);
  if (typeof value === "number") {
    return fingerprintChunk(hash, Number.isFinite(value) ? `n:${String(value)}` : "n:null", budget);
  }
  if (typeof value === "boolean") return fingerprintChunk(hash, value ? "b:1" : "b:0", budget);
  if (typeof value !== "object") throw new ProjectionLimitError("Permission input is not JSON-compatible.");
  if (seen.has(value)) throw new ProjectionLimitError("Permission input is cyclic.");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > 4_096) throw new ProjectionLimitError("Permission input array is too large.");
      fingerprintChunk(hash, "[", budget);
      for (const item of value) hashPermissionValue(hash, item, budget, seen, depth + 1);
      fingerprintChunk(hash, "]", budget);
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new ProjectionLimitError("Permission input contains a non-plain object.");
    }
    fingerprintChunk(hash, "{", budget);
    let properties = 0;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      properties += 1;
      if (properties > 4_096) throw new ProjectionLimitError("Permission input object is too large.");
      fingerprintChunk(hash, `k:${key}`, budget);
      hashPermissionValue(hash, (value as Readonly<Record<string, unknown>>)[key], budget, seen, depth + 1);
    }
    fingerprintChunk(hash, "}", budget);
  } finally {
    seen.delete(value);
  }
}

function fingerprintChunk(
  hash: ReturnType<typeof createHash>,
  value: string,
  budget: { bytes: number }
): void {
  budget.bytes += Buffer.byteLength(value, "utf8");
  if (budget.bytes > 256 * 1024) throw new ProjectionLimitError("Permission input is too large.");
  hash.update(value).update("\0");
}

function permissionSummary(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  options: ClaudeCanUseToolOptions,
  projection: SafeProjection,
  observedWorkingDirectory?: string
): string {
  const described = projection.text(options.description, 2048);
  const withDescription = (action: string) => described.length === 0 ? action : `${action}\n\n${described}`;
  if (shellTool(toolName)) {
    const command = projection.text(input["command"], 4_096);
    if (command.length === 0) return described || "Run a workspace command.";
    const cwd = projection.text(input["cwd"] ?? input["workdir"] ?? observedWorkingDirectory, 1_024);
    return withDescription(`Run command\n${command}${cwd.length === 0 ? "" : `\n\nWorking directory\n${cwd}`}`);
  }
  if (/^(Glob|Grep)$/i.test(toolName)) {
    const pattern = projection.text(input["pattern"], 2_048);
    const path = projection.text(input["path"], 2_048);
    const evidence = [
      pattern.length === 0 ? "" : `Search pattern\n${pattern}`,
      path.length === 0 ? "" : `Search directory\n${path}`
    ].filter(Boolean).join("\n\n");
    if (evidence.length > 0) return withDescription(evidence);
  }
  const modifiesFile = fileMutationTool(toolName);
  if (modifiesFile || /^Read$/i.test(toolName)) {
    const notebookPath = /^NotebookEdit$/i.test(toolName) ? input["notebook_path"] : undefined;
    const path = projection.text(notebookPath ?? input["file_path"] ?? input["path"] ?? options.blockedPath, 2048);
    if (path.length > 0) return withDescription(`${modifiesFile ? "Modify file" : "Read file"}\n${path}`);
    if (modifiesFile) return described || "Modify a workspace file.";
  }
  const titled = projection.text(options.displayName, 512);
  const explanation = described || titled;
  if (Object.keys(input).length > 0) {
    const args = projection.json(input, 500);
    return [`Tool arguments\n${args}`, explanation].filter(Boolean).join("\n\n");
  }
  return explanation || `Use ${projection.identifier(toolName, "a tool")}.`;
}

function permissionRisk(toolName: string): "low" | "medium" | "high" {
  if (shellTool(toolName)) return "high";
  if (fileMutationTool(toolName)) return "medium";
  return "low";
}

function shellTool(toolName: string): boolean {
  return /^(Bash|Shell|Terminal|Execute|RunCommand)$/i.test(toolName);
}

function fileMutationTool(toolName: string): boolean {
  return /^(Write|Edit|MultiEdit|NotebookEdit|CreateFile|DeleteFile|MoveFile)$/i.test(toolName);
}

function permissionSelection(decision: InteractionDecision): "allow_once" | "allow_for_session" | "deny" {
  if (decision.kind === "selected") {
    return decision.value === "allow_once" || decision.value === "allow_for_session"
      ? decision.value
      : "deny";
  }
  if (decision.kind === "confirmed") return decision.confirmed ? "allow_once" : "deny";
  return "deny";
}

function safePermissionUpdates(
  updates: readonly ClaudePermissionUpdate[],
  targetTrusted: boolean
): ClaudePermissionUpdate[] {
  const safe: ClaudePermissionUpdate[] = [];
  for (const update of updates) {
    if (update.destination !== "session" && update.destination !== "cliArg") continue;
    if (update.type === "setMode") {
      if (update.mode !== "default" && update.mode !== "acceptEdits" && update.mode !== "auto" && update.mode !== "bypassPermissions") continue;
      if (update.mode === "bypassPermissions" && !targetTrusted) continue;
      safe.push({ type: "setMode", mode: update.mode, destination: update.destination });
      continue;
    }
    if (update.type !== "addRules" && update.type !== "replaceRules" && update.type !== "removeRules") continue;
    if (!Array.isArray(update.rules) || update.rules.length > MAX_PERMISSION_RULES
      || (update.behavior !== "allow" && update.behavior !== "deny" && update.behavior !== "ask")) continue;
    const rules = update.rules.flatMap((rule) => {
      if (typeof rule?.toolName !== "string" || rule.toolName.length === 0 || rule.toolName.length > 512
        || (rule.ruleContent !== undefined
          && (typeof rule.ruleContent !== "string" || rule.ruleContent.length > MAX_PERMISSION_RULE_CONTENT))) return [];
      return [{
        toolName: rule.toolName,
        ...(rule.ruleContent === undefined ? {} : { ruleContent: rule.ruleContent })
      }];
    });
    if (rules.length !== update.rules.length) continue;
    safe.push({
      type: update.type,
      rules,
      behavior: update.behavior,
      destination: update.destination
    });
  }
  return safe;
}

function authenticationStateFor(
  account: ClaudeSdkAccountInfo,
  observedApiKeySource?: string
): BackendAuthenticationState {
  if (account.apiProvider !== undefined && account.apiProvider !== "firstParty") return "not_required";
  if (typeof account.email === "string" && account.email.trim().length > 0) return "authenticated";
  if (typeof account.subscriptionType === "string" && account.subscriptionType.trim().length > 0) {
    return "authenticated";
  }
  return [observedApiKeySource, account.tokenSource, account.apiKeySource].some(credentialSourceIsActive)
    ? "authenticated"
    : "signed_out";
}

function credentialSourceIsActive(value: string | undefined): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 && normalized !== "none" && normalized !== "unknown";
}

function emptyUsage(): UsageSnapshot {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cost: 0
  };
}

function nonNegativeFinite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function boundedNativeTaskControlId(value: string, label: string): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!/^claude-task-[a-f0-9]{32}$/u.test(normalized)) {
    throw claudeCodeError(
      "CLAUDE_CODE_NATIVE_TASK_ID_INVALID",
      `${label} is invalid.`,
      "background_task",
      { recovery: "Reload the current Session's task list and retry." }
    );
  }
  return normalized;
}

function nativeTaskControlUnavailable(): JokoError {
  return claudeCodeError(
    "CLAUDE_CODE_NATIVE_TASK_CONTROL_UNAVAILABLE",
    "The exact native runtime does not provide delegated-task control.",
    "background_task",
    { recovery: "Refresh the Backend descriptor and use only advertised task controls." }
  );
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function throwCombinedFailures(failures: readonly unknown[], message: string): void {
  if (failures.length === 0) return;
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(failures, message);
}

function runtimeFailureMayHaveChanged(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && (error as Readonly<Record<string, unknown>>)["stateMayHaveChanged"] === true;
}

function positiveBound(value: number | undefined, fallback: number, maximum: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 && value <= maximum
    ? value
    : fallback;
}

async function waitFor<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
  timeoutError: () => unknown
): Promise<T> {
  if (signal.aborted) throw signal.reason ?? new Error("The operation was aborted.");
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => rejectPromise(signal.reason ?? new Error("The operation was aborted.")));
    const timer = setTimeout(() => finish(() => rejectPromise(timeoutError())), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolvePromise(value)),
      (error) => finish(() => rejectPromise(error))
    );
  });
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  return new Promise<T | undefined>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => resolvePromise(undefined));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolvePromise(value)),
      (error) => finish(() => rejectPromise(error))
    );
  });
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  await Promise.race([
    promise.then(() => undefined, () => undefined),
    new Promise<void>((resolvePromise) => setTimeout(resolvePromise, timeoutMs))
  ]);
}

function trimMap<Key, Value>(map: Map<Key, Value>, maximum: number): void {
  while (map.size > maximum) {
    const first = map.keys().next();
    if (first.done) return;
    map.delete(first.value);
  }
}
