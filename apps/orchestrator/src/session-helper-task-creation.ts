import { cpus, freemem, totalmem } from "node:os";
import type { OperationalStore } from "@joko/store";
import { SessionHelperError } from "./session-helper-error.js";

const minute = 60_000, hour = 60 * minute, day = 24 * hour;
const windows = [["burst", 10 * minute, 12, 24], ["hourly", hour, 30, 60], ["daily", day, 80, 160]] as const;
const gib = 1024 ** 3;

export function taskCreationCapacity(override = process.env["JOKO_SEND_TO_SESSION_MAX_CONCURRENT"],
  measure = () => ({ total: totalmem(), free: freemem(), cpus: cpus().length, platform: process.platform })) {
  const requested = Number(override);
  if (Number.isInteger(requested) && requested > 0) return Math.min(requested, 64);
  const machine = measure();
  const memory = machine.total / gib;
  const ceiling = Math.min(memory >= 64 ? 24 : memory >= 32 ? 16 : memory >= 24 ? 12 : 10, Math.max(machine.cpus * 2, 10));
  const low = machine.total > 0 && (machine.free < gib / 4 && machine.free < machine.total * 0.01
    || machine.platform !== "darwin" && machine.free < gib && machine.free < machine.total * 0.05);
  return low ? Math.max(4, Math.floor(ceiling / 2)) : ceiling;
}

function limited(reason: string, current: number, limit: number, seconds?: number): never {
  const action = reason === "delegation_depth_limit" ? "This delegation has reached the configured depth."
    : reason === "concurrency_limit" ? "This computer is already running or starting too many tasks."
      : "Too many tasks have been created in this period.";
  throw new SessionHelperError("RATE_LIMITED", action + " No task was created. Continue in an existing task or report progress. Do not retry in a loop.",
    { breaker_reason: reason, current, limit, ...(seconds && { retry_after_seconds: seconds }) });
}

type Store = Pick<OperationalStore, "taskListCreation" | "countLocalRunningTasks" | "listRuns">;
type Outcome = { value: unknown } | { error: unknown };
interface Pending {
  authority: string | undefined;
  controller: AbortController;
  waiters: Set<(result: Outcome) => void>;
}
interface Request {
  caller: string;
  device: string;
  authority?: string;
  key: string | undefined;
  maxDepth: () => number;
  signal: AbortSignal | undefined;
  execute: (signal: AbortSignal | undefined, allocated: (sessionId: string) => void) => Promise<unknown>;
}

function created(outcome: Outcome): boolean {
  return "value" in outcome || outcome.error instanceof SessionHelperError
    && (outcome.error.code === "DELIVERY_UNKNOWN" || outcome.error.code === "CREATED_NOT_DELIVERED");
}

