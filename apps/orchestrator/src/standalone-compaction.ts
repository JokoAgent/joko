import { randomUUID } from "node:crypto";
import { createClient } from "@connectrpc/connect";
import { BackendService } from "@joko/contracts";
import { z } from "zod";
import type { StandaloneTaskConnection } from "./standalone-task-connection.js";

export const standaloneCompaction = z.discriminatedUnion("enabled", [
  z.strictObject({ enabled: z.literal(true), thresholdPct: z.number().min(50).max(95) }),
  z.strictObject({ enabled: z.literal(false), thresholdPct: z.number().optional() })
]);
export type StandaloneCompaction = z.infer<typeof standaloneCompaction>;

export function standaloneCompactionThreshold(input: StandaloneCompaction, backendId: string): number | undefined {
  if (!input.enabled) return undefined;
  const percent = input.thresholdPct;
  if (backendId === "claude-code" || backendId === "codex") return Math.round(percent);
  if (backendId !== "pi") throw new Error("The selected Backend does not support a standalone profile compaction threshold.");
  if (!Number.isInteger(percent)) throw new Error("The Pi model working-context policy requires a whole percentage.");
  return percent;
}

export async function applyStandaloneCompaction(input: StandaloneCompaction, target: { backendId: string; providerId: string; modelId: string },
  connection: StandaloneTaskConnection, signal: AbortSignal) {
  const percent = standaloneCompactionThreshold(input, target.backendId);
  if (percent === undefined) return { status: "native-default" } as const;
  const client = createClient(BackendService, connection.transport);
  const options = { ...connection.options, signal };
  const { context: previous } = await client.getModelWorkingContext({ target }, options);
  if (!previous?.canConfigure || !previous.revision || !previous.sourceRevision || previous.defaultAutoCompactionThresholdPercent === undefined) {
    throw new Error("The chosen Provider model cannot adopt the requested native compaction threshold.");
  }
  const { context } = await client.setModelWorkingContext({ operationId: randomUUID(), target, expectedRevision: previous.revision,
    expectedSourceRevision: previous.sourceRevision, autoCompactionThresholdChange: { case: "autoCompactionThresholdPercent", value: percent } }, options);
  if ((context?.autoCompactionThresholdPercent ?? context?.defaultAutoCompactionThresholdPercent) !== percent) {
    throw new Error("The chosen Provider model did not confirm the requested compaction threshold.");
  }
  return { status: "configured", requestedPercent: input.thresholdPct, thresholdPercent: percent } as const;
}
