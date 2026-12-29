import { createAwayWorkReader, type AwayWorkOptions } from "./away-guard-work.js";
import { execFile } from "node:child_process";
import { release as osRelease } from "node:os";
import { promisify } from "node:util";
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  powerMonitor,
  powerSaveBlocker,
  screen,
  type MenuItemConstructorOptions
} from "electron";
import { readDesktopSettingsJson, writeDesktopSettingsJson } from "./desktop-setup-files.js";
import {
  AWAY_GUARD_DELAY_OPTIONS,
  AWAY_GUARD_PREVIEW_DELAY_MS,
  AwayGuardController,
  awayGuardFailure,
  consoleSessionLocked,
  isAwayGuardAppearance,
  parseAwayGuardSettings,
  type AwayGuardStoredSettings,
  type AwayGuardAppearance,
  isAwayGuardSupportedPlatform,
  type AwayGuardDelaySeconds,
  type AwayGuardFailure,
  type AwayGuardPreviewResult,
  type AwayGuardState
} from "./away-guard.js";
import { buildAwayGuardPrivacyHtml, DesktopAwayGuardOverlay } from "./away-guard-overlay.js";
import { AWAY_GUARD_SETTINGS_BYTES, prepareAwayGuardImage, readAwayGuardImage } from "./away-guard-image.js";
import {
  lockDesktopRemoteDesktopScreen,
  readDesktopRemoteDesktopInputPermission,
  requestDesktopRemoteDesktopInputPermission,
  resolveDesktopRemoteDesktopInputBinary,
  verifyDesktopRemoteDesktopOwner
} from "./remote-desktop-input.js";
import { watchDesktopAwayGuardInput } from "./remote-desktop-privacy-input.js";
import { macLockShortcutReserved, observeMacLockShortcut, reserveMacLockShortcut } from "./mac-lock-shortcut.js";
import { createAwayLockKeys, type AwayLockKeyRuntime } from "./away-guard-lock-keys.js";

const exec = promisify(execFile);
const TICK_MS = 2_000;
const DEFAULT_AWAY_MS = 10 * 60_000;
const DISPLAY_SLEEP_REFRESH_MS = 60_000;
const LOCK_SCREEN_SETTLE_MS = 1_500;

export interface DesktopAwayGuardServiceOptions extends AwayWorkOptions {
  readonly lockKeyRuntime?: AwayLockKeyRuntime;
  readonly settingsPath: string;
  readonly locale: () => string;
  readonly onMenuChanged: () => void;
  readonly onStateChanged: (state: AwayGuardState) => void;
  readonly setPrivacyKeepAwake: (enabled: boolean) => void;
  readonly onExcludedWindows?: (ids: readonly number[]) => void;
}

export interface DesktopAwayGuardService {
  readonly getState: () => Promise<AwayGuardState>;
  readonly setEnabled: (enabled: boolean) => Promise<AwayGuardState>;
  readonly setAppearance: (appearance: AwayGuardAppearance, assertCurrent?: () => void) => Promise<AwayGuardState>;
  readonly chooseImage: (owner: BrowserWindow, assertCurrent: () => void) => Promise<AwayGuardState | "invalidImage">;
  readonly clearImage: (assertCurrent: () => void) => Promise<AwayGuardState>;
  readonly setDelay: (delaySeconds: AwayGuardDelaySeconds | null) => Promise<AwayGuardState>;
  readonly preview: () => Promise<AwayGuardPreviewResult>;
  readonly activateNow: () => Promise<void>;
  readonly coverRemoteExit: (current?: () => boolean) => Promise<void>;
  readonly hostIdle: () => { awayAfterMs: number; keepWhileWorking: boolean; cover: boolean };
  readonly coverLockFailure: (current: () => boolean) => Promise<void>;
  readonly isEnabled: () => boolean;
  readonly isCoverUp: () => boolean;
  readonly configureShortcut: (accelerator: string | null) => boolean;
  readonly setShortcutRecording: (recording: boolean) => void;
  readonly menuItem: () => MenuItemConstructorOptions;
  readonly dispose: () => void;
}

