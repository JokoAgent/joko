import { expect, it } from "vitest";
import sharp from "sharp";
import { extensionIconUrl } from "@joko/contracts";
import { compactExtensionIcon, storedExtensionListing } from "./extension-listing.js";
import { parseExtensionSurfaceManifest } from "./extension-surface-manifest.js";

function inspect(icon: string, marketCategory = "Development") {
  return parseExtensionSurfaceManifest({ joko: { extensionSurfaces: { schemaVersion: 1,
    extensions: [{ entry: "plugin.ts", icon, marketCategory }] } } }, ["plugin.ts"], ["plugin.ts", "icon.png", "art.svg"]);
}

it("binds the plugin icon to one exact portable raster file and rejects a disguised category", () => {
  expect(inspect("icon.png")).toMatchObject([{ icon: "icon.png", marketCategory: "Development" }]);
  for (const path of ["https://example.invalid/icon.png", "../icon.png", "a\\icon.png", "Icon.png", "art.svg", "unknown.gif"]) {
    expect(() => inspect(path)).toThrow();
  }
  for (const value of ["", " leading", "tools\nother", "safe\u202eevil", "🧰".repeat(33)]) {
    expect(() => inspect("icon.png", value)).toThrow();
  }
});

it.each(["png", "jpeg", "webp", "gif"] as const)("re-encodes %s without retaining metadata or trusting a different suffix", async format => {
  const raw = await sharp({ create: { width: 120, height: 75, channels: 4, background: "#8899aa" } })
    .withMetadata().toFormat(format).toBuffer();
  const base64 = await compactExtensionIcon("icon." + format, raw);
  expect(base64).toBeTruthy();
  const png = Buffer.from(base64!, "base64");
  expect(extensionIconUrl(png)).toBe("data:image/png;base64," + base64);
  expect((await sharp(png).metadata()).exif).toBeUndefined();
  expect(await compactExtensionIcon(format === "gif" ? "item.jpeg" : "item.gif", raw)).toBeUndefined();
});

it("drops damaged, oversized and excessive-pixel artwork and rejects unbounded stored thumbnails", async () => {
  const high = await sharp({ create: { width: 4097, height: 4096, channels: 3, background: "#ffffff" } }).png().toBuffer();
  expect(high.length).toBeLessThan(512 * 1024);
  expect(await compactExtensionIcon("icon.png", high)).toBeUndefined();
  expect(await compactExtensionIcon("icon.png", Buffer.concat([high, Buffer.alloc(512 * 1024)]))).toBeUndefined();
  expect(await compactExtensionIcon("icon.png", high.subarray(0, 40))).toBeUndefined();
  expect(await compactExtensionIcon("icon.png", Buffer.from("<svg/>"))).toBeUndefined();
  expect(() => storedExtensionListing({ iconPngBase64: high.toString("base64") })).toThrow();
  expect(() => storedExtensionListing({ iconPngBase64: "aaaa" })).toThrow();
  expect(() => storedExtensionListing({ marketCategory: "x\n" })).toThrow();
});
