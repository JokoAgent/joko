import { modelSelectionAliases, visibleSelectionAliases } from "../model-selection-alias.js";
import {
  Bot,
  Check,
  ChevronDown,
  Layers,
  Plus,
  Search,
  SlidersHorizontal,
  Star,
  Unplug,
  X,
  Zap
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import type { CSSProperties, JSX, KeyboardEvent, MouseEvent, RefObject } from "react";
import { createPortal } from "react-dom";

import {
  addModelFavorite,
  isModelVisible,
  readModelConfiguration,
  defaultModelEffort,
  preferredModelEffort,
  removeModelFavorite,
  seedModelFavorite,
  setModelConfiguration,
  setModelPickerLayout,
  updateModelFavorite,
  useModelPickerLayout,
  useModelPickerOwnerPreferences,
  providerPreferenceKey,
  type ModelFavoriteConfiguration,
  type ModelPickerLayout
} from "../model-picker-preferences.js";
import type {
  ModelFavoriteMutationView,
  ModelFavoriteSettingsView,
  ModelView
} from "../model.js";
import { randomUuid } from "../web-crypto.js";
import { resolveModelSpeed } from "../model-speed.js";
import { isConversationModel, isRoutableConversationModel } from "../model-capabilities.js";
import { applyProviderDisplayOrder } from "../provider-display-order.js";
import { modelSourceLabel, modelSourceSelectable } from "../model-source-catalog.js";
import { foldDuplicateSubscriptionModels, modelWindowWarning, type ModelSwitchContext } from "@joko/contracts";
import { placeModelPickerConfigFlyout, type ModelPickerConfigFlyoutRect } from "./model-picker-config-flyout.js";
import type { Translator } from "./types.js";
import { Button, IconButton, Tip, cx, CheckboxControl } from "./ui.js";
import { MorphPopover } from "./MorphPopover.js";

export interface ModelPickerSelection {
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly favoriteUid?: string;
}

export interface ModelPickerProps {
  readonly models: readonly ModelView[];
  readonly ownerId: string | undefined;
  readonly value: ModelPickerSelection | undefined;
  readonly t: Translator;
  readonly onSelect: (value: ModelPickerSelection | undefined) => void | Promise<void>;
  /** Called after a committed selection so an adjacent composer can reclaim focus. */
  readonly onSelectionFocus?: (canRestoreFocus: () => boolean) => void;
  readonly onOpen?: () => void | Promise<void>;
  /** Opens the capability-owned Provider configuration or recovery surface. */
  readonly onConnectSource?: (destination?: "#/settings/providers" | "#/settings/sharing") => void;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly allowDefault?: boolean;
  readonly defaultLabel?: string;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly seedDefault?: ModelPickerSelection;
  readonly favoriteSettings?: ModelFavoriteSettingsView;
  readonly providerOrder?: readonly string[];
  readonly onMutateFavorite?: (change: ModelFavoriteMutationView, expectedRevision: bigint) => Promise<void>;
  readonly effortEnabled?: boolean;
  readonly fastEnabled?: boolean;
  readonly useMorphPopover?: boolean;
  readonly retainCurrentSource?: boolean;
  readonly taskGroups?: { readonly choices: readonly { readonly id: string; readonly name: string; readonly quotaLabel?: string }[];
    readonly selectedId?: string; readonly revision?: bigint; readonly select: (id: string) => Promise<void> };
  readonly switchContext?: ModelSwitchContext;
  readonly providerGroupUsage?: {
    readonly group: { readonly backendId: string; readonly providerId: string };
    readonly memberRoute?: { readonly backendId: string; readonly providerId: string };
    readonly nodeName: string;
    readonly quotaReadable: boolean;
    readonly usedPercent?: number;
    readonly resetAt?: number;
  };
}

interface PickerRow {
  readonly key: string;
  readonly model: ModelView;
  readonly favorite?: ModelFavoriteConfiguration;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
}

interface RowConfiguration {
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
}

interface BinaryThinkingEfforts {
  readonly disabled: string;
  readonly enabled: string;
}

type RailSelection = "favorites" | "all" | `provider:${string}`;

export function ModelPicker({
  models,
  ownerId,
  value,
  t,
  onSelect,
  onSelectionFocus,
  onOpen,
  onConnectSource,
  disabled = false,
  disabledReason,
  allowDefault = false,
  defaultLabel,
  ariaLabel,
  className,
  seedDefault,
  favoriteSettings,
  onMutateFavorite,
  providerOrder,
  effortEnabled = true,
  fastEnabled = true,
  useMorphPopover = false,
  switchContext,
  providerGroupUsage,
  taskGroups,
  retainCurrentSource = false
}: ModelPickerProps): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const configFlyoutRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const focusedGroup = useRef<HTMLDivElement | null>(null);
  const feedbackTimerRef = useRef<number | undefined>(undefined);
  const pendingFocusRef = useRef<(() => void) | undefined>(undefined);
  const listboxId = useId();
  const layout = useModelPickerLayout();
  const preferences = useModelPickerOwnerPreferences(ownerId);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [rail, setRail] = useState<RailSelection>("all");
  const [activeRowKey, setActiveRowKey] = useState<string>();
  const [configRowKey, setConfigRowKey] = useState<string>();
  const [justFavoritedKey, setJustFavoritedKey] = useState<string>();
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [favoriteError, setFavoriteError] = useState(false);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [selectionError, setSelectionError] = useState(false);
  const [panelStyle, setPanelStyle] = useState<CSSProperties>();
  const favoriteFlightRef = useRef(0);
  const favoriteSeedAttemptRef = useRef<string | undefined>(undefined);
  const selectionBusyRef = useRef(false);
  const favoriteOwnerRef = useRef(ownerId);
  const favorites = favoriteSettings?.favorites ?? preferences.favorites;
  const favoritesSeeded = favoriteSettings?.seeded ?? preferences.seeded;
  const remoteFavorites = favoriteSettings !== undefined && onMutateFavorite !== undefined;

  const modelsByKey = useMemo(() => new Map(models.map((model) => [modelKey(model), model] as const)), [models]);
  const aliases = useMemo(() => modelSelectionAliases(models, preferences), [models, preferences]);
  const visibleModels = useMemo(() => visibleSelectionAliases(models.filter((model) =>
    isRoutableConversationModel(model)
    && (modelSourceSelectable(model) || retainCurrentSource && value !== undefined && modelKey(model) === modelKey(value))
    && isModelVisible(preferences, model.backendId, model.providerId, model.modelId, model.defaultVisible ?? true)
  ), aliases, value), [models, preferences, retainCurrentSource, value, aliases]);
  const routableModels = useMemo(() => models.filter(model => isRoutableConversationModel(model) && modelSourceSelectable(model)), [models]);
  const selectedModel = value === undefined ? undefined : modelsByKey.get(modelKey(value));
  const selectedModelUnavailable = value !== undefined
    && (selectedModel === undefined || !isRoutableConversationModel(selectedModel));
  const connectSourceRequired = routableModels.length === 0 && !taskGroups?.choices.length && onConnectSource !== undefined;
  const providerGroups = useMemo(() => {
    const groups = new Map<string, { readonly id: string; readonly backendId: string; readonly providerId: string; readonly name: string; readonly models: ModelView[] }>();
    for (const model of visibleModels) {
      const id = providerPreferenceKey(model.backendId, model.providerId);
      const group = groups.get(id) ?? { id, backendId: model.backendId, providerId: model.providerId, name: modelSourceLabel(model), models: [] };
      group.models.push(model);
      groups.set(id, group);
    }
    return applyProviderDisplayOrder([...groups.values()], providerOrder?.length ? providerOrder : preferences.providerOrder);
  }, [providerOrder, preferences.providerOrder, visibleModels]);
  const orderedVisibleModels = useMemo(
    () => providerGroups.flatMap((provider) => provider.models),
    [providerGroups]
  );

  useLayoutEffect(() => {
    if (favoriteOwnerRef.current === ownerId) return;
    favoriteOwnerRef.current = ownerId;
    favoriteFlightRef.current += 1;
    favoriteSeedAttemptRef.current = undefined;
    setFavoriteBusy(false);
    setFavoriteError(false);
    selectionBusyRef.current = false;
    setSelectionBusy(false);
    setSelectionError(false);
  }, [ownerId]);

  useEffect(() => {
    if (seedDefault === undefined || favoritesSeeded || favoriteBusy || favoriteError) return;
    const model = modelsByKey.get(modelKey(seedDefault));
    if (model === undefined || !model.available) return;
    const item = favoriteItem(model, effortEnabled ? seedDefault.effort : undefined, resolveModelSpeed(model, seedDefault.fastMode, fastEnabled));
    if (remoteFavorites) {
      const attempt = JSON.stringify([
        ownerId ?? "",
        favoriteSettings?.revision.toString() ?? "",
        item.backendId,
        item.providerId,
        item.modelId,
        item.effort ?? "",
        item.fast ?? false
      ]);
      if (favoriteSeedAttemptRef.current === attempt) return;
      favoriteSeedAttemptRef.current = attempt;
      void mutateRemoteFavorite({ kind: "seed", item });
      return;
    }
    seedModelFavorite(ownerId, {
      backendId: model.backendId,
      providerId: model.providerId,
      modelId: model.modelId,
      ...(!effortEnabled || seedDefault.effort === undefined ? {} : { effort: seedDefault.effort }),
      ...(item.fast ? { fast: item.fast } : {})
    });
  }, [effortEnabled, fastEnabled, favoriteBusy, favoriteError, favoritesSeeded, favoriteSettings?.revision, modelsByKey, ownerId, remoteFavorites, seedDefault]);

  const favoriteRows = useMemo(() => favorites.flatMap((favorite): PickerRow[] => {
    const model = modelsByKey.get(modelKey(favorite));
    if (model === undefined || !isConversationModel(model) || !modelSourceSelectable(model) || !model.available || model.routingEnabled === false || !isModelVisible(
      preferences,
      favorite.backendId,
      favorite.providerId,
      favorite.modelId,
      model.defaultVisible ?? true
    )) return [];
    const effort = effortEnabled ? validEffort(model, favorite.effort) : undefined;
    return [{
      key: `favorite:${favorite.uid}`,
      model,
      favorite,
      ...(effort === undefined ? {} : { effort }),
      fastMode: resolveModelSpeed(model, favorite.fast, fastEnabled)
    }];
  }), [effortEnabled, fastEnabled, favorites, modelsByKey, preferences]);

  const regularRows = useMemo(() => orderedVisibleModels.map((model): PickerRow => {
    const key = `model:${modelKey(model)}`;
    const selected = value !== undefined && model.backendId === value.backendId && model.providerId === value.providerId && model.modelId === value.modelId;
    const storedConfiguration = aliases.get(model) ?? readModelConfiguration(preferences, model.backendId, model.providerId, model.modelId);
    const configured = selected
      ? undefined
      : (storedConfiguration === undefined ? undefined : {
          ...(storedConfiguration.effort === undefined ? {} : { effort: storedConfiguration.effort }),
          fastMode: storedConfiguration.fast ?? false
        });
    const effort = effortEnabled
      ? selected ? validEffort(model, value.effort) : aliases.get(model)?.effort ?? preferredModelEffort(preferences, model)
      : undefined;
    return {
      key,
      model,
      ...(effort === undefined ? {} : { effort }),
      fastMode: resolveModelSpeed(model, configured?.fastMode ?? (selected ? value.fastMode : false), fastEnabled)
    };
  }), [orderedVisibleModels, preferences, value, effortEnabled, fastEnabled, aliases]);

  const filteredRows = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    const matches = (row: PickerRow): boolean => normalizedQuery.length === 0 || [
      row.model.name,
      row.model.modelId,
      ...(row.favorite ? [] : aliases.get(row.model)?.siblings.flatMap(item => [item.name, item.modelId]) ?? []),
      row.model.providerName,
      modelSourceLabel(row.model),
      row.model.providerId,
      row.effort ?? "",
      row.fastMode === "ultrafast" ? "ultrafast" : row.fastMode ? "fast" : ""
    ].some((field) => field.toLocaleLowerCase().includes(normalizedQuery));
    if (rail === "favorites") return favoriteRows.filter(matches);
    if (rail.startsWith("provider:")) {
      const providerId = rail.slice("provider:".length);
      return [...favoriteRows, ...regularRows].filter((row) => providerPreferenceKey(row.model.backendId, row.model.providerId) === providerId && matches(row));
    }
    const regular = regularRows.filter(matches);
    const listed = new Set(foldDuplicateSubscriptionModels(regular.map(row => row.model), value));
    return [...favoriteRows.filter(matches), ...regular.filter(row => listed.has(row.model))];
  }, [favoriteRows, query, rail, regularRows, value, aliases]);

  const rowsByKey = useMemo(() => new Map(filteredRows.map((row) => [row.key, row] as const)), [filteredRows]);
  const groupRevision = remoteFavorites && ownerId !== undefined && favoriteSettings.modelGroupIds
    ? taskGroups?.revision : undefined;
  const groupRows = useMemo(() => {
    if (!taskGroups || groupRevision === undefined || rail !== "all" && rail !== "favorites") return [];
    const saved = new Set(favoriteSettings?.modelGroupIds);
    const term = query.trim().toLocaleLowerCase();
    return taskGroups.choices.flatMap(group => {
      const favorite = saved.has(group.id);
      if (rail === "favorites" && !favorite || !group.name.toLocaleLowerCase().includes(term)) return [];
      return [{ key: `group:${group.id}`, group, favorite, selected: group.id === taskGroups.selectedId }];
    }).sort((a, b) => Number(b.favorite) - Number(a.favorite));
  }, [favoriteSettings?.modelGroupIds, groupRevision, query, rail, taskGroups]);
  const navigationRows = [...groupRows, ...filteredRows];
  const activeIndex = Math.max(0, navigationRows.findIndex((row) => row.key === activeRowKey));
  // A paired client can remove the focused row from Favorites. Keep keyboard
  // navigation inside this picker without stealing focus from another control.
  useLayoutEffect(() => {
    const previous = focusedGroup.current;
    if (!previous || previous.isConnected) return;
    focusedGroup.current = null;
    if (open && previous.ownerDocument.activeElement === previous.ownerDocument.body) searchRef.current?.focus();
  }, [groupRows, open]);
  const priceTiers = useMemo(() => priceTierMap(visibleModels), [visibleModels]);

  const updatePosition = useCallback((): void => {
    const trigger = triggerRef.current;
    if (trigger === null || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    if (window.innerWidth <= 640) {
      const width = Math.max(1, window.innerWidth - 16);
      const height = Math.max(1, window.innerHeight - 16);
      setPanelStyle({
        left: 8,
        right: 8,
        top: 8,
        bottom: 8,
        transformOrigin: "center bottom",
        "--morph-popover-scale-x": Math.max(0.04, Math.min(1, rect.width / width)),
        "--morph-popover-scale-y": Math.max(0.04, Math.min(1, rect.height / height))
      } as CSSProperties);
      return;
    }
    const width = layout === "original" ? 440 : layout === "classic" ? 620 : 680;
    const left = Math.max(12, Math.min(window.innerWidth - width - 12, rect.left));
    const opensAbove = rect.top >= Math.min(520, window.innerHeight * 0.58);
    const maxHeight = opensAbove ? Math.min(560, rect.top - 20) : Math.min(560, window.innerHeight - rect.bottom - 20);
    const morphStyle = {
      width,
      left,
      maxHeight,
      transformOrigin: `left ${opensAbove ? "bottom" : "top"}`,
      "--morph-popover-scale-x": Math.max(0.04, Math.min(1, rect.width / width)),
      "--morph-popover-scale-y": Math.max(0.04, Math.min(1, rect.height / Math.max(maxHeight, 1)))
    } as CSSProperties;
    setPanelStyle(opensAbove
      ? { ...morphStyle, bottom: Math.max(12, window.innerHeight - rect.top + 8) }
      : { ...morphStyle, top: rect.bottom + 8 });
  }, [layout]);

  const cancelFocus = useCallback(() => {
    pendingFocusRef.current?.();
    pendingFocusRef.current = undefined;
  }, []);
  const queueFocus = useCallback((focus: () => void, frame = false) => {
    cancelFocus();
    const owner = triggerRef.current?.ownerDocument.defaultView;
    if (!owner) return;
    const apply = () => { pendingFocusRef.current = undefined; focus(); };
    if (frame) {
      const id = owner.requestAnimationFrame(apply);
      pendingFocusRef.current = () => owner.cancelAnimationFrame(id);
    } else {
      const id = owner.setTimeout(apply, 0);
      pendingFocusRef.current = () => owner.clearTimeout(id);
    }
  }, [cancelFocus]);
  const close = useCallback((restoreFocus = true): void => {
    cancelFocus();
    setOpen(false);
    setQuery("");
    setConfigRowKey(undefined);
    setActiveRowKey(undefined);
    if (restoreFocus && !useMorphPopover) queueFocus(() => { if (triggerRef.current?.isConnected) triggerRef.current.focus(); });
  }, [cancelFocus, queueFocus, useMorphPopover]);

  const closeAfterSelection = (): void => {
    if (onSelectionFocus === undefined) {
      close();
      return;
    }
    const trigger = triggerRef.current;
    const canRestoreFocus = (): boolean => {
      if (!trigger?.isConnected || triggerRef.current !== trigger || favoriteOwnerRef.current !== ownerId) return false;
      const document = trigger.ownerDocument;
      const active = document.activeElement;
      return active === null || active === document.body || trigger.contains(active)
        || panelRef.current?.contains(active) === true || configFlyoutRef.current?.contains(active) === true;
    };
    const restoreFocus = canRestoreFocus();
    close(false);
    if (restoreFocus) queueFocus(() => {
      if (canRestoreFocus()) onSelectionFocus(canRestoreFocus);
    }, true);
  };

  useLayoutEffect(() => {
    if (!open || useMorphPopover) return;
    updatePosition();
    const update = (): void => updatePosition();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, updatePosition, useMorphPopover]);

  useEffect(() => {
    if (!open) return;
    const first = groupRows.find(row => row.selected) ?? filteredRows.find(row => isSelectedRow(row, value)) ?? navigationRows[0];
    setActiveRowKey(first?.key);
    if (useMorphPopover) return;
    queueFocus(() => { if (searchRef.current?.isConnected) searchRef.current.focus(); });
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node) || triggerRef.current?.contains(target) || panelRef.current?.contains(target) || configFlyoutRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [close, open, queueFocus, useMorphPopover]);

  useEffect(() => () => {
    if (feedbackTimerRef.current !== undefined) window.clearTimeout(feedbackTimerRef.current);
    cancelFocus();
  }, [cancelFocus]);

  useEffect(() => {
    if (activeRowKey === undefined) return;
    rowRefs.current.get(activeRowKey)?.scrollIntoView?.({ block: "nearest" });
  }, [activeRowKey]);

  const commitChange = (select: () => void | Promise<void>): void => {
    if (selectionBusyRef.current) return;
    setSelectionError(false);
    let result: void | Promise<void>;
    try { result = select(); }
    catch { setSelectionError(true); return; }
    if (result === undefined) { closeAfterSelection(); return; }
    const owner = ownerId;
    selectionBusyRef.current = true;
    setSelectionBusy(true);
    void result.then(() => { if (favoriteOwnerRef.current === owner) closeAfterSelection(); })
      .catch(() => { if (favoriteOwnerRef.current === owner) setSelectionError(true); })
      .finally(() => { if (favoriteOwnerRef.current === owner) { selectionBusyRef.current = false; setSelectionBusy(false); } });
  };

  const commitSelection = (selection: ModelPickerSelection | undefined): void => commitChange(() => onSelect(selection));

  const selectRow = (row: PickerRow): void => {
    if (!row.model.available) return;
    commitSelection({
      backendId: row.model.backendId,
      providerId: row.model.providerId,
      modelId: row.model.modelId,
      ...(row.effort === undefined ? {} : { effort: row.effort }),
      fastMode: resolveModelSpeed(row.model, row.fastMode, fastEnabled),
      ...(row.favorite === undefined ? {} : { favoriteUid: row.favorite.uid })
    });
  };

  const configureRow = (row: PickerRow, patch: Partial<RowConfiguration>): void => {
    if (favoriteBusy && row.favorite !== undefined) return;
    const effort = effortEnabled && patch.effort === undefined ? row.effort : effortEnabled ? validEffort(row.model, patch.effort) : undefined;
    const fastMode = resolveModelSpeed(row.model, patch.fastMode ?? row.fastMode, fastEnabled);
    if (row.favorite !== undefined) {
      if (remoteFavorites) {
        void mutateRemoteFavorite({
          kind: "replace",
          item: favoriteItem(row.model, effortEnabled ? effort : row.favorite.effort,
            fastEnabled ? fastMode : row.favorite.fast ?? false, row.favorite.uid)
        });
      } else {
        updateModelFavorite(ownerId, row.favorite.uid, {
          ...(effortEnabled ? { effort: effort ?? null } : {}),
          ...(fastEnabled ? { fast: fastMode } : {})
        });
      }
      return;
    }
    const saveConfiguration = (): void => {
      for (const model of aliases.get(row.model)?.siblings ?? [row.model]) {
        const stored = readModelConfiguration(preferences, model.backendId, model.providerId, model.modelId);
        setModelConfiguration(ownerId, model.backendId, model.providerId, model.modelId, {
          ...(effortEnabled ? { effort } : stored?.effort === undefined ? {} : { effort: stored.effort }),
          fast: fastEnabled ? fastMode : stored?.fast ?? false
        });
      }
    };
    if (!isSelectedRow(row, value)) { saveConfiguration(); return; }
    if (selectionBusyRef.current) return;
    let result: void | Promise<void>;
    try { result = onSelect({
      backendId: row.model.backendId,
      providerId: row.model.providerId,
      modelId: row.model.modelId,
      ...(effort === undefined ? {} : { effort }),
      fastMode
    }); } catch { setSelectionError(true); return; }
    if (result === undefined) { saveConfiguration(); return; }
    const owner = ownerId;
    selectionBusyRef.current = true; setSelectionBusy(true); setSelectionError(false);
    void result.then(() => { if (favoriteOwnerRef.current === owner) saveConfiguration(); })
      .catch(() => { if (favoriteOwnerRef.current === owner) setSelectionError(true); })
      .finally(() => { if (favoriteOwnerRef.current === owner) { selectionBusyRef.current = false; setSelectionBusy(false); } });
  };

  const toggleFavorite = (event: MouseEvent, row: PickerRow): void => {
    event.stopPropagation();
    if (favoriteBusy || !modelSourceSelectable(row.model)) return;
    if (row.favorite !== undefined) {
      if (remoteFavorites) void mutateRemoteFavorite({ kind: "remove", favoriteId: row.favorite.uid });
      else removeModelFavorite(ownerId, row.favorite.uid);
      if (configRowKey === row.key) setConfigRowKey(undefined);
      return;
    }
    const remoteItem = favoriteItem(row.model, row.effort, row.fastMode);
    if (remoteFavorites) {
      if (favorites.some((favorite) => sameFavoriteConfiguration(favorite, remoteItem))) return;
      void mutateRemoteFavorite({ kind: "add", item: remoteItem });
      setJustFavoritedKey(row.key);
      if (feedbackTimerRef.current !== undefined) window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = window.setTimeout(() => setJustFavoritedKey(undefined), 700);
      return;
    }
    const added = addModelFavorite(ownerId, {
      backendId: row.model.backendId,
      providerId: row.model.providerId,
      modelId: row.model.modelId,
      ...(row.effort === undefined ? {} : { effort: row.effort }),
      ...(row.fastMode ? { fast: row.fastMode } : {})
    });
    if (added === undefined) return;
    setJustFavoritedKey(row.key);
    if (feedbackTimerRef.current !== undefined) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => setJustFavoritedKey(undefined), 700);
  };

  async function mutateRemoteFavorite(change: ModelFavoriteMutationView): Promise<void> {
    if (!remoteFavorites || favoriteBusy || ownerId === undefined
      || favoriteSettings === undefined || onMutateFavorite === undefined) return;
    const token = ++favoriteFlightRef.current;
    const owner = ownerId;
    setFavoriteBusy(true);
    setFavoriteError(false);
    try {
      await onMutateFavorite(change, favoriteSettings.revision);
    } catch {
      if (favoriteFlightRef.current === token && favoriteOwnerRef.current === owner) {
        if (change.kind === "seed") favoriteSeedAttemptRef.current = undefined;
        setFavoriteError(true);
      }
    } finally {
      if (favoriteFlightRef.current === token && favoriteOwnerRef.current === owner) setFavoriteBusy(false);
    }
  }

  const handlePanelKey = (event: KeyboardEvent): void => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "ArrowLeft" && activeRowKey !== undefined) {
      event.preventDefault();
      const row = rowsByKey.get(activeRowKey);
      if (row !== undefined && (effortEnabled && row.model.efforts.length > 0 || fastEnabled && (row.model.supportsFast || row.model.supportsUltrafast))) {
        setConfigRowKey(activeRowKey);
        queueFocus(() => configFlyoutRef.current
          ?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled)")
          ?.focus(), true);
      }
      return;
    }
    if (event.key === "ArrowRight" && configRowKey !== undefined) {
      event.preventDefault();
      setConfigRowKey(undefined);
      searchRef.current?.focus();
      return;
    }
    const move = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (move !== 0 && navigationRows.length > 0) {
      event.preventDefault();
      const next = (activeIndex + move + navigationRows.length) % navigationRows.length;
      setActiveRowKey(navigationRows[next]?.key);
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setActiveRowKey(navigationRows[event.key === "Home" ? 0 : navigationRows.length - 1]?.key);
      return;
    }
    if (event.key === "Enter" && document.activeElement === searchRef.current) {
      const row = navigationRows[activeIndex];
      if (row !== undefined) {
        event.preventDefault();
        if ("group" in row) {
          if (taskGroups) commitChange(() => taskGroups.select(row.group.id));
        } else selectRow(row);
      }
    }
  };

  const selectedGroupName = value === undefined && taskGroups?.selectedId
    ? taskGroups.choices.find(group => group.id === taskGroups.selectedId)?.name ?? taskGroups.selectedId : undefined;
  const selectedLabel = selectedGroupName ?? (connectSourceRequired && value === undefined
    ? t("modelPicker.connectSource")
    : selectedModel?.name ?? (value === undefined ? defaultLabel ?? t("modelPicker.default") : value.modelId));
  const selectedEffortLabel = effortEnabled && selectedModel !== undefined && value?.effort !== undefined
    ? effortLabel(selectedModel, value.effort, t)
    : undefined;
  const selectedGroupUsage = value === undefined ? undefined : groupUsageText(value, providerGroupUsage, t);
  const activeRailGroup = rail.startsWith("provider:")
    ? providerGroups.find((group) => group.id === rail.slice("provider:".length))
    : undefined;
  const activeSource = activeRailGroup?.models.find((model) => model.source !== undefined)?.source;
  const uniformDeviceSource = rail === "all"
    && visibleModels.length > 0
    && visibleModels.every((model) => model.source?.kind === "device"
      && (model.source.nodeId || model.source.nodeName || model.source.displayName)
        === (visibleModels[0]!.source?.nodeId || visibleModels[0]!.source?.nodeName || visibleModels[0]!.source?.displayName))
    ? visibleModels[0]!.source
    : undefined;
  const browsedDeviceSource = activeSource?.kind === "device" ? activeSource : uniformDeviceSource;
  const browsedDeviceName = browsedDeviceSource !== undefined
    ? (browsedDeviceSource.nodeName || browsedDeviceSource.displayName)
    : undefined;
  const configureDestination: "#/settings/providers" | "#/settings/sharing" = activeSource?.kind === "share"
    ? "#/settings/sharing"
    : "#/settings/providers";
  const openConfigureModels = (): void => {
    if (onConnectSource === undefined) return;
    close(false);
    onConnectSource(configureDestination);
  };
  const panelContents = <>
      <header className="model-picker__header">
        <Search aria-hidden="true" />
        <input
          ref={searchRef}
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-expanded="true"
          aria-activedescendant={activeRowKey !== undefined && navigationRows[activeIndex]?.key === activeRowKey
            ? rowDomId(listboxId, activeRowKey) : undefined}
          placeholder={t("modelPicker.search")}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActiveRowKey(undefined); }}
        />
        <IconButton label={t("common.close")} onClick={() => close()}><X aria-hidden="true" /></IconButton>
      </header>
      <div className="model-picker__body">
        <nav className="model-picker__rail" aria-label={t("modelPicker.filters")}>
          <RailButton active={rail === "favorites"} label={t("modelPicker.favorites")} onClick={() => { setRail("favorites"); setActiveRowKey(undefined); setConfigRowKey(undefined); }}><Star aria-hidden="true" /></RailButton>
          <RailButton active={rail === "all"} label={t("modelPicker.all")} onClick={() => { setRail("all"); setActiveRowKey(undefined); setConfigRowKey(undefined); }}><Bot aria-hidden="true" /></RailButton>
          {providerGroups.map((provider) => <RailButton
            key={provider.id}
            active={rail === `provider:${provider.id}`}
            label={provider.name}
            detail={groupUsageText(provider, providerGroupUsage, t)}
            mark={providerMark(provider.name, provider.id)}
            onClick={() => { setRail(`provider:${provider.id}`); setActiveRowKey(undefined); setConfigRowKey(undefined); }}
          />)}
        </nav>
        <div className="model-picker__content">
          {(favoriteError || selectionError) && <p className="inline-error" role="alert">{t(selectionError ? "modelPicker.selectionSaveFailed" : "modelPicker.favoriteSaveFailed")}</p>}
          {taskGroups && groupRevision === undefined && taskGroups.choices.length > 0 && rail === "all" && query.trim() === "" && <select
            className="model-picker__task-groups" aria-label={t("modelGroups.title")} value="" disabled={selectionBusy}
            onKeyDown={event => { if (event.key !== "Escape") event.stopPropagation(); }}
            onChange={event => { const id = event.target.value; if (id) commitChange(() => taskGroups.select(id)); }}>
            <option value="" disabled>{taskGroups.choices.find(group => group.id === taskGroups.selectedId)?.name ?? t("modelGroups.title")}</option>
            {taskGroups.choices.map(group => <option key={group.id} value={group.id}>{[group.name, group.quotaLabel].filter(Boolean).join(" · ")}</option>)}
          </select>}
          {allowDefault && query.trim() === "" && rail === "all" && <button
            type="button"
            className={cx("model-picker__default-row", value === undefined && !selectedGroupName && "is-selected")}
            disabled={selectionBusy}
            onClick={() => commitSelection(undefined)}
          ><span><Bot aria-hidden="true" /></span><strong>{defaultLabel ?? t("modelPicker.default")}</strong>{value === undefined && !selectedGroupName && <Check aria-hidden="true" />}</button>}
          <div id={listboxId} className="model-picker__list" role="listbox">
            {groupRows.length > 0 && <div className="model-picker__section-label">{t("modelGroups.title")}</div>}
            {taskGroups && groupRevision !== undefined && groupRows.map(({ key, group, favorite, selected }) => {
              const choose = () => commitChange(() => taskGroups.select(group.id));
              return <div key={key} role="option" aria-selected={selected} aria-disabled={selectionBusy} tabIndex={selectionBusy ? -1 : 0}
                ref={element => { if (!element) rowRefs.current.delete(key); else rowRefs.current.set(key, element); }}
                id={rowDomId(listboxId, key)}
                className={cx("model-picker__row", "model-picker__group", selected && "is-selected", favorite && "is-favorite",
                  key === activeRowKey && "is-active")}
                onPointerMove={() => setActiveRowKey(key)}
                onFocus={event => { focusedGroup.current = event.currentTarget; setActiveRowKey(key); }}
                onBlur={() => { focusedGroup.current = null; }} onClick={choose}
                onKeyDown={event => {
                  if (event.currentTarget !== event.target || event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  choose();
                }}>
                <span className="model-picker__row-mark"><Layers aria-hidden="true" /></span>
                <span className="model-picker__row-copy"><span><strong>{group.name}</strong></span>
                  {group.quotaLabel && <small title={group.quotaLabel}>{group.quotaLabel}</small>}</span>
                <IconButton className={cx("model-picker__star", favorite && "is-on")} disabled={selectionBusy}
                  aria-pressed={favorite} aria-disabled={favoriteBusy || selectionBusy}
                  label={`${t(favorite ? "modelPicker.removeFavorite" : "modelPicker.addFavorite")} · ${group.name}`}
                  tip={favoriteBusy ? t("common.working") : undefined}
                  disabledReason={selectionBusy ? t("common.working") : undefined}
                  onKeyDown={event => { if (event.key !== "Escape") event.stopPropagation(); }}
                  onClick={event => {
                    event.stopPropagation();
                    if (favoriteBusy || selectionBusy) return;
                    void mutateRemoteFavorite({ kind: "modelGroup", groupId: group.id, groupRevision, saved: !favorite });
                  }}><Star aria-hidden="true" fill={favorite ? "currentColor" : "none"} /></IconButton>
                {selected && <Check aria-hidden="true" />}
              </div>;
            })}
            <ModelRows
              rows={filteredRows}
              value={value}
              activeRowKey={activeRowKey}
              configRowKey={configRowKey}
              justFavoritedKey={justFavoritedKey}
              layout={layout}
              listboxId={listboxId}
              priceTiers={priceTiers}
              rowRefs={rowRefs.current}
              panelElement={panelRef.current}
              configFlyoutRef={configFlyoutRef}
              t={t}
              onActivate={setActiveRowKey}
              onConfigure={setConfigRowKey}
              onSelect={selectRow}
              onToggleFavorite={toggleFavorite}
              onChangeConfiguration={configureRow}
              effortEnabled={effortEnabled}
              fastEnabled={fastEnabled}
              favoriteActionsDisabled={favoriteBusy || selectionBusy}
              switchContext={switchContext}
              providerGroupUsage={providerGroupUsage}
            />
            {navigationRows.length === 0 && (connectSourceRequired
              ? <div className="model-picker__empty"><Unplug aria-hidden="true" /><strong>{t("modelPicker.noSources")}</strong><span>{t("modelPicker.noSourcesBody")}</span><Button tone="primary" onClick={openConfigureModels}>{t("modelPicker.connectSource")}</Button></div>
              : <div className="model-picker__empty"><Search aria-hidden="true" /><strong>{t("modelPicker.empty")}</strong><span>{t("modelPicker.emptyBody")}</span></div>)}
          </div>
        </div>
      </div>
      <footer className="model-picker__footer">
        {onConnectSource !== undefined || browsedDeviceName !== undefined ? (
          <div className="model-picker__footer-leading">
            {browsedDeviceName !== undefined && (
              <span
                className="model-picker__device-note"
                data-model-picker-device-note
                title={t("modelPicker.deviceCatalog", { device: browsedDeviceName })}
              >
                {t("modelPicker.deviceCatalog", { device: browsedDeviceName })}
              </span>
            )}
            {browsedDeviceName !== undefined && onConnectSource !== undefined && (
              <span className="model-picker__footer-divider" aria-hidden="true" />
            )}
            {onConnectSource !== undefined && (
              <button
                type="button"
                className="model-picker__configure-models"
                data-model-picker-configure-models
                aria-label={browsedDeviceName === undefined
                  ? undefined
                  : t("modelPicker.configureDeviceModelsAria", { device: browsedDeviceName })}
                title={browsedDeviceName === undefined
                  ? undefined
                  : t("modelPicker.configureDeviceModelsAria", { device: browsedDeviceName })}
                onClick={openConfigureModels}
              >
                <Plus aria-hidden="true" />
                <span>{t("modelPicker.configureModels")}</span>
              </button>
            )}
          </div>
        ) : (
          <span>{t("modelPicker.keyboardHint")}</span>
        )}
        <div>{layout === "original"
          ? <button type="button" onClick={() => setModelPickerLayout("classic")}>{t("modelPicker.tryNew")}</button>
          : <>
              <button
                type="button"
                aria-label={t(layout === "classic" ? "modelPicker.badgeLayout" : "modelPicker.classicLayout")}
                title={t(layout === "classic" ? "modelPicker.badgeLayout" : "modelPicker.classicLayout")}
                onClick={() => setModelPickerLayout(layout === "classic" ? "badge" : "classic")}
              >{layout === "classic" ? "B" : "A"}</button>
              <button type="button" onClick={() => setModelPickerLayout("original")}>{t("modelPicker.original")}</button>
            </>}
        </div>
      </footer>
    </>;
  const standalonePanel = !useMorphPopover && open && panelStyle !== undefined ? createPortal(
    <div
      ref={panelRef}
      className={cx("model-picker", `model-picker--${layout}`)}
      style={panelStyle}
      role="dialog"
      aria-label={t("modelPicker.title")}
      onKeyDown={handlePanelKey}
    >{panelContents}</div>,
    document.body
  ) : null;

  const trigger = <button
      ref={triggerRef}
      type="button"
      className={cx("model-picker-trigger", className)}
      aria-label={selectedModelUnavailable
        ? `${ariaLabel ?? t("controls.model")}: ${selectedLabel} · ${t("modelPicker.sourceDisconnected")}`
        : connectSourceRequired ? t("modelPicker.connectSource")
        : ariaLabel ?? t("controls.model")}
      aria-haspopup="dialog"
      title={selectedGroupUsage === undefined ? undefined : `${selectedLabel} · ${selectedGroupUsage}`}
      aria-expanded={open}
      disabled={disabled}
      onMouseDown={useMorphPopover && onSelectionFocus !== undefined ? (event) => event.preventDefault() : undefined}
      onClick={() => {
        if (open) { close(false); return; }
        cancelFocus();
        if (!favoritesSeeded && favoriteError) setFavoriteError(false);
        void onOpen?.();
        setOpen(true);
      }}
    >
      <span className="model-picker-trigger__mark">{providerMark(selectedModel?.providerName ?? "", selectedModel?.providerId ?? value?.providerId ?? "")}</span>
      <span className={cx("model-picker-trigger__label", selectedModelUnavailable && "is-unavailable")}><strong>{selectedLabel}</strong>{value !== undefined && <small>{selectedModel?.providerName ?? value.providerId}{selectedGroupUsage === undefined ? "" : ` · ${selectedGroupUsage}`}{selectedModelUnavailable ? ` · ${t("modelPicker.sourceDisconnected")}` : ""}</small>}</span>
      <span className="model-picker-trigger__configuration">
        {selectedEffortLabel !== undefined && <small>{selectedEffortLabel}</small>}
        {fastEnabled && selectedModel !== undefined && value !== undefined && resolveModelSpeed(selectedModel, value.fastMode) && <Zap aria-label={t(value.fastMode === "ultrafast" ? "controls.ultrafast" : "controls.fast")} />}
      </span>
      <ChevronDown aria-hidden="true" />
    </button>;
  const renderedTrigger = disabled && disabledReason !== undefined
    ? <Tip text={disabledReason} focusable>{trigger}</Tip>
    : trigger;
  if (useMorphPopover) return <MorphPopover
    motion="fade"
    open={open}
    onOpenChange={(next) => { if (!next) close(false); }}
    label={t("modelPicker.title")}
    trigger={renderedTrigger}
    panelWidth={modelPickerWidth(layout)}
    align="end"
    panelClassName={cx("model-picker", "model-picker--morph", `model-picker--${layout}`)}
    panelElementRef={panelRef}
    additionalOwnedElementRef={configFlyoutRef}
    initialFocus={() => searchRef.current}
    onPanelKeyDown={handlePanelKey}
  >{panelContents}</MorphPopover>;
  return <>{renderedTrigger}{standalonePanel}</>;
}

