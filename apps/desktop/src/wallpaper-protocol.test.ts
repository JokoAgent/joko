import { describe, expect, it } from "vitest";
import { createDesktopWallpaperProtocolHandler } from "./wallpaper-protocol.js";

const id = "a".repeat(64), url = `joko-wallpaper://image/${id}.webp`;
it("serves only the current private video, supports media byte ranges and checks the owner after reading", async () => {
  const target = `joko-wallpaper://video/${id}.mp4`;
  let current = true;
  const handler = createDesktopWallpaperProtocolHandler({
    readImage: async () => { throw new Error("not an image"); },
    readVideo: async value => {
      if (value !== id) current = false;
      return new Uint8Array([0, 1, 2, 3, 4]);
    }
  }, () => { if (!current) throw new Error("retired"); });
  for (const range of ["bytes=2-4", "bytes=-3", "bytes=2-", "bytes=2-999"]) {
    const response = await handler(new Request(target, { headers: { range } }));
    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("content-range")).toBe("bytes 2-4/5");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([2, 3, 4]));
  }
  for (const range of ["bytes=5-", "bytes=2-1", "bytes=-0", "bytes=1-2,3-4"]) {
    expect((await handler(new Request(target, { headers: { range } }))).status).toBe(416);
  }
  expect((await handler(new Request(target + "?file=1"))).status).toBe(403);
  expect((await handler(new Request(target.replace(id, "b".repeat(64))))).status).toBe(404);
});
describe("Desktop wallpaper protocol", () => {
  it("serves only the exact owned image and HEAD without a body", async () => {
    const bytes = new Uint8Array([1, 2, 3]); let reads = 0;
    const handler = createDesktopWallpaperProtocolHandler({ readImage: async actual => { reads++; expect(actual).toBe(id); return bytes; } });
    const response = await handler(new Request(url));
    expect(response.status).toBe(200); expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    const head = await handler(new Request(url, { method: "HEAD" }));
    expect(head.headers.get("cache-control")).toBe("private, no-store");
    expect(head.headers.get("content-length")).toBe("3"); expect(await head.text()).toBe(""); expect(reads).toBe(2);
  });
  it("rejects query, fragment, foreign host, extra paths, wrong identifiers, formats, Range and mutation methods before reading", async () => {
    let reads = 0; const handler = createDesktopWallpaperProtocolHandler({ readImage: async () => { reads++; return new Uint8Array([1]); } });
    for (const target of [`${url}?cache=1`, `${url}#fragment`, `joko-wallpaper://other/${id}.webp`, `${url}/extra`,
      `joko-wallpaper://image/${id.toUpperCase()}.webp`, `joko-wallpaper://image/${id}.png`, "joko-wallpaper://image/private.webp"])
      expect((await handler(new Request(target))).status).toBe(403);
    expect((await handler(new Request(url, { headers: { range: "bytes=0-1" } }))).status).toBe(403);
    expect((await handler(new Request(url, { method: "POST" }))).status).toBe(405); expect(reads).toBe(0);
  });
  it("does not release bytes when the request owner retires while the read is pending", async () => {
    let current = true, release!: () => void; const ready = new Promise<void>(done => { release = done; });
    const handler = createDesktopWallpaperProtocolHandler({ readImage: async () => { await ready; return new Uint8Array([1, 2]); } },
      () => { if (!current) throw new Error("retired request"); });
    const pending = handler(new Request(url)); current = false; release();
    expect((await pending).status).toBe(404);
    expect((await createDesktopWallpaperProtocolHandler({ readImage: async () => { throw new Error("private path error"); } })(new Request(url))).status).toBe(404);
  });
});
