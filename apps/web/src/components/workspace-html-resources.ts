export const WORKSPACE_HTML_MAX_BYTES = 2 * 1024 * 1024;
export const WORKSPACE_HTML_RESOURCE_LIMIT = 32;
export const WORKSPACE_HTML_RESOURCE_MAX_BYTES = 2 * 1024 * 1024;
export const WORKSPACE_HTML_TOTAL_MAX_CHARS = 8 * 1024 * 1024;

const DATA_URI_PREFIX_MAX_CHARS = 64;

export const WORKSPACE_HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "img-src data:",
  "media-src data:",
  "font-src data:",
  "style-src 'unsafe-inline' data:",
  "script-src 'unsafe-inline' data:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "object-src 'none'"
].join("; ");

const RESOURCE_ATTRS_BY_TAG: Readonly<Record<string, readonly string[]>> = {
  img: ["src"],
  script: ["src"],
  link: ["href"],
  source: ["src"],
  video: ["src", "poster"],
  audio: ["src"],
  image: ["href", "xlink:href", "src"]
};

const RESOURCE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".webm": "video/webm",
  ".mov": "video/quicktime"
};

const NAMED_CHAR_REFS: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: "\u00a0"
};

export interface WorkspaceHtmlResourceRef {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly relativePath: string;
  readonly mimeType: string;
  readonly fragment: string;
}

export interface WorkspaceHtmlResourceTarget {
  readonly relativePath: string;
  readonly mimeType: string;
  refCount: number;
}

export class WorkspaceHtmlResourceBudgetError extends Error {}

export function workspaceHtmlParentDirectory(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "" : path.slice(0, index);
}

export function dataUriCharsForBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return DATA_URI_PREFIX_MAX_CHARS;
  return Math.ceil(bytes / 3) * 4 + DATA_URI_PREFIX_MAX_CHARS;
}

export function bytesForDataUriChars(chars: number): number {
  if (!Number.isFinite(chars)) return 0;
  const payload = Math.floor(chars) - DATA_URI_PREFIX_MAX_CHARS;
  if (payload <= 0) return 0;
  return Math.floor(payload / 4) * 3;
}

export function bytesToBase64DataUri(bytes: Uint8Array, mimeType: string): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, Math.min(offset + step, bytes.byteLength))));
  }
  return `data:${mimeType};base64,${btoa(chunks.join(""))}`;
}

export function buildSandboxedHtmlDocument(html: string): string {
  const withoutBom = html.charCodeAt(0) === 0xfeff ? html.slice(1) : html;
  const body = withoutBom.replace(/^\s*<\?xml\b[\s\S]*?\?>\s*/iu, "");
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${WORKSPACE_HTML_PREVIEW_CSP}">${body}`;
}

export function workspaceHtmlResourceMimeFor(path: string): string | null {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return null;
  const lastSep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (dot < lastSep) return null;
  return RESOURCE_MIME_BY_EXT[path.slice(dot).toLowerCase()] ?? null;
}

function decodeHtmlCharRefs(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/gu, (whole, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
      return String.fromCodePoint(code);
    }
    return NAMED_CHAR_REFS[body] ?? whole;
  });
}

function canonicalRelativePath(value: string, allowEmpty = false): string | null {
  const normalized = value.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "");
  if (normalized === "") return allowEmpty ? "" : null;
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || /[\\:\u0000-\u001f\u007f]/u.test(part))) {
    return null;
  }
  return parts.join("/");
}

export function resolveWorkspaceHtmlResourcePath(baseDirectory: string, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /^[\\/]|^[a-z][a-z0-9+.-]*:/iu.test(trimmed) || trimmed.startsWith("#")) return null;
  const pathOnly = trimmed.split(/[?#]/u)[0] ?? "";
  let decoded: string;
  try { decoded = decodeURIComponent(pathOnly); } catch { decoded = pathOnly; }
  if (!decoded || /^[\\/]|^[a-z][a-z0-9+.-]*:/iu.test(decoded) || /[\u0000-\u001f\u007f]/u.test(decoded)) return null;
  const kept: string[] = [];
  for (const segment of decoded.split(/[\\/]/u)) {
    if (segment === "..") return null;
    if (segment === "." || segment === "") continue;
    kept.push(segment);
  }
  if (kept.length === 0) return null;
  const base = canonicalRelativePath(baseDirectory, true);
  if (base === null) return null;
  return canonicalRelativePath([base, ...kept].filter(Boolean).join("/"));
}

const RAW_TEXT_TAGS = ["script", "style", "textarea", "title"] as const;
const CSS_SCAN_SKIP_TAGS = RAW_TEXT_TAGS.filter((tag) => tag !== "style");

function findSkippedSpans(html: string, tags: readonly string[]): readonly { readonly start: number; readonly end: number }[] {
  const spans: { readonly start: number; readonly end: number }[] = [];
  const openRe = tags.length > 0 ? new RegExp(`<!--|<(${tags.join("|")})\\b[^<>]*>`, "giu") : /<!--/gu;
  let open: RegExpExecArray | null;
  while ((open = openRe.exec(html)) !== null) {
    if (open[0] === "<!--") {
      const close = html.indexOf("-->", open.index + 4);
      const end = close < 0 ? html.length : close + 3;
      spans.push({ start: open.index, end });
      openRe.lastIndex = end;
      continue;
    }
    const tag = open[1]!.toLowerCase();
    const bodyStart = open.index + open[0].length;
    const rel = html.slice(bodyStart).search(new RegExp(`</${tag}(?=[\\s/>])`, "iu"));
    const bodyEnd = rel < 0 ? html.length : bodyStart + rel;
    if (bodyEnd > bodyStart) spans.push({ start: bodyStart, end: bodyEnd });
    openRe.lastIndex = bodyEnd;
  }
  return spans;
}

function isInsideSpans(position: number, spans: readonly { readonly start: number; readonly end: number }[]): boolean {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const span = spans[mid]!;
    if (position < span.start) high = mid - 1;
    else if (position >= span.end) low = mid + 1;
    else return true;
  }
  return false;
}

