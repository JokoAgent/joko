import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type {
  TargetDescriptor,
  WorkspaceChangeSetProjection,
  WorkspaceDescriptorProjection,
  WorkspaceDiffProjection,
  WorkspaceEntryProjection,
  WorkspaceFileRevisionProjection,
  WorkspaceGitFileStatusProjection,
  WorkspaceGitProjection
} from "@joko/core";
import { readWorkerWorkspaceBinding, type OperationalStore } from "@joko/store";
import type { GitSafetyCoordinator, GitSafetyTurnBoundaryInput, ProjectGitBootstrap } from "@joko/git-safety";

import type { WorkspaceRunCapture } from "./session-host.js";
import type { HistoryRewindScope, SnapshotFile, WorkspaceChangeSetRecord, WorkspaceChangeSetService } from "./workspace-change-set.js";
import type { GitState, WorkspaceRegistration, WorkspaceService } from "./workspace-service.js";

export function matchesHistoryWorkspace(original: WorkspaceRegistration, current: WorkspaceRegistration | undefined,
  scope: HistoryRewindScope): boolean {
  const identity = (root: string) => process.platform === "win32" ? resolve(root).toLocaleLowerCase("en-US") : resolve(root);
  return original.trusted && !original.remote && original === current && scope.workspaceId === original.id
    && identity(scope.workspaceRoot) === identity(original.root);
}

interface RunCaptureReference {
  readonly baselineId: string;
  readonly changeSetId: string;
  readonly workspaceId: string;
  readonly dialogueAnchor?: import("@joko/core").NativeNavigationAnchor;
}

export type WorkspaceRunOutputReadiness = "pending" | "ready" | "unavailable";
interface RunOutputSeal {
  readonly version: 1;
  readonly sessionId: string;
  readonly runId: string;
  readonly queueItemId?: string;
  readonly changeSetId?: string;
  readonly state: WorkspaceRunOutputReadiness;
}
export interface WorkspaceRunOutput {
  readonly readiness: WorkspaceRunOutputReadiness;
  readonly changes: readonly { readonly path: string; readonly status: "added" | "modified" | "deleted" | "renamed" }[];
}

/** The Run owns initialization only for its unchanged, ordinary local project. */
export async function prepareRunProjectGit(
  store: OperationalStore,
  bootstrap: Pick<ProjectGitBootstrap, "ensure">,
  input: GitSafetyTurnBoundaryInput
): Promise<void> {
  const session = store.getSession(input.sessionId);
  const target = store.getTarget(session.descriptor.targetId);
  const run = store.getRun(input.runId);
  if (session.descriptor.deletedAt !== undefined || session.descriptor.archived ||
      session.descriptor.worktree !== undefined || session.descriptor.remoteWorkspace !== undefined ||
      target.descriptor.managed || target.descriptor.remoteWorkspace !== undefined ||
      target.descriptor.workspaceRoot !== input.workspaceRoot || run.descriptor.sessionId !== input.sessionId ||
      (run.descriptor.state !== "running" && run.descriptor.state !== "queued")) return;
  const assertCurrent = (): void => {
    const current = store.getSession(input.sessionId);
    const currentTarget = store.getTarget(target.descriptor.id);
    const currentRun = store.getRun(input.runId);
    if (current.descriptor.targetId !== target.descriptor.id ||
        current.descriptor.binding.generation !== session.descriptor.binding.generation ||
        current.descriptor.deletedAt !== undefined || current.descriptor.archived ||
        current.descriptor.worktree !== undefined || current.descriptor.remoteWorkspace !== undefined ||
        currentTarget.revision !== target.revision || currentRun.descriptor.sessionId !== input.sessionId ||
        currentRun.descriptor.state !== run.descriptor.state) {
      throw new Error("Project Git initialization authority changed.");
    }
  };
  assertCurrent();
  await bootstrap.ensure({ workspaceRoot: input.workspaceRoot, assertCurrent });
  assertCurrent();
}

export class DurableWorkspaceRunCapture implements WorkspaceRunCapture {
  readonly #store: OperationalStore;
  readonly #changes: WorkspaceChangeSetService;
  readonly #workspaceService: WorkspaceService | undefined;
  readonly #gitSafety: GitSafetyCoordinator | undefined;
  readonly #afterFlights = new Map<string, Promise<void>>();

