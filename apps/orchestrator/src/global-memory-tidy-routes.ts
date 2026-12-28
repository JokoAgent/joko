import { appDefaultModelRouteId } from "@joko/contracts";
import { JokoError, type NativeTextInferenceInput } from "@joko/core";
import type { AppDefaultModelChoice, AppDefaultModelCoordinator } from "./app-default-model.js";
import { TidyInferenceError, type GlobalMemoryTidyOptions } from "./global-memory-tidy.js";
import { InferenceFailure } from "./personalization-inference.js";
import { providerGroupDefaultMember, type ProviderGroupDirectory } from "./provider-group-directory.js";

const localAdapters = new Set(["pi", "codex", "claude-agent-sdk-stdio"]);
interface TidyInferenceOptions {
  readonly defaults: Pick<AppDefaultModelCoordinator, "reviewPartnerDefaults">;
  readonly directory: ProviderGroupDirectory;
  readonly ready: (choice: AppDefaultModelChoice) => boolean;
  readonly infer: (backendId: string, input: NativeTextInferenceInput) => Promise<string>;
  readonly system: string;
}

/** Global review may read several private Homes. Only the original node's
 * enabled built-in routes can receive that prompt. Never change picker state. */
export function createTidyInference(options: TidyInferenceOptions): GlobalMemoryTidyOptions["infer"] {
  const { defaults, directory } = options;
  return async (user, signal, assertHomes, timeoutMs) => {
    signal.throwIfAborted();
    assertHomes();
    const { choices, current: selection, generation } = defaults.reviewPartnerDefaults();
    const owner = directory.options.ownerGeneration();
    const assertOwner = () => {
      signal.throwIfAborted();
      assertHomes();
      const current = defaults.reviewPartnerDefaults();
      if (current.generation !== generation || directory.options.ownerGeneration() !== owner) throw new TidyInferenceError("failed");
      return current;
    };
    const preferred = selection && appDefaultModelRouteId(selection);
    const sources = directory.sources().filter(source => source.kind === "local" && source.available && localAdapters.has(source.agentKind));
    const seen = new Set<string>();
    const candidates = choices.flatMap(choice => {
      const { backendId, providerId, modelId, instanceGeneration } = choice;
      const source = sources.find(item => item.backendId === backendId && item.providerId === providerId);
      if (!source || source.nativeBackendInstanceGeneration !== instanceGeneration || !directory.modelEnabled(source, modelId)
        || !source.models.some(model => model.modelId === modelId) || seen.has(choice.id)) return [];
      seen.add(choice.id);
      const account = source.openAiAccount?.(modelId);
      return [{ choice, source, account }];
    });
    if (!candidates.length) throw new TidyInferenceError("no-model");
    const ready = candidates.filter(route => options.ready(route.choice));
    if (!ready.length) throw new TidyInferenceError("not-ready");
    // The quota reader coalesces one in-flight account lookup across its model
    // windows. An unknown or expired window does not demote a route.
    const ranked = await Promise.all(ready.map(async route => {
      const { source, choice, account } = route;
      const subscribed = account?.kind === "subscription" || source.accessKind === "subscription";
      const quota = ready.length > 1 && subscribed
        ? await directory.options.quotas.read(providerGroupDefaultMember(source), choice.modelId, signal) : undefined;
      return { ...route, limited: quota?.limited === true || account?.retryAt !== undefined };
    }));
    ranked.sort((left, right) => Number(left.limited) - Number(right.limited)
      || Number(right.choice.id === preferred) - Number(left.choice.id === preferred));
    const deadline = AbortSignal.timeout(timeoutMs), execution = AbortSignal.any([signal, deadline]);
    for (const { choice, source, account } of ranked) {
      const { backendId, providerId, modelId, instanceGeneration } = choice;
      const assertCurrent = () => {
        const current = assertOwner();
        execution.throwIfAborted();
        source.assertCurrent();
        const live = directory.sourceForMember(providerGroupDefaultMember(source));
        if (!live || live.kind !== "local" || !live.available || live.agentKind !== source.agentKind
          || live.nativeBackendInstanceGeneration !== instanceGeneration || live.subscriptionSourceKey !== source.subscriptionSourceKey
          || live.openAiAccount?.(modelId)?.generation !== account?.generation || !directory.modelEnabled(live, modelId)
          || !current.choices.some(item => item.id === choice.id && item.instanceGeneration === instanceGeneration)) {
          throw new TidyInferenceError("failed");
        }
      };
      assertCurrent();
      try {
        const response = await options.infer(backendId, { system: options.system, user, purpose: "memory_tidy", providerId, modelId,
          backendInstanceGeneration: instanceGeneration, timeoutMs, maxTokens: 6_000, signal: execution, assertCurrent,
          assertModelAllowed: (provider, model) => {
            if (provider !== providerId || model !== modelId) throw new TidyInferenceError("failed");
            assertCurrent();
          } });
        assertCurrent();
        return response;
      } catch (error) {
        if (deadline.aborted) throw new TidyInferenceError("timeout");
        assertCurrent();
        // Only a definitive refusal before native creation can advance to
        // another candidate. A terminal limit or HTTP 429 already owns a turn.
        if (error instanceof JokoError && error.publicError.code === "USAGE_LIMIT"
          && error.publicError.phase === "session_start" && !error.publicError.stateMayHaveChanged) continue;
        if (error instanceof InferenceFailure && error.code === "TIMEOUT") throw new TidyInferenceError("timeout");
        if (error instanceof InferenceFailure && error.code === "HTTP_429") throw new TidyInferenceError("usage-limited");
        throw error;
      }
    }
    throw new TidyInferenceError("usage-limited");
  };
}
