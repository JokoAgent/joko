import { isAbsolute } from "node:path";
import { isInternalContinuation, type BlobRef } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import type { ArtifactStore } from "./artifact-store.js";
import { deliveryPaths, stageLocalDelivery } from "./file-delivery-source.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { SessionHelperError } from "./session-helper-error.js";
import type { EnqueueResult, SessionHost } from "./session-host.js";
import { taskServiceInputOrigin } from "./task-message-origin.js";

const unavailable = () => new SessionHelperError("PERMISSION_DENIED",
  "Choose nonempty regular files in this task's workspace, up to 30 MiB in total. Check the original tasks and permissions.");
type WorkspaceHost = Partial<Pick<SessionHost, "captureOwnerInputConnection" | "captureToolWorkspace" | "isOwnerInboxToolTask" | "isOwnerRunInput">>;

export function taskFilePaths(value: unknown, existingLocalTask: boolean): string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length < 1 || value.length > 4
    || value.some(path => typeof path !== "string" || path.length > 4096 || !isAbsolute(path))) {
    throw new SessionHelperError("INVALID_ARGS", "Choose one to four absolute file paths.");
  }
  if (!existingLocalTask) throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "File handoffs require an existing task on this computer.");
  return value;
}

/** Snapshot authorized bytes into the receiving Queue's own Artifact records.
 * Paths and source access are never included in the handoff or its receipt. */
export async function prepareTaskHandoffFiles(store: OperationalStore, artifacts: ArtifactStore | undefined, host: WorkspaceHost,
  context: BridgeToolCallContext, targetId: string, paths: readonly string[], assertCurrent: () => void, signal = new AbortController().signal) {
  const { sessionId, inputQueueItem: input, assertNativeRoot, nativeRootQueueInput } = context;
  if (!artifacts || !host.captureToolWorkspace || !host.isOwnerInboxToolTask || !context.localProductScope || !input || !assertNativeRoot
    || !context.assertCurrent || nativeRootQueueInput && nativeRootQueueInput.queueItemId !== input.id) throw unavailable();
  const source = store.getQueueItem(input.id), target = store.getSession(targetId).descriptor;
  if (store.getBackend(target.backendId).descriptor.capabilities.get("input.file")?.supported !== true) {
    throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "The destination Backend does not support file input.");
  }
  const sender = host.captureToolWorkspace(context);
  const destination = host.captureToolWorkspace({ sessionId: targetId, targetId: target.targetId, generation: target.binding.generation });
  if (sender.remote || destination.remote || !paths.length || paths.length > 4 || paths.some(path => !isAbsolute(path))) throw unavailable();
  // A local handoff can return its work to the original task. A displayed
  // sender name or an identically named remote task is never a read grant.
  const owner = host.isOwnerRunInput?.(source) ? host.captureOwnerInputConnection?.(sessionId, input) : undefined;
  const original = owner ? undefined : taskServiceInputOrigin(store, sessionId, source.operationId);
  if (!owner && (!original || original.senderDeviceId || original.senderSessionId !== targetId)) throw unavailable();
  const check = () => {
    signal.throwIfAborted();
    assertCurrent();
    context.assertCurrent!();
    assertNativeRoot();
    nativeRootQueueInput?.assertCurrent();
    owner?.assertCurrent();
    sender.assertCurrent();
    destination.assertCurrent();
    const item = store.getQueueItem(input.id), run = store.getRun(input.runId).descriptor;
    const attempt = store.getAttempt(input.attemptId).descriptor;
    if (!host.isOwnerInboxToolTask!(store.getSession(sessionId)) || !host.isOwnerInboxToolTask!(store.getSession(targetId))
      || item.sessionId !== sessionId || run.sessionId !== sessionId || item.runId !== run.id || item.attemptId !== attempt.id
      || item.operationId !== source.operationId || item.bodyHash !== source.bodyHash || item.disposition !== "prompt"
      || !["dispatching", "backend_accepted"].includes(item.state) || item.body.messagingOrigin || isInternalContinuation(item.body)
      || run.activeAttemptId !== attempt.id || attempt.runId !== run.id || attempt.generation !== context.generation
      || attempt.endedAt !== undefined || !owner && run.source !== "system") throw unavailable();
  };
  const snapshots = new Map<string, BlobRef>();
  const release = () => { if (snapshots.size) store.releaseArtifactStaging([...snapshots.values()].map(blob => blob.id)); };
  try {
    check();
    const files: { blob: BlobRef }[] = [];
    let remainingBytes = 30 * 1024 * 1024;
    for (const path of paths) {
      const file = deliveryPaths([{ path }], sender.root)[0];
      if (!file?.relativeName) throw unavailable();
      let blob = snapshots.get(file.path);
      if (!blob) {
        const row = await stageLocalDelivery({ root: sender.root, ...file, artifacts, remainingBytes, check, signal,
          expiresAt: Date.now() + 600_000, retain: () => { throw unavailable(); } });
        blob = store.getArtifact(row.id).blob;
        snapshots.set(file.path, blob);
      }
      remainingBytes -= blob.byteLength;
      if (remainingBytes < 0) throw unavailable();
      files.push({ blob });
      check();
    }
    return { files, release, assertCurrent: check, admit(tx: OperationalStore, result: EnqueueResult) {
      check();
      if (result.sessionId !== targetId) throw unavailable();
      for (const blob of snapshots.values()) tx.adoptSessionArtifact({ sessionId: targetId, runId: result.runId, blob });
    } };
  } catch (error) {
    release();
    if (error instanceof SessionHelperError) throw error;
    throw unavailable();
  }
}
