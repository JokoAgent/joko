import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { WaylandIdleClock } from "./wayland-idle.js";
import { PlasmaIdleReader } from "./plasma-idle.js";

function word(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value);
  return b;
}

function event(id: number, opcode: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(id);
  header.writeUInt16LE(opcode, 4);
  header.writeUInt16LE(8 + body.length, 6);
  return Buffer.concat([header, body]);
}

function globalEvent(name: number, iface: string, version: number): Buffer {
  const str = Buffer.from(iface + "\0");
  const padding = Buffer.alloc((4 - str.length % 4) % 4);
  return event(2, 0, Buffer.concat([word(name), word(str.length), str, padding, word(version)]));
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function compositor(variant = "stable") {
  const id = "joko-seat-" + randomUUID();
  const path = process.platform === "win32" ? "\\\\.\\pipe\\" + id : join(tmpdir(), id);
  const state = { now: 90, roundTrips: 0, method: 0, watch: 0, seat: 0, next: Buffer.alloc(0) as Buffer };
  let peer: Socket | undefined;
  const server = createServer(socket => {
    peer = socket;
    socket.on("error", () => {});
    let incoming: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      incoming = Buffer.concat([incoming, chunk]);
      while (incoming.length >= 8) {
        const length = incoming.readUInt16LE(6);
        if (length > incoming.length || !length) return;
        const request = incoming.subarray(0, length);
        incoming = incoming.subarray(length);
        const object = request.readUInt32LE();
        const code = request.readUInt16LE(4);
        if (object === 1 && code === 1) {
          const globals = [globalEvent(8, "wl_seat", 7), globalEvent(34, "wl_shm", 1)];
          if (variant !== "missing") globals.push(globalEvent(9, "ext_idle_notifier_v1", variant === "v1" ? 1 : 3));
          if (variant === "two seats") globals.push(globalEvent(10, "wl_seat", 7));
          const bytes = Buffer.concat(globals);
          socket.write(bytes.subarray(0, 9));
          socket.write(bytes.subarray(9));
        } else if (object === 1 && code === 0) {
          if (variant === "timeout") return;
          const callback = request.readUInt32LE(8);
          state.roundTrips++;
          const response = Buffer.concat([state.next, event(callback, 0, word(0)), event(1, 1, word(callback))]);
          socket.write(response);
          state.next = Buffer.alloc(0);
        } else if (object === 2) {
          if (request.readUInt32LE(8) === 8) {
            state.seat = request.readUInt32LE(length - 4);
            socket.write(event(state.seat, 0, word(variant === "no devices" ? 0 : 3)));
          }
        } else {
          state.method = code;
          state.watch = request.readUInt32LE(8);
          if (variant !== "unknown") socket.write(event(state.watch, 0));
        }
      }
    });
  });
  server.listen(path);
  await once(server, "listening");
  const clock = new WaylandIdleClock(path, () => state.now);
  cleanup.push(async () => {
    clock.close();
    peer?.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { state, clock, path };
}

if (process.env["JOKO_TEST_PLASMA_IDLE"] === "1") it("pairs a real private Plasma bus query with the exact Wayland socket", async () => {
  expect(process.platform).toBe("linux");
  expect(process.env["DBUS_SESSION_BUS_ADDRESS"]).toBeTruthy();
  const child = spawn("/usr/bin/python3", ["../../scripts/ci/private-screen-saver.py"], {
    stdio: ["ignore", "pipe", "inherit"]
  });
  const reader = new AbortController();
  cleanup.push(async () => {
    reader.abort();
    if (child.exitCode === null && !child.signalCode) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
  });
  const [ready] = await once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
  expect(String(ready).trim()).toBe("ready");
  const { clock, state, path } = await compositor();
  const source = new PlasmaIdleReader({
    env: { ...process.env, XDG_CURRENT_DESKTOP: "KDE", WAYLAND_DISPLAY: path, WAYLAND_SOCKET: "" },
    locked: () => false, now: () => state.now, monitor: selected => {
      expect(selected).toBe(path);
      return clock;
    }
  });
  try {
    expect(await source.read(reader.signal)).toBe(0);
    state.now += 800;
    expect(await source.read(reader.signal)).toBe(800);
    state.now += 4_000;
    expect(await source.read(reader.signal)).toBeUndefined();
    expect(clock.closed).toBe(true);
    expect(state.roundTrips).toBe(3);
  } finally { source.close(); }
}, 12_000);

it.each(["stable", "v1"])("measures physical idle only after a sync and consumes a pending resume (%s)", async version => {
  const { clock, state } = await compositor(version);
  expect(await Promise.all([clock.sample(), clock.sample()])).toEqual([0, 0]);
  expect(state.method).toBe(version === "v1" ? 1 : 2);
  expect(state.roundTrips).toBe(2);
  state.now += 3_155;
  expect(await clock.sample()).toBe(3_155);
  state.next = event(state.watch, 1);
  expect(await clock.sample()).toBe(0);
  state.now += 9_000;
  expect(await clock.sample()).toBe(0);
  state.next = event(state.watch, 0);
  expect(await clock.sample()).toBe(0);
  state.now += 3_800;
  expect(await clock.sample()).toBe(3_800);
});

it.each(["two seats", "no devices", "missing", "unknown", "timeout"])("refuses an unverified compositor (%s)", async mode => {
  const { clock } = await compositor(mode);
  expect(await clock.sample()).toBeUndefined();
});

it.each(["new seat", "removed", "capabilities", "duplicate", "malformed", "bad callback"])(
  "retires a previously usable idle sample after %s", async change => {
    const { state, clock } = await compositor();
    expect(await clock.sample()).toBe(0);
    state.now += 5_000;
    state.next = change === "new seat" ? globalEvent(11, "wl_seat", 1)
      : change === "removed" ? event(2, 1, word(9))
      : change === "capabilities" ? event(state.seat, 0, word(1))
      : change === "duplicate" ? event(state.watch, 0)
      : change === "malformed" ? Buffer.alloc(8) : event(1, 1, word(4000));
    expect(await clock.sample()).toBeUndefined();
    expect(clock.closed).toBe(true);
    expect(await clock.sample()).toBeUndefined();
  }
);
