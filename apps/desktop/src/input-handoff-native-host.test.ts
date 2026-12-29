import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { NativeInputHandoffMethod } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { createRouterTransport, type Transport } from "@connectrpc/connect";
import { installSleepAware, type SleepEvent } from "./sleep-aware.js";

import { createMacHandoffDriver } from "./input-handoff-macos-driver.js";
import { DesktopInputHandoffHost, executeNativeInputHandoffCommand } from "./input-handoff-native-host.js";
import { executeMacSystemContactsCommand } from "./system-contacts-macos.js";

vi.mock("electron", () => ({ app: {}, nativeImage: {}, screen: {}, systemPreferences: {}, powerMonitor: { getSystemIdleTime: () => 12 } }));

let wakeTransport: Transport;
vi.mock("@joko/connection-transport/node", async original => ({
  ...await original<typeof import("@joko/connection-transport/node")>(), createConnectTransport: () => wakeTransport
}));

it("reports independent wake decisions through the registered host and re-registers the live snapshot", async () => {
  const events = new Map<SleepEvent, () => void>();
  let now = 10_000, mono = 1_000, generation = 0n, sample: (() => void) | undefined;
  const reports: contract.ReportNativeDesktopSleepStateRequest[] = [];
  wakeTransport = createRouterTransport(router => {
    router.service(contract.ConnectionService, { getServerInfo: () => ({ server: { serverId: "local" } }) });
    router.service(contract.DesktopInputHandoffHostService, {
      registerNativeInputHandoffHost: () => ({ hostGeneration: ++generation }),
      reportNativeDesktopSleepState: request => { reports.push(request); return { accepted: true }; },
      pollNativeInputHandoffCommand: (_request, context) => new Promise(resolve => {
        context.signal.addEventListener("abort", () => resolve({}), { once: true });
      })
    });
  });
  const host = new DesktopInputHandoffHost({ platform: "darwin", readAuthKey: async () => "connection",
    readHostKey: async () => "host", isAuthorityCurrent: () => true });
  const stop = installSleepAware({ platform: "darwin", now: () => now, monotonicNow: () => mono, log: () => {}, isOnline: () => true,
    onPowerChange: state => host.reportSleepState(state),
    subscribe: (event, listener) => { events.set(event, listener); return () => { events.delete(event); }; },
    startSampling: listener => { sample = listener; return () => { sample = undefined; }; } });
  const connection = { profileId: "test", deviceId: "device", serverId: "local", name: "Desktop", origin: "http://127.0.0.1:4123" };
  try {
    host.setConnection(connection);
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]?.recovery).toBeUndefined();
    events.get("suspend")!();
    mono += 8_000;
    events.get("resume")!();
    for (let i = 0; i < 20; ++i) { now += 1_000; sample?.(); }
    await vi.waitFor(() => expect(reports).toHaveLength(4));
    expect(reports.map(row => [row.powerSleep?.suspendedMs, row.powerSleep?.suspended]))
      .toEqual([[0n, false], [0n, true], [8_000n, false], [8_000n, false]]);
    expect(reports[3]).toMatchObject({ hostGeneration: 1n, sequence: 4n, state: contract.NativeDesktopSleepState.AWAKE,
      recovery: { suspendedAtMs: 10_000n, remoteHeld: false, networkReady: false } });
    expect(reports[3]?.recovery?.confirmedAtMs).toBeUndefined();
    host.setConnection(undefined);
    events.get("unlock-screen")!();
    host.setConnection(connection);
    await vi.waitFor(() => expect(reports).toHaveLength(5));
    expect(reports[4]).toMatchObject({ powerSleep: { suspendedMs: 8_000n, suspended: false }, hostGeneration: 2n, sequence: 5n,
      recovery: { suspendedAtMs: 10_000n, confirmedAtMs: 30_000n, networkReady: true } });
    expect(reports[4]?.powerSleep?.lastPowerEventAtMs).toBe(10_000n);
    events.get("lock-screen")!();
    await vi.waitFor(() => expect(reports[5]?.powerSleep?.screenLocked).toBe(true));
    events.get("unlock-screen")!();
    await vi.waitFor(() => expect(reports[6]?.powerSleep?.screenLocked).toBe(false));
  } finally { host.close(); stop(); }
});

it("forwards a local sign-in only through its registered Main and rejects lost authority", async () => {
  let allowed = true, activated = false;
  const send = vi.fn((_request: contract.BringInputHandoffToFrontRequest) => ({ activated }));
  wakeTransport = createRouterTransport(router => {
    router.service(contract.ConnectionService, { getServerInfo: () => ({ server: { serverId: "local" } }) });
    router.service(contract.DesktopInputHandoffHostService, {
      registerNativeInputHandoffHost: () => ({ hostGeneration: 42n }),
      bringInputHandoffToFront: send,
      pollNativeInputHandoffCommand: (_request, context) => new Promise(resolve => {
        context.signal.addEventListener("abort", () => resolve({}), { once: true });
      })
    });
  });
  const host = new DesktopInputHandoffHost({ platform: "darwin", readAuthKey: async () => "connection",
    readHostKey: async () => "host", isAuthorityCurrent: () => allowed });
  const request = () => host.bringToFront("original", 3, "a".repeat(64));
  try {
    expect(await request()).toBe(false);
    host.setConnection({ profileId: "test", deviceId: "device", serverId: "local", name: "Desktop", origin: "http://127.0.0.1:4123" });
    await vi.waitFor(async () => { expect(await request()).toBe(false); expect(send).toHaveBeenCalled(); });
    expect(send.mock.calls[0]?.[0]).toMatchObject({ hostGeneration: 42n, requestId: "original", expectedRevision: 3n });
    activated = true;
    expect(await request()).toBe(true);
    allowed = false;
    expect(await request()).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  } finally { host.close(); }
});

