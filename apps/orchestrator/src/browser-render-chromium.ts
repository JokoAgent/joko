import { setTimeout as delay } from "node:timers/promises";
import type { CDPSession, Page, Route } from "playwright-core";
import sharp from "sharp";
import {
  BrowserRenderError, MAX_RENDER_PIXELS, type BrowserRenderHost, type BrowserRenderShot, type BrowserRenderSource
} from "./browser-render.js";
import { withIsolatedChromium } from "./isolated-chromium.js";

const localEntry = "https://preview.invalid/index.html";
const htmlPolicy = "script-src 'unsafe-inline' 'unsafe-eval'; worker-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; sandbox allow-scripts";
const timeoutError = () => new BrowserRenderError("BROWSER_RENDER_TIMEOUT", "The isolated preview timed out.");
const badCapture = () => new BrowserRenderError("BROWSER_RENDER_FAILED", "The isolated preview returned an invalid capture.");

function allowed(url: URL, origin: string) {
  return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && url.origin === origin;
}

/** Chromium stays offline. The host can serve only the initial snapshot or GET/HEADs at the exact preview origin. */
async function serve(route: Route, page: Page, source: BrowserRenderSource, remaining: () => number) {
  const request = route.request();
  const url = new URL(request.url());
  if (request.frame().page() !== page || !["GET", "HEAD"].includes(request.method())) return false;
  if ("html" in source) {
    if (url.href !== localEntry || !request.isNavigationRequest() || request.frame() !== page.mainFrame()) return false;
    await route.fulfill({
      status: 200, contentType: "text/html; charset=utf-8", body: source.html,
      headers: { "content-security-policy": htmlPolicy, "referrer-policy": "no-referrer" }
    });
    return true;
  }
  const origin = source.url.origin;
  let next = url;
  // Never let an HTTP client or a service worker follow an unchecked redirect.
  for (let hop = 0; hop <= 8 && allowed(next, origin); hop++) {
    const response = await route.fetch({ url: next.href, maxRedirects: 0, timeout: remaining() });
    try {
      const location = response.headers()["location"];
      if ([301, 302, 303, 307, 308].includes(response.status()) && location) {
        next = new URL(location, next);
        continue;
      }
      await route.fulfill({ response });
      return true;
    } finally { await response.dispose(); }
  }
  return false;
}

async function emulate(client: CDPSession, shot: BrowserRenderShot) {
  await client.send("Emulation.setDeviceMetricsOverride", {
    ...shot.viewport, deviceScaleFactor: shot.deviceScaleFactor, mobile: false
  });
  await client.send("Emulation.setEmulatedMedia", {
    features: shot.colorScheme ? [{ name: "prefers-color-scheme", value: shot.colorScheme }] : []
  });
}

interface Rect { x: number; y: number; width: number; height: number }
export function boundedCapture(rect: Rect, scale: number, viewportHeight: number) {
  if (![rect.x, rect.y, rect.width, rect.height, scale].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0 || scale < 1) {
    throw badCapture();
  }
  const width = Math.ceil(rect.width), height = Math.ceil(rect.height);
  // Keep the first viewport even for pages that scroll in both directions.
  const firstPixels = Math.ceil(Math.min(viewportHeight, height) * scale);
  const clippedWidth = Math.min(width, Math.floor(Math.floor(MAX_RENDER_PIXELS / firstPixels) / scale));
  const rows = Math.floor(MAX_RENDER_PIXELS / Math.ceil(clippedWidth * scale));
  const clippedHeight = Math.min(height, 16_000, Math.floor(rows / scale));
  if (clippedWidth < 1 || clippedHeight < 1) throw badCapture();
  return {
    clip: { x: Math.max(0, rect.x), y: Math.max(0, rect.y), width: clippedWidth, height: clippedHeight, scale: 1 },
    truncated: width > clippedWidth || height > clippedHeight
  };
}

