import { useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { ChevronDown, GitBranch, X } from "lucide-react";
import type { AppController } from "../controller.js";
import type {
  LinkedWorktreeSummaryView,
  ResolvedTargetLinkedWorktreeView,
  TargetWorktreeProbeView,
  TargetWorktreeWorkspaceSummaryView,
  WorktreeSourceView
} from "../model.js";
import type { Translator } from "./types.js";
import { cx } from "./ui.js";
import {
  NewTaskBranchPopover,
  resolveNewTaskWorktreeMode,
  type NewTaskWorktreeMode
} from "./NewTaskBranchPopover.js";

export { resolveNewTaskWorktreeMode, type NewTaskWorktreeMode };

export type DraftBranchCheckOutcome =
  | { readonly ok: true; readonly resolved: ResolvedTargetLinkedWorktreeView }
  | { readonly ok: false; readonly actualBranch: string; readonly errorMessage: string };

export async function checkDraftBranchBeforeStart(input: {
  readonly controller: Pick<AppController, "resolveTargetLinkedWorktree">;
  readonly targetId: string;
  readonly existingWorktree: LinkedWorktreeSummaryView;
  readonly signal?: AbortSignal;
  readonly t: Translator;
}): Promise<DraftBranchCheckOutcome> {
  const resolved = await input.controller.resolveTargetLinkedWorktree(
    input.targetId,
    input.existingWorktree.worktreeKey,
    input.signal
  );
  if (
    input.existingWorktree.branch !== ""
    && resolved.branch !== input.existingWorktree.branch
  ) {
    return {
      ok: false,
      actualBranch: resolved.branch,
      errorMessage: input.t("worktreeBar.branchDrifted", {
        expected: input.existingWorktree.branch,
        actual: resolved.branch || input.t("worktreeBar.detachedHead")
      })
    };
  }
  return { ok: true, resolved };
}

export interface NewTaskWorktreeBarProps {
  readonly controller: AppController;
  readonly targetId: string;
  readonly ownerKey: string;
  readonly probe?: TargetWorktreeProbeView;
  readonly sources: readonly WorktreeSourceView[];
  readonly summary?: TargetWorktreeWorkspaceSummaryView;
  readonly loading: boolean;
  readonly error?: string;
  readonly probeNeedsRetry: boolean;
  readonly eligibilityMessage?: string;
  readonly projectWorktreeEnabled: boolean;
  readonly checkoutControls?: ReactNode;
  readonly onDemand?: boolean;
  readonly wtExistingWorktree?: LinkedWorktreeSummaryView;
  readonly wtOneOff: boolean;
  readonly wtUseMainOnce: boolean;
  readonly worktreeSourceRef?: string;
  readonly refreshWorktreeRemote: boolean;
  readonly clutterSnoozed: boolean;
  readonly disabled: boolean;
  readonly t: Translator;
  readonly onRetryProbe: () => void;
  readonly onSetProjectWorktreeEnabled: (enabled: boolean) => void;
  readonly onSelectExistingWorktree: (worktree: LinkedWorktreeSummaryView | undefined) => void;
  readonly onSetOneOff: (enabled: boolean) => void;
  readonly onSetUseMainOnce: (enabled: boolean) => void;
  readonly onSelectSourceRef: (sourceRef: string | undefined) => void;
  readonly onSetRefreshRemote: (refresh: boolean) => void;
  readonly onRefreshWorkspaceSummary: () => void;
  readonly onBranchUpdated: (signal: AbortSignal) => Promise<void>;
  readonly onSnoozeClutter: () => void;
  readonly onPrepareDraft?: (prompt: string, action: "resolve" | "cleanup") => void;
}

export function NewTaskWorktreeBar({
  controller,
  targetId,
  ownerKey,
  probe,
  sources,
  summary,
  loading,
  error,
  probeNeedsRetry,
  eligibilityMessage,
  projectWorktreeEnabled,
  checkoutControls,
  onDemand,
  wtExistingWorktree,
  wtOneOff,
  wtUseMainOnce,
  worktreeSourceRef,
  refreshWorktreeRemote,
  clutterSnoozed,
  disabled,
  t,
  onRetryProbe,
  onSetProjectWorktreeEnabled,
  onSelectExistingWorktree,
  onSetOneOff,
  onSetUseMainOnce,
  onSelectSourceRef,
  onSetRefreshRemote,
  onRefreshWorkspaceSummary,
  onBranchUpdated,
  onSnoozeClutter,
  onPrepareDraft
}: NewTaskWorktreeBarProps): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOpen(false);
  }, [targetId, ownerKey]);

  useEffect(() => {
    if (!open) return;
    const ownerDoc = rootRef.current?.ownerDocument ?? document;
    const onPointerDown = (event: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node | null)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    ownerDoc.addEventListener("mousedown", onPointerDown);
    ownerDoc.addEventListener("keydown", onKeyDown, true);
    return () => {
      ownerDoc.removeEventListener("mousedown", onPointerDown);
      ownerDoc.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const mode = resolveNewTaskWorktreeMode({
    projectWorktreeEnabled,
    wtExistingWorktree,
    wtOneOff,
    wtUseMainOnce
  });

  const selectedSource = sources.find((candidate) => candidate.ref === worktreeSourceRef)
    ?? sources.find((candidate) => candidate.current)
    ?? sources[0];

  const branchLabel = mode === "existing"
    ? wtExistingWorktree?.branch || wtExistingWorktree?.name || t("worktree.defaultSource")
    : mode === "main"
      ? summary?.mainCheckout?.branch || probe?.currentBranch || selectedSource?.name || t("worktree.defaultSource")
      : selectedSource?.name || probe?.currentBranch || t("worktree.defaultSource");

  const modeBadgeLabel = mode === "existing"
    ? t("worktreeBar.modeExisting")
    : mode === "new"
      ? onDemand ? t("worktreeBar.onDemand") : t("worktreeBar.modeNew")
      : mode === "oneoff"
        ? t("worktreeBar.modeOneOff")
        : undefined;

  const showUrgentClutterDot = mode === "main"
    && summary?.clutter?.tier === "urgent"
    && !clutterSnoozed;

  const handleDismissMode = (): void => {
    if (disabled) return;
    if (mode === "existing") {
      onSelectExistingWorktree(undefined);
      if (projectWorktreeEnabled) onSetUseMainOnce(true);
      return;
    }
    if (mode === "oneoff") {
      onSetOneOff(false);
      return;
    }
    if (mode === "new") {
      onSetUseMainOnce(true);
    }
  };

  const eligible = probe?.eligibility === "eligible";
  const ready = eligible && !loading && error === undefined;
  const unavailable = !ready && !projectWorktreeEnabled && mode === "main";
  // An explicit opt-out can commit before the probe returns. Keep that open
  // dialog mounted, but never let a pending probe enable isolation again.
  if (unavailable && !probeNeedsRetry && error === undefined && !(open && loading)) return null;

  return (
    <div ref={rootRef} className="new-task-worktree-bar" data-worktree-mode={mode}>
      <div className="new-task-worktree-bar__row">
        <div className={cx("new-task-worktree-capsule", `new-task-worktree-capsule--${mode}`)}>
          <button
            type="button"
            className="new-task-worktree-capsule__trigger"
            aria-haspopup="dialog"
            aria-expanded={open}
            disabled={disabled || unavailable}
            onClick={() => setOpen((current) => !current)}
          >
            <GitBranch className="new-task-worktree-capsule__icon" aria-hidden="true" />
            <span className="new-task-worktree-capsule__branch">
              {loading && !probe ? t("worktree.checking") : branchLabel}
            </span>
            {showUrgentClutterDot && (
              <span
                className="new-task-worktree-capsule__clutter-dot"
                data-testid="worktree-clutter-dot"
                title={t("worktreeBar.urgentClutterTip")}
                aria-label={t("worktreeBar.urgentClutterTip")}
              />
            )}
            {modeBadgeLabel !== undefined && (
              <span className="new-task-worktree-capsule__mode">
                <span className={cx("new-task-worktree-capsule__lamp", `is-${mode}`)} aria-hidden="true" />
                <span>{modeBadgeLabel}</span>
              </span>
            )}
            <ChevronDown className={cx("new-task-worktree-capsule__chevron", open && "is-open")} aria-hidden="true" />
          </button>
          {mode !== "main" && (
            <button
              type="button"
              className="new-task-worktree-capsule__clear"
              aria-label={t("worktreeBar.returnToMain")}
              title={t("worktreeBar.returnToMain")}
              disabled={disabled}
              onClick={handleDismissMode}
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {error !== undefined && (
        <div className="new-task-worktree__recovery" role={mode !== "main" ? "alert" : "status"}>
          <p className={mode !== "main" ? "inline-error" : "muted"}>{error}</p>
          <button type="button" disabled={disabled || loading} onClick={onRetryProbe}>
            {t("worktree.retry")}
          </button>
        </div>
      )}
      {!loading && error === undefined && probe !== undefined && !eligible && eligibilityMessage !== undefined && (
        probeNeedsRetry ? (
          <div className="new-task-worktree__recovery" role={mode !== "main" ? "alert" : "status"}>
            <p className={mode !== "main" ? "inline-error" : "muted"}>{eligibilityMessage}</p>
            <button type="button" disabled={disabled} onClick={onRetryProbe}>
              {t("worktree.retry")}
            </button>
          </div>
        ) : (
          <p className="muted">{eligibilityMessage}</p>
        )
      )}

      {open && (
        <NewTaskBranchPopover
          key={JSON.stringify([ownerKey, targetId])}
          controller={controller}
          targetId={targetId}
          ownerKey={ownerKey}
          mode={mode}
          probe={probe}
          sources={sources}
          summary={summary}
          projectWorktreeEnabled={projectWorktreeEnabled}
          checkoutControls={checkoutControls}
          wtExistingWorktree={wtExistingWorktree}
          wtOneOff={wtOneOff}
          wtUseMainOnce={wtUseMainOnce}
          worktreeSourceRef={worktreeSourceRef}
          refreshWorktreeRemote={refreshWorktreeRemote}
          clutterSnoozed={clutterSnoozed}
          disabled={disabled || !ready}
          isolationDisabled={disabled || (!ready && !projectWorktreeEnabled)}
          t={t}
          onClose={() => setOpen(false)}
          onSetProjectWorktreeEnabled={onSetProjectWorktreeEnabled}
          onSelectExistingWorktree={onSelectExistingWorktree}
          onSetOneOff={onSetOneOff}
          onSetUseMainOnce={onSetUseMainOnce}
          onSelectSourceRef={onSelectSourceRef}
          onSetRefreshRemote={onSetRefreshRemote}
          onRefreshWorkspaceSummary={onRefreshWorkspaceSummary}
          onBranchUpdated={onBranchUpdated}
          onSnoozeClutter={onSnoozeClutter}
          onPrepareDraft={onPrepareDraft}
        />
      )}
    </div>
  );
}
