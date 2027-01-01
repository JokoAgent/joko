import { randomBytes } from "node:crypto";
import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { NETWORK_ASSISTANT_ID, PartnerNetworkStore, PartnerNetworkStoreError, networkNextMessageAt, networkReplyThread, publicGroupLinkIdentity, networkHash, networkHumanId, networkIdentity, networkText, partnerNetworkCanRequestReply,
  partnerNetworkIdleGuestRepliesPaused, partnerNetworkCanRenameTopic, partnerNetworkCanDelete, partnerNetworkCanEdit, partnerNetworkEditWork,
  type NetworkRoom, type NetworkActor, type NetworkMessage, type NetworkExecution, type NetworkLink, type NetworkAttachment, type NetworkTaskCard, type NetworkPlan } from "@joko/store";
import type { ArtifactStore } from "./artifact-store.js";
import { networkFailureReadKey, pendingNetworkFailures, readCurrentPartnerNetworkFailures } from "./partner-network-failure-reader.js";
import { preparePartnerGroupAvatar } from "./partner-group-avatar.js";
import { partnerNetworkHistory } from "./partner-network-history.js";

export interface PartnerNetworkAuthority { readonly signal: AbortSignal; readonly deviceId: string; assertCurrent(): void; }
export const networkInteger = (value: bigint): number => { const result = Number(value); if (!Number.isSafeInteger(result) || result < 0) throw new PartnerNetworkStoreError("invalid"); return result; };
export const networkDigest = (secret: string): string => networkHash(secret);

function networkApplication(row: ReturnType<PartnerNetworkStore["reviewJoin"]>["application"]) {
  return create(contract.PartnerNetworkJoinApplicationSchema, { id: row.id, roomId: row.roomId,
    displayName: row.displayName, note: row.note, state: row.state, createdAtMs: BigInt(row.createdAt),
    expiresAtMs: BigInt(row.expiresAt), inviterName: row.inviterName, publicAddress: row.publicAddress ?? "" });
}
export function networkRoom(room: NetworkRoom, selfId: string, joinId = ""): contract.PartnerNetworkRoom {
  const self = room.members.find(member => member.id === selfId);
  return create(contract.PartnerNetworkRoomSchema, { id: room.id, name: room.name, hostServerId: room.hostServerId, hostOrigin: room.hostOrigin,
    ...(self?.state === "joined" && { topic: room.topic, description: room.description }),
    revision: BigInt(room.revision), state: room.state,
    members: room.members.map(actor => networkActor(actor, room, self?.state === "joined" ? selfId : undefined)), latestSequence: BigInt(room.latestSequence),
    readSequence: BigInt(self?.readSequence ?? 0), readerRevision: BigInt(self?.readerRevision ?? 0),
    selfId, joinId, replyMode: room.replyMode, speakingMode: room.speakingMode,
    removedFromList: self?.removedFromList ?? false, availability: self?.state === "joined" ? "available" : "denied", updatedAtMs: BigInt(room.updatedAt), unread: self !== undefined && self.unreadSequence > self.readSequence,
    organizerId: room.organizerId ?? "", singleSpeaker: room.singleSpeaker === true, supportsMentionAudiences: true,
    allowMemberMentionAll: room.allowMemberMentionAll === true,
    allowMentionAllPartners: room.allowMentionAllPartners === true, supportsGuestRequests: true, supportsGuestMemory: true, supportsIdleGuestReplyLimit: true,
    ...(self?.state === "joined" && room.state === "active" ? { publicAddress: room.publicAddress ?? "" } : {}),
    ...(self?.state === "joined" && room.state === "active"
      ? { assistantId: room.assistantEnabled ? NETWORK_ASSISTANT_ID : "", assistantRevision: room.assistantRevision ?? 1,
          replyInThread: room.replyInThread === true, supportsTopicReplyRules: true, chatMode: room.chatMode ?? "standard", topicPostPermission: room.topicPostPermission ?? "all",
          topicPostSlowmodeSeconds: room.topicPostSlowmodeSeconds ?? 0, nextTopicAtMs: BigInt(networkNextMessageAt(room, self, true)),
          slowmodeSeconds: room.slowmodeSeconds ?? 0, nextMessageAtMs: BigInt(networkNextMessageAt(room, self)) } : {}),
    joinVerification: room.joinVerification ?? "open", allowMemberInvites: room.allowMemberInvites === true, allowMemberPartners: room.allowMemberPartners !== false,
    supportsOccupiedExecutionClaims: true, supportsAutoGuestAccess: true, supportsGroupAvatar: true, supportsMemberAvatar: true,
    ...(self?.state === "joined" && room.state !== "dissolved" && room.avatarSha256 ? { avatarSha256: room.avatarSha256 } : {}) });
}
function networkActor(actor: NetworkActor, room: NetworkRoom, requesterId?: string): contract.PartnerNetworkActor {
  return create(contract.PartnerNetworkActorSchema, { id: actor.id, kind: actor.kind, name: actor.name, ownerId: actor.ownerId,
    homeServerId: actor.homeServerId, partnerId: actor.partnerId, role: actor.role, state: actor.state, guestAccess: actor.guestAccess,
    accessRevision: BigInt(actor.accessRevision), description: actor.description, nickname: actor.nickname,
    ...(requesterId && room.state !== "dissolved" && actor.state === "joined" && actor.avatarSha256
      ? { avatarSha256: actor.avatarSha256 } : {}),
    ...(actor.kind === "partner" && requesterId ? { canRequestReply: partnerNetworkCanRequestReply(room, actor, requesterId) } : {}),
    ...(actor.kind === "partner" && actor.ownerId === requesterId && actor.guestRequests
      ? { guestRequests: { ...actor.guestRequests, trustedMemberIds: [...actor.guestRequests.trustedMemberIds] },
        idleGuestRepliesPaused: partnerNetworkIdleGuestRepliesPaused(actor) } : {}) });
}
function mentionPage(messages: readonly NetworkMessage[], personal: ReadonlyMap<string, boolean>, query?: contract.PartnerNetworkMentionQuery) {
  const before = query?.beforeSequence;
  if (before !== undefined && networkInteger(before) <= 0) throw new PartnerNetworkStoreError("invalid");
  const targets = messages.filter(message => !message.deleted && personal.has(message.id));
  const unread = targets.filter(message => personal.get(message.id));
  const page = (query?.history ? targets : unread).filter(message => before === undefined || message.sequence < before).reverse();
  const items = page.slice(0, 100).map(message => ({
    messageId: message.id, sequence: BigInt(message.sequence), threadRootId: message.threadRootId,
    revision: message.revision, authorName: message.authorName, unread: personal.get(message.id) === true,
    text: contract.partnerNetworkMentionPreview(contract.groupOwnWords(message.text) || message.attachments.map(item => item.name).join(", "))
  }));
  return create(contract.PartnerNetworkMentionPageSchema, { items, unreadCount: unread.length,
    ...(page.length > items.length && { nextBeforeSequence: items.at(-1)!.sequence }) });
}

