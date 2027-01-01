import { sessionRouteHash, type AppRoute } from "./controller.js";

type RouteDesktopDeepLinkNavigation = Exclude<JokoDesktopDeepLinkNavigation, { readonly kind: "portable" | 'deviceInvitation' | 'deviceApproval' | "networkMessageLink" | "projectLink" }>;

/** Drops a slower pull response after a newer live delivery was already applied. */
export class DesktopDeepLinkDeliveryOrder {
  #latestOccurrence = 0;

  accept(delivery: JokoDesktopDeepLinkDelivery): JokoDesktopDeepLinkNavigation | undefined {
    if (delivery.deliveryOccurrence <= this.#latestOccurrence) return undefined;
    this.#latestOccurrence = delivery.deliveryOccurrence;
    return delivery.navigation;
  }
}

export function desktopDeepLinkRouteHash(
  navigation: RouteDesktopDeepLinkNavigation
): string {
  if (navigation.kind === "groupMessage") return `#/partners/groups/${encodeURIComponent(navigation.groupId)}`;
  if (navigation.kind === "settings") return navigation.section === "automation" && navigation.driver
    ? "#/settings/automation?focus=computer" : `#/settings/${navigation.section}`;
  return sessionRouteHash({
    kind: "session",
    sessionId: navigation.sessionId,
    ...(navigation.profileId === undefined ? {} : { profileId: navigation.profileId }),
    ...(navigation.serverId === undefined ? {} : { serverId: navigation.serverId }),
    ...(navigation.messageId === undefined ? {} : { messageId: navigation.messageId }),
    ...(navigation.messageEventId === undefined ? {} : { messageEventId: navigation.messageEventId })
  });
}

export function desktopDeepLinkAppRoute(navigation: RouteDesktopDeepLinkNavigation): AppRoute {
  if (navigation.kind === "groupMessage") return { kind: "partners", profileId: navigation.profileId,
    groupId: navigation.groupId, groupMessage: navigation };
  if (navigation.kind === "settings") return { kind: "settings" };
  return {
    kind: "session",
    sessionId: navigation.sessionId,
    ...(navigation.profileId === undefined ? {} : { profileId: navigation.profileId }),
    ...(navigation.serverId === undefined ? {} : { serverId: navigation.serverId }),
    ...(navigation.messageId === undefined ? {} : { messageId: navigation.messageId }),
    ...(navigation.messageEventId === undefined ? {} : { messageEventId: navigation.messageEventId })
  };
}

export function desktopDeepLinkNavigationMatchesRoute(
  navigation: RouteDesktopDeepLinkNavigation,
  route: AppRoute
): boolean {
  if (navigation.kind === "groupMessage") return route.kind === "partners" && route.profileId === navigation.profileId
    && route.groupId === navigation.groupId && route.groupMessage?.messageId === navigation.messageId
    && route.groupMessage.sequence === navigation.sequence && route.groupMessage.threadRootId === navigation.threadRootId
    && route.groupMessage.serverId === navigation.serverId && route.groupMessage.deviceId === navigation.deviceId
    && route.groupMessage.connectionGeneration === navigation.connectionGeneration;
  if (navigation.kind === "settings") return route.kind === "settings";
  return route.kind === "session"
    && route.sessionId === navigation.sessionId
    && (navigation.profileId === undefined || route.profileId === navigation.profileId)
    && route.serverId === navigation.serverId
    && route.messageId === navigation.messageId
    && route.messageEventId === navigation.messageEventId;
}
