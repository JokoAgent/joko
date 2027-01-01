import type { HttpConnectClientBinding } from '@joko/connection-transport/trust';
import { androidNotificationHttpBridge, mobileHttpConnectNativeBridge } from './mobile-http-connect-native';

// Metro replaces this module with an unavailable stub when it is not selected.
type ConnectArgs = Parameters<HttpConnectClientBinding['connect']>;
export async function connectMobileHttpConnect(location: ConnectArgs[0], options: ConnectArgs[1], notification?: AbortSignal) {
  const [{ connectStreamBridge }, { negotiateHttpConnect }, { connectStream }] = await Promise.all([
    import('@jokoagent/linkspan-core/stream'), import('@jokoagent/linkspan-http-connect'), import('@jokoagent/linkspan-noise')
  ]);
  const raw = await connectStreamBridge(notification ? androidNotificationHttpBridge(notification) : mobileHttpConnectNativeBridge, { proxyOrigin: location.proxyOrigin }, options);
  try {
    const carrier = await negotiateHttpConnect(raw, { authority: location.authority, ...options });
    return await connectStream(carrier, options);
  } catch (error) { raw.abort(error); throw error; }
}
