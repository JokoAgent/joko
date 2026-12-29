import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { JokoError, type NativeSessionState, type UsageSnapshot } from "@joko/core";
import type { ProviderGroupHostedBinding, ProviderGroupMember } from "@joko/store";
import type { HostedAgentEndpointPort, HostedAgentLifecycleEndpointPort } from "./hosted-agent-connect-service.js";
import { ProviderOwnerTokenLimits } from "./provider-owner-token-limit.js";
import { HostedFastMode, subscriptionFastAllowed } from "./provider-fast-policy.js";
import { belowQuotaReserve } from "./provider-group-quota.js";
import { HostedTurnUsage } from "./hosted-turn-usage.js";
import { HostedAgentHostError, type HostedAgentOpen, type HostedAgentPrincipal, type HostedAgentPollCursor, type HostedAgentPollRun } from "./hosted-agent-host.js";
import { usesHostedModel, type HostedAgentCall } from "./hosted-agent-run.js";
import { HostedAgentExchange, HOSTED_AGENT_UNREAD_LIMIT, type HostedAgentFrame } from "./hosted-agent-exchange.js";
import { HostedAgentPoller, type HostedAgentTransport } from "./hosted-agent-poller.js";
import type { ProviderGroupRuntime } from "./provider-group-runtime.js";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import type { ProviderGroupAssignment, ProviderGroupHostedSelection } from "./provider-group-router.js";
import { decideProviderGroupFailure, providerGroupFailureSignals, ProviderGroupUnavailableError } from "./provider-group-failure-policy.js";
import type { HostedAgentRunPort } from "./hosted-agent-controller.js";
import type { HostedNativeInferenceRequest } from "@joko/adapter-hosted";
import { Code, ConnectError } from "@connectrpc/connect";
import { HostedAgentLimitError } from "./hosted-agent-limits.js";
import type { HostedWorkflowProgressCommand } from "./hosted-agent-workflow-progress.js";
import { captureLocalApplicationRoute, isolateSharedApplicationRun, localApplicationRoutes } from "./local-agent-routes.js";

interface NativeClient extends HostedAgentTransport {
  open(input: HostedAgentOpen, signal: AbortSignal): Promise<{ readonly virtualRoot: string }>;
  call(runId: string, callId: string, command: HostedAgentCall, signal: AbortSignal): Promise<unknown>;
  infer?(request: HostedNativeInferenceRequest, signal: AbortSignal): Promise<string>;
}
export interface ProviderGroupNativeCapture {
  readonly client: NativeClient; readonly poller?: HostedAgentPoller; assertCurrent(): void;
  close(runId: string, signal: AbortSignal): Promise<void>;
}
export interface ProviderGroupHostedOptions {
  readonly effectiveReserve?: (principal: HostedAgentPrincipal, key: { backendId: string; providerId: string }, controller?: number) => number | undefined;
  readonly base: HostedAgentLifecycleEndpointPort; readonly runtime: ProviderGroupRuntime; readonly root: string;
  readonly assertSelection: (principal: HostedAgentPrincipal, input: Pick<HostedAgentOpen, "backendId" | "providerId" | "modelId">) => void | (() => void);
  readonly captureWorkflowReadAccess?: (principal: HostedAgentPrincipal, input: Pick<HostedAgentOpen, "backendId" | "providerId">) => () => void;
  /** Captured native-only authority, never a URL, bearer or caller-selected trust. */
  readonly capture: (member: ProviderGroupMember, principal: HostedAgentPrincipal, modelIds: readonly string[], assertCurrent: () => void, runId: string, resolveGroup?: boolean) => ProviderGroupNativeCapture;
  readonly now?: () => number;
}
interface Offer { readonly principal: string; readonly device: string; readonly session: string; readonly target: string; readonly backend: string; readonly provider: string; readonly model: string; readonly at: number; }
interface InferenceEntry {
  readonly digest: string; readonly value: Promise<string>; readonly abort: AbortController;
  readonly principal: HostedAgentPrincipal; readonly request: HostedNativeInferenceRequest;
  assertCurrent(): void; member?: ProviderGroupMember; ended?: number;
}
interface Entry {
  readonly speed: HostedFastMode;
  readonly application?: ReturnType<typeof captureLocalApplicationRoute>;
  privatePoller?: HostedAgentPoller;
  readonly principal: HostedAgentPrincipal; readonly input: HostedAgentOpen; readonly digest: string; readonly scope: string;
  readonly exchange: HostedAgentExchange; readonly virtualRoot: string; readonly lifetime: AbortController;
  readonly opening: Promise<void>; readonly calls: Map<string, { readonly digest: string; readonly value: Promise<unknown> }>;
  binding?: ProviderGroupHostedBinding; capture?: ProviderGroupNativeCapture; port?: HostedAgentRunPort & { detach(): void };
  actualRoot?: string; pump?: Promise<void>; closing?: Promise<void>; closed?: number;
  attempt?: AbortController; modelChanging?: boolean;
  startupComplete: boolean; offered?: boolean; turn?: string; acceptedTurn?: string; lastUsage?: UsageSnapshot; touched: number;
  turnUsage?: HostedTurnUsage;
}
/** A group computer owns selection and forwarding. All SDK messages, tools,
 * approvals and artifacts keep the original Source call identities. A member
 * failure offers C a native handoff; this relay never replays C's prompt. */
