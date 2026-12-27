import { basename } from "node:path";
import { JokoError, NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD, isInternalContinuation, redactSecrets } from "@joko/core";
import { operationBodyHash, TaskShareStore, type OperationalStore, type PersistedEvent } from "@joko/store";
import { z } from "zod";
import type { ArtifactRecord, ArtifactStore } from "./artifact-store.js";
import { deliveryPaths, stageLocalDelivery, stageRemoteDelivery } from "./file-delivery-source.js";
import type { BridgeToolCallContext, BridgeToolProvider, McpCallResult } from "./mcp-router.js";
import { nativeBindingFingerprint } from "./native-state-observation.js";
import { remoteWorkspacePathStyle, type RemoteExecutionRouter } from "./remote-execution-router.js";
import type { SessionHost } from "./session-host.js";

export const FILE_DELIVERY_PROVIDER_ID = "joko-file-delivery";
const delivery = z.strictObject({ files: z.array(z.strictObject({
  path: z.string().min(1).max(32768), title: z.string().max(160).optional()
})).min(1).max(20) });
const description = "Deliver 1–20 existing files as downloadable cards in this task, with optional display titles. "
  + "Use paths relative to this task's workspace or approved absolute paths. Each file must be nonempty and at most 100 MiB. "
  + "This does not send files to external messaging channels or confirm a download.";
const unavailable = () => new Error("File delivery needs the original task, turn and permission.");
type Guard = () => void;
interface Delivered {
  readonly result: McpCallResult;
  readonly ids: readonly string[];
}
export interface GroupFileDelivery {
  readonly scope: string;
  assertCurrent(): void;
  assertFiles(relativeNames: readonly string[]): Promise<void>;
}

/** Snapshot all requested files before publishing any card. The service event
 * and its receipt share a transaction and do not depend on model-generated
 * links, the text of a tool result, or the renderer that happens to be open. */
export class FileDelivery implements BridgeToolProvider {
  readonly id = FILE_DELIVERY_PROVIDER_ID;
  readonly generation = 1;
  readonly available = true;
  readonly tools = [{ serverId: this.id, name: "deliver_files", runtimeName: "deliver_files", description,
    requiresNativeRoot: true as const, requiresPermission: true, inputSchema: z.toJSONSchema(delivery) }];

  constructor(readonly options: {
    readonly store: OperationalStore;
    readonly artifacts: ArtifactStore;
    readonly remote: RemoteExecutionRouter["workspace"];
    readonly captureOwner: SessionHost["captureOwnerInputConnection"];
    readonly group: (sessionId: string, operationId: string, root: string) => GroupFileDelivery | undefined;
    readonly redact: (value: string) => string;
  }) {}

  includeForTarget(targetId: string) {
    try {
      const { store } = this.options, target = store.getTarget(targetId).descriptor;
      return target.trusted
        && ["pi", "codex", "claude-agent-sdk-stdio"].includes(store.getBackend(target.backendId).descriptor.adapterKind);
    } catch { return false; }
  }

  includeForSession(sessionId: string, targetId: string) {
    const { store } = this.options, session = store.findSession(sessionId)?.descriptor;
    return this.includeForTarget(targetId) && (!session || session.targetId === targetId && !session.archived
      && session.deletedAt === undefined && !session.automationOrigin && !session.derivationOrigin?.sideChat
      && !session.worktree?.checkoutPending && !store.findSessionRuntimePolicy(sessionId) && !store.findCollaborationWorkerBySession(sessionId));
  }

