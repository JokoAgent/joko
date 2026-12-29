import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { canonicalBase64ByteLength } from "../canonical-base64.js";
import { isShortcutResourcePath, shortcutPreviewIndex, shortcutPreviewLimits as limits, type ExtensionCardServiceReadShortcutResourceRequest } from "@joko/contracts";

interface Click {
  readonly sessionId: string;
  readonly cardId: string;
  readonly clickId: string;
  readonly connectionId: string;
  readonly extensionId: string;
  readonly authorityKey: string;
  readonly extensionName: string;
  readonly assertCurrent: () => void;
}
interface Lease extends Click {
  readonly token: string;
  readonly files: Map<string, { bytes: Buffer; written: number; sha256?: string }>;
  allocated: number;
  indexBytes: number;
  document?: { html: string; entrySha256: string; immersive: boolean; play: boolean; revision: string;
    resources: { path: string; byteLength: number; sha256: string }[] };
  expires: number;
}
interface Probe {
  sessionId: string; cardId: string; clickId: string; previewToken: string; knownRevision: string; close: boolean;
}

// These documents stay out of public events, card markup, history and KV.
// The plugin only receives the click ID. A separate capability belongs to
// the controller which dispatched the original guarded shortcut.
export class TaskShortcutPreviews {
  readonly #leases = new Map<string, Lease>();
  #expiry: NodeJS.Timeout | undefined;

  #sweep() {
    clearTimeout(this.#expiry);
    const now = Date.now();
    let next = Infinity;
    for (const [id, lease] of this.#leases) {
      if (lease.expires <= now) this.#leases.delete(id);
      else next = Math.min(next, lease.expires);
    }
    if (next !== Infinity) this.#expiry = setTimeout(() => this.#sweep(), next - now).unref();
  }

  begin(click: Click): string {
    this.#sweep();
    if (this.#leases.size >= 16 || this.#leases.has(click.clickId)) throw new Error("Too many pending plugin previews.");
    const token = randomUUID();
    this.#leases.set(click.clickId, { ...click, token, files: new Map(), allocated: 0, indexBytes: 0, expires: Date.now() + 30_000 });
    this.#sweep();
    return token;
  }

  #current(lease: Lease) {
    try { lease.assertCurrent(); return true; }
    catch { this.cancel(lease.clickId); return false; }
  }

