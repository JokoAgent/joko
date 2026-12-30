import { createHash } from "node:crypto";
import { assertProviderGroupConfig, groupKey, providerGroupCapacity, SessionRuntimeHandoffStore, type ProviderGroupConfig, type ProviderGroupKey, type ProviderGroupMember, type ProviderGroupSnapshot } from "@joko/store";
import type { SessionRuntimeProfile } from "./session-runtime-control.js";
import { ProviderGroupRouter, type ProviderGroupAssignment, type ProviderGroupPick } from "./provider-group-router.js";
import { decideProviderGroupFailure, describeProviderGroupFailure, providerGroupFailureSignals, PROVIDER_GROUP_SUPERSEDED_ERROR,
  ProviderGroupUnavailableError, type ProviderGroupFailureSignals } from "./provider-group-failure-policy.js";
import type { ProviderSharingDirectoryPort, ProviderSharingRecipient } from "./provider-sharing-ports.js";
import { providerGroupRebalanceTarget, type ProviderGroupQuota } from "./provider-group-quota.js";
import type { ProviderGroupMemberStatus } from "./provider-group-directory.js";
import { isLocalOpenAiPool, localOpenAiPoolKey } from "./local-openai-pool.js";
import { supportsSubscriptionFastPolicy } from "./provider-fast-policy.js";
import { providerReconnectLimit, type ProviderReconnectProgress } from "./paired-codex-queue.js";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";

const REBALANCE_CHOICE_KEY = "provider.group-rebalance-choice.v1", REBALANCE_REMEMBER_KEY = "provider.group-rebalance-auto.v1", REBALANCE_BACKOFF_KEY = "provider.group-rebalance-backoff.v1";
export interface ProviderGroupRebalanceChoice { readonly suggestionKey: string; readonly remember: boolean; }
export interface ProviderGroupRebalanceSuggestion {
  readonly suggestionKey: string; readonly group: ProviderGroupKey; readonly fromMemberKey: string; readonly toMemberKey: string;
  readonly fromLabel: string; readonly toLabel: string; readonly currentQuota: ProviderGroupQuota; readonly targetQuota: ProviderGroupQuota;
  readonly automatic: boolean; readonly generation: bigint;
}
interface AcceptedRebalance {
  readonly format: 1; readonly sessionId: string; readonly queueItemId: string; readonly operationId: string; readonly at: number;
  readonly key: string; readonly group: ProviderGroupKey; readonly groupRevision: string; readonly from: string; readonly to: string;
  readonly sourceProfile: SessionRuntimeProfile; readonly sourceGeneration: number; readonly nativeFingerprint: string;
  readonly phase: "accepted" | "started" | "restoring" | "settled"; readonly handoffGeneration?: number;
}

export interface ProviderGroupSession {
  readonly sessionId: string; readonly profile: SessionRuntimeProfile; readonly agentKind: string;
  readonly logicalModelId?: string; readonly eligible: boolean; readonly dispatchUnknown: boolean;
}
export interface ProviderGroupRecoveryLease {
  isCurrent(): boolean;
  /** Reinspect the original native binding after its persisted quota wait. */
  readonly retryAfterQuota?: boolean;
  readonly handoff?: ProviderGroupRecoveryHandoff;
  readonly onHandoffPrepared?: (handoff: ProviderGroupRecoveryHandoff) => void;
}
export interface ProviderGroupRecoveryHandoff {
  readonly generation: number; readonly group: ProviderGroupKey; readonly groupRevision: string;
  readonly memberKey: string; readonly profile: SessionRuntimeProfile;
}
export interface ProviderGroupSessionPort {
  read(sessionId: string): ProviderGroupSession | undefined;
  /** This must perform and adopt the existing native runtime handoff. A staged
   * intent alone is not a successful switch and must not commit the binding. */
  handoff(sessionId: string, profile: SessionRuntimeProfile, options: {
    readonly isCurrent: () => boolean; readonly beforeSend: boolean; readonly fresh?: boolean; readonly localAccounts?: boolean;
    readonly recoverGeneration?: number; readonly onPrepared?: (generation: number) => void;
  }): Promise<"committed" | "unknown">;
  continue(sessionId: string, lease: ProviderGroupRecoveryLease, options: {
    readonly cause: string; readonly switched: boolean; readonly isCurrent: () => boolean;
  }): Promise<void>;
  status(sessionId: string, value: "switching" | "idle" | "unavailable"): void;
  reconnecting?(sessionId: string, progress: ProviderReconnectProgress | undefined): void;
}
export interface ProviderGroupServiceOptions {
  readonly router: ProviderGroupRouter; readonly sessions: ProviderGroupSessionPort;
  readonly sharing?: ProviderSharingDirectoryPort;
  readonly providerRestarting?: (member: ProviderGroupMember) => boolean;
  readonly ownedRecipients?: (group: ProviderGroupKey) => readonly ProviderSharingRecipient[];
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly log?: (event: Readonly<Record<string, unknown>>) => void;
}
export interface ProviderGroupStartInput {
  readonly sessionId: string; readonly profile: SessionRuntimeProfile; readonly agentKind: string;
  readonly logicalModelId?: string; readonly group?: ProviderGroupKey;
}
/** One owner runtime supplies management, task routing and failure handling.
 * There is no inference endpoint and no second native-history implementation. */
