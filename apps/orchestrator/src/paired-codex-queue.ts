export interface ProviderReconnectProgress {
  readonly attempt: number;
  readonly maximumAttempts: number;
  readonly providerRestarting: boolean;
}

export function providerReconnectLimit(restarting: boolean): number { return restarting ? 6 : 5; }

/** Only a fresh catalog on the original authenticated route can release input. */
export type PairedCodexRoute = {
  readonly identity: string;
  readonly targetDeviceId: string;
  readonly providerRestarting?: boolean;
} & ({ readonly generation?: undefined } | { readonly generation: number; refresh(): Promise<boolean> });

interface Pending {
  readonly queueItemId: string;
  readonly deviceId: string;
  readonly deadline: number;
  attempts: number;
  progress?: ProviderReconnectProgress;
  timer?: ReturnType<typeof setTimeout>;
}

/** Timers only request another queue inspection. Never retain prompts, activate a
 * Session or spend a dispatch claim while the assigned computer is offline. */
export class PairedCodexQueue {
  readonly #pending = new Map<string, Pending>();
  constructor(private readonly wake: (sessionId: string) => void, private readonly changed?: (sessionId: string) => void) {}

  pendingItem(sessionId: string): string | undefined { return this.#pending.get(sessionId)?.queueItemId; }

  progress(sessionId: string, queueItemId: string): ProviderReconnectProgress | undefined {
    const pending = this.#pending.get(sessionId);
    return pending?.queueItemId === queueItemId && Date.now() < pending.deadline ? pending.progress : undefined;
  }

  wait(sessionId: string, queueItemId: string, deviceId: string, providerRestarting = false, admittedAt = Date.now()): boolean {
    this.retain(sessionId, queueItemId);
    const pending = this.#pending.get(sessionId) ?? { queueItemId, deviceId, attempts: 0, deadline: admittedAt + 180_000 };
    const remaining = pending.deadline - Date.now();
    if (pending.deviceId !== deviceId || remaining <= 0) { this.retain(sessionId); return false; }
    if (pending.timer) return true;
    const maximumAttempts = providerReconnectLimit(providerRestarting);
    if (pending.attempts >= maximumAttempts) { this.retain(sessionId); return false; }
    const base = Math.min(20_000, 3_000 * 2 ** pending.attempts++);
    const delay = Math.min(remaining, 20_000, Math.round(base * (0.75 + Math.random() * 0.5)));
    pending.progress = { attempt: pending.attempts, maximumAttempts, providerRestarting };
    this.#pending.set(sessionId, pending);
    pending.timer = setTimeout(() => this.#resume(sessionId, pending), delay);
    pending.timer.unref();
    this.changed?.(sessionId);
    return true;
  }
  retain(sessionId: string, queueItemId?: string): void {
    const pending = this.#pending.get(sessionId);
    if (!pending || pending.queueItemId === queueItemId) return;
    clearTimeout(pending.timer);
    this.#pending.delete(sessionId);
    this.changed?.(sessionId);
  }
  available(deviceId: string): void {
    for (const [id, pending] of this.#pending) if (deviceId === pending.deviceId) this.#resume(id, pending);
  }
  #resume(sessionId: string, pending: Pending): void {
    if (this.#pending.get(sessionId) !== pending || !pending.timer) return;
    clearTimeout(pending.timer);
    delete pending.timer;
    this.wake(sessionId);
  }
  close(): void {
    for (const id of this.#pending.keys()) this.retain(id);
  }
}
