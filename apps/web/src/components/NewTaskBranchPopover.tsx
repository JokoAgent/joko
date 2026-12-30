import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { AlertTriangle, ArrowLeft, Check, GitBranch, Search, Sparkles } from "lucide-react";
import type { CheckoutChoice, CheckoutReceipt, CheckoutReview, ProjectCheckout } from "@joko/connection-transport";
import type { AppController } from "../controller.js";
import type {
  LinkedWorktreeSummaryView,
  MainCheckoutStatusView,
  TargetWorktreeProbeView,
  TargetWorktreeWorkspaceSummaryView,
  WorktreeSourceView
} from "../model.js";
import type { Translator } from "./types.js";
import { Button, CheckboxControl, SegmentedControl, cx } from "./ui.js";
import { WorktreeBranchSync } from "./WorktreeBranchSync.js";
import { ProjectWorktreeCleanup } from "./ProjectWorktreeCleanup.js";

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
  } else if (!input.source.ref.startsWith("refs/remotes/origin/")) {
    return { kind: "oneoff-remote", sourceRef: input.source.ref };
  }

  const branch = input.source.remote ? input.source.ref.slice("refs/remotes/origin/".length) : input.source.name;
  const main = input.mainCheckout;
  if (
    main === undefined
    || main.busy
    || main.conflicts > 0
    || main.gitOperation !== ""
    || main.sessions.some((session) => session.running)
  ) {
    return { kind: "prompt-busy-main-checkout", branch, sourceRef: input.source.ref };
  }
  if (main.dirtyFiles > 0) {
    return {
      kind: "prompt-dirty-main-checkout",
      branch,
      sourceRef: input.source.ref,
      dirtyFiles: main.dirtyFiles
    };
  }
  return { kind: "checkout-main-clean", branch, sourceRef: input.source.ref };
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
    | { readonly kind: "dirty"; readonly branch: string; readonly sourceRef: string; readonly review: CheckoutReview }
  >();
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string>();
  const [checkoutReceipt, setCheckoutReceipt] = useState<Extract<CheckoutReceipt, { state: "complete" }>>();

  const [cleanupMode, setCleanupMode] = useState<"direct" | "review">("review");
  const [scopes, setScopes] = useState<Record<CleanupScope, boolean>>({ merged: true, worktrees: true, unpushed: false });
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (subpane === "branches") {
      searchInputRef.current?.focus();
    }
  }, [subpane]);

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

  const checkoutFlight = useRef(false);
  const checkoutLife = useRef<AbortController | undefined>(undefined);
  const [unconfirmed, setUnconfirmed] = useState<CheckoutReceipt>();
  const [currentReview, setCurrentReview] = useState<CheckoutReview>();
  const perform = async (action: (api: ProjectCheckout, signal: AbortSignal) => Promise<void>) => {
    const signal = checkoutLife.current?.signal;
    if (!signal || signal.aborted || checkoutFlight.current) return;
    checkoutFlight.current = true;
    setCheckoutBusy(true);
    setCheckoutError(undefined);
    try { await action(controller.projectCheckout(targetId), signal); }
    catch (error) {
      if (!signal.aborted) {
        setCheckoutPrompt(undefined);
        setCheckoutError(error instanceof Error ? error.message : t("worktreeBar.checkoutFailed"));
      }
    } finally {
      if (!signal.aborted) { checkoutFlight.current = false; setCheckoutBusy(false); }
    }
  };
  const failureMessage = (code: string) => {
    if (code === "DIVERGED") return t("worktree.branch.diverged");
    if (code === "FETCH_FAILED") return t("worktreeBar.fetchFailed");
    return t("worktreeBar.checkoutFailed");
  };
  const adoptCheckout = (review: CheckoutReview) => {
    onSelectExistingWorktree(undefined);
    onSetOneOff(false);
    const branch = review.status.branch;
    onSelectSourceRef(branch ? "refs/heads/" + branch : undefined);
  };
  const recover = () => perform(async (api, signal) => {
    const result = await api.resume(signal);
    if (signal.aborted) return;
    setCurrentReview(undefined);
    setUnconfirmed(result && result.state !== "complete" ? result : undefined);
    const fresh = await api.review("", signal);
    if (signal.aborted) return;
    setCurrentReview(fresh);
    setCheckoutReceipt(result?.state === "complete" && result.ok && result.previousBranch && fresh.revision === result.review.revision
      ? result : undefined);
    if (result?.state === "complete") {
      if (!result.ok) setCheckoutError(failureMessage(result.conflictCode));
      // A receipt persists across visits. Reconcile a lost reply or stale
      // branch with the live checkout, never replay the recorded change.
      if ((result.ok || result.undoApplied) &&
          (unconfirmed || fresh.status.branch !== (summary?.mainCheckout?.branch ?? probe?.currentBranch))) {
        adoptCheckout(fresh);
      }
    }
    await onBranchUpdated(signal);
  });
  useEffect(() => {
    const abort = new AbortController();
    checkoutLife.current = abort;
    checkoutFlight.current = false;
    setCheckoutPrompt(undefined);
    setCheckoutBusy(false);
    setCurrentReview(undefined);
    setCheckoutReceipt(undefined);
    setUnconfirmed(undefined);
    if (mode === "main") void recover();
    return () => abort.abort();
  }, [ownerKey, targetId, mode]);

  const apply = async (api: ProjectCheckout, signal: AbortSignal, review: CheckoutReview, choice: CheckoutChoice) => {
    const result = await api.apply(review, choice, signal);
    if (signal.aborted) return;
    setCheckoutPrompt(undefined);
    setCheckoutReceipt(undefined);
    setCurrentReview(undefined);
    setUnconfirmed(result.state !== "complete" ? result : undefined);
    if (result.state !== "complete") return;
    setCurrentReview(result.review);
    if (!result.ok) setCheckoutError(choice.kind === "undo" ? t("worktreeBar.undoCheckoutFailed") : failureMessage(result.conflictCode));
    if (result.ok || result.undoApplied) {
      adoptCheckout(result.review);
      if (result.previousBranch) setCheckoutReceipt(result);
    }
    onRefreshWorkspaceSummary();
    await onBranchUpdated(signal);
  };
  const pick = (branch: string, sourceRef: string) => perform(async (api, signal) => {
    const review = await api.review(sourceRef, signal);
    if (signal.aborted) return;
    if (review.blocked === "BUSY" || review.blocked === "GIT_OPERATION") {
      setCheckoutPrompt({ kind: "busy", branch, sourceRef });
    } else if (review.blocked === "DIVERGED") {
      setCheckoutError(failureMessage(review.blocked));
    } else if (review.blocked || review.destination !== branch) {
      setCheckoutError(review.ignoredCollisions.length
        ? t("worktree.branch.resolveFiles", { files: review.ignoredCollisions.join(", ") }) : t("worktree.branch.changed"));
    } else if (review.status.dirtyFiles) {
      setCheckoutPrompt({ kind: "dirty", branch, sourceRef, review });
    } else {
      await apply(api, signal, review, { kind: "clean" });
    }
  });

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
      case "checkout-main-clean":
        void pick(plan.branch, plan.sourceRef);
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

  const supportsDirect = typeof controller.listWorktreeCleanupOverview === "function"
    && typeof controller.cleanupIdleWorktrees === "function";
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

        {clutter && <div className="new-task-branch-popover__cleanup-stats">
          {t("worktreeBar.clutterCounts", { branches: clutter.localBranchCount, worktrees: clutter.worktreeCount })}
        </div>}
        {supportsDirect && <SegmentedControl<"direct" | "review"> label={t("worktreeBar.manageWorktrees")} value={cleanupMode}
          options={[{ value: "direct", label: t("worktreeBar.direct") }, { value: "review", label: t("worktreeBar.review") }]}
          onChange={setCleanupMode} />}
        {supportsDirect && cleanupMode === "direct" ? (
          <ProjectWorktreeCleanup key={JSON.stringify([ownerKey, targetId])} controller={controller} t={t}
            disabled={disabled} targetId={targetId} onRefreshWorkspaceSummary={onRefreshWorkspaceSummary} />
        ) : (
          <fieldset className="new-task-branch-popover__review">
            <legend>{t("worktreeBar.reviewScope")}</legend>
            {cleanupScopes.map(scope => <label key={scope} className="new-task-branch-popover__refresh-row">
              <CheckboxControl
                checked={scopes[scope]}
                disabled={disabled || !onPrepareDraft || !repositoryPath || (selectedCount === 1 && scopes[scope])}
                onChange={() => setScopes(current => ({ ...current, [scope]: !current[scope] }))}
              />
              <span>{t(`worktreeBar.reviewScope.${scope}`)}</span>
            </label>)}
            <Button
              tone="ghost"
              disabled={disabled || !onPrepareDraft || !repositoryPath}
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
        )}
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

      {unconfirmed && <div role="alert" className="new-task-branch-popover__prompt">
        {t("worktree.branch.unknown")}
        {unconfirmed.state === "unknown" && currentReview && <>
          <p>{currentReview.status.branch || "HEAD"} · {currentReview.status.headCommit.slice(0, 10)}</p>
          <ul>{currentReview.files.map(file => <li key={file.path}><code>{file.status} {file.path}</code></li>)}</ul>
          <Button tone="secondary" disabled={disabled || checkoutBusy || !!currentReview.blocked}
            onClick={() => void perform(async (api, signal) => {
              await api.acknowledgeUnknown(unconfirmed.operationId, currentReview, signal);
              if (!signal.aborted) {
                setUnconfirmed(undefined);
                onRefreshWorkspaceSummary();
                await onBranchUpdated(signal);
              }
            })}>{t("worktreeBar.confirmCurrent")}</Button>
        </>}
        <Button tone="secondary" disabled={checkoutBusy} onClick={() => void recover()}>{t("common.refresh")}</Button>
      </div>}
      {currentReview && !unconfirmed && currentReview.stashes.filter(row =>
        row.branch === (currentReview.status.branch || currentReview.status.headCommit)).map(row =>
        <div className="new-task-branch-popover__undo" key={row.commit}>
          <span>{row.branch} · {row.commit.slice(0, 10)}</span>
          <button type="button" disabled={disabled || checkoutBusy || !!currentReview.blocked || !!currentReview.status.dirtyFiles}
            onClick={() => void perform((api, signal) => apply(api, signal, currentReview, { kind: "restore", stash: row.commit }))}>
            {t("worktreeBar.restoreStash")}
          </button>
        </div>)}
      {checkoutReceipt !== undefined && (
        <div className="new-task-branch-popover__undo" role="status">
          <span>
            {checkoutReceipt.previousBranch === checkoutReceipt.review.status.branch
              ? checkoutReceipt.previousBranch : t("worktreeBar.switchedFromBranch", { branch: checkoutReceipt.previousBranch })}
            {checkoutReceipt.fetchedCommits > 0 && " · " + t("worktreeBar.fetchedCommits", { count: checkoutReceipt.fetchedCommits })}
          </span>
          {checkoutReceipt.previousBranch !== checkoutReceipt.review.status.branch && <button
            type="button"
            disabled={disabled || checkoutBusy}
            onClick={() => { void perform((api, signal) => apply(api, signal, checkoutReceipt.review, { kind: "undo", operationId: checkoutReceipt.operationId })); }}
          >
            {t("worktreeBar.undoSwitch")}
          </button>}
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
              count: checkoutPrompt.review.files.length || checkoutPrompt.review.status.dirtyFiles
            })}
          </p>
          <ul>{checkoutPrompt.review.files.map(file => <li key={file.path}>
            <code>{file.status} {file.path}</code>{file.added !== undefined && <span> +{file.added} −{file.removed}</span>}
          </li>)}</ul>
          {!checkoutPrompt.review.carryAllowed && <p>{t("worktree.branch.conflict")}</p>}
          <div className="new-task-branch-popover__prompt-actions">
            <Button
              tone="primary"
              disabled={disabled || checkoutBusy}
              onClick={() => void perform((api, signal) => apply(api, signal, checkoutPrompt.review, { kind: "stash" }))}
            >
              {t("worktreeBar.stashAndSwitch")}
            </Button>
            <Button
              tone="secondary"
              disabled={disabled || checkoutBusy || !checkoutPrompt.review.carryAllowed}
              onClick={() => void perform((api, signal) => apply(api, signal, checkoutPrompt.review, { kind: "carry" }))}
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
                      disabled={disabled || checkoutBusy || !!unconfirmed}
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
                      disabled={disabled || checkoutBusy || !!unconfirmed}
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
          onClick={() => {
            setCleanupMode(supportsDirect && (clutter?.idleWorktreeCount ?? 0) > 0 ? "direct" : "review");
            setSubpane("cleanup");
          }}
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
