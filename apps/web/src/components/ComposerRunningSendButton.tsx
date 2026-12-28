import { useState, type JSX } from "react";
import { Clock3, Zap } from "lucide-react";
import type { ComposerFollowUpBehavior, ComposerSendShortcutPreference } from "../local-state.js";
import { getComposerSendShortcutLabel, hasComposerModifier } from "./composer-behavior.js";
import { SidebarHoverCard } from "./SidebarHoverCard.js";
import type { Translator } from "./types.js";
import { Button, IconButton } from "./ui.js";

type RunningMode = "followUp" | "steer";

export function ComposerRunningSendButton({ mode, preference, shortcut, platform, multiline, sendRef, onSend, onChangeDefault, t }: {
  mode: RunningMode; preference: ComposerFollowUpBehavior; shortcut: ComposerSendShortcutPreference; platform?: string; multiline?: boolean;
  sendRef(node: HTMLButtonElement | null): void; onSend(mode: RunningMode): void; onChangeDefault(mode: ComposerFollowUpBehavior): void; t: Translator;
}): JSX.Element {
  const [preview, setPreview] = useState<RunningMode>();
  const alternate = mode === "steer" ? "followUp" : "steer";
  const nextDefault = preference === "steer" ? "queue" : "steer";
  const label = (value: RunningMode) => t(value === "steer" ? "composer.steer" : "composer.followUp");
  return <SidebarHoverCard<HTMLButtonElement> interactive placement="above" className="composer-delivery-tip" label={t("settings.composerFollowUp")}
    trigger={({ ref, ...events }) => <IconButton {...events} buttonRef={node => { ref(node); sendRef(node); }}
      className="send-button" label={label(mode)} tooltipOpen={false}
      onClick={event => onSend(shortcut === "enter" && hasComposerModifier(event, platform) ? alternate : mode)}>
      {(preview ?? mode) === "steer" ? <Zap aria-hidden="true" /> : <Clock3 aria-hidden="true" />}
    </IconButton>}>
    {([mode, alternate] as const).map(value => <Button key={value} tone="ghost"
      onPointerEnter={() => setPreview(value)} onPointerLeave={() => setPreview(undefined)}
      onFocus={() => setPreview(value)} onBlur={() => setPreview(undefined)} onClick={() => onSend(value)}>
      {label(value)}
      {(value === mode || shortcut === "enter") && <kbd>{getComposerSendShortcutLabel(value === mode ? shortcut : "modifier-enter", platform, multiline)}</kbd>}
    </Button>)}
    <Button tone="ghost" onClick={() => onChangeDefault(nextDefault)}>{t(nextDefault === "queue" ? "composer.useQueueDefault" : "composer.useSteerDefault")}</Button>
  </SidebarHoverCard>;
}
