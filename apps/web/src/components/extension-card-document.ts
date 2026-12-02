const controlIdentity = ["data-joko-action", "data-joko-prompt", "data-joko-submit", "data-joko-model-clear-action", "data-joko-link", "data-joko-image", "data-joko-model", "data-joko-audio"];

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
        if (name !== "data-host-disabled" && name !== "data-host-audio" && !incoming.hasAttribute(name)) element.removeAttribute(name);
      }
      for (const attribute of incoming.attributes) {
        if (element.getAttribute(attribute.name) !== attribute.value) element.setAttribute(attribute.name, attribute.value);
      }
      // The audio host owns the children, including the focused seek control.
      if (!element.hasAttribute("data-host-audio")) updateChildren(element, incoming, document);
    }
  }
  while (parent.childNodes.length > index) parent.removeChild(parent.lastChild!);
}

/** Reconcile the sanitized poster body inside the loaded sandbox. Keep its CSP and browsing context. */
export function updateExtensionCardDocument(document: Document, html: string): void {
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const control of template.content.querySelectorAll<HTMLElement>("[data-joko-action], [data-joko-link], img[data-joko-image]")) {
    if (control.tagName !== "BUTTON") { control.tabIndex = 0; control.setAttribute("role", "button"); }
  }
  updateChildren(document.body, template.content, document);
}
