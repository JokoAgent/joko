import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ProjectClonePhase, ProjectCloneProgressSchema, ProjectCreationDraftSchema, ProjectImportFailure, ProjectImportJobSchema,
  ProjectImportState, type CreateReviewedProjectMutation, type ProjectCreationDraft, type ProjectImportJob } from "@joko/contracts";
import { JokoError, type TargetDescriptor } from "@joko/core";
import type { ConnectionRecord, OperationRecord } from "@joko/store";
import { ProjectCloneError, type ProjectCloneFailure, type ProjectCloneProgress } from "@joko/worktree";
import { withProjectAllocation } from "./project-allocation.js";
import { creationChanged, inspectCreation, type CreationServices, type ReviewedCreation } from "./project-creation-review.js";
import { projectProfileMetadata } from "./project-profile.js";

const phases: Record<ProjectCloneProgress["phase"], ProjectClonePhase> = {
  connecting: ProjectClonePhase.CONNECTING, counting: ProjectClonePhase.COUNTING, enumerating: ProjectClonePhase.ENUMERATING,
  compressing: ProjectClonePhase.COMPRESSING, receiving: ProjectClonePhase.RECEIVING, resolving: ProjectClonePhase.RESOLVING,
  checkout: ProjectClonePhase.CHECKOUT, filtering: ProjectClonePhase.FILTERING
};
const failures: Record<ProjectCloneFailure, ProjectImportFailure> = {
  stalled_timeout: ProjectImportFailure.STALLED_TIMEOUT, timeout: ProjectImportFailure.TIMEOUT,
  auth_failed: ProjectImportFailure.AUTH_FAILED, not_found: ProjectImportFailure.NOT_FOUND, network_error: ProjectImportFailure.NETWORK_ERROR,
  disk_full: ProjectImportFailure.DISK_FULL, directory_not_empty: ProjectImportFailure.DIRECTORY_NOT_EMPTY,
  cancelled: ProjectImportFailure.CANCELLED, git_unavailable: ProjectImportFailure.GIT_UNAVAILABLE,
  changed: ProjectImportFailure.CHANGED, unknown: ProjectImportFailure.UNKNOWN
};
interface Import {
  readonly connectionId: string;
  readonly job: ProjectImportJob;
  readonly controller: AbortController;
}
interface Submission {
  readonly id: string;
  readonly targetId: string;
  readonly workspaceId: string;
  readonly connection: ConnectionRecord;
  readonly signal: AbortSignal;
  readonly input: CreateReviewedProjectMutation;
  readonly body: unknown;
  validate(): void;
}
const running = (job: ProjectImportJob) => job.state === ProjectImportState.CLONING || job.state === ProjectImportState.CANCELLING;
const now = () => BigInt(Date.now());

/** An application owns transfers across transports and reconnects. Only a
 * fingerprint is durable. Restart recovery reads the original Operation and
 * never resumes a network transfer or allocates another project. */
export class ProjectImports {
  readonly #jobs = new Map<string, Import>();
  readonly #active = new Map<AbortController, Promise<OperationRecord>>();
  #closed = false;
  constructor(private readonly services: CreationServices) {}

