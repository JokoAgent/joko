import type { DesktopUpdateAutoRelaunchSettings } from "./channels.js";
import { createPortableUpdateSetting, type PortableUpdateSetting } from "./portable-update-setting.js";

const DEFAULT_AUTO_RELAUNCH_ON_IDLE = false;

export interface DesktopUpdateAutoSettingsStore extends PortableUpdateSetting<DesktopUpdateAutoRelaunchSettings> {
  readonly setAutoRelaunchOnIdle: (enabled: boolean) => Promise<DesktopUpdateAutoRelaunchSettings>;
}

export function createDesktopUpdateAutoSettingsStore(
  path: string
): DesktopUpdateAutoSettingsStore {
  const store = createPortableUpdateSetting(path, "autoRelaunchOnIdle", "Desktop auto relaunch setting must be boolean.", wire);
  return Object.freeze({ ...store, setAutoRelaunchOnIdle: store.set });
}

function wire(enabled: boolean, customized: boolean): DesktopUpdateAutoRelaunchSettings {
  return Object.freeze({
    autoRelaunchOnIdle: enabled,
    isCustomized: customized,
    defaultAutoRelaunchOnIdle: DEFAULT_AUTO_RELAUNCH_ON_IDLE
  });
}
