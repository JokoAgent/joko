import { useEffect, useRef, useState, type JSX } from "react";
import { FolderKanban, Upload } from "lucide-react";
import { parseProjectIcon, projectIconColors, projectSymbols, type ProjectIconColor } from "@joko/contracts";
import { ProjectIcon, projectIconPaint } from "./ProjectIcon.js";
import { Button } from "./ui.js";
import type { Translator } from "./types.js";

export function ProjectIconField({ value, t, disabled, onChange, onBusy }: {
  readonly value: string;
  readonly t: Translator;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
  readonly onBusy: (busy: boolean) => void;
}): JSX.Element {
  const file = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [showOptions, setShowOptions] = useState(false);
  const icon = parseProjectIcon(value);
  const color = icon?.kind === "text" || icon?.kind === "symbol" ? icon.color : "default";
  const label = icon?.kind === "emoji" ? icon.emoji : value.startsWith("text:") ? value.split(":")[1] : "";
  const paint = (next: ProjectIconColor) => next === "default" ? "" : ":" + next;
  useEffect(() => () => { pending.current?.abort(); }, []);
  const select = (next: string) => {
    pending.current?.abort();
    pending.current = undefined;
    onBusy(false);
    setFailed(false);
    onChange(next);
  };
  const upload = async (input: File) => {
    pending.current?.abort();
    const scope = new AbortController();
    pending.current = scope;
    onBusy(true);
    setFailed(false);
    try {
      if (!["image/png", "image/jpeg", "image/webp"].includes(input.type) || input.size > 5 * 1024 * 1024) throw new Error();
      const image = await createImageBitmap(input);
      try {
        scope.signal.throwIfAborted();
        if (!image.width || !image.height || image.width * image.height > 40_000_000) throw new Error();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 192;
        const drawing = canvas.getContext("2d");
        if (!drawing) throw new Error();
        const size = Math.min(image.width, image.height);
        drawing.drawImage(image, (image.width - size) / 2, (image.height - size) / 2, size, size, 0, 0, 192, 192);
        const url = canvas.toDataURL("image/png");
        if (parseProjectIcon(url)?.kind !== "image") throw new Error();
        select(url);
      } finally { image.close(); }
    } catch { if (!scope.signal.aborted) setFailed(true); }
    finally { if (pending.current === scope) { pending.current = undefined; onBusy(false); } }
  };
  return <div className="field settings-form__wide project-icon-field">
    <span>{t("projects.icon")}</span>
    <div className="project-icon-field__row">
      <span className="project-card__icon"><ProjectIcon value={value} fallback={<FolderKanban aria-hidden="true" />} /></span>
      <input aria-label={t("projects.letters")} placeholder={t("projects.letters")} value={label ?? ""} disabled={disabled}
        maxLength={32} onChange={event => {
          const next = event.target.value;
          select(!next || parseProjectIcon(next)?.kind === "emoji" ? next
            : "text:" + next + paint(color.startsWith("gradient-") ? "default" : color));
        }} />
      <Button disabled={disabled} aria-expanded={showOptions} onClick={() => setShowOptions(!showOptions)}>{t("projects.symbols")}</Button>
      <Button disabled={disabled} onClick={() => file.current?.click()}><Upload aria-hidden="true" />{t("projects.uploadIcon")}</Button>
      <input ref={file} hidden type="file" accept="image/png,image/jpeg,image/webp" disabled={disabled} onChange={event => {
        const image = event.target.files?.[0];
        event.target.value = "";
        if (image) void upload(image);
      }} />
      <Button disabled={disabled || !value} onClick={() => select("")}>{t("projects.resetIcon")}</Button>
    </div>
    {showOptions && <div className="project-icon-field__symbols" role="group" aria-label={t("projects.symbols")}>
      {projectSymbols.map(name => <button key={name} type="button" disabled={disabled} title={name} aria-label={name}
        aria-pressed={icon?.kind === "symbol" && icon.name === name}
        onClick={() => select("symbol:" + name + paint(color))}><ProjectIcon value={"symbol:" + name} /></button>)}
    </div>}
    {(icon?.kind === "text" || icon?.kind === "symbol") &&
      <div className="project-icon-field__colors" role="group" aria-label={t("projects.iconColor")}>
        {projectIconColors.filter(shade => icon.kind !== "text" || !shade.startsWith("gradient-")).map(shade => {
          const tones = projectIconPaint(shade);
          return <button type="button" key={shade} disabled={disabled} title={shade}
            aria-label={t("projects.iconColor") + " " + shade} aria-pressed={color === shade}
            onClick={() => select((icon.kind === "text" ? "text:" + icon.text : "symbol:" + icon.name) + paint(shade))}>
            <span style={{ background: tones.length === 1 ? tones[0] : "linear-gradient(135deg, " + tones.join(",") + ")" }} />
          </button>;
        })}
      </div>}
    {failed && <small role="alert">{t("projects.invalidPhoto")}</small>}
    {value && !icon && <small role="alert">{t("projects.invalidIcon")}</small>}
  </div>;
}
