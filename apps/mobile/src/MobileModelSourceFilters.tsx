import { Pressable, ScrollView, StyleSheet, Text } from "react-native";
import { ModelSourceKind } from "@joko/contracts";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { mobileModelSpeedChoices } from "./MobileModelSpeedControl";
import { resolveMobileModelSpeed, type MobileModelControlSelection, type MobileModelRoute, type MobileRuntimeControls } from "./mobile-runtime-controls";
import { mobileAccentInk, mobileRadius } from "./mobile-surface-style";

/** A saved configuration can outlive a catalog or permission change. Describe
 * only explicit options the picker can still use, not a fallback as saved. */
export function mobileModelFavoriteLabel(route: MobileModelRoute, favorite: MobileModelControlSelection,
  locale: MobileSupportedLocale, controls?: Pick<MobileRuntimeControls, "canSetEffort" | "canSetFastMode">): string {
  const effort = (route.canSetEffort ?? controls?.canSetEffort) && favorite.effortId
    ? route.efforts.find(item => item.id === favorite.effortId) : undefined;
  const effortLabel = effort && route.efforts.some(item => item.id !== effort.id && item.label === effort.label)
    ? `${effort.label} (${effort.id})` : effort?.label;
  const speed = resolveMobileModelSpeed(route, favorite.fastMode, route.canSetFastMode ?? controls?.canSetFastMode ?? false);
  return [
    effortLabel && mobileMessage(locale, "controls.effortValue", { effort: effortLabel }),
    speed && mobileModelSpeedChoices(locale, route.supportsFastMode, route.supportsUltrafastMode).find(item => item.value === speed)?.label
  ].filter(Boolean).join(" · ");
}

function sourceKey(route: MobileModelRoute): string {
  return JSON.stringify([route.backendId, route.providerId, route.source?.kind, route.source?.nodeId]);
}

/** A filter only narrows routes already granted to this picker. Keep it upstream
 * of subscription folding so an explicit device can reveal its own copy. */
export function mobileModelSourceFilter(models: readonly MobileModelRoute[], source: string,
  query: string, hasFavorites: boolean, locale: MobileSupportedLocale) {
  const sources = new Map<string, string>();
  const devices = new Map<string, string[]>();
  const local: string[] = [];
  const counts = new Map<string, number>();
  for (const model of models) {
    const key = sourceKey(model);
    if (sources.has(key)) continue;
    const meta = model.source;
    const nodeId = meta?.nodeId;
    const label = [
      meta?.kind === ModelSourceKind.SHARE && mobileMessage(locale, "controls.sharedModelSource"),
      meta?.nodeName || model.backendName,
      meta?.displayName || model.providerName || model.providerId,
      meta?.groupMemberCount && `×${meta.groupMemberCount}`
    ].filter(Boolean).join(" · ");
    const count = (counts.get(label) ?? 0) + 1;
    counts.set(label, count);
    sources.set(key, count === 1 ? label : `${label} (${count})`);
    if (nodeId) {
      const group = devices.get(nodeId) ?? [];
      group.push(key);
      devices.set(nodeId, group);
    } else local.push(key);
  }

  const options = [{ key: "all", label: mobileMessage(locale, "controls.allModelSources") }];
  if (hasFavorites) options.push({ key: "favorites", label: mobileMessage(locale, "controls.favorites") });
  if (sources.size > 1) {
    for (const key of [...local, ...Array.from(devices.values()).flat()]) options.push({ key, label: sources.get(key)! });
  }
  // Searching spans all sources. Clearing it restores the prior selection;
  // tapping a provider while searching exits search at that exact provider.
  const selected = !query.trim() && options.some(item => item.key === source) ? source : "all";
  const favoritesOnly = selected === "favorites";
  return { options, selected, favoritesOnly,
    includes: (route: MobileModelRoute) => selected === "all" || favoritesOnly || sourceKey(route) === selected };
}

export function MobileModelSourceFilters({ filter, disabled, colors, locale, onSelect }: {
  readonly filter: ReturnType<typeof mobileModelSourceFilter>;
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onSelect: (key: string) => void;
}) {
  if (filter.options.length < 2) return null;
  return <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false}
    style={styles.rail} contentContainerStyle={styles.items}>
    {filter.options.map(({ key, label }) => {
      const selected = key === filter.selected;
      return <Pressable key={key} accessibilityRole="button" disabled={disabled}
        accessibilityLabel={mobileMessage(locale, "controls.filterModelSource", { name: label })}
        accessibilityState={{ selected, disabled }} onPress={() => onSelect(key)}
        style={[styles.item, { borderColor: selected ? colors.accent : colors.border,
          backgroundColor: selected ? colors.accent : colors.background }]}>
        <Text numberOfLines={2} style={{ color: selected ? mobileAccentInk : colors.ink }}>{label}</Text>
      </Pressable>;
    })}
  </ScrollView>;
}

const styles = StyleSheet.create({
  rail: { flexGrow: 0 },
  items: { gap: 8 },
  item: { minHeight: 44, minWidth: 44, maxWidth: 256, paddingHorizontal: 12, paddingVertical: 8,
    alignItems: "center", justifyContent: "center", borderWidth: 1, borderRadius: mobileRadius.control }
});
