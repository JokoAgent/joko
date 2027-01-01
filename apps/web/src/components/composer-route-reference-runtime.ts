import { parseConversationLink } from "@joko/contracts";
import type { AppController } from "../controller.js";
import { readReferencedMessage, referencedTimelineText } from "../referenced-message.js";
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

  const cached = referencedTimelineText(snapshot.timelineBySession.get(target.sessionId) ?? [], target, "body");
  if (cached !== null) return cached;
  const body = await readReferencedMessage(controller, target, "body");
  return current() ? body : null;
}
