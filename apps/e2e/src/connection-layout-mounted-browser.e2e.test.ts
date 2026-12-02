import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";

import { OrchestratorE2eFixture, routeFixtureDiscovery, setBrowserColorScheme } from "./fixture.js";
import { appearanceRow } from "./setup-appearance-renderer.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE;
const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR;
const testLocaleDirectory = process.env.JOKO_TEST_LOCALE_WEB_DIR;

const cases = [
  { locale: "en", theme: "light", scheme: "light", width: 1440, uiSize: 14, zoom: 1 },
  { locale: "en", theme: "system", scheme: "dark", width: 390, uiSize: 12, zoom: 1 },
  { locale: "zh-CN", theme: "dark", scheme: "dark", width: 390, uiSize: 24, zoom: 1 },
  { locale: "en-XA", theme: "system", scheme: "light", width: 390, uiSize: 24, zoom: 1.1 }
] as const;

for (const { locale, theme, scheme, width, uiSize, zoom } of cases) {
  const directory = locale === "en-XA" ? testLocaleDirectory : webDirectory;
  const mountedIt = browserPath && directory ? it : it.skip;
  mountedIt(`keeps pairing controls readable and keyboard accessible at ${width}px, ${uiSize}px type, ${locale} and ${theme} theme`, { timeout: 60_000 }, async () => {
    const node = await OrchestratorE2eFixture.start({ webDirectory: directory });
    try {
      const browser = await chromium.launch({ executablePath: browserPath, headless: true });
      try {
        const page = await browser.newPage({ viewport: { width, height: 900 }, locale: "en-US",
          colorScheme: scheme, reducedMotion: "reduce", hasTouch: width < 500 });
        await routeFixtureDiscovery(page.context(), node.baseUrl);
        await page.goto(node.baseUrl);
        const card = page.locator(".connection-card");
        await card.waitFor();
        await appearanceRow(page, { locale, theme, uiSize, windowZoom: zoom });
        await page.reload();
        await card.waitFor();
        await page.waitForFunction(({ locale, theme, uiSize, zoom, width }) => {
          const expectedBodySize = (width <= 720 ? Math.round((uiSize * 13) / 14) : uiSize) + "px";
          return document.documentElement.lang === locale &&
            document.documentElement.dataset.theme === theme &&
            getComputedStyle(document.documentElement).getPropertyValue("--app-ui-font-size").trim() === uiSize + "px" &&
            getComputedStyle(document.body).fontSize === expectedBodySize &&
            Number(getComputedStyle(document.documentElement).zoom) === zoom;
        }, { locale, theme, uiSize, zoom, width });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

        const checkCard = async (dark: boolean) => {
          const panel = await card.evaluate(element => {
            const css = getComputedStyle(element);
            const corners = getComputedStyle(element, "::after");
            return { radius: css.borderTopLeftRadius, border: css.borderTopWidth, background: css.backgroundColor,
              blur: css.backdropFilter, shadow: css.boxShadow, marks: corners.backgroundImage, hit: corners.pointerEvents };
          });
          expect(panel).toMatchObject({ radius: "4px", blur: "none", hit: "none",
            background: dark ? "rgb(32, 32, 32)" : "rgb(255, 255, 255)" });
          expect(Math.round(Number.parseFloat(panel.border) * zoom)).toBe(1);
          expect(panel.shadow).toContain((dark ? "rgb(9, 9, 9)" : "rgb(216, 216, 216)") + " 4px 4px 0px 0px");
          expect(panel.marks.match(/linear-gradient/g)).toHaveLength(8);
        };
        await checkCard(scheme === "dark");
        if (theme === "system") {
          await setBrowserColorScheme(page, scheme === "dark" ? "light" : "dark");
          await checkCard(scheme === "light");
          await setBrowserColorScheme(page, scheme);
        }

        const tabs = card.locator(".connection-tabs button");
        await tabs.last().focus();
        await page.keyboard.press("Enter");
        const method = card.locator(".connection-method").first();
        await method.waitFor();
        await page.keyboard.press("Tab");
        expect(await method.evaluate(element => element.matches(":focus-visible") &&
          getComputedStyle(element).outlineStyle === "solid")).toBe(true);
        const fits = await tabs.evaluateAll(items => items.every(item => {
          const rect = item.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= innerWidth + 1 && item.scrollWidth <= item.clientWidth + 1;
        }));
        expect(fits).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        expect(await method.evaluate(element => element.scrollHeight <= element.clientHeight + 1)).toBe(true);
        if (process.env.RUNNER_TEMP) {
          const evidence = join(process.env.RUNNER_TEMP, "joko-web-evidence", "connection-layout");
          await mkdir(evidence, { recursive: true });
          await page.screenshot({ path: join(evidence, `${locale}-${theme}-${width}.png`), animations: "disabled" });
        }
        await page.keyboard.press("Enter");
        await card.locator(".device-authorization textarea").first().waitFor();
      } finally { await browser.close(); }
    } finally { await node.close({ removeRoot: true }); }
  });
}
