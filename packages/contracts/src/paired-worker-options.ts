import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { base64Encode } from "@bufbuild/protobuf/wire";
import { ManagePairedWorkerRequestSchema, OpenPairedWorkerInDirectorySchema, OpenPairedWorkerSchema, type ManagePairedWorkerRequest } from "./gen/joko/v1/collaboration_pb.js";
import { PermissionMode } from "./gen/joko/v1/capability_pb.js";

/** The original Store operation body is this base64 string, including the route and optimistic revisions.
 * The Store hashes strings as the serialized tuple ["string", value]. */
export function pairedWorkerRequestBody(request: ManagePairedWorkerRequest): string {
  return base64Encode(toBinary(ManagePairedWorkerRequestSchema, request));
}

export function pairedWorkerOpenCommand(input: MessageInitShape<typeof OpenPairedWorkerSchema>, workingDirectory?: string, fingerprint?: string): ManagePairedWorkerRequest["command"] {
  const open = create(OpenPairedWorkerSchema, input);
  if (fingerprint !== undefined) {
    if (!workingDirectory || !/^sha256:[a-f0-9]{64}$/u.test(fingerprint)) throw new Error("Missing paired Worker directory review.");
    return { case: "openInDirectory", value: create(OpenPairedWorkerInDirectorySchema, { open, reviewedDirectory: { workingDirectory, fingerprint } }) };
  }
  return workingDirectory === undefined ? { case: "open", value: open }
    : { case: "openInDirectory", value: create(OpenPairedWorkerInDirectorySchema, { open, workingDirectory }) };
}

export const pairedWorkerPermissionModes = {
  ask: PermissionMode.ASK, auto: PermissionMode.AUTO, bypassPermissions: PermissionMode.BYPASS_PERMISSIONS
} as const;
export type PairedWorkerPermission = keyof typeof pairedWorkerPermissionModes;

export function pairedWorkerPermission(value: PermissionMode): PairedWorkerPermission {
  switch (value) {
    case PermissionMode.ASK: return "ask";
    case PermissionMode.AUTO: return "auto";
    case PermissionMode.BYPASS_PERMISSIONS: return "bypassPermissions";
    default: throw new Error("Unsupported paired Worker permission mode.");
  }
}
