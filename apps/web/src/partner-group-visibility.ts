/** A group can live in a separate Desktop window. Only its document can
 * establish focus or report that an overlaid modal has gone away. */
export function partnerTimelineExposed(element: HTMLElement): boolean {
  const owner = element.ownerDocument;
  return element.isConnected && owner.visibilityState !== "hidden" && owner.hasFocus()
    && !owner.body.classList.contains("modal-open") && !owner.querySelector('[aria-modal="true"]')
    && !element.closest('[inert], [hidden], [aria-hidden="true"]');
}

export function observePartnerTimelineExposure(element: HTMLElement, check: () => void): () => void {
  const owner = element.ownerDocument, host = owner.defaultView;
  if (!host) return () => {};
  const modal = new host.MutationObserver(check);
  modal.observe(owner.body, { attributeFilter: ["class"] });
  host.addEventListener("focus", check);
  host.addEventListener("blur", check);
  owner.addEventListener("visibilitychange", check);
  return () => {
    modal.disconnect();
    host.removeEventListener("focus", check);
    host.removeEventListener("blur", check);
    owner.removeEventListener("visibilitychange", check);
  };
}
