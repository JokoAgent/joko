import { PartnerGender } from "./gen/joko/v1/partner_pb.js";

export interface PartnerProfilePreferences {
  readonly gender?: "female" | "male" | "neutral";
  readonly allowSchedulerFollow?: boolean;
}

export function partnerProfilePreferences(value: PartnerProfilePreferences): PartnerProfilePreferences {
  return { ...(value.gender !== undefined && { gender: value.gender }),
    ...(value.allowSchedulerFollow !== undefined && { allowSchedulerFollow: value.allowSchedulerFollow }) };
}

export function readPartnerProfilePreferences(value: {
  readonly gender?: PartnerGender | undefined;
  readonly allowSchedulerFollow?: boolean | undefined;
}): PartnerProfilePreferences {
  const follow = value.allowSchedulerFollow;
  const gender = value.gender === PartnerGender.FEMALE ? "female" : value.gender === PartnerGender.MALE ? "male"
    : value.gender === PartnerGender.NEUTRAL ? "neutral" : undefined;
  if (value.gender !== undefined && gender === undefined) throw new Error("Invalid Partner address preference.");
  return { ...(gender !== undefined && { gender }), ...(follow !== undefined && { allowSchedulerFollow: follow }) };
}

export function encodePartnerProfilePreferences(value: PartnerProfilePreferences) {
  const gender = value.gender === "female" ? PartnerGender.FEMALE : value.gender === "male" ? PartnerGender.MALE
    : value.gender === "neutral" ? PartnerGender.NEUTRAL : undefined;
  if (value.gender !== undefined && gender === undefined) throw new Error("Invalid Partner address preference.");
  return { ...(gender !== undefined && { gender }),
    ...(value.allowSchedulerFollow !== undefined && { allowSchedulerFollow: value.allowSchedulerFollow }) };
}
