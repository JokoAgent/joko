import { groupKey, providerGroupCapacity, ProviderGroupStore, type ProviderGroupKey, type ProviderGroupMember, type ProviderGroupSnapshot } from "@joko/store";
import type { SessionRuntimeProfile } from "./session-runtime-control.js";
import { ProviderGroupDirectory, type ProviderGroupDirectoryRequest, type ProviderGroupMemberStatus } from "./provider-group-directory.js";
import { ProviderGroupLeases } from "./provider-group-leases.js";
import { providerGroupMembersFull, providerGroupShortWindowTight, selectProviderGroupMember } from "./provider-group-scheduler.js";
import { ProviderGroupUnavailableError, type ProviderGroupFailureDecision, type ProviderGroupFailureSignals } from "./provider-group-failure-policy.js";
import { belowQuotaReserve, providerGroupRebalanceTarget } from "./provider-group-quota.js";
import { isLocalOpenAiPool } from "./local-openai-pool.js";

export interface ProviderGroupAssignment {
  readonly group: ProviderGroupKey; readonly snapshot: ProviderGroupSnapshot; readonly member: ProviderGroupMember;
  readonly status: ProviderGroupMemberStatus; readonly profile: SessionRuntimeProfile;
  assertCurrent(signal?: AbortSignal): void; commit(): void; release(): void;
}
export type ProviderGroupHostedSelection = Pick<ProviderGroupAssignment, "member" | "profile" | "snapshot" | "release"> & { assertCurrent(): void };
interface Tried { readonly until: number; readonly keys: Set<string>; }
export interface ProviderGroupRemoteRouterPort {
  owns(group: ProviderGroupKey): boolean;
  prepare(group: ProviderGroupKey, signal: AbortSignal): Promise<void>;
  pick(input: ProviderGroupPick, signal: AbortSignal): Promise<ProviderGroupAssignment>;
  read(group: ProviderGroupKey, member: ProviderGroupMember, request: ProviderGroupDirectoryRequest, signal: AbortSignal): Promise<ProviderGroupMemberStatus>;
  cool(group: ProviderGroupKey, member: ProviderGroupMember, modelId: string, signals: ProviderGroupFailureSignals, decision: ProviderGroupFailureDecision): void;
}
export interface ProviderGroupPick extends ProviderGroupDirectoryRequest {
  readonly reservePercent?: number;
  /** Local, read-only selection. Neither capacity nor ordering is consumed. */
  readonly preview?: boolean;
  readonly quotaRebalanceFrom?: string;
  readonly subscriptionPlanOnly?: boolean;
  readonly sessionId: string; readonly group: ProviderGroupKey; readonly profile: SessionRuntimeProfile;
  readonly exclude?: ReadonlySet<string>;
}
export class ProviderGroupRouter {
  readonly #lastPicked = new Map<string, string>();
  readonly #weightScores = new Map<string, Map<string, number>>();
  readonly #tried = new Map<string, Tried>();
  readonly #remoteSelections = new Map<string, { readonly at: number; readonly requestedModelId: string; readonly assignment: ProviderGroupAssignment }>();
  constructor(readonly store: ProviderGroupStore, readonly directory: ProviderGroupDirectory, readonly leases: ProviderGroupLeases,
    readonly now: () => number = Date.now, readonly remote?: ProviderGroupRemoteRouterPort) {}
  async prepare(group: ProviderGroupKey, signal: AbortSignal): Promise<void> { if (this.remote?.owns(group)) await this.remote.prepare(group, signal); }
  quotaWithLoad(status: ProviderGroupMemberStatus) {
    return { ...status.quota, fiveHourTight: providerGroupShortWindowTight(status.quota, this.leases.count(status.member.key, status.running)) };
  }
  async readMember(group: ProviderGroupKey, member: ProviderGroupMember, request: ProviderGroupDirectoryRequest, signal: AbortSignal): Promise<ProviderGroupMemberStatus> {
    const status = await (this.remote?.owns(group) ? this.remote.read(group, member, request, signal) : this.directory.read(member, { ...request, localAccounts: isLocalOpenAiPool(group) }, signal));
    return { ...status, quota: this.quotaWithLoad(status) };
  }
  rememberRemoteSelection(deviceId: string, sessionId: string, requestedModelId: string, assignment: ProviderGroupAssignment): void {
    const now = this.now();
    for (const [key, value] of this.#remoteSelections) if (now - value.at >= 30_000) {
      value.assignment.release();
      this.#remoteSelections.delete(key);
    }
    const key = JSON.stringify([deviceId, sessionId, groupKey(assignment.group)]);
    const previous = this.#remoteSelections.get(key);
    if (!previous && this.#remoteSelections.size >= 4096) throw new ProviderGroupUnavailableError();
    previous?.assignment.release();
    this.#remoteSelections.set(key, { at: now, requestedModelId, assignment });
  }
  takeRemoteSelection(deviceId: string, sessionId: string, profile: SessionRuntimeProfile, signal: AbortSignal, reservePercent?: number): ProviderGroupHostedSelection | undefined {
    const key = JSON.stringify([deviceId, sessionId, groupKey(profile)]), value = this.#remoteSelections.get(key);
    if (!value) return undefined;
    this.#remoteSelections.delete(key);
    if (this.now() - value.at >= 30_000 || value.requestedModelId !== profile.modelId || belowQuotaReserve(value.assignment.status.quota, reservePercent)
      || value.assignment.profile.effort !== profile.effort || value.assignment.profile.fastMode !== profile.fastMode) {
      value.assignment.release(); return undefined;
    }
    // The pick RPC has already finished. Check the captured source and group
    // revision under the lifetime of the native session consuming the pick.
    const { member, profile: selectedProfile, snapshot, release } = value.assignment;
    const assertCurrent = () => value.assignment.assertCurrent(signal);
    try { assertCurrent(); }
    catch (error) { release(); throw error; }
    return { member, profile: selectedProfile, snapshot, release, assertCurrent };
  }
  async pick(input: ProviderGroupPick, signal: AbortSignal): Promise<ProviderGroupAssignment> {
    if ((input.preview || input.pluginSwitch) && this.remote?.owns(input.group)) throw new ProviderGroupUnavailableError();
    if (this.remote?.owns(input.group)) return this.remote.pick({ ...input, exclude: new Set([...this.tried(input.sessionId), ...(input.exclude ?? [])]) }, signal);
    const snapshot = this.store.snapshot(input.group); if (!snapshot.config) throw new ProviderGroupUnavailableError();
    if (input.fresh) await this.directory.refresh(signal);
    const localAccounts = isLocalOpenAiPool(input.group);
    const requested = input.pluginSwitch ? snapshot.config.members.filter(member => !input.exclude?.has(member.key)) : snapshot.config.members;
    const members = await this.directory.members(requested, { ...input, localAccounts, newAssignment: true }, signal); signal.throwIfAborted();
    const current = this.store.snapshot(input.group); if (current.revision !== snapshot.revision || !current.config) throw new ProviderGroupUnavailableError();
    const cooling = this.store.cooling(input.group, this.now()), tried = this.tried(input.sessionId);
    const candidates = snapshot.config.members.map(member => {
      const status = members.find(status => status.member.key === member.key);
      const speedSupported = input.profile.fastMode === false || (input.profile.fastMode === "ultrafast"
        ? status?.model?.supportsUltrafastMode === true : status?.model?.supportsFastMode === true);
      const effortSupported = input.profile.effort === undefined || status?.model?.thinkingLevels.includes(input.profile.effort) === true
        || input.pluginSwitch === true && input.profile.effort === "off" && status?.model?.thinkingLevels.length === 0;
      const exhaustedPlan = status?.localAccountKind === "subscription" && status.quota.limited;
      const eligibleAccount = !input.subscriptionPlanOnly || status?.localAccountKind === "subscription" && !exhaustedPlan;
      return { id: member.key, exhaustedPlan, available: status?.available === true && !belowQuotaReserve(status.quota, input.reservePercent)
        && eligibleAccount && speedSupported && effortSupported && !cooling.some(row => row.memberKey === member.key && (row.modelId === undefined || row.modelId === status?.model?.modelId)),
        paused: member.paused && !(member.kind === "local" && input.ownTask), running: this.leases.count(member.key, status?.running), capacity: providerGroupCapacity(member), weight: member.weight,
        ...(status?.quota.urgency === undefined ? {} : { urgency: status.quota.urgency }), fiveHourTight: status?.quota.fiveHourTight === true, fiveHourLeft: status?.quota.fiveHourLeft,
        headroom: status?.quota.headroom,
        ...(status?.quota.usagePercent === undefined ? {} : { usagePercent: status.quota.usagePercent }),
        ...(status?.quota.weeklyResetAt === undefined ? {} : { weeklyResetAt: status.quota.weeklyResetAt }),
        ...(status?.quota.fiveHourResetAt === undefined ? {} : { fiveHourResetAt: status.quota.fiveHourResetAt }) };
    });
    const excluded = new Set([...tried, ...(input.exclude ?? [])]);
    // No await between current load, selection and the provisional reservation.
    const key = groupKey(input.group);
    const weightScores = snapshot.config.strategy === "weighted" ? new Map(this.#weightScores.get(key)) : undefined;
    const options = { now: this.now(), weightScores, exclude: excluded, keepUnknownQuota: !localAccounts, lastPicked: localAccounts ? undefined : this.#lastPicked.get(key) };
    // A full subscription plan is the final candidate for a fresh native task.
    const hasExhaustedPlan = localAccounts && !input.subscriptionPlanOnly && candidates.some(row => row.exhaustedPlan);
    const preferred = hasExhaustedPlan ? candidates.map(row => row.exhaustedPlan ? { ...row, available: false } : row) : candidates;
    const selected = selectProviderGroupMember(preferred, snapshot.config.strategy, options)
      ?? (hasExhaustedPlan ? selectProviderGroupMember(candidates, snapshot.config.strategy, options) : undefined);
    const status = members.find(member => member.member.key === selected);
    if (!status?.model || !status.available) {
      if (input.quotaRebalanceFrom === undefined && providerGroupMembersFull(candidates, excluded)) throw new ProviderGroupUnavailableError(undefined, true);
      // A tried member becomes eligible again after its actual quota/cooling
      // boundary. The original Queue/Run owns the wait; this does not reserve
      // another member or authorize another native dispatch.
      const retryAt = members.flatMap(candidate => {
        const member = candidate.member, model = candidate.model;
        if (!candidate.reachable || !model || member.paused && !(member.kind === "local" && input.ownTask)
          || input.exclude?.has(member.key) || candidate.reason && candidate.reason !== "quota" && candidate.reason !== "cooling"
          || input.profile.fastMode === "ultrafast" && model.supportsUltrafastMode !== true
          || input.profile.fastMode === true && model.supportsFastMode !== true
          || input.profile.effort !== undefined && !model.thinkingLevels.includes(input.profile.effort)) return [];
        const boundaries = cooling.filter(row => row.memberKey === member.key && row.cause === "usage-limit"
          && (row.modelId === undefined || row.modelId === model.modelId)).map(row => row.until);
        if (candidate.quota.limited) {
          if (candidate.quota.resetAt === undefined) return [];
          boundaries.push(candidate.quota.resetAt);
        }
        if (!boundaries.length || boundaries.some(at => !Number.isFinite(at) || at <= this.now())) return [];
        candidate.assertCurrent(); return [Math.max(...boundaries)];
      });
      throw new ProviderGroupUnavailableError(retryAt.length ? Math.min(...retryAt) : undefined);
    }
    if (input.quotaRebalanceFrom !== undefined) {
      const from = members.find(candidate => candidate.member.key === input.quotaRebalanceFrom), member = status.member;
      if (!from?.available || from.member.nodeId === member.nodeId || member.paused || this.leases.count(member.key, status.running) >= providerGroupCapacity(member)
        || providerGroupRebalanceTarget(from.quota, [{ key: member.key, quota: this.quotaWithLoad(status) }], this.now()) !== member.key) throw new ProviderGroupUnavailableError();
    }
    status.assertCurrent(); const member = status.member, quotaAtPick = this.quotaWithLoad(status);
    const reservation = input.preview ? undefined : this.leases.reserve({ sessionId: input.sessionId, memberKey: member.key, backendId: member.backendId, providerId: member.providerId });
    if (reservation) {
      this.#lastPicked.set(key, member.key);
      if (weightScores) this.#weightScores.set(key, weightScores);
    }
    const profile: SessionRuntimeProfile = { ...input.profile, backendId: member.backendId, providerId: member.providerId, modelId: status.model.modelId,
      ...(input.pluginSwitch && status.model.thinkingLevels.length === 0 && { effort: undefined }) };
    let committed = false;
    const assertCurrent = (active = signal) => {
      status.assertCurrent(active); const current = this.store.snapshot(input.group);
      if (current.revision !== snapshot.revision || !current.config?.members.some(row => row.key === member.key)) throw new ProviderGroupUnavailableError();
    };
    return { group: input.group, snapshot, member, status: { ...status, quota: quotaAtPick }, profile, assertCurrent, release: reservation?.release ?? (() => {}),
      commit: () => {
        if (!reservation) throw new Error("A Provider group preview cannot be committed.");
        if (committed) return; assertCurrent();
        this.store.commitBinding(input.sessionId, { group: input.group, groupRevision: snapshot.revision.toString(), memberKey: member.key,
          backendId: profile.backendId, providerId: profile.providerId, modelId: profile.modelId }, snapshot.revision); committed = true;
      } };
  }
  markTried(sessionId: string, memberKey: string): void {
    const keys = this.tried(sessionId); keys.add(memberKey); this.#tried.set(sessionId, { keys, until: this.now() + 30 * 60_000 });
  }
  tried(sessionId: string): Set<string> {
    const value = this.#tried.get(sessionId); if (!value || value.until <= this.now()) { this.#tried.delete(sessionId); return new Set(); }
    return new Set(value.keys);
  }
  clearTurn(sessionId: string): void { this.#tried.delete(sessionId); }
  unmarkTried(sessionId: string, memberKey: string): void {
    const value = this.#tried.get(sessionId); value?.keys.delete(memberKey);
  }
  cool(group: ProviderGroupKey, member: ProviderGroupMember, modelId: string, signals: ProviderGroupFailureSignals, decision: ProviderGroupFailureDecision): void {
    if (this.remote?.owns(group)) { this.remote.cool(group, member, modelId, signals, decision); return; }
    if (decision.action !== "switch" || !decision.cool || !["usage-limit", "auth", "overload"].includes(decision.cause)) return;
    const cause = decision.cause as "usage-limit" | "auth" | "overload", now = this.now();
    const reset = signals.usageResetAt;
    const modelScoped = (signals.modelScoped ?? (cause === "overload")) && modelId.trim() !== "";
    this.store.cool(group, { memberKey: member.key, cause, ...(modelScoped ? { modelId } : {}),
      until: cause === "usage-limit" ? reset !== undefined && Number.isFinite(reset) && reset > now ? reset : now + 30 * 60_000 : now + 2 * 60_000 }, now);
  }
}
