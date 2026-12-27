import { useEffect, useRef, useState, type JSX } from "react";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

export function useWaylandVoice(): JokoWaylandVoiceStatus | undefined {
  const api = typeof window !== "undefined" ? window.jokoDesktop?.globalVoice?.wayland : undefined;
  const [status, setStatus] = useState<JokoWaylandVoiceStatus>();
  useEffect(() => {
    if (!api) return;
    let active = true;
    let changed = false;
    const stop = api.subscribe(value => {
      changed = true;
      if (active) setStatus(value);
    });
    void api.read().then(value => {
      if (active && !changed) setStatus(value);
    }).catch(() => undefined);
    return () => { active = false; stop(); };
  }, [api]);
  return status;
}

export function WaylandVoiceSettings({ status, t }: {
  readonly status?: JokoWaylandVoiceStatus;
  readonly t: Translator;
}): JSX.Element | null {
  const [feedback, setFeedback] = useState<"busy" | "cancelled" | "failed">();
  const attempt = useRef(0);
  useEffect(() => () => { attempt.current++; }, []);
  const api = typeof window !== "undefined" ? window.jokoDesktop?.globalVoice?.wayland : undefined;
  if (!api || !status) return null;
  const configure = async () => {
    const current = ++attempt.current;
    setFeedback("busy");
    const result = await api.configure().catch(() => "failed" as const);
    if (attempt.current === current) setFeedback(result === "failed" || result === "cancelled" ? result : undefined);
  };
  return <div className="setting-row" role="group" aria-label={t("settings.waylandVoice.title")}>
    <div>
      <strong>{t("settings.waylandVoice.title")}</strong>
      <span role="status">{t(`settings.waylandVoice.${status.state}`)}</span>
      {status.hyprland && status.state === "bound" && !status.trigger &&
        <span>Hyprland <code>bind = CTRL ALT, SPACE, global, joko:voice-input</code><br />
          <code>hl.bind("CTRL + ALT + SPACE", hl.dsp.global("joko:voice-input"))</code></span>}
      {feedback && feedback !== "busy" && <span role="status">{t(`settings.waylandVoice.${feedback}`)}</span>}
    </div>
    <div className="voice-input-shortcut-control">
      {status.trigger && <kbd>{status.trigger}</kbd>}
      {status.state !== "disabled" && <Button tone="ghost" disabled={status.state === "connecting" || feedback === "busy"}
        aria-busy={feedback === "busy"} onClick={() => void configure()}>{t("settings.waylandVoice.configure")}</Button>}
    </div>
  </div>;
}
