import { useEffect, useRef, useState } from "react";
import { DevicePeerWakeStatus as Status, type DevicePeerWakeTarget, type WakeDevicePeerResponse } from "@joko/contracts";

export interface MobileDeviceWakeTransport {
  readonly ownerKey: string;
  isCurrent(): boolean;
  list(signal: AbortSignal): Promise<readonly DevicePeerWakeTarget[] | undefined>;
  wake(deviceId: string, requestId: string, signal: AbortSignal): Promise<WakeDevicePeerResponse>;
}

interface Attempt {
  readonly requestId: string;
  readonly status?: Status;
  readonly nextRequestAt?: number;
}

export function useMobileDeviceWake(transport: MobileDeviceWakeTransport | undefined, newId: () => string) {
  const [directory, setDirectory] = useState<{ owner: string; targets?: readonly DevicePeerWakeTarget[]; unsupported?: boolean }>();
  const [clock, setClock] = useState(Date.now);
  const [, setRevision] = useState(0);
  const owner = transport?.ownerKey;
  const liveTransport = useRef(transport);
  liveTransport.current = transport;
  const lifetime = useRef<{ owner: string; abort: AbortController; attempts: Map<string, Attempt> } | undefined>(undefined);
  useEffect(() => {
    if (!owner) return;
    const abort = new AbortController();
    const scope = { owner, abort, attempts: new Map<string, Attempt>() };
    lifetime.current = scope;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const currentTransport = liveTransport.current;
      if (!currentTransport || currentTransport.ownerKey !== owner || abort.signal.aborted) return;
      try {
        const targets = await currentTransport.list(AbortSignal.any([abort.signal, AbortSignal.timeout(8_000)]));
        if (abort.signal.aborted || !currentTransport.isCurrent()) return;
        setDirectory({ owner, targets, unsupported: targets === undefined });
        setClock(Date.now());
        if (targets === undefined) return;
        for (const id of scope.attempts.keys()) {
          if (!targets.some(target => target.deviceId === id && target.status !== Status.ONLINE)) scope.attempts.delete(id);
        }
      } catch {
        if (abort.signal.aborted || liveTransport.current?.ownerKey !== owner) return;
      }
      timer = setTimeout(() => { void refresh(); }, 5_000);
    };
    void refresh();
    return () => { abort.abort(); clearTimeout(timer); if (lifetime.current === scope) lifetime.current = undefined; };
  }, [owner]);

  const targets = directory?.owner === owner ? directory?.targets : undefined;
  const active = lifetime.current?.owner === owner ? lifetime.current : undefined;
  const status = (id: string) => {
    const target = targets?.find(candidate => candidate.deviceId === id);
    if (!target || target.status === Status.ONLINE) return target && { status: target.status, busy: false, canWake: false };
    const attempt = active?.attempts.get(id);
    const waiting = attempt?.nextRequestAt !== undefined && clock < attempt.nextRequestAt;
    const busy = attempt !== undefined && attempt.status === undefined;
    const canWake = !busy && !waiting && (target.status === Status.READY || attempt?.status === Status.OUTCOME_UNKNOWN);
    return { status: waiting ? attempt.status! : attempt?.status === Status.OUTCOME_UNKNOWN ? attempt.status : target.status, busy, canWake };
  };
  return {
    unsupported: directory?.owner === owner && directory?.unsupported === true,
    status,
    async wake(id: string) {
      if (!transport?.isCurrent() || !active || !status(id)?.canWake) return;
      const previous = active.attempts.get(id);
      const requestId = previous?.status === Status.OUTCOME_UNKNOWN ? previous.requestId : newId();
      active.attempts.set(id, { requestId });
      setRevision(value => value + 1);
      try {
        const result = await transport.wake(id, requestId, AbortSignal.any([active.abort.signal, AbortSignal.timeout(15_000)]));
        if (!transport.isCurrent() || lifetime.current !== active) return;
        const at = Date.now();
        const wait = result.status === Status.SENT ? 30_000 : result.status === Status.RATE_LIMITED ? result.retryAfterMs : 5_000;
        active.attempts.set(id, { requestId, status: result.status, nextRequestAt: at + wait });
        setClock(at);
      } catch {
        if (transport.isCurrent() && lifetime.current === active) active.attempts.set(id, { requestId, status: Status.OUTCOME_UNKNOWN });
      } finally {
        if (transport.isCurrent() && lifetime.current === active) setRevision(value => value + 1);
      }
    }
  };
}
