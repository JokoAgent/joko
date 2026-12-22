import { useEffect, useRef, useState, type JSX } from "react";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { DeviceTerminalSettingsSchema, SetDeviceTerminalSettingsRequestSchema, type DeviceTerminalSettings } from "@joko/contracts";

import { DeviceSshSettings } from "./DeviceSshSettings.js";
import { useDesktopRemoteDesktop, type DesktopRemoteDesktopError } from "../desktop-remote-desktop.js";
import type { Translator } from "./types.js";
import { Button, Pill, Spinner, SwitchControl } from "./ui.js";

export function DesktopRemoteDesktopSettings({ t }: { readonly t: Translator }): JSX.Element | null {
  const { state, reload, setEnabled, configureWindowsSupport, disconnect, showPermissionGuide } = useDesktopRemoteDesktop(true);
  if (!state.available) return null;

  const disabled = state.loading || state.saving || state.error === "load";
  return <section className="settings-card desktop-remote-desktop-settings" aria-label={t("settings.remoteDesktop.title")}>
    <div className="setting-row">
      <div>
        <strong>{t("settings.remoteDesktop.allow")}</strong>
        <span>{t("settings.remoteDesktop.allowBody")}</span>
      </div>
      {state.loading
        ? <Spinner label={t("common.loading")} />
        : <SwitchControl
            checked={state.enabled}
            disabled={disabled}
            aria-label={t("settings.remoteDesktop.allow")}
            onChange={(event) => { void setEnabled(event.currentTarget.checked); }}
          />}
    </div>
    <DeviceTerminalSetting remoteControlEnabled={state.enabled} t={t} />
    <DeviceSshSettings remoteControlEnabled={state.enabled} t={t} />
    {state.enabled && state.windowsSupport !== undefined && <div className="setting-row">
      <div>
        <strong>{t("settings.remoteDesktop.windowsTitle")}</strong>
        <span>{windowsSupportMessage(state.windowsSupport, t)}</span>
        {state.windowsSupportDiagnostic !== undefined && <span>{t("settings.remoteDesktop.windowsDiagnostic", {
          step: [state.windowsSupportDiagnostic.step, state.windowsSupportDiagnostic.childStep].filter(Boolean).join("/"),
          os: String(state.windowsSupportDiagnostic.osError)
        })}</span>}
      </div>
      <Button
        tone="ghost"
        disabled={disabled || state.windowsSupport === "installRequired" || state.windowsSupport === "unavailable"}
        onClick={() => { void configureWindowsSupport(state.windowsSupport !== "ready"); }}
      >
        {state.windowsSupport === "ready" ? t("settings.remoteDesktop.windowsDisable") : t("settings.remoteDesktop.windowsEnable")}
      </Button>
    </div>}
    {state.windowsSupport === undefined && <div className="setting-row">
      <div>
        <strong>{t("settings.remoteDesktop.permissions")}</strong>
        <span>{t("settings.remoteDesktop.permissionsBody")}</span>
      </div>
      <div className="desktop-remote-desktop-settings__permissions">
        <PermissionPill label={t("settings.remoteDesktop.screenRecording")} status={state.permissions.screenRecording} t={t} />
        <PermissionPill label={t("settings.remoteDesktop.accessibility")} status={state.permissions.accessibility} t={t} />
        <Button tone="ghost" disabled={disabled} onClick={() => { void showPermissionGuide(); }}>
          {t("settings.remoteDesktop.openGuide")}
        </Button>
      </div>
    </div>}
    {state.active && <div className="setting-row">
      <div>
        <strong>{state.controlling ? t("settings.remoteDesktop.controlled") : t("settings.remoteDesktop.viewed")}</strong>
        <span>{t("settings.remoteDesktop.activeBody", {
          device: state.controllerDeviceId ?? t("common.unknown"),
          display: state.displayId ?? t("common.unknown")
        })}</span>
      </div>
      <Button
        tone="danger"
        aria-label={t("settings.remoteDesktop.disconnect")}
        disabled={state.saving}
        onClick={() => { void disconnect(); }}
      >
        {t("connection.disconnect")}
      </Button>
    </div>}
    {state.error !== undefined && <div className="desktop-remote-desktop-settings__error" role="alert">
      <span>{errorMessage(state.error, t)}</span>
      {state.error === "load" && <Button tone="ghost" onClick={() => { void reload(); }}>{t("common.retry")}</Button>}
    </div>}
  </section>;
}

