import type { OperationalStore, PartnerStore, StoredSession } from "@joko/store";
import type { PartnerSessionTaskManager } from "./partner-session-tasks.js";
import { isCollaborationWorkerSession } from "./paired-worker-binding.js";

export interface TaskListOrigin {
  readonly createdByTask: boolean;
  readonly partnerId?: string;
  readonly groupAssistant: boolean;
  readonly partnerRoutine: boolean;
  readonly partnerChannel: boolean;
}

/** Owner display only. Do not infer a creator from titles, paths, later messages
 * or the last Backend to run this session. A sender cannot grant access. */
export function taskListOrigin(
  store: OperationalStore,
  profiles: Pick<PartnerStore, "getSessionLink" | "getDelegation" | "findPartnerByHomeTarget"> | undefined,
  tasks: Pick<PartnerSessionTaskManager, "creatorForSession"> | undefined,
  { descriptor: session }: StoredSession
): TaskListOrigin | undefined {
  if (session.hidden || session.deletedAt !== undefined || session.derivationOrigin?.sideChat) return undefined;
  const creation = store.taskListCreation(session.id);
  const link = profiles?.getSessionLink(session.id);
  const independent = tasks?.creatorForSession(session.id);
  const home = !link && !independent && !creation?.groupAssistant
    ? profiles?.findPartnerByHomeTarget(session.targetId)?.id : undefined;
  if (!creation && !link && !independent && !home || isCollaborationWorkerSession(store, session.id)) return undefined;
  const requester = link?.role === "delegation" && link.delegationId
    ? profiles?.getDelegation(link.delegationId).requesterPartnerId : undefined;
  const partnerId = independent ?? requester ?? link?.partnerId ?? creation?.partnerId ?? home;
  let groupAssistant = !partnerId && creation?.groupAssistant === true;
  // Follow the same maximum of three creation hops as the group task view.
  // Stop at explicit Partner ownership and never export an ancestor's identity.
  let parent = creation?.parent;
  const seen = new Set([session.id]);
  for (let depth = 0; !partnerId && parent && depth < 3 && !seen.has(parent); ++depth) {
    seen.add(parent);
    const source = store.findSession(parent)?.descriptor;
    if (!source || source.hidden || source.deletedAt !== undefined || source.derivationOrigin?.sideChat
      || profiles?.getSessionLink(parent) || tasks?.creatorForSession(parent) || isCollaborationWorkerSession(store, parent)) break;
    const origin = store.taskListCreation(parent);
    if (!origin || origin.partnerId) break;
    if (origin.groupAssistant) { groupAssistant = true; break; }
    parent = origin.parent;
  }
  return {
    createdByTask: creation?.groupAssistant === false || independent !== undefined || link?.role === "delegation",
    ...(partnerId ? { partnerId } : {}),
    groupAssistant,
    partnerRoutine: link?.role === "routine",
    partnerChannel: link?.role === "channel"
  };
}