function ModelRows({
  rows,
  value,
  activeRowKey,
  configRowKey,
  justFavoritedKey,
  layout,
  listboxId,
  priceTiers,
  rowRefs,
  panelElement,
  configFlyoutRef,
  t,
  onActivate,
  onConfigure,
  onSelect,
  onToggleFavorite,
  onChangeConfiguration,
  effortEnabled,
  fastEnabled,
  favoriteActionsDisabled,
  switchContext,
  providerGroupUsage
}: {
  readonly rows: readonly PickerRow[];
  readonly value: ModelPickerSelection | undefined;
  readonly activeRowKey: string | undefined;
  readonly configRowKey: string | undefined;
  readonly justFavoritedKey: string | undefined;
  readonly layout: ModelPickerLayout;
  readonly listboxId: string;
  readonly priceTiers: ReadonlyMap<string, 0 | 1 | 2 | 3>;
  readonly rowRefs: Map<string, HTMLDivElement>;
  readonly panelElement: HTMLDivElement | null;
  readonly configFlyoutRef: RefObject<HTMLDivElement | null>;
  readonly t: Translator;
  readonly onActivate: (key: string) => void;
  readonly onConfigure: (key: string | undefined) => void;
  readonly onSelect: (row: PickerRow) => void;
  readonly onToggleFavorite: (event: MouseEvent, row: PickerRow) => void;
  readonly onChangeConfiguration: (row: PickerRow, patch: Partial<RowConfiguration>) => void;
  readonly effortEnabled: boolean;
  readonly fastEnabled: boolean;
  readonly favoriteActionsDisabled: boolean;
  readonly switchContext?: ModelSwitchContext;
  readonly providerGroupUsage?: ModelPickerProps["providerGroupUsage"];
}): JSX.Element {
  let previousSection = "";
  return <>{rows.map((row) => {
    const section = row.favorite === undefined ? modelSourceLabel(row.model) : t("modelPicker.favorites");
    const showSection = layout !== "original" && section !== previousSection;
    previousSection = section;
    const selected = isSelectedRow(row, value);
    const active = activeRowKey === row.key;
    const tier = priceTiers.get(modelKey(row.model)) ?? 0;
    const rowEffortLabel = row.effort === undefined ? undefined : effortLabel(row.model, row.effort, t);
    const usage = groupUsageText(row.model, providerGroupUsage, t);
    const warning = row.model.available && modelWindowWarning(switchContext, row.model);
    return <div className="model-picker__section-fragment" key={row.key}>
      {showSection && <div className="model-picker__section-label">{section}{row.favorite === undefined && usage ? ` · ${usage}` : ""}</div>}
      <div
        ref={(element) => { if (element === null) rowRefs.delete(row.key); else rowRefs.set(row.key, element); }}
        id={rowDomId(listboxId, row.key)}
        className={cx(
          "model-picker__row",
          selected && "is-selected",
          active && "is-active",
          !row.model.available && "is-unavailable",
          row.favorite !== undefined && "is-favorite"
        )}
        role="option"
        aria-selected={selected}
        aria-disabled={!row.model.available}
        aria-keyshortcuts="ArrowLeft"
        title={usage === undefined ? undefined : `${row.model.name} · ${usage}`}
        tabIndex={row.model.available ? 0 : -1}
        onFocus={() => onActivate(row.key)}
        onPointerMove={() => onActivate(row.key)}
        onPointerEnter={(event) => {
          onActivate(row.key);
          // A touch browser can also dispatch mouse boundary events as the panel appears.
          // Keep the first tap on Configure independent of those events.
          const canHover = event.currentTarget.ownerDocument.defaultView?.matchMedia?.("(any-hover: hover)").matches;
          if (event.pointerType === "mouse" && canHover && row.model.available && layout !== "original") onConfigure(row.key);
        }}
        onClick={() => onSelect(row)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || !row.model.available) return;
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            onConfigure(row.key);
            return;
          }
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onSelect(row);
        }}
      >
        <span className="model-picker__row-mark">{layout === "badge" ? <Bot aria-hidden="true" /> : providerMark(row.model.providerName, row.model.providerId)}</span>
        <span className="model-picker__row-copy">
          <span><strong>{row.model.name}</strong>{row.favorite !== undefined && <small>{t("modelPicker.savedConfiguration")}</small>}</span>
          {layout !== "badge" && <small>{row.model.modelId}</small>}
          {row.model.source !== undefined && <small>{modelSourceLabel(row.model)}</small>}
          {usage && <small className="model-picker__group-usage">{usage}</small>}
          {warning && <small className="model-picker__window-warning">{t(
            warning.rebuild ? "controls.modelWindowRebuild" : "controls.modelWindowPressure", { percent: warning.percent }
          )}</small>}
        </span>
        <PriceMark model={row.model} tier={tier} t={t} />
        <span className="model-picker__row-config-summary">
          {rowEffortLabel !== undefined && <span>{rowEffortLabel}</span>}
          {row.fastMode && <Zap aria-label={t(row.fastMode === "ultrafast" ? "controls.ultrafast" : "controls.fast")} />}
          {layout === "badge" && <small>{row.model.providerName}</small>}
        </span>
        <IconButton
          className={cx("model-picker__star", (row.favorite !== undefined || justFavoritedKey === row.key) && "is-on")}
          disabled={!row.model.available || !modelSourceSelectable(row.model) || favoriteActionsDisabled}
          label={row.favorite === undefined ? t("modelPicker.addFavorite") : t("modelPicker.removeFavorite")}
          disabledReason={!row.model.available ? t("common.unavailable") : favoriteActionsDisabled ? t("common.working") : undefined}
          onClick={(event) => onToggleFavorite(event, row)}
        ><Star aria-hidden="true" fill={row.favorite !== undefined || justFavoritedKey === row.key ? "currentColor" : "none"} /></IconButton>
        {(effortEnabled && row.model.efforts.length > 0 || fastEnabled && (row.model.supportsFast || row.model.supportsUltrafast)) && <IconButton
          className="model-picker__configure"
          disabled={!row.model.available}
          label={t("modelPicker.configure")}
          disabledReason={!row.model.available ? t("common.unavailable") : undefined}
          aria-expanded={configRowKey === row.key}
          onClick={(event) => { event.stopPropagation(); onConfigure(configRowKey === row.key ? undefined : row.key); }}
        ><SlidersHorizontal aria-hidden="true" /></IconButton>}
        {selected && <Check className="model-picker__check" aria-hidden="true" />}
        {configRowKey === row.key && <RowConfigurationFlyout
          row={row}
          anchorElement={rowRefs.get(row.key) ?? null}
          panelElement={panelElement}
          flyoutRef={configFlyoutRef}
          t={t}
          effortEnabled={effortEnabled}
          fastEnabled={fastEnabled}
          disabled={favoriteActionsDisabled && row.favorite !== undefined}
          onChange={(patch) => onChangeConfiguration(row, patch)}
        />}
      </div>
    </div>;
  })}</>;
}

