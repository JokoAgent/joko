import { randomBytes, randomUUID } from "node:crypto";
import { DeviceKind, MobilePushEnvironment, MobilePushLocale, MobilePushProvider, RunState } from "@joko/contracts";
import { expect, it } from "vitest";
import { OrchestratorE2eFixture, waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";

it("delivers and acknowledges a real paired Android task through the native fixture without FCM", async () => {
  const fixture = await OrchestratorE2eFixture.start({ mobilePush: true });
  try {
    const server = fixture.anonymous.connection, provider = MobilePushProvider.ANDROID_DIRECT;
    expect((await server.getMobilePushCapability({ provider })).capability).toMatchObject({ provider, supported: true });
    expect((await server.getMobilePushCapability({ provider: MobilePushProvider.FCM })).capability?.supported).toBe(false);
    const device = { deviceDisplayName: "Delivery phone", deviceKind: DeviceKind.MOBILE,
      deviceNameSource: { defaultDisplayName: "Delivery phone" }, platform: "android", appVersion: "0.1.0" };
    const challengeId = (await server.beginPairing(device)).challenge!.challengeId;
    const { result } = await server.completePairing({ ...device, challengeId, humanCode: fixture.pairingCode(challengeId) });
    const phone = fixture.clients(result!.authKey).connection;
    const manager = await fixture.pair("Delivery owner", DeviceKind.WEB);
    const store = fixture.application.store, connectionId = result!.connection!.connectionId, deviceId = result!.device!.deviceId;
    const channelToken = randomBytes(32).toString("base64url"), registrationId = randomUUID();
    await phone.registerMobilePush({ connectionId, deviceId, provider, registrationId, deviceToken: channelToken,
      expectedDeviceRevision: store.getDevice(deviceId).revision, environment: MobilePushEnvironment.ANDROID_DIRECT,
      revocationSecret: randomBytes(32).toString("base64url"), locale: MobilePushLocale.EN });
    expect(store.findMobilePushRegistrationForConnection(connectionId)?.provider).toBe("android_direct");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: fixture.adapter().id, targetId: fixture.targetId(), displayName: "Delivery on the paired phone"
    })));
    const runId = queueRunIdFrom(await submit(manager.clients.operation, manager.connectionId, sendInputMutation(sessionId,
      BigInt(store.getSession(sessionId).descriptor.binding.generation), "Return to my original task")));
    await waitFor(() => manager.clients.run.getRun({ runId }), row => row.run?.state === RunState.SUCCEEDED, "the native task");
    const { notification } = await phone.readMobileNotification({ registrationId, channelToken });
    const [delivery] = store.listMobilePushDeliveries();
    expect(delivery?.messageId).toBeTruthy();
    expect(delivery?.messageEventId).toBeTruthy();
    expect(notification).toMatchObject({ deliveryId: delivery!.id, title: "Task finished", body: "",
      intent: `joko://task/${sessionId}?message=${delivery!.messageId}&event=${delivery!.messageEventId}&server=${fixture.application.serverId}` });
    expect((await phone.readMobileNotification({ registrationId, channelToken,
      acknowledgedDeliveryId: notification!.deliveryId })).notification).toBeUndefined();
    expect(store.listMobilePushDeliveries()).toMatchObject([{ sessionId, registrationId, attempts: 1,
      status: "delivered", outcomeCode: "ANDROID_ACKNOWLEDGED" }]);
  } finally { await fixture.close(); }
}, 60_000);
