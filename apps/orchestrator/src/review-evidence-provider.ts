import { isInternalContinuation } from "@joko/core";
import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import type { BlobRef, MessageBlock, SessionDescriptor } from "@joko/core";
import { readWorkerWorkspaceBinding, type OperationalStore, type StoredTarget, type WorkerWorkspaceBinding } from "@joko/store";
import { extractPdfText, PDF_TEXT_MAX_BYTES, PdfTextExtractionError, type PdfTextWorkerResult } from "@joko/tool-document";
import type { ArtifactStore } from "./artifact-store.js";
import { readGitPatchPaths } from "./git-patch-paths.js";
import {
  collectSessionTouchedDirs,
  loadAdditionalReviewRepositories,
  type LoadedAdditionalReviewRepository
} from "./review-additional-repositories.js";
import type { ReviewEvidenceProvider } from "./review-coordinator.js";
import {
  isSensitiveReviewPath,
  MAX_REVIEW_SOURCE_DIFFS,
  type BuildReviewEvidenceInput,
  type ReviewSourceArtifact,
  type ReviewSourceBranchEvidence,
  type ReviewSourceDiffEvidence,
  type ReviewSourceFileSnapshot
} from "./review-evidence.js";
import { MAX_REVIEW_ATTACHMENTS, type StartReviewRequest } from "./review-types.js";
import { isCanonicalWorkspaceRelativePath, MAX_REVIEW_ARTIFACT_EXCERPT_CHARACTERS } from "./review-prompt.js";
import type { WorkspaceChange, WorkspaceChangeSetRecord, WorkspaceChangeSetService } from "./workspace-change-set.js";
import type { GitState, WorkspaceGitDiff, WorkspaceService } from "./workspace-service.js";
import { listAllVisibleSessionEvents } from "./operational-pagination.js";
import { workerWorkspaceTarget } from "./collaboration-worker-workspace.js";

const MAX_ARTIFACT_EXCERPT_BYTES = 48_000;
const MAX_REVIEW_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_REVIEW_ARTIFACT_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_SELECTED_FILE_BYTES = 32 * 1024 * 1024;
const MAX_SELECTED_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_SELECTED_PATHS = 20_000;
const MAX_REVIEW_PDF_FILES = 4;
const MAX_PATCH_CHARACTERS = 2_000_000;

export type ReviewEvidenceCaptureCode = "source-busy" | "nothing-to-review" | "artifact-unavailable" | "source-changed";

/** Publicly mappable error with no service path, evidence body, or credential text. */
export class ReviewEvidenceCaptureError extends Error {
  constructor(readonly code: ReviewEvidenceCaptureCode, message: string) {
    super(message);
    this.name = "ReviewEvidenceCaptureError";
  }
}

export interface DurableReviewEvidenceProviderOptions {
  readonly store: OperationalStore;
  readonly workspaces: WorkspaceService;
  readonly workspaceChanges: WorkspaceChangeSetService;
  readonly artifacts: ArtifactStore;
  readonly extraDirectories?: { readonly listForTarget: (targetId: string) => readonly { readonly path: string }[] };
  readonly resolveAdditionalRepoRoot?: (dir: string) => Promise<string | null>;
  readonly additionalRepoChangedSince?: (
    repoRoot: string,
    repo: Pick<LoadedAdditionalReviewRepository, "workspace" | "branch">,
    since: number | null
  ) => Promise<boolean>;
  readonly pdfText?: (data: Uint8Array, maxChars: number) => Promise<PdfTextWorkerResult>;
}

/** Captures transient Review evidence for the durable seal. */
export class DurableReviewEvidenceProvider implements ReviewEvidenceProvider {
  readonly #store: OperationalStore;
  readonly #workspaces: WorkspaceService;
  readonly #workspaceChanges: WorkspaceChangeSetService;
  readonly #artifacts: ArtifactStore;
  readonly #extraDirectories?: DurableReviewEvidenceProviderOptions["extraDirectories"];
  readonly #resolveAdditionalRepoRoot?: DurableReviewEvidenceProviderOptions["resolveAdditionalRepoRoot"];
  readonly #additionalRepoChangedSince?: DurableReviewEvidenceProviderOptions["additionalRepoChangedSince"];
  readonly #pdfText: (data: Uint8Array, maxChars: number) => Promise<PdfTextWorkerResult>;

  constructor(options: DurableReviewEvidenceProviderOptions) {
    this.#store = options.store;
    this.#workspaces = options.workspaces;
    this.#workspaceChanges = options.workspaceChanges;
    this.#artifacts = options.artifacts;
    this.#extraDirectories = options.extraDirectories;
    this.#resolveAdditionalRepoRoot = options.resolveAdditionalRepoRoot;
    this.#additionalRepoChangedSince = options.additionalRepoChangedSince;
    this.#pdfText = options.pdfText ?? extractPdfText;
  }

