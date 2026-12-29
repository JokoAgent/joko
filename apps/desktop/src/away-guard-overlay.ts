import { BrowserWindow, screen, session, type Display } from "electron";
import type { AwayGuardAppearance } from "./away-guard.js";
import { isAwayGuardDataUrl } from "./away-guard-image.js";
import type { AwayGuardInputMonitor } from "./remote-desktop-privacy-input.js";

const AWAY_MASK_OPACITY = 0.99;

export interface DesktopAwayGuardOverlayOptions {
  readonly html: () => string;
  readonly excluded?: (ids: readonly number[]) => void;
  readonly watchInput: (
    ended: (locked: boolean, failure?: string) => void,
    pointer: () => void,
  ) => Promise<AwayGuardInputMonitor>;
  readonly onEnded: (locked: boolean, failure?: string) => Promise<false | void>;
  readonly onHeldInput: () => void;
}

function pageUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/**
 * Industrial dark Away Guard privacy overlay (square geometry, subtle ambient
 * dim after 10 seconds with slow drift, wakes cleanly on pointer movement).
 */
export function buildAwayGuardPrivacyHtml(status: string, hint: string, appearance: AwayGuardAppearance = "default", image?: string): string {
  if (appearance === "custom" && isAwayGuardDataUrl(image)) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>html,body,img{background:#000;height:100%;width:100%;margin:0;cursor:none;overflow:hidden}img{object-fit:cover}</style></head><body><img alt="" src="${image}"></body></html>`;
  }
  if (appearance === "black") {
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>html,body{background:#000;height:100%;margin:0;cursor:none;overflow:hidden}</style></head><body></body></html>`;
  }
  const escape = (value: string): string =>
    value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><style>
html,body{margin:0;width:100%;height:100%;background:#000;color:#e6e2dc;overflow:hidden;user-select:none}
body{display:grid;place-content:center;text-align:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;padding:32px;box-sizing:border-box}
.card{display:flex;flex-direction:column;align-items:center;gap:12px;border:1px solid #2b241b;background:#0a0806;padding:28px 36px;border-radius:2px;max-width:460px;transition:opacity 1.2s ease,transform 3s ease}
.brand{font-size:13px;letter-spacing:0.18em;text-transform:uppercase;color:#ff9800;font-weight:600}
h1{margin:0;font-size:20px;font-weight:600;color:#f5f2ed}
p{margin:0;font-size:14px;line-height:1.5;color:#a89f94}
body.dim .card{opacity:0.32}
</style></head><body><main class="card"><div class="brand">JOKO</div><h1>${escape(status)}</h1><p>${escape(hint)}</p></main><script>
(function(){var timer=null,step=0,card=document.querySelector('.card');function wake(){document.body.classList.remove('dim');if(card)card.style.transform='translate(0px,0px)';clearTimeout(timer);timer=setTimeout(function(){document.body.classList.add('dim');step=(step+1)%4;var offsets=[[18,12],[-16,14],[14,-14],[-18,-10]][step];if(card)card.style.transform='translate('+offsets[0]+'px,'+offsets[1]+'px)';},10000);}window.__jokoAwaken=wake;wake();})();
</script></body></html>`;
}

/**
 * Ephemeral non-activating privacy screen windows owned by Away Guard.
 * Covers all displays, dynamically extends onto newly attached displays,
 * lowers z-order during OS owner verification prompts, and catches clicks
 * when lock fallback holds the mask until verified.
 */
export class DesktopAwayGuardOverlay {
  readonly #options: DesktopAwayGuardOverlayOptions;
  readonly #maskDisplays = new WeakMap<BrowserWindow, number>();
  readonly #retired = new WeakSet<BrowserWindow>();
  #windows: BrowserWindow[] = [];
  #monitor: AwayGuardInputMonitor | undefined;
  #generation = 0;
  #windowGeneration = 0;
  #shown = false;
  #holdingInput = false;
  #lowered = false;
  #page = "";
  #partitionConfigured = false;
  #covering: Promise<void> = Promise.resolve();

  constructor(options: DesktopAwayGuardOverlayOptions) {
    this.#options = options;
  }

  get shown(): boolean {
    return this.#shown;
  }

  get monitor(): AwayGuardInputMonitor | undefined {
    return this.#monitor;
  }

  #sessionPartition(): Electron.Session {
    const partition = session.fromPartition("joko-away-guard-privacy", { cache: false });
    if (!this.#partitionConfigured) {
      partition.setPermissionCheckHandler(() => false);
      partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      partition.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: !details.url.startsWith("data:") }));
      this.#partitionConfigured = true;
    }
    return partition;
  }

  #maskWindowIds(): number[] {
    return this.#windows
      .filter((window) => !window.isDestroyed())
      .map((window) => Number(window.getMediaSourceId().split(":")[1]))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
  }

  async #createMask(
    display: Display,
    html: string,
    windowGeneration: number,
    register: (window: BrowserWindow) => void,
  ): Promise<BrowserWindow> {
    const nonActivating = process.platform === "darwin";
    const window = new BrowserWindow({
      ...display.bounds,
      show: false,
      frame: false,
      roundedCorners: false,
      enableLargerThanScreen: true,
      acceptFirstMouse: true,
      focusable: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      backgroundColor: "#000000",
      ...(nonActivating ? { type: "panel" as const } : {}),
      ...(process.platform === "darwin" || process.platform === "linux"
        ? { opacity: AWAY_MASK_OPACITY }
        : {}),
      webPreferences: {
        session: this.#sessionPartition(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        experimentalFeatures: false,
        plugins: false,
        navigateOnDragDrop: false,
        devTools: false,
      },
    });
    this.#maskDisplays.set(window, display.id);
    register(window);
    const relayout = (_event: unknown, changed: Display): void => {
      if (window.isDestroyed() || changed.id !== display.id) return;
      try {
        window.setBounds(changed.bounds, false);
      } catch {
        this.#maskFailed(window, windowGeneration, false);
      }
    };
    screen.on("display-metrics-changed", relayout);
    window.on("closed", () => {
      screen.removeListener("display-metrics-changed", relayout);
      this.#maskFailed(window, windowGeneration, false);
    });
    window.setMenuBarVisibility(false);
    await window.loadURL(pageUrl(html));
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.on("before-mouse-event", (_event, input) => {
      if (
        windowGeneration === this.#windowGeneration
        && this.#holdingInput
        && !this.#monitor
        && input.type === "mouseDown"
      ) {
        this.#options.onHeldInput();
      }
    });
    window.setContentProtection(true);
    window.setIgnoreMouseEvents(!this.#holdingInput);
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      ...(nonActivating ? { skipTransformProcessType: true } : {}),
    });
    window.setAlwaysOnTop(true, this.#lowered ? "pop-up-menu" : "screen-saver", 1);
    window.webContents.on("render-process-gone", () => {
      this.#maskFailed(window, windowGeneration, true);
    });
    return window;
  }

  #showMask(window: BrowserWindow): void {
    const target = screen
      .getAllDisplays()
      .find((display) => display.id === this.#maskDisplays.get(window))?.bounds;
    if (!target) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    window.showInactive();
    window.setBounds(target, false);
  }

  #retire(window: BrowserWindow): void {
    this.#retired.add(window);
    this.#windows = this.#windows.filter((candidate) => candidate !== window);
    if (!window.isDestroyed()) window.destroy();
  }

  #serialize(task: () => Promise<void>): Promise<void> {
    const run = this.#covering.then(task);
    this.#covering = run.catch(() => undefined);
    return run;
  }

  async #watch(generation: number): Promise<AwayGuardInputMonitor> {
    let monitor: AwayGuardInputMonitor | undefined;
    monitor = await this.#options.watchInput(
      (locked, failure) => {
        // Stopping a helper for owner verification also produces an end event.
        if (!monitor || generation !== this.#generation || this.#monitor !== monitor) return;
        this.#monitor = undefined;
        void this.#options.onEnded(locked, failure).then((keep) => {
          if (keep !== false && generation === this.#generation) this.stop();
        });
      },
      () => {
        if (monitor && generation === this.#generation && this.#monitor === monitor) this.awaken();
      },
    );
    return monitor;
  }

  async show(isCurrent: () => boolean): Promise<void> {
    const generation = ++this.#generation;
    const windowGeneration = ++this.#windowGeneration;
    this.#holdingInput = false;
    this.#lowered = false;
    this.#page = this.#options.html();
    const displays = screen.getAllDisplays();
    const created: BrowserWindow[] = [];
    try {
      for (const display of displays) {
        if (!isCurrent() || generation !== this.#generation) throw new Error("DESKTOP_LEASE_EXPIRED");
        await this.#createMask(display, this.#page, windowGeneration, (window) => created.push(window));
      }
      if (!isCurrent() || generation !== this.#generation) throw new Error("DESKTOP_LEASE_EXPIRED");
      this.#windows = created;
      const ids = this.#maskWindowIds();
      if (!ids.length || new Set(ids).size !== created.length) throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      this.#options.excluded?.(ids);
      const monitor = await this.#watch(generation);
      if (!isCurrent() || generation !== this.#generation) {
        await monitor.stop().catch(() => undefined);
        throw new Error("DESKTOP_LEASE_EXPIRED");
      }
      this.#monitor = monitor;
      for (const window of created) this.#showMask(window);
      this.#shown = true;
    } catch (error) {
      for (const window of created) this.#retire(window);
      if (generation === this.#generation) this.stop();
      throw error;
    }
  }

  extend(): Promise<void> {
    const generation = this.#generation;
    return this.#serialize(() => this.#coverMissing(generation));
  }

  async #coverMissing(generation: number, replacing?: BrowserWindow): Promise<void> {
    if (generation !== this.#generation || !this.#shown) return;
    const covered = new Set(
      this.#windows
        .filter((window) => window !== replacing && !window.isDestroyed())
        .map((window) => this.#maskDisplays.get(window)),
    );
    const missing = screen.getAllDisplays().filter((display) => !covered.has(display.id));
    if (missing.length === 0) {
      if (replacing) {
        this.#retire(replacing);
        this.#options.excluded?.(this.#maskWindowIds());
      }
      return;
    }
    const windowGeneration = this.#windowGeneration;
    const created: BrowserWindow[] = [];
    try {
      for (const display of missing) {
        await this.#createMask(display, this.#page, windowGeneration, (window) => created.push(window));
      }
      if (generation !== this.#generation || windowGeneration !== this.#windowGeneration) {
        throw new Error("DESKTOP_LEASE_EXPIRED");
      }
      this.#windows.push(...created);
      this.#options.excluded?.(this.#maskWindowIds());
      for (const window of created) this.#showMask(window);
      if (replacing) {
        this.#retire(replacing);
        this.#options.excluded?.(this.#maskWindowIds());
      }
    } catch (error) {
      for (const window of created) this.#retire(window);
      if (generation === this.#generation && this.#windows.length > 0) {
        this.#options.excluded?.(this.#maskWindowIds());
      }
      throw error;
    }
  }

  #maskFailed(window: BrowserWindow, windowGeneration: number, crashed: boolean): void {
    if (windowGeneration !== this.#windowGeneration || this.#retired.has(window)) return;
    const generation = this.#generation;
    void this.#serialize(async () => {
      if (generation !== this.#generation || this.#retired.has(window) || !this.#shown) return;
      if (crashed && !window.isDestroyed()) {
        try {
          await window.loadURL(pageUrl(this.#page));
          return;
        } catch {
          // Fall through to recreating the window.
        }
      }
      await this.#coverMissing(generation, window);
    }).catch(() => {
      if (generation === this.#generation) void this.#options.onEnded(false, "mask-lost");
    });
  }

  awaken(): void {
    for (const window of this.#windows) {
      if (window.isDestroyed()) continue;
      void window.webContents.executeJavaScript("window.__jokoAwaken && window.__jokoAwaken()").catch(() => undefined);
    }
  }

  holdInput(): void {
    this.#holdingInput = true;
    for (const window of this.#windows) {
      if (!window.isDestroyed()) window.setIgnoreMouseEvents(false);
    }
  }

  async releaseInput(): Promise<void> {
    const monitor = this.#monitor;
    this.#monitor = undefined;
    if (monitor) await monitor.stop().catch(() => undefined);
  }

  async rearmInput(): Promise<void> {
    if (!this.#shown || this.#monitor) return;
    const generation = this.#generation;
    const monitor = await this.#watch(generation);
    if (generation !== this.#generation || !this.#shown || this.#monitor) {
      await monitor.stop().catch(() => undefined);
      return;
    }
    this.#monitor = monitor;
  }

  lowerForSystemPrompt(lowered: boolean): void {
    this.#lowered = lowered;
    for (const window of this.#windows) {
      if (window.isDestroyed()) continue;
      window.setAlwaysOnTop(true, lowered ? "pop-up-menu" : "screen-saver", 1);
      window.setIgnoreMouseEvents(lowered ? true : !this.#holdingInput);
    }
  }

  async replacePage(html: string): Promise<void> {
    this.#page = html;
    await Promise.all(
      this.#windows.map(async (window) => {
        if (window.isDestroyed()) return;
        await window.loadURL(pageUrl(html));
      }),
    );
  }

  stop(): void {
    this.#generation++;
    this.#windowGeneration++;
    this.#shown = false;
    this.#holdingInput = false;
    this.#lowered = false;
    const monitor = this.#monitor;
    this.#monitor = undefined;
    if (monitor) void monitor.stop().catch(() => undefined);
    const existing = this.#windows;
    this.#windows = [];
    for (const window of existing) this.#retire(window);
    this.#options.excluded?.([]);
  }
}
