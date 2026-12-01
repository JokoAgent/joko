import type { SetupPluginCredential } from "./gen/joko/v1/settings_pb.js";

export function setupPluginCredentialId(value: Pick<SetupPluginCredential,
  "backendId" | "packageName" | "marketName" | "contentRevision" | "bindingName" | "fieldKey" | "declarationSha256">): string {
  return JSON.stringify([value.backendId, value.packageName, value.marketName, value.contentRevision,
    value.bindingName, value.fieldKey, value.declarationSha256]);
}
