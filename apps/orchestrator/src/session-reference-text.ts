import { redactSecrets } from "@joko/core";
import type { PersistedEvent } from "@joko/store";

export function sessionReferenceMessage(
  event: PersistedEvent,
  maximumChars = 8_192
): { readonly role: "user" | "assistant"; readonly content: string } | undefined {
  if (event.payload.type !== "message_complete"
    || event.payload.automaticContinuation !== undefined
    || event.payload.objectiveContinuation !== undefined
    || event.payload.role === "user" && event.payload.partnerPrivateOrigin !== undefined
    || (event.payload.role !== "user" && event.payload.role !== "assistant")) return undefined;
  const acceptedText = event.payload.role === "user" ? event.payload.acceptedInput?.text : undefined;
  const text = acceptedText !== undefined && acceptedText.trim() !== ""
    ? acceptedText
    : event.payload.blocks.flatMap((block) => block.kind === "text" ? [block.text] : []).join("\n");
  const redacted = redactSecrets(text).trim();
  if (redacted === "") return undefined;
  return {
    role: event.payload.role,
    content: truncateUnicodeText(redacted, maximumChars)
  };
}

export function truncateUnicodeText(value: string, maximumCharacters: number): string {
  const characters = [...value];
  return characters.length <= maximumCharacters ? value : characters.slice(0, maximumCharacters).join("");
}
