import { realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { AgentImportError, createImportedEnvironmentStore, fingerprint, importedEnvironmentKey, validateNativePartnerPackage, type ImportReceipt } from "@joko/agent-import";
import type { OperationalStore } from "@joko/store";
import type { CredentialVault } from "./credential-vault.js";

const SCOPE_TYPE = "service"; const SCOPE_ID = "orchestrator";
const RECEIPT_PREFIX = "partner-import.receipt.";
const ENVIRONMENT_PREFIX = "partner-import.private.";
const environmentStorageKey = (key: string): string => ENVIRONMENT_PREFIX + fingerprint(key);
interface StoredImportCipher {
  readonly algorithm: "aes-256-gcm"; readonly nonceHex: string; readonly ciphertextHex: string; readonly tagHex: string;
}
function cipherBytes(value: unknown, size?: number): Buffer {
  if (typeof value !== "string" || value.length % 2 !== 0 || !/^[0-9a-f]+$/u.test(value) || size !== undefined && value.length !== size * 2) throw new AgentImportError("CREDENTIAL_STORAGE_INVALID");
  return Buffer.from(value, "hex");
}

/** SQLite commits safe progress before effects; private archives use the existing vault and master key. */
export class PartnerImportStorage {
  readonly environment;
  readonly #executionRoot: string;
  constructor(private readonly store: OperationalStore, private readonly vault: CredentialVault, dataDirectory: string) {
    this.#executionRoot = join(realpathSync(dataDirectory), "partner-import-executions");
    this.environment = createImportedEnvironmentStore({
      read: async (key, assertOwner) => {
        assertOwner(); const stored = store.findSetting<{ version: 1; sealed: StoredImportCipher }>(SCOPE_TYPE, SCOPE_ID, environmentStorageKey(key));
        if (!stored) return null;
        const value = stored.value;
        if (!value || value.version !== 1 || !value.sealed || Object.keys(value).some(field => !["version", "sealed"].includes(field))) throw new AgentImportError("CREDENTIAL_STORAGE_INVALID");
        let decoded: string; try {
          const sealed = value.sealed;
          if (sealed.algorithm !== "aes-256-gcm" || !fields(sealed as unknown as Record<string, unknown>, ["algorithm", "nonceHex", "ciphertextHex", "tagHex"])) throw new AgentImportError("CREDENTIAL_STORAGE_INVALID");
          decoded = vault.open({ algorithm: sealed.algorithm, nonce: cipherBytes(sealed.nonceHex, 12).toString("base64"),
            ciphertext: cipherBytes(sealed.ciphertextHex).toString("base64"), tag: cipherBytes(sealed.tagHex, 16).toString("base64") }, key);
        } catch { throw new AgentImportError("CREDENTIAL_STORAGE_INVALID"); }
        assertOwner(); return decoded;
      },
      write: async (key, value, assertOwner) => {
        assertOwner(); const cipher = vault.seal(value, key); assertOwner();
        // The Store redacts strings. Base64 ciphertext can randomly resemble a
        // credential, so persist authenticated bytes in an unambiguous alphabet.
        const sealed: StoredImportCipher = { algorithm: cipher.algorithm, nonceHex: Buffer.from(cipher.nonce, "base64").toString("hex"),
          ciphertextHex: Buffer.from(cipher.ciphertext, "base64").toString("hex"), tagHex: Buffer.from(cipher.tag, "base64").toString("hex") };
        store.setSetting(SCOPE_TYPE, SCOPE_ID, environmentStorageKey(key), { version: 1, sealed }); assertOwner();
      },
      remove: async (key, assertOwner) => { assertOwner(); store.deleteSetting(SCOPE_TYPE, SCOPE_ID, environmentStorageKey(key)); assertOwner(); },
    });
  }

  async createExecutionDirectory(partnerId: string, assertOwner: () => void): Promise<{ directory: string; cleanup(): Promise<void> }> {
    const parent = await this.#executionParent(partnerId, true, assertOwner);
    if (parent === undefined) throw new AgentImportError("CREDENTIAL_STORAGE_UNAVAILABLE");
    assertOwner();
    const directory = await mkdtemp(join(parent, "run-"));
    const identity = await lstat(directory);
    return { directory, cleanup: async () => {
      if (await this.#executionParent(partnerId, false, () => undefined) === undefined) return;
      const current = await lstat(directory).catch(error => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (current === undefined) return;
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new AgentImportError("CREDENTIAL_STORAGE_INVALID");
      }
      await rm(directory, { recursive: true, force: true });
    } };
  }

  async removeExecutionDirectories(partnerId: string, assertOwner: () => void): Promise<void> {
    const parent = await this.#executionParent(partnerId, false, assertOwner);
    if (parent === undefined) return;
    assertOwner();
    await rm(parent, { recursive: true, force: true });
  }

  async #executionParent(partnerId: string, create: boolean, assertOwner: () => void): Promise<string | undefined> {
    const parent = join(this.#executionRoot, fingerprint(partnerId));
    for (const directory of [this.#executionRoot, parent]) {
      assertOwner();
      if (create) await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      const info = await lstat(directory).catch(error => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (info === undefined) return undefined;
      if (!info.isDirectory() || info.isSymbolicLink() || relative(directory, await realpath(directory)) !== ""
        || process.platform !== "win32" && (info.mode & 0o077) !== 0) {
        throw new AgentImportError("CREDENTIAL_STORAGE_INVALID");
      }
    }
    return parent;
  }

  readReceipt(requestId: string): ImportReceipt | undefined {
    const value = this.store.findSetting<unknown>(SCOPE_TYPE, SCOPE_ID, receiptKey(requestId))?.value;
    if (value === undefined) return undefined;
    const receipt = readStoredReceipt(value);
    if (receipt.result.requestId !== requestId) throw new AgentImportError("IMPORT_RECEIPT_INVALID");
    return receipt;
  }
  saveReceipt(receipt: ImportReceipt): number {
    validateImportReceipt(receipt);
    this.store.setSetting(SCOPE_TYPE, SCOPE_ID, receiptKey(receipt.result.requestId), receipt);
    return Buffer.byteLength(JSON.stringify(receipt));
  }
  rejectUncreatedPartner(receipt: ImportReceipt): ImportReceipt["result"] {
    const rejected: ImportReceipt = { ...receipt, creationRejected: "IMPORT_NAME_EXISTS", checkpointCleared: true, result: {
      ...receipt.result, status: "needs-attention",
      checks: [...receipt.result.checks.filter(check => check.entryId !== "creation"),
        { entryId: "creation", status: "needs-attention", message: "IMPORT_NAME_EXISTS" }]
    } };
    this.store.transaction(() => {
      this.saveReceipt(rejected);
      this.store.deleteSetting(SCOPE_TYPE, SCOPE_ID, environmentStorageKey(importedEnvironmentKey(receipt.result.partnerId)));
    });
    return rejected.result;
  }
  listReceipts(): ImportReceipt[] {
    const result: ImportReceipt[] = [];
    for (const setting of this.store.listSettingsByKeyPrefix(SCOPE_TYPE, SCOPE_ID, RECEIPT_PREFIX)) {
      result.push(readStoredReceipt(setting.value));
    }
    return result;
  }
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function readStoredReceipt(value: unknown): ImportReceipt {
  validateImportReceipt(value);
  // The Store represented an explicitly undefined optional field as JSON null.
  if (value.result.canonicalSessionId === null) delete value.result.canonicalSessionId;
  return value;
}

function receiptKey(id: string): string {
  if (!/^[A-Za-z0-9_-]{16,100}$/.test(id)) throw new AgentImportError("INVALID_SELECTION"); return RECEIPT_PREFIX + fingerprint(id);
}
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function fields(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(child => typeof child === "string"); }

/** No missing-field defaults or older receipt readers; validation never includes source content in errors. */
export function validateImportReceipt(value: unknown): asserts value is ImportReceipt {
  if (record(value) && value.nativePackage !== undefined) validateNativePartnerPackage(value.nativePackage);
  const required = ["version", "selectionHash", "submissionHash", "deferSetup", "result", "entryNames", "copied", "environmentSaved", "checkpointSaved", "checkpointCleared", "partnerCreated", "cancelled", "routines"];
  if (!record(value) || !fields(value, required, ["creationRejected", "nativePackage", "bots", "grokOwnerHash"]) || value.version !== 1 || typeof value.selectionHash !== "string" || !/^[a-f0-9]{64}$/.test(value.selectionHash)
    || value.grokOwnerHash !== undefined && (typeof value.grokOwnerHash !== "string" || !/^[a-f0-9]{64}$/.test(value.grokOwnerHash))
    || typeof value.submissionHash !== "string" || !/^[a-f0-9]{64}$/.test(value.submissionHash)
    || ["deferSetup", "environmentSaved", "checkpointSaved", "checkpointCleared", "partnerCreated", "cancelled"].some(key => typeof value[key] !== "boolean")
    || value.creationRejected !== undefined && value.creationRejected !== "IMPORT_NAME_EXISTS"
    || !strings(value.copied) || !record(value.entryNames) || Object.values(value.entryNames).some(name => typeof name !== "string")
    || !record(value.result) || !fields(value.result, ["requestId", "partnerId", "status", "checks", "saved", "savedEntryIds"], ["canonicalSessionId"])
    || typeof value.result.requestId !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(value.result.requestId)
    || typeof value.result.partnerId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value.result.partnerId)
    || !["running", "complete", "needs-attention"].includes(String(value.result.status)) || typeof value.result.saved !== "boolean" || !strings(value.result.savedEntryIds)
    || !Array.isArray(value.result.checks) || value.result.checks.some(check => !record(check) || !fields(check, ["entryId", "status"], ["message", "progress"])
      || typeof check.entryId !== "string" || !["copied", "verified", "needs-attention", "taken-over", "paused"].includes(String(check.status))
      || check.message !== undefined && (typeof check.message !== "string" || !/^[A-Z][A-Z_]+$/.test(check.message))
      || check.progress !== undefined && (!record(check.progress) || !fields(check.progress, ["saved", "total"])
        || !Number.isSafeInteger(check.progress.saved) || !Number.isSafeInteger(check.progress.total) || Number(check.progress.saved) < 0 || Number(check.progress.total) < Number(check.progress.saved)))
    || value.bots !== undefined && (!record(value.bots) || Object.entries(value.bots).some(([id, bot]) =>
      !/^bot-(telegram|discord)-[a-f0-9]{20}$/u.test(id) || !record(bot) || !fields(bot, ["phase"], ["original", "changed", "restarted"])
      || !["stopping", "stopped", "connecting", "restoring", "connected"].includes(String(bot.phase))
      || bot.original !== undefined && typeof bot.original !== "boolean" && bot.original !== "on" && bot.original !== "off"
        && bot.original !== "true" && bot.original !== "false"
      || bot.changed !== undefined && typeof bot.changed !== "boolean" || bot.restarted !== undefined && typeof bot.restarted !== "boolean"))
    || !record(value.routines) || Object.values(value.routines).some(routine => !record(routine) || !fields(routine, ["id", "phase"], ["sourceRestored"])
      || typeof routine.id !== "string" || !["created", "verified", "pausing-source", "source-paused", "complete"].includes(String(routine.phase))
      || routine.sourceRestored !== undefined && typeof routine.sourceRestored !== "boolean")) throw new AgentImportError("IMPORT_RECEIPT_INVALID");
}
