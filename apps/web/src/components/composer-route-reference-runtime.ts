import { parseConversationLink } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { NativeSessionTreeNodeView, TimelineItemView } from "../model.js";
import { isInternalContinuationTimelineItem } from "../runtime-recovery.js";
import type { ComposerRouteReferenceResolutionTarget } from "./composer-route-reference-resolution.js";

/** Resolve chips from the freshest owner snapshot, then use bounded read APIs for history. */
export async function resolveComposerRouteReferenceFromRuntime(
  readController: () => AppController,
  target: ComposerRouteReferenceResolutionTarget,
  unnamedSessionLabel: string
): Promise<string | null> {
  const controller = readController();
  const state = controller.state, snapshot = state.snapshot;
  if (state.taskSource?.kind === "joined") return null;
  if (target.href.startsWith("joko://task/")) {
    const link = parseConversationLink(target.href), profile = state.activeProfile;
    if (link?.kind !== "session" || !profile || !state.ready || state.connectionState !== "connected"
      || target.kind === "project" || link.sessionId !== target.sessionId
      || (link.serverId !== undefined && link.serverId !== profile.serverId)
      || (link.profileId !== undefined && link.profileId !== profile.id)
      || (target.kind === "message"
        ? link.messageId !== target.messageId || link.messageEventId !== target.eventId : link.messageId !== undefined)) return null;
  }
  if (target.kind === "project") {
    return snapshot.targets.find((candidate) => candidate.id === target.projectId)?.name.trim() || null;
  }
  const sessions = snapshot.sessions.filter(row => row.id === target.sessionId);
  if (sessions.length !== 1) return null;
  const session = sessions[0]!;
  if (target.kind === "session") return session.name.trim() || unnamedSessionLabel;
  const profileId = state.activeProfile?.id, serverId = state.activeProfile?.serverId;
  const { connectionGeneration } = state;
  const { id, generation, backendId, targetId } = session;
  const current = () => {
    const latest = readController().state;
    return latest.ready && latest.connectionState === "connected" && latest.taskSource?.kind !== "joined"
      && latest.activeProfile?.id === profileId && latest.activeProfile?.serverId === serverId
      && latest.connectionGeneration === connectionGeneration
      && latest.snapshot.sessions.some(row => row.id === id && row.generation === generation
        && row.backendId === backendId && row.targetId === targetId);
  };

  const cached = referencedTimelineText(snapshot.timelineBySession.get(target.sessionId) ?? [], target);
  if (cached !== null) return cached;
  if (target.eventId !== undefined) {
    try {
      const around = await controller.loadSessionTimelineAround(target.sessionId, target.eventId, 160);
      return current() ? referencedTimelineText(around, target) : null;
    } catch {
      return null;
    }
  }
  if (target.messageId !== undefined) {
    try {
      const tree = await controller.getSessionTree(target.sessionId);
      return current() ? referencedNativeMessageText(tree.roots, target.messageId) : null;
    } catch {
      // Keep the stable deep link when its semantic body is unavailable.
    }
  }
  return null;
}

export function referencedTimelineText(
  items: readonly TimelineItemView[],
  target: Extract<ComposerRouteReferenceResolutionTarget, { readonly kind: "message" }>
): string | null {
  if (target.messageId === undefined && target.eventId === undefined) return null;
  const matches = items.filter(item => (item.kind === "user" || item.kind === "assistant")
    && !isInternalContinuationTimelineItem(item) && !item.streaming
    && (target.messageId === undefined || item.id === target.messageId || (target.eventId === undefined && item.nativeEntryId === target.messageId))
    && (target.eventId === undefined || item.sourceEventId === target.eventId));
  if (matches.length !== 1) return null;
  const item = matches[0]!;
  return item.text?.trim() || null;
}

export function referencedNativeMessageText(
  roots: readonly NativeSessionTreeNodeView[],
  messageId: string
): string | null {
  const queue = [...roots];
  let found: string | undefined;
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node.id === messageId && node.kind === "message" && (node.role === "user" || node.role === "assistant")) {
      if (found !== undefined) return null;
      found = node.text.trim();
    }
    queue.unshift(...node.children);
  }
  return found || null;
}
