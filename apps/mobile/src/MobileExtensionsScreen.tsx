import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  FlatList,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View
} from "react-native";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import {
  filterMobileExtensions,
  mobileExtensionKey,
  mobileHostUiPermission,
  mobileExtensionMainViewReady,
  type MobileExtension,
  type MobileExtensionCatalog,
  type MobileExtensionCommand,
  type MobileExtensionComputer,
  type MobileExtensionComputerCatalog,
  type MobileExtensionComputers,
  type MobileExtensionComputerSelection,
  type MobileExtensionCredentialKind,
  type MobileExtensionTaskChoice,
  type MobileExtensionTransport,
  type MobileExtensionUseDestination
} from "./mobile-extensions";
import { mobileExtensionUseReady } from "./mobile-extension-use-handoff";
import { mobileExtensionLibraryReady, mobileExtensionLibrarySupported } from "./mobile-extension-library";
import { MobileExtensionLibrary } from "./MobileExtensionLibrary";
import { MobileExtensionTaskPreferences } from "./MobileExtensionTaskPreferences";
import { MobilePluginControlReview } from "./MobilePluginUiNotice";
import { MobileExtensionMainView } from "./MobileExtensionMainView";
import { MobileExtensionPackages } from "./MobileExtensionPackages";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { mobileRadius, mobileReadingSurface } from "./mobile-surface-style";

export interface MobileExtensionsScreenProps {
  readonly colors: MobilePartnersColors;
  readonly locale: MobileSupportedLocale;
  readonly transport?: MobileExtensionTransport;
  readonly computers?: MobileExtensionComputers;
  readonly onBack: () => void;
  readonly onConnectComputer?: () => void;
  readonly onOpenNewTask: () => void;
  readonly onOpenTask: () => void;
}

type DirectoryState = {
  readonly ownerKey?: string;
  readonly status: "offline" | "loading" | "ready" | "error";
  readonly refreshing: boolean;
  readonly refreshFailed?: true;
  readonly catalog?: MobileExtensionCatalog;
};

type DetailState = {
  readonly ownerKey?: string;
  readonly extensionId?: string;
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly extension?: MobileExtension;
};

const emptyDirectory: DirectoryState = { status: "offline", refreshing: false };
const emptyDetail: DetailState = { status: "idle" };

type MutationState = {
  readonly ownerKey: string;
  readonly extensionId: string;
  readonly kind: "enabled" | "sidebar" | "setup" | "receipt";
};

type UseSelection = {
  readonly ownerKey: string;
  readonly extension: MobileExtension;
  readonly command: MobileExtensionCommand;
};

type MainViewSelection = {
  readonly ownerKey: string;
  readonly extension: MobileExtension;
  readonly settings?: true;
};

type LibrarySelection = {
  readonly ownerKey: string;
  readonly extension: MobileExtension;
};

function errorText(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error);
  return (value.trim() || "Unknown error").slice(0, 1_024);
}

function Action({ label, colors, onPress, disabled = false, selected, testID }: {
  readonly label: string;
  readonly colors: MobilePartnersColors;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly testID?: string;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ disabled, ...(selected === undefined ? {} : { selected }) }}
    disabled={disabled} onPress={onPress} testID={testID}
    style={[styles.action, {
      borderColor: selected ? colors.accent : colors.border,
      backgroundColor: selected ? colors.brandBackground : colors.surface
    }, disabled && styles.disabled]}>
    <Text style={[styles.actionText, { color: colors.ink }]}>{label}</Text>
  </Pressable>;
}

function Centered({ text, colors, loading = false, error = false }: {
  readonly text: string;
  readonly colors: MobilePartnersColors;
  readonly loading?: boolean;
  readonly error?: boolean;
}) {
  return <View style={styles.centered} accessibilityRole={error ? "alert" : undefined}>
    {loading && <ActivityIndicator color={colors.accent} />}
    <Text style={[styles.body, styles.centeredText, mobileReadingSurface(colors), { color: error ? colors.negative : colors.muted }]}>{text}</Text>
  </View>;
}

function setupState(extension: MobileExtension, locale: MobileSupportedLocale): string {
  return mobileMessage(locale, `extension.setup.${extension.setup.state}`);
}

function extensionSetupStartable(extension: MobileExtension | undefined): boolean {
  return extension?.setup.state === "required" || extension?.setup.state === "cancelled"
    || extension?.setup.state === "failed";
}

function source(extension: MobileExtension, locale: MobileSupportedLocale): string {
  return mobileMessage(locale, `extension.source.${extension.source}`);
}

function availability(value: boolean, locale: MobileSupportedLocale): string {
  return mobileMessage(locale, value ? "extension.available" : "extension.unavailable");
}

function Capability({ label, available, colors, locale }: {
  readonly label: string;
  readonly available: boolean;
  readonly colors: MobilePartnersColors;
  readonly locale: MobileSupportedLocale;
}) {
  return <View style={styles.capability}>
    <Text style={[styles.body, styles.grow, { color: colors.ink }]}>{label}</Text>
    <Text style={[styles.caption, { color: available ? colors.accent : colors.muted }]}>{availability(available, locale)}</Text>
  </View>;
}

function ConnectComputer({ colors, locale, onConnectComputer, disabled }: Pick<MobileExtensionsScreenProps,
  "colors" | "locale" | "onConnectComputer"> & { readonly disabled?: boolean }) {
  const opening = useRef(false);
  if (!onConnectComputer) return null;
  return <Action colors={colors} label={mobileMessage(locale, "connections.switch")} testID="extensions.connect"
    disabled={disabled} onPress={() => {
      if (disabled || opening.current || AppState.currentState !== "active") return;
      opening.current = true;
      onConnectComputer();
    }} />;
}

export function MobileExtensionsScreen(props: MobileExtensionsScreenProps) {
  return props.computers && props.computers.sources.length > 1
    ? <MobileExtensionComputerDirectory {...props} computers={props.computers} />
    : <MobileExtensionsOnComputer {...props} />;
}

function extensionRank(extension: MobileExtension, recent?: ReadonlyMap<string, number>) {
  if (!extension.installed) return 201;
  return recent?.get(extension.extensionId) ?? (100 + (extension.recentIndex ?? 100));
}

function useAvailableExtensions(
  { colors, locale }: Pick<MobileExtensionsScreenProps, "colors" | "locale">,
  owner: string | undefined, entries: readonly MobileExtension[] | undefined, disabled: boolean
) {
  const [choice, setChoice] = useState<{ owner: string; category: string }>();
  const packages = entries?.filter(item => !item.installed && item.installState !== "updateAvailable") ?? [];
  const categories = [...new Set(packages.flatMap(item => item.marketCategory ? [item.marketCategory] : []))].sort();
  const active = choice && choice.owner === owner && categories.includes(choice.category) ? choice.category : undefined;
  const controls = owner && categories.length > 0 ? <View style={styles.computerFilters}>
    <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={styles.computerFilterActions}>
      <Action label={mobileMessage(locale, "extension.categories.all")} colors={colors} selected={!active}
        disabled={disabled} onPress={() => setChoice(undefined)} />
      {categories.map(category => <Action key={category} colors={colors} selected={active === category}
        label={mobileMessage(locale, "extension.categories.choose", { name: category })}
        disabled={disabled} onPress={() => setChoice({ owner, category })} />)}
    </ScrollView>
  </View> : null;
  return { controls, items: active ? packages.filter(item => item.marketCategory === active) : packages };
}

