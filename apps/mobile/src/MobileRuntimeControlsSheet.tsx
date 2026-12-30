import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MobileModelSpeedControl } from "./MobileModelSpeedControl";
import { MobileFavoriteModelRow } from "./MobileFavoriteModelRow";
import { MobileModelSourceFilters, mobileModelFavoriteLabel, useMobileModelSourceFilter, type MobileModelSourceSelection } from "./MobileModelSourceFilters";
import { defaultMobileModelEffort, mobileModelSupportsSpeed, resolveMobileModelSpeed } from "./mobile-runtime-controls";
import {
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { ModelSourceKind, PermissionMode, foldDuplicateSubscriptionModels, modelWindowWarning } from "@joko/contracts";
import { MobileKeyboardAvoidingView, useMobileKeyboardState } from "./MobileKeyboardAvoidingView";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileUsageProviderKey, mobileAccountResetControls, type MobileProviderUsageTransport } from "./mobile-account-usage";
import { MobileAccountUsageSummary, MobileModelAccountQuota, mobileModelAccountQuota } from "./MobileAccountUsageSummary";
import { useMobileAccountUsage } from "./use-mobile-account-usage";
import { mobileMessage } from "./mobile-messages";
import {
  assertMobileModelSelection,
  assertMobileModelFavoriteMutation,
  defaultMobileModelSelection,
  filterMobileModelRoutes,
  formatMobileTokenLimit,
  mobilePermissionModeDescription,
  mobilePermissionModeLabel,
  type MobileModelControlSelection,
  type MobileModelFavoriteConfiguration,
  type MobileModelFavoriteMutation,
  type MobileModelRoute,
  type MobileRuntimeControls
} from "./mobile-runtime-controls";

import { useMobileTaskGroupPicker, type MobileTaskGroupSelection } from "./MobileTaskModelGroupPicker";
import type { MobileGroupCatalogTransport, MobileTaskModelGroupChoice } from "./mobile-task-model-groups";
import { mobileAccentInk, mobileRadius } from "./mobile-surface-style";
import { MobileCautionStrip } from "./MobileCautionStrip";

type RuntimeControlsView =
  | { readonly kind: "root" }
  | { readonly kind: "model"; readonly routeKey: string; readonly favoriteId?: string }
  | { readonly kind: "permission" }
  | { readonly kind: "permission-confirm" };

