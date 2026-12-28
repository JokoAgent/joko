import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { parseProjectIcon } from "@joko/contracts";
import { prepareProjectIcon, projectProfileMetadata } from "./project-profile.js";

describe("project settings", () => {
  it("round-trips bounded symbols, letters, single emoji and explicit resets without changing other metadata", async () => {
    for (const value of ["", "text:研发:mint", "text:A9", "symbol:Rocket:gradient-ocean", "symbol:Atom", "👩🏿‍💻", "🏳️‍🌈", "1️⃣", "🇬🇧"]) {
      expect(await prepareProjectIcon(value)).toBe(value);
    }
    const original = { workspaceId: "g", pinned: true, projectIcon: "📂", projectNotificationsMuted: true };
    expect(projectProfileMetadata(original, {})).toEqual(original);
    expect(projectProfileMetadata(original, { projectIcon: "", projectNotificationsMuted: false })).toEqual({ workspaceId: "g", pinned: true });
    expect(projectProfileMetadata(original, { projectIcon: "text:A" })).toEqual({ ...original, projectIcon: "text:A" });
  });

  it.each(["svg", "🚀🚀", "symbol:NoSuchIcon", "symbol:Rocket:", "symbol:Rocket:blue:green", "text:123", "text:..",
    "text:OK:gradient-glow", "data:image/svg+xml;base64,YQ==", "data:image/png;base64,YQ==", "data:image/png;base64," + "A".repeat(300_000)])
    ("rejects malformed or untrusted icon input %#", async value => {
      await expect(prepareProjectIcon(value)).rejects.toMatchObject({ code: 3 });
    });

  it.each(["jpeg", "png", "webp"] as const)("checks and center crops %s on the service and removes metadata", async format => {
    const bytes = await sharp({ create: { width: 120, height: 60, channels: 3, background: "blue" } })
      .withMetadata({ density: 144 }).toFormat(format).toBuffer();
    const data = bytes.toString("base64");
    await expect(prepareProjectIcon("data:image/" + (format === "jpeg" ? "png" : "jpeg") + ";base64," + data)).rejects.toMatchObject({ code: 3 });
    const output = await prepareProjectIcon("data:image/" + format + ";base64," + data);
    expect(parseProjectIcon(output)).toMatchObject({ kind: "image", format: "png" });
    const metadata = await sharp(Buffer.from(output.split(",")[1]!, "base64")).metadata();
    expect(metadata).toMatchObject({ format: "png", width: 96, height: 96 });
    expect(metadata.exif).toBeUndefined();
  });
});
