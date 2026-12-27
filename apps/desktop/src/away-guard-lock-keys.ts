import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { MAC_LOCK_SHORTCUT, isMacLockShortcut, macLockShortcutReserved, reserveMacLockShortcut } from "./mac-lock-shortcut.js";

export interface AwayLockKeyRuntime {
  readonly register: (accelerator: string, handler: () => void) => boolean;
  readonly unregister: (accelerator: string) => void;
  readonly resolveBinary: () => Promise<string>;
  readonly spawn: (binary: string) => ChildProcessWithoutNullStreams;
  readonly now: () => number;
}

const RETRY_MS = 60_000;
const HEARTBEAT_MS = 2_000;
const DEBOUNCE_MS = 800;

// Only the dedicated lock button reaches this process. The signed helper
// locks the console itself unless this exact press was handled successfully.
export function createAwayLockKeys(runtime: AwayLockKeyRuntime, handle: () => Promise<boolean>) {
  let enabled = false;
  let binding: (() => void) | undefined;
  let bindingRetry = 0;
  let starting: object | undefined;
  let helper: ChildProcessWithoutNullStreams | undefined;
  let helperRetry = 0;
  let last: { at: number; answered: Promise<boolean> } | undefined;

  const press = () => {
    const at = runtime.now();
    if (last && at >= last.at && at - last.at < DEBOUNCE_MS) return last.answered;
    const answered = handle().catch(() => false);
    last = { at, answered };
    return answered;
  };
  const syncBinding = (wanted: boolean) => {
    if (!wanted) {
      if (!binding) return;
      binding = undefined;
      try { runtime.unregister(MAC_LOCK_SHORTCUT); } catch { /* Already released. */ }
      return;
    }
    if (binding || runtime.now() < bindingRetry) return;
    const active = () => { if (binding === active) void press(); };
    try {
      if (runtime.register(MAC_LOCK_SHORTCUT, active)) {
        binding = active;
        return;
      }
    } catch { /* The system may own it. Retry on the normal service tick. */ }
    bindingRetry = runtime.now() + RETRY_MS;
  };

  const start = async () => {
    if (helper || starting || runtime.now() < helperRetry) return;
    const attempt = starting = {};
    let child: ChildProcessWithoutNullStreams;
    try {
      const binary = await runtime.resolveBinary();
      if (starting !== attempt) return;
      child = runtime.spawn(binary);
    } catch {
      if (starting === attempt) helperRetry = runtime.now() + RETRY_MS;
      return;
    } finally {
      if (starting === attempt) starting = undefined;
    }
    helper = child;
    let ready = false;
    let closed = false;
    let buffer = "";
    let fallback: (() => void) | undefined;
    const write = (value: string) => {
      if (child !== helper || !child.stdin.writable) return;
      if (child.stdin.writableLength > 1024) child.kill();
      else child.stdin.write(value + "\n");
    };
    const ping = setInterval(() => write("ping"), HEARTBEAT_MS);
    ping.unref?.();
    const startup = setTimeout(() => { if (!ready && child === helper) child.kill(); }, 5_000);
    startup.unref?.();
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.on("error", () => {}); // Node also emits close on a failed spawn.
    child.stdout.on("data", (chunk: Buffer) => {
      if (closed) return;
      buffer += chunk.toString("utf8");
      if (buffer.length > 1024) {
        buffer = "";
        child.kill();
        return;
      }
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        if (line === "fallback-lock") {
          // A retiring helper may still have an unanswered system lock.
          fallback ??= reserveMacLockShortcut();
        } else if (child === helper && enabled && !fallback) {
          if (line === "ready") ready = true;
          else if (ready && /^press [1-9][0-9]{0,15}$/u.test(line)) {
            const id = line.slice(6);
            void press().then(ok => { if (ok && !fallback) write("ack " + id); });
          }
        }
      }
    });
    child.once("close", () => {
      closed = true;
      clearTimeout(startup);
      clearInterval(ping);
      if (child === helper) {
        helper = undefined;
        helperRetry = runtime.now() + (ready ? HEARTBEAT_MS : RETRY_MS);
      }
      fallback?.();
    });
  };

  return {
    unlocked(): void { last = undefined; },
    sync(on: boolean, recording: boolean, selected: string | null): void {
      enabled = on;
      syncBinding(on && !recording && !isMacLockShortcut(selected) && !macLockShortcutReserved(MAC_LOCK_SHORTCUT));
      if (on) void start();
      else {
        starting = undefined;
        last = undefined;
        const old = helper;
        helper = undefined;
        old?.kill();
      }
    }
  };
}
