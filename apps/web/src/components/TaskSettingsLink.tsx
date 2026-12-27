import { parseTaskSettingsLink, type TaskSettingsLink } from "@joko/contracts";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { defaultUrlTransform } from "react-markdown";
import { Settings } from "lucide-react";
import type { AppController } from "../controller.js";
import type { SessionView } from "../model.js";
import type { Translator } from "./types.js";
import { buildSettingsSearchDocuments, searchSettings, settingsSearchHash } from "./settings-search.js";

/** Only our own anchor renderer may consume this scheme. All other URL
 * destinations keep react-markdown's normal policy, including images. */
export function taskMarkdownUrl(url: string, key: string, node: { tagName: string }): string {
  return key === "href" && node.tagName === "a" && parseTaskSettingsLink(url) ? url : defaultUrlTransform(url);
}

export function taskSettingsHash(target: TaskSettingsLink, t: Translator): string | undefined {
  const desktop = typeof window !== "undefined" ? window.jokoDesktop : undefined;
  if (target.page === "taskStatus" && !desktop?.capabilities.includes("native.taskStatus")) return;
  if (target.query) {
    const documents = buildSettingsSearchDocuments(t, {
      visibleSections: [target.page], desktopCapabilities: desktop?.capabilities ?? [],
      awayAppearanceAvailable: !!desktop?.awayGuard?.setAppearance, waylandVoiceAvailable: !!desktop?.globalVoice?.wayland
    });
    const first = searchSettings(documents, target.query)[0];
    if (first) return settingsSearchHash(first.entry);
  }
  return "#/settings/" + target.page;
}

type ResolveSettings = (target: TaskSettingsLink, t: Translator) => (() => void) | undefined;
const TaskSettingsContext = createContext<ResolveSettings | undefined>(undefined);

export function TaskSettingsLinkProvider({ controller, session, blocked, children }: {
  readonly controller: AppController;
  readonly session: Pick<SessionView, "id" | "generation">;
  readonly blocked: boolean;
  readonly children: ReactNode;
}) {
  const { activeProfile, connectionGeneration, connectionState, navigationRevision, ready, sessionAccess, taskSource, route } = controller.state;
  const { id, generation } = session;
  const eligible = ready && !blocked && connectionState === "connected" && taskSource?.kind !== "joined" && sessionAccess?.role !== "guest"
    && (route.kind === "session" && (!route.sessionId || route.sessionId === id) || route.kind === "files" && route.sessionId === id);
  const current = useRef<{ controller: AppController; id: string; generation: SessionView["generation"] } | undefined>(undefined);
  useLayoutEffect(() => {
    if (!eligible) return;
    current.current = { controller, id, generation };
    return () => { current.current = undefined; };
  }, [controller, eligible, generation, id]);
  const resolve = useMemo<ResolveSettings | undefined>(() => {
    if (!activeProfile || !eligible || (typeof window !== "undefined" && window.jokoDesktop && !activeProfile.managedLocal)) return;
    return (target, t) => {
      if (target.deviceId !== activeProfile.serverId) return;
      const hash = taskSettingsHash(target, t);
      if (!hash) return;
      const isCurrent = () => {
        if (current.current?.id !== id || current.current.generation !== generation) return false;
        const state = current.current.controller.state;
        return !!state?.ready && state.connectionState === "connected" && state.connectionGeneration === connectionGeneration
          && state.navigationRevision === navigationRevision && state.sessionAccess?.role !== "guest" && state.taskSource?.kind !== "joined"
          && state.activeProfile?.id === activeProfile.id && state.activeProfile.serverId === activeProfile.serverId
          && state.activeProfile.deviceId === activeProfile.deviceId && state.activeProfile.origin === activeProfile.origin
          && state.activeProfile.managedLocal === activeProfile.managedLocal
          && state.snapshot.sessions.some(item => item.id === id && item.generation === generation);
      };
      return () => {
        if (isCurrent()) current.current!.controller.navigate({ kind: "settings" }, { exactHash: hash, isCurrent });
      };
    };
  }, [activeProfile, connectionGeneration, eligible, generation, id, navigationRevision]);
  return <TaskSettingsContext.Provider value={resolve}>{children}</TaskSettingsContext.Provider>;
}

export function TaskSettingsButton({ target, t, children }: {
  readonly target: TaskSettingsLink;
  readonly t: Translator;
  readonly children: ReactNode;
}) {
  const resolve = useContext(TaskSettingsContext);
  const open = resolve?.(target, t);
  return <button type="button" className="timeline-reference-chip" disabled={!open}
    title={open ? t("settings.title") : t("timeline.referenceUnavailable")} onClick={event => {
      event.stopPropagation();
      if (event.currentTarget.isConnected) open?.();
    }}>
    <Settings aria-hidden="true" /><span>{children}</span>
    {!open && <small>{t("timeline.referenceUnavailable")}</small>}
  </button>;
}
