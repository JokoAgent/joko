import type { BrowserWindow, Rectangle, Screen } from "electron";
import type windowStateKeeper from "electron-window-state";
import type { WindowGeometryDefaults } from "./window-layout-reset.js";

const windowsMainMinimum = { minWidth: 800, minHeight: 600 };
const fillTolerance = 2;

function validBounds(bounds: Rectangle): boolean {
  return [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger)
    && bounds.width > 0 && bounds.height > 0;
}

function fillsWorkArea(bounds: Rectangle, area: Rectangle): boolean {
  return Math.abs(bounds.x - area.x) <= fillTolerance && Math.abs(bounds.y - area.y) <= fillTolerance
    && Math.abs(bounds.width - area.width) <= fillTolerance && Math.abs(bounds.height - area.height) <= fillTolerance;
}

function usableRestoreBounds(bounds: Rectangle, area: Rectangle): boolean {
  return validBounds(bounds) && bounds.width >= windowsMainMinimum.minWidth && bounds.height >= windowsMainMinimum.minHeight
    && bounds.x >= area.x && bounds.y >= area.y && bounds.x + bounds.width <= area.x + area.width
    && bounds.y + bounds.height <= area.y + area.height && !fillsWorkArea(bounds, area);
}

/** Some older Windows sessions saved the whole work area as the ordinary restore rectangle. */
export function planMainWindowStartup(
  state: Pick<windowStateKeeper.State, "x" | "y" | "width" | "height" | "isMaximized" | "isFullScreen" | "manage" | "saveState">,
  options: {
    readonly platform: NodeJS.Platform;
    readonly savedMaximized: boolean;
    readonly defaults: WindowGeometryDefaults;
    readonly workArea: (bounds: Rectangle) => Rectangle;
  }
) {
  const { x, y, width, height } = state;
  const saved = { x, y, width, height };
  const explicitRestore = options.platform === "win32" && options.savedMaximized && !state.isMaximized;
  const replacement = (): { bounds: Rectangle; area: Rectangle } | undefined => {
    // Missing flags can be the keeper's first-run or disconnected-display defaults.
    if (options.platform !== "win32" || options.savedMaximized || state.isMaximized !== false
      || state.isFullScreen !== false || !validBounds(saved)) return;
    let area: Rectangle;
    try { area = options.workArea(saved); } catch { return; }
    if (!validBounds(area) || !fillsWorkArea(saved, area)) return;
    // A user restoring this frame and quitting must not trigger the same repair again.
    const w = Math.max(windowsMainMinimum.minWidth, Math.min(options.defaults.width, area.width - fillTolerance - 1));
    const h = Math.max(windowsMainMinimum.minHeight, Math.min(options.defaults.height, area.height - fillTolerance - 1));
    const bounds = {
      x: Math.max(area.x, Math.min(x, area.x + area.width - w)),
      y: Math.max(area.y, Math.min(y, area.y + area.height - h)),
      width: w, height: h
    };
    return usableRestoreBounds(bounds, area) ? { bounds, area } : undefined;
  };
  const repair = replacement();
  return {
    bounds: { ...(repair?.bounds ?? saved), ...windowsMainMinimum, minWidth: options.platform === "darwin" ? 360 : windowsMainMinimum.minWidth },
    manage(view: BrowserWindow): void {
      state.manage(view);
      if ((!explicitRestore && !repair) || view.isDestroyed() || view.isMaximized() || view.isFullScreen() || view.isMinimized()) return;
      if (repair) {
        // The keeper only updates its normal rectangle before maximize. Use the same
        // Inspector-aware view for both operations, and reject a failed native placement.
        try {
          if (!usableRestoreBounds(view.getBounds(), repair.area)) return;
          state.saveState(view);
          if (!usableRestoreBounds(state, repair.area)) return;
        } catch { return; }
      }
      view.maximize();
    }
  };
}

/** AppKit can widen an ordinary compact window while restoring it from the Dock. */
export function installMacMainWindowWidthRecovery(window: BrowserWindow, workArea: (bounds: Rectangle) => Rectangle): void {
  let compact: { readonly width: number; readonly area: Rectangle } | undefined;
  const isOrdinary = () => !window.isDestroyed() && !window.isMaximized() && !window.isFullScreen() && !window.isSimpleFullScreen();
  window.on("minimize", () => {
    compact = undefined;
    if (!isOrdinary()) return;
    const bounds = window.getNormalBounds();
    const [minimumWidth] = window.getMinimumSize();
    if (validBounds(bounds) && minimumWidth !== undefined && bounds.width >= minimumWidth
      && bounds.width < windowsMainMinimum.minWidth) {
      compact = { width: bounds.width, area: workArea(bounds) };
    }
  });
  window.on("restore", () => {
    const before = compact;
    compact = undefined;
    if (!before || !isOrdinary() || window.isMinimized()) return;
    const bounds = window.getBounds();
    if (bounds.width <= before.width || !validBounds(bounds)) return;
    const area = workArea(bounds);
    if (area.x !== before.area.x || area.y !== before.area.y || area.width !== before.area.width || area.height !== before.area.height
      || bounds.x < area.x || bounds.x + before.width > area.x + area.width) return;
    const [minimumWidth] = window.getMinimumSize();
    if (minimumWidth !== undefined && before.width >= minimumWidth) window.setBounds({ ...bounds, width: before.width });
  });
}

