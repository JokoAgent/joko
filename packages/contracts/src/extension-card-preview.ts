// A document and its relative files share one private shortcut lease.
export const shortcutPreviewLimits = {
  entryBytes: 1024 * 1024, resources: 1999, snapshotBytes: 100 * 1024 * 1024,
  indexBytes: 512 * 1024, chunkBytes: 192 * 1024
} as const;

/** Stable input to the revision digest, independent of generated message fields. */
export function shortcutPreviewIndex(entrySha256: string, immersive: boolean, play: boolean,
  resources: readonly { readonly path: string; readonly byteLength: number; readonly sha256: string }[]): string {
  return JSON.stringify([entrySha256, immersive, play, resources.map(item => [item.path, item.byteLength, item.sha256])]);
}

export function isShortcutResourcePath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 1024 && path !== "index.html"
    && !/[\\:%?#\u0000-\u001f\u007f\ud800-\udfff]/u.test(path)
    && path.split("/").every(part => !!part && !part.startsWith("."))
    && /\.(?:html?|xhtml|txt|css|m?js|json|svg|png|jpe?g|gif|webp|avif|bmp|ico|woff2?|ttf|otf|wasm|mp3|wav|ogg|opus|m4a|aac|flac|mp4|webm|mov)$/iu.test(path);
}
