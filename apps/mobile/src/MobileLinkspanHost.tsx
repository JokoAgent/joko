import { requireNativeModule } from 'expo-modules-core';
import { observeNotificationRenderer, receiveRuntimeFrame, type NotificationRenderer } from './android-notification-renderer';
import { useEffect, useRef, useState, useSyncExternalStore, type ForwardRefExoticComponent, type RefAttributes } from 'react';
import { StyleSheet, View } from 'react-native';
import { AppState } from './mobile-app-state';
import { WebView, type WebViewMessageEvent, type WebViewProps } from 'react-native-webview';
import { mobileLinkspanRuntime, notificationRuntime, type MobileLinkspanRuntime, type MobileLinkspanBackend, type MobileLinkspanSurface } from './mobile-linkspan-runtime';
import { resumeMobileIrohNative, suspendMobileIrohNative } from './mobile-iroh-native';
import { resumeMobileHttpConnectNative, suspendMobileHttpConnectNative } from './mobile-http-connect-native';
import { linkspanRuntimeAssets, linkspanWebRtcRuntimeAssets } from './linkspan-runtime-assets';

interface Handle { injectJavaScript(script: string): void }
const RuntimeWebView = WebView as unknown as ForwardRefExoticComponent<WebViewProps & RefAttributes<Handle>>;
const baseUrl = 'https://joko-linkspan.invalid';
const modules = (kind: MobileLinkspanBackend): readonly [number, number, number] => {
  if (kind === 'webrtc') throw new Error('The WebRTC runtime has no WASM assets.');
  const selected = linkspanRuntimeAssets[kind];
  if (selected === undefined) throw new Error('This relay runtime was not selected for this app build.');
  return selected;
};
const json = (value: unknown): string => JSON.stringify(value).replace(/</gu, '\\u003c').replace(/\u2028/gu, '\\u2028').replace(/\u2029/gu, '\\u2029');

/** Mounts only after a selected SDK path requests a stream. It contains no app UI. */
export function MobileLinkspanHost() {
  const surfaces = useSyncExternalStore(mobileLinkspanRuntime.subscribe, mobileLinkspanRuntime.snapshot);
  useEffect(() => {
    const update = (state: string) => { if (state === 'active') { mobileLinkspanRuntime.resume(); resumeMobileIrohNative(); resumeMobileHttpConnectNative(); } else { mobileLinkspanRuntime.suspend(); suspendMobileIrohNative(); suspendMobileHttpConnectNative(); } };
    const stopListening = observeNotificationRenderer(notificationRuntime,
      () => requireNativeModule<NotificationRenderer>('JokoNotificationConnection'), surface => loadRuntime(surface, true));
    update(AppState.currentState);
    const subscription = AppState.addEventListener('change', update);
    return () => { subscription.remove(); notificationRuntime.suspend(); stopListening(); mobileLinkspanRuntime.suspend(); suspendMobileIrohNative(); suspendMobileHttpConnectNative(); };
  }, []);
  return <View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.host}>
    {surfaces.map(surface => <SelectedRuntime key={surface.occurrence} runtime={mobileLinkspanRuntime} surface={surface} />)}
  </View>;
}

async function loadRuntime(surface: MobileLinkspanSurface, listener: boolean) {
  const [scriptId, wasmId, noticesId] = surface.kind === 'webrtc'
    ? [linkspanWebRtcRuntimeAssets?.[0], undefined, linkspanWebRtcRuntimeAssets?.[1]] : modules(surface.kind);
  if (scriptId === undefined) throw new Error('This WebRTC runtime was not selected for this app build.');
  const [{ Asset }, { File }] = await Promise.all([import('expo-asset'), import('expo-file-system')]);
  const [scriptAsset, wasmAsset] = await Promise.all([Asset.fromModule(scriptId).downloadAsync(),
    wasmId === undefined ? undefined : Asset.fromModule(wasmId).downloadAsync(), noticesId === undefined ? undefined : Asset.fromModule(noticesId).downloadAsync()]);
  if (!scriptAsset.localUri || wasmAsset !== undefined && !wasmAsset.localUri) throw new Error('The trusted connection runtime asset is unavailable.');
  const scriptFile = new File(scriptAsset.localUri), wasmFile = wasmAsset?.localUri == null ? undefined : new File(wasmAsset.localUri);
  if (scriptFile.size > 16_777_216 || (wasmFile?.size ?? 0) > 67_108_864) throw new Error('The trusted connection runtime asset exceeds its budget.');
  const [script, wasm] = await Promise.all([scriptFile.text(), wasmFile?.base64()]);
  return runtimeHtml(script, wasm, listener);
}

