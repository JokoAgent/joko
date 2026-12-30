export type ConnectionId = string;
export type BackendId = string;
export type TargetId = string;
export type SessionId = string;
export type RunId = string;
export type AttemptId = string;
export type QueueItemId = string;
export type OperationId = string;
export type EventId = string;
export type InteractionId = string;
export type ScheduleId = string;
export type ToolLeaseId = string;
export type ArtifactId = string;

export type UnixMillis = number;
export type FastMode = boolean | "ultrafast";

export type CapabilityReason =
  | "upstream_missing"
  | "not_implemented"
  | "platform_limited"
  | "policy_denied";

export interface Capability {
  readonly key: string;
  readonly supported: boolean;
  readonly reason?: CapabilityReason;
  readonly detail?: string;
  readonly options?: readonly string[];
}

/** `memory.native` can refresh local runtimes after accepted work finishes, without mutating remote-host policy. */
export const MEMORY_NATIVE_LIVE_LOCAL_OPTION = "live_local" as const;
/** `memory.native` remains disabled until the user saves an explicit Backend preference. */
export const MEMORY_NATIVE_DEFAULT_DISABLED_OPTION = "default_disabled" as const;
/** `memory.native` can destructively reset only the native memory owned by this local Backend runtime. */
export const MEMORY_NATIVE_RESET_LOCAL_OPTION = "reset_local" as const;

export type CapabilityManifest = ReadonlyMap<string, Capability>;

export const CAPABILITIES = [
  "session.discovery",
  "session.catalog",
  "session.preview",
  "session.auto_title",
  "session.ai_rename",
  "session.summary",
  "session.resume",
  "session.detach",
  "session.fork",
  "session.side_chat",
  "session.prewarm",
  "session.rewind",
  "session.rewind_to_start",
  "session.tree",
  "session.clone",
  "session.export",
  "session.portable_transfer",
  "session.attention",
  "session.message_delete",
  "session.reset",
  "review.isolated",
  "turn.stream",
  "turn.abort",
  "turn.graceful_stop",
  "turn.steer",
  "turn.follow_up",
  "input.text",
  "input.image",
  "input.image_metadata",
  "input.file",
  "input.mention",
  "model.list",
  "model.remote_execution",
  "model.switch",
  "model.effort",
  "model.fast_mode",
  "model.working_context",
  "provider.managed_catalog",
  "provider.account_usage",
  "provider.account_resets",
  "provider.engine_accounts",
  "provider.engine_account_usage",
  "provider.login",
  "provider.logout",
  "provider.refresh",
  "provider.model_refresh",
  "permission.modes",
  "permission.change",
  "plan_mode",
  "context.usage",
  "context.compact",
  "context.auto_compact",
  "context.auto_retry",
  "memory.curated",
  "memory.compaction_digest",
  "memory.native",
  "context.silent_encrypted_retry",
  "workspace.files",
  "workspace.files.watch",
  "workspace.files.write",
  "workspace.derive",
  "workspace.diff",
  "workspace.generated_files",
  "workspace.diff.sources",
  "workspace.diff.image_preview",
  "workspace.diff.stage",
  "workspace.diff.unstage",
  "workspace.diff.revert",
  "workspace.diff.commit",
  "workspace.diff.push",
  "workspace.diff.local_merge",
  "workspace.rewind",
  "workspace.extra_dirs",
  "interaction.permission",
  "interaction.question",
  "interaction.plan_review",
  "background.tasks",
  "background.tasks.cancel",
  "subagents.list",
  "subagents.default_model",
  "subagents.smart_routing",
  "subagents.detail",
  "subagents.transcript",
  "subagents.stop",
  "subagents.steer",
  "subagents.follow_up",
  "subagents.resume",
  "runtime.commands",
  "runtime.tools",
  "runtime.resources",
  "runtime.process_usage",
  "runtime.process_terminate",
  "runtime.user_shell",
  "tool.mcp",
  "tool.browser",
  "tool.computer",
  "tool.android"
] as const;

export type KnownCapability = (typeof CAPABILITIES)[number];

export type NativeNavigationTarget =
  | { readonly kind: "native_entry"; readonly entryId: string }
  | { readonly kind: "session_start" };

export interface NativeNavigationAnchor {
  readonly target: NativeNavigationTarget;
  readonly generation: number;
}

export function isNativeNavigationTarget(value: unknown): value is NativeNavigationTarget {
  if (value === null || typeof value !== "object") return false;
  const target = value as Record<string, unknown>;
  return target["kind"] === "session_start"
    ? Object.keys(target).length === 1
    : target["kind"] === "native_entry" && Object.keys(target).length === 2
      && typeof target["entryId"] === "string" && target["entryId"].length > 0
      && target["entryId"].length <= 4_096 && !/[\u0000-\u001f\u007f]/u.test(target["entryId"]);
}

/** Capabilities implemented entirely by the product Host and safely composed onto any Adapter. */
export const HOST_COMPOSED_CAPABILITIES = [
  "session.attention",
  "session.ai_rename",
  "session.auto_title",
  "session.summary",
  "workspace.files",
  "workspace.files.watch",
  "workspace.files.write",
  "workspace.diff",
  "workspace.generated_files",
  "workspace.diff.sources",
  "workspace.diff.image_preview",
  "workspace.diff.stage",
  "workspace.diff.unstage",
  "workspace.diff.revert",
  "workspace.diff.commit",
  "workspace.diff.push",
  "workspace.diff.local_merge",
  "workspace.rewind"
] as const satisfies readonly KnownCapability[];

