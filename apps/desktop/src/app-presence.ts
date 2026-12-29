import type { BrowserWindow, Dock } from "electron";

type AppSurface =
  | { kind: "dock"; dock: Pick<Dock, "isVisible" | "show">; regular(): void; restoreIcon(): void }
  | { kind: "taskbar"; main(): Pick<BrowserWindow, "isDestroyed" | "setSkipTaskbar"> | undefined };

/** A transient overlay can change application visibility after its own
 * show/close callback. Only repair the main app, without focusing a window. */
export class DesktopAppPresence {
  #timer?: ReturnType<typeof setTimeout>;
  #showing = false;
  #retired = false;

  constructor(private readonly surface: AppSurface, private readonly active: () => boolean) {}

  request(): void {
    if (this.#retired || !this.active() || (this.#showing && this.surface.kind === "taskbar")) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { void this.restore(); }, 250);
    this.#timer.unref?.();
    void this.restore();
  }

  async restore(): Promise<void> {
    if (this.#retired || this.#showing || !this.active()) return;
    const surface = this.surface;
    this.#showing = true;
    try {
      if (surface.kind === "taskbar") {
        const owner = surface.main();
        if (owner && !owner.isDestroyed()) owner.setSkipTaskbar(false);
      } else if (!surface.dock.isVisible()) {
        surface.regular();
        await surface.dock.show();
        if (!this.#retired && this.active() && surface.dock.isVisible()) surface.restoreIcon();
      }
    } catch {
      console.warn("The desktop application could not be restored to the Dock or taskbar.");
    } finally { this.#showing = false; }
  }

  dispose(): void {
    this.#retired = true;
    clearTimeout(this.#timer);
  }
}