function SelectedRuntime({ surface, runtime }: { readonly runtime: MobileLinkspanRuntime; readonly surface: MobileLinkspanSurface }) {
  const view = useRef<Handle | null>(null), [html, setHtml] = useState<string>();
  useEffect(() => {
    let current = true;
    void loadRuntime(surface, false).then(document => {
      if (current) setHtml(document);
    }).catch(() => { if (current) runtime.fail(surface, 'The trusted connection runtime could not be loaded.'); });
    return () => { current = false; view.current?.injectJavaScript('globalThis.jokoLinkspan?.dispose();true;'); };
  }, [runtime, surface]);
  const receive = (event: WebViewMessageEvent) => {
    receiveRuntimeFrame(runtime, surface, event.nativeEvent.data, () => {
      const renderer = view.current;
      if (renderer === null) { runtime.fail(surface); return; }
      runtime.ready(surface, (id, request) => renderer.injectJavaScript(`globalThis.jokoLinkspanRequest(${id},${json(request)});true;`),
        () => renderer.injectJavaScript('globalThis.jokoLinkspan?.dispose();true;'));
    });
  };
  if (html === undefined) return null;
  return <RuntimeWebView ref={view} source={{ html, baseUrl }} onMessage={receive}
    originWhitelist={[baseUrl, 'about:blank']} onShouldStartLoadWithRequest={request => [baseUrl, `${baseUrl}/`, 'about:blank'].includes(request.url)}
    onError={() => runtime.fail(surface)} onContentProcessDidTerminate={() => runtime.fail(surface)}
    onRenderProcessGone={() => { runtime.fail(surface); return true; }}
    javaScriptEnabled domStorageEnabled={false} sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false}
    allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
    setSupportMultipleWindows={false} mixedContentMode="never" scrollEnabled={false} style={styles.runtime} />;
}

function runtimeHtml(script: string, wasm: string | undefined, listener: boolean): string {
  const source = script.replace(/<\/script/giu, '<\\/script');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src https: wss: ws://127.0.0.1:* ws://localhost:* ws://[::1]:*; script-src 'unsafe-inline' 'wasm-unsafe-eval'; worker-src blob:;"></head><body><script>${source}</script><script>
const start=port=>{
const post=value=>port.postMessage(JSON.stringify(value));
const bytes=${wasm === undefined ? 'undefined' : `Uint8Array.from(atob(${json(wasm)}),value=>value.charCodeAt(0))`};
globalThis.jokoLinkspanStart(bytes).then(host=>{
globalThis.jokoLinkspan=host;
globalThis.jokoLinkspanRequest=(id,message)=>Promise.resolve().then(()=>host.request(message)).then(result=>post({type:'result',id,success:true,result}),error=>{const codes=['invalid_argument','cancelled','deadline_exceeded','closed','transport_error','identity_mismatch','authentication_failed','protocol_error','resource_exhausted','unavailable','outcome_unknown'];post({type:'result',id,success:false,code:codes.includes(error?.code)?error.code:'transport_error'});});
${listener ? "port.onmessage=event=>{const {id,request}=JSON.parse(event.data);globalThis.jokoLinkspanRequest(id,request);};" : ""}
post({type:'ready'});
},()=>post({type:'failure'}));
};
${listener ? "window.addEventListener('message',event=>{if(event.data==='notification' && event.ports.length===1)start(event.ports[0]);},{once:true});" : "start(window.ReactNativeWebView);"}
</script></body></html>`;
}

const styles = StyleSheet.create({ host: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 }, runtime: { width: 1, height: 1 } });
