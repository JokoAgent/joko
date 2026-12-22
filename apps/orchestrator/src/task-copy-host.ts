import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { createClient, Code, ConnectError } from "@connectrpc/connect";
import { createConnectTransport, endpointOrigin, parseTrustedNodeInvitation } from "@joko/connection-transport/node";
import * as contract from "@joko/contracts";
import type { BlobRef, TargetDescriptor } from "@joko/core";
import { isTargetDeleted, operationBodyHash, type ConnectionRecord, type OperationalStore, type SettingRecord } from "@joko/store";
import { TaskCopyRepositoryRootError } from "@joko/worktree";
import type { ArtifactStore } from "./artifact-store.js";
import { isLoopbackHost, isPrivateLanHttpOrigin } from "./config.js";
import type { ConnectionManager } from "./connection-manager.js";
import type { ImportPortableSessionResult, SessionHost } from "./session-host.js";
import { advanceSessionLifecycleCleanup } from "./session-lifecycle-cleanup.js";
import { packageTaskCopyLayout, taskCopyWorkerName, taskCopyWorkspaceName, unpackTaskCopyLayout,
  type CopiedGoal, type CopiedWorker, type StagedTaskCopyWorker } from "./task-copy-group.js";
import { canonicalTaskCopyRoot, captureTaskCopyWorkspace, restoreTaskCopyWorkspace, type TaskCopyWorkspaceSummary } from "./task-copy-workspace.js";

const TRANSFER_TTL_MS = 10 * 60_000;
const CAPTURE_TTL_MS = 20 * 60_000;
const CHUNK_BYTES = 256 * 1024;
const MAXIMUM_ACTIVE_TRANSFERS = 12;
const UNTIL_IMPORTED_MS = 60 * 60_000;
const TARGET_SETTING = "portable-task-copy.v1";
const CANCEL_OPERATION = "cancel_portable_task_copy_import";
const checkedId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const sha256 = /^[a-f0-9]{64}$/u;

export interface PreparedTaskCopyPart { readonly sha256: string; readonly size: number }
export interface PreparedTaskCopy {
  readonly transferId: string; readonly secret: Uint8Array; readonly operationId: string;
  readonly sourceServerId: string; readonly destinationServerId: string;
  readonly sourceSessionId: string; readonly sourceSessionGeneration: number;
  readonly expiresAt: number; readonly sessionPackage: PreparedTaskCopyPart; readonly workspaceArchive: PreparedTaskCopyPart;
  readonly title: string; readonly backendId: string; readonly managed: boolean;
}

export interface TaskCopyReceipt {
  readonly operationId: string; readonly targetId: string;
  readonly task: ImportPortableSessionResult;
  readonly workspace: TaskCopyWorkspaceSummary;
}

export type TaskCopyTransferState =
  | "transferring"
  | "restoring"
  | "importing"
  | "cancelling"
  | "cancelled"
  | "completed"
  | "failed";

export interface TaskCopyProgress {
  readonly operationId: string;
  readonly state: TaskCopyTransferState;
  readonly bytesTransferred: number;
  readonly totalBytes: number;
  readonly errorMessage?: string;
}

export interface TaskCopyCancelResult {
  readonly state: TaskCopyTransferState;
  readonly receipt?: TaskCopyReceipt;
  readonly progress?: TaskCopyProgress;
}

interface PrivateDirectory { readonly path: string; readonly identity: BigIntStats }
interface SourceLease {
  readonly grant: PreparedTaskCopy; readonly directory: PrivateDirectory; readonly archive: string; readonly package: BlobRef;
  readonly owner: ConnectionRecord; readonly stop: AbortController; readonly timer: NodeJS.Timeout; readonly revoke: () => void;
  expiresAt: number;
  readonly renew: () => void;
  readonly assertCurrent: () => void;
}
interface ActiveReceive {
  readonly ownerId: string;
  readonly binding: string;
  readonly cancel: AbortController;
  promise: Promise<TaskCopyReceipt>;
  state: TaskCopyTransferState;
  bytesTransferred: number;
  readonly totalBytes: number;
  errorMessage?: string;
}
interface SettledProgressEntry {
  readonly ownerId: string;
  readonly progress: TaskCopyProgress;
  readonly updatedAt: number;
}
const SETTLED_PROGRESS_TTL_MS = 15 * 60_000;
const MAXIMUM_SETTLED_PROGRESS = 64;
interface DestinationCopy {
  readonly operationId: string; readonly targetId: string; readonly connectionId: string; readonly bindingHash: string;
  readonly package: BlobRef; readonly workspace: TaskCopyWorkspaceSummary;
  readonly goal?: Omit<CopiedGoal, "workers"> & { readonly workers: readonly DestinationCopyWorker[] };
  readonly directories: readonly { readonly path: string; readonly device: string; readonly inode: string }[];
  readonly targetRevisions?: Readonly<Record<string, string>>;
  readonly parent?: { readonly id: string; readonly revision: string };
  readonly expiresAt?: number;
  readonly retiringAt?: number;
}
interface DestinationCopyWorker extends CopiedWorker { readonly targetId: string; readonly operationId: string; readonly package: BlobRef }
interface SourceRequest { readonly operationId: string; readonly sessionId: string; readonly generation: number; readonly destinationServerId: string }
interface OutgoingRoute {
  readonly backendId: string;
  readonly destinationDeviceId: string;
  readonly parent?: { readonly id: string; readonly revision: string };
}
interface OutgoingCopy extends SourceRequest { readonly route: OutgoingRoute }

function outgoingKey(owner: ConnectionRecord, destinationServerId: string): string {
  return "task-copy.outgoing." + operationBodyHash([owner.id, destinationServerId]);
}

interface DestinationRequest {
  readonly grant: PreparedTaskCopy; readonly sourceOrigin: string; readonly sourceInvitation?: string;
  readonly backendId: string; readonly parentTarget?: { readonly id: string; readonly revision: bigint };
}

/** Owner of short-lived source grants and exact target import receipts. */
export class TaskCopyHost {
  readonly #transfers = new Map<string, SourceLease>();
  readonly #preparations = new Map<string, { readonly binding: string; readonly promise: Promise<PreparedTaskCopy> }>();
  readonly #receiving = new Map<string, ActiveReceive>();
  readonly #settledProgress = new Map<string, SettledProgressEntry>();
  readonly #retiring = new Map<string, Promise<void>>();
  readonly #stop = new AbortController();
  readonly #transferIdleTimeoutMs: number;
  #cleanupTimer: NodeJS.Timeout | undefined;
  #cleanup: Promise<void> | undefined;

  constructor(private readonly options: {
    readonly store: OperationalStore; readonly host: SessionHost; readonly connections: ConnectionManager;
    readonly artifacts: ArtifactStore; readonly dataDirectory: string; readonly serverId: string;
    readonly applicationVersion: string; readonly allowInsecureLoopback: boolean; readonly allowInsecureLan: boolean;
    readonly transferIdleTimeoutMs?: number;
  }) {
    const idleTimeout = options.transferIdleTimeoutMs ?? TRANSFER_TTL_MS;
    if (!Number.isFinite(idleTimeout) || idleTimeout < 1) throw invalidGrant();
    this.#transferIdleTimeoutMs = idleTimeout;
  }