function RowConfigurationFlyout({ row, anchorElement, panelElement, flyoutRef, t, effortEnabled, fastEnabled, disabled, onChange }: {
  readonly row: PickerRow;
  readonly anchorElement: HTMLDivElement | null;
  readonly panelElement: HTMLDivElement | null;
  readonly flyoutRef: RefObject<HTMLDivElement | null>;
  readonly t: Translator;
  readonly effortEnabled: boolean;
  readonly fastEnabled: boolean;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<RowConfiguration>) => void;
}): JSX.Element | null {
  const thinkingEfforts = effortEnabled ? binaryThinkingEfforts(row.model) : undefined;
  useLayoutEffect(() => {
    const flyout = flyoutRef.current;
    if (flyout === null || anchorElement === null || typeof window === "undefined") return;
    let frame: number | undefined;
    const update = (): void => {
      frame = undefined;
      const anchorRect = anchorElement.getBoundingClientRect();
      const content = anchorElement.closest<HTMLElement>(".model-picker__content");
      const contentRect = content?.getBoundingClientRect();
      if (contentRect !== undefined && (anchorRect.bottom <= contentRect.top || anchorRect.top >= contentRect.bottom)) {
        flyout.style.visibility = "hidden";
        return;
      }
      const bounds = configFlyoutBounds(panelElement);
      const preferredWidth = window.innerWidth <= 640
        ? bounds.right - bounds.left
        : Math.min(280, Math.max(1, anchorRect.width - 42));
      flyout.style.width = `${preferredWidth}px`;
      flyout.style.maxHeight = "none";
      const naturalHeight = Math.max(flyout.scrollHeight, flyout.getBoundingClientRect().height, 1);
      const position = placeModelPickerConfigFlyout(anchorRect, bounds, preferredWidth, naturalHeight);
      flyout.style.left = `${position.left}px`;
      flyout.style.top = `${position.top}px`;
      flyout.style.width = `${position.width}px`;
      flyout.style.maxHeight = `${position.maxHeight}px`;
      flyout.style.visibility = "visible";
      flyout.dataset.side = position.side;
    };
    const requestUpdate = (): void => {
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(update);
    };
    update();
    window.addEventListener("resize", requestUpdate);
    window.addEventListener("scroll", requestUpdate, true);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(requestUpdate);
    observer?.observe(flyout);
    if (panelElement !== null) observer?.observe(panelElement);
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", requestUpdate);
      window.removeEventListener("scroll", requestUpdate, true);
    };
  }, [anchorElement, flyoutRef, panelElement]);

  if (typeof document === "undefined") return null;
  return createPortal(<div
    ref={flyoutRef}
    className="model-picker__config-flyout"
    role="group"
    aria-label={t("modelPicker.configure")}
    style={{ left: -9_999, top: -9_999, visibility: "hidden" }}
    onClick={(event) => event.stopPropagation()}
  >
    <strong>{row.model.name}</strong>
    {thinkingEfforts !== undefined && <label>
      <span>{t("controls.thinking")}</span>
      <CheckboxControl
        disabled={disabled}
        checked={row.effort === thinkingEfforts.enabled}
        onChange={(event) => onChange({ effort: event.target.checked ? thinkingEfforts.enabled : thinkingEfforts.disabled })}
      />
    </label>}
    {thinkingEfforts === undefined && effortEnabled && row.model.efforts.length > 0 && <fieldset><legend>{t("controls.effort")}</legend><div>{row.model.efforts.map((effort) => <button
      type="button"
      className={row.effort === effort ? "is-selected" : undefined}
      aria-pressed={row.effort === effort}
      disabled={disabled}
      key={effort}
      onClick={() => onChange({ effort })}
    >{effort}</button>)}</div></fieldset>}
    {fastEnabled && row.model.supportsUltrafast === true ? <label>
      <span><Zap aria-hidden="true" />{t("controls.speed")}</span>
      <select aria-label={t("controls.speed")} value={row.fastMode === "ultrafast" ? "ultrafast" : row.fastMode ? "fast" : "standard"}
        disabled={disabled} onChange={event => onChange({ fastMode: event.target.value === "ultrafast" ? "ultrafast" : event.target.value === "fast" })}>
        <option value="standard">{t("controls.standard")}</option>
        {row.model.supportsFast && <option value="fast">{t("controls.fast")}</option>}
        <option value="ultrafast">{t("controls.ultrafast")}</option>
      </select>
    </label> : fastEnabled && <label className={cx(!row.model.supportsFast && "is-disabled")}>
      <span><Zap aria-hidden="true" />{t("controls.fast")}</span>
      <CheckboxControl
        disabled={disabled || !row.model.supportsFast}
        checked={row.fastMode === true}
        onChange={(event) => onChange({ fastMode: event.target.checked })}
      />
    </label>}
    <small>{row.favorite === undefined ? t("modelPicker.configureHint") : t("modelPicker.favoriteEditHint")}</small>
  </div>, document.body);
}

