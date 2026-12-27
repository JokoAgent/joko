import { useEffect, useMemo, useRef, useState } from "react";
import { Code, ConnectError, type Client } from "@connectrpc/connect";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { ExtensionLiveScreen, ExtensionService } from "@joko/contracts";
import type { MobilePlainStorageDriver } from "./connection-storage";
import { AppState } from "./mobile-app-state";

export type MobileExtensionLiveScreenApi = Pick<Client<typeof ExtensionService>,
  "listExtensionLiveScreens" | "openExtensionLiveScreen" | "watchExtensionLiveScreen" | "sendExtensionLiveScreenInput" | "closeExtensionLiveScreen">;

export interface MobileTaskLiveScreenSource {
  readonly ownerKey: string;
  readonly sessionId: string;
  readonly generation: bigint;
  readonly api: MobileExtensionLiveScreenApi;
  readonly assertCurrent: () => void;
  readonly presentationScope: string;
  readonly canContinuePresentation: () => boolean;
}

export function mobileLiveScreenKey(screen: ExtensionLiveScreen): string {
  return JSON.stringify([screen.extensionId, screen.extensionRevision?.value.toString(), screen.screenId]);
}

let preferenceWrites = Promise.resolve();

/** An inline playback preference, never an input or a background authority. */
export function usePluginScreenPresentationPreference(scope: string, screen: string,
  storage?: Pick<MobilePlainStorageDriver, "getItem" | "setItem">) {
  const [enabled, setEnabled] = useState(false);
  const edited = useRef(false);
  const key = useMemo(() => "joko.mobile.plugin-screen-pip.v1."
    + bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([scope, screen])))), [scope, screen]);
  useEffect(() => {
    let active = true;
    if (storage) void preferenceWrites.then(() => storage.getItem(key)).then(value => {
      if (active && !edited.current && value === "true") setEnabled(true);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [storage, key]);
  return {
    enabled,
    change(value: boolean, persist = true) {
      edited.current = true;
      setEnabled(value);
      if (storage && persist) {
        preferenceWrites = preferenceWrites.then(() => storage.setItem(key, String(value))).catch(() => undefined);
      }
    }
  };
}

export function useMobileExtensionLiveScreens(source: MobileTaskLiveScreenSource | undefined): readonly ExtensionLiveScreen[] {
  const [discovery, setDiscovery] = useState<{ ownerKey: string; screens: readonly ExtensionLiveScreen[] }>();
  const current = useRef(source);
  current.current = source;
  const key = source?.ownerKey;
  useEffect(() => {
    if (!key || !current.current) { setDiscovery(undefined); return; }
    const owner = current.current;
    let active = (AppState.currentState ?? "active") === "active";
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    let failures = 0;
    const suspend = () => {
      clearTimeout(timer);
      request?.abort();
      request = undefined;
    };
    const refresh = async () => {
      if (!active || stopped || request) return;
      const controller = new AbortController();
      request = controller;
      let delay: number;
      try {
        owner.assertCurrent();
        const { screens } = await owner.api.listExtensionLiveScreens({ sessionId: owner.sessionId }, {
          signal: controller.signal, timeoutMs: 6_000
        });
        if (controller.signal.aborted) return;
        owner.assertCurrent();
        const available = screens.filter(screen => screen.extensionRevision?.value !== undefined);
        setDiscovery({ ownerKey: key, screens: available });
        failures = 0;
        delay = available.length ? 15_000 : 30_000;
      } catch (error) {
        if (controller.signal.aborted) return;
        setDiscovery(undefined);
        const code = ConnectError.from(error).code;
        if (code === Code.Unimplemented || code === Code.PermissionDenied || code === Code.Unauthenticated) {
          stopped = true;
          return;
        }
        delay = Math.min(120_000, 15_000 * 2 ** failures);
        failures++;
      } finally {
        if (request === controller) request = undefined;
      }
      timer = setTimeout(() => { void refresh(); }, delay);
    };
    const subscription = AppState.addEventListener("change", value => {
      const next = value === "active";
      if (active === next) return;
      active = next;
      if (!active) {
        suspend();
        setDiscovery(undefined);
        return;
      }
      failures = 0;
      void refresh();
    });
    void refresh();
    return () => { stopped = true; subscription.remove(); suspend(); };
  }, [key]);
  return discovery?.ownerKey === key ? discovery?.screens ?? [] : [];
}
