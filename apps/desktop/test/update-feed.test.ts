import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { readPackagedDesktopUpdateFeeds, resolveDesktopUpdateFeedUrl } from "../src/update-feed.js";

describe("desktop update feed configuration", () => {
  it("accepts only canonical credential-free HTTPS release feeds", () => {
    expect(resolveDesktopUpdateFeedUrl(" https://updates.example.com/joko "))
      .toBe("https://updates.example.com/joko");
    expect(resolveDesktopUpdateFeedUrl("https://updates.example.com"))
      .toBe("https://updates.example.com/");
  });

  it.each([
    undefined,
    "",
    "not a URL",
    "http://updates.example.com/joko",
    "https://user:secret@updates.example.com/joko",
    "https://updates.example.com/joko?token=secret",
    "https://updates.example.com/joko#channel"
  ])("fails closed for an absent or unsafe feed: %s", (value) => {
    expect(resolveDesktopUpdateFeedUrl(value)).toBeUndefined();
  });

  it("uses only the release channels embedded in the installed package", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-packaged-update-feeds-"));
    const config = join(root, "desktop-update-feeds.json");
    const release = "https://updates.example.com/joko/stable/";
    try {
      expect(readPackagedDesktopUpdateFeeds(root)).toEqual({});
      await writeFile(config, JSON.stringify({ release }));
      expect(readPackagedDesktopUpdateFeeds(root)).toEqual({ release });
      await writeFile(config, JSON.stringify({ release, beta: "http://updates.example.com/joko/beta/" }));
      expect(readPackagedDesktopUpdateFeeds(root)).toEqual({});
    } finally { await rm(root, { force: true, recursive: true }); }
  });
});
