import type { ImportSnapshot } from "@joko/agent-import";
import type { PartnerPackageOpeningMessage } from "@joko/core";
import type { OperationalStore, PersistedEvent } from "@joko/store";

export function partnerPackageOpening(native: NonNullable<ImportSnapshot["nativePackage"]>): PartnerPackageOpeningMessage {
  const { welcome, starterOptions = [] } = native.opening;
  // The authored choices replace the last question only when a greeting precedes it.
  const text = welcome.trim();
  const greeting = /^(.*[。.!！])\s*[^。.!！]*[?？]$/su.exec(text)?.[1] ?? text;
  return { greeting, starterOptions: [...starterOptions] };
}

export function partnerPackageStarterAvailable(store: OperationalStore, sessionId: string): boolean {
  const session = store.getSession(sessionId).descriptor;
  return !session.archived && session.deletedAt === undefined
    && store.countQueueItems({ sessionId, includeCleared: true }) === 0
    && store.findLatestVisibleUserMessageAt(sessionId) === undefined && !store.hasSessionUserInputAfter(sessionId, 0n);
}

export function partnerPackageOpeningText(opening: PartnerPackageOpeningMessage): string {
  const options = opening.starterOptions.map(option => "- " + option).join("\n");
  return options ? opening.greeting + "\n\n" + options : opening.greeting;
}

export function partnerPackageOpeningFromEvent(event: PersistedEvent | undefined): PartnerPackageOpeningMessage | undefined {
  if (event?.payload.type !== "message_complete" || event.payload.role !== "assistant" || !event.payload.partnerPackageOpening) return undefined;
  const identity = /^import-message-([a-f0-9]{64})$/u.exec(event.id)?.[1];
  const { blocks, partnerPackageOpening: opening } = event.payload;
  const block = blocks[0];
  if (!identity || event.traceId !== "import-message:" + identity || blocks.length !== 1 || block?.kind !== "text"
    || typeof opening.greeting !== "string" || !opening.greeting.trim() || !Array.isArray(opening.starterOptions)
    || opening.starterOptions.some(option => typeof option !== "string" || !option.trim())) return undefined;
  return block.text === partnerPackageOpeningText(opening) ? opening : undefined;
}