  async capture(
    request: StartReviewRequest,
    purpose: "start" | "reobserve" = "start",
    focusedWorkspaceFile?: string
  ): Promise<BuildReviewEvidenceInput> {
    assertSourceIdle(this.#store, request.sourceSessionId);
    const source = this.#store.getSession(request.sourceSessionId);
    const target = this.#store.getTarget(source.descriptor.targetId);
    const worker = readWorkerWorkspaceBinding(this.#store, request.sourceSessionId);
    const registration = exactWorkspaceRegistration(this.#store, source.descriptor, target, this.#workspaces, worker);
    const events = listAllVisibleSessionEvents(this.#store, request.sourceSessionId);
    const visible = visibleMessages(events);
    const supersededProgress = supersededPiToolMessages(events, visible);
    const messages = visible.map((event, ordinal) => ({
      id: event.id,
      ordinal,
      role: event.payload.role,
      text: event.payload.blocks.flatMap((block) => block.kind === "text" ? [block.text] : []).join(""),
      ...(supersededProgress.has(event.id) ? { omitFromContext: true as const } : {})
    }));

    const git = await this.#workspaces.gitState(registration.id).catch(() => {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "Review workspace Git identity is unavailable.");
    });
    const workingDiff = git.repository
      ? await this.#workspaces.gitDiff(registration.id).catch(() => {
          throw new ReviewEvidenceCaptureError("artifact-unavailable", "Review workspace changes are unavailable.");
        })
      : undefined;
    let branch: ReviewSourceBranchEvidence | null = null;
    let branchDiff: WorkspaceGitDiff | undefined;
    let branchUnavailableReason: string | undefined;
    let branchPatchCharacters = 0;
    if (git.repository) {
      try {
        // WorkspaceService resolves the configured default/upstream base and
        // returns immutable base/head/merge-base fences.
        const comparison = await this.#workspaces.gitReviewDiff(registration.id, { source: "branch" });
        const limit = git.dirty ? Math.floor(MAX_PATCH_CHARACTERS / 2) : MAX_PATCH_CHARACTERS;
        const budget = { remaining: limit };
        const diffs = unifiedDiffEvidence(comparison.comparison, "branch", budget);
        branch = {
          baseRefLabel: comparison.resolvedBaseRef ?? comparison.baseRevision ?? "default branch",
          fileCount: uniqueDiffPaths(diffs).size,
          diffs
        };
        branchDiff = comparison;
        branchPatchCharacters = limit - budget.remaining;
      } catch {
        branchUnavailableReason = "The default or upstream branch comparison is unavailable.";
      }
    }
    if (git.dirty && branchDiff !== undefined && (branchDiff.headRevision !== git.head || branchDiff.headRevision !== workingDiff?.headRevision)) {
      throw new ReviewEvidenceCaptureError("source-changed", "Review branch and worktree evidence no longer share the same HEAD.");
    }
    const workspaceDiffs = git.repository
      ? dirtyEvidence(git, workingDiff!, { remaining: MAX_PATCH_CHARACTERS - branchPatchCharacters })
      : [];

    const latestChangeSet = (await this.#workspaceChanges.listChangeSets({
      workspaceId: registration.id,
      sessionId: request.sourceSessionId
    }))[0];
    // Turn change-set is fallback evidence only when Git has no review target.
    const selectedChangeSet = !git.dirty && (branch?.fileCount ?? 0) === 0 ? latestChangeSet : undefined;
    if (selectedChangeSet?.complete === false) {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "The selected turn change-set is incomplete.");
    }
    const changeSetEvidence = selectedChangeSet === undefined ? null : {
      state: "complete" as const,
      diffs: selectedChangeSet.changes.map(changeSetEvidenceItem),
      incompleteReasons: []
    };

    const selectedPaths = new Set<string>();
    for (const change of git.changes) { if (change.index === "?" && change.path.endsWith("/")) continue;
      addReviewPath(selectedPaths, change.path);
      if (change.originalPath !== undefined) addReviewPath(selectedPaths, change.originalPath);
    }
    for (const diff of branch?.diffs ?? []) {
      addReviewPath(selectedPaths, diff.relativePath);
      if (diff.oldRelativePath !== undefined) addReviewPath(selectedPaths, diff.oldRelativePath);
    }
    for (const change of selectedChangeSet?.changes ?? []) addReviewPath(selectedPaths, change.path);
    const focusCandidate = focusedWorkspaceFile
      ?? request.focus?.trim().replace(/^(['"])(.*)\1$/u, "$2").replace(/^\.\//u, "").normalize("NFC");
    const focusedPath = registration.trusted && registration.remote === undefined && target.descriptor.trusted
      && !source.descriptor.remoteWorkspace && !target.descriptor.remoteWorkspace
      ? await resolveFocusedReviewFile(registration.root, focusCandidate)
      : undefined;
    if (focusedPath !== undefined) selectedPaths.add(focusedPath);
    if (selectedPaths.size > MAX_SELECTED_PATHS) {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "Review selected too many workspace paths.");
    }
    const stagedUpdates = new Set(git.changes.filter(change => change.index === "M" && change.worktree === " " && change.originalPath === undefined)
      .map(change => canonicalReviewPath(change.path)));
    let capturedGitlink = false;
    const readGitlink = async (path: string): Promise<string | undefined> => {
      if (!stagedUpdates.has(path) || !workingDiff?.headRevision || workingDiff.headRevision !== git.head) return undefined;
      try {
        const { headOid, indexOid, checkoutOid } = await this.#workspaces.readStagedGitlink(registration.id, path, workingDiff.headRevision);
        capturedGitlink = true;
        return sha256(JSON.stringify(["gitlink", path, headOid, indexOid, checkoutOid]));
      } catch {
        throw new ReviewEvidenceCaptureError("artifact-unavailable", "A selected Review submodule could not be confirmed.");
      }
    };
    const sortedSelectedPaths = [...selectedPaths].sort((a, b) => a.localeCompare(b, "en-US"));
    const files = registration.remote !== undefined
      ? await hashRemoteSelectedFiles(this.#workspaces, registration.id, sortedSelectedPaths, readGitlink)
      : await hashSelectedFiles(registration.root, sortedSelectedPaths, readGitlink, focusedPath);

    const attachments = collectAttachments(request, visible);
    assertArtifactBudget(attachments.values);
    const artifacts: ReviewSourceArtifact[] = [];
    let pdfFiles = 0;
    let remainingPdfCharacters = MAX_REVIEW_ARTIFACT_EXCERPT_CHARACTERS;
    for (const attachment of attachments.values) {
      const pdf = attachment.kind !== "image" && (attachment.blob.mimeType.toLowerCase() === "application/pdf" ||
        attachment.displayName.toLowerCase().endsWith(".pdf"));
      const artifact = await this.#artifactEvidence(attachment, {
        pdf, enabled: !pdf || pdfFiles++ < MAX_REVIEW_PDF_FILES, maxChars: remainingPdfCharacters
      });
      artifacts.push(artifact);
      if (pdf && artifact.excerpt !== undefined) remainingPdfCharacters -= artifact.excerpt.content.length;
    }
    if (capturedGitlink) {
      const current = await this.#workspaces.gitDiff(registration.id).catch(() => undefined);
      if (current?.repositoryRevision !== workingDiff?.repositoryRevision) {
        throw new ReviewEvidenceCaptureError("source-changed", "The staged Review submodule changed during evidence capture.");
      }
    }
    const assertSourceCurrent = () => {
      assertSourceIdle(this.#store, request.sourceSessionId);
      const currentSource = this.#store.getSession(request.sourceSessionId);
      if (currentSource.descriptor.deletedAt !== source.descriptor.deletedAt ||
          currentSource.descriptor.archived !== source.descriptor.archived ||
          currentSource.descriptor.targetId !== source.descriptor.targetId ||
          currentSource.descriptor.binding.generation !== source.descriptor.binding.generation ||
          currentSource.descriptor.binding.opaqueRef !== source.descriptor.binding.opaqueRef ||
          currentSource.descriptor.binding.nativeSessionId !== source.descriptor.binding.nativeSessionId ||
          this.#store.getTarget(target.descriptor.id).revision !== target.revision) {
        throw new ReviewEvidenceCaptureError("source-changed", "Review source authority changed during evidence capture.");
      }
      const currentWorker = readWorkerWorkspaceBinding(this.#store, request.sourceSessionId);
      if (JSON.stringify(currentWorker) !== JSON.stringify(worker) || currentSource.descriptor.worktree?.leaseId !== source.descriptor.worktree?.leaseId) {
        throw new ReviewEvidenceCaptureError("source-changed", "The source task's workspace changed during evidence capture.");
      }
      const current = exactWorkspaceRegistration(this.#store, currentSource.descriptor, target, this.#workspaces, currentWorker);
      if (current.id !== registration.id || relative(current.root, registration.root) !== ""
        || current.trusted !== registration.trusted || JSON.stringify(current.remote) !== JSON.stringify(registration.remote)) {
        throw new ReviewEvidenceCaptureError("source-changed", "The source workspace registration changed during evidence capture.");
      }
    };
    assertSourceCurrent();
    const localReview = registration.trusted && registration.remote === undefined && target.descriptor.trusted
      && !source.descriptor.remoteWorkspace && !target.descriptor.remoteWorkspace;
    const availableRoots = () => new Set([
      ...this.#workspaces.listRegistrations().filter(item => item.trusted && !item.remote).map(item => item.root),
      ...(this.#extraDirectories?.listForTarget(target.descriptor.id).map(item => item.path) ?? [])
    ]);
    const touchedDirs = localReview ? collectSessionTouchedDirs(events, registration.root) : [];
    const allowedRoots = touchedDirs.length === 0 ? [] : [...availableRoots()].filter(
      root => touchedDirs.some(touched => isWithinRoot(root, touched.dir))
    );
    const assertAdditionalAccess = () => {
      assertSourceCurrent();
      const current = availableRoots();
      if (allowedRoots.some(root => !current.has(root))) {
        throw new ReviewEvidenceCaptureError("source-changed", "Additional Review access changed during evidence capture.");
      }
    };
    const additionalRepos = touchedDirs.length > 0
      ? await loadAdditionalReviewRepositories({
          primaryRoot: registration.root,
          allowedRoots,
          assertCurrent: assertAdditionalAccess,
          touchedDirs,
          ...(this.#resolveAdditionalRepoRoot === undefined ? {} : { resolveRepoRoot: this.#resolveAdditionalRepoRoot }),
          ...(this.#additionalRepoChangedSince === undefined ? {} : { changedSince: this.#additionalRepoChangedSince })
        })
      : { repos: [], skipped: [], uncheckedDirs: 0 };

    const hasContext = messages.some((message) => message.text.trim() !== "");
    const hasFocus = (request.focus?.trim().length ?? 0) > 0;
    const hasChanges = workspaceDiffs.length > 0 || (branch?.fileCount ?? 0) > 0 || (changeSetEvidence?.diffs.length ?? 0) > 0
      || additionalRepos.repos.length > 0;
    if (purpose === "start" && !hasContext && !hasFocus && artifacts.length === 0 && !hasChanges) {
      if (branchUnavailableReason !== undefined) {
        throw new ReviewEvidenceCaptureError("artifact-unavailable", branchUnavailableReason);
      }
      throw new ReviewEvidenceCaptureError("nothing-to-review", "There is no visible evidence to review.");
    }

    return {
      ...(request.focus === undefined ? {} : { focus: request.focus }),
      ...(focusedPath === undefined ? {} : { focusedWorkspaceFile: focusedPath }),
      conversation: {
        sessionId: request.sourceSessionId,
        sessionGeneration: source.descriptor.binding.generation,
        nativeBindingIdentity: sha256(JSON.stringify([
          target.descriptor.id,
          registration.id,
          source.descriptor.binding.opaqueRef,
          source.descriptor.binding.nativeSessionId ?? "",
          ...(worker || source.descriptor.worktree ? [source.descriptor.worktree?.leaseId ?? worker?.inheritedWorktreeLeaseId ?? "", registration.root, target.revision.toString()] : [])
        ])),
        messages
      },
      workspace: {
        workspaceId: registration.id,
        files,
        git: git.repository ? {
          headOid: git.head ?? workingDiff?.headRevision ?? null,
          indexTreeOid: workingDiff === undefined ? null : sha256(workingDiff.index),
          worktreeRevision: workspaceRevision(registration.id, target.descriptor.id, git, workingDiff, branchDiff),
          baseOid: branchDiff?.baseRevision ?? null,
          mergeBaseOid: branchDiff?.mergeBaseRevision ?? null
        } : null,
        changeSet: selectedChangeSet === undefined ? null : {
          id: selectedChangeSet.id,
          revision: changeSetRevision(selectedChangeSet)
        }
      },
      workspaceEvidence: git.repository ? {
        dirty: git.dirty,
        totalFiles: git.changes.length,
        stagedFiles: git.changes.filter((item) => item.index !== " " && item.index !== "?").length,
        unstagedFiles: git.changes.filter((item) => item.worktree !== " ").length,
        untrackedFiles: git.changes.filter((item) => item.index === "?" || item.worktree === "?").length,
        diffs: workspaceDiffs
      } : null,
      ...(branch === null ? {} : { branchEvidence: branch }),
      ...(branchUnavailableReason === undefined ? {} : { branchUnavailableReason }),
      changeSetEvidence,
      ...(additionalRepos.repos.length === 0 ? {} : { additionalRepositories: additionalRepos.repos }),
      ...(additionalRepos.skipped.length === 0 ? {} : { skippedRepositories: additionalRepos.skipped }),
      ...(additionalRepos.uncheckedDirs === 0 ? {} : { uncheckedTaskDirs: additionalRepos.uncheckedDirs }),
      artifacts,
      ...(attachments.omitted ? { artifactsOmitted: true } : {}),
      coverageGaps: [
        ...(git.repository ? [] : ["Workspace is not a Git repository."]),
        ...(branchUnavailableReason === undefined ? [] : [branchUnavailableReason])
      ]
    };
  }

  async #artifactEvidence(attachment: ReviewSourceArtifact, pdf: {
    readonly pdf: boolean; readonly enabled: boolean; readonly maxChars: number;
  }): Promise<ReviewSourceArtifact> {
    try {
      const stored = await this.#artifacts.get(attachment.blob.id);
      if (normalizeSha(stored.sha256) !== normalizeSha(attachment.blob.sha256)
        || stored.byteLength !== attachment.blob.byteLength
        || stored.mimeType.toLowerCase() !== attachment.blob.mimeType.toLowerCase()) throw new Error("identity mismatch");
      // Images, binaries and large files participate in freshness by their
      // actual bytes even when they do not receive a textual prompt excerpt.
      const read = await this.#artifacts.readBlob(attachment.blob);
      if (sha256(read.data) !== normalizeSha(attachment.blob.sha256)) throw new Error("content mismatch");
      if (attachment.kind === "image") return attachment;
      if (pdf.pdf) {
        const visualWarning = "PDF text does not prove page layout, images, forms, signatures or scanned-page coverage.";
        if (!pdf.enabled || pdf.maxChars < 1) return { ...attachment,
          warning: `The bounded PDF count or text limit was reached; this PDF's contents were not read. ${visualWarning}` };
        if (read.data.byteLength > PDF_TEXT_MAX_BYTES) return { ...attachment,
          warning: `PDF exceeds the 20 MiB text extraction limit; its contents were not read. ${visualWarning}` };
        try {
          const extracted = await this.#pdfText(read.data, pdf.maxChars);
          if (extracted.sections.length === 0) return { ...attachment,
            warning: `PDF has no extractable text; its contents were not reviewed. ${visualWarning}` };
          const limited = extracted.clipped || extracted.pagesInspected < extracted.numPages;
          return { ...attachment,
            excerpt: { format: "pdf-text", content: extracted.sections.join("\n\n"),
              coverage: limited ? `Bounded text from ${extracted.pagesInspected} of ${extracted.numPages} pages; later or clipped text is not covered.`
                : `Extractable text from all ${extracted.numPages} pages.` },
            warning: `${visualWarning}${limited ? " PDF text reached the page or character limit." : ""}` };
        } catch (error) {
          return { ...attachment, warning: `${error instanceof PdfTextExtractionError && error.code === "RETIREMENT_UNKNOWN"
            ? "PDF worker exit could not be confirmed; no text was adopted."
            : "PDF text extraction was unavailable; its contents were not read."} ${visualWarning}` };
        }
      }
      if (stored.byteLength > MAX_ARTIFACT_EXCERPT_BYTES) {
        return { ...attachment, warning: "File exceeds the bounded Review excerpt limit." };
      }
      const content = isTextMime(read.mimeType) ? decodeReviewText(read.data) : undefined;
      if (content === undefined) {
        return { ...attachment, warning: "Binary file has no textual Review excerpt." };
      }
      return {
        ...attachment,
        excerpt: {
          format: read.mimeType,
          coverage: "full file",
          content
        }
      };
    } catch {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "A selected Review artifact is unavailable or changed.");
    }
  }
}

function assertArtifactBudget(artifacts: readonly ReviewSourceArtifact[]): void {
  let total = 0;
  for (const artifact of artifacts) {
    if (artifact.blob.byteLength > MAX_REVIEW_ARTIFACT_BYTES) {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "A selected Review artifact exceeds its byte limit.");
    }
    total += artifact.blob.byteLength;
    if (!Number.isSafeInteger(total) || total > MAX_REVIEW_ARTIFACT_TOTAL_BYTES) {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "Selected Review artifacts exceed the aggregate byte limit.");
    }
  }
}

