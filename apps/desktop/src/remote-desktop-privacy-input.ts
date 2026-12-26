import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolveDesktopRemoteDesktopInputBinary } from "./remote-desktop-input.js";
import { reserveMacLockShortcut } from "./mac-lock-shortcut.js";

export interface PrivacyInputMonitor {
  confirm(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
}

/** The existing signed helper runs in a separate, mask-owned observation mode.
 * Only fixed status words cross stdout; no key, text or pointer data leaves it.
 * Native hooks consume the initiating physical input, then fence injected input
 * before the local dialog opens. EOF/watchdog always unhooks.
 */
export async function watchDesktopRemoteDesktopPrivacyInput(
  localInput: () => void,
  failed: () => void,
  signal: AbortSignal,
  runtime = {
    resolveBinary: resolveDesktopRemoteDesktopInputBinary,
    spawn: (binary: string): ChildProcessWithoutNullStreams =>
      spawn(binary, ['--privacy-input'], { stdio: 'pipe', windowsHide: true }),
  },
): Promise<PrivacyInputMonitor> {
  if (signal.aborted) throw new Error("REMOTE_DESKTOP_PRIVACY_EXPIRED");
  const binary = await runtime.resolveBinary();
  if (signal.aborted) throw new Error("REMOTE_DESKTOP_PRIVACY_EXPIRED");
  const child = runtime.spawn(binary);
  // Process close proves the OS has removed its hooks, unlike merely sending EOF.
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let stopped = false;
  let buffer = '';
  let pending: { expected: string; done(error?: Error): void } | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (stopped) return closed;
    stopped = true;
    clearInterval(heartbeat);
    pending?.done(new Error('REMOTE_DESKTOP_PRIVACY_FAILED'));
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 1000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
    return closed;
  };
  const fail = () => {
    if (stopped) return;
    stop();
    failed();
  };
  const wait = (expected: string, command?: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (stopped || pending) return reject(new Error('REMOTE_DESKTOP_PRIVACY_FAILED'));
      const timer = setTimeout(fail, 5000);
      pending = {
        expected,
        done(error) {
          clearTimeout(timer);
          pending = undefined;
          error ? reject(error) : resolve();
        },
      };
      if (command) child.stdin.write(`${command}\n`);
    });
  const ready = wait('ready');
  child.stderr.resume();
  child.on('error', fail);
  child.on('exit', fail);
  child.stdin.on('error', fail);
  child.stdout.on('data', (data: Buffer) => {
    if (stopped) return;
    buffer += data.toString();
    if (buffer.length > 1024) return fail();
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line === pending?.expected) pending.done();
      else if (line === 'local-input') localInput();
      else return fail();
    }
  });
  heartbeat = setInterval(() => {
    if (child.stdin.writableLength > 1024) fail();
    else child.stdin.write('ping\n');
  }, 1000);
  const cancelled = () => { void stop(); };
  signal.addEventListener("abort", cancelled, { once: true });
  try {
    if (signal.aborted) cancelled();
    await ready;
    if (signal.aborted) throw new Error("REMOTE_DESKTOP_PRIVACY_EXPIRED");
    return {
      confirm: () => wait('confirmed', 'confirm'),
      resume: () => wait('ready', 'resume'),
      stop,
    };
  } catch (error) {
    await stop();
    if (signal.aborted) throw new Error("REMOTE_DESKTOP_PRIVACY_EXPIRED");
    throw error;
  } finally {
    signal.removeEventListener("abort", cancelled);
  }
}

export interface AwayGuardInputMonitor extends PrivacyInputMonitor {
  lock(): Promise<boolean>;
  lockOnExit(): void;
}

export interface AwayGuardInputRuntime {
  resolveBinary(): Promise<string>;
  spawn(binary: string): ChildProcessWithoutNullStreams;
}

/**
 * Watches physical local input while Away Guard privacy screen covers the display.
 * Synthetic/injected input passes untouched so local agents can keep running;
 * physical input triggers an immediate OS lock from inside the helper.
 */