  startMaintenance(): void {
    if (this.#cleanupTimer !== undefined || this.#stop.signal.aborted) return;
    const sweep = () => { void this.reconcileAbandonedCopies().catch(() => undefined); };
    this.#cleanupTimer = setInterval(sweep, 60_000);
    this.#cleanupTimer.unref();
    sweep();
  }

  prepare(input: SourceRequest, owner: ConnectionRecord, signal: AbortSignal): Promise<PreparedTaskCopy> {
    if (!uuid.test(input.operationId) || !checkedId.test(input.sessionId) || !checkedId.test(input.destinationServerId)
      || input.destinationServerId === this.options.serverId || !Number.isSafeInteger(input.generation) || input.generation < 1) {
      throw new ConnectError("Choose an original task and a different paired node.", Code.InvalidArgument);
    }
    this.#fence(owner, signal);
    const key = `${owner.id}:${input.operationId}`, binding = operationBodyHash(input);
    const existing = this.#preparations.get(key);
    if (existing) {
      if (existing.binding !== binding) throw conflict();
      return this.#awaitPreparation(existing.promise, owner, signal);
    }
    if (this.#preparations.size >= MAXIMUM_ACTIVE_TRANSFERS) throw new ConnectError("The node is currently preparing too many task copies.", Code.ResourceExhausted);
    const promise = this.#prepare(input, owner).catch(error => {
      if (this.#preparations.get(key)?.promise === promise) this.#preparations.delete(key);
      throw error;
    });
    this.#preparations.set(key, { binding, promise });
    return this.#awaitPreparation(promise, owner, signal);
  }

  async #awaitPreparation(promise: Promise<PreparedTaskCopy>, owner: ConnectionRecord, signal: AbortSignal): Promise<PreparedTaskCopy> {
    let cancel!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(signal.reason);
      if (signal.aborted) cancel(); else signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      const grant = await Promise.race([promise, cancelled]);
      this.#fence(owner, signal);
      if (this.#transfers.get(grant.transferId)?.grant !== grant) throw new ConnectError("The task copy read grant has expired.", Code.FailedPrecondition);
      return grant;
    } finally { signal.removeEventListener("abort", cancel); }
  }

  async *read(input: { readonly transferId: string; readonly operationId: string; readonly destinationServerId: string;
    readonly part: "session" | "workspace"; readonly authorization: string | null; readonly signal: AbortSignal }):
  AsyncGenerator<{ readonly offset: bigint; readonly content: Uint8Array }> {
    const lease = this.#transfers.get(input.transferId);
    const supplied = /^JokoTaskCopy ([a-zA-Z0-9_-]{43})$/u.exec(input.authorization ?? "")?.[1];
    const secret = supplied ? Buffer.from(supplied, "base64url") : undefined;
    if (!lease || !secret || secret.length !== 32 || !timingSafeEqual(secret, lease.grant.secret)
      || input.operationId !== lease.grant.operationId || input.destinationServerId !== lease.grant.destinationServerId) {
      throw new ConnectError("The task copy read grant is unavailable.", Code.PermissionDenied);
    }
    const check = () => {
      this.#fence(lease.owner, input.signal);
      lease.stop.signal.throwIfAborted();
      if (Date.now() >= lease.expiresAt) throw new ConnectError("The task copy grant expired.", Code.FailedPrecondition);
    };
    check();
    lease.renew();
    const metadata = input.part === "session" ? lease.grant.sessionPackage : lease.grant.workspaceArchive;
    const download = input.part === "session" ? await this.options.artifacts.createDownloadTicket(lease.package.id) : undefined;
    const file = input.part === "workspace" ? await open(lease.archive, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) : undefined;
    const stream = download ? (await this.options.artifacts.openDownload(download.ticketId, download.secret)).stream
      : file!.createReadStream({ autoClose: true, highWaterMark: CHUNK_BYTES });
    let offset = 0;
    try {
      for await (const value of stream) {
        check();
        const bytes = Buffer.from(value as Uint8Array);
        for (let start = 0; start < bytes.length; start += CHUNK_BYTES) {
          check();
          const content = bytes.subarray(start, start + CHUNK_BYTES);
          if (offset + content.length > metadata.size) throw invalidGrant();
          lease.renew();
          yield { offset: BigInt(offset), content };
          lease.renew();
          offset += content.length;
        }
      }
      if (offset !== metadata.size) throw invalidGrant();
      check();
      lease.renew();
    } finally { stream.destroy(); }
  }

  outgoing(sessionId: string, destinationServerId: string, owner: ConnectionRecord): OutgoingCopy | undefined {
    this.#fence(owner);
    if (!checkedId.test(sessionId) || !checkedId.test(destinationServerId) || destinationServerId === this.options.serverId) throw invalidGrant();
    return this.options.store.findSetting<OutgoingCopy>("session", sessionId, outgoingKey(owner, destinationServerId))?.value;
  }

  trackOutgoing(transferId: string, operationId: string, route: OutgoingRoute, owner: ConnectionRecord): void {
    this.#fence(owner);
    const lease = this.#transfers.get(transferId);
    if (!lease || lease.owner.id !== owner.id || lease.owner.authKeyDigest !== owner.authKeyDigest
      || lease.grant.operationId !== operationId || lease.stop.signal.aborted || Date.now() >= lease.expiresAt) throw conflict();
    if (!checkedId.test(route.backendId) || !checkedId.test(route.destinationDeviceId)
      || (route.parent && (!checkedId.test(route.parent.id) || !/^[1-9][0-9]{0,19}$/u.test(route.parent.revision)))) throw invalidGrant();
    lease.assertCurrent();
    const { sourceSessionId: sessionId, sourceSessionGeneration: generation, destinationServerId } = lease.grant;
    const value: OutgoingCopy = { operationId, sessionId, generation, destinationServerId, route };
    const previous = this.outgoing(sessionId, destinationServerId, owner);
    if (previous) {
      if (operationBodyHash(previous) !== operationBodyHash(value)) throw conflict();
      return;
    }
    this.options.store.setSetting("session", sessionId, outgoingKey(owner, destinationServerId), value);
  }

  acknowledgeOutgoing(sessionId: string, destinationServerId: string, operationId: string, owner: ConnectionRecord): void {
    const previous = this.outgoing(sessionId, destinationServerId, owner);
    if (!previous) return;
    if (previous.operationId !== operationId) throw conflict();
    this.options.store.deleteSetting("session", sessionId, outgoingKey(owner, destinationServerId));
  }

  cancel(transferId: string, operationId: string, owner: ConnectionRecord): boolean {
    this.#fence(owner);
    const lease = this.#transfers.get(transferId);
    if (!lease) return false;
    if (lease.owner.id !== owner.id || lease.owner.authKeyDigest !== owner.authKeyDigest || lease.grant.operationId !== operationId) throw conflict();
    this.#retire(lease);
    return true;
  }

