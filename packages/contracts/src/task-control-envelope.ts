import { fromBinary } from "@bufbuild/protobuf";
import { TaskControlPeerRequestSchema, type TaskControlPeerRequest } from "./gen/joko/v1/hosted_agent_pb.js";

export const taskControlRequestLimit = 32 * 1024;
export const projectPreviewRequestLimit = 192 * 1024;
const responseLimit = 256 * 1024;

// Only a project preview may include a normalized thumbnail and ten paths.
// Its receipt also echoes the request and lists the existing grants.
export function taskControlLimits({ change }: TaskControlPeerRequest) {
  const project = change.case === "projectAction" ? change.value.action : undefined;
  return (project?.case === "edit" || project?.case === "registration") && project.value.phase.case === "preview"
    ? { request: projectPreviewRequestLimit, response: 384 * 1024 }
    : { request: taskControlRequestLimit, response: responseLimit };
}

export function withinTaskControlEnvelope(bytes: Uint8Array, responseBytes = 0) {
  if (bytes.byteLength <= taskControlRequestLimit && responseBytes <= responseLimit) return true;
  if (bytes.byteLength > projectPreviewRequestLimit) return false;
  try {
    const limits = taskControlLimits(fromBinary(TaskControlPeerRequestSchema, bytes));
    return bytes.byteLength <= limits.request && responseBytes <= limits.response;
  } catch { return false; }
}
