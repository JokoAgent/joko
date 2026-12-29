import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";
import { isProviderModelAccessDenied, isProviderRefusalError, MAX_NATIVE_PROMPT_AUDIO_BYTES } from "@joko/core";
import { codexModelRejection } from "@joko/adapter-codex";
import { piProviderModel, type PiManagedModel } from "@joko/adapter-pi";
import { codexModelEfforts } from "./codex-model-effort.js";
import type {
  BackendProviderDescriptor, ManagedProviderOperationLease, ManagedProviderRouteBinding,
  ManagedProviderRouteOwner, ManagedProviderRuntimePort, ManagedProviderSmartRoutingBinding,
  ManagedProviderSmartRoutingRoute, ProviderRuntimeProtocol, ProviderRuntimeSupport, SessionDescriptor, TargetDescriptor
} from "@joko/core";
import type { BackendInstanceSnapshot } from "./backend-instance-registry.js";
import type { ProviderCatalogManager, ProviderDescriptor, ProviderInferenceRoute } from "./credential-manager.js";
import { ManagedClaudeChildUsage, type ClaudeUsageObserver } from "./managed-claude-child-usage.js";
import { createEngineModelRelay, type EngineModelGrant, type EngineModelProcess } from "./extension-model-relay.js";
import { ManagedAnthropicToolIds, supportsManagedAnthropicToolIdRepair } from "./managed-anthropic-tool-ids.js";
import { estimateClaudeInputTokens, prepareClaudeResponsesRequest, writeClaudeResponse } from "./managed-claude-responses.js";
import { isZhipuQuotaExceeded, parseRetryAfterMs, providerLimitKind } from "./provider-connection-test.js";
import { managedProviderFailure, readManagedProviderResponse } from "./managed-provider-response.js";
import { createManagedResponsesSseRepair, createManagedSseRepair, type ManagedResponsesObserver } from "./managed-responses-sse-repair.js";
import { prepareChatCompletion, writeResponsesFromChat } from "./responses-chat-bridge/transport.js";

const BODY_LIMIT = 32 * 1024 * 1024;
const AUDIO_ENCODED_LIMIT = Math.ceil(MAX_NATIVE_PROMPT_AUDIO_BYTES / 3) * 4;
const ENVIRONMENT_NAME = "JOKO_PROVIDER_PROXY_TOKEN";
const MAXIMUM_BINDINGS = 4_096;
const MAXIMUM_SUBTASK_ROUTES = 256;
const MAXIMUM_SMART_DESCENDANTS = 512;
const MAXIMUM_RETIRED_SMART_DESCENDANTS = 4_096;
const MAXIMUM_ANTHROPIC_TOOL_HISTORY_THREADS = 128;
const REQUEST_TIMEOUT_MS = 10 * 60_000;
const UPSTREAM_ERROR_BODY_BYTES = 32 * 1024;
const UPSTREAM_ERROR_READ_MS = 2_000;
const SMART_TOKEN_HEADER = "x-joko-provider-proxy-token";

export function assertManagedProviderOwner(
  owner: ManagedProviderRouteOwner,
  session: SessionDescriptor,
  target: TargetDescriptor,
  instance: Pick<BackendInstanceSnapshot, "state" | "generation">
): void {
  // A trusted service-node workspace can adopt a runtime distinct from its registered Backend.
  const localRuntimeSelection = target.trusted && target.remoteWorkspace === undefined && session.remoteWorkspace === undefined;
  if (session.deletedAt !== undefined || session.id !== owner.sessionId
    || session.targetId !== owner.targetId || target.id !== owner.targetId || session.backendId !== owner.backendId
    || session.binding.generation !== owner.sessionGeneration || (target.backendId !== owner.backendId && !localRuntimeSelection)
    || instance.state !== "available" || instance.generation !== owner.backendInstanceGeneration) {
    throw new Error("Managed Provider operation owner is no longer current.");
  }
}

interface RuntimeOwner {
  readonly backendId: string;
  readonly generation: number;
  readonly clientProtocol?: "anthropic-messages";
  readonly token: string;
  readonly assertCurrent: () => void;
  retired: boolean;
}

interface ActiveOperation {
  readonly claudeUsage: ManagedClaudeChildUsage;
  readonly operationId: string;
  readonly responses: ManagedResponsesAttempts;
  readonly allowPromptAudio: boolean;
  readonly allowImageGeneration: boolean;
  readonly route: ProviderInferenceRoute;
  readonly abort: AbortController;
  readonly assertCurrent: () => void;
  readonly release: () => void;
  readonly subtasks: Map<string, ActiveSubtaskRoute>;
  readonly assertCredentialsCurrent: () => void;
}

interface ActiveSubtaskRoute {
  readonly requestId: string;
  readonly modelId: string;
  readonly revision: string;
  readonly route: ProviderInferenceRoute;
  readonly maxOutputTokens: number | undefined;
  readonly abort: AbortController;
  readonly assertCurrent: () => void;
  readonly release: () => void;
  readonly assertCredentialsCurrent: () => void;
}

interface BindingState {
  readonly id: string;
  readonly runtime: RuntimeOwner;
  readonly owner: ManagedProviderRouteOwner;
  readonly providerId: string;
  readonly modelId: string;
  readonly maxOutputTokens: number | undefined;
  readonly revision: string;
  readonly protocol: ProviderRuntimeProtocol;
  active?: ActiveOperation;
}

interface ActiveSmartOperation {
  readonly operationId: string;
  readonly responses: ManagedResponsesAttempts;
  readonly allowPromptAudio: boolean;
  readonly abort: AbortController;
  readonly assertCurrent: () => void;
  readonly release: () => void;
  readonly descendants: Map<string, string>;
  readonly descendantRoutes: Map<string, ActiveSmartThreadRoute>;
  readonly terminalDescendants: Set<string>;
  readonly root: ActiveSmartThreadRoute;
}

interface ActiveSmartThreadRoute {
  readonly kind: "collab_spawn" | "internal";
  readonly providerId: string;
  readonly modelId: string;
  readonly revision?: string;
  readonly native: boolean;
  readonly route?: ProviderInferenceRoute;
  readonly assertCredentialsCurrent?: () => void;
}

interface SmartBindingState {
  readonly id: string;
  readonly runtime: RuntimeOwner;
  readonly owner: ManagedProviderRouteOwner;
  readonly nativeProviderId: string;
  rootProviderId?: string;
  rootModelId?: string;
  rootRevision?: string;
  readonly revision: string;
  readonly routes: ReadonlyMap<string, ManagedProviderSmartRoutingRoute>;
  readonly retiredDescendants: Set<string>;
  lineageExhausted: boolean;
  rootThreadId?: string;
  active?: ActiveSmartOperation;
}

/** Node-private native HTTP transport. Public RPC, Store and native config never receive its token. */
export class ManagedProviderProxy {
  readonly #server: Server;
  readonly #providers: ProviderCatalogManager;
  readonly #fetch: typeof fetch;
  readonly #fetchForRoute: ((route: ProviderInferenceRoute) => typeof fetch | undefined) | undefined;
  readonly #assertOwner: (owner: ManagedProviderRouteOwner) => void;
  readonly #bindings = new Map<string, BindingState>();
  readonly #engineModels = new Map<string, ReturnType<typeof createEngineModelRelay>>();
  readonly #smartBindings = new Map<string, SmartBindingState>();
  readonly #anthropicToolIds = new Map<string, ManagedAnthropicToolIds>();
  #origin = "";
  #closed = false;

