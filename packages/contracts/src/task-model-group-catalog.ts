import type { ListTaskModelGroupsResponse, TaskModelGroupConfig } from "./gen/joko/v1/provider_group_pb.js";

export const automaticTaskProviderGroupPrefix = "auto-provider-";
export function validTaskModelGroupRevision(groupId: string, revision: bigint): boolean {
  return revision > 0n || revision === 0n && /^auto-provider-[a-f0-9]{40}$/u.test(groupId);
}

/** Selector projection. The settings editor saves only the original configuration. */
export function selectableTaskModelGroupConfig(result: ListTaskModelGroupsResponse): TaskModelGroupConfig | undefined {
  return result.config && { ...result.config, groups: [...result.config.groups, ...(result.automaticGroups ?? [])] };
}
