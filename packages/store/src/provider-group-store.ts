import { createHash, randomUUID } from "node:crypto";
import type { SessionDescriptor } from "@joko/core";
import { RevisionConflictError, StoreError } from "./errors.js";
import type { OperationalStore } from "./operational-store.js";
import { isTargetDeleted } from "./types.js";

export type ProviderGroupStrategy = "least_busy" | "round_robin" | "ordered" | "weighted" | "drain" | "most_headroom" | "lowest_cost";
export interface ProviderGroupKey { readonly backendId: string; readonly providerId: string; }
export interface ProviderGroupReceivedIdentity {
  readonly joinId: string; readonly shareId: string; readonly memberId: string; readonly generation: number;
  readonly hostServerId: string; readonly nativeBackendId: string; readonly providerId: string;
}
export interface ProviderGroupMember extends ProviderGroupKey {
  readonly key: string; readonly kind: "local" | "device" | "share"; readonly nodeId: string; readonly displayName: string;
  readonly nativeBackendId: string;
  readonly capacity: number; readonly weight: number; readonly paused: boolean;
  readonly unlimitedCapacity?: boolean;
  readonly received?: ProviderGroupReceivedIdentity;
}
export interface ProviderGroupConfig {
  readonly strategy: ProviderGroupStrategy; readonly autoSwitch: boolean; readonly members: readonly ProviderGroupMember[];
  readonly allowFast?: boolean;
}
export interface ProviderGroupCleanupIntent {
  readonly id: string; readonly removedMembers: readonly ProviderGroupMember[]; readonly deleted: boolean;
}
export interface ProviderGroupSnapshot extends ProviderGroupKey {
  readonly revision: bigint; readonly config?: ProviderGroupConfig; readonly cleanup: readonly ProviderGroupCleanupIntent[];
  /** Server-captured owner of a cached remote group, absent for local settings. */
  readonly ownerNodeId?: string;
}
export interface ProviderGroupBinding {
  readonly group: ProviderGroupKey; readonly groupRevision: string; readonly memberKey: string;
  readonly backendId: string; readonly providerId: string; readonly modelId: string;
  readonly ownerNodeId?: string;
}
export interface ProviderGroupBindingRecord {
  readonly format: 1; readonly sessionId: string; readonly binding?: ProviderGroupBinding;
  /** An explicit removal must survive rediscovery and must not adopt the task again. */
  readonly released: boolean;
  /** Set when the bound member was removed from an active group so next send intercepts and re-picks. */
  readonly memberRemoved?: boolean;
}
export interface ProviderGroupCooling {
  readonly memberKey: string; readonly modelId?: string; readonly cause: "usage-limit" | "auth" | "overload";
  readonly until: number;
}
interface StoredGroup extends ProviderGroupKey {
  readonly format: 1; readonly revision: string; readonly config?: ProviderGroupConfig;
  readonly cleanup: readonly ProviderGroupCleanupIntent[]; readonly cooling: readonly ProviderGroupCooling[];
  readonly ownerNodeId?: string;
}
export interface ProviderGroupHostedBinding {
  readonly format: 1; readonly id: string; readonly group: ProviderGroupKey; readonly groupRevision: string;
  readonly member: ProviderGroupMember; readonly modelId: string; readonly outerModelId: string;
  readonly phase: "opening" | "ready" | "closed" | "unknown" | "admission_rejected";
}
const SCOPE = "provider-groups.v1";
const STRATEGIES = ["least_busy", "round_robin", "ordered", "weighted", "drain", "most_headroom", "lowest_cost"];

/** Current-v1 groups and release intents share the same SQLite transaction.
 * The owner key comes from the service composition, never from a request. */
