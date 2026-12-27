import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { createAwayLockKeys, type AwayLockKeyRuntime } from "./away-guard-lock-keys.js";
import { MAC_LOCK_SHORTCUT, macLockShortcutReserved, reserveMacLockShortcut } from "./mac-lock-shortcut.js";

afterEach(() => vi.useRealTimers());

function fixture() {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { writable: true, writableLength: 0, write: vi.fn() }),
    stderr: { resume() {} },
    kill: vi.fn()
  });
  const register = vi.fn<AwayLockKeyRuntime["register"]>(() => true);
  const unregister = vi.fn();
  const handle = vi.fn(async () => true);
  const resolveBinary = vi.fn(async () => "signed");
  const spawn = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams);
  const keys = createAwayLockKeys({ register, unregister, resolveBinary, spawn, now: Date.now }, handle);
  const sync = (selected: string | null = null, recording = false) => keys.sync(true, recording, selected);
  const stop = () => keys.sync(false, false, null);
  const line = (value: string) => child.stdout.emit("data", Buffer.from(value));
  return { register, unregister, handle, resolveBinary, spawn, child, line, sync, stop };
}

it("debounces both lock controls and acknowledges only a successful press on the original helper", async () => {
  const f = fixture();
  f.sync();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.spawn).toHaveBeenCalledExactlyOnceWith("signed");
  expect(f.register).toHaveBeenCalledExactlyOnceWith(MAC_LOCK_SHORTCUT, expect.any(Function));
  f.line("press 1\nrea");
  expect(f.handle).not.toHaveBeenCalled();
  f.line("dy\npre");
  f.register.mock.calls[0]![1]();
  f.line("ss 2\n");
  await vi.advanceTimersByTimeAsync(800);
  expect(f.handle).toHaveBeenCalledOnce();
  expect(f.child.stdin.write).toHaveBeenCalledExactlyOnceWith("ack 2\n");
  f.handle.mockResolvedValueOnce(false);
  f.line("press 3\n");
  await vi.advanceTimersByTimeAsync(1_200);
  expect(f.child.stdin.write.mock.calls).toEqual([["ack 2\n"], ["ping\n"]]);
  let answer!: (result: boolean) => void;
  f.handle.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  f.line("press 4\n");
  f.stop();
  answer(true);
  await vi.advanceTimersByTimeAsync(1);
  f.register.mock.calls[0]![1]();
  f.line("press 5\n");
  expect(f.handle).toHaveBeenCalledTimes(3);
  expect(f.child.stdin.write).not.toHaveBeenCalledWith("ack 4\n");
  expect(f.child.kill).toHaveBeenCalledOnce();
  f.line("fallback-lock\n");
  expect(macLockShortcutReserved("Control+Cmd+Q")).toBe(true);
  f.child.emit("close");
  expect(macLockShortcutReserved(MAC_LOCK_SHORTCUT)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("yields the system binding for recording, explicit selection and active native lock helpers", async () => {
  const f = fixture();
  f.sync("Command+Control+Q");
  f.sync("Ctrl+Shift+L", true);
  const release = reserveMacLockShortcut();
  try {
    f.sync();
    expect(f.register).not.toHaveBeenCalled();
  } finally { release(); }
  f.sync();
  f.sync("Ctrl+Shift+L");
  expect(f.register).toHaveBeenCalledOnce();
  f.sync("Ctrl+CmdOrCtrl+Q");
  expect(f.unregister).toHaveBeenCalledExactlyOnceWith(MAC_LOCK_SHORTCUT);
  f.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.spawn).not.toHaveBeenCalled();
});

it("backs off a refused binding and failed startup, but recovers a ready helper on the following tick", async () => {
  const f = fixture();
  f.register.mockReturnValueOnce(false);
  f.resolveBinary.mockRejectedValueOnce(new Error("not ready"));
  f.sync();
  await vi.advanceTimersByTimeAsync(59_999);
  f.sync();
  expect(f.register).toHaveBeenCalledOnce();
  expect(f.resolveBinary).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  f.sync();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.register).toHaveBeenCalledTimes(2);
  f.line("ready\n");
  f.child.emit("close");
  f.sync();
  expect(f.resolveBinary).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2_000);
  f.sync();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.resolveBinary).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.child.kill).toHaveBeenCalledOnce();
  f.child.emit("close");
  f.stop();
});