function receipt(outcome: Outcome) {
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

function waitForReceipt(entry: Pending, signal: AbortSignal | undefined) {
  return new Promise<Outcome>((resolve, reject) => {
    const accept = (result: Outcome) => {
      signal?.removeEventListener("abort", cancel);
      resolve(result);
    };
    const cancel = () => {
      entry.waiters.delete(accept);
      if (!entry.waiters.size) entry.controller.abort();
      reject(signal?.reason);
    };
    entry.waiters.add(accept);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

/** One owner store shares the same creation budgets across all helper
 * instances. Only the creation itself consumes a slot, never a waiter. */
export class TaskCreations {
  readonly #pending = new Map<string, Pending>();
  readonly #receipts = new Map<string, { outcome: Outcome; until: number; authority: string | undefined }>();
  readonly #reservations = new Set<{ caller: string; local: boolean; session: string | undefined }>();
  // The host's daily cap also bounds the history, including distinct callers.
  #history: { caller: string; at: number }[] = [];

  constructor(private readonly store: Store, private readonly now = Date.now, private readonly capacity = taskCreationCapacity) {}

  #check({ caller, device, maxDepth }: Request) {
    const depthLimit = maxDepth();
    let task: string | undefined = caller, depth = 0;
    const seen = new Set<string>();
    while (task && depth < depthLimit && !seen.has(task)) {
      seen.add(task);
      const source = this.store.taskListCreation(task);
      if (source?.pairedParent) { ++depth; break; }
      task = source?.parent;
      if (task) ++depth;
    }
    if (depthLimit > 0 && depth >= depthLimit) limited("delegation_depth_limit", depth, depthLimit);
    const pending = [...this.#reservations];
    if (device === "local") {
      let total = this.store.countLocalRunningTasks();
      for (const slot of pending) {
        if (slot.local && (!slot.session || !this.store.listRuns({ sessionId: slot.session,
          states: ["running", "waiting", "retrying"], limit: 1 }).length)) ++total;
      }
      const max = this.capacity();
      if (total >= max) limited("concurrency_limit", total, max);
    }
    const time = this.now();
    this.#history = this.#history.filter(entry => entry.at > time - day);
    for (const [period, duration, perCaller, perHost] of windows) {
      for (const scope of ["caller", "host"] as const) {
        const max = scope === "caller" ? perCaller : perHost;
        const match = (entry: { caller: string }) => scope === "host" || entry.caller === caller;
        const previous = this.#history.filter(entry => entry.at > time - duration && match(entry));
        const count = previous.length + pending.filter(match).length;
        if (count >= max) limited(scope + "_" + period + "_limit", count, max,
          previous.length >= max ? Math.max(1, Math.ceil((previous[0]!.at + duration - time) / 1000)) : 5);
      }
    }
  }

  async #attempt(input: Request, signal: AbortSignal | undefined): Promise<Outcome> {
    const slot = { caller: input.caller, local: input.device === "local", session: undefined as string | undefined };
    let result: Outcome;
    try {
      signal?.throwIfAborted();
      this.#check(input);
      this.#reservations.add(slot);
      result = { value: await input.execute(signal, session => { slot.session = session; }) };
    } catch (error) {
      result = { error: slot.session ? new SessionHelperError("CREATED_NOT_DELIVERED",
        "The task was created. Check its history and queue before sending the first message. Do not create another task.",
        { target_session_id: slot.session }) : error };
    } finally {
      this.#reservations.delete(slot);
    }
    if (created(result)) this.#history.push({ caller: input.caller, at: this.now() });
    return result;
  }

  async run(input: Request): Promise<unknown> {
    if (!input.key) return receipt(await this.#attempt(input, input.signal));
    const key = JSON.stringify([input.caller, input.device, input.key]);
    for (;;) {
      input.signal?.throwIfAborted();
      const now = this.now();
      for (const [id, row] of this.#receipts) if (row.until <= now) this.#receipts.delete(id);
      const cached = this.#receipts.get(key);
      let entry = this.#pending.get(key);
      const original = cached ?? entry;
      if (original && original.authority !== input.authority) {
        throw new SessionHelperError("PERMISSION_DENIED", "Only the original owner can recover this creation receipt.");
      }
      if (cached) {
        this.#receipts.delete(key);
        this.#receipts.set(key, cached);
        return receipt(cached.outcome);
      }
      if (!entry) {
        const fresh: Pending = { authority: input.authority, controller: new AbortController(), waiters: new Set() };
        this.#pending.set(key, fresh);
        entry = fresh;
        void Promise.resolve().then(() => this.#attempt(input, fresh.controller.signal)).then(result => {
          this.#pending.delete(key);
          if (created(result)) {
            this.#receipts.set(key, { outcome: result, until: this.now() + 30 * minute, authority: fresh.authority });
            if (this.#receipts.size > 512) this.#receipts.delete(this.#receipts.keys().next().value!);
          }
          for (const waiter of fresh.waiters) waiter(result);
          fresh.waiters.clear();
        });
      }
      // When all earlier callers cancelled, wait until we know whether the
      // original creation committed before allowing a fresh attempt.
      const result = await waitForReceipt(entry, input.signal);
      if (!entry.controller.signal.aborted || created(result)) return receipt(result);
    }
  }
}

const byOwner = new WeakMap<OperationalStore, TaskCreations>();
export function taskCreations(store: OperationalStore): TaskCreations {
  let state = byOwner.get(store);
  if (!state) { state = new TaskCreations(store); byOwner.set(store, state); }
  return state;
}
