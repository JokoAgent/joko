import { modelSelectionAliases } from "../model-selection-alias.js";
import { contextTokens } from "./context-token-input.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { Check, CircleHelp, Minus, SlidersHorizontal } from "lucide-react";
import { contextBudgetOptions, formatWorkingContextPresetTokens, preferredPublicProviderInterface, publicModelNativeApi, publicModelRecommendedBackend, publicProviderCatalogId } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { AppSnapshot, ModelImageInputChoiceView, ModelPriceOverrideView, ModelView, ModelWorkingContextRoute, ModelWorkingContextTarget, ModelWorkingContextView, ProviderCompatibilityView, ProviderConfigurationView } from "../model.js";
import { isConversationModel } from "../model-capabilities.js";
import { clearModelEffort, isModelVisible, modelPreferenceKey, preferredModelEffort, readModelConfiguration, readModelPickerOwnerPreferences, setModelConfiguration, setModelVisible, useModelPickerOwnerPreferences } from "../model-picker-preferences.js";
import { providerCompatibilityLabel, retainDeferredToolsOnSameRoute, supportsProviderField } from "../provider-runtime-draft.js";
import { providerModelInterfaceOptions } from "../provider-presets.js";
import type { Translator } from "./types.js";
import { Button, Modal, SelectControl, Spinner, SwitchControl } from "./ui.js";
import { ManagedModelContextSettings } from "./ManagedModelRuntimeSettings.js";
import "./model-advanced-drawer.css";

const EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