function exactWorkspaceRegistration(store: OperationalStore, source: SessionDescriptor, target: StoredTarget, workspaces: WorkspaceService,
  worker: WorkerWorkspaceBinding | undefined) {
  const registrations = workspaces.listRegistrations();
  const worktree = source.worktree, workspace = worker ?? worktree;
  if (workspace) {
    const registration = registrations.find(item => item.id === workspace.workspaceId);
    if (source.archived || source.deletedAt !== undefined || worktree && (worktree.state !== "active" || worktree.remote !== undefined)
      || source.remoteWorkspace !== undefined || target.descriptor.remoteWorkspace !== undefined || !target.descriptor.trusted
      || registration === undefined || registration.remote !== undefined || !registration.trusted || relative(workspace.path, registration.root) !== "") {
      throw new ReviewEvidenceCaptureError("source-changed", "The source task's exact local workspace is unavailable.");
    }
    if (worktree && store.findPendingSessionLifecycleCleanup(source.id) !== undefined) {
      throw new ReviewEvidenceCaptureError("source-changed", "The source worktree is being retired.");
    }
    if (worker) {
      try { workerWorkspaceTarget(store, source, target.descriptor); }
      catch { throw new ReviewEvidenceCaptureError("source-changed", "The source task's worker workspace is unavailable."); }
      if (worker.inheritedSessionId && store.findPendingSessionLifecycleCleanup(worker.inheritedSessionId) !== undefined) {
        throw new ReviewEvidenceCaptureError("source-changed", "The inherited workspace is being retired.");
      }
    }
    return registration;
  }
  const { metadata } = target;
  const targetId = target.descriptor.id;
  let workspaceId: string | undefined;
  if (metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)) {
    const value = (metadata as Record<string, unknown>)["workspaceId"];
    if (typeof value === "string" && value.trim() !== "") workspaceId = value;
  }
  workspaceId ??= registrations.some((item) => item.id === targetId) ? targetId : undefined;
  const registration = workspaceId === undefined ? undefined : registrations.find((item) => item.id === workspaceId);
  if (registration === undefined) {
    throw new ReviewEvidenceCaptureError("artifact-unavailable", "The source target has no exact workspace registration.");
  }
  return registration;
}

