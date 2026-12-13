// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange as FakeKeyRange } from "fake-indexeddb";
import { LocalState } from "./local-state.js";
import type { ConnectionProfile } from "./model.js";
import { taskSourceKey } from "./task-sharing.js";
import { webcrypto } from 'node:crypto';
import { rememberEndpointTransport, trustedEndpointTransport } from '@joko/connection-transport/trust';
import { initialConnectionEntries, activateConnectionEntry } from '@joko/connection-transport/entries';

afterEach(() => { vi.unstubAllGlobals(); Reflect.deleteProperty(window, 'jokoDesktop'); });

function connectionDatabase(stores: Map<string, Map<IDBValidKey, unknown>> = new Map()): IDBDatabase {
  vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }) });
  const request = <T>(result: T) => {
    const operation = { result, onsuccess: null as (() => void) | null };
    queueMicrotask(() => operation.onsuccess?.());
    return operation;
  };
  return { transaction: () => {
    const transaction = { oncomplete: null as (() => void) | null, objectStore: (name: string) => {
      let records = stores.get(name);
      if (records === undefined) { records = new Map(); stores.set(name, records); }
      const store = records;
      return {
        get: (key: IDBValidKey) => request(store.get(key)),
        getAll: () => request([...store.values()]),
        getAllKeys: (range: { lower: string; upper: string; lowerOpen: boolean; upperOpen: boolean }, limit: number) =>
          request([...store.keys()].filter((key): key is string => typeof key === "string"
            && (range.lowerOpen ? key > range.lower : key >= range.lower)
            && (range.upperOpen ? key < range.upper : key <= range.upper)).sort().slice(0, limit)),
        put: (value: unknown, key: IDBValidKey) => store.set(key, value),
        delete: (key: IDBValidKey | { lower: string; upper: string }) => {
          if (typeof key === "object" && "lower" in key) {
            for (const candidate of store.keys()) {
              if (typeof candidate === "string" && candidate >= key.lower && candidate <= key.upper) store.delete(candidate);
            }
          } else store.delete(key);
        }
      };
    } };
    setTimeout(() => transaction.oncomplete?.(), 0);
    return transaction;
  } } as unknown as IDBDatabase;
}

it('reads a managed bootstrap credential only for the current Desktop service identity before a profile is saved', async () => {
  const connection = { profileId: 'managed-bootstrap', deviceId: 'desktop-device', serverId: 'managed-node',
    name: 'Local Joko', origin: 'http://127.0.0.1:4318', endpointPublicKey: `ed25519:${'7'.repeat(64)}` };
  let current: typeof connection | undefined = connection;
  const read = vi.fn(async () => 'desktop-owned-key');
  Object.defineProperty(window, 'jokoDesktop', { configurable: true, value: {
    managedOrchestrator: { getConnection: async () => current }, credentials: { get: read }
  } });
  const transaction = vi.fn(() => { throw new Error('No profile has been saved yet.'); });
  const page = Reflect.construct(LocalState as unknown as Function, [{ transaction }]) as LocalState;
  const profile: ConnectionProfile = { id: connection.profileId, deviceId: connection.deviceId, serverId: connection.serverId,
    name: connection.name, origin: connection.origin, endpointPublicKey: connection.endpointPublicKey, managedLocal: true };
  expect(await page.readAuthKey(profile)).toBe('desktop-owned-key');
  expect(read).toHaveBeenLastCalledWith(connection.profileId);
  for (const change of [{ id: 'other-profile' }, { deviceId: 'other-device' }, { serverId: 'other-node' },
    { origin: 'http://127.0.0.1:9999' }, { origin: 'https://untrusted.example' }, { endpointPublicKey: `ed25519:${'8'.repeat(64)}` },
    { transportKind: 'webrtc' as const }]) {
    expect(await page.readAuthKey({ ...profile, ...change })).toBeUndefined();
  }
  expect(read).toHaveBeenCalledOnce();
  current = { ...connection, origin: 'http://127.0.0.1:54321' };
  expect(await page.readAuthKey(profile)).toBeUndefined();
  expect(await page.readAuthKey({ ...profile, origin: current.origin })).toBe('desktop-owned-key');
  current = undefined;
  expect(await page.readAuthKey(profile)).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
  expect(transaction).not.toHaveBeenCalled();
});

