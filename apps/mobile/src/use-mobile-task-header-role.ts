import { entryTransportUnavailable } from "@joko/connection-transport/entries";
import { useCallback, useEffect, useState } from "react";
import { AppState } from "./mobile-app-state";
import type { MobileTaskHeaderRole } from "./mobile-task-header-role";

const HEADER_ROLE_RETRY_DELAYS_MS = [900, 2_500] as const;

export interface MobileTaskHeaderRoleClient {
  readTaskHeaderRole(sourceKey: string, signal: AbortSignal): Promise<MobileTaskHeaderRole>;
}
export function useMobileTaskHeaderRole(client: MobileTaskHeaderRoleClient, sourceKey: string | undefined) {
  const [attempt, setAttempt] = useState(0);
  const [observed, setObserved] = useState<{ readonly key: string; readonly role?: MobileTaskHeaderRole; readonly failed: boolean }>();
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    const active = (): boolean => !controller.signal.aborted && AppState.currentState === "active";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const retire = (): void => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") { setAttempt(value => value + 1); return; }
      retire();
      setObserved(undefined);
    });
    if (sourceKey && active()) {
      setObserved({ key: sourceKey, failed: false });
      const read = (): void => {
        if (!active()) return;
        void client.readTaskHeaderRole(sourceKey, controller.signal).then(role => {
          if (!active()) return;
          failures = 0;
          setObserved({ key: sourceKey, role, failed: false });
          timer = setTimeout(read, 5_000);
        }, (error: unknown) => {
          if (!active()) return;
          setObserved({ key: sourceKey, failed: true });
          if (!entryTransportUnavailable(error)) return;
          const delay = HEADER_ROLE_RETRY_DELAYS_MS[failures++];
          if (delay !== undefined) timer = setTimeout(read, delay);
        });
      };
      read();
    } else setObserved(undefined);
    return () => { retire(); subscription.remove(); };
  }, [client, sourceKey, attempt]);
  return { role: observed?.key === sourceKey ? observed?.role : undefined,
    failed: observed?.key === sourceKey && observed?.failed === true, retry };
}
