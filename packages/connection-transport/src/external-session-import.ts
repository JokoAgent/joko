import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import {
  ExternalSessionImportService,
  type ExternalSessionImportJob,
  type ScanExternalSessionsResponse
} from "@joko/contracts";

export interface ExternalSessionImportClient {
  scan(request?: {
    readonly includeHidden?: boolean;
    readonly force?: boolean;
    readonly source?: string;
    readonly projectDir?: string;
    readonly query?: string;
  }, signal?: AbortSignal): Promise<ScanExternalSessionsResponse>;
  start(keys: readonly string[], signal?: AbortSignal): Promise<ExternalSessionImportJob>;
  getJob(requestId?: string, signal?: AbortSignal): Promise<ExternalSessionImportJob | undefined>;
  cancel(requestId: string, signal?: AbortSignal): Promise<{ readonly cancelled: boolean; readonly job?: ExternalSessionImportJob }>;
  relocate(sessionId: string, workingDir: string, trustNewProject: boolean, signal?: AbortSignal): Promise<{ readonly sessionId: string; readonly targetId: string; readonly workingDir: string }>;
  watch(requestId: string, signal?: AbortSignal): AsyncIterable<ExternalSessionImportJob>;
}

/** A stream, an idle poll and a stop receipt can all finish the same batch. */
export function followExternalSessionImport(
  client: ExternalSessionImportClient,
  requestId: string,
  signal: AbortSignal,
  publish: (job: ExternalSessionImportJob) => void,
  stopFailed: () => void
): () => Promise<void> {
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  const active = lifetime.signal;
  let lastUpdateAt = Date.now();
  let received = 0;
  let polling = false;
  let cancelling = false;

  function accept(next: ExternalSessionImportJob | undefined) {
    if (!next || next.requestId !== requestId || active.aborted) return;
    received++;
    lastUpdateAt = Date.now();
    if (next.status !== "running") stop();
    publish(next);
  }

  async function poll() {
    if (polling || active.aborted) return;
    polling = true;
    const before = received;
    try {
      const next = await client.getJob(requestId, active);
      if (before === received || next?.status !== "running") accept(next);
    } catch {
      // Reconnect the original stream after a transient read failure.
    } finally { polling = false; }
  }

  const pause = (delay: number) => new Promise<void>(resolve => {
    const finish = () => { clearTimeout(timer); active.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, delay);
    active.addEventListener("abort", finish, { once: true });
  });
  const safetyPoll = setInterval(() => {
    if (Date.now() - lastUpdateAt >= 1_500) void poll();
  }, 1_500);
  active.addEventListener("abort", () => {
    clearInterval(safetyPoll);
    signal.removeEventListener("abort", stop);
  }, { once: true });
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  void (async () => {
    let delay = 400;
    while (!active.aborted) {
      try {
        for await (const next of client.watch(requestId, active)) {
          if (active.aborted) return;
          if (next.requestId !== requestId) break;
          delay = 400;
          accept(next);
          if (active.aborted) return;
        }
      } catch {
        // The exact receipt is still readable when the stream disconnects.
      }
      await poll();
      if (active.aborted) return;
      await pause(delay);
      delay = Math.min(delay * 2, 1_500);
    }
  })();

  return async () => {
    if (cancelling || active.aborted) return;
    cancelling = true;
    try {
      const reply = await client.cancel(requestId);
      if (reply.job?.status !== "running") accept(reply.job);
      if (!active.aborted && !reply.cancelled) stopFailed();
    } catch {
      await poll();
      if (!active.aborted) stopFailed();
    } finally { cancelling = false; }
  };
}

