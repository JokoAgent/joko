import { Code, ConnectError, type Client } from "@connectrpc/connect";
import { capabilityNames, portableSessionNativeFormat, PortableTaskCopyTransferState, type ConnectionService,
  type PortableSessionService, type PortableTaskCopyGrant, type PortableTaskCopyProgress, type PortableTaskCopyReceipt } from "@joko/contracts";
import { formatTrustedNodeInvitation } from "@joko/connection-transport/trust";
import type { AppSnapshot, BackendView, ConnectionProfile, SessionView, TargetView } from "./model.js";
import { portableSessionExportSupported } from "./portable-session-ui.js";

export interface TaskCopyChannel {
  readonly portable: Client<typeof PortableSessionService>;
  readonly connection: Client<typeof ConnectionService>;
  readonly signal: AbortSignal;
}

export interface OutgoingTaskCopyView {
  readonly operationId: string;
  readonly generation: bigint;
  readonly selection: TaskCopySelection;
}

export type TaskCopyLookup = PortableTaskCopyReceipt | "active" | "cancelled" | undefined;

export interface TaskCopyDestination {
  readonly pending?: OutgoingTaskCopyView;
  readonly profile: ConnectionProfile;
  readonly backends: readonly BackendView[];
  readonly parentProjects: readonly TargetView[];
}

export interface TaskCopySelection {
  readonly profile: ConnectionProfile;
  readonly backendId: string;
  readonly parent?: Pick<TargetView, "id" | "revision">;
}

export type TaskCopyProgressPhase = "transferring" | "restoring" | "importing" | "cancelling" | "cancelled" | "completed" | "failed";

export interface TaskCopyProgressView {
  readonly state: TaskCopyProgressPhase;
  readonly bytesTransferred: number;
  readonly totalBytes: number;
}

export interface TaskCopyCancelOutcome {
  readonly state: "completed" | "cancelled" | "unknown";
  readonly receipt?: PortableTaskCopyReceipt;
}

export interface TaskCopyApi {
  readonly owner: string;
  readonly machines: readonly ConnectionProfile[];
  loadDestination(profileId: string, source: SessionView, signal: AbortSignal): Promise<TaskCopyDestination>;
  copy(selection: TaskCopySelection, source: SessionView, operationId: string, signal: AbortSignal,
    onPhase: (phase: "preparing" | "transferring") => void,
    onProgress?: (progress: TaskCopyProgressView) => void): Promise<PortableTaskCopyReceipt>;
  receipt(selection: TaskCopySelection, operationId: string, signal: AbortSignal): Promise<TaskCopyLookup>;
  acknowledge?(selection: TaskCopySelection, sessionId: string, operationId: string, signal: AbortSignal): Promise<void>;
  cancel?(selection: TaskCopySelection, operationId: string, signal: AbortSignal): Promise<TaskCopyCancelOutcome>;
}

export class TaskCopyOutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super("The destination may have committed this copy.", { cause });
  }
}

export function taskCopySourceSupported(session: SessionView, snapshot: AppSnapshot): boolean {
  return !session.hidden && !session.archived && session.state !== "closed" && !session.automationOrigin && !session.derivationOrigin?.sideChat
    && snapshot.targets.some(target => target.id === session.targetId && target.trusted && !target.remoteWorkspace && !target.archived)
    && portableSessionExportSupported(session, snapshot);
}

export function taskCopyDestination(profile: ConnectionProfile, snapshot: AppSnapshot, source: SessionView): TaskCopyDestination {
  const format = portableSessionNativeFormat(source.backendId);
  return {
    profile,
    backends: snapshot.backends.filter(backend => backend.health !== "unavailable"
      && backend.capabilities.get(capabilityNames.sessionPortableTransfer)?.supported === true
      && portableSessionNativeFormat(backend.id) === format),
    parentProjects: snapshot.targets.filter(target => target.trusted && !target.archived && !target.remoteWorkspace
      && snapshot.workspaces.some(workspace => workspace.id === target.workspaceId && workspace.kind === "userProject"))
  };
}

async function sourceRoute(channel: TaskCopyChannel, profile: ConnectionProfile): Promise<{ readonly origin: string; readonly invitation?: string }> {
  let origin = profile.origin;
  const key = profile.endpointPublicKey;
  if (!key) return { origin };
  if (new URL(origin).protocol !== "https:" || (profile.transportKind !== undefined && profile.transportKind !== "https")) {
    const directory = await channel.connection.listConnectionEntries({}, { signal: channel.signal, timeoutMs: 15_000 });
    if (directory.serverId !== profile.serverId || directory.endpointPublicKey !== key) throw new Error("The source connection directory changed identity.");
    origin = directory.entries.find(entry => entry.transportKind === "https" && !entry.requiresClientIdentity
      && !entry.requiresServerSetup && new URL(entry.origin).protocol === "https:")?.origin ?? origin;
  }
  // The receiving node dials the paired node's public identity. A renderer's
  // approved device identity and private connection locator never leave it.
  return { origin, invitation: formatTrustedNodeInvitation({ origin, endpointPublicKey: key, serverId: profile.serverId }) };
}

