import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AuthorizationError, OperationalStore, StoreError } from "./index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("mobile push durable boundary", () => {
  it("mutes only project completions, including pending and claimed retries, without muting errors, groups or dialogue", () => {
    const { store } = createFixture();
    const connection = store.createConnection({ id: "project-mobile", name: "Phone", authKeyDigest: "project-mobile-digest",
      device: { defaultName: "Phone", kind: "mobile", platform: "iOS", appVersion: "1" }, pairedAt: 10 });
    const device = store.getDevice(connection.deviceId);
    store.putMobilePushRegistration({ id: "project-registration", connectionId: connection.id, deviceId: device.id, expectedDeviceRevision: device.revision,
      environment: "apns_sandbox", locale: "en", tokenDigest: digest("a"), sealedToken: sealedCredential(1, "encrypted-token"),
      revocationSecretDigest: digest("b"), sealedRevocationSecret: sealedCredential(2, "encrypted-secret"), expiresAt: 50_000, now: 1_000 });
    const project = { ...store.getTarget("target-1").descriptor, id: "placement" };
    const place = (projectId?: string) => store.moveSessionProject({ sessionId: "session-1",
      expectedRevision: store.getSession("session-1").revision, ...(projectId && { projectId }) });
    const finish = (id: string, outcome: "completed" | "failed" = "completed") => store.appendEvent({
      id, backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0,
      emittedAt: 1_100, traceId: id, payload: { type: "done", outcome } });
    store.upsertTarget(project);
    place(project.id);
    finish("claimed");
    const claimed = store.claimNextMobilePushDelivery(1_200)!;
    expect(store.mobilePushDeliveryIsCurrent(claimed, 1_201)).toBe(true);
    finish("pending");
    store.upsertTarget(project, { projectNotificationsMuted: true });
    expect(store.mobilePushDeliveryIsCurrent(claimed, 1_202)).toBe(false);
    finish("muted");
    expect(store.listMobilePushDeliveries().map(row => row.outcomeCode)).toEqual(["PROJECT_MUTED", "PROJECT_MUTED"]);
    finish("failed", "failed");
    expect(store.claimNextMobilePushDelivery(1_300)?.delivery.kind).toBe("error");
    const attention = store.getSessionAttention("session-1");
    store.acknowledgeSessionAttention({ sessionId: "session-1", throughCursor: attention.attentionCursor,
      generation: 0, intent: "explicit", traceId: "ack-error", at: 1_300 });
    const request = store.appendEvent({ backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0,
      traceId: "waiting", payload: { type: "status", key: "waiting" } });
    store.recordSessionAttention({ sessionId: "session-1", kind: "awaiting", sourceCursor: request.globalCursor, traceId: "permission" });
    expect(store.claimNextMobilePushDelivery(1_350)?.delivery.kind).toBe("awaiting");
    store.enqueuePartnerGroupStepPush({ groupId: "group", groupTitle: "Group", sourceSessionId: "session-1", subjectSequence: 1n, kind: "done" });
    expect(store.claimNextMobilePushDelivery(1_400)?.delivery.groupId).toBe("group");
    place();
    finish("dialogue");
    expect(store.nextMobilePushDeliveryAt()).toBeDefined();
    place(project.id);
    expect(store.nextMobilePushDeliveryAt()).toBeUndefined();
    store.upsertTarget(project);
    expect(store.finishMobilePushDelivery({ deliveryId: claimed.delivery.id, claimToken: claimed.delivery.claimToken!,
      registrationRevision: claimed.registration.revision, outcome: "retry", outcomeCode: "APNS_503", retryAt: 2_000, now: 1_500 }))
      .toMatchObject({ status: "failed", outcomeCode: "PROJECT_MUTED" });
    finish("unmuted");
    expect(store.claimNextMobilePushDelivery(1_600)?.delivery.kind).toBe("done");
  });
  it("deduplicates private input notices without changing task attention and never revives a closed in-flight retry", () => {
    const { store } = createFixture();
    const connection = store.createConnection({ id: "handoff-mobile", name: "Phone", authKeyDigest: "handoff-mobile-digest",
      device: { defaultName: "Phone", kind: "mobile", platform: "iOS", appVersion: "1" }, pairedAt: 10 });
    const device = store.getDevice(connection.deviceId);
    store.putMobilePushRegistration({ id: "handoff-registration", connectionId: connection.id, deviceId: device.id, expectedDeviceRevision: device.revision,
      environment: "apns_sandbox", locale: "en", tokenDigest: digest("a"), sealedToken: sealedCredential(1, "encrypted-token"),
      revocationSecretDigest: digest("b"), sealedRevocationSecret: sealedCredential(2, "encrypted-secret"), expiresAt: 50_000, now: 1_000 });
    const subject = (id: string, instance: string) => store.appendEvent({ id, backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0,
      emittedAt: 1_100, traceId: "private-input", payload: { type: "extension_ui_effect", effect: "notification", text: "Private input is needed." },
      metadata: { namespace: "joko.input_handoff", fields: { requestId: id, instanceId: instance } } });
    const first = subject("request-one", "host-one"), second = subject("request-two", "host-one");
    expect(store.enqueueInputHandoffPush({ sessionId: "session-1", sourceCursor: first.globalCursor })).toBe(1);
    expect(store.enqueueInputHandoffPush({ sessionId: "session-1", sourceCursor: first.globalCursor })).toBe(0);
    expect(store.findSessionAttention("session-1")).toBeUndefined();
    const claimed = store.claimNextMobilePushDelivery(1_200)!; expect(claimed.delivery.kind).toBe("awaiting");
    store.enqueueInputHandoffPush({ sessionId: "session-1", sourceCursor: second.globalCursor });
    store.cancelInputHandoffPushes({ instanceId: "host-one", requestId: "request-one" });
    expect(store.listMobilePushDeliveries().find(value => value.subjectCursor === second.globalCursor)?.status).toBe("pending");
    expect(store.finishMobilePushDelivery({ deliveryId: claimed.delivery.id, claimToken: claimed.delivery.claimToken!,
      registrationRevision: claimed.registration.revision, outcome: "retry",
      outcomeCode: "apns_503", retryAt: 2_000, now: 1_400 })).toMatchObject({ status: "failed", outcomeCode: "INPUT_HANDOFF_CLOSED" });
    store.cancelInputHandoffPushes({ instanceId: "host-two", exceptInstance: true });
    expect(store.claimNextMobilePushDelivery(2_100)).toBeUndefined();
    const ordinary = store.appendEvent({ backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0, traceId: "ordinary",
      payload: { type: "status", key: "idle" } });
    expect(() => store.enqueueInputHandoffPush({ sessionId: "session-1", sourceCursor: ordinary.globalCursor })).toThrow("service subject");
  });
  it("suppresses hidden task notifications and retires an already-claimed retry before reveal", () => {
    const { store } = createFixture();
    const connection = store.createConnection({ id: "hidden-mobile", name: "Phone", authKeyDigest: "hidden-mobile-digest",
      device: { defaultName: "Phone", kind: "mobile", platform: "iOS", appVersion: "1" }, pairedAt: 10 });
    const device = store.getDevice(connection.deviceId);
    store.putMobilePushRegistration({ id: "hidden-registration", connectionId: connection.id, deviceId: device.id, expectedDeviceRevision: device.revision,
      environment: "apns_sandbox", locale: "en", tokenDigest: digest("a"), sealedToken: sealedCredential(1, "encrypted-token"),
      revocationSecretDigest: digest("b"), sealedRevocationSecret: sealedCredential(2, "encrypted-secret"), expiresAt: 50_000, now: 1000 });
    store.updateSession("session-1", { hidden: true });
    const done = (id: string, at: number) => store.appendEvent({ id, backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0,
      emittedAt: at, traceId: `push:${id}`, payload: { type: "done", outcome: "completed" } });
    done("hidden-done", 1100); expect(store.listMobilePushDeliveries()).toHaveLength(0);
    store.updateSession("session-1", { hidden: false }); done("visible-done", 1200);
    const claimed = store.claimNextMobilePushDelivery(1300)!; expect(claimed).toBeDefined();
    store.updateSession("session-1", { hidden: true });
    expect(store.finishMobilePushDelivery({ deliveryId: claimed.delivery.id, claimToken: claimed.delivery.claimToken!,
      registrationRevision: claimed.registration.revision, outcome: "retry", outcomeCode: "apns_503", retryAt: 2000, now: 1400 }))
      .toMatchObject({ status: "failed", outcomeCode: "TASK_HIDDEN" });
    store.updateSession("session-1", { hidden: false }); expect(store.claimNextMobilePushDelivery(2000)).toBeUndefined();
  });
  it.each(["archive", "delete"] as const)("retires a task's pending and in-flight retries on %s without consuming group notices", (action) => {
    const { store } = createFixture();
    const connection = store.createConnection({ id: "lifecycle-mobile", name: "Phone", authKeyDigest: "lifecycle-mobile-digest",
      device: { defaultName: "Phone", kind: "mobile", platform: "iOS", appVersion: "1" }, pairedAt: 10 });
    const device = store.getDevice(connection.deviceId);
    store.putMobilePushRegistration({ id: "lifecycle-registration", connectionId: connection.id, deviceId: device.id, expectedDeviceRevision: device.revision,
      environment: "apns_sandbox", locale: "en", tokenDigest: digest("a"), sealedToken: sealedCredential(1, "encrypted-token"),
      revocationSecretDigest: digest("b"), sealedRevocationSecret: sealedCredential(2, "encrypted-secret"), expiresAt: 50_000, now: 1_000 });
    const done = (id: string, at: number) => store.appendEvent({ id, backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0,
      emittedAt: at, traceId: `push:${id}`, payload: { type: "done", outcome: "completed" } });
    done("pending-backoff", 1_100);
    const pending = store.claimNextMobilePushDelivery(1_200)!;
    const retry = (claim: NonNullable<ReturnType<OperationalStore["claimNextMobilePushDelivery"]>>, now: number) => store.finishMobilePushDelivery({
      deliveryId: claim.delivery.id, claimToken: claim.delivery.claimToken!, registrationRevision: claim.registration.revision,
      outcome: "retry", outcomeCode: "APNS_5XX", retryAt: 4_000, now
    });
    expect(retry(pending, 1_210)).toMatchObject({ status: "pending" });
    done("still-dispatching", 1_300);
    const inFlight = store.claimNextMobilePushDelivery(1_400)!;
    expect(inFlight.delivery.id).not.toBe(pending.delivery.id);
    store.updateSession("session-1", { archived: true, ...(action === "delete" ? { deletedAt: 1_500 } : {}) }, undefined, 1_500);
    const outcomeCode = action === "delete" ? "TASK_DELETED" : "TASK_ARCHIVED";
    const deliveries = store.listMobilePushDeliveries();
    expect(deliveries.find(row => row.id === pending.delivery.id)).toMatchObject({ status: "failed", outcomeCode, attempts: 1 });
    expect(deliveries.find(row => row.id === inFlight.delivery.id)).toMatchObject({ status: "dispatching", outcomeCode, attempts: 1 });
    expect(store.nextMobilePushDeliveryAt()).toBeUndefined();
    expect(store.claimNextMobilePushDelivery(4_010)).toBeUndefined();
    if (action === "archive") store.updateSession("session-1", { archived: false }, undefined, 4_020);
    expect(retry(inFlight, 4_030)).toMatchObject({ status: "failed", outcomeCode, attempts: 1 });
    if (action === "archive") store.updateSession("session-1", { archived: true }, undefined, 4_040);
    store.enqueuePartnerGroupStepPush({ groupId: "independent-group", groupTitle: "Group notice", sourceSessionId: "session-1", subjectSequence: 1n, kind: "awaiting" });
    expect(store.claimNextMobilePushDelivery(4_050)?.delivery).toMatchObject({ groupId: "independent-group", status: "dispatching" });
  });
  it("fences iOS registration, queues each attention subject once, and retires exact authority", () => {
    const { store, filePath } = createFixture();
    const connection = store.createConnection({
      id: "mobile-connection",
      name: "iPhone",
      authKeyDigest: "mobile-auth-digest",
      device: { defaultName: "iPhone", kind: "mobile", platform: "iOS", appVersion: "1.0.0" },
      pairedAt: 10
    });
    const device = store.getDevice(connection.deviceId);
    const registration = store.putMobilePushRegistration({
      id: "push-registration",
      connectionId: connection.id,
      deviceId: device.id,
      expectedDeviceRevision: device.revision,
      environment: "apns_sandbox",
      locale: "zh-CN",
      tokenDigest: digest("a"),
      sealedToken: sealedCredential(1, "encrypted-device-token"),
      revocationSecretDigest: digest("b"),
      sealedRevocationSecret: sealedCredential(2, "encrypted-revocation-secret"),
      expiresAt: 50_000,
      now: 1_000
    });
    expect(registration).toMatchObject({
      connectionId: connection.id,
      deviceId: device.id,
      provider: "apns",
      environment: "apns_sandbox",
      locale: "zh-CN"
    });

    store.createRun({
      id: "push-run",
      sessionId: "session-1",
      source: "user",
      state: "running",
      createdAt: 1_100
    });
    store.appendEvent({
      id: "assistant-message",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "push-run",
      generation: 0,
      emittedAt: 1_200,
      traceId: "push:message",
      payload: {
        type: "message_complete",
        role: "assistant",
        blocks: [{ kind: "text", text: "Finished" }]
      }
    });
    store.appendEvent({
      id: "objective-continuation-message",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "push-run",
      generation: 0,
      emittedAt: 1_250,
      traceId: "push:objective-continuation",
      payload: {
        type: "message_complete",
        role: "assistant",
        blocks: [{ kind: "text", text: "Internal objective output" }],
        objectiveContinuation: { ownerGeneration: 1, turn: 1 }
      }
    });
    store.appendEvent({
      id: "done-first",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "push-run",
      generation: 0,
      emittedAt: 1_300,
      traceId: "push:done:first",
      payload: { type: "done", outcome: "completed" }
    });
    store.appendEvent({
      id: "done-duplicate",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "push-run",
      generation: 0,
      emittedAt: 1_301,
      traceId: "push:done:duplicate",
      payload: { type: "done", outcome: "completed" }
    });

    expect(store.listMobilePushDeliveries()).toHaveLength(1);
    expect(store.listMobilePushDeliveries()[0]).toMatchObject({
      registrationId: registration.id,
      sessionId: "session-1",
      kind: "done",
      messageId: "assistant-message",
      messageEventId: "assistant-message",
      status: "pending",
      attempts: 0
    });
    const claimed = store.claimNextMobilePushDelivery(1_400);
    expect(claimed).toBeDefined();
    expect(store.finishMobilePushDelivery({
      deliveryId: claimed!.delivery.id,
      claimToken: claimed!.delivery.claimToken!,
      registrationRevision: claimed!.registration.revision,
      outcome: "retry",
      outcomeCode: "apns_503",
      retryAt: 2_000,
      now: 1_500
    })).toMatchObject({ status: "pending", outcomeCode: "APNS_503", attempts: 1 });
    const retried = store.claimNextMobilePushDelivery(2_000);
    expect(store.finishMobilePushDelivery({
      deliveryId: retried!.delivery.id,
      claimToken: retried!.delivery.claimToken!,
      registrationRevision: retried!.registration.revision,
      outcome: "delivered",
      outcomeCode: "apns_200",
      now: 2_100
    })).toMatchObject({ status: "delivered", outcomeCode: "APNS_200", attempts: 2 });

    store.appendEvent({
      id: "terminal-error",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      emittedAt: 2_200,
      traceId: "push:error",
      payload: {
        type: "error",
        terminal: true,
        error: {
          code: "provider_error",
          message: "Provider failed",
          phase: "stream",
          retryable: false,
          stateMayHaveChanged: false,
          recovery: "Inspect the task."
        }
      }
    });
    const interrupted = store.claimNextMobilePushDelivery(2_300);
    expect(interrupted?.delivery.kind).toBe("error");
    expect(store.recoverInterruptedMobilePushDeliveries(2_400)).toBe(1);
    expect(store.listMobilePushDeliveries().find((item) => item.id === interrupted!.delivery.id))
      .toMatchObject({ status: "unknown", outcomeCode: "INTERRUPTED_UNKNOWN" });

    expect(store.removeMobilePushRegistrationWithSecret({
      registrationId: registration.id,
      revocationSecretDigest: digest("c")
    })).toBe(false);
    expect(store.getMobilePushRegistration(registration.id)).toBeDefined();
    expect(store.removeMobilePushRegistrationWithSecret({
      registrationId: registration.id,
      revocationSecretDigest: digest("b")
    })).toBe(true);
    expect(store.listMobilePushDeliveries()).toEqual([]);

    const currentDevice = store.getDevice(device.id);
    store.putMobilePushRegistration({
      id: "push-registration-reconnected",
      connectionId: connection.id,
      deviceId: device.id,
      expectedDeviceRevision: currentDevice.revision,
      environment: "apns_production",
      locale: "en",
      tokenDigest: digest("d"),
      sealedToken: sealedCredential(3, "replacement-token"),
      revocationSecretDigest: digest("e"),
      sealedRevocationSecret: sealedCredential(4, "replacement-secret"),
      expiresAt: 50_000,
      now: 2_500
    });
    store.revokeDevice(device.id, currentDevice.revision, 2_600);
    expect(store.listMobilePushRegistrations()).toEqual([]);

    store.close();
    const reopened = new OperationalStore(filePath, { now: () => 3_000 });
    cleanups.push(() => reopened.close());
    expect(reopened.listMobilePushRegistrations()).toEqual([]);
    expect(reopened.listMobilePushDeliveries()).toEqual([]);
  });

  it("rejects unsupported or stale Device registration authority", () => {
    const { store } = createFixture();
    const android = store.createConnection({
      id: "android-connection",
      name: "Android",
      authKeyDigest: "android-auth-digest",
      device: { defaultName: "Android", kind: "mobile", platform: "android", appVersion: "1.0.0" }
    });
    const androidDevice = store.getDevice(android.deviceId);
    expect(() => store.putMobilePushRegistration({
      id: "android-registration",
      connectionId: android.id,
      deviceId: androidDevice.id,
      expectedDeviceRevision: androidDevice.revision,
      environment: "apns_sandbox",
      locale: "en",
      tokenDigest: digest("1"),
      sealedToken: sealedCredential(5, "android-token"),
      revocationSecretDigest: digest("2"),
      sealedRevocationSecret: sealedCredential(6, "android-secret"),
      expiresAt: 50_000
    })).toThrow(AuthorizationError);

    const ios = store.createConnection({
      id: "ios-connection",
      name: "iPhone",
      authKeyDigest: "ios-auth-digest",
      device: { defaultName: "iPhone", kind: "mobile", platform: "ios", appVersion: "1.0.0" }
    });
    const iosDevice = store.getDevice(ios.deviceId);
    expect(() => store.putMobilePushRegistration({
      id: "stale-registration",
      connectionId: ios.id,
      deviceId: iosDevice.id,
      expectedDeviceRevision: iosDevice.revision + 1n,
      environment: "apns_sandbox",
      locale: "en",
      tokenDigest: digest("3"),
      sealedToken: sealedCredential(7, "ios-token"),
      revocationSecretDigest: digest("4"),
      sealedRevocationSecret: sealedCredential(8, "ios-secret"),
      expiresAt: 50_000
    })).toThrow(StoreError);
  });
});

