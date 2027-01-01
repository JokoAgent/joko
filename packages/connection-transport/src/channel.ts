import type { ByteChannel, OperationOptions } from '@jokoagent/linkspan-core';
import type { HttpConnectClientBinding, IrohClientBinding, TailcatClientBinding, WebRtcClientBinding } from './endpoint-transport.js';
import { isPrivateLanDiscoveryHost } from '@joko/contracts';
import { captureEndpointTrustFailure, endpointOrigin, isLoopbackEndpoint, normalizeEndpointPublicKey } from './trust.js';
import { assertEndpointTransportReady, assertHttpConnectOrigin, localHttpConnectClientBinding, localIrohClientBinding, localTailcatClientBinding, localWebRtcClientBinding, normalizeEndpointTransport, prepareEndpointTransportRuntime, trustedEndpointTransport, type EndpointTransport, type EndpointTransportKind } from './endpoint-transport.js';

/** A request-scoped client uses the same pinned endpoint and never changes the process-wide bindings. */
export interface EndpointClientBindings {
  readonly webRtc: WebRtcClientBinding;
  readonly iroh: Pick<IrohClientBinding, "connect">;
  readonly tailcat: Pick<TailcatClientBinding, "connect">;
  readonly httpConnect: HttpConnectClientBinding;
}

export function endpointConnector(requestedOrigin: string, publicKey: string, transportKind?: EndpointTransportKind,
  privateLocator?: EndpointTransport, reportFailure = true, clients?: EndpointClientBindings): (options: OperationOptions) => Promise<ByteChannel> {
  const origin = endpointOrigin(requestedOrigin);
  const expectedPublicKey = normalizeEndpointPublicKey(publicKey);
  const transport = privateLocator === undefined ? trustedEndpointTransport(origin, expectedPublicKey, transportKind) : normalizeEndpointTransport(privateLocator);
  const irohBinding = clients ? clients.iroh : localIrohClientBinding();
  const tailcatBinding = clients ? clients.tailcat : localTailcatClientBinding();
  const webRtcBinding = clients ? clients.webRtc : localWebRtcClientBinding();
  const httpConnectBinding = clients ? clients.httpConnect : localHttpConnectClientBinding();
  if (transport !== undefined && transportKind !== undefined && transport.kind !== transportKind) throw new Error('The private locator belongs to another connection transport.');
  if (transport?.kind === 'http-connect') assertHttpConnectOrigin(transport, origin);
  if (transport !== undefined) return async options => {
    options.signal?.throwIfAborted();
    const failed = reportFailure ? captureEndpointTrustFailure({ origin, endpointPublicKey: expectedPublicKey }) : (_error: unknown) => {};
    try {
      assertEndpointTransportReady(transport);
      if (transport.kind === 'http-connect') {
        const channel = httpConnectBinding === undefined
          ? await (await import('./http-connect.js')).connectHttpConnectEndpoint(transport, { ...options, expectedPublicKey })
          : await httpConnectBinding.connect(transport, { ...options, expectedPublicKey });
        void channel.closed.then(result => { if (result.error) failed(result.error); });
        return channel;
      }
      if (transport.kind === 'webrtc') {
        const channel = webRtcBinding === undefined
          ? await (await import('./webrtc.js')).connectWebRtcEndpoint({ origin, expectedPublicKey, ...options })
          : await webRtcBinding.connect(origin, expectedPublicKey, options);
        void channel.closed.then(result => { if (result.error) failed(result.error); });
        return channel;
      }
      if (!clients) await prepareEndpointTransportRuntime(transport.kind);
      options.signal?.throwIfAborted();
      const channel = transport.kind === 'iroh'
        ? irohBinding !== undefined ? await irohBinding.connect(transport, { ...options, expectedPublicKey })
        : await import('@jokoagent/linkspan-iroh').then(({ connectIroh }) => connectIroh({ ticket: transport.ticket, expectedEndpointId: transport.endpointId, expectedPublicKey,
          ...(transport.clientKey === undefined ? {} : { clientKey: transport.clientKey }), ...(transport.relayUrls === undefined ? {} : { relayUrls: transport.relayUrls }),
          ...(transport.relayToken === undefined ? {} : { relayToken: transport.relayToken, relayTokenExpiresAt: transport.relayTokenExpiresAt }), ...options }))
        : tailcatBinding !== undefined ? await tailcatBinding.connect(transport, { ...options, expectedPublicKey })
        : await import('@jokoagent/linkspan-tailcat').then(({ connectTailcat }) => connectTailcat({ address: transport.address, expectedEndpointId: transport.endpointId, port: transport.port, expectedPublicKey,
          ...(transport.clientKey === undefined ? {} : { clientKey: transport.clientKey }), ...(transport.derpMapUrl === undefined ? {} : { derpMapUrl: transport.derpMapUrl }), ...options }));
      void channel.closed.then(result => { if (result.error) failed(result.error); });
      return channel;
    } catch (error) { failed(error); throw error; }
  };
  const endpoint = new URL('/_linkspan', origin);
  const loopbackAlias = endpoint.hostname.toLowerCase().replace(/\.$/u, '').endsWith('.localhost');
  if (endpoint.protocol === 'http:' && !isLoopbackEndpoint(origin) && !isPrivateLanDiscoveryHost(endpoint.hostname) && !loopbackAlias) {
    throw new Error('HTTP carriers are limited to an explicitly selected loopback or private-LAN endpoint.');
  }
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
  return async options => {
    options.signal?.throwIfAborted();
    const failed = reportFailure ? captureEndpointTrustFailure({ origin, endpointPublicKey: expectedPublicKey }) : (_error: unknown) => {};
    const { connectWebSocket } = await import('@jokoagent/linkspan-noise');
    options.signal?.throwIfAborted();
    try {
      const channel = await connectWebSocket({ url: endpoint.href, expectedPublicKey,
        allowInsecureWebSocket: endpoint.protocol === 'ws:', ...options });
      void channel.closed.then(result => { if (result.error) failed(result.error); });
      return channel;
    } catch (error) { failed(error); throw error; }
  };
}
