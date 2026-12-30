import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { AlertTriangle, ArrowLeft, Check, GitBranch, Search, Sparkles, Trash2 } from "lucide-react";
import type { AppController } from "../controller.js";
import type {
  LinkedWorktreeSummaryView,
  MainCheckoutStatusView,
  TargetBranchCheckoutStrategyView,
  TargetWorktreeProbeView,
  TargetWorktreeWorkspaceSummaryView,
  WorktreeAutoCleanupDays,
  WorktreeAutoCleanupPolicyView,
  WorktreeCleanupOverviewView,
  WorktreeSourceView
} from "../model.js";
import type { Translator } from "./types.js";
import { Button, CheckboxControl, Spinner, cx } from "./ui.js";
import { WorktreeBranchSync } from "./WorktreeBranchSync.js";
import {
  WORKTREE_CLEANUP_BATCH_LIMIT,
  WorktreeAutoCleanupControls,
  chunkCleanupIds,
  formatEstimatedWorktreeBytes
} from "./WorktreeRecycleSettings.js";

export type NewTaskWorktreeMode = "main" | "existing" | "new" | "oneoff";

export function resolveNewTaskWorktreeMode(input: {
  readonly projectWorktreeEnabled: boolean;
  readonly wtExistingWorktree?: LinkedWorktreeSummaryView;
  readonly wtOneOff: boolean;
  readonly wtUseMainOnce: boolean;
}): NewTaskWorktreeMode {
  if (input.wtExistingWorktree !== undefined) return "existing";
  if (input.wtOneOff) return "oneoff";
  if (input.wtUseMainOnce) return "main";
  return input.projectWorktreeEnabled ? "new" : "main";
}

export type PlannedBranchSelection =
  | { readonly kind: "select-isolated-source"; readonly sourceRef: string }
  | { readonly kind: "enter-existing-worktree"; readonly worktree: LinkedWorktreeSummaryView }
  | { readonly kind: "prompt-running-worktree"; readonly worktree: LinkedWorktreeSummaryView; readonly sourceRef: string }
  | { readonly kind: "stay-on-main"; readonly branch: string; readonly sourceRef: string }
  | { readonly kind: "oneoff-remote"; readonly sourceRef: string }
  | { readonly kind: "prompt-busy-main-checkout"; readonly branch: string; readonly sourceRef: string }
  | {
      readonly kind: "prompt-dirty-main-checkout";
      readonly branch: string;
      readonly sourceRef: string;
      readonly dirtyFiles: number;
    }
  | { readonly kind: "checkout-main-clean"; readonly branch: string; readonly sourceRef: string };

export function planBranchSelection(input: {
  readonly source: WorktreeSourceView;
  readonly projectWorktreeEnabled: boolean;
  readonly wtOneOff: boolean;
  readonly wtUseMainOnce: boolean;
  readonly mainCheckout?: MainCheckoutStatusView;
  readonly linkedWorktrees: readonly LinkedWorktreeSummaryView[];
}): PlannedBranchSelection {
  const isolating = (input.projectWorktreeEnabled && !input.wtUseMainOnce) || input.wtOneOff;
  if (isolating) {
    return { kind: "select-isolated-source", sourceRef: input.source.ref };
  }

  if (!input.source.remote) {
    const occupied = input.linkedWorktrees.find((wt) => wt.branch === input.source.name);
    if (occupied !== undefined) {
      if (occupied.sessions.some((session) => session.running)) {
        return { kind: "prompt-running-worktree", worktree: occupied, sourceRef: input.source.ref };
      }
      return { kind: "enter-existing-worktree", worktree: occupied };
    }
    if (input.mainCheckout?.branch === input.source.name) {
      return { kind: "stay-on-main", branch: input.source.name, sourceRef: input.source.ref };
    }
  } else {
    return { kind: "oneoff-remote", sourceRef: input.source.ref };
  }

  const main = input.mainCheckout;
  if (
    main === undefined
    || main.busy
    || main.conflicts > 0
    || main.gitOperation !== ""
    || main.sessions.some((session) => session.running)
  ) {
    return { kind: "prompt-busy-main-checkout", branch: input.source.name, sourceRef: input.source.ref };
  }
  if (main.dirtyFiles > 0) {
    return {
      kind: "prompt-dirty-main-checkout",
      branch: input.source.name,
      sourceRef: input.source.ref,
      dirtyFiles: main.dirtyFiles
    };
  }
  return { kind: "checkout-main-clean", branch: input.source.name, sourceRef: input.source.ref };
}

