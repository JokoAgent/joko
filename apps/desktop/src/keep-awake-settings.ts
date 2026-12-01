import type { DesktopKeepAwakeSettings } from "./channels.js";
import { createPortableUpdateSetting, type PortableUpdateSetting } from "./portable-update-setting.js";

export interface DesktopKeepAwakeSettingsStore {
  readonly initialize: () => Promise<DesktopKeepAwakeSettings>;
  readonly get: () => DesktopKeepAwakeSettings;
  readonly setEnabled: (enabled: boolean) => Promise<DesktopKeepAwakeSettings>;
}

export type PortableKeepAwakeSettingsStore = DesktopKeepAwakeSettingsStore
  & Pick<PortableUpdateSetting<DesktopKeepAwakeSettings>, "readPortable" | "applySetup">;

export function createDesktopKeepAwakeSettingsStore(path: string): PortableKeepAwakeSettingsStore {
  const store = createPortableUpdateSetting(path, "enabled", "Desktop keep-awake setting must be boolean.",
    enabled => Object.freeze({ enabled }), enabled => enabled !== true);
  return Object.freeze({ initialize: store.initialize, get: store.get, setEnabled: store.set,
    readPortable: store.readPortable, applySetup: store.applySetup });
}