export class ProviderGroupService {
  readonly #epochs = new Map<string, number>();
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #reconnects = new Map<string, Map<string, { used: number; at: number }>>();
  readonly #reconnectOwners = new Map<string, object>();
  readonly #closed = new AbortController();
  constructor(readonly options: ProviderGroupServiceOptions) {}
  get router(): ProviderGroupRouter { return this.options.router; }
  snapshot(group: ProviderGroupKey): ProviderGroupSnapshot { return this.router.store.snapshot(group); }
  supportsFastPolicy(group: ProviderGroupKey): boolean {
    try { return supportsSubscriptionFastPolicy(this.router.store.store.getBackend(group.backendId).descriptor, group.providerId); }
    catch { return false; }
  }
  list(): readonly ProviderGroupSnapshot[] { return this.router.store.list().filter(group => !isLocalOpenAiPool(group)); }
  configuredLocalAccountPool(route: ProviderGroupKey): ProviderGroupKey | undefined {
    const pool = localOpenAiPoolKey(route);
    return this.snapshot(pool).config ? pool : undefined;
  }
  async rebalanceSuggestion(sessionId: string, generation: bigint, signal: AbortSignal): Promise<ProviderGroupRebalanceSuggestion | undefined> {
    const original = this.router.store.store.getSession(sessionId).descriptor;
    if (BigInt(original.binding.generation) !== generation) throw new Error("The task generation changed.");
    if (this.router.store.store.listRuns({ sessionId, activeOnly: true, limit: 1 }).length) return undefined;
    const context = await this.#rebalanceContext(sessionId, signal);
    if (!context || BigInt(context.sourceGeneration) !== generation) return undefined;
    const targetKey = providerGroupRebalanceTarget(context.current.quota, context.candidates.map(candidate => ({ key: candidate.member.key, quota: candidate.quota })), this.router.now());
    const target = context.candidates.find(candidate => candidate.member.key === targetKey); if (!target) return undefined;
    return { suggestionKey: this.#rebalanceKey(sessionId, context.session.profile, context.snapshot, context.current.member.key, target.member.key),
      group: { backendId: context.snapshot.backendId, providerId: context.snapshot.providerId }, fromMemberKey: context.current.member.key, toMemberKey: target.member.key,
      fromLabel: context.current.member.displayName, toLabel: target.member.displayName, currentQuota: context.current.quota, targetQuota: target.quota,
      automatic: this.router.store.store.findSetting("service", sessionId, REBALANCE_REMEMBER_KEY)?.value === true, generation };
  }
  /** Called only inside the original send/Queue transaction, before runtime work. */
  acceptRebalance(sessionId: string, queueItemId: string, operationId: string, choice: ProviderGroupRebalanceChoice): void {
    if (!/^rebalance_[a-f0-9]{64}$/u.test(choice.suggestionKey) || typeof choice.remember !== "boolean") throw new Error("The quota balancing choice is invalid.");
    const session = this.options.sessions.read(sessionId), binding = this.router.store.binding(sessionId), source = this.router.store.store.getSession(sessionId).descriptor;
    const snapshot = binding && this.snapshot(binding.group);
    if (!session?.eligible || session.dispatchUnknown || !binding || !snapshot?.config) throw new Error("The original quota balancing source is unavailable.");
    const target = snapshot.config.members.find(member => this.#matchesRebalanceKey(choice.suggestionKey, sessionId, session.profile, snapshot, binding.memberKey, member.key));
    if (!target || target.key === binding.memberKey) throw new Error("The original quota balancing proposal expired or changed.");
    const record: AcceptedRebalance = { format: 1, sessionId, queueItemId, operationId, at: this.router.now(), key: choice.suggestionKey,
      group: binding.group, groupRevision: snapshot.revision.toString(), from: binding.memberKey, to: target.key, sourceProfile: session.profile,
      sourceGeneration: source.binding.generation, nativeFingerprint: fingerprint(source.binding.opaqueRef), phase: "accepted" };
    this.router.store.store.setSetting("service", queueItemId, REBALANCE_CHOICE_KEY, record);
    if (choice.remember) this.router.store.store.setSetting("service", sessionId, REBALANCE_REMEMBER_KEY, true);
  }
  async reconcileSharing(signal: AbortSignal): Promise<void> {
    const groups = new Map([...this.router.store.pendingCleanup(), ...this.router.store.list()].map(group => [groupKey(group), group]));
    for (const group of groups.values()) if (!isLocalOpenAiPool(group)) await this.#syncReshares(group, [], group.config?.members ?? [], signal);
  }
  async candidates(group: ProviderGroupKey, signal: AbortSignal): Promise<ReturnType<ProviderGroupRouter["directory"]["candidates"]>> {
    await this.router.directory.refresh(signal); return this.router.directory.candidates(group);
  }
  async update(group: ProviderGroupKey, config: ProviderGroupConfig | undefined, expectedRevision: bigint, signal: AbortSignal,
    assertCurrent?: () => void): Promise<ProviderGroupSnapshot> {
    assertCurrent?.();
    if (config !== undefined) assertProviderGroupConfig(config);
    const previous = this.snapshot(group);
    if (config?.members.length) {
      const candidates = await this.candidates(group, signal);
      for (const member of config.members) {
        const actual = candidates.find(candidate => candidate.key === member.key);
        if (!actual || actual.backendId !== member.backendId || actual.nativeBackendId !== member.nativeBackendId || actual.providerId !== member.providerId || actual.nodeId !== member.nodeId || actual.kind !== member.kind
          || JSON.stringify(actual.received) !== JSON.stringify(member.received)) throw new Error("A Provider group member no longer matches its authorized source.");
        actual.assertCurrent();
      }
    }
    signal.throwIfAborted();
    // Saving a full group also echoes the dormant owner's preference. Only a
    // current subscription can change it, including resetting it to unset.
    if (config && config.allowFast !== previous.config?.allowFast && !this.supportsFastPolicy(group)) {
      throw new Error("The original Provider group does not support a subscription Fast preference.");
    }
    assertCurrent?.();
    const snapshot = this.router.store.update(group, config, expectedRevision);
    // Configuration and release markers are already durable. Failures in the
    // original issuer's reshare bookkeeping must not resurrect removed members.
    await this.#syncReshares(group, previous.config?.members ?? [], snapshot.config?.members ?? [], signal).catch(() => {});
    return snapshot;
  }
  async assignBeforeStart(input: ProviderGroupStartInput, signal: AbortSignal): Promise<ProviderGroupAssignment | undefined> {
    if (this.router.store.bindingRecord(input.sessionId)?.released) return undefined;
    const route = input.group ?? { backendId: input.profile.backendId, providerId: input.profile.providerId };
    await this.router.prepare(route, this.#signal(signal));
    const group = this.snapshot(route).config ? route : !input.group ? this.configuredLocalAccountPool(route) : undefined;
    if (!group) return undefined;
    return this.router.pick({ ...input, group, modelId: input.profile.modelId, ownTask: true }, this.#signal(signal));
  }
  async nextAfterStartFailure(input: ProviderGroupStartInput, previous: ProviderGroupAssignment, error: unknown, signal: AbortSignal): Promise<ProviderGroupAssignment | undefined> {
    const signals = providerGroupFailureSignals(error), decision = decideProviderGroupFailure(signals, "start");
    this.options.log?.(describeProviderGroupFailure(signals, decision)); previous.release();
    if (decision.action !== "switch" || !this.snapshot(previous.group).config?.autoSwitch) return undefined;
    this.router.markTried(input.sessionId, previous.member.key); this.router.cool(previous.group, previous.member, previous.profile.modelId, signals, decision);
    if (signals.code === "HOSTED_AGENT_CAPACITY_REJECTED" && signals.stateMayHaveChanged === false) {
      for (const member of this.snapshot(previous.group).config?.members ?? []) {
        if (member.nodeId === previous.member.nodeId) this.router.markTried(input.sessionId, member.key);
      }
    }
    if (decision.connection && await this.#recoverConnection(input.sessionId, previous.group, previous.member, input, decision.connection, () => true, this.#signal(signal))) {
      // A failed start has no committed native effect; use a new exact selection
      // of this same recovered member, without widening the attempted set.
      this.router.unmarkTried(input.sessionId, previous.member.key);
    }
    return this.router.pick({ ...input, group: previous.group, modelId: input.profile.modelId, ownTask: true, fresh: true }, this.#signal(signal));
  }
  async resolveSwitchTarget(sessionId: string, group: ProviderGroupKey, profile: SessionRuntimeProfile, signal: AbortSignal): Promise<ProviderGroupAssignment> {
    const session = this.options.sessions.read(sessionId); if (!session?.eligible || session.dispatchUnknown) throw new ProviderGroupUnavailableError();
    return this.router.pick({ sessionId, group, profile, agentKind: session.agentKind, modelId: profile.modelId, ownTask: true,
      ...(session.logicalModelId === undefined ? {} : { logicalModelId: session.logicalModelId }), fresh: true }, this.#signal(signal));
  }
  beforeSend(sessionId: string, signal: AbortSignal, queueItemId?: string, assertQueueCurrent?: () => void): Promise<void> {
    return this.#serialize(sessionId, async () => {
      const session = this.options.sessions.read(sessionId); if (!session?.eligible) return;
      if (session.dispatchUnknown) throw unknownEffect();
      const priorChoice = queueItemId === undefined ? undefined : this.router.store.store.findSetting<AcceptedRebalance>("service", queueItemId, REBALANCE_CHOICE_KEY)?.value;
      if (queueItemId && (priorChoice?.phase === "started" || priorChoice?.phase === "restoring")) {
        await this.#rebalanceBeforeSend(sessionId, queueItemId, this.#signal(signal)); return;
      }
      const assertGroupCurrent = this.#current(sessionId);
      const current = () => {
        assertGroupCurrent();
        assertQueueCurrent?.();
      };
      current();
      const initialRecord = this.router.store.bindingRecord(sessionId);
      const existingGroup = this.router.store.binding(sessionId)?.group
        ?? (!initialRecord?.released && initialRecord?.memberRemoved ? initialRecord.binding?.group : undefined);
      if (existingGroup) await this.router.prepare(existingGroup, this.#signal(signal));
      current();
      const binding = this.router.store.binding(sessionId);
      if (!binding) {
        const record = this.router.store.bindingRecord(sessionId);
        // Explicitly released tasks are not implicitly adopted on a later send.
        if (record?.released) return;
        if (record?.memberRemoved && record.binding) {
          const group = this.snapshot(record.binding.group);
          if (!group.config) return;
          if (!group.config.autoSwitch) throw new ProviderGroupUnavailableError();
          this.router.markTried(sessionId, record.binding.memberKey);
          await this.#switchCandidates(session, record.binding.group, current, true, this.#signal(signal));
          return;
        }
        const prepared = await this.assignBeforeStart(session, signal); if (!prepared) return;
        try { await this.#adopt(sessionId, prepared, true, current, signal); } finally { prepared.release(); }
        return;
      }
      const group = this.snapshot(binding.group); if (!group.config) return;
      const member = group.config.members.find(member => member.key === binding.memberKey); if (!member) return;
      const request = this.#request(session, true), status = await this.router.readMember(binding.group, member, request, this.#signal(signal));
      current();
      const cooling = () => this.router.store.cooling(binding.group, this.router.now()).some(row => row.memberKey === member.key && (row.modelId === undefined || row.modelId === status.model?.modelId));
      if (status.available && !cooling()) {
        status.assertCurrent();
        if (status.localAccountKind === "subscription" && status.quota.limited) {
          if (!group.config.autoSwitch) return;
          let replacement: ProviderGroupAssignment | undefined;
          try {
            replacement = await this.router.pick({ ...session, ...request, group: binding.group, exclude: new Set([member.key]),
              subscriptionPlanOnly: true }, this.#signal(signal));
          } catch (error) { if (!(error instanceof ProviderGroupUnavailableError)) throw error; }
          if (replacement) {
            try { await this.#adopt(sessionId, replacement, true, current, signal); }
            finally { replacement.release(); }
            return;
          }
          // A full plan window alone cannot move a live native task to a metered API Key.
          signal.throwIfAborted(); current(); status.assertCurrent();
          if (this.snapshot(binding.group).revision !== group.revision || this.router.store.binding(sessionId)?.memberKey !== member.key) throw new ProviderGroupUnavailableError();
          if (!cooling()) return;
        } else {
          if (queueItemId) await this.#rebalanceBeforeSend(sessionId, queueItemId, this.#signal(signal));
          return;
        }
      }
      if (!group.config.autoSwitch) {
        const quotaCooling = this.router.store.cooling(binding.group, this.router.now()).filter(row => row.memberKey === member.key && row.cause === "usage-limit"
          && (row.modelId === undefined || row.modelId === status.model?.modelId)).map(row => row.until);
        throw new ProviderGroupUnavailableError(status.quota.limited ? status.quota.resetAt : quotaCooling.length ? Math.max(...quotaCooling) : undefined);
      }
      if (!status.reachable && await this.#recoverConnection(sessionId, binding.group, member, session, "check", current, this.#signal(signal))) return;
      this.router.markTried(sessionId, member.key);
      await this.#switchCandidates(session, binding.group, current, true, this.#signal(signal));
    });
  }
  #rebalanceKey(sessionId: string, profile: SessionRuntimeProfile, snapshot: ProviderGroupSnapshot, from: string, to: string, bucket = Math.floor(this.router.now() / (5 * 60_000))): string {
    const source = this.router.store.store.getSession(sessionId).descriptor;
    return "rebalance_" + createHash("sha256").update(JSON.stringify([1, sessionId, source.targetId, source.binding.generation,
      fingerprint(source.binding.opaqueRef), [profile.backendId, profile.providerId, profile.modelId, profile.effort ?? null, profile.fastMode], groupKey(snapshot), snapshot.revision.toString(), from, to, bucket])).digest("hex");
  }
  #matchesRebalanceKey(key: string, sessionId: string, profile: SessionRuntimeProfile, snapshot: ProviderGroupSnapshot, from: string, to: string): boolean {
    const bucket = Math.floor(this.router.now() / (5 * 60_000));
    return [bucket, bucket - 1].some(value => this.#rebalanceKey(sessionId, profile, snapshot, from, to, value) === key);
  }
  async #rebalanceContext(sessionId: string, signal: AbortSignal) {
    const session = this.options.sessions.read(sessionId), binding = this.router.store.binding(sessionId), native = new SessionRuntimeHandoffStore(this.router.store.store);
    if (!session?.eligible || session.dispatchUnknown || !binding || native.read(sessionId)?.pending) return undefined;
    const originalSource = this.router.store.store.getSession(sessionId).descriptor, originalFingerprint = fingerprint(originalSource.binding.opaqueRef);
    await this.router.prepare(binding.group, signal);
    const snapshot = this.snapshot(binding.group), member = snapshot.config?.members.find(member => member.key === binding.memberKey); if (!snapshot.config || !member) return undefined;
    const request = this.#request(session, true);
    const statuses = await Promise.all(snapshot.config.members.map(candidate => this.router.readMember(binding.group, candidate, request, signal)));
    signal.throwIfAborted(); const actualSession = this.options.sessions.read(sessionId), actual = this.router.store.store.getSession(sessionId).descriptor;
    if (!actualSession?.eligible || actualSession.dispatchUnknown || !sameRoute(session.profile, actualSession.profile)
      || actual.binding.generation !== originalSource.binding.generation || fingerprint(actual.binding.opaqueRef) !== originalFingerprint
      || this.snapshot(binding.group).revision !== snapshot.revision || this.router.store.binding(sessionId)?.memberKey !== member.key) return undefined;
    const cooling = this.router.store.cooling(binding.group, this.router.now());
    const supports = (status: ProviderGroupMemberStatus) => status.available && status.model
      && (session.profile.effort === undefined || status.model.thinkingLevels.includes(session.profile.effort))
      && (session.profile.fastMode === false || (session.profile.fastMode === "ultrafast" ? status.model.supportsUltrafastMode : status.model.supportsFastMode))
      && !cooling.some(row => row.memberKey === status.member.key && (row.modelId === undefined || row.modelId === status.model?.modelId));
    const current = statuses.find(status => status.member.key === member.key);
    if (!current || !supports(current)) return undefined; current.assertCurrent();
    const candidates = statuses.filter(status => status.member.nodeId !== member.nodeId && supports(status)
      && !status.member.paused && this.router.leases.count(status.member.key, status.running) < providerGroupCapacity(status.member)
      && !this.#rebalanceBackoff(binding.group, status.member.key));
    for (const candidate of candidates) candidate.assertCurrent();
    return { session, snapshot, current, candidates, sourceGeneration: actual.binding.generation };
  }
  #rebalanceBackoff(group: ProviderGroupKey, memberKey: string): boolean {
    const id = JSON.stringify([this.router.store.ownerKey, groupKey(group), memberKey]);
    const value = this.router.store.store.findSetting<{ readonly until: number }>("service", id, REBALANCE_BACKOFF_KEY)?.value;
    if (value && Number.isFinite(value.until) && value.until > this.router.now()) return true;
    return false;
  }
  async #rebalanceBeforeSend(sessionId: string, queueItemId: string, signal: AbortSignal): Promise<void> {
    const store = this.router.store.store, setting = store.findSetting<AcceptedRebalance>("service", queueItemId, REBALANCE_CHOICE_KEY);
    if (!setting) return;
    let record = setting.value;
    if (!record || record.format !== 1 || record.sessionId !== sessionId || record.queueItemId !== queueItemId || !["accepted", "started", "restoring", "settled"].includes(record.phase)
      || record.operationId !== store.getQueueItem(queueItemId).operationId || !/^rebalance_[a-f0-9]{64}$/u.test(record.key)) throw unknownEffect();
    if (record.phase === "settled") return;
    const save = (patch: Partial<AcceptedRebalance>) => { record = { ...record, ...patch }; store.setSetting("service", queueItemId, REBALANCE_CHOICE_KEY, record); };
    const sessionCurrent = this.#current(sessionId);
    const current = () => {
      sessionCurrent(); signal.throwIfAborted();
      const item = store.getQueueItem(queueItemId), operation = store.getOperation(record.operationId);
      if (item.sessionId !== sessionId || item.state !== "accepted" || item.operationId !== record.operationId || operation.status !== "completed"
        || store.getQueueControl(sessionId).paused) throw new Error(PROVIDER_GROUP_SUPERSEDED_ERROR);
    }; current();
    const settled = () => save({ phase: "settled" });
    const backoff = () => store.setSetting("service", JSON.stringify([this.router.store.ownerKey, groupKey(record.group), record.to]), REBALANCE_BACKOFF_KEY, { format: 1, until: this.router.now() + 30 * 60_000 });
    if (record.phase === "restoring") {
      const result = await this.options.sessions.handoff(sessionId, record.sourceProfile, { beforeSend: true, isCurrent: () => isCurrent(current),
        recoverGeneration: record.handoffGeneration, onPrepared: generation => save({ handoffGeneration: generation }) });
      if (result !== "committed") throw unknownEffect(); settled(); return;
    }
    const recovering = record.phase === "started";
    if (!recovering) {
      if (this.router.now() - record.at > 5 * 60_000) { settled(); return; }
      const context = await this.#rebalanceContext(sessionId, signal).catch((error: unknown) => {
        current(); if (providerGroupFailureSignals(error).stateMayHaveChanged) throw error;
        backoff(); settled(); return undefined;
      });
      current();
      const target = context?.candidates.find(candidate => candidate.member.key === record.to);
      const source = store.getSession(sessionId).descriptor;
      if (!context || !target || context.snapshot.revision.toString() !== record.groupRevision || context.current.member.key !== record.from
        || source.binding.generation !== record.sourceGeneration || fingerprint(source.binding.opaqueRef) !== record.nativeFingerprint || !sameRoute(record.sourceProfile, context.session.profile)
        || !this.#matchesRebalanceKey(record.key, sessionId, context.session.profile, context.snapshot, record.from, record.to)
        || providerGroupRebalanceTarget(context.current.quota, [{ key: record.to, quota: target.quota }], this.router.now()) !== record.to) { settled(); return; }
    }
    const session = this.options.sessions.read(sessionId); if (!session?.eligible || session.dispatchUnknown) throw unknownEffect();
    const snapshot = this.snapshot(record.group); if (!snapshot.config || snapshot.revision.toString() !== record.groupRevision) { if (recovering) throw unknownEffect(); settled(); return; }
    let assignment: ProviderGroupAssignment;
    try {
      assignment = await this.router.pick({ ...session, group: record.group, modelId: session.profile.modelId, ownTask: true, fresh: true,
        exclude: new Set(snapshot.config.members.filter(member => member.key !== record.to).map(member => member.key)),
        ...(!recovering ? { quotaRebalanceFrom: record.from } : {}) }, signal);
    } catch (error) {
      if (recovering || providerGroupFailureSignals(error).stateMayHaveChanged) throw error;
      current(); backoff(); settled(); return;
    }
    try {
      current(); assignment.assertCurrent();
      if (assignment.member.key !== record.to) throw new ProviderGroupUnavailableError();
      if (recovering && record.handoffGeneration === undefined) {
        const pending = new SessionRuntimeHandoffStore(store).read(sessionId)?.pending, source = store.getSession(sessionId).descriptor;
        if (!pending && source.binding.generation === record.sourceGeneration && fingerprint(source.binding.opaqueRef) === record.nativeFingerprint) { backoff(); settled(); return; }
        if (!pending || pending.phase !== "pending" || !sameRoute(pending.profile, assignment.profile)
          || source.binding.generation !== record.sourceGeneration || fingerprint(source.binding.opaqueRef) !== record.nativeFingerprint) throw unknownEffect();
        save({ handoffGeneration: pending.generation });
      }
      this.options.sessions.status(sessionId, "switching"); save({ phase: "started" });
      const result = await this.options.sessions.handoff(sessionId, assignment.profile, { beforeSend: true, fresh: true, isCurrent: () => isCurrent(current) && isCurrent(assignment.assertCurrent),
        ...(recovering ? { recoverGeneration: record.handoffGeneration } : {}), onPrepared: generation => save({ handoffGeneration: generation }) });
      current();
      if (result !== "committed") {
        const pending = new SessionRuntimeHandoffStore(store).read(sessionId)?.pending;
        if (!pending || !["pending", "closed"].includes(pending.phase) || pending.generation !== record.handoffGeneration) throw unknownEffect();
        // No uncertain native effect is discarded. A confirmed close/create
        // failure restores the original native route through the same journal.
        backoff(); save({ phase: "restoring", handoffGeneration: undefined });
        const restored = await this.options.sessions.handoff(sessionId, record.sourceProfile, { beforeSend: true, isCurrent: () => isCurrent(current), onPrepared: generation => save({ handoffGeneration: generation }) });
        if (restored !== "committed") throw unknownEffect(); settled(); return;
      }
      assignment.assertCurrent(); assignment.commit(); settled();
    } catch (error) {
      const persisted = store.findSetting<AcceptedRebalance>("service", queueItemId, REBALANCE_CHOICE_KEY)?.value;
      if (persisted?.phase === "started" || persisted?.phase === "restoring" || providerGroupFailureSignals(error).stateMayHaveChanged) throw error;
      backoff(); settled();
    } finally { assignment.release(); if (isCurrent(current)) this.options.sessions.status(sessionId, "idle"); }
  }
  /** Manual recovery never advances to another destination if the one the
   * owner chose has changed. Its preview does not acquire a lease. */
  pluginContinuation(sessionId: string, lease: ProviderGroupRecoveryLease, signal: AbortSignal, options: {
    readonly canLeave: (member: ProviderGroupMember, signal: AbortSignal) => Promise<boolean>;
    readonly validate: (selection: ProviderGroupAssignment) => void;
    readonly apply?: { readonly memberKey: string; readonly admit: (commit: () => void) => void };
  }): Promise<ProviderGroupAssignment | undefined> {
    return this.#serialize(sessionId, async () => {
      const current = this.#current(sessionId, lease), combined = this.#signal(signal);
      current(); combined.throwIfAborted();
      const session = this.options.sessions.read(sessionId), binding = this.router.store.binding(sessionId);
      if (!session?.eligible || session.dispatchUnknown || session.agentKind !== ACP_ENGINE_KIND || !binding || binding.ownerNodeId
        || this.router.remote?.owns(binding.group) || binding.backendId !== session.profile.backendId
        || binding.providerId !== session.profile.providerId || binding.modelId !== session.profile.modelId) return undefined;
      const group = this.snapshot(binding.group), members = group.config?.members;
      const from = members?.find(row => row.key === binding.memberKey && row.backendId === binding.backendId && row.providerId === binding.providerId);
      if (!members || !from || group.ownerNodeId || from.kind === "share") return undefined;
      await this.router.directory.refresh(combined); current();
      if (!await options.canLeave(from, combined)) return undefined;
      current();
      const exclude = new Set(members.filter(member => member.key === from.key || member.kind === "share"
        || options.apply && options.apply.memberKey !== member.key).map(member => member.key));
      const pick = async (preview: boolean) => {
        const selected = await this.router.pick({ sessionId, group: binding.group, profile: session.profile, agentKind: session.agentKind,
          modelId: session.profile.modelId, ownTask: true, pluginSwitch: true, exclude, preview, fresh: !preview }, combined);
        try {
          current(); selected.assertCurrent();
          if (selected.snapshot.revision !== group.revision || selected.member.kind === "share" || exclude.has(selected.member.key)
            || selected.profile.modelId !== session.profile.modelId) throw new ProviderGroupUnavailableError();
          options.validate(selected);
          return selected;
        } catch (error) { selected.release(); throw error; }
      };
      const preview = await pick(true), apply = options.apply;
      if (!apply) return preview;
      current(); preview.assertCurrent();
      const selected = await pick(false);
      try {
        current(); preview.assertCurrent();
        this.options.sessions.status(sessionId, "switching");
        await this.#adopt(sessionId, { ...selected, commit: () => apply.admit(selected.commit) }, false, current, combined, lease);
        return selected;
      } finally { selected.release(); this.options.sessions.status(sessionId, "idle"); }
    });
  }
  mayHandleTurnError(sessionId: string, signals: ProviderGroupFailureSignals): boolean {
    const session = this.options.sessions.read(sessionId), binding = this.router.store.binding(sessionId);
    return session?.eligible === true && !session.dispatchUnknown && binding !== undefined && this.snapshot(binding.group).config?.autoSwitch === true
      && decideProviderGroupFailure(signals, "run").action === "switch";
  }
  onTurnError(sessionId: string, signals: ProviderGroupFailureSignals, lease: ProviderGroupRecoveryLease, signal: AbortSignal): Promise<boolean> {
    return this.#serialize(sessionId, async () => {
      if (lease.handoff) return this.#recoverTurnHandoff(sessionId, lease, this.#signal(signal));
      if (!this.mayHandleTurnError(sessionId, signals)) return false;
      const session = this.options.sessions.read(sessionId)!, binding = this.router.store.binding(sessionId)!;
      const group = this.snapshot(binding.group), member = group.config?.members.find(row => row.key === binding.memberKey);
      if (!member) return false;
      const decision = decideProviderGroupFailure(signals, "run"); if (decision.action !== "switch") return false;
      const current = this.#current(sessionId, lease), combined = this.#signal(signal); current();
      this.options.log?.(describeProviderGroupFailure(signals, decision)); this.options.sessions.status(sessionId, "switching");
      if (!lease.retryAfterQuota) {
        let coolingSignals = signals;
        if (decision.cause === "usage-limit" && signals.usageResetAt === undefined) {
          try {
            const quota = (await this.router.readMember(binding.group, member, this.#request(session, true), combined)).quota; current();
            if (quota.limited && quota.resetAt !== undefined && quota.resetAt > this.router.now()) coolingSignals = { ...signals, usageResetAt: quota.resetAt };
          } catch { current(); }
        }
        this.router.cool(binding.group, member, session.profile.modelId, coolingSignals, decision);
      }
      try {
        if (lease.retryAfterQuota) {
          this.router.clearTurn(sessionId);
          const status = await this.router.readMember(binding.group, member, this.#request(session, true), combined); current();
          const cooling = this.router.store.cooling(binding.group, this.router.now()).some(row => row.memberKey === member.key
            && (row.modelId === undefined || row.modelId === status.model?.modelId));
          if (status.available && !cooling) {
            status.assertCurrent(); await this.options.sessions.continue(sessionId, lease, { cause: "quota-reset", switched: false, isCurrent: () => isCurrent(current) }); return true;
          }
        }
        if (decision.connection && await this.#recoverConnection(sessionId, binding.group, member, session, decision.connection, current, combined)) {
          current(); await this.options.sessions.continue(sessionId, lease, { cause: "reconnected", switched: false, isCurrent: () => isCurrent(current) }); return true;
        }
        current(); this.router.markTried(sessionId, member.key);
        await this.#switchCandidates(session, binding.group, current, false, combined, lease);
        current(); await this.options.sessions.continue(sessionId, lease, { cause: decision.cause, switched: true, isCurrent: () => isCurrent(current) }); return true;
      } catch (error) {
        if (!isCurrent(current)) return true;
        if (providerGroupFailureSignals(error).stateMayHaveChanged || error instanceof ProviderGroupUnavailableError && error.retryAt !== undefined) throw error;
        this.options.sessions.status(sessionId, "unavailable"); return false;
      } finally { if (isCurrent(current)) this.options.sessions.status(sessionId, "idle"); }
    });
  }
  noteUserAction(sessionId: string): void { this.#epochs.set(sessionId, (this.#epochs.get(sessionId) ?? 0) + 1); this.noteProgress(sessionId); }
  noteProgress(sessionId: string): void {
    this.router.clearTurn(sessionId);
    this.#reconnects.delete(sessionId);
    if (this.#reconnectOwners.delete(sessionId)) this.options.sessions.reconnecting?.(sessionId, undefined);
  }
  turnStarted(sessionId: string): void {
    const binding = this.router.store.binding(sessionId); if (binding) {
      this.router.leases.started({ sessionId, memberKey: binding.memberKey, backendId: binding.backendId, providerId: binding.providerId });
      this.options.sessions.status(sessionId, "idle");
    }
  }
  turnSettled(sessionId: string, succeeded: boolean): void { this.router.leases.ended(sessionId); if (succeeded) this.noteProgress(sessionId); }
  release(sessionId: string): void { this.noteUserAction(sessionId); this.router.leases.ended(sessionId); this.router.store.release(sessionId); }
  async close(): Promise<void> { this.#closed.abort(); await Promise.allSettled(this.#locks.values()); this.router.leases.clear(); }
  async #recoverTurnHandoff(sessionId: string, lease: ProviderGroupRecoveryLease, signal: AbortSignal): Promise<boolean> {
    const handoff = lease.handoff!, current = this.#current(sessionId, lease), session = this.options.sessions.read(sessionId);
    if (!session?.eligible) throw new Error(PROVIDER_GROUP_SUPERSEDED_ERROR);
    current();
    const native = new SessionRuntimeHandoffStore(this.router.store.store).read(sessionId);
    if (native?.generation !== handoff.generation || native.pending && (native.pending.generation !== handoff.generation
      || !sameRoute(native.pending.profile, handoff.profile) || native.pending.phase === "effect" || native.pending.phase === "unknown")) throw unknownEffect();
    await this.router.prepare(handoff.group, signal); current();
    const snapshot = this.snapshot(handoff.group), member = snapshot.config?.members.find(row => row.key === handoff.memberKey);
    if (!member || snapshot.revision.toString() !== handoff.groupRevision || !snapshot.config?.autoSwitch
      || member.backendId !== handoff.profile.backendId || member.providerId !== handoff.profile.providerId) throw unknownEffect();
    const status = await this.router.readMember(handoff.group, member, { ...this.#request({ ...session, profile: handoff.profile }, true), fresh: true }, signal); current();
    if (!status.reachable || !status.model || status.model.modelId !== handoff.profile.modelId
      || handoff.profile.fastMode === "ultrafast" && status.model.supportsUltrafastMode !== true
      || handoff.profile.fastMode === true && status.model.supportsFastMode !== true
      || handoff.profile.effort !== undefined && !status.model.thinkingLevels.includes(handoff.profile.effort)) throw unknownEffect();
    status.assertCurrent();
    if (status.quota.limited && status.localAccountKind !== "subscription") throw new ProviderGroupUnavailableError(status.quota.resetAt);
    if (status.localAccountKind === "subscription") {
      const cooled = this.router.store.cooling(handoff.group, this.router.now()).find(row => row.memberKey === member.key
        && (row.modelId === undefined || row.modelId === handoff.profile.modelId));
      if (cooled) throw new ProviderGroupUnavailableError(cooled.until);
    }
    const result = await this.options.sessions.handoff(sessionId, handoff.profile, { beforeSend: false, localAccounts: isLocalOpenAiPool(handoff.group), isCurrent: () => isCurrent(current), recoverGeneration: handoff.generation });
    current(); status.assertCurrent(); if (result !== "committed") throw unknownEffect();
    this.router.store.commitBinding(sessionId, { group: handoff.group, groupRevision: handoff.groupRevision, memberKey: member.key,
      backendId: handoff.profile.backendId, providerId: handoff.profile.providerId, modelId: handoff.profile.modelId }, snapshot.revision);
    await this.options.sessions.continue(sessionId, lease, { cause: "native-handoff-recovered", switched: true, isCurrent: () => isCurrent(current) }); return true;
  }
  async #switchCandidates(session: ProviderGroupSession, group: ProviderGroupKey, current: () => void, beforeSend: boolean, signal: AbortSignal, recovery?: ProviderGroupRecoveryLease): Promise<void> {
    const unreachable: ProviderGroupMember[] = [];
    const pick = () => this.router.pick({ ...session, group, modelId: session.profile.modelId, ownTask: true, fresh: true }, signal);
    for (;;) {
      current(); signal.throwIfAborted();
      let assignment: ProviderGroupAssignment;
      try { assignment = await pick(); }
      catch (error) {
        current();
        if (!(error instanceof ProviderGroupUnavailableError)) throw error;
        let unavailable = error;
        for (const pending of unreachable.splice(0)) {
          if (!await this.#recoverConnection(session.sessionId, group, pending, session, "lost", current, signal)) continue;
          this.router.unmarkTried(session.sessionId, pending.key);
          let recovered: ProviderGroupAssignment | undefined;
          try {
            recovered = await pick();
            await this.#adopt(session.sessionId, recovered, beforeSend, current, signal, recovery);
            return;
          }
          catch (targetError) {
            if (targetError instanceof ProviderGroupUnavailableError) {
              current(); unavailable = targetError; this.router.markTried(session.sessionId, pending.key); continue;
            }
            const signals = providerGroupFailureSignals(targetError);
            if (signals.stateMayHaveChanged) throw targetError;
            current();
            const decision = decideProviderGroupFailure(signals, "target");
            if (decision.action !== "switch") throw targetError;
            this.router.markTried(session.sessionId, recovered?.member.key ?? pending.key);
            if (recovered) this.router.cool(group, recovered.member, recovered.profile.modelId, signals, decision);
          } finally { recovered?.release(); }
        }
        throw unavailable;
      }
      try { current(); await this.#adopt(session.sessionId, assignment, beforeSend, current, signal, recovery); return; }
      catch (error) {
        const signals = providerGroupFailureSignals(error);
        if (signals.stateMayHaveChanged) throw error;
        current();
        const decision = decideProviderGroupFailure(signals, "target");
        this.options.log?.(describeProviderGroupFailure(signals, decision));
        if (decision.action !== "switch") throw error;
        if (decision.connection) unreachable.push(assignment.member);
        this.router.markTried(session.sessionId, assignment.member.key); this.router.cool(group, assignment.member, assignment.profile.modelId, signals, decision);
      } finally { assignment.release(); }
    }
  }
  async #adopt(sessionId: string, assignment: ProviderGroupAssignment, beforeSend: boolean, current: () => void, signal: AbortSignal, recovery?: ProviderGroupRecoveryLease): Promise<void> {
    current(); signal.throwIfAborted(); assignment.assertCurrent();
    const session = this.options.sessions.read(sessionId); if (!session || session.dispatchUnknown) throw unknownEffect();
    let nativeCommitted = false;
    const binding = this.router.store.binding(sessionId);
    const priorRecord = binding === undefined ? this.router.store.bindingRecord(sessionId) : undefined;
    const priorMemberKey = binding?.memberKey ?? (!priorRecord?.released && priorRecord?.memberRemoved ? priorRecord.binding?.memberKey : undefined);
    const fresh = priorMemberKey !== undefined && priorMemberKey !== assignment.member.key && sameRoute(session.profile, assignment.profile);
    if (fresh || !sameRoute(session.profile, assignment.profile)) {
      const result = await this.options.sessions.handoff(sessionId, assignment.profile, { beforeSend, localAccounts: isLocalOpenAiPool(assignment.group), ...(fresh ? { fresh: true } : {}), isCurrent: () => isCurrent(current) && isCurrent(assignment.assertCurrent),
        ...(recovery?.onHandoffPrepared === undefined ? {} : { onPrepared: (generation: number) => recovery.onHandoffPrepared!({ generation,
          group: assignment.group, groupRevision: assignment.snapshot.revision.toString(), memberKey: assignment.member.key, profile: assignment.profile }) }) });
      if (result === "unknown") throw unknownEffect();
      nativeCommitted = true;
    }
    try { current(); assignment.assertCurrent(); assignment.commit(); }
    catch (error) { if (nativeCommitted) throw unknownEffect(); throw error; }
  }
  async #recoverConnection(sessionId: string, group: ProviderGroupKey, member: ProviderGroupMember, input: Pick<ProviderGroupStartInput, "agentKind" | "profile" | "logicalModelId">,
    mode: "lost" | "check", current: () => void, signal: AbortSignal): Promise<boolean> {
    if (member.kind === "local") return false;
    const providerRestarting = this.options.providerRestarting?.(member) === true;
    const maximumAttempts = providerReconnectLimit(providerRestarting);
    const owner = {};
    const probe = async () => {
      current(); await this.router.directory.refresh(signal); current();
      const status = await this.router.readMember(group, member, { ...this.#request(input, true), fresh: true }, signal); current(); return status;
    };
    let status; try { status = await probe(); } catch { current(); }
    const nextAttempt = () => {
      const perMember = this.#reconnects.get(sessionId) ?? new Map<string, { used: number; at: number }>(); this.#reconnects.set(sessionId, perMember);
      const previous = perMember.get(member.key), used = previous && this.router.now() - previous.at < 30 * 60_000 ? previous.used : 0;
      if (used >= maximumAttempts) return undefined;
      perMember.set(member.key, { used: used + 1, at: this.router.now() });
      this.#reconnectOwners.set(sessionId, owner);
      this.options.sessions.reconnecting?.(sessionId, { attempt: used + 1, maximumAttempts, providerRestarting });
      return used;
    };
    try {
      if (status?.reachable) return mode === "lost" && status.available && nextAttempt() !== undefined;
      for (;;) {
        const attempt = nextAttempt(); if (attempt === undefined) break;
        const delay = Math.min(20_000, 3_000 * 2 ** attempt);
        await (this.options.sleep ?? abortableSleep)(delay, signal); current();
        try { status = await probe(); } catch { current(); continue; }
        if (status.reachable) return status.available;
      }
      this.options.log?.({ action: "connection-exhausted", sessionId, group: groupKey(group), memberKey: member.key }); return false;
    } finally {
      if (this.#reconnectOwners.get(sessionId) === owner) {
        this.#reconnectOwners.delete(sessionId);
        this.options.sessions.reconnecting?.(sessionId, undefined);
      }
    }
  }
  #request(input: Pick<ProviderGroupStartInput, "agentKind" | "profile" | "logicalModelId">, fresh: boolean) {
    return { agentKind: input.agentKind, modelId: input.profile.modelId, ownTask: true, fresh,
      ...(input.logicalModelId === undefined ? {} : { logicalModelId: input.logicalModelId }) };
  }
  #current(sessionId: string, lease?: ProviderGroupRecoveryLease): () => void {
    const epoch = this.#epochs.get(sessionId) ?? 0;
    return () => { if (this.#closed.signal.aborted || (this.#epochs.get(sessionId) ?? 0) !== epoch || lease && !lease.isCurrent()) throw new Error(PROVIDER_GROUP_SUPERSEDED_ERROR); };
  }
  #signal(signal: AbortSignal): AbortSignal { return AbortSignal.any([signal, this.#closed.signal]); }
  #serialize<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(action); this.#locks.set(sessionId, next);
    void next.finally(() => { if (this.#locks.get(sessionId) === next) this.#locks.delete(sessionId); }).catch(() => {}); return next;
  }
  async #syncReshares(group: ProviderGroupKey, previous: readonly ProviderGroupMember[], current: readonly ProviderGroupMember[], signal: AbortSignal): Promise<void> {
    const sharing = this.options.sharing; if (!sharing) return;
    const recipients = this.options.ownedRecipients?.(group) ?? [];
    const cleanup = this.snapshot(group).cleanup;
    await Promise.all([...new Map([...previous, ...cleanup.flatMap(intent => intent.removedMembers), ...current].filter(member => member.received).map(member => [member.key, member])).values()].map(async member => {
      await sharing.syncReshares(member.received!, current.some(row => row.key === member.key) ? recipients : [], signal);
    }));
    for (const intent of cleanup) this.router.store.acknowledgeCleanup(group, intent.id);
  }
}
function fingerprint(reference: string): string { return createHash("sha256").update(reference).digest("hex"); }
function isCurrent(assertCurrent: () => void): boolean { try { assertCurrent(); return true; } catch { return false; } }
function sameRoute(a: SessionRuntimeProfile, b: SessionRuntimeProfile): boolean { return a.backendId === b.backendId && a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort && a.fastMode === b.fastMode; }
function unknownEffect(): Error & { stateMayHaveChanged: boolean } { return Object.assign(new Error("The native handoff effect needs inspection before continuing."), { stateMayHaveChanged: true }); }
function abortableSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted(); return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, milliseconds); timer.unref(); signal.addEventListener("abort", abort, { once: true });
  });
}
