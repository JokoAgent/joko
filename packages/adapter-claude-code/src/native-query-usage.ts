import { randomUUID } from "node:crypto";
import type { NativeUsageRequest, UsageSnapshot } from "@joko/core";

interface Tokens {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

interface ObservedTokens extends Tokens {
  readonly cacheReadKnown: boolean;
  readonly cacheWriteKnown: boolean;
}

interface ModelUsage extends ObservedTokens {
  readonly costMicros?: number;
}

interface RequestObservation {
  readonly model: string;
  readonly baseline: ObservedTokens | undefined;
  readonly delta: ObservedTokens;
}

interface ModelDelta extends Tokens {
  readonly costMicros: number;
  readonly tokensComplete: boolean;
  readonly costComplete: boolean;
}

interface StreamRequest {
  readonly requestId: string;
  readonly modelId: string;
  readonly epoch: number;
  readonly fastMode?: boolean;
  readonly requestedAt: number;
  usage: Record<string, unknown>;
  invalid: boolean;
}

const tokenKeys = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
const emptyTokens = (): Tokens => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const counter = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const identity = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512
  && !/[\u0000-\u0020\u007f]/u.test(value);

/** Native Query counters exclude any saved transcript prefix. The service owns Run attribution. */
export class NativeQueryUsage {
  readonly sourceId = randomUUID();
  readonly #startsAtZero: boolean;
  #previous = new Map<string, ModelUsage>();
  #uncertainModels = new Set<string>();
  #observed = new Map<string, RequestObservation>();
  #requests = new Map<string, { readonly model: string; readonly tokens: ObservedTokens; readonly parent?: string; readonly ambiguous?: boolean }>();
  #total: Tokens = emptyTokens();
  #modelTotals = new Map<string, Tokens & { readonly costMicros: number }>();
  #costMicros = 0;
  #previousTotalCost?: number;
  #baselineUnavailable = false;
  #hasContribution = false;
  #hasResult = false;
  #suppressNextMoney = false;
  #epoch = 0;
  #streams = new Map<string, StreamRequest>();
  #closed = new Map<string, NativeUsageRequest>();
  #referenceRequests = new Map<string, NativeUsageRequest>();

  constructor(startsAtZero: boolean) {
    this.#startsAtZero = startsAtZero;
  }

