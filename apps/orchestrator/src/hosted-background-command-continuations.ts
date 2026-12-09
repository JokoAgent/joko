import { createHash } from "node:crypto";

export interface HostedCommandOrigin {
  readonly sessionId: string;
  readonly generation: number;
  readonly runId: string;
  readonly attemptId: string;
  readonly operationId: string;
  assertCurrent(): void;
}

interface Command {
  readonly id: string;
  readonly origin: HostedCommandOrigin;
  readonly wake: boolean;
  running: boolean;
  observed: boolean;
  exitCode?: number | null;
}

interface Batch {
  readonly operationId: string;
  readonly jobs: readonly Command[];
}

/** Project-local receipts. Only this process still owns the commands' output. */
export class HostedBackgroundCommandContinuations {
  readonly #jobs = new Map<string, Command>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #batches = new Map<string, Batch>();

  constructor(private readonly port: {
    enqueue(origin: HostedCommandOrigin, operationId: string, text: string): void;
    cancel(operationId: string): boolean;
  }) {}

  register(id: string, origin: HostedCommandOrigin, wake: boolean) {
    if (!/^shell-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id) || this.#jobs.has(id)) throw new Error("Invalid background command identity.");
    origin.assertCurrent();
    const job: Command = { id, origin, wake, running: true, observed: false };
    this.#jobs.set(id, job);
    const observed = () => {
      job.observed = true;
      this.#withdraw(job);
      if (!job.running) this.#jobs.delete(id);
    };
    return {
      exited: (exitCode: number | null) => {
        if (!job.running) return;
        job.running = false;
        if (!wake || job.observed || !this.#current(job)) { this.#jobs.delete(id); return; }
        job.exitCode = exitCode;
        this.#schedule(job);
      },
      observed,
      close: () => { job.running = false; observed(); }
    };
  }

  active(id: string): HostedCommandOrigin | undefined {
    const job = this.#jobs.get(id);
    return job?.running ? job.origin : undefined;
  }

  valid(operationId: string, sessionId: string): boolean {
    const batch = this.#batches.get(operationId);
    return !!batch?.jobs.length && batch.jobs.every(job => !job.observed && job.origin.sessionId === sessionId && this.#current(job));
  }

  hasActiveActivity(): boolean {
    for (const job of this.#jobs.values()) {
      if (job.running && this.#current(job)) return true;
    }
    if (this.#timers.size === 0) return false;
    const claimed = new Set<string>();
    for (const batch of this.#batches.values()) {
      for (const job of batch.jobs) claimed.add(job.id);
    }
    for (const key of this.#timers.keys()) {
      for (const job of this.#jobs.values()) {
        if (job.origin.operationId === key && !job.running && !job.observed && !claimed.has(job.id)
          && job.exitCode !== undefined && this.#current(job)) {
          return true;
        }
      }
    }
    return false;
  }

  dispose(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    for (const batch of this.#batches.values()) this.port.cancel(batch.operationId);
    this.#timers.clear(); this.#batches.clear(); this.#jobs.clear();
  }

  #current(job: Command): boolean {
    try { job.origin.assertCurrent(); return true; } catch { return false; }
  }

  #schedule(job: Command): void {
    const key = job.origin.operationId;
    if (this.#timers.has(key)) return;
    const timer = setTimeout(() => { this.#timers.delete(key); this.#flush(key); }, 1000);
    timer.unref(); this.#timers.set(key, timer);
  }

  #withdraw(job: Command): void {
    for (const batch of this.#batches.values()) {
      if (!batch.jobs.includes(job)) continue;
      const cancelled = this.port.cancel(batch.operationId);
      this.#batches.delete(batch.operationId);
      for (const other of batch.jobs) {
        if (other !== job && cancelled && !other.observed && this.#current(other)) this.#schedule(other);
        else if (!other.running) this.#jobs.delete(other.id);
      }
    }
  }

  #flush(key: string): void {
    // Merge only still-undispatched receipts from this original Queue operation.
    const claimed = new Set<string>();
    for (const batch of this.#batches.values()) {
      if (batch.jobs[0]?.origin.operationId !== key) continue;
      if (this.port.cancel(batch.operationId)) this.#batches.delete(batch.operationId);
      else for (const job of batch.jobs) claimed.add(job.id);
    }
    const jobs = [...this.#jobs.values()].filter(job => job.origin.operationId === key && !job.running && !job.observed
      && !claimed.has(job.id) && job.exitCode !== undefined && this.#current(job));
    if (!jobs.length) return;
    const operationId = "hosted-command-" + createHash("sha256").update(JSON.stringify([key, jobs.map(job => job.id).sort()])).digest("hex");
    const text = jobs.map(job => "Background command " + job.id + " exited (" + (job.exitCode ?? "unknown") + ").").join("\n")
      + "\nCall BashOutput for the listed bash_id values to read the remaining output and continue the task.";
    this.#batches.set(operationId, { operationId, jobs });
    try { this.port.enqueue(jobs[0]!.origin, operationId, text); }
    catch { this.#batches.delete(operationId); for (const job of jobs) this.#jobs.delete(job.id); }
  }
}
