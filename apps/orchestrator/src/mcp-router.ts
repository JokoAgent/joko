import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { validateHeaderValue } from "node:http";
import { isAbsolute, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { CallToolResultSchema, CreateTaskResultSchema, ListToolsResultSchema, type CallToolRequest, type CreateTaskResult, type Progress } from "@modelcontextprotocol/sdk/types.js";
import type { Transport, FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { PiMcpBridgeOptions, PiMcpToolDescriptor, PiNativeRootQueueInput } from "@joko/adapter-pi";
import { validateMcpEndpoint } from "@joko/adapter-pi";
import { requiresNativeRootCall, CONTACT_TOOL_PROVIDER_ID, contactsToolEffect, NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD, redactSecrets, type BlobRef, type PolicySubjectKind, type PartnerLearningReceipt, type PartnerLearningTurnSource, type PartnerLearningToolAuthority, type SessionDescriptor } from "@joko/core";
import { operationBodyHash, type OperationalStore } from "@joko/store";
import { DocumentPathError, type DocumentPathAuthorizer } from "@joko/tool-document";

import { ComputerToolBridgeProvider } from "./computer-tool-bridge.js";
import { SESSION_HELPER_TOOL_PROVIDER_ID, type RuntimeServer, type RuntimeTool } from "./session-helper-runtime-catalog.js";
import { projectVisibilityMetadata, visibleProject } from "./session-helper-projects.js";
import { projectProfileMetadata, type ProjectProfilePatch } from "./project-profile.js";
import { PLUGIN_MARKET_SEARCH, PLUGIN_MARKET_SERVER, PluginMarketTools } from "./plugin-market-tools.js";
import { MAKER_MEMORY_PROVIDER_ID, MAKER_MEMORY_TOOLS, MakerMemoryBridgeProvider } from "./maker-memory.js";
import type { CredentialManager } from "./credential-manager.js";
import { McpAudioArtifacts } from "./mcp-audio-artifacts.js";
import {
  McpAudioResultMapper,
  audioResultMappingFromMeta,
  mcpAudioResultMappingUsesNetwork,
  parseMcpAudioResultMapping,
  type McpAudioResultDownloader,
  type McpAudioResultMapping
} from "./mcp-audio-result-mapping.js";
import type {
  NativeAuthRecoveryPort,
  NativeAuthRecoverySignedRunnerEvidence,
  NativeAuthRecoverySnapshot,
  NativeAuthRecoveryRemoteRunnerEvidence,
  NativeAuthRunnerProof,
  RemoteNativeAuthRunnerAttestation
} from "./native-auth-recovery.js";
import { nativeAuthCredentialDigest, verifyRemoteNativeAuthRunnerAttestation } from "./native-auth-recovery.js";
import { MCP_APPS_EXTENSION, toolVisibleTo, uiToolUri } from "./mcp-apps/protocol.js";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { AppConnection, type AppServerConfig } from "./mcp-apps/connection.js";
import { McpInitializeAttempt, McpInitializeError } from "./mcp-apps/initialize.js";
import type { McpAppCapture, McpAppCaptureInput } from "./mcp-apps/manager.js";
import type { McpModelChannel } from "./mcp-apps/server-proxy.js";
import { nativeBindingFingerprint } from "./native-state-observation.js";
import { getSharedMcpJsonSchemaValidator } from "./mcp-json-schema-validator.js";
import { setupCredentialHttpsEndpoint, setupCredentialRevision } from "./setup-credential-exchange.js";
import type { ProjectReadInvocation } from "./project-business.js";
import { bindProjectExtension, type ProjectExtensionQuery, type ProjectExtensionRegistration } from "./project-extension-query.js";

export const MCP_BRIDGE_RESPONSE_MAXIMUM_BYTES = 2 * 1024 * 1024;
export const MCP_STDIO_ARGUMENT_CREDENTIAL_ERROR = "MCP command arguments cannot contain credentials. Use an environment credential binding.";
const MCP_BRIDGE_INLINE_RESULT_MAXIMUM_BYTES = 512 * 1024;
const MCP_BRIDGE_PREVIEW_MAXIMUM_BYTES = 128 * 1024;

export type McpBridgeErrorCode = "resource_exhausted" | "artifact_unavailable" | "invalid_result";

export class McpResultResourceExhaustedError extends Error {
  readonly code = "resource_exhausted" as const;

  constructor() {
    super("MCP tool result exceeds the configured Artifact capacity.");
    this.name = "McpResultResourceExhaustedError";
  }
}

export type McpServerState = "disabled" | "starting" | "connected" | "degraded" | "disconnected" | "error";

export const MCP_TOOL_DISCOVERY_DEFAULT_TIMEOUT_MS = 30_000;
export const MCP_TOOL_DISCOVERY_MAXIMUM_PAGES = 256;
export const MCP_TOOL_DISCOVERY_MAXIMUM_TOOLS = 10_000;
export const MCP_TOOL_DISCOVERY_MAXIMUM_BYTES = 16 * 1024 * 1024;

export type McpToolDiscoveryErrorCode =
  | "aborted"
  | "timed_out"
  | "invalid_page"
  | "pagination_cycle"
  | "page_limit"
  | "tool_limit"
  | "catalog_too_large";

export class McpToolDiscoveryError extends Error {
  constructor(readonly code: McpToolDiscoveryErrorCode, message: string) {
    super(message);
    this.name = "McpToolDiscoveryError";
  }
}

export interface McpCredentialBinding {
  readonly target: "header" | "environment";
  readonly name: string;
  readonly credentialReferenceId: string;
}

interface McpServerBase {
  readonly id: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly credentialBindings: readonly McpCredentialBinding[];
}

export interface McpStdioServerInput extends McpServerBase {
  readonly transport: "stdio";
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  /** Non-secret environment only. Secret values must use credentialBindings. */
  readonly environment?: Readonly<Record<string, string>>;
}

export interface McpHttpServerInput extends McpServerBase {
  readonly transport: "streamable_http" | "sse";
  readonly endpoint: string;
}

export type McpServerInput = McpStdioServerInput | McpHttpServerInput;

const MAX_SETUP_MCP_HEADERS = 8;
const MAX_SETUP_MCP_HEADER_BYTES = 16 * 1024;
export interface SetupMcpHeaderValue {
  readonly name: string;
  readonly value: string;
  readonly expiresAt?: number;
}

export interface McpToolDescriptor {
  readonly serverId: string;
  readonly name: string;
  /** Service-owned direct runtime name; absent for every user MCP server. */
  readonly runtimeName?: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** Host-only explicit mapping for supplier-owned structured audio fields. */
  readonly audioResultMapping?: McpAudioResultMapping;
  readonly requiresPermission: boolean;
  readonly requiresNativeRoot?: true;
  readonly nativeRootActions?: readonly string[];
  readonly nativeRootRemoteSessionActions?: readonly string[];
  readonly alwaysLoad?: true;
  readonly modelVisible?: boolean;
  readonly appResourceUri?: string;
  readonly appTitle?: string;
}

export interface McpServerDescriptor {
  readonly initializeIssue?: McpInitializeError["issue"];
  readonly id: string;
  readonly displayName: string;
  readonly transport: McpServerInput["transport"];
  readonly endpointDisplay: string;
  readonly enabled: boolean;
  readonly state: McpServerState;
  readonly runtimeGeneration: number;
  readonly tools: readonly McpToolDescriptor[];
  readonly credentialBindings: readonly (McpCredentialBinding & { readonly configured: boolean })[];
  readonly configuration:
    | {
      readonly case: "stdio";
      readonly command: string;
      readonly arguments: readonly string[];
      readonly workingDirectory: string;
      readonly environment: Readonly<Record<string, string>>;
    }
    | { readonly case: "streamableHttp" | "sse"; readonly endpoint: string };
  readonly version: bigint;
  readonly updatedAt: number;
  readonly error?: string;
  readonly errorCode?: McpToolDiscoveryErrorCode;
}

export interface McpCallResult {
  readonly content: readonly unknown[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError: boolean;
  /** Private View metadata, removed from the model-facing normalization. */
  readonly _meta?: Readonly<Record<string, unknown>>;
}

/** Binary outputs created by an in-process service provider, never accepted from remote MCP. */
export interface BridgeToolImageOutput {
  readonly blob: BlobRef;
  readonly alt?: string;
}

export interface BridgeToolArtifactOutput {
  readonly blob: BlobRef;
  readonly label: string;
}

export interface BridgeToolCallResult extends McpCallResult {
  readonly hostImages?: readonly BridgeToolImageOutput[];
  readonly hostArtifacts?: readonly BridgeToolArtifactOutput[];
}

export interface McpListedTool {
    readonly name: string;
    readonly title?: string;
    readonly description?: string;
    readonly inputSchema: Readonly<Record<string, unknown>>;
    readonly outputSchema?: Readonly<Record<string, unknown>>;
    readonly _meta?: Readonly<Record<string, unknown>>;
    readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean };
}

export interface McpToolListPage {
  readonly tools: readonly McpListedTool[];
  readonly nextCursor?: string;
}

export interface McpClientConnection {
  readonly appConnection?: AppConnection;
  listTools(cursor?: string, signal?: AbortSignal): Promise<McpToolListPage>;
  callTool(name: string, arguments_: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<McpCallResult>;
  readResource(uri: string, signal: AbortSignal): Promise<{ readonly contents: readonly unknown[] }>;
  close(): Promise<void>;
}

export interface McpClientFactoryInput {
  readonly config: McpServerInput;
  readonly generation: number;
  readonly credentials: Readonly<Record<string, string>>;
  readonly assertCurrent?: () => void;
  readonly onClose: () => void;
  readonly onError: (error: Error) => void;
}

export interface McpClientFactory {
  connect(input: McpClientFactoryInput): Promise<McpClientConnection>;
}

/** Narrow Artifact capability required by the MCP bridge. */
export interface McpResultArtifactStore {
  readonly maximumBlobBytes: number;
  ingestBytes(
    bytes: Uint8Array,
    options?: { readonly fileName?: string; readonly mimeType?: string; readonly expiresAt?: number }
  ): Promise<BlobRef>;
}

/**
 * A service-owned Tool Provider exposed through the same authenticated,
 * generation-fenced Pi bridge as MCP without being persisted as user MCP
 * configuration. The provider remains responsible for its own lifecycle.
 */
export interface BridgeToolProvider {
  /** Issued by the managed runtime, never by external MCP discovery. */
  readonly projectExtension?: ProjectExtensionRegistration;
  captureProjectRead?(targetId: string): () => void;
  /** Only a managed extension can expose a task-bound local MCP App. */
  appConfig?(sessionId: string): import("./mcp-apps/plugin.js").PluginAppConfig;
  readonly id: string;
  readonly generation: number;
  readonly available: boolean;
  /** The existing management facade is meaningful only in the canonical Partner task. */
  readonly canonicalPartnerOnly?: boolean;
  /** Private tools that require the task owner's authority even during a shared Session. */
  readonly ownerOnlyInSharedTask?: boolean;
  /** Capability-neutral subject applied to this Provider's full Tool snapshot. */
  readonly policySubject?: PolicySubjectKind;
  /** Provider-owned declaration for ordinary user/project availability policy. */
  readonly configurablePolicy?: BridgeToolPolicyDeclaration;
  /** Model-visible installed plugin tools can be reauthorized on a new local Pi grant. */
  readonly activateOnGrant?: true;
  /** False omits this Provider only from newly-created Pi snapshots. */
  readonly includeInSnapshot?: boolean;
  /** Optional product-scope gate sampled only when one new Target runtime is frozen. */
  includeForTarget?(targetId: string): boolean;
  /** Private Session-scoped resources may resolve to a Partner Home while work runs elsewhere. */
  includeForSession?(sessionId: string, targetId: string): boolean;
  toolsForSession?(sessionId: string, targetId: string): readonly McpToolDescriptor[];
  /** Read only the granted wrapper's public catalog, without calling a tool or probing an upstream. */
  nestedRuntimeTools?(context: BridgeToolCallContext): readonly RuntimeTool[];
  readonly tools: readonly McpToolDescriptor[];
  callTool(
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    context: BridgeToolCallContext
  ): Promise<BridgeToolCallResult>;
}

type NativeToolAdmission = (sessionId: string, serverId: string, toolName: string,
  args: Readonly<Record<string, unknown>>, signal: AbortSignal, ownerOnly: boolean) => Promise<NativeBridgeToolAdmission>;

export interface BridgeToolPolicyDeclaration {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly productDefaultEnabled: boolean;
  readonly localizations?: Readonly<Record<string, {
    readonly displayName: string;
    readonly description: string;
  }>>;
}

export interface NativeBridgeToolAdmission {
  readonly taskSharingAction?: "state" | "invite";
  readonly assertCurrent: () => void;
  readonly privateMemoryReader?: () => string | undefined;
  readonly canListRecentMemory?: () => boolean;
  readonly personalMemory?: true;
  readonly repositoryMemory?: true;
  readonly workerMemoryHome?: string;
  readonly ownerMemoryProjects?: { readonly selectedTargetId?: string };
  readonly inputQueueItem?: { readonly id: string; readonly runId: string; readonly attemptId: string };
  readonly memoryMaintenance?: {
    readonly sourceOperationId: string;
    readonly authorize?: () => Promise<void>;
  };
  readonly authorizeTaskPath?: DocumentPathAuthorizer;
}

/** Product scope authenticated from the durable Session binding, never from tool arguments. */
export interface BridgeToolCallContext {
  readonly memorySearchOwner?: NativeBridgeToolAdmission["privateMemoryReader"];
  readonly taskSharingAction?: NativeBridgeToolAdmission["taskSharingAction"];
  readonly canListRecentMemory?: NativeBridgeToolAdmission["canListRecentMemory"];
  /** Only a fully projected inline result can seed the private read cache. */
  /** Partner reads require the original native tool proof and the projected, inline result. */
  readonly onPartnerMemoryRead?: (accept: (output: unknown) => void) => void;
  readonly memoryReadReceipt?: {
    readonly reader: () => string | undefined;
    readonly onInline: (accept: (output: unknown) => void) => void;
  };
  readonly workerMemoryHome?: string;
  readonly repositoryMemory?: true;
  readonly assertCurrent?: () => void;
  /** Apply the same credential redaction and size limit before storing a result receipt. */
  readonly normalizeResultForStorage?: (result: McpCallResult) => McpCallResult;
  /** Capture the original credential for a dispatched image whose model can leave discovery before completion. */
  readonly acceptDispatchedImageResult?: (assertCredentialCurrent: () => void) => void;
  /** Present only after consuming a service-owned proof of the SDK root tool. */
  readonly assertNativeRoot?: () => void;
  /** Only the reviewed local rename can advance the target for its own reply. */
  readonly acceptProjectRename?: (nextRevision: bigint, displayName: string) => void;
  readonly acceptProjectProfile?: (nextRevision: bigint, displayName: string, patch: ProjectProfilePatch) => void;
  readonly acceptProjectVisibility?: (nextRevision: bigint, archivedAt: number | undefined) => void;
  /** The original input when the parent Pi RPC tied it to this native root proof. */
  readonly nativeRootQueueInput?: PiNativeRootQueueInput;
  /** The sole active Queue Attempt captured before native tool admission awaited policy. */
  readonly inputQueueItem?: NativeBridgeToolAdmission["inputQueueItem"];
  readonly localProductScope?: true;
  /** One parsed read inside a pinned turn, before any filesystem checkout. */
  readonly projectRead?: true;
  readonly projectExtension?: ProjectExtensionQuery;
  /** Check only the current native prompt's granted search tool, without invoking it. */
  readonly pluginMarketSearchAvailable?: () => boolean;
  /** Available only to the local task helper inside the same authenticated prompt. */
  readonly runtimeCatalog?: () => readonly RuntimeServer[];
  readonly personalMemory?: true;
  readonly ownerMemoryProjects?: NativeBridgeToolAdmission["ownerMemoryProjects"];
  readonly memoryMaintenance?: NativeBridgeToolAdmission["memoryMaintenance"];
  readonly authorizeTaskPath?: DocumentPathAuthorizer;
  readonly sessionId: string;
  readonly targetId: string;
  readonly generation: number;
  readonly providerGeneration?: number;
  /** Grant-bound digest of the native tool-call identity; the raw ID is never forwarded. */
  readonly requestIdentity?: string;
  /** Digest binding the request identity to its canonical authenticated body. */
  readonly effectIdentity?: string;
  readonly requestBodyHash?: string;
  readonly partnerLearningSave?: PartnerLearningSaveCapture;
}

export interface PartnerLearningSaveCapture {
  recordSaved(store: OperationalStore, receipt: PartnerLearningReceipt): void;
}

interface StoredMcpServer {
  readonly input: McpServerInput;
  readonly generation: number;
  readonly version: string;
  readonly updatedAt: number;
}

interface StoredMcpCatalog {
  readonly format: 1;
  readonly lastGeneration: number;
  readonly servers: readonly StoredMcpServer[];
}

class ExpiredMcpSession extends Error {
  constructor(status: number) {
    super(`MCP session expired (HTTP ${status}). The request was not replayed. Check whether the operation completed before retrying.`);
  }
}

interface Runtime {
  readonly serverId: string;
  readonly generation: number;
  connection: McpClientConnection;
  readonly assertCredentialsCurrent?: () => void;
  expired?: boolean;
  recovery?: Promise<void>;
  readonly tools: readonly McpToolDescriptor[];
  latestAppTools?: AppToolCatalog;
  state: McpServerState;
  error?: string;
}

interface AppToolCatalog {
  readonly tools: readonly McpToolDescriptor[];
  readonly digest: string;
}

interface BridgeGrant {
  readonly digest: Buffer;
  /** Stable digest of immutable grant authority; excludes bearer material and expiry. */
  readonly authorityDigest: Buffer;
  readonly serverGenerations: ReadonlyMap<string, number>;
  readonly tools: readonly PiMcpToolDescriptor[];
  readonly appToolCatalogs: ReadonlyMap<string, AppToolCatalog>;
  readonly audioResultMappings: ReadonlyMap<string, McpAudioResultMapping>;
  readonly publishCompleteOutput: boolean;
  readonly expectedPiGeneration?: number;
  readonly workerReferenceScope?: string;
  readonly productScope?: {
    readonly sessionId: string;
    readonly targetId: string;
  };
  readonly nativeAuth?: {
    readonly catalogGeneration: number;
    readonly providerIds: ReadonlySet<string>;
    readonly authenticatedProviderIds: Set<string>;
    /** Digest of a parent-extension-only reservation authority. */
    readonly launchAuthorityDigest?: Buffer;
    readonly leases: Map<string, NativeAuthLease>;
  };
  expiresAt: number;
}
interface NativeRootProof {
  readonly grant: BridgeGrant; readonly requestId: string; readonly serverId: string; readonly toolName: string;
  readonly argumentsHash: string; readonly assertCurrent: () => void; readonly expiresAt: number;
  readonly queueInput?: PiNativeRootQueueInput;
}
interface ModelChannel extends McpModelChannel { readonly grant: BridgeGrant; readonly runtime: Runtime }
interface AppModelInvocation {
  readonly connection: AppConnection;
  readonly params: CallToolRequest["params"];
  readonly onprogress?: (progress: Progress) => void;
}

interface NativeAuthLease {
  readonly runId: string;
  readonly runnerFence: string;
  readonly providerId: string;
  readonly accountId: string;
  authGeneration: string;
  readonly catalogGeneration: number;
  sourceCatalogGeneration: number;
  refreshPending: boolean;
  refreshSuperseded: boolean;
  release?: Promise<PiNativeAuthLeaseResult>;
  expiresAt: number;
}

interface DetachedNativeAuthLease {
  readonly digest: Buffer;
  readonly sessionId: string;
  readonly targetId: string;
  readonly generation: number;
  readonly runnerProductGeneration: number;
  readonly providerId: string;
  readonly catalogGeneration: number;
  readonly runId: string;
  readonly runnerFence: string;
  readonly owner: NonNullable<BridgeGrant["nativeAuth"]>;
  readonly lease: NativeAuthLease;
  recoveryId?: string;
  recoveryProof?: string;
  released: boolean;
  expiresAt: number;
}

interface NativeAuthProviderRouteState {
  epoch: number;
  fenced: boolean;
  routeToken: object;
  inFlight: number;
  readonly idleWaiters: Set<() => void>;
}

interface NativeAuthProviderAdmission {
  readonly providerId: string;
  readonly state: NativeAuthProviderRouteState;
  readonly epoch: number;
  readonly routeToken: object;
  readonly fencedAtStart: boolean;
}

export interface NativeAuthProviderFence {
  readonly routeToken: object;
  readonly settlement: Promise<void>;
}

interface NormalizedMcpResult {
  readonly value: McpCallResult;
  readonly bytes: Uint8Array;
}

interface McpCompleteOutputOwner {
  readonly session: SessionDescriptor;
  readonly assertCurrent: () => void;
}

export interface McpBridgeCallResult {
  readonly content: readonly unknown[];
  readonly details?: Readonly<Record<string, unknown>>;
  readonly isError: boolean;
  readonly error?: string;
  readonly errorCode?: McpBridgeErrorCode;
}

export interface PiMcpBridgeSnapshot {
  readonly mcpBridge: PiMcpBridgeOptions;
  /** Service-only HTTP/SSE protocol routes; never part of the Pi tool payload. */
  readonly modelServerIds: readonly string[];
  readonly expiresAt: number;
  /** Recheck that this exact immutable grant is still live. */
  assertCurrent(): void;
  /** Extend this exact immutable grant without changing its token or tool snapshot. */
  renew(ttlMs?: number): number;
  revoke(): void;
}

export interface McpRouterOptions {
  readonly store: OperationalStore;
  /** In-process services admitted by this host. Configured MCP servers have their own grants. */
  readonly bridgeProviderIds?: readonly string[];
  readonly credentials: CredentialManager;
  readonly onAppToolCall?: (input: McpAppCaptureInput) => Promise<McpAppCapture | undefined>;
  /** Publish only after a committed catalog change has finished discovery. */
  readonly onCatalogChange?: () => void;
  readonly onAppConnectionOpen?: (connection: AppConnection) => void;
  readonly onAppConnectionRelease?: (connection: AppConnection) => Promise<void>;
  readonly resultArtifacts?: McpResultArtifactStore;
  readonly audioResultDownloader?: McpAudioResultDownloader;
  readonly clientFactory?: McpClientFactory;
  readonly scopeId?: string;
  readonly now?: () => number;
  readonly bridgeGrantTtlMs?: number;
  readonly nativeAuthLeaseTtlMs?: number;
  readonly nativeAuth?: PiNativeAuthLeaseSource;
  readonly nativeAuthRecovery?: NativeAuthRecoveryPort;
  readonly trustedManagedRunnerScriptSha256?: string;
  readonly toolDiscoveryPolicy?: Partial<McpToolDiscoveryPolicy>;
  /** Private product selections affect only a newly frozen Target runtime. */
  readonly targetReferences?: (targetId: string, sessionId?: string) => {
    readonly mcpIds?: ReadonlySet<string>;
    readonly toolsetIds?: ReadonlySet<string>;
    readonly workerReferenceScope?: string;
  } | undefined;
  readonly isGroupSession?: (sessionId: string) => boolean;
  readonly capturePartnerLearningSave?: (source: PartnerLearningTurnSource) => PartnerLearningSaveCapture | undefined;
}

/**
 * In-process sealed-vault join used only by the authenticated loopback lease
 * route. Account identity and credential generations never cross the route.
 */
export interface PiNativeAuthLeaseSource {
  describe(providerId: string): {
    readonly accountId: string;
    readonly authGeneration: string;
    readonly catalogGeneration: number;
    readonly authenticated: boolean;
  };
  load(input: {
    readonly providerIds: readonly string[];
    readonly expectedCatalogGeneration: number;
  }): {
    readonly catalogGeneration: number;
    readonly credentials: Readonly<Record<string, unknown>>;
  };
  persist(input: {
    readonly providerId: string;
    readonly credential: unknown;
    readonly expectedCatalogGeneration: number;
    readonly expectedAccountId: string;
  }): Promise<unknown>;
}

export interface PiNativeAuthLeaseResult {
  readonly active: boolean;
  /** Relative lease lifetime for the runner's own monotonic clock. */
  readonly validForMs?: number;
  readonly credential?: unknown;
  /** Returned only once to the trusted managed runner and never persisted raw. */
  readonly recoveryProof?: string;
}

interface NativeAuthRunnerReservationInput {
  readonly authorization: string | undefined;
  readonly launchAuthorization: string | undefined;
  readonly generation: number;
  readonly runnerProductGeneration: number;
  readonly sessionId: string;
  readonly targetId: string;
  readonly providerId: string;
  readonly catalogGeneration: number;
  readonly runId: string;
  readonly runnerFence: string;
  readonly publicKey: string;
}

interface NativeAuthRunnerReservationResult {
  readonly reserved: true;
  readonly reservationId: string;
  readonly serviceGeneration: number;
  readonly validForMs: number;
}

interface NativeAuthLeaseInput {
  readonly authorization: string | undefined;
  readonly action: "acquire" | "validate" | "release";
  readonly generation: number;
  readonly runnerProductGeneration: number;
  readonly sessionId: string;
  readonly targetId: string;
  readonly providerId: string;
  readonly catalogGeneration: number;
  readonly runId: string;
  readonly runnerFence: string;
  readonly credential?: unknown;
  readonly recoveryProof?: string;
  readonly recovery?: { readonly runnerPid: number };
  readonly runnerProof?: NativeAuthRunnerProof;
  readonly remoteRunnerAttestation?: RemoteNativeAuthRunnerAttestation;
}

export interface McpToolDiscoveryPolicy {
  readonly timeoutMs: number;
  readonly maximumPages: number;
  readonly maximumTools: number;
  readonly maximumBytes: number;
}

const DEFAULT_MCP_TOOL_DISCOVERY_POLICY: McpToolDiscoveryPolicy = {
  timeoutMs: MCP_TOOL_DISCOVERY_DEFAULT_TIMEOUT_MS,
  maximumPages: MCP_TOOL_DISCOVERY_MAXIMUM_PAGES,
  maximumTools: MCP_TOOL_DISCOVERY_MAXIMUM_TOOLS,
  maximumBytes: MCP_TOOL_DISCOVERY_MAXIMUM_BYTES
};

/**
 * Supervises MCP transports and keeps each Pi bridge token pinned to a complete
 * server-generation/tool snapshot. Updating an MCP server never retargets an
 * already running Pi process to a newer server generation.
 */
export class McpRouter {
  readonly #store: OperationalStore;
  readonly #credentials: CredentialManager;
  readonly #onAppToolCall: McpRouterOptions["onAppToolCall"];
  readonly #onAppConnectionOpen: McpRouterOptions["onAppConnectionOpen"];
  readonly #onAppConnectionRelease: McpRouterOptions["onAppConnectionRelease"];
  readonly #snapshotGrants = new WeakMap<PiMcpBridgeSnapshot, BridgeGrant>();
  readonly #modelChannels = new Set<ModelChannel>();
  readonly #modelConnections = new WeakMap<AppConnection, ModelChannel>();
  readonly #resultArtifacts: McpResultArtifactStore | undefined;
  readonly #audioArtifacts: McpAudioArtifacts | undefined;
  readonly #audioResultMapper: McpAudioResultMapper | undefined;
  readonly #factory: McpClientFactory;
  readonly #scopeId: string;
  readonly #now: () => number;
  readonly #resultCapacityBytes: number;
  readonly #bridgeGrantTtlMs: number;
  readonly #nativeAuthLeaseTtlMs: number;
  readonly #nativeAuth: PiNativeAuthLeaseSource | undefined;
  readonly #nativeAuthRecovery: NativeAuthRecoveryPort | undefined;
  readonly #trustedManagedRunnerScriptSha256: string | undefined;
  readonly #toolDiscoveryPolicy: McpToolDiscoveryPolicy;
  readonly #servers = new Map<string, StoredMcpServer>();
  readonly #runtimes = new Map<string, Map<number, Runtime>>();
  readonly #states = new Map<string, {
    readonly state: McpServerState;
    readonly initializeIssue?: McpInitializeError["issue"];
    readonly generation: number;
    readonly error?: string;
    readonly errorCode?: McpToolDiscoveryErrorCode;
  }>();
  readonly #grants = new Map<string, BridgeGrant>();
  readonly #nativeRootProofs = new Map<string, NativeRootProof>();
  /**
   * A detached child owns its short native-auth lease independently of the
   * parent Pi runtime's ordinary MCP grant. Keeping only the bearer digest and
   * exact product/runner fences here lets the parent runtime release its tool
   * snapshot without revoking an already-running child or extending ordinary
   * MCP authority.
   */
  readonly #detachedNativeAuthLeases = new Map<string, Map<string, DetachedNativeAuthLease>>();
  readonly #recoveryNativeAuthLeases = new Map<string, DetachedNativeAuthLease>();
  readonly #nativeAuthReleaseTails = new Map<string, Promise<void>>();
  readonly #nativeAuthProviderRoutes = new Map<string, NativeAuthProviderRouteState>();
  readonly #remoteAttestationNonces = new Map<string, number>();
  readonly #bridgeToolProviders = new Map<string, BridgeToolProvider>();
  readonly #bridgeProviderIds: ReadonlySet<string> | undefined;
  #nativeToolAdmission?: NativeToolAdmission;
  #localCodexApproval?: (sessionId: string, targetId: string, serverId: string, toolName: string) => boolean;
  readonly #targetReferences: McpRouterOptions["targetReferences"];
  readonly #onCatalogChange: McpRouterOptions["onCatalogChange"];
  // Managed generations can be replaced while their native sessions finish.
  // Keep only detached tool names for a task's next Pi grant, never a token.
  readonly #localPiCatalogs = new Map<string, {
    readonly generation: number; readonly targetId: string; readonly names: ReadonlySet<string>; expiresAt: number;
  }>();
  readonly #isGroupSession: McpRouterOptions["isGroupSession"];
  readonly #capturePartnerLearningSave: McpRouterOptions["capturePartnerLearningSave"];
  readonly #partnerLearningAuthorities = new Map<string, {
    readonly authority: PartnerLearningToolAuthority;
    readonly expiresAt: number;
    bodyHash?: string;
    claimed?: boolean;
  }>();
  #lastGeneration = 0;
  #initialized = false;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: McpRouterOptions) {
    this.#bridgeProviderIds = options.bridgeProviderIds && new Set(options.bridgeProviderIds);
    this.#targetReferences = options.targetReferences;
    this.#onCatalogChange = options.onCatalogChange;
    this.#isGroupSession = options.isGroupSession;
    this.#capturePartnerLearningSave = options.capturePartnerLearningSave;
    this.#store = options.store;
    this.#credentials = options.credentials;
    this.#onAppToolCall = options.onAppToolCall;
    this.#onAppConnectionOpen = options.onAppConnectionOpen;
    this.#onAppConnectionRelease = options.onAppConnectionRelease;
    this.#resultArtifacts = options.resultArtifacts;
    this.#audioArtifacts = options.resultArtifacts === undefined ? undefined : new McpAudioArtifacts(options.store, options.resultArtifacts);
    this.#audioResultMapper = options.resultArtifacts === undefined
      ? undefined
      : new McpAudioResultMapper(options.resultArtifacts.maximumBlobBytes, options.audioResultDownloader);
    this.#factory = options.clientFactory ?? new SdkMcpClientFactory();
    this.#scopeId = options.scopeId ?? "orchestrator";
    this.#now = options.now ?? Date.now;
    this.#resultCapacityBytes = options.resultArtifacts?.maximumBlobBytes ?? 256 * 1024 * 1024;
    this.#bridgeGrantTtlMs = options.bridgeGrantTtlMs ?? 24 * 60 * 60_000;
    this.#nativeAuthLeaseTtlMs = options.nativeAuthLeaseTtlMs ?? 15_000;
    this.#nativeAuth = options.nativeAuth;
    this.#nativeAuthRecovery = options.nativeAuthRecovery;
    this.#trustedManagedRunnerScriptSha256 = options.trustedManagedRunnerScriptSha256;
    this.#toolDiscoveryPolicy = {
      ...DEFAULT_MCP_TOOL_DISCOVERY_POLICY,
      ...options.toolDiscoveryPolicy
    };
    if (!Number.isSafeInteger(this.#resultCapacityBytes) || this.#resultCapacityBytes < 1) {
      throw new RangeError("MCP Artifact capacity is invalid.");
    }
    if (!Number.isSafeInteger(this.#bridgeGrantTtlMs) || this.#bridgeGrantTtlMs < 1_000) throw new RangeError("MCP bridge grant lifetime is invalid.");
    if (!Number.isSafeInteger(this.#nativeAuthLeaseTtlMs) || this.#nativeAuthLeaseTtlMs < 1_000 || this.#nativeAuthLeaseTtlMs > 60_000) {
      throw new RangeError("Native auth lease lifetime is invalid.");
    }
    if (this.#nativeAuthRecovery !== undefined
        && !/^[0-9a-f]{64}$/u.test(this.#trustedManagedRunnerScriptSha256 ?? "")) {
      throw new RangeError("Managed runner trust anchor is invalid.");
    }
    validateToolDiscoveryPolicy(this.#toolDiscoveryPolicy);
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return;
    await this.#nativeAuthRecovery?.initialize();
    const stored = this.#store.findSetting<StoredMcpCatalog>("service", this.#scopeId, "mcp_catalog");
    if (stored !== undefined) {
      if (stored.value.format !== 1 || !Array.isArray(stored.value.servers) || !Number.isSafeInteger(stored.value.lastGeneration)) {
        throw new Error("MCP catalog setting has an unsupported format.");
      }
      this.#lastGeneration = stored.value.lastGeneration;
      for (const raw of stored.value.servers) {
        const server = validateStoredServer(raw);
        await validateServerInput(server.input);
        if (this.#servers.has(server.input.id)) throw new Error("MCP catalog contains duplicate server IDs.");
        this.#servers.set(server.input.id, server);
        this.#states.set(server.input.id, unsafeStdioArguments(server.input)
          ? { state: "error", generation: server.generation, error: MCP_STDIO_ARGUMENT_CREDENTIAL_ERROR }
          : { state: server.input.enabled ? "disconnected" : "disabled", generation: server.generation });
      }
    }
    this.#initialized = true;
    await Promise.all([...this.#servers.values()].filter((server) => server.input.enabled && this.#states.get(server.input.id)?.state !== "error").map(async (server) => {
      try { await this.#start(server); } catch { /* State retains the redacted error. */ }
    }));
  }

  list(state?: McpServerState): readonly McpServerDescriptor[] {
    this.#assertInitialized();
    return [...this.#servers.values()]
      .map((server) => this.#descriptor(server))
      .filter((server) => state === undefined || server.state === state)
      .sort((left, right) => left.displayName.localeCompare(right.displayName, "en") || left.id.localeCompare(right.id, "en"));
  }

  get(serverId: string): McpServerDescriptor {
    this.#assertInitialized();
    return this.#descriptor(this.#requireServer(serverId));
  }

  portableSetupServers() {
    this.#assertInitialized();
    return [...this.#servers.values()].sort((a, b) => a.input.id.localeCompare(b.input.id, "en")).flatMap(server => {
      const { input } = server;
      if (input.transport === "stdio") return [];
      try {
        const url = new URL(input.endpoint);
        const credentialsRequired = Boolean(url.username || url.password || url.search || url.hash || input.credentialBindings.length);
        url.username = ""; url.password = ""; url.search = ""; url.hash = "";
        const endpoint = url.href;
        validateMcpEndpoint(endpoint);
        if (endpoint.length > 2_048 || !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(input.id)
          || !input.displayName.trim() || input.displayName.length > 256 || /[\0-\x1f\x7f]/u.test(input.displayName)) return [];
        if ([endpoint, decodeURIComponent(endpoint), input.displayName, input.id].some(value => this.#redactText(value) !== value)) return [];
        const headers = this.#setupHeaderAuthority(server);
        const credentialTransferRevision = headers ? setupCredentialRevision(operationBodyHash({ version: server.version, headers })) : undefined;
        return [{ id: input.id, displayName: input.displayName, endpoint, transport: input.transport, enabled: input.enabled, credentialsRequired, credentialTransferRevision }];
      } catch {
        return [];
      }
    }).slice(0, 64);
  }

  /** Source-only authority. The witness retires on a catalog edit or credential rotation. */
  setupMcpCredentialAuthority(serverId: string) {
    this.#assertInitialized();
    const selected = this.#servers.get(serverId);
    if (!selected) return undefined;
    const headers = this.#setupHeaderAuthority(selected);
    if (!headers) return undefined;
    const witness = operationBodyHash({ version: selected.version, headers });
    const recheck = () => {
      if (this.#servers.get(serverId) !== selected ||
        operationBodyHash({ version: selected.version, headers: this.#setupHeaderAuthority(selected) }) !== witness) {
        throw new Error("The original MCP credential binding changed.");
      }
    };
    return { witness, read: (): SetupMcpHeaderValue[] => {
      recheck();
      const values = headers.map(({ name, reference, expiresAt }) => {
        const value = this.#credentials.resolve(reference);
        validateHeaderValue(name, value);
        if (!value || Buffer.byteLength(value, "utf8") > MAX_SETUP_MCP_HEADER_BYTES) throw new Error("The MCP header is outside the transfer limit.");
        return { name, value, expiresAt };
      });
      recheck();
      return values;
    } };
  }

  #setupHeaderAuthority(server: StoredMcpServer) {
    const { input } = server;
    if (input.transport === "stdio" || !setupCredentialHttpsEndpoint(input.endpoint)
      || input.credentialBindings.length === 0 || input.credentialBindings.length > MAX_SETUP_MCP_HEADERS) return undefined;
    const headers = [];
    for (const binding of input.credentialBindings) {
      const credential = this.#credentials.find(binding.credentialReferenceId);
      if (binding.target !== "header" || binding.name.length > 128 || credential?.configured !== true
        || (credential.kind !== "header_secret" && credential.kind !== "api_key")) return undefined;
      headers.push({ name: binding.name, reference: binding.credentialReferenceId, generation: credential.generation, expiresAt: credential.expiresAt });
    }
    return headers.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase(), "en"));
  }

  /** Register an in-process Tool Provider without persisting it as MCP configuration. */
  setNativeToolAdmission(admit: NativeToolAdmission,
    localCodexApproval?: (sessionId: string, targetId: string, serverId: string, toolName: string) => boolean): void {
    this.#nativeToolAdmission = admit; this.#localCodexApproval = localCodexApproval;
  }
  ownsLocalCodexApproval(sessionId: string, targetId: string, serverId: string, toolName: string): boolean {
    return this.#localCodexApproval?.(sessionId, targetId, serverId, toolName) === true;
  }

  // Keep registrations for ID reservation and native policy declarations.
  // Only admitted providers may issue tools to a task.
  #admitsBridgeProvider(id: string): boolean {
    return this.#bridgeProviderIds === undefined || this.#bridgeProviderIds.has(id);
  }

  hasBridgeToolsForSession(providerId: string, sessionId: string, targetId: string): boolean {
    if (!this.#admitsBridgeProvider(providerId)) return false;
    const provider = this.#bridgeToolProviders.get(providerId);
    if (!provider?.available || provider.includeInSnapshot === false) return false;
    if (provider.includeForSession ? !provider.includeForSession(sessionId, targetId) : provider.includeForTarget?.(targetId) === false) return false;
    return (provider.toolsForSession?.(sessionId, targetId) ?? provider.tools).length > 0;
  }

  registerBridgeToolProvider(provider: BridgeToolProvider): () => void {
    this.#assertInitialized();
    nonBlank(provider.id, "Bridge Tool Provider ID");
    if (this.#servers.has(provider.id) || this.#bridgeToolProviders.has(provider.id)) {
      throw new Error("Bridge Tool Provider ID collides with an existing provider.");
    }
    if (provider.tools.some((tool) => tool.serverId !== provider.id)) {
      throw new Error("Bridge Tool descriptor uses a different provider ID.");
    }
    for (const tool of provider.tools) {
      if (!isPlainObject(tool.inputSchema)) throw new Error("Bridge Tool input schema is invalid.");
      assertBoundedJson(tool.inputSchema, 1024 * 1024, "Bridge Tool input schema");
      if (tool.outputSchema !== undefined) {
        if (!isPlainObject(tool.outputSchema) || tool.outputSchema["type"] !== "object") {
          throw new Error("Bridge Tool output schema is invalid.");
        }
        assertBoundedJson(tool.outputSchema, 1024 * 1024, "Bridge Tool output schema");
      }
      if (tool.audioResultMapping !== undefined) {
        const mapping = parseMcpAudioResultMapping(tool.audioResultMapping);
        if (mcpAudioResultMappingUsesNetwork(mapping) && !tool.requiresPermission) {
          throw new Error("Bridge Tool URL result mapping requires permission.");
        }
      }
    }
    const duplicate = duplicateToolName(provider.tools);
    if (duplicate !== undefined) throw new Error(`Bridge Tool Provider advertised duplicate tool '${duplicate}'.`);
    if (provider.configurablePolicy !== undefined) {
      validateBridgeToolPolicyDeclaration(provider.configurablePolicy);
      const conflicting = [...this.#bridgeToolProviders.values()]
        .map((candidate) => candidate.configurablePolicy)
        .find((candidate) => candidate?.id === provider.configurablePolicy?.id);
      if (conflicting !== undefined && !sameBridgeToolPolicyDeclaration(conflicting, provider.configurablePolicy)) {
        throw new Error("Bridge Tool Providers declared conflicting policy metadata.");
      }
    }
    this.#bridgeToolProviders.set(provider.id, provider);
    return () => {
      if (this.#bridgeToolProviders.get(provider.id) !== provider) return;
      this.#bridgeToolProviders.delete(provider.id);
      for (const [key, grant] of this.#grants) {
        if (grant.serverGenerations.has(provider.id)) this.#grants.delete(key);
      }
    };
  }

  /** Provider-owned ordinary policy catalog; machine lifecycle tools do not declare entries. */
  toolPolicyDeclarations(): readonly BridgeToolPolicyDeclaration[] {
    this.#assertInitialized();
    const declarations = new Map<string, BridgeToolPolicyDeclaration>();
    for (const provider of this.#bridgeToolProviders.values()) {
      const declaration = provider.configurablePolicy;
      if (declaration !== undefined && !declarations.has(declaration.id)) declarations.set(declaration.id, declaration);
    }
    return [...declarations.values()].sort((left, right) =>
      left.displayName.localeCompare(right.displayName, "en") || left.id.localeCompare(right.id, "en"));
  }

  /** Only optional Provider declarations are selectable; essential infrastructure has no entry. */
  toolsetCatalog(): readonly { readonly id: string; readonly name: string; readonly available: boolean; readonly revision: string }[] {
    this.#assertInitialized();
    const entries = new Map<string, { id: string; name: string; available: boolean; providers: Array<{ id: string; generation: number; available: boolean; included: boolean }> }>();
    for (const provider of this.#bridgeToolProviders.values()) {
      if (!this.#admitsBridgeProvider(provider.id)) continue;
      const policy = provider.configurablePolicy; if (!policy) continue;
      const previous = entries.get(policy.id);
      entries.set(policy.id, { id: policy.id, name: previous?.name ?? policy.displayName,
        available: (previous?.available ?? false) || provider.available && provider.includeInSnapshot !== false,
        providers: [...previous?.providers ?? [], { id: provider.id, generation: provider.generation, available: provider.available, included: provider.includeInSnapshot !== false }] });
    }
    return [...entries.values()].map(({ providers, ...entry }) => ({ ...entry,
      revision: createHash("sha256").update(JSON.stringify(providers.sort((a, b) => a.id.localeCompare(b.id, "en")))).digest("hex")
    })).sort((a, b) => a.id.localeCompare(b.id, "en"));
  }

  async upsert(input: McpServerInput, expectedVersion?: bigint, assertCurrent?: () => void,
    commitCatalog?: (persist: () => void) => void): Promise<McpServerDescriptor> {
    this.#assertInitialized();
    if (unsafeStdioArguments(input)) throw new Error(MCP_STDIO_ARGUMENT_CREDENTIAL_ERROR);
    await validateServerInput(input);
    return this.#mutate(async () => {
      assertCurrent?.();
      if (this.#bridgeToolProviders.has(input.id)) throw new Error("MCP server ID is reserved by a service Tool Provider.");
      const existing = this.#servers.get(input.id);
      const previousState = this.#states.get(input.id);
      if (expectedVersion !== undefined && existing !== undefined && BigInt(existing.version) !== expectedVersion) {
        throw new Error("MCP server changed concurrently.");
      }
      if (expectedVersion !== undefined && existing === undefined && expectedVersion !== 0n) throw new Error("MCP server does not exist at the expected version.");
      const generation = ++this.#lastGeneration;
      const next: StoredMcpServer = {
        input: cloneServerInput(input),
        generation,
        version: ((existing === undefined ? 0n : BigInt(existing.version)) + 1n).toString(10),
        updatedAt: this.#now()
      };
      this.#servers.set(input.id, next);
      this.#states.set(input.id, { state: input.enabled ? "starting" : "disabled", generation });
      try {
        if (commitCatalog) {
          let persisted = false;
          commitCatalog(() => { this.#persist(); persisted = true; });
          if (!persisted) throw new Error("The MCP catalog transaction did not apply the change.");
        } else this.#persist();
      } catch (error) {
        if (existing === undefined) this.#servers.delete(input.id);
        else this.#servers.set(input.id, existing);
        if (previousState === undefined) this.#states.delete(input.id);
        else this.#states.set(input.id, previousState);
        this.#lastGeneration -= 1;
        throw error;
      }
      if (input.enabled) {
        try { await this.#start(next, assertCurrent); } catch { /* return durable error state */ }
      }
      if (existing?.input.enabled || input.enabled) this.#onCatalogChange?.();
      await this.#retireUnused(input.id);
      assertCurrent?.();
      return this.#descriptor(next);
    });
  }

  async restart(serverId: string, assertCurrent?: () => void): Promise<McpServerDescriptor> {
    this.#assertInitialized();
    return this.#mutate(async () => {
      assertCurrent?.();
      const current = this.#requireServer(serverId);
      if (!current.input.enabled) throw new Error("Disabled MCP server cannot be restarted.");
      if (unsafeStdioArguments(current.input)) throw new Error(MCP_STDIO_ARGUMENT_CREDENTIAL_ERROR);
      const next: StoredMcpServer = {
        ...current,
        generation: ++this.#lastGeneration,
        version: (BigInt(current.version) + 1n).toString(10),
        updatedAt: this.#now()
      };
      this.#servers.set(serverId, next);
      try {
        this.#persist();
      } catch (error) {
        this.#servers.set(serverId, current);
        this.#lastGeneration -= 1;
        throw error;
      }
      this.#states.set(serverId, { state: "starting", generation: next.generation });
      try { await this.#start(next, assertCurrent); } catch { /* descriptor contains failure */ }
      this.#onCatalogChange?.();
      await this.#retireUnused(serverId);
      return this.#descriptor(next);
    });
  }

  async delete(serverId: string, assertCurrent?: () => void): Promise<boolean> {
    this.#assertInitialized();
    return this.#mutate(async () => {
      assertCurrent?.();
      const existing = this.#servers.get(serverId);
      if (existing === undefined) return false;
      this.#servers.delete(serverId);
      this.#states.delete(serverId);
      this.#lastGeneration += 1;
      try { this.#persist(); } catch (error) {
        this.#lastGeneration -= 1;
        this.#servers.set(serverId, existing);
        this.#states.set(serverId, this.#stateForRuntime(existing));
        throw error;
      }
      // Deletion changes the catalog used by future snapshots. Existing
      // generation grants continue to own their exact server runtime until
      // their Pi runtime releases the grant.
      if (existing.input.enabled) this.#onCatalogChange?.();
      await this.#retireUnused(serverId);
      return true;
    });
  }

  async discoverTools(serverId: string, expectedGeneration?: number): Promise<readonly McpToolDescriptor[]> {
    this.#assertInitialized();
    const server = this.#requireServer(serverId);
    const generation = expectedGeneration ?? server.generation;
    const runtime = this.#requireRuntime(serverId, generation);
    return runtime.tools;
  }

  /** Service-only configuration. Credential headers never enter generated UI contracts. */
  appServerConfig(serverId: string, sessionId?: string): AppServerConfig | undefined {
    const provider = this.#bridgeToolProviders.get(serverId);
    if (provider) {
      if (!this.#admitsBridgeProvider(serverId)) return;
      if (!sessionId || !provider.available || !provider.appConfig) return;
      try {
        const config = provider.appConfig(sessionId);
        if (config.id === serverId) return config;
      } catch { /* A retired or disabled installation has no App authority. */ }
      return;
    }
    const server = this.#servers.get(serverId);
    if (server === undefined || !server.input.enabled) return;
    try {
      if (server.input.transport === "stdio") {
        const app = this.#requireRuntime(serverId, server.generation).connection.appConnection;
        if (!app || app.isClosed || app.config.transport !== "stdio") return;
        app.config.assertCredentialsCurrent?.();
        return app.config;
      }
      const assertCredentialsCurrent = this.#captureMcpCredentialAuthority(server.input);
      const headers: Record<string, string> = {};
      for (const binding of server.input.credentialBindings) {
        if (binding.target !== "header") return;
        headers[binding.name] = this.#credentials.resolve(binding.credentialReferenceId);
      }
      assertCredentialsCurrent?.();
      return { id: serverId, url: server.input.endpoint, transport: server.input.transport === "sse" ? "sse" : "http", headers,
        ...(assertCredentialsCurrent === undefined ? {} : { assertCredentialsCurrent }) };
    } catch {
      return undefined;
    }
  }

  #captureMcpCredentialAuthority(input: McpServerInput): (() => void) | undefined {
    const generations = new Map<string, string>();
    for (const binding of input.credentialBindings) {
      const current = this.#credentials.find(binding.credentialReferenceId);
      if (current?.configured !== true) throw new Error("An MCP credential is unavailable.");
      generations.set(binding.credentialReferenceId, current.generation);
    }
    if (generations.size === 0) return undefined;
    return () => {
      for (const [reference, generation] of generations) {
        const current = this.#credentials.find(reference);
        if (current?.configured !== true || current.generation !== generation) throw new Error("The original MCP credential retired.");
      }
    };
  }

  /** The native peer negotiates its own callbacks. A model channel borrows only
   * its original snapshot's configuration, never the current ambient server. */
  createAppModelChannel(snapshot: PiMcpBridgeSnapshot, serverId: string,
    peer: NonNullable<ConstructorParameters<typeof AppConnection>[1]>, assertPeer: () => void): McpModelChannel | undefined {
    this.#assertInitialized(); snapshot.assertCurrent(); assertPeer();
    const grant = this.#snapshotGrants.get(snapshot), generation = grant?.serverGenerations.get(serverId);
    if (!grant || generation === undefined) throw new Error("MCP model channel has no original authority.");
    const runtime = this.#requireRuntime(serverId, generation), config = runtime.connection.appConnection?.config;
    if (!config || config.transport === "stdio" || config.transport === "plugin") return;
    if (this.#modelChannels.size >= 256) throw new Error("MCP model connection limit reached.");
    let released = false;
    const connection = new AppConnection({ ...config, ...(config.headers ? { headers: { ...config.headers } } : {}) }, peer);
    const channel: ModelChannel = { connection, grant, runtime,
      reportInitialize: issue => {
        channel.assertCurrent();
        config.assertCredentialsCurrent?.();
        const state = this.#states.get(serverId);
        if (state?.generation !== generation || this.#servers.get(serverId)?.generation !== generation) return;
        const { initializeIssue: previous, ...rest } = state;
        if (previous?.category === issue?.category && previous?.httpStatus === issue?.httpStatus) return;
        this.#states.set(serverId, issue ? { ...rest, initializeIssue: issue } : rest);
      },
      assertCurrent: () => {
        assertPeer(); snapshot.assertCurrent();
        if (released || this.#runtime(serverId, generation) !== runtime || this.#modelConnections.get(connection) !== channel) throw new Error("MCP model channel retired.");
      },
      release: async () => {
        if (released) return; released = true; this.#modelConnections.delete(connection); this.#modelChannels.delete(channel);
        if (this.#onAppConnectionRelease) await this.#onAppConnectionRelease(connection); else await connection.close();
      }
    };
    this.#onAppConnectionOpen?.(connection);
    this.#modelChannels.add(channel); this.#modelConnections.set(connection, channel); channel.assertCurrent(); return channel;
  }
  redactModelValue<T>(value: T): T {
    const json = JSON.stringify(value);
    if (json === undefined || Buffer.byteLength(json, "utf8") > this.#resultCapacityBytes) throw new McpResultResourceExhaustedError();
    return JSON.parse(this.#redactText(json)) as T;
  }

  resolveProjectExtension(query: ProjectExtensionQuery, sessionId: string, targetId: string) {
    return bindProjectExtension(query, () => [...this.#bridgeToolProviders.values()].filter(provider =>
      provider.projectExtension?.service === query.service && this.hasBridgeToolsForSession(provider.id, sessionId, targetId)));
  }

  /** One parsed, owner-bound read. No bridge token, external MCP discovery,
   * downloadable result, file authority or native credential lease is issued. */
  async readForProject(input: ProjectReadInvocation): Promise<{ deliver: () => string }> {
    this.#assertInitialized();
    const { sessionId, targetId, generation, attemptId, signal, call } = input;
    const { serverId, toolName } = call;
    const args = structuredClone(call.args);
    const provider = this.#bridgeToolProviders.get(serverId);
    if (!provider || !this.#admitsBridgeProvider(serverId) || provider.canonicalPartnerOnly || provider.includeInSnapshot === false) {
      throw new Error("The requested project tool is unavailable.");
    }
    const providerGeneration = provider.generation;
    const catalog = call.extension?.catalog;
    const checkProjectPlugin = call.extension && provider.captureProjectRead?.(targetId);
    const tool = (provider.toolsForSession?.(sessionId, targetId) ?? provider.tools).find(t => t.name === toolName);
    if (provider.projectExtension?.service !== call.extension?.query.service
      || !catalog && (!tool || tool.modelVisible === false || requiresNativeRootCall(tool, args) || tool.audioResultMapping)) {
      throw new Error("This project tool requires a different runtime.");
    }
    let admission: NativeBridgeToolAdmission | undefined;
    const assertCurrent = () => {
      signal.throwIfAborted();
      input.assertCurrent();
      checkProjectPlugin?.();
      this.#assertInitialized();
      const session = this.#store.getSession(sessionId).descriptor;
      const references = this.#targetReferences?.(targetId, sessionId);
      const policy = provider.configurablePolicy;
      if (!session.worktree?.checkoutPending || session.targetId !== targetId || session.binding.generation !== generation
        || provider instanceof MakerMemoryBridgeProvider && !provider.enabledForBackend(session.backendId)
        || this.#bridgeToolProviders.get(serverId) !== provider || provider.generation !== providerGeneration
        || !this.hasBridgeToolsForSession(serverId, sessionId, targetId)
        || this.#isGroupSession?.(sessionId) || references?.workerReferenceScope !== undefined
        || policy && (!input.includeToolPolicy(policy.id) || references?.toolsetIds?.has(policy.id) === false)) {
        throw new Error("The original project read provider changed.");
      }
      admission?.assertCurrent();
    };
    assertCurrent();
    admission = await input.authorize({
      required: !!call.extension || tool?.requiresPermission === true,
      confirm: guard => input.confirm(() => { assertCurrent(); guard(); })
    });
    assertCurrent();
    if (admission.inputQueueItem?.attemptId !== attemptId) throw new Error("The project input changed.");
    if (catalog) return { deliver: () => { assertCurrent(); return this.#redactText(JSON.stringify(catalog)); } };
    const requestBodyHash = operationBodyHash({ sessionId, targetId, generation, serverId, toolName, args });
    const requestIdentity = bridgeRequestIdentity(Buffer.from(operationBodyHash([sessionId, generation, attemptId])), input.callId);
    let confirmRead: ((output: unknown) => void) | undefined;
    const { result, hostImages, hostArtifacts } = await this.#callBridgeToolProvider(provider, providerGeneration, toolName,
      args, signal, { sessionId, targetId, generation, providerGeneration, requestIdentity, requestBodyHash,
        effectIdentity: bridgeEffectIdentity(requestIdentity, requestBodyHash), inputQueueItem: admission.inputQueueItem,
        localProductScope: true, projectRead: true, assertCurrent,
        ...(call.extension && { projectExtension: call.extension.query }),
        ...(admission.personalMemory && { personalMemory: true }),
        ...(admission.repositoryMemory && { repositoryMemory: true }),
        ...(admission.privateMemoryReader && { memoryReadReceipt: {
          reader: admission.privateMemoryReader, onInline: accept => { confirmRead = accept; }
        } })
      }, () => false);
    assertCurrent();
    if (hostImages.length || hostArtifacts.length || result.isError || result.content.length === 0) {
      throw new Error("No inline project read was available.");
    }
    const text = result.content.map(part => {
      if (!isPlainObject(part) || part["type"] !== "text" || typeof part["text"] !== "string") {
        throw new Error("A project query may only return text.");
      }
      return part["text"];
    }).join("\n");
    if (Buffer.byteLength(text) > 128 * 1024) throw new McpResultResourceExhaustedError();
    return { deliver: () => {
      assertCurrent();
      if (result.structuredContent !== undefined) confirmRead?.(result.structuredContent);
      return text;
    } };
  }

  async callTool(input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly expectedGeneration?: number;
    readonly signal?: AbortSignal;
  }): Promise<McpCallResult> {
    this.#assertInitialized();
    // A deleted or replaced catalog entry must not invalidate an immutable
    // bridge snapshot that is still referenced by a live Pi runtime.
    const generation = input.expectedGeneration ?? this.#requireServer(input.serverId).generation;
    await this.#recoverIfExpired(input.serverId, generation, input.signal);
    const runtime = this.#requireRuntime(input.serverId, generation);
    if (!runtime.tools.some((tool) => tool.name === input.toolName)) throw new Error("MCP tool is not part of the fenced discovery snapshot.");
    const result = await this.#callRuntimeTool(runtime, input.toolName, input.arguments ?? {}, input.signal);
    return this.#normalizeResult(result, "MCP tool result").value;
  }

  createPiBridgeSnapshot(input: {
    readonly endpoint: string;
    readonly sessionId?: string;
    readonly targetId?: string;
    readonly expectedPiGeneration?: number;
    /** Only the local Pi adapter needs to restore re-enabled declarations. */
    readonly localPiActivation?: boolean;
    readonly ttlMs?: number;
    /** Omit tools that need a native root identity when the protocol cannot attest one. */
    readonly excludeNativeRoot?: boolean;
    /** New Claude Queries have their own App client and schema validation. */
    readonly useLatestAppTools?: boolean;
    /** Ordinary local runtime may publish complete external results to this exact Session. */
    readonly publishCompleteOutput?: boolean;
    readonly nativeAuthLease?: {
      readonly endpoint: string;
      readonly catalogGeneration: number;
      readonly providerIds: readonly string[];
      readonly authenticatedProviderIds: readonly string[];
    };
    /** Session-frozen ordinary policy resolver. Product defaults apply when omitted. */
    readonly includeToolPolicy?: (policyId: string) => boolean;
    /** Launch-only filter for internal Bridge Tool Providers. Existing grants retain their catalog. */
    readonly includeBridgeProvider?: (providerId: string) => boolean;
  }): PiMcpBridgeSnapshot {
    this.#assertInitialized();
    validateMcpEndpoint(input.endpoint);
    if (input.expectedPiGeneration !== undefined && (!Number.isSafeInteger(input.expectedPiGeneration) || input.expectedPiGeneration < 0)) {
      throw new Error("Pi runtime generation fence is invalid.");
    }
    if (input.sessionId !== undefined && input.targetId === undefined) {
      throw new Error("Pi MCP bridge Session scope requires a Target.");
    }
    if (input.sessionId !== undefined && !boundedBridgeIdentity(input.sessionId)) {
      throw new Error("Pi MCP bridge Session scope is invalid.");
    }
    if (input.targetId !== undefined && !boundedBridgeIdentity(input.targetId)) {
      throw new Error("Pi MCP bridge Target scope is invalid.");
    }
    this.#purgeGrants();
    let nativeAuth: BridgeGrant["nativeAuth"];
    let nativeAuthReservationToken: string | undefined;
    if (input.nativeAuthLease !== undefined) {
      if (this.#nativeAuth === undefined) throw new Error("Native auth lease source is unavailable.");
      validateMcpEndpoint(input.nativeAuthLease.endpoint);
      if (!Number.isSafeInteger(input.nativeAuthLease.catalogGeneration) || input.nativeAuthLease.catalogGeneration < 0) {
        throw new Error("Native auth lease catalog generation is invalid.");
      }
      const providerIds = normalizedProviderIds(input.nativeAuthLease.providerIds, "Native auth lease Provider allowlist");
      const authenticatedProviderIds = normalizedProviderIds(
        input.nativeAuthLease.authenticatedProviderIds,
        "Native auth lease authenticated Provider allowlist"
      );
      if ([...authenticatedProviderIds].some((providerId) => !providerIds.has(providerId))) {
        throw new Error("Native auth lease authenticated Provider allowlist escaped its Provider snapshot.");
      }
      nativeAuthReservationToken = randomBytes(32).toString("base64url");
      nativeAuth = {
        catalogGeneration: input.nativeAuthLease.catalogGeneration,
        providerIds,
        authenticatedProviderIds: new Set([...authenticatedProviderIds].filter((providerId) =>
          !this.#nativeAuthProviderRoute(providerId).fenced)),
        launchAuthorityDigest: digestToken(nativeAuthReservationToken),
        leases: new Map()
      };
    }
    const serverGenerations = new Map<string, number>();
    const appToolCatalogs = new Map<string, AppToolCatalog>();
    const references = input.targetId === undefined ? undefined : this.#targetReferences?.(input.targetId, input.sessionId);
    const localPi = input.localPiActivation && input.sessionId !== undefined && input.targetId !== undefined
      && input.expectedPiGeneration !== undefined && references === undefined && !this.#isGroupSession?.(input.sessionId)
      ? { sessionId: input.sessionId, targetId: input.targetId, generation: input.expectedPiGeneration } : undefined;
    const previous = localPi && this.#localPiCatalogs.get(localPi.sessionId);
    const previousNames = previous && previous.targetId === localPi?.targetId && previous.generation + 1 === localPi.generation
      ? previous.names : undefined;
    const tools: PiMcpToolDescriptor[] = [];
    const audioResultMappings = new Map<string, McpAudioResultMapping>();
    for (const server of this.#servers.values()) {
      if (!server.input.enabled) continue;
      if (references?.mcpIds !== undefined && !references.mcpIds.has(server.input.id)) continue;
      const runtime = this.#runtime(server.input.id, server.generation);
      if (runtime === undefined || runtime.state !== "connected") continue;
      serverGenerations.set(server.input.id, server.generation);
      const appCatalog = input.useLatestAppTools ? runtime.latestAppTools : undefined;
      if (appCatalog !== undefined) appToolCatalogs.set(server.input.id, appCatalog);
      for (const tool of appCatalog?.tools ?? runtime.tools) {
        if (tool.modelVisible === false) continue;
        tools.push({
          serverId: tool.serverId,
          name: tool.name,
          policySubject: "mcp",
          ...(previousNames && !previousNames.has(JSON.stringify([tool.serverId, tool.name])) ? { activateOnGrant: true as const } : {}),
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
          requiresPermission: tool.requiresPermission,
          ...(tool.requiresNativeRoot ? { requiresNativeRoot: true as const } : {}),
          ...(tool.nativeRootActions ? { nativeRootActions: [...tool.nativeRootActions] } : {}),
          ...(tool.nativeRootRemoteSessionActions ? { nativeRootRemoteSessionActions: [...tool.nativeRootRemoteSessionActions] } : {}),
          ...(tool.alwaysLoad ? { alwaysLoad: true as const } : {})
        });
        if (tool.audioResultMapping !== undefined) {
          // The catalog descriptor is observable through list/get. Re-parse it
          // into a detached value so later consumer mutation cannot retarget an
          // already-issued grant without changing its authority digest.
          audioResultMappings.set(
            audioResultMappingKey(tool.serverId, tool.name),
            parseMcpAudioResultMapping(tool.audioResultMapping)
          );
        }
      }
    }
    for (const provider of this.#bridgeToolProviders.values()) {
      if (!this.#admitsBridgeProvider(provider.id)) continue;
      if (!provider.available || provider.includeInSnapshot === false) continue;
      if (input.includeBridgeProvider?.(provider.id) === false) continue;
      if (provider.canonicalPartnerOnly === true && input.sessionId !== undefined && this.#isGroupSession?.(input.sessionId) === true) continue;
      if (provider.configurablePolicy !== undefined) {
        const { id, productDefaultEnabled } = provider.configurablePolicy;
        const sessionEnabled = () => input.includeToolPolicy?.(id) ?? productDefaultEnabled;
        const enabled = references?.toolsetIds === undefined ? sessionEnabled()
          : references.toolsetIds.has(id) && (references.workerReferenceScope === undefined || sessionEnabled());
        if (!enabled) continue;
      }
      if (provider.includeForSession !== undefined && input.sessionId !== undefined && input.targetId !== undefined) {
        if (!provider.includeForSession(input.sessionId, input.targetId)) continue;
      } else if (provider.includeForTarget !== undefined
        && (input.targetId === undefined || !provider.includeForTarget(input.targetId))) continue;
      if (!Number.isSafeInteger(provider.generation) || provider.generation < 1) {
        throw new Error("Bridge Tool Provider generation is invalid.");
      }
      serverGenerations.set(provider.id, provider.generation);
      const sessionTools = input.sessionId === undefined || input.targetId === undefined ? undefined : provider.toolsForSession?.(input.sessionId, input.targetId);
      for (const tool of sessionTools ?? provider.tools) {
        if (input.excludeNativeRoot && tool.requiresNativeRoot) continue;
        tools.push({
          serverId: tool.serverId,
          name: tool.name,
          ...(tool.runtimeName === undefined ? {} : { runtimeName: tool.runtimeName }),
          policySubject: provider.policySubject ?? "mcp",
          ...(provider.activateOnGrant && previousNames && !previousNames.has(JSON.stringify([tool.serverId, tool.name]))
            ? { activateOnGrant: true as const } : {}),
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
          requiresPermission: tool.requiresPermission,
          ...(tool.requiresNativeRoot ? { requiresNativeRoot: true as const } : {}),
          ...(tool.nativeRootActions ? { nativeRootActions: [...tool.nativeRootActions] } : {}),
          ...(tool.nativeRootRemoteSessionActions ? { nativeRootRemoteSessionActions: [...tool.nativeRootRemoteSessionActions] } : {}),
          ...(tool.alwaysLoad ? { alwaysLoad: true as const } : {})
        });
        if (tool.audioResultMapping !== undefined) {
          audioResultMappings.set(
            audioResultMappingKey(tool.serverId, tool.name),
            parseMcpAudioResultMapping(tool.audioResultMapping)
          );
        }
      }
    }
    tools.sort((left, right) => left.serverId.localeCompare(right.serverId, "en") || left.name.localeCompare(right.name, "en"));
    const token = randomBytes(32).toString("base64url");
    const digest = digestToken(token);
    const ttl = input.ttlMs ?? this.#bridgeGrantTtlMs;
    if (!Number.isSafeInteger(ttl) || ttl < 1_000 || ttl > this.#bridgeGrantTtlMs) throw new Error("MCP bridge snapshot lifetime is invalid.");
    const expiresAt = this.#now() + ttl;
    const key = digest.toString("hex");
    const productScope = input.sessionId === undefined || input.targetId === undefined
      ? undefined
      : { sessionId: input.sessionId, targetId: input.targetId };
    const workerReferenceScope = references?.workerReferenceScope;
    const authorityDigest = bridgeGrantAuthorityDigest({
      expectedPiGeneration: input.expectedPiGeneration,
      productScope,
      workerReferenceScope,
      serverGenerations,
      tools,
      appToolCatalogs,
      audioResultMappings,
      nativeAuth
    });
    const grant: BridgeGrant = {
      digest,
      authorityDigest,
      serverGenerations,
      tools,
      appToolCatalogs,
      audioResultMappings,
      publishCompleteOutput: productScope !== undefined && input.publishCompleteOutput === true,
      ...(input.expectedPiGeneration === undefined ? {} : { expectedPiGeneration: input.expectedPiGeneration }),
      ...(productScope === undefined ? {} : { productScope }),
      ...(workerReferenceScope === undefined ? {} : { workerReferenceScope }),
      ...(nativeAuth === undefined ? {} : { nativeAuth }),
      expiresAt
    };
    this.#grants.set(key, grant);
    const snapshot: PiMcpBridgeSnapshot = {
      modelServerIds: Object.freeze([...serverGenerations].filter(([serverId, generation]) => {
        const app = this.#runtime(serverId, generation)?.connection.appConnection;
        return app !== undefined && app.config.transport !== "stdio";
      }).map(([serverId]) => serverId).sort()),
      mcpBridge: {
        endpoint: input.endpoint,
        token,
        tools,
        captureRootCall: capture => this.#captureNativeRootProof(grant, capture),
        ...(nativeAuthReservationToken === undefined ? {} : { nativeAuthReservationToken }),
        ...(input.nativeAuthLease === undefined ? {} : {
          nativeAuthLease: {
            endpoint: input.nativeAuthLease.endpoint,
            catalogGeneration: input.nativeAuthLease.catalogGeneration,
            providerIds: [...input.nativeAuthLease.providerIds],
            authenticatedProviderIds: [...input.nativeAuthLease.authenticatedProviderIds]
          }
        })
      },
      get expiresAt() { return grant.expiresAt; },
      assertCurrent: () => {
        this.#purgeGrants();
        if (this.#grants.get(key) !== grant) throw new Error("MCP bridge grant is revoked or expired.");
        this.#assertWorkerReferences(grant);
      },
      renew: (renewalTtlMs?: number) => {
        this.#purgeGrants();
        const current = this.#grants.get(key);
        if (current !== grant) throw new Error("MCP bridge grant is revoked or expired.");
        const renewalTtl = renewalTtlMs ?? this.#bridgeGrantTtlMs;
        if (!Number.isSafeInteger(renewalTtl) || renewalTtl < 1_000 || renewalTtl > this.#bridgeGrantTtlMs) {
          throw new Error("MCP bridge renewal lifetime is invalid.");
        }
        current.expiresAt = this.#now() + renewalTtl;
        const catalog = localPi && this.#localPiCatalogs.get(localPi.sessionId);
        if (catalog && catalog.generation === localPi?.generation && catalog.targetId === localPi.targetId) catalog.expiresAt = current.expiresAt;
        return current.expiresAt;
      },
      revoke: () => {
        this.#grants.delete(key);
        this.#retireModelChannels();
        void this.#retireAllUnused();
      }
    };
    if (localPi && (!previous || previous.generation < localPi.generation)) {
      this.#localPiCatalogs.set(localPi.sessionId, { generation: localPi.generation, targetId: localPi.targetId,
        names: new Set(tools.map(tool => JSON.stringify([tool.serverId, tool.name]))), expiresAt });
    }
    this.#snapshotGrants.set(snapshot, grant);
    return snapshot;
  }

  /** Compare effective grants without exposing the bearer or the private transport endpoint. */
  bridgeFingerprint(snapshot: PiMcpBridgeSnapshot): string {
    snapshot.assertCurrent();
    const grant = this.#snapshotGrants.get(snapshot);
    if (!grant) throw new Error("The MCP snapshot does not belong to this router.");
    return grant.authorityDigest.toString("hex");
  }

  /** Adapter-facing authenticated bridge executor; suitable for a loopback POST handler. */
  /** In-process registration only. The native bridge receives this opaque
   * proof, never the Host's Run/Attempt source object. */
  registerPartnerLearningToolAuthority(authority: PartnerLearningToolAuthority): string {
    authority.assertCurrent();
    for (const [proof, saved] of this.#partnerLearningAuthorities) {
      if (saved.claimed === true || saved.expiresAt <= this.#now()) this.#partnerLearningAuthorities.delete(proof);
    }
    if (this.#partnerLearningAuthorities.size >= 4_096) throw new Error("Too many pending original-turn tool authorities.");
    const proof = randomBytes(32).toString("base64url");
    this.#partnerLearningAuthorities.set(proof, { authority, expiresAt: this.#now() + 30 * 60_000 });
    return proof;
  }

  /** Private model transport uses the same exact runtime capability, without obtaining an MCP tool grant. */
  captureBridgeProductScope(input: { readonly authorization: string | undefined; readonly generation: number;
    readonly sessionId: string; readonly targetId: string }): { readonly assertCurrent: () => void } {
    this.#assertInitialized(); const token = bearerToken(input.authorization), grant = this.#findGrant(token);
    const assertCurrent = () => {
      const session = this.#store.getSession(input.sessionId).descriptor;
      if (this.#findGrant(token) !== grant || !grant.productScope || grant.productScope.sessionId !== input.sessionId
        || grant.productScope.targetId !== input.targetId || grant.expectedPiGeneration !== input.generation
        || session.binding.generation !== input.generation || session.targetId !== input.targetId || session.archived || session.deletedAt !== undefined
        || this.#store.findPendingSessionLifecycleCleanup(session.id)) throw new Error("The native runtime capability is no longer current.");
    }; assertCurrent(); return { assertCurrent };
  }

  async executeBridgeCall(input: {
    readonly authorization: string | undefined;
    readonly requestId: string;
    readonly generation: number;
    readonly sessionId: string;
    readonly targetId: string;
    readonly serverId: string;
    readonly toolName: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
    readonly partnerLearningAuthority?: PartnerLearningToolAuthority;
    readonly partnerLearningProof?: string;
    readonly nativeRootProof?: string;
    /** In-process only. This is never accepted from a native HTTP request. */
    readonly appCall?: AppModelInvocation;
    readonly assertCallerCurrent?: () => void;
    /** In-process calls relayed by an isolated executor use only the original workspace. */
    readonly hostedExecutor?: true;
  }): Promise<McpBridgeCallResult> {
    this.#assertInitialized();
    input = { ...input, arguments: structuredClone(input.arguments ?? {}) };
    const token = bearerToken(input.authorization);
    const grant = this.#findGrant(token);
    if (!boundedBridgeRequestId(input.requestId)) throw new Error("Pi MCP bridge request identity is invalid.");
    if (grant.expectedPiGeneration !== undefined && grant.expectedPiGeneration !== input.generation) throw new Error("Pi MCP bridge generation is stale.");
    if (!Number.isSafeInteger(input.generation) || input.generation < 0) throw new Error("Pi MCP bridge generation is invalid.");
    if (grant.productScope !== undefined && (
      grant.productScope.sessionId !== input.sessionId || grant.productScope.targetId !== input.targetId
    )) throw new Error("Pi MCP bridge grant belongs to another product scope.");
    const session = this.#store.getSession(input.sessionId).descriptor;
    if (
      session.targetId !== input.targetId ||
      session.binding.generation !== input.generation ||
      session.archived ||
      session.deletedAt !== undefined ||
      this.#store.findPendingSessionLifecycleCleanup(input.sessionId) !== undefined
    ) {
      throw new Error("Pi MCP bridge product scope is stale or mismatched.");
    }
    const serverGeneration = grant.serverGenerations.get(input.serverId);
    if (serverGeneration === undefined) throw new Error("MCP server is not present in this Pi runtime snapshot.");
    if (!grant.tools.some((tool) => tool.serverId === input.serverId && tool.name === input.toolName)) {
      throw new Error("MCP tool is not present in this Pi runtime snapshot.");
    }
    if (grant.appToolCatalogs.has(input.serverId) && input.appCall === undefined) {
      throw new Error("An updated MCP tool catalog requires its original model channel.");
    }
    let assertNativeRoot: (() => void) | undefined;
    let nativeRootQueueInput: PiNativeRootQueueInput | undefined;
    const rootRequired = grant.tools.some(tool => tool.serverId === input.serverId && tool.name === input.toolName && requiresNativeRootCall(tool, input.arguments));
    if (rootRequired) {
      const proof = typeof input.nativeRootProof === "string" ? this.#nativeRootProofs.get(input.nativeRootProof) : undefined;
      if (!proof || proof.grant !== grant || proof.expiresAt <= this.#now() || proof.requestId !== input.requestId || proof.serverId !== input.serverId
        || proof.toolName !== input.toolName || proof.argumentsHash !== operationBodyHash(input.arguments ?? {})) throw new Error("This tool requires its original native root call.");
      this.#nativeRootProofs.delete(input.nativeRootProof!);
      assertNativeRoot = () => { if (this.#grants.get(grant.digest.toString("hex")) !== grant || grant.expiresAt <= this.#now()) throw new Error("Native root tool authority retired."); proof.assertCurrent(); };
      assertNativeRoot();
      nativeRootQueueInput = proof.queueInput;
    } else if (input.nativeRootProof !== undefined) throw new Error("Native root proof does not belong to this tool.");
    const audioResultMapping = grant.audioResultMappings.get(
      audioResultMappingKey(input.serverId, input.toolName)
    );
    const modelChannel = input.appCall === undefined ? undefined : this.#modelConnections.get(input.appCall.connection);
    if (input.appCall && (!modelChannel || modelChannel.grant !== grant || modelChannel.runtime.serverId !== input.serverId
      || input.appCall.params.name !== input.toolName || operationBodyHash(input.appCall.params.arguments ?? {}) !== operationBodyHash(input.arguments ?? {}))) throw new Error("MCP model call escaped its original channel.");
    modelChannel?.assertCurrent();
    input.assertCallerCurrent?.();
    const bridgeProvider = this.#bridgeToolProviders.get(input.serverId);
    const ownerOnly = bridgeProvider?.canonicalPartnerOnly === true || bridgeProvider?.ownerOnlyInSharedTask === true;
    if (input.serverId === CONTACT_TOOL_PROVIDER_ID && contactsToolEffect(input.toolName, input.arguments) !== "read"
      && this.#nativeToolAdmission === undefined) throw new Error("The Contacts approval owner is unavailable.");
    const admission = await this.#nativeToolAdmission?.(input.sessionId, input.serverId, input.toolName, input.arguments ?? {}, input.signal ?? new AbortController().signal, ownerOnly);
    if (admission?.workerMemoryHome && (input.hostedExecutor || !grant.productScope)) throw new Error("Partner memory requires a local Worker grant.");
    const assertDelegated = () => {
      this.#assertWorkerReferences(grant);
      input.assertCallerCurrent?.(); admission?.assertCurrent();
      if ((ownerOnly || input.serverId === MAKER_MEMORY_PROVIDER_ID) && !admission && this.#store.hasAdmittedTaskGuestInput(input.sessionId))
        throw new Error("This tool requires the task owner.");
    };
    assertDelegated?.();
    const privateMemoryResult = bridgeProvider instanceof MakerMemoryBridgeProvider && input.serverId === MAKER_MEMORY_PROVIDER_ID
      && MAKER_MEMORY_TOOLS.some(tool => tool.serverId === input.serverId && tool.name === input.toolName);
    let appCapture: McpAppCapture | undefined;
    let modelTask: CreateTaskResult | undefined;
    try {
      if (bridgeProvider?.policySubject === "browser" && grant.productScope === undefined) {
        throw new Error("Browser bridge grant is missing its product scope.");
      }
      const computerResult = bridgeProvider instanceof ComputerToolBridgeProvider && input.toolName === "call_tool";
      const requestBodyHash = operationBodyHash({
        arguments: input.arguments ?? {},
        generation: input.generation,
        serverId: input.serverId,
        sessionId: input.sessionId,
        targetId: input.targetId,
        toolName: input.toolName,
        ...(input.appCall ? { mcpParams: input.appCall.params } : {})
      });
      const requestIdentity = bridgeRequestIdentity(grant.authorityDigest, input.requestId);
      const effectIdentity = bridgeEffectIdentity(requestIdentity, requestBodyHash);
      const learningProof = input.partnerLearningAuthority?.proof ?? input.partnerLearningProof;
      let partnerLearningSave: PartnerLearningSaveCapture | undefined;
      if (learningProof !== undefined) {
        const captured = this.#partnerLearningAuthorities.get(learningProof);
        if (captured === undefined || captured.expiresAt <= this.#now()) throw new Error("The original native tool authority is retired.");
        const authority = captured.authority;
        if (authority.source.sessionId !== input.sessionId || authority.source.targetId !== input.targetId
          || authority.source.bindingGeneration !== input.generation || authority.requestId !== input.requestId
          || authority.serverId !== input.serverId || authority.toolName !== input.toolName
          || input.partnerLearningAuthority !== undefined && input.partnerLearningAuthority.source !== authority.source
          || captured.bodyHash !== undefined && captured.bodyHash !== requestBodyHash) {
          throw new Error("The original native tool authority does not own this request.");
        }
        if (captured.claimed === true) throw new Error("The original native tool request has already been claimed.");
        authority.assertCurrent();
        captured.bodyHash ??= requestBodyHash;
        captured.claimed = true;
        partnerLearningSave = this.#capturePartnerLearningSave?.(authority.source);
      }
      let result: McpCallResult;
      let hostImages: readonly BridgeToolImageOutput[] = [];
      let hostArtifacts: readonly BridgeToolArtifactOutput[] = [];
      let completeOutputOwner: McpCompleteOutputOwner | undefined;
      let adoptDispatchedImages: (() => void) | undefined;
      let confirmMemoryRead: ((output: unknown) => void) | undefined;
      if (bridgeProvider === undefined) {
        const targetRevision = this.#store.getTarget(session.targetId).revision;
        if (!input.appCall) await this.#recoverIfExpired(input.serverId, serverGeneration, input.signal);
        const runtime = this.#requireRuntime(input.serverId, serverGeneration);
        const context = { sessionId: session.id, targetId: session.targetId, generation: input.generation, requestIdentity, requestBodyHash };
        const guard = (): SessionDescriptor => {
          assertDelegated?.();
          assertNativeRoot?.();
          modelChannel?.assertCurrent();
          input.signal?.throwIfAborted();
          const current = this.#store.getSession(context.sessionId).descriptor;
          if (this.#findGrant(token) !== grant || this.#requireRuntime(input.serverId, serverGeneration) !== runtime
            || current.targetId !== context.targetId || current.binding.generation !== context.generation
            || current.archived || current.deletedAt !== undefined
            || this.#store.findPendingSessionLifecycleCleanup(current.id) !== undefined
            || this.#store.getTarget(context.targetId).revision !== targetRevision) throw new Error("MCP audio publication owner is no longer active.");
          return current;
        };
        guard();
        const replay = input.appCall?.params.task ? undefined : this.#audioArtifacts?.replay(context);
        if (replay !== undefined) result = replay;
        else {
          const tools = grant.appToolCatalogs.get(input.serverId)?.tools ?? runtime.tools;
          const tool = tools.find(candidate => candidate.name === input.toolName);
          if (grant.publishCompleteOutput && input.appCall?.params.task === undefined && tool?.appResourceUri === undefined
            && audioResultMapping === undefined && this.#canPublishCompleteOutput(session)) {
            completeOutputOwner = { session, assertCurrent: () => {
              const current = guard();
              if (current.binding.opaqueRef !== session.binding.opaqueRef || current.binding.nativeSessionId !== session.binding.nativeSessionId
                || !this.#canPublishCompleteOutput(current)) throw new Error("MCP complete-output owner is no longer active.");
            } };
          }
          if (!input.appCall?.params.task && tool?.appResourceUri !== undefined && tool.inputSchema["type"] === "object"
            && this.#servers.get(input.serverId)?.generation === serverGeneration) {
            try {
              appCapture = await this.#onAppToolCall?.({ sessionId: input.sessionId, serverId: input.serverId,
                resourceUri: tool.appResourceUri,
                tool: { name: tool.name, ...(tool.appTitle === undefined ? {} : { title: tool.appTitle }),
                  inputSchema: { ...tool.inputSchema, type: "object" } },
                arguments: input.arguments ?? {}, assertCurrent: guard,
                ...((input.appCall?.connection ?? runtime.connection.appConnection) === undefined ? {} : { connection: input.appCall?.connection ?? runtime.connection.appConnection }) });
            } catch { /* Card storage must not change the upstream tool's actual outcome. */ }
          }
          let raw: McpCallResult;
          if (input.appCall) {
            const client = await input.appCall.connection.getClient(input.signal); guard();
            const request = { method: "tools/call" as const, params: input.appCall.params }, requestOptions = { signal: input.signal, onprogress: input.appCall.onprogress };
            if (input.appCall.params.task) {
              const response = await client.request(request, CreateTaskResultSchema, requestOptions); guard();
              const task = { ...response }; delete task._meta; modelTask = this.redactModelValue(task);
              raw = { content: [], isError: false };
            } else {
              const response = await client.request(request, CallToolResultSchema, requestOptions); guard();
              raw = { ...response, isError: response.isError ?? false };
            }
          } else { guard(); raw = await this.#callRuntimeTool(runtime, input.toolName, input.arguments ?? {}, input.signal); }
          guard();
          if (appCapture !== undefined) {
            await appCapture.complete({ ...raw, content: [...raw.content] }).catch(() => undefined);
            appCapture = undefined;
          }
          if (Buffer.byteLength(JSON.stringify(raw), "utf8") > this.#resultCapacityBytes) throw new McpResultResourceExhaustedError();
          if (this.#audioArtifacts === undefined || modelTask) result = raw;
          else {
            const mapped = audioResultMapping === undefined || this.#audioResultMapper === undefined
              ? { result: raw }
              : await this.#audioResultMapper.adapt(raw, audioResultMapping, {
                guard,
                ...(input.signal === undefined ? {} : { signal: input.signal })
              });
            result = await this.#audioArtifacts.publish(
              mapped.result, context, guard, (value) => this.#redactText(value), (value) => this.#normalizeResult(value, "MCP audio result").value,
              { read: async (uri, signal) => input.appCall ? (await input.appCall.connection.getClient(signal)).readResource({ uri }, { signal }) : runtime.connection.readResource(uri, signal), ...(input.signal === undefined ? {} : { signal: input.signal }) },
              mapped.prepared
            );
          }
          guard();
        }
      } else {
        const originalTarget = this.#store.getTarget(session.targetId);
        let targetRevision = originalTarget.revision;
        let assertDispatchedImageCredential: (() => void) | undefined;
        const context = {
          sessionId: input.sessionId,
          targetId: input.targetId,
          generation: input.generation,
          requestIdentity,
          requestBodyHash
        };
        const guard = (): void => {
          assertDelegated?.();
          assertNativeRoot?.();
          input.signal?.throwIfAborted();
          const current = this.#store.getSession(context.sessionId).descriptor;
          if (this.#findGrant(token) !== grant
            || this.#bridgeToolProviders.get(input.serverId) !== bridgeProvider
            || assertDispatchedImageCredential === undefined && (!bridgeProvider.available || bridgeProvider.generation !== serverGeneration)
            || current.targetId !== context.targetId || current.binding.generation !== context.generation
            || current.archived || current.deletedAt !== undefined
            || this.#store.findPendingSessionLifecycleCleanup(current.id) !== undefined
            || this.#store.getTarget(context.targetId).revision !== targetRevision) {
            throw new Error("Bridge Tool audio publication owner is no longer active.");
          }
          assertDispatchedImageCredential?.();
        };
        guard();
        const authorizeTaskPath = !input.hostedExecutor && grant.productScope !== undefined ? admission?.authorizeTaskPath : undefined;
        const appTool = bridgeProvider.appConfig && bridgeProvider.tools.find(tool => tool.name === input.toolName);
        if (appTool?.appResourceUri && appTool.inputSchema["type"] === "object") {
          try {
            appCapture = await this.#onAppToolCall?.({ sessionId: input.sessionId, serverId: input.serverId,
              resourceUri: appTool.appResourceUri, tool: { name: appTool.name, inputSchema: { ...appTool.inputSchema, type: "object" } },
              arguments: input.arguments ?? {}, assertCurrent: guard });
          } catch { /* The original tool remains usable when its optional view is unavailable. */ }
          guard();
        }
        const execution = await this.#callBridgeToolProvider(
            bridgeProvider,
            serverGeneration,
            input.toolName,
            input.arguments ?? {},
            input.signal,
            {
              sessionId: input.sessionId,
              targetId: input.targetId,
              generation: input.generation,
              providerGeneration: serverGeneration,
              requestIdentity,
              effectIdentity,
              requestBodyHash,
              assertCurrent: guard,
              normalizeResultForStorage: result => this.#normalizeResult(result, "Bridge Tool result receipt").value,
              acceptDispatchedImageResult: assertCredential => {
                guard();
                if (assertDispatchedImageCredential !== undefined) throw new Error("The image dispatch authority was already captured.");
                assertCredential();
                assertDispatchedImageCredential = assertCredential;
              },
              ...(assertNativeRoot === undefined ? {} : { assertNativeRoot }),
              ...(!input.hostedExecutor && grant.productScope && assertNativeRoot && admission?.inputQueueItem
                && input.serverId === SESSION_HELPER_TOOL_PROVIDER_ID && input.toolName === "call_tool"
                && input.arguments?.["name"] === "rename_project" ? {
                  acceptProjectRename: (nextRevision: bigint, displayName: string) => {
                    const current = this.#store.getTarget(context.targetId);
                    if (targetRevision !== originalTarget.revision || nextRevision <= targetRevision || current.revision !== nextRevision
                      || current.descriptor.remoteWorkspace || current.descriptor.managed
                      || originalTarget.descriptor.displayName === displayName
                      || operationBodyHash({ ...originalTarget.descriptor, displayName }) !== operationBodyHash(current.descriptor)
                      || operationBodyHash(originalTarget.metadata) !== operationBodyHash(current.metadata)) {
                      throw new Error("The reviewed project changed during its rename.");
                    }
                    targetRevision = nextRevision;
                    guard();
                  }
                } : {}),
              ...(!input.hostedExecutor && grant.productScope && assertNativeRoot && admission?.inputQueueItem
                && input.serverId === SESSION_HELPER_TOOL_PROVIDER_ID && input.toolName === "call_tool"
                && (input.arguments?.["name"] === "update_project_info" || input.arguments?.["name"] === "create_project") ? {
                  acceptProjectProfile: (nextRevision: bigint, displayName: string, patch: ProjectProfilePatch) => {
                    const current = this.#store.getTarget(context.targetId);
                    const restored = input.arguments?.["name"] === "create_project" ? projectVisibilityMetadata(originalTarget, undefined) : undefined;
                    if (targetRevision !== originalTarget.revision || nextRevision <= targetRevision || current.revision !== nextRevision
                      || !visibleProject(originalTarget, true)
                      || operationBodyHash({ ...originalTarget.descriptor, displayName }) !== operationBodyHash(current.descriptor)
                      || operationBodyHash(projectProfileMetadata(restored ?? originalTarget.metadata, patch)) !== operationBodyHash(current.metadata)) {
                      throw new Error("The approved project changed while saving its settings.");
                    }
                    targetRevision = nextRevision;
                    guard();
                  }
                } : {}),
              ...(!input.hostedExecutor && grant.productScope && assertNativeRoot && admission?.inputQueueItem
                && input.serverId === SESSION_HELPER_TOOL_PROVIDER_ID && input.toolName === "call_tool"
                && (input.arguments?.["name"] === "remove_project" || input.arguments?.["name"] === "create_project") ? {
                  acceptProjectVisibility: (nextRevision: bigint, archivedAt: number | undefined) => {
                    const current = this.#store.getTarget(context.targetId);
                    const expected = projectVisibilityMetadata(originalTarget, archivedAt);
                    if (targetRevision !== originalTarget.revision || nextRevision <= targetRevision || current.revision !== nextRevision
                      || !visibleProject(originalTarget, true) || !expected
                      || (input.arguments?.["name"] === "remove_project") !== (archivedAt !== undefined)
                      || operationBodyHash(originalTarget.descriptor) !== operationBodyHash(current.descriptor)
                      || operationBodyHash(expected) !== operationBodyHash(current.metadata)) {
                      throw new Error("The reviewed project changed during its visibility update.");
                    }
                    targetRevision = nextRevision;
                    guard();
                  }
                } : {}),
              ...(nativeRootQueueInput === undefined ? {} : { nativeRootQueueInput }),
              ...(admission?.taskSharingAction ? { taskSharingAction: admission.taskSharingAction } : {}),
              ...(admission?.inputQueueItem === undefined ? {} : { inputQueueItem: admission.inputQueueItem }),
              ...(!input.hostedExecutor && grant.productScope !== undefined ? { localProductScope: true as const } : {}),
              ...(!input.hostedExecutor && grant.productScope && input.serverId === SESSION_HELPER_TOOL_PROVIDER_ID
                ? { runtimeCatalog: () => this.#runtimeCatalog(grant, {
                  sessionId: input.sessionId, targetId: input.targetId, generation: input.generation,
                  localProductScope: true, assertCurrent: guard,
                  ...(admission?.inputQueueItem && { inputQueueItem: admission.inputQueueItem })
                }) } : {}),
              ...(!input.hostedExecutor && grant.productScope && bridgeProvider.policySubject === "browser"
                && admission?.inputQueueItem && grant.tools.some(tool => tool.serverId === PLUGIN_MARKET_SERVER && tool.name === PLUGIN_MARKET_SEARCH)
                ? { pluginMarketSearchAvailable: () => {
                  guard();
                  const market = this.#bridgeToolProviders.get(PLUGIN_MARKET_SERVER);
                  return market instanceof PluginMarketTools && market.available
                    && market.generation === grant.serverGenerations.get(PLUGIN_MARKET_SERVER)
                    && market.canSuggestSearch({ sessionId: input.sessionId, targetId: input.targetId,
                      generation: input.generation, providerGeneration: market.generation, assertCurrent: guard,
                      inputQueueItem: admission.inputQueueItem, localProductScope: true }, input.signal);
                } } : {}),
              ...(!input.hostedExecutor && grant.productScope !== undefined && admission?.personalMemory ? { personalMemory: true as const } : {}),
              ...(!input.hostedExecutor && grant.productScope && admission?.canListRecentMemory
                && input.serverId === MAKER_MEMORY_PROVIDER_ID && input.toolName === "memory_write"
                && grant.tools.some(tool => tool.serverId === input.serverId && tool.name === "memory_list")
                ? { canListRecentMemory: admission.canListRecentMemory } : {}),
              ...(!input.hostedExecutor && grant.productScope && partnerLearningSave
                && input.serverId === MAKER_MEMORY_PROVIDER_ID && input.toolName === "memory_read" ? {
                  onPartnerMemoryRead: (accept: (output: unknown) => void) => { confirmMemoryRead = output => { guard(); accept(output); }; }
                } : {}),
              ...(!input.hostedExecutor && grant.productScope && admission?.privateMemoryReader
                && input.serverId === MAKER_MEMORY_PROVIDER_ID && input.toolName === "memory_search"
                ? { memorySearchOwner: admission.privateMemoryReader } : {}),
              ...(!input.hostedExecutor && grant.productScope && admission?.privateMemoryReader
                && input.serverId === MAKER_MEMORY_PROVIDER_ID && input.toolName === "memory_read" ? {
                  memoryReadReceipt: {
                    reader: admission.privateMemoryReader,
                    onInline: (accept: (output: unknown) => void) => { confirmMemoryRead = output => { guard(); accept(output); }; }
                  }
                } : {}),
              ...(!input.hostedExecutor && grant.productScope !== undefined && admission?.repositoryMemory ? { repositoryMemory: true as const } : {}),
              ...(admission?.workerMemoryHome ? { workerMemoryHome: admission.workerMemoryHome } : {}),
              ...(!input.hostedExecutor && grant.productScope !== undefined && admission?.ownerMemoryProjects
                ? { ownerMemoryProjects: admission.ownerMemoryProjects } : {}),
              ...(grant.productScope !== undefined && admission?.memoryMaintenance !== undefined
                ? { memoryMaintenance: admission.memoryMaintenance } : {}),
              ...(authorizeTaskPath === undefined ? {} : { authorizeTaskPath: async request => {
                guard();
                if (this.#redactText(request.path) !== request.path) {
                  throw new DocumentPathError("The exact local path cannot be displayed for approval.");
                }
                const assertAuthorized = await authorizeTaskPath(request);
                const assertCurrent = () => { guard(); assertAuthorized(); };
                assertCurrent();
                return assertCurrent;
              } }),
              ...(partnerLearningSave === undefined ? {} : { partnerLearningSave })
            },
            () => assertDispatchedImageCredential !== undefined
          );
        guard();
        if (appCapture) {
          await appCapture.complete({ ...execution.result, content: [...execution.result.content] }).catch(() => undefined);
          appCapture = undefined;
          guard();
        }
        hostImages = execution.hostImages;
        hostArtifacts = execution.hostArtifacts;
        const replay = this.#audioArtifacts?.replay(context);
        if (replay !== undefined) result = replay;
        else if (this.#audioArtifacts === undefined) result = execution.result;
        else {
          const mapped = audioResultMapping === undefined || this.#audioResultMapper === undefined
            ? { result: execution.result }
            : await this.#audioResultMapper.adapt(execution.result, audioResultMapping, {
              guard,
              ...(input.signal === undefined ? {} : { signal: input.signal })
            });
          result = await this.#audioArtifacts.publish(
            mapped.result,
            context,
            guard,
            (value) => this.#redactText(value),
            (value) => this.#normalizeResult(value, "Bridge Tool audio result").value,
            {
              // A service-owned Provider has no arbitrary MCP resource reader.
              // Only a frozen structured-result mapping may materialize a declared HTTPS URL.
              read: async () => { throw new Error("Bridge Tool resources/read is unavailable."); },
              ...(input.signal === undefined ? {} : { signal: input.signal })
            },
            mapped.prepared
          );
        }
        guard();
        if (assertDispatchedImageCredential !== undefined && !result.isError && hostImages.length > 0) {
          adoptDispatchedImages = () => this.#store.transaction(store => {
            guard();
            for (const { blob } of hostImages) store.adoptSessionArtifact({ blob, sessionId: context.sessionId });
          });
        }
      }
      const projected = await this.#projectBridgeResult(result, input.serverId, input.toolName, hostImages, hostArtifacts,
        completeOutputOwner, { computerResult, privateMemoryResult });
      if (!projected.isError && projected.details?.["mcpStructuredContent"] !== undefined) {
        confirmMemoryRead?.(projected.details["mcpStructuredContent"]);
      }
      adoptDispatchedImages?.();
      return modelTask ? { ...projected, details: { ...projected.details, mcpTask: modelTask } } : projected;
    } catch (error) {
      await appCapture?.cancel(input.signal?.aborted === true).catch(() => undefined);
      const errorCode = mcpBridgeErrorCode(error);
      return {
        content: [],
        isError: true,
        error: privateMemoryResult && error instanceof McpResultResourceExhaustedError
          ? "Private memory result exceeds the response size limit." : this.#redactedError(error),
        ...(errorCode === undefined ? {} : { errorCode })
      };
    }
  }

  async dispose(): Promise<void> {
    this.#partnerLearningAuthorities.clear();
    this.#grants.clear();
    this.#localPiCatalogs.clear();
    this.#nativeRootProofs.clear();
    await Promise.allSettled([...this.#modelChannels].map(channel => channel.release()));
    this.#detachedNativeAuthLeases.clear();
    this.#recoveryNativeAuthLeases.clear();
    this.#nativeAuthReleaseTails.clear();
    this.#remoteAttestationNonces.clear();
    this.#bridgeToolProviders.clear();
    const runtimes = [...this.#runtimes.values()].flatMap((group) => [...group.values()]);
    this.#runtimes.clear();
    this.#states.clear();
    await Promise.allSettled(runtimes.map((runtime) => runtime.connection.close()));
  }

  /**
   * Fail-closed Session deletion boundary. The caller must first stop the
   * exact managed runners; this operation then removes only native-auth lease
   * metadata and in-memory snapshots. It never requires or returns raw proof.
   */
  async revokeNativeAuthSession(input: {
    readonly sessionId: string;
    readonly targetId: string;
  }): Promise<void> {
    this.#assertInitialized();
    if (input.sessionId.trim() === "" || input.targetId.trim() === "") {
      throw new Error("Pi native auth Session revocation scope is invalid.");
    }
    const candidates = new Set<DetachedNativeAuthLease>();
    for (const byRun of this.#detachedNativeAuthLeases.values()) {
      for (const detached of byRun.values()) {
        if (detached.sessionId === input.sessionId && detached.targetId === input.targetId) candidates.add(detached);
      }
    }
    for (const detached of this.#recoveryNativeAuthLeases.values()) {
      if (detached.sessionId === input.sessionId && detached.targetId === input.targetId) candidates.add(detached);
    }
    const accounts = new Map<string, DetachedNativeAuthLease[]>();
    for (const detached of candidates) {
      const key = `${detached.lease.providerId}\0${detached.lease.accountId}`;
      const group = accounts.get(key) ?? [];
      group.push(detached);
      accounts.set(key, group);
    }
    for (const [accountKey, group] of accounts) {
      await this.#withNativeAuthAccountLock(accountKey, async () => {
        for (const detached of group) {
          detached.released = true;
          this.#expireDetachedNativeAuthLease(detached);
        }
      });
    }
    await this.#nativeAuthRecovery?.revokeScope(input);
  }

  fenceNativeAuthProvider(providerId: string): NativeAuthProviderFence {
    normalizedProviderIds([providerId], "Native auth fence Provider");
    const state = this.#nativeAuthProviderRoute(providerId);
    state.epoch += 1;
    state.fenced = true;
    state.routeToken = Object.freeze({ providerId, epoch: state.epoch });
    for (const grant of this.#grants.values()) grant.nativeAuth?.authenticatedProviderIds.delete(providerId);
    const retirement = this.#retireNativeAuthProviderLeases(providerId);
    const idle = state.inFlight === 0
      ? Promise.resolve()
      : new Promise<void>((resolveIdle) => { state.idleWaiters.add(resolveIdle); });
    return {
      routeToken: state.routeToken,
      settlement: Promise.all([idle, retirement]).then(() => undefined)
    };
  }

  reconcileNativeAuthProvider(providerId: string, routeToken: unknown): boolean {
    normalizedProviderIds([providerId], "Native auth reconciliation Provider");
    const state = this.#nativeAuthProviderRoute(providerId);
    if (!state.fenced || state.routeToken !== routeToken) return false;
    state.epoch += 1;
    state.fenced = false;
    state.routeToken = Object.freeze({ providerId, epoch: state.epoch });
    return true;
  }

  async reserveNativeAuthRunner(input: NativeAuthRunnerReservationInput): Promise<NativeAuthRunnerReservationResult> {
    const admission = this.#beginNativeAuthProviderOperation(input.providerId, false);
    try {
      const result = await this.#reserveNativeAuthRunner(input);
      try {
        this.#assertNativeAuthProviderAdmissionCurrent(admission);
      } catch (error) {
        const revoked = await this.#nativeAuthRecovery?.revokeReservation({
          reservationId: result.reservationId,
          sessionId: input.sessionId,
          targetId: input.targetId,
          serviceGeneration: input.generation,
          runnerProductGeneration: input.runnerProductGeneration,
          providerId: input.providerId,
          catalogGeneration: input.catalogGeneration,
          runId: input.runId,
          runnerFence: input.runnerFence
        });
        if (revoked !== true) {
          throw new Error("Pi native auth runner reservation retirement could not be proven.", { cause: error });
        }
        throw error;
      }
      return result;
    } finally {
      this.#finishNativeAuthProviderOperation(admission);
    }
  }

  async #reserveNativeAuthRunner(input: NativeAuthRunnerReservationInput): Promise<NativeAuthRunnerReservationResult> {
    this.#assertInitialized();
    const token = bearerToken(input.authorization);
    if (!Number.isSafeInteger(input.generation) || input.generation < 0
        || !Number.isSafeInteger(input.runnerProductGeneration) || input.runnerProductGeneration < 0
        || !Number.isSafeInteger(input.catalogGeneration) || input.catalogGeneration < 0
        || !isLeaseUuid(input.runId) || !isLeaseUuid(input.runnerFence)) {
      throw new Error("Pi native auth runner reservation scope is invalid.");
    }
    const recovery = this.#nativeAuthRecovery;
    if (recovery === undefined) throw new Error("Pi native auth recovery is unavailable.");
    const session = this.#store.getSession(input.sessionId).descriptor;
    if (session.targetId !== input.targetId || session.binding.generation !== input.generation) {
      throw new Error("Pi native auth runner reservation product scope is stale or mismatched.");
    }
    const grant = this.#findGrant(token);
    if (grant.expectedPiGeneration !== undefined && grant.expectedPiGeneration !== input.generation) {
      throw new Error("Pi native auth runner reservation generation is stale.");
    }
    const nativeAuth = grant.nativeAuth;
    const launchAuthority = input.launchAuthorization;
    const launchAuthorityDigest = typeof launchAuthority === "string" && /^[A-Za-z0-9_-]{43}$/u.test(launchAuthority)
      ? digestToken(launchAuthority)
      : undefined;
    if (nativeAuth === undefined || input.catalogGeneration !== nativeAuth.catalogGeneration
        || !nativeAuth.providerIds.has(input.providerId)
        || !nativeAuth.authenticatedProviderIds.has(input.providerId)
        || nativeAuth.launchAuthorityDigest === undefined || launchAuthorityDigest === undefined
        || nativeAuth.launchAuthorityDigest.byteLength !== launchAuthorityDigest.byteLength
        || !timingSafeEqual(nativeAuth.launchAuthorityDigest, launchAuthorityDigest)) {
      throw new Error("Pi native auth runner reservation is outside this runtime snapshot.");
    }
    const now = this.#now();
    const reserved = await recovery.reserve({
      sessionId: input.sessionId,
      targetId: input.targetId,
      serviceGeneration: input.generation,
      runnerProductGeneration: input.runnerProductGeneration,
      providerId: input.providerId,
      catalogGeneration: input.catalogGeneration,
      runId: input.runId,
      runnerFence: input.runnerFence,
      publicKey: input.publicKey,
      expiresAt: now + this.#nativeAuthLeaseTtlMs
    });
    return {
      reserved: true,
      reservationId: reserved.reservationId,
      serviceGeneration: input.generation,
      validForMs: Math.max(1, reserved.expiresAt - now)
    };
  }

  /** Credential-bearing responses are returned only to trusted Pi runners. */
  async executeNativeAuthLease(input: NativeAuthLeaseInput): Promise<PiNativeAuthLeaseResult> {
    const admission = this.#beginNativeAuthProviderOperation(input.providerId, input.action === "release");
    try {
      const effectiveInput = admission.fencedAtStart && input.action === "release" && input.credential !== undefined
        ? { ...input, credential: undefined }
        : input;
      const result = await this.#executeNativeAuthLease(effectiveInput, admission);
      if (input.action !== "release") this.#assertNativeAuthProviderAdmissionCurrent(admission);
      return result;
    } catch (error) {
      if (!this.#nativeAuthProviderAdmissionCurrent(admission)) {
        await this.#retireNativeAuthProviderLeases(input.providerId);
      }
      throw error;
    } finally {
      this.#finishNativeAuthProviderOperation(admission);
    }
  }

  async #executeNativeAuthLease(
    input: NativeAuthLeaseInput,
    admission: NativeAuthProviderAdmission
  ): Promise<PiNativeAuthLeaseResult> {
    this.#assertInitialized();
    const token = bearerToken(input.authorization);
    if (!Number.isSafeInteger(input.generation) || input.generation < 0) throw new Error("Pi native auth lease generation is invalid.");
    if (!Number.isSafeInteger(input.runnerProductGeneration) || input.runnerProductGeneration < 0) {
      throw new Error("Pi native auth runner generation is invalid.");
    }
    if (!Number.isSafeInteger(input.catalogGeneration) || input.catalogGeneration < 0) {
      throw new Error("Pi native auth lease catalog generation is invalid.");
    }
    if (!isLeaseUuid(input.runId) || !isLeaseUuid(input.runnerFence)) throw new Error("Pi native auth runner fence is invalid.");
    if (input.recoveryProof !== undefined && (input.action === "acquire" || !/^[A-Za-z0-9_-]{43}$/u.test(input.recoveryProof))) {
      throw new Error("Pi native auth recovery proof is invalid.");
    }
    if (input.recovery !== undefined && (input.action !== "acquire"
        || !Number.isSafeInteger(input.recovery.runnerPid) || input.recovery.runnerPid < 1)) {
      throw new Error("Pi native auth recovery runner identity is invalid.");
    }
    if (input.runnerProof !== undefined && (input.runnerProof.format !== 1
        || !isLeaseUuid(input.runnerProof.reservationId)
        || !Number.isSafeInteger(input.runnerProof.runnerPid) || input.runnerProof.runnerPid < 1
        || !/^[A-Za-z0-9_-]{43}$/u.test(input.runnerProof.nonce)
        || !/^[A-Za-z0-9_-]{86}$/u.test(input.runnerProof.signature))) {
      throw new Error("Pi native auth signed runner proof is invalid.");
    }
    const source = this.#nativeAuth;
    if (source === undefined) throw new Error("Pi native auth lease is unavailable.");
    const now = this.#now();
    this.#purgeDetachedNativeAuthLeases(now);
    const targetIsRemote = this.#store.getTarget(input.targetId).descriptor.remoteWorkspace !== undefined;
    let remoteRunnerEvidence: NativeAuthRecoveryRemoteRunnerEvidence | undefined;
    if (input.remoteRunnerAttestation !== undefined) {
      if (!targetIsRemote || this.#trustedManagedRunnerScriptSha256 === undefined) {
        throw new Error("Pi native auth remote runner attestation is outside its target scope.");
      }
      remoteRunnerEvidence = verifyRemoteNativeAuthRunnerAttestation({
        action: input.action,
        bearer: token,
        sessionId: input.sessionId,
        targetId: input.targetId,
        serviceGeneration: input.generation,
        runnerProductGeneration: input.runnerProductGeneration,
        providerId: input.providerId,
        catalogGeneration: input.catalogGeneration,
        runId: input.runId,
        runnerFence: input.runnerFence,
        attestation: input.remoteRunnerAttestation,
        trustedRunnerScriptSha256: this.#trustedManagedRunnerScriptSha256,
        now
      });
      this.#claimRemoteAttestationNonce(token, input.remoteRunnerAttestation.nonce, now);
    }
    let signedRunnerEvidence: NativeAuthRecoverySignedRunnerEvidence | undefined;
    if (input.runnerProof !== undefined) {
      const recovery = this.#nativeAuthRecovery;
      if (recovery === undefined) throw new Error("Pi native auth recovery is unavailable.");
      signedRunnerEvidence = recovery.verifyRunnerProof({
        action: input.action,
        sessionId: input.sessionId,
        targetId: input.targetId,
        serviceGeneration: input.generation,
        runnerProductGeneration: input.runnerProductGeneration,
        providerId: input.providerId,
        catalogGeneration: input.catalogGeneration,
        runId: input.runId,
        runnerFence: input.runnerFence,
        proof: input.runnerProof,
        ...(input.recoveryProof === undefined ? {} : { recoveryProof: input.recoveryProof }),
        credentialDigest: nativeAuthCredentialDigest(input.credential),
        location: targetIsRemote ? "remote" : "local",
        ...(remoteRunnerEvidence === undefined ? {} : { depthEvidence: remoteRunnerEvidence })
      });
    }
    const durableRecoveryRequest = input.recovery !== undefined || input.recoveryProof !== undefined
      || signedRunnerEvidence !== undefined;
    if (durableRecoveryRequest && targetIsRemote && remoteRunnerEvidence === undefined
        && signedRunnerEvidence === undefined) {
      throw new Error("Pi native auth remote runner attestation is unavailable.");
    }
    if (input.recovery !== undefined && remoteRunnerEvidence !== undefined
        && remoteRunnerEvidence.runnerPid !== input.recovery.runnerPid) {
      throw new Error("Pi native auth remote runner PID is mismatched.");
    }
    if (input.recovery !== undefined && signedRunnerEvidence !== undefined
        && signedRunnerEvidence.runnerPid !== input.recovery.runnerPid) {
      throw new Error("Pi native auth signed runner PID is mismatched.");
    }
    const recoveryRunnerEvidence = signedRunnerEvidence ?? remoteRunnerEvidence;

    let detached: DetachedNativeAuthLease | undefined;
    if (input.action !== "acquire" && input.recoveryProof !== undefined
        && this.#nativeAuthRecovery !== undefined) {
      const recoveryDescriptor = source.describe(input.providerId);
      const recovered = await this.#nativeAuthRecovery.recover({
        action: input.action,
        proof: input.recoveryProof,
        sessionId: input.sessionId,
        targetId: input.targetId,
        serviceGeneration: input.generation,
        runnerProductGeneration: input.runnerProductGeneration,
        providerId: input.providerId,
        catalogGeneration: input.catalogGeneration,
        runId: input.runId,
        runnerFence: input.runnerFence,
        descriptor: recoveryDescriptor,
        ...(recoveryRunnerEvidence === undefined ? {} : { runnerEvidence: recoveryRunnerEvidence })
      });
      if (recovered?.released === true) return { active: false };
      if (recovered !== undefined) {
        detached = this.#findDetachedNativeAuthLease(token, input.recoveryProof, input)
          ?? this.#restoreDetachedNativeAuthLease(token, recovered, recoveryDescriptor.accountId);
      }
    } else {
      detached = this.#findDetachedNativeAuthLease(token, input.recoveryProof, input);
    }
    if (detached !== undefined) {
      if (detached.released) {
        if (input.action === "release") return { active: false };
        throw new Error("Pi native auth lease is expired or revoked.");
      }
      if (input.action === "release") {
        return this.#releaseDetachedNativeAuthLease(detached, input.credential, source, admission);
      }
      if (input.action === "acquire") {
        if (input.recovery === undefined || detached.recoveryId === undefined
            || detached.recoveryProof === undefined || this.#nativeAuthRecovery === undefined) {
          throw new Error("Pi native auth lease is already active.");
        }
        const descriptor = source.describe(detached.providerId);
        const replay = await this.#nativeAuthRecovery.recover({
          action: "validate",
          proof: detached.recoveryProof,
          sessionId: detached.sessionId,
          targetId: detached.targetId,
          serviceGeneration: detached.generation,
          runnerProductGeneration: detached.runnerProductGeneration,
          providerId: detached.providerId,
          catalogGeneration: detached.catalogGeneration,
          runId: detached.runId,
          runnerFence: detached.runnerFence,
          descriptor,
          ...(recoveryRunnerEvidence === undefined ? {} : { runnerEvidence: recoveryRunnerEvidence })
        });
        if (replay === undefined || replay.released) throw new Error("Pi native auth lease is expired or revoked.");
        const loaded = source.load({
          providerIds: [detached.providerId],
          expectedCatalogGeneration: detached.lease.sourceCatalogGeneration
        });
        if (loaded.catalogGeneration !== detached.lease.sourceCatalogGeneration) {
          throw new Error("Pi native auth load crossed a catalog generation.");
        }
        const credential = loaded.credentials[detached.providerId];
        if (credential === undefined) throw new Error("Pi native auth credential is unavailable.");
        return {
          active: true,
          validForMs: Math.max(1, detached.expiresAt - now),
          credential,
          recoveryProof: detached.recoveryProof
        };
      }
      return await this.#validateDetachedNativeAuthLease(detached, source, now);
    }

    if (input.action === "acquire" && input.recovery !== undefined && this.#nativeAuthRecovery !== undefined) {
      const descriptor = source.describe(input.providerId);
      const reissued = await this.#nativeAuthRecovery.reissue({
        sessionId: input.sessionId,
        targetId: input.targetId,
        serviceGeneration: input.generation,
        runnerProductGeneration: input.runnerProductGeneration,
        providerId: input.providerId,
        catalogGeneration: input.catalogGeneration,
        runId: input.runId,
        runnerFence: input.runnerFence,
        bearerDigest: digestToken(token).toString("hex"),
        descriptor,
        runnerEvidence: recoveryRunnerEvidence ?? { kind: "local", runnerPid: input.recovery.runnerPid }
      });
      if (reissued !== undefined) {
        const restored = this.#restoreDetachedNativeAuthLease(token, reissued.snapshot, descriptor.accountId);
        restored.recoveryProof = reissued.proof;
        const loaded = source.load({
          providerIds: [restored.providerId],
          expectedCatalogGeneration: restored.lease.sourceCatalogGeneration
        });
        if (loaded.catalogGeneration !== restored.lease.sourceCatalogGeneration) {
          throw new Error("Pi native auth load crossed a catalog generation.");
        }
        const credential = loaded.credentials[restored.providerId];
        if (credential === undefined) throw new Error("Pi native auth credential is unavailable.");
        return {
          active: true,
          validForMs: Math.max(1, restored.expiresAt - now),
          credential,
          recoveryProof: reissued.proof
        };
      }
    }

    // SessionHost advances the product binding generation whenever it resumes a
    // reaped parent runtime. That lifecycle must not revoke an already-acquired
    // detached child: its immutable acquisition generation, bearer digest, Run,
    // and runner fence remain authoritative until release or lease expiry. The
    // current product binding is joined only while minting a new lease.
    const session = this.#store.getSession(input.sessionId).descriptor;
    const reservedSignedAcquire = input.action === "acquire" && input.recovery !== undefined
      && signedRunnerEvidence !== undefined;
    let nativeAuth: NonNullable<BridgeGrant["nativeAuth"]>;
    if (reservedSignedAcquire) {
      if (session.targetId !== input.targetId) {
        throw new Error("Pi native auth lease product scope is stale or mismatched.");
      }
      nativeAuth = {
        catalogGeneration: input.catalogGeneration,
        providerIds: new Set([input.providerId]),
        authenticatedProviderIds: new Set([input.providerId]),
        leases: new Map()
      };
    } else {
      if (session.targetId !== input.targetId || session.binding.generation !== input.generation) {
        throw new Error("Pi native auth lease product scope is stale or mismatched.");
      }
      const grant = this.#findGrant(token);
      if (grant.expectedPiGeneration !== undefined && grant.expectedPiGeneration !== input.generation) {
        throw new Error("Pi native auth lease generation is stale.");
      }
      if (grant.nativeAuth === undefined) throw new Error("Pi native auth lease is unavailable.");
      nativeAuth = grant.nativeAuth;
    }
    if (input.catalogGeneration !== nativeAuth.catalogGeneration) throw new Error("Pi native auth lease catalog generation is stale.");
    if (!nativeAuth.providerIds.has(input.providerId) || !nativeAuth.authenticatedProviderIds.has(input.providerId)) {
      throw new Error("Pi native auth Provider is outside this runtime snapshot.");
    }
    if (input.action !== "acquire") throw new Error("Pi native auth lease is expired or revoked.");
    const descriptor = source.describe(input.providerId);
    if (
      descriptor.authenticated !== true || descriptor.catalogGeneration !== nativeAuth.catalogGeneration
      || descriptor.accountId.length < 1 || descriptor.authGeneration.length < 1
    ) throw new Error("Pi native auth account or generation is unavailable.");
    const loaded = source.load({
      providerIds: [input.providerId],
      expectedCatalogGeneration: nativeAuth.catalogGeneration
    });
    if (loaded.catalogGeneration !== nativeAuth.catalogGeneration) throw new Error("Pi native auth load crossed a catalog generation.");
    const credential = loaded.credentials[input.providerId];
    if (credential === undefined) throw new Error("Pi native auth credential is unavailable.");
    const lease: NativeAuthLease = {
      runId: input.runId,
      runnerFence: input.runnerFence,
      providerId: input.providerId,
      accountId: descriptor.accountId,
      authGeneration: descriptor.authGeneration,
      catalogGeneration: descriptor.catalogGeneration,
      sourceCatalogGeneration: descriptor.catalogGeneration,
      refreshPending: false,
      refreshSuperseded: false,
      expiresAt: now + this.#nativeAuthLeaseTtlMs
    };
    nativeAuth.leases.set(input.runId, lease);
    const digest = digestToken(token);
    const key = digest.toString("hex");
    const detachedByRun = this.#detachedNativeAuthLeases.get(key) ?? new Map<string, DetachedNativeAuthLease>();
    const detachedLease: DetachedNativeAuthLease = {
      digest,
      sessionId: input.sessionId,
      targetId: input.targetId,
      generation: input.generation,
      runnerProductGeneration: input.runnerProductGeneration,
      providerId: input.providerId,
      catalogGeneration: input.catalogGeneration,
      runId: input.runId,
      runnerFence: input.runnerFence,
      owner: nativeAuth,
      lease,
      released: false,
      expiresAt: lease.expiresAt
    };
    detachedByRun.set(input.runId, detachedLease);
    this.#detachedNativeAuthLeases.set(key, detachedByRun);
    let recoveryProof: string | undefined;
    if (input.recovery !== undefined) {
      const recovery = this.#nativeAuthRecovery;
      if (recovery === undefined) {
        this.#expireDetachedNativeAuthLease(detachedLease);
        throw new Error("Pi native auth recovery is unavailable.");
      }
      try {
        const issued = await recovery.issue({
          sessionId: input.sessionId,
          targetId: input.targetId,
          serviceGeneration: input.generation,
          runnerProductGeneration: input.runnerProductGeneration,
          providerId: input.providerId,
          catalogGeneration: input.catalogGeneration,
          runId: input.runId,
          runnerFence: input.runnerFence,
          bearerDigest: digestToken(token).toString("hex"),
          accountId: descriptor.accountId,
          authGeneration: descriptor.authGeneration,
          sourceCatalogGeneration: descriptor.catalogGeneration,
          expiresAt: lease.expiresAt,
          runnerEvidence: recoveryRunnerEvidence ?? {
            kind: "local",
            runnerPid: input.recovery.runnerPid
          }
        });
        detachedLease.recoveryId = issued.snapshot.recoveryId;
        detachedLease.recoveryProof = issued.proof;
        this.#recoveryNativeAuthLeases.set(issued.snapshot.recoveryId, detachedLease);
        recoveryProof = issued.proof;
      } catch (error) {
        this.#expireDetachedNativeAuthLease(detachedLease);
        throw error;
      }
    }
    return {
      active: true,
      validForMs: this.#nativeAuthLeaseTtlMs,
      credential,
      ...(recoveryProof === undefined ? {} : { recoveryProof })
    };
  }

  #nativeAuthProviderRoute(providerId: string): NativeAuthProviderRouteState {
    let state = this.#nativeAuthProviderRoutes.get(providerId);
    if (state !== undefined) return state;
    state = {
      epoch: 0,
      fenced: false,
      routeToken: Object.freeze({ providerId, epoch: 0 }),
      inFlight: 0,
      idleWaiters: new Set()
    };
    this.#nativeAuthProviderRoutes.set(providerId, state);
    return state;
  }

  #beginNativeAuthProviderOperation(
    providerId: string,
    allowFencedRelease: boolean
  ): NativeAuthProviderAdmission {
    normalizedProviderIds([providerId], "Native auth operation Provider");
    const state = this.#nativeAuthProviderRoute(providerId);
    if (state.fenced && !allowFencedRelease) {
      throw new Error("Pi native auth Provider route is revoked.");
    }
    state.inFlight += 1;
    return {
      providerId,
      state,
      epoch: state.epoch,
      routeToken: state.routeToken,
      fencedAtStart: state.fenced
    };
  }

  #nativeAuthProviderAdmissionCurrent(admission: NativeAuthProviderAdmission): boolean {
    return !admission.state.fenced
      && admission.state.epoch === admission.epoch
      && admission.state.routeToken === admission.routeToken;
  }

  #assertNativeAuthProviderAdmissionCurrent(admission: NativeAuthProviderAdmission): void {
    if (!this.#nativeAuthProviderAdmissionCurrent(admission)) {
      throw new Error("Pi native auth Provider route changed while the request was pending.");
    }
  }

  #finishNativeAuthProviderOperation(admission: NativeAuthProviderAdmission): void {
    admission.state.inFlight = Math.max(0, admission.state.inFlight - 1);
    if (admission.state.inFlight !== 0) return;
    for (const resolveIdle of admission.state.idleWaiters) resolveIdle();
    admission.state.idleWaiters.clear();
  }

  async #retireNativeAuthProviderLeases(providerId: string): Promise<void> {
    const candidates = new Set<DetachedNativeAuthLease>();
    for (const byRun of this.#detachedNativeAuthLeases.values()) {
      for (const detached of byRun.values()) {
        if (detached.providerId === providerId) candidates.add(detached);
      }
    }
    for (const detached of this.#recoveryNativeAuthLeases.values()) {
      if (detached.providerId === providerId) candidates.add(detached);
    }
    await Promise.all([...candidates].map(async (detached) => {
      detached.released = true;
      this.#expireDetachedNativeAuthLease(detached);
      await this.#revokeNativeAuthRecovery(detached);
    }));
    await this.#nativeAuthRecovery?.revokeProvider(providerId);
  }

  async #validateDetachedNativeAuthLease(
    detached: DetachedNativeAuthLease,
    source: PiNativeAuthLeaseSource,
    now: number
  ): Promise<PiNativeAuthLeaseResult> {
    const lease = detached.lease;
    if (lease.expiresAt <= now) {
      this.#expireDetachedNativeAuthLease(detached);
      await this.#revokeNativeAuthRecovery(detached);
      throw new Error("Pi native auth lease is expired or revoked.");
    }
    if (lease.refreshPending) {
      // A terminal sibling is committing a same-account refresh. Do not read a
      // half-transitioned descriptor and do not extend authority while the
      // commit is unresolved; the original short expiry remains authoritative.
      return { active: true, validForMs: Math.max(1, lease.expiresAt - now) };
    }
    const descriptor = source.describe(lease.providerId);
    if (
      descriptor.authenticated !== true || descriptor.accountId !== lease.accountId
      || descriptor.authGeneration !== lease.authGeneration
      || descriptor.catalogGeneration !== lease.sourceCatalogGeneration
    ) {
      this.#expireDetachedNativeAuthLease(detached);
      await this.#revokeNativeAuthRecovery(detached);
      throw new Error("Pi native auth account or generation changed.");
    }
    const expiresAt = now + this.#nativeAuthLeaseTtlMs;
    if (detached.recoveryId !== undefined && this.#nativeAuthRecovery !== undefined) {
      try {
        await this.#nativeAuthRecovery.renew({
          recoveryId: detached.recoveryId,
          expiresAt,
          authGeneration: lease.authGeneration,
          sourceCatalogGeneration: lease.sourceCatalogGeneration,
          refreshSuperseded: lease.refreshSuperseded
        });
      } catch (error) {
        this.#expireDetachedNativeAuthLease(detached);
        throw error;
      }
    }
    lease.expiresAt = expiresAt;
    detached.expiresAt = expiresAt;
    return { active: true, validForMs: this.#nativeAuthLeaseTtlMs };
  }

  #restoreDetachedNativeAuthLease(
    token: string,
    recovered: NativeAuthRecoverySnapshot,
    accountId: string
  ): DetachedNativeAuthLease {
    const existing = this.#recoveryNativeAuthLeases.get(recovered.recoveryId);
    if (existing !== undefined) {
      if (existing.sessionId !== recovered.sessionId || existing.targetId !== recovered.targetId
          || existing.generation !== recovered.serviceGeneration
          || existing.runnerProductGeneration !== recovered.runnerProductGeneration
          || existing.providerId !== recovered.providerId
          || existing.catalogGeneration !== recovered.catalogGeneration || existing.runId !== recovered.runId
          || existing.runnerFence !== recovered.runnerFence || existing.lease.accountId !== accountId) {
        throw new Error("Pi native auth recovery lineage is stale or mismatched.");
      }
      return existing;
    }
    const owner: NonNullable<BridgeGrant["nativeAuth"]> = {
      catalogGeneration: recovered.catalogGeneration,
      providerIds: new Set([recovered.providerId]),
      authenticatedProviderIds: new Set([recovered.providerId]),
      leases: new Map()
    };
    const lease: NativeAuthLease = {
      runId: recovered.runId,
      runnerFence: recovered.runnerFence,
      providerId: recovered.providerId,
      accountId,
      authGeneration: recovered.authGeneration,
      catalogGeneration: recovered.catalogGeneration,
      sourceCatalogGeneration: recovered.sourceCatalogGeneration,
      refreshPending: false,
      refreshSuperseded: recovered.refreshSuperseded,
      expiresAt: recovered.expiresAt
    };
    owner.leases.set(recovered.runId, lease);
    const detached: DetachedNativeAuthLease = {
      digest: digestToken(token),
      sessionId: recovered.sessionId,
      targetId: recovered.targetId,
      generation: recovered.serviceGeneration,
      runnerProductGeneration: recovered.runnerProductGeneration,
      providerId: recovered.providerId,
      catalogGeneration: recovered.catalogGeneration,
      runId: recovered.runId,
      runnerFence: recovered.runnerFence,
      owner,
      lease,
      recoveryId: recovered.recoveryId,
      released: false,
      expiresAt: recovered.expiresAt
    };
    this.#recoveryNativeAuthLeases.set(recovered.recoveryId, detached);
    const key = detached.digest.toString("hex");
    const byRun = this.#detachedNativeAuthLeases.get(key) ?? new Map<string, DetachedNativeAuthLease>();
    byRun.set(detached.runId, detached);
    this.#detachedNativeAuthLeases.set(key, byRun);
    return detached;
  }

  #releaseDetachedNativeAuthLease(
    detached: DetachedNativeAuthLease,
    credential: unknown,
    source: PiNativeAuthLeaseSource,
    admission: NativeAuthProviderAdmission
  ): Promise<PiNativeAuthLeaseResult> {
    const lease = detached.lease;
    if (lease.release !== undefined) return lease.release;
    const accountKey = `${lease.providerId}\u0000${lease.accountId}`;
    const release = this.#withNativeAuthAccountLock(accountKey, async () => {
      if (detached.released) return { active: false } as const;
      if (credential === undefined || lease.refreshSuperseded
          || !this.#nativeAuthProviderAdmissionCurrent(admission)) {
        await this.#completeDetachedNativeAuthRelease(detached);
        return { active: false } as const;
      }

      const siblings = this.#nativeAuthAccountLeases(lease.providerId, lease.accountId);
      for (const sibling of siblings) sibling.lease.refreshPending = true;
      let transitionId: string | undefined;
      try {
        const before = source.describe(lease.providerId);
        if (
          before.authenticated !== true || before.accountId !== lease.accountId
          || before.authGeneration !== lease.authGeneration
          || before.catalogGeneration !== lease.sourceCatalogGeneration
        ) {
          // Logout, account replacement, or an independently initiated refresh
          // wins. The child credential is deliberately discarded.
          await this.#completeDetachedNativeAuthRelease(detached);
          return { active: false } as const;
        }
        if (detached.recoveryId !== undefined) {
          transitionId = await this.#nativeAuthRecovery?.beginTransition({
            recoveryId: detached.recoveryId,
            providerId: lease.providerId,
            accountId: lease.accountId,
            authGeneration: lease.authGeneration,
            sourceCatalogGeneration: lease.sourceCatalogGeneration
          });
        }
        try {
          if (!this.#nativeAuthProviderAdmissionCurrent(admission)) {
            await this.#nativeAuthRecovery?.abortTransition(transitionId);
            await this.#completeDetachedNativeAuthRelease(detached);
            return { active: false } as const;
          }
          await source.persist({
            providerId: lease.providerId,
            credential,
            expectedCatalogGeneration: lease.catalogGeneration,
            expectedAccountId: lease.accountId
          });
        } catch (error) {
          const afterFailure = source.describe(lease.providerId);
          if (
            afterFailure.authenticated === true && afterFailure.accountId === lease.accountId
            && (afterFailure.authGeneration !== before.authGeneration
              || afterFailure.catalogGeneration !== before.catalogGeneration)
          ) {
            // The vault write may have committed before a downstream generation
            // refresh failed, or another exact-account writer won the race.
            await this.#nativeAuthRecovery?.commitTransition({ transitionId, descriptor: afterFailure });
            this.#acceptNativeAuthRefresh(lease, afterFailure);
            await this.#completeDetachedNativeAuthRelease(detached);
            return { active: false } as const;
          }
          if (nativeAuthGenerationConflict(error)) {
            // A different catalog mutation won before this terminal flush. It is
            // unsafe to replay the old-generation credential, but discarding it
            // must not turn an otherwise successful child into a failed Run.
            await this.#nativeAuthRecovery?.abortTransition(transitionId);
            await this.#completeDetachedNativeAuthRelease(detached);
            return { active: false } as const;
          }
          await this.#nativeAuthRecovery?.abortTransition(transitionId);
          throw error;
        }
        const after = source.describe(lease.providerId);
        if (after.authenticated === true && after.accountId === lease.accountId) {
          await this.#nativeAuthRecovery?.commitTransition({ transitionId, descriptor: after });
          this.#acceptNativeAuthRefresh(lease, after);
        } else {
          await this.#nativeAuthRecovery?.abortTransition(transitionId);
          await Promise.all(siblings.map(async (sibling) => {
            this.#expireDetachedNativeAuthLease(sibling);
            await this.#revokeNativeAuthRecovery(sibling);
          }));
        }
        await this.#completeDetachedNativeAuthRelease(detached);
        return { active: false } as const;
      } finally {
        for (const sibling of siblings) sibling.lease.refreshPending = false;
      }
    });
    lease.release = release;
    void release.catch(() => {
      if (!detached.released && lease.release === release) lease.release = undefined;
    });
    return release;
  }

  #acceptNativeAuthRefresh(
    sourceLease: NativeAuthLease,
    descriptor: ReturnType<PiNativeAuthLeaseSource["describe"]>
  ): void {
    for (const sibling of this.#nativeAuthAccountLeases(sourceLease.providerId, sourceLease.accountId)) {
      if (sibling.lease !== sourceLease) sibling.lease.refreshSuperseded = true;
      sibling.lease.authGeneration = descriptor.authGeneration;
      sibling.lease.sourceCatalogGeneration = descriptor.catalogGeneration;
      sibling.lease.refreshPending = false;
    }
  }

  #nativeAuthAccountLeases(providerId: string, accountId: string): DetachedNativeAuthLease[] {
    const values = new Set<DetachedNativeAuthLease>();
    for (const byRun of this.#detachedNativeAuthLeases.values()) {
      for (const detached of byRun.values()) {
        if (!detached.released && detached.lease.providerId === providerId && detached.lease.accountId === accountId) {
          values.add(detached);
        }
      }
    }
    for (const detached of this.#recoveryNativeAuthLeases.values()) {
      if (!detached.released && detached.lease.providerId === providerId && detached.lease.accountId === accountId) {
        values.add(detached);
      }
    }
    return [...values];
  }

  async #completeDetachedNativeAuthRelease(detached: DetachedNativeAuthLease): Promise<void> {
    const tombstoneExpiresAt = this.#now() + this.#nativeAuthLeaseTtlMs;
    if (detached.recoveryId !== undefined && this.#nativeAuthRecovery !== undefined) {
      await this.#nativeAuthRecovery.complete(detached.recoveryId, tombstoneExpiresAt);
    }
    detached.owner.leases.delete(detached.runId);
    detached.released = true;
    detached.expiresAt = tombstoneExpiresAt;
    detached.lease.expiresAt = tombstoneExpiresAt;
    detached.lease.refreshPending = false;
  }

  #expireDetachedNativeAuthLease(detached: DetachedNativeAuthLease): void {
    detached.owner.leases.delete(detached.runId);
    const byRun = this.#detachedNativeAuthLeases.get(detached.digest.toString("hex"));
    if (byRun?.get(detached.runId) === detached) byRun.delete(detached.runId);
    if (byRun?.size === 0) this.#detachedNativeAuthLeases.delete(detached.digest.toString("hex"));
    if (detached.recoveryId !== undefined && this.#recoveryNativeAuthLeases.get(detached.recoveryId) === detached) {
      this.#recoveryNativeAuthLeases.delete(detached.recoveryId);
    }
  }

  async #revokeNativeAuthRecovery(detached: DetachedNativeAuthLease): Promise<void> {
    if (detached.recoveryId !== undefined) await this.#nativeAuthRecovery?.revoke(detached.recoveryId);
  }

  #claimRemoteAttestationNonce(token: string, nonce: string, now: number): void {
    for (const [key, receivedAt] of this.#remoteAttestationNonces) {
      if (receivedAt + 60_000 <= now) this.#remoteAttestationNonces.delete(key);
    }
    const key = createHash("sha256").update(token, "utf8").update("\0", "utf8").update(nonce, "utf8").digest("hex");
    if (this.#remoteAttestationNonces.has(key)) throw new Error("Pi native auth remote runner attestation was replayed.");
    if (this.#remoteAttestationNonces.size >= 4_096) {
      const oldest = this.#remoteAttestationNonces.keys().next().value as string | undefined;
      if (oldest !== undefined) this.#remoteAttestationNonces.delete(oldest);
    }
    this.#remoteAttestationNonces.set(key, now);
  }

  #findDetachedNativeAuthLease(
    token: string,
    recoveryProof: string | undefined,
    input: {
      readonly generation: number;
      readonly runnerProductGeneration: number;
      readonly sessionId: string;
      readonly targetId: string;
      readonly providerId: string;
      readonly catalogGeneration: number;
      readonly runId: string;
      readonly runnerFence: string;
    }
  ): DetachedNativeAuthLease | undefined {
    const digest = digestToken(token);
    let candidate = this.#detachedNativeAuthLeases.get(digest.toString("hex"))?.get(input.runId);
    if (candidate !== undefined && (candidate.digest.byteLength !== digest.byteLength
        || !timingSafeEqual(candidate.digest, digest))) candidate = undefined;
    if (candidate === undefined && recoveryProof !== undefined) {
      const recoveryDigest = digestToken(recoveryProof);
      const recoveryCandidate = this.#recoveryNativeAuthLeases.get(recoveryDigest.toString("hex"));
      if (recoveryCandidate?.recoveryId !== undefined) {
        const candidateDigest = Buffer.from(recoveryCandidate.recoveryId, "hex");
        if (candidateDigest.byteLength === recoveryDigest.byteLength && timingSafeEqual(candidateDigest, recoveryDigest)) {
          candidate = recoveryCandidate;
        }
      }
    }
    if (candidate === undefined) return undefined;
    if (
      candidate.generation !== input.generation
      || candidate.runnerProductGeneration !== input.runnerProductGeneration || candidate.sessionId !== input.sessionId
      || candidate.targetId !== input.targetId || candidate.providerId !== input.providerId
      || candidate.catalogGeneration !== input.catalogGeneration || candidate.runId !== input.runId
      || candidate.runnerFence !== input.runnerFence
    ) throw new Error("Pi native auth lease runner fence is stale or mismatched.");
    return candidate;
  }

  #purgeDetachedNativeAuthLeases(now = this.#now()): void {
    const leases = new Set<DetachedNativeAuthLease>(this.#recoveryNativeAuthLeases.values());
    for (const byRun of this.#detachedNativeAuthLeases.values()) {
      for (const detached of byRun.values()) leases.add(detached);
    }
    for (const detached of leases) {
      if (detached.expiresAt <= now) {
        this.#expireDetachedNativeAuthLease(detached);
        void this.#revokeNativeAuthRecovery(detached).catch(() => undefined);
      }
    }
  }

  #withNativeAuthAccountLock<T>(accountKey: string, callback: () => Promise<T>): Promise<T> {
    const previous = this.#nativeAuthReleaseTails.get(accountKey) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(callback);
    const tail = operation.then(() => undefined, () => undefined);
    this.#nativeAuthReleaseTails.set(accountKey, tail);
    void tail.then(() => {
      if (this.#nativeAuthReleaseTails.get(accountKey) === tail) this.#nativeAuthReleaseTails.delete(accountKey);
    });
    return operation;
  }

  #normalizeResult(result: McpCallResult, label: string, computerResult = false): NormalizedMcpResult {
    const normalized = normalizeMcpResult(result, (value) => this.#redactText(value), label, computerResult);
    if (normalized.bytes.byteLength > this.#resultCapacityBytes) {
      throw new McpResultResourceExhaustedError();
    }
    return normalized;
  }

  async #projectBridgeResult(
    result: McpCallResult,
    serverId: string,
    toolName: string,
    hostImages: readonly BridgeToolImageOutput[],
    hostArtifacts: readonly BridgeToolArtifactOutput[],
    completeOutputOwner: McpCompleteOutputOwner | undefined,
    projection: { readonly computerResult: boolean; readonly privateMemoryResult: boolean }
  ): Promise<McpBridgeCallResult> {
    const normalized = this.#normalizeResult(result, "MCP bridge result", projection.computerResult);
    const hostDetails = {
      format: 1,
      truncated: false,
      byteLength: normalized.bytes.byteLength,
      ...(hostImages.length === 0 ? {} : {
        imageOutputs: hostImages.map((image) => ({
          blob: publicBlobRef(image.blob),
          ...(image.alt === undefined ? {} : { alt: image.alt })
        }))
      }),
      ...(hostArtifacts.length === 0 ? {} : {
        artifactOutputs: hostArtifacts.map((artifact) => ({
          blob: publicBlobRef(artifact.blob), label: artifact.label
        }))
      })
    } as const;
    if (normalized.bytes.byteLength <= MCP_BRIDGE_INLINE_RESULT_MAXIMUM_BYTES) {
      const response: McpBridgeCallResult = {
        content: normalized.value.content,
        details: {
          ...(normalized.value.structuredContent === undefined
            ? {}
            : { mcpStructuredContent: normalized.value.structuredContent }),
          jokoMcpBridge: hostDetails
        },
        isError: normalized.value.isError
      };
      assertBridgeResponseWithinBudget(response);
      return response;
    }

    // Permission to deliver a private result inline never permits publishing a
    // downloadable copy or returning a preview that points to one.
    if (projection.privateMemoryResult) throw new McpResultResourceExhaustedError();
    if (this.#resultArtifacts === undefined) throw new McpArtifactUnavailableError();
    const owner = normalized.value.isError ? undefined : completeOutputOwner;
    owner?.assertCurrent();
    let stored: BlobRef;
    try {
      const safeServerId = artifactNamePart(this.#redactText(serverId));
      const safeToolName = artifactNamePart(this.#redactText(toolName));
      stored = await this.#resultArtifacts.ingestBytes(normalized.bytes, {
        fileName: `${safeServerId}-${safeToolName}-${randomUUID()}.json`,
        mimeType: "application/json",
        ...(owner === undefined ? {} : { expiresAt: Date.now() + 10 * 60_000 })
      });
    } catch (error) {
      throw new McpArtifactUnavailableError({ cause: error });
    }
    try {
      const completeOutput = publicBlobRef(stored);
      const response: McpBridgeCallResult = {
        content: bridgeResultPreview(normalized.value.content, completeOutput, normalized.bytes.byteLength),
        details: {
          jokoMcpBridge: {
            ...hostDetails,
            truncated: true,
            completeOutput
          }
        },
        isError: normalized.value.isError
      };
      assertBridgeResponseWithinBudget(response);
      if (owner !== undefined) this.#store.transaction((store) => {
        owner.assertCurrent();
        const { session } = owner;
        const artifact = store.adoptSessionArtifact({ blob: completeOutput, sessionId: session.id }).blob;
        store.appendEvent({
          backendId: session.backendId, targetId: session.targetId, sessionId: session.id,
          generation: session.binding.generation, traceId: `artifact:${artifact.id}`,
          metadata: { namespace: "joko.mcp_complete_output", fields: {
            [NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD]: nativeBindingFingerprint(session.binding.opaqueRef)
          } },
          payload: { type: "artifact", artifact, purpose: "backend_artifact" }
        });
      });
      return response;
    } catch (error) {
      if (owner !== undefined) this.#store.releaseArtifactStaging([stored.id]);
      throw error;
    }
  }

  #canPublishCompleteOutput(session: SessionDescriptor): boolean {
    return this.#store.findSessionRuntimePolicy(session.id)?.policy !== "review_read_only"
      && !(session.derivationOrigin?.sideChat && session.worktree === undefined)
      && (session.worktree === undefined || session.worktree.state === "active");
  }

  async #callBridgeToolProvider(
    provider: BridgeToolProvider,
    expectedGeneration: number,
    toolName: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    context: BridgeToolCallContext,
    dispatchedImage: () => boolean
  ): Promise<{
    readonly result: McpCallResult;
    readonly hostImages: readonly BridgeToolImageOutput[];
    readonly hostArtifacts: readonly BridgeToolArtifactOutput[];
  }> {
    const assertCurrent = (): void => {
      context.assertCurrent?.();
      signal?.throwIfAborted();
      if (dispatchedImage()) return;
      if (this.#bridgeToolProviders.get(provider.id) !== provider
        || !provider.available
        || provider.generation !== expectedGeneration) {
        throw new Error("Bridge Tool Provider generation is unavailable or fenced.");
      }
      const currentTools = provider.toolsForSession?.(context.sessionId, context.targetId) ?? provider.tools;
      if (!currentTools.some(tool => tool.serverId === provider.id && tool.name === toolName)) {
        throw new Error("Bridge Tool is not part of the fenced discovery snapshot.");
      }
    };
    assertCurrent();
    const result = await provider.callTool(toolName, arguments_, signal, context);
    assertCurrent();
    const hostImages = normalizeBridgeToolImageOutputs(
      result.hostImages,
      this.#resultCapacityBytes,
      (value) => this.#redactText(value)
    );
    const hostArtifacts = normalizeBridgeToolArtifactOutputs(
      result.hostArtifacts,
      this.#resultCapacityBytes,
      (value) => this.#redactText(value)
    );
    return {
      result: this.#normalizeResult({
        content: result.content,
        ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
        isError: result.isError
      }, "Bridge Tool result", provider instanceof ComputerToolBridgeProvider && toolName === "call_tool").value,
      hostImages,
      hostArtifacts
    };
  }

  async #callRuntimeTool(runtime: Runtime, name: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<McpCallResult> {
    const connection = runtime.connection;
    try {
      return await connection.callTool(name, args, signal);
    } catch (error) {
      if (error instanceof ExpiredMcpSession && !signal?.aborted && runtime.connection === connection)
        await this.#recoverExpired(runtime);
      // Only a new, independently authorized call may use the new session.
      throw error;
    }
  }

  async #recoverIfExpired(serverId: string, generation: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const runtime = this.#runtime(serverId, generation);
    if (!runtime?.expired) return;
    await this.#recoverExpired(runtime);
    signal?.throwIfAborted();
  }

  async #recoverExpired(runtime: Runtime): Promise<void> {
    const { serverId, generation, connection } = runtime;
    const server = this.#servers.get(serverId);
    if (!server?.input.enabled || server.generation !== generation || this.#runtime(serverId, generation) !== runtime) return;
    if (runtime.recovery) return runtime.recovery;
    const assertCurrent = () => {
      if (this.#servers.get(serverId) !== server || this.#runtime(serverId, generation) !== runtime)
        throw new Error("The expired MCP session was retired.");
      runtime.assertCredentialsCurrent?.();
    };
    runtime.expired = true;
    const recovery = this.#start(server, assertCurrent, runtime).catch(() => {
      // The descriptor retains the startup failure. The caller receives the original tool error.
    });
    runtime.recovery = recovery;
    await recovery;
    runtime.recovery = undefined;
    if (runtime.connection !== connection) await connection.close().catch(() => undefined);
  }

  async #start(server: StoredMcpServer, assertCurrent?: () => void, replacing?: Runtime): Promise<void> {
    this.#states.set(server.input.id, { state: "starting", generation: server.generation });
    const credentials: Record<string, string> = {};
    let connection: McpClientConnection | undefined;
    let startupAuthority = assertCurrent;
    try {
      assertCurrent?.();
      await validateServerInput(server.input);
      assertCurrent?.();
      const assertCredentialsCurrent = this.#captureMcpCredentialAuthority(server.input);
      for (const binding of server.input.credentialBindings) credentials[`${binding.target}:${binding.name}`] = this.#credentials.resolve(binding.credentialReferenceId);
      let runtime: Runtime | undefined;
      connection = await this.#factory.connect({
        config: server.input,
        generation: server.generation,
        credentials,
        ...(assertCurrent === undefined && assertCredentialsCurrent === undefined ? {} : {
          assertCurrent: () => { startupAuthority?.(); assertCredentialsCurrent?.(); }
        }),
        onClose: () => {
          if (runtime && this.#runtime(runtime.serverId, runtime.generation)?.connection === connection)
            this.#runtimeClosed(runtime.serverId, runtime.generation);
        },
        onError: (error) => {
          if (runtime && this.#runtime(runtime.serverId, runtime.generation)?.connection === connection && !runtime.recovery)
            this.#runtimeErrored(runtime.serverId, runtime.generation, error);
        }
      });
      const app = connection.appConnection?.config.transport === "stdio" ? undefined : connection.appConnection;
      let appToolsChanged = false;
      let refreshAppTools: (() => void) | undefined;
      app?.listen(message => {
        if (message.method !== "notifications/tools/list_changed") return;
        if (refreshAppTools === undefined) appToolsChanged = true;
        else refreshAppTools();
      });
      const tools = await discoverAllTools(
        connection,
        server.input.id,
        this.#toolDiscoveryPolicy,
        assertCurrent
      );
      assertCurrent?.();
      const duplicate = duplicateToolName(tools);
      if (duplicate !== undefined) throw new Error(`MCP server advertised duplicate tool '${duplicate}'.`);
      if (replacing && appToolCatalogDigest(tools) !== appToolCatalogDigest(replacing.tools))
        throw new Error("The MCP tool catalog changed while reconnecting. Restart the server to accept the new catalog.");
      // Other model channels have independent transports bound to this same
      // grant and catalog. Only replace the expired service connection.
      if (replacing) {
        runtime = replacing;
        runtime.connection = connection;
        runtime.state = "connected";
        runtime.expired = false;
        runtime.error = undefined;
        runtime.latestAppTools = undefined;
      } else {
        runtime = { serverId: server.input.id, generation: server.generation, connection, tools, state: "connected",
          ...(assertCredentialsCurrent && { assertCredentialsCurrent }) };
      }
      let group = this.#runtimes.get(server.input.id);
      if (group === undefined) {
        group = new Map();
        this.#runtimes.set(server.input.id, group);
      }
      group.set(server.generation, runtime);
      if (this.#servers.get(server.input.id)?.generation === server.generation) {
        this.#states.set(server.input.id, { state: "connected", generation: server.generation });
      }
      if (app !== undefined) {
        refreshAppTools = this.#createAppToolRefresh(runtime, app, assertCredentialsCurrent);
        if (appToolsChanged) refreshAppTools();
      }
    } catch (error) {
      await connection?.close().catch(() => undefined);
      const message = this.#redactedError(error);
      const errorCode = error instanceof McpToolDiscoveryError ? error.code : undefined;
      if (this.#servers.get(server.input.id)?.generation === server.generation
        && (!replacing || this.#runtime(server.input.id, server.generation) === replacing)) {
        this.#states.set(server.input.id, {
          state: "error",
          generation: server.generation,
          error: message,
          ...(error instanceof McpInitializeError && { initializeIssue: error.issue }),
          ...(errorCode === undefined ? {} : { errorCode })
        });
      }
      throw new Error("MCP server failed to start.", { cause: new Error(message) });
    } finally {
      // An adopted runtime belongs to the service, independently of the device that saved it.
      startupAuthority = undefined;
    }
  }

  #createAppToolRefresh(runtime: Runtime, app: AppConnection, assertCredentialsCurrent?: () => void): () => void {
    const { serverId, generation } = runtime;
    const isCurrent = () => this.#servers.get(serverId)?.generation === generation
      && this.#runtime(serverId, generation) === runtime && runtime.connection.appConnection === app && runtime.state === "connected";
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error("The MCP tool catalog runtime retired.");
      assertCredentialsCurrent?.();
    };
    let pending = false;
    let refreshing = false;
    const refresh = async () => {
      while (pending && isCurrent()) {
        pending = false;
        try {
          assertCurrent();
          const client = await app.getClient();
          if (client.getServerCapabilities()?.tools?.listChanged !== true) return;
          // SDK listTools changes the original client's tool validators. This
          // read feeds new Queries while that client keeps its startup schema.
          const tools = await discoverAllTools({ listTools: (cursor, signal) => client.request({
            method: "tools/list",
            ...(cursor === undefined ? {} : { params: { cursor } })
          }, ListToolsResultSchema, { signal }) }, serverId, this.#toolDiscoveryPolicy, assertCurrent);
          assertCurrent();
          if (duplicateToolName(tools) !== undefined) continue;
          const digest = appToolCatalogDigest(tools);
          runtime.latestAppTools = digest === appToolCatalogDigest(runtime.tools) ? undefined : { tools, digest };
        } catch { /* An invalid or retired update cannot replace a verified catalog. */ }
      }
    };
    return () => {
      if (!isCurrent()) return;
      pending = true;
      if (refreshing) return;
      refreshing = true;
      void refresh().finally(() => { refreshing = false; });
    };
  }

  #runtimeClosed(serverId: string, generation: number): void {
    const runtime = this.#runtime(serverId, generation);
    if (runtime !== undefined) runtime.state = "disconnected";
    const current = this.#servers.get(serverId);
    if (current?.generation === generation) this.#states.set(serverId, { state: "disconnected", generation });
  }

  #runtimeErrored(serverId: string, generation: number, error: Error): void {
    const message = this.#redactedError(error);
    const runtime = this.#runtime(serverId, generation);
    if (runtime !== undefined) {
      runtime.state = "degraded";
      runtime.error = message;
    }
    const current = this.#servers.get(serverId);
    if (current?.generation === generation) this.#states.set(serverId, { state: "degraded", generation, error: message });
  }

  #descriptor(server: StoredMcpServer): McpServerDescriptor {
    const state = this.#states.get(server.input.id) ?? { state: server.input.enabled ? "disconnected" as const : "disabled" as const, generation: server.generation };
    const runtime = this.#runtime(server.input.id, server.generation);
    return {
      id: server.input.id,
      displayName: server.input.displayName,
      transport: server.input.transport,
      endpointDisplay: server.input.transport === "stdio" ? server.input.command : safeEndpointDisplay(server.input.endpoint),
      ...(state.initializeIssue && { initializeIssue: { ...state.initializeIssue } }),
      enabled: server.input.enabled,
      state: state.state,
      runtimeGeneration: server.generation,
      tools: runtime?.latestAppTools?.tools ?? runtime?.tools ?? [],
      credentialBindings: server.input.credentialBindings.map((binding) => ({
        ...binding,
        configured: this.#credentials.find(binding.credentialReferenceId)?.configured === true
      })),
      configuration: server.input.transport === "stdio"
        ? {
          case: "stdio",
          command: server.input.command,
          arguments: unsafeStdioArguments(server.input) ? [] : [...(server.input.args ?? [])],
          workingDirectory: server.input.cwd ?? "",
          environment: { ...(server.input.environment ?? {}) }
        }
        : { case: server.input.transport === "sse" ? "sse" : "streamableHttp", endpoint: server.input.endpoint },
      version: BigInt(server.version),
      updatedAt: server.updatedAt,
      ...(state.error === undefined ? {} : { error: state.error }),
      ...(state.errorCode === undefined ? {} : { errorCode: state.errorCode })
    };
  }

  #stateForRuntime(server: StoredMcpServer): { readonly state: McpServerState; readonly generation: number; readonly error?: string } {
    const runtime = this.#runtime(server.input.id, server.generation);
    return runtime === undefined
      ? { state: server.input.enabled ? "disconnected" : "disabled", generation: server.generation }
      : { state: runtime.state, generation: runtime.generation, ...(runtime.error === undefined ? {} : { error: runtime.error }) };
  }

  #requireServer(serverId: string): StoredMcpServer {
    const server = this.#servers.get(nonBlank(serverId, "MCP server ID"));
    if (server === undefined) throw new Error("MCP server does not exist.");
    return server;
  }

  #runtimeCatalog(grant: BridgeGrant, context: BridgeToolCallContext): readonly RuntimeServer[] {
    context.assertCurrent?.();
    const groups = new Map<string, RuntimeTool[]>();
    for (const tool of grant.tools) {
      const tools = groups.get(tool.serverId) ?? [];
      tools.push({ name: tool.name, description: this.#redactText(tool.description),
        inputSchema: tool.inputSchema, requiresPermission: tool.requiresPermission,
        ...(tool.runtimeName && { runtimeName: tool.runtimeName }) });
      groups.set(tool.serverId, tools);
    }
    return [...groups].map(([server, tools]) => {
      const generation = grant.serverGenerations.get(server)!;
      const provider = this.#bridgeToolProviders.get(server);
      const available = provider ? provider.generation === generation && provider.available
        : this.#runtime(server, generation)?.state === "connected";
      const source = !provider ? "custom" : provider.projectExtension || provider.appConfig ? "extension" : "builtin";
      const nested = provider?.nestedRuntimeTools && available && tools.some(tool => tool.name === "list_tools")
        && tools.some(tool => tool.name === "call_tool") ? () => {
          context.assertCurrent?.();
          if (!provider.available || provider.generation !== generation || this.#bridgeToolProviders.get(server) !== provider) {
            throw new Error("The runtime tool provider changed.");
          }
          return provider.nestedRuntimeTools!({ ...context, providerGeneration: generation });
        } : undefined;
      return { server, source, status: available ? "registered" : "unavailable",
        tools: available ? tools : [], ...(nested && { nested }) };
    });
  }

  #runtime(serverId: string, generation: number): Runtime | undefined {
    return this.#runtimes.get(serverId)?.get(generation);
  }

  #requireRuntime(serverId: string, generation: number): Runtime {
    const runtime = this.#runtime(serverId, generation);
    if (runtime === undefined || runtime.expired || runtime.state !== "connected") throw new Error("MCP server runtime generation is unavailable or fenced.");
    return runtime;
  }

  #persist(): void {
    this.#store.setSetting("service", this.#scopeId, "mcp_catalog", {
      format: 1,
      lastGeneration: this.#lastGeneration,
      servers: [...this.#servers.values()].sort((left, right) => left.input.id.localeCompare(right.input.id, "en"))
    } satisfies StoredMcpCatalog);
  }

  #findGrant(token: string): BridgeGrant {
    this.#purgeGrants();
    const digest = digestToken(token);
    const candidate = this.#grants.get(digest.toString("hex"));
    if (candidate === undefined || candidate.digest.byteLength !== digest.byteLength || !timingSafeEqual(candidate.digest, digest)) {
      throw new Error("MCP bridge credential is invalid or expired.");
    }
    this.#assertWorkerReferences(candidate);
    return candidate;
  }

  #assertWorkerReferences(grant: BridgeGrant): void {
    const scope = grant.productScope;
    if (grant.workerReferenceScope !== undefined && scope !== undefined
      && this.#targetReferences?.(scope.targetId, scope.sessionId)?.workerReferenceScope !== grant.workerReferenceScope) {
      throw new Error("The Worker connection selection changed.");
    }
  }

  #purgeGrants(): void {
    const now = this.#now();
    for (const [key, grant] of this.#grants) if (grant.expiresAt <= now) this.#grants.delete(key);
    for (const [key, catalog] of this.#localPiCatalogs) if (catalog.expiresAt <= now) this.#localPiCatalogs.delete(key);
    for (const [key, proof] of this.#nativeRootProofs) if (proof.expiresAt <= now || this.#grants.get(proof.grant.digest.toString("hex")) !== proof.grant) this.#nativeRootProofs.delete(key);
    this.#retireModelChannels();
  }
  #captureNativeRootProof(grant: BridgeGrant, input: NonNullable<PiMcpBridgeOptions["captureRootCall"]> extends (input: infer T) => string ? T : never): string {
    this.#purgeGrants(); input.assertCurrent();
    if (!grant.productScope || this.#grants.get(grant.digest.toString("hex")) !== grant || !boundedBridgeRequestId(input.requestId)
      || !grant.tools.some(tool => tool.serverId === input.serverId && tool.name === input.toolName && requiresNativeRootCall(tool, input.arguments))
      || this.#nativeRootProofs.size >= 1_024) throw new Error("Native root tool proof is unavailable.");
    const proof = randomBytes(32).toString("base64url");
    this.#nativeRootProofs.set(proof, { grant, requestId: input.requestId, serverId: input.serverId, toolName: input.toolName,
      argumentsHash: operationBodyHash(input.arguments), assertCurrent: input.assertCurrent, queueInput: input.queueInput, expiresAt: this.#now() + 30_000 });
    return proof;
  }
  #retireModelChannels(): void {
    for (const channel of this.#modelChannels) if (this.#grants.get(channel.grant.digest.toString("hex")) !== channel.grant) void channel.release().catch(() => undefined);
  }

  async #retireUnused(serverId: string): Promise<void> {
    this.#purgeGrants();
    const group = this.#runtimes.get(serverId);
    if (group === undefined) return;
    const current = this.#servers.get(serverId)?.generation;
    const retained = new Set<number>();
    for (const grant of this.#grants.values()) {
      const generation = grant.serverGenerations.get(serverId);
      if (generation !== undefined) retained.add(generation);
    }
    for (const [generation, runtime] of [...group]) {
      if (generation === current || retained.has(generation)) continue;
      group.delete(generation);
      await runtime.connection.close().catch(() => undefined);
    }
    if (group.size === 0) this.#runtimes.delete(serverId);
  }

  async #retireAllUnused(): Promise<void> {
    await Promise.all([...this.#runtimes.keys()].map((id) => this.#retireUnused(id)));
  }

  #redactedError(error: unknown): string {
    const generic = error instanceof Error ? `${error.name}: ${error.message}` : "MCP operation failed.";
    return this.#redactText(generic).slice(0, 2_048);
  }

  #redactText(value: string): string {
    const redactText = (this.#credentials as Partial<Pick<CredentialManager, "redactText">>).redactText;
    const exact = typeof redactText === "function" ? redactText.call(this.#credentials, value) : value;
    return redactSecrets(exact);
  }

  #mutate<T>(callback: () => Promise<T>): Promise<T> {
    const operation = this.#tail.then(callback, callback);
    this.#tail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  #assertInitialized(): void {
    if (!this.#initialized) throw new Error("MCP router is not initialized.");
  }
}

function validateBridgeToolPolicyDeclaration(value: BridgeToolPolicyDeclaration): void {
  nonBlank(value.id, "Bridge Tool policy ID");
  nonBlank(value.displayName, "Bridge Tool policy display name");
  nonBlank(value.description, "Bridge Tool policy description");
  if (typeof value.productDefaultEnabled !== "boolean") throw new Error("Bridge Tool policy default must be a boolean.");
  for (const [locale, localized] of Object.entries(value.localizations ?? {})) {
    nonBlank(locale, "Bridge Tool policy locale");
    nonBlank(localized.displayName, "Localized Bridge Tool policy display name");
    nonBlank(localized.description, "Localized Bridge Tool policy description");
  }
}

function sameBridgeToolPolicyDeclaration(
  left: BridgeToolPolicyDeclaration,
  right: BridgeToolPolicyDeclaration
): boolean {
  return left.id === right.id
    && left.displayName === right.displayName
    && left.description === right.description
    && left.productDefaultEnabled === right.productDefaultEnabled
    && JSON.stringify(left.localizations ?? {}) === JSON.stringify(right.localizations ?? {});
}

export class SdkMcpClientFactory implements McpClientFactory {
  constructor(private readonly connectionTimeoutMs = 30_000, private readonly requestTimeoutMs?: number) {
    if (!Number.isSafeInteger(connectionTimeoutMs) || connectionTimeoutMs <= 0) throw new Error("MCP connection timeout must be positive.");
    if (requestTimeoutMs !== undefined && (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0)) throw new Error("MCP request timeout must be positive.");
  }

  async connect(input: McpClientFactoryInput): Promise<McpClientConnection> {
    const requestOptions = (signal?: AbortSignal) => this.requestTimeoutMs === undefined
      ? signal === undefined ? undefined : { signal } : { signal, timeout: this.requestTimeoutMs };
    let appConnection: AppConnection | undefined;
    const client = new Client({ name: "joko-orchestrator", version: "0.1.0" }, {
      capabilities: { extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: [RESOURCE_MIME_TYPE] } } },
      jsonSchemaValidator: getSharedMcpJsonSchemaValidator()
    });
    const attempt = new McpInitializeAttempt();
    let connected = false;
    client.onclose = () => { void appConnection?.close(); if (connected) input.onClose(); };
    client.onerror = error => { if (connected) input.onError(error); };
    let transport: Transport;
    if (input.config.transport === "stdio") {
      const env: Record<string, string> = {
        ...getDefaultEnvironment(),
        ...(input.config.environment ?? {})
      };
      for (const binding of input.config.credentialBindings) {
        if (binding.target !== "environment") throw new Error("Stdio MCP credential binding must target an environment variable.");
        const value = input.credentials[`environment:${binding.name}`];
        if (value === undefined) throw new Error("Stdio MCP credential binding is unresolved.");
        env[binding.name] = value;
      }
      transport = new StdioClientTransport({
        command: input.config.command,
        args: [...(input.config.args ?? [])],
        env,
        ...(input.config.cwd === undefined ? {} : { cwd: input.config.cwd }),
        stderr: "pipe"
      });
    } else {
      const headers = new Headers();
      for (const binding of input.config.credentialBindings) {
        if (binding.target !== "header") throw new Error("HTTP MCP credential binding must target a header.");
        const value = input.credentials[`header:${binding.name}`];
        if (value === undefined) throw new Error("HTTP MCP credential binding is unresolved.");
        headers.set(binding.name, value);
      }
      const endpoint = new URL(input.config.endpoint);
      const nativeFetch = globalThis.fetch;
      const fetch: FetchLike = async (url, init) => {
        const target = new URL(url);
        if (target.origin !== endpoint.origin || target.username !== "" || target.password !== "" || target.hash !== "") {
          throw new Error("MCP request destination is outside its configured origin.");
        }
        input.assertCurrent?.();
        const response = await attempt.request(redirect => nativeFetch(url, { ...init, redirect }));
        // A missing endpoint or an optional GET stream is not a lost session.
        // The SDK otherwise embeds the response body in its transport error.
        if (connected && input.config.transport === "streamable_http" && init?.method === "POST"
          && (response.status === 404 || response.status === 410) && new Headers(init.headers).get("mcp-session-id")) {
          await response.body?.cancel().catch(() => undefined);
          throw new ExpiredMcpSession(response.status);
        }
        return response;
      };
      const options = { requestInit: { headers, redirect: "error" as const }, fetch };
      transport = input.config.transport === "sse"
        ? new SSEClientTransport(endpoint, options)
        : new StreamableHTTPClientTransport(endpoint, options);
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      input.assertCurrent?.();
      await Promise.race([
        client.connect(transport, { timeout: this.connectionTimeoutMs }),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("MCP connection timed out.")), this.connectionTimeoutMs);
        })
      ]);
      attempt.finish();
      connected = true;
    } catch (error) {
      const failure = attempt.failure(error);
      await transport.close().catch(() => undefined);
      await client.close().catch(() => undefined);
      throw failure;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
    if (input.config.transport === "stdio") {
      if (client.getServerCapabilities()?.resources !== undefined) {
        appConnection = new AppConnection({ id: input.config.id, transport: "stdio", runtimeGeneration: input.generation,
          borrow() {
            if (!appConnection || appConnection.isClosed) throw new Error("MCP_APP_ORIGINAL_STDIO_RUNTIME_UNAVAILABLE");
            input.assertCurrent?.();
            return appConnection;
          },
          ...(input.assertCurrent === undefined ? {} : { assertCredentialsCurrent: input.assertCurrent }) }, undefined, client);
      }
    } else {
      const headers = Object.fromEntries(input.config.credentialBindings.map(binding => [binding.name, input.credentials[`header:${binding.name}`]!]));
      appConnection = new AppConnection({ id: input.config.id, url: input.config.endpoint,
        transport: input.config.transport === "sse" ? "sse" : "http", headers,
        ...(input.assertCurrent === undefined ? {} : { assertCredentialsCurrent: input.assertCurrent }) }, undefined, client);
    }
    return {
      ...(appConnection === undefined ? {} : { appConnection }),
      async listTools(cursor, signal) {
        if (client.getServerCapabilities()?.tools === undefined) return { tools: [] };
        const result = await client.listTools(
          cursor === undefined ? undefined : { cursor },
          requestOptions(signal)
        );
        return {
          tools: result.tools,
          ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor })
        };
      },
      async callTool(name, arguments_, signal) {
        const result = await client.callTool({ name, arguments: { ...arguments_ } }, undefined, requestOptions(signal));
        if ("toolResult" in result) return { content: [{ type: "text", text: JSON.stringify(result.toolResult) }], isError: false };
        return {
          content: result.content,
          ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
          ...(result._meta === undefined ? {} : { _meta: result._meta }),
          isError: result.isError ?? false
        };
      },
      async readResource(uri, signal) {
        if (client.getServerCapabilities()?.resources === undefined) throw new Error("MCP server does not support reading result resources.");
        return client.readResource({ uri }, requestOptions(signal));
      },
      close: async () => { await appConnection?.close(); await client.close(); }
    };
  }
}

