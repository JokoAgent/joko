import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type JSX, type SetStateAction } from "react";
import { CirclePlus, Trash2 } from "lucide-react";
import { capabilityNames, isGeminiChatEndpoint, isProviderLoopbackHost } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { AppSnapshot, BackendView, ProviderCompatibilityView, ProviderConfigurationView, ProviderDraft, ProviderDraftRuntime, ProviderModelConfigurationView, ProviderRuntimeConfigurationView, ModelInputModalityView } from "../model.js";
import { deferredToolsRouteEligible, nativeImageRouteEligible, emptyProviderModel, emptyProviderRuntime, hasUnverifiedProviderContext, providerCatalogEndpointValid, providerCompatibilityLabel, providerCredentialBindingsValid, providerEndpointOrigin, providerRequestPathValid, retainCatalogInterfacesForProviderRoute, retainDeferredToolsOnSameRoute, supportsProviderField, updateProviderModelMetadata } from "../provider-runtime-draft.js";
import { applyFreshProviderPresetDefaults, discoveredProviderModelInterface, finalizeProviderPresetEndpoint, modelInterfaceConfiguration, providerPresetRuntime, providerPresets, supportsProviderPreset, updateProviderPresetEndpoint, type ProviderPreset } from "../provider-presets.js";
import { contextTokens } from "./context-token-input.js";
import { detectedProviderPreset, officialProviderMatches, providerPresetName } from "../provider-presets.js";
import { randomUuid } from "../web-crypto.js";
import type { Translator } from "./types.js";
import { Button, CheckboxControl, ErrorBanner, IconButton, Modal, SelectControl, SwitchControl, cx } from "./ui.js";
import { ProviderFlowBackButton, ProviderFlowFooter } from "./ProviderFlow.js";
import { ProviderRuntimeTransferDialog } from "./ProviderRuntimeTransferDialog.js";
import "./provider-editor.css";

interface ProviderEditorProps {
  readonly locale?: string;
  readonly open: boolean; readonly provider?: ProviderConfigurationView; readonly backends: readonly BackendView[];
  readonly preset?: { readonly definition: ProviderPreset; readonly name: string };
  readonly credentials: AppSnapshot["settings"]["credentials"]; readonly providerIds: readonly string[];
  readonly saveCredential: AppController["saveCredential"]; readonly saveProvider: AppController["saveProvider"];
  readonly previewProviderModels?: AppController["previewProviderModels"];
  readonly reviewProviderUpdate?: AppController["reviewProviderUpdate"];
  readonly testProviderDraftConnection?: AppController["testProviderDraftConnection"];
  readonly t: Translator; readonly onClose: () => void; readonly onBack?: () => void; readonly onSaved: () => void;
}

