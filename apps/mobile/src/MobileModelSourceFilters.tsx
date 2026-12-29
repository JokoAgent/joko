import { useMemo } from "react";
import { Pressable, ScrollView, StyleSheet, Text } from "react-native";
import { ModelSourceKind } from "@joko/contracts";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { mobileModelBrand } from "./mobile-model-brand";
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

export interface MobileModelSourceSelection {
  readonly key: string;
  readonly brands?: ReadonlyMap<string, string>;
}

/** A filter only narrows routes already granted to this picker. Keep it upstream
 * of subscription folding so an explicit device can reveal its own copy. */
export function useMobileModelSourceFilter(models: readonly MobileModelRoute[], source: MobileModelSourceSelection,
  query: string, hasFavorites: boolean, locale: MobileSupportedLocale) {
  const searching = query.trim().length > 0;
  return useMemo(() => modelSourceFilter(models, source, searching, hasFavorites, locale),
    [models, source, searching, hasFavorites, locale]);
}

function modelSourceFilter(models: readonly MobileModelRoute[], source: MobileModelSourceSelection,
  searching: boolean, hasFavorites: boolean, locale: MobileSupportedLocale) {
  const sources = new Map<string, string>();
  const devices = new Map<string, string[]>();
  const local: string[] = [];
  const counts = new Map<string, number>();
  const brands = new Map<string, Map<string, string>>();
  const brandByRoute = new Map<MobileModelRoute, string>();
  for (const model of models) {
    const key = sourceKey(model);
    const meta = model.source;
    if (!meta || meta.kind === ModelSourceKind.LOCAL) {
      const brand = mobileModelBrand(model.modelId);
      if (brand) {
        const options = brands.get(key) ?? new Map<string, string>();
        const id = "brand/" + brand.toLowerCase();
        if (!options.has(id)) options.set(id, brand);
        brands.set(key, options);
        brandByRoute.set(model, id);
      }
    }
    if (sources.has(key)) continue;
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
  if (sources.size > 1 || Array.from(brands.values()).some(items => items.size >= 3)) {
    for (const key of [...local, ...Array.from(devices.values()).flat()]) options.push({ key, label: sources.get(key)! });
  }
  // Searching spans all sources. Clearing it restores the prior selection;
  // tapping a provider while searching exits search at that exact provider.
  const selected = !searching && options.some(item => item.key === source.key) ? source.key : "all";
  const favoritesOnly = selected === "favorites";
  const choices = brands.get(selected);
  const brandOptions = choices && choices.size >= 3
    ? [{ key: "all", label: mobileMessage(locale, "controls.allModelBrands") },
      ...Array.from(choices, ([key, label]) => ({ key, label }))] : [];
  const brand = brandOptions.find(item => item.key === source.brands?.get(selected))?.key ?? "all";
  return { source, options, selected, favoritesOnly, brandOptions, brand,
    includes: (route: MobileModelRoute) => selected === "all" || favoritesOnly
      || sourceKey(route) === selected && (brand === "all" || brandByRoute.get(route) === brand) };
}

export function MobileModelSourceFilters({ filter, disabled, colors, locale, onSelect }: {
  readonly filter: ReturnType<typeof modelSourceFilter>;
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onSelect: (selection: MobileModelSourceSelection) => void;
}) {
  if (filter.options.length < 2) return null;
  const rail = (brand: boolean) => <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false}
    style={styles.rail} contentContainerStyle={styles.items}>
    {(brand ? filter.brandOptions : filter.options).map(({ key, label }) => {
      const selected = key === (brand ? filter.brand : filter.selected);
      return <Pressable key={key} accessibilityRole="button" disabled={disabled}
        accessibilityLabel={mobileMessage(locale, brand ? "controls.filterModelBrand" : "controls.filterModelSource", { name: label })}
        accessibilityState={{ selected, disabled }} onPress={() => onSelect(brand
          ? { key: filter.selected, brands: new Map(filter.source.brands).set(filter.selected, key) }
          : { ...filter.source, key })}
        style={[styles.item, { borderColor: selected ? colors.accent : colors.border,
          backgroundColor: selected ? colors.accent : colors.background }]}>
        <Text numberOfLines={2} style={{ color: selected ? mobileAccentInk : colors.ink }}>{label}</Text>
      </Pressable>;
    })}
  </ScrollView>;
  return <>{rail(false)}{filter.brandOptions.length > 0 && rail(true)}</>;
}

const styles = StyleSheet.create({
  rail: { flexGrow: 0 },
  items: { gap: 8 },
  item: { minHeight: 44, minWidth: 44, maxWidth: 256, paddingHorizontal: 12, paddingVertical: 8,
    alignItems: "center", justifyContent: "center", borderWidth: 1, borderRadius: mobileRadius.control }
});
