import { Buffer } from "node:buffer";
import type { OperationalStore } from "@joko/store";
import type { CredentialVault, EncryptedCredential } from "../credential-vault.js";
import { parseExtensionRoutingData } from "../extension-settings.js";

export const MAIL_RECORDS_SOFT_MAX_ENTRIES = 500;
export const MAIL_RECORDS_SOFT_MAX_BYTES = 512 * 1024;
export const MAIL_RECORDS_HARD_MAX_BYTES = 4 * 1024 * 1024;

export const MAIL_RECORDS_SETTING_OWNER = "extension-mail-records";
const LEGACY_KV_SETTING_OWNER = "extension-runtime-kv";

const MAX_KEY_LENGTH = 64;
const MAX_ID_LENGTH = 2048;
const MAX_CALL_ID_LENGTH = 128;
const MAX_FINGERPRINT_BYTES = 4096;
const MAX_LOCATOR_BYTES = 16 * 1024;
const MAX_RECEIPT_BYTES = 32 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_STATES = new Set(["draft", "pending", "sent", "deleted"]);

export type MailDraftRecordState = "draft" | "pending" | "sent" | "deleted";

export interface MailDraftRecord {
  account: string;
  draftId: string;
  fingerprint?: unknown;
  locator?: unknown;
  callId: string;
  state: MailDraftRecordState;
  receipt?: Record<string, unknown>;
  continuePending?: boolean;
  updatedAt?: number;
}

export interface MailDraftRecordDocument {
  version: 1;
  migratedFromKv: boolean;
  legacyKvCleaned: boolean;
  records: Record<string, MailDraftRecord>;
}

export interface MailRecordPruneLimits {
  softMaxEntries: number;
  softMaxBytes: number;
  hardMaxBytes: number;
}

export interface MailDraftRecordStore {
  readStrict(extensionId: string): MailDraftRecordDocument | null;
  write(extensionId: string, doc: MailDraftRecordDocument): void;
  remove(extensionId: string): void;
}

export interface LegacyMailKvStore {
  readStrict(extensionId: string): Record<string, unknown>;
  write(extensionId: string, data: Record<string, unknown>): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeJsonValue(value: unknown, depth = 0): { ok: true; value: unknown } | { ok: false } {
  if (depth > 16) return { ok: false };
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (item === undefined) {
        out.push(null);
        continue;
      }
      const next = sanitizeJsonValue(item, depth + 1);
      if (!next.ok) return { ok: false };
      out.push(next.value);
    }
    return { ok: true, value: out };
  }
  if (!isPlainObject(value)) return { ok: false };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k)) return { ok: false };
    if (v === undefined) continue;
    const next = sanitizeJsonValue(v, depth + 1);
    if (!next.ok) return { ok: false };
    out[k] = next.value;
  }
  return { ok: true, value: out };
}

function parseBoundedJson(value: unknown, maxBytes: number): { ok: true; value: unknown } | { ok: false } {
  const sanitized = sanitizeJsonValue(value);
  if (!sanitized.ok) return { ok: false };
  let text: string;
  try {
    text = JSON.stringify(sanitized.value);
  } catch {
    return { ok: false };
  }
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false };
  }
  return { ok: true, value: sanitized.value };
}

export function isValidMailDraftRecordKey(key: unknown): key is string {
  return typeof key === "string" && key.length > 0 && key.length <= MAX_KEY_LENGTH && !FORBIDDEN_KEYS.has(key);
}

export function parseMailDraftRecord(value: unknown): MailDraftRecord | null {
  if (!isPlainObject(value)) return null;
  const account = value.account;
  const draftId = value.draftId;
  const callId = value.callId;
  const state = value.state;
  if (typeof account !== "string" || !account || account.length > MAX_ID_LENGTH) return null;
  if (typeof draftId !== "string" || !draftId || draftId.length > MAX_ID_LENGTH) return null;
  if (typeof callId !== "string" || !callId || callId.length > MAX_CALL_ID_LENGTH) return null;
  if (typeof state !== "string" || !VALID_STATES.has(state)) return null;

  const record: MailDraftRecord = {
    account,
    draftId,
    callId,
    state: state as MailDraftRecordState,
  };

  if (value.fingerprint !== undefined) {
    const parsed = parseBoundedJson(value.fingerprint, MAX_FINGERPRINT_BYTES);
    if (!parsed.ok) return null;
    record.fingerprint = parsed.value;
  }
  if (value.locator !== undefined) {
    const parsed = parseBoundedJson(value.locator, MAX_LOCATOR_BYTES);
    if (!parsed.ok) return null;
    record.locator = parsed.value;
  }
  if (value.receipt !== undefined) {
    if (!isPlainObject(value.receipt)) return null;
    const parsed = parseBoundedJson(value.receipt, MAX_RECEIPT_BYTES);
    if (!parsed.ok || !isPlainObject(parsed.value)) return null;
    record.receipt = parsed.value;
  }
  if (value.continuePending !== undefined) {
    if (typeof value.continuePending !== "boolean") return null;
    record.continuePending = value.continuePending;
  }
  if (value.updatedAt !== undefined) {
    if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt) || value.updatedAt < 0) return null;
    record.updatedAt = value.updatedAt;
  }
  return record;
}

