import type { MobileInputHandoffWindow } from "./mobile-input-handoff";
import type { MobileRemoteDesktopTransport } from "./remote-desktop-controller";
import { remoteDesktopPeerKey } from "./remote-desktop-peer";

/** The request authorizes one window. Do not inherit system, clipboard, lock or display controls from the device. */
export function bindInputWindow(transport: MobileRemoteDesktopTransport, target: MobileInputHandoffWindow): MobileRemoteDesktopTransport {
  const key = remoteDesktopPeerKey(target.peer);
  const forbidden = async (): Promise<never> => { throw new Error("This viewer is confined to the input window."); };
  return {
    ownerKey: JSON.stringify([transport.ownerKey, key, target.requestId]),
    inputHandoffRequestId: target.requestId,
    preferenceOwner: transport.preferenceOwner,
    isCurrent: transport.isCurrent,
    canStop: transport.canStop,
    listHosts: async signal => (await transport.listHosts(signal)).filter(host => !!key && remoteDesktopPeerKey(host.route) === key),
    capabilities: transport.capabilities,
    permissions: transport.permissions,
    showPermissionGuide: transport.showPermissionGuide,
    start: transport.start,
    stop: (host, lease, exit, signal) => exit.lockScreen || exit.allowPrivacyScreen ? forbidden() : transport.stop(host, lease, exit, signal),
    control: transport.control,
    heartbeat: transport.heartbeat,
    input: transport.input,
    iceConfiguration: transport.iceConfiguration,
    offer: transport.offer,
    ice: transport.ice,
    frame: transport.frame,
    presentation: forbidden,
    systemAction: forbidden,
    setHostMute: forbidden,
    setPrivacyScreen: forbidden,
    listDisplayModes: forbidden,
    setDisplayMode: forbidden,
    clipboardText: forbidden,
    clipboardContent: forbidden,
    setClipboardSync: forbidden,
    clipboardVersion: forbidden
  };
}