export function ProviderEditor({ open, provider, preset, locale = "en", backends, credentials, providerIds, saveCredential, saveProvider,
  previewProviderModels, reviewProviderUpdate, testProviderDraftConnection, t, onClose, onBack, onSaved }: ProviderEditorProps): JSX.Element {
  const [freshSeeds] = useState(() => new WeakSet<ProviderModelConfigurationView>());
  const newRuntime = (backend: BackendView): ProviderRuntimeConfigurationView | undefined =>
    preset === undefined ? emptyProviderRuntime(backend) : providerPresetRuntime(preset.definition, backend, provider ? undefined : freshSeeds);
  const available = backends.filter((backend) => backend.capabilities.get(capabilityNames.providerManagedCatalog)?.supported === true
    && (backend.providerRuntimeSupport?.protocols.length ?? 0) > 0 && (preset === undefined || supportsProviderPreset(preset.definition, backend)));
  // Adding a Codex option must not displace Zen's previously selected Claude/Pi runtime.
  const first = preset?.definition.id === "opencode" ? available.find(item => item.id !== "codex") ?? available[0] : available[0];
  const initial = (): ProviderDraft => provider === undefined ? {
    id: preset === undefined ? "" : uniqueProviderId(preset.definition.id, providerIds),
    name: preset?.name ?? "",
    kind: "customEndpoint",
    enabled: true,
    revision: 0n,
    runtimes: first === undefined ? [] : [newRuntime(first)!]
  } : { id: provider.id, name: provider.name, kind: provider.kind, enabled: provider.enabled, revision: provider.revision, runtimes: provider.runtimes };
  const [draft, setDraft] = useState<ProviderDraft>(initial);
  const [activeId, setActiveId] = useState(() => draft.runtimes[0]?.backendId ?? available[0]?.id ?? "");
  const initialImageBackend = provider?.geminiImageBackendId ?? (preset?.definition.id === "google-gemini-api" ? available[0]?.id : undefined);
  const [imageBackend, setImageBackend] = useState(initialImageBackend);
  const [imageBackendEdited, setImageBackendEdited] = useState(false);
  const [secrets, setSecrets] = useState<Readonly<Record<string, string>>>({});
  const [idEdited, setIdEdited] = useState(provider !== undefined || preset !== undefined);
  const [saving, setSaving] = useState(false);
  const [retired, setRetired] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [reload, setReload] = useState<{ draft: ProviderDraft; secrets: Readonly<Record<string, string>>; revision: bigint;
    descriptorKey: string; busyCount: number; interruptionReviewId: string; plannedKeys: ReadonlyMap<string, string> }>();
  const [transfer, setTransfer] = useState<{ readonly draft: ProviderDraft; readonly backendId: string;
    readonly descriptorKey: string; readonly secrets: Readonly<Record<string, string>>; readonly savedRevision: bigint | undefined }>();
  const descriptorKey = JSON.stringify(available.map((item) => [item.id, item.instanceGeneration, item.version, item.providerRuntimeSupport]));
  const reviewInputs = useRef({ descriptorKey, revision: provider?.revision, draft, secrets });
  useEffect(() => { reviewInputs.current = { descriptorKey, revision: provider?.revision, draft, secrets }; },
    [descriptorKey, provider?.revision, draft, secrets]);
  const reloadCurrent = reload !== undefined && reload.draft === draft && reload.secrets === secrets
    && reload.revision === provider?.revision && reload.descriptorKey === descriptorKey;
  useEffect(() => { if (reload && !reloadCurrent) setReload(undefined); }, [reload, reloadCurrent]);
  const transferCurrent = transfer !== undefined && transfer.draft === draft && transfer.backendId === activeId
    && transfer.descriptorKey === descriptorKey && transfer.secrets === secrets && transfer.savedRevision === provider?.revision;
  useEffect(() => { if (transfer !== undefined && !transferCurrent) setTransfer(undefined); }, [transfer, transferCurrent]);
  const scope = useRef<{ readonly abort: AbortController; pending: boolean } | undefined>(undefined);
  const api = useMemo(() => ({ saveCredential, saveProvider, reviewProviderUpdate }), [saveCredential, saveProvider, reviewProviderUpdate]);
  const previousApi = useRef(api);
  useEffect(() => {
    const owner = { abort: new AbortController(), pending: false };
    scope.current = owner; setSaving(false);
    if (previousApi.current !== api && open) { setRetired(true); setSecrets({}); setTransfer(undefined); setSaveError(t("settings.customProvider.connectionChanged")); }
    previousApi.current = api;
    return () => { owner.abort.abort(); if (scope.current === owner) scope.current = undefined; };
  }, [api, open, provider?.id, preset?.definition.id]);
  useEffect(() => {
    const next = initial(); setDraft(next); setActiveId(next.runtimes[0]?.backendId ?? available[0]?.id ?? "");
    setSecrets({}); setIdEdited(provider !== undefined || preset !== undefined); setRetired(false); setSaveError(undefined); setTransfer(undefined);
    setImageBackend(initialImageBackend); setImageBackendEdited(false);
  }, [open, provider?.id, preset?.definition.id]);
  const backend = available.find((item) => item.id === activeId);
  const runtime = draft.runtimes.find((item) => item.backendId === activeId);
  const presetForRuntime = (value: ProviderRuntimeConfigurationView): ProviderPreset | undefined =>
    preset?.definition ?? (value.catalogPresetId === undefined ? undefined : providerPresets.find((item) => item.id === value.catalogPresetId));
  const prepareRuntime = (value: ProviderRuntimeConfigurationView): ProviderRuntimeConfigurationView => {
    const matched = presetForRuntime(value);
    return matched === undefined ? value : retainDeferredToolsOnSameRoute(value, finalizeProviderPresetEndpoint(matched, value));
  };
  const eligibleImageBackend = draft.runtimes.find(item => item.backendId === imageBackend && geminiImageRouteEligible(item))?.backendId;
  const updateRuntime: Dispatch<SetStateAction<ProviderRuntimeConfigurationView>> = (update) => setDraft((current) => ({ ...current,
    runtimes: current.runtimes.map(value => value.backendId === activeId
      ? retainDeferredToolsOnSameRoute(value, retainCatalogInterfacesForProviderRoute(value, typeof update === "function" ? update(value) : update)) : value) }));
  const setSecret = (value: string): void => setSecrets((current) => ({ ...current, [activeId]: value }));
  const credentialsValid = (value: ProviderRuntimeConfigurationView): boolean => providerCredentialBindingsValid({ ...value,
    environmentName: value.environmentName.trim() || providerCredentialEnvironment(draft.id || "provider") }, !!secrets[value.backendId]?.trim());
  const originalOutputs = useMemo(() => new Set(provider?.runtimes.flatMap(runtime => runtime.models
    .filter(model => model.maximumOutputTokens === 0).map(model => outputRoute(runtime, model)))), [provider]);
  const runtimeValid = (value: ProviderRuntimeConfigurationView): boolean => {
    const owner = available.find((item) => item.id === value.backendId);
    const origin = providerEndpointOrigin(value.endpoint);
    return owner !== undefined && owner.providerRuntimeSupport!.protocols.includes(value.compatibility)
      && (value.supportsDeferredTools !== true || supportsProviderField(owner, "deferredTools") && value.compatibility === "anthropic")
      && (value.supportsImageGeneration !== true || supportsProviderField(owner, "imageGeneration") && nativeImageRouteEligible(value))
      && origin !== undefined && providerRequestPathValid(value.requestPath) && providerCatalogEndpointValid(value.endpoint, value.modelsEndpoint)
      && value.models.length > 0 && new Set(value.models.map((model) => model.modelId.trim())).size === value.models.length
      && value.models.every((model) => model.modelId.trim() && model.name.trim() && model.inputModalities.length > 0
        && (model.endpoint === undefined || supportsProviderField(owner, "modelEndpoint") && providerEndpointOrigin(model.endpoint) === origin)
        && (model.compatibility === undefined || owner.providerRuntimeSupport!.protocols.includes(model.compatibility))
        && model.inputModalities.every((modality) => modality === "text" || modality === "image")
        && (!modelUsesTokenLimits(model) || !supportsProviderField(owner, "modelLimits") || model.contextWindowTokens >= 0 && validOutputLimit(model, originalOutputs.has(outputRoute(value, model)))))
      && (value.keyless || !!value.credentialId || !!secrets[value.backendId]?.trim() || value.headers.length > 0)
      && (!value.credentialId || value.environmentName.trim() !== "")
      && value.headers.every((header) => header.headerName.trim() && header.credentialId && header.environmentName.trim())
      && credentialsValid(value)
      && (!(value.credentialId || value.headers.length) || value.credentialOrigin === origin || !!secrets[value.backendId]?.trim() && value.headers.length === 0);
  };
  const preparedRuntimes = draft.runtimes.map(prepareRuntime);
  const piOnlyHint = useId();
  const showPiOnlyHint = !provider && !preset && backend?.id === "pi" && preparedRuntimes.length === 1
    && runtime?.models.some(model => model.modelId.trim() && modelUsesTokenLimits(model));
  const invalidContext = draft.runtimes.some(item => item.models.some(invalidContextInput));
  const valid = !invalidContext && draft.id.trim() !== "" && draft.name.trim() !== "" && preparedRuntimes.length > 0 && preparedRuntimes.every(runtimeValid);
  const submit = async (confirmation?: typeof reload): Promise<void> => {
    const owner = scope.current;
    if (confirmation && (!reloadCurrent || confirmation !== reload)) return;
    if (!valid || retired || owner === undefined || owner.pending || owner.abort.signal.aborted) return;
    owner.pending = true; setSaving(true); setSaveError(undefined); setTransfer(undefined);
    const current = (): boolean => scope.current === owner && !owner.abort.signal.aborted;
    const requestedImageBackend = imageBackendEdited ? eligibleImageBackend ?? "" : provider === undefined ? eligibleImageBackend : undefined;
    let prepared: ProviderDraft = {
      ...draft, id: draft.id.trim(), name: draft.name.trim(),
      runtimes: preparedRuntimes,
      ...(requestedImageBackend !== undefined && (draft.enabled || requestedImageBackend === "") ? { geminiImageBackendSelection: requestedImageBackend } : {})
    };
    let credentialSaved = false;
    try {
      const plannedKeys = confirmation?.plannedKeys ?? new Map(prepared.runtimes
        .filter(item => !item.keyless && secrets[item.backendId]?.trim())
        .map(item => [item.backendId, providerCredentialId(prepared.id)]));
      if (provider && [...provider.runtimes, ...prepared.runtimes].some(item => item.supportsImageGeneration)) {
        if (!api.reviewProviderUpdate || provider.revision !== draft.revision) throw new Error("The Provider review is no longer available.");
        const proposed = prepared.runtimes.map(item => {
          const credentialId = plannedKeys.get(item.backendId);
          return credentialId ? { ...item, credentialId, credentialOrigin: providerEndpointOrigin(item.endpoint)!,
            environmentName: item.environmentName.trim() || providerCredentialEnvironment(prepared.id) } : item;
        });
        const review = await api.reviewProviderUpdate({ ...prepared, runtimes: proposed }, owner.abort.signal);
        if (!current()) return;
        const latest = reviewInputs.current;
        if (latest.descriptorKey !== descriptorKey || latest.revision !== provider.revision || latest.draft !== draft || latest.secrets !== secrets) {
          throw new Error("The Provider changed during review.");
        }
        if (review.busyCount > 0) {
          if (!review.interruptionReviewId) throw new Error("The active Codex tasks cannot be confirmed.");
          if (confirmation?.interruptionReviewId !== review.interruptionReviewId) {
            setReload({ ...review, draft, secrets, plannedKeys, descriptorKey, revision: provider.revision });
            return;
          }
          prepared = { ...prepared, interruptReviewId: review.interruptionReviewId };
        }
      }
      setReload(undefined);
      for (const value of prepared.runtimes) {
        const secret = secrets[value.backendId]?.trim();
        if (value.keyless || !secret) continue;
        const credentialId = plannedKeys.get(value.backendId)!;
        const environmentName = value.environmentName.trim() || providerCredentialEnvironment(prepared.id);
        await api.saveCredential({ id: credentialId, name: prepared.name + " API key", kind: "apiKey", providerId: "", secret }, owner.abort.signal);
        if (!current()) return;
        credentialSaved = true;
        prepared = { ...prepared, runtimes: prepared.runtimes.map((item) => item.backendId === value.backendId
          ? { ...item, credentialId, environmentName, credentialOrigin: providerEndpointOrigin(item.endpoint)! } : item) };
        setDraft({ ...prepared, interruptReviewId: undefined }); setSecrets((values) => ({ ...values, [value.backendId]: "" }));
      }
      if (!current()) return;
      // Keep raw text and host facts in the retry draft. Only send declarations,
      // after applying recommendations tied to the untouched preset objects.
      const runtimes = prepared.runtimes.map(value => {
        const runtime = provider === undefined ? applyFreshProviderPresetDefaults(value, freshSeeds) : value;
        return { ...runtime, models: runtime.models.map(model => {
          const { contextWindowInput, maximumOutputInput: _outputInput, contextWindowVerified: _readOnly, ...saved } = model;
          return contextWindowInput !== undefined && !modelUsesTokenLimits(model) ? { ...saved, contextWindowTokens: 0 } : saved;
        }) };
      });
      await api.saveProvider({ ...prepared, runtimes }, owner.abort.signal);
      if (current()) { setSecrets({}); onSaved(); }
    } catch {
      if (current()) {
        setReload(undefined);
        setSaveError(t(credentialSaved ? "settings.customProvider.credentialSaved" : "settings.customProvider.saveFailed"));
      }
    }
    finally { if (current()) { owner.pending = false; setSaving(false); } }
  };
  const unavailable = draft.runtimes.filter((value) => !available.some((item) => item.id === value.backendId));
  const credentialMismatch = runtime !== undefined && !!(runtime.credentialId || runtime.headers.length) && runtime.credentialOrigin !== providerEndpointOrigin(runtime.endpoint);
  return <>
    <Modal open={open} title={provider !== undefined ? t("settings.editProvider", { name: provider.name }) : preset === undefined
      ? t("settings.customProvider.addTitle") : t("settings.providerWizard.titleWith", { name: preset.name })} size="large" className="provider-editor-modal" onClose={onClose}
      headerLeading={<ProviderFlowBackButton onBack={onBack ?? onClose} t={t} />}>
      <form className="settings-form provider-editor provider-editor--guided" aria-busy={saving} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {saveError && <ErrorBanner message={saveError} />}
        <fieldset className="provider-editor__fields" disabled={saving || retired}>
          <p>{preset === undefined ? t("settings.customProvider.description") : <a href={preset.definition.docsUrl} target="_blank" rel="noreferrer">{t("settings.providerWizard.providerDocs")}</a>}</p>
          <label className="field"><span>{t("settings.displayName")}</span><input required value={draft.name} onChange={(event) => { const name = event.target.value;
            setDraft((value) => ({ ...value, name, ...(provider === undefined && !idEdited ? { id: uniqueProviderId(name, providerIds) } : {}) })); }} placeholder={t("settings.customProvider.namePlaceholder")} /></label>
          <div className="provider-editor__segments" role="tablist" aria-label={t("settings.customProvider.runtime")} onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key) || available.length === 0) return;
            event.preventDefault(); const position = Math.max(0, available.findIndex((item) => item.id === activeId));
            const next = event.key === "Home" ? 0 : event.key === "End" ? available.length - 1 : (position + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1) + available.length) % available.length;
            setActiveId(available[next]!.id); event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}>
            {available.map((item) => <button key={item.id} type="button" role="tab" tabIndex={activeId === item.id ? 0 : -1} aria-selected={activeId === item.id} className={cx(activeId === item.id && "is-active")} onClick={() => setActiveId(item.id)}>{item.name}</button>)}
          </div>
          {available.length === 0 && <p>{t("settings.customProvider.runtimeUnavailable")}</p>}
          {unavailable.map((value) => <div className="setting-row" key={value.backendId}><p>{t("settings.runtimeEditor.unavailable", { runtime: backends.find((item) => item.id === value.backendId)?.name ?? value.backendId })}</p>
            <Button onClick={() => setDraft((current) => ({ ...current, runtimes: current.runtimes.filter((item) => item.backendId !== value.backendId) }))}>{t("common.remove")}</Button></div>)}
          {backend !== undefined && runtime === undefined && <Button onClick={() => {
            const configured = newRuntime(backend);
            if (configured !== undefined) setDraft((current) => ({ ...current, runtimes: [...current.runtimes, configured] }));
          }}>{t("settings.runtimeEditor.configure", { runtime: backend.name })}</Button>}
          {backend !== undefined && runtime !== undefined && <section role="tabpanel" aria-label={backend.name}>
            <div className="provider-editor__models-heading"><p>{t("settings.runtimeEditor.independent")}</p><Button disabled={available.length < 2 || invalidContext} onClick={() => setTransfer({ draft, backendId: activeId, descriptorKey, secrets, savedRevision: provider?.revision })}>{t("settings.runtimeTransfer.open")}</Button>
              <Button onClick={() => { setDraft((current) => ({ ...current, runtimes: current.runtimes.filter((item) => item.backendId !== activeId) })); setSecret(""); }}>{t("settings.runtimeEditor.remove")}</Button></div>
            <label className="field"><span>{t("settings.customProvider.protocol")}</span><SelectControl value={runtime.compatibility} onChange={(event) => updateRuntime((value) => ({ ...value, compatibility: event.target.value as ProviderCompatibilityView,
              authHeader: supportsProviderField(backend, "authHeader") && event.target.value !== "anthropic" }))}>{providerCompatibilityOptions(backend)}</SelectControl></label>
            <label className="field"><span>{t("settings.customProvider.baseUrl")}</span><input required type="url" value={runtime.endpoint} onChange={(event) => {
              const endpoint = event.target.value;
              if (!provider && secrets[activeId] && providerEndpointOrigin(runtime.endpoint)
                && providerEndpointOrigin(endpoint) !== providerEndpointOrigin(runtime.endpoint)) setSecret("");
              updateRuntime((value) => {
                const matched = presetForRuntime(value);
                return matched === undefined ? { ...value, endpoint } : updateProviderPresetEndpoint(matched, value, backend, endpoint, provider ? undefined : freshSeeds);
              });
            }} placeholder="https://api.example.com/v1" /><small>{t("settings.endpointSafety")}</small></label>
            {supportsProviderField(backend, "requestPath") && <label className="field"><span>{t("settings.runtimeEditor.requestPath")}</span><input value={runtime.requestPath ?? ""} placeholder="/responses" onChange={(event) => updateRuntime((value) => ({ ...value, requestPath: event.target.value || undefined }))} /></label>}
            {supportsProviderField(backend, "modelsEndpoint") && <label className="field"><span>{t("settings.runtimeEditor.modelsEndpoint")}</span><input inputMode="url" value={runtime.modelsEndpoint ?? ""} onChange={(event) => updateRuntime((value) => ({ ...value, modelsEndpoint: event.target.value || undefined }))} /><small>{t("settings.runtimeEditor.sameOrigin")}</small></label>}
            {supportsProviderField(backend, "deferredTools") && runtime.compatibility === "anthropic" &&
              <label className="setting-row"><span>{t("settings.runtimeEditor.deferredTools")}</span>
                <SwitchControl aria-label={t("settings.runtimeEditor.deferredTools")} checked={runtime.supportsDeferredTools === true}
                  disabled={!runtime.supportsDeferredTools && !deferredToolsRouteEligible(prepareRuntime(runtime))}
                  onChange={event => updateRuntime(value => ({ ...prepareRuntime(value), supportsDeferredTools: event.target.checked }))} /></label>}
            {supportsProviderField(backend, "imageGeneration") && nativeImageRouteEligible(runtime) &&
              <label className="setting-row"><span>{t("settings.runtimeEditor.nativeImages")}<small>{t("settings.runtimeEditor.nativeImagesHelp")}</small></span>
                <SwitchControl aria-label={t("settings.runtimeEditor.nativeImages")} checked={runtime.supportsImageGeneration === true}
                  onChange={event => updateRuntime(value => ({ ...value, supportsImageGeneration: event.target.checked }))} /></label>}
            <div className="provider-editor__segments" role="group" aria-label={t("settings.customProvider.authentication")}>
              <button type="button" aria-pressed={!runtime.keyless} className={cx(!runtime.keyless && "is-active")} onClick={() => updateRuntime((value) => ({ ...value, keyless: false, authHeader: supportsProviderField(backend, "authHeader") && value.compatibility !== "anthropic" }))}>{t("settings.apiKey")}</button>
              {supportsProviderField(backend, "keyless") && <button type="button" aria-pressed={runtime.keyless} className={cx(runtime.keyless && "is-active")} onClick={() => { updateRuntime((value) => ({ ...value, keyless: true, authHeader: false, credentialId: "", environmentName: "", credentialOrigin: "", headers: [] })); setSecret(""); }}>{t("settings.customProvider.noAuthentication")}</button>}
            </div>
            {!runtime.keyless && <><label className="field"><span>{t("settings.customProvider.apiKeyValue")}</span><input type="password" autoComplete="new-password" value={secrets[activeId] ?? ""} onChange={(event) => setSecret(event.target.value)} placeholder={runtime.credentialId ? t("settings.customProvider.apiKeyKeep") : t("settings.customProvider.apiKeyPlaceholder")} /><small>{t("settings.customProvider.secretBody")}</small></label>
              <label className="field"><span>{t("settings.customProvider.savedCredential")}</span><SelectControl value={runtime.credentialId} onChange={(event) => { setSecret(""); updateRuntime((value) => ({ ...value, credentialId: event.target.value,
                environmentName: value.environmentName.trim() || (event.target.value ? providerCredentialEnvironment(draft.id || "provider") : ""),
                credentialOrigin: value.headers.length ? value.credentialOrigin : event.target.value ? providerEndpointOrigin(value.endpoint) ?? "" : "" })); }}>
                <option value="">{t("settings.customProvider.newCredential")}</option>{credentials.filter((item) => item.kind === "apiKey" || item.id === runtime.credentialId).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                {runtime.credentialId && !credentials.some((item) => item.id === runtime.credentialId) && <option value={runtime.credentialId}>{t("settings.runtimeTransfer.credentialSet")}</option>}
              </SelectControl></label>
              <label className="field"><span>{t("settings.environmentName")}</span><input value={runtime.environmentName} onChange={(event) => updateRuntime((value) => ({ ...value, environmentName: event.target.value }))} placeholder={providerCredentialEnvironment(draft.id || "provider")} /></label>
              {supportsProviderField(backend, "authHeader") && <label className="setting-row"><span>{t("settings.authorizationHeader")}</span><SwitchControl checked={runtime.authHeader} onChange={(event) => updateRuntime((value) => ({ ...value, authHeader: event.target.checked }))} /></label>}
            </>}
            {geminiImageRouteEligible(runtime) && <label className="setting-row"><span>{t("settings.providerWizard.geminiImageReuse")}</span>
              <CheckboxControl checked={imageBackend === activeId} onChange={event => {
                setImageBackend(event.target.checked ? activeId : undefined); setImageBackendEdited(true);
              }} />
            </label>}
            {credentialMismatch && <div className="provider-editor__credential-authority"><p role="alert">{t("settings.runtimeEditor.originChanged")}</p>
              <Button onClick={() => updateRuntime((value) => ({ ...value, credentialId: "", environmentName: "", credentialOrigin: "", headers: [] }))}>{t("settings.runtimeEditor.clearCredentials")}</Button></div>}
            {!credentialsValid(runtime) && <p role="alert">{t("settings.runtimeEditor.credentialConflict")}</p>}
            {supportsProviderField(backend, "headers") && <ProviderHeaderFields runtime={runtime} credentials={credentials} setRuntime={updateRuntime} t={t} />}
            {open && !retired && previewProviderModels !== undefined && <ProviderModelPreview key={activeId} backend={backend}
              runtime={draftPreviewRuntime(prepareRuntime(runtime), provider?.revision === draft.revision ? provider : undefined)}
              locale={locale}
              onDetected={provider || preset || runtime.catalogPresetId || saving ? undefined : detected => {
                const seed = providerPresetRuntime(detected, backend, freshSeeds);
                if (!seed || providerEndpointOrigin(seed.endpoint) !== providerEndpointOrigin(runtime.endpoint)) return;
                const name = draft.name.trim() || providerPresetName(detected, locale);
                setDraft(current => ({ ...current, name, id: current.id || uniqueProviderId(detected.id, providerIds) }));
                updateRuntime(value => {
                  const edited = value.models.filter(model => model.modelId.trim() || model.name.trim());
                  return { ...value, catalogPresetId: detected.id, endpoint: seed.endpoint, compatibility: seed.compatibility,
                    modelsEndpoint: value.modelsEndpoint ?? seed.modelsEndpoint, authHeader: seed.authHeader,
                    models: edited.length ? edited : seed.models.length ? seed.models : value.models };
                });
              }}
              test={testProviderDraftConnection}
              catalogId={preset?.definition.id ?? runtime.catalogPresetId} secret={secrets[activeId]?.trim() ?? ""}
              preview={previewProviderModels} updateRuntime={updateRuntime} t={t} />}
            <ProviderRuntimeModels originalOutputs={originalOutputs} draft={runtime} setDraft={updateRuntime} backend={backend} t={t} />
          </section>}
          <details className="provider-editor__advanced"><summary>{t("settings.customProvider.advancedProvider")}</summary>
            <label className="field"><span>{t("settings.providerId")}</span><input required disabled={provider !== undefined} value={draft.id} onChange={(event) => { setIdEdited(true); setDraft((current) => ({ ...current, id: event.target.value })); }} /></label>
            <label className="setting-row"><span>{t("common.enabled")}</span><SwitchControl checked={draft.enabled} onChange={(event) => setDraft((current) => ({ ...current, enabled: event.target.checked }))} /></label>
          </details>
        </fieldset>
        <ProviderFlowFooter className="provider-editor__actions">
          {showPiOnlyHint && <small id={piOnlyHint}>{t("settings.customProvider.piOnly")}</small>}
          <Button type="submit" tone="primary" disabled={!valid || retired} aria-disabled={saving || undefined}
            aria-describedby={showPiOnlyHint ? piOnlyHint : undefined}>{saving ? t("settings.customProvider.saving") : t("common.save")}</Button>
        </ProviderFlowFooter>
      </form>
    </Modal>
    {open && !retired && reloadCurrent && <Modal open title={t("settings.runtimeEditor.reloadTitle")}
      onClose={() => { if (!saving) setReload(undefined); }}>
      <p>{t("settings.runtimeEditor.reloadBody", { count: reload.busyCount })}</p>
      <ProviderFlowFooter>
        <Button disabled={saving} onClick={() => setReload(undefined)}>{t("common.cancel")}</Button>
        <Button tone="danger" disabled={saving} onClick={() => { void submit(reload); }}>{t("settings.runtimeEditor.interruptSave")}</Button>
      </ProviderFlowFooter>
    </Modal>}
    {open && transferCurrent && backend !== undefined && runtime !== undefined && !retired && <ProviderRuntimeTransferDialog source={runtime} sourceBackend={backend} sourceHasSecret={!!secrets[activeId]?.trim()}
      targets={available.filter((item) => item.id !== activeId).map((item) => ({ backend: item, draft: draft.runtimes.find((value) => value.backendId === item.id) ?? emptyProviderRuntime(item), hasSecret: !!secrets[item.id]?.trim() }))}
      t={t} onClose={() => setTransfer(undefined)} onApply={(changes) => {
        setDraft((current) => ({ ...current, runtimes: [...current.runtimes.filter((value) => !changes.some((change) => change.runtime.backendId === value.backendId)), ...changes.map((change) => change.runtime)] }));
        setSecrets((current) => { const next = { ...current }; for (const change of changes) {
          next[change.runtime.backendId] = change.authenticationSelected ? current[activeId] ?? "" : providerEndpointOrigin(change.runtime.endpoint) === providerEndpointOrigin(draft.runtimes.find((value) => value.backendId === change.runtime.backendId)?.endpoint ?? "") ? current[change.runtime.backendId] ?? "" : "";
        } return next; });
        setTransfer(undefined);
      }} />}
  </>;
}