function configFlyoutBounds(panelElement: HTMLDivElement | null): ModelPickerConfigFlyoutRect {
  const viewportPadding = 8;
  const viewport = {
    left: viewportPadding,
    right: Math.max(viewportPadding + 1, window.innerWidth - viewportPadding),
    top: viewportPadding,
    bottom: Math.max(viewportPadding + 1, window.innerHeight - viewportPadding)
  };
  if (panelElement === null) return viewport;
  const panel = panelElement.getBoundingClientRect();
  const contentBottom = panelElement.querySelector<HTMLElement>(".model-picker__content")?.getBoundingClientRect().bottom;
  const bounds = {
    left: Math.max(viewport.left, panel.left + viewportPadding),
    right: Math.min(viewport.right, panel.right - viewportPadding),
    top: viewport.top,
    bottom: Math.min(viewport.bottom, contentBottom ?? panel.bottom - viewportPadding)
  };
  return bounds.right > bounds.left && bounds.bottom > bounds.top ? bounds : viewport;
}

function RailButton({ active, label, detail, mark, onClick, children }: {
  readonly active: boolean;
  readonly label: string;
  readonly detail?: string;
  readonly mark?: string;
  readonly onClick: () => void;
  readonly children?: JSX.Element;
}): JSX.Element {
  return <button type="button" className={active ? "is-active" : undefined} aria-pressed={active} title={detail === undefined ? undefined : `${label} · ${detail}`} onClick={onClick}>
    <span>{children ?? mark}</span><small>{label}</small>{detail && <small className="model-picker__group-usage">{detail}</small>}
  </button>;
}

