import {
  PartnerNetworkAlertTracker, groupOwnWords, networkGroupRoute, partnerNetworkAttention, partnerNetworkMentionPreview,
  partnerNetworkMessages, resolveNetworkAlert, type PartnerNetworkAlertDestination, type PartnerNetworkRoom, type NetworkMessagePosition
} from "@joko/contracts";
import { Code, ConnectError } from "@connectrpc/connect";
import type { ControllerState } from "./controller.js";
import { projectDesktopNotificationTitle } from "./desktop-notification-projection.js";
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

export class PartnerNetworkNotices {
  readonly #tracker = new PartnerNetworkAlertTracker();
  #retry: PendingNotice[] = [];
  #reading = false;

  async poll(api: Pick<PartnerNetworkApi, "listPartnerNetwork" | "getPartnerNetwork">, owner: Owner, signal: AbortSignal, output: {
    current(): boolean;
    enabled(): boolean;
    focusedGroup(): string | undefined;
    locale(): string;
    badge(groups: readonly string[]): void;
    notify(value: { title: string; body: string; navigation: PartnerNetworkAlertDestination }): Promise<void>;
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
          const { snapshot } = await api.getPartnerNetwork({
            roomId: room.id, joinId: room.joinId, threadRootId: position.threadRootId, afterSequence: position.sequence - 1n
          }, { signal });
          const message = resolveNetworkAlert(room, position, snapshot);
          if (!message || !snapshot?.room || !current() || !output.enabled() || viewing()) continue;
          const root = position.threadRootId && snapshot.threads.find(thread => thread.rootId === position.threadRootId)?.rootText;
          const title = projectDesktopNotificationTitle([snapshot.room.name, root && partnerNetworkMentionPreview(root)].filter(Boolean).join(" · "), "Joko");
          const text = partnerNetworkMentionPreview(groupOwnWords(message.text)) || partnerNetworkMessages(output.locale()).attachment;
          await output.notify({
            title, body: `${message.authorName}: ${text}`.replace(/[\u0000-\u001f\u007f]/gu, " ").trim(),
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
