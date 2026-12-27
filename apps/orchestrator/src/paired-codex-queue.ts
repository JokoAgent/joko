/** Only a fresh catalog on the original authenticated route can release input. */
export type PairedCodexRoute = {
  readonly identity: string;
  readonly targetDeviceId: string;
} & ({ readonly generation?: undefined } | { readonly generation: number; refresh(): Promise<boolean> });

interface Pending {
  readonly queueItemId: string;
  readonly deviceId: string;
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Timers only request another queue inspection. Never retain prompts, activate a
 * Session or spend a dispatch claim while the assigned computer is offline. */
export class PairedCodexQueue {
  readonly #pending = new Map<string, Pending>();
  constructor(private readonly wake: (sessionId: string) => void) {}

  wait(sessionId: string, queueItemId: string, deviceId: string): boolean {
    this.retain(sessionId, queueItemId);
    const pending = this.#pending.get(sessionId) ?? { queueItemId, deviceId, attempts: 0 };
    if (pending.timer) return true;
    if (pending.attempts >= 5) { this.retain(sessionId); return false; }
    const base = Math.min(20_000, 3_000 * 2 ** pending.attempts++);
    const delay = Math.min(20_000, Math.round(base * (0.75 + Math.random() * 0.5)));
    this.#pending.set(sessionId, pending);
    pending.timer = setTimeout(() => this.#resume(sessionId, pending), delay);
    pending.timer.unref();
    return true;
  }
  retain(sessionId: string, queueItemId?: string): void {
    const pending = this.#pending.get(sessionId);
    if (!pending || pending.queueItemId === queueItemId) return;
    clearTimeout(pending.timer);
    this.#pending.delete(sessionId);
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