function groupUsageText(route: { readonly backendId: string; readonly providerId: string }, usage: ModelPickerProps["providerGroupUsage"], t: Translator): string | undefined {
  if (!usage || ![usage.group, usage.memberRoute].some(candidate => candidate?.backendId === route.backendId && candidate.providerId === route.providerId)) return undefined;
  const running = t("modelPicker.groupRunning", { name: usage.nodeName });
  if (!usage.quotaReadable) return `${running} · ${t("modelPicker.groupPrivateUsage")}`;
  return typeof usage.usedPercent === "number" && Number.isFinite(usage.usedPercent) && usage.usedPercent >= 0
    ? `${running} · ${t("modelPicker.groupUsage", { percent: usage.usedPercent })}` : running;
}

function PriceMark({ model, tier, t }: { readonly model: ModelView; readonly tier: 0 | 1 | 2 | 3; readonly t: Translator }): JSX.Element | null {
  const price = modelDisplayPrice(model);
  const pricingUnavailable = model.priceOverride === undefined && (model.pricingSource === undefined || model.pricingKnown === false)
    || price.input === undefined || price.output === undefined || price.input < 0 || price.output < 0;
  if (model.priceOverride === undefined && model.providerAccessKind === "subscription"
    && (model.pricingSource === undefined || model.pricingSource === "providerReference")) {
    return <span className="model-picker__price is-subscription" title={t("modelPicker.subscription")}>{t("modelPicker.subscription")}</span>;
  }
  if (pricingUnavailable) return null;
  const title = t("modelPicker.priceTitle", {
    input: price.input,
    output: price.output,
    currency: price.currency
  });
  if (tier === 0) return <span className="model-picker__price is-free" title={title}>{t("modelPicker.free")}</span>;
  return <span className={cx("model-picker__price", `is-tier-${tier}`)} title={title}>{currencySymbol(price.currency).repeat(tier)}</span>;
}

