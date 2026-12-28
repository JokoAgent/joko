import { isScreenshotLanguage, type ScreenshotTranslation } from "@joko/contracts";
import { readDesktopSettingsJson, writeDesktopSettingsJson } from "./desktop-setup-files.js";

interface LanguageFile { version: 1; targetLanguage?: Exclude<ScreenshotTranslation, "ui"> }

function decode(raw: unknown): LanguageFile {
  if (raw === undefined) return { version: 1 };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("version" in raw) || raw.version !== 1
    || Object.keys(raw).some(key => key !== "version" && key !== "targetLanguage")
    || "targetLanguage" in raw && !isScreenshotLanguage(raw.targetLanguage)) throw new Error("Unreadable screenshot translation settings.");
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
  async set(value: unknown, check: () => void): Promise<ScreenshotTranslation> {
    if (value !== "ui" && !isScreenshotLanguage(value)) throw new TypeError("Unsupported screenshot translation language.");
    return this.#run(async current => {
      check();
      if ((current.targetLanguage ?? "ui") !== value) {
        const next: LanguageFile = value === "ui" ? { version: 1 } : { version: 1, targetLanguage: value };
        await writeDesktopSettingsJson(this.file, next, check);
        this.#publish(value);
      }
      check();
      return value;
    });
  }
}
