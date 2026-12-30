import { describe, expect, it } from "vitest";
import {
  createMobileStorage,
  profileFromCredential,
  type MobilePlainStorageDriver,
  type MobileSecureStorageDriver
} from "./connection-storage";
import { pairedOwnerDigest } from "./mobile-paired-workers";
import { widgetComputer } from "./mobile-widget-usage";
import { usageComputerKey } from "./mobile-usage-choice";
import type { PairedCredential } from "./network";
import { mobileSharedTaskDraftProfileId } from "./mobile-profile-drafts";
import { MobileTaskOutboxStore } from "./mobile-task-outbox";
import { MobileComposerDraftStore } from "./composer-draft-store";
import { plainTextMobileComposerDraft } from "./mobile-composer-document";
import { DeviceKind, PermissionMode, QueueDeliveryMode } from "@joko/contracts";
import { rememberEndpointTransport, trustedEndpointTransport } from '@joko/connection-transport/trust';

const first: PairedCredential = {
  profileId: "profile-one",
  origin: "http://192.168.1.20:4318",
  serverId: "node-one",
  connectionId: "connection-one",
  deviceId: "device-one",
  displayName: "Phone one",
  authKey: "credential-one"
};

const second: PairedCredential = {
  profileId: "profile-two",
  origin: "https://node.home.arpa:4318",
  serverId: "node-two",
  connectionId: "connection-two",
  deviceId: "device-two",
  displayName: "Phone two",
  authKey: "credential-two"
};

it('retains the device request only in protected storage across restarts and fails closed while it is unavailable', async () => {
  const environment = drivers(), storage = createMobileStorage(environment.plain, environment.secure);
  const draft = { invitation: { origin: 'https://node.example', serverId: 'node', endpointPublicKey: `ed25519:${'a'.repeat(64)}`,
    invitationId: '11111111-1111-4111-8111-111111111111', invitationSecret: 'b'.repeat(64), expiresAt: Date.now() + 600_000 },
    requestId: '22222222-2222-4222-8222-222222222222', requesterSecret: 'c'.repeat(64), authKey: 'd'.repeat(64),
    deviceName: 'Phone', deviceKind: DeviceKind.MOBILE, platform: 'ios' };
  await storage.writeDeviceAuthorization!(draft);
  expect([...environment.plainValues.values()].join('')).not.toContain(draft.requesterSecret);
  const restarted = createMobileStorage(environment.plain, environment.secure);
  expect(await restarted.readDeviceAuthorization!()).toEqual(draft);
  environment.setAvailable(false);
  await expect(restarted.writeDeviceAuthorization!(undefined)).rejects.toThrow(/unavailable/u);
  environment.setAvailable(true);
  expect(await restarted.readDeviceAuthorization!()).toEqual(draft);
  await restarted.writeDeviceAuthorization!(undefined);
  expect(await restarted.readDeviceAuthorization!()).toBeUndefined();
});

function drivers() {
  const plainValues = new Map<string, string>();
  const secureValues = new Map<string, string>();
  let available = true;
  let failProfileWrite = false;
  const plain: MobilePlainStorageDriver = {
    async getItem(key) { return plainValues.get(key) ?? null; },
    async setItem(key, value) {
      if (failProfileWrite && key === "joko.mobile.connection-profiles.v1") {
        failProfileWrite = false;
        throw new Error("plain storage interrupted");
      }
      plainValues.set(key, value);
    },
    async removeItem(key) { plainValues.delete(key); }
  };
  const secure: MobileSecureStorageDriver = {
    async isAvailable() { return available; },
    async getItem(key) {
      if (!available) throw new Error("secure storage unavailable");
      return secureValues.get(key) ?? null;
    },
    async setItem(key, value) {
      if (!available) throw new Error("secure storage unavailable");
      secureValues.set(key, value);
    },
    async removeItem(key) {
      if (!available) throw new Error("secure storage unavailable");
      secureValues.delete(key);
    }
  };
  return {
    plain,
    secure,
    plainValues,
    secureValues,
    setAvailable(value: boolean) { available = value; },
    interruptNextProfileWrite() { failProfileWrite = true; }
  };
}