function modelDisplayPrice(model: ModelView): { readonly input?: number; readonly output?: number; readonly currency: string } {
  const override = model.priceOverride;
  return override === undefined ? { input: model.inputCostMicrosPerMillion, output: model.outputCostMicrosPerMillion, currency: model.currencyCode }
    : { input: override.inputPerMillion === undefined ? undefined : override.inputPerMillion * 1_000_000,
      output: override.outputPerMillion === undefined ? undefined : override.outputPerMillion * 1_000_000, currency: override.currency };
}

function priceTierMap(models: readonly ModelView[]): ReadonlyMap<string, 0 | 1 | 2 | 3> {
  const quotes = models.map(model => ({ key: modelKey(model), ...modelDisplayPrice(model) }));
  const totals = quotes.flatMap(price => price.input === undefined || price.output === undefined ? [] : [{ key: price.key, total: price.input + price.output }])
    .filter((item) => item.total > 0)
    .sort((left, right) => left.total - right.total);
  const result = new Map<string, 0 | 1 | 2 | 3>();
  for (const price of quotes) {
    if (price.input === undefined || price.output === undefined) continue;
    const total = price.input + price.output;
    if (total === 0) result.set(price.key, 0);
  }
  totals.forEach((item, index) => result.set(item.key, Math.min(3, Math.floor(index * 3 / Math.max(1, totals.length)) + 1) as 1 | 2 | 3));
  return result;
}

