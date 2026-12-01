import { createPortableUpdateSetting, type PortableUpdateSetting } from "./portable-update-setting.js";

const DEFAULT_ENABLE_BETA = false;

export interface DesktopUpdateChannelSettingsState {
  readonly enableBeta: boolean;
  readonly isCustomized: boolean;
  readonly defaultEnableBeta: boolean;
}

export interface DesktopUpdateChannelSettingsStore extends PortableUpdateSetting<DesktopUpdateChannelSettingsState> {
  readonly setEnableBeta: (enabled: boolean) => Promise<DesktopUpdateChannelSettingsState>;
}

/** Device-owned update-channel choice. It deliberately survives account and
 * Orchestrator changes and stores no endpoint, credential, or release metadata. */
export function createDesktopUpdateChannelSettingsStore(
  path: string
): DesktopUpdateChannelSettingsStore {
  const store = createPortableUpdateSetting(path, "enableBeta", "Desktop beta-channel setting must be boolean.", wire);
  return Object.freeze({ ...store, setEnableBeta: store.set });
}

function wire(enableBeta: boolean, isCustomized: boolean): DesktopUpdateChannelSettingsState {
  return Object.freeze({ enableBeta, isCustomized, defaultEnableBeta: DEFAULT_ENABLE_BETA });
}