export function ModelAdvancedDrawer({ controller, snapshot, routes, aliasMembers, onSelectMember, configuration, ownerId, ownerKey, priceRevision, onClose, onEditPrice, onSetEnabled, t }: {
  readonly controller: AppController; readonly snapshot: AppSnapshot; readonly routes: readonly ModelView[];
  readonly aliasMembers?: readonly ModelView[]; readonly onSelectMember?: (modelId: string) => void;
  readonly configuration?: ProviderConfigurationView; readonly ownerId?: string; readonly ownerKey: string; readonly priceRevision: number;
  readonly onClose: () => void; readonly onEditPrice: (model: ModelView) => void;
  readonly onSetEnabled: (routes: readonly ModelView[], enabled: boolean) => Promise<void>; readonly t: Translator;
}): JSX.Element | null {
  const preferences = useModelPickerOwnerPreferences(ownerId);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [workingSettingsRevision, setWorkingSettingsRevision] = useState(0);
  const [workingDefaultTokens, setWorkingDefaultTokens] = useState<number>();
  const heading = useRef<HTMLDivElement>(null);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const [foreground, setForeground] = useState(() => document.visibilityState !== "hidden");
  const routeKey = JSON.stringify(routes.map(route => [route.backendId, route.providerId, route.modelId]));
  useEffect(() => {
    const abort = new AbortController(); lifetime.current = abort;
    pendingRef.current = false; setPending(false); setError(false); setDeleteConfirm(false);
    setWorkingDefaultTokens(undefined);
    const retire = (): void => { lifetime.current?.abort(); setForeground(false); };
    const visible = (): void => { if (document.visibilityState === "hidden") retire(); else { lifetime.current = new AbortController(); pendingRef.current = false; setPending(false); setForeground(true); } };
    document.addEventListener("visibilitychange", visible); window.addEventListener("pagehide", retire);
    return () => { abort.abort(); lifetime.current?.abort(); document.removeEventListener("visibilitychange", visible); window.removeEventListener("pagehide", retire); };
  }, [ownerKey, routeKey]);
  const primary = routes.find(route => isConversationModel(route) && route.available) ?? routes[0];
  const chatRoutes = routes.filter(isConversationModel);
  const connected = controller.state.connectionState === "connected" && foreground;
  const allMembers = aliasMembers ?? routes;
  const aliases = modelSelectionAliases(allMembers, preferences);
  const effortRoutes = aliasMembers ? allMembers.filter(isConversationModel) : chatRoutes;
  const rememberedEffort = (route: ModelView) => aliases.get(route)?.effort ?? preferredModelEffort(preferences, route);
  const enabled = allMembers.every(route => route.routingEnabled !== false);
  const runtime = snapshot.managedModelRuntimes?.find(item => item.providerRoutes?.some(route => routes.some(model => model.backendId === route.backendId && model.providerId === route.providerId)));
  const installed = runtime?.installedModels.find(model => model.name === primary?.modelId);
  const shownEfforts = [...new Set(effortRoutes.flatMap(route => [...route.efforts, ...(route.metadata?.displayEfforts ?? [])]))]
    .sort((a, b) => effortRank(a) - effortRank(b));
  const selectableEfforts = shownEfforts.filter(effort => effortRoutes.some(route => route.efforts.includes(effort)));
  const commonEfforts = selectableEfforts.filter(effort => effortRoutes.every(route => route.efforts.length === 0 || adaptedEffort(effort, route.efforts) === rememberedEffort(route)));
  const preferred = primary === undefined ? undefined : rememberedEffort(primary);
  const selectedEffort = commonEfforts.includes(preferred ?? "") ? preferred : commonEfforts[0];
  const effortCustomized = effortRoutes.some(route => readModelConfiguration(preferences, route.backendId, route.providerId, route.modelId)?.effort !== undefined);
  const visibilityCustomized = allMembers.some(route => Object.hasOwn(preferences.visibility, modelPreferenceKey(route.backendId, route.providerId, route.modelId)));
  const backendIds = [...new Set([...configuration?.runtimes.map(item => item.backendId) ?? [], ...routes.map(route => route.backendId)])];
  const targets = chatRoutes.map(({ backendId, providerId, modelId }) => ({ backendId, providerId, modelId }));
  const target = useMemo((): ModelWorkingContextTarget | undefined => targets.length === 0 ? undefined : { ...targets[0]!, relatedTargets: targets.slice(1) }, [routeKey]);
  const compactionTarget = targets.find(route => snapshot.settings.pi.some(settings => settings.backendId === route.backendId))
    ?? targets.find(route => snapshot.backends.find(backend => backend.id === route.backendId)?.capabilities.get("model.working_context")?.supported);
  const workingSettingsChanged = compactionTarget === undefined ? undefined : () => setWorkingSettingsRevision(value => value + 1);
  const act = async (operation: (signal: AbortSignal) => Promise<void>, close = false): Promise<void> => {
    const signal = lifetime.current?.signal;
    if (pendingRef.current || !connected || signal === undefined || signal.aborted) return;
    pendingRef.current = true; setPending(true); setError(false);
    try { await operation(signal); if (!signal.aborted && close) onClose(); }
    catch { if (!signal.aborted) setError(true); }
    finally { if (!signal.aborted) { pendingRef.current = false; setPending(false); } }
  };
  if (primary === undefined) return null;
  const metadata = primary.metadata;
  const catalogRoutes = chatRoutes.length > 1 ? chatRoutes : [primary];
  const backendName = (route: ModelView) => snapshot.backends.find(backend => backend.id === route.backendId)?.name ?? route.backendId;
  const contextRoutes = chatRoutes.map(route => {
    const backend = snapshot.backends.find(item => item.id === route.backendId);
    return { name: backend?.name ?? route.backendId, generation: backend?.instanceGeneration,
      readable: ownerId !== undefined && runtime === undefined && route.available && route.routingEnabled !== false
        && route.source?.kind === "local" && backend?.health !== "unavailable"
        && backend?.capabilities.get("model.working_context")?.supported === true };
  });
  const fastMode = (chatRoutes[0] ?? primary).metadata?.fastMode;
  const fastMixed = chatRoutes.some(route => route.metadata?.fastMode !== fastMode);
  const modelCatalogProvider = (route: ModelView): string | undefined => {
    const endpoint = configuration?.runtimes.find(item => item.backendId === route.backendId)?.endpoint;
    if (endpoint) return publicProviderCatalogId(endpoint);
    return snapshot.providers.some(item => item.backendId === route.backendId && item.id === route.providerId && !item.ownerManaged)
      ? route.providerId : undefined;
  };
  const primaryCatalog = modelCatalogProvider(primary);
  const referenceProtocol = metadata?.referenceProtocol
    ?? (primaryCatalog === undefined ? undefined : publicModelNativeApi(primaryCatalog, primary.modelId, isConversationModel(primary) ? "chat" : "media")) ?? undefined;
  const recommended = chatRoutes.find(route => {
    const catalog = modelCatalogProvider(route);
    return route.available && route.routingEnabled !== false && catalog !== undefined
      && publicModelRecommendedBackend(catalog, route.modelId) === route.backendId;
  });
  const formatTokens = (value: number): string => new Intl.NumberFormat(controller.state.effectiveLocale === "zh-CN" ? "zh-CN" : "en").format(value);
  return <Modal open title={primary.name} size="large" showClose closeLabel={t("common.close")} onClose={onClose} className="model-advanced-drawer" initialFocus={() => { const title = heading.current?.closest(".modal")?.querySelector<HTMLElement>("h2"); if (title !== undefined && title !== null) title.tabIndex = 0; return title ?? null; }}>
    <div ref={heading} className="model-advanced-drawer__intro">{t("settings.modelAdvanced.factsHint")}</div>
    {aliasMembers && <label className="field">
      <span>{t("settings.modelAdvanced.selectedAlias")}</span>
      <SelectControl aria-label={t("settings.modelAdvanced.selectedAlias")} value={primary.modelId} disabled={pending || !connected} onChange={event => onSelectMember?.(event.target.value)}>
        {[...new Set(aliasMembers.map(member => member.modelId))].map(id => <option key={id} value={id}>{id}</option>)}
      </SelectControl>
    </label>}
    <div className="model-advanced-drawer__columns">
      <div>
        {chatRoutes.length > 0 && <>
          <Section title={t("settings.modelAdvanced.engines")} hint={t("settings.modelAdvanced.enginesHint")}>
            {!connected && <p role="status">{t("settings.modelAdvanced.connectionRequired")}</p>}
            {referenceProtocol !== undefined && <Fact label={t("settings.modelAdvanced.referenceProtocol")}>{protocolLabel(referenceProtocol)}</Fact>}
            {backendIds.map(backendId => {
              const route = routes.find(item => item.backendId === backendId);
              const backend = snapshot.backends.find(item => item.id === backendId);
              const name = backend?.name ?? backendId;
              const storedRuntime = configuration?.runtimes.find(item => item.backendId === backendId);
              const storedModel = storedRuntime?.models.find(item => item.modelId === route?.modelId);
              const protocolEditable = route !== undefined && route.available && runtime === undefined && storedModel !== undefined && backend !== undefined
                && (supportsProviderField(backend, "modelCompatibility") || supportsProviderField(backend, "modelEndpoint"));
              const interfaces = protocolEditable && storedRuntime!.requestPath === undefined
                ? providerModelInterfaceOptions(backend, storedRuntime!.endpoint, storedModel.modelId, storedRuntime!.catalogPresetId) : [];
              const modelInterface = interfaces.find(item => item.compatibility === (storedModel?.compatibility ?? storedRuntime?.compatibility)
                && (item.endpoint ?? storedRuntime?.endpoint) === (storedModel?.endpoint ?? storedRuntime?.endpoint));
              const catalogControl = interfaces.length > 0 && (modelInterface !== undefined || storedModel?.endpoint === undefined && storedModel?.compatibility === undefined);
              const automatic = catalogControl ? preferredPublicProviderInterface(interfaces.map(item => item.profile), storedRuntime!.endpoint,
                backendId, storedModel!.modelId) ?? interfaces.find(item => item.endpoint === undefined && item.compatibility === storedRuntime!.compatibility)?.profile : undefined;
              const legacyInterface = storedModel?.compatibility !== undefined || storedModel?.endpoint !== undefined ? modelInterface?.profile.id : undefined;
              const protocol = route?.metadata?.outboundProtocol;
              return <div className="model-advanced-engine" key={backendId}>
                <div><strong>{name}</strong>{route !== undefined && route === recommended && <small>{t("settings.modelAdvanced.recommendedBackend")}</small>}{route === undefined ? <p>{t("settings.modelAdvanced.notConfigured")}</p> : <>
                  <p>{protocolEditable ? <SelectControl aria-label={`${name} · ${t("settings.apiOverride")}`}
                    value={catalogControl ? storedModel.catalogInterfaceId ?? legacyInterface ?? "" : storedModel.compatibility ?? ""} disabled={pending || !connected} onChange={event => {
                      const selection = event.target.value;
                      const choice = interfaces.find(item => item.profile.id === (selection === "auto" ? automatic?.id : selection));
                      const change = catalogControl ? { catalogInterfaceId: selection, compatibility: choice?.compatibility, endpoint: choice?.endpoint }
                        : { catalogInterfaceId: "", compatibility: (selection as ProviderCompatibilityView) || undefined };
                      void act(signal => controller.saveProvider({ ...configuration!, runtimes: configuration!.runtimes.map(item => item.backendId !== backendId ? item
                        : retainDeferredToolsOnSameRoute(item, { ...item,
                          models: item.models.map(model => model.modelId !== route.modelId ? model : { ...model, ...change }) })) }, signal));
                    }}>
                    <option value="">{t("settings.inheritProvider")}</option>
                    {automatic !== undefined && <option value="auto">{t("settings.modelAdvanced.automaticInterface")}</option>}
                    {catalogControl ? interfaces.map(item => <option key={item.profile.id} value={item.profile.id}>{providerCompatibilityLabel(item.compatibility)} · {new URL(item.profile.baseUrl).pathname}</option>)
                      : backend.providerRuntimeSupport?.protocols.map(value => <option key={value} value={value}>{providerCompatibilityLabel(value)}</option>)}
                  </SelectControl> : protocol === undefined ? t("settings.modelAdvanced.undeclared") : protocolLabel(protocol)}</p>
                  <p>{t(route.metadata?.protocolMode === "matching" || protocol !== undefined && protocol === referenceProtocol ? "settings.modelAdvanced.matching"
                    : route.metadata?.protocolMode === "compatibility" || protocol !== undefined && referenceProtocol !== undefined ? "settings.modelAdvanced.compatibility" : "settings.modelAdvanced.protocolUnknown")}</p>
                  {route.metadata?.fastMode === false && metadata?.fastMode === true && <small>{t("settings.modelAdvanced.noFast")}</small>}
                </>}</div>
                <SwitchControl aria-label={t("settings.modelAdvanced.showRoute", { name })} checked={route !== undefined && connected && route.available && isModelVisible(preferences, route.backendId, route.providerId, route.modelId, route.defaultVisible ?? true)} disabled={route === undefined || !route.available || !connected || ownerId === undefined || pending} onChange={event => { if (!route) return;
                  for (const member of aliases.get(route)?.siblings ?? [route]) setModelVisible(ownerId, member.backendId, member.providerId, member.modelId, event.target.checked, member.defaultVisible ?? true); }} />
              </div>;
            })}
            {visibilityCustomized && <Button tone="ghost" disabled={!connected || ownerId === undefined || pending} onClick={() => { for (const route of allMembers) setModelVisible(ownerId, route.backendId, route.providerId, route.modelId, route.defaultVisible ?? true, route.defaultVisible ?? true); }}>{t("settings.modelAdvanced.resetVisibility")}</Button>}
          </Section>
          {shownEfforts.length > 0 && <Section title={t("settings.modelAdvanced.effort")} hint={t("settings.modelAdvanced.effortHint")}>
            <div className="model-advanced-efforts">{shownEfforts.map(effort => <Button key={effort} aria-pressed={selectedEffort === effort} disabled={ownerId === undefined || !selectableEfforts.includes(effort) || pending} onClick={() => {
              for (const route of effortRoutes) {
                if (route.efforts.length === 0) continue;
                const current = readModelConfiguration(readModelPickerOwnerPreferences(ownerId), route.backendId, route.providerId, route.modelId);
                setModelConfiguration(ownerId, route.backendId, route.providerId, route.modelId, { effort: adaptedEffort(effort, route.efforts), fast: current?.fast ?? false });
              }
            }}>{effort}</Button>)}</div>
            {commonEfforts.length === 0 && selectableEfforts.length > 0 && <p role="status">{t("settings.modelAdvanced.effortMixed")}</p>}
            {effortCustomized && <Button tone="ghost" disabled={ownerId === undefined || pending} onClick={() => { for (const route of effortRoutes) clearModelEffort(ownerId, route); }}>{t("settings.modelAdvanced.resetEffort")}</Button>}
          </Section>}
          {target !== undefined && <Section
            title={t("settings.modelAdvanced.context")}
            hint={(() => {
              const capacity = Math.max(primary.metadata?.contextWindowMax ?? 0, primary.contextWindow);
              const isClaude = primaryCatalog === "anthropic" || /^(?:anthropic\/)?claude-/iu.test(primary.modelId);
              return isClaude && workingDefaultTokens !== undefined && workingDefaultTokens > 0 && capacity > workingDefaultTokens
                ? t("settings.modelAdvanced.contextHintClaude")
                : t("settings.modelAdvanced.contextHint");
            })()}
          >
            {runtime?.capabilities.supportsRepositoryModels && installed?.repositoryModel !== undefined ? <ManagedModelContextSettings controller={controller} runtime={runtime} modelId={installed.name} repositoryModel={installed.repositoryModel} disabled={!connected || pending || runtime.capabilities.canConfigure !== true} locale={controller.state.effectiveLocale} /> : <WorkingContextSettings controller={controller} target={target} routes={chatRoutes} ownerKey={ownerKey} disabled={!connected || pending} t={t}
              contextRoutes={contextRoutes} providerRevision={configuration?.revision}
              refreshRevision={workingSettingsRevision} onCommitted={workingSettingsChanged} onDefaultContextChange={setWorkingDefaultTokens} />}
          </Section>}
          {compactionTarget !== undefined && <ModelCompactionSettings key={JSON.stringify([ownerKey, compactionTarget])}
            controller={controller} target={compactionTarget} disabled={!connected || pending} t={t}
            refreshRevision={workingSettingsRevision} onCommitted={workingSettingsChanged} />}
        </>}
          <Section title={t("settings.modelAdvanced.specifications")}>
            <Fact label={t("settings.contextWindow")}>{catalogRoutes.map(route =>
              <div key={modelPreferenceKey(route.backendId, route.providerId, route.modelId)}>
                {catalogRoutes.length > 1 && backendName(route) + " · "}
                {route.contextWindow > 0 ? <>{formatTokens(route.contextWindow)} {t("settings.modelAdvanced.tokens")}
                  <small>{t(route.metadata?.contextWindowSource === "estimated" ? "settings.modelAdvanced.estimated" : route.metadata?.contextWindowSource === "declared" ? "settings.modelAdvanced.declared" : "settings.modelAdvanced.sourceUnknown")}</small>
                </> : t("settings.modelAdvanced.undeclared")}
              </div>
            )}</Fact>
            {catalogRoutes.some(route => route.metadata?.contextWindowMax !== undefined) && <Fact label={t("settings.modelAdvanced.maximumContext")}>
              {catalogRoutes.map(route => <div key={modelPreferenceKey(route.backendId, route.providerId, route.modelId)}>
                {catalogRoutes.length > 1 && backendName(route) + " · "}
                {route.metadata?.contextWindowMax === undefined ? t("settings.modelAdvanced.undeclared") : formatTokens(route.metadata.contextWindowMax) + " " + t("settings.modelAdvanced.tokens")}
              </div>)}
            </Fact>}
            {primary.maximumOutputTokens > 0 && <Fact label={t("settings.maximumOutput")}>{formatTokens(primary.maximumOutputTokens)} {t("settings.modelAdvanced.tokens")} <small>{t(metadata?.maxOutputTokensSource === "estimated" ? "settings.modelAdvanced.estimated" : metadata?.maxOutputTokensSource === "declared" ? "settings.modelAdvanced.declared" : "settings.modelAdvanced.sourceUnknown")}</small></Fact>}
          </Section>
      </div>
      <div>
        <Section title={t("settings.modelAdvanced.capabilities")} hint={t("settings.modelAdvanced.capabilitiesHint")}>
          <Fact label={t("settings.modelAdvanced.imageInput")}>{target && !runtime && chatRoutes.every(route =>
            snapshot.backends.find(backend => backend.id === route.backendId)?.capabilities.get("input.image")?.supported)
            ? <ModelImageInputSetting key={ownerKey} controller={controller} target={target} connected={connected} declared={metadata?.imageInput} t={t} />
            : <Capability value={metadata?.imageInput} t={t} />}</Fact>
          <Fact label={t("settings.inputModalities")}>{metadata?.inputModalities?.length ? metadata.inputModalities.join(" · ") : t("settings.modelAdvanced.undeclared")}</Fact>
          <Fact label={t("settings.modelAdvanced.outputModalities")}>{metadata?.outputModalities?.length ? metadata.outputModalities.join(" · ") : t("settings.modelAdvanced.undeclared")}</Fact>
          <Fact label="Fast">{fastMixed ? chatRoutes.map(route =>
            <div key={modelPreferenceKey(route.backendId, route.providerId, route.modelId)}>
              {snapshot.backends.find(backend => backend.id === route.backendId)?.name ?? route.backendId} · <Capability value={route.metadata?.fastMode} t={t} />
            </div>
          ) : <Capability value={fastMode} t={t} />}</Fact>
          <Fact label="Ultrafast"><Capability value={metadata?.ultrafastMode} t={t} /></Fact>
        </Section>
        <ModelPricing controller={controller} model={primary} ownerKey={ownerKey} refreshRevision={priceRevision} disabled={!connected || pending} onEdit={() => onEditPrice(primary)} t={t} />
        <Section title={t("settings.modelAdvanced.identity")}>
          {metadata?.description && <p>{metadata.description}</p>}
          <Fact label={t("settings.modelId")}><code>{primary.modelId}</code></Fact>
          {metadata?.brand && <Fact label={t("settings.modelAdvanced.brand")}>{metadata.brand}</Fact>}
          {metadata?.lifecycle && metadata.lifecycle !== "active" && <Fact label={t("settings.modelAdvanced.lifecycle")}>{metadata.lifecycle}</Fact>}
        </Section>
      </div>
    </div>
    <div className="model-advanced-drawer__actions">
      {error && <p className="danger-text" role="alert">{t("settings.modelAdvanced.actionFailed")}</p>}
      <Button disabled={pending || !connected} onClick={() => void act(() => onSetEnabled(allMembers, !enabled), true)}>{pending ? t("common.working") : t(enabled ? "settings.disableModel" : "settings.enableModel")}</Button>
      {runtime?.capabilities.canDeleteModels && !runtime.capabilities.supportsRepositoryModels && installed !== undefined && (deleteConfirm ? <div><span>{t("settings.modelAdvanced.deleteConfirm", { name: primary.name })}</span><Button disabled={pending || !connected} tone="danger" onClick={() => void act(async () => { await controller.deleteManagedModel(runtime.id, installed.name); }, true)}>{t("common.delete")}</Button><Button disabled={pending} onClick={() => setDeleteConfirm(false)}>{t("common.cancel")}</Button></div> : <Button tone="danger" disabled={pending || !connected} onClick={() => setDeleteConfirm(true)}>{t("settings.modelAdvanced.deleteLocal")}</Button>)}
    </div>
  </Modal>;
}

