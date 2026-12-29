import { randomBytes, randomUUID } from "node:crypto";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import { OperationalStore } from "@joko/store";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionManager } from "../connection-manager.js";
import { createSleepAware } from "../sleep-aware.js";
import { NativeInputHandoffHost } from "./native-host.js";
import { isHumanDesktopInputActive } from "./input-ownership.js";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function fixture(platform = "darwin") {
  const store = new OperationalStore(":memory:"), connections = new ConnectionManager(store), privateKey = randomBytes(32).toString("base64url");
  const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(), defaultDeviceName: "Main", platform, appVersion: "0.1.0", desktopHostAuthKey: privateKey });
  connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
  const host = new NativeInputHandoffHost(connections), client = createClient(contract.DesktopInputHandoffHostService,
    createRouterTransport(router => router.service(contract.DesktopInputHandoffHostService, host.service())));
  const headers = { authorization: `Bearer ${desktop.authKey}`, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${privateKey}` };
  const instance = randomUUID(), registration = { hostInstanceId: instance, platform, processId: 77 };
  cleanup.push(() => { host.close(); store.close(); });
  return { host, client, headers, desktop, connections, registration };
}

it("admits a raise only on the exact Main and strips all unapproved selectors from its native window commands", async () => {
  const f = fixture();
  const bringToFront = vi.fn(async () => true);
  f.host.setLiveHandoffPort({ bringToFront, liveWindow: async () => null, isLiveViewCurrent: () => false, liveViewEnded: vi.fn() });
  const { hostGeneration } = await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers });
  const scope = { hostGeneration, hostInstanceId: f.registration.hostInstanceId };
  expect(f.host.ownsConnection(f.desktop.connection)).toBe(true);
  expect(f.host.ownsConnection({ ...f.desktop.connection, id: randomUUID() })).toBe(false);
  expect(f.host.ownsConnection({ ...f.desktop.connection, deviceId: randomUUID() })).toBe(false);
  const request = { ...scope, requestId: "signin", expectedRevision: 3n, presentationSha256: "a".repeat(64) };
  await expect(f.client.bringInputHandoffToFront(request, { headers: { authorization: f.headers.authorization } })).rejects.toThrow();
  for (const change of [{ hostGeneration: 2n }, { expectedRevision: 0n }, { presentationSha256: "invalid" }]) {
    await expect(f.client.bringInputHandoffToFront({ ...request, ...change }, { headers: f.headers })).rejects.toThrow();
  }
  expect(bringToFront).not.toHaveBeenCalled();
  expect((await f.client.bringInputHandoffToFront(request, { headers: f.headers })).activated).toBe(true);
  expect(bringToFront).toHaveBeenCalledWith("signin", 3, request.presentationSha256, expect.objectContaining({ connectionId: f.desktop.connection.id }));
  const { driver } = f.host.createDriver(() => {})!;
  const target = { pid: 97, window: { windowId: 121, index: 0, title: "Sign in" }, app: "Browser", bundleId: "untrusted", minimized: true };
  for (const [invoke, qr] of [[() => driver.raise!(target), false], [() => driver.capture!(target), false],
    [() => driver.qr!(target, null), true]] as const) {
    const pending = invoke();
    const { command } = await f.client.pollNativeInputHandoffCommand(scope, { headers: f.headers });
    const data = JSON.parse(Buffer.from(command!.payload).toString("utf8"));
    expect(data).toEqual({ pid: target.pid, window: target.window, ...(qr ? { frame: null } : {}) });
    const claim = { ...scope, commandId: command!.commandId };
    expect((await f.client.admitNativeInputHandoffCommand(claim, { headers: f.headers })).current).toBe(true);
    await f.client.completeNativeInputHandoffCommand({ ...claim, success: true, payload: Buffer.from('{"error":"target_gone"}') }, { headers: f.headers });
    await expect(pending).resolves.toEqual({ error: "target_gone" });
  }
});

it("uses ordered power observations only from the current authenticated macOS host for shadow decisions", async () => {
  const f = fixture();
  const first = await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers });
  const scope = { hostGeneration: first.hostGeneration, hostInstanceId: f.registration.hostInstanceId };
  const report = (sequence: bigint, state: contract.NativeDesktopSleepState) =>
    f.client.reportNativeDesktopSleepState({ ...scope, sequence, state }, { headers: f.headers });
  const log = vi.fn();
  const sleep = createSleepAware({ platform: "darwin", now: Date.now, desktopState: () => f.host.desktopSleepState(),
    startSampling: () => () => {}, log });
  cleanup.push(() => sleep.dispose());
  const { ASLEEP, WAKING, AWAKE } = contract.NativeDesktopSleepState;
  await expect(f.client.reportNativeDesktopSleepState({ ...scope, sequence: 1n, state: ASLEEP },
    { headers: { authorization: f.headers.authorization } })).rejects.toThrow();
  await expect(report(0n, ASLEEP)).rejects.toThrow();
  await expect(report(1n, contract.NativeDesktopSleepState.UNSPECIFIED)).rejects.toThrow();
  expect((await report(1n, ASLEEP)).accepted).toBe(true);
  sleep.observe("would-hold", { dueCount: 2 });
  expect(log).toHaveBeenLastCalledWith("would-hold", { state: "asleep", dueCount: 2 });
  expect((await report(3n, WAKING)).accepted).toBe(true);
  expect((await report(2n, ASLEEP)).accepted).toBe(false);
  sleep.observe("would-not-switch", { attempt: 1 });
  expect(log).toHaveBeenLastCalledWith("would-not-switch", { state: "waking", attempt: 1 });
  await report(4n, AWAKE);
  sleep.observe("would-defer");
  expect(log).toHaveBeenCalledTimes(2);
  await report(5n, ASLEEP);
  const next = await f.client.registerNativeInputHandoffHost({ ...f.registration, hostInstanceId: randomUUID() }, { headers: f.headers });
  expect(next.hostGeneration).toBeGreaterThan(first.hostGeneration);
  await expect(report(6n, ASLEEP)).rejects.toThrow();
  expect(sleep.getState()).toBe("awake");
});

it("classifies real sleep separately from stalls and exposes presence only on an ordered live host", async () => {
  const f = fixture();
  expect(f.host.didSystemSuspendSince(10_000)).toBeUndefined();
  const first = await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers });
  const scope = { hostGeneration: first.hostGeneration, hostInstanceId: f.registration.hostInstanceId };
  const { ASLEEP, WAKING, AWAKE } = contract.NativeDesktopSleepState;
  const report = (sequence: bigint, state: contract.NativeDesktopSleepState, screenLocked: boolean, lastPowerEventAtMs?: bigint) =>
    f.client.reportNativeDesktopSleepState({ ...scope, sequence, state, powerSleep: { screenLocked, lastPowerEventAtMs } }, { headers: f.headers });
  await report(1n, AWAKE, false);
  expect(f.host.desktopPresence()).toBe("active");
  expect(f.host.didSystemSuspendSince(10_000)).toBe(false);
  await report(3n, AWAKE, true, 10_000n);
  expect((await report(2n, AWAKE, false)).accepted).toBe(false);
  expect(f.host.desktopPresence()).toBe("locked");
  expect(f.host.didSystemSuspendSince(10_000)).toBe(true);
  expect(f.host.didSystemSuspendSince(10_001)).toBe(false);
  await report(4n, ASLEEP, false, 10_000n);
  expect(f.host.didSystemSuspendSince(12_000)).toBe(true);
  await report(5n, WAKING, true, 20_000n);
  expect(f.host.desktopPresence()).toBe("asleep");
  await expect(report(6n, AWAKE, false, BigInt(Date.now() + 60_000))).rejects.toThrow();
  expect(f.host.desktopPresence()).toBe("asleep");
  await f.client.registerNativeInputHandoffHost({ ...f.registration, hostInstanceId: randomUUID() }, { headers: f.headers });
  expect(f.host.desktopPresence()).toBeUndefined();
  expect(f.host.didSystemSuspendSince(10_000)).toBeUndefined();
});

it("freezes the work clock through waking and retires only the current authenticated host's hold", async () => {
  const f = fixture();
  let time = 10_000;
  const mono = vi.spyOn(performance, "now").mockImplementation(() => time);
  try {
    const first = await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers });
    const scope = { hostGeneration: first.hostGeneration, hostInstanceId: f.registration.hostInstanceId };
    const report = (sequence: bigint, state: contract.NativeDesktopSleepState) =>
      f.client.reportNativeDesktopSleepState({ ...scope, sequence, state }, { headers: f.headers });
    const { ASLEEP, WAKING, AWAKE } = contract.NativeDesktopSleepState;
    expect(f.host.desktopWorkNow()).toBe(10_000);
    await report(1n, ASLEEP);
    time += 12_000;
    await report(3n, WAKING);
    expect((await report(2n, AWAKE)).accepted).toBe(false);
    time += 2_500;
    expect(f.host.desktopWorkNow()).toBe(10_000);
    expect(f.host.desktopSuspendedMs()).toBe(0);
    await report(4n, AWAKE);
    time += 250;
    expect(f.host.desktopWorkNow()).toBe(10_250);
    await report(5n, ASLEEP);
    time += 4_000;
    await f.client.registerNativeInputHandoffHost({ ...f.registration, hostInstanceId: randomUUID() }, { headers: f.headers });
    await expect(report(6n, ASLEEP)).rejects.toThrow();
    time += 500;
    expect(f.host.desktopWorkNow()).toBe(10_750);
  } finally { mono.mockRestore(); }
});

it("counts only ordered current host power suspension and never credits earlier or replacement process uptime", async () => {
  const f = fixture();
  let time = 10_000;
  const mono = vi.spyOn(performance, "now").mockImplementation(() => time);
  try {
    const register = async (hostInstanceId: string) => {
      const { hostGeneration } = await f.client.registerNativeInputHandoffHost({ ...f.registration, hostInstanceId }, { headers: f.headers });
      return (sequence: bigint, suspendedMs: bigint, suspended: boolean, awake = false) => f.client.reportNativeDesktopSleepState({
        hostInstanceId, hostGeneration, sequence, powerSleep: { suspendedMs, suspended },
        state: awake || !suspended ? contract.NativeDesktopSleepState.AWAKE : contract.NativeDesktopSleepState.ASLEEP,
        ...(suspended && { recovery: { suspendedAtMs: 1_000n, remoteHeld: true } })
      }, { headers: f.headers });
    };
    const report = await register(f.registration.hostInstanceId);
    await report(1n, 60_000n, false);
    await expect(report(2n, 60_000n, true, true)).rejects.toThrow();
    await expect(report(2n, 2n ** 55n, true)).rejects.toThrow();
    expect(f.host.desktopSuspendedMs()).toBe(0);
    time += 5_000;
    await report(2n, 60_000n, true);
    time += 100_000;
    expect(f.host.desktopSuspendedMs()).toBe(100_000);
    await report(4n, 158_000n, false);
    expect((await report(3n, 158_000n, true)).accepted).toBe(false);
    time += 10_000;
    expect(f.host.desktopSuspendedMs()).toBe(98_000);
    const next = await register(randomUUID());
    await expect(report(5n, 158_000n, true)).rejects.toThrow();
    await next(1n, 2_000_000n, false);
    expect(f.host.desktopSuspendedMs()).toBe(98_000);
    time += 500;
    await next(2n, 3_000_000n, false);
    expect(f.host.desktopSuspendedMs()).toBe(98_500);
  } finally { mono.mockRestore(); }
});

it("accepts independent timer and remote wake gates only on the current authenticated host generation", async () => {
  const f = fixture();
  const first = await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers });
  const scope = { hostGeneration: first.hostGeneration, hostInstanceId: f.registration.hostInstanceId };
  const report = (sequence: bigint, recovery?: { suspendedAtMs: bigint; confirmedAtMs?: bigint; remoteHeld?: boolean; networkReady?: boolean }) =>
    f.client.reportNativeDesktopSleepState({ ...scope, sequence, state: contract.NativeDesktopSleepState.AWAKE, recovery }, { headers: f.headers });
  const held = { suspendedAtMs: 1_000n, remoteHeld: true };
  await expect(report(1n, { ...held, networkReady: true })).rejects.toThrow();
  await expect(report(1n, { ...held, confirmedAtMs: 5_000n })).rejects.toThrow();
  await expect(report(1n, { ...held, suspendedAtMs: 0n })).rejects.toThrow();
  await report(1n, held);
  expect(f.host.desktopWakeRecovery()).toEqual({ suspendedAt: 1_000, remoteHeld: true, networkReady: false, hostGeneration: first.hostGeneration });
  await report(3n, { suspendedAtMs: 1_000n });
  expect((await report(2n, held)).accepted).toBe(false);
  expect(f.host.desktopWakeRecovery()?.remoteHeld).toBe(false);
  await report(4n, { suspendedAtMs: 1_000n, confirmedAtMs: 121_000n, networkReady: true });
  expect(f.host.desktopWakeRecovery()).toMatchObject({ confirmedAt: 121_000, networkReady: true });
  await report(5n);
  expect(f.host.desktopWakeRecovery()).toBeUndefined();
  await report(6n, held);
  await f.client.registerNativeInputHandoffHost({ ...f.registration, hostInstanceId: randomUUID() }, { headers: f.headers });
  expect(f.host.desktopWakeRecovery()).toBeUndefined();
  await expect(report(7n, held)).rejects.toThrow();
});

it.each(["win32", "linux"])("limits a %s Desktop registration to idle observation", async platform => {
  const f = fixture(platform);
  await expect(f.client.registerNativeInputHandoffHost({ ...f.registration, platform: "darwin" }, { headers: f.headers })).rejects.toThrow();
  await expect(f.client.registerNativeInputHandoffHost({ ...f.registration, supportsSystemContacts: true }, { headers: f.headers })).rejects.toThrow();
  const { hostGeneration } = await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers });
  const scope = { hostGeneration, hostInstanceId: f.registration.hostInstanceId };
  await expect(f.client.reportNativeDesktopSleepState({ ...scope, sequence: 1n, state: contract.NativeDesktopSleepState.ASLEEP },
    { headers: f.headers })).rejects.toThrow();
  expect(f.host.currentDeviceId()).toBeNull();
  expect(f.host.currentDesktopProcessId()).toBeUndefined();
  expect(f.host.createDriver(() => {})).toBeNull();
  expect(f.host.systemContacts()).toBeUndefined();
  const pending = f.host.getSystemIdleTimeMs();
  const { command } = await f.client.pollNativeInputHandoffCommand(scope, { headers: f.headers });
  expect(command?.method).toBe(contract.NativeInputHandoffMethod.GET_SYSTEM_IDLE_TIME);
  const request = { ...scope, commandId: command!.commandId };
  expect((await f.client.admitNativeInputHandoffCommand(request, { headers: f.headers })).current).toBe(true);
  await f.client.completeNativeInputHandoffCommand({ ...request, success: true, payload: Buffer.from("123000") }, { headers: f.headers });
  await expect(pending).resolves.toBe(123000);
  f.connections.revoke(f.desktop.connection.id);
  await expect(f.host.getSystemIdleTimeMs()).resolves.toBeUndefined();
});

it("admits a typed macOS Contacts write once and rejects late read data on cancellation", async () => {
  const f = fixture();
  expect(f.host.systemContacts()).toBeUndefined();
  const registered = await f.client.registerNativeInputHandoffHost({ ...f.registration, supportsSystemContacts: true }, { headers: f.headers });
  const scope = { hostInstanceId: f.registration.hostInstanceId, hostGeneration: registered.hostGeneration };
  const port = f.host.systemContacts()!;
  expect(port.deviceId).toBe(f.desktop.connection.deviceId);
  expect(port.connectionId).toBe(f.desktop.connection.id);
  const admit = vi.fn();
  const body = create(contract.NativeSystemContactsWriteRequestSchema, { items: [
    { contactId: "person", fields: { displayName: "Ada Lovelace", kind: contract.ContactKind.PERSON } }
  ] });
  const write = port.write(body, () => {}, admit);
  const poll = async () => (await f.client.pollNativeInputHandoffCommand(scope, { headers: f.headers })).command!;
  const command = await poll();
  expect(command.method).toBe(contract.NativeInputHandoffMethod.WRITE_SYSTEM_CONTACTS);
  expect(fromBinary(contract.NativeSystemContactsWriteRequestSchema, command.payload)).toEqual(body);
  expect(admit).not.toHaveBeenCalled();
  const request = { ...scope, commandId: command.commandId };
  for (let i = 0; i < 2; i++) {
    expect((await f.client.admitNativeInputHandoffCommand(request, { headers: f.headers })).current).toBe(true);
  }
  expect(admit).toHaveBeenCalledOnce();
  const result = create(contract.NativeSystemContactsWriteResponseSchema, { receipts: [
    { contactId: "person", nativeId: "apple-card", outcome: contract.NativeSystemContactWriteOutcome.CREATED }
  ] });
  const completion = { ...request, success: true, payload: toBinary(contract.NativeSystemContactsWriteResponseSchema, result) };
  expect((await f.client.completeNativeInputHandoffCommand(completion, { headers: f.headers })).accepted).toBe(true);
  await expect(write).resolves.toEqual(result);
  expect((await f.client.completeNativeInputHandoffCommand(completion, { headers: f.headers })).accepted).toBe(true);

  const abort = new AbortController();
  const read = port.read(create(contract.NativeSystemContactsReadRequestSchema), () => {}, abort.signal);
  const rejected = expect(read).rejects.toThrow("unavailable");
  const readCommand = await poll();
  const readScope = { ...scope, commandId: readCommand.commandId };
  expect((await f.client.admitNativeInputHandoffCommand(readScope, { headers: f.headers })).current).toBe(true);
  abort.abort();
  await rejected;
  expect((await f.client.completeNativeInputHandoffCommand({ ...readScope, success: true, payload: new Uint8Array() },
    { headers: f.headers })).accepted).toBe(false);
});

it("requires both current Main proofs and dispatches each private native effect only once", async () => {
  const f = fixture(); expect(f.host.currentDeviceId()).toBeNull(); expect(f.host.createDriver(() => {})).toBeNull();
  await expect(f.client.registerNativeInputHandoffHost(f.registration, { headers: { authorization: f.headers.authorization } })).rejects.toBeDefined();
  await expect(f.client.registerNativeInputHandoffHost(f.registration, { headers: { ...f.headers, [DESKTOP_HOST_AUTHORIZATION_HEADER]: "Bearer wrong" } })).rejects.toBeDefined();
  const { hostGeneration } = await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers }), scope = { hostInstanceId: f.registration.hostInstanceId, hostGeneration };
  expect(f.host.currentDeviceId()).toBe(f.desktop.connection.deviceId);
  expect(f.host.currentDesktopProcessId()).toBe(f.registration.processId);
  const native = f.host.createDriver(() => {})!, pending = native.driver.permission();
  const command = (await f.client.pollNativeInputHandoffCommand(scope, { headers: f.headers })).command!;
  expect(command.method).toBe(contract.NativeInputHandoffMethod.PERMISSION);
  expect((await f.client.admitNativeInputHandoffCommand({ ...scope, commandId: command.commandId }, { headers: f.headers })).current).toBe(true);
  const completed = { ...scope, commandId: command.commandId, success: true, payload: Buffer.from(JSON.stringify("granted")) };
  expect((await f.client.completeNativeInputHandoffCommand(completed, { headers: f.headers })).accepted).toBe(true);
  await expect(pending).resolves.toBe("granted");
  expect((await f.client.completeNativeInputHandoffCommand(completed, { headers: f.headers })).accepted).toBe(true);
  expect((await f.client.admitNativeInputHandoffCommand({ ...scope, commandId: command.commandId }, { headers: f.headers })).current).toBe(false);
  f.connections.revoke(f.desktop.connection.id); expect(f.host.currentDeviceId()).toBeNull(); expect(f.host.createDriver(() => {})).toBeNull();
  expect(f.host.currentDesktopProcessId()).toBeUndefined();
});

it("retires an old Main mailbox without allowing its late completion to touch the new generation", async () => {
  const f = fixture();
  const first = await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers }), scope = { hostInstanceId: f.registration.hostInstanceId, hostGeneration: first.hostGeneration };
  const oldDriver = f.host.createDriver(() => {})!, pending = oldDriver.driver.permission(), rejected = expect(pending).rejects.toThrow("unavailable");
  const command = (await f.client.pollNativeInputHandoffCommand(scope, { headers: f.headers })).command!;
  const replacement = { ...f.registration, hostInstanceId: randomUUID(), processId: 78 };
  const next = await f.client.registerNativeInputHandoffHost(replacement, { headers: f.headers }); await rejected;
  expect(next.hostGeneration).toBeGreaterThan(first.hostGeneration);
  await expect(f.client.completeNativeInputHandoffCommand({ ...scope, commandId: command.commandId, success: true, payload: Buffer.from('"granted"') }, { headers: f.headers })).rejects.toBeDefined();
  expect(() => oldDriver.driver.permission()).toThrow();
  expect(f.host.currentDesktopProcessId()).toBe(replacement.processId);
  const newDriver = f.host.createDriver(() => {})!, value = newDriver.driver.permission(), newScope = { hostInstanceId: replacement.hostInstanceId, hostGeneration: next.hostGeneration };
  const fresh = (await f.client.pollNativeInputHandoffCommand(newScope, { headers: f.headers })).command!;
  expect(fresh.commandId).not.toBe(command.commandId);
  await f.client.completeNativeInputHandoffCommand({ ...newScope, commandId: fresh.commandId, success: true, payload: Buffer.from('"granted"') }, { headers: f.headers });
  await expect(value).resolves.toBe("granted");
});

it.each(["win32", "linux"])("does not mistake an idle-only %s mailbox for a plain field verdict", async platform => {
  const f = fixture(platform);
  await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers });
  await expect(f.host.checkSecureInputTarget({ pid: 80 }, new AbortController().signal, () => {})).rejects.toThrow("unavailable");
});

it("admits the secure field read only on its original Main mailbox and discards a cancelled receipt", async () => {
  const f = fixture();
  const signal = new AbortController();
  const target = { pid: 80, point: { x: -10, y: 24 } };
  const assertCurrent = vi.fn();
  await expect(f.host.checkSecureInputTarget(target, signal.signal, assertCurrent)).rejects.toThrow("unavailable");
  const { hostGeneration } = await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers });
  const scope = { hostInstanceId: f.registration.hostInstanceId, hostGeneration };
  const poll = async () => (await f.client.pollNativeInputHandoffCommand(scope, { headers: f.headers })).command!;
  const pending = f.host.checkSecureInputTarget(target, signal.signal, assertCurrent);
  const command = await poll();
  expect(command.method).toBe(contract.NativeInputHandoffMethod.FOCUSED_FIELD);
  expect(JSON.parse(Buffer.from(command.payload).toString("utf8"))).toEqual({ pid: 80, secureOnly: true, point: [-10, 24] });
  const complete = (commandId: string) => f.client.completeNativeInputHandoffCommand({ ...scope, commandId,
    success: true, payload: Buffer.from("true") }, { headers: f.headers });
  expect((await f.client.admitNativeInputHandoffCommand({ ...scope, commandId: command.commandId }, { headers: f.headers })).current).toBe(true);
  expect((await complete(command.commandId)).accepted).toBe(true);
  await expect(pending).resolves.toBe(true);
  expect(assertCurrent).toHaveBeenCalledTimes(4);

  const plain = f.host.checkSecureInputTarget(target, signal.signal, assertCurrent);
  const plainCommand = await poll();
  expect((await f.client.admitNativeInputHandoffCommand({ ...scope, commandId: plainCommand.commandId }, { headers: f.headers })).current).toBe(true);
  await f.client.completeNativeInputHandoffCommand({ ...scope, commandId: plainCommand.commandId,
    success: true, payload: Buffer.from("false") }, { headers: f.headers });
  await expect(plain).resolves.toBe(false);

  const cancelled = f.host.checkSecureInputTarget({ pid: 80 }, signal.signal, assertCurrent);
  const rejected = expect(cancelled).rejects.toThrow("unavailable");
  const old = await poll();
  signal.abort();
  await rejected;
  expect((await f.client.admitNativeInputHandoffCommand({ ...scope, commandId: old.commandId }, { headers: f.headers })).current).toBe(false);
  expect((await complete(old.commandId)).accepted).toBe(false);

  const field = f.host.createDriver(() => undefined)!.driver.focusedField!(80);
  const legacy = await poll();
  expect(legacy.method).toBe(command.method);
  expect(JSON.parse(Buffer.from(legacy.payload).toString("utf8"))).toEqual({ pid: 80 });
  await f.client.completeNativeInputHandoffCommand({ ...scope, commandId: legacy.commandId, success: true,
    payload: Buffer.from('{"editable":true,"secure":false}') }, { headers: f.headers });
  await expect(field).resolves.toEqual({ editable: true, secure: false });
});

it("checks the Source's exact live request before a human batch and releases it only on Main acknowledgement", async () => {
  const f = fixture(), controllerDeviceId = "controller", requestId = "request";
  const live = { bringToFront: vi.fn(), liveWindow: vi.fn(async () => null), isLiveViewCurrent: vi.fn((request: string, controller: string, window: number, pid: number) => request === requestId && controller === controllerDeviceId && window === 91 && pid === 80), liveViewEnded: vi.fn() };
  f.host.setLiveHandoffPort(live);
  const { hostGeneration } = await f.client.registerNativeInputHandoffHost(f.registration, { headers: f.headers });
  const window = { hostInstanceId: f.registration.hostInstanceId, hostGeneration, requestId, controllerDeviceId, windowId: 91, processId: 80 }, inputOwnerId = randomUUID();
  const gestureState = Buffer.from(JSON.stringify([{ kind: "text", text: "" }]));
  await expect(f.client.beginNativeInputHandoffInput({ window: { ...window, windowId: 92 }, inputOwnerId, gestureState }, { headers: f.headers })).rejects.toBeDefined();
  expect(isHumanDesktopInputActive()).toBe(false);
  const admitted = await f.client.beginNativeInputHandoffInput({ window, inputOwnerId, gestureState }, { headers: f.headers }); expect(isHumanDesktopInputActive()).toBe(true);
  await f.client.finishNativeInputHandoffInput({ window, inputOwnerId, inputBatchId: admitted.inputBatchId, closed: true }, { headers: f.headers });
  expect(isHumanDesktopInputActive()).toBe(false);
  await f.client.endNativeInputHandoffWindow(window, { headers: f.headers }); expect(live.liveViewEnded).toHaveBeenCalledWith(requestId, controllerDeviceId);
});