async function validateServerInput(input: McpServerInput): Promise<void> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(input.id)) throw new Error("MCP server ID is invalid.");
  nonBlank(input.displayName, "MCP display name");
  const targets = new Set<string>();
  for (const binding of input.credentialBindings) {
    if (binding.target === "header") assertHeaderName(binding.name);
    else if (binding.target === "environment") assertEnvironmentName(binding.name);
    else throw new Error("MCP credential binding target is invalid.");
    if (targets.has(`${binding.target}:${binding.name.toLowerCase()}`)) throw new Error("MCP credential binding is duplicated.");
    targets.add(`${binding.target}:${binding.name.toLowerCase()}`);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,255}$/u.test(binding.credentialReferenceId)) throw new Error("MCP credential reference is invalid.");
  }
  if (input.transport === "stdio") {
    if (input.credentialBindings.some((binding) => binding.target !== "environment")) throw new Error("Stdio MCP accepts only environment credential bindings.");
    nonBlank(input.command, "MCP command");
    if (input.command.includes("\0") || input.args?.some((arg) => arg.includes("\0"))) throw new Error("MCP command contains a null byte.");
    if (input.cwd !== undefined) await assertCanonicalDirectory(input.cwd, "MCP working directory");
    for (const [name, value] of Object.entries(input.environment ?? {})) {
      assertEnvironmentName(name);
      if (isSecretName(name) || looksSecretValue(value)) throw new Error("Secret-like MCP environment values must use credential references.");
    }
  } else {
    if (input.credentialBindings.some((binding) => binding.target !== "header")) throw new Error("HTTP MCP accepts only header credential bindings.");
    validateMcpEndpoint(input.endpoint);
    const endpoint = new URL(input.endpoint);
    if (endpoint.search) throw new Error("MCP endpoint query parameters are not allowed.");
  }
}

