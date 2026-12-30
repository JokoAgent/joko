import type { EventPayload, InteractionPayload, MessageBlock, PiEventMetadata, PlanReviewDecision } from "./events.js";
import type {
  AttemptId,
  BackendDescriptor,
  BlobRef,
  ApprovedDirectory,
  DynamicInputSchema,
  NativeSessionBinding,
  NativeNavigationTarget,
  NativeSessionCatalogEntry,
  NativeSessionCatalogResult,
  NativeSessionPreview,
  NativeSessionCandidate,
  NativeSessionStart,
  PermissionMode,
  PromptInput,
  PublicError,
  QueueItemId,
  ArtifactReferenceSnapshot,
  ProviderModel,
  SessionDescriptor,
  SessionId,
  TargetDescriptor,
  UsageSnapshot
} from "./types.js";
import type { NativeSubagentUsageByRun, SubagentControlInput } from "./subagents.js";
import type { PolicySnapshot } from "./policy.js";
import type { PartnerLearningTurnSource } from "./partner-learning.js";

/** A private, original-turn tool authority. It is never accepted from model
 * arguments or a public Session/Tool request. */
export interface PartnerLearningToolAuthority {
  readonly source: PartnerLearningTurnSource;
  readonly requestId: string;
  readonly serverId: string;
  readonly toolName: string;
  readonly proof?: string;
  assertCurrent(): void;
}

/** Host-minted owner for one native foreground occurrence, including all
 * accepted steers. Its emitter captures actual durable assistant identities. */
export interface PartnerLearningTurnHandle {
  readonly source: PartnerLearningTurnSource;
  readonly emit: (payload: EventPayload, metadata?: AdapterEventMetadata) => Promise<void>;
  captureToolRequest(input: {
    readonly requestId: string;
    readonly serverId: string;
    readonly toolName: string;
  }): PartnerLearningToolAuthority | undefined;
  /** A completed native file-change item, private to this foreground turn. */
  confirmFileChange?(callId: string, destinations: readonly string[]): void;
  /** An Adapter-observed persistence identity, never a guessed recent reply. */
  observeNativeReply(nativeBoundaryId: string): void;
}

export type AcceptedNativeTurnOutcome = "in_progress" | "completed" | "aborted" | "failed";