function DeviceTerminalSetting({ remoteControlEnabled, t }: { readonly remoteControlEnabled: boolean; readonly t: Translator }): JSX.Element | null {
  const bridge = window.jokoDesktop?.deviceTerminalSettings;
  const [settings, setSettings] = useState<DeviceTerminalSettings>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const owner = useRef<object | undefined>(undefined);
  useEffect(() => {
    const lifetime = {};
    owner.current = lifetime;
    setSaving(false);
    void bridge?.().then(bytes => {
      if (owner.current === lifetime) setSettings(fromBinary(DeviceTerminalSettingsSchema, bytes));
    }).catch(() => { if (owner.current === lifetime) setSettings(undefined); });
    return () => { if (owner.current === lifetime) owner.current = undefined; };
  }, [bridge, remoteControlEnabled]);
  useEffect(() => {
    if (!bridge || !settings?.closingTerminals) return;
    const lifetime = owner.current;
    const check = setTimeout(() => {
      void bridge().then(bytes => {
        if (owner.current === lifetime) setSettings(fromBinary(DeviceTerminalSettingsSchema, bytes));
      }).catch(() => { if (owner.current === lifetime) setError(true); });
    }, 1_500);
    return () => clearTimeout(check);
  }, [bridge, settings]);
  if (!bridge || !settings) return null;
  return <div className="setting-row">
    <div><strong>{t("settings.remoteDesktop.terminal")}</strong><span>{t("settings.remoteDesktop.terminalBody")}</span>
      {settings.closingTerminals && <span role="status">{t("settings.remoteDesktop.terminalClosing")}</span>}
      {error && <span role="alert">{t("settings.remoteDesktop.terminalError")}</span>}
    </div>
    <SwitchControl checked={settings.enabled} disabled={saving || !settings.enabled && (!remoteControlEnabled || !settings.remoteControlEnabled || settings.closingTerminals)}
      aria-label={t("settings.remoteDesktop.terminal")} onChange={event => {
        const lifetime = owner.current;
        setSaving(true); setError(false);
        const request = create(SetDeviceTerminalSettingsRequestSchema, { enabled: event.currentTarget.checked, expectedRevision: settings.revision });
        void bridge(toBinary(SetDeviceTerminalSettingsRequestSchema, request)).then(bytes => {
          if (owner.current === lifetime) setSettings(fromBinary(DeviceTerminalSettingsSchema, bytes));
        }).catch(async () => {
          if (owner.current !== lifetime) return;
          setError(true);
          const current = await bridge().catch(() => undefined);
          if (current && owner.current === lifetime) setSettings(fromBinary(DeviceTerminalSettingsSchema, current));
        }).finally(() => { if (owner.current === lifetime) setSaving(false); });
      }} />
  </div>;
}

function PermissionPill({ label, status, t }: {
  readonly label: string;
  readonly status: JokoDesktopRemoteDesktopPermissionStatus;
  readonly t: Translator;
}): JSX.Element {
  const translated = status === "granted"
    ? t("settings.remoteDesktop.permissionGranted")
    : status === "missing"
      ? t("settings.remoteDesktop.permissionMissing")
      : status === "notRequired"
        ? t("settings.remoteDesktop.permissionNotRequired")
        : t("settings.remoteDesktop.permissionUnknown");
  return <Pill tone={status === "granted" || status === "notRequired" ? "success" : status === "missing" ? "warning" : "neutral"}>
    {label}: {translated}
  </Pill>;
}

function errorMessage(error: DesktopRemoteDesktopError, t: Translator): string {
  if (error === "load") return t("settings.remoteDesktop.loadFailed");
  if (error === "disconnect") return t("settings.remoteDesktop.disconnectFailed");
  if (error === "permissions") return t("settings.remoteDesktop.permissionsFailed");
  if (error === "windowsSupport") return t("settings.remoteDesktop.windowsFailed");
  return t("settings.remoteDesktop.saveFailed");
}

function windowsSupportMessage(support: JokoDesktopRemoteDesktopWindowsSupport, t: Translator): string {
  if (support === "ready") return t("settings.remoteDesktop.windowsReady");
  if (support === "missing") return t("settings.remoteDesktop.windowsMissing");
  if (support === "installRequired") return t("settings.remoteDesktop.windowsInstallRequired");
  return t("settings.remoteDesktop.windowsUnavailable");
}
