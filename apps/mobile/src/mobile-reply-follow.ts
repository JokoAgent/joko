import type { MobileWorkItem } from "./mobile-work-projection";
import type { TimelineRow } from "./timeline";

type Item = MobileWorkItem<TimelineRow>;

/** Only the visible answer after the last user/work boundary belongs to
 * the follow target. A tool group or terminal error must remain reachable. */
export function mobileTailReply(rows: readonly Item[]) {
  let index = -1;
  const ids = new Set<string>();
  for (let cursor = rows.length - 1; cursor >= 0; cursor--) {
    const row = rows[cursor]!;
    if (row.kind === "status" && index < 0 && !row.workActivity && !row.compactBoundary
      && row.runOutcome !== "failed" && row.runOutcome !== "stopped") continue;
    if (row.kind !== "assistant" || row.workActivity || row.samplingInterrupted || row.text === "…" || !row.text.trim()) break;
    const next = rows[index];
    if (next && (row.turnFinal || row.ownerScope !== next.ownerScope || row.runScope !== next.runScope)) break;
    index = cursor;
    ids.add(row.id);
  }
  if (index < 0) return undefined;
  const first = rows[index]!;
  return { key: JSON.stringify([first.ownerScope, first.runScope, first.id]), index, ids };
}

export interface MobileReplyFollow {
  turn: NonNullable<ReturnType<typeof mobileTailReply>>;
  readonly heights: Map<string, number>;
  mode?: "holding" | "bottom";
  grew?: boolean;
}

export const replyTopInset = 16;

export function mobileReplyOverflows(reply: MobileReplyFollow, viewport: number): boolean {
  let total = 0;
  for (const id of reply.turn.ids) total += reply.heights.get(id) ?? 0;
  return total > Math.max(120, viewport - replyTopInset);
}
