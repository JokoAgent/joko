import { ProjectArchiveBlocker, type GetProjectArchivePreviewResponse } from "@joko/contracts";
import type { SessionView, TargetView } from "./model.js";

export interface ProjectTaskBatch {
  readonly target: Pick<TargetView, "id" | "name" | "revision">;
  readonly archived: boolean;
  readonly revisions: ReadonlyMap<string, bigint>;
  readonly skipped: { readonly running: number; readonly pinned: number; readonly attached: number };
}

/** Preserve sidebar order and scope. No newly created or newly eligible task
 * can join the selection while the server is reviewing the project. */
export function reviewProjectTasks(
  target: ProjectTaskBatch["target"],
  sessions: readonly SessionView[],
  archived: boolean,
  preview: GetProjectArchivePreviewResponse
): ProjectTaskBatch | undefined {
  if (preview.targetId !== target.id || preview.targetRevision?.value !== target.revision || target.revision < 1n) return;
  const members = new Map(preview.members.map(member => [member.sessionId, member]));
  if (members.size !== preview.members.length) return;
  const skipped = { running: 0, pinned: 0, attached: 0 };
  for (const member of members.values()) {
    switch (member.blocker) {
      case ProjectArchiveBlocker.RUNNING: skipped.running++; break;
      case ProjectArchiveBlocker.PINNED: skipped.pinned++; break;
      case ProjectArchiveBlocker.ATTACHED: skipped.attached++; break;
      case ProjectArchiveBlocker.UNSPECIFIED: break;
      default: return;
    }
  }
  const revisions = new Map<string, bigint>();
  for (const session of sessions) {
    const member = members.get(session.id);
    if (session.projectId !== target.id || session.archived === archived || !member?.revision || member.revision.value < 1n) return;
    if (member.blocker === ProjectArchiveBlocker.UNSPECIFIED) revisions.set(session.id, member.revision.value);
  }
  return { target, archived, revisions, skipped };
}
