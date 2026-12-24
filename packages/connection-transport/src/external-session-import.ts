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
  relocate(sessionId: string, workingDir: string, signal?: AbortSignal): Promise<{ readonly sessionId: string; readonly targetId: string; readonly workingDir: string }>;
  watch(requestId: string, signal?: AbortSignal): AsyncIterable<ExternalSessionImportJob>;
}

export function createExternalSessionImportClient(
  transport: Transport,
  scopeSignal?: AbortSignal,
  newRequestId: () => string | Promise<string> = () => crypto.randomUUID()
): ExternalSessionImportClient {
  const client = createClient(ExternalSessionImportService, transport);
  const combine = (signal?: AbortSignal) =>
    scopeSignal && signal ? AbortSignal.any([scopeSignal, signal]) : (signal ?? scopeSignal);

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
      const selected = [...new Set(keys)];
      const requestId = await newRequestId();
      combined?.throwIfAborted();
      try {
        const response = await client.startExternalSessionImport({ keys: selected, requestId }, { signal: combined });
        combined?.throwIfAborted();
        if (!response.job) throw new Error("The import service did not return a job receipt.");
        // Older hosts assign their own ID. Only a direct response can establish that binding.
        return response.job;
      } catch (error) {
        combined?.throwIfAborted();
        const code = ConnectError.from(error).code;
        if (![Code.DeadlineExceeded, Code.Unavailable, Code.Unknown, Code.Internal, Code.DataLoss].includes(code)) throw error;
        const result = await client.getExternalSessionImportJob({ requestId }, { signal: combined }).catch(() => undefined);
        combined?.throwIfAborted();
        const original = result?.job;
        if (!original || original.requestId !== requestId || original.items.length !== selected.length
          || original.items.some((item, index) => item.key !== selected[index])) throw error;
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
      return response.job;
    },
    async cancel(requestId, signal) {
      const combined = combine(signal);
      combined?.throwIfAborted();
      const response = await client.cancelExternalSessionImport({ requestId }, { signal: combined });
      combined?.throwIfAborted();
      return {
        cancelled: response.cancelled,
        ...(response.job ? { job: response.job } : {})
      };
    },
    async relocate(sessionId, workingDir, signal) {
      const combined = combine(signal);
      combined?.throwIfAborted();
      const response = await client.relocateExternalImportedSession({ sessionId, workingDir }, { signal: combined });
      combined?.throwIfAborted();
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
        if (update.job) yield update.job;
      }
    }
  };
}