function WorkingContextSettings({ controller, target, routes, contextRoutes, providerRevision, ownerKey, disabled, t, refreshRevision, onCommitted, onDefaultContextChange }: {
  readonly controller: AppController; readonly target: ModelWorkingContextTarget; readonly routes: readonly ModelView[];
  readonly contextRoutes: readonly { readonly name: string; readonly generation?: number; readonly readable: boolean }[];
  readonly providerRevision?: bigint;
  readonly ownerKey: string; readonly disabled: boolean; readonly t: Translator;
  readonly refreshRevision: number; readonly onCommitted: (() => void) | undefined;
  readonly onDefaultContextChange?: (tokens: number | undefined) => void;
}): JSX.Element {
  const targetKey = JSON.stringify(target);
  const [context, setContext] = useState<ModelWorkingContextView>();
  const [draft, setDraft] = useState("");
  const dirty = useRef(false);
  const [loading, setLoading] = useState(true);
  const [writing, setWriting] = useState(false);
  const flight = useRef(false);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const observedTarget = useRef(`${ownerKey}:${targetKey}`);
  const current = useRef({ controller, target, onDefaultContextChange });
  current.current = { controller, target, onDefaultContextChange };
  const display = (value: ModelWorkingContextView, preserveDraft = false): void => {
    setContext(value);
    current.current.onDefaultContextChange?.(value.defaultContextWindowTokens);
    if (preserveDraft && dirty.current) return;
    setDraft(String(value.limitTokens ?? value.defaultContextWindowTokens ?? ""));
    dirty.current = false;
  };
  useLayoutEffect(() => {
    const abort = new AbortController(); lifetime.current = abort;
    flight.current = false; setWriting(false); setLoading(true); setError(false);
    const nextTarget = `${ownerKey}:${targetKey}`;
    if (observedTarget.current !== nextTarget) { observedTarget.current = nextTarget; setContext(undefined); current.current.onDefaultContextChange?.(undefined); dirty.current = false; setDraft(""); }
    if (disabled) { setLoading(false); return () => abort.abort(); }
    void current.current.controller.getModelWorkingContext(current.current.target, abort.signal).then(value => { if (!abort.signal.aborted) { display(value, true); setLoading(false); } }, () => { if (!abort.signal.aborted) { setLoading(false); setError(true); } });
    const retire = (): void => abort.abort();
    document.addEventListener("visibilitychange", retire); window.addEventListener("pagehide", retire);
    return () => { abort.abort(); document.removeEventListener("visibilitychange", retire); window.removeEventListener("pagehide", retire); };
  }, [ownerKey, targetKey, revision, disabled, refreshRevision]);
  const windows = routes.map(route => route.contextWindow).filter(value => value > 0);
  const min = Math.max(1_000, Math.floor(Math.min(100_000, ...windows) / 1_000) * 1_000);
  const tokens = contextTokens(draft);
  const valid = draft.trim() === "" || tokens !== undefined && tokens >= min && tokens <= 100_000_000;
  const write = async (reset = false, explicitTokens?: number): Promise<void> => {
    const signal = lifetime.current?.signal;
    if (flight.current || loading || context === undefined || !context.canConfigure || disabled || signal === undefined || signal.aborted || (!reset && explicitTokens === undefined && (!dirty.current || !valid))) return;
    flight.current = true; setWriting(true); setError(false);
    try {
      const next = reset ? await controller.resetModelWorkingContext(target, context, signal)
        : await controller.setModelWorkingContext(target, context, explicitTokens ?? tokens, signal);
      if (!signal.aborted) { display(next); onCommitted?.(); }
    }
    catch {
      if (!signal.aborted) {
        setError(true);
        try { const committed = await controller.getModelWorkingContext(target, signal); if (!signal.aborted) display(committed); } catch { /* Keep the last observed committed value and the visible failure. */ }
      }
    } finally { if (!signal.aborted) { flight.current = false; setWriting(false); } }
  };
  const capacity = Math.max(routes[0]?.metadata?.contextWindowMax ?? 0, routes[0]?.contextWindow ?? 0);
  const presets = useMemo(
    () => context?.defaultContextWindowTokens !== undefined && capacity > 0
      ? contextBudgetOptions({ defaultWindow: context.defaultContextWindowTokens, maximumWindow: capacity })
      : [],
    [capacity, context?.defaultContextWindowTokens]
  );
  const effectiveTokens = context?.limitTokens ?? context?.effectiveContextWindowTokens;
  const shown = dirty.current ? tokens : effectiveTokens;
  const exact = (value: number): string => new Intl.NumberFormat(controller.state.effectiveLocale === "zh-CN" ? "zh-CN" : "en").format(value);
  const separateBudgets = routes.length <= 3 && contextRoutes.filter(route => route.readable).length > 1
    && new Set(routes.map(route => route.backendId)).size === routes.length && routes.every(route => route.providerId === target.providerId);
  const showBudgets = routes.length === 1 || (!disabled && !loading && !writing && !error && observedTarget.current === `${ownerKey}:${targetKey}`);
  const firstName = routes.length > 1 ? contextRoutes[0]!.name + " · " : "";
  return <div
    className="model-working-context"
    aria-busy={loading || writing}
    onBlur={(event) => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      void write();
    }}
  >
    {loading && <Spinner label={t("settings.modelAdvanced.contextLoading")} />}
    {context !== undefined && <>
      {showBudgets && (!separateBudgets ? <>
        <Fact label={firstName + t("settings.modelAdvanced.defaultContext")}>{context.defaultContextWindowTokens === undefined ? t("settings.modelAdvanced.undeclared") : exact(context.defaultContextWindowTokens)}</Fact>
        <Fact label={firstName + t("settings.modelAdvanced.effectiveContext")}>{context.effectiveContextWindowTokens === undefined ? t("settings.modelAdvanced.undeclared") : exact(context.effectiveContextWindowTokens)}</Fact>
      </> : routes.map((route, index) =>
        <RouteBudgetFacts key={JSON.stringify([ownerKey, targetKey, providerRevision?.toString(), context.sourceRevision, context.revision.toString(),
          route.backendId, route.contextWindow, route.metadata?.contextWindowMax, route.metadata?.contextWindowSource, contextRoutes[index]])}
          controller={controller} route={route} name={contextRoutes[index]!.name} revision={context.revision}
          readable={contextRoutes[index]!.readable} t={t} exact={exact} />
      ))}
      {context.mixed && <p role="status">{t("settings.modelAdvanced.contextMixed")}</p>}
      {!context.canConfigure && <p role="status">{t("settings.modelAdvanced.contextReadOnly")}</p>}
      {presets.length > 1 && <div className="model-advanced-context-presets" data-context-limit-presets="">
        {presets.map((preset) => {
          const isActive = !context.mixed && effectiveTokens === preset.tokens && (preset.isDefault ? !context.customized : true);
          const tokenLabel = formatWorkingContextPresetTokens(preset.tokens);
          return <Button
            key={preset.tokens}
            data-context-limit-preset={preset.tokens}
            aria-pressed={isActive}
            disabled={disabled || !context.canConfigure || loading || writing}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (preset.isDefault) {
                dirty.current = false;
                if (context.defaultContextWindowTokens !== undefined) {
                  setDraft(String(context.defaultContextWindowTokens));
                }
                if (context.customized || context.mixed) void write(true);
                return;
              }
              dirty.current = false;
              setDraft(String(preset.tokens));
              void write(false, preset.tokens);
            }}
          >
            {preset.isDefault ? t("settings.modelAdvanced.contextPresetDefault", { tokens: tokenLabel }) : tokenLabel}
          </Button>;
        })}
      </div>}
      <label className="field">
        <span>{t("settings.modelAdvanced.contextTokens")}</span>
        <input inputMode="text" maxLength={32} placeholder={t("settings.modelAdvanced.contextExample")}
          value={draft} aria-invalid={dirty.current && !valid}
          disabled={disabled || !context.canConfigure || loading || writing}
          onChange={event => { dirty.current = true; setDraft(event.target.value); }}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void write();
              if (valid) event.currentTarget.blur();
            }
          }} />
      </label>
      <div className="model-advanced-context-actions"><Button disabled={disabled || !context.canConfigure || loading || writing || !dirty.current || !valid} onClick={() => void write()}>{t("common.save")}</Button>{(context.customized || context.mixed) && <Button disabled={disabled || !context.canConfigure || loading || writing} onMouseDown={event => event.preventDefault()} onClick={() => { dirty.current = false; void write(true); }}>{t("settings.modelAdvanced.resetContext")}</Button>}</div>
      {dirty.current && !valid && <p className="danger-text" role="alert">{t("settings.modelAdvanced.contextInvalid", { min: exact(min) })}</p>}
      {shown !== undefined && capacity > 0 && shown > capacity && <p>{t("settings.modelAdvanced.overCapacity")}</p>}
      {context.nativeContext?.contextWindowTokens !== undefined && <Fact label={t("settings.modelAdvanced.nativeContext")}>{exact(context.nativeContext.contextWindowTokens)}</Fact>}
      {context.nativeContext?.autoCompactLimitTokens !== undefined && <Fact label={t("settings.modelAdvanced.compactContext")}>{exact(context.nativeContext.autoCompactLimitTokens)}</Fact>}
      {context.nativeContext?.pendingApply && <p role="status">{t("settings.modelAdvanced.pendingApply")}</p>}
    </>}
    {error && <p className="danger-text" role="alert">{t("settings.modelAdvanced.contextFailed")} <Button disabled={loading || writing || disabled} onClick={() => setRevision(value => value + 1)}>{t("common.retry")}</Button></p>}
  </div>;
}