export function createExternalSessionImportClient(
  transport: Transport,
  scopeSignal?: AbortSignal,
  newRequestId: () => string | Promise<string> = () => crypto.randomUUID()
): ExternalSessionImportClient {
  const client = createClient(ExternalSessionImportService, transport);
  const combine = (signal?: AbortSignal) =>
    scopeSignal && signal ? AbortSignal.any([scopeSignal, signal]) : (signal ?? scopeSignal);

  const verifyJob = (job: ExternalSessionImportJob | undefined, requestId: string | undefined) => {
    if (job && (!job.requestId || (requestId !== undefined && job.requestId !== requestId))) {
      throw new ConnectError("The import receipt belongs to a different batch.", Code.DataLoss);
    }
    return job;
  };

  return {
    async scan(request = {}, signal) {
      const combined = combine(signal);
      combined?.throwIfAborted();
      const response = await client.scanExternalSessions({
        includeHidden: request.includeHidden === true,
        force: request.force === true,
        ...(request.source === undefined ? {} : { source: request.source }),
        ...(request.projectDir === undefined ? {} : { projectDir: request.projectDir }),
        ...(request.query === undefined ? {} : { query: request.query })
      }, { signal: combined });
      combined?.throwIfAborted();
      return response;
    },
    async start(keys, signal) {
      const combined = combine(signal);
      combined?.throwIfAborted();
      const selected = [...new Set(keys.map(key => key.trim()))];
      const requestId = await newRequestId();
      combined?.throwIfAborted();
      const matches = (job: ExternalSessionImportJob | undefined): job is ExternalSessionImportJob =>
        job?.requestId === requestId && job.items.length === selected.length
          && job.items.every((item, index) => item.key === selected[index]);
      try {
        const response = await client.startExternalSessionImport({ keys: selected, requestId }, { signal: combined });
        combined?.throwIfAborted();
        if (!matches(response.job)) throw new ConnectError("The batch receipt does not match the selected histories.", Code.DataLoss);
        return response.job;
      } catch (error) {
        combined?.throwIfAborted();
        const code = ConnectError.from(error).code;
        if (![Code.DeadlineExceeded, Code.Unavailable, Code.Unknown, Code.Internal, Code.DataLoss].includes(code)) throw error;
        const result = await client.getExternalSessionImportJob({ requestId }, { signal: combined }).catch(() => undefined);
        combined?.throwIfAborted();
        const original = result?.job;
        if (!matches(original)) throw error;
        return original;
      }
    },
    async getJob(requestId, signal) {
      const combined = combine(signal);
      combined?.throwIfAborted();
      const response = await client.getExternalSessionImportJob(
        requestId ? { requestId } : {},
        { signal: combined }
      );
      combined?.throwIfAborted();
      return verifyJob(response.job, requestId);
    },
    async cancel(requestId, signal) {
      const combined = combine(signal);
      combined?.throwIfAborted();
      const response = await client.cancelExternalSessionImport({ requestId }, { signal: combined });
      combined?.throwIfAborted();
      verifyJob(response.job, requestId);
      return {
        cancelled: response.cancelled,
        ...(response.job ? { job: response.job } : {})
      };
    },
    async relocate(sessionId, workingDir, trustNewProject, signal) {
      const combined = combine(signal);
      combined?.throwIfAborted();
      const requestId = await newRequestId();
      combined?.throwIfAborted();
      const response = await client.relocateExternalImportedSession({ sessionId, workingDir, trustNewProject, requestId }, { signal: combined });
      combined?.throwIfAborted();
      if (response.requestId !== requestId || response.sessionId !== sessionId || !response.targetId || !response.workingDir) {
        throw new ConnectError("The folder update did not identify the original imported task.", Code.DataLoss);
      }
      return {
        sessionId: response.sessionId,
        targetId: response.targetId,
        workingDir: response.workingDir
      };
    },
    async *watch(requestId, signal) {
      const combined = combine(signal);
      combined?.throwIfAborted();
      for await (const update of client.watchExternalSessionImport({ requestId }, { signal: combined })) {
        combined?.throwIfAborted();
        const job = verifyJob(update.job, requestId);
        if (job) yield job;
      }
    }
  };
}
