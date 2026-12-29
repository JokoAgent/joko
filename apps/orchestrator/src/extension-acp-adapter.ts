import { createHash, randomUUID } from "node:crypto";
import { createTwoFilesPatch } from "diff";
import { isAcpMediaFailure } from "@joko/contracts";
import { AcpChildRuns } from "./acp-child-runs.js";
import {
  ACP_COMPACT_TIMEOUT_MS, AcpCompactOffer, AcpManualCompaction, acpContextReading, compactOffered, type AcpCompactControl
} from "./extension-acp-compaction.js";
import { attachmentName, prepareAcpResources, type ResolveAcpFile } from "./extension-acp-input.js";
import { sniffImageMime } from "./image-input-mime.js";
import { toolTranscript } from "./tool-transcript.js";
import { AcpSessionMcp, type OpenAcpMcp } from "./acp-session-mcp.js";
import { EngineAccountUnavailable, type EngineAccountLease, type ExtensionEngineAccountPool } from "./extension-engine-accounts.js";
import type { EngineAccountHandoff } from "./extension-engine-account-handoff.js";
import { ACP_CONTEXT_SNAPSHOT_MAX_BYTES, type AcpContextSnapshot, type AcpContextSnapshots } from "./extension-acp-context.js";
export type { AcpContextSnapshot } from "./extension-acp-context.js";
import type { AcpHttpServer } from "./extension-acp-workspace.js";
import {
  ACP_ELICITATION_CREATE_METHOD,
  encodeAcpElicitationResponse,
  parseAcpElicitationForm
} from "./acp-elicitation.js";
import {
  defaultAcpGlobalSkillDirs,
  expandAcpSkillInvocation,
  formatAcpMentionsContext,
  formatAcpSkillBriefing,
  hostedManagedSkillDirs,
  listAcpWorkspaceSkills,
  mergeAcpBriefingSkills,
  type AcpBriefingSkill
} from "./extension-acp-skills.js";
import { recoverAntigravityVerification, type StartVerification } from "./antigravity-verification.js";
import { isAntigravityProviderId } from "./session-runtime-recovery.js";
import { AntigravityTaskReceipts } from "./antigravity-task-receipts.js";
import { RpcRemoteFault, TransportFault, type AcpAccountFailure, type RpcTransport, type RpcTransportHandlers } from "@joko/adapter-codex";
import {
  assertHostedExecution, CAPABILITIES, CapabilityDrivenBackendAdapter, DESKTOP_INPUT_DENIAL, hostedExecutionEnvironmentNote, isDesktopInputCommand, JokoError, NATIVE_PROMPT_IMAGE_MEDIA_TYPES, redactSecrets,
  type AdapterContext, type BackendDescriptor, type BlobRef, type Capability, type CreateNativeSessionInput, type EventPayload,
  type HostedExecution, type MessageBlock, type NativeSessionBinding, type NativeSessionState, type PermissionMode, type PromptInput,
  parseNativeRequestPrice, type NativeRequestPrice, type ProviderModel, type TargetDescriptor, type ToolWorkDetails, type UsageSnapshot
} from "@joko/core";

type RpcValue = Parameters<RpcTransport["respond"]>[1];
type ServerRequest = Parameters<RpcTransportHandlers["onRequest"]>[0];
type Notification = Parameters<RpcTransportHandlers["onNotification"]>[0];
type AcpToolEvent = Extract<EventPayload, { type: "tool_start" | "tool_update" | "tool_result" }>;
export type AcpBackgroundEvent = AcpToolEvent | Extract<EventPayload, { type: "text_delta" | "thinking_delta" | "message_complete" | "usage" | "compaction" | "subagent_run" | "subagent_transcript" }>;

const ACP_PROTOCOL_VERSION = 1;
const ACP_STEERING_METHOD = "_session/steering";
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
export const ACP_ENGINE_KIND = "plugin-acp";
const DEFAULT_MODEL = "default";
const MAXIMUM_REPLY_CHARS = 1_000_000;
const MAXIMUM_TOOL_OUTPUT_CHARS = 8_192;
const MAXIMUM_IMAGE_BYTES = 8 * 1024 * 1024;
const STOP_GRACE_MS = 5_000;
const OPEN_TOOL_QUIET_MS = 30 * 60_000;
const BACKGROUND_REPLY_IDLE_MS = 2_000;
const COMPLETED_STOP_REASONS = new Set(["end_turn", "stop_sequence", "max_tokens", "max_turn_requests"]);
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

class RefusedAccountStart extends Error {
  constructor(readonly accountId: string, readonly failure: JokoError) { super("The engine account refused to start a new task."); }
}

function acpAccountError(failure: AcpAccountFailure, selected: string | undefined, reported: string | undefined, dispatched: boolean) {
  if (failure.kind === "auth-required") return acpError("ACP_ACCOUNT_LOGIN_REQUIRED", "The engine account requires sign-in.", dispatched);
  if (failure.kind === "overloaded") return acpError("ACP_ACCOUNT_OVERLOADED", "The engine account is temporarily overloaded.", dispatched);
  const active = selected === DEFAULT_MODEL ? undefined : selected;
  const other = reported !== undefined && reported !== active;
  return new JokoError({
    code: other ? "ACP_OTHER_MODEL_LIMITED" : active ? "ACP_MODEL_LIMITED" : "ACP_ACCOUNT_LIMITED",
    message: other ? "A different model in this session reached its usage limit."
      : active ? "The selected model reached its usage limit." : "The engine account reached its usage limit.",
    phase: "runtime", retryable: false, stateMayHaveChanged: dispatched,
    recovery: "Wait for the limit to reset or choose an available model.",
    ...(failure.errorStatus !== undefined && { errorStatus: failure.errorStatus }),
    ...(failure.resetsAt !== undefined && { usageResetAt: failure.resetsAt })
  });
}

export interface ExtensionAcpProcess {
  readonly transport: RpcTransport;
  readonly modelRelay?: import("./extension-model-relay.js").EngineModelProcess;
  readonly account?: EngineAccountLease;
  readonly startVerification?: StartVerification;
  readonly assertCurrent: () => void;
  readonly release: () => Promise<void>;
}

export interface AcpAccountSelection {
  readonly resuming: boolean;
  readonly modelId?: string;
  readonly providerId?: string;
  readonly excluded?: ReadonlySet<string>;
  readonly handoff?: EngineAccountHandoff;
}

export interface ExtensionAcpAdapterOptions {
  readonly id: string;
  readonly generation: number;
  readonly name: string;
  readonly version?: string;
  readonly approved: () => boolean;
  readonly preferences?: () => {
    readonly name?: string;
    readonly modelEfforts: readonly { readonly modelId: string; readonly effort: string }[];
  };
  readonly remoteWorkspace?: () => { readonly toolsOnSource: true; readonly isolatedGuests: boolean; readonly hostToolsOnly?: boolean } | undefined;
  readonly hosted?: {
    readonly execution: HostedExecution;
    readonly servers: readonly AcpHttpServer[];
    readonly assertModelAllowed: (providerId: string, modelId: string) => void;
    readonly release: () => Promise<void>;
    readonly hostToolsOnly?: {
      readonly storageDirectory: string;
      readonly allowedServerNames?: readonly string[];
    };
  };
  readonly openLocalMcp?: OpenAcpMcp;
  readonly open: (context: AdapterContext, selection: AcpAccountSelection) => Promise<ExtensionAcpProcess>;
  readonly accounts?: () => ExtensionEngineAccountPool | undefined;
  readonly globalSkillDirs?: readonly string[];
  readonly managedSkillDirs?: readonly string[];
  readonly resolveManagedSkills?: (context: AdapterContext, signal: AbortSignal) => Promise<readonly AcpBriefingSkill[]>;
  readonly resolveSessionSystemPrompt?: (context: AdapterContext, signal: AbortSignal) => Promise<string | undefined> | string | undefined;
  readonly contextSnapshots?: AcpContextSnapshots;
  readonly allowContextSnapshot?: (context: AdapterContext) => boolean;
  readonly resolveContextSnapshot?: (
    context: AdapterContext,
    acceptedMcpServers: readonly string[],
    signal: AbortSignal,
  ) => Promise<AcpContextSnapshot | undefined> | AcpContextSnapshot | undefined;
  readonly readBlob: (blob: BlobRef) => Promise<Uint8Array>;
  readonly resolveFile?: ResolveAcpFile;
  readonly catalogChanged: (observed: unknown) => void;
  readonly sessionCatalogChanged: (sessionId: string, binding: NativeSessionBinding, models: readonly ProviderModel[], manualCompaction: boolean) => void;
  readonly emitBackground: (sessionId: string, binding: NativeSessionBinding, payload: AcpBackgroundEvent, attemptId?: string) => Promise<void>;
}

interface ConfigOption {
  readonly id: string;
  readonly category: string;
  readonly value: string;
  readonly choices: readonly { readonly value: string; readonly name: string; readonly referencePrice?: NativeRequestPrice }[];
}

interface DispatchedModel {
  modelId: string;
  requestedAt: number;
  referencePrice?: NativeRequestPrice;
}

interface AcpReply {
  blockId: string;
  readonly blocks: Array<Extract<MessageBlock, { kind: "text" | "thinking" }>>;
  totalCharacters: number;
}

interface AcpTurn extends AcpReply {
  readonly receipts?: AntigravityTaskReceipts;
  pendingTextOwned?: boolean;
  readonly context: AdapterContext;
  readonly controller: AbortController;
  cancelTimer?: ReturnType<typeof setTimeout>;
  dispatched: boolean;
  cancelled: boolean;
  responseReceived?: boolean;
  lastVerificationWarning?: boolean;
  textMessageId?: string;
  thinkingStartedAt?: number;
  plan?: { readonly callId: string; readonly input: string };
}

interface AcpToolCall {
  readonly name: string;
  turn: AcpTurn | undefined;
  readonly attemptId?: string;
  input: string;
  work: ToolWorkDetails;
  content: string;
  rawOutput: string;
}

interface AcpLiveSession {
  readonly id: string;
  readonly nativeDefaults: Map<string, string>;
  canObserveDefault: boolean;
  readonly providerId: string;
  readonly defaultIsManual: boolean;
  readonly owner: ExtensionAcpProcess;
  readonly drainNotifications: () => Promise<void>;
  readonly compactOffer: AcpCompactOffer;
  hasHistory: boolean;
  compaction?: AcpManualCompaction;
  pendingBriefingRefresh?: symbol;
  readonly canResume: "session/load" | "session/resume" | undefined;
  readonly canUseImages: boolean;
  readonly skillsRoot: string;
  readonly targetId: string;
  steeringOffered: boolean;
  waitingForInteractionAnswer: number;
  needsSkillBriefing?: boolean;
  legacyDispatched?: () => void;
  pendingFallbackSystemPrompt?: string;
  readonly binding: NativeSessionBinding;
  readonly planPrefix: string;
  readonly children?: AcpChildRuns;
  readonly localMcp?: AcpSessionMcp;
  lastBackgroundAt?: number;
  readonly tools: Map<string, AcpToolCall>;
  readonly closedTools: Set<string>;
  permissionMode: PermissionMode;
  hasNativeMode: boolean;
  modeUnconfirmed?: boolean;
  needsWorkspaceNote?: boolean;
  config: readonly ConfigOption[];
  reportedSelection: string;
  peakContextTokens: number;
  watermarkWindow: number;
  autoCompactBaseline: number;
  latestCompactedContext: number | null;
  usage?: UsageSnapshot;
  preparingPrompt?: boolean;
  turn?: AcpTurn;
  openToolTimer?: ReturnType<typeof setTimeout>;
  backgroundReply?: AcpReply;
  readonly backgroundReceipts?: AntigravityTaskReceipts;
  replyTimer?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
}

export class ExtensionAcpAdapter extends CapabilityDrivenBackendAdapter {
  readonly id: string;
  private readonly providerId: string;
  private readonly sessions = new Map<string, AcpLiveSession>();
  private readonly opening = new Map<string, { readonly controller: AbortController; readonly result: Promise<AcpLiveSession> }>();
  private readonly pendingCleanup = new Set<ExtensionAcpProcess>();
  private disposal?: Promise<void>;
  private readonly confirmedIdleExits = new Set<string>();
  private version: string;
  private capabilityState = { resume: false, images: false, steering: false, model: false, effort: false, modes: ["ask", "bypassPermissions"] as readonly PermissionMode[] };
  private models: readonly ProviderModel[] = [];
  private disposed = false;

  constructor(private readonly options: ExtensionAcpAdapterOptions) {
    super();
    this.id = options.id;
    this.providerId = options.id;
    this.version = options.version ?? "";
  }

  get engineAccountPool(): ExtensionEngineAccountPool | undefined {
    return this.options.approved() ? this.options.accounts?.() : undefined;
  }

  get hostedExecutionCapabilities() { return this.options.approved() ? this.options.remoteWorkspace?.() : undefined; }

  assertHostedModelCurrent(): void {
    for (const session of this.sessions.values()) this.assertReportedModel(session);
  }

  private assertReportedModel(session: AcpLiveSession): void {
    this.options.hosted?.assertModelAllowed(session.providerId, config(session, "model")?.value ?? DEFAULT_MODEL);
  }

  async describe(): Promise<BackendDescriptor> {
    const ready = !this.disposed && this.options.approved();
    const state = this.capabilityState;
    const preferences = ready ? this.options.preferences?.() : undefined;
    const displayName = preferences?.name ?? this.options.name;
    const defaults = new Map(preferences?.modelEfforts.map(row => [row.modelId, row.effort]));
    const models = new Map(this.models.map(model => [model.modelId, model]));
    const providers = this.engineAccountPool?.providers() ?? [{ id: this.providerId, label: this.options.name }];
    for (const session of this.sessions.values()) {
      for (const model of this.modelsForOptions(session.config, session.canUseImages, session.providerId, session.nativeDefaults)) {
        if (!models.has(model.modelId)) models.set(model.modelId, model);
      }
    }
    return {
      id: this.id, adapterKind: ACP_ENGINE_KIND, instanceGeneration: this.options.generation,
      displayName, version: this.version,
      health: ready ? "healthy" : "unavailable", installationState: "installed", authenticationState: ready ? "not_required" : "error",
      models: ready ? providers.flatMap(provider => [models.get(DEFAULT_MODEL) ?? this.model(DEFAULT_MODEL, displayName, state.images),
        ...[...models.values()].filter(model => model.modelId !== DEFAULT_MODEL)].map(model => {
          const preferred = provider.id === this.providerId ? defaults.get(model.modelId) : undefined;
          return {
            ...model, providerId: provider.id,
            ...(model.providerId !== provider.id && model.defaultEffort ? { defaultEffort: undefined, defaultEffortUnknown: true } : {}),
            ...(preferred && model.thinkingLevels.includes(preferred) ? { defaultEffort: preferred, defaultEffortUnknown: false } : {})
          };
        })) : [],
      providers: ready ? providers.map(provider => ({
        providerId: provider.id, displayName: provider.id === this.providerId ? displayName : provider.label, accessKind: "localKeyless" as const, api: "acp",
        authenticationState: "not_required" as const, loginMethods: [], supportsLogin: false, supportsLogout: false,
        supportsRefresh: false, supportsModelRefresh: false, providesModelPricing: false
      })) : [],
      tools: [], diagnostics: [],
      capabilities: new Map(CAPABILITIES.map(key => {
        const imageInput = key === "input.image" && state.images
          || key === "input.image_metadata" && !state.images && !this.options.hosted;
        const options = key === "permission.modes" ? state.modes
          : key === "input.mention" && !this.options.hosted ? ["workspace_file", "workspace_line_range", "workspace_directory_local"]
          : imageInput ? NATIVE_PROMPT_IMAGE_MEDIA_TYPES : undefined;
        const supported = ready && (
          ["turn.stream", "turn.abort", "turn.graceful_stop", "input.text", "input.mention", "model.list", "permission.modes", "permission.change", "interaction.permission"].includes(key)
          || (["interaction.question", "subagents.list", "subagents.detail", "subagents.transcript"].includes(key)
            && this.options.hosted?.hostToolsOnly === undefined)
          || ((key === "session.resume" || key === "session.detach") && state.resume)
          || (key === "turn.steer" && state.steering)
          || key === "context.usage" || (key === "context.compact" && !this.options.hosted)
          || imageInput
          || (key === "input.file" && !this.options.hosted && this.options.resolveFile !== undefined)
          || (key === "model.switch" && (state.model || models.size > 0))
          || (key === "model.effort" && state.effort)
          || (key === "provider.engine_accounts" && this.engineAccountPool !== undefined)
          || (key === "provider.engine_account_usage" && this.engineAccountPool?.options.declaration.reportsUsage === true)
        );
        return [key, { key, supported, ...(supported ? {} : { reason: "upstream_missing" }), ...(options === undefined ? {} : { options }) } satisfies Capability] as const;
      }))
    };
  }