/** A grouped observation describes the first route's defaults, not every engine's budget. */
function RouteBudgetFacts({ controller, route, name, revision, readable, t, exact }: {
  readonly controller: AppController; readonly route: ModelView; readonly name: string; readonly revision: bigint;
  readonly readable: boolean; readonly t: Translator; readonly exact: (tokens: number) => string;
}): JSX.Element {
  const [budget, setBudget] = useState<ModelWorkingContextView>();
  const { backendId, providerId, modelId } = route;
  const current = useRef(controller);
  current.current = controller;
  useLayoutEffect(() => {
    if (!readable) return;
    const abort = new AbortController();
    void current.current.getModelWorkingContext({ backendId, providerId, modelId }, abort.signal).then(result => {
      if (abort.signal.aborted || result.revision !== revision || result.mixed || !result.canConfigure
        || result.target.backendId !== backendId || result.target.providerId !== providerId || result.target.modelId !== modelId) return;
      setBudget(result);
    }, () => { /* Keep unavailable routes unknown, never borrow another engine's value. */ });
    return () => abort.abort();
  }, [backendId, providerId, modelId, revision, readable]);
  const format = (value?: number, explicit = false) => value === undefined ? t("settings.modelAdvanced.undeclared") : <>
    {exact(value)}{!explicit && value === route.contextWindow && route.metadata?.contextWindowSource === "estimated"
      && <small>{t("settings.modelAdvanced.estimated")}</small>}
  </>;
  return <Fact label={name}>
    <div>{t("settings.modelAdvanced.defaultContext")} · {format(budget?.defaultContextWindowTokens)}</div>
    <div>{t("settings.modelAdvanced.effectiveContext")} · {format(budget?.effectiveContextWindowTokens, budget?.customized)}</div>
  </Fact>;
}

