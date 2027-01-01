import type { ButtonHTMLAttributes } from "react";
import type { ConnectionProfile } from "./model.js";
import { cancelSessionWindowDragPreview, sessionWindowDragPreviewAvailable, startSessionWindowDragPreview } from "./session-window-drag-preview.js";
import { isSidebarNewWindowActivation, preventMiddleClickAutoscroll, validSessionWindowId } from "./session-window-navigation.js";

export function partnerApplicationWindowIdentity(location: Pick<Location, "search">): JokoDesktopPartnerWindowOwner | undefined {
  const query = new URLSearchParams(location.search);
  if ([...query.keys()].sort().join(",") !== "bootPartner,partnerWindow,profile,server") return undefined;
  const kind = query.get("partnerWindow");
  const conversationId = query.get("bootPartner"), profileId = query.get("profile"), serverId = query.get("server");
  return (kind === "private" || kind === "group") && validSessionWindowId(conversationId)
    && validSessionWindowId(profileId) && validSessionWindowId(serverId)
    ? { kind, conversationId, profileId, serverId } : undefined;
}

export function partnerWindowMatchesProfile(owner: JokoDesktopPartnerWindowOwner, profile: ConnectionProfile | undefined): boolean {
  return profile?.id === owner.profileId && profile.serverId === owner.serverId;
}

export function observeGroupWindowMessages(
  windows: Pick<JokoDesktopApi["sessionWindows"], "getPartnerOwner" | "onPartnerMessage">,
  owner: JokoDesktopPartnerWindowOwner,
  activate: (target: JokoDesktopPartnerWindowOwner) => void
): () => void {
  if (owner.kind !== "group") return () => {};
  let revision = 0, stopped = false;
  const read = (initial: boolean) => {
    const request = ++revision;
    void windows.getPartnerOwner().then(target => {
      if (stopped || request !== revision || target.kind !== "group" || !target.messageLink
        || target.profileId !== owner.profileId || target.serverId !== owner.serverId || target.conversationId !== owner.conversationId
        || initial && target.messageLink === owner.messageLink) return;
      activate({ ...target });
    }).catch(() => undefined);
  };
  const stop = windows.onPartnerMessage(() => read(false));
  // An alert may have arrived after startup read the binding, but before this subscription.
  read(true);
  return () => { stopped = true; stop(); };
}

export function partnerConversationButton(
  profile: Pick<ConnectionProfile, "id" | "serverId"> | undefined,
  kind: JokoDesktopPartnerWindowOwner["kind"],
  conversationId: string,
  label: string,
  hint: string,
  activate: () => void
): { props: ButtonHTMLAttributes<HTMLButtonElement>; openWindow?: () => void } {
  const desktop = typeof window === "undefined" ? undefined : window.jokoDesktop;
  if (!profile || !validSessionWindowId(profile.id) || !validSessionWindowId(profile.serverId) || !validSessionWindowId(conversationId)
    || !desktop?.capabilities.includes("session.windows") || !desktop.sessionWindows?.openPartner) {
    return { props: { onClick: activate } };
  }
  const partnerWindow = { kind, profileId: profile.id, serverId: profile.serverId, conversationId };
  const openWindow = () => {
    void desktop.sessionWindows.openPartner(partnerWindow).catch(() => {
      window.dispatchEvent(new Event("joko:partner-window-open-failed"));
    });
  };
  const props: ButtonHTMLAttributes<HTMLButtonElement> = {
    onMouseDown: preventMiddleClickAutoscroll,
    onClick: event => {
      if (!isSidebarNewWindowActivation(event, desktop.platform)) return activate();
      event.preventDefault();
      event.stopPropagation();
      openWindow();
    },
    onAuxClick: event => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      openWindow();
    }
  };
  if (!sessionWindowDragPreviewAvailable(window)) return { props, openWindow };
  return { openWindow, props: {
    ...props,
    draggable: true,
    onDragStart: (event) => {
      const ownerWindow = event.currentTarget.ownerDocument.defaultView;
      if (ownerWindow === null || !startSessionWindowDragPreview({
        dataTransfer: event.dataTransfer, row: event.currentTarget, partnerWindow, label, hint, ownerWindow
      })) {
        event.preventDefault();
        return;
      }
      try {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("application/x-joko-partner-conversation", "1");
      } catch {
        cancelSessionWindowDragPreview(ownerWindow);
        event.preventDefault();
        return;
      }
      event.stopPropagation();
    }
  } };
}
