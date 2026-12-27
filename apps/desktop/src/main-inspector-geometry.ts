import type { BrowserWindow, Rectangle } from "electron";

type InspectorScope = "default" | "partner" | "group";

interface Expansion {
  readonly initialScope: InspectorScope;
  activeScope: InspectorScope;
  observedWidth: number;
  readonly normal: Rectangle;
  readonly applied: Rectangle;
  readonly contained: boolean;
}

function contains(area: Rectangle, bounds: Rectangle): boolean {
  return bounds.x >= area.x && bounds.y >= area.y && bounds.x + bounds.width <= area.x + area.width
    && bounds.y + bounds.height <= area.y + area.height;
}

function nonNormal(win: BrowserWindow): boolean {
  return win.isMaximized() || win.isMinimized() || win.isFullScreen() || win.isSimpleFullScreen?.() === true;
}

/** Never seed a new task with a maximized, minimized or full-screen desktop frame. */
export function ordinaryWindowBounds(win: BrowserWindow): Rectangle | undefined {
  if (!nonNormal(win)) return win.getBounds();
  const normal = win.getNormalBounds();
  if (normal && [normal.x, normal.y, normal.width, normal.height].every(Number.isFinite)
    && normal.width > 0 && normal.height > 0) return normal;
}

/** Ordinary window geometry survives each expansion. Only explicit resizes follow the active conversation type. */
export class MainInspectorGeometry {
  private expanded: Expansion | undefined;
  private expandingFrom: Rectangle | undefined;
  private readonly widths = new Map<InspectorScope, number>();
  private scope: InspectorScope = "default";
  private requested = 0;
  readonly persistenceView: BrowserWindow;

  constructor(private readonly window: BrowserWindow, private readonly workArea: (bounds: Rectangle) => Rectangle) {
    // Keep electron-window-state's normal event, maximize and fullscreen handling.
    // Only its view of getBounds differs; never patch Electron's actual BrowserWindow.
    this.persistenceView = new Proxy(window, {
      get: (target, key) => {
        if (key === "getBounds") return () => this.standaloneBounds() ?? target.getBounds();
        const member: unknown = Reflect.get(target, key, target);
        return typeof member === "function" ? member.bind(target) : member;
      }
    });
    const restored = () => this.reconcile();
    window.on("resize", () => this.observeWidth());
    window.on("restore", restored);
    window.on("unmaximize", restored);
    window.on("leave-full-screen", restored);
  }

  reset(): void {
    this.requested = 0;
    this.expanded = undefined;
    this.scope = "default";
    this.widths.clear();
  }

  private observeWidth(): void {
    const current = this.expanded;
    if (!current || this.expandingFrom || this.window.isDestroyed() || nonNormal(this.window)) return;
    const width = this.window.getBounds().width;
    if (width === current.observedWidth) return;
    current.observedWidth = width;
    this.widths.set(current.activeScope, width);
  }

  setWidth(cssPixels: unknown, scope: unknown = "default"): void {
    if (scope !== "default" && scope !== "partner" && scope !== "group") throw new TypeError("Invalid right Inspector scope.");
    if (typeof cssPixels !== "number" || !Number.isSafeInteger(cssPixels) || cssPixels < 0 || cssPixels > 2_048) {
      throw new TypeError("Invalid right Inspector width.");
    }
    this.observeWidth();
    if (cssPixels > 0) {
      this.scope = scope;
      if (this.expanded) this.expanded.activeScope = scope;
    }
    this.requested = cssPixels;
    this.reconcile();
  }

  private reconcile(): void {
    const win = this.window;
    if (win.isDestroyed() || nonNormal(win) || this.expandingFrom) return;
    if (this.requested === 0) {
      const current = this.expanded;
      if (!current) return;
      const live = win.getBounds();
      const target = this.standaloneBounds() ?? current.normal;
      this.observeWidth();
      if (current.applied.width > current.normal.width && !this.widths.has(current.initialScope)) {
        this.widths.set(current.initialScope, current.applied.width);
      }
      this.expanded = undefined;
      if (live.width !== target.width || live.height !== target.height || live.x !== target.x || live.y !== target.y) {
        win.setBounds(target);
      }
      return;
    }
    if (this.expanded) return;
    const normal = win.getBounds();
    const area = this.workArea(normal);
    const zoom = win.webContents.getZoomFactor();
    const initialScope = this.scope;
    const desired = this.widths.get(initialScope) ?? normal.width + Math.ceil(this.requested * (Number.isFinite(zoom) && zoom > 0 ? zoom : 1));
    const width = Math.min(desired, area.x + area.width - normal.x);
    if (width > normal.width) {
      // Electron can synchronously publish resize while setBounds is still running.
      this.expandingFrom = normal;
      try { win.setBounds({ ...normal, width }); }
      finally { this.expandingFrom = undefined; }
    }
    if (win.isDestroyed()) return;
    const applied = win.getBounds();
    this.expanded = { normal, applied, contained: contains(area, normal), initialScope, activeScope: this.scope, observedWidth: applied.width };
    if (this.requested === 0) this.reconcile();
  }

  standaloneBounds(): Rectangle | undefined {
    if (this.expandingFrom) return { ...this.expandingFrom };
    const win = this.window;
    const expanded = this.expanded;
    const live = ordinaryWindowBounds(win) ?? expanded?.applied;
    if (!expanded || !live) return live;
    const target = {
      x: expanded.normal.x + live.x - expanded.applied.x,
      y: expanded.normal.y + live.y - expanded.applied.y,
      width: expanded.normal.width,
      height: live.height
    };
    const area = this.workArea(target);
    if (!expanded.contained || contains(area, target)) return target;
    const [minWidth = 1, minHeight = 1] = win.getMinimumSize();
    const width = Math.max(minWidth, Math.min(target.width, area.width));
    const height = Math.max(minHeight, Math.min(target.height, area.height));
    return {
      x: Math.max(area.x, Math.min(target.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(target.y, area.y + area.height - height)),
      width, height
    };
  }
}