  constructor(
    store: OperationalStore,
    changes: WorkspaceChangeSetService,
    workspaceService?: WorkspaceService,
    gitSafety?: GitSafetyCoordinator
  ) {
    this.#store = store;
    this.#changes = changes;
    this.#workspaceService = workspaceService;
    this.#gitSafety = gitSafety;
  }

  async captureBeforeRun(input: { readonly sessionId: string; readonly runId: string; readonly target: TargetDescriptor; readonly navigationAnchor?: import("@joko/core").NativeNavigationAnchor }): Promise<void> {
    this.outputSeal(input.sessionId, input.runId);
    const queue = this.#store.findQueueItemByRunId(input.sessionId, input.runId);
    this.saveOutputSeal({ version: 1, sessionId: input.sessionId, runId: input.runId, state: "pending",
      ...(queue === undefined ? {} : { queueItemId: queue.id }) });
    try {
      if (input.target.remoteWorkspace === undefined) {
        await this.#gitSafety?.onTurnStart({
          sessionId: input.sessionId,
          runId: input.runId,
          workspaceRoot: input.target.workspaceRoot
        }).catch(() => undefined);
      }
      if (this.reference(input.sessionId, input.runId) !== undefined) return;
      const workspaceId = workspaceIdFor(this.#store, input.target, input.sessionId);
      const baseline = await this.#changes.captureBaseline(workspaceId, input.target.workspaceRoot, input.navigationAnchor);
      this.#store.setSetting("session", input.sessionId, referenceKey(input.runId), {
        baselineId: baseline.id,
        changeSetId: stableChangeSetId(input.runId),
        workspaceId,
        ...(input.navigationAnchor === undefined ? {} : { dialogueAnchor: input.navigationAnchor })
      } satisfies RunCaptureReference);
    } catch (error) {
      this.saveOutputSeal({ version: 1, sessionId: input.sessionId, runId: input.runId, state: "unavailable",
        ...(queue === undefined ? {} : { queueItemId: queue.id }) });
      throw error;
    }
  }

  async captureAfterRun(input: { readonly sessionId: string; readonly runId: string; readonly target: TargetDescriptor }): Promise<void> {
    const key = JSON.stringify([input.sessionId, input.runId]);
    const pending = this.#afterFlights.get(key); if (pending !== undefined) return pending;
    const flight = this.captureSettledRun(input); this.#afterFlights.set(key, flight);
    try { await flight; } finally { if (this.#afterFlights.get(key) === flight) this.#afterFlights.delete(key); }
  }

  private async captureSettledRun(input: { readonly sessionId: string; readonly runId: string; readonly target: TargetDescriptor }): Promise<void> {
    const previous = this.outputSeal(input.sessionId, input.runId);
    if (previous?.state === "ready" && previous.changeSetId !== undefined
      && this.#store.hasVisibleWorkspaceDiff(input.sessionId, previous.changeSetId)) return;
    try {
      if (input.target.remoteWorkspace === undefined) {
        await this.#gitSafety?.onTurnSettled({
          sessionId: input.sessionId,
          runId: input.runId,
          workspaceRoot: input.target.workspaceRoot
        }).catch(() => undefined);
      }
      const reference = this.reference(input.sessionId, input.runId);
      if (reference === undefined) {
        this.saveOutputSeal({ version: 1, sessionId: input.sessionId, runId: input.runId, state: "unavailable",
          ...(previous?.queueItemId === undefined ? {} : { queueItemId: previous.queueItemId }) });
        return;
      }
      let changeSet = await this.#changes.getChangeSet(reference.changeSetId);
      changeSet ??= await this.#changes.captureChangeSet(reference.baselineId, input.sessionId, input.runId, reference.changeSetId);
      if (changeSet.sessionId !== input.sessionId || changeSet.runId !== input.runId || changeSet.baselineId !== reference.baselineId
        || changeSet.id !== reference.changeSetId || changeSet.workspaceId !== reference.workspaceId) throw new Error("Workspace Run capture authority changed.");
      const session = this.#store.getSession(input.sessionId);
      const target = this.#store.getTarget(session.descriptor.targetId);
      const git = await this.captureGitProjection(reference.workspaceId);
      this.#store.transaction((store) => {
        const queueItemId = previous?.queueItemId ?? store.findQueueItemByRunId(input.sessionId, input.runId)?.id;
        const queue = queueItemId === undefined ? undefined : store.getQueueItem(queueItemId);
        const accepted = queue?.sessionId === input.sessionId && queue.runId === input.runId && queue.backendAcceptedAt !== undefined;
        if (accepted && store.hasOverlappingUserWorkspaceInput({ sessionId: input.sessionId, runId: input.runId,
          startedAt: store.getRun(input.runId).descriptor.startedAt ?? queue.backendAcceptedAt!, capturedAt: changeSet.capturedAt })) {
          // Both native occurrences can write during one workspace scan.
          // Keep the private capture and withhold the original Run's output.
          this.saveOutputSeal({ version: 1, sessionId: input.sessionId, runId: input.runId, queueItemId: queue.id, state: "unavailable" });
          return;
        }
        this.saveOutputSeal({ version: 1, sessionId: input.sessionId, runId: input.runId,
          ...(queueItemId === undefined ? {} : { queueItemId }), changeSetId: changeSet.id,
          state: accepted && changeSet.complete ? "ready" : "unavailable" });
        if (store.hasVisibleWorkspaceDiff(input.sessionId, changeSet.id)) return;
        store.appendEvent({
          backendId: session.descriptor.backendId,
          targetId: session.descriptor.targetId,
          sessionId: input.sessionId,
          runId: input.runId,
          generation: session.descriptor.binding.generation,
          traceId: randomUUID(),
          payload: {
            type: "workspace_diff",
            changeSetId: changeSet.id,
            summary: `${changeSet.changes.length} workspace file${changeSet.changes.length === 1 ? "" : "s"} changed`,
            changeSet: projectChangeSet(changeSet),
            diff: projectDiff(changeSet),
            workspace: {
              workspaceId: reference.workspaceId,
              targetId: target.descriptor.id,
              displayName: target.descriptor.displayName,
              kind: target.descriptor.managed ? "managed_dialogue" : "user_project",
              serverPathDisplay: "",
              trusted: target.descriptor.trusted,
              ...(git === undefined ? {} : { git }),
              revision: target.revision.toString(10),
              generation: String(session.descriptor.binding.generation),
              updatedAt: target.updatedAt
            } satisfies WorkspaceDescriptorProjection,
            entriesRevision: store.health().revision.toString(10),
            upsertedEntries: projectUpsertedEntries(changeSet),
            removedRelativePaths: changeSet.changes
              .filter((change) => change.kind === "deleted")
              .map((change) => change.path)
          }
        });
      });
    } catch (error) {
      this.saveOutputSeal({ version: 1, sessionId: input.sessionId, runId: input.runId, state: "unavailable",
        ...(previous?.queueItemId === undefined ? {} : { queueItemId: previous.queueItemId }) });
      throw error;
    }
  }

  /** Reads only durable accepted/sealed metadata; never scans a workspace. */
  async readRunOutput(sessionId: string, runId: string): Promise<WorkspaceRunOutput> {
    const unavailable: WorkspaceRunOutput = { readiness: "unavailable", changes: [] };
    const seal = this.outputSeal(sessionId, runId);
    if (seal === undefined) return unavailable;
    if (seal.state === "pending") return { readiness: "pending", changes: [] };
    if (seal.queueItemId === undefined || seal.changeSetId === undefined) return unavailable;
    const queue = this.#store.getQueueItem(seal.queueItemId), run = this.#store.getRun(runId);
    if (queue.sessionId !== sessionId || queue.runId !== runId || queue.backendAcceptedAt === undefined || run.descriptor.sessionId !== sessionId) return unavailable;
    const changeSet = await this.#changes.getChangeSet(seal.changeSetId);
    const current = this.outputSeal(sessionId, runId);
    if (current === undefined || current.state !== seal.state || current.queueItemId !== seal.queueItemId || current.changeSetId !== seal.changeSetId) return unavailable;
    const reference = this.reference(sessionId, runId);
    if (changeSet === undefined || reference === undefined || changeSet.id !== reference.changeSetId
      || changeSet.baselineId !== reference.baselineId || changeSet.sessionId !== sessionId || changeSet.runId !== runId
      || changeSet.workspaceId !== reference.workspaceId || !this.#store.hasVisibleWorkspaceDiff(sessionId, changeSet.id)
      || !Array.isArray(changeSet.changes) || changeSet.changes.some(change => !isRecord(change)
        || typeof change["path"] !== "string" || !["created", "updated", "deleted"].includes(String(change["kind"])))) return unavailable;
    if (this.#store.hasOverlappingUserWorkspaceInput({ sessionId, runId,
      startedAt: run.descriptor.startedAt ?? queue.backendAcceptedAt, capturedAt: changeSet.capturedAt })) return unavailable;
    return { readiness: seal.state === "ready" && changeSet.complete === true ? "ready" : "unavailable",
      changes: changeSet.changes.map(change => ({ path: change.path,
        status: change.kind === "created" ? "added" : change.kind === "deleted" ? "deleted" : "modified" })) };
  }

  private outputSeal(sessionId: string, runId: string): RunOutputSeal | undefined {
    const value = this.#store.findSetting<unknown>("session", sessionId, outputSealKey(runId))?.value;
    if (value === undefined) return undefined;
    if (!isRecord(value) || value["version"] !== 1 || value["sessionId"] !== sessionId || value["runId"] !== runId
      || !["pending", "ready", "unavailable"].includes(String(value["state"]))
      || Object.keys(value).some(key => !["version", "sessionId", "runId", "queueItemId", "changeSetId", "state"].includes(key))
      || ["queueItemId", "changeSetId"].some(key => value[key] !== undefined && (typeof value[key] !== "string" || value[key] === ""))
      || value["state"] === "ready" && (value["queueItemId"] === undefined || value["changeSetId"] === undefined)) {
      throw new Error("Workspace Run output seal is unavailable.");
    }
    return value as unknown as RunOutputSeal;
  }

  private saveOutputSeal(value: RunOutputSeal): void {
    // A late failed capture cannot overwrite an already committed seal.
    if (this.outputSeal(value.sessionId, value.runId)?.state === "ready") return;
    this.#store.setSetting("session", value.sessionId, outputSealKey(value.runId), value);
  }

  abortRun(input: { readonly sessionId: string; readonly runId: string }): void {
    this.#gitSafety?.abortTurn(input);
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.#gitSafety?.closeSession(sessionId);
  }

  private async captureGitProjection(workspaceId: string): Promise<WorkspaceGitProjection | undefined> {
    if (this.#workspaceService === undefined) return undefined;
    try {
      return projectGit(await this.#workspaceService.gitState(workspaceId));
    } catch {
      // The durable file delta remains authoritative when Git is unavailable.
      return undefined;
    }
  }

  private reference(sessionId: string, runId: string): RunCaptureReference | undefined {
    return this.#store.findSetting<RunCaptureReference>("session", sessionId, referenceKey(runId))?.value;
  }
}

function projectChangeSet(changeSet: WorkspaceChangeSetRecord): WorkspaceChangeSetProjection {
  return {
    changeSetId: changeSet.id,
    workspaceId: changeSet.workspaceId,
    sessionId: changeSet.sessionId,
    runId: changeSet.runId,
    turnId: changeSet.runId,
    baselineId: changeSet.baselineId,
    changes: changeSet.changes.map((change) => ({
      relativePath: change.path,
      kind: change.kind,
      ...(change.before === undefined ? {} : { beforeRevision: projectFileRevision(change.before) }),
      ...(change.after === undefined ? {} : { afterRevision: projectFileRevision(change.after) })
    })),
    completeBaseline: changeSet.complete,
    gaps: changeSet.gaps.map((gap) => redactWorkspaceRoot(gap, changeSet.workspaceRoot)),
    capturedAt: changeSet.capturedAt
  };
}

function projectDiff(changeSet: WorkspaceChangeSetRecord): WorkspaceDiffProjection {
  return {
    workspaceId: changeSet.workspaceId,
    files: changeSet.changes.map((change) => ({
      relativePath: change.path,
      status: change.kind === "created" ? "added" : change.kind === "deleted" ? "deleted" : "modified",
      binary: false
    })),
    // Run events intentionally carry metadata-only diffs; file content remains
    // behind the authenticated workspace/blob APIs.
    truncated: changeSet.changes.length > 0 || !changeSet.complete
  };
}

function projectUpsertedEntries(changeSet: WorkspaceChangeSetRecord): readonly WorkspaceEntryProjection[] {
  return changeSet.changes.flatMap((change) => {
    if (change.after === undefined) return [];
    const path = change.path;
    return [{
      workspaceId: changeSet.workspaceId,
      relativePath: path,
      displayName: path.split("/").at(-1) ?? path,
      kind: "regular" as const,
      revision: projectFileRevision(change.after),
      generated: isGeneratedPath(path),
      ignored: false,
      hidden: path.split("/").some((part) => part.startsWith(".")),
      mediaType: mediaTypeForPath(path)
    }];
  });
}

function projectFileRevision(file: SnapshotFile): WorkspaceFileRevisionProjection {
  return {
    sha256Hex: file.sha256,
    byteSize: file.byteLength,
    modifiedAt: Math.trunc(file.modifiedAt),
    opaqueRevision: `${file.sha256}:${file.byteLength}:${Math.trunc(file.modifiedAt)}`
  };
}

function projectGit(state: GitState): WorkspaceGitProjection {
  return {
    repository: state.repository,
    ...(state.branch === undefined ? {} : { branchName: state.branch }),
    ...(state.head === undefined ? {} : { headCommit: state.head }),
    detachedHead: state.repository && state.branch === undefined,
    dirty: state.dirty,
    operationInProgress: false,
    changes: state.changes.map((change) => ({
      relativePath: change.path,
      ...(change.originalPath === undefined ? {} : { oldRelativePath: change.originalPath }),
      indexStatus: gitStatus(change.index),
      workingTreeStatus: gitStatus(change.worktree),
      binary: false
    }))
  };
}

function gitStatus(code: string): WorkspaceGitFileStatusProjection {
  switch (code) {
    case "A": return "added";
    case "M": return "modified";
    case "D": return "deleted";
    case "R": return "renamed";
    case "C": return "copied";
    case "?": return "untracked";
    case "!": return "ignored";
    case "U": return "conflicted";
    case " ": return "unmodified";
    default: return "unspecified";
  }
}

function redactWorkspaceRoot(value: string, workspaceRoot: string): string {
  const normalizedRoot = workspaceRoot.replace(/\\/gu, "/").replace(/\/+$/u, "");
  return value.replace(/\\/gu, "/").split(normalizedRoot).join("[workspace]");
}

function isGeneratedPath(path: string): boolean {
  return path.split("/").some((part) => ["node_modules", "dist", "build", ".git", ".next", "coverage"].includes(part));
}

function mediaTypeForPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".html")) return "text/html";
  if (lower.endsWith(".css")) return "text/css";
  if (/\.(?:md|txt|ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|c|cc|cpp|h|hpp|yaml|yml|toml|xml|svg)$/u.test(lower)) return "text/plain";
  if (lower.endsWith(".png")) return "image/png";
  if (/\.jpe?g$/u.test(lower)) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  return "application/octet-stream";
}

