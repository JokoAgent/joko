import { create } from "@bufbuild/protobuf";
import { DevicePeerDesktopSetupSettingsResultSchema } from "@joko/contracts";
import type { DevicePeerDesktopSetupPort } from "@joko/device-peer";
import type { DesktopManagedOrchestratorConnection, DesktopUpdateAutoRelaunchSettings } from "./channels.js";
import type { DesktopUpdateAutoSettingsStore } from "./update-auto-settings.js";
import type { DesktopMenuBar } from "./menu-bar.js";
import type { DesktopUpdateChannelSettingsState, DesktopUpdateChannelSettingsStore } from "./update-channel-settings.js";

export function createDesktopSetupUpdatePort(options: {
  connection: Pick<DesktopManagedOrchestratorConnection, "serverId" | "deviceId">;
  current: () => boolean;
  auto: () => DesktopUpdateAutoSettingsStore;
  channel: () => DesktopUpdateChannelSettingsStore;
  menu?: () => Pick<DesktopMenuBar, "state" | "readSetup" | "applySetup"> | undefined;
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
      const [auto, channel, menubar] = await Promise.all([options.auto().readPortable(), options.channel().readPortable(),
        supported ? menu.readSetup(deviceId) : undefined]);
      fence(check);
      return create(DevicePeerDesktopSetupSettingsResultSchema, {
        ...(auto ? { autoUpdate: { ownerDeviceId: deviceId, ...auto } } : {}),
        ...(channel ? { updateChannel: { ownerDeviceId: deviceId, ...channel } } : {}),
        menubar, partial: supported && !menubar
      });
    },
    async apply(action, controllerDeviceId, check) {
      const current = () => fence(check);
      current();
      if (action.ownerDeviceId !== deviceId || !action.group.case) throw new Error("The selected Desktop settings owner changed.");
      const scope = [serverId, deviceId, controllerDeviceId, action.connectionId, action.operationId];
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
