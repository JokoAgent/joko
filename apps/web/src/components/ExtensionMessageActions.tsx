import { createContext, useContext, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ExtensionMessageDisplay, ExtensionMessageDisplay_Item, ExtensionMessageInput, ExtensionMessageViewBinding } from "@joko/contracts";
import { collectExtensionMessage, type MessageLayout } from "./extension-message-document.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

interface Layer {
  readonly key: string;
  readonly name: string;
  readonly display: ExtensionMessageDisplay;
  readonly renderView: (view: ExtensionMessageViewBinding, dismiss: () => void) => ReactNode;
}
interface Addition { readonly layer: Layer; readonly item: ExtensionMessageDisplay_Item; }
const empty = new Map<string, Layer>();
const noLayers = () => empty;
const idle = () => () => {};

/** State is owned by a single mounted reply. Neither replacement nor a late
 * refresh can write through to the task, selection source or copied message. */
class ReplyActions {
  private layers = empty;
  private listeners = new Set<() => void>();
  private transform?: string;
  private snapshot?: Promise<ExtensionMessageInput>;
  private readonly pending = new Map<string, AbortController>();

  constructor(private readonly collect: () => Promise<ExtensionMessageInput>) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  read = () => this.layers;
  private update(next: Map<string, Layer>) {
    this.layers = next;
    this.listeners.forEach(listener => listener());
  }
  begin(key: string, transform: boolean, abort: AbortController) {
    this.pending.get(key)?.abort();
    this.pending.set(key, abort);
    if (transform) this.transform = key;
    return this.snapshot ??= this.collect();
  }
  remove(key: string) {
    this.pending.get(key)?.abort();
    this.pending.delete(key);
    if (this.transform === key) this.transform = undefined;
    if (!this.layers.has(key)) return;
    const next = new Map(this.layers);
    next.delete(key);
    this.update(next);
  }
  publish(layer: Layer, abort: AbortController) {
    if (abort.signal.aborted || this.pending.get(layer.key) !== abort) return;
    const next = new Map(this.layers);
    if (layer.display.items.some(item => item.position.value === "replace")) {
      if (this.transform !== layer.key) return;
      for (const [other, previous] of next) {
        if (other !== layer.key && previous.display.items.some(item => item.position.value === "replace")) next.delete(other);
      }
    }
    if (layer.display.items.length) next.set(layer.key, layer);
    else next.delete(layer.key);
    this.update(next);
  }
}

export const ExtensionReplyContext = createContext<ReplyActions | undefined>(undefined);
export const ExtensionMessageLayout = createContext<MessageLayout | undefined>(undefined);
const Additions = createContext<ReadonlyMap<string, Addition[]>>(new Map());

export function ExtensionMessageActions({ children, owner, clientId, eventId, source, displayed, t }: {
  readonly children: ReactNode; readonly owner?: string; readonly clientId: string; readonly eventId?: string;
  readonly source: string; readonly displayed: string; readonly t: Translator;
}) {
  const reply = useMemo(() => owner && eventId && displayed.trim()
    ? new ReplyActions(() => collectExtensionMessage(eventId, clientId, source, displayed)) : undefined,
    [owner, clientId, eventId, source, displayed]);
  const layers = useSyncExternalStore(reply?.subscribe ?? idle, reply?.read ?? noLayers, noLayers);
  const { slots, layout } = useMemo(() => {
    const slots = new Map<string, Addition[]>();
    const layout = new Map<string, Set<string | number>>();
    for (const layer of [...layers.values()].sort((a, b) => a.key.localeCompare(b.key))) {
      for (const item of layer.display.items) {
        const position = item.position.value;
        if (position === undefined) continue;
        const key = item.block + "/" + position;
        if (!slots.has(key)) slots.set(key, []);
        slots.get(key)!.push({ layer, item });
        if (!layout.has(item.block)) layout.set(item.block, new Set());
        layout.get(item.block)!.add(position);
      }
    }
    return { slots, layout };
  }, [layers]);
  return <ExtensionReplyContext.Provider value={reply}>
    <Additions.Provider value={slots}>
      <ExtensionMessageLayout.Provider value={layout.size ? layout : undefined}>
        {reply && [...layers.values()].map(layer => <div key={layer.key} className="extension-message-restore" data-rendered-share-exclude="">
          <span>{layer.name}</span>
          <Button type="button" tone="ghost" onClick={() => reply.remove(layer.key)}>{t("extensions.hostUi.restoreReply")}</Button>
        </div>)}
        {children}
      </ExtensionMessageLayout.Provider>
    </Additions.Provider>
  </ExtensionReplyContext.Provider>;
}

export function useReplyActions(key: string | undefined) {
  const reply = useContext(ExtensionReplyContext);
  useLayoutEffect(() => {
    if (key && reply) return () => reply.remove(key);
  }, [key, reply]);
  return key ? reply : undefined;
}

function MessageView({ children }: { readonly children: ReactNode }) {
  const [host, setHost] = useState<HTMLSpanElement | null>(null);
  return <span ref={setHost} className="extension-message-view">{host && createPortal(children, host)}</span>;
}

export function ExtensionMessageSlot({ name }: { readonly name: string }) {
  const reply = useContext(ExtensionReplyContext);
  const items = useContext(Additions).get(name);
  if (!reply || !items) return null;
  return <>{items.map(({ layer, item }, index) => {
    const view = item.view;
    return <span key={layer.key + "/" + index} title={layer.name} data-rendered-share-exclude=""
      className="extension-message-addition" data-inline={item.position.case === "offset" || undefined}>
      {item.text}
      {view?.target && <MessageView>{layer.renderView(view as ExtensionMessageViewBinding, () => reply.remove(layer.key))}</MessageView>}
    </span>;
  })}</>;
}
