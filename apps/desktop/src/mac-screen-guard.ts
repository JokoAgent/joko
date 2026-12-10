import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { app, dialog, powerMonitor, type MenuItemConstructorOptions } from "electron";
import { readDesktopSettingsJson, writeDesktopSettingsJson } from "./desktop-setup-files.js";
import {
  lockDesktopRemoteDesktopScreen, readDesktopRemoteDesktopInputPermission, requestMacConsoleLock,
  resolveDesktopRemoteDesktopInputBinary
} from "./remote-desktop-input.js";

const choices = ["off", "system", 30, 60, 120, 300] as const;
type Delay = typeof choices[number];
const exec = promisify(execFile);

async function systemDelaySeconds(): Promise<number> {
  const limits = { timeout: 3_000, maxBuffer: 64 * 1024 };
  const [display, saver] = await Promise.all([
    exec("/usr/bin/pmset", ["-g"], limits).then(({ stdout }) =>
      Number(/^\s*displaysleep\s+(\d+)\b/m.exec(stdout)?.[1]) * 60).catch(() => 0),
    exec("/usr/bin/defaults", ["-currentHost", "read", "com.apple.screensaver", "idleTime"], limits)
      .then(({ stdout }) => Number(stdout.trim())).catch(() => 0)
  ]);
  const delays = [display, saver].filter(value => Number.isSafeInteger(value) && value > 0 && value <= 0x7fff_ffff);
  return delays.length ? Math.min(...delays) : 600;
}

/** The local preference owns lock requests only. macOS owns the protected screen
 * and authentication. Remote masks, input leases and display blockers retain their owners. */
export async function installMacScreenGuard(
  path: string, locale: () => string, menuChanged: () => void
): Promise<() => MenuItemConstructorOptions> {
  const saved = await readDesktopSettingsJson(path).catch(() => undefined);
  const stored = saved && typeof saved === "object" && Object.keys(saved).length === 1 && "idleDelay" in saved
    ? saved.idleDelay : undefined;
  let delay: Delay = choices.find(value => value === stored) ?? "off";
  let revision = 0;
  let armedAt = performance.now();
  let stopped = false;
  let writes = 0;
  let writeTail = Promise.resolve();
  let automatic: Promise<boolean> | undefined;
  let manual: Promise<void> | undefined;
  let retryAt = 0;
  let notified = false;
  let systemSeconds = 600;
  let refreshAt = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const zh = () => locale().toLowerCase().startsWith("zh");
  const lockFailure = () => zh()
    ? "macOS 未确认锁屏。请在系统设置的“隐私与安全性”中检查 Joko 的辅助功能权限。"
    : "macOS did not confirm the screen lock. Check Joko’s Accessibility access in Privacy & Security.";
  const showError = (message: string) => {
    if (!stopped) void dialog.showMessageBox({ type: "error", title: "Joko", message }).catch(() => undefined);
  };
  const reset = () => { revision++; armedAt = performance.now(); retryAt = 0; };

  async function checkIdle(current: () => boolean, choice: Exclude<Delay, "off">): Promise<boolean> {
    const state = powerMonitor.getSystemIdleState(1);
    if ((state !== "idle" && state !== "active") || !current()) return false;
    if (choice === "system" && performance.now() >= refreshAt) {
      systemSeconds = await systemDelaySeconds();
      refreshAt = performance.now() + 60_000;
    }
    const seconds = choice === "system" ? systemSeconds : choice;
    if (!current() || performance.now() - armedAt < seconds * 1000) return false;
    // Session activity includes injected input. The signed helper checks HID idle
    // immediately before locking and returns the remaining interval on activity.
    const result = await requestMacConsoleLock(current, new AbortController().signal, seconds);
    if (result === "locked") return true;
    if (current()) {
      const wait = choice === "system" ? Math.min(result.waitSeconds, 60) : result.waitSeconds;
      retryAt = performance.now() + wait * 1000;
    }
    return false;
  }

  function tick(): void {
    if (stopped || delay === "off" || writes || manual || automatic || performance.now() < retryAt) return;
    const generation = revision;
    const current = () => !stopped && revision === generation;
    automatic = checkIdle(current, delay).then(locked => {
      if (locked && current()) { armedAt = performance.now(); notified = false; }
      return locked;
    }).catch(() => {
      if (current()) {
        retryAt = performance.now() + 60_000;
        if (!notified) {
          notified = true;
          showError(lockFailure());
        }
      }
      return false;
    }).finally(() => { automatic = undefined; });
  }

  function schedule(): void {
    clearInterval(timer);
    if (stopped || delay === "off") return;
    timer = setInterval(tick, 2_000);
    timer.unref();
  }

  function lockNow(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (manual) return manual;
    const previous = automatic;
    manual = (async () => {
      if (await previous || stopped) return;
      await lockDesktopRemoteDesktopScreen(() => !stopped, new AbortController().signal);
      armedAt = performance.now();
      notified = false;
    })().catch(() => showError(lockFailure())).finally(() => { manual = undefined; });
    return manual;
  }

  function choose(next: Delay): Promise<void> {
    if (stopped) return Promise.resolve();
    writes++;
    reset();
    writeTail = writeTail.then(async () => {
      if (stopped) return;
      if (next !== "off") {
        const permission = await readDesktopRemoteDesktopInputPermission(() => resolveDesktopRemoteDesktopInputBinary());
        if (stopped) return;
        if (permission !== "granted") {
          showError(zh() ? "请先为 Joko 启用辅助功能权限，再开启自动锁屏。"
            : "Allow Joko in Accessibility settings before enabling automatic locking.");
          return;
        }
      }
      await writeDesktopSettingsJson(path, { idleDelay: next });
      delay = next;
      notified = false;
      refreshAt = 0;
    }).catch(() => showError(zh() ? "无法保存离座保护设置。" : "Could not save the Away Guard setting."))
      .finally(() => {
        writes--;
        if (!stopped) { reset(); schedule(); menuChanged(); }
      });
    return writeTail;
  }

  powerMonitor.on("lock-screen", reset);
  powerMonitor.on("unlock-screen", reset);
  powerMonitor.on("suspend", reset);
  powerMonitor.on("resume", reset);
  app.once("quit", () => {
    stopped = true;
    clearInterval(timer);
    powerMonitor.removeListener("lock-screen", reset);
    powerMonitor.removeListener("unlock-screen", reset);
    powerMonitor.removeListener("suspend", reset);
    powerMonitor.removeListener("resume", reset);
  });
  schedule();

  return () => {
    const chinese = zh();
    const label = (value: Delay): string => {
      if (value === "off") return chinese ? "关闭" : "Off";
      if (value === "system") return chinese ? "系统延时（未设置时为 10 分钟）" : "System Delay (10 Minutes if Unset)";
      return chinese ? `${value} 秒` : `${value} seconds`;
    };
    return { label: chinese ? "离座保护" : "Away Guard", submenu: [
      { label: chinese ? "立即锁定此 Mac" : "Lock This Mac Now", click: lockNow },
      { label: chinese ? "闲置后自动锁屏" : "Automatically Lock When Idle", submenu: choices.map(value => ({
        type: "radio" as const, label: label(value), checked: delay === value, click: () => choose(value)
      })) }
    ] };
  };
}