function currencySymbol(currency: string): string {
  if (currency.toUpperCase() === "CNY") return "¥";
  if (currency.toUpperCase() === "EUR") return "€";
  if (currency.toUpperCase() === "GBP") return "£";
  return "$";
}

function providerMark(providerName: string, providerId: string): string {
  return providerName.trim().slice(0, 1).toLocaleUpperCase() || providerId.trim().slice(0, 1).toLocaleUpperCase() || "·";
}

function modelPickerWidth(layout: ModelPickerLayout): number {
  return layout === "original" ? 440 : layout === "classic" ? 620 : 680;
}

function validEffort(model: ModelView, effort: string | undefined): string | undefined {
  return effort !== undefined && model.efforts.includes(effort) ? effort : defaultModelEffort(model);
}

function binaryThinkingEfforts(model: ModelView): BinaryThinkingEfforts | undefined {
  if (model.efforts.length !== 2 || !model.efforts.includes("off")) return undefined;
  const enabled = model.efforts.find((effort) => effort !== "off");
  return enabled === undefined ? undefined : { disabled: "off", enabled };
}

function effortLabel(model: ModelView, effort: string, t: Translator): string | undefined {
  if (!model.efforts.includes(effort)) return undefined;
  const thinkingEfforts = binaryThinkingEfforts(model);
  if (thinkingEfforts === undefined) return effort;
  return effort === thinkingEfforts.enabled ? t("controls.thinking") : undefined;
}

