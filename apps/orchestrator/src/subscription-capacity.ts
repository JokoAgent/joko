import { createHash, randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import type { ProviderAccountUsageSnapshot, ProviderAccountUsageWindow, SubscriptionCapacityEstimate } from "@joko/core";
import type { OperationalStore, UsageObservationResult } from "@joko/store";
import { engineWindowApplies } from "./extension-engine-account-routing.js";
import { toProtoTimestamp } from "./proto-mapper.js";
import { selectedModelBucket } from "./provider-group-quota.js";
import { bookCapacity, estimateCapacity, observeCapacity, type CapacityWindow } from "./subscription-capacity-estimate.js";

const scope = "subscription-window-capacity";
const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
interface Proof { readonly fingerprint: string; assertCurrent(): void }
interface Receiver {
  readonly id: string;
  readonly acquiredAt: number;
  readonly proof: Proof;
  readonly slots: Map<string, (modelId: string) => boolean>;
  latestAt: number;
}
interface Options {
  readonly store: OperationalStore;
  readonly ownerId: string;
  capture(backendId: string, providerId: string, signal?: AbortSignal): Promise<Proof | undefined>;
  running(backendId: string, providerId: string): boolean;
}
interface EngineObservation {
  backendId: string; providerId: string; accountId: string; identity: string; authority: string;
  plan?: string; at: number;
  windows: readonly { label: string; remainingPercent: number; windowMinutes?: number; resetsAt?: number; models?: readonly string[] }[];
}
const engineSlot = (row: EngineObservation["windows"][number]) => [row.label, engineCapacityMinutes(row), row.models];

// Account workers may name the period directly or append it to the group.
// Keep the full label and model restriction for routing and ledger identity.
export function engineCapacityMinutes({ label, windowMinutes }: { label: string; windowMinutes?: number }): number | undefined {
  if (windowMinutes !== undefined) return windowMinutes;
  const at = label.lastIndexOf(" · ");
  const period = at > 0 ? label.slice(at + 3).trim() : label;
  if (/^(?:hour(?:ly)?|每小[时時])$/iu.test(period)) return 60;
  if (/^(?:day|daily|日限|每日|今日)$/iu.test(period)) return 1440;
  if (/^(?:week(?:ly)?|[周週]限|[本每][周週])$/iu.test(period)) return 10080;
  if (/^(?:month(?:ly)?|月限|本月|每月)$/iu.test(period)) return 43200;
  const match = /^(\d{1,6})\s*(m|mins?|minutes?|分[钟鐘]?|h|hrs?|hours?|小?[时時]|d|days?|天|日|w|wk|weeks?|周|週)$/iu.exec(period);
  if (!match) return;
  const unit = match[2]!;
  const scale = /^(?:w|周|週)/iu.test(unit) ? 10080 : /^(?:d|日|天)/iu.test(unit) ? 1440 : /^(?:h|小|时|時)/iu.test(unit) ? 60 : 1;
  const minutes = Number(match[1]) * scale;
  return minutes >= 1 && minutes <= 527_040 ? minutes : undefined;
}

export function toCapacityEstimate(value: SubscriptionCapacityEstimate | undefined) {
  return value && create(contract.SubscriptionCapacityEstimateSchema, { ...value, updatedAt: toProtoTimestamp(value.updatedAt) });
}

/** Account proofs remain in the service. Only opaque keys and numeric
 * observations are persisted, with a separate cursor for each quota window. */
export class SubscriptionCapacity {
  readonly #tracker = randomUUID();
  readonly #receivers = new Map<string, Receiver>();
  constructor(private readonly options: Options) {}

  #current(route: string) {
    const receiver = this.#receivers.get(route);
    if (receiver) {
      try { receiver.proof.assertCurrent(); return receiver; }
      catch { this.#receivers.delete(route); }
    }
    return undefined;
  }

  #bind(route: string, proof: Proof) {
    proof.assertCurrent();
    const prior = this.#current(route);
    if (prior?.proof.fingerprint === proof.fingerprint) return prior;
    const receiver: Receiver = { id: hash([this.options.ownerId, route, proof.fingerprint]),
      proof, acquiredAt: Date.now(), slots: new Map(), latestAt: 0 };
    this.#receivers.set(route, receiver);
    return receiver;
  }

  #observe(receiver: Receiver, key: unknown[], window: ProviderAccountUsageWindow, at: number,
    running: boolean, integer: boolean, applies: (model: string) => boolean) {
    const { windowMinutes: minutes, usedPercent: used, resetAt: reset } = window;
    if (!minutes || !Number.isSafeInteger(minutes) || minutes < 1 || !Number.isFinite(used) ||
      !Number.isSafeInteger(at) || at <= 0 || at > Date.now() + 60_000 || reset !== undefined && (!Number.isSafeInteger(reset) || reset <= 0)) return;
    const id = hash([receiver.id, ...key]);
    const previous = this.options.store.findSetting<CapacityWindow>("service", scope, id)?.value;
    const next = observeCapacity(previous, { minutes, used, reset, at, running, integer, tracker: this.#tracker });
    if (next !== previous && JSON.stringify(next) !== JSON.stringify(previous))
      this.options.store.setSetting("service", scope, id, next);
    if (next.observedAt !== at) return;
    receiver.slots.set(id, applies);
    return estimateCapacity(next, used, Date.now());
  }

  /** Capture the exact native account before starting its read. A concurrent
   * credential rotation cannot lend the old observation to a new login. */
  async read(backendId: string, providerId: string, signal: AbortSignal | undefined,
    load: () => Promise<ProviderAccountUsageSnapshot | undefined>) {
    const route = hash([backendId, providerId]);
    let receiver = this.#current(route);
    if (!receiver) {
      try {
        const proof = await this.options.capture(backendId, providerId, signal);
        if (proof) receiver = this.#bind(route, proof);
      } catch { /* Missing account identity is not a quota failure. */ }
    }
    signal?.throwIfAborted();
    const value = await load();
    signal?.throwIfAborted();
    if (!value || value.providerId !== providerId || receiver && this.#current(route) !== receiver) return;
    return this.#native(backendId, value, receiver);
  }

  peek(backendId: string, value: ProviderAccountUsageSnapshot) {
    return this.#native(backendId, value, this.#current(hash([backendId, value.providerId])));
  }

  /** Show estimates for the already observed account and cutoff only.
   * An extension inspecting stale cache data must not start a new sample. */
  inspect(backendId: string, value: ProviderAccountUsageSnapshot) {
    const receiver = this.#current(hash([backendId, value.providerId]));
    return this.#native(backendId, value, receiver?.latestAt === value.observedAt ? receiver : undefined, true);
  }

  #cached(receiver: Receiver, key: unknown[], used: number, at: number) {
    const id = hash([receiver.id, ...key]);
    if (!receiver.slots.has(id)) return;
    const window = this.options.store.findSetting<CapacityWindow>("service", scope, id)?.value;
    if (window?.observedAt === at) return estimateCapacity(window, used, Date.now());
  }

  #native(backendId: string, snapshot: ProviderAccountUsageSnapshot, receiver: Receiver | undefined, cachedOnly = false): ProviderAccountUsageSnapshot {
    const { providerId, observedAt, buckets } = snapshot;
    if (receiver && (!Number.isSafeInteger(observedAt) || observedAt < receiver.latestAt || observedAt > Date.now() + 60_000)) receiver = undefined;
    if (receiver && !cachedOnly) receiver.latestAt = observedAt;
    const running = !!receiver && !cachedOnly && this.options.running(backendId, providerId);
    const map = (input: ProviderAccountUsageWindow | undefined, slot: string, bucket?: string, model?: string) => {
      if (!input) return;
      // Discard any estimate supplied by an adapter or another computer.
      const { capacity: _ignored, ...window } = input;
      if (!receiver || slot === "model" && !model) return window;
      const applies = (id: string) => model !== undefined ? id === model : bucket === undefined ||
        selectedModelBucket(buckets, id, observedAt)?.id === bucket;
      const key = [snapshot.planType, slot, bucket, model];
      const capacity = cachedOnly ? this.#cached(receiver, key, window.usedPercent, observedAt)
        : this.#observe(receiver, key, window, observedAt, running, /codex|chatgpt/iu.test(providerId), applies);
      return capacity ? { ...window, capacity } : window;
    };
    if (!cachedOnly) receiver?.slots.clear();
    return { ...snapshot, primaryWindow: map(snapshot.primaryWindow, "primary"), secondaryWindow: map(snapshot.secondaryWindow, "secondary"),
      buckets: buckets?.map(row => ({ ...row, primaryWindow: map(row.primaryWindow, "primary", row.id),
        secondaryWindow: map(row.secondaryWindow, "secondary", row.id) })),
      modelWindows: snapshot.modelWindows?.map(row => ({ ...row, window: map(row.window, "model", undefined, row.modelId)! })) };
  }

  /** Read an already observed window without binding a receiver or teaching
   * it from an inspection of the account cache. */
  peekEngine(input: EngineObservation) {
    const receiver = this.#current(hash([input.backendId, input.providerId, input.accountId]));
    if (!receiver || receiver.latestAt !== input.at ||
        receiver.proof.fingerprint !== hash([input.authority, input.identity, input.plan])) return [];
    return input.windows.map(row => this.#cached(receiver, engineSlot(row), 100 - row.remainingPercent, input.at));
  }

  engine(input: EngineObservation & { running: boolean; assertCurrent(): void }) {
    const route = hash([input.backendId, input.providerId, input.accountId]);
    const receiver = this.#bind(route, { fingerprint: hash([input.authority, input.identity, input.plan]), assertCurrent: input.assertCurrent });
    if (!Number.isSafeInteger(input.at) || input.at < receiver.latestAt || input.at > Date.now() + 60_000) return [];
    receiver.latestAt = input.at;
    receiver.slots.clear();
    return input.windows.map(row => this.#observe(receiver, engineSlot(row), {
      usedPercent: 100 - row.remainingPercent, windowMinutes: engineCapacityMinutes(row), resetAt: row.resetsAt
    }, input.at, input.running, false, model => engineWindowApplies(row, model)));
  }

  record(input: { backendId: string; providerId: string; modelId: string; accountId?: string; measuredAt: number;
    startedAt: number; usage: UsageObservationResult; currency: string }) {
    const route = input.accountId === undefined ? [input.backendId, input.providerId] : [input.backendId, input.providerId, input.accountId];
    const receiver = this.#current(hash(route));
    if (!receiver || input.startedAt < receiver.acquiredAt) return;
    for (const [key, applies] of receiver.slots) {
      if (!applies(input.modelId)) continue;
      const state = this.options.store.findSetting<CapacityWindow>("service", scope, key)?.value;
      if (state && bookCapacity(state, input.measuredAt, input.startedAt, input.usage, input.currency))
        this.options.store.setSetting("service", scope, key, state);
    }
  }
}
