import { create, equals } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { OperationMutationSchema, OperationState, type Operation, type OperationMutation, type ScheduleRunViewJournal } from "@joko/contracts";

export async function replayScheduleRunViews(input: {
  journal: ScheduleRunViewJournal;
  connectionId: string;
  current(): boolean;
  read(operationId: string): Promise<Operation | undefined>;
  submit(operationId: string, mutation: OperationMutation): Promise<Operation | undefined>;
}): Promise<boolean> {
  let changed = false;
  for (const row of await input.journal.list()) {
    if (!input.current()) break;
    const mutation = create(OperationMutationSchema, { payload: { case: "markScheduleRunRead",
      value: { scheduleId: row.scheduleId, triggerId: row.triggerId, dismissFailure: false } } });
    let receipt: Operation | undefined;
    try { receipt = await input.read(row.operationId); }
    catch (error) {
      if (ConnectError.from(error).code !== Code.NotFound) continue;
    }
    if (!input.current()) break;
    if (receipt === undefined) {
      try { receipt = await input.submit(row.operationId, mutation); }
      catch (error) {
        if (input.current() && [Code.NotFound, Code.InvalidArgument, Code.PermissionDenied].includes(ConnectError.from(error).code)) {
          await input.journal.remove(row); changed = true;
        }
        continue;
      }
    }
    if (!input.current()) break;
    if (!receipt || receipt.operationId !== row.operationId || receipt.connectionId !== input.connectionId
      || !receipt.mutation || !equals(OperationMutationSchema, receipt.mutation, mutation)) continue;
    const accepted = receipt.state === OperationState.SUCCEEDED && receipt.result?.payload.case === "acknowledgement"
      && receipt.result.payload.value.accepted;
    if (accepted || [OperationState.CANCELLED, OperationState.CONFLICT, OperationState.FAILED].includes(receipt.state)) {
      await input.journal.remove(row); changed = true;
    }
  }
  return changed;
}
