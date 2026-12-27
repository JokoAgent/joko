import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import { MOBILE_DIAGNOSTIC_STORAGE_BYTES, PhoneDiagnosticDecision, PhoneDiagnosticRequestSchema,
  PhoneDiagnosticsService, verifyMobileDiagnosticJournal, type PhoneDiagnosticRequest,
  type ResolvePhoneDiagnosticRequestRequest, type ResolvePhoneDiagnosticRequestResponse } from "@joko/contracts";
import { TaskShareStore, type ConnectionRecord, type OperationalStore } from "@joko/store";

import type { ArtifactRecord, ArtifactStore } from "./artifact-store.js";
import type { ConnectionManager } from "./connection-manager.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import type { SessionHost } from "./session-host.js";

type Receipt = Pick<ResolvePhoneDiagnosticRequestResponse, "requestId" | "revision" | "decision" | "queueItemId">;
interface Request {
  value: PhoneDiagnosticRequest;
  readonly connection: ConnectionRecord;
  readonly runId: string;
  readonly targetId: string;
  readonly platform: "android" | "ios";
  decision?: string;
  flight?: Promise<Receipt>;
  receipt?: Receipt;
}

export class PhoneDiagnosticRequests {
  readonly #active = new Map<string, Request>();

  constructor(private readonly options: {
    readonly store: OperationalStore;
    readonly connections: ConnectionManager;
    readonly artifacts: ArtifactStore;
    readonly host: () => SessionHost | undefined;
    readonly computerName: string;
    readonly now?: () => number;
  }) {}

  #now(): number { return (this.options.now ?? Date.now)(); }

