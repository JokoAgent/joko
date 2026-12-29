import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ExtensionRemoteStatusOwner } from "@joko/contracts";

export interface StatusWatch {
  readonly connectionId: string; readonly sessionId: string; readonly generation: bigint;
  readonly extensionId: string; readonly revision: bigint; readonly remoteStatus?: ExtensionRemoteStatusOwner;
  readonly signal: AbortSignal; assertCurrent(): void;
}
export interface StatusConsumer {
  readonly subscriptionId: string; readonly id: string; readonly sessionId: string; readonly deviceId?: string;
}

const update = z.strictObject({
  id: z.string().min(1).max(64),
  target: z.strictObject({ subscriptionId: z.string().uuid(), sessionId: z.string().min(1).max(256),
    deviceId: z.string().min(1).max(128).optional() }),
  state: z.strictObject({
    title: z.string().max(200).refine(value => !!value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)).optional(),
    visible: z.boolean().optional(), disabled: z.boolean().optional()
  })
});
const publication = z.strictObject({ type: z.literal("host-status"), updates: z.array(update).min(1).max(512) });

interface Observer {
  readonly watch: StatusWatch;
  readonly instance: string;
  readonly consumers: readonly StatusConsumer[];
  readonly states: Map<string, z.infer<typeof update>["state"]>;
  guard(): void;
  notify(consumers: readonly StatusConsumer[]): void;
  close(): void;
  dirty: boolean;
  wake?: () => void;
}

/** State lasts exactly as long as a live consumer. The plugin receives a
 * subscription token, never a service Connection ID or credential. */
export class ExtensionStatusSubscriptions {
  readonly #active = new Map<string, Observer>();
  readonly #refreshing = new Set<string>();
  constructor(readonly redact: (value: string) => string) {}

  #current(observer: Observer) {
    try { observer.guard(); return true; } catch { observer.close(); return false; }
  }

  #demand(source: Observer) {
    if (this.#refreshing.has(source.instance)) return;
    this.#refreshing.add(source.instance);
    try {
      const consumers: StatusConsumer[] = [];
      for (const observer of this.#active.values()) {
        if (observer.instance === source.instance && this.#current(observer)) consumers.push(...observer.consumers);
      }
      source.notify(consumers);
    } finally { this.#refreshing.delete(source.instance); }
  }

  async *observe(watch: StatusWatch, instance: string, ids: readonly string[], signal: AbortSignal,
    check: () => void, notify: Observer["notify"]) {
    const guard = () => { signal.throwIfAborted(); watch.signal.throwIfAborted(); watch.assertCurrent(); check(); };
    guard();
    const subscriptionId = randomUUID();
    const consumers = ids.map(id => ({ id, subscriptionId, sessionId: watch.sessionId,
      ...(watch.remoteStatus && { deviceId: watch.remoteStatus.targetDeviceId }) }));
    const count = Array.from(this.#active.values()).reduce((size, item) =>
      size + (item.instance === instance ? item.consumers.length : 0), consumers.length);
    if (!ids.length || count > 512 || new Set(ids).size !== ids.length) throw new Error("Status observer unavailable.");
    const close = () => {
      if (!this.#active.delete(subscriptionId)) return;
      signal.removeEventListener("abort", close);
      watch.signal.removeEventListener("abort", close);
      observer.wake?.();
      this.#demand(observer);
    };
    const observer: Observer = { watch, instance, guard, close, consumers, notify, states: new Map(), dirty: true };
    signal.addEventListener("abort", close, { once: true });
    watch.signal.addEventListener("abort", close, { once: true });
    this.#active.set(subscriptionId, observer);
    try {
      this.#demand(observer);
      while (this.#active.has(subscriptionId) && this.#current(observer)) {
        if (observer.dirty) {
          observer.dirty = false;
          yield { subscriptionId, controls: consumers.map(({ id }) => {
            const state = observer.states.get(id);
            return { contributionId: id, title: state?.title, visible: state?.visible !== false, disabled: state?.disabled === true };
          }) };
          continue;
        }
        // Recheck the original authority even while the plugin is quiet.
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000);
          observer.wake = () => { clearTimeout(timer); resolve(); };
        });
        observer.wake = undefined;
      }
    } finally { close(); }
  }

  publish(instance: string, raw: unknown) {
    const parsed = publication.safeParse(raw);
    if (!parsed.success) return { ok: false };
    const observed = parsed.data.updates.map(({ id, target, state }) => {
      const observer = this.#active.get(target.subscriptionId);
      if (!observer || observer.instance !== instance || observer.watch.sessionId !== target.sessionId
        || observer.watch.remoteStatus?.targetDeviceId !== target.deviceId || !observer.consumers.some(item => item.id === id)
        || state.title !== undefined && this.redact(state.title) !== state.title || !this.#current(observer)) return false;
      observer.states.set(id, state); observer.dirty = true; observer.wake?.();
      return true;
    });
    return { ok: true, observed };
  }

  requireEnabled(subscriptionId: string | undefined, connectionId: string, extensionId: string, sessionId: string, id: string,
    remote: ExtensionRemoteStatusOwner | undefined) {
    const observer = subscriptionId && this.#active.get(subscriptionId);
    if (!observer || observer.watch.connectionId !== connectionId || observer.watch.extensionId !== extensionId
      || observer.watch.sessionId !== sessionId || observer.watch.remoteStatus?.targetDeviceId !== remote?.targetDeviceId
      || !observer.consumers.some(item => item.id === id) || !this.#current(observer)
      || observer.states.get(id)?.visible === false || observer.states.get(id)?.disabled)
      throw new Error("The original status control is unavailable.");
  }
}
