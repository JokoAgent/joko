import type { NetworkMessageLink } from "@joko/contracts";
import type { ConnectionProfile } from "./model.js";

export function networkLinkRoute(profile: ConnectionProfile, connectionGeneration: number, link: NetworkMessageLink) {
  const { groupId, position } = link;
  return { kind: "partners", profileId: profile.id, groupId, groupMessage: {
    kind: "groupMessage", groupId, profileId: profile.id, serverId: profile.serverId, deviceId: profile.deviceId,
    connectionGeneration, messageId: position.messageId, sequence: String(position.sequence), threadRootId: position.threadRootId
  } } as const;
}
