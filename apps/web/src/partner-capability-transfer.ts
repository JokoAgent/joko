import { validMemoryPreferencesDraft } from "@joko/contracts";
import type { ConnectionKind, ConnectionsDetail, ConnectionsDraft, ConnectionsOwner, MemoryPreferencesDetail } from "@joko/contracts";
import type { OperationApi, PartnerProfileView } from "./model.js";

export interface PartnerSettingsSource {
  readCapabilities(signal: AbortSignal): Promise<TransferCapabilities>;
  readContext(signal: AbortSignal): Promise<MemoryPreferencesDetail>;
  assertCurrent(signal: AbortSignal): void;
}

type SettingsApi = Pick<OperationApi, "partnerConnectionsApi" | "partnerMemoryApi">;
export const transferKinds = ["skills", "toolsets", "mcp"] as const;
export interface TransferCapabilities {
  readonly connections: ConnectionsDetail;
  readonly memory: Pick<MemoryPreferencesDetail, "enabled" | "revision">;
  readonly inputHandoff: boolean;
  readonly allowSchedulerFollow: boolean;
}

function assertOwner(partner: PartnerProfileView, owner: ConnectionsOwner) {
  if (owner.readOnly || partner.id !== owner.partnerId || partner.revision !== owner.revision
    || partner.canonicalSessionId !== owner.canonicalSessionId || partner.homeTargetId !== owner.homeTargetId) {
    throw new Error("The selected partner changed.");
  }
}

export async function readTransferContext(api: Pick<SettingsApi, "partnerMemoryApi">, partner: PartnerProfileView, key: string, signal: AbortSignal) {
  const value = await api.partnerMemoryApi(partner.id, key).preferences(signal);
  signal.throwIfAborted();
  assertOwner(partner, value.owner);
  if (!validMemoryPreferencesDraft(value)) throw new Error("The user context is invalid.");
  return value;
}

export function assertReviewedContext(before: MemoryPreferencesDetail, after: MemoryPreferencesDetail) {
  const a = before.owner, b = after.owner;
  if (a.partnerId !== b.partnerId || a.homeTargetId !== b.homeTargetId || a.canonicalSessionId !== b.canonicalSessionId
    || a.revision !== b.revision || b.readOnly || before.revision !== after.revision
    || before.enabled !== after.enabled || before.userContext !== after.userContext) throw new Error("The reviewed user context changed.");
}

export async function readTransferCapabilities(api: SettingsApi, partner: PartnerProfileView, key: string, signal: AbortSignal): Promise<TransferCapabilities> {
  const connections = await api.partnerConnectionsApi(partner.id, key).read(signal);
  assertOwner(partner, connections.owner);
  const { owner, enabled, revision } = await api.partnerMemoryApi(partner.id, key).preferences(signal);
  signal.throwIfAborted();
  assertOwner(partner, owner);
  // Only selection identifiers, display names and switches are portable. Never retain memory text.
  return { connections: { ...connections, entries: connections.entries.filter(item => !item.personal)
    .map(({ kind, id, name, available, inherited }) => ({ kind, id, name, available, inherited })) },
    memory: { enabled, revision }, allowSchedulerFollow: partner.allowSchedulerFollow ?? false, inputHandoff: partner.capabilities.inputHandoff !== false };
}

function sameSelection(a: ConnectionsDraft, b: ConnectionsDraft, kind: ConnectionKind) {
  return a[kind].mode === b[kind].mode && a[kind].ids.length === b[kind].ids.length
    && a[kind].ids.every((id, index) => id === b[kind].ids[index]);
}

export function reviewTransferCapabilities(source: TransferCapabilities, target: TransferCapabilities) {
  const missing: { kind: ConnectionKind; name: string }[] = [];
  function available(kind: ConnectionKind) {
    const wanted = source.connections[kind];
    const ids = wanted.ids.filter(id => {
      if (target.connections.entries.some(entry => entry.kind === kind && entry.id === id && entry.available && !entry.personal)) return true;
      const original = source.connections.entries.find(entry => entry.kind === kind && entry.id === id);
      missing.push({ kind, name: original?.name ?? id });
      return target.connections[kind].ids.includes(id);
    });
    return { mode: wanted.mode, ids };
  }
  const draft: ConnectionsDraft = { skills: available("skills"), mcp: available("mcp"), toolsets: available("toolsets") };
  const changes = transferKinds.filter(kind => !sameSelection(draft, target.connections, kind));
  return { source, target, draft, changes, missing, memory: source.memory.enabled !== target.memory.enabled,
    follow: source.allowSchedulerFollow !== target.allowSchedulerFollow, handoff: source.inputHandoff !== target.inputHandoff };
}

