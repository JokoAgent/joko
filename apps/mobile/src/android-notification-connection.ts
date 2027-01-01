import { AppRegistry } from "react-native";
import { requireNativeModule } from "expo-modules-core";
import * as Notifications from "expo-notifications";
import type { AndroidBackgroundMode, AndroidNotificationService } from "./android-notification-receiver";

interface ConnectionModule {
  settings(): Promise<{ mode: AndroidBackgroundMode; automatic: boolean; fcm: boolean }>;
  setMode(mode: AndroidBackgroundMode): Promise<void>;
  start(session: string, title: string, stop: string): Promise<void>;
  stop(session: string): void;
  permitted(session: string): boolean;
  addListener(event: "onPaused", hook: (value: { session: string }) => void): { remove(): void };
}

export function androidNotificationConnection(configured: boolean): AndroidNotificationService {
  const native = requireNativeModule<ConnectionModule>("JokoNotificationConnection");
  const sessions = new Map<string, { tick(): Promise<void>; remove(): void }>();
  AppRegistry.registerHeadlessTask("JokoReadNotification", () => async ({ session }: { session: string }) => {
    await sessions.get(session)?.tick();
  });
  const identifier = (id: string) => "joko-direct-" + id;
  return {
    settings: async () => {
      const current = await native.settings();
      return { ...current, fcm: configured && current.fcm };
    },
    setMode: mode => native.setMode(mode),
    async start(session, locale, tick, paused) {
      const stop = native.addListener("onPaused", event => { if (event.session === session) paused(); });
      sessions.set(session, { tick, remove: () => stop.remove() });
      await native.start(session, locale === "zh-CN" ? "Joko 正在接收电脑通知" : "Joko is listening for notifications",
        locale === "zh-CN" ? "停止接收" : "Stop listening");
    },
    stop(session) {
      sessions.get(session)?.remove();
      sessions.delete(session);
      native.stop(session);
    },
    permitted: async session => native.permitted(session),
    async show(item) {
      const id = identifier(item.deliveryId);
      if ((await Notifications.getPresentedNotificationsAsync()).some(row => row.request.identifier === id)) return;
      const shown = await Notifications.scheduleNotificationAsync({
        identifier: id,
        content: { title: item.title, ...(item.body ? { body: item.body } : {}), data: { intent: item.intent } },
        trigger: { channelId: "joko-task-attention" }
      });
      if (shown !== id) throw new Error("The notification identifier changed.");
    },
    dismiss: id => Notifications.dismissNotificationAsync(identifier(id))
  };
}
