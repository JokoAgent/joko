import { randomUUID } from "node:crypto";
import type { OperationalStore } from "./operational-store.js";
import { operationBodyHash } from "./serialization.js";
import { PartnerNetworkRounds, networkRoundJobId, type NetworkRoundTurn } from "./partner-network-rounds.js";
import { PartnerNetworkPlans, type NetworkExecutionSettlement } from "./partner-network-plans.js";
import type { PartnerGroupAvatarAsset } from "./partner-group-store.js";

function memberPhotoKey(id: string) { return "member-avatar:" + networkHash([networkIdentity(id)]); }

interface CompanionWriter { id: string; accessRevision: number }
export interface NetworkActor {
  id: string; kind: "human" | "partner"; name: string; ownerId: string; homeServerId: string; partnerId: string;
  role: "owner" | "admin" | "member"; state: "joined" | "left" | "removed";
  guestAccess: "none" | "chat" | "read-only-project" | "auto" | "tools"; accessRevision: number; description: string; nickname: string;
  notifications?: { mode: "all" | "mentions" | "none"; revision: number };
  credentialDigest: string; joinedAfter: number; readSequence: number; readerRevision: number; unreadSequence: number; removedFromList: boolean;
  guestRequests?: NetworkGuestRequests;
  guestReplyCount?: number;
  lastPostAt?: number; lastReplyAt?: number;
  avatarSha256?: string;
}
export interface NetworkGuestRequests {
  readonly trustedOnly: boolean;
  readonly trustedMemberIds: readonly string[];
  readonly allowGuestMemory?: boolean;
  readonly idleReplyLimit?: number;
  readonly idleReplyLimitEnabled?: boolean;
}
export interface NetworkRoom {
  format: 1; id: string; name: string; topic: string; description: string; hostServerId: string; hostOrigin: string; revision: number;
  state: "active" | "archived" | "dissolved"; members: NetworkActor[]; latestSequence: number;
  replyMode: "all" | "mentioned"; speakingMode: "auto" | "sequential"; updatedAt: number; organizerId?: string;
  assistantEnabled?: boolean; assistantRevision?: number;
  singleSpeaker?: boolean; allowMemberMentionAll?: boolean; allowMentionAllPartners?: boolean; avatarSha256?: string;
  allowMemberInvites?: boolean; allowMemberPartners?: boolean;
  joinVerification?: "open" | "approval" | "closed";
  publicAddress?: string; publicAddressId?: string;
  slowmodeSeconds?: number; topicPostSlowmodeSeconds?: number;
  replyInThread?: boolean; chatMode?: "standard" | "topic"; topicPostPermission?: "all" | "managers";
}
export interface NetworkAttachment { id: string; name: string; mediaType: string; sizeBytes: number; }
export interface NetworkTaskCard {
  taskId: string; homeServerId: string; ownerId: string; actorId: string; title: string; status: string;
  revision: number; sessionId: string; execution: number; interactionKind: string; question: string;
}
export interface NetworkMessage {
  requestReceipt?: string;
  // Authority-only link. Projected separately for the original assistant Home.
  assistantReplyTo?: string;
  attachmentLinks?: { attachmentId: string; start: number; end: number }[];
  id: string; sequence: number; authorId: string; authorName: string; text: string; mentions: string[];
  threadRootId: string; quoteId: string; createdAt: number; revision: number; deleted: boolean;
  reactions: { emoji: string; actorIds: string[] }[]; attachments: NetworkAttachment[];
  kind?: "message" | "member-joined" | "thread-share" | "task" | "plan" | "capability-notice";
  replyInThread?: boolean; topicRoot?: boolean; topicTitle?: string; locked?: boolean;
  eventActorId?: string; threadShareId?: string; task?: NetworkTaskCard; capabilityNoticeCode?: string;
  planId?: string; mentionAll?: boolean;
}
interface JoinIdentity { homeServerId: string; displayName: string; credentialDigest: string; }
interface JoinApplication extends JoinIdentity {
  id: string; roomId: string; linkDigest: string; note: string; publicAddress?: string; inviterName: string;
  state: "pending" | "approved" | "rejected" | "expired" | "withdrawn"; createdAt: number; expiresAt: number;
}
export interface NetworkLink { publicAddress?: string; issuerId?: string; issuerRevision?: number; id: string; roomId: string; state: "active" | "revoked" | "consumed"; digest: string; expiresAt: number | null; reusable: boolean; }
export interface NetworkReader { format: 1; actorId: string; threadRootId: string; readSequence: number; following: boolean; }
interface MessageReceipts {
  eligibleCount: number;
  readers: { actorId: string; name: string; readAt: number }[];
}
interface NetworkFailureReader { baseline: number; dismissed: string[]; }
export interface NetworkExecution {
  id: string; roomId: string; actorId: string; requesterId: string; sourceMessageId: string;
  accessMode: "owner" | "chat" | "read-only-project" | "auto" | "tools"; accessRevision: number;
  status: "queued" | "running" | "completed" | "cancelled" | "failed" | "unknown";
  lease: number; leaseExpiresAt: number; failureCode: string; roundId: string; ordinal: number;
  failedAt?: number;
  circle?: number; parallel?: boolean; contextThroughSequence?: number;
  kind?: "reply" | "member-joined" | "plan-decision" | "plan-step"; planId?: string; planPosition?: number; decisionMode?: "auto" | "forced" | "revise";
  guestReplyAdmitted?: boolean;
}
export class PartnerNetworkStoreError extends Error {
  constructor(readonly code: "invalid" | "denied" | "not_found" | "changed" | "expired" | "cooldown", message = "The conversation is unavailable.") { super(message); }
}
const SCOPE = "partner-network.v1";
const DEFAULT_IDLE_GUEST_REPLIES = 5;
const MAX_IDLE_GUEST_REPLIES = 50;
const clone = <T>(value: T): T => structuredClone(value);
const groupAddress = /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/u;
export function publicGroupLinkIdentity(address: string, id: string) {
  if (!groupAddress.test(address) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id)) throw new PartnerNetworkStoreError("invalid");
  return "group-address:" + address + ":" + id;
}
export const networkHash = (value: unknown): string => operationBodyHash(value).slice("sha256:".length);
export function networkIdentity(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value)) throw new PartnerNetworkStoreError("invalid"); return value;
}
export function networkText(value: string, maximum: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > maximum || !allowEmpty && !value.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw new PartnerNetworkStoreError("invalid");
  return value;
}
export const networkInputReceipt = (roomId: string, requesterId: string, operationId: string): string =>
  networkHash([networkIdentity(roomId), networkIdentity(requesterId), networkIdentity(operationId)]);
export const networkHumanId = (serverId: string): string => `person:${networkHash(networkIdentity(serverId))}`;
export const networkPartnerId = (serverId: string, partnerId: string): string => `partner:${networkHash([networkIdentity(serverId), networkIdentity(partnerId)])}`;

export const NETWORK_ASSISTANT_ID = "joko:group-assistant";
// This virtual speaker is resolved on behalf of exactly one joined sender.
// It is never a directory member, guest grant, plan participant or profile.
function groupAssistant(room: NetworkRoom, requesterId: string): NetworkActor | undefined {
  const owner = room.members.find(member => member.id === requesterId && member.kind === "human" && member.state === "joined");
  if (!owner || !room.assistantEnabled || !room.assistantRevision) return undefined;
  return { id: NETWORK_ASSISTANT_ID, kind: "partner", name: "Joko", ownerId: owner.id, homeServerId: owner.homeServerId,
    partnerId: "", role: "member", state: "joined", guestAccess: "none", accessRevision: room.assistantRevision, description: "",
    nickname: "", credentialDigest: "", joinedAfter: 0, readSequence: 0, readerRevision: 0, unreadSequence: 0, removedFromList: false };
}

export function partnerNetworkCanRequestReply(room: NetworkRoom, companion: NetworkActor, requesterId: string): boolean {
  return companion.kind === "partner" && companion.state === "joined"
    && room.members.some(member => member.id === companion.ownerId && member.kind === "human" && member.state === "joined")
    && (companion.ownerId === requesterId || companion.guestAccess !== "none"
      && room.members.some(member => member.id === requesterId && member.kind === "human" && member.state === "joined")
      && (companion.guestRequests?.trustedOnly !== true || companion.guestRequests.trustedMemberIds.includes(requesterId)));
}

export function networkReplyThread(source: Pick<NetworkMessage, "replyInThread" | "topicRoot" | "id" | "threadRootId">): string {
  return source.topicRoot || source.replyInThread ? source.id : source.threadRootId;
}

function mayRemoveAuthor(room: NetworkRoom, actor: NetworkActor, message: NetworkMessage): boolean {
  if (room.state !== "active" || actor.kind !== "human" || actor.state !== "joined"
    || message.kind === "member-joined" || message.kind === "capability-notice" || message.kind === "plan") return false;
  if (actor.id === message.authorId || actor.role === "owner") return true;
  if (actor.role !== "admin") return false;
  const author = room.members.find(member => member.id === message.authorId);
  return message.authorId === NETWORK_ASSISTANT_ID || author?.kind === "partner" || author?.role === "member";
}

export function partnerNetworkCanDelete(room: NetworkRoom, actor: NetworkActor, message: NetworkMessage, root?: NetworkMessage) {
  return !message.deleted && (!message.threadRootId || root?.id === message.threadRootId && !root.deleted)
    && mayRemoveAuthor(room, actor, message);
}

export function partnerNetworkCanEdit(room: NetworkRoom, actor: NetworkActor, message: NetworkMessage, root?: NetworkMessage) {
  return actor.id === message.authorId && (!message.kind || message.kind === "message")
    && !message.planId && !message.task && !message.threadShareId && !message.attachmentLinks?.length
    && partnerNetworkCanDelete(room, actor, message, root);
}

export function partnerNetworkEditWork(message: NetworkMessage, jobs: readonly NetworkExecution[], hasOpenPlan: boolean) {
  const active = jobs.filter(job => job.sourceMessageId === message.id && (job.status === "queued" || job.status === "running"));
  if (!active.length) return "";
  return hasOpenPlan || active.some(job => job.planId || job.requesterId !== message.authorId) ? "stop" : "restart";
}

export function partnerNetworkCanRenameTopic(room: NetworkRoom, actor: NetworkActor, message: NetworkMessage): boolean {
  // Locking stops replies. It does not remove control over the root's title.
  return room.state === "active" && actor.kind === "human" && actor.state === "joined"
    && !message.deleted && !message.threadRootId && (!message.kind || message.kind === "message")
    && (room.chatMode === "topic" || !!message.topicRoot || !!message.topicTitle)
    && (actor.role === "owner" || actor.role === "admin" || actor.id === message.authorId);
}

function topicTitle(value: string) {
  return Array.from(value.replace(/\s+/gu, " ").trim()).slice(0, 80).join("").trimEnd();
}

export function networkNextMessageAt(room: NetworkRoom, actor?: NetworkActor, topicPost = false): number {
  const interval = topicPost ? room.topicPostSlowmodeSeconds : room.slowmodeSeconds;
  if (!actor || actor.kind !== "human" || actor.state !== "joined" || actor.role !== "member" || !interval) return 0;
  const sent = room.chatMode === "topic" ? topicPost ? actor.lastPostAt : actor.lastReplyAt : Math.max(actor.lastPostAt ?? 0, actor.lastReplyAt ?? 0);
  return sent ? sent + interval * 1000 : 0;
}

export function partnerNetworkIdleGuestRepliesPaused(actor: NetworkActor): boolean {
  const limit = idleGuestReplyLimit(actor);
  return limit > 0 && (actor.guestReplyCount ?? 0) >= limit;
}

function idleGuestReplyLimit(actor: NetworkActor): number {
  return actor.guestRequests?.idleReplyLimitEnabled ? actor.guestRequests.idleReplyLimit ?? DEFAULT_IDLE_GUEST_REPLIES : 0;
}

function validIdleGuestReplyLimit(value: number | undefined): boolean {
  return value === undefined || Number.isSafeInteger(value) && value >= 1 && value <= MAX_IDLE_GUEST_REPLIES;
}