export async function pendingTaskCopy(source: TaskCopyChannel, sessionId: string, profile: ConnectionProfile): Promise<OutgoingTaskCopyView | undefined> {
  const { copy } = await source.portable.getOutgoingTaskCopy({ sessionId, destinationServerId: profile.serverId },
    { signal: source.signal, timeoutMs: 15_000 }).catch(error => {
      if (ConnectError.from(error).code !== Code.Unimplemented) throw error;
      return { copy: undefined };
    });
  if (!copy) return undefined;
  const { route } = copy;
  if (!copy.operationId || copy.sessionId !== sessionId || copy.destinationServerId !== profile.serverId
    || !route?.backendId || route.destinationDeviceId !== profile.deviceId
    || (route.parentTargetId === undefined) !== (route.expectedParentRevision === undefined)) {
    throw new Error("The original task copy destination changed.");
  }
  return { operationId: copy.operationId, generation: copy.sessionGeneration, selection: {
    profile, backendId: route.backendId,
    ...(route.parentTargetId === undefined ? {} : { parent: { id: route.parentTargetId, revision: route.expectedParentRevision!.value } })
  } };
}

export function taskCopyLookup(operationId: string, result: { receipt?: PortableTaskCopyReceipt; progress?: PortableTaskCopyProgress }): TaskCopyLookup {
  if (result.receipt) {
    if (!result.receipt.task || result.receipt.operationId !== operationId) throw new TaskCopyOutcomeUnknownError(undefined);
    return result.receipt;
  }
  if (!result.progress) return undefined;
  if (result.progress.operationId !== operationId) throw new TaskCopyOutcomeUnknownError(undefined);
  switch (result.progress.state) {
    case PortableTaskCopyTransferState.CANCELLED: return "cancelled";
    case PortableTaskCopyTransferState.FAILED: return undefined;
    default: return "active";
  }
}

export function mapTaskCopyProgress(progress: PortableTaskCopyProgress | undefined): TaskCopyProgressView | undefined {
  if (!progress) return undefined;
  let state: TaskCopyProgressPhase;
  switch (progress.state) {
    case PortableTaskCopyTransferState.TRANSFERRING: state = "transferring"; break;
    case PortableTaskCopyTransferState.RESTORING: state = "restoring"; break;
    case PortableTaskCopyTransferState.IMPORTING: state = "importing"; break;
    case PortableTaskCopyTransferState.CANCELLING: state = "cancelling"; break;
    case PortableTaskCopyTransferState.CANCELLED: state = "cancelled"; break;
    case PortableTaskCopyTransferState.COMPLETED: state = "completed"; break;
    case PortableTaskCopyTransferState.FAILED: state = "failed"; break;
    default: return undefined;
  }
  return {
    state,
    bytesTransferred: Number(progress.bytesTransferred),
    totalBytes: Number(progress.totalBytes)
  };
}

export async function cancelPortableTaskImport(input: {
  readonly operationId: string;
  readonly destination: TaskCopyChannel;
  readonly assertCurrent: () => void;
}): Promise<TaskCopyCancelOutcome> {
  const { operationId, destination, assertCurrent } = input;
  try {
    const result = await destination.portable.cancelPortableTaskCopyImport(
      { operationId },
      { signal: destination.signal, timeoutMs: 30_000 }
    );
    assertCurrent();
    if (result.state === PortableTaskCopyTransferState.COMPLETED) {
      if (result.receipt?.task && result.receipt.operationId === operationId) {
        return { state: "completed", receipt: result.receipt };
      }
      return { state: "unknown" };
    }
    if (result.state === PortableTaskCopyTransferState.CANCELLED || result.state === PortableTaskCopyTransferState.FAILED) {
      return { state: "cancelled" };
    }
    return { state: "unknown" };
  } catch (error) {
    if (destination.signal.aborted) throw error;
    const code = ConnectError.from(error).code;
    if (code === Code.Unimplemented || code === Code.Unavailable || code === Code.DeadlineExceeded
      || code === Code.Unknown || code === Code.Internal || code === Code.Canceled) {
      return { state: "unknown" };
    }
    throw error;
  }
}

