import { isScreenshotLanguage, type ScreenshotLanguage, type ScreenshotTranslation } from "@joko/contracts";
import { desktopSetupKey, desktopSetupReceiptPath, readDesktopSettingsJson, writeDesktopSettingsJson } from "./desktop-setup-files.js";

interface Receipt { key: string; requested: ScreenshotLanguage; copied: boolean }
interface LanguageFile { version: 1; targetLanguage?: ScreenshotLanguage; setupReceipt?: Receipt }

function receipt(value: unknown): Receipt {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3
    || !("key" in value) || typeof value.key !== "string" || !/^[0-9a-f]{64}$/.test(value.key)
    || !("requested" in value) || !isScreenshotLanguage(value.requested)
    || !("copied" in value) || typeof value.copied !== "boolean") {
    throw new Error("Unreadable screenshot translation receipt.");
  }
  return { key: value.key, requested: value.requested, copied: value.copied };
}

function decode(raw: unknown): LanguageFile {
  if (raw === undefined) return { version: 1 };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("version" in raw) || raw.version !== 1
    || Object.keys(raw).some(key => key !== "version" && key !== "targetLanguage" && key !== "setupReceipt")
    || "targetLanguage" in raw && !isScreenshotLanguage(raw.targetLanguage)) throw new Error("Unreadable screenshot translation settings.");
  if ("setupReceipt" in raw) {
    const saved = receipt(raw.setupReceipt);
    if (!saved.copied || !("targetLanguage" in raw) || raw.targetLanguage !== saved.requested) {
      throw new Error("Inconsistent screenshot translation receipt.");
    }
  }
  return raw as LanguageFile;
}

/** One private Desktop profile. Opening a capture never copies a task prompt or image into preferences. */
export class ScreenshotTranslationStore {
  #tail = Promise.resolve();
  readonly #listeners = new Set<(value: ScreenshotTranslation) => void>();
  constructor(private readonly file: string) {}
  subscribe(listener: (value: ScreenshotTranslation) => void) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  #run<T>(action: (current: LanguageFile) => T | Promise<T>): Promise<T> {
    const next = this.#tail.then(async () => action(decode(await readDesktopSettingsJson(this.file))));
    this.#tail = next.then(() => {}, () => {});
    return next;
  }
  #publish(value: ScreenshotTranslation) {
    for (const listener of this.#listeners) {
      try { listener(value); } catch { /* A closed capture cannot roll back the committed preference. */ }
    }
  }
  read(): Promise<ScreenshotTranslation> {
    return this.#run(current => current.targetLanguage ?? "ui");
  }
  async applySetup(scope: readonly string[], requested: unknown, check: () => void): Promise<boolean> {
    if (!isScreenshotLanguage(requested)) throw new TypeError("Unsupported screenshot translation language.");
    const key = desktopSetupKey([...scope, "screenshotTranslation"]);
    return this.#run(async current => {
      check();
      const path = desktopSetupReceiptPath(this.file, key);
      const previous = current.setupReceipt?.key === key ? current.setupReceipt : await readDesktopSettingsJson(path);
      if (previous !== undefined) {
        const saved = receipt(previous);
        if (saved.key !== key || saved.requested !== requested) throw new Error("The original import has a different screenshot language.");
        check();
        return saved.copied;
      }
      const saved: Receipt = { key, requested, copied: current.targetLanguage === undefined };
      if (saved.copied) {
        await writeDesktopSettingsJson(this.file, { version: 1, targetLanguage: requested, setupReceipt: saved } satisfies LanguageFile, check);
        this.#publish(requested);
      } else {
        await writeDesktopSettingsJson(path, saved, check);
      }
      check();
      return saved.copied;
    });
  }
  async set(value: unknown, check: () => void): Promise<ScreenshotTranslation> {
    if (value !== "ui" && !isScreenshotLanguage(value)) throw new TypeError("Unsupported screenshot translation language.");
    return this.#run(async current => {
      check();
      if ((current.targetLanguage ?? "ui") !== value) {
        const next: LanguageFile = value === "ui" ? { version: 1 } : { version: 1, targetLanguage: value };
        // Archive the last committed import before replacing the native choice.
        if (current.setupReceipt) await writeDesktopSettingsJson(desktopSetupReceiptPath(this.file, current.setupReceipt.key), current.setupReceipt, check);
        await writeDesktopSettingsJson(this.file, next, check);
        this.#publish(value);
      }
      check();
      return value;
    });
  }
}
