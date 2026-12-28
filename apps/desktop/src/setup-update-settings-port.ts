import { createHash } from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import { decodeRendererPreferences, desktopAppearanceSetupPatch, DevicePeerDesktopSetupSettingsResultSchema, encodeRendererPreferences,
  SetupDesktopAppearanceSettingSchema, SetupRendererPreferencesSchema } from "@joko/contracts";
import type { DevicePeerDesktopSetupPort } from "@joko/device-peer";
import type { DesktopManagedOrchestratorConnection, DesktopUpdateAutoRelaunchSettings } from "./channels.js";
import type { DesktopUpdateAutoSettingsStore } from "./update-auto-settings.js";
import type { ScreenshotTranslationStore } from "./screenshot-translation-store.js";
import type { DesktopMenuBar } from "./menu-bar.js";
import type { DesktopKeepAwakeSettingsCoordinator } from "./keep-awake-settings-coordinator.js";
import type { createDesktopWindowSetupPort } from "./setup-window-behavior-port.js";
import type { DesktopSetupAppearanceHost } from "./setup-appearance-host.js";
import { desktopSetupKey } from "./desktop-setup-files.js";
import type { DesktopUpdateChannelSettingsState, DesktopUpdateChannelSettingsStore } from "./update-channel-settings.js";

