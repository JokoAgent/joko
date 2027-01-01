import { ExternalLink, EyeOff, Pin, PinOff, Settings } from "lucide-react";
import { useLayoutEffect, useState, type ReactNode } from "react";
import type { partnerConversationButton } from "../partner-window-navigation.js";
import { sidebarNewWindowShortcutLabel } from "../session-window-navigation.js";
import { TimelineLinkMenu } from "./TimelineLinkMenu.js";
import type { Translator } from "./types.js";

interface Menu {
  owner: string;
  trigger: HTMLButtonElement;
  position: { x: number; y: number };
}

export interface ConversationMenuAction {
  label: string;
  icon: ReactNode;
  disabled?: boolean;
  run(trigger: HTMLButtonElement): void;
}

export function PartnerConversationButton({ owner, name, title, active, activation, onPin, pinned, settings, onHide, actions, t, children }: {
  owner: string; name: string; title?: string; active: boolean; activation: ReturnType<typeof partnerConversationButton>;
  onPin?: () => void; pinned: boolean; onHide?: () => void; t: Translator; children: ReactNode;
  settings?: { label: string; open(): void };
  actions?: readonly ConversationMenuAction[];
}) {
  const [menu, setMenu] = useState<Menu>();
  const enabled = !!(onPin || settings || onHide || activation.openWindow || actions?.length);
  // Never reuse a menu after the connection, original row or pin receipt changes.
  useLayoutEffect(() => { setMenu(undefined); }, [owner, enabled, pinned]);
  const close = (restore: boolean) => {
    setMenu(undefined);
    if (restore && menu?.trigger.isConnected) menu.trigger.focus({ preventScroll: true });
  };
  const open = (trigger: HTMLButtonElement, x = 0, y = 0) => {
    const rect = trigger.getBoundingClientRect();
    setMenu({ owner, trigger, position: x || y ? { x, y } : { x: rect.left + 10, y: rect.bottom } });
  };
  return <>
    <button type="button" className={`partner-group-directory-row${active ? " is-active" : ""}`}
      title={title} aria-current={active ? "page" : undefined} aria-haspopup={enabled ? "menu" : undefined}
      {...activation.props}
      onContextMenu={event => {
        if (!enabled) return;
        event.preventDefault(); event.stopPropagation();
        open(event.currentTarget, event.clientX, event.clientY);
      }}
      onKeyDown={event => {
        if (!enabled || event.nativeEvent.isComposing || !(event.key === "ContextMenu" || event.shiftKey && event.key === "F10")) return;
        event.preventDefault(); event.stopPropagation();
        open(event.currentTarget);
      }}>{children}</button>
    {enabled && menu?.owner === owner && <TimelineLinkMenu trigger={menu.trigger} position={menu.position} label={name} onClose={close}>
      {activation.openWindow && <button type="button" role="menuitem" onClick={() => {
        close(true); activation.openWindow?.();
      }}><ExternalLink aria-hidden="true" />{t("session.openNewWindow")}
        <kbd className="session-menu__shortcut" aria-hidden="true">{sidebarNewWindowShortcutLabel(undefined, t)}</kbd></button>}
      {onPin && <button type="button" role="menuitem" onClick={() => { close(true); onPin(); }}>
        {pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
        {t(pinned ? "partnerGroup.unpin" : "partnerGroup.pin", { name })}</button>}
      {settings && <button type="button" role="menuitem" onClick={() => { close(true); settings.open(); }}>
        <Settings aria-hidden="true" />{settings.label}</button>}
      {onHide && <button type="button" role="menuitem" onClick={() => { close(true); onHide(); }}>
        <EyeOff aria-hidden="true" />{t("partnerGroup.hideHere")}</button>}
      {actions?.map(action => <button key={action.label} type="button" role="menuitem" disabled={action.disabled}
        onClick={() => { close(true); action.run(menu.trigger); }}>{action.icon}{action.label}</button>)}
    </TimelineLinkMenu>}
  </>;
}