function geminiImageRouteEligible(runtime: ProviderRuntimeConfigurationView): boolean {
  return !runtime.keyless && runtime.headers.length === 0 && runtime.compatibility === "openaiCompletions" && isGeminiChatEndpoint(runtime.endpoint);
}

function draftPreviewRuntime(runtime: ProviderRuntimeConfigurationView, original?: ProviderConfigurationView): ProviderDraftRuntime {
  const saved = original?.runtimes.find(item => item.backendId === runtime.backendId);
  if (!original || !saved || !saved.headers.length || saved.keyless || runtime.keyless
    || saved.endpoint.trim() !== runtime.endpoint.trim() || saved.modelsEndpoint?.trim() !== runtime.modelsEndpoint?.trim()
    || saved.credentialOrigin !== runtime.credentialOrigin || saved.headers.length !== runtime.headers.length
    || saved.headers.some((item, index) => {
      const current = runtime.headers[index]!;
      return item.credentialId !== current.credentialId || item.headerName !== current.headerName || item.environmentName !== current.environmentName;
    })) return runtime;
  return { ...runtime, savedHeaders: { providerId: original.id, revision: original.revision } };
}

function ProviderModelPreview({ backend, runtime, catalogId, secret, preview, test, updateRuntime, locale, onDetected, t }: {
  readonly locale: string;
  readonly onDetected?: (preset: ProviderPreset) => void;
  readonly backend: BackendView;
  readonly runtime: ProviderDraftRuntime;
  readonly test?: AppController["testProviderDraftConnection"];
  readonly catalogId?: string;
  readonly secret: string;
  readonly preview: NonNullable<AppController["previewProviderModels"]>;
  readonly updateRuntime: Dispatch<SetStateAction<ProviderRuntimeConfigurationView>>;
  readonly t: Translator;
}): JSX.Element {
  const [models, setModels] = useState<readonly ProviderModelConfigurationView[]>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [detection, setDetection] = useState<{ preset?: ProviderPreset; conflict?: boolean }>();
  const requested = useRef(false);
  const [query, setQuery] = useState("");
  const [visible, setVisible] = useState(60);
  const request = useRef<AbortController | undefined>(undefined);
  const origin = providerEndpointOrigin(runtime.endpoint);
  const route = JSON.stringify([backend.instanceGeneration, runtime.compatibility, runtime.endpoint, runtime.modelsEndpoint, runtime.keyless,
    runtime.credentialId, runtime.credentialOrigin, runtime.headers, runtime.savedHeaders?.providerId, runtime.savedHeaders?.revision.toString()]);
  useEffect(() => {
    requested.current = false;
    setModels(undefined); setFailed(false); setPending(false); setQuery(""); setVisible(60);
    return () => { request.current?.abort(); request.current = undefined; };
  }, [preview, route, secret]);
  const allowed = origin !== undefined && providerCatalogEndpointValid(runtime.endpoint, runtime.modelsEndpoint)
    && (!runtime.headers.length || !!runtime.savedHeaders && runtime.credentialOrigin === origin && supportsProviderField(backend, "headers"))
    && (runtime.keyless
      ? supportsProviderField(backend, "keyless") && isProviderLoopbackHost(new URL(origin).hostname)
      : !!secret || (!!runtime.credentialId || !!runtime.savedHeaders) && runtime.credentialOrigin === origin);
  const load = async (detect = false): Promise<void> => {
    if (!allowed || request.current !== undefined) return;
    requested.current = true;
    const owner = new AbortController();
    request.current = owner;
    setPending(true); setFailed(false);
    try {
      const result = await preview(detect ? { ...runtime, detectDeployment: true } : runtime, secret, owner.signal);
      if (owner.signal.aborted) return;
      if (detect) {
        const ids = result.detectedPresetIds;
        const preset = ids.length === 1 ? providerPresets.find(item => item.id === ids[0]) : undefined;
        setDetection({ conflict: ids.length > 1, preset: preset && detectedProviderPreset(preset, backend, runtime) });
      }
      setFailed(result.catalogUnavailable);
      if (!result.catalogUnavailable) setModels(result.models);
    }
    catch { if (!owner.signal.aborted) setFailed(true); }
    finally {
      if (request.current === owner) { request.current = undefined; setPending(false); }
    }
  };
  const adding = !!onDetected;
  useEffect(() => {
    setDetection(undefined);
    if (!adding || !origin || runtime.credentialId || runtime.headers.length) return;
    const timer = setTimeout(() => {
      const matches = officialProviderMatches(runtime.endpoint);
      const preset = matches.length === 1 ? detectedProviderPreset(matches[0]!, backend, runtime) : undefined;
      if (matches.length) setDetection({ preset, conflict: matches.length > 1 });
      if (!allowed || requested.current || matches.length > 1 || runtime.models.some(model => model.previewId)) return;
      if (!matches.length && !runtime.modelsEndpoint && !/\/(?:messages|responses|models|completions)\/*$/u.test(runtime.endpoint)) void load(true);
      else if (preset) void load();
    }, 400);
    return () => clearTimeout(timer);
  }, [adding, route, secret, allowed, preview]);
  const toggle = (model: ProviderModelConfigurationView, checked: boolean): void => {
    const defaults = emptyProviderModel(backend);
    const thinking = supportsProviderField(backend, "modelThinkingLevels");
    const selected = discoveredProviderModelInterface(model.modelId, backend, runtime.endpoint, catalogId);
    const supportsImages = selected?.defaults?.modalities?.input?.includes("image") ?? selected?.defaults?.supportsImageInput ?? model.inputModalities.includes("image");
    const candidate: ProviderModelConfigurationView = {
      ...defaults,
      ...(selected === undefined ? {} : modelInterfaceConfiguration(selected, runtime.endpoint)),
      modelId: model.modelId,
      previewId: model.previewId,
      inheritedFields: model.inheritedFields,
      contextWindowMaxTokens: model.contextWindowMaxTokens,
      contextWindowVerified: model.contextWindowVerified,
      name: model.name,
      mode: model.mode,
      supportsTools: selected?.defaults?.supportsToolCalls ?? model.supportsTools,
      inputModalities: supportsProviderField(backend, "modelInputModalities") && supportsImages ? ["text", "image"] : ["text"],
      contextWindowTokens: supportsProviderField(backend, "modelLimits") && !hasUnverifiedProviderContext(model) ? model.contextWindowTokens : 0,
      maximumOutputTokens: supportsProviderField(backend, "modelLimits") ? model.maximumOutputTokens || defaults.maximumOutputTokens : 0,
      reasoning: thinking && model.reasoning,
      thinkingLevels: thinking ? model.thinkingLevels : [],
      defaultEffort: thinking && model.reasoning ? model.defaultEffort : undefined,
      supportsFastMode: supportsProviderField(backend, "modelFastMode") && model.supportsFastMode
    };
    updateRuntime(value => ({ ...value, models: checked
      ? [...value.models.filter(item => item.modelId !== candidate.modelId && (item.modelId || item.name)), candidate]
      : value.models.filter(item => item.modelId !== candidate.modelId) }));
  };
  const search = query.trim().toLocaleLowerCase();
  const filtered = models?.filter(model => [model.name, model.modelId].some(value => value.toLocaleLowerCase().includes(search)));
  return <section className="provider-editor__section provider-model-preview" aria-busy={pending}>
    {onDetected && detection && <div role="status">
      <p>{detection.preset ? t("settings.providerWizard.detected", { name: providerPresetName(detection.preset, locale) })
        : t(detection.conflict ? "settings.providerWizard.ambiguous" : "settings.providerWizard.unidentified")}</p>
      {detection.preset && <div className="provider-editor__segments">
        <Button onClick={() => onDetected(detection.preset!)}>{t("settings.providerWizard.usePreset")}</Button>
        <Button onClick={() => setDetection(undefined)}>{t("settings.providerWizard.keepCustom")}</Button>
      </div>}
    </div>}
    <Button disabled={!allowed || pending} onClick={() => { void load(); }}>{pending ? t("common.loading") : t("settings.providerWizard.discoverModels")}</Button>
    {test && <ProviderDraftProbe runtime={runtime} secret={secret} route={route} allowed={allowed} test={test} t={t} />}
    {failed && <ErrorBanner message={t("settings.providerWizard.discoveryFailed")} />}
    {models !== undefined && <>
      {models.length > 0 && <label className="field"><span>{t("settings.providerWizard.searchDiscoveredModels")}</span><input
        value={query} onChange={(event) => { setQuery(event.target.value); setVisible(60); }} /></label>}
      {filtered?.length === 0 && <p role="status">{t("settings.providerWizard.noDiscoveredModels")}</p>}
      <div className="provider-model-preview__results">{filtered?.slice(0, visible).map(model => <label key={model.modelId}>
        <CheckboxControl checked={runtime.models.some(item => item.modelId === model.modelId)} onChange={event => toggle(model, event.target.checked)} />
        <span>{model.name}{model.name !== model.modelId && <small>{model.modelId}</small>}</span>
      </label>)}</div>
      {(filtered?.length ?? 0) > visible && <Button onClick={() => setVisible(current => current + 60)}>{t("settings.providerWizard.moreModels")}</Button>}
    </>}
  </section>;
}

function ProviderDraftProbe({ runtime, secret, route, allowed, test, t }: {
  readonly runtime: ProviderDraftRuntime;
  readonly secret: string;
  readonly route: string;
  readonly allowed: boolean;
  readonly test: NonNullable<AppController["testProviderDraftConnection"]>;
  readonly t: Translator;
}): JSX.Element {
  const owner = useRef<AbortController | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const selected = runtime.models.find(item => modelUsesTokenLimits(item) && item.modelId.trim());
  const modelId = selected?.modelId.trim() ?? "";
  const endpoint = selected?.endpoint ?? runtime.endpoint;
  const compatibility = selected?.compatibility ?? runtime.compatibility;
  const hint = useId();
  const canTest = allowed && !selected?.catalogInterfaceUnavailable && providerRequestPathValid(runtime.requestPath)
    && providerEndpointOrigin(endpoint) === providerEndpointOrigin(runtime.endpoint)
    && (!runtime.savedHeaders || endpoint === runtime.endpoint);
  useEffect(() => {
    setResult(undefined); setPending(false);
    return () => { owner.current?.abort(); owner.current = undefined; };
  }, [test, route, secret, modelId, endpoint, compatibility, runtime.requestPath, canTest]);
  const probe = async () => {
    if (!canTest || owner.current) return;
    const request = new AbortController();
    owner.current = request;
    setPending(true); setResult(undefined);
    try {
      const response = await test({ ...runtime, endpoint, compatibility }, secret, modelId, request.signal);
      if (request.signal.aborted) return;
      setResult({ ok: response.ok, message: response.ok ? t("settings.connectionTestPassed", { ms: response.latencyMs })
        : t("settings.connectionTestFailed", { code: response.code, detail: response.detail || response.code }) });
    } catch {
      if (!request.signal.aborted) setResult({ ok: false, message: t("settings.providerWizard.probeFailed") });
    } finally {
      if (owner.current === request) { owner.current = undefined; setPending(false); }
    }
  };
  return <div className="provider-draft-probe">
    <Button disabled={!canTest || pending} aria-describedby={hint} onClick={() => { void probe(); }}>
      {t(pending ? "settings.testingConnection" : "settings.testConnection")}</Button>
    {pending && <Button onClick={() => { owner.current?.abort(); owner.current = undefined; setPending(false); }}>{t("common.cancel")}</Button>}
    <small id={hint}>{modelId ? t("settings.providerWizard.probeModel", { model: modelId }) : t("settings.providerWizard.probeCatalog")}</small>
    {result && (result.ok ? <span role="status">{result.message}</span> : <ErrorBanner message={result.message} />)}
  </div>;
}

function ProviderHeaderFields({ runtime, setRuntime, credentials, t }: { readonly runtime: ProviderRuntimeConfigurationView;
  readonly setRuntime: Dispatch<SetStateAction<ProviderRuntimeConfigurationView>>; readonly credentials: AppSnapshot["settings"]["credentials"]; readonly t: Translator }): JSX.Element {
  return <fieldset className="provider-editor__section"><legend>{t("settings.headerBindings")}</legend>
    {runtime.headers.map((header, index) => <div className="provider-binding-row" key={index}>
      <label className="field"><span>{t("settings.headerName")}</span><input value={header.headerName} onChange={(event) => setRuntime((value) => ({ ...value, headers: value.headers.map((item, position) => position === index ? { ...item, headerName: event.target.value } : item) }))} /></label>
      <label className="field"><span>{t("settings.credentialReference")}</span><SelectControl value={header.credentialId} onChange={(event) => setRuntime((value) => ({ ...value, credentialOrigin: value.credentialId || value.headers.some((item, position) => position !== index && (item.credentialId || item.environmentName)) ? value.credentialOrigin : providerEndpointOrigin(value.endpoint) ?? "", headers: value.headers.map((item, position) => position === index ? { ...item, credentialId: event.target.value } : item) }))}>
        <option value="">{t("common.none")}</option>{credentials.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</SelectControl></label>
      <label className="field"><span>{t("settings.environmentName")}</span><input value={header.environmentName} onChange={(event) => setRuntime((value) => ({ ...value, headers: value.headers.map((item, position) => position === index ? { ...item, environmentName: event.target.value } : item) }))} /></label>
      <IconButton label={t("common.remove")} onClick={() => setRuntime((value) => ({ ...value, headers: value.headers.filter((_, position) => position !== index) }))}><Trash2 aria-hidden="true" /></IconButton>
    </div>)}
    <Button onClick={() => setRuntime((value) => ({ ...value, keyless: false, headers: [...value.headers, { headerName: "", credentialId: "", environmentName: "" }] }))}><CirclePlus aria-hidden="true" />{t("settings.addHeader")}</Button>
  </fieldset>;
}

function invalidContextInput(model: ProviderModelConfigurationView): boolean {
  const input = model.contextWindowInput?.trim();
  if (!input || !modelUsesTokenLimits(model)) return false;
  const tokens = contextTokens(input);
  return tokens === undefined || tokens < 1_000 || tokens > 100_000_000;
}

function ProviderContextField({ model, t, onChange }: { readonly model: ProviderModelConfigurationView; readonly t: Translator;
  readonly onChange: (patch: Partial<ProviderModelConfigurationView>) => void }): JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  const description = useId();
  const invalid = invalidContextInput(model);
  const unverified = !invalid && !!model.modelId.trim() && hasUnverifiedProviderContext(model);
  return <div className="provider-model-context">
    <label className="field"><span>{t("settings.contextWindow")}</span>
      <input ref={input} type="text" maxLength={32} placeholder="128K" aria-invalid={invalid}
        aria-describedby={invalid || unverified ? description : undefined}
        value={model.contextWindowInput ?? (model.contextWindowTokens || "")}
        onChange={event => {
          const value = event.target.value;
          onChange({ contextWindowInput: value, contextWindowTokens: contextTokens(value) ?? 0 });
        }} />
    </label>
    {invalid && <small id={description} role="alert" className="danger-text">{t("settings.modelAdvanced.contextInvalid", { min: "1,000" })}</small>}
    {unverified && <>
      <small id={description} role="status">{t("settings.customProvider.contextUnverified")}</small>
      <Button tone="ghost" aria-label={t("settings.customProvider.editContext") + " · " + model.modelId}
        onClick={() => { input.current?.focus(); input.current?.select(); }}>{t("settings.customProvider.editContext")}</Button>
    </>}
  </div>;
}

function outputRoute(runtime: ProviderRuntimeConfigurationView, model: ProviderModelConfigurationView): string {
  return JSON.stringify([runtime.backendId, model.endpoint ?? runtime.endpoint, runtime.requestPath,
    model.compatibility ?? runtime.compatibility, model.modelId, model.mode]);
}

function validOutputLimit(model: ProviderModelConfigurationView, allowDefault: boolean): boolean {
  // The wire value 0 omits maxTokens. A typed zero is not a blank draft.
  const raw = model.maximumOutputInput?.trim();
  return model.maximumOutputTokens === 0 ? allowDefault && !raw
    : Number.isSafeInteger(model.maximumOutputTokens) && model.maximumOutputTokens > 0
      && (raw === undefined || /^\d+$/u.test(raw));
}

function ProviderOutputField({ model, allowDefault, t, onChange }: { readonly allowDefault: boolean; readonly model: ProviderModelConfigurationView; readonly t: Translator;
  readonly onChange: (patch: Partial<ProviderModelConfigurationView>) => void }): JSX.Element {
  const error = useId();
  const invalid = !validOutputLimit(model, allowDefault);
  return <label className="field"><span>{t("settings.maximumOutput")}</span>
    <input type="text" inputMode="numeric" maxLength={32} required={!allowDefault} placeholder={allowDefault ? t("settings.modelAdvanced.runtimeDefault") : undefined}
      aria-invalid={invalid} aria-describedby={invalid ? error : undefined}
      value={model.maximumOutputInput ?? (model.maximumOutputTokens || "")}
      onChange={event => {
        const raw = event.target.value;
        onChange({ maximumOutputInput: raw, maximumOutputTokens: /^\d+$/u.test(raw.trim()) ? numericInput(raw) : 0 });
      }} />
    {invalid && <small id={error} role="alert" className="danger-text">{t("settings.modelAdvanced.outputInvalid")}</small>}
  </label>;
}

function ProviderRuntimeModels({ draft, setDraft, backend, t, originalOutputs }: { readonly originalOutputs: ReadonlySet<string>; readonly draft: ProviderRuntimeConfigurationView;
  readonly setDraft: Dispatch<SetStateAction<ProviderRuntimeConfigurationView>>; readonly backend: BackendView; readonly t: Translator }): JSX.Element {
  const updateModel = (index: number, patch: Partial<ProviderModelConfigurationView>): void => setDraft((current) => ({ ...current, models: current.models.map((model, position) => position === index ? updateProviderModelMetadata(model, patch) : model) }));
  return <>      <section className="provider-editor__models"><div className="provider-editor__models-heading"><span><strong>{t("settings.modelsRequired")}</strong><small>{t("settings.customProvider.modelsBody")}</small></span><Button onClick={() => setDraft((current) => ({ ...current, models: [...current.models, emptyProviderModel(backend)] }))}><CirclePlus aria-hidden="true" />{t("settings.addModel")}</Button></div><div className="provider-editor__model-list">{draft.models.map((model, index) => <article className="provider-model-card" key={`model:${index}`}><div className="provider-model-card__heading"><span className="provider-catalog-icon" aria-hidden="true">{modelMonogram(model.name || model.modelId || "M")}</span><span><strong>{model.name || model.modelId || t("settings.newModel")}</strong><small>{model.modelId || t("settings.customProvider.modelRequired")}</small></span>{draft.models.length > 1 && <IconButton className="danger-text" label={t("settings.removeModel")} onClick={() => setDraft((current) => ({ ...current, models: current.models.filter((_, position) => position !== index) }))}><Trash2 aria-hidden="true" /></IconButton>}</div><div className="settings-form__grid"><label className="field"><span>{t("settings.modelId")}</span><input required value={model.modelId} onChange={(event) => updateModel(index, { modelId: event.target.value })} placeholder="model-id" /></label><label className="field"><span>{t("settings.displayName")}</span><input required value={model.name} onChange={(event) => updateModel(index, { name: event.target.value })} /></label>{modelUsesTokenLimits(model) && supportsProviderField(backend, "modelLimits") && <ProviderContextField model={model} t={t} onChange={patch => updateModel(index, patch)} />}{modelUsesTokenLimits(model) && supportsProviderField(backend, "modelLimits") && <ProviderOutputField model={model} allowDefault={originalOutputs.has(outputRoute(draft, model))} t={t} onChange={patch => updateModel(index, patch)} />}</div><details className="provider-model-card__advanced"><summary>{t("settings.customProvider.advancedModelOptions")}</summary><label className="field"><span>{t("settings.modelPurpose")}</span><SelectControl value={model.mode ?? ""} onChange={event => updateModel(index, { mode: event.target.value || undefined })}><option value="" disabled>{t("settings.unspecified")}</option><option value="chat">{t("settings.modelPurposeChat")}</option><option value="audio_speech">{t("settings.modelPurposeSpeech")}</option><option value="realtime">{t("settings.modelPurposeRealtime")}</option><option value="xai_video">{t("settings.modelPurposeVideo")}</option>{model.mode !== undefined && !["chat", "audio_speech", "realtime", "xai_video"].includes(model.mode) && <option value={model.mode}>{model.mode}</option>}</SelectControl></label>{(supportsProviderField(backend, "modelCompatibility") || supportsProviderField(backend, "modelEndpoint")) && <label className="field"><span>{t("settings.apiOverride")}</span><SelectControl value={model.compatibility ?? ""} onChange={(event) => updateModel(index, { compatibility: event.target.value === "" ? undefined : event.target.value as ProviderCompatibilityView })}><option value="">{t("settings.inheritProvider")}</option>{providerCompatibilityOptions(backend)}</SelectControl></label>}{supportsProviderField(backend, "modelEndpoint") && <label className="field"><span>{t("settings.modelEndpoint")}</span><input type="url" value={model.endpoint ?? ""} onChange={(event) => updateModel(index, { endpoint: event.target.value || undefined })} /><small>{t("settings.runtimeEditor.sameOrigin")}</small></label>}{supportsProviderField(backend, "modelInputModalities") && <fieldset className="provider-modalities"><legend>{t("settings.inputModalities")}</legend>{(["text", "image"] as const).map((modality) => <label key={modality}><CheckboxControl checked={model.inputModalities.includes(modality)} onChange={(event) => updateModel(index, { inputModalities: toggleModality(model.inputModalities, modality, event.target.checked) })} />{modality}</label>)}</fieldset>}<div className="settings-form__toggles">{supportsProviderField(backend, "modelThinkingLevels") && <label><CheckboxControl checked={model.reasoning} onChange={(event) => updateModel(index, { reasoning: event.target.checked })} />{t("settings.reasoning")}</label>}{supportsProviderField(backend, "modelFastMode") && <label><CheckboxControl checked={model.supportsFastMode} onChange={(event) => updateModel(index, { supportsFastMode: event.target.checked })} />{t("settings.fastSupported")}</label>}</div>{supportsProviderField(backend, "modelThinkingLevels") && <label className="field"><span>{t("settings.effortMappings")}</span><input value={model.thinkingLevels.map((level) => level.nativeLevel === undefined ? level.effortId : `${level.effortId}:${level.nativeLevel}`).join(", ")} onChange={(event) => updateModel(index, { thinkingLevels: thinkingLevels(event.target.value) })} placeholder="low:low, medium:medium, high:high" /><small>{t("settings.runtimeEditor.effortMappingHelp")}</small></label>}{supportsProviderField(backend, "modelCosts") && <div className="provider-cost-grid">{(["inputCostMicrosPerMillion", "outputCostMicrosPerMillion", "cacheReadCostMicrosPerMillion", "cacheWriteCostMicrosPerMillion"] as const).map((field) => <label className="field" key={field}><span>{t(`settings.${field}`)}</span><input type="number" min={0} value={model[field]} onChange={(event) => updateModel(index, { [field]: numericInput(event.target.value) })} /></label>)}</div>}</details></article>)}</div></section>
    {(supportsProviderField(backend, "modelSampling") || supportsProviderField(backend, "modelCompatibility")) && <AdvancedProviderModels models={draft.models} backend={backend} t={t} onChange={updateModel} />}
  </>;
}
function modelUsesTokenLimits(model: ProviderModelConfigurationView): boolean {
  return model.mode === undefined || model.mode === "chat" || model.mode === "responses";
}
function modelMonogram(name: string): string { return Array.from(name.trim())[0]?.toLocaleUpperCase() ?? "·"; }
const PROVIDER_COMPATIBILITY_BOOLEAN_FIELDS = [
  "supportsDeveloperRole",
  "supportsReasoningEffort",
  "supportsUsageInStreaming",
  "supportsFinishReason",
  "requiresReasoningContentOnAssistantMessages",
  "supportsStore",
  "supportsStrictMode",
  "supportsOpenaiGrammarTools",
  "supportsEagerToolInputStreaming",
  "supportsLongCacheRetention",
  "supportsCacheControlOnTools",
  "supportsStrictTools"
] as const;

function AdvancedProviderModels({ models, backend, t, onChange }: { readonly models: readonly ProviderModelConfigurationView[]; readonly backend: BackendView; readonly t: Translator; readonly onChange: (index: number, patch: Partial<ProviderModelConfigurationView>) => void }): JSX.Element {
  return <fieldset className="provider-editor__section"><legend>{t("settings.advancedModel")}</legend>{models.map((model, index) => <details className="provider-model-advanced" key={`advanced:${model.modelId}:${index}`}><summary>{model.name || model.modelId || t("settings.newModel")}</summary>{supportsProviderField(backend, "modelSampling") && <fieldset><legend>{t("settings.sampling")}</legend><div className="provider-cost-grid">{(["temperature", "topP", "topK", "minP", "repetitionPenalty", "frequencyPenalty", "presencePenalty", "seed"] as const).map((field) => <label className="field" key={field}><span>{t(`settings.sampling.${field}`)}</span><input type="number" step={field === "topK" || field === "seed" ? 1 : "any"} value={model.sampling?.[field] ?? ""} onChange={(event) => onChange(index, { sampling: { ...(model.sampling ?? {}), [field]: optionalNumber(event.target.value) } })} /></label>)}</div></fieldset>}{supportsProviderField(backend, "modelCompatibility") && <fieldset><legend>{t("settings.compatibilityFlags")}</legend><div className="provider-compatibility-grid">{PROVIDER_COMPATIBILITY_BOOLEAN_FIELDS.map((field) => <label className="field" key={field}><span>{t(`settings.compatibility.${field}`)}</span><SelectControl value={optionalBooleanValue(model.compatibilityOptions?.[field])} onChange={(event) => onChange(index, { compatibilityOptions: { ...(model.compatibilityOptions ?? {}), [field]: parseOptionalBoolean(event.target.value) } })}><option value="">{t("settings.unspecified")}</option><option value="true">{t("common.on")}</option><option value="false">{t("common.off")}</option></SelectControl></label>)}</div><div className="settings-form__grid"><label className="field"><span>{t("settings.thinkingFormat")}</span><input value={model.compatibilityOptions?.thinkingFormat ?? ""} onChange={(event) => onChange(index, { compatibilityOptions: { ...(model.compatibilityOptions ?? {}), thinkingFormat: event.target.value || undefined } })} /></label><label className="field"><span>{t("settings.cacheControlFormat")}</span><input value={model.compatibilityOptions?.cacheControlFormat ?? ""} onChange={(event) => onChange(index, { compatibilityOptions: { ...(model.compatibilityOptions ?? {}), cacheControlFormat: event.target.value || undefined } })} /></label></div></fieldset>}</details>)}</fieldset>;
}

function optionalNumber(value: string): number | undefined {
  if (value.trim().length === 0) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function optionalBooleanValue(value: boolean | undefined): string {
  return value === undefined ? "" : String(value);
}

function parseOptionalBoolean(value: string): boolean | undefined {
  return value === "" ? undefined : value === "true";
}


function uniqueProviderId(name: string, providerIds: readonly string[]): string {
  const normalized = name.normalize("NFKD")
    .toLocaleLowerCase()
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/gu, "")
    .slice(0, 96);
  const base = normalized || "custom-provider";
  const occupied = new Set(providerIds);
  if (!occupied.has(base)) return base;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${base.slice(0, 120 - String(suffix).length)}-${suffix}`;
    if (!occupied.has(candidate)) return candidate;
  }
  return `${base.slice(0, 111)}-${Date.now().toString(36)}`;
}

function providerCredentialId(providerId: string): string {
  return `credential-${providerId.slice(0, 80)}-${randomUuid()}`;
}

function providerCredentialEnvironment(providerId: string): string {
  const suffix = providerId.toLocaleUpperCase().replace(/[^A-Z0-9]+/gu, "_").replace(/^_+|_+$/gu, "") || "PROVIDER";
  return `JOKO_PROVIDER_${suffix.slice(0, 96)}_API_KEY`;
}

function providerCompatibilityOptions(backend: BackendView): readonly JSX.Element[] {
 return backend.providerRuntimeSupport?.protocols.map((protocol) => <option key={protocol} value={protocol}>{providerCompatibilityLabel(protocol)}</option>) ?? [];
}

function numericInput(value: string): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

function toggleModality(current: readonly ModelInputModalityView[], modality: ModelInputModalityView, checked: boolean): readonly ModelInputModalityView[] {
  return checked ? [...new Set([...current, modality])] : current.filter((candidate) => candidate !== modality);
}

function thinkingLevels(value: string): ProviderModelConfigurationView["thinkingLevels"] {
  return value.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [effortId = "", nativeLevel] = part.split(":", 2).map((value) => value.trim());
    return { effortId, ...(nativeLevel ? { nativeLevel } : {}) };
  });
}
