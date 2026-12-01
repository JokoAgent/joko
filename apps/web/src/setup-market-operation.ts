import { equals } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { OperationMutationSchema, OperationState, type Operation, type OperationMutation } from "@joko/contracts";

export interface SetupMarketReceipt {
  readonly operationId: string;
  readonly state: "pending" | "missing" | "failed" | "configured" | "installed";
  readonly resourceRevision?: bigint;
}

export interface SetupMarketOperations<T> {
  pending(): Promise<readonly T[]>;
  check(original: T, signal: AbortSignal): Promise<SetupMarketReceipt>;
  retry(original: T, signal: AbortSignal): Promise<SetupMarketReceipt>;
  submit(original: T, signal: AbortSignal): Promise<SetupMarketReceipt>;
}

export interface SetupMarketJournal<T> {
  connectionId: string;
  current(): void;
  pending(): Promise<readonly T[]>;
  claim(original: T): Promise<void>;
  finish(original: T): Promise<void>;
  read(id: string, signal: AbortSignal): Promise<Operation | undefined>;
  submit(original: T, signal: AbortSignal): Promise<Operation>;
}

/** Once a submission may have reached the service, use the saved body and the original receiver only. */
export function createSetupMarketOperations<T extends { operationId: string }>(journal: SetupMarketJournal<T>,
  mutation: (original: T) => OperationMutation, confirmed: (original: T, operation: Operation) => SetupMarketReceipt,
  expired?: (original: T) => boolean): SetupMarketOperations<T> {
  const current = (signal: AbortSignal) => { signal.throwIfAborted(); journal.current(); };
  async function settle(original: T, operation: Operation | undefined) {
    if (!operation || operation.operationId !== original.operationId || operation.connectionId !== journal.connectionId
      || !operation.mutation || !equals(OperationMutationSchema, operation.mutation, mutation(original))) {
      throw new Error("The receipt does not match the reviewed operation.");
    }
    const operationId = operation.operationId;
    if ([OperationState.CONFLICT, OperationState.CANCELLED, OperationState.FAILED].includes(operation.state)) {
      await journal.finish(original); return { state: "failed" as const, operationId };
    }
    if (operation.state !== OperationState.SUCCEEDED) return { state: "pending" as const, operationId };
    const receipt = confirmed(original, operation);
    await journal.finish(original); return receipt;
  }
  async function read(original: T, signal: AbortSignal): Promise<SetupMarketReceipt> {
    let response: Operation | undefined;
    try { response = await journal.read(original.operationId, signal); }
    catch (error) {
      current(signal);
      if (ConnectError.from(error).code !== Code.NotFound) throw error;
      return { state: "missing", operationId: original.operationId };
    }
    current(signal); return settle(original, response);
  }
  async function send(original: T, signal: AbortSignal) {
    let response: Operation;
    try { response = await journal.submit(original, signal); }
    catch { current(signal); return read(original, signal); }
    current(signal); return settle(original, response);
  }
  async function savedRecord(original: T, signal: AbortSignal) {
    current(signal);
    const saved = (await journal.pending()).find(row => row.operationId === original.operationId);
    current(signal);
    if (!saved) throw new Error("The original operation is no longer pending.");
    return saved;
  }
  return {
    async pending() { journal.current(); const rows = await journal.pending(); journal.current(); return rows; },
    async check(original, signal) { return read(await savedRecord(original, signal), signal); },
    async retry(original, signal) {
      const saved = await savedRecord(original, signal), receipt = await read(saved, signal);
      current(signal);
      if (receipt.state !== "missing") return receipt;
      if (expired?.(saved)) {
        await journal.finish(saved);
        throw new Error("The original review expired. Preview this item again.");
      }
      return send(saved, signal);
    },
    async submit(original, signal) {
      current(signal); await journal.claim(original);
      try { current(signal); } catch (error) { await journal.finish(original); throw error; }
      return send(original, signal);
    }
  };
}