export interface AdapterContext {
  /** Private, attempt-scoped observation. Never serialize credential generations into events. */
  readonly confirmProviderResponse?: (response: {
    readonly providerId: string; readonly modelId: string; readonly generationId?: string;
  }) => void;
  /** Service-issued reverse tool channel; never supplied by a model or client. */
  readonly hostedExecution?: import("./hosted-execution.js").HostedExecution;
  readonly nativeToolAuthorization?: import("./native-tool-authorization.js").NativeToolAuthorization;
  /** Private runtime memory is withheld by the Session's service owner. */
  readonly privateMemoryDisabled?: true;
  /** Local to the original project Host. A hosted tool cannot request a continuation over the wire. */
  readonly openHostedBackgroundCommand?: (id: string, wakeOnExit: boolean, assertSourceCurrent: () => void) => {
    readonly authorization: import("./native-tool-authorization.js").NativeToolAuthorization;
    exited(exitCode: number | null): void;
    observed(): void;
    close(): void;
  } | undefined;
  readonly sessionId: SessionId;
  readonly generation: number;
  /** Orchestrator-owned Backend process-instance fence, distinct from Session generation. */
  readonly backendInstanceGeneration?: number;
  readonly target: TargetDescriptor;
  readonly binding?: NativeSessionBinding;
  /** Complete service-owned durable selection for restoring this Session's route.
   * Native-default Sessions leave this absent; never infer a Provider from a model. */
  readonly modelSelection?: { readonly providerId: string; readonly modelId: string };
  /** Private route-aware working budget; declared model capacity remains separate. */
  readonly resolveModelWorkingContext?: (selection: { readonly providerId: string; readonly modelId: string }) => number | undefined;
  /** Private quota floor for the exact task route, never an authorization. */
  readonly resolveModelReservePercent?: (selection: { readonly providerId: string; readonly modelId: string }) => number | undefined;
  /** Supplier/model override captured with the same original turn as the working budget. */
  readonly resolveModelAutoCompactionThreshold?: (selection: { readonly providerId: string; readonly modelId: string }) => number | undefined;
  readonly resolveModelImageInputOverride?: (selection: { readonly providerId: string; readonly modelId: string }) => boolean | undefined;
  /** Stable host operation identity for idempotent Backend mutations. */
  readonly operationId?: string;
  /** Original durable input owner, minted by SessionHost rather than native callers. */
  readonly inputQueueItemId?: QueueItemId;
  /** The admitted Attempt for the original input, including during owner Run control. */
  readonly inputAttemptId?: AttemptId;
  /** The host retires pre-dispatch Stop authority at the final native turn write boundary. */
  readonly onNativeTurnDispatch?: () => void;
  /** Persists owner Stop intent at the final native interrupt write boundary. */
  readonly onNativeInterruptDispatch?: () => void;
  /** Host-owned attachments appended for this dispatch, outside the durable user input. */
  readonly transientPromptAttachments?: Pick<PromptInput, "images" | "files">;
  /** Private to this dispatch. Resolve a pending handoff only after the native command catalog is known. */
  readonly runtimeCommandHandoff?: (placement: "before" | "after" | "defer") => string;
  /** Private authority of the requested Run and Attempt for an interrupt. */
  readonly assertRunControlCurrent?: () => void;
  /** Request a native soft interruption only. Never clear queued input or
   * retire the transport if the provider does not confirm the request. */
  readonly gracefulStop?: true;
  /** Private authority for publishing a replacement on behalf of an
   * admitted next input. Recheck before writing the new native history. */
  readonly assertContextRebuildCurrent?: () => void;
  /** Authorizes adopting a managed child result within this original user Run. */
  readonly canContinueManagedSubagentResult?: () => boolean;
  /** Previously persisted child usage, scoped to this native task's owning session. */
  readonly readNativeSubagentUsage?: () => NativeSubagentUsageByRun;
  /** Reads a disconnected, already admitted native turn through its original durable receipt. */
  readonly observeAcceptedNativeTurn?: (nativeTurnId: string) => Promise<AcceptedNativeTurnOutcome | "retired" | undefined>;
  /** Private authority for one user-owned dispatch. A Backend may recover a
   * deterministic optional-field rejection only before producing output or
   * running tools. Recheck after learning and immediately before replay. */
  readonly rejectedRequestRecovery?: { readonly assertCurrent: () => void; readonly codexTurnBackoff?: true };
  /** Private immutable creation snapshot used only to restore native runtime launch state. */
  readonly appendSystemPrompt?: string;
  /** Private launch index for an admitted local runtime. Never persist in a binding or send to a hosted runtime. */
  readonly ordinaryMemoryPrompt?: string;
  /** Host-owned immutable isolation policy. Backends must fail closed on unknown values. */
  readonly runtimePolicy?: "review_read_only";
  /** Restricted, local, pre-checkout project access for an ordinary user task. */
  readonly projectSnapshot?: import("./project-snapshot.js").ProjectSnapshotAccess;
  /** Supplied only for a verified, already checked-out local task worktree. */
  readonly activeLocalWorktree?: true;
  /** Host-derived from a durable Side Chat origin. It permits native history
   * persistence/resumption while retaining every read-only tool restriction. */
  readonly persistentReadOnly?: "side_chat";
  /** Canonical service-node roots approved for this invocation. */
  readonly extraDirectories?: readonly ApprovedDirectory[];
  /** Recheck the exact approvals held by a native runtime before using them. */
  readonly assertExtraDirectoriesCurrent?: (directories: readonly ApprovedDirectory[]) => void;
  /** Revalidate these exact remote grants on this SSH execution Host before installing them. */
  readonly validateSshExtraDirectories?: (directories: readonly ApprovedDirectory[], signal: AbortSignal) => Promise<void>;
  /** Current service-owned ordered policy authority for this Backend/Target/workspace. */
  readonly policySnapshot?: PolicySnapshot;
  /** Queue-private grants for cross-task Artifact mentions in this invocation.
   * These are captured and validated by Store/Host, never by a client. */
  readonly artifactReferenceSnapshots?: readonly ArtifactReferenceSnapshot[];
  /** Private exact Queue admission fence for a structured loaded Resource.
   * Native consumers revalidate it immediately before dispatch. */
  readonly assertResourceMentionCurrent?: (
    mention: Extract<PromptInput["mentions"][number], { readonly kind: "resource" }>
  ) => void;
  /** Private Queue authority to resolve a typed native Skill invocation for an ordinary owner input. */
  readonly assertNativeSkillInvocationCurrent?: () => void;
  readonly signal: AbortSignal;
  readonly capturePartnerLearningTurn?: (input: {
    readonly nativeOccurrence: string;
    readonly nativeTurnId?: string;
  }) => PartnerLearningTurnHandle | undefined;
  readonly emit: (payload: EventPayload, metadata?: AdapterEventMetadata) => Promise<void>;
  readonly requestInteraction: (
    interaction: InteractionPayload,
    options?: { readonly signal?: AbortSignal; readonly toolCallId?: string }
  ) => Promise<InteractionDecision>;
  /** Register a completed native plan with the owning Run's settlement. The
   * callback opens the Interaction synchronously before queued input can claim. */
  readonly registerCompletedPlanReview?: (open: () => void) => void;
  /** Exact host ArtifactStore ceiling for this invocation. Adapters must
   * reject larger materializations before reading or decoding their bytes. */
  readonly artifactCapacityBytes: number;
  /** Read one immutable projection from this exact native binding. Historical
   * Blob references retain their identity even after the Artifact is deleted. */
  readonly readNativeHistoryProjection?: (
    identity: Pick<NativeHistoryProjectedEvent, "nativeEntryId" | "projectionKind" | "contentIndex">
  ) => EventPayload | undefined;
  /** Adopt original inline image bytes from an authorized native history import. */
  readonly materializeNativeHistoryImage?: (input: {
    readonly nativeEntryId: string;
    readonly blockIndex: number;
    readonly inputFingerprint: string;
    readonly png: Uint8Array;
    readonly assertCurrent: () => void;
  }) => Promise<BlobRef | undefined>;
  readonly storeArtifact: (sourcePath: string, options?: {
    fileName?: string;
    mimeType?: string;
    /** An adapter-owned staging file. The caller retains and closes this handle. */
    openFile?: {
      readonly handle: import("node:fs/promises").FileHandle;
      readonly expectedSize: number;
      readonly assertCurrent: () => Promise<void>;
    };
  }) => Promise<BlobRef>;
}

/** Service-owned authority for turning one opaque canonical Artifact identity
 * into an immutable local file without exposing storage paths to clients. */
export type ArtifactMentionResolver = (
  artifactId: string,
  sourceSessionId: string,
  context: AdapterContext,
  signal: AbortSignal
) => Promise<{
  readonly blob: BlobRef;
  readonly path: string;
  /** Revalidate the original task, binding, Backend and Artifact record at the
   * last synchronous boundary before native dispatch. */
  readonly assertCurrent: () => void;
}>;

export interface AdapterEventMetadata {
  readonly namespace: string;
  readonly fields: Readonly<Record<string, string | number | boolean>>;
  /** Backend-neutral persistence envelope for Pi's typed metadata oneof. */
  readonly pi?: PiEventMetadata;
}

export type InteractionQuestionAnswer =
  | { readonly kind: "text"; readonly value: string }
  | {
      readonly kind: "single";
      readonly selection:
        | { readonly kind: "choice"; readonly choiceId: string }
        | { readonly kind: "other"; readonly text: string };
    }
  | {
      readonly kind: "multiple";
      readonly choiceIds: readonly string[];
      readonly otherText?: string;
    }
  | { readonly kind: "boolean"; readonly value: boolean };

export type InteractionDecision =
  | { readonly kind: "selected"; readonly value: string }
  | { readonly kind: "confirmed"; readonly confirmed: boolean }
  | {
      readonly kind: "question";
      readonly answers: Readonly<Record<string, InteractionQuestionAnswer>>;
    }
  | { readonly kind: "plan_review"; readonly decision: PlanReviewDecision; readonly feedback: string; readonly editedPlan?: string }
  | {
      readonly kind: "cancelled";
      /** Host policy feedback for native questions only. */
      readonly questionDenial?: string;
    };

