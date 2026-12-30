import { useLayoutEffect, useRef, useState } from "react";
import type { AppController } from "../controller.js";
import type { CleanupIdleWorktreesResultView, WorktreeCleanupCandidateView, WorktreeCleanupOverviewView } from "../model.js";
import type { Translator } from "./types.js";
import { Button, CheckboxControl, Spinner } from "./ui.js";
import {
  candidateBadges, chunkCleanupIds, formatEstimatedWorktreeBytes, isCleanUnpushedManagedCandidate,
  WORKTREE_CLEANUP_BATCH_LIMIT, WorktreeAutoCleanupControls
} from "./WorktreeRecycleSettings.js";

type PolicyChange = Parameters<AppController["setWorktreeAutoCleanupPolicy"]>[0];

/** Mounted for one target and one connection. Only the service can grant cleanup IDs. */
export function ProjectWorktreeCleanup({ controller, targetId, disabled, t, onRefreshWorkspaceSummary }: {
  readonly controller: AppController;
  readonly targetId: string;
  readonly disabled: boolean;
  readonly t: Translator;
  readonly onRefreshWorkspaceSummary: () => void;
}) {
  const [overview, setOverview] = useState<WorktreeCleanupOverviewView>();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<"load" | "action">();
  const [receipts, setReceipts] = useState<readonly CleanupIdleWorktreesResultView[]>([]);
  const lifetime = useRef<AbortSignal | undefined>(undefined);
  const confirmation = useRef<HTMLDivElement>(null);
  const active = useRef(false);
  const api = useRef(controller);
  api.current = controller;

  const read = async (signal: AbortSignal) => {
    setConfirming(false);
    setError(undefined);
    setOverview(undefined);
    try {
      const current = await api.current.listWorktreeCleanupOverview([targetId], signal);
      if (signal.aborted) return;
      const repos = current.repos.filter(repo => repo.targetIds.includes(targetId));
      setOverview({ ...current, repos });
      setChosen(new Set(repos.flatMap(repo => repo.candidates.filter(item => item.category === "safe").map(item => item.cleanupId))));
    } catch { if (!signal.aborted) setError("load"); }
  };
  useLayoutEffect(() => {
    const owner = new AbortController();
    lifetime.current = owner.signal;
    void read(owner.signal);
    return () => owner.abort();
  }, [targetId]);
  useLayoutEffect(() => {
    if (confirming) confirmation.current?.scrollIntoView?.({ block: "nearest" });
  }, [confirming]);

  const candidates = overview?.repos.flatMap(repo => repo.candidates) ?? [];
  const selected = candidates.filter(item => chosen.has(item.cleanupId));
  const unpublished = selected.filter(item => item.unpushedCommits > 0);
  const locked = busy || disabled;
  const size = (items: readonly WorktreeCleanupCandidateView[]) => items.some(item => !item.estimatedBytesKnown)
    ? t("common.unknown")
    : formatEstimatedWorktreeBytes(items.reduce((sum, item) => sum + item.estimatedBytes, 0), items.some(item => item.estimatedBytesApproximate));
  const run = async (patch?: PolicyChange) => {
    const signal = lifetime.current;
    if (!signal || signal.aborted || active.current || locked || !overview) return;
    if (!patch && unpublished.length && !confirming) { setConfirming(true); return; }
    active.current = true;
    setBusy(true);
    setConfirming(false);
    const source = api.current;
    try {
      if (patch) {
        await source.setWorktreeAutoCleanupPolicy(patch, signal);
      } else {
        setReceipts([]);
        // A confirmation for one unpublished worktree does not extend to safe rows.
        for (const allowUnpushed of [false, true]) {
          const ids = selected.filter(item => (item.unpushedCommits > 0) === allowUnpushed).map(item => item.cleanupId);
          for (const cleanupIds of chunkCleanupIds(ids, WORKTREE_CLEANUP_BATCH_LIMIT)) {
            if (signal.aborted) return;
            const result = await source.cleanupIdleWorktrees({
              cleanupIds, allowUnpushed, deleteMergedBranches: overview.policy.deleteMergedBranches
            }, signal);
            if (signal.aborted) return;
            setReceipts(previous => [...previous, result]);
          }
        }
      }
      if (!signal.aborted) await read(signal);
    } catch {
      if (!signal.aborted) {
        setOverview(undefined);
        setError("action");
      }
    } finally {
      active.current = false;
      if (!signal.aborted) {
        setBusy(false);
        onRefreshWorkspaceSummary();
      }
    }
  };

  return <div className="new-task-branch-popover__cleanup-summary" aria-busy={busy || (!overview && !error)}>
    {receipts.length > 0 && <div role="status" className="worktree-cleanup-overview__result">
      {t("worktreeCleanup.resultSummary", {
        removed: receipts.reduce((sum, receipt) => sum + receipt.removedCleanupIds.length, 0),
        size: formatEstimatedWorktreeBytes(receipts.reduce((sum, receipt) => sum + receipt.reclaimedBytes, 0), false),
        branches: new Set(receipts.flatMap(receipt => receipt.deletedBranches)).size
      })}
      {receipts.flatMap(receipt => receipt.skipped).map(row => <p key={row.cleanupId}>
        {t("worktreeBar.skipped", { path: row.pathDisplay, reason: row.message || row.reason })}
      </p>)}
      {receipts.flatMap(receipt => receipt.recoverySnapshots).map(snapshot => <p key={snapshot.ref}>
        {t("worktreeBar.recovery", { path: snapshot.pathDisplay })} <code>{snapshot.ref}</code>
      </p>)}
    </div>}
    {error && <div role="alert" className="inline-error">
      {t(error === "load" ? "worktreeRecycle.loadFailed" : "worktreeRecycle.actionFailed")}
      <Button disabled={locked} onClick={() => { if (lifetime.current) void read(lifetime.current); }}>{t("common.retry")}</Button>
    </div>}
    {!overview && !error && <Spinner />}
    {overview && <>
      <details>
        <summary>{t("worktreeCleanup.autoTitle")}</summary>
        <WorktreeAutoCleanupControls policy={overview.policy} disabled={locked}
          t={t} onPatchPolicy={patch => { void run(patch); }} />
      </details>
      <div className="new-task-branch-popover__cleanup-stats">
        {t("worktreeCleanup.repoCounts", {
          safe: candidates.filter(item => item.category === "safe").length,
          size: size(candidates.filter(item => item.category === "safe")),
          caution: candidates.filter(item => item.category === "caution").length,
          protectedCount: candidates.filter(item => item.category === "protected").length
        })}
      </div>
      {!!candidates.length && <ul className="worktree-cleanup-candidates">
        {candidates.map(item => {
          const title = item.branch || item.name;
          const selectable = item.category === "safe" || isCleanUnpushedManagedCandidate(item);
          return <li className="worktree-cleanup-candidate" key={item.cleanupId}>
            {selectable && <CheckboxControl checked={chosen.has(item.cleanupId)} disabled={locked}
              aria-label={t("worktreeBar.select", { branch: title })} onChange={event => {
                setConfirming(false);
                setChosen(previous => {
                  const next = new Set(previous);
                  if (event.target.checked) next.add(item.cleanupId); else next.delete(item.cleanupId);
                  return next;
                });
              }} />}
            <div className="worktree-cleanup-candidate__copy">
              <strong>{title}</strong>
              <div className="worktree-cleanup-candidate__badges">{candidateBadges(item, t).map(badge =>
                <span key={badge.key} className={`worktree-cleanup-badge worktree-cleanup-badge--${badge.tone}`}>{badge.label}</span>)}</div>
              <p className="worktree-recycle-path">{item.pathDisplay}</p>
              <small>{t("worktreeCleanup.candidateMeta", { days: item.idleDays, size: size([item]) })}</small>
            </div>
          </li>;
        })}
      </ul>}
      {overview.isMacOs && <p className="muted">{t("worktreeCleanup.macosApfsNote")}</p>}
      {confirming ? <div ref={confirmation} className="new-task-branch-popover__cleanup-confirm">
        <div role="alert">{t("worktreeBar.confirmUnpushed", { count: unpublished.length })}</div>
        <div className="new-task-branch-popover__cleanup-actions">
          <Button autoFocus disabled={locked} onClick={() => setConfirming(false)}>{t("common.cancel")}</Button>
          <Button tone="danger" disabled={locked || !selected.length} onClick={() => { void run(); }}>{t("worktreeBar.confirm")}</Button>
        </div>
      </div> : <div className="new-task-branch-popover__cleanup-actions">
        <Button tone="primary" disabled={locked || !selected.length} onClick={() => { void run(); }}>
          {t("worktreeBar.cleanSelected", { count: selected.length })}
        </Button>
        <Button disabled={locked} onClick={() => { if (lifetime.current) void read(lifetime.current); }}>{t("common.refresh")}</Button>
        <small>{size(selected)}</small>
      </div>}
    </>}
  </div>;
}
