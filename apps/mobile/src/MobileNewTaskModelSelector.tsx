import { useEffect, useState } from "react";
import { Keyboard, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { ModelSourceKind, decodeModelSpeed, foldDuplicateSubscriptionModels, type Snapshot } from "@joko/contracts";
import { defaultMobileModelEffort, resolveMobileModelSpeed } from "./mobile-runtime-controls";
import { MobileModelSpeedControl } from "./MobileModelSpeedControl";
import { MobileFavoriteModelRow } from "./MobileFavoriteModelRow";
import { useMobileTaskGroupPicker, type MobileTaskGroupSelection } from "./MobileTaskModelGroupPicker";
import { MobileModelSourceFilters, mobileModelFavoriteLabel, useMobileModelSourceFilter, type MobileModelSourceSelection } from "./MobileModelSourceFilters";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import type { MobileModelRoute } from "./mobile-runtime-controls";
import type { MobileNewTaskSourceSelection } from "./mobile-new-task-model-memory";
import { useMobileAccountUsage } from "./use-mobile-account-usage";
import { mobileUsageProviderKey, mobileAccountResetControls, type MobileProviderUsageTransport } from "./mobile-account-usage";
import { MobileAccountUsageSummary, MobileModelAccountQuota, mobileModelAccountQuota } from "./MobileAccountUsageSummary";
import { mobileRadius } from "./mobile-surface-style";

/** The new-task entry consumes the same authoritative source routes as the
 * task picker, while its selected configuration stays a draft until send. */
export function MobileNewTaskModelSelector({ models, value, favorites, group, colors, locale, disabled, onSelect, onFavorite, providerUsageTransport }: {
  readonly models: readonly MobileModelRoute[];
  readonly group?: MobileTaskGroupSelection;
  readonly value?: MobileNewTaskSourceSelection;
  readonly favorites: NonNullable<Snapshot["settings"]>["modelFavorites"];
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly disabled: boolean;
  readonly onSelect: (selection: MobileNewTaskSourceSelection) => Promise<void>;
  readonly onFavorite?: (selection: MobileNewTaskSourceSelection, expectedRevision: bigint, removeId?: string) => Promise<void>;
  readonly providerUsageTransport?: MobileProviderUsageTransport;
}) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState("");
  const [source, setSource] = useState<MobileModelSourceSelection>({ key: "all" });
  const accountUsage = useMobileAccountUsage(providerUsageTransport, open, models.map(model => model.providerId));
  const [choice, setChoice] = useState<MobileNewTaskSourceSelection>(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const route = models.find(model => model.backendId === choice?.backendId && model.providerId === choice.providerId && model.modelId === choice.modelId);
  const selected = models.find(model => model.backendId === value?.backendId && model.providerId === value.providerId && model.modelId === value.modelId);
  useEffect(() => { setChoice(undefined); setQuery(""); setSource({ key: "all" }); setError(""); setBusy(false); }, [value?.backendId]);
  useEffect(() => {
    if (open && Platform.OS === "ios") {
      Keyboard.dismiss();
      return () => Keyboard.dismiss();
    }
    return undefined;
  }, [open]);
  const label = (model: MobileModelRoute) => model.source
    ? [model.source.displayName, model.source.nodeName, model.source.nativeAdapterKind,
      model.source.groupMemberCount ? `×${model.source.groupMemberCount}` : undefined].filter(Boolean).join(" · ")
    : [model.backendName, model.providerName].filter(Boolean).join(" · ");
  const quotaFor = (model: MobileModelRoute) => mobileModelAccountQuota(accountUsage.snapshots[mobileUsageProviderKey(model)], model,
    accountUsage.now, locale, accountUsage.failed);
  const configurationFor = (model: MobileModelRoute, saved?: MobileNewTaskSourceSelection): MobileNewTaskSourceSelection => {
    const configuration = saved ?? (value?.backendId === model.backendId && value.providerId === model.providerId && value.modelId === model.modelId ? value : undefined);
    const configuredEffort = model.efforts.some(effort => effort.id === configuration?.effortId) ? configuration?.effortId : undefined;
    const effort = model.canSetEffort ? configuredEffort ?? defaultMobileModelEffort(model) : undefined;
    return { backendId: model.backendId, providerId: model.providerId, modelId: model.modelId,
      ...(effort ? { effortId: effort } : {}), fastMode: resolveMobileModelSpeed(model, configuration?.fastMode, model.canSetFastMode === true) };
  };
  const choose = (model: MobileModelRoute, saved?: MobileNewTaskSourceSelection): void => {
    if (Platform.OS === "ios") Keyboard.dismiss();
    setError("");
    setChoice(configurationFor(model, saved));
  };
  const run = async (action: (value: MobileNewTaskSourceSelection) => Promise<void>, close: boolean, selected = choice): Promise<void> => {
    if (!selected || busy || disabled) return; setBusy(true); setError("");
    try { await action(selected); if (close) setOpen(false); }
    catch (cause) { setError(cause instanceof Error ? cause.message : mobileMessage(locale, "controls.changeError")); }
    finally { setBusy(false); }
  };
  const needle = query.trim().toLocaleLowerCase();
  const availableFavorites = favorites?.favorites.flatMap(favorite => {
    const model = favorite.selection?.model;
    const entry = models.find(route => route.backendId === favorite.backendId && route.providerId === model?.providerId && route.modelId === model?.modelId);
    return entry && model && entry.source?.kind !== ModelSourceKind.SHARE ? [{ entry, favorite, selection: { backendId: favorite.backendId, providerId: model.providerId, modelId: model.modelId,
      ...(favorite.selection?.effortId ? { effortId: favorite.selection.effortId } : {}), fastMode: decodeModelSpeed(favorite.selection ?? {}) } }] : [];
  }) ?? [];
  const groups = useMobileTaskGroupPicker(group && { ...group, onSelect: choice => {
    group.onSelect(choice);
    setOpen(false);
    setQuery("");
    setChoice(undefined);
  } }, { colors, locale, disabled: busy || disabled });
  const filter = useMobileModelSourceFilter(models, source, query, availableFavorites.length > 0 || groups.hasFavorites, locale);
  const groupResults = groups.results(query, filter.selected);
  const matching = models.filter(model => filter.includes(model) && (!needle
    || [model.displayName, model.modelId, label(model)].some(part => part.toLocaleLowerCase().includes(needle))));
  const saved = availableFavorites.filter(({ entry }) => matching.includes(entry));
  const menu = (model: MobileModelRoute, configuration: MobileNewTaskSourceSelection, favoriteId?: string) => {
    const revision = favorites?.revision?.value;
    if (!onFavorite || revision === undefined || model.source?.kind === ModelSourceKind.SHARE || model.source?.grouped) return;
    const current = favoriteId ?? availableFavorites.find(({ entry, selection }) => entry.key === model.key
      && selection.fastMode === configuration.fastMode && (selection.effortId ?? configurationFor(model, selection).effortId) === configuration.effortId)?.favorite.favoriteId;
    return { identity: JSON.stringify([String(revision), model.key, configuration, current]), saved: !!current,
      toggle: () => { void run(selected => onFavorite(selected, revision, current), false, configuration); } };
  };
  const activeFavorite = route && choice && menu(route, choice);
  return <View style={styles.stack}>
    {groups.control}
    <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "common.model")} accessibilityState={{ expanded: open, disabled }}
      disabled={disabled || busy} onPress={() => { groups.collapse(); setOpen(current => !current); }} style={[styles.row, { borderColor: colors.border }]}>
      <View><Text style={{ color: colors.ink }}>{selected?.displayName ?? mobileMessage(locale, "common.model")}</Text>
        {selected && <Text style={{ color: colors.muted }}>{label(selected)}</Text>}</View><Text style={{ color: colors.accent }}>{open ? "⌃" : "⌄"}</Text>
    </Pressable>
    {open && <View style={[styles.stack, styles.panel, { borderColor: colors.border, backgroundColor: colors.surface }]}>
      <TextInput accessibilityLabel={mobileMessage(locale, "controls.searchModelsLabel")} placeholder={mobileMessage(locale, "controls.searchModels")}
        value={query} onChangeText={text => { groups.collapse(); setQuery(text); }} editable={!busy && !disabled} placeholderTextColor={colors.muted}
        style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />
      <MobileModelSourceFilters filter={filter} disabled={busy || disabled} colors={colors} locale={locale}
        onSelect={selection => {
          groups.collapse();
          setSource(selection);
          setQuery("");
          setChoice(undefined);
          setError("");
        }} />
      <ScrollView key={JSON.stringify([filter.selected, filter.brand])} testID="new-task-model-results" style={styles.list} nestedScrollEnabled keyboardShouldPersistTaps="handled">
        {groupResults}
        {!!saved.length && <Text style={{ color: colors.muted }}>{mobileMessage(locale, "controls.favorites")}</Text>}
        {saved.map(({ entry, favorite, selection }) => {
          const quota = quotaFor(entry);
          const configuration = mobileModelFavoriteLabel(entry, selection, locale);
          return <MobileFavoriteModelRow key={favorite.favoriteId} locale={locale} menu={menu(entry, selection, favorite.favoriteId)}
            disabled={busy || disabled} accessibilityRole="button"
            accessibilityLabel={[entry.displayName, label(entry), mobileMessage(locale, "controls.savedFavorite"),
              configuration, quota?.weekly && quota.label].filter(Boolean).join(", ")}
            onPress={() => choose(entry, selection)} style={styles.model}><Text style={{ color: colors.ink }}>★ {entry.displayName}</Text>
            <Text style={{ color: colors.muted }}>{label(entry)}</Text>
            {!!configuration && <Text style={{ color: colors.muted }}>{configuration}</Text>}
            {quota?.weekly && <MobileModelAccountQuota quota={quota} colors={colors} />}
          </MobileFavoriteModelRow>;
        })}
        {!filter.favoritesOnly && foldDuplicateSubscriptionModels(matching, value).map(model => {
          const quota = quotaFor(model);
          return <MobileFavoriteModelRow key={model.key} locale={locale} menu={menu(model, configurationFor(model))}
            disabled={busy || disabled} accessibilityRole="radio"
            accessibilityState={{ selected: route?.key === model.key }}
            accessibilityLabel={[model.displayName, label(model), quota?.weekly && quota.label].filter(Boolean).join(", ")}
            onPress={() => choose(model)} style={styles.model}><Text style={{ color: colors.ink }}>{model.displayName}</Text>
            <Text style={{ color: colors.muted }}>{label(model)}</Text>
            <MobileModelAccountQuota quota={quota} colors={colors} showLabel={quota?.weekly === true} />
          </MobileFavoriteModelRow>;
        })}
        {!groupResults && !(filter.favoritesOnly ? saved : matching).length && <Text style={{ color: colors.muted }}>{mobileMessage(locale, "controls.noModelMatch")}</Text>}
      </ScrollView>
      {route && choice && <>
        <Text style={{ color: colors.ink }}>{route.displayName}</Text>
        {providerUsageTransport?.providers.some(provider => provider.backendId === route.backendId && provider.providerId === route.providerId)
          && <MobileAccountUsageSummary capacity={route.source?.kind === ModelSourceKind.LOCAL ? "task" : undefined}
            snapshot={accountUsage.snapshots[mobileUsageProviderKey(route)]} modelId={route.modelId} providerName={route.providerName}
            reset={mobileAccountResetControls(providerUsageTransport, route.backendId, route.providerId, route.source?.kind)}
            loading={accountUsage.loading} failed={accountUsage.failed} now={accountUsage.now} colors={colors} locale={locale} />}
        {route.canSetEffort && <View style={styles.options}>{route.efforts.map(effort => <Pressable key={effort.id} disabled={busy || disabled}
          accessibilityRole="radio" accessibilityState={{ selected: choice.effortId === effort.id }} onPress={() => setChoice({ ...choice, effortId: effort.id })}
          style={[styles.option, { borderColor: choice.effortId === effort.id ? colors.accent : colors.border }]}><Text style={{ color: colors.ink }}>{effort.label}</Text></Pressable>)}</View>}
        {route.canSetFastMode && <MobileModelSpeedControl value={choice.fastMode} supportsFast={route.supportsFastMode} supportsUltrafast={route.supportsUltrafastMode}
          colors={colors} locale={locale} disabled={busy || disabled} onChange={fastMode => setChoice({ ...choice, fastMode })} />}
        <View style={styles.options}><Pressable disabled={busy || disabled} accessibilityRole="button" onPress={() => { void run(onSelect, true); }} style={[styles.option, { borderColor: colors.accent }]}>
          <Text style={{ color: colors.accent }}>{mobileMessage(locale, "controls.applyModel")}</Text></Pressable>
          {activeFavorite && <Pressable disabled={busy || disabled} accessibilityRole="button" onPress={activeFavorite.toggle} style={[styles.option, { borderColor: colors.border }]}>
            <Text style={{ color: colors.ink }}>{mobileMessage(locale, activeFavorite.saved ? "controls.removeFavorite" : "controls.addFavorite")}</Text></Pressable>}</View>
      </>}
      {!!error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{error}</Text>}
    </View>}
  </View>;
}
const styles = StyleSheet.create({ stack: { gap: 12 }, row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, padding: 12, borderWidth: 1, borderRadius: mobileRadius.panel },
  panel: { padding: 12, borderWidth: 1, borderRadius: mobileRadius.panel }, input: { padding: 10, borderWidth: 1, borderRadius: mobileRadius.control }, list: { maxHeight: 280 },
  model: { paddingVertical: 10, gap: 4 }, options: { flexDirection: "row", gap: 8, flexWrap: "wrap" }, option: { padding: 10, borderWidth: 1, borderRadius: mobileRadius.control } });
