import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import {
  CapabilitySupport, DeviceTerminalService, TerminalStatus, TerminalUpdateKind, type WatchTerminalResponse
} from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import { createInProcessDevicePeerHarness } from "@joko/device-peer";
import { OperationalStore } from "@joko/store";
import { TerminalProvider, type TerminalPty, type TerminalPtyFactory } from "@joko/tool-terminal";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { DEVICE_TERMINAL_LIMITS, DeviceTerminalOwner } from "./device-terminal-connect-service.js";

const palette = {
  ansiRgb: Array.from({ length: 16 }, (_, index) => index * 0x101010),
  foregroundRgb: 0xffffff, backgroundRgb: 0, cursorRgb: 0xff9800
};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
});

describe("paired device terminal", () => {
  it("requires private Desktop proof, both controls and the original paired connection, then retires the live view on disable", async () => {
    const f = await fixture();
    expect(f.owner.service()).toBe(f.owner.service());
    await expect(f.rpc.getDeviceTerminalSettings({}, f.phoneOptions)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(f.rpc.setDeviceTerminalSettings({ enabled: true, expectedRevision: 0n }, f.hostOptions)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    f.store.setDeviceRemoteControlEnabled(f.target.targetDeviceId, true);
    await expect(f.rpc.listDeviceTerminals(f.target, f.phoneOptions)).rejects.toMatchObject({ code: Code.PermissionDenied });
    const { settings: enabled } = await f.rpc.setDeviceTerminalSettings({ enabled: true, expectedRevision: 0n }, f.hostOptions);
    expect(enabled).toMatchObject({ enabled: true, remoteControlEnabled: true });
    expect(enabled!.revision).toBeGreaterThan(0n);
    await expect(f.rpc.setDeviceTerminalSettings({ enabled: false, expectedRevision: 0n }, f.hostOptions)).rejects.toMatchObject({ code: Code.Aborted });
    await expect(f.rpc.createDeviceTerminal({ ...f.target, requestId: "too-wide", initialPalette: palette, columns: 401 }, f.phoneOptions))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(f.rpc.getDeviceTerminalCapabilities({ targetDeviceId: f.phone.connection.deviceId }, f.phoneOptions))
      .rejects.toMatchObject({ code: Code.NotFound });
    expect(await f.rpc.getDeviceTerminalCapabilities(f.target, f.phoneOptions)).toMatchObject({
      support: CapabilitySupport.SUPPORTED, maximumTerminals: 4, maximumColumns: 400, maximumInputBytes: 16_384
    });

    const ref = await f.create("original");
    expect(await f.create("original")).toEqual(ref);
    expect(f.spawn).toHaveBeenCalledOnce();
    expect(f.spawn?.mock.calls[0]?.[2].cwd).toBe(f.home);
    const otherOptions = f.pair("Second phone");
    expect((await f.rpc.listDeviceTerminals(f.target, otherOptions)).terminals).toEqual([]);
    await expect(f.rpc.keepDeviceTerminalAlive({ terminal: ref }, otherOptions)).rejects.toMatchObject({ code: Code.NotFound });
    const { frames, claim } = await f.watch(ref, "first");
    await claim();
    const waiting = drain(frames);
    const retired = expect(waiting).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(f.rpc.setDeviceTerminalSettings({ enabled: false, expectedRevision: enabled!.revision }, f.hostOptions))
      .resolves.toMatchObject({ settings: { enabled: false, closingTerminals: false } });
    await retired;
    expect(f.ptys[0]!.kill).toHaveBeenCalledOnce();
    await expect(f.rpc.writeDeviceTerminal({ terminal: ref, writerId: "first", inputSequence: 1n, data: "interrupted" }, f.phoneOptions))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(f.ptys[0]!.write).not.toHaveBeenCalled();
  });

  it("closes the original native owner on relation revoke and on loss of the managed Desktop route", async () => {
    const f = await fixture();
    await f.enable();
    await f.create("relation");
    const before = f.store.setDeviceControlRelation({ controllerDeviceId: f.phone.connection.deviceId, ...f.target, inboundAllowed: false });
    f.owner.reconcileAuthorities();
    await vi.waitFor(() => expect(f.ptys[0]!.kill).toHaveBeenCalledOnce());
    await expect(f.rpc.listDeviceTerminals(f.target, f.phoneOptions)).rejects.toMatchObject({ code: Code.PermissionDenied });
    f.store.setDeviceControlRelation({ controllerDeviceId: f.phone.connection.deviceId, ...f.target, inboundAllowed: true, expectedRevision: before.revision });
    await vi.waitFor(async () => expect((await f.rpc.listDeviceTerminals(f.target, f.phoneOptions)).terminals).toEqual([]));
    await f.create("route");
    expect(f.peers.retireRoute(f.route, "connection_closed")).toBe(true);
    await vi.waitFor(() => expect(f.ptys[1]!.kill).toHaveBeenCalledOnce());
    await expect(f.rpc.listDeviceTerminals(f.target, f.phoneOptions)).rejects.toMatchObject({ code: Code.NotFound });
  });

  it("bounds each controller, renews the original lease and reaps unattended shells", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const f = await fixture();
    await f.enable();
    const original = await f.create("renewed");
    const others = await Promise.all(["idle-1", "idle-2", "idle-3"].map(id => f.create(id)));
    await expect(f.create("fifth")).rejects.toMatchObject({ code: Code.ResourceExhausted });
    await vi.advanceTimersByTimeAsync(45_000);
    await f.rpc.keepDeviceTerminalAlive({ terminal: original }, f.phoneOptions);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(async () => expect((await f.rpc.listDeviceTerminals(f.target, f.phoneOptions)).terminals.map(item => item.id))
      .toEqual([original.terminalId]));
    await expect(f.rpc.keepDeviceTerminalAlive({ terminal: others[0]! }, f.phoneOptions)).rejects.toMatchObject({ code: Code.NotFound });
    expect(f.ptys[0]!.kill).not.toHaveBeenCalled();
    for (const pty of f.ptys.slice(1)) expect(pty.kill).toHaveBeenCalledOnce();
    await f.create("slot-reused");
  });

  it("writes to the native OS shell once, resizes, resumes from the admitted cursor and restarts the same terminal", async () => {
    const f = await fixture(true);
    await f.enable();
    const shell = process.platform === "win32" ? "powershell" : "sh";
    const ref = await f.create("native", shell);
    const first = await f.watch(ref, "native-original");
    expect(first.initial.kind).toBe(TerminalUpdateKind.RESET);
    await first.claim();
    await expect(f.rpc.resizeDeviceTerminal({ terminal: ref, viewId: "native-original", columns: 104, rows: 31 }, f.phoneOptions))
      .resolves.toMatchObject({ terminal: { id: ref.terminalId, columns: 104, rows: 31 } });
    const print = (a: string, b: string) => process.platform === "win32" ? `[Console]::WriteLine('${a}' + '${b}')\r`
      : `printf '%s%s\\n' '${a}' '${b}'\r`;
    const write = (data: string, inputSequence: bigint, writerId = "native-original") =>
      f.rpc.writeDeviceTerminal({ terminal: ref, writerId, inputSequence, data }, f.phoneOptions);
    const exact = print("joko-native-", "original");
    await expect(write(exact, 1n)).resolves.toMatchObject({ nextInputSequence: 2n });
    await expect(write(exact, 1n)).resolves.toMatchObject({ nextInputSequence: 2n });
    const accepted = await readUntil(first.frames, (_frame, text) => text.includes("joko-native-original"));
    await write(print("joko-native-", "resumed"), 2n);
    first.abort.abort();
    await first.frames.return?.().catch(() => undefined);

    const again = await f.watch(ref, "native-resumed", accepted.sequence);
    expect(again.initial.kind).not.toBe(TerminalUpdateKind.RESET);
    const replay = await readUntil(again.frames, (_frame, text) => text.includes("joko-native-resumed"), again.initial);
    expect(replay.sequence).toBeGreaterThan(accepted.sequence);
    await again.claim(replay);
    await write("exit\r", 1n, "native-resumed");
    await readUntil(again.frames, frame => frame.terminal?.status === TerminalStatus.EXITED && frame.terminal.exitConfirmed);
    const replacement = await f.rpc.restartDeviceTerminal({ terminal: ref, requestId: "native-restart" }, f.phoneOptions);
    expect(replacement.terminal?.id).toBe(ref.terminalId);
    expect(replacement.terminal?.generation).toBeGreaterThan(ref.generation);
    await expect(f.rpc.restartDeviceTerminal({ terminal: ref, requestId: "native-restart" }, f.phoneOptions))
      .resolves.toMatchObject({ terminal: { id: ref.terminalId, generation: replacement.terminal!.generation } });
    await f.rpc.closeDeviceTerminal({ terminal: { ...ref, generation: replacement.terminal!.generation } }, f.phoneOptions);
  }, 30_000);
});

type Ref = { targetDeviceId: string; terminalId: string; generation: bigint };

async function fixture(native = false) {
  const directory = await mkdtemp(join(tmpdir(), "joko-device-terminal-"));
  const home = await realpath(directory);
  const store = new OperationalStore(":memory:");
  const connections = new ConnectionManager(store);
  const peers = new DevicePeerOwner({ store, localDesktopHostConnection: connection => connections.isLocalDesktopHostConnection(connection) });
  const ptys: FixturePty[] = [];
  const spawn = native ? undefined : vi.fn((..._args: Parameters<TerminalPtyFactory>) => {
    const pty = new FixturePty();
    ptys.push(pty);
    return pty;
  });
  const terminals = new TerminalProvider({ maximumTerminals: DEVICE_TERMINAL_LIMITS.maximumTerminals,
    maximumTerminalsPerSession: DEVICE_TERMINAL_LIMITS.maximumTerminalsPerSession,
    ...(spawn ? { spawn, shells: async () => [{ id: "fixture", label: "Fixture", executable: process.execPath, args: [], isDefault: true }] } : {}) });
  let release: (() => void) | undefined;
  const owner = new DeviceTerminalOwner({ store, peers, connections, home, terminals, registerCleanup: cleanup => { release = cleanup; } });
  cleanups.push(async () => { try { await owner.dispose(); } finally { release?.(); peers.shutdown(); store.close(); await rm(directory, { recursive: true, force: true }); } });
  const hostKey = "h".repeat(43);
  const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: "4e56f4d8-c6ee-4a17-9a89-56e059b7e592",
    desktopDeviceId: "d6a365ef-ef33-4fb7-a0f1-a02eb57fef75", defaultDeviceName: "Desktop", platform: process.platform, appVersion: "development",
    desktopHostAuthKey: hostKey });
  connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
  const target = { targetDeviceId: desktop.connection.deviceId };
  const harness = createInProcessDevicePeerHarness({ ...target, capabilities: ["remote_desktop"], agent: { handle: async () => ({ outcome: "completed", value: undefined }) } });
  const route = peers.registerRoute(connections.authenticateDevicePeerAgent(`Bearer ${hostKey}`), harness.transport);
  const paired = (name: string) => {
    const challenge = connections.issuePairing(name, { defaultName: name, kind: "mobile", platform: "android" });
    return connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: name });
  };
  const phone = paired("Phone");
  const phoneOptions = { headers: { authorization: `Bearer ${phone.authKey}` } };
  const hostOptions = { headers: { authorization: `Bearer ${desktop.authKey}`, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${hostKey}` } };
  const rpc = createClient(DeviceTerminalService, createRouterTransport(router => router.service(DeviceTerminalService, owner.service())));
  return {
    store, peers, route, phone, owner, ptys, spawn, home, rpc, target, phoneOptions, hostOptions,
    pair: (name: string) => ({ headers: { authorization: `Bearer ${paired(name).authKey}` } }),
    async enable() {
      store.setDeviceRemoteControlEnabled(target.targetDeviceId, true);
      return rpc.setDeviceTerminalSettings({ enabled: true, expectedRevision: 0n }, hostOptions);
    },
    async create(requestId: string, shellId?: string): Promise<Ref> {
      const { terminal } = await rpc.createDeviceTerminal({ ...target, requestId, shellId, initialPalette: palette }, phoneOptions);
      expect(terminal).toMatchObject({ targetId: target.targetDeviceId, sessionId: "", status: TerminalStatus.RUNNING });
      return { ...target, terminalId: terminal!.id, generation: terminal!.generation };
    },
    async watch(terminal: Ref, viewId: string, afterSequence?: bigint) {
      const abort = new AbortController();
      const updates = rpc.watchDeviceTerminal({ terminal, afterSequence, appearance: { palette, viewId, viewRevision: 1n } },
        { ...phoneOptions, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(17_000)]) });
      const frames = (async function* () {
        for await (const response of updates) {
          expect(response.update).toBeDefined();
          yield response.update!;
        }
      })();
      const initial = await readUntil(frames, () => true);
      return { frames, initial, abort, async claim(frame = initial) {
        for (;;) {
          const result = await rpc.claimDeviceTerminalView({ terminal, expectedAppearanceRevision: frame.appearanceRevision,
            appearance: { palette, viewId, viewRevision: 2n } }, phoneOptions);
          if (result.accepted) return;
          frame = await readUntil(frames, observed => observed.appearanceRevision >= result.appearanceRevision);
        }
      } };
    }
  };
}

async function drain(frames: AsyncIterator<WatchTerminalResponse>): Promise<void> {
  while (!(await frames.next()).done) { /* Wait for the guarded stream to retire. */ }
}

async function readUntil(frames: AsyncIterator<WatchTerminalResponse>, accept: (frame: WatchTerminalResponse, text: string) => boolean, initial?: WatchTerminalResponse) {
  let text = "";
  let next = initial === undefined ? await frames.next() : { done: false as const, value: initial };
  while (!next.done) {
    text += next.value.data;
    if (accept(next.value, text)) return next.value;
    next = await frames.next();
  }
  throw new Error("The original device terminal output ended before the expected receipt.");
}

class FixturePty implements TerminalPty {
  readonly write = vi.fn();
  readonly resize = vi.fn();
  readonly pause = vi.fn();
  readonly resume = vi.fn();
  readonly onData = vi.fn(() => ({ dispose() {} }));
  readonly #exits = new Set<Parameters<TerminalPty["onExit"]>[0]>();
  onExit(listener: Parameters<TerminalPty["onExit"]>[0]) {
    this.#exits.add(listener);
    return { dispose: () => { this.#exits.delete(listener); } };
  }
  readonly kill = vi.fn(() => { for (const notify of this.#exits) notify({ exitCode: 0, processExitConfirmed: true }); });
}