  constructor(options: {
    readonly providers: ProviderCatalogManager;
    readonly assertOwner: (owner: ManagedProviderRouteOwner) => void;
    readonly fetch?: typeof fetch;
    readonly fetchForRoute?: (route: ProviderInferenceRoute) => typeof fetch | undefined;
  }) {
    this.#providers = options.providers;
    this.#assertOwner = options.assertOwner;
    this.#fetch = options.fetch ?? fetch;
    this.#fetchForRoute = options.fetchForRoute;
    this.#server = createServer({ maxHeaderSize: 32 * 1024 }, (request, response) => {
      void this.#handle(request, response).catch(() => { if (!response.destroyed) response.destroy(); });
    });
    this.#server.on("upgrade", (_request, socket) => socket.destroy());
    this.#server.requestTimeout = 30_000;
    this.#server.headersTimeout = 15_000;
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error("Managed Provider proxy is closed.");
    if (this.#origin !== "") return;
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(0, "127.0.0.1", () => { this.#server.off("error", reject); resolve(); });
    });
    const address = this.#server.address();
    if (address === null || typeof address === "string") throw new Error("Managed Provider proxy has no loopback address.");
    this.#origin = `http://127.0.0.1:${address.port}`;
  }

  openExtensionModel(grant: EngineModelGrant, stream: typeof fetch = this.#fetch): EngineModelProcess {
    if (this.#origin === "" || this.#closed || this.#engineModels.size >= MAXIMUM_BINDINGS) throw unavailable();
    const id = randomUUID();
    const relay = createEngineModelRelay({
      ...grant, url: new URL("/engine/" + id + "/v1", this.#origin),
      providers: this.#providers, assertOwner: this.#assertOwner, fetch: stream,
      remove: () => { this.#engineModels.delete(id); }
    });
    this.#engineModels.set(id, relay);
    return relay;
  }

  createRuntime(input: {
    readonly backendId: string;
    readonly generation: number;
    readonly support: ProviderRuntimeSupport;
    readonly clientProtocol?: "anthropic-messages";
    readonly assertCurrent: () => void;
  }): ManagedProviderRuntimePort {
    if (this.#origin === "" || this.#closed) throw new Error("Managed Provider proxy is not running.");
    const runtime: RuntimeOwner = { ...input, token: randomBytes(32).toString("base64url"), retired: false };
    const projectModel = (entry: ProviderDescriptor, model: PiManagedModel) => {
      const row = piProviderModel(entry.provider, model, input.clientProtocol ?? "openai-responses");
      const speed = input.clientProtocol === undefined ? codexApiSpeed(entry, model) : undefined;
      const thinkingLevels = input.clientProtocol === undefined
        ? codexModelEfforts(model, entry.provider.api, row.thinkingLevels) : row.thinkingLevels;
      const { defaultEffort: _default, ...base } = row;
      return { ...base, ...speed, thinkingLevels,
        ...(model.defaultEffort && thinkingLevels.includes(model.defaultEffort) ? { defaultEffort: model.defaultEffort } : {}),
        contextWindow: model.contextWindow ?? 0, maxOutputTokens: model.maxTokens ?? 0 };
    };
    const hasProvider = (providerId: string) => this.#providers.hasManagedProvider(input.backendId, providerId);
    const supported = (protocol: string | undefined): protocol is ProviderRuntimeProtocol =>
      protocol !== undefined && input.support.protocols.includes(protocol as ProviderRuntimeProtocol);
    return {
      support: input.support,
      environment: Object.freeze({ [ENVIRONMENT_NAME]: runtime.token }),
      secretEnvironmentNames: [ENVIRONMENT_NAME],
      dispose: () => {
        runtime.retired = true;
        for (const [id, binding] of this.#bindings) if (binding.runtime === runtime) {
          binding.active?.release(); this.#bindings.delete(id);
        }
        for (const [id, binding] of this.#smartBindings) if (binding.runtime === runtime) {
          binding.active?.release(); this.#smartBindings.delete(id);
        }
      },
      hasProvider,
      getThinkingLevelMap: (providerId, modelId) => {
        const model = this.#providers.listManaged(input.backendId).find((entry) => entry.provider.id === providerId)?.provider.models.find((candidate) => candidate.id === modelId);
        if (model === undefined) throw unavailable();
        return Object.freeze({ ...model.thinkingLevelMap });
      },
      listModels: () => this.#providers.listManaged(input.backendId).flatMap((entry) => {
        if (!entry.enabled || !supported(entry.provider.api)) return [];
        return entry.provider.models.filter((model) => supported(model.api ?? entry.provider.api)
          && this.#providers.hasInferenceModel(input.backendId, entry.provider.id, model.id))
          .map(model => projectModel(entry, model));
      }),
      listSmartRoutingCandidates: () => this.#providers.listManaged(input.backendId).flatMap((entry) => {
        if (!entry.enabled || !supported(entry.provider.api)
          || entry.authenticationState !== "authenticated" && entry.authenticationState !== "not_required") return [];
        return entry.provider.models.flatMap((model) => {
          const protocol = model.api ?? entry.provider.api;
          const identity = protocol === undefined
            ? undefined
            : this.#providers.describeInferenceRoute(input.backendId, entry.provider.id, model.id);
          if (!supported(protocol) || identity === undefined) return [];
          return [{
            providerId: entry.provider.id,
            model: projectModel(entry, model),
            protocol,
            revision: identity.generationId
          }];
        });
      }),
      listProviders: () => this.#providers.listManaged(input.backendId).filter((entry) => supported(entry.provider.api)).map((entry): BackendProviderDescriptor => ({
        providerId: entry.provider.id, displayName: entry.displayName,
        accessKind: entry.provider.keyless ? "managed" : "apiKey", api: entry.provider.api!,
        authenticationState: entry.authenticationState, loginMethods: [], supportsLogin: false, supportsLogout: false,
        supportsRefresh: false, supportsModelRefresh: entry.supportsModelRefresh === true, providesModelPricing: true
      })),
      prepare: async (owner) => {
        // Session creation uses a provisional context. This template grants no HTTP
        // authority; the durable Session is required at activation and every request.
        if (runtime.retired) throw unavailable();
        runtime.assertCurrent();
        if (owner.backendId !== runtime.backendId || owner.backendInstanceGeneration !== runtime.generation) throw unavailable();
        const entry = this.#providers.get(owner.backendId, owner.providerId);
        const model = this.#providers.resolveSessionModel(owner.backendId, owner.providerId, owner.modelId, { sessionId: owner.sessionId });
        const protocol = model?.api ?? entry.provider.api;
        const identity = this.#providers.describeInferenceRoute(owner.backendId, owner.providerId, owner.modelId, { sessionId: owner.sessionId });
        if (!hasProvider(owner.providerId) || model === undefined || !supported(protocol) || identity === undefined) throw unavailable();
        if (this.#bindings.size + this.#smartBindings.size >= MAXIMUM_BINDINGS) {
          throw new Error("Managed Provider route capacity is exhausted.");
        }
        const maxOutputTokens = managedOutputLimit(model.maxTokens);
        const state: BindingState = { id: randomUUID(), runtime, owner: { ...owner }, providerId: owner.providerId,
          modelId: owner.modelId, maxOutputTokens, revision: identity.generationId, protocol };
        this.#bindings.set(state.id, state);
        const assertCurrent = () => {
          this.#assertBinding(state);
          const current = this.#providers.describeInferenceRoute(owner.backendId, owner.providerId, owner.modelId, { sessionId: owner.sessionId });
          if (current?.generationId !== state.revision) throw unavailable();
        };
        const supportsImageGeneration = protocol === "openai-responses" && !runtime.clientProtocol
          && input.support.fields.includes("image_generation") && entry.supportsImageGeneration === true;
        const binding: ManagedProviderRouteBinding = {
          providerId: owner.providerId, model: projectModel(entry, model), protocol,
          ...(supportsImageGeneration ? { supportsImageGeneration: true } : {}),
          ...(protocol === "anthropic-messages" && runtime.clientProtocol === "anthropic-messages" && (
            isOfficialAnthropicMessages(model.baseUrl ?? entry.provider.baseUrl, entry.requestPath)
            || input.support.fields.includes("deferred_tools") && entry.supportsDeferredTools === true
          ) ? { supportsDeferredMcpTools: true } : {}),
          revision: state.revision, baseUrl: `${this.#origin}/managed/${state.id}`, apiKeyEnvironment: ENVIRONMENT_NAME,
          thinkingLevelMap: Object.freeze({ ...model.thinkingLevelMap }),
          assertCurrent,
          activate: async (operation) => {
            assertCurrent();
            this.#assertOwner(state.owner);
            operation.assertCurrent();
            if (operation.signal.aborted || operation.operationId.trim() === "" || state.active !== undefined) throw unavailable();
            const route = this.#providers.resolveInferenceRoute(owner.backendId, owner.providerId, owner.modelId, {
              sessionId: owner.sessionId,
              pinSessionInterface: true
            });
            if (route?.generationId !== state.revision) throw unavailable();
            const abort = new AbortController();
            const release = () => {
              operation.signal.removeEventListener("abort", release);
              if (state.active === active) state.active = undefined;
              for (const subtask of active.subtasks.values()) subtask.release();
              abort.abort();
            };
            const active: ActiveOperation = {
              allowImageGeneration: supportsImageGeneration && operation.allowImageGeneration === true,
              allowPromptAudio: operation.allowPromptAudio === true && runtime.clientProtocol === undefined && route.supportsPromptAudio === true,
              claudeUsage: new ManagedClaudeChildUsage(), operationId: operation.operationId, route, abort, responses: new ManagedResponsesAttempts(),
              assertCurrent: operation.assertCurrent, release, subtasks: new Map(),
              assertCredentialsCurrent: this.#providers.captureInferenceCredentialAuthority(route) };
            state.active = active;
            operation.signal.addEventListener("abort", release, { once: true });
            if (operation.signal.aborted) release();
            const assertActive = () => this.#assertOperation(state, active);
            return {
              ...active.responses.lease(release, assertActive),
              claudeChildRequests: (sessionId: string, taskId: string) => {
                try { assertActive(); } catch { return []; }
                return active.claudeUsage.requests(sessionId, taskId);
              }
            };
          },
          authorizeSubtask: async (subtask) => {
            assertCurrent();
            this.#assertOwner(state.owner);
            const active = state.active;
            if (active === undefined || active.operationId !== subtask.operationId || active.abort.signal.aborted
              || subtask.signal.aborted || subtask.requestId.trim() === "" || subtask.requestId.length > 512
              || subtask.modelId.trim() === "" || subtask.modelId.length > 512
              || active.subtasks.has(subtask.requestId) || active.subtasks.size >= MAXIMUM_SUBTASK_ROUTES) {
              throw unavailable();
            }
            active.assertCurrent();
            subtask.assertCurrent();
            const entry = this.#providers.get(state.owner.backendId, state.providerId);
            const model = entry.provider.models.find((candidate) => candidate.id === subtask.modelId);
            const protocol = model?.api ?? entry.provider.api;
            const identity = this.#providers.describeInferenceRoute(state.owner.backendId, state.providerId, subtask.modelId);
            const route = this.#providers.resolveInferenceRoute(state.owner.backendId, state.providerId, subtask.modelId);
            const maxOutputTokens = managedOutputLimit(model?.maxTokens);
            if (model === undefined || protocol !== state.protocol || identity === undefined || route === undefined
              || route.providerId !== state.providerId || route.modelId !== subtask.modelId
              || route.api !== state.protocol || route.generationId !== identity.generationId) throw unavailable();
            const abort = new AbortController();
            let released = false;
            const release = () => {
              if (released) return;
              released = true;
              subtask.signal.removeEventListener("abort", release);
              if (active.subtasks.get(subtask.requestId) === granted) active.subtasks.delete(subtask.requestId);
              abort.abort();
            };
            const granted: ActiveSubtaskRoute = {
              requestId: subtask.requestId,
              modelId: subtask.modelId,
              revision: identity.generationId,
              route,
              maxOutputTokens,
              abort,
              assertCurrent: subtask.assertCurrent,
              release,
              assertCredentialsCurrent: this.#providers.captureInferenceCredentialAuthority(route)
            };
            active.subtasks.set(subtask.requestId, granted);
            subtask.signal.addEventListener("abort", release, { once: true });
            if (subtask.signal.aborted) release();
            return {
              model: projectModel(entry, model),
              thinkingLevelMap: Object.freeze({ ...model.thinkingLevelMap }),
              release
            };
          },
          dispose: () => { state.active?.release(); this.#bindings.delete(state.id); }
        };
        return binding;
      },
      prepareSmartRouting: async (owner) => {
        if (runtime.retired || owner.backendId !== runtime.backendId
          || owner.backendInstanceGeneration !== runtime.generation
          || !validIdentity(owner.nativeProviderId, 128)
          || ((owner.rootProviderId === undefined) !== (owner.rootModelId === undefined))
          || (owner.rootProviderId !== undefined && !validIdentity(owner.rootProviderId, 128))
          || (owner.rootModelId !== undefined && !validIdentity(owner.rootModelId, 512))
          || !validIdentity(owner.revision, 512)
          || owner.routes.length === 0
          || owner.routes.length > MAXIMUM_SUBTASK_ROUTES
          || this.#bindings.size + this.#smartBindings.size >= MAXIMUM_BINDINGS) throw unavailable();
        runtime.assertCurrent();
        const routes = new Map<string, ManagedProviderSmartRoutingRoute>();
        for (const route of owner.routes) {
          if (!validIdentity(route.providerId, 128) || !validIdentity(route.modelId, 512)
            || !validIdentity(route.revision, 512) || routes.has(route.modelId)
            || route.native !== (route.providerId === owner.nativeProviderId)) throw unavailable();
          if (!route.native) {
            const identity = this.#providers.describeInferenceRoute(owner.backendId, route.providerId, route.modelId);
            const resolved = this.#providers.resolveInferenceRoute(owner.backendId, route.providerId, route.modelId);
            if (identity?.generationId !== route.revision || resolved?.generationId !== route.revision
              || !codexManagedProtocol(resolved.api) || !supported(resolved.api)) throw unavailable();
          }
          routes.set(route.modelId, { ...route });
        }
        let rootRevision: string | undefined;
        if (owner.rootProviderId !== undefined && owner.rootProviderId !== owner.nativeProviderId) {
          const rootModelId = owner.rootModelId;
          if (rootModelId === undefined) throw unavailable();
          const identity = this.#providers.describeInferenceRoute(owner.backendId, owner.rootProviderId, rootModelId, { sessionId: owner.sessionId });
          const route = this.#providers.resolveInferenceRoute(owner.backendId, owner.rootProviderId, rootModelId, { sessionId: owner.sessionId });
          if (identity === undefined || route?.generationId !== identity.generationId
            || !codexManagedProtocol(route.api) || !supported(route.api)) {
            throw unavailable();
          }
          rootRevision = identity.generationId;
        }
        const state: SmartBindingState = {
          id: randomUUID(),
          runtime,
          owner: {
            backendId: owner.backendId,
            backendInstanceGeneration: owner.backendInstanceGeneration,
            targetId: owner.targetId,
            sessionId: owner.sessionId,
            sessionGeneration: owner.sessionGeneration
          },
          nativeProviderId: owner.nativeProviderId,
          ...(owner.rootProviderId === undefined ? {} : { rootProviderId: owner.rootProviderId }),
          ...(owner.rootModelId === undefined ? {} : { rootModelId: owner.rootModelId }),
          ...(rootRevision === undefined ? {} : { rootRevision }),
          revision: owner.revision,
          routes,
          retiredDescendants: new Set(),
          lineageExhausted: false
        };
        this.#smartBindings.set(state.id, state);
        const assertCurrent = () => this.#assertSmartBinding(state);
        const binding: ManagedProviderSmartRoutingBinding = {
          modelProviderId: `joko-smart-${state.id.replace(/-/gu, "")}`,
          baseUrl: `${this.#origin}/smart/${state.id}`,
          proxyTokenEnvironment: ENVIRONMENT_NAME,
          revision: state.revision,
          routes: [...state.routes.values()].map((route) => ({ ...route })),
          assertCurrent,
          bindRoot: ({ threadId, providerId, modelId }) => {
            assertCurrent();
            if (!validIdentity(threadId, 512) || !validIdentity(providerId, 128) || !validIdentity(modelId, 512)
              || (state.rootThreadId !== undefined && state.rootThreadId !== threadId)
              || (state.rootProviderId !== undefined && state.rootProviderId !== providerId)
              || (state.rootModelId !== undefined && state.rootModelId !== modelId)) throw unavailable();
            if (providerId !== state.nativeProviderId) {
              const identity = this.#providers.describeInferenceRoute(state.owner.backendId, providerId, modelId, { sessionId: state.owner.sessionId });
              const route = this.#providers.resolveInferenceRoute(state.owner.backendId, providerId, modelId, { sessionId: state.owner.sessionId });
              if (identity === undefined || route?.generationId !== identity.generationId
                || !codexManagedProtocol(route.api) || !supported(route.api)) throw unavailable();
              state.rootRevision = identity.generationId;
            } else {
              state.rootRevision = undefined;
            }
            state.rootProviderId = providerId;
            state.rootModelId = modelId;
            state.rootThreadId = threadId;
          },
          registerDescendant: (childThreadId, parentThreadId) => {
            this.#assertSmartBinding(state, false);
            const active = state.active;
            // Historical projection may be installed while no user operation
            // owns Provider authority. It remains display-only; the first live
            // collab_spawn request can register under the active lease.
            if (active !== undefined) this.#registerSmartDescendant(state, active, childThreadId, parentThreadId);
          },
          completeDescendant: (threadId) => {
            // Completion only removes authority. Keep it best-effort even when
            // a concurrent credential/catalog revision has already fenced
            // further dispatches through assertCurrent().
            if (!validIdentity(threadId, 512) || this.#smartBindings.get(state.id) !== state) return;
            const active = state.active;
            if (active?.descendants.has(threadId) === true) active.terminalDescendants.add(threadId);
          },
          activate: async (operation) => {
            assertCurrent();
            this.#assertOwner(state.owner);
            operation.assertCurrent();
            if (operation.signal.aborted || !validIdentity(operation.operationId, 512)
              || state.rootThreadId === undefined || state.rootProviderId === undefined
              || state.rootModelId === undefined || state.active !== undefined) throw unavailable();
            const abort = new AbortController();
            const release = () => {
              operation.signal.removeEventListener("abort", release);
              if (state.active === active) {
                state.active = undefined;
                for (const threadId of active.descendants.keys()) {
                  if (state.retiredDescendants.size >= MAXIMUM_RETIRED_SMART_DESCENDANTS) {
                    state.lineageExhausted = true;
                    break;
                  }
                  state.retiredDescendants.add(threadId);
                }
              }
              abort.abort();
            };
            const active: ActiveSmartOperation = {
              allowPromptAudio: operation.allowPromptAudio === true,
              operationId: operation.operationId,
              responses: new ManagedResponsesAttempts(),
              abort,
              assertCurrent: operation.assertCurrent,
              release,
              descendants: new Map(),
              descendantRoutes: new Map(),
              terminalDescendants: new Set(),
              root: this.#captureSmartThreadRoute(state, { ...smartRootRoute(state), kind: "internal" })
            };
            state.active = active;
            operation.signal.addEventListener("abort", release, { once: true });
            if (operation.signal.aborted) release();
            return active.responses.lease(release, () => this.#assertSmartOperation(state, active));
          },
          dispose: () => {
            state.active?.release();
            this.#smartBindings.delete(state.id);
          }
        };
        return binding;
      }
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#anthropicToolIds.clear();
    for (const relay of this.#engineModels.values()) relay.close();
    for (const binding of this.#bindings.values()) binding.active?.release();
    this.#bindings.clear();
    for (const binding of this.#smartBindings.values()) binding.active?.release();
    this.#smartBindings.clear();
    this.#server.closeAllConnections();
    if (this.#server.listening) await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #assertBinding(state: BindingState): void {
    if (this.#closed || state.runtime.retired || this.#bindings.get(state.id) !== state) throw unavailable();
    state.runtime.assertCurrent();
  }

  #assertOperation(state: BindingState, operation: ActiveOperation): void {
    this.#assertBinding(state);
    this.#assertOwner(state.owner);
    if (state.active !== operation || operation.abort.signal.aborted || operation.route.generationId !== state.revision
      || operation.route.backendId !== state.owner.backendId || operation.route.providerId !== state.providerId
      || operation.route.modelId !== state.modelId) throw unavailable();
    operation.assertCurrent();
    operation.assertCredentialsCurrent();
  }

  #assertSubtask(state: BindingState, operation: ActiveOperation, subtask: ActiveSubtaskRoute): void {
    this.#assertOperation(state, operation);
    if (operation.subtasks.get(subtask.requestId) !== subtask || subtask.abort.signal.aborted
      || subtask.route.generationId !== subtask.revision || subtask.route.backendId !== state.owner.backendId
      || subtask.route.providerId !== state.providerId || subtask.route.modelId !== subtask.modelId
      || subtask.route.api !== state.protocol) throw unavailable();
    subtask.assertCurrent();
    subtask.assertCredentialsCurrent();
  }

  #assertSmartBinding(state: SmartBindingState, admission = true): void {
    if (this.#closed || state.runtime.retired || state.lineageExhausted
      || this.#smartBindings.get(state.id) !== state) throw unavailable();
    state.runtime.assertCurrent();
    if (admission && state.rootRevision !== undefined) {
      if (state.rootProviderId === undefined || state.rootModelId === undefined
        || this.#providers.describeInferenceRoute(state.owner.backendId, state.rootProviderId, state.rootModelId, { sessionId: state.owner.sessionId })?.generationId !== state.rootRevision) {
        throw unavailable();
      }
    }
  }

  #assertSmartOperation(state: SmartBindingState, operation: ActiveSmartOperation): void {
    this.#assertSmartBinding(state, false);
    this.#assertOwner(state.owner);
    if (state.active !== operation || operation.abort.signal.aborted || state.rootThreadId === undefined) throw unavailable();
    operation.assertCurrent();
    operation.root.assertCredentialsCurrent?.();
  }

  #captureSmartThreadRoute(state: SmartBindingState, selected: ActiveSmartThreadRoute): ActiveSmartThreadRoute {
    if (selected.native) return selected;
    const route = this.#providers.resolveInferenceRoute(state.owner.backendId, selected.providerId, selected.modelId, {
      sessionId: state.owner.sessionId,
      pinSessionInterface: true
    });
    if (selected.revision === undefined || route?.generationId !== selected.revision || !codexManagedProtocol(route.api)) throw unavailable();
    return { ...selected, route, assertCredentialsCurrent: this.#providers.captureInferenceCredentialAuthority(route) };
  }

  #registerSmartDescendant(
    state: SmartBindingState,
    operation: ActiveSmartOperation,
    childThreadId: string,
    parentThreadId: string
  ): void {
    if (!validIdentity(childThreadId, 512) || !validIdentity(parentThreadId, 512)
      || childThreadId === state.rootThreadId || state.rootThreadId === undefined
      || state.active !== operation || state.lineageExhausted
      || state.retiredDescendants.has(childThreadId)) throw unavailable();
    const existing = operation.descendants.get(childThreadId);
    if (existing !== undefined) {
      if (existing !== parentThreadId) throw unavailable();
      return;
    }
    if (operation.terminalDescendants.has(childThreadId)
      || (parentThreadId !== state.rootThreadId && !operation.descendants.has(parentThreadId))
      || operation.terminalDescendants.has(parentThreadId)) throw unavailable();
    if (operation.descendants.size >= MAXIMUM_SMART_DESCENDANTS) throw unavailable();
    let cursor = parentThreadId;
    for (let depth = 0; depth <= MAXIMUM_SMART_DESCENDANTS; depth += 1) {
      if (cursor === childThreadId) throw unavailable();
      if (cursor === state.rootThreadId) break;
      const parent = operation.descendants.get(cursor);
      if (parent === undefined) throw unavailable();
      cursor = parent;
    }
    operation.descendants.set(childThreadId, parentThreadId);
  }

  #smartRouteForRequest(
    state: SmartBindingState,
    operation: ActiveSmartOperation,
    request: IncomingMessage,
    requestedModel: string
  ): { readonly route?: ProviderInferenceRoute; readonly native: boolean; readonly assertCurrent?: () => void } {
    if (state.rootProviderId === undefined || state.rootModelId === undefined) throw unavailable();
    const threadId = singleHeader(request, "thread-id");
    const parentThreadId = singleHeader(request, "x-codex-parent-thread-id");
    const subagent = singleHeader(request, "x-openai-subagent").toLowerCase();
    if (!validIdentity(threadId, 512)) throw unavailable();
    let selected: ActiveSmartThreadRoute;
    if (subagent === "collab_spawn") {
      if (!validIdentity(parentThreadId, 512)) throw unavailable();
      this.#registerSmartDescendant(state, operation, threadId, parentThreadId);
      if (operation.terminalDescendants.has(threadId)) throw unavailable();
      let proposed: ActiveSmartThreadRoute;
      if (requestedModel === state.rootModelId) {
        proposed = { ...smartRootRoute(state), kind: "collab_spawn" };
      } else {
        const candidate = state.routes.get(requestedModel);
        if (candidate === undefined) throw unavailable();
        proposed = { kind: "collab_spawn", ...candidate };
      }
      const existing = operation.descendantRoutes.get(threadId);
      if (existing === undefined) { proposed = this.#captureSmartThreadRoute(state, proposed); operation.descendantRoutes.set(threadId, proposed); }
      else if (!sameSmartThreadRoute(existing, proposed)) throw unavailable();
      selected = existing ?? proposed;
    } else if (subagent !== "") {
      // Guardian/reviewer-like internal descendants belong to the root
      // session route. They never gain access to the cross-Provider smart
      // candidate set selected by a collab_spawn parent.
      if (!validIdentity(parentThreadId, 512)) throw unavailable();
      this.#registerSmartDescendant(state, operation, threadId, parentThreadId);
      if (operation.terminalDescendants.has(threadId)) throw unavailable();
      const root = smartRootRoute(state);
      if (requestedModel !== root.modelId) throw unavailable();
      const proposed: ActiveSmartThreadRoute = { ...operation.root, kind: "internal" };
      const existing = operation.descendantRoutes.get(threadId);
      if (existing === undefined) operation.descendantRoutes.set(threadId, proposed);
      else if (!sameSmartThreadRoute(existing, proposed)) throw unavailable();
      selected = existing ?? proposed;
    } else if (parentThreadId !== "" || threadId !== state.rootThreadId || requestedModel !== state.rootModelId) {
      throw unavailable();
    } else {
      selected = operation.root;
    }
    if (selected.native) {
      if (selected.providerId !== state.nativeProviderId) throw unavailable();
      return { native: true };
    }
    const route = selected.route;
    if (selected.revision === undefined || route?.generationId !== selected.revision
      || !codexManagedProtocol(route.api)) throw unavailable();
    selected.assertCredentialsCurrent?.();
    return { route, native: false, ...(selected.assertCredentialsCurrent ? { assertCurrent: selected.assertCredentialsCurrent } : {}) };
  }

  async #handleSmart(request: IncomingMessage, response: ServerResponse, state: SmartBindingState, path: string): Promise<void> {
    if (request.method !== "POST" || !authorizedSmart(request, state.runtime.token)) return fail(response, 403);
    const operation = state.active;
    if (operation === undefined || request.headers["content-encoding"] !== undefined) return fail(response, 409);
    const suffix = requestSuffix("openai-responses", path);
    if (suffix === undefined) return fail(response, 404);
    const abort = new AbortController();
    const close = () => abort.abort();
    request.once("aborted", close);
    response.once("close", close);
    const timeout = setTimeout(close, REQUEST_TIMEOUT_MS);
    const signal = AbortSignal.any([operation.abort.signal, abort.signal]);
    let attempt: ResponsesAttempt | undefined;
    try {
      this.#assertSmartOperation(state, operation);
      const audioRoot = operation.allowPromptAudio && singleHeader(request, "thread-id") === state.rootThreadId
        && singleHeader(request, "x-openai-subagent") === "" && singleHeader(request, "x-codex-parent-thread-id") === ""
        && (operation.root.native || operation.root.route?.supportsPromptAudio === true);
      const wireLimit = BODY_LIMIT + (audioRoot ? AUDIO_ENCODED_LIMIT : 0);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        if (signal.aborted) throw unavailable();
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > wireLimit) { fail(response, 413); return; }
        chunks.push(bytes);
      }
      const body = Buffer.concat(chunks);
      let parsed: unknown;
      try { parsed = JSON.parse(body.toString("utf8")); } catch { fail(response, 400); return; }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
        || !validIdentity((parsed as { readonly model?: unknown }).model, 512)) { fail(response, 400); return; }
      const requestedModel = (parsed as { readonly model: string }).model;
      const selected = this.#smartRouteForRequest(state, operation, request, requestedModel);
      const bodyLimit = BODY_LIMIT + (size > BODY_LIMIT && audioRoot ? inlinePromptAudioBytes(parsed as Record<string, unknown>) : 0);
      if (size > bodyLimit) { fail(response, 413); return; }
      this.#assertSmartOperation(state, operation);
      if (selected.route?.api === "openai-completions") {
        if (path !== "/responses") { fail(response, 404); return; }
        if (singleHeader(request, "thread-id") === state.rootThreadId) attempt = operation.responses.begin(request, selected.route);
        await this.#handleChat(response, parsed as Record<string, unknown>, selected.route, signal, () => {
          this.#assertSmartOperation(state, operation);
          selected.assertCurrent?.();
        }, attempt);
        return;
      }
      const nativeAuthorization = selected.native ? singleHeader(request, "authorization") : "";
      if (selected.native && (!validSecretHeader(nativeAuthorization) || selected.route !== undefined)) throw unavailable();
      const accountId = selected.native ? singleHeader(request, "chatgpt-account-id") : "";
      const fedramp = selected.native ? singleHeader(request, "x-openai-fedramp") : "";
      if (fedramp !== "" && (fedramp !== "true" || accountId === "")) throw unavailable();
      const baseUrl = selected.native
        ? accountId === "" ? "https://api.openai.com/v1" : "https://chatgpt.com/backend-api/codex"
        : selected.route!.baseUrl;
      const base = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
      const endpoint = selected.route?.requestPath === undefined
        ? new URL(path.slice(1), base)
        : new URL(suffix === "" ? selected.route.requestPath : `${selected.route.requestPath.replace(/\/$/u, "")}${suffix}`, base.origin);
      if (endpoint.origin !== base.origin) throw unavailable();
      const headers = new Headers({ "content-type": "application/json", accept: "text/event-stream, application/json" });
      for (const name of [
        "anthropic-version", "anthropic-beta", "openai-beta", "x-codex-turn-metadata", "session_id",
        "thread-id", "x-client-request-id", "x-openai-subagent", "x-codex-parent-thread-id"
      ]) {
        const value = singleHeader(request, name);
        if (value !== "") headers.set(name, value);
      }
      if (selected.native) {
        headers.set("authorization", nativeAuthorization);
        if (accountId !== "") headers.set("chatgpt-account-id", accountId);
        if (fedramp !== "") headers.set("x-openai-fedramp", fedramp);
      } else {
        for (const [name, value] of Object.entries(selected.route!.headers)) {
          if (name.toLowerCase() !== SMART_TOKEN_HEADER) headers.set(name, value);
        }
        if (selected.route!.authorization !== undefined) headers.set("authorization", selected.route!.authorization);
      }
      this.#assertSmartOperation(state, operation);
      const smartNormalized = !selected.native && path === "/responses"
        ? normalizeAgnesResponsesSearch(parsed as Record<string, unknown>, base.origin)
        : parsed as Record<string, unknown>;
      const removedAudioPaths = stripLocalAudioPaths(smartNormalized);
      const smartBody = !removedAudioPaths && smartNormalized === parsed ? body : Buffer.from(JSON.stringify(smartNormalized));
      if (smartBody.byteLength > bodyLimit) { fail(response, 413); return; }
      if (!selected.native && path === "/responses" && singleHeader(request, "thread-id") === state.rootThreadId) {
        attempt = operation.responses.begin(request, selected.route!);
      }
      const upstream = await this.#fetch(endpoint, { method: "POST", headers, body: smartBody, redirect: "manual", signal });
      const assertCurrent = () => { this.#assertSmartOperation(state, operation); selected.assertCurrent?.(); };
      assertCurrent();
      if (!upstream.ok || upstream.body === null) {
        await writeUpstreamFailure(upstream, endpoint, response, signal, assertCurrent, false, attempt,
          path === "/responses" && !selected.native && selected.route ? { providers: this.#providers, route: selected.route } : undefined);
        return;
      }
      response.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store"
      });
      await relayUpstreamBody({
        body: upstream.body,
        response,
        signal,
        assertCurrent,
        repair: selected.native ? undefined : createManagedResponsesSseRepair({
          protocol: "openai-responses",
          observe: upstream.status === 200 ? attempt?.observe : undefined,
          contentType: upstream.headers.get("content-type") ?? ""
        })
      });
      response.end();
    } catch {
      if (!response.headersSent) fail(response, signal.aborted ? 499 : 502);
      else response.destroy();
    } finally {
      attempt?.end();
      abort.abort();
      clearTimeout(timeout);
      request.off("aborted", close);
      response.off("close", close);
    }
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const engine = /^\/engine\/([a-f0-9-]{36})\/v1\/messages(?:\?beta=true)?$/u.exec(request.url ?? "");
    if (engine) {
      const relay = this.#engineModels.get(engine[1]!);
      if (!relay) return fail(response, 403);
      return relay.handle(request, response);
    }
    const smartMatch = /^\/smart\/([a-f0-9-]{36})(\/[^?#]*)$/u.exec(request.url ?? "");
    const smartState = smartMatch === null ? undefined : this.#smartBindings.get(smartMatch[1]!);
    if (smartState !== undefined) {
      await this.#handleSmart(request, response, smartState, smartMatch![2]!);
      return;
    }
    const match = /^\/managed\/([a-f0-9-]{36})(\/[^?#]*)(\?beta=true)?$/u.exec(request.url ?? "");
    const state = match === null ? undefined : this.#bindings.get(match[1]!);
    // Claude probes this optional endpoint before authenticating its Messages requests.
    if (request.method === "GET" && match?.[2] === "/api/hello"
      && state?.runtime.clientProtocol === "anthropic-messages") return fail(response, 404);
    if (request.method !== "POST" || state === undefined || !authorized(request, state.runtime.token)
      || (match![3] !== undefined && state.runtime.clientProtocol !== "anthropic-messages")) return fail(response, 403);
    const operation = state.active;
    if (operation === undefined || request.headers["content-encoding"] !== undefined) return fail(response, 409);
    const path = match![2]!;
    const image = path === "/images/generations" || path === "/images/edits";
    if (image && (!operation.allowImageGeneration || singleHeader(request, "x-openai-subagent")
      || singleHeader(request, "x-codex-parent-thread-id"))) return fail(response, 403);
    const suffix = image ? path : requestSuffix(state.runtime.clientProtocol ?? state.protocol, path);
    if (suffix === undefined) return fail(response, 404);
    const abort = new AbortController();
    const close = () => abort.abort();
    request.once("aborted", close);
    response.once("close", close);
    const timeout = setTimeout(close, REQUEST_TIMEOUT_MS);
    let signal = AbortSignal.any([operation.abort.signal, abort.signal]);
    let attempt: ResponsesAttempt | undefined;
    try {
      this.#assertOperation(state, operation);
      const audioRoot = !image && operation.allowPromptAudio && singleHeader(request, "x-openai-subagent") === ""
        && singleHeader(request, "x-codex-parent-thread-id") === "";
      const wireLimit = BODY_LIMIT + (audioRoot ? AUDIO_ENCODED_LIMIT : 0);
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) {
        if (signal.aborted) throw unavailable();
        const bytes = Buffer.from(chunk); size += bytes.length;
        if (size > wireLimit) { fail(response, 413); return; }
        chunks.push(bytes);
      }
      const body = Buffer.concat(chunks);
      if (image) {
        await this.#handleNativeImage(state, operation, request, response, path, body, signal);
        return;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(body.toString("utf8")); } catch { fail(response, 400); return; }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
        || typeof (parsed as { model?: unknown }).model !== "string") { fail(response, 400); return; }
      const requestedModel = (parsed as { model: string }).model;
      const bodyLimit = BODY_LIMIT + (size > BODY_LIMIT && audioRoot && requestedModel === state.modelId
        ? inlinePromptAudioBytes(parsed as Record<string, unknown>) : 0);
      if (size > bodyLimit) { fail(response, 413); return; }
      let route = operation.route;
      let maxOutputTokens = state.maxOutputTokens;
      let subtask: ActiveSubtaskRoute | undefined;
      if (requestedModel !== state.modelId) {
        subtask = [...operation.subtasks.values()].find((candidate) => candidate.modelId === requestedModel && !candidate.abort.signal.aborted);
        if (subtask === undefined) { fail(response, 400); return; }
        this.#assertSubtask(state, operation, subtask);
        route = subtask.route;
        maxOutputTokens = subtask.maxOutputTokens;
        signal = AbortSignal.any([operation.abort.signal, subtask.abort.signal, abort.signal]);
      }
      if (state.runtime.clientProtocol === "anthropic-messages" && (route.api === "openai-responses" || route.api === "openai-completions")) {
        await this.#handleClaudeBridge(response, parsed as Record<string, unknown>, route, suffix, maxOutputTokens, signal, () => {
          if (subtask === undefined) this.#assertOperation(state, operation);
          else this.#assertSubtask(state, operation, subtask);
        });
        return;
      }
      if (route.api === "openai-completions") {
        if (subtask === undefined && suffix === "") attempt = operation.responses.begin(request, route);
        await this.#handleChat(response, parsed as Record<string, unknown>, route, signal, () => {
          if (subtask === undefined) this.#assertOperation(state, operation);
          else this.#assertSubtask(state, operation, subtask);
        }, attempt);
        return;
      }
      const base = new URL(route.baseUrl.endsWith("/") ? route.baseUrl : `${route.baseUrl}/`);
      const relativePath = route.api === "anthropic-messages" && base.pathname.endsWith("/v1/")
        ? match![2]!.slice("/v1/".length) : match![2]!.slice(1);
      const endpoint = route.requestPath === undefined
        ? new URL(relativePath, base)
        : new URL(route.api === "openai-responses" && suffix === ""
          ? route.requestPath : `${route.requestPath.replace(/\/$/u, "")}${suffix}`, base.origin);
      if (endpoint.origin !== base.origin) throw unavailable();
      if (match![3] !== undefined && route.api === "anthropic-messages") endpoint.search = match![3]!;
      const headers = new Headers({ "content-type": "application/json", accept: "text/event-stream, application/json" });
      for (const name of ["anthropic-version", "anthropic-beta", "openai-beta", "x-codex-turn-metadata", "session_id"]) {
        const value = request.headers[name]; if (typeof value === "string") headers.set(name, value);
      }
      for (const [name, value] of Object.entries(route.headers)) {
        if (name.toLowerCase() !== SMART_TOKEN_HEADER) headers.set(name, value);
      }
      if (route.authorization !== undefined) headers.set("authorization", route.authorization);
      if (subtask === undefined) this.#assertOperation(state, operation);
      else this.#assertSubtask(state, operation, subtask);
      const requestedOutputTokens = (parsed as Record<string, unknown>)["max_tokens"];
      const constrainOutput = state.protocol === "anthropic-messages" && suffix === "" && maxOutputTokens !== undefined;
      if (constrainOutput && (!Number.isSafeInteger(requestedOutputTokens) || (requestedOutputTokens as number) < 1)) {
        fail(response, 400);
        return;
      }
      const appliedOutputTokens = constrainOutput
        ? Math.min(requestedOutputTokens as number, maxOutputTokens as number)
        : undefined;
      const messagesRequest = parsed as Record<string, unknown>;
      const toolIds = suffix === "" && supportsManagedAnthropicToolIdRepair(route)
        ? this.#anthropicToolHistory(state, route).prepare(messagesRequest) : undefined;
      if (appliedOutputTokens !== undefined) messagesRequest["max_tokens"] = appliedOutputTokens;
      const agnesNormalized = state.runtime.clientProtocol !== "anthropic-messages"
        && route.api === "openai-responses" && suffix === ""
        ? normalizeAgnesResponsesSearch(messagesRequest, base.origin)
        : messagesRequest;
      const removedAudioPaths = route.api === "openai-responses" && stripLocalAudioPaths(agnesNormalized);
      const upstreamBody = removedAudioPaths || appliedOutputTokens !== undefined || toolIds?.changed === true || agnesNormalized !== messagesRequest
        ? Buffer.from(JSON.stringify(agnesNormalized)) : body;
      if (upstreamBody.byteLength > bodyLimit) { fail(response, 413); return; }
      const fetchUpstream = this.#fetchForRoute?.(route) ?? this.#fetch;
      if (subtask === undefined && route.api === "openai-responses" && suffix === "") {
        attempt = operation.responses.begin(request, route);
      }
      const observeClaude = state.runtime.clientProtocol === "anthropic-messages" && route.api === "anthropic-messages"
        && suffix === "" && subtask === undefined
        ? operation.claudeUsage.dispatch(request, Date.now(), messagesRequest["speed"] === "fast") : undefined;
      const upstream = await fetchUpstream(endpoint, { method: "POST", headers, body: upstreamBody, redirect: "manual", signal });
      const assertCurrent = () => {
        if (subtask === undefined) this.#assertOperation(state, operation);
        else this.#assertSubtask(state, operation, subtask);
      };
      assertCurrent();
      if (!upstream.ok || upstream.body === null) {
        await writeUpstreamFailure(upstream, endpoint, response, signal, assertCurrent, state.protocol === "anthropic-messages", attempt,
          suffix === "" && route.api === "openai-responses" ? { providers: this.#providers, route } : undefined);
        return;
      }
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store" });
      await relayUpstreamBody({
        body: upstream.body,
        response,
        signal,
        assertCurrent,
        claudeUsage: upstream.status === 200 ? observeClaude?.(upstream.headers.get("content-type")) : undefined,
        repair: toolIds === undefined
          ? createManagedResponsesSseRepair({
            protocol: state.protocol, contentType: upstream.headers.get("content-type"),
            observe: upstream.status === 200 ? attempt?.observe : undefined
          })
          : createManagedSseRepair(upstream.headers.get("content-type"), toolIds.repair)
      });
      response.end();
    } catch {
      if (!response.headersSent) fail(response, signal.aborted ? 499 : 502);
      else response.destroy();
    } finally {
      attempt?.end();
      abort.abort();
      clearTimeout(timeout);
      request.off("aborted", close);
      response.off("close", close);
    }
  }

  async #handleNativeImage(state: BindingState, operation: ActiveOperation, request: IncomingMessage, response: ServerResponse,
    path: "/images/generations" | "/images/edits", body: Buffer<ArrayBuffer>, signal: AbortSignal): Promise<void> {
    const contentType = singleHeader(request, "content-type");
    const json = /^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType);
    const multipart = path === "/images/edits" && /^multipart\/form-data\s*;\s*boundary=(?:"[^"\r\n]+"|[^;\s]+)$/iu.test(contentType);
    if (!body.length || !json && !multipart) { fail(response, 400); return; }
    if (json) {
      try { if (!isPlainRecord(JSON.parse(body.toString("utf8")))) { fail(response, 400); return; } }
      catch { fail(response, 400); return; }
    }
    const { route } = operation;
    const assertCurrent = () => {
      signal.throwIfAborted();
      this.#assertOperation(state, operation);
      if (this.#providers.describeInferenceRoute(route.backendId, route.providerId, route.modelId,
        { sessionId: state.owner.sessionId })?.generationId !== state.revision) throw unavailable();
    };
    assertCurrent();
    // Image models are native tool parameters. The credential and base belong to the
    // admitted chat route. Never reuse the Responses path or forward local actor headers.
    const provider = this.#providers.get(route.backendId, route.providerId);
    if (!provider.supportsImageGeneration || route.api !== "openai-responses" || !provider.provider.baseUrl) throw unavailable();
    const base = new URL(provider.provider.baseUrl);
    if (base.origin !== new URL(route.baseUrl).origin) throw unavailable();
    base.pathname = base.pathname.replace(/\/+$/u, "") + path;
    const headers = new Headers({ accept: "application/json, text/event-stream" });
    for (const [name, value] of Object.entries(route.headers)) {
      if (name.toLowerCase() !== SMART_TOKEN_HEADER) headers.set(name, value);
    }
    headers.set("content-type", contentType);
    if (route.authorization !== undefined) headers.set("authorization", route.authorization);
    const upstream = await (this.#fetchForRoute?.(route) ?? this.#fetch)(base, {
      method: "POST", headers, body, redirect: "manual", signal
    });
    assertCurrent();
    if (!upstream.ok || !upstream.body) return writeUpstreamFailure(upstream, base, response, signal, assertCurrent);
    response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store" });
    await relayUpstreamBody({ body: upstream.body, response, signal, assertCurrent, repair: undefined });
    response.end();
  }

  #anthropicToolHistory(state: BindingState, route: ProviderInferenceRoute): ManagedAnthropicToolIds {
    const owner = state.owner;
    const key = JSON.stringify([owner.backendId, owner.backendInstanceGeneration, owner.targetId, owner.sessionId, owner.sessionGeneration, route.generationId]);
    const history = this.#anthropicToolIds.get(key) ?? new ManagedAnthropicToolIds();
    this.#anthropicToolIds.delete(key);
    this.#anthropicToolIds.set(key, history);
    if (this.#anthropicToolIds.size > MAXIMUM_ANTHROPIC_TOOL_HISTORY_THREADS) {
      this.#anthropicToolIds.delete(this.#anthropicToolIds.keys().next().value!);
    }
    return history;
  }

  async #handleClaudeBridge(
    response: ServerResponse, parsed: Record<string, unknown>, route: ProviderInferenceRoute,
    suffix: string, maxOutputTokens: number | undefined, signal: AbortSignal, assertCurrent: () => void
  ): Promise<void> {
    assertCurrent();
    signal.throwIfAborted();
    if (suffix === "/count_tokens") {
      const estimated = estimateClaudeInputTokens(parsed);
      if (estimated === undefined) { fail(response, 400); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ input_tokens: estimated }));
      return;
    }
    const base = new URL(route.baseUrl.endsWith("/") ? route.baseUrl : `${route.baseUrl}/`);
    const chat = route.api === "openai-completions";
    const endpoint = route.requestPath === undefined ? new URL(chat ? "chat/completions" : "responses", base) : new URL(route.requestPath, base.origin);
    if (endpoint.origin !== base.origin) throw unavailable();
    // Responses reasoning state can only travel back to the exact route that produced it.
    const signaturePrefix = createHash("sha256").update(JSON.stringify([route.backendId, route.providerId, route.modelId, route.generationId]))
      .digest("base64url") + "/";
    let body: string;
    let translated: ReturnType<typeof prepareChatCompletion> | undefined;
    try {
      const request = prepareClaudeResponsesRequest(parsed, {
        model: route.modelId, signaturePrefix, supportsImages: route.supportsImages, maxOutputTokens
      });
      if (chat) translated = prepareChatCompletion(request, { modelId: route.modelId, endpoint, supportsImages: route.supportsImages });
      body = JSON.stringify(translated?.request ?? request);
    } catch { fail(response, 400); return; }
    if (Buffer.byteLength(body, "utf8") > BODY_LIMIT) { fail(response, 413); return; }
    const headers = new Headers({ "content-type": "application/json", accept: "text/event-stream, application/json" });
    for (const [name, value] of Object.entries(route.headers)) {
      if (name.toLowerCase() !== SMART_TOKEN_HEADER) headers.set(name, value);
    }
    if (route.authorization !== undefined) headers.set("authorization", route.authorization);
    assertCurrent();
    signal.throwIfAborted();
    const fetchUpstream = this.#fetchForRoute?.(route) ?? this.#fetch;
    const upstream = await fetchUpstream(endpoint, { method: "POST", headers, body, redirect: "manual", signal });
    assertCurrent();
    signal.throwIfAborted();
    if (!upstream.ok || upstream.body === null) {
      await writeUpstreamFailure(upstream, endpoint, response, signal, assertCurrent, true);
      return;
    }
    await writeClaudeResponse({ upstream, response, model: route.modelId, signaturePrefix, streaming: parsed.stream === true, signal, assertCurrent, chat: translated });
  }

  async #handleChat(
    response: ServerResponse, parsed: Record<string, unknown>, route: ProviderInferenceRoute,
    signal: AbortSignal, assertCurrent: () => void, attempt?: ResponsesAttempt
  ): Promise<void> {
    const base = new URL(route.baseUrl.endsWith("/") ? route.baseUrl : `${route.baseUrl}/`);
    const endpoint = route.requestPath === undefined
      ? new URL("chat/completions", base)
      : new URL(route.requestPath, base.origin);
    if (endpoint.origin !== base.origin) throw unavailable();
    let prepared;
    try {
      prepared = prepareChatCompletion(parsed, { modelId: route.modelId, endpoint, supportsImages: route.supportsImages, codexHistory: true });
    } catch {
      fail(response, 400);
      return;
    }
    const body = Buffer.from(JSON.stringify(prepared.request));
    if (body.byteLength > BODY_LIMIT) {
      fail(response, 413);
      return;
    }
    const headers = new Headers({ "content-type": "application/json", accept: "text/event-stream, application/json" });
    for (const [name, value] of Object.entries(route.headers)) {
      if (name.toLowerCase() !== SMART_TOKEN_HEADER) headers.set(name, value);
    }
    if (route.authorization !== undefined) headers.set("authorization", route.authorization);
    signal.throwIfAborted();
    assertCurrent();
    const fetchUpstream = this.#fetchForRoute?.(route) ?? this.#fetch;
    const upstream = await fetchUpstream(endpoint, {
      method: "POST", headers, body, redirect: "manual", signal
    });
    signal.throwIfAborted();
    assertCurrent();
    if (!upstream.ok || upstream.body === null) {
      await writeUpstreamFailure(upstream, endpoint, response, signal, assertCurrent, false, attempt);
      return;
    }
    await writeResponsesFromChat({ prepared, upstream, response, signal, assertCurrent });
  }
}

