export interface DesktopPowerSaveBlocker {
  readonly start: (type: "prevent-app-suspension") => number;
  readonly stop: (id: number) => void;
  readonly isStarted: (id: number) => boolean;
}

export interface DesktopKeepAwakeController {
  readonly apply: (enabled: boolean) => void;
  readonly setPrivacyScreen: (enabled: boolean) => void;
  readonly isPrivacyScreenActive: () => boolean;
  readonly release: () => void;
  readonly isActive: () => boolean;
}

export function createDesktopKeepAwakeController(
  blocker: DesktopPowerSaveBlocker
): DesktopKeepAwakeController {
  let blockerId: number | undefined;
  let userRequested = false;
  let privacyScreenRequested = false;

  const isActive = (): boolean => {
    if (blockerId === undefined) return false;
    try {
      return blocker.isStarted(blockerId);
    } catch {
      return false;
    }
  };

  const reconcile = (wantActive: boolean): void => {
    if (!wantActive) {
      const id = blockerId;
      if (id === undefined) return;
      if (!blocker.isStarted(id)) {
        blockerId = undefined;
        return;
      }
      blocker.stop(id);
      if (blocker.isStarted(id)) {
        throw new Error("Desktop keep-awake blocker remained active after stop.");
      }
      blockerId = undefined;
      return;
    }
    if (blockerId !== undefined) {
      if (blocker.isStarted(blockerId)) return;
      blockerId = undefined;
    }
    const id = blocker.start("prevent-app-suspension");
    if (!Number.isSafeInteger(id) || id < 0) {
      throw new Error("Desktop keep-awake blocker returned an invalid identifier.");
    }
    blockerId = id;
  };

  const release = (): void => {
    userRequested = false;
    privacyScreenRequested = false;
    const id = blockerId;
    blockerId = undefined;
    if (id === undefined) return;
    try {
      if (blocker.isStarted(id)) blocker.stop(id);
    } catch {
      // Process exit will release a native blocker even if its host vanished.
    }
  };

  return Object.freeze({
    apply: (enabled: boolean): void => {
      if (typeof enabled !== "boolean") throw new TypeError("Desktop keep-awake state must be boolean.");
      const previous = userRequested;
      userRequested = enabled;
      try {
        reconcile(userRequested || privacyScreenRequested);
      } catch (error) {
        userRequested = previous;
        throw error;
      }
    },
    setPrivacyScreen: (enabled: boolean): void => {
      if (typeof enabled !== "boolean") throw new TypeError("Desktop privacy-screen keep-awake state must be boolean.");
      privacyScreenRequested = enabled;
      try {
        reconcile(userRequested || privacyScreenRequested);
      } catch {
        // Privacy screen keep-awake is best-effort and reconciled on next toggle.
      }
    },
    isPrivacyScreenActive: () => privacyScreenRequested,
    release,
    isActive
  });
}
