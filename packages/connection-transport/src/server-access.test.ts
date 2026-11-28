import { randomUUID } from 'node:crypto';
import { createClient, createRouterTransport, ConnectError, Code } from '@connectrpc/connect';
import { ServerAccessService } from '@joko/contracts';
import { expect, it, vi } from 'vitest';
import { serverAccessClient } from './server-access.js';

it('queries the same accepted request after response loss and remount without resubmitting credentials', async () => {
  const requestId = randomUUID(), owner = `node:${randomUUID()}`;
  const save = vi.fn(() => { throw new ConnectError('response lost', Code.Unavailable); });
  const read = vi.fn((request: { requestId: string }) => ({ serverId: 'node', operationState: request.requestId === requestId ? 'completed' : '' }));
  const rpc = createClient(ServerAccessService, createRouterTransport(router => router.service(ServerAccessService, { saveServerAccessEntry: save, getServerAccessSettings: read })));
  const api = serverAccessClient(rpc, () => {}, owner), input = { requestId, entryId: 'entry', expectedRevision: '', name: 'Entry', provider: 'iroh', mode: 'relay', fields: { servicesApiSecret: 'never-persist-this' } };
  await expect(api.save(input)).rejects.toThrow('response lost');
  await expect(api.save({ ...input, requestId: randomUUID() })).rejects.toThrow('query_original_operation');
  const reopened = serverAccessClient(rpc, () => {}, owner);
  expect((await reopened.read()).operationState).toBe('completed');
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ requestId }), expect.anything());
  expect(save).toHaveBeenCalledOnce();
  await serverAccessClient(rpc, () => {}, `other:${randomUUID()}`).read();
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: '' }), expect.anything());
});

it('fences both dispatch and a late read against the verified connection owner', async () => {
  let current = true;
  const rpc = createClient(ServerAccessService, createRouterTransport(router => router.service(ServerAccessService, {
    getServerAccessSettings: async () => { current = false; return { serverId: 'old-node' }; }
  })));
  const assertCurrent = () => { if (!current) throw new Error('owner_changed'); };
  const api = serverAccessClient(rpc, assertCurrent, randomUUID());
  await expect(api.read()).rejects.toThrow('owner_changed');
  await expect(api.change({ requestId: randomUUID(), entryId: 'entry', expectedRevision: '1', action: 'start', confirmDisconnection: false, confirmResourceId: '' })).rejects.toThrow('owner_changed');
});

it('keeps the original ID when its settings view unmounts during receipt lookup', async () => {
  const owner = randomUUID(), requestId = randomUUID();
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const read = vi.fn(async () => { entered(); await held; return { operationState: 'completed' }; });
  const save = vi.fn(() => ({}));
  const rpc = createClient(ServerAccessService, createRouterTransport(router => router.service(ServerAccessService, {
    saveServerAccessEntry: save, getServerAccessSettings: read
  })));
  const client = () => serverAccessClient(rpc, () => {}, owner);
  const first = client();
  await first.save({ requestId, entryId: 'entry', expectedRevision: '', name: 'Relay', provider: 'iroh', mode: 'relay', fields: {} });
  let mounted = true;
  const oldRead = first.read(requestId, () => mounted);
  await reading;
  mounted = false; release(); await oldRead;
  const reopened = client();
  expect(reopened.pendingRequestId).toBe(requestId);
  expect((await reopened.read()).operationState).toBe('completed');
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ requestId }), expect.anything());
  expect(client().pendingRequestId).toBeUndefined();
  expect(save).toHaveBeenCalledOnce();
});

it.each(['original fails last', 'recovery is rejected'] as const)('recovers the remaining request after remount when %s', async order => {
  const owner = randomUUID(), original = randomUUID(), recovery = randomUUID();
  let rejectOriginal!: (error: Error) => void, dispatch!: () => void;
  const dispatched = new Promise<void>(resolve => { dispatch = resolve; });
  const read = vi.fn(() => ({ serverId: 'node', operationState: 'pending' }));
  const change = vi.fn(async (input: { requestId: string }) => {
    if (input.requestId === original) {
      dispatch();
      await new Promise<never>((_, reject) => { rejectOriginal = reject; });
    }
    throw new ConnectError('recovery response', order === 'original fails last' ? Code.Unavailable : Code.FailedPrecondition);
  });
  const rpc = createClient(ServerAccessService, createRouterTransport(router => router.service(ServerAccessService, {
    changeServerAccessEntry: change, getServerAccessSettings: read
  })));
  const client = () => serverAccessClient(rpc, () => {}, owner);
  const base = { entryId: 'entry', expectedRevision: '1', confirmDisconnection: true, confirmResourceId: '' };
  const started = client().change({ ...base, action: 'start', requestId: original });
  await dispatched;
  await expect(client().change({ ...base, action: 'stop', requestId: recovery })).rejects.toThrow('recovery response');
  rejectOriginal(new ConnectError('original response', order === 'original fails last' ? Code.FailedPrecondition : Code.Unavailable));
  await expect(started).rejects.toThrow('original response');
  await client().read();
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: order === 'original fails last' ? recovery : original }), expect.anything());
  expect(change).toHaveBeenCalledTimes(2);
});