it('saves a managed profile without rewriting the native credential and rejects a retired key', async () => {
  const connection = { profileId: 'managed-bootstrap', deviceId: 'desktop-device', serverId: 'managed-node',
    name: 'Local Joko', origin: 'http://127.0.0.1:4318', endpointPublicKey: `ed25519:${'7'.repeat(64)}` };
  const get = vi.fn(async () => 'desktop-owned-key');
  const set = vi.fn(async () => undefined);
  Object.defineProperty(window, 'jokoDesktop', { configurable: true, value: {
    managedOrchestrator: { getConnection: async () => connection }, credentials: { get, set }
  } });
  const stores = new Map<string, Map<IDBValidKey, unknown>>();
  const page = Reflect.construct(LocalState as unknown as Function, [connectionDatabase(stores)]) as LocalState;
  const profile: ConnectionProfile = { id: connection.profileId, deviceId: connection.deviceId, serverId: connection.serverId,
    name: connection.name, origin: connection.origin, endpointPublicKey: connection.endpointPublicKey, managedLocal: true };

  await Promise.all([page.saveProfile(profile, 'desktop-owned-key'), page.saveProfile(profile, 'desktop-owned-key')]);
  expect(get).toHaveBeenCalledTimes(2);
  expect(set).not.toHaveBeenCalled();
  expect(await page.listProfiles()).toEqual([profile]);

  get.mockResolvedValue('replacement-key');
  await expect(page.saveProfile({ ...profile, lastConnectedAt: 1234 }, 'desktop-owned-key')).rejects.toThrow('credential changed');
  expect(set).not.toHaveBeenCalled();
  expect(await page.listProfiles()).toEqual([profile]);
});

it('reopens prepared entrances privately and releases a credential only within the same node and device owner', async () => {
  vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('isSecureContext', true);
  const stores = new Map<string, Map<IDBValidKey, unknown>>();
  const database = connectionDatabase(stores);
  const profile: ConnectionProfile = { id: 'one-node', serverId: 'node', deviceId: 'device', name: 'Node', origin: 'https://home.example', endpointPublicKey: `ed25519:${'a'.repeat(64)}` };
  const owner = { ...profile, profileId: profile.id, endpointPublicKey: profile.endpointPublicKey! };
  const initial = initialConnectionEntries(owner, profile);
  const saved = { ...initial, backupIds: ['private'], entries: [...initial.entries, { id: 'private', provider: 'tailcat', name: 'Private entrance', kind: 'tailcat' as const,
    origin: 'https://away.example', published: true, prepared: true,
    transport: { kind: 'tailcat' as const, address: 'tc-private-locator', endpointId: `nodekey:${'b'.repeat(64)}`, port: 4318 } }] };
  const page = Reflect.construct(LocalState as unknown as Function, [database]) as LocalState;
  await page.saveProfile(profile, 'original-device-credential'); await page.writeConnectionEntries(profile, saved);
  expect(JSON.stringify([...stores].map(([name, records]) => [name, [...records]]))).not.toContain('tc-private-locator');
  const reopened = Reflect.construct(LocalState as unknown as Function, [database]) as LocalState;
  expect(await reopened.readConnectionEntries(profile)).toEqual(saved);
  activateConnectionEntry(owner, saved.entries[1]!);
  expect(await reopened.readAuthKey({ ...profile, origin: 'https://away.example', transportKind: 'tailcat' })).toBe('original-device-credential');
  await expect(reopened.readAuthKey({ ...profile, origin: 'https://uninvited.example' })).resolves.toBeUndefined();
  await expect(reopened.readAuthKey({ ...profile, deviceId: 'other-device' })).resolves.toBeUndefined();
  await expect(reopened.readConnectionEntries({ ...profile, endpointPublicKey: `ed25519:${'c'.repeat(64)}` })).resolves.toBeUndefined();
  await reopened.deleteAuthKey(profile.id);
  expect(await reopened.readConnectionEntries(profile)).toBeUndefined();
});

