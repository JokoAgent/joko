import type { JSX } from "react";
import type { WorktreePreference } from "../local-state.js";
import type { Translator } from "./types.js";
import { SegmentedControl } from "./ui.js";

export function WorktreeDefaults({ t, enabled, global, project, disabled, canDefer, change }: {
  readonly t: Translator;
  readonly enabled: boolean;
  readonly global: WorktreePreference;
  readonly project?: WorktreePreference;
  readonly disabled: boolean;
  readonly canDefer: boolean;
  readonly change: (scope: "global" | "project", mode: WorktreePreference | "follow") => void;
}): JSX.Element {
  const isolate = [
    { value: "on-demand" as const, label: t("worktreeBar.onDemand"), disabled: disabled || !canDefer },
    { value: "immediate" as const, label: t("worktreeBar.immediate"), disabled }
  ];
  const current = project ?? global;
  return <div className="worktree-defaults">
    {enabled && <SegmentedControl label={t("worktreeBar.timing")}
      value={current === "on-demand" ? "on-demand" : "immediate"} options={isolate}
      onChange={mode => change("project", mode)} />}
    {enabled && current === "on-demand" && <small>{t("worktreeBar.onDemandHint")}</small>}
    <div className="worktree-defaults__scope">
      <span>{t("worktreeBar.global")}</span>
      {project !== undefined
        ? <button type="button" disabled={disabled} onClick={() => change("project", "follow")}>{t("worktreeBar.follow")}</button>
        : <small>{t("worktreeBar.following")}</small>}
    </div>
    <SegmentedControl label={t("worktreeBar.global")} value={global}
      options={[{ value: "main", label: t("worktreeBar.main"), disabled }, ...isolate]}
      onChange={mode => change("global", mode)} />
  </div>;
}