export interface CreateNativeSessionInput {
  readonly target: TargetDescriptor;
  /** Original Owner authorization during a remote native creation. */
  readonly assertNativeCreationCurrent?: () => void;
  readonly name?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly permissionMode: PermissionMode;
  readonly appendSystemPrompt?: string;
  readonly nativeStart?: NativeSessionStart;
  /** Dedicated fresh reviewer runtime, separate from plan mode. */
  readonly runtimePolicy?: "review_read_only";
}

export interface NativeSessionState {
  readonly binding: NativeSessionBinding;
  readonly name?: string;
  readonly streaming: boolean;
  readonly compacting: boolean;
  readonly pendingMessages: number;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly permissionMode: PermissionMode;
  /** Current Backend-native Plan mode when it can be observed exactly. */
  readonly planMode?: boolean;
  readonly usage?: UsageSnapshot;
  /** Current Backend-native automatic context-compaction policy when observable. */
  readonly autoCompaction?: boolean;
  /** Current Backend-native automatic retry policy when observable. */
  readonly autoRetry?: boolean;
  /** Optional closed, Backend-namespaced detail for a durable live observation. */
  readonly pi?: Extract<PiEventMetadata["payload"], { readonly case: "nativeState" }>["value"];
}

/**
 * A Backend-owned projection of one native history entry into the public event
 * model. Native entry taxonomies and raw persistence objects never cross the
 * Adapter boundary. The three identity fields are opaque to Orchestrator and exist
 * only to derive stable, collision-checked product Event IDs.
 */
export interface NativeHistoryProjectedEvent {
  readonly nativeEntryId: string;
  readonly nativeParentEntryId?: string;
  readonly nativeRewindBefore?: import("./types.js").NativeNavigationTarget;
  readonly projectionKind: string;
  readonly contentIndex: number;
  readonly emittedAt?: number;
  readonly payload: EventPayload;
  readonly metadata?: AdapterEventMetadata;
  /** A failed native assistant reply and, when observed, its immediate omission from model context. */
  readonly terminalFailure?: { readonly error: PublicError; readonly omissionEntryId?: string };
  /** Observations that may advance on replay; retain their first recorded values. */
  readonly observedMetadataFields?: readonly string[];
}

export interface NativeHistoryProjection {
  readonly events: readonly NativeHistoryProjectedEvent[];
  readonly activeEntryId?: string;
  /** Explicitly observed current navigation position; absence is unavailable. */
  readonly activeNavigationTarget?: import("./types.js").NativeNavigationTarget;
  /** Complete active native parent chain, including entries with no public projection. */
  readonly activeLineage?: readonly {
    readonly entryId: string;
    readonly parentEntryId?: string;
  }[];
  /** Optional typed Backend detail for the public native_session_changed marker. */
  readonly activeEntryMetadata?: AdapterEventMetadata;
}

export interface DurableNativeDispatchPreparation {
  /** Adapter-owned digest of the exact native user entry about to be persisted. */
  readonly inputFingerprint: string;
  /** Persistence-confirmed active history immediately before native dispatch. */
  readonly nativeHistory: NativeHistoryProjection;
}

export interface SessionTreeNode {
  readonly entryId: string;
  readonly parentId?: string;
  /** Native entry taxonomy (for Pi, for example `message` or `compaction`). */
  readonly kind: string;
  /** Message role is orthogonal to the native entry taxonomy. */
  readonly role?: "user" | "assistant" | "toolResult" | "custom";
  readonly label?: string;
  readonly timestamp: number;
  readonly children: readonly SessionTreeNode[];
}

export interface SessionTree {
  readonly roots: readonly SessionTreeNode[];
  readonly leafId?: string;
}

/**
 * Result of deriving a native session from a selected tree entry. Some native
 * runtimes return the selected user text so the product can restore it in the
 * new Session's composer without re-reading opaque native persistence.
 */
export interface NativeSessionForkResult {
  readonly binding: NativeSessionBinding;
  readonly editorText?: string;
}

/** Host-owned adoption and cleanup authority for one native derivation.
 * Register a distinct native binding synchronously as soon as its identity is
 * known, before subsequent validation or runtime cleanup can fail. A successful
 * registration transfers that binding to the Host, even if the source was
 * cancelled. Keep this authority separate from the source runtime context. */
export interface NativeSessionDerivation {
  readonly sessionId: SessionId;
  /** Exact workspace authority for the detached native child. It may differ
   * from the source context only when the Backend advertises workspace.derive. */
  readonly target: TargetDescriptor;
  /** A native completed assistant boundary, never the current streaming tail.
   * The Backend must independently prove this prefix before creating a child. */
  readonly completedSnapshot?: { readonly kind: "completed_assistant"; readonly nativeBoundaryId: string };
  /** The verified product row selected by the ordinary message Fork action. */
  readonly messageFork?: {
    readonly role: "assistant" | "user";
    readonly nativeEntryId: string;
    readonly assertCurrent: () => void;
  };
  /** The original user node on an inactive branch of an ordinary local Pi tree. */
  readonly nativeTreeFork?: { readonly assertCurrent: () => void };
  readonly recordBinding: (binding: NativeSessionBinding) => void;
}

/** Backend-neutral authority for an Adapter-owned durable derivation lifecycle.
 * The Host persists the matching Product receipt before calling the Adapter,
 * then uses this exact identity to adopt or clean up the native-side operation
 * without replaying the original fork or clone. */
export interface NativeSessionDerivationLifecycle {
  readonly operationId: string;
  readonly kind: "fork" | "clone" | "navigate";
  readonly navigationTarget?: NativeNavigationTarget;
  readonly sourceSessionId: SessionId;
  readonly sourceBinding: NativeSessionBinding;
  readonly sessionId: SessionId;
  readonly sourceTarget: TargetDescriptor;
  readonly target: TargetDescriptor;
  readonly binding?: NativeSessionBinding;
}

/** Host authority for a navigation that may replace this product Session's
 * native context. Register the new binding before any subsequent await. */
export interface NativeSessionNavigation {
  readonly recordBinding: (binding: NativeSessionBinding) => void;
}

