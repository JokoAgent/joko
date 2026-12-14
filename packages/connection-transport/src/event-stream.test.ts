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

it("negotiates remote heartbeats, times out a silent stream and leaves its durable cursor alone", async () => {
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
  await vi.advanceTimersByTimeAsync(45_000);
  await silent;
  expect(request).toHaveBeenCalledOnce();
});

it("keeps an idle legacy Host connected and cancels it through the caller's signal", async () => {
  vi.useFakeTimers();
  const stop = new AbortController();
  const transport = createRouterTransport(router => router.service(EventService, {
    async *streamEvents(_input, context) {
      yield {};
      await waitForAbort(context.signal);
    }
  }));
  const stream = streamLiveEvents(transport, ownerScope, undefined, stop.signal);
  expect(await stream.next()).toMatchObject({ done: false, value: { idleHeartbeat: false } });
  const finished = vi.fn();
  const idle = stream.next().then(finished, finished);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(finished).not.toHaveBeenCalled();
  stop.abort();
  await idle;
  expect(finished).toHaveBeenCalledOnce();
});