  observeAssistant(envelope: unknown): void {
    const message = record(record(envelope)?.["message"]);
    const model = message?.["model"];
    const requestId = message?.["id"];
    const observed = nativeTokens(message?.["usage"]);
    if (!identity(model) || !identity(requestId) || observed === undefined) return;
    const previous = this.#requests.get(requestId);
    if (previous !== undefined && (previous.model !== model || tokenKeys.some(key =>
      tokenKnown(observed, key) && tokenKnown(previous.tokens, key) && observed[key] < previous.tokens[key]))) return;
    if (this.#requests.size >= 65_536 && previous === undefined) return;
    const tokens = {
      ...observed,
      cacheReadTokens: observed.cacheReadKnown ? observed.cacheReadTokens : previous?.tokens.cacheReadTokens ?? 0,
      cacheWriteTokens: observed.cacheWriteKnown ? observed.cacheWriteTokens : previous?.tokens.cacheWriteTokens ?? 0,
      cacheReadKnown: observed.cacheReadKnown || (previous?.tokens.cacheReadKnown ?? false),
      cacheWriteKnown: observed.cacheWriteKnown || (previous?.tokens.cacheWriteKnown ?? false)
    };
    const pending = this.#observed.get(requestId);
    const baseline = pending === undefined ? previous?.tokens : pending.baseline;
    this.#observed.set(requestId, { model, baseline, delta: {
      ...difference(tokens, baseline ?? emptyTokens()),
      cacheReadKnown: tokens.cacheReadKnown && (baseline === undefined || baseline.cacheReadKnown),
      cacheWriteKnown: tokens.cacheWriteKnown && (baseline === undefined || baseline.cacheWriteKnown)
    } });
    const parent = record(envelope)?.["parent_tool_use_id"];
    this.#requests.set(requestId, { model, tokens, parent: identity(parent) ? parent : undefined,
      ambiguous: previous?.ambiguous || previous !== undefined && previous.parent !== (parent ?? undefined) });
  }

  /** Supplement a missing child stream only inside the same Query and accounting epoch. */
  observeManagedChild(toolId: string, receipt: NativeUsageRequest): boolean {
    const { requestId, modelId, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = receipt;
    if (this.#referenceRequests.has(requestId) || this.#closed.has(requestId) || this.#closed.size >= 4096
      || [...this.#streams.values()].some(stream => stream.requestId === requestId)) return false;
    const previous = this.#requests.get(requestId);
    if (previous && (!this.#observed.has(requestId) || previous.ambiguous || previous.parent !== toolId
      || previous.model !== modelId || tokenKeys.some(key => previous.tokens[key] > receipt[key]))) return false;
    this.observeAssistant({ parent_tool_use_id: toolId, message: { id: requestId, model: modelId, usage: {
      input_tokens: inputTokens, output_tokens: outputTokens, cache_read_input_tokens: cacheReadTokens,
      cache_creation_input_tokens: cacheWriteTokens
    } } });
    if (!this.#observed.has(requestId)) return false;
    this.#closed.set(requestId, receipt);
    return true;
  }

  observeStream(envelope: unknown, context: {
    readonly fastMode?: boolean;
    readonly requestedAt: () => number;
    readonly onChildRequest?: (toolId: string, requestId: string, prompt: number, output: number) => void;
  }): void {
    const value = record(envelope), event = record(value?.["event"]);
    const parent = value?.["parent_tool_use_id"];
    if (!event || parent !== undefined && parent !== null && !identity(parent)) return;
    const scope = typeof parent === "string" ? `child:${parent}` : "root";
    if (event["type"] === "message_start") {
      const message = record(event["message"]), requestId = message?.["id"], modelId = message?.["model"], usage = record(message?.["usage"]);
      if (!identity(requestId) || !identity(modelId) || !usage || this.#referenceRequests.has(requestId) || this.#closed.has(requestId)
        || !this.#streams.has(scope) && this.#streams.size >= 256) return;
      const existing = this.#streams.get(scope);
      if (existing?.requestId === requestId) return;
      const requestedAt = context.requestedAt();
      if (counter(requestedAt) === undefined || requestedAt > 8_640_000_000_000_000) return;
      const startCache = mergeCacheCreation(undefined, usage["cache_creation"]);
      this.#streams.set(scope, {
        requestId,
        modelId,
        usage: { ...usage, ...(startCache.value === undefined ? {} : { cache_creation: startCache.value }) },
        epoch: this.#epoch,
        fastMode: context.fastMode,
        requestedAt,
        invalid: startCache.invalid
      });
      return;
    }
    const request = this.#streams.get(scope);
    if (!request) return;
    if (event["type"] === "message_delta") {
      const usage = record(event["usage"]);
      if (!usage) return;
      for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
        if (usage[key] !== undefined && usage[key] !== null && (counter(usage[key]) === undefined
          || counter(request.usage[key]) !== undefined && (usage[key] as number) < (request.usage[key] as number))) request.invalid = true;
      }
      const mergedCache = mergeCacheCreation(request.usage["cache_creation"], usage["cache_creation"]);
      if (mergedCache.invalid) request.invalid = true;
      request.usage = {
        ...request.usage,
        ...Object.fromEntries(Object.entries(usage).filter(([key, value]) => key !== "cache_creation" && value != null)),
        ...(mergedCache.value === undefined ? {} : { cache_creation: mergedCache.value })
      };
      return;
    }
    if (event["type"] !== "message_stop") return;
    this.#streams.delete(scope);
    const tokens = nativeTokens(request.usage);
    if (request.invalid || !tokens) return;
    // Per-block assistant frames can carry placeholder output counts. The raw
    // closed request supplies the independent final count before Result joins it.
    this.observeAssistant({ parent_tool_use_id: parent, message: { id: request.requestId, model: request.modelId, usage: request.usage } });
    const { cacheReadKnown, cacheWriteKnown, ...counts } = tokens;
    if (typeof parent === "string" && cacheReadKnown && cacheWriteKnown && request.epoch === this.#epoch) {
      const prompt = counts.inputTokens + counts.cacheReadTokens + counts.cacheWriteTokens;
      if (Number.isSafeInteger(prompt)) context.onChildRequest?.(parent, request.requestId, prompt, counts.outputTokens);
    }
    const speed = request.usage["speed"], tier = request.usage["service_tier"];
    const fastMode = speed === "fast" ? true : speed === "standard" ? false : request.fastMode;
    if (!cacheReadKnown || !cacheWriteKnown || request.epoch !== this.#epoch || typeof fastMode !== "boolean" || this.#closed.size >= 4096
      || speed !== undefined && speed !== null && speed !== "fast" && speed !== "standard"
      || tier !== undefined && tier !== null && tier !== "standard") return;
    const cache = record(request.usage["cache_creation"]);
    const oneHour = counter(cache?.["ephemeral_1h_input_tokens"]);
    const fiveMinutes = counter(cache?.["ephemeral_5m_input_tokens"]);
    // A lone one-hour bucket proves the split only if it accounts for every write.
    const completeSplit = oneHour !== undefined && (fiveMinutes === undefined
      ? oneHour === tokens.cacheWriteTokens : oneHour + fiveMinutes === tokens.cacheWriteTokens);
    const cacheWrite1hTokens = tokens.cacheWriteTokens === 0 ? 0 : completeSplit ? oneHour : undefined;
    this.#closed.set(request.requestId, { requestId: request.requestId, modelId: request.modelId, ...counts,
      totalTokens: totalTokens(tokens), fastMode, requestedAt: request.requestedAt,
      ...(cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens }) });
  }

  observeResult(envelope: unknown, emptyParentReply = false): UsageSnapshot | undefined {
    const closed = this.#closed;
    this.#closed = new Map();
    this.#epoch += 1;
    const value = record(envelope) ?? {};
    const models = record(value["modelUsage"]);
    const observed = new Map<string, ObservedTokens>();
    for (const { model, delta } of this.#observed.values()) {
      const previous = observed.get(model);
      observed.set(model, previous === undefined ? delta : { ...add(previous, delta),
        cacheReadKnown: previous.cacheReadKnown && delta.cacheReadKnown,
        cacheWriteKnown: previous.cacheWriteKnown && delta.cacheWriteKnown });
    }
    this.#observed.clear();
    const totalCost = nativeCostMicros(value["total_cost_usd"]);
    const fallback = nativeTokens(value["usage"]);
    // An empty gateway reply can replace the cumulative Query snapshot with zeros.
    // Keep the last proven baseline so the next real reply only charges its own delta.
    if (emptyParentReply && this.#hasResult && fallback && totalTokens(fallback) === 0
      && (value["total_cost_usd"] === undefined || totalCost === 0)
      && [...observed.values()].every(tokens => totalTokens(tokens) === 0)
      && (value["modelUsage"] === undefined || models && Object.keys(models).length <= 256
        && Object.values(models).every(raw => {
          const tokens = modelTokens(raw);
          return tokens !== undefined && totalTokens(tokens) === 0 && (tokens.costMicros ?? 0) === 0;
        }))) return undefined;
    let delta: Tokens = emptyTokens();
    let deltaCost = 0;
    const modelDeltas = new Map<string, ModelDelta>();
    const modelSnapshotValid = models !== undefined && Object.keys(models).length <= 256;
    let tokensComplete = modelSnapshotValid;
    let costComplete = tokensComplete;
    let cacheCountersComplete = true;
    let firstSnapshotProven = tokensComplete;
    let resetObserved = false;
    let moneyScopeProven = !this.#suppressNextMoney;
    this.#suppressNextMoney = false;
    const next = new Map(this.#previous);
    const included = new Set<string>();
    const observedOwners = new Map<string, string>();
    const ambiguousObserved = new Set<string>();
    const modelNames = modelSnapshotValid ? Object.keys(models!) : [];
    for (const name of observed.keys()) {
      if (modelNames.includes(name)) { observedOwners.set(name, name); continue; }
      const aliases = modelNames.filter(model => model.replace(/\[[^\]]*\]\s*$/u, "") === name);
      if (aliases.length === 1) observedOwners.set(aliases[0]!, name);
      else if (aliases.length > 1) ambiguousObserved.add(name);
    }
    if (ambiguousObserved.size > 0) { tokensComplete = false; costComplete = false; moneyScopeProven = false; }

    if (modelSnapshotValid && models !== undefined) {
      for (const [model, raw] of Object.entries(models)) {
        const current = modelTokens(raw);
        if (!identity(model) || current === undefined) { tokensComplete = false; costComplete = false; firstSnapshotProven = false; continue; }
        const prior = this.#baselineUnavailable ? undefined : this.#previous.get(model);
        const reset = prior !== undefined && (tokenKeys.some(key => tokenKnown(current, key) && tokenKnown(prior, key) && current[key] < prior[key])
          || current.costMicros !== undefined && prior.costMicros !== undefined && current.costMicros < prior.costMicros);
        resetObserved ||= reset;
        const unbaselined = prior === undefined || reset;
        const observedKey = observedOwners.get(model);
        const independentlyObserved = observedKey === undefined ? undefined : observed.get(observedKey);
        const matches = provesSnapshot(current, independentlyObserved);
        const startsAtZero = this.#startsAtZero && !this.#baselineUnavailable;
        // First/resumed or rolled-back snapshots establish a native baseline. Only an
        // actual zero-origin Query or independently matching requests can prove their money.
        const rawContribution = unbaselined
          ? startsAtZero || matches ? withObservedCacheLowerBound(current, independentlyObserved) : independentlyObserved ?? unknownTokens()
          : modelDelta(current, prior, independentlyObserved);
        const scopeMismatch = independentlyObserved !== undefined && tokenKeys.some(key =>
          tokenKnown(rawContribution, key) && tokenKnown(independentlyObserved, key) && (unbaselined
            ? startsAtZero && rawContribution[key] < independentlyObserved[key]
            : rawContribution[key] !== independentlyObserved[key]));
        if (unbaselined && !startsAtZero && !matches || scopeMismatch) this.#uncertainModels.add(model);
        const matchesContribution = provesSnapshot(rawContribution, independentlyObserved);
        const provenEmpty = tokenKeys.every(key => tokenKnown(rawContribution, key) && rawContribution[key] === 0);
        const contribution = scopeMismatch || !unbaselined && this.#uncertainModels.has(model) && !matchesContribution && !provenEmpty
          ? independentlyObserved ?? unknownTokens() : rawContribution;
        const contributionScopeProven = !scopeMismatch && (!this.#uncertainModels.has(model)
          || matchesContribution
          || provenEmpty);
        const cacheComplete = current.cacheReadKnown && current.cacheWriteKnown && contribution.cacheReadKnown && contribution.cacheWriteKnown;
        if (!cacheComplete) {
          cacheCountersComplete = false;
          tokensComplete = false;
          costComplete = false;
        }
        if (!contributionScopeProven) {
          tokensComplete = false;
          moneyScopeProven = false;
          this.#suppressNextMoney = true;
        }
        delta = add(delta, contribution);
        if (observedKey !== undefined) included.add(observedKey);
        next.set(model, current);
        const moneyKnown = contributionScopeProven && current.costMicros !== undefined && (unbaselined
          ? startsAtZero || matches : prior.costMicros !== undefined);
        modelDeltas.set(model, { ...contribution,
          costMicros: moneyKnown ? unbaselined ? current.costMicros! : current.costMicros! - prior.costMicros! : 0,
          tokensComplete: cacheComplete && contributionScopeProven && (!unbaselined || startsAtZero || matches),
          costComplete: moneyKnown && cacheComplete });
        if (moneyKnown) deltaCost = safeAdd(deltaCost, unbaselined ? current.costMicros! : current.costMicros! - prior.costMicros!);
        else costComplete = false;
        if (unbaselined && !startsAtZero && !matches) {
          tokensComplete = false;
          firstSnapshotProven = false;
          moneyScopeProven = false;
          this.#suppressNextMoney = true;
        }
        if (!unbaselined) firstSnapshotProven = false;
      }
    } else {
      this.#baselineUnavailable = true;
      firstSnapshotProven = false;
    }
    if (modelSnapshotValid && this.#startsAtZero && !this.#baselineUnavailable) {
      // A zero-origin snapshot already includes these requests even when its
      // variant buckets cannot be individually joined to the assistant model.
      for (const name of ambiguousObserved) included.add(name);
    }
    for (const [model, tokens] of observed) if (!included.has(model)) {
      delta = add(delta, tokens);
      cacheCountersComplete &&= tokens.cacheReadKnown && tokens.cacheWriteKnown;
      if (this.#modelTotals.has(model) || modelDeltas.has(model) || modelDeltas.size < 256) modelDeltas.set(model, { ...tokens, costMicros: 0, tokensComplete: false, costComplete: false });
      tokensComplete = false;
      costComplete = false;
      firstSnapshotProven = false;
    }
    if (models !== undefined && Object.keys(models).length === 0 && (fallback !== undefined && tokenKeys.some(key => fallback[key] > 0)
      || observed.size > 0)) { tokensComplete = false; costComplete = false; firstSnapshotProven = false; }
    if (tokenKeys.every(key => delta[key] === 0) && observed.size === 0 && fallback !== undefined
      && (models === undefined || !tokensComplete)) {
      // SDK result.usage is a current-turn main-loop observation, not inclusive accounting.
      delta = fallback;
      cacheCountersComplete &&= fallback.cacheReadKnown && fallback.cacheWriteKnown;
      tokensComplete = false;
      costComplete = false;
    }
    if (totalCost !== undefined && moneyScopeProven && (this.#startsAtZero && !this.#hasResult
      || !this.#hasResult && firstSnapshotProven
      || this.#previousTotalCost !== undefined && !resetObserved && totalCost >= this.#previousTotalCost)) {
      deltaCost = this.#previousTotalCost === undefined ? totalCost : totalCost - this.#previousTotalCost;
      costComplete = cacheCountersComplete;
    }
    if (!moneyScopeProven) { deltaCost = 0; costComplete = false; }
    const namedCost = [...modelDeltas.values()].reduce((sum, item) => safeAdd(sum, item.costMicros), 0);
    const namedMoneyProven = moneyScopeProven && namedCost <= deltaCost;
    for (const [model, item] of modelDeltas) {
      const previous = this.#modelTotals.get(model);
      if (!previous && this.#modelTotals.size >= 256) continue;
      this.#modelTotals.set(model, { ...add(previous ?? emptyTokens(), item),
        costMicros: safeAdd(previous?.costMicros ?? 0, namedMoneyProven ? item.costMicros : 0) });
    }
    const requestGroups = new Map<string, NativeUsageRequest[]>();
    for (const request of closed.values()) {
      if (ambiguousObserved.has(request.modelId)) continue;
      const candidates = modelDeltas.has(request.modelId) ? [request.modelId]
        : [...modelDeltas.keys()].filter(model => model.replace(/\[[^\]]*\]\s*$/u, "") === request.modelId.replace(/\[[^\]]*\]\s*$/u, ""));
      if (candidates.length !== 1 || this.#referenceRequests.has(request.requestId)) continue;
      const modelId = candidates[0]!, requests = requestGroups.get(modelId) ?? [];
      requests.push({ ...request, modelId }); requestGroups.set(modelId, requests);
    }
    for (const [modelId, requests] of requestGroups) {
      const sum = requests.reduce((sum, request) => add(sum, request), emptyTokens()), contribution = modelDeltas.get(modelId)!;
      if (tokenKeys.some(key => sum[key] > contribution[key]) || !this.#modelTotals.has(modelId)) continue;
      for (const request of requests) {
        if (this.#referenceRequests.size >= 4096) break;
        this.#referenceRequests.set(request.requestId, request);
      }
    }
    this.#previousTotalCost = totalCost;
    this.#previous = next;
    this.#baselineUnavailable = !modelSnapshotValid;
    this.#hasResult = true;
    this.#total = add(this.#total, delta);
    this.#costMicros = safeAdd(this.#costMicros, deltaCost);
    this.#hasContribution ||= tokenKeys.some(key => delta[key] > 0) || deltaCost > 0;
    if (!this.#hasContribution) return undefined;
    return { ...this.#total, totalTokens: totalTokens(this.#total), cost: this.#costMicros / 1_000_000,
      nativeAccounting: { sourceId: this.sourceId, tokensComplete, costComplete, costEstimated: true,
        ...(this.#referenceRequests.size === 0 ? {} : { requests: [...this.#referenceRequests.values()] }),
        models: [...this.#modelTotals].map(([modelId, totals]) => ({ modelId, inputTokens: totals.inputTokens, outputTokens: totals.outputTokens,
          cacheReadTokens: totals.cacheReadTokens, cacheWriteTokens: totals.cacheWriteTokens,
          totalTokens: totalTokens(totals), cost: (totals.costMicros ?? 0) / 1_000_000,
          tokensComplete: modelDeltas.get(modelId)?.tokensComplete ?? true,
          costComplete: modelDeltas.has(modelId) ? namedMoneyProven && modelDeltas.get(modelId)!.costComplete : true
        })) } };
  }
}

function nativeTokens(value: unknown): ObservedTokens | undefined {
  const usage = record(value);
  if (usage === undefined) return undefined;
  return observedTokens(usage["input_tokens"], usage["output_tokens"], usage["cache_read_input_tokens"], usage["cache_creation_input_tokens"]);
}

function modelTokens(value: unknown): ModelUsage | undefined {
  const usage = record(value);
  if (usage === undefined) return undefined;
  const tokens = observedTokens(usage["inputTokens"], usage["outputTokens"], usage["cacheReadInputTokens"], usage["cacheCreationInputTokens"]);
  const costMicros = nativeCostMicros(usage["costUSD"]);
  return tokens === undefined ? undefined : { ...tokens, ...(costMicros === undefined ? {} : { costMicros }) };
}

function observedTokens(input: unknown, output: unknown, cacheRead: unknown, cacheWrite: unknown): ObservedTokens | undefined {
  const inputTokens = counter(input), outputTokens = counter(output);
  const cacheReadTokens = cacheRead == null ? 0 : counter(cacheRead);
  const cacheWriteTokens = cacheWrite == null ? 0 : counter(cacheWrite);
  if (inputTokens === undefined || outputTokens === undefined || cacheReadTokens === undefined || cacheWriteTokens === undefined) return undefined;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheReadKnown: cacheRead != null, cacheWriteKnown: cacheWrite != null };
}

