interface TaskListIdentity {
  readonly archived: boolean;
  readonly collaborationWorker?: boolean;
  readonly pairedWorkerOrigin?: { readonly released: boolean };
}

/** A local runtime release can be woken. Only an incoming paired release ends the assignment. */
export function isWorkerHistory(session: TaskListIdentity): boolean {
  return session.pairedWorkerOrigin?.released === true
    || (session.archived && (session.collaborationWorker === true || session.pairedWorkerOrigin !== undefined));
}

export function matchesTaskListStatus(
  session: TaskListIdentity,
  status: "active" | "archived" | "all",
  surface: "list" | "search",
): boolean {
  if (session.collaborationWorker || session.pairedWorkerOrigin) {
    if (surface !== "search" || !isWorkerHistory(session)) return false;
    if (!session.archived) return status === "all";
  }
  return status === "all" || session.archived === (status === "archived");
}
