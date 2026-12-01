import { createHash } from "node:crypto";
import { join } from "node:path";
import { create, toBinary } from "@bufbuild/protobuf";
import { desktopCloseBehaviorChoice, desktopWindowSetupPatch, SetupDesktopWindowBehaviorSettingSchema, type SetupDesktopWindowBehaviorSetting } from "@joko/contracts";
import type { DesktopMainWindowCloseSettings, DesktopWindowInteractionSettings } from "./channels.js";
import type { DesktopMainWindowCloseSettingsStore } from "./window-close-settings.js";
import type { DesktopWindowInteractionSettingsStore } from "./window-interaction-settings.js";
import { desktopSetupKey, readDesktopSettingsJson, writeDesktopSettingsJson } from "./desktop-setup-files.js";

const pendingIntents = new Map<string, Promise<void>>();
async function bindOriginal(directory: string, scope: readonly string[], group: SetupDesktopWindowBehaviorSetting, check: () => void) {
  const key = desktopSetupKey([...scope, "windowBehavior"]), path = join(directory, key + ".json");
  const body = createHash("sha256").update(toBinary(SetupDesktopWindowBehaviorSettingSchema, group)).digest("hex");
  const work = (pendingIntents.get(path) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    check();
    const saved = await readDesktopSettingsJson(path);
    if (saved === undefined) await writeDesktopSettingsJson(path, { key, body }, check);
    else if (!saved || typeof saved !== "object" || !("key" in saved) || saved.key !== key || !("body" in saved) || saved.body !== body) {
      throw new Error("The original native window operation has a different body.");
    }
  });
  pendingIntents.set(path, work);
  try { await work; } finally { if (pendingIntents.get(path) === work) pendingIntents.delete(path); }
}

export function createDesktopWindowSetupPort(options: {
  platform: string; receiptDirectory: string; interaction(): DesktopWindowInteractionSettingsStore; close(): DesktopMainWindowCloseSettingsStore;
  notifyInteraction(value: DesktopWindowInteractionSettings): void; notifyClose(value: DesktopMainWindowCloseSettings): void;
  canChangeClose(): boolean;
}) {
  const activation = options.platform === "win32" || options.platform === "darwin";
  const windows = options.platform === "win32", linux = options.platform === "linux";
  return {
    async read(ownerDeviceId: string) {
      if (!activation && !linux) return {};
      const [click, close] = await Promise.all([activation ? options.interaction().readPortable() : undefined,
        windows || linux ? options.close().readPortable() : undefined]);
      const choice = close?.value === undefined ? undefined : desktopCloseBehaviorChoice(close.value);
      return { windowBehavior: create(SetupDesktopWindowBehaviorSettingSchema, { ownerDeviceId,
        swallowActivationClick: click && { enabled: click.value },
        windowsCloseBehavior: windows && close ? { choice } : undefined,
        linuxCloseBehavior: linux && close ? { choice } : undefined }),
        partial: activation && !click || (windows || linux) && !close };
    },
    async apply(scope: readonly string[], group: SetupDesktopWindowBehaviorSetting, check: () => void) {
      const patch = desktopWindowSetupPatch(group);
      if (group.swallowActivationClick && !activation || group.windowsCloseBehavior && !windows || group.linuxCloseBehavior && !linux) {
        throw new Error("The destination Desktop does not use this window preference.");
      }
      const changesClose = Boolean(group.windowsCloseBehavior || group.linuxCloseBehavior);
      const fence = () => {
        check();
        if (changesClose && !options.canChangeClose()) throw new Error("The native window settings owner is retiring.");
      };
      fence();
      await bindOriginal(options.receiptDirectory, scope, group, fence);
      fence();
      let appliedFields = 0;
      if (patch.swallowActivationClick !== undefined) {
        const store = options.interaction(), saved = await store.applySetup(scope, patch.swallowActivationClick, fence);
        if (saved.copied) appliedFields++;
        if (saved.changed) options.notifyInteraction(store.get());
      }
      if (changesClose) {
        const store = options.close();
        const choice = windows ? patch.windowsCloseBehavior : patch.linuxCloseBehavior;
        if (choice === undefined) throw new TypeError("Choose an explicit native close behavior.");
        const saved = await store.applySetup(scope, choice, fence);
        if (saved.copied) appliedFields++;
        if (saved.changed) options.notifyClose(store.get());
      }
      fence();
      return { appliedFields, retainedFields: Object.keys(patch).length - appliedFields };
    }
  };
}
