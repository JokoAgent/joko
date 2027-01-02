import { describe, expect, it, vi } from "vitest";

import type { MobilePushAuthority } from "./mobile-client";
import {
  MobilePushController,
  type MobilePushClientPort
} from "./mobile-push-controller";
import {
  MobilePushDeviceStore,
  mobilePushDeviceStoreTesting
} from "./mobile-push-device-store";
import type { NativeNotificationsApi } from "./native-notifications.types";

const granted = { status: "granted", granted: true, canAskAgain: true, expires: "never" } as const;
const denied = { status: "denied", granted: false, canAskAgain: true, expires: "never" } as const;

function authority(suffix = "1"): MobilePushAuthority {
  return {
    key: `profile-${suffix}\u001forigin-${suffix}\u001fserver-${suffix}\u001fconnection-${suffix}\u001fdevice-${suffix}\u001f7`,
    profileId: `profile-${suffix}`,
    origin: `https://node-${suffix}.example.test`,
    serverId: `server-${suffix}`,
    connectionId: `connection-${suffix}`,
    deviceId: `device-${suffix}`,
    deviceRevision: 7n,
    endpointPublicKey: `ed25519:${suffix.repeat(64)}`
  };
}

function clientFixture(initial = authority()) {
  let current: MobilePushAuthority | undefined = initial;
  let activeProfileId: string | undefined = initial.profileId;
  const listeners = new Set<() => void>();
  const registerMobilePush = vi.fn(async (owner: MobilePushAuthority, input: {
    ticket: { serverId: string; registrationId: string; secret: string };
    environment: "sandbox" | "production";
    locale: "en" | "zh-CN" | "zh-TW" | "ja" | "ko";
    deviceToken: string;
    previewEnabled?: boolean;
    groupPreviewEnabled?: boolean;
  }) => {
    void owner;
    void input;
    return { expiresAt: 30 * 24 * 60 * 60 * 1_000 };
  });
  const unregisterMobilePush = vi.fn<MobilePushClientPort["unregisterMobilePush"]>(async () => undefined);
  const getMobilePushCapability = vi.fn<MobilePushClientPort["getMobilePushCapability"]>(
    async () => ({ supported: true })
  );
  const client: MobilePushClientPort = {
    get state() { return { status: current ? "connected" : "unpaired", activeProfileId }; },
    subscribe(listener) {
      listeners.add(listener);
      listener();
      return () => listeners.delete(listener);
    },
    mobilePushLifecycleScope: () => ({ ready: true, ...(activeProfileId === undefined ? {} : { activeProfileId }) }),
    mobilePushAuthority: () => current,
    captureMobilePushRetirementRoute: (owner) => ({ kind: "pinned", endpointPublicKey: owner.endpointPublicKey! }),
    getMobilePushCapability,
    registerMobilePush,
    unregisterMobilePush
  };
  return {
    client,
    registerMobilePush,
    unregisterMobilePush,
    getMobilePushCapability,
    setAuthority(next: MobilePushAuthority | undefined, nextProfileId = next?.profileId) {
      current = next;
      activeProfileId = nextProfileId;
      for (const listener of listeners) listener();
    }
  };
}

function notificationsFixture(initialPermission: typeof granted | typeof denied = granted, platform = "ios") {
  let permission: typeof granted | typeof denied = initialPermission;
  let responseListener: ((response: never) => void) | undefined;
  let tokenListener: ((token: never) => void) | undefined;
  let lastResponse: unknown = null;
  let nativeToken = "private-native-token";
  let handler: { handleNotification(): Promise<Record<string, boolean>> } | undefined;
  const requestPermissionsAsync = vi.fn(async () => {
    permission = granted;
    return permission;
  });
  const getPermissionsAsync = vi.fn(async () => permission);
  const getDevicePushTokenAsync = vi.fn(async () => ({ type: platform, data: nativeToken }));
  const clearLastNotificationResponseAsync = vi.fn(async () => undefined);
  const getLastNotificationResponseAsync = vi.fn(async () => lastResponse);
  const api = {
    setNotificationHandler: (value: typeof handler) => { handler = value; },
    getPermissionsAsync,
    requestPermissionsAsync,
    getDevicePushTokenAsync,
    addPushTokenListener: (listener: (token: never) => void) => {
      tokenListener = listener;
      return { remove: () => { tokenListener = undefined; } };
    },
    addNotificationResponseReceivedListener: (listener: (response: never) => void) => {
      responseListener = listener;
      return { remove: () => { responseListener = undefined; } };
    },
    getLastNotificationResponseAsync,
    clearLastNotificationResponseAsync
  } as unknown as NativeNotificationsApi;
  return {
    api,
    requestPermissionsAsync,
    getPermissionsAsync,
    getDevicePushTokenAsync,
    getLastNotificationResponseAsync,
    clearLastNotificationResponseAsync,
    handler: () => handler,
    setLastResponse(value: unknown) { lastResponse = value; },
    emitResponse(value: unknown) { responseListener?.(value as never); },
    emitToken() {
      nativeToken = "rotated-native-token";
      tokenListener?.({ type: platform, data: nativeToken } as never);
    }
  };
}