function validateStoredServer(value: StoredMcpServer): StoredMcpServer {
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.generation) || !/^\d+$/u.test(value.version) || !Number.isSafeInteger(value.updatedAt)) {
    throw new Error("Stored MCP server is malformed.");
  }
  // Full async filesystem checks happen when the runtime starts. Structural
  // validation still fails closed before the configuration is exposed.
  const input = value.input;
  if (!input || typeof input !== "object" || !Array.isArray(input.credentialBindings)) throw new Error("Stored MCP server input is malformed.");
  if (!(input.transport === "stdio" || input.transport === "streamable_http" || input.transport === "sse")) throw new Error("Stored MCP transport is invalid.");
  return { ...value, input: cloneServerInput(input) };
}

function cloneServerInput(input: McpServerInput): McpServerInput {
  if (input.transport === "stdio") return {
    ...input,
    args: [...(input.args ?? [])],
    environment: { ...(input.environment ?? {}) },
    credentialBindings: input.credentialBindings.map((binding) => ({ ...binding }))
  };
  return { ...input, credentialBindings: input.credentialBindings.map((binding) => ({ ...binding })) };
}

function normalizeTool(serverId: string, tool: McpListedTool): McpToolDescriptor {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(tool.name)) throw new Error("MCP tool name is incompatible with the Pi bridge.");
  if (!isPlainObject(tool.inputSchema)) throw new Error("MCP tool input schema is invalid.");
  assertBoundedJson(tool.inputSchema, 1024 * 1024, "MCP tool schema");
  if (tool.outputSchema !== undefined) {
    if (!isPlainObject(tool.outputSchema) || tool.outputSchema["type"] !== "object") {
      throw new Error("MCP tool output schema is invalid.");
    }
    assertBoundedJson(tool.outputSchema, 1024 * 1024, "MCP tool output schema");
  }
  const audioResultMapping = audioResultMappingFromMeta(tool._meta);
  const appResourceUri = uiToolUri(tool);
  return {
    serverId,
    name: tool.name,
    description: tool.description ?? tool.name,
    inputSchema: tool.inputSchema,
    ...(toolVisibleTo(tool, "model") ? {} : { modelVisible: false }),
    ...(appResourceUri === undefined ? {} : { appResourceUri }),
    ...(tool.title === undefined ? {} : { appTitle: tool.title }),
    ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
    ...(audioResultMapping === undefined ? {} : { audioResultMapping }),
    requiresPermission: audioResultMapping !== undefined && mcpAudioResultMappingUsesNetwork(audioResultMapping)
      || tool.annotations?.readOnlyHint !== true || tool.annotations.destructiveHint === true
  };
}