function createFixture(): { readonly store: OperationalStore; readonly filePath: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "joko-mobile-push-store-"));
  const filePath = path.join(directory, "operational.sqlite");
  let nextId = 0;
  const store = new OperationalStore(filePath, {
    idFactory: () => `generated-${++nextId}`,
    now: () => 1_000
  });
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      // The persistence assertion closes the original handle before reopening.
    }
    rmSync(directory, { recursive: true, force: true });
  });
  store.upsertBackend({
    id: "pi",
    displayName: "Pi",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "not_required",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-1",
    backendId: "pi",
    displayName: "Workspace",
    workspaceRoot: "D:/workspace",
    managed: false,
    trusted: true
  });
  store.createSession({
    id: "session-1",
    backendId: "pi",
    targetId: "target-1",
    title: "Session",
    binding: { opaqueRef: "native/session.jsonl", generation: 0 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: 1,
    updatedAt: 1
  });
  return { store, filePath };
}

function digest(character: string): string {
  return `sha256:${character.repeat(64)}`;
}

function sealedCredential(seed: number, ciphertext: string) {
  return {
    algorithm: "aes-256-gcm" as const,
    nonce: Buffer.alloc(12, seed).toString("base64"),
    ciphertext: Buffer.from(ciphertext, "utf8").toString("base64"),
    tag: Buffer.alloc(16, seed).toString("base64")
  };
}
