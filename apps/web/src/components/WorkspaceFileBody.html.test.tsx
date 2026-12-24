// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { currentAppShortcutPlatform } from "../app-shortcuts.js";
import type { WorkspaceFilePreviewView } from "../model.js";
import { translate } from "../i18n.js";
import { WorkspaceFileBody } from "./WorkspaceFileBody.js";

vi.mock("./WorkspaceTextEditor.js", () => ({
  WorkspaceTextEditor: ({ value }: { readonly value: string }) => <pre data-source-editor>{value}</pre>
}));

const roots: Root[] = [];
beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("WorkspaceFileBody inline HTML and XHTML preview", () => {
  const page = (version: number): WorkspaceFilePreviewView => ({
    path: "report.html", name: "report.html", kind: "text", mediaType: "text/html",
    text: "<p>report " + version + "</p>", revision: "rev-" + version, byteSize: 15, truncated: false
  });

  function htmlSurface() {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const pending: ((preview: WorkspaceFilePreviewView) => void)[] = [];
    const controller = {
      state: { activeProfile: { id: "profile", serverId: "server" }, connectionGeneration: 1, effectiveLocale: "en", preferences: {} },
      readWorkspaceFile: () => new Promise<WorkspaceFilePreviewView>(resolve => pending.push(resolve)),
      getArtifactUrl: vi.fn(), releaseArtifactUrl: vi.fn()
    } as unknown as AppController;
    const preview = page(1);
    const show = async (visible = true, line?: number, disk = preview) => {
      await act(async () => root.render(<WorkspaceFileBody controller={controller} sessionId="task" workspaceId="workspace"
        path={disk.path} preview={disk} canWrite={false} visible={visible} line={line} />));
    };
    const refresh = async () => {
      const button = [...container.querySelectorAll("button")].find(node => node.textContent === translate("en", "common.refresh"));
      await act(async () => button!.click());
    };
    return { container, show, pending, refresh };
  }

  it("only lets the visible preview handle Find and reveals the HTML source", async () => {
    const hidden = htmlSurface(), active = htmlSurface();
    await hidden.show(false);
    await active.show();
    expect(active.container.querySelector("iframe")).not.toBeNull();
    const mac = currentAppShortcutPlatform() === "darwin";
    const event = new KeyboardEvent("keydown", { key: "f", code: "KeyF", metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true });
    await act(async () => { document.body.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(hidden.container.querySelector("[data-doc-search-bar]")).toBeNull();
    expect(active.container.querySelector("[data-doc-search-bar]")).not.toBeNull();
    expect(active.container.querySelector("iframe")).toBeNull();
    expect(active.container.querySelector(".workspace-file-body__text-stage")?.hasAttribute("hidden")).toBe(false);
  });

  it("reveals source for a new project line jump inside the already open HTML file", async () => {
    const surface = htmlSurface();
    await surface.show();
    expect(surface.container.querySelector("iframe")).not.toBeNull();
    await surface.show(true, 1);
    expect(surface.container.querySelector("iframe")).toBeNull();
    expect(surface.container.querySelector(".workspace-file-body__text-stage")?.hasAttribute("hidden")).toBe(false);
  });

  it("ignores an older HTML refresh after a second refresh or a newer disk preview", async () => {
    const { container, show, refresh, pending } = htmlSurface();
    await show();
    await refresh();
    await refresh();
    await act(async () => pending[1]!(page(3)));
    await act(async () => pending[0]!(page(2)));
    expect(container.querySelector("iframe")?.srcdoc).toContain("report 3");
    await refresh();
    await show(true, undefined, page(5));
    await act(async () => pending[2]!(page(4)));
    expect(container.querySelector("iframe")?.srcdoc).toContain("report 5");
  });

  it("renders HTML and XHTML in a sandboxed iframe, inlines local subresources, toggles source, refreshes and downloads", async () => {
    const pixelBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => pixelBytes.buffer.slice(0)
    }));
    vi.stubGlobal("fetch", fetchMock);

    let htmlVersion = 1;
    const htmlSource = () => `<!doctype html><html><head><link rel="stylesheet" href="./style.css"><link rel="stylesheet" href="../outside.css"></head><body><h1>Report v${htmlVersion}</h1><img src="./pixel.png"><img src="./huge.png"></body></html>`;
    const readWorkspaceHtmlSnapshot = vi.fn(async (_sessionId: string, workspaceId: string, path: string) => ({
      file: { workspaceId, relativePath: path, expectedRevision: `workspace-html:rev-${htmlVersion}` },
      html: path.endsWith(".xhtml")
        ? '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>XHTML body</p></body></html>'
        : htmlSource()
    }));
    const readWorkspaceFile = vi.fn(async (_workspaceId: string, path: string): Promise<WorkspaceFilePreviewView> => {
      if (path === "docs/style.css") {
        return { path, name: "style.css", kind: "text", mediaType: "text/css", text: "h1 { color: orange; }", byteSize: 21, revision: "css-1", truncated: false };
      }
      if (path === "docs/pixel.png") {
        return { path, name: "pixel.png", kind: "image", mediaType: "image/png", blobId: "blob-pixel", byteSize: pixelBytes.byteLength, revision: "png-1", truncated: false };
      }
      if (path === "docs/huge.png") {
        return { path, name: "huge.png", kind: "image", mediaType: "image/png", blobId: "blob-huge", byteSize: 3 * 1024 * 1024, revision: "huge-1", truncated: false };
      }
      return {
        path, name: "index.html", kind: "text", mediaType: "text/html", text: htmlSource(),
        byteSize: htmlSource().length, revision: `rev-${htmlVersion}`, truncated: false
      };
    });
    const getArtifactUrl = vi.fn(async (blobId: string) => `blob:http://localhost/${blobId}`);
    const releaseArtifactUrl = vi.fn();
    const downloadWorkspaceFile = vi.fn(async () => undefined);
    const openWorkspaceHtml = vi.fn(async () => undefined);

    const controller = {
      state: { activeProfile: { id: "profile", serverId: "server" }, connectionGeneration: 1, effectiveLocale: "en" as const, preferences: { locale: "en" as const, theme: "dark" as const } },
      readWorkspaceFile,
      readWorkspaceHtmlSnapshot,
      writeWorkspaceTextFile: vi.fn(),
      getArtifactUrl,
      releaseArtifactUrl,
      downloadArtifact: vi.fn(),
      downloadWorkspaceFile,
      openWorkspaceHtml
    } as unknown as AppController;

    const preview: WorkspaceFilePreviewView = {
      path: "docs/index.html",
      name: "index.html",
      kind: "text",
      mediaType: "text/html",
      text: htmlSource(),
      byteSize: htmlSource().length,
      revision: "rev-1",
      truncated: false
    };

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<WorkspaceFileBody controller={controller} sessionId="session-1" workspaceId="workspace-1" path="docs/index.html" preview={preview} canWrite={false} />);
    });
    await flush();

    const frame = container.querySelector<HTMLIFrameElement>("iframe.workspace-file-body__html-frame");
    expect(frame).not.toBeNull();
    expect(frame!.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame!.getAttribute("referrerpolicy")).toBe("no-referrer");
    const srcDoc = frame!.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Content-Security-Policy");
    expect(srcDoc).toContain("Report v1");
    expect(srcDoc).toContain("data:text/css;base64,");
    expect(srcDoc).toContain("data:image/png;base64,");
    expect(srcDoc).toContain("../outside.css");
    expect(readWorkspaceFile).not.toHaveBeenCalledWith("workspace-1", expect.stringContaining("outside.css"));
    expect(releaseArtifactUrl).toHaveBeenCalledWith("blob-pixel");
    expect(container.textContent).toContain("1 local resource(s) exceeded the preview limit.");

    const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === label);

    // Refresh loads new revision from workspace snapshot.
    htmlVersion = 2;
    await act(async () => { button(translate("en", "common.refresh"))!.click(); });
    await flush();
    expect(container.querySelector<HTMLIFrameElement>("iframe")?.getAttribute("srcdoc")).toContain("Report v2");

    // Download delegates to downloadWorkspaceFile for the current workspace file.
    await act(async () => { button(translate("en", "workspace.downloadFile"))!.click(); });
    await flush();
    expect(downloadWorkspaceFile).toHaveBeenCalledWith("workspace-1", expect.objectContaining({ path: "docs/index.html", revision: "rev-2" }), expect.anything());

    // Open in browser delegates to openWorkspaceHtml.
    await act(async () => { button(translate("en", "workspace.openInBrowser"))!.click(); });
    expect(openWorkspaceHtml).toHaveBeenCalledWith("session-1", "workspace-1", "docs/index.html");

    // Toggle to source view and back to preview.
    await act(async () => { button(translate("en", "workspace.showSource"))!.click(); });
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector(".workspace-file-body__text-stage")?.hasAttribute("hidden")).toBe(false);
    await act(async () => { button(translate("en", "workspace.showPreview"))!.click(); });
    await flush();
    expect(container.querySelector("iframe")).not.toBeNull();

    // XHTML file renders with XML declaration stripped before CSP meta.
    const xhtmlPreview: WorkspaceFilePreviewView = {
      path: "docs/report.xhtml",
      name: "report.xhtml",
      kind: "text",
      mediaType: "application/xhtml+xml",
      text: '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>XHTML body</p></body></html>',
      byteSize: 120,
      revision: "xhtml-1",
      truncated: false
    };
    await act(async () => {
      root.render(<WorkspaceFileBody controller={controller} sessionId="session-1" workspaceId="workspace-1" path="docs/report.xhtml" preview={xhtmlPreview} canWrite={false} />);
    });
    await flush();
    const xhtmlSrcDoc = container.querySelector<HTMLIFrameElement>("iframe")?.getAttribute("srcdoc") ?? "";
    expect(xhtmlSrcDoc).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy"/u);
    expect(xhtmlSrcDoc).not.toContain("<?xml");
    expect(xhtmlSrcDoc).toContain("XHTML body");
  });

  it("keeps truncated or oversized HTML in source view and fails closed on revoked snapshot or owner switch", async () => {
    let abortSignal: AbortSignal | undefined;
    let resolveLate!: (value: { file: { workspaceId: string; relativePath: string; expectedRevision: string }; html: string }) => void;
    const readWorkspaceHtmlSnapshot = vi.fn(
      (_sessionId: string, _workspaceId: string, _path: string, signal: AbortSignal) => {
        abortSignal = signal;
        return new Promise<{ file: { workspaceId: string; relativePath: string; expectedRevision: string }; html: string }>((resolve) => {
          resolveLate = resolve;
        });
      }
    );
    const baseController = (connectionGeneration: number, snapshotImpl = readWorkspaceHtmlSnapshot) => ({
      state: { activeProfile: { id: "profile", serverId: "server" }, connectionGeneration, effectiveLocale: "en" as const, preferences: { locale: "en" as const, theme: "dark" as const } },
      readWorkspaceFile: vi.fn(),
      readWorkspaceHtmlSnapshot: snapshotImpl,
      writeWorkspaceTextFile: vi.fn(),
      getArtifactUrl: vi.fn(),
      releaseArtifactUrl: vi.fn(),
      downloadArtifact: vi.fn(),
      downloadWorkspaceFile: vi.fn()
    }) as unknown as AppController;

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    // Truncated/oversized HTML stays in source view with no iframe.
    await act(async () => {
      root.render(<WorkspaceFileBody
        controller={baseController(1)}
        sessionId="session-1"
        workspaceId="workspace-1"
        path="huge.html"
        preview={{ path: "huge.html", name: "huge.html", kind: "text", mediaType: "text/html", text: "<p>partial</p>", byteSize: 3 * 1024 * 1024, revision: "r1", truncated: true }}
        canWrite={false}
      />);
    });
    await flush();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain(translate("en", "workspace.htmlPreviewTooLarge"));
    expect(readWorkspaceHtmlSnapshot).not.toHaveBeenCalled();

    // Owner/connection switch aborts in-flight snapshot and rejects revoked reads cleanly.
    const smallPreview: WorkspaceFilePreviewView = {
      path: "page.html", name: "page.html", kind: "text", mediaType: "text/html", text: "<p>old</p>", byteSize: 10, revision: "r1", truncated: false
    };
    await act(async () => {
      root.render(<WorkspaceFileBody controller={baseController(1)} sessionId="session-1" workspaceId="workspace-1" path="page.html" preview={smallPreview} canWrite={false} />);
    });
    expect(abortSignal?.aborted).toBe(false);
    const revokedSnapshot = vi.fn(async () => { throw new Error("Revoked"); });
    await act(async () => {
      root.render(<WorkspaceFileBody controller={baseController(2, revokedSnapshot)} sessionId="session-1" workspaceId="workspace-1" path="page.html" preview={smallPreview} canWrite={false} />);
    });
    expect(abortSignal?.aborted).toBe(true);
    await act(async () => {
      resolveLate({ file: { workspaceId: "workspace-1", relativePath: "page.html", expectedRevision: "rev" }, html: "<p>Leaked</p>" });
    });
    await flush();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(translate("en", "workspace.htmlPreviewUnavailable"));
  });
});
