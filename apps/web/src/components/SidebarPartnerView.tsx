import { Check, ChevronDown, ChevronRight, CircleUserRound, LayoutList, List } from "lucide-react";
import { createContext, useContext, useState, type JSX } from "react";
import { DEFAULT_SIDEBAR_PARTNER_LIST, type SidebarPartnerList } from "../sidebar-layout.js";
import { TimelineLinkMenu } from "./TimelineLinkMenu.js";
import type { Translator } from "./types.js";
import { IconButton } from "./ui.js";

export const SidebarPartnerView = createContext(DEFAULT_SIDEBAR_PARTNER_LIST);

export function partnerListShowsIcons(list: SidebarPartnerList): boolean {
  return list.icons || (list.collapsed && list.collapsedAvatars);
}

export function partnerListAttentionOnly(list: SidebarPartnerList): boolean {
  return list.collapsed && (list.icons || !list.collapsedAvatars);
}

export function useGroupListView() {
  const list = useContext(SidebarPartnerView);
  const icons = partnerListShowsIcons(list);
  return {
    icons,
    className: icons ? "partner-strip" : list.compact ? "partner-compact" : "",
    attentionOnly: partnerListAttentionOnly(list)
  };
}

const modes = [
  { key: "icons", label: "partners.icons", Icon: CircleUserRound },
  { key: "list", label: "partners.list", Icon: LayoutList },
  { key: "compact", label: "partners.compact", Icon: List }
] as const;

export function SidebarPartnerHeader({ list, t, change, showAll }: {
  list: SidebarPartnerList;
  t: Translator;
  change: (list: SidebarPartnerList) => void;
  showAll: () => void;
}): JSX.Element {
  const [menu, setMenu] = useState<{ trigger: HTMLButtonElement; position: { x: number; y: number } }>();
  const current = list.icons ? "icons" : list.compact ? "compact" : "list";
  const View = list.icons ? CircleUserRound : list.compact ? List : LayoutList;
  const close = (restore: boolean) => {
    setMenu(undefined);
    if (restore && menu?.trigger.isConnected) menu.trigger.focus({ preventScroll: true });
  };
  const select = (patch: Partial<SidebarPartnerList>) => {
    close(true);
    change({ ...list, ...patch });
  };
  return <header>
    <button className="sidebar-partners__toggle" type="button" aria-expanded={!list.collapsed}
      aria-label={t(list.collapsed ? "partners.expand" : "partners.collapse")}
      onClick={() => change({ ...list, collapsed: !list.collapsed })}>
      {list.collapsed ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}{t("nav.partners")}
    </button>
    {(list.collapsed || list.icons) && <IconButton label={t("partners.showAll")} onClick={showAll}><LayoutList /></IconButton>}
    <IconButton label={t("partners.sidebarView")} aria-haspopup="menu" aria-expanded={!!menu} onClick={event => {
      const trigger = event.currentTarget, rect = trigger.getBoundingClientRect();
      setMenu({ trigger, position: { x: rect.left, y: rect.bottom } });
    }}><View /></IconButton>
    {menu && <TimelineLinkMenu trigger={menu.trigger} position={menu.position} label={t("partners.sidebarView")} onClose={close}>
      {modes.map(({ key, label, Icon }) => <button key={key} type="button" role="menuitemradio" aria-checked={key === current}
        onClick={() => select(key === "icons" ? { icons: true } : { icons: false, compact: key === "compact" })}>
        <Icon aria-hidden="true" />{t(label)}{key === current && <Check aria-hidden="true" />}
      </button>)}
      {!list.icons && <><div role="separator" /><button type="button" role="menuitemcheckbox" aria-checked={list.collapsedAvatars}
        onClick={() => select({ collapsedAvatars: !list.collapsedAvatars })}>
        {list.collapsedAvatars && <Check aria-hidden="true" />}{t("partners.collapsedAvatars")}
      </button></>}
    </TimelineLinkMenu>}
  </header>;
}
