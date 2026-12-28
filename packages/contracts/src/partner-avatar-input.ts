import { create } from "@bufbuild/protobuf";
import { PartnerAvatarInputSchema, type PartnerAvatarInput } from "./gen/joko/v1/partner_pb.js";

export type PartnerAvatarChoice = string | { readonly base64: string };

export function protoPartnerAvatar(avatar: PartnerAvatarChoice): PartnerAvatarInput {
  return create(PartnerAvatarInputSchema, { value: typeof avatar === "string"
    ? { case: "presetId", value: avatar } : { case: "imageBase64", value: avatar.base64 } });
}

export function readPartnerAvatarInput(input: PartnerAvatarInput | undefined): PartnerAvatarChoice | undefined {
  if (input?.value.case === "presetId") return input.value.value;
  if (input?.value.case === "imageBase64") return { base64: input.value.value };
}
