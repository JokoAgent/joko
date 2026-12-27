import { randomUUID } from "node:crypto";
import { SessionHelperError } from "./session-helper-error.js";

/** Separate one-use reviews per action and per original live task port.
 * Neither a reconnect nor a new preview transfers an existing consent. */
export function peerReviews<T>(stale: () => SessionHelperError) {
  const pending = new WeakMap<AbortSignal, Map<string, { request: string; proof: T; expires: number }>>();
  return {
    remember(route: AbortSignal, request: string, proof: T): string {
      route.throwIfAborted();
      let entries = pending.get(route);
      if (!entries) {
        entries = new Map();
        pending.set(route, entries);
        route.addEventListener("abort", () => pending.delete(route), { once: true });
      }
      if (entries.size >= 64) throw new SessionHelperError("TASK_BUSY", "Wait for pending reviews to expire.");
      const token = randomUUID();
      const ttl = 120_000;
      entries.set(token, { request, proof, expires: Date.now() + ttl });
      setTimeout(() => pending.get(route)?.delete(token), ttl).unref();
      return token;
    },
    consume(route: AbortSignal, request: string, token: string): T {
      const entries = pending.get(route);
      const review = entries?.get(token);
      if (!entries || !review || review.request !== request || !entries.delete(token) || review.expires <= Date.now()) throw stale();
      return review.proof;
    }
  };
}