export function MobileRuntimeControlsSheet({
  visible,
  controls,
  busy,
  colors,
  locale,
  onClose,
  onSetModel,
  modelGroups, onSetModelGroup, onWithdrawFailedModelSwitch,
  onMutateFavorite,
  newFavoriteId,
  onSetPermission,
  onSetPlanMode,
  onError,
  providerUsageTransport
}: {
  readonly visible: boolean;
  readonly controls?: MobileRuntimeControls;
  readonly busy: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onClose: () => void;
  readonly onSetModel: (authorityKey: string, selection: MobileModelControlSelection) => Promise<boolean>;
  readonly onMutateFavorite: (
    surfaceOwnerKey: string,
    expectedRevision: bigint,
    change: MobileModelFavoriteMutation
  ) => Promise<boolean>;
  readonly newFavoriteId: () => string;
  readonly onSetPermission: (authorityKey: string, mode: PermissionMode) => Promise<boolean>;
  readonly onSetPlanMode: (authorityKey: string, enabled: boolean) => Promise<boolean>;
  readonly onError: (message: string) => void;
  readonly providerUsageTransport?: MobileProviderUsageTransport;
  readonly modelGroups?: MobileGroupCatalogTransport;
  readonly onWithdrawFailedModelSwitch?: (authorityKey: string, generation: bigint, token: string) => Promise<boolean>;
  readonly onSetModelGroup?: (authorityKey: string, choice: MobileTaskModelGroupChoice) => Promise<boolean>;
}) {
  const [view, setView] = useState<RuntimeControlsView>({ kind: "root" });
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<MobileModelSourceSelection>({ key: "all" });
  const [selection, setSelection] = useState<MobileModelControlSelection>();
  const [settling, setSettling] = useState(false);
  const mountedRef = useRef(true);
  const surfaceEpoch = useRef(0);
  const scrollRef = useRef<ScrollView>(null);
  const rootScrollOffsetRef = useRef(0);
  const surfaceOwnerRef = useRef(controls?.surfaceOwnerKey);
  surfaceOwnerRef.current = controls?.surfaceOwnerKey;
  const keyboard = useMobileKeyboardState();
  const safeArea = useSafeAreaInsets();
  const routes = useMemo(
    () => filterMobileModelRoutes(controls?.models ?? [], query),
    [controls?.models, query]
  );
  const activeRoute = view.kind === "model"
    ? controls?.models.find((route) => route.key === view.routeKey)
    : undefined;
  const activeFavorite = view.kind === "model" && view.favoriteId !== undefined
    ? controls?.favorites.find((favorite) => favorite.favoriteId === view.favoriteId)
    : undefined;
  const disabled = !visible || busy || settling;
  const accountUsage = useMobileAccountUsage(providerUsageTransport, visible, controls?.models.map(route => route.providerId) ?? []);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useLayoutEffect(() => {
    surfaceEpoch.current++;
    if (visible && Platform.OS === "ios") Keyboard.dismiss();
    setView({ kind: "root" });
    setQuery("");
    setSource({ key: "all" });
    setSelection(undefined);
    setSettling(false);
    rootScrollOffsetRef.current = 0;
    return () => {
      surfaceEpoch.current++;
      if (visible && Platform.OS === "ios") Keyboard.dismiss();
    };
  }, [controls?.surfaceOwnerKey, visible]);

  useEffect(() => {
    if (view.kind === "model" && (activeRoute === undefined
      || view.favoriteId !== undefined && activeFavorite === undefined)) {
      setView({ kind: "root" });
      setSelection(undefined);
    }
  }, [activeFavorite, activeRoute, view]);

  useEffect(() => {
    if (view.kind !== "root") return;
    requestAnimationFrame(() => scrollRef.current?.scrollTo({ y: rootScrollOffsetRef.current, animated: false }));
  }, [view.kind]);

  if (!controls) return null;

  const failed = controls.failedModelSwitch;
  const back = (): void => {
    if (disabled) return;
    if (view.kind === "root") onClose();
    else {
      setView({ kind: "root" });
      setSelection(undefined);
    }
  };

  const openModel = (route: MobileModelRoute, favorite?: MobileModelFavoriteConfiguration): void => {
    if (disabled) return;
    if (Platform.OS === "ios") Keyboard.dismiss();
    setSelection(favorite === undefined
      ? defaultMobileModelSelection(controls, route)
      : favoriteModelSelection(controls, route, favorite));
    setView({ kind: "model", routeKey: route.key,
      ...(favorite === undefined ? {} : { favoriteId: favorite.favoriteId }) });
  };

  const settle = async (action: (authorityKey: string) => Promise<boolean>): Promise<void> => {
    if (disabled) return;
    const authorityKey = controls.authorityKey;
    const surfaceOwnerKey = controls.surfaceOwnerKey;
    const epoch = surfaceEpoch.current;
    setSettling(true);
    onError("");
    try {
      const completed = await action(authorityKey);
      if (completed && mountedRef.current && surfaceEpoch.current === epoch && surfaceOwnerRef.current === surfaceOwnerKey) onClose();
    } catch (error) {
      if (mountedRef.current && surfaceEpoch.current === epoch && surfaceOwnerRef.current === surfaceOwnerKey) onError(errorText(error, locale));
    } finally {
      if (mountedRef.current && surfaceEpoch.current === epoch) setSettling(false);
    }
  };

  const applyModel = (): void => {
    if (!selection) return;
    try {
      const validated = assertMobileModelSelection(controls, selection);
      void settle((authorityKey) => onSetModel(authorityKey, validated));
    } catch {
      onError(mobileMessage(locale, "controls.modelInvalid"));
    }
  };

  const mutateFavorite = (change: MobileModelFavoriteMutation): void => {
    if (disabled) return;
    let validated: MobileModelFavoriteMutation;
    try { validated = assertMobileModelFavoriteMutation(controls, change); }
    catch { onError(mobileMessage(locale, "controls.favoriteInvalid")); return; }
    const surfaceOwnerKey = controls.surfaceOwnerKey;
    const expectedRevision = controls.favoriteRevision;
    const epoch = surfaceEpoch.current;
    setSettling(true);
    onError("");
    void onMutateFavorite(surfaceOwnerKey, expectedRevision, validated).then((completed) => {
      if (!completed || !mountedRef.current || surfaceEpoch.current !== epoch || surfaceOwnerRef.current !== surfaceOwnerKey) return;
      setView({ kind: "root" });
      setSelection(undefined);
    }).catch((error) => {
      if (mountedRef.current && surfaceEpoch.current === epoch && surfaceOwnerRef.current === surfaceOwnerKey) onError(errorText(error, locale));
    }).finally(() => { if (mountedRef.current && surfaceEpoch.current === epoch) setSettling(false); });
  };

  const choosePermission = (mode: PermissionMode): void => {
    if (disabled || mode === controls.session.permissionMode) return;
    if (mode === PermissionMode.BYPASS_PERMISSIONS) {
      setView({ kind: "permission-confirm" });
      return;
    }
    void settle((authorityKey) => onSetPermission(authorityKey, mode));
  };

  const group: MobileTaskGroupSelection | undefined = visible && controls.canSwitchModel && modelGroups && onSetModelGroup ? {
    transport: modelGroups,
    value: controls.taskModelGroupId,
    onSelect(choice) {
      if (choice) void settle(key => onSetModelGroup(key, choice));
      else {
        const current = controls.models.find(route => route.backendId === controls.backend.backendId
          && route.providerId === controls.currentModel?.providerId && route.modelId === controls.currentModel?.modelId);
        if (current) openModel(current);
      }
    }
  } : undefined;
  const title = mobileMessage(locale, view.kind === "root" ? "controls.title"
    : view.kind === "model" ? "controls.modelOptions"
      : view.kind === "permission" ? "controls.permissionMode" : "controls.fullAccessQuestion");
  const subtitle = view.kind === "root" ? controls.backend.displayName || controls.backend.backendId
    : view.kind === "model" ? activeRoute?.providerName ?? mobileMessage(locale, "controls.currentModel")
      : mobileMessage(locale, view.kind === "permission" ? "controls.choosePolicy" : "controls.highImpact");

  return <Modal visible={visible} transparent animationType="slide" statusBarTranslucent onRequestClose={back}>
    <MobileKeyboardAvoidingView keyboard={keyboard} consumedBottomInset={safeArea.bottom}
      behavior={Platform.OS === "android" ? "height" : undefined} style={styles.modalRoot}>
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale,
        view.kind === "root" ? "controls.close" : "controls.back")}
        disabled={disabled} onPress={back} style={styles.backdrop} />
      <SafeAreaView accessibilityViewIsModal edges={["bottom", "left", "right"]}
        style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <View style={styles.header}>
          {view.kind !== "root" && <IconButton label={mobileMessage(locale, "common.back")} text="‹" disabled={disabled} colors={colors}
            onPress={() => { setView({ kind: "root" }); setSelection(undefined); }} />}
          <View style={styles.headerText}>
            <Text style={[styles.eyebrow, { color: colors.muted }]} numberOfLines={1}>{subtitle}</Text>
            <Text style={[styles.title, { color: colors.ink }]} numberOfLines={2}>{title}</Text>
          </View>
          <IconButton label={mobileMessage(locale, "controls.close")} text="×" disabled={disabled} colors={colors} onPress={onClose} />
        </View>
        <ScrollView ref={scrollRef} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}
          scrollEventThrottle={16} onScroll={(event) => {
            if (view.kind === "root") rootScrollOffsetRef.current = event.nativeEvent.contentOffset.y;
          }}>
          {visible && view.kind === "root" && controls.canSwitchModel && failed && onWithdrawFailedModelSwitch && <View style={styles.stack}>
            <Text accessibilityLiveRegion="polite" style={[styles.warning, { color: colors.negative }]}>{mobileMessage(locale, "controls.modelUsageUnknown")}</Text>
            <SheetButton label={mobileMessage(locale, "controls.keepCurrentModel")} disabled={disabled} colors={colors}
              onPress={() => void settle(key => onWithdrawFailedModelSwitch(key, failed.generation, failed.token))} />
          </View>}
          {view.kind === "root" && <RootControls controls={controls} routes={routes} query={query} group={group}
            source={source} onSource={selection => { setSource(selection); setQuery(""); }}
            providerUsageTransport={providerUsageTransport} accountUsage={accountUsage}
            newFavoriteId={newFavoriteId} onFavorite={mutateFavorite}
            disabled={disabled} colors={colors} locale={locale} onQuery={setQuery} onOpenModel={openModel}
            onOpenPermission={() => setView({ kind: "permission" })}
            onSetPlanMode={(enabled) => void settle((authorityKey) => onSetPlanMode(authorityKey, enabled))} />}
          {view.kind === "model" && activeRoute && selection && <ModelOptions route={activeRoute}
            controls={controls} selection={selection} favorite={activeFavorite} disabled={disabled} colors={colors} locale={locale}
            onSelection={setSelection} onApply={applyModel}
            onSaveFavorite={() => activeFavorite && mutateFavorite({ kind: "replace", item: {
              favoriteId: activeFavorite.favoriteId, backendId: activeFavorite.backendId, ...selection
            } })}
            onAddFavorite={() => mutateFavorite({ kind: "add", item: {
              favoriteId: newFavoriteId(), backendId: activeRoute.backendId, ...selection
            } })}
            onRemoveFavorite={favoriteId => mutateFavorite({ kind: "remove", favoriteId })} />}
          {view.kind === "model" && activeRoute && providerUsageTransport?.providers.some(provider => provider.backendId === activeRoute.backendId && provider.providerId === activeRoute.providerId)
            && <MobileAccountUsageSummary capacity={activeRoute.source?.kind === ModelSourceKind.LOCAL ? "task" : undefined}
              snapshot={accountUsage.snapshots[mobileUsageProviderKey(activeRoute)]}
              reset={mobileAccountResetControls(providerUsageTransport, activeRoute.backendId, activeRoute.providerId, activeRoute.source?.kind)}
              modelId={activeRoute.modelId} providerName={activeRoute.providerName} loading={accountUsage.loading} failed={accountUsage.failed}
              now={accountUsage.now} colors={colors} locale={locale} />}
          {view.kind === "permission" && <PermissionOptions controls={controls} disabled={disabled} locale={locale}
            colors={colors} onSelect={choosePermission} />}
          {view.kind === "permission-confirm" && <PermissionConfirmation disabled={disabled} colors={colors} locale={locale}
            onCancel={() => setView({ kind: "permission" })}
            onConfirm={() => void settle((authorityKey) => onSetPermission(authorityKey, PermissionMode.BYPASS_PERMISSIONS))} />}
        </ScrollView>
      </SafeAreaView>
    </MobileKeyboardAvoidingView>
  </Modal>;
}

