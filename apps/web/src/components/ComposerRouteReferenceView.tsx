import { DOMSerializer } from "@tiptap/pm/model";
import { ReactRenderer } from "@tiptap/react";
import { createContext, useContext } from "react";
import type { AppController } from "../controller.js";
import { ComposerRouteReferenceNode, type ComposerRouteReferenceAttrs } from "./ComposerRouteReferenceNode.js";
import { TaskLinkLabel } from "./TaskLinkLabel.js";

export const ComposerRouteContext = createContext<{
  readonly controller: AppController;
  readonly ownerKey: string;
} | undefined>(undefined);

function PairedTaskLabel({ href, reference, display }: { href: string; reference: string; display: string }) {
  const context = useContext(ComposerRouteContext);
  return context ? <TaskLinkLabel controller={context.controller} ownerKey={context.ownerKey} href={href}
    sessionId={reference} remoteOnly placeholder={display} /> : display;
}

export const LiveComposerRouteReference = ComposerRouteReferenceNode.extend({
  addNodeView() {
    return ({ editor, view, node }) => {
      // Preserve the actual inline atom as the direct child at the caret. Only
      // its visible label can depend on a live peer, never its wire attributes.
      const dom = DOMSerializer.fromSchema(node.type.schema).serializeNode(node, { document: view.dom.ownerDocument }) as HTMLElement;
      const attrs = node.attrs as ComposerRouteReferenceAttrs;
      if (attrs.kind !== "session" || !attrs.href?.startsWith("joko://task/") || attrs.serialized !== attrs.href
        || attrs.sourceMessageId || attrs.semanticText) return { dom };
      const label = new ReactRenderer(PairedTaskLabel, { editor, as: "span", className: "composer-route-reference-chip__label",
        props: { href: attrs.href, reference: attrs.reference, display: attrs.display } });
      dom.removeAttribute("aria-label");
      dom.querySelector(".composer-route-reference-chip__label")!.replaceWith(label.element);
      return { dom, destroy: () => label.destroy() };
    };
  }
});
