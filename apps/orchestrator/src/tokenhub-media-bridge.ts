import { JokoError, type BlobRef } from "@joko/core";
import { OperationInProgressError, OperationPreviouslyFailedError, type OperationalStore } from "@joko/store";
import type { ArtifactStore } from "./artifact-store.js";
import { backendRoutingEnabled } from "./backend-model-access.js";
import type { ProviderCatalogManager, TokenHubMediaIdentity } from "./credential-manager.js";
import { PinnedHttpsAudioResultDownloader, type McpAudioResultDownloader } from "./mcp-audio-result-mapping.js";
import type { BridgeToolCallContext, BridgeToolCallResult, BridgeToolProvider, McpToolDescriptor } from "./mcp-router.js";
import { sniffMediaMime } from "./extension-cards/media-sniff.js";
import type { SessionHost } from "./session-host.js";
import { parseTokenHubResponse, prepareTokenHubRequest, tokenHubInputSchema, tokenHubPollRequest,
  tokenHubTools, type TokenHubOutput, type TokenHubRequest } from "./tokenhub-media-protocol.js";

const operationKind = "mcp_tokenhub_media";
const receiptPattern = /^mcp-tokenhub:[a-f0-9]{64}$/u;
const statusName = "tokenhub_status";
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const unavailable = () => new Error("The original media request or model connection is unavailable.");
const routeKey = (route: TokenHubMediaIdentity) => [route.backendId, route.providerId, route.model.id].join("/");

interface Owner {
  readonly sessionId: string;
  readonly targetId: string;
  readonly generation: number;
  readonly connectionId: string;
  readonly runId: string;
}

interface Submission extends Owner {
  readonly requestBodyHash: string;
  readonly route: TokenHubMediaIdentity;
}

type Receipt = { readonly taskId: string } | { readonly blobId: string };
type Guard = () => void;

/** A fixed-purpose Pi bridge. Media models never acquire a general inference
 * connection and the signed result URL never enters an operation or tool result. */
export class TokenHubMediaBridge implements BridgeToolProvider {
  readonly id = "joko-tokenhub-media";
  readonly ownerOnlyInSharedTask = true;
  readonly #polling = new Set<string>();
  readonly #download: McpAudioResultDownloader;
  #routes: readonly TokenHubMediaIdentity[] = [];
  #signature = "";
  #generation = 1;

  constructor(readonly options: {
    readonly store: OperationalStore;
    readonly providers: ProviderCatalogManager;
    readonly usageOwnerId: string;
    readonly artifacts: Pick<ArtifactStore, "readBlob" | "ingestBytes" | "maximumBlobBytes">;
    readonly captureOwner: SessionHost["captureOwnerInputConnection"];
    readonly fetch: (url: URL, init: RequestInit, beforeDispatch: Guard) => Promise<Response>;
    readonly download?: McpAudioResultDownloader;
  }) {
    this.#download = options.download ?? new PinnedHttpsAudioResultDownloader().download;
  }

