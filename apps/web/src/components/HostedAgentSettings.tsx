import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import type { AppController } from "../controller.js";
import { validRunLimits, type HostedAgentSettingsApi, type HostedAgentCatalogView, type HostedAgentSettingsUpdate, type HostedAgentSettingsView } from "../hosted-agent-settings.js";
import type { AppSnapshot } from "../model.js";
import type { Translator } from "./types.js";
import { Button, Pill, SwitchControl } from "./ui.js";
import { RemoteModelAccessEditor } from "./RemoteModelAccessEditor.js";
import "./hosted-agent-settings.css";

type Feedback = "loadFailed" | "saveFailed" | "conflict" | "saved";
function ProviderReserve({ percent, inherited, disabled, save, t }: {
  readonly percent: number | undefined; readonly inherited: number | undefined; readonly disabled: boolean;
  readonly save: (percent: number | undefined) => void; readonly t: Translator;
}): JSX.Element {
  const [draft, setDraft] = useState(String(percent ?? ""));
  const value = draft.trim() === "" ? undefined : /^\d+$/u.test(draft.trim()) ? Number(draft) : Number.NaN;
  const invalid = value !== undefined && (!Number.isInteger(value) || value > 99);
  const current = !invalid && value !== undefined ? value : percent ?? inherited ?? 0;
  const commit = (next: number | undefined) => {
    if (disabled) return;
    setDraft(String(next ?? ""));
    if (next !== percent) save(next);
  };
  const options = [0, 10, 20, 30, 50];
  return <div className="setting-row hosted-agent-settings__reserve">
    <div><strong>{t("settings.hostedAgents.reserve")}</strong><span>{t("settings.hostedAgents.reserveHint")}</span>
      {invalid && <p role="alert" className="hosted-agent-settings__error">{t("settings.hostedAgents.reserveInvalid")}</p>}
    </div>
    <div className="hosted-agent-settings__reserve-controls">
      {inherited !== undefined && <>
        <Button type="button" disabled={disabled || current === 0} aria-label={t("settings.hostedAgents.reserveLess")}
          onMouseDown={event => event.preventDefault()} onClick={() => commit(current - 1)}>−</Button>
        <input aria-label={t("settings.hostedAgents.reserve")} type="text" inputMode="numeric" value={draft} placeholder={String(inherited)}
          disabled={disabled} aria-invalid={invalid} onChange={event => setDraft(event.target.value)}
          onBlur={() => { if (!invalid) commit(value); }}
          onKeyDown={event => {
            if (event.key === "Escape") { event.preventDefault(); setDraft(String(percent ?? "")); }
            if (event.key === "Enter") { event.preventDefault(); if (!invalid) commit(value); }
          }} />%
        <Button type="button" disabled={disabled || current === 99} aria-label={t("settings.hostedAgents.reserveMore")}
          onMouseDown={event => event.preventDefault()} onClick={() => commit(current + 1)}>+</Button>
        {options.map(option => <Button key={option} type="button" disabled={disabled} aria-pressed={option === percent}
          onMouseDown={event => event.preventDefault()} onClick={() => commit(option)}>{option}%</Button>)}
      </>}
      <Button type="button" disabled={disabled} aria-pressed={percent === undefined}
        onMouseDown={event => event.preventDefault()} onClick={() => commit(undefined)}>
        {inherited === undefined ? t("common.remove") : t("settings.hostedAgents.reserveInherit", { percent: inherited })}
      </Button>
    </div>
  </div>;
}
interface View { readonly api: HostedAgentSettingsApi; readonly loading: boolean; readonly pending: boolean;
  readonly settings?: HostedAgentSettingsView; readonly catalog?: HostedAgentCatalogView; readonly feedback?: Feedback }
interface Owner { readonly api: HostedAgentSettingsApi; readonly lifetime: AbortController; readId: number; reading: boolean; writing: boolean; dirty: boolean }