function unknownTokens(): ObservedTokens {
  return { ...emptyTokens(), cacheReadKnown: false, cacheWriteKnown: false };
}

function tokenKnown(tokens: ObservedTokens, key: typeof tokenKeys[number]): boolean {
  if (key === "cacheReadTokens") return tokens.cacheReadKnown;
  if (key === "cacheWriteTokens") return tokens.cacheWriteKnown;
  return true;
}

function provesSnapshot(snapshot: ObservedTokens, observed: ObservedTokens | undefined): boolean {
  return observed !== undefined && tokenKeys.every(key =>
    tokenKnown(snapshot, key) && (tokenKnown(observed, key) ? snapshot[key] === observed[key] : snapshot[key] === 0));
}

function modelDelta(current: ModelUsage, prior: ModelUsage, observed: ObservedTokens | undefined): ObservedTokens {
  const cacheReadKnown = current.cacheReadKnown && prior.cacheReadKnown;
  const cacheWriteKnown = current.cacheWriteKnown && prior.cacheWriteKnown;
  return { ...difference(current, prior), cacheReadKnown, cacheWriteKnown,
    cacheReadTokens: cacheReadKnown ? current.cacheReadTokens - prior.cacheReadTokens : observed?.cacheReadTokens ?? 0,
    cacheWriteTokens: cacheWriteKnown ? current.cacheWriteTokens - prior.cacheWriteTokens : observed?.cacheWriteTokens ?? 0 };
}

