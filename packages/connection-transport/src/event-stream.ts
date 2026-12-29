import type { MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { EventService, type StreamEventsRequestSchema, type StreamEventsResponse } from "@joko/contracts";

const EVENT_STREAM_READY_MS = 15_000;
// Allow two missed 15 s Host pulses and five seconds of scheduling jitter.
const EVENT_STREAM_SILENCE_MS = 35_000;
type StreamRequest = MessageInitShape<typeof StreamEventsRequestSchema>;

/** Time only the wait for a remote frame. Processing a yielded Event is owned by
 * the caller and can legitimately pause reads while it refreshes a snapshot. */
export async function* streamLiveEvents(transport: Transport, scope: StreamRequest["scope"],
  afterCursor: StreamRequest["afterCursor"], signal?: AbortSignal): AsyncGenerator<StreamEventsResponse> {
  signal?.throwIfAborted();
  const liveness = new AbortController();
  const attempt = signal ? AbortSignal.any([signal, liveness.signal]) : liveness.signal;
  const timeout = new ConnectError("The node stopped sending event stream frames.", Code.Unavailable);
  const expire = () => liveness.abort(timeout);
  let deadline = setTimeout(expire, EVENT_STREAM_READY_MS);
  try {
    for await (const response of createClient(EventService, transport).streamEvents({ scope, afterCursor, idleHeartbeat: true }, { signal: attempt })) {
      clearTimeout(deadline);
      attempt.throwIfAborted();
      if (response.idleHeartbeat && response.event) throw new ConnectError("A heartbeat cannot carry a durable event.", Code.DataLoss);
      yield response;
      // The Host replays durable events before sending its first idle pulse.
      deadline = setTimeout(expire, EVENT_STREAM_SILENCE_MS);
    }
    if (liveness.signal.reason === timeout && !signal?.aborted) throw timeout;
  } catch (error) {
    if (liveness.signal.reason === timeout && !signal?.aborted) throw timeout;
    throw error;
  } finally {
    clearTimeout(deadline);
    liveness.abort();
  }
}
