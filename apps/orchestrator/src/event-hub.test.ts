import type { EventEnvelope } from "@joko/core/events";
import { expect, it } from "vitest";
import { DurableEventHub } from "./event-hub.js";

it("continues from the durable cursor when a session append overlaps its first read", async () => {
  const rows: EventEnvelope[] = [];
  let firstRead!: () => void;
  let releaseFirstRead!: () => void;
  const readingFirstPage = new Promise<void>(resolve => { firstRead = resolve; });
  const continueFirstRead = new Promise<void>(resolve => { releaseFirstRead = resolve; });
  let readingInitialPage = true;
  const hub = new DurableEventHub({
    appendEvent: async event => {
      const sequence = BigInt(rows.length + 1);
      const saved = { ...event, sequence, revision: sequence };
      rows.push(saved);
      return saved;
    },
    listEvents: async (cursor, limit, sessionId) => {
      const page = rows.filter(row => row.sequence > cursor && (sessionId === undefined || row.sessionId === sessionId)).slice(0, limit);
      if (readingInitialPage) {
        readingInitialPage = false;
        firstRead();
        await continueFirstRead;
      }
      return page;
    },
    oldestEventSequence: async () => rows[0]?.sequence
  });
  const abort = new AbortController();
  const feed = hub.watch(0n, { sessionId: "task", signal: abort.signal });
  const first = feed.next();
  await readingFirstPage;
  const saved = await hub.publish({ id: "event", backendId: "engine", targetId: "workspace", sessionId: "task",
    emittedAt: 1, generation: 1, traceId: "trace", payload: { type: "session_changed" } });
  releaseFirstRead();
  expect(await first).toEqual({ value: saved, done: false });
  const reading = feed.next();
  abort.abort();
  await expect(reading).resolves.toMatchObject({ done: true });
});
