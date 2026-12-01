import type {
  DesktopMainWindowCloseBehavior,
  DesktopMainWindowCloseSettings,
  DesktopMainWindowCloseSettingsChange
} from "./channels.js";
import { createPortableWindowChoice } from "./portable-window-choice.js";

export function isMainWindowCloseBehavior(value: unknown, platform: string): value is DesktopMainWindowCloseBehavior | null {
  return (platform === "win32" || platform === "linux") &&
    (value === null || value === "quit" || value === (platform === "win32" ? "tray" : "minimize"));
}

export function parseMainWindowCloseSettingsChange(value: unknown, platform: string): DesktopMainWindowCloseSettingsChange {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Main-window close settings require an object.");
  const entry = value as Record<string, unknown>;
  if (Object.keys(entry).sort().join(",") !== "behavior,expectedRevision" ||
    !isMainWindowCloseBehavior(entry["behavior"], platform) ||
    !Number.isSafeInteger(entry["expectedRevision"]) || (entry["expectedRevision"] as number) < 0) {
    throw new TypeError("Main-window close settings are invalid for this platform.");
  }
  return { behavior: entry["behavior"], expectedRevision: entry["expectedRevision"] as number };
}

export interface DesktopMainWindowCloseSettingsStore {
  initialize(): Promise<DesktopMainWindowCloseSettings>;
  get(): DesktopMainWindowCloseSettings;
  set(change: DesktopMainWindowCloseSettingsChange, isCurrent?: () => boolean): Promise<DesktopMainWindowCloseSettings>;
  readPortable(): Promise<{ value?: DesktopMainWindowCloseBehavior | null } | undefined>;
  applySetup(scope: readonly string[], behavior: DesktopMainWindowCloseBehavior | null, check: () => void): Promise<{ copied: boolean; changed: boolean }>;
}

/** Device-local intent, committed before either publication or a close action. */
export function createDesktopMainWindowCloseSettingsStore(path: string, platform: string): DesktopMainWindowCloseSettingsStore {
  let state: DesktopMainWindowCloseSettings = Object.freeze({ behavior: null, revision: 0 });
  let initialization: Promise<DesktopMainWindowCloseSettings> | undefined;
  let writeTail = Promise.resolve();
  const file = createPortableWindowChoice(path, "behavior", null,
    (value): value is DesktopMainWindowCloseBehavior | null => isMainWindowCloseBehavior(value, platform));
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = writeTail.then(work);
    writeTail = result.then(() => undefined, () => undefined);
    return result;
  }
  const initialize = (): Promise<DesktopMainWindowCloseSettings> => {
    initialization ??= file.read().then(current => state = Object.freeze({ behavior: current?.value ?? null, revision: 0 })).catch(() => state);
    return initialization.then(() => state);
  };
  return {
    initialize,
    get: () => state,
    readPortable: () => serialize(async () => {
      const current = await file.read().catch(() => undefined);
      return current && { value: current.value };
    }),
    applySetup: (scope, behavior, check) => serialize(async () => {
      if (!isMainWindowCloseBehavior(behavior, platform)) throw new TypeError("The close behavior is unavailable on this platform.");
      await initialize();
      const result = await file.apply(scope, behavior, check);
      if (result.changed) state = Object.freeze({ behavior, revision: state.revision + 1 });
      return result;
    }),
    set: (input, isCurrent = () => true) => serialize(async () => {
      const change = parseMainWindowCloseSettingsChange(input, platform);
      await initialize();
      const check = () => {
        if (!isCurrent() || change.expectedRevision !== state.revision) throw new Error("Main-window close settings changed. Reload before retrying.");
      };
      check();
      if (state.behavior === change.behavior && (change.behavior !== null || (await file.read())?.value !== null)) return state;
      await file.save(change.behavior, check);
      state = Object.freeze({ behavior: change.behavior, revision: state.revision + 1 });
      return state;
    })
  };
}