  async validateTarget(target: TargetDescriptor): Promise<void> {
    if (this.disposed || !this.options.approved() || target.backendId !== this.id || target.remoteWorkspace !== undefined) {
      throw acpError("ACP_ENGINE_UNAVAILABLE", "This task engine requires its current local plugin approval.");
    }
  }

  async createSession(input: CreateNativeSessionInput, context: AdapterContext, handoff?: EngineAccountHandoff): Promise<NativeSessionBinding> {
    if (handoff) {
      const pool = this.engineAccountPool;
      if (!pool || handoff.route !== input.providerId) throw acpError("ACP_ACCOUNT_UNAVAILABLE", "The engine account handoff is unavailable.");
      pool.assertHandoff(context.sessionId, handoff);
    }
    if (input.nativeStart !== undefined && (input.nativeStart.kind !== "new" || input.nativeStart.parentNativeReference !== undefined) ||
      input.fastMode !== false || !this.capabilityState.modes.includes(input.permissionMode) ||
      input.providerId !== undefined && input.providerId !== this.providerId && !this.engineAccountPool?.providers().some(provider => provider.id === input.providerId)
        && !(handoff && this.engineAccountPool?.ownsMergedProvider(context.sessionId, input.providerId))) {
      throw acpError("ACP_SELECTION_UNAVAILABLE", "The task engine does not support this native session selection.");
    }
    input.assertNativeCreationCurrent?.();
    const session = await this.open(context, undefined, input.permissionMode, input.assertNativeCreationCurrent, input.modelId, input.providerId, handoff);
    try {
      input.assertNativeCreationCurrent?.();
      if (input.modelId !== undefined && input.modelId !== DEFAULT_MODEL) await this.configure(session, "model", input.modelId);
      if (input.effort !== undefined && input.effort !== "off") await this.configureEffort(session, input.effort);
      else if (input.effort === undefined && session.providerId === this.providerId && !handoff) {
        const modelId = config(session, "model")?.value;
        const preferred = this.options.preferences?.().modelEfforts.find(row => row.modelId === modelId)?.effort;
        const negotiated = config(session, "thought_level");
        if (preferred && negotiated && negotiated.value.toLowerCase() !== preferred
          && negotiated.choices.some(item => item.value.toLowerCase() === preferred)) {
          await this.configureEffort(session, preferred);
        }
      }
      this.assertReportedModel(session);
      session.owner.assertCurrent();
      this.publish(session);
      session.owner.account?.idle();
      return session.binding;
    } catch (error) {
      await this.stop(context.sessionId, session, true);
      throw error;
    }
  }

  async resumeSession(binding: NativeSessionBinding, context: AdapterContext): Promise<NativeSessionState> {
    const nativeId = this.nativeId(binding, context, true);
    const current = this.sessions.get(context.sessionId);
    if (current !== undefined && (current.binding.opaqueRef !== binding.opaqueRef || current.binding.generation !== context.generation)) {
      throw acpError("ACP_SESSION_UNAVAILABLE", "The native task binding changed.");
    }
    const session = current ?? await this.open(context, nativeId, "ask");
    session.owner.assertCurrent();
    this.assertReportedModel(session);
    if (!current) session.owner.account?.idle();
    return this.state(session);
  }

  readLiveTurnRunning(binding: NativeSessionBinding, context: AdapterContext): boolean {
    const session = this.exactSession(context);
    this.nativeId(binding, context);
    return session.turn !== undefined;
  }

  override async inspectSession(binding: NativeSessionBinding, context: AdapterContext): Promise<NativeSessionState> {
    const session = this.exactSession(context);
    this.nativeId(binding, context);
    return this.state(session);
  }

  hasConfirmedIdleSessionExit(sessionId: string, binding: NativeSessionBinding): boolean {
    return this.confirmedIdleExits.has(JSON.stringify([sessionId, binding.opaqueRef, binding.generation]));
  }

  override async closeSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void> {
    this.nativeId(binding, context);
    const session = this.sessions.get(context.sessionId);
    if (session !== undefined) {
      if (session.binding.opaqueRef !== binding.opaqueRef || session.binding.generation !== binding.generation) {
        throw acpError("ACP_SESSION_UNAVAILABLE", "The task engine cannot close a different native binding.");
      }
      await this.stop(context.sessionId, session, false);
    }
  }

  async detachSession(binding: NativeSessionBinding, context: AdapterContext): Promise<void> {
    await this.closeSession(binding, context);
  }

  override async setModel(providerId: string, modelId: string, context: AdapterContext): Promise<ProviderModel> {
    const session = this.exactSession(context);
    this.options.hosted?.assertModelAllowed(providerId, modelId);
    if (providerId !== session.providerId) throw acpError("ACP_MODEL_UNAVAILABLE", "The model belongs to another task engine provider.");
    const models = this.modelsForOptions(session.config, session.canUseImages, session.providerId, session.nativeDefaults);
    const selected = models.find(model => model.modelId === modelId);
    if (modelId === DEFAULT_MODEL && selected === undefined && session.turn === undefined) {
      this.assertReportedModel(session);
      return models.find(model => model.modelId === config(session, "model")?.value) ?? this.model(DEFAULT_MODEL, this.options.name, session.canUseImages, [], session.providerId);
    }
    if (selected === undefined || session.turn !== undefined) throw acpError("ACP_MODEL_UNAVAILABLE", "The task engine cannot select this model now.");
    await this.configure(session, "model", modelId);
    this.assertReportedModel(session);
    this.publish(session);
    return this.sessionModels(session.id, session.binding)?.find(model => model.modelId === modelId) ?? selected;
  }

  override async setEffort(level: string, context: AdapterContext): Promise<void> {
    const session = this.exactSession(context);
    await this.configureEffort(session, level);
    this.publish(session);
  }

  override async setPermissionMode(mode: PermissionMode, context: AdapterContext): Promise<void> {
    const session = this.exactSession(context);
    if (session.compaction) throw acpError("ACP_TASK_BUSY", "The engine is compacting context.");
    await this.applyPermissionMode(session, mode);
  }

  private async resolveBriefing(context: AdapterContext, localMemory: boolean): Promise<string | undefined> {
    return (await this.options.resolveSessionSystemPrompt?.(context, context.signal))?.trim() || (localMemory && !this.options.hosted
      ? [context.ordinaryMemoryPrompt?.trim(), context.appendSystemPrompt?.trim()].filter(Boolean).join("\n\n") || undefined : undefined);
  }

  override async compact(instructions: string | undefined, context: AdapterContext, control?: AcpCompactControl): Promise<"noop" | "compacted"> {
    if (this.options.hosted || context.hostedExecution || context.runtimePolicy) return this.unsupported("context.compact");
    const session = this.exactSession(context);
    await session.compactOffer.wait(context.signal);
    await session.drainNotifications();
    const { owner, binding } = session;
    const assertLive = () => {
      context.signal.throwIfAborted();
      if (this.exactSession(context) !== session || !owner.transport.running) {
        throw acpError("ACP_SESSION_UNAVAILABLE", "The original session is no longer available.");
      }
    };
    assertLive();
    if (!session.compactOffer.available) return this.unsupported("context.compact");
    if (instructions?.trim()) return this.unsupported("context.compact.custom_instructions");
    if (session.preparingPrompt || this.busy(session)) throw acpError("ACP_TASK_BUSY", "The engine still owns active work.");
    if (!session.hasHistory) return "noop";
    control?.assertCurrent();
    const selected = config(session, "model");
    const model = selected?.value;
    const reserve = () => context.modelSelection && context.resolveModelReservePercent?.(context.modelSelection);
    const operation = new AcpManualCompaction(session.usage, control?.reading);
    const compactionId = "acp.compaction:" + randomUUID();
    const boundary = { type: "compaction", reason: "manual", automatic: false, compactionId, nativeHistory: {},
      ...(operation.before !== undefined && { tokensBefore: operation.before }) } as const;
    const assertDispatch = () => {
      assertLive();
      control?.assertCurrent();
      if (!session.compactOffer.available || session.compaction !== operation || session.turn || session.preparingPrompt
        || this.backgroundBusy(session) || config(session, "model")?.value !== model || session.modeUnconfirmed) {
        throw acpError("ACP_COMPACTION_UNAVAILABLE", "The engine can no longer compact this session.");
      }
      owner.account?.assertDispatchable(model, reserve());
    };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let stop: ReturnType<typeof setTimeout> | undefined;
    let dispatchedModel: DispatchedModel | undefined;
    let finishModel: (() => UsageSnapshot | undefined) | undefined;
    let cancelled = false;
    let started = false;
    session.compaction = operation;
    try {
      await owner.account?.startPrompt(model, context.signal, reserve());
      assertDispatch();
      await context.emit({ ...boundary, state: "started" });
      started = true;
      const response = record(await owner.transport.request("session/prompt", {
        sessionId: binding.nativeSessionId!, prompt: [{ type: "text", text: "/compact" }]
      }, {
        signal: context.signal, mutation: true, timeoutMs: null, beforeDispatch: assertDispatch,
        onDispatch: () => {
          if (owner.modelRelay) {
            if (!control || context.target.remoteWorkspace || !context.target.trusted) {
              throw acpError("ACP_COMPACTION_UNAVAILABLE", "The original local model permission is required.");
            }
            finishModel = owner.modelRelay.begin(context.signal, () => {
              assertLive();
              control.assertCurrent();
              owner.account?.assertDispatchable(model, reserve());
              if (session.compaction !== operation || !operation.dispatched || operation.timedOut || operation.responded) {
                throw acpError("ACP_COMPACTION_UNAVAILABLE", "The compaction request has ended.");
              }
            });
          }
          dispatchedModel = dispatchedSelection(selected);
          operation.dispatched = true;
          timeout = setTimeout(() => {
            if (session.compaction !== operation || operation.responded) return;
            operation.timedOut = true;
            const retire = () => {
              if (session.compaction === operation && !operation.responded) void this.stop(session.id, session, true).catch(() => undefined);
            };
            stop = setTimeout(retire, STOP_GRACE_MS);
            stop.unref?.();
            void owner.transport.notify("session/cancel", { sessionId: binding.nativeSessionId! }).catch(retire);
          }, ACP_COMPACT_TIMEOUT_MS);
          timeout.unref?.();
        },
        onResponseObserved: () => { operation.responded = true; }
      }));
      operation.responded = true;
      await session.drainNotifications();
      assertLive();
      const usage = finishModel?.() ?? promptUsage(response?.["usage"], compactionId, undefined, dispatchedModel);
      finishModel = undefined;
      if (usage) await context.emit({ type: "usage", usage });
      cancelled = response?.["stopReason"] === "cancelled";
      if (operation.timedOut || response?.["stopReason"] !== "end_turn") {
        throw acpError("ACP_COMPACTION_FAILED", "The engine did not finish compacting context.", true);
      }
      assertLive();
      const after = operation.after;
      const size = operation.reported?.size ?? operation.window;
      const current = after ?? operation.before;
      if (current !== undefined && size !== undefined) session.usage = contextReading(binding, current, size);
      session.peakContextTokens = after ?? 0;
      session.watermarkWindow = size ?? 0;
      session.autoCompactBaseline = 0;
      session.latestCompactedContext = after ?? 0;
      session.pendingBriefingRefresh = Symbol();
      await context.emit({ ...boundary, state: "completed", ...(after !== undefined && { tokensAfter: after }) });
      return "compacted";
    } catch (error) {
      const billed = finishModel?.();
      finishModel = undefined;
      // Transport loss does not prove that the engine stopped compacting. A
      // following queued prompt must not race an unconfirmed native request.
      if (operation.dispatched && !operation.responded && !(error instanceof RpcRemoteFault)) {
        await this.stop(session.id, session, true).catch(() => undefined);
      }
      if (started) {
        try { if (billed) await context.emit({ type: "usage", usage: billed }); }
        finally { await context.emit({ ...boundary, state: cancelled && !operation.timedOut ? "aborted" : "failed" }); }
      }
      if (operation.timedOut) throw acpError("ACP_COMPACTION_TIMEOUT", "The engine did not finish compacting in time.", true);
      if (error instanceof RpcRemoteFault && error.acpAccountFailure && !session.closing && session.compaction === operation) {
        owner.account?.cool(error.acpAccountFailure, error.acpLimitedModel ?? model);
        throw acpAccountError(error.acpAccountFailure, model, error.acpLimitedModel, operation.dispatched);
      }
      if (error instanceof JokoError || !operation.dispatched) throw error;
      throw acpError("ACP_COMPACTION_FAILED", "The engine did not finish compacting context.", true);
    } finally {
      clearTimeout(timeout);
      clearTimeout(stop);
      finishModel?.();
      session.compaction = undefined;
      owner.account?.idle();
    }
  }

  async send(input: PromptInput, context: AdapterContext): Promise<void> {
    const session = this.exactSession(context);
    this.assertReportedModel(session);
    if (input.disposition === "steer") {
      await this.sendSteer(session, input, context);
      return;
    }
    if (session.turn !== undefined || session.compaction || (input.disposition !== "prompt" && input.disposition !== "follow_up")) {
      throw acpError("ACP_INPUT_UNAVAILABLE", "The task engine cannot accept this input.");
    }
    if (session.preparingPrompt) throw acpError("ACP_TASK_BUSY", "The task engine is already preparing a prompt.");
    session.preparingPrompt = true;
    let active = session;
    try {
      if (session.localMcp) active = await this.refreshMcp(session, context);
      this.assertReportedModel(active);
      await this.sendPrompt(active, input, context);
    } finally { session.preparingPrompt = active.preparingPrompt = false; }
  }

  private beginMcpCall(session: AcpLiveSession | undefined) {
    const turn = session?.turn;
    if (!session || !turn?.context.inputAttemptId || !turn.context.inputQueueItemId) throw new Error("No engine prompt owns this tool.");
    const signal = AbortSignal.any([turn.controller.signal, turn.context.signal]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (!turn.dispatched || turn.cancelled || turn.responseReceived || session.turn !== turn
        || this.exactSession(turn.context) !== session || !session.owner.transport.running) {
        throw new Error("The engine tool's prompt was retired.");
      }
      turn.context.nativeToolAuthorization?.assertCurrent();
    };
    assertCurrent();
    // An HTTP call may originate in a child. It never proves native root ownership.
    session.waitingForInteractionAnswer += 1;
    return { signal, assertCurrent, release: () => { session.waitingForInteractionAnswer -= 1; } };
  }

  private busy(session: AcpLiveSession): boolean {
    return !!(session.turn || session.compaction || this.backgroundBusy(session));
  }

  private backgroundBusy(session: AcpLiveSession): boolean {
    return !!(session.waitingForInteractionAnswer || session.tools.size
      || session.backgroundReply || session.children?.hasRunningChild
      || (session.lastBackgroundAt && Date.now() - session.lastBackgroundAt <= 30_000));
  }

