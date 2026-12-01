import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createDesktopKeepAwakeSettingsStore } from "../src/keep-awake-settings.js";
import { createDesktopUpdateAutoSettingsStore } from "../src/update-auto-settings.js";
import { createDesktopUpdateChannelSettingsStore } from "../src/update-channel-settings.js";
import { broadcastDesktopUpdateSettings, type DesktopUpdateSettingsObserver } from "../src/update-settings-broadcast.js";
import { DESKTOP_CHANNELS } from "../src/channels.js";
import {
  broadcastDesktopWindowInteractionSettings,
  createDesktopWindowInteractionSettingsStore,
  type DesktopWindowInteractionSettingsObserver
} from "../src/window-interaction-settings.js";
import { mkdtemp } from "./test-paths.js";

interface BooleanSettingsAdapter {
  readonly initialize: () => Promise<unknown>;
  readonly get: () => unknown;
  readonly set: (enabled: boolean) => Promise<unknown>;
  readonly reset?: () => Promise<unknown>;
}

const CASES: readonly {
  readonly name: string;
  readonly key: string;
  readonly create: (path: string) => BooleanSettingsAdapter;
}[] = [
  {
    name: "keep awake",
    key: "enabled",
    create: (path) => {
      const store = createDesktopKeepAwakeSettingsStore(path);
      return { ...store, set: store.setEnabled };
    }
  },
  {
    name: "activation click",
    key: "swallowActivationClick",
    create: (path) => {
      const store = createDesktopWindowInteractionSettingsStore(path);
      return { ...store, set: store.setSwallowActivationClick };
    }
  },
  {
    name: "idle update relaunch",
    key: "autoRelaunchOnIdle",
    create: (path) => {
      const store = createDesktopUpdateAutoSettingsStore(path);
      return { ...store, set: store.setAutoRelaunchOnIdle };
    }
  },
  {
    name: "beta update channel",
    key: "enableBeta",
    create: (path) => {
      const store = createDesktopUpdateChannelSettingsStore(path);
      return { ...store, set: store.setEnableBeta };
    }
  }
];

