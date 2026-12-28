import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, JSX, KeyboardEvent } from "react";
import lightIcon from "@joko/brand-assets/icon-light.svg?url";
import darkIcon from "@joko/brand-assets/icon-dark.svg?url";
import lightAvatar from "@joko/brand-assets/avatar-light.svg?url";
import darkAvatar from "@joko/brand-assets/avatar-dark.svg?url";
import { Check, ImagePlus, RotateCcw, Trash2 } from "lucide-react";
import type { MessageKey, translate } from "../i18n.js";
import { emptyWallpaperPlaylist, isWallpaperPreset, wallpaperPresets, type WallpaperPlaylist,
  type WallpaperPlaylistAction } from "@joko/contracts";
import { hasPresetMotion, presetBackground } from "../wallpaper-presets.js";
import { currentWallpaper, useWallpaperSettings, wallpaperVeil } from "../wallpaper-settings.js";
import { Button, Spinner } from "./ui.js";
import { useWallpaperPlaybackFailure } from "./WallpaperVideo.js";

const iconChoices = ["default", "night", "mark", "portrait"] as const;

export function DockIconSection({ t }: { readonly t: (key: MessageKey) => string }): JSX.Element | null {
  const { state, setAppIcon } = useWallpaperSettings();
  const dark = useSyncExternalStore(subscribeTheme, isDark, () => false);
  const controls = useRef<HTMLDivElement>(null);
  const selected = state.settings?.appIcon;
  if (!selected || !window.jokoDesktop?.capabilities.includes("appearance.dockIcon")) return null;
  const disabled = state.loading || state.busy && state.operation !== "set";
  const icons = { default: lightIcon, night: darkIcon, mark: dark ? darkIcon : lightIcon,
    portrait: dark ? darkAvatar : lightAvatar };
  const select = (index: number) => {
    const next = iconChoices[index];
    if (next && next !== selected && !disabled) void setAppIcon(next);
  };
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const count = iconChoices.length;
    const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1
      : event.key === "ArrowRight" || event.key === "ArrowDown" ? (index + 1) % count
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (index + count - 1) % count : undefined;
    if (next === undefined) return;
    event.preventDefault();
    controls.current?.querySelectorAll("button")[next]?.focus();
    select(next);
  };
  return <section className="settings-card settings-card--content dock-icon-settings" aria-label={t("settings.dockIcon.title")}>
    <div className="wallpaper-settings__heading"><div><strong>{t("settings.dockIcon.title")}</strong>
      <p className="muted">{t("settings.dockIcon.description")}</p></div></div>
    <div className="wallpaper-settings__options dock-icon-options" role="radiogroup" ref={controls} aria-label={t("settings.dockIcon.title")}>
      {iconChoices.map((choice, index) => <button key={choice} type="button" disabled={disabled} role="radio"
        tabIndex={selected === choice ? 0 : -1} aria-checked={selected === choice}
        onClick={() => select(index)} onKeyDown={event => move(event, index)}>
        <span className="wallpaper-settings__preview"><img alt="" width={56} height={56} src={icons[choice]} /></span>
        <strong>{t(`settings.dockIcon.${choice}`)}</strong>
      </button>)}
    </div>
    {state.error === "dock" && <p className="wallpaper-settings__error" role="alert">{t("settings.dockIcon.saveFailed")}</p>}
  </section>;
}