function MobileExtensionComputerDirectory({ computers, ...props }:
  MobileExtensionsScreenProps & { readonly computers: MobileExtensionComputers }) {
  const { colors, locale } = props;
  const current = useRef(computers);
  current.current = computers;
  const navigation = useRef<AbortController | undefined>(undefined);
  const [results, setResults] = useState<ReadonlyMap<string, MobileExtensionComputerCatalog | "unavailable" | "unsupported">>(new Map());
  const [filter, setFilter] = useState("");
  const [marketChoice, setMarketChoice] = useState<string>();
  const [choosingMarket, setChoosingMarket] = useState(false);
  const [automaticMarket, setAutomaticMarket] = useState<string>();
  const [query, setQuery] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [opening, setOpening] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const [view, setView] = useState<{ readonly computer: MobileExtensionComputer; readonly selection: MobileExtensionComputerSelection }>();
  const [browse, setBrowse] = useState(false);
  const [market, setMarket] = useState<{ readonly key: string; readonly result?: MobileExtensionComputerCatalog }>();
  const sourcesKey = JSON.stringify(computers.sources.map(source => source.key));

  useEffect(() => {
    if (view) return;
    const captured = current.current;
    const abort = new AbortController();
    setResults(new Map());
    const loaded = async (source: MobileExtensionComputer) => {
      try { return await captured.read(source, abort.signal, "installed") ?? "unsupported"; }
      catch { return "unavailable"; }
    };
    // Keep the paired directory moving when one computer is slow or offline.
    let next = 0;
    const worker = async () => {
      while (!abort.signal.aborted && next < captured.sources.length) {
        const source = captured.sources[next++]!;
        const result = await loaded(source);
        if (abort.signal.aborted) return;
        setResults(previous => new Map(previous).set(source.key, result));
      }
    };
    void Promise.all([worker(), worker()]);
    return () => abort.abort();
  }, [attempt, computers.revision, sourcesKey, view]);

  useEffect(() => () => navigation.current?.abort(), []);

  const returnToComputers = () => {
    setView(undefined);
    setAttempt(value => value + 1);
  };
  const viewCurrent = !view || props.transport?.ownerKey === view.selection.ownerKey
    && computers.sources.some(source => source.key === view.computer.key);
  useEffect(() => {
    if (viewCurrent || !view) return;
    setView(undefined);
    setOpenFailed(true);
    setAttempt(value => value + 1);
  }, [view, viewCurrent]);

  useEffect(() => {
    if (view) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => { props.onBack(); return true; });
    return () => subscription.remove();
  }, [props.onBack, view]);

  const open = async (computer: MobileExtensionComputer, extension: MobileExtension) => {
    if (navigation.current) return;
    const abort = new AbortController();
    navigation.current = abort;
    setOpening(true);
    setOpenFailed(false);
    try {
      const selection = await current.current.open(computer, extension, abort.signal);
      if (!abort.signal.aborted && current.current.sources.some(source => source.key === computer.key)) {
        setView({ computer, selection });
      }
    } catch { if (!abort.signal.aborted) setOpenFailed(true); }
    finally {
      if (navigation.current === abort) navigation.current = undefined;
      if (!abort.signal.aborted) setOpening(false);
    }
  };

  const supported = computers.sources.filter(source => results.get(source.key) !== "unsupported");
  const selected = supported.some(source => source.key === filter) ? filter : "";
  const scoped = supported.filter(source => !selected || source.key === selected);
  const searching = query.trim().length > 0;
  const showInstalled = searching || !browse;
  const showMarket = searching || browse;
  const explicit = supported.find(source => source.key === marketChoice) ?? (selected ? scoped[0] : undefined);
  const preferred = supported.find(source => source.profileId === computers.marketProfileId);
  const reachable = (source: MobileExtensionComputer) => {
    const result = results.get(source.key);
    return typeof result === "object" && result.isCurrent();
  };
  const automatic = supported.find(source => source.key === automaticMarket)
    ?? (preferred && reachable(preferred) ? preferred : undefined)
    ?? supported.find(source => source.profileId === computers.activeProfileId && results.get(source.key) !== "unavailable")
    ?? supported.find(reachable) ?? preferred ?? supported[0];
  const target = explicit ?? automatic;
  // A slow second directory must not redirect an open market to another computer.
  const pin = showMarket && !explicit && automatic && reachable(automatic) ? automatic.key : undefined;
  useEffect(() => { if (pin) setAutomaticMarket(pin); }, [pin]);
  const targetKey = !view && showMarket ? target?.key : undefined;
  const marketKey = JSON.stringify([targetKey, computers.revision, attempt]);

  useEffect(() => {
    setMarket(undefined);
    const computer = current.current.sources.find(source => source.key === targetKey);
    if (!computer) return;
    const abort = new AbortController();
    const publish = (result?: MobileExtensionComputerCatalog) => {
      if (!abort.signal.aborted) setMarket({ key: marketKey, result });
    };
    void current.current.read(computer, abort.signal, "all").then(publish, () => publish());
    return () => abort.abort();
  }, [marketKey, targetKey]);

  const available = market?.key === marketKey && market.result?.isCurrent() ? market.result : undefined;
  const offers = useAvailableExtensions(props, targetKey, available?.catalog.extensions, opening);
  if (view && viewCurrent) return <MobileExtensionsOnComputer
    {...props} key={view.selection.ownerKey} onBack={returnToComputers}
    initial={view.selection} computerName={view.computer.name} initialQuery={query} />;

  const unavailable: string[] = [];
  const rows = (showInstalled ? scoped : []).flatMap(computer => {
    const result = results.get(computer.key);
    if (result === "unavailable") unavailable.push(computer.name);
    return typeof result === "object" && result.isCurrent()
      ? filterMobileExtensions(result.catalog.extensions, query).map(extension => ({ computer, extension })) : [];
  });
  const rank = ({ computer, extension }: typeof rows[number]) => extensionRank(extension, computer.recentExtensions);
  rows.sort((a, b) => rank(a) - rank(b) || (b.extension.addedAt ?? 0) - (a.extension.addedAt ?? 0));
  if (showMarket && target && market?.key === marketKey) {
    if (available) {
      const installed = new Set(rows.filter(row => row.computer.key === target.key).map(row => row.extension.extensionId));
      for (const extension of filterMobileExtensions(offers.items, query)) {
        if (installed.has(extension.extensionId)) continue;
        rows.push({ computer: target, extension });
      }
    } else if (!unavailable.includes(target.name)) unavailable.push(target.name);
  }
  const readingSurface = mobileReadingSurface(colors);
  const loading = showInstalled && scoped.some(source => !results.has(source.key))
    || showMarket && !!target && market?.key !== marketKey;
  const refresh = () => {
    if (loading || opening) return;
    setOpenFailed(false);
    setAttempt(value => value + 1);
  };
  return <View style={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]} testID="extensions.computers">
    <View style={[styles.header, readingSurface]}>
      <Action label={mobileMessage(locale, "common.back")} colors={colors} onPress={props.onBack} />
      <Text style={[styles.grow, styles.title, { color: colors.ink }]}>{mobileMessage(locale, "extension.title")}</Text>
      <Action label={mobileMessage(locale, "extension.refresh")} colors={colors} disabled={loading || opening}
        onPress={refresh} testID="extensions.computers.refresh" />
    </View>
    {showInstalled && <View style={styles.computerFilters}>
      <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={styles.computerFilterActions}>
        <Action label={mobileMessage(locale, "extension.computers.all")} colors={colors} selected={!selected}
          disabled={opening} onPress={() => setFilter("")} />
        {supported.map(computer => <Action key={computer.key} label={computer.name} colors={colors} selected={selected === computer.key}
          disabled={opening} onPress={() => { setMarketChoice(undefined); setFilter(computer.key); }} />)}
      </ScrollView>
    </View>}
    <View style={[styles.search, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <TextInput value={query} onChangeText={setQuery} accessibilityLabel={mobileMessage(locale, "extension.search")}
        placeholder={mobileMessage(locale, "extension.search")} placeholderTextColor={colors.muted} autoCorrect={false}
        style={[styles.searchInput, { color: colors.ink }]} />
      {query.length > 0 && <Action label={mobileMessage(locale, "common.clear")} colors={colors} onPress={() => setQuery("")} />}
    </View>
    {showMarket && target && <View style={styles.computerFilters}>
      <Action label={mobileMessage(locale, "extension.computers.market", { name: target.name })} colors={colors}
        testID="extensions.market.target" disabled={opening || supported.length === 1} onPress={() => setChoosingMarket(true)} />
      {choosingMarket && <Modal visible transparent animationType="fade" onRequestClose={() => setChoosingMarket(false)}>
        <View style={styles.modalBackdrop}>
          <View style={[styles.useSheet, { backgroundColor: colors.background, borderColor: colors.border }]}>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.useContent}>
              {supported.map(computer => <Action key={computer.key} label={mobileMessage(locale, "extension.computers.browse", { name: computer.name })}
                colors={colors} selected={target.key === computer.key} testID={`extensions.market.${computer.profileId}`}
                onPress={() => {
                  setChoosingMarket(false);
                  setMarketChoice(computer.key);
                  computers.selectMarket(computer);
                }} />)}
              <Action label={mobileMessage(locale, "common.cancel")} colors={colors} onPress={() => setChoosingMarket(false)} />
            </ScrollView>
          </View>
        </View>
      </Modal>}
    </View>}
    {offers.controls}
    {unavailable.length > 0 && <Text accessibilityRole="alert" style={[styles.notice, styles.caption, readingSurface, { color: colors.muted }]}>
      {mobileMessage(locale, "extension.computers.unavailable", { names: unavailable.join(", ") })}
    </Text>}
    {openFailed && <Text accessibilityRole="alert" style={[styles.notice, styles.caption, readingSurface, { color: colors.negative }]}>
      {mobileMessage(locale, "extension.detailError")}
    </Text>}
    {(!supported.length || unavailable.length > 0 || openFailed) && <ConnectComputer
      locale={locale} colors={colors} disabled={opening} onConnectComputer={props.onConnectComputer} />}
    {opening && <ActivityIndicator color={colors.accent} accessibilityLabel={mobileMessage(locale, "extension.detailLoading")} />}
    <FlatList data={rows} keyboardShouldPersistTaps="handled" refreshing={loading} onRefresh={refresh} keyExtractor={({ computer, extension }) => JSON.stringify([computer.key, extension.extensionId])}
      contentContainerStyle={rows.length ? styles.rows : styles.emptyList}
      ListEmptyComponent={<Centered colors={colors} loading={loading} text={mobileMessage(locale,
        loading ? "extension.loading" : unavailable.length > 0 || !supported.length
          ? "extension.error" : searching || browse ? "extension.noResults" : "extension.computers.empty")} />}
      renderItem={({ item: { computer, extension } }) => <Pressable accessibilityRole="button"
        accessibilityLabel={mobileMessage(locale, "extension.computers.open", { name: extension.name, computer: computer.name })}
        disabled={opening} onPress={() => void open(computer, extension)}
        testID={`extensions.computer.${computer.profileId}.${extension.extensionId}`}
        style={[styles.row, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        {extension.iconUrl && <Image accessible={false} source={{ uri: extension.iconUrl }} style={styles.monogram} resizeMode="contain" />}
        <View style={styles.grow}>
          <Text style={[styles.label, { color: colors.ink }]}>{extension.name}</Text>
          <Text style={[styles.caption, { color: colors.muted }]}>{[computer.name, !extension.installed ? mobileMessage(locale, "extension.available")
            : extension.updateAvailable ? mobileMessage(locale, "extension.updateAvailable") : undefined,
            source(extension, locale), extension.marketCategory, extension.version].filter(Boolean).join(" · ")}</Text>
        </View>
        <Text style={[styles.chevron, { color: colors.muted }]}>›</Text>
      </Pressable>} />
    {target && !searching && <View style={styles.computerFilters}>
      <Action colors={colors} label={mobileMessage(locale, browse ? "extension.package.installedOnly" : "extension.package.browse")}
        disabled={opening} onPress={() => setBrowse(value => !value)} />
    </View>}
  </View>;
}

function MobileExtensionsOnComputer({
  colors,
  locale,
  transport,
  initial,
  initialQuery = "",
  computerName,
  onConnectComputer,
  onBack,
  onOpenNewTask,
  onOpenTask
}: MobileExtensionsScreenProps & {
  readonly initial?: MobileExtensionComputerSelection;
  readonly initialQuery?: string;
  readonly computerName?: string;
}) {
  const { width } = useWindowDimensions();
  const wide = width >= 780;
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const listAbort = useRef<AbortController | undefined>(undefined);
  const detailAbort = useRef<AbortController | undefined>(undefined);
  const detailOccurrence = useRef<symbol | undefined>(undefined);
  const mutationAbort = useRef<AbortController | undefined>(undefined);
  const mutationOccurrence = useRef<symbol | undefined>(undefined);
  const useAbort = useRef<AbortController | undefined>(undefined);
  const useOccurrence = useRef<symbol | undefined>(undefined);
  const useInFlight = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState(initialQuery);
  const [browseAvailable, setBrowseAvailable] = useState(initial?.extension.installed === false);
  const includeAvailable = browseAvailable || query.trim().length > 0;
  const [directory, setDirectory] = useState<DirectoryState>(() => initial
    ? { ownerKey: initial.ownerKey, catalog: initial.catalog, status: "ready", refreshing: false } : emptyDirectory);
  const [detail, setDetail] = useState<DetailState>(() => initial
    ? { ownerKey: initial.ownerKey, extension: initial.extension, extensionId: initial.extension.extensionId, status: "ready" } : emptyDetail);
  const [mutation, setMutation] = useState<MutationState | undefined>();
  const [mutationError, setMutationError] = useState<string | undefined>();
  const [setupValues, setSetupValues] = useState<Readonly<Record<string, string>>>({});
  const [credentialKinds, setCredentialKinds] = useState<Readonly<Record<string, MobileExtensionCredentialKind>>>({});
  const [useSelection, setUseSelection] = useState<UseSelection | undefined>();
  const [taskQuery, setTaskQuery] = useState("");
  const [useBusy, setUseBusy] = useState(false);
  const [useError, setUseError] = useState<string | undefined>();
  const [mainView, setMainView] = useState<MainViewSelection | undefined>();
  const [libraryView, setLibraryView] = useState<LibrarySelection | undefined>();
  const ownerKey = transport?.ownerKey;
  const packageReceiptRevision = transport?.packageReceiptRevision;

  useEffect(() => {
    setMainView(undefined);
    setLibraryView(undefined);
  }, [ownerKey]);

  useEffect(() => {
    setSetupValues({});
    setCredentialKinds({});
  }, [detail.ownerKey, detail.extension?.extensionId, detail.extension?.setup.attemptId]);

  useEffect(() => {
    if (initial && initial.ownerKey === ownerKey && attempt === 0 && browseAvailable === !initial.extension.installed) return;
    detailAbort.current?.abort();
    mutationAbort.current?.abort();
    detailOccurrence.current = undefined;
    mutationOccurrence.current = undefined;
    setDetail(emptyDetail);
    setMutation(undefined);
    setMutationError(undefined);
    if (!useInFlight.current) {
      useAbort.current?.abort();
      useOccurrence.current = undefined;
      setUseSelection(undefined);
      setTaskQuery("");
      setUseBusy(false);
      setUseError(undefined);
    }
  }, [attempt, browseAvailable, initial, ownerKey]);

  useEffect(() => {
    listAbort.current?.abort();
    const active = transportRef.current;
    if (!active || !ownerKey) {
      setDirectory(emptyDirectory);
      return;
    }
    const controller = new AbortController();
    listAbort.current = controller;
    setDirectory((current) => current.ownerKey === ownerKey && current.catalog
      ? { ...current, status: "ready", refreshing: true }
      : { ownerKey, status: "loading", refreshing: false });
    void (includeAvailable && active.browse ? active.browse(controller.signal) : active.list(controller.signal)).then((catalog) => {
      if (controller.signal.aborted || transportRef.current?.ownerKey !== ownerKey) return;
      setDirectory({ ownerKey, status: "ready", refreshing: false, catalog });
      setDetail(current => current.ownerKey === ownerKey && current.extensionId !== undefined
        && !catalog.extensions.some(item => item.extensionId === current.extensionId
          && (!current.extension || mobileExtensionKey(item) === mobileExtensionKey(current.extension))) ? emptyDetail : current);
    }, () => {
      if (controller.signal.aborted || transportRef.current?.ownerKey !== ownerKey) return;
      setDirectory((current) => current.ownerKey === ownerKey && current.catalog
        ? { ...current, status: "ready", refreshing: false, refreshFailed: true }
        : { ownerKey, status: "error", refreshing: false });
    });
    return () => controller.abort();
  }, [attempt, includeAvailable, ownerKey, packageReceiptRevision]);

  useEffect(() => () => {
    listAbort.current?.abort();
    detailAbort.current?.abort();
    mutationAbort.current?.abort();
    useAbort.current?.abort();
    useInFlight.current = false;
    detailOccurrence.current = undefined;
    mutationOccurrence.current = undefined;
    useOccurrence.current = undefined;
  }, []);

  const closeDetail = () => {
    if (initial) { onBack(); return; }
    setMainView(undefined);
    setLibraryView(undefined);
    detailAbort.current?.abort();
    detailOccurrence.current = undefined;
    setDetail(emptyDetail);
    setMutationError(undefined);
  };

  const closeUseSelection = () => {
    useAbort.current?.abort();
    useInFlight.current = false;
    useAbort.current = undefined;
    useOccurrence.current = undefined;
    setUseSelection(undefined);
    setTaskQuery("");
    setUseBusy(false);
    setUseError(undefined);
  };

  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (useSelection) {
        if (!useBusy) closeUseSelection();
      } else if (libraryView?.ownerKey === ownerKey) {
        setLibraryView(undefined);
      } else if (mainView?.ownerKey === ownerKey) {
        setMainView(undefined);
      } else if (detail.extensionId && !wide) closeDetail();
      else onBack();
      return true;
    });
    return () => subscription.remove();
  }, [detail.extensionId, libraryView, mainView, onBack, ownerKey, useBusy, useSelection, wide]);

  const openDetail = (expected: MobileExtension) => {
    const currentTransport = transportRef.current;
    if (!currentTransport) return;
    setMainView(undefined);
    setLibraryView(undefined);
    detailAbort.current?.abort();
    const controller = new AbortController();
    const occurrence = Symbol("extension-detail");
    detailAbort.current = controller;
    detailOccurrence.current = occurrence;
    setMutationError(undefined);
    setDetail({ ownerKey: currentTransport.ownerKey, extensionId: expected.extensionId, status: "loading" });
    void currentTransport.detail(expected, controller.signal).then((extension) => {
      if (controller.signal.aborted || detailOccurrence.current !== occurrence
        || transportRef.current?.ownerKey !== currentTransport.ownerKey) return;
      setDetail(current => current.ownerKey === currentTransport.ownerKey && current.extensionId === expected.extensionId
        ? { ...current, status: "ready", extension } : current);
    }, () => {
      if (controller.signal.aborted || detailOccurrence.current !== occurrence
        || transportRef.current?.ownerKey !== currentTransport.ownerKey) return;
      setDetail(current => current.ownerKey === currentTransport.ownerKey && current.extensionId === expected.extensionId
        ? { ...current, status: "error" } : current);
    });
  };

  const adoptCurrent = (
    currentOwnerKey: string,
    extensionId: string,
    catalog: MobileExtensionCatalog,
    extension?: MobileExtension
  ) => {
    setDirectory({ ownerKey: currentOwnerKey, status: "ready", refreshing: false, catalog });
    setDetail((current) => current.ownerKey === currentOwnerKey && current.extensionId === extensionId
      ? extension === undefined
        ? emptyDetail
        : { ownerKey: currentOwnerKey, extensionId, status: "ready", extension }
      : current);
  };

  const refreshCurrent = async (
    currentTransport: MobileExtensionTransport,
    extensionId: string,
    signal: AbortSignal
  ): Promise<{ readonly catalog: MobileExtensionCatalog; readonly extension?: MobileExtension }> => {
    const catalog = await currentTransport.list(signal);
    const matches = catalog.extensions.filter((candidate) => candidate.extensionId === extensionId);
    if (matches.length === 0) return { catalog };
    if (matches.length !== 1) throw new Error("The Extension catalog contains an ambiguous identity.");
    return { catalog, extension: await currentTransport.detail(matches[0]!, signal) };
  };

  const runExtensionMutation = (
    expected: MobileExtension,
    kind: MutationState["kind"],
    request: (current: MobileExtensionTransport, signal: AbortSignal) => Promise<{
      readonly catalog: MobileExtensionCatalog;
      readonly extension: MobileExtension;
    }>
  ) => {
    const currentTransport = transportRef.current;
    if (!currentTransport || mutation !== undefined
      || currentTransport.pending.some((pending) => pending.extensionId === expected.extensionId)) return;
    const controller = new AbortController();
    const occurrence = Symbol("extension-mutation");
    mutationAbort.current = controller;
    mutationOccurrence.current = occurrence;
    setMutation({ ownerKey: currentTransport.ownerKey, extensionId: expected.extensionId, kind });
    setMutationError(undefined);
    void request(currentTransport, controller.signal).then((result) => {
      if (controller.signal.aborted || mutationOccurrence.current !== occurrence
        || transportRef.current?.ownerKey !== currentTransport.ownerKey) return;
      adoptCurrent(currentTransport.ownerKey, expected.extensionId, result.catalog, result.extension);
    }, (error) => {
      if (controller.signal.aborted || mutationOccurrence.current !== occurrence
        || transportRef.current?.ownerKey !== currentTransport.ownerKey) return;
      setMutationError(errorText(error));
    }).finally(() => {
      if (mutationOccurrence.current !== occurrence) return;
      mutationOccurrence.current = undefined;
      mutationAbort.current = undefined;
      setMutation(undefined);
    });
  };

  const changeExtension = (expected: MobileExtension, kind: "enabled" | "sidebar", value: boolean) => {
    runExtensionMutation(expected, kind, (current, signal) => kind === "enabled"
      ? current.setEnabled(expected, value, signal)
      : current.setSidebarVisible(expected, value, signal));
  };

  const checkReceipt = (extensionId: string, operationId: string, dismiss: boolean) => {
    const currentTransport = transportRef.current;
    if (!currentTransport || mutation !== undefined) return;
    const controller = new AbortController();
    const occurrence = Symbol("extension-receipt");
    mutationAbort.current = controller;
    mutationOccurrence.current = occurrence;
    setMutation({ ownerKey: currentTransport.ownerKey, extensionId, kind: "receipt" });
    setMutationError(undefined);
    const check = dismiss
      ? currentTransport.dismiss(operationId, controller.signal)
      : currentTransport.reconcile(operationId, controller.signal);
    void check.then(() => refreshCurrent(currentTransport, extensionId, controller.signal)).then((result) => {
      if (controller.signal.aborted || mutationOccurrence.current !== occurrence
        || transportRef.current?.ownerKey !== currentTransport.ownerKey) return;
      adoptCurrent(currentTransport.ownerKey, extensionId, result.catalog, result.extension);
    }, (error) => {
      if (controller.signal.aborted || mutationOccurrence.current !== occurrence
        || transportRef.current?.ownerKey !== currentTransport.ownerKey) return;
      setMutationError(errorText(error));
    }).finally(() => {
      if (mutationOccurrence.current !== occurrence) return;
      mutationOccurrence.current = undefined;
      mutationAbort.current = undefined;
      setMutation(undefined);
    });
  };

  const openUseSelection = (extension: MobileExtension, command: MobileExtensionCommand) => {
    const currentTransport = transportRef.current;
    if (!currentTransport || mutation !== undefined || useBusy
      || currentTransport.pending.some((receipt) => receipt.extensionId === extension.extensionId)) return;
    useAbort.current?.abort();
    useOccurrence.current = undefined;
    setUseSelection({ ownerKey: currentTransport.ownerKey, extension, command });
    setTaskQuery("");
    setUseError(undefined);
  };

  const runCommandHandoff = (destination: MobileExtensionUseDestination) => {
    const currentTransport = transportRef.current;
    const selection = useSelection;
    if (!currentTransport || !selection || selection.ownerKey !== currentTransport.ownerKey || useBusy) return;
    const controller = new AbortController();
    const occurrence = Symbol("extension-command-handoff");
    useAbort.current = controller;
    useOccurrence.current = occurrence;
    useInFlight.current = true;
    setUseBusy(true);
    setUseError(undefined);
    void currentTransport.useCommand(selection.extension, selection.command, destination, controller.signal).then((result) => {
      if (controller.signal.aborted || useOccurrence.current !== occurrence) return;
      useInFlight.current = false;
      useOccurrence.current = undefined;
      useAbort.current = undefined;
      setUseSelection(undefined);
      setTaskQuery("");
      setUseBusy(false);
      setUseError(undefined);
      if (result.kind === "newTask") onOpenNewTask();
      else onOpenTask();
    }, (error) => {
      if (controller.signal.aborted || useOccurrence.current !== occurrence) return;
      useInFlight.current = false;
      if (transportRef.current?.ownerKey !== selection.ownerKey) {
        setUseSelection(undefined);
        setTaskQuery("");
        setUseError(undefined);
        return;
      }
      setUseError(errorText(error));
    }).finally(() => {
      if (useOccurrence.current !== occurrence) return;
      useInFlight.current = false;
      useOccurrence.current = undefined;
      useAbort.current = undefined;
      setUseBusy(false);
    });
  };

  const visibleDirectory = directory.ownerKey === ownerKey ? directory : emptyDirectory;
  const visibleDetail = detail.ownerKey === ownerKey ? detail : emptyDetail;
  const visibleMainView = mainView?.ownerKey === ownerKey ? mainView : undefined;
  const visibleLibrary = libraryView?.ownerKey === ownerKey ? libraryView : undefined;
  const extensions = visibleDirectory.catalog?.extensions ?? [];
  const recent = transport?.recentExtensions;
  const offers = useAvailableExtensions({ colors, locale }, ownerKey, includeAvailable ? extensions : undefined, !!mutation);
  const installed = !browseAvailable || query.trim().length > 0 ? extensions.filter(item => item.installed) : [];
  const filtered = [...filterMobileExtensions([...installed, ...offers.items], query)]
    .sort((a, b) => extensionRank(a, recent) - extensionRank(b, recent) || (b.addedAt ?? 0) - (a.addedAt ?? 0));
  const selected = visibleDetail.extensionId
    ? extensions.find((extension) => extension.extensionId === visibleDetail.extensionId)
    : undefined;
  const pending = selected !== undefined && transport !== undefined && transport.ownerKey === ownerKey
    ? transport.pending.filter((receipt) => receipt.extensionId === selected.extensionId)
    : [];
  const selectedBusy = selected !== undefined && mutation !== undefined && mutation.ownerKey === ownerKey
    && mutation.extensionId === selected.extensionId;
  const setupStartable = extensionSetupStartable(visibleDetail.extension);
  const setupComplete = visibleDetail.extension?.setup.fields.every((field) => !field.required || field.configured) ?? false;
  const taskChoices: readonly MobileExtensionTaskChoice[] = useSelection !== undefined
    && transport !== undefined && transport.ownerKey === useSelection.ownerKey
    ? transport.tasks(useSelection.extension)
    : [];
  const filteredTaskChoices = useMemo(() => {
    const needle = taskQuery.trim().normalize("NFKC").toLocaleLowerCase();
    return needle.length === 0 ? taskChoices : taskChoices.filter((choice) => [choice.displayName, choice.targetName]
      .some((value) => value.normalize("NFKC").toLocaleLowerCase().includes(needle)));
  }, [taskChoices, taskQuery]);

  const readingSurface = mobileReadingSurface(colors);
  const refresh = () => {
    if (transport && !visibleDirectory.refreshing && !mutation) setAttempt(value => value + 1);
  };
  const directoryPane = <View style={[styles.pane, wide && styles.directoryPane]} testID="extensions.directory">
    {transport?.browse && !query.trim() && <Action colors={colors} label={mobileMessage(locale,
      browseAvailable ? "extension.package.installedOnly" : "extension.package.browse")}
      disabled={mutation !== undefined} onPress={() => setBrowseAvailable(value => !value)} />}
    <View style={[styles.header, readingSurface]}>
      <Action label={mobileMessage(locale, "common.back")} colors={colors} onPress={onBack} />
      <View style={styles.grow}>
        <Text style={[styles.title, { color: colors.ink }]}>{mobileMessage(locale, "extension.title")}</Text>
        <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "extension.menuDescription")}</Text>
      </View>
      <Action label={mobileMessage(locale, "extension.refresh")} colors={colors}
        onPress={refresh} disabled={!transport || visibleDirectory.refreshing || mutation !== undefined}
        testID="extensions.refresh" />
    </View>
    {visibleDirectory.status === "offline"
      ? <View style={styles.centered}>
          <Centered colors={colors} text={mobileMessage(locale, "extension.offline")} />
          <ConnectComputer colors={colors} locale={locale} onConnectComputer={onConnectComputer} />
        </View>
      : visibleDirectory.status === "loading"
        ? <Centered colors={colors} loading text={mobileMessage(locale, "extension.loading")} />
        : visibleDirectory.status === "error"
          ? <View style={styles.centered}>
            <Centered colors={colors} error text={mobileMessage(locale, "extension.error")} />
            <ConnectComputer colors={colors} locale={locale} onConnectComputer={onConnectComputer} />
            <Action label={mobileMessage(locale, "common.retry")} colors={colors}
              onPress={() => setAttempt((value) => value + 1)} />
          </View>
          : <>
            {visibleDirectory.catalog?.recoveredFromCorruption && <View accessibilityRole="alert"
              style={[styles.notice, { backgroundColor: colors.surface, borderColor: colors.negative }]}>
              <Text style={[styles.caption, { color: colors.negative }]}>{mobileMessage(locale, "extension.recovered")}</Text>
            </View>}
            <View style={[styles.search, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <TextInput accessibilityLabel={mobileMessage(locale, "extension.search")}
                autoCorrect={false} value={query} onChangeText={setQuery}
                placeholder={mobileMessage(locale, "extension.search")}
                placeholderTextColor={colors.muted} style={[styles.searchInput, { color: colors.ink }]} />
              {query.length > 0 && <Action label={mobileMessage(locale, "common.clear")} colors={colors}
                onPress={() => setQuery("")} />}
            </View>
            {visibleDirectory.refreshFailed && filtered.length > 0 && <Text accessibilityRole="alert"
              style={[styles.notice, styles.caption, readingSurface, { color: colors.negative }]}>
              {mobileMessage(locale, "extension.refreshFailed")}
            </Text>}
            {offers.controls}
            <FlatList keyboardShouldPersistTaps="handled" contentContainerStyle={filtered.length === 0 ? styles.emptyList : styles.rows}
              refreshing={visibleDirectory.refreshing} onRefresh={refresh}
              data={filtered} keyExtractor={(extension) => extension.extensionId}
              ListEmptyComponent={<Centered colors={colors} error={visibleDirectory.refreshFailed} text={mobileMessage(locale,
                visibleDirectory.refreshing ? "extension.loading" : visibleDirectory.refreshFailed ? "extension.error"
                  : includeAvailable ? "extension.noResults" : "extension.empty")} />}
              renderItem={({ item: extension }) => <Pressable accessibilityRole="button"
                accessibilityLabel={mobileMessage(locale, "extension.openAccessibility", { name: extension.name })}
                accessibilityState={{ selected: extension.extensionId === visibleDetail.extensionId }}
                onPress={() => openDetail(extension)} testID={`extensions.item.${extension.extensionId}`}
                style={[styles.row, { borderColor: extension.extensionId === visibleDetail.extensionId ? colors.accent : colors.border,
                  backgroundColor: extension.extensionId === visibleDetail.extensionId ? colors.brandBackground : colors.surface }]}>
                <View style={[styles.monogram, { backgroundColor: colors.brandBackground }]}>
                  {extension.iconUrl ? <Image accessible={false} source={{ uri: extension.iconUrl }} style={styles.monogram} resizeMode="contain" />
                    : <Text style={[styles.monogramText, { color: colors.ink }]}>{Array.from(extension.name).slice(0, 2).join("").toLocaleUpperCase()}</Text>}
                </View>
                <View style={styles.grow}>
                  <Text style={[styles.label, { color: colors.ink }]} numberOfLines={2}>{extension.name}</Text>
                  <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={1}>
                    {[source(extension, locale), extension.marketCategory, extension.version, mobileMessage(locale,
                      !extension.installed ? "extension.available" : extension.enabled ? "extension.enabled" : "extension.disabled")].filter(Boolean).join(" · ")}
                  </Text>
                  <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "extension.setup")}: {setupState(extension, locale)}</Text>
                </View>
                <Text style={[styles.chevron, { color: colors.muted }]}>›</Text>
              </Pressable>} />
          </>}
  </View>;

  const extension = visibleDetail.extension;
  const detailPane = <View style={[styles.pane, styles.detailPane, { borderColor: colors.border }]}
    testID="extensions.detail">
    <View style={[styles.header, readingSurface]}>
      {!wide && <Action label={mobileMessage(locale, "extension.backToDirectory")} colors={colors}
        onPress={closeDetail} />}
      <View style={styles.grow}>
        <Text style={[styles.heading, { color: colors.ink }]}>{selected?.name ?? mobileMessage(locale, "extension.title")}</Text>
        {selected && <Text style={[styles.caption, { color: colors.muted }]}>{[computerName, source(selected, locale)].filter(Boolean).join(" · ")}</Text>}
      </View>
      {selected && <Action label={mobileMessage(locale, "common.refresh")} colors={colors}
        disabled={visibleDetail.status === "loading" || mutation !== undefined} onPress={() => openDetail(selected)} />}
    </View>
    {!selected
      ? <Centered colors={colors} text={mobileMessage(locale, "extension.empty")} />
      : visibleDetail.status === "loading"
        ? <Centered colors={colors} loading text={mobileMessage(locale, "extension.detailLoading")} />
        : visibleDetail.status === "error" || !extension
          ? <View style={styles.centered}>
            <Centered colors={colors} error text={mobileMessage(locale, "extension.detailError")} />
            <Action label={mobileMessage(locale, "common.retry")} colors={colors} onPress={() => openDetail(selected)} />
          </View>
          : <ScrollView contentContainerStyle={styles.detailContent}>
            {extension.description.length > 0 && <Text style={[styles.body, readingSurface, { color: colors.ink }]}>{extension.description}</Text>}
            {extension.settings && transport?.openSettings && <Action colors={colors} label={mobileMessage(locale, "extension.settings")}
              disabled={!extension.installed || selectedBusy || mutation !== undefined || pending.length > 0}
              onPress={() => { const active = transportRef.current; if (active) { setLibraryView(undefined); setMainView({ ownerKey: active.ownerKey, extension, settings: true }); } }}
              testID="extensions.settings.open" />}
            {transport && <MobileExtensionPackages extension={extension} transport={transport} colors={colors} locale={locale}
              disabled={selectedBusy || mutation !== undefined || pending.length > 0 || visibleDirectory.refreshing}
              onChanged={catalog => {
                const visible = includeAvailable ? catalog : { ...catalog, extensions: catalog.extensions.filter(item => item.installed) };
                setDirectory({ ownerKey, status: "ready", refreshing: false, catalog: visible });
                closeDetail();
              }} />}
            <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale,
                extension.enabled ? "extension.enabled" : "extension.disabled")}</Text>
              {extension.version && <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale,
                "extension.version", { version: extension.version })}</Text>}
              {extension.author && <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale,
                "extension.author", { author: extension.author })}</Text>}
              <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "extension.setup")}: {setupState(extension, locale)}</Text>
              {extension.updateAvailable && <Text style={[styles.caption, { color: colors.accent }]}>{mobileMessage(locale,
                "extension.updateAvailable")}</Text>}
            </View>
            {extension.error && <Text accessibilityRole="alert" style={[styles.body, readingSurface, { color: colors.negative }]}>
              {mobileMessage(locale, "extension.extensionError", { error: extension.error })}
            </Text>}
            {extension.setup.error && <Text accessibilityRole="alert" style={[styles.body, readingSurface, { color: colors.negative }]}>
              {mobileMessage(locale, "extension.setupError", { error: extension.setup.error })}
            </Text>}

            {extension.mainView !== undefined && <>
              <Text style={[styles.section, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.mainView")}</Text>
              <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}
                testID="extensions.mainView.entry">
                <View style={styles.controlRow}>
                  <View style={styles.grow}>
                    <Text style={[styles.label, { color: colors.ink }]}>{extension.mainView.title
                      ?? mobileMessage(locale, "extension.mainView")}</Text>
                    <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale,
                      mobileExtensionMainViewReady(extension)
                        ? "extension.mainViewReadyBody"
                        : "extension.mainViewNotReadyBody")}</Text>
                  </View>
                  <Action label={mobileMessage(locale, "extension.mainViewOpen")} colors={colors}
                    disabled={!mobileExtensionMainViewReady(extension) || selectedBusy
                      || mutation !== undefined || pending.length > 0}
                    onPress={() => {
                      const currentTransport = transportRef.current;
                      if (!currentTransport || !mobileExtensionMainViewReady(extension)) return;
                      setLibraryView(undefined);
                      setMainView({ ownerKey: currentTransport.ownerKey, extension });
                    }} testID="extensions.mainView.open" />
                </View>
              </View>
            </>}

            {extension.library !== undefined && <>
              <Text style={[styles.section, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.library")}</Text>
              <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}
                testID="extensions.library.entry">
                <View style={styles.controlRow}>
                  <View style={styles.grow}>
                    <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale, "extension.libraryTitle")}</Text>
                    <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale,
                      mobileExtensionLibraryReady(extension)
                        ? "extension.libraryReadyBody"
                        : "extension.libraryNotReadyBody")}</Text>
                  </View>
                  <Action label={mobileMessage(locale, "extension.libraryManage")} colors={colors}
                    disabled={!mobileExtensionLibrarySupported(extension) || selectedBusy
                      || mutation !== undefined || pending.length > 0}
                    onPress={() => {
                      const currentTransport = transportRef.current;
                      if (!currentTransport || !mobileExtensionLibrarySupported(extension)) return;
                      setMainView(undefined);
                      setLibraryView({ ownerKey: currentTransport.ownerKey, extension });
                    }} testID="extensions.library.open" />
                </View>
              </View>
            </>}

            <Text style={[styles.section, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.controls")}</Text>
            {transport && extension.installed && <MobileExtensionTaskPreferences key={`${transport.ownerKey}:${extension.extensionId}`} extension={extension} transport={transport} colors={colors} locale={locale} disabled={selectedBusy || pending.length > 0} />}
            <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <View style={styles.controlRow}>
                <View style={styles.grow}>
                  <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale,
                    extension.enabled ? "extension.enabled" : "extension.disabled")}</Text>
                </View>
                <Action label={mobileMessage(locale, extension.enabled ? "extension.disable" : "extension.enable")}
                  colors={colors} disabled={!extension.installed || mutation !== undefined || pending.length > 0}
                  onPress={() => changeExtension(extension, "enabled", !extension.enabled)}
                  testID="extensions.enabled" />
              </View>
              {extension.sidebarSupported && <View style={styles.controlRow}>
                <View style={styles.grow}>
                  <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale,
                    extension.sidebarVisible ? "extension.sidebarVisible" : "extension.sidebarHidden")}</Text>
                </View>
                <Action label={mobileMessage(locale, extension.sidebarVisible ? "extension.hideSidebar" : "extension.showSidebar")}
                  colors={colors} disabled={mutation !== undefined || pending.length > 0}
                  onPress={() => changeExtension(extension, "sidebar", !extension.sidebarVisible)}
                  testID="extensions.sidebar" />
              </View>}
              {selectedBusy && <View style={styles.progress} accessibilityLiveRegion="polite">
                <ActivityIndicator color={colors.accent} />
                <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "extension.changing")}</Text>
              </View>}
            </View>

            <Text style={[styles.section, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.setupSection")}</Text>
            <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}
              testID="extensions.setup">
              <View style={styles.controlRow}>
                <View style={styles.grow}>
                  <Text style={[styles.label, { color: colors.ink }]}>{setupState(extension, locale)}</Text>
                  <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale,
                    "extension.setupRevision", { revision: extension.setup.revision.toString(10) })}</Text>
                </View>
                {setupStartable && <Action label={mobileMessage(locale,
                  extension.setup.state === "required" ? "extension.beginSetup" : "common.retry")}
                  colors={colors} disabled={selectedBusy || pending.length > 0}
                  onPress={() => runExtensionMutation(extension, "setup", (current, signal) =>
                    current.beginSetup(extension, signal))} testID="extensions.setup.begin" />}
              </View>
              {extension.setup.state === "required" && <Text style={[styles.body, { color: colors.muted }]}>
                {mobileMessage(locale, "extension.setupRequiredBody")}
              </Text>}
              {extension.setup.state === "cancelled" && <Text style={[styles.body, { color: colors.muted }]}>
                {mobileMessage(locale, "extension.setupCancelledBody")}
              </Text>}
              {extension.setup.state === "failed" && <Text style={[styles.body, { color: colors.muted }]}>
                {mobileMessage(locale, "extension.setupFailedBody")}
              </Text>}
              {extension.setup.state === "notRequired" && <Text style={[styles.body, { color: colors.muted }]}>
                {mobileMessage(locale, "extension.setupNotRequiredBody")}
              </Text>}
              {extension.setup.state === "ready" && <>
                <Text style={[styles.body, { color: colors.muted }]}>{mobileMessage(locale, "extension.setupReadyBody")}</Text>
                {extension.setup.fields.map(field => field.selectedModel !== undefined && <Text key={field.fieldId} style={[styles.body, { color: colors.ink }]}>
                  {mobileMessage(locale, "extension.localEngineModel", { engine: field.fieldId.slice("task-engine-model:".length) })} · {field.selectedModel || mobileMessage(locale, "extension.noModelAccess")}
                </Text>)}
                <View style={styles.actionRow}>
                  <Action label={mobileMessage(locale, "extension.revokeSetup")} colors={colors}
                    disabled={selectedBusy || pending.length > 0} testID="extensions.setup.revoke"
                    onPress={() => Alert.alert(
                      mobileMessage(locale, "extension.revokeSetupTitle"),
                      mobileMessage(locale, "extension.revokeSetupBody"),
                      [
                        { text: mobileMessage(locale, "common.cancel"), style: "cancel" },
                        { text: mobileMessage(locale, "extension.revokeSetup"), style: "destructive", onPress: () => {
                          runExtensionMutation(extension, "setup", (current, signal) => current.revokeSetup(extension, signal));
                        } }
                      ]
                    )} />
                </View>
              </>}
              {extension.setup.state === "inProgress" && <>
                <View style={styles.setupFields}>{extension.setup.fields.map((field) => {
                  if (field.selectedModel !== undefined) return <View key={field.fieldId}
                    style={[styles.setupField, { borderColor: colors.border }]} testID={`extensions.setup.field.${field.fieldId}`}>
                    <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale, "extension.localEngineModel", {
                      engine: field.fieldId.slice("task-engine-model:".length)
                    })}</Text>
                    <Text style={[styles.body, { color: colors.muted }]}>{mobileMessage(locale,
                      field.options.length ? "extension.localModelNotice" : "extension.noLocalModels")}</Text>
                    <View style={styles.actionRow}>{["", ...field.options].map((option, index) => <Action
                      key={option} label={option || mobileMessage(locale, "extension.noModelAccess")} colors={colors}
                      selected={field.selectedModel === option} disabled={selectedBusy || pending.length > 0 || field.selectedModel === option}
                      testID={`extensions.setup.model.${field.fieldId}.${index}`}
                      onPress={() => runExtensionMutation(extension, "setup", (current, signal) =>
                        current.submitSetupInteraction(extension, field.fieldId, option, signal))} />)}</View>
                  </View>;
                  const value = setupValues[field.fieldId] ?? "";
                  const secret = field.kind === "secret" || field.kind === "oauth";
                  const credentialKind: MobileExtensionCredentialKind = field.kind === "oauth"
                    ? "oauth"
                    : credentialKinds[field.fieldId] ?? "apiKey";
                  return <View key={field.fieldId} style={[styles.setupField, { borderColor: colors.border }]}
                    testID={`extensions.setup.field.${field.fieldId}`}>
                    <View style={styles.controlRow}>
                      <View style={styles.grow}>
                        <Text style={[styles.label, { color: colors.ink }]}>{field.label}</Text>
                        <Text style={[styles.caption, { color: colors.muted }]}>{[
                          mobileMessage(locale, field.required ? "extension.setupRequired" : "extension.setupOptional"),
                          mobileMessage(locale, field.configured ? "extension.configured" : "extension.notConfigured")
                        ].join(" · ")}</Text>
                      </View>
                      {field.kind === "confirmation" && <Action label={mobileMessage(locale,
                        field.configured ? "extension.withdrawConfirmation" : "extension.confirmSetup")}
                        colors={colors} selected={field.configured} disabled={selectedBusy || pending.length > 0}
                        onPress={() => runExtensionMutation(extension, "setup", (current, signal) =>
                          current.submitSetupInteraction(extension, field.fieldId, !field.configured, signal))}
                        testID={`extensions.setup.confirm.${field.fieldId}`} />}
                    </View>
                    {field.description.length > 0 && <Text style={[styles.body, { color: colors.muted }]}>{field.description}</Text>}
                    {field.kind !== "confirmation" && <>
                      {field.kind === "secret" && <View style={styles.actionRow}>
                        {(["apiKey", "headerSecret", "oauth"] as const).map((candidate) => <Action
                          key={candidate} label={mobileMessage(locale, `extension.credential.${candidate}`)}
                          colors={colors} selected={credentialKind === candidate}
                          disabled={selectedBusy || pending.length > 0}
                          onPress={() => setCredentialKinds((current) => ({ ...current, [field.fieldId]: candidate }))}
                          testID={`extensions.setup.kind.${field.fieldId}.${candidate}`} />)}
                      </View>}
                      {field.options.length > 0
                        ? <View style={styles.actionRow}>{field.options.map((option) => <Action key={option}
                          label={option} colors={colors} selected={value === option}
                          disabled={selectedBusy || pending.length > 0}
                          onPress={() => setSetupValues((current) => ({ ...current, [field.fieldId]: option }))} />)}</View>
                        : <TextInput accessibilityLabel={field.label} autoCapitalize="none" autoCorrect={false}
                          secureTextEntry={secret} value={value}
                          maxLength={secret ? 64 * 1024 : 8_192}
                          onChangeText={(next) => setSetupValues((current) => ({ ...current, [field.fieldId]: next }))}
                          editable={!selectedBusy && pending.length === 0}
                          placeholder={mobileMessage(locale, secret ? "extension.credentialPlaceholder" : "extension.valuePlaceholder")}
                          placeholderTextColor={colors.muted}
                          style={[styles.setupInput, { color: colors.ink, borderColor: colors.border,
                            backgroundColor: colors.background }]}
                          testID={`extensions.setup.input.${field.fieldId}`} />}
                      <View style={styles.actionRow}>
                        <Action label={mobileMessage(locale, "common.save")} colors={colors}
                          disabled={selectedBusy || pending.length > 0 || value.trim().length === 0}
                          onPress={() => {
                            if (secret) {
                              setSetupValues((current) => ({ ...current, [field.fieldId]: "" }));
                              runExtensionMutation(extension, "setup", (current, signal) =>
                                current.saveSetupCredential(extension, field.fieldId, credentialKind, value, signal));
                            } else {
                              runExtensionMutation(extension, "setup", (current, signal) =>
                                current.submitSetupInteraction(extension, field.fieldId, value, signal));
                            }
                          }} testID={`extensions.setup.save.${field.fieldId}`} />
                      </View>
                    </>}
                  </View>;
                })}</View>
                <View style={styles.actionRow}>
                  <Action label={mobileMessage(locale, "extension.cancelSetup")} colors={colors}
                    disabled={selectedBusy || pending.length > 0}
                    onPress={() => runExtensionMutation(extension, "setup", (current, signal) =>
                      current.cancelSetup(extension, signal))} testID="extensions.setup.cancel" />
                  <Action label={mobileMessage(locale, "extension.completeSetup")} colors={colors}
                    disabled={selectedBusy || pending.length > 0 || !setupComplete}
                    onPress={() => runExtensionMutation(extension, "setup", (current, signal) =>
                      current.completeSetup(extension, signal))} testID="extensions.setup.complete" />
                </View>
              </>}
            </View>
            {pending.map((receipt) => <View key={receipt.operationId} accessibilityRole="alert"
              style={[styles.notice, styles.receipt, { backgroundColor: colors.surface, borderColor: colors.negative }]}>
              <Text style={[styles.body, { color: colors.negative }]}>{mobileMessage(locale,
                receipt.state === "unknown" ? "extension.receiptUnknown" : "extension.receiptAccepted")}</Text>
              <Text selectable style={[styles.caption, { color: colors.muted }]}>{receipt.operationId}</Text>
              <View style={styles.actionRow}>
                <Action label={mobileMessage(locale, "extension.checkReceipt")} colors={colors}
                  disabled={mutation !== undefined} onPress={() => checkReceipt(extension.extensionId, receipt.operationId, false)} />
                {receipt.state === "unknown" && <Action label={mobileMessage(locale, "common.verifyClear")} colors={colors}
                  disabled={mutation !== undefined} onPress={() => Alert.alert(
                    mobileMessage(locale, "extension.clearReceiptTitle"),
                    mobileMessage(locale, "extension.clearReceiptBody"),
                    [{ text: mobileMessage(locale, "common.cancel"), style: "cancel" },
                      { text: mobileMessage(locale, "common.verifyClear"), onPress: () => {
                        checkReceipt(extension.extensionId, receipt.operationId, true);
                      } }]
                  )} />}
              </View>
            </View>)}
            {mutationError && <View accessibilityRole="alert"
              style={[styles.notice, styles.receipt, { backgroundColor: colors.surface, borderColor: colors.negative }]}>
              <Text style={[styles.body, { color: colors.negative }]}>{mobileMessage(locale,
                "extension.changeFailed", { error: mutationError })}</Text>
            </View>}

            <Text style={[styles.section, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.capabilities")}</Text>
            <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Capability label={mobileMessage(locale, "extension.mainView")} available={extension.mainView !== undefined}
                colors={colors} locale={locale} />
              <Capability label={mobileMessage(locale, "extension.library")} available={extension.library !== undefined}
                colors={colors} locale={locale} />
              <Capability label={mobileMessage(locale, "extension.taskUse")} available={extension.useSupported}
                colors={colors} locale={locale} />
            </View>

            <Text style={[styles.section, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.tools", {
              count: extension.tools.length
            })}</Text>
            {extension.tools.length === 0
              ? <Text style={[styles.body, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.noTools")}</Text>
              : extension.tools.map((tool) => <View key={tool.name}
                style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                <Text style={[styles.label, { color: colors.ink }]}>{tool.name}</Text>
                {tool.description.length > 0 && <Text style={[styles.caption, { color: colors.muted }]}>{tool.description}</Text>}
              </View>)}

            <Text style={[styles.section, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.permissions", {
              count: extension.permissions.length
            })}</Text>
            {extension.permissions.length === 0
              ? <Text style={[styles.body, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.noPermissions")}</Text>
              : extension.permissions.map((permission) => <View key={permission.permissionId}
                style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                <Text style={[styles.label, { color: colors.ink }]}>{permission.label}</Text>
                {permission.description.length > 0 && <Text style={[styles.caption, { color: colors.muted }]}>{permission.description}</Text>}
                <Text style={[styles.caption, { color: colors.muted }]}>{[
                  mobileMessage(locale, permission.required ? "extension.permission.required" : "extension.permission.optional"),
                  mobileMessage(locale, permission.granted ? "extension.permission.granted" : "extension.permission.notGranted")
                ].join(" · ")}</Text>
                {transport?.reviewHostUi && mobileHostUiPermission(extension) === permission && <MobilePluginControlReview
                  key={JSON.stringify([transport.ownerKey, mobileExtensionKey(extension)])}
                  colors={colors} locale={locale} extension={extension} disabled={selectedBusy || pending.length > 0}
                  onDecision={value => runExtensionMutation(extension, "setup", (current, signal) =>
                    current.reviewHostUi!(extension, value, signal))} />}
              </View>)}

            <Text style={[styles.section, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.commands", {
              count: extension.commands.length
            })}</Text>
            {extension.commands.length === 0
              ? <Text style={[styles.body, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "extension.noCommands")}</Text>
              : extension.commands.map((command) => <View key={command.name}
                style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                <View style={styles.controlRow}>
                  <View style={styles.grow}>
                    <Text style={[styles.label, { color: colors.ink }]}>/{command.name}</Text>
                    {command.description.length > 0 && <Text style={[styles.caption, { color: colors.muted }]}>{command.description}</Text>}
                  </View>
                  <Action label={mobileMessage(locale, "extension.useCommand", { command: command.name })}
                    colors={colors} disabled={!mobileExtensionUseReady(extension) || selectedBusy
                      || mutation !== undefined || useBusy || pending.length > 0}
                    onPress={() => openUseSelection(extension, command)}
                    testID={`extensions.command.use.${command.name}`} />
                </View>
                {!mobileExtensionUseReady(extension) && <Text style={[styles.caption, { color: colors.muted }]}>
                  {mobileMessage(locale, "extension.useSetupRequired")}
                </Text>}
              </View>)}
          </ScrollView>}
  </View>;

  const visibleUseSelection = useSelection !== undefined && (useSelection.ownerKey === ownerKey || useBusy)
    ? useSelection
    : undefined;
  const newTaskRuntimeAvailable = visibleUseSelection !== undefined
    && taskChoices.some((choice) => choice.sessionId === visibleUseSelection.command.sessionId);

  return <>
    <View style={[styles.screen, { backgroundColor: colors.canvas ?? colors.background }]}>
      {wide ? <View style={styles.wide}>{directoryPane}{visibleLibrary && transport
        ? <MobileExtensionLibrary colors={colors} extension={visibleLibrary.extension} locale={locale}
          transport={transport} onBack={() => setLibraryView(undefined)} />
        : visibleMainView && transport
          ? <MobileExtensionMainView colors={colors} extension={visibleMainView.extension} locale={locale}
            transport={transport} settings={visibleMainView.settings === true} onBack={() => setMainView(undefined)}
            onOpenLibrary={() => { setMainView(undefined); setLibraryView({ ownerKey: transport.ownerKey, extension: visibleMainView.extension }); }} />
          : detailPane}</View>
        : visibleLibrary && transport
          ? <MobileExtensionLibrary colors={colors} extension={visibleLibrary.extension} locale={locale}
            transport={transport} onBack={() => setLibraryView(undefined)} />
          : visibleMainView && transport
            ? <MobileExtensionMainView colors={colors} extension={visibleMainView.extension} locale={locale}
              transport={transport} settings={visibleMainView.settings === true} onBack={() => setMainView(undefined)}
              onOpenLibrary={() => { setMainView(undefined); setLibraryView({ ownerKey: transport.ownerKey, extension: visibleMainView.extension }); }} />
            : visibleDetail.extensionId ? detailPane : directoryPane}
    </View>
    <Modal visible={visibleUseSelection !== undefined} transparent animationType="fade"
      onRequestClose={() => { if (!useBusy) closeUseSelection(); }}>
      <View style={styles.modalBackdrop}>
        {visibleUseSelection && <View style={[styles.useSheet, {
          backgroundColor: colors.background,
          borderColor: colors.border
        }]} testID="extensions.command.destination">
          <View style={styles.header}>
            <View style={styles.grow}>
              <Text style={[styles.heading, { color: colors.ink }]}>{mobileMessage(locale,
                "extension.useTitle", { command: visibleUseSelection.command.name })}</Text>
              <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale,
                "extension.useDescription")}</Text>
            </View>
            <Action label={mobileMessage(locale, "common.cancel")} colors={colors}
              disabled={useBusy} onPress={closeUseSelection} />
          </View>
          <ScrollView contentContainerStyle={styles.useContent}>
            <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <View style={styles.controlRow}>
                <View style={styles.grow}>
                  <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale, "common.newTask")}</Text>
                  <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale,
                    newTaskRuntimeAvailable
                      ? "extension.useNewTaskBody"
                      : "extension.useRuntimeRequired")}</Text>
                </View>
                <Action label={mobileMessage(locale, "extension.useNewTask")}
                  colors={colors} disabled={useBusy || !newTaskRuntimeAvailable}
                  onPress={() => runCommandHandoff({ kind: "newTask" })}
                  testID="extensions.command.newTask" />
              </View>
            </View>

            <Text style={[styles.section, { color: colors.muted }]}>{mobileMessage(locale,
              "extension.useExistingTasks", { count: taskChoices.length })}</Text>
            <View style={[styles.search, styles.useSearch, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <TextInput accessibilityLabel={mobileMessage(locale, "extension.useSearchTasks")}
                autoCorrect={false} value={taskQuery} onChangeText={setTaskQuery}
                editable={!useBusy} placeholder={mobileMessage(locale, "extension.useSearchTasks")}
                placeholderTextColor={colors.muted} style={[styles.searchInput, { color: colors.ink }]} />
              {taskQuery.length > 0 && <Action label={mobileMessage(locale, "common.clear")}
                colors={colors} disabled={useBusy} onPress={() => setTaskQuery("")} />}
            </View>
            {filteredTaskChoices.length === 0
              ? <Text style={[styles.body, { color: colors.muted }]}>{mobileMessage(locale,
                taskQuery.trim().length > 0 ? "extension.useNoTaskResults" : "extension.useNoTasks")}</Text>
              : filteredTaskChoices.map((choice) => <View key={choice.sessionId}
                style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                <View style={styles.controlRow}>
                  <View style={styles.grow}>
                    <Text style={[styles.label, { color: colors.ink }]}>{choice.displayName}</Text>
                    <Text style={[styles.caption, { color: colors.muted }]}>{choice.targetName}</Text>
                  </View>
                  <Action label={mobileMessage(locale, "extension.useCommandIn", {
                    command: visibleUseSelection.command.name,
                    task: choice.displayName
                  })} colors={colors} disabled={useBusy}
                  onPress={() => runCommandHandoff({ kind: "task", sessionId: choice.sessionId })}
                  testID={`extensions.command.task.${choice.sessionId}`} />
                </View>
              </View>)}
            {useBusy && <View style={styles.progress} accessibilityLiveRegion="polite">
              <ActivityIndicator color={colors.accent} />
              <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "extension.useWorking")}</Text>
            </View>}
            {useError && <View accessibilityRole="alert"
              style={[styles.notice, styles.receipt, { backgroundColor: colors.surface, borderColor: colors.negative }]}>
              <Text style={[styles.body, { color: colors.negative }]}>{mobileMessage(locale,
                "extension.useFailed", { error: useError })}</Text>
            </View>}
          </ScrollView>
        </View>}
      </View>
    </Modal>
  </>;
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  wide: { flex: 1, flexDirection: "row" },
  pane: { flex: 1, minWidth: 0 },
  directoryPane: { maxWidth: 420 },
  detailPane: { borderLeftWidth: StyleSheet.hairlineWidth },
  header: { alignItems: "center", flexDirection: "row", gap: 12, minHeight: 64, padding: 12 },
  grow: { flex: 1, minWidth: 0 },
  title: { fontSize: 22, fontWeight: "700" },
  heading: { fontSize: 18, fontWeight: "700" },
  label: { fontSize: 16, fontWeight: "600" },
  body: { fontSize: 15, lineHeight: 21 },
  caption: { fontSize: 13, lineHeight: 18 },
  section: { fontSize: 13, fontWeight: "700", letterSpacing: 0.4, marginTop: 8, textTransform: "uppercase" },
  centered: { alignItems: "center", flex: 1, gap: 12, justifyContent: "center", padding: 24 },
  centeredText: { maxWidth: 360, textAlign: "center" },
  action: { alignItems: "center", borderRadius: mobileRadius.control, borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center", minHeight: 44, minWidth: 44, paddingHorizontal: 12 },
  actionText: { fontSize: 14, fontWeight: "600" },
  disabled: { opacity: 0.45 },
  computerFilters: { marginHorizontal: 12, marginBottom: 8 },
  computerFilterActions: { gap: 8 },
  notice: { borderRadius: mobileRadius.panel, borderWidth: StyleSheet.hairlineWidth, marginHorizontal: 12, marginBottom: 8, padding: 12 },
  search: { alignItems: "center", borderRadius: mobileRadius.control, borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row", gap: 8, marginHorizontal: 12, marginBottom: 8, paddingLeft: 12 },
  searchInput: { flex: 1, fontSize: 15, minHeight: 44, minWidth: 0 },
  rows: { gap: 8, padding: 12 },
  emptyList: { flexGrow: 1 },
  row: { alignItems: "center", borderRadius: mobileRadius.panel, borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row", gap: 12, minHeight: 82, padding: 12 },
  monogram: { alignItems: "center", borderRadius: mobileRadius.control, height: 48, justifyContent: "center", width: 48 },
  monogramText: { fontSize: 14, fontWeight: "700" },
  chevron: { fontSize: 28 },
  detailContent: { gap: 12, padding: 16 },
  card: { borderRadius: mobileRadius.panel, borderWidth: StyleSheet.hairlineWidth, gap: 4, padding: 14 },
  setupFields: { gap: 12 },
  setupField: { borderTopWidth: StyleSheet.hairlineWidth, gap: 10, paddingTop: 12 },
  setupInput: { borderRadius: mobileRadius.control, borderWidth: StyleSheet.hairlineWidth, fontSize: 15, minHeight: 46,
    paddingHorizontal: 12, paddingVertical: 10 },
  capability: { alignItems: "center", flexDirection: "row", gap: 12, minHeight: 30 },
  controlRow: { alignItems: "center", flexDirection: "row", gap: 12, minHeight: 52 },
  progress: { alignItems: "center", flexDirection: "row", gap: 8, minHeight: 44 },
  receipt: { marginHorizontal: 0, marginBottom: 0, gap: 8 },
  actionRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  modalBackdrop: { alignItems: "center", backgroundColor: "rgba(16, 18, 24, 0.48)", flex: 1,
    justifyContent: "flex-end", padding: 12 },
  useSheet: { borderTopLeftRadius: mobileRadius.sheet, borderTopRightRadius: mobileRadius.sheet, borderWidth: StyleSheet.hairlineWidth, maxHeight: "88%", maxWidth: 680,
    overflow: "hidden", width: "100%" },
  useContent: { gap: 10, padding: 16 },
  useSearch: { marginHorizontal: 0, marginBottom: 0 }
});