function ModelImageInputSetting({ controller, target, connected, declared, t }: {
  readonly controller: AppController; readonly target: ModelWorkingContextTarget; readonly connected: boolean; readonly declared?: boolean; readonly t: Translator;
}): JSX.Element {
  const [observed, setObserved] = useState<ModelImageInputChoiceView>();
  const [writing, setWriting] = useState(false), [failed, setFailed] = useState(false);
  const lifetime = useRef<AbortController | undefined>(undefined), flight = useRef(false);
  const targetKey = JSON.stringify(target);
  const current = useRef({ controller, target });
  current.current = { controller, target };
  useLayoutEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort; flight.current = false;
    setObserved(undefined); setFailed(false); setWriting(false);
    if (connected) void current.current.controller.getModelImageInputOverride?.(current.current.target, abort.signal).then(result => {
      if (!abort.signal.aborted) setObserved(result);
    }).catch(() => { /* An older node exposes only catalog facts. */ });
    return () => abort.abort();
  }, [targetKey, connected]);
  const change = async (choice: string) => {
    const signal = lifetime.current?.signal;
    if (flight.current || !observed?.canConfigure || !connected || !signal || signal.aborted) return;
    flight.current = true; setWriting(true); setFailed(false);
    try {
      const saved = await controller.setModelImageInputOverride(target, observed, choice === "default" ? undefined : choice === "enabled", signal);
      if (!signal.aborted) setObserved(saved);
    } catch {
      if (!signal.aborted) {
        setFailed(true);
        try {
          const current = await controller.getModelImageInputOverride(target, signal);
          if (!signal.aborted) setObserved(current);
        } catch { /* Retain the last observed selection. */ }
      }
    } finally { if (!signal.aborted) { flight.current = false; setWriting(false); } }
  };
  if (!observed?.canConfigure) return <Capability value={observed?.enabled ?? declared} t={t} />;
  const label = observed.mixedDefaults ? t("settings.modelAdvanced.imageInputMixed") : t(observed.defaultEnabled === undefined
    ? "settings.modelAdvanced.undeclared" : observed.defaultEnabled ? "settings.modelAdvanced.supported" : "settings.modelAdvanced.unsupported");
  return <><SelectControl aria-label={t("settings.modelAdvanced.imageInput")} disabled={!connected || writing}
    value={observed.mixed ? "mixed" : observed.enabled === undefined ? "default" : observed.enabled ? "enabled" : "disabled"}
    onChange={event => { void change(event.target.value); }}>
    {observed.mixed && <option value="mixed" disabled>{t("settings.modelAdvanced.imageInputMixed")}</option>}
    <option value="default">{t("settings.modelAdvanced.imageInputDefault", { value: label })}</option>
    <option value="enabled">{t("settings.modelAdvanced.supported")}</option>
    <option value="disabled">{t("settings.modelAdvanced.unsupported")}</option>
  </SelectControl>{failed && <span role="alert">{t("settings.modelAdvanced.imageInputError")}</span>}</>;
}

