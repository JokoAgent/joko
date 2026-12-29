import type {
  BackendProviderDescriptor,
  NativeUsageRequest,
  ProviderModel,
  ProviderRuntimeProtocol,
  ProviderRuntimeSupport
} from "./types.js";

/** Per-model routes may change the API path while retaining the Provider's credential origin. */
export function isSameOriginModelEndpoint(providerEndpoint: string | undefined, modelEndpoint: string): boolean {
  if (providerEndpoint === undefined) return false;
  try {
    const provider = new URL(providerEndpoint);
    const model = new URL(modelEndpoint);
    return (model.protocol === "https:" || model.protocol === "http:") && model.origin === provider.origin
      && !model.username && !model.password && !model.search && !model.hash;
  } catch { return false; }
}

/** Private composition authority. None of these objects cross Store or Connect. */
export interface ManagedProviderRouteOwner {
  readonly backendId: string;
  readonly backendInstanceGeneration: number;
  readonly targetId: string;
  readonly sessionId: string;
  readonly sessionGeneration: number;
}

/** Only for joining an SDK assistant frame to a single live Messages request. */
export interface ManagedClaudeChildRequest extends NativeUsageRequest {
  readonly promptEstimate?: Pick<NativeUsageRequest, "inputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "cacheWrite1hTokens">;
}

export interface ManagedProviderOperationLease {
  /** Confirmed Messages receipts for one native Claude task on this live operation. */
  readonly claudeChildRequests?: (sessionId: string, taskId: string) => readonly ManagedClaudeChildRequest[];
  /** Private, short-lived evidence for the original Codex turn. Never a retry grant. */
  readonly hasUpstreamServerError?: (threadId: string, turnId: string) => boolean;
  /** A provider-specific quota refusal on this root request excludes an outer rate-limit retry. */
  readonly hasUpstreamQuotaExceeded?: (threadId: string, turnId: string) => boolean;
  /** Local correlation ID for a normalized Responses budget rejection, scoped to the latest root request. */
  readonly requestBudgetId?: (threadId: string, turnId: string) => string | undefined;
  /** A completed root Responses request may corroborate a successful native turn. */
  readonly completedResponse?: (threadId: string, turnId: string) => {
    readonly providerId: string; readonly modelId: string; readonly generationId: string;
  } | undefined;
  /** A started Responses stream reached clean EOF without a terminal event. */
  readonly hasUpstreamStreamInterruption?: (threadId: string, turnId: string) => boolean;
  /** Idempotently revokes only this operation and aborts its in-flight requests. */
  release(): void;
}

/** Exact delegated-model snapshot captured with its independent request lease. */
export interface ManagedProviderSubtaskLease extends ManagedProviderOperationLease {
  readonly model: ProviderModel;
  readonly thinkingLevelMap: Readonly<Record<string, string | null>>;
}

/** Credential-free exact candidate that may be exposed to a Codex v2 subagent catalog. */
export interface ManagedProviderSmartRoutingCandidate {
  readonly providerId: string;
  readonly model: ProviderModel;
  readonly protocol: ProviderRuntimeProtocol;
  readonly revision: string;
}

export interface ManagedProviderSmartRoutingRoute {
  readonly providerId: string;
  readonly modelId: string;
  readonly revision: string;
  /** Native routes retain only the reviewed incoming Codex authentication headers at the proxy boundary. */
  readonly native: boolean;
}

/** Per-product-Session route authority for Codex native multi-agent v2. */
export interface ManagedProviderSmartRoutingBinding {
  /** Private Codex Provider identity; never persisted as the product selection. */
  readonly modelProviderId: string;
  readonly baseUrl: string;
  readonly proxyTokenEnvironment: string;
  readonly revision: string;
  readonly routes: readonly ManagedProviderSmartRoutingRoute[];
  assertCurrent(): void;
  bindRoot(input: { readonly threadId: string; readonly providerId: string; readonly modelId: string }): void;
  registerDescendant(childThreadId: string, parentThreadId: string): void;
  completeDescendant(threadId: string): void;
  activate(input: {
    readonly operationId: string;
    /** Only for an admitted local Codex root whose exact model accepts audio. */
    readonly allowPromptAudio?: true;
    readonly signal: AbortSignal;
    readonly assertCurrent: () => void;
  }): Promise<ManagedProviderOperationLease>;
  dispose(): void;
}

