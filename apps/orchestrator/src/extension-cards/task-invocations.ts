import { randomUUID } from "node:crypto";
import type { ExtensionUsageSubject, OperationalStore } from "@joko/store";

interface Accepted {
  readonly instanceId: string;
  readonly subject: ExtensionUsageSubject;
  readonly generation: bigint;
  readonly expiresAt: number;
}
export interface ExtensionTaskInvocation {
  readonly id: string;
  readonly assertCurrent: () => void;
  readonly accept: () => void;
}

const invalid = (): never => {
  throw Object.assign(new Error("The original plugin invocation is unavailable."), { code: "INVALID_INVOCATION" });
};

/** Usage correlation only. Holding an invocation never grants access to the
 * source tool, its session or its approvals. Instances are replaced on reload. */
export class ExtensionTaskInvocations {
  readonly #accepted = new Map<string, Accepted>();
  constructor(readonly store: Pick<OperationalStore, "getExtensionUsageGeneration" | "recordExtensionUsage">, readonly now = Date.now) {}

  begin(instanceId: string, subject: ExtensionUsageSubject, parentId?: unknown): ExtensionTaskInvocation {
    if (parentId !== undefined) {
      if (typeof parentId !== "string" || !parentId || parentId.length > 128) return invalid();
      const entry = this.#accepted.get(parentId);
      const assertCurrent = () => {
        if (!entry || entry.instanceId !== instanceId || this.#accepted.get(parentId) !== entry
          || entry.subject.extensionId !== subject.extensionId || entry.subject.packageName !== subject.packageName
          || entry.expiresAt <= this.now() || this.store.getExtensionUsageGeneration(subject) !== entry.generation) invalid();
      };
      assertCurrent();
      return { id: parentId, assertCurrent, accept: () => {} };
    }
    const id = randomUUID(), generation = this.store.getExtensionUsageGeneration(subject);
    let accepted = false;
    return { id, assertCurrent: () => {}, accept: () => {
      if (accepted) return;
      accepted = true;
      if (this.store.getExtensionUsageGeneration(subject) !== generation) return;
      this.store.recordExtensionUsage(subject, generation);
      const now = this.now();
      for (const [key, entry] of this.#accepted) {
        if (entry.expiresAt > now) break;
        this.#accepted.delete(key);
      }
      if (this.#accepted.size < 4096) this.#accepted.set(id, { instanceId, subject, generation, expiresAt: now + 600_000 });
    } };
  }
}