function ModelCompactionSettings({ controller, target, disabled, t, refreshRevision, onCommitted }: {
  readonly controller: AppController;
  readonly target: ModelWorkingContextRoute;
  readonly disabled: boolean;
  readonly t: Translator;
  readonly refreshRevision: number;
  readonly onCommitted: (() => void) | undefined;
}): JSX.Element | null {
  const [context, setContext] = useState<ModelWorkingContextView>();
  const [failed, setFailed] = useState(false);
  const [reading, setReading] = useState(false);
  const [writing, setWriting] = useState(false);
  const [retry, setRetry] = useState(0);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const flight = useRef(false);
  const current = useRef({ controller, target });
  current.current = { controller, target };
  useLayoutEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    flight.current = false;
    setReading(!disabled);
    setWriting(false);
    setFailed(false);
    if (!disabled) {
      void current.current.controller.getModelWorkingContext(current.current.target, abort.signal).then(value => {
        if (!abort.signal.aborted) setContext(value);
      }, () => { if (!abort.signal.aborted) setFailed(true); }).finally(() => {
        if (!abort.signal.aborted) setReading(false);
      });
    }
    const retire = (): void => abort.abort();
    document.addEventListener("visibilitychange", retire);
    window.addEventListener("pagehide", retire);
    return () => {
      abort.abort();
      document.removeEventListener("visibilitychange", retire);
      window.removeEventListener("pagehide", retire);
    };
  }, [target.backendId, target.providerId, target.modelId, disabled, retry, refreshRevision]);

  const defaultPercent = context?.defaultAutoCompactionThresholdPercent;
  const configured = context?.autoCompactionThresholdPercent;
  const change = async (value: string): Promise<void> => {
    const signal = lifetime.current?.signal;
    if (disabled || reading || flight.current || !context?.canConfigure || signal === undefined || signal.aborted) return;
    flight.current = true;
    setWriting(true);
    setFailed(false);
    try {
      const saved = await controller.setModelAutoCompactionThreshold(target, context, value === "default" ? null : Number(value), signal);
      if (!signal.aborted) { setContext(saved); onCommitted?.(); }
    } catch {
      if (!signal.aborted) {
        setFailed(true);
        try {
          const current = await controller.getModelWorkingContext(target, signal);
          if (!signal.aborted) setContext(current);
        } catch { /* Keep the last observed preference available for inspection. */ }
      }
    } finally {
      if (!signal.aborted) { flight.current = false; setWriting(false); }
    }
  };
  if (defaultPercent === undefined && !failed) return null;
  const percentages = Array.from({ length: 46 }, (_, index) => 50 + index);
  return <Section title={t("settings.modelAdvanced.compactionThreshold")} hint={t("settings.modelAdvanced.compactionThresholdHint")}>
    {defaultPercent !== undefined && <SelectControl aria-label={t("settings.modelAdvanced.compactionThreshold")}
      disabled={disabled || reading || writing || !context?.canConfigure} value={configured === undefined ? "default" : String(configured)}
      onChange={event => { void change(event.target.value); }}>
      <option value="default">{t("settings.modelAdvanced.compactionThresholdDefault", { percent: defaultPercent })}</option>
      {percentages.map(percent => <option key={percent} value={String(percent)}>{percent}%</option>)}
    </SelectControl>}
    {failed && <p role="alert">{t("settings.modelAdvanced.compactionThresholdFailed")} <Button disabled={disabled || reading || writing}
      onClick={() => setRetry(value => value + 1)}>{t("common.retry")}</Button></p>}
  </Section>;
}