async function capture(page: Page, client: CDPSession, shot: BrowserRenderShot) {
  let rect: Rect | undefined;
  let contentSize: Pick<Rect, "width" | "height"> | undefined;
  if (shot.selector) {
    const target = await page.evaluate(selector => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { x: box.left + scrollX, y: box.top + scrollY, width: box.width, height: box.height };
    }, shot.selector).catch(() => undefined);
    if (!target || target.width <= 0 || target.height <= 0) {
      throw new BrowserRenderError("BROWSER_RENDER_FAILED", "The CSS selector did not match a visible element.");
    }
    rect = target;
  } else if (shot.fullPage) {
    const { cssContentSize } = await client.send("Page.getLayoutMetrics");
    contentSize = {
      width: Math.max(shot.viewport.width, Math.ceil(cssContentSize.width)),
      height: Math.max(shot.viewport.height, Math.ceil(cssContentSize.height))
    };
    rect = { x: 0, y: 0, ...contentSize };
  }
  const area = rect && boundedCapture(rect, shot.budgetScale, shot.viewport.height);
  const result = await client.send("Page.captureScreenshot", {
    format: shot.type, fromSurface: true, ...(shot.type === "jpeg" ? { quality: 85 } : {}),
    ...(area ? { captureBeyondViewport: true, clip: area.clip } : {})
  });
  const buffer = Buffer.from(result.data, "base64");
  const { width, height } = await sharp(buffer, { limitInputPixels: MAX_RENDER_PIXELS }).metadata();
  if (!width || !height || width * height > MAX_RENDER_PIXELS) throw badCapture();
  return { buffer, width, height, ...(area?.truncated ? { truncated: true } : {}), ...(contentSize ? { contentSize } : {}) };
}

export function chromiumPreviewCapture(executablePath: string): BrowserRenderHost["capture"] {
  return async (source, shots, timeoutMs, signal) =>
    withIsolatedChromium({ executablePath, timeoutMs, signal, timeoutError }, async (browser, remaining) => {
      const first = shots[0]!;
      const context = await browser.newContext({
        offline: true, serviceWorkers: "block", acceptDownloads: false, permissions: [], viewport: first.viewport
      });
      const page = await context.newPage();
      let blockedRequests = 0;
      context.on("page", child => { void child.close().catch(() => undefined); });
      await context.routeWebSocket("**/*", socket => {
        blockedRequests++;
        void socket.close({ code: 1008, reason: "Isolated preview" }).catch(() => undefined);
      });
      await context.route("**/*", async route => {
        if (await serve(route, page, source, remaining).catch(() => false)) return;
        blockedRequests++;
        await route.abort("blockedbyclient").catch(() => undefined);
      });
      const client = await context.newCDPSession(page);
      await emulate(client, first);
      await page.goto("url" in source ? source.url.href : localEntry, { waitUntil: "load", timeout: remaining() });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const fontsReady = await Promise.race([
        page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => false),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), Math.min(5_000, remaining())); })
      ]).finally(() => clearTimeout(timer));
      const images = [];
      for (const [index, item] of shots.entries()) {
        signal?.throwIfAborted();
        if (index > 0) await emulate(client, item);
        if (item.scrollY !== undefined || index > 0) {
          await page.evaluate(top => window.scrollTo({ left: 0, top, behavior: "instant" }), item.scrollY ?? 0);
        }
        if (item.waitMs) await delay(Math.min(item.waitMs, remaining()), undefined, { signal });
        await page.evaluate(() => new Promise<void>(resolve => {
          const fallback = setTimeout(resolve, 250);
          requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(fallback); resolve(); }));
        }));
        images.push(await capture(page, client, item));
      }
      return { images, fontsReady, blockedRequests };
    }).catch(error => {
      if (signal?.aborted || error instanceof BrowserRenderError) throw error;
      if (error instanceof Error && error.name === "TimeoutError") throw timeoutError();
      throw new BrowserRenderError("BROWSER_RENDER_FAILED", "Could not load or capture the isolated preview.");
    });
}
