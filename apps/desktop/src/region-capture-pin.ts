import { Menu, screen, type BrowserWindow, type Rectangle, type Size, type Point } from "electron";

type Export = "copy" | "save" | "ask";
interface PinOptions {
  readonly window: BrowserWindow;
  readonly bounds: Rectangle;
  readonly current: () => boolean;
  readonly locale: () => "en" | "zh-CN";
  readonly publish: (state: PinState) => void;
  readonly export: (command: Export) => Promise<boolean>;
  readonly canAsk: () => boolean;
  readonly closeAll: () => void;
}

interface PinState {
  readonly zoom: number;
  readonly opacity: number;
  readonly passThrough: boolean;
  readonly failed: boolean;
}

const clamp = (x: number, min: number, max: number) => Math.min(max, Math.max(min, x));
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

export function initialPinBounds(image: Size, area: Rectangle, desired: Rectangle): Rectangle {
  const scale = Math.min(desired.width / image.width, area.width / image.width, area.height / image.height);
  const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
  return { width, height, x: Math.round(clamp(desired.x, area.x, area.x + area.width - width)),
    y: Math.round(clamp(desired.y, area.y, area.y + area.height - height)) };
}

export function zoomedPinBounds(base: Size, before: Rectangle, zoom: number, anchor?: Point): Rectangle {
  const width = Math.max(8, Math.round(base.width * zoom)), height = Math.max(8, Math.round(base.height * zoom));
  const dx = anchor ? clamp(anchor.x, 0, before.width) : before.width / 2;
  const dy = anchor ? clamp(anchor.y, 0, before.height) : before.height / 2;
  return { width, height, x: Math.round(before.x + dx * (1 - width / before.width)),
    y: Math.round(before.y + dy * (1 - height / before.height)) };
}

/** A pin owns one immutable image. The renderer never supplies new bytes,
 * screen coordinates for a drag, or a destination for an export. */
export class ScreenshotPin {
  readonly #options: PinOptions;
  #state: PinState = { zoom: 1, opacity: 1, passThrough: false, failed: false };
  #drag?: { cursor: Point; start: Point };
  #watch?: ReturnType<typeof setInterval>;
  #ignoring = false;
  #exporting = false;
  #retired = false;

  constructor(options: PinOptions) {
    this.#options = options;
  }

  get state() { return this.#state; }

  dispose() {
    this.#retired = true;
    clearInterval(this.#watch);
    this.#drag = undefined;
  }

  #active() { return !this.#retired && this.#options.current(); }

  #update(patch: Partial<PinState>) {
    if (!this.#active()) return;
    this.#state = { ...this.#state, failed: false, ...patch };
    this.#options.publish(this.#state);
  }

  #setZoom(zoom: number, anchor?: Point) {
    const { bounds, window } = this.#options;
    const next = clamp(zoom, 0.1, 5);
    this.#drag = undefined;
    window.setBounds(zoomedPinBounds(bounds, window.getBounds(), next, anchor), false);
    this.#update({ zoom: next });
  }

  #setOpacity(value: number) {
    const opacity = Math.round(clamp(value, 0.2, 1) * 10) / 10;
    if (process.platform !== "linux") this.#options.window.setOpacity(opacity);
    this.#update({ opacity });
  }

  #ignore(ignore: boolean) {
    if (ignore === this.#ignoring) return;
    if (ignore) this.#options.window.setIgnoreMouseEvents(true, { forward: true });
    else this.#options.window.setIgnoreMouseEvents(false);
    this.#ignoring = ignore;
  }

