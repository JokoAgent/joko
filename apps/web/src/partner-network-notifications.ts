import {
  NATIVE_TASK_STATUS_SESSION_LIMIT, buildNetworkMessageLink, olderPartnerRoom, remoteEntryToken, type NativeTaskStatusGroup, type PartnerNetworkAlert,
  PartnerNetworkAlertTracker, groupOwnWords, networkGroupRoute, partnerNetworkAttention, partnerNetworkMentionPreview,
  partnerGroupAvatarPhoto, readPartnerMemberPhoto, resolveNetworkAlert, type PartnerNetworkAlertDestination, type PartnerNetworkRoom, type NetworkMessagePosition
} from "@joko/contracts";
import { base64Encode } from "@bufbuild/protobuf/wire";
import { Code, ConnectError } from "@connectrpc/connect";
import type { ControllerState } from "./controller.js";
import { projectDesktopNotificationTitle } from "./desktop-notification-projection.js";
import { sha256HexSync } from "./web-crypto.js";
import type { PartnerNetworkApi } from "./partner-network-api.js";

type Owner = Pick<PartnerNetworkAlertDestination, "profileId" | "deviceId" | "serverId" | "connectionGeneration">;
export function networkNoticeMatches(state: ControllerState, owner: Owner) {
  const profile = state.activeProfile;
  return state.connectionState === "connected" && !state.sessionAccess && state.taskSource?.kind !== "joined"
    && !state.machineRouteHandoffPending && profile?.id === owner.profileId && profile.deviceId === owner.deviceId
    && profile.serverId === owner.serverId && state.connectionGeneration === owner.connectionGeneration;
}

export function groupAlertTarget(destination: PartnerNetworkAlertDestination): JokoDesktopPartnerWindowOwner {
  const { profileId, serverId, groupId, messageId, sequence, threadRootId } = destination;
  return { kind: "group", profileId, serverId, conversationId: groupId,
    messageLink: buildNetworkMessageLink({ serverId, groupId, position: { messageId, threadRootId, sequence: BigInt(sequence) } }) };
}

interface PendingNotice {
  room: PartnerNetworkRoom;
  position: NetworkMessagePosition;
  attempts: number;
}

type NoticeApi = Pick<PartnerNetworkApi, "listPartnerNetwork" | "getPartnerNetwork" | "readPartnerNetworkAvatar">;

function selectedAttention(room: PartnerNetworkRoom) {
  const pointer = room.notifications?.attention;
  if (!pointer || !partnerNetworkAttention(room) || !pointer.messageId || pointer.sequence <= 0n || pointer.sequence > room.latestSequence
    || room.notifications?.mode === "mentions" && !pointer.mentioned || pointer.mentioned && !room.notifications?.mentioned
    || !room.members.some(actor => actor.id === room.selfId && actor.kind === "human" && actor.state === "joined")) return;
  return pointer;
}

function stillSelected(room: PartnerNetworkRoom, original: PartnerNetworkRoom, pointer: PartnerNetworkAlert) {
  const current = selectedAttention(room);
  return current && room.id === original.id && room.hostServerId === original.hostServerId && room.joinId === original.joinId
    && room.selfId === original.selfId && !olderPartnerRoom(room, original) && room.notifications?.revision === original.notifications?.revision
    && room.members.find(member => member.id === room.selfId)?.accessRevision === original.members.find(member => member.id === original.selfId)?.accessRevision
    && current.messageId === pointer.messageId && current.sequence === pointer.sequence && current.threadRootId === pointer.threadRootId
    && current.messageRevision === pointer.messageRevision && current.mentioned === pointer.mentioned;
}

async function readContext(api: NoticeApi, { room, position }: Pick<PendingNotice, "room" | "position">, signal: AbortSignal,
  selection?: PartnerNetworkAlert) {
  const { snapshot } = await api.getPartnerNetwork({
    roomId: room.id, joinId: room.joinId, history: { selection: { case: "window",
      value: { threadRootId: position.threadRootId, aroundMessageId: position.messageId, limit: 1 } } }
  }, { signal });
  const page = snapshot?.history;
  if (!snapshot?.room || !page || page.entries.length !== 1 || page.anchorSequence !== position.sequence) return;
  const entry = page.entries[0]!;
  if (!entry.message) return;
  const message = selection ? entry.message : resolveNetworkAlert(room, position, { room: snapshot.room, messages: [entry.message] });
  if (!message || selection && (!stillSelected(snapshot.room, room, selection) || message.deleted || message.authorId === room.selfId
    || message.id !== selection.messageId || message.sequence !== selection.sequence || message.threadRootId !== selection.threadRootId
    || message.revision !== selection.messageRevision || selection.mentioned && !message.mentions.includes(room.selfId))) return;
  const actor = snapshot.room.members.find(member => member.id === message.authorId);
  const root = page.threadRoot;
  if (position.threadRootId ? (!root || root.id !== position.threadRootId || root.deleted || root.threadRootId) : !!root) return;
  const quote = entry.quote;
  const replyToMe = !!message.quoteId && quote?.id === message.quoteId && !quote.deleted
    && quote.threadRootId === message.threadRootId && quote.authorId === snapshot.room.selfId;
  return { room: snapshot.room, message, actor, replyToMe, root: position.threadRootId ? root : undefined };
}

