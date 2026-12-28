import { useLayoutEffect } from "react";
import type { PluginAppearanceSource } from "./appearance-typography.js";
import type { ControllerState } from "./controller.js";
import { approvedAppearanceSources } from "./plugin-fonts.js";
import { currentWallpaperApi } from "./wallpaper-settings.js";
import { sha256HexSync } from "./web-crypto.js";

// Only the managed Desktop node owns native wallpaper. Its connection URL can change on restart.
export function pluginWallpaperSource({ extensionId, generation }: PluginAppearanceSource): string {
  return sha256HexSync(new TextEncoder().encode(JSON.stringify([extensionId, generation])));
}

export function wallpaperAuthorization(state: ControllerState, source: string) {
  if (!state.activeProfile?.managedLocal) return "inactive";
  const allowed = approvedAppearanceSources(state, "wallpaper");
  if (!allowed) return "inactive";
  return allowed.some(entry => pluginWallpaperSource(entry) === source) ? "active" : "revoked";
}

export function usePluginWallpaper(state: ControllerState, settings?: JokoDesktopWallpaperSettings): JokoDesktopWallpaperSettings | undefined {
  const source = settings?.plugin?.source;
  const status = source && wallpaperAuthorization(state, source);
  const revision = settings?.revision;
  useLayoutEffect(() => {
    if (status !== "revoked" || !revision) return;
    // A concurrent user selection wins. The native store publishes its new revision.
    void currentWallpaperApi()?.set({ expectedRevision: revision, pluginMedia: null }).catch(() => undefined);
  }, [status, revision]);
  if (settings && status && status !== "active") {
    const { plugin: _, ...rest } = settings;
    return { ...rest, mode: "none" as const, customImage: null };
  }
  return settings;
}
