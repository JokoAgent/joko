import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMacHandoffDriver, isSecureInputTarget } from "./input-handoff-macos-driver.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn }));
vi.mock("./input-handoff-window-capture.js", () => ({}));
vi.mock("./remote-desktop-input.js", () => ({
  resolveDesktopRemoteDesktopInputBinary: async () => "/fixture/input"
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => Object.defineProperty(process, "platform", { ...platform, value: "darwin" }));
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  spawn.mockReset();
});

function helper(reply: string, exitCode = 0, pending?: AbortController) {
  const received = vi.fn();
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter(), stdin = new PassThrough(), stdout = new PassThrough();
    stdin.once("data", data => {
      received(JSON.parse(data.toString()));
      stdout.write(reply);
      if (pending) pending.abort();
      else queueMicrotask(() => child.emit("close", exitCode));
    });
    return Object.assign(child, { stdin, stdout, stderr: new PassThrough(),
      kill: () => queueMicrotask(() => child.emit("close", null)) });
  });
  return received;
}

it.each([true, false])("accepts only an explicit secure=%s verdict for the requested field", async secure => {
  const request = helper(JSON.stringify({ secure }));
  await expect(isSecureInputTarget({ pid: 80, point: { x: -40, y: 30 } })).resolves.toBe(secure);
  expect(request).toHaveBeenCalledExactlyOnceWith({ op: "secure", pid: 80, point: [-40, 30] });
});

it.each([
  ["permission", 2], ["locked", 2], ["unavailable", 0], ["null", 0], ["{}", 0],
  ['{"error":"focus_failed"}', 0], ['{"secure":false,"error":"target_gone"}', 0],
  ['{"secure":false}', 2], ['{"secure":"false"}', 0]
] as const)("refuses an unavailable field check (%s, exit %s)", async (reply, code) => {
  helper(reply, code);
  await expect(isSecureInputTarget({ pid: 80 })).rejects.toThrow("SECURE_PROBE_UNAVAILABLE");
});

it("rejects a missing process or invalid point without falling back to the focused control", async () => {
  for (const pid of [0, -1, 1.5, 2 ** 31]) await expect(isSecureInputTarget({ pid })).rejects.toThrow("INVALID_TARGET");
  await expect(isSecureInputTarget({ pid: 80, point: { x: NaN, y: 3 } })).rejects.toThrow("INVALID_TARGET");
  expect(spawn).not.toHaveBeenCalled();
});

it("recovers temporary page access on cancellation using only the original process launch receipt", async () => {
  const cancel = new AbortController();
  const snapshot = helper("page_access 1700000000123\n", 0, cancel);
  const restore = helper('{"ok":true}');
  const window = { index: 1, title: "Sign in", windowId: 95 };
  await expect(createMacHandoffDriver(cancel.signal).snapshot(80, window, true)).rejects.toThrow("RETIRED");
  expect(snapshot).toHaveBeenCalledExactlyOnceWith({ op: "snapshot", pid: 80, window, exposePage: true });
  expect(restore).toHaveBeenCalledExactlyOnceWith({ op: "restorePageAccess", pid: 80, launchTime: 1700000000123 });
  expect(spawn).toHaveBeenCalledTimes(2);
});
