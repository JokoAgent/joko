import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperationalStore, PartnerStore, operationBodyHash } from '@joko/store';
import { FakeBackendAdapter, PI_LIKE_PROFILE } from '@joko/testkit';
import type { MessagingInboundMessage } from '@joko/messaging';
import { JokoError, type AdapterContext } from '@joko/core';
import { ArtifactStore } from './artifact-store.js';
import { OperationalArtifactRepository } from './artifact-repository.js';
import { CredentialManager } from './credential-manager.js';
import { CredentialVault } from './credential-vault.js';
import { SessionHost } from './session-host.js';
import { PartnerManager } from './partner-manager.js';
import { PartnerSessionTaskManager } from './partner-session-tasks.js';
import { PartnerAutonomyManager } from './partner-autonomy.js';
import { createPartnerAutonomyConnectMethods } from './partner-autonomy-connect-service.js';
import { create } from '@bufbuild/protobuf';
import { GetPartnerGlanceRequestSchema, GetPartnerGlanceResponseSchema, ReadPartnerChannelRequestSchema,
  ReadPartnerChannelResponseSchema, SetPartnerChannelPinnedRequestSchema } from '@joko/contracts';
import type { HandlerContext } from '@connectrpc/connect';
import { PartnerSessionTaskTools } from './partner-session-task-tools.js';
import { PARTNER_TASK_RETURNS } from './partner-task-reply.js';
import { WorkspaceService } from './workspace-service.js';
import { MessagingManager } from './messaging-manager.js';
import { PartnerMessagingRuntime, PartnerMessagingTools, messageToolNeedsConfirmation } from './partner-messaging.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'joko-partner-im-')), store = new OperationalStore(join(root, 'operations.db'));
  const profiles = new PartnerStore(join(root, 'partners.db'));
  const artifacts = new ArtifactStore({ rootDirectory: join(root, 'artifacts'), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  await artifacts.initialize(); const vault = await CredentialVault.open(join(root, 'vault.key'));
  const credentials = new CredentialManager({ vault, storagePath: join(root, 'credentials.json') }); await credentials.initialize();
  const adapter = new FakeBackendAdapter({ ...PI_LIKE_PROFILE,
    capabilities: PI_LIKE_PROFILE.capabilities.map(capability => capability.key === 'permission.modes'
      ? { ...capability, options: PI_LIKE_PROFILE.permissionModes } : capability) });
  let runtime: PartnerMessagingRuntime | undefined, activeMessaging: MessagingManager | undefined;
  const host = new SessionHost(store, artifacts, [adapter], { partnerSessionRestarting: id => runtime?.isRestarting(id) === true,
    onServiceRunSettled: input => activeMessaging?.onRunSettled(input) }); await host.initialize();
  const partners = new PartnerManager({ store: profiles, operationalStore: store, sessionHost: host, homesRoot: join(root, 'homes'),
    workspaceService: { register: async input => input, unregister: () => undefined } });
  const created = await partners.createPartner({ requestId: 'im-partner-create', expectedDirectoryRevision: profiles.directoryState().revision,
    displayName: 'Ada', avatar: 'mint-crane', identitySource: 'Full personal identity for every real channel lane.', templateId: 'general', usesDirectoryDefaults: false,
    capabilities: { modelChain: [{ backendId: adapter.id, providerId: 'test', modelId: 'text', effort: 'medium', fastMode: false }], permissionMode: 'ask', planMode: false } });
  expect(created.initializationState).toBe('ready'); expect(created.canonicalSessionId).toBeTypeOf('string');
  const partner = partners.getPartner(created.id), owner = store.createConnection({ id: 'im-ui-owner', name: 'Owner', authKeyDigest: 'im-ui-owner-auth' });
  const messaging = new MessagingManager({ store, credentials, contextVault: vault, sessionHost: host, artifacts }); await messaging.initialize();
  activeMessaging = messaging;
  const autoTitle = vi.fn<NonNullable<ConstructorParameters<typeof PartnerMessagingRuntime>[0]['autoTitle']>>();
  runtime = new PartnerMessagingRuntime({ store, profiles, partners, host, messaging, autoTitle, pauseGoal: async () => undefined });
  messaging.setPartnerRuntime(runtime); host.setMessagingQueueGuard(item => runtime!.assertQueueCurrent(item));
  const connect = async () => {
    const initial = messaging.createTelegramConnection({ ownerProviderUserId: '123456' });
    const input = { operationId: `bind:${initial.id}`, owner, connectionId: initial.id, expectedConnectionRevision: initial.revision,
      expectedConnectionGeneration: initial.generation, expectedBindingRevision: 0, partnerId: partner.id, expectedPartnerRevision: partner.revision };
    const saved = await runtime!.setBinding(input);
    const enabled = store.replaceMessagingCredential({ connectionId: initial.id, expectedRevision: saved.connection.revision,
      expectedGeneration: saved.connection.generation, credentialReferenceId: `cred_${randomUUID()}`, credentialGeneration: 'a'.repeat(64), enable: true });
    return { connection: enabled, input, saved };
  };
  const event = (connectionId: string, address = '123456', thread: string | null = null, kind: 'direct' | 'group' = 'direct', isOwner = true): MessagingInboundMessage => ({
    kind: 'message', messageId: `message:${address}:${thread ?? ''}`, providerRequestIds: [`request:${address}:${thread ?? ''}`],
    address: { channel: 'telegram', connectionId, providerConversationId: address, providerThreadId: thread, conversationKind: kind },
    speaker: { providerUserId: isOwner ? '123456' : '654321', displayName: isOwner ? 'Owner' : 'Visitor', username: null, isBot: false, isOwner },
    occurredAt: Date.now(), text: 'Remember only this actual owner utterance.', ambient: false, protectedContent: false, attachments: [], unsupported: [], replyContext: null
  });
  const resolve = async (message: MessagingInboundMessage) => {
    const connection = store.getMessagingConnection(message.address.connectionId);
    const conversation = store.ensureMessagingConversation({ connectionId: connection.id, expectedChannelGeneration: connection.generation,
      providerConversationId: message.address.providerConversationId, ...(message.address.providerThreadId ? { providerThreadId: message.address.providerThreadId } : {}),
      conversationKind: message.address.conversationKind });
    return (await runtime!.resolve(conversation, message))!;
  };
  cleanups.push(async () => { await messaging.close(); await host.dispose(); profiles.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, store, profiles, artifacts, credentials, vault, adapter, host, partners, partner, owner, messaging, runtime, connect, event, resolve, autoTitle };
}

describe('Partner message routing', () => {
  it.each(['completed', 'revoked', 'restart', 'failed'] as const)(
    'returns the parent summary to the exact original message once across %s', async mode => {
      const f = await fixture(), a = await f.connect(), b = await f.connect(), message = f.event(a.connection.id);
      const conversation = await f.resolve(message), parent = f.store.getSession(conversation.sessionId!).descriptor;
      const workspaces = new WorkspaceService();
      const tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, workspaces, f.root);
      await tasks.initialize();
      cleanups.push(async () => { await tasks.close(); await workspaces.close(); });
      const tools = new PartnerSessionTaskTools(tasks);
      const send = vi.spyOn(f.adapter, 'send').mockImplementation(async () => {});
      const complete = async (context: AdapterContext, text: string) => {
        await context.emit({ type: 'message_complete', role: 'assistant', blocks: [{ kind: 'text', text }] });
        await context.emit({ type: 'done', outcome: 'completed' });
      };
      const request = f.store.createMessagingInboundRequest({ connectionId: a.connection.id, expectedChannelGeneration: a.connection.generation,
        conversationId: conversation.id, providerRequestIds: message.providerRequestIds, providerMessageId: message.messageId,
        bodyHash: operationBodyHash(message), protectedContent: false, occurredAt: Date.now(), receivedAt: Date.now() }).request;
      const operationId = `messaging-input-${request.id}`;
      const { value: source } = f.host.enqueueServiceInput({ operationId, sessionId: parent.id, source: 'system',
        prompt: { text: message.text, mentions: [], images: [], files: [], disposition: 'prompt',
          messagingOrigin: f.runtime!.origin(conversation, message, request.id)! },
        onAdmitted: (store, receipt) => { store.bindMessagingInboundAdmission({ requestId: request.id, expectedRevision: request.revision,
          conversationId: conversation.id, operationId, runId: receipt.runId, queueItemId: receipt.queueItemId, attemptId: receipt.attemptId }); } });
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      const caller = { sessionId: parent.id, targetId: parent.targetId, generation: parent.binding.generation, effectIdentity: 'a'.repeat(64),
        inputQueueItem: { id: source.queueItemId, runId: source.runId, attemptId: source.attemptId }, assertCurrent: () => undefined };
      const started = await tools.callTool('start_session_task', { instruction: 'Check the independent result.' }, undefined, caller);
      expect(started.isError, JSON.stringify(started)).toBe(false);
      const task = tasks.list(f.partner.id)[0]!;
      expect(task.messagingReply).toMatchObject({ queueItemId: source.queueItemId });
      expect(JSON.stringify(task.messagingReply)).not.toContain(message.text);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      await complete(send.mock.calls[0]![1], 'I will check.');
      await vi.waitFor(() => expect(f.store.getMessagingInboundRequest(request.id).status).toBe('completed'));
      // Another conversation on the same canonical task must not receive the callback.
      expect((await f.resolve(f.event(b.connection.id))).sessionId).toBe(parent.id);
      await complete(send.mock.calls[1]![1], 'Private child output.');
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3), { timeout: 5000 });
      const [input, summary] = send.mock.calls[2]!;
      expect(summary.sessionId).toBe(parent.id);
      expect(input.messagingOrigin).toBeUndefined();
      const [record] = f.store.listSettings('service', PARTNER_TASK_RETURNS);
      const runId = record!.key;
      expect(f.store.findMessagingInboundRequestByRunId(runId)).toBeUndefined();
      const disable = () => {
        const current = f.store.getMessagingConnection(a.connection.id);
        f.store.setMessagingConnectionEnabled({ connectionId: current.id, expectedRevision: current.revision, expectedGeneration: current.generation, enabled: false });
      };
      if (mode === 'revoked') disable();
      if (mode === 'restart') await f.messaging.close();
      if (mode === 'failed') {
        await summary.emit({ type: 'error', terminal: true, error: { code: 'FAILED', message: 'private error',
          phase: 'stream', retryable: false, stateMayHaveChanged: true, recovery: 'Inspect the original task.' } });
        await summary.emit({ type: 'done', outcome: 'failed' });
      } else await complete(summary, 'The checked public result.');
      await vi.waitFor(() => expect(f.store.getRun(runId).descriptor.state).toBe(mode === 'failed' ? 'failed' : 'completed'));
      const returns = () => f.store.listMessagingDeliveries().filter(item => item.dedupeKey.startsWith('partner-send:partner-task-return:'));
      let active = f.messaging;
      if (mode === 'restart') {
        expect(returns()).toEqual([]);
        expect(f.store.listSettings('service', PARTNER_TASK_RETURNS)).toHaveLength(1);
        const recovered = new MessagingManager({ store: f.store, credentials: f.credentials, contextVault: f.vault,
          sessionHost: f.host, artifacts: f.artifacts });
        recovered.setPartnerRuntime(f.runtime!);
        cleanups.push(() => recovered.close());
        await recovered.initialize();
        active = recovered;
      }
      await vi.waitFor(() => expect(f.store.listSettings('service', PARTNER_TASK_RETURNS)).toEqual([]));
      expect(returns()).toHaveLength(mode === 'revoked' || mode === 'failed' ? 0 : 1);
      await active.onRunSettled({ sessionId: parent.id, runId, outcome: mode === 'failed' ? 'failed' : 'completed' });
      expect(f.store.getMessagingInboundRequest(request.id).status).toBe('completed');
      if (mode === 'revoked' || mode === 'failed') { expect(returns()).toEqual([]); return; }
      expect(returns()).toMatchObject([{ connectionId: a.connection.id, conversationId: conversation.id,
        payload: { text: 'The checked public result.', partnerDeliveryOrigin: { queueItemId: source.queueItemId } } }]);
      expect(JSON.stringify(returns(), (_key, value: unknown) => typeof value === 'bigint' ? value.toString() : value))
        .not.toContain('Private child output.');
      expect(() => f.runtime!.assertOutboundCurrent(returns()[0]!)).not.toThrow();
      disable();
      expect(() => f.runtime!.assertOutboundCurrent(returns()[0]!)).toThrow();
    }, 20_000);

  it('forces confirmation for writes hidden by dispatch wrappers and keeps known reads in the original policy', () => {
    expect(messageToolNeedsConfirmation('Read', {})).toBe(false);
    expect(messageToolNeedsConfirmation('call_tool', { name: 'Read', args: { path: 'notes.md' } })).toBe(false);
    expect(messageToolNeedsConfirmation('call_tool', { toolParams: { name: 'call_tool', args: { name: 'overwrite', args: { path: 'notes.md' } } } })).toBe(true);
    expect(messageToolNeedsConfirmation('mcp__tools__call_tool', { name: 'Read', args: {} })).toBe(true);
    expect(messageToolNeedsConfirmation('mcp__example__read', {})).toBe(true);
    expect(messageToolNeedsConfirmation('overwrite', { toolParams: { name: 'Read' } })).toBe(true);
    expect(messageToolNeedsConfirmation('mcp__browser__navigate', {})).toBe(true);
    expect(messageToolNeedsConfirmation('schedule_resume', {})).toBe(true);
  });
  it('shares only owner DMs with the canonical task and isolates real groups, topics and visitor DMs', async () => {
    const f = await fixture(), a = await f.connect(), b = await f.connect();
    const dm = await f.resolve(f.event(a.connection.id)), otherDm = await f.resolve(f.event(b.connection.id));
    expect(dm.sessionId).toBe(f.partner.canonicalSessionId); expect(otherDm.sessionId).toBe(dm.sessionId);
    expect(f.store.findMessagingConversationBySessionId(dm.sessionId!)).toBeUndefined();
    const main = await f.resolve(f.event(a.connection.id, '-100', null, 'group'));
    const topic = await f.resolve(f.event(a.connection.id, '-100', '7', 'group'));
    const second = await f.resolve(f.event(a.connection.id, '-100', '8', 'group'));
    const visitor = await f.resolve(f.event(a.connection.id, '654321', null, 'direct', false));
    expect(new Set([dm.sessionId, main.sessionId, topic.sessionId, second.sessionId, visitor.sessionId]).size).toBe(5);
    expect((await f.resolve(f.event(a.connection.id, '-100', '7', 'group'))).sessionId).toBe(topic.sessionId);
    const linked = f.profiles.getSessionLink(topic.sessionId!)!;
    expect(linked.role).toBe('channel'); expect(f.store.getSession(linked.sessionId).descriptor.hidden).toBe(true);
    expect(f.partners.listSessions(f.partner.id).some(row => row.link.role === 'channel')).toBe(false);
    expect(f.partners.listSessions(f.partner.id, true).filter(row => row.link.role === 'channel')).toHaveLength(4);
    expect(f.runtime!.lanes(a.connection.id)).toHaveLength(5);
  });
  it('observes only current hidden Partner channels when naming a task from its first admitted message', async () => {
    const f = await fixture(), { connection } = await f.connect();
    const admit = async (message: MessagingInboundMessage) => {
      const thread = await f.resolve(message);
      const request = f.store.createMessagingInboundRequest({ connectionId: connection.id, expectedChannelGeneration: connection.generation,
        conversationId: thread.id, providerRequestIds: message.providerRequestIds, providerMessageId: message.messageId,
        bodyHash: operationBodyHash(message), protectedContent: message.protectedContent, occurredAt: Date.now(), receivedAt: Date.now() }).request;
      const operationId = `messaging-input-${request.id}`;
      return f.host.enqueueServiceInput({ operationId, sessionId: thread.sessionId!, source: 'system',
        ...(message.protectedContent && { protectedMessagingRequestId: request.id }),
        prompt: { text: 'Internal wrapper', mentions: [], images: [], files: [], disposition: 'prompt',
          messagingOrigin: f.runtime!.origin(thread, message, request.id)! },
        onAdmitted: (store, receipt) => { store.bindMessagingInboundAdmission({ requestId: request.id, expectedRevision: request.revision,
          conversationId: thread.id, operationId, runId: receipt.runId, queueItemId: receipt.queueItemId, attemptId: receipt.attemptId }); } }).value.queueItemId;
    };
    const direct = f.event(connection.id), topic = f.event(connection.id, '-100', '7', 'group');
    await f.runtime!.observeChannelMessage(await admit(direct), direct);
    const queueItemId = await admit(topic);
    await f.runtime!.observeChannelMessage(queueItemId, { ...topic, protectedContent: true });
    await f.runtime!.observeChannelMessage(queueItemId, { ...topic, messageId: 'other-message' });
    await f.runtime!.observeChannelMessage(queueItemId, { ...topic, ambient: true });
    expect(f.autoTitle).not.toHaveBeenCalled();
    await f.runtime!.observeChannelMessage(queueItemId, { ...topic, conversationName: 'Parent should not replace a topic' });
    expect(f.autoTitle).toHaveBeenCalledExactlyOnceWith(f.store.getQueueItem(queueItemId).sessionId,
      { text: topic.text, disposition: 'prompt', mentions: [], images: [], files: [] }, { label: 'Telegram', current: expect.any(Function) });
  });
  it('observes only current hidden Partner channels and fences reading, pinning and paging on the original connection', async () => {
    const f = await fixture(), a = await f.connect(), b = await f.connect();
    const tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, { register: async input => input }, f.root);
    const channels = (id: string) => f.runtime!.glanceChannels(id);
    const manager = new PartnerAutonomyManager({ ...f, tasks, channels });
    const api = createPartnerAutonomyConnectMethods(manager, () => f.owner);
    const ctx = { signal: new AbortController().signal } as HandlerContext;
    const partnerId = f.partner.id;
    await f.resolve(f.event(a.connection.id));
    const group = await f.resolve(f.event(a.connection.id, '-100', null, 'group'));
    const topic = await f.resolve(f.event(a.connection.id, '-100', '7', 'group'));
    const visitor = await f.resolve(f.event(b.connection.id, '654321', null, 'direct', false));
    const session = f.store.getSession(group.sessionId!).descriptor;
    const append = (payload: Parameters<OperationalStore['appendEvent']>[0]['payload']) => f.store.appendEvent({
      backendId: session.backendId, sessionId: session.id, targetId: session.targetId, generation: session.binding.generation, traceId: 'im-page', payload });
    const text = (value: string) => [{ kind: 'text' as const, text: value }];
    append({ type: 'message_complete', role: 'assistant', blocks: text('first') });
    for (let i = 0; i < 48; i++) append({ type: 'message_complete', role: 'user', blocks: text('private injected input') });
    append({ type: 'message_complete', role: 'user', backgroundCommandContinuation: true, blocks: text('private job') });
    append({ type: 'message_complete', role: 'assistant', blocks: text('last') });
    const page = create(GetPartnerGlanceResponseSchema, await api.getPartnerGlance(create(GetPartnerGlanceRequestSchema, { partnerId }), ctx));
    expect(new Set(page.rows.map(row => row.sessionId))).toEqual(new Set([group.sessionId, topic.sessionId, visitor.sessionId]));
    const row = page.rows.find(item => item.sessionId === group.sessionId)!;
    expect(row).toMatchObject({ readOnly: true, creatorPartnerId: partnerId, channel: { pinned: false } });
    expect(row.channel!.connectionKey).toBe(page.rows.find(item => item.sessionId === topic.sessionId)!.channel!.connectionKey);
    expect(row.channel!.connectionKey).not.toBe(page.rows.find(item => item.sessionId === visitor.sessionId)!.channel!.connectionKey);
    expect(row.channel!.bindingKey).not.toBe(page.rows.find(item => item.sessionId === topic.sessionId)!.channel!.bindingKey);
    expect(JSON.stringify(manager.glance(partnerId).rows)).not.toContain(a.connection.id);
    const selection = { partnerId, partnerRevision: page.partnerRevision, sessionId: row.sessionId, generation: row.generation,
      targetId: row.targetId, bindingKey: row.channel!.bindingKey };
    const request = create(ReadPartnerChannelRequestSchema, { selection });
    const recent = create(ReadPartnerChannelResponseSchema, await api.readPartnerChannel(request, ctx));
    expect(recent.messages.map(message => message.text)).toEqual(['last']);
    const older = create(ReadPartnerChannelResponseSchema, await api.readPartnerChannel(
      create(ReadPartnerChannelRequestSchema, { selection, beforeCursor: recent.nextBeforeCursor }), ctx));
    expect(older.messages.map(message => message.text)).toEqual(['first']);
    expect(() => api.readPartnerChannel(create(ReadPartnerChannelRequestSchema, { selection: { ...selection, generation: row.generation + 1n } }), ctx)).toThrow('unavailable');
    const pin = create(SetPartnerChannelPinnedRequestSchema, { selection, pinned: true, operationId: randomUUID(), expectedSessionRevision: row.channel!.sessionRevision });
    await api.setPartnerChannelPinned(pin, ctx);
    await api.setPartnerChannelPinned(pin, ctx);
    expect(() => api.setPartnerChannelPinned({ ...pin, operationId: randomUUID(), pinned: false }, ctx)).toThrow('changed');
    expect(f.store.getSession(session.id).descriptor).toMatchObject({ pinned: true, hidden: true });
    const pinned = manager.glance(partnerId);
    expect(pinned.rows.find(item => item.sessionId === row.sessionId)?.channel?.pinned).toBe(true);
    const ambiguous = new PartnerAutonomyManager({ ...manager.options, channels: id => [...channels(id), ...channels(id)] });
    expect(ambiguous.glance(partnerId).rows).toEqual([]);
    const current = f.store.getMessagingConnection(a.connection.id);
    f.store.replaceMessagingCredential({ connectionId: current.id, expectedRevision: current.revision, expectedGeneration: current.generation,
      credentialReferenceId: current.credentialReferenceId!, credentialGeneration: 'b'.repeat(64), enable: true });
    expect(manager.glance(partnerId).rows.map(item => item.sessionId)).toEqual([visitor.sessionId]);
    expect(() => manager.glance(partnerId, pinned.snapshotToken, 1)).toThrow('expired');
    expect(() => api.readPartnerChannel(request, ctx)).toThrow('unavailable');
    expect(() => api.setPartnerChannelPinned(pin, ctx)).toThrow('changed');
  });
  it('keeps the binding save receipt and rejects source work after exact credential or binding retirement', async () => {
    const f = await fixture(), source = await f.connect();
    expect(await f.runtime!.setBinding(source.input)).toEqual(source.saved);
    expect(f.store.getMessagingConnection(source.connection.id)).toEqual(source.connection);
    const message = f.event(source.connection.id), conversation = await f.resolve(message);
    const inbound = f.store.createMessagingInboundRequest({ connectionId: source.connection.id, expectedChannelGeneration: source.connection.generation,
      conversationId: conversation.id, providerRequestIds: message.providerRequestIds, providerMessageId: message.messageId,
      bodyHash: operationBodyHash(message), protectedContent: false, occurredAt: Date.now(), receivedAt: Date.now() }).request;
    const origin = f.runtime!.origin(conversation, message, inbound.id)!;
    f.store.setQueuePaused({ sessionId: conversation.sessionId!, paused: true, traceId: 'hold-source' });
    const admission = f.host.enqueueServiceInput({ operationId: `messaging-input-${inbound.id}`, sessionId: conversation.sessionId!, source: 'system',
      prompt: { text: 'Untrusted group and quote context\n\nActual owner utterance.', mentions: [], images: [], files: [], disposition: 'prompt', messagingOrigin: origin },
      onAdmitted: (store, admitted) => store.bindMessagingInboundAdmission({ requestId: inbound.id, expectedRevision: inbound.revision, conversationId: conversation.id,
        operationId: `messaging-input-${inbound.id}`, runId: admitted.runId, attemptId: admitted.attemptId, queueItemId: admitted.queueItemId }) });
    const queue = f.store.getQueueItem(admission.value.queueItemId); expect(() => f.runtime!.assertQueueCurrent(queue)).not.toThrow();
    expect(queue.body.messagingOrigin?.userText).toBe(message.text);
    const current = f.store.getMessagingConnection(source.connection.id);
    f.store.replaceMessagingCredential({ connectionId: current.id, expectedRevision: current.revision, expectedGeneration: current.generation,
      credentialReferenceId: current.credentialReferenceId!, credentialGeneration: 'b'.repeat(64), enable: true });
    expect(() => f.runtime!.assertQueueCurrent(queue)).toThrow('no longer authorized');
    expect(f.runtime!.binding(current.id).partnerId).toBe(f.partner.id);
  });
  it('rejects malformed original binding receipts without replacing them with the current connection', async () => {
    const f = await fixture(), source = await f.connect();
    const findOperation = f.store.findOperation.bind(f.store);
    let invalidReceipt: unknown;
    const lookup = vi.spyOn(f.store, 'findOperation').mockImplementation(id => {
      const operation = findOperation(id);
      return id === source.input.operationId && operation ? { ...operation, response: invalidReceipt } : operation;
    });
    const replace = (receipt: unknown) => { invalidReceipt = JSON.parse(JSON.stringify(receipt,
      (_key, value: unknown) => typeof value === 'bigint' ? value.toString() : value)); };
    try {
      for (const revision of [undefined, null, 0, '', '0', '-1', '1.5', '0x10', '01', 'not-a-revision']) {
        replace({ ...source.saved, connection: { ...source.saved.connection, revision } });
        await expect(f.runtime!.setBinding(source.input)).rejects.toThrow('original message destination receipt is invalid');
        expect(f.store.getMessagingConnection(source.connection.id)).toEqual(source.connection);
      }
      replace({ ...source.saved, binding: { ...source.saved.binding, partnerId: 'another-partner' } });
      await expect(f.runtime!.setBinding(source.input)).rejects.toThrow('original message destination receipt is invalid');
      expect(f.store.getMessagingConnection(source.connection.id)).toEqual(source.connection);
    } finally { lookup.mockRestore(); }
  });
  it('uses the original Host close/rebuild, keeps native-close failure visible, and retries the same owner', async () => {
    const f = await fixture(), source = await f.connect(), conversation = await f.resolve(f.event(source.connection.id, '-100', '9', 'group'));
    const session = f.store.getSession(conversation.sessionId!).descriptor, close = vi.spyOn(f.adapter, 'closeSession').mockRejectedValueOnce(new Error('Close unconfirmed'));
    const request = { operationId: 'restart-original-im-lane', owner: f.owner, connectionId: source.connection.id, conversationId: conversation.id,
      expectedBindingRevision: f.runtime!.binding(source.connection.id).revision, expectedSessionGeneration: session.binding.generation };
    expect((await f.runtime!.restart(request)).phase).toBe('failed');
    expect(f.runtime!.isRestarting(session.id)).toBe(true);
    expect((await f.runtime!.retry(request.operationId, f.owner)).phase).toBe('ready');
    expect(f.runtime!.isRestarting(session.id)).toBe(false);
    expect(f.store.findPendingContextRebuild(session.id)?.reason).toBe('manual_restart');
    expect(f.runtime!.lanes(source.connection.id).find(row => row.sessionId === session.id)?.contextMessageCount).toBe(0);
    expect((await f.runtime!.restart(request)).phase).toBe('ready'); expect(close).toHaveBeenCalledTimes(2);
    const stranger = f.store.createConnection({ id: 'different-ui-owner', name: 'Other device', authKeyDigest: 'different-auth' });
    expect(() => f.runtime!.getRestart(request.operationId, stranger)).toThrow('another connection');
  });
  it('routes a safe native overflow recovery to the same inbound owner after the original Queue generation renews', async () => {
    const f = await fixture(), source = await f.connect(), message = f.event(source.connection.id, '-100', 'overflow', 'group');
    const conversation = await f.resolve(message);
    const inbound = f.store.createMessagingInboundRequest({ connectionId: source.connection.id, expectedChannelGeneration: source.connection.generation,
      conversationId: conversation.id, providerRequestIds: message.providerRequestIds, providerMessageId: message.messageId,
      bodyHash: operationBodyHash(message), protectedContent: false, occurredAt: Date.now(), receivedAt: Date.now() }).request;
    const origin = f.runtime!.origin(conversation, message, inbound.id)!, firstGeneration = f.store.getSession(conversation.sessionId!).descriptor.binding.generation;
    vi.spyOn(f.adapter, 'send').mockRejectedValueOnce(new JokoError({ code: 'CONTEXT_OVERFLOW', message: 'Context is full', phase: 'dispatch',
      retryable: false, stateMayHaveChanged: false, recovery: 'Rebuild the context before retrying.' }));
    const admission = f.host.enqueueServiceInput({ operationId: `messaging-input-${inbound.id}`, sessionId: conversation.sessionId!, source: 'system',
      prompt: { text: message.text, mentions: [], images: [], files: [], disposition: 'prompt', messagingOrigin: origin },
      onAdmitted: (store, result) => { store.bindMessagingInboundAdmission({ requestId: inbound.id, expectedRevision: inbound.revision,
        conversationId: conversation.id, operationId: `messaging-input-${inbound.id}`, runId: result.runId, queueItemId: result.queueItemId, attemptId: result.attemptId }); } });
    await vi.waitFor(() => expect(f.store.getMessagingInboundRequest(inbound.id).status).toBe('completed'), { timeout: 5000 });
    const replay = f.store.listQueueItems({ sessionId: conversation.sessionId! }).find(row => row.id !== admission.value.queueItemId)!;
    expect(f.store.getOperation(replay.operationId).kind).toBe('context_overflow_replay'); expect(replay.body.messagingOrigin).toEqual(origin);
    expect(f.store.findMessagingInboundRequestByRunId(replay.runId)?.id).toBe(inbound.id);
    expect(f.store.getMessagingConversation(conversation.id).sessionGeneration).toBeGreaterThan(firstGeneration);
    expect(f.store.listMessagingDeliveries().filter(row => row.kind === 'text')).toContainEqual(expect.objectContaining({ conversationId: conversation.id }));
  });
  it('mounts only actual bound outbound tools and queues an approved own-task file once through the original outbox', async () => {
    const f = await fixture(), a = await f.connect(), b = await f.connect(), direct = await f.resolve(f.event(a.connection.id));
    const channel = await f.resolve(f.event(a.connection.id, '-100', 'channel', 'group'));
    const tools = new PartnerMessagingTools(f.runtime!, 'telegram'), foreign = new PartnerMessagingTools(f.runtime!, 'feishu');
    const session = f.store.getSession(f.partner.canonicalSessionId!).descriptor;
    expect(tools.includeForSession(session.id, session.targetId)).toBe(true); expect(foreign.includeForSession(session.id, session.targetId)).toBe(false);
    expect(f.runtime!.connectionsForSession(channel.sessionId!, session.targetId, 'telegram').map(row => row.id)).toEqual([a.connection.id]);
    f.store.createRun({ id: 'explicit-send-run', sessionId: session.id, source: 'user', state: 'running', createdAt: Date.now() });
    f.store.createAttempt({ id: 'explicit-send-attempt', runId: 'explicit-send-run', ordinal: 1, generation: session.binding.generation, startedAt: Date.now() });
    f.store.runOperation({ id: 'explicit-send-input', kind: 'prompt', body: {} }, store => {
      store.enqueueQueueItem({ id: 'explicit-send-queue', sessionId: session.id, runId: 'explicit-send-run', attemptId: 'explicit-send-attempt',
        operationId: 'explicit-send-input', disposition: 'prompt', body: { text: 'Send this report.', images: [], files: [], mentions: [], disposition: 'prompt' } }); return {};
    });
    f.store.claimNextQueueItem({ sessionId: session.id, backendInstanceGeneration: 0, traceId: 'explicit-send-dispatch' });
    const staged = await f.artifacts.ingestBytes(new Uint8Array([1, 2, 3]), { fileName: 'report.txt', mimeType: 'text/plain', expiresAt: Date.now() + 60_000 });
    const blob = { id: staged.id, sha256: staged.sha256, byteLength: staged.byteLength, mimeType: staged.mimeType,
      ...(staged.fileName === undefined ? {} : { fileName: staged.fileName }) };
    const owned = f.store.transaction(store => store.adoptSessionArtifact({ blob, sessionId: session.id, runId: 'explicit-send-run' }));
    const caller = { sessionId: session.id, targetId: session.targetId, generation: session.binding.generation,
      effectIdentity: 'e'.repeat(64), assertNativeRoot: () => undefined, assertCurrent: () => undefined };
    const input = { connection_id: a.connection.id, conversation_id: direct.id, text: 'The requested report.', artifact_ids: [owned.blob.id] };
    const result = await tools.callTool('send_message', input, undefined, caller);
    expect(result.isError).toBe(false); expect((await tools.callTool('send_message', input, undefined, caller)).isError).toBe(false);
    const deliveries = f.store.listMessagingDeliveries(); expect(deliveries).toHaveLength(2);
    expect(deliveries.every(row => row.connectionId === a.connection.id && row.conversationId === direct.id)).toBe(true);
    expect(tools.tools.find(row => row.name === 'send_message')).toMatchObject({ requiresPermission: true, requiresNativeRoot: true });
    const sessionCaller = { ...caller, sessionId: channel.sessionId!, generation: f.store.getSession(channel.sessionId!).descriptor.binding.generation };
    expect((await tools.callTool('send_message', { ...input, connection_id: b.connection.id }, undefined, sessionCaller)).isError).toBe(true);
    const current = f.store.getMessagingConnection(a.connection.id);
    f.store.setMessagingConnectionEnabled({ connectionId: current.id, expectedRevision: current.revision, expectedGeneration: current.generation, enabled: false });
    expect(() => f.runtime!.assertOutboundCurrent(deliveries[0]!)).toThrow();
  });
});
