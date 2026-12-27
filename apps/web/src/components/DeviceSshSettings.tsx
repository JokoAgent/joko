import { useEffect, useRef, useState, type JSX } from "react";
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { deviceSshAddresses, ChangeDeviceSshAccessRequestSchema, DeviceSshAccessSchema, type DeviceSshAccess } from "@joko/contracts";
import type { Translator } from "./types.js";
import { Button, SwitchControl } from "./ui.js";
import "./ssh-key-settings.css";

type Change = MessageInitShape<typeof ChangeDeviceSshAccessRequestSchema>["change"];

export function DeviceSshSettings({ remoteControlEnabled, t }: {
  readonly remoteControlEnabled: boolean;
  readonly t: Translator;
}): JSX.Element | null {
  const bridge = window.jokoDesktop?.deviceSshAccess;
  const [settings, setSettings] = useState<DeviceSshAccess>();
  const [revision, refresh] = useState(0);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ending, setEnding] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const generation = useRef<{ saving: boolean } | undefined>(undefined);

  useEffect(() => {
    const current = { saving: false };
    generation.current = current;
    setError(false); setBusy(false); setSettings(undefined); setAdding(false); setRemoving(undefined); setInvalid(false); setEnding(false);
    void bridge?.().then(bytes => {
      if (generation.current === current) setSettings(fromBinary(DeviceSshAccessSchema, bytes));
    }).catch(() => { if (generation.current === current) setError(true); });
    return () => { if (generation.current === current) generation.current = undefined; };
  }, [bridge, remoteControlEnabled, revision]);

  if (!bridge || settings && !settings.supported) return null;
  const change = async (value: Change) => {
    const current = generation.current;
    if (!current || current.saving || !settings) return;
    current.saving = true;
    setBusy(true); setError(false);
    try {
      const request = create(ChangeDeviceSshAccessRequestSchema, {
        targetDeviceId: settings.targetDeviceId, expectedRevision: settings.revision, change: value
      });
      const next = fromBinary(DeviceSshAccessSchema, await bridge(toBinary(ChangeDeviceSshAccessRequestSchema, request)));
      if (generation.current !== current) return;
      if (next.targetDeviceId !== settings.targetDeviceId || next.revision <= settings.revision) throw new Error("Stale SSH access receipt.");
      setSettings(next); setAdding(false); setRemoving(undefined); setInvalid(false); setEnding(false);
    } catch { if (generation.current === current) setError(true); }
    finally {
      current.saving = false;
      if (generation.current === current) setBusy(false);
    }
  };
  const enabled = remoteControlEnabled && settings?.remoteControlEnabled;
  const endpoint = settings?.endpoint;
  const addresses = deviceSshAddresses(endpoint?.addresses ?? []);
  return <>
    {error && <div className="setting-row">
      <span role="alert">{t("settings.deviceSsh.error")}</span>
      <Button tone="ghost" disabled={busy} onClick={() => refresh(value => value + 1)}>{t("common.refresh")}</Button>
    </div>}
    {settings && <>
      <div className="setting-row">
        <div><strong>{t("settings.deviceSsh.title")}</strong><span>{t("settings.deviceSsh.body")}</span>
          <span>{t(settings.canEndKeySessions ? "settings.deviceSsh.byKey" : "settings.deviceSsh.newOnly")}</span>
        </div>
        <SwitchControl checked={settings.enabled} disabled={busy || !settings.enabled && !enabled}
          aria-label={t("settings.deviceSsh.title")} onChange={event => {
            void change({ case: "enabled", value: event.currentTarget.checked });
          }} />
      </div>
      {settings.pendingReconciliation && <div className="setting-row">
        <span role="alert">{t("settings.deviceSsh.pending")}</span>
        <Button tone="ghost" disabled={busy} onClick={() => { void change({ case: "retry", value: true }); }}>{t("common.retry")}</Button>
      </div>}
      {settings.canEndSessions && <div className="setting-row">
        <div>
          {settings.lastCleanup && <span role={settings.lastCleanup.unavailable ? "alert" : "status"}>
            {settings.lastCleanup.unavailable ? t("settings.deviceSsh.unavailable") : t("settings.deviceSsh.report", {
              ended: String(settings.lastCleanup.ended), remaining: String(settings.lastCleanup.remaining), unmapped: String(settings.lastCleanup.unmapped)
            })}
          </span>}
          {ending && <span>{t("settings.deviceSsh.warning")}</span>}
        </div>
        {ending ? <>
          <Button tone="ghost" disabled={busy} onClick={() => setEnding(false)}>{t("common.cancel")}</Button>
          <Button tone="danger" disabled={busy} onClick={() => { void change({ case: "endAllSessions", value: true }); }}>
            {t("settings.deviceSsh.confirmEnd")}
          </Button>
        </> : <Button tone="ghost" disabled={busy} onClick={() => { setRemoving(undefined); setEnding(true); }}>
          {t("settings.deviceSsh.end")}
        </Button>}
      </div>}
      {enabled && settings.enabled && <>
        <div className="setting-row">
          <div>
            <strong>{t("settings.deviceSsh.paired")}</strong><span>{t("settings.deviceSsh.pairedBody")}</span>
            {!endpoint?.reachable && <span role="status">{t("settings.deviceSsh.stopped")}</span>}
            {endpoint && <span>{t("settings.deviceSsh.endpoint", { user: endpoint.user, port: String(endpoint.port) })}</span>}
            {addresses.length ? <span>{addresses.join(" · ")}</span> : null}
            {endpoint?.hostKeys.length ? endpoint.hostKeys.map(pin =>
              <span className="ssh-key-fingerprint" key={pin.fingerprint}>{pin.algorithm} · {pin.fingerprint}</span>
            ) : <span>{t("settings.deviceSsh.noPins")}</span>}
          </div>
          <Button tone="ghost" disabled={busy || adding} onClick={() => refresh(value => value + 1)}>{t("common.refresh")}</Button>
        </div>
        {settings.controllers.map(item => <div key={item.deviceId} className="setting-row">
          <div><strong>{item.name}</strong><span className="ssh-key-fingerprint">{item.deviceId}</span></div>
          <SwitchControl checked={item.allowed} disabled={busy}
            aria-label={t("settings.deviceSsh.allow", { name: item.name })} onChange={event => {
              void change({ case: "controller", value: { deviceId: item.deviceId, authority: item.authority, allowed: event.currentTarget.checked } });
            }} />
        </div>)}
      </>}
      {settings.keys.map(key => <div key={key.fingerprint} className="setting-row">
        <div><strong>{key.label || t("settings.deviceSsh.key")}</strong><span className="ssh-key-fingerprint">{key.fingerprint}</span>
          {key.controllerDeviceId && <span>{t("settings.deviceSsh.revoke", { id: key.controllerDeviceId })}</span>}
        </div>
        {removing === key.fingerprint ? <>
          <Button tone="ghost" disabled={busy} onClick={() => setRemoving(undefined)}>{t("common.cancel")}</Button>
          <Button tone="danger" disabled={busy} onClick={() => { void change({ case: "removeFingerprint", value: key.fingerprint }); }}>
            {t("settings.deviceSsh.confirm")}
          </Button>
        </> : <Button tone="ghost" disabled={busy} onClick={() => { setEnding(false); setRemoving(key.fingerprint); }}>{t("common.remove")}</Button>}
      </div>)}
      {enabled && settings.enabled && (adding ? <form className="ssh-key-form" onSubmit={event => {
        event.preventDefault(); event.stopPropagation();
        const fields = new FormData(event.currentTarget);
        const publicKey = String(fields.get("publicKey") ?? "").trim();
        if (!/^ssh-ed25519 [A-Za-z0-9+/]{68}(?: [^\x00-\x1f\x7f]+)?$/u.test(publicKey)) { setInvalid(true); return; }
        setInvalid(false);
        void change({ case: "add", value: { publicKey, label: String(fields.get("label") ?? "") } });
      }}>
        <label className="field"><span>{t("settings.deviceSsh.key")}</span>
          <input required name="publicKey" placeholder="ssh-ed25519 …" maxLength={1024} autoComplete="off" disabled={busy} />
        </label>
        <label className="field"><span>{t("settings.deviceSsh.label")}</span>
          <input name="label" maxLength={64} autoComplete="off" disabled={busy} />
        </label>
        {invalid && <span role="alert">{t("settings.deviceSsh.invalid")}</span>}
        <div className="setting-row">
          <Button type="button" tone="ghost" disabled={busy} onClick={() => { setAdding(false); setInvalid(false); }}>{t("common.cancel")}</Button>
          <Button type="submit" tone="primary" disabled={busy}>{t("common.add")}</Button>
        </div>
      </form> : <div className="setting-row">
        <Button tone="ghost" disabled={busy} onClick={() => { setRemoving(undefined); setEnding(false); setAdding(true); }}>{t("settings.deviceSsh.add")}</Button>
      </div>)}
    </>}
  </>;
}