export type HostComposedCapability = (typeof HOST_COMPOSED_CAPABILITIES)[number];

export type PermissionMode = "ask" | "acceptEdits" | "auto" | "bypassPermissions";
export type InputDisposition = "prompt" | "steer" | "follow_up";
export type QueueState =
  | "accepted"
  | "dispatching"
  | "backend_accepted"
  | "dispatch_unknown"
  | "completed"
  | "cancelled"
  | "failed";
export type RunState =
  | "queued"
  | "running"
  | "waiting"
  | "retrying"
  | "completed"
  | "aborted"
  | "failed"
  | "dispatch_unknown";

export interface BlobRef {
  readonly id: ArtifactId;
  /** Lowercase, 64-character hexadecimal digest without a prefix. */
  readonly sha256: string;
  readonly byteLength: number;
  readonly mimeType: string;
  readonly fileName?: string;
}

export const NATIVE_PROMPT_IMAGE_MEDIA_TYPES: readonly string[] = Object.freeze([
  "image/png", "image/jpeg", "image/gif", "image/webp"
]);

export const MAX_NATIVE_PROMPT_AUDIO_BYTES = 50 * 1024 * 1024;
export const NATIVE_PROMPT_AUDIO_SUFFIXES = Object.freeze([".wav", ".mp3", ".m4a", ".webm", ".ogg"] as const);

export function nativePromptAudioSuffix(file: Pick<BlobRef, "fileName" | "mimeType" | "byteLength">) {
  if (!file.fileName || /^https?:\/\//iu.test(file.fileName) || file.mimeType.trim().toLowerCase().startsWith("video/")
    || !Number.isSafeInteger(file.byteLength) || file.byteLength <= 0 || file.byteLength > MAX_NATIVE_PROMPT_AUDIO_BYTES) return undefined;
  const name = file.fileName.split(/[\\/]/u).at(-1)!.toLowerCase();
  return NATIVE_PROMPT_AUDIO_SUFFIXES.find(suffix => name.length > suffix.length && name.endsWith(suffix));
}

export interface ImageInputRegion {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly labels: readonly string[];
}

export interface ImageInput {
  readonly blob: BlobRef;
  readonly alt?: string;
  readonly annotation?: {
    readonly regions: readonly ImageInputRegion[];
    readonly crop?: ImageInputRegion;
  };
}

export interface FileInput {
  readonly blob: BlobRef;
  readonly workspacePath?: string;
}

export interface WorkspaceLineRange {
  /** Inclusive, one-based source lines. */
  readonly startLine: number;
  readonly endLine: number;
}

interface MentionInputBase {
  readonly label: string;
  readonly reference: string;
}

export type MentionInput = MentionInputBase & (
  | { readonly kind: "workspace_file"; readonly workspaceId?: string; readonly lineRange?: WorkspaceLineRange }
  | { readonly kind: "workspace_directory"; readonly workspaceId?: string; readonly lineRange?: never }
  | {
      readonly kind: "resource";
      /** Immutable content identity observed in the exact live runtime. */
      readonly discoveredRevision: string;
      /** Canonical positive decimal entity revision captured by that runtime. */
      readonly resourceVersion: string;
      /** Product/native runtime generation that owns the loaded snapshot. */
      readonly runtimeGeneration: number;
      readonly lineRange?: never;
    }
  | { readonly kind: "artifact"; readonly sourceSessionId: string; readonly lineRange?: never }
  | { readonly kind: "session"; readonly lineRange?: never }
);

/** Queue-private authority for one cross-task Artifact mention. Public
 * contracts carry sourceSessionId + Artifact ID only and never accept this
 * snapshot. The Store is the sole capture and validation owner. */
export interface ArtifactReferenceSnapshot {
  readonly mentionIndex: number;
  readonly sourceSessionId: string;
  readonly artifactId: string;
  readonly sourceAuthorityFingerprint: string;
  readonly targetSessionId: string;
  readonly targetAuthorityFingerprint: string;
  readonly artifactRevision: string;
  readonly artifactFingerprint: string;
}

/** Host-authored durable fence for one Session mention in a queued prompt.
 * The public input carries only the source Session identity; referenced
 * message bodies are reconstructed from Store immediately before dispatch. */
export interface SessionReferenceSnapshot {
  readonly mentionIndex: number;
  readonly sessionId: string;
  /** Decimal global Event cursor captured inside Queue admission. */
  readonly throughCursor: string;
  readonly sourceGeneration: number;
  readonly historyBindingFingerprint: string;
  /** Decimal Event cursor of the active history marker at admission. */
  readonly historyMarkerCursor?: string;
  readonly historyLeafId?: string;
}

/** An exact UTF-16 occurrence of one typed mention in PromptInput.text. */
export interface InputMentionRange {
  readonly start: number;
  readonly end: number;
  /** Index in PromptInput.mentions, independent of files, images, and text parts. */
  readonly mentionIndex: number;
}

/** One explicit ordinary message reference at its UTF-16 position in accepted text. */
export interface InputMessageReferenceRange {
  readonly start: number;
  readonly end: number;
  readonly sourceSessionId: string;
  readonly messageId: string;
  readonly eventId: string;
}

/** UTF-16 offsets identifying an inline source span with a compact display label. */
export interface InlineTextRange {
  readonly start: number;
  readonly end: number;
  readonly display: string;
}

