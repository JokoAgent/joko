import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Keyboard } from "react-native";
import { TaskShortcutFeed, type TaskShortcutState } from "@joko/connection-transport";
import type { Event } from "@joko/contracts";
import { AppState } from "./mobile-app-state";
import type { MobileClient } from "./mobile-client";
import { mobileExtensionCardMessages } from "./mobile-extension-card-messages";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobileTaskHeaderAction } from "./MobileTaskHeader";

export function useMobileTaskShortcuts({ client, sessionId, sourceKey, events, disabled, locale, onError }: {
  readonly client: Pick<MobileClient, "taskShortcuts" | "taskHeaderSourceKey">;
  readonly sessionId?: string;
  readonly sourceKey?: string;
  readonly events: readonly Event[];
  readonly disabled: boolean;
  readonly locale: MobileSupportedLocale;
  readonly onError: (message: string) => void;
}): readonly MobileTaskHeaderAction[] {
  const change = useMemo(() => events.filter(event => event.identity?.sessionId === sessionId
    && event.payload?.kind.case === "extensionCardChanged").map(event => event.eventId).join("\n"), [events, sessionId]);
  const feed = useRef<TaskShortcutFeed | undefined>(undefined);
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
  if (!sourceKey || snapshot?.sourceKey !== sourceKey) return [];
  const active = () => current.current.sourceKey === sourceKey && client.taskHeaderSourceKey() === sourceKey && AppState.currentState === "active";
  return snapshot.state.items.map(item => ({
    id: `shortcut:${item.icon}:${item.cardId}:${item.revision}`,
    shortcut: { icon: item.icon, key: JSON.stringify([item.cardId, item.actionId]) },
    label: item.label,
    disabled: disabled || !!snapshot.state.busy || !!snapshot.state.refreshing || item.pending,
    onPress() {
      const source = feed.current;
      if (!source || !active() || current.current.disabled) return;
      Keyboard.dismiss();
      void source.send(item).then(failure => {
        if (!failure || !active() || source !== feed.current) return;
        const copy = mobileExtensionCardMessages(current.current.locale);
        current.current.onError(failure === "rejected" ? copy.actionRejected : copy.actionUnconfirmed);
      });
    }
  }));
}
