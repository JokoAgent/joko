import { createHash } from "node:crypto";
import {
  DEFAULT_MENUBAR_SETTINGS, menubarSetupPatch, projectMenubarSetup, type MenubarSettings, type MenubarSettingsPatch,
  type MenubarSourcePreferenceAlias, type SetupDesktopMenubarSetting
} from "@joko/contracts";
import { desktopSetupKey, desktopSetupReceiptPath, readDesktopSettingsJson, writeDesktopSettingsJson } from "./desktop-setup-files.js";
import { parseMenubarSettings, parseMenubarSettingsPatch } from "./native-task-status-contract.js";

type Counts = { appliedFields: number; retainedFields: number };
type Receipt = Counts & { key: string; field: "menubar"; body: string };
interface Stored { overrides: MenubarSettingsPatch; receipt?: Receipt }

export interface MenuBarSettingsStore {
  initialize(): Promise<MenubarSettings>;
  get(): MenubarSettings;
  patch(patch: unknown): Promise<MenubarSettings>;
  readSetup?(owner: string, aliases: readonly MenubarSourcePreferenceAlias[]): Promise<SetupDesktopMenubarSetting | undefined>;
  applySetup?(scope: readonly string[], group: SetupDesktopMenubarSetting, check: () => void): Promise<Counts & { changed: boolean }>;
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function decodeReceipt(value: unknown): Receipt {
  if (!record(value) || Object.keys(value).length !== 5 || value.field !== "menubar" || typeof value.key !== "string" || !/^[0-9a-f]{64}$/.test(value.key)
    || typeof value.body !== "string" || !/^[0-9a-f]{64}$/.test(value.body) || typeof value.appliedFields !== "number" || typeof value.retainedFields !== "number"
    || ![value.appliedFields, value.retainedFields].every(n => Number.isInteger(n) && n >= 0)
    || value.appliedFields + value.retainedFields < 1 || value.appliedFields + value.retainedFields > 9) throw new Error("Invalid menu bar setup receipt.");
  return { key: value.key, field: "menubar", body: value.body, appliedFields: value.appliedFields, retainedFields: value.retainedFields };
}
function overridesAfterPatch(original: MenubarSettingsPatch, patch: MenubarSettingsPatch) {
  const overrides = { ...original, ...patch };
  for (const key of Object.keys(patch) as (keyof MenubarSettings)[]) {
    if (JSON.stringify(patch[key]) === JSON.stringify(DEFAULT_MENUBAR_SETTINGS[key])) delete overrides[key];
  }
  return overrides;
}

export function createMenuBarSettingsStore(path: string): MenuBarSettingsStore {
  let settings = structuredClone(DEFAULT_MENUBAR_SETTINGS);
  let initialization: Promise<MenubarSettings> | undefined;
  let tail = Promise.resolve();
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(work);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }
  async function load(): Promise<Stored | undefined> {
    try {
      const data = await readDesktopSettingsJson(path);
      if (data === undefined) return { overrides: {} };
      if (!record(data)) return undefined;
      if (data.version === 2) {
        if (Object.keys(data).some(key => !["version", "overrides", "receipt"].includes(key))) return undefined;
        const overrides = parseMenubarSettingsPatch(data.overrides);
        return { overrides, ...(data.receipt ? { receipt: decodeReceipt(data.receipt) } : {}) };
      }
      // Old files contained every effective field. Only a difference from
      // that version's defaults is evidence of a user's choice.
      return { overrides: overridesAfterPatch({}, parseMenubarSettings(data)) };
    } catch { return undefined; }
  }
  const archive = (receipt?: Receipt) => receipt && writeDesktopSettingsJson(desktopSetupReceiptPath(path, receipt.key), receipt);
  async function write(state: Stored, check?: () => void) {
    await writeDesktopSettingsJson(path, { version: 2, ...state }, check);
    settings = parseMenubarSettings({ ...DEFAULT_MENUBAR_SETTINGS, ...state.overrides });
  }
  return {
    initialize: () => initialization ??= serialize(async () => {
      settings = parseMenubarSettings({ ...DEFAULT_MENUBAR_SETTINGS, ...(await load())?.overrides });
      return structuredClone(settings);
    }),
    get: () => structuredClone(settings),
    patch(input) {
      const patch = parseMenubarSettingsPatch(input);
      return serialize(async () => {
        const current = await load();
        await archive(current?.receipt);
        await write({ overrides: overridesAfterPatch(current?.overrides ?? {}, patch) });
        return structuredClone(settings);
      });
    },
    readSetup: (owner, aliases) => serialize(async () => {
      const current = await load();
      return current && projectMenubarSetup(owner, current.overrides, aliases);
    }),
    applySetup: (scope, group, check) => serialize(async () => {
      check();
      const incoming = menubarSetupPatch(group), key = desktopSetupKey(scope);
      const body = createHash("sha256").update(JSON.stringify(incoming)).digest("hex");
      const current = await load();
      const saved = current?.receipt?.key === key ? current.receipt : await readDesktopSettingsJson(desktopSetupReceiptPath(path, key));
      if (saved !== undefined) {
        const previous = decodeReceipt(saved);
        if (previous.key !== key || previous.body !== body) throw new Error("The original menu bar setup operation has a different body.");
        check();
        return { appliedFields: previous.appliedFields, retainedFields: previous.retainedFields, changed: false };
      }
      if (!current) throw new Error("The native menu bar settings cannot be read safely.");
      const additions = Object.entries(incoming).filter(([field]) => !Object.hasOwn(current.overrides, field));
      const appliedFields = additions.length, retainedFields = Object.keys(incoming).length - appliedFields;
      const pending: Receipt = { field: "menubar", key, body, appliedFields, retainedFields };
      if (appliedFields) {
        await archive(current.receipt);
        await write({ overrides: { ...current.overrides, ...Object.fromEntries(additions) }, receipt: pending }, check);
      }
      await writeDesktopSettingsJson(desktopSetupReceiptPath(path, key), pending, appliedFields ? undefined : check);
      return { appliedFields, retainedFields, changed: appliedFields > 0 };
    })
  };
}
