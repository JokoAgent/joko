import { useEffect, useRef, useState } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { matchesTaskCreator, matchExplicitConversationSearchText, parseConversationSearchQuery,
  taskBackendIds, type ExtensionCatalogSnapshot, type ExtensionTaskPage } from "@joko/contracts";
import type { MobileHomeContentFilters, MobileHomeSearchSort, MobileHomeStatusFilter } from "./home-navigation";
import { MobileExtensionMainView } from "./MobileExtensionMainView";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { mobileExtensionKey, mobileExtensionTaskPageReady, projectMobileExtension, type MobileExtension, type MobileExtensionTransport } from "./mobile-extensions";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { mobileRadius } from "./mobile-surface-style";

interface PageRow {
  readonly page: ExtensionTaskPage;
  readonly extension: MobileExtension;
}

interface Options {
  readonly colors: MobilePartnersColors;
  readonly locale: MobileSupportedLocale;
  readonly transport?: MobileExtensionTransport | undefined;
  readonly catalog?: ExtensionCatalogSnapshot | undefined;
  readonly profileScope: string;
  readonly display: MobileHomeContentFilters;
  readonly status: MobileHomeStatusFilter;
  readonly search: string;
  readonly sort: MobileHomeSearchSort;
  readonly now: number;
}

function activity(page: ExtensionTaskPage): number {
  return page.updatedAt ? Number(page.updatedAt.seconds) * 1_000 + Math.floor(page.updatedAt.nanos / 1_000_000) : 0;
}