export const INLINE_TEXT_RANGE_DISPLAY_LIMIT = 500;

/**
 * Validate wire/durable inline ranges without reordering or repairing them.
 * Offsets use JavaScript UTF-16 code units and may not split a surrogate pair.
 */
export function validInlineTextRanges(
  text: string,
  ranges: readonly InlineTextRange[]
): boolean {
  let previousEnd = 0;
  for (const range of ranges) {
    if (!Number.isSafeInteger(range.start)
      || !Number.isSafeInteger(range.end)
      || range.start < previousEnd
      || range.start < 0
      || range.end <= range.start
      || range.end > text.length
      || !isUtf16Boundary(text, range.start)
      || !isUtf16Boundary(text, range.end)
      || typeof range.display !== "string"
      || range.display.trim().length === 0
      || range.display.length > INLINE_TEXT_RANGE_DISPLAY_LIMIT) return false;
    previousEnd = range.end;
  }
  return true;
}

/** Validate identity ranges as received; never infer a target from visible text. */
export function validInputMentionRanges(
  text: string,
  mentions: readonly MentionInput[],
  ranges: readonly InputMentionRange[],
  pastedTextRanges: readonly InlineTextRange[] = []
): boolean {
  if (!validInlineTextRanges(text, pastedTextRanges)) return false;
  let previousEnd = 0;
  let pasteIndex = 0;
  for (const range of ranges) {
    if (!Number.isSafeInteger(range.start)
      || !Number.isSafeInteger(range.end)
      || range.start < previousEnd
      || range.start < 0
      || range.end <= range.start
      || range.end > text.length
      || !isUtf16Boundary(text, range.start)
      || !isUtf16Boundary(text, range.end)
      || !Number.isSafeInteger(range.mentionIndex)
      || range.mentionIndex < 0
      || range.mentionIndex >= mentions.length) return false;
    while (pasteIndex < pastedTextRanges.length && pastedTextRanges[pasteIndex]!.end <= range.start) pasteIndex += 1;
    if (pastedTextRanges[pasteIndex] !== undefined && pastedTextRanges[pasteIndex]!.start < range.end) return false;
    previousEnd = range.end;
  }
  return true;
}