function RootControls({ controls, routes, group, query, source, onSource, disabled, colors, locale, onQuery, onOpenModel, onOpenPermission, onSetPlanMode,
  providerUsageTransport, accountUsage, newFavoriteId, onFavorite }: {
  readonly newFavoriteId: () => string;
  readonly onFavorite: (change: MobileModelFavoriteMutation) => void;
  readonly controls: MobileRuntimeControls;
  readonly routes: readonly MobileModelRoute[];
  readonly group?: MobileTaskGroupSelection;
  readonly query: string;
  readonly source: MobileModelSourceSelection;
  readonly onSource: (selection: MobileModelSourceSelection) => void;
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onQuery: (query: string) => void;
  readonly onOpenModel: (route: MobileModelRoute, favorite?: MobileModelFavoriteConfiguration) => void;
  readonly onOpenPermission: () => void;
  readonly onSetPlanMode: (enabled: boolean) => void;
  readonly providerUsageTransport?: MobileProviderUsageTransport;
  readonly accountUsage: ReturnType<typeof useMobileAccountUsage>;
}) {
  const current = controls.currentModel;
  const configurableCurrent = current?.route !== undefined && current.selectable
    && (controls.canSetEffort || controls.canSetFastMode);
  const quotaFor = (route: MobileModelRoute) => mobileModelAccountQuota(accountUsage.snapshots[mobileUsageProviderKey(route)], route,
    accountUsage.now, locale, accountUsage.failed);
  const availableFavorites = controls.favorites.flatMap((favorite) => {
    const route = controls.models.find((candidate) => candidate.backendId === favorite.backendId && candidate.providerId === favorite.providerId
      && candidate.modelId === favorite.modelId);
    return route ? [{ favorite, route }] : [];
  });
  const groups = useMobileTaskGroupPicker(group, { colors, locale, disabled });
  const filter = useMobileModelSourceFilter(controls.models, source, query, availableFavorites.length > 0 || groups.hasFavorites, locale);
  const groupResults = groups.results(query, filter.selected);
  const filteredRoutes = routes.filter(filter.includes);
  const favoriteRows = availableFavorites.filter(({ route }) => filter.includes(route) && mobileModelRouteMatchesQuery(route, query));
  const menu = (route: MobileModelRoute, saved?: MobileModelFavoriteConfiguration) => {
    if (controls.favoritesAvailable === false || route.source?.kind === ModelSourceKind.SHARE || route.source?.grouped) return;
    const config = { ...defaultMobileModelSelection(controls, route), backendId: route.backendId };
    const current = saved ?? controls.favorites.find(item => matchesFavorite(controls, route, item, config));
    return { identity: JSON.stringify([controls.surfaceOwnerKey, controls.authorityKey, String(controls.favoriteRevision),
      route.key, config, current?.favoriteId]), saved: !!current, toggle: () => onFavorite(current
      ? { kind: "remove", favoriteId: current.favoriteId }
      : { kind: "add", item: { ...config, favoriteId: newFavoriteId() } }) };
  };
  let previousProvider = "";
  return <View style={styles.stack}>
    {groups.control}
    <SectionTitle label={mobileMessage(locale, "common.model")} colors={colors} />
    {controls.pendingModel && <View style={[styles.currentCard, { borderColor: colors.accent, backgroundColor: colors.background }]}>
      <Text style={[styles.rowLabel, { color: colors.ink }]}>{mobileMessage(locale, "controls.pendingModel")}: {controls.pendingModel.displayName}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{mobileModelSourceLabel(controls.pendingModel)} · {controls.pendingModel.effortId ?? ""}{controls.pendingModel.fastMode === "ultrafast" ? " · Ultrafast" : controls.pendingModel.fastMode ? " · Fast" : ""}</Text>
    </View>}
    {current ? <Pressable accessibilityRole={configurableCurrent ? "button" : undefined}
      accessibilityLabel={mobileMessage(locale, "controls.currentModelLabel", { name: current.displayName })}
      disabled={disabled || !configurableCurrent}
      onPress={() => current.route && onOpenModel(current.route)}
      style={[styles.currentCard, { borderColor: current.selectable ? colors.accent : colors.border,
        backgroundColor: colors.background }, disabled && styles.disabled]}>
      <View style={styles.flex}>
        <Text style={[styles.rowLabel, { color: colors.ink }]}>{current.displayName}</Text>
        <Text style={[styles.caption, { color: colors.muted }]}>{current.providerName} · {current.providerId}/{current.modelId}</Text>
        <Text style={[styles.caption, { color: colors.muted }]}>
          {current.effortId ? mobileMessage(locale, "controls.effortValue", { effort: current.effortId })
            : mobileMessage(locale, "controls.defaultEffort")}{current.fastMode === "ultrafast" ? " · Ultrafast" : current.fastMode ? mobileMessage(locale, "controls.fastSuffix") : ""}
        </Text>
        {!current.selectable && <Text style={[styles.warning, { color: colors.negative }]}>{mobileMessage(locale, "controls.routeUnavailable")}</Text>}
      </View>
      {configurableCurrent && <Text style={[styles.disclosure, { color: colors.accent }]}>{mobileMessage(locale, "common.options")}</Text>}
    </Pressable> : <Text style={[styles.body, { color: colors.muted }]}>{mobileMessage(locale, "controls.noCurrentRoute")}</Text>}

    {controls.canSwitchModel && <>
      <TextInput accessibilityLabel={mobileMessage(locale, "controls.searchModelsLabel")} value={query} editable={!disabled}
        onChangeText={text => { groups.collapse(); onQuery(text); }} placeholder={mobileMessage(locale, "controls.searchModels")} placeholderTextColor={colors.muted}
        style={[styles.search, { color: colors.ink, borderColor: colors.border, backgroundColor: colors.background }]} />
      <MobileModelSourceFilters filter={filter} colors={colors} locale={locale} disabled={disabled}
        onSelect={source => { groups.collapse(); onSource(source); }} />
      {groupResults}
      {favoriteRows.length > 0 && <>
        <Text style={[styles.providerHeading, { color: colors.muted }]}>{mobileMessage(locale, "controls.favorites")}</Text>
        {favoriteRows.map(({ favorite, route }) => {
          const selected = sameModelConfiguration(current ? { ...current, backendId: controls.backend.backendId } : undefined, favorite);
          const quota = quotaFor(route);
          const configuration = mobileModelFavoriteLabel(route, favorite, locale, controls);
          return <MobileFavoriteModelRow key={favorite.favoriteId} locale={locale} menu={menu(route, favorite)}
            accessibilityRole="radio" accessibilityState={{ selected, disabled }}
            disabled={disabled} accessibilityLabel={[route.displayName, route.source && mobileModelSourceLabel(route),
              mobileMessage(locale, "controls.savedFavorite"), configuration, quota?.weekly && quota.label].filter(Boolean).join(", ")}
            onPress={() => onOpenModel(route, favorite)}
            style={[styles.routeRow, { borderColor: selected ? colors.accent : colors.border }, disabled && styles.disabled]}>
            <View style={styles.flex}>
              <Text style={[styles.rowLabel, { color: colors.ink }]}>★ {route.displayName}</Text>
              {route.source && <Text style={[styles.caption, { color: colors.muted }]}>{mobileModelSourceLabel(route)}</Text>}
              {!!configuration && <Text style={[styles.caption, { color: colors.muted }]}>{configuration}</Text>}
              {quota?.weekly && <MobileModelAccountQuota quota={quota} colors={colors} />}
            </View>
            <Text style={[styles.disclosure, { color: selected ? colors.accent : colors.muted }]}>{selected ? "✓" : "›"}</Text>
          </MobileFavoriteModelRow>;
        })}
      </>}
      {!filter.favoritesOnly && foldDuplicateSubscriptionModels(filteredRoutes, controls.currentModel && { backendId: controls.backend.backendId, ...controls.currentModel }).map((route) => {
        const sourceKey = JSON.stringify([route.backendId, route.providerId]);
        const showProvider = sourceKey !== previousProvider;
        previousProvider = sourceKey;
        const selected = controls.backend.backendId === route.backendId && current?.providerId === route.providerId && current.modelId === route.modelId;
        const quota = quotaFor(route);
        return <View key={route.key}>
          {showProvider && <Text style={[styles.providerHeading, { color: colors.muted }]}>{mobileModelSourceLabel(route)}</Text>}
          {showProvider && providerUsageTransport?.providers.some(provider => provider.backendId === route.backendId && provider.providerId === route.providerId)
            && <MobileAccountUsageSummary capacity={route.source?.kind === ModelSourceKind.LOCAL ? "task" : undefined}
              snapshot={accountUsage.snapshots[mobileUsageProviderKey(route)]} providerName={route.providerName}
              reset={mobileAccountResetControls(providerUsageTransport, route.backendId, route.providerId, route.source?.kind)}
              loading={accountUsage.loading} failed={accountUsage.failed} now={accountUsage.now} colors={colors} locale={locale} />}
          <MobileFavoriteModelRow locale={locale} menu={menu(route)} accessibilityRole="radio" accessibilityState={{ selected, disabled }} disabled={disabled}
            accessibilityLabel={[route.displayName, route.providerName, quota?.weekly && quota.label].filter(Boolean).join(", ")}
            onPress={() => onOpenModel(route)}
            style={[styles.routeRow, { borderColor: selected ? colors.accent : colors.border }, disabled && styles.disabled]}>
            <View style={styles.flex}>
              <Text style={[styles.rowLabel, { color: colors.ink }]}>{route.displayName}</Text>
              {route.source && <Text style={[styles.caption, { color: colors.muted }]}>{mobileModelSourceLabel(route)}</Text>}
              <Text style={[styles.caption, { color: colors.muted }]}>{formatMobileTokenLimit(route.contextWindowTokens, locale)} · {route.modelId}</Text>
              <MobileModelAccountQuota quota={quota} colors={colors} />
            </View>
            <Text style={[styles.disclosure, { color: selected ? colors.accent : colors.muted }]}>{selected ? "✓" : "›"}</Text>
          </MobileFavoriteModelRow>
        </View>;
      })}
      {!groupResults && (filter.favoritesOnly || filteredRoutes.length === 0) && favoriteRows.length === 0 && <Text style={[styles.body, { color: colors.muted }]}>
        {mobileMessage(locale, query.trim() ? "controls.noModelMatch" : "controls.noTextModel")}
      </Text>}
    </>}

    {controls.localAppToolPolicy !== undefined ? <>
      <SectionTitle label={mobileMessage(locale, "common.permission")} colors={colors} />
      <View style={[styles.settingRow, { borderColor: colors.border }]}>
        <View style={styles.flex}>
          <Text style={[styles.rowLabel, { color: colors.ink }]}>
            {mobileMessage(locale, controls.localAppToolPolicy === "native" ? "controls.permission.localAppNative" : "controls.permission.localAppClientOnly")}
          </Text>
          <Text style={[styles.caption, { color: colors.muted }]}>
            {mobileMessage(locale, "controls.permission.localAppControlledDescription")}
          </Text>
        </View>
      </View>
    </> : controls.canSetPermission && <>
      <SectionTitle label={mobileMessage(locale, "common.permission")} colors={colors} />
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "controls.changePermission")} disabled={disabled}
        onPress={onOpenPermission} style={[styles.settingRow, { borderColor: colors.border }, disabled && styles.disabled]}>
        <View style={styles.flex}>
          <Text style={[styles.rowLabel, { color: colors.ink }]}>{mobilePermissionModeLabel(controls.session.permissionMode, locale)}</Text>
          <Text style={[styles.caption, { color: colors.muted }]}>{mobilePermissionModeDescription(controls.session.permissionMode, locale)}</Text>
        </View>
        <Text style={[styles.disclosure, { color: colors.accent }]}>{mobileMessage(locale, "common.change")}</Text>
      </Pressable>
    </>}

    {controls.canSetPlanMode && <>
      <SectionTitle label={mobileMessage(locale, "controls.planMode")} colors={colors} />
      <View style={[styles.settingRow, { borderColor: colors.border }]}>
        <View style={styles.flex}>
          <Text style={[styles.rowLabel, { color: colors.ink }]}>{mobileMessage(locale, "controls.planBefore")}</Text>
          <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "controls.planDescription")}</Text>
        </View>
        <Switch accessibilityLabel={mobileMessage(locale, "controls.planMode")} accessibilityState={{ disabled }} disabled={disabled}
          value={controls.session.planMode} onValueChange={onSetPlanMode}
          trackColor={{ false: colors.border, true: colors.accent }} thumbColor={colors.surface} />
      </View>
    </>}
    {!controls.canSwitchModel && !configurableCurrent && !controls.canSetPermission && controls.localAppToolPolicy === undefined && !controls.canSetPlanMode
      && <Text style={[styles.body, { color: colors.muted }]}>{mobileMessage(locale, "controls.noneMutable")}</Text>}
  </View>;
}

