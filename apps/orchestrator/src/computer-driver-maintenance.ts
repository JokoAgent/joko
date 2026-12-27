import type { ComputerIdleUpdateOutcome } from "@joko/tool-computer";

type AttemptResult = Exclude<ComputerIdleUpdateOutcome, { kind: "updated" }> | { readonly kind: "updated" };

export interface ComputerDriverMaintenance {
  stop(): Promise<void>;
}

const MINUTE = 60_000;

/** One non-overlapping timer for the lifetime of the primary Desktop host. */
export function startComputerDriverMaintenance(
  attempt: (signal: AbortSignal, shouldSkip: (version: string) => boolean) => Promise<AttemptResult>,
  random: () => number = Math.random
): ComputerDriverMaintenance {
  const failures = new Map<string, number>();
  const stop = new AbortController();
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule(minutes: number): void {
    if (stop.signal.aborted) return;
    timer = setTimeout(() => {
      timer = undefined;
      running = check();
    }, minutes * MINUTE);
    timer.unref?.();
  }

  async function check(): Promise<void> {
    let result: AttemptResult;
    try {
      result = await attempt(stop.signal, version => (failures.get(version) ?? 0) >= 2);
    } catch {
      result = { kind: "check_failed" };
    }
    if (stop.signal.aborted) return;
    if (result.kind === "busy") return schedule(15);
    if (result.kind === "check_failed") return schedule(60);
    if (result.kind === "install_failed") {
      failures.set(result.version, (failures.get(result.version) ?? 0) + 1);
    }
    schedule(360 + 30 * random());
  }

  schedule(5 + 5 * random());
  return {
    async stop() {
      stop.abort();
      clearTimeout(timer);
      await running;
    }
  };
}
