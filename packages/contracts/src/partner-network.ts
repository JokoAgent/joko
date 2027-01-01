import { create } from "@bufbuild/protobuf";
import { PartnerNetworkRoomSchema, type InvitePartnerNetworkRequest, type InvitePartnerNetworkResponse,
  type ManagePartnerNetworkRequest, type SendPartnerNetworkRequest, type PartnerNetworkActor, type PartnerNetworkMessage, type PartnerNetworkRoom } from "./gen/joko/v1/partner_network_pb.js";
import type { PartnerNetworkPlan } from "./gen/joko/v1/partner_network_plan_pb.js";
import { partnerNetworkFailureMessage } from "./partner-network-failure.js";
import { formatGroupQuotes, groupMessageCopyText, parseGroupQuotes } from "./partner-group-quotes.js";

/** Compare two projections of the same membership. Cursor updates do not change the room revision. */
export function olderPartnerRoom(candidate: PartnerNetworkRoom, current: PartnerNetworkRoom): boolean {
  return candidate.revision < current.revision
    || candidate.revision === current.revision && candidate.readerRevision < current.readerRevision;
}

/** Check a membership receipt, never the limited public invitation preview. */
export function isJoinedPartnerNetworkGroup(room: PartnerNetworkRoom): boolean {
  if (!room.id || !room.hostServerId || !room.selfId || room.revision <= 0n
    || room.state !== "active" || room.availability !== "available") return false;
  const self = room.members.filter(actor => actor.id === room.selfId);
  return self.length === 1 && self[0]?.kind === "human" && self[0].state === "joined";
}

/** Bind a native assistant turn to this sender, setting and effective thread.
 * A legacy room, broadcast or explicit mention of another member grants no implicit run. */
export function networkAssistantRequest(room: PartnerNetworkRoom, request: Pick<SendPartnerNetworkRequest,
  "mentions" | "mentionAll" | "mentionAllPartners" | "forcePlan" | "threadRootId" | "quoteId">, messages: readonly PartnerNetworkMessage[]) {
  if (!room.assistantId || !room.assistantRevision || request.forcePlan || !isJoinedPartnerNetworkGroup(room)) return {};
  const reference = request.quoteId || (room.chatMode !== "topic" ? request.threadRootId : "");
  const reply = reference ? messages.find(message => message.id === reference && !message.deleted && (!message.kind || message.kind === "message")) : undefined;
  if (!request.mentions.includes(room.assistantId)) {
    if (request.mentions.length || request.mentionAll || request.mentionAllPartners || reference && !reply) return {};
    if (reply?.authorId !== room.assistantId && (room.replyMode !== "all" || request.threadRootId && room.chatMode === "topic"
      || reply && room.members.some(member => member.kind === "partner" && member.id === reply.authorId && member.state === "joined"))) return {};
  }
  return { assistantRevision: room.assistantRevision, assistantReplyInThread: !!room.replyInThread && !request.threadRootId && room.chatMode !== "topic" };
}

export function canMentionEveryoneInNetwork(room: PartnerNetworkRoom | undefined): boolean {
  if (!room || room.state !== "active" || room.availability && room.availability !== "available") return false;
  const self = room.members.find(member => member.id === room.selfId && member.kind === "human" && member.state === "joined");
  // Before the per-room permission existed, every joined human could use @Everyone.
  return !!self && (room.allowMemberMentionAll !== false || self.role === "owner" || self.role === "admin");
}

export function canChangePartnerMemberPhoto(room: PartnerNetworkRoom, actor: PartnerNetworkActor): boolean {
  return room.supportsMemberAvatar && isJoinedPartnerNetworkGroup(room) && actor.state === "joined"
    && (actor.id === room.selfId || actor.kind === "partner" && actor.ownerId === room.selfId);
}

export function partnerMemberPhotoKey(room: PartnerNetworkRoom, actor: PartnerNetworkActor): string {
  return JSON.stringify(["member", room.hostServerId, room.id, room.joinId, room.selfId, actor.id, String(actor.accessRevision)]);
}

interface PhotoRead {
  readonly controller: AbortController;
  readonly result: Promise<Uint8Array>;
  readers: number;
}
const portraits = new WeakMap<object, Map<string, PhotoRead>>();

// Multiple visible messages may share one actor. The authenticated view
// owns this read until the last mounted consumer leaves or changes digest.
export function readPartnerMemberPhoto(owner: object, room: PartnerNetworkRoom, actor: PartnerNetworkActor, signal: AbortSignal,
  load: (request: { roomId: string; joinId: string; actorId: string; sha256: string }, signal: AbortSignal) => Promise<Uint8Array>): Promise<Uint8Array> {
  const sha256 = actor.avatarSha256;
  if (!sha256 || signal.aborted || room.availability !== "available" || room.state === "dissolved"
    || !room.supportsMemberAvatar || actor.state !== "joined") return Promise.reject(new Error("Member photo unavailable."));
  const key = partnerMemberPhotoKey(room, actor) + sha256;
  const reads = portraits.get(owner) ?? new Map<string, PhotoRead>();
  let entry = reads.get(key);
  if (!entry) {
    const controller = new AbortController();
    const result = load({ roomId: room.id, joinId: room.joinId, actorId: actor.id, sha256 }, controller.signal);
    entry = { controller, result, readers: 0 };
    reads.set(key, entry);
    portraits.set(owner, reads);
    void result.catch(() => { if (reads.get(key) === entry) reads.delete(key); });
  }
  entry.readers++;
  const current = entry;
  signal.addEventListener("abort", () => {
    if (--current.readers) return;
    if (reads.get(key) === current) reads.delete(key);
    current.controller.abort();
  }, { once: true });
  return current.result;
}

export function partnerNetworkTopicTitle(title: string): string {
  return Array.from(title.replace(/\s+/gu, " ").trim()).slice(0, 80).join("").trimEnd();
}