export type NativeSessionNavigationResult =
  | { readonly kind: "in_place" }
  | {
      readonly kind: "replacement";
      /** A distinct detached native context with a strictly newer generation. */
      readonly binding: NativeSessionBinding;
      readonly nativeHistory: NativeHistoryProjection;
    };

/** Opaque native persistence bytes suitable for a user-authorized portable package. */
export interface PortableNativeSession {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly nativeSessionId: string;
  /** Exact binding references whose retained prefix bytes are embedded in this snapshot. */
  readonly sourceNativeReferences?: readonly string[];
}

export interface StoredPortableNativeSessionInput {
  readonly target: TargetDescriptor;
  readonly binding: NativeSessionBinding;
  readonly assertCurrent: () => void;
}

export interface PortableNativeMessageIdentity {
  readonly entryId: string;
  readonly role: "user" | "assistant";
}

/** Local native workspace data captured by the import owner, outside the portable package contract. */
export interface LocalNativeImportSidecar {
  readonly path: readonly string[];
  readonly bytes: Uint8Array;
}

export interface ImportPortableNativeSessionInput {
  readonly target: TargetDescriptor;
  readonly bytes: Uint8Array;
  readonly localSidecars?: readonly LocalNativeImportSidecar[];
  readonly generation: number;
  /** Receiving task's approved route, when it has an explicit model selection. */
  readonly modelSelection?: { readonly providerId: string; readonly modelId: string };
  /** Optional package-local identity. An Adapter may replace it to avoid collisions. */
  readonly nativeSessionId?: string;
  /** Product message identities to verify against the native persistence being imported. */
  readonly messageIdentities?: readonly PortableNativeMessageIdentity[];
  /** The exported native position. Null means the task start. */
  readonly activeEntryId?: string | null;
  /** Return the materialized prefix identities for a task with its own retained transcript. */
  readonly reportImportedEntryIds?: boolean;
}

export interface ImportPortableNativeSessionResult extends NativeSessionBinding {
  /** Requested identities observed with the same role in the materialized native history. */
  readonly confirmedMessageIdentities?: readonly PortableNativeMessageIdentity[];
  readonly importedEntryIds?: readonly string[];
  /** Discard only files newly staged by this invocation before the task adopts the binding. */
  readonly rollbackUnadopted?: () => Promise<void>;
}

/**
 * Redacted product-history material used only for a pending native-context
 * rebuild. The durable rebuild marker never contains these blocks.
 */
export interface ContextRebuildMessage {
  readonly role: "user" | "assistant";
  readonly blocks: readonly MessageBlock[];
}

export type ContextRebuildReason = "message_deletion" | "message_rewind" | "context_overflow" | "prompt_timeout" | "manual_restart";

export interface ContextRebuildInput {
  readonly reason: ContextRebuildReason;
  readonly messages: readonly ContextRebuildMessage[];
  /**
   * Exact redacted text injected into the replacement native context. Keeping
   * this host-authored makes the durable boundary card match the native
   * handoff instead of independently reconstructing private history.
   */
  readonly handoff: string;
}

export type RuntimeCommandInputMode = "text" | "resource_mention";

export interface BuiltinSkillIdentity {
  readonly id: "plugin_creator" | "skill_creator";
  readonly revision: string;
}

export interface RuntimeCommand {
  readonly name: string;
  readonly description: string;
  readonly source: "extension" | "skill" | "prompt" | "backend";
  readonly inputMode: RuntimeCommandInputMode;
  readonly path?: string;
  /** Exact managed Resource owner resolved inside the live runtime. */
  readonly resourceId?: string;
  /** A loaded extension command can be attributed without offering its entire package as an input mention. */
  readonly extensionResource?: {
    readonly discoveredRevision: string;
    readonly resourceVersion: string;
    readonly sessionGeneration: number;
  };
  readonly loaded: boolean;
  /** Host-attested only after an exact native loader/path observation. */
  readonly builtinSkill?: BuiltinSkillIdentity;
}

export function validCommandExtensionResource(value: unknown): value is NonNullable<RuntimeCommand["extensionResource"]> {
  if (!value || typeof value !== "object") return false;
  const { discoveredRevision, resourceVersion, sessionGeneration } = value as Record<string, unknown>;
  return typeof discoveredRevision === "string" && /^sha256:[a-f0-9]{64}$/u.test(discoveredRevision)
    && typeof resourceVersion === "string" && /^[1-9][0-9]{0,19}$/u.test(resourceVersion) && BigInt(resourceVersion) <= 18_446_744_073_709_551_615n
    && typeof sessionGeneration === "number" && Number.isSafeInteger(sessionGeneration) && sessionGeneration > 0;
}

export interface NativeMemoryResetResult {
  /** Omitted when the native owner does not expose a trustworthy count. */
  readonly removedEntries?: number;
  /** Omitted when the native owner does not expose a trustworthy target count. */
  readonly removedTargets?: number;
}

export interface NativeMemoryStatus {
  /** Effective native-runtime enablement; omitted when it cannot be read authoritatively. */
  readonly enabled?: boolean;
  /** Omitted when the native owner cannot produce a trustworthy count. */
  readonly entryCount?: number;
  /** Private storage size metadata; public projections may deliberately omit it. */
  readonly sizeBytes?: number;
}

export interface RuntimeResource {
  readonly id: string;
  readonly kind: "extension" | "skill" | "prompt" | "package";
  readonly name: string;
  /** Private service seed provenance, never accepted from a client manifest. */
  readonly trustedBuiltin?: BuiltinSkillIdentity;
  readonly source: string;
  readonly state: "discovered" | "approved" | "loaded" | "disabled" | "error";
  /** Exact content revision captured into this immutable runtime snapshot. */
  readonly revision?: string;
  /** Exact managed-resource entity revision captured at runtime assembly. */
  readonly resourceVersion?: bigint;
  /** Optional runtime-private copied path used when a Backend proves loading
   * through a filesystem-backed runtime. In-memory runtime snapshots omit it. */
  readonly runtimePath?: string;
  /** Product runtime generation that made the observation. Required for loaded promotion. */
  readonly runtimeGeneration?: number;
  readonly version?: string;
  /** Path-free provenance for a Skill installed from a user-owned market. */
  readonly market?: {
    readonly sourceId: string;
    readonly sourceRevision: bigint;
    readonly entryId: string;
    readonly entryRevision: bigint;
    readonly entryContentRevision: string;
    readonly installedContentRevision: string;
  };
  readonly detail?: string;
}