export function createDesktopSetupUpdatePort(options: {
  connection: Pick<DesktopManagedOrchestratorConnection, "serverId" | "deviceId">;
  current: () => boolean;
  auto: () => DesktopUpdateAutoSettingsStore;
  channel: () => DesktopUpdateChannelSettingsStore;
  keepAwake?: () => Pick<DesktopKeepAwakeSettingsCoordinator, "readPortable" | "applySetup">;
  translations?: Pick<ScreenshotTranslationStore, "read" | "applySetup">;
  remoteDesktopEnabled?: () => boolean | undefined;
  menu?: () => Pick<DesktopMenuBar, "state" | "readSetup" | "applySetup"> | undefined;
  window?: ReturnType<typeof createDesktopWindowSetupPort>;
  appearance?: Pick<DesktopSetupAppearanceHost, "read" | "apply"> & Partial<Pick<DesktopSetupAppearanceHost, "readPreferences" | "applyPreferences">>;
  notifyAuto: (value: DesktopUpdateAutoRelaunchSettings) => void;
  notifyChannel: (value: DesktopUpdateChannelSettingsState) => void;
}): DevicePeerDesktopSetupPort {
  const { deviceId, serverId } = options.connection;
  const fence = (check: () => void) => {
    check();
    if (!options.current()) throw new Error("The managed Desktop settings owner changed.");
  };
  return {
    async read(check) {
      fence(check);
      const menu = options.menu?.(), supported = menu?.state().available === true;
      const [auto, channel, menubar, window, appearance, preferences, keepAwake, translation] = await Promise.all([options.auto().readPortable(), options.channel().readPortable(),
        supported ? menu.readSetup(deviceId) : undefined, options.window?.read(deviceId), options.appearance?.read(() => fence(check)),
        options.appearance?.readPreferences?.(() => fence(check)), options.keepAwake?.().readPortable(),
        options.translations?.read().catch(() => undefined)]);
      const remoteDesktopEnabled = options.remoteDesktopEnabled?.();
      fence(check);
      const platform = process.platform;
      const appShortcuts = platform === "win32" || platform === "darwin" || platform === "linux"
        ? { platform, entries: preferences?.values.appShortcuts?.entries ?? [] } as const : undefined;
      if (preferences?.values.appShortcuts && preferences.values.appShortcuts.platform !== platform) throw new Error("Shortcut platform changed.");
      return create(DevicePeerDesktopSetupSettingsResultSchema, {
        ...(auto ? { autoUpdate: { ownerDeviceId: deviceId, ...auto } } : {}),
        ...(channel ? { updateChannel: { ownerDeviceId: deviceId, ...channel } } : {}),
        menubar, windowBehavior: window?.windowBehavior,
        appearance: appearance && { ownerDeviceId: deviceId, clientStoreId: appearance.clientStoreId, ...appearance.values },
        rendererPreferences: preferences && { ownerDeviceId: deviceId, clientStoreId: preferences.clientStoreId,
          ...encodeRendererPreferences({ ...preferences.values, ...(appShortcuts && { appShortcuts }) }) },
        keepAwake: keepAwake && { ownerDeviceId: deviceId, ...keepAwake },
        screenshotTranslation: translation && { ownerDeviceId: deviceId, targetLanguage: translation === "ui" ? undefined : translation },
        remoteDesktopEnabled,
        partial: supported && !menubar || window?.partial === true || Boolean(options.appearance && !appearance
          || options.appearance?.readPreferences && !preferences || options.keepAwake && !keepAwake || options.translations && !translation)
      });
    },
    async apply(action, controllerDeviceId, check) {
      const current = () => fence(check);
      current();
      if (action.ownerDeviceId !== deviceId || !action.group.case) throw new Error("The selected Desktop settings owner changed.");
      const scope = [serverId, deviceId, controllerDeviceId, action.connectionId, action.operationId];
      if (action.group.case === "screenshotTranslation") {
        if (action.group.value.ownerDeviceId !== deviceId || !options.translations) throw new Error("The original screenshot settings are unavailable.");
        return options.translations.applySetup(scope, action.group.value.targetLanguage, current);
      }
      if (action.group.case === "keepAwake") {
        if (controllerDeviceId !== deviceId || action.group.value !== true || !options.keepAwake) {
          throw new Error("Choose keep-awake on its receiving Desktop.");
        }
        return options.keepAwake().applySetup([...scope, "keepAwake"], current);
      }
      if (action.group.case === "rendererPreferences") {
        const group = action.group.value;
        if (group.ownerDeviceId !== deviceId || controllerDeviceId !== deviceId || !options.appearance?.applyPreferences) {
          throw new Error("Choose these preferences in the local reviewing Desktop.");
        }
        const values = decodeRendererPreferences(group, true);
        if (values.appShortcuts && values.appShortcuts.platform !== process.platform) throw new Error("Choose shortcuts for this operating system.");
        const bodyHash = createHash("sha256").update(toBinary(SetupRendererPreferencesSchema, group)).digest("hex");
        return options.appearance.applyPreferences(group.clientStoreId, { kind: "applyPreferences", operationKey: desktopSetupKey([...scope, "rendererPreferences"]), bodyHash, values }, current);
      }
      if (action.group.case === "appearance") {
        const group = action.group.value;
        if (group.ownerDeviceId !== deviceId || !options.appearance) throw new Error("The original appearance settings owner is unavailable.");
        const values = desktopAppearanceSetupPatch(group);
        const bodyHash = createHash("sha256").update(toBinary(SetupDesktopAppearanceSettingSchema, group)).digest("hex");
        return options.appearance.apply(group.clientStoreId, { kind: "apply", operationKey: desktopSetupKey([...scope, "appearance"]), bodyHash, values }, current);
      }
      if (action.group.case === "windowBehavior") {
        if (action.group.value.ownerDeviceId !== deviceId || !options.window) throw new Error("The original native window settings are unavailable.");
        return options.window.apply(scope, action.group.value, current);
      }
      if (action.group.case === "menubar") {
        const menu = options.menu?.();
        if (action.group.value.ownerDeviceId !== deviceId || !menu?.state().available) throw new Error("The native menu bar is unavailable.");
        const receipt = await menu.applySetup(scope, action.group.value, current);
        current();
        return receipt;
      }
      if (action.group.case === "autoUpdate") {
        const store = options.auto(), previous = store.get();
        const copied = await store.applySetup(scope, action.group.value, current);
        current();
        if (previous !== store.get()) options.notifyAuto(store.get());
        return copied;
      }
      const store = options.channel(), previous = store.get();
      const copied = await store.applySetup(scope, action.group.value, current);
      current();
      if (previous !== store.get()) options.notifyChannel(store.get());
      return copied;
    }
  };
}