function macPermissionAppPath(platform: string, execPath: string): string | undefined {
  if (platform !== "darwin") return undefined;
  const marker = ".app/";
  const idx = execPath.indexOf(marker);
  return idx >= 0 ? execPath.slice(0, idx + 4) : execPath;
}

export async function createDesktopAwayGuardService(
  options: DesktopAwayGuardServiceOptions
): Promise<DesktopAwayGuardService> {
  const supported = isAwayGuardSupportedPlatform(process.platform, osRelease());
  const saved = await readDesktopSettingsJson(options.settingsPath, AWAY_GUARD_SETTINGS_BYTES).catch(() => undefined);
  const initial: AwayGuardStoredSettings = supported
    ? parseAwayGuardSettings(saved)
    : { enabled: false, delaySeconds: null };
  const image = supported ? await readAwayGuardImage(saved) : undefined;
  type StoredSettings = AwayGuardStoredSettings & { readonly customImageDataUrl?: string };
  let settings: StoredSettings = { ...initial, ...(image ? { customImageDataUrl: image }
    : initial.appearance === "custom" ? { appearance: "default" } : {}) };
  let imageGeneration = 0;
  let stopped = false;
  let screenLocked = false;
  let consoleOnlyLock = false;
  let readingConsole = false;
  let displayAwake: number | null = null;
  let awayAfterMs = DEFAULT_AWAY_MS;
  let displaySleepReadAt = 0;
  let lockTransition = 0;
  let coverLockTransition = 0;
  let lockScreenUp = false;
  let heldUntilLocked = false;
  let releaseLockShortcut: (() => void) | undefined;
  let verification: AbortController | undefined;
  let restoreWindow: BrowserWindow | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let registeredShortcut: { accelerator: string } | undefined;
  let selectedShortcut: string | null = null;
  let shortcutRecording = false;
  let guardGeneration = 0;
  type ManualCover = { shortcut: boolean; controller: AbortController; timer?: ReturnType<typeof setTimeout> };
  let manualCover: ManualCover | undefined;
  let pendingPermission: AbortController | undefined;
  let writeTail = Promise.resolve();

  const zh = (): boolean => options.locale().toLowerCase().startsWith("zh");

  const copy = () => zh() ? {
    status: "隐私屏已开启，本机任务仍在后台继续运行。",
    hint: "按下任意键、点击或滚动将立即锁定此 Mac。",
    lockFailedStatus: "无法自动锁定此 Mac，隐私屏将继续遮挡屏幕。",
    lockFailedHint: "请通过触控 ID 或密码验证身份，或使用系统快捷键手动锁屏。",
    verifyReason: "验证身份以关闭 Joko 隐私屏",
    saveFailure: "无法保存离座保护设置，请重试。",
    permissionFailure: "需要 macOS 辅助功能权限才能启用离座隐私屏。",
    unavailableFailure: "离座隐私屏暂时不可用，请检查辅助功能权限与系统锁屏设置。"
  } : {
    status: "Privacy screen is active while local tasks continue running.",
    hint: "Press a key, click, or scroll to lock this Mac immediately.",
    lockFailedStatus: "Could not lock this Mac automatically; keeping the screen covered.",
    lockFailedHint: "Verify with Touch ID or password, or lock the screen manually.",
    verifyReason: "Verify your identity to dismiss the Joko privacy screen",
    saveFailure: "Could not save Away Guard settings. Try again.",
    permissionFailure: "macOS Accessibility permission is required for the Away Guard privacy screen.",
    unavailableFailure: "Away Guard privacy screen is currently unavailable."
  };

  const restoreFront = (): void => {
    const window = restoreWindow;
    restoreWindow = null;
    if (!window || window.isDestroyed() || screenLocked) return;
    window.show();
    window.focus();
    app.focus({ steal: true });
  };

  // The input helper can confirm the lock before Electron delivers its event.
  // Until the old windows retire, the same overlay cannot own a new cover.
  const lockBlocksCover = (): boolean => screenLocked || settleTimer !== null || heldUntilLocked;
  const stopMasksUnderLockScreen = (): void => {
    if (settleTimer) return;
    lockTransition++;
    cancelManualCover();
    settleTimer = setTimeout(() => {
      settleTimer = null;
      overlay.stop();
    }, LOCK_SCREEN_SETTLE_MS);
    settleTimer.unref?.();
  };

  const lockNow = async (): Promise<boolean> => {
    if (screenLocked) return true;
    try {
      await lockDesktopRemoteDesktopScreen(() => !stopped, AbortSignal.timeout(9_000));
      return true;
    } catch {
      return screenLocked;
    }
  };

  const releaseHeld = (): void => {
    lockTransition++;
    verification?.abort();
    verification = undefined;
    if (!heldUntilLocked) return;
    heldUntilLocked = false;
    releaseLockShortcut?.();
    releaseLockShortcut = undefined;
    stopMasksUnderLockScreen();
  };

  const verifyOwnerOrRetry = async (): Promise<void> => {
    if (verification || !heldUntilLocked || stopped) return;
    const attempt = new AbortController();
    verification = attempt;
    try {
      await overlay.releaseInput();
      if (attempt.signal.aborted) return;
      overlay.lowerForSystemPrompt(true);
      const result = await verifyDesktopRemoteDesktopOwner(copy().verifyReason, attempt.signal);
      // The OS may have locked, unlocked and shown a new cover during authentication.
      if (attempt.signal.aborted) return;
      overlay.lowerForSystemPrompt(false);
      if (result === "verified") {
        heldUntilLocked = false;
        releaseLockShortcut?.();
        releaseLockShortcut = undefined;
        overlay.stop();
        controller?.masksEnded();
        restoreFront();
        return;
      }
      await overlay.rearmInput().catch(() => undefined);
    } finally {
      if (verification === attempt) verification = undefined;
    }
  };

  const holdUntilLocked = (): void => {
    heldUntilLocked = true;
    releaseLockShortcut ??= reserveMacLockShortcut();
    overlay.holdInput();
    const labels = copy();
    void overlay
      .replacePage(buildAwayGuardPrivacyHtml(labels.lockFailedStatus, labels.lockFailedHint))
      .catch(() => undefined);
    void verifyOwnerOrRetry();
  };

  const overlay = new DesktopAwayGuardOverlay({
    html: () => {
      const labels = copy();
      return buildAwayGuardPrivacyHtml(labels.status, labels.hint, settings.appearance, settings.customImageDataUrl);
    },
    excluded: options.onExcludedWindows,
    watchInput: (ended, pointer) => watchDesktopAwayGuardInput(ended, undefined, pointer),
    onEnded: async (helperLocked): Promise<false | void> => {
      const generation = showGeneration;
      const transition = coverLockTransition;
      const locked = helperLocked || transition !== lockTransition || (await lockNow());
      if (stopped || generation !== showGeneration) return false;
      controller?.masksEnded();
      if (transition !== lockTransition && !lockScreenUp) return;
      if (locked) {
        stopMasksUnderLockScreen();
        return false;
      }
      holdUntilLocked();
      return false;
    },
    onHeldInput: () => {
      if (verification || !heldUntilLocked || stopped) return;
      const attempt = new AbortController();
      verification = attempt;
      void lockNow().then((locked) => {
        if (attempt.signal.aborted) return;
        verification = undefined;
        if (locked) releaseHeld();
        else void verifyOwnerOrRetry();
      });
    }
  });

  const refreshDisplaySleep = (): void => {
    if (!supported || Date.now() - displaySleepReadAt < DISPLAY_SLEEP_REFRESH_MS) return;
    displaySleepReadAt = Date.now();
    void Promise.all([
      exec("/usr/bin/pmset", ["-g"], { timeout: 5_000, maxBuffer: 64 * 1024 })
        .then(({ stdout }) => Number(/^\s*displaysleep\s+(\d+)/m.exec(stdout)?.[1]) * 60_000)
        .catch(() => 0),
      exec("/usr/bin/defaults", ["-currentHost", "read", "com.apple.screensaver", "idleTime"], {
        timeout: 5_000,
        maxBuffer: 1024
      })
        .then(({ stdout }) => Number(stdout.trim()) * 1_000)
        .catch(() => 0)
    ]).then((values) => {
      const valid = values.filter((value) => Number.isFinite(value) && value > 0);
      awayAfterMs = valid.length > 0 ? Math.min(...valid) : DEFAULT_AWAY_MS;
    });
  };

  const currentAwayAfterMs = (): number => {
    if (settings.delaySeconds !== null) return settings.delaySeconds * 1_000;
    refreshDisplaySleep();
    return awayAfterMs;
  };

  const notifyFailure = (reason: AwayGuardFailure): void => {
    if (stopped) return;
    const labels = copy();
    void dialog.showMessageBox({
      type: "warning",
      title: "Joko",
      message: reason === "permission" ? labels.permissionFailure : labels.unavailableFailure
    }).catch(() => undefined);
    void emitState();
  };

  const setDisplayAwake = (requested: boolean): void => {
    const awake = requested && !heldUntilLocked && !stopped;
    if (awake && displayAwake === null) {
      displayAwake = powerSaveBlocker.start("prevent-display-sleep");
    } else if (!awake && displayAwake !== null) {
      try { powerSaveBlocker.stop(displayAwake); } catch { /* ignore */ }
      displayAwake = null;
    }
  };

  const { needsDisplay, resetWork } = createAwayWorkReader(options);

  let showGeneration = 0;
  const controller = supported ? new AwayGuardController({
    enabled: () => settings.enabled && !stopped,
    screenLocked: lockBlocksCover,
    msSinceOwnerInput: () => {
      try {
        const idleSeconds = powerMonitor.getSystemIdleTime();
        return Number.isFinite(idleSeconds) && idleSeconds >= 0 ? idleSeconds * 1_000 : null;
      } catch {
        return null;
      }
    },
    awayAfterMs: currentAwayAfterMs,
    needsDisplay,
    keepDisplayAwake: setDisplayAwake,
    showMasks: async (ownerCurrent) => {
      if (heldUntilLocked) {
        if (!screenLocked) throw new Error("DESKTOP_LOCK_PENDING");
        releaseHeld();
      }
      const current = ++showGeneration;
      coverLockTransition = lockTransition;
      restoreWindow = BrowserWindow.getFocusedWindow();
      try {
        await overlay.show(() => !stopped && current === showGeneration && (!ownerCurrent || ownerCurrent()));
      } catch (error) {
        if (!stopped && current === showGeneration) restoreFront();
        throw error;
      }
    },
    coverNewDisplays: () => overlay.extend(),
    lockAndHideMasks: async () => {
      showGeneration++;
      const transition = coverLockTransition;
      const locked =
        transition !== lockTransition
        || (await overlay.monitor?.lock())
        || transition !== lockTransition
        || (await lockNow());
      if (!locked && transition === lockTransition) {
        holdUntilLocked();
        throw new Error("DESKTOP_LOCK_FAILED");
      }
      if (transition !== lockTransition && !lockScreenUp) {
        overlay.stop();
        return;
      }
      stopMasksUnderLockScreen();
    },
    hideMasks: () => {
      showGeneration++;
      if (lockScreenUp || screenLocked) {
        stopMasksUnderLockScreen();
        return;
      }
      overlay.stop();
      restoreFront();
    },
    notifyFailure,
    now: Date.now,
    log: () => undefined
  }) : null;

  const readState = async (
    knownPermission?: "granted" | "missing" | "unknown" | "notRequired"
  ): Promise<AwayGuardState> => {
    if (!supported) {
      return { available: false, enabled: false, delaySeconds: null, appearance: "default", permission: "unknown" };
    }
    const status = knownPermission ?? await readDesktopRemoteDesktopInputPermission(
      () => resolveDesktopRemoteDesktopInputBinary(false)
    );
    return {
      available: true,
      enabled: settings.enabled,
      delaySeconds: settings.delaySeconds,
      appearance: settings.appearance ?? "default",
      ...(settings.customImageDataUrl ? { customImageDataUrl: settings.customImageDataUrl } : {}),
      permissionAppPath: macPermissionAppPath(process.platform, process.execPath),
      ...(settings.enabled && controller?.backgroundFailure !== undefined
        ? { backgroundFailure: controller.backgroundFailure }
        : {}),
      permission:
        status === "granted" || status === "notRequired"
          ? "granted"
          : status === "missing"
            ? "missing"
            : "unknown"
    };
  };

  const emitState = async (
    knownPermission?: "granted" | "missing" | "unknown" | "notRequired"
  ): Promise<AwayGuardState> => {
    const state = await readState(knownPermission);
    if (!stopped) {
      options.onStateChanged(state);
      options.onMenuChanged();
    }
    return state;
  };

  const preparePermission = async (signal?: AbortSignal) => {
    const status = await readDesktopRemoteDesktopInputPermission();
    signal?.throwIfAborted();
    if (status !== "missing") return status;
    const timeout = AbortSignal.timeout(6_000);
    await requestDesktopRemoteDesktopInputPermission(() => !stopped && !signal?.aborted, signal ? AbortSignal.any([signal, timeout]) : timeout)
      .catch(() => undefined);
    signal?.throwIfAborted();
    return readDesktopRemoteDesktopInputPermission();
  };

  const persistSettings = (change: Partial<StoredSettings>, assertCurrent?: () => void): Promise<void> => {
    const pending = writeTail.then(async () => {
      // Merge inside the queue so a rejected edit cannot leak into a later save.
      const next = { ...settings, ...change };
      if (next.appearance === "custom" && !next.customImageDataUrl) throw new TypeError("Invalid privacy screen appearance.");
      if (!next.customImageDataUrl) delete next.customImageDataUrl;
      const requireActive = () => {
        if (stopped) throw new Error("DESKTOP_AWAY_GUARD_SAVE_FAILED");
        assertCurrent?.();
      };
      requireActive();
      await writeDesktopSettingsJson(options.settingsPath, next, requireActive, AWAY_GUARD_SETTINGS_BYTES).catch(() => {
        throw new Error("DESKTOP_AWAY_GUARD_SAVE_FAILED");
      });
      settings = next;
      if (!stopped && change.enabled !== undefined) {
        guardGeneration++;
        if (!next.enabled) resetWork();
        syncShortcut();
        options.setPrivacyKeepAwake(next.enabled);
        if (!next.enabled && controller?.masked) void controller.lockCover("disabled");
        void controller?.tick();
      }
    });
    writeTail = pending.catch(() => undefined);
    return pending;
  };

  const cancelManualCover = (): void => {
    const request = manualCover;
    manualCover = undefined;
    request?.controller.abort();
    if (request?.timer) clearTimeout(request.timer);
  };

  const onLockScreen = (): void => {
    consoleOnlyLock = false;
    resetWork();
    cancelManualCover();
    screenLocked = true;
    lockScreenUp = true;
    releaseHeld();
    controller?.screenLockedNow();
  };

  const onUnlockScreen = (): void => {
    consoleOnlyLock = false;
    cancelManualCover();
    lockKeys?.unlocked();
    screenLocked = false;
    lockScreenUp = false;
    releaseHeld();
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
      overlay.stop();
    }
    restoreFront();
  };

  const onDisplayAdded = (): void => {
    if (heldUntilLocked) {
      const transition = lockTransition;
      void overlay.extend().catch(async () => {
        if (!heldUntilLocked || stopped || transition !== lockTransition) return;
        if (await lockNow() && heldUntilLocked && transition === lockTransition) releaseHeld();
      });
      return;
    }
    void controller?.displaysChanged();
  };

  const answerLockKey = async (): Promise<boolean> => {
    if (screenLocked) return true;
    if (!controller || stopped) return false;
    cancelManualCover();
    const transition = lockTransition;
    const generation = guardGeneration;
    try {
      if (controller.masked) {
        if (await controller.lockCover("lock key") && !heldUntilLocked) return true;
      } else if (!lockBlocksCover()) {
        // A system lock must never be held up by a permission dialog.
        const permission = await readDesktopRemoteDesktopInputPermission();
        if (stopped || screenLocked || lockTransition !== transition) return !stopped;
        if (generation === guardGeneration && settings.enabled && !lockBlocksCover()
          && (permission === "granted" || permission === "notRequired")) {
          await controller.activate();
          if (controller.inputShielded) return true;
        }
      }
    } catch { /* Fall back to the original system lock. */ }
    if (stopped || screenLocked || lockTransition !== transition) return !stopped;
    const locked = await lockNow();
    if (!locked && !stopped && transition === lockTransition) notifyFailure("unavailable");
    return locked;
  };
  const lockKeys = supported && options.lockKeyRuntime ? createAwayLockKeys(options.lockKeyRuntime, answerLockKey) : undefined;
  const syncLockKeys = () => lockKeys?.sync(settings.enabled && !stopped, shortcutRecording, selectedShortcut);
  // Electron may miss a lock while a native cover or verification prompt
  // is frontmost. A probe cannot unlock an OS event or retire a later cover.
  const checkConsole = (initial = false): void => {
    if (stopped || readingConsole || settleTimer || (screenLocked && !consoleOnlyLock)) return;
    if (!initial && !consoleOnlyLock && !controller?.masked && !heldUntilLocked) return;
    const transition = lockTransition, generation = showGeneration;
    readingConsole = true;
    void exec("/usr/sbin/ioreg", ["-n", "Root", "-d1"], { timeout: 5_000, maxBuffer: 1024 * 1024 })
      .then(({ stdout }) => {
        if (stopped || transition !== lockTransition || generation !== showGeneration || settleTimer) return;
        const locked = consoleSessionLocked(stdout, process.getuid?.());
        if (locked === true && !screenLocked && (initial || controller?.masked || heldUntilLocked)) {
          onLockScreen();
          consoleOnlyLock = true;
        } else if (locked === false && consoleOnlyLock) {
          onUnlockScreen();
        }
      })
      .catch(() => undefined)
      .finally(() => { readingConsole = false; });
  };
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  if (supported) {
    options.setPrivacyKeepAwake(settings.enabled);
    checkConsole(true);
    powerMonitor.on("lock-screen", onLockScreen);
    powerMonitor.on("unlock-screen", onUnlockScreen);
    screen.on("display-added", onDisplayAdded);
    tickTimer = setInterval(() => {
      syncLockKeys();
      void controller?.tick();
      checkConsole();
    }, TICK_MS);
    tickTimer.unref?.();
  }

  const activateNow = async (): Promise<void> => {
    if (!supported || !controller || stopped) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    if (controller.masked || lockBlocksCover()) return;
    const transition = lockTransition;
    await preparePermission();
    if (stopped || transition !== lockTransition || lockBlocksCover()) return;
    const permission = await readDesktopRemoteDesktopInputPermission();
    if (stopped || transition !== lockTransition || lockBlocksCover() || controller.masked) return;
    if (permission !== "granted" && permission !== "notRequired") {
      notifyFailure("permission");
      throw new Error("DESKTOP_ACCESSIBILITY_REQUIRED");
    }
    await controller.activate();
  };

  const scheduleManualCover = async (shortcut = false): Promise<void> => {
    if (!supported || !controller || stopped || manualCover || controller.masked || lockBlocksCover()) return;
    const request: ManualCover = { shortcut, controller: new AbortController() };
    manualCover = request;
    try {
      await preparePermission(request.controller.signal);
      if (manualCover !== request) return;
      const permission = await readDesktopRemoteDesktopInputPermission();
      if (manualCover !== request || stopped || lockBlocksCover() || controller.masked) return;
      if (permission !== "granted" && permission !== "notRequired") {
        notifyFailure("permission");
        return;
      }
      request.timer = setTimeout(() => {
        if (manualCover !== request) return;
        manualCover = undefined;
        if (stopped || lockBlocksCover() || controller.masked) return;
        void controller.activate().catch(error => notifyFailure(awayGuardFailure(error)));
      }, AWAY_GUARD_PREVIEW_DELAY_MS);
      request.timer.unref?.();
    } catch (error) {
      if (manualCover === request) notifyFailure(awayGuardFailure(error));
    } finally {
      if (manualCover === request && !request.timer) manualCover = undefined;
    }
  };

  const unregisterShortcut = (): void => {
    if (manualCover?.shortcut) cancelManualCover();
    if (registeredShortcut) {
      const { accelerator } = registeredShortcut;
      registeredShortcut = undefined;
      try { globalShortcut.unregister(accelerator); } catch { /* ignore */ }
    }
  };

  const syncShortcut = (): boolean => {
    if (!supported || stopped) {
      unregisterShortcut();
      return selectedShortcut === null;
    }
    const accelerator = !settings.enabled || shortcutRecording || macLockShortcutReserved(selectedShortcut) ? null : selectedShortcut;
    if (registeredShortcut?.accelerator !== accelerator) unregisterShortcut();
    syncLockKeys();
    if (accelerator === registeredShortcut?.accelerator) return true;
    if (accelerator === null) return true;
    try {
      const registration = { accelerator };
      const ok = globalShortcut.register(accelerator, () => {
        if (registration === registeredShortcut && settings.enabled) void scheduleManualCover(true);
      });
      if (ok) {
        registeredShortcut = registration;
        return true;
      }
    } catch {
      // Fall through to returning false so Settings can display conflict feedback.
    }
    return false;
  };
  const stopObservingLockShortcut = supported ? observeMacLockShortcut(syncShortcut) : undefined;
  syncLockKeys();

  const setEnabled = async (enabled: boolean): Promise<AwayGuardState> => {
    if (!supported || stopped) return readState();
    imageGeneration++;
    pendingPermission?.abort();
    let permission: Awaited<ReturnType<typeof preparePermission>> | undefined;
    if (enabled) {
      const request = new AbortController();
      pendingPermission = request;
      try {
        permission = await preparePermission(request.signal);
        if (request.signal.aborted) return readState();
      } catch (error) {
        if (request.signal.aborted) return readState();
        throw error;
      } finally {
        if (pendingPermission === request) pendingPermission = undefined;
      }
    }
    await persistSettings({ enabled });
    return emitState(permission);
  };

  const setDelay = async (delaySeconds: AwayGuardDelaySeconds | null): Promise<AwayGuardState> => {
    if (!supported || stopped) return readState();
    await persistSettings({ delaySeconds });
    return emitState();
  };

  const preview = async (): Promise<AwayGuardPreviewResult> => {
    if (!supported || !controller || stopped || lockBlocksCover()) return { ok: false, reason: "unavailable" };
    const transition = lockTransition;
    const permission = await preparePermission();
    if (stopped || transition !== lockTransition || lockBlocksCover()) return { ok: false, reason: "unavailable" };
    if (permission === "missing") return { ok: false, reason: "permission" };
    if (permission === "unknown") return { ok: false, reason: "checkFailed" };
    await new Promise<void>((resolve) => setTimeout(resolve, AWAY_GUARD_PREVIEW_DELAY_MS));
    if (stopped || transition !== lockTransition || lockBlocksCover()) return { ok: false, reason: "unavailable" };
    try {
      return (await controller.preview()) ? { ok: true } : { ok: false, reason: "unavailable" };
    } catch (error) {
      return { ok: false, reason: awayGuardFailure(error) };
    }
  };

  const menuSaveFailed = (): void => {
    if (stopped) return;
    options.onMenuChanged();
    void dialog.showMessageBox({ type: "warning", title: "Joko", message: copy().saveFailure }).catch(() => undefined);
  };

  const menuItem = (): MenuItemConstructorOptions => {
    const chinese = zh();
    const delayLabel = (value: AwayGuardDelaySeconds | null): string => {
      if (value === null) return chinese ? "系统延时（未设置时为 10 分钟）" : "System Delay (10 Minutes if Unset)";
      return chinese ? `${value} 秒` : `${value} seconds`;
    };
    return {
      label: chinese ? "离座保护" : "Away Guard",
      submenu: [
        {
          label: chinese ? "立即开启隐私屏" : "Activate Privacy Screen Now",
          click: () => { void scheduleManualCover(); }
        },
        {
          label: chinese ? "立即锁定此 Mac" : "Lock This Mac Now",
          click: () => { void lockNow(); }
        },
        { type: "separator" },
        {
          type: "checkbox",
          label: chinese ? "闲置时用隐私屏代替锁屏" : "Use Privacy Screen When Away",
          checked: settings.enabled,
          click: () => { void setEnabled(!settings.enabled).catch(menuSaveFailed); }
        },
        {
          label: chinese ? "离座延时" : "Away Delay",
          submenu: ([null, ...AWAY_GUARD_DELAY_OPTIONS] as const).map((value) => ({
            type: "radio" as const,
            label: delayLabel(value),
            checked: settings.delaySeconds === value,
            click: () => { void setDelay(value).catch(menuSaveFailed); }
          }))
        }
      ]
    };
  };

  const dispose = (): void => {
    if (stopped) return;
    stopped = true;
    resetWork();
    syncLockKeys();
    showGeneration++;
    controller?.masksEnded();
    stopObservingLockShortcut?.();
    releaseLockShortcut?.();
    releaseLockShortcut = undefined;
    pendingPermission?.abort();
    verification?.abort();
    verification = undefined;
    heldUntilLocked = false;
    cancelManualCover();
    unregisterShortcut();
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = undefined; }
    powerMonitor.removeListener("lock-screen", onLockScreen);
    powerMonitor.removeListener("unlock-screen", onUnlockScreen);
    screen.removeListener("display-added", onDisplayAdded);
    setDisplayAwake(false);
    options.setPrivacyKeepAwake(false);
    overlay.monitor?.lockOnExit();
    overlay.stop();
  };

  return {
    getState: () => readState(),
    setEnabled,
    setDelay,
    setAppearance: async (appearance, assertCurrent) => {
      if (!isAwayGuardAppearance(appearance)) throw new TypeError("Invalid privacy screen appearance.");
      if (!supported || stopped) return readState();
      imageGeneration++;
      await persistSettings({ appearance }, assertCurrent);
      return emitState();
    },
    chooseImage: async (owner, assertCurrent) => {
      const generation = ++imageGeneration;
      const current = () => {
        assertCurrent();
        if (!supported || stopped || generation !== imageGeneration) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      };
      current();
      const picked = await dialog.showOpenDialog(owner, {
        properties: ["openFile"],
        filters: [{ name: zh() ? "隐私屏图片" : "Privacy screen image", extensions: ["png", "jpg", "jpeg", "webp"] }]
      });
      current();
      if (picked.canceled || !picked.filePaths[0]) return readState();
      const customImageDataUrl = await prepareAwayGuardImage(picked.filePaths[0]).catch(() => undefined);
      current();
      if (!customImageDataUrl) return "invalidImage";
      await persistSettings({ appearance: "custom", customImageDataUrl }, current);
      return emitState();
    },
    clearImage: async assertCurrent => {
      if (!supported || stopped) return readState();
      imageGeneration++;
      await persistSettings({ appearance: "default", customImageDataUrl: undefined }, assertCurrent);
      return emitState();
    },
    preview,
    activateNow,
    hostIdle: () => ({
      awayAfterMs: currentAwayAfterMs(), keepWhileWorking: !stopped && settings.enabled && needsDisplay(),
      cover: !stopped && settings.enabled
    }),
    coverRemoteExit: async (current) => {
      if (!controller || stopped || (current && !current())) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      await controller.coverRemoteExit(current);
      if (stopped || (current && !current()) || !controller.inputShielded) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    },
    coverLockFailure: async current => {
      if (!controller || stopped) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      if (!current()) throw new Error("DESKTOP_LEASE_EXPIRED");
      if (lockBlocksCover()) return;
      const transition = lockTransition;
      const valid = () => !stopped && lockTransition === transition && current();
      await controller.coverRemoteExit(valid);
      if (!valid()) throw new Error("DESKTOP_LEASE_EXPIRED");
      if (heldUntilLocked) return;
      if (!controller.inputShielded) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      // Once shown, local verification owns the masks independently of the lease.
      controller.masksEnded();
      setDisplayAwake(false);
      holdUntilLocked();
    },
    isEnabled: () => supported && settings.enabled,
    isCoverUp: () => !stopped && (heldUntilLocked || controller?.inputShielded === true),
    configureShortcut: accelerator => {
      selectedShortcut = accelerator;
      return syncShortcut();
    },
    setShortcutRecording: recording => {
      if (recording === shortcutRecording) return;
      shortcutRecording = recording;
      syncShortcut();
    },
    menuItem,
    dispose
  };
}