function assertSourceIdle(store: OperationalStore, sessionId: string): void {
  const activeRun = store.listRuns({ sessionId, activeOnly: true, limit: 1 }).length > 0;
  const activeQueue = store.listQueueItems({
    sessionId,
    states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"],
    limit: 1
  }).length > 0;
  if (activeRun || activeQueue) throw new ReviewEvidenceCaptureError("source-busy", "The source task has an active or queued turn.");
}

type ListedEvent = ReturnType<OperationalStore["listEvents"]>[number];
type MessageEvent = ListedEvent & {
  readonly payload: Extract<ListedEvent["payload"], { readonly type: "message_complete" }>;
};

function visibleMessages(events: ListedEvent[]): MessageEvent[] {
  const deleted = new Set(events.flatMap((event) => event.payload.type === "message_deleted" ? event.payload.deletedEventIds : []));
  return events.flatMap((event) => {
    if (
      event.payload.type !== "message_complete"
      || event.payload.partnerPrivateOrigin !== undefined
      || isInternalContinuation(event.payload)
      || deleted.has(event.id)
    ) return [];
    return [event as MessageEvent];
  });
}

function supersededPiToolMessages(events: readonly ListedEvent[], messages: readonly MessageEvent[]): ReadonlySet<string> {
  const settlements = new Map<string, bigint>();
  for (const event of events) {
    if (event.attemptId !== undefined && event.pi?.rpcEventType === "agent_settled"
      && event.payload.type === "done" && event.payload.outcome === "completed") {
      settlements.set(event.attemptId, event.globalCursor);
    }
  }
  const superseded = new Set<string>();
  if (settlements.size === 0) return superseded;
  const hasFinalReply = new Map<string, boolean>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const event = messages[index]!;
    if (event.attemptId === undefined || event.pi?.rpcEventType !== "message_end" || event.payload.role !== "assistant") continue;
    const settlement = settlements.get(event.attemptId);
    if (settlement === undefined || event.globalCursor >= settlement) continue;
    const toolRound = event.payload.blocks.some(block => block.kind === "tool_call");
    const final = hasFinalReply.get(event.attemptId);
    if (final === undefined) {
      hasFinalReply.set(event.attemptId, !toolRound && event.payload.blocks.some(block => block.kind === "text" && block.text.trim() !== ""));
    } else if (final && toolRound) {
      superseded.add(event.id);
    }
  }
  return superseded;
}

