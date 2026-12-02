import { allowsConversationOutput } from "@joko/contracts";
import type { ModelView } from "./model.js";

export function isConversationModel(model: Pick<ModelView, "outputModalities" | "metadata">): boolean {
  return allowsConversationOutput(model.outputModalities.includes("text"), model.metadata?.outputModalities);
}

export function isRoutableConversationModel(
  model: Pick<ModelView, "available" | "outputModalities" | "routingEnabled" | "metadata">
): boolean {
  return isConversationModel(model) && model.available && model.routingEnabled !== false;
}