  async close() {
    this.#closed = true;
    for (const controller of this.#active.keys()) controller.abort();
    await Promise.allSettled([...this.#active.values()]);
    this.#jobs.clear();
  }

  list(connection: ConnectionRecord) {
    this.services.connections.fence(connection);
    return [...this.#jobs.values()].filter(item => item.connectionId === connection.id).map(item => item.job).reverse();
  }

  #owned(connection: ConnectionRecord, operationId: string) {
    this.services.connections.fence(connection);
    const item = this.#jobs.get(operationId);
    if (!item || item.connectionId !== connection.id) throw new ConnectError("Project import unavailable.", Code.NotFound);
    return item;
  }

  cancel(connection: ConnectionRecord, operationId: string) {
    const { job, controller } = this.#owned(connection, operationId);
    if (job.state === ProjectImportState.CLONING) {
      job.state = ProjectImportState.CANCELLING;
      job.updatedAtMs = now();
      controller.abort();
    }
    return job;
  }

  dismiss(connection: ConnectionRecord, operationId: string) {
    const { job } = this.#owned(connection, operationId);
    if (running(job)) throw creationChanged();
    this.#jobs.delete(operationId);
  }

  #checkRetry(connection: ConnectionRecord, prepared: ReviewedCreation) {
    const previousId = prepared.draft.replaceImportOperationId;
    if (!previousId) return;
    const { job } = this.#owned(connection, previousId);
    if (job.state !== ProjectImportState.FAILED || job.exitUnconfirmed
      || job.draft?.repositoryUrl !== prepared.review.repositoryUrl) throw creationChanged();
  }

  async review(connection: ConnectionRecord, draft: ProjectCreationDraft | undefined, signal: AbortSignal) {
    const prepared = await inspectCreation(this.services, connection, draft, signal);
    this.#checkRetry(connection, prepared);
    return prepared.review;
  }

  async submit(submission: Submission): Promise<OperationRecord> {
    const { services } = this;
    const { connection, id, input, body, signal, validate } = submission;
    if (input.$unknown?.length || !input.reviewKey || !input.draft
      || input.confirmRepository !== !!input.draft.repositoryUrl || input.confirmDirectories !== !!input.draft.directories.length) {
      throw new ConnectError("Confirm the reviewed repository and additional directories.", Code.InvalidArgument);
    }
    const controller = new AbortController();
    const prepared = await inspectCreation(services, connection, input.draft, controller.signal);
    signal.throwIfAborted();
    if (input.reviewKey !== prepared.review.reviewKey || this.#closed) throw creationChanged();
    if (this.#active.size >= 4) throw new ConnectError("Wait for a project creation to finish.", Code.ResourceExhausted);
    this.#checkRetry(connection, prepared);
    const claim = services.store.claimAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest,
      { id, kind: "createReviewedProject", body }, () => { prepared.verify(); validate(); });
    if (!claim.claimed) return claim.operation;
    const stop = services.connections.onRevoked(connection.id, () => controller.abort());
    const job = prepared.request.repository ? this.#start(connection, id, controller, prepared) : undefined;
    const effect = this.#execute(submission, prepared, claim.operation, controller, job).finally(() => {
      stop();
      this.#active.delete(controller);
    });
    this.#active.set(controller, effect);
    if (!job) return effect;
    // The transport can disappear after acceptance. The operation remains
    // authoritative even if writing a terminal receipt itself fails.
    void effect.catch(() => { this.#jobs.delete(id); });
    return claim.operation;
  }

  #start(connection: ConnectionRecord, id: string, controller: AbortController, prepared: ReviewedCreation) {
    const { review, draft, patch } = prepared;
    const job = create(ProjectImportJobSchema, { operationId: id, serverPath: review.serverPath,
      draft: create(ProjectCreationDraftSchema, { ...draft, repositoryUrl: review.repositoryUrl,
        projectIcon: patch.projectIcon, replaceImportOperationId: "" }),
      state: ProjectImportState.CLONING, startedAtMs: now(), updatedAtMs: now()
    });
    if (draft.replaceImportOperationId) this.#jobs.delete(draft.replaceImportOperationId);
    this.#jobs.set(id, { connectionId: connection.id, controller, job });
    // Bound the in-memory retry data without evicting an in-flight job.
    let mine = 0, total = 0;
    for (const [key, item] of [...this.#jobs].reverse()) {
      total++;
      if (item.connectionId === connection.id) mine++;
      if ((total > 48 || item.connectionId === connection.id && mine > 10) && !running(item.job)) this.#jobs.delete(key);
    }
    return job;
  }

  async #execute(input: Submission, prepared: ReviewedCreation, claim: OperationRecord,
    controller: AbortController, job?: ProjectImportJob): Promise<OperationRecord> {
    const { store, privateRoot, workspaceService, sessionHost } = this.services;
    const { id, targetId, workspaceId, connection, validate } = input;
    const { allocation, draft, review, grants, patch } = prepared;
    const target: TargetDescriptor = { id: targetId, workspaceRoot: review.serverPath, backendId: draft.backendId,
      displayName: review.displayName, trusted: false, managed: false };
    const progress = (value: ProjectCloneProgress) => {
      if (!job || job.state !== ProjectImportState.CLONING) return;
      const number = (count?: number) => count === undefined ? undefined : BigInt(count);
      job.progress = create(ProjectCloneProgressSchema, { phase: phases[value.phase], percent: value.percent,
        done: number(value.done), total: number(value.total), bytes: number(value.bytes), bytesPerSecond: number(value.bytesPerSecond) });
      job.updatedAtMs = now();
    };
    let registering = false;
    try {
      const completed = await withProjectAllocation({ ...prepared.request, signal: controller.signal, shallow: draft.shallow,
        check: () => { prepared.verify(); validate(); } }, privateRoot, allocation, async verify => {
        await sessionHost.validateTarget(target);
        verify();
        registering = true;
        await workspaceService.register({ id: workspaceId, root: review.serverPath, displayName: review.displayName, trusted: false });
        return store.completeAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, id, claim.bodyHash, transaction => {
          verify();
          transaction.upsertTarget(target, projectProfileMetadata({ workspaceId }, patch));
          grants?.commit(targetId, workspaceId);
          transaction.recordTargetCatalogChange();
          return { accepted: true, resultCase: "target", entityId: targetId };
        });
      }, progress);
      if (job) {
        job.state = ProjectImportState.COMPLETED;
        job.updatedAtMs = now();
        job.targetId = targetId;
      }
      return completed.operation;
    } catch (error) {
      if (registering) workspaceService.unregister(workspaceId);
      const reason = controller.signal.aborted ? "cancelled" : error instanceof ProjectCloneError ? error.reason
        : error instanceof ConnectError ? "changed" : "unknown";
      const exitUnconfirmed = error instanceof ProjectCloneError && error.exitUnconfirmed;
      const failed = store.failEffectOperation(id, claim.bodyHash, new JokoError({
        phase: "createReviewedProject", code: "PROJECT_CREATION_" + reason.toUpperCase(),
        message: "Project creation did not finish (" + reason + ").", retryable: false, stateMayHaveChanged: true,
        recovery: "Check the selected directory before starting a new import."
      }));
      if (job) {
        job.state = ProjectImportState.FAILED;
        job.failure = failures[reason];
        job.updatedAtMs = now();
        job.exitUnconfirmed = exitUnconfirmed;
      }
      return failed;
    }
  }
}
