import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { closeCompactNavigationDrawer, OrchestratorE2eFixture, pairMountedNode, selectSystemTheme, setBrowserColorScheme } from "./fixture.js";

const executablePath = process.env.JOKO_BROWSER_EXECUTABLE?.trim();
const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR?.trim();
const mountedIt = executablePath && webDirectory ? it : it.skip;

mountedIt("keeps a multiline draft editable with smart sending and delivers single lines from the active task", { timeout: 90_000 }, async () => {
  const node = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const task = "#/tasks/new?target=" + encodeURIComponent(node.targetId());
    await page.goto(node.baseUrl + "/" + task, { waitUntil: "domcontentloaded" });
    await pairMountedNode(page, node, "Smart send Web");
    await page.getByRole("heading", { name: "New task", exact: true }).waitFor();
    await page.evaluate(() => { location.hash = "#/settings/general"; });
    const select = page.getByRole("combobox", { name: "Send shortcut", exact: true });
    await select.click();
    await page.getByRole("option", { name: "Smart", exact: true }).click();
    await page.getByText("Enter sends a single line. For multiple lines, lists or code, use Ctrl/Command+Enter to send.", { exact: true }).waitFor();
    await page.evaluate(hash => { location.hash = hash; }, task);
    const draft = page.locator(".new-task-page .composer-rich-editor__content[contenteditable=true]");
    await draft.fill("first line");
    await draft.press("Shift+Enter");
    await page.keyboard.insertText("second line");
    await draft.press("Enter");
    await page.keyboard.insertText("last line");
    await expect.poll(() => draft.innerText()).toMatch(/first line\s+second line\s+last line/u);
    const calls = () => node.adapter(PI_LIKE_PROFILE.id).sendCalls.map(row => row.text);
    expect(calls()).toEqual([]);
    await draft.press("Control+Enter");
    await expect.poll(calls, { timeout: 20_000 }).toEqual([expect.stringMatching(/^first line\n+second line\n+last line$/u)]);
    const editor = page.locator(".session-pane .composer-rich-editor__content[contenteditable=true]");
    await editor.fill("one more line");
    await editor.press("Enter");
    await expect.poll(calls, { timeout: 20_000 }).toEqual([expect.stringContaining("last line"), "one more line"]);
    expect(errors).toEqual([]);
  } finally { await Promise.all([browser.close(), node.close()]); }
});

mountedIt("keeps a single home control, new task and keyboard navigation across drawer and rail layouts", { timeout: 90_000 }, async () => {
  const node = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const evidence = process.env.RUNNER_TEMP && join(process.env.RUNNER_TEMP, "joko-web-evidence", "home-navigation");
    if (evidence) await mkdir(evidence, { recursive: true });
    await page.goto(node.baseUrl + "/#/tasks/new?target=" + encodeURIComponent(node.targetId()), { waitUntil: "domcontentloaded" });
    await pairMountedNode(page, node, "Home navigation Web");
    const heading = page.getByRole("heading", { name: "New task", exact: true });
    await heading.waitFor();
    await selectSystemTheme(page);
    await heading.waitFor();
    const sidebar = page.locator("aside.sidebar");
    const header = sidebar.locator(".sidebar__header");
    const home = sidebar.locator("footer").getByRole("button", { name: "Joko home", exact: true });
    const create = header.locator(".new-task-button");
    const resize = sidebar.getByRole("separator", { name: "Resize navigation", exact: true });
    const checkHeader = async (label: string) => {
      await home.waitFor();
      expect(await home.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return bounds.width >= 32 && bounds.height >= 32 && bounds.left >= 0 && bounds.bottom <= innerHeight
          && el.getBoundingClientRect().right <= el.closest("footer")!.getBoundingClientRect().right
          && (el.matches(":hover") || getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)");
      }), label).toBe(true);
      expect(await header.textContent()).not.toContain("Joko");
      expect(await header.locator("button").first().getAttribute("class")).toContain("new-task-button");
      expect(await header.locator("img, .brand-mark").count()).toBe(0);
      expect(await page.locator(".new-task-page__content > h1:first-child").innerText()).toBe("New task");
      expect(await header.evaluate(el => {
        const area = el.getBoundingClientRect();
        return el.scrollWidth <= el.clientWidth && [...el.querySelectorAll("button")].every(button => {
          const box = button.getBoundingClientRect();
          return !box.width || (box.left >= area.left && box.right <= area.right && box.top >= area.top
            && box.bottom <= area.bottom && button.scrollWidth <= button.clientWidth);
        });
      }), label).toBe(true);
      if (evidence) await page.screenshot({ path: join(evidence, label + ".png") });
    };
    for (const theme of ["light", "dark"] as const) {
      await setBrowserColorScheme(page, theme);
      await header.locator(".sidebar__collapse").focus();
      await page.keyboard.press("Shift+Tab");
      expect(await create.evaluate(el => el.matches(":focus-visible"))).toBe(true);
      await checkHeader("expanded-" + theme);
    }
    await resize.press("Shift+ArrowLeft");
    await resize.press("Shift+ArrowLeft");
    await expect.poll(() => resize.getAttribute("aria-valuenow")).toBe("180");
    await checkHeader("compact");
    for (const size of [12, 24, 14]) {
      const task = await page.evaluate(() => location.hash);
      await page.evaluate(() => { location.hash = "#/settings/appearance"; });
      const input = page.getByRole("spinbutton", { name: "Interface font size · px", exact: true });
      await input.fill(String(size));
      await input.press("Enter");
      await page.waitForFunction(value => document.body && getComputedStyle(document.body).fontSize === value, size + "px");
      await expect.poll(() => input.getAttribute("aria-busy")).toBe("false");
      await page.evaluate(route => { location.hash = route; }, task);
      await heading.waitFor();
      await checkHeader("type-" + size);
    }
    await header.locator(".sidebar__collapse").click();
    const expand = sidebar.getByRole("button", { name: "Expand navigation", exact: true });
    await expand.waitFor();
    expect(await create.isVisible()).toBe(false);
    await page.keyboard.press("Escape");
    await checkHeader("rail");
    await expand.click();
    await page.setViewportSize({ width: 390, height: 844 });
    await closeCompactNavigationDrawer(page);
    for (const theme of ["light", "dark"] as const) {
      await setBrowserColorScheme(page, theme);
      await page.getByRole("button", { name: "Open navigation", exact: true }).click();
      await header.getByRole("button", { name: "Close navigation", exact: true }).waitFor();
      await checkHeader("drawer-" + theme);
      await closeCompactNavigationDrawer(page);
      if (evidence) await page.screenshot({ path: join(evidence, "narrow-" + theme + ".png") });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    if (!await home.isVisible()) await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    await home.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !location.hash.startsWith("#/tasks/new"));
    await create.click();
    await heading.waitFor();
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await node.close({ removeRoot: true });
  }
});