function isUtf16Boundary(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return true;
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

export interface NativeTurnOwner {
  readonly queueItemId: QueueItemId;
  readonly attemptId: AttemptId;
  readonly generation: number;
}

export interface NativeSteerTarget extends NativeTurnOwner {
  readonly runId: RunId;
  readonly nativeTurnId: string;
  readonly allowManualPause: boolean;
  readonly workerReport?: true;
  readonly assignmentWorkerId?: string;
  /** Existing task handoff selected by its sender or receiving task. */
  readonly taskQueueItemId?: string;
  /** Strict same-turn requests may never become a future prompt. */
  readonly taskSteerOnly?: true;
  /** Present when the Lead selected a previously admitted queue item for this turn. */
  readonly queueSelectionOperationId?: string;
}

export interface PromptInput {
  readonly text: string;
  readonly images: readonly ImageInput[];
  readonly files: readonly FileInput[];
  readonly mentions: readonly MentionInput[];
  readonly replyQuote?: { readonly generation: number; readonly eventId: string; readonly messageId: string; readonly role: 'user' | 'assistant'; readonly excerpt: string };
  readonly todoQuote?: { readonly partnerId: string; readonly todoId: string; readonly revision: number; readonly title: string };
  /** Queue-only authority for typed Session mentions. Public mappers never
   * accept or emit this field, and dispatch removes it before Adapter input. */
  readonly sessionReferenceSnapshots?: readonly SessionReferenceSnapshot[];
  /** Queue-only authority for cross-task Artifact mentions. Public mappers
   * never accept or emit this field; Adapter dispatch receives it only through
   * the service-owned context and removes it from the prompt. */
  readonly artifactReferenceSnapshots?: readonly ArtifactReferenceSnapshot[];
  readonly disposition: InputDisposition;
  /** Exact service-owned target of an ordinary same-turn input. Public input cannot set this. */
  readonly nativeSteerTarget?: NativeSteerTarget;
  /** Host-only original route for a queued prompt admitted during a paired
   * Codex disconnection. Never accepted from clients or sent to the Adapter. */
  readonly pairedCodexReconnect?: string;
  /** True only when the product encoded inline quote atoms into text. */
  readonly quotesEncoded?: boolean;
  /** Durable UTF-16 spans for compact sent-paste rendering. */
  readonly pastedTextRanges?: readonly InlineTextRange[];
  /** Exact inline occurrences; mentions without inline text may omit these ranges. */
  readonly mentionRanges?: readonly InputMentionRange[];
  /** Exact ordinary message anchors. The Host resolves their current visible text before dispatch. */
  readonly messageReferences?: readonly InputMessageReferenceRange[];
  /** True only when this input text was produced wholly or partly by voice dictation. */
  readonly voiceDictation?: true;
  /**
   * Service-owned continuation identity. Public SendInput contracts never
   * accept this field; it exists so an internally replayed prompt can retain
   * its durable presentation and ownership fence through native history.
   */
  readonly automaticContinuation?: AutomaticContinuationInput;
  /** Queue-private authority for one Objective-owned turn. Public input
   * contracts never accept or emit this marker. */
  readonly objectiveContinuation?: ObjectiveContinuationInput;
  /** Queue-private completion of an owner input handoff. Public input never
   * accepts this marker; the originating live task must still authorize it. */
  readonly inputHandoffContinuation?: { readonly requestId: string };
  /** Private admission by the project Host after a background command exited. */
  readonly backgroundCommandContinuation?: true;
  /** Trusted message-service provenance. Never accepted from public input or
   * passed to an Adapter. The original Queue keeps it through edit and retry. */
  readonly messagingOrigin?: {
    readonly connectionId: string; readonly channelGeneration: number;
    readonly credentialGeneration: string; readonly bindingRevision: number;
    readonly partnerId: string; readonly conversationId: string; readonly requestId: string;
    readonly channel: string; readonly providerUserId: string; readonly isOwner: boolean;
    readonly userText: string;
  };
}

export interface AutomaticContinuationInput {
  readonly recoveryId: string;
  readonly sourceRunId: string;
  readonly attempt: number;
  readonly maximumAttempts: number;
  readonly sessionTotal: number;
}

export interface ObjectiveContinuationInput {
  readonly ownerGeneration: number;
  readonly turn: number;
}

export interface ProviderModel {
  readonly providerId: string;
  readonly modelId: string;
  /** Stable cross-runtime identity; route mutations must continue to use modelId. */
  readonly logicalId?: string;
  readonly displayName: string;
  readonly api:
    | "anthropic-messages"
    | "openai-responses"
    | "openai-completions"
    | string;
  readonly contextWindow: number;
  readonly contextWindowMax?: number;
  /** Route default for native working context when it differs from the catalog capacity. */
  readonly defaultWorkingContextTokens?: number;
  readonly maxOutputTokens: number;
  readonly contextWindowSource?: "declared" | "estimated";
  /** An estimate for the model picker that cannot configure the native runtime. */
  readonly contextWindowDisplayOnly?: true;
  readonly maxOutputTokensSource?: "declared" | "estimated";
  readonly supportsImages: boolean;
  /** Verified native file input on the current Backend and model route. */
  readonly supportsAudio?: boolean;
  /** Outputs delivered by this route. Native chat adapters default to text. */
  readonly outputModalities?: readonly ("text" | "image" | "audio")[];
  /** Explicit catalog denial used by tool-dependent routing; absence remains unknown. */
  readonly supportsTools?: boolean;
  /** Catalog default only; clients may keep an owner-scoped visibility override. */
  readonly defaultVisible?: boolean;
  /** Explicit Backend support; absence is conservatively treated as false. */
  readonly supportsFastMode?: boolean;
  readonly supportsUltrafastMode?: boolean;
  readonly thinkingLevels: readonly string[];
  readonly defaultEffort?: string;
  readonly defaultEffortUnknown?: boolean;
  readonly displayThinkingLevels?: readonly string[];
  readonly description?: string;
  readonly declaredInputModalities?: readonly string[];
  readonly declaredOutputModalities?: readonly string[];
  readonly declaredSupportsImages?: boolean;
  readonly declaredSupportsFastMode?: boolean;
  readonly declaredSupportsUltrafastMode?: boolean;
  readonly referenceApi?: string;
  readonly protocolMode?: "matching" | "compatibility" | "unknown";
  /** Absent fields are unknown; a quoted zero is free. Values are per million tokens. */
  readonly cost: ModelTokenPrices;
  /** Optional authoritative or catalog reference used for local cost estimates. */
  readonly pricing?: {
    readonly source: "providerReference" | "upstream";
    readonly currencyCode: string;
    readonly updatedAt?: number;
    readonly tariffs?: readonly ModelReferenceTariff[];
    readonly cacheReadAvailable?: boolean;
    readonly cacheWriteAvailable?: boolean;
    readonly fastModeMultiplier?: number;
    readonly longContext?: {
      /** Applies to the whole request only when its input exceeds this limit. */
      readonly inputTokenThreshold: number;
      /** Optional Fast-tier boundary when the provider publishes a different band. */
      readonly fastInputTokenThreshold?: number;
      /** Optional Fast multiplier inside this band; otherwise the top-level value applies. */
      readonly fastModeMultiplier?: number;
      readonly inputMultiplier: number;
      readonly outputMultiplier: number;
      readonly cacheReadMultiplier: number;
      readonly cacheWriteMultiplier: number;
    };
  };
}

export interface ModelTokenPrices {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly cacheWrite1h?: number;
}

export interface ModelReferenceTariff {
  readonly currencyCode: string;
  readonly variant: "standard" | "priority" | "batch" | "fast";
  readonly cost: ModelTokenPrices;
  /** Inclusive lower bound and exclusive upper bound; omitted bounds are unbounded. */
  readonly minInputTokens?: number;
  readonly maxInputTokens?: number;
  /** UTC calendar days, inclusive start and exclusive end. */
  readonly effectiveFrom: string;
  readonly effectiveUntil?: string;
  readonly sourceUrl: string;
  readonly verifiedAt: string;
}

export type ProviderLoginMethod = "api_key" | "oauth_browser" | "device_code" | "subscription" | "setup_token";

export type BackendProviderAccessKind =
  | "managed"
  | "apiKey"
  | "oauth"
  | "subscription"
  | "localKeyless"
  | "customEndpoint";

export interface BackendProviderCredentialSurface {
  readonly surfaceId: string;
  readonly capability: "image_generation";
  readonly kind: "api_key";
  /** Typed service-side execution protocol. Shared dispatch must never infer it from Provider identity. */
  readonly executionApi: "openai-images" | "gemini-images";
  readonly models: readonly {
    readonly modelId: string;
    readonly displayName: string;
  }[];
}

/** Stable, credential-free Provider identity advertised even when model discovery requires authentication. */
export interface BackendProviderDescriptor {
  readonly providerId: string;
  readonly displayName: string;
  /** Billing/access semantics for capability-driven client presentation. */
  readonly accessKind?: BackendProviderAccessKind;
  /** User-facing product attached to subscription access, when advertised. */
  readonly accessProduct?: string;
  /** False when the upstream model catalog omits price quotes. */
  readonly providesModelPricing?: boolean;
  readonly api: ProviderModel["api"];
  readonly authenticationState: BackendAuthenticationState;
  readonly loginMethods: readonly ProviderLoginMethod[];
  readonly supportsLogin: boolean;
  readonly supportsLogout: boolean;
  readonly supportsRefresh: boolean;
  readonly supportsModelRefresh: boolean;
  /** Service-owned supplemental credential inputs attached to this display source. */
  readonly credentialSurfaces?: readonly BackendProviderCredentialSurface[];
}

export type DynamicInputFieldType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "object"
  | "array"
  | "blob"
  | "unknown";

export interface DynamicInputFieldConstraints {
  readonly minimumLength?: number;
  readonly maximumLength?: number;
  readonly minimumNumber?: number;
  readonly maximumNumber?: number;
  readonly pattern?: string;
  /** Field path describing one array item, for example `edits[]`. */
  readonly itemFieldPath?: string;
}

/** Backend-neutral, display-safe projection of a runtime input schema. */
export interface DynamicInputField {
  readonly fieldPath: string;
  readonly title: string;
  readonly description: string;
  readonly type: DynamicInputFieldType;
  readonly required: boolean;
  readonly secret: boolean;
  readonly enumValues: readonly string[];
  readonly constraints?: DynamicInputFieldConstraints;
}

export interface DynamicInputSchema {
  readonly fields: readonly DynamicInputField[];
  readonly allowsAdditionalFields: boolean;
}

/** Tool identity is local to its owning BackendDescriptor. */
export interface BackendToolDescriptor {
  readonly toolId: string;
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly inputSchema: DynamicInputSchema;
  readonly requiresPermission: boolean;
  readonly streamingUpdates: boolean;
  readonly enabled: boolean;
}

export interface ProviderAccountUsageWindow {
  readonly usedPercent: number;
  readonly windowMinutes?: number;
  readonly resetAt?: number;
  readonly severity?: string;
  readonly capacity?: SubscriptionCapacityEstimate;
}

/** Owner-only estimate. Never used as an observed quota or a charge. */
export interface SubscriptionCapacityEstimate {
  readonly status: "warming" | "ready";
  readonly sampleCount: number;
  readonly observedDeltaPercent: number;
  readonly requiredDeltaPercent: number;
  readonly currentWindowUsd: number;
  readonly currentWindowTokens: number;
  readonly fullUsd?: number;
  readonly remainingUsd?: number;
  readonly fullTokens?: number;
  readonly remainingTokens?: number;
  readonly fullWeightedTokens?: number;
  readonly remainingWeightedTokens?: number;
  readonly cacheReadRatio?: number;
  readonly updatedAt: number;
}

export interface ProviderAccountCreditsSnapshot {
  readonly hasCredits?: boolean;
  readonly unlimited?: boolean;
  readonly balance?: string;
  readonly observedAt: number;
}

export interface ProviderAccountUsageBucket {
  readonly id: string;
  readonly displayName?: string;
  readonly primaryWindow?: ProviderAccountUsageWindow;
  readonly secondaryWindow?: ProviderAccountUsageWindow;
  readonly limitReached?: boolean;
  readonly planType?: string;
  readonly credits?: ProviderAccountCreditsSnapshot;
}

export interface ProviderAccountModelUsageWindow {
  readonly modelId?: string;
  readonly displayName: string;
  readonly window: ProviderAccountUsageWindow;
}

export interface ProviderAccountUsageSnapshot {
  readonly providerId: string;
  readonly primaryWindow?: ProviderAccountUsageWindow;
  readonly secondaryWindow?: ProviderAccountUsageWindow;
  readonly limitReached?: boolean;
  readonly planType?: string;
  readonly credits?: ProviderAccountCreditsSnapshot;
  readonly buckets?: readonly ProviderAccountUsageBucket[];
  readonly modelWindows?: readonly ProviderAccountModelUsageWindow[];
  readonly extraUsage?: {
    readonly enabled: boolean;
    readonly usedPercent?: number;
    readonly usedCredits?: number;
    readonly monthlyLimit?: number;
  };
  readonly resetCredits?: {
    readonly availableCount: number;
    readonly earliestExpiryAt?: number;
  };
  readonly observedAt: number;
}

export interface NativeModelUsage {
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly cost: number;
  readonly tokensComplete: boolean;
  readonly costComplete: boolean;
}

/** Reference rates per million tokens, with unquoted categories omitted. */
export interface NativeRequestPrice {
  readonly currencyCode: "USD" | "CNY";
  readonly cost: Pick<ModelTokenPrices, "input" | "output" | "cacheRead" | "cacheWrite">;
}

/** Closed native requests whose counters are included in the same accounting stream. */
export interface NativeUsageRequest {
  /** Optional engine reference captured at dispatch. Never an actual charge. */
  readonly referencePrice?: NativeRequestPrice;
  readonly requestId: string;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly fastMode: boolean;
  readonly requestedAt: number;
  readonly cacheWrite1hTokens?: number;
}

export interface UsageSnapshot {
  /** Latest closed request in a monotonic native thread. Internal Adapter/Host accounting evidence. */
  readonly lastRequestTokens?: Pick<NativeUsageRequest, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "totalTokens">;
  /** Native accounting-stream provenance for the Adapter/Host port, never a service Run total. */
  readonly nativeAccounting?: {
    readonly sourceId: string;
    readonly tokensComplete: boolean;
    readonly costComplete: boolean;
    readonly costEstimated: boolean;
    /** Cumulative per-model portions of this same stream, including native internal tasks. */
    readonly models?: readonly NativeModelUsage[];
    readonly requests?: readonly NativeUsageRequest[];
  };
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly contextTokens?: number;
  readonly contextWindow?: number;
  /** Observed request scope for reference pricing; never cumulative token totals. */
  readonly pricingContext?: {
    readonly inputTokens: number;
    readonly fastMode?: boolean | "ultrafast";
    readonly requestedAt?: number;
    readonly cacheWriteTtl?: "5m" | "1h";
    /** Native one-hour subset of this observation's cacheWriteTokens, when reported. */
    readonly cacheWrite1hTokens?: number;
  };
  readonly cost: number;
}

/** Exact deltas from the durable usage ledger, attached only to one owned Run completion. */
export interface RunUsageSummary {
  readonly tokensComplete: boolean;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly costMicros: number;
  /** Absent when the Run contains incomparable currencies; money stays in the original ledger. */
  readonly currencyCode?: string;
  readonly estimated: boolean;
  readonly costComplete: boolean;
  readonly completionEventId?: string;
  readonly messageId?: string;
}

export type BackendInstallationState =
  | "not_installed"
  | "installing"
  | "installed"
  | "update_available"
  | "error";

export type BackendAuthenticationState =
  | "not_required"
  | "signed_out"
  | "pending"
  | "authenticated"
  | "expired"
  | "refreshing"
  | "error";

export interface BackendDescriptor {
  readonly id: BackendId;
  /** Private implementation family projected only for management surfaces. */
  readonly adapterKind: string;
  /** Monotonic Orchestrator-owned process-instance generation. */
  readonly instanceGeneration: number;
  readonly displayName: string;
  readonly version: string;
  readonly health: "healthy" | "degraded" | "unavailable";
  readonly installationState: BackendInstallationState;
  readonly authenticationState: BackendAuthenticationState;
  readonly error?: PublicError;
  readonly capabilities: CapabilityManifest;
  /** Provider identities remain visible while a signed-out Backend has no discoverable models. */
  readonly providers?: readonly BackendProviderDescriptor[];
  readonly models: readonly ProviderModel[];
  readonly tools: readonly BackendToolDescriptor[];
  readonly diagnostics: readonly string[];
  /** Exact managed configuration accepted by this Adapter's production consumer. */
  readonly providerRuntimeSupport?: ProviderRuntimeSupport;
}

export type ProviderRuntimeProtocol =
  | "anthropic-messages"
  | "openai-responses"
  | "openai-completions"
  | "google-generative-ai";

export type ProviderConfigurationField =
  | "request_path"
  | "models_endpoint"
  | "headers"
  | "keyless"
  | "auth_header"
  | "model_limits"
  | "model_costs"
  | "model_input_modalities"
  | "model_thinking_levels"
  | "model_sampling"
  | "model_compatibility"
  | "model_fast_mode"
  | "model_endpoint"
  | "deferred_tools"
  | "image_generation";

export interface ProviderRuntimeSupport {
  readonly protocols: readonly ProviderRuntimeProtocol[];
  readonly fields: readonly ProviderConfigurationField[];
}

export interface TargetDescriptor {
  readonly id: TargetId;
  readonly backendId: BackendId;
  readonly displayName: string;
  readonly workspaceRoot: string;
  readonly managed: boolean;
  readonly trusted: boolean;
  /** Optional capability-neutral process/filesystem location. Absence means the service node. */
  readonly remoteWorkspace?: RemoteWorkspaceBinding;
}

export type RemoteWorkspaceBinding = SshWorkspaceBinding | DevicePeerWorkspaceBinding;

export interface SshWorkspaceBinding {
  readonly kind: "ssh";
  /** Target that owns the single SSH Host record and transport authority. */
  readonly hostTargetId: string;
  readonly hostId: string;
  readonly workspaceRoot: string;
}

export interface DevicePeerWorkspaceBinding {
  readonly kind: "device_peer";
  /** Stable controller Device that owns the durable control relation. */
  readonly controllerDeviceId: string;
  /** Stable target Device identity. A short-lived Connection or route generation is never persisted here. */
  readonly targetDeviceId: string;
  readonly workspaceRoot: string;
}

/** A service-node path explicitly approved for an agent in addition to its workspace. */
export interface ApprovedDirectory {
  readonly id: string;
  readonly path: string;
  readonly access: "read_only" | "read_write";
}

export type NativeSessionStart =
  | { readonly kind: "new"; readonly parentNativeReference?: string }
  | { readonly kind: "attach"; readonly nativeReference: string };

/** Settings applied only for the queued turn and restored after agent_settled. */
export interface TurnExecutionOverrides {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  /** Explicit false temporarily disables a fast session default for this turn. */
  readonly fastMode?: boolean | "ultrafast";
  readonly permissionMode?: PermissionMode;
  readonly planMode?: boolean;
  readonly extraDirectoryIds?: readonly string[];
}

export interface NativeSessionBinding {
  readonly opaqueRef: string;
  readonly nativeSessionId?: string;
  readonly generation: number;
}

export type SessionWorktreeSourceStrategy =
  | "explicit"
  | "remote_default_refreshed"
  | "remote_default_local"
  | "current_branch"
  | "local_default"
  | "head";

/** Durable, content-free binding between one product Session and an isolated checkout. */
export interface SessionWorktreeBinding {
  readonly leaseId: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly repositoryRoot: string;
  readonly branch: string;
  readonly sourceRef: string;
  readonly sourceCommit: string;
  readonly sourceStrategy: SessionWorktreeSourceStrategy;
  readonly sourceRefreshed: boolean;
  /** A verified reservation. Files and a branch are unavailable until the task promotes it. */
  readonly checkoutPending?: true;
  /** Exact service-owned checkout scope, including an inherited Git cone. */
  readonly sparseProfile?: { readonly id: string; readonly revision: string };
  readonly sourceRemote?: string;
  /** Stable remote checkout authority. Absent only for a service-node checkout. */
  readonly remote?: {
    readonly targetId: string;
    /** Exact durable execution location that owns the source checkout. */
    readonly binding: RemoteWorkspaceBinding;
    /** Stable remote machine/account identity; reconnect generations are excluded. */
    readonly executionIdentity: string;
    /** Canonical decimal Target revision at checkout acquisition. */
    readonly targetRevision: string;
    /** Identity of the remote owner manifest, distinct from a path or branch. */
    readonly manifestId: string;
  };
  readonly state: "active" | "preserved";
  readonly acquiredAt: UnixMillis;
  readonly updatedAt: UnixMillis;
}

/** A native session discovered by its owning Adapter for an authorized Target. */
export interface NativeSessionCandidate {
  readonly nativeReference: string;
  /** Adapter-owned managed destination used for duplicate lookup. Never project this field to clients. */
  readonly externalHistoryBinding?: string;
  readonly nativeSessionId?: string;
  readonly name?: string;
  readonly workspaceRoot?: string;
  readonly messageCount: number;
  readonly modifiedAt: UnixMillis;
  readonly state: "ready" | "error";
}

/** A native task surfaced by an Adapter-owned, read-only profile catalog scan. */
export interface NativeSessionCatalogEntry {
  readonly nativeReference: string;
  readonly nativeSessionId?: string;
  readonly title?: string;
  /** Observed source bytes, if known. Not a prediction of additional disk use. */
  readonly sourceSizeBytes?: number;
  /** The original working directory used when the native task ran. */
  readonly workingDirectory?: string;
  /** Stable navigation grouping root. It may differ from a Worktree working directory. */
  readonly projectDirectory?: string;
  readonly createdAt: UnixMillis;
  readonly modifiedAt: UnixMillis;
  readonly archived: boolean;
  readonly placement: "project" | "dialogue";
  /** Adapter-owned rule for filtering an already-imported native binding. */
  readonly existingMatch: "binding" | "binding_and_placement";
}

/** Bounded result of scanning one Backend profile's importable native tasks. */
export interface NativeSessionCatalogResult {
  readonly entries: readonly NativeSessionCatalogEntry[];
  /** Semantically rejected internal or non-user tasks. Scan errors and limits are excluded. */
  readonly rejectedCount: number;
}

/** Read-only bounded text from an exact Adapter-owned native file source. */
export interface NativeSessionPreview {
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly text: string; readonly at: UnixMillis }[];
  readonly truncated: boolean;
}