/** Limit inserted text, retaining the unedited end of a full title. */
export function editPartnerNetworkTopicTitle(previous: string, value: string, caret?: number) {
  const clean = value.replace(/[\uD800-\uDFFF]/gu, "");
  const head = Array.from(clean.slice(0, 160));
  if (clean.length <= 160 && head.length <= 80) return clean;
  const before = Array.from(previous);
  let suffix = caret === undefined ? undefined : value.slice(caret);
  if (suffix === undefined || !previous.endsWith(suffix) || !clean.endsWith(suffix) || /^[\uDC00-\uDFFF]/u.test(suffix)) {
    let prefix = 0, end = 0;
    while (prefix < before.length && before[prefix] === head[prefix]) prefix++;
    const tail = Array.from(clean.slice(-160));
    while (end < before.length - prefix && tail.at(-1 - end) === before.at(-1 - end)) end++;
    suffix = before.slice(before.length - end).join("");
  }
  const space = 80 - Array.from(suffix).length;
  return space < 0 ? head.slice(0, 80).join("") : head.slice(0, space).join("") + suffix;
}

export function partnerNetworkDeletion(room: PartnerNetworkRoom, message: PartnerNetworkMessage) {
  if (!message.canDelete || message.deleted || !message.revision || room.availability !== "available" || room.state !== "active"
    || !room.members.some(actor => actor.id === room.selfId && actor.kind === "human" && actor.state === "joined")) return;
  return { action: "delete-message" as const, roomId: room.id, joinId: room.joinId, expectedRevision: room.revision,
    operationId: `delete:${message.id}:${message.revision}:${room.revision}`,
    messageTarget: { messageId: message.id, expectedRevision: message.revision } };
}
export type PartnerNetworkDeletion = NonNullable<ReturnType<typeof partnerNetworkDeletion>>;

/** Edits replace only the author's words. Quotes and files come from the stored message. */
export function partnerNetworkEditedText(message: Pick<PartnerNetworkMessage, "text"> & { attachments: readonly { id: string }[] }, next: string) {
  const { quotes } = parseGroupQuotes(message.text), body = next.trim();
  if (next.length > 8_000 || !body && !message.attachments.length || parseGroupQuotes(body).quotes.length
    || quotes.length + message.attachments.length + Number(!!body) > 32) return;
  const text = formatGroupQuotes(quotes, body);
  if (new TextEncoder().encode(JSON.stringify([text, message.attachments.map(item => item.id)])).length > 64 * 1024) return;
  return text;
}

export function partnerNetworkEditRequest(room: PartnerNetworkRoom, message: PartnerNetworkMessage, text: string, operationId: string) {
  if (!message.canEdit || message.deleted || !message.revision || room.availability !== "available" || room.state !== "active"
    || message.authorId !== room.selfId || !room.members.some(actor => actor.id === room.selfId && actor.kind === "human" && actor.state === "joined")
    || partnerNetworkEditedText(message, text) === undefined) return;
  return { action: "edit-message" as const, roomId: room.id, joinId: room.joinId, expectedRevision: room.revision, operationId,
    messageTarget: { messageId: message.id, expectedRevision: message.revision, edit: { text: text.trim(), rerunIfActive: message.editWork !== "stop" } } };
}
export type PartnerNetworkEditRequest = NonNullable<ReturnType<typeof partnerNetworkEditRequest>>;

export interface PartnerNetworkTextDraft {
  readonly roomId: string; readonly hostServerId: string; readonly selfId: string; readonly joinId: string;
  readonly id: string; readonly revision: number; readonly text: string;
  readonly attempt?: PartnerNetworkEditRequest;
}

export function startPartnerNetworkTextDraft(room: PartnerNetworkRoom, message: PartnerNetworkMessage): PartnerNetworkTextDraft {
  return { roomId: room.id, hostServerId: room.hostServerId, selfId: room.selfId, joinId: room.joinId,
    id: message.id, revision: message.revision, text: parseGroupQuotes(message.text).body };
}

export function currentPartnerNetworkTextDraft(draft: PartnerNetworkTextDraft | undefined, room: PartnerNetworkRoom | undefined,
  messages: readonly PartnerNetworkMessage[]) {
  if (!draft || !room || draft.roomId !== room.id || draft.hostServerId !== room.hostServerId || draft.joinId !== room.joinId
    || draft.selfId !== room.selfId || room.state !== "active" || room.availability !== "available") return;
  const message = messages.find(row => row.id === draft.id);
  if (!message?.canEdit || message.deleted || message.authorId !== room.selfId || message.revision < draft.revision) return;
  const latest = parseGroupQuotes(message.text).body;
  const conflict = message.revision > draft.revision;
  if (conflict && draft.attempt && message.revision > draft.attempt.messageTarget.expectedRevision && latest === draft.attempt.messageTarget.edit.text) return;
  const canSave = draft.text.trim() !== latest.trim() && partnerNetworkEditedText(message, draft.text) !== undefined;
  return { draft, latest, conflict, canSave };
}

export function submitPartnerNetworkTextDraft(room: PartnerNetworkRoom, message: PartnerNetworkMessage, draft: PartnerNetworkTextDraft,
  operationId: string) {
  if (!currentPartnerNetworkTextDraft(draft, room, [message])?.canSave) return;
  if (draft.attempt?.messageTarget.expectedRevision === message.revision && draft.attempt.messageTarget.edit.text === draft.text.trim()) {
    return draft.attempt;
  }
  return partnerNetworkEditRequest(room, message, draft.text, operationId);
}

export type PartnerNetworkProfileFields = Pick<PartnerNetworkRoom, "name" | "topic" | "description">;
export interface PartnerNetworkProfileEdit {
  roomId: string; hostServerId: string; joinId: string; selfId: string;
  expectedRevision: bigint; operationId: string; profile: PartnerNetworkProfileFields;
}

export function currentPartnerNetworkProfileEdit(edit: PartnerNetworkProfileEdit | undefined, room?: PartnerNetworkRoom) {
  if (!edit || !room || edit.roomId !== room.id || edit.hostServerId !== room.hostServerId || edit.joinId !== room.joinId
    || edit.selfId !== room.selfId || room.state === "dissolved" || room.availability !== "available"
    || !room.members.some(member => member.id === room.selfId && member.kind === "human" && member.state === "joined"
      && (member.role === "owner" || member.role === "admin"))) return;
  const { name, topic, description } = edit.profile;
  if (name === room.name && topic === room.topic && description === room.description) return;
  return edit;
}