export function WallpaperSection({ t }: { readonly t: (key: MessageKey, values?: Parameters<typeof translate>[2]) => string }): JSX.Element {
  const { state, changePlaylist, reload, setMode, setMaskOpacity, setVisibility, setBlur, setMotion, importImage, removeImage, reset } = useWallpaperSettings();
  const settings = state.settings;
  const disabled = !state.available || state.loading || state.busy || settings === undefined;
  const slidersDisabled = !settings || state.loading || state.busy && state.operation !== "set";
  const dark = useSyncExternalStore(subscribeTheme, isDark, () => false);
  const visible = Math.round(settings?.visibility == null ? 100 - wallpaperVeil(settings?.maskOpacity ?? 0.2, dark) : settings.visibility * 100);
  const image = settings?.customImage;
  const playing = currentWallpaper(settings);
  const playbackFailed = useWallpaperPlaybackFailure(playing?.video ? playing.url : undefined);
  const rotating = !!settings?.playlist?.current;
  const presets = window.jokoDesktop?.capabilities?.includes("appearance.wallpaperPresets") === true;
  const modes: readonly JokoDesktopWallpaperSettings["mode"][] = ["none", "custom", ...(presets ? wallpaperPresets : [])];
  const defaults = !rotating && settings?.mode === "none" && settings.maskOpacity === 0.2 && settings.visibility == null
    && settings.blur == null && settings.motion !== "dynamic";
  const optionsRef = useRef<HTMLDivElement>(null);
  const restoreSelectionFocus = useRef(false);
  useLayoutEffect(() => {
    if (disabled || !restoreSelectionFocus.current) return;
    restoreSelectionFocus.current = false;
    optionsRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
  }, [disabled, settings?.mode]);
  const choose = (mode: JokoDesktopWallpaperSettings["mode"]): void => {
    if (!disabled && (rotating || settings?.mode !== mode)) void setMode(mode);
  };
  const moveSelection = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const index = modes.indexOf(settings?.mode ?? "none");
    const mode = event.key === "Home" ? modes[0] : event.key === "End" ? modes.at(-1)
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? modes[(index + modes.length - 1) % modes.length]
      : event.key === "ArrowRight" || event.key === "ArrowDown" ? modes[(index + 1) % modes.length] : undefined;
    if (mode === undefined) return;
    event.preventDefault();
    restoreSelectionFocus.current = true;
    choose(mode);
  };
  return <section className="settings-card settings-card--content wallpaper-settings" aria-label={t("settings.wallpaper.title")} aria-busy={state.loading || state.busy}>
    <div className="wallpaper-settings__heading">
      <div><strong>{t("settings.wallpaper.title")}</strong><p className="muted">{t("settings.wallpaper.body")}</p></div>
      <Button disabled={disabled || defaults} onClick={() => void reset()}><RotateCcw aria-hidden="true" />{t("settings.wallpaper.reset")}</Button>
    </div>
    {!state.available && <p className="muted" role="status">{t("settings.wallpaper.unavailable")}</p>}
    {state.loading && state.available && <p className="wallpaper-settings__pending" role="status"><Spinner />{t("common.loading")}</p>}
    {state.busy && <p className="wallpaper-settings__pending" role="status"><Spinner />{t("common.working")}</p>}
    <div ref={optionsRef} className={presets ? "wallpaper-settings__options wallpaper-presets" : "wallpaper-settings__options"} role="radiogroup" aria-label={t("settings.wallpaper.title")}>
      {modes.map((mode) => <button
        type="button" key={mode} role="radio" aria-checked={!rotating && (settings?.mode ?? "none") === mode}
        tabIndex={(settings?.mode ?? "none") === mode ? 0 : -1} disabled={disabled}
        onClick={() => choose(mode)} onKeyDown={moveSelection}
      >
        <span className="wallpaper-settings__preview" style={isWallpaperPreset(mode) ? { backgroundImage: presetBackground(mode) } : mode === "custom" && image != null && !image.video ? { backgroundImage: `url("${image.url}")` } as CSSProperties : undefined}>
          {isWallpaperPreset(mode) ? null : mode === "none" ? t("settings.wallpaper.none") : image == null ? <ImagePlus aria-hidden="true" />
            : image.video ? <video key={image.id} src={image.url} muted playsInline preload="auto" tabIndex={-1}
              aria-hidden="true" disablePictureInPicture disableRemotePlayback /> : null}
        </span>
        <strong>{t(`settings.wallpaper.${mode}`)}</strong>
      </button>)}
    </div>
    <div className="wallpaper-settings__actions">
      <Button disabled={disabled} onClick={() => void importImage()}><ImagePlus aria-hidden="true" />{t(image == null ? "settings.wallpaper.choose"
        : image.video ? "settings.wallpaper.replaceVideo" : "settings.wallpaper.replace")}</Button>
      {image != null && <Button disabled={disabled} onClick={() => void removeImage()}>{t(image.video ? "settings.wallpaper.removeVideo" : "settings.wallpaper.remove")}</Button>}
      <p className="muted">{t("settings.wallpaper.hint")}</p>
    </div>
    {changePlaylist && <WallpaperPlaylistControls t={t} presets={presets} list={settings?.playlist ?? emptyWallpaperPlaylist} disabled={disabled} change={changePlaylist} />}
    {(playing?.video || hasPresetMotion(playing?.preset)) && settings && <>
      <label className="wallpaper-settings__actions">
        <input type="checkbox" checked={settings.motion === "dynamic"} disabled={disabled}
          onChange={event => void setMotion(event.currentTarget.checked ? "dynamic" : "static")} />
        {t(playing?.preset ? "settings.wallpaper.presetMotion" : "settings.wallpaper.motion")}
      </label>
      <p className="muted">{t(playing?.preset ? "settings.wallpaper.presetMotionHint" : "settings.wallpaper.motionHint")}</p>
      {playbackFailed && <p role="alert">{t("settings.wallpaper.playbackFailed")}</p>}
    </>}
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
    {state.error !== undefined && state.error !== "dock" && <div className="wallpaper-settings__error" role="alert"><p>{t(state.error === "load" ? "settings.wallpaper.loadFailed" : "settings.wallpaper.saveFailed")}</p><Button disabled={state.busy} onClick={() => void reload()}>{t("common.retry")}</Button></div>}
  </section>;
}

