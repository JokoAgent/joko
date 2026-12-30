import { create, equals, type MessageInitShape } from "@bufbuild/protobuf";
import { ProjectArchiveBlocker, TaskBatchScopeSchema, type GetTaskBatchPreviewResponse, type TaskBatchScope } from "@joko/contracts";
import type { SessionView } from "./model.js";

export interface TaskGroup {
  readonly name: string;
  readonly scope: TaskBatchScope;
}

export interface TaskBatchSelection {
  readonly group: TaskGroup;
  readonly archived: boolean;
  readonly sessions: readonly SessionView[];
  readonly skipped: { readonly running: number; readonly pinned: number; readonly attached: number; readonly inactive: number };
  readonly onSettled?: (completed: ReadonlySet<string>) => void;
}

export interface TaskBatchReview extends TaskBatchSelection {
  readonly revisions: ReadonlyMap<string, bigint>;
}

/** Freeze the original candidate order before starting the server review. */
export function selectTaskBatch(name: string, group: NonNullable<MessageInitShape<typeof TaskBatchScopeSchema>["group"]>, members: readonly SessionView[], archived: boolean): TaskBatchSelection {
  const skipped = { pinned: 0, running: 0, attached: 0, inactive: 0 };
  const sessions = members.filter(session => {
    if (session.archived === archived) {
      if (group.case === "selection") skipped.inactive++;
      return false;
    }
    if (!archived) return true;
    if (session.pinned && group.case !== "selection") { skipped.pinned++; return false; }
    if (session.activeRunId || session.compacting || session.state === "running" || session.state === "waiting" || session.state === "retrying") {
      skipped.running++;
      return false;
    }
    return true;
  });
  return { group: { name, scope: create(TaskBatchScopeSchema, { group }) }, archived, sessions, skipped };
}

export function reviewTaskBatch(selection: TaskBatchSelection, preview: GetTaskBatchPreviewResponse): TaskBatchReview | undefined {
  const { group, sessions, archived } = selection;
  if (!preview.scope || !equals(TaskBatchScopeSchema, preview.scope, group.scope) || archived !== preview.archived) return;
  const members = new Map(preview.members.map(member => [member.sessionId, member]));
  if (members.size !== preview.members.length || members.size !== sessions.length) return;
  const skipped = { ...selection.skipped };
  const revisions = new Map<string, bigint>();
  const source = group.scope.group;
  for (const session of sessions) {
    const member = members.get(session.id);
    if (session.archived === archived || !member?.revision || member.revision.value < 1n) return;
    if (source.case === "project" && session.projectId !== source.value.targetId) return;
    if (source.case === "schedule" && session.automationOrigin?.scheduleId !== source.value.scheduleId) return;
    switch (member.blocker) {
      case ProjectArchiveBlocker.RUNNING: skipped.running++; break;
      case ProjectArchiveBlocker.PINNED: skipped.pinned++; break;
      case ProjectArchiveBlocker.ATTACHED: skipped.attached++; break;
      case ProjectArchiveBlocker.UNSPECIFIED: revisions.set(session.id, member.revision.value); break;
      default: return;
    }
  }
  return { ...selection, sessions: sessions.filter(session => revisions.has(session.id)), revisions, skipped };
}
