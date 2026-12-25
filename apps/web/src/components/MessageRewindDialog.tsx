import { AlertTriangle, FileDiff, MessagesSquare, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import type { JSX } from "react";
import type { WorkspaceRewindPreviewView } from "../model.js";
import { canRestoreRewindFiles, RewindFilePaths } from "./RewindFilePaths.js";
import type { Translator } from "./types.js";
import { Button, Modal, Pill, Spinner } from "./ui.js";

export interface MessageRewindPreviewState {
  readonly history?: boolean;
  readonly checkOnly?: boolean;
  readonly loadingFiles: boolean;
  readonly preview?: WorkspaceRewindPreviewView;
  readonly historyPreview?: WorkspaceRewindPreviewView;
  readonly filePreviewError?: string;
}

export function MessageRewindDialog({ open, state, t, onClose, onDialogueOnly, onDialogueAndFiles, onFilesOnly }: {
  readonly open: boolean;
  readonly state: MessageRewindPreviewState;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onDialogueOnly: () => Promise<void>;
  readonly onDialogueAndFiles?: () => Promise<void>;
  readonly onFilesOnly: () => Promise<void>;
}): JSX.Element {
  const [busy, setBusy] = useState<"dialogue" | "files" | "combined">();
  const [operationError, setOperationError] = useState<string>();
  const [, refreshExpiration] = useState(0);
  const expires = state.preview?.expiresAt, tailExpires = state.historyPreview?.expiresAt;
  useEffect(() => {
    if (!open) return;
    const now = Date.now();
    const timers = [expires, tailExpires].flatMap(time => time === undefined || time <= now ? [] :
      [setTimeout(() => refreshExpiration(count => count + 1), Math.min(time - now + 1, 2_147_483_647))]);
    return () => timers.forEach(timer => clearTimeout(timer));
  }, [open, expires, tailExpires]);
  const run = async (kind: "dialogue" | "files" | "combined", operation: () => Promise<void>): Promise<void> => {
    if (busy !== undefined) return;
    setBusy(kind);
    setOperationError(undefined);
    try {
      await operation();
      onClose();
    } catch (cause) {
      setOperationError(cause instanceof Error && cause.message.trim().length > 0 ? cause.message : t("timeline.rewindFailed"));
    } finally {
      setBusy(undefined);
    }
  };
  const history = state.history === true;
  const historyOnly = history && (state.checkOnly || state.preview === undefined);
  const showFiles = !historyOnly || (!state.checkOnly && state.filePreviewError !== undefined);
  const expired = expires !== undefined && expires <= Date.now();
  const tailExpired = tailExpires === undefined || tailExpires <= Date.now();
  const filesExecutable = !expired && !state.checkOnly && state.preview !== undefined && canRestoreRewindFiles(state.preview);
  const combined = history && !historyOnly && onDialogueAndFiles ? state.historyPreview : undefined;
  return (
    <Modal open={open} title={t("timeline.rewindTitle")} description={t(historyOnly ? "timeline.historyRewindTitle" : "timeline.rewindDescription")} size="large" onClose={busy === undefined ? onClose : () => undefined}>
      <div className="message-rewind-preview" data-message-rewind-preview="true">
        <section className="message-rewind-preview__dialogue">
          <MessagesSquare aria-hidden="true" />
          <div><strong>{t(history ? "timeline.rewindDialogueOnly" : "timeline.rewindDialogueTitle")}</strong><p>{t(history ? "timeline.historyRewindBody" : "timeline.rewindDialogueBody")}</p></div>
        </section>
        {showFiles && <section className="message-rewind-preview__files">
          <FileDiff aria-hidden="true" />
          <div>
            <strong>{t("timeline.rewindFilesTitle")}</strong>
            {state.loadingFiles && <p><Spinner label={t("common.loading")} />{t("timeline.rewindFilesLoading")}</p>}
            {!state.loadingFiles && state.preview === undefined && state.filePreviewError === undefined && <p>{t("timeline.rewindNoFiles")}</p>}
            {state.filePreviewError !== undefined && <p className="message-rewind-preview__warning"><AlertTriangle aria-hidden="true" />{t("timeline.rewindFilesUnavailable")}</p>}
            {state.preview !== undefined && <>
              <p><Pill tone={state.preview.safety === "blocked" ? "danger" : "warning"}>{state.preview.safety}</Pill>{t("workspace.restoreCount", { count: state.preview.inversePaths.length })}</p>
              <RewindFilePaths preview={state.preview} t={t} />
              {expired && <p className="message-rewind-preview__warning">{t("timeline.rewindExpired")}</p>}
              {state.preview.conflicts.length > 0 && <p className="message-rewind-preview__warning"><AlertTriangle aria-hidden="true" />{t("workspace.conflicts")}: {state.preview.conflicts.join(", ")}</p>}
              {state.preview.gaps.length > 0 && <p className="message-rewind-preview__warning"><AlertTriangle aria-hidden="true" />{t("workspace.captureGaps")}: {state.preview.gaps.join(", ")}</p>}
            </>}
          </div>
        </section>}
        {combined && <section className="message-rewind-preview__files">
          <FileDiff aria-hidden="true" />
          <div>
            <strong>{t("timeline.rewindTailTitle")}</strong>
            <p>{t("workspace.restoreCount", { count: combined.inversePaths.length })}</p>
            <RewindFilePaths preview={combined} t={t} label={t("timeline.rewindTailTitle")} />
            {tailExpired && <p className="message-rewind-preview__warning">{t("timeline.rewindExpired")}</p>}
            {combined.safety === "blocked" && <p className="message-rewind-preview__warning"><AlertTriangle aria-hidden="true" />{t("timeline.rewindFilesUnavailable")} {[...combined.conflicts, ...combined.gaps].join(", ")}</p>}
          </div>
        </section>}
        <p className="message-rewind-preview__boundary"><AlertTriangle aria-hidden="true" />{t(state.checkOnly ? "timeline.historyRewindPending"
          : combined ? "timeline.rewindTailBoundary" : historyOnly ? "timeline.historyRewindBoundary" : "timeline.rewindAtomicBoundary")}</p>
        {operationError !== undefined && <p className="message-rewind-preview__error" role="alert">{operationError}</p>}
        <div className="modal__actions">
          <Button disabled={busy !== undefined} onClick={onClose}>{t("common.cancel")}</Button>
          {!historyOnly && state.preview !== undefined && <Button tone="danger" disabled={!filesExecutable || busy !== undefined} onClick={() => { void run("files", onFilesOnly); }}>{busy === "files" && <Spinner label={t("common.working")} />}{t("timeline.rewindFilesOnly")}</Button>}
          <Button tone={history && !state.checkOnly ? "danger" : "secondary"} disabled={busy !== undefined} onClick={() => { void run("dialogue", onDialogueOnly); }}>{busy === "dialogue" ? <Spinner label={t("common.working")} /> : <RotateCcw aria-hidden="true" />}{t(state.checkOnly ? "timeline.checkRewind" : "timeline.rewindDialogueOnly")}</Button>
          {combined && onDialogueAndFiles && <Button tone="danger" disabled={tailExpired || !canRestoreRewindFiles(combined) || busy !== undefined}
            onClick={() => { void run("combined", onDialogueAndFiles); }}>{busy === "combined" && <Spinner label={t("common.working")} />}{t("timeline.rewindTogether")}</Button>}
        </div>
      </div>
    </Modal>
  );
}