/** Freeze the revision at the first edit. A refresh cannot turn an old draft into a new write. */
export function editPartnerNetworkProfile(room: PartnerNetworkRoom, edit: PartnerNetworkProfileEdit | undefined,
  change: Partial<PartnerNetworkProfileFields>, operationId: string): PartnerNetworkProfileEdit {
  const current = currentPartnerNetworkProfileEdit(edit, room);
  const { name, topic, description } = current?.profile ?? room;
  return { roomId: room.id, hostServerId: room.hostServerId, joinId: room.joinId, selfId: room.selfId,
    expectedRevision: current?.expectedRevision ?? room.revision, operationId, profile: { name, topic, description, ...change } };
}

export function startPartnerNetworkTopicRename(room: PartnerNetworkRoom, root: PartnerNetworkMessage, operationId: string) {
  return { roomId: room.id, joinId: room.joinId, selfId: room.selfId, expectedRevision: room.revision,
    threadRootId: root.id, original: root.topicTitle, draft: root.topicTitle, operationId };
}
export type PartnerNetworkTopicRename = ReturnType<typeof startPartnerNetworkTopicRename>;

/** Keep an open editor and its retries on the same visible title and membership. */
export function currentPartnerNetworkTopicRename(edit: PartnerNetworkTopicRename | undefined, room: PartnerNetworkRoom | undefined,
  messages: readonly PartnerNetworkMessage[]) {
  if (!edit || !room || room.state !== "active" || edit.roomId !== room.id || edit.joinId !== room.joinId || edit.selfId !== room.selfId
    || !room.members.some(actor => actor.id === room.selfId && actor.state === "joined" && actor.kind === "human")) return;
  const root = messages.find(message => message.id === edit.threadRootId);
  if (root?.canRenameTopic && !root.deleted && !root.threadRootId && root.topicTitle === edit.original) return edit;
}

export function partnerNetworkTopicAccess(room: PartnerNetworkRoom | undefined, thread: string, root?: PartnerNetworkMessage) {
  const post = !thread && room?.chatMode === "topic";
  const member = room?.members.find(actor => actor.id === room.selfId && actor.state === "joined");
  const manager = member?.role === "owner" || member?.role === "admin";
  const locked = !!thread && root?.id === thread && !!root.locked;
  const restricted = post && room?.topicPostPermission === "managers" && !manager;
  return { post, locked, restricted, blocked: locked || restricted, until: post ? room?.nextTopicAtMs : room?.nextMessageAtMs };
}

export function canLockPartnerNetworkTopic(room: PartnerNetworkRoom, message: PartnerNetworkMessage) {
  return !!room.chatMode && room.state === "active" && !message.threadRootId && !message.deleted
    && (!message.kind || message.kind === "message") && (room.chatMode === "topic" || message.locked)
    && room.members.some(actor => actor.id === room.selfId && actor.state === "joined" && (actor.role === "owner" || actor.role === "admin"));
}

export function partnerNetworkSlowmodeChoices(current: number) {
  return [...new Set([0, 10, 30, 60, 300, 900, 3600, current])].sort((a, b) => a - b);
}

export function observePartnerNetworkCooldown(until: bigint | undefined, update: (seconds: number) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => {
    const ms = Number(until ?? 0n) - Date.now();
    update(ms > 0 ? Math.ceil(ms / 1000) : 0);
    if (ms > 0) timer = setTimeout(refresh, (ms - 1) % 1000 + 1);
  };
  refresh();
  return () => { if (timer !== undefined) clearTimeout(timer); };
}

export function validPartnerGroupAddress(value: string) {
  return /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/u.test(value);
}

export function matchesPartnerNetworkInvitation(request: InvitePartnerNetworkRequest, result: InvitePartnerNetworkResponse): boolean {
  const link = result.link;
  if (request.publicAddress || link?.publicAddress) {
    return !!link?.id && link.roomId === request.roomId && link.state === "active" && validPartnerGroupAddress(request.publicAddress)
      && link.publicAddress === request.publicAddress && link.reusable && !link.expiresAtMs && request.reusable && !request.lifetimeMs
      && result.invitation.length <= 2048 && result.invitation.startsWith("joko://conversation/g/" + request.publicAddress + "#")
      && /^[A-Za-z0-9_-]+$/u.test(result.invitation.split("#")[1]!) && result.invitation.split("#").length === 2;
  }
  return !!link?.id && link.roomId === request.roomId && link.state === "active" && link.reusable === request.reusable
    && (link.expiresAtMs > 0n && link.expiresAtMs <= 8_640_000_000_000_000n || link.expiresAtMs === 0n && request.reusable && !request.lifetimeMs)
    && result.invitation.length <= 2048 && /^joko:\/\/conversation\/join#[A-Za-z0-9_-]+$/u.test(result.invitation);
}

export function confirmsPartnerNetworkRevocation(request: ManagePartnerNetworkRequest, room: PartnerNetworkRoom, updated?: PartnerNetworkRoom): boolean {
  return request.action === "revoke-link" && !!request.value && !!updated && updated.id === request.roomId
    && updated.joinId === request.joinId && updated.hostServerId === room.hostServerId && updated.selfId === room.selfId
    && updated.revision > request.expectedRevision;
}

export const networkNotificationModes = ["all", "mentions", "none"] as const;
export type NetworkNotificationMode = typeof networkNotificationModes[number];

export type PartnerNetworkIndicator =
  | { kind: "ordinary" | "mention"; count: bigint }
  | { kind: "muted"; mode: "none" | "mentions" };

export function partnerNetworkIndicator(room: PartnerNetworkRoom): PartnerNetworkIndicator | undefined {
  const preference = room.notifications;
  if (room.state !== "active" || room.availability !== "available" || room.removedFromList || !preference) return;
  const { mode, mentioned } = preference;
  if (mode === "none" || mode === "mentions" && (!mentioned || !room.unreadCount)) return { kind: "muted", mode };
  if ((mode === "all" || mode === "mentions") && room.unreadCount > 0n) {
    return { kind: mentioned ? "mention" : "ordinary", count: room.unreadCount };
  }
}

