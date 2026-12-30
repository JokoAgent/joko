import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import type { AppController } from "../controller.js";
import type {
  CleanupIdleWorktreesResultView,
  RepoWorktreeCleanupOverviewView,
  WorktreeAutoCleanupDays,
  WorktreeAutoCleanupPolicyView,
  WorktreeCleanupCandidateView,
  WorktreeCleanupOverviewView,
  WorktreeRecycleRecordView
} from "../model.js";
import type { Translator } from "./types.js";
import { Button, CheckboxControl, IconButton, Pill, Spinner, cx, formatBytes } from "./ui.js";

export const WORKTREE_CLEANUP_BATCH_LIMIT = 200;

export function isPassiveWorktreeRecycleRow(row: WorktreeRecycleRecordView): boolean {
  return row.state === "waiting" && row.reason === "inUse";
}

export function chunkCleanupIds(
  ids: readonly string[],
  chunkSize = WORKTREE_CLEANUP_BATCH_LIMIT
): readonly (readonly string[])[] {
  const limit = Math.max(1, Math.trunc(chunkSize));
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += limit) {
    chunks.push(ids.slice(index, index + limit));
  }
  return chunks;
}

export function isCleanUnpushedManagedCandidate(candidate: WorktreeCleanupCandidateView): boolean {
  return candidate.category === "caution"
    && candidate.managed
    && !candidate.locked
    && !candidate.hasKeepSentinel
    && candidate.dirtyFilesKnown
    && candidate.dirtyFiles === 0
    && candidate.activeSessions.length === 0
    && candidate.unpushedCommits > 0;
}

export function formatEstimatedWorktreeBytes(bytes: number, approximate: boolean): string {
  const safeBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return `${approximate && safeBytes > 0 ? "~" : ""}${formatBytes(safeBytes)}`;
}

const DEFAULT_POLICY: WorktreeAutoCleanupPolicyView = {
  enabled: false,
  idleDays: 14,
  deleteMergedBranches: true,
  customized: false
};

const IDLE_DAY_CHOICES: readonly WorktreeAutoCleanupDays[] = [7, 14, 30];

