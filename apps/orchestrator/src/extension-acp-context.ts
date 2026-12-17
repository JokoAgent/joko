import { createHash, randomUUID } from "node:crypto";
import type { AdapterContext } from "@joko/core";
import type { EngineAccountLease } from "./extension-engine-accounts.js";

export const ACP_CONTEXT_SNAPSHOT_MAX_BYTES = 32 * 1024;
const MAX_CONTEXT_SNAPSHOTS = 512;

export interface AcpContextSnapshot {
  readonly snapshotId: string;
  readonly text: string;
  readonly onApplied?: (nativeSessionId: string) => void;
}

interface Receipt {
  readonly snapshotId: string;
  readonly fingerprint: string;
  pendingLegacy: boolean;
}

function digest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Per approved engine instance. Retain receipts only, never the private
 * briefing, filesystem paths, account directory or MCP credentials. */
export class AcpContextSnapshots {
  readonly #receipts = new Map<string, Receipt>();

  clear(): void { this.#receipts.clear(); }

  open(context: AdapterContext, generation: number, account: Pick<EngineAccountLease, "id" | "directory" | "providerId"> | undefined,
    nativeId: string | undefined, acceptedServers: readonly string[]) {
    const hosted = context.hostedExecution;
    const owner = digest([context.sessionId, context.target.backendId, generation, context.target.id, context.target.workspaceRoot,
      account?.providerId, account?.id, account?.directory, hosted?.trust, hosted?.source.sessionId, hosted?.source.targetId,
      hosted?.trust === "guest" ? hosted.guestHome : undefined]);
    const key = (id: string) => digest([owner, id]);
    const previousKey = nativeId === undefined ? undefined : key(nativeId);
    const previous = previousKey === undefined ? undefined : this.#receipts.get(previousKey);
    return {
      read: (text: string): AcpContextSnapshot => {
        const fingerprint = digest([[...new Set(acceptedServers)].sort(), text]);
        const snapshotId = previous?.fingerprint === fingerprint ? previous.snapshotId : randomUUID();
        return {
          text, snapshotId,
          onApplied: id => {
            if (nativeId !== undefined && nativeId !== id) throw new Error("The native context owner changed.");
            const current = key(id);
            this.#receipts.delete(current);
            this.#receipts.set(current, { fingerprint, snapshotId, pendingLegacy: true });
            if (this.#receipts.size > MAX_CONTEXT_SNAPSHOTS) {
              const oldest = this.#receipts.keys().next().value;
              if (oldest !== undefined) this.#receipts.delete(oldest);
            }
          }
        };
      },
      // If the resumed engine lost snapshot support, replay the briefing
      // once. A failed launch or a late dispatch must not consume a newer receipt.
      legacyDispatched: previous?.pendingLegacy && previousKey !== undefined ? () => {
        if (this.#receipts.get(previousKey) === previous) previous.pendingLegacy = false;
      } : undefined
    };
  }
}