/**
 * Display-safe resource usage for one Backend runtime rooted in a process on
 * the service node. Command lines, executable paths, environment values, and
 * native Session references are deliberately not representable here.
 */
interface RuntimeProcessUsageBase {
  readonly pid: number;
  readonly cpuPercent: number;
  readonly memoryKb: number;
  readonly processCount: number;
}

/** Shared Backend infrastructure with no truthful product Session owner. */
export interface RuntimeControlPlaneProcessUsage extends RuntimeProcessUsageBase {
  readonly role: "control-plane";
  readonly terminable: false;
  readonly sessionId?: never;
  readonly generation?: never;
  readonly processInstanceId?: never;
}

/** Process root owned by one exact product Session runtime generation. */
export interface RuntimeTaskHostProcessUsage extends RuntimeProcessUsageBase {
  readonly role: "task-host";
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly terminable: boolean;
  /** Opaque spawn-instance fence. It contains no OS path or command content. */
  readonly processInstanceId?: string;
}

export type RuntimeProcessUsage = RuntimeControlPlaneProcessUsage | RuntimeTaskHostProcessUsage;

export interface RuntimeProcessUsageSnapshot {
  readonly capturedAt: number;
  readonly processes: readonly RuntimeProcessUsage[];
}

export interface TerminateRuntimeProcessInput {
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly pid: number;
  readonly processInstanceId: string;
}

/** Display-safe provenance for one tool observed inside a live Backend runtime. */
export interface RuntimeToolSourceInfo {
  readonly path: string;
  readonly source: string;
  readonly scope: "user" | "project" | "temporary";
  readonly origin: "package" | "top-level";
  readonly baseDir?: string;
}

/**
 * Session-scoped tool registry observed from the running Backend. Permission
 * and streaming hints are deliberately absent because a dynamic registry may
 * expose only schemas and active membership.
 */
export interface RuntimeToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: DynamicInputSchema;
  readonly promptGuidelines: readonly string[];
  readonly active: boolean;
  readonly sourceInfo: RuntimeToolSourceInfo;
  /** Exact managed Resource owner resolved inside the live runtime. */
  readonly resourceId?: string;
}

export interface RuntimeToolCatalog {
  readonly runtimeGeneration: number;
  readonly observedAt: number;
  readonly tools: readonly RuntimeToolDescriptor[];
}

/** A user-initiated command executed by the Backend in the Target workspace. */
export interface UserShellInput {
  readonly command: string;
  readonly excludeFromContext: boolean;
}

/** Backend-neutral completion state for a user-initiated workspace command. */
export interface UserShellResult {
  readonly output: string;
  readonly exitCode?: number;
  readonly cancelled: boolean;
  readonly truncated: boolean;
  /** Redacted complete output when Pi truncated the inline RPC response. */
  readonly artifact?: BlobRef;
}

/** Ephemeral, tool-free inference owned by one exact local Backend instance. */
export interface NativeTextInferenceInput {
  readonly system: string;
  readonly user: string;
  readonly timeoutMs: number;
  /** Set by the node's global maintenance scheduler for its multi-Home review. */
  readonly purpose?: "memory_tidy";
  readonly signal: AbortSignal;
  readonly backendInstanceGeneration: number;
  readonly assertCurrent: () => void;
  readonly assertModelAllowed: (providerId: string, modelId: string) => void;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly maxTokens?: number;
  /** Immutable message attachments; no filesystem reference or tool authority. */
  readonly images?: readonly { readonly data: Uint8Array; readonly mimeType: string }[];
}

export const NATIVE_TEXT_INFERENCE_STANDARD_MAX_TIMEOUT_MS = 90_000;
export function validNativeTextInferenceTimeout(input: Pick<NativeTextInferenceInput, "purpose" | "timeoutMs">): boolean {
  const maximum = input.purpose === "memory_tidy" ? 12 * 60_000 : NATIVE_TEXT_INFERENCE_STANDARD_MAX_TIMEOUT_MS;
  return Number.isSafeInteger(input.timeoutMs) && input.timeoutMs >= 1_000 && input.timeoutMs <= maximum;
}

export function modelAutoCompactionThreshold(context: AdapterContext, providerId?: string, modelId?: string): number | undefined {
  if (!providerId || !modelId || context.runtimePolicy === "review_read_only" || context.hostedExecution) return undefined;
  const pct = context.resolveModelAutoCompactionThreshold?.({ providerId, modelId });
  if (pct !== undefined && (!Number.isInteger(pct) || pct < 50 || pct > 95)) throw new RangeError("Invalid model auto-compaction percentage.");
  return pct;
}

export function modelImageInputOverride(context: AdapterContext, providerId?: string, modelId?: string): boolean | undefined {
  if (!providerId || !modelId || context.target.remoteWorkspace || context.runtimePolicy === "review_read_only" || context.hostedExecution) return undefined;
  return context.resolveModelImageInputOverride?.({ providerId, modelId });
}

export function nativeTextInferenceImages(input: NativeTextInferenceInput): NonNullable<NativeTextInferenceInput["images"]> {
  const images = input.images ?? [];
  if (images.length > 40 || images.reduce((sum, image) => sum + image.data.byteLength, 0) > 20 * 1024 * 1024
    || images.some(image => !(image.data instanceof Uint8Array) || image.data.byteLength < 1 || image.data.byteLength > 5 * 1024 * 1024
      || !/^image\/(?:png|jpeg|gif|webp)$/u.test(image.mimeType))) throw new Error("Image attachments exceed the isolated inference capability.");
  return images;
}

export interface BackgroundWorkflowPhase {
  readonly index: number;
  readonly title: string;
  readonly detail?: string;
}

export interface BackgroundWorkflowAgent {
  readonly label: string;
  readonly state: string;
  readonly agentId?: string;
  readonly model?: string;
  readonly phaseTitle?: string;
  readonly phaseIndex?: number;
  readonly attempt?: number;
  readonly lastToolName?: string;
  readonly lastToolSummary?: string;
  readonly resultPreview?: string;
  readonly durationMs?: number;
  readonly error?: string;
}