function deviceStoreFixture(
  enabled = false,
  plain = new Map<string, string>(enabled ? [[mobilePushDeviceStoreTesting.enabledKey, "1"]] : []),
  secure = new Map<string, string>()
) {
  const store = new MobilePushDeviceStore({
    getItem: async (key) => plain.get(key) ?? null,
    setItem: async (key, value) => { plain.set(key, value); }
  }, {
    isAvailable: async () => true,
    getItem: async (key) => secure.get(key) ?? null,
    setItem: async (key, value) => { secure.set(key, value); }
  });
  return { store, plain, secure };
}

function controllerFixture(options: {
  enabled?: boolean;
  permission?: typeof granted | typeof denied;
  platform?: string;
  androidNotifications?: import("./android-notification-receiver").AndroidNotificationService;
  prepareAndroidChannel?: (locale: string) => Promise<void>;
  owner?: MobilePushAuthority;
  persisted?: { plain: Map<string, string>; secure: Map<string, string> };
} = {}) {
  const client = clientFixture(options.owner);
  const notifications = notificationsFixture(options.permission, options.platform);
  const storage = deviceStoreFixture(options.enabled, options.persisted?.plain, options.persisted?.secure);
  let sequence = 0;
  const controller = new MobilePushController({
    platform: options.platform ?? "ios",
    ...(options.androidNotifications ? { androidNotifications: options.androidNotifications } : {}),
    environment: options.platform === "android" ? "fcm" : "sandbox",
    ...(options.prepareAndroidChannel === undefined ? {} : { prepareAndroidChannel: options.prepareAndroidChannel }),
    locale: "en",
    client: client.client,
    deviceStore: storage.store,
    notifications: notifications.api,
    digest: async (value) => (value === "rotated-native-token" ? "b" : "a").repeat(64),
    registrationId: () => `registration-${++sequence}`,
    revocationSecret: () => "s".repeat(43),
    now: () => 1_000
  });
  return { controller, client, notifications, storage };
}