function isSelectedRow(row: PickerRow, value: ModelPickerSelection | undefined): boolean {
  if (value === undefined || row.model.backendId !== value.backendId || row.model.providerId !== value.providerId || row.model.modelId !== value.modelId) return false;
  if (row.favorite === undefined) return true;
  return row.favorite.uid === value.favoriteUid ||
    (row.effort === value.effort && row.fastMode === value.fastMode);
}

function favoriteItem(
  model: ModelView,
  effort: string | undefined,
  fastMode: boolean | "ultrafast",
  uid = `favorite-${randomUuid()}`
): ModelFavoriteConfiguration {
  return {
    uid,
    backendId: model.backendId,
    providerId: model.providerId,
    modelId: model.modelId,
    ...(effort === undefined ? {} : { effort }),
    ...(fastMode ? { fast: fastMode } : {})
  };
}

function sameFavoriteConfiguration(left: ModelFavoriteConfiguration, right: ModelFavoriteConfiguration): boolean {
  return left.backendId === right.backendId && left.providerId === right.providerId
    && left.modelId === right.modelId && left.effort === right.effort && left.fast === right.fast;
}

function modelKey(value: Pick<ModelView, "backendId" | "providerId" | "modelId"> | Pick<ModelPickerSelection, "backendId" | "providerId" | "modelId"> | Pick<ModelFavoriteConfiguration, "backendId" | "providerId" | "modelId">): string {
  return `${value.backendId}\u0000${value.providerId}\u0000${value.modelId}`;
}

function rowDomId(listboxId: string, rowKey: string): string {
  return `${listboxId}-${rowKey.replace(/[^A-Za-z0-9_-]/gu, "-")}`;
}