  get generation() { this.#refresh(); return this.#generation; }
  get available() { this.#refresh(); return this.#routes.length > 0; }

  includeForTarget(targetId: string): boolean {
    try {
      const target = this.options.store.getTarget(targetId).descriptor;
      return target.backendId === this.options.providers.nativeAuthenticationBackendId && target.trusted && target.remoteWorkspace === undefined;
    } catch { return false; }
  }

  includeForSession(sessionId: string, targetId: string): boolean {
    try {
      // Pi freezes the initial tool set before committing the new Session.
      // Invocation separately requires a live Session and its exact owned input.
      if (!this.includeForTarget(targetId)) return false;
      const { store } = this.options;
      const session = store.findSession(sessionId)?.descriptor;
      return !session || session.backendId === this.options.providers.nativeAuthenticationBackendId && session.targetId === targetId
        && !session.archived && !session.hidden && session.deletedAt === undefined && !session.automationOrigin && !session.derivationOrigin?.sideChat
        && !session.remoteWorkspace && !store.findSessionRuntimePolicy(sessionId) && !store.findCollaborationWorkerBySession(sessionId);
    } catch { return false; }
  }

  get tools(): readonly McpToolDescriptor[] {
    if (!this.available) return [];
    const tools: McpToolDescriptor[] = [];
    for (const purpose of new Set(this.#routes.map(route => route.model.purpose))) {
      const keys = this.#routes.filter(route => route.model.purpose === purpose).map(routeKey);
      const { name, description } = tokenHubTools[purpose];
      tools.push({ serverId: this.id, name, runtimeName: name, description: description + " Uses the selected TokenHub API key and may incur charges.",
        requiresNativeRoot: true, requiresPermission: true, inputSchema: tokenHubInputSchema(purpose, keys) });
    }
    if (this.#routes.some(route => route.model.purpose === "video_generation")) tools.push({
      serverId: this.id, name: statusName, runtimeName: statusName, requiresNativeRoot: true, requiresPermission: false,
      description: "Retrieve the original TokenHub video. Poll only while pending or after a download interruption.",
      inputSchema: { type: "object", additionalProperties: false, required: ["receipt"], properties: { receipt: { type: "string" } } }
    });
    return tools;
  }

  #refresh(): void {
    const { store, providers } = this.options;
    let routes = providers.listTokenHubMediaRoutes();
    if (routes.length) {
      const backendId = providers.nativeAuthenticationBackendId;
      const backend = store.listBackends().find(row => row.descriptor.id === backendId)?.descriptor;
      if (backend?.adapterKind !== "pi" || !backend.capabilities.get("provider.managed_catalog")?.supported || !backendRoutingEnabled(store, backendId)) routes = [];
    }
    const signature = JSON.stringify(routes);
    if (signature !== this.#signature) { this.#routes = routes; this.#signature = signature; this.#generation++; }
  }

  async callTool(name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal | undefined, context: BridgeToolCallContext): Promise<BridgeToolCallResult> {
    const { store } = this.options;
    const { sessionId, targetId, generation, inputQueueItem: input, assertCurrent: bridge, assertNativeRoot: native } = context;
    if (!this.available || !context.localProductScope || !input || !bridge || !native || !this.includeForSession(sessionId, targetId)
      || context.providerGeneration !== this.#generation || context.nativeRootQueueInput && context.nativeRootQueueInput.queueItemId !== input.id) throw unavailable();
    const owner = this.options.captureOwner(sessionId, input);
    const queue = store.getQueueItem(input.id);
    const revision = store.getTarget(targetId).revision;
    const identity: Owner = { sessionId, targetId, generation, connectionId: owner.connection.id, runId: input.runId };
    const assertCurrent = () => {
      signal?.throwIfAborted();
      bridge(); native(); owner.assertCurrent(); context.nativeRootQueueInput?.assertCurrent();
      const session = store.getSession(sessionId).descriptor;
      if (!this.includeForSession(sessionId, targetId) || session.binding.generation !== generation || store.getTarget(targetId).revision !== revision
        || store.getRun(input.runId).descriptor.parentRunId || queue.disposition !== "prompt" || (queue.executionOverrides?.planMode ?? session.planMode)
        || this.generation !== context.providerGeneration) throw unavailable();
    };
    assertCurrent();
    if (name === statusName) {
      const receipt = args["receipt"];
      if (typeof receipt !== "string" || !receiptPattern.test(receipt) || Object.keys(args).length !== 1) throw unavailable();
      return this.#status(receipt, identity, assertCurrent, signal);
    }
    const route = this.#routes.find(item => tokenHubTools[item.model.purpose].name === name && routeKey(item) === args["model"]);
    const receipt = "mcp-tokenhub:" + context.requestIdentity;
    if (!route || !receiptPattern.test(receipt) || !context.requestBodyHash) throw unavailable();
    const body = { ...identity, route, requestBodyHash: context.requestBodyHash };
    const request = await prepareTokenHubRequest(route.model, args, async ids => {
      if (!context.nativeRootQueueInput) throw unavailable();
      const attached = new Map(queue.body.images.map(({ blob }) => [blob.id, blob]));
      const urls: string[] = [];
      let total = 0;
      for (const id of ids) {
        assertCurrent();
        const blob = attached.get(id);
        if (!blob || !imageTypes.has(blob.mimeType) || blob.byteLength < 1
          || (total += blob.byteLength) > Math.min(this.options.artifacts.maximumBlobBytes, 24 * 1024 * 1024)) throw unavailable();
        const read = await this.options.artifacts.readBlob(blob);
        assertCurrent();
        if (read.data.byteLength !== blob.byteLength || read.mimeType !== blob.mimeType || sniffMediaMime(read.data) !== blob.mimeType) throw unavailable();
        urls.push("data:" + blob.mimeType + ";base64," + Buffer.from(read.data).toString("base64"));
      }
      return urls;
    });
    return this.#submit(request, receipt, body, assertCurrent, signal);
  }

  async #submit(request: TokenHubRequest, receipt: string, body: Submission, guard: Guard, signal?: AbortSignal): Promise<BridgeToolCallResult> {
    const { store } = this.options;
    let claimHash: string | undefined;
    let replay: Receipt | undefined;
    try {
      const output = await this.#execute(request, body.route, guard, () => {
        const claim = store.claimDeferredEffectOperation<Receipt>({ id: receipt, kind: operationKind, body });
        if (!claim.claimed) { replay = claim.value; throw unavailable(); }
        claimHash = claim.operation.bodyHash;
      }, signal);
      if (!claimHash) throw unavailable();
      guard();
      if (output.kind === "failed") throw new SubmissionRejected();
      const result = output.kind === "pending" ? { taskId: output.taskId }
        : { blobId: await this.#materialize(output, receipt, body, body.generation, guard, signal) };
      guard();
      store.completeDeferredEffectOperation(receipt, claimHash, () => result);
      return this.#receiptResult(receipt, result);
    } catch (error) {
      if (claimHash !== undefined) {
        const rejected = error instanceof SubmissionRejected;
        store.failEffectOperation(receipt, claimHash, new JokoError({ code: rejected ? "MEDIA_REJECTED" : "MEDIA_SUBMISSION_UNKNOWN",
          message: rejected ? "TokenHub rejected the request." : "TokenHub may have accepted the request. Do not resubmit it.",
          recovery: rejected ? "Check the selected model, credentials and input." : "Verify the original request with TokenHub before retrying.",
          retryable: false, phase: "dispatch", stateMayHaveChanged: !rejected }));
        guard();
        return mediaResult(receipt, rejected ? "failed" : "submission_unknown");
      }
      guard();
      if (replay) return this.#receiptResult(receipt, replay);
      if (error instanceof OperationInProgressError) return mediaResult(receipt, "submission_unknown");
      if (error instanceof OperationPreviouslyFailedError) {
        const stored = error.storedError as { code?: string } | undefined;
        return mediaResult(receipt, stored?.code === "MEDIA_REJECTED" ? "failed" : "submission_unknown");
      }
      throw unavailable();
    }
  }

  #receiptResult(receipt: string, result: Receipt): BridgeToolCallResult {
    if ("taskId" in result) return mediaResult(receipt, "pending");
    const blob = this.options.store.findArtifact(result.blobId)?.blob;
    if (!blob) throw unavailable();
    return mediaResult(receipt, "done", blob);
  }