type Context = NonNullable<Awaited<ReturnType<typeof readContext>>>;

async function senderPhoto(api: NoticeApi, { room, actor }: Pick<Context, "room" | "actor">, signal: AbortSignal) {
  if (!actor?.avatarSha256 || actor.state !== "joined" || !room.supportsMemberAvatar) return;
  const scope = new AbortController();
  const lifetime = AbortSignal.any([signal, scope.signal]);
  const timer = setTimeout(() => scope.abort(), 600);
  try {
    const jpeg = await Promise.race([
      readPartnerMemberPhoto(api, room, actor, lifetime, async (request, readSignal) =>
        (await api.readPartnerNetworkAvatar(request, { signal: readSignal })).jpeg),
      new Promise<undefined>(resolve => lifetime.addEventListener("abort", () => resolve(undefined), { once: true }))
    ]);
    if (jpeg && jpeg.length <= partnerGroupAvatarPhoto.maxBytes && jpeg[0] === 255 && jpeg[1] === 216 && jpeg[2] === 255
      && sha256HexSync(jpeg) === actor.avatarSha256) return jpeg;
  } catch {
    // The verified message can still be shown without the optional portrait.
  } finally { clearTimeout(timer); scope.abort(); }
}

function compact(text: string, limit: number) {
  const clean = partnerNetworkMentionPreview(text);
  const chars = Array.from(clean);
  return chars.length > limit ? chars.slice(0, limit - 1).join("").trimEnd() + "…" : clean;
}

function noticeText({ room, message, actor, replyToMe, root }: Context, locale: string) {
  const words = locale === "zh-CN"
    ? { mention: "提到了你", reply: "回复了你", threadReply: "话题回复", thread: "话题", teammate: "伙伴", sender: "成员",
      image: "图片", audio: "音频", video: "视频", file: "文件", message: "新消息" }
    : { mention: "Mentioned you", reply: "Replied to you", threadReply: "Thread reply", thread: "Thread", teammate: "Companion", sender: "Member",
      image: "Image", audio: "Audio", video: "Video", file: "File", message: "New message" };
  const thread = root && (compact(groupOwnWords(root.text), 48) || words.thread);
  const title = projectDesktopNotificationTitle([room.name, thread].filter(Boolean).join(" · "), "Joko");
  const name = compact(actor?.nickname || message.authorName, 80) || words.sender;
  const sender = actor?.kind === "partner" ? `${name} (${words.teammate})` : name;
  const reason = message.mentions.includes(room.selfId) ? words.mention : replyToMe ? words.reply : root ? words.threadReply : "";
  const media = message.attachments.map(({ mediaType, name }) => mediaType.startsWith("image/") ? words.image
    : mediaType.startsWith("audio/") ? words.audio : mediaType.startsWith("video/") ? words.video
      : name ? `${words.file}: ${name}` : words.file);
  const preview = partnerNetworkMentionPreview([groupOwnWords(message.text), ...media].join(" ")) || words.message;
  const body = [sender, reason, preview].filter(Boolean).join(": ").replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  const activity = [root && words.thread, sender + ": " + compact(preview, 240)].filter(Boolean).join(" · ");
  return { title, body, activity };
}

interface GroupActivity {
  key: string;
  row: NativeTaskStatusGroup;
  navigation: PartnerNetworkAlertDestination;
  room: PartnerNetworkRoom;
  position: PartnerNetworkAlert;
}

interface NativeActivityOutput {
  enabled(): boolean;
  publish(rows: readonly NativeTaskStatusGroup[]): Promise<boolean>;
}

function digest(value: unknown) {
  return sha256HexSync(new TextEncoder().encode(JSON.stringify(value)));
}