export function partnerNetworkAttention(room: PartnerNetworkRoom) {
  const indicator = partnerNetworkIndicator(room);
  return !!indicator && indicator.kind !== "muted";
}

export function networkNotificationChange(room: PartnerNetworkRoom, mode: string) {
  const preference = room.notifications;
  if (!preference || room.state !== "active" || room.availability !== "available" || !networkNotificationModes.some(item => item === mode)
    || (!preference.inherited && preference.mode === mode)
    || !room.members.some(actor => actor.id === room.selfId && actor.state === "joined" && actor.kind === "human")) return;
  return { expectedRevision: 0n, value: "", notificationPreference: { mode, expectedRevision: preference.revision } };
}

export function networkNotificationLabel(mode: string, m: ReturnType<typeof partnerNetworkMessages>) {
  return mode === "all" ? m.notifyAll : mode === "mentions" ? m.notifyMentions : m.notifyNone;
}

export function networkNotificationHint(mode: string, m: ReturnType<typeof partnerNetworkMessages>) {
  return mode === "all" ? m.notifyAllHint : mode === "mentions" ? m.notifyMentionsHint : m.notifyNoneHint;
}

/** A rejected membership can still identify its original route for a manual
 * retry. Never publish the old roster, reader state or failure pointers. */
export function partnerNetworkDirectoryRoom(room: PartnerNetworkRoom): PartnerNetworkRoom {
  if (room.availability !== "denied" && room.state !== "denied") return room;
  const { id, name, hostServerId, hostOrigin, revision, state, joinId, removedFromList, updatedAtMs } = room;
  return create(PartnerNetworkRoomSchema, {
    id, name, hostServerId, hostOrigin, revision, state, joinId, removedFromList, updatedAtMs, availability: "denied"
  });
}

export function partnerNetworkApplication(room: PartnerNetworkRoom) {
  const request = room.myApplication;
  return room.availability === "requested" && room.joinId && request?.id === room.joinId && request.roomId === room.id
    && ["pending", "rejected", "expired", "withdrawn"].includes(request.state) ? request : undefined;
}

export function networkJoinStatus(state: string, m: ReturnType<typeof partnerNetworkMessages>) {
  return state === "withdrawn" ? m.joinWithdrawn : state === "rejected" ? m.joinRejected : state === "expired" ? m.joinExpired : m.joinPending;
}

export function orderPartnerNetworkMembers(members: readonly PartnerNetworkActor[], selfId: string): PartnerNetworkActor[] {
  const tier = (member: PartnerNetworkActor) => {
    if (member.kind === "partner") return member.ownerId === selfId ? 2 : 3;
    return member.role === "owner" ? 0 : member.role === "admin" ? 1 : 4;
  };
  return [...members].sort((a, b) => tier(a) - tier(b));
}

export function partnerNetworkActorName(actor: PartnerNetworkActor, room: PartnerNetworkRoom): string {
  const name = actor.nickname || actor.name;
  if (actor.kind !== "partner") return name;
  const owner = room.members.find(member => member.id === actor.ownerId);
  return owner ? `${name} (${owner.nickname || owner.name})` : name;
}

export const DEFAULT_IDLE_GUEST_REPLY_LIMIT = 5;

export function parseIdleGuestReplyLimit(value: string): number | undefined {
  if (!/^\d{1,2}$/u.test(value.trim())) return undefined;
  const limit = Number(value);
  return limit >= 1 && limit <= 50 ? limit : undefined;
}

export function partnerNetworkGuestChoices(room: PartnerNetworkRoom, actor: PartnerNetworkActor) {
  const members = room.members.filter(member => member.kind === "human" && member.state === "joined" && member.id !== actor.ownerId);
  const trusted = members.filter(member => actor.guestRequests?.trustedMemberIds.includes(member.id)).map(member => member.id);
  return { members, trusted, trustedOnly: actor.guestRequests?.trustedOnly === true, allowGuestMemory: actor.guestRequests?.allowGuestMemory === true };
}
export function partnerNetworkPlanMembers(room: PartnerNetworkRoom, requesterId: string): PartnerNetworkActor[] {
  return room.members.filter(actor => actor.kind === "partner" && actor.state === "joined"
    && ((requesterId === room.selfId ? actor.canRequestReply : undefined) ?? (actor.ownerId === requesterId || actor.guestAccess !== "none")));
}
export function partnerNetworkTaskStatus(status: string, locale: string): string {
  const m = partnerNetworkMessages(locale);
  return ({ running: m.taskRunning, waiting: m.taskWaiting, completed: m.taskCompleted, failed: m.taskFailed,
    refused: m.taskRefused, "timed-out": m.taskTimedOut, cancelled: m.taskCancelled } as Record<string, string>)[status] ?? m.taskRunning;
}
const attachmentPrefix = "#joko-attachment-";
export function partnerNetworkInlineAttachment(message: PartnerNetworkMessage, href: string) {
  if (message.deleted || !href.startsWith(attachmentPrefix)) return;
  const id = href.slice(attachmentPrefix.length);
  if (!message.attachmentLinks?.some(link => link.attachmentId === id)) return;
  return message.attachments.find(item => item.id === id);
}

function networkAttachmentMarkdown(message: PartnerNetworkMessage) {
  if (message.deleted || !message.attachmentLinks?.length || message.attachmentLinks.length > 100) return message.text;
  let result = "", cursor = 0;
  for (const { start, end, attachmentId } of message.attachmentLinks) {
    const label = message.text.slice(start, end);
    if (start < cursor || end <= start || end > message.text.length || !label.trim() || /[\r\n\[\]\\]/u.test(label)
      || !/^media:[a-f0-9]{64}$/u.test(attachmentId) || !message.attachments.some(attachment => attachment.id === attachmentId)) continue;
    result += message.text.slice(cursor, start) + "[" + label + "](" + attachmentPrefix + attachmentId + ")";
    cursor = end;
  }
  return result + message.text.slice(cursor);
}

