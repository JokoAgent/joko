import type { AppController } from "./controller.js";
import { sha256HexSync } from "./web-crypto.js";

export function projectCreationOwner(controller: AppController) {
  const { activeProfile, connectionState, connectionGeneration, sessionAccess, taskSource, snapshot } = controller.state;
  if (!controller.projectCreation || !activeProfile || sessionAccess || taskSource?.kind === "joined" || connectionState !== "connected") return;
  const { id, origin, serverId, deviceId } = activeProfile;
  const profile = sha256HexSync(new TextEncoder().encode(JSON.stringify([id, origin, serverId, deviceId])));
  return { profile, id, key: JSON.stringify([profile, connectionGeneration, snapshot?.generation?.toString()]) };
}

// Store one key per operation. Concurrent windows never overwrite one another
// and neither the draft, repository nor selected paths enter browser storage.
const marker = "joko.project-creation.v1.";
const operation = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;
export function rememberProjectCreation(profile: string, operationId: string): boolean {
  if (!operation.test(operationId)) return false;
  try {
    window.localStorage.setItem(marker + profile + "." + operationId, "pending");
    return true;
  } catch { return false; }
}

export function forgetProjectCreation(profile: string, operationId: string) {
  if (!operation.test(operationId)) return;
  try { window.localStorage.removeItem(marker + profile + "." + operationId); } catch { /* Retry on the next read. */ }
}

export function pendingProjectCreations(profile: string) {
  const result: string[] = [];
  const prefix = marker + profile + ".";
  try {
    const storage = window.localStorage;
    for (let i = 0; i < storage.length && result.length < 16; i++) {
      const key = storage.key(i);
      if (key?.startsWith(prefix) && operation.test(key.slice(prefix.length)) && storage.getItem(key) === "pending") {
        result.push(key.slice(prefix.length));
      }
    }
  } catch { /* The in-memory receipt can still be checked in the dialog. */ }
  return result;
}