  receive(input: DestinationRequest, owner: ConnectionRecord, signal: AbortSignal): Promise<TaskCopyReceipt> {
    this.#fence(owner, signal);
    this.#validateDestination(input);
    const { grant } = input, targetId = taskCopyTargetId(grant.operationId);
    const binding = operationBodyHash({ sourceServerId: grant.sourceServerId, sourceSessionId: grant.sourceSessionId,
      generation: grant.sourceSessionGeneration, sourceBackendId: grant.backendId, title: grant.title, managed: grant.managed,
      sessionPackage: grant.sessionPackage, workspaceArchive: grant.workspaceArchive, backendId: input.backendId,
      parent: input.parentTarget ? [input.parentTarget.id, input.parentTarget.revision.toString()] : null });
    const requestBinding = `${owner.id}:${binding}`;
    const active = this.#receiving.get(grant.operationId);
    if (active) { if (active.binding !== requestBinding) throw conflict(); return active.promise; }
    if (this.#retiring.has(grant.operationId)) throw unsettledCopy();
    if (!this.receipt(grant.operationId, owner) && this.#cancellation(grant.operationId, owner)) {
      throw new ConnectError("The task copy was cancelled.", Code.Canceled);
    }
    if (this.#receiving.size >= MAXIMUM_ACTIVE_TRANSFERS) throw new ConnectError("The node is receiving too many task copies.", Code.ResourceExhausted);
    this.#settledProgress.delete(grant.operationId);
    const totalBytes = grant.sessionPackage.size + grant.workspaceArchive.size;
    const entry: ActiveReceive = {
      ownerId: owner.id, binding: requestBinding, cancel: new AbortController(), promise: undefined!,
      state: "transferring", bytesTransferred: 0, totalBytes
    };
    const promise = this.#receive(input, owner, targetId, binding, signal, entry).finally(() => {
      if (this.#receiving.get(grant.operationId) === entry) this.#receiving.delete(grant.operationId);
    });
    entry.promise = promise;
    this.#receiving.set(grant.operationId, entry);
    return promise;
  }

  receipt(operationId: string, owner: ConnectionRecord): TaskCopyReceipt | undefined {
    this.#fence(owner);
    if (!uuid.test(operationId)) throw invalidGrant();
    const targetId = taskCopyTargetId(operationId);
    const prepared = this.options.store.findSetting<DestinationCopy>("target", targetId, TARGET_SETTING)?.value;
    if (!prepared) return undefined;
    if (prepared.connectionId !== owner.id || prepared.operationId !== operationId || prepared.targetId !== targetId) throw conflict();
    const task = this.options.host.readPortableTaskCopyReceipt(operationId, owner);
    return task === undefined ? undefined : { operationId, targetId, workspace: prepared.workspace, task };
  }

  // The import and a confirmed cancellation consume the same operation ID. A missing
  // receipt is not evidence that an already claimed native import can be discarded.
  #cancellation(operationId: string, owner: ConnectionRecord): TaskCopyProgress | undefined {
    const operation = this.options.store.findOperation<TaskCopyProgress>(operationId);
    if (!operation) return undefined;
    if (operation.connectionId !== owner.id) throw conflict();
    if (operation.kind === "import_portable_session") throw unsettledCopy();
    if (operation.kind !== CANCEL_OPERATION || operation.status !== "completed"
      || operation.response?.operationId !== operationId || operation.response.state !== "cancelled") throw conflict();
    return operation.response;
  }

  status(operationId: string, owner: ConnectionRecord): { readonly receipt?: TaskCopyReceipt; readonly progress?: TaskCopyProgress } {
    this.#fence(owner);
    if (!uuid.test(operationId)) throw invalidGrant();
    this.#pruneSettledProgress();
    const receipt = this.receipt(operationId, owner);
    if (receipt) {
      const settled = this.#settledProgress.get(operationId);
      const totalBytes = settled?.ownerId === owner.id ? settled.progress.totalBytes : 0;
      return { receipt, progress: { operationId, state: "completed", bytesTransferred: totalBytes, totalBytes } };
    }
    const active = this.#receiving.get(operationId);
    if (active) {
      if (active.ownerId !== owner.id) throw conflict();
      return { progress: snapshotProgress(operationId, active) };
    }
    const cancelled = this.#cancellation(operationId, owner);
    if (cancelled) return { progress: cancelled };
    const settled = this.#settledProgress.get(operationId);
    if (settled) {
      if (settled.ownerId !== owner.id) throw conflict();
      return { progress: settled.progress };
    }
    return {};
  }

  async cancelReceive(operationId: string, owner: ConnectionRecord, signal?: AbortSignal): Promise<TaskCopyCancelResult> {
    this.#fence(owner, signal);
    if (!uuid.test(operationId)) throw invalidGrant();
    this.#pruneSettledProgress();
    const existing = this.receipt(operationId, owner);
    if (existing) {
      const settled = this.#settledProgress.get(operationId);
      const totalBytes = settled?.ownerId === owner.id ? settled.progress.totalBytes : 0;
      const progress: TaskCopyProgress = { operationId, state: "completed", bytesTransferred: totalBytes, totalBytes };
      return { state: "completed", receipt: existing, progress };
    }
    const active = this.#receiving.get(operationId);
    let lastBytes = 0;
    let lastTotal = 0;
    if (active) {
      if (active.ownerId !== owner.id) throw conflict();
      lastBytes = active.bytesTransferred;
      lastTotal = active.totalBytes;
      if (active.state !== "completed" && active.state !== "failed" && active.state !== "cancelled") {
        active.state = "cancelling";
      }
      active.cancel.abort(new ConnectError("The task copy was cancelled.", Code.Canceled));
      await awaitSettledWithSignal(active.promise, signal);
      this.#fence(owner, signal);
      lastBytes = active.bytesTransferred;
      lastTotal = active.totalBytes;
    }
    const committed = this.receipt(operationId, owner);
    if (committed) {
      const settled = this.#settledProgress.get(operationId);
      const totalBytes = lastTotal || (settled?.ownerId === owner.id ? settled.progress.totalBytes : 0);
      const progress: TaskCopyProgress = { operationId, state: "completed", bytesTransferred: totalBytes, totalBytes };
      return { state: "completed", receipt: committed, progress };
    }
    const previous = this.#cancellation(operationId, owner);
    if (previous) return { state: "cancelled", progress: previous };
    const targetId = taskCopyTargetId(operationId);
    const staged = this.options.store.findSetting<DestinationCopy>("target", targetId, TARGET_SETTING);
    if (staged) {
      if (staged.value.connectionId !== owner.id || staged.value.operationId !== operationId || staged.value.targetId !== targetId) {
        throw conflict();
      }
      await this.#retireDestination(staged, { immediate: true });
      this.#fence(owner, signal);
      const committedAfter = this.receipt(operationId, owner);
      if (committedAfter) {
        const totalBytes = lastTotal;
        const progress: TaskCopyProgress = { operationId, state: "completed", bytesTransferred: totalBytes, totalBytes };
        return { state: "completed", receipt: committedAfter, progress };
      }
    }
    if (this.#receiving.has(operationId) || this.options.store.findSetting("target", targetId, TARGET_SETTING)) {
      throw unsettledCopy();
    }
    const settled = this.#settledProgress.get(operationId);
    if (settled && settled.ownerId !== owner.id) throw conflict();
    const progress = this.options.store.runAuthorizedOperation<TaskCopyProgress>(owner.id, owner.authKeyDigest,
      { id: operationId, kind: CANCEL_OPERATION, body: { operationId } }, () => ({
        operationId, state: "cancelled", bytesTransferred: settled?.progress.bytesTransferred ?? lastBytes,
        totalBytes: settled?.progress.totalBytes ?? lastTotal
      })).value;
    this.#settledProgress.delete(operationId);
    return { state: "cancelled", progress };
  }

