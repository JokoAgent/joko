import { clone, create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { ExtraDirectoryAccess, OperationMutationSchema, OperationService, OperationState, ProjectClonePhase, ProjectCreationDraftSchema,
  ProjectImportFailure, ProjectImportState, TargetService, TargetState, parseProjectIcon, parseProjectRepository, projectCreationFolder,
  type GetProjectCreationReviewResponse, type Operation, type ProjectCreationDraft, type ProjectImportJob } from "@joko/contracts";

export type ProjectCreationReceipt = { state: "pending" | "uncertain" | "cancelled" }
  | { state: "failed"; code: string } | { state: "created"; targetId: string };

export interface ProjectCreationClient {
  readonly connectionId: string;
  review(draft: ProjectCreationDraft, signal?: AbortSignal): Promise<GetProjectCreationReviewResponse>;
  submit(operationId: string, draft: ProjectCreationDraft, review: GetProjectCreationReviewResponse, signal?: AbortSignal): Promise<ProjectCreationReceipt>;
  read(operationId: string, signal?: AbortSignal): Promise<ProjectCreationReceipt>;
  list(signal?: AbortSignal): Promise<ProjectImportJob[]>;
  cancel(operationId: string, signal?: AbortSignal): Promise<ProjectImportJob>;
  dismiss(operationId: string, signal?: AbortSignal): Promise<void>;
}

function invalid() { return new Error("The project creation response does not match the reviewed project."); }
function visible(value: string, limit = 4096) {
  return !!value && value.length <= limit && value === value.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
}
function directory(path: string) {
  if (!visible(path)) return false;
  const windows = /^[a-z]:\\/iu.test(path);
  if (windows ? path.includes("/") || path.slice(2).includes(":") : !path.startsWith("/") || path.includes("\\")) return false;
  return !path.slice(windows ? 3 : 1).split(windows ? "\\" : "/").some(part => !part || part === "." || part === "..");
}
function checkDraft(draft: ProjectCreationDraft) {
  if (draft.$unknown?.length || !visible(draft.backendId, 512) || draft.displayName && !visible(draft.displayName, 80)
    || draft.serverPath && (!directory(draft.serverPath) || draft.parentPath)
    || draft.parentPath && !directory(draft.parentPath)
    || draft.projectIcon && !parseProjectIcon(draft.projectIcon)
    || draft.shallow && !draft.repositoryUrl || draft.replaceImportOperationId && (!draft.repositoryUrl || !visible(draft.replaceImportOperationId, 512))
    || draft.repositoryUrl && !parseProjectRepository(draft.repositoryUrl)
    || draft.directories.length > 10 || draft.directories.some(item => item.$unknown?.length || !directory(item.serverPath)
      || item.access !== ExtraDirectoryAccess.READ_ONLY && item.access !== ExtraDirectoryAccess.READ_WRITE)) throw invalid();
}

function checkReview(draft: ProjectCreationDraft, value: GetProjectCreationReviewResponse) {
  const { serverPath, requestedPath, projectsRoot, repositoryUrl, displayName } = value;
  const source = parseProjectRepository(draft.repositoryUrl);
  const slash = serverPath.startsWith("/") ? "/" : "\\";
  const name = serverPath.split(slash).at(-1);
  const parent = serverPath.slice(0, serverPath.lastIndexOf(slash)) || slash;
  const root = parent.endsWith(":") ? parent + "\\" : parent;
  if (value.$unknown?.length || !/^sha256:[0-9a-f]{64}$/u.test(value.reviewKey) || !directory(serverPath) || !directory(requestedPath)
    || !visible(displayName) || displayName !== (draft.displayName || name) || root !== projectsRoot
    || (source?.url ?? "") !== repositoryUrl || value.existingDirectory !== !!draft.serverPath) throw invalid();
  if (draft.serverPath) {
    if (serverPath !== draft.serverPath || requestedPath !== draft.serverPath || !value.requestedPathIsDirectory) throw invalid();
    return;
  }
  const base = projectCreationFolder(draft.displayName || source?.name || "Project");
  if (!directory(projectsRoot) || draft.parentPath && projectsRoot !== draft.parentPath || requestedPath !== projectsRoot + slash + base) throw invalid();
  if (serverPath === requestedPath) {
    if (value.requestedPathIsDirectory) throw invalid();
  } else {
    const tail = /-([1-9]\d{0,3})$/u.exec(name ?? "");
    if (!tail || Number(tail[1]) < 2 || Number(tail[1]) > 1000
      || name !== projectCreationFolder(base.slice(0, 80 - tail[0].length)) + tail[0]) throw invalid();
  }
}

function checkedJob(job: ProjectImportJob | undefined, expected?: string) {
  const draft = job?.draft;
  if (!job || !draft || job.$unknown?.length || !visible(job.operationId, 512) || expected && expected !== job.operationId
    || !directory(job.serverPath) || !draft.repositoryUrl || parseProjectRepository(draft.repositoryUrl)?.url !== draft.repositoryUrl
    || draft.serverPath && draft.serverPath !== job.serverPath || draft.replaceImportOperationId
    || job.startedAtMs <= 0n || job.updatedAtMs < job.startedAtMs
    || job.state < ProjectImportState.CLONING || job.state > ProjectImportState.FAILED
    || (job.state === ProjectImportState.COMPLETED ? !visible(job.targetId, 512) : !!job.targetId)
    || (job.state === ProjectImportState.FAILED ? job.failure < ProjectImportFailure.STALLED_TIMEOUT || job.failure > ProjectImportFailure.CHANGED
      : job.failure !== ProjectImportFailure.UNSPECIFIED || job.exitUnconfirmed)) throw invalid();
  checkDraft(draft);
  if (!draft.serverPath) {
    const slash = job.serverPath.startsWith("/") ? "/" : "\\";
    const parent = job.serverPath.slice(0, job.serverPath.lastIndexOf(slash));
    if (!directory(parent) || draft.parentPath && draft.parentPath !== parent) throw invalid();
    const base = projectCreationFolder(draft.displayName || parseProjectRepository(draft.repositoryUrl)?.name || "Project");
    if (job.serverPath !== parent + slash + base) {
      const tail = /-([1-9]\d{0,3})$/u.exec(job.serverPath);
      if (!tail || Number(tail[1]) < 2 || Number(tail[1]) > 1000
        || job.serverPath !== parent + slash + projectCreationFolder(base.slice(0, 80 - tail[0].length)) + tail[0]) throw invalid();
    }
  }
  const step = job.progress;
  if (step && (step.$unknown?.length || step.phase < ProjectClonePhase.CONNECTING || step.phase > ProjectClonePhase.FILTERING
    || step.percent !== undefined && step.percent > 100
    || step.total !== undefined && (!step.total || (step.done ?? 0n) > step.total)
    || [step.done, step.total, step.bytes, step.bytesPerSecond].some(value => value !== undefined && value > Number.MAX_SAFE_INTEGER))) throw invalid();
  return job;
}

export function reviewedProjectMutation(original: ProjectCreationDraft, review: GetProjectCreationReviewResponse) {
  const draft = clone(ProjectCreationDraftSchema, original);
  checkDraft(draft);
  checkReview(draft, review);
  return create(OperationMutationSchema, { payload: { case: "createReviewedProject", value: {
    draft, reviewKey: review.reviewKey, confirmRepository: !!draft.repositoryUrl, confirmDirectories: !!draft.directories.length
  } } });
}

export function projectCreationReceipt(connectionId: string, id: string, operation?: Operation): ProjectCreationReceipt {
  if (!operation || operation.operationId !== id || operation.connectionId !== connectionId
    || operation.mutation?.payload.case !== "createReviewedProject") throw invalid();
  switch (operation.state) {
    case OperationState.ACCEPTED:
    case OperationState.RUNNING:
    case OperationState.WAITING: return { state: "pending" };
    case OperationState.CANCELLED: return { state: "cancelled" };
    case OperationState.FAILED:
    case OperationState.CONFLICT: return { state: "failed", code: operation.error?.code || "UNKNOWN" };
    case OperationState.SUCCEEDED: {
      const result = operation.result?.payload;
      if (result?.case !== "target" || !visible(result.value.targetId, 512) || result.value.state !== TargetState.ACTIVE
        || !visible(result.value.backendId, 512) || !visible(result.value.workspaceId, 512)
        || result.value.location?.kind.case !== "serviceNode" || !result.value.version?.revision?.value) throw invalid();
      return { state: "created", targetId: result.value.targetId };
    }
    default: throw invalid();
  }
}

export function createProjectCreationClient(transport: Transport, connectionId: string, lifetime: AbortSignal): ProjectCreationClient {
  if (!connectionId) throw invalid();
  const targets = createClient(TargetService, transport), operations = createClient(OperationService, transport);
  const options = (signal?: AbortSignal) => {
    const active = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    active.throwIfAborted();
    return { signal: active, timeoutMs: 20_000 };
  };
  async function read(operationId: string, signal?: AbortSignal): Promise<ProjectCreationReceipt> {
    const scope = options(signal);
    try {
      const response = await operations.getOperation({ operationId }, scope);
      scope.signal.throwIfAborted();
      return projectCreationReceipt(connectionId, operationId, response.operation);
    } catch (error) {
      scope.signal.throwIfAborted();
      if (ConnectError.from(error).code === Code.NotFound) return { state: "uncertain" };
      throw error;
    }
  }
  return {
    connectionId, read,
    async review(draft, signal) {
      checkDraft(draft);
      const scope = options(signal);
      const review = await targets.getProjectCreationReview({ draft }, scope);
      scope.signal.throwIfAborted();
      checkReview(draft, review);
      return review;
    },
    async submit(operationId, original, review, signal) {
      const mutation = reviewedProjectMutation(original, review);
      const scope = options(signal);
      try {
        const response = await operations.submitOperation({ operationId, connectionId, mutation }, scope);
        scope.signal.throwIfAborted();
        return projectCreationReceipt(connectionId, operationId, response.operation);
      } catch (error) {
        scope.signal.throwIfAborted();
        const code = ConnectError.from(error).code;
        if ([Code.InvalidArgument, Code.FailedPrecondition, Code.ResourceExhausted, Code.Unimplemented].includes(code)) {
          return { state: "failed", code: "REVIEW_REQUIRED" };
        }
        // A lost submission reply can only be reconciled by reading its ID.
        try { return await read(operationId, signal); }
        catch { scope.signal.throwIfAborted(); return { state: "uncertain" }; }
      }
    },
    async list(signal) {
      const scope = options(signal);
      const { jobs } = await targets.listProjectImports({}, scope);
      scope.signal.throwIfAborted();
      if (jobs.length > 16 || new Set(jobs.map(job => job.operationId)).size !== jobs.length) throw invalid();
      return jobs.map(job => checkedJob(job));
    },
    async cancel(operationId, signal) {
      const scope = options(signal);
      const { job } = await targets.cancelProjectImport({ operationId }, scope);
      scope.signal.throwIfAborted();
      return checkedJob(job, operationId);
    },
    async dismiss(operationId, signal) {
      const scope = options(signal);
      await targets.dismissProjectImport({ operationId }, scope);
      scope.signal.throwIfAborted();
    }
  };
}
