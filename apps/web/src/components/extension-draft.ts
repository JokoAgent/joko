import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Slice, type Node } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import { authenticatedConnectionKey } from "../connection-owner.js";
import type { AppController } from "../controller.js";
import { COMPOSER_QUOTE_NODE_TYPE, plainTextToComposerDocument } from "../composer-quote-document.js";
import { COMPOSER_ROUTE_REFERENCE_NODE_TYPE } from "./composer-paste-pipeline.js";
import { skipComposerListNormalization } from "./composer-list-normalization.js";

const limit = 128_000;
const mounted = new WeakMap<Document, Set<ExtensionDraft>>();
let revision = 0;

export function extensionDraftOwner(controller: AppController, sessionId?: string, generation?: bigint) {
  const state = controller.state;
  if (!sessionId || generation === undefined || state.snapshot.generation === undefined || state.sessionAccess?.role === "guest") return undefined;
  const connection = authenticatedConnectionKey(state);
  return connection && JSON.stringify([connection, state.activeProfile?.endpointPublicKey, state.activeProfile?.transportKind,
    sessionId, generation.toString(10)]);
}

/** Commands can open outside the task's React tree. Never fall back to the
 * focused pane, another window or a stored draft during a remount. */
export function findExtensionDraft(document: Document, owner: string) {
  const matches = [...mounted.get(document) ?? []].filter(item => item.owner === owner);
  return matches.length === 1 ? matches[0] : undefined;
}

export function registerExtensionDraft(editor: Editor, owner: string) {
  const document = editor.view.dom.ownerDocument;
  const editors = mounted.get(document) ?? new Set<ExtensionDraft>();
  mounted.set(document, editors);
  const draft = new ExtensionDraft(editor, owner);
  editors.add(draft);
  return () => { editors.delete(draft); draft.dispose(); };
}

export class DraftError extends Error {}

// A structured edit can retain existing references. It cannot manufacture a
// trusted message, quote or workspace reference, even with valid schema attrs.
function checkReferences(previous: Node, next: Node) {
  const counts = new Map<string, number>();
  for (const doc of [previous, next]) doc.descendants(node => {
    if (node.type.name !== COMPOSER_QUOTE_NODE_TYPE && node.type.name !== COMPOSER_ROUTE_REFERENCE_NODE_TYPE) return;
    const key = JSON.stringify(node.toJSON());
    const count = (counts.get(key) ?? 0) + (doc === previous ? 1 : -1);
    if (count < 0) throw new DraftError("invalid_draft");
    counts.set(key, count);
  });
}

function content(editor: Editor, request: Record<string, unknown>) {
  const { text, document } = request;
  if ((text === undefined) === (document === undefined)) throw new DraftError("invalid_draft");
  try {
    if (text !== undefined && (typeof text !== "string" || text.length > limit)
      || document !== undefined && (!document || typeof document !== "object" || Array.isArray(document)
        || !("type" in document) || document.type !== "doc" || !("content" in document) || !Array.isArray(document.content)
        || JSON.stringify(document).length > limit)) throw new Error();
    const node = editor.schema.nodeFromJSON(typeof text === "string" ? plainTextToComposerDocument(text) : document);
    node.check();
    return node.content;
  } catch { throw new DraftError("invalid_draft"); }
}

class ExtensionDraft {
  readonly #listeners = new Set<() => void>();
  #revision = String(++revision);
  #serialized?: string;
  #disposed = false;
  constructor(readonly editor: Editor, readonly owner: string) {
    editor.on("transaction", this.#changed);
  }
  readonly #changed = ({ transaction }: { transaction: import("@tiptap/pm/state").Transaction }) => {
    if (!transaction.docChanged && !transaction.selectionSet) return;
    if (transaction.docChanged) this.#serialized = undefined;
    this.#revision = String(++revision);
    for (const listener of this.#listeners) listener();
  };
  dispose() {
    this.#disposed = true;
    this.editor.off("transaction", this.#changed);
    for (const listener of this.#listeners) listener();
    this.#listeners.clear();
  }
  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  snapshot() {
    const { editor } = this;
    if (this.#disposed || editor.isDestroyed || !editor.isEditable || !editor.view.dom.isConnected
      || editor.view.composing) throw new DraftError("draft_unavailable");
    const { doc, selection } = editor.state;
    const { from, to } = selection;
    return { revision: this.#revision, selection: selection.empty ? null :
      { from, to, text: doc.textBetween(from, to, "\n").slice(0, limit) } };
  }
  apply(request: Record<string, unknown>) {
    const { mode, revision: expected } = request;
    if (expected !== undefined && typeof expected !== "string") throw new DraftError("invalid_draft");
    const { revision } = this.snapshot();
    if (expected !== undefined && expected !== revision) throw new DraftError("draft_changed");
    const { editor } = this;
    if (mode === "read") {
      const offset = request.offset === undefined ? 0 : request.offset;
      const serialized = this.#serialized ??= JSON.stringify(editor.getJSON());
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > serialized.length
        || offset > 0 && !expected) throw new DraftError("invalid_draft");
      const end = Math.min(offset + limit, serialized.length);
      return { revision, chunk: serialized.slice(offset, end), nextOffset: end < serialized.length ? end : null };
    }
    if (mode !== "append" && (mode !== "replace" && mode !== "replace-selection" || !expected))
      throw new DraftError("invalid_draft");
    const incoming = content(editor, request);
    const { tr, doc, selection } = editor.state;
    if (mode === "replace-selection") {
      if (selection.empty) throw new DraftError("selection_unavailable");
      if (typeof request.text === "string") tr.insertText(request.text, selection.from, selection.to);
      else tr.replaceSelection(new Slice(incoming, 0, 0));
    } else if (mode === "append" && !editor.isEmpty) tr.insert(doc.content.size, incoming);
    else tr.replaceWith(0, doc.content.size, incoming);
    tr.doc.check();
    checkReferences(doc, tr.doc);
    if (!editor.isFocused && mode !== "replace-selection") tr.setSelection(Selection.atEnd(tr.doc));
    editor.view.dispatch(closeHistory(skipComposerListNormalization(tr)));
    return this.snapshot();
  }
}
