import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { extensionAppearancePermission, EXTENSION_HOST_UI_PERMISSION, EXTENSION_HOST_UI_VISIBILITY_PERMISSION } from "@joko/contracts";
import type { Page } from "playwright-core";
import { expect } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { installLibraryExtension, writeLibraryPackageCatalog } from "./extension-library-system-fixture.js";
import { waitFor } from "./fixture.js";
import { openPackagedPluginTask, pluginOperation } from "./packaged-extension-task.js";

interface DesktopSession {
  page: Page;
  owner: PairedClient;
  origin: string;
}

function readWallpaper(page: Page) {
  return page.evaluate(() => (window as unknown as { jokoDesktop: { wallpaper: { get(): Promise<{
    revision: number; mode: string; plugin?: { source: string }; customImage: { id: string; url: string } | null
  }> } } }).jokoDesktop.wallpaper.get());
}

async function openControls(page: Page, sessionId: string) {
  await page.evaluate(id => { location.hash = "/tasks/" + encodeURIComponent(id); }, sessionId);
  await page.locator('.timeline[data-timeline-session-id="' + sessionId + '"]').waitFor();
  // Loading the cold runtime can change the session generation. An inline
  // control opened against the previous generation is deliberately retired.
  const composer = page.locator(".composer");
  const button = composer.getByRole("button", { name: "Inspect this task", exact: true });
  await page.locator('.composer[aria-busy="false"]').getByRole("button", { name: "Inspect this task", exact: true }).click();
  await waitFor(() => button.getAttribute("aria-expanded"), value => value === "true", "the original inline task controls");
  const task = composer.frameLocator("iframe[title='Task controls']").locator("#original-task");
  await waitFor(() => task.textContent(), text => text === sessionId, "the original installed plugin task");
  const appearance = (request: Record<string, unknown> = {}) => task.evaluate((_, input) =>
    Reflect.get(window, "jokoView").appearance(input), request);
  const visibility = (request: Record<string, unknown>) => task.evaluate((_, input) =>
    Reflect.get(window, "jokoView").visibility(input), request);
  return { appearance, visibility, button };
}

async function verifyImage(page: Page) {
  const app = page.locator('.app[data-wallpaper-active="true"]');
  await app.waitFor();
  const saved = await readWallpaper(page);
  expect(saved).toMatchObject({ mode: "custom", plugin: { source: expect.stringMatching(/^[a-f0-9]{64}$/u) } });
  if (!saved.customImage) throw new Error("Missing packaged plugin wallpaper.");
  expect(saved.customImage.url).toBe("joko-wallpaper://image/" + saved.customImage.id + ".webp");
  const dimensions = await app.evaluate(async (_, url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  }, saved.customImage.url);
  expect(dimensions).toEqual([1, 1]);
  return saved;
}

export async function verifyPackagedPluginAppearance(profile: string, start: () => Promise<DesktopSession>, close: () => Promise<void>) {
  const catalogDirectory = join(profile, "appearance-catalog");
  await writeLibraryPackageCatalog(catalogDirectory, { hostUi: true, hostAppearance: "wallpaper" });
  const first = await start();
  const { owner, page } = first;
  const { extensionId } = await installLibraryExtension({ catalogDirectory }, owner);
  const sessionId = await openPackagedPluginTask(page, owner, first.origin, "Original wallpaper task");
  const binding = async (client: PairedClient) => (await client.clients.extension.getExtension({ extensionId })).extension!;
  await pluginOperation(owner, { case: "beginExtensionSetup", value: { extensionId, expectedRevision: (await binding(owner)).revision } });
  const attemptId = (await binding(owner)).setup?.attemptId;
  if (!attemptId) throw new Error("Missing plugin setup attempt.");
  for (const fieldId of [EXTENSION_HOST_UI_PERMISSION, EXTENSION_HOST_UI_VISIBILITY_PERMISSION, extensionAppearancePermission("wallpaper")]) {
    await pluginOperation(owner, { case: "submitExtensionSetupInteraction", value: {
      extensionId, expectedRevision: (await binding(owner)).revision, attemptId, fieldId, value: { case: "confirmed", value: true }
    } });
  }
  await pluginOperation(owner, { case: "completeExtensionSetup", value: { extensionId, expectedRevision: (await binding(owner)).revision, attemptId } });
  const { appearance } = await openControls(page, sessionId);
  const before = await readWallpaper(page);
  const initial = await appearance();
  expect(initial).toMatchObject({ ok: true, result: { values: { wallpaper: { mode: "none" } } } });
  expect(await appearance({ patch: { uiFont: { size: 20 } } })).toEqual({ ok: false, errorCode: "FIELD_NOT_DECLARED" });
  expect(await appearance({ patch: { wallpaper: { resource: "file:///private" } } })).toEqual({ ok: false, errorCode: "INVALID_REQUEST" });
  expect(await appearance({ patch: { wallpaper: { resource: "asset:missing" } } })).toEqual({ ok: false, errorCode: "RESOURCE_UNAVAILABLE" });
  expect(await readWallpaper(page)).toEqual(before);
  const result = await appearance({ patch: { wallpaper: { resource: "asset:poster", visibility: 0.65, blur: 6 } },
    ifRevision: initial.result.revision });
  const values = { wallpaper: { mode: "custom", visibility: 0.65, blur: 6, motion: "static", maskOpacity: 0.2 } };
  expect(result).toEqual({ ok: true, result: { values, revision: expect.any(String), application: { status: "saved" } } });
  expect(await appearance({ reset: ["wallpaper"], ifRevision: initial.result.revision })).toEqual({ ok: false, errorCode: "APPEARANCE_CHANGED" });
  const saved = await verifyImage(page);
  expect(saved.revision).toBe(before.revision + 1);
  const path = join(profile, "wallpaper", "images", saved.customImage!.id + ".webp");
  expect(createHash("sha256").update(await readFile(path)).digest("hex")).toBe(saved.customImage!.id);
  await close();

  const reopened = await start();
  expect(await verifyImage(reopened.page)).toEqual(saved);
  const controls = await openControls(reopened.page, sessionId);
  expect(await controls.appearance()).toEqual({ ok: true, result: { values, revision: expect.any(String) } });
  const header = reopened.page.locator(".session-header").first();
  await header.waitFor();
  expect(await controls.visibility({ regions: { header: false } })).toMatchObject({ ok: true, result: { regions: { header: false } } });
  await header.waitFor({ state: "hidden" });
  await pluginOperation(reopened.owner, { case: "setExtensionEnabled", value: {
    extensionId, expectedRevision: (await binding(reopened.owner)).revision, enabled: false
  } });
  await controls.button.waitFor({ state: "detached" });
  await header.waitFor();
  const removed = await waitFor(() => readWallpaper(reopened.page), next => next.mode === "none" && !next.plugin && !next.customImage,
    "the original plugin wallpaper to be retired after revocation");
  expect(removed.revision).toBe(saved.revision + 1);
  await reopened.page.locator('.app:not([data-wallpaper-active="true"])').waitFor();
  await waitFor(() => readFile(path).then(() => false, (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return true;
  }), Boolean, "the native wallpaper store to release the original WebP");
}
