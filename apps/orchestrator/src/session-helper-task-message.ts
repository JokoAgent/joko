import { TaskControlPeerQueueSteer } from "@joko/contracts";
import { SessionHelperError } from "./session-helper-error.js";
import type { EnqueueServiceInput, SessionHost } from "./session-host.js";

export type TaskDelivery = "strictSteer" | "preferSteer" | undefined;

/** Both local and authenticated peer handoffs use the receiving task's
 * native receipt. Never enqueue a second copy after an uncertain result. */
export async function sendTaskHandoff(host: Pick<SessionHost, "enqueueServiceInput"> & Partial<Pick<SessionHost, "steerTaskMessage">>,
  input: EnqueueServiceInput, check: () => void, delivery: TaskDelivery, active: boolean, changedTurn = false) {
  check();
  if (!delivery) return { admission: host.enqueueServiceInput(input).value };
  const strict = delivery === "strictSteer";
  if (!host.steerTaskMessage) throw new SessionHelperError("HOST_NOT_READY", "The task computer is unavailable.");
  const result = !active ? { outcome: "NO_ACTIVE_TURN" as const }
    : changedTurn ? { outcome: "INPUT_BOUNDARY_BUSY" as const }
    : await host.steerTaskMessage(input, check, strict);
  const { outcome } = result;
  const admission = "admission" in result ? result.admission : undefined;
  if (outcome === "STEERED" && admission) return { admission, steerResult: TaskControlPeerQueueSteer.STEERED };
  if (strict) {
    if (outcome === "STEER_UNCERTAIN") throw new SessionHelperError("DELIVERY_UNKNOWN", "The message may already be visible. Check history before retrying.");
    if (outcome === "STEER_UNSUPPORTED") throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "The task does not support native steering.");
    if (outcome === "NO_ACTIVE_TURN" || changedTurn) throw new SessionHelperError("NO_ACTIVE_TURN", "The original turn is no longer active.");
    throw new SessionHelperError("DELIVERY_FAILED", "The original turn did not accept the message.");
  }
  if (outcome === "MESSAGE_CONSUMING" || outcome === "STEERED" || outcome === "STEER_UNCERTAIN" && !admission) {
    throw new SessionHelperError("DELIVERY_UNKNOWN", "Inspect the original task before resending.");
  }
  if (!admission) check();
  return { admission: admission ?? host.enqueueServiceInput(input).value, steerResult: TaskControlPeerQueueSteer[outcome] };
}

export function taskHandoffReceipt(outcome: TaskControlPeerQueueSteer | undefined) {
  if (outcome === TaskControlPeerQueueSteer.STEERED) return { steered: true };
  if (outcome === undefined || outcome === TaskControlPeerQueueSteer.NO_ACTIVE_TURN) return {};
  return { steer_fallback_reason: TaskControlPeerQueueSteer[outcome] };
}