it.each(["deleteProfile", "deleteAuthKey"] as const)("retires only the original profile's shared drafts and receipts on %s", async remove => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", FakeKeyRange);
  vi.stubGlobal("isSecureContext", false);
  const local = await LocalState.open();
  const home: ConnectionProfile = { id: 'paired-"one"', deviceId: "desktop", serverId: "home", name: "Home", origin: "https://home.example" };
  const other = { ...home, id: home.id + "-second" };
  const keys = (profile: ConnectionProfile) => ({
    source: taskSourceKey({ kind: "joined", homeProfileId: profile.id, homeServerId: profile.serverId, homeOrigin: profile.origin,
      joinId: "join", remoteServerId: "remote", shareId: "share", memberId: "member", sessionId: "task", generation: 1n, memberGeneration: 2n }),
    settings: JSON.stringify([profile.serverId, profile.id]),
    leave: JSON.stringify(["guest-leave", profile.serverId, profile.id, "join"]),
    hook: "joko.scheduleHook.operation:" + JSON.stringify([profile.id, profile.serverId, "target", "backend", "schedule", "task"]),
    terminal: "joko:interaction-owner:v1:terminal:" + JSON.stringify([profile.serverId, profile.id, "task", "interaction", "1"])
  });
  const operationId = "2b937d40-839c-4368-b29e-ec32b2e9dbf8";
  const draft = { text: "guest draft", mentions: [], attachments: [], deliveryMode: "prompt" as const };
  const nodePreference = "joko:app-default-model:v1:home";
  window.localStorage.setItem(nodePreference, "node preference");
  for (const profile of [home, other]) {
    await local.saveProfile(profile, "paired");
    const owner = keys(profile);
    await local.saveTaskSharingAction(owner.settings, { operationId, kind: "invite" });
    await local.saveTaskSharingAction(owner.leave, { operationId, kind: "leave" });
    await local.setTaskSharingOperation(owner.source, operationId, true);
    await local.saveDraft("remote", `shared:${owner.source}`, "task", draft);
    window.localStorage.setItem(owner.hook, operationId);
    window.localStorage.setItem(owner.terminal, operationId);
  }
  // Keep the guest drafts beyond the first batch of remote-server keys.
  await Promise.all(Array.from({ length: 128 }, (_, i) => local.saveDraft("another-node", other.id, String(i), draft)));
  await local[remove](home.id);
  const reopened = await LocalState.open();
  expect((await reopened.listProfiles()).map(profile => profile.id).sort()).toEqual(remove === "deleteProfile" ? [other.id] : [home.id, other.id].sort());
  for (const profile of [home, other]) {
    const owner = keys(profile), keep = profile === other;
    expect(await reopened.taskSharingActions(owner.settings)).toEqual(keep ? [{ operationId, kind: "invite" }] : []);
    expect(await reopened.taskSharingActions(owner.leave)).toEqual(keep ? [{ operationId, kind: "leave" }] : []);
    expect(await reopened.taskSharingOperations(owner.source)).toEqual(keep ? [operationId] : []);
    expect((await reopened.readDraft("remote", `shared:${owner.source}`, "task"))?.text).toBe(keep ? draft.text : undefined);
    expect(window.localStorage.getItem(owner.hook)).toBe(keep ? operationId : null);
    expect(window.localStorage.getItem(owner.terminal)).toBe(keep ? operationId : null);
  }
  expect((await reopened.readDraft("another-node", other.id, "127"))?.text).toBe(draft.text);
  expect(window.localStorage.getItem(nodePreference)).toBe("node preference");
  window.localStorage.clear();
});