interface ResponsesIdentity {
  readonly threadId: string;
  readonly turnId: string;
  observation?: { readonly kind: "server_error" | "eof" | "completed" | "quota"; readonly at: number }
    | { readonly kind: "budget"; readonly at: number; readonly requestId: string };
  completion?: Pick<ProviderInferenceRoute, "providerId" | "modelId" | "generationId">;
}

interface ResponsesAttempt {
  readonly observe: (signal: Parameters<ManagedResponsesObserver>[0] | "quota" | { readonly budgetId: string }) => void;
  readonly end: () => void;
}

/** One root turn can issue several sampling requests. An overlap, an
 * unidentifiable request or a subsequent attempt supersedes prior evidence. */
class ManagedResponsesAttempts {
  #active = 0;
  #latest?: ResponsesIdentity;

  begin(request: IncomingMessage, route: ProviderInferenceRoute): ResponsesAttempt {
    const identity = this.#active === 0 ? rootResponsesIdentity(request) : undefined;
    this.#active++;
    this.#latest = identity;
    let started = false;
    let settled = false;
    return {
      observe: signal => {
        if (settled || identity === undefined || this.#latest !== identity) return;
        if (signal === "created" && !started) { started = true; return; }
        settled = true;
        if (typeof signal === "object") {
          identity.observation = { kind: "budget", requestId: signal.budgetId, at: performance.now() };
        } else if (signal === "server_error" || signal === "quota" || (signal === "eof" && started)) {
          identity.observation = { kind: signal, at: performance.now() };
        } else if (signal === "completed" && started) {
          identity.observation = { kind: signal, at: performance.now() };
          identity.completion = { providerId: route.providerId, modelId: route.modelId, generationId: route.generationId };
        }
      },
      end: () => { this.#active--; }
    };
  }

  lease(release: () => void, assertCurrent: () => void): ManagedProviderOperationLease {
    const observed = (threadId: string, turnId: string) => {
      const latest = this.#latest;
      if (latest?.observation === undefined || latest.threadId !== threadId || latest.turnId !== turnId
        || performance.now() - latest.observation.at > 30_000) return undefined;
      try { assertCurrent(); } catch { return undefined; }
      return latest.observation;
    };
    return {
      release,
      completedResponse: (threadId, turnId) => observed(threadId, turnId)?.kind === "completed" ? this.#latest?.completion : undefined,
      hasUpstreamServerError: (threadId, turnId) => observed(threadId, turnId)?.kind === "server_error",
      hasUpstreamQuotaExceeded: (threadId, turnId) => observed(threadId, turnId)?.kind === "quota",
      requestBudgetId: (threadId, turnId) => {
        const receipt = observed(threadId, turnId);
        return receipt?.kind === "budget" ? receipt.requestId : undefined;
      },
      hasUpstreamStreamInterruption: (threadId, turnId) => observed(threadId, turnId)?.kind === "eof"
    };
  }
}

function rootResponsesIdentity(request: IncomingMessage): ResponsesIdentity | undefined {
  const threadId = singleHeader(request, "thread-id");
  if (!validIdentity(threadId, 512) || request.headersDistinct["thread-id"]?.length !== 1
    || request.headersDistinct["x-codex-turn-metadata"]?.length !== 1
    || request.headers["x-openai-subagent"] !== undefined || request.headers["x-codex-parent-thread-id"] !== undefined) return;
  let metadata: unknown;
  try { metadata = JSON.parse(singleHeader(request, "x-codex-turn-metadata")); } catch { return; }
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return;
  const { thread_id, turn_id, request_kind } = metadata as Record<string, unknown>;
  if (request_kind === "turn" && thread_id === threadId && typeof turn_id === "string" && validIdentity(turn_id, 512)) {
    return { threadId, turnId: turn_id };
  }
}

async function relayUpstreamBody(input: {
  readonly body: ReadableStream<Uint8Array>;
  readonly response: ServerResponse;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly repair: ReturnType<typeof createManagedResponsesSseRepair>;
  readonly claudeUsage?: ClaudeUsageObserver;
}): Promise<void> {
  const reader = input.body.getReader();
  const write = async (chunk: Uint8Array): Promise<void> => {
    input.assertCurrent();
    if (!input.response.write(chunk)) await once(input.response, "drain", { signal: input.signal });
  };
  try {
    for (;;) {
      const chunk = await reader.read();
      input.assertCurrent();
      if (chunk.done) break;
      input.claudeUsage?.write(chunk.value);
      const output = input.repair?.write(chunk.value) ?? [chunk.value];
      for (const bytes of output) await write(bytes);
    }
    for (const bytes of input.repair?.finish() ?? []) await write(bytes);
    input.assertCurrent();
    input.claudeUsage?.finish();
  } finally {
    reader.releaseLock();
  }
}

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization;
  const apiKey = request.headers["x-api-key"];
  const actual = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : typeof apiKey === "string" ? apiKey : "";
  const left = Buffer.from(actual); const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
}

function authorizedSmart(request: IncomingMessage, token: string): boolean {
  const actual = singleHeader(request, SMART_TOKEN_HEADER);
  const left = Buffer.from(actual);
  const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
}

function singleHeader(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  return typeof value === "string" && value.length <= 16 * 1024 ? value : "";
}

function validIdentity(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum
    && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

function validSecretHeader(value: string): boolean {
  return value.length > 7 && value.length <= 16 * 1024 && /^Bearer [^\s\u0000-\u001f\u007f]+$/u.test(value);
}

function smartRootRoute(state: SmartBindingState): ActiveSmartThreadRoute {
  if (state.rootProviderId === undefined || state.rootModelId === undefined) throw unavailable();
  const native = state.rootProviderId === state.nativeProviderId;
  if (!native && state.rootRevision === undefined) throw unavailable();
  return {
    kind: "internal",
    providerId: state.rootProviderId,
    modelId: state.rootModelId,
    ...(state.rootRevision === undefined ? {} : { revision: state.rootRevision }),
    native
  };
}

function sameSmartThreadRoute(left: ActiveSmartThreadRoute, right: ActiveSmartThreadRoute): boolean {
  return left.kind === right.kind
    && left.providerId === right.providerId
    && left.modelId === right.modelId
    && left.revision === right.revision
    && left.native === right.native;
}

// A compatible wire format alone cannot establish the service tiers of a managed account.
const codexFastModels = new Set([
  "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra",
  "gpt-6-luna", "gpt-6-sol", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4", "gpt-5.4-mini",
  "gpt-5.3-codex", "gpt-5.2", "gpt-5.1", "gpt-5", "gpt-5-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini", "o3"
]);
const codexUltrafastModels = new Set(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol"]);

function codexApiSpeed(entry: ProviderDescriptor, model: PiManagedModel) {
  const { provider } = entry;
  const endpoint = (model.baseUrl ?? provider.baseUrl)?.replace(/\/+$/u, "");
  if (endpoint !== "https://api.openai.com/v1") return undefined;
  const official = (model.api ?? provider.api) === "openai-responses" && !provider.keyless && !!provider.apiKeyEnv
    && (entry.requestPath === undefined || entry.requestPath === "/v1/responses");
  const explicit = model.discoveredMetadata && !model.metadataOverrides?.includes("supportsFastMode")
    ? model.discoveredMetadata.supportsFastMode : model.supportsFastMode;
  return {
    supportsFastMode: explicit ?? (official && codexFastModels.has(model.id)),
    supportsUltrafastMode: official && codexUltrafastModels.has(model.id)
  };
}

function isOfficialAnthropicMessages(baseUrl: string | undefined, requestPath: string | undefined): boolean {
  if (baseUrl === undefined) return false;
  const base = new URL(baseUrl);
  return base.origin === "https://api.anthropic.com" && (requestPath === undefined
    ? ["/", "/v1", "/v1/"].includes(base.pathname)
    : ["/v1/messages", "/v1/messages/"].includes(requestPath));
}

function requestSuffix(protocol: ProviderRuntimeProtocol, path: string): string | undefined {
  if (protocol === "openai-responses") return path === "/responses" ? "" : path === "/responses/compact" ? "/compact" : undefined;
  if (protocol === "openai-completions") return path === "/responses" ? "" : undefined;
  if (protocol === "anthropic-messages") return path === "/v1/messages" ? "" : path === "/v1/messages/count_tokens" ? "/count_tokens" : undefined;
  return undefined;
}

function codexManagedProtocol(protocol: ProviderRuntimeProtocol): boolean {
  return protocol === "openai-responses" || protocol === "openai-completions";
}

function managedOutputLimit(value: number | undefined): number | undefined {
  if (value === undefined || value === 0) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) throw unavailable();
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The app-server wraps each recording with its absolute local path. Keep the
// ordinal and the recording, including when replaying an older turn on a new
// route. Only touch the native wrapper in this request's parsed JSON.
function stripLocalAudioPaths(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body["input"])) return false;
  let changed = false;
  for (const message of body["input"]) {
    if (!isPlainRecord(message) || message["role"] !== "user" || !Array.isArray(message["content"])) continue;
    const parts = message["content"];
    for (let index = 1; index < parts.length - 1; index++) {
      const audio = parts[index];
      if (!isPlainRecord(audio) || audio["type"] !== "input_audio") continue;
      const start = parts[index - 1];
      const end = parts[index + 1];
      if (!isPlainRecord(start) || start["type"] !== "input_text" || typeof start["text"] !== "string"
        || !isPlainRecord(end) || end["type"] !== "input_text" || end["text"] !== "</audio>") continue;
      const marker = /^(<audio name=\[Audio #\d+\]) path="[\s\S]*">$/u.exec(start["text"]);
      if (!marker) continue;
      start["text"] = marker[1] + ">";
      changed = true;
    }
  }
  return changed;
}

/** Extra bytes belong only to inline user recordings. Keep the existing JSON
 * budget for text, tool output, unrelated data URLs and malformed base64. */
function inlinePromptAudioBytes(body: Record<string, unknown>): number {
  if (!Array.isArray(body["input"])) return 0;
  let encoded = 0;
  for (const message of body["input"]) {
    if (!isPlainRecord(message) || message["role"] !== "user" || !Array.isArray(message["content"])) continue;
    for (const part of message["content"]) {
      if (!isPlainRecord(part) || part["type"] !== "input_audio" || typeof part["audio_url"] !== "string") continue;
      const url = part["audio_url"];
      const prefix = /^data:audio\/(?:wav|mpeg|mp4|webm|ogg);base64,/u.exec(url)?.[0];
      if (!prefix) continue;
      const length = url.length - prefix.length;
      const padding = url.endsWith("==") ? 2 : url.endsWith("=") ? 1 : 0;
      if (!length || length % 4 || /[^A-Za-z0-9+/]/u.test(url.slice(prefix.length, url.length - padding))) continue;
      if (length / 4 * 3 - padding > MAX_NATIVE_PROMPT_AUDIO_BYTES) return 0;
      encoded += length;
    }
  }
  return Math.min(encoded, AUDIO_ENCODED_LIMIT);
}

function previewAgnesWebSearchTool(tool: unknown): unknown {
  if (!isPlainRecord(tool) || tool["type"] !== "web_search") return tool;
  return { ...tool, type: "web_search_preview" };
}

function previewAgnesWebSearchTools(tools: unknown): unknown {
  if (!Array.isArray(tools) || !tools.some(tool => isPlainRecord(tool) && tool["type"] === "web_search")) return tools;
  return tools.map(previewAgnesWebSearchTool);
}

export function normalizeAgnesResponsesSearch(body: Record<string, unknown>, upstreamOrigin: string): Record<string, unknown> {
  if (upstreamOrigin !== "https://apihub.agnes-ai.com") return body;
  if (body["tool_choice"] !== "none" && Array.isArray(body["tools"]) && body["tools"].some(tool =>
    isPlainRecord(tool) && tool["type"] === "web_search" && (tool["external_web_access"] === false || tool["filters"] != null))) {
    return body;
  }
  const tools = previewAgnesWebSearchTools(body["tools"]);
  let choice = body["tool_choice"];
  if (isPlainRecord(choice) && choice["type"] === "allowed_tools") {
    const allowed = previewAgnesWebSearchTools(choice["tools"]);
    if (allowed !== choice["tools"]) choice = { ...choice, tools: allowed };
  } else {
    choice = previewAgnesWebSearchTool(choice);
  }
  if (tools === body["tools"] && choice === body["tool_choice"]) return body;
  return {
    ...body,
    ...(tools !== body["tools"] ? { tools } : {}),
    ...(choice !== body["tool_choice"] ? { tool_choice: choice } : {})
  };
}

function unavailable(): Error { return new Error("The exact managed Provider route is unavailable."); }

async function writeUpstreamFailure(
  upstream: Response,
  endpoint: URL,
  response: ServerResponse,
  signal: AbortSignal,
  assertCurrent: () => void,
  anthropic = false,
  attempt?: ResponsesAttempt,
  account?: { providers: ProviderCatalogManager; route: ProviderInferenceRoute }
): Promise<void> {
  const upstreamStatus = upstream.status;
  let billing = upstreamStatus === 402;
  let requestBudget = false;
  const recognizedStatus = upstreamStatus >= 400 && upstreamStatus <= 599;
  let error: { type: string; code?: string; message: string } | undefined;
  if (recognizedStatus && upstream.body !== null) {
    try {
      const readSignal = AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_ERROR_READ_MS)]);
      for await (const text of readManagedProviderResponse({
        body: upstream.body, sse: false, maximumBytes: UPSTREAM_ERROR_BODY_BYTES, signal: readSignal, assertCurrent
      })) {
        const root: unknown = JSON.parse(text);
        if (isZhipuQuotaExceeded(upstreamStatus, endpoint, root)) {
          billing = true;
          error = { type: anthropic ? "billing_error" : "insufficient_quota", message: "The model provider quota is exhausted.",
            ...(anthropic ? {} : { code: "insufficient_quota" }) };
          break;
        }
        if (upstreamStatus === 429) {
          const limit = providerLimitKind(root);
          billing = limit === "billing" || limit === "budget";
          if (limit === "budget" && !anthropic && endpoint.pathname.endsWith("/responses")
            && upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "application/json") {
            requestBudget = true;
            error = { type: "insufficient_quota", code: "insufficient_quota", message: "This request exceeds the available budget." };
            break;
          }
        }
        if (anthropic && (upstreamStatus === 400 || upstreamStatus === 403)
          && !isProviderRefusalError(root) && isProviderModelAccessDenied(upstreamStatus, text)) {
          error = { type: "user_model_access_denied", message: "This connection cannot access the selected model." };
          break;
        }
        const modelFailure = !anthropic && codexModelRejection(upstreamStatus, text);
        if (modelFailure) {
          error = { type: "invalid_request_error", code: modelFailure, message: modelFailure === "user_model_access_denied"
            ? "This connection cannot access the selected model." : "The selected model is unavailable on this connection." };
          break;
        }
        const failure = managedProviderFailure(isPlainRecord(root) ? root["error"] : undefined, upstreamStatus);
        if (failure === undefined) break;
        const type = failure.code === "context_length_exceeded" ? "invalid_request_error"
          : anthropic ? "overloaded_error" : "server_error";
        const code = failure.code === "server_is_overloaded" && upstreamStatus !== 503 ? "server_overloaded" : failure.code;
        error = { type, message: failure.message, ...(anthropic ? {} : { code }) };
      }
    } catch { /* An incomplete, oversized, or invalid body supplies no classification. */ }
  } else {
    void upstream.body?.cancel().catch(() => undefined);
  }
  signal.throwIfAborted();
  assertCurrent();
  if (requestBudget) {
    // The native runtime understands insufficient_quota. Correlate any final
    // HTTP error locally without handing it the gateway's private request ID.
    const budgetId = randomUUID();
    response.setHeader("x-request-id", budgetId);
    response.setHeader("x-should-retry", "false");
    attempt?.observe({ budgetId });
  } else if (error?.code === "insufficient_quota") attempt?.observe("quota");
  if (account && [401, 402, 429, 529].includes(upstreamStatus)) {
    const delay = parseRetryAfterMs(upstream.headers.get("retry-after"), Date.now());
    account.providers.observeKeyRejection(account.route,
      upstreamStatus === 401 ? "AUTH_INVALID" : billing ? "QUOTA_EXCEEDED" : "RATE_LIMITED",
      delay ?? (upstreamStatus === 529 ? 120_000 : undefined));
  }
  fail(response, recognizedStatus ? upstreamStatus : 502, error, anthropic);
}

function fail(response: ServerResponse, status: number, error?: { type: string; code?: string; message: string }, anthropic = false): void {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  const detail = error ?? { type: "api_error", message: "The managed Provider request could not be completed." };
  response.end(JSON.stringify(anthropic && error !== undefined ? { type: "error", error: detail } : { error: detail }));
}
