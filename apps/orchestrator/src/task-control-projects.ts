import { posix, win32 } from "node:path";
import {
  parseProjectArtwork, parseProjectIcon, ProjectArtworkKind, type TaskControlPeerArtwork,
  type TaskControlPeerProjectAction, type TaskControlPeerProjectProfile, type TaskControlPeerReceipt
} from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import { projectAddress } from "./session-helper-projects.js";

const token = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const publicText = (value: string, limit: number) => value.length > 0 && value.length <= limit
  && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) && !containsRecognizedCredential(value);

export function validProjectAction(input: TaskControlPeerProjectAction) {
  const { action, projectKey } = input;
  if (input.$unknown?.length || !/^[a-f0-9]{64}$/u.test(input.ownerScope) || !publicText(projectKey, 4096)) return false;
  try { projectAddress(projectKey, text => text, true); } catch { return false; }
  return action.case === "readProfile" && action.value || action.case === "prepareArtworkOnline"
    || action.case === "confirmArtwork" && token.test(action.value);
}

function validProfile(projectKey: string, value: TaskControlPeerProjectProfile) {
  const { path, hostId } = projectAddress(projectKey, text => text, true);
  const seen = new Set([path]);
  const icon = value.icon === undefined ? undefined : parseProjectIcon(value.icon);
  if (value.$unknown?.length || value.settingsVersion !== 9
    || value.name !== undefined && !publicText(value.name, 256)
    || value.icon !== undefined && (!icon || icon.kind === "image" && (icon.format !== "png" || value.icon.length > 66_000))
    || value.directories.length > 10 || value.directories.length && !value.directoriesSupported) return false;
  for (const row of value.directories) {
    if (row.$unknown?.length || row.writable === undefined || !publicText(row.path, 4096)
      || !(posix.isAbsolute(row.path) || !hostId && win32.isAbsolute(row.path)) || seen.has(row.path)) return false;
    seen.add(row.path);
  }
  return true;
}

export function readPeerArtwork(value: TaskControlPeerArtwork, online: boolean) {
  const { source, png } = value;
  if (value.$unknown?.length || !source.case || !source.value) throw new Error("Missing artwork source.");
  return parseProjectArtwork(online, {
    png, candidate: source.case === "github", source: source.case === "none" ? "" : source.value,
    kind: source.case === "none" ? ProjectArtworkKind.NONE : source.case === "local" ? ProjectArtworkKind.LOCAL
      : source.case === "website" ? ProjectArtworkKind.WEBSITE : ProjectArtworkKind.GITHUB
  });
}

function validOrigin(value: string) {
  try {
    const url = new URL(value);
    return publicText(value, 2048) && url.origin === value && url.protocol === "https:" && !url.port;
  } catch { return false; }
}

export function validProjectResult(input: TaskControlPeerProjectAction, result: TaskControlPeerReceipt["result"]) {
  const { action } = input;
  if (action.case === "readProfile") return result.case === "projectProfile" && validProfile(input.projectKey, result.value);
  if (result.case === "artworkPrompt") {
    const { origin } = result.value;
    return !result.value.$unknown?.length && token.test(result.value.token)
      && (action.case === "prepareArtworkOnline" ? origin === undefined
        : action.case === "confirmArtwork" && origin !== undefined && validOrigin(origin));
  }
  if (action.case !== "confirmArtwork" || result.case !== "artwork") return false;
  try { readPeerArtwork(result.value, true); return true; } catch { return false; }
}
