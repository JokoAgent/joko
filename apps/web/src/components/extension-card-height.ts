import { EXTENSION_CARD_IMAGE_PLACEHOLDER, type ExtensionCard } from "@joko/contracts";
import { sha256HexSync } from "../web-crypto.js";

// A reading hint belongs to this viewer, never to the shared task event.
// Only bounded heights and opaque revision keys are kept on this client.
const STORE = "joko.extensionCardHeights.v1";
const LIMIT = 128;

export function extensionCardHeightKey(owner: string, card: ExtensionCard): string {
  return sha256HexSync(new TextEncoder().encode(JSON.stringify([
    owner, card.sessionId, card.extensionId, card.cardId, card.toolUseId,
    card.updatedAt?.seconds.toString(), card.updatedAt?.nanos, card.height, card.html
  ])));
}

function heights(storage: Storage): Map<string, number> {
  const values = new Map<string, number>();
  const json = storage.getItem(STORE);
  if (!json || json.length > 16_384) return values;
  let input;
  try { input = JSON.parse(json); } catch { return values; }
  if (Array.isArray(input)) for (const pair of input.slice(-LIMIT)) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [key, value] = pair;
    if (typeof key === "string" && /^[a-f0-9]{64}$/u.test(key)
      && Number.isInteger(value) && value >= 120 && value <= 900) values.set(key, value);
  }
  return values;
}

export function readExtensionCardHeight(key: string | undefined, declared: number): number {
  const fallback = Math.min(900, Math.max(120, declared));
  if (!key) return fallback;
  try { return heights(window.localStorage).get(key) ?? fallback; } catch { return fallback; }
}

export function observeExtensionCardHeight(frame: HTMLIFrameElement, doc: Document, form: boolean,
  key: string | undefined, initial: number): () => void {
  let sequence = 0, closed = false, remembered = readExtensionCardHeight(key, initial);
  const live = () => !closed && frame.isConnected && frame.contentDocument === doc;
  const measure = () => {
    const ticket = ++sequence;
    if (!live() || !doc.body?.hasChildNodes()) return;
    const rect = doc.body.getBoundingClientRect().height;
    const raw = rect > 0 ? rect : doc.body.scrollHeight;
    if (!Number.isFinite(raw) || raw <= 0) return;
    const next = Math.min(900, Math.max(form ? 44 : 120, Math.ceil(raw)));
    const waiting = Array.from(doc.images).some(image => !image.complete ||
      (image.hasAttribute("data-joko-image") && image.getAttribute("src") === EXTENSION_CARD_IMAGE_PLACEHOLDER));
    const previous = Number.parseFloat(frame.style.height) || initial;
    const display = waiting ? Math.max(previous, next) : next;
    if (display !== previous) frame.style.height = display + "px";
    if (waiting || !key || form || Math.abs(next - remembered) <= 2) return;
    queueMicrotask(() => {
      if (!live() || ticket !== sequence) return;
      try {
        const storage = window.localStorage, all = heights(storage);
        // Two panes can measure the same revision at different widths.
        // Keep both local measurements but commit only the first for this entry.
        if ((all.get(key) ?? initial) !== remembered) return;
        all.delete(key);
        all.set(key, next);
        storage.setItem(STORE, JSON.stringify([...all].slice(-LIMIT)));
        remembered = next;
      } catch { /* The measured layout also works with client storage disabled. */ }
    });
  };
  const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
  observer?.observe(doc.body);
  doc.addEventListener("load", measure, true);
  doc.addEventListener("error", measure, true);
  frame.addEventListener("load", measure);
  measure();
  return () => {
    closed = true;
    observer?.disconnect();
    doc.removeEventListener("load", measure, true);
    doc.removeEventListener("error", measure, true);
    frame.removeEventListener("load", measure);
  };
}