describe("MobilePushController", () => {
  it("defaults off and requests system permission only after explicit enable", async () => {
    const fixture = controllerFixture({ permission: denied });
    await fixture.controller.start(() => true);
    expect(fixture.controller.snapshot).toMatchObject({ enabled: false, status: "disabled" });
    expect(fixture.notifications.getPermissionsAsync).not.toHaveBeenCalled();
    expect(fixture.notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(fixture.client.registerMobilePush).not.toHaveBeenCalled();

    let secureAtDispatch = "";
    fixture.client.registerMobilePush.mockImplementationOnce(async (_owner, input) => {
      secureAtDispatch = fixture.storage.secure.get(mobilePushDeviceStoreTesting.registrationsKey) ?? "";
      throw new Error("response outcome unknown");
    });
    await fixture.controller.setEnabled(true);
    expect(fixture.notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(secureAtDispatch).toContain("registration-1");
    expect(secureAtDispatch).toContain("\"confirmed\":false");
    expect(secureAtDispatch).not.toContain("private-native-token");
    expect(fixture.controller.snapshot).toMatchObject({ enabled: true, status: "error", error: "sync" });

    fixture.client.registerMobilePush.mockImplementation(async () => ({
      expiresAt: 30 * 24 * 60 * 60 * 1_000
    }));
    await fixture.controller.reconcile();
    expect(fixture.controller.snapshot.status).toBe("registered");
    const confirmed = fixture.storage.secure.get(mobilePushDeviceStoreTesting.registrationsKey) ?? "";
    expect(confirmed).toContain("\"confirmed\":true");

    await fixture.controller.setEnabled(false);
    expect(fixture.client.unregisterMobilePush).toHaveBeenCalledWith(
      expect.objectContaining({ origin: "https://node-1.example.test",
        serverId: "server-1", registrationId: "registration-1", secret: "s".repeat(43),
        retirementRoute: { kind: "pinned", endpointPublicKey: authority().endpointPublicKey } }),
      expect.any(AbortSignal)
    );
    expect(fixture.storage.secure.get(mobilePushDeviceStoreTesting.registrationsKey)).toContain("\"registrations\":[]");
  });

  it("compensates an enabled preference at startup without requesting permission again", async () => {
    const fixture = controllerFixture({ enabled: true, permission: granted });
    await fixture.controller.start(() => true);
    expect(fixture.notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(fixture.client.registerMobilePush).toHaveBeenCalledTimes(1);
    expect(fixture.controller.snapshot.status).toBe("registered");
  });

  it("keeps group preview permission independent through restart, a lost revocation receipt and retry", async () => {
    const f = controllerFixture({ enabled: true });
    await f.controller.start(() => true);
    const original = f.client.registerMobilePush.mock.calls[0]![1];
    expect(original).toMatchObject({ previewEnabled: false, groupPreviewEnabled: false });
    await f.controller.setPreviewEnabled(true, "group");
    expect(f.client.registerMobilePush.mock.calls[1]![1]).toEqual({ ...original, groupPreviewEnabled: true });
    f.controller.stop();
    const next = controllerFixture({ persisted: f.storage });
    await next.controller.start(() => true);
    expect(next.controller.snapshot).toMatchObject({ groupPreviewEnabled: true, previewEnabled: false });
    next.client.registerMobilePush.mockRejectedValueOnce(new Error("reply lost"));
    await next.controller.setPreviewEnabled(false, "group");
    expect(next.controller.snapshot).toMatchObject({ groupPreviewEnabled: false, status: "error" });
    await next.controller.reconcile();
    expect(next.client.registerMobilePush.mock.calls.slice(1).map(([, input]) => input)).toEqual([original, original]);
    expect(next.storage.store.snapshot.registrations[0]).toMatchObject({ groupPreviewEnabled: false, confirmed: true });
    next.controller.stop();
  });

  it("syncs the explicit preview preference on the original registration and restores it after reopening", async () => {
    const fixture = controllerFixture({ enabled: true });
    await fixture.controller.start(() => true);
    const initial = fixture.client.registerMobilePush.mock.calls[0]![1];
    expect(initial.previewEnabled).toBe(false);
    await fixture.controller.setPreviewEnabled(true);
    expect(fixture.client.registerMobilePush.mock.calls[1]![1]).toEqual({ ...initial, previewEnabled: true });
    expect(fixture.storage.store.snapshot.registrations[0]).toMatchObject({ previewEnabled: true, confirmed: true });
    fixture.controller.stop();

    const reopened = controllerFixture({ persisted: fixture.storage });
    await reopened.controller.start(() => true);
    expect(reopened.controller.snapshot).toMatchObject({ previewEnabled: true, status: "registered" });
    expect(reopened.client.registerMobilePush.mock.calls[0]![1]).toEqual({ ...initial, previewEnabled: true });
    reopened.client.registerMobilePush.mockRejectedValueOnce(new Error("registration reply lost"));
    await reopened.controller.setPreviewEnabled(false);
    expect(reopened.controller.snapshot).toMatchObject({ previewEnabled: false, status: "error", error: "sync" });
    await reopened.controller.reconcile();
    expect(reopened.client.registerMobilePush.mock.calls.slice(1).map(([, input]) => input)).toEqual([initial, initial]);
    expect(reopened.storage.store.snapshot.registrations[0]).toMatchObject({ previewEnabled: false, confirmed: true });
    reopened.controller.stop();
  });

  it.each(["foreground resume", "reconnect"] as const)("repairs a removed server registration after %s with its original ticket", async (entry) => {
    const fixture = controllerFixture({ enabled: true });
    let serverRegistration: string | undefined;
    fixture.client.registerMobilePush.mockImplementation(async (_owner, { ticket }) => {
      serverRegistration = ticket.registrationId;
      return { expiresAt: 30 * 24 * 60 * 60 * 1_000 };
    });
    await fixture.controller.start(() => true);
    const original = fixture.client.registerMobilePush.mock.calls[0]![1];
    expect(serverRegistration).toBe(original.ticket.registrationId);
    expect(fixture.storage.store.snapshot.registrations[0]?.confirmed).toBe(true);
    serverRegistration = undefined;
    if (entry === "foreground resume") {
      fixture.controller.handleAppStateChange("background");
      fixture.controller.handleAppStateChange("active");
    } else {
      fixture.client.setAuthority(undefined, "profile-1");
      await fixture.controller.reconcile();
      expect(fixture.controller.snapshot.status).toBe("waiting");
      fixture.client.setAuthority(authority());
    }
    await fixture.controller.reconcile();
    expect(fixture.client.registerMobilePush).toHaveBeenCalledTimes(2);
    expect(fixture.client.registerMobilePush.mock.calls[1]?.[1]).toEqual(original);
    expect(serverRegistration).toBe(original.ticket.registrationId);
    expect(fixture.controller.snapshot.status).toBe("registered");
    expect(fixture.client.unregisterMobilePush).not.toHaveBeenCalled();
    fixture.controller.stop();
  });

  it("keeps a cold background start suspended until the first active state", async () => {
    const fixture = controllerFixture({ enabled: true, permission: granted });
    const offered = vi.fn(() => true);
    const intent = "joko://task/session-cold";
    fixture.notifications.setLastResponse({
      notification: { request: { identifier: "push-cold", content: { data: { intent } }, trigger: {} } }
    });
    await fixture.controller.start(offered, false);
    expect(fixture.controller.snapshot).toMatchObject({ enabled: true, status: "waiting" });
    expect(fixture.notifications.getPermissionsAsync).not.toHaveBeenCalled();
    expect(fixture.notifications.getLastNotificationResponseAsync).not.toHaveBeenCalled();
    expect(fixture.client.registerMobilePush).not.toHaveBeenCalled();
    expect(offered).not.toHaveBeenCalled();

    fixture.controller.handleAppStateChange("active");
    await vi.waitFor(() => expect(fixture.client.registerMobilePush).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(offered).toHaveBeenCalledWith(intent));
    expect(fixture.controller.snapshot.status).toBe("registered");
  });

  it("keeps registration work across inactive jitter but aborts it on a real background", async () => {
    const fixture = controllerFixture({ enabled: true, permission: granted });
    let finish!: (value: { supported: boolean }) => void;
    fixture.client.getMobilePushCapability.mockImplementationOnce((_owner, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      return new Promise((resolve) => { finish = resolve; });
    });
    const starting = fixture.controller.start(() => true);
    await vi.waitFor(() => expect(fixture.client.getMobilePushCapability).toHaveBeenCalledOnce());
    const signal = fixture.client.getMobilePushCapability.mock.calls[0]?.[1];

    fixture.controller.handleAppStateChange("inactive");
    expect(signal?.aborted).toBe(false);
    fixture.controller.handleAppStateChange("active");
    expect(signal?.aborted).toBe(false);
    fixture.controller.handleAppStateChange("background");
    expect(signal?.aborted).toBe(true);
    finish({ supported: true });
    await starting;
  });

  it("blocks a new profile until the exact old registration is retired", async () => {
    const fixture = controllerFixture({ enabled: true });
    await fixture.controller.start(() => true);
    expect(fixture.client.registerMobilePush).toHaveBeenCalledTimes(1);
    fixture.client.unregisterMobilePush.mockRejectedValue(new Error("offline"));
    fixture.client.setAuthority(authority("2"));
    await fixture.controller.reconcile();
    expect(fixture.client.registerMobilePush).toHaveBeenCalledTimes(1);
    expect(fixture.controller.snapshot).toMatchObject({ status: "error", error: "retirement" });

    fixture.client.unregisterMobilePush.mockResolvedValue(undefined);
    await fixture.controller.reconcile();
    expect(fixture.client.unregisterMobilePush).toHaveBeenLastCalledWith(
      expect.objectContaining({ origin: "https://node-1.example.test", serverId: "server-1", registrationId: "registration-1" }),
      expect.any(AbortSignal)
    );
    expect(fixture.client.registerMobilePush).toHaveBeenCalledTimes(2);
    expect(fixture.client.registerMobilePush.mock.calls[1]?.[0]).toMatchObject({ profileId: "profile-2" });
    expect(fixture.controller.snapshot.status).toBe("registered");
  });

  it("rehydrates a forgotten profile's retirement route before registering the next node", async () => {
    const original = controllerFixture({ enabled: true });
    await original.controller.start(() => true);
    const [receipt] = original.storage.store.snapshot.registrations;
    expect(receipt?.retirementRoute).toEqual({ kind: "pinned", endpointPublicKey: authority().endpointPublicKey });
    original.client.unregisterMobilePush.mockRejectedValue(new Error("original node offline"));
    original.client.setAuthority(undefined);
    await original.controller.reconcile();
    expect(original.controller.snapshot).toMatchObject({ status: "error", error: "retirement" });
    expect(original.storage.store.snapshot.registrations).toEqual([receipt]);
    original.controller.stop();

    const next = controllerFixture({ owner: authority("2"), persisted: original.storage });
    await next.controller.start(() => true);
    expect(next.client.unregisterMobilePush).toHaveBeenCalledExactlyOnceWith(receipt, expect.any(AbortSignal));
    expect(next.client.unregisterMobilePush.mock.invocationCallOrder[0]).toBeLessThan(next.client.registerMobilePush.mock.invocationCallOrder[0]!);
    expect(next.storage.store.snapshot.registrations).toMatchObject([{ serverId: "server-2" }]);
    expect(next.controller.snapshot.status).toBe("registered");
    next.controller.stop();
  });

  it("re-registers a rotated APNs token with the same precommitted ticket", async () => {
    const fixture = controllerFixture({ enabled: true });
    await fixture.controller.start(() => true);
    const firstTicket = fixture.client.registerMobilePush.mock.calls[0]?.[1].ticket;
    fixture.notifications.emitToken();
    await fixture.controller.reconcile();
    expect(fixture.client.registerMobilePush).toHaveBeenCalledTimes(2);
    expect(fixture.client.registerMobilePush.mock.calls[1]?.[1].ticket).toEqual(firstTicket);
    expect(fixture.client.registerMobilePush.mock.calls[1]?.[1].deviceToken).toBe("rotated-native-token");
  });

  it("suppresses foreground presentation and routes cold/warm responses through one validated callback", async () => {
    const fixture = controllerFixture();
    const intent = "joko://task/session-1?message=message-1&event=event-1";
    const response = {
      notification: { request: { identifier: "push-response-unique", content: { data: { intent } }, trigger: {} } }
    };
    fixture.notifications.setLastResponse(response);
    const offered = vi.fn(() => true);
    await fixture.controller.start(offered);
    await vi.waitFor(() => expect(offered).toHaveBeenCalledWith(intent));
    fixture.notifications.emitResponse(response);
    expect(offered).toHaveBeenCalledTimes(1);
    expect(fixture.notifications.clearLastNotificationResponseAsync).toHaveBeenCalled();
    expect(await fixture.notifications.handler()!.handleNotification()).toEqual({
      shouldShowBanner: false,
      shouldShowList: false,
      shouldPlaySound: false,
      shouldSetBadge: false
    });
  });

  it("holds native permission and registration when the Android build lacks Firebase configuration", async () => {
    const fixture = controllerFixture({ platform: "android" });
    await fixture.controller.start(() => true);
    expect(fixture.controller.snapshot).toEqual({ enabled: false, saving: false, status: "unsupported-platform" });
    expect(fixture.notifications.getPermissionsAsync).not.toHaveBeenCalled();
    expect(fixture.client.getMobilePushCapability).not.toHaveBeenCalled();
  });

  it.each(["auto", "off"] as const)("bounds an unreachable Google token in %s mode and ignores its late completion", async choice => {
    let mode: import("./android-notification-receiver").AndroidBackgroundMode = choice === "off" ? "on" : "auto";
    const start = vi.fn(async () => {});
    const f = controllerFixture({ platform: "android", prepareAndroidChannel: async () => {}, androidNotifications: {
      settings: async () => ({ mode, automatic: false, fcm: true }), setMode: async next => { mode = next; },
      start, stop: vi.fn(), permitted: async () => true, show: async () => {}, dismiss: async () => {}
    } });
    f.client.client.openAndroidNotificationInbox = owner => ({
      serverId: owner.serverId, current: () => true, prepare: async () => {}, read: async () => undefined
    });
    await f.controller.start(() => true);
    if (choice === "off") await f.controller.setEnabled(true);
    const stale = Promise.withResolvers<{ type: string; data: string }>();
    f.notifications.getDevicePushTokenAsync.mockReturnValueOnce(stale.promise);
    vi.useFakeTimers();
    try {
      const request = choice === "off" ? f.controller.setBackgroundMode("off") : f.controller.setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.notifications.getDevicePushTokenAsync).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(7_999);
      expect(f.controller.snapshot).toMatchObject({ status: "syncing", saving: true });
      expect(start).toHaveBeenCalledTimes(choice === "off" ? 1 : 0);
      expect(f.client.unregisterMobilePush).toHaveBeenCalledTimes(choice === "off" ? 1 : 0);
      await vi.advanceTimersByTimeAsync(1);
      await request;
      expect(f.controller.snapshot).toMatchObject(choice === "auto"
        ? { status: "registered", direct: true, saving: false, backgroundMode: "auto" }
        : { status: "error", error: "token", saving: false, backgroundMode: "off" });
      expect(start).toHaveBeenCalledTimes(1);
      expect(f.client.registerMobilePush).toHaveBeenCalledTimes(1);
      expect(f.client.registerMobilePush.mock.calls[0]![1]).toMatchObject({ environment: "android_direct" });
      await f.controller.reconcile();
      expect(f.controller.snapshot).toMatchObject({ status: "registered", backgroundMode: choice });
      expect(f.controller.snapshot.direct).toBeUndefined();
      expect(f.notifications.getDevicePushTokenAsync).toHaveBeenCalledTimes(2);
      expect(f.client.unregisterMobilePush).toHaveBeenCalledTimes(1);
      expect(f.client.registerMobilePush.mock.calls[1]![1]).toMatchObject({ environment: "fcm", deviceToken: "private-native-token" });
      stale.resolve({ type: "android", data: "late-native-token" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.client.registerMobilePush).toHaveBeenCalledTimes(2);
      expect(f.controller.snapshot.status).toBe("registered");
      expect(vi.getTimerCount()).toBe(0);
    } finally { f.controller.stop(); vi.useRealTimers(); }
  });

  it.each(["on", "off", "disabled"] as const)("applies %s during an Android token refresh before the stale request can start a listener", async choice => {
    let mode: import("./android-notification-receiver").AndroidBackgroundMode = "auto";
    const start = vi.fn(async () => {});
    const f = controllerFixture({ enabled: true, platform: "android", prepareAndroidChannel: async () => {}, androidNotifications: {
      settings: async () => ({ mode, automatic: false, fcm: true }), setMode: async next => { mode = next; },
      start, stop: vi.fn(), permitted: async () => true, show: async () => {}, dismiss: async () => {}
    } });
    f.client.client.openAndroidNotificationInbox = owner => ({
      serverId: owner.serverId, current: () => true, prepare: async () => {}, read: async () => undefined
    });
    const stale = Promise.withResolvers<{ type: string; data: string }>();
    f.notifications.getDevicePushTokenAsync.mockReturnValueOnce(stale.promise);
    vi.useFakeTimers();
    try {
      const refreshing = f.controller.start(() => true);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.controller.snapshot).toMatchObject({ saving: false, status: "syncing", backgroundMode: "auto" });
      expect(f.notifications.getDevicePushTokenAsync).toHaveBeenCalledTimes(1);
      const queued = f.controller.reconcile();
      const changed = choice === "disabled" ? f.controller.setEnabled(false) : f.controller.setBackgroundMode(choice);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.controller.snapshot).toMatchObject(choice === "disabled"
        ? { enabled: false, status: "disabled" } : { enabled: true, backgroundMode: choice, status: "registered" });
      await Promise.all([refreshing, queued, changed]);
      stale.resolve({ type: "android", data: "late-native-token" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.notifications.getDevicePushTokenAsync).toHaveBeenCalledTimes(choice === "off" ? 2 : 1);
      expect(start).toHaveBeenCalledTimes(choice === "on" ? 1 : 0);
      expect(f.client.registerMobilePush.mock.calls.map(call => call[1].environment))
        .toEqual(choice === "disabled" ? [] : [choice === "on" ? "android_direct" : "fcm"]);
      if (choice === "off") expect(f.client.registerMobilePush.mock.calls[0]![1].deviceToken).toBe("private-native-token");
      expect(vi.getTimerCount()).toBe(0);
    } finally { f.controller.stop(); vi.useRealTimers(); }
  });

  it("releases the Android token wait on background without starting a direct listener for the retired request", async () => {
    const start = vi.fn(async () => {});
    const f = controllerFixture({ platform: "android", prepareAndroidChannel: async () => {}, androidNotifications: {
      settings: async () => ({ mode: "auto", automatic: false, fcm: true }), setMode: vi.fn(),
      start, stop: vi.fn(), permitted: async () => true, show: async () => {}, dismiss: async () => {}
    } });
    const stale = Promise.withResolvers<{ type: string; data: string }>();
    f.notifications.getDevicePushTokenAsync.mockReturnValueOnce(stale.promise);
    await f.controller.start(() => true);
    const enable = f.controller.setEnabled(true);
    await vi.waitFor(() => expect(f.notifications.getDevicePushTokenAsync).toHaveBeenCalledTimes(1));
    f.controller.handleAppStateChange("background");
    await enable;
    expect(f.client.registerMobilePush).not.toHaveBeenCalled();
    f.controller.handleAppStateChange("active");
    await vi.waitFor(() => expect(f.controller.snapshot.status).toBe("registered"));
    stale.resolve({ type: "android", data: "late-native-token" });
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    expect(f.client.registerMobilePush).toHaveBeenCalledTimes(1);
    expect(f.client.registerMobilePush.mock.calls[0]![1]).toMatchObject({ environment: "fcm", deviceToken: "private-native-token" });
    f.controller.stop();
  });

  it.each([true, false])("reads the notification shade stop while offline and keeps it across reconnection (scope ready %s)", async ready => {
    let mode: "auto" | "off" = "auto";
    let pause!: () => void;
    const start = vi.fn(async (_session: string, _locale: string, _tick: () => Promise<void>, paused: () => void) => { pause = paused; });
    const stop = vi.fn();
    const f = controllerFixture({ platform: "android", enabled: true, prepareAndroidChannel: async () => {}, androidNotifications: {
      settings: async () => ({ mode, automatic: true, fcm: false }), setMode: vi.fn(), start, stop,
      permitted: async () => true, show: async () => {}, dismiss: async () => {}
    } });
    f.client.client.openAndroidNotificationInbox = owner => ({
      serverId: owner.serverId, current: () => true, prepare: async () => {}, read: async () => undefined
    });
    await f.controller.start(() => true);
    expect(f.controller.snapshot).toMatchObject({ status: "registered", direct: true, backgroundMode: "auto" });
    f.controller.handleAppStateChange("background");
    mode = "off";
    pause();
    expect(stop).toHaveBeenCalledExactlyOnceWith(start.mock.calls[0]![0]);
    const scope = vi.spyOn(f.client.client, "mobilePushLifecycleScope").mockReturnValue({ ready, activeProfileId: authority().profileId });
    f.client.setAuthority(undefined, authority().profileId);
    f.controller.handleAppStateChange("active");
    await f.controller.reconcile();
    expect(f.controller.snapshot).toMatchObject({ enabled: true, status: "waiting", backgroundMode: "off" });
    expect(f.controller.snapshot.direct).toBeUndefined();
    expect(f.client.unregisterMobilePush).not.toHaveBeenCalled();
    scope.mockRestore();
    f.client.setAuthority(authority());
    await f.controller.reconcile();
    expect(f.controller.snapshot).toMatchObject({ enabled: true, backgroundMode: "off", status: "unsupported-node" });
    expect(f.client.unregisterMobilePush).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ environment: "android_direct" }), expect.anything());
    expect(f.client.registerMobilePush).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    f.controller.stop();
  });

  it.each(["auto", "on"] as const)("uses the %s Android connection without Google push and retires it before FCM takes over", async initial => {
    let mode: import("./android-notification-receiver").AndroidBackgroundMode = initial;
    let google = false;
    const start = vi.fn(async () => {}), stop = vi.fn(), read = vi.fn(async () => undefined);
    const f = controllerFixture({ platform: "android", prepareAndroidChannel: async () => {}, androidNotifications: {
      settings: async () => ({ mode, automatic: false, fcm: google }),
      setMode: async next => { mode = next; }, start, stop, permitted: async () => true, show: async () => {}, dismiss: async () => {}
    } });
    f.client.client.openAndroidNotificationInbox = owner => ({ serverId: owner.serverId, current: () => true, prepare: async () => {}, read });
    await f.controller.start(() => true);
    expect(start).not.toHaveBeenCalled();
    expect(f.notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    await f.controller.setEnabled(true);
    expect(f.controller.snapshot).toMatchObject({ status: "registered", direct: true, backgroundMode: initial });
    expect(f.notifications.getDevicePushTokenAsync).not.toHaveBeenCalled();
    expect(f.client.registerMobilePush).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      environment: "android_direct", groupPreviewEnabled: false, previewEnabled: false
    }), expect.anything());
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await f.controller.setPreviewEnabled(true);
    expect(f.client.registerMobilePush.mock.calls.at(-1)![1]).toMatchObject({ environment: "android_direct", previewEnabled: true });
    google = true;
    await f.controller.setBackgroundMode("off");
    expect(stop).toHaveBeenCalled();
    expect(f.client.unregisterMobilePush).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ environment: "android_direct" }), expect.anything());
    expect(f.client.registerMobilePush.mock.calls.at(-1)![1]).toMatchObject({ environment: "fcm", previewEnabled: false });
    expect(f.controller.snapshot).toMatchObject({ status: "registered", backgroundMode: "off" });
    expect(f.controller.snapshot.direct).toBeUndefined();
    await f.controller.setEnabled(false);
    f.controller.stop();
  });

  it("registers the Android token after permission and routes a native push tap for the original task", async () => {
    const prepareAndroidChannel = vi.fn(async (_locale: string) => undefined);
    const fixture = controllerFixture({ platform: "android", permission: denied, prepareAndroidChannel });
    const offer = vi.fn(() => true);
    await fixture.controller.start(offer);
    expect(prepareAndroidChannel).not.toHaveBeenCalled();
    await fixture.controller.setEnabled(true);
    expect(prepareAndroidChannel.mock.invocationCallOrder[0]).toBeLessThan(fixture.notifications.requestPermissionsAsync.mock.invocationCallOrder[0]!);
    expect(fixture.client.registerMobilePush).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      environment: "fcm", deviceToken: "private-native-token"
    }), expect.any(AbortSignal));
    await fixture.controller.setPreviewEnabled(true, "group");
    expect(fixture.client.registerMobilePush).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      environment: "fcm", previewEnabled: false, groupPreviewEnabled: true
    }), expect.any(AbortSignal));
    const intent = "joko://task/original-fcm-task?server=server-1";
    fixture.notifications.emitResponse({ notification: { request: { identifier: "fcm-original",
      trigger: { type: "push", remoteMessage: { data: { intent } } } } } });
    expect(offer).toHaveBeenCalledExactlyOnceWith(intent);
    await fixture.controller.setEnabled(false);
    expect(fixture.client.unregisterMobilePush).toHaveBeenCalledWith(expect.objectContaining({ environment: "fcm" }), expect.any(AbortSignal));
  });
});