describe("current-v1 mobile connection storage", () => {
  it("remembers a market computer only for the original pairing and retires it with the credential", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    await storage.saveConnection(first);
    await storage.saveConnection(second);
    await storage.rememberExtensionMarket(first);
    await storage.rememberExtensionMarket(second);
    const reopened = createMobileStorage(memory.plain, memory.secure);
    await reopened.deleteConnection(first.profileId);
    expect(await reopened.loadExtensionMarketOwner()).toBe(pairedOwnerDigest(second));
    await reopened.deleteCredential(second.profileId);
    await reopened.rememberExtensionMarket(second);
    expect(await reopened.loadExtensionMarketOwner()).toBeUndefined();
    await reopened.saveConnection({ ...second, connectionId: "replacement" });
    await reopened.rememberExtensionMarket(second);
    expect(await reopened.loadExtensionMarketOwner()).toBeUndefined();
    await reopened.rememberExtensionMarket({ ...second, connectionId: "replacement" });
    await reopened.deleteConnection(second.profileId);
    expect(await reopened.loadExtensionMarketOwner()).toBeUndefined();
  });

  it("orders recent mobile Extensions by actual use across computers and removes only the retired pairing", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    await storage.saveConnection(first);
    await storage.saveConnection(second);
    const id = (n: number) => "extension_" + n.toString(16).padStart(32, "0");
    await Promise.all(Array.from({ length: 102 }, (_, index) => storage.rememberExtension(first, id(index))));
    await storage.rememberExtension(second, id(100));
    await storage.rememberExtension(first, id(100));
    const reopened = createMobileStorage(memory.plain, memory.secure);
    const recent = await reopened.loadRecentExtensions();
    expect(recent).toHaveLength(100);
    expect(recent.slice(0, 3).map(row => row.extensionId)).toEqual([id(100), id(100), id(101)]);
    expect(recent[0]!.owner).not.toBe(recent[1]!.owner);
    expect(recent[0]!.owner).toBe(recent[2]!.owner);
    expect(JSON.stringify(recent)).not.toContain("credential-one");
    await reopened.deleteConnection(first.profileId);
    await reopened.rememberExtension(first, id(88));
    expect(await reopened.loadRecentExtensions()).toEqual([recent[1]]);
    await reopened.saveConnection({ ...first, connectionId: "replacement" });
    await reopened.rememberExtension(first, id(100));
    expect(await reopened.loadRecentExtensions()).toEqual([recent[1]]);
    await reopened.deleteCredential(second.profileId);
    expect(await reopened.loadRecentExtensions()).toEqual([]);
  });

  it("serializes view claims, forgets only the original receipt and expires even settled deduplication", async () => {
    const memory = drivers();
    const open = () => createMobileStorage(memory.plain, memory.secure);
    const storage = open(), store = storage.viewedAttention!, current = () => true;
    await storage.saveConnection(first);
    await storage.saveConnection(second);
    const ticket = { operationId: "original-view", viewDigest: "1".repeat(64), mutationDigest: "2".repeat(64), createdAt: 20 };
    const other = { ...ticket, operationId: "other-view" };
    await expect(Promise.all([store.claim(first, ticket, current), store.claim(first, other, current)])).resolves.toEqual([true, false]);
    await expect(store.claim(second, other, current)).resolves.toBe(true);
    await expect(storage.loadPending()).resolves.toEqual([]);
    await expect(store.pending({ ...first, deviceId: "different" }, 21, current)).rejects.toThrow(/owner/);
    await expect(store.pending({ ...first, authKey: "different" }, 21, current)).rejects.toThrow(/owner/);
    await store.retire(first, { ...ticket, mutationDigest: "3".repeat(64) }, 21, "settled", current);
    await expect(open().viewedAttention!.pending(first, 22, current)).resolves.toEqual([ticket]);
    await store.retire(first, ticket, 23, "settled", current);
    const cold = open().viewedAttention!;
    await expect(cold.pending(first, 24, current)).resolves.toEqual([]);
    expect([...memory.plainValues.values()].join("")).not.toContain(ticket.operationId);
    const expiry = ticket.createdAt + 86_400_000;
    await expect(cold.claim(first, { ...other, createdAt: expiry - 1 }, current)).resolves.toBe(false);
    await expect(cold.claim(first, { ...other, createdAt: expiry }, current)).resolves.toBe(true);
    await cold.retire(first, ticket, expiry, "settled", current);
    await expect(cold.pending(first, expiry, current)).resolves.toEqual([{ ...other, createdAt: expiry }]);
    await storage.deleteCredential(first.profileId);
    await expect(cold.retire(first, ticket, expiry, "settled", current)).resolves.toBeUndefined();
    await expect(store.pending(second, 24, current)).resolves.toEqual([other]);
    expect(memory.plainValues.has("joko.mobile.viewed-attention.v1." + first.profileId)).toBe(false);
  });

  it("bounds unresolved task views and never treats damaged storage as permission to claim again", async () => {
    const memory = drivers(), storage = createMobileStorage(memory.plain, memory.secure);
    await storage.saveConnection(first);
    const views = storage.viewedAttention!, current = () => true;
    const ticket = (i: number) => ({ operationId: "view-" + i, viewDigest: i.toString(16).padStart(64, "0"),
      mutationDigest: "a".repeat(64), createdAt: 100 });
    for (let i = 0; i < 128; i++) expect(await views.claim(first, ticket(i), current)).toBe(true);
    await expect(views.claim(first, ticket(128), current)).resolves.toBe(false);
    await expect(views.pending(first, 101, current)).resolves.toHaveLength(128);
    await expect(views.pending(first, 86_400_100, current)).resolves.toEqual([]);
    const key = "joko.mobile.viewed-attention.v1." + first.profileId;
    memory.plainValues.set(key, '[{"operationId":"unknown"}]');
    await expect(views.pending(first, 100, current)).rejects.toThrow(/invalid/);
    await expect(views.claim(first, ticket(129), current)).rejects.toThrow(/invalid/);
    expect(memory.plainValues.get(key)).toBe('[{"operationId":"unknown"}]');
    await storage.deleteConnection(first.profileId);
    expect(memory.plainValues.has(key)).toBe(false);
  });

  it("resumes interrupted joined draft cleanup only for the Home that opened it", async () => {
    const memory = drivers();
    const plain = { ...memory.plain, getAllKeys: async () => [...memory.plainValues.keys()] };
    const storage = createMobileStorage(plain, memory.secure);
    const drafts = new MobileComposerDraftStore(plain);
    const outbox = new MobileTaskOutboxStore(plain);
    const joinId = "shared-task";
    const identity = (owner: PairedCredential) => ({
      profileId: mobileSharedTaskDraftProfileId(owner.profileId, owner.serverId, owner.origin, joinId), sessionId: "session"
    });
    for (const owner of [first, second]) {
      await storage.saveConnection(owner);
      await storage.rememberJoinedDraft(owner, joinId, () => undefined);
      const input = plainTextMobileComposerDraft(owner.displayName);
      await drafts.retainOperationInput(identity(owner), "resume", input);
      await outbox.add({ id: owner.profileId, operationId: owner.connectionId, owner: profileFromCredential(owner),
        sessionId: "session", backendId: "backend", targetId: "target", runtimeGeneration: "1", createdAt: 1_000,
        deliveryMode: QueueDeliveryMode.PROMPT, permissionMode: PermissionMode.ASK, planMode: false,
        input, storageIds: [], state: "queued", attempted: false });
    }
    const unrelated = identity({ ...second, profileId: "separate-home" });
    await drafts.retainOperationInput(unrelated, "resume", plainTextMobileComposerDraft("private"));
    const busy = { ...plain, async removeItem(name: string) {
      if (name.includes(identity(first).profileId)) throw new Error("Draft storage is busy.");
      await plain.removeItem(name);
    } };
    const interrupted = createMobileStorage(busy, memory.secure, undefined, new MobileTaskOutboxStore(busy));
    await expect(interrupted.deleteConnection(first.profileId)).rejects.toThrow("Draft storage is busy.");
    const pending = new MobileTaskOutboxStore(plain);
    const restarted = createMobileStorage(plain, memory.secure, undefined, pending);
    expect((await restarted.loadConnectionIndex()).profiles.map(profile => profile.profileId)).toEqual([second.profileId]);
    expect(pending.records.map(record => record.owner.profileId)).toEqual([second.profileId]);
    const cold = new MobileComposerDraftStore(plain);
    expect(await cold.readOperationInput(identity(first), "resume")).toBeNull();
    expect((await cold.readOperationInput(identity(second), "resume"))?.text).toBe(second.displayName);
    await expect(restarted.rememberJoinedDraft(first, joinId, () => undefined)).rejects.toThrow("Home connection");
    await restarted.deleteConnection(second.profileId);
    expect(await cold.readOperationInput(identity(second), "resume")).toBeNull();
    expect(pending.records).toEqual([]);
    expect((await cold.readOperationInput(unrelated, "resume"))?.text).toBe("private");
  });
  it('restores the selected HTTP CONNECT locator from protected storage without publishing it in the profile', async () => {
    const memory = drivers(), storage = createMobileStorage(memory.plain, memory.secure);
    const credential = { ...second, origin: 'https://mobile-connect.example', endpointPublicKey: `ed25519:${'a'.repeat(64)}`, transportKind: 'http-connect' as const };
    const locator = { kind: 'http-connect' as const, proxyOrigin: 'https://private-proxy.example:8443', authority: 'mobile-connect.example:443' };
    rememberEndpointTransport(credential.origin, credential.endpointPublicKey, locator);
    await storage.saveConnection(credential);
    expect(JSON.stringify([...memory.plainValues])).not.toContain(locator.proxyOrigin);
    expect(JSON.stringify([...memory.secureValues])).toContain(locator.proxyOrigin);
    const restarted = createMobileStorage(memory.plain, memory.secure), index = await restarted.loadConnectionIndex();
    expect(index.profiles[0]?.transportKind).toBe('http-connect');
    await restarted.loadEndpointTransport!(index.profiles[0]!);
    expect(trustedEndpointTransport(credential.origin, credential.endpointPublicKey, 'http-connect')).toEqual(locator);
    await expect(restarted.loadCredential(index.profiles[0]!.profileId)).resolves.toMatchObject({ authKey: credential.authKey, transportKind: 'http-connect' });
  });
  it('retains unknown relay requests across restart using only public metadata, then renews a confirmed expired lease', async () => {
    const memory = drivers(), storage = createMobileStorage(memory.plain, memory.secure);
    const input = { requestId: '00000000-0000-4000-8000-000000000001', nodeEndpointId: 'a'.repeat(64), recipientEndpointId: 'b'.repeat(64) };
    const replacement = { ...input, requestId: '00000000-0000-4000-8000-000000000002' };
    await expect(storage.claimIrohRelayRequest!(second, input)).resolves.toEqual(input);
    const restarted = createMobileStorage(memory.plain, memory.secure);
    await expect(restarted.claimIrohRelayRequest!(second, replacement)).resolves.toEqual(input);
    expect(memory.secureValues.size).toBe(0);
    expect(JSON.stringify([...memory.plainValues])).not.toContain(second.authKey);
    await restarted.confirmIrohRelayRequest!(second, input, Date.now() - 1);
    await expect(restarted.claimIrohRelayRequest!(second, replacement)).resolves.toEqual(replacement);
    await expect(restarted.claimIrohRelayRequest!(first, input)).resolves.toEqual(input);
  });

  it('keeps a private SDK locator separate from public profiles and the business credential', async () => {
    const memory = drivers(), reads: string[] = [];
    const get = memory.secure.getItem;
    memory.secure.getItem = async key => { reads.push(key); return get(key); };
    const storage = createMobileStorage(memory.plain, memory.secure);
    const credential = { ...second, origin: 'https://mobile-sdk-storage.example', endpointPublicKey: `ed25519:${'e'.repeat(64)}`, transportKind: 'tailcat' as const };
    const locator = { kind: 'tailcat', endpointId: `nodekey:${'f'.repeat(64)}`, address: 'tcPrivate-tailcat-psk', port: 4318 } as const;
    rememberEndpointTransport(credential.origin, credential.endpointPublicKey, locator);
    await storage.saveConnection(credential);
    const profile = (await storage.loadConnectionIndex()).profiles[0]!;
    expect(profile.transportKind).toBe('tailcat');
    expect(JSON.stringify([...memory.plainValues])).not.toContain(locator.address);
    expect(JSON.stringify([...memory.plainValues])).not.toContain(credential.authKey);
    reads.length = 0;
    await storage.loadEndpointTransport!(profile);
    expect(reads).toEqual([`joko.mobile.connection-transport.v1.${credential.profileId}`]);
    expect(trustedEndpointTransport(profile.origin, profile.endpointPublicKey!, 'tailcat')).toEqual(locator);
    await expect(storage.loadCredential(profile.profileId)).resolves.toEqual(credential);
    await storage.deleteConnection(profile.profileId);
    expect([...memory.secureValues.keys()]).not.toContain(`joko.mobile.connection-transport.v1.${profile.profileId}`);
    await expect(storage.loadEndpointTransport!(profile)).rejects.toThrow(/unavailable/u);
  });
  it("persists the full endpoint pin with the exact protected credential and public connection profile", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const pinned = { ...first, endpointPublicKey: `ed25519:${'a'.repeat(64)}` };
    await storage.saveConnection(pinned);
    await expect(storage.loadCredential(pinned.profileId)).resolves.toEqual(pinned);
    await expect(storage.loadConnectionIndex()).resolves.toMatchObject({ profiles: [{ endpointPublicKey: pinned.endpointPublicKey, serverId: pinned.serverId, connectionId: pinned.connectionId }] });
    await expect(storage.saveConnection({ ...pinned, endpointPublicKey: 'ed25519:truncated' })).rejects.toThrow(/public key/u);
    await expect(storage.loadCredential(pinned.profileId)).resolves.toEqual(pinned);
  });
  it("does not read the retired single-credential or boolean automatic-entry shapes", async () => {
    const memory = drivers();
    memory.secureValues.set("joko.mobile.credential.v1", JSON.stringify(first));
    memory.plainValues.set("joko.mobile.automatic-entry.v1", "true");
    memory.plainValues.set("joko.mobile.selection.v1", "session-old");
    const storage = createMobileStorage(memory.plain, memory.secure);

    await expect(storage.loadConnectionIndex()).resolves.toEqual({ profiles: [] });
    await expect(storage.loadCredential(first.profileId)).resolves.toBeUndefined();
    await expect(storage.loadSelection(first.profileId)).resolves.toBeUndefined();
  });

  it("persists widget usage scopes independently, retires removed targets and never auto-enrols replacements", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    await storage.saveConnection(first);
    await storage.saveConnection(second);
    const preference = { mode: "pinned" as const, owner: widgetComputer(first), computers: [widgetComputer(second)] };
    await expect(storage.saveWidgetUsage!({ ...preference, computers: [widgetComputer({ ...second, entryId: "changed" })] })).rejects.toThrow();
    await storage.saveWidgetUsage!(preference);
    expect([...memory.plainValues.values()].join(" ")).not.toContain(widgetComputer(first));
    const restored = createMobileStorage(memory.plain, memory.secure);
    expect(await restored.loadWidgetUsage!()).toEqual(preference);
    await restored.deleteConnection(second.profileId);
    await restored.saveConnection(second);
    expect(await restored.loadWidgetUsage!()).toEqual({ ...preference, computers: [] });
    await restored.deleteCredential(first.profileId);
    expect(await restored.loadWidgetUsage!()).toBeUndefined();
  });

  it("stores an automatic usage score privately for the exact route without moving the automatic connection", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    await storage.saveConnection(first);
    await storage.saveConnection(second);
    await storage.saveAutomaticProfile(second.profileId);
    const choice = { key: usageComputerKey(first), accounts: 4, tokens: "9922448822", receivedAt: Date.now(),
      checkedOn: 20260316, behindDays: 2 };
    await storage.saveUsageChoice!(choice);
    expect([...memory.plainValues.values()].join(" ")).not.toContain(choice.tokens);
    const reopened = createMobileStorage(memory.plain, memory.secure);
    expect(await reopened.loadUsageChoice!()).toEqual(choice);
    await expect(reopened.saveUsageChoice!({ ...choice, key: usageComputerKey({ ...first, entryId: "different" }) })).rejects.toThrow();
    await expect(reopened.saveUsageChoice!({ ...choice, tokens: "-1" })).rejects.toThrow();
    await reopened.deleteCredential(first.profileId);
    expect(await reopened.loadUsageChoice!()).toBeUndefined();
    expect([...memory.secureValues.values()].join(" ")).not.toContain(choice.tokens);
    expect((await reopened.loadConnectionIndex()).automaticProfileId).toBe(second.profileId);
  });

  it("keeps multiple exact profiles, credentials, selections, and one exact automatic target", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);

    await storage.saveConnection(first);
    await storage.saveConnection(second);
    await storage.saveSelection(first.profileId, "session-one");
    await storage.saveSelection(second.profileId, "session-two");
    await storage.saveAutomaticProfile(second.profileId);

    await expect(storage.loadConnectionIndex()).resolves.toMatchObject({
      profiles: [
        { profileId: first.profileId, connectionId: first.connectionId },
        { profileId: second.profileId, connectionId: second.connectionId }
      ],
      automaticProfileId: second.profileId
    });
    await expect(storage.loadCredential(first.profileId)).resolves.toEqual(first);
    await expect(storage.loadCredential(second.profileId)).resolves.toEqual(second);
    await expect(storage.loadSelection(first.profileId)).resolves.toBe("session-one");
    await expect(storage.loadSelection(second.profileId)).resolves.toBe("session-two");

    await storage.deleteConnection(second.profileId);
    await expect(storage.loadConnectionIndex()).resolves.toEqual({ profiles: [expect.objectContaining({ profileId: first.profileId })] });
    await expect(storage.loadCredential(first.profileId)).resolves.toEqual(first);
    await expect(storage.loadCredential(second.profileId)).resolves.toBeUndefined();
  });

  it("preserves the public profile and automatic target when protected storage is unavailable", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    await storage.saveConnection(first);
    await storage.saveAutomaticProfile(first.profileId);
    memory.setAvailable(false);

    await expect(storage.loadConnectionIndex()).resolves.toMatchObject({
      profiles: [expect.objectContaining({ profileId: first.profileId })],
      automaticProfileId: first.profileId
    });
    await expect(storage.loadCredential(first.profileId)).rejects.toMatchObject({
      name: "MobileCredentialStorageError",
      failure: "unavailable"
    });
    await expect(storage.deleteConnection(first.profileId)).rejects.toMatchObject({
      name: "MobileCredentialStorageError",
      failure: "unavailable"
    });
    await expect(storage.loadConnectionIndex()).resolves.toMatchObject({
      profiles: [expect.objectContaining({ profileId: first.profileId })],
      automaticProfileId: first.profileId
    });
  });

  it("reports a damaged credential without deleting its profile or automatic target", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    await storage.saveConnection(first);
    await storage.saveAutomaticProfile(first.profileId);
    memory.secureValues.set(`joko.mobile.connection-credential.v1.${first.profileId}`, "{damaged");

    await expect(storage.loadCredential(first.profileId)).rejects.toMatchObject({
      failure: "unreadable"
    });
    await expect(storage.loadConnectionIndex()).resolves.toMatchObject({
      profiles: [expect.objectContaining({ profileId: first.profileId })],
      automaticProfileId: first.profileId
    });
  });

  it("recovers an interrupted credential-to-profile commit from its current-v1 write intent", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    memory.interruptNextProfileWrite();

    await expect(storage.saveConnection(first)).rejects.toThrow("plain storage interrupted");
    expect(memory.secureValues.has(`joko.mobile.connection-credential.v1.${first.profileId}`)).toBe(true);
    expect(memory.plainValues.has("joko.mobile.connection-mutation-intent.v1")).toBe(true);

    await expect(storage.loadConnectionIndex()).resolves.toEqual({
      profiles: [expect.objectContaining({ profileId: first.profileId, connectionId: first.connectionId })]
    });
    expect(memory.plainValues.has("joko.mobile.connection-mutation-intent.v1")).toBe(false);
  });

  it("finishes an interrupted exact deletion before exposing its public index", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    await storage.saveConnection(first);
    await storage.saveAutomaticProfile(first.profileId);
    memory.interruptNextProfileWrite();

    await expect(storage.deleteConnection(first.profileId)).rejects.toThrow("plain storage interrupted");
    expect(memory.secureValues.has(`joko.mobile.connection-credential.v1.${first.profileId}`)).toBe(false);
    expect(memory.plainValues.has("joko.mobile.connection-mutation-intent.v1")).toBe(true);

    await expect(storage.loadConnectionIndex()).resolves.toEqual({ profiles: [] });
    expect(memory.plainValues.has("joko.mobile.connection-mutation-intent.v1")).toBe(false);
  });

  it("refuses to write an automatic target that is not an exact saved profile", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    await expect(storage.saveAutomaticProfile("missing-profile")).rejects.toThrow(/not saved/);
    await expect(storage.loadConnectionIndex()).resolves.toEqual({ profiles: [] });
  });

  it("round-trips task-action receipts only when they retain the exact task identity", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipts = (["rename", "pin", "archive", "delete"] as const).map((kind, index) => ({
      operationId: `operation-${index}`,
      connectionId: first.connectionId,
      kind,
      sessionId: "session-one",
      state: index === 0 ? "accepted" as const : "unknown" as const
    }));

    await storage.savePending(receipts);
    await expect(storage.loadPending()).resolves.toEqual(receipts);

    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      ...receipts,
      { operationId: "missing-task", connectionId: first.connectionId, kind: "delete", state: "unknown" }
    ]));
    await expect(storage.loadPending()).resolves.toEqual(receipts);
  });

  it("only restores a saved memory settings receipt with the paired connection and a boolean value", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipt = { connectionId: first.connectionId, operationId: "switch", state: "unknown" as const,
      kind: "memory-settings" as const, memoryEnabled: false };
    await storage.savePending([receipt]);
    await expect(storage.loadPending()).resolves.toEqual([receipt]);
    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([receipt,
      { ...receipt, memoryEnabled: undefined }, { ...receipt, memoryEnabled: "false" }, { ...receipt, body: "private" },
      { ...receipt, taskJoinId: "shared" }, { ...receipt, kind: "pin" }, { ...receipt, connectionId: "" }]));
    await expect(storage.loadPending()).resolves.toEqual([receipt]);
  });

  it("retains a body-free mobile project creation receipt and rejects paths, repository data and shared task fields", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipt = { connectionId: first.connectionId, operationId: "import", state: "accepted" as const, kind: "project-creation" as const };
    await storage.savePending([receipt]);
    await expect(storage.loadPending()).resolves.toEqual([receipt]);
    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([receipt,
      { ...receipt, operationId: "" }, { ...receipt, projectRevision: "3" }, { ...receipt, targetId: "foreign" },
      { ...receipt, taskJoinId: "shared" }, { ...receipt, serverPath: "private" }, { ...receipt, repositoryUrl: "private" }]));
    await expect(storage.loadPending()).resolves.toEqual([receipt]);
  });

  it("persists only the reviewed project identity and revision for an unconfirmed save", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipt = { connectionId: first.connectionId, operationId: "project", state: "unknown" as const,
      kind: "project-profile" as const, targetId: "original", projectRevision: "9" };
    await storage.savePending([receipt]);
    await expect(storage.loadPending()).resolves.toEqual([receipt]);
    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([receipt,
      { ...receipt, projectRevision: undefined }, { ...receipt, projectRevision: "0" }, { ...receipt, projectIcon: "private" },
      { ...receipt, taskJoinId: "shared" }, { ...receipt, serverPath: "private" }, { ...receipt, targetId: "" }]));
    await expect(storage.loadPending()).resolves.toEqual([receipt]);
  });

  it("restores queue retry and inbox completion receipts with their original task generation", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const base = { connectionId: first.connectionId, sessionId: "task", sourceGeneration: "8", state: "unknown" as const };
    const retry = { ...base, operationId: "retry", kind: "queue-retry" as const, queueItemId: "item", runId: "run" };
    const done = { ...base, operationId: "done", kind: "inbox-complete" as const };
    await storage.savePending([retry, done]);
    await expect(storage.loadPending()).resolves.toEqual([retry, done]);
    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([retry, done,
      { ...retry, queueItemId: undefined }, { ...retry, runId: undefined }, { ...retry, sourceGeneration: undefined },
      { ...done, sourceGeneration: undefined }, { ...done, sessionId: "" }, { ...done, taskJoinId: "shared" },
      { ...done, kind: "pin" }]));
    await expect(storage.loadPending()).resolves.toEqual([retry, done]);
  });

  it("retains only ordinary stop receipts with their original Run identity", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipt = { operationId: "stop", connectionId: first.connectionId, kind: "session-stop" as const,
      sessionId: "session-one", runId: "run-one", state: "unknown" as const };
    await storage.savePending([receipt]);
    await expect(storage.loadPending()).resolves.toEqual([receipt]);
    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      receipt, { ...receipt, operationId: "no-run", runId: undefined },
      { ...receipt, operationId: "shared-stop", taskJoinId: "join" },
      { ...receipt, operationId: "other-mutation", kind: "rename" }
    ]));
    await expect(storage.loadPending()).resolves.toEqual([receipt]);
  });

  it("round-trips body-free new-task creation and exact first-send receipts", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipts = [
      { operationId: "create-first", connectionId: first.connectionId, kind: "create" as const, state: "unknown" as const },
      { operationId: "send-first", connectionId: first.connectionId, kind: "send" as const,
        sessionId: "session-one", state: "accepted" as const }
    ];

    await storage.savePending(receipts);
    await expect(storage.loadPending()).resolves.toEqual(receipts);
    const persisted = memory.plainValues.get("joko.mobile.pending.v1") ?? "";
    expect(persisted).not.toContain("first message body");

    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      ...receipts,
      { operationId: "send-without-session", connectionId: first.connectionId, kind: "send", state: "unknown" }
    ]));
    await expect(storage.loadPending()).resolves.toEqual(receipts);
  });

  it("requires the submitting connection digest only on local Worker operations", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const incomplete = { operationId: "create-worker", connectionId: first.connectionId, kind: "collaboration-create" as const,
      sessionId: "original-lead", sourceGeneration: "4", state: "unknown" as const };
    const bound = { ...incomplete, collaborationOwnerDigest: `sha256:${"f".repeat(64)}` };
    await storage.savePending([bound]);
    await expect(storage.loadPending()).resolves.toEqual([bound]);
    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([incomplete, bound, { ...bound, collaborationOwnerDigest: first.origin },
      { ...bound, taskJoinId: "guest" }, { ...bound, kind: "send" }]));
    await expect(storage.loadPending()).resolves.toEqual([bound]);
  });

  it("requires the original task, generation, message and one execution boundary on fork receipts", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const incomplete = { operationId: "no-source", connectionId: first.connectionId, kind: "session-fork" as const,
      sessionId: "session-one", eventId: "event-one", state: "unknown" as const };
    const retained = { ...incomplete, operationId: "retained-fork", sourceMessageId: "message-one", nativeEntryId: "native-parent",
      backendId: "backend-one", targetId: "target-one", sourceGeneration: "9" };
    const history = { ...retained, operationId: "history-fork", nativeEntryId: undefined,
      historyForkTarget: { backendId: "approved-computer", providerId: "provider", modelId: "chosen-model", fastMode: false } };
    await storage.savePending([retained, history]);
    await expect(storage.loadPending()).resolves.toEqual([retained, history]);
    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      incomplete, retained, history, { ...retained, operationId: "no-boundary", nativeEntryId: undefined },
      { ...retained, operationId: "no-source-generation", sourceGeneration: undefined },
      { ...history, operationId: "no-message", sourceMessageId: undefined },
      { ...history, operationId: "private-reference", nativeEntryId: "old-native" },
      { ...history, operationId: "no-model", historyForkTarget: { ...history.historyForkTarget, modelId: "" } },
      { ...retained, operationId: "other-kind", kind: "rename" }, { ...retained, operationId: "joined-fork", taskJoinId: "join" }
    ]));
    await expect(storage.loadPending()).resolves.toEqual([retained, history]);
  });

  it("round-trips message and Queue receipts only with their exact durable entity identity", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipts = [
      { operationId: "message-delete", connectionId: first.connectionId, kind: "message-delete" as const,
        sessionId: "session-one", eventId: "event-one", state: "unknown" as const },
      { operationId: "queue-cancel", connectionId: first.connectionId, kind: "queue-cancel" as const,
        sessionId: "session-one", queueItemId: "queue-one", state: "accepted" as const },
      { operationId: "queue-hold", connectionId: first.connectionId, kind: "queue-hold" as const,
        sessionId: "session-one", queueItemId: "queue-one", state: "unknown" as const, sourceGeneration: "4", holdRevision: "17", held: false },
      { operationId: "queue-edit-lock", connectionId: first.connectionId, kind: "queue-edit-lock" as const,
        sessionId: "session-one", queueItemId: "queue-one", state: "unknown" as const },
      { operationId: "queue-edit", connectionId: first.connectionId, kind: "queue-edit" as const,
        sessionId: "session-one", queueItemId: "queue-one", state: "unknown" as const },
      { operationId: "queue-interaction-lock", connectionId: first.connectionId, kind: "queue-interaction-lock" as const,
        sessionId: "session-one", state: "accepted" as const },
      { operationId: "queue-reorder", connectionId: first.connectionId, kind: "queue-reorder" as const,
        sessionId: "session-one", queueItemId: "queue-two", state: "unknown" as const }
    ];

    await storage.savePending(receipts);
    await expect(storage.loadPending()).resolves.toEqual(receipts);

    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      ...receipts,
      { operationId: "message-without-event", connectionId: first.connectionId, kind: "message-delete",
        sessionId: "session-one", state: "unknown" },
      { operationId: "queue-without-item", connectionId: first.connectionId, kind: "queue-edit",
        sessionId: "session-one", state: "unknown" },
      { operationId: "missing-action", connectionId: first.connectionId, kind: "queue-hold", sessionId: "session-one",
        queueItemId: "queue-one", sourceGeneration: "4", holdRevision: "17", state: "unknown" },
      { operationId: "control-without-session", connectionId: first.connectionId, kind: "queue-interaction-lock",
        state: "unknown" }
    ]));
    await expect(storage.loadPending()).resolves.toEqual(receipts);
  });

  it("round-trips Interaction receipts only with exact non-body authority metadata", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipts = [
      { operationId: "interaction-question", connectionId: first.connectionId, kind: "interaction-resolve" as const,
        sessionId: "session-one", interactionId: "interaction-one", interactionGeneration: "8",
        interactionRevision: "44", interactionDraftKind: "question" as const, state: "unknown" as const },
      { operationId: "interaction-permission", connectionId: first.connectionId, kind: "interaction-dismiss" as const,
        sessionId: "session-one", interactionId: "interaction-two", interactionGeneration: "8",
        interactionRevision: "45", state: "accepted" as const }
    ];

    await storage.savePending(receipts);
    await expect(storage.loadPending()).resolves.toEqual(receipts);
    expect(memory.plainValues.get("joko.mobile.pending.v1")).not.toContain("answer text");

    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      ...receipts,
      { operationId: "missing-version", connectionId: first.connectionId, kind: "interaction-resolve",
        sessionId: "session-one", interactionId: "interaction-three", state: "unknown" },
      { operationId: "invalid-version", connectionId: first.connectionId, kind: "interaction-dismiss",
        sessionId: "session-one", interactionId: "interaction-four", interactionGeneration: "0",
        interactionRevision: "x", state: "unknown" },
      { operationId: "metadata-on-send", connectionId: first.connectionId, kind: "send",
        sessionId: "session-one", interactionId: "interaction-five", interactionGeneration: "8",
        interactionRevision: "46", state: "unknown" }
    ]));
    await expect(storage.loadPending()).resolves.toEqual(receipts);
  });

  it("round-trips task-control receipts without persisting selected settings", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipts = [
      { operationId: "model", connectionId: first.connectionId, kind: "session-model" as const,
        sessionId: "session-one", state: "unknown" as const },
      { operationId: "permission", connectionId: first.connectionId, kind: "session-permission" as const,
        sessionId: "session-one", state: "accepted" as const },
      { operationId: "plan", connectionId: first.connectionId, kind: "session-plan" as const,
        sessionId: "session-one", state: "unknown" as const },
      { operationId: "compact", connectionId: first.connectionId, kind: "session-compact" as const,
        sessionId: "session-one", state: "accepted" as const },
      { operationId: "branch", connectionId: first.connectionId, kind: "session-branch" as const,
        sessionId: "session-one", state: "accepted" as const },
      { operationId: "clone", connectionId: first.connectionId, kind: "session-clone" as const,
        sessionId: "session-one", state: "accepted" as const },
      { operationId: "fork", connectionId: first.connectionId, kind: "session-fork" as const,
        sessionId: "session-one", eventId: "event-one", sourceMessageId: "message-one", nativeEntryId: "native-parent",
        backendId: "backend", targetId: "target", sourceGeneration: "8", state: "unknown" as const },
      { operationId: "rewind", connectionId: first.connectionId, kind: "session-rewind" as const,
        sessionId: "session-one", eventId: "event-one", backendId: "backend", targetId: "target", sourceGeneration: "8", state: "unknown" as const },
      { operationId: "files-rewind", connectionId: first.connectionId, kind: "workspace-rewind" as const,
        sessionId: "session-one", eventId: "event-one", backendId: "backend", targetId: "target", sourceGeneration: "8",
        workspaceId: "workspace", changeSetId: "checkpoint", state: "unknown" as const },
      { operationId: "history-rewind", connectionId: first.connectionId, kind: "session-rewind" as const,
        sessionId: "session-one", eventId: "event-one", backendId: "backend", targetId: "target", sourceGeneration: "8",
        historyRewind: { messageId: "message-one", mutationDigest: "a".repeat(64) }, state: "unknown" as const }
    ];

    await storage.savePending(receipts);
    await expect(storage.loadPending()).resolves.toEqual(receipts);
    const persisted = memory.plainValues.get("joko.mobile.pending.v1") ?? "";
    expect(persisted).not.toContain("providerId");
    expect(persisted).not.toContain("permissionMode");
    expect(persisted).not.toContain("fastMode");
    expect(persisted).not.toContain("customInstructions");
    const entries = JSON.parse(persisted) as Record<string, unknown>[];
    expect(entries.filter(entry => "nativeEntryId" in entry)).toEqual([receipts[6]]);
    expect(persisted).not.toContain("newDisplayName");

    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      ...receipts,
      { operationId: "missing-session", connectionId: first.connectionId, kind: "session-model", state: "unknown" },
      { operationId: "branch-without-session", connectionId: first.connectionId, kind: "session-branch", state: "unknown" },
      { operationId: "clone-without-session", connectionId: first.connectionId, kind: "session-clone", state: "unknown" },
      { ...receipts[6], operationId: "fork-without-event", eventId: undefined },
      { ...receipts[7], operationId: "rewind-no-generation", sourceGeneration: undefined },
      { ...receipts[8], operationId: "files-no-checkpoint", changeSetId: undefined },
      { ...receipts[9], operationId: "guest-history", taskJoinId: "guest" },
      { ...receipts[9], operationId: "wrong-body", historyRewind: { messageId: "message-one", mutationDigest: "bad" } },
      { ...receipts[9], operationId: "missing-message", historyRewind: { mutationDigest: "a".repeat(64) } },
      { ...receipts[9], operationId: "saved-body", historyRewind: { ...receipts[9]!.historyRewind, text: "private" } },
      { ...receipts[8], operationId: "files-with-history", historyRewind: receipts[9]!.historyRewind }
    ]));
    await expect(storage.loadPending()).resolves.toEqual(receipts);
  });

  it("round-trips a body-free current-device rename receipt", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipt = {
      operationId: "device-rename",
      connectionId: first.connectionId,
      kind: "device-rename" as const,
      targetDeviceId: first.deviceId,
      state: "unknown" as const
    };

    await storage.savePending([receipt]);

    await expect(storage.loadPending()).resolves.toEqual([receipt]);
    expect(memory.plainValues.get("joko.mobile.pending.v1")).not.toContain("New phone name");
    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      receipt,
      { operationId: "missing-device", connectionId: first.connectionId, kind: "device-rename", state: "unknown" },
      { ...receipt, operationId: "unexpected-session", sessionId: "session-one" },
      { ...receipt, operationId: "unexpected-target", targetId: "target-one" },
      { ...receipt, operationId: "unexpected-interaction", interactionId: "interaction-one" }
    ]));
    await expect(storage.loadPending()).resolves.toEqual([receipt]);
  });

  it("round-trips Extension change receipts only with exact identity and revision authority", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const extensionId = "extension_0123456789abcdef0123456789abcdef";
    const receipts = [
      { operationId: "extension-enabled", connectionId: first.connectionId, kind: "extension-enabled" as const,
        extensionId, extensionRevision: "7", state: "unknown" as const },
      { operationId: "extension-sidebar", connectionId: first.connectionId, kind: "extension-sidebar" as const,
        extensionId, extensionRevision: "8", state: "accepted" as const },
      ...(["begin", "interaction", "credential", "complete", "cancel", "revoke"] as const).map((kind, index) => ({
        operationId: `extension-setup-${kind}`,
        connectionId: first.connectionId,
        kind: `extension-setup-${kind}` as const,
        extensionId,
        extensionRevision: String(9 + index),
        state: index % 2 === 0 ? "unknown" as const : "accepted" as const
      }))
    ];

    await storage.savePending(receipts);
    await expect(storage.loadPending()).resolves.toEqual(receipts);
    expect(memory.plainValues.get("joko.mobile.pending.v1")).not.toMatch(/enabledValue|secret-value|ticket-id|field-id/u);

    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      ...receipts,
      { ...receipts[0], operationId: "missing-id", extensionId: undefined },
      { ...receipts[0], operationId: "wrong-id", extensionId: "extension-mail" },
      { ...receipts[0], operationId: "missing-revision", extensionRevision: undefined },
      { ...receipts[0], operationId: "zero-revision", extensionRevision: "0" },
      { ...receipts[0], operationId: "unexpected-session", sessionId: "session-one" },
      { ...receipts[0], operationId: "unexpected-body", enabledValue: false },
      { ...receipts[4], operationId: "setup-secret", secret: "secret-value" },
      { ...receipts[4], operationId: "setup-ticket", credentialUploadTicketId: "ticket-id" },
      { ...receipts[3], operationId: "setup-field", fieldId: "field-id" },
      { operationId: "metadata-on-send", connectionId: first.connectionId, kind: "send",
        sessionId: "session-one", extensionId, extensionRevision: "7", state: "unknown" }
    ]));
    await expect(storage.loadPending()).resolves.toEqual(receipts);
  });

  it("cold-restores package changes only with their original Resource result identity", async () => {
    const memory = drivers(), storage = createMobileStorage(memory.plain, memory.secure);
    const receipts = (["extension-package-adopt", "extension-package-remove"] as const).map((kind, index) => ({
      operationId: `original-package-${index}`, connectionId: first.connectionId, kind,
      extensionId: "extension_0123456789abcdef0123456789abcdef", extensionRevision: "7",
      extensionResourceId: `resource-${index}`, state: "unknown" as const
    }));
    await storage.savePending(receipts);
    const restarted = createMobileStorage(memory.plain, memory.secure);
    await expect(restarted.loadPending()).resolves.toEqual(receipts);
    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      ...receipts,
      { ...receipts[0], operationId: "missing-resource", extensionResourceId: undefined },
      { ...receipts[0], operationId: "blank-resource", extensionResourceId: " " },
      { ...receipts[0], operationId: "control-resource", extensionResourceId: "resource\nother" },
      { ...receipts[0], operationId: "resource-on-enabled", kind: "extension-enabled" },
      { ...receipts[0], operationId: "target-is-not-resource", extensionResourceId: undefined, targetId: "resource-0" },
      { ...receipts[0], operationId: "no-package-body", packageSource: "https://example.invalid/private-source" }
    ]));
    await expect(restarted.loadPending()).resolves.toEqual(receipts);
  });

  it("cold-restores a side chat's exact source receipt without carrying input or workspace authority", async () => {
    const memory = drivers(), storage = createMobileStorage(memory.plain, memory.secure);
    const receipt = { operationId: "side-chat-original", connectionId: first.connectionId, kind: "session-side-chat" as const,
      sessionId: "source-task", backendId: "native", targetId: "source-project", sourceGeneration: "8", state: "unknown" as const };
    await storage.savePending([receipt]);
    const restarted = createMobileStorage(memory.plain, memory.secure);
    await expect(restarted.loadPending()).resolves.toEqual([receipt]);
    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      receipt, { ...receipt, operationId: "missing-source-generation", sourceGeneration: undefined },
      { ...receipt, operationId: "missing-target", targetId: undefined },
      { ...receipt, operationId: "wrong-workspace", workspaceId: "foreign-workspace" },
      { ...receipt, operationId: "guest", taskJoinId: "foreign-join" }
    ]));
    await expect(restarted.loadPending()).resolves.toEqual([receipt]);
  });

  it("round-trips body-free Automation receipts only with exact Schedule and trigger identities", async () => {
    const memory = drivers();
    const storage = createMobileStorage(memory.plain, memory.secure);
    const receipts = [
      { operationId: "schedule-run", connectionId: first.connectionId, kind: "schedule-run" as const,
        scheduleId: "schedule-one", state: "unknown" as const },
      { operationId: "schedule-enable", connectionId: first.connectionId, kind: "schedule-enable" as const,
        scheduleId: "schedule-one", state: "accepted" as const },
      { operationId: "run-restart", connectionId: first.connectionId, kind: "schedule-run-restart" as const,
        scheduleId: "schedule-one", triggerId: "trigger-one", state: "unknown" as const },
      { operationId: "run-read", connectionId: first.connectionId, kind: "schedule-run-read" as const,
        scheduleId: "schedule-one", triggerId: "trigger-one", state: "accepted" as const },
      { operationId: "runs-read", connectionId: first.connectionId, kind: "schedule-runs-read" as const,
        scheduleId: "schedule-one", state: "unknown" as const },
      { operationId: "all-read", connectionId: first.connectionId, kind: "schedule-all-read" as const,
        state: "accepted" as const },
      { operationId: "run-delete", connectionId: first.connectionId, kind: "schedule-run-delete" as const,
        scheduleId: "schedule-one", triggerId: "trigger-two", state: "unknown" as const },
      { operationId: "schedule-create", connectionId: first.connectionId, kind: "schedule-create" as const,
        targetId: "target-one", state: "unknown" as const },
      { operationId: "schedule-update", connectionId: first.connectionId, kind: "schedule-update" as const,
        scheduleId: "schedule-one", targetId: "target-one", state: "accepted" as const },
      { operationId: "schedule-delete", connectionId: first.connectionId, kind: "schedule-delete" as const,
        scheduleId: "schedule-one", state: "unknown" as const },
      { operationId: "schedule-promote", connectionId: first.connectionId, kind: "schedule-promote" as const,
        scheduleId: "schedule-one", state: "accepted" as const },
      { operationId: "schedule-clone", connectionId: first.connectionId, kind: "schedule-clone" as const,
        scheduleId: "schedule-one", state: "unknown" as const },
      { operationId: "schedule-project-remove", connectionId: first.connectionId, kind: "schedule-project-remove" as const,
        scheduleId: "schedule-one", state: "accepted" as const },
      { operationId: "schedule-project-reconcile", connectionId: first.connectionId,
        kind: "schedule-project-reconcile" as const, targetId: "target-one", state: "unknown" as const },
      { operationId: "model-favorite", connectionId: first.connectionId,
        kind: "model-favorite" as const, state: "accepted" as const }
    ];

    await storage.savePending(receipts);
    await expect(storage.loadPending()).resolves.toEqual(receipts);
    expect(memory.plainValues.get("joko.mobile.pending.v1")).not.toContain("result text");

    memory.plainValues.set("joko.mobile.pending.v1", JSON.stringify([
      ...receipts,
      { operationId: "missing-schedule", connectionId: first.connectionId, kind: "schedule-run", state: "unknown" },
      { operationId: "missing-trigger", connectionId: first.connectionId, kind: "schedule-run-delete",
        scheduleId: "schedule-one", state: "unknown" },
      { operationId: "wrong-trigger", connectionId: first.connectionId, kind: "schedule-enable",
        scheduleId: "schedule-one", triggerId: "trigger-one", state: "unknown" },
      { operationId: "metadata-on-send", connectionId: first.connectionId, kind: "send",
        sessionId: "session-one", scheduleId: "schedule-one", state: "unknown" },
      { operationId: "create-without-target", connectionId: first.connectionId, kind: "schedule-create", state: "unknown" },
      { operationId: "update-without-target", connectionId: first.connectionId, kind: "schedule-update",
        scheduleId: "schedule-one", state: "unknown" },
      { operationId: "reconcile-with-schedule", connectionId: first.connectionId, kind: "schedule-project-reconcile",
        targetId: "target-one", scheduleId: "schedule-one", state: "unknown" }
    ]));
    await expect(storage.loadPending()).resolves.toEqual(receipts);
  });
});