export async function copyPortableTask(input: {
  readonly operationId: string;
  readonly source: SessionView;
  readonly sourceProfile: ConnectionProfile;
  readonly selection: TaskCopySelection;
  readonly sourceChannel: TaskCopyChannel;
  readonly cancelSource: (grant: PortableTaskCopyGrant) => void;
  readonly destination: TaskCopyChannel;
  readonly assertCurrent: () => void;
  readonly assertTask: () => void;
  readonly onPhase: (phase: "preparing" | "transferring") => void;
  readonly onProgress?: (progress: TaskCopyProgressView) => void;
  readonly pollIntervalMs?: number;
}): Promise<PortableTaskCopyReceipt> {
  const { operationId, source, sourceProfile, selection, sourceChannel, destination, assertCurrent, onPhase, onProgress } = input;
  const pollIntervalMs = input.pollIntervalMs ?? 400;
  const read = () => destination.portable.getPortableTaskCopyReceipt({ operationId }, { signal: destination.signal, timeoutMs: 15_000 });
  const saved = await read();
  assertCurrent();
  const previous = taskCopyLookup(operationId, saved);
  if (previous === "active" || previous === "cancelled") throw new TaskCopyOutcomeUnknownError(undefined);
  if (previous) return previous;
  input.assertTask();
  const route = await sourceRoute(sourceChannel, sourceProfile);
  assertCurrent();
  onPhase("preparing");
  const { grant } = await sourceChannel.portable.preparePortableTaskCopy({
    operationId, sessionId: source.id, expectedSessionGeneration: source.generation, destinationServerId: selection.profile.serverId
  }, { signal: sourceChannel.signal });
  if (!grant || grant.operationId !== operationId || grant.sourceServerId !== sourceProfile.serverId || grant.sourceSessionId !== source.id
    || grant.sourceSessionGeneration !== source.generation || grant.destinationServerId !== selection.profile.serverId) {
    throw new Error("The task copy failed to confirm its original source and destination.");
  }
  let transferring = false;
  let release = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let stopped = false;
  const stopPolling = () => {
    stopped = true;
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };
  try {
    assertCurrent();
    onPhase("transferring");
    await sourceChannel.portable.trackOutgoingTaskCopy({
      transferId: grant.transferId, operationId, route: {
        destinationDeviceId: selection.profile.deviceId, backendId: selection.backendId,
        ...(selection.parent ? { parentTargetId: selection.parent.id, expectedParentRevision: { value: selection.parent.revision } } : {})
      }
    }, { signal: sourceChannel.signal, timeoutMs: 15_000 }).catch(error => {
      if (ConnectError.from(error).code !== Code.Unimplemented) throw new TaskCopyOutcomeUnknownError(error);
    });
    assertCurrent();
    input.assertTask();
    const totalBytes = Number(grant.sessionPackage?.size ?? 0n) + Number(grant.workspaceArchive?.size ?? 0n);
    if (onProgress && totalBytes > 0) {
      onProgress({ state: "transferring", bytesTransferred: 0, totalBytes });
      const poll = () => {
        if (stopped || polling || destination.signal.aborted) return;
        polling = true;
        void destination.portable.getPortableTaskCopyReceipt({ operationId }, { signal: destination.signal, timeoutMs: 10_000 })
          .then(status => {
            if (stopped || destination.signal.aborted) return;
            const mapped = mapTaskCopyProgress(status.progress);
            if (mapped) onProgress(mapped);
          })
          .catch(() => undefined)
          .finally(() => { polling = false; });
      };
      pollTimer = setInterval(poll, pollIntervalMs);
    }
    transferring = true;
    const result = await destination.portable.importPortableTaskCopy({
      grant, sourceOrigin: route.origin, sourceInvitation: route.invitation, backendId: selection.backendId,
      ...(selection.parent ? { parentTargetId: selection.parent.id, expectedParentRevision: { value: selection.parent.revision } } : {})
    }, { signal: destination.signal });
    stopPolling();
    if (!result.receipt?.task || result.receipt.operationId !== operationId) throw new TaskCopyOutcomeUnknownError(undefined);
    release = true;
    assertCurrent();
    if (onProgress && totalBytes > 0) onProgress({ state: "completed", bytesTransferred: totalBytes, totalBytes });
    return result.receipt;
  } catch (error) {
    stopPolling();
    if (!transferring) { release = true; throw error; }
    if (sourceChannel.signal.aborted || destination.signal.aborted) {
      release = true;
      throw new TaskCopyOutcomeUnknownError(error);
    }
    const code = ConnectError.from(error).code;
    if (error instanceof TaskCopyOutcomeUnknownError || code === Code.Unavailable || code === Code.DeadlineExceeded
      || code === Code.Unknown || code === Code.Internal || code === Code.Canceled) {
      const recovered = await read().catch(() => undefined);
      assertCurrent();
      if (recovered?.receipt?.task && recovered.receipt.operationId === operationId) {
        release = true;
        return recovered.receipt;
      }
      throw new TaskCopyOutcomeUnknownError(error);
    }
    release = true;
    throw error;
  } finally {
    stopPolling();
    if (release) input.cancelSource(grant);
    grant.readSecret.fill(0);
  }
}