export function assertReviewedCapabilities(before: TransferCapabilities, after: TransferCapabilities) {
  const a = before.connections, b = after.connections;
  if (a.owner.partnerId !== b.owner.partnerId || a.owner.homeTargetId !== b.owner.homeTargetId
    || a.owner.canonicalSessionId !== b.owner.canonicalSessionId || a.owner.revision !== b.owner.revision
    || b.owner.readOnly || a.revision !== b.revision || a.catalogRevision !== b.catalogRevision
    || before.memory.revision !== after.memory.revision || before.memory.enabled !== after.memory.enabled
    || before.allowSchedulerFollow !== after.allowSchedulerFollow
    || before.inputHandoff !== after.inputHandoff || transferKinds.some(kind => !sameSelection(a, b, kind))) {
    throw new Error("The reviewed settings changed.");
  }
}

export async function applyTransferCapabilities(api: Pick<OperationApi, "partnerConnectionsApi" | "partnerMemoryApi" | "updatePartner">,
  partner: PartnerProfileView, key: string, review: ReturnType<typeof reviewTransferCapabilities>,
  readSource: () => Promise<TransferCapabilities>, signal: AbortSignal, beforeWrite: () => void) {
  const { source, target, draft } = review;
  const destination = await readTransferCapabilities(api, partner, key, signal);
  assertReviewedCapabilities(target, destination);
  assertReviewedCapabilities(source, await readSource());
  signal.throwIfAborted();
  if (review.changes.length) {
    beforeWrite();
    const saved = await api.partnerConnectionsApi(partner.id, key).save(destination.connections, draft, signal);
    assertOwner(partner, saved.owner);
    if ((saved.revision ?? 0n) <= (target.connections.revision ?? 0n) || transferKinds.some(kind => !sameSelection(saved, draft, kind))) {
      throw new Error("Connection settings were not confirmed.");
    }
  }
  if (review.memory) {
    const memory = api.partnerMemoryApi(partner.id, key);
    const current = await memory.preferences(signal);
    assertOwner(partner, current.owner);
    if (current.revision !== target.memory.revision || current.enabled !== target.memory.enabled) throw new Error("Memory settings changed.");
    signal.throwIfAborted();
    beforeWrite();
    const saved = await memory.savePreferences(current, { enabled: source.memory.enabled }, signal);
    assertOwner(partner, saved.owner);
    if (saved.enabled !== source.memory.enabled || (saved.revision ?? 0n) <= (current.revision ?? 0n)) throw new Error("Memory update was not confirmed.");
  }
  if (review.handoff || review.follow) {
    signal.throwIfAborted();
    beforeWrite();
    const saved = await api.updatePartner(partner.id, partner.revision, {
      ...(review.follow && { allowSchedulerFollow: source.allowSchedulerFollow }),
      ...(review.handoff && { inputHandoff: source.inputHandoff }),
      ...(review.handoff && partner.usesDirectoryDefaults && { usesDirectoryDefaults: false }) }, signal);
    const updated = saved.partner;
    if (updated.id !== partner.id || updated.homeTargetId !== partner.homeTargetId || updated.canonicalSessionId !== partner.canonicalSessionId
      || updated.revision <= partner.revision || updated.usesDirectoryDefaults !== (!review.handoff && partner.usesDirectoryDefaults)
      || (updated.allowSchedulerFollow ?? false) !== source.allowSchedulerFollow || (updated.capabilities.inputHandoff !== false) !== source.inputHandoff
      || updated.capabilities.permissionMode !== partner.capabilities.permissionMode || updated.capabilities.planMode !== partner.capabilities.planMode
      || JSON.stringify(updated.capabilities.modelChain) !== JSON.stringify(partner.capabilities.modelChain)) throw new Error("Partner preferences were not confirmed.");
    return saved;
  }
  return undefined;
}
