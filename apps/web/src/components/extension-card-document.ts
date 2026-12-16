import type { ExtensionCardBusyState } from "@joko/contracts";

const controlIdentity = [
  "data-joko-action", "data-joko-pending-label", "data-joko-prompt", "data-joko-submit",
  "data-joko-model-clear-action", "data-joko-link", "data-joko-session-link",
  "data-joko-copy-link", "data-joko-task-archive", "data-joko-task-archive-state",
  "data-joko-task-archive-auto", "data-joko-pr-status", "data-joko-pr-open-only",
  "data-joko-pr-merge-ready", "data-joko-image", "data-joko-model", "data-joko-audio",
];

function sameNode(previous: Node, next: Node): boolean {
  if (previous.nodeType !== next.nodeType || previous.nodeName !== next.nodeName) return false;
  if (previous.nodeType !== Node.ELEMENT_NODE) return true;
  const before = previous as Element, after = next as Element;
  return before.hasAttribute("data-joko-model-select") === after.hasAttribute("data-joko-model-select")
    && controlIdentity.every(name => before.getAttribute(name) === after.getAttribute(name));
}

function updateChildren(parent: Node, source: Node, document: Document): void {
  let index = 0;
  for (const next of source.childNodes) {
    const previous = parent.childNodes.item(index++);
    if (!previous) parent.appendChild(document.importNode(next, true));
    else if (!sameNode(previous, next)) parent.replaceChild(document.importNode(next, true), previous);
    else if (previous.nodeType !== Node.ELEMENT_NODE) {
      if (previous.nodeValue !== next.nodeValue) previous.nodeValue = next.nodeValue;
    } else {
      const element = previous as Element, incoming = next as Element;
      for (const name of element.getAttributeNames()) {
        if (name !== "data-host-disabled" && name !== "data-host-audio" && name !== "data-host-pr-hydrated" && !incoming.hasAttribute(name)) element.removeAttribute(name);
      }
      for (const attribute of incoming.attributes) {
        if (element.getAttribute(attribute.name) !== attribute.value) element.setAttribute(attribute.name, attribute.value);
      }
      // The audio host and hydrated PR status slots own their children.
      if (!element.hasAttribute("data-host-audio") && !element.hasAttribute("data-host-pr-hydrated")) updateChildren(element, incoming, document);
    }
  }
  while (parent.childNodes.length > index) parent.removeChild(parent.lastChild!);
}

/** Reconcile the sanitized poster body inside the loaded sandbox. Keep its CSP and browsing context. */
export function updateExtensionCardDocument(document: Document, html: string): void {
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const control of template.content.querySelectorAll<HTMLElement>("[data-joko-action], [data-joko-link], [data-joko-session-link], img[data-joko-image]")) {
    if (control.tagName !== "BUTTON") {
      control.tabIndex = 0;
      const isSessionLink = control.hasAttribute("data-joko-session-link")
        || (control.getAttribute("data-joko-link") ?? "").startsWith("joko://session/");
      control.setAttribute("role", isSessionLink ? "link" : "button");
    }
  }
  updateChildren(document.body, template.content, document);
}

const BUSY_STYLE_ID = "joko-card-busy";
const BUSY_STYLE =
  "[data-host-busy-spinner]{display:inline-block;box-sizing:border-box;width:0.9em;height:0.9em;" +
  "margin-inline-end:0.4em;vertical-align:-0.12em;border:1.5px solid currentColor;border-right-color:transparent;" +
  "border-radius:50%;animation:joko-busy-spin 0.8s linear infinite;order:-1}" +
  "@keyframes joko-busy-spin{to{transform:rotate(360deg)}}" +
  "@media (prefers-reduced-motion:reduce){[data-host-busy-spinner]{animation:none}}";

function ensureBusyStyle(document: Document): void {
  if (!document.head || document.head.querySelector(`style[data-host-style="${BUSY_STYLE_ID}"]`)) return;
  const style = document.createElement("style");
  style.setAttribute("data-host-style", BUSY_STYLE_ID);
  style.textContent = BUSY_STYLE;
  document.head.appendChild(style);
}

/** Lock card actions and swap the clicked button label while its action is pending. */
export function applyExtensionCardBusyVisual(document: Document, busy: ExtensionCardBusyState): void {
  if (!document.head || !document.body) return;
  ensureBusyStyle(document);
  for (const element of document.querySelectorAll<HTMLElement>("[data-joko-action]")) {
    element.setAttribute("aria-disabled", "true");
    element.style.pointerEvents = "none";
    if (element.getAttribute("data-joko-action") !== busy.actionId) {
      element.style.opacity = "0.5";
      continue;
    }
    element.setAttribute("aria-busy", "true");
    if (!busy.label || element.getAttribute("data-host-busy") === busy.label) continue;
    element.setAttribute("data-host-busy", busy.label);
    const spinner = document.createElement("span");
    spinner.setAttribute("data-host-busy-spinner", "");
    spinner.setAttribute("aria-hidden", "true");
    if (!element.textContent?.trim() && element.hasAttribute("aria-label")) {
      element.setAttribute("aria-label", busy.label);
      element.replaceChildren(spinner);
    } else {
      element.replaceChildren(spinner, document.createTextNode(busy.label));
    }
  }
}
