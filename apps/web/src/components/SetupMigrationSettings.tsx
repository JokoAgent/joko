import { useEffect, useRef, useState, type JSX } from "react";
import { ModelPriceCurrency, type SetupBuiltinTool, type SetupLocalModelDisplayPatch } from "@joko/contracts";
import type { FirstSetupPreview } from "../setup-first-preview.js";
import {
  isDesktopSetupGroupId, setupGroupTitles, type SetupFieldPreview, type SetupGroupId, type SetupGroupOperation,
  type SetupGroupReceipt, type SetupMigrationApi, type SetupMigrationPlan
} from "../setup-migration.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";
import { SetupMigrationSkills } from "./SetupMigrationSkills.js";
import { SetupMigrationExtensions } from "./SetupMigrationExtensions.js";
import { SetupMigrationGitSources } from "./SetupMigrationGitSources.js";
import { SetupMigrationMcpServers } from "./SetupMigrationMcpServers.js";
import { SetupMigrationProviders } from "./SetupMigrationProviders.js";
import { SetupMigrationSshHosts } from "./SetupMigrationSshHosts.js";
import { SetupMigrationCredentialChecklist } from "./SetupMigrationCredentialChecklist.js";

export function SetupMigrationSettings({ api, t, initial }: { api: SetupMigrationApi; t: Translator; initial?: FirstSetupPreview }): JSX.Element {
  const [sourceId, setSourceId] = useState(initial?.sourceId ?? "");
  const [plan, setPlan] = useState<SetupMigrationPlan | undefined>(initial?.plan);
  const [selected, setSelected] = useState<SetupGroupId[]>([]);
  const [selectedTools, setSelectedTools] = useState<SetupBuiltinTool[]>([]);
  const [pending, setPending] = useState<readonly SetupGroupOperation[]>([]);
  const [results, setResults] = useState<Partial<Record<SetupGroupId, SetupGroupReceipt | Error>>>({});
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const action = useRef<AbortController>(undefined);
  const active = api.sources.find(source => source.id === sourceId);
  const toolSelection = plan?.selectBuiltinTools?.(selectedTools);
  const toolOperation = pending.find(row => row.groupId === "builtinTools");
  const toolSelectionBlocked = Boolean(toolSelection && toolOperation && toolSelection.intentDigest !== toolOperation.intentDigest);
  useEffect(() => {
    let current = true;
    void api.pending().then(value => { if (current) setPending(value); }).catch(reason => {
      if (current) setError(String(reason));
    });
    return () => { current = false; };
  }, [api]);
  useEffect(() => () => action.current?.abort(), []);

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (action.current) return;
    const request = new AbortController();
    action.current = request; setBusy(true); setError("");
    try { await work(request.signal); }
    catch (reason) { if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally {
      if (!request.signal.aborted) {
        try { const rows = await api.pending(); if (!request.signal.aborted) setPending(rows); }
        catch (reason) { if (!request.signal.aborted) setError(String(reason)); }
      }
      if (!request.signal.aborted) { setBusy(false); action.current = undefined; }
    }
  }
  function show(value: SetupFieldPreview["incoming"]) {
    if (typeof value === "object") {
      if ("text" in value) return value.text;
      if ("menuSources" in value) return t("desktopMenuBar.sourceCounts", { count: value.menuSources, unavailable: value.unavailable });
      if ("baseModels" in value) return value.baseModels.entries.map(row => [row.modelRef, row.name, row.description]
        .filter((field): field is string => field !== undefined).join(" · ")).join(" / ") || t("common.none");
      if ("localCatalog" in value) {
        const { featuredIds, removedIds, patches, additions } = value.localCatalog;
        const list = (items: readonly string[]) => items.join(", ") || t("common.none");
        const fields: string[] = [];
        if (featuredIds) fields.push(`${t("settings.setupMigration.featuredModels")} (${list(featuredIds.values)})`);
        if (removedIds) fields.push(`${t("settings.setupMigration.removedModels")} (${list(removedIds.values)})`);
        const showEntry = (row: SetupLocalModelDisplayPatch) => {
          const names = [row.name, row.aliases && list(row.aliases.values), row.packages?.modelRef,
            ...Object.entries(row.descriptions?.values ?? {}).map(([locale, description]) => `${locale} · ${description}`)];
          if (row.packages?.ollama) names.push(`Ollama (${list(row.packages.ollama.entries.map(item => t("settings.setupMigration.ollamaPackage", {
            tag: item.libraryName, bytes: String(item.sizeBytes), memory: item.minimumMemoryGb, platform: item.appleSiliconOnly ? " · Apple silicon" : ""
          })))})`);
          if (row.packages?.gguf) names.push(`GGUF (${list(row.packages.gguf.entries.map(item =>
            `${item.repository}/${item.file} · ${item.quantization} · ${item.sizeBytes} B · ${item.verifiedAt}`))})`);
          return `${row.modelId} (${list(names.filter((name): name is string => name !== undefined))})`;
        };
        if (patches) fields.push(...patches.entries.map(showEntry));
        if (additions) fields.push(`${t("settings.setupMigration.addedModels")} (${list(additions.entries.map(showEntry))})`);
        return fields.join(" · ") || t("common.none");
      }
      if ("catalogPatches" in value && !value.catalogPatches.length) return t("common.none");
      if ("catalogPatches" in value) return value.catalogPatches.map(({ target, supportsImageInput }) => {
        const label = t(supportsImageInput === undefined ? "settings.modelAdvanced.undeclared"
          : supportsImageInput ? "settings.modelAdvanced.supported" : "settings.modelAdvanced.unsupported");
        return `${target?.backendId} / ${target?.providerId} / ${target?.modelId} (${label})`;
      }).join(" · ");
      return value.prices.map(entry => {
        const values = entry.values, route = entry.route;
        const rates = [
          [t("settings.modelPrice.input"), values?.input], [t("settings.modelPrice.output"), values?.output],
          [t("settings.modelPrice.cacheRead"), entry.clearCacheRead ? "∅" : values?.cacheRead],
          [t("settings.modelPrice.cacheWrite"), entry.clearCacheWrite ? "∅" : values?.cacheWrite]
        ].filter(([, rate]) => rate !== undefined).map(([field, rate]) => `${field} ${rate}`).join(", ");
        const currency = entry.currency === ModelPriceCurrency.CNY ? "CNY " : entry.currency === ModelPriceCurrency.USD ? "USD " : "";
        return `${route?.backendId} / ${route?.providerId} / ${route?.modelId} (${currency}${rates})`;
      }).join(" · ");
    }
    return typeof value === "boolean" ? t(value ? "common.on" : "common.off") : typeof value === "number" ? String(value) : t(value);
  }
  function resultText(result: SetupGroupReceipt | Error) {
    return result instanceof Error ? result.message : result.state === "succeeded"
      ? t("settings.setupMigration.applied", { applied: result.appliedFields, retained: result.retainedFields })
      : t(result.state === "failed" ? "settings.setupMigration.failed" : result.state === "missing" ? "settings.setupMigration.missing" : "settings.setupMigration.pending");
  }
  return <section className="settings-card">
    <h3>{t("settings.setupMigration.title")}</h3>
    <p>{t("settings.setupMigration.destination", { name: api.destination.name, origin: api.destination.origin })}</p>
    <label className="setting-row"><span>{t("common.source")}</span>
      <select value={active?.id ?? ""} disabled={busy} onChange={event => {
        setSourceId(event.target.value); setPlan(undefined); setSelected([]); setSelectedTools([]); setResults({}); setError("");
      }}>
        <option value="">{t("settings.setupMigration.choose")}</option>
        {api.sources.map(source => <option key={source.id} value={source.id}>{source.name} · {source.origin}</option>)}
      </select>
    </label>
    <Button disabled={!active || busy} onClick={() => { void run(async signal => {
      setPlan(undefined); setSelected([]); setSelectedTools([]); setResults({});
      const next = await api.preview(sourceId, signal); signal.throwIfAborted(); setPlan(next);
    }); }}>{t("settings.setupMigration.preview")}</Button>
    {active && plan && <>
      {plan.partial && <p>{t("settings.setupMigration.partial")}</p>}
      {!plan.partial && plan.groups.length === 0 && !plan.skills?.items.length && !plan.extensions?.items.length
        && !plan.mcpServers?.items.length && !plan.providers?.items.length && !plan.sshHosts?.length
        && !plan.credentialChecklist && !plan.localPermissionChecklist?.length && <p>{t("settings.setupMigration.empty")}</p>}
      {plan.groups.map(group => <fieldset key={group.id} disabled={busy}>
        <legend>{group.id === "builtinTools" ? t(setupGroupTitles.builtinTools) : <label><input type="checkbox" checked={selected.includes(group.id)}
          disabled={!group.fields.some(field => field.status === "ready") || pending.some(row => row.groupId === group.id && row.intentDigest !== group.intentDigest)}
          onChange={event => setSelected(value => event.target.checked ? [...value, group.id] : value.filter(id => id !== group.id))} />
          {t(setupGroupTitles[group.id])}</label>}</legend>
        {pending.some(row => row.groupId === group.id && row.intentDigest === (group.id === "builtinTools" ? toolSelection?.intentDigest : group.intentDigest))
          && <p>{t("settings.setupMigration.retry")}</p>}
        <ul>{group.fields.map(field => {
          const label = t(field.label, field.backend ? { backend: field.backend } : undefined);
          const tool = field.builtinTool;
          return <li key={field.backend ?? field.label}>{tool === undefined ? label : <label>
            <input type="checkbox" checked={selectedTools.includes(tool)} disabled={field.status !== "ready"}
              onChange={event => setSelectedTools(value => event.target.checked ? [...value, tool] : value.filter(id => id !== tool))} />
            {label}</label>} · {show(field.incoming)} · {
          field.status === "unavailable" ? t(field.reason ?? "settings.setupMigration.unavailable")
          : field.status === "ready" ? t("settings.setupMigration.ready") : field.status === "same" ? t("settings.setupMigration.same")
            : t("settings.setupMigration.keep", { value: show(field.local!) })
        }</li>;
        })}</ul>
      </fieldset>)}
      {plan.groups.length > 0 && <Button disabled={busy || toolSelectionBlocked || !selected.length && !toolSelection} onClick={() => { void run(async signal => {
        setPlan(undefined);
        const ids = toolSelection ? [...selected, toolSelection.id] : selected;
        await plan.apply(ids, signal, (id, result) => setResults(previous => ({ ...previous, [id]: result })), selectedTools);
      }); }}>{t("settings.setupMigration.apply")}</Button>}
    </>}
    {api.skillOperations && <SetupMigrationSkills owner={api.owner} preview={plan?.skills} operations={api.skillOperations} t={t} />}
    {api.extensionOperations && <SetupMigrationExtensions owner={api.owner} preview={plan?.extensions} operations={api.extensionOperations}
      openSetup={api.openExtensionSetup} t={t} />}
    {api.gitOperations && <SetupMigrationGitSources owner={api.owner} preview={plan?.gitSources} operations={api.gitOperations} t={t} />}
    {api.mcpOperations && <SetupMigrationMcpServers owner={api.owner} preview={plan?.mcpServers} operations={api.mcpOperations} t={t} />}
    {api.providerOperations && <SetupMigrationProviders owner={api.owner} preview={plan?.providers} operations={api.providerOperations} t={t} />}
    {Boolean(plan?.sshHosts?.length) && <SetupMigrationSshHosts entries={plan!.sshHosts!} openSettings={api.openSshSettings}
      reviewHost={plan?.reviewSshHost ? host => { void run(signal => plan.reviewSshHost!(host, signal)); } : undefined} disabled={busy} t={t} />}
    {plan?.credentialChecklist && <SetupMigrationCredentialChecklist checklist={plan.credentialChecklist} openSettings={api.openCredentialSettings} t={t} />}
    {Boolean(plan?.localPermissionChecklist?.length) && <section aria-label={t("settings.setupMigration.localPermissions")}>
      <h4>{t("settings.setupMigration.localPermissions")}</h4>
      <ul>{plan?.localPermissionChecklist?.map(item => <li key={item}>
        {t(item === "computerAutomation" ? "settings.automationComputer" : "settings.remoteDesktop.title")}
        {api.openLocalPermissionSettings && <Button onClick={() => api.openLocalPermissionSettings?.(item)}>
          {t(item === "computerAutomation" ? "settings.setupMigration.openAutomation" : "settings.setupMigration.openRemoteDesktop")}
        </Button>}
      </li>)}</ul>
    </section>}
    <div aria-live="polite">
      {Object.entries(results).map(([id, result]) => <p key={id}>{t(setupGroupTitles[id as SetupGroupId])} · {resultText(result)}</p>)}
      {error && <p role="alert">{error}</p>}
    </div>
    {pending.map(original => <div className="setting-row" key={original.operationId}><span>{t(setupGroupTitles[original.groupId])} · {t("settings.setupMigration.pending")}</span>
      <Button disabled={busy} onClick={() => { void run(async signal => {
        const receipt = await api.check(original, signal); signal.throwIfAborted();
        setResults(previous => ({ ...previous, [original.groupId]: receipt }));
      }); }}>{t("settings.setupMigration.check")}</Button>
      {api.retryDesktop && isDesktopSetupGroupId(original.groupId) && <Button disabled={busy} onClick={() => {
        void run(async signal => {
          const receipt = await api.retryDesktop!(original, signal); signal.throwIfAborted();
          setResults(previous => ({ ...previous, [original.groupId]: receipt }));
        });
      }}>{t("settings.setupMigration.retryDesktop")}</Button>}
    </div>)}
  </section>;
}