function collectAttachments(request: StartReviewRequest, messages: readonly MessageEvent[]): {
  readonly values: readonly ReviewSourceArtifact[];
  readonly omitted: boolean;
} {
  const values: ReviewSourceArtifact[] = request.attachments.map((item) => ({ ...item }));
  const seen = new Set(values.map((item) => item.blob.id));
  let omitted = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const event = messages[index]!;
    for (const block of event.payload.blocks) {
      const artifact = blockAttachment(block);
      if (artifact === undefined || seen.has(artifact.blob.id)) continue;
      if (values.length >= MAX_REVIEW_ATTACHMENTS) {
        omitted = true;
        continue;
      }
      seen.add(artifact.blob.id);
      values.push(artifact);
    }
  }
  return { values, omitted };
}

function blockAttachment(block: MessageBlock): ReviewSourceArtifact | undefined {
  if (block.kind === "image") return { kind: "image", displayName: block.blob.fileName ?? block.alt ?? "image", blob: block.blob };
  if (block.kind === "artifact") return { kind: "file", displayName: block.blob.fileName ?? block.label ?? "artifact", blob: block.blob };
  return undefined;
}

function dirtyEvidence(git: GitState, diff: WorkspaceGitDiff, budget: { remaining: number }): ReviewSourceDiffEvidence[] {
  const staged = unifiedDiffEvidence(diff.index, "staged", budget);
  const unstaged = unifiedDiffEvidence(diff.workingTree, "unstaged", budget);
  const byPath = new Set([...staged, ...unstaged].map((item) => `${item.source}\0${item.relativePath}`));
  for (const change of git.changes) { if (change.index === "?" && change.path.endsWith("/")) continue;
    if (change.index !== " " && change.index !== "?" && !byPath.has(`staged\0${change.path}`)) staged.push(metadataOnlyDiff(change, "staged"));
    if ((change.worktree !== " " || change.index === "?") && !byPath.has(`unstaged\0${change.path}`)) unstaged.push(metadataOnlyDiff(change, "unstaged"));
  }
  return [...staged, ...unstaged];
}

