import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { AdapterContext, AdapterEventMetadata, BackendAdapter, BlobRef, CreateNativeSessionInput, EventPayload, HostedExecution, NativeSessionBinding, NativeSessionDerivationLifecycle, PermissionMode, PromptInput, SubagentControlInput, UsageSnapshot, UserShellInput } from "@joko/core";
import { JokoError } from "@joko/core";
import { assertManagedSubagentHostedToolScope, managedSubagentRunRoot, type PiHostedBackgroundScope } from "@joko/adapter-pi";
import type { HostedAgentStore, HostedNativeSessionOwner, HostedNativeProviderGrantOwner } from "@joko/store";
import { HostedAgentArtifacts } from "./hosted-agent-artifacts.js";
import { HostedTurnUsage } from "./hosted-turn-usage.js";
import { HostedFastMode } from "./provider-fast-policy.js";
import { HostedAgentExchange } from "./hosted-agent-exchange.js";
import { HostedAgentSessionSlots, type HostedAgentSlot } from "./hosted-agent-limits.js";
import { createHostedAgentToolChannel, type HostedAgentToolChannel } from "./hosted-agent-tool-channel.js";
import { HostedAgentNativeMcp } from "./hosted-agent-native-mcp.js";
import { localAgentToolExecutor, type LocalAgentTools } from "./local-agent-tools.js";
import type { HostedNativeCommand, HostedWorkingContext } from "@joko/adapter-hosted";
import { materializeHostedProjectFiles } from "./hosted-agent-project-files.js";
import { hostedDirectoryPath } from "./hosted-agent-directories.js";
import { HostedAgentNavigation } from "./hosted-agent-navigation.js";

export type HostedAgentCall = HostedNativeCommand | { readonly kind: "application_instructions"; readonly instructions?: string };
export function usesHostedModel(command: HostedAgentCall): boolean {
  return command.kind === "send" || command.kind === "set_model" || command.kind === "compact" || command.kind === "derive"
    || command.kind === "navigate" && command.summarize === true || command.kind === "control_subagent" && command.input.action === "resume";
}

export interface LocalApplicationInput {
  accept(): void;
  release(): void;
}

export interface HostedAgentRunOptions {
  readonly localApplicationInput?: (runId: string, operationId: string, input: PromptInput,
    read: (blob: BlobRef) => Promise<Uint8Array>, assertCurrent: () => void) => Promise<LocalApplicationInput | undefined>;
  readonly localApplication?: true;
  readonly applicationEfforts?: () => readonly string[];
  readonly localApplicationMessage?: (runId: string, event: Extract<EventPayload, { type: "message_complete" }>, operationId?: string) => void;
  readonly localApplicationTools?: LocalAgentTools;
  readonly now?: () => number;
  readonly runId: string;
  readonly nativeSessionId: string;
  readonly start: "create" | "resume";
  readonly root: string;
  readonly source: { readonly authorityId: string; readonly deviceId: string; readonly sessionId: string; readonly targetId: string; readonly generation: number };
  readonly store: HostedAgentStore;
  readonly trust: "owner" | "guest";
  readonly providerCleanup?: HostedNativeProviderGrantOwner;
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly name?: string;
  readonly modelIds: readonly string[];
  readonly permissionMode: PermissionMode;
  readonly fastMode: boolean | "ultrafast";
  readonly allowFast?: (providerId: string) => boolean;
  readonly effort?: string;
  readonly workspace: Omit<HostedExecution["workspace"], "root" | "additionalRoots">;
  readonly artifactCapacityBytes: number;
  readonly slots: HostedAgentSessionSlots;
  readonly assertCurrent: () => void;
  readonly assertModelAllowed: (providerId: string, modelId: string) => void;
  readonly workingContextTokens?: number;
  readonly controllerReservePercent?: number;
  readonly resolveReserve?: (providerId: string, controller?: number) => number | undefined;
  readonly readReserve?: (selection: { providerId: string; modelId: string }, controller: number | undefined, signal: AbortSignal) => Promise<() => void>;
  readonly settleWorkingContext?: (selection: HostedWorkingContext) => number;
  readonly assertBudget?: (modelId: string, providerId?: string) => void;
  readonly usage?: {
    begin(callId: string, modelId: string, baseline: UsageSnapshot | undefined, providerId: string): void;
    finish(callId: string, observation: UsageSnapshot | undefined): void;
  };
  /** Internal startup owner, before SDK initialization can call Source tools. */
  readonly onCreated?: (run: HostedAgentRun) => void;
  /** A dedicated native Adapter with this run's isolated credential snapshot.
   * The application owns Provider login, network and native executable choice. */
  readonly createAdapter: (input: { readonly home: string; readonly trust: "owner" | "guest"; readonly providerId: string;
    readonly modelIds: readonly string[]; readonly signal: AbortSignal; readonly execution: HostedExecution;
    readonly sourceMcp?: HostedAgentNativeMcp;
    readonly readBlob: (blob: BlobRef) => Promise<Uint8Array>;
    readonly nativeOwner: { readonly sessionId: string; readonly targetId: string; readonly generation: number; readonly backendInstanceGeneration: number } }) => BackendAdapter | Promise<BackendAdapter>;
}
interface CallReceipt { readonly digest: string; readonly result: Promise<unknown>; settled: boolean }
interface HostedInputBlobs {
  readonly operationId: string;
  readonly generation: number;
  readonly images: readonly BlobRef[];
  readonly originals: Map<BlobRef, Uint8Array>;
  active: boolean;
}
const READ_ONLY_HOSTED_CALLS = new Set<HostedAgentCall["kind"]>([
  "state", "turn_activity", "commands", "resources", "tools", "tree", "history", "background_output", "workflow_progress"
]);
const MAXIMUM_OBSERVATION_RECEIPTS = 64;
export class HostedAgentCleanupError extends Error {
  constructor(readonly run: HostedAgentRun) { super("Hosted Agent native cleanup could not be confirmed."); }
}
function sameBackgroundScope(expected: PiHostedBackgroundScope, value: unknown): value is PiHostedBackgroundScope {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 5) return false;
  const scope = value as PiHostedBackgroundScope;
  return scope.taskId === expected.taskId && scope.runId === expected.runId && scope.launchToken === expected.launchToken
    && scope.runnerInstanceId === expected.runnerInstanceId && scope.nativeSessionId === expected.nativeSessionId;
}

/** The provider computer owns the actual SDK process. Its reverse tool port,
 * events, interactions and Artifacts remain tied to one authenticated task. */
export class HostedAgentRun {
  readonly id: string;
  readonly exchange: HostedAgentExchange;
  readonly #options: HostedAgentRunOptions;
  readonly #speed: HostedFastMode;
  readonly #lifetime = new AbortController();
  readonly #slot: HostedAgentSlot;
  readonly #owner: HostedNativeSessionOwner;
  readonly #leaseId = randomUUID();
  readonly #storageKey: string;
  readonly #persistentReadOnly: boolean;
  readonly #derivations = new Set<string>();
  #claimed = false;
  #nativeCleaned = false;
  readonly #receipts = new Map<string, CallReceipt>();
  readonly #observations = new Map<string, CallReceipt>();
  readonly #expiredCalls = new Set<string>();
  #adapter?: BackendAdapter;
  #context?: AdapterContext;
  #binding?: NativeSessionBinding;
  #channel?: HostedAgentToolChannel;
  #artifacts?: HostedAgentArtifacts;
  #opening?: Promise<void>;
  #closing?: Promise<void>;
  #cleanup?: Promise<void>;
  #purging?: Promise<void>;
  #purgeRequested = false;
  #ready = false;
  #startupSettled = false;
  #inputOperationId?: string;
  #pendingInstructions?: { readonly value?: string };
  #shellOperationId?: string;
  readonly #inputBlobs = new AsyncLocalStorage<HostedInputBlobs>();
  readonly #visibleInputs = new Map<string, LocalApplicationInput>();
  readonly #pendingFollowUps = new Set<string>();
  #activeProvider?: string;
  #usageTurn?: HostedTurnUsage;
  #lastUsage?: UsageSnapshot;
  readonly #usageFollowUps = new Map<string, { providerId: string; modelId: string }>();
  #usageObserved = false;
  readonly #toolOwners = new Map<string, { readonly operationId: string; readonly origin: string; readonly backgroundScope?: string }>();
  readonly #backgroundOwners = new Map<string, { readonly operationId: string; readonly scope: PiHostedBackgroundScope; readonly generation: number }>();
  readonly #nativeToolOwners = new Map<string, string>();
  readonly #nativeToolOwnerWaiters = new Map<string, Set<() => void>>();
  readonly #backgroundResumes = new Map<string, string>();
  readonly #backgroundRegistrations = new Set<string>();
  #nativeHome?: string;
  #mcp?: HostedAgentNativeMcp;
  readonly #navigation: HostedAgentNavigation;
  #navigating = false;
  #idleReleaseId?: string;
  #idleReclaimSelected = false;
  #idleReclaimed = false;
  #idleReclaimFlight?: Promise<boolean>;
  #sourceBusy = false;
  readonly #activeBackground = new Set<string>();
  readonly #observedBackground = new Set<string>();
  #lastActivity: number;

