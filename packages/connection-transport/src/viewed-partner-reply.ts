import { Code, ConnectError } from "@connectrpc/connect";
import type { ViewedPartnerReply, ViewedPartnerReplyJournal } from "@joko/contracts";

export async function replayViewedPartnerReplies(input: {
  journal: ViewedPartnerReplyJournal;
  current(): boolean;
  acknowledge(row: ViewedPartnerReply): Promise<{ partnerId: string; readThroughCursor: bigint }>;
}): Promise<void> {
  for (const row of await input.journal.list()) {
    if (!input.current()) return;
    try {
      const state = await input.acknowledge(row);
      if (!input.current()) return;
      if (state.partnerId === row.partnerId && state.readThroughCursor >= BigInt(row.throughCursor)) {
        await input.journal.remove(row);
      }
    } catch (error) {
      if (!input.current()) return;
      const code = ConnectError.from(error).code;
      if ([Code.NotFound, Code.InvalidArgument, Code.FailedPrecondition, Code.PermissionDenied].includes(code)) {
        await input.journal.remove(row);
      } else {
        return;
      }
    }
  }
}