async function discoverAllTools(
  connection: Pick<McpClientConnection, "listTools">,
  serverId: string,
  policy: McpToolDiscoveryPolicy,
  assertCurrent?: () => void
): Promise<readonly McpToolDescriptor[]> {
  const controller = new AbortController();
  const timeoutError = new McpToolDiscoveryError("timed_out", "MCP tool discovery timed out.");
  const timer = setTimeout(() => controller.abort(timeoutError), policy.timeoutMs);
  timer.unref?.();
  const tools: McpToolDescriptor[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pageCount = 0;
  let catalogBytes = 2;
  try {
    for (;;) {
      assertCurrent?.();
      throwIfDiscoveryAborted(controller.signal);
      if (pageCount >= policy.maximumPages) {
        throw new McpToolDiscoveryError("page_limit", "MCP tool discovery exceeded the page limit.");
      }
      let page: McpToolListPage;
      try {
        page = await connection.listTools(cursor, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) throwDiscoveryAbortReason(controller.signal);
        throw error;
      }
      throwIfDiscoveryAborted(controller.signal);
      pageCount += 1;
      if (!isPlainObject(page) || !Array.isArray(page.tools)) {
        throw new McpToolDiscoveryError("invalid_page", "MCP tool discovery returned an invalid page.");
      }
      for (const candidate of page.tools) {
        if (tools.length >= policy.maximumTools) {
          throw new McpToolDiscoveryError("tool_limit", "MCP tool discovery exceeded the tool limit.");
        }
        const tool = normalizeTool(serverId, candidate);
        const serialized = boundedJson(tool, "MCP tool descriptor");
        const nextBytes = catalogBytes + (tools.length === 0 ? 0 : 1) + Buffer.byteLength(serialized, "utf8");
        if (nextBytes > policy.maximumBytes) {
          throw new McpToolDiscoveryError("catalog_too_large", "MCP tool discovery exceeded the catalog size limit.");
        }
        catalogBytes = nextBytes;
        tools.push(tool);
      }
      const nextCursor = page.nextCursor;
      if (nextCursor === undefined) return tools;
      if (typeof nextCursor !== "string" || nextCursor.length === 0 || Buffer.byteLength(nextCursor, "utf8") > 4_096) {
        throw new McpToolDiscoveryError("invalid_page", "MCP tool discovery returned an invalid cursor.");
      }
      if (seenCursors.has(nextCursor)) {
        throw new McpToolDiscoveryError("pagination_cycle", "MCP tool discovery returned a repeated cursor.");
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
  } finally {
    clearTimeout(timer);
  }
}

function appToolCatalogDigest(tools: readonly McpToolDescriptor[]): string {
  return operationBodyHash([...tools].sort((left, right) => left.name.localeCompare(right.name, "en")));
}

function throwIfDiscoveryAborted(signal: AbortSignal): void {
  if (signal.aborted) throwDiscoveryAbortReason(signal);
}

function throwDiscoveryAbortReason(signal: AbortSignal): never {
  if (signal.reason instanceof McpToolDiscoveryError) throw signal.reason;
  throw new McpToolDiscoveryError("aborted", "MCP tool discovery was aborted.");
}

function validateToolDiscoveryPolicy(policy: McpToolDiscoveryPolicy): void {
  for (const [name, value] of Object.entries(policy)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`MCP tool discovery ${name} is invalid.`);
  }
}

function boundedJson(value: unknown, label: string): string {
  let serialized: string | undefined;
  try { serialized = JSON.stringify(value); } catch { throw new Error(`${label} is not JSON serializable.`); }
  if (serialized === undefined) throw new Error(`${label} is not JSON serializable.`);
  return serialized;
}

function duplicateToolName(tools: readonly McpToolDescriptor[]): string | undefined {
  const names = new Set<string>();
  for (const tool of tools) {
    if (names.has(tool.name)) return tool.name;
    names.add(tool.name);
  }
  return undefined;
}

async function assertCanonicalDirectory(path: string, label: string): Promise<void> {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error(`${label} must be a normalized absolute path.`);
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${label} must be a regular directory.`);
  const canonical = await realpath(path);
  if (!samePath(canonical, path)) throw new Error(`${label} contains a path alias or junction.`);
}

export function assertHeaderName(name: string): void {
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)) throw new Error("MCP credential header name is invalid.");
  if (["host", "content-length", "connection", "transfer-encoding", "mcp-session-id"].includes(name.toLowerCase())) {
    throw new Error("MCP credential binding targets a reserved header.");
  }
}

function assertEnvironmentName(name: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) throw new Error("MCP environment variable name is invalid.");
}

function isSecretName(name: string): boolean {
  return /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE)/iu.test(name);
}

function looksSecretValue(value: string): boolean {
  return value.length > 80 && /^[A-Za-z0-9_+/=-]+$/u.test(value);
}

export function mcpStdioArgumentsContainCredential(args: readonly string[]): boolean {
  return args.some((arg) => /^--?(?:(?:access|refresh|bearer|auth)[_-]?token|token|api[_-]?key|client[_-]?secret|authorization|password|secret|cookie|credential)(?:$|[=:])/iu.test(arg.trim())
    || redactSecrets(arg) !== arg);
}

function unsafeStdioArguments(input: McpServerInput): boolean {
  return input.transport === "stdio" && mcpStdioArgumentsContainCredential(input.args ?? []);
}

function safeEndpointDisplay(raw: string): string {
  const url = new URL(raw);
  return `${url.protocol}//${url.host}${url.pathname}`;
}

function bearerToken(authorization: string | undefined): string {
  if (authorization === undefined || !authorization.startsWith("Bearer ")) throw new Error("MCP bridge authorization is required.");
  const token = authorization.slice(7);
  if (!/^[A-Za-z0-9_-]{32,256}$/u.test(token)) throw new Error("MCP bridge authorization is invalid.");
  return token;
}

function boundedBridgeIdentity(value: string): boolean {
  return value.length >= 1 && value.length <= 1_024 && !value.includes("\u0000");
}

function boundedBridgeRequestId(value: string): boolean {
  return value.length >= 1 && value.length <= 1_024 && !value.includes("\u0000") && !/[\r\n]/u.test(value);
}

function bridgeGrantAuthorityDigest(input: {
  readonly expectedPiGeneration?: number;
  readonly productScope?: BridgeGrant["productScope"];
  readonly workerReferenceScope?: string | undefined;
  readonly serverGenerations: ReadonlyMap<string, number>;
  readonly tools: readonly PiMcpToolDescriptor[];
  readonly appToolCatalogs: ReadonlyMap<string, AppToolCatalog>;
  readonly audioResultMappings: ReadonlyMap<string, McpAudioResultMapping>;
  readonly nativeAuth?: BridgeGrant["nativeAuth"];
}): Buffer {
  const hash = operationBodyHash({
    format: 1,
    ...(input.expectedPiGeneration === undefined ? {} : { expectedPiGeneration: input.expectedPiGeneration }),
    ...(input.productScope === undefined ? {} : { productScope: input.productScope }),
    ...(input.workerReferenceScope === undefined ? {} : { workerReferenceScope: input.workerReferenceScope }),
    serverGenerations: [...input.serverGenerations]
      .sort(([left], [right]) => left.localeCompare(right, "en"))
      .map(([serverId, generation]) => ({ serverId, generation })),
    tools: input.tools.map((tool) => ({
      serverId: tool.serverId,
      name: tool.name,
      ...(tool.runtimeName === undefined ? {} : { runtimeName: tool.runtimeName }),
      policySubject: tool.policySubject,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
      requiresPermission: tool.requiresPermission,
      ...(tool.requiresNativeRoot ? { requiresNativeRoot: true } : {}),
      ...(tool.nativeRootActions ? { nativeRootActions: tool.nativeRootActions } : {}),
      ...(tool.nativeRootRemoteSessionActions ? { nativeRootRemoteSessionActions: tool.nativeRootRemoteSessionActions } : {}),
      ...(tool.alwaysLoad ? { alwaysLoad: true } : {})
    })),
    audioResultMappings: [...input.audioResultMappings]
      .sort(([left], [right]) => left.localeCompare(right, "en"))
      .map(([tool, mapping]) => ({ tool, mapping })),
    ...(input.appToolCatalogs.size === 0 ? {} : { appToolCatalogs: [...input.appToolCatalogs]
      .sort(([left], [right]) => left.localeCompare(right, "en"))
      .map(([serverId, catalog]) => ({ serverId, digest: catalog.digest })) }),
    ...(input.nativeAuth === undefined ? {} : {
      nativeAuth: {
        catalogGeneration: input.nativeAuth.catalogGeneration,
        providerIds: [...input.nativeAuth.providerIds].sort((left, right) => left.localeCompare(right, "en")),
        authenticatedProviderIds: [...input.nativeAuth.authenticatedProviderIds]
          .sort((left, right) => left.localeCompare(right, "en"))
      }
    })
  });
  return Buffer.from(hash.slice("sha256:".length), "hex");
}

function audioResultMappingKey(serverId: string, toolName: string): string {
  return `${serverId}\u0000${toolName}`;
}

function bridgeRequestIdentity(grantDigest: Uint8Array, requestId: string): string {
  return createHash("sha256")
    .update("joko.mcp-bridge.request.v1\u0000", "utf8")
    .update(grantDigest)
    .update("\u0000", "utf8")
    .update(requestId, "utf8")
    .digest("hex");
}

function bridgeEffectIdentity(requestIdentity: string, requestBodyHash: string): string {
  return createHash("sha256")
    .update("joko.mcp-bridge.effect.v1\u0000", "utf8")
    .update(requestIdentity, "utf8")
    .update("\u0000", "utf8")
    .update(requestBodyHash, "utf8")
    .digest("hex");
}

function normalizedProviderIds(values: readonly string[], label: string): Set<string> {
  if (!Array.isArray(values)) throw new Error(`${label} is invalid.`);
  const normalized = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value) || normalized.has(value)) {
      throw new Error(`${label} is invalid.`);
    }
    normalized.add(value);
  }
  return normalized;
}

function isLeaseUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function nativeAuthGenerationConflict(error: unknown): boolean {
  return error !== null && typeof error === "object"
    && (error as { readonly code?: unknown }).code === "STALE_PROVIDER_AUTH_GENERATION";
}

function digestToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

class McpArtifactUnavailableError extends Error {
  readonly code = "artifact_unavailable" as const;

  constructor(options?: ErrorOptions) {
    super("MCP tool result could not be materialized as an Artifact.", options);
    this.name = "McpArtifactUnavailableError";
  }
}

class McpInvalidResultError extends Error {
  readonly code = "invalid_result" as const;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "McpInvalidResultError";
  }
}

function normalizeMcpResult(
  value: unknown,
  redact: (value: string) => string,
  label: string,
  computerResult: boolean
): NormalizedMcpResult {
  let rawJson: string | undefined;
  try {
    rawJson = JSON.stringify(value);
  } catch (error) {
    throw new McpInvalidResultError(`${label} is not JSON serializable.`, { cause: error });
  }
  if (rawJson === undefined) throw new McpInvalidResultError(`${label} is not JSON serializable.`);
  const raw = JSON.parse(rawJson) as unknown;
  const parsed = redactJsonValue(raw, redact);
  if (!isPlainObject(parsed) || !Array.isArray(parsed["content"]) || typeof parsed["isError"] !== "boolean") {
    throw new McpInvalidResultError(`${label} has an invalid envelope.`);
  }
  const structuredContent = parsed["structuredContent"];
  if (structuredContent !== undefined && !isPlainObject(structuredContent)) {
    throw new McpInvalidResultError(`${label} structured content must be a JSON object.`);
  }
  const rawContent = computerResult && isPlainObject(raw) && Array.isArray(raw["content"]) ? raw["content"] : undefined;
  const result: McpCallResult = {
    content: rawContent === undefined ? parsed["content"] : parsed["content"].map((part, index) => {
      const original: unknown = rawContent[index];
      return isPlainObject(part) && part["type"] === "text" && typeof part["text"] === "string"
        && isPlainObject(original) && typeof original["text"] === "string"
        ? { ...part, text: restoreComputerObservationAliases(original["text"], part["text"], redact) } : part;
    }),
    ...(structuredContent === undefined ? {} : { structuredContent }),
    isError: parsed["isError"]
  };
  return { value: result, bytes: Buffer.from(JSON.stringify(result), "utf8") };
}