export const TASK_TAG_COLORS = [
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "gray",
  "pink",
  "coral",
  "teal",
  "indigo",
  "white"
] as const;

export type TaskTagColor = typeof TASK_TAG_COLORS[number];

/** Owner-scoped task label. Preset identity is presentation metadata only. */
export interface TaskTagDescriptor {
  readonly id: string;
  readonly name: string;
  readonly color: TaskTagColor;
  readonly presetKey?: string;
  readonly nameCustomized: boolean;
  readonly sortOrder: number;
  /** Name, color, and display-order conflict fence. */
  readonly revision: bigint;
  /** Attach/detach conflict fence used by destructive previews. */
  readonly associationRevision: bigint;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
}

export interface TaskTagCatalog {
  readonly tags: readonly TaskTagDescriptor[];
  /** Create/delete/reorder conflict fence. */
  readonly revision: bigint;
}

export interface SessionDescriptor {
  readonly id: SessionId;
  readonly backendId: BackendId;
  /** Immutable runtime/filesystem identity chosen when the Session is created. */
  readonly targetId: TargetId;
  /** Mutable navigation placement. Absence places the Session in Dialogue. */
  readonly projectId?: TargetId;
  /** Creation-time Scheduler ownership; cleared when that Schedule incarnation is deleted. */
  readonly automationOrigin?: SessionAutomationOrigin;
  /** Immutable product-level lineage for a task derived from another task. */
  readonly derivationOrigin?: SessionDerivationOrigin;
  readonly title: string;
  /** Durable ownership fence for automatic naming. Manual writes always win. */
  readonly titleSource?: "draft" | "attachment" | "placeholder" | "automatic" | "manual";
  /** Bounded, generated navigation aid. It is cleared when the Session is unpinned. */
  readonly summary?: string;
  readonly summarySourceCursor?: bigint;
  readonly summaryUpdatedAt?: UnixMillis;
  readonly binding: NativeSessionBinding;
  readonly pinned: boolean;
  readonly archived: boolean;
  /** Host-owned plugin background visibility; execution and archival are independent. */
  readonly hidden?: boolean;
  readonly deletedAt?: UnixMillis;
  readonly permissionMode: PermissionMode;
  readonly planMode: boolean;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly worktree?: SessionWorktreeBinding;
  /** Owner-scoped labels in catalog order. */
  readonly taskTags?: readonly TaskTagDescriptor[];
  /** Immutable creation-time copy of the Target's Remote workspace binding. */
  readonly remoteWorkspace?: RemoteWorkspaceBinding;
  /**
   * Private runtime system-prompt snapshot; never map into public Session projections.
   * Ordinary Sessions freeze it at creation. A service-owned Session may advance it
   * only through the Host's explicit safe-boundary refresh path.
   */
  readonly appendSystemPrompt?: string;
  /** Durable, content-free attention/read receipt projected by Orchestrator. */
  readonly attention?: SessionAttention;
  /** An explicit owner choice. An omitted deadline keeps the task snoozed indefinitely. */
  readonly snooze?: SessionSnooze;
  readonly createdAt: UnixMillis;
  readonly updatedAt: UnixMillis;
}