it("preserves the replacement credential and draft when an earlier profile removal is confirmed late", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", FakeKeyRange);
  vi.stubGlobal("isSecureContext", false);
  const local = await LocalState.open();
  const original = { id: "paired", deviceId: "phone", serverId: "home", name: "Home", origin: "https://home.example" };
  const replacement = { ...original, deviceId: "new-device", serverId: "new-server" };
  await local.saveProfile(original, "original-credential");
  await local.saveProfile(replacement, "current-credential");
  await local.saveDraft(replacement.serverId, replacement.id, "session", { text: "Current draft", attachments: [], mentions: [], deliveryMode: "prompt" });
  await expect(local.deleteProfile(original)).rejects.toThrow("saved connection has changed");
  expect(await local.readAuthKey(replacement)).toBe("current-credential");
  expect(await local.readDraft(replacement.serverId, replacement.id, "session")).toMatchObject({ text: "Current draft" });
  expect(await local.listProfiles()).toContainEqual(expect.objectContaining(replacement));
  await local.deleteProfile(replacement);
  expect(await local.listProfiles()).toEqual([]);
});

it("forgets a saved profile when the browser denies access to localStorage itself", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", FakeKeyRange);
  vi.stubGlobal("isSecureContext", false);
  const local = await LocalState.open();
  const profile: ConnectionProfile = { id: "paired", deviceId: "phone", serverId: "home", name: "Home", origin: "https://home.example" };
  await local.saveProfile(profile, "paired");
  const blocked = vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw new DOMException("Blocked", "SecurityError"); });
  try {
    await local.deleteProfile(profile.id);
    expect(blocked).toHaveBeenCalled();
    expect(await (await LocalState.open()).listProfiles()).toEqual([]);
  } finally { blocked.mockRestore(); }
});

it('retains an unknown private relay operation across page restarts without persisting lease secrets', async () => {
  const records = new Map<string, unknown>();
  const database = { transaction: () => {
    const transaction = { oncomplete: null as (() => void) | null, objectStore: () => ({
      get: (id: string) => {
        const request = { result: records.get(id), onsuccess: null as (() => void) | null };
        queueMicrotask(() => request.onsuccess?.()); return request;
      },
      put: (value: unknown, id: string) => records.set(id, value)
    }) };
    setTimeout(() => transaction.oncomplete?.(), 0); return transaction;
  } } as unknown as IDBDatabase;
  const profile: ConnectionProfile = { id: 'relay-authority', origin: 'https://relay-authority.example', serverId: 'node', deviceId: 'desktop', name: 'Relay' };
  const input = { requestId: '00000000-0000-4000-8000-000000000001', nodeEndpointId: 'a'.repeat(64), recipientEndpointId: 'b'.repeat(64) };
  const replacement = { ...input, requestId: '00000000-0000-4000-8000-000000000002' };
  const first = Reflect.construct(LocalState as unknown as Function, [database]) as LocalState;
  await expect(first.claimIrohRelayRequest(profile, input)).resolves.toEqual(input);
  const second = Reflect.construct(LocalState as unknown as Function, [database]) as LocalState;
  await expect(second.claimIrohRelayRequest(profile, replacement)).resolves.toEqual(input);
  await second.confirmIrohRelayRequest(profile, input, Date.now() - 1);
  await expect(second.claimIrohRelayRequest(profile, replacement)).resolves.toEqual(replacement);
  expect([...records.values()]).toEqual([replacement]);
});

