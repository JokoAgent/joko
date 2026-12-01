import type { OperationalStore } from "@joko/store";

/** Read the original admission after the dispatch already underway has settled. */
export async function collaborationInputDelivery(store: OperationalStore, queueItemId: string, assertCurrent: () => void,
  activeDrain: Promise<void> | undefined) {
  assertCurrent();
  const original = store.getQueueItem(queueItemId);
  if (original.disposition === "steer" && (original.state === "accepted" || original.state === "dispatching")) {
    await activeDrain;
    assertCurrent();
  }
  const item = store.getQueueItem(queueItemId);
  if (item.state === "dispatch_unknown" || item.state === "failed" || item.state === "cancelled") return item.state;
  if (item.disposition !== "steer") return "queue";
  return item.backendAcceptedAt === undefined ? "steer_requested" : "steered";
}