  async callTool(name: string, args: Readonly<Record<string, unknown>>, abort: AbortSignal | undefined, context: BridgeToolCallContext): Promise<McpCallResult> {
    const { sessionId, targetId, generation, inputQueueItem: input, assertCurrent: bridge, assertNativeRoot: native,
      requestIdentity, requestBodyHash, normalizeResultForStorage: normalize } = context;
    if (name !== "deliver_files" || !context.localProductScope || context.providerGeneration !== this.generation || !input || !bridge || !native
      || context.nativeRootQueueInput && context.nativeRootQueueInput.queueItemId !== input.id || !normalize
      || !requestIdentity || !/^[a-f0-9]{64}$/u.test(requestIdentity) || !requestBodyHash || !this.includeForSession(sessionId, targetId)) throw unavailable();
    const parsed = delivery.safeParse(args);
    if (!parsed.success) throw new Error("Select 1–20 files. Each title can contain up to 160 characters.");
    const { store, artifacts } = this.options;
    const signal = abort ?? new AbortController().signal;
    const target = store.getTarget(targetId), original = store.getSession(sessionId).descriptor, binding = original.remoteWorkspace;
    const root = original.worktree?.path ?? binding?.workspaceRoot ?? target.descriptor.workspaceRoot;
    if ((binding !== undefined) !== (target.descriptor.remoteWorkspace !== undefined)
      || binding && (binding.workspaceRoot !== root || operationBodyHash(binding) !== operationBodyHash(target.descriptor.remoteWorkspace))) throw unavailable();
    const queue = store.getQueueItem(input.id), shares = new TaskShareStore(store);
    const guest = shares.getAuthorForOperation(queue.operationId);
    const group = this.options.group(sessionId, queue.operationId, root);
    const owner = !guest && !group ? this.options.captureOwner(sessionId, input) : undefined;
    const checks: Guard[] = [];
    const check = () => {
      signal.throwIfAborted(); bridge(); native(); context.nativeRootQueueInput?.assertCurrent();
      owner?.assertCurrent(); group?.assertCurrent(); for (const guard of checks) guard();
      const session = store.getSession(sessionId).descriptor, run = store.getRun(input.runId).descriptor;
      const item = store.getQueueItem(input.id), attempt = store.getAttempt(input.attemptId).descriptor;
      if (!this.includeForSession(sessionId, targetId) || session.binding.generation !== generation || session.binding.opaqueRef !== original.binding.opaqueRef
        || session.permissionMode !== original.permissionMode || session.planMode !== original.planMode || session.worktree?.path !== original.worktree?.path
        || operationBodyHash(session.remoteWorkspace ?? null) !== operationBodyHash(binding ?? null) || store.getTarget(targetId).revision !== target.revision
        || item.attemptId !== input.attemptId || item.sessionId !== sessionId || item.runId !== run.id || item.operationId !== queue.operationId
        || item.bodyHash !== queue.bodyHash || item.disposition !== "prompt" || isInternalContinuation(item.body) || item.body.messagingOrigin
        || !["dispatching", "backend_accepted"].includes(item.state) || run.sessionId !== sessionId || run.parentRunId || run.activeAttemptId !== attempt.id
        || attempt.runId !== run.id || attempt.generation !== generation || attempt.endedAt !== undefined) throw unavailable();
      if (guest) {
        const share = shares.active(guest.shareId);
        if (group || guest.sessionId !== sessionId || share.sessionId !== sessionId || guest.shareGeneration !== share.shareGeneration ||
          !share.members.some(m => m.memberId === guest.memberId && m.memberGeneration === guest.memberGeneration && m.status === "active")) throw unavailable();
      }
    };
    check();
    const paths = deliveryPaths(parsed.data.files, root, binding && remoteWorkspacePathStyle(binding));
    const safeText = (value: string) => this.options.redact(value) === value && redactSecrets(value) === value && !/[\p{Cc}\p{Bidi_Control}]/u.test(value);
    if (paths.some(file => !safeText(file.path) || file.title && !safeText(file.title)
      || !file.relativeName && (!owner || !context.authorizeTaskPath))) throw unavailable();
    const id = "file-delivery:" + requestIdentity;
    const body = { sessionId, targetId, generation, input, requestBodyHash, root: operationBodyHash(root), group: group?.scope ?? null };
    const claim = store.claimDeferredEffectOperation<Delivered>({ id, kind: "file_delivery", body }, check);
    if (!claim.claimed) return claim.value.result;
    const staged: ArtifactRecord[] = [];
    try {
      const relativeNames = paths.map(file => file.relativeName!);
      if (group) await group.assertFiles(relativeNames);
      check();
      const remote = binding ? await this.options.remote(binding, signal) : undefined;
      if (remote) {
        if (operationBodyHash(binding) !== operationBodyHash(remote.binding) || remote.pathStyle !== remoteWorkspacePathStyle(remote.binding)) throw unavailable();
        checks.push(() => { remote.assertCurrent(); remote.assertFilesCurrent(); });
      }
      const expiresAt = Date.now() + 10 * 60_000;
      for (const file of paths) {
        check();
        const source = { root, ...file, artifacts, check, signal, expiresAt };
        staged.push(remote ? await stageRemoteDelivery(source, remote) : await stageLocalDelivery({
          ...source, ...(owner && context.authorizeTaskPath ? { authorize: context.authorizeTaskPath } : {}), retain: guard => checks.push(guard)
        }));
      }
      check();
      const files = staged.map((item, index) => ({ name: item.fileName ?? basename(paths[index]!.path),
        size: item.byteLength, ...(paths[index]!.title ? { title: paths[index]!.title } : {}) }));
      const text = JSON.stringify({ ok: true, files, message: "Created file cards in this task. Download and external delivery are unconfirmed." });
      if (Buffer.byteLength(text) > 8192) throw new Error("File names or titles are too long. Split the delivery.");
      const result = normalize({ content: [{ type: "text", text }], isError: false });
      if (group) await group.assertFiles(relativeNames);
      store.completeDeferredEffectOperation(id, claim.operation.bodyHash, transaction => {
        check();
        for (const [index, artifact] of staged.entries()) {
          const title = paths[index]!.title;
          const { blob } = transaction.adoptSessionArtifact({ sessionId, runId: input.runId,
            blob: transaction.getArtifact(artifact.id).blob, ...(title ? { title } : {}) });
          transaction.appendEvent({ backendId: original.backendId, sessionId, targetId, generation,
            runId: input.runId, attemptId: input.attemptId, operationId: id, traceId: "artifact:" + blob.id,
            metadata: { namespace: "joko.file_delivery", fields: {
              [NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD]: nativeBindingFingerprint(original.binding.opaqueRef)
            } },
            payload: { type: "artifact", artifact: blob, purpose: "file" } });
        }
        return { result, ids: staged.map(item => item.id) };
      });
      return result;
    } catch {
      store.releaseArtifactStaging(staged.map(item => item.id));
      const error = new JokoError({ code: "FILE_DELIVERY_FAILED", retryable: false, stateMayHaveChanged: false,
        message: "Cannot create file cards. Check file access, size, titles and the current task.", phase: "effect",
        recovery: "Choose regular, nonempty files with no private credentials and try a new delivery." });
      store.failEffectOperation(id, claim.operation.bodyHash, error);
      throw error;
    }
  }
}