it("reads system idle seconds as milliseconds without invoking an input driver", async () => {
  const driver = new Proxy({} as contract.HandoffDriver, { get() { throw new Error("unexpected input driver access"); } });
  const command = { method: NativeInputHandoffMethod.GET_SYSTEM_IDLE_TIME, payload: Buffer.from("{}") };
  await expect(executeNativeInputHandoffCommand(command, driver)).resolves.toBe(12_000);
  await expect(executeNativeInputHandoffCommand({ ...command, payload: Buffer.from('{"pid":1}') }, driver)).rejects.toThrow();
});

it("passes system write fields as data and distinguishes a created anchor from a missing original card", async () => {
  const displayName = "Ada ' \" \\ Hopper";
  const request = create(contract.NativeSystemContactsWriteRequestSchema, { items: [
    { contactId: "new", fields: { displayName, kind: contract.ContactKind.PERSON, emails: [{ value: "ada@example.test" }] } },
    { contactId: "old", nativeId: "original-card", fields: { displayName: "Old", kind: contract.ContactKind.PERSON } }
  ] });
  const run = vi.fn(async (script: string) => {
    const literal = script.split("\n")[0]!.match(/^const input = JSON\.parse\((.+)\);$/u)![1]!;
    const values: unknown = JSON.parse(JSON.parse(literal));
    expect(values).toEqual([
      { contactId: "new", fields: { displayName, kind: contract.ContactKind.PERSON, emails: [{ value: "ada@example.test", label: "" }],
        phones: [], organizationName: "", title: "" } },
      { contactId: "old", nativeId: "original-card", fields: { displayName: "Old", kind: contract.ContactKind.PERSON,
        emails: [], phones: [], organizationName: "", title: "" } }
    ]);
    return [{ contactId: "new", outcome: "created", nativeId: "saved-card" }, { contactId: "old", outcome: "missing" }];
  });
  const receipt = await executeMacSystemContactsCommand({ method: NativeInputHandoffMethod.WRITE_SYSTEM_CONTACTS,
    payload: toBinary(contract.NativeSystemContactsWriteRequestSchema, request) }, new AbortController().signal, run);
  expect(fromBinary(contract.NativeSystemContactsWriteResponseSchema, receipt).receipts).toEqual([
    expect.objectContaining({ contactId: "new", outcome: contract.NativeSystemContactWriteOutcome.CREATED, nativeId: "saved-card" }),
    expect.objectContaining({ contactId: "old", outcome: contract.NativeSystemContactWriteOutcome.MISSING })
  ]);
  expect(run).toHaveBeenCalledOnce();
});

it("runs the signed Main field probe for an exact focus or point and keeps the owner field read", async () => {
  const focusedField = vi.fn(async () => ({ editable: true, secure: false }));
  const driver = { ...createMacHandoffDriver(), focusedField };
  const check = vi.fn(async () => true);
  const run = (value: unknown) => executeNativeInputHandoffCommand({ method: NativeInputHandoffMethod.FOCUSED_FIELD,
    payload: Buffer.from(JSON.stringify(value)) }, driver, check);

  await expect(run({ pid: 7, secureOnly: true })).resolves.toBe(true);
  await expect(run({ pid: 7, secureOnly: true, point: [-10, 24] })).resolves.toBe(true);
  expect(check.mock.calls).toEqual([[{ pid: 7 }], [{ pid: 7, point: { x: -10, y: 24 } }]]);
  expect(focusedField).not.toHaveBeenCalled();

  await expect(run({ pid: 7, secureOnly: true, point: [1] })).rejects.toThrow("invalid");
  await expect(run({ pid: 7, secureOnly: true, text: "unadmitted field" })).rejects.toThrow("invalid");
  await expect(run({ pid: 2 ** 31, secureOnly: true })).rejects.toThrow("invalid");
  expect(check).toHaveBeenCalledTimes(2);

  await expect(run({ pid: 7 })).resolves.toEqual({ editable: true, secure: false });
  expect(focusedField).toHaveBeenCalledWith(7);
});

it("dispatches clearTransientPaste over the native handoff mailbox with strict requestId validation", async () => {
  const focusedField = vi.fn(async () => ({ editable: true, secure: false }));
  const driver = { ...createMacHandoffDriver(), focusedField };
  const check = vi.fn(async () => true);
  const cleared = vi.fn();
  const run = (value: unknown) => executeNativeInputHandoffCommand(
    { method: NativeInputHandoffMethod.FOCUSED_FIELD, payload: Buffer.from(JSON.stringify(value)) },
    driver,
    check,
    cleared
  );

  await expect(run({ clearTransientPaste: true })).resolves.toBe(true);
  await expect(run({ clearTransientPaste: true, requestId: "req_123-abc" })).resolves.toBe(true);
  expect(cleared.mock.calls).toEqual([[undefined], ["req_123-abc"]]);
  expect(focusedField).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();

  await expect(run({ clearTransientPaste: true, requestId: "bad id with spaces" })).rejects.toThrow("invalid");
  await expect(run({ clearTransientPaste: true, extra: 1 })).rejects.toThrow("invalid");
});