  #passThrough(enabled: boolean) {
    this.#drag = undefined;
    clearInterval(this.#watch);
    this.#ignore(enabled);
    this.#update({ passThrough: enabled });
    // X11 does not forward mouse moves to a window that ignores input.
    // Only re-enable it over the visible unlock button in the top-right.
    if (enabled && process.platform === "linux") {
      this.#watch = setInterval(() => {
        if (!this.#active()) { this.dispose(); return; }
        const { x, y, width, height } = this.#options.window.getBounds();
        const point = screen.getCursorScreenPoint();
        this.#ignore(!(point.x >= x + Math.max(0, width - 34) && point.x < x + width
          && point.y >= y && point.y < y + Math.min(height, 34)));
      }, 50);
    }
  }

  async #send(command: Export) {
    if (this.#exporting || !this.#active() || command === "ask" && !this.#options.canAsk()) return false;
    this.#exporting = true;
    try {
      const completed = await this.#options.export(command);
      this.#update({ failed: !completed && command !== "save" });
      return completed;
    } catch { this.#update({ failed: true }); return false; }
    finally { this.#exporting = false; }
  }

  #menu() {
    const { window } = this.#options;
    const zh = this.#options.locale() === "zh-CN";
    const run = (action: () => void) => () => { if (this.#active()) action(); };
    Menu.buildFromTemplate([
      { label: zh ? "复制" : "Copy", accelerator: "CmdOrCtrl+C", click: run(() => void this.#send("copy")) },
      { label: zh ? "另存为" : "Save as", accelerator: "CmdOrCtrl+S", click: run(() => void this.#send("save")) },
      { label: zh ? "在新任务中提问" : "Ask in a new task", enabled: this.#options.canAsk(), click: run(() => void this.#send("ask")) },
      { type: "separator" },
      { label: zh ? "不透明度" : "Opacity", submenu: [1, 0.8, 0.6, 0.4].map(level => ({
        label: Math.round(level * 100) + "%", type: "radio" as const, checked: this.#state.opacity === level,
        click: run(() => this.#setOpacity(level)) })) },
      { label: zh ? "原始大小" : "Original size", accelerator: "0", enabled: this.#state.zoom !== 1, click: run(() => this.#setZoom(1)) },
      { label: zh ? "鼠标穿透" : "Click through", type: "checkbox", checked: this.#state.passThrough,
        click: run(() => this.#passThrough(!this.#state.passThrough)) },
      { type: "separator" },
      { label: zh ? "关闭贴图" : "Close pin", accelerator: "Esc", click: run(() => window.destroy()) },
      { label: zh ? "关闭全部贴图" : "Close all pins", click: run(this.#options.closeAll) }
    ]).popup({ window });
  }

  async command(action: unknown, value?: unknown, x?: unknown, y?: unknown): Promise<boolean> {
    if (!this.#active()) return false;
    const { window } = this.#options;
    if (action === "unlock") { this.#passThrough(false); return true; }
    if (action === "unlockHover" && typeof value === "boolean" && this.#state.passThrough) {
      this.#ignore(!value);
      return true;
    }
    if (this.#state.passThrough) return false;
    switch (action) {
      case "dragStart": {
        const { x, y } = window.getBounds();
        this.#drag = { cursor: screen.getCursorScreenPoint(), start: { x, y } };
        return true;
      }
      case "dragMove": {
        if (!this.#drag) return false;
        const { cursor, start } = this.#drag, p = screen.getCursorScreenPoint();
        window.setPosition(Math.round(start.x + p.x - cursor.x), Math.round(start.y + p.y - cursor.y), false);
        return true;
      }
      case "dragEnd": this.#drag = undefined; return true;
      case "zoom":
        if (!finite(value) || !finite(x) || !finite(y)) return false;
        this.#setZoom(this.#state.zoom * 1.1 ** clamp(value, -5, 5), { x, y });
        return true;
      case "opacity":
        if (!finite(value)) return false;
        this.#setOpacity(this.#state.opacity + clamp(value, -5, 5) * 0.1);
        return true;
      case "reset": this.#setZoom(1); return true;
      case "menu": this.#menu(); return true;
      case "copy": case "save": case "ask": return window.isFocused() && this.#send(action);
      default: return false;
    }
  }
}
