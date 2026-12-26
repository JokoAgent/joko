import { create, equals } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { OperationMutationSchema, OperationState, type Operation, type OperationMutation, type ScheduleRunViewJournal,
  type ScheduleRunViewReceipt } from "@joko/contracts";

const viewsPerBatch = 8;

interface ScheduleRunViewReplay {
  journal: ScheduleRunViewJournal;
  connectionId: string;
  current(): boolean;
  read(operationId: string): Promise<Operation | undefined>;
  submit(operationId: string, mutation: OperationMutation): Promise<Operation | undefined>;
}

export async function replayScheduleRunViews(input: ScheduleRunViewReplay): Promise<boolean> {
  let changed = false, revoked = false;
  const current = () => !revoked && input.current();
  const resolve = async (row: ScheduleRunViewReceipt): Promise<boolean> => {
    if (!current()) return false;
    const mutation = create(OperationMutationSchema, { payload: { case: "markScheduleRunRead",
      value: { scheduleId: row.scheduleId, triggerId: row.triggerId, dismissFailure: false } } });
    let receipt: Operation | undefined;
    try { receipt = await input.read(row.operationId); }
    catch (error) {
      const code = ConnectError.from(error).code;
      if (code === Code.Unauthenticated) revoked = true;
      if (code !== Code.NotFound) return false;
    }
    if (!current()) return false;
    if (receipt === undefined) {
      try { receipt = await input.submit(row.operationId, mutation); }
      catch (error) {
        const code = ConnectError.from(error).code;
        if (code === Code.Unauthenticated) revoked = true;
        return [Code.NotFound, Code.InvalidArgument, Code.PermissionDenied].includes(code);
      }
    }
    if (!receipt || receipt.operationId !== row.operationId || receipt.connectionId !== input.connectionId
      || receipt.sharedTaskAuthor || !receipt.mutation || !equals(OperationMutationSchema, receipt.mutation, mutation)) return false;
    return receipt.state === OperationState.SUCCEEDED && receipt.result?.payload.case === "acknowledgement"
      && receipt.result.payload.value.accepted
      || [OperationState.CANCELLED, OperationState.CONFLICT, OperationState.FAILED].includes(receipt.state);
  };

  if (!current()) return false;
  const rows = await input.journal.list();
  for (let start = 0; start < rows.length && current(); start += viewsPerBatch) {
    // Each run has its own durable operation. A missing response leaves just
    // that operation pending. Never promote this to a schedule-wide mark.
    const batch = rows.slice(start, start + viewsPerBatch);
    const results = await Promise.allSettled(batch.map(resolve));
    if (!current()) break;
    const settled = batch.filter((_, index) => {
      const result = results[index]!;
      return result.status === "fulfilled" && result.value;
    });
    if (await input.journal.removeSettled(settled, current)) changed = true;
  }
  return changed;
}
