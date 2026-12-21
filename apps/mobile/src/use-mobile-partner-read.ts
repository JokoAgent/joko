import { useEffect, useMemo, useRef, useState } from "react";
import { entryTransportUnavailable } from "@joko/connection-transport/entries";
import type { Event } from "@joko/contracts";
import { readMobileDirectory } from "./mobile-directory-read-recovery";
import type { MobilePartnerDirectoryProfile } from "./mobile-partner-directory";
import { mobilePartnerVisibleReply, type MobilePartnerConversationTransport,
  type MobilePartnerVisibleReply } from "./mobile-partner-conversation";

const IDENTITY_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 3_000] as const;

interface ReadState {
  readonly ownerKey?: string;
  readonly partner?: MobilePartnerDirectoryProfile;
  readonly resolved?: boolean;
  readonly failed: boolean;
}

interface ReadFlight {
  readonly ownerKey: string;
  readonly controller: AbortController;
  committed: bigint;
  pending?: MobilePartnerVisibleReply;
  running: boolean;
  failed: boolean;
}

export function useMobilePartnerIdentity(transport: MobilePartnerConversationTransport | undefined) {
  const [state, setState] = useState<ReadState>({ failed: false });
  const [attempt, setAttempt] = useState(0);
  const contextRef = useRef({ transport }); contextRef.current = { transport };
  const partner = state.ownerKey === transport?.ownerKey ? state.partner : undefined;

  useEffect(() => {
    setState({ ownerKey: transport?.ownerKey, failed: false });
    if (!transport) return;
    const ownerKey = transport.ownerKey;
    let flight: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    // Both ordinary tasks and Partner conversations need this lookup before
    // showing messages. Only repeat the lookup, never a read acknowledgement.
    const resolve = (): void => {
      if (contextRef.current.transport?.ownerKey !== ownerKey) return;
      const request = new AbortController();
      flight = request;
      void readMobileDirectory(request.signal, () => transport.resolve(request.signal)).then(resolved => {
        if (request.signal.aborted || contextRef.current.transport?.ownerKey !== ownerKey) return;
        setState({ ownerKey, partner: resolved, failed: false, resolved: true });
      }, (error: unknown) => {
        if (request.signal.aborted || contextRef.current.transport?.ownerKey !== ownerKey) return;
        request.abort();
        setState({ ownerKey, failed: true });
        const delay = IDENTITY_RETRY_DELAYS_MS[failures++];
        if (delay !== undefined && entryTransportUnavailable(error)) timer = setTimeout(resolve, delay);
      });
    };
    resolve();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      flight?.abort();
    };
  }, [transport?.ownerKey, attempt]);

  return { partner, ready: transport === undefined || state.ownerKey === transport.ownerKey && state.resolved === true,
    failed: state.ownerKey === transport?.ownerKey && state.failed, retrySequence: attempt,
    retry: () => setAttempt((value) => value + 1) };
}

export function useMobilePartnerRead(transport: MobilePartnerConversationTransport | undefined,
  identity: ReturnType<typeof useMobilePartnerIdentity>, events: readonly Event[], generation: bigint,
  visibleMessageIds: ReadonlySet<string>, enabled: boolean) {
  const [state, setState] = useState<ReadState>({ failed: false });
  const [pulse, setPulse] = useState(0);
  const flightRef = useRef<ReadFlight | undefined>(undefined);
  const partner = state.ownerKey === transport?.ownerKey && state.partner?.revision === identity.partner?.revision
    ? state.partner ?? identity.partner : identity.partner;
  const failed = identity.failed || state.ownerKey === transport?.ownerKey && state.failed;
  const contextRef = useRef({ transport, enabled, visibleMessageIds, partner });
  contextRef.current = { transport, enabled, visibleMessageIds, partner };
  const reply = useMemo(() => transport === undefined ? undefined
    : mobilePartnerVisibleReply(events, transport.sessionId, generation, visibleMessageIds),
  [events, generation, transport?.sessionId, visibleMessageIds]);
  useEffect(() => {
    flightRef.current?.controller.abort(); flightRef.current = undefined;
    setState({ ownerKey: transport?.ownerKey, failed: false });
    return () => { flightRef.current?.controller.abort(); };
  }, [transport?.ownerKey, identity.retrySequence]);

  useEffect(() => {
    if (!enabled || !transport) {
      flightRef.current?.controller.abort();
      flightRef.current = undefined;
      return;
    }
    if (!partner || !reply || failed || !identity.ready) return;
    let flight = flightRef.current;
    if (!flight || flight.ownerKey !== transport.ownerKey || flight.controller.signal.aborted) {
      flight = { ownerKey: transport.ownerKey, controller: new AbortController(),
        committed: partner.activity.readThroughCursor, running: false, failed: false };
      flightRef.current = flight;
    }
    flight.committed = flight.committed > partner.activity.readThroughCursor
      ? flight.committed : partner.activity.readThroughCursor;
    if (reply.cursor > flight.committed) flight.pending = reply;
    if (flight.running || flight.failed || !flight.pending || flight.pending.cursor <= flight.committed) return;
    const currentFlight = flight;
    const visible = (candidate: MobilePartnerVisibleReply): boolean => !currentFlight.controller.signal.aborted
      && contextRef.current.enabled && contextRef.current.transport?.ownerKey === currentFlight.ownerKey
      && contextRef.current.partner?.partnerId === partner.partnerId
      && contextRef.current.visibleMessageIds.has(candidate.messageId);
    currentFlight.running = true;
    void (async () => {
      while (currentFlight.pending && currentFlight.pending.cursor > currentFlight.committed) {
        const requested = currentFlight.pending;
        if (!visible(requested)) return;
        const current = contextRef.current;
        const activity = await current.transport!.acknowledge(current.partner!, requested,
          currentFlight.controller.signal, () => visible(requested));
        if (!visible(requested)) return;
        currentFlight.committed = activity.readThroughCursor > currentFlight.committed
          ? activity.readThroughCursor : currentFlight.committed;
        setState((previous) => previous.ownerKey !== currentFlight.ownerKey ? previous
          : { ...previous, failed: false, partner: { ...(previous.partner ?? current.partner!), activity } });
      }
    })().catch(() => {
      if (currentFlight.pending && visible(currentFlight.pending)) {
        currentFlight.failed = true;
        setState((previous) => previous.ownerKey === currentFlight.ownerKey ? { ...previous, failed: true } : previous);
      }
    }).finally(() => {
      currentFlight.running = false;
      if (!currentFlight.failed && currentFlight.pending && visible(currentFlight.pending)
        && currentFlight.pending.cursor > currentFlight.committed) setPulse((value) => value + 1);
    });
  }, [enabled, partner, pulse, reply, failed, identity.ready, transport?.ownerKey]);

  return { partner, ready: identity.ready, failed, retry: identity.retry };
}