function redactJsonValue(value: unknown, redact: (value: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, redact));
  if (!isPlainObject(value)) return value;
  const redacted = Object.create(null) as Record<string, unknown>;
  for (const [rawKey, item] of Object.entries(value)) {
    const baseKey = redact(rawKey);
    let key = baseKey;
    for (let suffix = 2; Object.prototype.hasOwnProperty.call(redacted, key); suffix += 1) {
      key = `${baseKey}#${suffix}`;
    }
    redacted[key] = redactJsonValue(item, redact);
  }
  return redacted;
}

function restoreComputerObservationAliases(original: string, redacted: string, redact: (value: string) => string): string {
  // These aliases identify elements in the exact local snapshot. The driver token
  // stays in the provider, and the generic secret redactor still covers every other field.
  const read = (text: string) => {
    let result: unknown;
    try { result = JSON.parse(text); } catch { return undefined; }
    if (!isPlainObject(result) || result["ok"] !== true) return undefined;
    const observation = result["tool"] === "get_window_state" ? result : result["observation"];
    if (!isPlainObject(observation) || observation["ok"] !== true || !isPlainObject(observation["data"])) return undefined;
    const id = observation["snapshot_id"], elements = observation["data"]["elements"];
    return typeof id === "string" && Array.isArray(elements) ? { result, id, elements: elements as unknown[] } : undefined;
  };
  const before = read(original), after = read(redacted);
  if (!before || !after || before.id !== after.id || !/^ws-[a-z0-9]+-[a-z0-9_-]{1,20}$/u.test(before.id)) return redacted;
  let restored = false;
  for (const [index, element] of before.elements.entries()) {
    const alias = isPlainObject(element) ? element["element_token"] : undefined;
    const safe: unknown = after.elements[index];
    if (typeof alias === "string" && alias.startsWith(`${before.id}:`) && /^\d{1,4}$/u.test(alias.slice(before.id.length + 1))
      && redact(alias) === alias && isPlainObject(safe) && safe["element_token"] === "[REDACTED]") {
      after.elements[index] = { ...safe, element_token: alias };
      restored = true;
    }
  }
  return restored ? JSON.stringify(after.result) : redacted;
}

