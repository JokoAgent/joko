import type { UsageSnapshot } from "@joko/core";

const COMMAND_GRACE_MS = 3_000;
export const ACP_COMPACT_TIMEOUT_MS = 10 * 60_000;

export interface AcpCompactControl {
  readonly assertCurrent: () => void;
  readonly reading?: Pick<UsageSnapshot, "contextTokens" | "contextWindow">;
}

// This is the engine's own command list. A workspace Skill with the same
// name does not authorize an operation on the native transcript.
export function compactOffered(commands: unknown): boolean | undefined {
  if (!Array.isArray(commands)) return undefined;
  return commands.some(command => command !== null && typeof command === "object"
    && typeof command.name === "string" && command.name.trim().replace(/^\/+/u, "").toLowerCase() === "compact");
}

export class AcpCompactOffer {
  private readonly until = Date.now() + COMMAND_GRACE_MS;
  private readonly waiters = new Set<() => void>();
  constructor(private reported?: boolean) {}

  get available(): boolean { return this.reported === true; }

  update(available: boolean): boolean {
    const changed = this.available !== available;
    this.reported = available;
    for (const resolve of this.waiters) resolve();
    return changed;
  }

  async wait(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const remaining = this.until - Date.now();
    if (this.reported !== undefined || remaining <= 0) return;
    await new Promise<void>(resolve => {
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, remaining);
      this.waiters.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
    signal.throwIfAborted();
  }
}

export function acpContextReading(update: Readonly<Record<string, unknown>>) {
  const used = update["used"], size = update["size"];
  if (typeof used === "number" && Number.isSafeInteger(used) && used >= 0
    && typeof size === "number" && Number.isSafeInteger(size) && size > 0) return { used, size };
  return undefined;
}

export class AcpManualCompaction {
  dispatched = false;
  responded = false;
  timedOut = false;
  reported?: { used: number; size: number };
  readonly before?: number;
  readonly window?: number;

  constructor(usage?: UsageSnapshot, saved?: AcpCompactControl["reading"]) {
    this.before = positive(usage?.contextTokens) ?? positive(saved?.contextTokens);
    this.window = positive(usage?.contextWindow) ?? positive(saved?.contextWindow);
  }

  get after(): number | undefined {
    return this.before !== undefined && this.reported && this.reported.used < this.before ? this.reported.used : undefined;
  }
}

function positive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
