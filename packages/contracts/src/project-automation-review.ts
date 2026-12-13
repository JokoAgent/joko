import { toJson } from "@bufbuild/protobuf";
import { ScheduleInputSchema } from "./gen/joko/v1/operation_pb.js";
import { ProjectAutomationReview_State as State, type ProjectAutomationReview } from "./gen/joko/v1/service_pb.js";

interface ReviewOwner {
  readonly serverId: string;
  readonly connectionId: string;
}

export interface ProjectAutomationPreview extends ReviewOwner {
  readonly targetId: string;
  readonly configHash: string;
  readonly reviewToken: string;
  readonly state: "pending" | "current" | "invalid" | "missing";
  readonly entries: readonly {
    readonly id: string;
    readonly name: string;
    readonly change: "added" | "updated" | "unchanged";
    readonly details: string;
  }[];
  readonly removedNames: readonly string[];
  readonly activeNames: readonly string[];
  readonly hasApproval: boolean;
}

export interface ProjectAutomationDecision {
  readonly preview: ProjectAutomationPreview;
  readonly revoke: boolean;
}

/** Keep the complete normalized input visible, including scripts, tools and permissions. */
export function projectAutomationPreview(
  review: ProjectAutomationReview | undefined, targetId: string, owner: ReviewOwner
): ProjectAutomationPreview {
  const state = review?.state === State.PENDING ? "pending" : review?.state === State.CURRENT ? "current"
    : review?.state === State.MISSING ? "missing" : review?.state === State.INVALID ? "invalid" : undefined;
  if (!review || !state || review.targetId !== targetId || !targetId || !review.reviewToken ||
    !owner.connectionId || !owner.serverId || (state === "pending" && !review.configHash)) {
    throw new Error("Project automation review is unavailable on this device.");
  }
  return {
    serverId: owner.serverId, connectionId: owner.connectionId, targetId, state,
    configHash: review.configHash, reviewToken: review.reviewToken, hasApproval: review.hasApproval,
    activeNames: review.activeNames, removedNames: review.removedNames,
    entries: review.entries.map(entry => {
      if (!entry.schedule || entry.schedule.targetId !== targetId || !entry.configId || (entry.added && entry.updated)) {
        throw new Error("Project automation review is incomplete.");
      }
      return {
        id: entry.configId, name: entry.schedule.displayName || entry.configId,
        change: entry.added ? "added" : entry.updated ? "updated" : "unchanged",
        details: JSON.stringify(toJson(ScheduleInputSchema, entry.schedule), null, 2)
      };
    })
  };
}

export function projectAutomationDecisionInput(
  targetId: string, owner: ReviewOwner, { preview, revoke }: ProjectAutomationDecision
) {
  if (preview.targetId !== targetId || preview.serverId !== owner.serverId || preview.connectionId !== owner.connectionId ||
    !preview.reviewToken || (revoke ? !preview.hasApproval && !preview.activeNames.length
      : preview.state !== "pending" || !preview.configHash)) {
    throw new Error("Review the current project on the original device before applying changes.");
  }
  return { targetId, reviewToken: preview.reviewToken, approvedConfigHash: revoke ? "" : preview.configHash, revoke };
}
