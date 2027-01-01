import { currentNetworkAlert, networkGroupRoute, type NetworkMessagePosition, type PartnerNetworkRoom } from "@joko/contracts";
import { Code, ConnectError } from "@connectrpc/connect";
import { parseMobileNativeIntent } from "./mobile-native-intent";
import { parseMobileNotificationResponseIntent } from "./mobile-notification-intent";
import type { MobilePartnerNetworkApi } from "./mobile-partner-network";

export interface MobileNetworkNotice {
  readonly ownerKey: string;
  readonly room: PartnerNetworkRoom;
  readonly position: NetworkMessagePosition;
}

export async function loadNetworkNotice(api: Pick<MobilePartnerNetworkApi, "ownerKey" | "getPartnerNetwork">,
  groupId: string, position: NetworkMessagePosition): Promise<MobileNetworkNotice> {
  const match = /^network:([a-zA-Z0-9-]+):([a-zA-Z0-9-]+)$/u.exec(groupId);
  if (!match || position.sequence <= 0n) throw new Error("Invalid group position.");
  const { snapshot } = await api.getPartnerNetwork({ roomId: match[2], joinId: match[1] === "host" ? "" : match[1],
    threadRootId: position.threadRootId, afterSequence: position.sequence - 1n });
  const room = snapshot?.room;
  if (!room || networkGroupRoute(room) !== groupId || !currentNetworkAlert(room, position)
    || snapshot.readingAfterSequence !== position.sequence - 1n
    || !snapshot.messages.some(row => row.id === position.messageId && row.threadRootId === position.threadRootId
      && row.sequence === position.sequence && !row.deleted && row.authorId !== room.selfId)) {
    throw new Error("The group notification is no longer available.");
  }
  return { ownerKey: api.ownerKey, room, position };
}

interface PresentedNotices {
  list(): Promise<readonly { request: { identifier: string } }[]>;
  dismiss(id: string): Promise<void>;
}

/** Retire only network message banners, leaving task and local group-step notifications untouched. */
export async function reconcileNetworkNotices(notices: PresentedNotices, source: {
  enabled: boolean;
  authority(): { key: string; serverId: string } | undefined;
  api(): Pick<MobilePartnerNetworkApi, "ownerKey" | "listPartnerNetwork"> | undefined;
}, signal: AbortSignal) {
  const owner = source.authority();
  const candidates = (await notices.list()).flatMap(notification => {
    const url = parseMobileNotificationResponseIntent({ notification });
    const parsed = url && parseMobileNativeIntent(url);
    return parsed && parsed.kind === "group" && parsed.position && notification.request.identifier
      ? [{ id: notification.request.identifier, group: parsed.groupId, server: parsed.serverId, position: parsed.position }] : [];
  });
  const current = () => !signal.aborted && source.authority()?.key === owner?.key;
  if (!candidates.length || !current()) return false;
  const api = source.api();
  let rooms: PartnerNetworkRoom[] = [];
  if (source.enabled) {
    if (!owner || !api) return true;
    try {
      rooms = (await api.listPartnerNetwork({}, { signal })).rooms;
    } catch (reason) {
      if (!(reason instanceof ConnectError) || ![Code.PermissionDenied, Code.Unauthenticated].includes(reason.code)) return true;
    }
  }
  let pending = false;
  for (const candidate of candidates) {
    if (!current() || source.api()?.ownerKey !== api?.ownerKey) return false;
    const room = rooms.find(row => networkGroupRoute(row) === candidate.group);
    if (source.enabled && owner?.serverId === candidate.server && room && (room.availability === "unavailable"
      || currentNetworkAlert(room, candidate.position))) { pending = true; continue; }
    try { await notices.dismiss(candidate.id); }
    catch { pending = true; }
  }
  return pending;
}
