import { useEffect, useRef, useState } from "react";
import { Code } from "@connectrpc/connect";
import { DevicePeerWakeStatus as Status, type DevicePeerWakeTarget, type WakeDevicePeerResponse } from "@joko/contracts";

export interface MobileDeviceWakeTransport {
  readonly ownerKey: string;
  isCurrent(): boolean;
  list(signal: AbortSignal): Promise<readonly DevicePeerWakeTarget[] | undefined>;
  wake(deviceId: string, requestId: string, signal: AbortSignal): Promise<WakeDevicePeerResponse>;
  read(deviceId: string, requestId: string, signal: AbortSignal): Promise<WakeDevicePeerResponse | undefined>;
}

interface Attempt {
  readonly requestId: string;
  readonly status?: Status;
  readonly nextRequestAt?: number;
  readonly missing?: boolean;
  readonly needsUpdate?: boolean;
  readonly checking?: boolean;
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
    setDirectory(undefined);
    if (!owner) return;
    const abort = new AbortController();
    const attempts = lifetime.current?.owner === owner ? lifetime.current.attempts : new Map<string, Attempt>();
    const scope = { owner, abort, attempts };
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
    return () => {
      abort.abort();
      clearTimeout(timer);
      // Leaving the device pages or losing foreground can interrupt a reply
      // after the packet was sent. Only a read may resolve that uncertainty.
      for (const [id, attempt] of attempts) {
        if (attempt.status === undefined) attempts.set(id, { requestId: attempt.requestId, status: Status.OUTCOME_UNKNOWN });
      }
    };
  }, [owner]);

  const targets = directory?.owner === owner ? directory?.targets : undefined;
  const active = lifetime.current?.owner === owner ? lifetime.current : undefined;
  const status = (id: string) => {
    const target = targets?.find(candidate => candidate.deviceId === id);
    if (!target || target.status === Status.ONLINE) return target && { status: target.status, busy: false, canWake: false };
    const attempt = active?.attempts.get(id);
    const waiting = attempt?.nextRequestAt !== undefined && clock < attempt.nextRequestAt;
    const busy = attempt !== undefined && attempt.status === undefined;
    const canWake = !busy && !waiting && !attempt?.needsUpdate && (target.status === Status.READY || attempt?.status === Status.OUTCOME_UNKNOWN);
    return { status: waiting ? attempt.status! : attempt?.status === Status.OUTCOME_UNKNOWN ? attempt.status : target.status,
      busy, canWake, checking: attempt?.checking, missing: attempt?.missing, needsUpdate: attempt?.needsUpdate };
  };
  return {
    unsupported: directory?.owner === owner && directory?.unsupported === true,
    status,
    async wake(id: string) {
      if (!transport?.isCurrent() || !active || active.abort.signal.aborted || lifetime.current !== active || !status(id)?.canWake) return;
      const previous = active.attempts.get(id);
      const checking = previous?.status === Status.OUTCOME_UNKNOWN;
      const requestId = checking || previous?.missing ? previous.requestId : newId();
      const pending = { requestId, checking };
      active.attempts.set(id, pending);
      const current = () => !active.abort.signal.aborted && transport.isCurrent() && lifetime.current === active
        && active.attempts.get(id) === pending;
      setRevision(value => value + 1);
      try {
        const signal = AbortSignal.any([active.abort.signal, AbortSignal.timeout(15_000)]);
        const result = checking ? await transport.read(id, requestId, signal) : await transport.wake(id, requestId, signal);
        if (!current()) return;
        if (!result) {
          active.attempts.set(id, { requestId, status: Status.READY, missing: true });
          return;
        }
        const at = Date.now();
        const wait = result.status === Status.SENT ? 30_000 : result.status === Status.RATE_LIMITED ? result.retryAfterMs : 5_000;
        active.attempts.set(id, { requestId, status: result.status, nextRequestAt: at + wait });
        setClock(at);
      } catch (error) {
        if (current()) active.attempts.set(id, { requestId, status: Status.OUTCOME_UNKNOWN,
          needsUpdate: (error as { code?: number } | null)?.code === Code.Unimplemented });
      } finally {
        if (!active.abort.signal.aborted && transport.isCurrent() && lifetime.current === active) setRevision(value => value + 1);
      }
    }
  };
}
