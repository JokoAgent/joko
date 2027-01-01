import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { buildMobileComposerRichApplyScript, buildMobileComposerRichConfigScript, buildMobileComposerRichInputHtml } from "./mobile-composer-rich-input-html";

it.skipIf(!process.env["JOKO_BROWSER_EXECUTABLE"])("keeps a restored mobile draft unfocused until the first tap or explicit focus", async () => {
  const browser = await chromium.launch({ executablePath: process.env["JOKO_BROWSER_EXECUTABLE"], headless: true });
  const config = {
    accessibilityLabel: "Task message", labels: { taskMessage: "Task message", selectedCommand: "Command", structuredItem: "Item" },
    theme: { background: "#ffffff", border: "#cccccc", chip: "#f4f4f4", focus: "#ff9800", placeholder: "#777777",
      text: "#17120a", textSecondary: "#666666" },
    commandPaletteOpen: false, editable: true, locale: "en" as const, maxHeight: 264, placeholder: "Type a message or hold to talk"
  };
  try {
    for (const editable of [true, false]) {
      const page = await browser.newPage({ viewport: { width: 294, height: 44 }, hasTouch: true, isMobile: true });
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.evaluate("window.events=[];window.ReactNativeWebView={postMessage:s=>window.events.push(JSON.parse(s))}");
      const focused = () => page.evaluate<boolean>("document.activeElement === document.getElementById('root')");
      const events = () => page.evaluate<string[]>("window.events.map(e=>e.type).filter(t=>t==='focus'||t==='blur')");
      const offsets = () => page.evaluate("[getSelection().anchorOffset,getSelection().focusOffset]");
      const replacement = { version: 1 as const, nodes: [{ type: "text" as const, text: "hello" }] };
      await page.setContent(buildMobileComposerRichInputHtml({ ...config, editable, instanceId: "editor", documentId: 1,
        document: { version: 1, nodes: [] }, selection: { start: 0, end: 0 } }));
      expect(await focused()).toBe(false);
      await page.evaluate(buildMobileComposerRichConfigScript(config));
      await page.evaluate(buildMobileComposerRichApplyScript({ document: replacement, documentId: 2, selection: { start: 1, end: 4 }, focus: false }));
      expect(await focused()).toBe(false);
      expect(await events()).toEqual([]);
      await page.touchscreen.tap(147, 22);
      expect(await focused()).toBe(true);
      expect(await events()).toEqual(["focus"]);
      expect(await offsets()).toEqual([5, 5]);
      await page.evaluate(buildMobileComposerRichApplyScript({ document: replacement, documentId: 3, selection: { start: 2, end: 3 }, focus: false }));
      expect(await offsets()).toEqual([2, 3]);
      await page.evaluate("window.jokoComposer.blur()");
      await page.evaluate(buildMobileComposerRichApplyScript({ document: replacement, documentId: 4, selection: { start: 1, end: 4 }, focus: false }));
      expect(await focused()).toBe(false);
      await page.evaluate("window.jokoComposer.focus()");
      expect(await offsets()).toEqual([1, 4]);
      await page.evaluate("window.jokoComposer.blur()");
      await page.evaluate(buildMobileComposerRichApplyScript({ document: replacement, documentId: 5, selection: { start: 2, end: 2 }, focus: true }));
      expect(await focused()).toBe(true);
      expect(await offsets()).toEqual([2, 2]);
      expect(await events()).toEqual(["focus", "blur", "focus", "blur", "focus"]);
      expect(errors).toEqual([]);
      await page.close();
    }
  } finally { await browser.close(); }
}, 30_000);
