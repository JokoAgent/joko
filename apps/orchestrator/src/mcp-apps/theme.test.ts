import { McpUiHostContextSchema } from "@modelcontextprotocol/ext-apps/app-bridge";
import { expect, it } from "vitest";
import { launchExtensionBrowser } from "../extension-browser.js";
import { withAppTheme } from "./theme.js";

const dual = '<html><head><meta name="color-scheme" content="light dark"><style>:root{--color-text-primary:#171717}</style></head><body></body></html>';

it("never parses supplied color values as script markup", () => {
  const page = withAppTheme(dual, McpUiHostContextSchema.parse({ theme: "dark", styles: { variables: { "--color-text-primary": "</script><p>forged" } } }));
  expect(page.match(/<\/script>/gu)).toHaveLength(1);
  expect(page).not.toContain("</script><p>");
  expect(withAppTheme(dual, {})).toBe(dual);
});

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("applies and changes only host-owned colors in dual-scheme sandbox pages", async () => {
  const browser = await launchExtensionBrowser(process.env.JOKO_BROWSER_EXECUTABLE!);
  try {
    const page = await browser.newPage();
    await page.setContent('<iframe sandbox="allow-scripts"></iframe>');
    const frame = page.frames()[1]!;
    const markup = (html: string) => withAppTheme(html, McpUiHostContextSchema.parse({ theme: "dark", styles: { variables: {
      "--color-background-primary": "#151515", "--color-text-primary": "#f0f0f0" } } }));
    const read = () => frame.evaluate(() => {
      const root = document.documentElement;
      return [root.style.colorScheme, getComputedStyle(root).getPropertyValue("--color-text-primary"),
        root.style.getPropertyValue("--color-background-primary")];
    });
    await frame.setContent(markup(dual));
    expect(await read()).toEqual(["dark", "#171717", "#151515"]);
    await page.evaluate(() => window.frames[0]!.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed",
      params: { theme: "light", styles: { variables: { "--color-background-primary": "#fafafa" } } } }, "*"));
    await expect.poll(read).toEqual(["light", "#171717", "#fafafa"]);
    await frame.setContent(markup(dual.replace("light dark", "dark")));
    expect(await read()).toEqual(["", "#171717", ""]);
  } finally { await browser.close(); }
});
