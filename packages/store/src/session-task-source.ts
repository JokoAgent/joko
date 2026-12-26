import type { OperationalStore } from "./operational-store.js";
import type { SessionMessageSearchFilters } from "./types.js";

export const EXTENSION_TASK_OWNER_SCOPE = "extension-task-owners";

// Each admitted task has an immutable session-keyed receipt in addition to
// the operation-keyed replay receipt. Revocation ends control, not provenance.
export function readSessionTaskSource(store: OperationalStore, sessionId: string) {
  const record = store.findSetting<{
    readonly version: number; readonly sessionId?: string;
    readonly extensionId: string; readonly installation: string;
  }>("service", EXTENSION_TASK_OWNER_SCOPE, sessionId);
  if (!record) return { extensionId: "", installationId: "" };
  const receipt = record.value;
  if (receipt?.version !== 1 || receipt.sessionId !== sessionId
    || typeof receipt.extensionId !== "string" || !receipt.extensionId.trim()
    || typeof receipt.installation !== "string" || !receipt.installation.trim()) return undefined;
  return { extensionId: receipt.extensionId, installationId: receipt.installation };
}

/** Match the same receipt before ranking, including on the vector arm. */
export function taskSourcePredicate(sessionColumn: string, source: NonNullable<SessionMessageSearchFilters["taskSource"]>) {
  const ordinary = source === "ordinary";
  const instances = typeof source !== "object" ? undefined
    : "installationIds" in source ? source.installationIds : [source.installationId];
  const owner = `SELECT 1 FROM settings AS origin
    WHERE origin.scope_type = 'service' AND origin.scope_id = ? AND origin.key = ${sessionColumn}`;
  const valid = ` AND json_extract(origin.value_json, '$.version') = 1
    AND json_extract(origin.value_json, '$.sessionId') = ${sessionColumn}
    AND json_type(origin.value_json, '$.extensionId') = 'text'
    AND trim(json_extract(origin.value_json, '$.extensionId')) <> ''
    AND json_type(origin.value_json, '$.installation') = 'text'
    AND trim(json_extract(origin.value_json, '$.installation')) <> ''`;
  const selected = instances === undefined ? "" : instances.length === 1
    ? " AND json_extract(origin.value_json, '$.installation') = ?"
    : " AND json_extract(origin.value_json, '$.installation') IN (SELECT value FROM json_each(?))";
  return {
    clause: ordinary ? `NOT EXISTS (${owner})` : `EXISTS (${owner}${valid}${selected})`,
    params: instances === undefined ? [EXTENSION_TASK_OWNER_SCOPE]
      : [EXTENSION_TASK_OWNER_SCOPE, instances.length === 1 ? instances[0]! : JSON.stringify(instances)]
  };
}
