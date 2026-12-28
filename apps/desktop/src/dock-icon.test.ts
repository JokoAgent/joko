import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { expect, it } from "vitest";
import { DesktopDockIcon } from "./dock-icon.js";

it("resolves explicit and inherited themes, ignores late rasters and restores on reactivation", async () => {
  const installed: string[] = [];
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  let wait = true;
  const icon = new DesktopDockIcon("icons", png => installed.push(png.toString()), async path => {
    if (wait) { wait = false; await first; }
    return Buffer.from(basename(path));
  });
  await icon.refresh("default", "dark", true);
  expect(installed).toEqual([]);
  const late = icon.refresh("night", "light", false);
  await icon.refresh("portrait", "system", false);
  release(); await late;
  await icon.refresh("portrait", "system", true);
  await icon.refresh("portrait", "dark", false);
  await icon.refresh("portrait", "dark", false, true);
  await icon.refresh("mark", "light", true);
  await icon.refresh("mark", "dark", false);
  await icon.refresh("night", "light", false);
  await icon.refresh("default", "dark", true);
  expect(installed).toEqual(["avatar-light.svg", "avatar-dark.svg", "avatar-dark.svg",
    "icon-light.svg", "icon-dark.svg", "icon-light.svg"]);
});

it("rasterizes each bundled Dock asset as a full-size PNG", async () => {
  const output: Buffer[] = [];
  const directory = fileURLToPath(new URL("../../../packages/brand-assets/src/", import.meta.url));
  const icon = new DesktopDockIcon(directory, png => output.push(png));
  for (const choice of ["mark", "portrait"] as const) {
    await icon.refresh(choice, "light", true);
    await icon.refresh(choice, "dark", false);
  }
  expect(new Set(output.map(buffer => buffer.toString("base64"))).size).toBe(4);
  for (const png of output) {
    expect(await sharp(png).metadata()).toMatchObject({ format: "png", width: 1024, height: 1024 });
  }
});