/** Lossless legacy migration: promote legacy Joko `settledAt` timestamps to `updatedAt` when absent. */
export function parseLegacyMailDraftRecord(value: unknown): MailDraftRecord | null {
  if (!isPlainObject(value)) return null;
  if (value.updatedAt === undefined && typeof value.settledAt === "number" && Number.isFinite(value.settledAt) && value.settledAt >= 0) {
    return parseMailDraftRecord({ ...value, updatedAt: value.settledAt });
  }
  return parseMailDraftRecord(value);
}

export function cloneMailDraftRecords(records: Record<string, MailDraftRecord>): Record<string, MailDraftRecord> {
  const out: Record<string, MailDraftRecord> = {};
  for (const [key, value] of Object.entries(records)) {
    if (!isValidMailDraftRecordKey(key)) continue;
    const parsed = parseMailDraftRecord(value);
    if (parsed) out[key] = parsed;
  }
  return out;
}

export function serializeMailDraftRecordDocument(doc: MailDraftRecordDocument, hardMaxBytes: number): string {
  const text = JSON.stringify(doc);
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > hardMaxBytes) {
    throw new Error("MAIL_RECORDS_TOO_LARGE");
  }
  return text;
}

export function parseMailDraftRecordDocument(raw: unknown): MailDraftRecordDocument {
  if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.records)) {
    throw new Error("INVALID_MAIL_RECORDS_DOCUMENT");
  }
  if (typeof raw.migratedFromKv !== "boolean" || typeof raw.legacyKvCleaned !== "boolean") {
    throw new Error("INVALID_MAIL_RECORDS_DOCUMENT");
  }
  const records: Record<string, MailDraftRecord> = {};
  for (const [key, value] of Object.entries(raw.records)) {
    if (!isValidMailDraftRecordKey(key)) {
      throw new Error("INVALID_MAIL_RECORDS_DOCUMENT");
    }
    const parsed = parseMailDraftRecord(value);
    if (!parsed) {
      throw new Error("INVALID_MAIL_RECORDS_DOCUMENT");
    }
    records[key] = parsed;
  }
  return {
    version: 1,
    migratedFromKv: raw.migratedFromKv,
    legacyKvCleaned: raw.legacyKvCleaned,
    records,
  };
}

/** Owner-scoped encrypted mail draft routing record store backed by OperationalStore. */
export function createOperationalMailDraftRecordStore(options: {
  readonly store: OperationalStore;
  readonly vault: CredentialVault;
  readonly hardMaxBytes?: number;
}): MailDraftRecordStore {
  const hardMaxBytes = options.hardMaxBytes ?? MAIL_RECORDS_HARD_MAX_BYTES;
  return {
    readStrict(extensionId) {
      const sealed = options.store.findSetting<EncryptedCredential>("service", MAIL_RECORDS_SETTING_OWNER, extensionId)?.value;
      if (!sealed) return null;
      const opened = options.vault.open(sealed, extensionId);
      const parsed: unknown = JSON.parse(opened);
      return parseMailDraftRecordDocument(parsed);
    },

    write(extensionId, doc) {
      const normalized = parseMailDraftRecordDocument(doc);
      const text = serializeMailDraftRecordDocument(normalized, hardMaxBytes);
      options.store.setSetting("service", MAIL_RECORDS_SETTING_OWNER, extensionId, options.vault.seal(text, extensionId));
    },

    remove(extensionId) {
      options.store.deleteSetting("service", MAIL_RECORDS_SETTING_OWNER, extensionId);
    },
  };
}

/** Strict adapter over legacy extension `/kv` storage for one-time migration and cleanup. */
export function createOperationalLegacyMailKvAdapter(options: {
  readonly store: OperationalStore;
  readonly vault: CredentialVault;
  readonly redact: (text: string) => string;
}): LegacyMailKvStore {
  return {
    readStrict(extensionId) {
      const sealed = options.store.findSetting<EncryptedCredential>("service", LEGACY_KV_SETTING_OWNER, extensionId)?.value;
      if (!sealed) return {};
      const opened = options.vault.open(sealed, extensionId);
      const parsed: unknown = JSON.parse(opened);
      if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.data)) {
        throw new SyntaxError("INVALID_LEGACY_KV");
      }
      return parsed.data;
    },

    write(extensionId, data) {
      const raw = JSON.stringify(data);
      const validated = parseExtensionRoutingData(raw, texts => texts.some(text => options.redact(text) !== text));
      options.store.setSetting(
        "service",
        LEGACY_KV_SETTING_OWNER,
        extensionId,
        options.vault.seal(JSON.stringify({ version: 1, data: validated }), extensionId),
      );
    },
  };
}