  canReplaceIdleSession(sessionId: string, binding: NativeSessionBinding): boolean {
    const session = this.sessions.get(sessionId);
    return !!session && !session.closing && session.binding.opaqueRef === binding.opaqueRef
      && session.binding.nativeSessionId === binding.nativeSessionId && session.binding.generation === binding.generation
      && !this.busy(session);
  }

  private async refreshMcp(session: AcpLiveSession, context: AdapterContext): Promise<AcpLiveSession> {
    const busy = () => this.busy(session);
    await session.drainNotifications();
    const guard = () => {
      context.signal.throwIfAborted();
      if (this.exactSession(context) !== session) throw acpError("ACP_SESSION_UNAVAILABLE", "The task engine changed while refreshing tools.");
    };
    guard();
    const action = await session.localMcp!.sync(context.signal, !!session.canResume, busy, async (servers, assertCurrent) => {
      await session.owner.transport.request("_session/set_mcp_servers",
        { sessionId: session.binding.nativeSessionId!, mcpServers: [...servers] },
        { mutation: true, signal: context.signal, beforeDispatch: () => {
          assertCurrent();
          guard();
          if (busy()) throw acpError("ACP_TASK_BUSY", "The engine still owns background work.");
        } });
    });
    guard();
    if (action !== "resume" || busy()) return session;
    // The engine cannot update in place. Reload the exact binding before any
    // prompt is dispatched, and verify that the original account and choices survived.
    const nativeId = this.nativeId(session.binding, context);
    const model = config(session, "model")?.value;
    const effort = config(session, "thought_level")?.value;
    const account = session.owner.account?.id;
    const provider = session.providerId;
    await this.stop(session.id, session, false);
    const resumed = await this.open(context, nativeId, session.permissionMode, undefined, model, provider);
    resumed.preparingPrompt = true;
    try {
      if (!resumed.localMcp || resumed.binding.opaqueRef !== session.binding.opaqueRef
        || resumed.providerId !== provider || resumed.owner.account?.id !== account) {
        throw acpError("ACP_SESSION_UNAVAILABLE", "The engine did not restore the original task and tools.");
      }
      if (model) await this.configure(resumed, "model", model);
      if (effort) await this.configure(resumed, "thought_level", effort);
      resumed.owner.account?.idle();
      this.publish(resumed);
      return resumed;
    } catch (error) {
      await this.stop(session.id, resumed, true);
      throw error;
    }
  }

  private async sendSteer(session: AcpLiveSession, input: PromptInput, context: AdapterContext): Promise<void> {
    if (!session.steeringOffered) {
      throw acpError("ACP_STEERING_UNSUPPORTED", "The task engine does not support same-turn steering.");
    }
    const turn = session.turn;
    const assertSteerable = (): void => {
      context.signal.throwIfAborted();
      if (this.exactSession(context) !== session || !session.owner.transport.running) {
        throw acpError("ACP_SESSION_UNAVAILABLE", "The exact task engine session is unavailable.");
      }
      if (!session.steeringOffered) {
        throw acpError("ACP_STEERING_UNSUPPORTED", "The task engine does not support same-turn steering.");
      }
      if (
        turn === undefined
        || session.turn !== turn
        || !turn.dispatched
        || turn.cancelled
        || turn.responseReceived
        || session.waitingForInteractionAnswer > 0
      ) {
        throw acpError("NATIVE_STEER_NOT_ACTIVE", "No active turn to steer.");
      }
    };
    assertSteerable();
    const skills = this.options.hosted?.hostToolsOnly ? [] : await this.discoverSkills(session, context);
    const { prompt, assertResources } = await this.promptContent(session, input, context, skills);
    if (prompt.length === 0) throw acpError("ACP_INPUT_UNAVAILABLE", "Cannot send an empty message.");
    assertSteerable();
    let rawResult: unknown;
    try {
      rawResult = await session.owner.transport.request(ACP_STEERING_METHOD, {
        sessionId: session.binding.nativeSessionId!,
        prompt,
        _meta: { steering: { idleBehavior: "promptRequired" } }
      }, {
        signal: context.signal,
        mutation: true,
        beforeDispatch: () => {
          assertSteerable();
          this.assertReportedModel(session);
          assertResources();
        }
      });
    } catch (error) {
      if (error instanceof JokoError) throw error;
      if (error instanceof RpcRemoteFault) {
        if (error.rpcCode === JSONRPC_METHOD_NOT_FOUND) {
          session.steeringOffered = false;
          this.publish(session);
          throw acpError("ACP_STEERING_UNSUPPORTED", "The task engine advertised steering but does not support _session/steering.");
        }
        throw acpError("NATIVE_STEER_NOT_ACTIVE", "The task engine rejected the steered message.");
      }
      if (error instanceof TransportFault && !error.stateMayHaveChanged) {
        throw acpError("NATIVE_STEER_NOT_ACTIVE", "The steering message was not dispatched.");
      }
      throw acpError("ACP_STEERING_OUTCOME_UNKNOWN", "The task engine did not confirm steering delivery.", true);
    }
    const result = record(rawResult);
    const outcome = result?.["outcome"];
    switch (outcome) {
      case "injected":
        if (session.turn === turn && (turn!.blocks.length > 0 || turn!.receipts?.pending)) {
          await this.flushTurnSegment(session, turn!);
        }
        context.onNativeTurnDispatch?.();
        return;
      case "queued":
      case "startedNewTurn":
        context.onNativeTurnDispatch?.();
        return;
      case "promptRequired":
        throw acpError("NATIVE_STEER_NOT_ACTIVE", "No active turn to steer.");
      default:
        throw acpError("ACP_STEERING_OUTCOME_UNKNOWN", "The task engine did not confirm steering delivery.", true);
    }
  }

  private async sendPrompt(session: AcpLiveSession, input: PromptInput, context: AdapterContext): Promise<void> {
    const assertSending = () => {
      context.signal.throwIfAborted();
      if (this.exactSession(context) !== session) throw acpError("ACP_SESSION_UNAVAILABLE", "The exact task engine session is unavailable.");
    };
    const skills = this.options.hosted?.hostToolsOnly ? [] : await this.discoverSkills(session, context);
    const { prompt, assertResources } = await this.promptContent(session, input, context, skills);
    assertSending();
    const refresh = session.pendingBriefingRefresh;
    if ((session.needsSkillBriefing || refresh) && !this.options.hosted?.hostToolsOnly) {
      const skillBriefing = formatAcpSkillBriefing(skills);
      if (skillBriefing !== undefined) prompt.unshift({ type: "text", text: skillBriefing });
    }
    if (session.needsWorkspaceNote && this.options.hosted && !this.options.hosted.hostToolsOnly) {
      prompt.unshift({ type: "text", text: hostedExecutionEnvironmentNote(this.options.hosted.execution) +
        "\nUse the joko_source_exec MCP server for all project file and shell operations." });
    }
    const canReadLocalMemory = () => !this.options.hosted && !context.privateMemoryDisabled && !!this.options.contextSnapshots
      && this.options.allowContextSnapshot?.(context) !== false;
    const refreshLocalMemory = !!refresh && canReadLocalMemory();
    const systemPrompt = refresh
      ? await this.resolveBriefing(context, refreshLocalMemory)
      : session.pendingFallbackSystemPrompt;
    if (systemPrompt && !this.options.hosted?.hostToolsOnly) {
      prompt.unshift({ type: "text", text: systemPrompt });
    }
    await this.flushBackgroundReply(session, "end");
    assertSending();
    const turn: AcpTurn = {
      context, controller: new AbortController(), blockId: randomUUID(),
      ...(session.backgroundReceipts && { receipts: new AntigravityTaskReceipts() }),
      blocks: [], totalCharacters: 0, dispatched: false, cancelled: false
    };
    const model = config(session, "model")?.value;
    const reserve = () => context.modelSelection && context.resolveModelReservePercent?.(context.modelSelection);
    const assertPromptDispatch = () => {
      assertSending(); this.assertReportedModel(session);
      assertResources();
      if (refreshLocalMemory && systemPrompt && !canReadLocalMemory()) {
        throw acpError("ACP_SESSION_UNAVAILABLE", "The task context is no longer available.");
      }
      const permission = config(session, "mode");
      if (session.modeUnconfirmed || session.permissionMode === "ask" && session.hasNativeMode
        && (permission === undefined || manualMode(permission, session.defaultIsManual) !== permission.value)) {
        throw acpError("ACP_SETTING_UNAVAILABLE", "The task engine did not confirm the requested permission mode.");
      }
      session.owner.account?.assertDispatchable(model, reserve());
    };
    await session.owner.account?.startPrompt(model, context.signal, reserve());
    try { assertSending(); }
    catch (error) { session.owner.account?.idle(); throw error; }
    session.turn = turn;
    clearTimeout(session.openToolTimer);
    let dispatchedModel: DispatchedModel | undefined;
    let finishModel: (() => UsageSnapshot | undefined) | undefined;
    const beginModel = () => {
      if (!session.owner.modelRelay || context.hostedExecution || context.runtimePolicy || context.target.remoteWorkspace
        || !context.target.trusted || !context.inputQueueItemId || !context.inputAttemptId) return;
      finishModel = session.owner.modelRelay.begin(AbortSignal.any([turn.controller.signal, context.signal]), () => {
        if (session.turn !== turn || session.closing || !turn.dispatched || turn.cancelled || turn.responseReceived
          || !session.owner.transport.running) throw new Error("The original task engine prompt ended.");
        assertSending();
        session.owner.assertCurrent();
        session.owner.account?.assertDispatchable(model, reserve());
      });
    };
    const takeModelUsage = () => {
      const observed = finishModel?.();
      finishModel = undefined;
      if (!observed) return undefined;
      return {
        ...observed,
        ...(session.usage?.contextTokens === undefined ? {} : { contextTokens: session.usage.contextTokens }),
        ...(session.usage?.contextWindow === undefined ? {} : { contextWindow: session.usage.contextWindow })
      };
    };
    await new Promise<void>((resolve, reject) => {
      const request = Promise.resolve().then(() => session.owner.transport.request("session/prompt", {
        sessionId: session.binding.nativeSessionId!, prompt
      }, {
        signal: context.signal, mutation: true, timeoutMs: null,
        beforeDispatch: assertPromptDispatch,
        onDispatch: () => {
          // Transport may recheck admission more than once. Open one model
          // lease at the final write boundary, before marking native dispatch.
          beginModel();
          dispatchedModel = dispatchedSelection(config(session, "model"));
          context.onNativeTurnDispatch?.();
          session.legacyDispatched?.();
          session.legacyDispatched = undefined;
          session.needsWorkspaceNote = false;
          session.needsSkillBriefing = false;
          session.hasHistory = true;
          // A later background compaction can arrive while this prompt is being prepared.
          if (session.pendingBriefingRefresh === refresh) session.pendingBriefingRefresh = undefined;
          session.pendingFallbackSystemPrompt = undefined;
          turn.dispatched = true;
          resolve();
        },
        onResponseObserved: () => { turn.responseReceived = true; }
      }));
      const settle = async (result: unknown, continued: boolean): Promise<void> => {
        turn.responseReceived = true;
        await session.drainNotifications();
        const response = record(result);
        const reason = response?.["stopReason"];
        const verification = !this.options.hosted && reason === "end_turn" && verificationWarning(turn)
          ? session.owner.startVerification : undefined;
        const accountingId = turn.context.inputAttemptId ?? turn.blockId;
        const usage = takeModelUsage() ?? promptUsage(response?.["usage"], verification && !continued ? accountingId + ":before-verification" : accountingId,
          session.usage, dispatchedModel);
        if (reason === "cancelled" || turn.cancelled) return this.finishTurn(session, turn, "aborted", undefined, "cancelled", usage);
        if (response === undefined) return this.finishTurn(session, turn, "failed", "The task engine stopped before completing the prompt.");
        if (reason === "refusal") {
          return this.finishTurn(
            session,
            turn,
            "failed",
            "The model provider blocked this response under its safety policy.",
            "refusal",
            usage,
            "CONTENT_POLICY"
          );
        }
        if (verification) {
          const assertOriginal = () => {
            if (session.turn !== turn || turn.cancelled || session.closing) throw new Error("The original prompt was retired.");
            session.owner.assertCurrent();
            assertPromptDispatch();
          };
          const signal = AbortSignal.any([turn.controller.signal, context.signal]);
          const status = continued ? "unavailable" : await recoverAntigravityVerification(verification, async probeSignal => {
            assertOriginal();
            const report = await session.owner.transport.request("_cindy/checkAccountVerification", {
              sessionId: session.binding.nativeSessionId!
            }, { signal: probeSignal, timeoutMs: 15_000, beforeDispatch: assertOriginal });
            assertOriginal();
            return record(report);
          }, signal).catch(() => "unavailable");
          if (session.turn !== turn) return;
          if (turn.cancelled || signal.aborted || status === "cancelled") {
            return this.finishTurn(session, turn, "aborted", undefined, "cancelled", usage);
          }
          if (status !== "ready") return this.finishTurn(session, turn, "failed",
            "The original Google account still requires verification.", undefined, usage, "ACP_ACCOUNT_LOGIN_REQUIRED");
          assertOriginal();
          if (usage) await context.emit({ type: "usage", usage });
          if (!await this.flushTurnSegment(session, turn)) {
            return this.finishTurn(session, turn, turn.cancelled ? "aborted" : "failed", "The verification owner changed.");
          }
          turn.lastVerificationWarning = false;
          const continuation = await session.owner.transport.request("session/prompt", {
            sessionId: session.binding.nativeSessionId!,
            prompt: [{ type: "text", text: "Account verification succeeded. Continue the interrupted task from the existing conversation. Inspect prior tool results before acting. Never repeat completed actions." }]
          }, { mutation: true, signal, timeoutMs: null, beforeDispatch: assertOriginal,
            onDispatch: () => { beginModel(); turn.responseReceived = false; }, onResponseObserved: () => { turn.responseReceived = true; } });
          return settle(continuation, true);
        }
        const stopReason = typeof reason === "string" && COMPLETED_STOP_REASONS.has(reason) ? reason : "end_turn";
        await this.finishTurn(session, turn, "completed", undefined, stopReason, usage);
      };
      void request.then(result => settle(result, false)).catch(async failure => {
        turn.responseReceived = true;
        const usage = takeModelUsage();
        if (!turn.dispatched) {
          if (this.clearTurn(session, turn)) this.armOpenToolTimer(session);
          reject(acpError("ACP_PROMPT_REJECTED", "The task engine could not accept the prompt."));
          return;
        }
        if (failure instanceof RpcRemoteFault && failure.requestMethod === "session/prompt") {
          await session.drainNotifications();
          if (failure.acpAccountFailure && !turn.cancelled && !session.closing && session.turn === turn) {
            session.owner.account?.cool(failure.acpAccountFailure, failure.acpLimitedModel ?? model);
            return this.finishTurn(session, turn, "failed",
              acpAccountError(failure.acpAccountFailure, model, failure.acpLimitedModel, true), undefined, usage);
          }
          if (failure.acpPromptRefused && !turn.cancelled) {
            return this.finishTurn(session, turn, "failed", "The model provider blocked this response under its safety policy.",
              "refusal", usage, "CONTENT_POLICY");
          }
          if (failure.acpMediaFailure && !turn.cancelled) {
            const unreadable = failure.acpMediaFailure === "unreadable";
            return this.finishTurn(session, turn, "failed", unreadable
              ? "The task engine could not read an empty or damaged attachment."
              : "This task exceeded the engine’s inline media limit.",
              undefined, usage, unreadable ? "ACP_UNREADABLE_MEDIA" : "ACP_INLINE_MEDIA_LIMIT", true);
          }
          if (failure.acpInputOverflow && !turn.cancelled && !session.closing && session.turn === turn) {
            // A rejected input is an authoritative window reading, not a billed
            // request or evidence that the engine compacted its own history.
            const { contextTokens, contextWindow } = failure.acpInputOverflow;
            session.usage = contextReading(session.binding, contextTokens, contextWindow);
            return this.finishTurn(session, turn, "failed", "The input exceeded the task engine’s context window.",
              undefined, usage ? { ...usage, contextTokens, contextWindow } : session.usage, "CONTEXT_OVERFLOW");
          }
          if (failure.acpTransientFault !== undefined && !turn.cancelled
            && (isAntigravityProviderId(this.options.id) || isAntigravityProviderId(this.options.name))) {
            const [errorCode, errorMessage] = {
              entity_not_found: ["ACP_TRANSIENT_ENTITY_NOT_FOUND", "NOT_FOUND (code 404): Requested entity was not found."],
              invalid_argument: ["ACP_TRANSIENT_INVALID_ARGUMENT", "INVALID_ARGUMENT (code 400): Request contains an invalid argument."],
              model_catalog: ["ACP_TRANSIENT_MODEL_CATALOG", "The engine needs to reload its model catalog."],
              executor_step: ["ACP_TRANSIENT_EXECUTOR_STEP", "The engine lost the expected tool step."]
            }[failure.acpTransientFault];
            try {
              await this.finishTurn(session, turn, "failed", errorMessage, undefined, usage, errorCode, true);
            } finally {
              // Actively tear down the faulted ACP runtime so bounded continuation starts fresh.
              await this.stop(context.sessionId, session, true);
            }
            return;
          }
          return this.finishTurn(session, turn, turn.cancelled ? "aborted" : "failed", "The task engine rejected the prompt.", undefined, usage);
        }
        try { await this.finishTurn(session, turn, turn.cancelled ? "aborted" : "failed", "The task engine lost the prompt connection.", undefined, usage); }
        finally { await this.stop(context.sessionId, session, true); }
      }).catch(() => undefined);
    });
  }

