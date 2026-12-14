import type { MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { EventService, type StreamEventsRequestSchema, type StreamEventsResponse } from "@joko/contracts";

const EVENT_STREAM_SILENCE_MS = 45_000;
type StreamRequest = MessageInitShape<typeof StreamEventsRequestSchema>;

/** Time only the wait for a remote frame. Processing a yielded Event is owned by
 * the caller and can legitimately pause reads while it refreshes a snapshot. */
export async function* streamLiveEvents(transport: Transport, scope: StreamRequest["scope"],
  afterCursor: StreamRequest["afterCursor"], signal?: AbortSignal): AsyncGenerator<StreamEventsResponse> {
  signal?.throwIfAborted();
  const liveness = new AbortController();
  const attempt = signal ? AbortSignal.any([signal, liveness.signal]) : liveness.signal;
  const timeout = new ConnectError("The node stopped sending event stream frames.", Code.Unavailable);
  const arm = () => setTimeout(() => liveness.abort(timeout), EVENT_STREAM_SILENCE_MS);
  let deadline: ReturnType<typeof setTimeout> | undefined = arm(), negotiated = false;
  try {
    for await (const response of createClient(EventService, transport).streamEvents({ scope, afterCursor, idleHeartbeat: true }, { signal: attempt })) {
      clearTimeout(deadline);
      if (response.idleHeartbeat && response.event) throw new ConnectError("A heartbeat cannot carry a durable event.", Code.DataLoss);
      negotiated ||= response.idleHeartbeat === true;
      yield response;
      // Older v1 Hosts ignore the request field. Once heard, their idle
      // streams retain the original behavior until the transport closes.
      if (negotiated) deadline = arm();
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
