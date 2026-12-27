import { setTimeout as delay } from "node:timers/promises";
import type { ObserveSleepDecision } from "./sleep-aware.js";

export const SILENT_STOP_ATTEMPTS = 2;
const SESSION_LIMIT = 6;
const MINIMUM_INTERVAL_MS = 5_000;
const DECISION_DELAY_MS = 1_500;

type Decision = { action: "skip" } | { action: "resume"; attempt: number; total: number; sleepInterrupted?: true }
  | { action: "exhausted"; cause: "budget" | "interval" | "session"; alreadyReported: boolean };
interface SessionBudget {
  remaining: number;
  count: number;
  lastResume?: number;
  warned: boolean;
  observation?: SilentStopObservation;
  pending?: { runId: string; abort: AbortController };
}
export interface SilentStopObservation { readonly runId: string; superseded: boolean; stopped: boolean }

/** Volatile native turn leases. Accepted continuations have their own durable queue receipts. */
export class SessionSilentStop {
  readonly #sessions = new Map<string, SessionBudget>();
  constructor(private readonly enabled: () => boolean, private readonly now = Date.now,
    private readonly wait: (signal: AbortSignal) => Promise<void> = signal => delay(DECISION_DELAY_MS, undefined, { signal }),
    private readonly observeSleepDecision?: ObserveSleepDecision) {}

  userInput(sessionId: string): void {
    const state = this.#sessions.get(sessionId) ?? { remaining: 0, count: 0, warned: false };
    this.cancel(sessionId);
    state.remaining = SILENT_STOP_ATTEMPTS;
    this.#sessions.set(sessionId, state);
  }

  visibleReply(sessionId: string): void {
    const state = this.#sessions.get(sessionId);
    if (state) { state.count = 0; state.warned = false; }
  }

  isPending(sessionId: string, runId: string): boolean { return this.#sessions.get(sessionId)?.pending?.runId === runId; }

  observe(sessionId: string, runId: string): SilentStopObservation | undefined {
    const state = this.#sessions.get(sessionId);
    if (!state) return;
    if (state.observation?.runId === runId) return state.observation;
    this.cancel(sessionId);
    state.observation = { runId, superseded: false, stopped: false };
    return state.observation;
  }

  forget(sessionId: string, observation: SilentStopObservation): void {
    const state = this.#sessions.get(sessionId);
    if (state?.observation === observation) delete state.observation;
  }

  stopObserved(sessionId: string, runId: string, beforeStop?: () => void): boolean {
    const observation = this.#sessions.get(sessionId)?.observation;
    if (observation?.runId !== runId) return false;
    beforeStop?.();
    observation.stopped = true;
    this.cancel(sessionId);
    return true;
  }

  cancel(sessionId: string): void {
    const state = this.#sessions.get(sessionId);
    if (state?.observation) state.observation.superseded = true;
    state?.pending?.abort.abort();
  }

  retireSession(sessionId: string): void {
    this.cancel(sessionId);
    this.#sessions.delete(sessionId);
  }

  dispose(): void {
    for (const state of this.#sessions.values()) state.pending?.abort.abort();
    this.#sessions.clear();
  }

  async decide(sessionId: string, runId: string, current: () => boolean, held?: () => boolean): Promise<Decision> {
    const state = this.#sessions.get(sessionId);
    if (!state || state.pending || !this.enabled() || !current()) return { action: "skip" };
    const pending = new AbortController();
    state.pending = { runId, abort: pending };
    try {
      let interrupted = held?.() === true;
      for (;;) {
        await this.wait(pending.signal);
        if (pending.signal.aborted || !this.enabled() || !current()) return { action: "skip" };
        if (!held?.()) break;
        interrupted = true;
      }
      if (interrupted) {
        return { action: "resume", sleepInterrupted: true, attempt: SILENT_STOP_ATTEMPTS - state.remaining, total: state.count };
      }
      if (state.count >= SESSION_LIMIT) {
        const alreadyReported = state.warned;
        state.warned = true;
        this.observeSleepDecision?.("would-not-count", { sessionId, runId, cause: "session" });
        return { action: "exhausted", cause: "session", alreadyReported };
      }
      const now = this.now();
      if (state.lastResume !== undefined && now - state.lastResume < MINIMUM_INTERVAL_MS) {
        this.observeSleepDecision?.("would-not-count", { sessionId, runId, cause: "interval" });
        return { action: "exhausted", cause: "interval", alreadyReported: false };
      }
      if (state.remaining <= 0) {
        this.observeSleepDecision?.("would-not-count", { sessionId, runId, cause: "budget" });
        return { action: "exhausted", cause: "budget", alreadyReported: false };
      }
      state.remaining -= 1;
      state.count += 1;
      state.lastResume = now;
      const attempt = SILENT_STOP_ATTEMPTS - state.remaining;
      this.observeSleepDecision?.("would-not-count", { sessionId, runId, attempt, total: state.count });
      return { action: "resume", attempt, total: state.count };
    } catch (error) {
      if (!pending.signal.aborted) throw error;
      return { action: "skip" };
    } finally {
      if (state.pending?.abort === pending) delete state.pending;
    }
  }
}