  async close(): Promise<void> {
    this.#stop.abort();
    clearInterval(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    const transfers = [...this.#transfers.values()];
    for (const transfer of transfers) this.#retire(transfer);
    for (const active of this.#receiving.values()) active.cancel.abort(new ConnectError("The node is shutting down.", Code.Canceled));
    await Promise.allSettled([this.#cleanup, ...this.#retiring.values(), ...[...this.#preparations.values(), ...this.#receiving.values()].map(value => value.promise)]);
    this.#settledProgress.clear();
  }

  reconcileAbandonedCopies(): Promise<void> {
    if (this.#cleanup !== undefined) return this.#cleanup;
    const sweep = Promise.resolve().then(async () => {
      const { store } = this.options;
      for (const row of store.listSettings("target")) {
        this.#stop.signal.throwIfAborted();
        if (row.key !== TARGET_SETTING) continue;
        await this.#retireDestination(row as SettingRecord<DestinationCopy>).catch(() => undefined);
      }
    }).finally(() => { if (this.#cleanup === sweep) this.#cleanup = undefined; });
    return this.#cleanup = sweep;
  }

  #retireDestination(row: SettingRecord<DestinationCopy>, options?: { readonly immediate?: boolean }): Promise<void> {
    const operationId = row.value.operationId;
    const existing = this.#retiring.get(operationId);
    if (existing) return existing;
    const task = this.#runRetireDestination(row, options?.immediate === true).finally(() => {
      if (this.#retiring.get(operationId) === task) this.#retiring.delete(operationId);
    });
    this.#retiring.set(operationId, task);
    return task;
  }

  async #runRetireDestination(row: SettingRecord<DestinationCopy>, immediate: boolean): Promise<void> {
    const { store, host } = this.options;
    let copy = row.value;
    if (!uuid.test(copy.operationId) || row.scopeId !== taskCopyTargetId(copy.operationId) || copy.targetId !== row.scopeId
      || this.#receiving.has(copy.operationId) || store.findOperation(copy.operationId) !== undefined) return;
    if (!immediate && copy.retiringAt === undefined && (copy.expiresAt ?? row.updatedAt + UNTIL_IMPORTED_MS) > Date.now()
      && store.getConnection(copy.connectionId).state === "active") {
      if (copy.parent === undefined) return;
      const parent = store.getTarget(copy.parent.id);
      if (!isTargetDeleted(parent) && parent.descriptor.trusted && parent.revision.toString() === copy.parent.revision) return;
    }
    const workers = copy.goal?.workers ?? [];
    const targetIds = [copy.targetId, ...workers.map(worker => worker.targetId)];
    const targetRevisions = copy.targetRevisions ?? Object.fromEntries(targetIds.map(id => [id, row.revision.toString()]));
    const originalTargets = () => {
      const current = store.findSetting<DestinationCopy>("target", copy.targetId, TARGET_SETTING);
      if (!current || current.value.bindingHash !== copy.bindingHash || this.#receiving.has(copy.operationId)
        || store.findOperation(copy.operationId) !== undefined) throw conflict();
      const targets = targetIds.map(id => store.getTarget(id));
      for (const target of targets) {
        const { id, workspaceRoot, trusted, remoteWorkspace } = target.descriptor;
        const metadata = target.metadata as Record<string, unknown> | null;
        if (!metadata || metadata["taskCopy"] !== true || metadata["workspaceId"] !== `${id}-workspace` || trusted || remoteWorkspace
          || !copy.directories.some(directory => directory.path === workspaceRoot)
          || (isTargetDeleted(target) ? metadata["taskCopyRetirement"] !== copy.operationId : target.revision.toString() !== targetRevisions[id])) {
          throw conflict();
        }
      }
      if (store.listTargets().some(target => !targetIds.includes(target.descriptor.id) && !isTargetDeleted(target)
        && copy.directories.some(directory => isWithin(directory.path, target.descriptor.workspaceRoot)))) throw conflict();
      return targets;
    };
    const sessions = workers.flatMap((worker, index) => {
      if (worker.targetId !== `${copy.targetId}-worker-${index}` || worker.operationId !== `${copy.operationId}:worker:${index}`) throw conflict();
      const operation = store.findOperation<ImportPortableSessionResult>(worker.operationId);
      if (operation === undefined) return [];
      const body = operation.body as { targetId?: string; taskCopy?: { kind?: string }; package?: { id?: string } } | undefined;
      const session = operation.response && store.findSession(operation.response.sessionId)?.descriptor;
      if (operation.status !== "completed" || operation.kind !== "import_portable_session" || operation.connectionId !== copy.connectionId
        || body?.targetId !== worker.targetId || body.taskCopy?.kind !== "worker" || body.package?.id !== worker.package.id
        || !session?.hidden || session.targetId !== worker.targetId || session.worktree !== undefined
        || store.findCollaborationWorkerBySession(session.id) !== undefined) throw conflict();
      return [session];
    });
    store.transaction(() => {
      originalTargets();
      if (targetIds.some(targetId => store.listSessions({ targetId, includeArchived: true }).some(item => !sessions.some(session => item.descriptor.id === session.id)))) throw conflict();
      if (copy.retiringAt === undefined) {
        copy = { ...copy, targetRevisions, retiringAt: Date.now() };
        store.setSetting("target", copy.targetId, TARGET_SETTING, copy);
      }
    });
    for (const session of sessions) {
      this.#stop.signal.throwIfAborted();
      originalTargets();
      const operationId = `${copy.operationId}:retire:${session.id}`;
      const existing = store.findSessionLifecycleCleanup(operationId);
      if (existing?.state === "completed") continue;
      await assertCopyDirectories(copy.directories, () => { this.#stop.signal.throwIfAborted(); originalTargets(); });
      const cleanup = existing ?? store.prepareSessionLifecycleCleanup({ operationId, sessionId: session.id, disposition: "delete" });
      await advanceSessionLifecycleCleanup({ store, sessionHost: host }, cleanup);
      store.finalizeSessionLifecycleCleanup({ operationId });
    }
    store.transaction(() => {
      for (const target of originalTargets()) {
        if (store.listSessions({ targetId: target.descriptor.id, includeArchived: true }).length !== 0) throw conflict();
        if (!isTargetDeleted(target)) store.upsertTarget(target.descriptor, { ...(target.metadata as object),
          state: "archived", deletedAt: copy.retiringAt, taskCopyRetirement: copy.operationId });
      }
    });
    for (const directory of copy.directories) {
      this.#stop.signal.throwIfAborted();
      if (!await removePrivateDirectory({ path: directory.path, identity: { dev: BigInt(directory.device), ino: BigInt(directory.inode) } }, originalTargets)) {
        throw conflict();
      }
    }
    originalTargets();
    this.#releaseStaging([copy.package.id, ...workers.map(worker => worker.package.id)]);
    store.deleteSetting("target", copy.targetId, TARGET_SETTING);
  }

  async #prepare(input: SourceRequest, owner: ConnectionRecord): Promise<PreparedTaskCopy> {
    const capture = this.options.host.captureTaskCopySource(input.sessionId, input.generation);
    const stop = new AbortController();
    const revoke = this.options.connections.onRevoked(owner.id, () => stop.abort());
    const signal = AbortSignal.any([this.#stop.signal, stop.signal, AbortSignal.timeout(CAPTURE_TTL_MS)]);
    const check = () => { this.#fence(owner, signal); capture.assertCurrent(); };
    let directory: PrivateDirectory | undefined;
    const stagedPackages = new Set<string>();
    let published = false;
    try {
      await capture.assertWorkspaceIdle();
      directory = await createPrivateDirectory(await this.#scratchRoot(), "source-");
      const layout = await createPrivateDirectory(directory.path, "layout-");
      const maximum = this.options.artifacts.maximumBlobBytes;
      let remaining = maximum;
      const workspaceIndexes = new Map<string, number>();
      const workers: CopiedWorker[] = [];
      let exported: Awaited<ReturnType<SessionHost["exportPortableSession"]>> | undefined;
      const members = [capture.lead, ...capture.workers.map(worker => worker.source)];
      const directories: string[] = [];
      const memberWorkspaces: number[] = [];
      for (const member of members) {
        check();
        const root = await canonicalTaskCopyRoot(member.root);
        directories.push(root);
        let workspace = workspaceIndexes.get(root);
        if (workspace === undefined) {
          workspace = workspaceIndexes.size;
          workspaceIndexes.set(root, workspace);
          const stage = await createPrivateDirectory(layout.path, "workspace-");
          try {
            const snapshot = await captureTaskCopyWorkspace({ root: member.root, expectedRoot: root, stage: stage.path, excludedRoots: capture.excludedRoots,
              maximumBytes: remaining, signal, assertCurrent: check });
            remaining -= snapshot.uncompressedBytes;
            await rename(snapshot.archive, join(layout.path, taskCopyWorkspaceName(workspace)));
          } finally { await removePrivateDirectory(stage); }
        }
        memberWorkspaces.push(workspace);
      }
      for (const [index, member] of members.entries()) {
        await capture.assertWorkspaceIdle();
        if (await canonicalTaskCopyRoot(member.root) !== directories[index]) throw conflict();
        const history = await this.options.host.exportPortableSession({ sessionId: member.sessionId, taskCopyRoot: member.root,
          applicationVersion: this.options.applicationVersion, expiresAt: Date.now() + CAPTURE_TTL_MS + TRANSFER_TTL_MS }, check);
        stagedPackages.add(history.artifact.id);
        if (history.fidelity === "product_only" || history.missingMediaCount !== 0) {
          throw new ConnectError("This Backend could not prepare the complete native task history.", Code.FailedPrecondition);
        }
        if (index === 0) { exported = history; continue; }
        remaining -= history.artifact.byteLength;
        if (remaining < 0) throw new ConnectError("The workspace and worker histories exceed the task copy limit.", Code.ResourceExhausted);
        const data = await this.options.artifacts.readBlob(history.artifact);
        await writeFile(join(layout.path, taskCopyWorkerName(index - 1)), data.data, { flag: "wx", mode: 0o600, signal });
        this.#releaseStaging([history.artifact.id]);
        stagedPackages.delete(history.artifact.id);
        workers.push({ ...capture.workers[index - 1]!.values, workspace: memberWorkspaces[index]! });
      }
      if (exported === undefined) throw invalidGrant();
      await capture.assertWorkspaceIdle();
      for (const [index, member] of members.entries()) if (await canonicalTaskCopyRoot(member.root) !== directories[index]) throw conflict();
      const assembled = await packageTaskCopyLayout(layout.path, { format: 1, workspaces: workspaceIndexes.size,
        goal: capture.goal === undefined ? undefined : { ...capture.goal, workers } });
      const archive = join(directory.path, "copy.tar");
      await rename(assembled, archive);
      await removePrivateDirectory(layout);
      const workspaceArchive = await digestFile(archive, maximum, check);
      check();
      const idleTimeoutMs = this.#transferIdleTimeoutMs;
      const expiresAt = Date.now() + idleTimeoutMs;
      const grant: PreparedTaskCopy = Object.freeze({ transferId: randomUUID(), secret: randomBytes(32), operationId: input.operationId,
        sourceServerId: this.options.serverId, destinationServerId: input.destinationServerId, sourceSessionId: input.sessionId,
        sourceSessionGeneration: input.generation, expiresAt,
        sessionPackage: { sha256: exported.artifact.sha256, size: exported.artifact.byteLength }, workspaceArchive,
        title: capture.lead.title, backendId: capture.lead.backendId, managed: capture.lead.managed });
      const timer = setTimeout(() => { const current = this.#transfers.get(grant.transferId); if (current) this.#retire(current); }, idleTimeoutMs);
      timer.unref();
      const lease: SourceLease = {
        grant, directory, archive, package: exported.artifact, owner, stop, timer, revoke, expiresAt, assertCurrent: capture.assertCurrent,
        renew() {
          if (stop.signal.aborted) return;
          lease.expiresAt = Date.now() + idleTimeoutMs;
          timer.refresh();
        }
      };
      stop.signal.addEventListener("abort", () => this.#retire(lease), { once: true });
      this.#transfers.set(grant.transferId, lease);
      published = true;
      return grant;
    } catch (error) {
      if (error instanceof TaskCopyRepositoryRootError) throw new ConnectError(error.message, Code.FailedPrecondition);
      throw error;
    } finally {
      if (!published) {
        revoke();
        try { this.#releaseStaging([...stagedPackages]); }
        finally { if (directory) await removePrivateDirectory(directory); }
      }
    }
  }

  #retire(lease: SourceLease): void {
    if (this.#transfers.get(lease.grant.transferId) !== lease) return;
    this.#transfers.delete(lease.grant.transferId);
    this.#preparations.delete(`${lease.owner.id}:${lease.grant.operationId}`);
    clearTimeout(lease.timer); lease.revoke(); lease.stop.abort();
    this.#releaseStaging([lease.package.id]);
    void removePrivateDirectory(lease.directory).catch(() => undefined);
  }

  #releaseStaging(ids: readonly string[]): void {
    if (ids.length === 0) return;
    try { this.options.store.releaseArtifactStaging(ids); }
    catch { /* The original expiry still bounds the unadopted artifact. */ }
  }

  #fence(owner: ConnectionRecord, signal?: AbortSignal): void {
    this.#stop.signal.throwIfAborted(); signal?.throwIfAborted(); this.options.connections.fence(owner);
  }

  #validateDestination(input: DestinationRequest): void {
    const { grant } = input, limit = this.options.artifacts.maximumBlobBytes;
    if (!uuid.test(grant.transferId) || !uuid.test(grant.operationId) || grant.secret.length !== 32
      || !checkedId.test(grant.sourceServerId) || grant.sourceServerId === this.options.serverId || grant.destinationServerId !== this.options.serverId
      || !checkedId.test(grant.sourceSessionId) || !checkedId.test(grant.backendId) || !checkedId.test(input.backendId)
      || !Number.isSafeInteger(grant.sourceSessionGeneration) || grant.sourceSessionGeneration < 1
      || !grant.title.trim() || grant.title.length > 512 || /[\u0000-\u001f\u007f]/u.test(grant.title)
      || !Number.isSafeInteger(grant.expiresAt) || [grant.sessionPackage, grant.workspaceArchive].some(part =>
        !sha256.test(part.sha256) || !Number.isSafeInteger(part.size) || part.size < 1 || part.size > limit)
      || input.parentTarget !== undefined && (!checkedId.test(input.parentTarget.id) || input.parentTarget.revision < 1n)) throw invalidGrant();
  }

  async #receive(input: DestinationRequest, owner: ConnectionRecord, targetId: string, binding: string,
    requestSignal: AbortSignal, active: ActiveReceive): Promise<TaskCopyReceipt> {
    const { store, host, connections, artifacts } = this.options;
    const { grant } = input;
    const stop = new AbortController();
    const revoke = connections.onRevoked(owner.id, () => stop.abort());
    const stall = new AbortController();
    const stallTimer = setTimeout(() => {
      stall.abort(new ConnectError("The task copy transfer stalled without progress.", Code.DeadlineExceeded));
    }, this.#transferIdleTimeoutMs);
    stallTimer.unref();
    const touch = () => { if (!stall.signal.aborted) stallTimer.refresh(); };
    const onRequestAbort = () => {
      if (active.state !== "completed" && active.state !== "failed" && active.state !== "cancelled") {
        active.state = "cancelling";
      }
      active.cancel.abort(new ConnectError("The task copy was cancelled.", Code.Canceled));
    };
    if (requestSignal.aborted) onRequestAbort();
    else requestSignal.addEventListener("abort", onRequestAbort, { once: true });
    const signal = AbortSignal.any([this.#stop.signal, stop.signal, active.cancel.signal, stall.signal]);
    const check = () => this.#fence(owner, signal);
    const checkProgress = () => { check(); touch(); };
    let stage: PrivateDirectory | undefined;
    const destinations: PrivateDirectory[] = [];
    const stagedPackages: string[] = [];
    let ready = false;
    try {
      checkProgress();
      let prepared = store.findSetting<DestinationCopy>("target", targetId, TARGET_SETTING)?.value;
      if (prepared !== undefined && (prepared.connectionId !== owner.id || prepared.bindingHash !== binding
        || prepared.operationId !== grant.operationId || prepared.targetId !== targetId || prepared.retiringAt !== undefined)) throw conflict();
      const receipt = this.receipt(grant.operationId, owner);
      if (receipt) {
        active.state = "completed";
        active.bytesTransferred = active.totalBytes;
        this.#recordSettled(owner.id, snapshotProgress(grant.operationId, active));
        return receipt;
      }
      const checkParent = () => {
        check();
        if (!input.parentTarget) return undefined;
        const parent = store.getTarget(input.parentTarget.id);
        if (parent.revision !== input.parentTarget.revision || parent.descriptor.remoteWorkspace || parent.descriptor.managed
          || !parent.descriptor.trusted || isTargetDeleted(parent)) {
          throw new ConnectError("The approved destination project changed or is unavailable.", Code.FailedPrecondition);
        }
        return parent.descriptor.workspaceRoot;
      };
      const checkParentProgress = () => { const value = checkParent(); touch(); return value; };
      const parent = checkParentProgress();
      this.#assertBackend(input.backendId, grant.backendId);
      if (!prepared) {
        if (grant.expiresAt <= Date.now()) throw new ConnectError("The source task copy grant expired.", Code.FailedPrecondition);
        if (store.findOperation(grant.operationId) !== undefined || store.listTargets().some(item => item.descriptor.id === targetId)) throw conflict();
        const canonicalParent = parent === undefined
          ? await privatePath(await realpath(this.options.dataDirectory), grant.managed ? "managed-workspaces" : "copied-projects")
          : await realpath(parent);
        if (parent !== undefined && relative(parent, canonicalParent) !== "") throw conflict();
        const origin = this.#sourceTransport(input);
        const source = createClient(contract.ConnectionService, origin);
        const identity = await source.getServerInfo({}, { signal, timeoutMs: 15_000 });
        checkProgress();
        if (identity.server?.serverId !== grant.sourceServerId) throw new ConnectError("The source node identity changed.", Code.PermissionDenied);
        const client = createClient(contract.PortableSessionService, origin);
        const headers = { authorization: `JokoTaskCopy ${Buffer.from(grant.secret).toString("base64url")}` };
        const download = (part: contract.PortableTaskCopyPartKind) => client.readPortableTaskCopy({
          transferId: grant.transferId, operationId: grant.operationId, destinationServerId: grant.destinationServerId, part
        }, { headers, signal });
        stage = await createPrivateDirectory(await this.#scratchRoot(), "destination-");
        const packagePath = join(stage.path, "session.jshare"), copyPath = join(stage.path, "copy.tar");
        const onBytes = (count: number) => {
          touch();
          active.bytesTransferred = Math.min(active.totalBytes, active.bytesTransferred + count);
        };
        await receiveCopyPart(packagePath, grant.sessionPackage, download(contract.PortableTaskCopyPartKind.SESSION), check, onBytes);
        await receiveCopyPart(copyPath, grant.workspaceArchive, download(contract.PortableTaskCopyPartKind.WORKSPACE), check, onBytes);
        active.state = "restoring";
        touch();
        const layout = await unpackTaskCopyLayout(copyPath, stage.path, artifacts.maximumBlobBytes, checkProgress);
        const chosenWorkerBackend = layout.goal?.workers.map(worker => {
          const backendId = worker.backendId === grant.backendId ? input.backendId : worker.backendId;
          this.#assertBackend(backendId, worker.backendId);
          return backendId;
        }) ?? [];
        checkParentProgress();
        const base = grant.title.normalize("NFC").replace(/[^a-z0-9]+/giu, "-").replace(/^-+|-+$/gu, "").slice(0, 50) || "task";
        const prefix = parent === undefined && grant.managed ? `${targetId}-` : `${base}-copy-`;
        if (relative(canonicalParent, await realpath(canonicalParent)) !== "") throw conflict();
        let remaining = artifacts.maximumBlobBytes, skippedCount = 0;
        const skipped: TaskCopyWorkspaceSummary["skipped"][number][] = [];
        for (let i = 0; i < layout.workspaces; i += 1) {
          const destination = await createPrivateDirectory(canonicalParent, i === 0 ? prefix : `${base}-worker-${i}-`);
          destinations.push(destination);
          const unpacked = await createPrivateDirectory(stage.path, "unpacked-");
          const workspace = await restoreTaskCopyWorkspace({
            archive: join(stage.path, taskCopyWorkspaceName(i)), stage: unpacked.path, destination: destination.path,
            maximumBytes: remaining, signal, assertCurrent: () => { checkParentProgress(); }
          });
          remaining -= workspace.uncompressedBytes;
          skippedCount += workspace.skippedCount;
          skipped.push(...workspace.skipped.map(file => i === 0 ? file : { ...file, path: `worker-${i}/${file.path}` }));
        }
        checkParentProgress();
        const target: TargetDescriptor = { id: targetId, backendId: input.backendId, displayName: grant.title, workspaceRoot: destinations[0]!.path,
          managed: parent === undefined && grant.managed, trusted: false };
        const targets = [target];
        const workers: DestinationCopyWorker[] = [];
        const blob = await ingestTaskCopyPackage(artifacts, packagePath, signal, checkParentProgress, grant.sessionPackage);
        stagedPackages.push(blob.id);
        for (const [index, worker] of (layout.goal?.workers ?? []).entries()) {
          const workerTargetId = `${targetId}-worker-${index}`;
          targets.push({ id: workerTargetId, backendId: chosenWorkerBackend[index]!, displayName: `${layout.goal!.title} · ${worker.label}`,
            workspaceRoot: destinations[worker.workspace]!.path, managed: parent === undefined && worker.managed, trusted: false });
          const packagePath = join(stage.path, taskCopyWorkerName(index));
          const packageBlob = await ingestTaskCopyPackage(artifacts, packagePath, signal, checkParentProgress);
          stagedPackages.push(packageBlob.id);
          workers.push({ ...worker, targetId: workerTargetId, operationId: `${grant.operationId}:worker:${index}`, package: packageBlob });
        }
        for (const item of targets) { await host.validateTarget(item); checkParentProgress(); }
        const directories = destinations.map(directory => ({ path: directory.path, device: directory.identity.dev.toString(), inode: directory.identity.ino.toString() }));
        await assertCopyDirectories(directories, checkProgress);
        prepared = { operationId: grant.operationId, targetId, connectionId: owner.id, bindingHash: binding, package: blob,
          workspace: { skippedCount, skipped: skipped.slice(0, 100) }, directories,
          goal: layout.goal === undefined ? undefined : { ...layout.goal, workers } };
        store.transaction(current => {
          checkParentProgress();
          if (current.findSetting("target", targetId, TARGET_SETTING) || current.findOperation(grant.operationId)) throw conflict();
          const targetRevisions: Record<string, string> = {};
          for (const item of targets) {
            if (current.listTargets().some(target => target.descriptor.id === item.id)) throw conflict();
            targetRevisions[item.id] = current.upsertTarget(item, { workspaceId: `${item.id}-workspace`, taskCopy: true }).revision.toString();
          }
          prepared = { ...prepared!, targetRevisions, expiresAt: Date.now() + UNTIL_IMPORTED_MS,
            ...(input.parentTarget === undefined ? {} : { parent: { id: input.parentTarget.id, revision: input.parentTarget.revision.toString() } }) };
          current.setSetting("target", targetId, TARGET_SETTING, prepared);
        });
        ready = true;
      }
      active.state = "importing";
      touch();
      await assertCopyDirectories(prepared.directories, checkParentProgress);
      const members: StagedTaskCopyWorker[] = [];
      for (const worker of prepared.goal?.workers ?? []) {
        checkParentProgress();
        const imported = await host.importPortableSession({ operationId: worker.operationId, connection: owner, targetId: worker.targetId,
          package: worker.package, fastMode: false, permissionMode: "ask", planMode: false, overwrite: false,
          taskCopy: { kind: "worker" }, assertTaskCopyCurrent: checkParentProgress });
        members.push({ ...worker, sessionId: imported.value.sessionId });
      }
      checkParentProgress();
      const imported = await host.importPortableSession({ operationId: grant.operationId, connection: owner, targetId,
        package: prepared.package, fastMode: false, permissionMode: "ask", planMode: false, overwrite: false, assertTaskCopyCurrent: checkParentProgress,
        taskCopy: prepared.goal === undefined ? undefined : { kind: "lead", goal: { ...prepared.goal, workers: members } } });
      this.#releaseStaging([prepared.package.id, ...(prepared.goal?.workers ?? []).map(worker => worker.package.id)]);
      const completedReceipt: TaskCopyReceipt = { operationId: grant.operationId, targetId, task: imported.value, workspace: prepared.workspace };
      active.state = "completed";
      active.bytesTransferred = active.totalBytes;
      this.#recordSettled(owner.id, snapshotProgress(grant.operationId, active));
      return completedReceipt;
    } catch (error) {
      let committed: TaskCopyReceipt | undefined;
      try { committed = this.receipt(grant.operationId, owner); }
      catch { committed = undefined; }
      if (committed) {
        active.state = "completed";
        active.bytesTransferred = active.totalBytes;
        this.#recordSettled(owner.id, snapshotProgress(grant.operationId, active));
        return committed;
      }
      if (active.cancel.signal.aborted) {
        active.state = "cancelled";
        active.errorMessage = undefined;
      } else {
        active.state = "failed";
        active.errorMessage = error instanceof ConnectError ? error.rawMessage : error instanceof Error ? error.message : String(error);
      }
      this.#recordSettled(owner.id, snapshotProgress(grant.operationId, active));
      throw error;
    } finally {
      clearTimeout(stallTimer);
      requestSignal.removeEventListener("abort", onRequestAbort);
      revoke();
      if (stage) await removePrivateDirectory(stage).catch(() => undefined);
      if (!ready) {
        this.#releaseStaging(stagedPackages);
        await Promise.allSettled(destinations.map(directory => removePrivateDirectory(directory)));
      }
    }
  }

  #recordSettled(ownerId: string, progress: TaskCopyProgress): void {
    this.#pruneSettledProgress();
    this.#settledProgress.delete(progress.operationId);
    this.#settledProgress.set(progress.operationId, { ownerId, progress, updatedAt: Date.now() });
    while (this.#settledProgress.size > MAXIMUM_SETTLED_PROGRESS) {
      const oldest = this.#settledProgress.keys().next().value;
      if (oldest === undefined) break;
      this.#settledProgress.delete(oldest);
    }
  }

  #pruneSettledProgress(): void {
    const cutoff = Date.now() - SETTLED_PROGRESS_TTL_MS;
    for (const [operationId, entry] of this.#settledProgress) {
      if (entry.updatedAt < cutoff) this.#settledProgress.delete(operationId);
    }
  }

  #assertBackend(backendId: string, sourceBackendId: string) {
    const backend = this.options.store.getBackend(backendId).descriptor;
    if (backend.health === "unavailable" || backend.capabilities.get(contract.capabilityNames.sessionPortableTransfer)?.supported !== true
      || contract.portableSessionNativeFormat(backendId) !== contract.portableSessionNativeFormat(sourceBackendId)) {
      throw new ConnectError("Choose destination runtimes that can restore the task and each worker.", Code.FailedPrecondition);
    }
  }

  #sourceTransport(input: DestinationRequest) {
    const baseUrl = endpointOrigin(input.sourceOrigin);
    const parsed = new URL(baseUrl);
    const invitation = input.sourceInvitation === undefined ? undefined : parseTrustedNodeInvitation(input.sourceInvitation);
    if (invitation && (invitation.origin !== baseUrl || invitation.serverId !== input.grant.sourceServerId || invitation.endpointTransport !== undefined)) {
      throw invalidGrant();
    }
    const allowedPlaintext = parsed.protocol === "http:" && ((this.options.allowInsecureLoopback && isLoopbackHost(parsed.hostname))
      || (this.options.allowInsecureLan && isPrivateLanHttpOrigin(baseUrl)));
    if (!allowedPlaintext && (parsed.protocol !== "https:" || !invitation)) {
      throw new ConnectError("The destination needs a reachable, trusted HTTPS entrance for the source node.", Code.FailedPrecondition);
    }
    return createConnectTransport({ baseUrl, httpVersion: "1.1", useBinaryFormat: true,
      readMaxBytes: CHUNK_BYTES + 16_384, writeMaxBytes: 64 * 1024,
      ...(invitation === undefined ? {} : { endpointPublicKey: invitation.endpointPublicKey, transportKind: "https" as const }) });
  }

  async #scratchRoot(): Promise<string> {
    return privatePath(await realpath(this.options.dataDirectory), "task-copy-staging");
  }
}

function taskCopyTargetId(operationId: string): string { return `task-copy-${operationId}`; }
function isWithin(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}
function unsettledCopy(): ConnectError {
  return new ConnectError("The destination has not resolved the original task copy yet.", Code.Unavailable);
}
function conflict(): ConnectError { return new ConnectError("The original task copy identity changed.", Code.Aborted); }
function invalidGrant(): ConnectError { return new ConnectError("The task copy grant or its contents are invalid.", Code.InvalidArgument); }

async function assertCopyDirectories(directories: DestinationCopy["directories"], check: () => void): Promise<void> {
  for (const directory of directories) {
    check();
    const current = await lstat(directory.path, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink() || directory.device !== current.dev.toString()
      || directory.inode !== current.ino.toString() || relative(directory.path, await realpath(directory.path)) !== "") throw conflict();
  }
  check();
}

async function ingestTaskCopyPackage(artifacts: ArtifactStore, path: string, signal: AbortSignal,
  check: () => unknown, expected?: PreparedTaskCopyPart): Promise<BlobRef> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const ingested = await artifacts.ingestFileHandle(handle, {
      expectedSize: expected?.size ?? (await handle.stat()).size, signal,
      mimeType: "application/vnd.joko.session", fileName: "task-copy.jshare", expiresAt: Date.now() + UNTIL_IMPORTED_MS,
      beforeFinalize: async digest => { check(); if (expected && digest.sha256 !== expected.sha256) throw invalidGrant(); }
    });
    return { id: ingested.id, byteLength: ingested.byteLength, sha256: ingested.sha256, mimeType: ingested.mimeType, fileName: ingested.fileName };
  } finally { await handle.close(); }
}

async function privatePath(parent: string, name: string): Promise<string> {
  const path = join(parent, name);
  await mkdir(path, { mode: 0o700 }).catch((error: unknown) => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || relative(path, await realpath(path)) !== "") throw invalidGrant();
  return path;
}

async function createPrivateDirectory(root: string, prefix: string): Promise<PrivateDirectory> {
  const path = await mkdtemp(join(root, prefix));
  return { path, identity: await lstat(path, { bigint: true }) };
}

async function removePrivateDirectory(directory: { readonly path: string; readonly identity: Pick<BigIntStats, "dev" | "ino"> },
  assertCurrent?: () => unknown): Promise<boolean> {
  const info = await lstat(directory.path, { bigint: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return true;
  if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== directory.identity.dev || info.ino !== directory.identity.ino
    || relative(directory.path, await realpath(directory.path)) !== "") return false;
  assertCurrent?.();
  await rm(directory.path, { recursive: true, force: true, maxRetries: 3 });
  return true;
}

async function digestFile(path: string, maximum: number, check: () => void): Promise<PreparedTaskCopyPart> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      check();
      const bytes = Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > maximum) throw invalidGrant();
      hash.update(bytes);
    }
    return { sha256: hash.digest("hex"), size };
  } finally { await handle.close(); }
}

function snapshotProgress(operationId: string, active: ActiveReceive): TaskCopyProgress {
  return {
    operationId,
    state: active.state,
    bytesTransferred: active.bytesTransferred,
    totalBytes: active.totalBytes,
    ...(active.errorMessage === undefined ? {} : { errorMessage: active.errorMessage })
  };
}

async function awaitSettledWithSignal(promise: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await promise.catch(() => undefined);
    return;
  }
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([promise.then(() => undefined, () => undefined), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function receiveCopyPart(path: string, expected: PreparedTaskCopyPart,
  stream: AsyncIterable<{ readonly offset: bigint; readonly content: Uint8Array }>, check: () => void,
  onBytes?: (count: number) => void): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    const hash = createHash("sha256");
    let length = 0;
    for await (const chunk of stream) {
      check();
      const bytes = chunk.content;
      if (chunk.offset !== BigInt(length) || bytes.byteLength < 1 || bytes.byteLength > CHUNK_BYTES
        || length + bytes.byteLength > expected.size) throw invalidGrant();
      hash.update(bytes);
      for (let offset = 0; offset < bytes.length;) {
        const written = await handle.write(bytes, offset, bytes.length - offset, null);
        if (written.bytesWritten < 1) throw invalidGrant();
        offset += written.bytesWritten;
      }
      length += bytes.byteLength;
      onBytes?.(bytes.byteLength);
    }
    if (length !== expected.size || hash.digest("hex") !== expected.sha256) throw invalidGrant();
    check();
    await handle.sync();
  } finally { await handle.close(); }
}
