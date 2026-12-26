import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { create } from "@bufbuild/protobuf";
import { OperationMutationSchema, OperationState, TaskTagColor } from "@joko/contracts";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { chromium, type Browser } from "playwright-core";
import { afterEach, expect, it } from "vitest";
import { OrchestratorE2eFixture, selectSystemTheme, setBrowserColorScheme, waitFor } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

const browserPath = process.env["JOKO_BROWSER_EXECUTABLE"]?.trim(), webDirectory = process.env["JOKO_MOUNTED_WEB_DIR"]?.trim();
const mountedIt = browserPath && webDirectory ? it : it.skip;
let fixture: OrchestratorE2eFixture | undefined, browser: Browser | undefined;
afterEach(async () => { await browser?.close(); browser = undefined; await fixture?.close(); fixture = undefined; });

async function openTaggedTask() {
  fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  const manager = await fixture.pair("Tag manager");
  const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
    createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId(), displayName: "Tagged task" })));
  const challenge = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Tags Web" });
  if (!challenge.challenge) throw new Error("The tag browser has no pairing challenge.");
  browser = await chromium.launch({ executablePath: browserPath!, headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 960 }, reducedMotion: "reduce" });
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.goto(fixture.baseUrl + "/#/tasks/" + encodeURIComponent(sessionId), { waitUntil: "domcontentloaded" });
  await page.locator(".connection-tabs > button").nth(2).click();
  await page.locator("details.device-authorization__manual > summary").click();
  await page.getByLabel("Joko node address").fill(fixture.baseUrl);
  await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challenge.challengeId));
  await page.getByLabel("Device name").fill("Tags Web");
  await page.locator("form.pair-form button[type=submit]").click();
  await page.locator(".session-header-menu > summary").waitFor({ state: "visible" });
  return { page, fixture, manager, sessionId, errors };
}

mountedIt("retries a failed sidebar search from the keyboard without remounting the task or losing its draft", { timeout: 90_000 }, async () => {
  const { page, errors } = await openTaggedTask();
  const editor = page.locator("#main-content .composer-rich-editor__content").first();
  await editor.fill("Keep my unsent tag notes");
  const before = await editor.elementHandle();
  if (!before) throw new Error("The original task editor did not mount.");
  const route = page.url();
  const search = page.locator("#conversation-search-input");
  const retry = page.getByRole("button", { name: "Retry loading tasks" });
  // Fail construction of the new result only, including React's recovery
  // render. The production app, shell, pairing and search are unmodified.
  const undo = await page.evaluateHandle(() => {
    const setAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
      if (name === "class" && value === "conversation-search-result__title") throw new Error("Result rendering failed");
      setAttribute.call(this, name, value);
    };
    return () => { Element.prototype.setAttribute = setAttribute; };
  });
  try {
    await search.fill("Tagged task");
    await retry.waitFor({ state: "visible" });
    expect(await search.evaluate(element => element === element.ownerDocument.activeElement)).toBe(true);
    expect(await page.locator(".sidebar__sessions [data-error-boundary-scope=sidebar]").count()).toBe(1);
    expect(await before.evaluate(element => element.isConnected)).toBe(true);
    expect(await editor.textContent()).toContain("Keep my unsent tag notes");
  } finally {
    await undo.evaluate(restore => restore());
    await undo.dispose();
  }
  await retry.focus();
  await page.keyboard.press("Enter");
  await page.locator(".conversation-search-result__title").first().waitFor({ state: "visible" });
  expect(await search.inputValue()).toBe("Tagged task");
  expect(await search.evaluate(element => element === element.ownerDocument.activeElement)).toBe(true);
  expect(await before.evaluate(element => element.isConnected)).toBe(true);
  expect(await editor.textContent()).toContain("Keep my unsent tag notes");
  expect(page.url()).toBe(route);
  const local = await page.evaluate(() => sessionStorage.getItem("joko.sidebarDiagnostics.v1"));
  expect(JSON.parse(local ?? "[]")).toEqual([{ owner: expect.stringMatching(/^[a-f0-9]{64}$/u),
    component: "SidebarTaskList", kind: "Error", at: expect.any(Number), count: 1 }]);
  // Leave search through the actual sidebar, keeping the same tab and
  // profile. Verify the report both before and after the subsection link.
  await search.press("Escape");
  await page.locator(".sidebar__utility").getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "About", exact: true }).click();
  const diagnostics = page.locator("#settings-subsection-diagnostics");
  await diagnostics.waitFor({ state: "visible" });
  expect(await page.evaluate(() => sessionStorage.getItem("joko.sidebarDiagnostics.v1"))).toBe(local);
  await diagnostics.getByText("SIDEBAR_RENDER_FAILED", { exact: true }).waitFor();
  await page.goto(new URL("/#/settings/about/diagnostics", page.url()).href);
  await page.waitForURL(/#\/settings\/about\/diagnostics$/u);
  await diagnostics.getByText("SIDEBAR_RENDER_FAILED", { exact: true }).waitFor();
  expect(await diagnostics.textContent()).toContain("SidebarTaskList · Error × 1");
  expect(await diagnostics.textContent()).not.toContain("Result rendering failed");
  await diagnostics.getByRole("button", { name: "Dismiss", exact: true }).click();
  await diagnostics.getByText("SIDEBAR_RENDER_FAILED", { exact: true }).waitFor({ state: "detached" });
  expect(await page.evaluate(() => sessionStorage.getItem("joko.sidebarDiagnostics.v1"))).toBeNull();
  expect(errors).toEqual([]);
});