function unifiedDiffEvidence(
  patch: string,
  source: ReviewSourceDiffEvidence["source"],
  budget: { remaining: number }
): ReviewSourceDiffEvidence[] {
  if (patch === "") return [];
  const blocks = patch.split(/(?=^diff --git )/gmu).filter((block) => block.startsWith("diff --git "));
  if (blocks.length > MAX_REVIEW_SOURCE_DIFFS) throw new ReviewEvidenceCaptureError("artifact-unavailable", "Review diff exceeds its file limit.");
  return blocks.map((block) => {
    const lines = block.split(/\r?\n/u);
    const paths = readGitPatchPaths(lines, 0);
    if (paths === undefined) {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "Review diff contains an unsupported path encoding.");
    }
    const oldPath = canonicalReviewPath(paths.oldPath);
    const path = canonicalReviewPath(paths.path);
    const additions = lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
    const deletions = lines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
    const allowed = Math.min(budget.remaining, [...block].length);
    const clipped = [...block].slice(0, allowed).join("");
    budget.remaining -= allowed;
    return {
      relativePath: path,
      ...(oldPath === path ? {} : { oldRelativePath: oldPath }),
      source,
      status: statusFromPatch(block),
      additions,
      deletions,
      ...(clipped === "" ? {} : { patch: clipped }),
      ...(block.includes("GIT binary patch") || block.includes("Binary files ") ? { binary: true } : {})
    };
  });
}

function metadataOnlyDiff(change: GitState["changes"][number], source: "staged" | "unstaged"): ReviewSourceDiffEvidence {
  return {
    relativePath: canonicalReviewPath(change.path),
    ...(change.originalPath === undefined ? {} : { oldRelativePath: canonicalReviewPath(change.originalPath) }),
    source,
    status: `${change.index}${change.worktree}`,
    additions: 0,
    deletions: 0,
    binary: true
  };
}

function changeSetEvidenceItem(change: WorkspaceChange): ReviewSourceDiffEvidence {
  return {
    relativePath: canonicalReviewPath(change.path),
    source: "turn",
    status: change.kind,
    additions: 0,
    deletions: 0,
    binary: true
  };
}