export function WorktreeAutoCleanupControls({
  policy,
  disabled,
  t,
  onPatchPolicy
}: {
  readonly policy: WorktreeAutoCleanupPolicyView;
  readonly disabled: boolean;
  readonly t: Translator;
  readonly onPatchPolicy: (patch: {
    readonly enabled?: boolean;
    readonly idleDays?: WorktreeAutoCleanupDays;
    readonly deleteMergedBranches?: boolean;
  }) => void;
}): JSX.Element {
  return (
    <div className="worktree-cleanup-policy">
      <div className="setting-row worktree-cleanup-policy__row">
        <div className="worktree-cleanup-policy__copy">
          <strong>{t("worktreeCleanup.autoTitle")}</strong>
          <p>{t("worktreeCleanup.autoDescription")}</p>
        </div>
        <label className="worktree-cleanup-policy__check">
          <CheckboxControl
            aria-label={t("worktreeCleanup.autoTitle")}
            checked={policy.enabled}
            disabled={disabled}
            onChange={(event) => onPatchPolicy({ enabled: event.target.checked })}
          />
          <span>{t(policy.enabled ? "common.enabled" : "common.disabled")}</span>
        </label>
      </div>
      <div className="setting-row worktree-cleanup-policy__row">
        <div className="worktree-cleanup-policy__copy">
          <strong>{t("worktreeCleanup.thresholdTitle")}</strong>
          <p>{t("worktreeCleanup.thresholdDescription")}</p>
        </div>
        <div className="worktree-cleanup-days" role="group" aria-label={t("worktreeCleanup.thresholdTitle")}>
          {IDLE_DAY_CHOICES.map((days) => {
            const active = policy.idleDays === days;
            const label = days === 14
              ? t("worktreeCleanup.days14Recommended")
              : days === 7
                ? t("worktreeCleanup.days7")
                : t("worktreeCleanup.days30");
            return (
              <button
                key={days}
                type="button"
                data-idle-days={days}
                className={cx("worktree-cleanup-days__btn", active && "is-active")}
                aria-pressed={active}
                disabled={disabled}
                onClick={() => {
                  if (!active) onPatchPolicy({ idleDays: days });
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>
      <div className="setting-row worktree-cleanup-policy__row">
        <div className="worktree-cleanup-policy__copy">
          <strong>{t("worktreeCleanup.deleteMergedTitle")}</strong>
          <p>{t("worktreeCleanup.deleteMergedDescription")}</p>
        </div>
        <label className="worktree-cleanup-policy__check">
          <CheckboxControl
            aria-label={t("worktreeCleanup.deleteMergedTitle")}
            checked={policy.deleteMergedBranches}
            disabled={disabled}
            onChange={(event) => onPatchPolicy({ deleteMergedBranches: event.target.checked })}
          />
        </label>
      </div>
    </div>
  );
}

export function candidateBadges(candidate: WorktreeCleanupCandidateView, t: Translator): readonly {
  readonly key: string;
  readonly label: string;
  readonly tone: "safe" | "warning" | "info" | "neutral";
}[] {
  const badges: {
    readonly key: string;
    readonly label: string;
    readonly tone: "safe" | "warning" | "info" | "neutral";
  }[] = [];
  if (candidate.category === "safe") {
    badges.push({ key: "safe", label: t("worktreeCleanup.badge.safe"), tone: "safe" });
  }
  if (!candidate.managed) {
    badges.push({ key: "unmanaged", label: t("worktreeCleanup.badge.unmanaged"), tone: "warning" });
  }
  if (candidate.activeSessions.length > 0 || candidate.protectedReason === "active-session" || candidate.protectedReason === "running-session") {
    badges.push({ key: "active", label: t("worktreeCleanup.badge.activeTask"), tone: "info" });
  }
  if (candidate.hasKeepSentinel || candidate.protectedReason === "keep-sentinel") {
    badges.push({ key: "keep", label: t("worktreeCleanup.badge.keep"), tone: "neutral" });
  }
  if (candidate.locked || candidate.protectedReason === "locked") {
    badges.push({ key: "locked", label: t("worktreeCleanup.badge.locked"), tone: "neutral" });
  }
  if (candidate.protectedReason === "check-unavailable" || (!candidate.dirtyFilesKnown && candidate.category === "caution")) {
    badges.push({ key: "unknown", label: t("worktreeCleanup.badge.unavailable"), tone: "warning" });
  }
  if (candidate.dirtyFilesKnown && candidate.dirtyFiles > 0) {
    badges.push({
      key: "dirty",
      label: t("worktreeCleanup.badge.dirtyCount", { count: candidate.dirtyFiles }),
      tone: "warning"
    });
  }
  if (candidate.unpushedCommits > 0) {
    badges.push({
      key: "unpushed",
      label: t("worktreeCleanup.badge.unpushedCount", { count: candidate.unpushedCommits }),
      tone: "warning"
    });
  }
  if (badges.length === 0) {
    badges.push({ key: "protected", label: t("worktreeCleanup.badge.protected"), tone: "neutral" });
  }
  return badges;
}

const skipReasons = new Map<string, Parameters<Translator>[0]>([
  ["bare-or-not-repo", "worktreeCleanup.skipped.bare-or-not-repo"],
  ["not-found", "worktreeCleanup.skipped.not-found"],
  ["not-managed", "worktreeCleanup.skipped.not-managed"],
  ["running-session", "worktreeCleanup.skipped.running-session"],
  ["active-session", "worktreeCleanup.skipped.active-session"],
  ["keep-sentinel", "worktreeCleanup.skipped.keep-sentinel"],
  ["locked", "worktreeCleanup.skipped.locked"],
  ["aliased-registration", "worktreeCleanup.skipped.aliased-registration"],
  ["check-unavailable", "worktreeCleanup.skipped.check-unavailable"],
  ["policy-disabled", "worktreeCleanup.skipped.policy-disabled"],
  ["not-idle", "worktreeCleanup.skipped.not-idle"],
  ["dirty", "worktreeCleanup.skipped.dirty"],
  ["unpushed", "worktreeCleanup.skipped.unpushed"],
  ["snapshot-failed", "worktreeCleanup.skipped.snapshot-failed"],
  ["remove-failed", "worktreeCleanup.skipped.remove-failed"]
]);

export function WorktreeCleanupResults({ receipts, t }: {
  readonly receipts: readonly CleanupIdleWorktreesResultView[];
  readonly t: Translator;
}) {
  if (receipts.length === 0) return null;
  return <div role="status" className="worktree-cleanup-overview__result">
    {t("worktreeCleanup.resultSummary", {
      removed: receipts.reduce((sum, receipt) => sum + receipt.removedCleanupIds.length, 0),
      size: formatEstimatedWorktreeBytes(receipts.reduce((sum, receipt) => sum + receipt.reclaimedBytes, 0), false),
      branches: receipts.reduce((sum, receipt) => sum + receipt.deletedBranches.length, 0)
    })}
    {receipts.flatMap(receipt => receipt.skipped).map(row => {
      const key = skipReasons.get(row.reason);
      const reason = key ? t(key) : row.reason;
      return <p key={row.cleanupId}>
        {row.pathDisplay ? t("worktreeBar.skipped", { path: row.pathDisplay, reason }) : reason}
        {row.message && row.message !== reason && <span> {row.message}</span>}
      </p>;
    })}
    {receipts.flatMap(receipt => receipt.recoverySnapshots).map(snapshot => <p key={snapshot.ref}>
      {t("worktreeBar.recovery", { path: snapshot.pathDisplay })} <code>{snapshot.ref}</code>
    </p>)}
  </div>;
}

export function WorktreeCleanupConfirmation({ count, t, disabled, onCancel, onConfirm }: {
  readonly count: number;
  readonly t: Translator;
  readonly disabled: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { panel.current?.scrollIntoView?.({ block: "nearest" }); }, []);
  return <div ref={panel} className="worktree-cleanup-confirm">
    <div role="alert">{t("worktreeBar.confirmUnpushed", { count })}</div>
    <div className="worktree-cleanup-confirm__actions">
      <Button autoFocus disabled={disabled} onClick={onCancel}>{t("common.cancel")}</Button>
      <Button tone="danger" disabled={disabled} onClick={onConfirm}>{t("worktreeBar.confirm")}</Button>
    </div>
  </div>;
}

export function WorktreeRecycleSettings({ controller, t }: { readonly controller: AppController; readonly t: Translator }): JSX.Element {
  const { activeProfile, connectionGeneration } = controller.state;
  const owner = JSON.stringify([activeProfile?.id, activeProfile?.serverId, activeProfile?.origin,
    activeProfile?.deviceId, activeProfile?.endpointPublicKey, connectionGeneration]);
  return <WorktreeRecycleOwned key={owner} controller={controller} t={t} />;
}

function WorktreeRecycleOwned({ controller, t }: { readonly controller: AppController; readonly t: Translator }): JSX.Element {
  const supportsCleanupOverview = typeof controller.listWorktreeCleanupOverview === "function"
    && typeof controller.setWorktreeAutoCleanupPolicy === "function"
    && typeof controller.cleanupIdleWorktrees === "function";

  const [rows, setRows] = useState<readonly WorktreeRecycleRecordView[]>();
  const [overview, setOverview] = useState<WorktreeCleanupOverviewView>();
  const [policyOverride, setPolicyOverride] = useState<WorktreeAutoCleanupPolicyView>();
  const [expandedRepos, setExpandedRepos] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedUnpushedIds, setSelectedUnpushedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [receipts, setReceipts] = useState<readonly CleanupIdleWorktreesResultView[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<"load" | "action">();
  const [busy, setBusy] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const connected = controller.state.ready && controller.state.connectionState === "connected";
  const scope = useRef<AbortController | undefined>(undefined);
  const loading = useRef(false);
  const refreshQueued = useRef(false);
  const controlBusy = useRef(false);
  const port = useRef(controller);
  port.current = controller;

  const refresh = useCallback(async (): Promise<void> => {
    const signal = scope.current?.signal;
    if (signal === undefined || signal.aborted) return;
    if (loading.current) {
      refreshQueued.current = true;
      return;
    }
    loading.current = true;
    setConfirming(false);
    try {
      const recyclePromise = port.current.listWorktreeRecycleStatus(signal);
      const overviewPromise = supportsCleanupOverview
        ? port.current.listWorktreeCleanupOverview(undefined, signal)
        : Promise.resolve(undefined);
      const [recycleResult, overviewResult] = await Promise.all([recyclePromise, overviewPromise]);
      if (!signal.aborted) {
        setConfirming(false);
        setRows(recycleResult);
        if (overviewResult !== undefined) {
          setOverview(overviewResult);
          setPolicyOverride(overviewResult.policy);
          const validUnpushed = new Set(
            overviewResult.repos
              .flatMap((repo) => repo.candidates)
              .filter(isCleanUnpushedManagedCandidate)
              .map((candidate) => candidate.cleanupId)
          );
          setSelectedUnpushedIds((current) => {
            const filtered = [...current].filter((id) => validUnpushed.has(id));
            return filtered.length === current.size ? current : new Set(filtered);
          });
        }
        setError(undefined);
      }
    } catch {
      if (!signal.aborted) { setConfirming(false); setError("load"); }
    } finally {
      loading.current = false;
      if (refreshQueued.current) {
        refreshQueued.current = false;
        void refresh();
      }
    }
  }, [supportsCleanupOverview]);

  useLayoutEffect(() => {
    const next = new AbortController();
    scope.current = next;
    setRows(undefined);
    setOverview(undefined);
    setPolicyOverride(undefined);
    setExpandedRepos(new Set());
    setSelectedUnpushedIds(new Set());
    setReceipts([]);
    setConfirming(false);
    setError(undefined);
    setBusy(false);
    setDetailsOpen(false);
    if (connected) void refresh();
    else next.abort();
    return () => {
      next.abort();
      if (scope.current === next) scope.current = undefined;
      refreshQueued.current = false;
    };
  }, [connected, refresh]);

  useEffect(() => {
    const onFocus = (): void => { void refresh(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  const effectivePolicy = policyOverride ?? overview?.policy ?? DEFAULT_POLICY;

  const allSafeCleanupIds = useMemo(
    () => (overview?.repos ?? [])
      .flatMap((repo) => repo.candidates)
      .filter((candidate) => candidate.category === "safe")
      .map((candidate) => candidate.cleanupId),
    [overview]
  );

  const actionableRows = useMemo(() => (rows ?? []).filter((row) => !isPassiveWorktreeRecycleRow(row)), [rows]);
  const passiveWaitCount = (rows?.length ?? 0) - actionableRows.length;
  const retryableRows = useMemo(() => actionableRows.filter((row) => row.state !== "kept"), [actionableRows]);
  const hasAttentionTone = actionableRows.some((row) =>
    row.state === "paused" || row.reason === "failed" || row.reason === "integrity" || row.reason === "storage" || row.reason === "identity"
  );

  useEffect(() => {
    if (actionableRows.length === 0) setDetailsOpen(false);
  }, [actionableRows.length]);

  const patchPolicy = async (patch: {
    readonly enabled?: boolean;
    readonly idleDays?: WorktreeAutoCleanupDays;
    readonly deleteMergedBranches?: boolean;
  }): Promise<void> => {
    const signal = scope.current?.signal;
    if (!supportsCleanupOverview || signal === undefined || signal.aborted || controlBusy.current) return;
    const previous = effectivePolicy;
    const optimistic: WorktreeAutoCleanupPolicyView = {
      ...previous,
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.idleDays === undefined ? {} : { idleDays: patch.idleDays }),
      ...(patch.deleteMergedBranches === undefined ? {} : { deleteMergedBranches: patch.deleteMergedBranches }),
      customized: true
    };
    setPolicyOverride(optimistic);
    controlBusy.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const saved = await port.current.setWorktreeAutoCleanupPolicy(patch, signal);
      if (signal.aborted) return;
      setPolicyOverride(saved);
      await refresh();
    } catch {
      if (!signal.aborted) {
        setPolicyOverride(previous);
        setError("action");
      }
    } finally {
      controlBusy.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };

  const runBatchCleanup = async (cleanupIds: readonly string[], allowUnpushed: boolean): Promise<void> => {
    const signal = scope.current?.signal;
    if (!supportsCleanupOverview || signal === undefined || signal.aborted || controlBusy.current || cleanupIds.length === 0) return;
    controlBusy.current = true;
    setBusy(true);
    setError(undefined);
    try {
      setConfirming(false);
      setReceipts([]);
      const source = port.current;
      for (const chunk of chunkCleanupIds(cleanupIds, WORKTREE_CLEANUP_BATCH_LIMIT)) {
        if (signal.aborted) return;
        const batchResult = await source.cleanupIdleWorktrees({
          cleanupIds: chunk, allowUnpushed, deleteMergedBranches: effectivePolicy.deleteMergedBranches
        }, signal);
        if (signal.aborted) return;
        setReceipts(previous => [...previous, batchResult]);
      }
      setSelectedUnpushedIds(new Set());
      await refresh();
    } catch {
      if (!signal.aborted) {
        setOverview(undefined);
        setSelectedUnpushedIds(new Set());
        setError("action");
      }
    } finally {
      controlBusy.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };

  const control = async (row: WorktreeRecycleRecordView, action: "retry" | "keep"): Promise<void> => {
    const signal = scope.current?.signal;
    if (signal === undefined || signal.aborted || controlBusy.current) return;
    controlBusy.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await port.current.controlWorktreeRecycle({ id: row.id, generation: row.generation }, action, signal);
      if (signal.aborted) return;
      setRows((current) => current?.flatMap((record) => record.id !== row.id ? [record] : result === undefined ? [] : [result]));
      await refresh();
    } catch {
      if (!signal.aborted) setError("action");
    } finally {
      controlBusy.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };

  const retryAll = async (): Promise<void> => {
    const signal = scope.current?.signal;
    if (signal === undefined || signal.aborted || controlBusy.current || retryableRows.length === 0) return;
    controlBusy.current = true;
    setBusy(true);
    setError(undefined);
    let anyFailed = false;
    try {
      for (const row of retryableRows) {
        if (signal.aborted) return;
        try {
          const result = await port.current.controlWorktreeRecycle({ id: row.id, generation: row.generation }, "retry", signal);
          if (signal.aborted) return;
          setRows((current) => current?.flatMap((record) => record.id !== row.id ? [record] : result === undefined ? [] : [result]));
        } catch {
          anyFailed = true;
        }
      }
      if (!signal.aborted) {
        await refresh();
        if (anyFailed) setError("action");
      }
    } finally {
      controlBusy.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };

  const toggleRepoExpanded = (repoKey: string): void => {
    setExpandedRepos((current) => {
      const next = new Set(current);
      if (next.has(repoKey)) next.delete(repoKey);
      else next.add(repoKey);
      return next;
    });
  };

  const toggleUnpushedCandidate = (cleanupId: string, checked: boolean): void => {
    setConfirming(false);
    setSelectedUnpushedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(cleanupId);
      else next.delete(cleanupId);
      return next;
    });
  };

  return (
    <section className="settings-card worktree-recycle" aria-labelledby="worktree-recycle-title">
      <div className="setting-row worktree-recycle__header">
        <div>
          <div className="worktree-recycle__title-row">
            <h3 id="worktree-recycle-title">{t("worktreeRecycle.title")}</h3>
            {actionableRows.length > 0 && (
              <Pill tone={hasAttentionTone ? "warning" : "neutral"}>
                {t("worktreeRecycle.pendingBadge", { count: actionableRows.length })}
              </Pill>
            )}
          </div>
          <p>{t("worktreeRecycle.body")}</p>
        </div>
        <div className="worktree-recycle__toolbar">
          {retryableRows.length > 0 && (
            <Button disabled={!connected || busy} onClick={() => { void retryAll(); }}>
              {t("worktreeRecycle.retryAll")}
            </Button>
          )}
          <IconButton label={t("common.refresh")} disabled={!connected || busy} onClick={() => { void refresh(); }}>
            <RefreshCw aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      {connected && <WorktreeCleanupResults receipts={receipts} t={t} />}
      {supportsCleanupOverview && connected && error !== "load" && (
        <div className="worktree-cleanup-section">
          <WorktreeAutoCleanupControls
            policy={effectivePolicy}
            disabled={!connected || busy}
            t={t}
            onPatchPolicy={(patch) => { void patchPolicy(patch); }}
          />
          {overview !== undefined && (
            <div className="worktree-cleanup-overview">
              <div className="setting-row worktree-cleanup-overview__strip">
                <div className="worktree-cleanup-overview__counts">
                  <span>
                    {t("worktreeCleanup.summarySafe", {
                      count: overview.totalSafeCount,
                      size: formatEstimatedWorktreeBytes(overview.totalReclaimableBytes, overview.totalReclaimableApproximate)
                    })}
                  </span>
                  <span>{t("worktreeCleanup.summaryCaution", { count: overview.totalCautionCount })}</span>
                  <span>{t("worktreeCleanup.summaryProtected", { count: overview.totalProtectedCount })}</span>
                </div>
                <div className="worktree-cleanup-overview__actions">
                  {selectedUnpushedIds.size > 0 && (
                    <Button
                      disabled={busy || confirming}
                      onClick={() => setConfirming(true)}
                    >
                      {t("worktreeCleanup.cleanSelectedUnpushed", { count: selectedUnpushedIds.size })}
                    </Button>
                  )}
                  <Button
                    tone={allSafeCleanupIds.length > 0 ? "primary" : "secondary"}
                    disabled={busy || allSafeCleanupIds.length === 0}
                    onClick={() => { void runBatchCleanup(allSafeCleanupIds, false); }}
                  >
                    {t("worktreeCleanup.cleanAllSafe", { count: allSafeCleanupIds.length })}
                  </Button>
                </div>
              </div>
              {overview.isMacOs && (
                <p className="worktree-cleanup-overview__footnote">{t("worktreeCleanup.macosApfsNote")}</p>
              )}
              {confirming && selectedUnpushedIds.size > 0 && <WorktreeCleanupConfirmation t={t} count={selectedUnpushedIds.size}
                disabled={busy} onCancel={() => setConfirming(false)}
                onConfirm={() => { void runBatchCleanup([...selectedUnpushedIds], true); }} />}
              {overview.repos.length > 0 && (
                <ul className="worktree-cleanup-repos">
                  {overview.repos.map((repo: RepoWorktreeCleanupOverviewView) => {
                    const expanded = expandedRepos.has(repo.repoKey);
                    const repoSafeIds = repo.candidates
                      .filter((candidate) => candidate.category === "safe")
                      .map((candidate) => candidate.cleanupId);
                    return (
                      <li key={repo.repoKey} className="worktree-cleanup-repo">
                        <div className="worktree-cleanup-repo__header">
                          <button
                            type="button"
                            className="worktree-cleanup-repo__toggle"
                            aria-expanded={expanded}
                            onClick={() => toggleRepoExpanded(repo.repoKey)}
                          >
                            <ChevronDown className={cx("worktree-recycle__chevron", expanded && "is-open")} aria-hidden="true" />
                            <span className="worktree-cleanup-repo__title">
                              <strong>{repo.repoDisplayName}</strong>
                              <small className="worktree-recycle-path">{repo.repoPathDisplay}</small>
                            </span>
                            <span className="worktree-cleanup-repo__meta">
                              {t("worktreeCleanup.repoCounts", {
                                safe: repo.safeCount,
                                caution: repo.cautionCount,
                                protectedCount: repo.protectedCount,
                                size: formatEstimatedWorktreeBytes(repo.safeReclaimableBytes, repo.safeReclaimableApproximate)
                              })}
                            </span>
                          </button>
                          {repoSafeIds.length > 0 && (
                            <Button
                              disabled={busy}
                              onClick={() => { void runBatchCleanup(repoSafeIds, false); }}
                            >
                              {t("worktreeCleanup.cleanRepoSafe", { count: repoSafeIds.length })}
                            </Button>
                          )}
                        </div>
                        {expanded && (
                          <ul className="worktree-cleanup-candidates">
                            {repo.candidates.map((candidate) => {
                              const canOptInUnpushed = isCleanUnpushedManagedCandidate(candidate);
                              const checked = selectedUnpushedIds.has(candidate.cleanupId);
                              return (
                                <li key={candidate.cleanupId} className="worktree-cleanup-candidate">
                                  <div className="worktree-cleanup-candidate__main">
                                    {canOptInUnpushed && (
                                      <CheckboxControl
                                        aria-label={t("worktreeCleanup.selectUnpushedAria", { branch: candidate.branch || candidate.name })}
                                        checked={checked}
                                        disabled={busy}
                                        onChange={(event) => toggleUnpushedCandidate(candidate.cleanupId, event.target.checked)}
                                      />
                                    )}
                                    <div className="worktree-cleanup-candidate__copy">
                                      <div className="worktree-cleanup-candidate__heading">
                                        <strong>{candidate.branch || candidate.name}</strong>
                                        <span className="worktree-cleanup-candidate__badges">
                                          {candidateBadges(candidate, t).map((badge) => (
                                            <span
                                              key={badge.key}
                                              className={cx("worktree-cleanup-badge", `worktree-cleanup-badge--${badge.tone}`)}
                                            >
                                              {badge.label}
                                            </span>
                                          ))}
                                        </span>
                                      </div>
                                      <p className="worktree-recycle-path">{candidate.pathDisplay}</p>
                                      <small className="worktree-cleanup-candidate__meta">
                                        {t("worktreeCleanup.candidateMeta", {
                                          days: candidate.idleDays,
                                          size: candidate.estimatedBytesKnown
                                            ? formatEstimatedWorktreeBytes(candidate.estimatedBytes, candidate.estimatedBytesApproximate)
                                            : t("common.unknown")
                                        })}
                                        {canOptInUnpushed ? ` · ${t("worktreeCleanup.unpushedSnapshotNote")}` : ""}
                                      </small>
                                    </div>
                                  </div>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {!connected ? (
        <p className="worktree-recycle__status" role="status">{t("help.connect")}</p>
      ) : error === "load" ? (
        <p className="worktree-recycle__status danger-text" role="alert">{t("worktreeRecycle.loadFailed")}</p>
      ) : rows === undefined ? (
        <p className="worktree-recycle__status" role="status"><Spinner />{t("common.loading")}</p>
      ) : rows.length === 0 ? (
        <p className="worktree-recycle__status">{t("worktreeRecycle.empty")}</p>
      ) : (
        <>
          <div className="setting-row worktree-recycle__disclosure">
            <div className="worktree-recycle__summary">
              <strong>
                {actionableRows.length > 0
                  ? t("worktreeRecycle.attentionSummary", { count: actionableRows.length })
                  : t("worktreeRecycle.passiveOnlySummary", { count: passiveWaitCount })}
              </strong>
              {actionableRows.length > 0 && passiveWaitCount > 0 && (
                <span>{t("worktreeRecycle.passiveWaitNote", { count: passiveWaitCount })}</span>
              )}
            </div>
            {actionableRows.length > 0 && (
              <Button
                tone="ghost"
                aria-expanded={detailsOpen}
                aria-controls={detailsId}
                onClick={() => setDetailsOpen((current) => !current)}
              >
                <span>{t(detailsOpen ? "worktreeRecycle.hideDetails" : "worktreeRecycle.showDetails")}</span>
                <ChevronDown className={cx("worktree-recycle__chevron", detailsOpen && "is-open")} aria-hidden="true" />
              </Button>
            )}
          </div>
          {detailsOpen && actionableRows.length > 0 && (
            <ul id={detailsId} className="worktree-recycle-list">
              {actionableRows.map((row) => (
                <li className="setting-row worktree-recycle-item" key={`${row.id}:${row.generation}`}>
                  <div className="worktree-recycle-item__copy">
                    <div className="worktree-recycle-item__heading">
                      <strong>{row.displayName || row.sessionId}</strong>
                      <span className="worktree-recycle-item__meta">
                        {t(`worktreeRecycle.state.${row.state}`)} · {t(`worktreeRecycle.reason.${row.reason}`)}
                      </span>
                    </div>
                    <p className="worktree-recycle-path">{row.pathDisplay}</p>
                    {row.failures > 0 && (
                      <small className="worktree-recycle-item__failures">
                        {t("worktreeRecycle.failures", { count: row.failures })}
                      </small>
                    )}
                  </div>
                  <div className="worktree-recycle-actions">
                    <Button disabled={busy} onClick={() => { void control(row, "retry"); }}>
                      {t("worktreeRecycle.retry")}
                    </Button>
                    <Button tone="ghost" disabled={busy || row.state === "kept"} onClick={() => { void control(row, "keep"); }}>
                      {t("worktreeRecycle.keep")}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {error === "action" && (
        <p className="worktree-recycle__status danger-text" role="alert">{t("worktreeRecycle.actionFailed")}</p>
      )}
    </section>
  );
}
