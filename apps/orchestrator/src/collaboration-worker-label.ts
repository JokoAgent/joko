import { CollaborationWorkerLabelConflictError } from "@joko/store";
import type { OutgoingPairedWorker } from "./paired-worker-controller.js";

export function assertPairedWorkerLabelAvailable(
  goalId: string, label: string, paired: readonly { worker: OutgoingPairedWorker }[]
): void {
  const wanted = label.trim().toLowerCase();
  const taken = paired.find(({ worker }) => !worker.openingRejected && worker.state !== "archived" && worker.state !== "released"
    && worker.goalId === goalId && worker.label.toLowerCase() === wanted);
  if (taken) throw new CollaborationWorkerLabelConflictError(taken.worker.state === "opening" ? "creating" : "duplicate");
}
