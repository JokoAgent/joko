import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { buildMobileComposerRichApplyScript, buildMobileComposerRichConfigScript, buildMobileComposerRichInputHtml } from "./mobile-composer-rich-input-html";

const config = {
  accessibilityLabel: "Task message", labels: { taskMessage: "Task message", selectedCommand: "Command", structuredItem: "Item" },
  theme: { background: "#ffffff", border: "#cccccc", chip: "#f4f4f4", focus: "#ff9800", placeholder: "#777777",
    text: "#17120a", textSecondary: "#666666" },
  commandPaletteOpen: false, editable: true, locale: "en" as const, maxHeight: 264, placeholder: "Type a message or hold to talk"
};

it.skipIf(!process.env["JOKO_BROWSER_EXECUTABLE"])("keeps a restored mobile draft unfocused until the first tap or explicit focus", async () => {
  const browser = await chromium.launch({ executablePath: process.env["JOKO_BROWSER_EXECUTABLE"], headless: true });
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

it.skipIf(!process.env["JOKO_BROWSER_EXECUTABLE"])("recovers an interrupted software keyboard once on tap or focus without losing the selection or stealing a later focus", async () => {
  const browser = await chromium.launch({ executablePath: process.env["JOKO_BROWSER_EXECUTABLE"], headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 294, height: 44 }, hasTouch: true, isMobile: true });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.evaluate("window.events=[];window.ReactNativeWebView={postMessage:s=>window.events.push(JSON.parse(s))}");
    await page.setContent(buildMobileComposerRichInputHtml({ ...config, instanceId: "editor", documentId: 1,
      document: { version: 1, nodes: [{ type: "text", text: "kept" }] }, selection: { start: 1, end: 3 } }));
    const run = (source: string) => page.evaluate(`(() => {const editor = window.jokoComposer; ${source}})()`);
    const settle = () => page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))");
    const focusEvents = () => page.evaluate("window.events.map(e=>e.type).filter(t=>t==='focus'||t==='blur')");
    const domEvents = () => page.evaluate("window.changes.splice(0)");
    const frame = "editor.keyboard('editor','willShow',320);";
    const interrupted = frame + "editor.keyboard('editor','didShow',0);";
    const hide = "editor.keyboard('editor','didHide',0);";
    await run("window.changes=[];for(const e of ['focus','blur']) document.querySelector('#root').addEventListener(e,()=>window.changes.push(e));editor.focus()");
    expect(await domEvents()).toEqual(["focus"]);
    await run(interrupted + "editor.focus()");
    await settle();
    expect(await domEvents()).toEqual(["blur", "focus"]);
    expect(await page.evaluate("[getSelection().anchorOffset,getSelection().focusOffset]")).toEqual([1, 3]);
    expect(await focusEvents()).toEqual(["focus"]);
    for (const events of [hide, frame + "editor.keyboard('editor','didShow',44);" + hide,
      "editor.keyboard('other','willShow',300);editor.keyboard('editor','didShow',0);", interrupted + frame]) {
      await run(events + "editor.focus()");
      await settle();
      expect(await domEvents()).toEqual([]);
    }
    await run("editor.keyboard('editor','didShow',320);" + hide);
    await page.touchscreen.tap(147, 22);
    await settle();
    expect(await domEvents()).toEqual(["blur", "focus"]);
    expect(await focusEvents()).toEqual(["focus"]);
    expect(await page.locator("#root").innerText()).toBe("kept");
    expect(await page.evaluate("[getSelection().anchorOffset,getSelection().focusOffset]")).toEqual([4, 4]);
    await run(interrupted + "editor.focus();editor.blur()");
    await settle();
    expect(await domEvents()).toEqual(["blur"]);
    expect(await focusEvents()).toEqual(["focus", "blur"]);
    await run("editor.focus();" + interrupted + "editor.focus();editor.setConfig({editable:false})");
    await settle();
    expect(await domEvents()).toEqual(["focus", "blur"]);
    expect(await focusEvents()).toEqual(["focus", "blur", "focus", "blur"]);
    expect(await page.evaluate("document.activeElement===document.querySelector('#root')")).toBe(false);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 30_000);
