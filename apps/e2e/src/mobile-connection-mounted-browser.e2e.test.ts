import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";

const executablePath = process.env.JOKO_BROWSER_EXECUTABLE;

it.runIf(executablePath)("reveals a failed identity check in the narrow production phone form and retires it on address change",
  { timeout: 45_000 }, async () => {
    const mobile = new URL("../../mobile/", import.meta.url);
    const transformer = createRequire(import.meta.url)(fileURLToPath(new URL("connection-runtime-transformer.cjs", mobile))) as {
      buildConnectionRuntimeModule(source: string, filename: string): Promise<string>;
    };
    const filename = fileURLToPath(new URL("src/connection-runtime.connjs", mobile));
    const bundle = await transformer.buildConnectionRuntimeModule(await readFile(filename, "utf8"), filename);
    const { css, script } = JSON.parse(bundle.slice("module.exports = ".length, -1)) as { css: string; script: string };
    const snapshot = { instanceId: "test-phone", locale: "en", dark: false, state: {
      connectionState: "disconnected", profiles: [], discoveredNodes: [], discoveryState: "ready", automaticConnectionAvailable: true,
      preferences: { theme: "light" }, effectiveLocale: "en", initialMode: "pair", defaultDeviceName: "Phone",
      capabilities: { challengePairing: true, recheckSaved: true, irohRelayAvailable: true, webRtcAvailable: true },
      labels: { inspect: "Check node identity", requestPairing: "Request pairing" }
    } };
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true });
      page.setDefaultTimeout(6000);
      // Only the native host is simulated. The actual Metro input supplies the shared form, CSS and request protocol.
      await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>${css}</style></head><body><div id="root"></div><script>
        window.jokoConnectionInitial = ${JSON.stringify(snapshot)};
        window.ReactNativeWebView = { postMessage(payload) {
          const { type, name, id } = JSON.parse(payload);
          if (type !== "action") return;
          queueMicrotask(() => window.jokoConnection.settle(id, name !== "inspect",
            name === "inspect" ? "CI local identity probe unavailable" : undefined));
        } };
        </script><script>${script}</script></body></html>`);
      await page.locator("details.device-authorization__manual > summary").tap();
      const address = page.locator('.pair-form input[type="url"]');
      await address.fill("http://127.0.0.1:4318");
      const check = page.getByRole("button", { name: "Check node identity", exact: true });
      await check.tap();
      const alert = page.getByRole("alert").filter({ hasText: "CI local identity probe unavailable" });
      await alert.waitFor();
      const onScreen = () => alert.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        return bounds.top >= 0 && bounds.bottom <= innerHeight && element.contains(document.elementFromPoint(
          (bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2));
      });
      await expect.poll(onScreen, { timeout: 2500 }).toBe(true);
      expect(await address.inputValue()).toBe("http://127.0.0.1:4318");
      await address.fill("http://127.0.0.1:4319");
      await alert.waitFor({ state: "detached" });
      expect(await check.isEnabled()).toBe(true);
      expect(await page.getByRole("button", { name: "Request pairing", exact: true }).isDisabled()).toBe(true);
    } finally { await browser.close(); }
  });