const displaySettleMs = 300;
const displayTransitionMs = 2_000;
const restoreGestureMs = 500;
const WM_SYSCOMMAND = 0x0112;
const SC_RESTORE = 0xf120;
const WM_NCLBUTTONDBLCLK = 0x00a3;
const HTCAPTION = 2;

/** Correlate an actual Windows restore with a nearby display reconfiguration. */
export function installWindowsMainWindowMaximizeRecovery(window: BrowserWindow, screen: Screen): () => void {
  let displayChangedAt = -Infinity;
  let unmaximizedAt = -Infinity;
  let userRestoreAt = -Infinity;
  let reapplyTimer: ReturnType<typeof setTimeout> | undefined;

  const available = (): boolean => !window.isDestroyed() && window.isVisible() && !window.isMinimized() && !window.isFullScreen();

  const cancelTimer = (): void => {
    clearTimeout(reapplyTimer);
    reapplyTimer = undefined;
  };

  const clearTransition = (): void => {
    cancelTimer();
    displayChangedAt = unmaximizedAt = userRestoreAt = -Infinity;
  };

  const scheduleRecovery = (): void => {
    cancelTimer();
    reapplyTimer = setTimeout(() => {
      reapplyTimer = undefined;
      if (available() && !window.isMaximized()) window.maximize();
    }, displaySettleMs);
  };

  const onDisplayChange = (): void => {
    if (!available()) return;
    const at = performance.now();
    if (window.isMaximized()) displayChangedAt = at;
    else if (reapplyTimer !== undefined || at - unmaximizedAt <= displayTransitionMs) {
      displayChangedAt = at;
      scheduleRecovery();
    }
  };

  const onUnmaximize = (): void => {
    const at = performance.now();
    if (!available() || at - userRestoreAt <= restoreGestureMs) {
      clearTransition();
      return;
    }
    unmaximizedAt = at;
    userRestoreAt = -Infinity;
    if (at - displayChangedAt <= displayTransitionMs) scheduleRecovery();
  };

  const noteUserRestore = (): void => {
    if (available() && window.isMaximized()) userRestoreAt = performance.now();
  };

  const onManualBoundsChange = (): void => {
    if (window.isMaximized()) noteUserRestore();
    // Windows can report the start of a manual drag after the unmaximize event.
    else if (performance.now() - unmaximizedAt <= restoreGestureMs) clearTransition();
  };

  screen.on("display-added", onDisplayChange);
  screen.on("display-removed", onDisplayChange);
  screen.on("display-metrics-changed", onDisplayChange);
  window.on("unmaximize", onUnmaximize);
  window.on("maximize", () => {
    cancelTimer();
    unmaximizedAt = userRestoreAt = -Infinity;
  });
  window.on("hide", clearTransition);
  window.on("minimize", clearTransition);
  window.on("enter-full-screen", clearTransition);
  window.on("will-move", onManualBoundsChange);
  window.on("will-resize", onManualBoundsChange);
  window.hookWindowMessage(WM_SYSCOMMAND, (command) => {
    if (command.length >= 4 && (command.readUInt32LE() & 0xfff0) === SC_RESTORE) noteUserRestore();
  });
  window.hookWindowMessage(WM_NCLBUTTONDBLCLK, (hit) => {
    if (hit.length >= 4 && hit.readUInt32LE() === HTCAPTION) noteUserRestore();
  });
  window.webContents.on("before-input-event", (_event, input) => {
    if (input.type === "keyDown" && !input.isAutoRepeat && input.key === "ArrowDown" &&
      (input.meta || input.modifiers.includes("meta") || input.modifiers.includes("command"))) noteUserRestore();
  });
  window.once("closed", () => {
    clearTransition();
    screen.removeListener("display-added", onDisplayChange);
    screen.removeListener("display-removed", onDisplayChange);
    screen.removeListener("display-metrics-changed", onDisplayChange);
  });
  return noteUserRestore;
}
