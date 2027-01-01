import { Check, ChevronDown, ChevronRight, CircleUserRound, LayoutList, List } from "lucide-react";
import { createContext, Fragment, useContext, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { DEFAULT_SIDEBAR_PARTNER_LIST, type SidebarPartnerList } from "../sidebar-layout.js";
import { TimelineLinkMenu } from "./TimelineLinkMenu.js";
import { LocalHiddenGroups, type LocallyHiddenGroup } from "./LocalHiddenGroups.js";
import type { Translator } from "./types.js";
import { IconButton } from "./ui.js";

export const SidebarPartnerView = createContext(DEFAULT_SIDEBAR_PARTNER_LIST);

export interface SidebarConversation {
  key: string;
  name: string;
  activityAt: number;
  pinnedAt?: number;
  active: boolean;
  expanded?: boolean;
  mentioned?: string;
  attention?: string;
  unread?: string;
  node: ReactNode;
}

interface SidebarGroup extends SidebarConversation {
  route?: string;
  count: bigint;
  confirmedPin: boolean;
  hiddenHere?: LocallyHiddenGroup;
}

const GroupRows = createContext<readonly SidebarGroup[]>([]);

// The mounted directories retain their own subscriptions and actions. Share only
// the current render with the list, so no previous owner's handlers survive a swap.
export function SidebarGroups({ rows, children }: { rows: readonly SidebarGroup[]; children: ReactNode }) {
  const others = useContext(GroupRows);
  return <GroupRows.Provider value={[...others, ...rows]}>{children}</GroupRows.Provider>;
}

// Compact splits mount only the focused pane. Resolve the other tab titles
// from the live authorized list without opening or marking those groups read.
export function SplitGroupTitles({ groups, onTitle }: {
  groups: readonly { key: string; route: string; title?: string }[];
  onTitle(key: string, title: string): void;
}) {
  const rows = useContext(GroupRows);
  useLayoutEffect(() => {
    for (const group of groups) {
      const row = rows.find(item => item.route === group.route);
      if (row && row.name !== group.title) onTitle(group.key, row.name);
    }
  }, [rows, groups, onTitle]);
  return null;
}

export function useSidebarGroupsPresent() {
  return useContext(GroupRows).length > 0;
}

const previewLimit = 5;

function keepCurrent(rows: readonly SidebarConversation[], limit: number) {
  if (limit === 0) return [];
  if (rows.length <= limit) return rows;
  const kept = rows.filter(row => row.active || row.expanded);
  const picked = new Set(kept);
  for (const row of rows) {
    if (picked.size >= limit) break;
    picked.add(row);
  }
  return rows.filter(row => picked.has(row));
}

// Group actions and Partner avatars have different widths. Measure the actual
// rows before paint and reserve space for one common overflow control.
function useStripSpace(icons: boolean, rows: readonly SidebarConversation[]) {
  const strip = useRef<HTMLDivElement>(null);
  const order = icons ? JSON.stringify(rows.map(item => [item.key, item.active])) : "";
  const [layout, setLayout] = useState<{ order: string; slots: number }>();
  useLayoutEffect(() => {
    const row = strip.current;
    if (!order) { setLayout(undefined); return; }
    if (!row?.firstElementChild || typeof ResizeObserver === "undefined") return;
    const elements = [...row.children];
    const widths = elements.map(item => item.getBoundingClientRect().width);
    const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
    const overflow = row.querySelector(".partner-group-directory-row")?.getBoundingClientRect().width;
    if (!overflow || widths.some(width => !width)) return;
    const active = rows.findIndex(item => item.active);
    const measure = () => {
      if (!row.clientWidth) return;
      let used = 0, slots = 0;
      for (let i = 0; i < widths.length; i++) {
        const width = widths[i]!;
        const withCurrent = active > i ? widths[active]! : width;
        const more = i + 1 < widths.length ? gap + overflow : 0;
        if (used + withCurrent + more <= row.clientWidth) slots = i + 1;
        used += width + gap;
      }
      setLayout(previous => previous?.order === order && previous.slots === slots ? previous : { order, slots });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    measure();
    return () => observer.disconnect();
  }, [order]);
  return { strip, slots: order && layout?.order === order ? layout.slots : rows.length };
}

export function SidebarConversationList({ t, partners = [], header, footer, unfolded, toggle, showAll }: {
  t: Translator;
  partners?: readonly SidebarConversation[];
  header?: ReactNode;
  footer?: ReactNode;
  unfolded?: boolean;
  toggle?: { label: string; click: () => void };
  showAll?: () => void;
}) {
  const groups = useContext(GroupRows);
  const list = useContext(SidebarPartnerView);
  const { icons, className, attentionOnly } = useGroupListView();
  const locallyHidden = groups.flatMap(group => group.hiddenHere ?? []);
  const rows = [...partners, ...groups.filter(group => !group.hiddenHere && (!attentionOnly || group.active || group.mentioned))]
    .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)
      || (a.pinnedAt ? a.key.localeCompare(b.key) : b.activityAt - a.activityAt));
  const { strip, slots } = useStripSpace(icons && !!showAll, rows);
  const preview = !icons && !list.collapsed && !!toggle && rows.length > previewLimit;
  const shown = keepCurrent(rows, preview && !unfolded ? previewLimit : slots);
  const hidden = icons && shown.length < rows.length ? rows.filter(row => !shown.includes(row)) : [];
  if (!header && !rows.length && !locallyHidden.length) return null;
  return <section className={`partner-groups-navigation sidebar-partners ${className}`} aria-label={t("nav.partners")}>
    {header}
    <div ref={strip} className="partner-group-strip-rows">
      {shown.map(row => <Fragment key={row.key}>{row.node}</Fragment>)}
      <ConversationOverflow hidden={hidden} label={t("partners.showAll")} expand={showAll} />
    </div>
    {preview && <button type="button" className="session-list-show-all" aria-expanded={unfolded}
      onClick={toggle.click}>{toggle.label}</button>}
    <LocalHiddenGroups groups={locallyHidden} t={t} />
    {!list.collapsed && !icons && footer}
  </section>;
}

function ConversationOverflow({ hidden, label, expand }: {
  hidden: readonly SidebarConversation[]; label: string; expand?: () => void;
}) {
  if (!hidden.length || !expand) return null;
  const mention = hidden.find(row => row.mentioned)?.mentioned;
  const attention = hidden.find(row => row.attention)?.attention;
  const unread = hidden.find(row => row.unread)?.unread;
  const title = [label, "+" + hidden.length, ...hidden.map(row => row.name), mention, attention, unread].filter(Boolean).join(" · ");
  const indicator = mention ? "partner-group-mention" : attention ? "partner-group-unread--attention" : "";
  return <button type="button" className="partner-group-directory-row partner-group-overflow" title={title} aria-label={title} onClick={expand}>
    +{hidden.length}{(mention || attention || unread) && <span aria-hidden="true" className={`partner-group-unread ${indicator}`} />}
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
  const groups = useContext(GroupRows).filter(group => !group.hiddenHere);
  const pinned = pinnedPartner || groups.some(row => row.confirmedPin);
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
    {(list.collapsed || list.icons) && total > 0n && <button type="button" className="partner-group-total"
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
