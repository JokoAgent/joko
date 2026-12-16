import { chromium } from "playwright-core";
import { expect, it } from "vitest";

import { OrchestratorE2eFixture, pairMountedNode } from "./fixture.js";
import { NativeMobileModelAdapter, nativeMobileModelProfile } from "./native-mobile-model-fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE;
const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR;
const mountedIt = browserPath && webDirectory ? it : it.skip;

mountedIt("keeps a touch model choice under the same point during the fade and applies the exact configuration", { timeout: 90_000 }, async () => {
  const profile = nativeMobileModelProfile([]);
  const fixture = await OrchestratorE2eFixture.start({ profiles: [profile], webDirectory,
    createAdapter: profile => new NativeMobileModelAdapter(profile) });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const manager = await fixture.pair("Model choice observer");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: profile.id, targetId: fixture.targetId(), providerId: "test", modelId: "text", displayName: "Touch model choice"
    })));
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`);
    await pairMountedNode(page, fixture, "Touch model editor");
    await page.locator(`.timeline[data-timeline-session-id="${sessionId}"]`).waitFor();
    // Apply touch emulation to the loaded target after the pairing navigation.
    const emulation = await page.context().newCDPSession(page);
    await emulation.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const details = page.locator(".inspector-dock-layout");
    await details.waitFor({ state: "attached" });
    const navigationScrim = page.locator("button.panel-scrim--navigation");
    if (await navigationScrim.isVisible()) {
      const scrimBounds = (await navigationScrim.boundingBox())!;
      await navigationScrim.tap({ position: { x: scrimBounds.width - 8, y: scrimBounds.height / 2 } });
      await navigationScrim.waitFor({ state: "hidden" });
    }
    const closeDetails = details.getByRole("button", { name: "Close details", exact: true });
    if (await closeDetails.isVisible()) {
      await closeDetails.tap();
      await closeDetails.waitFor({ state: "hidden" });
    }
    await expect.poll(() => page.evaluate(() => ({
      width: window.innerWidth, touchPoints: navigator.maxTouchPoints,
      coarsePointer: matchMedia("(any-pointer: coarse)").matches,
      noHover: matchMedia("(any-hover: none)").matches
    }))).toEqual({ width: 360, touchPoints: 1, coarsePointer: true, noHover: true });

    const trigger = page.getByRole("button", { name: "Model", exact: true });
    const panel = page.getByRole("dialog", { name: "Choose a model", exact: true });
    const search = panel.getByPlaceholder("Search models and Providers");
    const row = panel.getByRole("option", { name: /Test Multimodal/u });
    const configuration = page.getByRole("group", { name: "Configure model", exact: true });
    await trigger.tap();
    try {
      await panel.getByRole("button", { name: "Try another layout", exact: true }).tap();
    } catch (error) {
      const bounds = await page.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>(".model-picker--morph");
        const footer = dialog?.querySelector("footer");
        const viewport = visualViewport;
        return { dialog: dialog?.getBoundingClientRect().toJSON(), footer: footer?.getBoundingClientRect().toJSON(),
          viewport: viewport && [viewport.offsetLeft, viewport.offsetTop, viewport.width, viewport.height],
          contentScroll: dialog?.firstElementChild?.scrollTop, state: dialog?.dataset.state };
      });
      throw new Error(`The layout button could not receive its touch: ${JSON.stringify(bounds)}`, { cause: error });
    }
    await row.waitFor();
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });

    await trigger.evaluate(button => button.addEventListener("click", () => {
      requestAnimationFrame(() => {
        const dialog = document.querySelector<HTMLElement>(".model-picker--morph");
        const choice = [...(dialog?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])]
          .find(item => item.textContent?.includes("Test Multimodal"));
        if (!dialog || !choice) return;
        const rect = choice.getBoundingClientRect();
        button.setAttribute("data-observed-model-frame", JSON.stringify({
          geometry: [rect.x, rect.y, rect.width, rect.height], opacity: getComputedStyle(dialog).opacity,
          transition: getComputedStyle(dialog).transitionProperty
        }));
      });
    }, { once: true }));
    await trigger.tap();
    await expect.poll(() => search.evaluate(element => element === document.activeElement)).toBe(true);
    const opening = JSON.parse((await trigger.getAttribute("data-observed-model-frame")) ?? "null") as {
      geometry: number[]; opacity: string; transition: string;
    } | null;
    expect(opening).toMatchObject({ opacity: "0", transition: "opacity" });
    const bounds = (await row.boundingBox())!;
    [bounds.x, bounds.y, bounds.width, bounds.height].forEach((value, index) => {
      expect(Math.abs(value - opening!.geometry[index]!)).toBeLessThan(1.5);
    });
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(360);

    const configure = row.getByRole("button", { name: "Configure model", exact: true });
    await page.mouse.move(bounds.x + 45, bounds.y + bounds.height / 2);
    expect(await configure.getAttribute("aria-expanded")).toBe("false");
    await configure.tap();
    expect(await configure.getAttribute("aria-expanded")).toBe("true");
    await configuration.getByRole("button", { name: "high", exact: true }).tap();
    await expect.poll(() => configuration.getByRole("button", { name: "high", exact: true }).getAttribute("aria-pressed")).toBe("true");
    await configure.tap();
    await configuration.waitFor({ state: "detached" });
    await row.tap({ position: { x: 45, y: Math.floor(bounds.height / 2) } });
    await panel.waitFor({ state: "detached" });
    await expect.poll(async () => (await manager.clients.session.getSessionRuntimeControl({ sessionId })).control?.effective)
      .toMatchObject({ backendId: profile.id, providerId: "vision", modelId: "multimodal", effort: "high" });
    expect(fixture.application.store.listRuns({ sessionId })).toEqual([]);

    await page.emulateMedia({ reducedMotion: "reduce" });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => search.evaluate(element => element === document.activeElement)).toBe(true);
    expect(await panel.evaluate(element => getComputedStyle(element).transitionDuration)).toBe("0s");
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    await expect.poll(() => trigger.evaluate(element => element === document.activeElement)).toBe(true);
  } finally { await browser?.close(); await fixture.close(); }
});