describe("device-local boolean settings", () => {
  it("conditionally copies explicit Desktop choices, fences publication, and recovers original counts after a normal reset", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-setup-update-"));
    try {
      const path = join(root, "channel.json"), store = createDesktopUpdateChannelSettingsStore(path);
      expect(await store.readPortable()).toEqual({});
      const scope = ["server", "native-owner", "controller", "connection", "original"];
      let checks = 0;
      await expect(store.applySetup(scope, true, () => { if (++checks > 1) throw new Error("lost owner"); })).rejects.toThrow("lost owner");
      expect(await store.readPortable()).toEqual({});
      await expect(store.applySetup(scope, false, () => {})).resolves.toBe(true);
      expect(await createDesktopUpdateChannelSettingsStore(path).initialize()).toMatchObject({ isCustomized: true, enableBeta: false });
      await store.setEnableBeta(true);
      expect(await store.applySetup(scope, false, () => {})).toBe(true);
      expect(store.get().enableBeta).toBe(true);
      await expect(store.applySetup(scope, true, () => {})).rejects.toThrow("different setting");
      const other = [...scope.slice(0, -1), "second"];
      expect(await store.applySetup(other, false, () => {})).toBe(false);
      await store.reset();
      const reopened = createDesktopUpdateChannelSettingsStore(path);
      expect(await reopened.applySetup(other, false, () => {})).toBe(false);
      expect(await reopened.applySetup(scope, false, () => {})).toBe(true);
      expect(await reopened.readPortable()).toEqual({});
      await writeFile(path, JSON.stringify({ enableBeta: false, other: true }), { mode: 0o600 });
      expect(await reopened.readPortable()).toBeUndefined();
      await expect(reopened.applySetup(["third"], true, () => {})).rejects.toThrow("cannot be read safely");
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ enableBeta: false, other: true });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("default off, persist atomically, and reset customized choices", async () => {
    for (const entry of CASES) {
      const root = await mkdtemp(join(tmpdir(), "joko-device-setting-"));
      const path = join(root, "settings.json");
      try {
        const store = entry.create(path);
        expect(flag(await store.initialize(), entry.key), entry.name).toBe(false);
        expect(flag(await store.set(true), entry.key), entry.name).toBe(true);
        expect(JSON.parse(await readFile(path, "utf8")), entry.name).toEqual({ [entry.key]: true });
        expect(flag(await entry.create(path).initialize(), entry.key), entry.name).toBe(true);

        if (store.reset !== undefined) {
          const reset = await store.reset();
          expect(flag(reset, entry.key), entry.name).toBe(false);
          expect((reset as Record<string, unknown>)["isCustomized"], entry.name).toBe(false);
          await expect(readFile(path, "utf8"), entry.name).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          expect(flag(await store.set(false), entry.key), entry.name).toBe(false);
          expect(flag(await entry.create(path).initialize(), entry.key), entry.name).toBe(false);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  it("fails malformed and non-exact stored shapes closed", async () => {
    for (const entry of CASES) {
      const root = await mkdtemp(join(tmpdir(), "joko-device-setting-invalid-"));
      const path = join(root, "settings.json");
      try {
        for (const value of [
          "{not-json",
          JSON.stringify({ [entry.key]: "yes" }),
          JSON.stringify({ [entry.key]: true, extra: false })
        ]) {
          await writeFile(path, value, { mode: 0o600 });
          expect(flag(await entry.create(path).initialize(), entry.key), entry.name).toBe(false);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  it("rejects non-boolean mutations without changing the in-memory value", async () => {
    for (const entry of CASES) {
      const root = await mkdtemp(join(tmpdir(), "joko-device-setting-type-"));
      const path = join(root, "settings.json");
      try {
        const store = entry.create(path);
        await store.initialize();
        await expect(store.set("yes" as never), entry.name).rejects.toThrow(TypeError);
        expect(flag(store.get(), entry.key), entry.name).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
});

it("broadcasts committed activation-click settings to each live observer independently", () => {
  const failedSend = vi.fn(() => { throw new Error("renderer retired during send"); });
  const laterApplicationSend = vi.fn();
  const inspectorSend = vi.fn();
  const observers: DesktopWindowInteractionSettingsObserver[] = [
    {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: failedSend }
    },
    {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: laterApplicationSend }
    },
    {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: inspectorSend }
    }
  ];
  const settings = Object.freeze({ swallowActivationClick: true });

  expect(() => broadcastDesktopWindowInteractionSettings(
    observers,
    "window-interaction:changed",
    settings
  )).not.toThrow();
  expect(failedSend).toHaveBeenCalledWith("window-interaction:changed", settings);
  expect(laterApplicationSend).toHaveBeenCalledWith("window-interaction:changed", settings);
  expect(inspectorSend).toHaveBeenCalledWith("window-interaction:changed", settings);
});

it.each([
  [DESKTOP_CHANNELS.updateAutoRelaunchSettingsChanged, { autoRelaunchOnIdle: true, isCustomized: true, defaultAutoRelaunchOnIdle: false }],
  [DESKTOP_CHANNELS.updateChannelSettingsChanged, { enableBeta: true, isCustomized: true, defaultEnableBeta: false }]
] as const)("delivers committed update settings on %s despite retired observers", (channel, settings) => {
  const failedSend = vi.fn(() => { throw new Error("retired renderer"); });
  const mainSend = vi.fn();
  const taskSend = vi.fn();
  const observers: DesktopUpdateSettingsObserver[] = [
    { isDestroyed: () => true, get webContents(): never { throw new Error("closed window"); } },
    { isDestroyed: () => { throw new Error("retired window"); }, webContents: { isDestroyed: () => false, send: vi.fn() } },
    { isDestroyed: () => false, webContents: { isDestroyed: () => true, send: vi.fn() } },
    { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: failedSend } },
    { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: mainSend } },
    { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: taskSend } }
  ];
  expect(() => broadcastDesktopUpdateSettings(observers, channel, settings)).not.toThrow();
  expect(mainSend).toHaveBeenCalledExactlyOnceWith(channel, settings);
  expect(taskSend).toHaveBeenCalledExactlyOnceWith(channel, settings);
});

function flag(value: unknown, key: string): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Settings snapshot for ${key} is not an object.`);
  }
  const candidate = (value as Record<string, unknown>)[key];
  if (typeof candidate !== "boolean") throw new Error(`Settings snapshot for ${key} has no boolean value.`);
  return candidate;
}
