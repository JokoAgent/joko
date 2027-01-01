import { Code, ConnectError } from "@connectrpc/connect";
import * as wire from "@joko/contracts";
import { Archive, ArchiveRestore, EyeOff } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { randomUuid } from "../web-crypto.js";
import type { ConversationMenuAction } from "./PartnerConversationButton.js";
import { discardNetworkDrafts, networkDraftScope } from "../partner-network-drafts.js";
import { setGroupPinned } from "./PartnerGroupPins.js";

type Room = wire.PartnerNetworkRoom;
type Action = "archive" | "restore" | "remove-list";

export function networkPinId(room: Room): string {
  return JSON.stringify([room.hostServerId, room.id, room.joinId]);
}

function actionsFor(room: Room): Action[] {
  if (!room.id || !room.hostServerId || !room.selfId || room.revision <= 0n || room.removedFromList
    || room.availability !== "available" || !["active", "archived", "dissolved"].includes(room.state)) return [];
  const members = room.members.filter(actor => actor.id === room.selfId);
  const self = members[0];
  if (members.length !== 1 || self?.kind !== "human" || self.state !== "joined") return [];
  const actions: Action[] = [];
  if (room.state !== "dissolved" && (self.role === "owner" || self.role === "admin")) {
    actions.push(room.state === "active" ? "archive" : "restore");
  }
  actions.push("remove-list");
  return actions;
}

function confirmed(room: Room, action: Action, result?: Room) {
  if (action === "remove-list") return wire.confirmedPartnerNetworkRemoval(room, action, result);
  return result && networkPinId(result) === networkPinId(room) && result.selfId === room.selfId
    && result.availability === "available" && result.revision === room.revision + 1n
    && !result.removedFromList && result.state === (action === "restore" ? "active" : "archived");
}

/** The current directory, including its connection, owns each outstanding request. */
export function useNetworkDirectoryActions(controller: AppController, rooms: readonly Room[] | undefined, refresh: () => void) {
  const api = controller.partnerNetwork;
  const { activeProfile: profile, connectionGeneration, connectionState, effectiveLocale: locale } = controller.state;
  const m = wire.partnerNetworkMessages(locale);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const running = useRef<AbortController | undefined>(undefined);
  const pending = useRef(new Map<string, string>());
  const current = useRef(rooms);
  useLayoutEffect(() => {
    pending.current.clear();
    setError(undefined);
    setBusy(false);
    return () => { running.current?.abort(); running.current = undefined; };
  }, [api, connectionGeneration, connectionState, profile?.serverId, profile?.id, profile?.deviceId, profile?.origin]);
  useLayoutEffect(() => {
    current.current = rooms;
    if (profile && connectionState === "connected") for (const room of rooms ?? []) {
      if (wire.partnerNetworkDraftRemoved(room)) discardNetworkDrafts(networkDraftScope(profile, room.id, room.joinId));
    }
  }, [rooms, profile, connectionState]);

  const change = async (room: Room, action: Action, label: string, trigger: HTMLButtonElement, showArchived: boolean) => {
    if (!api || !profile || connectionState !== "connected" || running.current || !current.current?.includes(room)
      || !actionsFor(room).includes(action)) return;
    const hint = action === "remove-list" ? m.removeListNote
      : translate(locale, action === "archive" ? "partnerGroup.archiveHint" : "partnerGroup.restoreHint");
    if (!window.confirm(label + " · " + room.name + "\n\n" + hint)) return;
    const attempt = new AbortController();
    running.current = attempt;
    const signal = attempt.signal, id = networkPinId(room);
    const key = JSON.stringify([id, room.selfId, String(room.revision), action]);
    const operationId = pending.current.get(key) ?? randomUuid();
    pending.current.set(key, operationId);
    setBusy(true);
    setError(undefined);
    try {
      const { room: result } = await api.managePartnerNetwork({ roomId: room.id, joinId: room.joinId, operationId,
        expectedRevision: room.revision, action, actorId: action === "remove-list" ? room.selfId : "" }, { signal });
      if (signal.aborted) return;
      const displayed = current.current?.find(candidate => networkPinId(candidate) === id);
      if (!confirmed(room, action, result) || !displayed || displayed.selfId !== room.selfId
        || displayed.availability !== "available" || displayed.revision !== room.revision && !confirmed(room, action, displayed)) {
        setError(translate(locale, "partnerGroup.changeUnknown"));
        return;
      }
      pending.current.delete(key);
      if (action === "remove-list") discardNetworkDrafts(networkDraftScope(profile, room.id, room.joinId));
      if (action !== "restore") {
        try { await setGroupPinned(profile, id, false); }
        catch { if (!signal.aborted) setError(translate(locale, "partnerGroup.pinFailed")); }
      }
      if (signal.aborted) return;
      const route = controller.state.route;
      if (action === "remove-list" && route.kind === "partners" && route.groupId === wire.networkGroupRoute(room)) {
        controller.navigate({ kind: "partners" });
      }
      // When the current row leaves the directory, keep keyboard focus nearby.
      if (trigger.ownerDocument.activeElement === trigger && (action === "remove-list" || action === "archive" && !showArchived)) {
        const area = trigger.closest(".partner-network-section, .sidebar-partners");
        const nearby = [...(area?.querySelectorAll<HTMLButtonElement>(".partner-group-directory-row") ?? [])];
        const index = nearby.indexOf(trigger);
        (nearby[index + 1] ?? nearby[index - 1] ?? area?.querySelector<HTMLElement>("input, button"))?.focus({ preventScroll: true });
      }
    } catch (reason) {
      if (signal.aborted) return;
      if (wire.partnerMutationWasRejected(reason)) {
        pending.current.delete(key);
        setError(reason instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated].includes(reason.code)
          ? m.denied : m.restoreChanged);
      } else setError(translate(locale, "partnerGroup.changeUnknown"));
    } finally {
      if (!signal.aborted) { running.current = undefined; setBusy(false); refresh(); }
    }
  };
  const actions = (room: Room, showArchived = false): ConversationMenuAction[] => actionsFor(room).map(action => {
    const label = action === "remove-list" ? m.removeList : action === "archive" ? m.archive : m.restore;
    const Icon = action === "remove-list" ? EyeOff : action === "archive" ? Archive : ArchiveRestore;
    return { label, icon: <Icon aria-hidden="true" />, disabled: busy, run: trigger => { void change(room, action, label, trigger, showArchived); } };
  });
  return { actions, error };
}