export function partnerNetworkMessageBody(message: PartnerNetworkMessage, locale: string): string {
  if (!message.deleted && message.kind === "capability-notice" && message.capabilityNoticeCode === "READ_ONLY_ENGINE_UNSUPPORTED") {
    return partnerNetworkFailureMessage(message.capabilityNoticeCode, locale);
  }
  return message.task && message.text === `${message.task.title} — ${partnerNetworkTaskStatus(message.task.status, locale)}` ? "" : networkAttachmentMarkdown(message);
}
export function partnerNetworkMessageCopyText(room: PartnerNetworkRoom, message: PartnerNetworkMessage): string {
  if (message.deleted) return "";
  const source = message.kind === "thread-share" ? message.sharedReply : message;
  if (!source || source.deleted || message.kind === "thread-share" && (!source.threadRootId || source.id !== message.threadShareId)) return "";
  // Links to local attachment handlers are presentation-only. The public text holds the original labels.
  return groupMessageCopyText(source.text, room.members.some(actor => actor.id === source.authorId && actor.kind === "human"));
}
export function mergePartnerNetworkPlans(plans: readonly PartnerNetworkPlan[]): PartnerNetworkPlan[] {
  const latest = new Map<string, PartnerNetworkPlan>();
  for (const plan of plans) {
    const previous = latest.get(plan.id);
    if (!previous || previous.revision <= plan.revision) latest.set(plan.id, plan);
  }
  return [...latest.values()];
}
export function partnerNetworkQueueWindow(steps: readonly { readonly status: string }[]): { start: number; end: number } {
  if (steps.length <= 4) return { start: 0, end: steps.length };
  const active = steps.findIndex(step => step.status !== "completed"), start = Math.min(Math.max((active < 0 ? steps.length - 1 : active) - 1, 0), steps.length - 3);
  return { start, end: start + 3 };
}
export function partnerNetworkMessages(locale: string) {
  return locale === "zh-CN" ? {
    mentionHints: { assistant: "群助手", owned: "我的伙伴", companion: "伙伴", owner: "群主", admin: "管理员",
      recent: "近期相关", thread: "本话题", partners: "点名所有伙伴", everyone: "提醒所有人" },
    hiddenGroups: "已隐藏的群聊", hiddenEmpty: "没有已隐藏的群聊", restoreList: "恢复到列表",
    removeListNote: "从所有配对设备的列表中隐藏此群聊？你的成员身份、聊天记录和正在进行的工作会保留。其他成员的列表不受影响。",
    memberBroadcast: "允许普通成员 @所有人", memberBroadcastDisabled: "本群仅群主和管理员可使用 @所有人。你仍可点名具体成员。",
    assistant: "启用群助手 Joko", assistantHint: "谁向 Joko 提问，就由谁的电脑执行。自动应答时，未点名的消息只交给 Joko。",
    assistantTasks: "我的群助手任务", previousTask: "历史任务", currentTask: "当前任务",
    replyInThread: "让伙伴在原消息下回复",
    switchToTopics: "切换到话题群聊后，伙伴只在被点名或引用时回复。你可以再为新话题开启自动回复。继续切换吗？",
    topicReplies: "自动回复只适用于新话题。在话题内，请点名伙伴或引用它的消息。",
    chatMode: "群聊模式", standardMode: "普通群聊", topicMode: "话题群聊", topicTitle: "话题标题（选填）", newTopic: "发布话题",
    postPermission: "谁能发布话题", allMembers: "全体成员", managersOnly: "仅管理员", topicRestricted: "仅管理员可发布新话题。你可以回复已有话题。",
    topicInterval: "发布话题间隔", replyInterval: "回复间隔", topicLocked: "话题已锁定", lockTopic: "锁定话题", unlockTopic: "解锁话题",
    renameTopic: "修改话题标题", newTitle: "新话题标题",
    slowmode: "成员消息间隔", slowmodeOff: "不限速", slowmodeSeconds: "{seconds} 秒", slowmodeWait: "{seconds} 秒后可以再次发送",
    groupAddress: "公开群地址", publishGroupAddress: "发布群地址", disableGroupAddress: "停用公开地址",
    addressHelp: "3 至 24 位小写字母或数字，可在中间使用连字符。任何取得链接的人都能按当前入群规则加入或申请。更换地址会令旧链接失效。",
    joinVerification: "入群验证", joinOpen: "持邀请可直接加入", joinApproval: "需要管理员批准", joinClosed: "暂停入群",
    joinRequests: "入群申请", requestJoin: "申请加入", joinNote: "申请说明（选填）", withdrawJoin: "撤回申请", dismissJoin: "移除申请记录",
    joinPending: "等待管理员批准", joinRejected: "入群申请已被拒绝", joinExpired: "入群申请已失效", joinWithdrawn: "已撤回入群申请",
    approveJoin: "批准加入", rejectJoin: "拒绝申请", invitedBy: "邀请人", reviewJoin: "每次显示最多 50 份申请，处理后自动更新。",
    memberInvites: "允许普通成员邀请他人", memberPartners: "允许普通成员添加自己的伙伴",
    openGroup: "打开群聊", alreadyJoined: "你已加入这个群。", inviteExpired: "邀请已过期，请索取新链接。",
    inviteInvalid: "邀请链接无效或已失效。", inviteUntil: "有效期至 {date}", retryJoin: "重试加入",
    issuedExpired: "邀请已过期，请重新生成链接。", inviteCopied: "邀请链接已复制", inviteCopyFailed: "无法复制邀请链接，请重试。",
    singleUseInvite: "仅可使用一次，有效期至 {date}", revokeInvitePrompt: "撤销后，其他人将无法再通过此链接加入群聊。",
    restoreChanged: "群聊已变更，请核对后重试。", restoreUnknown: "尚未确认恢复结果，请刷新群聊列表。",
    sendRejected: "发送被拒绝", discardSend: "丢弃", discardUnknownSend: "发送结果尚未确认。丢弃本机记录后，将无法从这里重试这条消息。确定丢弃？",
    searchMembers: "搜索成员姓名或拼音", noMatchingMembers: "没有匹配的成员", moreReactions: "更多表情",
    trustedGuestRequests: "仅信任的成员可向此伙伴提问",
    guestMemory: "允许访客使用此伙伴的只读记忆",
    limitIdleGuestReplies: "限制两次主人发言之间的访客回复次数", idleGuestReplyLimit: "访客回复次数上限", saveIdleGuestReplyLimit: "保存访客回复上限",
    idleGuestRepliesPaused: "访客回复已暂停", resumeIdleGuestReplies: "恢复访客回复",
    reviewHomeAccess: "确认本机授权", reviewHomeNotice: "本机尚未确认该伙伴的群授权。请核对访客权限、信任成员和记忆设置，确认后伙伴才能在这里执行。", reviewHomePrompt: "允许伙伴按当前显示的权限和记忆设置在此群执行？",
    allPartners: "所有伙伴", allowMentionAllPartners: "允许点名所有伙伴", partnerBroadcastDisabled: "群主尚未允许点名所有伙伴。",
    queue: "发言队列", talkTurn: "说说看法", speaking: "正在说", spoken: "说完了", queueCount: "共 {count} 位", collapse: "收起", nextSpeaker: "继续", endQueue: "结束", stopAll: "全部停止", notesForSpeaker: "补充会交给正在发言的伙伴", follow: "关注", following: "已关注", newReplies: "{count} 条新回复", mentionedYou: "@你", threadUpdates: "话题有新回复", threadList: "本群话题", otherThreads: "其他话题", newRepliesDivider: "新回复", resizeThread: "调整话题面板宽度",
    unreadMessages: "{count} 条未读消息", ordinaryGroupUnread: "群聊普通未读消息 {count} 条", groupNotifications: "群消息通知", notifyAll: "全部消息", notifyMentions: "仅提及我", notifyNone: "消息免打扰", notifyInherited: "群默认",
    notifyAllHint: "接收群消息和已关注话题的新回复提醒。", notifyMentionsHint: "有人提及我或 @所有人时提醒。",
    notifyNoneHint: "关闭这个群的系统通知，保留未读消息。", notifyFailed: "通知设置未保存，请确认当前选择后重试。",
    sentReceipt: "已发送", readReceipt: "已读", messageReaders: "已读成员", noReaders: "暂无人已读", formerReader: "已离群",
    readersTotal: "{read} / {total} 人已读，本群仅显示人数。",
    mentionHint: "提到你", dismissMentionHint: "收起提及提醒", personalMentions: "提到我的消息", unreadMentions: "未读提及", mentionHistory: "提及历史", markMentions: "全部标为已读",
    noMentions: "暂无提及", mentionReadFailed: "无法确认提及已读", moreMentions: "较早的提及", mentionInThread: "话题回复",
    editMessage: "编辑消息", edited: "已编辑", reloadMessage: "载入最新内容", overwriteMessage: "用我的修改覆盖",
    editConflict: "消息已在别处修改。最新内容如下", editRestart: "保存后会停止当前回复，按新内容重新回复。", editStop: "保存后会停止当前回复。",
    deleteMessage: "删除消息", deleteQuestion: "删除这条消息后，群内所有人都将无法再查看其内容。",
    deleteTopicQuestion: "删除原消息后，已有回复将保留为只读记录。此操作无法撤销。",
    messageDeleted: "消息已删除", deletedThread: "原消息已删除，已有回复仅供查看。",
    groupTopic: "群主题", groupBackground: "群背景", profileChanged: "群资料已更新，请先查看最新内容。", reloadProfile: "重新载入群资料",
    title: "群聊", create: "发起群聊", join: "输入邀请链接…", name: "群名", yourName: "你的昵称", invite: "邀请成员", invitation: "邀请链接", preview: "读取邀请", accept: "接受并加入", close: "关闭", joinedEvent: "加入了群聊", share: "分享", shareToMain: "贴回主群", alsoShare: "同时发到主群", retryShare: "重试贴回主群", cancelShare: "停止重试", sharePending: "回复已发送，尚未确认贴回主群", sourceUnavailable: "原回复暂时无法查看", selectMessage: "选择消息", openTask: "打开任务", taskRunning: "任务进行中", taskWaiting: "等你确认", taskCompleted: "任务已完成", taskFailed: "任务未完成", taskRefused: "安全策略已拦截", taskTimedOut: "任务已超时", taskCancelled: "任务已停止",
    members: "成员", empty: "还没有群聊", loading: "正在读取群聊…", unavailable: "群聊暂时不可用，请稍后重试。", denied: "你已没有这个群的访问权限。", refresh: "刷新", send: "发送", sending: "发送中…", failed: "发送结果未确认", retry: "重试", edit: "编辑", message: "消息", older: "查看更早", newer: "继续阅读", jumpLatest: "跳到最新消息", newMessagesDivider: "新消息", unread: "未读", inputUnavailable: "当前授权或模型无法读取此附件，请使用支持的图片、PDF 或文本文件。", waiting: "等待发言", replying: "正在回复",
    settings: "群设置", back: "返回群聊", archived: "已归档", dissolved: "群聊已解散", archive: "归档群聊", restore: "取消归档", dissolve: "解散群聊", leave: "退出群聊", removeList: "在所有设备上隐藏群聊", showArchived: "显示已归档与历史群聊", search: "搜索群聊或成员", confirm: "确认", cancel: "取消", save: "保存", rename: "修改群名", transfer: "转让群主", admin: "管理员", member: "成员", owner: "群主", remove: "移除成员", nickname: "群内昵称",
    addPartner: "邀请我的伙伴", removePartner: "带走我的伙伴", access: "伙伴群授权", accessNone: "仅主人使用", accessChat: "仅聊天", accessReadOnlyProject: "项目只读", accessAuto: "自动权限（不含完全免审批）", accessTools: "使用已有工具与私人资料", accessReadOnlyProjectWarning: "本群成员可让这个伙伴只读查看本群已绑定的本地项目目录，不能修改文件、执行命令、访问私人资料或导出工作区文件；回复对全群可见。", accessAutoWarning: "本群成员可让这个伙伴在自动权限上限内使用工具（不会继承主人的完全免审批），结果对全群可见。已经完成的外部操作无法撤销。", accessWarning: "本群成员可使用这个伙伴已有的工具与私人资料，结果对全群可见。原有审批仍有效，已经完成的外部操作无法撤销。", revoke: "撤销此链接", linkRevoked: "邀请链接已撤销", expires: "到期时间", reusable: "允许多次加入", oneDay: "一天", thirtyDays: "30 天", permanent: "有效期", stopped: "已停止", stop: "停止", continue: "继续讨论", quote: "引用回复", thread: "创建话题", replies: "话题", copy: "复制", reaction: "表情回应", attachment: "附件", upload: "添加附件", download: "下载", clearQuote: "取消引用", everyone: "所有人", mentions: "点名成员", replyMode: "回复方式", all: "大家都可以接话", mentioned: "只回复被点名的消息", speakingMode: "发言方式", auto: "同时想", sequential: "轮流说", executionFailed: "伙伴未能完成回复，可重新发消息或继续讨论。", destructive: "此操作会停止相关执行。历史按成员权限保留。", removed: "已退出", privateContext: "只有伙伴的主人能修改它的群授权。", joining: "加入结果待确认，请使用原邀请与同一次请求重试。"
  } : {
    mentionHints: { assistant: "Group assistant", owned: "My companion", companion: "Companion", owner: "Owner", admin: "Administrator",
      recent: "Recent", thread: "In this thread", partners: "Mention all companions", everyone: "Notify everyone" },
    hiddenGroups: "Hidden groups", hiddenEmpty: "No hidden groups", restoreList: "Restore to list",
    removeListNote: "Hide this group on all your paired devices? Your membership, chat history and ongoing work will stay intact. Other members’ lists will stay the same.",
    memberBroadcast: "Allow members to mention everyone", memberBroadcastDisabled: "Only the owner and admins can mention everyone in this group. Mention individual members instead.",
    assistant: "Enable Joko as group assistant", assistantHint: "Joko runs on the computer of the person asking. With automatic replies, only Joko answers messages without mentions.",
    assistantTasks: "My group assistant tasks", previousTask: "Previous task", currentTask: "Current task",
    replyInThread: "Have companions reply in threads",
    switchToTopics: "Switching to topics changes replies to mentions and quotes only. You can turn automatic replies back on for new posts. Continue?",
    topicReplies: "Automatic replies apply only to new posts. In a thread, mention a companion or quote its message.",
    chatMode: "Conversation mode", standardMode: "Standard chat", topicMode: "Topics", topicTitle: "Topic title (optional)", newTopic: "Post topic",
    postPermission: "Who can post topics", allMembers: "All members", managersOnly: "Managers only", topicRestricted: "Only managers can post topics. You can reply to existing topics.",
    topicInterval: "Topic post interval", replyInterval: "Reply interval", topicLocked: "Topic locked", lockTopic: "Lock topic", unlockTopic: "Unlock topic",
    renameTopic: "Rename topic", newTitle: "New topic title",
    slowmode: "Member message interval", slowmodeOff: "No limit", slowmodeSeconds: "{seconds} s", slowmodeWait: "Send again in {seconds} s",
    groupAddress: "Public group address", publishGroupAddress: "Publish group address", disableGroupAddress: "Disable public address",
    addressHelp: "Use 3–24 lowercase letters or digits, with optional internal hyphens. Anyone with the link may join or apply under the current rules. Changing it retires the previous link.",
    joinVerification: "Joining the group", joinOpen: "Anyone with an invitation", joinApproval: "Manager approval required", joinClosed: "Joining paused",
    joinRequests: "Join requests", requestJoin: "Request to join", joinNote: "Note for managers (optional)", withdrawJoin: "Withdraw request", dismissJoin: "Dismiss request",
    joinPending: "Waiting for manager approval", joinRejected: "Join request declined", joinExpired: "Join request expired", joinWithdrawn: "Join request withdrawn",
    approveJoin: "Approve request", rejectJoin: "Decline request", invitedBy: "Invited by", reviewJoin: "Showing up to 50 requests. The list refreshes after each decision.",
    memberInvites: "Allow members to invite people", memberPartners: "Allow members to add their own companions",
    openGroup: "Open group", alreadyJoined: "You already belong to this group.", inviteExpired: "This invitation expired. Ask for a new link.",
    inviteInvalid: "This invitation is invalid or no longer available.", inviteUntil: "Valid until {date}", retryJoin: "Retry joining",
    issuedExpired: "Invitation expired. Create a new link.", inviteCopied: "Invitation copied", inviteCopyFailed: "Could not copy the invitation. Try again.",
    singleUseInvite: "Single use, valid until {date}", revokeInvitePrompt: "Revoking this link prevents anyone else from using it to join the group.",
    restoreChanged: "The group changed. Review it before retrying.", restoreUnknown: "Restore unconfirmed. Refresh the group list.",
    sendRejected: "Send rejected", discardSend: "Discard", discardUnknownSend: "Delivery is unconfirmed. Discarding the local record removes the option to retry this send here. Discard it?",
    searchMembers: "Search members by name or pinyin", noMatchingMembers: "No matching members", moreReactions: "More reactions",
    trustedGuestRequests: "Only trusted members can ask this companion",
    guestMemory: "Let guests use this companion’s read-only memory",
    limitIdleGuestReplies: "Limit guest replies between your messages", idleGuestReplyLimit: "Guest reply limit", saveIdleGuestReplyLimit: "Save guest reply limit",
    idleGuestRepliesPaused: "Guest replies are paused", resumeIdleGuestReplies: "Resume guest replies",
    reviewHomeAccess: "Confirm access on Home", reviewHomeNotice: "Home needs confirmation before this companion can run here. Review guest access, trusted members and memory sharing.", reviewHomePrompt: "Let the companion run here with the displayed guest access and memory settings?",
    allPartners: "All companions", allowMentionAllPartners: "Allow mentioning all companions", partnerBroadcastDisabled: "The group owner has not enabled mentions for all companions.",
    queue: "Speaking queue", talkTurn: "Share your view", speaking: "Speaking", spoken: "Finished", queueCount: "{count} speakers", collapse: "Collapse", nextSpeaker: "Continue", endQueue: "End", stopAll: "Stop all", notesForSpeaker: "Notes go to the companion who is speaking", follow: "Follow", following: "Following", newReplies: "{count} new replies", mentionedYou: "@you", threadUpdates: "New thread replies", threadList: "Threads in this group", otherThreads: "Other threads", newRepliesDivider: "New replies", resizeThread: "Resize thread panel",
    unreadMessages: "Unread messages · {count}", ordinaryGroupUnread: "Group messages without mentions · {count} unread", groupNotifications: "Group notifications", notifyAll: "All messages", notifyMentions: "Mentions only", notifyNone: "Mute group", notifyInherited: "Group default",
    notifyAllHint: "Notify me about group messages and new replies in threads I follow.", notifyMentionsHint: "Notify me when someone mentions me or @everyone.",
    notifyNoneHint: "Silence notifications for this group and keep unread messages.", notifyFailed: "Notification setting wasn’t saved. Check the current selection and try again.",
    sentReceipt: "Sent", readReceipt: "Read", messageReaders: "Read by", noReaders: "No one has read this yet", formerReader: "Former member",
    readersTotal: "{read} of {total} have read this. Only the count is available for this group.",
    mentionHint: "Mentioned you", dismissMentionHint: "Dismiss mention alert", personalMentions: "Mentions of me", unreadMentions: "Unread mentions", mentionHistory: "Mention history", markMentions: "Mark all as read",
    noMentions: "No mentions", mentionReadFailed: "Could not mark mentions as read", moreMentions: "Earlier mentions", mentionInThread: "Thread reply",
    editMessage: "Edit message", edited: "Edited", reloadMessage: "Load latest text", overwriteMessage: "Overwrite with my edit",
    editConflict: "This message changed elsewhere. Latest text", editRestart: "Saving will stop the current reply and start a new one.", editStop: "Saving will stop the current reply.",
    deleteMessage: "Delete message", deleteQuestion: "Delete this message for everyone in the group?",
    deleteTopicQuestion: "Delete the original message? Existing replies will remain read-only. This cannot be undone.",
    messageDeleted: "Message deleted", deletedThread: "The original message was deleted. Existing replies are read-only.",
    groupTopic: "Group topic", groupBackground: "Group background", profileChanged: "The group changed. Review the latest details before editing.", reloadProfile: "Reload group details",
    title: "Group conversations", create: "Start a group", join: "Enter invitation link…", name: "Group name", yourName: "Your display name", invite: "Invite people", invitation: "Invitation link", preview: "Read invitation", accept: "Accept and join", close: "Close", joinedEvent: "joined the group", share: "Share", shareToMain: "Share to main conversation", alsoShare: "Also send to main conversation", retryShare: "Retry sharing to main conversation", cancelShare: "Stop retrying", sharePending: "Reply sent. Sharing to the main conversation is unconfirmed.", sourceUnavailable: "The original reply is unavailable", selectMessage: "Select message", openTask: "Open task", taskRunning: "Task in progress", taskWaiting: "Waiting for your decision", taskCompleted: "Task completed", taskFailed: "Task unfinished", taskRefused: "Blocked by safety policy", taskTimedOut: "Task timed out", taskCancelled: "Task stopped",
    members: "Members", empty: "No groups yet", loading: "Loading conversations…", unavailable: "The conversation is unavailable. Try again later.", denied: "You no longer have access to this group.", refresh: "Refresh", send: "Send", sending: "Sending…", failed: "Send result unconfirmed", retry: "Retry", edit: "Edit", message: "Message", older: "View earlier", newer: "Read next messages", jumpLatest: "Jump to latest", newMessagesDivider: "New messages", unread: "Unread", inputUnavailable: "This authorization or model cannot read the attachment. Use a supported image, PDF or text file.", waiting: "Waiting to speak", replying: "Replying",
    settings: "Group settings", back: "Back to group", archived: "Archived", dissolved: "Group dissolved", archive: "Archive group", restore: "Unarchive group", dissolve: "Dissolve group", leave: "Leave group", removeList: "Hide on all my devices", showArchived: "Show archived and past groups", search: "Search groups or members", confirm: "Confirm", cancel: "Cancel", save: "Save", rename: "Rename group", transfer: "Transfer ownership", admin: "Administrator", member: "Member", owner: "Owner", remove: "Remove member", nickname: "Group nickname",
    addPartner: "Invite my companion", removePartner: "Remove my companion", access: "Companion group authorization", accessNone: "Owner only", accessChat: "Chat only", accessReadOnlyProject: "Read-only project", accessAuto: "Auto tools (capped below full bypass)", accessTools: "Existing tools and private context", accessReadOnlyProjectWarning: "Group members can ask this companion to inspect the local project configured for this group in read-only mode. File edits, shell commands, private context and workspace exports are disabled; replies are visible to the whole group.", accessAutoWarning: "Group members can use this companion's tools capped at auto permission mode (never inheriting owner bypass-all permissions). Outputs are visible to the whole group and completed external actions cannot be undone.", accessWarning: "Group members can use this companion's existing tools and private context. Outputs are visible to the whole group. Existing approvals remain required; completed external actions cannot be undone.", revoke: "Revoke this link", linkRevoked: "Invitation revoked", expires: "Expires", reusable: "Allow repeated joins", oneDay: "One day", thirtyDays: "30 days", permanent: "Lifetime", stopped: "Stopped", stop: "Stop", continue: "Continue discussion", quote: "Quote reply", thread: "Create thread", replies: "Thread", copy: "Copy", reaction: "React", attachment: "Attachment", upload: "Add attachments", download: "Download", clearQuote: "Clear quote", everyone: "Everyone", mentions: "Mention members", replyMode: "Reply mode", all: "Everyone may reply", mentioned: "Reply only when mentioned", speakingMode: "Speaking mode", auto: "Think together", sequential: "Take turns", executionFailed: "A companion could not finish. Send a new message or continue the discussion.", destructive: "This stops the affected executions. History remains subject to membership permissions.", removed: "Left", privateContext: "Only the companion owner can change its group authorization.", joining: "The join result is unconfirmed. Retry the original invitation with the same request."
  };
}
