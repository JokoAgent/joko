import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MessageSquare, MessagesSquare } from "lucide-react";
import type { AppController } from "../controller.js";
import { preventMiddleClickAutoscroll } from "../session-window-navigation.js";
import type { Translator } from "./types.js";

export const ConversationLinkContext = createContext<AppController["openConversationLink"]>(undefined);

export function ConversationLinkButton({ href, children, t }: { href: string; children: ReactNode; t: Translator }) {
  const open = useContext(ConversationLinkContext);
  const pending = useRef<object | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    setFailed(false);
    return () => { pending.current = undefined; };
  }, [href]);
  const activate = (event: { currentTarget: HTMLButtonElement; stopPropagation(): void; preventDefault(): void;
    ctrlKey: boolean; shiftKey: boolean; metaKey: boolean; button?: number }) => {
    event.preventDefault();
    event.stopPropagation();
    if (!open || !event.currentTarget.isConnected || pending.current) return;
    const token = pending.current = {};
    setFailed(false);
    void open(href, event.ctrlKey || event.shiftKey || event.metaKey || event.button === 1)
      .catch(() => { if (pending.current === token) setFailed(true); })
      .finally(() => { if (pending.current === token) pending.current = undefined; });
  };
  return <button type="button" className="timeline-reference-chip" disabled={!open} title={href}
    onMouseDown={preventMiddleClickAutoscroll} onClick={activate}
    onAuxClick={event => { if (event.button === 1) activate(event); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.repeat) return;
      if (event.key === "Enter" || event.key === " ") activate(event);
      else if (event.key === "ContextMenu" || event.shiftKey && event.key === "F10") {
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      }
    }}>
    {href.startsWith("joko://task/") ? <MessageSquare aria-hidden="true" /> : <MessagesSquare aria-hidden="true" />}<span>{children}</span>
    {(!open || failed) && <small role="status">{t("timeline.referenceUnavailable")}</small>}
  </button>;
}
