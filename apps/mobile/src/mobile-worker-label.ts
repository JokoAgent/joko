import { equals } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { COLLABORATION_WORKER_CREATING_LABEL_CODE, COLLABORATION_WORKER_DUPLICATE_LABEL_CODE, CollaborationGoalSchema,
  CollaborationWorkerStatus, ErrorInfoSchema, type CollaborationGoalTree } from "@joko/contracts";
import { mobileWorkerLabel } from "./mobile-collaboration";

export function mobileWorkerLabelRefusal(error: unknown): "creating" | "duplicate" | undefined {
  if (!(error instanceof ConnectError)) return;
  for (const detail of error.findDetails(ErrorInfoSchema)) {
    if (error.code === Code.AlreadyExists && detail.code === COLLABORATION_WORKER_DUPLICATE_LABEL_CODE) return "duplicate";
    if (error.code === Code.Aborted && detail.code === COLLABORATION_WORKER_CREATING_LABEL_CODE) return "creating";
  }
}

export async function createMobileWorkerWithAvailableLabel<T>(
  role: string, initial: CollaborationGoalTree, refresh: () => Promise<CollaborationGoalTree>,
  submit: (team: CollaborationGoalTree, label: string) => Promise<T>
): Promise<T> {
  const original = initial.goal;
  if (!original) throw new Error("The original Worker team is unavailable.");
  const rejected: { label: string }[] = [];
  let team = initial;
  for (;;) {
    const active = team.workers.filter(worker => worker.status !== CollaborationWorkerStatus.ARCHIVED);
    const paired = team.pairedWorkers.filter(worker => worker.state !== "archived" && worker.state !== "released" && !worker.openingRejected);
    const label = mobileWorkerLabel(role, [...active, ...paired, ...rejected]);
    try { return await submit(team, label); }
    catch (error) {
      if (mobileWorkerLabelRefusal(error) !== "duplicate" || rejected.length === 19) throw error;
    }
    rejected.push({ label });
    team = await refresh();
    const latest = team.goal;
    if (!latest || !equals(CollaborationGoalSchema, { ...original, revision: latest.revision, updatedAt: latest.updatedAt }, latest)) {
      throw new Error("The original collaboration Goal changed. Review the Worker form.");
    }
  }
}