/** Only the service's committed receipt can make an explicit file eligible for
 * this group execution. Never interpret a model's output as an export grant. */
export function groupDeliveryArtifact(store: OperationalStore, event: PersistedEvent, scope: GroupFileDelivery, root: string) {
  scope.assertCurrent();
  if (event.payload.type !== "artifact" || event.metadata?.namespace !== "joko.file_delivery" || !event.runId
    || !event.attemptId || !event.operationId?.startsWith("file-delivery:")) return;
  const { sessionId, targetId, generation } = event;
  const operation = store.findOperation<Delivered>(event.operationId);
  const owner = store.findArtifact(event.payload.artifact.id);
  const session = store.getSession(sessionId).descriptor, queue = store.findQueueItemByRunId(sessionId, event.runId);
  if (!queue || event.attemptId !== queue.attemptId || targetId !== session.targetId
    || generation !== session.binding.generation || (session.worktree?.path ?? store.getTarget(targetId).descriptor.workspaceRoot) !== root
    || !owner || owner.deletedAt !== undefined || owner.sessionId !== sessionId || owner.runId !== event.runId
    || operationBodyHash(owner.blob) !== operationBodyHash(event.payload.artifact)
    || operation?.status !== "completed" || operation.kind !== "file_delivery" || !operation.response?.ids.includes(owner.blob.id)
    || !operation.body || typeof operation.body !== "object" || !("requestBodyHash" in operation.body)) return;
  const input = { id: queue.id, runId: event.runId, attemptId: event.attemptId };
  if (operation.bodyHash !== operationBodyHash({ sessionId, targetId, generation, input, requestBodyHash: operation.body.requestBodyHash,
    root: operationBodyHash(root), group: scope.scope })) return;
  return owner.blob;
}