function groupKey(owner: Owner, room: PartnerNetworkRoom, pointer: PartnerNetworkAlert, locale: string) {
  const groupId = networkGroupRoute(room);
  const id = "chat-group:" + digest([owner.profileId, owner.serverId, owner.deviceId, owner.connectionGeneration, groupId,
    room.hostServerId, room.selfId, String(room.members.find(actor => actor.id === room.selfId)?.accessRevision)]);
  const token = digest([id, pointer.messageId, pointer.threadRootId, String(pointer.sequence), pointer.messageRevision,
    pointer.mentioned, String(room.notifications?.revision)]);
  return { id, token, key: JSON.stringify([token, String(room.revision), String(room.readerRevision), locale]) };
}

async function groupActivity(api: NoticeApi, owner: Owner, room: PartnerNetworkRoom, position: PartnerNetworkAlert,
  locale: string, signal: AbortSignal): Promise<GroupActivity | undefined> {
  const members = room.members.filter(actor => actor.state === "joined").slice(0, 5);
  const photos = new Map<string, string>();
  if (room.supportsMemberAvatar) await Promise.all(members.map(async actor => {
    const bytes = await senderPhoto(api, { room, actor }, signal);
    if (bytes && bytes.length < 59_980) photos.set(actor.id, "data:image/jpeg;base64," + base64Encode(bytes));
  }));
  if (signal.aborted) return;
  const context = await readContext(api, { room, position }, signal, position);
  if (!context || signal.aborted) return;
  const latest = context.room;
  const { key, id, token } = groupKey(owner, latest, position, locale);
  const portraits = latest.members.filter(actor => actor.state === "joined").slice(0, 5).map(actor => {
    const original = members.find(item => item.id === actor.id);
    const artwork = original && original.accessRevision === actor.accessRevision && original.avatarSha256 === actor.avatarSha256
      && latest.supportsMemberAvatar && photos.get(actor.id);
    return { name: compact(actor.nickname || actor.name, 80) || "·", ...(artwork ? { artwork } : {}) };
  });
  const updatedAt = Number(context.message.createdAtMs);
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 0 || updatedAt > 8_640_000_000_000_000) return;
  return { key, room: latest, position,
    row: { id, token, title: compact(latest.name, 80), detail: noticeText(context, locale).activity.slice(0, 600),
      updatedAt, mentioned: position.mentioned, reveal: false, members: portraits },
    navigation: { kind: "groupMessage", ...owner, groupId: networkGroupRoute(latest), messageId: position.messageId,
      threadRootId: position.threadRootId, sequence: String(position.sequence) } };
}

export class PartnerNetworkNotices {
  readonly #tracker = new PartnerNetworkAlertTracker();
  #retry: PendingNotice[] = [];
  #reading = false;
  #groups = new Map<string, GroupActivity>();
  #epoch = 0;