async function hashRemoteSelectedFiles(
  workspaces: WorkspaceService,
  workspaceId: string,
  paths: readonly string[],
  readGitlink: (path: string) => Promise<string | undefined>
): Promise<ReviewSourceFileSnapshot[]> {
  const result: ReviewSourceFileSnapshot[] = [];
  let totalBytes = 0;
  for (const path of paths) {
    if (isSensitiveReviewPath(path)) continue;
    const canonical = canonicalReviewPath(path);
    let preview: Awaited<ReturnType<WorkspaceService["preview"]>>;
    try {
      preview = await workspaces.preview(workspaceId, canonical, 1);
    } catch (error) {
      const code = error !== null && typeof error === "object" ? (error as { readonly code?: unknown }).code : undefined;
      if (isMissingFileError(error) || code === "not_found" || code === "FILE_NOT_FOUND") {
        result.push({ relativePath: canonical, sha256: sha256(`absent\0${canonical}`), byteLength: 0 });
        continue;
      }
      const digest = await readGitlink(canonical);
      if (digest !== undefined) {
        result.push({ relativePath: canonical, sha256: digest, byteLength: 0 });
        continue;
      }
      if (code === "stale") {
        throw new ReviewEvidenceCaptureError("source-changed", "A selected remote Review file changed while reading.");
      }
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "A selected remote Review file is unavailable.");
    }
    if (preview.entry.size > MAX_SELECTED_FILE_BYTES) {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "A selected remote Review file exceeds its byte limit.");
    }
    const expectedRevision = preview.observedRevision ?? preview.entry.revision;
    if (!expectedRevision) {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "A selected remote Review file revision is unavailable.");
    }
    let snapshot: ReviewSourceFileSnapshot;
    try {
      snapshot = await workspaces.materializeFile(workspaceId, canonical, expectedRevision, async (handle, options) => {
        const hash = createHash("sha256");
        let byteLength = 0;
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
          const buf = chunk as Buffer;
          byteLength += buf.byteLength;
          hash.update(buf);
        }
        const digest = hash.digest("hex");
        await options.beforeFinalize({ sha256: digest, byteLength });
        return { relativePath: canonical, sha256: digest, byteLength };
      });
    } catch (error) {
      const code = error !== null && typeof error === "object" ? (error as { readonly code?: unknown }).code : undefined;
      if (code === "stale") {
        throw new ReviewEvidenceCaptureError("source-changed", "A selected remote Review file changed while hashing.");
      }
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "A selected remote Review file could not be hashed safely.");
    }
    totalBytes += snapshot.byteLength;
    if (totalBytes > MAX_SELECTED_TOTAL_BYTES) {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "Review selected files exceed the aggregate byte limit.");
    }
    result.push(snapshot);
  }
  return result;
}

async function hashSelectedFiles(
  root: string,
  paths: readonly string[],
  readGitlink: (path: string) => Promise<string | undefined>,
  focusedPath: string | undefined
): Promise<ReviewSourceFileSnapshot[]> {
  const result: ReviewSourceFileSnapshot[] = [];
  const fileIdentities = new Set<string>();
  let totalBytes = 0;
  for (const path of paths) {
    if (isSensitiveReviewPath(path)) continue;
    const snapshot = await stableFileSnapshot(root, path, readGitlink, fileIdentities, path === focusedPath);
    totalBytes += snapshot.byteLength;
    if (totalBytes > MAX_SELECTED_TOTAL_BYTES) {
      throw new ReviewEvidenceCaptureError("artifact-unavailable", "Review selected files exceed the aggregate byte limit.");
    }
    result.push(snapshot);
  }
  return result;
}

