import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CLAUDE_AGENT_SDK_CLI_VERSION } from "./cli-version.js";
import { ClaudeUsageReadFailure } from "./account-usage.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createProductMcpModelServers, type ClaudeSdkMcpModelServer } from "./mcp-model-server.js";
export type { ClaudeSdkMcpModelServer } from "./mcp-model-server.js";
import { ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { TargetDescriptor } from "@joko/core";
import { SessionSdkOwner } from "./session-sdk-owner.js";
import {
  DurableProcessOwner,
  type DurableProcessLease,
  type DurableProcessOwnerOptions,
  type DurableProcessUsage
} from "@joko/runtime-governance";
import { z } from "zod";
import {
  ClaudeFreshContextOwner,
  type ClaudeFreshContextBindingLookup,
  type ClaudeFreshContextIdentity,
  type ClaudeFreshContextSnapshot,
  type ClaudeFreshContextSource
} from "./fresh-context-owner.js";
import type { ClaudeMcpCallResult, ClaudeMcpTool } from "./mcp-bridge.js";
import { locateClaudeNativeRuntime } from "./native-runtime-locator.js";
import { repairClaudeTranscriptRows } from "./transcript-tool-ids.js";
import {
  CLAUDE_SESSION_STORE_LIMITS,
  createClaudeDurableSessionStore,
  createClaudeSessionStoreAuthority,
  type ClaudeDurableSessionStore,
  type ClaudeSessionStoreAuthority,
  type ClaudeSessionStoreOperationAccess,
  type ClaudeSessionStoreOperationSnapshot,
  type ClaudeSessionStoreSessionAccess
} from "./claude-session-store.js";

export const CLAUDE_AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
export const CLAUDE_AGENT_SDK_VERSION = "0.3.321";
export { CLAUDE_AGENT_SDK_CLI_VERSION };
export const CLAUDE_MANAGED_AGENT_SERVER = "joko_managed_subagent";
export const CLAUDE_MANAGED_AGENT_TOOL = "delegate";
export const CLAUDE_MANAGED_AGENT_TOOL_NAME = `mcp__${CLAUDE_MANAGED_AGENT_SERVER}__${CLAUDE_MANAGED_AGENT_TOOL}`;
const MAXIMUM_MANAGED_AGENT_RESULT_BYTES = 64 * 1024;

export type ClaudeSdkPermissionMode =
  | "default"
  | "acceptEdits"
  | "bypassPermissions"
  | "plan"
  | "dontAsk"
  | "auto";

export type ClaudePermissionUpdate =
  | {
      readonly type: "addRules" | "replaceRules" | "removeRules";
      readonly rules: {
        readonly toolName: string;
        readonly ruleContent?: string;
      }[];
      readonly behavior: "allow" | "deny" | "ask";
      readonly destination: "userSettings" | "projectSettings" | "localSettings" | "session" | "cliArg";
    }
  | {
      readonly type: "setMode";
      readonly mode: ClaudeSdkPermissionMode;
      readonly destination: "userSettings" | "projectSettings" | "localSettings" | "session" | "cliArg";
    }
  | {
      readonly type: "addDirectories" | "removeDirectories";
      readonly directories: string[];
      readonly destination: "userSettings" | "projectSettings" | "localSettings" | "session" | "cliArg";
    };

export type ClaudePermissionResult =
  | {
      readonly behavior: "allow";
      readonly updatedInput: Record<string, unknown>;
      readonly updatedPermissions?: ClaudePermissionUpdate[];
    }
  | {
      readonly behavior: "deny";
      readonly message: string;
      readonly interrupt?: boolean;
    };

export interface ClaudeCanUseToolOptions {
  readonly signal: AbortSignal;
  readonly suggestions?: readonly ClaudePermissionUpdate[];
  readonly blockedPath?: string;
  readonly decisionReason?: string;
  readonly title?: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly toolUseID: string;
  readonly agentID?: string;
  readonly requestId: string;
}

export type ClaudeSdkHookEvent = NativeHookEvent;
export type ClaudeSdkHookInput = NativeHookInput;
export type ClaudeSdkHookOutput = NativeHookJSONOutput;
export type ClaudeSdkHooks = Partial<Record<NativeHookEvent, NativeHookCallbackMatcher[]>>;

export interface ClaudeSdkAgentDefinition {
  readonly description: string;
  readonly prompt: string;
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly model?: string;
  readonly skills?: readonly string[];
  readonly effort?: "low" | "medium" | "high" | "xhigh" | "max" | number;
  readonly permissionMode?: ClaudeSdkPermissionMode;
}

export interface ClaudeSdkManagedAgentInput {
  readonly description: string;
  readonly prompt: string;
  readonly subagent_type?: string;
  readonly model?: string;
  readonly run_in_background?: boolean;
  readonly name?: string;
  readonly team_name?: string;
  readonly mode?: string;
  readonly isolation?: "worktree" | "remote";
  readonly cwd?: string;
}

export interface ClaudeSdkManagedAgentResult {
  readonly text: string;
  readonly isError?: boolean;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
}

export type ClaudeSdkManagedAgentTool = (
  input: ClaudeSdkManagedAgentInput,
  options: { readonly toolUseId: string; readonly signal: AbortSignal }
) => Promise<ClaudeSdkManagedAgentResult>;

export interface ClaudeSdkMcpTool extends ClaudeMcpTool {
  readonly call: (
    arguments_: Readonly<Record<string, unknown>>,
    options: { readonly toolUseId: string; readonly signal: AbortSignal }
  ) => Promise<ClaudeMcpCallResult>;
}

export interface ClaudeSdkOAuthTokenOptions {
  readonly signal: AbortSignal;
  readonly onDecline?: () => void;
}

export type ClaudeSdkOAuthTokenProvider = (
  options: ClaudeSdkOAuthTokenOptions
) => Promise<string | null>;

/** Control-node callback carried by an exact message and omitted from JSON frames. */
export const claudeInputDispatchFence = Symbol("claudeInputDispatchFence");

export interface ClaudeSdkUserMessage {
  readonly [claudeInputDispatchFence]?: () => void;
  readonly type: "user";
  readonly message: {
    readonly role: "user";
    readonly content: string | readonly Readonly<Record<string, unknown>>[];
  };
  readonly parent_tool_use_id: null;
  readonly origin:
    | { readonly kind: "human" }
    | {
        readonly kind: "peer";
        readonly from: string;
        readonly fromMode?: "bypass" | "prompting";
        readonly senderTaskId?: string;
        readonly body?: string;
      }
    | { readonly kind: "task-notification" };
  readonly uuid: string;
}

export interface ClaudeSdkModelInfo {
  readonly value: string;
  readonly resolvedModel?: string;
  readonly displayName: string;
  readonly description: string;
  readonly supportsEffort?: boolean;
  readonly supportedEffortLevels?: readonly ("low" | "medium" | "high" | "xhigh" | "max")[];
  readonly supportsAdaptiveThinking?: boolean;
  readonly supportsFastMode?: boolean;
}

export interface ClaudeSdkAccountInfo {
  readonly email?: string;
  readonly organization?: string;
  readonly subscriptionType?: string;
  readonly tokenSource?: string;
  readonly apiKeySource?: string;
  readonly apiProvider?: string;
}

export interface ClaudeSdkInitializationResult {
  readonly models: readonly ClaudeSdkModelInfo[];
  readonly account: ClaudeSdkAccountInfo;
  readonly commands?: readonly Readonly<Record<string, unknown>>[];
  /** Native initialize acknowledgement for the exact plugins supplied at launch. */
  readonly plugins_applied?: boolean;
  readonly fast_mode_state?: string;
  readonly fast_mode_disabled_reason?: string;
}

export interface ClaudeSdkQuery extends AsyncIterable<unknown> {
  interrupt(): Promise<{ readonly still_queued?: readonly string[] } | undefined>;
  stopTask(taskId: string): Promise<void>;
  setPermissionMode(mode: ClaudeSdkPermissionMode): Promise<void>;
  setModel(model?: string): Promise<void>;
  applyFlagSettings(settings: {
    readonly effortLevel?: "low" | "medium" | "high" | "xhigh" | "max" | null;
    readonly fastMode?: boolean | null;
    readonly autoCompactWindow?: number | null;
    readonly permissions?: {
      readonly additionalDirectories?: readonly string[];
    } | null;
  }): Promise<void>;
  initializationResult(): Promise<ClaudeSdkInitializationResult>;
  supportedModels(): Promise<readonly ClaudeSdkModelInfo[]>;
  accountInfo(): Promise<ClaudeSdkAccountInfo>;
  close(): void;
}

export interface ClaudeSdkQueryOptions {
  readonly abortController: AbortController;
  readonly additionalDirectories: readonly string[];
  readonly allowDangerouslySkipPermissions: boolean;
  readonly agent?: string;
  readonly agents?: Readonly<Record<string, ClaudeSdkAgentDefinition>>;
  readonly canUseTool: (
    toolName: string,
    input: Readonly<Record<string, unknown>>,
    options: ClaudeCanUseToolOptions
  ) => Promise<ClaudePermissionResult>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly extraArgs?: Readonly<Record<string, string | null>>;
  readonly getOAuthToken?: ClaudeSdkOAuthTokenProvider;
  readonly effort?: "low" | "medium" | "high" | "xhigh" | "max";
  readonly forwardSubagentText?: boolean;
  readonly hooks?: ClaudeSdkHooks;
  /** Adapter-private Agent/Task replacement. SDK runtimes own the in-process
   * MCP transport so local and remote Queries preserve the same callback. */
  readonly managedAgentTool?: ClaudeSdkManagedAgentTool;
  /** A Query-frozen, product-authorized catalog; never sourced from native settings. */
  readonly mcpTools?: readonly ClaudeSdkMcpTool[];
  readonly mcpModels?: readonly ClaudeSdkMcpModelServer[];
  readonly includePartialMessages: true;
  readonly disallowedTools?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, never>>;
  readonly model?: string;
  readonly pathToClaudeCodeExecutable?: string;
  readonly permissionMode: ClaudeSdkPermissionMode;
  readonly persistSession: boolean;
  readonly resume?: string;
  /** Exact adopted Store Session authority for this Query. */
  readonly sessionStoreAccess?: ClaudeSessionStoreSessionAccess;
  /** Content-free, exact adopted context authority for the native input fence. */
  readonly freshContextClaim?: ClaudeFreshContextSnapshot;
  readonly sessionId?: string;
  readonly settings?: Exclude<NativeOptions["settings"], string>;
  readonly settingSources: readonly ("user" | "project" | "local")[];
  readonly skills?: readonly string[];
  readonly strictMcpConfig?: true;
  readonly plugins?: readonly { readonly type: "local"; readonly path: string }[];
  readonly systemPrompt: {
    readonly type: "preset";
    readonly preset: "claude_code";
    readonly append?: string;
  };
  readonly title?: string;
  readonly tools: readonly string[] | { readonly type: "preset"; readonly preset: "claude_code" };
}

export interface ClaudeSdkQueryParams {
  readonly prompt: AsyncIterable<ClaudeSdkUserMessage>;
  readonly options: ClaudeSdkQueryOptions;
}

export interface ClaudeSdkSessionInfo {
  readonly sessionId: string;
  readonly summary: string;
  readonly lastModified: number;
  readonly customTitle?: string;
  readonly cwd?: string;
}

export interface ClaudeSdkListSessionsOptions {
  readonly dir: string;
  readonly limit: number;
  readonly offset: number;
  readonly includeWorktrees: false;
  readonly includeProgrammatic: true;
}

export interface ClaudeSdkGetSessionMessagesOptions {
  readonly dir: string;
  readonly signal?: AbortSignal;
  readonly limit: number;
  readonly offset: number;
  readonly includeSystemMessages: true;
}

export interface ClaudeSdkSessionMessage {
  readonly type: "user" | "assistant" | "system";
  readonly uuid: string;
  readonly session_id: string;
  readonly message: unknown;
  readonly parent_tool_use_id: string | null;
  readonly parent_agent_id: string | null;
}

export interface ClaudeSdkProbeInput {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly getOAuthToken?: ClaudeSdkOAuthTokenProvider;
  readonly pathToClaudeCodeExecutable?: string;
  readonly settings: Exclude<NativeOptions["settings"], string>;
  readonly settingSources: readonly ("user" | "project" | "local")[];
  readonly initializationTimeoutMs: number;
}

export interface ClaudeSdkProbe {
  readonly installed: boolean;
  readonly packageVersion: string;
  readonly initialization?: ClaudeSdkInitializationResult;
  readonly cliVersion?: string;
  readonly apiKeySource?: string;
  readonly diagnostic?: string;
}

export interface ClaudeSdkAccountUsageInput {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly getOAuthToken: ClaudeSdkOAuthTokenProvider;
  readonly pathToClaudeCodeExecutable?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
}

export interface ClaudeSdkAccountUsage {
  readonly rateLimitsAvailable: boolean;
  readonly rateLimits: unknown;
  readonly subscriptionType?: string;
}

/** Lifecycle operations run at the durable Owner, which may live on the selected remote route. */
export interface ClaudeSdkFreshContextRuntime {
  reserve(identity: ClaudeFreshContextIdentity): ClaudeFreshContextSnapshot | Promise<ClaudeFreshContextSnapshot>;
  getForBinding(input: ClaudeFreshContextBindingLookup): ClaudeFreshContextSnapshot | undefined | Promise<ClaudeFreshContextSnapshot | undefined>;
  getForOperation(operationId: string): ClaudeFreshContextSnapshot | undefined | Promise<ClaudeFreshContextSnapshot | undefined>;
  claim(input: ClaudeFreshContextBindingLookup, proof: { readonly retirementConfirmed: true }): ClaudeFreshContextSnapshot | Promise<ClaudeFreshContextSnapshot>;
  recover(identity: ClaudeFreshContextIdentity, proof: { readonly retirementConfirmed: true }): ClaudeFreshContextSnapshot | Promise<ClaudeFreshContextSnapshot>;
  hasPendingSource(input: ClaudeFreshContextSource): boolean | Promise<boolean>;
  markSourceRetired(input: ClaudeFreshContextSource): void | Promise<void>;
  adopt(identity: ClaudeFreshContextIdentity, proof: { readonly retirementConfirmed: true }): ClaudeFreshContextSnapshot | Promise<ClaudeFreshContextSnapshot>;
  cleanup(identity: ClaudeFreshContextIdentity, proof: { readonly retirementConfirmed: true }): ClaudeFreshContextSnapshot | Promise<ClaudeFreshContextSnapshot>;
  deleteEmptyBinding(input: ClaudeFreshContextBindingLookup, proof: { readonly retirementConfirmed: true }): ClaudeFreshContextSnapshot | Promise<ClaudeFreshContextSnapshot>;
  /** Only local gates call this synchronously; a remote manager owns its own SDK iterator fence. */
  markDispatching?(claim: ClaudeFreshContextSnapshot): ClaudeFreshContextSnapshot;
}

export interface ClaudeSdkRuntime {
  readonly packageVersion: string;
  readonly fencesRemoteInputDispatch?: boolean;
  /** Exact CLI version declared by this runtime's bundled executable. Callers
   * may trust it only when they did not supply an executable override. */
  readonly bundledCliVersion?: string;
  /** True only when this runtime can create and subsequently resume a fork in
   * a different canonical workspace. The fixed runtime sets this only when its
   * durable SessionStore and exact process-owner generation are configured. */
  readonly supportsWorkspaceDerivation?: boolean;
  /** Private durable alpha-SDK bridge. Its presence is infrastructure only;
   * the Adapter must not advertise workspace derivation until Host adoption,
   * recovery and live-cwd proof are also configured. */
  readonly storedSessions?: ClaudeSdkStoredSessionRuntime;
  /** Joko-owned empty-context reservations, separate from opaque SDK entries. */
  readonly freshContexts?: ClaudeSdkFreshContextRuntime;
  /** Retire stale exact processes before claiming a durable empty context. */
  prepareFreshContextRecovery?(): Promise<void>;
  /** True only for exact local Query roots owned by this runtime. */
  readonly processInspectionSupported?: boolean;
  readonly supportsAccountUsage?: boolean;
  /** Isolated local CLI control request; no model input or transcript scan. */
  readAccountUsage?(input: ClaudeSdkAccountUsageInput): Promise<ClaudeSdkAccountUsage>;
  probe(input: ClaudeSdkProbeInput): Promise<ClaudeSdkProbe>;
  query(params: ClaudeSdkQueryParams): Promise<ClaudeSdkQuery>;
  /** Confirm retirement of this exact Query before resuming its native Session. */
  retireQuery(query: ClaudeSdkQuery, timeoutMs: number): Promise<void>;
  inspectQueryProcesses?(query: ClaudeSdkQuery): Promise<readonly DurableProcessUsage[]>;
  terminateQueryProcess?(
    query: ClaudeSdkQuery,
    input: { readonly pid: number; readonly processInstanceId: string },
    timeoutMs: number
  ): Promise<void>;
  getSessionInfo(sessionId: string, options: { readonly dir: string; readonly signal?: AbortSignal }): Promise<ClaudeSdkSessionInfo | undefined>;
  getSessionMessages(
    sessionId: string,
    options: ClaudeSdkGetSessionMessagesOptions
  ): Promise<readonly ClaudeSdkSessionMessage[]>;
  listSessions(options: ClaudeSdkListSessionsOptions): Promise<readonly ClaudeSdkSessionInfo[]>;
  deleteSession(sessionId: string, options: { readonly dir: string; readonly signal?: AbortSignal }): Promise<void>;
  forkSession(sessionId: string, options: ClaudeSdkForkOptions): Promise<{ readonly sessionId: string }>;
  ownsSessionFork(sessionId: string): boolean;
  closeSessionOperations(): Promise<void>;
  /** Confirm hard retirement of every exact local CLI process still owned by this runtime. */
  retireOwnedProcesses?(timeoutMs: number): Promise<void>;
}

export interface ClaudeSdkStoredSessionRuntime {
  readPortableTranscript?(input: { readonly workspaceAuthority: string; readonly sessionId: string }): Uint8Array | undefined;
  /** Optional for remote runtimes that cannot provide a read-only exact Store proof. */
  inspectDeletion?(input: {
    readonly workspaceAuthority: string;
    readonly sessionId: string;
  }): Promise<"present" | "absent" | "unknown">;
  prepareImport(input: {
    readonly operationId: string;
    readonly sourceWorkspaceAuthority: string;
    readonly sourceSessionId: string;
    readonly targetWorkspaceAuthority: string;
  }): Promise<ClaudeSessionStoreOperationAccess>;
  prepareDerivation(input: {
    readonly operationId: string;
    readonly sourceWorkspaceAuthority: string;
    readonly sourceSessionId: string;
    readonly targetWorkspaceAuthority: string;
  }): Promise<ClaudeSessionStoreOperationAccess>;
  readOperation(access: ClaudeSessionStoreOperationAccess): Promise<ClaudeSessionStoreOperationSnapshot>;
  recoverOperation(input: {
    readonly operationId: string;
    readonly targetWorkspaceAuthority: string;
    readonly expectedChildSessionId?: string;
  }): Promise<ClaudeSessionStoreOperationAccess>;
  cleanupOperation(
    access: ClaudeSessionStoreOperationAccess,
    input?: { readonly expectedChildSessionId?: string }
  ): Promise<ClaudeSessionStoreOperationSnapshot>;
  discardImport(access: ClaudeSessionStoreOperationAccess): Promise<void>;
  adopt(access: ClaudeSessionStoreOperationAccess, sessionId: string): Promise<ClaudeSessionStoreSessionAccess>;
  claim(input: {
    readonly workspaceAuthority: string;
    readonly sessionId: string;
  }): Promise<ClaudeSessionStoreSessionAccess>;
  rebind(input: {
    readonly workspaceAuthority: string;
    readonly sessionId: string;
    readonly expectedGeneration: number;
  }): Promise<ClaudeSessionStoreSessionAccess>;
  importSession(
    sessionId: string,
    options: { readonly dir: string; readonly access: ClaudeSessionStoreOperationAccess; readonly signal?: AbortSignal }
  ): Promise<void>;
  forkSession(
    sessionId: string,
    options: {
      readonly dir: string;
      readonly access: ClaudeSessionStoreOperationAccess;
      readonly upToMessageId?: string;
      readonly signal: AbortSignal;
      readonly recordSessionId: (sessionId: string) => void;
    }
  ): Promise<{ readonly sessionId: string }>;
  getSessionInfo(
    sessionId: string,
    options: {
      readonly dir: string;
      readonly access: ClaudeSessionStoreSessionAccess | ClaudeSessionStoreOperationAccess;
      readonly signal?: AbortSignal;
    }
  ): Promise<ClaudeSdkSessionInfo | undefined>;
  getSessionMessages(
    sessionId: string,
    options: Omit<ClaudeSdkGetSessionMessagesOptions, "signal"> & {
      readonly access: ClaudeSessionStoreSessionAccess | ClaudeSessionStoreOperationAccess;
      readonly signal?: AbortSignal;
    }
  ): Promise<readonly ClaudeSdkSessionMessage[]>;
  deleteSession(
    sessionId: string,
    options: {
      readonly dir: string;
      readonly access: ClaudeSessionStoreSessionAccess | ClaudeSessionStoreOperationAccess;
      readonly signal?: AbortSignal;
    }
  ): Promise<void>;
  ownsOperation(operationId: string): boolean;
}

/**
 * Exact runtime authority for one Target. Remote implementations bind every
 * SDK operation to one captured Host/SSH generation and expose the canonical
 * workspace proved by that same capture.
 */
export interface ClaudeTargetRuntime {
  readonly runtime: ClaudeSdkRuntime;
  readonly workspaceRoot: string;
  readonly remote: boolean;
  assertCurrent(): void;
  /** Validate the original owner after confirmed Query retirement only. */
  readonly assertRetirementCurrent?: () => void;
}

/** Adapter-owned resolver for Target-scoped remote Claude runtimes. */
export interface ClaudeRemoteDerivationCleanup {
  readonly operationId: string;
  readonly sessionId: string;
  readonly token: string;
}

export interface ClaudeRemoteDerivationCleanupCatalog {
  readonly assertCurrent: () => void;
  readonly storedSessions: Pick<ClaudeSdkStoredSessionRuntime, "recoverOperation" | "cleanupOperation">;
}

export interface ClaudeRemoteRuntimePort {
  /** The resolver composes a route-owned durable context and native consumption fence. */
  readonly supportsFreshContexts?: boolean;
  validateRegistration?(target: TargetDescriptor, assertCurrent: () => void): Promise<void>;
  resolve(target: TargetDescriptor, signal?: AbortSignal): Promise<ClaudeTargetRuntime>;
  resolveDerivationCleanup?(target: TargetDescriptor, cleanup: ClaudeRemoteDerivationCleanup,
    signal: AbortSignal): Promise<ClaudeRemoteDerivationCleanupCatalog>;
  close(): Promise<void>;
}

export interface ClaudeSdkForkOptions {
  readonly dir: string;
  /** Published SDK boundary, inclusive of this exact persisted message UUID. */
  readonly upToMessageId?: string;
  readonly signal: AbortSignal;
  /** Synchronous Host receipt, called before this bounded operation settles. */
  readonly recordSessionId: (sessionId: string) => void;
}

interface LoadedSdkModule {
  readonly query: (params: {
    readonly prompt: string | AsyncIterable<NativeSdkUserMessage>;
    readonly options?: NativeOptionsWithOAuth;
  }) => NativeQuery;
  readonly startup: (params?: {
    readonly options?: NativeOptionsWithOAuth;
    readonly initializeTimeoutMs?: number;
  }) => Promise<NativeWarmQuery>;
  readonly createSdkMcpServer: (options: {
    readonly name: string;
    readonly version?: string;
    readonly tools: readonly {
      readonly name: string;
      readonly description: string;
      readonly inputSchema: Readonly<Record<string, unknown>>;
      readonly handler: (args: ClaudeSdkManagedAgentInput, extra: unknown) => Promise<{
        readonly content: readonly { readonly type: "text"; readonly text: string }[];
        readonly isError?: boolean;
      }>;
    }[];
  }) => NativeMcpSdkServerConfig;
}

export class DefaultClaudeSdkRuntime implements ClaudeSdkRuntime {
  readonly packageVersion = CLAUDE_AGENT_SDK_VERSION;
  readonly bundledCliVersion = CLAUDE_AGENT_SDK_CLI_VERSION;
  readonly supportsWorkspaceDerivation: boolean;
  readonly storedSessions: ClaudeSdkStoredSessionRuntime | undefined;
  readonly freshContexts: ClaudeFreshContextOwner | undefined;
  readonly #processOwner: DurableProcessOwner | undefined;
  readonly #retirementTimeoutMs: number;
  readonly #sessionOwner: SessionSdkOwner;
  readonly #queryProcesses = new WeakMap<ClaudeSdkQuery, {
    readonly leases: DurableProcessLease[];
    readonly sessionStore?: ClaudeDurableSessionStore;
    confirmedTargetedRetirement: boolean;
  }>();
  readonly #sessionStoreAuthority: ClaudeSessionStoreAuthority | undefined;
  #module: Promise<LoadedSdkModule> | undefined;

  constructor(options: {
    readonly processOwner?: DurableProcessOwnerOptions;
    /** Stable service-owned root for opaque native SessionStore data. This must
     * be separate from the process-owner root, whose schema only admits numeric
     * generation directories. */
    readonly sessionStoreRootDirectory?: string;
    readonly retirementTimeoutMs?: number;
    readonly environment?: Readonly<Record<string, string | undefined>>;
    readonly sessionOperationTimeoutMs?: number;
  } = {}) {
    if (options.sessionStoreRootDirectory !== undefined && options.processOwner === undefined) {
      throw new TypeError("Claude SessionStore requires an exact process-owner generation.");
    }
    if (options.sessionStoreRootDirectory !== undefined && options.processOwner !== undefined) {
      const processRoot = resolve(options.processOwner.rootDirectory);
      const storeRoot = resolve(options.sessionStoreRootDirectory);
      if (containsPath(processRoot, storeRoot) || containsPath(storeRoot, processRoot)) {
        throw new TypeError("Claude SessionStore and process-owner roots must be disjoint.");
      }
    }
    this.#processOwner = options.processOwner === undefined
      ? undefined
      : new DurableProcessOwner(options.processOwner);
    this.#retirementTimeoutMs = positiveTimeout(options.retirementTimeoutMs, 5_000);
    const sessionStoreAuthority = options.processOwner === undefined || options.sessionStoreRootDirectory === undefined
      ? undefined
      : createClaudeSessionStoreAuthority({
          rootDirectory: options.sessionStoreRootDirectory,
          namespace: `backend-${createHash("sha256").update(options.processOwner.instanceId, "utf8").digest("hex")}`,
          generation: options.processOwner.generation
        });
    this.#sessionStoreAuthority = sessionStoreAuthority;
    this.freshContexts = sessionStoreAuthority === undefined ? undefined : new ClaudeFreshContextOwner({
      rootDirectory: sessionStoreAuthority.rootDirectory,
      namespace: sessionStoreAuthority.namespace,
      generation: sessionStoreAuthority.generation
    });
    this.supportsWorkspaceDerivation = sessionStoreAuthority !== undefined;
    this.#sessionOwner = new SessionSdkOwner({
      environment: options.environment ?? process.env,
      timeoutMs: positiveTimeout(options.sessionOperationTimeoutMs, 30_000),
      cleanupTimeoutMs: this.#retirementTimeoutMs,
      ...(sessionStoreAuthority === undefined ? {} : { sessionStoreAuthority })
    });
    this.storedSessions = sessionStoreAuthority === undefined
      ? undefined
      : storedSessionRuntime(this.#sessionOwner);
  }

  get processInspectionSupported(): boolean {
    return this.#processOwner?.inspectionSupported === true;
  }

  get supportsAccountUsage(): boolean { return this.#processOwner !== undefined; }

  async prepareFreshContextRecovery(): Promise<void> {
    if (this.#processOwner === undefined || this.freshContexts === undefined) {
      throw new Error("The durable fresh context process authority is unavailable.");
    }
    await this.#processOwner.prepare(this.#retirementTimeoutMs);
  }

  async readAccountUsage(input: ClaudeSdkAccountUsageInput): Promise<ClaudeSdkAccountUsage> {
    const owner = this.#processOwner;
    if (owner === undefined) throw new Error("The native account usage process owner is unavailable.");
    const abortController = new AbortController();
    const leases: DurableProcessLease[] = [];
    const onAbort = (): void => abortController.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let warmQuery: NativeWarmQuery | undefined;
    let query: NativeQuery | undefined;
    const aborted = new Promise<never>((_, reject) => {
      const rejectAborted = (): void => reject(new Error("The native account usage read was cancelled or timed out."));
      abortController.signal.addEventListener("abort", rejectAborted, { once: true });
      if (abortController.signal.aborted) rejectAborted();
    });
    timer = setTimeout(onAbort, positiveTimeout(input.timeoutMs, 20_000));
    try {
      const read = (async () => {
        await owner.prepare(this.#retirementTimeoutMs);
        const loaded = await this.#load();
        abortController.signal.throwIfAborted();
        const executable = input.pathToClaudeCodeExecutable ?? (await locateClaudeNativeRuntime({
          sdkEntry: fileURLToPath(import.meta.resolve(CLAUDE_AGENT_SDK_PACKAGE))
        })).executable;
        abortController.signal.throwIfAborted();
        const versionProcess = this.#spawnOwnedProcess({ command: executable, args: ["--version"], cwd: input.cwd,
          env: { ...input.env }, signal: abortController.signal }, lease => leases.push(lease));
        const version = await readAccountUsageVersion(versionProcess);
        if (version !== CLAUDE_AGENT_SDK_CLI_VERSION) throw new Error("The native account usage CLI version is unsupported.");
        abortController.signal.throwIfAborted();
        warmQuery = await loaded.startup({
          initializeTimeoutMs: input.timeoutMs,
          options: {
            abortController,
            allowDangerouslySkipPermissions: false,
            cwd: input.cwd,
            env: { ...input.env },
            getOAuthToken: input.getOAuthToken,
            pathToClaudeCodeExecutable: executable,
            permissionMode: "dontAsk",
            persistSession: false,
            strictMcpConfig: true,
            mcpServers: {},
            settingSources: [],
            settings: { apiKeyHelper: "", autoMemoryEnabled: false, autoDreamEnabled: false },
            tools: [],
            spawnClaudeCodeProcess: options => {
              abortController.signal.throwIfAborted();
              return this.#spawnOwnedProcess(options, lease => leases.push(lease));
            }
          }
        });
        abortController.signal.throwIfAborted();
        query = warmQuery.query(accountUsageSdkInput(abortController.signal));
        await query.initializationResult();
        const response = await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
        abortController.signal.throwIfAborted();
        if (!isRecord(response) || typeof response["rate_limits_available"] !== "boolean") {
          throw new Error("The native account usage response is unavailable.");
        }
        if (response["rate_limits_available"] && !isRecord(response["rate_limits"])) {
          throw new Error("The native account usage response has no rate limits.");
        }
        const subscriptionType = response["subscription_type"];
        return {
          rateLimitsAvailable: response["rate_limits_available"],
          rateLimits: response["rate_limits"],
          ...(typeof subscriptionType === "string" && subscriptionType.length > 0 && subscriptionType.length <= 128
            ? { subscriptionType } : {})
        };
      })();
      return await Promise.race([read, aborted]);
    } catch (error) {
      throw new ClaudeUsageReadFailure(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      try { query?.close(); } catch { /* Exact process leases own cleanup. */ }
      if (query === undefined) try { warmQuery?.close(); } catch { /* Exact process leases own cleanup. */ }
      abortController.abort();
      const retirement = await Promise.allSettled(leases.map(lease => owner.retireLease(lease, this.#retirementTimeoutMs)));
      if (retirement.some(result => result.status === "rejected")) {
        throw new Error("The native account usage process retirement was not confirmed.");
      }
    }
  }

  async probe(input: ClaudeSdkProbeInput): Promise<ClaudeSdkProbe> {
    let loaded: LoadedSdkModule;
    try {
      loaded = await this.#load();
    } catch (error) {
      return {
        installed: false,
        packageVersion: this.packageVersion,
        diagnostic: moduleMissing(error)
          ? `Claude Agent SDK ${this.packageVersion} is not installed.`
          : `Claude Agent SDK ${this.packageVersion} could not be loaded.`
      };
    }

    // An explicit executable can disappear during uninstall or a failed install.
    // Keep that known absence out of the SDK's native startup transport.
    if (input.pathToClaudeCodeExecutable !== undefined && isAbsolute(input.pathToClaudeCodeExecutable)
      && !existsSync(input.pathToClaudeCodeExecutable)) {
      return { installed: true, packageVersion: this.packageVersion,
        diagnostic: "The configured native CLI executable is unavailable." };
    }
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), input.initializationTimeoutMs);
    let warmQuery: NativeWarmQuery | undefined;
    let query: NativeQuery | undefined;
    try {
      await this.#processOwner?.prepare(this.#retirementTimeoutMs);
      warmQuery = await loaded.startup({
        initializeTimeoutMs: input.initializationTimeoutMs,
        options: {
          abortController,
          allowDangerouslySkipPermissions: false,
          cwd: input.cwd,
          env: { ...input.env },
          ...(input.getOAuthToken === undefined ? {} : { getOAuthToken: input.getOAuthToken }),
          ...(input.pathToClaudeCodeExecutable === undefined
            ? {}
            : { pathToClaudeCodeExecutable: input.pathToClaudeCodeExecutable }),
          permissionMode: "dontAsk",
          persistSession: false,
          settings: { ...input.settings },
          ...(this.#processOwner === undefined
            ? {}
            : { spawnClaudeCodeProcess: (options) => this.#spawnOwnedProcess(options) }),
          settingSources: [...input.settingSources],
          tools: []
        }
      });
      query = warmQuery.query(emptySdkInput());
      const initialization = await query.initializationResult() as unknown as ClaudeSdkInitializationResult;
      const observation = await observeStartupInitialization(query, input.initializationTimeoutMs);
      const cliVersion = observation.cliVersion
        ?? (input.pathToClaudeCodeExecutable === undefined ? CLAUDE_AGENT_SDK_CLI_VERSION : undefined);
      return {
        installed: true,
        packageVersion: this.packageVersion,
        initialization,
        ...(cliVersion === undefined ? {} : { cliVersion }),
        ...(observation.apiKeySource === undefined ? {} : { apiKeySource: observation.apiKeySource })
      };
    } catch {
      return {
        installed: true,
        packageVersion: this.packageVersion,
        diagnostic: "The native CLI could not complete the bounded startup probe."
      };
    } finally {
      clearTimeout(timer);
      try {
        query?.close();
      } catch {
        // The probe AbortController and process handle remain the cleanup boundary.
      }
      if (query === undefined) {
        try {
          warmQuery?.close();
        } catch {
          // The probe AbortController remains the cleanup boundary.
        }
      }
      abortController.abort();
    }
  }

  async query(params: ClaudeSdkQueryParams): Promise<ClaudeSdkQuery> {
    await this.#processOwner?.prepare(this.#retirementTimeoutMs);
    const leases: DurableProcessLease[] = [];
    const loaded = await this.#load();
    const managedAgentServer = params.options.managedAgentTool === undefined
      ? undefined
      : createManagedAgentServer(loaded, params.options.managedAgentTool);
    const modelIds = new Set(params.options.mcpModels?.map(model => model.serverId));
    const productMcpServers = createProductMcpServers((params.options.mcpTools ?? []).filter(tool => !modelIds.has(tool.serverId)));
    for (const [name, server] of Object.entries(createProductMcpModelServers(params.options.mcpModels ?? [], claudeMcpServerName))) {
      if (name === CLAUDE_MANAGED_AGENT_SERVER || Object.hasOwn(productMcpServers, name)) throw new Error("The product MCP model identity is ambiguous.");
      productMcpServers[name] = server;
    }
    if (params.options.sessionStoreAccess !== undefined && this.#sessionStoreAuthority === undefined) {
      throw new Error("Claude SessionStore Query authority is unavailable.");
    }
    const querySessionStore = params.options.sessionStoreAccess === undefined
      ? undefined
      : createClaudeDurableSessionStore(this.#sessionStoreAuthority!, params.options.sessionStoreAccess);
    const options: NativeOptionsWithOAuth = {
      abortController: params.options.abortController,
      additionalDirectories: [...params.options.additionalDirectories],
      allowDangerouslySkipPermissions: params.options.allowDangerouslySkipPermissions,
      ...(params.options.agent === undefined ? {} : { agent: params.options.agent }),
      ...(params.options.agents === undefined ? {} : { agents: cloneAgentDefinitions(params.options.agents) }),
      canUseTool: params.options.canUseTool,
      cwd: params.options.cwd,
      env: { ...params.options.env },
      ...(params.options.extraArgs === undefined ? {} : { extraArgs: { ...params.options.extraArgs } }),
      ...(params.options.getOAuthToken === undefined ? {} : { getOAuthToken: params.options.getOAuthToken }),
      ...(params.options.effort === undefined ? {} : { effort: params.options.effort }),
      ...(params.options.forwardSubagentText === undefined
        ? {}
        : { forwardSubagentText: params.options.forwardSubagentText }),
      ...(params.options.hooks === undefined ? {} : { hooks: params.options.hooks }),
      includePartialMessages: params.options.includePartialMessages,
      ...(params.options.disallowedTools === undefined
        ? {}
        : { disallowedTools: [...params.options.disallowedTools] }),
      ...(managedAgentServer === undefined && params.options.mcpServers === undefined && Object.keys(productMcpServers).length === 0
        ? {}
        : {
            mcpServers: {
              ...(params.options.mcpServers ?? {}),
              ...productMcpServers,
              ...(managedAgentServer === undefined
                ? {}
                : { [CLAUDE_MANAGED_AGENT_SERVER]: managedAgentServer })
            }
          }),
      ...(params.options.model === undefined ? {} : { model: params.options.model }),
      ...(params.options.pathToClaudeCodeExecutable === undefined
        ? {}
        : { pathToClaudeCodeExecutable: params.options.pathToClaudeCodeExecutable }),
      permissionMode: params.options.permissionMode,
      persistSession: params.options.persistSession,
      ...(this.#processOwner === undefined
        ? {}
        : { spawnClaudeCodeProcess: (spawnOptions) => this.#spawnOwnedProcess(spawnOptions, (lease) => leases.push(lease)) }),
      ...(params.options.resume === undefined ? {} : { resume: params.options.resume }),
      ...(querySessionStore === undefined
        ? {}
        : { sessionStore: claudeSdkSessionStoreBoundary(querySessionStore, params.options.resume !== undefined) }),
      ...(params.options.sessionId === undefined ? {} : { sessionId: params.options.sessionId }),
      ...(params.options.settings === undefined ? {} : { settings: { ...params.options.settings } }),
      settingSources: [...params.options.settingSources],
      ...(params.options.skills === undefined ? {} : { skills: [...params.options.skills] }),
      ...(params.options.plugins === undefined ? {} : { plugins: params.options.plugins.map((plugin) => ({ ...plugin })) }),
      ...(params.options.strictMcpConfig === undefined ? {} : { strictMcpConfig: params.options.strictMcpConfig }),
      systemPrompt: params.options.systemPrompt,
      ...(params.options.title === undefined ? {} : { title: params.options.title }),
      ...(managedAgentServer === undefined
        ? {}
        : {
            toolAliases: {
              Agent: CLAUDE_MANAGED_AGENT_TOOL_NAME,
              Task: CLAUDE_MANAGED_AGENT_TOOL_NAME
            }
          }),
      tools: Array.isArray(params.options.tools)
        ? [...params.options.tools]
        : { type: "preset", preset: "claude_code" }
    };
    try {
      const query = loaded.query({
        prompt: params.prompt as AsyncIterable<NativeSdkUserMessage>,
        options
      }) as unknown as ClaudeSdkQuery;
      this.#queryProcesses.set(query, {
        leases,
        confirmedTargetedRetirement: false,
        ...(querySessionStore === undefined ? {} : { sessionStore: querySessionStore })
      });
      return query;
    } catch (error) {
      querySessionStore?.close();
      throw error;
    }
  }

  async retireQuery(query: ClaudeSdkQuery, timeoutMs: number): Promise<void> {
    const owner = this.#queryProcesses.get(query);
    const processOwner = this.#processOwner;
    if (processOwner === undefined || owner === undefined || owner.leases.length === 0 && !owner.confirmedTargetedRetirement) {
      throw new Error("The exact native Query process cannot be confirmed retired.");
    }
    const leases = new Set(owner.leases);
    const results = await Promise.allSettled([...leases].map((lease) => processOwner.retireLease(lease, timeoutMs)));
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    if (this.#queryProcesses.get(query) !== owner) return;
    if (owner.leases.some(lease => !leases.has(lease))) throw new Error("The native Query added a process during retirement.");
    owner.sessionStore?.close();
    this.#queryProcesses.delete(query);
  }

  async inspectQueryProcesses(query: ClaudeSdkQuery): Promise<readonly DurableProcessUsage[]> {
    const processOwner = this.#processOwner;
    const owner = this.#queryProcesses.get(query);
    if (processOwner === undefined || owner === undefined || !processOwner.inspectionSupported) return [];
    const usage = await processOwner.inspect(owner.leases);
    return this.#queryProcesses.get(query) === owner ? usage : [];
  }

  async terminateQueryProcess(
    query: ClaudeSdkQuery,
    input: { readonly pid: number; readonly processInstanceId: string },
    timeoutMs: number
  ): Promise<void> {
    const processOwner = this.#processOwner;
    const owner = this.#queryProcesses.get(query);
    const index = owner?.leases.findIndex((lease) =>
      lease.pid === input.pid && lease.ownerToken === input.processInstanceId) ?? -1;
    if (processOwner === undefined || owner === undefined || index < 0) {
      throw new Error("The exact native Query process fence is no longer current.");
    }
    const lease = owner.leases[index]!;
    const outcome = await processOwner.retireLeaseWithOutcome(lease, timeoutMs);
    if (outcome !== "terminated") {
      throw new Error("The exact native Query process fence was stale before retirement.");
    }
    owner.confirmedTargetedRetirement = true;
    const currentIndex = owner.leases.indexOf(lease);
    if (currentIndex >= 0) owner.leases.splice(currentIndex, 1);
  }

  async getSessionInfo(
    sessionId: string,
    options: { readonly dir: string; readonly signal?: AbortSignal }
  ): Promise<ClaudeSdkSessionInfo | undefined> {
    return await this.#sessionOwner.run({ kind: "getSessionInfo", sessionId, options: { dir: options.dir } }, { signal: options.signal }) as ClaudeSdkSessionInfo | undefined;
  }

  async getSessionMessages(
    sessionId: string,
    options: ClaudeSdkGetSessionMessagesOptions
  ): Promise<readonly ClaudeSdkSessionMessage[]> {
    const { signal, ...nativeOptions } = options;
    return await this.#sessionOwner.run({ kind: "getSessionMessages", sessionId, options: nativeOptions }, { signal }) as readonly ClaudeSdkSessionMessage[];
  }

  async listSessions(options: ClaudeSdkListSessionsOptions): Promise<readonly ClaudeSdkSessionInfo[]> {
    return await this.#sessionOwner.run({ kind: "listSessions", options }) as readonly ClaudeSdkSessionInfo[];
  }

  async deleteSession(sessionId: string, options: { readonly dir: string; readonly signal?: AbortSignal }): Promise<void> {
    if (this.#sessionOwner.ownsSession(sessionId)) throw new Error("Native Session copy is not confirmed retired.");
    await this.#sessionOwner.run({ kind: "deleteSession", sessionId, options: { dir: options.dir } }, { signal: options.signal });
  }

  async forkSession(sessionId: string, options: ClaudeSdkForkOptions): Promise<{ readonly sessionId: string }> {
    return await this.#sessionOwner.run({ kind: "forkSession", sessionId, options: {
      dir: options.dir,
      ...(options.upToMessageId === undefined ? {} : { upToMessageId: options.upToMessageId })
    } }, {
      signal: options.signal, recordSessionId: options.recordSessionId
    }) as { readonly sessionId: string };
  }

  ownsSessionFork(sessionId: string): boolean {
    return this.#sessionOwner.ownsSession(sessionId);
  }

  closeSessionOperations(): Promise<void> {
    return this.#sessionOwner.close();
  }

  async retireOwnedProcesses(timeoutMs: number): Promise<void> {
    const results = await Promise.allSettled([this.#sessionOwner.retire(), this.#processOwner?.retireAll(timeoutMs)]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  #load(): Promise<LoadedSdkModule> {
    this.#module ??= loadSdkModule();
    return this.#module;
  }

  #spawnOwnedProcess(options: NativeSpawnOptions, recordLease?: (lease: DurableProcessLease) => void): NativeSpawnedProcess {
    const owner = this.#processOwner;
    if (owner === undefined) throw new Error("Claude CLI process ownership is not configured.");
    return spawnOwnedClaudeCodeProcess(options, owner, this.#retirementTimeoutMs, recordLease);
  }
}

function storedSessionRuntime(owner: SessionSdkOwner): ClaudeSdkStoredSessionRuntime {
  const runtime: ClaudeSdkStoredSessionRuntime = {
    readPortableTranscript: (input) => owner.readStoredPortableTranscript(input),
    inspectDeletion: async (input) => owner.inspectStoredSession(input),
    prepareImport: async (input) => owner.prepareSessionImport(input),
    prepareDerivation: async (input) => owner.prepareStoredSessionDerivation(input),
    readOperation: async (access) => owner.readStoredSessionOperation(access),
    recoverOperation: async (input) => owner.recoverStoredSessionOperation(input),
    cleanupOperation: async (access, input = {}) => owner.cleanupStoredSessionOperation(access, input),
    discardImport: async (access) => owner.discardSessionImport(access),
    adopt: async (access, sessionId) => owner.adoptStoredSession(access, sessionId),
    claim: async (input) => owner.claimStoredSession(input),
    rebind: async (input) => owner.rebindStoredSession(input),
    importSession: async (sessionId, options) => {
      await owner.run({
        kind: "importSessionToStore",
        sessionId,
        options: { dir: options.dir },
        access: options.access
      }, { ...(options.signal === undefined ? {} : { signal: options.signal }) });
    },
    forkSession: async (sessionId, options) => await owner.run({
      kind: "forkStoredSession",
      sessionId,
      options: {
        dir: options.dir,
        ...(options.upToMessageId === undefined ? {} : { upToMessageId: options.upToMessageId })
      },
      access: options.access
    }, { signal: options.signal, recordSessionId: options.recordSessionId }) as { readonly sessionId: string },
    getSessionInfo: async (sessionId, options) => await owner.run({
      kind: "getStoredSessionInfo",
      sessionId,
      options: { dir: options.dir },
      access: options.access
    }, { ...(options.signal === undefined ? {} : { signal: options.signal }) }) as ClaudeSdkSessionInfo | undefined,
    getSessionMessages: async (sessionId, options) => {
      const { access, signal, ...nativeOptions } = options;
      return await owner.run({
        kind: "getStoredSessionMessages",
        sessionId,
        options: nativeOptions,
        access
      }, { ...(signal === undefined ? {} : { signal }) }) as readonly ClaudeSdkSessionMessage[];
    },
    deleteSession: async (sessionId, options) => {
      await owner.run({
        kind: "deleteStoredSession",
        sessionId,
        options: { dir: options.dir },
        access: options.access
      }, { ...(options.signal === undefined ? {} : { signal: options.signal }) });
    },
    ownsOperation: (operationId) => owner.ownsStoreOperation(operationId)
  };
  return Object.freeze(runtime);
}

function containsPath(parent: string, candidate: string): boolean {
  const path = relative(parent, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`)
    && !isAbsolute(path));
}

async function loadSdkModule(): Promise<LoadedSdkModule> {
  const moduleName: string = CLAUDE_AGENT_SDK_PACKAGE;
  const value: unknown = await import(moduleName);
  if (!isRecord(value)
    || typeof value["query"] !== "function"
    || typeof value["startup"] !== "function"
    || typeof value["createSdkMcpServer"] !== "function") {
    throw new Error("The installed Claude Agent SDK has an incompatible module surface.");
  }
  return value as unknown as LoadedSdkModule;
}

function createManagedAgentServer(
  loaded: LoadedSdkModule,
  callback: ClaudeSdkManagedAgentTool
): NativeMcpSdkServerConfig {
  return loaded.createSdkMcpServer({
    name: CLAUDE_MANAGED_AGENT_SERVER,
    version: "0.1.0",
    tools: [{
      name: CLAUDE_MANAGED_AGENT_TOOL,
      description: "Run an exactly configured Joko-managed Claude subagent.",
      inputSchema: {
        description: z.string().trim().min(1).max(512),
        prompt: z.string().min(1).max(1024 * 1024),
        subagent_type: z.string().trim().min(1).max(256).optional(),
        model: z.string().trim().min(1).max(512).optional(),
        run_in_background: z.boolean().optional(),
        name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u).optional(),
        team_name: z.string().max(256).optional(),
        mode: z.string().max(64).optional(),
        isolation: z.enum(["worktree", "remote"]).optional(),
        cwd: z.string().max(16_384).optional()
      },
      handler: async (input, extra) => {
        const details = isRecord(extra) ? extra : undefined;
        const metadata = isRecord(details?.["_meta"]) ? details["_meta"] : undefined;
        const toolUseId = metadata?.["claudecode/toolUseId"];
        const signal = details?.["signal"];
        if (typeof toolUseId !== "string" || toolUseId.length === 0 || toolUseId.length > 512
          || /[\x00-\x1f\x7f]/u.test(toolUseId) || !(signal instanceof AbortSignal)) {
          throw new Error("The managed Agent invocation lacks its SDK ownership metadata.");
        }
        const result = await callback(Object.freeze({ ...input }), { toolUseId, signal });
        if (!isRecord(result) || typeof result["text"] !== "string"
          || Buffer.byteLength(result["text"], "utf8") > MAXIMUM_MANAGED_AGENT_RESULT_BYTES
          || (result["isError"] !== undefined && typeof result["isError"] !== "boolean")) {
          throw new Error("The managed Agent callback returned an invalid result.");
        }
        const workspace = result.worktreePath === undefined ? undefined : {
          worktreePath: result.worktreePath,
          ...(result.worktreeBranch === undefined ? {} : { worktreeBranch: result.worktreeBranch })
        };
        if (workspace !== undefined && (typeof workspace.worktreePath !== "string" || workspace.worktreePath.length > 16_384
          || (workspace.worktreeBranch !== undefined && (typeof workspace.worktreeBranch !== "string" || workspace.worktreeBranch.length > 512)))) {
          throw new Error("The managed Agent workspace result is invalid.");
        }
        const suffix = workspace === undefined ? "" : `\n\n${JSON.stringify(workspace)}`;
        const maximumTextBytes = MAXIMUM_MANAGED_AGENT_RESULT_BYTES - Buffer.byteLength(suffix, "utf8");
        const text = Buffer.from(result.text, "utf8").subarray(0, maximumTextBytes).toString("utf8").replace(/\uFFFD$/u, "") + suffix;
        return {
          content: [{ type: "text", text }],
          ...(result["isError"] === true ? { isError: true } : {})
        };
      }
    }]
  });
}

export function claudeMcpServerName(serverId: string): string {
  return `joko_${createHash("sha256").update(serverId).digest("hex").slice(0, 24)}`;
}

export function createProductMcpServers(tools: readonly ClaudeSdkMcpTool[]): Record<string, NativeMcpSdkServerConfig> {
  const groups = new Map<string, ClaudeSdkMcpTool[]>();
  for (const tool of tools) {
    const existing = groups.get(tool.serverId) ?? [];
    existing.push(tool);
    groups.set(tool.serverId, existing);
  }
  const servers: Record<string, NativeMcpSdkServerConfig> = Object.create(null);
  const jsonSchema = new AjvJsonSchemaValidator();
  for (const [serverId, entries] of groups) {
    const name = claudeMcpServerName(serverId);
    if (name === CLAUDE_MANAGED_AGENT_SERVER || Object.hasOwn(servers, name)) {
      throw new Error("The product MCP server identity is ambiguous.");
    }
    const instance = new McpServer({ name, version: "0.1.0" });
    for (const tool of entries) {
      const validate = jsonSchema.getValidator<Readonly<Record<string, unknown>>>(
        tool.inputSchema as Parameters<typeof jsonSchema.getValidator>[0]
      );
      const validateOutput = tool.outputSchema === undefined
        ? undefined
        : jsonSchema.getValidator<Readonly<Record<string, unknown>>>(
            tool.outputSchema as Parameters<typeof jsonSchema.getValidator>[0]
          );
      instance.registerTool(tool.name, {
        description: tool.description,
        // SDK dispatch keeps arguments intact; the exact immutable JSON Schema
        // is advertised below and validated before the Router effect.
        inputSchema: z.object({}).passthrough(),
        ...(validateOutput === undefined ? {} : { outputSchema: z.object({}).passthrough() })
      }, async (args, extra): Promise<CallToolResult> => {
        const metadata = isRecord(extra._meta) ? extra._meta : undefined;
        const toolUseId = metadata?.["claudecode/toolUseId"];
        if (typeof toolUseId !== "string" || toolUseId.length === 0 || toolUseId.length > 512
          || /[\x00-\x1f\x7f]/u.test(toolUseId) || !(extra.signal instanceof AbortSignal)) {
          throw new Error("The product MCP call lacks native ownership metadata.");
        }
        const checked = validate(args);
        if (!checked.valid) throw new Error("The product MCP call does not satisfy its frozen input schema.");
        const result = await tool.call(checked.data, { toolUseId, signal: extra.signal });
        if (!result.isError && validateOutput !== undefined && !validateOutput(result.structuredContent).valid) {
          throw new Error("The product MCP result does not satisfy its frozen output schema.");
        }
        return {
          content: result.content as CallToolResult["content"],
          isError: result.isError,
          ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
          ...(result.bridgeMetadata === undefined ? {} : { _meta: { jokoMcpBridge: result.bridgeMetadata } })
        };
      });
    }
    // Keep the immutable Router schemas byte-for-byte at the protocol catalog boundary.
    instance.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: entries.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as { readonly type: "object"; readonly [key: string]: unknown },
        ...(tool.outputSchema === undefined ? {} : {
          outputSchema: tool.outputSchema as { readonly type: "object"; readonly [key: string]: unknown }
        }),
        ...(tool.alwaysLoad ? { _meta: { "anthropic/alwaysLoad": true } } : {})
      }))
    }));
    servers[name] = { type: "sdk", name, instance };
  }
  return servers;
}

function cloneAgentDefinitions(
  definitions: Readonly<Record<string, ClaudeSdkAgentDefinition>>
): Record<string, NativeAgentDefinition> {
  return Object.fromEntries(Object.entries(definitions).map(([name, definition]) => [name, {
    ...definition,
    ...(definition.tools === undefined ? {} : { tools: [...definition.tools] }),
    ...(definition.disallowedTools === undefined ? {} : { disallowedTools: [...definition.disallowedTools] }),
    ...(definition.skills === undefined ? {} : { skills: [...definition.skills] })
  }])) as Record<string, NativeAgentDefinition>;
}

async function* emptySdkInput(): AsyncGenerator<NativeSdkUserMessage> {
  // Intentionally empty: startup discovery must never dispatch a user prompt.
}

async function* accountUsageSdkInput(signal: AbortSignal): AsyncGenerator<NativeSdkUserMessage> {
  // Keep stdin open for the control reply without ever submitting a model prompt.
  if (signal.aborted) return;
  await new Promise<void>(resolvePromise => signal.addEventListener("abort", () => resolvePromise(), { once: true }));
}

export async function readAccountUsageVersion(child: Pick<NativeSpawnedProcess, "once" | "stdout" | "kill">): Promise<string> {
  const exited = new Promise<void>((resolvePromise, reject) => {
    child.once("error", () => reject(new Error("The native account usage CLI version could not be read.")));
    child.once("exit", (code: number | null) => code === 0
      ? resolvePromise()
      : reject(new Error("The native account usage CLI version could not be read.")));
  });
  const output = async () => {
    let text = "";
    for await (const chunk of child.stdout as AsyncIterable<Buffer | string>) {
      text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (Buffer.byteLength(text, "utf8") > 1_024) {
        child.kill("SIGTERM");
        throw new Error("The native account usage CLI version is invalid.");
      }
    }
    return text;
  };
  const [, text] = await Promise.all([exited, output()]);
  return text.trim().split(/\s+/u)[0] ?? "";
}

async function observeStartupInitialization(
  query: NativeQuery,
  initializationTimeoutMs: number
): Promise<{ readonly cliVersion?: string; readonly apiKeySource?: string }> {
  const maximumWaitMs = Math.min(initializationTimeoutMs, 1_000);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const observation = (async () => {
    let frames = 0;
    for await (const message of query) {
      frames += 1;
      if (frames > 16) return {};
      const envelope = isRecord(message) ? message : undefined;
      if (envelope?.["type"] !== "system" || envelope["subtype"] !== "init") continue;
      const cliVersion = typeof envelope["claude_code_version"] === "string"
        ? envelope["claude_code_version"]
        : undefined;
      const apiKeySource = typeof envelope["apiKeySource"] === "string"
        ? envelope["apiKeySource"]
        : undefined;
      return {
        ...(cliVersion === undefined ? {} : { cliVersion }),
        ...(apiKeySource === undefined ? {} : { apiKeySource })
      };
    }
    return {};
  })().catch(() => ({}));
  const bounded = new Promise<{}>((resolvePromise) => {
    timeout = setTimeout(() => resolvePromise({}), maximumWaitMs);
  });
  try {
    return await Promise.race([observation, bounded]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function moduleMissing(error: unknown): boolean {
  return isRecord(error)
    && (error["code"] === "ERR_MODULE_NOT_FOUND" || error["code"] === "MODULE_NOT_FOUND");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Internal seam for fault-injection tests of the SDK custom-spawn contract. */
export function spawnOwnedClaudeCodeProcess(
  options: NativeSpawnOptions,
  owner: DurableProcessOwner,
  retirementTimeoutMs: number,
  recordLease?: (lease: DurableProcessLease) => void
): NativeSpawnedProcess {
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: { ...options.env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  if (child.pid === undefined) {
    child.once("error", () => undefined);
    try { child.kill("SIGKILL"); } catch { /* Spawn already failed. */ }
    throw new Error("Claude CLI process has no PID.");
  }
  let lease: DurableProcessLease;
  try {
    lease = owner.claimSync(child.pid);
  } catch (error) {
    child.once("error", () => undefined);
    try { child.kill("SIGKILL"); } catch { /* The child may already have exited. */ }
    throw new Error("Claude CLI process owner could not be established.", { cause: error });
  }
  // The public custom-spawn contract has no stderr stream. Drain it without
  // logging so a verbose child cannot block and native diagnostics cannot
  // leak environment or credential fragments.
  child.stderr.resume();
  recordLease?.(lease);
  return ownedSpawnedProcess(child, lease, owner, options.signal, retirementTimeoutMs);
}

function ownedSpawnedProcess(
  child: ChildProcessWithoutNullStreams,
  lease: DurableProcessLease,
  owner: DurableProcessOwner,
  forwardedSignal: AbortSignal,
  retirementTimeoutMs: number
): NativeSpawnedProcess {
  let retirementRequested = false;
  let retirementFlight: Promise<void> | undefined;
  const retire = (): Promise<void> => {
    retirementRequested = true;
    retirementFlight ??= owner.retireLease(lease, retirementTimeoutMs);
    return retirementFlight;
  };
  const onAbort = (): void => { void retire().catch(() => undefined); };
  const onExit = (): void => {
    forwardedSignal.removeEventListener("abort", onAbort);
    void owner.releaseAfterExit(lease).catch(() => undefined);
  };
  forwardedSignal.addEventListener("abort", onAbort, { once: true });
  child.once("exit", onExit);
  if (forwardedSignal.aborted) onAbort();

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    get killed() { return retirementRequested || child.killed; },
    get exitCode() { return child.exitCode; },
    get signalCode() { return child.signalCode; },
    kill: (_signal) => {
      void retire().catch(() => undefined);
      return true;
    },
    on: (event, listener) => { child.on(event, listener); },
    once: (event, listener) => { child.once(event, listener); },
    off: (event, listener) => { child.off(event, listener); }
  };
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) throw new TypeError("Process timeout must be positive.");
  return resolved;
}
import type {
  AgentDefinition as NativeAgentDefinition,
  HookCallbackMatcher as NativeHookCallbackMatcher,
  HookEvent as NativeHookEvent,
  HookInput as NativeHookInput,
  HookJSONOutput as NativeHookJSONOutput,
  McpSdkServerConfigWithInstance as NativeMcpSdkServerConfig,
  Options as NativeOptions,
  Query as NativeQuery,
  SDKUserMessage as NativeSdkUserMessage,
  SessionStore as NativeSessionStore,
  SessionStoreEntry as NativeSessionStoreEntry,
  SpawnedProcess as NativeSpawnedProcess,
  SpawnOptions as NativeSpawnOptions,
  WarmQuery as NativeWarmQuery
} from "@anthropic-ai/claude-agent-sdk";

type NativeOptionsWithOAuth = NativeOptions & {
  readonly getOAuthToken?: ClaudeSdkOAuthTokenProvider;
};

function claudeSdkSessionStoreBoundary(store: ClaudeDurableSessionStore, resuming: boolean): NativeSessionStore {
  return {
    append: async (key, entries) => {
      const json = JSON.stringify(entries);
      if (Buffer.byteLength(json, "utf8") > CLAUDE_SESSION_STORE_LIMITS.maximumBatchBytes) {
        throw new Error("Stored Session batch exceeds its bound.");
      }
      const normalized: unknown = JSON.parse(json);
      if (!Array.isArray(normalized)) throw new Error("Stored Session batch is invalid.");
      await store.append(key, normalized as NativeSessionStoreEntry[]);
    },
    load: async (key) => {
      const entries = await store.load(key);
      // The durable store has already checked each row's identity and digest.
      // Resume presents canonical tool pairs without rewriting those records.
      if (!entries || !resuming) return entries;
      const { removed } = repairClaudeTranscriptRows(entries);
      return removed.size === 0 ? entries : entries.filter((_, index) => !removed.has(index));
    },
    listSessions: async (projectKey) => await store.listSessions(projectKey),
    delete: async (key) => await store.delete(key),
    listSubkeys: async (key) => await store.listSubkeys(key)
  };
}