export interface SessionSnooze {
  readonly setAt: UnixMillis;
  readonly until?: UnixMillis;
}

export interface SessionDerivationOrigin {
  readonly kind: "fork" | "clone";
  /** Independent follow-up; inherited history supplies context, never authority. */
  readonly sideChat?: true;
  readonly sourceSessionId: SessionId;
  /** Product timeline identity, never a Backend-native entry identifier. */
  readonly sourceMessageId?: string;
  /** Durable Event anchor used to reload the source message outside recent history. */
  readonly sourceEventId?: EventId;
}

export interface SessionAutomationOrigin {
  readonly kind: "scheduler";
  readonly scheduleId: ScheduleId;
  readonly scheduleName?: string;
  readonly runId: RunId;
}

export type SessionAttentionKind = "done" | "awaiting" | "error";

/**
 * Backend-neutral attention projection. Cursors refer to durable Session
 * Events; no prompt, response, credential, or provider payload is retained.
 */
export interface SessionAttention {
  readonly kind: SessionAttentionKind;
  readonly unread: boolean;
  /** End of error priority. The stored unread receipt remains independently addressable. */
  readonly errorExpiresAt?: UnixMillis;
  /** The subject is a reading reminder and must not trigger completion delivery. */
  readonly manualUnread?: true;
  /** Event that established `kind`; may precede the CAS fence. */
  readonly subjectCursor: bigint;
  readonly subjectGeneration: number;
  readonly attentionCursor: bigint;
  readonly attentionGeneration: number;
  readonly readThroughCursor: bigint;
  readonly readThroughGeneration: number;
  readonly updatedAt: UnixMillis;
}

