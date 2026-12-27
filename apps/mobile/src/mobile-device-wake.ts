import { useEffect, useRef, useState } from "react";
import { Code } from "@connectrpc/connect";
import { DevicePeerWakeStatus as Status, DevicePresenceState, type Device, type DevicePeerWakeTarget, type WakeDevicePeerResponse } from "@joko/contracts";

const WAKE_WAIT_MS = 60_000;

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

interface WakeScope {
  readonly owner: string;
  readonly abort: AbortController;
  readonly attempts: Map<string, Attempt>;
  targets?: readonly DevicePeerWakeTarget[];
  refresh(manual?: boolean): void;
}

export function useMobileDeviceWake(transport: MobileDeviceWakeTransport | undefined, newId: () => string,
  devices?: readonly Pick<Device, "deviceId" | "presence" | "revoked">[]) {
  const [directory, setDirectory] = useState<{ owner: string; targets?: readonly DevicePeerWakeTarget[]; unsupported?: boolean }>();
  const [clock, setClock] = useState(Date.now);
  const [revision, setRevision] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const owner = transport?.ownerKey;
  const liveTransport = useRef(transport);
  liveTransport.current = transport;
  const lifetime = useRef<WakeScope | undefined>(undefined);
  const paused = useRef(new Map<string, Map<string, Attempt>>());
  useEffect(() => {
    setDirectory(undefined);
    setRefreshing(false);
    if (!owner) return;
    const abort = new AbortController();
    const attempts = paused.current.get(owner) ?? new Map<string, Attempt>();
    paused.current.delete(owner);
    const scope: WakeScope = { owner, abort, attempts, refresh: manual => { void refresh(manual); } };
    lifetime.current = scope;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let listing: AbortController | undefined;
    const refresh = async (manual = false) => {
      const currentTransport = liveTransport.current;
      if (!currentTransport || currentTransport.ownerKey !== owner || abort.signal.aborted || !currentTransport.isCurrent()) return;
      clearTimeout(timer);
      listing?.abort();
      const request = listing = new AbortController();
      if (manual) {
        setRefreshing(true);
        for (const [id, attempt] of attempts) {
          if (attempt.status === Status.SENT && attempt.nextRequestAt !== undefined && attempt.nextRequestAt <= Date.now()) attempts.delete(id);
        }
      }
      try {
        const targets = await currentTransport.list(AbortSignal.any([abort.signal, request.signal, AbortSignal.timeout(8_000)]));
        if (request.signal.aborted || abort.signal.aborted || !currentTransport.isCurrent()) return;
        scope.targets = targets;
        setDirectory({ owner, targets, unsupported: targets === undefined });
        setClock(Date.now());
        if (targets === undefined) return;
        for (const [id, attempt] of attempts) {
          if (attempt.status === Status.ONLINE || !targets.some(target => target.deviceId === id && target.status !== Status.ONLINE)) attempts.delete(id);
        }
      } catch {
        if (request.signal.aborted || abort.signal.aborted || liveTransport.current?.ownerKey !== owner) return;
      } finally {
        if (!request.signal.aborted && !abort.signal.aborted) setRefreshing(false);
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
      if (attempts.size > 0) paused.current.set(owner, attempts);
      lifetime.current = undefined;
    };
  }, [owner]);

  const targets = directory?.owner === owner ? directory?.targets : undefined;
  const active = lifetime.current?.owner === owner ? lifetime.current : undefined;
  const previousOnline = useRef(new Set<string>());
  useEffect(() => {
    const online = new Set(devices?.filter(device => !device.revoked && device.presence === DevicePresenceState.ONLINE)
      .map(device => device.deviceId));
    const previous = previousOnline.current;
    previousOnline.current = online;
    if (!active || active.abort.signal.aborted) return;
    for (const id of online) {
      const attempt = active.attempts.get(id);
      if (!previous.has(id) && attempt && (attempt.status === undefined || attempt.status === Status.SENT)) {
        active.refresh();
        return;
      }
    }
  }, [active, devices]);
  // A slow or unreachable directory must not keep a sent packet in "waiting" forever.
  useEffect(() => {
    if (!active) return;
    let deadline = Infinity;
    for (const attempt of active.attempts.values()) {
      if (attempt.nextRequestAt !== undefined && attempt.nextRequestAt > clock) deadline = Math.min(deadline, attempt.nextRequestAt);
    }
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [active, clock, revision]);
  const status = (id: string) => {
    const target = targets?.find(candidate => candidate.deviceId === id);
    if (!target) return;
    const attempt = active?.attempts.get(id);
    if (target.status === Status.ONLINE || attempt?.status === Status.ONLINE) return { status: Status.ONLINE, busy: false, canWake: false };
    const waiting = attempt?.nextRequestAt !== undefined && clock < attempt.nextRequestAt;
    const busy = attempt !== undefined && attempt.status === undefined;
    const canWake = !busy && !waiting && !attempt?.needsUpdate && (target.status === Status.READY || attempt?.status === Status.OUTCOME_UNKNOWN);
    return { status: waiting ? attempt.status! : attempt?.status === Status.OUTCOME_UNKNOWN ? attempt.status : target.status,
      busy, canWake, timedOut: attempt?.status === Status.SENT && !waiting,
      checking: attempt?.checking, missing: attempt?.missing, needsUpdate: attempt?.needsUpdate };
  };
  return {
    unsupported: directory?.owner === owner && directory?.unsupported === true,
    refreshing,
    refresh: () => active?.refresh(true),
    status,
    async wake(id: string) {
      if (!transport?.isCurrent() || !active || active.abort.signal.aborted || lifetime.current !== active
        || active.targets !== targets || !status(id)?.canWake) return;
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
        if (result.status === Status.ONLINE) {
          active.attempts.set(id, { requestId, status: Status.ONLINE });
          active.refresh();
          return;
        }
        const at = Date.now();
        const wait = result.status === Status.SENT ? WAKE_WAIT_MS : result.status === Status.RATE_LIMITED ? result.retryAfterMs : 5_000;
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