export interface BackgroundWorkflowProgress {
  readonly runId: string;
  readonly status: string;
  readonly workflowName?: string;
  readonly agentCount?: number;
  readonly totalTokens?: number;
  readonly totalToolCalls?: number;
  readonly durationMs?: number;
  readonly phases: readonly BackgroundWorkflowPhase[];
  readonly agents: readonly BackgroundWorkflowAgent[];
  readonly logs: readonly string[];
}

/** Only the Host supplies adopted bindings; clients never choose native paths. */
export interface BackgroundWorkflowReadInput {
  readonly sessionId: SessionId;
  readonly target: TargetDescriptor;
  readonly bindings: readonly NativeSessionBinding[];
  readonly taskId: string;
  readonly maximumBytes: number;
  readonly signal?: AbortSignal;
  assertCurrent(): void;
}

export interface BackgroundTaskOutputResult {
  readonly status: "available" | "unavailable" | "failed";
  readonly text: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly modifiedAtMs?: number;
  readonly capturedAtMs: number;
  readonly workflow?: BackgroundWorkflowProgress;
}

export interface NativeSubscriptionAuthority {
  readonly accountKey: string;
  assertCurrent(): void;
}

export interface BackendAdapter {
  readonly id: string;
  /** Returns a currently active native turn owned by the specified durable input. */
  captureSteerTurnId?(sessionId: SessionId, owner: import("./types.js").NativeTurnOwner): string | undefined;
  /** Native execution support, separate from remote HTTP model inference. */
  readonly hostedExecutionCapabilities?: { readonly toolsOnSource: true; readonly isolatedGuests: boolean } | undefined;
  /** Text review channels do not implicitly expose plugin one-shot inference. */
  readonly nativeTextInferenceCapabilities?: { readonly pluginOneshot: true; readonly maxTokens: boolean };
  describe(): Promise<BackendDescriptor>;
  /** Service-private account proof for a deferred native subscription effect. */
  captureNativeSubscriptionAuthority?(providerId: string, signal?: AbortSignal): Promise<NativeSubscriptionAuthority | undefined>;
  /** Account equality within one authorized pairing audience. Issuers retain credentials and identities locally. */
  captureSubscriptionFingerprint?(providerId: string, audience: string, signal?: AbortSignal): Promise<{
    readonly fingerprint: string; assertCurrent(): void;
  } | undefined>;
  /** Optional native-account inference; never borrows a product Session or its tools. */
  inferNativeText?(input: NativeTextInferenceInput): Promise<string>;
  /** A prepared remote registration has a live source but no stored Target yet. */
  validateTarget(target: TargetDescriptor, assertPreparedRemoteCurrent?: () => void): Promise<void>;
  /** Adopt an authorized display-name-only edit into an already active runtime. */
  adoptTargetDisplayNameChange?(targetId: string, previousRevision: bigint, currentRevision: bigint): void;
  /** Resolve and validate an opaque native reference without starting a runtime. */
  resolveNativeSessionReference?(
    nativeReference: string,
    target: TargetDescriptor,
    generation: number
  ): Promise<NativeSessionBinding>;
  /** Discover native sessions only through the Adapter that owns the Target. */
  listNativeSessions?(target: TargetDescriptor): Promise<readonly NativeSessionCandidate[]>;
  /** Scan the Adapter-owned local profile without requiring a pre-existing Target. */
  scanNativeSessionCatalog?(): Promise<NativeSessionCatalogResult>;
  /** Read-only project-scoped discovery. This does not confer import capability. */
  scanNativeSessionPreviewCatalog?(projectDirectories: readonly string[]): Promise<NativeSessionCatalogResult>;
  /** Only accepts the exact entry obtained from this Adapter's own scan. Never starts a runtime. */
  readNativeSessionPreview?(entry: NativeSessionCatalogEntry): Promise<NativeSessionPreview>;
  /** Short textual display history for a confirmed local catalog binding. No runtime or navigation is acquired. */
  readBoundNativeCatalogHistory?(input: {
    readonly binding: NativeSessionBinding;
    readonly target: TargetDescriptor;
    readonly signal: AbortSignal;
  }): Promise<NativeSessionPreview["messages"] | undefined>;
  /** Convert an entry returned by the Adapter's catalog into a dormant binding without starting a runtime. */
  bindCatalogSession?(
    entry: NativeSessionCatalogEntry,
    generation: number,
    /** Persist this exact effect owner before any native profile write; unused by read-only binds. */
    claimMaterialization: (claim: {
      readonly binding: NativeSessionBinding;
      readonly recoveryReference: string;
    }) => Promise<void>
  ): Promise<NativeSessionBinding>;
  /** Read-only proof for one persisted, pre-adoption catalog materialization owner. */
  inspectCatalogSessionMaterialization?(
    binding: NativeSessionBinding,
    recoveryReference: string
  ): Promise<"present" | "absent" | "unknown">;
  createSession(input: CreateNativeSessionInput, context: AdapterContext): Promise<NativeSessionBinding>;
  /** An explicit local owner route selection that requires a new native history writer on the same Backend. */
  requiresModelProviderHandoff?(providerId: string, context: AdapterContext): Promise<boolean>;
  /** An observed new thread may have no materialized history for the native fork API. */
  hasEmptyModelProviderHandoffSource?(binding: NativeSessionBinding, context: AdapterContext): boolean;
  forkSessionForModel?(binding: NativeSessionBinding, input: CreateNativeSessionInput, context: AdapterContext): Promise<NativeSessionBinding>;
  resumeSession(binding: NativeSessionBinding, context: AdapterContext): Promise<NativeSessionState>;
  /** An idle local runtime actually exited, so the same durable binding can be resumed before dispatch. */
  hasConfirmedIdleSessionExit?(sessionId: SessionId, binding: NativeSessionBinding): boolean;
  inspectSession(binding: NativeSessionBinding, context: AdapterContext): Promise<NativeSessionState>;
  /** Observe the original live turn without activating or resuming a native Session. */
  readLiveTurnRunning?(binding: NativeSessionBinding, context: AdapterContext): boolean | undefined | Promise<boolean | undefined>;
  /**
   * Side-effect-free check of one exact old native binding before reconciling an
   * uncertain delete. `absent` must be backed by the adapter's own storage
   * authority; an unavailable runtime, changed owner, or ambiguous response is
   * `unknown`, never evidence of deletion.
   */
  inspectNativeSessionDeletion?(
    binding: NativeSessionBinding,
    context: AdapterContext
  ): Promise<"present" | "absent" | "unknown">;
  detachSession?(binding: NativeSessionBinding, context: AdapterContext): Promise<void>;
  closeSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void>;
  deleteSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void>;
  /** True only when native persistence can be deleted without activating its parent runtime. */
  supportsDetachedSessionDeletion?(context: AdapterContext): boolean;
  /**
   * Classify an input that may bypass a live native compaction barrier. Most
   * inputs return undefined and stay in the durable product queue. A Backend
   * may return the exact disposition required for a natively immediate input
   * such as a catalogued extension command.
   */
  dispatchDuringCompaction?(
    input: PromptInput,
    context: AdapterContext
  ): Promise<PromptInput["disposition"] | undefined>;
  send(input: PromptInput, context: AdapterContext): Promise<void>;
  /**
   * Compose one exact native input, durably fence it through the supplied
   * callback, then dispatch those same bytes. Runtimes that can outlive the
   * service use this instead of `send`; synchronous commands that do not
   * persist a native user entry may deliberately use ordinary fail-closed send.
   */
  sendWithDurableNativeDispatchFence?(
    input: PromptInput,
    context: AdapterContext,
    persistFence: (preparation: DurableNativeDispatchPreparation) => Promise<void>
  ): Promise<void>;
  abort(context: AdapterContext): Promise<void>;
  setModel(providerId: string, modelId: string, context: AdapterContext): Promise<ProviderModel>;
  /** Read only the original live thread. Never launch, resume or switch accounts for inspection. */
  peekCodexContext?(
    session: Pick<SessionDescriptor, "id" | "targetId" | "backendId" | "binding" | "providerId" | "modelId">,
    backendInstanceGeneration: number,
    desired?: { readonly window?: number; readonly threshold?: number }
  ): { readonly contextWindowTokens: number; readonly autoCompactLimitTokens: number; readonly pendingApply: boolean } | undefined;
  /** Refresh an already attached idle runtime. Resolve only after native configuration is confirmed. */
  refreshModelWorkingContext?(context: AdapterContext): Promise<void>;
  setEffort(level: string, context: AdapterContext): Promise<void>;
  /** Apply the service-tier policy for subsequent Provider requests. */
  setFastMode(enabled: boolean | "ultrafast", context: AdapterContext): Promise<void>;
  setPermissionMode(mode: PermissionMode, context: AdapterContext): Promise<void>;
  setPlanMode(enabled: boolean, context: AdapterContext): Promise<void>;
  /** Hot-replace ordered policy authority without starting a sleeping runtime. */
  setPolicySnapshot?(context: AdapterContext): Promise<void>;
  /** Atomically replace the invocation's approved extra-directory policy. */
  setExtraDirectories?(directories: readonly ApprovedDirectory[], context: AdapterContext): Promise<void>;
  compact(customInstructions: string | undefined, context: AdapterContext): Promise<"compacted" | "noop">;
  setAutoCompaction(enabled: boolean, context: AdapterContext): Promise<void>;
  setAutoRetry(enabled: boolean, context: AdapterContext): Promise<void>;
  /** Reconcile the durable Backend-native memory preference with a live local runtime, if one exists. */
  reconcileNativeMemory?(): Promise<"immediate" | "next_session">;
  /** Read content-free status from the Backend-native memory owned by this local runtime. */
  readNativeMemoryStatus?(signal?: AbortSignal): Promise<NativeMemoryStatus>;
  /** Destructively reset only the Backend-native memory owned by this local runtime. */
  resetNativeMemory?(assertCurrent?: () => void): Promise<NativeMemoryResetResult>;
  /** Update the capability owner's default for runtimes created later. */
  configureSilentEncryptedRetry?(enabled: boolean): Promise<void>;
  /** Capability-gated transport recovery for Responses reasoning ciphertext. */
  setSilentEncryptedRetry?(enabled: boolean, context: AdapterContext): Promise<void>;
  abortRetry(context: AdapterContext): Promise<void>;
  exportSession(context: AdapterContext): Promise<BlobRef>;
  /** True when portable native relocation is supported for `target`. */
  supportsPortableNativeSession?(target: TargetDescriptor): boolean;
  /** Read native persistence without exposing its service-node path to public layers. */
  exportPortableNativeSession?(context: AdapterContext): Promise<PortableNativeSession>;
  /** Read the exact stored binding without activation. Undefined means its transcript is absent. */
  readStoredPortableNativeSession?(input: StoredPortableNativeSessionInput): Promise<PortableNativeSession | undefined>;
  /** Materialize validated native persistence beneath the Adapter-owned Session store. */
  importPortableNativeSession?(
    input: ImportPortableNativeSessionInput,
    signal: AbortSignal
  ): Promise<ImportPortableNativeSessionResult>;
  /** Retire only the specified native binding without deleting session-level child lineage. */
  deleteUnboundPortableNativeSession?(binding: NativeSessionBinding, context: AdapterContext): Promise<void>;
  getTree(context: AdapterContext): Promise<SessionTree>;
  navigateTree(
    target: import("./types.js").NativeNavigationTarget,
    summarize: boolean,
    context: AdapterContext,
    customInstructions: string | undefined,
    navigation: NativeSessionNavigation
  ): Promise<NativeSessionNavigationResult>;
  /** Preserve the source runtime and binding. Success returns a distinct,
   * registered binding whose derived runtime is already detached. */
  fork(entryId: string, context: AdapterContext, derivation: NativeSessionDerivation): Promise<NativeSessionForkResult>;
  /** Same ownership contract as fork, for the complete durable history. */
  clone(context: AdapterContext, derivation: NativeSessionDerivation): Promise<NativeSessionBinding>;
  /** True only when this exact route is durably staged by the Adapter and
   * therefore requires explicit post-Product adoption or exact cleanup. */
  ownsNativeSessionDerivationLifecycle?(lifecycle: NativeSessionDerivationLifecycle): boolean | Promise<boolean>;
  /** Adopt an already-recorded native child after the Product transaction has
   * committed. Must be idempotent for the exact operation and binding. */
  adoptNativeSessionDerivation?(
    lifecycle: NativeSessionDerivationLifecycle & { readonly binding: NativeSessionBinding },
    signal: AbortSignal
  ): Promise<void>;
  /** Clean an unadopted Adapter-owned operation. The binding is absent when a
   * crash occurred before the native child identity was reserved. The private
   * claim lets a detached remote cleanup prove the exact durable owner. */
  cleanupNativeSessionDerivation?(
    lifecycle: NativeSessionDerivationLifecycle,
    signal: AbortSignal,
    claim?: { readonly token: string }
  ): Promise<void>;
  /**
   * Replace the attached native context with a fresh same-Backend session.
   * Implementations must accept a fenced inactive or unhealthy source binding,
   * retire the attached runtime before starting the replacement, and return a
   * strictly newer generation. They must never resume or edit the replaced native
   * persistence while rebuilding it.
   */
  rebuildContext?(input: ContextRebuildInput, context: AdapterContext): Promise<NativeSessionBinding>;
  /** Reserve a durable empty replacement after the Host confirms source shutdown.
   * No native user turn is dispatched. The Host restores its private handoff
   * when activating this exact binding, including after process restart. */
  prepareRestartContext?(context: AdapterContext): Promise<NativeSessionBinding>;
  /**
   * Replace the attached native context with a truly empty same-Backend
   * session. Unlike rebuildContext, reset must not carry transcript handoff
   * content into the new native session.
   */
  resetContext?(context: AdapterContext): Promise<NativeSessionBinding>;
  /** Recover an idempotent reset whose native identity was durably reserved but
   * whose Product binding has not yet been committed. Absence is authoritative
   * only for Adapters that implement this hook. */
  recoverResetContext?(context: AdapterContext): Promise<NativeSessionBinding | undefined>;
  /** Remove an uncommitted reset replacement and its durable Adapter receipt.
   * The operation must be idempotent for the exact operationId and binding. */
  discardResetContext?(binding: NativeSessionBinding, context: AdapterContext): Promise<void>;
  /** Retire the Adapter receipt after Product truth has adopted the replacement.
   * The operation must be idempotent for the exact operationId and binding. */
  finalizeResetContext?(binding: NativeSessionBinding, context: AdapterContext): Promise<void>;
  setName(name: string, context: AdapterContext): Promise<void>;
  getCommands(context: AdapterContext): Promise<readonly RuntimeCommand[]>;
  /** Observe the exact dynamic registry of a capability-compatible live runtime. */
  getRuntimeTools?(context: AdapterContext): Promise<RuntimeToolCatalog>;
  getResources(context: AdapterContext): Promise<readonly RuntimeResource[]>;
  /** Inspect only process roots owned by this Adapter instance. */
  getRuntimeProcessUsage?(): Promise<RuntimeProcessUsageSnapshot>;
  /** Terminate only the exact spawn instance described by the complete fence. */
  terminateRuntimeProcess?(input: TerminateRuntimeProcessInput): Promise<void>;
  /**
   * Best-effort reconciliation of the node-owned process-priority policy for
   * runtimes that are already active. Adapters without a local process owner
   * omit the hook; shared settings code never infers support from their ID or
   * implementation class.
   */
  applyProcessPriorityToActive?(priority: "normal" | "low" | "lowest"): Promise<unknown>;
  /**
   * Cancel one live or durably resumable background task owned by this
   * Session. Implementations must fail closed unless the opaque task identity
   * belongs to the supplied runtime context.
   */
  cancelBackgroundTask?(context: AdapterContext, taskId: string): Promise<void>;
  /** Read only the tail of an active task's privately registered local output. */
  getBackgroundTaskOutput?(context: AdapterContext, taskId: string, maximumBytes: number): Promise<BackgroundTaskOutputResult>;
  getBackgroundWorkflowProgress?(input: BackgroundWorkflowReadInput): Promise<BackgroundTaskOutputResult>;
  /**
   * Control an observed delegated run owned by this exact product Session.
   * The Host verifies durable ownership and per-action capabilities before the
   * Adapter sees the opaque identities. Implementations must repeat their own
   * native ownership and generation checks and fail closed on uncertainty.
   */
  controlSubagent?(input: SubagentControlInput, context: AdapterContext): Promise<void>;
  /** True only when this exact action can be delivered without activating the parent runtime. */
  supportsDetachedSubagentControl?(
    action: SubagentControlInput["action"],
    context: AdapterContext
  ): boolean;
  /** Reconcile durable delegated work without activating the parent runtime. */
  observeDetachedSubagents?(context: AdapterContext): Promise<void>;
  /** Optional capability-gated user shell. Native command names stay inside the Adapter. */
  executeUserShell?(input: UserShellInput, context: AdapterContext): Promise<UserShellResult>;
  /** Abort only the user shell currently owned by this exact Session generation. */
  abortUserShell?(context: AdapterContext): Promise<void>;
  /** Read and project native append-only history at a persistence-confirmed sync point. */
  getNativeHistoryProjection?(context: AdapterContext): Promise<NativeHistoryProjection>;
  /**
   * Derive the stable opaque native user-entry identity assigned to one durable
   * product Operation. Hosts may use this only to bind that Session's retained
   * Queue input to an exact native-history entry; it must be deterministic
   * across Adapter instances and service restarts.
   */
  nativeUserEntryIdForOperation?(operationId: string): string;
  /** Fence and settle adapter-owned background transitions before a replacement generation is published. */
  quiesceForReplacement?(): Promise<void>;
  /**
   * Hard retirement for an exact, already-fenced Adapter instance. The
   * implementation may interrupt native cleanup, but it must never delete
   * durable Session evidence or act on a process it cannot still prove it
   * owns. Registry and Host use this only after graceful retirement exceeded
   * its bounded deadline.
   */
  forceDispose?(): Promise<void>;
  dispose(): Promise<void>;
}
