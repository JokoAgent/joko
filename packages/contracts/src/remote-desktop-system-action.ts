import { RemoteDesktopSystemActionKind, type RemoteDesktopCapabilities } from "./gen/joko/v1/remote_desktop_types_pb.js";
import { parseTaskSettingsLink } from "./task-settings-link.js";

/** Current, bounded control effects; display and authority come from the lease. */
export type RemoteDesktopSystemAction = "workspaceLeft" | "workspaceRight" | "systemMenu";

/** Navigation is a separate, acknowledged system action. It cannot be
 * carried by a generic input event or a workspace shortcut. */
export function validRemoteDesktopSystemAction(action: unknown, settingsLink?: unknown): action is RemoteDesktopSystemActionKind {
  if (action === RemoteDesktopSystemActionKind.OPEN_SETTINGS) return !!parseTaskSettingsLink(settingsLink);
  return settingsLink === undefined && (action === RemoteDesktopSystemActionKind.WORKSPACE_LEFT
    || action === RemoteDesktopSystemActionKind.WORKSPACE_RIGHT || action === RemoteDesktopSystemActionKind.SYSTEM_MENU);
}

export function validRemoteSettingsCapability(value: RemoteDesktopCapabilities): boolean {
  return value.settingsNodeId === undefined || value.canControl && value.enabled && typeof value.settingsNodeId === "string"
    && /^[a-z0-9][a-z0-9._:-]{0,127}$/iu.test(value.settingsNodeId);
}