function bridgeResultPreview(
  content: readonly unknown[],
  completeOutput: BlobRef,
  completeByteLength: number
): readonly unknown[] {
  const preview: unknown[] = [{
    type: "text",
    text: `[Complete MCP result stored as Artifact ${completeOutput.id} (${completeByteLength} bytes).]`
  }];
  let used = jsonByteLength(preview);
  let omitted = 0;
  for (const part of content) {
    const partBytes = jsonByteLength(part);
    if (used + partBytes <= MCP_BRIDGE_PREVIEW_MAXIMUM_BYTES) {
      preview.push(part);
      used += partBytes;
      continue;
    }
    if (isPlainObject(part) && part["type"] === "text" && typeof part["text"] === "string") {
      const remaining = Math.max(0, MCP_BRIDGE_PREVIEW_MAXIMUM_BYTES - used - 256);
      const text = utf8Prefix(part["text"], remaining);
      if (text !== "") {
        const projected = { ...part, text: `${text}\n[continued in complete Artifact]` };
        preview.push(projected);
        used += jsonByteLength(projected);
      }
    }
    omitted += 1;
  }
  if (omitted > 0) preview.push({ type: "text", text: `[${omitted} MCP content part(s) continued in complete Artifact.]` });
  return preview;
}

function utf8Prefix(value: string, maximumBytes: number): string {
  if (maximumBytes <= 0) return "";
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maximumBytes) return value;
  let end = maximumBytes;
  while (end > 0 && (bytes[end] ?? 0) >= 0x80 && (bytes[end] ?? 0) < 0xc0) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

