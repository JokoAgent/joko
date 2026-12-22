import { Code, ConnectError } from "@connectrpc/connect";
import type * as contract from "@joko/contracts";
import { NETWORK_ASSISTANT_ID, networkHash, networkHumanId, networkPartnerId } from "@joko/store";

export interface HomeCompanionGrant {
  readonly actorId: string;
  readonly revision: string;
  readonly digest: string;
}

interface Membership {
  readonly id: string;
  readonly memberId: string;
  readonly roomId: string;
  readonly serverId: string;
  readonly grants?: readonly HomeCompanionGrant[];
}

function deny(): never {
  throw new ConnectError("Review this companion's original group access on Home.", Code.PermissionDenied);
}

function policy(value?: contract.PartnerNetworkGuestRequests, previous?: contract.PartnerNetworkGuestRequests) {
  return [value?.trustedOnly ?? false, [...new Set(value?.trustedMemberIds ?? [])].sort(),
    value?.allowGuestMemory ?? previous?.allowGuestMemory ?? false,
    value?.idleReplyLimitEnabled ?? previous?.idleReplyLimitEnabled ?? false,
    value?.idleReplyLimit ?? previous?.idleReplyLimit ?? null];
}

function digest(row: Membership, actor: contract.PartnerNetworkActor, access = actor.guestAccess,
  requests = policy(actor.guestRequests), revision = actor.accessRevision) {
  return networkHash([row.id, row.serverId, row.roomId, row.memberId, actor.id, actor.partnerId,
    actor.homeServerId, actor.ownerId, revision.toString(), access, requests]);
}

function originalActor(row: Membership, serverId: string, room: contract.PartnerNetworkRoom, id: string) {
  const members = room.members.filter(member => member.id === id);
  const actor = members[0];
  if (!actor || members.length !== 1 || actor.kind !== "partner" || actor.state !== "joined" || actor.ownerId !== row.memberId
    || actor.homeServerId !== serverId || actor.id !== networkPartnerId(serverId, actor.partnerId) || actor.accessRevision < 1n
    || !["none", "chat", "read-only-project", "auto", "tools"].includes(actor.guestAccess)
    || room.id !== row.roomId || room.hostServerId !== row.serverId || room.selfId !== row.memberId || room.state !== "active"
    || room.availability !== "available" || !room.members.some(owner => owner.id === row.memberId && owner.kind === "human"
      && owner.homeServerId === serverId && owner.state === "joined" && owner.id === networkHumanId(serverId))) deny();
  return actor;
}

export function homeGrantMatches(row: Membership, actor: contract.PartnerNetworkActor) {
  return row.grants?.find(grant => grant.actorId === actor.id)?.digest === digest(row, actor);
}

// Only a locally initiated change may advance the grant. Directory refresh,
// polling, and replayed room snapshots never authorize a new local capability.
export function updateHomeGrants(row: Membership, serverId: string, before: contract.PartnerNetworkRoom,
  request: contract.ManagePartnerNetworkRequest, room: contract.PartnerNetworkRoom): readonly HomeCompanionGrant[] | undefined {
  const { action } = request;
  if (action === "leave") return [];
  if (!["add-partner", "remove-partner", "set-access", "set-guest-requests", "confirm-home-access"].includes(action)) return row.grants;
  const id = action === "add-partner" ? networkPartnerId(serverId, request.actorId) : request.actorId;
  const existing = row.grants?.find(grant => grant.actorId === id);
  if (existing && BigInt(existing.revision) > room.revision) return row.grants;
  const remaining = row.grants?.filter(grant => grant.actorId !== id) ?? [];
  if (action === "remove-partner") return remaining;
  const actor = originalActor(row, serverId, room, id);
  if (action === "confirm-home-access") {
    if (before.revision !== request.expectedRevision || room.revision !== request.expectedRevision || request.value !== actor.guestAccess
      || digest(row, originalActor(row, serverId, before, id)) !== digest(row, actor)
      || digest(row, actor, request.value, policy(request.guestRequests)) !== digest(row, actor)
      || actor.guestRequests?.allowGuestMemory && !room.supportsGuestMemory
      || actor.guestRequests?.trustedOnly && !room.supportsGuestRequests) deny();
  } else {
    if (room.revision !== request.expectedRevision + 1n) deny();
    if (homeGrantMatches(row, actor)) return row.grants;
    if (action === "add-partner") {
      if (actor.partnerId !== request.actorId || digest(row, actor, "chat", policy()) !== digest(row, actor)) deny();
    } else {
      const previous = originalActor(row, serverId, before, id);
      // A member can always narrow a setting. If the rest of the original
      // policy is unknown, it still needs local review before any dispatch.
      if (!homeGrantMatches(row, previous)) return remaining;
      const expected = action === "set-access"
        ? digest(row, previous, request.value, policy(previous.guestRequests), previous.accessRevision + 1n)
        : digest(row, previous, previous.guestAccess, policy(request.guestRequests, previous.guestRequests));
      if (expected !== digest(row, actor)) deny();
    }
  }
  return [...remaining, { actorId: id, revision: room.revision.toString(), digest: digest(row, actor) }];
}

export function assertHomeCompanion(row: Membership, serverId: string, room: contract.PartnerNetworkRoom, actorId: string,
  job?: contract.PartnerNetworkExecution) {
  if (actorId === NETWORK_ASSISTANT_ID) {
    if (room.assistantId !== actorId || !room.assistantRevision || room.id !== row.roomId || room.hostServerId !== row.serverId
      || room.selfId !== row.memberId || row.memberId !== networkHumanId(serverId) || room.state !== "active" || room.availability !== "available"
      || !room.members.some(owner => owner.id === row.memberId && owner.kind === "human" && owner.state === "joined" && owner.homeServerId === serverId)
      || job && (job.actorId !== actorId || job.requesterId !== row.memberId || job.accessMode !== "owner" || job.roomId !== row.roomId
        || job.status !== "running" || job.lease < 1n || job.kind !== "reply" || job.planId || job.accessRevision !== BigInt(room.assistantRevision))) deny();
    return;
  }
  const actor = originalActor(row, serverId, room, actorId);
  if (!homeGrantMatches(row, actor)) deny();
  if (!job) return;
  if (job.roomId !== row.roomId || job.actorId !== actor.id || job.accessRevision !== actor.accessRevision
    || job.status !== "running" || job.lease < 1n) deny();
  if (job.requesterId === row.memberId) {
    if (job.accessMode !== "owner") deny();
    return;
  }
  const guest = room.members.filter(member => member.id === job.requesterId);
  if (guest.length !== 1 || guest[0]?.kind !== "human" || guest[0].state !== "joined"
    || guest[0].id !== networkHumanId(guest[0].homeServerId)
    || actor.guestAccess === "none" || job.accessMode !== actor.guestAccess
    || actor.guestRequests?.trustedOnly && !actor.guestRequests.trustedMemberIds.includes(job.requesterId)
    || actor.guestRequests?.idleReplyLimitEnabled && !room.supportsIdleGuestReplyLimit) deny();
}
