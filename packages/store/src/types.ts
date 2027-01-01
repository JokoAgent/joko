import type {
  ArtifactId,
  AttemptDescriptor,
  AttemptId,
  BackendDescriptor,
  BackendId,
  BlobRef,
  ConnectionId,
  EventEnvelope,
  EventId,
  EventPayload,
  InputDisposition,
  InteractionDecision,
  InteractionId,
  InteractionPayload,
  NativeSessionCatalogEntry,
  ModelPriceOverrideValues,
  ModelPriceReferenceSnapshot,
  OperationId,
  PiEventMetadata,
  PromptInput,
  PublicError,
  QueueItemDescriptor,
  QueueItemId,
  QueueState,
  RunDescriptor,
  RunId,
  RunState,
  ScheduleId,
  SessionDescriptor,
  SessionAttention,
  SessionId,
  SessionWorktreeBinding,
  SubagentRunDetail,
  SubagentRunState,
  SubagentTranscriptEntry,
  TaskTagColor,
  TaskTagDescriptor,
  TargetDescriptor,
  TargetId,
  TurnExecutionOverrides,
  ToolLeaseId,
  UnixMillis
} from "@joko/core";

export interface OperationalStoreOptions {
  readonly now?: () => number;
  readonly idFactory?: () => string;
  /** A private product owner supplies its own notification journey. */
  readonly suppressSessionNotifications?: (sessionId: string) => boolean;
  /** Product-owned readable answer projection; stored event bytes remain unchanged. */
  readonly assistantTextForSearch?: (source: string) => string;
}

export interface OperationalHistoryMaintenanceCandidate {
  readonly sessionId: string;
  readonly status: "active" | "archived" | "deleted";
  readonly updatedAt: number;
  readonly eventSequence: string;
  readonly binding: SessionDescriptor["binding"];
}

export interface OperationalHistoryMaintenanceInspection {
  readonly candidates: readonly OperationalHistoryMaintenanceCandidate[];
  readonly messageCount: number;
  readonly estimatedHistoryBytes: number;
}

export type MaintenanceKind = "history" | "artifact";
export type MaintenanceScanState = "available" | "claimed" | "expired";
export type MaintenanceJobStatus =
  | "running"
  | "completed"
  | "scan_expired"
  | "storage_changed"
  | "cancelled"
  | "failed";
export type MaintenanceEffectKind =
  | "history_binding"
  | "history_external"
  | "artifact_blob"
  | "artifact_temporary";
export type MaintenanceEffectState =
  | "pending"
  | "claimed"
  | "prepared"
  | "quarantined"
  | "completed"
  | "skipped"
  | "unknown";

export interface MaintenanceScanRecord<T = unknown> {
  readonly id: string;
  readonly kind: MaintenanceKind;
  readonly fingerprint?: string;
  readonly state: MaintenanceScanState;
  readonly payload: T;
  readonly expiresAt: UnixMillis;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
}

export interface MaintenanceJobRecord<TPayload = unknown, TResult = unknown> {
  readonly id: string;
  readonly kind: MaintenanceKind;
  readonly scanId: string;
  readonly status: MaintenanceJobStatus;
  readonly phase: string;
  readonly percent: number;
  readonly cancellable: boolean;
  readonly cancelRequested: boolean;
  readonly payload: TPayload;
  readonly result?: TResult;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
}

export interface MaintenanceEffectRecord<T = unknown> {
  readonly jobId: string;
  readonly id: string;
  readonly kind: MaintenanceEffectKind;
  readonly state: MaintenanceEffectState;
  readonly payload: T;
  readonly updatedAt: UnixMillis;
}

export interface ConnectionRecord {
  readonly id: ConnectionId;
  readonly deviceId: string;
  readonly name: string;
  readonly authKeyDigest: string;
  readonly state: "active" | "revoked";
  readonly pairedAt: UnixMillis;
  readonly lastSeenAt?: UnixMillis;
  readonly revokedAt?: UnixMillis;
  readonly revision: bigint;
}

export type DeviceKind = "unspecified" | "web" | "desktop" | "service" | "mobile";

export interface DeviceRecord {
  readonly id: string;
  readonly name: string;
  readonly defaultName: string;
  readonly manualName?: string;
  readonly kind: DeviceKind;
  readonly platform: string;
  readonly appVersion: string;
  readonly state: "active" | "revoked";
  /** Owner opt-in for this Device to accept control from another paired Device. */
  readonly remoteControlEnabled: boolean;
  readonly pairedAt: UnixMillis;
  readonly lastSeenAt?: UnixMillis;
  readonly revokedAt?: UnixMillis;
  readonly revision: bigint;
}

export interface CreateDeviceInput {
  readonly id: string;
  readonly defaultName: string;
  readonly manualName?: string;
  readonly kind?: DeviceKind;
  readonly platform?: string;
  readonly appVersion?: string;
  readonly pairedAt?: UnixMillis;
}

export interface RevokedDeviceResult {
  readonly device: DeviceRecord;
  readonly connections: readonly ConnectionRecord[];
}

export type MobilePushProvider = "apns" | "fcm" | "android_direct";
export type MobilePushEnvironment = "apns_sandbox" | "apns_production" | "fcm" | "android_direct";
export type MobilePushLocale = "en" | "zh-CN" | "zh-TW" | "ja" | "ko";

export function mobilePushProviderForEnvironment(environment: MobilePushEnvironment): MobilePushProvider {
  return environment === "fcm" || environment === "android_direct" ? environment : "apns";
}

export function mobilePushPlatform(provider: MobilePushProvider): "android" | "ios" {
  return provider === "apns" ? "ios" : "android";
}

/** Ciphertext-only representation accepted by Store. Raw device tokens and
 * scoped revocation secrets stay behind the Orchestrator credential vault. */
export interface SealedMobilePushCredential {
  readonly algorithm: "aes-256-gcm";
  readonly nonce: string;
  readonly ciphertext: string;
  readonly tag: string;
}

