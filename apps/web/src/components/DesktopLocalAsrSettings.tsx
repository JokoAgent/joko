import { useEffect, useRef, useState } from "react";
import type { DesktopLocalAsrApi, DesktopLocalAsrStatus } from "@joko/contracts";
import { writeVoiceInputPreferences } from "../voice-input-preferences.js";
import type { Translator } from "./types.js";
import { Button, SwitchControl } from "./ui.js";

export function DesktopLocalAsrSettings({ api, enabled, disabled, t }: {
  api: DesktopLocalAsrApi; enabled: boolean; disabled: boolean; t: Translator;
}) {
  const [status, setStatus] = useState<DesktopLocalAsrStatus>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    const current = ++generation.current;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const next = await api.status();
        if (generation.current !== current) return;
        setStatus(next);
        if (next.state === "downloading" || busy) timer = setTimeout(refresh, 400);
      } catch {
        if (generation.current === current) setError(true);
      }
    };
    void refresh();
    return () => { ++generation.current; clearTimeout(timer); };
  }, [api, busy]);
  const download = () => {
    setError(false);
    setBusy(true);
    void api.download().then(result => {
      setStatus(result);
      if (result.state === "ready") window.dispatchEvent(new Event("joko:local-asr-ready"));
    }).catch(() => setError(true)).finally(() => setBusy(false));
  };
  const change = (checked: boolean) => {
    try { writeVoiceInputPreferences({ offlineDictation: checked }); setError(false); }
    catch { setError(true); }
  };
  const ready = status?.state === "ready";
  const downloading = busy || status?.state === "downloading";
  return <>
    <div className="setting-row">
      <div>
        <strong>{t("voice.local.title")}</strong>
        <span>{t("voice.local.hint")}</span>
        <span>FunAudioLLM / SenseVoice-Small · FunASR Model License 1.1</span>
      </div>
      <SwitchControl checked={enabled} disabled={disabled || (!enabled && !ready)}
        aria-label={t("voice.local.title")} onChange={event => change(event.target.checked)} />
    </div>
    {!ready && <div className="setting-row">
      <div>
        <strong>{t("voice.local.model")}</strong>
        <span role="status">{!status ? t("settings.voiceInputChecking") : !status.supported ? t("voice.local.unavailable")
          : downloading ? t("voice.local.progress", { percent: Math.floor(status.received * 100 / status.total) })
          : status.error ? t(status.error === "checksum" ? "voice.local.checksum" : status.error === "disk"
            ? "voice.local.disk" : "voice.local.network") : t("voice.local.missing")}</span>
      </div>
      {status?.supported && (downloading
        ? <Button tone="ghost" disabled={!busy} onClick={() => void api.cancelDownload().catch(() => setError(true))}>{t("common.cancel")}</Button>
        : <Button tone="ghost" onClick={download}>{t(status.error ? "common.retry" : "voice.local.download")}</Button>)}
    </div>}
    {error && <p className="composer__error" role="alert">{t("voice.local.failed")}</p>}
  </>;
}
