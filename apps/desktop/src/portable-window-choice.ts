import { desktopSetupKey, desktopSetupReceiptPath, readDesktopSettingsJson, writeDesktopSettingsJson } from "./desktop-setup-files.js";

type Value = boolean | string | null;
interface Receipt<T> { key: string; requested: T; copied: boolean }
interface Choice<T> { value?: T; receipt?: Receipt<T> }
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Callers serialize operations on the original native file. Each field of a
 * Windows group has its own receipt so an interrupted two-file operation can resume. */
export function createPortableWindowChoice<T extends Value>(path: string, field: string, defaultValue: T, valid: (value: unknown) => value is T) {
  function receipt(value: unknown): Receipt<T> {
    if (!record(value) || Object.keys(value).length !== 3 || typeof value.key !== "string" || !/^[0-9a-f]{64}$/.test(value.key)
      || !valid(value.requested) || typeof value.copied !== "boolean") throw new Error("The native window setting receipt is invalid.");
    return { key: value.key, requested: value.requested, copied: value.copied };
  }
  async function read(): Promise<Choice<T> | undefined> {
    let data: unknown;
    try { data = await readDesktopSettingsJson(path); }
    catch (error) { if (error instanceof SyntaxError || error instanceof TypeError) return undefined; throw error; }
    if (data === undefined) return {};
    if (!record(data) || Object.keys(data).some(key => key !== field && key !== "setupReceipt")) return undefined;
    const stored = data[field];
    if (!valid(stored)) return undefined;
    if (data.setupReceipt === undefined) return stored === defaultValue ? {} : { value: stored };
    try {
      const saved = receipt(data.setupReceipt);
      return saved.copied && saved.requested === stored ? { value: stored, receipt: saved } : undefined;
    } catch { return undefined; }
  }
  const archive = (saved?: Receipt<T>) => saved && writeDesktopSettingsJson(desktopSetupReceiptPath(path, saved.key), saved);
  return {
    read,
    async save(value: T, check?: () => void) {
      await archive((await read())?.receipt);
      await writeDesktopSettingsJson(path, { [field]: value }, check);
    },
    async apply(scope: readonly string[], requested: T, check: () => void) {
      check();
      const key = desktopSetupKey([...scope, field]), current = await read(), receiptPath = desktopSetupReceiptPath(path, key);
      const previous = current?.receipt?.key === key ? current.receipt : await readDesktopSettingsJson(receiptPath);
      if (previous !== undefined) {
        const saved = receipt(previous);
        if (saved.key !== key || saved.requested !== requested) throw new Error("The original window setting operation has a different choice.");
        check();
        return { copied: saved.copied, changed: false };
      }
      if (!current) throw new Error("The native window setting cannot be read safely.");
      const copied = current.value === undefined, saved: Receipt<T> = { key, requested, copied };
      if (copied) {
        await archive(current.receipt);
        await writeDesktopSettingsJson(path, { [field]: requested, setupReceipt: saved }, check);
      } else await writeDesktopSettingsJson(receiptPath, saved, check);
      return { copied, changed: copied };
    }
  };
}