function findCssUrlRefs(css: string): readonly { readonly start: number; readonly end: number; readonly value: string }[] {
  const out: { readonly start: number; readonly end: number; readonly value: string }[] = [];
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/giu;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(css)) !== null) {
    const value = match[1] ?? match[2] ?? match[3] ?? "";
    if (!value) continue;
    const at = match.index + match[0].indexOf(value);
    out.push({ start: at, end: at + value.length, value });
  }
  return out;
}

export function collectWorkspaceHtmlResourceRefs(html: string, baseDirectory: string): readonly WorkspaceHtmlResourceRef[] {
  if (!html) return [];
  const refs: WorkspaceHtmlResourceRef[] = [];
  const push = (start: number, end: number, raw: string): void => {
    const decoded = decodeHtmlCharRefs(raw);
    const relativePath = resolveWorkspaceHtmlResourcePath(baseDirectory, decoded);
    if (!relativePath) return;
    const hashAt = decoded.indexOf("#");
    const fragment = hashAt >= 0 ? decoded.slice(hashAt) : "";
    const mimeType = workspaceHtmlResourceMimeFor(relativePath);
    if (!mimeType) return;
    refs.push({ start, end, raw, relativePath, mimeType, fragment });
  };

  const tagSkipSpans = findSkippedSpans(html, RAW_TEXT_TAGS);
  const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b([^<>]*)>/gu;
  let tag: RegExpExecArray | null;
  while ((tag = tagRe.exec(html)) !== null) {
    if (isInsideSpans(tag.index, tagSkipSpans)) continue;
    const attrs = RESOURCE_ATTRS_BY_TAG[tag[1]!.toLowerCase()];
    const attrsText = tag[2]!;
    const attrsOffset = tag.index + 1 + tag[1]!.length;
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9:._-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gu;
    let attr: RegExpExecArray | null;
    while ((attr = attrRe.exec(attrsText)) !== null) {
      const attrName = attr[1]!.toLowerCase();
      const value = attr[2] ?? attr[3] ?? attr[4] ?? "";
      if (!value) continue;
      const quoted = attr[2] !== undefined || attr[3] !== undefined;
      const valueStart = attrsOffset + attr.index + attr[0].length - value.length - (quoted ? 1 : 0);
      if (attrName === "style") {
        for (const hit of findCssUrlRefs(value)) {
          push(valueStart + hit.start, valueStart + hit.end, hit.value);
        }
        continue;
      }
      if (!attrs || !attrs.includes(attrName)) continue;
      push(valueStart, valueStart + value.length, value);
    }
  }

  const cssSkipSpans = findSkippedSpans(html, CSS_SCAN_SKIP_TAGS);
  const styleRe = /<style\b[^<>]*>([\s\S]*?)<\/style\s*>/giu;
  let style: RegExpExecArray | null;
  while ((style = styleRe.exec(html)) !== null) {
    if (isInsideSpans(style.index, cssSkipSpans)) continue;
    const body = style[1]!;
    const bodyOffset = style.index + style[0].indexOf(body, style[0].indexOf(">"));
    for (const hit of findCssUrlRefs(body)) {
      push(bodyOffset + hit.start, bodyOffset + hit.end, hit.value);
    }
  }

  return refs.sort((left, right) => left.start - right.start);
}

