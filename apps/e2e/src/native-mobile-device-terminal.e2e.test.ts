import { Code } from "@connectrpc/connect";
import { CapabilitySupport, DeviceKind } from "@joko/contracts";
import { expect, it } from "vitest";
import { OrchestratorE2eFixture } from "./fixture.js";
import { registerNativeTerminalComputer } from "./native-mobile-device-terminal-fixture.js";

it("publishes the mobile fixture's original terminal owner through pairing and fences a revoked grant", async () => {
  const fixture = await OrchestratorE2eFixture.start({ deviceTerminals: true });
  try {
    const { targetDeviceId } = await registerNativeTerminalComputer(fixture);
    const phone = await fixture.pair("Terminal phone", DeviceKind.MOBILE);
    const client = phone.clients.deviceTerminal;
    await expect(fixture.anonymous.deviceTerminal.listDeviceTerminals({ targetDeviceId }))
      .rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(client.getDeviceTerminalCapabilities({ targetDeviceId }))
      .resolves.toMatchObject({ support: CapabilitySupport.SUPPORTED, maximumTerminals: 4 });
    await expect(client.listDeviceTerminals({ targetDeviceId })).resolves.toMatchObject({ terminals: [] });
    fixture.application.store.setDeviceControlRelation({ controllerDeviceId: phone.deviceId, targetDeviceId, inboundAllowed: false });
    await expect(client.listDeviceTerminals({ targetDeviceId })).rejects.toMatchObject({ code: Code.PermissionDenied });
  } finally { await fixture.close(); }
});
