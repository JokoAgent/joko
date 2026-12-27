import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { buildMobileDrawioHtml, parseMobileDrawioStatus } from "./mobile-drawio-html";
import { buildMobileMarkdownRichHtml, parseMobileMarkdownRichStatus, type MobileMarkdownRichRuntime } from "./mobile-markdown-rich-html";
import { mobileDiagramTransfer } from "./mobile-paged-diagram";
import { mobileTextDocument } from "./mobile-text-pages";

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const transformer = require(resolve(root, "svg-string-transformer.cjs")).testing;
const colors = { background: "#ffffff", surface: "#ffffff", ink: "#111111", muted: "#777777",
  accent: "#ff9800", border: "#cccccc", negative: "#cc634e" };

it("sends only the exact current diagram chunks and never executes document bytes", async () => {
  const text = "<".repeat(1_048_570) + "😀</script><script>window.injected=true</script>\u2028";
  const { pages } = await mobileTextDocument(new TextEncoder().encode(text), new AbortController().signal);
  const transfer = mobileDiagramTransfer("one", "runtime", pages!);
  const received: string[] = [];
  let index = 0;
  while (!transfer.complete) {
    const request = "joko-diagram:part:one:" + index;
    expect(transfer.answer("joko-diagram:part:two:" + index)).toBeUndefined();
    expect(transfer.answer("joko-diagram:part:one:" + (index + 1))).toBeUndefined();
    const script = transfer.answer(request)!;
    expect(transfer.answer(request)).toBeUndefined();
    expect(new TextEncoder().encode(script).length).toBeLessThan(192 * 1_024);
    expect(script).not.toContain("</script>");
    const packet = JSON.parse(script.slice(script.indexOf("["), script.lastIndexOf("]") + 1));
    expect(packet.slice(0, 3)).toEqual(["one", index, index ? "document" : "runtime"]);
    if (index) received.push(packet[3]);
    index++;
  }
  expect(received.join("")).toBe(text);
  expect(transfer.answer("joko-diagram:part:one:" + index)).toBeUndefined();
});

it.skipIf(!process.env["JOKO_BROWSER_EXECUTABLE"]).each(["mermaid", "drawio"])(
  "renders a large %s in Chromium with the original offline runtime, without network or inline document bytes",
  { timeout: 45_000 }, async kind => {
    const mermaid = kind === "mermaid", instanceId = "paged-" + kind;
    const filename = resolve(root, "src", mermaid ? "rich-markdown-runtime.richjs" : "drawio-viewer-runtime.drawiojs");
    const build = mermaid ? transformer.buildRichMarkdownRuntimeModule : transformer.buildDrawioRuntimeModule;
    const bundle = JSON.parse(build(readFileSync(filename, "utf8"), filename).slice("module.exports = ".length, -1)) as MobileMarkdownRichRuntime & { script: string };
    const runtime = mermaid ? bundle.mermaidScript : bundle.script;
    const marker = "TailVisible";
    const text = mermaid
      ? "\uFEFFflowchart LR\n%% " + "x".repeat(1_100_000) + "\nAlpha-->TailVisible"
      : '<mxfile><!-- ' + "x".repeat(2_100_000) + ' --><diagram name="Main" id="a"><mxGraphModel><root>' +
        '<mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" parent="1" vertex="1" value="TailVisible">' +
        '<mxGeometry x="10" y="10" width="160" height="50" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>';
    const html = mermaid
      ? buildMobileMarkdownRichHtml({ instanceId, kind: "mermaid", zoomable: true, colors, paged: true, source: "" }, bundle)
      : buildMobileDrawioHtml({ instanceId, colors, paged: true, xml: "" }, bundle);
    expect(html).not.toContain(marker);
    expect(html.length).toBeLessThan(64 * 1024);
    const { pages } = await mobileTextDocument(new TextEncoder().encode(text), new AbortController().signal);
    const transfer = mobileDiagramTransfer(instanceId, runtime, pages!);
    const browser = await chromium.launch({ executablePath: process.env["JOKO_BROWSER_EXECUTABLE"], headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const statuses: string[] = [], external: string[] = [], errors: string[] = [];
      await page.route("**/*", route => { external.push(route.request().url()); return route.abort(); });
      page.on("pageerror", error => errors.push(error.message));
      await page.exposeFunction("receiveDiagram", async (message: string) => {
        const part = transfer.answer(message);
        if (part) { await page.evaluate(part); return; }
        const status = mermaid ? parseMobileMarkdownRichStatus(message, instanceId) : parseMobileDrawioStatus(message, instanceId);
        if (status) statuses.push(status.state);
      });
      await page.evaluate("window.ReactNativeWebView={postMessage:window.receiveDiagram}");
      await page.setContent(html);
      await expect.poll(() => ({ errors, state: statuses.at(-1), complete: transfer.complete }), { timeout: 25_000 })
        .toEqual({ errors: [], state: "ready", complete: true });
      const content = page.locator(mermaid ? "#root svg" : "#diagram svg");
      await expect.poll(async () => (await content.allTextContents()).join("")).toContain(marker);
      expect(external).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });
