import { useEffect, useRef, useState, type JSX } from "react";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

const portalModifiers = new Map([
  ["ctrl", "Ctrl"], ["control", "Ctrl"], ["primary", "Ctrl"], ["alt", "Alt"], ["mod1", "Alt"],
  ["shift", "Shift"], ["meta", "Meta"], ["super", "Meta"], ["logo", "Meta"], ["mod4", "Meta"], ["win", "Meta"]
]);
const portalKeys = new Map([
  ["space", "Space"], ["return", "Enter"], ["enter", "Enter"], ["kp_enter", "Enter"], ["tab", "Tab"], ["iso_left_tab", "Tab"],
  ["esc", "Esc"], ["escape", "Esc"], ["backspace", "Backspace"], ["del", "Delete"], ["delete", "Delete"],
  ["insert", "Insert"], ["ins", "Insert"], ["home", "Home"], ["end", "End"],
  ["page_up", "PageUp"], ["pageup", "PageUp"], ["prior", "PageUp"], ["pgup", "PageUp"],
  ["page_down", "PageDown"], ["pagedown", "PageDown"], ["next", "PageDown"], ["pgdn", "PageDown"],
  ["up", "↑"], ["arrowup", "↑"], ["down", "↓"], ["arrowdown", "↓"], ["left", "←"], ["arrowleft", "←"],
  ["right", "→"], ["arrowright", "→"], ["minus", "-"], ["equal", "="], ["plus", "+"], ["bracketleft", "["],
  ["bracketright", "]"], ["backslash", "\\"], ["semicolon", ";"], ["apostrophe", "'"], ["grave", "`"],
  ["comma", ","], ["period", "."], ["slash", "/"]
]);

/** This is a desktop-provided label. Never turn it back into a requested binding. */
function portalTriggerLabel(value: string) {
  const raw = value.trim(), text = raw.replace(/^press\s+/iu, "");
  const gtk = /^((?:<[^<>\s]+>)+)([^<>\s]+)$/u.exec(text);
  const tokens = gtk ? [...gtk[1]!.slice(1, -1).split("><"), gtk[2]!] : text.split("+").map(part => part.trim());
  const last = tokens.pop()!.toLowerCase();
  const key = portalKeys.get(last) ?? (/^(?:[a-z0-9]|f(?:[1-9]|1\d|2[0-4]))$/u.test(last) ? last.toUpperCase()
    : last.length === 1 && "-=[]\\;'`,./".includes(last) ? last : undefined);
  if (!key) return raw;
  const modifiers = new Set<string>();
  for (const token of tokens) {
    const label = portalModifiers.get(token.toLowerCase());
    if (!label) return raw;
    modifiers.add(label);
  }
  return [...["Ctrl", "Alt", "Shift", "Meta"].filter(label => modifiers.has(label)), key].join(" + ");
}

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
      {status.trigger && <kbd>{portalTriggerLabel(status.trigger)}</kbd>}
      {status.state !== "disabled" && <Button tone="ghost" disabled={status.state === "connecting" || feedback === "busy"}
        aria-busy={feedback === "busy"} onClick={() => void configure()}>{t("settings.waylandVoice.configure")}</Button>}
    </div>
  </div>;
}
