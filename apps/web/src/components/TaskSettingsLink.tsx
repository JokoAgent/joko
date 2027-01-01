import { buildTaskSettingsLink, taskLinkSourceProfileId, parseMcpAppNavigation, parseConversationLink, parsePublicProjectLink, parseTaskSettingsLink, type TaskSettingsLink } from "@joko/contracts";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { defaultUrlTransform } from "react-markdown";
import { Settings } from "lucide-react";
import type { AppController } from "../controller.js";
import { desktopRemoteDesktopViewerOwner, openDesktopRemoteDesktopViewer } from "../remote-desktop-viewer-bridge.js";
import type { SessionView } from "../model.js";
import type { Translator } from "./types.js";
import { Button, Modal } from "./ui.js";
import { ConversationLinks } from "./ConversationLink.js";
import { buildSettingsSearchDocuments, searchSettings, settingsSearchHash } from "./settings-search.js";

/** Only our own anchor renderer may consume this scheme. All other URL
 * destinations keep react-markdown's normal policy, including images. */
export function taskMarkdownUrl(url: string, key: string, node: { tagName: string }): string {
  return key === "href" && node.tagName === "a" && (parseTaskSettingsLink(url) || parseConversationLink(url) || parsePublicProjectLink(url)) ? url : defaultUrlTransform(url);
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

type OpenTaskAppLink = (sessionId: string, value: string, t: Translator) => Promise<void>;
export const TaskAppNavigation = createContext<OpenTaskAppLink | undefined>(undefined);

function eligibleDesktops(state: AppController["state"]) {
  const { activeProfile, snapshot } = state;
  if (!activeProfile || activeProfile.managedLocal || !snapshot.devices?.some(device => device.id === activeProfile.deviceId && !device.revoked)) return [];
  return snapshot.devices.flatMap(device => {
    if (device.id === activeProfile.deviceId || device.kind !== "desktop" || device.revoked || !device.remoteControlEnabled
      || device.presence !== "online") return [];
    const matches = snapshot.deviceControlRelations?.filter(row => row.controllerDeviceId === activeProfile.deviceId && row.targetDeviceId === device.id);
    const relation = matches?.length === 1 ? matches[0] : undefined;
    return relation?.effective && relation.inboundAllowed && relation.outboundEnabled
      ? [{ device, relation }] : [];
  });
}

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
  const [picker, setPicker] = useState<{ target: TaskSettingsLink; t: Translator; isCurrent: () => boolean }>();
  const [opening, setOpening] = useState<"opening" | "failed">();
  const pending = useRef<object | undefined>(undefined);
  const dismiss = () => { pending.current = undefined; setPicker(undefined); setOpening(undefined); };
  useLayoutEffect(() => {
    dismiss();
    return () => { pending.current = undefined; };
  }, [activeProfile?.id, connectionGeneration, eligible, generation, id, navigationRevision]);
  useLayoutEffect(() => {
    if (!eligible) return;
    current.current = { controller, id, generation };
    return () => { current.current = undefined; };
  }, [controller, eligible, generation, id]);
  const resolve = useMemo<ResolveSettings | undefined>(() => {
    if (!activeProfile || !eligible) return;
    const remote = typeof window !== "undefined" && !!window.jokoDesktop && !activeProfile.managedLocal;
    if (remote && !window.jokoDesktop?.remoteDesktopViewer) return;
    return (target, t) => {
      if (target.deviceId !== activeProfile.serverId) return;
      const hash = remote ? undefined : taskSettingsHash(target, t);
      if (!remote && !hash) return;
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
        if (!isCurrent()) return;
        if (remote) setPicker({ target, t, isCurrent });
        else current.current!.controller.navigate({ kind: "settings" }, { exactHash: hash, isCurrent });
      };
    };
  }, [activeProfile, connectionGeneration, eligible, generation, id, navigationRevision]);
  const desktops = picker ? eligibleDesktops(controller.state) : [];
  const choose = async ({ device, relation }: typeof desktops[number]) => {
    if (!picker || pending.current || !picker.isCurrent()) return;
    const owner = desktopRemoteDesktopViewerOwner(controller.state);
    if (!owner) return setOpening("failed");
    const ticket = {};
    pending.current = ticket;
    setOpening("opening");
    const stillSelected = () => pending.current === ticket && picker.isCurrent() && eligibleDesktops(current.current!.controller.state)
      .some(row => row.device.id === device.id && row.device.revision === device.revision
        && row.relation.id === relation.id && row.relation.revision === relation.revision);
    try {
      await openDesktopRemoteDesktopViewer(controller, owner, {
        deviceId: device.id, name: device.name, settingsLink: buildTaskSettingsLink(picker.target)
      }, stillSelected);
      if (stillSelected()) return dismiss();
    } catch { /* No retry after an unconfirmed window request. */ }
    if (pending.current === ticket) { pending.current = undefined; setOpening("failed"); }
  };
  const conversationLinks = ready && !blocked && connectionState === "connected" && taskSource?.kind !== "joined" && !sessionAccess
    && activeProfile && controller.state.snapshot.sessions.some(item => item.id === id && item.generation === generation)
    ? controller : undefined;
  const openAppLink = useMemo<OpenTaskAppLink | undefined>(() => {
    if (!activeProfile || !eligible) return;
    return async (sessionId, value, t) => {
      const unavailable = () => new Error("MCP_APP_LINK_UNAVAILABLE");
      const app = current.current?.controller;
      const isCurrent = () => {
        const owner = current.current, state = owner?.controller.state;
        return owner?.id === id && owner.generation === generation && state?.connectionState === "connected"
          && state.connectionGeneration === connectionGeneration && state.navigationRevision === navigationRevision
          && state.activeProfile?.id === activeProfile.id && state.activeProfile.serverId === activeProfile.serverId
          && state.activeProfile.deviceId === activeProfile.deviceId && state.activeProfile.origin === activeProfile.origin
          && !state.sessionAccess && state.taskSource?.kind !== "joined"
          && state.snapshot.sessions.some(item => item.id === id && item.generation === generation);
      };
      const target = parseMcpAppNavigation(value);
      if (!app || !target || sessionId !== id || !isCurrent()) throw unavailable();
      if (target.kind === "settings") {
        const open = resolve?.(target.settings, t);
        if (!open) throw unavailable();
        open();
      } else if (target.kind === "groupMessage") {
        if (target.link.serverId !== activeProfile.serverId || !app.openConversationLink) throw unavailable();
        await app.openConversationLink(value, false);
      } else {
        const serverId = target.serverId ?? activeProfile.serverId;
        const profileId = taskLinkSourceProfileId(app.state.profiles.map(row => ({ profileId: row.id, serverId: row.serverId })),
          activeProfile.id, undefined, serverId);
        if (!profileId) throw unavailable();
        await app.openMachineSession(profileId, target.sessionId, { serverId, isCurrent,
          messageId: target.messageId, messageEventId: target.messageEventId });
      }
    };
  }, [activeProfile, connectionGeneration, eligible, generation, id, navigationRevision, resolve]);
  return <TaskSettingsContext.Provider value={resolve}>
    <TaskAppNavigation.Provider value={openAppLink}>
      <ConversationLinks controller={conversationLinks} sourceKey={JSON.stringify([id, String(generation)])}>{children}</ConversationLinks>
    </TaskAppNavigation.Provider>
    {picker && <Modal open size="small" title={picker.t("settings.remoteDesktop.open")} showClose onClose={dismiss}
      closeLabel={picker.t("common.close")} description={picker.t("settings.deviceControl.pairedDevices") + " · " + picker.target.page}>
      <div className="settings-list">
        {desktops.map(item => <Button key={item.device.id} disabled={opening === "opening"}
          onClick={() => { void choose(item); }}>{item.device.name}</Button>)}
        {(!desktops.length || opening === "failed") && <p role="status">{picker.t("timeline.referenceUnavailable")}</p>}
      </div>
    </Modal>}
  </TaskSettingsContext.Provider>;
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
