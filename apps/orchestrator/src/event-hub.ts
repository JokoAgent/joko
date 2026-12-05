import type { EventEnvelope } from "@joko/core/events";

export interface EventRepository {
  appendEvent(event: Omit<EventEnvelope, "sequence" | "revision">): Promise<EventEnvelope>;
  listEvents(afterSequence: bigint, limit: number, sessionId?: string): Promise<readonly EventEnvelope[]>;
  oldestEventSequence(): Promise<bigint | undefined>;
}

interface Subscriber {
  readonly sessionId?: string;
  readonly notify: () => void;
}

export class EventCursorExpiredError extends Error {
  constructor() {
    super("The durable event cursor has expired; request a fresh snapshot.");
    this.name = "EventCursorExpiredError";
  }
}

export class DurableEventHub {
  readonly #repository: EventRepository;
  readonly #subscribers = new Map<number, Subscriber>();
  #nextSubscriberId = 1;

  constructor(repository: EventRepository) {
    this.#repository = repository;
  }

  async publish(event: Omit<EventEnvelope, "sequence" | "revision">): Promise<EventEnvelope> {
    const durable = await this.#repository.appendEvent(event);
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.sessionId === undefined || subscriber.sessionId === durable.sessionId) subscriber.notify();
    }
    return durable;
  }

  async *watch(afterSequence: bigint, options?: { sessionId?: string; signal?: AbortSignal }): AsyncGenerator<EventEnvelope> {
    const signal = options?.signal;
    if (signal?.aborted) return;
    let notified = false;
    let wake: (() => void) | undefined;
    const notify = (): void => {
      notified = true;
      wake?.();
      wake = undefined;
    };
    const id = this.#nextSubscriberId++;
    // Appends wake the reader. Both replay and live delivery read the same durable cursor.
    this.#subscribers.set(id, { sessionId: options?.sessionId, notify });
    signal?.addEventListener("abort", notify, { once: true });
    let cursor = afterSequence;
    try {
      while (signal?.aborted !== true) {
        notified = false;
        if (cursor > 0n) {
          const oldest = await this.#repository.oldestEventSequence();
          if (signal?.aborted) return;
          if (oldest !== undefined && cursor < oldest - 1n) throw new EventCursorExpiredError();
        }
        const page = await this.#repository.listEvents(cursor, 500, options?.sessionId);
        if (signal?.aborted) return;
        for (const event of page) {
          if (signal?.aborted) return;
          if (event.sequence <= cursor) continue;
          cursor = event.sequence;
          yield event;
        }
        if (page.length > 0 || notified) continue;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      signal?.removeEventListener("abort", notify);
      this.#subscribers.delete(id);
    }
  }
}