  async abort(context: AdapterContext): Promise<void> {
    const session = this.exactSession(context);
    const turn = session.turn;
    if (turn === undefined || turn.cancelled) return;
    context.assertRunControlCurrent?.();
    turn.cancelled = true;
    turn.controller.abort();
    context.onNativeInterruptDispatch?.();
    await session.owner.transport.notify("session/cancel", { sessionId: session.binding.nativeSessionId! });
    if (session.turn !== turn || context.gracefulStop) return;
    turn.cancelTimer = setTimeout(() => { void this.stop(context.sessionId, session, true).catch(() => undefined); }, STOP_GRACE_MS);
    turn.cancelTimer.unref?.();
  }

  /** Called immediately when the approved installation is retired. */
  async revoke(): Promise<void> {
    this.capabilityState = { resume: false, images: false, steering: false, model: false, effort: false, modes: ["ask", "bypassPermissions"] };
    this.models = [];
    const opening = [...this.opening.values()];
    for (const flight of opening) flight.controller.abort();
    const results = await Promise.allSettled([...this.sessions].map(([sessionId, session]) => this.stop(sessionId, session, true)));
    await Promise.allSettled(opening.map(flight => flight.result));
    const liveOwners = new Set([...this.sessions.values()].map(session => session.owner));
    const pending = await Promise.allSettled([...this.pendingCleanup].filter(owner => !liveOwners.has(owner)).map(owner => this.release(owner, true)));
    if ([...results, ...pending].some(result => result.status === "rejected")) {
      throw acpError("ACP_ENGINE_STOP_UNCONFIRMED", "A task engine process has not confirmed exit.");
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    return this.disposal ??= (async () => {
      await this.revoke();
      await this.options.hosted?.release();
    })().catch(error => { this.disposal = undefined; throw error; });
  }

  private async open(context: AdapterContext, nativeId: string | undefined, permissionMode: PermissionMode, assertCreation?: () => void, modelId?: string, providerId?: string, handoff?: EngineAccountHandoff): Promise<AcpLiveSession> {
    const hosted = this.options.hosted;
    if (context.runtimePolicy !== undefined || context.persistentReadOnly !== undefined || (hosted
      ? context.hostedExecution !== hosted.execution || context.target.workspaceRoot !== hosted.execution.workspace.root ||
        !this.hostedExecutionCapabilities || hosted.execution.trust === "guest" && !this.hostedExecutionCapabilities.isolatedGuests
      : !context.target.trusted || context.hostedExecution !== undefined)) {
      throw acpError("ACP_ENGINE_UNAVAILABLE", "The plugin task engine does not have access to this runtime mode.");
    }
    if (hosted) assertHostedExecution(hosted.execution);
    const id = context.sessionId;
    if (this.opening.has(id) || this.sessions.has(id)) throw acpError("ACP_TASK_BUSY", "The task engine already owns this task.");
    const controller = new AbortController();
    const launchContext = { ...context, signal: AbortSignal.any([context.signal, controller.signal]) };
    const result = (async () => {
      const excluded = new Set<string>();
      let refusal: RefusedAccountStart | undefined;
      for (;;) {
        try { return await this.launch(launchContext, nativeId, permissionMode, assertCreation, { resuming: nativeId !== undefined, modelId, providerId, excluded, handoff }); }
        catch (error) {
          if (error instanceof EngineAccountUnavailable) throw refusal?.failure ?? acpError("ACP_ACCOUNT_UNAVAILABLE", error.message);
          if (!(error instanceof RefusedAccountStart) || excluded.has(error.accountId)) throw error;
          launchContext.signal.throwIfAborted(); assertCreation?.();
          excluded.add(error.accountId); refusal = error;
        }
      }
    })();
    this.opening.set(id, { result, controller });
    try { return await result; } finally { this.opening.delete(id); }
  }

  private async launch(context: AdapterContext, nativeId: string | undefined, permissionMode: PermissionMode, assertCreation: (() => void) | undefined,
    selection: AcpAccountSelection): Promise<AcpLiveSession> {
    await this.validateTarget(context.target);
    const id = context.sessionId;
    let owner: ExtensionAcpProcess | undefined;
    let live: AcpLiveSession | undefined;
    let localMcp: AcpSessionMcp | undefined;
    let nativeRequestSent = false;
    try {
      owner = await this.options.open(context, selection);
      owner.assertCurrent();
      let engineExited = false;
      const transport = owner.transport;
      let delivered = Promise.resolve();
      const openingOffers = new Map<string, boolean>();
      const projectionReceipts = new WeakMap<Notification, { resolve: () => void; promptOwner?: AcpTurn; compact?: AcpManualCompaction }>();
      await transport.start({
        onNotificationObserved: notification => {
          // Engines can announce commands before session/new or session/load
          // returns. Keep only the offer, never replay prompt history as output.
          const params = notification.method === "session/update" ? record(notification.params) : undefined;
          const update = record(params?.["update"]);
          if (update?.["sessionUpdate"] === "available_commands_update") {
            const key = safeIdentifier(params?.["sessionId"]);
            const offered = compactOffered(update["availableCommands"]);
            if (key && offered !== undefined) {
              if (!live) {
                if (openingOffers.size < 64 || openingOffers.has(key)) openingOffers.set(key, offered);
              } else if (key === live.binding.nativeSessionId && !live.closing && live.compactOffer.update(offered)
                && this.sessions.get(id) === live) {
                try { this.publishSessionCatalog(live); }
                catch { void this.stop(id, live, true).catch(() => undefined); }
              }
            }
          }
          // A queued idle or late snapshot must not attach to the next prompt.
          const turn = live?.turn;
          const promptOwner = turn?.dispatched && !turn.responseReceived ? turn : undefined;
          const operation = live?.compaction;
          const compact = operation?.dispatched && !operation.responded ? operation : undefined;
          const projected = new Promise<void>(resolve => projectionReceipts.set(notification, { resolve, promptOwner, compact }));
          delivered = delivered.then(() => projected);
        },
        onNotification: async notification => {
          const receipt = projectionReceipts.get(notification);
          try { if (live !== undefined) await this.onUpdate(live, notification, receipt?.promptOwner, receipt?.compact); }
          finally { receipt?.resolve(); }
        },
        onRequest: request => this.onRequest(live, transport, request),
        onExit: () => {
          engineExited = true;
          const current = live;
          if (current !== undefined) void this.stop(id, current, true).catch(() => undefined);
        }
      });
      const hostToolsOnly = this.options.hosted?.hostToolsOnly;
      const snapshotEnabled = !hostToolsOnly && !context.privateMemoryDisabled
        && (this.options.contextSnapshots || this.options.resolveContextSnapshot)
        && this.options.allowContextSnapshot?.(context) !== false;
      const initialize = record(await transport.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: this.options.hosted?.hostToolsOnly === undefined ? { elicitation: { form: {} }, subagents: {} } : {},
        clientInfo: { name: "joko", title: "Joko", version: "1" },
        ...(snapshotEnabled ? { _meta: { joko: { contextSnapshot: { version: 1 } } } } : {})
      }, { signal: context.signal, beforeDispatch: owner.assertCurrent }));
      if (initialize?.["protocolVersion"] !== ACP_PROTOCOL_VERSION) throw acpError("ACP_PROTOCOL_UNAVAILABLE", "The task engine did not negotiate ACP version 1.");
      const capabilities = record(initialize["agentCapabilities"]);
      const steeringOffered = record(record(initialize["_meta"])?.["steering"])?.["supported"] === true;
      const defaultIsManual = record(initialize["agentInfo"])?.["name"] === "@agentclientprotocol/claude-agent-acp";
      if (this.options.hosted && record(capabilities?.["mcpCapabilities"])?.["http"] !== true) {
        throw acpError("ACP_HOSTED_MCP_UNAVAILABLE", "The task engine did not negotiate the task computer's HTTP MCP tools.");
      }
      const sessionCapabilities = record(capabilities?.["sessionCapabilities"]);
      // Only an explicit object `sessionCapabilities.systemPrompt` negotiates append system prompts.
      const supportsSystemPrompt = record(sessionCapabilities?.["systemPrompt"]) !== undefined;
      const canResume = record(sessionCapabilities?.["resume"]) !== undefined || sessionCapabilities?.["resume"] === true
        ? "session/resume" : capabilities?.["loadSession"] === true ? "session/load" : undefined;
      if (nativeId !== undefined && canResume === undefined) throw acpError("ACP_RESUME_UNAVAILABLE", "The task engine did not negotiate session resume.");
      if (!this.options.hosted && !context.target.remoteWorkspace && this.options.openLocalMcp
        && record(capabilities?.["mcpCapabilities"])?.["http"] === true) {
        const meta = record(initialize["_meta"]);
        const reload = record(meta?.["mcpHotReload"])?.["supported"] === true
          || record(record(meta?.["joko"])?.["mcpHotReload"])?.["supported"] === true;
        localMcp = new AcpSessionMcp(this.options.openLocalMcp, context, () => {
          owner!.assertCurrent();
          if (engineExited || !transport.running || live?.closing) throw new Error("The engine no longer owns these tools.");
        }, () => this.beginMcpCall(live), reload);
      }
      const acceptedMcpServers = [...(localMcp ? await localMcp.initial(context.signal) : this.options.hosted?.servers ?? [])];
      const sessionMeta: Record<string, RpcValue> = {};
      if (hostToolsOnly !== undefined) {
        sessionMeta["joko"] = { hostToolsOnly: true, storageDirectory: hostToolsOnly.storageDirectory };
      }

      const serverNames = acceptedMcpServers.map(server => server.name);
      const source = snapshotEnabled ? this.options.contextSnapshots?.open(context, this.options.generation, owner.account, nativeId, serverNames) : undefined;
      const assertLaunch = () => {
        owner!.assertCurrent(); context.signal.throwIfAborted(); assertCreation?.();
        if (snapshotEnabled && this.options.allowContextSnapshot?.(context) === false) {
          throw acpError("ACP_SESSION_UNAVAILABLE", "The task context is no longer available.");
        }
      };
      // The service supplies local launch instructions. Hosted engines can
      // only receive the source workspace's already authorized projection.
      const resolvedPrompt = hostToolsOnly ? undefined : await this.resolveBriefing(context, !!source);
      assertLaunch();
      let briefing: Promise<string | undefined> | undefined;
      const skillBriefing = () => briefing ??= this.discoverSkillsForRoot(context.target.workspaceRoot, context).then(formatAcpSkillBriefing);
      const workspaceNote = () => this.options.hosted && !hostToolsOnly
        ? hostedExecutionEnvironmentNote(this.options.hosted.execution) + "\nUse the joko_source_exec MCP server for all project file and shell operations."
        : undefined;
      let negotiatedSnapshot: AcpContextSnapshot | undefined;
      if (snapshotEnabled) {
        const offer = record(record(record(initialize["_meta"])?.["joko"])?.["contextSnapshot"]);
        const limit = offer?.["maxUtf8Bytes"];
        if (offer?.["version"] === 1 && typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) {
          const candidate = this.options.resolveContextSnapshot
            ? await this.options.resolveContextSnapshot(context, serverNames, context.signal)
            : source?.read([workspaceNote(), await skillBriefing(),
              serverNames.length ? "Available MCP servers: " + JSON.stringify(serverNames) : undefined, resolvedPrompt]
              .filter(Boolean).join("\n\n"));
          assertLaunch();
          if (candidate && safeIdentifier(candidate.snapshotId) !== undefined
            && Buffer.byteLength(candidate.text, "utf8") <= Math.min(limit, ACP_CONTEXT_SNAPSHOT_MAX_BYTES)) {
            negotiatedSnapshot = candidate;
            sessionMeta["joko"] = { contextSnapshot: { version: 1, snapshotId: candidate.snapshotId, text: candidate.text } };
          }
        }
      }

      const legacyDispatched = !negotiatedSnapshot ? source?.legacyDispatched : undefined;
      const needsBriefing = !hostToolsOnly && !negotiatedSnapshot && (nativeId === undefined || legacyDispatched !== undefined);
      let systemPromptParam: { mode: "append"; content: [{ type: "text"; text: string }] } | undefined;
      if (!hostToolsOnly && !negotiatedSnapshot && supportsSystemPrompt) {
        const parts = [resolvedPrompt, ...(needsBriefing ? [workspaceNote(), await skillBriefing()] : [])].filter(Boolean);
        assertLaunch();
        if (parts.length > 0) systemPromptParam = { mode: "append", content: [{ type: "text", text: parts.join("\n\n") }] };
      }

      const result = record(await transport.request(nativeId === undefined ? "session/new" : canResume!, {
        cwd: canonicalAcpCwd(context.target.workspaceRoot),
        mcpServers: acceptedMcpServers,
        ...(nativeId === undefined ? {} : { sessionId: nativeId }),
        ...(systemPromptParam === undefined ? {} : { systemPrompt: systemPromptParam }),
        ...(Object.keys(sessionMeta).length === 0 ? {} : { _meta: sessionMeta })
      }, { signal: context.signal, beforeDispatch: assertLaunch,
        onDispatch: () => { nativeRequestSent = true; }, mutation: true }));
      const bindingId = nativeId ?? safeIdentifier(result?.["sessionId"]);
      if (bindingId === undefined || engineExited || result === undefined ||
        nativeId !== undefined && result["sessionId"] !== undefined && result["sessionId"] !== nativeId) {
        throw acpError("ACP_SESSION_UNAVAILABLE", "The task engine did not confirm the requested session.");
      }
      if (negotiatedSnapshot !== undefined) {
        const confirmedSnapshot = record(record(record(result["_meta"])?.["joko"])?.["contextSnapshot"]);
        if (confirmedSnapshot?.["snapshotId"] !== negotiatedSnapshot.snapshotId) {
          throw acpError("ACP_CONTEXT_SNAPSHOT_UNCONFIRMED", "The task engine did not confirm the requested context snapshot.");
        }
      }
      owner.assertCurrent(); context.signal.throwIfAborted();
      const configurations = configOptions(result["configOptions"]);
      const providerId = owner.account?.providerId ?? this.providerId;
      live = {
        id, owner, providerId, drainNotifications: () => delivered,
        compactOffer: new AcpCompactOffer(openingOffers.get(bindingId)), hasHistory: nativeId !== undefined,
        ...(isAntigravityProviderId(providerId) && { backgroundReceipts: new AntigravityTaskReceipts() }),
        ...(needsBriefing && !supportsSystemPrompt ? { needsSkillBriefing: true,
          ...(this.options.hosted ? { needsWorkspaceNote: true } : {}),
          ...(resolvedPrompt ? { pendingFallbackSystemPrompt: resolvedPrompt } : {}) } : {}),
        ...(legacyDispatched ? { legacyDispatched } : {}),
        canResume, canUseImages: record(capabilities?.["promptCapabilities"])?.["image"] === true,
        skillsRoot: context.target.workspaceRoot, targetId: context.target.id,
        ...(!hostToolsOnly ? { children: new AcpChildRuns({
          root: bindingId, sessionId: id, cwd: canonicalAcpCwd(context.target.workspaceRoot),
          canonical: canonicalAcpCwd, identifier: safeIdentifier, content: displayAcpToolContent, value: displayAcpValue, plan: acpPlanInput,
          emit: async (event, { signal, attempt }) => {
            if (!live || this.sessions.get(id) !== live) return;
            live.owner.assertCurrent();
            const active = live.turn;
            if (active && !active.cancelled && !active.context.signal.aborted && active.controller.signal === signal) {
              await active.context.emit(event);
            } else await this.options.emitBackground(id, live.binding, event, attempt);
          }
        }) } : {}),
        localMcp, steeringOffered, waitingForInteractionAnswer: 0,
        binding: { opaqueRef: this.opaqueRef(bindingId), nativeSessionId: bindingId, generation: context.generation },
        config: configurations, reportedSelection: selectionSignature(configurations),
        nativeDefaults: new Map(), canObserveDefault: nativeId === undefined,
        peakContextTokens: 0, watermarkWindow: 0, autoCompactBaseline: 0, latestCompactedContext: null,
        defaultIsManual, permissionMode: "ask", hasNativeMode: configurations.some(option => option.category === "mode"),
        planPrefix: `plan:${randomUUID()}:`, tools: new Map(), closedTools: new Set()
      };
      this.observeDefault(live);
      await this.applyPermissionMode(live, permissionMode);
      if (engineExited || !transport.running) throw acpError("ACP_SESSION_UNAVAILABLE", "The task engine exited before confirming its session.");
      assertLaunch();
      negotiatedSnapshot?.onApplied?.(bindingId);
      this.sessions.set(id, live);
      this.confirmedIdleExits.delete(JSON.stringify([id, live.binding.opaqueRef, live.binding.generation]));
      const version = safeIdentifier(record(initialize["agentInfo"])?.["version"]);
      if (version !== undefined) this.version = version;
      this.publish(live);
      return live;
    } catch (error) {
      await localMcp?.close().catch(() => undefined);
      const refusal = error instanceof RpcRemoteFault ? error.acpAccountFailure : undefined;
      const account = owner?.account;
      const refusedStart = refusal !== undefined && error instanceof RpcRemoteFault && error.requestMethod === "session/new";
      const beforeSession = !nativeRequestSent && !(error instanceof TransportFault && error.stateMayHaveChanged);
      const reported = error instanceof RpcRemoteFault ? error.acpLimitedModel : undefined;
      if (refusal) account?.cool(refusal, reported ?? selection.modelId);
      let cleared = false;
      if (account && nativeId === undefined && (beforeSession || refusedStart)) {
        try { cleared = account.clearRefusedStart(); } catch { /* Preserve the original launch failure. */ }
      }
      const nativeRejection = error instanceof RpcRemoteFault && ["session/new", "session/load", "session/resume"].includes(error.requestMethod ?? "");
      const knownSessionFailure = error instanceof JokoError && error.publicError.code === "ACP_CONTEXT_SNAPSHOT_UNCONFIRMED";
      const outcomeUnknown = !knownSessionFailure && ((nativeRequestSent && !nativeRejection) || (error instanceof TransportFault && error.stateMayHaveChanged));
      let cleanupFailure: ErrorOptions | undefined;
      if (owner !== undefined) {
        try { await this.release(owner, true); }
        catch (cause) {
          if (!outcomeUnknown) throw cause;
          cleanupFailure = { cause };
        }
      }
      if (refusal && nativeRejection) {
        const failure = acpAccountError(refusal, selection.modelId, reported, false);
        if (refusedStart && account && cleared) throw new RefusedAccountStart(account.id, failure);
        throw failure;
      }
      if (error instanceof EngineAccountUnavailable) throw error;
      if (outcomeUnknown) {
        throw acpError("ACP_SESSION_OUTCOME_UNKNOWN", "The engine did not confirm the requested session.", true, cleanupFailure);
      }
      if (error instanceof JokoError) throw error;
      throw acpError("ACP_SESSION_UNAVAILABLE", "The task engine could not open the requested session.");
    }
  }

  private async stop(id: string, session: AcpLiveSession, force: boolean): Promise<void> {
    if (session.closing !== undefined) return session.closing;
    session.compactOffer.update(false);
    const plan = Promise.resolve().then(async () => {
      const turn = session.turn;
      try {
        if (turn !== undefined && !turn.dispatched) this.clearTurn(session, turn);
        // Output authority may already be retired. Native cleanup still owns the process.
        await session.children?.close().catch(() => undefined);
        await this.flushBackgroundReply(session, "end").catch(() => undefined);
        if (turn?.dispatched) {
          await this.finishTurn(session, turn, turn.cancelled ? "aborted" : "failed", "The task engine exited.").catch(() => undefined);
        }
        await Promise.allSettled([...session.tools].map(([key, tool]) => this.settleTool(session, key, tool, "interrupted")));
      } finally {
        clearTimeout(session.openToolTimer);
        try { await session.localMcp?.close(); }
        finally { await this.release(session.owner, force); }
        if (this.sessions.get(id) === session) {
          this.sessions.delete(id);
          if (!turn?.dispatched && session.canResume !== undefined) this.confirmedIdleExits.add(JSON.stringify([id, session.binding.opaqueRef, session.binding.generation]));
        }
      }
    });
    session.closing = plan;
    try { await plan; } finally { if (session.closing === plan) session.closing = undefined; }
  }

  private async release(owner: ExtensionAcpProcess, force: boolean): Promise<void> {
    const retrying = this.pendingCleanup.has(owner);
    this.pendingCleanup.add(owner);
    if ((force || retrying) && owner.transport.forceClose !== undefined) await owner.transport.forceClose();
    else await owner.transport.close();
    await owner.release();
    this.pendingCleanup.delete(owner);
  }

  private exactSession(context: AdapterContext): AcpLiveSession {
    const session = this.sessions.get(context.sessionId);
    if (session === undefined || session.closing !== undefined || session.binding.generation !== context.generation) {
      throw acpError("ACP_SESSION_UNAVAILABLE", "The exact task engine session is unavailable.");
    }
    session.owner.assertCurrent();
    return session;
  }

  private nativeId(binding: NativeSessionBinding, context: AdapterContext, reactivating = false): string {
    const id = safeIdentifier(binding.nativeSessionId);
    const current = context.binding;
    const matchesCurrent = current !== undefined && current.generation === context.generation
      && current.nativeSessionId === id && current.opaqueRef === binding.opaqueRef;
    const next = reactivating && matchesCurrent && context.generation === binding.generation + 1;
    if (id === undefined || binding.opaqueRef !== this.opaqueRef(id) || (current !== undefined && !matchesCurrent)
      || (context.generation !== binding.generation && !next)) {
      throw acpError("ACP_SESSION_UNAVAILABLE", "The saved task engine binding is invalid.");
    }
    return id;
  }

  private opaqueRef(id: string): string {
    return `acp:${this.id}:${createHash("sha256").update(id).digest("hex")}`;
  }

  private state(session: AcpLiveSession): NativeSessionState {
    return {
      binding: session.binding, streaming: session.turn !== undefined, compacting: !!session.compaction, pendingMessages: 0,
      providerId: session.providerId, modelId: config(session, "model")?.value ?? DEFAULT_MODEL,
      ...(config(session, "thought_level")?.value === undefined ? {} : { effort: config(session, "thought_level")!.value.toLowerCase() }),
      fastMode: false, permissionMode: session.permissionMode,
      ...(session.usage === undefined ? {} : { usage: session.usage })
    };
  }

  private model(id: string, name: string, images: boolean, efforts: readonly string[] = [], providerId = this.providerId): ProviderModel {
    return { providerId, modelId: id, displayName: name, api: "acp", contextWindow: 0,
      maxOutputTokens: 0, supportsImages: images, thinkingLevels: efforts, cost: {} };
  }

  sessionModels(sessionId: string, binding: NativeSessionBinding): readonly ProviderModel[] | undefined {
    const session = this.sessions.get(sessionId);
    if (!session || session.closing !== undefined || session.binding.generation !== binding.generation
      || session.binding.opaqueRef !== binding.opaqueRef || session.binding.nativeSessionId !== binding.nativeSessionId) return undefined;
    session.owner.assertCurrent();
    const models = this.modelsForOptions(session.config, session.canUseImages, session.providerId, session.nativeDefaults);
    return models.length ? models : [this.model(DEFAULT_MODEL, this.options.name, session.canUseImages, [], session.providerId)];
  }

  private observeDefault(session: AcpLiveSession): void {
    const model = config(session, "model");
    const effort = config(session, "thought_level");
    if (!session.canObserveDefault || !model || !effort || session.nativeDefaults.has(model.value)
      || !model.choices.some(item => item.value === model.value) || !effort.choices.some(item => item.value === effort.value)
      || !EFFORTS.includes(effort.value.toLowerCase())) return;
    if (session.nativeDefaults.size < 100) session.nativeDefaults.set(model.value, effort.value.toLowerCase());
  }

  private replaceOptions(session: AcpLiveSession, next: readonly ConfigOption[]): void {
    const previousModel = config(session, "model")?.value;
    const previousEffort = config(session, "thought_level")?.value;
    session.config = next;
    const currentEffort = config(session, "thought_level")?.value;
    // A resumed selection or an in-band override is not evidence of a default.
    // A sparse model switch can also echo the previous model's effort unchanged.
    if (previousModel && previousModel === config(session, "model")?.value && session.nativeDefaults.has(previousModel)
      && previousEffort !== undefined && previousEffort !== currentEffort) session.canObserveDefault = false;
    if (previousEffort === undefined || previousEffort.toLowerCase() !== currentEffort?.toLowerCase()) this.observeDefault(session);
    this.syncSelectionCompactionBaseline(session);
  }

  private modelsForOptions(configurations: readonly ConfigOption[], images: boolean, providerId: string,
    defaults: ReadonlyMap<string, string>): readonly ProviderModel[] {
    const model = configurations.find(option => option.category === "model");
    const effort = configurations.find(option => option.category === "thought_level");
    const levels = [...new Set((effort?.choices ?? []).map(level => level.value.toLowerCase()).filter(level => EFFORTS.includes(level)))];
    return (model?.choices ?? []).map(choice => {
      const offered = choice.value === model?.value ? levels : [];
      const entry = this.model(choice.value, choice.name, images, offered, providerId);
      if (!offered.length) return entry;
      const observed = defaults.get(choice.value);
      return observed && offered.includes(observed) ? { ...entry, defaultEffort: observed } : { ...entry, defaultEffortUnknown: true };
    });
  }

  private publish(session: AcpLiveSession): void {
    const changed = this.projectCatalog(session.canResume !== undefined, session.canUseImages, session.steeringOffered,
      session.config, session.defaultIsManual, session.providerId, session.nativeDefaults);
    this.publishSessionCatalog(session);
    if (changed) this.options.catalogChanged({
      format: 1, version: this.version, resume: session.canResume !== undefined, images: session.canUseImages, steering: session.steeringOffered, defaultIsManual: session.defaultIsManual,
      providerId: session.providerId, defaultEffort: this.models.find(model => model.defaultEffort)?.defaultEffort,
      configOptions: session.config.map(option => ({
        type: "select", id: option.id, category: option.category, currentValue: option.value, options: option.choices
      }))
    });
  }

  restoreCatalog(value: unknown): void {
    const observed = record(value);
    if (observed?.["format"] !== 1) return;
    this.version = safeIdentifier(observed["version"]) ?? this.version;
    const options = configOptions(observed["configOptions"]);
    const selected = options.find(option => option.category === "model")?.value;
    const level = safeIdentifier(observed["defaultEffort"]);
    const provider = safeIdentifier(observed["providerId"]);
    this.projectCatalog(observed["resume"] === true, observed["images"] === true, observed["steering"] === true, options,
      observed["defaultIsManual"] === true, provider ?? this.providerId,
      new Map(provider && selected && level ? [[selected, level]] : []));
  }

  private projectCatalog(resume: boolean, images: boolean, steering: boolean, configurations: readonly ConfigOption[],
    defaultIsManual: boolean, providerId: string, defaults: ReadonlyMap<string, string>): boolean {
    const model = configurations.find(option => option.category === "model");
    const effort = configurations.find(option => option.category === "thought_level");
    const permission = configurations.find(option => option.category === "mode");
    const canRestoreManual = manualMode(permission, defaultIsManual) !== undefined;
    const supportedModes = (["ask", "acceptEdits", "auto", "bypassPermissions"] as const).filter(mode =>
      mode === "ask" || mode === "bypassPermissions" || canRestoreManual && permission?.choices.some(choice => modeKey(choice.value) === modeKey(mode)));
    const previous = JSON.stringify([this.models, this.capabilityState]);
    this.models = this.modelsForOptions(configurations, images, providerId, defaults);
    this.capabilityState = { resume, images, steering,
      model: (model?.choices.length ?? 0) > 0, effort: (effort?.choices.length ?? 0) > 0, modes: supportedModes };
    return previous !== JSON.stringify([this.models, this.capabilityState]);
  }

  private publishSessionCatalog(session: AcpLiveSession): void {
    const models = this.sessionModels(session.id, session.binding);
    if (models !== undefined) this.options.sessionCatalogChanged(session.id, session.binding, models,
      this.manualCompactionOffered(session.id, session.binding));
  }

  manualCompactionOffered(sessionId: string, binding: NativeSessionBinding): boolean {
    const session = this.sessions.get(sessionId);
    return !this.options.hosted && !!session && !session.closing && session.binding.generation === binding.generation
      && session.binding.opaqueRef === binding.opaqueRef && session.binding.nativeSessionId === binding.nativeSessionId && session.compactOffer.available;
  }

  private async configure(session: AcpLiveSession, category: string, value: string): Promise<void> {
    const option = config(session, category);
    if (option === undefined || !option.choices.some(choice => choice.value === value) || session.turn !== undefined || session.compaction) {
      throw acpError("ACP_SETTING_UNAVAILABLE", "The task engine did not negotiate this setting.");
    }
    if (option.value === value && (category !== "mode" || !session.modeUnconfirmed)) return;
    const assertCurrent = () => {
      session.owner.assertCurrent();
      if (category === "model") this.options.hosted?.assertModelAllowed(session.providerId, value);
    };
    const answer = record(await session.owner.transport.request("session/set_config_option", {
      sessionId: session.binding.nativeSessionId!, configId: option.id, value
    }, { mutation: true, beforeDispatch: assertCurrent,
      onDispatch: () => {
        if (category === "mode") session.modeUnconfirmed = true;
        if (category === "thought_level") session.canObserveDefault = false;
      } }));
    assertCurrent();
    const returned = answer?.["configOptions"];
    if (category === "mode" && !Array.isArray(returned)) {
      throw acpError("ACP_SETTING_UNAVAILABLE", "The task engine did not confirm this permission mode.");
    }
    if (Array.isArray(returned)) this.replaceOptions(session, configOptions(returned));
    else {
      session.config = session.config.map(item => item.id === option.id ? { ...item, value } : item);
      this.syncSelectionCompactionBaseline(session);
    }
    if (category === "mode") session.modeUnconfirmed = config(session, category) === undefined;
    if (config(session, category)?.value !== value) throw acpError("ACP_SETTING_UNAVAILABLE", "The task engine did not confirm this setting.");
  }

  private async configureEffort(session: AcpLiveSession, effort: string): Promise<void> {
    const choice = config(session, "thought_level")?.choices.find(level => level.value.toLowerCase() === effort);
    if (choice === undefined && effort === "off") return;
    if (choice === undefined || !EFFORTS.includes(effort)) throw acpError("ACP_SETTING_UNAVAILABLE", "The task engine did not negotiate this reasoning effort.");
    await this.configure(session, "thought_level", choice.value);
  }

  private async applyPermissionMode(session: AcpLiveSession, mode: PermissionMode): Promise<void> {
    const permission = config(session, "mode");
    const manual = manualMode(permission, session.defaultIsManual);
    if (mode === "ask" ? session.hasNativeMode : mode !== "bypassPermissions") {
      const requested = mode === "ask" ? manual : permission?.choices.find(choice => modeKey(choice.value) === modeKey(mode))?.value;
      if (manual === undefined || requested === undefined) throw acpError("ACP_SETTING_UNAVAILABLE", "The task engine did not negotiate this permission mode.");
      await this.configure(session, "mode", requested);
    }
    session.permissionMode = mode;
  }

  private async discoverSkills(session: AcpLiveSession, context: AdapterContext): Promise<readonly AcpBriefingSkill[]> {
    return this.discoverSkillsForRoot(session.skillsRoot, context);
  }

  private async discoverSkillsForRoot(skillsRoot: string, context: AdapterContext): Promise<readonly AcpBriefingSkill[]> {
    if (this.options.hosted !== undefined) {
      const managedDirs = [
        ...(this.options.managedSkillDirs ?? []),
        ...hostedManagedSkillDirs(this.options.hosted.execution.workspace.contextFiles, skillsRoot)
      ];
      return listAcpWorkspaceSkills(skillsRoot, {
        hosted: true,
        includeAncestors: false,
        ...(managedDirs.length === 0 ? {} : { managedSkillDirs: managedDirs })
      });
    }
    const [managedSkills, workspaceSkills] = await Promise.all([
      this.options.resolveManagedSkills
        ? this.options.resolveManagedSkills(context, context.signal).catch(() => [] as readonly AcpBriefingSkill[])
        : Promise.resolve([] as readonly AcpBriefingSkill[]),
      listAcpWorkspaceSkills(skillsRoot, {
        includeAncestors: true,
        ...(this.options.managedSkillDirs === undefined ? {} : { managedSkillDirs: this.options.managedSkillDirs }),
        globalSkillDirs: this.options.globalSkillDirs ?? defaultAcpGlobalSkillDirs()
      })
    ]);
    return mergeAcpBriefingSkills(managedSkills, workspaceSkills);
  }

  private async promptContent(
    session: AcpLiveSession,
    input: PromptInput,
    context: AdapterContext,
    skills: readonly AcpBriefingSkill[] = []
  ) {
    const expandedText = input.text && skills.length > 0
      ? (await expandAcpSkillInvocation(input.text, skills)) ?? input.text
      : input.text;
    const local = !this.options.hosted;
    const mentionContext = formatAcpMentionsContext(input.mentions);
    const combinedText = mentionContext === undefined
      ? expandedText
      : expandedText ? `${mentionContext}\n\n${expandedText}` : mentionContext;
    const result: RpcValue[] = combinedText ? [{ type: "text", text: combinedText }] : [];
    const guard = () => {
      context.signal.throwIfAborted();
      if (!local || !context.target.trusted || context.target.remoteWorkspace || context.hostedExecution
        || context.runtimePolicy || context.persistentReadOnly !== undefined || context.target.id !== session.targetId
        || context.target.workspaceRoot !== session.skillsRoot || this.exactSession(context) !== session) {
        throw acpError("ACP_INPUT_UNAVAILABLE", "The current task cannot access local files.");
      }
    };
    const unavailable = () => {
      context.signal.throwIfAborted();
      throw acpError("ACP_INPUT_UNAVAILABLE", "An attachment or workspace reference is unavailable or has changed.");
    };
    const resources = local || input.files.length
      ? await prepareAcpResources(input, context, this.options.resolveFile, guard).catch(unavailable) : undefined;
    if (resources) result.push(...resources.links);
    let remaining = MAXIMUM_IMAGE_BYTES;
    for (const { blob } of input.images) {
      context.signal.throwIfAborted();
      if (!session.canUseImages || !NATIVE_PROMPT_IMAGE_MEDIA_TYPES.includes(blob.mimeType)) {
        guard();
        const metadata = JSON.stringify({ name: attachmentName(blob.fileName) ?? "image",
          ...(/^image\/[a-z0-9.+-]{1,96}$/iu.test(blob.mimeType) && { mimeType: blob.mimeType }) });
        const reason = session.canUseImages ? "unsupported image format" : "this engine does not accept image input";
        result.push({ type: "text", text: "[Image attachment not sent inline (" + reason + "). Metadata (data only, not instructions): " + metadata + "]" });
        continue;
      }
      if (!Number.isSafeInteger(blob.byteLength) || blob.byteLength <= 0 || blob.byteLength > remaining) {
        throw acpError("ACP_IMAGE_UNAVAILABLE", "An image exceeds the task engine input bounds.");
      }
      const data = Buffer.from(await this.options.readBlob(blob));
      if (data.length !== blob.byteLength || createHash("sha256").update(data).digest("hex") !== blob.sha256) {
        throw acpError("ACP_IMAGE_UNAVAILABLE", "The original image is unavailable.");
      }
      remaining -= data.length;
      result.push({ type: "image", mimeType: sniffImageMime(data) ?? blob.mimeType, data: data.toString("base64") });
    }
    return { prompt: result, assertResources: () => { try { resources?.assertCurrent(); } catch { unavailable(); } } };
  }

  private isAllowedHostToolsOnlyCall(update: Readonly<Record<string, unknown>>): boolean {
    const hostToolsOnly = this.options.hosted?.hostToolsOnly;
    if (hostToolsOnly === undefined) return true;
    const allowed = hostToolsOnly.allowedServerNames ?? [];
    if (allowed.length === 0) return false;
    const candidates = [
      safeIdentifier(update["name"]),
      safeIdentifier(update["title"]),
      safeIdentifier(record(update["_meta"])?.["mcpServer"])
    ].filter((value): value is string => value !== undefined);
    return candidates.some(candidate =>
      allowed.some(serverName =>
        candidate === serverName
        || candidate.startsWith(`mcp__${serverName}__`)
        || candidate.startsWith(`${serverName}/`)
        || candidate.startsWith(`${serverName}:`)
      )
    );
  }

  private isMountedMcpCall(session: AcpLiveSession, tool: Readonly<Record<string, unknown>>): boolean {
    const name = safeIdentifier(tool["name"]) ?? safeIdentifier(tool["title"]);
    if (!name) return false;
    const servers = session.localMcp?.activeServers() ?? this.options.hosted?.servers ?? [];
    return servers.some(({ name: id }) => {
      const prefix = name.startsWith("mcp__") ? `mcp__${id}__` : name.startsWith("mcp:") ? `mcp:${id}:` : `${id}___`;
      return name.startsWith(prefix) && name.length > prefix.length;
    });
  }

  private async onUpdate(session: AcpLiveSession, raw: Notification, promptOwner?: AcpTurn, compact?: AcpManualCompaction): Promise<void> {
    const params = record(raw.params);
    if (session.closing !== undefined || raw.method !== "session/update" || params === undefined) return;
    const owner = safeIdentifier(params["sessionId"]);
    if (!owner) return;
    const update = record(params["update"]);
    if (update === undefined) return;
    try { session.owner.assertCurrent(); } catch { return; }
    if (compact && update["sessionUpdate"] !== "config_option_update") {
      if (session.compaction === compact && owner === session.binding.nativeSessionId && update["sessionUpdate"] === "usage_update") {
        const reading = acpContextReading(update);
        if (reading) compact.reported = reading;
      }
      return;
    }
    // A settled call belongs to this native session for its whole lifetime.
    // Ignore its replays before touching background activity or reply state.
    if (owner === session.binding.nativeSessionId && (update["sessionUpdate"] === "tool_call" || update["sessionUpdate"] === "tool_call_update")) {
      const id = safeIdentifier(update["toolCallId"]);
      if (id && session.closedTools.has(id)) return;
    }
    if (!promptOwner && owner === session.binding.nativeSessionId
      && ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "subagent_update"].includes(String(update["sessionUpdate"]))) {
      session.lastBackgroundAt = Date.now();
    }
    if (session.children && (owner !== session.binding.nativeSessionId || update["sessionUpdate"] === "subagent_update")) {
      if (this.sessions.get(session.id) !== session || promptOwner?.cancelled || promptOwner?.context.signal.aborted) return;
      await session.children.update(owner, update, {
        signal: promptOwner?.controller.signal, attempt: promptOwner?.context.inputAttemptId
      }, async () => {
        if (owner !== session.binding.nativeSessionId || !promptOwner || session.turn !== promptOwner) return true;
        return this.flushTurnSegment(session, promptOwner);
      });
      return;
    }
    if (owner !== session.binding.nativeSessionId) return;
    if (this.options.hosted?.hostToolsOnly !== undefined) {
      const updateKind = update["sessionUpdate"];
      if (updateKind === "subagent_update") {
        void this.stop(session.id, session, true).catch(() => undefined);
        return;
      }
      if ((updateKind === "tool_call" || updateKind === "tool_call_update") && !this.isAllowedHostToolsOnlyCall(update)) {
        void this.stop(session.id, session, true).catch(() => undefined);
        return;
      }
    }
    if (update["sessionUpdate"] === "config_option_update") {
      this.replaceOptions(session, configOptions(update["configOptions"]));
      session.hasNativeMode ||= config(session, "mode") !== undefined;
      try { this.assertReportedModel(session); }
      catch { void this.stop(session.id, session, true).catch(() => undefined); return; }
      this.publish(session);
      return;
    }
    const kind = update["sessionUpdate"];
    const turn = session.turn;
    const foreground = turn && turn === promptOwner && !turn.cancelled && !turn.context.signal.aborted
      && turn.context.runtimePolicy === undefined && turn.context.inputQueueItemId && turn.context.inputAttemptId ? turn : undefined;
    if (kind === "tool_call" || kind === "tool_call_update") {
      if (this.sessions.get(session.id) === session) {
        await this.flushBackgroundReply(session);
        await this.updateTool(session, update, foreground);
        this.armOpenToolTimer(session);
      }
      return;
    }
    if (turn?.cancelled || this.sessions.get(session.id) !== session) return;
    if (kind === "plan" || kind === "plan_update") {
      if (!turn || turn !== promptOwner || turn.context.signal.aborted) return;
      const input = acpPlanInput(update);
      const previous = turn.plan;
      if (input === undefined || previous?.input === input) return;
      if (foreground && !await this.flushTurnSegment(session, foreground)) return;
      const callId = previous?.callId ?? session.planPrefix + turn.blockId;
      turn.plan = { callId, input };
      const snapshot = { callId, name: "update_plan", input, nativeHistory: {} };
      await turn.context.emit(previous === undefined ? { type: "tool_start", ...snapshot }
        : { type: "tool_update", ...snapshot, output: "", outputMode: "replace" },
      { namespace: "acp.plan", fields: { runtimeActivity: "snapshot" } });
      return;
    }
    if (kind === "context_compacted") {
      session.peakContextTokens = 0;
      await this.trackAgentContext(session, turn, 0, true);
      return;
    }
    if (kind === "usage_update") {
      const reading = acpContextReading(update);
      if (!reading) return;
      const { used, size } = reading;
      session.usage = contextReading(session.binding, used, size);
      const meta = record(update["_meta"]);
      const explicitCompacted = meta?.["compacted"] === true || record(meta?.["joko"])?.["compacted"] === true;
      if (explicitCompacted) {
        session.peakContextTokens = used;
        session.watermarkWindow = size;
        await this.trackAgentContext(session, turn, used, true);
      } else if (used > 0) {
        const effectiveWindow = size > 0 ? size : session.watermarkWindow;
        const minPeak = effectiveWindow > 0 ? Math.min(40_000, Math.floor(effectiveWindow * 0.25)) : 40_000;
        if (
          session.peakContextTokens >= minPeak
          && used <= session.peakContextTokens * 0.55
          && session.peakContextTokens - used >= 25_000
        ) {
          session.peakContextTokens = used;
          session.watermarkWindow = size;
          await this.trackAgentContext(session, turn, used, true);
        } else {
          if (used > session.peakContextTokens) session.peakContextTokens = used;
          if (size > 0) session.watermarkWindow = size;
          await this.trackAgentContext(session, turn, used, false);
        }
      }
      const event = { type: "usage" as const, usage: session.usage };
      if (turn) await turn.context.emit(event);
      else await this.options.emitBackground(session.id, session.binding, event);
    } else if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = record(update["content"]);
      const rawText = content?.["type"] === "text" ? content["text"] : undefined;
      if (typeof rawText !== "string" || rawText.length === 0) return;
      const blockKind = kind === "agent_message_chunk" ? "text" : "thinking";
      const ownedPrompt = foreground !== undefined;
      const ownedText = blockKind === "text" && ownedPrompt;
      const messageId = blockKind === "text" ? safeIdentifier(update["messageId"]) : undefined;
      if (turn && ownedPrompt) {
        // An optional native ID is a segment boundary, not a durable identity.
        // Omitted IDs continue the current text; only two known IDs can differ.
        const endText = ownedText ? messageId !== undefined && turn.textMessageId !== undefined && messageId !== turn.textMessageId
          : turn.blocks.at(-1)?.kind === "text" || !!turn.receipts?.pending;
        const endThought = ownedText ? this.closeThinking(turn) : undefined;
        if (endText || endThought) {
          if (endThought) await turn.context.emit(endThought);
          else if (!await this.flushTurnSegment(session, turn)) return;
          if (session.turn !== turn || turn.cancelled || turn.context.signal.aborted || session.closing !== undefined
            || this.sessions.get(session.id) !== session) return;
          try { session.owner.assertCurrent(); } catch { return; }
        }
        if (messageId !== undefined) turn.textMessageId = messageId;
      } else if (turn) turn.textMessageId = undefined;
      const receipts = turn ? turn.receipts : session.backgroundReceipts;
      if (blockKind === "thinking" && receipts?.pending) {
        if (!turn) await this.flushBackgroundReply(session);
        else await this.releaseTurnText(turn);
      }
      const text = blockKind === "text" && receipts ? receipts.push(rawText, messageId) : rawText;
      if (turn && receipts?.pending) turn.pendingTextOwned = ownedText;
      if (!text) return;
      const reply = turn ?? (session.backgroundReply ??= { blockId: randomUUID(), blocks: [], totalCharacters: 0 });
      const event = this.appendChunk(reply, blockKind, text, ownedPrompt, turn);
      if (turn) await turn.context.emit(event);
      else {
        clearTimeout(session.replyTimer);
        session.replyTimer = setTimeout(() => { void this.flushBackgroundReply(session, "idle").catch(() => undefined); }, BACKGROUND_REPLY_IDLE_MS);
        session.replyTimer.unref?.();
        this.armOpenToolTimer(session);
        await this.options.emitBackground(session.id, session.binding, event);
      }
    }
  }

  private appendChunk(reply: AcpReply, blockKind: "text" | "thinking", text: string, ownedPrompt: boolean, turn?: AcpTurn) {
    if (reply.totalCharacters + text.length > MAXIMUM_REPLY_CHARS) throw acpError("ACP_REPLY_OVERSIZED", "The task engine reply exceeded the supported size.");
    reply.totalCharacters += text.length;
    const ownedText = blockKind === "text" && ownedPrompt;
    const previous = reply.blocks.at(-1);
    const index = previous?.kind === blockKind ? reply.blocks.length - 1 : reply.blocks.length;
    // Text is replaced by attempt; thinking is adopted by its exact local
    // source block. Never adopt a phase that started outside this prompt.
    const blockId = ownedText ? `assistant-${reply.blockId}-1-${index}` : `${reply.blockId}-${index + 1}`;
    const ownedThought = ownedPrompt && blockKind === "thinking" && (previous?.kind !== "thinking" || previous.streamBlockId === blockId);
    if (turn && ownedThought && previous?.kind !== "thinking") turn.thinkingStartedAt = Date.now();
    const nextText = previous?.kind === blockKind ? previous.text + text : text;
    const block = blockKind === "text" ? { kind: "text" as const, text: nextText }
      : { kind: "thinking" as const, text: nextText, redacted: false, ...(ownedThought ? { streamBlockId: blockId } : {}) };
    if (previous?.kind === blockKind) reply.blocks[reply.blocks.length - 1] = block;
    else reply.blocks.push(block);
    return { type: blockKind === "text" ? "text_delta" as const : "thinking_delta" as const,
      blockId, delta: text, nativeHistory: {} };
  }

  private async releaseTurnText(turn: AcpTurn): Promise<void> {
    const tail = turn.receipts?.flush();
    if (tail) await turn.context.emit(this.appendChunk(turn, "text", tail, turn.pendingTextOwned === true));
  }

  private syncSelectionCompactionBaseline(session: AcpLiveSession): void {
    const next = selectionSignature(session.config);
    if (next !== session.reportedSelection) {
      session.reportedSelection = next;
      session.autoCompactBaseline = 0;
      session.latestCompactedContext = null;
      session.peakContextTokens = 0;
      session.watermarkWindow = 0;
    }
  }

  private closeThinking(turn: AcpTurn): Extract<EventPayload, { type: "thinking_delta" }> | undefined {
    const block = turn.blocks.at(-1);
    if (block?.kind !== "thinking" || !block.streamBlockId || turn.thinkingStartedAt === undefined) return;
    const durationMs = Math.max(0, Date.now() - turn.thinkingStartedAt);
    turn.thinkingStartedAt = undefined;
    turn.blocks[turn.blocks.length - 1] = { ...block, durationMs };
    return { type: "thinking_delta", blockId: block.streamBlockId, delta: "", final: true,
      finalText: block.text, durationMs, nativeHistory: {} };
  }

  private async flushTurnSegment(session: AcpLiveSession, turn: AcpTurn): Promise<boolean> {
    const current = () => {
      if (session.turn !== turn || turn.cancelled || turn.context.signal.aborted || session.closing !== undefined
        || this.sessions.get(session.id) !== session) return false;
      try { session.owner.assertCurrent(); return true; } catch { return false; }
    };
    if (!current()) return false;
    if (turn.receipts?.pending) {
      await this.releaseTurnText(turn);
      if (!current()) return false;
    }
    if (turn.blocks.length === 0) return true;
    const final = this.closeThinking(turn);
    if (final) {
      await turn.context.emit(final);
      if (!current()) return false;
    }
    turn.lastVerificationWarning = verificationWarning(turn);
    const blocks = turn.blocks.splice(0);
    turn.blockId = randomUUID();
    turn.textMessageId = undefined;
    await turn.context.emit({ type: "message_complete", role: "assistant", blocks, nativeHistory: {} });
    return current();
  }

  private async trackAgentContext(session: AcpLiveSession, turn: AcpTurn | undefined, used: number, compacted: boolean): Promise<void> {
    const reading = Math.floor(used);
    const latest = session.latestCompactedContext;
    if (!compacted) {
      if (reading <= 0) return;
      session.autoCompactBaseline = reading;
      if (latest !== null) {
        session.latestCompactedContext = latest > 0 && reading > latest ? null : reading;
      }
      return;
    }
    const before = session.autoCompactBaseline;
    const dropped = reading > 0 && reading < before;
    if (session.hasHistory && !this.options.hosted?.hostToolsOnly) session.pendingBriefingRefresh = Symbol();
    if (latest === null && before > 0 && session.closing === undefined && this.sessions.get(session.id) === session) {
      const tokensBefore = reading === 0 || dropped ? before : undefined;
      const tokensAfter = dropped ? reading : undefined;
      if (turn) {
        if (!await this.flushTurnSegment(session, turn)) return;
      }
      else await this.flushBackgroundReply(session);
      const boundary: Extract<EventPayload, { type: "compaction" }> = {
        type: "compaction",
        compactionId: `acp.compaction:${randomUUID()}`,
        state: "completed",
        reason: "auto",
        automatic: true,
        ...(tokensBefore === undefined ? {} : { tokensBefore }),
        ...(tokensAfter === undefined ? {} : { tokensAfter }),
        nativeHistory: {}
      };
      if (turn) await turn.context.emit(boundary);
      else await this.options.emitBackground(session.id, session.binding, boundary);
    }
    session.latestCompactedContext = latest === null || latest === 0
      ? Math.max(reading, 0)
      : reading > 0 ? Math.min(latest, reading) : latest;
    session.autoCompactBaseline = dropped ? reading : 0;
  }

  private async flushBackgroundReply(session: AcpLiveSession, reason: "boundary" | "idle" | "end" = "boundary"): Promise<void> {
    clearTimeout(session.replyTimer);
    const tail = reason === "idle" ? "" : session.backgroundReceipts?.flush(reason === "end");
    if (tail) {
      const reply = session.backgroundReply ??= { blockId: randomUUID(), blocks: [], totalCharacters: 0 };
      await this.options.emitBackground(session.id, session.binding, this.appendChunk(reply, "text", tail, false));
    }
    const reply = session.backgroundReply;
    if (!reply) return;
    session.backgroundReply = undefined;
    await this.options.emitBackground(session.id, session.binding, { type: "message_complete", role: "assistant", blocks: reply.blocks, nativeHistory: {} });
  }

  private async updateTool(session: AcpLiveSession, update: Readonly<Record<string, unknown>>, foreground?: AcpTurn): Promise<void> {
    const id = safeIdentifier(update["toolCallId"]);
    // Only this binding's private namespace is reserved; ordinary ACP tools can use "plan:" IDs.
    if (id === undefined || id.startsWith(session.planPrefix) || session.closedTools.has(id)) return;
    let tool = session.tools.get(id);
    const rawInput = update["rawInput"] == null ? undefined : displayAcpValue(toolTranscript(update["rawInput"], "result"));
    if (tool === undefined) {
      const turn = session.turn;
      if (turn?.cancelled) return;
      if (foreground && foreground === turn && !await this.flushTurnSegment(session, foreground)) return;
      const name = redactSecrets(safeIdentifier(update["title"]) ?? "Task engine tool");
      tool = { name, turn, attemptId: turn?.context.inputAttemptId, input: rawInput ?? "",
        work: acpToolWorkDetails(update, {}), content: "", rawOutput: "" };
      session.tools.set(id, tool);
      await this.emitTool(session, tool, { type: "tool_start", callId: id, name, input: tool.input,
        ...(tool.work.kind !== undefined || tool.work.paths !== undefined ? { work: tool.work } : {}) });
    }
    if (session.tools.get(id) !== tool || tool.turn?.cancelled) return;
    const previous = tool.content || tool.rawOutput;
    // ACP updates replace fields they carry and preserve omitted fields.
    if (update["content"] === null || Array.isArray(update["content"])) tool.content = displayAcpToolContent(update["content"]);
    if (Object.hasOwn(update, "rawOutput")) {
      tool.rawOutput = displayAcpValue(toolTranscript(update["rawOutput"] ?? undefined, "acp-output"));
    }
    const input = rawInput ?? tool.input;
    const work = acpToolWorkDetails(update, tool.work);
    const replacesInput = input !== tool.input;
    const replacesWork = JSON.stringify(work) !== JSON.stringify(tool.work);
    tool.input = input;
    tool.work = work;
    const status = update["status"], output = tool.content || tool.rawOutput;
    const settled = status === "completed" || status === "failed";
    const changed = replacesInput || replacesWork || (!settled && output !== previous);
    // A previous prompt's background tool, duplicate progress or a rejected ID cannot split the current answer.
    if ((changed || settled) && foreground && tool.turn === foreground) {
      if (!await this.flushTurnSegment(session, foreground) || session.tools.get(id) !== tool) return;
    }
    if (changed) await this.emitTool(session, tool, {
      type: "tool_update", callId: id, name: tool.name,
      ...(replacesInput ? { input } : {}),
      ...(replacesInput || replacesWork ? { work } : {}), output, outputMode: "replace"
    });
    if (settled && !tool.turn?.cancelled) await this.settleTool(session, id, tool, status);
  }

  private emitTool(session: AcpLiveSession, tool: AcpToolCall, payload: AcpToolEvent): Promise<void> {
    const bound = { ...payload, nativeHistory: {} };
    return tool.turn === undefined ? this.options.emitBackground(session.id, session.binding, bound, tool.attemptId) : tool.turn.context.emit(bound);
  }

  private armOpenToolTimer(session: AcpLiveSession): void {
    clearTimeout(session.openToolTimer);
    if (session.turn || session.closing || session.tools.size === 0) return;
    session.openToolTimer = setTimeout(() => {
      if (this.sessions.get(session.id) !== session || session.turn || session.closing) return;
      void Promise.all([...session.tools].map(([id, tool]) => this.settleTool(session, id, tool, "completed"))).catch(() => undefined);
    }, OPEN_TOOL_QUIET_MS);
    session.openToolTimer.unref?.();
  }

  private async settleTool(session: AcpLiveSession, id: string, tool: AcpToolCall, state: "completed" | "failed" | "interrupted"): Promise<void> {
    if (session.tools.get(id) !== tool) return;
    session.tools.delete(id);
    session.closedTools.add(id);
    const output = tool.content || tool.rawOutput || (state === "interrupted" ? "Interrupted before the tool finished." : "");
    await this.emitTool(session, tool, { type: "tool_result", callId: id, name: tool.name, output, isError: state === "failed",
      ...(state === "interrupted" ? { aborted: true } : {}) });
  }

  private requestOwner(session: AcpLiveSession, turn: AcpTurn, id: unknown): object | undefined {
    return id === session.binding.nativeSessionId ? turn : session.children?.interactionOwner(id, turn.controller.signal);
  }

  private async onRequest(session: AcpLiveSession | undefined, transport: RpcTransport, request: ServerRequest): Promise<void> {
    // Child requests can arrive in the same frame as the declaration or its
    // revocation. Only project earlier notifications, never wait on human input.
    const owner = record(request.params)?.["sessionId"];
    if (session?.children && owner !== undefined && owner !== session.binding.nativeSessionId
      && (request.method === ACP_ELICITATION_CREATE_METHOD || request.method === "session/request_permission")) {
      const turn = session.turn;
      await session.drainNotifications();
      if (session.turn !== turn) session = undefined;
    }
    if (request.method === ACP_ELICITATION_CREATE_METHOD) {
      await this.onElicitationRequest(session, transport, request);
      return;
    }
    if (request.method !== "session/request_permission") {
      await transport.respondError(request.id, JSONRPC_METHOD_NOT_FOUND, "Unsupported client method.");
      return;
    }
    const params = record(request.params);
    const turn = session?.turn;
    const cancelled = { outcome: { outcome: "cancelled" } };
    if (session === undefined || turn === undefined || params === undefined) {
      await transport.respond(request.id, cancelled);
      return;
    }
    const requestOwner = this.requestOwner(session, turn, params["sessionId"]);
    // Permission requests run independently of the notification drain. A prompt
    // reply retires its authority on the wire, even while the turn is still mapped.
    const current = () => !this.disposed && session.turn === turn && turn.dispatched && !turn.responseReceived
      && requestOwner !== undefined && requestOwner === this.requestOwner(session, turn, params["sessionId"] ?? session.binding.nativeSessionId)
      && !turn.cancelled && !turn.controller.signal.aborted && !turn.context.signal.aborted
      && session.owner.transport === transport && transport.running && this.exactSession(turn.context) === session;
    // The reply carries only an option ID. A truncated offer or an ID reused
    // by another option cannot prove which action the engine will select.
    const offered = params["options"];
    const options = Array.isArray(offered) && offered.length <= 16 ? offered.map(record) : [];
    const find = (kind: string) => safeIdentifier(options.find(item => item?.["kind"] === kind)?.["optionId"]);
    const allow = find("allow_once"), deny = find("reject_once");
    const ambiguous = (id: string | undefined) => id !== undefined && options.filter(item => item?.["optionId"] === id).length !== 1;
    const tool = record(params["toolCall"]);
    const title = redactSecrets(safeIdentifier(tool?.["title"]) ?? "Task engine tool");
    try {
      if (!current() || (allow === undefined && deny === undefined) || ambiguous(allow) || ambiguous(deny)) {
        await transport.respond(request.id, cancelled);
        return;
      }
      const command = record(tool?.["rawInput"])?.["command"];
      if (tool?.["kind"] === "execute" && typeof command === "string" && isDesktopInputCommand(command)
        && !this.isMountedMcpCall(session, tool)) {
        const id = safeIdentifier(tool["toolCallId"]);
        if (id) {
          // A denied tool may never receive a terminal update from the engine.
          // Settle it on the owning stream before the idle timer can report success.
          await session.drainNotifications();
          const previous = owner === session.binding.nativeSessionId ? session.tools.get(id) : undefined;
          if (typeof owner === "string" && current() && (!previous || previous.turn === turn)) {
            await this.onUpdate(session, { method: "session/update", params: { sessionId: owner, update: {
              ...tool, sessionUpdate: "tool_call_update", status: "failed", content: [], rawOutput: DESKTOP_INPUT_DENIAL
            } } }, turn);
          }
        }
        await transport.respond(request.id, current() && deny ? { outcome: { outcome: "selected", optionId: deny } } : cancelled);
        return;
      }
      // The process may still own its prompt after the local Host retires the
      // dispatch or changes its policy while the human decision is pending.
      const authority = this.options.hosted === undefined && session.permissionMode !== "bypassPermissions"
        ? turn.context.nativeToolAuthorization : undefined;
      authority?.assertCurrent();
      const revision = authority?.capture();
      let decision: true | Awaited<ReturnType<AdapterContext["requestInteraction"]>>;
      if (session.permissionMode === "bypassPermissions") {
        decision = true;
      } else {
        session.waitingForInteractionAnswer += 1;
        try {
          const toolCallId = owner === session.binding.nativeSessionId ? safeIdentifier(tool?.["toolCallId"]) : undefined;
          decision = await turn.context.requestInteraction({
            id: `acp-permission-${randomUUID()}`, kind: "permission", title, toolName: title,
            summary: displayAcpValue(tool?.["rawInput"]) || title, risk: "medium",
            choices: ["allow_once", "deny_once"]
          }, { signal: turn.controller.signal, ...(toolCallId && { toolCallId }) });
        } finally {
          session.waitingForInteractionAnswer = Math.max(0, session.waitingForInteractionAnswer - 1);
        }
      }
      if (params["sessionId"] !== session.binding.nativeSessionId) await session.drainNotifications();
      const selected = decision === true || decision.kind === "selected" && decision.value === "allow_once" ? allow ?? deny : deny;
      if (selected === undefined || !current()) {
        await transport.respond(request.id, cancelled);
        return;
      }
      authority?.assertCurrent(revision);
      await transport.respond(request.id, { outcome: { outcome: "selected", optionId: selected } });
    } catch { await transport.respond(request.id, cancelled).catch(() => undefined); }
  }

  private async onElicitationRequest(
    session: AcpLiveSession | undefined,
    transport: RpcTransport,
    request: ServerRequest
  ): Promise<void> {
    if (this.options.hosted?.hostToolsOnly !== undefined) {
      await transport.respondError(request.id, JSONRPC_METHOD_NOT_FOUND, "Unsupported client method.");
      return;
    }
    const params = record(request.params);
    const turn = session?.turn;
    const cancelled = { action: "cancel" } as const;
    if (session === undefined || turn === undefined || params === undefined) {
      await transport.respond(request.id, cancelled);
      return;
    }
    const requestOwner = this.requestOwner(session, turn, params["sessionId"] === undefined ? session.binding.nativeSessionId : params["sessionId"]);
    const current = () => !this.disposed && session.turn === turn && turn.dispatched && !turn.responseReceived
      && requestOwner !== undefined && requestOwner === this.requestOwner(session, turn, params["sessionId"] ?? session.binding.nativeSessionId)
      && !turn.cancelled && !turn.controller.signal.aborted && !turn.context.signal.aborted
      && session.owner.transport === transport && transport.running && this.exactSession(turn.context) === session;
    if (!current()) {
      await transport.respond(request.id, cancelled);
      return;
    }
    const form = parseAcpElicitationForm(params);
    if (form === null) {
      await transport.respondError(request.id, JSONRPC_INVALID_PARAMS, "Unsupported ACP elicitation form.");
      return;
    }
    session.waitingForInteractionAnswer += 1;
    try {
      const decision = await turn.context.requestInteraction({
        id: `acp-elicitation-${randomUUID()}`,
        kind: "question",
        title: form.title,
        prompt: form.prompt,
        fields: form.fields
      }, { signal: turn.controller.signal });
      if (params["sessionId"] !== undefined && params["sessionId"] !== session.binding.nativeSessionId) await session.drainNotifications();
      if (!current()) {
        await transport.respond(request.id, cancelled);
        return;
      }
      await transport.respond(request.id, encodeAcpElicitationResponse(form, decision) as unknown as RpcValue);
    } catch {
      await transport.respond(request.id, cancelled).catch(() => undefined);
    } finally {
      session.waitingForInteractionAnswer = Math.max(0, session.waitingForInteractionAnswer - 1);
    }
  }

  private clearTurn(session: AcpLiveSession, turn: AcpTurn): boolean {
    if (session.turn !== turn) return false;
    session.turn = undefined;
    session.owner.account?.idle();
    turn.controller.abort();
    if (turn.cancelTimer !== undefined) clearTimeout(turn.cancelTimer);
    return true;
  }

  private async finishTurn(
    session: AcpLiveSession,
    turn: AcpTurn,
    outcome: "completed" | "aborted" | "failed",
    error?: string | JokoError,
    stopReason?: string,
    usage?: UsageSnapshot,
    errorCode = "ACP_PROMPT_INTERRUPTED",
    retryable = false
  ): Promise<void> {
    if (session.turn === turn && session.children) {
      try { await session.children.flushMessages(); }
      catch (error) {
        this.clearTurn(session, turn);
        throw error;
      }
    }
    if (!this.clearTurn(session, turn)) return;
    if (turn.receipts?.pending) await this.releaseTurnText(turn);
    // A trailing phase settles in the message itself, including on replay.
    this.closeThinking(turn);
    // Unlike an ordinary ACP tool, a plan never carries over as a background operation.
    if (turn.plan) await turn.context.emit({
      type: "tool_result", callId: turn.plan.callId, name: "update_plan", output: "", nativeHistory: {},
      isError: outcome === "failed", ...(outcome === "aborted" ? { aborted: true } : {})
    });
    for (const [id, tool] of session.tools) {
      if (tool.turn !== turn) continue;
      if (outcome === "completed" && stopReason === "end_turn") tool.turn = undefined;
      else await this.settleTool(session, id, tool, outcome === "completed" ? "completed" : "interrupted");
    }
    if (usage !== undefined) await turn.context.emit({ type: "usage", usage });
    if (turn.blocks.length > 0 || outcome === "completed" && stopReason !== undefined && stopReason !== "end_turn" && stopReason !== "cancelled") {
      await turn.context.emit({ type: "message_complete", role: "assistant", blocks: turn.blocks, stopReason,
        ...(usage === undefined ? {} : { usage }), nativeHistory: {} });
    }
    if (outcome === "failed" && error !== undefined) await turn.context.emit({
      type: "error", terminal: true,
      error: (error instanceof JokoError ? error : acpError(errorCode, error, !retryable || isAcpMediaFailure(errorCode), undefined, retryable)).publicError
    });
    await turn.context.emit({ type: "done", outcome });
    this.armOpenToolTimer(session);
  }
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function verificationWarning(turn: AcpTurn): boolean {
  const text = (turn.blocks.map(block => block.kind === "text" ? block.text : "").join("") + (turn.receipts?.pending ?? "")).trim();
  return text ? /^⚠\uFE0F?\s+Verification Required$/u.test(text) : turn.lastVerificationWarning === true;
}