/** One writer owns room state, member grants, timeline, queue and immutable effect receipts. */
export class PartnerNetworkStore {
  readonly plans: PartnerNetworkPlans;
  readonly rounds: PartnerNetworkRounds;
  constructor(readonly store: OperationalStore, readonly now: () => number = Date.now) {
    this.rounds = new PartnerNetworkRounds(store);
    this.plans = new PartnerNetworkPlans({ store, now, room: id => this.get(id), save: room => { this.#save(room); },
      message: (roomId, id) => this.message(roomId, id), jobs: roomId => this.executions(roomId), append: (room, message) => this.#append(room, message),
      enqueue: job => { this.#put(job.roomId, `execution:${job.id}`, job); }, end: (job, status, code) => this.#end(job, status, code),
      cancel: roomId => this.#cancel(roomId, undefined, true, "", true), ordinary: (room, requesterId, message, roundId) => this.#queue(room, requesterId, message, roundId) });
  }
  #get<T>(owner: string, key: string): T | undefined { return this.store.findSetting<T>("service", `${SCOPE}:${owner}`, key)?.value; }
  #put<T>(owner: string, key: string, value: T): T { this.store.setSetting("service", `${SCOPE}:${owner}`, key, value); return clone(value); }
  #rows<T>(owner: string, prefix: string): T[] { return this.store.listSettingsByKeyPrefix("service", `${SCOPE}:${owner}`, prefix).map(row => clone(row.value as T)); }
  list(): NetworkRoom[] { return this.#rows<NetworkRoom>("host", "room:").map(room => this.#check(room)); }
  /** Trusted offline recovery overrides room roles while retaining local owners and messages. */
  revokeForeignAccess(serverId: string): { readonly members: number; readonly invitations: number } {
    networkIdentity(serverId);
    return this.store.transaction(() => {
      let members = 0, invitations = 0;
      for (const room of this.list()) {
        if (room.hostServerId !== serverId) throw new PartnerNetworkStoreError("invalid");
        const foreign = new Set(room.members.filter(actor => actor.homeServerId !== serverId).map(actor => actor.id));
        let changed = false;
        if (room.publicAddress) { delete room.publicAddress; delete room.publicAddressId; changed = true; }
        for (const actor of room.members) if (foreign.has(actor.id) && (actor.state === "joined" || actor.credentialDigest)) {
          actor.state = "removed"; actor.credentialDigest = ""; actor.guestAccess = "none"; actor.accessRevision++;
          members++; changed = true;
        }
        if (room.organizerId && foreign.has(room.organizerId)) { delete room.organizerId; changed = true; }
        for (const job of this.executions(room.id)) if (foreign.has(job.requesterId) || foreign.has(job.actorId)) this.#end(job, "cancelled");
        if (changed) this.#save(room);
      }
      for (const link of this.#rows<NetworkLink>("host", "link:")) if (link.state === "active") {
        this.#put("host", `link:${link.digest}`, { ...link, state: "revoked" }); invitations++;
      }
      return { members, invitations };
    });
  }
  get(id: string): NetworkRoom { const room = this.#get<NetworkRoom>("host", `room:${networkIdentity(id)}`); if (!room) throw new PartnerNetworkStoreError("not_found"); return this.#check(room); }
  #check(room: NetworkRoom): NetworkRoom {
    networkText(room.name, 40);
    networkText(room.topic, 250, true);
    networkText(room.description, 2000, true);
    if (room.format !== 1 || !Number.isSafeInteger(room.revision) || room.revision < 1 || !Array.isArray(room.members)
      || !["active", "archived", "dissolved"].includes(room.state) || !Number.isSafeInteger(room.latestSequence) || room.latestSequence < 0
      || (room.publicAddress !== undefined || room.publicAddressId !== undefined)
        && (!room.publicAddress || !room.publicAddressId || !publicGroupLinkIdentity(room.publicAddress, room.publicAddressId))
      || room.replyInThread !== undefined && typeof room.replyInThread !== "boolean"
      || room.chatMode !== undefined && !["standard", "topic"].includes(room.chatMode)
      || room.topicPostPermission !== undefined && !["all", "managers"].includes(room.topicPostPermission)
      || room.topicPostSlowmodeSeconds !== undefined && (!Number.isInteger(room.topicPostSlowmodeSeconds) || room.topicPostSlowmodeSeconds < 0 || room.topicPostSlowmodeSeconds > 86_400)
      || room.slowmodeSeconds !== undefined && (!Number.isInteger(room.slowmodeSeconds) || room.slowmodeSeconds < 0 || room.slowmodeSeconds > 86_400)
      || room.joinVerification !== undefined && !["open", "approval", "closed"].includes(room.joinVerification)
      || room.assistantEnabled !== undefined && typeof room.assistantEnabled !== "boolean"
      || room.assistantRevision !== undefined && (!Number.isSafeInteger(room.assistantRevision) || room.assistantRevision < 1 || room.assistantRevision > 0xffffffff)
      || room.assistantEnabled && !room.assistantRevision || room.members.some(member => member.id === NETWORK_ASSISTANT_ID)
      || room.allowMemberMentionAll !== undefined && typeof room.allowMemberMentionAll !== "boolean"
      || room.allowMemberInvites !== undefined && typeof room.allowMemberInvites !== "boolean"
      || room.allowMemberPartners !== undefined && typeof room.allowMemberPartners !== "boolean"
      || room.avatarSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(room.avatarSha256)
      || !room.members.every(member => ["human", "partner"].includes(member.kind) && ["joined", "left", "removed"].includes(member.state)
        && ["owner", "admin", "member"].includes(member.role) && ["none", "chat", "read-only-project", "auto", "tools"].includes(member.guestAccess)
        && (member.guestRequests === undefined || member.kind === "partner" && typeof member.guestRequests.trustedOnly === "boolean"
          && Array.isArray(member.guestRequests.trustedMemberIds) && member.guestRequests.trustedMemberIds.length <= 100
          && member.guestRequests.trustedMemberIds.every(id => typeof id === "string")
          && (member.guestRequests.allowGuestMemory === undefined || typeof member.guestRequests.allowGuestMemory === "boolean")
          && (member.guestRequests.idleReplyLimitEnabled === undefined || typeof member.guestRequests.idleReplyLimitEnabled === "boolean")
          && validIdleGuestReplyLimit(member.guestRequests.idleReplyLimit))
        && (member.avatarSha256 === undefined || member.state === "joined" && /^[a-f0-9]{64}$/u.test(member.avatarSha256))
        && validIdleGuestReplyLimit(member.guestReplyCount)
        && (member.notifications === undefined || member.kind === "human" && ["all", "mentions", "none"].includes(member.notifications.mode)
          && Number.isSafeInteger(member.notifications.revision) && member.notifications.revision >= 1)
        && Number.isSafeInteger(member.joinedAfter) && member.joinedAfter >= 0 && member.joinedAfter <= room.latestSequence
        && Number.isSafeInteger(member.readerRevision) && member.readerRevision >= 0
        && Number.isSafeInteger(member.readSequence) && member.readSequence >= 0 && Number.isSafeInteger(member.unreadSequence) && member.unreadSequence >= 0
        && Number.isSafeInteger(member.accessRevision) && member.accessRevision >= 1 && typeof member.credentialDigest === "string")) throw new PartnerNetworkStoreError("invalid", "Rebuild incompatible development conversation data.");
    const accepted = clone(room);
    this.#clearDepartedOrganizer(accepted);
    return accepted;
  }
  #clearDepartedOrganizer(room: NetworkRoom): void {
    if (room.organizerId && !room.members.some(member => member.id === room.organizerId && member.kind === "partner" && member.state === "joined")) {
      delete room.organizerId;
    }
  }
  #save(room: NetworkRoom): NetworkRoom {
    this.#clearDepartedOrganizer(room);
    // A rejoin can reuse the same actor ID. Remove the old image with the
    // membership change, including companions leaving with their owner.
    for (const actor of room.members) {
      if (!actor.avatarSha256 || actor.state === "joined" && room.state !== "dissolved") continue;
      this.store.deleteSetting("service", `${SCOPE}:${room.id}`, memberPhotoKey(actor.id));
      delete actor.avatarSha256;
    }
    return this.#put("host", `room:${room.id}`, { ...room, revision: room.revision + 1, updatedAt: this.now() });
  }
  member(room: NetworkRoom, actorId: string, joined = true): NetworkActor {
    const actor = room.members.find(item => item.id === actorId && item.kind === "human");
    if (!actor || actor.state === "removed" || joined && actor.state !== "joined") throw new PartnerNetworkStoreError("denied"); return actor;
  }
  authenticate(roomId: string, digest: string): NetworkActor {
    const room = this.get(roomId), member = room.members.find(actor => actor.kind === "human" && actor.state !== "removed" && actor.credentialDigest === digest && digest.length === 64);
    if (!member) throw new PartnerNetworkStoreError("denied"); return member;
  }
  assertJoined(roomId: string, actorId: string): { room: NetworkRoom; actor: NetworkActor } { const room = this.get(roomId); return { room, actor: this.member(room, actorId) }; }
  #active(room: NetworkRoom): void { if (room.state !== "active") throw new PartnerNetworkStoreError("denied", "This conversation no longer accepts messages."); }
  #admin(actor: NetworkActor): void { if (!["owner", "admin"].includes(actor.role)) throw new PartnerNetworkStoreError("denied"); }
  assertAvatarManager(roomId: string, actorId: string): void {
    const { room, actor } = this.assertJoined(roomId, actorId);
    this.#admin(actor); this.#active(room);
  }
  assertMemberAvatarOwner(roomId: string, actorId: string, targetId: string): void {
    const { room } = this.assertJoined(roomId, actorId);
    this.#active(room);
    const target = room.members.find(member => member.id === targetId && member.state === "joined");
    if (!target || target.id !== actorId && (target.kind !== "partner" || target.ownerId !== actorId)) {
      throw new PartnerNetworkStoreError("denied");
    }
  }
  readAvatar(roomId: string, actorId: string, sha256: string, targetId?: string): Uint8Array {
    const { room } = this.assertJoined(roomId, actorId);
    const digest = targetId === undefined ? room.avatarSha256
      : room.members.find(member => member.id === targetId && member.state === "joined")?.avatarSha256;
    if (!digest || digest !== sha256 || room.state === "dissolved") throw new PartnerNetworkStoreError("not_found");
    const base64 = this.#get<string>(room.id, targetId === undefined ? "group-avatar" : memberPhotoKey(targetId));
    if (!base64) throw new PartnerNetworkStoreError("not_found");
    return Buffer.from(base64, "base64");
  }
  operation<T>(roomId: string, actorId: string, operationId: string, input: unknown, action: () => T): T {
    const key = `receipt:${networkHash([networkIdentity(actorId), networkIdentity(operationId)])}`, bodyHash = networkHash(input);
    return this.store.transaction(() => {
      const previous = this.#get<{ bodyHash: string; value: T }>(roomId, key);
      if (previous) { if (previous.bodyHash !== bodyHash) throw new PartnerNetworkStoreError("changed", "This operation already names different input."); return clone(previous.value); }
      const value = action(); this.#put(roomId, key, { bodyHash, value }); return value;
    });
  }
  create(input: { operationId: string; serverId: string; origin: string; name: string; displayName: string; partners: readonly { id: string; name: string; description: string }[]; singleSpeaker?: boolean; enableAssistant?: boolean }): NetworkRoom {
    const actorId = networkHumanId(input.serverId);
    return this.operation("host", actorId, input.operationId, input, () => {
      const room: NetworkRoom = { format: 1, id: randomUUID(), name: networkText(input.name.trim(), 40), topic: "", description: "", hostServerId: networkIdentity(input.serverId),
        assistantEnabled: input.enableAssistant === true, assistantRevision: 1,
        hostOrigin: input.origin, revision: 1, state: "active", latestSequence: 0, replyMode: "all", speakingMode: "auto", singleSpeaker: input.singleSpeaker !== false, updatedAt: this.now(),
        members: [{ id: actorId, kind: "human", name: networkText(input.displayName.trim(), 128), ownerId: actorId, homeServerId: input.serverId, partnerId: "",
          role: "owner", state: "joined", guestAccess: "none", accessRevision: 1, description: "", nickname: "", credentialDigest: "", joinedAfter: 0, readSequence: 0, readerRevision: 0, unreadSequence: 0, removedFromList: false }] };
      for (const partner of input.partners) this.#addPartner(room, actorId, partner);
      return this.#put("host", `room:${room.id}`, room);
    });
  }
  publicLink(roomId: string, actorId: string, expectedRevision: number, address: string): NetworkLink {
    const { room } = this.assertJoined(roomId, actorId);
    this.#active(room); this.#revision(room, expectedRevision);
    if (!room.publicAddressId || !address || room.publicAddress !== address || room.joinVerification === "closed") throw new PartnerNetworkStoreError("denied");
    return this.link(networkHash(publicGroupLinkIdentity(address, room.publicAddressId)));
  }
  #publish(room: NetworkRoom, address: string) {
    if (address && !groupAddress.test(address)) throw new PartnerNetworkStoreError("invalid");
    if (room.publicAddress === address) return;
    if (address && this.list().some(item => item.publicAddress === address && item.id !== room.id)) throw new PartnerNetworkStoreError("changed");
    if (room.publicAddress && room.publicAddressId) {
      const digest = networkHash(publicGroupLinkIdentity(room.publicAddress, room.publicAddressId));
      const link = this.#get<NetworkLink>("host", "link:" + digest);
      if (link) this.#put("host", "link:" + digest, { ...link, state: "revoked" });
      delete room.publicAddress; delete room.publicAddressId;
    }
    if (!address) return;
    room.publicAddress = address; room.publicAddressId = randomUUID();
    const digest = networkHash(publicGroupLinkIdentity(address, room.publicAddressId));
    this.#put("host", "link:" + digest, { id: room.publicAddressId, roomId: room.id, publicAddress: address,
      digest, state: "active", reusable: true, expiresAt: null } satisfies NetworkLink);
  }
  assertCanInvite(roomId: string, actorId: string) {
    const { room, actor } = this.assertJoined(roomId, actorId);
    this.#active(room);
    if (room.joinVerification === "closed") throw new PartnerNetworkStoreError("denied");
    if (!room.allowMemberInvites) this.#admin(actor);
    return { room, actor };
  }
  #withdrawMemberLinks(room: NetworkRoom) {
    for (const link of this.#rows<NetworkLink>("host", "link:")) {
      if (link.roomId !== room.id || link.state !== "active" || !link.issuerId) continue;
      const issuer = room.members.find(member => member.id === link.issuerId && member.kind === "human" && member.state === "joined");
      if (!issuer || issuer.accessRevision !== link.issuerRevision || issuer.role === "member" && !room.allowMemberInvites) {
        this.#put("host", "link:" + link.digest, { ...link, state: "revoked" });
      }
    }
  }
  invite(input: { operationId: string; roomId: string; actorId: string; expectedRevision: number; digest: string; reusable: boolean; lifetimeMs: number }): NetworkLink {
    this.assertCanInvite(input.roomId, input.actorId);
    return this.operation(input.roomId, input.actorId, input.operationId, { ...input, digest: undefined }, () => {
      const { room, actor } = this.assertCanInvite(input.roomId, input.actorId); this.#revision(room, input.expectedRevision);
      if (!/^[a-f0-9]{64}$/u.test(input.digest) || !Number.isSafeInteger(input.lifetimeMs) || input.lifetimeMs !== 0 && input.lifetimeMs < 60_000 || input.lifetimeMs > 30 * 86400_000 || input.lifetimeMs === 0 && !input.reusable) throw new PartnerNetworkStoreError("invalid");
      const link: NetworkLink = { id: randomUUID(), roomId: room.id, issuerId: actor.id, issuerRevision: actor.accessRevision, digest: input.digest, state: "active", reusable: input.reusable, expiresAt: input.lifetimeMs === 0 ? null : this.now() + input.lifetimeMs };
      this.#put("host", `link:${input.digest}`, link); return link;
    });
  }
  link(digest: string): NetworkLink {
    const link = this.#get<NetworkLink>("host", `link:${digest}`); if (!link || !/^[a-f0-9]{64}$/u.test(digest)) throw new PartnerNetworkStoreError("not_found");
    if (link.state !== "active") throw new PartnerNetworkStoreError("denied", "This invitation has been used or revoked.");
    if (link.expiresAt !== null && link.expiresAt <= this.now()) throw new PartnerNetworkStoreError("expired", "This invitation has expired.");
    const room = this.get(link.roomId); this.#active(room);
    if (link.publicAddress && (room.publicAddress !== link.publicAddress || room.publicAddressId !== link.id
      || room.joinVerification === "closed")) throw new PartnerNetworkStoreError("denied");
    return clone(link);
  }
  accept(input: { operationId: string; linkDigest: string; homeServerId: string; displayName: string; credentialDigest: string }): { room: NetworkRoom; memberId: string } {
    const actorId = networkHumanId(input.homeServerId), oldLink = this.#get<NetworkLink>("host", `link:${input.linkDigest}`);
    if (!oldLink) throw new PartnerNetworkStoreError("not_found");
    return this.operation(oldLink.roomId, actorId, input.operationId, input, () => {
      const link = this.link(input.linkDigest), room = this.get(link.roomId);
      if ((room.joinVerification ?? "open") !== "open") throw new PartnerNetworkStoreError("denied");
      this.#admit(room, link, input);
      return { room: this.#save(room), memberId: actorId };
    });
  }
  #admit(room: NetworkRoom, link: NetworkLink, input: JoinIdentity) {
    const actorId = networkHumanId(input.homeServerId);
    if (input.homeServerId === room.hostServerId || !/^[a-f0-9]{64}$/u.test(input.credentialDigest)) throw new PartnerNetworkStoreError("denied");
    const previous = room.members.find(actor => actor.id === actorId);
    if (previous?.state === "joined") throw new PartnerNetworkStoreError("changed", "This person already belongs to the group.");
    const actor: NetworkActor = { id: actorId, kind: "human", ownerId: actorId, homeServerId: networkIdentity(input.homeServerId), partnerId: "", name: networkText(input.displayName.trim(), 128),
      role: "member", state: "joined", guestAccess: "none", accessRevision: (previous?.accessRevision ?? 0) + 1, description: "", nickname: "", credentialDigest: input.credentialDigest,
      ...(previous?.lastPostAt ? { lastPostAt: previous.lastPostAt } : {}), ...(previous?.lastReplyAt ? { lastReplyAt: previous.lastReplyAt } : {}),
      joinedAfter: room.latestSequence, readSequence: room.latestSequence, readerRevision: 0, unreadSequence: room.latestSequence, removedFromList: false };
    room.members = room.members.filter(member => member.id !== actorId); room.members.push(actor); this.#capacity(room);
    if (!link.reusable) this.#put("host", `link:${link.digest}`, { ...link, state: "consumed" });
    const event = this.#append(room, { authorId: actor.id, authorName: actor.nickname || actor.name, text: "", mentions: [], threadRootId: "", quoteId: "", attachments: [], kind: "member-joined", eventActorId: actor.id });
    this.#queue(room, actor.id, event, event.id);
  }
  #application(row: JoinApplication, room: NetworkRoom): JoinApplication {
    if (row.state !== "pending") return row;
    const link = this.#get<NetworkLink>("host", "link:" + row.linkDigest);
    if (room.state === "dissolved" || room.joinVerification === "closed" || row.expiresAt > 0 && row.expiresAt <= this.now()
      || !link || link.state !== "active" || link.roomId !== room.id || link.expiresAt !== null && link.expiresAt <= this.now()
      || room.members.some(member => member.state === "joined" && member.id === networkHumanId(row.homeServerId))) {
      return { ...row, state: "expired" };
    }
    return row;
  }
  pendingApplications(room: NetworkRoom, actorId: string): JoinApplication[] {
    const actor = this.member(room, actorId);
    if (!["owner", "admin"].includes(actor.role) || room.state !== "active") return [];
    return this.#pending(room);
  }
  #pending(room: NetworkRoom) {
    return this.#rows<JoinApplication>(room.id, "application:").filter(row => this.#application(row, room).state === "pending")
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }
  reviewJoin(input: { action: string; id: string; roomId: string; homeServerId: string; credentialDigest: string;
    linkDigest?: string; displayName: string; note: string }) {
    return this.store.transaction(() => {
      const room = this.get(input.roomId), key = "application:" + networkIdentity(input.id);
      if (!["submit", "read", "withdraw"].includes(input.action) || networkIdentity(input.homeServerId) === room.hostServerId || !/^[a-f0-9]{64}$/u.test(input.credentialDigest)) throw new PartnerNetworkStoreError("denied");
      const previous = this.#get<JoinApplication>(room.id, key);
      if (previous) {
        if (previous.credentialDigest !== input.credentialDigest || previous.homeServerId !== input.homeServerId) throw new PartnerNetworkStoreError("denied");
        if (input.action === "submit" && (previous.linkDigest !== input.linkDigest || previous.displayName !== input.displayName.trim()
          || previous.note !== input.note.trim())) throw new PartnerNetworkStoreError("changed");
        const row = this.#application(previous, room);
        if (input.action === "withdraw" && row.state === "pending") {
          row.state = "withdrawn"; this.#put(room.id, key, row); this.#save(room);
        }
        if (row.state === "approved") {
          const member = room.members.find(item => item.id === networkHumanId(input.homeServerId) && item.state === "joined");
          if (room.state === "dissolved" || !member || member.credentialDigest !== input.credentialDigest) {
            return { application: { ...row, state: "expired" as const }, room };
          }
        }
        return { application: row, room };
      }
      if (input.action !== "submit" || !input.linkDigest || room.joinVerification !== "approval") throw new PartnerNetworkStoreError("denied");
      const link = this.link(input.linkDigest), pending = this.#pending(room);
      if (link.roomId !== room.id || pending.some(row => row.homeServerId === input.homeServerId)
        || room.members.some(member => member.id === networkHumanId(input.homeServerId) && member.state === "joined")) throw new PartnerNetworkStoreError("changed");
      const now = this.now();
      const application: JoinApplication = { id: input.id, roomId: room.id, linkDigest: link.digest, homeServerId: input.homeServerId,
        credentialDigest: input.credentialDigest, state: "pending", createdAt: now, expiresAt: link.expiresAt ?? 0,
        ...(link.publicAddress ? { publicAddress: link.publicAddress } : {}),
        inviterName: room.members.find(member => member.id === link.issuerId)?.name ?? "",
        displayName: networkText(input.displayName.trim(), 128), note: networkText(input.note.trim(), 200, true) };
      this.#put(room.id, key, application);
      return { application, room: this.#save(room) };
    });
  }
  #capacity(room: NetworkRoom): void { if (room.members.filter(actor => actor.state === "joined").length > 100) throw new PartnerNetworkStoreError("invalid"); }
  #revision(room: NetworkRoom, revision: number): void { if (room.revision !== revision) throw new PartnerNetworkStoreError("changed", "Refresh this conversation before changing it."); }
  #addPartner(room: NetworkRoom, ownerId: string, partner: { id: string; name: string; description: string }): void {
    const owner = this.member(room, ownerId), actorId = networkPartnerId(owner.homeServerId, partner.id), previous = room.members.find(actor => actor.id === actorId);
    if (previous?.state === "joined") throw new PartnerNetworkStoreError("changed");
    room.members = room.members.filter(actor => actor.id !== actorId);
    room.members.push({ id: actorId, kind: "partner", name: networkText(partner.name, 128), description: networkText(partner.description, 8000, true), ownerId,
      homeServerId: owner.homeServerId, partnerId: networkIdentity(partner.id), role: "member", state: "joined", guestAccess: "chat", accessRevision: (previous?.accessRevision ?? 0) + 1,
      nickname: "", credentialDigest: "", joinedAfter: room.latestSequence, readSequence: 0, readerRevision: 0, unreadSequence: 0, removedFromList: false }); this.#capacity(room);
  }
  manage(input: { operationId: string; roomId: string; actorId: string; expectedRevision: number; action: string; targetId: string; value: string; throughSequence: number;
    partner?: { id: string; name: string; description: string }; threadRootId?: string; following?: boolean;
    guestRequests?: NetworkGuestRequests; avatar?: PartnerGroupAvatarAsset | null; profile?: Pick<NetworkRoom, "name" | "topic" | "description">;
    messageTarget?: { messageId: string; expectedRevision: number; edit?: { text: string; rerunIfActive: boolean } } }): NetworkRoom {
    const current = this.get(input.roomId), restoring = input.action === "restore-list";
    const actor = this.member(current, input.actorId, input.action !== "remove-list");
    const { avatar, ...body } = input;
    if (input.action === "delete-message" || input.action === "edit-message") {
      if (!input.messageTarget || (input.action === "edit-message") !== !!input.messageTarget.edit
        || !input.messageTarget.expectedRevision || input.targetId || input.value || input.throughSequence || input.threadRootId
        || input.following !== undefined || input.partner || input.guestRequests) throw new PartnerNetworkStoreError("invalid");
      // A receipt still requires the current authority over the original author.
      const source = this.message(current.id, input.messageTarget.messageId);
      if (input.messageTarget.edit ? !partnerNetworkCanEdit(current, actor, source, source.threadRootId ? this.message(current.id, source.threadRootId) : undefined)
        : !mayRemoveAuthor(current, actor, source)) throw new PartnerNetworkStoreError("denied");
    } else if (input.messageTarget) throw new PartnerNetworkStoreError("invalid");
    if (input.action === "update-profile") {
      this.#admin(actor);
      if (!input.profile || input.targetId || input.value || input.throughSequence || input.threadRootId
        || input.following !== undefined || input.partner || input.guestRequests) throw new PartnerNetworkStoreError("invalid");
    } else if (input.profile) throw new PartnerNetworkStoreError("invalid");
    if (input.action === "group-avatar" || input.action === "member-avatar") {
      if (input.action === "member-avatar") this.assertMemberAvatarOwner(input.roomId, input.actorId, input.targetId);
      else { this.#admin(actor); this.#active(current); }
      if (avatar === undefined || input.action === "group-avatar" && input.targetId || input.value || input.throughSequence || input.threadRootId || input.following !== undefined || input.partner || input.guestRequests) {
        throw new PartnerNetworkStoreError("invalid");
      }
    } else if (avatar !== undefined) throw new PartnerNetworkStoreError("invalid");
    if (input.action === "rename-topic") {
      if (!input.threadRootId || input.targetId || input.throughSequence || input.following !== undefined || input.partner || input.guestRequests) {
        throw new PartnerNetworkStoreError("invalid");
      }
      networkText(input.value, 400);
      if (!partnerNetworkCanRenameTopic(current, actor, this.message(current.id, networkIdentity(input.threadRootId)))) {
        throw new PartnerNetworkStoreError("denied");
      }
    }
    if (restoring) {
      this.#active(current);
      if (input.targetId && input.targetId !== input.actorId) throw new PartnerNetworkStoreError("denied");
    }
    const result = this.operation(input.roomId, input.actorId, input.operationId, avatar === undefined ? body : { ...body, avatarSha256: avatar?.sha256 ?? null }, () => {
      const room = this.get(input.roomId), actor = this.member(room, input.actorId, input.action !== "remove-list");
      const target = room.members.find(member => member.id === input.targetId);
      if (input.action === "remove-list") {
        if (input.targetId && input.targetId !== actor.id) throw new PartnerNetworkStoreError("denied");
        this.#revision(room, input.expectedRevision);
        actor.removedFromList = true;
        return this.#save(room);
      }
      if (["mark-read", "follow-thread"].includes(input.action)) {
        const previous = actor.readerRevision;
        this.#writeReader(room, actor, input);
        if (input.action === "follow-thread") return this.#save(room);
        // A visible message acknowledges only this reader. Keep the revision
        // that was just displayed for a simultaneous topic or settings edit.
        return actor.readerRevision === previous ? room : this.#put("host", `room:${room.id}`, room);
      }
      // Only a concurrent change to the original message invalidates a text draft.
      if (input.action === "edit-message") {
        const { messageId, expectedRevision, edit } = input.messageTarget!;
        const message = this.message(room.id, messageId);
        if (!edit || !partnerNetworkCanEdit(room, actor, message, message.threadRootId ? this.message(room.id, message.threadRootId) : undefined)) {
          throw new PartnerNetworkStoreError("denied");
        }
        const text = networkText(edit.text, 65_536, !!message.attachments.length);
        if (message.revision >= expectedRevision && message.text === text) return room;
        if (message.revision !== expectedRevision) throw new PartnerNetworkStoreError("changed");
        this.#editMessage(room, actor, message, text, input.operationId, edit.rerunIfActive);
        return this.#save(room);
      }
      this.#revision(room, input.expectedRevision);
      if (["archive", "restore", "dissolve", "remove-member", "set-role", "member-invites", "member-partners", "reply-mode", "speaking-mode", "organizer"].includes(input.action)) this.#admin(actor);
      if (room.state === "dissolved" && input.action !== "leave") throw new PartnerNetworkStoreError("denied");
      switch (input.action) {
        case "restore-list":
          this.#active(room);
          if (actor.removedFromList !== true) throw new PartnerNetworkStoreError("changed", "This group is no longer hidden.");
          actor.removedFromList = false;
          break;
        case "update-profile": {
          const profile = input.profile!;
          room.name = networkText(profile.name.trim(), 40);
          room.topic = networkText(profile.topic, 250, true);
          room.description = networkText(profile.description, 2000, true);
          break;
        }
        case "member-avatar": {
          if (!target) throw new PartnerNetworkStoreError("denied");
          const key = memberPhotoKey(target.id);
          if (avatar) {
            this.#put(room.id, key, Buffer.from(avatar.jpeg).toString("base64"));
            target.avatarSha256 = avatar.sha256;
          } else {
            this.store.deleteSetting("service", `${SCOPE}:${room.id}`, key);
            delete target.avatarSha256;
          }
          break;
        }
        case "group-avatar":
          if (avatar) {
            this.#put(room.id, "group-avatar", Buffer.from(avatar.jpeg).toString("base64"));
            room.avatarSha256 = avatar.sha256;
          } else {
            this.store.deleteSetting("service", `${SCOPE}:${room.id}`, "group-avatar");
            delete room.avatarSha256;
          }
          break;
        case "archive": room.state = "archived"; this.plans.stop(room.id); this.#cancel(room.id); break;
        case "restore": room.state = "active"; break;
        case "dissolve": if (actor.role !== "owner") throw new PartnerNetworkStoreError("denied"); this.#publish(room, ""); room.state = "dissolved"; this.plans.stop(room.id); this.#cancel(room.id); break;
        case "leave": this.#remove(room, actor); break;
        case "remove-member": if (!target || target.kind !== "human" || target.role === "owner" || actor.role === "admin" && target.role === "admin") throw new PartnerNetworkStoreError("denied"); this.#remove(room, target); target.state = "removed"; target.credentialDigest = ""; target.guestAccess = "none"; break;
        case "set-role": if (actor.role !== "owner" || !target || target.kind !== "human" || target.state !== "joined" || !["owner", "admin", "member"].includes(input.value)) throw new PartnerNetworkStoreError("denied");
          if (target.id === actor.id && input.value !== "owner" && room.members.filter(member => member.role === "owner" && member.state === "joined").length < 2) throw new PartnerNetworkStoreError("denied", "Transfer ownership or dissolve the group before leaving.");
          target.role = input.value as NetworkActor["role"]; if (input.value === "owner" && target.id !== actor.id) actor.role = "member"; break;
        case "nickname": if (!target || target.id !== actor.id && target.ownerId !== actor.id) throw new PartnerNetworkStoreError("denied"); target.nickname = networkText(input.value.trim(), 128, true); break;
        case "assistant":
          this.#active(room); this.#admin(actor);
          if (!["true", "false"].includes(input.value)) throw new PartnerNetworkStoreError("invalid");
          if (!!room.assistantEnabled !== (input.value === "true")) {
            room.assistantRevision = (room.assistantRevision ?? 1) + 1;
            room.assistantEnabled = input.value === "true";
            this.#cancel(room.id, NETWORK_ASSISTANT_ID);
          }
          break;
        case "reply-in-thread":
          this.#active(room); this.#admin(actor);
          if (room.chatMode === "topic" || input.value !== "true" && input.value !== "false") throw new PartnerNetworkStoreError("invalid");
          room.replyInThread = input.value === "true";
          break;
        case "chat-mode":
          this.#active(room); this.#admin(actor);
          if (input.value !== "topic" && input.value !== "standard") throw new PartnerNetworkStoreError("invalid");
          if (input.value === "topic" && room.chatMode !== "topic") room.replyMode = "mentioned";
          room.chatMode = input.value;
          break;
        case "topic-post-permission":
          this.#active(room); this.#admin(actor);
          if (room.chatMode !== "topic" || input.value !== "all" && input.value !== "managers") throw new PartnerNetworkStoreError("invalid");
          room.topicPostPermission = input.value;
          break;
        case "delete-message": {
          const { messageId, expectedRevision } = input.messageTarget!;
          const message = this.message(room.id, messageId);
          const root = message.threadRootId ? this.message(room.id, message.threadRootId) : undefined;
          if (!partnerNetworkCanDelete(room, actor, message, root)) throw new PartnerNetworkStoreError("denied");
          if (message.revision !== expectedRevision) throw new PartnerNetworkStoreError("changed");
          this.#stopSource(room.id, message);
          this.plans.withdrawSource(room.id, message.id);
          // Keep the original position and author for read-only history and permission checks.
          const removed: NetworkMessage = { id: message.id, sequence: message.sequence, createdAt: message.createdAt,
            revision: message.revision + 1, deleted: true, authorId: message.authorId, authorName: message.authorName,
            threadRootId: message.threadRootId, kind: message.kind, topicRoot: message.topicRoot,
            text: "", mentions: [], quoteId: "", reactions: [], attachments: [] };
          this.#put(room.id, "message:" + message.id, removed);
          break;
        }
        case "rename-topic": {
          const root = this.message(room.id, input.threadRootId!);
          if (!partnerNetworkCanRenameTopic(room, actor, root)) throw new PartnerNetworkStoreError("denied");
          root.topicTitle = topicTitle(input.value);
          this.#put(room.id, "message:" + root.id, root);
          break;
        }
        case "lock-topic":
        case "unlock-topic": {
          this.#active(room); this.#admin(actor);
          const root = this.message(room.id, input.value);
          if (root.deleted || root.threadRootId || root.kind && root.kind !== "message" || room.chatMode !== "topic" && !root.locked) throw new PartnerNetworkStoreError("invalid");
          root.locked = input.action === "lock-topic";
          if (root.locked) this.#cancel(room.id, undefined, true, root.id);
          this.#put(room.id, "message:" + root.id, root);
          break;
        }
        case "topic-slowmode":
        case "slowmode":
          this.#active(room); this.#admin(actor);
          if (!/^(?:0|[1-9]\d{0,4})$/u.test(input.value) || Number(input.value) > 86_400) throw new PartnerNetworkStoreError("invalid");
          if (input.action === "topic-slowmode") {
            if (room.chatMode !== "topic") throw new PartnerNetworkStoreError("invalid");
            room.topicPostSlowmodeSeconds = Number(input.value);
          } else room.slowmodeSeconds = Number(input.value);
          break;
        case "public-address":
          this.#active(room);
          if (actor.role !== "owner" || input.value && room.joinVerification === "closed") throw new PartnerNetworkStoreError("denied");
          this.#publish(room, input.value);
          break;
        case "join-verification":
          this.#active(room); this.#admin(actor);
          if (input.value !== "open" && input.value !== "approval" && input.value !== "closed") throw new PartnerNetworkStoreError("invalid");
          if (input.value === "closed") {
            for (const row of this.#pending(room)) this.#put(room.id, "application:" + row.id, { ...row, state: "expired" });
          }
          room.joinVerification = input.value;
          break;
        case "approve-join":
        case "reject-join": {
          this.#active(room); this.#admin(actor);
          const key = "application:" + networkIdentity(input.value);
          const row = this.#get<JoinApplication>(room.id, key);
          if (!row || this.#application(row, room).state !== "pending") throw new PartnerNetworkStoreError("changed");
          if (input.action === "approve-join") this.#admit(room, this.link(row.linkDigest), row);
          this.#put(room.id, key, { ...row, state: input.action === "approve-join" ? "approved" : "rejected" });
          break;
        }
        case "member-invites":
        case "member-partners":
          this.#active(room);
          if (input.value !== "true" && input.value !== "false") throw new PartnerNetworkStoreError("invalid");
          if (input.action === "member-invites") room.allowMemberInvites = input.value === "true";
          else room.allowMemberPartners = input.value === "true";
          break;
        case "add-partner": this.#active(room); if (room.allowMemberPartners === false) this.#admin(actor);
          if (!input.partner) throw new PartnerNetworkStoreError("invalid"); this.#addPartner(room, actor.id, input.partner); break;
        case "remove-partner": if (!target || target.kind !== "partner" || target.ownerId !== actor.id) throw new PartnerNetworkStoreError("denied"); target.state = "left"; target.accessRevision++; this.#cancel(room.id, target.id); break;
        case "set-access": if (!target || target.kind !== "partner" || target.ownerId !== actor.id || target.state !== "joined" || !["none", "chat", "read-only-project", "auto", "tools"].includes(input.value)) throw new PartnerNetworkStoreError("denied");
          target.guestAccess = input.value as NetworkActor["guestAccess"]; target.accessRevision++; this.#cancel(room.id, target.id); break;
        case "resume-idle-guest-replies":
        case "set-guest-requests": {
          this.#active(room);
          if (!target || target.kind !== "partner" || target.ownerId !== actor.id || target.state !== "joined") throw new PartnerNetworkStoreError("denied");
          if (input.action === "resume-idle-guest-replies") {
            if (input.value || input.guestRequests) throw new PartnerNetworkStoreError("invalid");
            delete target.guestReplyCount;
            break;
          }
          const policy = input.guestRequests;
          if (!policy || input.value || policy.trustedMemberIds.length > 100 || !validIdleGuestReplyLimit(policy.idleReplyLimit)
            || policy.idleReplyLimitEnabled !== undefined && typeof policy.idleReplyLimitEnabled !== "boolean"
            || policy.trustedMemberIds.some(id => id === actor.id || !room.members.some(member => member.id === id
              && member.kind === "human" && member.state === "joined"))) throw new PartnerNetworkStoreError("invalid");
          const previous = target.guestRequests;
          const allowGuestMemory = policy.allowGuestMemory ?? previous?.allowGuestMemory;
          const guestMemoryRevoked = previous?.allowGuestMemory === true && allowGuestMemory === false;
          const idleReplyLimit = policy.idleReplyLimit ?? previous?.idleReplyLimit;
          const idleReplyLimitEnabled = policy.idleReplyLimitEnabled ?? previous?.idleReplyLimitEnabled;
          const changedLimit = (idleReplyLimit ?? DEFAULT_IDLE_GUEST_REPLIES) !== (previous?.idleReplyLimit ?? DEFAULT_IDLE_GUEST_REPLIES);
          if (policy.idleReplyLimitEnabled === false || policy.idleReplyLimitEnabled === true && !previous?.idleReplyLimitEnabled || changedLimit) delete target.guestReplyCount;
          target.guestRequests = { trustedOnly: policy.trustedOnly, trustedMemberIds: [...new Set(policy.trustedMemberIds)].sort(),
            ...(allowGuestMemory === undefined ? {} : { allowGuestMemory }), ...(idleReplyLimit === undefined ? {} : { idleReplyLimit }),
            ...(idleReplyLimitEnabled === undefined ? {} : { idleReplyLimitEnabled }) };
          for (const job of this.executions(room.id)) {
            if (job.actorId !== target.id) continue;
            if (!partnerNetworkCanRequestReply(room, target, job.requesterId) || guestMemoryRevoked && job.accessMode !== "owner") this.#end(job, "cancelled");
          }
          break;
        }
        case "revoke-link": { const link = this.#rows<NetworkLink>("host", "link:").find(item => item.roomId === room.id && item.id === input.value);
          if (!link) throw new PartnerNetworkStoreError("not_found");
          if (link.publicAddress) throw new PartnerNetworkStoreError("denied");
          if (link.issuerId !== actor.id || link.issuerRevision !== actor.accessRevision) this.#admin(actor);
          this.#put("host", `link:${link.digest}`, { ...link, state: "revoked" }); break; }
        case "reply-mode": this.#active(room); if (!["all", "mentioned"].includes(input.value)) throw new PartnerNetworkStoreError("invalid"); room.replyMode = input.value as NetworkRoom["replyMode"]; break;
        case "speaking-mode": if (room.singleSpeaker || !["auto", "sequential"].includes(input.value)) throw new PartnerNetworkStoreError("invalid"); room.speakingMode = input.value as NetworkRoom["speakingMode"]; break;
        case "member-broadcast":
          this.#active(room); this.#admin(actor);
          if (input.value !== "true" && input.value !== "false") throw new PartnerNetworkStoreError("invalid");
          room.allowMemberMentionAll = input.value === "true";
          break;
        case "partner-broadcast":
          if (actor.role !== "owner") throw new PartnerNetworkStoreError("denied");
          this.#active(room);
          if (input.value !== "true" && input.value !== "false") throw new PartnerNetworkStoreError("invalid");
          room.allowMentionAllPartners = input.value === "true"; break;
        case "organizer": if (room.singleSpeaker || input.value && !room.members.some(member => member.id === input.value && member.kind === "partner" && member.state === "joined")) throw new PartnerNetworkStoreError("denied"); room.organizerId = input.value; break;
        case "stop": {
          if (!room.singleSpeaker && (actor.role === "owner" || actor.role === "admin") && !input.threadRootId) {
            this.plans.stop(room.id); this.#cancel(room.id, undefined, true, ""); break;
          }
          const all = input.value === "all"; if (all) this.#admin(actor);
          for (const job of this.executions(room.id)) if ((input.threadRootId === undefined || networkReplyThread(this.message(room.id, job.sourceMessageId)) === input.threadRootId)
            && (all || job.requesterId === actor.id || room.members.some(member => member.id === job.actorId && member.ownerId === actor.id))) this.#end(job, "cancelled");
          if (!input.threadRootId) for (const plan of this.plans.list(room.id)) if (["running", "waiting", "proposed"].includes(plan.status) && (all || plan.requesterId === actor.id)) this.plans.stop(room.id, plan.id);
          break;
        }
        case "continue": { this.#active(room);
          if (input.threadRootId && input.threadRootId !== input.value) throw new PartnerNetworkStoreError("invalid");
          const source = this.messages(room.id).findLast(message => room.members.some(member => member.id === message.authorId && member.kind === "human") && !message.deleted
          && (!message.kind || message.kind === "message") && networkReplyThread(message) === input.value);
          if (!source || !this.canContinue(room.id, input.value)) throw new PartnerNetworkStoreError("not_found"); this.#cancel(room.id, undefined, false, input.value); this.#queue(room, actor.id, source,
            "continued:" + networkInputReceipt(room.id, actor.id, input.operationId)); break; }
        default: throw new PartnerNetworkStoreError("invalid");
      }
      if (["member-invites", "set-role", "leave", "remove-member"].includes(input.action)) this.#withdrawMemberLinks(room);
      return this.#save(room);
    });
    // A replayed receipt must not make a newer hidden room visible again.
    if (restoring) this.#revision(this.get(input.roomId), result.revision);
    return result;
  }
  #remove(room: NetworkRoom, actor: NetworkActor): void {
    if (actor.role === "owner" && room.members.filter(member => member.kind === "human" && member.role === "owner" && member.state === "joined").length < 2 && room.state !== "dissolved") throw new PartnerNetworkStoreError("denied", "Transfer ownership or dissolve the group before leaving.");
    actor.state = "left"; actor.accessRevision++;
    for (const member of room.members) if (member.ownerId === actor.id && member.kind === "partner") { member.state = "left"; member.guestAccess = "none"; member.accessRevision++; }
    for (const job of this.executions(room.id)) if (job.requesterId === actor.id || room.members.some(member => member.id === job.actorId && member.ownerId === actor.id)) this.#end(job, "cancelled");
  }
  messages(roomId: string): NetworkMessage[] { this.get(roomId); return this.#rows<NetworkMessage>(roomId, "message:").sort((a, b) => a.sequence - b.sequence); }
  #mentionPrefix(actor: NetworkActor) { return "mention:" + networkHash([actor.id, actor.credentialDigest]) + ":"; }
  personalMentions(roomId: string, actorId: string) {
    const { room, actor } = this.assertJoined(roomId, actorId);
    if (room.state === "dissolved" || actor.kind !== "human") throw new PartnerNetworkStoreError("denied");
    return new Map(this.#rows<{ id: string; unread: boolean }>(roomId, this.#mentionPrefix(actor)).map(row => [row.id, row.unread]));
  }
  markMentionsRead(roomId: string, actorId: string, operationId: string, seen: { messageId: string; revision: number }[]): NetworkRoom {
    const { room, actor } = this.assertJoined(roomId, actorId);
    if (room.state === "dissolved" || actor.kind !== "human") throw new PartnerNetworkStoreError("denied");
    if (!seen.length || seen.length > 100 || new Set(seen.map(item => item.messageId)).size !== seen.length
      || seen.some(item => !Number.isSafeInteger(item.revision) || item.revision < 1)) throw new PartnerNetworkStoreError("invalid");
    const prefix = this.#mentionPrefix(actor);
    this.operation(roomId, actorId, operationId, { action: "mark-mentions-read", prefix, seen }, () => {
      let changed = false;
      for (const { messageId, revision } of seen) {
        const key = prefix + networkIdentity(messageId);
        const row = this.#get<{ id: string; unread: boolean }>(roomId, key);
        if (!row || row.id !== messageId) throw new PartnerNetworkStoreError("denied");
        const message = this.message(roomId, messageId);
        if (message.deleted || message.revision !== revision) throw new PartnerNetworkStoreError("changed");
        if (!row.unread) continue;
        this.#put(roomId, key, { id: messageId, unread: false });
        changed = true;
      }
      if (changed) {
        actor.readerRevision++;
        this.#put("host", "room:" + roomId, room);
      }
      return true;
    });
    return this.get(roomId);
  }
  // Receipts are private to the original author. Keep them out of shared
  // messages, execution inputs, exports and the message's edit revision.
  #receipts(room: NetworkRoom, message: NetworkMessage) {
    if (message.deleted || message.kind && message.kind !== "message") return;
    return this.#get<MessageReceipts>(room.id, `receipts:${message.id}`);
  }
  readByOthers(room: NetworkRoom, actor: NetworkActor, message: NetworkMessage) {
    if (room.state === "dissolved" || actor.kind !== "human" || actor.state !== "joined"
      || message.authorId !== actor.id || actor.joinedAfter >= message.sequence) return;
    const receipts = this.#receipts(room, message);
    return receipts && receipts.readers.length > 0;
  }
  messageReaders(roomId: string, actorId: string, messageId: string) {
    const { room, actor } = this.assertJoined(roomId, actorId), message = this.message(room.id, messageId);
    if (this.readByOthers(room, actor, message) === undefined) throw new PartnerNetworkStoreError("denied");
    const { eligibleCount, readers } = this.#receipts(room, message)!;
    return { messageId, eligibleCount, readCount: readers.length, listed: true, readers: readers.map(({ actorId, name, readAt }) => {
      const current = room.members.find(member => member.id === actorId && member.state === "joined" && member.joinedAfter < message.sequence);
      return { actorId, name: current ? this.#authorName(room, current) : name, readAtMs: BigInt(readAt), formerMember: !current };
    }) };
  }
  #recordRead(room: NetworkRoom, actor: NetworkActor, message: NetworkMessage) {
    if (actor.id === message.authorId || actor.id === NETWORK_ASSISTANT_ID || actor.joinedAfter >= message.sequence) return;
    const receipts = this.#receipts(room, message);
    if (!receipts || receipts.readers.some(reader => reader.actorId === actor.id)) return;
    receipts.readers.push({ actorId: actor.id, name: this.#authorName(room, actor), readAt: this.now() });
    this.#put(room.id, `receipts:${message.id}`, receipts);
  }
  #recordRange(room: NetworkRoom, actor: NetworkActor, messages: NetworkMessage[], rootId: string, previous: number, through: number) {
    for (const message of messages) {
      if (message.threadRootId === rootId && message.sequence > previous && message.sequence <= through) this.#recordRead(room, actor, message);
    }
  }
  reader(roomId: string, actorId: string, threadRootId: string): NetworkReader {
    const { actor } = this.assertJoined(roomId, actorId);
    return this.#reader(roomId, actor, threadRootId);
  }
  #readerKey(actor: NetworkActor, threadRootId: string) {
    return `read:${networkHash([actor.id, actor.credentialDigest, threadRootId])}`;
  }
  #reader(roomId: string, actor: NetworkActor, threadRootId: string): NetworkReader {
    const actorId = actor.id;
    if (!threadRootId) return { format: 1, actorId, threadRootId, readSequence: actor.readSequence, following: false };
    const value = this.#get<NetworkReader>(roomId, this.#readerKey(actor, threadRootId));
    if (value && (value.format !== 1 || value.actorId !== actorId || value.threadRootId !== threadRootId || !Number.isSafeInteger(value.readSequence)
      || value.readSequence < 0 || typeof value.following !== "boolean")) throw new PartnerNetworkStoreError("invalid");
    return value ?? { format: 1, actorId, threadRootId, readSequence: 0, following: false };
  }
  #writeReader(room: NetworkRoom, actor: NetworkActor, input: { action: string; threadRootId?: string; throughSequence: number; following?: boolean }): void {
    const rootId = input.threadRootId ?? "", through = input.throughSequence;
    if (!Number.isSafeInteger(through) || through < 0 || through > room.latestSequence) throw new PartnerNetworkStoreError("invalid");
    if (!rootId) {
      if (input.action !== "mark-read" || input.following !== undefined) throw new PartnerNetworkStoreError("invalid");
      if (through > actor.readSequence) {
        this.#recordRange(room, actor, this.messages(room.id), "", actor.readSequence, through);
        actor.readSequence = through; actor.readerRevision++;
      }
      return;
    }
    const root = this.message(room.id, rootId);
    if (root.threadRootId || root.deleted && input.action !== "mark-read") throw new PartnerNetworkStoreError("not_found");
    const reader = this.reader(room.id, actor.id, rootId);
    if (input.action === "follow-thread") {
      if (typeof input.following !== "boolean") throw new PartnerNetworkStoreError("invalid");
      // A follow toggle restates the reader position; it never marks unseen replies read.
      this.#put(room.id, this.#readerKey(actor, rootId), { ...reader, following: input.following }); return;
    }
    const messages = this.messages(room.id);
    if (through > 0 && !messages.some(message => message.sequence === through && (message.id === rootId || message.threadRootId === rootId))) throw new PartnerNetworkStoreError("invalid");
    if (through > reader.readSequence) {
      this.#recordRange(room, actor, messages, rootId, reader.readSequence, through);
      this.#put(room.id, this.#readerKey(actor, rootId), { ...reader, readSequence: through });
      actor.readerRevision++;
    }
  }
  setNotifications(roomId: string, actorId: string, operationId: string, mode: string, expectedRevision: number): NetworkRoom {
    const { room, actor } = this.assertJoined(roomId, actorId);
    this.#active(room);
    if (mode !== "all" && mode !== "mentions" && mode !== "none") throw new PartnerNetworkStoreError("invalid");
    this.operation(roomId, actorId, operationId, { action: "notifications", mode, expectedRevision,
      membership: networkHash([actor.id, actor.credentialDigest]) }, () => {
      if ((actor.notifications?.revision ?? 0) !== expectedRevision) throw new PartnerNetworkStoreError("changed");
      if (actor.notifications?.mode !== mode) {
        actor.notifications = { mode, revision: expectedRevision + 1 };
        actor.readerRevision++;
        this.#put("host", `room:${roomId}`, room);
      }
      return true;
    });
    return this.get(roomId);
  }
  unreadState(roomId: string, actorId: string) {
    const { room, actor } = this.assertJoined(roomId, actorId), readers = new Map<string, NetworkReader>();
    const mode = actor.notifications?.mode ?? "all";
    const alerts: { messageId: string; threadRootId: string; sequence: number; messageRevision: number }[] = [];
    let unread = false, mentioned = false;
    if (room.state !== "active") return { unread, mentioned, alerts };
    const personal = this.personalMentions(roomId, actorId);
    for (const message of this.messages(roomId).reverse()) {
      if (message.deleted || message.authorId === actorId || message.kind === "member-joined" || message.sequence <= actor.joinedAfter) continue;
      const root = message.threadRootId;
      let reader = readers.get(root);
      if (!reader) { reader = this.#reader(roomId, actor, root); readers.set(root, reader); }
      if (message.sequence <= reader.readSequence) continue;
      // A broadcast has no personal receipt. Acknowledging a named mention
      // clears its attention without advancing either conversation cursor.
      const addressed = message.mentions.includes(actorId) && personal.get(message.id) !== false;
      if (root && !reader.following && !addressed) continue;
      unread = true;
      mentioned ||= addressed;
      if (actor.removedFromList || mode === "none" || alerts.length >= 100
        || mode === "mentions" && !addressed || message.kind === "capability-notice") continue;
      if (message.assistantReplyTo && this.message(room.id, message.assistantReplyTo).authorId !== actorId) continue;
      alerts.push({ messageId: message.id, threadRootId: root, sequence: message.sequence, messageRevision: message.revision });
    }
    return { unread, mentioned, alerts: alerts.reverse() };
  }
  message(roomId: string, messageId: string): NetworkMessage { const value = this.#get<NetworkMessage>(roomId, `message:${networkIdentity(messageId)}`); if (!value) throw new PartnerNetworkStoreError("not_found"); return clone(value); }
  #append(room: NetworkRoom, message: Omit<NetworkMessage, "id" | "sequence" | "createdAt" | "reactions" | "deleted" | "revision">): NetworkMessage {
    const now = this.now();
    if (!message.kind || message.kind === "message" || message.kind === "thread-share") {
      const sender = room.members.find(member => member.id === message.authorId && member.kind === "human");
      if (sender) {
        if (networkNextMessageAt(room, sender, message.topicRoot) > now) throw new PartnerNetworkStoreError("cooldown", "Wait for the group message interval before sending again.");
        if (message.threadRootId) sender.lastReplyAt = now;
        else sender.lastPostAt = now;
      }
    }
    const value: NetworkMessage = { ...message, id: randomUUID(), sequence: ++room.latestSequence, createdAt: now, revision: 1, deleted: false, reactions: [] };
    if ((!value.kind || value.kind === "message") && (value.text.trim() || value.attachments.length)
      && room.members.some(actor => actor.id === value.authorId && actor.kind === "human" && actor.state === "joined")) {
      const eligibleCount = room.members.filter(actor => actor.state === "joined" && actor.id !== value.authorId).length;
      this.#put<MessageReceipts>(room.id, `receipts:${value.id}`, { eligibleCount, readers: [] });
    }
    for (const actor of room.members) if (actor.kind === "human" && actor.state === "joined" && actor.id !== value.authorId) actor.unreadSequence = value.sequence;
    this.#put(room.id, `message:${value.id}`, value); return value;
  }
  #writer(input: { roomId: string; actorId: string; companion?: CompanionWriter }) {
    const { room, actor: owner } = this.assertJoined(input.roomId, input.actorId);
    if (!input.companion) return { room, actor: owner };
    const { id, accessRevision } = input.companion;
    const actor = room.members.find(member => member.id === id);
    if (!actor || actor.kind !== "partner" || actor.state !== "joined" || actor.ownerId !== owner.id
      || actor.homeServerId !== owner.homeServerId || actor.accessRevision !== accessRevision) throw new PartnerNetworkStoreError("denied");
    this.#active(room);
    return { room, actor };
  }
  #authorName(room: NetworkRoom, actor: NetworkActor) {
    const name = actor.nickname || actor.name;
    if (actor.kind !== "partner") return name;
    const owner = this.member(room, actor.ownerId);
    return `${name} (${owner.nickname || owner.name})`;
  }
  #messageOperation(roomId: string, actorId: string, operationId: string, input: unknown,
    publish: () => NetworkMessage & { threadReceipt?: { createdThread: boolean; sharedMessageId?: string; shareError?: string } }) {
    const receipt = this.operation(roomId, actorId, operationId, input, () => {
      const { id, threadReceipt } = publish();
      return { id, threadReceipt };
    });
    const current = this.message(roomId, receipt.id);
    return receipt.threadReceipt ? { ...current, threadReceipt: receipt.threadReceipt } : current;
  }
  send(input: { operationId: string; roomId: string; actorId: string; companion?: CompanionWriter; text: string; mentions: readonly string[]; mentionAll: boolean; mentionAllPartners?: boolean; threadRootId: string; quoteId: string; attachments: readonly NetworkAttachment[]; forcePlan?: boolean; topicTitle?: string; topicPost?: boolean; assistantRevision?: number; assistantReplyInThread?: boolean;
    replyTargetId?: string; shareToMain?: boolean }): NetworkMessage & {
      threadReceipt?: { createdThread: boolean; sharedMessageId?: string; shareError?: string }
    } {
    this.#writer(input);
    return this.#messageOperation(input.roomId, input.actorId, input.operationId, input, () => {
      const { room, actor } = this.#writer(input); this.#active(room);
      if (input.companion && (input.mentionAll || input.mentionAllPartners || input.attachments.length || input.forcePlan
        || input.assistantRevision !== undefined || !!input.threadRootId !== !!input.replyTargetId
        || input.threadRootId && input.quoteId)) throw new PartnerNetworkStoreError("invalid");
      const text = networkText(input.text, 8_000, true); if (!text.trim() && !input.attachments.length || input.attachments.length > 20) throw new PartnerNetworkStoreError("invalid");
      const joined = room.members.filter(member => member.state === "joined");
      const assistant = input.assistantRevision !== undefined ? groupAssistant(room, actor.id) : undefined;
      if (input.assistantRevision !== undefined && (!assistant || input.assistantRevision !== assistant.accessRevision || input.forcePlan)) throw new PartnerNetworkStoreError("changed");
      if (assistant && input.mentions.includes(assistant.id)) joined.push(assistant);
      if (input.mentions.length > 100 || input.mentions.some(id => !joined.some(member => member.id === id))) throw new PartnerNetworkStoreError("changed", "A mentioned member has left. Edit the message before sending.");
      if (input.mentionAll && !room.allowMemberMentionAll) this.#admin(actor);
      if (input.mentionAllPartners && !room.allowMentionAllPartners) throw new PartnerNetworkStoreError("invalid", "Mentioning all companions is disabled in this group.");
      const root = input.threadRootId ? this.message(room.id, input.threadRootId) : undefined;
      if (root && (root.deleted || root.threadRootId || input.forcePlan)) throw new PartnerNetworkStoreError("invalid");
      if (input.shareToMain && !input.replyTargetId) throw new PartnerNetworkStoreError("invalid");
      let createdThread: boolean | undefined;
      if (input.replyTargetId) {
        const target = this.message(room.id, input.replyTargetId);
        if (!root || target.deleted || [target, root].some(row => row.kind === "member-joined" || row.kind === "capability-notice")
          || (target.threadRootId || target.id) !== root.id) throw new PartnerNetworkStoreError("changed");
        createdThread = !target.threadRootId && !this.messages(room.id).some(row => !row.deleted && row.threadRootId === root.id);
      }
      const topicRoot = room.chatMode === "topic" && !root;
      if (input.topicPost !== undefined && input.topicPost !== topicRoot) throw new PartnerNetworkStoreError("changed");
      if (root?.locked || topicRoot && room.topicPostPermission === "managers" && actor.role === "member") throw new PartnerNetworkStoreError("denied");
      if (input.topicTitle && !topicRoot || topicRoot && input.forcePlan) throw new PartnerNetworkStoreError("invalid");
      const title = topicTitle(networkText(input.topicTitle ?? "", 512, true));
      const quote = input.quoteId ? this.message(room.id, input.quoteId) : undefined;
      if (quote && (quote.deleted || topicRoot || (root ? quote.id !== root.id && quote.threadRootId !== root.id : !!quote.threadRootId))) {
        throw new PartnerNetworkStoreError("changed", "The quoted message is unavailable.");
      }
      const reply = quote ?? (room.chatMode === "topic" ? undefined : root);
      const broadcast = input.mentionAll || input.mentionAllPartners === true;
      const replyTo = !broadcast && reply && (!reply.kind || reply.kind === "message")
        ? joined.find(member => member.kind === "partner" && member.id === reply.authorId) : undefined;
      const named = [...input.mentions, ...(replyTo ? [replyTo.id] : [])];
      const audience = joined.filter(member => member.kind === "human" ? input.mentionAll : input.mentionAllPartners === true);
      const mentions = [...new Set([...named, ...audience.map(member => member.id)])].filter(id => id !== actor.id);
      for (const attachment of input.attachments) {
        const saved = this.#get<{ actorId: string; attachment: NetworkAttachment; complete: boolean }>(room.id, `media:${networkIdentity(attachment.id)}`);
        if (!saved?.complete || saved.actorId !== actor.id || networkHash(saved.attachment) !== networkHash(attachment)) throw new PartnerNetworkStoreError("denied");
      }
      const message = this.#append(room, { authorId: actor.id, authorName: this.#authorName(room, actor), text, mentions, mentionAll: input.mentionAllPartners === true,
        threadRootId: input.threadRootId, quoteId: input.quoteId, attachments: [...input.attachments],
        requestReceipt: networkInputReceipt(room.id, actor.id, input.operationId),
        ...(!root && !topicRoot && room.replyInThread && !input.forcePlan ? { replyInThread: true } : {}),
        ...(topicRoot ? { topicRoot: true, ...(title ? { topicTitle: title } : {}) } : {}) });
      // A room broadcast alone is not a personal mention, even though its recipients
      // also appear in the public mentions array.
      for (const recipient of joined) if (recipient.kind === "human" && recipient.id !== actor.id && input.mentions.includes(recipient.id)) {
        this.#put(room.id, this.#mentionPrefix(recipient) + message.id, { id: message.id, unread: true });
      }
      // The reply and the optional main card have one original receipt. A
      // forbidden card cannot roll back a posted reply or cause a retry.
      const sent = createdThread === undefined ? message : { ...message, threadReceipt: { createdThread,
        ...(input.shareToMain ? this.#sharePostedReply(room, actor, message.id) : {}) } };
      // A publication by a companion does not carry its human owner's
      // authority to start a plan, cancel another reply or reset guest limits.
      if (input.companion) { this.#save(room); return sent; }
      for (const companion of joined) if (companion.kind === "partner" && companion.ownerId === actor.id) delete companion.guestReplyCount;
      const specific = named.some(id => id !== actor.id && joined.some(member => member.id === id && member.kind === "partner"));
      const directed = named.length > 0 || broadcast;
      const automatic = !directed && room.replyMode === "all" && (!root || room.chatMode !== "topic");
      const mayReply = specific || input.mentionAllPartners === true || automatic;
      if (assistant) {
        const direct = input.mentions.includes(assistant.id) || !directed && reply?.authorId === assistant.id;
        if ((!direct && !automatic) || input.assistantReplyInThread !== !!message.replyInThread) throw new PartnerNetworkStoreError("changed");
        // Each sender has an independent serialized task. A later sender must
        // neither cancel another Home's work nor be able to claim its lease.
        this.#queueAssistant(room, actor, assistant, message, "assistant:" + message.id);
      }
      // An implicit request in assistant mode never fans out to other companions.
      if (room.assistantEnabled && automatic && !input.forcePlan || assistant && !input.mentionAllPartners
        && !named.some(id => id !== assistant.id && joined.some(member => member.id === id && member.kind === "partner"))) {
        this.#save(room); return sent;
      }
      if (room.singleSpeaker) {
        if (mayReply) this.#singleSpeakerSend(room, actor, message);
      } else if ((mayReply || input.forcePlan === true)
        && (networkReplyThread(message) || !this.plans.onSend(room, actor, message, { force: input.forcePlan === true, specific, directed }))) {
        this.#cancel(room.id, undefined, false, networkReplyThread(message)); this.#queue(room, actor.id, message, message.id);
      }
      this.#save(room); return sent;
    });
  }
  #queueAssistant(room: NetworkRoom, actor: NetworkActor, assistant: NetworkActor, message: NetworkMessage, roundId: string) {
    const job: NetworkExecution = { id: networkRoundJobId(roundId, 0, assistant.id), roomId: room.id, actorId: assistant.id,
      requesterId: actor.id, sourceMessageId: message.id, accessMode: "owner", accessRevision: assistant.accessRevision,
      status: "queued", lease: 0, leaseExpiresAt: 0, failureCode: "", roundId, ordinal: 0, kind: "reply" };
    this.#put(room.id, "execution:" + job.id, job);
  }
  #singleSpeakerSend(room: NetworkRoom, requester: NetworkActor, message: NetworkMessage): void {
    const eligible = this.plans.eligible(room, requester.id), explicit = message.mentions.length > 0;
    const responders = explicit ? message.mentions.flatMap(id => eligible.filter(actor => actor.id === id)) : eligible;
    if (!networkReplyThread(message) && this.plans.onTalkSend(room, requester, message, responders, explicit)) return;
    // A Thread and an interruption of an active queue are ordinary, sequential replies.
    if (!networkReplyThread(message)) this.#cancel(room.id, undefined, false, "");
    this.#queue(room, requester.id, message, message.id, explicit ? responders.map(actor => actor.id) : responders.slice(0, 1).map(actor => actor.id));
  }
  #queue(room: NetworkRoom, requesterId: string, message: NetworkMessage, roundId: string, selected?: readonly string[]): void {
    if (message.kind === "thread-share" || message.kind === "task") return;
    const original = roundId === message.id ? undefined : this.rounds.continuation(room.id, message.id);
    const responders = room.members.filter(actor => partnerNetworkCanRequestReply(room, actor, requesterId)
      && (selected ? selected.includes(actor.id) : original ? original.includes(actor.id) : message.kind === "member-joined" || (message.mentions.length ? message.mentions.includes(actor.id) : room.replyMode === "all")));
    const ordered = message.mentions.length ? [...responders].sort((a, b) => message.mentions.indexOf(a.id) - message.mentions.indexOf(b.id)) : responders;
    const turns = this.rounds.start({ room, requesterId, message, roundId, responders: original ? original.filter(id => responders.some(actor => actor.id === id)) : ordered.map(actor => actor.id), mentionAll: message.mentionAll === true, continued: roundId !== message.id });
    this.#queueTurns(room, requesterId, message, roundId, turns.filter(turn => responders.some(actor => actor.id === turn.actorId)));
  }
  #queueTurns(room: NetworkRoom, requesterId: string, message: NetworkMessage, roundId: string, turns: readonly NetworkRoundTurn[]): void {
    for (const turn of turns) {
      const actor = room.members.find(member => member.id === turn.actorId && partnerNetworkCanRequestReply(room, member, requesterId)); if (!actor) continue;
      const job: NetworkExecution = { id: networkRoundJobId(roundId, turn.circle, actor.id), roomId: room.id, requesterId, sourceMessageId: message.id,
        accessMode: actor.ownerId === requesterId ? "owner" : actor.guestAccess as "chat" | "read-only-project" | "auto" | "tools", accessRevision: actor.accessRevision,
        status: "queued", lease: 0, leaseExpiresAt: 0, failureCode: "", roundId, ...turn, kind: message.kind === "member-joined" ? "member-joined" : "reply" };
      this.#put(room.id, `execution:${job.id}`, job);
    }
  }
  /** Service-owned task publications never wake a group lane or replay a native effect. */
  appendActorMessage(input: { roomId: string; ownerId: string; actorId: string; operationId: string; text: string; attachments?: readonly NetworkAttachment[]; task?: NetworkTaskCard;
    threadReply?: { threadRootId: string; mentionActorId: string; actorAccessRevision: number; executionId: string; executionLease: number } }): NetworkMessage {
    this.assertJoined(input.roomId, input.ownerId);
    return this.#messageOperation(input.roomId, input.ownerId, input.operationId, input, () => {
      const { room } = this.assertJoined(input.roomId, input.ownerId); this.#active(room);
      const actor = room.members.find(member => member.id === input.actorId && member.kind === "partner" && member.state === "joined" && member.ownerId === input.ownerId);
      if (!actor) throw new PartnerNetworkStoreError("denied");
      const text = networkText(input.text, 24_000, true), attachments = input.attachments ?? [];
      if (!text.trim() && !attachments.length && !input.task || attachments.length > 20) throw new PartnerNetworkStoreError("invalid");
      const thread = input.threadReply;
      if (thread) {
        const job = this.#get<NetworkExecution>(room.id, `execution:${networkIdentity(thread.executionId)}`);
        const speaker = room.members.find(member => member.id === thread.mentionActorId && member.kind === "partner"
          && member.state === "joined" && member.ownerId === input.ownerId);
        if (input.task || attachments.length || !job || !speaker || actor.accessRevision !== thread.actorAccessRevision
          || speaker.accessRevision !== job.accessRevision || job.actorId !== speaker.id || job.lease !== thread.executionLease
          || job.kind !== "reply" || job.accessMode !== "owner" || job.requesterId !== input.ownerId
          || job.status !== "completed" && (job.status !== "running" || job.leaseExpiresAt <= this.now())) {
          throw new PartnerNetworkStoreError("denied");
        }
        const source = this.message(room.id, job.sourceMessageId), root = this.message(room.id, networkIdentity(thread.threadRootId));
        if (source.deleted || root.deleted || root.threadRootId || root.locked || networkReplyThread(source) !== root.id) {
          throw new PartnerNetworkStoreError("denied");
        }
      }
      for (const attachment of attachments) { const saved = this.media(room.id, attachment.id);
        if (!saved.complete || saved.actorId !== input.ownerId || networkHash(saved.attachment) !== networkHash(attachment)) throw new PartnerNetworkStoreError("denied"); }
      if (input.task) { const card = input.task;
        [card.taskId, card.actorId, card.homeServerId, card.ownerId].forEach(networkIdentity); if (card.sessionId) networkIdentity(card.sessionId);
        if (card.actorId !== actor.id || card.ownerId !== actor.ownerId || card.homeServerId !== actor.homeServerId || !Number.isSafeInteger(card.revision) || card.revision < 1
          || !Number.isSafeInteger(card.execution) || card.execution < 1 || !["preparing", "queued", "running", "waiting", "completed", "failed", "refused", "cancelled", "timed-out", "unknown"].includes(card.status)
          || card.status === "refused" && (text || attachments.length || card.interactionKind || card.question)
          || !["", "permission", "question", "plan_review"].includes(card.interactionKind)) throw new PartnerNetworkStoreError("invalid");
        networkText(card.title, 120); networkText(card.question, 16_000, true);
      }
      const message = this.#append(room, { authorId: actor.id, authorName: this.#authorName(room, actor), text,
        mentions: thread ? [thread.mentionActorId] : [], threadRootId: thread?.threadRootId ?? "", quoteId: "",
        attachments: [...attachments], kind: input.task ? "task" : "message", ...(input.task ? { task: clone(input.task) } : {}) });
      this.#save(room); return message;
    });
  }
  #sharePostedReply(room: NetworkRoom, actor: NetworkActor, replyId: string) {
    if (room.chatMode === "topic") return { shareError: "THREAD_SHARE_FORBIDDEN" };
    if (networkNextMessageAt(room, actor) > this.now()) return { shareError: "MESSAGE_INTERVAL" };
    return { sharedMessageId: this.#appendThreadShare(room, actor, replyId).id };
  }
  #appendThreadShare(room: NetworkRoom, actor: NetworkActor, replyId: string) {
    return this.#append(room, { authorId: actor.id, authorName: this.#authorName(room, actor), text: "",
      mentions: [], threadRootId: "", quoteId: "", attachments: [], kind: "thread-share", threadShareId: replyId });
  }
  shareThread(input: { roomId: string; ownerId: string; operationId: string; sourceId: string }): NetworkRoom {
    this.assertJoined(input.roomId, input.ownerId);
    return this.operation(input.roomId, input.ownerId, input.operationId, input, () => {
      const { room, actor } = this.assertJoined(input.roomId, input.ownerId); this.#active(room); const reply = this.message(room.id, input.sourceId);
      if (room.chatMode === "topic" || reply.deleted || !reply.threadRootId || this.message(room.id, reply.threadRootId).deleted) throw new PartnerNetworkStoreError("denied");
      this.#appendThreadShare(room, actor, reply.id);
      return this.#save(room);
    });
  }
  react(input: { operationId: string; roomId: string; actorId: string; companion?: CompanionWriter; messageId: string; emoji: string; add: boolean }): NetworkMessage {
    this.#writer(input);
    return this.#messageOperation(input.roomId, input.actorId, input.operationId, input, () => {
      const { room, actor } = this.#writer(input); this.#active(room); const message = this.message(room.id, input.messageId);
      if (message.deleted || message.threadRootId && this.message(room.id, message.threadRootId).deleted) throw new PartnerNetworkStoreError("not_found");
      const emoji = networkText(input.emoji, 128); let reaction = message.reactions.find(row => row.emoji === emoji);
      if (!reaction) { reaction = { emoji, actorIds: [] }; message.reactions.push(reaction); }
      reaction.actorIds = reaction.actorIds.filter(id => id !== actor.id); if (input.add) reaction.actorIds.push(actor.id);
      message.reactions = message.reactions.filter(row => row.actorIds.length); this.#put(room.id, `message:${message.id}`, message); this.#save(room); return message;
    });
  }
  executions(roomId: string): NetworkExecution[] { return this.#rows<NetworkExecution>(roomId, "execution:"); }
  failureReader(roomId: string, actorId: string): NetworkFailureReader {
    const { actor } = this.assertJoined(roomId, actorId);
    const key = "failure-reader:" + networkHash([actor.id, actor.credentialDigest]);
    const saved = this.#get<NetworkFailureReader>(roomId, key);
    if (saved) return saved;
    const last = this.messages(roomId).at(-1);
    return this.#put(roomId, key, { baseline: Math.max(0, (last?.createdAt ?? 0) - 1), dismissed: [] });
  }
  markFailuresRead(roomId: string, actorId: string, operationId: string, keys: string[], pending: () => readonly string[]): NetworkRoom {
    const { actor } = this.assertJoined(roomId, actorId);
    if (!keys.length || keys.length > 50 || new Set(keys).size !== keys.length) throw new PartnerNetworkStoreError("invalid");
    const key = "failure-reader:" + networkHash([actor.id, actor.credentialDigest]);
    this.operation(roomId, actorId, operationId, { action: "mark-failures-read", key, keys }, () => {
      const current = this.failureReader(roomId, actorId), eligible = new Set(pending());
      const seen = keys.filter(id => eligible.has(id) && !current.dismissed.includes(id));
      if (seen.length) {
        this.#put(roomId, key, { baseline: current.baseline, dismissed: [...current.dismissed, ...seen].slice(-50) });
        this.#save(this.get(roomId));
      }
      return true;
    });
    return this.get(roomId);
  }
  canContinue(roomId: string, threadRootId = ""): boolean {
    const room = this.get(roomId); if (room.singleSpeaker || room.state !== "active" || this.executions(roomId).some(job => ["queued", "running"].includes(job.status))) return false;
    const source = this.messages(roomId).findLast(message => !message.deleted && (!message.kind || message.kind === "message") && networkReplyThread(message) === threadRootId && room.members.some(actor => actor.kind === "human" && actor.id === message.authorId));
    const root = threadRootId ? this.message(roomId, threadRootId) : undefined;
    return !!source && !root?.deleted && !root?.locked && this.rounds.canContinue(roomId, source.id);
  }
  #editMessage(room: NetworkRoom, actor: NetworkActor, message: NetworkMessage, text: string, operationId: string, rerun: boolean) {
    const active = this.executions(room.id).filter(job => job.sourceMessageId === message.id && (job.status === "queued" || job.status === "running"));
    const restart = rerun && partnerNetworkEditWork(message, active, !!this.plans.current(room.id)) === "restart";
    const receipt = networkInputReceipt(room.id, actor.id, operationId);
    this.rounds.stopRoom(room.id, [message.id]);
    for (const job of active) this.#end(job, "cancelled");
    message.text = text;
    message.revision++;
    message.requestReceipt = receipt;
    this.#put(room.id, "message:" + message.id, message);
    if (!restart) return;

    const assistant = groupAssistant(room, actor.id);
    if (assistant && active.some(job => job.actorId === assistant.id && job.accessRevision === assistant.accessRevision)) {
      this.#queueAssistant(room, actor, assistant, message, "assistant:" + receipt);
    }
    const others = active.filter(job => job.actorId !== NETWORK_ASSISTANT_ID);
    if (others.length) this.#queue(room, actor.id, message, "edited:" + receipt,
      this.rounds.continuation(room.id, message.id) ?? others.map(job => job.actorId));
  }
  #stopSource(roomId: string, message: NetworkMessage) {
    const ids = new Set([message.id]);
    if (!message.threadRootId) {
      for (const row of this.messages(roomId)) if (row.threadRootId === message.id) ids.add(row.id);
    }
    this.rounds.stopRoom(roomId, [...ids]);
    for (const job of this.executions(roomId)) if (ids.has(job.sourceMessageId)) this.#end(job, "cancelled");
  }
  #end(job: NetworkExecution, status: NetworkExecution["status"], failureCode = ""): NetworkExecution {
    if (!["queued", "running"].includes(job.status)) return job;
    const ended = this.#put(job.roomId, `execution:${job.id}`, { ...job, status, leaseExpiresAt: 0, failureCode,
      ...(["failed", "unknown"].includes(status) && { failedAt: this.now() }) });
    if (["unknown", "failed", "cancelled"].includes(status)) this.plans.interrupted(job, failureCode || "outcome-unknown");
    return ended;
  }
  #cancel(roomId: string, actorId?: string, includePlans = true, threadRootId?: string, keepAssistant = !includePlans): void { if (!actorId) this.rounds.stopRoom(roomId, threadRootId === undefined ? undefined : this.messages(roomId).filter(message => networkReplyThread(message) === threadRootId).map(message => message.id)); for (const job of this.executions(roomId)) if ((!actorId || job.actorId === actorId)
    && (!keepAssistant || job.actorId !== NETWORK_ASSISTANT_ID)
    && (threadRootId === undefined || networkReplyThread(this.message(roomId, job.sourceMessageId)) === threadRootId)
    && (includePlans || job.kind !== "plan-step")) this.#end(job, "cancelled"); }
  validateExecution(roomId: string, executionId: string, lease: number, ownerId: string): { room: NetworkRoom; actor: NetworkActor; job: NetworkExecution } {
    const { room } = this.assertJoined(roomId, ownerId); this.#active(room); const job = this.#get<NetworkExecution>(room.id, `execution:${networkIdentity(executionId)}`);
    const actor = job?.actorId === NETWORK_ASSISTANT_ID ? groupAssistant(room, ownerId)
      : job && room.members.find(member => member.id === job.actorId && member.kind === "partner" && member.ownerId === ownerId && member.state === "joined");
    if (!job || !actor || job.status !== "running" || job.lease !== lease || job.leaseExpiresAt <= this.now() || job.accessRevision !== actor.accessRevision
      || !partnerNetworkCanRequestReply(room, actor, job.requesterId) || job.accessMode === "owner" && job.requesterId !== actor.ownerId
      || job.accessMode !== "owner" && actor.guestAccess !== job.accessMode) throw new PartnerNetworkStoreError("denied", "This execution lease or companion authorization has ended.");
    return { room, actor, job: clone(job) };
  }
  claim(roomId: string, ownerId: string, actorId: string, occupiedExecutionIds: readonly string[] = []): NetworkExecution | undefined {
    return this.store.transaction(() => {
      const { room } = this.assertJoined(roomId, ownerId); if (room.state !== "active") return undefined;
      const actor = actorId === NETWORK_ASSISTANT_ID ? groupAssistant(room, ownerId)
        : room.members.find(member => member.id === actorId && member.ownerId === ownerId && member.kind === "partner" && member.state === "joined");
      if (!actor) throw new PartnerNetworkStoreError("denied");
      if (occupiedExecutionIds.length > 4) throw new PartnerNetworkStoreError("invalid", "Too many occupied conversation executions.");
      const occupied = new Set(occupiedExecutionIds.map(networkIdentity));
      let jobs = this.executions(room.id); for (const job of jobs) if (job.status === "running" && job.leaseExpiresAt <= this.now()) this.#end(job, "unknown", "lease-expired");
      jobs = this.executions(room.id);
      for (const ended of jobs.filter(job => ["completed", "failed", "cancelled", "unknown"].includes(job.status) && !["plan-decision", "plan-step"].includes(job.kind ?? ""))) this.#settleRound(room, ended, false);
      jobs = this.executions(room.id);
      const scope = (job: NetworkExecution) => job.planId ? `plan:${job.planId}` : networkReplyThread(this.message(room.id, job.sourceMessageId));
      const busy = new Set(jobs.filter(job => job.actorId === actorId && (actorId !== NETWORK_ASSISTANT_ID || job.requesterId === ownerId)
        && (occupied.has(job.id) || job.status === "running" && job.leaseExpiresAt > this.now())).map(scope));
      const queued = jobs.filter(item => item.actorId === actorId && item.status === "queued" && item.accessRevision === actor.accessRevision
        && partnerNetworkCanRequestReply(room, actor, item.requesterId)
        && !busy.has(scope(item)) && this.rounds.canClaim(item, jobs))
        .sort((left, right) => this.message(room.id, left.sourceMessageId).sequence - this.message(room.id, right.sourceMessageId).sequence
          || (left.circle ?? 0) - (right.circle ?? 0) || left.ordinal - right.ordinal);
      const limit = idleGuestReplyLimit(actor);
      const awaitingAdmission = limit > 0 ? jobs.filter(job => job.actorId === actorId && job.status === "running"
        && !job.guestReplyAdmitted && this.#limitedGuestReply(job)).length : 0;
      let completedWithoutReply = false;
      for (const job of queued) {
        if (limit > 0 && this.#limitedGuestReply(job)) {
          if (partnerNetworkIdleGuestRepliesPaused(actor)) {
            this.#completePausedGuestReply(room, actor, job);
            completedWithoutReply = true;
            continue;
          }
          // Other threads may already hold the available dispatch slots.
          if ((actor.guestReplyCount ?? 0) + awaitingAdmission >= limit) continue;
        }
        const next = { ...job, status: "running" as const, lease: job.lease + 1, leaseExpiresAt: this.now() + 30_000,
          ...(["plan-decision", "plan-step"].includes(job.kind ?? "") ? {} : { contextThroughSequence: this.rounds.contextThrough(room, job) }) };
        this.#put(room.id, `execution:${job.id}`, next); this.#save(room); return next;
      }
      if (completedWithoutReply) this.#save(room);
      return undefined;
    });
  }
  settle(input: NetworkExecutionSettlement): NetworkExecution {
    this.assertJoined(input.roomId, input.ownerId);
    return this.store.transaction(() => {
      const old = this.#get<NetworkExecution>(input.roomId, `execution:${networkIdentity(input.executionId)}`);
      if (old && ["plan-decision", "plan-step"].includes(old.kind ?? "") && ["complete", "fail"].includes(input.action)) {
        const receipt = this.plans.receipt(input); if (receipt) return receipt;
      }
      if (old?.lease === input.lease && ["completed", "failed"].includes(old.status)) {
        const receipt = this.#get<{ inputHash: string }>(input.roomId, `settlement:${old.id}:${old.lease}`);
        if (receipt?.inputHash !== networkHash(input)) throw new PartnerNetworkStoreError("changed"); return old;
      }
      const { room, actor, job } = this.validateExecution(input.roomId, input.executionId, input.lease, input.ownerId);
      if (input.attachmentLinks?.length) {
        if (input.action !== "complete" || input.decision || input.attachmentLinks.length > 100) throw new PartnerNetworkStoreError("invalid");
        let through = 0;
        for (const link of input.attachmentLinks) {
          if (!Number.isSafeInteger(link.start) || !Number.isSafeInteger(link.end) || link.start < through || link.end <= link.start
            || link.end > input.text.length || /[\r\n\[\]\\]/u.test(input.text.slice(link.start, link.end))
            || !input.attachments?.some(file => file.id === link.attachmentId)) throw new PartnerNetworkStoreError("invalid");
          through = link.end;
        }
      }
      if (input.capabilityNoticeCode !== undefined) {
        const code = "READ_ONLY_ENGINE_UNSUPPORTED";
        const planStep = job.kind === "plan-step";
        if (input.capabilityNoticeCode !== code || job.accessMode !== "read-only-project" || job.kind === "plan-decision"
          || input.decision || input.attachments?.length
          || (planStep ? input.action !== "fail" || input.failureCode !== code || input.text !== ""
            : input.action !== "complete" || input.failureCode !== "" || input.text !== "NO_REPLY")) {
          throw new PartnerNetworkStoreError("invalid");
        }
        const source = this.message(room.id, job.sourceMessageId);
        this.#append(room, { kind: "capability-notice", capabilityNoticeCode: code, authorId: actor.id,
          authorName: actor.nickname || actor.name, eventActorId: actor.id, threadRootId: networkReplyThread(source),
          text: "Read-only project access requires a supported local engine.", mentions: [], quoteId: "", attachments: [] });
      }
      if (input.action === "renew") return this.#put(room.id, `execution:${job.id}`, { ...job, leaseExpiresAt: this.now() + 30_000 });
      if (input.action === "admit-guest-reply") {
        if (!this.#limitedGuestReply(job) || input.text || input.failureCode || input.attachments?.length || input.decision || input.capabilityNoticeCode
          || input.seenNoteIds?.length || input.completionId) {
          throw new PartnerNetworkStoreError("invalid");
        }
        if (job.guestReplyAdmitted) return job;
        if (this.#recordGuestReplyAdmission(actor, job)) {
          if (idleGuestReplyLimit(actor) > 0) this.#save(room);
          return job;
        }
        const ended = this.#completePausedGuestReply(room, actor, job);
        this.#save(room); return ended;
      }
      if (!["complete", "fail"].includes(input.action)) throw new PartnerNetworkStoreError("invalid");
      const text = networkText(input.text, 24_000, true);
      for (const attachment of input.attachments ?? []) { const saved = this.media(room.id, attachment.id);
        if (!saved.complete || saved.actorId !== input.ownerId || networkHash(saved.attachment) !== networkHash(attachment)) throw new PartnerNetworkStoreError("denied"); }
      if ((input.attachments?.length ?? 0) > 20) throw new PartnerNetworkStoreError("invalid");
      const failureCode = input.action === "fail" && ["model-unavailable", "runtime-unavailable", "failed", "timeout", "outcome-unknown", "input-unavailable", "workdir-unavailable",
        "IMAGE_INPUT_UNSUPPORTED", "MODEL_UNAVAILABLE", "AUTH_REQUIRED", "RATE_LIMITED", "UPSTREAM_OVERLOADED", "QUOTA_EXCEEDED", "NETWORK_ERROR", "RUNTIME_TIMEOUT", "RUNTIME_ERROR", "READ_ONLY_ENGINE_UNSUPPORTED"].includes(input.failureCode) ? input.failureCode : input.action === "fail" ? "failed" : "";
      // Older homes may first report an accepted guest turn when it settles.
      const admitted = input.action !== "complete" || input.capabilityNoticeCode !== undefined
        || !this.#limitedGuestReply(job) || this.#recordGuestReplyAdmission(actor, job);
      if (["plan-decision", "plan-step"].includes(job.kind ?? "")) {
        const ended = this.plans.settle(room, actor, job, input, failureCode, !admitted); this.#save(room); return ended;
      }
      // A claim or a failed delivery is not evidence that the partner
      // processed the source. A completed turn may also choose NO_REPLY.
      if (admitted && input.action === "complete" && !input.capabilityNoticeCode) {
        this.#recordRead(room, actor, this.message(room.id, job.sourceMessageId));
      }
      const published = admitted && input.action === "complete" && (!!text.trim() || !!input.attachments?.length)
        && text.trim() !== "NO_REPLY" && this.rounds.mayPublish(job);
      if (published) {
        const source = this.message(room.id, job.sourceMessageId), owner = this.member(room, actor.ownerId);
        this.#append(room, { authorId: actor.id, authorName: `${actor.nickname || actor.name} (${owner.nickname || owner.name})`, text, mentions: [], threadRootId: networkReplyThread(source),
          ...(actor.id === NETWORK_ASSISTANT_ID ? { assistantReplyTo: source.id } : {}),
          quoteId: "", attachments: [...input.attachments ?? []], ...(input.attachmentLinks?.length ? { attachmentLinks: input.attachmentLinks } : {}) });
      }
      this.#put(room.id, `settlement:${job.id}:${job.lease}`, { inputHash: networkHash(input) }); this.#save(room);
      const ended = this.#end(job, input.action === "complete" ? "completed" : "failed", failureCode); this.#settleRound(room, ended, published); return ended;
    });
  }
  #limitedGuestReply(job: NetworkExecution): boolean {
    return job.accessMode !== "owner" && (job.kind === undefined || job.kind === "reply"
      || job.kind === "plan-step" && !!job.planId && this.plans.get(job.roomId, job.planId).kind === "talk");
  }
  #completePausedGuestReply(room: NetworkRoom, actor: NetworkActor, job: NetworkExecution): NetworkExecution {
    if (job.kind === "plan-step") return this.plans.settle(room, actor, job, { roomId: room.id, ownerId: actor.ownerId,
      executionId: job.id, lease: job.lease, action: "complete", text: "NO_REPLY", failureCode: "", completionId: "idle-guest-limit" }, "", true);
    const ended = this.#end(job, "completed");
    this.#settleRound(room, ended, false); return ended;
  }
  #recordGuestReplyAdmission(actor: NetworkActor, job: NetworkExecution): boolean {
    if (job.guestReplyAdmitted) return true;
    if (partnerNetworkIdleGuestRepliesPaused(actor)) return false;
    if (idleGuestReplyLimit(actor) > 0) actor.guestReplyCount = (actor.guestReplyCount ?? 0) + 1;
    job.guestReplyAdmitted = true;
    this.#put(job.roomId, `execution:${job.id}`, job);
    return true;
  }
  #settleRound(room: NetworkRoom, job: NetworkExecution, published: boolean): void {
    const eligible = room.members.filter(actor => partnerNetworkCanRequestReply(room, actor, job.requesterId)).map(actor => actor.id);
    const turns = this.rounds.settled({ room, job, jobs: this.executions(room.id), published, eligible });
    if (turns.length) this.#queueTurns(room, job.requesterId, this.message(room.id, job.sourceMessageId), job.roundId, turns);
  }
  recover(): void { this.store.transaction(() => { for (const room of this.list()) { this.rounds.stopRoom(room.id); for (const job of this.executions(room.id)) {
    if (job.status === "running") this.#end(job, "unknown", "outcome-unknown");
    else if (job.status === "queued" && job.kind === "plan-step") this.#end(job, "unknown", "outcome-unknown");
    else if (job.status === "queued") this.#end(job, "cancelled");
  } } }); }
  media(roomId: string, mediaId: string): { actorId: string; attachment: NetworkAttachment; complete: boolean; offset: number } {
    const value = this.#get<{ actorId: string; attachment: NetworkAttachment; complete: boolean; offset: number }>(roomId, `media:${networkIdentity(mediaId)}`);
    if (!value) throw new PartnerNetworkStoreError("not_found"); return clone(value);
  }
  saveMedia(roomId: string, input: ReturnType<PartnerNetworkStore["media"]>): void { this.#put(roomId, `media:${input.attachment.id}`, input); }
}
