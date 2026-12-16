import type { OperationalStore } from "@joko/store";
import type { CredentialVault, EncryptedCredential } from "../credential-vault.js";
import type { McpAppRecord } from "./types.js";

// Keep the extension wire name so existing SDK clients can discover this capability.
export const stateKey = "cindy/view-state";
export const stateLimits = { version: 1, maxBytes: 65_536, maxSessionBytes: 1_048_576 };
export interface ViewStateStorage {
  read(sessionId: string, cardId: string, record: McpAppRecord): unknown;
  write(sessionId: string, cardId: string, record: McpAppRecord, snapshot: string | null): void;
}

export class StateError extends Error {}

export function stateSnapshot(value: unknown): string | null {
  if (value === null) return null;
  const invalid = (): never => { throw new StateError("CINDY_VIEW_STATE_INVALID"); };
  if (typeof value !== "object" || Array.isArray(value)) return invalid();
  let budget = 8192;
  function check(item: unknown, depth: number): void {
    if (--budget < 0) invalid();
    if (item === null || typeof item === "string" || typeof item === "boolean" || Number.isFinite(item)) return;
    if (typeof item !== "object" || depth > 16) return invalid();
    const array = Array.isArray(item);
    if (!array && ![null, Object.prototype].includes(Object.getPrototypeOf(item))) invalid();
    const keys = Reflect.ownKeys(item);
    if (array && keys.length !== item.length + 1) invalid();
    for (const [index, name] of keys.entries()) {
      if (array && name === "length") continue;
      if (typeof name !== "string" || (array && name !== String(index))) invalid();
      const property = Object.getOwnPropertyDescriptor(item, name);
      if (!property?.enumerable || !("value" in property)) return invalid();
      check(property.value, depth + 1);
    }
    if ("type" in item && item.type === "resource_link" && "uri" in item && typeof item.uri === "string"
      && /^(?:file|joko(?:-media)?|cindy-media|library|handoff):/iu.test(item.uri))
      throw new StateError("CINDY_VIEW_STATE_LOCAL_REFERENCE");
  }
  check(value, 1);
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > stateLimits.maxBytes) throw new StateError("CINDY_VIEW_STATE_TOO_LARGE");
  return json;
}

// History cleanup erases this prefix together with the original private cards.
// The synchronous transaction is also the save barrier for a newly opened View.
const prefix = "runtime.mcp-app-card.state.";
interface StoredState { bytes: number; sealed: EncryptedCredential }
export function privateViewState(store: OperationalStore, vault: CredentialVault,
  readCard: (sessionId: string, cardId: string) => McpAppRecord): ViewStateStorage {
  function binding(sessionId: string, cardId: string, record: McpAppRecord) {
    const original = readCard(sessionId, cardId);
    if (original.serverId !== record.serverId || original.serverRevision !== record.serverRevision ||
      original.resourceUri !== record.resourceUri || original.tool.name !== record.tool.name)
      throw new StateError("MCP_APP_CARD_UNAVAILABLE");
    return JSON.stringify([prefix, sessionId, cardId, record.serverId, record.serverRevision, record.resourceUri, record.tool.name]);
  }
  return {
    read(sessionId, cardId, record) {
      const reference = binding(sessionId, cardId, record);
      const entry = store.findSetting<StoredState>("session", sessionId, prefix + cardId)?.value;
      if (!entry) return null;
      const json = vault.open(entry.sealed, reference);
      const value: unknown = JSON.parse(json);
      if (stateSnapshot(value) !== json || Buffer.byteLength(json) !== entry.bytes) throw new Error("Invalid saved state");
      return value;
    },
    write(sessionId, cardId, record, snapshot) {
      store.transaction(() => {
        const reference = binding(sessionId, cardId, record);
        const key = prefix + cardId;
        if (snapshot === null) {
          store.deleteSetting("session", sessionId, key);
          return;
        }
        const bytes = Buffer.byteLength(snapshot);
        let total = bytes;
        for (const row of store.listSettingsByKeyPrefix("session", sessionId, prefix)) {
          if (row.key === key) continue;
          const used = (row.value as StoredState).bytes;
          if (!Number.isSafeInteger(used) || used < 1 || used > stateLimits.maxBytes) throw new Error("Invalid quota");
          total += used;
        }
        if (total > stateLimits.maxSessionBytes) throw new StateError("CINDY_VIEW_STATE_QUOTA_EXCEEDED");
        store.setSetting("session", sessionId, key, { bytes, sealed: vault.seal(snapshot, reference) });
      });
    }
  };
}