  resetGroups() { this.#epoch++; this.#groups.clear(); }

  async focusGroup(api: NoticeApi, id: string, token: string, signal: AbortSignal) {
    const entry = this.#groups.get(id);
    if (!entry || signal.aborted || token !== remoteEntryToken({ sessionId: id, phase: "completed", updatedAt: entry.row.updatedAt,
      completionIdentity: entry.row.token })) return;
    const context = await readContext(api, entry, signal, entry.position);
    if (context && !signal.aborted && this.#groups.get(id) === entry) return entry.navigation;
  }

  async #projectGroups(api: NoticeApi, owner: Owner, rooms: readonly PartnerNetworkRoom[], signal: AbortSignal,
    native: NativeActivityOutput, locale: string, current: () => boolean, reveal: (room: PartnerNetworkRoom) => boolean) {
    const epoch = this.#epoch;
    const active = () => current() && epoch === this.#epoch && native.enabled();
    const next = new Map<string, GroupActivity>();
    const eligible = rooms.filter(selectedAttention).slice(0, NATIVE_TASK_STATUS_SESSION_LIMIT);
    for (let i = 0; i < eligible.length; i += 4) {
      if (!active()) return;
      const rows = await Promise.all(eligible.slice(i, i + 4).map(async room => {
        const pointer = selectedAttention(room)!;
        const { id, key } = groupKey(owner, room, pointer, locale);
        const previous = this.#groups.get(id);
        if (previous?.key === key) return previous;
        if (previous && olderPartnerRoom(room, previous.room)) return;
        try { return await groupActivity(api, owner, room, pointer, locale, signal); }
        catch { return undefined; }
      }));
      for (const entry of rows) if (entry) next.set(entry.row.id, entry);
    }
    if (!active()) return;
    this.#groups = next;
    const handled = new Set<string>();
    let budget = 2_000_000;
    const rows = [...next.values()].map(({ row, room }) => {
      const notify = reveal(room);
      if (notify) handled.add(networkGroupRoute(room));
      const members = row.members.map(member => {
        if (!member.artwork) return member;
        if (member.artwork.length > budget) return { name: member.name };
        budget -= member.artwork.length;
        return member;
      });
      return { ...row, reveal: notify, members };
    });
    if (await native.publish(rows).catch(() => false) && active()) return handled;
  }

  async poll(api: NoticeApi, owner: Owner, signal: AbortSignal, output: {
    native?: NativeActivityOutput;
    current(): boolean;
    enabled(): boolean;
    focusedGroup(): string | undefined;
    locale(): string;
    badge(groups: readonly string[]): void;
    notify(value: { title: string; body: string; iconJpeg?: Uint8Array; navigation: PartnerNetworkAlertDestination }): Promise<void>;
  }) {
    const current = () => !signal.aborted && output.current();
    const epoch = this.#epoch;
    if (this.#reading || !current()) return;
    this.#reading = true;
    try {
      const { rooms } = await api.listPartnerNetwork({}, { signal });
      if (!current()) return;
      output.badge(rooms.filter(partnerNetworkAttention).map(networkGroupRoute));
      const pending = this.#retry.concat(this.#tracker.observe(rooms).map(item => ({ ...item, attempts: 0 })));
      this.#retry = [];
      const handled = output.native?.enabled() && epoch === this.#epoch
        ? await this.#projectGroups(api, owner, rooms, signal, output.native, output.locale(), current, room =>
          output.enabled() && pending.some(item => networkGroupRoute(item.room) === networkGroupRoute(room)
            && item.room.selfId === room.selfId && item.room.hostServerId === room.hostServerId
            && item.room.notifications?.revision === room.notifications?.revision
            && (item.position.threadRootId || output.focusedGroup() !== networkGroupRoute(room))
            && room.notifications?.alerts.some(alert => alert.messageId === item.position.messageId
              && alert.sequence === item.position.sequence && alert.threadRootId === item.position.threadRootId)))
        : undefined;
      for (const item of pending) {
        if (!current() || !output.enabled()) return;
        const { room, position } = item;
        const groupId = networkGroupRoute(room);
        const viewing = () => !position.threadRootId && output.focusedGroup() === groupId;
        if (handled?.has(groupId) || viewing() || !rooms.some(candidate => networkGroupRoute(candidate) === groupId && candidate.selfId === room.selfId
          && candidate.notifications?.revision === room.notifications?.revision && partnerNetworkAttention(candidate))) continue;
        try {
          const allowed = () => current() && output.enabled() && !viewing();
          const first = await readContext(api, item, signal);
          if (!first || !allowed()) continue;
          let context = first;
          let iconJpeg: Uint8Array | undefined;
          if (first.actor?.state === "joined" && first.actor.avatarSha256 && first.room.supportsMemberAvatar) {
            const jpeg = await senderPhoto(api, first, signal);
            if (!allowed()) continue;
            const latest = await readContext(api, item, signal);
            if (!latest || !allowed()) continue;
            context = latest;
            if (latest.actor?.state === "joined" && latest.room.supportsMemberAvatar
              && latest.actor.id === first.actor.id && latest.actor.accessRevision === first.actor.accessRevision
              && latest.actor.avatarSha256 === first.actor.avatarSha256) iconJpeg = jpeg;
          }
          const { message } = context;
          const { title, body } = noticeText(context, output.locale());
          await output.notify({
            title, body, ...(iconJpeg ? { iconJpeg } : {}),
            navigation: { kind: "groupMessage", ...owner, groupId, messageId: message.id,
              threadRootId: position.threadRootId, sequence: String(message.sequence) }
          });
        } catch (reason) {
          if (accessDenied(reason)) continue;
          if (current() && item.attempts < 3) this.#retry.push({ ...item, attempts: item.attempts + 1 });
        }
      }
    } catch (reason) {
      if (current() && accessDenied(reason)) {
        this.#retry = [];
        this.#tracker.observe([]);
        output.badge([]);
        this.resetGroups();
        if (output.native?.enabled()) await output.native.publish([]).catch(() => false);
      }
    } finally { this.#reading = false; }
  }
}

function accessDenied(reason: unknown) {
  return reason instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated, Code.NotFound].includes(reason.code);
}