export async function watchDesktopAwayGuardInput(
  ended: (locked: boolean, failure?: string) => void,
  lockingBecause: (reason: string) => void = () => {},
  pointer: () => void = () => {},
  runtime: AwayGuardInputRuntime = {
    resolveBinary: resolveDesktopRemoteDesktopInputBinary,
    spawn: (binary: string): ChildProcessWithoutNullStreams =>
      spawn(binary, ["--away-guard"], { stdio: "pipe", windowsHide: true })
  }
): Promise<AwayGuardInputMonitor> {
  const binary = await runtime.resolveBinary();
  const release = reserveMacLockShortcut();
  let child: ChildProcessWithoutNullStreams;
  try { child = runtime.spawn(binary); }
  catch (error) { release(); throw error; }
  let finished = false;
  const closed = new Promise<void>((resolve) => child.once("close", () => {
    finished = true;
    release();
    resolve();
  }));
  let locked = false;
  let failure: string | undefined;
  let lockRequested = false;
  let watching = false;
  let reported = false;
  let lockedNow: (() => void) | undefined;
  const lockConfirmed = new Promise<void>((resolve) => {
    lockedNow = resolve;
  });
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const report = (): void => {
    if (reported || !watching) return;
    reported = true;
    clearInterval(heartbeat);
    if (!locked && (failure || lockRequested)) ended(false, failure ?? "unconfirmed");
    else ended(locked);
  };
  let buffer = "";
  let settleReady: ((error?: Error) => void) | undefined;
  const readyPromise = new Promise<void>((resolve, reject) => {
    settleReady = (error) => {
      settleReady = undefined;
      if (error) reject(error);
      else resolve();
    };
  });
  const readyTimer = setTimeout(
    () => settleReady?.(new Error("DESKTOP_PRIVACY_UNAVAILABLE")),
    5_000
  );
  readyTimer.unref?.();
  const write = (command: string): void => {
    if (child.stdin.writable) child.stdin.write(`${command}\n`);
  };
  heartbeat = setInterval(() => write("ping"), 1_000);
  heartbeat.unref?.();
  child.stderr.resume();
  child.stdin.on("error", () => {});
  child.on("error", () => settleReady?.(new Error("DESKTOP_PRIVACY_UNAVAILABLE")));
  child.stdout.on("data", (data: Buffer) => {
    buffer += data.toString();
    if (buffer.length > 1_024) buffer = "";
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line === (process.platform === "win32" ? "away-ready" : "ready")) {
        settleReady?.();
      } else if (/^reason [a-z-]{1,16}$/u.test(line)) {
        lockingBecause(line.slice("reason ".length));
      } else if (line === "pointer") {
        if (!locked) pointer();
      } else if (/^lock-failed( [a-z-]{1,16})?$/u.test(line)) {
        failure = line.slice("lock-failed ".length) || "unknown";
        if (process.platform !== "win32") finished = true;
      } else if (line === "locked") {
        finished = true;
        locked = true;
        lockedNow?.();
        report();
      } else if (line === "permission") {
        finished = true;
        settleReady?.(new Error("DESKTOP_ACCESSIBILITY_REQUIRED"));
      } else if (line === "error" || line === "released") {
        finished = true;
      }
    }
  });
  void closed.then(() => {
    clearTimeout(readyTimer);
    clearInterval(heartbeat);
    settleReady?.(new Error("DESKTOP_PRIVACY_UNAVAILABLE"));
    report();
  });
  const finish = (command: "lock" | "release", timeoutMs: number): Promise<void> => {
    if (locked) return Promise.resolve();
    if (command === "lock") lockRequested = true;
    write(command);
    let timer: ReturnType<typeof setTimeout>;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        if (process.platform === "win32" && command === "lock") resolve();
        else child.kill();
      }, timeoutMs);
      timer.unref?.();
    });
    return Promise.race([closed, lockConfirmed, timedOut]).finally(() => clearTimeout(timer));
  };
  try {
    await readyPromise;
    if (finished) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  }
  watching = true;
  return {
    confirm: () => Promise.reject(new Error("DESKTOP_PRIVACY_UNAVAILABLE")),
    resume: () => Promise.reject(new Error("DESKTOP_PRIVACY_UNAVAILABLE")),
    stop: () => finish("release", 2_000),
    lock: async () => {
      await finish("lock", 8_000);
      return locked;
    },
    lockOnExit: () => {
      lockRequested = true;
      write("lock");
    }
  };
}
