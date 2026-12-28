import { acceptsPluginSetting, type PluginSettingField, type PluginSettingSnapshot, type PluginSettingValue } from "@joko/contracts";
import { useEffect, useRef, useState } from "react";
import type { AppController } from "../controller.js";
import { extensionHostUiPermission, type PendingExtensionSettingsOperation } from "../extension-settings-operation.js";
import type { ExtensionCatalogEntryView, ExtensionSettingsApi } from "../model.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";
import "./extension-host-ui.css";

interface Props {
  readonly controller: AppController;
  readonly extension: ExtensionCatalogEntryView;
  readonly t: Translator;
  readonly disabled?: boolean;
}

export function ExtensionHostSettings(props: Props) {
  const { controller, extension, t } = props;
  const { activeProfile, connectionGeneration, connectionState, sessionAccess } = controller.state;
  if (!activeProfile || connectionState !== "connected" || sessionAccess?.role === "guest" || !controller.extensionSettingsApi
    || !extension.hostUi?.hasSettings || !extensionHostUiPermission(extension)?.granted) return null;
  const key = JSON.stringify([activeProfile.id, activeProfile.deviceId, activeProfile.serverId, activeProfile.origin,
    activeProfile.endpointPublicKey, connectionGeneration, extension.id, extension.revision.toString(), extension.setup.attemptId]);
  return <SettingsPanel {...props} key={key} title={t("extensions.declared.title", { name: extension.name })} />;
}

function SettingsPanel({ title, ...props }: Props & { title: string }) {
  const [open, setOpen] = useState(false);
  return <details className="extension-host-settings" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{title}</summary>
    {open && <Editor {...props} />}
  </details>;
}

type Patch = Record<string, PluginSettingValue>;
function Editor({ controller, t, extension, disabled }: Props) {
  const [snapshot, setSnapshot] = useState<PluginSettingSnapshot>();
  const [draft, setDraft] = useState<Patch>({});
  const [pending, setPending] = useState<PendingExtensionSettingsOperation>();
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState<"saved" | "failed">();
  const request = useRef<{ api: ExtensionSettingsApi; signal: AbortSignal; active: boolean } | undefined>(undefined);
  const changed = Object.fromEntries(Object.entries(draft).filter(([id, value]) => value !== snapshot?.value[id]));
  const valid = snapshot?.fields.every(field => acceptsPluginSetting(field, draft[field.id]));
  const run = async (action: "load" | "save" | "reset" | "check") => {
    const owner = request.current;
    if (!owner || owner.active || owner.signal.aborted || disabled && action !== "load") return;
    const { api, signal } = owner;
    owner.active = true;
    setBusy(true);
    setStatus(undefined);
    try {
      let saved = false;
      if (action === "check") {
        if (pending?.kind !== "updateExtensionHostSettings") return;
        const receipt = await api.checkOriginal!(pending, signal);
        signal.throwIfAborted();
        if (receipt.state === "pending") return;
        if (receipt.state === "failed") throw new Error();
        saved = true;
      } else if (action === "save" || action === "reset") {
        if (!snapshot || pending || action === "save" && (!valid || !Object.keys(changed).length)) return;
        await api.updateHostSettings!(extension, snapshot.revision, action === "save" ? changed : undefined, signal);
        signal.throwIfAborted();
        saved = true;
      }
      const retained = await api.pending!(extension.id, signal);
      signal.throwIfAborted();
      setPending(retained);
      if (retained) return;
      const data = await api.getHostSettings!(extension, signal);
      signal.throwIfAborted();
      setSnapshot(data);
      setDraft(data.value);
      if (saved) setStatus("saved");
    } catch {
      if (signal.aborted) return;
      setStatus("failed");
      const retained = await api.pending!(extension.id, signal).catch(() => undefined);
      if (!signal.aborted) setPending(retained);
    } finally {
      owner.active = false;
      if (!signal.aborted) setBusy(false);
    }
  };
  useEffect(() => {
    const abort = new AbortController();
    try {
      const api = controller.extensionSettingsApi!();
      if (!api?.getHostSettings || !api.updateHostSettings || !api.pending || !api.checkOriginal) throw new Error();
      request.current = { api, signal: abort.signal, active: false };
      void run("load");
    } catch { setBusy(false); setStatus("failed"); }
    return () => { abort.abort(); request.current = undefined; };
  }, []);
  return <div aria-busy={busy}>
    {pending ? <div className="extension-controls-review">
      <span role="status">{t("extensions.hostUi.pending")}</span>
      {pending.kind === "updateExtensionHostSettings" && <Button type="button" disabled={busy || disabled}
        onClick={() => void run("check")}>{t("extensions.settingsOperationCheck")}</Button>}
    </div> : snapshot && <>
      {snapshot.fields.map(field => <label key={field.id}>
        <span>{field.title}{field.description && <small>{field.description}</small>}</span>
        <SettingInput field={field} value={draft[field.id]!} disabled={busy || disabled} change={value => {
          setStatus(undefined); setDraft(previous => ({ ...previous, [field.id]: value }));
        }} />
      </label>)}
      <div className="extension-controls-review">
        <Button type="button" tone="primary" disabled={busy || disabled || !valid || !Object.keys(changed).length}
          onClick={() => void run("save")}>{t("common.save")}</Button>
        <Button type="button" disabled={busy || disabled || !Object.keys(snapshot.overrides).length}
          onClick={() => void run("reset")}>{t("extensions.declared.reset")}</Button>
      </div>
    </>}
    {busy && <span role="status">{t("common.loading")}</span>}
    {status === "saved" && <span role="status">{t("extensions.declared.saved")}</span>}
    {status === "failed" && <span role="alert">{t("extensions.declared.failed")}</span>}
    {!pending && !busy && request.current && <Button type="button" tone="ghost" onClick={() => void run("load")}>{t("common.refresh")}</Button>}
  </div>;
}

function SettingInput({ field, value, disabled, change }: {
  field: PluginSettingField; value: PluginSettingValue; disabled?: boolean; change(value: PluginSettingValue): void;
}) {
  const props = { disabled, "aria-label": field.title, "aria-invalid": !acceptsPluginSetting(field, value) };
  if (field.options) return <select {...props} value={field.options.findIndex(item => item.value === value)}
    onChange={event => change(field.options![event.currentTarget.selectedIndex]!.value)}>
    {field.options.map(({ label }, index) => <option value={index} key={index}>{label}</option>)}
  </select>;
  if (field.type === "boolean") return <input {...props} type="checkbox" checked={value === true} onChange={event => change(event.currentTarget.checked)} />;
  if (field.type === "number") return <input {...props} type="number" step="any" min={field.min} max={field.max}
    value={Number.isFinite(value) ? String(value) : ""} onChange={event => change(event.currentTarget.valueAsNumber)} />;
  return <textarea {...props} rows={2} maxLength={field.maxLength ?? 32768} value={String(value)} onChange={event => change(event.currentTarget.value)} />;
}
