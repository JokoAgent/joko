import type { BrowserPageGuard, BrowserPageText, validateExtractSpec } from "./provider.js";

// These functions run in the current document. They must be self-contained.
export function readBrowserLoginFields(): { password: boolean; code: boolean } {
  const documents = [document];
  for (const frame of document.querySelectorAll("iframe")) {
    try {
      const child = frame.contentDocument;
      if (child) documents.push(child);
    } catch { /* Cross-origin frames do not expose a document. */ }
  }
  return {
    password: documents.some(doc => Boolean(doc.querySelector("input[type=password]"))),
    code: documents.some(doc => Boolean(doc.querySelector('input[autocomplete="one-time-code"]')))
  };
}

export function readBrowserDocumentText(input: { selector: string | null; offset: number; maxChars: number }): BrowserPageText {
  const state = { url: location.href, title: document.title, readyState: document.readyState };
  let root: Element | null = document.body;
  if (input.selector !== null) {
    try {
      root = document.querySelector(input.selector);
    } catch {
      return { ok: false, error: `invalid CSS selector: ${input.selector}`, ...state, found: false, length: 0, text: "" };
    }
  }
  const raw = root ? (typeof (root as HTMLElement).innerText === "string" ? (root as HTMLElement).innerText : (root.textContent ?? "")) : "";
  const text = raw.replace(/[ \t\u00a0]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
  return {
    ok: true,
    ...state,
    found: root !== null,
    length: text.length,
    text: text.slice(input.offset, input.offset + input.maxChars)
  };
}

export function extractBrowserDocument(documentRoot: Element, input: ReturnType<typeof validateExtractSpec> & { guard?: BrowserPageGuard }) {
  if (input.guard !== undefined) {
    const doc = documentRoot.ownerDocument;
    const view = doc.defaultView!;
    const g = input.guard;
    const nodes = g.selector ? Array.from(doc.querySelectorAll(g.selector)).filter(element => {
      const rect = element.getBoundingClientRect();
      const style = view.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.visibility !== "collapse";
    }) : [doc.body];
    if (doc.location.href !== g.url || nodes.length !== 1 || !nodes[0]
      || g.text !== undefined && (nodes[0].textContent ?? "").trim() !== g.text) {
      return { ok: false as const };
    }
  }
  const roots = input.from
    ? input.multiple
      ? [...documentRoot.querySelectorAll(input.from)]
      : [documentRoot.querySelector(input.from)].filter((item): item is Element => item !== null)
    : [documentRoot];
  const records = roots.slice(0, input.limit).map((root) => {
    const record: Record<string, string | null> = {};
    for (const [name, field] of Object.entries(input.fields)) {
      const element = field.selector === undefined ? root : root.querySelector(field.selector);
      if (element === null) {
        record[name] = null;
      } else if (field.type === "html") {
        record[name] = element.innerHTML;
      } else if (field.type === "href") {
        const value = element.getAttribute("href");
        record[name] = value === null ? null : new URL(value, documentRoot.ownerDocument.location.href).href;
      } else if (field.type === "attr") {
        record[name] = field.attr === undefined ? null : element.getAttribute(field.attr);
      } else {
        record[name] = (element.textContent ?? "").trim();
      }
    }
    return record;
  });
  return { ok: true as const, count: records.length, records };
}
