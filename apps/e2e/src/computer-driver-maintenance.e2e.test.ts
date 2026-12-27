import { Code } from "@connectrpc/connect";
import { ComputerAutomationSettingsController, type ComputerAutomationProbe } from "@joko/orchestrator/testing";
import { expect, it, vi } from "vitest";

import { OrchestratorE2eFixture, pairMountedNode, routeFixtureDiscovery } from "./fixture.js";
import { launchSetupMountedBrowser } from "./setup-mounted-browser.js";
import { testTimeoutMs } from "./test-deadlines.js";

const mounted = process.env.JOKO_BROWSER_EXECUTABLE && process.env.JOKO_MOUNTED_WEB_DIR ? it : it.skip;

mounted("streams a reserved computer upgrade to the paired settings page and focuses only the driver permission card", async () => {
  let finish!: () => void;
  const installer = new Promise<void>(resolve => { finish = resolve; });
  let status: ComputerAutomationProbe = {
    installed: true, driverVersion: "1.2.3", daemonRunning: true, platform: "darwin",
    accessibilityPermission: "granted", screenRecordingPermission: "granted", screenRecordingCapturable: true,
    ready: true, support: "supported"
  };
  const manual = vi.fn(async () => { throw new Error("Unexpected manual permission or installation."); });
  const checked = vi.fn(async () => ({ updateAvailable: false, updating: false }));
  const node = await OrchestratorE2eFixture.start({
    webDirectory: process.env.JOKO_MOUNTED_WEB_DIR,
    createAuxiliaryServices: async store => {
      const computerAutomation = new ComputerAutomationSettingsController({
        store,
        runtime: {
          probe: async () => status,
          install: manual, requestPermission: manual, updateDriver: manual,
          checkForUpdate: checked,
          async updateWhileIdle({ onProgress }) {
            onProgress?.({ phase: "downloading", downloadedBytes: 27, totalBytes: 100 });
            await installer;
            status = { ...status, ready: false, driverVersion: "1.3.0", screenRecordingPermission: "missing", screenRecordingCapturable: false };
            return { kind: "updated", fromVersion: "1.2.3", version: "1.3.0", status, permissionsNeedAttention: true };
          }
        }
      });
      await computerAutomation.setEnabled(true);
      computerAutomation.startMaintenance();
      return { computerAutomation };
    }
  });
  const controller = node.application.computerAutomation!;
  let mountedBrowser: Awaited<ReturnType<typeof launchSetupMountedBrowser>> | undefined;
  try {
    const anonymous = node.anonymous.settings.watchComputerAutomation({})[Symbol.asyncIterator]();
    await expect(anonymous.next()).rejects.toMatchObject({ code: Code.Unauthenticated });
    mountedBrowser = await launchSetupMountedBrowser(process.env.JOKO_BROWSER_EXECUTABLE!);
    const context = await mountedBrowser.browser.newContext({ locale: "en-US", colorScheme: "dark", reducedMotion: "reduce" });
    await routeFixtureDiscovery(context, node.baseUrl);
    const page = await context.newPage();
    await page.goto(node.baseUrl + "/#/tasks");
    await pairMountedNode(page, node, "Driver settings reader");
    await page.goto(node.baseUrl + "/#/settings/automation?focus=computer");
    const card = page.locator('[data-automation-card="computer"]');
    await card.getByText("CUA Driver 1.2.3", { exact: true }).waitFor();
    await expect.poll(() => checked.mock.calls.length).toBeGreaterThan(0);
    await expect.poll(() => card.evaluate(element => document.activeElement === element)).toBe(true);
    // Advance only the service's initial timer. The network, browser, and all
    // pending operation deadlines continue on the real clock.
    await controller.stopMaintenance();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      controller.startMaintenance();
      vi.advanceTimersByTime(10 * 60_000);
    } finally { vi.useRealTimers(); }
    const bar = card.locator(".automation-computer-update__track span");
    await bar.waitFor();
    expect(await bar.evaluate(element => (element as HTMLElement).style.width)).toBe("27%");
    finish();
    await card.getByText("Automatically updated from 1.2.3 to 1.3.0", { exact: true }).waitFor();
    await card.locator('[data-automation-permission="screenRecording"][data-permission-state="missing"]').waitFor();
    expect(await card.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    for (const [width, colorScheme] of [[1280, "dark"], [390, "light"]] as const) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 844 });
      await expect.poll(() => card.locator(".automation-computer__driver-status").evaluate(element =>
        element.clientWidth > 0 && element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    }
    expect(manual).not.toHaveBeenCalled();
    expect(controller.snapshot().lastAutoUpdate?.permissionsNeedAttention).toBe(true);
  } finally {
    finish();
    try { await mountedBrowser?.close(); } finally { await node.close(); }
  }
}, Math.max(testTimeoutMs, 90_000));