function withObservedCacheLowerBound(snapshot: ObservedTokens, observed: ObservedTokens | undefined): ObservedTokens {
  return { ...snapshot,
    cacheReadTokens: snapshot.cacheReadKnown ? snapshot.cacheReadTokens : observed?.cacheReadTokens ?? 0,
    cacheWriteTokens: snapshot.cacheWriteKnown ? snapshot.cacheWriteTokens : observed?.cacheWriteTokens ?? 0 };
}

function nativeCostMicros(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return counter(Math.round(value * 1_000_000));
}

function difference(current: Tokens, previous: Tokens): Tokens {
  return { inputTokens: current.inputTokens - previous.inputTokens, outputTokens: current.outputTokens - previous.outputTokens,
    cacheReadTokens: current.cacheReadTokens - previous.cacheReadTokens, cacheWriteTokens: current.cacheWriteTokens - previous.cacheWriteTokens };
}

function add(left: Tokens, right: Tokens): Tokens {
  return { inputTokens: safeAdd(left.inputTokens, right.inputTokens), outputTokens: safeAdd(left.outputTokens, right.outputTokens),
    cacheReadTokens: safeAdd(left.cacheReadTokens, right.cacheReadTokens), cacheWriteTokens: safeAdd(left.cacheWriteTokens, right.cacheWriteTokens) };
}

