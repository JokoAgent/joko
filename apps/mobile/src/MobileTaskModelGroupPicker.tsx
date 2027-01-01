import { currentSubscriptionQuotas } from "@joko/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { mobileMessage } from "./mobile-messages";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobileGroupCatalogTransport, MobileTaskModelGroupCatalog, MobileTaskModelGroupChoice } from "./mobile-task-model-groups";
import { mobileRadius } from "./mobile-surface-style";
import { MobileFavoriteModelRow } from "./MobileFavoriteModelRow";

export interface MobileTaskGroupSelection {
  catalog?: MobileTaskModelGroupCatalog;
  transport?: MobileGroupCatalogTransport;
  disclosure?: ReturnType<typeof useNewTaskGroupDisclosure>;
  value?: string;
  onSelect(choice: MobileTaskModelGroupChoice | undefined): void;
}

// Keep only the form disclosure across a reconnect. The picker still retires
// its catalog, menu callbacks and save token on every transport change.
export function useNewTaskGroupDisclosure(authority: string | undefined, generation: bigint | undefined, connecting: boolean) {
  const [expanded, setExpanded] = useState<string>();
  const scope = authority && generation !== undefined ? JSON.stringify([authority, String(generation)]) : undefined;
  useLayoutEffect(() => {
    if (!connecting && expanded && expanded !== scope) setExpanded(undefined);
  }, [scope, expanded, connecting]);
  return { open: scope !== undefined && expanded === scope, setOpen: (open: boolean) => setExpanded(open ? scope : undefined) };
}

interface PickerProps {
  disabled: boolean;
  colors: { ink: string; border: string; surface: string; brandBackground: string };
  locale: MobileSupportedLocale;
}

export function MobileTaskModelGroupPicker(props: MobileTaskGroupSelection & PickerProps) {
  return useMobileTaskGroupPicker(props, props).control;
}