export interface RunDescriptor {
  readonly usage?: RunUsageSummary;
  readonly id: RunId;
  readonly sessionId: SessionId;
  readonly source: "user" | "schedule" | "system";
  readonly state: RunState;
  readonly terminalReason?: "refused";
  readonly parentRunId?: RunId;
  readonly activeAttemptId?: AttemptId;
  readonly createdAt: UnixMillis;
  readonly startedAt?: UnixMillis;
  readonly endedAt?: UnixMillis;
  readonly error?: PublicError;
}

export interface AttemptDescriptor {
  readonly id: AttemptId;
  readonly runId: RunId;
  readonly ordinal: number;
  /** Backend process instance selected by durable dispatch admission. */
  readonly backendInstanceGeneration?: number;
  readonly generation: number;
  readonly startedAt: UnixMillis;
  readonly endedAt?: UnixMillis;
  readonly error?: PublicError;
}

export interface QueueItemDescriptor {
  readonly id: QueueItemId;
  readonly sessionId: SessionId;
  readonly runId: RunId;
  readonly operationId: OperationId;
  readonly disposition: InputDisposition;
  readonly state: QueueState;
  /** Absent until the accepted item wins a durable Backend dispatch claim. */
  readonly backendInstanceGeneration?: number;
  readonly createdAt: UnixMillis;
  readonly dispatchedAt?: UnixMillis;
  readonly backendAcceptedAt?: UnixMillis;
  readonly bodyHash: string;
}

export const VOICE_DICTATION_INPUT_NOTE =
  "[输入说明] 系统追加的环境说明，不是用户消息，不要回应或复述。"
  + "本条消息全部或部分由语音转写而来，可能有同音字、专有名词或标点识别错误，请按上下文理解用户意图；"
  + "不必指出转写错误，关键内容拿不准时再向用户确认。";

export function buildVoiceDictationInputNote(marked: unknown): string | undefined {
  return marked === true ? VOICE_DICTATION_INPUT_NOTE : undefined;
}

export interface PublicError {
  readonly code: string;
  readonly message: string;
  readonly phase: string;
  readonly errorStatus?: number;
  readonly usageResetAt?: UnixMillis;
  readonly retryable: boolean;
  readonly stateMayHaveChanged: boolean;
  readonly recovery: string;
}