const cleanupScopes = ["merged", "worktrees", "unpushed"] as const;
type CleanupScope = typeof cleanupScopes[number];

function buildWorktreeAiCleanupPrompt(input: {
  readonly repositoryPath: string;
  readonly protectedWorktreePaths: readonly string[];
  readonly scopes: Readonly<Record<CleanupScope, boolean>>;
  readonly t: Translator;
}): string {
  const { t, scopes, repositoryPath, protectedWorktreePaths } = input;
  return [
    t("worktreeBar.reviewIntro", { path: repositoryPath }),
    ...cleanupScopes.filter(scope => scopes[scope]).map(scope => `- ${t(`worktreeBar.reviewFocus.${scope}`)}`),
    t("worktreeBar.reviewProtect"),
    ...(protectedWorktreePaths.length ? [t("worktreeBar.reviewPaths"), ...protectedWorktreePaths.map(path => `- ${path}`)] : []),
    t("worktreeBar.reviewReport")
  ].join("\n");
}

interface CheckoutUndoReceipt {
  readonly previousBranch: string;
  readonly stashCommit: string;
}

export interface NewTaskBranchPopoverProps {
  readonly controller: AppController;
  readonly targetId: string;
  readonly ownerKey: string;
  readonly mode: NewTaskWorktreeMode;
  readonly probe?: TargetWorktreeProbeView;
  readonly sources: readonly WorktreeSourceView[];
  readonly summary?: TargetWorktreeWorkspaceSummaryView;
  readonly projectWorktreeEnabled: boolean;
  readonly checkoutControls?: ReactNode;
  readonly wtExistingWorktree?: LinkedWorktreeSummaryView;
  readonly wtOneOff: boolean;
  readonly wtUseMainOnce: boolean;
  readonly worktreeSourceRef?: string;
  readonly refreshWorktreeRemote: boolean;
  readonly clutterSnoozed: boolean;
  readonly disabled: boolean;
  readonly isolationDisabled: boolean;
  readonly t: Translator;
  readonly onClose: () => void;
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

const DEFAULT_POLICY: WorktreeAutoCleanupPolicyView = {
  enabled: false,
  idleDays: 14,
  deleteMergedBranches: true,
  customized: false
};

export function NewTaskBranchPopover({
  controller,
  targetId,
  ownerKey,
  mode,
  probe,
  sources,
  summary,
  projectWorktreeEnabled,
  checkoutControls,
  wtExistingWorktree,
  wtOneOff,
  wtUseMainOnce,
  worktreeSourceRef,
  refreshWorktreeRemote,
  clutterSnoozed,
  disabled,
  isolationDisabled,
  t,
  onClose,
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
}: NewTaskBranchPopoverProps): JSX.Element {
  const [query, setQuery] = useState("");
  const [subpane, setSubpane] = useState<"branches" | "cleanup">("branches");
  const [runningPrompt, setRunningPrompt] = useState<{
    readonly worktree: LinkedWorktreeSummaryView;
    readonly sourceRef?: string;
  }>();
  const [checkoutPrompt, setCheckoutPrompt] = useState<
    | { readonly kind: "busy"; readonly branch: string; readonly sourceRef: string }
    | { readonly kind: "dirty"; readonly branch: string; readonly sourceRef: string; readonly dirtyFiles: number }
  >();
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string>();
  const [undoReceipt, setUndoReceipt] = useState<CheckoutUndoReceipt>();

  const [cleanupOverview, setCleanupOverview] = useState<WorktreeCleanupOverviewView>();
  const [cleanupPolicy, setCleanupPolicy] = useState<WorktreeAutoCleanupPolicyView>(
    () => summary?.policy ?? DEFAULT_POLICY
  );
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [scopes, setScopes] = useState<Record<CleanupScope, boolean>>({ merged: true, worktrees: true, unpushed: false });
  const [cleanupError, setCleanupError] = useState<string>();
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (summary?.policy !== undefined) {
      setCleanupPolicy(summary.policy);
    }
  }, [summary?.policy]);

  useEffect(() => {
    if (subpane === "branches") {
      searchInputRef.current?.focus();
    }
  }, [subpane]);

  useEffect(() => {
    if (subpane !== "cleanup" || typeof controller.listWorktreeCleanupOverview !== "function") return;
    const abort = new AbortController();
    setCleanupBusy(true);
    setCleanupError(undefined);
    void controller.listWorktreeCleanupOverview([targetId], abort.signal)
      .then((result) => {
        if (abort.signal.aborted) return;
        setCleanupOverview(result);
        setCleanupPolicy(result.policy);
      })
      .catch((cause: unknown) => {
        if (abort.signal.aborted) return;
        setCleanupError(cause instanceof Error ? cause.message : t("worktreeRecycle.loadFailed"));
      })
      .finally(() => {
        if (!abort.signal.aborted) setCleanupBusy(false);
      });
    return () => abort.abort();
  }, [controller, subpane, t, targetId]);

  const linkedWorktrees = summary?.linkedWorktrees ?? [];
  const selectedSource = useMemo(
    () => sources.find((candidate) => candidate.ref === worktreeSourceRef)
      ?? sources.find((candidate) => candidate.current)
      ?? sources[0],
    [sources, worktreeSourceRef]
  );

  const dirtyLinkedSourceWorktree = useMemo(() => {
    if (mode !== "new" && mode !== "oneoff") return undefined;
    const branchName = selectedSource?.name;
    if (!branchName || selectedSource?.remote) return undefined;
    return linkedWorktrees.find((wt) => wt.branch === branchName && wt.dirtyFiles > 0);
  }, [linkedWorktrees, mode, selectedSource]);

  const normalizedQuery = query.trim().toLowerCase();
  const filteredWorktrees = useMemo(() => {
    if (normalizedQuery === "") return linkedWorktrees;
    return linkedWorktrees.filter((wt) =>
      wt.branch.toLowerCase().includes(normalizedQuery)
      || wt.name.toLowerCase().includes(normalizedQuery)
      || wt.pathDisplay.toLowerCase().includes(normalizedQuery)
    );
  }, [linkedWorktrees, normalizedQuery]);

  const filteredSources = useMemo(() => {
    if (normalizedQuery === "") return sources;
    return sources.filter((source) =>
      source.name.toLowerCase().includes(normalizedQuery)
      || source.ref.toLowerCase().includes(normalizedQuery)
    );
  }, [normalizedQuery, sources]);

  const occupiedBranches = useMemo(() => {
    const map = new Map<string, LinkedWorktreeSummaryView>();
    for (const wt of linkedWorktrees) {
      if (wt.branch !== "") map.set(wt.branch, wt);
    }
    return map;
  }, [linkedWorktrees]);

  const runCheckout = async (branch: string, strategy: TargetBranchCheckoutStrategyView, fallbackSourceRef: string): Promise<void> => {
    if (checkoutBusy || typeof controller.checkoutTargetBranch !== "function") return;
    setCheckoutBusy(true);
    setCheckoutError(undefined);
    try {
      const result = await controller.checkoutTargetBranch(targetId, branch, strategy);
      if (!result.ok) {
        if ((result.conflictCode === "DIRTY_TREE" || result.conflictCode === "dirty") && strategy === "clean") {
          setCheckoutPrompt({
            kind: "dirty",
            branch,
            sourceRef: fallbackSourceRef,
            dirtyFiles: Math.max(1, result.status?.dirtyFiles ?? 1)
          });
        } else {
          setCheckoutError(result.message || t("worktreeBar.checkoutFailed"));
        }
        return;
      }
      setCheckoutPrompt(undefined);
      onSelectExistingWorktree(undefined);
      onSetOneOff(false);
      onSelectSourceRef(fallbackSourceRef);
      if (result.previousBranch && result.previousBranch !== branch) {
        setUndoReceipt({ previousBranch: result.previousBranch, stashCommit: result.stashCommit });
      }
      onRefreshWorkspaceSummary();
    } catch (cause) {
      setCheckoutError(cause instanceof Error ? cause.message : t("worktreeBar.checkoutFailed"));
    } finally {
      setCheckoutBusy(false);
    }
  };

  const handleUndoCheckout = async (): Promise<void> => {
    if (undoReceipt === undefined || checkoutBusy || typeof controller.undoTargetBranchCheckout !== "function") return;
    setCheckoutBusy(true);
    setCheckoutError(undefined);
    try {
      const result = await controller.undoTargetBranchCheckout(
        targetId,
        undoReceipt.previousBranch,
        undoReceipt.stashCommit
      );
      if (!result.ok) {
        setCheckoutError(result.message || t("worktreeBar.undoCheckoutFailed"));
        return;
      }
      const previousRef = sources.find((candidate) => !candidate.remote && candidate.name === undoReceipt.previousBranch)?.ref;
      if (previousRef !== undefined) onSelectSourceRef(previousRef);
      setUndoReceipt(undefined);
      onRefreshWorkspaceSummary();
    } catch (cause) {
      setCheckoutError(cause instanceof Error ? cause.message : t("worktreeBar.undoCheckoutFailed"));
    } finally {
      setCheckoutBusy(false);
    }
  };

  const handleSelectSource = (source: WorktreeSourceView): void => {
    setCheckoutError(undefined);
    setRunningPrompt(undefined);
    setCheckoutPrompt(undefined);
    const plan = planBranchSelection({
      source,
      projectWorktreeEnabled,
      wtOneOff,
      wtUseMainOnce,
      mainCheckout: summary?.mainCheckout,
      linkedWorktrees
    });
    switch (plan.kind) {
      case "select-isolated-source":
        onSelectExistingWorktree(undefined);
        onSelectSourceRef(plan.sourceRef);
        onClose();
        return;
      case "enter-existing-worktree":
        onSetOneOff(false);
        onSelectExistingWorktree(plan.worktree);
        onClose();
        return;
      case "prompt-running-worktree":
        setRunningPrompt({ worktree: plan.worktree, sourceRef: plan.sourceRef });
        return;
      case "stay-on-main":
        onSelectExistingWorktree(undefined);
        onSetOneOff(false);
        onSelectSourceRef(plan.sourceRef);
        onClose();
        return;
      case "oneoff-remote":
        onSelectExistingWorktree(undefined);
        onSetUseMainOnce(false);
        onSetOneOff(true);
        onSelectSourceRef(plan.sourceRef);
        onClose();
        return;
      case "prompt-busy-main-checkout":
        setCheckoutPrompt({ kind: "busy", branch: plan.branch, sourceRef: plan.sourceRef });
        return;
      case "prompt-dirty-main-checkout":
        setCheckoutPrompt({
          kind: "dirty",
          branch: plan.branch,
          sourceRef: plan.sourceRef,
          dirtyFiles: plan.dirtyFiles
        });
        return;
      case "checkout-main-clean":
        void runCheckout(plan.branch, "clean", plan.sourceRef);
        return;
    }
  };

  const handleSelectLinkedWorktree = (worktree: LinkedWorktreeSummaryView): void => {
    setCheckoutError(undefined);
    setCheckoutPrompt(undefined);
    const matchingSource = sources.find((candidate) => !candidate.remote && candidate.name === worktree.branch);
    if (worktree.sessions.some((session) => session.running)) {
      setRunningPrompt({ worktree, sourceRef: matchingSource?.ref });
      return;
    }
    onSetOneOff(false);
    onSelectExistingWorktree(worktree);
    onClose();
  };

  const repoSafeCleanupIds = useMemo(
    () => (cleanupOverview?.repos ?? [])
      .flatMap((repo) => repo.candidates)
      .filter((candidate) => candidate.category === "safe")
      .map((candidate) => candidate.cleanupId),
    [cleanupOverview]
  );

  const patchInlineCleanupPolicy = async (patch: {
    readonly enabled?: boolean;
    readonly idleDays?: WorktreeAutoCleanupDays;
    readonly deleteMergedBranches?: boolean;
  }): Promise<void> => {
    if (cleanupBusy || typeof controller.setWorktreeAutoCleanupPolicy !== "function") return;
    const previous = cleanupPolicy;
    setCleanupPolicy({
      ...previous,
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.idleDays === undefined ? {} : { idleDays: patch.idleDays }),
      ...(patch.deleteMergedBranches === undefined ? {} : { deleteMergedBranches: patch.deleteMergedBranches }),
      customized: true
    });
    setCleanupBusy(true);
    setCleanupError(undefined);
    try {
      const saved = await controller.setWorktreeAutoCleanupPolicy(patch);
      setCleanupPolicy(saved);
      if (typeof controller.listWorktreeCleanupOverview === "function") {
        const nextOverview = await controller.listWorktreeCleanupOverview([targetId]);
        setCleanupOverview(nextOverview);
      }
      onRefreshWorkspaceSummary();
    } catch (cause) {
      setCleanupPolicy(previous);
      setCleanupError(cause instanceof Error ? cause.message : t("worktreeRecycle.actionFailed"));
    } finally {
      setCleanupBusy(false);
    }
  };

  const cleanRepoSafe = async (): Promise<void> => {
    if (cleanupBusy || repoSafeCleanupIds.length === 0 || typeof controller.cleanupIdleWorktrees !== "function") return;
    setCleanupBusy(true);
    setCleanupError(undefined);
    try {
      for (const chunk of chunkCleanupIds(repoSafeCleanupIds, WORKTREE_CLEANUP_BATCH_LIMIT)) {
        await controller.cleanupIdleWorktrees({
          cleanupIds: chunk,
          allowUnpushed: false,
          deleteMergedBranches: cleanupPolicy.deleteMergedBranches
        });
      }
      if (typeof controller.listWorktreeCleanupOverview === "function") {
        const nextOverview = await controller.listWorktreeCleanupOverview([targetId]);
        setCleanupOverview(nextOverview);
      }
      onRefreshWorkspaceSummary();
    } catch (cause) {
      setCleanupError(cause instanceof Error ? cause.message : t("worktreeRecycle.actionFailed"));
    } finally {
      setCleanupBusy(false);
    }
  };

  const clutter = summary?.clutter;

  if (subpane === "cleanup") {
    const repositoryPath = summary?.targetId === targetId ? summary.repositoryRoot : undefined;
    const selectedCount = cleanupScopes.filter(scope => scopes[scope]).length;
    return (
      <div className="new-task-branch-popover" role="dialog" aria-label={t("worktreeBar.manageWorktrees")}>
        <div className="new-task-branch-popover__subpane-header">
          <button
            type="button"
            className="new-task-branch-popover__back"
            onClick={() => setSubpane("branches")}
          >
            <ArrowLeft aria-hidden="true" />
            <span>{t("common.back")}</span>
          </button>
          <strong>{t("worktreeBar.manageWorktrees")}</strong>
        </div>

        <WorktreeAutoCleanupControls
          policy={cleanupPolicy}
          disabled={disabled || cleanupBusy}
          t={t}
          onPatchPolicy={(patch) => { void patchInlineCleanupPolicy(patch); }}
        />

        <div className="new-task-branch-popover__cleanup-summary">
          {cleanupBusy && cleanupOverview === undefined ? (
            <p className="muted"><Spinner />{t("common.loading")}</p>
          ) : (
            <>
              <div className="new-task-branch-popover__cleanup-stats">
                <span>
                  {t("worktreeCleanup.summarySafe", {
                    count: repoSafeCleanupIds.length,
                    size: formatEstimatedWorktreeBytes(
                      cleanupOverview?.totalReclaimableBytes ?? clutter?.estimatedIdleBytes ?? 0,
                      cleanupOverview?.totalReclaimableApproximate ?? clutter?.estimatedIdleApproximate ?? false
                    )
                  })}
                </span>
                {clutter !== undefined && (
                  <span>
                    {t("worktreeBar.clutterCounts", {
                      branches: clutter.localBranchCount,
                      worktrees: clutter.worktreeCount
                    })}
                  </span>
                )}
              </div>
              <div className="new-task-branch-popover__cleanup-actions">
                <Button
                  tone={repoSafeCleanupIds.length > 0 ? "primary" : "secondary"}
                  disabled={disabled || cleanupBusy || repoSafeCleanupIds.length === 0}
                  onClick={() => { void cleanRepoSafe(); }}
                >
                  <Trash2 aria-hidden="true" />
                  <span>{t("worktreeCleanup.cleanAllSafe", { count: repoSafeCleanupIds.length })}</span>
                </Button>
              </div>
              <fieldset className="new-task-branch-popover__review">
                <legend>{t("worktreeBar.reviewScope")}</legend>
                {cleanupScopes.map(scope => <label key={scope} className="new-task-branch-popover__refresh-row">
                  <CheckboxControl
                    checked={scopes[scope]}
                    disabled={disabled || cleanupBusy || !onPrepareDraft || !repositoryPath || (selectedCount === 1 && scopes[scope])}
                    onChange={() => setScopes(current => ({ ...current, [scope]: !current[scope] }))}
                  />
                  <span>{t(`worktreeBar.reviewScope.${scope}`)}</span>
                </label>)}
                <Button
                  tone="ghost"
                  disabled={disabled || cleanupBusy || !onPrepareDraft || !repositoryPath}
                  onClick={() => {
                    if (!repositoryPath || !onPrepareDraft) return;
                    const prompt = buildWorktreeAiCleanupPrompt({
                      repositoryPath,
                      protectedWorktreePaths: clutter?.protectedWorktreePaths ?? [],
                      scopes, t
                    });
                    onPrepareDraft(prompt, "cleanup");
                    onClose();
                  }}
                >
                  <Sparkles aria-hidden="true" />
                  <span>{t("worktreeBar.askAiToClean")}</span>
                </Button>
              </fieldset>
            </>
          )}
          {cleanupError !== undefined && (
            <p className="inline-error" role="alert">{cleanupError}</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="new-task-branch-popover" role="dialog" aria-label={t("worktreeBar.popoverLabel")}>
      {wtOneOff ? (
        <div className="new-task-branch-popover__banner new-task-branch-popover__banner--oneoff">
          <span>{t("worktreeBar.oneOffBanner")}</span>
          <div className="new-task-branch-popover__banner-actions">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                onSetOneOff(false);
                onSetUseMainOnce(false);
                onSetProjectWorktreeEnabled(true);
              }}
            >
              {t("worktreeBar.setAsDefault")}
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSetOneOff(false)}
            >
              {t("common.cancel")}
            </button>
          </div>
        </div>
      ) : wtUseMainOnce && projectWorktreeEnabled ? (
        <div className="new-task-branch-popover__banner new-task-branch-popover__banner--main-once">
          <span>{t("worktreeBar.mainOnceBanner")}</span>
          <div className="new-task-branch-popover__banner-actions">
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSetUseMainOnce(false)}
            >
              {t("worktreeBar.useNewWorktree")}
            </button>
          </div>
        </div>
      ) : (
        <label className="new-task-branch-popover__switch-row">
          <span className="new-task-branch-popover__switch-copy">
            <strong>{t("worktreeBar.isolateToggle")}</strong>
            <small>{t("worktreeBar.isolateToggleHint")}</small>
          </span>
          <CheckboxControl
            aria-label={t("worktreeBar.isolateToggle")}
            checked={projectWorktreeEnabled && !wtUseMainOnce}
            disabled={isolationDisabled}
            onChange={(event) => {
              onSelectExistingWorktree(undefined);
              onSetOneOff(false);
              onSetUseMainOnce(false);
              onSetProjectWorktreeEnabled(event.target.checked);
            }}
          />
        </label>
      )}

      {!wtOneOff && !wtUseMainOnce && !wtExistingWorktree && checkoutControls}

      {dirtyLinkedSourceWorktree !== undefined && (
        <div
          className="new-task-branch-popover__dirty-warning"
          data-testid="dirty-source-worktree-banner"
          role="status"
        >
          <AlertTriangle aria-hidden="true" />
          <div className="new-task-branch-popover__dirty-copy">
            <p>
              {t("worktreeBar.dirtySourceWarning", {
                branch: dirtyLinkedSourceWorktree.branch,
                count: dirtyLinkedSourceWorktree.dirtyFiles
              })}
            </p>
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                onSetOneOff(false);
                onSelectExistingWorktree(dirtyLinkedSourceWorktree);
                onClose();
              }}
            >
              {t("worktreeBar.enterExistingWorktree")}
            </button>
          </div>
        </div>
      )}

      {undoReceipt !== undefined && (
        <div className="new-task-branch-popover__undo" role="status">
          <span>
            {t("worktreeBar.switchedFromBranch", { branch: undoReceipt.previousBranch })}
          </span>
          <button
            type="button"
            disabled={disabled || checkoutBusy}
            onClick={() => { void handleUndoCheckout(); }}
          >
            {t("worktreeBar.undoSwitch")}
          </button>
        </div>
      )}

      {runningPrompt !== undefined && (
        <div className="new-task-branch-popover__prompt" role="alertdialog" aria-label={t("worktreeBar.runningWorktreeTitle")}>
          <p>
            {t("worktreeBar.runningWorktreePrompt", {
              branch: runningPrompt.worktree.branch || runningPrompt.worktree.name
            })}
          </p>
          <div className="new-task-branch-popover__prompt-actions">
            <Button
              tone="primary"
              disabled={disabled}
              onClick={() => {
                onSelectExistingWorktree(undefined);
                onSetUseMainOnce(false);
                onSetOneOff(true);
                if (runningPrompt.sourceRef !== undefined) {
                  onSelectSourceRef(runningPrompt.sourceRef);
                }
                setRunningPrompt(undefined);
                onClose();
              }}
            >
              {t("worktreeBar.newCopyForTask")}
            </Button>
            <Button
              tone="secondary"
              disabled={disabled}
              onClick={() => {
                onSetOneOff(false);
                onSelectExistingWorktree(runningPrompt.worktree);
                setRunningPrompt(undefined);
                onClose();
              }}
            >
              {t("worktreeBar.enterAnyway")}
            </Button>
          </div>
        </div>
      )}

      {checkoutPrompt?.kind === "busy" && (
        <div className="new-task-branch-popover__prompt" role="alertdialog" aria-label={t("worktreeBar.busyMainCheckoutTitle")}>
          <p>{t("worktreeBar.busyMainCheckoutPrompt", { branch: checkoutPrompt.branch })}</p>
          <div className="new-task-branch-popover__prompt-actions">
            <Button
              tone="primary"
              disabled={disabled}
              onClick={() => {
                onSelectExistingWorktree(undefined);
                onSetUseMainOnce(false);
                onSetOneOff(true);
                onSelectSourceRef(checkoutPrompt.sourceRef);
                setCheckoutPrompt(undefined);
                onClose();
              }}
            >
              {t("worktreeBar.isolateThisTaskOnly")}
            </Button>
            <Button tone="ghost" onClick={() => setCheckoutPrompt(undefined)}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      )}

      {checkoutPrompt?.kind === "dirty" && (
        <div className="new-task-branch-popover__prompt" role="alertdialog" aria-label={t("worktreeBar.dirtyMainCheckoutTitle")}>
          <p>
            {t("worktreeBar.dirtyMainCheckoutPrompt", {
              branch: checkoutPrompt.branch,
              count: checkoutPrompt.dirtyFiles
            })}
          </p>
          <div className="new-task-branch-popover__prompt-actions">
            <Button
              tone="primary"
              disabled={disabled || checkoutBusy}
              onClick={() => { void runCheckout(checkoutPrompt.branch, "stash", checkoutPrompt.sourceRef); }}
            >
              {t("worktreeBar.stashAndSwitch")}
            </Button>
            <Button
              tone="secondary"
              disabled={disabled || checkoutBusy}
              onClick={() => { void runCheckout(checkoutPrompt.branch, "carry", checkoutPrompt.sourceRef); }}
            >
              {t("worktreeBar.carryAndSwitch")}
            </Button>
            <Button
              tone="ghost"
              disabled={disabled || checkoutBusy}
              onClick={() => {
                onSelectExistingWorktree(undefined);
                onSetUseMainOnce(false);
                onSetOneOff(true);
                onSelectSourceRef(checkoutPrompt.sourceRef);
                setCheckoutPrompt(undefined);
                onClose();
              }}
            >
              {t("worktreeBar.isolateThisTaskOnly")}
            </Button>
          </div>
        </div>
      )}

      {checkoutError !== undefined && (
        <p className="new-task-branch-popover__error inline-error" role="alert">{checkoutError}</p>
      )}

      {selectedSource !== undefined && typeof controller.getTargetWorktreeBranchStatus === "function" && (
        <div className="new-task-branch-popover__sync">
          <WorktreeBranchSync
            key={`${ownerKey}:${targetId}:${selectedSource.ref}`}
            api={controller}
            ownerKey={ownerKey}
            targetId={targetId}
            sourceRef={selectedSource.ref}
            disabled={disabled}
            t={t}
            onUpdated={onBranchUpdated}
            onResolveDivergence={onPrepareDraft && (prompt => {
              onPrepareDraft(prompt, "resolve");
              onClose();
            })}
          />
        </div>
      )}

      {(mode === "new" || mode === "oneoff") && probe?.canRefreshRemote && (
        <label className="new-task-branch-popover__refresh-row">
          <CheckboxControl
            checked={refreshWorktreeRemote}
            disabled={disabled}
            onChange={(event) => onSetRefreshRemote(event.target.checked)}
          />
          <span>{t("worktree.refreshRemote")}</span>
        </label>
      )}

      <div className="new-task-branch-popover__search">
        <Search aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          value={query}
          placeholder={t("worktreeBar.searchPlaceholder")}
          aria-label={t("worktreeBar.searchPlaceholder")}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      <div className="new-task-branch-popover__lists">
        {filteredWorktrees.length > 0 && (
          <div className="new-task-branch-popover__group">
            <div className="new-task-branch-popover__group-heading">{t("worktreeBar.linkedWorktreesHeading")}</div>
            <ul className="new-task-branch-popover__list" role="listbox" aria-label={t("worktreeBar.linkedWorktreesHeading")}>
              {filteredWorktrees.map((wt) => {
                const selected = wtExistingWorktree?.worktreeKey === wt.worktreeKey;
                const running = wt.sessions.some((session) => session.running);
                return (
                  <li key={wt.worktreeKey}>
                    <button
                      type="button"
                      className={cx("new-task-branch-popover__item", selected && "is-selected")}
                      disabled={disabled || checkoutBusy}
                      onClick={() => handleSelectLinkedWorktree(wt)}
                    >
                      <GitBranch aria-hidden="true" />
                      <span className="new-task-branch-popover__item-copy">
                        <strong>{wt.branch || wt.name}</strong>
                        <small>{wt.name}</small>
                      </span>
                      <span className="new-task-branch-popover__item-badges">
                        {wt.dirtyFiles > 0 && (
                          <span className="worktree-cleanup-badge worktree-cleanup-badge--warning">
                            {t("worktreeCleanup.badge.dirtyCount", { count: wt.dirtyFiles })}
                          </span>
                        )}
                        {running ? (
                          <span className="worktree-cleanup-badge worktree-cleanup-badge--info">
                            {t("worktreeBar.runningBadge")}
                          </span>
                        ) : wt.sessions.length > 0 ? (
                          <span className="worktree-cleanup-badge worktree-cleanup-badge--neutral">
                            {t("worktreeBar.activeBadge")}
                          </span>
                        ) : null}
                      </span>
                      {selected && <Check className="new-task-branch-popover__check" aria-hidden="true" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <div className="new-task-branch-popover__group">
          <div className="new-task-branch-popover__group-heading">{t("worktreeBar.branchesHeading")}</div>
          {filteredSources.length === 0 ? (
            <p className="new-task-branch-popover__empty muted">{t("worktreeBar.noMatchingBranches")}</p>
          ) : (
            <ul className="new-task-branch-popover__list" role="listbox" aria-label={t("worktreeBar.branchesHeading")}>
              {filteredSources.map((source) => {
                const occupied = !source.remote ? occupiedBranches.get(source.name) : undefined;
                const isSelected = mode === "existing"
                  ? false
                  : mode === "main"
                    ? !source.remote && (summary?.mainCheckout?.branch ?? probe?.currentBranch) === source.name
                    : selectedSource?.ref === source.ref;
                return (
                  <li key={`${source.ref}\u0000${source.commit}`}>
                    <button
                      type="button"
                      className={cx("new-task-branch-popover__item", isSelected && "is-selected")}
                      disabled={disabled || checkoutBusy}
                      onClick={() => handleSelectSource(source)}
                    >
                      <GitBranch aria-hidden="true" />
                      <span className="new-task-branch-popover__item-copy">
                        <strong>{source.name}</strong>
                        {source.current && <small>{t("worktree.current")}</small>}
                      </span>
                      <span className="new-task-branch-popover__item-badges">
                        {occupied !== undefined && (
                          <span className="worktree-cleanup-badge worktree-cleanup-badge--info">
                            {t("worktreeBar.inWorktreeBadge")}
                          </span>
                        )}
                      </span>
                      {isSelected && <Check className="new-task-branch-popover__check" aria-hidden="true" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      <div className="new-task-branch-popover__footer">
        <button
          type="button"
          className="new-task-branch-popover__manage-btn"
          disabled={disabled}
          onClick={() => setSubpane("cleanup")}
        >
          <span>{t("worktreeBar.manageWorktrees")}</span>
          {clutter !== undefined && clutter.tier !== "healthy" && (
            <span
              className={cx(
                "worktree-cleanup-badge",
                clutter.tier === "urgent" ? "worktree-cleanup-badge--warning" : "worktree-cleanup-badge--neutral"
              )}
            >
              {t("worktreeBar.idleCountBadge", { count: clutter.idleWorktreeCount })}
            </span>
          )}
        </button>
        {clutter?.tier === "urgent" && !clutterSnoozed && (
          <button
            type="button"
            className="new-task-branch-popover__snooze-btn"
            disabled={disabled}
            onClick={onSnoozeClutter}
          >
            {t("worktreeBar.snooze7d")}
          </button>
        )}
      </div>
    </div>
  );
}
