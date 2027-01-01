import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AppWindow, Clipboard, CornerDownRight, MessageSquare, MessagesSquare } from "lucide-react";
import { writeClipboardText } from "../clipboard-action.js";
import type { AppController } from "../controller.js";
import { isSessionApplicationWindow, preventMiddleClickAutoscroll } from "../session-window-navigation.js";
import { TaskLinkLabel } from "./TaskLinkLabel.js";
import { TimelineLinkMenu } from "./TimelineLinkMenu.js";
import type { Translator } from "./types.js";
import { useClipboardAction } from "./use-clipboard-action.js";

const ConversationLinkContext = createContext<{ controller: AppController; ownerKey: string } | undefined>(undefined);

export function ConversationLinks({ controller, sourceKey, children }: {
  controller: AppController | undefined; sourceKey: string; children: ReactNode;
}) {
  const state = controller?.state, profile = state?.activeProfile;
  const ownerKey = JSON.stringify([sourceKey, profile?.id, profile?.serverId, profile?.deviceId, state?.connectionGeneration]);
  return <ConversationLinkContext.Provider value={controller?.openConversationLink ? { controller, ownerKey } : undefined}>
    {children}
  </ConversationLinkContext.Provider>;
}

export function useConversationServerId(sessionId: string): string | undefined {
  const state = useContext(ConversationLinkContext)?.controller.state;
  if (!state?.ready || state.connectionState !== "connected" || state.taskSource?.kind === "joined" || state.sessionAccess
    || state.snapshot.sessions.filter(row => row.id === sessionId).length !== 1) return;
  return state.activeProfile?.serverId;
}

export function ConversationLinkButton({ href, children, t }: { href: string; children: ReactNode; t: Translator }) {
  const context = useContext(ConversationLinkContext);
  const open = context?.controller.openConversationLink;
  const task = href.startsWith("joko://task/");
  const pending = useRef<object | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const document = trigger?.ownerDocument;
  const copy = useClipboardAction({ ownerKey: context?.ownerKey ?? "", sourceKey: href, ownerDocument: document });
  useLayoutEffect(() => {
    setFailed(false);
    setMenu(undefined);
    return () => { pending.current = undefined; };
  }, [href, context?.ownerKey, document]);
  const close = (restore: boolean) => {
    setMenu(undefined);
    copy.cancel();
    if (restore && trigger?.isConnected) trigger.focus({ preventScroll: true });
  };
  const follow = (newWindow: boolean) => {
    if (!open || !trigger?.isConnected || pending.current || copy.pending) return;
    if (menu) close(true);
    const token = pending.current = {};
    setFailed(false);
    void open(href, newWindow)
      .catch(() => { if (pending.current === token) setFailed(true); })
      .finally(() => { if (pending.current === token) pending.current = undefined; });
  };
  const activate = (event: { stopPropagation(): void; preventDefault(): void;
    ctrlKey: boolean; shiftKey: boolean; metaKey: boolean; button?: number }) => {
    event.preventDefault();
    event.stopPropagation();
    follow(event.ctrlKey || event.shiftKey || event.metaKey || event.button === 1);
  };
  const fixed = !!context?.controller.state.partnerWindowOwner
    || !!document?.defaultView && isSessionApplicationWindow(document.defaultView.location);
  return <><button ref={setTrigger} type="button" className="timeline-reference-chip" disabled={!open} title={href}
    aria-haspopup={task && open ? "menu" : undefined} aria-expanded={task && open ? !!menu : undefined}
    onMouseDown={preventMiddleClickAutoscroll} onClick={activate}
    onAuxClick={event => { if (event.button === 1) activate(event); }}
    onContextMenu={!task || !open ? undefined : event => {
      event.preventDefault(); event.stopPropagation();
      setMenu({ x: event.clientX, y: event.clientY });
    }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.repeat) return;
      if (event.key === "Enter" || event.key === " ") activate(event);
      else if (task && open && (event.key === "ContextMenu" || event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        setMenu({ x: rect.left, y: rect.bottom });
      }
    }}>
    {task ? <MessageSquare aria-hidden="true" /> : <MessagesSquare aria-hidden="true" />}
    <span>{task && children === href ? <TaskLinkLabel href={href} t={t} controller={context?.controller} ownerKey={context?.ownerKey ?? ""} /> : children}</span>
    {(!open || failed) && <small role="status">{t("timeline.referenceUnavailable")}</small>}
  </button>
    {menu && open && trigger && <TimelineLinkMenu trigger={trigger} position={menu} label={t("timeline.linkOpenMenu")} onClose={close}>
      {!fixed && <button type="button" role="menuitem" disabled={copy.pending} onClick={() => follow(false)}>
        <CornerDownRight aria-hidden="true" />{t("timeline.openCurrentWindow")}</button>}
      <button type="button" role="menuitem" disabled={copy.pending} onClick={() => follow(true)}>
        <AppWindow aria-hidden="true" />{t("session.openNewWindow")}</button>
      <span role="separator" />
      <button type="button" role="menuitem" aria-disabled={copy.pending} onClick={() => {
        if (trigger.isConnected) copy.run(trigger.ownerDocument, action => writeClipboardText(href, action));
      }}><Clipboard aria-hidden="true" />{t("timeline.copyUrl")}</button>
      {copy.state !== "idle" && <span role="status" aria-live="polite">
        {t(copy.pending ? "timeline.linkCopying" : copy.state === "failed" ? "timeline.linkCopyFailed" : "timeline.linkCopied")}
      </span>}
    </TimelineLinkMenu>}
  </>;
}