mountedIt("edits and drags tags through the production task page and retains their exact catalog order", { timeout: 90_000 }, async () => {
  const { page, fixture, manager, sessionId, errors } = await openTaggedTask();
  await selectSystemTheme(page);
  const open = async () => {
    await page.locator(".session-header-menu > summary").click();
    expect(await page.locator(".session-header-menu .task-tag-menu-swatch").count()).toBe(7);
    await page.locator(".session-header-menu").getByRole("menuitem", { name: /^Manage tags/u }).click();
    await page.locator(".task-tag-modal").waitFor({ state: "visible" });
  };
  await open();
  const original = fixture.application.store.listTaskTags().map(tag => tag.id);
  expect(original.length).toBeGreaterThan(1);
  const rows = page.locator(".task-tag-editor__row");
  const first = await rows.nth(0).getByRole("button", { name: /^Reorder /u }).boundingBox();
  const second = await rows.nth(1).boundingBox();
  if (!first || !second) throw new Error("The original tag handles are not visible.");
  await page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(first.x + first.width / 2, second.y + second.height * 0.8, { steps: 8 });
  await page.waitForFunction(() => document.querySelector(".task-tag-editor__row:nth-child(2)")?.classList.contains("task-tag-editor__row--target"));
  await page.mouse.up();
  const reordered = [original[1]!, original[0]!, ...original.slice(2)];
  await waitFor(async () => fixture!.application.store.listTaskTags().map(tag => tag.id), ids => JSON.stringify(ids) === JSON.stringify(reordered), "the reordered tag catalog");
  await page.locator(".task-tag-modal").getByRole("button", { name: "Create tag", exact: true }).click();
  await page.getByRole("textbox", { name: "Tag name", exact: true }).fill("Delivery review");
  await page.getByRole("button", { name: "Teal", exact: true }).click();
  const evidence = process.env["RUNNER_TEMP"] ? resolve(process.env["RUNNER_TEMP"], "joko-web-evidence/task-tags") : undefined;
  if (evidence) await mkdir(evidence, { recursive: true });
  for (const theme of ["light", "dark"] as const) {
    await setBrowserColorScheme(page, theme);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const field = page.getByRole("textbox", { name: "Tag name", exact: true });
      await field.focus(); expect(await field.evaluate(element => element === element.ownerDocument.activeElement)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(await page.locator(".task-tag-editor__swatch").count()).toBe(12);
      const modal = page.locator(".task-tag-modal");
      const corners = await modal.evaluate(element => {
        const css = getComputedStyle(element);
        return [css.borderTopLeftRadius, css.borderTopRightRadius, css.borderBottomRightRadius, css.borderBottomLeftRadius];
      });
      expect(corners).toEqual(width === 390 ? ["4px", "4px", "0px", "0px"] : ["4px", "4px", "4px", "4px"]);
      expect(await modal.evaluate(element => getComputedStyle(element).boxShadow)).toContain("4px 4px 0px 0px");
      const swatch = modal.locator(".task-tag-editor__swatch").first();
      expect(await swatch.evaluate(element => getComputedStyle(element).borderRadius)).toBe("2px");
      expect(await swatch.locator(".task-tag-dot").evaluate(element => getComputedStyle(element).borderTopLeftRadius)).toBe("9999px");
      if (evidence) await page.screenshot({ path: resolve(evidence, "tag-form-" + theme + "-" + width + ".png"), fullPage: true });
    }
  }
  await page.locator(".task-tag-editor__form").getByRole("button", { name: "Save", exact: true }).click();
  const store = fixture.application.store;
  await waitFor(async () => store.listTaskTags(), tags => tags.some(tag => tag.name === "Delivery review" && tag.color === "teal"), "the saved tag");
  expect(store.listSessionTaskTags(sessionId)).toContainEqual(expect.objectContaining({ name: "Delivery review", color: "teal" }));
  await page.setViewportSize({ width: 1280, height: 960 });
  await page.locator(".task-tag-editor__row").filter({ hasText: "Delivery review" }).getByRole("checkbox", { checked: true }).waitFor({ state: "visible" });
  await page.locator('.task-tag-modal .task-tag-editor[aria-busy="false"]').waitFor({ state: "visible" });
  await page.locator(".task-tag-modal").getByRole("button", { name: "Close", exact: true }).click();
  await page.locator(".task-tag-modal").waitFor({ state: "hidden" });
  await open();
  expect(await page.locator(".task-tag-editor__row").evaluateAll(rows => rows.map(row => row.getAttribute("data-tag-id")))).toEqual([...reordered, fixture.application.store.listTaskTags().at(-1)!.id]);
  expect(errors).toEqual([]);

  store.transaction(() => {
    const tagIds = Array.from({ length: 31 }, (_, index) => store.createTaskTag({ originSessionId: sessionId,
      name: `Capacity fixture ${index}`, color: "blue", expectedCatalogRevision: store.getTaskTagCatalog().revision }).id);
    store.setSessionTaskTags({ originSessionId: sessionId, sessionIds: [sessionId], tagIds, attached: true });
  });
  const full = store.getTaskTagCatalog(), operationId = "create-tag-over-capacity";
  await expect(submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
    payload: { case: "createTaskTag", value: { originSessionId: sessionId, name: "Overflow tag", color: TaskTagColor.BLUE,
      expectedCatalogRevision: { value: full.revision } } }
  }), operationId)).rejects.toThrow();
  expect((await manager.clients.operation.getOperation({ operationId })).operation?.state).toBe(OperationState.FAILED);
  expect(store.getTaskTagCatalog()).toEqual(full);
  expect(store.listSessionTaskTags(sessionId)).toHaveLength(32);
});
