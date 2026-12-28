import { useLayoutEffect } from "react";
import { extensionAppearancePermission } from "@joko/contracts";
import { savedConnectionProfileKey } from "./connection-owner.js";
import {
  fontRoles, pluginFontFamily, sameAppearanceSource, withoutPluginFonts, type FontRole, type PluginAppearanceSource, type PluginFont
} from "./appearance-typography.js";
import type { ControllerState } from "./controller.js";
import type { LocalState, UiPreferencesMutation } from "./local-state.js";
import type { ConnectionProfile, ExtensionMainViewSurfaceView } from "./model.js";
import { sha256Hex } from "./web-crypto.js";

export function pluginAppearanceSource(profile: ConnectionProfile, extensionId: string,
  owner: ExtensionMainViewSurfaceView["owner"]): PluginAppearanceSource {
  return { node: savedConnectionProfileKey(profile), extensionId,
    generation: JSON.stringify([owner.resourceId, owner.resourceRevision.toString(), owner.discoveredRevision]) };
}

export function approvedAppearanceSources(state: ControllerState, role: FontRole | "wallpaper") {
  const profile = state.activeProfile;
  if (state.connectionState !== "connected" || state.sessionAccess?.role === "guest" || !profile
    || !state.snapshot.extensionCatalogRevision) return;
  return state.snapshot.extensions.flatMap(entry =>
    entry.owner.kind === "resource" && entry.installed && entry.enabled && entry.hostUi && entry.setup.state === "ready"
      && entry.permissions.some(grant => grant.id === extensionAppearancePermission(role) && grant.granted)
      ? [pluginAppearanceSource(profile, entry.id, entry.owner)] : []);
}

export function fontAuthorization(state: ControllerState, role: FontRole, font: PluginFont) {
  if (!state.activeProfile || savedConnectionProfileKey(state.activeProfile) !== font.node) return "inactive";
  const allowed = approvedAppearanceSources(state, role);
  if (!allowed) return "inactive";
  return allowed.some(entry => sameAppearanceSource(font, entry)) ? "active" : "revoked";
}

export function usePluginFonts(state: ControllerState, local: LocalState | undefined,
  mutate: (operation: UiPreferencesMutation) => Promise<void>) {
  const fonts = state.preferences.typography.fonts;
  const bindings = fontRoles.flatMap(role => {
    const font = fonts?.[role];
    return font ? [{ role, font, status: fontAuthorization(state, role, font) }] : [];
  });
  const identity = JSON.stringify(bindings);
  useLayoutEffect(() => {
    if (!local || !bindings.length) return;
    let current = true;
    const faces: FontFace[] = [];
    const retire = (expired: typeof bindings) => mutate(value => {
      // The optimistic update can unmount this effect before the durable mutation.
      // Compare against the actual saved owner in both passes.
      const roles = expired.filter(({ role, font }) => {
        const latest = value.typography.fonts?.[role];
        return latest && latest.sha256 === font.sha256 && latest.reference === font.reference && sameAppearanceSource(font, latest);
      }).map(item => item.role);
      return roles.length ? { ...value, typography: withoutPluginFonts(value.typography, roles) } : value;
    });
    const revoked = bindings.filter(item => item.status === "revoked");
    if (revoked.length) void retire(revoked).catch(() => undefined);
    for (const binding of bindings) {
      const { role, font, status } = binding;
      if (status !== "active") continue;
      void (async () => {
        const bytes = await local.readPluginFont(role);
        const valid = bytes && await sha256Hex(bytes) === font.sha256;
        if (!current) return;
        if (!valid) return retire([binding]);
        const face = await new FontFace(pluginFontFamily(font), bytes).load();
        if (!current) return;
        document.fonts.add(face);
        faces.push(face);
      })().catch(() => undefined);
    }
    return () => {
      current = false;
      for (const face of faces) document.fonts.delete(face);
    };
  }, [identity, local, mutate]);
}