export function HostedAgentSettings({ controller, t }: { readonly controller: AppController; readonly t: Translator }): JSX.Element | null {
  const { state } = controller;
  if (!state.activeProfile || state.connectionState !== "connected" || state.taskSource?.kind === "joined" || state.sessionAccess?.role === "guest") return null;
  return <HostedAgentSettingsPanel key={`${state.activeProfile.serverId}:${state.activeProfile.id}:${state.connectionGeneration ?? 0}`}
    controller={controller} nodeName={state.activeProfile.name} t={t} />;
}
function limitDraft(api: HostedAgentSettingsApi, limits: HostedAgentSettingsView["limits"] = { perDevice: 16, total: 64 }) {
  return { api, perDevice: String(limits.perDevice), total: String(limits.total),
    ownerPerDevice: String(limits.ownerPerDevice ?? ""), ownerTotal: String(limits.ownerTotal ?? "") };
}
function HostedAgentSettingsPanel({ controller, nodeName, t }: { readonly controller: AppController; readonly nodeName: string; readonly t: Translator }): JSX.Element | null {
  const api = useMemo<HostedAgentSettingsApi>(() => ({ getHostedAgentSettings: controller.getHostedAgentSettings,
    getHostedAgentCatalog: controller.getHostedAgentCatalog, updateHostedAgentSettings: controller.updateHostedAgentSettings }),
  [controller.getHostedAgentSettings, controller.getHostedAgentCatalog, controller.updateHostedAgentSettings]);
  const [view, setView] = useState<View>({ api, loading: true, pending: false });
  const [draft, setDraft] = useState(limitDraft(api));
  const current = useRef<Owner | undefined>(undefined);
  const active = view.api === api ? view : { api, loading: true, pending: false };
  const fields = draft.api === api ? draft : limitDraft(api);
  const read = useCallback(async (duringWrite = false): Promise<boolean> => {
    const owner = current.current;
    if (!owner || owner.api !== api || owner.lifetime.signal.aborted || owner.reading || owner.writing && !duringWrite) return false;
    owner.reading = true;
    const id = ++owner.readId;
    const live = () => current.current === owner && !owner.lifetime.signal.aborted && owner.readId === id;
    setView(previous => ({ ...(previous.api === api ? previous : { api, pending: false }), loading: true }));
    try {
      const [settings, catalog] = await Promise.all([api.getHostedAgentSettings(owner.lifetime.signal), api.getHostedAgentCatalog(owner.lifetime.signal)]);
      if (!live()) return false;
      setView(previous => ({ ...(previous.api === api ? previous : { api }), loading: false, pending: owner.writing, settings, catalog }));
      if (!owner.dirty) setDraft(limitDraft(api, settings.limits));
      return true;
    } catch {
      if (live()) setView(previous => ({ ...(previous.api === api ? previous : { api }), loading: false, pending: owner.writing, feedback: "loadFailed" }));
      return false;
    } finally { if (live()) owner.reading = false; }
  }, [api]);
  useEffect(() => {
    const owner: Owner = { api, lifetime: new AbortController(), readId: 0, reading: false, writing: false, dirty: false };
    current.current = owner; void read();
    const timer = window.setInterval(() => { void read(); }, 30_000);
    return () => { owner.lifetime.abort(); window.clearInterval(timer); if (current.current === owner) current.current = undefined; };
  }, [api, read]);
  const change = async (update: HostedAgentSettingsUpdate): Promise<void> => {
    const owner = current.current, settings = active.settings;
    if (!owner || owner.api !== api || owner.writing || owner.reading || !settings) return;
    owner.writing = true;
    const live = () => current.current === owner && !owner.lifetime.signal.aborted;
    setView(previous => ({ ...previous, pending: true, feedback: undefined }));
    try {
      const result = await api.updateHostedAgentSettings(update, settings.revision, owner.lifetime.signal);
      if (!live()) return;
      if (update.kind === "limits" || update.kind === "replaceLimits" || update.kind === "resetLimits") owner.dirty = false;
      if (!owner.dirty) setDraft(limitDraft(api, result.limits));
      setView(previous => ({ ...previous, settings: result, pending: false, feedback: "saved" }));
    } catch (error) {
      if (!live()) return;
      if (ConnectError.from(error).code === Code.Aborted) {
        if (await read(true) && live()) setView(previous => ({ ...previous, feedback: "conflict" }));
      } else setView(previous => ({ ...previous, feedback: "saveFailed" }));
    } finally { if (live()) { owner.writing = false; setView(previous => ({ ...previous, pending: false })); } }
  };
  const settings = active.settings;
  const visibleBackends = useMemo(() => active.catalog?.backends.flatMap((backend) => {
    const providers = backend.providers.filter((provider) => !isHiddenHostedPluginHarnessProvider(backend, provider, controller.state.snapshot));
    if (providers.length === 0 && (backend.providers.length > 0 || backend.nativeAdapterKind === "plugin-acp" || backend.backendId.startsWith("plugin-acp-"))) {
      return [];
    }
    return [{ ...backend, providers }];
  }), [active.catalog, controller.state.snapshot]);
  const busy = active.pending || active.loading;
  const canConfigureRetention = settings?.remoteControlEnabled && visibleBackends?.some(backend =>
    backend.providers.some(provider => settings.providers.some(permission =>
      permission.enabled && permission.backendId === backend.backendId && permission.providerId === provider.providerId)));
  // Revoking remote access does not reset a persisted policy on this Host.
  const stopCleanup = settings?.guestHomeRetention?.enabled ? <div className="settings-card"><div className="setting-row">
    <div><strong>{t("settings.hostedAgents.retention")}</strong><span>{t("settings.hostedAgents.retentionDays")} · {settings.guestHomeRetention.days}</span></div>
    <Button type="button" disabled={busy} onClick={() => { void change({ kind: "guestHomeRetention", enabled: false, days: -1 }); }}>
      {t("settings.hostedAgents.resetRetention")}
    </Button>
  </div></div> : null;
  if (visibleBackends?.length === 0 && !stopCleanup && !active.feedback) return null;
  const perDevice = parseLimit(fields.perDevice), total = parseLimit(fields.total);
  const ownerPerDevice = parseLimit(fields.ownerPerDevice), ownerTotal = parseLimit(fields.ownerTotal);
  const split = settings?.limits.ownerPerDevice !== undefined || settings?.limits.ownerTotal !== undefined;
  const limits = perDevice === undefined || total === undefined ? undefined : { perDevice, total,
    ...(ownerPerDevice !== undefined ? { ownerPerDevice } : {}), ...(ownerTotal !== undefined ? { ownerTotal } : {}) };
  const invalid = !limits || !validRunLimits(limits) || (fields.ownerPerDevice !== "" && ownerPerDevice === undefined)
    || (fields.ownerTotal !== "" && ownerTotal === undefined);
  const edited = settings && (perDevice !== settings.limits.perDevice || total !== settings.limits.total
    || ownerPerDevice !== settings.limits.ownerPerDevice || ownerTotal !== settings.limits.ownerTotal);
  const updateDraft = (field: "perDevice" | "total" | "ownerPerDevice" | "ownerTotal", value: string) => {
    const owner = current.current; if (!owner || owner.api !== api) return; owner.dirty = true;
    setDraft({ ...fields, [field]: value });
  };
  return <section className="hosted-agent-settings" aria-labelledby="hosted-agent-settings-heading">
    <div className="settings-section-heading settings-section-heading--with-actions">
      <div className="settings-section-heading__copy"><h3 id="hosted-agent-settings-heading">{t("settings.hostedAgents.title")}</h3>
        <p>{t("settings.hostedAgents.body", { name: nodeName })}</p></div>
      <Button disabled={busy} onClick={() => { void read(); }}>{t("common.refresh")}</Button>
    </div>
    {active.loading && !settings && <p role="status">{t("settings.hostedAgents.loading")}</p>}
    {active.feedback && <p role={active.feedback === "saved" ? "status" : "alert"} className={active.feedback === "saved" ? "muted" : "hosted-agent-settings__error"}>
      {t(`settings.hostedAgents.${active.feedback}`)}</p>}
    {visibleBackends?.length === 0 ? stopCleanup : settings && <div className="settings-card-stack">
      <div className="settings-card"><div className="setting-row hosted-agent-settings__toggle">
        <div><strong>{t("settings.hostedAgents.allow")}</strong><span>{t("settings.hostedAgents.allowBody")}</span></div>
        <SwitchControl checked={settings.remoteControlEnabled} disabled={busy} aria-label={t("settings.hostedAgents.allow")}
          onChange={event => { void change({ kind: "remoteControl", enabled: event.target.checked }); }} />
      </div></div>
      {visibleBackends?.map(backend => <div className="settings-card" key={backend.backendId}>
        <div className="setting-row"><div><strong>{backend.displayName}</strong><span>{t("settings.hostedAgents.providersBody")}</span></div></div>
        {backend.providers.map(provider => {
          const permission = settings.providers.find(permission => permission.backendId === backend.backendId && permission.providerId === provider.providerId), allowed = permission?.enabled === true;
          return <div key={provider.providerId}><div className="setting-row hosted-agent-settings__toggle">
            <div><strong>{provider.displayName}</strong><span>{provider.connected ? t("settings.hostedAgents.models", { count: provider.modelCount }) : t("settings.hostedAgents.disconnected")}</span></div>
            <SwitchControl checked={allowed} disabled={busy || !settings.remoteControlEnabled}
              aria-label={t("settings.hostedAgents.providerAria", { backend: backend.displayName, name: provider.displayName })}
              onChange={event => { void change({ kind: "provider", backendId: backend.backendId, providerId: provider.providerId, enabled: event.target.checked }); }} />
          </div><RemoteModelAccessEditor key={JSON.stringify(permission?.modelIds)} selected={permission?.modelIds} models={provider.models ?? []}
            disabled={busy} language={controller.state.effectiveLocale}
            onSave={modelIds => change({ kind: "modelAccess", backendId: backend.backendId, providerId: provider.providerId, modelIds })} />
            {(provider.inheritedReservePercent !== undefined || permission?.reservePercent !== undefined) &&
              <ProviderReserve key={String(permission?.reservePercent)} percent={permission?.reservePercent}
                inherited={provider.inheritedReservePercent} disabled={busy} t={t}
                save={percent => { void change({ kind: "providerReserve", backendId: backend.backendId, providerId: provider.providerId, percent }); }} />}
          </div>;
        })}
        {backend.providers.length === 0 && <p className="hosted-agent-settings__note muted">{t("settings.hostedAgents.noProviders")}</p>}
      </div>)}
      <div className="settings-card">
        <div className="setting-row"><div><strong>{t("settings.hostedAgents.limits")}</strong><span>{t("settings.hostedAgents.limitsBody")}</span></div>
          <Pill>{t(settings.limitsOverridden ? "settings.hostedAgents.customLimits" : "settings.hostedAgents.defaultLimits")}</Pill></div>
        <div className="setting-row"><div><strong>{t("settings.hostedAgents.usage")}</strong><span>{settings.usage ? t("settings.hostedAgents.usageBody", settings.usage) : t("settings.hostedAgents.usageUnknown")}</span></div>
          <Pill>{!settings.usage ? "—" : !split ? `${settings.usage.total} / ${settings.limits.total}`
            : settings.usage.ownerTotal === undefined ? settings.usage.total : t("settings.hostedAgents.splitUsage", {
              owner: settings.usage.ownerTotal, ownerMax: settings.limits.ownerTotal ?? settings.limits.total,
              guest: settings.usage.total - settings.usage.ownerTotal, guestMax: settings.limits.total })}</Pill></div>
        <form onSubmit={event => { event.preventDefault(); if (!invalid && edited && limits) {
          void change(settings.supportsOwnerLimits ? { kind: "replaceLimits", limits } : { kind: "limits", perDevice: limits.perDevice, total: limits.total });
        } }}>
          <label className="setting-row"><div><strong>{t("settings.hostedAgents.perDevice")}</strong><span>{t("settings.hostedAgents.currentLimit", { count: settings.limits.perDevice })}</span></div>
            <input type="number" min={1} max={1000} step={1} inputMode="numeric" value={fields.perDevice} disabled={busy}
              aria-invalid={perDevice === undefined} onChange={event => updateDraft("perDevice", event.target.value)} /></label>
          <label className="setting-row"><div><strong>{t("settings.hostedAgents.total")}</strong><span>{t("settings.hostedAgents.currentLimit", { count: settings.limits.total })}</span></div>
            <input type="number" min={1} max={1000} step={1} inputMode="numeric" value={fields.total} disabled={busy}
              aria-invalid={total === undefined} onChange={event => updateDraft("total", event.target.value)} /></label>
          {settings.supportsOwnerLimits && <>
            <div className="setting-row"><div><strong>{t("settings.hostedAgents.ownerLimits")}</strong>
              <span>{t("settings.hostedAgents.ownerLimitsBody")}</span></div></div>
            {(["ownerPerDevice", "ownerTotal"] as const).map(field => {
              const base = field === "ownerPerDevice" ? "perDevice" : "total";
              return <label className="setting-row" key={field}><div><strong>{t(field === "ownerPerDevice"
                ? "settings.hostedAgents.ownerPerDevice" : "settings.hostedAgents.ownerTotal")}</strong>
                <span>{split ? t("settings.hostedAgents.currentLimit", { count: settings.limits[field] ?? settings.limits[base] })
                  : t("settings.hostedAgents.sharedPool")}</span></div>
                <input type="number" min={1} max={1000} step={1} inputMode="numeric" value={fields[field]} disabled={busy}
                  placeholder={fields[base]} aria-invalid={fields[field] !== "" && parseLimit(fields[field]) === undefined}
                  onChange={event => updateDraft(field, event.target.value)} /></label>;
            })}
          </>}
          {invalid && <p role="alert" className="hosted-agent-settings__error">{t("settings.hostedAgents.invalidLimits")}</p>}
          <div className="hosted-agent-settings__actions"><Button type="submit" disabled={busy || invalid || !edited}>{t("common.save")}</Button>
            <Button disabled={busy || !settings.limitsOverridden} onClick={() => { void change({ kind: "resetLimits" }); }}>{t("settings.hostedAgents.resetLimits")}</Button></div>
        </form>
      </div>
      <HostedAgentIdleRelease minutes={settings.providerIdleMinutes ?? 30} provider busy={busy} t={t}
        save={minutes => change({ kind: "providerIdle", minutes })} />
      {settings.guestHomeRetention && canConfigureRetention
        ? <GuestHomeRetention key={`${settings.guestHomeRetention.enabled}:${settings.guestHomeRetention.days}`}
          current={settings.guestHomeRetention} busy={busy} t={t} save={(enabled, days) => change({ kind: "guestHomeRetention", enabled, days })} />
        : stopCleanup}
      <HostedAgentIdleRelease minutes={settings.idleReleaseMinutes ?? 0} busy={busy} t={t}
        save={minutes => change({ kind: "idleRelease", minutes })} />
    </div>}
  </section>;
}
function GuestHomeRetention({ current, busy, t, save }: {
  readonly current: { readonly enabled: boolean; readonly days: number }; readonly busy: boolean; readonly t: Translator;
  readonly save: (enabled: boolean, days: number) => Promise<void>;
}): JSX.Element {
  const [enabled, setEnabled] = useState(current.enabled);
  const [draft, setDraft] = useState(current.days > 0 ? String(current.days) : "");
  const days = enabled ? Number(draft) : -1;
  const valid = !enabled || /^\d+$/u.test(draft) && Number.isInteger(days) && days >= 1 && days <= 3650;
  const edited = enabled !== current.enabled || days !== current.days;
  return <form className="settings-card" onSubmit={event => {
    event.preventDefault();
    if (!busy && valid && edited) void save(enabled, days);
  }}>
    <div className="setting-row hosted-agent-settings__toggle">
      <div><strong>{t("settings.hostedAgents.retention")}</strong><span>{t("settings.hostedAgents.retentionBody")}</span></div>
      <SwitchControl aria-label={t("settings.hostedAgents.retention")} disabled={busy} checked={enabled}
        onChange={event => { setEnabled(event.target.checked); if (!event.target.checked) setDraft(""); }} />
    </div>
    {enabled && <label className="setting-row"><div><strong>{t("settings.hostedAgents.retentionDays")}</strong></div>
      <input type="number" min={1} max={3650} step={1} inputMode="numeric" required aria-invalid={!valid}
        value={draft} disabled={busy} onChange={event => setDraft(event.target.value)} />
    </label>}
    {!valid && <p role="alert" className="hosted-agent-settings__error">{t("settings.hostedAgents.invalidRetention")}</p>}
    <div className="hosted-agent-settings__actions">
      <Button type="submit" disabled={busy || !valid || !edited}>{t("common.save")}</Button>
      <Button type="button" disabled={busy || !current.enabled && current.days === -1} onClick={() => { void save(false, -1); }}>
        {t("settings.hostedAgents.resetRetention")}
      </Button>
    </div>
  </form>;
}
function parseLimit(value: string): number | undefined { const number = Number(value); return /^\d+$/u.test(value) && Number.isSafeInteger(number) && number >= 1 && number <= 1000 ? number : undefined; }