async function stableFileSnapshot(
  root: string,
  path: string,
  readGitlink: (path: string) => Promise<string | undefined>,
  fileIdentities: Set<string>,
  exactPath: boolean
): Promise<ReviewSourceFileSnapshot> {
  const canonical = canonicalReviewPath(path);
  const absolute = resolve(root, ...canonical.split("/"));
  let before: Awaited<ReturnType<typeof lstat>>;
  try {
    before = await lstat(absolute);
  } catch (error) {
    if (isMissingFileError(error)) {
      return { relativePath: canonical, sha256: sha256(`absent\0${canonical}`), byteLength: 0 };
    }
    throw new ReviewEvidenceCaptureError("artifact-unavailable", "A selected Review file is unavailable.");
  }
  if (before.isDirectory()) {
    const digest = await readGitlink(canonical);
    if (digest !== undefined) {
      const after = await lstat(absolute).catch(() => undefined);
      if (!after?.isDirectory() || !sameIdentity(before, after)) {
        throw new ReviewEvidenceCaptureError("source-changed", "A selected Review submodule directory changed while reading.");
      }
      return { relativePath: canonical, sha256: digest, byteLength: 0 };
    }
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1 || before.size > MAX_SELECTED_FILE_BYTES) {
    throw new ReviewEvidenceCaptureError("artifact-unavailable", "A selected Review file is unsafe or exceeds its byte limit.");
  }
  const actual = await realpath(absolute);
  if (exactPath && relative(absolute, actual) !== "") {
    throw new ReviewEvidenceCaptureError("source-changed", "The selected Review focus file changed its canonical path.");
  }
  if (!isWithinRoot(root, actual)) throw new ReviewEvidenceCaptureError("artifact-unavailable", "A selected Review file escaped its workspace root.");
  const handle = await open(actual, "r");
  try {
    const opened = await handle.stat();
    if (!sameIdentity(before, opened)) throw new ReviewEvidenceCaptureError("source-changed", "A selected Review file changed while opening.");
    const identity = opened.ino === 0 ? actual : `${opened.dev}:${opened.ino}`;
    if (fileIdentities.has(identity)) throw new ReviewEvidenceCaptureError("artifact-unavailable", "Selected Review paths refer to the same workspace file.");
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    const afterHandle = await handle.stat();
    const afterPath = await lstat(absolute);
    const afterActual = await realpath(absolute);
    if (!sameIdentity(opened, afterHandle) || !sameIdentity(opened, afterPath) || afterActual !== actual) {
      throw new ReviewEvidenceCaptureError("source-changed", "A selected Review file changed while hashing.");
    }
    fileIdentities.add(identity);
    return { relativePath: canonical, sha256: hash.digest("hex"), byteLength: opened.size };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function sameIdentity(left: Awaited<ReturnType<typeof lstat>>, right: Awaited<ReturnType<typeof lstat>>): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return fromRoot === "" || (!isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`));
}

function isMissingFileError(error: unknown): boolean {
  return error !== null && typeof error === "object"
    && ((error as { readonly code?: unknown }).code === "ENOENT" || (error as { readonly code?: unknown }).code === "ENOTDIR");
}

/** A whole focus line may select an existing file. Prose, external paths and
 * aliases are left as instructions with the original Review permissions. */
async function resolveFocusedReviewFile(root: string, candidate: string | undefined): Promise<string | undefined> {
  if (candidate === undefined || !isCanonicalWorkspaceRelativePath(candidate) || isSensitiveReviewPath(candidate)) return undefined;
  const absolute = resolve(root, candidate);
  const actual = await realpath(absolute).catch(() => undefined);
  if (actual === undefined || relative(absolute, actual) !== "") return undefined;
  const path = relative(root, actual).split(sep).join("/");
  if (!isCanonicalWorkspaceRelativePath(path) || isSensitiveReviewPath(path)) return undefined;
  const entry = await lstat(absolute).catch(() => undefined);
  return entry?.isFile() ? path : undefined;
}

function addReviewPath(target: Set<string>, path: string): void {
  const canonical = canonicalReviewPath(path);
  if (!isSensitiveReviewPath(canonical)) target.add(canonical);
}

function canonicalReviewPath(value: string, platform: NodeJS.Platform = process.platform): string {
  const path = value.normalize("NFC");
  if (path === "" || isAbsolute(path) || (platform === "win32" && path.includes("\\"))
    || path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
    || /[\0\p{Cc}]/u.test(path)) {
    throw new ReviewEvidenceCaptureError("artifact-unavailable", "Review evidence contains an unsafe workspace path.");
  }
  return path;
}

function uniqueDiffPaths(diffs: readonly ReviewSourceDiffEvidence[]): Set<string> {
  return new Set(diffs.map((item) => item.relativePath));
}

function statusFromPatch(block: string): string {
  if (block.includes("new file mode ")) return "created";
  if (block.includes("deleted file mode ")) return "deleted";
  if (block.includes("rename from ")) return "renamed";
  return "modified";
}

function workspaceRevision(
  workspaceId: string,
  targetId: string,
  git: GitState,
  working: WorkspaceGitDiff | undefined,
  branch: WorkspaceGitDiff | undefined
): string {
  return sha256(JSON.stringify({
    workspaceId,
    targetId,
    repository: git.repository,
    branch: git.branch ?? null,
    head: git.head ?? null,
    status: git.changes.map((change) => [change.path, change.originalPath ?? null, change.index, change.worktree]),
    workingRevision: working?.repositoryRevision ?? null,
    branchRevision: branch?.repositoryRevision ?? null,
    base: branch?.baseRevision ?? null,
    mergeBase: branch?.mergeBaseRevision ?? null
  }));
}

function changeSetRevision(value: WorkspaceChangeSetRecord): string {
  return sha256(JSON.stringify({
    id: value.id,
    runId: value.runId,
    complete: value.complete,
    gaps: value.gaps,
    changes: value.changes.map((change) => [
      change.path,
      change.kind,
      change.before?.sha256 ?? null,
      change.before?.byteLength ?? null,
      change.after?.sha256 ?? null,
      change.after?.byteLength ?? null
    ])
  }));
}

function normalizeSha(value: string): string {
  return value.toLowerCase().replace(/^sha256:/u, "");
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isTextMime(value: string): boolean {
  return value.startsWith("text/") || /(?:json|javascript|typescript|xml|yaml|toml|markdown)/iu.test(value);
}

function decodeReviewText(bytes: Uint8Array): string | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xfe) {
    return bytes.includes(0) ? undefined : new TextDecoder("utf-8").decode(bytes);
  }
  try {
    const content = new TextDecoder("utf-16le", { fatal: true }).decode(bytes);
    return content.includes("\0") ? undefined : content;
  } catch {
    return undefined;
  }
}