function matches({ page, extension }: PageRow, { display, now, status, profileScope, search }: Options) {
  if (status !== "all" && page.archived !== (status === "archived") || display.projectFilter !== "all"
    || taskBackendIds(display.backendId).length || !matchesTaskCreator(display.creators, profileScope)) return false;
  const source = display.taskSource;
  if (source === "ordinary" || source && source !== "plugins" && !source.some(item =>
    item.profileScope === profileScope && item.installationId === page.installationId)) return false;
  if (display.lastActivity !== "all" && activity(page) < now - Number.parseInt(display.lastActivity, 10) * 86_400_000) return false;
  if (!search) return true;
  const parsed = parseConversationSearchQuery(search);
  return [page.title, page.preview, extension.name].some(text => parsed.explicit
    ? parsed.terms.length > 0 && matchExplicitConversationSearchText(text, parsed) !== null
    : text.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
}

function pageState(page: ExtensionTaskPage, locale: MobileSupportedLocale) {
  return mobileMessage(locale, page.archived ? "home.state.archived" : page.phase === "running" ? "home.state.running"
    : page.phase === "needs-interaction" ? "home.state.waiting" : page.phase === "error" ? "home.state.error"
    : page.phase === "completed" ? "extension.pageCompleted" : "home.state.idle");
}

// Plugin pages have no Backend session or workspace. Keep their owner and revision outside the session navigation stack.
export function useMobileExtensionTaskPages(options: Options) {
  const { colors, locale, transport, catalog } = options;
  const authorized = new Map<string, MobileExtension>();
  if (transport?.listTaskPages && transport.updateTaskPage && transport.openTaskPage) {
    for (const entry of catalog?.entries ?? []) {
      if (!entry.hostUi?.supportsTaskPages || !entry.enabled) continue;
      try {
        const extension = projectMobileExtension(entry);
        authorized.set(extension.extensionId, extension);
      } catch { /* An incomplete snapshot grants no access. */ }
    }
  }
  const scope = authorized.size ? JSON.stringify([options.profileScope, transport!.ownerKey,
    [...authorized.values()].map(item => [mobileExtensionKey(item), item.permissions.map(permission =>
      [permission.permissionId, permission.granted])])]) : undefined;
  const [snapshot, setSnapshot] = useState<{ scope: string; pages: readonly ExtensionTaskPage[] }>();
  const [opened, setOpened] = useState<{ scope: string; page: ExtensionTaskPage }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef<{ scope: string; write?: AbortController; read?: AbortController; refresh: () => void } | undefined>(undefined);
  useEffect(() => {
    setOpened(undefined); setSnapshot(undefined); setFailed(false); setBusy(false);
    if (!scope || !transport?.listTaskPages) return;
    const list = transport.listTaskPages;
    const owner: NonNullable<typeof active.current> = { scope, refresh() {
      if (active.current !== owner || owner.write || owner.read) return;
      const read = new AbortController();
      owner.read = read;
      void list(read.signal).then(pages => {
        if (read.signal.aborted) return;
        setSnapshot({ scope, pages });
        setOpened(current => current && pages.some(page => !page.archived && page.pageId === current.page.pageId
          && page.installationId === current.page.installationId && page.extensionRevision?.value === current.page.extensionRevision?.value)
          ? current : undefined);
      }).catch(() => {
        if (!read.signal.aborted) { setOpened(undefined); setSnapshot(undefined); setFailed(true); }
      }).finally(() => { if (owner.read === read) delete owner.read; });
    } };
    active.current = owner;
    owner.refresh();
    const timer = setInterval(owner.refresh, 8_000);
    return () => {
      active.current = undefined;
      clearInterval(timer);
      owner.read?.abort(); owner.write?.abort();
    };
  }, [scope]);
  const rows: PageRow[] = scope && snapshot?.scope === scope ? snapshot.pages.flatMap(page => {
    const extension = authorized.get(page.extensionId);
    return mobileExtensionTaskPageReady(extension, page) ? [{ page, extension }] : [];
  }) : [];
  const visible = rows.filter(row => matches(row, options));
  if (options.search && options.sort === "activityAsc") visible.sort((a, b) => activity(a.page) - activity(b.page));
  const selected = scope && opened?.scope === scope && rows.find(row => row.page.pageId === opened.page.pageId
    && !row.page.archived && row.page.installationId === opened.page.installationId);
  const current = useRef({ rows, selected, opened });
  current.current = { rows, selected, opened };
  const update = (row: PageRow, change: "markRead" | boolean) => {
    const owner = active.current;
    if (!owner || owner.scope !== scope || owner.write || !transport?.updateTaskPage
      || !current.current.rows.includes(row) || change === "markRead" && (current.current.selected !== row
        || current.current.opened !== opened || !row.page.unread || row.page.pageRevision?.value !== opened?.page.pageRevision?.value)) return;
    const write = new AbortController();
    owner.write = write;
    owner.read?.abort(); delete owner.read;
    setBusy(true); setFailed(false);
    void transport.updateTaskPage(row.extension, row.page, change, write.signal).then(result => {
      if (write.signal.aborted) return;
      setSnapshot(previous => previous?.scope === scope ? { scope, pages: previous.pages.map(page =>
        page.pageId === result.pageId ? result : page) } : previous);
      if (change === true) setOpened(undefined);
    }).catch(() => {
      if (!write.signal.aborted) { setFailed(true); setOpened(undefined); }
    }).finally(() => {
      if (write.signal.aborted) return;
      delete owner.write;
      setBusy(false);
      owner.refresh();
    });
  };
  return {
    plugins: rows.flatMap(({ page, extension }) => page.installationId ? [[page.installationId, extension.name] as const] : []),
    header: scope && (visible.length || failed) ? <View style={styles.group}>
      <Text style={[styles.label, { color: colors.muted }]}>{mobileMessage(locale, "extension.taskPages")}</Text>
      {failed && <Pressable accessibilityRole="button" onPress={() => { setFailed(false); active.current?.refresh(); }}>
        <Text style={[styles.action, { color: colors.negative }]}>{mobileMessage(locale, "extension.pageChanged")}</Text>
      </Pressable>}
      {visible.map(row => {
        const { page, extension } = row;
        return <View key={page.pageId} style={[styles.row, { borderColor: colors.border, backgroundColor: colors.surface }]}>
          <Pressable accessibilityRole="button" disabled={busy || page.archived} accessibilityHint={page.hoverText}
            style={styles.grow} onPress={() => {
              if (!page.archived && active.current?.scope === scope && !active.current.write && current.current.rows.includes(row))
                setOpened({ scope, page });
            }}>
            <Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>{page.title}</Text>
            <Text style={[styles.label, { color: colors.muted }]} numberOfLines={1}>{extension.name} · {pageState(page, locale)}
              {page.unread && <Text style={{ color: colors.accent }}> · {mobileMessage(locale, "extension.pageUnread")}</Text>}</Text>
            {!!page.preview && <Text style={{ color: colors.muted }} numberOfLines={2}>{page.preview}</Text>}
          </Pressable>
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => update(row, !page.archived)} style={styles.action}>
            <Text style={{ color: colors.accent }}>{mobileMessage(locale, page.archived ? "common.restore" : "common.archive")}</Text>
          </Pressable>
        </View>;
      })}
    </View> : null,
    modal: selected && transport ? <Modal visible onRequestClose={() => setOpened(undefined)}>
      <MobileExtensionMainView key={scope + selected.page.pageId} colors={colors} locale={locale} transport={transport}
        extension={selected.extension} taskPage={selected.page} onBack={() => setOpened(undefined)}
        onPageLoaded={() => update(selected, "markRead")} />
    </Modal> : null
  };
}

const styles = StyleSheet.create({
  group: { gap: 8, marginBottom: 8 },
  row: { flexDirection: "row", alignItems: "center", borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control },
  grow: { flex: 1, gap: 3, padding: 12 },
  title: { fontSize: 16, fontWeight: "600" },
  label: { fontSize: 13, fontWeight: "500" },
  action: { padding: 12, minHeight: 44, justifyContent: "center" }
});
