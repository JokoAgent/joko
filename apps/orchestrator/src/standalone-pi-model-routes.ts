import { z } from "zod";
import { isManagedChatModel } from "@joko/adapter-pi";
import type { ProviderModelConfiguration } from "@joko/contracts";

const exactId = z.string().regex(/^[^\s\p{Cc}]{1,256}$/u).refine(id => id !== "*" && id !== "latest");
export const standalonePiModelRoutes = z.array(z.strictObject({ modelId: exactId, wireModelId: exactId }));
export type StandalonePiModelRoute = z.infer<typeof standalonePiModelRoutes>[number];

export function standaloneChatModel(model: ProviderModelConfiguration) {
  return isManagedChatModel({ id: model.modelId, ...(model.mode && { mode: model.mode }) });
}

/** Unmapped chat models retain their own IDs. A mapped model is selected by its declared experiment names. */
export function standalonePiModelChoices(models: readonly ProviderModelConfiguration[], routes: readonly StandalonePiModelRoute[]): Map<string, string> {
  const physical = new Set(models.map(model => model.modelId)), chatIds = new Set(models.filter(standaloneChatModel).map(model => model.modelId));
  const aliases = new Set<string>(), byWire = new Map<string, string[]>();
  for (const { modelId, wireModelId } of routes) {
    if (!chatIds.has(wireModelId)) throw new Error("A Pi model route requires a declared chat model on the same Provider.");
    if (aliases.has(modelId) || (physical.has(modelId) && modelId !== wireModelId)) throw new Error("Ambiguous Pi model route in the deployment.");
    aliases.add(modelId);
    const names = byWire.get(wireModelId);
    if (names) names.push(modelId); else byWire.set(wireModelId, [modelId]);
  }
  const choices = new Map<string, string>();
  for (const wireModelId of chatIds) {
    for (const modelId of byWire.get(wireModelId) ?? [wireModelId]) choices.set(modelId, wireModelId);
  }
  return choices;
}