export function planWorkspaceHtmlResources(refs: readonly WorkspaceHtmlResourceRef[]): {
  readonly targets: readonly WorkspaceHtmlResourceTarget[];
  readonly skipped: number;
} {
  const seen = new Map<string, WorkspaceHtmlResourceTarget>();
  const targets: WorkspaceHtmlResourceTarget[] = [];
  let skipped = 0;
  for (const ref of refs) {
    const known = seen.get(ref.relativePath);
    if (known) {
      known.refCount += 1;
      continue;
    }
    if (targets.length >= WORKSPACE_HTML_RESOURCE_LIMIT) {
      seen.set(ref.relativePath, { relativePath: ref.relativePath, mimeType: ref.mimeType, refCount: 1 });
      skipped += 1;
      continue;
    }
    const target: WorkspaceHtmlResourceTarget = { relativePath: ref.relativePath, mimeType: ref.mimeType, refCount: 1 };
    seen.set(ref.relativePath, target);
    targets.push(target);
  }
  return { targets, skipped };
}

export function applyWorkspaceHtmlResourceUrls(
  html: string,
  refs: readonly WorkspaceHtmlResourceRef[],
  urls: ReadonlyMap<string, string>
): string {
  const pieces: string[] = [];
  let cursor = 0;
  for (const ref of refs) {
    const url = urls.get(ref.relativePath);
    if (!url) continue;
    pieces.push(html.slice(cursor, ref.start), url, ref.fragment.replace(/[&"'<>\\\s]/gu, (value) => encodeURIComponent(value)));
    cursor = ref.end;
  }
  pieces.push(html.slice(cursor));
  return pieces.join("");
}

export async function fetchWorkspaceHtmlResourceUrls(
  targets: readonly WorkspaceHtmlResourceTarget[],
  fetchOne: (target: WorkspaceHtmlResourceTarget, maxBytes: number) => Promise<string>,
  options: {
    readonly isCancelled: () => boolean;
    readonly totalBudgetChars?: number;
    readonly perResourceMaxBytes?: number;
  }
): Promise<{ readonly urls: ReadonlyMap<string, string>; readonly failed: number; readonly overBudget: number }> {
  const totalBudget = Math.min(WORKSPACE_HTML_TOTAL_MAX_CHARS, Math.max(0, options.totalBudgetChars ?? WORKSPACE_HTML_TOTAL_MAX_CHARS));
  const perResourceMaxBytes = Math.min(WORKSPACE_HTML_RESOURCE_MAX_BYTES, Math.max(0, options.perResourceMaxBytes ?? WORKSPACE_HTML_RESOURCE_MAX_BYTES));
  const urls = new Map<string, string>();
  let failed = 0;
  let overBudget = 0;
  let cursor = 0;
  let reservedChars = 0;
  let inFlight = 0;
  let settleGen = 0;
  let waiters: Array<() => void> = [];
  let budgetExhausted = false;

  const notifySettled = (): void => {
    settleGen += 1;
    const woken = waiters;
    waiters = [];
    for (const wake of woken) wake();
  };
  const waitForSettleSince = (gen: number): Promise<void> =>
    gen !== settleGen ? Promise.resolve() : new Promise<void>((resolve) => { waiters.push(resolve); });

  const worker = async (): Promise<void> => {
    for (;;) {
      if (options.isCancelled()) return;
      const index = cursor;
      cursor += 1;
      if (index >= targets.length) return;
      const target = targets[index]!;
      const refCount = Math.max(1, target.refCount);
      let reserveChars = 0;
      let capBytes = 0;
      for (;;) {
        if (options.isCancelled()) return;
        if (budgetExhausted) break;
        const availableChars = totalBudget - reservedChars;
        capBytes = Math.min(perResourceMaxBytes, bytesForDataUriChars(Math.floor(availableChars / refCount)));
        if (capBytes > 0) {
          reserveChars = dataUriCharsForBytes(capBytes) * refCount;
          reservedChars += reserveChars;
          break;
        }
        const gen = settleGen;
        if (inFlight > 0) {
          await waitForSettleSince(gen);
          continue;
        }
        budgetExhausted = true;
        break;
      }
      if (reserveChars === 0) {
        overBudget += 1;
        continue;
      }
      inFlight += 1;
      try {
        const dataUri = await fetchOne(target, capBytes);
        if (!dataUri) {
          failed += 1;
          continue;
        }
        if (options.isCancelled()) return;
        const inlinedChars = dataUri.length * refCount;
        if (inlinedChars > reserveChars) {
          overBudget += 1;
          continue;
        }
        urls.set(target.relativePath, dataUri);
        reservedChars -= reserveChars - inlinedChars;
        reserveChars = 0;
      } catch (error) {
        if (error instanceof WorkspaceHtmlResourceBudgetError) overBudget += 1;
        else failed += 1;
      } finally {
        inFlight -= 1;
        if (reserveChars > 0) reservedChars -= reserveChars;
        notifySettled();
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
  return { urls, failed, overBudget };
}