/** A non-secret native configuration template; it cannot authorize HTTP requests. */
export interface ManagedProviderRouteBinding {
  readonly providerId: string;
  readonly model: ProviderModel;
  /** Exact model configuration: null disables an effort; absent keys retain identity mapping. */
  readonly thinkingLevelMap: Readonly<Record<string, string | null>>;
  readonly protocol: ProviderRuntimeProtocol;
  /** The upstream accepts Anthropic's deferred MCP tool protocol. */
  readonly supportsDeferredMcpTools?: boolean;
  /** Explicit owner consent for the local Codex Responses image endpoints. */
  readonly supportsImageGeneration?: true;
  readonly revision: string;
  readonly baseUrl: string;
  readonly apiKeyEnvironment: string;
  /** Check catalog revision/admission before using this template for new work. */
  assertCurrent(): void;
  /** Capture credentials for one already admitted native operation. */
  activate(input: {
    readonly operationId: string;
    /** Only for an admitted local Codex root whose exact model accepts audio. */
    readonly allowPromptAudio?: true;
    readonly allowImageGeneration?: true;
    readonly signal: AbortSignal;
    /** Synchronous Adapter owner check, repeated at every HTTP dispatch. */
    readonly assertCurrent: () => void;
  }): Promise<ManagedProviderOperationLease>;
  /**
   * Authorize one exact native delegated-task model inside the already-active
   * parent operation. The parent Provider is fixed by this binding; callers
   * cannot use this lease to cross Provider or Backend ownership.
   */
  readonly authorizeSubtask?: (input: {
    readonly operationId: string;
    readonly requestId: string;
    readonly modelId: string;
    readonly signal: AbortSignal;
    /** Synchronous Adapter owner check, repeated at every delegated HTTP dispatch. */
    readonly assertCurrent: () => void;
  }) => Promise<ManagedProviderSubtaskLease>;
  /** Idempotently releases the template and every remaining operation. */
  dispose(): void;
}

/** Adapter-private, injected by the service owning the managed Provider catalog. */
export interface ManagedProviderRuntimePort {
  readonly support: ProviderRuntimeSupport;
  /** Only the proxy credential; inject into the native runtime and strip from tools. */
  readonly environment: Readonly<Record<string, string>>;
  readonly secretEnvironmentNames: readonly string[];
  /** Retire this Backend instance's proxy templates when the Adapter closes. */
  dispose(): void;
  hasProvider(providerId: string): boolean;
  listModels(): readonly ProviderModel[];
  /** Stable credential-free candidates; every revision is rechecked at request dispatch. */
  readonly listSmartRoutingCandidates?: () => readonly ManagedProviderSmartRoutingCandidate[];
  /** Current catalog authority for one exact model; missing identities must fail. */
  getThinkingLevelMap(providerId: string, modelId: string): Readonly<Record<string, string | null>>;
  listProviders(): readonly BackendProviderDescriptor[];
  /** Invalid/disabled managed choices fail; callers must not fall back to native auth. */
  prepare(input: ManagedProviderRouteOwner & {
    readonly providerId: string;
    readonly modelId: string;
  }): Promise<ManagedProviderRouteBinding>;
  readonly prepareSmartRouting?: (input: ManagedProviderRouteOwner & {
    readonly nativeProviderId: string;
    readonly rootProviderId?: string;
    readonly rootModelId?: string;
    readonly routes: readonly ManagedProviderSmartRoutingRoute[];
    readonly revision: string;
  }) => Promise<ManagedProviderSmartRoutingBinding>;
}
