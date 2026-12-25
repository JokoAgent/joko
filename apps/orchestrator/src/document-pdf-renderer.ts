import { withIsolatedChromium } from "./isolated-chromium.js";
import { PdfRenderError, type PdfRenderer, type PdfRenderRequest, type PdfRenderOutput } from "@joko/tool-document";

let renderChain: Promise<void> = Promise.resolve();

function renderTimeout(): PdfRenderError {
  return new PdfRenderError("RENDER_TIMEOUT", "PDF rendering exceeded 30 seconds.");
}

/** One ephemeral, network-isolated Chromium job at a time. */
export class ChromiumDocumentPdfRenderer implements PdfRenderer {
  constructor(readonly executablePath: string) {}

  render(input: PdfRenderRequest): Promise<PdfRenderOutput> {
    const run = renderChain.then(() => this.#renderOnce(input), () => this.#renderOnce(input));
    renderChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async #renderOnce(input: PdfRenderRequest): Promise<PdfRenderOutput> {
    try {
      return await withIsolatedChromium({
        executablePath: this.executablePath, timeoutMs: input.timeoutMs, signal: input.signal, timeoutError: renderTimeout
      }, async (browser, remaining) => {
        const context = await browser.newContext({
          acceptDownloads: false, serviceWorkers: "block", offline: true,
          viewport: { width: 1024, height: 1440 }, permissions: []
        });
        await context.route("**/*", route => route.abort("blockedbyclient"));
        await context.routeWebSocket("**/*", route => route.close({ code: 1008, reason: "PDF rendering is offline" }));
        const page = await context.newPage();
        page.on("popup", popup => { void popup.close().catch(() => undefined); });
        await page.setContent(input.html, { waitUntil: "load", timeout: remaining() });
        await page.emulateMedia({ media: "print" });
        await page.evaluate(() => { document.documentElement.getBoundingClientRect(); });
        input.signal?.throwIfAborted();
        let fontTimer: ReturnType<typeof setTimeout> | undefined;
        const fontsReady = await Promise.race([
          page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => false),
          new Promise<false>(resolve => { fontTimer = setTimeout(() => resolve(false), Math.min(input.fontTimeoutMs, remaining())); })
        ]).finally(() => { if (fontTimer) clearTimeout(fontTimer); });
        await page.evaluate(() => new Promise<void>(resolve => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }));
        input.signal?.throwIfAborted();
        const buffer = await page.pdf({
          format: input.pageSize,
          landscape: input.landscape,
          printBackground: input.printBackground,
          margin: { top: `${input.margins.top}in`, bottom: `${input.margins.bottom}in`,
            left: `${input.margins.left}in`, right: `${input.margins.right}in` },
          preferCSSPageSize: false
        });
        return { buffer, fontsReady };
      });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      if (error instanceof PdfRenderError) throw error;
      throw new PdfRenderError("RENDER_FAILED", "PDF renderer could not complete the document.");
    }
  }
}