export interface MobilePushRegistrationRecord {
  readonly id: string;
  readonly connectionId: string;
  readonly deviceId: string;
  readonly provider: MobilePushProvider;
  readonly environment: MobilePushEnvironment;
  readonly locale: MobilePushLocale;
  readonly tokenDigest: string;
  readonly sealedToken: SealedMobilePushCredential;
  readonly revocationSecretDigest: string;
  readonly sealedRevocationSecret: SealedMobilePushCredential;
  readonly expiresAt: UnixMillis;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface PutMobilePushRegistrationInput {
  readonly id: string;
  readonly connectionId: string;
  readonly deviceId: string;
  readonly expectedDeviceRevision: bigint;
  readonly environment: MobilePushEnvironment;
  readonly locale: MobilePushLocale;
  readonly previewEnabled?: boolean;
  readonly groupPreviewEnabled?: boolean;
  readonly tokenDigest: string;
  readonly sealedToken: SealedMobilePushCredential;
  readonly revocationSecretDigest: string;
  readonly sealedRevocationSecret: SealedMobilePushCredential;
  readonly expiresAt: UnixMillis;
  readonly now?: UnixMillis;
}

export type MobilePushDeliveryStatus = "pending" | "dispatching" | "delivered" | "failed" | "unknown";

export interface NetworkPushTarget {
  readonly roomId: string;
  readonly joinId: string;
  readonly hostServerId: string;
  readonly memberId: string;
  readonly preferenceRevision: bigint;
  readonly messageId: string;
  readonly threadRootId: string;
  readonly sequence: bigint;
}

export type MobilePushDeliveryRecord = ({
  readonly kind: "group-message";
  readonly network: NetworkPushTarget;
  readonly sessionId?: never;
} | {
  readonly kind: "done" | "awaiting" | "error";
  readonly sessionId: string;
  readonly network?: never;
}) & {
  readonly id: string;
  readonly registrationId: string;
  readonly groupId?: string;
  readonly groupTitle?: string;
  readonly subjectCursor: bigint;
  readonly subjectGeneration: number;
  readonly messageId?: string;
  readonly messageEventId?: string;
  readonly status: MobilePushDeliveryStatus;
  readonly availableAt: UnixMillis;
  readonly attempts: number;
  readonly claimToken?: string;
  readonly claimedAt?: UnixMillis;
  readonly outcomeCode?: string;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface ClaimedMobilePushDelivery {
  readonly delivery: MobilePushDeliveryRecord;
  readonly registration: MobilePushRegistrationRecord;
}

export interface PairingRecord {
  readonly id: string;
  readonly codeDigest: string;
  readonly label?: string;
  readonly device?: CreateDeviceInput;
  readonly expiresAt: UnixMillis;
  readonly consumedAt?: UnixMillis;
  readonly consumedConnectionId?: ConnectionId;
  readonly createdAt: UnixMillis;
  readonly revision: bigint;
}

export interface CreatePairingInput {
  readonly id: string;
  readonly codeDigest: string;
  readonly label?: string;
  readonly device?: CreateDeviceInput;
  readonly expiresAt: UnixMillis;
  readonly createdAt?: UnixMillis;
}

export interface ConsumePairingInput {
  readonly pairingId: string;
  readonly codeDigest: string;
  readonly connectionId: ConnectionId;
  readonly connectionName: string;
  readonly device?: CreateDeviceInput;
  readonly authKeyDigest: string;
  readonly consumedAt?: UnixMillis;
}

export interface PrunePairingsOptions {
  /** Delete unused challenges whose expiry is at or before this cutoff. */
  readonly expiredBefore: UnixMillis;
  /** Keep recently issued challenges for durable issuance rate limiting. */
  readonly expiredCreatedBefore?: UnixMillis;
  /** Delete consumed challenges consumed at or before this audit-retention cutoff. */
  readonly consumedBefore: UnixMillis;
}

export interface StoredBackend {
  readonly descriptor: BackendDescriptor;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

/** Durable process-instance generation authority for one stable Backend ID. */
export interface BackendInstanceGenerationAuthority {
  readonly backendId: BackendId;
  readonly adapterKind: string;
  /** Highest generation ever handed to a candidate, including failed candidates. */
  readonly highWaterGeneration: number;
  /** Descriptor generation currently published to readers, if one has been published. */
  readonly currentGeneration?: number;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface BackendInstanceGenerationReservation extends BackendInstanceGenerationAuthority {
  /** Newly reserved candidate generation. It is never returned by a later reservation. */
  readonly generation: number;
  /** Current descriptor generation observed atomically with this reservation. */
  readonly expectedCurrentGeneration?: number;
}

export type BackendDescriptorPublication =
  | {
      readonly status: "published";
      readonly backend: StoredBackend;
      readonly authority: BackendInstanceGenerationAuthority;
    }
  | {
      readonly status: "stale";
      readonly current?: StoredBackend;
      readonly authority: BackendInstanceGenerationAuthority;
    };

export interface StoredTarget {
  readonly descriptor: TargetDescriptor;
  readonly metadata: unknown;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface ManagedTargetTrashIntent {
  readonly format: 1;
  readonly operationId: string;
  readonly bodyHash: string;
  readonly managedRoot: string;
  readonly workspaceRoot: string;
  readonly trashPath: string;
  readonly directory: { readonly device: string; readonly inode: string; readonly birthtime: string };
  readonly startedAt: UnixMillis;
  readonly previousState?: string;
}

export function isTargetDeleted({ metadata }: StoredTarget): boolean {
  return typeof metadata === "object" && metadata !== null
    && "deletedAt" in metadata && metadata.deletedAt !== undefined;
}

export interface DeviceControlRelationRecord {
  readonly controllerDeviceId: string;
  readonly targetDeviceId: string;
  readonly outboundEnabled: boolean;
  readonly inboundAllowed: boolean;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export const REMOTE_HOST_FAILURE_CODES = [
  "aborted",
  "authentication_failed",
  "connection_failed",
  "connection_timeout",
  "connector_protocol",
  "connector_unavailable",
  "host_key_changed",
  "host_key_conflict",
  "host_key_invalid",
  "host_key_missing",
  "host_key_store_corrupt",
  "host_key_store_missing",
  "host_key_store_unreadable",
  "host_key_store_write_failed",
  "node_key_changed",
  "node_key_unavailable"
] as const;

export type RemoteHostFailureCode = (typeof REMOTE_HOST_FAILURE_CODES)[number];
export type RemoteHostSource = "manual" | "ssh_config";
export type RemoteHostStatus = "disconnected" | "connecting" | "authenticating" | "ready" | "failed";
export type RemoteHostAuthenticationMode = "system_agent" | "private_key" | "node_key";

export interface RemoteHostNodeKey {
  readonly id: string;
  readonly expectedFingerprint: string;
}

export interface RemoteHostScope {
  readonly ownerId: string;
  readonly targetId: TargetId;
}

export interface RemoteHostTrustPin {
  readonly algorithm: string;
  readonly fingerprint: string;
  readonly pinnedAt: UnixMillis;
}

export interface RemoteHostStatusSnapshot {
  readonly state: RemoteHostStatus;
  readonly changedAt: UnixMillis;
  readonly failure?: {
    readonly code: RemoteHostFailureCode;
    readonly retryable: boolean;
  };
}

export type RemoteHostAgentProxy =
  | {
      readonly enabled: true;
      readonly mode: "tunnel";
      readonly localHost: "127.0.0.1" | "::1" | "localhost";
      readonly localPort: number;
      readonly remotePort: number;
    }
  | {
      readonly enabled: true;
      readonly mode: "env";
      readonly proxyUrl: string;
    };

export interface RemoteHostRecord extends RemoteHostScope {
  readonly id: string;
  readonly displayName?: string;
  readonly hostname: string;
  readonly port: number;
  readonly user: string;
  readonly source: RemoteHostSource;
  readonly autoConnect: boolean;
  readonly autoConnectRevision: bigint;
  readonly authenticationMode: RemoteHostAuthenticationMode;
  /** Opaque identifier only; credential material belongs in the credential channel. */
  readonly credentialReferenceId?: string;
  readonly nodeKey?: RemoteHostNodeKey;
  readonly agentProxy?: RemoteHostAgentProxy;
  readonly trust?: RemoteHostTrustPin;
  readonly status: RemoteHostStatusSnapshot;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface CreateRemoteHostInput extends RemoteHostScope {
  readonly id: string;
  readonly displayName?: string;
  readonly hostname: string;
  readonly port?: number;
  readonly user: string;
  readonly source: RemoteHostSource;
  /** Defaults to private_key when a reference is supplied, otherwise system_agent. */
  readonly authenticationMode?: RemoteHostAuthenticationMode;
  readonly credentialReferenceId?: string;
  readonly nodeKey?: RemoteHostNodeKey;
  readonly agentProxy?: RemoteHostAgentProxy;
  readonly createdAt?: UnixMillis;
}

export interface UpdateRemoteHostInput extends RemoteHostScope {
  readonly id: string;
  readonly expectedRevision: bigint;
  /** Null or empty clears custom display name; undefined keeps it unchanged. */
  readonly displayName?: string | null;
  readonly hostname?: string;
  readonly port?: number;
  readonly user?: string;
  readonly source?: RemoteHostSource;
  readonly authenticationMode?: RemoteHostAuthenticationMode;
  /** Null explicitly clears the reference; undefined keeps it unchanged. */
  readonly credentialReferenceId?: string | null;
  /** Null explicitly clears the node identity; undefined keeps it unchanged. */
  readonly nodeKey?: RemoteHostNodeKey | null;
  /** Null explicitly clears the agent proxy; undefined keeps it unchanged. */
  readonly agentProxy?: RemoteHostAgentProxy | null;
  readonly updatedAt?: UnixMillis;
}

export interface SetRemoteHostAutoConnectInput extends RemoteHostScope {
  readonly id: string;
  readonly expectedRevision: bigint;
  readonly expectedAutoConnectRevision: bigint;
  readonly enabled: boolean;
}

export type UpdateRemoteHostStatusInput = RemoteHostScope & {
  readonly id: string;
  readonly expectedRevision: bigint;
  readonly changedAt?: UnixMillis;
} & (
  | { readonly state: "failed"; readonly failureCode: RemoteHostFailureCode }
  | {
      readonly state: Exclude<RemoteHostStatus, "failed">;
      readonly failureCode?: never;
    }
);

export interface PinRemoteHostTrustInput extends RemoteHostScope {
  readonly id: string;
  readonly expectedRevision: bigint;
  readonly algorithm: string;
  readonly fingerprint: string;
  readonly pinnedAt?: UnixMillis;
}

export interface ClearRemoteHostTrustInput extends RemoteHostScope {
  readonly id: string;
  readonly expectedRevision: bigint;
  readonly clearedAt?: UnixMillis;
}

export interface DeleteRemoteHostInput extends RemoteHostScope {
  readonly id: string;
  readonly expectedRevision: bigint;
}

export function remoteHostFailureIsRetryable(code: RemoteHostFailureCode): boolean {
  return code === "aborted" || code === "connection_failed" ||
    code === "connection_timeout" || code === "connector_unavailable";
}

export interface StoredSession {
  readonly descriptor: SessionDescriptor;
  readonly revision: bigint;
}

export interface TaskTagRecord extends TaskTagDescriptor {}

export interface TaskTagDeletePreview {
  readonly tagId: string;
  readonly affectedSessionCount: number;
  readonly tagRevision: bigint;
  readonly associationRevision: bigint;
}

export interface CreateTaskTagInput {
  readonly originSessionId: SessionId;
  readonly name: string;
  readonly color: TaskTagColor;
  readonly expectedCatalogRevision: bigint;
  readonly presetId?: string;
  readonly createdAt?: UnixMillis;
}

export interface UpdateTaskTagInput {
  readonly originSessionId: SessionId;
  readonly tagId: string;
  readonly expectedRevision: bigint;
  readonly name?: string;
  readonly color?: TaskTagColor;
  readonly updatedAt?: UnixMillis;
}

export interface ReorderTaskTagsInput {
  readonly originSessionId: SessionId;
  readonly tagIds: readonly string[];
  readonly expectedCatalogRevision: bigint;
  readonly updatedAt?: UnixMillis;
}

export interface SetSessionTaskTagsInput {
  readonly originSessionId: SessionId;
  readonly sessionIds: readonly SessionId[];
  readonly tagIds: readonly string[];
  readonly attached: boolean;
  readonly updatedAt?: UnixMillis;
}

export interface DeleteTaskTagInput extends TaskTagDeletePreview {
  readonly originSessionId: SessionId;
  readonly deletedAt?: UnixMillis;
}

export interface TaskTagSessionResult {
  readonly sessionId: SessionId;
  readonly tags: readonly TaskTagRecord[];
}

export interface TaskTagSessionPage {
  readonly sessions: readonly StoredSession[];
  readonly hasMore: boolean;
  readonly totalSize: number;
}

export type ObjectiveStatus =
  | "active"
  | "paused"
  | "blocked"
  | "complete"
  | "budget_limited"
  | "usage_limited"
  | "dispatch_unknown";

export interface ObjectiveLimits {
  readonly tokenBudget?: number;
  readonly maximumTurns?: number;
  readonly noProgressTurnLimit?: number;
}

/** Durable autonomous-continuation authority for one product Session. */
export interface ObjectiveRecord extends ObjectiveLimits {
  readonly sessionId: SessionId;
  readonly text: string;
  readonly status: ObjectiveStatus;
  readonly turnsUsed: number;
  readonly tokensUsed: number;
  readonly noProgressTurns: number;
  readonly dispatchRejections: number;
  readonly lastReason?: string;
  /** Known Provider reset boundary for automatic usage-limit recovery. */
  readonly usageResetAt?: UnixMillis;
  /** Semantic lifecycle fence. Every replace/edit/pause/resume advances it. */
  readonly ownerGeneration: number;
  /** Current product Session/native binding epoch. */
  readonly sessionGeneration: number;
  readonly pendingOwnerGeneration?: number;
  readonly pendingOperationId?: OperationId;
  readonly pendingRunId?: RunId;
  readonly pendingAttemptId?: AttemptId;
  readonly pendingQueueItemId?: QueueItemId;
  readonly startedAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface PutObjectiveInput extends ObjectiveLimits {
  readonly sessionId: SessionId;
  readonly text: string;
  readonly status?: ObjectiveStatus;
  readonly expectedSessionGeneration?: number;
  readonly updatedAt?: UnixMillis;
}

export interface UpdateObjectiveInput {
  readonly sessionId: SessionId;
  readonly expectedRevision: bigint;
  readonly expectedOwnerGeneration: number;
  readonly expectedSessionGeneration?: number;
  readonly text?: string;
  readonly status?: ObjectiveStatus;
  readonly usageResetAt?: UnixMillis | null;
  readonly tokenBudget?: number | null;
  readonly maximumTurns?: number | null;
  readonly noProgressTurnLimit?: number | null;
  readonly turnsUsed?: number;
  readonly tokensUsed?: number;
  readonly noProgressTurns?: number;
  readonly dispatchRejections?: number;
  readonly lastReason?: string | null;
  readonly advanceOwnerGeneration?: boolean;
  readonly clearPending?: boolean;
  readonly pending?: {
    readonly ownerGeneration: number;
    readonly operationId: OperationId;
    readonly runId: RunId;
    readonly attemptId: AttemptId;
    readonly queueItemId: QueueItemId;
  };
  readonly updatedAt?: UnixMillis;
}

export type CollaborationGoalStatus =
  | "active"
  | "completed"
  | "stopped"
  | "failed"
  | "archived";

export type CollaborationWorkerStatus =
  | "provisioning"
  | "idle"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "stopping"
  | "stopped"
  | "dispatch_unknown"
  | "archived";

export type CollaborationDispatchStatus =
  | "preparing"
  | "queued"
  | "merged"
  | "cancelled"
  | "dispatch_unknown";

/** One durable, Backend-neutral collaboration goal led by a visible Session. */
export interface CollaborationGoalRecord {
  readonly id: string;
  readonly leadId: string;
  readonly leadSessionId: SessionId;
  readonly backendId: BackendId;
  readonly targetId: TargetId;
  readonly sessionGeneration: number;
  readonly backendInstanceGeneration: number;
  readonly title: string;
  readonly objective: string;
  readonly maximumWorkers?: number;
  readonly status: CollaborationGoalStatus;
  readonly lastError?: PublicError;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly completedAt?: UnixMillis;
  readonly revision: bigint;
}

/** Stable worker identity. Runtime release never removes this durable record. */
export interface CollaborationWorkerRecord {
  readonly id: string;
  readonly goalId: string;
  readonly parentWorkerId?: string;
  readonly sessionId?: SessionId;
  readonly backendId: BackendId;
  readonly targetId: TargetId;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly permissionMode: "ask" | "acceptEdits" | "auto" | "bypassPermissions";
  readonly planMode: boolean;
  readonly sessionGeneration?: number;
  readonly backendInstanceGeneration?: number;
  readonly createOperationId: OperationId;
  readonly label: string;
  readonly role: string;
  readonly assignment: string;
  readonly status: CollaborationWorkerStatus;
  readonly focused: boolean;
  readonly runtimeReleased: boolean;
  readonly softLimitWarning: boolean;
  readonly idleSince?: UnixMillis;
  readonly lastError?: PublicError;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

/** Durable ownership link between a lead-issued message and the worker Queue. */
export interface CollaborationDispatchRecord {
  readonly id: string;
  readonly goalId: string;
  readonly workerId: string;
  readonly callerLeadSessionId: SessionId;
  readonly operationId: OperationId;
  readonly queueItemId?: QueueItemId;
  readonly message: string;
  readonly status: CollaborationDispatchStatus;
  readonly mergedIntoDispatchId?: string;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface CreateCollaborationGoalInput {
  readonly id?: string;
  readonly leadId?: string;
  readonly leadSessionId: SessionId;
  readonly title: string;
  readonly objective: string;
  readonly maximumWorkers?: number;
  readonly expectedSessionGeneration?: number;
  readonly createdAt?: UnixMillis;
}

export interface CreateCollaborationWorkerInput {
  readonly id?: string;
  readonly goalId: string;
  readonly callerLeadSessionId: SessionId;
  readonly expectedGoalRevision: bigint;
  readonly createOperationId: OperationId;
  readonly backendId: BackendId;
  readonly targetId: TargetId;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly permissionMode: "ask" | "acceptEdits" | "auto" | "bypassPermissions";
  readonly planMode: boolean;
  readonly parentWorkerId?: string;
  readonly label: string;
  readonly role: string;
  readonly assignment: string;
  readonly softLimit: number;
  readonly hardLimit: number;
  /** A verified plugin team's original limit is its concurrent runtime budget. */
  readonly goalLimitCountsRuntimes?: boolean;
  readonly createdAt?: UnixMillis;
}

export interface CreateCollaborationDispatchInput {
  readonly id?: string;
  readonly goalId: string;
  readonly workerId: string;
  readonly callerLeadSessionId: SessionId;
  readonly expectedWorkerRevision: bigint;
  readonly expectedSessionGeneration: number;
  readonly operationId: OperationId;
  readonly message: string;
  readonly createdAt?: UnixMillis;
}

export interface UpdateCollaborationGoalStatusInput {
  readonly goalId: string;
  readonly callerLeadSessionId: SessionId;
  readonly expectedRevision: bigint;
  readonly status: Exclude<CollaborationGoalStatus, "active">;
  readonly error?: PublicError;
  readonly updatedAt?: UnixMillis;
}

export interface BindCollaborationWorkerSessionInput {
  readonly workerId: string;
  readonly callerLeadSessionId: SessionId;
  readonly expectedRevision: bigint;
  readonly sessionId: SessionId;
  readonly expectedSessionGeneration: number;
  readonly expectedBackendInstanceGeneration: number;
  readonly updatedAt?: UnixMillis;
}

export interface UpdateCollaborationWorkerAssignmentInput {
  readonly workerId: string;
  readonly callerLeadSessionId: SessionId;
  readonly expectedRevision: bigint;
  readonly label?: string;
  readonly role?: string;
  readonly assignment?: string;
  readonly updatedAt?: UnixMillis;
}

export interface UpdateCollaborationWorkerStateInput {
  readonly workerId: string;
  readonly callerLeadSessionId?: SessionId;
  readonly expectedRevision: bigint;
  readonly expectedSessionGeneration?: number;
  /** New exact runtime generations observed after a confirmed Session resume. */
  readonly refreshedSessionGeneration?: number;
  readonly refreshedBackendInstanceGeneration?: number;
  readonly status?: CollaborationWorkerStatus;
  readonly runtimeReleased?: boolean;
  readonly idleSince?: UnixMillis | null;
  readonly error?: PublicError | null;
  readonly updatedAt?: UnixMillis;
}

export interface FocusCollaborationWorkerInput {
  readonly goalId: string;
  readonly callerLeadSessionId: SessionId;
  readonly workerId?: string;
  readonly expectedWorkerRevision?: bigint;
  readonly updatedAt?: UnixMillis;
}

export interface BindCollaborationDispatchQueueInput {
  readonly dispatchId: string;
  readonly expectedRevision: bigint;
  readonly queueItemId: QueueItemId;
  readonly updatedAt?: UnixMillis;
}

export interface EditCollaborationDispatchInput {
  readonly dispatchId: string;
  readonly callerLeadSessionId: SessionId;
  readonly expectedDispatchRevision: bigint;
  readonly expectedQueueRevision: bigint;
  readonly message: string;
  readonly traceId: string;
  readonly updatedAt?: UnixMillis;
}

export interface CancelCollaborationDispatchInput {
  readonly dispatchId: string;
  readonly callerLeadSessionId: SessionId;
  readonly expectedDispatchRevision: bigint;
  readonly expectedQueueRevision: bigint;
  readonly traceId: string;
  readonly updatedAt?: UnixMillis;
}

export interface MergeCollaborationDispatchesInput {
  readonly goalId: string;
  readonly workerId: string;
  readonly callerLeadSessionId: SessionId;
  /** Queue order. The first dispatch survives and retains its Queue identity. */
  readonly dispatches: readonly {
    readonly dispatchId: string;
    readonly expectedDispatchRevision: bigint;
    readonly expectedQueueRevision: bigint;
  }[];
  readonly traceId: string;
  readonly updatedAt?: UnixMillis;
}

export const MESSAGING_CHANNELS = [
  "telegram",
  "discord",
  "dingtalk",
  "feishu",
  "lark",
  "wecom",
  "wechat",
  "slack",
  "imessage"
] as const;

export type MessagingChannel = (typeof MESSAGING_CHANNELS)[number];
export type MessagingConnectionRuntimeStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "offline"
  | "conflict"
  | "auth_loss"
  | "error";

export interface MessagingConnectionRecord {
  readonly id: string;
  readonly channel: MessagingChannel;
  /** Invalidates every in-flight transport effect when configuration ownership changes. */
  readonly generation: number;
  readonly enabled: boolean;
  readonly runtimeStatus: MessagingConnectionRuntimeStatus;
  readonly credentialReferenceId?: string;
  readonly credentialGeneration?: string;
  readonly ownerProviderUserId?: string;
  readonly providerAccountId?: string;
  readonly providerUsername?: string;
  readonly configuration: unknown;
  readonly cursor?: string;
  readonly errorCode?: string;
  readonly errorSummary?: string;
  readonly lastConnectedAt?: UnixMillis;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface CreateMessagingConnectionInput {
  readonly id?: string;
  readonly channel: MessagingChannel;
  readonly configuration: unknown;
  readonly ownerProviderUserId?: string;
  readonly createdAt?: UnixMillis;
}

export interface ReplaceMessagingCredentialInput {
  readonly connectionId: string;
  readonly expectedRevision: bigint;
  readonly expectedGeneration: number;
  readonly credentialReferenceId: string;
  readonly credentialGeneration: string;
  readonly ownerProviderUserId?: string;
  readonly enable: boolean;
  readonly updatedAt?: UnixMillis;
}

export interface SetMessagingConnectionEnabledInput {
  readonly connectionId: string;
  readonly expectedRevision: bigint;
  readonly expectedGeneration: number;
  readonly enabled: boolean;
  readonly updatedAt?: UnixMillis;
}

export interface ClaimMessagingConnectionOwnerInput {
  readonly connectionId: string;
  readonly expectedRevision: bigint;
  readonly expectedGeneration: number;
  readonly ownerProviderUserId: string;
  readonly updatedAt?: UnixMillis;
}

export interface UpdateMessagingConnectionRuntimeInput {
  readonly connectionId: string;
  readonly expectedRevision: bigint;
  readonly expectedGeneration: number;
  readonly runtimeStatus: Exclude<MessagingConnectionRuntimeStatus, "idle">;
  readonly cursor?: string | null;
  readonly providerAccountId?: string | null;
  readonly providerUsername?: string | null;
  readonly error?: { readonly code: string; readonly summary: string } | null;
  readonly connectedAt?: UnixMillis;
  readonly updatedAt?: UnixMillis;
}

export interface MessagingRouteRecord {
  /** A controller-bound source must be resolved again at task admission. */
  readonly modelSource?: { readonly controllerDeviceId: string; readonly key: string };
  readonly scopeKey: string;
  readonly connectionId?: string;
  readonly targetId: TargetId;
  readonly backendId: BackendId;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly permissionMode: "ask" | "acceptEdits" | "auto" | "bypassPermissions";
  readonly planMode: boolean;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface PutMessagingRouteInput {
  readonly connectionId?: string;
  readonly expectedRevision?: bigint;
  readonly targetId: TargetId;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly permissionMode: "ask" | "acceptEdits" | "auto" | "bypassPermissions";
  readonly planMode: boolean;
  readonly updatedAt?: UnixMillis;
}

export type MessagingConversationStatus = "observed" | "active" | "retired";
export type MessagingConversationKind = "direct" | "group" | "channel";

export interface MessagingChatOverrides {
  readonly modelSource?: MessagingRouteRecord["modelSource"];
  readonly targetId?: TargetId;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly permissionMode?: MessagingRouteRecord["permissionMode"];
  readonly planMode?: boolean;
  readonly members?: boolean;
  readonly memberLimit?: number;
}

export interface MessagingChatSettingsRecord {
  readonly connectionId: string;
  readonly conversationId: string;
  readonly channelGeneration: number;
  readonly providerConversationId: string;
  readonly conversationKind: MessagingConversationKind;
  readonly overrides: MessagingChatOverrides;
  readonly membersPaused: boolean;
  readonly memberStreak: number;
  readonly revision?: bigint;
}

export interface PutMessagingChatSettingsInput {
  /** Issued by the active bot directory before a message has been received. */
  readonly directoryChat?: Pick<MessagingConversationRecord, "conversationKind" | "providerConversationId">;
  readonly connectionId: string;
  readonly conversationId: string;
  readonly expectedGeneration: number;
  readonly expectedRevision?: bigint;
  readonly expectedRouteRevision?: bigint;
  readonly overrides: MessagingChatOverrides;
  readonly resumeMembers?: boolean;
}

export interface MessagingConversationRecord {
  readonly partnerId?: string;
  readonly partnerBindingRevision?: number;
  readonly id: string;
  readonly connectionId: string;
  readonly channelGeneration: number;
  readonly providerConversationId: string;
  readonly providerThreadId: string;
  readonly conversationKind: MessagingConversationKind;
  readonly status: MessagingConversationStatus;
  readonly sessionId?: SessionId;
  readonly sessionGeneration?: number;
  readonly routeScopeKey?: string;
  readonly targetId?: TargetId;
  readonly backendId?: BackendId;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode?: boolean | "ultrafast";
  readonly permissionMode?: "ask" | "acceptEdits" | "auto" | "bypassPermissions";
  readonly planMode?: boolean;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly retiredAt?: UnixMillis;
  readonly revision: bigint;
}

/** Ciphertext-only latest send capability for one Messaging conversation.
 * The Orchestrator credential vault owns encryption and the raw provider
 * context. Store only persists this strict AES-GCM envelope. */
export interface SealedMessagingConversationContext {
  readonly algorithm: "aes-256-gcm";
  readonly nonce: string;
  readonly ciphertext: string;
  readonly tag: string;
}

interface MessagingConversationContextRecordBase {
  readonly connectionId: string;
  /** Exact managed credential material generation used in the AES-GCM AAD. */
  readonly materialGeneration: string;
  readonly conversationId: string;
  readonly sealed: SealedMessagingConversationContext;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

/** Durable request or text-interaction reply that supplied this latest
 * provider context. Exactly one source identity is present. */
export type MessagingConversationContextRecord = MessagingConversationContextRecordBase & (
  | { readonly sourceRequestId: string; readonly sourceInteractionId?: never }
  | { readonly sourceRequestId?: never; readonly sourceInteractionId: string }
);

interface PutMessagingConversationContextInputBase {
  readonly connectionId: string;
  readonly expectedChannelGeneration: number;
  readonly expectedMaterialGeneration: string;
  readonly conversationId: string;
  /** `null` requires that no context exists; otherwise this is an exact CAS.
   * A replay of the same durable source is idempotent even when AES-GCM
   * produced a different envelope or a newer source is already current. */
  readonly expectedRevision: bigint | null;
  readonly sealed: SealedMessagingConversationContext;
  readonly updatedAt?: UnixMillis;
  /** A new plain-text WeChat request supplied a different verified reply context. */
  readonly wakeWeChatTextReplies?: boolean;
}

export type PutMessagingConversationContextInput = PutMessagingConversationContextInputBase & (
  | { readonly sourceRequestId: string; readonly sourceInteractionId?: never }
  | { readonly sourceRequestId?: never; readonly sourceInteractionId: string }
);

export interface MessagingConversationContextAadInput {
  readonly connectionId: string;
  readonly materialGeneration: string;
  readonly conversationId: string;
}

export interface EnsureMessagingConversationInput {
  readonly id?: string;
  readonly connectionId: string;
  readonly expectedChannelGeneration: number;
  readonly providerConversationId: string;
  readonly providerThreadId?: string;
  readonly conversationKind: MessagingConversationKind;
  readonly observedAt?: UnixMillis;
}

export interface BindMessagingConversationInput {
  readonly resolvedRoute?: MessagingRouteRecord;
  readonly expectedRouteRevision?: bigint;
  readonly conversationId: string;
  readonly expectedRevision: bigint;
  readonly expectedChannelGeneration: number;
  readonly sessionId: SessionId;
  readonly expectedSessionGeneration: number;
  readonly routeScopeKey: string;
  readonly expectedPermissionMode?: "ask" | "acceptEdits" | "auto" | "bypassPermissions";
  readonly updatedAt?: UnixMillis;
}

export type MessagingInboundRequestStatus =
  | "preparing"
  | "queued"
  | "completed"
  | "failed"
  | "cancelled"
  | "dispatch_unknown";

export interface MessagingInboundRequestRecord {
  readonly id: string;
  readonly connectionId: string;
  readonly channelGeneration: number;
  readonly conversationId?: string;
  /** An attached task runs under its main DM binding but replies to this owner topic. */
  readonly replyConversationId?: string;
  readonly providerMessageId?: string;
  readonly providerRequestIds: readonly string[];
  readonly bodyHash: string;
  readonly protectedContent: boolean;
  readonly status: MessagingInboundRequestStatus;
  readonly operationId?: OperationId;
  readonly runId?: RunId;
  readonly attemptId?: AttemptId;
  readonly queueItemId?: QueueItemId;
  readonly artifactIds: readonly string[];
  readonly errorCode?: string;
  readonly occurredAt: UnixMillis;
  readonly receivedAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface CreateMessagingInboundRequestInput {
  readonly id?: string;
  readonly connectionId: string;
  readonly expectedChannelGeneration: number;
  readonly conversationId?: string;
  readonly replyConversationId?: string;
  readonly providerRequestIds: readonly string[];
  readonly providerMessageId?: string;
  readonly bodyHash: string;
  readonly protectedContent: boolean;
  readonly occurredAt: UnixMillis;
  readonly receivedAt?: UnixMillis;
}

export interface MessagingInboundRequestCreation {
  readonly created: boolean;
  readonly request: MessagingInboundRequestRecord;
}

export interface BindMessagingInboundAdmissionInput {
  readonly requestId: string;
  readonly expectedRevision: bigint;
  readonly conversationId: string;
  readonly operationId: OperationId;
  readonly runId: RunId;
  readonly attemptId: AttemptId;
  readonly queueItemId: QueueItemId;
  readonly updatedAt?: UnixMillis;
}

export interface MessagingGroupObservationRecord {
  readonly conversationId: string;
  readonly providerMessageId: string;
  readonly providerUserId: string;
  readonly displayName: string;
  readonly username?: string;
  readonly isBot: boolean;
  readonly text: string;
  readonly attachmentNames: readonly string[];
  readonly occurredAt: UnixMillis;
  readonly createdAt: UnixMillis;
  readonly revision: bigint;
}

export interface AppendMessagingGroupObservationInput {
  readonly conversationId: string;
  readonly providerMessageId: string;
  readonly providerUserId: string;
  readonly displayName: string;
  readonly username?: string;
  readonly isBot: boolean;
  readonly text: string;
  readonly attachmentNames: readonly string[];
  /** Protected content is rejected rather than silently retained. */
  readonly protectedContent: boolean;
  readonly occurredAt: UnixMillis;
  readonly maximumEntries?: number;
  readonly createdAt?: UnixMillis;
}

export type MessagingDeliveryKind = "text" | "file" | "reaction" | "interaction" | "notice";
export type MessagingDeliveryStatus = "pending" | "dispatching" | "sent" | "failed" | "cancelled" | "unknown";

export interface MessagingDeliveryRecord {
  readonly id: string;
  readonly connectionId: string;
  readonly channelGeneration: number;
  readonly conversationId: string;
  readonly dedupeKey: string;
  readonly kind: MessagingDeliveryKind;
  readonly partIndex: number;
  readonly partCount: number;
  readonly payloadHash: string;
  readonly payload: unknown;
  readonly status: MessagingDeliveryStatus;
  readonly availableAt: UnixMillis;
  readonly attempts: number;
  readonly claimToken?: string;
  readonly claimedAt?: UnixMillis;
  readonly providerMessageId?: string;
  readonly errorCode?: string;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface EnqueueMessagingDeliveryInput {
  readonly id?: string;
  readonly connectionId: string;
  readonly expectedChannelGeneration: number;
  readonly conversationId: string;
  /** Permit an idle task-control notice or an iMessage owner approval in a known chat without a Session. */
  readonly allowObservedConversation?: true;
  readonly dedupeKey: string;
  readonly kind: MessagingDeliveryKind;
  readonly partIndex: number;
  readonly partCount: number;
  readonly payloadHash: string;
  readonly payload: unknown;
  readonly availableAt?: UnixMillis;
  readonly createdAt?: UnixMillis;
  readonly maximumPending?: number;
}

export interface MessagingInteractionRecord {
  readonly id: string;
  readonly connectionId: string;
  readonly channelGeneration: number;
  readonly conversationId: string;
  readonly providerRequestId: string;
  readonly providerInteractionId: string;
  readonly providerMessageId: string;
  readonly actionHash: string;
  readonly payload: unknown;
  readonly status: "pending" | "claimed" | "completed" | "failed" | "expired" | "duplicate" | "unknown";
  readonly claimToken?: string;
  readonly claimedAt?: UnixMillis;
  readonly expiresAt: UnixMillis;
  readonly outcomeCode?: string;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export type MessagingNotificationOriginKind = "completed" | "waiting_input" | "failed";

/** Isolated Feishu/Lark DM notification provenance for ordinary local tasks.
 * Strictly separated from messaging_conversations so notification-only tasks
 * are never mistaken for Feishu-bound conversations. */
export interface MessagingNotificationOriginRecord {
  readonly id: string;
  readonly connectionId: string;
  readonly channelGeneration: number;
  readonly channel: "feishu" | "lark";
  readonly botContextId: string;
  readonly ownerUserId: string;
  readonly providerMessageId: string;
  readonly providerChatId: string;
  readonly sessionId: SessionId;
  readonly kind: MessagingNotificationOriginKind;
  readonly runId?: RunId;
  readonly interactionId?: InteractionId;
  readonly createdAt: UnixMillis;
}

export interface MessagingNotificationReplyRecord {
  readonly id: string;
  readonly connectionId: string;
  readonly channelGeneration: number;
  readonly originId: string;
  readonly providerRequestId: string;
  readonly providerMessageId: string;
  readonly providerConversationId: string;
  readonly providerThreadId: string;
  readonly sessionId: SessionId;
  readonly operationId: OperationId;
  readonly runId: RunId;
  readonly attemptId: AttemptId;
  readonly queueItemId: QueueItemId;
  readonly status: "queued" | "completed" | "failed" | "cancelled";
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
}

export type MakerMemoryKind = "user" | "feedback" | "project" | "reference" | "digest";

/** Owner-private memory content. Callers must never copy these fields into Events or diagnostics. */
export interface MakerMemoryEntry {
  readonly id: string;
  readonly targetId: TargetId;
  readonly kind: MakerMemoryKind;
  /** Present only for backend-owned compression digests. */
  readonly backendId?: BackendId;
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly body: string;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface PutMakerMemoryEntryInput {
  /** Supplied only after verifying the physical repository for this curated write. */
  readonly repositoryKey?: string;
  readonly id?: string;
  readonly targetId: TargetId;
  readonly kind: MakerMemoryKind;
  /** Required for digest and forbidden for curated memory. */
  readonly backendId?: BackendId;
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly body: string;
  readonly mode?: "create" | "update" | "append";
  readonly updatedAt?: UnixMillis;
}

export interface MakerMemorySearchHit {
  readonly id: string;
  readonly targetId: TargetId;
  readonly kind: MakerMemoryKind;
  readonly title: string;
  readonly description: string;
  readonly snippet: string;
  readonly score: number;
}

export interface SessionAttentionRecord extends SessionAttention {
  readonly sessionId: SessionId;
  readonly revision: bigint;
}

export interface StoredRun {
  readonly descriptor: RunDescriptor;
  readonly revision: bigint;
}

export interface StoredAttempt {
  readonly descriptor: AttemptDescriptor;
  readonly revision: bigint;
}

export interface QueueItemRecord extends QueueItemDescriptor {
  readonly position: number;
  readonly attemptId?: AttemptId;
  readonly body: PromptInput;
  readonly executionOverrides?: TurnExecutionOverrides;
  readonly updatedAt: UnixMillis;
  readonly completedAt?: UnixMillis;
  readonly error?: PublicError & { readonly retryAt?: UnixMillis; readonly workspaceKey?: string };
  readonly held?: true;
  readonly editLocked: boolean;
  readonly revision: bigint;
}

export interface DesktopHostAuthorizationRecord {
  readonly connectionId: ConnectionId;
  readonly authKeyDigest: string;
  readonly createdAt: UnixMillis;
  readonly revision: bigint;
}

export interface QueueControlRecord {
  readonly sessionId: SessionId;
  readonly paused: boolean;
  /** A task execution pause also suspends pending native interaction callbacks. */
  readonly executionPaused: boolean;
  /** Only an explicit user admission may release a restart-owned pause. */
  readonly resumeOnUserInput: boolean;
  readonly pauseReason?: string;
  readonly pausedAt?: UnixMillis;
  readonly pausedByConnectionId?: ConnectionId;
  readonly interactionLocked: boolean;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export type QueuePlacement =
  | { readonly edge: "first" | "last" }
  | { readonly beforeQueueItemId: QueueItemId }
  | { readonly afterQueueItemId: QueueItemId };

export interface EnqueueInput {
  readonly id: QueueItemId;
  readonly sessionId: SessionId;
  readonly runId: RunId;
  /** Durable execution lineage that the dispatch claim will bind atomically. */
  readonly attemptId: AttemptId;
  readonly operationId: OperationId;
  readonly disposition: InputDisposition;
  readonly body: PromptInput;
  readonly executionOverrides?: TurnExecutionOverrides;
  readonly bodyHash?: string;
  readonly createdAt?: UnixMillis;
}

export interface OperationRecord<T = unknown> {
  readonly id: OperationId;
  readonly connectionId?: ConnectionId;
  readonly kind: string;
  /** Sanitized canonical request body retained so reconnecting clients can inspect the mutation. */
  readonly body: unknown;
  readonly bodyHash: string;
  /**
   * Transactional operations finish in the same SQLite transaction as their
   * mutation. External-effect operations deliberately remain `started` after
   * the durable commit claim until their effect is acknowledged.
   */
  readonly completionMode: "transactional" | "external_effect";
  readonly status: "started" | "completed" | "failed";
  readonly response?: T;
  readonly error?: unknown;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface OperationInput {
  readonly id: OperationId;
  readonly connectionId?: ConnectionId;
  readonly kind: string;
  readonly body: unknown;
  readonly createdAt?: UnixMillis;
}

export interface OperationQuery {
  readonly connectionId?: ConnectionId;
  readonly kind?: string;
  readonly status?: OperationRecord["status"];
  /** Matches a canonical request/response field whose key ends in `sessionId`. */
  readonly sessionId?: SessionId;
  /** Matches a canonical request/response field whose key ends in `targetId`. */
  readonly targetId?: TargetId;
  readonly limit?: number;
  readonly offset?: number;
}

export interface OperationExecution<T> {
  readonly replayed: boolean;
  readonly value: T;
  readonly operation: OperationRecord<T>;
}

export interface EffectOperationClaim<T> extends OperationExecution<T> {
  /** True only for the caller that durably claimed and must execute the effect. */
  readonly claimed: boolean;
}

/**
 * Result of an external-effect claim whose product mutation is intentionally
 * deferred until the effect has been acknowledged. A fresh claim has no
 * response yet; a completed operation replays its durable response.
 */
export type DeferredEffectOperationClaim<T> =
  | {
      readonly claimed: true;
      readonly replayed: false;
      readonly operation: OperationRecord<T>;
    }
  | {
      readonly claimed: false;
      readonly replayed: true;
      readonly value: T;
      readonly operation: OperationRecord<T>;
    };

export interface AppendEventInput {
  /** Private Host recovery lease: persist the failed lifecycle fact while
   * postponing its attention edge until recovery is exhausted. */
  readonly holdTerminalAttention?: boolean;
  readonly id?: EventId;
  readonly emittedAt?: UnixMillis;
  readonly backendId: BackendId;
  readonly targetId: TargetId;
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  readonly attemptId?: AttemptId;
  readonly operationId?: OperationId;
  readonly generation: number;
  readonly traceId: string;
  readonly payload: EventPayload;
  readonly pi?: PiEventMetadata;
  readonly metadata?: {
    readonly namespace: string;
    readonly fields: Readonly<Record<string, string | number | boolean>>;
  };
}

export interface PersistedSessionEvent extends EventEnvelope {
  readonly payload: Exclude<EventEnvelope["payload"], PersistedOwnerEvent["payload"]>;
  readonly globalCursor: bigint;
  readonly metadata?: {
    readonly namespace: string;
    readonly fields: Readonly<Record<string, string | number | boolean>>;
  };
}

/** Owner routing is empty at the public boundary; durable routing columns are NULL. */
export interface PersistedOwnerEvent extends Omit<EventEnvelope, "payload" | "runId" | "attemptId" | "operationId" | "pi"> {
  readonly backendId: "";
  readonly targetId: "";
  readonly sessionId: "";
  readonly generation: 0;
  readonly payload: Extract<EventEnvelope["payload"], { readonly type: "device_changed" | "target_catalog_changed" | "extension_catalog_changed"
    | "extension_oauth_changed" | "model_favorites_changed" | "schedule_history_changed" }>;
  readonly globalCursor: bigint;
  readonly runId?: never;
  readonly attemptId?: never;
  readonly operationId?: never;
  readonly pi?: never;
  readonly metadata?: never;
}

export interface PersistedDeviceEvent extends PersistedOwnerEvent {
  readonly payload: Extract<PersistedOwnerEvent["payload"], { readonly type: "device_changed" }>;
}

export type PersistedEvent = PersistedSessionEvent | PersistedOwnerEvent;

export interface EventQuery {
  readonly afterCursor?: bigint;
  /** Exclusive upper cursor used by descending history pagination. */
  readonly beforeCursor?: bigint;
  readonly sessionId?: SessionId;
  readonly runId?: RunId;
  /** Bounded multi-Session history scope; mutually exclusive with sessionId. */
  readonly sessionIds?: readonly SessionId[];
  readonly targetId?: TargetId;
  readonly emittedFrom?: UnixMillis;
  readonly emittedBefore?: UnixMillis;
  readonly order?: "asc" | "desc";
  readonly limit?: number;
  /** Internal audit/deletion planning only. Public timelines omit tombstones. */
  readonly includeTombstoned?: boolean;
  /** Apply the current native binding and active-leaf projection before paging. */
  readonly activeNativeTimeline?: boolean;
  /** Select complete messages before applying the page limit. */
  readonly messageCompleteOnly?: boolean;
  /** Latest conversation boundary, ignoring bookkeeping and queue admission. */
  readonly contextRecoveryTailOnly?: boolean;
  /** Select candidate HTTPS references in complete message text before paging. */
  readonly messageHttpsOnly?: boolean;
  /** Include card replacements in the same cursor scan used for task PR discovery. */
  readonly includeExtensionCards?: boolean;
}

export interface StoredSubagentRunProjection {
  readonly run: SubagentRunDetail;
  readonly event: PersistedEvent;
}

export interface ListSubagentRunsInput {
  readonly sessionId: SessionId;
  readonly state?: SubagentRunState;
  readonly pageToken?: string;
  readonly limit?: number;
  readonly visibleRun?: (projection: StoredSubagentRunProjection) => boolean;
}

export interface SubagentRunPage {
  readonly runs: readonly SubagentRunDetail[];
  readonly nextPageToken?: string;
  readonly totalSize: number;
  /** Durable high-water cursor that pins every page in this listing. */
  readonly snapshotCursor: bigint;
}

export interface ListSubagentTranscriptInput {
  readonly sessionId: SessionId;
  readonly subagentRunId: string;
  readonly childId?: string;
  readonly pageToken?: string;
  readonly limit?: number;
}

export interface SubagentTranscriptPage {
  readonly entries: readonly SubagentTranscriptEntry[];
  readonly nextPageToken?: string;
  /** Reuse this token after EOF to read entries appended later. */
  readonly tailPageToken: string;
  readonly totalSize: number;
  readonly snapshotCursor: bigint;
}

export interface PendingContextRebuild {
  readonly sessionId: SessionId;
  readonly reason: "message_deletion" | "context_overflow" | "prompt_timeout" | "manual_restart";
  /** Operation whose explicit mutation or failed dispatch established this boundary. */
  readonly latestDeletionOperationId: OperationId;
  readonly sourceNativeOpaqueRef: string;
  readonly sourceRunId?: RunId;
  readonly sourceQueueItemId?: QueueItemId;
  /** The failed source input is not part of the surviving handoff. */
  readonly sourceInputPending: boolean;
  /** Safe, user-owned source input may be replayed exactly once by the Host. */
  readonly replaySafe: boolean;
  readonly state: "pending" | "running";
  readonly claimToken?: string;
  readonly claimedAt?: UnixMillis;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface ContextRebuildClaim extends PendingContextRebuild {
  readonly state: "running";
  readonly claimToken: string;
  readonly claimedAt: UnixMillis;
}

export type SessionMessageSearchScope =
  | { readonly sessionId: SessionId; readonly targetId?: never }
  | { readonly targetId: TargetId; readonly sessionId?: never }
  | { readonly owner: true; readonly sessionId?: never; readonly targetId?: never };

export interface SessionMessageSearchFilters {
  readonly taskSource?: "ordinary" | "plugins" | { readonly installationId: string } | { readonly installationIds: readonly string[] };
  readonly targetIds?: readonly TargetId[];
  readonly sessionIds?: readonly SessionId[];
  readonly backendIds?: readonly BackendId[];
  readonly sessionStatus?: "active" | "archived";
  readonly sessionActivityFrom?: UnixMillis;
  readonly messageCreatedFrom?: UnixMillis;
  readonly messageCreatedBefore?: UnixMillis;
}

export interface SearchSessionMessagesInput {
  readonly scope: SessionMessageSearchScope;
  readonly query: string;
  readonly publicTaskMessagesOnly?: true;
  readonly filters?: SessionMessageSearchFilters;
  readonly limit?: number;
  readonly pageToken?: string;
  /**
   * Optional real query embedding for hybrid retrieval.
   * Omit it for keyword-only search or when the Provider/vector arm is
   * unavailable; `semanticSkipReason` then makes that fallback explicit.
   */
  readonly semantic?: {
    readonly providerId: string;
    readonly providerGenerationId: string;
    readonly modelId: string;
    readonly queryEmbedding: readonly number[];
    readonly poolLimit?: number;
  };
  /**
   * Pins pagination to the requested semantic generation even when the
   * Provider is temporarily unavailable and this page falls back to FTS.
   */
  readonly retrievalProviderId?: string;
  readonly retrievalProviderGenerationId?: string;
  readonly retrievalModelId?: string;
  readonly semanticSkipReason?: string;
}

export type ValidateSessionMessageSearchInput = Pick<
  SearchSessionMessagesInput,
  "scope" | "query" | "filters" | "limit" | "pageToken" | "retrievalProviderId" |
    "retrievalProviderGenerationId" | "retrievalModelId"
> & { readonly semanticRequested?: boolean };

export interface ValidatedSessionMessageSearch {
  readonly query: string;
  /** False when an existing page token pinned this search to FTS fallback. */
  readonly useSemantic: boolean;
}

export interface SessionMessageSearchRecord {
  readonly sessionId: SessionId;
  readonly targetId: TargetId;
  readonly eventId: EventId;
  readonly timelineItemId: string;
  readonly role: "user" | "assistant";
  readonly kind: "text_message";
  readonly snippet: string;
  readonly createdAt: UnixMillis;
  /** Deterministic query-density score in the inclusive range [0, 1]. */
  readonly score: number;
  /** One-based rank in the FTS arm, absent for vector-only matches. */
  readonly ftsRank?: number;
  /** One-based rank in the vector arm, absent for keyword-only matches. */
  readonly vectorRank?: number;
}

export interface SessionMessageSearchPage {
  readonly matches: readonly SessionMessageSearchRecord[];
  readonly nextPageToken?: string;
  readonly totalSize: number;
  readonly revision: bigint;
  readonly vectorUsed: boolean;
  readonly vectorSkipReason?: string;
  readonly poolCapped: boolean;
  readonly querySyntaxVersion?: number;
}

export interface MessageEmbeddingJob {
  readonly eventCursor: bigint;
  readonly eventId: EventId;
  readonly text: string;
  readonly attempts: number;
  readonly claimToken: string;
}

export interface MessageEmbeddingStatus {
  readonly enabled: boolean;
  readonly vectorAvailable: boolean;
  readonly backendId?: string;
  readonly providerId?: string;
  readonly providerGenerationId?: string;
  readonly modelId: string;
  readonly dimensions: number;
  readonly pendingCount: number;
  readonly runningCount: number;
  readonly doneCount: number;
  readonly failedCount: number;
}

export type EventSubscriber = (event: PersistedEvent) => void | Promise<void>;

export interface InteractionRecord {
  readonly id: InteractionId;
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  readonly attemptId?: AttemptId;
  readonly operationId?: OperationId;
  readonly generation: number;
  readonly kind: InteractionPayload["kind"];
  readonly status: "open" | "resolved" | "dismissed";
  readonly payload: InteractionPayload;
  readonly decision?: InteractionDecision;
  readonly dismissalReason?: string;
  readonly createdAt: UnixMillis;
  readonly resolvedAt?: UnixMillis;
  readonly revision: bigint;
}

export interface OpenInteractionInput {
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  readonly attemptId?: AttemptId;
  readonly operationId?: OperationId;
  readonly generation: number;
  readonly payload: InteractionPayload;
  readonly traceId: string;
  readonly createdAt?: UnixMillis;
}

export type ScheduleKind = "one_shot" | "cron" | "interval" | "manual";
export type ScheduleSessionMode = "fresh" | "persistent" | "bound";

export interface ScheduleRecord {
  readonly id: ScheduleId;
  readonly backendId: BackendId;
  readonly targetId: TargetId;
  readonly sessionMode: ScheduleSessionMode;
  /** Bound Session, or the current durable Session for persistent mode. */
  readonly sessionId?: SessionId;
  readonly name: string;
  readonly kind: ScheduleKind;
  readonly expression?: string;
  /** Durable phase origin for interval recurrences. Required when kind is interval. */
  readonly anchorAt?: UnixMillis;
  readonly timezone: string;
  readonly enabled: boolean;
  readonly prompt: PromptInput;
  readonly executionSnapshot: unknown;
  readonly overlapPolicy: "queue" | "skip";
  readonly misfirePolicy: "run_once" | "skip";
  readonly nextRunAt?: UnixMillis;
  readonly lastRunAt?: UnixMillis;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface UpsertScheduleInput extends Omit<ScheduleRecord, "createdAt" | "updatedAt" | "revision" | "lastRunAt"> {
  readonly lastRunAt?: UnixMillis;
  readonly expectedRevision?: bigint;
  readonly now?: UnixMillis;
}

export interface ScheduleRunRecord {
  readonly id: bigint;
  readonly scheduleId: ScheduleId;
  readonly runId: RunId;
  /** Concrete product Session used for this occurrence, absent when a pre-run gate stopped before task creation. */
  readonly sessionId?: SessionId;
  readonly firedAt: UnixMillis;
  readonly finishedAt?: UnixMillis;
  readonly status: string;
  readonly detail?: unknown;
  /** User acknowledgement time for a terminal occurrence. */
  readonly readAt?: UnixMillis;
  /** Explicit dismissal of this failed or interrupted occurrence. */
  readonly failureDismissedAt?: UnixMillis;
  readonly revision: bigint;
}

export type ScheduleDeletionDisposition = "keep" | "archive" | "delete";

export interface ScheduleDeletionCleanupFailure {
  readonly sessionId: SessionId;
  readonly message: string;
}

/** Durable cleanup manifest captured before a Schedule and its history are removed. */
export interface ScheduleDeletionCleanupRecord {
  readonly operationId: string;
  readonly scheduleId: ScheduleId;
  readonly disposition: ScheduleDeletionDisposition;
  readonly state: "pending" | "completed";
  readonly generatedSessionIds: readonly SessionId[];
  readonly occurrenceRunIds: readonly RunId[];
  readonly inflightCount: number;
  readonly completedSessionIds: readonly SessionId[];
  readonly failures: readonly ScheduleDeletionCleanupFailure[];
  readonly projectTargetId?: TargetId;
  readonly projectConfigId?: string;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export type SessionLifecycleCleanupPhase = "close" | "native" | "worktree" | "git_safety";

/** Exact old-owner cleanup adopted atomically with a portable replacement. */
export interface PortableReplacementCleanupRecord {
  readonly operationId: string;
  readonly importedSessionId: SessionId;
  readonly replacedSessionId: SessionId;
  readonly nativeState: "pending" | "dispatched" | "unknown" | "completed";
  readonly worktreeState: "pending" | "completed";
  readonly failureCode?: string;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

/** Pre-effect owner of a cross-profile native catalog placement awaiting product adoption. */
export interface NativeCatalogAdoptionRecord {
  readonly operationId: OperationId;
    readonly requestOperationId?: OperationId;
  readonly sessionId: SessionId;
  readonly backendId: BackendId;
  readonly targetId: TargetId;
  readonly projectId?: TargetId;
  readonly projectRevision?: bigint;
  readonly targetRevision: bigint;
  readonly backendGeneration: number;
  readonly binding: SessionDescriptor["binding"];
  readonly entry: NativeSessionCatalogEntry;
  readonly recoveryReference: string;
  readonly state: "claimed" | "unknown" | "adopted" | "absent";
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

/** Durable, replayable external-effect ledger for an ordinary task archive/delete. */
export interface SessionLifecycleCleanupRecord {
  readonly operationId: string;
  readonly sessionId: SessionId;
  readonly disposition: "archive" | "delete";
  readonly state: "pending" | "completed";
  readonly deleteNativeSession: boolean;
  readonly deleteArtifacts: boolean;
  readonly releaseWorktree: boolean;
  readonly cleanupGitSafety: boolean;
  readonly closeCompleted: boolean;
  readonly nativeCompleted: boolean;
  readonly worktreeCompleted: boolean;
  readonly gitSafetyCompleted: boolean;
  readonly failure?: string;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface PrepareNativeSessionDerivationInput {
  readonly operationId: string;
  readonly expectedBodyHash: string;
  readonly sourceSessionId: string;
  readonly sourceBinding: SessionDescriptor["binding"];
  /** Exact OperationalStore revisions frozen before any Adapter-side mutation. */
  readonly sourceSessionRevision: bigint;
  /** Stable new product Session identity, distinct from the source runtime key. */
  readonly sessionId: string;
  readonly backendId: string;
  readonly backendInstanceGeneration: number;
  readonly targetId: string;
  readonly targetRevision: bigint;
  readonly effectiveWorkspaceRoot: string;
  readonly remoteWorkspace?: SessionDescriptor["remoteWorkspace"];
  /** Exact derived checkout lease, when local workspace isolation was acquired. */
  readonly worktree?: SessionWorktreeBinding;
  /** Durable remote checkout intent saved before the first remote Git effect. */
  readonly remoteWorktreePlan?: RemoteNativeDerivationWorktreePlan;
}

/** Full, content-free remote checkout intent. It is sufficient to inspect the
 * exact owner manifest after a lost checkout response or service restart. */
export interface RemoteNativeDerivationWorktreePlan extends Omit<SessionWorktreeBinding,
  "state" | "acquiredAt" | "updatedAt" | "sourceStrategy" | "sourceRefreshed"> {
  readonly format: 1;
  readonly manifestId: string;
  readonly sessionId: string;
  readonly sourceSessionId: string;
  readonly sourceCwd: string;
  /** Read-only source HEAD/index/tracked/untracked snapshot fixed before checkout mutation. */
  readonly sourceSnapshot: string;
  readonly sourceLease?: {
    readonly id: string;
    readonly sessionId: string;
    readonly path: string;
    readonly repositoryRoot: string;
    readonly branch: string;
    readonly source: {
      readonly ref: string;
      readonly commit: string;
      readonly refreshed: false;
      readonly strategy: "explicit";
    };
    readonly acquiredAt: number;
    readonly remote: NonNullable<SessionWorktreeBinding["remote"]>;
  };
  readonly storageRoot: string;
  readonly sourceStrategy: "explicit";
  readonly sourceRefreshed: false;
  readonly authority: Omit<NonNullable<SessionWorktreeBinding["remote"]>, "manifestId">;
  readonly remote: NonNullable<SessionWorktreeBinding["remote"]>;
}

export interface RecordNativeSessionDerivationInput {
  readonly operationId: string;
  readonly expectedBodyHash: string;
  readonly sourceSessionId: string;
  readonly sourceBinding: SessionDescriptor["binding"];
  readonly sessionId: string;
  readonly backendId: string;
  readonly backendInstanceGeneration: number;
  readonly targetId: string;
  readonly effectiveWorkspaceRoot: string;
  readonly remoteWorkspace?: SessionDescriptor["remoteWorkspace"];
  /** Exact derived checkout lease owned by this native effect, including when
   * the Host (rather than the Adapter) owns post-failure cleanup. */
  readonly worktree?: SessionWorktreeBinding;
  readonly binding: SessionDescriptor["binding"];
}

export type NativeSessionDerivationState =
  | "prepared"
  | "recorded"
  | "product_adopted"
  | "adopted"
  | "cleanup_claimed"
  | "workspace_cleanup_pending"
  | "cleaned"
  | "cleanup_unknown";

/** Private receipt for an exact native effect; never a transcript or credential store. */
export interface NativeSessionDerivationRecord extends Omit<RecordNativeSessionDerivationInput, "binding"> {
  readonly binding?: SessionDescriptor["binding"];
  readonly sourceSessionRevision?: bigint;
  readonly targetRevision?: bigint;
  readonly worktree?: SessionWorktreeBinding;
  readonly remoteWorktreePlan?: RemoteNativeDerivationWorktreePlan;
  readonly externalLifecycle: boolean;
  /** Immutable attempts retain backendInstanceGeneration. This separate,
   * durable CAS owner is the only Backend generation allowed to reconcile the
   * pending lifecycle after a process restart. */
  readonly lifecycleOwnerGeneration: number;
  readonly state: NativeSessionDerivationState;
  readonly cleanupToken?: string;
  readonly cleanupStartedAt?: UnixMillis;
  readonly productAdoptedAt?: UnixMillis;
  readonly adoptedAt?: UnixMillis;
  readonly cleanedAt?: UnixMillis;
  readonly failureCode?: string;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface ToolLeaseRecord {
  readonly id: ToolLeaseId;
  readonly toolId: string;
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  readonly generation: number;
  readonly fencingToken: bigint;
  readonly state: "active" | "released" | "revoked" | "expired";
  readonly expiresAt: UnixMillis;
  readonly metadata: unknown;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly releasedAt?: UnixMillis;
  readonly revision: bigint;
}

export interface AcquireToolLeaseInput {
  readonly id: ToolLeaseId;
  readonly toolId: string;
  readonly sessionId: SessionId;
  readonly runId?: RunId;
  readonly generation: number;
  readonly expiresAt: UnixMillis;
  readonly metadata?: unknown;
  readonly now?: UnixMillis;
}

export interface ArtifactRecord {
  readonly blob: BlobRef;
  readonly storageKey: string;
  readonly sessionId?: SessionId;
  readonly runId?: RunId;
  readonly metadata: unknown;
  readonly createdAt: UnixMillis;
  readonly deletedAt?: UnixMillis;
  readonly revision: bigint;
}

/** Private provenance used only to re-authorize a same-machine source reveal. */
export interface ArtifactSourceRecord {
  readonly artifactId: ArtifactId;
  readonly sessionId: SessionId;
  readonly targetId: string;
  readonly generation: number;
  readonly authorityHash: string;
  readonly workspaceRoot: string;
  /** Canonical slash-separated path relative to workspaceRoot. */
  readonly relativePath: string;
  readonly createdAt: UnixMillis;
  readonly revision: bigint;
}

export interface PutArtifactSourceInput {
  readonly artifactId: ArtifactId;
  readonly sessionId: SessionId;
  readonly targetId: string;
  readonly generation: number;
  readonly authorityHash: string;
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly createdAt?: UnixMillis;
}

export interface PutArtifactInput {
  readonly id: ArtifactId;
  readonly sha256: string;
  readonly byteLength: number;
  readonly mimeType: string;
  readonly fileName?: string;
  readonly storageKey: string;
  readonly sessionId?: SessionId;
  readonly runId?: RunId;
  readonly metadata?: unknown;
  readonly createdAt?: UnixMillis;
  readonly purpose?: string;
  readonly traceId?: string;
}

export type SettingScope = "service" | "connection" | "backend" | "target" | "session";

export interface SettingRecord<T = unknown> {
  readonly scopeType: SettingScope;
  readonly scopeId: string;
  readonly key: string;
  readonly value: T;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface DiagnosticRecord {
  readonly id: string;
  readonly severity: "debug" | "info" | "warning" | "error";
  readonly component: string;
  readonly code: string;
  readonly message: string;
  readonly details: unknown;
  readonly createdAt: UnixMillis;
  readonly revision: bigint;
}

export interface SessionSnapshot {
  readonly revision: bigint;
  readonly globalCursor: bigint;
  readonly eventSequence: bigint;
  readonly backend: StoredBackend;
  readonly target: StoredTarget;
  readonly session: StoredSession;
  readonly runs: readonly StoredRun[];
  readonly attempts: readonly StoredAttempt[];
  readonly queueItems: readonly QueueItemRecord[];
  readonly interactions: readonly InteractionRecord[];
  readonly schedules: readonly ScheduleRecord[];
  readonly artifacts: readonly ArtifactRecord[];
}

export interface OperationalSnapshot {
  readonly revision: bigint;
  readonly globalCursor: bigint;
  readonly devices: readonly DeviceRecord[];
  readonly connections: readonly ConnectionRecord[];
  readonly backends: readonly StoredBackend[];
  readonly targets: readonly StoredTarget[];
  readonly sessions: readonly StoredSession[];
  readonly activeRuns: readonly StoredRun[];
  readonly dueSchedules: readonly ScheduleRecord[];
  readonly openInteractions: readonly InteractionRecord[];
}

/**
 * Content-free durable activity authority used at process-shutdown
 * boundaries. Queued-only input is deliberately excluded because it remains
 * recoverable after restart; dispatch and native work are not.
 */
export interface DurableRuntimeActivitySnapshot {
  readonly run: boolean;
  readonly queueDispatch: boolean;
  readonly interaction: boolean;
  readonly toolLease: boolean;
  readonly backgroundTask: boolean;
  readonly review: boolean;
  readonly operation: boolean;
}

export interface StartupRecoveryResult {
  readonly recoveredQueueItemIds: readonly QueueItemId[];
  readonly affectedRunIds: readonly RunId[];
  readonly recoveredEffectOperationIds: readonly OperationId[];
  readonly recoveredReviewRuns: readonly ReviewRunRecord[];
  readonly dismissedInteractionIds: readonly InteractionId[];
  readonly revision: bigint;
  readonly events: readonly PersistedEvent[];
}

export const REVIEW_FAILURE_CODES = [
  "no-visible-result",
  "reviewer-closed",
  "cancelled-before-start",
  "interrupted",
  "source-workspace-changed",
  "source-conversation-changed",
  "source-files-changed",
  "artifact-changed",
  "artifact-unavailable",
  "provider-failed"
] as const;
export type ReviewFailureCode = (typeof REVIEW_FAILURE_CODES)[number];
export type ReviewTargetKind = "changes" | "artifacts" | "task" | "mixed";
export type ReviewRunState = "running" | "completed" | "failed";
export type ReviewFreshness = "current" | "stale" | "unavailable";

export interface ReviewEvidenceSealRecord {
  readonly version: 1;
  readonly conversationSha256: string;
  readonly workspaceSha256: string;
  readonly filesSha256: string;
  readonly artifactsSha256: string;
  readonly sealSha256: string;
  readonly createdAt: UnixMillis;
  readonly revision: bigint;
}

export type ScheduleRuntimeOccurrencePhase =
  | "loading"
  | "claiming"
  | "persisting"
  | "running"
  | "queued"
  | "cancelling"
  | "finalizing"
  | "stalled"
  | "recovering";

/** Content-free durable ownership epoch for the active scheduler runtime. */
export interface SchedulerRuntimeOwnerRecord {
  readonly ownerId: string;
  readonly generation: number;
  readonly startedAt: UnixMillis;
  readonly heartbeatAt: UnixMillis;
  readonly leaseExpiresAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

/** Content-free durable lease for one scheduler dispatch occurrence. */
export interface ScheduleRuntimeOccurrenceRecord {
  readonly runId: RunId;
  readonly scheduleId: ScheduleId;
  readonly source: "automatic" | "run-now";
  readonly executionMode?: "agent" | "script";
  readonly phase: ScheduleRuntimeOccurrencePhase;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly scheduledAt: UnixMillis;
  readonly startedAt: UnixMillis;
  readonly heartbeatAt: UnixMillis;
  readonly lastProgressAt: UnixMillis;
  readonly leaseExpiresAt: UnixMillis;
  readonly stallDetectedAt?: UnixMillis;
  readonly abortRequestedAt?: UnixMillis;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface ReviewAttachmentRecord {
  readonly ordinal: number;
  readonly kind: "file" | "image";
  readonly displayName: string;
  readonly blob: BlobRef;
  readonly revision: bigint;
}

export interface ReviewSourceLeaseRecord {
  readonly reviewRunId: string;
  readonly sourceSessionId: SessionId;
  readonly fencingToken: bigint;
  readonly state: "active" | "released";
  readonly createdAt: UnixMillis;
  readonly releasedAt?: UnixMillis;
  readonly revision: bigint;
}

export interface ReviewRunRecord {
  readonly id: string;
  readonly sourceSessionId: SessionId;
  readonly reviewerSessionId?: SessionId;
  readonly targetKind: ReviewTargetKind;
  readonly state: ReviewRunState;
  readonly freshness: ReviewFreshness;
  readonly freshnessCheckedAt: UnixMillis;
  readonly result?: string;
  readonly findingsCount?: number;
  readonly failureCode?: ReviewFailureCode;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly endedAt?: UnixMillis;
  readonly revision: bigint;
}

export interface ReviewRunBundle {
  readonly run: ReviewRunRecord;
  readonly sourceLease: ReviewSourceLeaseRecord;
  readonly evidenceSeal: ReviewEvidenceSealRecord;
  readonly attachments: readonly ReviewAttachmentRecord[];
}

export interface CreateReviewRunInput {
  readonly id: string;
  readonly sourceSessionId: SessionId;
  readonly targetKind: ReviewTargetKind;
  readonly evidenceSeal: Omit<ReviewEvidenceSealRecord, "createdAt" | "revision">;
  readonly attachments: readonly Omit<ReviewAttachmentRecord, "ordinal" | "revision">[];
  readonly createdAt?: UnixMillis;
  readonly operationId?: OperationId;
  readonly traceId?: string;
}

export interface ListReviewRunsInput {
  readonly sourceSessionId?: SessionId;
  readonly reviewerSessionId?: SessionId;
  readonly state?: ReviewRunState;
  readonly limit?: number;
  readonly offset?: number;
}

export interface AttachReviewSessionInput {
  readonly reviewRunId: string;
  readonly reviewerSessionId: SessionId;
  readonly sourceLeaseFencingToken: bigint;
  readonly expectedRunRevision: bigint;
  readonly at?: UnixMillis;
  readonly operationId?: OperationId;
  readonly traceId?: string;
}

export interface SessionRuntimePolicyRecord {
  readonly sessionId: SessionId;
  readonly reviewRunId: string;
  readonly policy: "review_read_only";
  readonly sourceLeaseFencingToken: bigint;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export type FinishReviewRunInput = {
  readonly reviewRunId: string;
  readonly sourceLeaseFencingToken: bigint;
  readonly expectedRunRevision: bigint;
  /** Terminal execution and the final evidence observation commit atomically. */
  readonly freshness: ReviewFreshness;
  readonly freshnessCheckedAt?: UnixMillis;
  readonly at?: UnixMillis;
  readonly operationId?: OperationId;
  readonly traceId?: string;
} & (
  | { readonly state: "completed"; readonly result: string; readonly findingsCount?: number }
  | { readonly state: "failed"; readonly failureCode: ReviewFailureCode }
);

export interface ReobserveReviewInput {
  readonly reviewRunId: string;
  readonly expectedRunRevision: bigint;
  readonly freshness: ReviewFreshness;
  readonly checkedAt?: UnixMillis;
  readonly operationId?: OperationId;
  readonly traceId?: string;
}

export interface UpdateRunStateInput {
  readonly runId: RunId;
  readonly state: RunState;
  readonly error?: PublicError;
  readonly startedAt?: UnixMillis;
  readonly endedAt?: UnixMillis;
  readonly activeAttemptId?: AttemptId;
  readonly traceId: string;
  readonly operationId?: OperationId;
  /** A host policy may suppress only a successful terminal attention edge. */
  readonly suppressTerminalAttention?: boolean;
  /** Private Host recovery lease; only a failed Run may defer its attention. */
  readonly holdTerminalAttention?: boolean;
  /** A successful Scheduler run declared no user-visible result and is born read. */
  readonly markScheduleRunRead?: boolean;
  /** The Schedule owner explicitly requested a Mobile notice for this successful occurrence. */
  readonly notifyScheduleRunMobile?: boolean;
}

export interface UpdateQueueStateInput {
  readonly queueItemId: QueueItemId;
  readonly state: QueueState;
  /**
   * Optional current product-generation Attempt used only by the emitted
   * Queue projection. The durable Queue owner remains `attemptId`; this is
   * required when startup recovery observes the exact old dispatch from a new
   * product Session generation. Null emits a terminal projection that cannot
   * use a retired Attempt in the current product generation.
   */
  readonly projectionAttemptId?: AttemptId | null;
  readonly attemptId?: AttemptId;
  readonly error?: PublicError;
  readonly at?: UnixMillis;
  readonly traceId: string;
}

export interface StoreHealth {
  readonly schemaVersion: number;
  readonly journalMode: string;
  readonly foreignKeys: boolean;
  readonly revision: bigint;
  readonly globalCursor: bigint;
}

export interface UsageTokenTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
}

export interface UsageCostRates {
  /** Micros of the observation's currency for one million tokens in the corresponding class. */
  readonly inputMicrosPerMillion?: number;
  readonly outputMicrosPerMillion?: number;
  readonly cacheReadMicrosPerMillion?: number;
  readonly cacheWriteMicrosPerMillion?: number;
  readonly cacheWrite1hMicrosPerMillion?: number;
}

export interface UsageReferenceRequest extends UsageTokenTotals {
  readonly costRates?: UsageCostRates;
  readonly cacheWrite1hTokens?: number;
}

export interface RecordUsageObservationInput extends UsageTokenTotals {
  /** Cumulative one-hour subset of cacheWriteTokens, when reported by the source. */
  readonly cacheWrite1hTokens?: number;
  readonly ownerId: string;
  readonly sessionId: SessionId;
  /** Stable capability-neutral identity for one cumulative usage stream. */
  readonly sourceId: string;
  readonly generation: number;
  readonly backendId: BackendId;
  readonly providerId: string;
  readonly modelId: string;
  readonly measuredAt: UnixMillis;
  /** Cumulative upstream charge when the runtime reports one authoritatively. */
  readonly reportedCostMicros?: number;
  /** True when the reported amount is a subscription/catalog value projection, not billed spend. */
  readonly reportedCostEstimated?: boolean;
  /** False when the native observation explicitly omits part of its accounted cost. */
  readonly observedCostComplete?: boolean;
  /** Catalog pricing used only for the newly observed token delta. */
  readonly costRates?: UsageCostRates;
  /** Unquoted closed requests estimated in the observation's currency, independently of any reported charge. */
  readonly referenceRequests?: readonly UsageReferenceRequest[];
  /** Monotonic native thread totals can include inherited history before the first closed request. */
  readonly threadLastRequest?: UsageReferenceRequest;
  /** Cursor used before native thread identity was available, only within the same binding generation. */
  readonly priorSourceId?: string;
  readonly currencyCode?: string;
  /** Service-owned Run attribution, committed atomically with the source cursor. */
  readonly runUsage?: { readonly runId: RunId; readonly currencyCode?: string; readonly tokensComplete?: boolean; readonly modelGroupId?: string };
}

export interface UsageObservationResult extends UsageTokenTotals {
  readonly changed: boolean;
  readonly costMicros: number;
  readonly costComplete: boolean;
  readonly estimated: boolean;
  readonly day: string;
}

export interface RunModelRoute {
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly modelGroupId?: string;
}

export interface RunModelActivity {
  readonly sessionId: SessionId;
  readonly automated: boolean;
  readonly at: UnixMillis;
  readonly routes: readonly RunModelRoute[];
  readonly incomplete: boolean;
}

export interface UsageLedgerQuery {
  readonly ownerId: string;
  readonly fromDay?: string;
  readonly throughDay?: string;
  readonly backendId?: BackendId;
  readonly providerId?: string;
}

export interface UsageLedgerDailyRecord extends UsageTokenTotals {
  readonly ownerId: string;
  readonly sessionId: SessionId;
  readonly generation: number;
  readonly backendId: BackendId;
  readonly providerId: string;
  readonly modelId: string;
  readonly day: string;
  readonly costMicros: number;
  readonly currencyCode: string;
  readonly costComplete: boolean;
  readonly estimated: boolean;
  readonly firstMeasuredAt: UnixMillis;
  readonly lastMeasuredAt: UnixMillis;
  readonly revision: bigint;
}

export interface UsageLedgerSummary extends UsageTokenTotals {
  readonly costMicros: number;
  readonly currencyCode: string;
  readonly costComplete: boolean;
  readonly estimated: boolean;
  readonly periodStartedAt?: UnixMillis;
  readonly periodEndedAt?: UnixMillis;
  readonly measuredAt?: UnixMillis;
}

export type ModelPriceCurrency = "USD" | "CNY";

export interface ModelPriceOverrideRecord {
  readonly ownerId: string;
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly values: ModelPriceOverrideValues;
  readonly baseReference?: ModelPriceReferenceSnapshot;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface UpsertModelPriceOverrideInput {
  readonly ownerId: string;
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly values: ModelPriceOverrideValues;
  readonly baseReference?: ModelPriceReferenceSnapshot;
  readonly updatedAt?: UnixMillis;
}

export interface LocalRuntimeOwnerScope {
  readonly ownerId: string;
  readonly runtimeId: string;
  readonly ownerGeneration: number;
}

/** Content-free active-owner epoch for a service-node local runtime. */
export interface LocalRuntimeOwnerRecord extends LocalRuntimeOwnerScope {
  readonly activatedAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface ActivateLocalRuntimeOwnerInput extends LocalRuntimeOwnerScope {
  readonly activatedAt?: UnixMillis;
}

export type LocalRuntimeInstallationState = "installing" | "installed" | "failed" | "cancelled";

/** Durable install lease. It contains neither the install path nor a download URL. */
export interface LocalRuntimeInstallationRecord extends LocalRuntimeOwnerScope {
  readonly operationId: string;
  readonly state: LocalRuntimeInstallationState;
  readonly version?: string;
  readonly archiveSha256?: string;
  readonly publicErrorCode?: string;
  readonly startedAt: UnixMillis;
  readonly heartbeatAt: UnixMillis;
  readonly leaseExpiresAt: UnixMillis;
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface ClaimLocalRuntimeInstallationInput extends LocalRuntimeOwnerScope {
  readonly operationId: string;
  readonly at?: UnixMillis;
  readonly leaseDurationMs: number;
}

export interface LocalRuntimeInstallationClaim {
  readonly claimed: boolean;
  readonly recovered: boolean;
  readonly record: LocalRuntimeInstallationRecord;
}

export interface HeartbeatLocalRuntimeInstallationInput extends LocalRuntimeOwnerScope {
  readonly operationId: string;
  readonly at?: UnixMillis;
  readonly leaseDurationMs: number;
}

export interface CompleteLocalRuntimeInstallationInput extends LocalRuntimeOwnerScope {
  readonly operationId: string;
  readonly version: string;
  readonly archiveSha256: string;
  readonly at?: UnixMillis;
}

export interface FailLocalRuntimeInstallationInput extends LocalRuntimeOwnerScope {
  readonly operationId: string;
  readonly state: "failed" | "cancelled";
  readonly publicErrorCode: string;
  readonly at?: UnixMillis;
}

/** Resumable pull checkpoint. Digests are content identities, never paths. */
export interface LocalModelPullCheckpointRecord extends LocalRuntimeOwnerScope {
  readonly modelKey: string;
  readonly modelName: string;
  readonly completedBytes?: number;
  readonly totalBytes?: number;
  readonly percent?: number;
  readonly digests: readonly string[];
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface PutLocalModelPullCheckpointInput extends LocalRuntimeOwnerScope {
  readonly modelKey: string;
  readonly modelName: string;
  readonly completedBytes?: number;
  readonly totalBytes?: number;
  readonly percent?: number;
  readonly digests: readonly string[];
  readonly updatedAt?: UnixMillis;
}

/** Non-secret proof that one Provider catalog row is owned by this runtime. */
export interface LocalRuntimeProviderBindingRecord extends LocalRuntimeOwnerScope {
  readonly providerId: string;
  readonly providerVersion: bigint;
  readonly modelIds: readonly string[];
  readonly updatedAt: UnixMillis;
  readonly revision: bigint;
}

export interface PutLocalRuntimeProviderBindingInput extends LocalRuntimeOwnerScope {
  readonly providerId: string;
  readonly providerVersion: bigint;
  readonly modelIds: readonly string[];
  readonly updatedAt?: UnixMillis;
}