export function networkMessage(message: NetworkMessage, readerId?: string): contract.PartnerNetworkMessage {
  // Older rows stored a preview. The current authorized source is the only share body.
  return create(contract.PartnerNetworkMessageSchema, { ...message, text: message.kind === "thread-share" ? "" : message.text, sequence: BigInt(message.sequence), createdAtMs: BigInt(message.createdAt),
    attachments: message.attachments.map(networkAttachment), ...(message.task ? { task: networkTaskCard({ ...message.task, sessionId: message.task.ownerId === readerId ? message.task.sessionId : "" }) } : { task: undefined }) });
}
function networkTaskCard(card: NetworkTaskCard): contract.PartnerNetworkTaskCard { return create(contract.PartnerNetworkTaskCardSchema, { ...card, revision: BigInt(card.revision), execution: BigInt(card.execution) }); }
export function networkAttachment(attachment: NetworkAttachment): contract.PartnerNetworkAttachment { return create(contract.PartnerNetworkAttachmentSchema, { ...attachment, sizeBytes: BigInt(attachment.sizeBytes) }); }
export function networkExecution(job: NetworkExecution): contract.PartnerNetworkExecution { return create(contract.PartnerNetworkExecutionSchema, { ...job,
  accessRevision: BigInt(job.accessRevision), lease: BigInt(job.lease), leaseExpiresAtMs: BigInt(job.leaseExpiresAt) }); }
export function networkPlan(plan: NetworkPlan): contract.PartnerNetworkPlan { return create(contract.PartnerNetworkPlanSchema, { ...plan,
  revision: BigInt(plan.revision), createdAtMs: BigInt(plan.createdAt), updatedAtMs: BigInt(plan.updatedAt),
  steps: plan.steps.map(step => ({ ...step, startedAtMs: BigInt(step.startedAt), finishedAtMs: BigInt(step.finishedAt) })) }); }
function networkLink(link: NetworkLink): contract.PartnerNetworkLink { return create(contract.PartnerNetworkLinkSchema, { ...link, expiresAtMs: BigInt(link.expiresAt ?? 0) }); }

