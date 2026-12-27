import { Code, ConnectError } from "@connectrpc/connect";

export const PROVIDER_SHARE_AUTHORITY_GRACE_MS = 120_000;

export interface ProviderShareClock {
  readonly wall: () => number;
  readonly mono: () => number;
  readonly suspendedMs?: () => number;
}

export interface ProviderShareConfirmedAt {
  readonly wall: number;
  readonly mono: number;
  readonly suspendedMs?: number;
}

function elapsedTime(start: ProviderShareConfirmedAt, end: ProviderShareConfirmedAt): number {
  const mono = end.mono - start.mono;
  const suspended = end.suspendedMs !== undefined && start.suspendedMs !== undefined
    ? Math.max(0, Math.min(mono, end.suspendedMs - start.suspendedMs)) : 0;
  return Math.max(0, end.wall - start.wall - suspended, mono - suspended);
}

const DEFAULT_CLOCK: ProviderShareClock = {
  wall: () => Date.now(),
  mono: () => performance.now(),
};

const TRANSIENT_CONNECT_CODES = new Set<Code>([
  Code.Unavailable,
  Code.DeadlineExceeded,
  Code.ResourceExhausted,
  Code.Internal,
  Code.Aborted,
  Code.Canceled,
  Code.Unknown,
]);

const TRANSIENT_NETWORK_CODES = new Set<string>([
  "NETWORK_ERROR",
  "RATE_LIMITED",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function isTransientProviderShareRefreshError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 4) return false;
  if (error instanceof ConnectError) {
    if (TRANSIENT_CONNECT_CODES.has(error.code)) return true;
    return false;
  }
  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    httpStatus?: unknown;
    code?: unknown;
    name?: unknown;
    cause?: unknown;
  };
  const status = typeof record.statusCode === "number"
    ? record.statusCode
    : typeof record.status === "number"
      ? record.status
      : typeof record.httpStatus === "number"
        ? record.httpStatus
        : undefined;
  if (status === 401 || status === 403) return false;
  if (status === 0 || status === 408 || status === 429 || (status !== undefined && status >= 500 && status < 600)) {
    return true;
  }
  if (error instanceof TypeError) return true;
  if (record.name === "TimeoutError" || record.name === "AbortError") return true;
  if (typeof record.code === "string" && TRANSIENT_NETWORK_CODES.has(record.code)) return true;
  if (record.cause !== undefined && record.cause !== error) {
    return isTransientProviderShareRefreshError(record.cause, depth + 1);
  }
  return false;
}

/**
 * Tracks bounded authority grace windows for online-confirmed received provider
 * shares using both wall-clock and monotonic time.
 *
 * - Use the larger of wall and monotonic elapsed time. Only actual power
 *   suspension on the trusted local Mac stops both clocks for these shares.
 * - Expired entries are latched to `0` so a subsequent clock rollback never
 *   revives an expired share without a fresh online confirmation.
 * - Slow confirmation requests deduct their own duration once via `confirmedAt`
 *   captured at request start; subsequent slow transient failures measure from
 *   the last confirmation timestamp without double-deducting.
 */
export class ProviderShareAuthorityContinuity {
  readonly #budgets = new Map<string, number>();
  readonly #onExpired: () => void;
  readonly #clock: ProviderShareClock;
  readonly #graceMs: number;
  #start: ProviderShareConfirmedAt | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    onExpired: () => void,
    clock: ProviderShareClock = DEFAULT_CLOCK,
    graceMs: number = PROVIDER_SHARE_AUTHORITY_GRACE_MS,
  ) {
    this.#onExpired = onExpired;
    this.#clock = clock;
    this.#graceMs = Math.max(0, graceMs);
  }

  now(): ProviderShareConfirmedAt {
    const suspendedMs = this.#clock.suspendedMs?.();
    return { wall: this.#clock.wall(), mono: this.#clock.mono(),
      ...(suspendedMs !== undefined && Number.isFinite(suspendedMs) && suspendedMs >= 0 ? { suspendedMs } : {}) };
  }

  confirm(id: string, confirmedAt: ProviderShareConfirmedAt): number {
    const now = this.now(), elapsed = this.#latchExpired(now);
    for (const [key, budget] of this.#budgets) {
      this.#budgets.set(key, Math.max(0, budget - elapsed));
    }
    this.#start = now;
    const requestElapsed = elapsedTime(confirmedAt, now);
    const remaining = Math.max(0, this.#graceMs - requestElapsed);
    this.#budgets.set(id, remaining);
    this.#schedule();
    return remaining;
  }

  remainingMs(id: string): number {
    const elapsed = this.#latchExpired();
    const budget = this.#budgets.get(id);
    if (budget === undefined || budget <= 0) return 0;
    return Math.max(0, budget - elapsed);
  }

  expiredIds(): ReadonlySet<string> {
    const elapsed = this.#latchExpired();
    return new Set(
      [...this.#budgets]
        .filter(([, budget]) => budget <= elapsed)
        .map(([id]) => id),
    );
  }

  clear(id: string): void {
    if (this.#budgets.delete(id)) this.#schedule();
  }

  stop(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  #latchExpired(now = this.now()): number {
    const elapsed = this.#start === undefined ? 0 : elapsedTime(this.#start, now);
    for (const [id, budget] of this.#budgets) {
      if (budget > 0 && budget <= elapsed) this.#budgets.set(id, 0);
    }
    return elapsed;
  }

  #nextExpiry(): number | undefined {
    const elapsed = this.#latchExpired();
    const remaining = [...this.#budgets.values()]
      .map(budget => budget - elapsed)
      .filter(value => value > 0);
    return remaining.length > 0 ? Math.min(...remaining) : undefined;
  }

  #schedule(): void {
    this.stop();
    const next = this.#nextExpiry();
    if (next === undefined) return;
    let withdrawn = this.expiredIds();
    const expire = (): void => {
      this.#timer = undefined;
      const expired = this.expiredIds();
      if ([...expired].some(id => !withdrawn.has(id))) {
        withdrawn = expired;
        this.#onExpired();
      }
      const remaining = this.#nextExpiry();
      if (remaining !== undefined) {
        this.#timer = setTimeout(expire, Math.min(1_000, Math.max(1, Math.ceil(remaining))));
        this.#timer.unref?.();
      }
    };
    this.#timer = setTimeout(expire, Math.min(1_000, Math.max(1, Math.ceil(next))));
    this.#timer.unref?.();
  }
}
