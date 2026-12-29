import { useLayoutEffect, useRef, useState, type JSX } from "react";
import type { AppController } from "../controller.js";
import type { WorkspaceGitReviewSourcesView, WorkspaceLocalMergePreviewView } from "../model.js";
import type { Translator } from "./types.js";
import { Button, SelectControl, Spinner } from "./ui.js";

export function ReviewLocalMerge({ controller, sessionId, workspaceId, sourceBranch, sources, disabled, refresh, t }: {
  readonly controller: Pick<AppController, "previewWorkspaceLocalMerge" | "mergeWorkspaceBranch">;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly sourceBranch: string;
  readonly sources: WorkspaceGitReviewSourcesView;
  readonly disabled: boolean;
  readonly refresh: (merged: boolean) => Promise<void>;
  readonly t: Translator;
}): JSX.Element | null {
  const candidates = sources.branchCandidates.filter(candidate => candidate.refName !== sourceBranch &&
    (candidate.kind === "local" || (candidate.kind === "upstream" && candidate.isLocalUpstream)));
  const [target, setTarget] = useState("");
  const [preview, setPreview] = useState<WorkspaceLocalMergePreviewView>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const request = useRef(0);
  const candidate = candidates.find(item => item.refName === target);
  useLayoutEffect(() => {
    setPreview(undefined);
    setError(undefined);
    setPending(false);
    return () => { request.current++; };
  }, [workspaceId, sessionId, sourceBranch, target, candidate?.oid, sources.headOid, disabled]);
  if (!candidates.length) return null;
  const run = async (confirm: boolean) => {
    if (pending || disabled || !candidate) return;
    const id = ++request.current;
    setError(undefined);
    setPending(true);
    setPreview(undefined);
    try {
      if (confirm) {
        if (preview?.state !== "ready") return;
        await controller.mergeWorkspaceBranch(workspaceId, sessionId, preview.targetBranch, preview.lease);
        if (request.current === id) await refresh(true);
      } else {
        const result = await controller.previewWorkspaceLocalMerge(workspaceId, sessionId, target);
        if (request.current !== id) return;
        if (result.state === "ready" && (result.targetBranch !== target || result.sourceBranch !== sourceBranch ||
          result.sourceOid !== sources.headOid || result.targetOid !== candidate.oid)) {
          await refresh(false);
          return;
        }
        setPreview(result);
      }
    } catch (cause) {
      if (request.current === id) setError(cause instanceof Error ? cause.message : t("workspace.localMergeBlocked"));
    } finally { if (request.current === id) setPending(false); }
  };
  return <section className="review-write-panel" aria-label={t("workspace.localMergeTitle")}>
    <header><strong>{t("workspace.localMergeTitle")}</strong></header>
    <div className="review-write-actions">
      <SelectControl aria-label={t("workspace.localMergeTarget")} value={candidate ? target : ""} disabled={disabled || pending}
        onChange={event => setTarget(event.target.value)}>
        <option value="">{t("workspace.localMergeTarget")}</option>
        {candidates.map(item => <option value={item.refName} key={item.refName}>{item.refName}</option>)}
      </SelectControl>
      <Button disabled={disabled || pending || !candidate} onClick={() => void run(false)}>{t("workspace.localMergePreview")}</Button>
      {pending && <Spinner label={t("workspace.reviewWritePending")} />}
    </div>
    {preview?.state === "ready" && <>
      <p>{preview.sourceBranch} → {preview.targetBranch}</p>
      <code>{preview.targetOid.slice(0, 10)} → {preview.sourceOid.slice(0, 10)}</code>
      <p>{t("workspace.localMergeSummary", { commits: preview.commitCount, files: preview.fileCount })}</p>
      {preview.excludesUncommitted && <p className="review-source-warning">{t("workspace.localMergeExcluded")}</p>}
      <Button tone="primary" disabled={disabled || pending} onClick={() => void run(true)}>{t("workspace.localMergeConfirm")}</Button>
    </>}
    {preview && preview.state !== "ready" && <div role="status">
      <p>{t(preview.state === "current" ? "workspace.localMergeCurrent" : preview.state === "dirty" ? "workspace.localMergeDirty"
        : preview.state === "diverged" ? "workspace.localMergeDiverged" : preview.state === "operation" ? "workspace.localMergeOperation"
          : preview.state === "conflict" ? "workspace.localMergeConflict" : "workspace.localMergeBlocked")}</p>
      {preview.state === "conflict" && <ul>{preview.conflictPaths.map(path => <li key={path}><code>{path}</code></li>)}</ul>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
