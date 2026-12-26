import type { DesktopVoiceCallRecord } from "@joko/contracts";

export interface WatchCaptions {
  liveDraft: string;
  items: { id: string; kind: string; text: string; handoffState?: string; failed?: string; time?: string }[];
}

export function watchCaptions(call?: DesktopVoiceCallRecord): WatchCaptions {
  const items: WatchCaptions["items"] = [];
  let liveDraft = "";
  const handoffs = new Map(call?.handoffs.map(item => [item.inputId, item]));
  for (const turn of call?.turns ?? []) {
    if (turn.role === "user" && !turn.complete) { liveDraft = turn.text.trim(); continue; }
    const handoff = handoffs.get(turn.id);
    handoffs.delete(turn.id);
    const text = turn.text.trim() || handoff?.text.trim();
    if (!text && !handoff) continue;
    const date = new Date(Number(turn.createdAtMs));
    const time = turn.createdAtMs > 0n && Number.isFinite(date.getTime())
      ? String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0") : undefined;
    items.push({ id: turn.id, kind: turn.role, text: text ?? "", time, handoffState: handoff?.state,
      failed: turn.role === "user" && turn.failed && !handoff ? "1" : undefined });
  }
  for (const item of handoffs.values()) {
    if (item.text.trim()) items.push({ id: item.id, kind: "task", text: item.text.trim(), handoffState: item.state });
  }
  return { liveDraft, items: items.slice(-24).reverse() };
}