  async #status(receipt: string, owner: Owner, guard: Guard, signal?: AbortSignal): Promise<BridgeToolCallResult> {
    const { store } = this.options;
    const operation = store.findOperation<Receipt>(receipt);
    const body = operation?.body as Submission | undefined;
    if (operation?.kind !== operationKind || !body || body.sessionId !== owner.sessionId || body.connectionId !== owner.connectionId
      || body.targetId !== owner.targetId || body.generation > owner.generation || body.route.model.purpose !== "video_generation"
      || !this.#routes.some(route => route.generationId === body.route.generationId)) throw unavailable();
    if (operation.status !== "completed" || !operation.response || !("taskId" in operation.response)) throw unavailable();
    const cached = store.findSetting<string>("session", owner.sessionId, receipt)?.value;
    if (cached) return this.#receiptResult(receipt, { blobId: cached });
    if (this.#polling.has(receipt)) return mediaResult(receipt, "poll_in_progress");
    this.#polling.add(receipt);
    try {
      const taskId = operation.response.taskId;
      const output = await this.#execute(tokenHubPollRequest(body.route.model, taskId), body.route, guard, guard, signal, taskId);
      guard();
      if (output.kind !== "complete") return mediaResult(receipt, output.kind);
      const blobId = await this.#materialize(output, receipt, body, owner.generation, guard, signal);
      guard();
      store.setSetting("session", owner.sessionId, receipt, blobId);
      return this.#receiptResult(receipt, { blobId });
    } catch {
      guard();
      return mediaResult(receipt, "download_unavailable");
    } finally { this.#polling.delete(receipt); }
  }

  async #execute(request: TokenHubRequest, route: TokenHubMediaIdentity, guard: Guard, claim: Guard, signal?: AbortSignal, taskId?: string): Promise<TokenHubOutput> {
    guard();
    const authorization = this.options.providers.resolveTokenHubMediaAuthorization(route);
    if (!authorization) throw unavailable();
    const timeout = AbortSignal.timeout(request.timeoutMs);
    const response = await this.options.fetch(request.url, {
      method: request.body ? "POST" : "GET", credentials: "omit", redirect: "error", headers: { authorization, "content-type": "application/json" },
      ...(request.body ? { body: request.body } : {}), signal: signal ? AbortSignal.any([timeout, signal]) : timeout
    }, () => { guard(); claim(); });
    guard();
    if (!response.ok || response.redirected || Number(response.headers.get("content-length")) > request.maximumResponseBytes) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status >= 400 && response.status < 500 && response.status !== 408) throw new SubmissionRejected();
      throw unavailable();
    }
    // The application transport also enforces a hard streaming bound before buffering.
    const bytes = await response.arrayBuffer();
    guard();
    if (bytes.byteLength > request.maximumResponseBytes) throw unavailable();
    const result = parseTokenHubResponse(route.model, JSON.parse(Buffer.from(bytes).toString("utf8")), taskId);
    const key = authorization.slice("Bearer ".length);
    if (result.kind === "pending" && result.taskId.includes(key) || result.kind === "complete"
      && "url" in result.content && result.content.url.includes(key)) throw unavailable();
    return result;
  }

  async #materialize(output: Extract<TokenHubOutput, { kind: "complete" }>, receipt: string, body: Submission,
    generation: number, guard: Guard, signal?: AbortSignal): Promise<string> {
    const { store, usageOwnerId, artifacts } = this.options;
    const { route, sessionId, runId } = body;
    const { totalTokens, content } = output;
    guard();
    // A transfer can fail after a billable generation. Charge the original Run
    // only once, without inventing token categories or a price for media.
    if (totalTokens !== undefined && store.findUsageObservationMeasuredAt(usageOwnerId, sessionId, receipt) === undefined) {
      store.recordUsageObservation({ ownerId: usageOwnerId, sessionId, generation, sourceId: receipt, runUsage: { runId },
        backendId: route.backendId, providerId: route.providerId, modelId: route.model.id, measuredAt: Date.now(),
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens, observedCostComplete: false });
    }
    const bytes = "bytes" in content ? content.bytes : await this.#download({ url: content.url, allowedHosts: [content.host],
      maximumBytes: artifacts.maximumBlobBytes, rejectRedirects: true, guard, ...(signal ? { signal } : {}) });
    guard();
    const mimeType = sniffMediaMime(bytes);
    if (!mimeType || bytes.length > artifacts.maximumBlobBytes || !(route.model.purpose === "image_generation" ? imageTypes.has(mimeType)
      : route.model.purpose === "video_generation" ? mimeType === "video/mp4" : mimeType === "audio/mpeg" || mimeType === "audio/wav")) throw unavailable();
    const extension = mimeType === "audio/mpeg" ? "mp3" : mimeType.split("/")[1];
    const blob = await artifacts.ingestBytes(bytes, { fileName: "generated-" + mimeType.split("/")[0] + "." + extension, mimeType, assertCurrent: guard });
    guard();
    return blob.id;
  }
}

class SubmissionRejected extends Error {}

function mediaResult(receipt: string, status: string, blob?: BlobRef): BridgeToolCallResult {
  const value = { receipt, status, ...(blob ? { blobId: blob.id } : {}),
    ...(status === "submission_unknown" ? { message: "Do not repeat this request. TokenHub may already have accepted and billed it." } : {}) };
  return { isError: false, content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value,
    ...(blob ? blob.mimeType.startsWith("image/") ? { hostImages: [{ blob, alt: "Generated image" }] }
      : { hostArtifacts: [{ blob, label: blob.mimeType.startsWith("audio/") ? "Generated speech" : "Generated video" }] } : {}) };
}
