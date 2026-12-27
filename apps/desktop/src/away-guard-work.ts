const SCHEDULE_LEAD_MS = 3 * 60_000;
const WORK_READ_TIMEOUT_MS = 5_000;

export interface AwayWorkOptions {
  readonly currentWork?: () => {
    readonly owner: object;
    readonly read: (signal: AbortSignal) => Promise<{ runningTasks: number; nextScheduledRunAt?: number }>;
  } | undefined;
}

export function createAwayWorkReader(options: AwayWorkOptions) {
  // Never wait on the host before covering an idle desktop. Samples belong to
  // one managed runtime and are useful only while automatic protection is on.
  let workOwner: object | undefined;
  let pendingWork: AbortController | undefined;
  let sample: { runningTasks: number; nextScheduledRunAt?: number; started: number } | undefined;
  const resetWork = () => {
    workOwner = undefined;
    sample = undefined;
    pendingWork?.abort();
    pendingWork = undefined;
  };
  const needsDisplay = (): boolean => {
    const source = options.currentWork?.();
    if (source?.owner !== workOwner) resetWork();
    if (!source) return false;
    const now = Date.now();
    if (!pendingWork) {
      workOwner = source.owner;
      const request = pendingWork = new AbortController();
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(WORK_READ_TIMEOUT_MS)]);
      void source.read(signal).then(work => {
        if (request !== pendingWork || signal.aborted || source.owner !== options.currentWork?.()?.owner) return;
        sample = { ...work, started: now };
      }).catch(() => {
        if (request === pendingWork) sample = undefined;
      }).finally(() => {
        if (request === pendingWork) pendingWork = undefined;
      });
    }
    return !!sample && sample.started <= now && now - sample.started < WORK_READ_TIMEOUT_MS
      && (sample.runningTasks > 0 || (sample.nextScheduledRunAt !== undefined && sample.nextScheduledRunAt - now <= SCHEDULE_LEAD_MS));
  };

  return { needsDisplay, resetWork };
}
