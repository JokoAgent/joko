import { AndroidNotificationReceiver, type AndroidBackgroundMode, type AndroidNotificationInbox,
  type AndroidNotificationService } from "./android-notification-receiver";
import type { MobilePushAuthority, MobilePushLifecycleScope } from "./mobile-client";
import type { MobilePushRevocationTicket } from "./network";
import type { NativeNotificationsApi } from "./native-notifications.types";
import {
  MobilePushDeviceStore,
  type MobilePushRetirementRoute,
  type MobilePushStoredEnvironment,
  type MobilePushStoredLocale,
  type MobilePushStoredRegistration
} from "./mobile-push-device-store";
import {
  mobileNotificationResponseKey,
  parseMobileNotificationResponseIntent
} from "./mobile-notification-intent";

const RETIRE_TIMEOUT_MS = 5_000;
const REGISTER_TIMEOUT_MS = 10_000;
const ANDROID_TOKEN_TIMEOUT_MS = 8_000;
const RENEWAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
const CONSUMED_RESPONSE_LIMIT = 256;
const consumedResponseKeys = new Set<string>();

// Expo's device token request has no cancellation parameter. Release this
// registration on owner loss or timeout, ignoring any later native result.
async function androidDeviceToken(api: NativeNotificationsApi, signal: AbortSignal) {
  signal.throwIfAborted();
  let release!: () => void;
  const unavailable = new Promise<undefined>(resolve => { release = () => resolve(undefined); });
  const timer = setTimeout(release, ANDROID_TOKEN_TIMEOUT_MS);
  signal.addEventListener("abort", release, { once: true });
  try {
    return await Promise.race([api.getDevicePushTokenAsync(), unavailable]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", release);
  }
}

export type MobilePushControllerStatus =
  | "loading"
  | "disabled"
  | "waiting"
  | "syncing"
  | "registered"
  | "permission-denied"
  | "unsupported-platform"
  | "unsupported-node"
  | "error";

export type MobilePushControllerError = "storage" | "token" | "sync" | "retirement";

export interface MobilePushControllerState {
  readonly enabled: boolean;
  readonly backgroundMode?: AndroidBackgroundMode;
  readonly direct?: boolean;
  readonly previewEnabled?: boolean;
  readonly groupPreviewEnabled?: boolean;
  readonly saving: boolean;
  readonly status: MobilePushControllerStatus;
  readonly error?: MobilePushControllerError;
}

export interface MobilePushClientPort {
  readonly state: { readonly status: string; readonly activeProfileId?: string };
  subscribe(listener: () => void): () => void;
  mobilePushLifecycleScope(): MobilePushLifecycleScope;
  mobilePushAuthority(): MobilePushAuthority | undefined;
  captureMobilePushRetirementRoute(authority: MobilePushAuthority): MobilePushRetirementRoute;
  openAndroidNotificationInbox?(authority: MobilePushAuthority, registrationId: string, channelToken: string): AndroidNotificationInbox;
  getMobilePushCapability(authority: MobilePushAuthority, signal?: AbortSignal, direct?: boolean): Promise<{
    readonly supported: boolean;
    readonly unavailableReasonCode?: string;
  }>;
  registerMobilePush(authority: MobilePushAuthority, input: {
    readonly environment: MobilePushStoredEnvironment;
    readonly locale: MobilePushStoredLocale;
    readonly deviceToken: string;
    readonly ticket: MobilePushRevocationTicket;
    readonly previewEnabled?: boolean;
    readonly groupPreviewEnabled?: boolean;
  }, signal?: AbortSignal): Promise<{ readonly expiresAt: number }>;
  unregisterMobilePush(record: MobilePushStoredRegistration, signal?: AbortSignal): Promise<void>;
}

export interface MobilePushControllerOptions {
  readonly platform: string;
  readonly environment: MobilePushStoredEnvironment;
  readonly locale: MobilePushStoredLocale;
  readonly client: MobilePushClientPort;
  readonly deviceStore: MobilePushDeviceStore;
  readonly notifications: NativeNotificationsApi;
  readonly androidNotifications?: AndroidNotificationService;
  readonly prepareAndroidChannel?: (locale: MobilePushStoredLocale) => Promise<void>;
  readonly digest: (value: string) => Promise<string>;
  readonly registrationId: () => string | Promise<string>;
  readonly revocationSecret: () => string | Promise<string>;
  readonly now?: () => number;
}

type NotificationResponse = Parameters<
  Parameters<NativeNotificationsApi["addNotificationResponseReceivedListener"]>[0]
>[0];

/** Coordinates one device-private opt-in with one exact live Mobile authority.
 * Every registration ticket is durable before the token leaves the device, so
 * ambiguous replies can always be retired without replaying another profile. */
export class MobilePushController {
  readonly #client: MobilePushClientPort;
  readonly #deviceStore: MobilePushDeviceStore;
  readonly #digest: (value: string) => Promise<string>;
  readonly #environment: MobilePushStoredEnvironment;
  readonly #notifications: NativeNotificationsApi;
  readonly #now: () => number;
  readonly #platform: string;
  readonly #prepareAndroidChannel: MobilePushControllerOptions["prepareAndroidChannel"];
  readonly #supported: boolean;
  readonly #receiver?: AndroidNotificationReceiver;
  #backgroundMode?: AndroidBackgroundMode;
  #channelToken?: string;
  readonly #registrationId: () => string | Promise<string>;
  readonly #revocationSecret: () => string | Promise<string>;
  #activeController: AbortController | undefined;
  #enabled = false;
  #previewEnabled = false;
  #groupPreviewEnabled = false;
  #foreground = true;
  #interactive = true;
  #generation = 0;
  #androidSelection = 0;
  #hydrated = false;
  #serverConfirmationRequired = true;
  #lastAuthorityObservation = "";
  #listeners = new Set<() => void>();
  #locale: MobilePushStoredLocale;
  #offerIntent: ((intent: string) => boolean | void) | undefined;
  #pendingResponse: NotificationResponse | undefined;
  #removeClient: (() => void) | undefined;
  #responseSubscription: { remove(): void } | undefined;
  #started = false;
  #state: MobilePushControllerState;
  #tail: Promise<void> = Promise.resolve();
  #tokenSubscription: { remove(): void } | undefined;

  constructor(options: MobilePushControllerOptions) {
    this.#platform = options.platform;
    this.#environment = options.environment;
    this.#prepareAndroidChannel = options.prepareAndroidChannel;
    if (options.platform === "android" && options.androidNotifications) this.#receiver = new AndroidNotificationReceiver(options.androidNotifications);
    this.#supported = (options.platform === "ios" && (options.environment === "sandbox" || options.environment === "production"))
      || (options.platform === "android" && options.environment === "fcm" && options.prepareAndroidChannel !== undefined);
    this.#locale = options.locale;
    this.#client = options.client;
    this.#deviceStore = options.deviceStore;
    this.#notifications = options.notifications;
    this.#digest = options.digest;
    this.#registrationId = options.registrationId;
    this.#revocationSecret = options.revocationSecret;
    this.#now = options.now ?? Date.now;
    this.#state = Object.freeze({
      enabled: false,
      saving: false,
      status: this.#supported ? "loading" : "unsupported-platform"
    });
  }

  get snapshot(): MobilePushControllerState { return this.#state; }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async start(offerIntent: (intent: string) => boolean | void, foreground = true): Promise<void> {
    this.#offerIntent = offerIntent;
    if (this.#started) return;
    this.#started = true;
    this.#hydrated = false;
    this.#serverConfirmationRequired = true;
    this.#foreground = foreground;
    this.#interactive = foreground;
    this.#generation += 1;
    if (!this.#supported) {
      this.#publish({ enabled: false, saving: false, status: "unsupported-platform" });
      return;
    }
    this.#notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: false,
        shouldShowList: false,
        shouldPlaySound: false,
        shouldSetBadge: false
      })
    });
    this.#responseSubscription = this.#notifications.addNotificationResponseReceivedListener((response) => {
      this.#consumeResponse(response);
    });
    this.#tokenSubscription = this.#notifications.addPushTokenListener(() => {
      if (this.#enabled && this.#foreground) void this.reconcile();
    });
    this.#removeClient = this.#client.subscribe(() => this.#handleClientChange());
    if (this.#interactive) void this.#readLastResponse();
    try {
      const snapshot = await this.#deviceStore.hydrate();
      this.#backgroundMode = (await this.#receiver?.service.settings())?.mode;
      if (!this.#started) return;
      this.#hydrated = true;
      this.#enabled = snapshot.enabled;
      this.#previewEnabled = (this.#platform === "ios" || !!this.#receiver) && snapshot.previewEnabled;
      this.#groupPreviewEnabled = snapshot.groupPreviewEnabled;
      this.#publish({
        enabled: this.#enabled,
        saving: false,
        status: this.#enabled ? "waiting" : "disabled"
      });
      await this.reconcile();
    } catch {
      if (this.#started) {
        this.#enabled = false;
        this.#publish({ enabled: false, saving: false, status: "error", error: "storage" });
      }
    }
  }

  stop(): void {
    if (!this.#started) return;
    this.#started = false;
    this.#generation += 1;
    this.#activeController?.abort();
    this.#activeController = undefined;
    this.#receiver?.stop();
    this.#channelToken = undefined;
    this.#removeClient?.();
    this.#removeClient = undefined;
    this.#responseSubscription?.remove();
    this.#responseSubscription = undefined;
    this.#tokenSubscription?.remove();
    this.#tokenSubscription = undefined;
    this.#offerIntent = undefined;
    this.#pendingResponse = undefined;
  }

  setLocale(locale: MobilePushStoredLocale): void {
    if (this.#locale === locale) return;
    this.#locale = locale;
    if (this.#enabled && this.#started && this.#foreground) void this.reconcile();
  }

  handleAppStateChange(state: string): void {
    // `inactive` is a transient interaction fence on iOS, including the
    // permission sheet used by this controller. Only a real background event
    // retires registration work.
    if (state !== "active") this.#interactive = false;
    if (state === "background") {
      if (!this.#foreground) return;
      this.#foreground = false;
      this.#serverConfirmationRequired = true;
      this.#generation += 1;
      this.#activeController?.abort();
      this.#activeController = undefined;
      return;
    }
    if (state !== "active") return;
    if (this.#interactive && this.#foreground) return;
    const resumed = !this.#foreground;
    this.#foreground = true;
    this.#interactive = true;
    const pending = this.#pendingResponse;
    this.#pendingResponse = undefined;
    if (pending) this.#consumeResponse(pending);
    void this.#readLastResponse();
    if (resumed && this.#enabled) void this.reconcile();
  }

  setEnabled(enabled: boolean): Promise<void> {
    if (!enabled && this.#platform === "android") this.#cancelAndroidRefresh();
    return this.#enqueue(async () => {
      if (!this.#supported || !this.#hydrated) {
        if (!this.#supported) {
          this.#publish({ enabled: false, saving: false, status: "unsupported-platform" });
          return;
        }
        throw new Error("Notification settings are unavailable.");
      }
      if (enabled === this.#enabled) {
        await this.#reconcileNow();
        return;
      }
      this.#publish({ ...this.#state, saving: true, error: undefined });
      if (enabled) {
        await this.#prepareAndroidChannel?.(this.#locale);
        let permission = await this.#notifications.getPermissionsAsync();
        if (!permission.granted) permission = await this.#notifications.requestPermissionsAsync();
        if (!permission.granted) {
          this.#publish({ enabled: false, saving: false, status: "permission-denied" });
          return;
        }
        await this.#deviceStore.setEnabled(true);
        this.#enabled = true;
        this.#publish({ enabled: true, saving: true, status: "syncing" });
      } else {
        this.#receiver?.stop();
        this.#channelToken = undefined;
        await this.#deviceStore.setEnabled(false);
        this.#enabled = false;
        this.#generation += 1;
        this.#activeController?.abort();
        this.#activeController = undefined;
        this.#publish({ enabled: false, saving: true, status: "disabled" });
      }
      await this.#reconcileNow();
      this.#publish({ ...this.#state, enabled: this.#enabled, saving: false });
    }).catch((error) => {
      this.#publish({ enabled: this.#enabled, saving: false, status: "error", error: "storage" });
      throw error;
    });
  }

  reconcile(): Promise<void> {
    const selection = this.#androidSelection;
    return this.#enqueue(async () => {
      if (selection === this.#androidSelection) await this.#reconcileNow();
    });
  }

  // A passive refresh leaves the settings controls usable. Cancel both its
  // token wait and any queued refreshes before serializing the user's write.
  #cancelAndroidRefresh(): void {
    this.#androidSelection++;
    this.#activeController?.abort();
  }

  setBackgroundMode(mode: AndroidBackgroundMode) {
    if (this.#receiver && mode !== this.#backgroundMode) this.#cancelAndroidRefresh();
    return this.#enqueue(async () => {
      if (!this.#receiver || !this.#hydrated) throw new Error("Android notification connection is unavailable.");
      this.#publish({ ...this.#state, saving: true, error: undefined });
      try {
        await this.#receiver.service.setMode(mode);
        this.#backgroundMode = mode;
        this.#receiver.stop();
        this.#serverConfirmationRequired = true;
        await this.#reconcileNow();
      } finally { this.#publish({ ...this.#state, saving: false }); }
    });
  }

  setPreviewEnabled(enabled: boolean, source: "task" | "group" = "task"): Promise<void> {
    return this.#enqueue(async () => {
      if ((source === "task" && this.#platform !== "ios" && !this.#state.direct) || !this.#supported || !this.#hydrated || !this.#enabled) {
        throw new Error("Notification previews require enabled notifications on this phone.");
      }
      this.#publish({ ...this.#state, saving: true, error: undefined });
      try {
        if (source === "group" && this.#groupPreviewEnabled !== enabled) {
          await this.#deviceStore.setGroupPreviewEnabled(enabled);
          this.#groupPreviewEnabled = enabled;
        } else if (source === "task" && this.#previewEnabled !== enabled) {
          await this.#deviceStore.setPreviewEnabled(enabled);
          this.#previewEnabled = enabled;
        }
        await this.#reconcileNow();
      } catch (error) {
        this.#publish({ ...this.#state, status: "error", error: "storage" });
        throw error;
      } finally {
        this.#publish({ ...this.#state, saving: false });
      }
    });
  }

  #handleClientChange(): void {
    this.#receiver?.checkOwner();
    const scope = this.#client.mobilePushLifecycleScope();
    const authority = this.#client.mobilePushAuthority();
    const observation = `${scope.ready ? "1" : "0"}\u001f${scope.activeProfileId ?? ""}\u001f${authority?.key ?? ""}`;
    if (observation === this.#lastAuthorityObservation) return;
    this.#lastAuthorityObservation = observation;
    this.#serverConfirmationRequired = true;
    this.#generation += 1;
    this.#activeController?.abort();
    this.#activeController = undefined;
    if (this.#started && this.#foreground && this.#hydrated) void this.reconcile();
  }

  async #publishWithoutAuthority(): Promise<void> {
    // Stop listening is persisted by Android even while the paired node is
    // offline. The local radio must reflect it before a connection is restored.
    if (this.#enabled && this.#receiver) {
      const generation = this.#generation;
      const settings = await this.#receiver.service.settings().catch(() => undefined);
      if (!this.#started || !this.#foreground || generation !== this.#generation) return;
      if (!settings) {
        this.#publish({ enabled: true, saving: this.#state.saving, status: "error", error: "sync" });
        return;
      }
      this.#backgroundMode = settings.mode;
    }
    this.#publish({ enabled: this.#enabled, saving: this.#state.saving, status: this.#enabled ? "waiting" : "disabled" });
  }

  async #reconcileNow(): Promise<void> {
    if (!this.#started || !this.#foreground || !this.#hydrated || !this.#supported) return;
    const selection = this.#androidSelection;
    const scope = this.#client.mobilePushLifecycleScope();
    if (!scope.ready) return this.#publishWithoutAuthority();
    const authority = this.#client.mobilePushAuthority();
    const records = [...this.#deviceStore.snapshot.registrations];
    const retired = records.filter((record) => {
      if (!this.#enabled || scope.activeProfileId === undefined) return true;
      if (record.profileId !== scope.activeProfileId) return true;
      return authority !== undefined && !recordMatchesAuthority(record, authority);
    });
    let retirementFailed = false;
    for (const record of retired) {
      if (!await this.#retire(record)) retirementFailed = true;
    }
    if (selection !== this.#androidSelection) return;
    if (!this.#enabled) {
      this.#publish({
        enabled: false,
        saving: this.#state.saving,
        status: "disabled",
        ...(retirementFailed ? { error: "retirement" as const } : {})
      });
      return;
    }
    if (retirementFailed) {
      this.#publish({ enabled: true, saving: this.#state.saving, status: "error", error: "retirement" });
      return;
    }
    if (!authority) return this.#publishWithoutAuthority();

    const generation = ++this.#generation;
    const controller = new AbortController();
    this.#activeController?.abort();
    this.#activeController = controller;
    const current = (): boolean => this.#started && this.#foreground && this.#enabled
      && generation === this.#generation && !controller.signal.aborted
      && this.#client.mobilePushAuthority()?.key === authority.key;
    const timer = setTimeout(() => {
      if (current()) this.#publish({ enabled: true, saving: this.#state.saving, status: "error", error: "sync" });
      controller.abort();
    }, REGISTER_TIMEOUT_MS);
    this.#publish({ enabled: true, saving: this.#state.saving, status: "syncing" });
    try {
      const settings = await this.#receiver?.service.settings();
      if (!current()) return;
      this.#backgroundMode = settings?.mode;
      const auto = settings?.mode === "auto";
      let direct = settings?.mode === "on" || auto && (settings.automatic || !settings.fcm);
      // An explicit stop retires the direct channel even if Google never
      // returns a token or the replacement provider is unavailable.
      if (this.#platform === "android" && !direct && !auto) {
        this.#receiver?.stop();
        this.#channelToken = undefined;
        const previous = records.find(item => recordMatchesAuthority(item, authority));
        if (previous?.environment === "android_direct") {
          const retired = await this.#retire(previous);
          if (!current()) return;
          if (!retired) {
            this.#publish({ enabled: true, saving: this.#state.saving, status: "error", error: "retirement" });
            return;
          }
        }
      }
      const canPush = !direct && settings?.fcm !== false
        && (await this.#client.getMobilePushCapability(authority, controller.signal)).supported;
      if (!current()) return;
      if (!canPush && auto) direct = true;
      if (!canPush && !direct) {
        this.#publish({ enabled: true, saving: this.#state.saving, status: "unsupported-node" });
        return;
      }
      await this.#prepareAndroidChannel?.(this.#locale);
      if (!current()) return;
      const permission = await this.#notifications.getPermissionsAsync();
      if (!current()) return;
      if (!permission.granted) {
        this.#receiver?.stop();
        this.#publish({ enabled: true, saving: this.#state.saving, status: "permission-denied" });
        return;
      }
      let token: string | undefined;
      if (!direct) {
        try {
          const nativeToken = this.#platform === "android" ? await androidDeviceToken(this.#notifications, controller.signal)
            : await this.#notifications.getDevicePushTokenAsync();
          if (nativeToken?.type === this.#platform) token = normalizedToken(nativeToken.data);
        } catch (error) { if (!auto) throw error; }
        if (!token && auto) direct = true;
      }
      if (!current()) return;
      if (direct) {
        const supported = this.#receiver && this.#client.openAndroidNotificationInbox
          && (await this.#client.getMobilePushCapability(authority, controller.signal, true)).supported;
        if (!current()) return;
        if (!supported) {
          this.#publish({ enabled: true, saving: this.#state.saving, status: "unsupported-node" });
          return;
        }
        token = this.#channelToken ??= await this.#revocationSecret();
      } else {
        this.#receiver?.stop();
        this.#channelToken = undefined;
      }
      if (!current()) return;
      const environment = direct ? "android_direct" : this.#environment;
      const previewEnabled = (direct || this.#platform === "ios") && this.#previewEnabled;
      if (!token) {
        this.#publish({ enabled: true, saving: this.#state.saving, status: "error", error: "token" });
        return;
      }
      const tokenDigest = (await this.#digest(token)).toLocaleLowerCase("en-US");
      if (!current()) return;
      if (!/^[0-9a-f]{64}$/u.test(tokenDigest)) throw new Error("The notification token digest is invalid.");
      let record = this.#deviceStore.snapshot.registrations.find((item) => recordMatchesAuthority(item, authority));
      if (record && record.environment !== environment) {
        this.#receiver?.stop();
        if (!await this.#retire(record)) {
          this.#publish({ enabled: true, saving: this.#state.saving, status: "error", error: "retirement" });
          return;
        }
        if (!current()) return;
        record = undefined;
      }
      // A live node can remove a confirmed registration after a terminal provider response.
      if (!direct && !this.#serverConfirmationRequired && record?.confirmed && record.retirementRoute
        && record.locale === this.#locale
        && (record.previewEnabled === true) === previewEnabled
        && (record.groupPreviewEnabled === true) === this.#groupPreviewEnabled
        && record.tokenDigest === tokenDigest && record.expiresAt > this.#now() + RENEWAL_WINDOW_MS) {
        this.#publish({ enabled: true, saving: this.#state.saving, status: "registered" });
        return;
      }
      if (!record) {
        record = {
          profileId: authority.profileId,
          origin: authority.origin,
          serverId: authority.serverId,
          connectionId: authority.connectionId,
          deviceId: authority.deviceId,
          registrationId: await this.#registrationId(),
          secret: await this.#revocationSecret(),
          environment,
          locale: this.#locale,
          tokenDigest,
          confirmed: false,
          expiresAt: 0
        };
      } else {
        record = {
          ...record,
          environment,
          locale: this.#locale,
          tokenDigest,
          confirmed: false
        };
      }
      if (!current()) return;
      record = { ...record, previewEnabled, groupPreviewEnabled: this.#groupPreviewEnabled, retirementRoute: this.#client.captureMobilePushRetirementRoute(authority) };
      await this.#deviceStore.putRegistration(record);
      if (!current()) return;
      const result = await this.#client.registerMobilePush(authority, {
        environment,
        locale: this.#locale,
        deviceToken: token,
        previewEnabled, groupPreviewEnabled: this.#groupPreviewEnabled,
        ticket: ticketOf(record)
      }, controller.signal);
      if (!current()) return;
      const confirmed = { ...record, confirmed: true, expiresAt: result.expiresAt };
      await this.#deviceStore.putRegistration(confirmed);
      if (current() && direct) {
        const session = await this.#registrationId();
        if (!current()) return;
        const inbox = this.#client.openAndroidNotificationInbox!(authority, confirmed.registrationId, token);
        await this.#receiver!.start(session, inbox, this.#locale, reason => {
          this.#serverConfirmationRequired = true;
          if (reason === "revoked") {
            this.#generation += 1;
            this.#publish({ enabled: true, saving: this.#state.saving, status: "error", error: "sync" });
          } else if (this.#foreground) void this.reconcile();
        }, controller.signal);
      }
      if (current()) {
        this.#serverConfirmationRequired = false;
        this.#publish({ enabled: true, saving: this.#state.saving, status: "registered", ...(direct ? { direct } : {}) });
      }
    } catch {
      if (current()) this.#publish({ enabled: true, saving: this.#state.saving, status: "error", error: "sync" });
    } finally {
      clearTimeout(timer);
      if (this.#activeController === controller) this.#activeController = undefined;
    }
  }

  async #retire(record: MobilePushStoredRegistration): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RETIRE_TIMEOUT_MS);
    try {
      await this.#client.unregisterMobilePush(record, controller.signal);
      await this.#deviceStore.removeRegistration(record.serverId, record.registrationId);
      return true;
    } catch { return false; }
    finally { clearTimeout(timer); }
  }

  #consumeResponse(response: NotificationResponse): void {
    if (!this.#interactive) {
      this.#pendingResponse = response;
      return;
    }
    const intent = parseMobileNotificationResponseIntent(response);
    if (!intent) return;
    const key = mobileNotificationResponseKey(response, intent);
    if (consumedResponseKeys.has(key)) return;
    if (consumedResponseKeys.size >= CONSUMED_RESPONSE_LIMIT) {
      const oldest = consumedResponseKeys.values().next().value as string | undefined;
      if (oldest !== undefined) consumedResponseKeys.delete(oldest);
    }
    consumedResponseKeys.add(key);
    this.#offerIntent?.(intent);
    void this.#notifications.clearLastNotificationResponseAsync().catch(() => undefined);
  }

  async #readLastResponse(): Promise<void> {
    if (!this.#started || !this.#interactive || !this.#supported) return;
    try {
      const response = await this.#notifications.getLastNotificationResponseAsync();
      if (response) this.#consumeResponse(response);
    } catch { /* A later foreground transition retries the native last-response read. */ }
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.#tail.then(operation, operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  #publish(next: MobilePushControllerState): void {
    this.#state = Object.freeze({ ...next, ...(this.#backgroundMode ? { backgroundMode: this.#backgroundMode } : {}),
      ...(this.#supported ? { groupPreviewEnabled: this.#groupPreviewEnabled } : {}),
      ...(this.#platform === "ios" || next.direct ? { previewEnabled: this.#previewEnabled } : {}) });
    for (const listener of this.#listeners) listener();
  }
}

function recordMatchesAuthority(record: MobilePushStoredRegistration, authority: MobilePushAuthority): boolean {
  return record.profileId === authority.profileId && record.origin === authority.origin
    && record.serverId === authority.serverId && record.connectionId === authority.connectionId
    && record.deviceId === authority.deviceId
    && (record.retirementRoute === undefined
      || (record.retirementRoute.kind === "pinned" ? record.retirementRoute.endpointPublicKey : undefined) === authority.endpointPublicKey);
}

function ticketOf(record: MobilePushStoredRegistration): MobilePushRevocationTicket {
  return Object.freeze({
    serverId: record.serverId,
    registrationId: record.registrationId,
    secret: record.secret
  });
}

function normalizedToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const token = value.trim();
  return token.length >= 1 && token.length <= 512 && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(token)
    ? token : undefined;
}