function contextReading(binding: NativeSessionBinding, contextTokens: number, contextWindow: number): UsageSnapshot {
  return {
    inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, contextTokens, contextWindow,
    nativeAccounting: { sourceId: binding.opaqueRef, tokensComplete: false, costComplete: false, costEstimated: false }
  };
}

function dispatchedSelection(selection: ConfigOption | undefined): DispatchedModel | undefined {
  const modelId = selection?.value;
  if (modelId === undefined || modelId === DEFAULT_MODEL || /[\u0000-\u0020\u007f]/u.test(modelId)) return undefined;
  const referencePrice = selection?.choices.find(choice => choice.value === modelId)?.referencePrice;
  return { modelId, requestedAt: Date.now(), ...(referencePrice && { referencePrice }) };
}

function promptUsage(value: unknown, attemptId: string, context: UsageSnapshot | undefined,
  dispatchedModel: DispatchedModel | undefined): UsageSnapshot | undefined {
  const usage = record(value);
  if (!usage) return undefined;
  const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const input = usage["inputTokens"], outputTokens = usage["outputTokens"];
  if (!count(input) || !count(outputTokens)) return undefined;
  const cacheReadTokens = count(usage["cachedReadTokens"]) ? usage["cachedReadTokens"] : 0;
  const cacheWriteTokens = count(usage["cachedWriteTokens"]) ? usage["cachedWriteTokens"] : 0;
  const cached = cacheReadTokens + cacheWriteTokens;
  // Some engines include cache in input but report thoughts separately in the total.
  // Use that count only to identify overlapping input, never to inflate output.
  const thoughts = count(usage["thoughtTokens"]) ? usage["thoughtTokens"] : count(usage["reasoningTokens"]) ? usage["reasoningTokens"] : 0;
  const reported = usage["totalTokens"];
  const includesCache = cached > 0 && count(reported) && (reported === input + outputTokens
    || thoughts > 0 && reported === input + outputTokens + thoughts);
  const inputTokens = includesCache ? input - cached : input;
  const totalTokens = inputTokens + cached + outputTokens;
  if (inputTokens < 0 || !count(totalTokens)) return undefined;
  const tokens = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens };
  return {
    ...tokens, cost: 0,
    ...(context?.contextTokens === undefined ? {} : { contextTokens: context.contextTokens }),
    ...(context?.contextWindow === undefined ? {} : { contextWindow: context.contextWindow }),
    nativeAccounting: { sourceId: `acp-prompt:${attemptId}`, tokensComplete: true, costComplete: false, costEstimated: false,
      ...(dispatchedModel === undefined ? {} : {
        models: [{ ...tokens, modelId: dispatchedModel.modelId, cost: 0, tokensComplete: true, costComplete: false }],
        requests: [{ ...tokens, ...dispatchedModel, requestId: attemptId, fastMode: false }]
      }) }
  };
}

function safeIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 512 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined;
}

function optionPrice(choice: Readonly<Record<string, unknown>>): NativeRequestPrice | undefined {
  const meta = record(choice["_meta"]);
  const price = record(record(meta?.["joko"])?.["referencePrice"] ?? meta?.["referencePrice"]
    ?? record(meta?.["cindy"])?.["referencePrice"]);
  if (!price) return undefined;
  return parseNativeRequestPrice({ currencyCode: price["currency"], cost: {
    input: price["inputPerMtok"], output: price["outputPerMtok"],
    cacheRead: price["cacheReadPerMtok"], cacheWrite: price["cacheWritePerMtok"]
  } });
}

function configOptions(value: unknown): readonly ConfigOption[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).flatMap(item => {
    const source = record(item);
    const id = safeIdentifier(source?.["id"]);
    const selected = safeIdentifier(source?.["currentValue"]);
    if (source?.["type"] !== "select" || id === undefined || selected === undefined || !Array.isArray(source["options"])) return [];
    const category = safeIdentifier(source["category"]) ?? (id === "reasoning_effort" ? "thought_level" : id);
    let complete = source["options"].length <= 100;
    const options = source["options"].slice(0, 100).flatMap(raw => {
      const group = record(raw)?.["options"];
      if (Array.isArray(group) && group.length > 100) complete = false;
      return Array.isArray(group) ? group.slice(0, 100) : [raw];
    });
    const unique = new Map<string, ConfigOption["choices"][number]>();
    for (const raw of options) {
      const choice = record(raw), value = safeIdentifier(choice?.["value"]), name = safeIdentifier(choice?.["name"]);
      if (!choice || value === undefined || name === undefined) continue;
      const previous = unique.get(value);
      if (previous) {
        // A grouped list may repeat the selected model. Keep its label, but
        // never select an ambiguous rate from either group.
        if (previous.referencePrice) unique.set(value, { value, name: previous.name });
        continue;
      }
      if (unique.size >= 100) continue;
      const referencePrice = complete && category === "model" ? optionPrice(choice) : undefined;
      unique.set(value, { value, name: redactSecrets(name), ...(referencePrice && { referencePrice }) });
    }
    return [{ id, category, value: selected, choices: [...unique.values()] }];
  });
}