/** One owner and one catalog for the group chooser, model search and favorites. */
export function useMobileTaskGroupPicker(selection: MobileTaskGroupSelection | undefined, { colors, locale, disabled }: PickerProps) {
  const { catalog, transport, value } = selection ?? {};
  const [localOpen, setLocalOpen] = useState(false);
  const open = selection?.disclosure?.open ?? localOpen;
  const setOpen = selection?.disclosure?.setOpen ?? setLocalOpen;
  const [loaded, setLoaded] = useState<{ key: string; catalog?: MobileTaskModelGroupCatalog }>();
  const key = transport?.ownerKey;
  const [saving, setSaving] = useState(false), [failed, setFailed] = useState(false);
  const request = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    setLocalOpen(false);
    setLoaded(undefined);
    setSaving(false);
    setFailed(false);
    return () => { request.current = undefined; };
  }, [key]);
  useEffect(() => {
    if (!transport) return;
    const controller = new AbortController();
    void transport.list(controller.signal).then(result => {
      if (!controller.signal.aborted) setLoaded({ key: transport.ownerKey, catalog: result });
    }).catch(() => { if (!controller.signal.aborted) setLoaded(undefined); });
    return () => controller.abort();
  }, [key]);
  const current = catalog ?? (key && loaded?.key === key ? loaded.catalog : undefined);
  const [, refresh] = useState(0);
  const { values: quotaLabels, expires } = currentSubscriptionQuotas(current?.quotas ?? [], locale, Date.now());
  useEffect(() => {
    if (!Number.isFinite(expires)) return;
    const turn = setTimeout(() => refresh(value => value + 1), Math.max(0, expires - Date.now()));
    return () => clearTimeout(turn);
  }, [expires]);
  const favorites = transport?.favorites;
  const saved = new Set(favorites?.ids);
  const inactive = disabled || saving;
  const groups = current?.groups ?? [];
  const toggle = async (choice: MobileTaskModelGroupChoice) => {
    if (!favorites || inactive || request.current) return;
    const token = Symbol();
    request.current = token;
    setFailed(false);
    setSaving(true);
    try {
      const confirmed = await favorites.save(choice, !saved.has(choice.groupId));
      if (request.current === token && !confirmed) setFailed(true);
    } catch {
      if (request.current === token) setFailed(true);
    } finally {
      if (request.current === token) {
        request.current = undefined;
        setSaving(false);
      }
    }
  };
  const title = mobileMessage(locale, "models.group"), exact = mobileMessage(locale, "models.exact");
  const press = (label: string, action: () => void, selected = false) => <Pressable accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ disabled: inactive, selected }} disabled={inactive} onPress={action}
    style={[styles.choice, { borderColor: colors.border, backgroundColor: selected ? colors.brandBackground : colors.surface }]}>
    <Text style={{ color: colors.ink }}>{label}</Text>
  </Pressable>;
  const ordered = [...groups.filter(group => saved.has(group.id)), ...groups.filter(group => !saved.has(group.id))];
  const rows = (items: typeof groups) => current && items.map(group => {
    const choice = { groupId: group.id, revision: current.revision };
    const quota = quotaLabels.get(group.id);
    const selected = group.id === value, favorite = saved.has(group.id);
    const menu = favorites && { saved: favorite, identity: JSON.stringify([key, group.id, current.revision, String(favorites.revision)]),
      toggle: () => { void toggle(choice); } };
    return <View style={styles.row} key={group.id}>
      <MobileFavoriteModelRow menu={menu} locale={locale} accessibilityRole="button" accessibilityLabel={[group.name, quota].filter(Boolean).join(" · ")}
        accessibilityState={{ selected, disabled: inactive }} disabled={inactive}
        style={[styles.choice, styles.flex, { borderColor: colors.border, backgroundColor: selected ? colors.brandBackground : colors.surface }]}
        onPress={() => { setOpen(false); selection?.onSelect(choice); }}>
        <Text style={{ color: colors.ink }}>{group.name}</Text>
        {quota && <Text style={{ color: colors.ink }}>{quota}</Text>}
      </MobileFavoriteModelRow>
      {menu && <Pressable accessibilityRole="button" accessibilityState={{ disabled: inactive, selected: favorite }} disabled={inactive}
        accessibilityLabel={mobileMessage(locale, favorite ? "controls.removeFavorite" : "controls.addFavorite") + " · " + group.name}
        onPress={menu.toggle} style={[styles.choice, styles.star, { borderColor: colors.border, backgroundColor: favorite ? colors.brandBackground : colors.surface }]}>
        <Text style={{ color: colors.ink }}>{favorite ? "★" : "☆"}</Text>
      </Pressable>}
    </View>;
  });
  const failure = failed && <Text accessibilityRole="alert" style={{ color: colors.ink }}>{mobileMessage(locale, "controls.changeError")}</Text>;
  const control = !value && !groups.length ? null : <View style={styles.group}>
    {press(title + " · " + (groups.find(group => group.id === value)?.name ?? value ?? exact), () => setOpen(!open))}
    {open && <View style={styles.group}>
      {press(exact, () => { setOpen(false); selection?.onSelect(undefined); }, !value)}
      {failure}
      {rows(ordered)}
    </View>}
  </View>;
  return {
    control,
    collapse: () => setOpen(false),
    hasFavorites: groups.some(group => saved.has(group.id)),
    results(query: string, source: string) {
      if (open || (source !== "all" && source !== "favorites")) return null;
      const needle = query.trim().toLocaleLowerCase();
      const matches = ordered.filter(group => needle
        ? [group.name, quotaLabels.get(group.id)].filter(Boolean).join(" ").toLocaleLowerCase().includes(needle)
        : saved.has(group.id));
      if (!matches.length) return null;
      return <View style={styles.group}>
        <Text style={{ color: colors.ink }}>{title}</Text>
        {failure}
        {rows(matches)}
      </View>;
    }
  };
}

const styles = StyleSheet.create({ group: { gap: 5 }, row: { flexDirection: "row", gap: 6 }, flex: { flex: 1 },
  star: { minWidth: 44, alignItems: "center" },
  choice: { padding: 9, minHeight: 44, justifyContent: "center", borderWidth: 1, borderRadius: mobileRadius.control } });
