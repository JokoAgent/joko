import type { Event } from "@joko/contracts";
import type { MobileNativeTreeSnapshot } from "./mobile-native-tree";
import { timelineRows } from "./timeline";
import {
  boundMobileComposerMessageReference,
  type MobileComposerRouteResolutionTarget
} from "./mobile-composer-route-links";

export function referencedMobileTimelineText(
  events: readonly Event[],
  target: Extract<MobileComposerRouteResolutionTarget, { readonly kind: "message" }>
): string | undefined {
  if (target.messageId === undefined && target.eventId === undefined) return undefined;
  const matches = timelineRows(events.filter(event => event.identity?.sessionId === target.sessionId))
    .filter(row => (target.messageId === undefined || row.id === target.messageId)
      && (target.eventId === undefined || row.eventId === target.eventId)
      && !row.internalInput && (row.kind === "user" || row.kind === "assistant"));
  if (matches.length !== 1) return undefined;
  const text = boundMobileComposerMessageReference(matches[0]!.text);
  return text === "" ? undefined : text;
}

export function referencedMobileNativeTreeText(
  tree: MobileNativeTreeSnapshot,
  messageId: string
): string | undefined {
  const matches = tree.rows.filter((row) => row.entryId === messageId
    && row.kind === "message" && (row.role === "user" || row.role === "assistant"));
  if (matches.length !== 1) return undefined;
  const text = boundMobileComposerMessageReference(matches[0]!.label);
  return text === "" ? undefined : text;
}
