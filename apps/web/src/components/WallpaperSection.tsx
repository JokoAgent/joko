import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { CSSProperties, JSX, KeyboardEvent } from "react";
import { ImagePlus, RotateCcw } from "lucide-react";
import type { MessageKey, translate } from "../i18n.js";
import { useWallpaperSettings, wallpaperVeil } from "../wallpaper-settings.js";
import { Button, Spinner } from "./ui.js";

export function WallpaperSection({ t }: { readonly t: (key: MessageKey, values?: Parameters<typeof translate>[2]) => string }): JSX.Element {
  const { state, reload, setMode, setMaskOpacity, setVisibility, setBlur, importImage, removeImage, reset } = useWallpaperSettings();
  const settings = state.settings;
  const disabled = !state.available || state.loading || state.busy || settings === undefined;
  const slidersDisabled = !settings || state.loading || state.busy && state.operation !== "set";
  const dark = useSyncExternalStore(subscribeTheme, isDark, () => false);
  const visible = Math.round(settings?.visibility == null ? 100 - wallpaperVeil(settings?.maskOpacity ?? 0.2, dark) : settings.visibility * 100);
  const image = settings?.customImage;
  const optionsRef = useRef<HTMLDivElement>(null);
  const restoreSelectionFocus = useRef(false);
  useLayoutEffect(() => {
    if (disabled || !restoreSelectionFocus.current) return;
    restoreSelectionFocus.current = false;
    optionsRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
  }, [disabled, settings?.mode]);
  const choose = (mode: "none" | "custom"): void => {
    if (!disabled && settings?.mode !== mode) void setMode(mode);
  };
  const moveSelection = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const mode = event.key === "Home" ? "none" : event.key === "End" ? "custom"
      : ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)
        ? settings?.mode === "custom" ? "none" : "custom" : undefined;
    if (mode === undefined) return;
    event.preventDefault();
    restoreSelectionFocus.current = true;
    choose(mode);
  };
  return <section className="settings-card settings-card--content wallpaper-settings" aria-label={t("settings.wallpaper.title")} aria-busy={state.loading || state.busy}>
    <div className="wallpaper-settings__heading">
      <div><strong>{t("settings.wallpaper.title")}</strong><p className="muted">{t("settings.wallpaper.body")}</p></div>
      <Button disabled={disabled || (settings?.mode === "none" && settings.maskOpacity === 0.2)} onClick={() => void reset()}><RotateCcw aria-hidden="true" />{t("settings.wallpaper.reset")}</Button>
    </div>
    {!state.available && <p className="muted" role="status">{t("settings.wallpaper.unavailable")}</p>}
    {state.loading && state.available && <p className="wallpaper-settings__pending" role="status"><Spinner />{t("common.loading")}</p>}
    {state.busy && <p className="wallpaper-settings__pending" role="status"><Spinner />{t("common.working")}</p>}
    <div ref={optionsRef} className="wallpaper-settings__options" role="radiogroup" aria-label={t("settings.wallpaper.title")}>
      {(["none", "custom"] as const).map((mode) => <button
        type="button" key={mode} role="radio" aria-checked={(settings?.mode ?? "none") === mode}
        tabIndex={(settings?.mode ?? "none") === mode ? 0 : -1} disabled={disabled}
        onClick={() => choose(mode)} onKeyDown={moveSelection}
      >
        <span className="wallpaper-settings__preview" style={mode === "custom" && image != null ? { backgroundImage: `url("${image.url}")` } as CSSProperties : undefined}>
          {mode === "none" ? t("settings.wallpaper.none") : image == null ? <ImagePlus aria-hidden="true" /> : null}
        </span>
        <strong>{t(mode === "none" ? "settings.wallpaper.none" : "settings.wallpaper.custom")}</strong>
      </button>)}
    </div>
    <div className="wallpaper-settings__actions">
      <Button disabled={disabled} onClick={() => void importImage()}><ImagePlus aria-hidden="true" />{t(image == null ? "settings.wallpaper.choose" : "settings.wallpaper.replace")}</Button>
      {image != null && <Button disabled={disabled} onClick={() => void removeImage()}>{t("settings.wallpaper.remove")}</Button>}
      <p className="muted">{t("settings.wallpaper.hint")}</p>
    </div>
    <label className="wallpaper-settings__mask">
      <span>{t("settings.wallpaper.mask")}</span>
      <input type="range" min={0} max={1} step={0.05} value={settings?.maskOpacity ?? 0.2}
        disabled={slidersDisabled}
        onChange={(event) => void setMaskOpacity(Number(event.currentTarget.value))} />
      <output>{Math.round((settings?.maskOpacity ?? 0.2) * 100)}%</output>
    </label>
    <label className="wallpaper-settings__mask">
      <span>{t("settings.wallpaper.visibility")}</span>
      <input type="range" min={0} max={100} step={1} value={visible} disabled={slidersDisabled}
        onChange={event => void setVisibility(event.currentTarget.valueAsNumber / 100)} />
      <output>{visible}%</output>
    </label>
    {settings?.visibility != null && <div className="wallpaper-settings__actions">
      <Button tone="ghost" disabled={disabled} onClick={() => void setVisibility(null)}>{t("settings.wallpaper.followVeil")}</Button>
    </div>}
    <label className="wallpaper-settings__mask">
      <span>{t("settings.wallpaper.blur")}</span>
      <input type="range" min={0} max={20} step={1} value={settings?.blur ?? 0} disabled={slidersDisabled}
        onChange={event => void setBlur(event.currentTarget.valueAsNumber)} />
      <output>{settings?.blur ?? 0}px</output>
    </label>
    {state.error !== undefined && <div className="wallpaper-settings__error" role="alert"><p>{t(state.error === "load" ? "settings.wallpaper.loadFailed" : "settings.wallpaper.saveFailed")}</p><Button disabled={state.busy} onClick={() => void reload()}>{t("common.retry")}</Button></div>}
  </section>;
}

function isDark() {
  const theme = document.documentElement.dataset.theme;
  return theme === "dark" || theme === "system" && window.matchMedia?.("(prefers-color-scheme: dark)")?.matches === true;
}

function subscribeTheme(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  media?.addEventListener?.("change", update);
  return () => { observer.disconnect(); media?.removeEventListener?.("change", update); };
}
