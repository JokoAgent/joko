import { randomUUID } from "node:crypto";
import { BrowserWindow, session } from "electron";
import { PARTNER_NETWORK_HTML_LIMIT, partnerNetworkHtmlName } from "@joko/contracts";
import type { NativeFileActionScope } from "./native-file-action-requests.js";

const LEASE_MS = 8_000;
const CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; connect-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
const validId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id);

/** Present exactly the received document. The isolated window has no Joko bridge or resource-reading API. */
export class PartnerNetworkHtmlWindows {
  readonly #open = new Map<string, { window: BrowserWindow; scope: NativeFileActionScope; timer: NodeJS.Timeout }>();

  async open(request: unknown, scope: NativeFileActionScope): Promise<boolean> {
    if (!request || typeof request !== "object" || Object.keys(request).sort().join(",") !== "bytes,name,requestId") throw new Error("Invalid room HTML preview.");
    const { requestId, name, bytes } = request as Record<string, unknown>;
    if (!validId(requestId) || typeof name !== "string" || !partnerNetworkHtmlName(name) || !(bytes instanceof Uint8Array)
      || bytes.byteLength < 1 || bytes.byteLength > PARTNER_NETWORK_HTML_LIMIT || this.#open.has(requestId) || this.#open.size >= 8 || !scope.isCurrent()) return false;
    const body = Uint8Array.from(bytes), opaque = randomUUID(), url = `http://${opaque}.preview.joko.localhost/document.html`;
    const partition = session.fromPartition(`room-html-${opaque}`, { cache: false });
    const window = new BrowserWindow({ show: false, width: 900, height: 680, title: name, autoHideMenuBar: true,
      webPreferences: { session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
        webviewTag: false, devTools: false, navigateOnDragDrop: false, disableDialogs: true, spellcheck: false } });
    const timer = setTimeout(() => this.close(requestId, scope), LEASE_MS); timer.unref();
    this.#open.set(requestId, { window, scope, timer });
    const current = () => this.#open.get(requestId)?.window === window && scope.isCurrent() && !window.isDestroyed();
    window.once("closed", () => {
      clearTimeout(timer); this.#open.delete(requestId);
      partition.protocol.unhandle("http"); partition.webRequest.onBeforeRequest(null);
      void partition.clearStorageData().catch(() => {});
    });
    try {
      partition.enableNetworkEmulation({ offline: true });
      window.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      partition.setPermissionRequestHandler((_contents, _permission, finish) => finish(false));
      partition.setPermissionCheckHandler(() => false);
      partition.setDisplayMediaRequestHandler((_request, finish) => finish({}));
      partition.on("will-download", event => event.preventDefault());
      partition.webRequest.onBeforeRequest((request, finish) => finish({ cancel: !current() || request.url !== url || request.resourceType !== "mainFrame" }));
      partition.protocol.handle("http", request => current() && request.url === url && request.method === "GET"
        ? new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": CSP,
          "Referrer-Policy": "no-referrer", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } }) : new Response(null, { status: 403 }));
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", event => event.preventDefault());
      window.webContents.on("will-redirect", event => event.preventDefault());
      window.webContents.on("page-title-updated", event => event.preventDefault());
      window.webContents.on("render-process-gone", () => this.close(requestId, scope));
      await window.loadURL(url);
      if (!current()) { this.close(requestId, scope); return false; }
      window.show(); return true;
    } catch (error) { this.close(requestId, scope); throw error; }
  }

  renew(id: unknown, scope: NativeFileActionScope): boolean {
    const view = validId(id) ? this.#open.get(id) : undefined;
    if (!view || view.scope.id !== scope.id || view.window.isDestroyed()) return false;
    if (!scope.isCurrent()) { this.close(id, scope); return false; }
    view.timer.refresh(); return true;
  }
  close(id: unknown, scope: NativeFileActionScope): void {
    const view = validId(id) ? this.#open.get(id) : undefined;
    if (view?.scope.id === scope.id && !view.window.isDestroyed()) view.window.destroy();
  }
  retire(scopeId: string): void {
    for (const [id, view] of this.#open) if (view.scope.id === scopeId) this.close(id, view.scope);
  }

  closeAll(): void {
    for (const [id, view] of this.#open) this.close(id, view.scope);
  }
}