  request(input: BridgeToolCallContext, purpose: string): PhoneDiagnosticRequest {
    const { store, connections } = this.options;
    const { sessionId, generation, targetId, inputQueueItem } = input;
    if (!input.localProductScope || !input.assertCurrent || !inputQueueItem) throw this.#unavailable();
    input.assertCurrent();
    const queue = store.getQueueItem(inputQueueItem.id);
    const run = store.getRun(queue.runId).descriptor;
    const operation = store.findOperation(queue.operationId);
    if (queue.sessionId !== sessionId || queue.runId !== inputQueueItem.runId || queue.attemptId !== inputQueueItem.attemptId
      || run.source !== "user" || run.parentRunId !== undefined || queue.disposition !== "prompt" || queue.body.messagingOrigin
      || queue.body.automaticContinuation || queue.body.objectiveContinuation || queue.body.inputHandoffContinuation
      || operation?.status !== "completed" || operation.connectionId === undefined
      || (operation.kind !== "sendInput" && operation.kind !== "send_input")
      || operation.id.startsWith("phone-diagnostic:")
      || new TaskShareStore(store).getAuthorForOperation(queue.operationId)) throw this.#unavailable();
    const connection = connections.fence(store.getConnection(operation.connectionId));
    const platform = store.getDevice(connection.deviceId).platform;
    if (platform !== "android" && platform !== "ios") throw this.#unavailable();
    this.#assertRecipient(connection, sessionId, BigInt(generation), targetId);
    if (!purpose.trim() || purpose.length > 400 || /[\0\r\n]/u.test(purpose)) throw new ConnectError("Explain why the logs are needed in one short sentence.", Code.InvalidArgument);
    for (const [id, request] of this.#active) if (request.value.expiresAtMs <= BigInt(this.#now()) && !request.flight) this.#active.delete(id);
    const previous = this.#active.get(sessionId);
    if (previous?.decision !== undefined && !previous.receipt) {
      throw new ConnectError("The original phone decision is still pending.", Code.FailedPrecondition);
    }
    if (previous?.runId === run.id && previous.value.sessionGeneration === BigInt(generation)) {
      if (previous.targetId !== targetId || previous.connection.id !== connection.id
        || previous.connection.authKeyDigest !== connection.authKeyDigest || previous.connection.deviceId !== connection.deviceId
        || previous.platform !== platform) throw this.#unavailable();
      if (previous.receipt) throw new ConnectError("The original phone has already decided on this request.", Code.FailedPrecondition);
      if (previous.value.purpose !== purpose) {
        // A changed explanation requires a fresh decision, with the original deadline.
        previous.value = create(PhoneDiagnosticRequestSchema, { ...previous.value, purpose, revision: previous.value.revision + 1n });
      }
      return previous.value;
    }
    if (!previous && this.#active.size >= 256) throw new ConnectError("Too many pending phone requests.", Code.ResourceExhausted);
    const value = create(PhoneDiagnosticRequestSchema, {
      requestId: randomUUID(), revision: 1n, sessionId, sessionGeneration: BigInt(generation), purpose,
      supportsHoldInterruption: platform === "ios",
      computerName: this.options.computerName, expiresAtMs: BigInt(this.#now() + 10 * 60_000)
    });
    this.#active.set(sessionId, { value, connection, runId: run.id, targetId, platform });
    return value;
  }

  service(): ServiceImpl<typeof PhoneDiagnosticsService> {
    return {
      getPhoneDiagnosticRequest: (input, context) => {
        const connection = this.options.connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
        const entry = this.#visible(input.sessionId, input.sessionGeneration, connection);
        return { request: entry?.receipt ? undefined : entry?.value };
      },
      resolvePhoneDiagnosticRequest: (input, context) => {
        const connection = this.options.connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
        return this.#resolve(input, connection, context.signal);
      }
    };
  }

  #visible(sessionId: string, generation: bigint, connection: ConnectionRecord): Request | undefined {
    const entry = this.#active.get(sessionId);
    if (!entry || entry.value.sessionGeneration !== generation || entry.value.expiresAtMs <= BigInt(this.#now())
      || entry.connection.id !== connection.id || entry.connection.authKeyDigest !== connection.authKeyDigest) return undefined;
    try { this.#assertRecipient(connection, sessionId, generation, entry.targetId); }
    catch { return undefined; }
    return entry;
  }

  #assertRecipient(connection: ConnectionRecord, sessionId: string, generation: bigint, targetId: string): void {
    const { store, connections } = this.options;
    connections.fence(connection);
    const device = store.getDevice(connection.deviceId);
    const task = store.getSession(sessionId).descriptor;
    const target = store.getTarget(targetId).descriptor;
    if (device.kind !== "mobile" || device.state !== "active"
      || task.archived || task.deletedAt !== undefined || task.derivationOrigin?.sideChat
      || task.targetId !== targetId || BigInt(task.binding.generation) !== generation
      || !target.trusted || task.remoteWorkspace || target.remoteWorkspace
      || !connections.taskActivity.hasConnectionTaskView(sessionId, connection)) throw this.#unavailable();
  }

  #unavailable(): ConnectError {
    return new ConnectError("The original mobile sender is not viewing this task or is no longer authorized.", Code.FailedPrecondition);
  }

  async #resolve(input: ResolvePhoneDiagnosticRequestRequest, connection: ConnectionRecord, signal: AbortSignal): Promise<Receipt> {
    const entry = this.#visible(input.sessionId, input.sessionGeneration, connection);
    if (!entry || entry.value.requestId !== input.requestId || entry.value.revision !== input.expectedRevision) {
      throw new ConnectError("The original phone diagnostic request is unavailable.", Code.NotFound);
    }
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (this.#visible(input.sessionId, input.sessionGeneration, connection) !== entry) throw this.#unavailable();
    };
    assertCurrent();
    const { decision, requestId, expectedRevision: revision } = input;
    let bytes: Uint8Array | undefined;
    if (decision === PhoneDiagnosticDecision.SHARE) {
      try { bytes = verifyMobileDiagnosticJournal(input.diagnosticsJson, entry.platform); }
      catch { throw new ConnectError("Share a valid redacted mobile diagnostic journal.", Code.InvalidArgument); }
    } else if (decision !== PhoneDiagnosticDecision.DECLINE || input.diagnosticsJson.byteLength !== 0) {
      throw new ConnectError("Choose whether to share this phone's diagnostics.", Code.InvalidArgument);
    }
    const sha256 = bytes && createHash("sha256").update(bytes).digest("hex");
    const digest = JSON.stringify([decision, sha256]);
    if (entry.decision !== undefined && entry.decision !== digest) {
      throw new ConnectError("This request already has a different decision.", Code.AlreadyExists);
    }
    if (entry.receipt) return entry.receipt;
    if (entry.flight) return entry.flight;
    entry.decision = digest;
    const operationId = `phone-diagnostic:${requestId}:${revision}`;
    const share = bytes && sha256
      ? this.#share(entry, operationId, bytes, sha256, assertCurrent).then(queueItemId => ({ requestId, revision, decision, queueItemId }))
      : Promise.resolve({ requestId, revision, decision });
    entry.flight = share;
    try {
      const receipt = await share;
      entry.receipt = receipt;
      return receipt;
    } catch (error) {
      const operation = this.options.store.findOperation(operationId);
      if (operation === undefined || operation.status === "failed") {
        entry.decision = undefined;
        if (operation) entry.value = create(PhoneDiagnosticRequestSchema, { ...entry.value, revision: revision + 1n });
      }
      throw error;
    } finally { entry.flight = undefined; }
  }

  async #share(entry: Request, operationId: string, bytes: Uint8Array, sha256: string, assertCurrent: () => void): Promise<string> {
    const { artifacts, host: getHost } = this.options;
    const host = getHost();
    if (!host) throw this.#unavailable();
    const { sessionId, requestId } = entry.value;
    let uploaded: ArtifactRecord | undefined;
    const result = await host.mutate({
      operationId, connection: entry.connection, kind: "sendInput", body: { phoneDiagnosticRequestId: requestId, sha256 },
      precondition: assertCurrent,
      effect: async () => {
        assertCurrent();
        const ticket = await artifacts.createUploadTicket({
          expectedSha256: sha256, expectedSize: bytes.byteLength, maximumSize: MOBILE_DIAGNOSTIC_STORAGE_BYTES,
          mimeType: "application/json", fileName: "joko-mobile-diagnostics.json"
        });
        assertCurrent();
        uploaded = await artifacts.acceptUpload(ticket.ticketId, ticket.secret, Readable.from([bytes]));
      },
      commit: store => {
        assertCurrent();
        if (!uploaded) throw this.#unavailable();
        const { id, sha256, byteLength, mimeType, fileName } = uploaded;
        const queued = host.commitQueuedInput(store, {
          operationId, sessionId,
          prompt: { text: "", images: [], mentions: [], disposition: "prompt", files: [{ blob: { id, sha256, byteLength, mimeType,
            ...(fileName === undefined ? {} : { fileName }) } }] }
        });
        return { accepted: true, resultCase: "queueItem", entityId: queued.queueItemId };
      }
    });
    if (!result.value.entityId) throw this.#unavailable();
    if (!result.replayed) host.drainQueuedInput(sessionId);
    return result.value.entityId;
  }
}
