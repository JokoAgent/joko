import { Check, ChevronDown, ChevronRight, CircleUserRound, LayoutList, List } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { DEFAULT_SIDEBAR_PARTNER_LIST, type SidebarPartnerList } from "../sidebar-layout.js";
import { TimelineLinkMenu } from "./TimelineLinkMenu.js";
import type { Translator } from "./types.js";
import { IconButton } from "./ui.js";

export const SidebarPartnerView = createContext(DEFAULT_SIDEBAR_PARTNER_LIST);

type GroupCount = { name: string; count: bigint; pinned: boolean };
type GroupCounts = Partial<Record<"network" | "local", readonly GroupCount[]>>;
const GroupTotals = createContext<GroupCounts>({});
const PublishGroupCounts = createContext<React.Dispatch<React.SetStateAction<GroupCounts>> | undefined>(undefined);

const ExpandGroupList = createContext<(() => void) | undefined>(undefined);

export function SidebarGroupCounts({ children, expand }: { children: ReactNode; expand: () => void }) {
  const [counts, publish] = useState<GroupCounts>({});
  return <PublishGroupCounts.Provider value={publish}>
    <GroupTotals.Provider value={counts}><ExpandGroupList.Provider value={expand}>{children}</ExpandGroupList.Provider></GroupTotals.Provider>
  </PublishGroupCounts.Provider>;
}

// Navigation already owns the directory reads. Keep counts scoped to its mounted owner.
export function useSidebarGroupCounts(source: keyof GroupCounts, rows: readonly GroupCount[]) {
  const publish = useContext(PublishGroupCounts);
  useLayoutEffect(() => {
    if (!publish) return;
    publish(previous => ({ ...previous, [source]: rows }));
    return () => publish(previous => ({ ...previous, [source]: [] }));
  }, [source, rows, publish]);
}

export function useSidebarGroupsPresent() {
  const { network, local } = useContext(GroupTotals);
  return !!(network?.length || local?.length);
}

export function useGroupStrip(icons: boolean, size: number) {
  const expand = useContext(ExpandGroupList);
  const strip = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState<number>();
  useLayoutEffect(() => {
    const row = strip.current;
    const first = row?.firstElementChild;
    if (!icons || !expand || !row || !first || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
      const width = first.getBoundingClientRect().width;
      if (width && row.clientWidth) setSlots(Math.max(2, Math.floor((row.clientWidth + gap) / (width + gap))));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(first);
    measure();
    return () => observer.disconnect();
  }, [icons, !!expand, size]);
  return { strip, expand, limit: icons && expand && slots !== undefined && size > slots ? slots - 1 : size };
}

export function GroupOverflow({ names, label, mentioned, expand }: {
  names: readonly string[]; label: string; mentioned?: string; expand?: () => void;
}) {
  if (!names.length || !expand) return null;
  const title = [label, ...names, mentioned].filter(Boolean).join(" · ");
  return <button type="button" className="partner-group-directory-row partner-group-overflow" title={title} aria-label={title} onClick={expand}>
    +{names.length}{mentioned && <span aria-hidden="true" className="partner-group-unread partner-group-mention" />}
  </button>;
}

export function partnerListShowsIcons(list: SidebarPartnerList): boolean {
  return list.icons || (list.collapsed && list.collapsedAvatars === true);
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

export function SidebarPartnerHeader({ list, t, change, showAll, pinnedPartner }: {
  pinnedPartner?: boolean;
  list: SidebarPartnerList;
  t: Translator;
  change: (list: SidebarPartnerList) => void;
  showAll: () => void;
}): JSX.Element {
  const [menu, setMenu] = useState<{ trigger: HTMLButtonElement; position: { x: number; y: number } }>();
  const { network, local } = useContext(GroupTotals);
  const groups = [...(network ?? []), ...(local ?? [])];
  const pinned = pinnedPartner || groups.some(row => row.pinned);
  // This header is keyed by the authenticated owner. An explicit choice, including
  // turning avatars off, always wins over a later directory refresh or another pin.
  const initialized = useRef(false);
  useLayoutEffect(() => {
    if (!pinned || list.collapsedAvatars !== undefined || initialized.current) return;
    initialized.current = true;
    change({ ...list, collapsedAvatars: true });
  }, [pinned, list, change]);
  const ordinary = groups.filter(row => row.count > 0n);
  const total = ordinary.reduce((sum, row) => sum + row.count, 0n);
  const summary = [...ordinary.slice(0, 3).map(row => `${row.name} (${row.count})`),
    ...(ordinary.length > 3 ? [`+${ordinary.length - 3}`] : [])].join("\n");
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
    {(list.collapsed || list.icons) && total > 0n && <button type="button" className="partner-group-count partner-group-total"
      aria-label={`${t("partners.showAll")} · ${total} · ${summary}`} title={summary} onClick={showAll}>{total > 99n ? "99+" : total.toString()}</button>}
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
      {!list.icons && <><div role="separator" /><button type="button" role="menuitemcheckbox" aria-checked={list.collapsedAvatars === true}
        onClick={() => select({ collapsedAvatars: !list.collapsedAvatars })}>
        {list.collapsedAvatars && <Check aria-hidden="true" />}{t("partners.collapsedAvatars")}
      </button></>}
    </TimelineLinkMenu>}
  </header>;
}
