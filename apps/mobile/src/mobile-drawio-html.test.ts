import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { buildMobileDrawioHtml, MOBILE_DRAWIO_MAX_SOURCE_CHARS, parseMobileDrawioStatus } from "./mobile-drawio-html";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const transformer = require(resolve(root, "svg-string-transformer.cjs"));
const colors = {
  surface: "#ffffff",
  background: "#f7f6f3",
  ink: "#242a2d",
  muted: "#637073",
  accent: "#ff9800",
  border: "#e1e2df",
  negative: "#cc634e"
};

describe("mobile draw.io diagram runtime", () => {
  it("bundles the vendored offline GraphViewer script with deterministic sha256", () => {
    const entry = resolve(root, "src", "drawio-viewer-runtime.drawiojs");
    const moduleSource = transformer.testing.buildDrawioRuntimeModule(readFileSync(entry, "utf8"), entry);
    const bundle = JSON.parse(moduleSource.slice("module.exports = ".length, -1)) as {
      script: string;
      scriptSha256Hex: string;
    };
    expect(bundle.script.length).toBeGreaterThan(100_000);
    expect(bundle.script).toContain("GraphViewer");
    expect(bundle.script).toContain("mxStencilRegistry");
    expect(bundle.scriptSha256Hex).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("maps dark-mode auto only for System theme and locks explicit light and dark themes", () => {
    const xml = "<mxfile><diagram id='1'>Test</diagram></mxfile>";
    const systemHtml = buildMobileDrawioHtml({ instanceId: "d-sys", xml, colors, themePreference: "system" }, { script: "" });
    const lightHtml = buildMobileDrawioHtml({ instanceId: "d-light", xml, colors, themePreference: "light" }, { script: "" });
    const darkHtml = buildMobileDrawioHtml({ instanceId: "d-dark", xml, colors: { ...colors, surface: "#17120a", ink: "#f4f4f2" }, themePreference: "dark" }, { script: "" });
    expect(systemHtml).toContain('\\"dark-mode\\":\\"auto\\"');
    expect(lightHtml).toContain('\\"dark-mode\\":\\"light\\"');
    expect(darkHtml).toContain('\\"dark-mode\\":\\"dark\\"');
    expect(systemHtml).toContain("connect-src 'none'");
    expect(systemHtml).toContain('\\"highlight\\":\\"#ff9800\\"');
  });

  it("rejects invalid colors, empty XML, and over-limit XML", () => {
    expect(() => buildMobileDrawioHtml({ instanceId: "bad-color", xml: "<mxfile/>", colors: { ...colors, surface: "#fff;x:1" } }, { script: "" })).toThrow("invalid");
    expect(() => buildMobileDrawioHtml({ instanceId: "empty", xml: "", colors }, { script: "" })).toThrow("invalid");
    expect(() => buildMobileDrawioHtml({ instanceId: "huge", xml: "a".repeat(MOBILE_DRAWIO_MAX_SOURCE_CHARS + 1), colors }, { script: "" })).toThrow("invalid");
  });

  it("locks stencil loading, blocks external links, protects against script breakout, and reports ready/error states", async () => {
    const xml = '<mxfile><diagram id="p1">Flow</diagram><!-- </script><script>window.injected=true</script> --></mxfile>';
    const messages: string[] = [];
    const customLinkClicked = vi.fn(() => true);
    const createViewerForElement = vi.fn((el: HTMLElement, onReady: (viewer: unknown) => void) => {
      onReady({ graph: { customLinkClicked } });
      return el;
    });
    const Graph = Object.assign(function Graph() {}, {
      prototype: { openLink: vi.fn(() => "should-be-replaced") },
      isPageLink: (link: string) => link.startsWith("data:page/id,")
    });
    const mxStencilRegistry = { dynamicLoading: true, allowEval: true };
    const html = buildMobileDrawioHtml({ instanceId: "drawio-1", xml, colors, themePreference: "light" }, { script: "" });
    const dom = new JSDOM(html, {
      runScripts: "dangerously",
      beforeParse(window: Window) {
        Object.assign(window, {
          Graph,
          GraphViewer: { createViewerForElement },
          mxStencilRegistry,
          ReactNativeWebView: { postMessage: (raw: string) => messages.push(raw) }
        });
      }
    });
    try {
      await vi.waitFor(() => expect(messages.some(raw => parseMobileDrawioStatus(raw, "drawio-1")?.state === "ready")).toBe(true));
      expect(dom.window.injected).toBeUndefined();
      expect(mxStencilRegistry.dynamicLoading).toBe(false);
      expect(mxStencilRegistry.allowEval).toBe(false);
      expect(Graph.prototype.openLink()).toBeNull();
      expect(createViewerForElement).toHaveBeenCalledOnce();
      expect(parseMobileDrawioStatus(messages[0]!, "other-instance")).toBeUndefined();
    } finally {
      dom.window.close();
    }

    const corruptMessages: string[] = [];
    const corruptHtml = buildMobileDrawioHtml({ instanceId: "drawio-bad", xml: "<mxfile><broken", colors }, { script: "" });
    const corruptDom = new JSDOM(corruptHtml, {
      runScripts: "dangerously",
      beforeParse(window: Window) {
        Object.assign(window, {
          Graph,
          GraphViewer: { createViewerForElement },
          mxStencilRegistry: { dynamicLoading: true, allowEval: true },
          ReactNativeWebView: { postMessage: (raw: string) => corruptMessages.push(raw) }
        });
      }
    });
    try {
      await vi.waitFor(() => expect(corruptMessages.some(raw => parseMobileDrawioStatus(raw, "drawio-bad")?.state === "error")).toBe(true));
    } finally {
      corruptDom.window.close();
    }
  });
});