function isHiddenHostedPluginHarnessProvider(
  backend: HostedAgentCatalogView["backends"][number],
  provider: HostedAgentCatalogView["backends"][number]["providers"][number],
  snapshot: AppSnapshot | undefined
): boolean {
  const snapshotBackend = snapshot?.backends.find((candidate) => candidate.id === backend.backendId);
  const snapshotRuntime = snapshot?.providers.find((candidate) => candidate.backendId === backend.backendId && candidate.id === provider.providerId);
  const hasAccounts = backend.hasEngineAccounts === true
    || snapshotBackend?.capabilities.get("provider.engine_accounts")?.supported === true
    || snapshotRuntime?.capabilities.has("provider.engine_accounts") === true;
  if (hasAccounts) return false;
  if (snapshotRuntime !== undefined) {
    return !snapshotRuntime.ownerManaged
      && snapshotRuntime.kind === "localKeyless"
      && snapshotRuntime.credentialSurfaces.length === 0
      && !snapshotRuntime.supportsLogin
      && !snapshotRuntime.supportsLogout;
  }
  return provider.accessKind === "localKeyless"
    && (backend.nativeAdapterKind === "plugin-acp" || backend.backendId.startsWith("plugin-acp-") || provider.providerId === backend.backendId);
}

function HostedAgentIdleRelease({ minutes, provider = false, busy, t, save }: { readonly minutes: number; readonly provider?: boolean; readonly busy: boolean; readonly t: Translator;
  readonly save: (minutes: number) => Promise<void> }): JSX.Element {
  const [draft, setDraft] = useState(String(minutes));
  useEffect(() => setDraft(String(minutes)), [minutes]);
  const maximum = provider ? 1440 : 120;
  const value = Number(draft), valid = /^\d+$/u.test(draft) && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
  return <form className="settings-card" onSubmit={event => { event.preventDefault(); if (valid && value !== minutes) void save(value); }}>
    <label className="setting-row"><div><strong>{t(provider ? "settings.hostedAgents.providerIdle" : "settings.hostedAgents.idleRelease")}</strong><span>{t(provider ? "settings.hostedAgents.providerIdleBody" : "settings.hostedAgents.idleReleaseBody")}</span></div>
      <input type="number" min={0} max={maximum} step={1} inputMode="numeric" value={draft} disabled={busy} aria-invalid={!valid}
        onChange={event => setDraft(event.target.value)} /></label>
    {!valid && <p role="alert" className="hosted-agent-settings__error">{t(provider ? "settings.hostedAgents.invalidProviderIdle" : "settings.hostedAgents.invalidIdleRelease")}</p>}
    <div className="hosted-agent-settings__actions"><Button type="submit" disabled={busy || !valid || value === minutes}>{t("common.save")}</Button>
      {provider
        ? <Button disabled={busy || minutes === 30} onClick={() => { void save(30); }}>{t("settings.hostedAgents.resetProviderIdle")}</Button>
        : <Button disabled={busy || minutes === 0} onClick={() => { void save(0); }}>{t("settings.hostedAgents.resetIdleRelease")}</Button>}</div>
  </form>;
}