function publicBlobRef(value: BlobRef): BlobRef {
  return {
    id: value.id,
    sha256: value.sha256,
    byteLength: value.byteLength,
    mimeType: value.mimeType,
    ...(value.fileName === undefined ? {} : { fileName: value.fileName })
  };
}

function normalizeBridgeToolImageOutputs(
  value: readonly BridgeToolImageOutput[] | undefined,
  maximumBlobBytes: number,
  redact: (value: string) => string
): readonly BridgeToolImageOutput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) {
    throw new McpInvalidResultError("Bridge Tool image output list is invalid.");
  }
  return value.map((image) => {
    if (image === null || typeof image !== "object") {
      throw new McpInvalidResultError("Bridge Tool image output is invalid.");
    }
    const blob = image.blob;
    if (blob === null || typeof blob !== "object"
      || typeof blob.id !== "string" || blob.id.length === 0
      || Buffer.byteLength(blob.id, "utf8") > 512 || /[\u0000-\u001f\u007f]/u.test(blob.id)
      || typeof blob.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(blob.sha256)
      || typeof blob.byteLength !== "number" || !Number.isSafeInteger(blob.byteLength)
      || blob.byteLength < 1 || blob.byteLength > maximumBlobBytes
      || typeof blob.mimeType !== "string"
      || !/^image\/(?:png|jpeg|gif|webp)$/u.test(blob.mimeType)
      || (blob.fileName !== undefined && (
        typeof blob.fileName !== "string"
        || blob.fileName.length === 0
        || Buffer.byteLength(blob.fileName, "utf8") > 512
        || /[\u0000-\u001f\u007f]/u.test(blob.fileName)
      ))) {
      throw new McpInvalidResultError("Bridge Tool image Blob identity is invalid.");
    }
    if (image.alt !== undefined && (
      typeof image.alt !== "string"
      || Buffer.byteLength(image.alt, "utf8") > 4_096
    )) {
      throw new McpInvalidResultError("Bridge Tool image alternative text is invalid.");
    }
    const fileName = blob.fileName === undefined ? undefined : redact(blob.fileName);
    const alt = image.alt === undefined ? undefined : redact(image.alt);
    if ((fileName !== undefined && (
      fileName.length === 0
      || Buffer.byteLength(fileName, "utf8") > 512
      || /[\u0000-\u001f\u007f]/u.test(fileName)
    )) || (alt !== undefined && Buffer.byteLength(alt, "utf8") > 4_096)) {
      throw new McpInvalidResultError("Bridge Tool image output is invalid after redaction.");
    }
    const safeBlob: BlobRef = {
      id: blob.id,
      sha256: blob.sha256,
      byteLength: blob.byteLength,
      mimeType: blob.mimeType,
      ...(fileName === undefined ? {} : { fileName })
    };
    return {
      blob: safeBlob,
      ...(alt === undefined ? {} : { alt })
    };
  });
}

function normalizeBridgeToolArtifactOutputs(
  value: readonly BridgeToolArtifactOutput[] | undefined,
  maximumBlobBytes: number,
  redact: (value: string) => string
): readonly BridgeToolArtifactOutput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) {
    throw new McpInvalidResultError("Bridge Tool Artifact output list is invalid.");
  }
  return value.map((artifact) => {
    if (artifact === null || typeof artifact !== "object" || artifact.blob === null ||
        typeof artifact.blob !== "object") {
      throw new McpInvalidResultError("Bridge Tool Artifact output is invalid.");
    }
    const blob = artifact.blob;
    if (typeof blob.id !== "string" || blob.id.length === 0 ||
        Buffer.byteLength(blob.id, "utf8") > 512 || /[\u0000-\u001f\u007f]/u.test(blob.id) ||
        typeof blob.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(blob.sha256) ||
        typeof blob.byteLength !== "number" || !Number.isSafeInteger(blob.byteLength) ||
        blob.byteLength < 1 || blob.byteLength > maximumBlobBytes ||
        typeof blob.mimeType !== "string" || !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/u.test(blob.mimeType) ||
        (blob.fileName !== undefined && (typeof blob.fileName !== "string" ||
          blob.fileName.length === 0 || Buffer.byteLength(blob.fileName, "utf8") > 512 ||
          /[\u0000-\u001f\u007f]/u.test(blob.fileName))) ||
        typeof artifact.label !== "string" || artifact.label.length === 0 ||
        Buffer.byteLength(artifact.label, "utf8") > 4_096 ||
        /[\u0000-\u001f\u007f]/u.test(artifact.label)) {
      throw new McpInvalidResultError("Bridge Tool Artifact identity is invalid.");
    }
    const fileName = blob.fileName === undefined ? undefined : redact(blob.fileName);
    const label = redact(artifact.label);
    if (label.length === 0 || Buffer.byteLength(label, "utf8") > 4_096 ||
        /[\u0000-\u001f\u007f]/u.test(label) ||
        (fileName !== undefined && (fileName.length === 0 ||
          Buffer.byteLength(fileName, "utf8") > 512 || /[\u0000-\u001f\u007f]/u.test(fileName)))) {
      throw new McpInvalidResultError("Bridge Tool Artifact output is invalid after redaction.");
    }
    return { blob: { id: blob.id, sha256: blob.sha256, byteLength: blob.byteLength,
      mimeType: blob.mimeType, ...(fileName === undefined ? {} : { fileName }) }, label };
  });
}

function artifactNamePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 80) || "mcp";
}

function jsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new McpInvalidResultError("MCP bridge value is not JSON serializable.");
  return Buffer.byteLength(serialized, "utf8");
}

function assertBridgeResponseWithinBudget(value: McpBridgeCallResult): void {
  if (jsonByteLength(value) > MCP_BRIDGE_RESPONSE_MAXIMUM_BYTES) {
    throw new McpInvalidResultError("MCP bridge response exceeded its bounded wire envelope.");
  }
}

function mcpBridgeErrorCode(error: unknown): McpBridgeErrorCode | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return code === "resource_exhausted" || code === "artifact_unavailable" || code === "invalid_result" ? code : undefined;
}

function assertBoundedJson(value: unknown, maximumBytes: number, label: string): void {
  let json: string | undefined;
  try { json = JSON.stringify(value); } catch { throw new Error(`${label} is not JSON serializable.`); }
  if (json === undefined || Buffer.byteLength(json, "utf8") > maximumBytes) throw new Error(`${label} exceeds its size limit.`);
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function nonBlank(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "" || normalized.includes("\0")) throw new Error(`${label} must not be blank.`);
  return normalized;
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
