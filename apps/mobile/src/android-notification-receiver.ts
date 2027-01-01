import { Code, ConnectError } from "@connectrpc/connect";
import { parseMobileNativeIntent } from "./mobile-native-intent";

export type AndroidBackgroundMode = "auto" | "on" | "off";
export interface AndroidNotification {
  readonly deliveryId: string;
  readonly intent: string;
  readonly title: string;
  readonly body: string;
}
export interface AndroidNotificationInbox {
  readonly serverId: string;
  current(): boolean;
  prepare(signal: AbortSignal): Promise<void>;
  read(receipt: string, signal: AbortSignal): Promise<AndroidNotification | undefined>;
}

export interface AndroidNotificationService {
  settings(): Promise<{ mode: AndroidBackgroundMode; automatic: boolean; fcm: boolean }>;
  setMode(mode: AndroidBackgroundMode): Promise<void>;
  start(session: string, locale: string, tick: () => Promise<void>, paused: () => void): Promise<void>;
  stop(session: string): void;
  permitted(session: string): Promise<boolean>;
  show(notification: AndroidNotification): Promise<void>;
  dismiss(id: string): Promise<void>;
}

function valid(notification: AndroidNotification, serverId: string) {
  const intent = parseMobileNativeIntent(notification.intent);
  return !!intent && (intent.kind === "session" || intent.kind === "group") && intent.profileId === undefined
    && intent.serverId === serverId && /^[a-zA-Z0-9_-]{1,256}$/u.test(notification.deliveryId)
    && notification.title.length > 0 && notification.title.length <= 256 && notification.body.length <= 512
    && !/[\u0000-\u001f\u007f]/u.test(notification.title + notification.body);
}

// The service owns the visible Android notification and clock. Paired credentials
// and the listener token remain in the authenticated client, never in an Intent.
export class AndroidNotificationReceiver {
  #active?: { session: string; abort: AbortController; current(): boolean };
  constructor(readonly service: AndroidNotificationService) {}

  stop() {
    const active = this.#active;
    if (!active) return;
    this.#active = undefined;
    active.abort.abort();
    this.service.stop(active.session);
  }

  checkOwner() {
    if (this.#active && !this.#active.current()) this.stop();
  }

  async start(session: string, inbox: AndroidNotificationInbox, locale: string, paused: (reason: "stopped" | "revoked") => void,
    registration: AbortSignal) {
    this.stop();
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && inbox.current();
    this.#active = { session, abort, current };
    let reading: Promise<void> | undefined, acknowledged = "";
    const read = async () => {
      if (!current()) return;
      try {
        if (!await this.service.permitted(session)) {
          if (current()) { this.stop(); paused("stopped"); }
          return;
        }
        // A bounded pass also acknowledges the previous presentation. The
        // next native tick resumes a burst or retries after a transport loss.
        for (let count = 0; count < 10 && current(); count++) {
          const item = await inbox.read(acknowledged, abort.signal);
          if (!current()) return;
          if (!item) { acknowledged = ""; return; }
          if (!valid(item, inbox.serverId)) return;
          if (item.deliveryId === acknowledged) return;
          if (!await this.service.permitted(session)) {
            if (current()) { this.stop(); paused("stopped"); }
            return;
          }
          if (!current()) return;
          await this.service.show(item);
          if (!current()) {
            await this.service.dismiss(item.deliveryId);
            return;
          }
          acknowledged = item.deliveryId;
        }
      } catch (error) {
        if (current() && error instanceof ConnectError && (error.code === Code.Unauthenticated || error.code === Code.PermissionDenied)) {
          this.stop();
          paused("revoked");
        }
        // Keep the last confirmed id. No failed presentation advances the queue.
      }
    };
    // A native background task must stay alive until any in-flight read
    // and its delivery receipt have settled. Never start overlapping reads.
    const poll = () => reading ??= read().finally(() => { reading = undefined; });
    try {
      // A listener can outlive the foreground registration only after its
      // renderer is ready. Stop pending preparation on registration loss.
      const cancel = () => { if (!abort.signal.aborted) this.stop(); };
      registration.throwIfAborted();
      registration.addEventListener("abort", cancel, { once: true });
      try { await inbox.prepare(abort.signal); }
      finally { registration.removeEventListener("abort", cancel); }
      if (!current()) { if (!abort.signal.aborted) this.stop(); return; }
      await this.service.start(session, locale, poll, () => {
        if (abort.signal.aborted) return;
        this.stop();
        paused("stopped");
      });
      if (!current()) { this.service.stop(session); return; }
      void poll();
    } catch (error) {
      if (!abort.signal.aborted) this.stop();
      throw error;
    }
  }
}
