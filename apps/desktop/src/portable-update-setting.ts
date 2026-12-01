import { deletePrivateFile } from "@joko/device-peer/private-files";
import { desktopSetupKey, desktopSetupReceiptPath, readDesktopSettingsJson as readJson, writeDesktopSettingsJson as writeJson } from "./desktop-setup-files.js";

type Field = "autoRelaunchOnIdle" | "enableBeta";
interface Receipt { key: string; field: Field; requested: boolean; copied: boolean }
interface Choice { enabled?: boolean; receipt?: Receipt }

export interface PortableUpdateSetting<T> {
  initialize(): Promise<T>;
  get(): T;
  readPortable(): Promise<{ enabled?: boolean } | undefined>;
  applySetup(scope: readonly string[], enabled: boolean, assertCurrent: () => void): Promise<boolean>;
  reset(): Promise<T>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function receipt(value: unknown): Receipt {
  if (!isRecord(value) || Object.keys(value).length !== 4 || typeof value.key !== "string" || !/^[0-9a-f]{64}$/.test(value.key)
    || value.field !== "autoRelaunchOnIdle" && value.field !== "enableBeta"
    || typeof value.requested !== "boolean" || typeof value.copied !== "boolean") {
    throw new Error("The Desktop setup receipt is invalid.");
  }
  return { key: value.key, field: value.field, requested: value.requested, copied: value.copied };
}

/** The native preference and its most recent receipt commit in a single rename.
 * Every subsequent native write archives that receipt before replacing the preference. */
export function createPortableUpdateSetting<T>(path: string, field: Field, invalidInput: string,
  wire: (enabled: boolean, customized: boolean) => T): PortableUpdateSetting<T> & { set(enabled: boolean): Promise<T> } {
  let value = wire(false, false);
  let initialized: Promise<T> | undefined;
  let tail = Promise.resolve();
  function serialize<R>(work: () => Promise<R>): Promise<R> {
    const result = tail.then(work);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }
  function receiptPath(key: string) { return desktopSetupReceiptPath(path, key); }
  async function readChoice(): Promise<Choice | undefined> {
    let data: unknown;
    try { data = await readJson(path); }
    catch (error) { if (error instanceof SyntaxError || error instanceof TypeError) return undefined; throw error; }
    if (data === undefined) return {};
    if (!isRecord(data) || typeof data[field] !== "boolean" || Object.keys(data).some(key => key !== field && key !== "setupReceipt")) return undefined;
    if (data.setupReceipt === undefined) return { enabled: data[field] };
    let pending: Receipt;
    try { pending = receipt(data.setupReceipt); } catch { return undefined; }
    if (pending.field !== field || pending.copied && pending.requested !== data[field]) return undefined;
    return { enabled: data[field], receipt: pending };
  }
  function archive(choice: Choice | undefined): Promise<void> | undefined {
    if (choice?.receipt) return writeJson(receiptPath(choice.receipt.key), choice.receipt);
  }
  function initialize() {
    initialized ??= serialize(async () => {
      const current = await readChoice().catch(() => undefined);
      value = wire(current?.enabled ?? false, current?.enabled !== undefined);
      return value;
    });
    return initialized;
  }
  return {
    initialize, get: () => value,
    readPortable: () => serialize(async () => {
      const current = await readChoice().catch(() => undefined);
      return current === undefined ? undefined : current.enabled === undefined ? {} : { enabled: current.enabled };
    }),
    set(enabled) {
      if (typeof enabled !== "boolean") return Promise.reject(new TypeError(invalidInput));
      return serialize(async () => {
        await archive(await readChoice());
        await writeJson(path, { [field]: enabled });
        return value = wire(enabled, true);
      });
    },
    reset: () => serialize(async () => {
      await archive(await readChoice());
      await deletePrivateFile(path);
      return value = wire(false, false);
    }),
    applySetup: (scope, enabled, assertCurrent) => serialize(async () => {
      assertCurrent();
      const key = desktopSetupKey(scope);
      const choice = await readChoice();
      const previous = choice?.receipt?.key === key ? choice.receipt : await readJson(receiptPath(key));
      if (previous !== undefined) {
        const saved = receipt(previous);
        if (saved.key !== key || saved.field !== field || saved.requested !== enabled) throw new Error("The original Desktop setup operation has a different setting.");
        assertCurrent();
        return saved.copied;
      }
      if (!choice) throw new Error("The Desktop setting cannot be read safely.");
      if (choice.enabled !== undefined) {
        await writeJson(receiptPath(key), { key, field, requested: enabled, copied: false } satisfies Receipt, assertCurrent);
        return false;
      }
      const pending: Receipt = { key, field, requested: enabled, copied: true };
      await writeJson(path, { [field]: enabled, setupReceipt: pending }, assertCurrent);
      value = wire(enabled, true);
      await writeJson(receiptPath(key), pending);
      return true;
    })
  };
}