it.each(['tailcat', 'http-connect'] as const)('stores %s locators privately and reads them independently before a business credential', async kind => {
  const profile: ConnectionProfile = { id: `sdk-profile-${kind}`, serverId: 'sdk-node', deviceId: 'desktop', name: 'SDK node', origin: `https://desktop-${kind}-storage.example`, endpointPublicKey: `ed25519:${'9'.repeat(64)}`, transportKind: kind };
  const locator = kind === 'tailcat' ? { kind: 'tailcat', address: 'tcPrivate-address-psk', endpointId: `nodekey:${'8'.repeat(64)}`, port: 4318 } as const
    : { kind: 'http-connect', proxyOrigin: 'https://private-proxy.example:8443', authority: `desktop-${kind}-storage.example:443` } as const;
  rememberEndpointTransport(profile.origin, profile.endpointPublicKey!, locator);
  const secrets = new Map<string, string>(), records = new Map<IDBValidKey, unknown>(), read = vi.fn(async (id: string) => secrets.get(id));
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(window, 'jokoDesktop', { configurable: true, value: { credentials: {
    set: async (id: string, value: string) => { secrets.set(id, value); }, get: read,
    delete: async (id: string) => { secrets.delete(id); }
  } } });
  const database = connectionDatabase(new Map([["profiles", records]]));
  const page = Reflect.construct(LocalState as unknown as Function, [database]) as LocalState;
  await page.saveProfile(profile, 'business-auth-key');
  expect(JSON.stringify([...records])).not.toContain(locator.kind === 'tailcat' ? locator.address : locator.proxyOrigin);
  expect(JSON.stringify([...records])).not.toContain('business-auth-key');
  await page.loadEndpointTransport(profile);
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0]![0]).toMatch(/^transport_[a-f0-9]{64}$/u);
  expect(read).not.toHaveBeenCalledWith(profile.id);
  expect(trustedEndpointTransport(profile.origin, profile.endpointPublicKey!, kind)).toEqual(locator);
  await expect(page.loadEndpointTransport({ ...profile, origin: 'https://different-sdk-owner.example' })).rejects.toThrow(/owner/u);
  await page.deleteAuthKey(profile.id);
  await expect(page.loadEndpointTransport(profile)).rejects.toThrow(/unavailable/u);
});

describe("credentials in a restricted LAN HTTP Web page", () => {
  it("keeps the key in this page, removes an old durable secret and loses access after a new page is created", async () => {
    const secret = "restricted-lan-test-key";
    const profile: ConnectionProfile = { id: "lan-page", serverId: "lan-node", deviceId: "phone", name: "Private node", origin: "http://192.168.14.20:4318" };
    const profiles = new Map<IDBValidKey, unknown>();
    const secrets = new Map<IDBValidKey, unknown>([[profile.id, { ciphertext: "old encrypted value" }]]);
    const keys = new Map<IDBValidKey, unknown>();
    const machineCaches = new Map<IDBValidKey, unknown>([[profile.id, { serverId: profile.serverId }], ["another-page", {}]]);
    const stores = new Map<string, Map<IDBValidKey, unknown>>([
      ["profiles", profiles], ["secrets", secrets], ["keys", keys], ["machine-caches", machineCaches]
    ]);
    const encrypt = vi.fn(), decrypt = vi.fn(), generateKey = vi.fn();
    vi.stubGlobal("isSecureContext", false);
    // Even a present subtle implementation cannot make an HTTP page trusted.
    vi.stubGlobal("crypto", { subtle: { encrypt, decrypt, generateKey } });
    const database = connectionDatabase(stores);
    const page = Reflect.construct(LocalState as unknown as Function, [database]) as LocalState;
    await page.saveProfile(profile, secret);
    expect(await page.readAuthKey(profile)).toBe(secret);
    expect(profiles.get(profile.id)).toEqual(profile);
    expect(secrets.size).toBe(0);
    expect(keys.size).toBe(0);
    expect(JSON.stringify([...profiles])).not.toContain(secret);
    const reopened = Reflect.construct(LocalState as unknown as Function, [database]) as LocalState;
    expect(await reopened.readAuthKey(profile)).toBeUndefined();
    expect(encrypt).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    expect(generateKey).not.toHaveBeenCalled();
    await page.deleteAuthKey(profile.id);
    expect(await page.readAuthKey(profile)).toBeUndefined();
    expect([...machineCaches.keys()]).toEqual(["another-page"]);
  });
});