function ModelOptions({ route, controls, selection, favorite, disabled, colors, locale, onSelection, onApply,
  onSaveFavorite, onAddFavorite, onRemoveFavorite }: {
  readonly route: MobileModelRoute;
  readonly controls: MobileRuntimeControls;
  readonly selection: MobileModelControlSelection;
  readonly favorite?: MobileModelFavoriteConfiguration;
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onSelection: (selection: MobileModelControlSelection) => void;
  readonly onApply: () => void;
  readonly onSaveFavorite: () => void;
  readonly onAddFavorite: () => void;
  readonly onRemoveFavorite: (favoriteId: string) => void;
}) {
  let selectionValid = true;
  let validationError: string | undefined;
  try { assertMobileModelSelection(controls, selection); }
  catch {
    selectionValid = false;
    const current = controls.currentModel;
    const unchanged = (selection.backendId ?? controls.backend.backendId) === controls.backend.backendId
      && current?.providerId === selection.providerId && current.modelId === selection.modelId
      && (current.effortId ?? "") === (selection.effortId ?? "")
      && (current.fastMode ?? false) === selection.fastMode;
    if (!unchanged) validationError = mobileMessage(locale, "controls.modelInvalid");
  }
  const favoriteConfiguration = {
    favoriteId: favorite?.favoriteId ?? "",
    backendId: route.backendId,
    ...selection
  } satisfies MobileModelFavoriteConfiguration;
  const matchingFavorite = controls.favorites.find(candidate => candidate.favoriteId !== favorite?.favoriteId
    && matchesFavorite(controls, route, candidate, favoriteConfiguration));
  const duplicateFavorite = matchingFavorite !== undefined;
  const favoriteUnchanged = favorite !== undefined && sameModelConfiguration(favorite, favoriteConfiguration);
  const context = controls.session.context;
  const warning = context && controls.currentModel && modelWindowWarning({
    backendId: controls.session.backendId, providerId: controls.currentModel.providerId, modelId: controls.currentModel.modelId,
    usedTokens: context.usedTokens, contextWindow: context.contextWindowTokens
  }, route);
  const favoriteSelectionValid = route.providerId === selection.providerId && route.modelId === selection.modelId
    && (selection.effortId === undefined || (route.canSetEffort ?? controls.canSetEffort)
      && route.efforts.some((effort) => effort.id === selection.effortId))
    && (!selection.fastMode || (route.canSetFastMode ?? controls.canSetFastMode) && mobileModelSupportsSpeed(route, selection.fastMode));
  return <View style={styles.stack}>
    <View style={[styles.currentCard, { borderColor: colors.border, backgroundColor: colors.background }]}>
      <Text style={[styles.modelTitle, { color: colors.ink }]}>{route.displayName}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{route.providerName} · {route.providerId}/{route.modelId}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{formatMobileTokenLimit(route.contextWindowTokens, locale)}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, route.contextWindowSource === "declared" ? "controls.contextDeclared" : route.contextWindowSource === "estimated" ? "controls.contextEstimated" : "controls.contextUnknown")}</Text>
      {warning && <Text style={[styles.warning, { color: colors.negative }]}>{mobileMessage(locale,
        warning.rebuild ? "controls.modelWindowRebuild" : "controls.modelWindowPressure", { percent: String(warning.percent) })}</Text>}
      {route.contextWindowMaxTokens !== undefined && <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "controls.maximumContext", { tokens: formatMobileTokenLimit(route.contextWindowMaxTokens, locale) })}</Text>}
    </View>
    {(route.canSetEffort ?? controls.canSetEffort) && route.efforts.length > 0 && <>
      <SectionTitle label={mobileMessage(locale, "common.effort")} colors={colors} />
      <View style={styles.choiceStack}>
        {route.efforts.map((effort) => <ChoiceRow key={effort.id} label={effort.label}
          description={effort.default ? mobileMessage(locale, "controls.backendDefault") : undefined}
          selected={selection.effortId === effort.id} disabled={disabled} colors={colors}
          onPress={() => onSelection({ ...selection, effortId: effort.id })} />)}
      </View>
    </>}
    {(route.canSetFastMode ?? controls.canSetFastMode) && <>
      <SectionTitle label={mobileMessage(locale, "controls.fastMode")} colors={colors} />
      <View style={[styles.settingRow, { borderColor: colors.border }]}>
        <View style={styles.flex}>
          <Text style={[styles.rowLabel, { color: colors.ink }]}>{mobileMessage(locale, "controls.faster")}</Text>
          <Text style={[styles.caption, { color: colors.muted }]}>{route.supportsFastMode
            ? mobileMessage(locale, "controls.fastSupported") : mobileMessage(locale, "controls.fastUnsupported")}</Text>
        </View>
        <MobileModelSpeedControl value={selection.fastMode} supportsFast={route.supportsFastMode} supportsUltrafast={route.supportsUltrafastMode}
          disabled={disabled} colors={colors} locale={locale} onChange={fastMode => onSelection({ ...selection, fastMode })} />
      </View>
    </>}
    {validationError && <Text accessibilityRole="alert" style={[styles.warning, { color: colors.negative }]}>{validationError}</Text>}
    <View style={styles.actions}>
      <SheetButton label={mobileMessage(locale, "controls.applyModel")} disabled={disabled || !selectionValid}
        colors={colors} onPress={onApply} />
      {controls.favoritesAvailable !== false && route.source?.kind !== ModelSourceKind.SHARE && route.source?.grouped !== true && (favorite === undefined
        ? matchingFavorite
          ? <SheetButton label={mobileMessage(locale, "controls.removeFavorite")} quiet disabled={disabled}
              colors={colors} onPress={() => onRemoveFavorite(matchingFavorite.favoriteId)} />
          : <SheetButton label={mobileMessage(locale, "controls.addFavorite")}
              disabled={disabled || !favoriteSelectionValid} colors={colors} onPress={onAddFavorite} />
        : <>
            <SheetButton label={mobileMessage(locale, "controls.saveFavorite")}
              disabled={disabled || !favoriteSelectionValid || favoriteUnchanged || duplicateFavorite}
              colors={colors} onPress={onSaveFavorite} />
            <SheetButton label={mobileMessage(locale, "controls.removeFavorite")} quiet disabled={disabled}
              colors={colors} onPress={() => onRemoveFavorite(favorite.favoriteId)} />
          </>)}
    </View>
  </View>;
}

