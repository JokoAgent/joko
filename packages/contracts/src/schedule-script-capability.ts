import { ScheduleScriptCapability } from "./gen/joko/v1/runtime_pb.js";

const scriptPermissions = {
  "sessions.dispatch": ScheduleScriptCapability.SESSIONS_DISPATCH,
  "usage.read": ScheduleScriptCapability.USAGE_READ,
  "providers.paired.read": ScheduleScriptCapability.PAIRED_PROVIDER_READ,
  "github.read": ScheduleScriptCapability.GITHUB_READ,
  "feishu.read": ScheduleScriptCapability.FEISHU_READ,
  "settings.read": ScheduleScriptCapability.SETTINGS_READ,
  "jira.read": ScheduleScriptCapability.JIRA_READ,
  "jira.comment": ScheduleScriptCapability.JIRA_COMMENT
} as const;

export type ScheduleScriptPermission = keyof typeof scriptPermissions;
export const scheduleScriptPermissions = Object.keys(scriptPermissions) as readonly ScheduleScriptPermission[];

export function isScheduleScriptPermission(value: unknown): value is ScheduleScriptPermission {
  return typeof value === "string" && Object.hasOwn(scriptPermissions, value);
}

export function scheduleScriptPermission(value: ScheduleScriptCapability): ScheduleScriptPermission | undefined {
  return scheduleScriptPermissions.find(name => scriptPermissions[name] === value);
}

export function scheduleScriptPermissionValue(name: ScheduleScriptPermission): ScheduleScriptCapability {
  return scriptPermissions[name];
}
