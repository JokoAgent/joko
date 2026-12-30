import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Keyboard } from "react-native";
import { TaskShortcutFeed, type TaskShortcutItem, type TaskShortcutPreview, type TaskShortcutState } from "@joko/connection-transport";
import type { Event, ExtensionCardTaskShortcut } from "@joko/contracts";
import { AppState } from "./mobile-app-state";
import type { MobileClient } from "./mobile-client";
import { mobileExtensionCardMessages } from "./mobile-extension-card-messages";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobileTaskHeaderAction } from "./MobileTaskHeader";

export interface OpenTaskShortcut {
  readonly item: TaskShortcutItem;
  readonly access: TaskShortcutPreview;
  readonly minimized: boolean;
}

export function useMobileTaskShortcuts({ client, sessionId, sourceKey, events, disabled, locale, onError, retainMinimized }: {
  readonly client: Pick<MobileClient, "taskShortcuts" | "taskHeaderSourceKey">;
  readonly sessionId?: string;
  readonly sourceKey?: string;
  readonly events: readonly Event[];
  readonly disabled: boolean;
  readonly locale: MobileSupportedLocale;
  readonly onError: (message: string) => void;
  readonly retainMinimized?: boolean;
}) {
  const change = useMemo(() => events.filter(event => event.identity?.sessionId === sessionId
    && event.payload?.kind.case === "extensionCardChanged").map(event => event.eventId).join("\n"), [events, sessionId]);
  const feed = useRef<TaskShortcutFeed | undefined>(undefined);
  const [opened, setOpened] = useState<OpenTaskShortcut>();
  const preview = opened && opened.access.sessionId === sessionId && opened.access.current()
    && (sourceKey || opened.minimized && retainMinimized) ? opened : undefined;
  const access = preview?.access;
  useLayoutEffect(() => {
    if (opened && !preview) setOpened(previous => previous === opened ? undefined : previous);
  }, [opened, preview]);
  useLayoutEffect(() => () => { access?.close(); }, [access]);
  const [snapshot, setSnapshot] = useState<{ sourceKey: string; state: TaskShortcutState }>();
  const current = useRef({ sourceKey, disabled, onError, locale });
  current.current = { sourceKey, disabled, onError, locale };
  useLayoutEffect(() => {
    if (!sessionId || !sourceKey) { setSnapshot(undefined); return; }
    const stop = () => { feed.current?.dispose(); feed.current = undefined; };
    const sync = () => {
      stop();
      setSnapshot(undefined);
      if (AppState.currentState !== "active" || client.taskHeaderSourceKey() !== sourceKey) return;
      let access;
      try { access = client.taskShortcuts?.(sessionId, sourceKey); } catch { return; }
      if (!access) return;
      const source = new TaskShortcutFeed(access, state => { setSnapshot({ sourceKey, state }); }, failure => {
        if (source !== feed.current || client.taskHeaderSourceKey() !== sourceKey || AppState.currentState !== "active") return;
        const copy = mobileExtensionCardMessages(current.current.locale);
        current.current.onError(failure === "rejected" ? copy.actionRejected : copy.actionUnconfirmed);
      });
      feed.current = source;
      source.start();
    };
    const subscription = AppState.addEventListener("change", sync);
    sync();
    return () => { subscription.remove(); stop(); };
  }, [client, sessionId, sourceKey]);
  const previous = useRef({ sourceKey, change });
  useLayoutEffect(() => {
    if (previous.current.sourceKey === sourceKey && change !== previous.current.change) feed.current?.changed();
    previous.current = { sourceKey, change };
  }, [sourceKey, change]);
  const live = sourceKey && snapshot?.sourceKey === sourceKey ? snapshot.state : undefined;
  const active = () => !!sourceKey && current.current.sourceKey === sourceKey && client.taskHeaderSourceKey() === sourceKey && AppState.currentState === "active";
  const items = live?.items ?? [];
  const actions: MobileTaskHeaderAction[] = items.map(item => ({
    id: `shortcut:${item.icon}:${item.cardId}:${item.revision}`,
    shortcut: { icon: item.icon, key: JSON.stringify([item.cardId, item.actionId]) },
    label: item.label,
    disabled: disabled || !!live?.busy || !!live?.refreshing || item.pending,
    onPress() {
      const source = feed.current;
      if (!source || !active() || current.current.disabled) return;
      Keyboard.dismiss();
      if (preview?.item.cardId === item.cardId && preview.item.actionId === item.actionId && preview.item.revision === item.revision) {
        setOpened(previous => previous === preview ? { ...preview, minimized: false } : previous);
        return;
      }
      setOpened(undefined);
      void source.send(item, access => {
        if (!active() || source !== feed.current || access.sessionId !== sessionId || !access.current()) { access.close(); return; }
        setOpened({ access, item, minimized: false });
      }).then(failure => {
        if (!failure || !active() || source !== feed.current) return;
        const copy = mobileExtensionCardMessages(current.current.locale);
        current.current.onError(failure === "rejected" ? copy.actionRejected : copy.actionUnconfirmed);
      });
    }
  }));
  const close = () => setOpened(previous => previous === preview ? undefined : previous);
  return {
    actions, preview, close,
    minimized: preview?.minimized ? {
      title: preview.item.title ?? preview.item.label,
      disabled: !sourceKey || disabled,
      onResume() {
        if (!active() || current.current.disabled || !preview.access.current()) return;
        Keyboard.dismiss();
        setOpened(previous => previous === preview ? { ...preview, minimized: false } : previous);
      },
      onClose: close
    } : undefined,
    launch(hint: ExtensionCardTaskShortcut) {
      const index = items.findIndex(item => hint.cardId === item.cardId && hint.actionId === item.actionId && hint.revision === item.revision);
      const action = actions[index];
      if (!action || action.disabled || !active()) return false;
      action.onPress();
      return true;
    },
    minimize() { setOpened(previous => previous && previous === preview ? { ...previous, minimized: true } : previous); }
  };
}