export class ProviderGroupHostedEndpoint implements HostedAgentEndpointPort {
  readonly #entries = new Map<string, Entry>();
  readonly #offers = new Map<string, Offer>();
  readonly #pools = new Map<string, HostedAgentPoller>();
  readonly #wake = new Set<() => void>();
  readonly #polling = new Set<string>();
  readonly #inferences = new Map<string, InferenceEntry>();
  readonly #timer: ReturnType<typeof setInterval>;
  #closed = false;
  readonly #ownerLimits: ProviderOwnerTokenLimits;
  constructor(readonly options: ProviderGroupHostedOptions) {
    this.#ownerLimits = new ProviderOwnerTokenLimits(options.runtime.store.store, options.runtime.store.ownerKey);
    this.#timer = setInterval(() => { void this.sweep().catch(() => {}); }, 5000); this.#timer.unref();
  }
  #assertBudget(principal: HostedAgentPrincipal, account: { backendId: string; providerId: string }, modelId: string): void {
    if (principal.trust === "owner") this.#ownerLimits.assertAllowed(account, this.#now());
    else principal.providerGrant?.assertBudget?.(modelId);
  }
  async infer(principal: HostedAgentPrincipal, request: HostedNativeInferenceRequest, signal: AbortSignal): Promise<string> {
    this.#assert(principal); signal.throwIfAborted();
    const runtime = this.options.runtime, group = { backendId: request.backendId, providerId: request.providerId };
    if (executesDirectly(principal) || !runtime.store.snapshot(group).config) {
      if (!this.options.base.infer) throw new HostedAgentHostError("UNAVAILABLE");
      return this.options.base.infer(principal, request, signal);
    }
    const key = hash([runtime.store.ownerKey, principal.id, principal.deviceId, principal.trust, request.requestId]), digest = hash(request);
    const previous = this.#inferences.get(key);
    if (previous) {
      previous.assertCurrent(); if (previous.digest !== digest) throw new HostedAgentHostError("CONFLICT");
      const result = await previous.value; previous.assertCurrent(); signal.throwIfAborted(); return result;
    }
    if (this.#inferences.size >= 4096) throw new HostedAgentHostError("RESOURCE_EXHAUSTED");
    const journal = runtime.store.store, old = journal.findSetting<{ format: number; digest: string }>("service", "native-group-inference.v1", key)?.value;
    if (old) throw new HostedAgentHostError(old.format !== 1 || old.digest !== digest ? "CONFLICT" : "UNAVAILABLE");
    const selection = this.options.assertSelection(principal, request), abort = new AbortController();
    this.#assertBudget(principal, group, request.modelId);
    const active = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(request.timeoutMs)]);
    const assertCurrent = () => { this.#assert(principal); active.throwIfAborted(); if (typeof selection === "function") selection(); };
    assertCurrent(); journal.setSetting("service", "native-group-inference.v1", key, { format: 1, digest, state: "started" });
    const snapshot = structuredClone(request);
    let entry!: InferenceEntry;
    const value = Promise.resolve().then(async () => {
      let assignment: ProviderGroupAssignment | undefined, capture: ProviderGroupNativeCapture | undefined;
      const sessionId = `inference:${key}`;
      const timer = setInterval(() => { try { entry.assertCurrent(); } catch { abort.abort(); } }, 250); timer.unref();
      try {
        assertCurrent(); const anchor = runtime.directory.sources().find(source => source.backendId === group.backendId && source.providerId === group.providerId);
        if (!anchor || anchor.nativeBackendInstanceGeneration !== snapshot.backendInstanceGeneration) throw new ProviderGroupUnavailableError();
        const excluded = new Set<string>();
        if (snapshot.images?.length) for (const member of runtime.store.snapshot(group).config!.members) {
          const source = runtime.directory.sources().find(source => source.key === member.key);
          const model = source?.models.find(model => model.modelId === snapshot.modelId || (model.logicalId ?? model.modelId) === snapshot.modelId);
          if (model && !model.supportsImages) excluded.add(member.key);
        }
        assignment = await runtime.router.pick({ sessionId, group, profile: { backendId: group.backendId, providerId: group.providerId, modelId: snapshot.modelId, fastMode: false },
          reservePercent: this.options.effectiveReserve?.(principal, group),
          agentKind: anchor.agentKind, modelId: snapshot.modelId, logicalModelId: snapshot.modelId, ownTask: false, exclude: excluded,
          ...(principal.providerGrant?.recipient ? { recipient: principal.providerGrant.recipient } : {}) }, active);
        const selected = assignment, member = selected.member; entry.member = member;
        entry.assertCurrent = () => { assertCurrent(); anchor.assertCurrent(); selected.assertCurrent(); capture?.assertCurrent(); };
        entry.assertCurrent();
        const source = runtime.directory.sources().find(source => source.key === member.key);
        const nativeGeneration = source?.nativeBackendInstanceGeneration;
        if (!Number.isSafeInteger(nativeGeneration) || nativeGeneration! < 1) throw new ProviderGroupUnavailableError();
        this.#assertBudget(principal, group, request.modelId);
        const forwarded = { ...snapshot, backendId: member.nativeBackendId, backendInstanceGeneration: nativeGeneration!, providerId: member.providerId, modelId: selected.profile.modelId };
        runtime.leases.started({ sessionId, memberKey: member.key, backendId: member.backendId, providerId: member.providerId });
        let result: string;
        if (member.kind === "local") {
          const base = this.options.base; if (!base.infer) throw new HostedAgentHostError("UNAVAILABLE");
          const localPrincipal: HostedAgentPrincipal = { ...principal, meteredByGroup: true, assertCurrent: () => entry.assertCurrent(),
            ...(principal.providerGrant ? { providerGrant: { ...principal.providerGrant, groupMember: true,
              backendId: member.nativeBackendId, providerId: member.providerId, modelIds: [selected.profile.modelId], assertCurrent: () => entry.assertCurrent() } } : {}) };
          result = await base.infer(localPrincipal, forwarded, active);
        } else {
          capture = this.options.capture(member, principal, [selected.profile.modelId], () => { assertCurrent(); selected.assertCurrent(); }, request.requestId);
          entry.assertCurrent(); if (!capture.client.infer) throw new HostedAgentHostError("UNAVAILABLE");
          result = await capture.client.infer(forwarded, active);
        }
        entry.assertCurrent(); return result;
      } finally {
        clearInterval(timer); assignment?.release(); runtime.leases.ended(sessionId); runtime.router.clearTurn(sessionId);
        entry.ended = this.#now(); journal.setSetting("service", "native-group-inference.v1", key, { format: 1, digest, state: "ended" });
      }
    });
    entry = { digest, value, abort, principal, request: snapshot, assertCurrent }; this.#inferences.set(key, entry); void value.catch(() => {});
    return value;
  }
  localApplicationRoutes(principal: HostedAgentPrincipal) {
    this.#assert(principal);
    return localApplicationRoutes(this.options.runtime, principal);
  }
  async begin(principal: HostedAgentPrincipal, input: HostedAgentOpen): Promise<{ readonly workspaceRoot: string }> {
    this.#assert(principal);
    const key = this.#key(principal, input.runId), previous = this.#entries.get(key);
    if (principal.localApplication && input.localApplicationRoute === undefined) {
      if (previous) throw new HostedAgentHostError("CONFLICT");
      return this.options.base.begin(principal, input);
    }
    const application = input.localApplicationRoute === undefined ? undefined
      : captureLocalApplicationRoute(this.options.runtime, principal, input);
    if (application && this.options.base.retainsRun?.(principal, input.runId)) throw new HostedAgentHostError("CONFLICT");
    const group = this.options.runtime.store.snapshot({ backendId: input.backendId, providerId: input.providerId });
    const scope = hash([principal.id, principal.deviceId, input.backendId, input.providerId, input.sessionId, input.targetId, input.nativeSessionId]);
    const priorBinding = this.options.runtime.store.hostedBinding(scope), retained = priorBinding?.phase === "admission_rejected" ? undefined : priorBinding;
    if (principal.providerGrant?.applicationGroup && (!group.config || !input.localApplicationTools)) throw new HostedAgentHostError("ACCESS_DENIED");
    if (!application && (executesDirectly(principal) || principal.trust === "owner" && input.groupMember || !group.config && !retained)) return this.options.base.begin(principal, input);
    if (this.options.runtime.directory.sources().some(source => source.kind === "local" && source.backendId === input.backendId && source.agentKind === ACP_ENGINE_KIND)) {
      if (retained || application || principal.providerGrant?.applicationGroup) throw new HostedAgentHostError("UNAVAILABLE");
      return this.options.base.begin(principal, input);
    }
    const digest = hash(input);
    if (previous) { this.#entry(principal, input.runId); if (digest !== previous.digest) throw new HostedAgentHostError("CONFLICT"); return { workspaceRoot: previous.virtualRoot }; }
    if (this.#entries.size >= 65_536) throw new HostedAgentHostError("RESOURCE_EXHAUSTED");
    if (principal.trust === "guest" && !application) {
      const grant = principal.providerGrant;
      if (!grant || grant.backendId !== input.backendId || grant.providerId !== input.providerId || !grant.modelIds.includes(input.modelId)) throw new HostedAgentHostError("ACCESS_DENIED");
      grant.assertBudget?.(input.modelId);
    } else if (principal.trust === "owner") this.#ownerLimits.assertAllowed(input, this.#now());
    // The handle is available before SDK startup; reverse startup tools may
    // already need C's controller while the first state call awaits readiness.
    const lifetime = new AbortController(), virtualRoot = join(this.options.root, "groups", hash([scope, principal.id, input.runId]), "workspace");
    let entry!: Entry;
    const exchange = new HostedAgentExchange({ assertCurrent: () => { this.#assert(principal); if (entry) this.#assertEntry(entry); }, onOverflow: () => { if (entry) void this.#close(entry).catch(() => {}); } });
    entry = { principal, input: structuredClone(input), scope, digest, lifetime, virtualRoot, exchange, startupComplete: false, calls: new Map(), touched: this.#now(),
      speed: new HostedFastMode(input.fastMode),
      ...(application ? { application } : {}),
      opening: Promise.resolve().then(() => this.#open(entry, retained)).catch(error => { exchange.finish(); throw error; }) };
    this.#entries.set(key, entry); exchange.onOutput(() => this.#notify()); void entry.opening.catch(() => {});
    return { workspaceRoot: virtualRoot };
  }
  async call(principal: HostedAgentPrincipal, runId: string, callId: string, command: HostedAgentCall, signal?: AbortSignal): Promise<unknown> {
    if (command.kind === "engine_account_state") return this.options.base.call(principal, runId, callId, command, signal);
    if (command.kind === "workflow_progress") return this.#workflowProgress(principal, runId, callId, command, signal);
    if (command.kind === "derivation_lifecycle") return this.#derivationLifecycle(principal, runId, callId, command);
    const entry = this.#entries.get(this.#key(principal, runId));
    if (!entry) return signal === undefined ? this.options.base.call(principal, runId, callId, command) : this.options.base.call(principal, runId, callId, command, signal);
    this.#assertEntry(entry, principal); const digest = hash(command), previous = entry.calls.get(callId);
    if (!callId || callId.length > 512 || /[\0\r\n]/u.test(callId)) throw new HostedAgentHostError("INVALID_REQUEST");
    if (previous) { if (previous.digest !== digest) throw new HostedAgentHostError("CONFLICT"); return previous.value; }
    if (entry.calls.size >= 65_536) throw new HostedAgentHostError("RESOURCE_EXHAUSTED");
    const value = Promise.resolve().then(async () => {
      await entry.opening; this.#assertEntry(entry, principal); entry.touched = this.#now();
      if (entry.modelChanging && (command.kind === "send" || command.kind === "set_model" || command.kind === "refresh_working_context" || command.kind === "derive")) throw new HostedAgentHostError("CONFLICT");
      const requestedWindow = command.kind === "send" ? command.workingContext
        : command.kind === "refresh_working_context" ? command : undefined;
      if (requestedWindow && (requestedWindow.providerId !== entry.input.providerId
        || requestedWindow.modelId !== entry.binding!.outerModelId)) throw new HostedAgentHostError("CONFLICT");
      let dispatchedTurn: string | undefined;
      const controller = command.kind === "send" ? command.controllerReservePercent ?? entry.input.controllerReservePercent : undefined;
      const reserve = () => this.options.effectiveReserve?.(entry.principal, entry.input, controller);
      const reservePercent = command.kind === "send" ? reserve() : undefined;
      if (usesHostedModel(command)) this.#assertBudget(entry.principal, entry.input, command.kind === "set_model" ? command.modelId : entry.binding!.outerModelId);
      const allowFast = () => this.#fastAllowed(entry);
      const setFast = (enabled: boolean | "ultrafast") => entry.capture!.client.call(runId,
        command.kind === "set_fast" ? callId : randomUUID(), { kind: "set_fast", enabled }, entry.lifetime.signal);
      if (command.kind === "set_fast") {
        if (entry.turn || entry.modelChanging) throw new HostedAgentHostError("CONFLICT");
        this.#liveMember(entry); entry.capture!.assertCurrent();
        await entry.speed.sync(allowFast, setFast, command.enabled);
        this.#assertEntry(entry, principal); this.#liveMember(entry);
        return null;
      }
      if (command.kind === "send" && command.input.disposition === "steer" && entry.input.localApplicationTools) {
        if (!entry.turn || entry.acceptedTurn !== entry.turn) throw new HostedAgentHostError("CONFLICT");
        this.#liveMember(entry);
        entry.capture!.assertCurrent();
      } else if (command.kind === "send") {
        if (entry.turn) throw new HostedAgentHostError("CONFLICT");
        if (command.newGroupRound) this.options.runtime.router.clearTurn(this.#session(entry));
        entry.offered = false;
        await this.#beforeSend(entry, reservePercent);
        const attribution = this.#attribution(entry);
        const state = await entry.capture!.client.call(runId, randomUUID(), { kind: "state" }, entry.lifetime.signal) as NativeSessionState;
        this.#assertEntry(entry); this.#liveMember(entry);
        if (entry.turn || entry.modelChanging) throw new HostedAgentHostError("CONFLICT");
        await entry.speed.sync(allowFast, setFast);
        this.#assertEntry(entry, principal); this.#liveMember(entry); entry.capture!.assertCurrent();
        entry.speed.assertCurrent(allowFast);
        if (reserve() !== reservePercent) throw closedFailure("The selected Provider group member is unavailable.");
        if (entry.turn || entry.modelChanging) throw new HostedAgentHostError("CONFLICT");
        entry.lastUsage = undefined;
        this.#assertBudget(entry.principal, entry.input, entry.binding!.outerModelId);
        dispatchedTurn = entry.turn = entry.input.localApplicationTools ? hash([principal.id, entry.input.runId, callId]) : hash([entry.input.runId, callId]);
        const turn = entry.turn;
        this.options.runtime.store.store.transaction(() => {
          this.options.runtime.usage.usage.captureNative(turn, [attribution], state.usage, entry.principal.trust === "guest" || entry.binding!.member.kind === "share");
          if (entry.principal.trust === "owner") this.#ownerLimits.begin(turn, entry.input, entry.binding!.outerModelId, state.usage);
        });
        entry.turnUsage = new HostedTurnUsage(callId);
        const member = entry.binding!.member;
        this.options.runtime.leases.started({ sessionId: this.#session(entry), memberKey: member.key, backendId: member.backendId, providerId: member.providerId });
      }
      let forwarded = this.#down(entry, command) as HostedAgentCall;
      if (forwarded.kind === "send") {
        const { controllerReservePercent: _controller, ...rest } = forwarded;
        forwarded = entry.principal.trust === "owner" ? { ...rest, controllerReservePercent: reservePercent ?? 0 } : rest;
      }
      if (requestedWindow) {
        const member = this.#liveMember(entry);
        const selection = { providerId: member.providerId, modelId: entry.binding!.modelId };
        if (forwarded.kind === "send" && forwarded.workingContext) forwarded = { ...forwarded, workingContext: { ...forwarded.workingContext, ...selection } };
        else if (forwarded.kind === "refresh_working_context") forwarded = { ...forwarded, ...selection };
      }
      let childScope: string | undefined;
      let modelChange: { readonly binding: ProviderGroupHostedBinding; readonly modelId: string; readonly outerModelId: string } | undefined;
      if (command.kind === "derive") {
        if (command.targetId !== entry.input.targetId || command.sessionId === entry.input.sessionId) throw new HostedAgentHostError("INVALID_REQUEST");
        childScope = hash([principal.id, principal.deviceId, entry.input.backendId, entry.input.providerId, command.sessionId, command.targetId, command.nativeSessionId]);
        if (this.options.runtime.store.hostedBinding(childScope)) throw new HostedAgentHostError("CONFLICT");
        this.options.runtime.store.stageHostedBinding({ ...entry.binding!, id: childScope });
        forwarded = { ...command, nativeSessionId: hash([command.nativeSessionId, entry.binding!.member.key]) };
      }
      if (command.kind === "set_model") {
        this.options.assertSelection(principal, { backendId: entry.input.backendId, providerId: command.providerId, modelId: command.modelId });
        if (command.providerId !== entry.input.providerId) throw new HostedAgentHostError("ACCESS_DENIED");
        const member = this.#liveMember(entry), directory = this.options.runtime.directory;
        const source = directory.sourceForMember(member);
        const model = source?.models.find(model => model.modelId === command.modelId || (model.logicalId ?? model.modelId) === command.modelId);
        if (!source?.available || source.kind !== "local" && !source.remotelyEnabled || !model
          || !directory.modelEnabled(source, model.modelId)) throw new HostedAgentHostError("UNAVAILABLE");
        source.assertCurrent();
        entry.capture!.assertCurrent();
        forwarded = { ...command, providerId: member.providerId, modelId: model.modelId };
        modelChange = { binding: entry.binding!, modelId: model.modelId, outerModelId: command.modelId };
        entry.modelChanging = true;
      }
      try {
        const result = await entry.capture!.client.call(runId, callId, forwarded, entry.lifetime.signal); this.#assertEntry(entry);
        if (dispatchedTurn !== undefined && entry.turn === dispatchedTurn) entry.acceptedTurn = dispatchedTurn;
        if (modelChange) {
          try { entry.binding = this.options.runtime.store.updateHostedModel(modelChange.binding, modelChange.modelId, modelChange.outerModelId); }
          catch { throw unknown(); }
        }
        if (childScope) this.options.runtime.store.settleHostedBinding(childScope, "ready");
        return this.#result(entry, result);
      } catch (error) {
        if (childScope) this.options.runtime.store.settleHostedBinding(childScope, "unknown");
        if (dispatchedTurn !== undefined && entry.turn === dispatchedTurn && providerGroupFailureSignals(error).stateMayHaveChanged !== true) {
          await this.#finishTurn(entry, false); this.#offer(entry, error);
        }
        throw error;
      } finally {
        if (modelChange) delete entry.modelChanging;
      }
    });
    entry.calls.set(callId, { digest, value }); void value.catch(() => {}); return value;
  }
  async #workflowProgress(principal: HostedAgentPrincipal, runId: string, callId: string,
    command: HostedWorkflowProgressCommand, signal?: AbortSignal): Promise<unknown> {
    this.#assert(principal); signal?.throwIfAborted();
    const base = this.options.base;
    if (executesDirectly(principal)) return base.call(principal, runId, callId, command, signal);
    const store = this.options.runtime.store;
    const scope = hash([principal.id, principal.deviceId, command.backendId, command.providerId, command.sessionId, command.targetId, command.nativeSessionId]);
    const binding = store.hostedBinding(scope);
    if (!binding) return base.call(principal, runId, callId, command, signal);
    const authority = workflowAuthority(principal, binding);
    if (!this.options.captureWorkflowReadAccess || binding.id !== scope || !["ready", "closed"].includes(binding.phase)
      || binding.group.backendId !== command.backendId || binding.group.providerId !== command.providerId
      || store.hostedWorkflowAuthority(scope) !== authority) throw new HostedAgentHostError("UNAVAILABLE");
    const access = this.options.captureWorkflowReadAccess(principal, command), retired = new AbortController();
    const active = AbortSignal.any([retired.signal, AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    const assertCurrent = (): void => {
      this.#assert(principal); active.throwIfAborted(); access();
      const current = store.hostedBinding(scope);
      if (!current || current.id !== scope || !["ready", "closed"].includes(current.phase) || workflowAuthority(principal, current) !== authority
        || store.hostedWorkflowAuthority(scope) !== authority) throw new HostedAgentHostError("UNAVAILABLE");
    };
    const timer = setInterval(() => { try { assertCurrent(); } catch (error) { retired.abort(error); } }, 100); timer.unref();
    try {
      assertCurrent(); const member = binding.member;
      const forwarded = { ...command, backendId: member.nativeBackendId, providerId: member.providerId,
        nativeSessionId: hash([command.nativeSessionId, member.key]) };
      let result: unknown;
      if (member.kind === "local") {
        const localPrincipal: HostedAgentPrincipal = { ...principal, id: "group-native:" + hash([principal.id, member.key]), assertCurrent,
          ...(principal.providerGrant ? { providerGrant: { ...principal.providerGrant, groupMember: true, backendId: member.nativeBackendId,
            providerId: member.providerId, modelIds: [], assertCurrent } } : {}) };
        result = await base.call(localPrincipal, runId, callId, forwarded, active);
      } else {
        const capture = this.options.capture(member, principal, [], assertCurrent, runId); capture.assertCurrent();
        result = await capture.client.call(runId, callId, forwarded, active); capture.assertCurrent();
      }
      assertCurrent(); return result;
    } finally { clearInterval(timer); }
  }
  async #derivationLifecycle(principal: HostedAgentPrincipal, runId: string, callId: string,
    command: Extract<HostedAgentCall, { kind: "derivation_lifecycle" }>): Promise<unknown> {
    this.#assert(principal);
    if (executesDirectly(principal)) return this.options.base.call(principal, runId, callId, command);
    const store = this.options.runtime.store;
    const sourceScope = hash([principal.id, principal.deviceId, command.backendId, command.providerId,
      command.sourceSessionId, command.sourceTargetId, command.sourceNativeSessionId]);
    const childScope = hash([principal.id, principal.deviceId, command.backendId, command.providerId, command.sessionId, command.targetId, command.nativeSessionId]);
    const source = store.hostedBinding(sourceScope), child = store.hostedBinding(childScope), binding = child ?? source;
    if (!binding) return this.options.base.call(principal, runId, callId, command);
    if (binding.group.backendId !== command.backendId || binding.group.providerId !== command.providerId
      || command.sourceTargetId !== command.targetId) throw new HostedAgentHostError("ACCESS_DENIED");
    const selection = this.options.assertSelection(principal, { backendId: command.backendId, providerId: command.providerId, modelId: binding.outerModelId });
    const assertCurrent = () => { this.#assert(principal); if (typeof selection === "function") selection(); };
    assertCurrent();
    if (!child) store.stageHostedBinding({ ...binding, id: childScope });
    const member = binding.member;
    const forwarded: typeof command = { ...command, backendId: member.nativeBackendId, providerId: member.providerId,
      sourceNativeSessionId: hash([command.sourceNativeSessionId, member.key]), nativeSessionId: hash([command.nativeSessionId, member.key]) };
    let result: unknown;
    if (member.kind === "local") {
      const localPrincipal: HostedAgentPrincipal = { ...principal, id: "group-native:" + hash([principal.id, member.key]), assertCurrent,
        ...(principal.providerGrant ? { providerGrant: { ...principal.providerGrant, groupMember: true, backendId: member.nativeBackendId,
          providerId: member.providerId, modelIds: [binding.modelId], assertCurrent } } : {}) };
      result = await this.options.base.call(localPrincipal, runId, callId, forwarded);
    } else {
      const capture = this.options.capture(member, principal, [binding.modelId], assertCurrent, runId); capture.assertCurrent();
      result = await capture.client.call(runId, callId, forwarded, AbortSignal.timeout(30_000)); capture.assertCurrent();
    }
    assertCurrent(); store.store.transaction(() => {
      store.settleHostedBinding(childScope, command.action === "cleanup" ? "closed" : "ready");
      if (command.action !== "cleanup") store.observeHostedWorkflowAuthority(childScope, workflowAuthority(principal, store.hostedBinding(childScope)!));
    });
    return result;
  }
  async poll(principal: HostedAgentPrincipal, cursors: readonly HostedAgentPollCursor[], signal: AbortSignal, waitMs = 30_000): Promise<readonly HostedAgentPollRun[]> {
    this.#assert(principal); signal.throwIfAborted();
    if (this.#polling.has(principal.id) || cursors.length > 1000 || new Set(cursors.map(value => value.runId)).size !== cursors.length) throw new HostedAgentHostError("CONFLICT");
    const relayed = cursors.filter(cursor => this.#entries.has(this.#key(principal, cursor.runId))), direct = cursors.filter(cursor => !this.#entries.has(this.#key(principal, cursor.runId)));
    if (!relayed.length) return this.options.base.poll(principal, cursors, signal, waitMs);
    this.#polling.add(principal.id); const read = async () => {
      const runs: HostedAgentPollRun[] = []; let budget = HOSTED_AGENT_UNREAD_LIMIT;
      for (const cursor of relayed) {
        const entry = this.#entry(principal, cursor.runId); entry.touched = this.#now();
        const value = await entry.exchange.poll(cursor.after, signal, 0, budget); runs.push({ runId: cursor.runId, ...value }); budget -= Buffer.byteLength(JSON.stringify(value.frames)); if (budget < 1) break;
      }
      if (direct.length && budget > 0) runs.push(...await this.options.base.poll(principal, direct, signal, 0)); return runs;
    };
    let timer: ReturnType<typeof setTimeout> | undefined; let wake!: () => void; const changed = new Promise<void>(resolve => { wake = resolve; this.#wake.add(wake); });
    const abort = () => wake(); signal.addEventListener("abort", abort, { once: true });
    try {
      let runs = await read();
      if (waitMs > 0 && !runs.some(run => run.frames.length || run.finished)) {
        const cancelled = new AbortController(); timer = setTimeout(wake, Math.min(30_000, waitMs)); timer.unref();
        const base = direct.length ? this.options.base.poll(principal, direct, AbortSignal.any([signal, cancelled.signal]), Math.min(30_000, waitMs)).then(() => wake()) : undefined;
        try { await changed; } finally { cancelled.abort(); await base?.catch(() => {}); }
        this.#assert(principal); signal.throwIfAborted(); runs = await read();
      }
      return runs;
    } finally { clearTimeout(timer); this.#wake.delete(wake); signal.removeEventListener("abort", abort); this.#polling.delete(principal.id); }
  }
  async reply(principal: HostedAgentPrincipal, runId: string, id: string, value: Parameters<HostedAgentEndpointPort["reply"]>[3]): Promise<void> {
    const entry = this.#entries.get(this.#key(principal, runId)); if (!entry) return this.options.base.reply(principal, runId, id, value);
    this.#assertEntry(entry, principal); await entry.capture!.client.reply(runId, id, this.#down(entry, value) as typeof value, entry.lifetime.signal); this.#assertEntry(entry);
  }
  async readArtifact(principal: HostedAgentPrincipal, runId: string, id: string, offset: number, maximum: number): Promise<{ readonly data: string }> {
    const entry = this.#entries.get(this.#key(principal, runId)); if (!entry) return this.options.base.readArtifact(principal, runId, id, offset, maximum);
    this.#assertEntry(entry, principal); const result = await entry.capture!.client.readArtifact(runId, id, offset, maximum, entry.lifetime.signal); this.#assertEntry(entry); return result;
  }
  async close(principal: HostedAgentPrincipal, runId: string): Promise<void> {
    const entry = this.#entries.get(this.#key(principal, runId)); if (!entry) return this.options.base.close(principal, runId);
    this.#assert(principal);
    if (principal.id !== entry.principal.id || principal.deviceId !== entry.principal.deviceId || principal.trust !== entry.principal.trust) throw new HostedAgentHostError("ACCESS_DENIED");
    // Closing already retired the execution lifetime. The same authenticated
    // owner may still confirm or retry this exact run's cleanup.
    await this.#close(entry);
  }
  async closePrincipal(principal: HostedAgentPrincipal): Promise<void> {
    await allClosed([...this.#entries.values()].filter(entry => entry.principal === principal).map(entry => this.#close(entry))); await this.options.base.closePrincipal(principal);
  }
  async closeProviderGrant(digest: string, runId: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/u.test(digest)) throw new HostedAgentHostError("INVALID_REQUEST");
    await allClosed([...this.#entries.values()].filter(entry => entry.principal.trust === "guest" && entry.principal.providerGrant?.cleanupKey === digest && entry.input.runId === runId).map(entry => this.#close(entry)));
    await this.options.base.closeProviderGrant(digest, runId);
  }
  async closeRelayedGuest(principal: HostedAgentPrincipal, runId: string, purge: boolean): Promise<void> {
    await allClosed([...this.#entries.values()].filter(entry => entry.principal.id === principal.id && entry.principal.deviceId === principal.deviceId && entry.principal.trust === "guest" && entry.input.runId === runId).map(entry => this.#close(entry)));
    await this.options.base.closeRelayedGuest(principal, runId, purge);
  }
  activeProviderTurns(backendId: string, providerId: string): number {
    return [...this.#inferences.values()].filter(entry => entry.ended === undefined && entry.member?.kind !== "local" && entry.request.backendId === backendId && entry.request.providerId === providerId).length
      + [...this.#entries.values()].filter(entry => entry.turn && entry.closed === undefined && entry.binding?.member.kind !== "local" && entry.input.backendId === backendId && entry.input.providerId === providerId).length
      + this.options.base.activeProviderTurns(backendId, providerId);
  }
  async sweep(): Promise<void> {
    const now = this.#now(); for (const [key, offer] of this.#offers) if (now - offer.at > 600_000) this.#offers.delete(key);
    for (const [key, entry] of this.#inferences) {
      if (entry.ended !== undefined && now - entry.ended > 60_000) this.#inferences.delete(key);
      else if (entry.ended === undefined) try { entry.assertCurrent(); } catch { entry.abort.abort(); }
    }
    for (const [key, entry] of this.#entries) {
      let expired = this.#closed || now - entry.touched >= 180_000; try { this.#assertEntry(entry); } catch { expired = true; }
      if (expired && entry.closed === undefined) await this.#close(entry).catch(() => {});
      if (entry.closed !== undefined && now - entry.closed >= 60_000) { entry.exchange.close(); this.#entries.delete(key); }
    }
    await this.options.base.sweep();
  }
  async dispose(): Promise<void> {
    this.#closed = true; clearInterval(this.#timer); this.#notify();
    for (const entry of this.#inferences.values()) entry.abort.abort();
    await Promise.allSettled([...this.#inferences.values()].map(entry => entry.value)); this.#inferences.clear();
    await allClosed([...this.#entries.values()].map(entry => this.#close(entry)));
    await Promise.all([...this.#pools.values()].map(pool => pool.close())); this.#pools.clear(); for (const entry of this.#entries.values()) entry.exchange.close(); this.#entries.clear(); this.#offers.clear();
  }
  #fastAllowed(entry: Entry): boolean {
    const groups = this.options.runtime.store, { backendId, providerId } = entry.input;
    return subscriptionFastAllowed(groups.store, groups.store.getBackend(backendId).descriptor, providerId, groups);
  }
  async #open(entry: Entry, retained: ProviderGroupHostedBinding | undefined): Promise<void> {
    const runtime = this.options.runtime, sessionId = this.#session(entry), group = { backendId: entry.input.backendId, providerId: entry.input.providerId };
    if (retained && !["ready", "closed"].includes(retained.phase)) throw unknown();
    const offer = entry.input.groupSwitch ? this.#offers.get(entry.input.groupSwitch) : undefined;
    if (entry.input.groupSwitch) {
      if (!offer || this.#now() - offer.at > 600_000 || offer.principal !== entry.principal.id || offer.device !== entry.principal.deviceId || offer.session !== entry.input.sessionId
        || offer.target !== entry.input.targetId || offer.backend !== entry.input.backendId || offer.provider !== entry.input.providerId || offer.model !== entry.input.modelId) throw new HostedAgentHostError("ACCESS_DENIED");
      this.#offers.delete(entry.input.groupSwitch);
    }
    if (entry.application) {
      entry.application.assertCurrent();
      if (retained && (retained.outerModelId !== entry.input.modelId
        || retained.groupRevision !== runtime.store.snapshot(group).revision.toString())) throw new HostedAgentHostError("ACCESS_DENIED");
      if (!retained && entry.input.start === "resume") throw new HostedAgentHostError("UNAVAILABLE");
    } else if (!retained || offer) this.options.assertSelection(entry.principal, entry.input);
    if (retained && entry.input.start !== "resume") throw new HostedAgentHostError("CONFLICT");
    const failures = new Set([...runtime.router.tried(sessionId), ...(entry.application?.exclude ?? [])]);
    let capacityFailure: unknown;
    for (;;) {
      this.#assertEntry(entry); let assignment: ProviderGroupHostedSelection | undefined;
      if (retained) entry.binding = retained;
      else if (entry.application?.direct) {
        entry.binding = { format: 1, id: entry.scope, group, groupRevision: runtime.store.snapshot(group).revision.toString(),
          member: entry.application.direct, modelId: entry.input.modelId, outerModelId: entry.input.modelId, phase: "opening" };
      }
      else {
        const source = runtime.directory.sources().find(source => source.backendId === entry.input.backendId && source.providerId === entry.input.providerId);
        if (!source) throw new ProviderGroupUnavailableError();
        try {
          const reservePercent = this.options.effectiveReserve?.(entry.principal, group, entry.input.controllerReservePercent);
          const prepared = entry.principal.trust === "owner" ? runtime.router.takeRemoteSelection(entry.principal.deviceId, entry.input.sessionId, entry.input, entry.lifetime.signal, reservePercent) : undefined;
          assignment = prepared
            ?? await runtime.router.pick({ sessionId, group, profile: { backendId: group.backendId, providerId: group.providerId, modelId: entry.input.modelId,
            fastMode: entry.input.fastMode && this.#fastAllowed(entry) ? entry.input.fastMode : false,
            ...(entry.input.effort === undefined ? {} : { effort: entry.input.effort }) }, agentKind: source.agentKind, modelId: entry.input.modelId, logicalModelId: entry.input.modelId,
            ownTask: false, reservePercent, ...(entry.principal.providerGrant?.recipient ? { recipient: entry.principal.providerGrant.recipient } : {}), exclude: failures, fresh: failures.size > 0 }, entry.lifetime.signal);
        } catch (error) {
          if (capacityFailure && error instanceof ProviderGroupUnavailableError) {
            // Every attempted native owner positively rejected admission/closed.
            // Only now let the original controller pool reclaim idle capacity.
            runtime.router.clearTurn(sessionId); throw capacityFailure;
          }
          throw error;
        }
        entry.binding = { format: 1, id: entry.scope, group, groupRevision: assignment.snapshot.revision.toString(), member: assignment.member, modelId: assignment.profile.modelId,
          outerModelId: entry.input.modelId, phase: "opening" };
      }
      const binding = entry.binding!; const member = binding.member;
      this.#assertBudget(entry.principal, entry.input, binding.outerModelId);
      const assertCurrent = () => { this.#assertEntry(entry); entry.principal.providerGrant?.assertCurrent(); };
      let staged = false, opening = false;
      try {
        const source = runtime.directory.sourceForMember(member);
        if (!source) throw new ProviderGroupUnavailableError(); source.assertCurrent(); assignment?.assertCurrent();
        entry.application?.assertCurrent(member, binding.modelId);
        const models = source.models.filter(model => entry.application ? model.modelId === binding.modelId
          : entry.principal.trust === "owner" || entry.principal.providerGrant!.modelIds.includes(model.modelId) || entry.principal.providerGrant!.modelIds.includes(model.logicalId ?? model.modelId));
        if (!models.some(model => model.modelId === binding.modelId)) throw new HostedAgentHostError("ACCESS_DENIED");
        entry.capture = member.kind === "local" ? this.#local(entry, models.map(model => model.modelId), assertCurrent)
          : this.options.capture(member, entry.principal, models.map(model => model.modelId), assertCurrent, entry.input.runId, entry.application?.resolveGroup);
        if (member.kind === "share" && (entry.application || entry.principal.providerGrant?.applicationGroup)) {
          entry.capture = isolateSharedApplicationRun(entry.capture, entry.principal.id, entry.input.runId);
        }
        entry.capture.assertCurrent();
        runtime.store.stageHostedBinding({ ...binding, id: entry.scope }); staged = true;
        entry.lifetime.signal.throwIfAborted(); opening = true;
        const { localApplicationRoute: _route, controllerReservePercent: controller, ...original } = entry.input;
        const reservePercent = entry.principal.trust === "owner" ? this.options.effectiveReserve?.(entry.principal, group, controller) : undefined;
        const nativeSessionId = entry.application ? hash([entry.scope, member.key]) : hash([entry.input.nativeSessionId, member.key]);
        const opened = await entry.capture.client.open({ ...original, backendId: member.nativeBackendId, providerId: member.providerId, modelId: binding.modelId,
          fastMode: entry.speed.open(() => this.#fastAllowed(entry)),
          ...(reservePercent ? { controllerReservePercent: reservePercent } : {}),
          nativeSessionId, start: retained ? "resume" : "create", groupSwitch: undefined }, entry.lifetime.signal);
        entry.actualRoot = opened.virtualRoot; this.#pump(entry);
        const state = await entry.capture.client.call(entry.input.runId, randomUUID(), { kind: "state" }, entry.lifetime.signal) as NativeSessionState;
        this.#assertEntry(entry); entry.capture.assertCurrent(); source.assertCurrent(); assignment?.assertCurrent(); entry.lastUsage = state.usage;
        runtime.store.store.transaction(() => {
          runtime.store.settleHostedBinding(entry.scope, "ready"); entry.binding = runtime.store.hostedBinding(entry.scope)!;
          runtime.store.observeHostedWorkflowAuthority(entry.scope, workflowAuthority(entry.principal, entry.binding));
        });
        entry.startupComplete = true; assignment?.release(); return;
      } catch (error) {
        assignment?.release();
        if (opening) {
          try { await this.#closeNative(entry); } catch { runtime.store.settleHostedBinding(entry.scope, "unknown"); throw unknown(); }
        } else entry.capture = undefined;
        const capacity = error instanceof HostedAgentLimitError || error instanceof ConnectError && error.code === Code.ResourceExhausted && ["device", "total"].includes(error.metadata.get("x-joko-native-capacity") ?? "");
        if (staged) runtime.store.settleHostedBinding(entry.scope, capacity ? "admission_rejected" : "closed");
        if (capacity) {
          // Owner tasks retain the controller's exact original pick/creation
          // receipt. Its Router selects the next member after this closed
          // rejection; a guest has no owner RPC and stays within this relay.
          if (retained || entry.principal.trust === "owner" || !runtime.store.snapshot(group).config?.autoSwitch) throw error;
          capacityFailure = error;
          for (const candidate of runtime.store.snapshot(group).config?.members ?? []) {
            if (candidate.nodeId === member.nodeId) { failures.add(candidate.key); runtime.router.markTried(sessionId, candidate.key); }
          }
          entry.capture = undefined; entry.port = undefined; entry.actualRoot = undefined; continue;
        }
        if (retained || !runtime.store.snapshot(group).config?.autoSwitch) throw error;
        const decision = decideProviderGroupFailure(providerGroupFailureSignals(error), "start"); if (decision.action !== "switch") throw error;
        failures.add(member.key); runtime.router.markTried(sessionId, member.key); runtime.router.cool(group, member, binding.modelId, providerGroupFailureSignals(error), decision);
        entry.capture = undefined; entry.port = undefined; entry.actualRoot = undefined;
      }
    }
  }
  #local(entry: Entry, models: readonly string[], assertCurrent: () => void): ProviderGroupNativeCapture {
    const member = entry.binding!.member, original = entry.principal;
    const id = original.localApplication || original.providerGrant?.applicationGroup
      ? `${original.id}:member:${hash(member.key)}` : "group-native:" + hash([original.id, member.key]);
    // The outer exchange observes each visible message once after forwarding.
    const { localApplicationMessage: _observe, ...identity } = original;
    const principal: HostedAgentPrincipal = { ...identity, id, assertCurrent, meteredByGroup: true,
      ...(original.providerGrant ? { providerGrant: { ...original.providerGrant, groupMember: true, backendId: member.nativeBackendId, providerId: member.providerId, modelIds: models, assertCurrent } } : {}) };
    const base = this.options.base;
    const pollingPrincipal: HostedAgentPrincipal = { id, deviceId: original.deviceId, trust: original.trust,
      assertCurrent: () => { if (this.#closed) throw new HostedAgentHostError("UNAVAILABLE"); } };
    const client: NativeClient = { open: async input => ({ virtualRoot: (await base.begin(principal, input)).workspaceRoot }), call: (_run, call, command) => base.call(principal, entry.input.runId, call, command),
      // Base Host rechecks every entry's original authority. The multiplexing
      // reader itself must not inherit the lifetime of the first attached run.
      poll: (cursors, signal) => base.poll(pollingPrincipal, cursors, signal), reply: (run, request, value) => base.reply(pollingPrincipal, run, request, value), readArtifact: (run, id, offset, maximum) => base.readArtifact(pollingPrincipal, run, id, offset, maximum) };
    const poolKey = JSON.stringify(["local", id]), poller = this.#pools.get(poolKey) ?? new HostedAgentPoller(client); this.#pools.set(poolKey, poller);
    return { client, poller, assertCurrent, close: () => base.closePrincipal(principal) };
  }
  #pump(entry: Entry): void {
    const capture = entry.capture!, key = hash([entry.principal.id, entry.principal.deviceId, entry.binding!.member.key, entry.principal.providerGrant?.recipient]);
    const dedicated = !!entry.input.localApplicationTools && !capture.poller;
    const poller = dedicated ? new HostedAgentPoller(capture.client) : capture.poller ?? this.#pools.get(key) ?? new HostedAgentPoller(capture.client);
    if (dedicated) entry.privatePoller = poller;
    else if (!capture.poller) this.#pools.set(key, poller);
    const port = poller.attach(entry.input.runId); entry.port = port;
    const attempt = new AbortController(); entry.attempt = attempt; const signal = AbortSignal.any([entry.lifetime.signal, attempt.signal]);
    entry.pump = (async () => {
      let cursor = 0;
      for (;;) {
        const batch = await port.poll(cursor, signal); this.#assertEntry(entry);
        for (const frame of batch.frames) {
          if (frame.sequence !== cursor + 1) throw new HostedAgentHostError("CONFLICT"); cursor = frame.sequence;
          if (frame.payload.kind === "event") {
            const { event, operationId } = frame.payload;
            const current = operationId === undefined || operationId === entry.turnUsage?.id;
            if (current) entry.turnUsage?.observe(event, frame.payload.metadata);
            if (current && event.type === "usage") entry.lastUsage = event.usage;
            if (event.type === "error" && event.terminal && entry.startupComplete) this.#offer(entry, event.error);
            if (current && event.type === "done") { await this.#finishTurn(entry, true); if (event.outcome === "completed") this.options.runtime.router.clearTurn(this.#session(entry)); }
          }
          entry.exchange.forward(this.#up(entry, frame.payload) as HostedAgentFrame["payload"]);
          if (frame.payload.kind === "event" && frame.payload.event.type === "message_complete") {
            entry.principal.localApplicationMessage?.(entry.input.runId, frame.payload.event, frame.payload.operationId);
          }
        }
        if (batch.cursor !== cursor) throw new HostedAgentHostError("CONFLICT");
        if (batch.finished) { if (entry.startupComplete) entry.exchange.finish(); return; }
      }
    })().catch(error => { if (!signal.aborted && entry.closed === undefined && entry.startupComplete) {
      try { this.#assertEntry(entry); } catch {
        // Revocation retires delivery before cleanup. Reporting another frame
        // through that same stale exchange would reject the cleanup's pump.
        entry.lifetime.abort(); entry.port?.detach(); entry.exchange.close();
        void this.#close(entry).catch(() => {});
        return;
      }
      const activeTurn = entry.turn !== undefined;
      const failure = activeTurn && entry.acceptedTurn !== entry.turn ? unknown().publicError
        : { code: "HOSTED_SOURCE_DISCONNECTED", message: "The group member connection ended.", phase: "transport", retryable: !activeTurn,
          stateMayHaveChanged: activeTurn, recovery: "Wait for the original task to reconnect or hand off." } as const;
      this.#offer(entry, failure);
      entry.exchange.emit({ type: "error", terminal: true, error: failure }); entry.exchange.emit({ type: "done", outcome: "failed" }); }
      void error; if (!signal.aborted && entry.startupComplete) entry.exchange.finish(); });
    // Cleanup still awaits this original promise. Observe a failure immediately
    // without changing its rejection or releasing any native ownership.
    void entry.pump.catch(() => {});
  }
  #liveMember(entry: Entry): ProviderGroupMember {
    const binding = entry.binding!, bound = binding.member;
    if (entry.application?.direct) { entry.application.assertCurrent(bound, binding.modelId); return bound; }
    const member = this.options.runtime.store.snapshot(binding.group).config?.members.find(row => row.key === bound.key);
    if (!member || member.paused || member.kind !== bound.kind || member.nodeId !== bound.nodeId || member.backendId !== bound.backendId
      || member.nativeBackendId !== bound.nativeBackendId || member.providerId !== bound.providerId
      || hash(member.received ?? null) !== hash(bound.received ?? null)) throw closedFailure("The selected Provider group member is unavailable.");
    return member;
  }
  async #beforeSend(entry: Entry, percent?: number): Promise<void> {
    const binding = entry.binding!, member = this.#liveMember(entry);
    const source = this.options.runtime.directory.sourceForMember(member);
    const status = await this.options.runtime.directory.read(member, { agentKind: source?.agentKind ?? "", modelId: binding.modelId, ownTask: false, fresh: true,
      ...(entry.principal.providerGrant?.recipient ? { recipient: entry.principal.providerGrant.recipient } : {}) }, entry.lifetime.signal);
    this.#liveMember(entry);
    if (status.available && !belowQuotaReserve(status.quota, percent)
      && !this.options.runtime.store.cooling(binding.group, this.#now()).some(row => row.memberKey === binding.member.key && (!row.modelId || row.modelId === binding.modelId))) { status.assertCurrent(); return; }
    this.#offer(entry, { code: "HOSTED_AGENT_UNAVAILABLE" }); throw closedFailure("The selected Provider group member is unavailable.");
  }
  #offer(entry: Entry, error: unknown): void {
    const binding = entry.binding; if (!binding || !entry.startupComplete || entry.offered) return;
    const runtime = this.options.runtime, group = runtime.store.snapshot(binding.group), decision = decideProviderGroupFailure(providerGroupFailureSignals(error), "run");
    if (!group.config?.autoSwitch || !group.config.members.some(member => member.key === binding.member.key) || decision.action !== "switch") return;
    runtime.router.markTried(this.#session(entry), binding.member.key); runtime.router.cool(binding.group, binding.member, binding.modelId, providerGroupFailureSignals(error), decision);
    if (group.config.members.every(member => runtime.router.tried(this.#session(entry)).has(member.key))) return;
    entry.offered = true; const value = randomBytes(32).toString("hex"); this.#offers.set(value, { principal: entry.principal.id, device: entry.principal.deviceId, session: entry.input.sessionId, target: entry.input.targetId,
      backend: entry.input.backendId, provider: entry.input.providerId, model: binding.outerModelId, at: this.#now() }); entry.exchange.forward({ kind: "group_switch", offer: value });
  }
  #settleUsage(entry: Entry, turn: string, snapshot: UsageSnapshot | undefined): void {
    const at = this.#now();
    this.options.runtime.store.store.transaction(() => {
      this.options.runtime.usage.usage.finishNative(turn, snapshot, at);
      if (entry.principal.trust === "owner") this.#ownerLimits.finish(turn, snapshot, at);
    });
  }
  async #finishTurn(entry: Entry, settled: boolean): Promise<void> {
    const turn = entry.turn; if (!turn) return;
    const usage = entry.turnUsage;
    let last = entry.lastUsage;
    try {
      const state = await entry.capture?.client.call(entry.input.runId, randomUUID(), { kind: "state" }, entry.lifetime.signal) as NativeSessionState | undefined;
      if (state?.usage) last = state.usage;
    } catch { /* Keep the last actual SDK observation and its completeness flags. */ }
    if (entry.turn !== turn) return;
    this.#settleUsage(entry, turn, usage?.result(last, settled) ?? last);
    entry.turn = undefined; entry.acceptedTurn = undefined; entry.turnUsage = undefined;
    this.options.runtime.leases.ended(this.#session(entry));
  }
  #attribution(entry: Entry) {
    const member = entry.binding!.member, recipient = entry.principal.providerGrant?.recipient;
    return { group: entry.binding!.group, memberKey: member.key, backendId: member.backendId, providerId: member.providerId,
      modelId: entry.binding!.modelId,
      ...(recipient && entry.binding!.modelId !== entry.binding!.outerModelId ? { sharedModelId: entry.binding!.outerModelId } : {}),
      nodeId: member.nodeId, nodeName: member.displayName, partyId: entry.principal.trust === "guest" ? recipient?.memberId ?? entry.principal.id : this.options.runtime.store.ownerKey,
      partyName: entry.principal.trust === "guest" ? recipient?.name || "Guest" : this.options.runtime.nodeName(),
      agentKind: this.options.runtime.directory.sources().find(source => source.backendId === member.backendId && source.providerId === member.providerId)?.agentKind ?? "native" };
  }
  #result(entry: Entry, result: unknown): unknown {
    const value = this.#up(entry, result); if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const object = value as Record<string, unknown>; if (typeof object["providerId"] === "string") return { ...object, providerId: entry.input.providerId, ...(typeof object["modelId"] === "string" ? { modelId: entry.binding!.outerModelId } : {}) }; return value;
  }
  #up(entry: Entry, value: unknown): unknown { return mapPaths(value, entry.actualRoot, entry.virtualRoot); }
  #down(entry: Entry, value: unknown): unknown { return mapPaths(value, entry.virtualRoot, entry.actualRoot); }
  #close(entry: Entry): Promise<void> {
    if (entry.closed !== undefined) return Promise.resolve();
    return entry.closing ??= (async () => {
      entry.lifetime.abort(); entry.port?.detach(); entry.exchange.finish(); await this.#closeNative(entry); await entry.opening.catch(() => {}); await this.#closeNative(entry);
      await entry.pump;
      const binding = this.options.runtime.store.hostedBinding(entry.scope);
      if (entry.capture && binding && binding.phase !== "admission_rejected") this.options.runtime.store.settleHostedBinding(entry.scope, "closed");
      if (entry.turn) {
        this.#settleUsage(entry, entry.turn, entry.turnUsage?.result(entry.lastUsage, false) ?? entry.lastUsage);
        entry.turn = undefined; entry.acceptedTurn = undefined; entry.turnUsage = undefined;
      }
      this.options.runtime.leases.ended(this.#session(entry)); entry.closed = this.#now(); this.#notify();
    })().finally(() => { entry.closing = undefined; });
  }
  async #closeNative(entry: Entry): Promise<void> {
    entry.attempt?.abort(); entry.port?.detach();
    if (entry.privatePoller) { await entry.privatePoller.close(); entry.privatePoller = undefined; }
    if (entry.capture) await entry.capture.close(entry.input.runId, AbortSignal.timeout(30_000));
    await entry.pump;
  }
  #assert(principal: HostedAgentPrincipal): void { if (this.#closed) throw new HostedAgentHostError("UNAVAILABLE"); principal.assertCurrent(); principal.providerGrant?.assertCurrent(); }
  #assertEntry(entry: Entry, caller?: HostedAgentPrincipal): void {
    if (caller && (caller.id !== entry.principal.id || caller.deviceId !== entry.principal.deviceId || caller.trust !== entry.principal.trust)) throw new HostedAgentHostError("ACCESS_DENIED");
    this.#assert(entry.principal); if (entry.closed !== undefined) throw new HostedAgentHostError("UNAVAILABLE");
    entry.application?.assertCurrent(entry.binding?.member, entry.binding?.modelId);
    entry.lifetime.signal.throwIfAborted();
  }
  #entry(principal: HostedAgentPrincipal, runId: string): Entry { const entry = this.#entries.get(this.#key(principal, runId)); if (!entry) throw new HostedAgentHostError("UNAVAILABLE"); this.#assertEntry(entry, principal); return entry; }
  #key(principal: HostedAgentPrincipal, runId: string): string { return JSON.stringify([principal.id, runId]); }
  #session(entry: Entry): string { return hash([entry.principal.id, entry.principal.deviceId, entry.input.sessionId, entry.input.targetId, entry.input.backendId, entry.input.providerId]); }
  #now(): number { return this.options.now?.() ?? Date.now(); }
  #notify(): void { for (const wake of [...this.#wake]) wake(); }
}
export function createProviderGroupHostedEndpoint(options: ProviderGroupHostedOptions): ProviderGroupHostedEndpoint { return new ProviderGroupHostedEndpoint(options); }
function executesDirectly(principal: HostedAgentPrincipal): boolean {
  return principal.providerGrant?.groupMember === true || principal.providerGrant?.reshare === true;
}
function hash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function workflowAuthority(principal: HostedAgentPrincipal, binding: ProviderGroupHostedBinding): string {
  const member = binding.member, grant = principal.providerGrant, owner = grant?.cleanupOwner, received = member.received;
  return hash([principal.id, principal.deviceId, principal.trust, binding.group.backendId, binding.group.providerId,
    member.key, member.kind, member.nodeId, member.backendId, member.nativeBackendId, member.providerId,
    received ? [received.joinId, received.shareId, received.memberId, received.generation, received.hostServerId, received.nativeBackendId, received.providerId] : null,
    owner ? [owner.shareId, owner.memberId, owner.incarnation, owner.cleanupKey] : grant?.cleanupKey ?? null]);
}
function unknown(): JokoError { return new JokoError({ code: "NATIVE_DISPATCH_UNKNOWN", message: "The original native group effect could not be confirmed.", phase: "session_start", retryable: false, stateMayHaveChanged: true, recovery: "Inspect the original native context before another creation." }); }
function closedFailure(message: string): JokoError { return new JokoError({ code: "HOSTED_AGENT_UNAVAILABLE", message, phase: "dispatch", retryable: true, stateMayHaveChanged: false, recovery: "Use the offered native handoff." }); }
async function allClosed(promises: readonly Promise<unknown>[]): Promise<void> { const results = await Promise.allSettled(promises); if (results.some(result => result.status === "rejected")) throw new HostedAgentHostError("UNAVAILABLE"); }
function mapPaths(value: unknown, from: string | undefined, to: string | undefined): unknown {
  if (!from || !to || from === to) return value;
  if (typeof value === "string") {
    const variants = [...new Set([from, from.replace(/\\/gu, "/"), from.replace(/\//gu, "\\")])]; let result = value;
    for (const source of variants) { let offset = 0, output = "";
      for (;;) { const index = result.indexOf(source, offset); if (index < 0) break; const after = result[index + source.length]; output += result.slice(offset, index) + (after === undefined || !/[\p{L}\p{N}_.-]/u.test(after) ? to : source); offset = index + source.length; }
      result = output + result.slice(offset);
    } return result;
  }
  if (Array.isArray(value)) return value.map(item => mapPaths(item, from, to));
  if (!value || typeof value !== "object") return value;
  const opaque = new Set(["id", "runId", "sessionId", "targetId", "backendId", "providerId", "modelId", "nativeSessionId", "opaqueRef", "sha256", "inputFingerprint", "data", "base64"]);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, opaque.has(key) ? item : mapPaths(item, from, to)]));
}
