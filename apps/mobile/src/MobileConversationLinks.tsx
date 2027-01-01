import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { AppState, Text } from "react-native";
import { parseConversationLink, parsePublicProjectLink, TargetState, taskLinkSourceProfileId, taskMessageReferenceHref } from "@joko/contracts";
import type { MobileClient, MobileState } from "./mobile-client";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { visitMobileMarkdownInlines } from "./mobile-markdown";
import { parseMobileComposerRouteHref, shortMobileComposerReferenceId } from "./mobile-composer-route-links";
import { buildMobileMessageDeepLink, mobileLinkedMessage, mobileLinkedMessages, mobileLinkedSessionKey } from "./mobile-native-intent";
import { mobileMessageLinkLabel } from "./mobile-message-link-label";

type LinkTarget = NonNullable<ReturnType<typeof parseConversationLink>>;
type ResolveLink = (href: string, label: string) => { title: ReactNode; open?(): void } | undefined;
type LinkClient = Pick<MobileClient, "state" | "taskHeaderSourceKey" | "readCachedMessageLinkLabel">;

export const MobileConversationLinks = createContext<ResolveLink | undefined>(undefined);

function destination(state: MobileState, target: LinkTarget) {
  return taskLinkSourceProfileId(state.saved, state.activeProfileId, target.kind === "session" ? target.profileId : undefined,
    target.kind === "session" ? target.serverId : target.link.serverId);
}

function conversationAddress(href: string, state: MobileState) {
  if (!href.startsWith("#/tasks/")) return href;
  const route = parseMobileComposerRouteHref(href);
  if (route?.routeKind !== "session" || route.sessionId !== state.selectedId || !route.messageId || !route.eventId
    || !state.node?.serverId || taskMessageReferenceHref({ sourceSessionId: route.sessionId, messageId: route.messageId,
      eventId: route.eventId }) !== href) return;
  try { return buildMobileMessageDeepLink(route.sessionId, route.messageId, route.eventId, state.node.serverId); }
  catch { return undefined; }
}

function currentOwner(state: MobileState) {
  return state.status === "connected" && state.activeProfileId && state.taskSource?.kind !== "joined"
    && state.node?.serverId && state.selectedId && state.owner?.sessions.some(row => row.sessionId === state.selectedId);
}

function CachedMessageLabel({ client, address, sourceKey, placeholder }: {
  client: LinkClient; address: string; sourceKey: string; placeholder: string;
}) {
  const [label, setLabel] = useState<string>();
  useEffect(() => {
    const request = new AbortController();
    void client.readCachedMessageLinkLabel(address, sourceKey, request.signal).then(result => {
      if (!request.signal.aborted && client.taskHeaderSourceKey() === sourceKey) setLabel(result);
    }).catch(() => { /* An unreadable cache leaves the original link available. */ });
    return () => request.abort();
  }, [client, address, sourceKey]);
  return label || placeholder;
}

export function MobileConversationLinksProvider({ children, client, state, sourceKey, locale, navigate }: {
  readonly children: ReactNode;
  readonly client: LinkClient;
  readonly state: MobileState;
  readonly sourceKey: string | undefined;
  readonly locale: MobileSupportedLocale;
  readonly navigate: (href: string) => boolean | Promise<boolean>;
}) {
  const authority = useMemo(() => ({ active: false }), [sourceKey]);
  useLayoutEffect(() => {
    authority.active = true;
    return () => { authority.active = false; };
  }, [authority]);
  const resolve = useMemo<ResolveLink | undefined>(() => {
    if (!sourceKey || !currentOwner(state)) return;
    let rows: ReturnType<typeof mobileLinkedMessages> | undefined;
    return (href, label) => {
      const explicit = label.trim() && label.trim() !== href ? label.trim() : "";
      const project = parsePublicProjectLink(href);
      if (project) {
        const profile = taskLinkSourceProfileId(state.saved, state.activeProfileId, undefined, project.serverId);
        const targets = profile === state.activeProfileId && state.node?.serverId === project.serverId
          ? state.owner!.targets.filter(row => row.targetId === project.projectId) : [];
        const name = targets.length === 1 && targets[0]!.state === TargetState.ACTIVE ? targets[0]!.displayName.trim() : "";
        return { title: explicit || name || shortMobileComposerReferenceId(project.projectId) };
      }
      const address = conversationAddress(href, state);
      if (!address) return;
      const target = parseConversationLink(address);
      if (!target) return;
      const profile = destination(state, target);
      if (!profile) return;
      const local = profile === state.activeProfileId;
      let title: ReactNode = explicit;
      if (target.kind === "session" && target.messageId) {
        title = "";
        if (local && target.sessionId === state.selectedId) {
          rows ??= mobileLinkedMessages(state.window ?? [...state.older, ...(state.detail?.timeline ?? []), ...state.live], state.selectedId);
          const row = mobileLinkedMessage(rows, target.messageId, target.messageEventId);
          if (row) title = mobileMessageLinkLabel(row);
        } else if (local) {
          const revision = mobileLinkedSessionKey(state.owner!.sessions, target.sessionId);
          if (revision) {
            title = <CachedMessageLabel key={JSON.stringify([sourceKey, address, revision])} client={client} address={address} sourceKey={sourceKey}
              placeholder={mobileMessage(locale, "markdown.messageLink")} />;
          }
        }
      } else if (target.kind === "session" && !explicit && local) {
        const sessions = state.owner!.sessions.filter(row => row.sessionId === target.sessionId);
        if (sessions.length === 1) title = sessions[0]!.displayName.trim();
      }
      title ||= mobileMessage(locale, target.kind === "session" && !target.messageId ? "markdown.taskLink" : "markdown.messageLink");
      return { title, open() {
        const latest = client.state;
        if (!authority.active || AppState.currentState !== "active" || !currentOwner(latest)
          || latest.activeProfileId !== state.activeProfileId || latest.node?.serverId !== state.node?.serverId
          || latest.selectedId !== state.selectedId || client.taskHeaderSourceKey() !== sourceKey
          || destination(latest, target) !== profile) return;
        void navigate(address);
      } };
    };
  }, [authority, client, state, sourceKey, locale, navigate]);
  return <MobileConversationLinks.Provider value={resolve}>{children}</MobileConversationLinks.Provider>;
}

// Native quote ranges are UTF-16 offsets in the original body. Keep it intact and put actions outside that text.
export function MobileSelectableConversationLinks({ text, accent }: { readonly text: string; readonly accent: string }) {
  const resolve = useContext(MobileConversationLinks);
  const links = useMemo(() => {
    const found = new Map<string, string>();
    if (!text.includes("joko://") && !text.includes("#/tasks/")) return found;
    visitMobileMarkdownInlines(text, inlines => {
      for (const inline of inlines) {
        if (inline.type === "link" && (inline.url.startsWith("#/tasks/") || parseConversationLink(inline.url))) found.set(inline.url, inline.text);
      }
    });
    return found;
  }, [text]);
  if (!resolve) return null;
  return Array.from(links, ([url, label]) => {
    const link = resolve(url, label);
    return link?.open && <Text key={url} accessibilityRole="link" onPress={link.open}
      style={{ color: accent, textDecorationLine: "underline", paddingVertical: 8 }}>{link.title}</Text>;
  });
}