function referenceKey(runId: string): string {
  return `workspace_capture.${runId}`;
}

/** Rewinds may only consume the output of the originally accepted prompt.
 * A private capture can also exist for an overlapping or unaccepted run. */
export function historyRunCapture(store: OperationalStore, sessionId: string, runId: string, workspaceId: string) {
  const seal = store.findSetting<RunOutputSeal>("session", sessionId, outputSealKey(runId))?.value;
  const reference = store.findSetting<RunCaptureReference>("session", sessionId, referenceKey(runId))?.value;
  if (seal?.state !== "ready" || seal.version !== 1 || seal.sessionId !== sessionId || seal.runId !== runId
    || !seal.queueItemId || seal.changeSetId !== stableChangeSetId(runId) || reference?.workspaceId !== workspaceId
    || reference.changeSetId !== seal.changeSetId || !store.hasVisibleWorkspaceDiff(sessionId, reference.changeSetId)) return undefined;
  const queue = store.getQueueItem(seal.queueItemId);
  if (queue.sessionId !== sessionId || queue.runId !== runId || queue.backendAcceptedAt === undefined) return undefined;
  return { queue, capture: { runId, changeSetId: reference.changeSetId, baselineId: reference.baselineId } };
}

function outputSealKey(runId: string): string { return `workspace_output_seal.${runId}`; }

function stableChangeSetId(runId: string): string {
  return `change-${createHash("sha256").update(runId).digest("hex").slice(0, 32)}`;
}

export function workspaceIdFor(store: OperationalStore, target: TargetDescriptor, sessionId: string): string {
  const worker = readWorkerWorkspaceBinding(store, sessionId);
  if (worker !== undefined) return worker.workspaceId;
  const isolated = store.getSession(sessionId).descriptor.worktree;
  if (isolated !== undefined) return isolated.workspaceId;
  const metadata = store.getTarget(target.id).metadata;
  if (isRecord(metadata) && typeof metadata["workspaceId"] === "string" && metadata["workspaceId"].trim() !== "") {
    return metadata["workspaceId"];
  }
  return target.id;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
