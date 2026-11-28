import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { ServerAccessService, type GetServerAccessSettingsResponse, type SaveServerAccessEntryRequest, type ChangeServerAccessEntryRequest } from '@joko/contracts';

export interface ServerAccessClient {
  readonly pendingRequestId?: string | undefined;
  /** A retired reader leaves the receipt available to the next settings view. */
  read(requestId?: string, acceptsReceipt?: () => boolean): Promise<GetServerAccessSettingsResponse>;
  save(input: ServerAccessSave): Promise<void>;
  change(input: ServerAccessChange): Promise<void>;
}
// Only original public request IDs survive a settings remount/reconnection.
// The owner key contains the verified server and Connection, never a locator.
const pending = new Map<string, Set<string>>();
function forgetRequest(owner: string, id: string): void {
  const ids = pending.get(owner);
  if (ids?.delete(id) && ids.size === 0) pending.delete(owner);
}
export function serverAccessClient(client: Client<typeof ServerAccessService>, assertCurrent: () => void, owner: string): ServerAccessClient {
  const latestRequest = () => Array.from(pending.get(owner) ?? []).at(-1);
  const mutate = async (input: { requestId?: string; action?: string }, call: () => Promise<unknown>) => {
    assertCurrent();
    if (!input.requestId || pending.has(owner) && !['stop', 'reconcile', 'resource_status'].includes(input.action ?? '')) throw new Error('query_original_operation');
    const ids = pending.get(owner) ?? new Set<string>();
    ids.add(input.requestId);
    pending.set(owner, ids);
    try { await call(); assertCurrent(); }
    catch (error) {
      if (error instanceof ConnectError && [Code.InvalidArgument, Code.PermissionDenied, Code.Unauthenticated, Code.Aborted, Code.AlreadyExists, Code.FailedPrecondition, Code.NotFound, Code.ResourceExhausted].includes(error.code)) forgetRequest(owner, input.requestId);
      throw error;
    }
  };
  return {
    get pendingRequestId() { return latestRequest(); },
    async read(requestId, acceptsReceipt) {
      assertCurrent();
      const original = requestId || latestRequest() || '';
      const result = await client.getServerAccessSettings({ requestId: original }); assertCurrent();
      if (original && ['completed', 'failed', 'missing', 'outcome_unknown'].includes(result.operationState) && acceptsReceipt?.() !== false) {
        forgetRequest(owner, original);
      }
      return result;
    },
    save: input => mutate(input, () => client.saveServerAccessEntry(input)),
    change: input => mutate(input, () => client.changeServerAccessEntry(input))
  };
}

/** A lost mutation reply can still have a durable receipt on the original server. */
export async function submitServerAccessRequest(submit: () => Promise<void>, refresh: () => Promise<GetServerAccessSettingsResponse | undefined>): Promise<void> {
  try { await submit(); }
  catch (failure) {
    const receipt = await refresh();
    if (receipt && !receipt.operationIssue && !['completed', 'pending', 'outcome_unknown'].includes(receipt.operationState)) throw failure;
    return;
  }
  await refresh();
}
export type ServerAccessSave = Omit<SaveServerAccessEntryRequest, '$typeName'>;
export type ServerAccessChange = Omit<ChangeServerAccessEntryRequest, '$typeName'>;
