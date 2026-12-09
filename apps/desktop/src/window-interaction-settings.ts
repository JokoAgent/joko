import type { DesktopWindowInteractionSettings } from "./channels.js";
import { getLiveWebContents } from "./live-web-contents.js";
import { createPortableWindowChoice } from "./portable-window-choice.js";

const DEFAULT_SWALLOW_ACTIVATION_CLICK = false;

export interface DesktopWindowInteractionSettingsStore {
  readonly initialize: () => Promise<DesktopWindowInteractionSettings>;
  readonly get: () => DesktopWindowInteractionSettings;
  readonly setSwallowActivationClick: (enabled: boolean) => Promise<DesktopWindowInteractionSettings>;
  readPortable(): Promise<{ value?: boolean } | undefined>;
  applySetup(scope: readonly string[], enabled: boolean, check: () => void): Promise<{ copied: boolean; changed: boolean }>;
}

export interface DesktopWindowInteractionSettingsObserver {
  readonly isDestroyed: () => boolean;
  readonly webContents: {
    readonly isDestroyed: () => boolean;
    readonly send: (channel: string, settings: DesktopWindowInteractionSettings) => void;
  } | null | undefined;
}

/** Renderer delivery is an observer effect and cannot reverse a committed setting. */
export function broadcastDesktopWindowInteractionSettings(
  observers: readonly DesktopWindowInteractionSettingsObserver[],
  channel: string,
  settings: DesktopWindowInteractionSettings
): void {
  for (const observer of observers) {
    try {
      const contents = getLiveWebContents(observer);
      if (contents !== null) contents.send(channel, settings);
    } catch {
      // A renderer can retire between inspection and send without changing
      // durable device authority or preventing delivery to later observers.
    }
  }
}

export function createDesktopWindowInteractionSettingsStore(
  path: string
): DesktopWindowInteractionSettingsStore {
  let value = wire(DEFAULT_SWALLOW_ACTIVATION_CLICK);
  let initialization: Promise<DesktopWindowInteractionSettings> | undefined;
  let writeTail = Promise.resolve();
  const file = createPortableWindowChoice(path, "swallowActivationClick", false, (value): value is boolean => typeof value === "boolean");

  const initialize = (): Promise<DesktopWindowInteractionSettings> => {
    if (initialization !== undefined) return initialization;
    initialization = file.read().then(current => value = wire(current?.value ?? DEFAULT_SWALLOW_ACTIVATION_CLICK)).catch(() => value);
    return initialization;
  };

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = writeTail.then(operation, operation);
    writeTail = result.then(() => undefined, () => undefined);
    return result;
  };

  return Object.freeze({
    initialize,
    get: () => value,
    readPortable: () => enqueue(async () => {
      const current = await file.read().catch(() => undefined);
      return current && { value: current.value };
    }),
    applySetup: (scope: readonly string[], enabled: boolean, check: () => void) => enqueue(async () => {
      if (typeof enabled !== "boolean") throw new TypeError("Desktop activation-click setting must be boolean.");
      await initialize();
      const result = await file.apply(scope, enabled, check);
      if (result.changed) value = wire(enabled);
      return result;
    }),
    setSwallowActivationClick: (enabled: boolean) => {
      if (typeof enabled !== "boolean") {
        return Promise.reject(new TypeError("Desktop activation-click setting must be boolean."));
      }
      return enqueue(async () => {
        await initialize();
        await file.save(enabled);
        value = wire(enabled);
        return value;
      });
    }
  });
}

function wire(swallowActivationClick: boolean): DesktopWindowInteractionSettings {
  return Object.freeze({ swallowActivationClick });
}
