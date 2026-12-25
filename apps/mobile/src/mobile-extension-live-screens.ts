import { useEffect, useRef, useState } from "react";
import { Code, ConnectError, type Client } from "@connectrpc/connect";
import type { ExtensionLiveScreen, ExtensionService } from "@joko/contracts";

export type MobileExtensionLiveScreenApi = Pick<Client<typeof ExtensionService>,
  "listExtensionLiveScreens" | "openExtensionLiveScreen" | "watchExtensionLiveScreen" | "sendExtensionLiveScreenInput" | "closeExtensionLiveScreen">;

export interface MobileTaskLiveScreenSource {
  readonly ownerKey: string;
  readonly sessionId: string;
  readonly generation: bigint;
  readonly api: MobileExtensionLiveScreenApi;
  readonly assertCurrent: () => void;
}

export function mobileLiveScreenKey(screen: ExtensionLiveScreen): string {
  return JSON.stringify([screen.extensionId, screen.extensionRevision?.value.toString(), screen.screenId]);
}

export function useMobileExtensionLiveScreens(source: MobileTaskLiveScreenSource | undefined): readonly ExtensionLiveScreen[] {
  const [discovery, setDiscovery] = useState<{ ownerKey: string; screens: readonly ExtensionLiveScreen[] }>();
  const current = useRef(source);
  current.current = source;
  const key = source?.ownerKey;
  useEffect(() => {
    if (!key || !current.current) { setDiscovery(undefined); return; }
    const owner = current.current, controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const refresh = async () => {
      try {
        owner.assertCurrent();
        const { screens } = await owner.api.listExtensionLiveScreens({ sessionId: owner.sessionId }, {
          signal: controller.signal, timeoutMs: 6_000
        });
        if (controller.signal.aborted) return;
        owner.assertCurrent();
        setDiscovery({ ownerKey: key, screens: screens.filter(screen => screen.extensionRevision?.value !== undefined) });
        failures = 0;
      } catch (error) {
        if (controller.signal.aborted) return;
        setDiscovery(undefined);
        const code = ConnectError.from(error).code;
        if (code === Code.Unimplemented || code === Code.PermissionDenied || code === Code.Unauthenticated) return;
        failures++;
      }
      timer = setTimeout(() => { void refresh(); }, Math.min(60_000, 4_000 * 2 ** failures));
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [key]);
  return discovery?.ownerKey === key ? discovery?.screens ?? [] : [];
}
