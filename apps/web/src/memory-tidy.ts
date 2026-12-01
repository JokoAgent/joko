import { OperationState, type GlobalMemoryTidyResult, type GlobalMemoryTidyStatus, type MemoryTidyCadence, type Operation } from "@joko/contracts";

export interface MemoryTidyApi {
  readonly owner: string;
  pending(): Promise<string | undefined>;
  status(signal: AbortSignal): Promise<GlobalMemoryTidyStatus | undefined>;
  set(cadence: MemoryTidyCadence | undefined): Promise<void>;
  run(checkOnly: boolean, signal: AbortSignal): Promise<{ state: "missing" | "running" | "finished"; result?: GlobalMemoryTidyResult }>;
}
export function memoryTidyReceipt(id: string, connection: string, value: Operation) {
  if (value.operationId !== id || value.connectionId !== connection || value.mutation?.payload.case !== "runGlobalMemoryTidy") {
    throw new Error("The node returned a different memory tidy operation.");
  }
  if ([OperationState.FAILED, OperationState.CANCELLED, OperationState.CONFLICT].includes(value.state)) return { state: "failed" as const, error: value.error?.message };
  if (value.state !== OperationState.SUCCEEDED) return { state: "running" as const };
  if (value.result?.payload.case !== "globalMemoryTidy") throw new Error("Memory tidy has no result.");
  return { state: "finished" as const, result: value.result.payload.value };
}
