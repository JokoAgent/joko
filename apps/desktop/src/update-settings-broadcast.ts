import type { DesktopUpdateAutoRelaunchSettings, DesktopUpdateChannelSettings } from "./channels.js";
import { getLiveWebContents } from "./live-web-contents.js";

export interface DesktopUpdateSettingsObserver {
  readonly isDestroyed: () => boolean;
  readonly webContents: {
    readonly isDestroyed: () => boolean;
    readonly send: (channel: string, settings: DesktopUpdateAutoRelaunchSettings | DesktopUpdateChannelSettings) => void;
  } | null | undefined;
}

export function broadcastDesktopUpdateSettings(
  observers: readonly DesktopUpdateSettingsObserver[],
  channel: string,
  settings: DesktopUpdateAutoRelaunchSettings | DesktopUpdateChannelSettings
): void {
  for (const observer of observers) {
    try {
      const contents = getLiveWebContents(observer);
      if (contents !== null) contents.send(channel, settings);
    } catch {
      // A retired observer cannot reverse a committed device setting.
    }
  }
}
