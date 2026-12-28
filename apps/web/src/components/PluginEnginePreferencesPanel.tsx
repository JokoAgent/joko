import { useState } from "react";
import type { PluginEngineSettings } from "@joko/contracts";
import type { BackendSettingsUpdate, ModelView } from "../model.js";
import type { Translator } from "./types.js";
import { Button, SelectControl, SwitchControl } from "./ui.js";

type Update = NonNullable<BackendSettingsUpdate["pluginEngine"]>;

export function PluginEnginePreferencesPanel({ backendId, engine, models, t, update }: {
  readonly backendId: string;
  readonly engine: PluginEngineSettings;
  readonly models: readonly ModelView[];
  readonly t: Translator;
  readonly update: (input: Update) => Promise<void>;
}) {
  const [draft, setDraft] = useState<{ name: string; token: string }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { preferences, editToken, declaredName } = engine;
  if (!preferences || !editToken) return null;
  const label = preferences.name ?? declaredName;
  const changed = draft && draft.name.trim() !== label;
  const stale = draft && draft.token !== editToken;
  const active = new Map(models.filter(row => row.backendId === backendId && row.providerId === backendId)
    .map(row => [row.modelId, row]));
  const defaults = new Map(preferences.modelEfforts.map(row => [row.modelId, row.effort]));
  const save = async (change: Update["change"]) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await update({ editToken, change });
      setDraft(undefined);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };
  return <section className="provider-detail-section">
    <form className="settings-form" onSubmit={event => {
      event.preventDefault();
      if (changed && !stale) void save({ case: "name", value: draft.name.trim() === declaredName ? "" : draft.name.trim() });
    }}>
      <label className="field"><span>{t("settings.pluginEngine.name")}</span>
        <input value={draft?.name ?? label} placeholder={declaredName} maxLength={64} disabled={busy}
          onChange={event => setDraft({ name: event.target.value, token: draft?.token ?? editToken })} />
      </label>
      <div className="plugin-engine-actions">
        <Button type="submit" disabled={busy || !changed || stale}>{t("common.save")}</Button>
        {draft && <Button type="button" disabled={busy} onClick={() => { setDraft(undefined); setFailed(false); }}>{t("common.cancel")}</Button>}
        {preferences.name && <Button type="button" disabled={busy || !!changed} onClick={() => void save({ case: "name", value: "" })}>{t("settings.pluginEngine.reset")}</Button>}
      </div>
    </form>
    {(failed || stale) && <p role="alert" className="danger-text">{t("settings.pluginEngine.failed")}</p>}
    <label className="setting-row">
      <div><strong>{t("settings.pluginEngine.show")}</strong><span>{t("settings.pluginEngine.visibility")}</span></div>
      <SwitchControl checked={!preferences.hidden} disabled={busy || !!changed} aria-label={t("settings.pluginEngine.show")}
        onChange={event => void save({ case: "hidden", value: !event.target.checked })} />
    </label>
    {[...new Set([...active.keys(), ...defaults.keys()])].map(modelId => {
      const model = active.get(modelId);
      const offered = (model?.efforts ?? []).filter(level => ["minimal", "low", "medium", "high", "xhigh", "max"].includes(level));
      const saved = defaults.get(modelId);
      if (!offered.length && !saved) return null;
      const title = t("settings.pluginEngine.defaultEffort", { name: model?.name ?? modelId });
      return <label className="setting-row" key={modelId}><div><strong>{title}</strong><span>{modelId}</span></div>
        <SelectControl aria-label={title} value={saved ?? ""} disabled={busy || !!changed}
          onChange={event => void save({ case: "modelEffort", value: { modelId, effort: event.target.value } })}>
          <option value="">{t("settings.backendNativeDefault")}</option>
          {saved && !offered.includes(saved) && <option value={saved} disabled>{saved}</option>}
          {offered.map(level => <option key={level} value={level}>{level}</option>)}
        </SelectControl>
      </label>;
    })}
  </section>;
}
