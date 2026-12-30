import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { DeviceTerminalService } from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import { createInProcessDevicePeerHarness } from "@joko/device-peer";
import type { OrchestratorE2eFixture } from "./fixture.js";

export async function provisionNativeMobileDeviceTerminal(fixture: OrchestratorE2eFixture) {
  const output = "Original PTY reply " + randomBytes(5).toString("hex");
  const document = join(fixture.rootDirectory, "native-terminal-reply.txt");
  if (!/^\/[A-Za-z0-9._/-]+$/u.test(document)) throw new Error("The native terminal fixture requires a shell-safe POSIX path.");
  await writeFile(document, output + "\n");
  const { name, targetDeviceId } = await registerNativeTerminalComputer(fixture);
  return { name, targetDeviceId, output, command: "cat " + document };
}

export async function registerNativeTerminalComputer(fixture: OrchestratorE2eFixture) {
  const { connections, devicePeers, deviceTerminals, store } = fixture.application;
  if (!devicePeers || !deviceTerminals) throw new Error("Missing the native terminal owner.");
  const name = "Terminal fixture computer";
  const hostKey = randomBytes(32).toString("base64url");
  const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
    defaultDeviceName: name, platform: process.platform, appVersion: "development", desktopHostAuthKey: hostKey });
  connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
  const targetDeviceId = desktop.connection.deviceId;
  const nativeRoute = createInProcessDevicePeerHarness({ targetDeviceId, capabilities: ["remote_desktop"],
    agent: { handle: async () => ({ outcome: "completed", value: undefined }) } });
  devicePeers.registerRoute(connections.authenticateDevicePeerAgent(`Bearer ${hostKey}`), nativeRoute.transport);
  store.setDeviceRemoteControlEnabled(targetDeviceId, true);
  const management = createClient(DeviceTerminalService, createRouterTransport(router =>
    router.service(DeviceTerminalService, deviceTerminals.service())));
  const host = { headers: { authorization: `Bearer ${desktop.authKey}`, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${hostKey}` } };
  const { settings } = await management.setDeviceTerminalSettings({ enabled: true, expectedRevision: 0n }, host);
  if (!settings?.enabled) throw new Error("The managed Desktop did not enable the native terminal fixture.");
  return { name, targetDeviceId };
}