function ModelPricing({ controller, model, ownerKey, refreshRevision, disabled, onEdit, t }: { readonly controller: AppController; readonly model: ModelView; readonly ownerKey: string; readonly refreshRevision: number; readonly disabled: boolean; readonly onEdit: () => void; readonly t: Translator }): JSX.Element {
  const [price, setPrice] = useState<ModelPriceOverrideView>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  useEffect(() => {
    const abort = new AbortController(); setPrice(undefined); setFailed(false);
    if (!disabled) void controllerRef.current.getModelPriceOverride(model.backendId, model.providerId, model.modelId, abort.signal).then(value => { if (!abort.signal.aborted) setPrice(value); }, () => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [ownerKey, model.backendId, model.providerId, model.modelId, disabled, revision, refreshRevision]);
  const quote = price?.effective;
  const fields = ["inputPerMillion", "outputPerMillion", "cacheReadPerMillion", "cacheWritePerMillion"] as const;
  const labels = ["settings.modelPrice.input", "settings.modelPrice.output", "settings.modelPrice.cacheRead", "settings.modelPrice.cacheWrite"] as const;
  const priced = quote !== undefined && (price?.referenceAvailable || price?.override !== undefined);
  return <Section title={t("settings.modelAdvanced.pricing")}>
    {price?.conflict === true && <p role="status">{t("settings.modelPrice.conflict")}</p>}
    {model.providerAccessKind === "subscription" && !priced ? <p>{t("modelPicker.subscription")}</p> : priced ? fields.map((field, i) => quote[field] === undefined ? null : <Fact key={field} label={t(labels[i]!)}>{quote[field]} {quote.currency} / 1M {price?.override !== undefined && price.referenceAvailable && price.reference[field] !== undefined && price.reference[field] !== quote[field] && <del>{price.reference[field]} {price.reference.currency}</del>}</Fact>) : model.pricingKnown === true && model.pricingSource !== undefined && model.inputCostMicrosPerMillion === 0 && model.outputCostMicrosPerMillion === 0 ? <p>{t("modelPicker.free")}</p> : <p>{t("settings.modelAdvanced.noPricing")}</p>}
    {(model.referenceTariffs?.length ?? 0) > 0 && <details>
      <summary>{t("settings.modelPrice.tariffs")}</summary>
      {model.referenceTariffs!.map((tariff, index) => <section key={index} className="model-advanced-section">
        <h4>{t(`settings.modelPrice.${tariff.variant}`)} · {tariff.currencyCode}</h4>
        <p>{t("settings.modelPrice.interval", { from: tariff.effectiveFrom, until: tariff.effectiveUntil ?? t("settings.modelPrice.openEnd") })}</p>
        {(tariff.minInputTokens !== undefined || tariff.maxInputTokens !== undefined) && <p>{t("settings.modelPrice.tokens", { min: tariff.minInputTokens ?? 0, max: tariff.maxInputTokens ?? t("settings.modelPrice.openEnd") })}</p>}
        {fields.map((field, i) => tariff[field] === undefined ? null : <Fact key={field} label={t(labels[i]!)}>{tariff[field]} {tariff.currencyCode} / 1M</Fact>)}
        {tariff.cacheWrite1hPerMillion !== undefined && <Fact label={t("settings.modelPrice.cacheWrite1h")}>{tariff.cacheWrite1hPerMillion} {tariff.currencyCode} / 1M</Fact>}
        <a href={tariff.sourceUrl} target="_blank" rel="noopener noreferrer">{t("settings.modelPrice.source", { date: tariff.verifiedAt })}</a>
      </section>)}
    </details>}
    {failed && <p role="alert">{t("settings.modelPrice.loadFailed")} <Button disabled={disabled} onClick={() => setRevision(value => value + 1)}>{t("common.retry")}</Button></p>}
    <Button tone="ghost" disabled={disabled} onClick={onEdit}>{t("settings.modelPrice.menu")}</Button>
  </Section>;
}

function Section({ title, hint, children }: { readonly title: string; readonly hint?: string; readonly children: ReactNode }): JSX.Element { return <section className="model-advanced-section"><h3>{title}</h3>{hint && <p className="model-advanced-section__hint">{hint}</p>}{children}</section>; }
function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }): JSX.Element { return <div className="model-advanced-fact"><span>{label}</span><div>{children}</div></div>; }
function Capability({ value, t }: { readonly value?: boolean; readonly t: Translator }): JSX.Element { const Icon = value === true ? Check : value === false ? Minus : CircleHelp; return <span className="model-advanced-capability"><Icon aria-hidden="true" />{t(value === true ? "settings.modelAdvanced.supported" : value === false ? "settings.modelAdvanced.unsupported" : "settings.modelAdvanced.undeclared")}</span>; }
function effortRank(value: string): number { const rank = EFFORT_ORDER.indexOf(value); return rank < 0 ? EFFORT_ORDER.length : rank; }
function adaptedEffort(value: string, supported: readonly string[]): string | undefined { if (supported.includes(value)) return value; return [...supported].sort((a, b) => effortRank(b) - effortRank(a)).find(item => effortRank(item) <= effortRank(value)) ?? [...supported].sort((a, b) => effortRank(a) - effortRank(b))[0]; }
function protocolLabel(value: string): string { if (value === "anthropic-messages") return providerCompatibilityLabel("anthropic"); if (value === "openai-responses") return providerCompatibilityLabel("openaiResponses"); if (value === "openai-completions" || value === "openai-chat") return providerCompatibilityLabel("openaiChat"); if (value === "google-generative-ai") return providerCompatibilityLabel("google"); return value; }

export function ModelAdvancedButton({ name, onClick, t }: { readonly name: string; readonly onClick: () => void; readonly t: Translator }): JSX.Element { return <Button className="provider-model-advanced-button" tone="ghost" aria-label={t("settings.modelAdvanced.open", { name })} onClick={onClick}><SlidersHorizontal aria-hidden="true" /></Button>; }
