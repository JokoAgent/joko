import type { JSX } from "react";
import type { WorktreeSparseCatalog, WorktreeSparseProfileSelection } from "../model.js";
import { sparseProfileUnavailable } from "@joko/contracts";
import type { Translator } from "./types.js";
import { SelectControl } from "./ui.js";

export function WorktreeProfileField({ catalog, value, disabled, onChange, onRetry, t }: {
  readonly catalog?: WorktreeSparseCatalog;
  readonly value?: WorktreeSparseProfileSelection | null;
  readonly disabled: boolean;
  readonly onChange: (choice: WorktreeSparseProfileSelection | null) => void;
  readonly onRetry: () => void;
  readonly t: Translator;
}): JSX.Element | null {
  const unavailable = sparseProfileUnavailable(catalog, value);
  if (!unavailable && !catalog?.unavailable && !catalog?.profiles.length) return null;
  const current = !unavailable && value && catalog?.profiles.find(item => item.selection.id === value.id);
  return <div className="worktree-profile-field">
    <label>
      <span>{t("worktree.profile")}</span>
      <SelectControl aria-label={t("worktree.profile")} value={unavailable ? "?" : value?.id ?? ""} disabled={disabled}
        onChange={event => {
          const id = event.target.value;
          if (!id) return onChange(null);
          const selected = catalog?.profiles.find(item => item.selection.id === id);
          if (selected) onChange(selected.selection);
        }}>
        {unavailable && <option value="?" disabled>{value?.id ?? t("common.unavailable")}</option>}
        <option value="">{t("worktree.profileFull")}</option>
        {catalog?.profiles.map(item => <option key={item.selection.id} value={item.selection.id}>
          {item.label && item.label !== item.selection.id ? `${item.label} (${item.selection.id})` : item.selection.id}
          {item.selection.id === catalog.defaultProfile ? " · " + t("worktree.profileDefault") : ""}
        </option>)}
      </SelectControl>
    </label>
    {current && <small>{t("worktree.profileCount", { count: current.pathCount })}{current.summary ? " · " + current.summary : ""}</small>}
    {(unavailable || catalog?.unavailable) && <div className="new-task-worktree__recovery" role={unavailable ? "alert" : "status"}>
      <p className="inline-error">{t(catalog?.unavailable ? "worktree.profileUnreadable" : "worktree.profileChanged")}</p>
      <button type="button" disabled={disabled} onClick={onRetry}>{t("worktree.retry")}</button>
    </div>}
  </div>;
}
