import { currentSubscriptionQuotas } from "@joko/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { mobileMessage } from "./mobile-messages";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobileGroupCatalogTransport, MobileTaskModelGroupCatalog, MobileTaskModelGroupChoice } from "./mobile-task-model-groups";
import { mobileRadius } from "./mobile-surface-style";
import { MobileFavoriteModelRow } from "./MobileFavoriteModelRow";

export function MobileTaskModelGroupPicker({ catalog, transport, value, onSelect, colors, locale, disabled }: {
  catalog?: MobileTaskModelGroupCatalog; transport?: MobileGroupCatalogTransport; value?: string;
  onSelect(choice: MobileTaskModelGroupChoice | undefined): void; disabled: boolean;
  colors: { ink: string; border: string; surface: string; brandBackground: string }; locale: MobileSupportedLocale;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ key: string; catalog?: MobileTaskModelGroupCatalog }>();
  const key = transport?.ownerKey;
  const [saving, setSaving] = useState(false), [failed, setFailed] = useState(false);
  const request = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    setSaving(false);
    setFailed(false);
    return () => { request.current = undefined; };
  }, [key]);
  useEffect(() => {
    setOpen(false);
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
  if (!value && !current?.groups.length) return null;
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
  return <View style={styles.group}>
    {press(title + " · " + (current?.groups.find(group => group.id === value)?.name ?? value ?? exact), () => setOpen(!open))}
    {open && <View style={styles.group}>
      {press(exact, () => { setOpen(false); onSelect(undefined); }, !value)}
      {failed && <Text accessibilityRole="alert" style={{ color: colors.ink }}>{mobileMessage(locale, "controls.changeError")}</Text>}
      {current && [...groups.filter(group => saved.has(group.id)), ...groups.filter(group => !saved.has(group.id))].map(group => {
        const choice = { groupId: group.id, revision: current.revision };
        const quota = quotaLabels.get(group.id);
        const selected = group.id === value, favorite = saved.has(group.id);
        const menu = favorites && { saved: favorite, identity: JSON.stringify([key, group.id, current.revision, String(favorites.revision)]),
          toggle: () => { void toggle(choice); } };
        return <View style={styles.row} key={group.id}>
          <MobileFavoriteModelRow menu={menu} locale={locale} accessibilityRole="button" accessibilityLabel={[group.name, quota].filter(Boolean).join(" · ")}
            accessibilityState={{ selected, disabled: inactive }} disabled={inactive}
            style={[styles.choice, styles.flex, { borderColor: colors.border, backgroundColor: selected ? colors.brandBackground : colors.surface }]}
            onPress={() => { setOpen(false); onSelect(choice); }}>
            <Text style={{ color: colors.ink }}>{group.name}</Text>
            {quota && <Text style={{ color: colors.ink }}>{quota}</Text>}
          </MobileFavoriteModelRow>
          {menu && <Pressable accessibilityRole="button" accessibilityState={{ disabled: inactive, selected: favorite }} disabled={inactive}
            accessibilityLabel={mobileMessage(locale, favorite ? "controls.removeFavorite" : "controls.addFavorite") + " · " + group.name}
            onPress={menu.toggle} style={[styles.choice, styles.star, { borderColor: colors.border, backgroundColor: favorite ? colors.brandBackground : colors.surface }]}>
            <Text style={{ color: colors.ink }}>{favorite ? "★" : "☆"}</Text>
          </Pressable>}
        </View>;
      })}
    </View>}
  </View>;
}

const styles = StyleSheet.create({ group: { gap: 5 }, row: { flexDirection: "row", gap: 6 }, flex: { flex: 1 },
  star: { minWidth: 44, alignItems: "center" },
  choice: { padding: 9, minHeight: 44, justifyContent: "center", borderWidth: 1, borderRadius: mobileRadius.control } });
