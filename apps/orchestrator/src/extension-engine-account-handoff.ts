import { z } from "zod";
import type { OperationalStore } from "@joko/store";

const handoffKey = "plugin-acp.account-handoff.v1";
const account = z.string().regex(/^(?:default|account-[a-f0-9]{32})$/u);
const stored = z.strictObject({
  generation: z.number().int().positive(),
  backendId: z.string().regex(/^plugin-acp-[a-f0-9]{32}$/u),
  authority: z.string().min(1).max(512),
  queueItemId: z.string().min(1).max(512),
  bindingRevision: z.string().regex(/^(?:0|[1-9][0-9]*)$/u),
  from: account, to: account, route: z.string().min(1).max(512), placement: z.string().min(1).max(512)
}).refine(value => value.from !== value.to);

export type EngineAccountHandoff = z.infer<typeof stored>;

/** An account choice only belongs to the Host's exact fresh-context generation.
 * The old task binding continues to own all resumes up to atomic adoption. */
export function readEngineAccountHandoff(store: OperationalStore, sessionId: string, generation: number): EngineAccountHandoff | undefined {
  const row = store.findSetting("service", sessionId, handoffKey);
  if (!row) return undefined;
  const move = stored.parse(row.value);
  return move.generation === generation ? move : undefined;
}

export function stageEngineAccountHandoff(store: OperationalStore, sessionId: string, move: EngineAccountHandoff): void {
  store.setSetting("service", sessionId, handoffKey, stored.parse(move));
}

export function finishEngineAccountHandoff(store: OperationalStore, sessionId: string): void {
  store.deleteSetting("service", sessionId, handoffKey);
}