function PermissionOptions({ controls, disabled, colors, locale, onSelect }: {
  readonly controls: MobileRuntimeControls;
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onSelect: (mode: PermissionMode) => void;
}) {
  return <View style={styles.choiceStack}>
    {controls.permissionModes.map((mode) => <ChoiceRow key={mode} label={mobilePermissionModeLabel(mode, locale)}
      description={mobilePermissionModeDescription(mode, locale)} selected={mode === controls.session.permissionMode}
      disabled={disabled || mode === controls.session.permissionMode} danger={mode === PermissionMode.BYPASS_PERMISSIONS}
      colors={colors} onPress={() => onSelect(mode)} />)}
  </View>;
}

function PermissionConfirmation({ disabled, colors, locale, onCancel, onConfirm }: {
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return <View style={styles.stack}>
    <View style={[styles.riskCard, { borderColor: colors.negative, backgroundColor: colors.background }]}>
      <MobileCautionStrip color={colors.negative} />
      <Text style={[styles.modelTitle, { color: colors.negative }]}>{mobileMessage(locale, "controls.fullAccessTitle")}</Text>
      <Text style={[styles.body, { color: colors.ink }]}>{mobileMessage(locale, "controls.fullAccessBody")}</Text>
    </View>
    <View style={styles.actions}>
      <SheetButton label={mobileMessage(locale, "common.cancel")} quiet disabled={disabled} colors={colors} onPress={onCancel} />
      <SheetButton label={mobileMessage(locale, "controls.enableFullAccess")} danger disabled={disabled} colors={colors} onPress={onConfirm} />
    </View>
  </View>;
}

function ChoiceRow({ label, description, selected, disabled, danger, colors, onPress }: {
  readonly label: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly danger?: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly onPress: () => void;
}) {
  return <Pressable accessibilityRole="radio" accessibilityState={{ selected, disabled }} disabled={disabled}
    onPress={onPress} style={[styles.routeRow, { borderColor: selected ? colors.accent : danger ? colors.negative : colors.border },
      disabled && styles.disabled]}>
    <View style={styles.flex}>
      <Text style={[styles.rowLabel, { color: danger ? colors.negative : colors.ink }]}>{label}</Text>
      {description && <Text style={[styles.caption, { color: colors.muted }]}>{description}</Text>}
    </View>
    <Text style={[styles.disclosure, { color: selected ? colors.accent : colors.muted }]}>{selected ? "✓" : "›"}</Text>
  </Pressable>;
}

function SectionTitle({ label, colors }: { readonly label: string; readonly colors: MobileInteractionSheetColors }) {
  return <Text style={[styles.sectionTitle, { color: colors.muted }]}>{label}</Text>;
}

function IconButton({ label, text, disabled, colors, onPress }: {
  readonly label: string;
  readonly text: string;
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly onPress: () => void;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
    disabled={disabled} onPress={onPress} style={[styles.iconButton, disabled && styles.disabled]}>
    <Text style={[styles.iconText, { color: colors.ink }]}>{text}</Text>
  </Pressable>;
}

function SheetButton({ label, disabled, quiet, danger, colors, onPress }: {
  readonly label: string;
  readonly disabled: boolean;
  readonly quiet?: boolean;
  readonly danger?: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly onPress: () => void;
}) {
  const backgroundColor = disabled ? colors.border : quiet ? colors.surface : danger ? colors.negative : colors.accent;
  const color = disabled ? colors.muted : quiet ? colors.accent : danger ? "#fff" : mobileAccentInk;
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
    disabled={disabled} onPress={onPress}
    style={[styles.button, quiet && { borderWidth: 1, borderColor: colors.border }, { backgroundColor }]}>
    <Text style={[styles.buttonText, { color }]}>{label}</Text>
  </Pressable>;
}

function favoriteModelSelection(
  controls: MobileRuntimeControls,
  route: MobileModelRoute,
  favorite: MobileModelFavoriteConfiguration
): MobileModelControlSelection {
  const favoriteEffort = (route.canSetEffort ?? controls.canSetEffort) && favorite.effortId !== undefined
    && route.efforts.some((effort) => effort.id === favorite.effortId)
    ? favorite.effortId
    : undefined;
  const defaultEffort = defaultMobileModelEffort(route);
  return {
    ...(controls.unifiedSources ? { backendId: route.backendId } : {}),
    providerId: route.providerId,
    modelId: route.modelId,
    ...((route.canSetEffort ?? controls.canSetEffort) && (favoriteEffort ?? defaultEffort) !== undefined
      ? { effortId: favoriteEffort ?? defaultEffort }
      : {}),
    fastMode: resolveMobileModelSpeed(route, favorite.fastMode, route.canSetFastMode ?? controls.canSetFastMode)
  };
}

function mobileModelRouteMatchesQuery(route: MobileModelRoute, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase("en-US");
  return needle.length === 0 || [
    route.displayName,
    route.modelId,
    route.providerName,
    route.providerId,
    route.family,
    mobileModelSourceLabel(route)
  ].some((value) => value.toLocaleLowerCase("en-US").includes(needle));
}

function mobileModelSourceLabel(route: MobileModelRoute): string {
  return route.source ? [route.source.displayName, route.source.nodeName, route.source.nativeAdapterKind,
    route.source.groupMemberCount > 0 ? `×${route.source.groupMemberCount}` : undefined].filter(Boolean).join(" · ")
    : route.providerName;
}

function matchesFavorite(controls: MobileRuntimeControls, route: MobileModelRoute, favorite: MobileModelFavoriteConfiguration,
  configuration: MobileModelControlSelection): boolean {
  if (favorite.backendId !== route.backendId || favorite.providerId !== route.providerId || favorite.modelId !== route.modelId) return false;
  const defaultEffort = (route.canSetEffort ?? controls.canSetEffort)
    ? defaultMobileModelEffort(route) : undefined;
  return sameModelConfiguration(!favorite.effortId && defaultEffort ? { ...favorite, effortId: defaultEffort } : favorite, configuration);
}

function sameModelConfiguration(
  left: MobileModelControlSelection | undefined,
  right: MobileModelControlSelection
): boolean {
  return left !== undefined
    && (left.backendId === undefined || right.backendId === undefined || left.backendId === right.backendId)
    && left.providerId === right.providerId
    && left.modelId === right.modelId
    && (left.effortId ?? "") === (right.effortId ?? "")
    && left.fastMode === right.fastMode;
}

function errorText(error: unknown, locale: MobileSupportedLocale): string {
  return error instanceof Error ? error.message : mobileMessage(locale, "controls.changeError");
}

const styles = StyleSheet.create({
  modalRoot: { flex: 1, justifyContent: "flex-end" },
  backdrop: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0,0,0,0.42)" },
  sheet: { maxHeight: "94%", borderTopWidth: 1, borderTopLeftRadius: mobileRadius.sheet, borderTopRightRadius: mobileRadius.sheet, overflow: "hidden" },
  header: { minHeight: 76, paddingHorizontal: 14, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 8 },
  headerText: { flex: 1, gap: 3 },
  eyebrow: { fontSize: 12, lineHeight: 17, fontWeight: "700", textTransform: "uppercase" },
  title: { fontSize: 22, lineHeight: 28, fontWeight: "700" },
  iconButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  iconText: { fontSize: 30, lineHeight: 34, fontWeight: "500" },
  content: { paddingHorizontal: 18, paddingTop: 8, paddingBottom: 26 },
  stack: { gap: 12 },
  flex: { flex: 1 },
  sectionTitle: { marginTop: 4, fontSize: 12, lineHeight: 17, fontWeight: "800", textTransform: "uppercase" },
  currentCard: { minHeight: 68, borderWidth: 1, borderRadius: mobileRadius.panel, padding: 13, flexDirection: "row", alignItems: "center", gap: 10 },
  settingRow: { minHeight: 60, borderWidth: 1, borderRadius: mobileRadius.panel, paddingHorizontal: 13, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: 12 },
  routeRow: { minHeight: 56, borderWidth: 1, borderRadius: mobileRadius.panel, paddingHorizontal: 13, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: 10 },
  rowLabel: { fontSize: 16, lineHeight: 22, fontWeight: "700" },
  modelTitle: { fontSize: 18, lineHeight: 24, fontWeight: "800" },
  caption: { fontSize: 13, lineHeight: 18 },
  body: { fontSize: 15, lineHeight: 22 },
  warning: { fontSize: 13, lineHeight: 18, fontWeight: "600" },
  disclosure: { minHeight: 44, minWidth: 44, textAlign: "right", textAlignVertical: "center", fontSize: 14, lineHeight: 44, fontWeight: "700" },
  search: { minHeight: 48, borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 13, paddingVertical: 9, fontSize: 16, lineHeight: 22 },
  providerHeading: { marginTop: 4, marginBottom: -4, fontSize: 12, lineHeight: 17, fontWeight: "700" },
  choiceStack: { gap: 9 },
  riskCard: { borderWidth: 1, borderRadius: mobileRadius.panel, paddingHorizontal: 16, paddingTop: 20, paddingBottom: 16, gap: 8, overflow: "hidden" },
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: 9 },
  button: { minHeight: 48, borderRadius: mobileRadius.control, paddingHorizontal: 17, paddingVertical: 11, alignItems: "center", justifyContent: "center" },
  buttonText: { fontSize: 14, lineHeight: 20, fontWeight: "800" },
  disabled: { opacity: 0.5 }
});
