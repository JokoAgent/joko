import type { DesktopWallpaperStore } from "./wallpaper-store.js";
import { videoRange } from "./wallpaper-video.js";

export const DESKTOP_WALLPAPER_SCHEME = "joko-wallpaper";

/** Only this Desktop owner's current immutable media. */
export function createDesktopWallpaperProtocolHandler(store: Pick<DesktopWallpaperStore, "readImage"> & Partial<Pick<DesktopWallpaperStore, "readVideo">>,
  assertRequestCurrent: (request: Request) => void = () => undefined): (request: Request) => Promise<Response> {
  return async request => {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
    const video = /^joko-wallpaper:\/\/video\/([a-f0-9]{64})\.mp4$/u.exec(request.url);
    if (video && store.readVideo) {
      try {
        assertRequestCurrent(request);
        const bytes = await store.readVideo(video[1]!);
        assertRequestCurrent(request);
        const header = request.headers.get("range");
        const range = header !== null ? videoRange(header, bytes.length) : undefined;
        if (header !== null && !range) return new Response(null, { status: 416, headers: { "content-range": `bytes */${bytes.length}` } });
        const chunk = range ? bytes.subarray(range.start, range.end + 1) : bytes;
        return new Response(request.method === "HEAD" ? null : new Uint8Array(chunk), { status: range ? 206 : 200,
          headers: { "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": String(chunk.length),
            "cache-control": "private, no-store", "x-content-type-options": "nosniff",
            ...(range && { "content-range": `bytes ${range.start}-${range.end}/${bytes.length}` }) } });
      } catch { return new Response(null, { status: 404 }); }
    }
    const match = /^joko-wallpaper:\/\/image\/([a-f0-9]{64})\.webp$/u.exec(request.url);
    if (!match || request.headers.has("range")) return new Response(null, { status: 403 });
    try {
      assertRequestCurrent(request); const bytes = await store.readImage(match[1]!); assertRequestCurrent(request);
      return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), { headers: {
        "content-type": "image/webp", "content-length": String(bytes.byteLength),
        "cache-control": "private, no-store", "x-content-type-options": "nosniff"
      } });
    } catch { return new Response(null, { status: 404 }); }
  };
}
