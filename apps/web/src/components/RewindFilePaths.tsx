import type { JSX } from "react";
import type { WorkspaceRewindPreviewView } from "../model.js";
import type { Translator } from "./types.js";

/** The inverse plan is authoritative even when the optional diff is truncated or binary. */
export function RewindFilePaths({ preview, t, label }: { readonly preview: WorkspaceRewindPreviewView; readonly t: Translator; readonly label?: string }): JSX.Element | null {
  if (preview.inversePaths.length === 0) return null;
  return <ul className="rewind-file-paths" aria-label={label ?? t("timeline.rewindFilesTitle")} tabIndex={0}>
    {preview.inversePaths.map((path, index) => <li key={index}><bdi dir="ltr">{path}</bdi></li>)}
  </ul>;
}

export function canRestoreRewindFiles(preview: WorkspaceRewindPreviewView): boolean {
  return preview.safety !== "blocked" && preview.inversePaths.length > 0;
}
