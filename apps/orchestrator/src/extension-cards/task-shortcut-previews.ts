import { createHash, randomUUID } from "node:crypto";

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
  document?: { html: string; immersive: boolean; revision: string };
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
    this.#leases.set(click.clickId, { ...click, token, expires: Date.now() + 30_000 });
    this.#sweep();
    return token;
  }

  #current(lease: Lease) {
    try { lease.assertCurrent(); return true; }
    catch { this.cancel(lease.clickId); return false; }
  }

  offer(extensionId: string, authorityKey: string, input: Record<string, unknown>, redact: (html: string) => string) {
    this.#sweep();
    const { clickId, html, immersive } = input;
    const lease = typeof clickId === "string" && this.#leases.get(clickId);
    if (!lease || lease.extensionId !== extensionId || lease.authorityKey !== authorityKey || lease.document
      || Object.keys(input).some(key => !["type", "clickId", "html", "immersive"].includes(key))
      || typeof html !== "string" || html.length > 1024 * 1024 || !html.trim() || /[\u0000\ud800-\udfff]/u.test(html)
      || Buffer.byteLength(html) > 1024 * 1024 || immersive !== undefined && typeof immersive !== "boolean"
      || !this.#current(lease) || redact(html) !== html) return false;
    const revision = createHash("sha256").update(html).digest("hex");
    lease.document = { html, revision, immersive: immersive === true };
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
      immersive: document.immersive, ...(request.knownRevision === document.revision ? {} : { html: document.html }) };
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
