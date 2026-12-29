import { join } from "node:path";
import sharp from "sharp";
import type { DesktopWallpaperSettings } from "./channels.js";
import type { DesktopWindowTheme } from "./window-appearance.js";

type Choice = NonNullable<DesktopWallpaperSettings["appIcon"]>;

function artwork(choice: Choice, theme: DesktopWindowTheme, systemDark: boolean) {
  const dark = theme === "dark" || theme === "system" && systemDark;
  switch (choice) {
    case "portrait": return dark ? "avatar-dark.svg" : "avatar-light.svg";
    case "mark": return dark ? "icon-dark.svg" : "icon-light.svg";
    case "night": return "icon-dark.svg";
    case "default": return "icon-light.svg";
  }
}

/** Only bundled artwork is rasterized. A late theme change or reactivation
 * must win even if an earlier SVG finishes decoding last. */
export class DesktopDockIcon {
  #revision = 0;
  #restorePending = false;
  #retired = false;
  #installedRevision = 0;
  #applied: string | undefined;
  get appliedArtwork(): string | undefined { return this.#applied; }
  get installedRevision(): number { return this.#installedRevision; }

  constructor(private readonly directory: string, private readonly install: (png: Buffer) => void,
    private readonly render = async (path: string) => sharp(path).resize(1024, 1024, { fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer()) {}

  async refresh(choice: Choice, theme: DesktopWindowTheme, systemDark: boolean, restore = false): Promise<void> {
    if (this.#retired) return;
    const revision = ++this.#revision;
    const image = artwork(choice, theme, systemDark);
    // Keep the installed bundle icon until a custom choice has been applied.
    if (choice === "default" && this.#applied === undefined) return;
    if (restore) this.#restorePending = true;
    if (!this.#restorePending && this.#applied === image) return;
    const png = await this.render(join(this.directory, image));
    if (revision !== this.#revision) return;
    this.install(png);
    this.#installedRevision = revision;
    this.#applied = image;
    this.#restorePending = false;
  }

  retire(): void { this.#retired = true; ++this.#revision; }
}
