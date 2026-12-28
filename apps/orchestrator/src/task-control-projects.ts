import { createHash } from "node:crypto";
import { toBinary } from "@bufbuild/protobuf";
import { posix, win32 } from "node:path";
import {
  parseProjectArtwork, parseProjectIcon, parseProjectRepository, ProjectArtworkKind,
  TaskControlPeerProjectDraftSchema, type TaskControlPeerProjectDraft, type TaskControlPeerArtwork,
  type TaskControlPeerProjectAction, type TaskControlPeerProjectProfile, type TaskControlPeerReceipt,
  TaskControlPeerProjectPatchSchema, type TaskControlPeerProjectPatch, type TaskControlPeerProjectDirectory
} from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import { projectAddress } from "./session-helper-projects.js";

const token = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const publicText = (value: string, limit: number) => value.length > 0 && value.length <= limit
  && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) && !containsRecognizedCredential(value);

export function projectPatchDigest(value: TaskControlPeerProjectPatch) {
  return createHash("sha256").update(toBinary(TaskControlPeerProjectPatchSchema, value)).digest("hex");
}

function validIcon(value: string) {
  const icon = parseProjectIcon(value);
  return !!icon && (icon.kind !== "image" || icon.format === "png" && value.length <= 66_000);
}

function validPatch(key: string, value: TaskControlPeerProjectPatch, creation = false) {
  const { name, icon, notificationsMuted, directories } = value;
  if (value.$unknown?.length) return false;
  if (notificationsMuted !== undefined) return !creation && name === undefined && icon === undefined && !directories;
  return (creation || name !== undefined || icon !== undefined || !!directories) && (!name || publicText(name, 80) && name.trim() === name)
    && (!icon || validIcon(icon)) && (!directories || !directories.$unknown?.length && validDirectories(key, directories.entries));
}

export function projectDraftDigest(value: TaskControlPeerProjectDraft) {
  return createHash("sha256").update(toBinary(TaskControlPeerProjectDraftSchema, value)).digest("hex");
}

const directoryPath = (path: string) => publicText(path, 4096) && (posix.isAbsolute(path) || win32.isAbsolute(path));

function validDraft(value: TaskControlPeerProjectDraft) {
  const { workingDirectory, repositoryUrl, adapterKind, backendId, profile } = value;
  return !value.$unknown?.length && publicText(backendId, 256) && publicText(adapterKind, 128)
    && (workingDirectory === undefined || directoryPath(workingDirectory))
    && (repositoryUrl === undefined || publicText(repositoryUrl, 4096) && parseProjectRepository(repositoryUrl)?.url === repositoryUrl)
    && !!profile && validPatch(workingDirectory ? "local:" + workingDirectory : "", profile, true);
}

export function validProjectAction(input: TaskControlPeerProjectAction) {
  const { action, projectKey } = input;
  if (input.$unknown?.length || !/^[a-f0-9]{64}$/u.test(input.ownerScope)) return false;
  if (action.case === "registration") {
    const { phase, operationId, inputDigest } = action.value;
    return !projectKey && !action.value.$unknown?.length && /^[a-f0-9]{64}$/u.test(operationId) && /^[a-f0-9]{64}$/u.test(inputDigest)
      && (phase.case === "preview" && validDraft(phase.value) && inputDigest === projectDraftDigest(phase.value)
        || phase.case === "confirm" && token.test(phase.value) || phase.case === "status" && phase.value);
  }
  if (!publicText(projectKey, 4096)) return false;
  try { projectAddress(projectKey, text => text, true); } catch { return false; }
  if (action.case === "edit") {
    const { phase, operationId, inputDigest } = action.value;
    return !action.value.$unknown?.length && /^[a-f0-9]{64}$/u.test(operationId) && /^[a-f0-9]{64}$/u.test(inputDigest)
      && (phase.case === "preview" && validPatch(projectKey, phase.value) && inputDigest === projectPatchDigest(phase.value)
        || phase.case === "confirm" && token.test(phase.value) || phase.case === "status" && phase.value);
  }
  return action.case === "readProfile" && action.value || action.case === "prepareArtworkOnline"
    || action.case === "confirmArtwork" && token.test(action.value);
}

function validProfile(projectKey: string, value: TaskControlPeerProjectProfile) {
  return !value.$unknown?.length && value.settingsVersion === 9
    && (value.name === undefined || publicText(value.name, 256))
    && (value.icon === undefined || validIcon(value.icon))
    && (!value.directories.length || value.directoriesSupported) && validDirectories(projectKey, value.directories);
}

function validDirectories(projectKey: string, entries: TaskControlPeerProjectDirectory[]) {
  const { path, hostId } = projectKey ? projectAddress(projectKey, text => text, true) : { path: "", hostId: undefined };
  const seen = new Set([path]);
  if (entries.length > 10) return false;
  for (const row of entries) {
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
  if (action.case === "registration") {
    const { phase } = action.value;
    if (phase.case === "preview") {
      if (result.case !== "registrationReview" || result.value.$unknown?.length || !token.test(result.value.token)) return false;
      const { backendId, workingDirectory, restore, previous } = result.value;
      return publicText(backendId, 256) && directoryPath(workingDirectory) && workingDirectory.length <= 4090
        && (!phase.value.workingDirectory || phase.value.workingDirectory === workingDirectory)
        && (!restore || !!phase.value.workingDirectory && !phase.value.repositoryUrl)
        && (restore && phase.value.profile?.directories ? validDirectories("local:" + workingDirectory, previous) : !previous.length);
    }
    return result.case === "registeredProject" && !result.value.$unknown?.length && result.value.workingDirectory.length <= 4090
      && directoryPath(result.value.workingDirectory);
  }
  if (action.case === "edit") {
    const { phase } = action.value;
    if (phase.case === "preview") return result.case === "projectEditReview" && !result.value.$unknown?.length
      && token.test(result.value.token) && (phase.value.directories ? validDirectories(input.projectKey, result.value.previous)
        : !result.value.previous.length);
    return result.case === "projectSaved" && !result.value.$unknown?.length && result.value.saved;
  }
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