function totalTokens(tokens: Tokens): number {
  return tokenKeys.reduce((sum, key) => safeAdd(sum, tokens[key]), 0);
}

function mergeCacheCreation(
  previousRaw: unknown,
  nextRaw: unknown
): { readonly value: Record<string, unknown> | undefined; readonly invalid: boolean } {
  let invalid = false;
  if (previousRaw !== undefined && previousRaw !== null && record(previousRaw) === undefined) invalid = true;
  if (nextRaw !== undefined && nextRaw !== null && record(nextRaw) === undefined) invalid = true;
  const previous = record(previousRaw);
  const next = record(nextRaw);
  if (previous === undefined && next === undefined) return { value: undefined, invalid };
  const merged: Record<string, unknown> = {
    ...previous,
    ...(next === undefined ? {} : Object.fromEntries(Object.entries(next).filter(([, value]) => value != null)))
  };
  for (const field of ["ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"] as const) {
    const prevValue = previous?.[field];
    const nextValue = next?.[field];
    if (prevValue !== undefined && prevValue !== null && counter(prevValue) === undefined) invalid = true;
    if (nextValue !== undefined && nextValue !== null && counter(nextValue) === undefined) invalid = true;
    const prevCount = counter(prevValue);
    const nextCount = counter(nextValue);
    if (prevCount !== undefined && nextCount !== undefined) {
      merged[field] = Math.max(prevCount, nextCount);
    } else if (prevCount !== undefined) {
      merged[field] = prevCount;
    } else if (nextCount !== undefined) {
      merged[field] = nextCount;
    }
  }
  return { value: merged, invalid };
}

function safeAdd(left: number, right: number): number {
  const value = left + right;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Native accounting exceeded its exact display range.");
  return value;
}
