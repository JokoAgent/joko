import type { BrowserWindow, Point, Rectangle } from "electron";
import type { MenubarHelperMessage, MenubarView } from "@joko/contracts";
import { parseMenubarHelperMessage } from "./native-task-status-contract.js";

interface TrayOptions {
  readonly platform: "win32" | "linux";
  readonly entry: string;
  readonly cursor: () => Point;
  readonly workArea: (point: Point) => Rectangle;
  readonly owner: () => string | undefined;
  readonly createWindow: () => BrowserWindow;
  readonly deliver: (action: MenubarHelperMessage) => void;
  readonly onFailure: (message: string) => void;
}
const contains = (rect: Rectangle, point: Point) => point.x >= rect.x && point.x < rect.x + rect.width
  && point.y >= rect.y && point.y < rect.y + rect.height;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

export function placeQuotaTray(anchor: Rectangle, area: Rectangle, height: number) {
  const width = Math.min(412, area.width);
  height = clamp(Math.ceil(height), Math.min(200, area.height), Math.min(690, area.height));
  const above = anchor.y - area.y, below = area.y + area.height - (anchor.y + anchor.height);
  const x = clamp(Math.round(anchor.x + (anchor.width - width) / 2), area.x, area.x + area.width - width);
  const y = clamp(above >= below ? anchor.y - height - 6 : anchor.y + anchor.height + 6, area.y, area.y + area.height - height);
  return { x, y, width, height };
}

/** A single read-only presentation of the main window's authorized projection.
 * The tray never receives connections, credentials or routes for other documents. */
export class QuotaTrayHost {
  #window?: BrowserWindow;
  #owner?: string;
  #view?: MenubarView;
  #anchor?: Rectangle;
  #pending?: ReturnType<typeof setTimeout>;
  #watch?: ReturnType<typeof setInterval>;
  #paintTimeout?: ReturnType<typeof setTimeout>;
  #loaded = false;
  #pinned = false;
  #revision = 0;

  constructor(private readonly options: TrayOptions) {}

