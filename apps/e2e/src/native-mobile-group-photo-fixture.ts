import { createHash } from "node:crypto";
import { PartnerInitializationState, PermissionMode } from "@joko/contracts";

import { waitFor, type PairedClient } from "./fixture.js";
import { mobileFavoriteModel } from "./native-mobile-model-fixture.js";

export const nativeLocalGroupName = "Local photo group";
export const nativeNetworkGroupName = "Network photo group";

interface PhotoGroup {
  readonly id: string;
  readonly name: string;
  summary(): Promise<{ name: string; supportsGroupAvatar: boolean; avatarSha256?: string } | undefined>;
  photo(sha256: string): Promise<Uint8Array>;
}

export async function provisionNativeGroupPhotos(manager: PairedClient, backendId: string):
  Promise<Record<"local" | "network", PhotoGroup> & { readonly memberIds: readonly string[] }> {
  const { partner, partnerGroup, partnerNetwork } = manager.clients;
  const memberIds: string[] = [];
  // Distinct, reproducible member portraits make a crossed group fallback visible.
  for (const [displayName, preset] of [["Aster", "mint-crane"], ["Beryl", "peach"]] as const) {
    const { directory } = await partner.getPartnerDirectory({});
    const created = await partner.createPartner({ requestId: `native-photo-group-${displayName}`,
      expectedDirectoryRevision: directory?.revision, draft: {
        displayName, avatar: { value: { case: "presetId", value: preset } }, templateId: "general", identitySource: `You are ${displayName}.`,
        capabilities: { modelChain: [{ backendId, ...mobileFavoriteModel, effort: "medium" }], permissionMode: PermissionMode.AUTO }
      } });
    if (created.partner?.initializationState !== PartnerInitializationState.READY) throw new Error("The group Partner was not initialized.");
    const avatar = created.partner.avatar?.value;
    if (avatar?.case !== "presetId" || avatar.value !== preset) throw new Error("The group member portrait changed.");
    memberIds.push(created.partner.partnerId);
  }
  const { revision } = await partnerGroup.listPartnerGroups({});
  const { group } = await partnerGroup.createPartnerGroup({ requestId: "native-photo-local-group",
    expectedDirectoryRevision: revision, name: nativeLocalGroupName, memberIds });
  const { room } = await partnerNetwork.createPartnerNetwork({ operationId: "native-photo-network-group", name: nativeNetworkGroupName,
    displayName: "Photo owner", partnerIds: memberIds });
  if (!group || !room) throw new Error("The original photo groups could not be created.");
  return {
    memberIds,
    local: {
      id: group.id, name: nativeLocalGroupName,
      summary: async () => (await partnerGroup.getPartnerGroup({ groupId: group.id })).detail?.group,
      photo: async (sha256: string) => (await partnerGroup.readPartnerGroupAvatar({ groupId: group.id, sha256 })).jpeg
    },
    network: {
      id: room.id, name: nativeNetworkGroupName,
      summary: async () => (await partnerNetwork.getPartnerNetwork({ roomId: room.id })).snapshot?.room,
      photo: async (sha256: string) => (await partnerNetwork.readPartnerNetworkAvatar({ roomId: room.id, sha256 })).jpeg
    }
  };
}

export async function observeNativeGroupPhoto(group: PhotoGroup): Promise<string> {
  // The native picker backgrounds the client. Include the authenticated
  // foreground refresh and the original group's write in the observation.
  const updated = await waitFor(group.summary, row => row?.avatarSha256 !== undefined, `the saved avatar for ${group.name}`, 30_000);
  const digest = updated!.avatarSha256!;
  const jpeg = await group.photo(digest);
  if (createHash("sha256").update(jpeg).digest("hex") !== digest) throw new Error("The original group returned different photo bytes.");
  return digest;
}