  stage(extensionId: string, authorityKey: string, input: Record<string, unknown>, redact: (text: string) => string) {
    this.#sweep();
    const { clickId, path, size, offset, base64 } = input;
    const lease = typeof clickId === "string" && this.#leases.get(clickId);
    if (!lease || lease.document || lease.extensionId !== extensionId || lease.authorityKey !== authorityKey
      || Object.keys(input).some(key => !["type", "clickId", "path", "size", "offset", "base64"].includes(key))
      || !isShortcutResourcePath(path) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > limits.snapshotBytes
      || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > size
      || typeof base64 !== "string" || base64.length > limits.chunkBytes / 3 * 4
      || !this.#current(lease) || redact(path) !== path) return false;
    const length = Math.min(limits.chunkBytes, size - offset);
    if (length === 0 ? base64 || size : canonicalBase64ByteLength(base64) !== length) return false;
    let file = lease.files.get(path);
    if (!file) {
      const indexSize = Buffer.byteLength(JSON.stringify(path)) + 128;
      if (offset || lease.files.size >= limits.resources || lease.indexBytes + indexSize > limits.indexBytes
        || Array.from(this.#leases.values()).reduce((sum, item) => sum + item.allocated, size) > limits.snapshotBytes) return false;
      file = { bytes: Buffer.alloc(size), written: 0 };
      lease.files.set(path, file);
      lease.allocated += size;
      lease.indexBytes += indexSize;
    }
    if (file.sha256 || file.written !== offset || file.bytes.length !== size) return false;
    file.written += file.bytes.write(base64, offset, length, "base64");
    if (file.written !== offset + length) return false;
    if (file.written === size) {
      if (/\.(?:html?|xhtml|css|m?js|svg|json|txt)$/iu.test(path)) {
        const text = file.bytes.toString("utf8");
        if (!isUtf8(file.bytes) || redact(text) !== text) { this.cancel(clickId); return false; }
      }
      file.sha256 = createHash("sha256").update(file.bytes).digest("hex");
    }
    return true;
  }

  offer(extensionId: string, authorityKey: string, input: Record<string, unknown>, redact: (html: string) => string) {
    this.#sweep();
    const { clickId, html, immersive, play, resources: names = [] } = input;
    const lease = typeof clickId === "string" && this.#leases.get(clickId);
    if (!lease || lease.extensionId !== extensionId || lease.authorityKey !== authorityKey || lease.document
      || Object.keys(input).some(key => !["type", "clickId", "html", "immersive", "play", "resources"].includes(key))
      || typeof html !== "string" || html.length > limits.entryBytes || !html.trim() || /[\u0000\ud800-\udfff]/u.test(html)
      || Buffer.byteLength(html) > limits.entryBytes || Buffer.byteLength(html) + lease.allocated > limits.snapshotBytes
      || immersive !== undefined && typeof immersive !== "boolean" || play !== undefined && typeof play !== "boolean" || play && immersive !== true
      || !Array.isArray(names) || names.length !== lease.files.size
      || !this.#current(lease) || redact(html) !== html) return false;
    const resources = [];
    for (const [path, file] of lease.files) {
      if (path !== names[resources.length] || !file.sha256) return false;
      resources.push({ path, byteLength: file.bytes.length, sha256: file.sha256 });
    }
    const entrySha256 = createHash("sha256").update(html).digest("hex");
    const revision = createHash("sha256").update(shortcutPreviewIndex(entrySha256, immersive === true, play === true, resources)).digest("hex");
    lease.document = { html, entrySha256, resources, revision, immersive: immersive === true, play: play === true };
    lease.expires = Date.now() + 30_000;
    return true;
  }

  poll(request: Probe, connectionId: string) {
    this.#sweep();
    const lease = this.#leases.get(request.clickId);
    if (!lease || lease.token !== request.previewToken || lease.sessionId !== request.sessionId
      || lease.cardId !== request.cardId || lease.connectionId !== connectionId) return { active: false };
    if (request.close) { this.cancel(lease.clickId); return { active: false }; }
    if (!this.#current(lease)) return { active: false };
    const document = lease.document;
    if (!document) return { active: true };
    lease.expires = Date.now() + 30_000;
    return { active: true, extensionName: lease.extensionName, revision: document.revision,
      immersive: document.immersive, play: document.play, ...(request.knownRevision === document.revision ? {} : {
        html: document.html, entrySha256: document.entrySha256, resources: document.resources }) };
  }

  readResource(request: Omit<ExtensionCardServiceReadShortcutResourceRequest, "$typeName">, connectionId: string) {
    this.#sweep();
    const { sessionId, cardId, clickId, previewToken, revision, path, sha256, offset } = request;
    const lease = this.#leases.get(clickId);
    if (!lease || lease.token !== previewToken || lease.sessionId !== sessionId || lease.cardId !== cardId
      || lease.connectionId !== connectionId || !lease.document || lease.document.revision !== revision
      || !Number.isSafeInteger(offset) || offset < 0 || offset % limits.chunkBytes !== 0 || !this.#current(lease)) return;
    const file = lease.files.get(path);
    if (!file || file.sha256 !== sha256 || offset >= file.bytes.length) return;
    lease.expires = Date.now() + 30_000;
    return { revision, sha256, offset, data: Uint8Array.from(file.bytes.subarray(offset, offset + limits.chunkBytes)) };
  }

  cancel(clickId: string) {
    this.#leases.delete(clickId);
    this.#sweep();
  }

  revoke(extensionId?: string) {
    for (const [id, lease] of this.#leases) if (!extensionId || lease.extensionId === extensionId) this.#leases.delete(id);
    this.#sweep();
  }
}