function WallpaperPlaylistControls({ t, list, disabled, change, presets }: {
  readonly presets: boolean;
  readonly t: (key: MessageKey, values?: Parameters<typeof translate>[2]) => string;
  readonly list: WallpaperPlaylist;
  readonly disabled: boolean;
  readonly change: (action: WallpaperPlaylistAction) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string>();
  const saveMinutes = () => {
    const value = Number(draft);
    setDraft(undefined);
    if (!disabled && Number.isInteger(value) && value >= 1 && value <= 10080 && value !== list.minutes) {
      void change({ type: "minutes", value });
    }
  };
  return <fieldset className="wallpaper-playlist" disabled={disabled}>
    <legend>{t("settings.wallpaper.playlist")}</legend>
    <div className="wallpaper-settings__actions">
      <Button disabled={disabled} onClick={() => void change({ type: "import" })}><ImagePlus aria-hidden="true" />{t("settings.wallpaper.addFiles")}</Button>
      {presets && <select aria-label={t("settings.wallpaper.addPreset")} value="" onChange={event => {
        const id = event.currentTarget.value;
        if (isWallpaperPreset(id)) void change({ type: "add", id });
      }}>
        <option value="" disabled>{t("settings.wallpaper.addPreset")}</option>
        {wallpaperPresets.map(id => <option key={id} value={id} disabled={list.entries.some(item => item.key === id)}>
          {t(`settings.wallpaper.${id}`)}
        </option>)}
      </select>}
      {!!list.entries.length && <Button disabled={disabled} onClick={() => void change({ type: "next" })}>{t("settings.wallpaper.next")}</Button>}
      {list.current && <Button disabled={disabled} onClick={() => void change({ type: "stop" })}>{t("settings.wallpaper.stop")}</Button>}
    </div>
    {!!list.entries.length && <>
      <ul>{list.entries.map(item => {
        const name = isWallpaperPreset(item.key) ? t(`settings.wallpaper.${item.key}`) : item.name;
        return <li key={item.key} aria-current={item.key === list.current || undefined}>
          {item.key === list.current && <Check aria-hidden="true" />}
          <span title={name}>{name}</span>
          <Button disabled={disabled} aria-label={t("settings.wallpaper.removeEntry", { name })}
            onClick={() => void change({ type: "remove", key: item.key })}><Trash2 aria-hidden="true" /></Button>
        </li>;
      })}</ul>
      <div className="wallpaper-settings__actions">
        <label>{t("settings.wallpaper.order")}
          <select value={list.order} onChange={event => void change({ type: "order", value: event.currentTarget.value === "random" ? "random" : "sequence" })}>
            <option value="random">{t("settings.wallpaper.random")}</option>
            <option value="sequence">{t("settings.wallpaper.sequence")}</option>
          </select>
        </label>
        <label>{t("settings.wallpaper.trigger")}
          <select value={list.trigger} onChange={event => {
            const value = event.currentTarget.value;
            if (value === "manual" || value === "interval" || value === "startup") void change({ type: "trigger", value });
          }}>
            <option value="manual">{t("settings.wallpaper.manual")}</option>
            <option value="interval">{t("settings.wallpaper.interval")}</option>
            <option value="startup">{t("settings.wallpaper.startup")}</option>
          </select>
        </label>
        {list.trigger === "interval" && <label>{t("settings.wallpaper.minutes")}
          <input type="number" min={1} max={10080} step={1} value={draft ?? list.minutes}
            onChange={event => setDraft(event.currentTarget.value)} onBlur={saveMinutes}
            onKeyDown={event => {
              if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
              if (event.key === "Escape") { event.stopPropagation(); setDraft(undefined); }
            }} />
        </label>}
      </div>
    </>}
  </fieldset>;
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