export class ProviderGroupStore {
  readonly #prefix: string;
  constructor(readonly store: OperationalStore, readonly ownerKey: string) {
    identity(ownerKey); this.#prefix = digest(ownerKey) + ":";
  }
  snapshot(key: ProviderGroupKey): ProviderGroupSnapshot {
    const row = this.#read(key);
    return { ...key, revision: BigInt(row.revision), ...(row.config ? { config: structuredClone(row.config) } : {}), cleanup: structuredClone(row.cleanup),
      ...(row.ownerNodeId ? { ownerNodeId: row.ownerNodeId } : {}) };
  }
  /** A collaboration task may use a same-owner model computer for its original trusted local project. */
  collaborationBinding(session: SessionDescriptor, requested?: { backendId: string; providerId?: string; modelId?: string }): ProviderGroupBinding | undefined {
    const binding = this.binding(session.id), project = this.store.getTarget(session.targetId), target = project.descriptor;
    if (!binding || !target.trusted || isTargetDeleted(project) || target.remoteWorkspace || session.remoteWorkspace || binding.group.backendId !== target.backendId
      || binding.backendId !== session.backendId || binding.providerId !== session.providerId || binding.modelId !== session.modelId) return;
    if (requested && (requested.backendId !== binding.group.backendId || requested.providerId !== undefined && requested.providerId !== binding.group.providerId)) return;
    const member = this.snapshot(binding.group).config?.members.find(row => row.key === binding.memberKey);
    if (!member || member.kind === "share" || member.backendId !== binding.backendId || member.providerId !== binding.providerId) return;
    if (requested?.modelId !== undefined && requested.modelId !== binding.modelId) {
      const source = this.store.getBackend(target.backendId).descriptor.models.find(model => model.providerId === binding.group.providerId && model.modelId === requested.modelId);
      const selected = this.store.getBackend(session.backendId).descriptor.models.find(model => model.providerId === binding.providerId && model.modelId === binding.modelId);
      if (!source?.logicalId || !selected || (selected.logicalId ?? selected.modelId) !== source.logicalId) return;
    }
    return binding;
  }
  list(): readonly ProviderGroupSnapshot[] {
    return this.store.listSettingsByKeyPrefix("service", SCOPE, this.#prefix + "group:").map(row => {
      const value = parseGroup(row.value); return this.snapshot(value);
    }).filter(row => row.config !== undefined && row.ownerNodeId === undefined);
  }
  pendingCleanup(): readonly ProviderGroupSnapshot[] {
    return this.store.listSettingsByKeyPrefix("service", SCOPE, this.#prefix + "group:").map(row => parseGroup(row.value))
      .filter(row => row.cleanup.length > 0).map(row => this.snapshot(row));
  }
  remoteSnapshots(): readonly ProviderGroupSnapshot[] {
    return this.store.listSettingsByKeyPrefix("service", SCOPE, this.#prefix + "group:").map(row => parseGroup(row.value)).filter(row => row.ownerNodeId !== undefined).map(row => this.snapshot(row));
  }
  update(key: ProviderGroupKey, config: ProviderGroupConfig | undefined, expectedRevision: bigint): ProviderGroupSnapshot {
    validKey(key); if (config !== undefined) assertProviderGroupConfig(config);
    if (expectedRevision < 0n) throw invalid();
    return this.store.transaction(() => {
      const current = this.#read(key), actual = BigInt(current.revision);
      if (current.ownerNodeId) throw new StoreError("A remote Provider group can only be managed by its owner.");
      if (actual !== expectedRevision) throw new RevisionConflictError("provider group", groupKey(key), expectedRevision, actual);
      const nextConfig = config?.members.length ? config : undefined;
      const removedMembers = current.config?.members.filter(member => !nextConfig?.members.some(next => next.key === member.key)) ?? [];
      const removed = removedMembers.map(member => member.key);
      const deleted = current.config !== undefined && nextConfig === undefined;
      const cleanup = [...current.cleanup, ...(removed.length || deleted ? [{ id: randomUUID(), removedMembers, deleted }] : [])];
      // Invalidate bindings synchronously with the configuration. Deferred external
      // cleanup may fail; readers already see the durable release marker.
      if (removed.length || deleted) for (const row of this.#bindingRows()) {
        if (row.binding && sameKey(row.binding.group, key)) {
          if (deleted) {
            this.#writeBinding({ format: 1, sessionId: row.sessionId, released: true });
          } else if (removed.includes(row.binding.memberKey)) {
            this.#writeBinding({ format: 1, sessionId: row.sessionId, binding: row.binding, released: false, memberRemoved: true });
          }
        }
      }
      const next: StoredGroup = { format: 1, ...key, revision: (actual + 1n).toString(), ...(nextConfig ? { config: structuredClone(nextConfig) } : {}),
        cleanup, cooling: current.cooling.filter(row => nextConfig?.members.some(member => member.key === row.memberKey)) };
      this.#save(next); return this.snapshot(key);
    });
  }
  acknowledgeCleanup(key: ProviderGroupKey, id: string): void {
    identity(id); this.store.transaction(() => {
      const current = this.#read(key); this.#save({ ...current, cleanup: current.cleanup.filter(intent => intent.id !== id) });
    });
  }
  /** Only an authoritative owner response updates this cache. A network error
   * never calls this method and therefore cannot release a remote binding. */
  observeRemote(key: ProviderGroupKey, ownerNodeId: string, revision: bigint, config: ProviderGroupConfig | undefined): ProviderGroupSnapshot {
    validKey(key); identity(ownerNodeId); if (revision < 0n) throw invalid(); if (config) assertProviderGroupConfig(config);
    return this.store.transaction(() => {
      const current = this.#read(key);
      if (current.ownerNodeId !== undefined && current.ownerNodeId !== ownerNodeId || current.ownerNodeId === undefined && current.revision !== "0") throw invalid();
      if (revision < BigInt(current.revision)) throw new StoreError("The remote Provider group response is stale.");
      const nextConfig = config?.members.length ? config : undefined;
      // The owner revision identifies its configuration. Local Source aliases
      // may change when an already-authorized route is freshly discovered.
      for (const row of this.#bindingRows()) if (row.binding && sameKey(row.binding.group, key)
        && !nextConfig?.members.some(member => member.key === row.binding!.memberKey)) {
        if (!nextConfig) {
          this.#writeBinding({ format: 1, sessionId: row.sessionId, released: true });
        } else {
          this.#writeBinding({ format: 1, sessionId: row.sessionId, binding: row.binding, released: false, memberRemoved: true });
        }
      }
      this.#save({ format: 1, ...key, ownerNodeId, revision: revision.toString(), ...(nextConfig ? { config: structuredClone(nextConfig) } : {}), cleanup: [], cooling: [] });
      return this.snapshot(key);
    });
  }
  clearRelease(sessionId: string): void { identity(sessionId); this.store.deleteSetting("service", SCOPE, this.#bindingKey(sessionId)); }
  hostedBinding(id: string): ProviderGroupHostedBinding | undefined {
    identity(id); const value = this.store.findSetting("service", SCOPE, this.#prefix + "hosted:" + digest(id))?.value;
    return value === undefined ? undefined : structuredClone(parseHostedBinding(value));
  }
  stageHostedBinding(input: Omit<ProviderGroupHostedBinding, "format" | "phase">): void {
    const previous = this.hostedBinding(input.id); if (previous && !["ready", "closed", "admission_rejected"].includes(previous.phase)) throw new StoreError("The original Provider group native effect is unknown.");
    this.#saveHosted({ format: 1, ...input, phase: "opening" });
  }
  settleHostedBinding(id: string, phase: ProviderGroupHostedBinding["phase"]): void {
    const previous = this.hostedBinding(id); if (!previous) throw invalid(); this.#saveHosted({ ...previous, phase });
  }
  updateHostedModel(expected: ProviderGroupHostedBinding, modelId: string, outerModelId: string): ProviderGroupHostedBinding {
    return this.store.transaction(() => {
      const current = this.hostedBinding(expected.id);
      if (!current || current.phase !== "ready" || !sameKey(current.group, expected.group) || current.groupRevision !== expected.groupRevision
        || current.member.key !== expected.member.key || current.modelId !== expected.modelId || current.outerModelId !== expected.outerModelId) {
        throw new StoreError("The Provider group native model receipt no longer owns the hosted binding.");
      }
      const saved = { ...current, modelId, outerModelId };
      this.#saveHosted(saved);
      return saved;
    });
  }
  /** An opaque witness of the first admitted native route and its grant. It
   * neither grants model access nor stores workflow or product task state. */
  observeHostedWorkflowAuthority(id: string, authority: string): void {
    identity(id); if (!/^[a-f0-9]{64}$/u.test(authority)) throw invalid();
    this.store.transaction(() => {
      if (this.hostedWorkflowAuthority(id) !== undefined) return;
      this.store.setSetting("service", SCOPE, this.#prefix + "workflow-owner:" + digest(id), { format: 1, id, authority });
    });
  }
  hostedWorkflowAuthority(id: string): string | undefined {
    identity(id); const value = this.store.findSetting("service", SCOPE, this.#prefix + "workflow-owner:" + digest(id))?.value;
    if (value === undefined) return undefined;
    if (!object(value) || !keys(value, ["format", "id", "authority"]) || value["format"] !== 1 || value["id"] !== id
      || typeof value["authority"] !== "string" || !/^[a-f0-9]{64}$/u.test(value["authority"])) throw invalid();
    return value["authority"];
  }
  #saveHosted(value: ProviderGroupHostedBinding): void { parseHostedBinding(value); this.store.setSetting("service", SCOPE, this.#prefix + "hosted:" + digest(value.id), value); }
  binding(sessionId: string, atRevision?: bigint): ProviderGroupBinding | undefined {
    const row = this.bindingRecord(sessionId, atRevision); if (!row?.binding || row.released || row.memberRemoved) return undefined;
    const group = this.#read(row.binding.group);
    if (!group.config?.members.some(member => member.key === row.binding!.memberKey)) return undefined;
    return structuredClone(row.binding);
  }
  bindingRecord(sessionId: string, atRevision?: bigint): ProviderGroupBindingRecord | undefined {
    identity(sessionId); const row = this.store.findSetting("service", SCOPE, this.#bindingKey(sessionId));
    if (!row || atRevision !== undefined && row.revision > atRevision) return undefined;
    return structuredClone(parseBinding(row.value));
  }
  commitBinding(sessionId: string, binding: ProviderGroupBinding, expectedGroupRevision: bigint): void {
    identity(sessionId); assertBinding(binding);
    this.store.transaction(() => {
      const current = this.#read(binding.group), revision = BigInt(current.revision);
      if (revision !== expectedGroupRevision) throw new RevisionConflictError("provider group", groupKey(binding.group), expectedGroupRevision, revision);
      if (!current.config?.members.some(member => member.key === binding.memberKey && member.backendId === binding.backendId && member.providerId === binding.providerId)) throw invalid();
      this.#writeBinding({ format: 1, sessionId, binding: { ...binding, groupRevision: revision.toString() }, released: false });
    });
  }
  release(sessionId: string): void { identity(sessionId); this.#writeBinding({ format: 1, sessionId, released: true }); }
  bindings(key?: ProviderGroupKey): readonly ProviderGroupBindingRecord[] {
    return this.#bindingRows().filter(row => !key || row.binding && sameKey(row.binding.group, key));
  }
  cooling(key: ProviderGroupKey, now: number): readonly ProviderGroupCooling[] {
    return this.#read(key).cooling.filter(row => row.until > now);
  }
  cool(key: ProviderGroupKey, value: ProviderGroupCooling, now: number): void {
    assertCooling(value); this.store.transaction(() => {
      const current = this.#read(key); if (!current.config?.members.some(member => member.key === value.memberKey)) return;
      const previous = current.cooling.filter(row => row.until > now && !(row.memberKey === value.memberKey && row.modelId === value.modelId));
      this.#save({ ...current, cooling: [...previous, value] });
    });
  }
  #read(key: ProviderGroupKey): StoredGroup {
    validKey(key); const value = this.store.findSetting("service", SCOPE, this.#prefix + "group:" + digest(groupKey(key)))?.value;
    if (value === undefined) return { format: 1, ...key, revision: "0", cleanup: [], cooling: [] };
    const row = parseGroup(value); if (!sameKey(row, key)) throw invalid(); return row;
  }
  #save(value: StoredGroup): void {
    parseGroup(value);
    if (Buffer.byteLength(JSON.stringify(value)) > 1_048_576) throw new StoreError("The Provider group settings exceed their storage capacity.");
    this.store.setSetting("service", SCOPE, this.#prefix + "group:" + digest(groupKey(value)), value);
  }
  #bindingKey(sessionId: string): string { return this.#prefix + "binding:" + digest(sessionId); }
  #writeBinding(value: ProviderGroupBindingRecord): void {
    parseBinding(value); this.store.setSetting("service", SCOPE, this.#bindingKey(value.sessionId), value);
  }
  #bindingRows(): ProviderGroupBindingRecord[] {
    return this.store.listSettingsByKeyPrefix("service", SCOPE, this.#prefix + "binding:").map(row => parseBinding(row.value));
  }
}
export function groupKey(key: ProviderGroupKey): string { validKey(key); return JSON.stringify([key.backendId, key.providerId]); }
export function sameProviderGroupKey(a: ProviderGroupKey, b: ProviderGroupKey): boolean { return sameKey(a, b); }
export function providerGroupCapacity(member: ProviderGroupMember): number {
  return member.unlimitedCapacity === true ? Number.POSITIVE_INFINITY : member.capacity;
}
export function assertProviderGroupConfig(value: unknown): asserts value is ProviderGroupConfig {
  if (!object(value) || !keys(value, ["strategy", "autoSwitch", "members", "allowFast"]) || !STRATEGIES.includes(String(value["strategy"]))
    || value["allowFast"] !== undefined && typeof value["allowFast"] !== "boolean"
    || typeof value["autoSwitch"] !== "boolean" || !Array.isArray(value["members"]) || value["members"].length > 512) throw invalid();
  const seen = new Set<string>();
  for (const member of value["members"]) {
    if (!object(member) || !keys(member, ["key", "kind", "backendId", "nativeBackendId", "providerId", "nodeId", "displayName", "capacity", "unlimitedCapacity", "weight", "paused", "received"])
      || !["local", "device", "share"].includes(String(member["kind"])) || !bounded(member["key"]) || seen.has(member["key"])
      || !bounded(member["backendId"]) || !bounded(member["nativeBackendId"]) || !bounded(member["providerId"]) || !bounded(member["nodeId"]) || !bounded(member["displayName"])
      || !integer(member["capacity"], 1, 16) || (member["unlimitedCapacity"] !== undefined && typeof member["unlimitedCapacity"] !== "boolean")
      || (member["unlimitedCapacity"] === true && member["capacity"] !== 4)
      || !integer(member["weight"], 1, 100) || typeof member["paused"] !== "boolean") throw invalid();
    seen.add(member["key"]);
    if (member["kind"] === "share") assertReceived(member["received"]); else if (member["received"] !== undefined) throw invalid();
  }
}
function parseGroup(value: unknown): StoredGroup {
  if (!object(value) || !keys(value, ["format", "backendId", "providerId", "revision", "config", "cleanup", "cooling", "ownerNodeId"])
    || value["format"] !== 1 || !bounded(value["backendId"]) || !bounded(value["providerId"]) || !decimal(value["revision"])
    || !Array.isArray(value["cleanup"]) || !Array.isArray(value["cooling"])) throw invalid();
  if (value["ownerNodeId"] !== undefined && !bounded(value["ownerNodeId"])) throw invalid();
  if (value["config"] !== undefined) { assertProviderGroupConfig(value["config"]); if (!value["config"].members.length) throw invalid(); }
  for (const intent of value["cleanup"]) {
    if (!object(intent) || !keys(intent, ["id", "removedMembers", "deleted"]) || !bounded(intent["id"])
      || !Array.isArray(intent["removedMembers"]) || typeof intent["deleted"] !== "boolean") throw invalid();
    assertProviderGroupConfig({ strategy: "ordered", autoSwitch: true, members: intent["removedMembers"] });
  }
  value["cooling"].forEach(assertCooling); return value as unknown as StoredGroup;
}
function parseBinding(value: unknown): ProviderGroupBindingRecord {
  if (!object(value) || !keys(value, ["format", "sessionId", "binding", "released", "memberRemoved"]) || value["format"] !== 1
    || !bounded(value["sessionId"]) || typeof value["released"] !== "boolean"
    || (value["memberRemoved"] !== undefined && typeof value["memberRemoved"] !== "boolean")
    || value["binding"] === undefined && value["released"] !== true
    || value["memberRemoved"] === true && (value["binding"] === undefined || value["released"])) throw invalid();
  if (value["binding"] !== undefined) assertBinding(value["binding"]); return value as unknown as ProviderGroupBindingRecord;
}
function assertBinding(value: unknown): asserts value is ProviderGroupBinding {
  if (!object(value) || !keys(value, ["group", "groupRevision", "memberKey", "backendId", "providerId", "modelId", "ownerNodeId"])
    || !object(value["group"]) || !keys(value["group"], ["backendId", "providerId"]) || !bounded(value["group"]["backendId"])
    || !bounded(value["group"]["providerId"]) || !decimal(value["groupRevision"]) || !bounded(value["memberKey"])
    || !bounded(value["backendId"]) || !bounded(value["providerId"]) || !bounded(value["modelId"])
    || value["ownerNodeId"] !== undefined && !bounded(value["ownerNodeId"])) throw invalid();
}
function parseHostedBinding(value: unknown): ProviderGroupHostedBinding {
  if (!object(value) || !keys(value, ["format", "id", "group", "groupRevision", "member", "modelId", "outerModelId", "phase"]) || value["format"] !== 1
    || !["id", "modelId", "outerModelId"].every(key => bounded(value[key])) || !decimal(value["groupRevision"])
    || !["opening", "ready", "closed", "unknown", "admission_rejected"].includes(String(value["phase"])) || !object(value["group"])
    || !keys(value["group"], ["backendId", "providerId"]) || !bounded(value["group"]["backendId"]) || !bounded(value["group"]["providerId"])) throw invalid();
  assertProviderGroupConfig({ strategy: "ordered", autoSwitch: true, members: [value["member"]] }); return value as unknown as ProviderGroupHostedBinding;
}
function assertReceived(value: unknown): void {
  if (!object(value) || !keys(value, ["joinId", "shareId", "memberId", "generation", "hostServerId", "nativeBackendId", "providerId"])
    || !["joinId", "shareId", "memberId", "hostServerId", "nativeBackendId", "providerId"].every(key => bounded(value[key]))
    || !integer(value["generation"], 1, Number.MAX_SAFE_INTEGER)) throw invalid();
}
function assertCooling(value: unknown): asserts value is ProviderGroupCooling {
  if (!object(value) || !keys(value, ["memberKey", "modelId", "cause", "until"]) || !bounded(value["memberKey"])
    || value["modelId"] !== undefined && !bounded(value["modelId"]) || !["usage-limit", "auth", "overload"].includes(String(value["cause"]))
    || typeof value["until"] !== "number" || !Number.isFinite(value["until"]) || value["until"] <= 0) throw invalid();
}
function invalid(): StoreError { return new StoreError("Provider group data is not a valid current-v1 record."); }
function validKey(key: ProviderGroupKey): void { identity(key.backendId); identity(key.providerId); }
function identity(value: string): void { if (!bounded(value)) throw invalid(); }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function sameKey(a: ProviderGroupKey, b: ProviderGroupKey): boolean { return a.backendId === b.backendId && a.providerId === b.providerId; }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function keys(value: Record<string, unknown>, names: readonly string[]): boolean { return Object.keys(value).every(key => names.includes(key)); }
function bounded(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\0\r\n]/u.test(value); }
function decimal(value: unknown): value is string { return typeof value === "string" && /^(0|[1-9]\d{0,39})$/u.test(value); }
function integer(value: unknown, min: number, max: number): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max; }