export function buildPartnerNetworkInvitation(input: { origin: string; serverId: string; secret: string; endpointPublicKey: string }): string {
  const origin = contract.taskShareOrigin(input.origin); networkIdentity(input.serverId);
  if (!/^[A-Za-z0-9_-]{43}$/u.test(input.secret)) throw new PartnerNetworkStoreError("invalid");
  return `joko://conversation/join#${Buffer.from(JSON.stringify([origin, input.serverId, input.secret, contract.taskShareEndpointPublicKey(input.endpointPublicKey)])).toString("base64url")}`;
}
export function parsePartnerNetworkInvitation(input: string): { origin: string; serverId: string; secret: string; endpointPublicKey: string; publicAddress?: string } {
  try {
    if (input.length > 2048) throw new Error();
    const match = /^joko:\/\/conversation\/(?:join|g\/([a-z0-9-]{3,24}))#[A-Za-z0-9_-]+$/u.exec(input);
    if (!match) throw new Error();
    const publicAddress = match[1];
    const parsed = JSON.parse(Buffer.from(input.slice(input.indexOf("#") + 1), "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 4 || !parsed.every(value => typeof value === "string") || !publicAddress && !/^[A-Za-z0-9_-]{43}$/u.test(parsed[2]!)) throw new Error();
    const secret = publicAddress ? publicGroupLinkIdentity(publicAddress, parsed[2]!) : parsed[2]!;
    return { origin: contract.taskShareOrigin(parsed[0]!), serverId: networkIdentity(parsed[1]!), secret, ...(publicAddress ? { publicAddress } : {}), endpointPublicKey: contract.taskShareEndpointPublicKey(parsed[3]!) };
  } catch { throw new ConnectError("The invitation is incomplete or invalid.", Code.InvalidArgument); }
}

/** Every foreign call is scoped to one current room membership, never a Connection. */
export class PartnerNetworkHost {
  readonly #invites = new Map<string, { fingerprint: string; digest: string; invitation: string }>();
  readonly #mediaFlights = new Map<string, Promise<unknown>>();
  constructor(readonly options: { storage: PartnerNetworkStore; serverId: string; origin: string | (() => string); endpointPublicKey: string; mediaDirectory: string;
    partner: (id: string) => { id: string; name: string; description: string }; artifacts?: ArtifactStore }) {}
  #origin(): string { return contract.taskShareOrigin(typeof this.options.origin === "string" ? this.options.origin : this.options.origin()); }
  #room(room: NetworkRoom, selfId: string, joinId = ""): contract.PartnerNetworkRoom {
    const result = networkRoom({ ...room, hostOrigin: this.#origin() }, selfId, joinId);
    const viewer = room.members.find(actor => actor.id === selfId && actor.state === "joined" && actor.kind === "human");
    if (viewer) {
      const { unread, mentioned, alerts } = this.storage.unreadState(room.id, selfId);
      result.unread = unread;
      if (room.state !== "dissolved") result.notifications = create(contract.PartnerNetworkNotificationsSchema, {
        mode: viewer.notifications?.mode ?? "all", inherited: !viewer.notifications, revision: BigInt(viewer.notifications?.revision ?? 0), mentioned,
        alerts: alerts.map(alert => ({ ...alert, sequence: BigInt(alert.sequence) }))
      });
      if (room.state === "active") result.pendingFailures = pendingNetworkFailures(this.storage, room.id, selfId);
      if (result.pendingFailures.length) result.unread = true;
    }
    return result;
  }
  get storage(): PartnerNetworkStore { return this.options.storage; }
  get selfId(): string { return networkHumanId(this.options.serverId); }
  #credential(authorization?: string): string {
    if (!authorization) throw new ConnectError("A conversation membership is required.", Code.Unauthenticated);
    const match = /^Bearer joko-conversation-([A-Za-z0-9_-]{43})$/u.exec(authorization);
    if (!match) throw new ConnectError("A conversation membership is required.", Code.Unauthenticated);
    return networkDigest(match[1]!);
  }
  actor(roomId: string, authorization?: string): string {
    return this.storage.authenticate(roomId, this.#credential(authorization)).id;
  }
  reviewJoin(request: contract.ReviewPartnerNetworkJoinRequest, authorization?: string) {
    const credentialDigest = this.#credential(authorization);
    const parsed = request.action === "submit" ? parsePartnerNetworkInvitation(request.invitation) : undefined;
    if (parsed && (parsed.serverId !== this.options.serverId || parsed.endpointPublicKey !== this.options.endpointPublicKey)) throw new PartnerNetworkStoreError("denied");
    const { room, application } = this.storage.reviewJoin({ action: request.action, roomId: request.roomId, id: request.applicationId,
      homeServerId: request.homeServerId, credentialDigest, displayName: request.displayName, note: request.note,
      ...(parsed ? { linkDigest: networkDigest(parsed.secret) } : {}) });
    return create(contract.ReviewPartnerNetworkJoinResponseSchema, { application: networkApplication(application),
      ...(application.state === "approved" ? { room: this.#room(room, networkHumanId(application.homeServerId)) } : {}) });
  }
  assertActor(roomId: string, actorId: string): void { this.storage.assertJoined(roomId, actorId); }
  list(): contract.PartnerNetworkRoom[] {
    return this.storage.list().map(room => contract.partnerNetworkDirectoryRoom(this.#room(room, this.selfId)));
  }
  create(request: contract.CreatePartnerNetworkRequest): contract.PartnerNetworkRoom {
    if (request.partnerIds.length > 6 || new Set(request.partnerIds).size !== request.partnerIds.length) throw new PartnerNetworkStoreError("invalid");
    return this.#room(this.storage.create({ operationId: request.operationId, name: request.name, displayName: request.displayName,
      ...(request.enableAssistant !== undefined ? { enableAssistant: request.enableAssistant } : {}),
      serverId: this.options.serverId, origin: this.#origin(), partners: request.partnerIds.map(id => this.options.partner(id)) }), this.selfId);
  }
  invite(request: contract.InvitePartnerNetworkRequest, actorId: string): contract.InvitePartnerNetworkResponse {
    if (request.publicAddress) {
      if (!request.reusable || request.lifetimeMs) throw new PartnerNetworkStoreError("invalid");
      const link = this.storage.publicLink(request.roomId, actorId, networkInteger(request.expectedRevision), request.publicAddress);
      const target = [this.#origin(), this.options.serverId, link.id, this.options.endpointPublicKey];
      const invitation = "joko://conversation/g/" + request.publicAddress + "#" + Buffer.from(JSON.stringify(target)).toString("base64url");
      return create(contract.InvitePartnerNetworkResponseSchema, { link: networkLink(link), invitation });
    }
    this.storage.assertCanInvite(request.roomId, actorId);
    const key = networkHash([request.roomId, actorId, request.operationId]), fingerprint = networkHash([request.roomId, actorId, request.expectedRevision.toString(), request.reusable, request.lifetimeMs.toString()]);
    const old = this.#invites.get(key);
    if (old) {
      if (old.fingerprint !== fingerprint) throw new PartnerNetworkStoreError("changed");
      // Keep the original secret and entrance, but only the store knows if the link is still usable.
      return create(contract.InvitePartnerNetworkResponseSchema, { link: networkLink(this.storage.link(old.digest)), invitation: old.invitation });
    }
    const secret = randomBytes(32).toString("base64url"), link = this.storage.invite({ operationId: request.operationId, roomId: request.roomId, actorId,
      expectedRevision: networkInteger(request.expectedRevision), digest: networkDigest(secret), reusable: request.reusable, lifetimeMs: networkInteger(request.lifetimeMs) || (request.reusable ? 0 : 86400_000) });
    if (link.digest !== networkDigest(secret)) throw new ConnectError("The original invitation reply is no longer available. Create a new invitation explicitly.", Code.FailedPrecondition);
    const value = create(contract.InvitePartnerNetworkResponseSchema, { link: networkLink(link), invitation: buildPartnerNetworkInvitation({ origin: this.#origin(), serverId: this.options.serverId, secret, endpointPublicKey: this.options.endpointPublicKey }) });
    this.#invites.set(key, { fingerprint, digest: link.digest, invitation: value.invitation });
    setTimeout(() => this.#invites.delete(key), 60_000).unref();
    return value;
  }
  inspect(invitation: string): contract.PreviewPartnerNetworkResponse {
    const parsed = parsePartnerNetworkInvitation(invitation);
    if (parsed.serverId !== this.options.serverId || parsed.endpointPublicKey !== this.options.endpointPublicKey) throw new PartnerNetworkStoreError("denied");
    const link = this.storage.link(networkDigest(parsed.secret)), room = this.storage.get(link.roomId);
    // Preview reveals the group name and inviter only; no history or other members.
    const preview = this.#room({ ...room, members: link.publicAddress ? [] : room.members.filter(member => member.kind === "human" && (link.issuerId ? member.id === link.issuerId : member.role === "owner")) }, "");
    return create(contract.PreviewPartnerNetworkResponseSchema, { room: preview, link: networkLink(link) });
  }
  accept(request: contract.AcceptPartnerNetworkRequest): contract.AcceptPartnerNetworkResponse {
    const parsed = parsePartnerNetworkInvitation(request.invitation);
    if (parsed.serverId !== this.options.serverId || parsed.endpointPublicKey !== this.options.endpointPublicKey) throw new PartnerNetworkStoreError("denied");
    const result = this.storage.accept({ operationId: request.operationId, linkDigest: networkDigest(parsed.secret), homeServerId: request.homeServerId,
      displayName: request.displayName, credentialDigest: request.credentialSha256 });
    return create(contract.AcceptPartnerNetworkResponseSchema, { room: this.#room(result.room, result.memberId), memberId: result.memberId });
  }
  snapshot(request: contract.GetPartnerNetworkRequest, actorId: string): contract.PartnerNetworkSnapshot {
    const { room, actor } = this.storage.assertJoined(request.roomId, actorId), before = networkInteger(request.beforeSequence);
    if (request.readersMessageId) {
      if (before || request.afterSequence !== undefined || request.fromUnread || request.threadRootId || request.history || request.mentionQuery) {
        throw new PartnerNetworkStoreError("invalid");
      }
      const messageReaders = this.storage.messageReaders(room.id, actor.id, request.readersMessageId);
      return create(contract.PartnerNetworkSnapshotSchema, { room: this.#room(room, actorId), messageReaders });
    }
    if (request.mentionQuery) {
      if (before || request.afterSequence !== undefined || request.fromUnread || request.threadRootId || request.history) {
        throw new PartnerNetworkStoreError("invalid");
      }
      const personal = this.storage.personalMentions(room.id, actor.id);
      return create(contract.PartnerNetworkSnapshotSchema, { room: this.#room(room, actorId),
        personalMentions: mentionPage(this.storage.messages(room.id), personal, request.mentionQuery) });
    }
    if (request.history) {
      if (before || request.afterSequence !== undefined || request.fromUnread || request.threadRootId) {
        throw new PartnerNetworkStoreError("invalid");
      }
      if (room.state === "dissolved") throw new PartnerNetworkStoreError("denied");
      const available = this.storage.messages(room.id);
      const history = partnerNetworkHistory(request.history, available, this.#messageProjector(room, available, actor));
      return create(contract.PartnerNetworkSnapshotSchema, { room: this.#room(room, actorId), history });
    }
    const available = this.storage.messages(room.id);
    const personal = room.state !== "dissolved" && actor.kind === "human" ? this.storage.personalMentions(room.id, actor.id) : undefined;
    let messages = available.filter(message => !before || message.sequence < before);
    if (request.threadRootId) {
      const root = this.storage.message(room.id, request.threadRootId); if (root.threadRootId) throw new PartnerNetworkStoreError("not_found");
      if (request.fromUnread || (request.afterSequence !== undefined && networkInteger(request.afterSequence) < root.sequence))
        throw new PartnerNetworkStoreError("invalid");
      messages = messages.filter(message => message.id === root.id || message.threadRootId === root.id);
    } else messages = messages.filter(message => !message.threadRootId);
    const applications = request.threadRootId
      ? [] : this.storage.pendingApplications(room, actorId);
    const reader = this.storage.reader(room.id, actorId, request.threadRootId);
    if ((request.afterSequence !== undefined || request.fromUnread) && before
      || request.fromUnread && request.afterSequence !== undefined) throw new PartnerNetworkStoreError("invalid");
    const resume = request.fromUnread && messages.slice(0, -100).some(message =>
      message.sequence > reader.readSequence && !message.deleted && message.authorId !== actorId && message.kind !== "member-joined");
    const after = request.afterSequence !== undefined ? networkInteger(request.afterSequence) : resume ? reader.readSequence : undefined;
    if (after !== undefined && after > room.latestSequence) throw new PartnerNetworkStoreError("invalid");
    const forward = after === undefined ? undefined : messages.filter(message => message.sequence > after);
    const page = forward ? forward.slice(0, 50) : messages.slice(-100);
    const hasMore = forward ? messages.some(message => message.id !== request.threadRootId && message.sequence <= after!)
      : messages.filter(message => !request.threadRootId || message.id !== request.threadRootId).length > 100;
    const nextAfterSequence = forward && forward.length > page.length ? BigInt(page.at(-1)!.sequence) : undefined;
    if (request.threadRootId && !page.some(message => message.id === request.threadRootId)) page.unshift(this.storage.message(room.id, request.threadRootId));
    return create(contract.PartnerNetworkSnapshotSchema, { room: this.#room(room, actorId), messages: page.map(this.#messageProjector(room, available, actor, personal)),
      personalMentions: personal && mentionPage(available, personal), hasMore,
      pendingApplicationCount: applications.length, pendingApplications: applications.slice(0, 50).map(networkApplication),
      readingAfterSequence: after === undefined ? undefined : BigInt(after),
      nextAfterSequence,
      canContinue: this.storage.canContinue(room.id, request.threadRootId),
      readerStateSupported: true, threadReadSequence: BigInt(reader.readSequence), threadFollowing: reader.following, threads: this.#threads(room.id, actorId, available, personal),
      executions: this.storage.executions(room.id).filter(job => ["queued", "running", "failed", "unknown"].includes(job.status) && networkReplyThread(this.storage.message(room.id, job.sourceMessageId)) === request.threadRootId).slice(-100).map(networkExecution),
      plans: request.threadRootId ? [] : this.storage.plans.list(room.id).filter(plan => page.some(message => message.planId === plan.id) || ["proposed", "running", "waiting"].includes(plan.status)).map(networkPlan) });
  }
  #threads(roomId: string, actorId: string, messages: readonly NetworkMessage[], personal?: ReadonlyMap<string, boolean>): contract.PartnerNetworkThread[] {
    const newest = messages.slice(-100);
    return messages.filter(root => !root.threadRootId).flatMap(root => {
      const replies = messages.filter(message => message.threadRootId === root.id && !message.deleted && message.kind !== "member-joined"), last = replies.at(-1);
      if (!last) return [];
      const reader = this.storage.reader(roomId, actorId, root.id), unread = newest.filter(message => message.threadRootId === root.id && !message.deleted && message.kind !== "member-joined" && message.authorId !== actorId && message.sequence > reader.readSequence);
      return [create(contract.PartnerNetworkThreadSchema, { rootId: root.id, rootText: root.deleted ? "" : root.topicTitle || contract.groupOwnWords(root.text).slice(0, 160) || root.attachments.map(file => file.name).join(", ").slice(0, 160),
        replyCount: BigInt(replies.length), readSequence: BigInt(reader.readSequence), unreadCount: BigInt(unread.length), latestUnreadSequence: BigInt(unread.at(-1)?.sequence ?? 0),
        mentioned: unread.some(message => message.mentions.includes(actorId) && personal?.get(message.id) !== false),
        following: reader.following, authorName: last.authorName,
        text: contract.groupOwnWords(last.text).slice(0, 160) || last.attachments.map(file => file.name).join(", ").slice(0, 160), updatedAtMs: BigInt(last.createdAt) })];
    }).sort((a, b) => Number(b.unreadCount > 0n) - Number(a.unreadCount > 0n) || Number(b.updatedAtMs - a.updatedAtMs)).slice(0, 50);
  }
  failures(request: contract.ReadPartnerNetworkFailuresRequest, actorId: string): contract.ReadPartnerNetworkFailuresResponse {
    return create(contract.ReadPartnerNetworkFailuresResponseSchema, { executions: readCurrentPartnerNetworkFailures(this.storage, request.roomId, actorId, request.sourceMessageIds).map(networkExecution) });
  }
  #messageProjector(room: NetworkRoom, available: readonly NetworkMessage[], reader: NetworkActor, personal?: ReadonlyMap<string, boolean>) {
    const readerId = reader.id, byId = new Map(available.map(message => [message.id, message]));
    const active = this.storage.executions(room.id).filter(job => job.status === "queued" || job.status === "running");
    const hasPlan = !!this.storage.plans.current(room.id);
    const threads = new Map<string, { count: number; latest: NetworkMessage }>();
    for (const reply of available) {
      if (!reply.threadRootId || reply.deleted) continue;
      const previous = threads.get(reply.threadRootId);
      threads.set(reply.threadRootId, { count: (previous?.count ?? 0) + 1, latest: reply });
    }
    return (message: NetworkMessage) => {
      const value = networkMessage(message, readerId), thread = threads.get(message.id);
      if (personal) value.readByOthers = this.storage.readByOthers(room, reader, message);
      value.unreadMention = !message.deleted && personal?.get(message.id) === true;
      value.canRenameTopic = partnerNetworkCanRenameTopic(room, reader, message);
      const root = byId.get(message.threadRootId);
      value.canDelete = partnerNetworkCanDelete(room, reader, message, root);
      value.canEdit = partnerNetworkCanEdit(room, reader, message, root);
      if (value.canEdit) value.editWork = partnerNetworkEditWork(message, active, hasPlan);
      if (!message.threadRootId && thread) {
        const { latest, count } = thread;
        value.threadPreview = create(contract.PartnerNetworkThreadPreviewSchema, {
          rootId: message.id, replyCount: BigInt(count), latestReplyId: latest.id, authorId: latest.authorId,
          authorName: latest.authorName, text: contract.groupOwnWords(latest.text).slice(0, 160) || latest.task?.title || ""
        });
      }
      if (message.kind === "thread-share" && message.threadShareId) {
        const source = byId.get(message.threadShareId), root = source?.threadRootId ? byId.get(source.threadRootId) : undefined;
        if (source && !source.deleted && root && !root.deleted) value.sharedReply = networkMessage(source, readerId);
      }
      if (message.deleted) { value.text = ""; value.topicTitle = ""; value.attachments = []; value.sharedReply = undefined; value.task = undefined; }
      return value;
    };
  }
  send(request: contract.SendPartnerNetworkRequest, actorId: string): contract.PartnerNetworkMessage {
    return networkMessage(this.storage.send({ operationId: request.operationId, roomId: request.roomId, actorId, text: request.text,
      mentions: request.mentions, mentionAll: request.mentionAll, threadRootId: request.threadRootId, quoteId: request.quoteId, forcePlan: request.forcePlan,
      ...(request.replyTargetId ? { replyTargetId: request.replyTargetId } : {}),
      ...(request.shareToMain ? { shareToMain: true } : {}),
      ...(request.mentionAllPartners ? { mentionAllPartners: true } : {}),
      ...(request.assistantRevision !== undefined ? { assistantRevision: request.assistantRevision, ...(request.assistantReplyInThread !== undefined ? { assistantReplyInThread: request.assistantReplyInThread } : {}) } : {}),
      ...(request.topicPost !== undefined ? { topicPost: request.topicPost } : {}),
      ...(request.topicTitle ? { topicTitle: request.topicTitle } : {}),
      attachments: request.attachments.map(attachment => ({ id: attachment.id, name: attachment.name, mediaType: attachment.mediaType, sizeBytes: networkInteger(attachment.sizeBytes) })) }));
  }
  readAvatar(request: { readonly roomId: string; readonly sha256: string; readonly actorId?: string }, actorId: string): Uint8Array {
    return this.storage.readAvatar(request.roomId, actorId, request.sha256, request.actorId);
  }
  async manage(request: contract.ManagePartnerNetworkRequest, actorId: string, local: boolean, assertCurrent = () => {}): Promise<contract.PartnerNetworkRoom> {
    const target = request.messageTarget;
    if (["delete-message", "edit-message"].includes(request.action) !== !!target || !!target?.edit !== (request.action === "edit-message")
      || target && (request.partner || !target.messageId || !target.expectedRevision)) throw new PartnerNetworkStoreError("invalid");
    let edit;
    if (target?.edit) {
      const { room, actor } = this.storage.assertJoined(request.roomId, actorId);
      const message = this.storage.message(room.id, target.messageId);
      if (!partnerNetworkCanEdit(room, actor, message, message.threadRootId ? this.storage.message(room.id, message.threadRootId) : undefined)) {
        throw new PartnerNetworkStoreError("denied");
      }
      const text = contract.partnerNetworkEditedText(message, target.edit.text);
      if (text === undefined) throw new PartnerNetworkStoreError("invalid");
      edit = { text, rerunIfActive: target.edit.rerunIfActive };
    }
    if ((request.action === "update-profile") !== !!request.profile || request.profile && request.partner) throw new PartnerNetworkStoreError("invalid");
    if (request.action === "rename-topic" && request.partner) throw new PartnerNetworkStoreError("invalid");
    if (request.guestRequests !== undefined && request.action !== "set-guest-requests") throw new PartnerNetworkStoreError("invalid");
    if ((request.avatarSelection !== undefined) !== (request.action === "group-avatar" || request.action === "member-avatar")) throw new PartnerNetworkStoreError("invalid");
    if ((request.action === "notifications") !== !!request.notificationPreference) throw new PartnerNetworkStoreError("invalid");
    if (request.notificationPreference) {
      if (request.actorId || request.throughSequence || request.value || request.following !== undefined || request.seenFailures.length
        || request.seenMentions.length || request.threadRootId || request.partner || request.expectedRevision) throw new PartnerNetworkStoreError("invalid");
      const { mode, expectedRevision } = request.notificationPreference;
      return this.#room(this.storage.setNotifications(request.roomId, actorId, request.operationId, mode, networkInteger(expectedRevision)), actorId);
    }
    if (request.action === "mark-mentions-read") {
      if (request.actorId || request.throughSequence || request.value || request.following !== undefined || request.seenFailures.length
        || request.threadRootId || request.partner || request.expectedRevision) throw new PartnerNetworkStoreError("invalid");
      return this.#room(this.storage.markMentionsRead(request.roomId, actorId, request.operationId,
        request.seenMentions.map(({ messageId, revision }) => ({ messageId, revision }))), actorId);
    }
    if (request.seenMentions.length) throw new PartnerNetworkStoreError("invalid");
    if (request.action === "mark-failures-read") {
      if (request.actorId || request.throughSequence || request.value || request.following !== undefined
        || request.threadRootId || request.partner) throw new PartnerNetworkStoreError("invalid");
      const room = this.storage.markFailuresRead(request.roomId, actorId, request.operationId,
        request.seenFailures.map(networkFailureReadKey), () => pendingNetworkFailures(this.storage, request.roomId, actorId).map(networkFailureReadKey));
      return this.#room(room, actorId);
    }
    if (request.seenFailures.length) throw new PartnerNetworkStoreError("invalid");
    if (request.action === "share-thread") return this.#room(this.storage.shareThread({ roomId: request.roomId, ownerId: actorId, operationId: request.operationId, sourceId: request.value }), actorId);
    let partner: { id: string; name: string; description: string } | undefined;
    if (request.action === "add-partner") {
      if (local) partner = this.options.partner(request.actorId);
      else { if (!request.partner) throw new PartnerNetworkStoreError("invalid"); partner = { id: request.partner.partnerId, name: request.partner.name, description: request.partner.description }; }
    }
    let avatar;
    if (request.avatarSelection) {
      if (request.partner) throw new PartnerNetworkStoreError("invalid");
      if (request.action === "member-avatar") this.storage.assertMemberAvatarOwner(request.roomId, actorId, request.actorId);
      else this.storage.assertAvatarManager(request.roomId, actorId);
      avatar = await preparePartnerGroupAvatar(request.avatarSelection);
      assertCurrent();
    }
    return this.#room(this.storage.manage({ operationId: request.operationId, roomId: request.roomId, actorId, expectedRevision: networkInteger(request.expectedRevision),
      action: request.action, targetId: request.actorId, value: request.value, throughSequence: networkInteger(request.throughSequence), threadRootId: request.threadRootId,
      ...(request.profile && { profile: { name: request.profile.name, topic: request.profile.topic, description: request.profile.description } }),
      ...(target && { messageTarget: { messageId: target.messageId, expectedRevision: target.expectedRevision, edit } }),
      ...(request.following !== undefined ? { following: request.following } : {}), ...(partner ? { partner } : {}), ...(avatar !== undefined ? { avatar } : {}),
      ...(request.guestRequests === undefined ? {} : { guestRequests: { trustedOnly: request.guestRequests.trustedOnly,
        trustedMemberIds: request.guestRequests.trustedMemberIds, allowGuestMemory: request.guestRequests.allowGuestMemory,
        ...(request.guestRequests.idleReplyLimit === undefined ? {} : { idleReplyLimit: request.guestRequests.idleReplyLimit }),
        ...(request.guestRequests.idleReplyLimitEnabled === undefined ? {} : { idleReplyLimitEnabled: request.guestRequests.idleReplyLimitEnabled }) } }) }), actorId);
  }
  react(request: contract.ReactPartnerNetworkRequest, actorId: string): contract.PartnerNetworkMessage {
    return networkMessage(this.storage.react({ operationId: request.operationId, roomId: request.roomId, actorId, messageId: request.messageId, emoji: request.emoji, add: request.add }));
  }
  claim(request: contract.ClaimPartnerNetworkRequest, actorId: string): contract.ClaimPartnerNetworkResponse {
    const job = this.storage.claim(request.roomId, actorId, request.actorId, request.occupiedExecutionIds);
    if (!job) return create(contract.ClaimPartnerNetworkResponseSchema);
    const snapshot = this.executionSnapshot(request.roomId, job.id, job.lease, actorId);
    return create(contract.ClaimPartnerNetworkResponseSchema, { execution: snapshot.executions[0], snapshot });
  }
  executionSnapshot(roomId: string, executionId: string, lease: number, actorId: string): contract.PartnerNetworkSnapshot {
    const { room, job } = this.storage.validateExecution(roomId, executionId, lease, actorId), source = this.storage.message(roomId, job.sourceMessageId);
    const available = this.storage.messages(roomId).filter(message => message.sequence <= (job.contextThroughSequence ?? room.latestSequence));
    const plan = job.planId ? this.storage.plans.get(roomId, job.planId) : undefined;
    const topic = networkReplyThread(source);
    const messages: NetworkMessage[] = [];
    const assistantReplySources: Record<string, string> = {};
    if (job.actorId === NETWORK_ASSISTANT_ID) {
      // Freeze the page before the original request, even if the Home claims late.
      if (topic !== source.id) {
        if (topic) messages.push(this.storage.message(roomId, topic));
        messages.push(...available.filter(row => row.threadRootId === topic && row.sequence < source.sequence).slice(-50));
      }
      const byId = new Map(available.map(row => [row.id, row]));
      for (const row of messages) {
        const original = row.assistantReplyTo && byId.get(row.assistantReplyTo);
        if (!row.deleted && row.authorId === NETWORK_ASSISTANT_ID && original && !original.deleted
          && original.authorId === actorId && original.sequence < row.sequence && networkReplyThread(original) === topic) {
          assistantReplySources[row.id] = original.id;
        }
      }
    } else {
      const background = plan?.kind === "talk" ? [] : available.filter(message => !message.threadRootId).slice(room.singleSpeaker ? -12 : -30).map(message =>
        room.singleSpeaker && message.id !== source.id ? { ...message, text: message.text.slice(0, 600) } : message);
      messages.push(...background.filter(message => message.id !== topic));
      if (topic) messages.push(this.storage.message(roomId, topic), ...available.filter(message => message.threadRootId === topic).slice(-100));
    }
    if (!messages.some(message => message.id === source.id)) messages.push(source);
    if (source.quoteId && !messages.some(message => message.id === source.quoteId)) messages.push(this.storage.message(roomId, source.quoteId));
    if (plan) for (const id of [plan.sourceMessageId, ...plan.requestMessageIds, ...plan.noteMessageIds, ...plan.steps.filter(step => plan.kind !== "talk" || step.position < job.planPosition!).flatMap(step => step.resultMessageId ? [step.resultMessageId] : [])]) {
      if (!messages.some(message => message.id === id)) messages.push(this.storage.message(roomId, id));
    }
    const execution = networkExecution(job);
    if (job.accessMode === "owner" && job.requesterId === actorId) {
      execution.homeRequestReceipt = job.roundId.startsWith("continued:") ? job.roundId.slice("continued:".length) : source.requestReceipt;
    }
    return create(contract.PartnerNetworkSnapshotSchema, { room: this.#room(room, actorId), assistantReplySources, messages: [...new Map(messages.map(message => [message.id, message])).values()].map(message => networkMessage(message, actorId)),
      executions: [execution], plans: plan ? [networkPlan(plan)] : [],
      ...(job.kind === "plan-decision" ? { planCandidates: { actorIds: this.storage.plans.eligible(room, job.requesterId).map(actor => actor.id) } } : {}) });
  }
  readExecution(request: contract.GetPartnerNetworkExecutionRequest, actorId: string): contract.GetPartnerNetworkExecutionResponse {
    const snapshot = this.executionSnapshot(request.roomId, request.executionId, networkInteger(request.lease), actorId);
    return create(contract.GetPartnerNetworkExecutionResponseSchema, { snapshot, execution: snapshot.executions[0] });
  }
  plan(request: contract.PlanPartnerNetworkRequest, actorId: string): contract.PlanPartnerNetworkResponse {
    const plan = this.storage.plans.action({ operationId: request.operationId, roomId: request.roomId, actorId, planId: request.planId,
      expectedRevision: networkInteger(request.expectedRevision), action: request.action, position: request.position, targetId: request.actorId, sourceMessageId: request.sourceMessageId });
    return create(contract.PlanPartnerNetworkResponseSchema, { ...(plan ? { plan: networkPlan(plan) } : {}),
      snapshot: this.snapshot(create(contract.GetPartnerNetworkRequestSchema, { roomId: request.roomId }), actorId) });
  }
  settle(request: contract.SettlePartnerNetworkRequest, actorId: string): contract.PartnerNetworkExecution {
    return networkExecution(this.storage.settle({ roomId: request.roomId, ownerId: actorId, executionId: request.executionId, lease: networkInteger(request.lease), action: request.action,
      text: request.text, failureCode: request.failureCode, completionId: request.completionId, seenNoteIds: request.seenNoteIds,
      ...(request.capabilityNoticeCode ? { capabilityNoticeCode: request.capabilityNoticeCode } : {}),
      ...(request.attachmentLinks.length ? { attachmentLinks: request.attachmentLinks.map(({ attachmentId, start, end }) => ({ attachmentId, start, end })) } : {}),
      attachments: request.attachments.map(attachment => ({ id: attachment.id, name: attachment.name, mediaType: attachment.mediaType, sizeBytes: networkInteger(attachment.sizeBytes) })),
      ...(request.decision ? { decision: { needsPlan: request.decision.needsPlan, steps: request.decision.steps.map(step => ({ actorId: step.actorId, task: step.task })) } } : {}) }));
  }
  publish(request: contract.PublishPartnerNetworkActorRequest, ownerId: string): contract.PartnerNetworkMessage {
    const task = request.task, thread = request.threadReply;
    const action = request.interactive;
    if (action.case) {
      if (task || thread || request.attachments.length) throw new PartnerNetworkStoreError("invalid");
      const input = { roomId: request.roomId, actorId: ownerId, operationId: request.operationId,
        companion: { id: request.actorId, accessRevision: networkInteger(action.value.accessRevision) } };
      if (action.case === "reaction") {
        if (request.text) throw new PartnerNetworkStoreError("invalid");
        const { messageId, emoji, add } = action.value;
        return networkMessage(this.storage.react({ ...input, messageId, emoji, add }));
      }
      const { mentions, threadRootId, replyTargetId, quoteId, shareToMain } = action.value;
      return networkMessage(this.storage.send({ ...input, text: request.text, mentions, threadRootId, replyTargetId,
        quoteId, shareToMain, mentionAll: false, attachments: [] }));
    }
    return networkMessage(this.storage.appendActorMessage({ roomId: request.roomId, ownerId, actorId: request.actorId, operationId: request.operationId, text: request.text,
      ...(thread && { threadReply: { threadRootId: thread.threadRootId, mentionActorId: thread.mentionActorId,
        actorAccessRevision: networkInteger(thread.actorAccessRevision), executionId: thread.executionId, executionLease: networkInteger(thread.executionLease) } }),
      attachments: request.attachments.map(attachment => ({ id: attachment.id, name: attachment.name, mediaType: attachment.mediaType, sizeBytes: networkInteger(attachment.sizeBytes) })),
      ...(task ? { task: { taskId: task.taskId, homeServerId: task.homeServerId, ownerId: task.ownerId, actorId: task.actorId, title: task.title, status: task.status,
        revision: networkInteger(task.revision), sessionId: task.sessionId, execution: networkInteger(task.execution), interactionKind: task.interactionKind, question: task.question } } : {}) }));
  }
  media(request: contract.MediaPartnerNetworkRequest, actorId: string, authority: Pick<PartnerNetworkAuthority, "signal" | "assertCurrent">): Promise<contract.MediaPartnerNetworkResponse> {
    const id = request.action === "begin" ? `media:${networkHash([actorId, networkIdentity(request.operationId)])}` : request.mediaId;
    const key = `${request.roomId}:${id}`, previous = this.#mediaFlights.get(key) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.#media(request, actorId, authority)).finally(() => { if (this.#mediaFlights.get(key) === task) this.#mediaFlights.delete(key); });
    this.#mediaFlights.set(key, task); return task;
  }
  async #media(request: contract.MediaPartnerNetworkRequest, actorId: string, authority: Pick<PartnerNetworkAuthority, "signal" | "assertCurrent">): Promise<contract.MediaPartnerNetworkResponse> {
    const check = () => { authority.signal.throwIfAborted(); authority.assertCurrent(); this.assertActor(request.roomId, actorId); }; check();
    const directory = join(this.options.mediaDirectory, networkIdentity(request.roomId));
    if (request.action === "begin") {
      const { room } = this.storage.assertJoined(request.roomId, actorId); if (room.state !== "active") throw new PartnerNetworkStoreError("denied");
      const sizeBytes = networkInteger(request.sizeBytes), id = `media:${networkHash([actorId, networkIdentity(request.operationId)])}`;
      if (sizeBytes < 1 || sizeBytes > 100 * 1024 * 1024) throw new PartnerNetworkStoreError("invalid");
      const attachment = { id, name: networkText(request.name, 255), mediaType: networkText(request.mediaType, 200), sizeBytes };
      let saved: ReturnType<PartnerNetworkStore["media"]>;
      try {
        saved = this.storage.media(request.roomId, id);
        if (networkHash(saved.attachment) !== networkHash(attachment) || saved.actorId !== actorId) throw new PartnerNetworkStoreError("changed");
      } catch (error) {
        if (!(error instanceof PartnerNetworkStoreError) || error.code !== "not_found") throw error;
        // The exact upload intent is durable before creating its file. Offset
        // zero can resume either side of an interrupted file creation.
        saved = { actorId, attachment, complete: false, offset: 0 };
        this.storage.saveMedia(request.roomId, saved);
      }
      try { await this.#prepareMediaFile(directory, saved, check); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new PartnerNetworkStoreError("not_found");
        throw error;
      }
      return create(contract.MediaPartnerNetworkResponseSchema, { attachment: networkAttachment(saved.attachment), offset: BigInt(saved.offset), complete: saved.complete });
    }
    const saved = this.storage.media(request.roomId, request.mediaId), path = join(directory, saved.attachment.id.replace(":", "-")), offset = networkInteger(request.offset);
    if (request.action === "authorize") {
      if (!this.options.artifacts || !saved.complete || !this.storage.messages(request.roomId).some(message => !message.deleted && message.attachments.some(attachment => attachment.id === saved.attachment.id))) throw new PartnerNetworkStoreError("denied");
      const handle = await open(path, "r");
      try {
        const artifact = await this.options.artifacts.ingestFileHandle(handle, { expectedSize: saved.attachment.sizeBytes, fileName: saved.attachment.name,
          mimeType: saved.attachment.mediaType, signal: authority.signal, beforeFinalize: async () => check() }); check();
        const ticket = await this.options.artifacts.createDownloadTicket(artifact.id); check();
        return create(contract.MediaPartnerNetworkResponseSchema, { attachment: networkAttachment(saved.attachment), complete: true,
          downloadUrl: `${this.#origin()}/v1/blobs/download/${encodeURIComponent(ticket.ticketId)}/${encodeURIComponent(ticket.secret)}` });
      } finally { await handle.close(); }
    }
    if (request.action === "read") {
      if (!saved.complete || !this.storage.messages(request.roomId).some(message => !message.deleted && message.attachments.some(attachment => attachment.id === saved.attachment.id))) throw new PartnerNetworkStoreError("denied");
      if (offset > saved.attachment.sizeBytes) throw new PartnerNetworkStoreError("invalid");
      const file = await open(path, "r"); try {
        const buffer = Buffer.alloc(Math.min(256 * 1024, saved.attachment.sizeBytes - offset)), result = await file.read(buffer, 0, buffer.length, offset); check();
        if (result.bytesRead !== buffer.length) throw new PartnerNetworkStoreError("not_found");
        return create(contract.MediaPartnerNetworkResponseSchema, { attachment: networkAttachment(saved.attachment), offset: BigInt(offset + result.bytesRead), data: buffer, complete: offset + result.bytesRead === saved.attachment.sizeBytes });
      } finally { await file.close(); }
    }
    if (request.action !== "write" || saved.actorId !== actorId || request.data.byteLength > 256 * 1024 || offset > saved.offset || offset + request.data.byteLength > saved.attachment.sizeBytes) throw new PartnerNetworkStoreError("denied");
    if (offset < saved.offset || saved.complete) {
      const file = await open(path, "r"); try { const buffer = Buffer.alloc(request.data.byteLength); await file.read(buffer, 0, buffer.length, offset); check();
        if (!buffer.equals(Buffer.from(request.data))) throw new PartnerNetworkStoreError("changed");
      } finally { await file.close(); }
      return create(contract.MediaPartnerNetworkResponseSchema, { attachment: networkAttachment(saved.attachment), offset: BigInt(saved.offset), complete: saved.complete });
    }
    const file = await open(path, "r+"); try { check(); await file.write(request.data, 0, request.data.byteLength, offset); await file.sync(); check(); } finally { await file.close(); }
    const next = { ...saved, offset: offset + request.data.byteLength, complete: offset + request.data.byteLength === saved.attachment.sizeBytes };
    this.storage.saveMedia(request.roomId, next); return create(contract.MediaPartnerNetworkResponseSchema, { attachment: networkAttachment(saved.attachment), offset: BigInt(next.offset), complete: next.complete });
  }
  async #prepareMediaFile(directory: string, saved: ReturnType<PartnerNetworkStore["media"]>, check: () => void): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 }); check();
    const parent = await lstat(directory); check();
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new PartnerNetworkStoreError("changed");
    const path = join(directory, saved.attachment.id.replace(":", "-"));
    const openExisting = async () => {
      const before = await lstat(path); check();
      if (!before.isFile() || before.isSymbolicLink()) throw new PartnerNetworkStoreError("changed");
      const handle = await open(path, "r+");
      try {
        const opened = await handle.stat(); check();
        if (opened.dev !== before.dev || opened.ino !== before.ino) throw new PartnerNetworkStoreError("changed");
        return handle;
      } catch (error) { await handle.close(); throw error; }
    };
    let handle: Awaited<ReturnType<typeof open>>;
    if (saved.offset === 0 && !saved.complete) {
      try { handle = await open(path, "wx", 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        handle = await openExisting();
      }
    } else handle = await openExisting();
    try {
      const info = await handle.stat(); check();
      if (!info.isFile() || info.size < saved.offset || info.size > saved.attachment.sizeBytes
        || saved.complete && info.size !== saved.attachment.sizeBytes) throw new PartnerNetworkStoreError("changed");
    } finally { await handle.close(); }
    check();
  }
  async close(): Promise<void> { this.#invites.clear(); await Promise.allSettled(this.#mediaFlights.values()); }
}
export function partnerNetworkError(error: unknown): never {
  if (error instanceof ConnectError) throw error;
  if (error instanceof PartnerNetworkStoreError) {
    if (error.code === "cooldown") throw new ConnectError(error.message, Code.ResourceExhausted, { "joko-group-slowmode": "1" });
    throw new ConnectError(error.message, ({ invalid: Code.InvalidArgument, denied: Code.PermissionDenied,
      not_found: Code.NotFound, changed: Code.Aborted, expired: Code.FailedPrecondition })[error.code]);
  }
  throw new ConnectError("The conversation is temporarily unavailable. Check the original operation before retrying.", Code.Unavailable);
}
