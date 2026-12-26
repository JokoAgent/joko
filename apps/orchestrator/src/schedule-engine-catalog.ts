import type { ScheduleRecord } from "@joko/store";

export interface ScheduledEngineRoute {
  readonly backendId: string;
  readonly providerId?: string;
  readonly modelId?: string;
}

export type CheckScheduledEngine = (route: ScheduledEngineRoute, signal: AbortSignal) =>
  Promise<() => void> | undefined;

/** Locally witnessed expiry, before handing any read to the Device transport. */
export class UnsentScheduleCatalogTimeout extends Error {
  constructor(readonly assertCurrent: () => void) {
    super("The scheduled engine catalog read expired before dispatch.");
  }
}

/** A check must start after its own gate. Serialize catalog reads on the same
 * captured Device route, never reuse a read that predates the occurrence. */
export class ScheduleCatalogReads {
  readonly #tails = new WeakMap<object, Promise<void>>();

  async read<T>(route: object, signal: AbortSignal, assertCurrent: () => void,
    lookup: (signal: AbortSignal) => Promise<T>, deadline = AbortSignal.timeout(15_000)): Promise<T> {
    const active = AbortSignal.any([signal, deadline]);
    const prior = this.#tails.get(route);
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const tail = prior ? prior.then(() => done) : done;
    this.#tails.set(route, tail);
    void tail.then(() => { if (this.#tails.get(route) === tail) this.#tails.delete(route); });
    try {
      if (prior && !active.aborted) {
        let resume!: () => void;
        const stopped = new Promise<void>(resolve => { resume = resolve; });
        active.addEventListener("abort", resume, { once: true });
        try { await Promise.race([prior, stopped]); }
        finally { active.removeEventListener("abort", resume); }
      }
      signal.throwIfAborted();
      assertCurrent();
      if (deadline.aborted) throw new UnsentScheduleCatalogTimeout(assertCurrent);
      const catalog = await lookup(active);
      active.throwIfAborted();
      assertCurrent();
      return catalog;
    } finally { release(); }
  }
}

/** The next automatic check and the failed receipt are committed together.
 * A delayed tick cannot suppress a notice on the strength of a stale due time. */
export function canRecheckUnsentCatalog(schedule: ScheduleRecord, sessionId: string, nextRunAt: number | undefined,
  expireAt: number | undefined, now: number): boolean {
  const interval = Number(schedule.expression);
  if (!schedule.enabled || schedule.kind !== "interval" || schedule.sessionMode !== "bound"
    || schedule.sessionId !== sessionId || !Number.isSafeInteger(interval) || interval <= 0 || interval > 300_000
    || nextRunAt === undefined || !Number.isSafeInteger(nextRunAt) || nextRunAt <= now) return false;
  const horizon = now + 2 * interval;
  return nextRunAt <= horizon && (expireAt === undefined || expireAt > Math.max(horizon, schedule.nextRunAt ?? 0));
}
