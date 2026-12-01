import { createHash } from "node:crypto";
import { ANSWER_DELIVERY_PROMPT } from "@joko/contracts";

/** Host instructions remain private; the caller's original prompt stays intact. */
export function answerDeliveryPrompt(base: string | undefined): string {
  return base ? `${base}\n\n${ANSWER_DELIVERY_PROMPT}` : ANSWER_DELIVERY_PROMPT;
}

export const hostInstructionsDigest = createHash("sha256").update(answerDeliveryPrompt(undefined)).digest("hex");
