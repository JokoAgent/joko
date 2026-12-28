import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isScreenshotLanguage, screenshotLanguages, screenshotLanguageLabel, screenshotTranslationMenu } from "@joko/contracts";
import { expect, it, onTestFinished, vi } from "vitest";
import { ScreenshotTranslationStore } from "../src/screenshot-translation-store.js";

async function profile() {
  const home = await mkdtemp(join(tmpdir(), "joko-translation-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "screenshot-translation.json");
  return { file, store: new ScreenshotTranslationStore(file) };
}

it("offers the same complete target set in both desktop languages and resolves script, region and follow-app names", () => {
  expect(new Set(screenshotLanguages).size).toBe(32);
  for (const locale of ["en", "zh-CN"] as const) {
    const menu = screenshotTranslationMenu("ui", locale);
    expect(menu.choices.map(item => item.id)).toEqual(["ui", ...screenshotLanguages]);
    expect(menu.language).toBe(locale);
    for (const value of screenshotLanguages) {
      expect(isScreenshotLanguage(value)).toBe(true);
      expect(screenshotTranslationMenu(value, locale).language).toBe(value);
    }
    expect(screenshotLanguageLabel("zh-TW", locale)).not.toBe(screenshotLanguageLabel("zh-CN", locale));
    expect(screenshotLanguageLabel("pt-PT", locale)).not.toBe(screenshotLanguageLabel("pt-BR", locale));
  }
  expect(isScreenshotLanguage("ui")).toBe(false);
});

it("persists one local target before notifying active captures, resets follow-app and ignores a retired screen", async () => {
  const { file, store } = await profile(), first = vi.fn(), second = vi.fn();
  expect(await store.read()).toBe("ui");
  const release = store.subscribe(first); store.subscribe(second);
  const a = store.set("zh-TW", () => {}), b = store.set("pt-BR", () => {});
  expect(await Promise.all([a, b])).toEqual(["zh-TW", "pt-BR"]);
  expect(first.mock.calls).toEqual([["zh-TW"], ["pt-BR"]]);
  release();
  expect(await new ScreenshotTranslationStore(file).read()).toBe("pt-BR");
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, targetLanguage: "pt-BR" });
  let checks = 0;
  await expect(store.set("he", () => { if (++checks > 1) throw new Error("Retired"); })).rejects.toThrow("Retired");
  expect(await store.read()).toBe("pt-BR");
  for (const bad of [false, null, {}, "en-GB", "zz", "EN", "ar\n", "en\0de"]) {
    await expect(store.set(bad, () => {})).rejects.toThrow("Unsupported");
  }
  await store.set("ui", () => {});
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1 });
  expect(await new ScreenshotTranslationStore(file).read()).toBe("ui");
  expect(first).toHaveBeenCalledTimes(2);
  expect(second.mock.calls).toEqual([["zh-TW"], ["pt-BR"], ["ui"]]);
});

it("recovers committed and retained imports after later local choices without publishing them twice", async () => {
  const { file, store } = await profile(), published = vi.fn(), check = () => {};
  const scope = ["server", "destination", "controller", "connection", "op"];
  store.subscribe(published);
  expect(await store.applySetup(scope, "pt-BR", check)).toBe(true);
  expect(await store.applySetup(scope, "pt-BR", check)).toBe(true);
  await expect(store.applySetup(scope, "he", check)).rejects.toThrow("different");
  const other = ["other-server", ...scope.slice(1)];
  expect(await store.applySetup(other, "he", check)).toBe(false);
  expect(published.mock.calls).toEqual([["pt-BR"]]);
  await store.set("zh-TW", check);
  const reopened = new ScreenshotTranslationStore(file), second = vi.fn();
  reopened.subscribe(second);
  expect(await reopened.applySetup(scope, "pt-BR", check)).toBe(true);
  expect(await reopened.read()).toBe("zh-TW");
  await reopened.set("ui", check);
  expect(await reopened.applySetup(other, "he", check)).toBe(false);
  await expect(reopened.applySetup(scope, "he", check)).rejects.toThrow("different");
  expect(await reopened.read()).toBe("ui");
  expect(second.mock.calls).toEqual([["ui"]]);
  expect(await reopened.applySetup([...scope, "fresh"], "ar", check)).toBe(true);
  expect(await reopened.read()).toBe("ar");
});

it("checks native import authority at the final write and rejects inconsistent receipts and reset requests", async () => {
  const { file, store } = await profile(), published = vi.fn();
  store.subscribe(published);
  for (const bad of [false, null, {}, undefined, "ui", "en-GB", "zz"]) {
    await expect(store.applySetup(["id"], bad, () => {})).rejects.toThrow("Unsupported");
  }
  let checks = 0;
  await expect(store.applySetup(["id"], "he", () => { if (++checks > 1) throw new Error("Retired"); })).rejects.toThrow("Retired");
  expect(await store.read()).toBe("ui");
  const value = { version: 1, targetLanguage: "ar", setupReceipt: { key: "a".repeat(64), requested: "he", copied: true } };
  await writeFile(file, JSON.stringify(value), { mode: 0o600 });
  await expect(store.applySetup(["id"], "he", () => {})).rejects.toThrow("Inconsistent");
  await expect(store.set("zh-TW", () => {})).rejects.toThrow("Inconsistent");
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(value);
  expect(published).not.toHaveBeenCalled();
});

it("keeps an unreadable preference file intact and never publishes an unconfirmed change", async () => {
  const { file, store } = await profile(), published = vi.fn();
  store.subscribe(published);
  for (const value of ["{", "null", '{"version":1,"targetLanguage":"bad"}', '{"version":1,"targetLanguage":"de","unknown":"private"}']) {
    await writeFile(file, value, { mode: 0o600 });
    await expect(store.read()).rejects.toThrow();
    await expect(store.set("en", () => {})).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(value);
  }
  expect(published).not.toHaveBeenCalled();
});