  private constructor(options: HostedAgentRunOptions) {
    this.#lastActivity = (options.now ?? Date.now)();
    if (!options.runId || options.runId.length > 512 || !isAbsolute(options.root) || resolve(options.root) !== options.root
      || !["owner", "guest"].includes(options.trust) || !options.providerId || !options.modelId
      || !options.source.authorityId || !options.source.deviceId || !options.source.sessionId || !options.source.targetId
      || !options.nativeSessionId || !["create", "resume"].includes(options.start)
      || !Number.isSafeInteger(options.source.generation) || options.source.generation < 0) throw new Error("Hosted Agent identity is invalid.");
    options.assertCurrent(); options.assertModelAllowed(options.providerId, options.modelId);
    if (options.trust === "guest" && !options.modelIds.includes(options.modelId)) throw new Error("Shared Agent model is unavailable.");
    this.#options = options;
    this.#speed = new HostedFastMode(options.fastMode);
    this.#owner = { authorityId: options.source.authorityId, deviceId: options.source.deviceId, sessionId: options.source.sessionId,
      targetId: options.source.targetId, nativeSessionId: options.nativeSessionId, backendId: options.backendId, trust: options.trust,
      ...(options.providerCleanup ? { providerGrant: options.providerCleanup } : {}) };
    this.id = options.store.key(this.#owner);
    this.#storageKey = options.store.find(this.id)?.storageKey ?? this.id;
    this.#persistentReadOnly = options.store.find(this.id)?.derivation?.completedSnapshot !== undefined;
    this.#navigation = new HostedAgentNavigation(options.store, this.id, this.#leaseId);
    this.#slot = options.slots.reserve(options.source.deviceId, options.trust);
    try { this.exchange = new HostedAgentExchange({ assertCurrent: () => options.assertCurrent(), onOverflow: () => { void this.close().catch(() => {}); } }); }
    catch (error) { this.#slot.release(); throw error; }
  }
  static async create(options: HostedAgentRunOptions): Promise<HostedAgentRun> {
    const run = new HostedAgentRun(options); run.#opening = Promise.resolve().then(() => run.#start()).finally(() => { run.#startupSettled = true; });
    try { await run.#opening; return run; }
    catch (error) { if (!run.#nativeCleaned) throw new HostedAgentCleanupError(run); throw error; }
  }
  get sourceDeviceId(): string { return this.#options.source.deviceId; }
  get sourceSessionId(): string { return this.#options.source.sessionId; }
  get ready(): boolean { return this.#ready && !this.#lifetime.signal.aborted; }
  get initializing(): boolean { return !this.#startupSettled && !this.#lifetime.signal.aborted; }
  get idleReclaiming(): boolean { return this.#idleReclaimSelected; }
  get idleReclaimed(): boolean { return this.#idleReclaimed; }
  holdSourceExecution(busy: boolean): void {
    this.#options.assertCurrent();
    if (busy || this.#sourceBusy) this.#lastActivity = this.#now();
    this.#sourceBusy = busy;
  }
  #now(): number { return (this.#options.now ?? Date.now)(); }
  checkAuthority(): void { this.#assertAuthority(); }
  get workspaceRoot(): string { return join(this.#options.root, this.#storageKey, "workspace"); }
  hasNativeDerivation(operationId: string): boolean { return this.#derivations.has(operationId); }
  activeProviderTurns(backendId: string, providerId: string): number {
    return this.#options.backendId === backendId && this.#activeProvider === providerId && !this.#nativeCleaned ? 1 : 0;
  }
  readArtifact(id: string, offset: number, maximum: number): Promise<{ readonly data: string }> {
    this.#assertCurrent(); if (!this.#artifacts) throw new Error("Hosted Artifacts are unavailable."); return this.#artifacts.read(id, offset, maximum);
  }

  call(id: string, command: HostedAgentCall): Promise<unknown> {
    if (command.kind !== "idle_release_status") this.#assertCurrent(); else this.#options.assertCurrent();
    if (!id || id.length > 512 || /[\0\r\n]/u.test(id)) throw new Error("Hosted Agent call identity is invalid.");
    const serialized = JSON.stringify(command);
    if (Buffer.byteLength(serialized) > 64 * 1024 * 1024) throw new Error("Hosted Agent call exceeds its limit.");
    const digest = createHash("sha256").update(serialized).digest("hex"), existing = this.#receipts.get(id) ?? this.#observations.get(id);
    if (existing) { if (existing.digest !== digest) throw new Error("Hosted Agent call identity conflicts."); return existing.result; }
    if (this.#expiredCalls.has(id)) throw new Error("Hosted Agent call receipt expired; the native operation was not repeated.");
    const observation = READ_ONLY_HOSTED_CALLS.has(command.kind);
    const receipts = observation ? this.#observations : this.#receipts;
    // Preserve the exact pending result before calling into a native SDK. No
    // retry or uncertain-response path dispatches the same command a second time.
    if (receipts.size >= (observation ? MAXIMUM_OBSERVATION_RECEIPTS : 256)) {
      const completed = [...receipts].find(([, value]) => value.settled);
      if (!completed || !observation && this.#expiredCalls.size >= 65_536) throw new Error("Hosted Agent call receipt capacity is exhausted.");
      receipts.delete(completed[0]);
      if (!observation) this.#expiredCalls.add(completed[0]);
    }
    const input = JSON.parse(serialized) as HostedAgentCall;
    const result = Promise.resolve().then(() => this.#invokeOnce(id, digest, input)).finally(() => { const current = receipts.get(id); if (current) current.settled = true; });
    receipts.set(id, { digest, result, settled: false }); void result.catch(() => {}); return result;
  }
  close(): Promise<void> {
    return this.#closing ??= (async () => {
      this.#lifetime.abort(); this.exchange.finish(); await this.#channel?.close();
      await this.#opening?.catch(() => {}); await this.#disposeNative(); this.#ready = false;
    })().catch(error => { this.#closing = undefined; throw error; });
  }
  /** Deletion owns this exact lease after the SDK and its processes close.
   * An uncertain cleanup retains the run and quota so a later retry can finish. */
  purge(): Promise<void> {
    this.#purgeRequested = true;
    return this.#purging ??= (async () => {
      await this.close();
      if (!this.#nativeCleaned) throw new HostedAgentCleanupError(this);
      if (this.#claimed && this.#options.store.find(this.id)?.leaseId === this.#leaseId) {
        this.#navigation.clear();
        await purgeHostedAgentStorage({ root: this.#options.root, store: this.#options.store, key: this.id, leaseId: this.#leaseId });
      }
      this.#slot.release();
    })().catch(error => { this.#purging = undefined; throw error; });
  }
  /** The connection owner calls this after the final cursor was drained. */
  disposeExchange(): void { this.exchange.close(); this.#receipts.clear(); this.#observations.clear(); this.#expiredCalls.clear(); }

  async #start(): Promise<void> {
    try {
      const root = join(this.#options.root, this.#storageKey), home = join(root, "native"), workspace = join(root, "workspace");
      await mkdir(root, { recursive: true, mode: 0o700 }); await chmod(root, 0o700);
      const info = await lstat(root);
      if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root) throw new Error("Hosted Agent storage is unsafe.");
      const prior = this.#options.store.claim(this.#owner, this.#leaseId, this.#options.start); this.#claimed = true;
      // The Source may attach before native startup needs its tools, once the original task and device own this lease.
      this.#options.onCreated?.(this);
      await mkdir(home, { recursive: true, mode: 0o700 });
      this.#nativeHome = home;
      await mkdir(workspace, { recursive: true, mode: 0o700 }); this.#assertAuthority();
      const contextFiles = await materializeHostedProjectFiles({ root: workspace, files: this.#options.workspace.contextFiles ?? [],
        assertCurrent: () => this.#assertAuthority(),
        ...(this.#options.workspace.personalInstructions === undefined ? {} : { personalInstructions: this.#options.workspace.personalInstructions }) });
      this.#channel = await createHostedAgentToolChannel({ assertCurrent: () => this.#assertAuthority(), execute: (input, signal) => this.#executeTool(input, signal) });
      this.#artifacts = new HostedAgentArtifacts({ root, maximumBytes: this.#options.artifactCapacityBytes, assertCurrent: () => this.#assertAuthority(), exchange: this.exchange });
      const hosted: HostedExecution = {
        workspace: { ...this.#options.workspace, contextFiles, root: workspace,
          additionalRoots: (this.#options.workspace.additionalDirectoryIds ?? []).map(id => hostedDirectoryPath(workspace, id)) },
        channel: this.#channel, source: { sessionId: this.#options.source.sessionId, targetId: this.#options.source.targetId, generation: this.#options.source.generation },
        assertCurrent: () => this.#assertAuthority(),
        ...(this.#options.trust === "owner" ? { trust: "owner" as const } : { trust: "guest" as const, guestHome: root,
          ...(this.#options.assertBudget ? { assertModelBudget: this.#options.assertBudget } : {}),
          providerId: this.#options.providerId, modelIds: [...this.#options.modelIds] })
      };
      const pendingNavigation = this.#navigation.read();
      const retainedBinding = pendingNavigation?.sourceRetired ? pendingNavigation.binding : prior.binding;
      const currentGeneration = () => this.#context?.generation ?? retainedBinding?.generation ?? 1;
      const nativeOwner = { sessionId: `hosted-session:${this.id}`, targetId: `hosted-target:${this.#storageKey}`,
        get generation() { return currentGeneration(); }, backendInstanceGeneration: 1 };
      const declared = this.#options.localApplicationTools;
      if ((declared ? declared.tools.length > 0 : hosted.workspace.mcpEnabled) && !this.#persistentReadOnly) {
        this.#mcp = await HostedAgentNativeMcp.create({ owner: nativeOwner, signal: this.#lifetime.signal,
          assertCurrent: () => this.#assertAuthority(), localApplication: declared !== undefined,
          execute: declared ? localAgentToolExecutor(declared, this.exchange, () => this.#inputOperationId ?? this.#options.runId)
            : (request, signal) => this.exchange.tool({ operation: "mcp.request", request }, signal,
              request.kind === "catalog" || request.kind === "model_open" || request.kind === "model_poll" || request.kind === "model_close" ? this.#options.runId : this.#inputOperationId ?? this.#options.runId) });
      }
      this.#adapter = await this.#options.createAdapter({ home, trust: this.#options.trust, providerId: this.#options.providerId,
        modelIds: this.#options.modelIds, signal: this.#lifetime.signal, execution: hosted,
        ...(this.#mcp ? { sourceMcp: this.#mcp } : {}),
        readBlob: blob => this.#readInputBlob(blob),
        nativeOwner }); this.#assertAuthority();
      if (this.#adapter.id !== this.#options.backendId || this.#adapter.hostedExecutionCapabilities?.toolsOnSource !== true
        || this.#options.trust === "guest" && this.#adapter.hostedExecutionCapabilities.isolatedGuests !== true) throw new Error("This native Adapter does not support isolated hosted execution.");
      const target = { id: `hosted-target:${this.#storageKey}`, backendId: this.#adapter.id, displayName: "Hosted Agent", workspaceRoot: workspace, trusted: false, managed: true };
      this.#context = { sessionId: `hosted-session:${this.id}`, generation: retainedBinding?.generation ?? 1, backendInstanceGeneration: 1, target, hostedExecution: hosted,
        resolveModelWorkingContext: this.#windowResolver(this.#options),
        resolveModelReservePercent: selection => this.#options.resolveReserve?.(selection.providerId, this.#initialReserve(selection)),
        ...(this.#persistentReadOnly ? { runtimePolicy: "review_read_only" as const, persistentReadOnly: "side_chat" as const } : {}),
        signal: this.#lifetime.signal, operationId: this.#options.runId, modelSelection: { providerId: this.#options.providerId, modelId: this.#options.modelId },
        emit: (event, metadata) => this.#emit(event, metadata, this.#options.runId),
        requestInteraction: (interaction, options) => this.exchange.interaction(interaction,
          options?.signal ? AbortSignal.any([this.#lifetime.signal, options.signal]) : this.#lifetime.signal, this.#options.runId),
        artifactCapacityBytes: this.#options.artifactCapacityBytes,
        storeArtifact: (path, options) => this.#artifacts!.store(path, this.#lifetime.signal, options, this.#options.runId) };
      const creation: CreateNativeSessionInput = { target, providerId: this.#options.providerId, modelId: this.#options.modelId,
        ...(this.#options.name === undefined ? {} : { name: this.#options.name }),
        permissionMode: this.#options.permissionMode, fastMode: this.#speed.open(() => this.#fastAllowed(this.#options.providerId)),
        ...(this.#options.effort ? { effort: this.#options.effort } : {}) };
      if (pendingNavigation) {
        const lifecycle = this.#navigation.lifecycle(this.#context.sessionId, target);
        const owned = await this.#adapter.ownsNativeSessionDerivationLifecycle?.(lifecycle) === true;
        if (pendingNavigation.sourceRetired) {
          if (owned) {
            if (!this.#adapter.adoptNativeSessionDerivation) throw new Error("The native navigation adoption owner is unavailable.");
            await this.#adapter.adoptNativeSessionDerivation(lifecycle, this.#lifetime.signal);
          }
          this.#navigation.complete(pendingNavigation.binding);
        } else {
          if (owned) {
            if (!this.#adapter.cleanupNativeSessionDerivation) throw new Error("The native navigation cleanup owner is unavailable.");
            await this.#adapter.cleanupNativeSessionDerivation(lifecycle, this.#lifetime.signal);
          } else await this.#adapter.deleteSession(pendingNavigation.binding, { ...this.#context,
            binding: pendingNavigation.binding, generation: pendingNavigation.binding.generation });
          this.#navigation.clear();
        }
      }
      if (retainedBinding) {
        this.#context = { ...this.#context, binding: retainedBinding };
        const resumed = await this.#adapter.resumeSession(retainedBinding, this.#context); this.#assertAuthority(); this.#binding = resumed.binding;
        if (resumed.streaming) this.#activeProvider = resumed.providerId ?? this.#options.providerId;
        this.#context = { ...this.#context, binding: resumed.binding, generation: resumed.binding.generation };
        if (!this.#persistentReadOnly && (resumed.providerId !== this.#options.providerId || resumed.modelId !== this.#options.modelId)) {
          this.#options.assertModelAllowed(this.#options.providerId, this.#options.modelId);
          await this.#adapter.setModel(this.#options.providerId, this.#options.modelId, this.#context);
        }
        if (!this.#persistentReadOnly) {
          if (this.#options.effort !== undefined && resumed.effort !== this.#options.effort) await this.#adapter.setEffort(this.#options.effort, this.#context);
          const speed = this.#speed.open(() => this.#fastAllowed(this.#options.providerId));
          if (resumed.fastMode !== speed) await this.#adapter.setFastMode(speed, this.#context);
          if (resumed.permissionMode !== this.#options.permissionMode) await this.#adapter.setPermissionMode(this.#options.permissionMode, this.#context);
        } else if (resumed.permissionMode !== "ask" || resumed.fastMode !== false) throw new Error("The native Side Chat did not confirm its immutable read-only launch profile.");
      } else this.#binding = await this.#adapter.createSession(creation, this.#context);
      this.#assertAuthority(); this.#options.store.bind(this.id, this.#leaseId, this.#binding);
      this.#context = { ...this.#context, binding: this.#binding }; this.#lastActivity = this.#now(); this.#ready = true;
    } catch (error) {
      this.#lifetime.abort(); this.exchange.finish(); await this.#channel?.close();
      try { await this.#disposeNative(); } catch { throw new Error("Hosted Agent startup cleanup could not be confirmed."); }
      throw error;
    }
  }
  #assertAuthority(): void {
    this.#lifetime.signal.throwIfAborted(); this.#options.assertCurrent();
    if (this.#claimed) this.#options.store.assertLease(this.id, this.#leaseId);
    const model = this.#context?.modelSelection;
    this.#options.assertModelAllowed(model?.providerId ?? this.#options.providerId, model?.modelId ?? this.#options.modelId);
  }
  async #emit(event: EventPayload, metadata?: AdapterEventMetadata, operationId?: string): Promise<void> {
    this.#assertAuthority();
    if (operationId !== undefined && this.#pendingFollowUps.has(operationId)
      && (event.type === "run_state" && event.state === "running" || event.type === "message_complete" && event.role === "user")) {
      this.#pendingFollowUps.delete(operationId);
      this.#inputOperationId = operationId;
    }
    const usageOwner = operationId === this.#options.runId ? this.#inputOperationId ?? operationId : operationId;
    const terminal = event.type === "done" || event.type === "run_state" && ["completed", "aborted", "failed"].includes(event.state);
    if (this.#options.usage && !this.#usageTurn && event.type === "run_state" && event.state === "running" && usageOwner) {
      const selected = this.#usageFollowUps.get(usageOwner);
      if (selected) {
        this.#options.usage.begin(usageOwner, selected.modelId, this.#lastUsage, selected.providerId); this.#usageTurn = new HostedTurnUsage(usageOwner);
        this.#usageObserved = false; this.#usageFollowUps.delete(usageOwner);
      }
    }
    if (["done", "run_state", "tool_start", "tool_result", "background_task", "subagent_run", "subagent_transcript"].includes(event.type)) this.#lastActivity = this.#now();
    this.#observeBackground(event);
    if (event.type === "background_task" && this.#adapter?.getBackgroundWorkflowProgress) this.#options.store.observeBackgroundTaskBinding(this.id, this.#leaseId, event.taskId,
      event.startedAt, event.state === "running" || event.state === "waiting" || event.state === "queued");
    if (event.type === "usage" && (!this.#usageTurn || usageOwner === this.#usageTurn.id)) {
      this.#lastUsage = event.usage; this.#usageObserved = true;
    }
    if (this.#usageTurn && usageOwner === this.#usageTurn.id) {
      this.#usageTurn.observe(event, metadata);
      if (terminal) {
        this.#options.usage?.finish(this.#usageTurn.id, this.#usageTurn.result(this.#usageObserved ? this.#lastUsage : undefined));
        this.#usageTurn = undefined;
      }
    }
    if (terminal && (this.#inputOperationId === undefined || usageOwner === this.#inputOperationId)) this.#activeProvider = undefined;
    else if (event.type === "run_state" && ["running", "waiting", "retrying", "dispatch_unknown"].includes(event.state)) this.#activeProvider = this.#context?.modelSelection?.providerId ?? this.#options.providerId;
    if (event.type === "native_session_changed") {
      const binding: NativeSessionBinding = { opaqueRef: event.opaqueRef,
        ...(event.nativeSessionId === undefined ? {} : { nativeSessionId: event.nativeSessionId }),
        generation: this.#context?.generation ?? 1 };
      // The native SDK can switch its active persistence independently of a
      // product control response. Adopt that exact reference before publishing
      // the event so a restart cannot resume the previous context instead.
      this.#options.store.bind(this.id, this.#leaseId, binding); this.#binding = binding;
      if (this.#context) this.#context = { ...this.#context, binding };
    }
    // Some native SDK subscriptions retain the creation context. Once a turn
    // is dispatched, its foreground events still belong to that original
    // input operation so the Source can settle its exact queue item.
    let owner = usageOwner;
    if (event.type === "tool_start" && event.name === "subagent" && owner) {
      const previous = this.#nativeToolOwners.get(event.callId);
      if (previous !== undefined && previous !== owner) throw new Error("The original native tool owner conflicts.");
      if (this.#nativeToolOwners.size >= 256 && previous === undefined) throw new Error("The original native tool capacity is unavailable.");
      this.#nativeToolOwners.set(event.callId, owner);
      for (const wake of this.#nativeToolOwnerWaiters.get(event.callId) ?? []) wake();
    }
    const backgroundId = event.type === "background_task" ? event.taskId : event.type === "subagent_run" ? event.run.id
      : event.type === "subagent_transcript" ? event.subagentRunId : undefined;
    if (backgroundId !== undefined) owner = this.#backgroundOwners.get(backgroundId)?.operationId ?? owner;
    if (event.type === "subagent_run" && ["completed", "failed", "stopped"].includes(event.run.state)) {
      const scopeId = this.#backgroundOwners.get(event.run.id)?.scope.runId;
      if (scopeId !== undefined && event.run.providerRunIds[0] === scopeId) this.#retireBackgroundTools(scopeId);
    }
    this.exchange.emit(event, metadata, owner);
    if (event.type === "message_complete") {
      if (owner) this.#visibleInputs.get(owner)?.accept();
      this.#options.localApplicationMessage?.(this.#options.runId, event, owner);
    }
    if (terminal && usageOwner !== undefined) {
      this.#pendingFollowUps.delete(usageOwner);
      this.#usageFollowUps.delete(usageOwner);
      if (event.type === "done" && usageOwner === this.#inputOperationId) this.#inputOperationId = undefined;
    }
    if (event.type === "tool_result" && event.name === "subagent") this.#nativeToolOwners.delete(event.callId);
  }
  #retireBackgroundTools(scopeId: string): void {
    for (const [callId, owner] of this.#toolOwners) if (owner.backgroundScope === scopeId) this.#toolOwners.delete(callId);
  }
  async #nativeToolOwner(callId: string, signal: AbortSignal): Promise<string> {
    const current = this.#nativeToolOwners.get(callId);
    if (current !== undefined) return current;
    // The private HTTP registration can arrive before stdout's exact tool_start.
    // Wait for that event; never substitute a later foreground input.
    await new Promise<void>((resolveOwner, rejectOwner) => {
      const waiters = this.#nativeToolOwnerWaiters.get(callId) ?? new Set<() => void>();
      const finish = () => { signal.removeEventListener("abort", aborted); waiters.delete(finish); if (!waiters.size) this.#nativeToolOwnerWaiters.delete(callId); resolveOwner(); };
      const aborted = () => { waiters.delete(finish); if (!waiters.size) this.#nativeToolOwnerWaiters.delete(callId); rejectOwner(new Error("The original native tool owner is unavailable.")); };
      waiters.add(finish); this.#nativeToolOwnerWaiters.set(callId, waiters); signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) aborted();
    });
    const owner = this.#nativeToolOwners.get(callId);
    if (!owner) throw new Error("The original native tool owner is unavailable.");
    return owner;
  }
  async #registerBackground(scope: PiHostedBackgroundScope, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!scope || typeof scope.taskId !== "string" || !scope.taskId || scope.taskId.length > 256
      || this.#backgroundRegistrations.has(scope.taskId) || this.#backgroundRegistrations.size >= 256) throw new Error("Hosted child registration is already in progress or invalid.");
    this.#backgroundRegistrations.add(scope.taskId);
    try { return await this.#registerBackgroundOnce(scope, AbortSignal.any([signal, AbortSignal.timeout(5_000)])); }
    finally { this.#backgroundRegistrations.delete(scope.taskId); }
  }
  async #registerBackgroundOnce(scope: PiHostedBackgroundScope, signal: AbortSignal): Promise<Record<string, unknown>> {
    this.#assertCurrent();
    if (this.#options.backendId !== "pi" || !this.#nativeHome) throw new Error("Hosted child execution is unavailable.");
    const generation = this.#context!.generation;
    const previous = scope && this.#backgroundOwners.get(scope.taskId);
    if (previous && sameBackgroundScope(previous.scope, scope) && previous.generation === generation) return { registered: true };
    const metadata = await assertManagedSubagentHostedToolScope({ root: managedSubagentRunRoot(this.#nativeHome),
      productSessionId: this.#context!.sessionId, productGeneration: generation, scope, reserved: true });
    this.#assertCurrent(); signal.throwIfAborted();
    const resuming = this.#backgroundResumes.get(scope.taskId);
    if (previous && (!resuming || previous.generation !== generation || previous.scope.nativeSessionId !== scope.nativeSessionId
      || previous.scope.runId === scope.runId)) throw new Error("The original background task cannot be replaced by this runner.");
    if (!previous && this.#backgroundOwners.size >= 65_536) throw new Error("The original background task capacity is unavailable.");
    const operationId = previous?.operationId ?? (metadata.parentTaskId === undefined ? undefined : await this.#nativeToolOwner(metadata.parentTaskId, signal));
    if (!operationId) throw new Error("The original background task owner is unavailable.");
    this.#assertCurrent(); signal.throwIfAborted();
    if (this.#context!.generation !== generation || this.#backgroundOwners.get(scope.taskId) !== previous) throw new Error("The original background task owner changed.");
    const registered = { operationId, scope: { ...scope }, generation };
    this.#backgroundOwners.set(scope.taskId, registered);
    if (previous) this.#retireBackgroundTools(previous.scope.runId);
    // A lost registration reply cannot reassign later failure observations to
    // another input. The native launcher has not spawned yet and records its
    // exact physical manifest as failed; observation owns terminal cleanup.
    const result = await this.exchange.tool({ operation: "background.register", ...metadata, scopeId: scope.runId, originalOperationId: operationId }, signal, resuming ?? operationId);
    if (result.registered !== true) throw new Error("The original background task registration was rejected.");
    return { registered: true };
  }
  async #executeTool(value: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (this.#options.localApplicationTools?.policy === "client-only"
      || this.#options.localApplication && !this.#options.workspace.mcpEnabled) throw new Error("This task allows only the application's declared tools.");
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Hosted tool ownership is invalid.");
    const { origin, backgroundScope, ...input } = value as Record<string, unknown>;
    if (origin !== "agent" && origin !== "user_shell" || typeof input.callId !== "string") throw new Error("Hosted tool ownership is invalid.");
    if (input.operation === "background.register") {
      if (origin !== "agent" || backgroundScope !== undefined || input.format !== 1
        || !input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)
        || input.callId !== "background-" + (input.payload as PiHostedBackgroundScope).runId
        || input.requestId !== input.callId + ":1" || Object.keys(input).length !== 5) throw new Error("Hosted child registration is invalid.");
      return this.#registerBackground(input.payload as PiHostedBackgroundScope, signal);
    }
    if (input.operation === "tool.end" && backgroundScope && typeof backgroundScope === "object") {
      const scope = backgroundScope as PiHostedBackgroundScope, owner = this.#toolOwners.get(input.callId), scopeId = scope.runId;
      const current = this.#backgroundOwners.get(scope.taskId);
      if (owner?.origin === origin && owner.backgroundScope === scopeId && current && sameBackgroundScope(current.scope, scope)) {
        try { return await this.exchange.tool({ ...input, backgroundScope: scopeId }, signal, owner.operationId); }
        finally { this.#toolOwners.delete(input.callId); }
      }
    }
    let background: { readonly operationId: string; readonly scope: PiHostedBackgroundScope; readonly generation: number } | undefined;
    if (backgroundScope !== undefined) {
      const scope = backgroundScope as PiHostedBackgroundScope;
      background = scope && this.#backgroundOwners.get(scope.taskId);
      if (origin !== "agent" || !background || background.generation !== this.#context?.generation
        || !sameBackgroundScope(background.scope, scope) || !this.#nativeHome) throw new Error("The native background runner was retired.");
      await assertManagedSubagentHostedToolScope({ root: managedSubagentRunRoot(this.#nativeHome), productSessionId: this.#context!.sessionId,
        productGeneration: background.generation, scope });
      this.#assertCurrent(); signal.throwIfAborted();
      if (this.#backgroundOwners.get(scope.taskId) !== background) throw new Error("The native background runner was retired.");
    }
    if (input.operation === "codex.exec_server") {
      if (origin !== "agent" || background !== undefined) throw new Error("Hosted native execution ownership is invalid.");
      return this.exchange.tool(input, signal, this.#inputOperationId ?? this.#options.runId);
    }
    let owner = this.#toolOwners.get(input.callId);
    if (input.operation === "tool.begin") {
      const operationId = background?.operationId ?? (origin === "user_shell" ? this.#shellOperationId : this.#inputOperationId);
      if (!operationId || owner || this.#toolOwners.size >= 256) throw new Error("Hosted tool has no current native owner.");
      owner = { operationId, origin, ...(background === undefined ? {} : { backgroundScope: background.scope.runId }) }; this.#toolOwners.set(input.callId, owner);
    }
    if (!owner || owner.origin !== origin || owner.backgroundScope !== background?.scope.runId) throw new Error("Hosted tool has no current native owner.");
    try { return await this.exchange.tool({ ...input, ...(background === undefined ? {} : { backgroundScope: background.scope.runId }) }, signal, owner.operationId); }
    catch (error) { if (input.operation === "tool.begin") this.#toolOwners.delete(input.callId); throw error; }
    finally { if (input.operation === "tool.end") this.#toolOwners.delete(input.callId); }
  }
  async #readInputBlob(blob: BlobRef): Promise<Uint8Array> {
    const input = this.#inputBlobs.getStore();
    const expected = input?.images.find(candidate => candidate.id === blob.id && candidate.sha256 === blob.sha256 && candidate.byteLength === blob.byteLength && candidate.mimeType === blob.mimeType);
    if (!input || !expected || !Number.isSafeInteger(blob.byteLength) || blob.byteLength < 0 || blob.byteLength > this.#options.artifactCapacityBytes) throw new Error("The native input image is outside this dispatch.");
    const assertInputCurrent = () => {
      this.#assertCurrent();
      if (!input.active || this.#context?.generation !== input.generation) throw new Error("The original native image dispatch expired.");
    };
    assertInputCurrent();
    return input.originals.get(expected) ?? this.#fetchInputBlob(input, expected, assertInputCurrent);
  }
  async #fetchInputBlob(input: HostedInputBlobs, blob: BlobRef, assertInputCurrent: () => void): Promise<Uint8Array> {
    const parts: Buffer[] = []; let received = 0;
    while (received < blob.byteLength) {
      const maximum = Math.min(1024 * 1024, blob.byteLength - received);
      const result = await this.exchange.tool({ operation: "input.blob", blob, offset: received, maximum }, this.#lifetime.signal, input.operationId);
      assertInputCurrent();
      if (!result || typeof result.data !== "string" || result.data.length > Math.ceil(maximum / 3) * 4) throw new Error("The Source input image is invalid.");
      const bytes = Buffer.from(result.data, "base64");
      if (!bytes.length || bytes.length > maximum || bytes.toString("base64") !== result.data) throw new Error("The Source input image is invalid.");
      parts.push(bytes); received += bytes.length;
    }
    const bytes = Buffer.concat(parts);
    if (received !== blob.byteLength || createHash("sha256").update(bytes).digest("hex") !== blob.sha256) throw new Error("The Source input image failed integrity validation.");
    return bytes;
  }
  #initialReserve(selection: { providerId: string; modelId: string }): number | undefined {
    return selection.providerId === this.#options.providerId && selection.modelId === this.#options.modelId
      ? this.#options.controllerReservePercent : undefined;
  }
  #windowResolver(route: HostedWorkingContext): AdapterContext["resolveModelWorkingContext"] {
    const { providerId, modelId, workingContextTokens } = route;
    if (workingContextTokens === undefined) return undefined;
    const settle = this.#options.settleWorkingContext;
    if (!settle || this.#options.localApplication || this.#options.localApplicationTools) throw new Error("The shared context window is unavailable.");
    this.#options.assertModelAllowed(providerId, modelId);
    const tokens = settle({ providerId, modelId, workingContextTokens });
    return selected => selected.providerId === providerId && selected.modelId === modelId ? tokens : undefined;
  }
  #operationContext(id: string): AdapterContext {
    return { ...this.#context!, operationId: id,
      emit: (event, metadata) => this.#emit(event, metadata, id),
      requestInteraction: (interaction, options) => this.exchange.interaction(interaction,
        options?.signal ? AbortSignal.any([this.#lifetime.signal, options.signal]) : this.#lifetime.signal, id),
      storeArtifact: (path, options) => this.#artifacts!.store(path, this.#lifetime.signal, options, id) };
  }
  #assertCurrent(): void { this.#assertAuthority(); if (!this.#ready || !this.#adapter || !this.#context || !this.#binding) throw new Error("Hosted Agent runtime is not active."); }
  #disposeNative(): Promise<void> {
    return this.#cleanup ??= (async () => {
      await this.#adapter?.dispose(); await this.#mcp?.close(); await this.#artifacts?.close(); this.#toolOwners.clear(); this.#backgroundOwners.clear(); this.#nativeToolOwners.clear(); this.#nativeCleaned = true; this.#activeProvider = undefined;
      this.#inputOperationId = undefined;
      this.#pendingFollowUps.clear();
      this.#usageFollowUps.clear();
      this.#inputBlobs.disable();
      try { if (this.#claimed && this.#options.store.find(this.id)?.leaseId === this.#leaseId) this.#options.store.close(this.id, this.#leaseId); }
      finally { if (!this.#purgeRequested) this.#slot.release(); }
    })().catch(error => { this.#cleanup = undefined; throw error; });
  }
  async #invokeOnce(id: string, digest: string, command: HostedAgentCall): Promise<unknown> {
    if (command.kind === "idle_release_status") return this.#idleReleaseStatus(command.releaseCallId);
    this.#assertCurrent();
    if (READ_ONLY_HOSTED_CALLS.has(command.kind) || command.kind === "dispatch_during_compaction"
      || command.kind === "application_instructions") return this.#invoke(id, command);
    const prior = this.#options.store.call(this.id, id);
    if (prior) {
      if (prior.digest !== digest) throw new Error("Hosted Agent durable call identity conflicts.");
      if (prior.state === "completed") return JSON.parse(prior.resultJson!);
      throw new Error(prior.state === "pending" ? "The prior native outcome is unknown; the operation was not repeated." : "The prior native operation failed and was not repeated.");
    }
    this.#options.store.claimCall(this.id, this.#leaseId, id, digest);
    if (command.kind !== "idle_release") this.#lastActivity = this.#now();
    let result: unknown;
    try { result = await this.#invoke(id, command); }
    catch (error) {
      try { this.#options.store.finishCall(this.id, this.#leaseId, id, digest, { ok: false }); } catch { /* A pending receipt remains outcome-unknown. */ }
      throw error;
    }
    // A commit failure leaves the durable pending receipt intact. Retrying that
    // ID must not repeat a native effect whose response could have been lost.
    this.#options.store.finishCall(this.id, this.#leaseId, id, digest, { ok: true, value: result });
    if (command.kind === "idle_release" && result === true) this.exchange.finish();
    return result;
  }
  async #invoke(id: string, command: HostedAgentCall): Promise<unknown> {
    this.#assertCurrent();
    if (this.#navigating) throw new Error("Native history navigation is in progress.");
    const adapter = this.#adapter!, observation = READ_ONLY_HOSTED_CALLS.has(command.kind) || command.kind === "dispatch_during_compaction";
    let context = this.#operationContext(observation ? this.#options.runId : id);
    if (usesHostedModel(command)) {
      const selected = command.kind === "set_model" ? command : context.modelSelection!;
      if (command.kind === "set_model") this.#options.assertModelAllowed(selected.providerId, selected.modelId);
      this.#options.assertBudget?.(selected.modelId, selected.providerId);
    }
    switch (command.kind) {
      case "derive": return this.#derive(id, command, context);
      case "derivation_lifecycle": throw new Error("Native derivation lifecycle requires the authenticated service owner.");
      case "idle_release": return this.#releaseIdle(id, command.idleMinutes, context);
      case "idle_release_status": return this.#idleReleaseStatus(command.releaseCallId);
      case "state": return adapter.inspectSession(this.#binding!, context);
      case "turn_activity": return await adapter.readLiveTurnRunning?.(this.#binding!, context) ?? null;
      case "application_instructions": {
        if (!this.#options.localApplication && !this.#options.localApplicationTools || this.#persistentReadOnly) {
          throw new Error("Session instructions require the original application run.");
        }
        this.#pendingInstructions = command.instructions === undefined ? {} : { value: command.instructions };
        return null;
      }
      case "send": {
        if (command.workingContext) {
          const route = command.workingContext;
          if (route.providerId !== context.modelSelection?.providerId || route.modelId !== context.modelSelection.modelId) {
            throw new Error("The shared model changed before dispatch.");
          }
          context = { ...context, resolveModelWorkingContext: this.#windowResolver(route) };
        }
        const application = this.#options.localApplication || this.#options.localApplicationTools;
        if (application && command.input.disposition === "steer" && (!this.#inputOperationId || !this.#activeProvider)) {
          throw new Error("There is no active application turn to steer.");
        }
        if (this.#pendingInstructions && command.input.disposition === "prompt") {
          await this.#applyInstructions(this.#pendingInstructions);
          return this.#send(id, command, { ...this.#operationContext(id), resolveModelWorkingContext: context.resolveModelWorkingContext });
        }
        return this.#send(id, command, context);
      }
      case "abort": await adapter.abort(context); return null;
      case "delete": await adapter.deleteSession(this.#binding!, context); return null;
      case "set_model": {
        const resolveModelWorkingContext = this.#windowResolver(command);
        const model = await adapter.setModel(command.providerId, command.modelId, { ...context, resolveModelWorkingContext }); this.#assertCurrent();
        this.#context = { ...this.#context!, resolveModelWorkingContext, modelSelection: { providerId: command.providerId, modelId: command.modelId } }; return model;
      }
      case "refresh_working_context": {
        if (this.#persistentReadOnly || this.#activeProvider || this.#inputOperationId || !adapter.refreshModelWorkingContext
          || !this.#options.settleWorkingContext || this.#options.localApplicationTools || this.#options.localApplication
          || command.providerId !== context.modelSelection?.providerId || command.modelId !== context.modelSelection.modelId) {
          throw new Error("The original shared model is unavailable for a context window change.");
        }
        const original = this.#context;
        const resolveModelWorkingContext = this.#windowResolver(command);
        this.#options.assertModelAllowed(command.providerId, command.modelId);
        await adapter.refreshModelWorkingContext({ ...context, resolveModelWorkingContext });
        this.#assertCurrent();
        this.#options.assertModelAllowed(command.providerId, command.modelId);
        if (this.#context !== original) throw new Error("The active shared task changed.");
        this.#context = { ...this.#context!, resolveModelWorkingContext };
        return null;
      }
      case "set_effort": {
        if ((this.#options.localApplication || this.#options.localApplicationTools)
          && (this.#activeProvider || this.#inputOperationId || !this.#options.applicationEfforts?.().includes(command.effort))) {
          throw new Error("The requested effort is unavailable for this application session.");
        }
        await adapter.setEffort(command.effort, context);
        return null;
      }
      case "set_fast": {
        if (this.#activeProvider || this.#inputOperationId) throw new Error("Cannot change Fast Mode during a native turn.");
        await this.#speed.sync(() => this.#fastAllowed(context.modelSelection!.providerId), value => adapter.setFastMode(value, context), command.enabled);
        this.#assertCurrent();
        return null;
      }
      case "set_permission": await adapter.setPermissionMode(command.mode, context); return null;
      case "set_plan": await adapter.setPlanMode(command.enabled, context); return null;
      case "set_name": await adapter.setName(command.name, context); return null;
      case "set_auto_compaction": await adapter.setAutoCompaction(command.enabled, context); return null;
      case "set_auto_retry": await adapter.setAutoRetry(command.enabled, context); return null;
      case "abort_retry": await adapter.abortRetry(context); return null;
      case "compact": return adapter.compact(command.instructions, context);
      case "commands": return adapter.getCommands(context);
      case "resources": return adapter.getResources(context);
      case "tree": return adapter.getTree(context);
      case "tools": if (!adapter.getRuntimeTools) throw new Error("Hosted runtime tool catalog is unsupported."); return adapter.getRuntimeTools(context);
      case "history": if (!adapter.getNativeHistoryProjection) throw new Error("Hosted native history is unsupported."); return adapter.getNativeHistoryProjection(context);
      case "dispatch_during_compaction": return await adapter.dispatchDuringCompaction?.(command.input, context) ?? null;
      case "navigate": return this.#navigate(id, command, context);
      case "shell": {
        if (!adapter.executeUserShell || this.#shellOperationId) throw new Error("Hosted user shell is unavailable.");
        this.#shellOperationId = id;
        try { return await adapter.executeUserShell(command.input, context); }
        finally { if (this.#shellOperationId === id) this.#shellOperationId = undefined; }
      }
      case "abort_shell": if (!adapter.abortUserShell) throw new Error("Hosted user shell is unsupported."); await adapter.abortUserShell(context); return null;
      case "control_subagent": {
        if (!adapter.controlSubagent) throw new Error("Hosted child control is unsupported.");
        if (command.input.action !== "resume") { await adapter.controlSubagent(command.input, context); return null; }
        if (this.#backgroundResumes.has(command.input.runId)) throw new Error("Hosted child resume is already in progress.");
        this.#backgroundResumes.set(command.input.runId, id);
        try { await adapter.controlSubagent(command.input, context); return null; }
        finally { this.#backgroundResumes.delete(command.input.runId); }
      }
      case "cancel_background": if (!adapter.cancelBackgroundTask) throw new Error("Hosted background task cancellation is unsupported."); await adapter.cancelBackgroundTask(context, command.taskId); return null;
      case "background_output": if (!adapter.getBackgroundTaskOutput) throw new Error("Hosted background task output is unsupported."); return adapter.getBackgroundTaskOutput(context, command.taskId, command.maximumBytes);
      case "close_status": case "workflow_progress": case "engine_account_state": throw new Error("This observation requires its native owner read port.");
    }
  }
  async #derive(id: string, command: Extract<HostedAgentCall, { kind: "derive" }>, context: AdapterContext): Promise<{ readonly editorText?: string }> {
    if (command.sessionId === this.#owner.sessionId || command.targetId !== this.#owner.targetId
      || command.nativeSessionId === this.#owner.nativeSessionId || command.derivationKind === "fork" && !command.entryId
      || command.derivationKind === "clone" && command.entryId !== undefined
      || command.completedSnapshot && (command.derivationKind !== "fork" || command.completedSnapshot.nativeBoundaryId !== command.entryId)) throw new Error("The native derivation child authority is invalid.");
    const adapter = this.#adapter!, descriptor = await adapter.describe(); this.#assertCurrent();
    if (descriptor.capabilities.get(command.completedSnapshot ? "session.side_chat" : `session.${command.derivationKind}`)?.supported !== true) {
      throw new Error("The native source does not support this derivation.");
    }
    if (!command.completedSnapshot && this.#idleBusy(id)) throw new Error("The native source is busy and cannot derive its history.");
    const sourceBinding = this.#binding!, owner: HostedNativeSessionOwner = { ...this.#owner, sessionId: command.sessionId,
      targetId: command.targetId, nativeSessionId: command.nativeSessionId };
    const record = this.#options.store.prepareDerivation(this.id, this.#leaseId, owner, { operationId: id, kind: command.derivationKind,
      providerId: context.modelSelection!.providerId, modelId: context.modelSelection!.modelId,
      ...(command.completedSnapshot ? { completedSnapshot: command.completedSnapshot } : {}) });
    const lifecycle: NativeSessionDerivationLifecycle = { operationId: id, kind: command.derivationKind,
      sourceSessionId: context.sessionId, sourceBinding, sessionId: `hosted-session:${record.key}`, sourceTarget: context.target, target: context.target };
    this.#derivations.add(id);
    try {
      const derivation = { sessionId: lifecycle.sessionId, target: context.target,
        ...(command.completedSnapshot ? { completedSnapshot: command.completedSnapshot } : {}),
        recordBinding: (binding: NativeSessionBinding) => { this.#options.store.updateDerivation(record.key, record.leaseId, {}, binding); } };
      const result = command.derivationKind === "fork" ? await adapter.fork(command.entryId!, context, derivation)
        : { binding: await adapter.clone(context, derivation) };
      this.#assertCurrent();
      const recorded = this.#options.store.assertLease(record.key, record.leaseId);
      if (!recorded.binding || recorded.binding.opaqueRef !== result.binding.opaqueRef
        || recorded.binding.nativeSessionId !== result.binding.nativeSessionId
        || recorded.binding.generation !== result.binding.generation) throw new Error("The native derivation did not register its exact child binding.");
      if (await adapter.ownsNativeSessionDerivationLifecycle?.(lifecycle) === true) {
        if (!adapter.adoptNativeSessionDerivation) throw new Error("The native derivation adopter is unavailable.");
        await adapter.adoptNativeSessionDerivation({ ...lifecycle, binding: result.binding }, this.#lifetime.signal); this.#assertCurrent();
      }
      const settled = this.#options.store.updateDerivation(record.key, record.leaseId, { state: "settled", nativeAdopted: true });
      if (settled.derivation!.cleanupRequested) throw new Error("The original native derivation was cancelled before adoption.");
      return "editorText" in result && typeof result.editorText === "string" ? { editorText: result.editorText } : {};
    } catch (error) {
      this.#options.store.updateDerivation(record.key, record.leaseId, { state: "unknown" }); throw error;
    } finally { this.#derivations.delete(id); }
  }
  #observeBackground(event: EventPayload, historical = false): void {
    const id = event.type === "background_task" ? `task:${event.taskId}` : event.type === "subagent_run" ? `child:${event.run.id}` : undefined;
    const state = event.type === "background_task" ? event.state : event.type === "subagent_run" ? event.run.state : undefined;
    if (id === undefined || state === undefined) return;
    if (historical && this.#observedBackground.has(id)) return;
    if (!historical) this.#observedBackground.add(id);
    if (["completed", "failed", "stopped", "cancelled", "aborted"].includes(state)) this.#activeBackground.delete(id);
    else this.#activeBackground.add(id);
  }
  #idleBusy(id: string): boolean {
    return this.#sourceBusy || !!this.#activeProvider || !!this.#shellOperationId || this.#navigating || this.#toolOwners.size > 0
      || this.#backgroundRegistrations.size > 0 || this.#backgroundResumes.size > 0 || this.#activeBackground.size > 0
      || this.exchange.pendingRequests > 0
      || [...this.#receipts, ...this.#observations].some(([call, receipt]) => call !== id && !receipt.settled);
  }
  async #releaseIdle(id: string, idleMinutes: number, context: AdapterContext): Promise<boolean> {
    if (!Number.isSafeInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 120) throw new Error("Native idle release threshold is invalid.");
    if (this.#idleBusy(id)) return false;
    if (this.#adapter!.getNativeHistoryProjection && !this.#persistentReadOnly) {
      const history = await this.#adapter!.getNativeHistoryProjection(context);
      for (const event of history.events) this.#observeBackground(event.payload, true);
      this.#assertCurrent();
    }
    const state = await this.#adapter!.inspectSession(this.#binding!, context); this.#assertCurrent();
    if (state.streaming || state.compacting || state.pendingMessages > 0 || this.#idleBusy(id) || this.#now() - this.#lastActivity < idleMinutes * 60_000) return false;
    // Fence dispatch synchronously before any process cleanup awaits. A lost
    // response is reconciled through this exact release identity, never a new run.
    this.#idleReleaseId = id; this.#ready = false;
    await this.#channel?.close(); await this.#disposeNative(); return true;
  }
  /** Provider-owned reclamation is independent of controller pool pressure.
   * Once selected, only this exact native owner's cleanup may be retried. */
  reclaimIdle(minutes: number): Promise<boolean> {
    return this.#idleReclaimFlight ??= this.#reclaimIdle(minutes).finally(() => { this.#idleReclaimFlight = undefined; });
  }
  async #reclaimIdle(minutes: number): Promise<boolean> {
    if (this.#idleReclaimed) return true;
    if (!this.#idleReclaimSelected) {
      if (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > 1440) throw new Error("Provider idle reclamation threshold is invalid.");
      if (!minutes || !this.ready) return false;
      this.#assertCurrent();
      if (this.#sourceBusy || this.#idleBusy("") || this.#navigation.read()) { this.#lastActivity = this.#now(); return false; }
      const context = this.#operationContext(this.#options.runId);
      if (this.#adapter!.getNativeHistoryProjection && !this.#persistentReadOnly) {
        const history = await this.#adapter!.getNativeHistoryProjection(context);
        for (const event of history.events) this.#observeBackground(event.payload, true);
        this.#assertCurrent();
      }
      const state = await this.#adapter!.inspectSession(this.#binding!, context); this.#assertCurrent();
      if (state.streaming || state.compacting || state.pendingMessages > 0 || this.#sourceBusy || this.#idleBusy("") || this.#navigation.read()) {
        this.#lastActivity = this.#now(); return false;
      }
      if (this.#now() - this.#lastActivity < minutes * 60_000) return false;
      // No await between the last busy check and fencing all new native calls.
      this.#idleReclaimSelected = true; this.#ready = false;
    }
    this.#options.assertCurrent();
    await this.#channel?.close(); await this.#disposeNative();
    this.#idleReclaimed = true; this.exchange.finish(); return true;
  }
  async #idleReleaseStatus(id: string): Promise<"busy" | "released" | "unknown"> {
    this.#options.assertCurrent();
    if (this.#idleReleaseId === id) {
      await this.#channel?.close(); await this.#disposeNative(); this.exchange.finish(); return "released";
    }
    const receipt = this.#options.store.call(this.id, id);
    if (receipt?.state === "completed" && receipt.resultJson === "false") return "busy";
    return "unknown";
  }
  async #applyInstructions(pending: { readonly value?: string }): Promise<void> {
    if (this.#inputOperationId || this.#activeProvider || this.#pendingFollowUps.size) throw new Error("The native turn is still active.");
    const adapter = this.#adapter!, binding = this.#binding!, context = this.#context!;
    const execution = context.hostedExecution!;
    const { personalInstructions: _prior, ...workspace } = execution.workspace;
    const updated = { ...execution, workspace: { ...workspace, ...(pending.value === undefined ? {} : { personalInstructions: pending.value }) } };
    const selection = context.modelSelection!;
    this.#options.assertModelAllowed(selection.providerId, selection.modelId);
    this.#navigating = true;
    let closing = false;
    try {
      const state = await adapter.inspectSession(binding, context);
      this.#assertCurrent();
      if (state.streaming || state.compacting || state.pendingMessages || this.#binding !== binding || this.#activeProvider) throw new Error("The application context is busy.");
      closing = true;
      await adapter.closeSession(binding, context);
      this.#assertCurrent();
      const next = { ...context, hostedExecution: updated };
      const resumed = await adapter.resumeSession(binding, next);
      this.#assertCurrent();
      if (resumed.binding.nativeSessionId !== binding.nativeSessionId || resumed.binding.opaqueRef !== binding.opaqueRef
        || resumed.binding.generation !== binding.generation || resumed.streaming || resumed.providerId !== selection.providerId
        || resumed.modelId !== selection.modelId || resumed.permissionMode !== "ask") throw new Error("The original application context was not confirmed.");
      if (state.effort && state.effort !== resumed.effort) await adapter.setEffort(state.effort, next);
      const speed = this.#speed.open(() => this.#fastAllowed(selection.providerId));
      if (speed !== resumed.fastMode) await adapter.setFastMode(speed, next);
      this.#assertCurrent();
      this.#context = next;
      this.#pendingInstructions = undefined;
    } catch (error) {
      if (closing) this.#ready = false;
      throw error;
    } finally { this.#navigating = false; }
  }
  #fastAllowed(providerId: string): boolean {
    return this.#options.allowFast?.(providerId) !== false;
  }
  async #send(id: string, command: Extract<HostedAgentCall, { kind: "send" }>, context: AdapterContext): Promise<null> {
    const adapter = this.#adapter!, selection = context.modelSelection!;
    const controller = command.controllerReservePercent ?? this.#initialReserve(selection);
    context = { ...context, resolveModelReservePercent: current => this.#options.resolveReserve?.(current.providerId, controller) };
    const disposition = command.input.disposition;
    const clientOnly = this.#options.localApplicationTools?.policy === "client-only"
      || this.#options.localApplication && !this.#options.workspace.mcpEnabled;
    // Keep application text out of native slash-command dispatch. Offsets
    // stay relative to the exact string seen by the adapter.
    const prompt = clientOnly && command.input.text.startsWith("/") ? {
      ...command.input, text: " " + command.input.text,
      ...(command.input.mentionRanges ? { mentionRanges: command.input.mentionRanges.map(row => ({ ...row, start: row.start + 1, end: row.end + 1 })) } : {}),
      ...(command.input.pastedTextRanges ? { pastedTextRanges: command.input.pastedTextRanges.map(row => ({ ...row, start: row.start + 1, end: row.end + 1 })) } : {})
    } : command.input;
    const assertDispatchCurrent = () => {
      this.#assertCurrent();
      if (this.#context?.generation !== context.generation || this.#navigating || this.#context.modelSelection?.providerId !== selection.providerId
        || this.#context.modelSelection.modelId !== selection.modelId) throw new Error("The original native input owner changed.");
      if (disposition === "prompt" && (this.#inputOperationId || this.#activeProvider)) throw new Error("A native input is still active.");
      this.#options.assertModelAllowed(selection.providerId, selection.modelId);
      this.#options.assertBudget?.(selection.modelId, selection.providerId);
    };
    if (command.durableFence && !adapter.sendWithDurableNativeDispatchFence) throw new Error("Hosted native dispatch fencing is unsupported.");
    assertDispatchCurrent();
    const checkReserve = await this.#options.readReserve?.(selection, controller, context.signal);
    assertDispatchCurrent(); checkReserve?.();
    const allowFast = () => this.#fastAllowed(selection.providerId);
    if (disposition === "prompt") {
      await this.#speed.sync(allowFast, speed => adapter.setFastMode(speed, context));
      assertDispatchCurrent(); checkReserve?.();
    }
    if (disposition !== "steer") this.#speed.assertCurrent(allowFast);
    if (this.#options.usage && !this.#usageTurn && !this.#activeProvider && disposition === "prompt") {
      const state = await adapter.inspectSession(this.#binding!, context);
      assertDispatchCurrent(); checkReserve?.();
      if (!state.streaming && !state.compacting && state.pendingMessages === 0) {
        this.#lastUsage = state.usage;
        this.#usageObserved = false;
        this.#options.usage.begin(id, selection.modelId, state.usage, selection.providerId);
        this.#usageTurn = new HostedTurnUsage(id);
      }
    }
    if (disposition === "prompt") {
      this.#inputOperationId = id;
      this.#activeProvider = selection.providerId;
    } else if (disposition === "follow_up") {
      if (this.#pendingFollowUps.size >= 256) throw new Error("Hosted queued input capacity is exhausted.");
      this.#pendingFollowUps.add(id);
      if (this.#options.usage) this.#usageFollowUps.set(id, { providerId: selection.providerId, modelId: selection.modelId });
    }
    const blobs: HostedInputBlobs = { operationId: id, generation: context.generation, active: true,
      images: command.input.images.map(image => ({ ...image.blob })), originals: new Map() };
    try {
      // Only a new, admitted local call can request a visible copy. Replays
      // return the original receipt without re-reading files or creating events.
      if (this.#options.localApplicationInput) {
        const assertCurrent = () => {
          this.#assertCurrent();
          if (!blobs.active || this.#context?.generation !== context.generation || this.#navigating) {
            throw new Error("The original application dispatch expired.");
          }
        };
        let remaining = this.#options.artifactCapacityBytes;
        const staged = await this.#options.localApplicationInput(this.#options.runId, id, command.input, async blob => {
          assertCurrent();
          if (blob.byteLength > remaining) throw new Error("Local input exceeds the artifact limit.");
          remaining -= blob.byteLength;
          const bytes = await this.#fetchInputBlob(blobs, blob, assertCurrent);
          // Keep the adapter's read port image-only and serve the same verified
          // bytes, even if the application has since changed the source.
          const index = command.input.images.findIndex(image => image.blob === blob);
          if (index >= 0) blobs.originals.set(blobs.images[index]!, bytes);
          return bytes;
        }, assertCurrent);
        if (staged) {
          this.#visibleInputs.set(id, staged);
          assertCurrent();
          if (disposition === "prompt" && this.#inputOperationId !== id
            || disposition === "steer" && (!this.#inputOperationId || !this.#activeProvider)) {
            throw new Error("The original application turn ended.");
          }
          this.#options.assertModelAllowed(selection.providerId, selection.modelId);
          this.#options.assertBudget?.(selection.modelId, selection.providerId);
        }
      }
      checkReserve?.();
      if (disposition !== "steer") this.#speed.assertCurrent(allowFast);
      await this.#inputBlobs.run(blobs, async () => {
        if (command.durableFence) await adapter.sendWithDurableNativeDispatchFence!(prompt, context,
          preparation => this.exchange.nativeDispatch(id, preparation, this.#lifetime.signal));
        else await adapter.send(prompt, context);
      });
      this.#visibleInputs.get(id)?.accept();
    } catch (error) {
      if (!(error instanceof JokoError) || !error.publicError.stateMayHaveChanged) {
        this.#pendingFollowUps.delete(id);
        this.#usageFollowUps.delete(id);
        if (this.#usageTurn?.id === id) {
          this.#options.usage?.finish(id, this.#usageTurn.result(this.#usageObserved ? this.#lastUsage : undefined, false));
          this.#usageTurn = undefined;
        }
        if (this.#inputOperationId === id) {
          this.#inputOperationId = undefined;
          this.#activeProvider = undefined;
        }
      }
      throw error;
    } finally {
      blobs.active = false;
      blobs.originals.clear();
      const staged = this.#visibleInputs.get(id);
      this.#visibleInputs.delete(id);
      staged?.release();
    }
    return null;
  }

  async #navigate(id: string, command: Extract<HostedAgentCall, { kind: "navigate" }>, context: AdapterContext): Promise<null> {
    const adapter = this.#adapter!, sourceBinding = this.#binding!;
    let nativeConfirmed = false;
    this.#navigating = true;
    try {
      if (this.#navigation.read()) throw new Error("The prior native navigation must be reconciled before another navigation.");
      const result = await adapter.navigateTree(command.target, command.summarize, context, command.instructions, {
        recordBinding: binding => this.#navigation.record(id, sourceBinding, binding, command.target)
      });
      nativeConfirmed = true;
      this.#assertCurrent();
      if (result.kind === "replacement") {
        const receipt = this.#navigation.read();
        if (!receipt || receipt.binding.opaqueRef !== result.binding.opaqueRef || receipt.binding.nativeSessionId !== result.binding.nativeSessionId
          || receipt.binding.generation !== result.binding.generation) throw new Error("The native navigation returned an unregistered context.");
        await adapter.closeSession(sourceBinding, context); this.#assertCurrent(); this.#navigation.retire();
        const lifecycle = this.#navigation.lifecycle(context.sessionId, context.target);
        if (await adapter.ownsNativeSessionDerivationLifecycle?.(lifecycle) === true) {
          if (!adapter.adoptNativeSessionDerivation) throw new Error("The native navigation adoption owner is unavailable.");
          await adapter.adoptNativeSessionDerivation(lifecycle, this.#lifetime.signal);
        }
        this.#mcp?.replaceOwnerGeneration(result.binding.generation);
        this.#context = { ...this.#context!, binding: result.binding, generation: result.binding.generation };
        const state = await adapter.resumeSession(result.binding, this.#operationContext(id)); this.#assertAuthority();
        if (state.binding.opaqueRef !== result.binding.opaqueRef || state.binding.nativeSessionId !== result.binding.nativeSessionId
          || state.binding.generation !== result.binding.generation || state.streaming) throw new Error("The native navigation replacement was not confirmed.");
        this.#binding = state.binding; this.#context = { ...this.#context, binding: state.binding };
        this.#navigation.complete(state.binding);
      } else if (this.#navigation.read()) throw new Error("An in-place native navigation registered a replacement.");
      if (!adapter.getNativeHistoryProjection) throw new Error("The native navigation has no history confirmation.");
      await adapter.getNativeHistoryProjection(this.#operationContext(id)); this.#assertCurrent();
      return null;
    } catch (error) {
      // A recorded child or unknown SDK mutation cannot accept another input.
      // Restart reconciles only the exact recorded adoption or cleanup.
      if (nativeConfirmed || this.#navigation.read() || !(error instanceof JokoError) || error.publicError.stateMayHaveChanged) this.#ready = false;
      throw error;
    } finally { this.#navigating = false; }
  }
}

/** Only a confirmed closed process or its in-memory owner may call this.
 * The persistent purge fence prevents a resume from replacing this lease
 * while filesystem deletion awaits the operating system. */
export async function purgeHostedAgentStorage(options: { readonly root: string; readonly store: HostedAgentStore; readonly key: string; readonly leaseId: string }): Promise<void> {
  if (!isAbsolute(options.root) || resolve(options.root) !== options.root || !/^[a-f0-9]{64}$/u.test(options.key)) throw new Error("Hosted Agent cleanup path is invalid.");
  if (await realpath(options.root) !== options.root) throw new Error("Hosted Agent cleanup path is unsafe.");
  const target = options.store.store.transaction(() => {
    const record = options.store.assertLease(options.key, options.leaseId), storageKey = record.storageKey ?? record.key;
    // A derived run only uses the shared home. Its alias never owns another
    // directory. Retire a non-final reference atomically with the owner check.
    const shared = options.store.list().some(row => row.key !== record.key && (row.storageKey ?? row.key) === storageKey && row.derivation?.state !== "cleaned");
    options.store.beginPurge(record.key, record.leaseId);
    if (shared || record.derivation?.state === "cleaned") {
      options.store.finishPurge(record.key, record.leaseId);
      return;
    }
    const directory = resolve(options.root, storageKey);
    if (directory !== join(options.root, storageKey) || directory === options.root) throw new Error("Hosted Agent cleanup path is unsafe.");
    return directory;
  });
  if (!target) return;
  try {
    const info = await lstat(target);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(target) !== target) throw new Error("Hosted Agent cleanup directory is unsafe.");
    options.store.assertLease(options.key, options.leaseId);
    await rm(target, { recursive: true, force: false });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  options.store.finishPurge(options.key, options.leaseId);
}
