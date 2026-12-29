import { Code, createRouterTransport } from "@connectrpc/connect";
import { EventService } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { streamLiveEvents } from "./event-stream.js";

const ownerScope = { kind: { case: "owner" as const, value: {} } };

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
}

afterEach(() => vi.useRealTimers());

it("requests remote heartbeats, times out a silent stream and leaves its durable cursor alone", async () => {
  vi.useFakeTimers();
  const request = vi.fn();
  const transport = createRouterTransport(router => router.service(EventService, {
    async *streamEvents(input, context) {
      request(input);
      yield { idleHeartbeat: true };
      await new Promise(resolve => setTimeout(resolve, 15_000));
      yield { idleHeartbeat: true };
      await waitForAbort(context.signal);
    }
  }));
  const cursor = { generation: 3n, sequence: 10n, opaqueToken: "resume" };
  const stream = streamLiveEvents(transport, ownerScope, { ...cursor, $typeName: "joko.v1.EventCursor" });
  expect((await stream.next()).value).toMatchObject({ idleHeartbeat: true });
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ idleHeartbeat: true, afterCursor: expect.objectContaining(cursor) }));
  // The reader can be suspended while committing its own durable projection.
  await vi.advanceTimersByTimeAsync(60_000);
  const heartbeat = stream.next();
  await vi.advanceTimersByTimeAsync(15_000);
  const pulse = await heartbeat;
  expect(pulse).toMatchObject({ done: false, value: { idleHeartbeat: true } });
  expect(pulse.value?.event).toBeUndefined();
  const silent = expect(stream.next()).rejects.toMatchObject({ code: Code.Unavailable });
  await vi.advanceTimersByTimeAsync(35_000);
  await silent;
  expect(request).toHaveBeenCalledOnce();
});

it.each([false, true])("expires a stalled read before the first heartbeat (replaying %s)", async replay => {
  vi.useFakeTimers();
  const ended = vi.fn();
  const transport = createRouterTransport(router => router.service(EventService, {
    async *streamEvents(_input, context) {
      if (replay) yield { event: { eventId: "replayed", cursor: { generation: 1n, sequence: 12n } } };
      await waitForAbort(context.signal);
      ended();
    }
  }));
  const stream = streamLiveEvents(transport, ownerScope, undefined);
  if (replay) {
    expect((await stream.next()).value?.event?.eventId).toBe("replayed");
    await vi.advanceTimersByTimeAsync(60_000);
  }
  const silent = expect(stream.next()).rejects.toMatchObject({ code: Code.Unavailable });
  await vi.advanceTimersByTimeAsync((replay ? 35_000 : 15_000) - 1);
  expect(ended).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(ended).toHaveBeenCalledOnce();
  await silent;
});

it("cancels a replay through the caller's signal before the deadline", async () => {
  vi.useFakeTimers();
  const stop = new AbortController();
  const transport = createRouterTransport(router => router.service(EventService, {
    async *streamEvents(_input, context) {
      yield { event: { eventId: "replayed" } };
      await waitForAbort(context.signal);
    }
  }));
  const stream = streamLiveEvents(transport, ownerScope, undefined, stop.signal);
  expect(await stream.next()).toMatchObject({ done: false, value: { event: { eventId: "replayed" } } });
  const finished = vi.fn();
  const idle = stream.next().then(finished, finished);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(finished).not.toHaveBeenCalled();
  stop.abort();
  await idle;
  expect(finished).toHaveBeenCalledOnce();
  expect(finished).not.toHaveBeenCalledWith(expect.objectContaining({ code: Code.Unavailable }));
  expect(vi.getTimerCount()).toBe(0);
});