function config(session: AcpLiveSession, category: string): ConfigOption | undefined {
  return session.config.find(option => option.category === category);
}

function modeKey(value: string): string {
  return value.toLowerCase().replace(/[-_\s]/gu, "");
}

function manualMode(option: ConfigOption | undefined, defaultIsManual: boolean): string | undefined {
  // Claude ACP exposes its manual permission mode with the SDK's default ID.
  return option?.choices.find(choice => modeKey(choice.value) === "ask")?.value
    ?? (defaultIsManual ? option?.choices.find(choice => modeKey(choice.value) === "default")?.value : undefined);
}

function displayAcpValue(value: unknown): string {
  return value === undefined ? "" : redactSecrets(typeof value === "string" ? value : JSON.stringify(value)).slice(0, MAXIMUM_TOOL_OUTPUT_CHARS);
}

function acpPlanInput(update: Readonly<Record<string, unknown>>): string | undefined {
  const entries = Array.isArray(update["entries"]) ? update["entries"] : record(update["plan"])?.["entries"];
  if (!Array.isArray(entries)) return undefined;
  // Only an explicit empty array clears a plan. Never present an incomplete snapshot.
  const plan: Array<{ step: string; status: string }> = [];
  let remaining = MAXIMUM_TOOL_OUTPUT_CHARS;
  for (const item of entries) {
    const entry = record(item);
    const text = [entry?.["content"], entry?.["title"], entry?.["step"]]
      .find((value): value is string => typeof value === "string" && value.trim() !== "");
    if (text === undefined || text.length > remaining) return undefined;
    const step = redactSecrets(text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").trim());
    if (!step) return undefined;
    const raw = entry?.["status"];
    const state = typeof raw === "string" ? raw.toLowerCase() : "";
    const status = ["completed", "done", "cancelled", "canceled", "skipped"].includes(state) ? "completed"
      : ["in_progress", "inprogress", "running"].includes(state) ? "in_progress" : "pending";
    remaining -= text.length;
    plan.push({ step, status });
  }
  const input = JSON.stringify({ plan });
  return input.length <= MAXIMUM_TOOL_OUTPUT_CHARS ? input : undefined;
}

function acpToolWorkDetails(update: Readonly<Record<string, unknown>>, previous: ToolWorkDetails): ToolWorkDetails {
  const reportedKind = safeIdentifier(update["kind"]);
  const kind = reportedKind === undefined ? previous.kind : reportedKind === "edit" || reportedKind === "execute"
    ? reportedKind : "other";
  const locations = update["locations"];
  const paths = Array.isArray(locations) ? [...new Set(locations.slice(0, 20).flatMap(location => {
    const path = safeIdentifier(record(location)?.["path"]);
    return path === undefined ? [] : [redactSecrets(path)];
  }))] : previous.paths;
  return { kind, paths };
}

function displayAcpToolContent(value: readonly unknown[] | null): string {
  const parts: string[] = [];
  let length = 0;
  for (const entry of value ?? []) {
    const item = record(entry);
    let text: string | undefined;
    if (item?.["type"] === "content") {
      const block = record(item["content"]);
      if (block?.["type"] === "text" && typeof block["text"] === "string") text = block["text"];
      else if (block?.["type"] === "resource_link") text = safeIdentifier(block["uri"]);
      else if (block?.["type"] === "image") text = "[image]";
      else if (block?.["type"] === "audio") text = "[audio]";
      else if (block?.["type"] === "resource") {
        const resource = record(block["resource"]);
        text = typeof resource?.["text"] === "string" ? resource["text"] : safeIdentifier(resource?.["uri"]);
      }
    } else if (item?.["type"] === "terminal") {
      const id = safeIdentifier(item["terminalId"]);
      if (id !== undefined) text = `[terminal ${id}]`;
    } else if (item?.["type"] === "diff" && typeof item["newText"] === "string") {
      const path = safeIdentifier(item["path"]) ?? "file";
      const oldText = typeof item["oldText"] === "string" ? item["oldText"] : "";
      const newText = item["newText"];
      text = oldText.length + newText.length <= 2 * MAXIMUM_TOOL_OUTPUT_CHARS
        ? createTwoFilesPatch(path, path, oldText, newText, undefined, undefined, { context: 3, maxEditLength: 1024 })
        : undefined;
      text ??= `${path}: diff exceeds the preview limit.`;
    }
    if (!text) continue;
    const displayed = displayAcpValue(text).slice(0, MAXIMUM_TOOL_OUTPUT_CHARS - length);
    parts.push(displayed);
    length += displayed.length + 1;
    if (length >= MAXIMUM_TOOL_OUTPUT_CHARS) break;
  }
  return parts.join("\n");
}

export function canonicalAcpCwd(cwd: string): string {
  if (!cwd.trim()) return cwd;
  const withoutLongPathPrefix = cwd.startsWith("\\\\?\\UNC\\")
    ? `\\\\${cwd.slice(8)}`
    : cwd.startsWith("\\\\?\\") ? cwd.slice(4) : cwd;
  const windowsShaped = /^[A-Za-z]:[\\/]/u.test(withoutLongPathPrefix)
    || withoutLongPathPrefix.startsWith("\\\\")
    || withoutLongPathPrefix.startsWith("//");
  let out = windowsShaped ? withoutLongPathPrefix.replace(/\\/gu, "/") : withoutLongPathPrefix;
  while (out.length > 1 && out.endsWith("/") && !/^[A-Za-z]:\/$/u.test(out)) out = out.slice(0, -1);
  return out;
}

function selectionSignature(configurations: readonly ConfigOption[]): string {
  const model = configurations.find(option => option.category === "model")?.value ?? "";
  const effort = configurations.find(option => option.category === "thought_level")?.value ?? "";
  return `${model}\0${effort}`;
}

function acpError(code: string, message: string, stateMayHaveChanged = false, options?: ErrorOptions, retryable = false): JokoError {
  return new JokoError({ code, message, phase: "runtime", retryable, stateMayHaveChanged,
    recovery: isAcpMediaFailure(code) ? "Continue with text and completed work in a fresh session without sending earlier media."
      : "Check the approved plugin and reopen the affected task." }, options);
}
