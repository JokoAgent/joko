import {
  PartnerNetworkAlertTracker, groupOwnWords, networkGroupRoute, partnerNetworkAttention, partnerNetworkMentionPreview,
  partnerGroupAvatarPhoto, readPartnerMemberPhoto, resolveNetworkAlert, type PartnerNetworkAlertDestination, type PartnerNetworkRoom, type NetworkMessagePosition
} from "@joko/contracts";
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

interface PendingNotice {
  room: PartnerNetworkRoom;
  position: NetworkMessagePosition;
  attempts: number;
}

type NoticeApi = Pick<PartnerNetworkApi, "listPartnerNetwork" | "getPartnerNetwork" | "readPartnerNetworkAvatar">;

async function readContext(api: NoticeApi, { room, position }: PendingNotice, signal: AbortSignal) {
  const { snapshot } = await api.getPartnerNetwork({
    roomId: room.id, joinId: room.joinId, history: { selection: { case: "window",
      value: { threadRootId: position.threadRootId, aroundMessageId: position.messageId, limit: 1 } } }
  }, { signal });
  const page = snapshot?.history;
  if (!snapshot?.room || !page || page.entries.length !== 1 || page.anchorSequence !== position.sequence) return;
  const entry = page.entries[0]!;
  if (!entry.message) return;
  const message = resolveNetworkAlert(room, position, { room: snapshot.room, messages: [entry.message] });
  if (!message) return;
  const actor = snapshot.room.members.find(member => member.id === message.authorId);
  const root = page.threadRoot;
  if (position.threadRootId && (!root || root.id !== position.threadRootId || root.deleted || root.threadRootId)) return;
  const quote = entry.quote;
  const replyToMe = !!message.quoteId && quote?.id === message.quoteId && !quote.deleted
    && quote.threadRootId === message.threadRootId && quote.authorId === snapshot.room.selfId;
  return { room: snapshot.room, message, actor, replyToMe, root: position.threadRootId ? root : undefined };
}

type Context = NonNullable<Awaited<ReturnType<typeof readContext>>>;

async function senderPhoto(api: NoticeApi, { room, actor }: Context, signal: AbortSignal) {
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
  return { title, body };
}

export class PartnerNetworkNotices {
  readonly #tracker = new PartnerNetworkAlertTracker();
  #retry: PendingNotice[] = [];
  #reading = false;

  async poll(api: NoticeApi, owner: Owner, signal: AbortSignal, output: {
    current(): boolean;
    enabled(): boolean;
    focusedGroup(): string | undefined;
    locale(): string;
    badge(groups: readonly string[]): void;
    notify(value: { title: string; body: string; iconJpeg?: Uint8Array; navigation: PartnerNetworkAlertDestination }): Promise<void>;
  }) {
    const current = () => !signal.aborted && output.current();
    if (this.#reading || !current()) return;
    this.#reading = true;
    try {
      const { rooms } = await api.listPartnerNetwork({}, { signal });
      if (!current()) return;
      output.badge(rooms.filter(partnerNetworkAttention).map(networkGroupRoute));
      const pending = this.#retry.concat(this.#tracker.observe(rooms).map(item => ({ ...item, attempts: 0 })));
      this.#retry = [];
      for (const item of pending) {
        if (!current() || !output.enabled()) return;
        const { room, position } = item;
        const groupId = networkGroupRoute(room);
        const viewing = () => !position.threadRootId && output.focusedGroup() === groupId;
        if (viewing() || !rooms.some(candidate => networkGroupRoute(candidate) === groupId && candidate.selfId === room.selfId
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
          await output.notify({
            ...noticeText(context, output.locale()), ...(iconJpeg ? { iconJpeg } : {}),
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
      }
    } finally { this.#reading = false; }
  }
}

function accessDenied(reason: unknown) {
  return reason instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated, Code.NotFound].includes(reason.code);
}
