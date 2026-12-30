import { createHash } from "node:crypto";
import { chromium, type Browser } from "playwright-core";
import { expect, it, vi } from "vitest";
import { OrchestratorE2eFixture, pairMountedNode, routeFixtureDiscovery, waitFor } from "./fixture.js";
import { mobileLoginQrWindow, provisionMobileVerification } from "./native-mobile-input-handoff-fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE, webDirectory = process.env.JOKO_MOUNTED_WEB_DIR;
const mountedIt = browserPath && webDirectory ? it : it.skip;

mountedIt("retries the original private QR read in the task without refreshing, exporting or submitting it", { timeout: 90_000 }, async () => {
  const login = await mobileLoginQrWindow();
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, inputHandoff: login.source });
  let browser: Browser | undefined;
  try {
    const { clients, connectionId } = await fixture.pair("Verification inspector");
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: fixture.adapter().id, targetId: fixture.targetId(), displayName: "Original verification task"
    })));
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 390, height: 844 } });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`);
    await pairMountedNode(page, fixture, "Verification browser");
    await page.locator(`.session-pane[data-input-session-id="${sessionId}"]`).waitFor();

    // Fail one authorized read at the owner. The retry still has to reach
    // the same real request, generation and presentation through Connect.
    const service = fixture.application.inputHandoff!;
    const pictures = vi.spyOn(service, "picture").mockReturnValueOnce(null);
    const decisions = vi.spyOn(service, "decide");
    const verification = await provisionMobileVerification(fixture, sessionId, new AbortController().signal);
    const dialog = page.getByRole("dialog").filter({ hasText: "Scan the sign-in QR code" });
    const retry = dialog.getByRole("button", { name: "Retry", exact: true });
    await dialog.getByRole("alert").waitFor({ timeout: 15_000 });
    expect(await retry.count()).toBe(1);
    expect(await dialog.getByRole("alert").textContent()).toBe("The image could not be loaded.");
    expect(await dialog.locator("form, input, img, svg[aria-label='Current sign-in QR code']").count()).toBe(0);
    expect(pictures).toHaveBeenCalledOnce();
    for (let tabs = 0; tabs < 6 && !await retry.evaluate(node => node.matches(":focus-visible")); tabs++) {
      await page.keyboard.press("Tab");
    }
    expect(await retry.evaluate(node => node.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Enter");
    await dialog.getByRole("button", { name: "Open accounts.google.com on this device" }).waitFor();
    expect(await dialog.locator("svg[aria-label='Current sign-in QR code'] rect").count()).toBeGreaterThan(100);
    expect(await dialog.getByRole("button", { name: /Copy QR|Share QR/ }).count()).toBe(0);
    expect(await dialog.innerHTML()).not.toContain("fixture-only");
    expect(await retry.count()).toBe(0);
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(pictures).toHaveBeenCalledTimes(2);
    expect(pictures.mock.calls[1]!.slice(0, 3)).toEqual(pictures.mock.calls[0]!.slice(0, 3));
    expect(decisions).not.toHaveBeenCalled();
    const check = dialog.getByRole("button", { name: "Check account", exact: true });
    await check.click({ timeout: 10_000 });
    await waitFor(async () => verification.checks, value => value === 1, "the original account check");
    expect(verification.ends).toBe(0);
    await dialog.getByRole("button", { name: "Check account", disabled: false }).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await waitFor(async () => verification.ends, value => value === 1, "the private request to close");
    expect(decisions.mock.calls.map(([, decision]) => decision.action)).toEqual(["done", "cancel"]);
    expect((await clients.inputHandoff.listInputHandoffTasks({})).tasks).toEqual([]);
    // The automatic challenge left the original navigation and details open.
    // Return to the task before opening its ordinary sign-in card by hand.
    await page.getByLabel("Task navigation").getByRole("button", { name: "Close navigation", exact: true }).click();
    await page.locator(".inspector-dock-layout").getByRole("button", { name: "Close details", exact: true }).click();
    await page.locator(".input-handoff-card").getByRole("button", { name: "Check account", exact: true }).waitFor({ state: "detached" });
    const finish = await login.open(fixture, sessionId);
    const garden = page.locator(".input-handoff-card").filter({ hasText: "Sign in to Garden" });
    await garden.getByRole("button", { name: "View sign-in QR code", exact: true }).click({ timeout: 15_000 });
    const image = dialog.locator("img.input-handoff-picture");
    const src = await image.getAttribute("src", { timeout: 15_000 });
    const active = (await clients.inputHandoff.listInputHandoffTasks({})).tasks;
    expect(active).toHaveLength(1);
    expect(active[0]?.sessionId).toBe(sessionId);
    expect(pictures.mock.calls.at(-1)?.[0]).toBe(active[0]?.requestId);
    expect(pictures.mock.calls.at(-1)?.[0]).not.toBe(pictures.mock.calls[0]?.[0]);
    expect(src?.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(createHash("sha256").update(Buffer.from(src!.split(",")[1]!, "base64")).digest("hex")).toBe(login.sha256);
    expect(await dialog.getByRole("button", { name: "Copy QR code image" }).isEnabled()).toBe(true);
    expect(await dialog.getByRole("button", { name: "Check account" }).count()).toBe(0);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    finish();
    expect(decisions.mock.calls.map(([, decision]) => decision.action)).toEqual(["done", "cancel"]);
    expect(fixture.application.store.listRuns({ sessionId })).toHaveLength(0);
    expect(fixture.adapter().sendCalls).toHaveLength(0);
  } finally {
    await browser?.close();
    await fixture.close();
  }
});