  get enabled(): boolean { return this.#view !== undefined; }

  publish(view: MenubarView) {
    const owner = this.options.owner();
    if (owner !== this.#owner) this.#reset();
    this.#owner = owner;
    this.#view = view;
    if (!owner) return;
    if (!view.gate || this.#anchor) this.#prepare();
    this.#send();
  }

  hover(bounds: Rectangle, point: Point) {
    if (this.options.platform !== "win32" || !this.enabled || this.#pending || this.#anchor) return;
    const anchor = contains(bounds, point) ? bounds : { x: point.x - 8, y: point.y - 8, width: 16, height: 16 };
    this.#pending = setTimeout(() => {
      this.#pending = undefined;
      if (contains(anchor, this.options.cursor())) this.#present(anchor);
    }, 100);
  }

  leave() { clearTimeout(this.#pending); this.#pending = undefined; }

  toggle() {
    if (this.#anchor) { this.dismiss(); return; }
    if (!this.enabled || !this.#owner) { this.options.deliver({ type: "open-app" }); return; }
    this.#present({ ...this.options.cursor(), width: 0, height: 0 });
  }

  dismiss() {
    this.leave();
    this.#anchor = undefined;
    this.#pinned = false;
    clearTimeout(this.#paintTimeout);
    clearInterval(this.#watch);
    this.#revision++;
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.hide();
      if (this.#trusted(this.#window)) this.#window.webContents.send("joko:quota-tray:view", null);
    }
  }

  async stop() { this.#reset(); }

  #reset() {
    this.dismiss();
    const previous = this.#window;
    this.#loaded = false;
    this.#view = undefined;
    this.#window = undefined;
    this.#owner = undefined;
    if (previous && !previous.isDestroyed()) previous.destroy();
  }

  #trusted(win: BrowserWindow) {
    if (this.#window !== win || win.isDestroyed() || !this.#loaded || !this.#owner || this.options.owner() !== this.#owner) return false;
    const contents = win.webContents;
    return !contents.isDestroyed() && !contents.isLoadingMainFrame() && contents.getURL() === this.options.entry;
  }

  #failed(win?: BrowserWindow) {
    if (win && win !== this.#window) return;
    this.#reset();
    this.options.onFailure("The quota panel could not open.");
  }

  #prepare() {
    if (this.#window) return;
    let win: BrowserWindow;
    try { win = this.options.createWindow(); }
    catch { this.#failed(); return; }
    this.#window = win;
    const contents = win.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", event => event.preventDefault());
    contents.on("will-redirect", event => event.preventDefault());
    contents.on("will-attach-webview", event => event.preventDefault());
    contents.on("did-start-navigation", event => {
      if (event.isMainFrame && this.#loaded) this.#failed(win);
    });
    contents.once("render-process-gone", () => this.#failed(win));
    win.once("closed", () => { if (this.#window === win) this.#reset(); });
    win.on("blur", () => { if (this.#window === win && this.options.platform === "linux") this.dismiss(); });
    contents.on("ipc-message", (event, channel, ...args: unknown[]) => {
      if (channel !== "joko:quota-tray:action" || args.length !== 2 || !this.#trusted(win)
        || event.sender !== contents || event.senderFrame !== contents.mainFrame || !this.#anchor || !this.#view || args[0] !== this.#revision) return;
      this.#act(win, args[1]);
    });
    void win.loadURL(this.options.entry).then(() => {
      if (this.#window !== win) return;
      // Electron can resolve loadURL at did-finish-load while the main frame is
      // still loading. Fence subsequent navigations now, but release no frame
      // until the original document has finished and passed the owner check.
      this.#loaded = true;
      const ready = () => {
        if (this.#window !== win) return;
        if (this.options.owner() !== this.#owner) { this.#reset(); return; }
        if (!this.#trusted(win)) { this.#failed(win); return; }
        this.#send();
      };
      if (contents.isLoadingMainFrame()) contents.once("did-stop-loading", ready);
      else ready();
    }).catch(() => this.#failed(win));
  }

  #present(anchor: Rectangle) {
    if (!this.#owner || this.options.owner() !== this.#owner || !this.enabled) return;
    this.#anchor = anchor;
    this.#prepare();
    if (!this.#window) return;
    const window = this.#window;
    this.#paintTimeout = setTimeout(() => { if (!window.isDestroyed() && !window.isVisible()) this.#failed(window); }, 10_000);
    this.#send();
    this.options.deliver({ type: "panel", open: true });
    this.#watchExit();
  }

  #watchExit() {
    clearInterval(this.#watch);
    if (this.#pinned || this.options.platform !== "win32") return;
    let outside: number | undefined;
    this.#watch = setInterval(() => {
      const cursor = this.options.cursor(), win = this.#window;
      if (this.#anchor && contains(this.#anchor, cursor) || win?.isVisible() && contains(win.getBounds(), cursor)) outside = undefined;
      else if (outside === undefined) outside = Date.now();
      else if (Date.now() - outside >= 350) this.dismiss();
    }, 120);
  }

  #send() {
    const win = this.#window;
    if (!this.#anchor || !this.#view || !win || !this.#trusted(win)) return;
    win.webContents.send("joko:quota-tray:view", { revision: ++this.#revision, view: this.#view,
      ...(this.options.platform === "win32" && { pinned: this.#pinned }) });
  }

  #act(win: BrowserWindow, input: unknown) {
    if (!input || typeof input !== "object" || !("type" in input)) return;
    if (input.type === "painted" && "height" in input && typeof input.height === "number" && Number.isFinite(input.height) && input.height > 0) {
      const anchor = this.#anchor!;
      win.setBounds(placeQuotaTray(anchor, this.options.workArea(anchor), input.height));
      clearTimeout(this.#paintTimeout);
      if (!win.isVisible()) {
        if (this.options.platform === "win32") win.showInactive();
        else win.show();
      }
      return;
    }
    if (!win.isVisible()) return;
    if (input.type === "dismiss") { this.dismiss(); return; }
    if (input.type === "pin" && this.options.platform === "win32") {
      this.#pinned = !this.#pinned;
      this.#watchExit();
      this.#send();
      return;
    }
    let action: MenubarHelperMessage;
    try { action = parseMenubarHelperMessage(input); }
    catch { return; }
    if (action.type === "ready" || action.type === "error" || action.type === "panel"
      || action.type === "settings" && (this.#view?.gate || "enabled" in action.patch)) return;
    if (["open-app", "open-session", "open-provider-settings", "open-devices", "detail-action"].includes(action.type)) this.dismiss();
    this.options.deliver(action);
  }
}
