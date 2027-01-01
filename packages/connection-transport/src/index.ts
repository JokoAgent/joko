import { createConnectTransport as createWebTransport, type ConnectTransportOptions } from '@connectrpc/connect-web';
import { endpointConnector, type EndpointClientBindings } from './channel.js';
export type { EndpointClientBindings } from './channel.js';
import { endpointOrigin, normalizeEndpointPublicKey, requireEndpointTrust, type EndpointTrust } from './trust.js';
export * from './trust.js';
export * from './connection-read.js';
export * from './provider-account-resets.js';
export * from './failed-voice-audio.js';
export * from './task-shortcuts.js';
export * from './history-fork.js';
export * from './project-creation.js';
export * from './project-directories.js';
export * from './project-checkout.js';
export * from './worktree-source-preference.js';

interface ConnectionOptions {
  readonly isolateFailures?: boolean;
  readonly clients?: EndpointClientBindings;
}
export function createConnectionFetch(input: EndpointTrust, options: ConnectionOptions = {}): typeof globalThis.fetch {
  const origin = endpointOrigin(input.origin);
  const key = input.endpointPublicKey === undefined ? requireEndpointTrust(input) : normalizeEndpointPublicKey(input.endpointPublicKey);
  if (key === undefined) return (url, init) => {
    if (new URL(typeof url === 'string' || url instanceof URL ? url : url.url, origin).origin !== origin) throw new Error('The request endpoint changed.');
    return globalThis.fetch(url, { ...init, redirect: 'error' });
  };
  const connect = endpointConnector(origin, key, input.transportKind, input.endpointTransport, options.isolateFailures !== true, options.clients);
  let loaded: Promise<typeof globalThis.fetch> | undefined;
  return async (url, init) => {
    const signal = init?.signal ?? (typeof Request !== 'undefined' && url instanceof Request ? url.signal : undefined);
    signal?.throwIfAborted();
    loaded ??= import('@jokoagent/linkspan-http').then(({ createHttpFetch }) => createHttpFetch({ origin, connect }));
    const fetcher = await loaded;
    signal?.throwIfAborted();
    return fetcher(url, init);
  };
}

export function createConnectTransport(options: ConnectTransportOptions & Omit<EndpointTrust, 'origin'> & ConnectionOptions) {
  const { endpointPublicKey, transportKind, endpointTransport, serverId: _serverId, isolateFailures, clients, ...rest } = options;
  return createWebTransport({ ...rest, fetch: createConnectionFetch({ origin: options.baseUrl, endpointPublicKey, transportKind, endpointTransport }, { isolateFailures, clients }) });
}
export * from "./extension-settings-client.js";
export * from "./extension-library-media.js";
export * from "./extension-live-screen.js";
export * from "./task-activity.js";
export * from "./database-warning.js";
export * from "./paired-draft.js";
export * from "./external-session-import.js";
export * from "./queue-retry.js";
export * from "./event-stream.js";
export * from "./schedule-run-view.js";
export * from "./viewed-partner-reply.js";
export * from "./viewed-partner-conversation.js";
