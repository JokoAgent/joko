import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactSecrets } from "@joko/core";

import type {
  PartnerCapabilitiesRecord,
  PartnerDirectoryState,
  PartnerDraft,
  PartnerInitializationErrorCode,
  PartnerInitializationState,
  PartnerInvitationStage,
  PartnerLifecycle,
  PartnerPauseRecord,
  PartnerPauseSession,
  PartnerDeletionRecord,
  PartnerRestartRecord,
  PartnerDeletionFailure,
  PartnerDelegationRecord,
  PartnerDelegationStatus,
  PartnerModelRouteRecord,
  PartnerPatch,
  PartnerPrivateMessageDeliveryStatus,
  PartnerPrivateMessageRecord,
  PartnerPrivateThreadCloseReason,
  PartnerPrivateThreadReadStateRecord,
  PartnerPrivateThreadRecord,
  PartnerPrivateThreadViewRecord,
  PartnerProfileRecord,
  PartnerProfileVersionRecord,
  PartnerReadStateRecord,
  PartnerSessionLinkRecord,
  PartnerSessionRole
} from "./partner-types.js";
import { PartnerStoreError } from "./partner-types.js";
import type { PartnerAvatarRecord, PartnerAvatarInput } from "./partner-types.js";
import { decodePartnerAvatar, partnerAvatarImage } from "./partner-avatar.js";

type Row = Record<string, unknown>;

export interface PartnerStoreOptions {
  readonly now?: () => number;
  readonly idFactory?: () => string;
}

export interface PartnerListOptions {
  readonly lifecycle?: PartnerLifecycle;
  readonly includeDeleted?: boolean;
}

export interface CreatePartnerInput extends PartnerDraft {
  /** Trusted bundled-package installation, before a real model and canonical task are selected. */
  readonly allowUnconfiguredModel?: true;
  readonly expectedDirectoryRevision: bigint;
  readonly requestId: string;
  readonly id?: string;
  readonly homeTargetId?: string;
}

export interface PartnerPrivateMessageReservation {
  readonly thread: PartnerPrivateThreadRecord;
  readonly message: PartnerPrivateMessageRecord;
  readonly remainingMessages: number;
  readonly conversationEnded: boolean;
}

export interface CreatePartnerDelegationInput {
  readonly requesterPartnerId: string;
  readonly targetPartnerId: string;
  readonly parentSessionId: string;
  readonly title: string;
  readonly objective: string;
  readonly id?: string;
}

export interface TransitionPartnerDelegationInput {
  readonly delegationId: string;
  readonly expectedRevision: bigint;
  readonly status: PartnerDelegationStatus;
  readonly runId?: string;
  readonly resultSummary?: string;
  readonly errorText?: string;
}

const PARTNER_SCHEMA_VERSION = 1;
const MAX_SAFE_REVISION = 9_007_199_254_740_991;
const MAX_PARTNERS = 1_000;
const MAX_DISPLAY_NAME = 200;
const MAX_IDENTITY_SOURCE = 8_000;
const MAX_MODEL_ROUTES = 5;
export const PARTNER_PRIVATE_MAX_MESSAGES = 12;
export const PARTNER_PRIVATE_IDLE_TIMEOUT_MS = 15 * 60_000;
export const PARTNER_PRIVATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
const MAX_PRIVATE_MESSAGE = 16_000;
const MAX_DELEGATION_TITLE = 200;
const MAX_DELEGATION_OBJECTIVE = 12_000;
const MAX_DELEGATION_RESULT = 12_000;
const MAX_ERROR_TEXT = 2_000;
const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const CREATION_REQUEST_ID = /^[A-Za-z0-9_-]{16,80}$/u;
const AVATAR_ID = /^[a-z][a-z0-9-]{0,31}$/u;
const TEMPLATE_ID = /^[a-z][a-z0-9-]{0,31}$/u;
const FORBIDDEN_INLINE_TEXT = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const FORBIDDEN_MULTILINE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

const PARTNER_SCHEMA = `
CREATE TABLE partner_schema_version (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  version INTEGER NOT NULL CHECK (version = 1),
  baseline_id TEXT NOT NULL CHECK (length(baseline_id) = 64),
  initialized_at INTEGER NOT NULL CHECK (initialized_at >= 0)
) STRICT;

CREATE TABLE partner_directory (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  default_model_chain_json TEXT,
  default_permission_mode TEXT CHECK (default_permission_mode IS NULL OR default_permission_mode IN ('ask', 'acceptEdits', 'auto', 'bypassPermissions')),
  default_plan_mode INTEGER CHECK (default_plan_mode IS NULL OR default_plan_mode IN (0, 1)),
  default_input_handoff INTEGER CHECK (default_input_handoff IS NULL OR default_input_handoff IN (0, 1)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  CHECK ((default_model_chain_json IS NULL) = (default_permission_mode IS NULL)),
  CHECK ((default_model_chain_json IS NULL) = (default_plan_mode IS NULL)),
  CHECK ((default_model_chain_json IS NULL) = (default_input_handoff IS NULL))
) STRICT;

CREATE TABLE partners (
  id TEXT PRIMARY KEY,
  creation_request_id TEXT NOT NULL UNIQUE,
  creation_fingerprint TEXT NOT NULL CHECK (length(creation_fingerprint) = 64),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  profile_version INTEGER NOT NULL CHECK (profile_version BETWEEN 1 AND 9007199254740991),
  display_name TEXT NOT NULL,
  description TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  avatar_json TEXT NOT NULL,
  identity_source TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('neutral', 'female', 'male')),
  allow_scheduler_follow INTEGER NOT NULL CHECK (allow_scheduler_follow IN (0, 1)),
  template_id TEXT NOT NULL,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active', 'paused', 'archived', 'deleted')),
  pinned_at INTEGER CHECK (pinned_at BETWEEN 1 AND 9007199254740991),
  hidden_at INTEGER CHECK (hidden_at BETWEEN 1 AND 9007199254740991),
  initialization_state TEXT NOT NULL CHECK (initialization_state IN ('pending', 'ready', 'error')),
  invitation_stage TEXT NOT NULL CHECK (invitation_stage IN ('home', 'avatar', 'session', 'ready', 'failed')),
  initialization_error_code TEXT CHECK (initialization_error_code IS NULL OR initialization_error_code IN ('home_unavailable', 'avatar_unavailable', 'model_unavailable', 'session_unavailable', 'state_changed')),
  home_target_id TEXT NOT NULL UNIQUE,
  canonical_session_id TEXT UNIQUE,
  model_chain_json TEXT NOT NULL,
  task_model_json TEXT,
  permission_mode TEXT NOT NULL CHECK (permission_mode IN ('ask', 'acceptEdits', 'auto', 'bypassPermissions')),
  plan_mode INTEGER NOT NULL CHECK (plan_mode IN (0, 1)),
  input_handoff INTEGER NOT NULL CHECK (input_handoff IN (0, 1)),
  uses_directory_defaults INTEGER NOT NULL CHECK (uses_directory_defaults IN (0, 1)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;

CREATE UNIQUE INDEX partners_live_name_unique
  ON partners(normalized_name)
  WHERE lifecycle <> 'deleted';
CREATE INDEX partners_lifecycle_updated_idx ON partners(lifecycle, updated_at DESC, id);

CREATE TABLE partner_avatar_images (
  sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64),
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND 5242880),
  content BLOB NOT NULL CHECK (length(content) = byte_length)
) STRICT;

CREATE TABLE retired_partner_creations (
  request_id TEXT PRIMARY KEY,
  retired_at INTEGER NOT NULL CHECK (retired_at >= 0)
) STRICT;

CREATE TABLE partner_deletions (
  request_id TEXT PRIMARY KEY,
  partner_id TEXT NOT NULL UNIQUE,
  home_target_id TEXT NOT NULL,
  keep_local_project INTEGER NOT NULL CHECK (keep_local_project IN (0, 1)),
  session_ids_json TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('closing', 'cleanup', 'completed')),
  failure TEXT CHECK (failure IS NULL OR failure IN ('runtime_close_pending', 'home_cleanup_pending')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  CHECK (phase <> 'completed' OR failure IS NULL)
) STRICT;

CREATE TABLE partner_restarts (
  request_id TEXT PRIMARY KEY,
  partner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK (profile_revision >= 1),
  source_binding_fingerprint TEXT NOT NULL CHECK (length(source_binding_fingerprint) = 64),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  phase TEXT NOT NULL CHECK (phase IN ('closing', 'ready')),
  failure TEXT CHECK (failure IS NULL OR failure = 'runtime_close_pending'),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  CHECK (phase <> 'ready' OR failure IS NULL)
) STRICT;
CREATE UNIQUE INDEX partner_restarts_pending_unique ON partner_restarts(partner_id) WHERE phase = 'closing';
CREATE TABLE partner_pauses (
  partner_id TEXT PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE,
  phase TEXT NOT NULL CHECK (phase IN ('closing', 'paused', 'resuming')),
  captured INTEGER NOT NULL CHECK (captured IN (0, 1)),
  sessions_json TEXT NOT NULL,
  delegation_ids_json TEXT NOT NULL,
  failure TEXT CHECK (failure IS NULL OR failure IN ('runtime_close_pending', 'state_commit_pending')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;

CREATE TABLE retired_partner_restarts (
  request_id TEXT PRIMARY KEY,
  retired_at INTEGER NOT NULL CHECK (retired_at >= 0)
) STRICT;

CREATE TABLE retired_partner_deletions (
  request_id TEXT PRIMARY KEY,
  retired_at INTEGER NOT NULL CHECK (retired_at >= 0)
) STRICT;

CREATE TABLE partner_profile_versions (
  partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  identity_source TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('neutral', 'female', 'male')),
  allow_scheduler_follow INTEGER NOT NULL CHECK (allow_scheduler_follow IN (0, 1)),
  model_chain_json TEXT NOT NULL,
  task_model_json TEXT,
  permission_mode TEXT NOT NULL CHECK (permission_mode IN ('ask', 'acceptEdits', 'auto', 'bypassPermissions')),
  plan_mode INTEGER NOT NULL CHECK (plan_mode IN (0, 1)),
  input_handoff INTEGER NOT NULL CHECK (input_handoff IN (0, 1)),
  uses_directory_defaults INTEGER NOT NULL CHECK (uses_directory_defaults IN (0, 1)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY(partner_id, version)
) STRICT;

CREATE TABLE partner_read_states (
  partner_id TEXT PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
  through_cursor INTEGER NOT NULL CHECK (through_cursor BETWEEN 0 AND 9007199254740991),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE TABLE partner_private_threads (
  id TEXT PRIMARY KEY,
  first_partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  second_partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('active', 'closed')),
  close_reason TEXT CHECK (close_reason IS NULL OR close_reason IN ('message_limit', 'idle_timeout')),
  message_count INTEGER NOT NULL CHECK (message_count BETWEEN 0 AND 12),
  max_messages INTEGER NOT NULL CHECK (max_messages = 12),
  expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
  blocked_until INTEGER CHECK (blocked_until IS NULL OR blocked_until >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  closed_at INTEGER CHECK (closed_at IS NULL OR closed_at >= created_at),
  CHECK (first_partner_id < second_partner_id),
  CHECK ((status = 'active') = (close_reason IS NULL)),
  CHECK ((status = 'active') = (closed_at IS NULL))
) STRICT;
CREATE UNIQUE INDEX partner_private_threads_active_pair_unique
  ON partner_private_threads(first_partner_id, second_partner_id)
  WHERE status = 'active';
CREATE INDEX partner_private_threads_participants_updated_idx
  ON partner_private_threads(first_partner_id, second_partner_id, updated_at DESC, id);

CREATE TABLE partner_private_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES partner_private_threads(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
  sender_partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  recipient_partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  sender_session_id TEXT NOT NULL,
  recipient_session_id TEXT NOT NULL,
  content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 16000),
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('pending', 'delivered', 'failed')),
  operation_id TEXT NOT NULL UNIQUE,
  run_id TEXT,
  error_text TEXT CHECK (error_text IS NULL OR length(error_text) BETWEEN 1 AND 2000),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  delivered_at INTEGER CHECK (delivered_at IS NULL OR delivered_at >= created_at),
  UNIQUE(thread_id, sequence),
  CHECK (sender_partner_id <> recipient_partner_id),
  CHECK ((delivery_status = 'delivered') = (delivered_at IS NOT NULL)),
  CHECK ((delivery_status = 'failed') = (error_text IS NOT NULL)),
  CHECK (delivery_status <> 'pending' OR run_id IS NULL)
) STRICT;
CREATE INDEX partner_private_messages_pending_idx
  ON partner_private_messages(delivery_status, created_at, id);

CREATE TABLE partner_private_thread_reads (
  thread_id TEXT NOT NULL REFERENCES partner_private_threads(id) ON DELETE CASCADE,
  partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  through_sequence INTEGER NOT NULL CHECK (through_sequence BETWEEN 0 AND 9007199254740991),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY(thread_id, partner_id)
) STRICT;

CREATE TABLE partner_delegations (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  requester_partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  target_partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  parent_session_id TEXT NOT NULL,
  target_profile_version INTEGER NOT NULL CHECK (target_profile_version BETWEEN 1 AND 9007199254740991),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  objective TEXT NOT NULL CHECK (length(objective) BETWEEN 1 AND 12000),
  status TEXT NOT NULL CHECK (status IN ('preparing', 'queued', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'unknown')),
  child_session_id TEXT UNIQUE,
  run_id TEXT,
  create_operation_id TEXT NOT NULL UNIQUE,
  enqueue_operation_id TEXT NOT NULL UNIQUE,
  result_summary TEXT CHECK (result_summary IS NULL OR length(result_summary) BETWEEN 1 AND 12000),
  error_text TEXT CHECK (error_text IS NULL OR length(error_text) BETWEEN 1 AND 2000),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  started_at INTEGER CHECK (started_at IS NULL OR started_at >= created_at),
  completed_at INTEGER CHECK (completed_at IS NULL OR completed_at >= created_at),
  CHECK (requester_partner_id <> target_partner_id),
  CHECK (status NOT IN ('queued', 'running', 'waiting', 'completed') OR child_session_id IS NOT NULL),
  CHECK (status NOT IN ('queued', 'running', 'waiting', 'completed') OR run_id IS NOT NULL),
  CHECK ((status IN ('completed', 'failed', 'cancelled')) = (completed_at IS NOT NULL)),
  CHECK (status NOT IN ('running', 'waiting', 'completed') OR started_at IS NOT NULL),
  CHECK ((status = 'completed') = (result_summary IS NOT NULL)),
  CHECK (status <> 'failed' OR error_text IS NOT NULL),
  CHECK (status IN ('failed', 'unknown') OR error_text IS NULL)
) STRICT;
CREATE INDEX partner_delegations_owner_updated_idx
  ON partner_delegations(requester_partner_id, updated_at DESC, id);
CREATE INDEX partner_delegations_target_updated_idx
  ON partner_delegations(target_partner_id, updated_at DESC, id);
CREATE INDEX partner_delegations_recovery_idx
  ON partner_delegations(status, updated_at, id);

CREATE TABLE partner_session_links (
  session_id TEXT PRIMARY KEY,
  partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('canonical', 'history', 'delegation', 'group', 'topic', 'channel', 'routine')),
  profile_version INTEGER NOT NULL CHECK (profile_version BETWEEN 1 AND 9007199254740991),
  parent_session_id TEXT,
  delegation_id TEXT REFERENCES partner_delegations(id) ON DELETE CASCADE,
  topic_root_json TEXT,
  topic_operation_id TEXT,
  channel_key TEXT,
  channel_operation_id TEXT,
  routine_key TEXT,
  routine_operation_id TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  CHECK ((role = 'delegation') = (delegation_id IS NOT NULL)),
  CHECK ((role IN ('delegation', 'topic')) = (parent_session_id IS NOT NULL)),
  CHECK ((role = 'topic') = (topic_root_json IS NOT NULL)),
  CHECK ((role = 'topic') = (topic_operation_id IS NOT NULL)),
  CHECK ((role = 'channel') = (channel_key IS NOT NULL)),
  CHECK ((role = 'channel') = (channel_operation_id IS NOT NULL)),
  CHECK ((role = 'routine') = (routine_key IS NOT NULL)),
  CHECK ((role = 'routine') = (routine_operation_id IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX partner_session_links_routine_unique
  ON partner_session_links(partner_id, routine_key) WHERE role = 'routine';
CREATE UNIQUE INDEX partner_session_links_channel_unique
  ON partner_session_links(partner_id, channel_key) WHERE role = 'channel';
CREATE UNIQUE INDEX partner_session_links_canonical_partner_unique
  ON partner_session_links(partner_id)
  WHERE role = 'canonical';
CREATE INDEX partner_session_links_partner_created_idx
  ON partner_session_links(partner_id, created_at DESC, session_id);
CREATE UNIQUE INDEX partner_session_links_delegation_unique
  ON partner_session_links(delegation_id)
  WHERE role = 'delegation';
CREATE UNIQUE INDEX partner_session_links_topic_root_unique
  ON partner_session_links(partner_id, parent_session_id, json_extract(topic_root_json, '$.generation'), json_extract(topic_root_json, '$.eventId'))
  WHERE role = 'topic';
`;

export const PARTNER_SCHEMA_BASELINE_ID = createHash("sha256")
  .update(`partner-v1\n${PARTNER_SCHEMA}`, "utf8").digest("hex");

/** Current-v1, standalone durable authority for long-lived partner profiles. */
export class PartnerStore {
  readonly #database: DatabaseSync;
  readonly #now: () => number;
  readonly #idFactory: () => string;
  readonly #directorySubscribers = new Set<() => void>();
  #directoryChanged = false;
  #writeDepth = 0;
  #closed = false;

  constructor(readonly filePath: string, options: PartnerStoreOptions = {}) {
    if (filePath !== ":memory:" && !filePath.startsWith("file:")) {
      mkdirSync(dirname(resolve(filePath)), { recursive: true });
    }
    this.#database = new DatabaseSync(filePath);
    this.#now = options.now ?? Date.now;
    this.#idFactory = options.idFactory ?? randomUUID;
    try {
      this.#database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;");
      if (filePath !== ":memory:") this.#database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      this.#initialize();
    } catch (error) {
      this.#database.close();
      this.#closed = true;
      throw error;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#directorySubscribers.clear();
    this.#database.close();
  }

  subscribeDirectory(listener: () => void): () => void {
    this.#assertOpen();
    this.#directorySubscribers.add(listener);
    return () => { this.#directorySubscribers.delete(listener); };
  }

  readPartnerAvatar(partnerId: string, expectedRevision: bigint, sha256: string): {
    readonly image: Exclude<PartnerAvatarRecord, string>; readonly content: Uint8Array;
  } {
    const partner = this.getPartner(partnerId);
    assertRevision(partner, expectedRevision);
    if (partner.lifecycle === "deleted" || typeof partner.avatar === "string" || partner.avatar.sha256 !== sha256) {
      throw new PartnerStoreError("PARTNER_NOT_FOUND", "The current Partner image is unavailable.");
    }
    const row = this.#database.prepare("SELECT mime_type, byte_length, content FROM partner_avatar_images WHERE sha256 = ?")
      .get(sha256) as Row | undefined;
    if (!row || !(row["content"] instanceof Uint8Array)) throw unavailable("The Partner image is unavailable.");
    const content = new Uint8Array(row["content"]);
    const image = partnerAvatarImage({ sha256, mimeType: row["mime_type"], byteLength: row["byte_length"] });
    if (JSON.stringify(image) !== JSON.stringify(partner.avatar) || content.length !== image.byteLength
      || createHash("sha256").update(content).digest("hex") !== sha256) throw unavailable("The Partner image is invalid.");
    return { image, content };
  }

  #persistAvatar(avatar: PartnerAvatarInput): void {
    if (typeof avatar === "string") return;
    const { image, bytes } = decodePartnerAvatar(avatar.base64);
    this.#database.prepare(`INSERT INTO partner_avatar_images(sha256, mime_type, byte_length, content)
      VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING`).run(image.sha256, image.mimeType, image.byteLength, bytes);
  }

  directoryState(): PartnerDirectoryState {
    this.#assertOpen();
    const row = this.#database.prepare(`
      SELECT revision, default_model_chain_json, default_permission_mode, default_plan_mode, default_input_handoff, updated_at,
        (SELECT COUNT(*) FROM partners WHERE lifecycle = 'active') AS active_count,
        (SELECT COUNT(*) FROM partners WHERE lifecycle = 'archived') AS archived_count,
        (SELECT COUNT(*) FROM partners WHERE lifecycle <> 'deleted' AND initialization_state = 'error') AS error_count
      FROM partner_directory WHERE singleton = 1
    `).get() as Row | undefined;
    if (row === undefined) throw unavailable("The partner directory row is missing.");
    const defaultCapabilities = nullableCapabilitiesFromRow(row, "default_");
    const following = defaultCapabilities?.modelChain.length === 0;
    return {
      revision: BigInt(safeInteger(row["revision"], "Partner directory revision")),
      activeCount: safeInteger(row["active_count"], "Partner active count"),
      archivedCount: safeInteger(row["archived_count"], "Partner archived count"),
      errorCount: safeInteger(row["error_count"], "Partner error count"),
      ...(defaultCapabilities === undefined ? {} : following ? { followingDefaultPolicy: {
        permissionMode: defaultCapabilities.permissionMode, planMode: defaultCapabilities.planMode, inputHandoff: defaultCapabilities.inputHandoff
      } } : { defaultCapabilities }),
      updatedAt: timestamp(row["updated_at"], "Partner directory updated time")
    };
  }

  setDirectoryDefaults(
    expectedDirectoryRevision: bigint,
    capabilities: PartnerCapabilitiesRecord
  ): readonly PartnerProfileRecord[] {
    return this.#writeDefaults(expectedDirectoryRevision, capabilities);
  }

  /** A model-only review never grants a directory permission to a follower.
   * An empty default chain stores the existing policy while the application
   * owns model selection. Every profile keeps its resolved, runnable route. */
  setDirectoryDefaultModel(expectedDirectoryRevision: bigint, route: PartnerModelRouteRecord, followAppDefault: boolean) {
    const current = this.directoryState();
    const policy = current.defaultCapabilities ?? current.followingDefaultPolicy ?? {
      permissionMode: "ask" as const, planMode: false, inputHandoff: true
    };
    return this.#writeDefaults(expectedDirectoryRevision, { ...policy, modelChain: [route] }, followAppDefault ? "follow" : "model");
  }

  #writeDefaults(expectedDirectoryRevision: bigint, capabilities: PartnerCapabilitiesRecord, mode?: "model" | "follow"): readonly PartnerProfileRecord[] {
    return this.#write(() => {
      const directory = this.directoryState();
      if (directory.revision !== expectedDirectoryRevision) {
        throw new PartnerStoreError("PARTNER_DIRECTORY_CHANGED", "The partner directory changed; read it again and retry.");
      }
      const next = capabilitiesValue(capabilities);
      if (!mode && directory.defaultCapabilities !== undefined
        && sameCapabilities(directory.defaultCapabilities, next)) {
        return this.listPartners().filter((profile) => profile.usesDirectoryDefaults);
      }
      const at = this.#now();
      const profiles = this.listPartners().filter((profile) => profile.usesDirectoryDefaults
        && (!mode || modelChainJson(profile.capabilities.modelChain) !== modelChainJson(next.modelChain)));
      for (const current of profiles) this.#assertRestartIdle(current.id);
      for (const current of profiles) {
        const effective = mode ? { ...current.capabilities, modelChain: next.modelChain } : next;
        const nextRevision = nextNumber(current.revision, "Partner revision");
        const nextVersion = nextSafeInteger(current.profileVersion, "Partner profile version");
        const result = this.#database.prepare(`
          UPDATE partners SET revision = ?, profile_version = ?, model_chain_json = ?, permission_mode = ?,
            plan_mode = ?, input_handoff = ?, initialization_state = CASE WHEN lifecycle = 'paused' THEN 'ready' ELSE 'pending' END,
            invitation_stage = CASE WHEN lifecycle = 'paused' THEN 'ready' ELSE 'home' END,
            initialization_error_code = NULL, updated_at = ?
          WHERE id = ? AND revision = ?
        `).run(nextRevision, nextVersion, modelChainJson(effective.modelChain), effective.permissionMode,
          effective.planMode ? 1 : 0, effective.inputHandoff === false ? 0 : 1, at, current.id, Number(current.revision));
        if (Number(result.changes) !== 1) throw changed(current.id);
        this.#insertVersion(current.id);
      }
      this.#database.prepare(`
        UPDATE partner_directory SET default_model_chain_json = ?, default_permission_mode = ?,
          default_plan_mode = ?, default_input_handoff = ?, revision = ?, updated_at = ? WHERE singleton = 1
      `).run(modelChainJson(mode === "follow" ? [] : next.modelChain), next.permissionMode, next.planMode ? 1 : 0, next.inputHandoff === false ? 0 : 1,
        nextNumber(directory.revision, "Partner directory revision"), at);
      return profiles.map((profile) => this.getPartner(profile.id));
    });
  }

  listPartners(options: PartnerListOptions = {}): readonly PartnerProfileRecord[] {
    this.#assertOpen();
    const rows = options.lifecycle === undefined
      ? this.#database.prepare(`
          SELECT * FROM partners
          WHERE (? = 1 OR lifecycle <> 'deleted')
          ORDER BY pinned_at DESC, CASE lifecycle WHEN 'active' THEN 0 WHEN 'archived' THEN 1 ELSE 2 END, updated_at DESC, id
        `).all(options.includeDeleted === true ? 1 : 0) as Row[]
      : this.#database.prepare(`
          SELECT * FROM partners WHERE lifecycle = ? ORDER BY pinned_at DESC, updated_at DESC, id
        `).all(options.lifecycle) as Row[];
    return rows.map((row) => this.#profile(row));
  }

  getPartner(partnerId: string): PartnerProfileRecord {
    this.#assertOpen();
    const id = entityId(partnerId, "Partner ID");
    const row = this.#database.prepare("SELECT * FROM partners WHERE id = ?").get(id) as Row | undefined;
    if (row === undefined) throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner profile was not found.");
    return this.#profile(row);
  }

  getPartnerCreation(requestId: string): PartnerProfileRecord | undefined {
    this.#assertOpen();
    const row = this.#database.prepare("SELECT * FROM partners WHERE creation_request_id = ?")
      .get(creationRequestId(requestId)) as Row | undefined;
    return row === undefined ? undefined : this.#profile(row);
  }

  /** Fence an absent request against delayed dispatch without deleting an existing profile. */
  retirePartnerCreation(requestId: string): PartnerProfileRecord | undefined {
    return this.#write(() => {
      const id = creationRequestId(requestId);
      const existing = this.getPartnerCreation(id);
      if (existing !== undefined) return existing;
      this.#database.prepare("INSERT INTO retired_partner_creations(request_id, retired_at) VALUES (?, ?) ON CONFLICT(request_id) DO NOTHING")
        .run(id, this.#now());
      return undefined;
    });
  }

  getPartnerRestart(requestId: string): PartnerRestartRecord | undefined {
    this.#assertOpen();
    const row = this.#database.prepare("SELECT * FROM partner_restarts WHERE request_id = ?")
      .get(creationRequestId(requestId)) as Row | undefined;
    if (row === undefined) return undefined;
    const phase = row['phase']; const failure = row['failure'];
    if (phase !== 'closing' && phase !== 'ready') throw unavailable("Partner restart phase is invalid.");
    if (failure !== null && failure !== 'runtime_close_pending') throw unavailable("Partner restart failure is invalid.");
    return { requestId: creationRequestId(row['request_id']), partnerId: entityId(row['partner_id'], "Partner ID"),
      sessionId: entityId(row['session_id'], "Partner Session ID"),
      profileRevision: BigInt(positiveInteger(row['profile_revision'], "Partner restart revision")),
      sourceBindingFingerprint: stringValue(row['source_binding_fingerprint'], "Partner restart binding"),
      sourceGeneration: positiveInteger(row['source_generation'], "Partner restart generation"), phase,
      ...(failure === null ? {} : { failure }), createdAt: timestamp(row['created_at'], "Partner restart creation time"),
      updatedAt: timestamp(row['updated_at'], "Partner restart update time") };
  }

  listPendingPartnerRestarts(): readonly PartnerRestartRecord[] {
    this.#assertOpen();
    return (this.#database.prepare("SELECT request_id FROM partner_restarts WHERE phase = 'closing' ORDER BY created_at, request_id")
      .all() as Row[]).map((row) => this.getPartnerRestart(stringValue(row['request_id'], "Partner restart request"))!);
  }

  isPartnerSessionRestarting(sessionId: string): boolean {
    this.#assertOpen();
    return this.#database.prepare("SELECT request_id FROM partner_restarts WHERE session_id = ? AND phase = 'closing'")
      .get(sessionId) !== undefined;
  }

  isPartnerRestartRetired(requestId: string): boolean {
    this.#assertOpen();
    return this.#database.prepare("SELECT request_id FROM retired_partner_restarts WHERE request_id = ?")
      .get(creationRequestId(requestId)) !== undefined;
  }

  retirePartnerRestart(requestId: string): PartnerRestartRecord | undefined {
    return this.#write(() => {
      const id = creationRequestId(requestId); const current = this.getPartnerRestart(id);
      if (current !== undefined) return current;
      this.#database.prepare("INSERT INTO retired_partner_restarts(request_id, retired_at) VALUES (?, ?) ON CONFLICT(request_id) DO NOTHING")
        .run(id, this.#now());
      return undefined;
    });
  }

  claimPartnerRestart(input: { readonly requestId: string; readonly partnerId: string; readonly expectedRevision: bigint;
    readonly sourceBindingFingerprint: string; readonly sourceGeneration: number }): PartnerRestartRecord {
    return this.#write(() => {
      const id = creationRequestId(input.requestId); const partnerId = entityId(input.partnerId, "Partner ID");
      const existing = this.getPartnerRestart(id);
      if (existing !== undefined) {
        if (existing.partnerId !== partnerId) throw new PartnerStoreError("PARTNER_INVALID", "The restart belongs to another partner.");
        return existing;
      }
      if (this.isPartnerRestartRetired(id)) throw new PartnerStoreError("PARTNER_INVALID", "This restart request was retired before dispatch.");
      const partner = this.getPartner(partnerId);
      assertRevision(partner, input.expectedRevision); assertMutable(partner); this.#assertRestartIdle(partnerId);
      if (partner.lifecycle !== "active" || partner.canonicalSessionId === undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "Restart requires an active canonical partner Session.");
      }
      if (!/^[a-f0-9]{64}$/u.test(input.sourceBindingFingerprint)) throw new PartnerStoreError("PARTNER_INVALID", "The restart binding is invalid.");
      const at = this.#now();
      this.#database.prepare(`INSERT INTO partner_restarts(request_id, partner_id, session_id, profile_revision,
        source_binding_fingerprint, source_generation, phase, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'closing', ?, ?)`)
        .run(id, partnerId, partner.canonicalSessionId, Number(partner.revision), input.sourceBindingFingerprint,
          positiveInteger(input.sourceGeneration, "Partner restart generation"), at, at);
      return this.getPartnerRestart(id)!;
    });
  }

  settlePartnerRestart(requestId: string, ready: boolean): PartnerRestartRecord {
    return this.#write(() => {
      const current = this.getPartnerRestart(requestId);
      if (current === undefined) throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner restart was not found.");
      if (current.phase === "ready") return current;
      this.#database.prepare("UPDATE partner_restarts SET phase = ?, failure = ?, updated_at = ? WHERE request_id = ?")
        .run(ready ? "ready" : "closing", ready ? null : "runtime_close_pending", this.#now(), current.requestId);
      return this.getPartnerRestart(current.requestId)!;
    });
  }

  #assertRestartIdle(partnerId: string, allowResumingForDeletion = false): void {
    const pause = this.getPartnerPause(partnerId);
    if (pause && pause.phase !== "paused" && !(allowResumingForDeletion && pause.phase === "resuming")) throw new PartnerStoreError("PARTNER_CHANGED", "Recover the pending Partner lifecycle transition before changing this profile.");
    if (this.listPendingPartnerRestarts().some((entry) => entry.partnerId === partnerId)) {
      throw new PartnerStoreError("PARTNER_CHANGED", "Recover the pending runtime restart before changing this partner.");
    }
  }

  getPartnerPause(partnerId: string): PartnerPauseRecord | undefined {
    this.#assertOpen();
    const row = this.#database.prepare("SELECT * FROM partner_pauses WHERE partner_id = ?")
      .get(entityId(partnerId, "Partner ID")) as Row | undefined;
    return row === undefined ? undefined : this.#pause(row);
  }

  listPartnerPauses(): readonly PartnerPauseRecord[] {
    this.#assertOpen();
    return (this.#database.prepare("SELECT * FROM partner_pauses ORDER BY created_at, partner_id").all() as Row[])
      .map(row => this.#pause(row));
  }

  isPartnerSessionPaused(sessionId: string): boolean {
    this.#assertOpen();
    const id = entityId(sessionId, "Partner Session ID");
    return this.#database.prepare(`SELECT 1 FROM partner_session_links AS link JOIN partners AS profile ON profile.id = link.partner_id
      WHERE link.session_id = ? AND profile.lifecycle = 'paused' LIMIT 1`).get(id) !== undefined
      || this.#database.prepare(`SELECT 1 FROM partner_pauses AS pause, json_each(pause.sessions_json) AS item
        WHERE json_extract(item.value, '$.sessionId') = ? LIMIT 1`).get(id) !== undefined
      || this.#database.prepare(`SELECT 1 FROM partner_pauses AS pause, json_each(pause.delegation_ids_json) AS item
        JOIN partner_delegations AS delegation ON delegation.id = item.value
        WHERE delegation.child_session_id = ? LIMIT 1`).get(id) !== undefined;
  }

  claimPartnerPause(partnerId: string, expectedRevision: bigint): PartnerPauseRecord {
    return this.#write(() => {
      const partner = this.getPartner(partnerId); assertRevision(partner, expectedRevision);
      const existing = this.getPartnerPause(partner.id);
      if (existing) {
        if (existing.phase === "resuming") throw new PartnerStoreError("PARTNER_CHANGED", "Recover the pending resume before pausing again.");
        return existing;
      }
      this.#assertRestartIdle(partner.id);
      if (partner.lifecycle !== "active" || partner.initializationState !== "ready" || !partner.canonicalSessionId) {
        throw new PartnerStoreError("PARTNER_INVALID", "Only a ready active Partner can be paused.");
      }
      const at = this.#now();
      const delegations = this.#database.prepare(`SELECT id FROM partner_delegations WHERE (requester_partner_id = ? OR target_partner_id = ?)
        AND status NOT IN ('completed', 'failed', 'cancelled') ORDER BY id`).all(partner.id, partner.id) as Row[];
      this.#database.prepare(`INSERT INTO partner_pauses(partner_id, id, phase, captured, sessions_json, delegation_ids_json, created_at, updated_at)
        VALUES (?, ?, 'closing', 0, '[]', ?, ?, ?)`)
        .run(partner.id, randomUUID(), JSON.stringify(delegations.map(row => entityId(row['id'], "Partner delegation ID"))), at, at);
      this.#database.prepare("UPDATE partners SET lifecycle = 'paused', revision = ?, updated_at = ? WHERE id = ?")
        .run(nextNumber(partner.revision, "Partner revision"), at, partner.id);
      this.#database.prepare(`UPDATE partner_delegations SET status = 'cancelled', revision = revision + 1,
        completed_at = ?, updated_at = ?, error_text = NULL, result_summary = NULL
        WHERE (requester_partner_id = ? OR target_partner_id = ?) AND status NOT IN ('completed', 'failed', 'cancelled')`)
        .run(at, at, partner.id, partner.id);
      this.#bumpDirectory(at); return this.getPartnerPause(partner.id)!;
    });
  }

  capturePartnerPause(partnerId: string, pauseId: string, sessions: readonly PartnerPauseSession[]): PartnerPauseRecord {
    return this.#write(() => {
      const pause = this.#requirePause(partnerId, pauseId); if (pause.captured) return pause;
      if (pause.phase !== "closing") throw new PartnerStoreError("PARTNER_CHANGED", "The Partner pause changed.");
      const ids = new Set<string>();
      for (const session of sessions) {
        if (ids.has(session.sessionId) || session.closeCompleted || session.queuePauseRevision !== undefined
          || typeof session.wasQueuePaused !== "boolean") throw new PartnerStoreError("PARTNER_INVALID", "Pause Session capture is invalid.");
        ids.add(entityId(session.sessionId, "Partner pause Session ID"));
      }
      this.#database.prepare("UPDATE partner_pauses SET captured = 1, sessions_json = ?, updated_at = ? WHERE partner_id = ?")
        .run(JSON.stringify(sessions), this.#now(), partnerId);
      return this.getPartnerPause(partnerId)!;
    });
  }

  advancePartnerPauseSession(partnerId: string, pauseId: string, input: { readonly sessionId: string; readonly queuePauseRevision?: bigint; readonly closeCompleted?: boolean }): PartnerPauseRecord {
    return this.#write(() => {
      const pause = this.#requirePause(partnerId, pauseId);
      if (pause.phase !== "closing" || !pause.captured) throw new PartnerStoreError("PARTNER_CHANGED", "The Partner pause changed.");
      if (!pause.sessions.some(session => session.sessionId === input.sessionId)) throw new PartnerStoreError("PARTNER_INVALID", "The Session is not owned by this pause.");
      const sessions = pause.sessions.map(session => session.sessionId !== input.sessionId ? session : { ...session,
        ...(input.queuePauseRevision === undefined ? {} : { queuePauseRevision: BigInt(revisionNumber(input.queuePauseRevision, "Pause Queue revision")) }),
        closeCompleted: session.closeCompleted || input.closeCompleted === true });
      this.#database.prepare("UPDATE partner_pauses SET sessions_json = ?, updated_at = ? WHERE partner_id = ?")
        .run(JSON.stringify(sessions.map(session => ({ ...session, ...(session.queuePauseRevision === undefined ? {} : { queuePauseRevision: session.queuePauseRevision.toString() }) }))), this.#now(), partnerId);
      return this.getPartnerPause(partnerId)!;
    });
  }

  settlePartnerPause(partnerId: string, pauseId: string): PartnerPauseRecord {
    return this.#write(() => {
      const pause = this.#requirePause(partnerId, pauseId);
      if (pause.phase !== "closing") return pause;
      if (!pause.captured || pause.sessions.some(session => !session.closeCompleted)) throw new PartnerStoreError("PARTNER_CHANGED", "Partner shutdown is still pending.");
      this.#database.prepare("UPDATE partner_pauses SET phase = 'paused', failure = NULL, updated_at = ? WHERE partner_id = ?")
        .run(this.#now(), partnerId); return this.getPartnerPause(partnerId)!;
    });
  }

  preparePartnerResume(partnerId: string, pauseId: string): PartnerPauseRecord {
    return this.#write(() => {
      const pause = this.#requirePause(partnerId, pauseId);
      if (pause.phase === "closing") throw new PartnerStoreError("PARTNER_CHANGED", "Complete Partner shutdown before resuming.");
      this.#database.prepare("UPDATE partner_pauses SET phase = 'resuming', failure = NULL, updated_at = ? WHERE partner_id = ?")
        .run(this.#now(), partnerId); return this.getPartnerPause(partnerId)!;
    });
  }

  finishPartnerResume(partnerId: string, pauseId: string): PartnerProfileRecord {
    return this.#write(() => {
      const pause = this.#requirePause(partnerId, pauseId); const partner = this.getPartner(partnerId);
      if (pause.phase !== "resuming") throw new PartnerStoreError("PARTNER_CHANGED", "The Partner is not resuming.");
      const at = this.#now();
      this.#database.prepare("UPDATE partners SET lifecycle = 'active', revision = ?, updated_at = ? WHERE id = ?")
        .run(nextNumber(partner.revision, "Partner revision"), at, partnerId);
      this.#database.prepare("DELETE FROM partner_pauses WHERE partner_id = ?").run(partnerId);
      this.#bumpDirectory(at); return this.getPartner(partnerId);
    });
  }

  recordPartnerPauseFailure(partnerId: string, pauseId: string): PartnerPauseRecord {
    return this.#write(() => {
      const pause = this.#requirePause(partnerId, pauseId);
      this.#database.prepare("UPDATE partner_pauses SET failure = ?, updated_at = ? WHERE partner_id = ?")
        .run(pause.phase === "closing" ? "runtime_close_pending" : "state_commit_pending", this.#now(), partnerId);
      return this.getPartnerPause(partnerId)!;
    });
  }

  #requirePause(partnerId: string, pauseId: string): PartnerPauseRecord {
    const pause = this.getPartnerPause(partnerId);
    if (!pause || pause.id !== pauseId || this.getPartner(partnerId).lifecycle !== "paused") {
      throw new PartnerStoreError("PARTNER_CHANGED", "The Partner pause no longer owns this profile.");
    }
    return pause;
  }

  #pause(row: Row): PartnerPauseRecord {
    const phase = stringValue(row['phase'], "Partner pause phase");
    if (phase !== "closing" && phase !== "paused" && phase !== "resuming") throw new Error("Partner pause phase is invalid.");
    const rawSessions: unknown = JSON.parse(stringValue(row['sessions_json'], "Partner pause Sessions"));
    const rawDelegations: unknown = JSON.parse(stringValue(row['delegation_ids_json'], "Partner pause delegations"));
    if (!Array.isArray(rawSessions) || !Array.isArray(rawDelegations)) throw new Error("Partner pause ownership is invalid.");
    const ids = new Set<string>();
    const sessions = rawSessions.map((value: unknown): PartnerPauseSession => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Partner pause Session is invalid.");
      const item = value as Record<string, unknown>; const sessionId = entityId(item['sessionId'], "Partner pause Session ID");
      if (ids.has(sessionId) || typeof item['wasQueuePaused'] !== "boolean" || typeof item['closeCompleted'] !== "boolean"
        || Object.keys(item).some(key => !['sessionId', 'wasQueuePaused', 'queuePauseRevision', 'closeCompleted'].includes(key))) throw new Error("Partner pause Session is invalid.");
      ids.add(sessionId); const revision = item['queuePauseRevision'];
      if (revision !== undefined && (typeof revision !== "string" || !/^[1-9][0-9]*$/u.test(revision))) throw new Error("Partner pause Queue revision is invalid.");
      return { sessionId, wasQueuePaused: item['wasQueuePaused'], closeCompleted: item['closeCompleted'],
        ...(revision === undefined ? {} : { queuePauseRevision: BigInt(revisionNumber(BigInt(revision as string), "Pause Queue revision")) }) };
    });
    const failure = row['failure'] === null ? undefined : stringValue(row['failure'], "Partner pause failure");
    if (failure !== undefined && failure !== "runtime_close_pending" && failure !== "state_commit_pending") throw new Error("Partner pause failure is invalid.");
    const captured = booleanInteger(row['captured'], "Partner pause capture");
    if ((!captured && sessions.length > 0) || phase !== "closing" && (!captured || sessions.some(session => !session.closeCompleted))) throw new Error("Partner pause progress is invalid.");
    return { id: entityId(row['id'], "Partner pause ID"), partnerId: entityId(row['partner_id'], "Partner ID"), phase, captured, sessions,
      delegationIds: rawDelegations.map(id => entityId(id, "Partner pause delegation ID")), ...(failure === undefined ? {} : { failure }),
      createdAt: safeInteger(row['created_at'], "Partner pause time"), updatedAt: safeInteger(row['updated_at'], "Partner pause time") };
  }

  getPartnerDeletion(requestId: string): PartnerDeletionRecord | undefined {
    this.#assertOpen();
    const row = this.#database.prepare("SELECT * FROM partner_deletions WHERE request_id = ?")
      .get(creationRequestId(requestId)) as Row | undefined;
    return row === undefined ? undefined : this.#deletion(row);
  }

  isPartnerDeletionRetired(requestId: string): boolean {
    this.#assertOpen();
    return this.#database.prepare("SELECT request_id FROM retired_partner_deletions WHERE request_id = ?")
      .get(creationRequestId(requestId)) !== undefined;
  }

  retirePartnerDeletion(requestId: string): PartnerDeletionRecord | undefined {
    return this.#write(() => {
      const id = creationRequestId(requestId); const existing = this.getPartnerDeletion(id);
      if (existing !== undefined) return existing;
      this.#database.prepare("INSERT INTO retired_partner_deletions(request_id, retired_at) VALUES (?, ?) ON CONFLICT(request_id) DO NOTHING")
        .run(id, this.#now());
      return undefined;
    });
  }

  listPendingPartnerDeletions(): readonly PartnerDeletionRecord[] {
    this.#assertOpen();
    return (this.#database.prepare("SELECT * FROM partner_deletions WHERE phase <> 'completed' ORDER BY created_at, request_id")
      .all() as Row[]).map((row) => this.#deletion(row));
  }

  isPartnerSessionRetiring(sessionId: string): boolean {
    return this.listPendingPartnerDeletions().some((record) => record.sessionIds.includes(sessionId));
  }

  isPartnerTargetRetired(targetId: string): boolean {
    this.#assertOpen();
    return this.#database.prepare("SELECT request_id FROM partner_deletions WHERE home_target_id = ? AND (phase <> 'completed' OR keep_local_project = 0)").get(targetId) !== undefined;
  }

  isPartnerTargetRetiring(targetId: string): boolean {
    this.#assertOpen();
    return this.#database.prepare("SELECT request_id FROM partner_deletions WHERE home_target_id = ? AND phase <> 'completed'").get(targetId) !== undefined;
  }

  extendPartnerDeletionSessions(requestId: string, sessionIds: readonly string[]): PartnerDeletionRecord {
    return this.#write(() => {
      const current = this.getPartnerDeletion(requestId);
      if (current === undefined || current.phase !== "closing") throw new PartnerStoreError("PARTNER_INVALID", "Partner shutdown is not pending.");
      const ids = [...new Set([...current.sessionIds, ...sessionIds.map((id) => entityId(id, "Partner Session ID"))])].sort();
      this.#database.prepare("UPDATE partner_deletions SET session_ids_json = ?, updated_at = ? WHERE request_id = ?")
        .run(JSON.stringify(ids), this.#now(), requestId);
      return this.getPartnerDeletion(requestId)!;
    });
  }

  claimPartnerDeletion(input: {
    readonly requestId: string; readonly partnerId: string; readonly expectedRevision: bigint; readonly confirmName: string; readonly keepLocalProject: boolean;
  }): PartnerDeletionRecord {
    return this.#write(() => {
      const requestId = creationRequestId(input.requestId);
      const partnerId = entityId(input.partnerId, "Partner ID");
      if (typeof input.keepLocalProject !== "boolean") throw new PartnerStoreError("PARTNER_INVALID", "Choose whether to keep the local project.");
      const existing = this.getPartnerDeletion(requestId);
      if (existing !== undefined) {
        if (existing.partnerId !== partnerId || existing.keepLocalProject !== input.keepLocalProject) {
          throw new PartnerStoreError("PARTNER_INVALID", "The deletion partner or project choice changed.");
        }
        return existing;
      }
      if (this.isPartnerDeletionRetired(requestId)) throw new PartnerStoreError("PARTNER_INVALID", "This deletion request was retired before dispatch.");
      if (this.#database.prepare("SELECT request_id FROM partner_deletions WHERE partner_id = ?").get(partnerId) !== undefined) {
        throw new PartnerStoreError("PARTNER_CHANGED", "This partner already has a deletion to recover.");
      }
      const current = this.getPartner(partnerId);
      assertRevision(current, input.expectedRevision);
      assertMutable(current);
      this.#assertRestartIdle(partnerId, true);
      if (input.confirmName !== current.displayName) throw new PartnerStoreError("PARTNER_INVALID", "Type the partner's full name to delete it.");
      const pause = this.getPartnerPause(partnerId);
      const links = this.#database.prepare("SELECT session_id FROM partner_session_links WHERE partner_id = ?").all(partnerId) as Row[];
      const delegated = this.#database.prepare(`SELECT child_session_id FROM partner_delegations
        WHERE (requester_partner_id = ? OR target_partner_id = ?) AND child_session_id IS NOT NULL
          AND status NOT IN ('completed', 'failed', 'cancelled')`).all(partnerId, partnerId) as Row[];
      const sessionIds = [...new Set([...links.map((row) => entityId(row['session_id'], "Partner Session ID")),
        ...delegated.map((row) => entityId(row['child_session_id'], "Partner child Session ID")),
        ...(pause?.sessions.map(session => session.sessionId) ?? [])])].sort();
      const at = this.#now();
      this.#database.prepare(`INSERT INTO partner_deletions(request_id, partner_id, home_target_id, keep_local_project, session_ids_json, phase, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'closing', ?, ?)`).run(requestId, partnerId, current.homeTargetId, Number(input.keepLocalProject), JSON.stringify(sessionIds), at, at);
      this.#database.prepare("UPDATE partners SET lifecycle = 'deleted', pinned_at = NULL, hidden_at = NULL, revision = ?, updated_at = ? WHERE id = ?")
        .run(nextNumber(current.revision, "Partner revision"), at, partnerId);
      this.#database.prepare("DELETE FROM partner_pauses WHERE partner_id = ?").run(partnerId);
      this.#database.prepare(`UPDATE partner_delegations SET status = 'cancelled', revision = revision + 1,
        completed_at = ?, updated_at = ?, error_text = NULL, result_summary = NULL
        WHERE (requester_partner_id = ? OR target_partner_id = ?) AND status NOT IN ('completed', 'failed', 'cancelled')`)
        .run(at, at, partnerId, partnerId);
      const privateMessages = this.#database.prepare(`SELECT id FROM partner_private_messages
        WHERE (sender_partner_id = ? OR recipient_partner_id = ?) AND delivery_status = 'pending'`).all(partnerId, partnerId) as Row[];
      for (const row of privateMessages) {
        this.markPrivateMessageFailed(entityId(row["id"], "Partner private message ID"), "Partner deletion is pending.");
      }
      this.#bumpDirectory(at);
      return this.getPartnerDeletion(requestId)!;
    });
  }

  advancePartnerDeletion(requestId: string): PartnerDeletionRecord {
    return this.#write(() => {
      const current = this.getPartnerDeletion(requestId);
      if (current === undefined) throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner deletion was not found.");
      if (current.phase !== "closing") return current;
      this.#database.prepare("UPDATE partner_deletions SET phase = 'cleanup', failure = NULL, updated_at = ? WHERE request_id = ?")
        .run(this.#now(), current.requestId);
      return this.getPartnerDeletion(current.requestId)!;
    });
  }

  recordPartnerDeletionFailure(requestId: string, failure: PartnerDeletionFailure): PartnerDeletionRecord {
    return this.#write(() => {
      const current = this.getPartnerDeletion(requestId);
      if (current === undefined) throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner deletion was not found.");
      if (current.phase === "completed") return current;
      this.#database.prepare("UPDATE partner_deletions SET failure = ?, updated_at = ? WHERE request_id = ?")
        .run(failure, this.#now(), current.requestId);
      return this.getPartnerDeletion(current.requestId)!;
    });
  }

  completePartnerDeletion(requestId: string): PartnerDeletionRecord {
    return this.#write(() => {
      const current = this.getPartnerDeletion(requestId);
      if (current === undefined) throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner deletion was not found.");
      if (current.phase === "completed") return current;
      if (current.phase !== "cleanup") throw new PartnerStoreError("PARTNER_INVALID", "Partner runtimes must close before profile cleanup.");
      const partner = this.getPartner(current.partnerId);
      if (partner.lifecycle !== "deleted") throw new PartnerStoreError("PARTNER_CHANGED", "The deletion lost its frozen profile.");
      const creation = this.#database.prepare("SELECT creation_request_id FROM partners WHERE id = ?").get(partner.id) as Row;
      const at = this.#now();
      this.#database.prepare("INSERT INTO retired_partner_creations(request_id, retired_at) VALUES (?, ?) ON CONFLICT(request_id) DO NOTHING")
        .run(creationRequestId(creation['creation_request_id']), at);
      this.#database.prepare("DELETE FROM partners WHERE id = ?").run(partner.id);
      if (typeof partner.avatar !== "string") this.#database.prepare(`DELETE FROM partner_avatar_images WHERE sha256 = ?
        AND NOT EXISTS (SELECT 1 FROM partners WHERE json_extract(avatar_json, '$.sha256') = ?)`)
        .run(partner.avatar.sha256, partner.avatar.sha256);
      this.#database.prepare("UPDATE partner_deletions SET phase = 'completed', failure = NULL, updated_at = ? WHERE request_id = ?")
        .run(at, current.requestId);
      this.#bumpDirectory(at);
      return this.getPartnerDeletion(current.requestId)!;
    });
  }

  #deletion(row: Row): PartnerDeletionRecord {
    const sessionIds: unknown = JSON.parse(stringValue(row['session_ids_json'], "Partner deletion Sessions"));
    if (!Array.isArray(sessionIds)) throw unavailable("Partner deletion Sessions are invalid.");
    const phase = row['phase']; const failure = row['failure'];
    if (phase !== "closing" && phase !== "cleanup" && phase !== "completed") throw unavailable("Partner deletion phase is invalid.");
    if (failure !== null && failure !== "runtime_close_pending" && failure !== "home_cleanup_pending") throw unavailable("Partner deletion failure is invalid.");
    return { requestId: creationRequestId(row['request_id']), partnerId: entityId(row['partner_id'], "Partner ID"),
      homeTargetId: entityId(row['home_target_id'], "Partner home Target ID"),
      keepLocalProject: booleanInteger(row['keep_local_project'], "Partner project choice"),
      sessionIds: sessionIds.map((id) => entityId(id, "Partner deletion Session ID")), phase,
      ...(failure === null ? {} : { failure }), createdAt: timestamp(row['created_at'], "Partner deletion creation time"),
      updatedAt: timestamp(row['updated_at'], "Partner deletion update time") };
  }

  findPartnerByCanonicalSession(sessionId: string): PartnerProfileRecord | undefined {
    this.#assertOpen();
    const id = entityId(sessionId, "Canonical Session ID");
    const row = this.#database.prepare("SELECT * FROM partners WHERE canonical_session_id = ?").get(id) as Row | undefined;
    return row === undefined ? undefined : this.#profile(row);
  }

  findPartnerByHomeTarget(targetId: string): PartnerProfileRecord | undefined {
    this.#assertOpen();
    const id = entityId(targetId, "Partner home Target ID");
    const row = this.#database.prepare("SELECT * FROM partners WHERE home_target_id = ?").get(id) as Row | undefined;
    return row === undefined ? undefined : this.#profile(row);
  }

  findPartnerBySession(sessionId: string): PartnerProfileRecord | undefined {
    const link = this.getSessionLink(sessionId);
    return link === undefined ? undefined : this.getPartner(link.partnerId);
  }

  getSessionLink(sessionId: string): PartnerSessionLinkRecord | undefined {
    this.#assertOpen();
    const id = entityId(sessionId, "Partner Session ID");
    const row = this.#database.prepare("SELECT * FROM partner_session_links WHERE session_id = ?").get(id) as Row | undefined;
    return row === undefined ? undefined : partnerSessionLink(row);
  }

  listSessionLinks(partnerId: string, role?: PartnerSessionRole): readonly PartnerSessionLinkRecord[] {
    this.getPartner(partnerId);
    if (role !== undefined) partnerSessionRole(role);
    const rows = role === undefined
      ? this.#database.prepare(`
          SELECT * FROM partner_session_links WHERE partner_id = ?
          ORDER BY CASE role WHEN 'canonical' THEN 0 WHEN 'history' THEN 1 ELSE 2 END,
            created_at DESC, session_id
        `).all(partnerId) as Row[]
      : this.#database.prepare(`
          SELECT * FROM partner_session_links WHERE partner_id = ? AND role = ?
          ORDER BY created_at DESC, session_id
        `).all(partnerId, role) as Row[];
    return rows.map(partnerSessionLink);
  }

  /** The native creation Host supplies close proof before replacing an unstored topic. */
  bindTopicSession(input: { readonly partnerId: string; readonly expectedRevision: bigint; readonly profileVersion: number;
    readonly sessionId: string; readonly operationId: string; readonly replaces?: { readonly sessionId: string; readonly operationId: string };
    readonly root: NonNullable<PartnerSessionLinkRecord['topicRoot']> }): PartnerSessionLinkRecord {
    return this.#write(() => {
      const profile = this.getPartner(input.partnerId); assertMutable(profile); assertRevision(profile, input.expectedRevision);
      if (profile.initializationState !== 'ready' || profile.profileVersion !== input.profileVersion || profile.canonicalSessionId !== input.root.sessionId) throw changed(profile.id);
      const root = topicRoot(input.root), sessionId = entityId(input.sessionId, 'Topic Session ID'), existing = this.getSessionLink(sessionId);
      if (existing) {
        if (existing.partnerId !== profile.id || existing.role !== 'topic' || JSON.stringify(existing.topicRoot) !== JSON.stringify(root)) throw changed(profile.id);
        return existing;
      }
      if (input.replaces) {
        const old = this.getSessionLink(input.replaces.sessionId);
        if (old?.role !== 'topic' || old.partnerId !== profile.id || old.topicOperationId !== input.replaces.operationId
          || JSON.stringify(old.topicRoot) !== JSON.stringify(root)) throw changed(profile.id);
        this.#database.prepare("DELETE FROM partner_session_links WHERE session_id = ? AND role = 'topic'").run(old.sessionId);
      }
      this.#database.prepare(`INSERT INTO partner_session_links(session_id,partner_id,role,profile_version,parent_session_id,delegation_id,topic_root_json,topic_operation_id,created_at)
        VALUES (?,?,'topic',?,?,NULL,?,?,?)`).run(sessionId, profile.id, input.profileVersion, root.sessionId, JSON.stringify(root), entityId(input.operationId, 'Topic operation ID'), this.#now());
      return this.getSessionLink(sessionId)!;
    });
  }

  /** A routine reserves its independent task before native creation. Unknown creation keeps this identity. */
  bindRoutineSession(input: { readonly partnerId: string; readonly expectedRevision: bigint; readonly profileVersion: number;
    readonly sessionId: string; readonly key: string; readonly operationId: string;
    readonly replaces?: { readonly sessionId: string; readonly operationId: string } }): PartnerSessionLinkRecord {
    return this.#write(() => {
      const profile = this.getPartner(input.partnerId); assertMutable(profile); assertRevision(profile, input.expectedRevision);
      if (profile.initializationState !== 'ready' || profile.profileVersion !== input.profileVersion) throw changed(profile.id);
      const key = entityId(input.key, 'Routine task key'), sessionId = entityId(input.sessionId, 'Routine Session ID');
      const existing = this.getSessionLink(sessionId);
      if (existing) {
        if (existing.role !== 'routine' || existing.partnerId !== profile.id || existing.routineKey !== key
          || existing.routineOperationId !== input.operationId) throw changed(profile.id);
        return existing;
      }
      if (input.replaces) {
        const old = this.getSessionLink(input.replaces.sessionId);
        if (old?.role !== 'routine' || old.partnerId !== profile.id || old.routineKey !== key
          || old.routineOperationId !== input.replaces.operationId) throw changed(profile.id);
        this.#database.prepare("UPDATE partner_session_links SET role = 'history', routine_key = NULL, routine_operation_id = NULL WHERE session_id = ? AND role = 'routine'")
          .run(old.sessionId);
      }
      this.#database.prepare(`INSERT INTO partner_session_links(session_id,partner_id,role,profile_version,routine_key,routine_operation_id,created_at)
        VALUES (?,?,'routine',?,?,?,?)`).run(sessionId, profile.id, profile.profileVersion, key, entityId(input.operationId, 'Routine operation ID'), this.#now());
      return this.getSessionLink(sessionId)!;
    });
  }

  advanceRoutineSessionProfile(sessionId: string, expectedProfileVersion: number, expectedPartnerRevision: bigint): PartnerSessionLinkRecord {
    return this.#write(() => {
      const link = this.getSessionLink(entityId(sessionId, 'Routine Session ID'));
      if (!link || link.role !== 'routine' || link.profileVersion !== expectedProfileVersion) throw unavailable('The routine Profile link changed.');
      const profile = this.getPartner(link.partnerId); assertMutable(profile); assertRevision(profile, expectedPartnerRevision);
      if (profile.initializationState !== 'ready') throw changed(profile.id);
      this.#database.prepare("UPDATE partner_session_links SET profile_version = ? WHERE session_id = ? AND role = 'routine' AND profile_version = ?")
        .run(profile.profileVersion, sessionId, expectedProfileVersion);
      return this.getSessionLink(sessionId)!;
    });
  }

  /** Message routing owns the key; the original Host owns native creation and close proof. */
  bindChannelSession(input: { readonly partnerId: string; readonly expectedRevision: bigint; readonly profileVersion: number;
    readonly sessionId: string; readonly key: string; readonly operationId: string;
    readonly replaces?: { readonly sessionId: string; readonly operationId: string } }): PartnerSessionLinkRecord {
    return this.#write(() => {
      const profile = this.getPartner(input.partnerId); assertMutable(profile); assertRevision(profile, input.expectedRevision);
      if (profile.initializationState !== 'ready' || profile.profileVersion !== input.profileVersion) throw changed(profile.id);
      const key = entityId(input.key, 'Message lane key'), sessionId = entityId(input.sessionId, 'Message lane Session ID');
      const existing = this.getSessionLink(sessionId);
      if (existing) {
        if (existing.role !== 'channel' || existing.partnerId !== profile.id || existing.channelKey !== key) throw changed(profile.id);
        return existing;
      }
      if (input.replaces) {
        const old = this.getSessionLink(input.replaces.sessionId);
        if (old?.role !== 'channel' || old.partnerId !== profile.id || old.channelKey !== key
          || old.channelOperationId !== input.replaces.operationId) throw changed(profile.id);
        this.#database.prepare("DELETE FROM partner_session_links WHERE session_id = ? AND role = 'channel'").run(old.sessionId);
      }
      this.#database.prepare(`INSERT INTO partner_session_links(session_id,partner_id,role,profile_version,channel_key,channel_operation_id,created_at)
        VALUES (?,?,'channel',?,?,?,?)`).run(sessionId, profile.id, profile.profileVersion, key, entityId(input.operationId, 'Message lane operation ID'), this.#now());
      return this.getSessionLink(sessionId)!;
    });
  }

  /** Group route ownership remains in the group Store; this link owns only the private Profile. */
  advanceChannelSessionProfile(sessionId: string, expectedProfileVersion: number, expectedPartnerRevision: bigint): PartnerSessionLinkRecord {
    return this.#write(() => {
      const link = this.getSessionLink(entityId(sessionId, 'Message lane Session ID'));
      if (!link || link.role !== 'channel' || link.profileVersion !== expectedProfileVersion) throw unavailable('The channel Profile link changed.');
      const profile = this.getPartner(link.partnerId); assertMutable(profile); assertRevision(profile, expectedPartnerRevision);
      if (profile.initializationState !== 'ready') throw changed(profile.id);
      this.#database.prepare("UPDATE partner_session_links SET profile_version = ? WHERE session_id = ? AND role = 'channel' AND profile_version = ?")
        .run(profile.profileVersion, sessionId, expectedProfileVersion);
      return this.getSessionLink(sessionId)!;
    });
  }

  /** Group route ownership remains in the group Store; this link owns only the private Profile. */
  bindGroupSession(input: { readonly partnerId: string; readonly expectedRevision: bigint; readonly profileVersion: number; readonly sessionId: string }): PartnerSessionLinkRecord {
    return this.#write(() => {
      const profile = this.getPartner(input.partnerId); assertMutable(profile); assertRevision(profile, input.expectedRevision);
      if (profile.initializationState !== "ready" || profile.profileVersion !== input.profileVersion) throw changed(profile.id);
      const sessionId = entityId(input.sessionId, "Group Session ID"), existing = this.getSessionLink(sessionId);
      if (existing) {
        if (existing.partnerId !== profile.id || existing.role !== "group" || existing.profileVersion !== input.profileVersion) throw changed(profile.id);
        return existing;
      }
      this.#database.prepare(`INSERT INTO partner_session_links(session_id,partner_id,role,profile_version,parent_session_id,delegation_id,created_at)
        VALUES (?,?,'group',?,NULL,NULL,?)`).run(sessionId, profile.id, input.profileVersion, this.#now());
      return this.getSessionLink(sessionId)!;
    });
  }

  discardUnstoredGroupSessionLink(sessionId: string, partnerId: string, profileVersion: number): void {
    this.#write(() => {
      const link = this.getSessionLink(entityId(sessionId, "Group Session ID")); if (!link) return;
      if (link.role !== "group" || link.partnerId !== partnerId || link.profileVersion !== profileVersion) throw unavailable("The uncreated group Profile link changed.");
      this.#database.prepare("DELETE FROM partner_session_links WHERE session_id = ? AND partner_id = ? AND role = 'group' AND profile_version = ?")
        .run(sessionId, partnerId, profileVersion);
    });
  }

  advanceGroupSessionProfile(sessionId: string, expectedProfileVersion: number, expectedPartnerRevision: bigint): PartnerSessionLinkRecord {
    return this.#write(() => {
      const link = this.getSessionLink(entityId(sessionId, "Group Session ID"));
      if (!link || link.role !== "group" || link.profileVersion !== expectedProfileVersion) throw unavailable("The group Profile link changed.");
      const profile = this.getPartner(link.partnerId); assertMutable(profile); assertRevision(profile, expectedPartnerRevision);
      if (profile.initializationState !== "ready") throw changed(profile.id);
      this.#database.prepare("UPDATE partner_session_links SET profile_version = ? WHERE session_id = ? AND role = 'group' AND profile_version = ?")
        .run(profile.profileVersion, sessionId, expectedProfileVersion);
      return this.getSessionLink(sessionId)!;
    });
  }

  readState(partnerId: string): PartnerReadStateRecord {
    const partner = this.getPartner(partnerId);
    const row = this.#database.prepare("SELECT * FROM partner_read_states WHERE partner_id = ?")
      .get(partner.id) as Row | undefined;
    return row === undefined
      ? { partnerId: partner.id, throughCursor: 0n, updatedAt: partner.createdAt }
      : partnerReadState(row);
  }

  markRead(partnerId: string, throughCursor: bigint): PartnerReadStateRecord {
    return this.#write(() => {
      const partner = this.getPartner(partnerId);
      const cursor = revisionNumber(throughCursor, "Partner read cursor", true);
      const current = this.readState(partner.id);
      if (throughCursor <= current.throughCursor) return current;
      const at = this.#now();
      this.#database.prepare(`
        INSERT INTO partner_read_states(partner_id, through_cursor, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(partner_id) DO UPDATE SET through_cursor = excluded.through_cursor, updated_at = excluded.updated_at
        WHERE excluded.through_cursor > partner_read_states.through_cursor
      `).run(partner.id, cursor, at);
      return this.readState(partner.id);
    });
  }

  createPartner(input: CreatePartnerInput, resolvedDefaults?: PartnerCapabilitiesRecord): PartnerProfileRecord {
    return this.#createPartner(input, false, resolvedDefaults);
  }

  /** An accepted service checkpoint owns the profile identity and model selection. */
  createImportedPartner(input: CreatePartnerInput, resolvedDefaults?: PartnerCapabilitiesRecord): PartnerProfileRecord {
    if (!input.id || (input.usesDirectoryDefaults && (input.allowUnconfiguredModel !== true || input.capabilities.modelChain.length !== 0))) {
      throw new PartnerStoreError("PARTNER_INVALID", "Imported creation requires an owned identity and model selection.");
    }
    return this.#createPartner(input, true, resolvedDefaults);
  }

  #createPartner(input: CreatePartnerInput, acceptedImport: boolean, resolvedDefaults?: PartnerCapabilitiesRecord): PartnerProfileRecord {
    return this.#write(() => {
      const requestId = creationRequestId(input.requestId);
      if (this.#database.prepare("SELECT request_id FROM retired_partner_creations WHERE request_id = ?").get(requestId) !== undefined) {
        throw new PartnerStoreError("PARTNER_CREATION_RETIRED", "This partner creation request was retired.");
      }
      const requestedDraft = partnerDraft({ ...input, avatar: avatarInput(input.avatar) }, acceptedImport && input.allowUnconfiguredModel === true);
      const fingerprint = creationFingerprint(input, requestedDraft);
      const existing = this.#database.prepare("SELECT * FROM partners WHERE creation_request_id = ?")
        .get(requestId) as Row | undefined;
      if (existing !== undefined) {
        const matchesPreviousPackage = acceptedImport && input.allowUnconfiguredModel === true && requestedDraft.usesDirectoryDefaults
          && existing["creation_fingerprint"] === creationFingerprint(input, { ...requestedDraft, usesDirectoryDefaults: false });
        if (existing["creation_fingerprint"] !== fingerprint && !matchesPreviousPackage) {
          throw new PartnerStoreError("PARTNER_CREATION_CONFLICT", "This creation request already belongs to another intent.");
        }
        const partner = this.#profile(existing);
        if (partner.lifecycle === "deleted") {
          throw new PartnerStoreError("PARTNER_CREATION_RETIRED", "The partner created by this request was deleted.");
        }
        return partner;
      }
      const directory = this.directoryState();
      if (!acceptedImport && directory.revision !== input.expectedDirectoryRevision) {
        throw new PartnerStoreError("PARTNER_DIRECTORY_CHANGED", "The partner directory changed; read it again and retry.");
      }
      const count = safeInteger((this.#database.prepare("SELECT COUNT(*) AS count FROM partners WHERE lifecycle <> 'deleted'").get() as Row)["count"], "Partner count");
      if (count >= MAX_PARTNERS) throw new PartnerStoreError("PARTNER_INVALID", "The partner directory reached its current-v1 limit.");
      const id = entityId(input.id ?? this.#idFactory(), "Partner ID");
      if (this.#database.prepare("SELECT partner_id FROM partner_deletions WHERE partner_id = ?").get(id) !== undefined) {
        throw new PartnerStoreError("PARTNER_CREATION_RETIRED", "A deleted partner identity cannot be reused.");
      }
      const homeTargetId = entityId(input.homeTargetId ?? `partner:${id}`, "Partner home Target ID");
      const capabilities = requestedDraft.usesDirectoryDefaults
        ? directory.defaultCapabilities ?? resolvedDefaults ?? (acceptedImport && input.allowUnconfiguredModel ? requestedDraft.capabilities : undefined)
        : requestedDraft.capabilities;
      if (capabilities === undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "Partner directory defaults must be configured first.");
      }
      const draft = { ...requestedDraft, capabilities };
      const at = this.#now();
      this.#persistAvatar(input.avatar);
      this.#database.prepare(`
        INSERT INTO partners(
          id, creation_request_id, creation_fingerprint, revision, profile_version, display_name, description, normalized_name, avatar_json, identity_source, gender, allow_scheduler_follow, template_id,
          lifecycle, initialization_state, invitation_stage, initialization_error_code,
          home_target_id, canonical_session_id, model_chain_json, task_model_json, permission_mode, plan_mode, input_handoff,
          uses_directory_defaults, created_at, updated_at
        ) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'pending', 'home', NULL, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?)
      `).run(id, requestId, fingerprint, draft.displayName, draft.description, normalizedPartnerName(draft.displayName), JSON.stringify(draft.avatar),
        draft.identitySource, draft.gender, Number(draft.allowSchedulerFollow), draft.templateId, homeTargetId, modelChainJson(draft.capabilities.modelChain),
        draft.capabilities.permissionMode, draft.capabilities.planMode ? 1 : 0, draft.capabilities.inputHandoff === false ? 0 : 1,
        draft.usesDirectoryDefaults ? 1 : 0, at, at);
      this.#insertVersion(id);
      this.#bumpDirectory(at);
      return this.getPartner(id);
    });
  }

  updatePartner(partnerId: string, expectedRevision: bigint, patch: PartnerPatch, resolvedDefaults?: PartnerCapabilitiesRecord): PartnerProfileRecord {
    return this.#write(() => {
      const current = this.getPartner(partnerId);
      this.#assertRestartIdle(partnerId);
      assertMutable(current);
      assertRevision(current, expectedRevision);
      const usesDirectoryDefaults = patch.usesDirectoryDefaults ?? current.usesDirectoryDefaults;
      if (usesDirectoryDefaults && patch.capabilities !== undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "A partner using directory defaults cannot also provide capability overrides.");
      }
      const capabilities = usesDirectoryDefaults
        ? resolvedDefaults ?? this.directoryState().defaultCapabilities
        : patch.capabilities ?? current.capabilities;
      if (capabilities === undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "Partner directory defaults must be configured first.");
      }
      const next = partnerDraft({
        displayName: patch.displayName ?? current.displayName,
        description: patch.description ?? current.description,
        avatar: patch.avatar === undefined ? current.avatar : avatarInput(patch.avatar),
        identitySource: patch.identitySource ?? current.identitySource,
        gender: patch.gender ?? current.gender ?? "neutral",
        allowSchedulerFollow: patch.allowSchedulerFollow ?? current.allowSchedulerFollow ?? false,
        templateId: current.templateId,
        capabilities,
        usesDirectoryDefaults,
        ...(patch.taskModelOverride === null ? {} : { taskModelOverride: patch.taskModelOverride ?? current.taskModelOverride })
      }, current.canonicalSessionId === undefined && current.capabilities.modelChain.length === 0 && patch.capabilities === undefined);
      if (sameProfileContent(current, next)) return current;
      const at = this.#now();
      const nextRevision = nextNumber(current.revision, "Partner revision");
      const nextVersion = nextSafeInteger(current.profileVersion, "Partner profile version");
      if (patch.avatar !== undefined) this.#persistAvatar(patch.avatar);
      const result = this.#database.prepare(`
        UPDATE partners SET
          revision = ?, profile_version = ?, display_name = ?, description = ?, normalized_name = ?, avatar_json = ?, identity_source = ?, gender = ?, allow_scheduler_follow = ?,
          model_chain_json = ?, task_model_json = ?, permission_mode = ?, plan_mode = ?, input_handoff = ?, uses_directory_defaults = ?,
          initialization_state = CASE WHEN lifecycle = 'paused' THEN 'ready' ELSE 'pending' END,
          invitation_stage = CASE WHEN lifecycle = 'paused' THEN 'ready' ELSE 'home' END,
          initialization_error_code = NULL, updated_at = ?
        WHERE id = ? AND revision = ?
      `).run(nextRevision, nextVersion, next.displayName, next.description, normalizedPartnerName(next.displayName), JSON.stringify(next.avatar),
        next.identitySource, next.gender, Number(next.allowSchedulerFollow), modelChainJson(next.capabilities.modelChain), taskModelJson(next.taskModelOverride), next.capabilities.permissionMode,
        next.capabilities.planMode ? 1 : 0, next.capabilities.inputHandoff === false ? 0 : 1, next.usesDirectoryDefaults ? 1 : 0,
        at, current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw changed(current.id);
      if (typeof current.avatar !== "string" && JSON.stringify(current.avatar) !== JSON.stringify(next.avatar)) {
        this.#database.prepare(`DELETE FROM partner_avatar_images WHERE sha256 = ?
          AND NOT EXISTS (SELECT 1 FROM partners WHERE json_extract(avatar_json, '$.sha256') = ?)`)
          .run(current.avatar.sha256, current.avatar.sha256);
      }
      this.#insertVersion(current.id);
      this.#bumpDirectory(at);
      return this.getPartner(current.id);
    });
  }

  setPinned(partnerId: string, expectedRevision: bigint, pinned: boolean): PartnerProfileRecord {
    return this.#write(() => {
      const current = this.getPartner(partnerId);
      assertRevision(current, expectedRevision);
      if (current.lifecycle !== "active" && current.lifecycle !== "paused") {
        throw new PartnerStoreError("PARTNER_NOT_FOUND", "This Partner is not in the active directory.");
      }
      if ((current.pinnedAt !== undefined) === pinned) return current;
      const at = this.#now();
      let pinnedAt: number | null = null;
      if (pinned) {
        const last = this.#database.prepare("SELECT MAX(pinned_at) AS latest FROM partners").get() as Row;
        pinnedAt = last["latest"] === null ? at : Math.max(at, nextSafeInteger(positiveInteger(last["latest"], "Pin time"), "Pin time"));
      }
      // Listing order must not invalidate profile edits, Partner tasks or
      // their execution generation. Publish only the directory change.
      const result = this.#database.prepare("UPDATE partners SET pinned_at = ? WHERE id = ? AND revision = ?")
        .run(pinnedAt, current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw changed(current.id);
      this.#bumpDirectory(at);
      return this.getPartner(current.id);
    });
  }

  setHidden(partnerId: string, expectedRevision: bigint, hidden: boolean): PartnerProfileRecord {
    return this.#write(() => {
      const current = this.getPartner(partnerId);
      assertRevision(current, expectedRevision);
      if (current.lifecycle !== "active" && current.lifecycle !== "paused") {
        throw new PartnerStoreError("PARTNER_NOT_FOUND", "This Partner is not in the active directory.");
      }
      if ((current.hiddenAt !== undefined) === hidden) return current;
      // Only the Home roster changes. Neither a turn nor an editor loses its revision.
      const at = this.#now();
      const result = this.#database.prepare("UPDATE partners SET hidden_at = ? WHERE id = ? AND revision = ?")
        .run(hidden ? at : null, current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw changed(current.id);
      this.#bumpDirectory(at);
      return this.getPartner(current.id);
    });
  }

  setLifecycle(partnerId: string, expectedRevision: bigint, lifecycle: PartnerLifecycle): PartnerProfileRecord {
    if (lifecycle === "deleted") throw new PartnerStoreError("PARTNER_INVALID", "Use the confirmed partner deletion action.");
    if (lifecycle === "paused") throw new PartnerStoreError("PARTNER_INVALID", "Use the owned Partner pause action.");
    return this.#write(() => {
      const current = this.getPartner(partnerId);
      this.#assertRestartIdle(partnerId);
      assertRevision(current, expectedRevision);
      lifecycleValue(lifecycle);
      if (this.getPartnerPause(partnerId)) throw new PartnerStoreError("PARTNER_CHANGED", "Complete the Partner pause or resume before changing its lifecycle.");
      if (current.lifecycle === lifecycle) return current;
      if (current.lifecycle === "deleted") {
        throw new PartnerStoreError("PARTNER_INVALID", "A deleted partner profile cannot be restored.");
      }
      const at = this.#now();
      const result = this.#database.prepare(`
        UPDATE partners SET revision = ?, lifecycle = ?, updated_at = ?, pinned_at = NULL, hidden_at = NULL WHERE id = ? AND revision = ?
      `).run(nextNumber(current.revision, "Partner revision"), lifecycle, at, current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw changed(current.id);
      this.#bumpDirectory(at);
      return this.getPartner(current.id);
    });
  }

  prepareInitialization(partnerId: string, expectedRevision: bigint): PartnerProfileRecord {
    return this.#write(() => {
      const current = this.getPartner(partnerId);
      this.#assertRestartIdle(partnerId);
      assertMutable(current);
      assertRevision(current, expectedRevision);
      const at = this.#now();
      const result = this.#database.prepare(`
        UPDATE partners SET revision = ?, initialization_state = 'pending',
          invitation_stage = 'home',
          initialization_error_code = NULL, updated_at = ?
        WHERE id = ? AND revision = ?
      `).run(nextNumber(current.revision, "Partner revision"), at, current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw changed(current.id);
      this.#bumpDirectory(at);
      return this.getPartner(current.id);
    });
  }

  markInvitationStage(
    partnerId: string,
    expectedRevision: bigint,
    stage: Exclude<PartnerInvitationStage, "ready" | "failed">
  ): PartnerProfileRecord {
    return this.#write(() => {
      const current = this.getPartner(partnerId);
      assertMutable(current);
      assertRevision(current, expectedRevision);
      invitationStageValue(stage);
      if (current.initializationState !== "pending") {
        throw new PartnerStoreError("PARTNER_INVALID", "Only pending partner initialization can advance.");
      }
      if (current.invitationStage === stage) return current;
      const at = this.#now();
      const result = this.#database.prepare(`
        UPDATE partners SET revision = ?, invitation_stage = ?, updated_at = ?
        WHERE id = ? AND revision = ?
      `).run(nextNumber(current.revision, "Partner revision"), stage, at,
        current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw changed(current.id);
      this.#bumpDirectory(at);
      return this.getPartner(current.id);
    });
  }

  failInitialization(
    partnerId: string,
    expectedRevision: bigint,
    errorCode: PartnerInitializationErrorCode
  ): PartnerProfileRecord {
    return this.#write(() => {
      const current = this.getPartner(partnerId);
      assertMutable(current);
      assertRevision(current, expectedRevision);
      initializationErrorCode(errorCode);
      const at = this.#now();
      const result = this.#database.prepare(`
        UPDATE partners SET revision = ?, initialization_state = 'error', invitation_stage = 'failed',
          initialization_error_code = ?, updated_at = ? WHERE id = ? AND revision = ?
      `).run(nextNumber(current.revision, "Partner revision"), errorCode, at, current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw changed(current.id);
      this.#bumpDirectory(at);
      return this.getPartner(current.id);
    });
  }

  bindCanonicalSession(input: {
    readonly partnerId: string;
    readonly expectedRevision: bigint;
    readonly expectedProfileVersion: number;
    readonly sessionId: string;
  }): PartnerProfileRecord {
    return this.#write(() => {
      const current = this.getPartner(input.partnerId);
      assertMutable(current);
      assertRevision(current, input.expectedRevision);
      if (current.profileVersion !== input.expectedProfileVersion) throw changed(current.id);
      const sessionId = entityId(input.sessionId, "Canonical Session ID");
      if (current.canonicalSessionId !== undefined && current.canonicalSessionId !== sessionId) {
        throw new PartnerStoreError("PARTNER_SESSION_CONFLICT", "The partner already has a different canonical Session.");
      }
      const at = this.#now();
      const result = this.#database.prepare(`
        UPDATE partners SET revision = ?, canonical_session_id = ?, initialization_state = 'pending',
          invitation_stage = 'session', initialization_error_code = NULL, updated_at = ?
        WHERE id = ? AND revision = ?
      `).run(nextNumber(current.revision, "Partner revision"), sessionId, at, current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw changed(current.id);
      this.#database.prepare(`
        INSERT INTO partner_session_links(
          session_id, partner_id, role, profile_version, parent_session_id, delegation_id, created_at
        ) VALUES (?, ?, 'canonical', ?, NULL, NULL, ?)
      `).run(sessionId, current.id, current.profileVersion, at);
      this.#bumpDirectory(at);
      return this.getPartner(current.id);
    });
  }

  replaceCanonicalSession(input: {
    readonly partnerId: string;
    readonly expectedRevision: bigint;
    readonly expectedProfileVersion: number;
    readonly expectedCanonicalSessionId: string;
    readonly sessionId: string;
  }): PartnerProfileRecord {
    return this.#write(() => {
      const current = this.getPartner(input.partnerId);
      assertMutable(current);
      assertRevision(current, input.expectedRevision);
      if (current.profileVersion !== input.expectedProfileVersion) throw changed(current.id);
      const expected = entityId(input.expectedCanonicalSessionId, "Previous canonical Session ID");
      if (current.canonicalSessionId !== expected) throw changed(current.id);
      const sessionId = entityId(input.sessionId, "Canonical Session ID");
      if (sessionId === expected) {
        throw new PartnerStoreError("PARTNER_INVALID", "A replacement canonical Session must be different.");
      }
      const at = this.#now();
      const result = this.#database.prepare(`
        UPDATE partners SET revision = ?, canonical_session_id = ?, initialization_state = 'pending',
          invitation_stage = 'session', initialization_error_code = NULL, updated_at = ?
        WHERE id = ? AND revision = ? AND canonical_session_id = ?
      `).run(nextNumber(current.revision, "Partner revision"), sessionId, at,
        current.id, Number(current.revision), expected);
      if (Number(result.changes) !== 1) throw changed(current.id);
      const retired = this.#database.prepare(`
        UPDATE partner_session_links SET role = 'history' WHERE session_id = ? AND partner_id = ? AND role = 'canonical'
      `).run(expected, current.id);
      if (Number(retired.changes) !== 1) throw unavailable("The previous canonical Session link is missing.");
      this.#database.prepare("UPDATE partner_session_links SET role = 'history' WHERE partner_id = ? AND role = 'delegation'").run(current.id);
      this.#database.prepare(`
        INSERT INTO partner_session_links(
          session_id, partner_id, role, profile_version, parent_session_id, delegation_id, created_at
        ) VALUES (?, ?, 'canonical', ?, NULL, NULL, ?)
      `).run(sessionId, current.id, current.profileVersion, at);
      this.#bumpDirectory(at);
      return this.getPartner(current.id);
    });
  }

  markReady(partnerId: string, expectedRevision: bigint): PartnerProfileRecord {
    return this.#write(() => {
      const current = this.getPartner(partnerId);
      assertMutable(current);
      assertRevision(current, expectedRevision);
      if (current.canonicalSessionId === undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "A canonical Session is required before the partner can become ready.");
      }
      if (current.capabilities.modelChain.length === 0) throw new PartnerStoreError("PARTNER_INVALID", "A real model route is required before the partner can become ready.");
      if (current.initializationState === "ready" && current.initializationErrorCode === undefined) return current;
      const at = this.#now();
      const result = this.#database.prepare(`
        UPDATE partners SET revision = ?, initialization_state = 'ready', invitation_stage = 'ready',
          initialization_error_code = NULL, updated_at = ? WHERE id = ? AND revision = ?
      `).run(nextNumber(current.revision, "Partner revision"), at, current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw changed(current.id);
      this.#bumpDirectory(at);
      return this.getPartner(current.id);
    });
  }

  /** The home Owner publishes a fully prepared execution Target and historical hand-off together. */
  moveHome(input: { readonly partnerId: string; readonly expectedRevision: bigint; readonly sourceSessionId: string;
    readonly targetId: string; readonly sessionId: string; readonly capabilities: PartnerCapabilitiesRecord }): PartnerProfileRecord {
    return this.#write(() => {
      const current = this.getPartner(input.partnerId); assertRevision(current, input.expectedRevision); assertMutable(current);
      if (current.lifecycle !== "active" || current.canonicalSessionId !== input.sourceSessionId) throw changed(current.id);
      const targetId = entityId(input.targetId, "Partner home Target ID"), sessionId = entityId(input.sessionId, "Canonical Session ID");
      if (targetId === current.homeTargetId || sessionId === current.canonicalSessionId) throw new PartnerStoreError("PARTNER_INVALID", "A home change requires a fresh execution owner.");
      const capabilities = capabilitiesValue(input.capabilities), at = this.#now();
      const version = current.profileVersion + 1;
      const retired = this.#database.prepare("UPDATE partner_session_links SET role = 'history' WHERE session_id = ? AND partner_id = ? AND role = 'canonical'")
        .run(current.canonicalSessionId, current.id);
      if (Number(retired.changes) !== 1) throw unavailable("The previous canonical Session link is missing.");
      this.#database.prepare("UPDATE partner_session_links SET role = 'history', routine_key = NULL, routine_operation_id = NULL WHERE partner_id = ? AND role = 'routine'")
        .run(current.id);
      this.#retireHomeTopics(current.id, version);
      const updated = this.#database.prepare(`UPDATE partners SET revision = ?, profile_version = ?, home_target_id = ?, canonical_session_id = ?,
        model_chain_json = ?, task_model_json = NULL, permission_mode = ?, plan_mode = ?, input_handoff = ?, uses_directory_defaults = 0,
        initialization_state = 'ready', invitation_stage = 'ready', initialization_error_code = NULL, updated_at = ? WHERE id = ? AND revision = ?`)
        .run(nextNumber(current.revision, "Partner revision"), version, targetId, sessionId, JSON.stringify(capabilities.modelChain),
          capabilities.permissionMode, capabilities.planMode ? 1 : 0, capabilities.inputHandoff === false ? 0 : 1, at, current.id, Number(current.revision));
      if (Number(updated.changes) !== 1) throw changed(current.id);
      this.#database.prepare(`INSERT INTO partner_session_links(session_id, partner_id, role, profile_version, parent_session_id, delegation_id, created_at)
        VALUES (?, ?, 'canonical', ?, NULL, NULL, ?)`).run(sessionId, current.id, version, at);
      this.#insertVersion(current.id);
      this.#bumpDirectory(at); return this.getPartner(current.id);
    });
  }

  /** Reconcile the original topic links when the exact committed Home move is retried. */
  retireMovedHomeTopics(input: { readonly partnerId: string; readonly sourceSessionId: string; readonly targetId: string;
    readonly sessionId: string; readonly sourceSessionIds: readonly string[] }): void {
    this.#write(() => {
      const current = this.getPartner(input.partnerId);
      const source = this.getSessionLink(input.sourceSessionId);
      if (current.lifecycle !== "active" || current.homeTargetId !== input.targetId
        || current.canonicalSessionId !== input.sessionId || source?.role !== "history" || source.partnerId !== current.id) {
        throw changed(current.id);
      }
      if (this.#retireHomeTopics(current.id, current.profileVersion, input.sourceSessionIds)) this.#bumpDirectory(this.#now());
    });
  }

  #retireHomeTopics(partnerId: string, currentProfileVersion: number, sourceSessionIds?: readonly string[]): boolean {
    const scope = sourceSessionIds === undefined ? null : JSON.stringify(sourceSessionIds);
    const result = this.#database.prepare(`
      UPDATE partner_session_links SET role = 'history', parent_session_id = NULL,
        topic_root_json = NULL, topic_operation_id = NULL
      WHERE partner_id = ? AND role = 'topic' AND profile_version < ?
        AND (? IS NULL OR session_id IN (SELECT value FROM json_each(?)))
    `).run(partnerId, currentProfileVersion, scope, scope);
    return Number(result.changes) > 0;
  }

  listProfileVersions(partnerId: string): readonly PartnerProfileVersionRecord[] {
    this.getPartner(partnerId);
    const rows = this.#database.prepare(`
      SELECT * FROM partner_profile_versions WHERE partner_id = ? ORDER BY version DESC
    `).all(partnerId) as Row[];
    return rows.map((row) => ({
      partnerId: stringValue(row["partner_id"], "Partner version owner"),
      version: safeInteger(row["version"], "Partner profile version"),
      identitySource: identityValue(row["identity_source"]),
      ...profilePreferencesFromRow(row),
      capabilities: capabilitiesFromRow(row),
      ...taskModelFromRow(row),
      usesDirectoryDefaults: booleanInteger(row["uses_directory_defaults"], "Partner version default inheritance"),
      createdAt: timestamp(row["created_at"], "Partner profile version created time")
    }));
  }

  reservePrivateMessage(input: {
    readonly id?: string;
    readonly senderPartnerId: string;
    readonly recipientPartnerId: string;
    readonly senderSessionId: string;
    readonly recipientSessionId: string;
    readonly content: string;
  }): PartnerPrivateMessageReservation {
    return this.#write(() => {
      const senderPartnerId = entityId(input.senderPartnerId, "Private-message sender Partner ID");
      const recipientPartnerId = entityId(input.recipientPartnerId, "Private-message recipient Partner ID");
      const senderSessionId = entityId(input.senderSessionId, "Private-message sender Session ID");
      const recipientSessionId = entityId(input.recipientSessionId, "Private-message recipient Session ID");
      const content = multilineText(input.content, "Partner private message", MAX_PRIVATE_MESSAGE);
      const requestedMessageId = input.id === undefined
        ? undefined
        : entityId(input.id, "Partner private message ID");
      if (requestedMessageId !== undefined) {
        const existingRow = this.#database.prepare("SELECT * FROM partner_private_messages WHERE id = ?")
          .get(requestedMessageId) as Row | undefined;
        if (existingRow !== undefined) {
          const message = this.#validatedPrivateMessage(existingRow);
          if (message.senderPartnerId !== senderPartnerId
            || message.recipientPartnerId !== recipientPartnerId
            || message.senderSessionId !== senderSessionId
            || message.content !== content) {
            throw new PartnerStoreError(
              "PARTNER_INVALID",
              "The private-message operation was already used with different input."
            );
          }
          const thread = this.getPrivateThread(message.threadId).thread;
          const countRow = this.#database.prepare(`
            SELECT COUNT(*) AS count FROM partner_private_messages
            WHERE thread_id = ? AND sequence <= ? AND delivery_status <> 'failed'
          `).get(thread.id, message.sequence) as Row;
          const countAtReservation = safeInteger(countRow["count"], "Partner private reservation count");
          return {
            thread,
            message,
            remainingMessages: Math.max(0, thread.maxMessages - countAtReservation),
            conversationEnded: message.deliveryStatus !== "failed" && countAtReservation >= thread.maxMessages
          };
        }
      }
      const sender = this.getPartner(senderPartnerId);
      const recipient = this.getPartner(recipientPartnerId);
      if (sender.id === recipient.id) {
        throw new PartnerStoreError("PARTNER_INVALID", "A partner cannot send a private message to itself.");
      }
      if (sender.lifecycle !== "active" || sender.initializationState !== "ready"
        || recipient.lifecycle !== "active" || recipient.initializationState !== "ready") {
        throw new PartnerStoreError("PARTNER_INVALID", "Both private-message participants must be active and ready.");
      }
      const senderLink = this.getSessionLink(senderSessionId);
      if (sender.canonicalSessionId !== senderSessionId && (senderLink?.partnerId !== sender.id || senderLink.role !== 'routine'
        || senderLink.profileVersion !== sender.profileVersion) || recipient.canonicalSessionId !== recipientSessionId) {
        throw new PartnerStoreError("PARTNER_SESSION_CONFLICT", "The private-message task owners changed.");
      }
      const [firstPartnerId, secondPartnerId] = partnerPair(sender.id, recipient.id);
      const at = this.#now();
      this.#database.prepare(`
        UPDATE partner_private_threads
        SET status = 'closed', close_reason = 'idle_timeout', closed_at = ?, updated_at = ?
        WHERE first_partner_id = ? AND second_partner_id = ? AND status = 'active' AND expires_at <= ?
      `).run(at, at, firstPartnerId, secondPartnerId, at);

      let threadRow = this.#database.prepare(`
        SELECT * FROM partner_private_threads
        WHERE first_partner_id = ? AND second_partner_id = ? AND status = 'active'
      `).get(firstPartnerId, secondPartnerId) as Row | undefined;
      if (threadRow === undefined) {
        const latest = this.#database.prepare(`
          SELECT * FROM partner_private_threads
          WHERE first_partner_id = ? AND second_partner_id = ?
          ORDER BY updated_at DESC, id DESC LIMIT 1
        `).get(firstPartnerId, secondPartnerId) as Row | undefined;
        if (latest !== undefined) {
          const latestThread = partnerPrivateThread(latest);
          if (latestThread.closeReason === "message_limit"
            && latestThread.blockedUntil !== undefined && latestThread.blockedUntil > at) {
            throw new PartnerStoreError("PARTNER_PRIVATE_LIMIT", "This private conversation reached its message limit; retry after the cooldown.");
          }
        }
        const threadId = entityId(this.#idFactory(), "Partner private thread ID");
        this.#database.prepare(`
          INSERT INTO partner_private_threads(
            id, first_partner_id, second_partner_id, status, close_reason, message_count, max_messages,
            expires_at, blocked_until, created_at, updated_at, closed_at
          ) VALUES (?, ?, ?, 'active', NULL, 0, ?, ?, NULL, ?, ?, NULL)
        `).run(threadId, firstPartnerId, secondPartnerId, PARTNER_PRIVATE_MAX_MESSAGES,
          at + PARTNER_PRIVATE_IDLE_TIMEOUT_MS, at, at);
        threadRow = this.#database.prepare("SELECT * FROM partner_private_threads WHERE id = ?")
          .get(threadId) as Row | undefined;
      }
      if (threadRow === undefined) throw unavailable("The partner private thread could not be created.");
      let thread = partnerPrivateThread(threadRow);
      const messages = this.#database.prepare(`
        SELECT * FROM partner_private_messages WHERE thread_id = ? ORDER BY sequence
      `).all(thread.id) as Row[];
      const liveMessages = messages.map((row) => this.#validatedPrivateMessage(row))
        .filter((message) => message.deliveryStatus !== "failed");
      if (thread.messageCount !== liveMessages.length) {
        this.#database.prepare("UPDATE partner_private_threads SET message_count = ? WHERE id = ?")
          .run(liveMessages.length, thread.id);
        thread = { ...thread, messageCount: liveMessages.length };
      }
      if (thread.messageCount >= thread.maxMessages) {
        throw new PartnerStoreError("PARTNER_PRIVATE_LIMIT", "This partner private conversation reached its message limit.");
      }
      if (liveMessages.slice(-2).every((message) => message.senderPartnerId === sender.id)
        && liveMessages.length >= 2) {
        throw new PartnerStoreError("PARTNER_PRIVATE_WAIT", "Wait for the other partner to reply before sending again.");
      }
      const nextSequence = messages.reduce((maximum, row) => {
        return Math.max(maximum, safeInteger(row["sequence"], "Partner private message sequence"));
      }, 0) + 1;
      const messageId = requestedMessageId ?? entityId(this.#idFactory(), "Partner private message ID");
      const operationId = stablePartnerOperationId("partner-private", thread.id, messageId);
      const nextCount = thread.messageCount + 1;
      const ended = nextCount >= thread.maxMessages;
      this.#database.prepare(`
        INSERT INTO partner_private_messages(
          id, thread_id, sequence, sender_partner_id, recipient_partner_id,
          sender_session_id, recipient_session_id, content, delivery_status,
          operation_id, run_id, error_text, created_at, delivered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, NULL)
      `).run(messageId, thread.id, nextSequence, sender.id, recipient.id,
        senderSessionId, recipientSessionId, content, operationId, at);
      this.#database.prepare(`
        UPDATE partner_private_threads SET message_count = ?, expires_at = ?, updated_at = ?,
          status = ?, close_reason = ?, blocked_until = ?, closed_at = ? WHERE id = ?
      `).run(nextCount, at + PARTNER_PRIVATE_IDLE_TIMEOUT_MS, at,
        ended ? "closed" : "active", ended ? "message_limit" : null,
        ended ? at + PARTNER_PRIVATE_LIMIT_COOLDOWN_MS : null, ended ? at : null, thread.id);
      thread = this.getPrivateThread(thread.id).thread;
      const message = this.getPrivateMessage(messageId);
      return {
        thread,
        message,
        remainingMessages: Math.max(0, thread.maxMessages - thread.messageCount),
        conversationEnded: ended
      };
    });
  }

  listPrivateThreads(partnerId: string): readonly PartnerPrivateThreadRecord[] {
    return this.#write(() => {
      const partner = this.getPartner(partnerId);
      const at = this.#now();
      this.#database.prepare(`
        UPDATE partner_private_threads
        SET status = 'closed', close_reason = 'idle_timeout', closed_at = ?, updated_at = ?
        WHERE (first_partner_id = ? OR second_partner_id = ?)
          AND status = 'active' AND expires_at <= ?
      `).run(at, at, partner.id, partner.id, at);
      const rows = this.#database.prepare(`
        SELECT * FROM partner_private_threads
        WHERE first_partner_id = ? OR second_partner_id = ?
        ORDER BY updated_at DESC, id DESC
      `).all(partner.id, partner.id) as Row[];
      return rows.map(partnerPrivateThread);
    });
  }

  getPrivateThread(threadId: string, viewerPartnerId?: string): PartnerPrivateThreadViewRecord {
    return this.#write(() => {
      const id = entityId(threadId, "Partner private thread ID");
      const at = this.#now();
      this.#database.prepare(`
        UPDATE partner_private_threads
        SET status = 'closed', close_reason = 'idle_timeout', closed_at = ?, updated_at = ?
        WHERE id = ? AND status = 'active' AND expires_at <= ?
      `).run(at, at, id, at);
      const row = this.#database.prepare("SELECT * FROM partner_private_threads WHERE id = ?").get(id) as Row | undefined;
      if (row === undefined) throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner private thread was not found.");
      const thread = partnerPrivateThread(row);
      let readState: PartnerPrivateThreadReadStateRecord | undefined;
      if (viewerPartnerId !== undefined) {
        const viewer = entityId(viewerPartnerId, "Partner private thread viewer ID");
        assertThreadParticipant(thread, viewer);
        const readRow = this.#database.prepare(`
          SELECT * FROM partner_private_thread_reads WHERE thread_id = ? AND partner_id = ?
        `).get(thread.id, viewer) as Row | undefined;
        readState = readRow === undefined ? undefined : partnerPrivateThreadReadState(readRow);
      }
      const messageRows = this.#database.prepare(`
        SELECT * FROM partner_private_messages WHERE thread_id = ? AND delivery_status <> 'failed'
        ORDER BY sequence
      `).all(thread.id) as Row[];
      const messages = messageRows.map((messageRow) => this.#validatedPrivateMessage(messageRow));
      if (thread.messageCount !== messages.length) {
        throw unavailable("The partner private thread message count is inconsistent.");
      }
      return {
        thread,
        messages,
        ...(readState === undefined ? {} : { readState })
      };
    });
  }

  getPrivateMessage(messageId: string): PartnerPrivateMessageRecord {
    this.#assertOpen();
    const id = entityId(messageId, "Partner private message ID");
    const row = this.#database.prepare("SELECT * FROM partner_private_messages WHERE id = ?").get(id) as Row | undefined;
    if (row === undefined) throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner private message was not found.");
    return this.#validatedPrivateMessage(row);
  }

  listPendingPrivateMessages(): readonly PartnerPrivateMessageRecord[] {
    this.#assertOpen();
    const rows = this.#database.prepare(`
      SELECT * FROM partner_private_messages WHERE delivery_status = 'pending' ORDER BY created_at, id
    `).all() as Row[];
    return rows.map((row) => this.#validatedPrivateMessage(row));
  }

  markPrivateMessageDelivered(messageId: string, runId?: string): PartnerPrivateMessageRecord {
    return this.#write(() => {
      const current = this.getPrivateMessage(messageId);
      if (current.deliveryStatus === "delivered") return current;
      if (current.deliveryStatus === "failed") {
        throw new PartnerStoreError("PARTNER_INVALID", "A failed private message cannot become delivered.");
      }
      const normalizedRunId = runId === undefined ? undefined : entityId(runId, "Partner private message Run ID");
      this.#database.prepare(`
        UPDATE partner_private_messages SET delivery_status = 'delivered', run_id = ?, delivered_at = ? WHERE id = ?
      `).run(normalizedRunId ?? null, this.#now(), current.id);
      return this.getPrivateMessage(current.id);
    });
  }

  markPrivateMessageFailed(messageId: string, errorText: string): PartnerPrivateMessageRecord {
    return this.#write(() => {
      const current = this.getPrivateMessage(messageId);
      if (current.deliveryStatus === "delivered") {
        throw new PartnerStoreError("PARTNER_INVALID", "A delivered private message cannot become failed.");
      }
      const error = textValue(errorText, "Partner private message failure", MAX_ERROR_TEXT, true);
      if (current.deliveryStatus !== "failed") {
        this.#database.prepare(`
          UPDATE partner_private_messages SET delivery_status = 'failed', error_text = ?, delivered_at = NULL WHERE id = ?
        `).run(error, current.id);
      }
      const row = this.#database.prepare("SELECT * FROM partner_private_threads WHERE id = ?")
        .get(current.threadId) as Row | undefined;
      if (row === undefined) throw unavailable("The partner private message thread is missing.");
      const thread = partnerPrivateThread(row);
      const countRow = this.#database.prepare(`
        SELECT COUNT(*) AS count FROM partner_private_messages WHERE thread_id = ? AND delivery_status <> 'failed'
      `).get(thread.id) as Row;
      const liveCount = safeInteger(countRow["count"], "Partner private message count");
      const reopen = thread.closeReason === "message_limit" && liveCount < thread.maxMessages;
      this.#database.prepare(`
        UPDATE partner_private_threads SET message_count = ?, status = ?, close_reason = ?,
          blocked_until = ?, closed_at = ?, updated_at = ? WHERE id = ?
      `).run(liveCount, reopen ? "active" : thread.status, reopen ? null : thread.closeReason ?? null,
        reopen ? null : thread.blockedUntil ?? null, reopen ? null : thread.closedAt ?? null,
        this.#now(), thread.id);
      return this.getPrivateMessage(current.id);
    });
  }

  markPrivateThreadRead(
    threadId: string,
    partnerId: string,
    throughSequence: number
  ): PartnerPrivateThreadReadStateRecord {
    return this.#write(() => {
      const view = this.getPrivateThread(threadId, partnerId);
      const sequence = safeNonNegativeInteger(throughSequence, "Partner private read sequence");
      const maximum = view.messages.at(-1)?.sequence ?? 0;
      if (sequence > maximum) {
        throw new PartnerStoreError("PARTNER_INVALID", "The private-message read position exceeds the thread.");
      }
      const current = view.readState;
      if (current !== undefined && current.throughSequence >= sequence) return current;
      const at = this.#now();
      this.#database.prepare(`
        INSERT INTO partner_private_thread_reads(thread_id, partner_id, through_sequence, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(thread_id, partner_id) DO UPDATE SET
          through_sequence = excluded.through_sequence, updated_at = excluded.updated_at
        WHERE excluded.through_sequence > partner_private_thread_reads.through_sequence
      `).run(view.thread.id, partnerId, sequence, at);
      const row = this.#database.prepare(`
        SELECT * FROM partner_private_thread_reads WHERE thread_id = ? AND partner_id = ?
      `).get(view.thread.id, partnerId) as Row | undefined;
      if (row === undefined) throw unavailable("The partner private read state was not saved.");
      return partnerPrivateThreadReadState(row);
    });
  }

  createDelegation(input: CreatePartnerDelegationInput): PartnerDelegationRecord {
    return this.#write(() => {
      const requesterPartnerId = entityId(input.requesterPartnerId, "Partner delegation requester ID");
      const targetPartnerId = entityId(input.targetPartnerId, "Partner delegation target ID");
      const parentSessionId = entityId(input.parentSessionId, "Partner delegation parent Session ID");
      const id = entityId(input.id ?? this.#idFactory(), "Partner delegation ID");
      const title = textValue(input.title, "Partner delegation title", MAX_DELEGATION_TITLE, true);
      const objective = multilineText(input.objective, "Partner delegation objective", MAX_DELEGATION_OBJECTIVE);
      const existingRow = this.#database.prepare("SELECT * FROM partner_delegations WHERE id = ?").get(id) as Row | undefined;
      if (existingRow !== undefined) {
        const existing = this.#validatedDelegation(existingRow);
        if (existing.requesterPartnerId !== requesterPartnerId
          || existing.targetPartnerId !== targetPartnerId
          || existing.parentSessionId !== parentSessionId
          || existing.title !== title
          || existing.objective !== objective) {
          throw new PartnerStoreError(
            "PARTNER_DELEGATION_CHANGED",
            `Partner delegation ${id} was already used with different input.`
          );
        }
        return existing;
      }
      const requester = this.getPartner(requesterPartnerId);
      const target = this.getPartner(targetPartnerId);
      if (requester.id === target.id) {
        throw new PartnerStoreError("PARTNER_INVALID", "A partner cannot delegate to itself.");
      }
      if (requester.lifecycle !== "active" || requester.initializationState !== "ready"
        || target.lifecycle !== "active" || target.initializationState !== "ready") {
        throw new PartnerStoreError("PARTNER_INVALID", "Both delegation participants must be active and ready.");
      }
      const parent = this.getSessionLink(parentSessionId);
      if (requester.canonicalSessionId !== parentSessionId && (parent?.partnerId !== requester.id || parent.role !== 'routine'
        || parent.profileVersion !== requester.profileVersion)) {
        throw new PartnerStoreError("PARTNER_SESSION_CONFLICT", "A delegation must start from the requester's active task.");
      }
      const at = this.#now();
      this.#database.prepare(`
        INSERT INTO partner_delegations(
          id, revision, requester_partner_id, target_partner_id, parent_session_id,
          target_profile_version, title, objective, status, child_session_id, run_id,
          create_operation_id, enqueue_operation_id, result_summary, error_text,
          created_at, updated_at, started_at, completed_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, 'preparing', NULL, NULL, ?, ?, NULL, NULL, ?, ?, NULL, NULL)
      `).run(id, requester.id, target.id, parentSessionId, target.profileVersion, title, objective,
        stablePartnerOperationId("partner-delegation-create", id),
        stablePartnerOperationId("partner-delegation-enqueue", id), at, at);
      return this.getDelegation(id);
    });
  }

  getDelegation(delegationId: string): PartnerDelegationRecord {
    this.#assertOpen();
    const id = entityId(delegationId, "Partner delegation ID");
    const row = this.#database.prepare("SELECT * FROM partner_delegations WHERE id = ?").get(id) as Row | undefined;
    if (row === undefined) throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner delegation was not found.");
    return this.#validatedDelegation(row);
  }

  listDelegations(partnerId: string, options: {
    readonly asTarget?: boolean;
    readonly statuses?: readonly PartnerDelegationStatus[];
  } = {}): readonly PartnerDelegationRecord[] {
    const partner = this.getPartner(partnerId);
    const column = options.asTarget === true ? "target_partner_id" : "requester_partner_id";
    const rows = this.#database.prepare(`
      SELECT * FROM partner_delegations WHERE ${column} = ? ORDER BY updated_at DESC, id DESC
    `).all(partner.id) as Row[];
    const statuses = options.statuses?.map(partnerDelegationStatus);
    return rows.map((row) => this.#validatedDelegation(row))
      .filter((delegation) => statuses === undefined || statuses.includes(delegation.status));
  }

  listRecoverableDelegations(): readonly PartnerDelegationRecord[] {
    this.#assertOpen();
    const rows = this.#database.prepare(`
      SELECT * FROM partner_delegations
      WHERE status IN ('preparing', 'queued', 'running', 'waiting', 'unknown')
      ORDER BY created_at, id
    `).all() as Row[];
    return rows.map((row) => this.#validatedDelegation(row));
  }

  bindDelegationSession(
    delegationId: string,
    expectedRevision: bigint,
    childSessionId: string
  ): PartnerDelegationRecord {
    return this.#write(() => {
      const current = this.getDelegation(delegationId);
      assertDelegationRevision(current, expectedRevision);
      const sessionId = entityId(childSessionId, "Partner delegation child Session ID");
      if (current.childSessionId !== undefined) {
        if (current.childSessionId === sessionId) return current;
        throw delegationChanged(current.id);
      }
      const at = this.#now();
      const result = this.#database.prepare(`
        UPDATE partner_delegations SET revision = ?, child_session_id = ?, updated_at = ?
        WHERE id = ? AND revision = ? AND child_session_id IS NULL
      `).run(nextNumber(current.revision, "Partner delegation revision"), sessionId, at,
        current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw delegationChanged(current.id);
      this.#database.prepare(`
        INSERT INTO partner_session_links(
          session_id, partner_id, role, profile_version, parent_session_id, delegation_id, created_at
        ) VALUES (?, ?, 'delegation', ?, ?, ?, ?)
      `).run(sessionId, current.targetPartnerId, current.targetProfileVersion,
        current.parentSessionId, current.id, at);
      return this.getDelegation(current.id);
    });
  }

  transitionDelegation(input: TransitionPartnerDelegationInput): PartnerDelegationRecord {
    return this.#write(() => {
      const current = this.getDelegation(input.delegationId);
      assertDelegationRevision(current, input.expectedRevision);
      const status = partnerDelegationStatus(input.status);
      const runId = input.runId === undefined ? current.runId : entityId(input.runId, "Partner delegation Run ID");
      const resultSummary = input.resultSummary === undefined
        ? current.resultSummary
        : multilineText(input.resultSummary, "Partner delegation result", MAX_DELEGATION_RESULT);
      const errorText = input.errorText === undefined
        ? (status !== current.status && status !== "failed" && status !== "unknown" ? undefined : current.errorText)
        : textValue(input.errorText, "Partner delegation failure", MAX_ERROR_TEXT, true);
      if (status === current.status && runId === current.runId
        && resultSummary === current.resultSummary && errorText === current.errorText) return current;
      assertDelegationTransition(current, status);
      if ((status === "queued" || status === "running" || status === "waiting" || status === "completed")
        && current.childSessionId === undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "The delegation has no child Session.");
      }
      if ((status === "queued" || status === "running" || status === "waiting" || status === "completed")
        && runId === undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "The delegation has no Run.");
      }
      if (status === "completed" && resultSummary === undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "A completed delegation requires a result summary.");
      }
      if (status !== "completed" && resultSummary !== undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "Only a completed delegation may keep a result summary.");
      }
      if (status === "failed" && errorText === undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "A failed delegation requires an error.");
      }
      if (status !== "failed" && status !== "unknown" && errorText !== undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "Only a failed or unknown delegation may keep an error.");
      }
      const terminal = status === "completed" || status === "failed" || status === "cancelled";
      const at = this.#now();
      const result = this.#database.prepare(`
        UPDATE partner_delegations SET revision = ?, status = ?, run_id = ?, result_summary = ?, error_text = ?,
          updated_at = ?, started_at = ?, completed_at = ? WHERE id = ? AND revision = ?
      `).run(nextNumber(current.revision, "Partner delegation revision"), status, runId ?? null,
        resultSummary ?? null, errorText ?? null, at,
        current.startedAt ?? (status === "running" || status === "waiting" || status === "completed" ? at : null),
        terminal ? current.completedAt ?? at : null, current.id, Number(current.revision));
      if (Number(result.changes) !== 1) throw delegationChanged(current.id);
      return this.getDelegation(current.id);
    });
  }

  #validatedPrivateMessage(row: Row): PartnerPrivateMessageRecord {
    const message = partnerPrivateMessage(row);
    const threadRow = this.#database.prepare("SELECT * FROM partner_private_threads WHERE id = ?")
      .get(message.threadId) as Row | undefined;
    if (threadRow === undefined) throw unavailable("The partner private message thread is missing.");
    const thread = partnerPrivateThread(threadRow);
    assertPrivateMessageThread(message, thread);
    const senderLink = this.getSessionLink(message.senderSessionId);
    const recipientLink = this.getSessionLink(message.recipientSessionId);
    if (senderLink === undefined || recipientLink === undefined
      || senderLink.partnerId !== message.senderPartnerId
      || recipientLink.partnerId !== message.recipientPartnerId
      || senderLink.role === "delegation" || recipientLink.role === "delegation") {
      throw unavailable("The partner private message Session ownership is inconsistent.");
    }
    return message;
  }

  #validatedDelegation(row: Row): PartnerDelegationRecord {
    const delegation = partnerDelegation(row);
    const linkRows = this.#database.prepare(`
      SELECT * FROM partner_session_links WHERE delegation_id = ? ORDER BY session_id
    `).all(delegation.id) as Row[];
    if (delegation.childSessionId === undefined) {
      if (linkRows.length !== 0) throw unavailable("The partner delegation Session ownership is inconsistent.");
      return delegation;
    }
    if (linkRows.length !== 1) throw unavailable("The partner delegation Session ownership is inconsistent.");
    const link = partnerSessionLink(linkRows[0]!);
    if (link.sessionId !== delegation.childSessionId
      || link.partnerId !== delegation.targetPartnerId
      || link.role !== "delegation"
      || link.delegationId !== delegation.id
      || link.parentSessionId !== delegation.parentSessionId
      || link.profileVersion !== delegation.targetProfileVersion) {
      throw unavailable("The partner delegation Session ownership is inconsistent.");
    }
    return delegation;
  }

  #profile(row: Row): PartnerProfileRecord {
    try {
      const lifecycle = lifecycleValue(row["lifecycle"]);
      const initializationState = initializationStateValue(row["initialization_state"]);
      const invitationStage = invitationStageValue(row["invitation_stage"]);
      const rawError = row["initialization_error_code"];
      const initializationError = rawError === null || rawError === undefined
        ? undefined
        : initializationErrorCode(rawError);
      if ((initializationState === "error") !== (initializationError !== undefined)) {
        throw new Error("Partner initialization state and error code disagree.");
      }
      if ((initializationState === "ready") !== (invitationStage === "ready")) {
        throw new Error("Partner initialization state and invitation stage disagree.");
      }
      if ((initializationState === "error") !== (invitationStage === "failed")) {
        throw new Error("Partner initialization failure and invitation stage disagree.");
      }
      const canonicalSessionId = nullableEntityId(row["canonical_session_id"], "Canonical Session ID");
      const pause = lifecycle === "paused" ? this.getPartnerPause(entityId(row['id'], "Partner ID")) : undefined;
      if (lifecycle === "paused" && !pause) throw new Error("A paused Partner has no durable shutdown owner.");
      if (initializationState === "ready" && canonicalSessionId === undefined) {
        throw new Error("A ready partner has no canonical Session.");
      }
      const capabilities = capabilitiesFromRow(row);
      if (capabilities.modelChain.length === 0 && canonicalSessionId !== undefined) {
        throw new Error("A canonical partner has no configured model.");
      }
      return {
        id: entityId(row["id"], "Partner ID"),
        revision: BigInt(safeInteger(row["revision"], "Partner revision")),
        profileVersion: positiveInteger(row["profile_version"], "Partner profile version"),
        ...(row["pinned_at"] === null ? {} : { pinnedAt: positiveInteger(row["pinned_at"], "Partner pin time") }),
        ...(row["hidden_at"] === null ? {} : { hiddenAt: positiveInteger(row["hidden_at"], "Partner hide time") }),
        displayName: displayName(row["display_name"]),
        description: descriptionValue(row["description"]),
        avatar: avatarRecord(JSON.parse(stringValue(row["avatar_json"], "Partner avatar"))),
        identitySource: identityValue(row["identity_source"]),
        ...profilePreferencesFromRow(row),
        templateId: templateId(row["template_id"]),
        lifecycle,
        ...(pause === undefined ? {} : { pauseCleanupPending: pause.phase !== "paused" }),
        initializationState,
        invitationStage,
        ...(initializationError === undefined ? {} : { initializationErrorCode: initializationError }),
        homeTargetId: entityId(row["home_target_id"], "Partner home Target ID"),
        ...(canonicalSessionId === undefined ? {} : { canonicalSessionId }),
        capabilities,
        ...taskModelFromRow(row),
        usesDirectoryDefaults: booleanInteger(row["uses_directory_defaults"], "Partner default inheritance"),
        createdAt: timestamp(row["created_at"], "Partner created time"),
        updatedAt: timestamp(row["updated_at"], "Partner updated time")
      };
    } catch (error) {
      if (error instanceof PartnerStoreError) throw error;
      throw unavailable(error instanceof Error ? error.message : "The partner profile is corrupt.");
    }
  }

  #insertVersion(partnerId: string): void {
    const inserted = this.#database.prepare(`
      INSERT INTO partner_profile_versions(
        partner_id, version, identity_source, gender, allow_scheduler_follow, model_chain_json, task_model_json,
        permission_mode, plan_mode, input_handoff, uses_directory_defaults, created_at
      ) SELECT id, profile_version, identity_source, gender, allow_scheduler_follow, model_chain_json, task_model_json,
        permission_mode, plan_mode, input_handoff, uses_directory_defaults, updated_at
      FROM partners WHERE id = ?
    `).run(partnerId);
    if (Number(inserted.changes) !== 1) throw changed(partnerId);
  }

  #bumpDirectory(at: number): void {
    const row = this.#database.prepare("SELECT revision FROM partner_directory WHERE singleton = 1").get() as Row | undefined;
    if (row === undefined) throw unavailable("The partner directory row is missing.");
    const revision = safeInteger(row["revision"], "Partner directory revision");
    if (revision >= MAX_SAFE_REVISION) throw unavailable("The partner directory revision is exhausted.");
    this.#database.prepare("UPDATE partner_directory SET revision = ?, updated_at = ? WHERE singleton = 1")
      .run(revision + 1, at);
    this.#directoryChanged = true;
  }

  #initialize(): void {
    const marker = this.#database.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partner_schema_version'
    `).get();
    if (marker === undefined) {
      const existing = this.#database.prepare(`
        SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' LIMIT 1
      `).get();
      if (existing !== undefined) throw unavailable("The partner database has an unknown schema. Rebuild the development database explicitly.");
      const at = this.#now();
      this.#database.exec("BEGIN IMMEDIATE");
      try {
        this.#database.exec(PARTNER_SCHEMA);
        this.#database.prepare(`
          INSERT INTO partner_schema_version(singleton, version, baseline_id, initialized_at) VALUES (1, ?, ?, ?)
        `).run(PARTNER_SCHEMA_VERSION, PARTNER_SCHEMA_BASELINE_ID, at);
        this.#database.prepare(`
          INSERT INTO partner_directory(singleton, revision, created_at, updated_at) VALUES (1, 1, ?, ?)
        `).run(at, at);
        this.#database.exec("COMMIT");
      } catch (error) {
        try { this.#database.exec("ROLLBACK"); } catch {}
        throw error;
      }
      return;
    }
    const row = this.#database.prepare("SELECT version, baseline_id FROM partner_schema_version WHERE singleton = 1").get() as Row | undefined;
    if (row === undefined || safeInteger(row["version"], "Partner schema version") !== PARTNER_SCHEMA_VERSION
      || stringValue(row["baseline_id"], "Partner schema baseline") !== PARTNER_SCHEMA_BASELINE_ID) {
      throw unavailable("The partner database is not the current v1 baseline. Rebuild incompatible development data explicitly.");
    }
    const integrity = this.#database.prepare("PRAGMA quick_check").all() as Row[];
    if (integrity.length !== 1 || stringValue(integrity[0]?.["quick_check"], "Partner integrity result") !== "ok") {
      throw unavailable("The partner database failed its integrity check.");
    }
  }

  #write<T>(callback: () => T): T {
    this.#assertOpen();
    if (this.#writeDepth > 0) return callback();
    this.#database.exec("BEGIN IMMEDIATE");
    this.#writeDepth = 1;
    let committed = false;
    try {
      const result = callback();
      this.#database.exec("COMMIT");
      committed = true;
      return result;
    } catch (error) {
      try { this.#database.exec("ROLLBACK"); } catch {}
      if (error instanceof PartnerStoreError) throw error;
      if (error instanceof Error && /partners\.normalized_name/u.test(error.message)) {
        throw new PartnerStoreError("PARTNER_NAME_CONFLICT", "Another active or archived partner uses this name.");
      }
      if (error instanceof Error && /(partners\.canonical_session_id|partner_session_links\.session_id|partner_session_links\.partner_id)/u.test(error.message)) {
        throw new PartnerStoreError("PARTNER_SESSION_CONFLICT", "The canonical Session belongs to another partner.");
      }
      throw error;
    } finally {
      const publish = committed && this.#directoryChanged;
      this.#directoryChanged = false;
      this.#writeDepth = 0;
      if (publish) for (const listener of [...this.#directorySubscribers]) {
        try { listener(); } catch { /* Observers cannot change a committed Partner mutation. */ }
      }
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw unavailable("The partner store is closed.");
  }
}

function partnerSessionLink(row: Row): PartnerSessionLinkRecord {
  const role = partnerSessionRole(row["role"]);
  const parentSessionId = nullableEntityId(row["parent_session_id"], "Partner parent Session ID");
  const delegationId = nullableEntityId(row["delegation_id"], "Partner delegation ID");
  if ((role === "delegation") !== (delegationId !== undefined)
    || (role === "delegation" || role === "topic") !== (parentSessionId !== undefined)
    || (role === "topic") !== (row['topic_root_json'] !== null)
    || (role === "topic") !== (row['topic_operation_id'] !== null)
    || (role === "channel") !== (row['channel_key'] !== null)
    || (role === "channel") !== (row['channel_operation_id'] !== null)
    || (role === "routine") !== (row['routine_key'] !== null)
    || (role === "routine") !== (row['routine_operation_id'] !== null)) {
    throw unavailable("The partner Session link role is inconsistent.");
  }
  return {
    sessionId: entityId(row["session_id"], "Partner Session ID"),
    partnerId: entityId(row["partner_id"], "Partner Session owner ID"),
    role,
    profileVersion: positiveInteger(row["profile_version"], "Partner Session profile version"),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(delegationId === undefined ? {} : { delegationId }),
    ...(role === 'topic' ? { topicRoot: topicRoot(JSON.parse(String(row['topic_root_json']))) } : {}),
    ...(role === 'topic' ? { topicOperationId: entityId(row['topic_operation_id'], 'Topic operation ID') } : {}),
    ...(role === 'channel' ? { channelKey: entityId(row['channel_key'], 'Message lane key'), channelOperationId: entityId(row['channel_operation_id'], 'Message lane operation ID') } : {}),
    ...(role === 'routine' ? { routineKey: entityId(row['routine_key'], 'Routine task key'), routineOperationId: entityId(row['routine_operation_id'], 'Routine operation ID') } : {}),
    createdAt: timestamp(row["created_at"], "Partner Session link created time")
  };
}

function partnerSessionRole(value: unknown): PartnerSessionRole {
  if (value === "canonical" || value === "history" || value === "delegation" || value === "group" || value === "topic" || value === "channel" || value === "routine") return value;
  throw unavailable("The partner Session role is invalid.");
}

function topicRoot(value: unknown): NonNullable<PartnerSessionLinkRecord['topicRoot']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable('The topic root is invalid.');
  const row = value as Record<string, unknown>;
  return { sessionId: entityId(row['sessionId'], 'Topic root Session ID'), generation: positiveInteger(row['generation'], 'Topic root generation'),
    eventId: entityId(row['eventId'], 'Topic root Event ID'), messageId: entityId(row['messageId'], 'Topic root message ID') };
}

function partnerReadState(row: Row): PartnerReadStateRecord {
  return {
    partnerId: entityId(row["partner_id"], "Partner read-state owner ID"),
    throughCursor: BigInt(safeInteger(row["through_cursor"], "Partner read cursor")),
    updatedAt: timestamp(row["updated_at"], "Partner read-state updated time")
  };
}

function partnerPrivateThread(row: Row): PartnerPrivateThreadRecord {
  const status = partnerPrivateThreadStatus(row["status"]);
  const closeReason = nullablePrivateThreadCloseReason(row["close_reason"]);
  const blockedUntil = nullableTimestamp(row["blocked_until"], "Partner private thread blocked time");
  const closedAt = nullableTimestamp(row["closed_at"], "Partner private thread closed time");
  if ((status === "active") !== (closeReason === undefined) || (status === "active") !== (closedAt === undefined)) {
    throw unavailable("The partner private thread state is inconsistent.");
  }
  return {
    id: entityId(row["id"], "Partner private thread ID"),
    firstPartnerId: entityId(row["first_partner_id"], "Partner private thread first participant ID"),
    secondPartnerId: entityId(row["second_partner_id"], "Partner private thread second participant ID"),
    status,
    ...(closeReason === undefined ? {} : { closeReason }),
    messageCount: safeInteger(row["message_count"], "Partner private thread message count"),
    maxMessages: positiveInteger(row["max_messages"], "Partner private thread message limit"),
    expiresAt: timestamp(row["expires_at"], "Partner private thread expiry time"),
    ...(blockedUntil === undefined ? {} : { blockedUntil }),
    createdAt: timestamp(row["created_at"], "Partner private thread created time"),
    updatedAt: timestamp(row["updated_at"], "Partner private thread updated time"),
    ...(closedAt === undefined ? {} : { closedAt })
  };
}

function partnerPrivateThreadStatus(value: unknown): PartnerPrivateThreadRecord["status"] {
  if (value === "active" || value === "closed") return value;
  throw unavailable("The partner private thread status is invalid.");
}

function nullablePrivateThreadCloseReason(value: unknown): PartnerPrivateThreadCloseReason | undefined {
  if (value === null || value === undefined) return undefined;
  if (value === "message_limit" || value === "idle_timeout") return value;
  throw unavailable("The partner private thread close reason is invalid.");
}

function partnerPrivateMessage(row: Row): PartnerPrivateMessageRecord {
  const deliveryStatus = partnerPrivateMessageDeliveryStatus(row["delivery_status"]);
  const runId = nullableEntityId(row["run_id"], "Partner private message Run ID");
  const errorText = nullableStoredText(row["error_text"], "Partner private message failure", MAX_ERROR_TEXT);
  const deliveredAt = nullableTimestamp(row["delivered_at"], "Partner private message delivered time");
  if ((deliveryStatus === "delivered") !== (deliveredAt !== undefined)
    || ((deliveryStatus === "failed") !== (errorText !== undefined))
    || (deliveryStatus === "pending" && runId !== undefined)) {
    throw unavailable("The partner private message delivery state is inconsistent.");
  }
  return {
    id: entityId(row["id"], "Partner private message ID"),
    threadId: entityId(row["thread_id"], "Partner private message thread ID"),
    sequence: positiveInteger(row["sequence"], "Partner private message sequence"),
    senderPartnerId: entityId(row["sender_partner_id"], "Partner private message sender ID"),
    recipientPartnerId: entityId(row["recipient_partner_id"], "Partner private message recipient ID"),
    senderSessionId: entityId(row["sender_session_id"], "Partner private message sender Session ID"),
    recipientSessionId: entityId(row["recipient_session_id"], "Partner private message recipient Session ID"),
    content: multilineText(row["content"], "Partner private message", MAX_PRIVATE_MESSAGE),
    deliveryStatus,
    operationId: entityId(row["operation_id"], "Partner private message Operation ID"),
    ...(runId === undefined ? {} : { runId }),
    ...(errorText === undefined ? {} : { errorText }),
    createdAt: timestamp(row["created_at"], "Partner private message created time"),
    ...(deliveredAt === undefined ? {} : { deliveredAt })
  };
}

function partnerPrivateMessageDeliveryStatus(value: unknown): PartnerPrivateMessageDeliveryStatus {
  if (value === "pending" || value === "delivered" || value === "failed") return value;
  throw unavailable("The partner private message delivery status is invalid.");
}

function partnerPrivateThreadReadState(row: Row): PartnerPrivateThreadReadStateRecord {
  return {
    threadId: entityId(row["thread_id"], "Partner private read thread ID"),
    partnerId: entityId(row["partner_id"], "Partner private read owner ID"),
    throughSequence: safeInteger(row["through_sequence"], "Partner private read sequence"),
    updatedAt: timestamp(row["updated_at"], "Partner private read updated time")
  };
}

function partnerDelegation(row: Row): PartnerDelegationRecord {
  const childSessionId = nullableEntityId(row["child_session_id"], "Partner delegation child Session ID");
  const runId = nullableEntityId(row["run_id"], "Partner delegation Run ID");
  const resultSummary = nullableStoredMultilineText(
    row["result_summary"], "Partner delegation result", MAX_DELEGATION_RESULT
  );
  const errorText = nullableStoredText(row["error_text"], "Partner delegation failure", MAX_ERROR_TEXT);
  const startedAt = nullableTimestamp(row["started_at"], "Partner delegation started time");
  const completedAt = nullableTimestamp(row["completed_at"], "Partner delegation completed time");
  const status = partnerDelegationStatus(row["status"]);
  const dispatched = status === "queued" || status === "running" || status === "waiting" || status === "completed";
  const terminal = status === "completed" || status === "failed" || status === "cancelled";
  if ((dispatched && (childSessionId === undefined || runId === undefined))
    || (terminal !== (completedAt !== undefined))
    || ((status === "running" || status === "waiting" || status === "completed") && startedAt === undefined)
    || ((status === "completed") !== (resultSummary !== undefined))
    || (status === "failed" && errorText === undefined)
    || (status !== "failed" && status !== "unknown" && errorText !== undefined)) {
    throw unavailable("The partner delegation state is inconsistent.");
  }
  return {
    id: entityId(row["id"], "Partner delegation ID"),
    revision: BigInt(positiveInteger(row["revision"], "Partner delegation revision")),
    requesterPartnerId: entityId(row["requester_partner_id"], "Partner delegation requester ID"),
    targetPartnerId: entityId(row["target_partner_id"], "Partner delegation target ID"),
    parentSessionId: entityId(row["parent_session_id"], "Partner delegation parent Session ID"),
    targetProfileVersion: positiveInteger(row["target_profile_version"], "Partner delegation profile version"),
    title: textValue(row["title"], "Partner delegation title", MAX_DELEGATION_TITLE, true),
    objective: multilineText(row["objective"], "Partner delegation objective", MAX_DELEGATION_OBJECTIVE),
    status,
    ...(childSessionId === undefined ? {} : { childSessionId }),
    ...(runId === undefined ? {} : { runId }),
    createOperationId: entityId(row["create_operation_id"], "Partner delegation create Operation ID"),
    enqueueOperationId: entityId(row["enqueue_operation_id"], "Partner delegation enqueue Operation ID"),
    ...(resultSummary === undefined ? {} : { resultSummary }),
    ...(errorText === undefined ? {} : { errorText }),
    createdAt: timestamp(row["created_at"], "Partner delegation created time"),
    updatedAt: timestamp(row["updated_at"], "Partner delegation updated time"),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(completedAt === undefined ? {} : { completedAt })
  };
}

function partnerDelegationStatus(value: unknown): PartnerDelegationStatus {
  if (value === "preparing" || value === "queued" || value === "running" || value === "waiting"
    || value === "completed" || value === "failed" || value === "cancelled" || value === "unknown") return value;
  throw unavailable("The partner delegation status is invalid.");
}

function assertDelegationRevision(delegation: PartnerDelegationRecord, expected: bigint): void {
  if (expected < 1n || expected > BigInt(MAX_SAFE_REVISION) || delegation.revision !== expected) {
    throw delegationChanged(delegation.id);
  }
}

function assertDelegationTransition(
  current: PartnerDelegationRecord,
  status: PartnerDelegationStatus
): void {
  if (status === current.status) return;
  const allowed: Record<PartnerDelegationStatus, readonly PartnerDelegationStatus[]> = {
    preparing: ["queued", "failed", "cancelled", "unknown"],
    queued: ["running", "waiting", "completed", "failed", "cancelled", "unknown"],
    running: ["waiting", "completed", "failed", "cancelled", "unknown"],
    waiting: ["running", "completed", "failed", "cancelled", "unknown"],
    unknown: ["queued", "running", "waiting", "completed", "failed", "cancelled"],
    completed: [],
    failed: [],
    cancelled: []
  };
  if (!allowed[current.status].includes(status)) {
    throw new PartnerStoreError("PARTNER_INVALID", "The partner delegation status transition is invalid.");
  }
}

function delegationChanged(delegationId: string): PartnerStoreError {
  return new PartnerStoreError(
    "PARTNER_DELEGATION_CHANGED",
    `Partner delegation ${delegationId} changed; read it again and retry.`
  );
}

function assertThreadParticipant(thread: PartnerPrivateThreadRecord, partnerId: string): void {
  if (thread.firstPartnerId !== partnerId && thread.secondPartnerId !== partnerId) {
    throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner private thread was not found.");
  }
}

function assertPrivateMessageThread(
  message: PartnerPrivateMessageRecord,
  thread: PartnerPrivateThreadRecord
): void {
  const forward = message.senderPartnerId === thread.firstPartnerId
    && message.recipientPartnerId === thread.secondPartnerId;
  const reverse = message.senderPartnerId === thread.secondPartnerId
    && message.recipientPartnerId === thread.firstPartnerId;
  if (message.threadId !== thread.id || (!forward && !reverse)) {
    throw unavailable("The partner private message participants are inconsistent with its thread.");
  }
}

function partnerPair(left: string, right: string): readonly [string, string] {
  return left < right ? [left, right] : [right, left];
}

function stablePartnerOperationId(prefix: string, ...parts: readonly string[]): string {
  return `${prefix}:${createHash("sha256").update(parts.join("\0"), "utf8").digest("hex")}`;
}

function creationRequestId(value: unknown): string {
  if (typeof value !== "string" || !CREATION_REQUEST_ID.test(value)) {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner creation request ID must contain 16–80 letters, digits, underscores or hyphens.");
  }
  return value;
}

type NormalizedPartnerDraft = Omit<PartnerDraft, "avatar" | "description"> & Required<Pick<PartnerDraft, "gender" | "allowSchedulerFollow">> & { readonly description: string; readonly avatar: PartnerAvatarRecord; readonly taskModelOverride?: PartnerModelRouteRecord };

function creationFingerprint(input: CreatePartnerInput, draft: NormalizedPartnerDraft): string {
  const revision = revisionNumber(input.expectedDirectoryRevision, "Partner directory revision");
  return createHash("sha256").update(JSON.stringify({
    expectedDirectoryRevision: revision,
    id: input.id === undefined ? null : entityId(input.id, "Partner ID"),
    homeTargetId: input.homeTargetId === undefined ? null : entityId(input.homeTargetId, "Partner home Target ID"),
    displayName: draft.displayName,
    description: draft.description,
    avatar: draft.avatar,
    identitySource: draft.identitySource,
    gender: draft.gender,
    allowSchedulerFollow: draft.allowSchedulerFollow,
    templateId: draft.templateId,
    usesDirectoryDefaults: draft.usesDirectoryDefaults,
    capabilities: draft.usesDirectoryDefaults ? null : {
      modelChain: modelChainJson(draft.capabilities.modelChain),
      permissionMode: draft.capabilities.permissionMode,
      planMode: draft.capabilities.planMode,
      inputHandoff: draft.capabilities.inputHandoff !== false
    }
  })).digest("hex");
}

function profilePreferencesFromRow(row: Row) {
  const gender = row["gender"];
  if (gender !== "neutral" && gender !== "female" && gender !== "male") throw unavailable("Invalid Partner gender.");
  return { gender, allowSchedulerFollow: booleanInteger(row["allow_scheduler_follow"], "Partner scheduler follow") } as const;
}

function partnerDraft(input: Omit<PartnerDraft, "avatar"> & { readonly avatar: PartnerAvatarRecord; readonly taskModelOverride?: PartnerModelRouteRecord }, allowUnconfiguredModel = false): NormalizedPartnerDraft {
  if (typeof input.usesDirectoryDefaults !== "boolean") {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner default inheritance must be boolean.");
  }
  if (input.gender !== undefined && input.gender !== "neutral" && input.gender !== "female" && input.gender !== "male") {
    throw new PartnerStoreError("PARTNER_INVALID", "Invalid Partner gender.");
  }
  if (input.allowSchedulerFollow !== undefined && typeof input.allowSchedulerFollow !== "boolean") {
    throw new PartnerStoreError("PARTNER_INVALID", "The scheduler follow preference must be boolean.");
  }
  return {
    displayName: displayName(input.displayName),
    description: descriptionValue(input.description ?? ""),
    gender: input.gender ?? "neutral",
    allowSchedulerFollow: input.allowSchedulerFollow ?? false,
    avatar: avatarRecord(input.avatar),
    identitySource: identityValue(input.identitySource),
    templateId: templateId(input.templateId),
    capabilities: capabilitiesValue(input.capabilities, allowUnconfiguredModel),
    usesDirectoryDefaults: input.usesDirectoryDefaults,
    ...(input.taskModelOverride === undefined ? {} : { taskModelOverride: modelRoute(input.taskModelOverride) })
  };
}

function capabilitiesValue(value: PartnerCapabilitiesRecord, allowUnconfiguredModel = false): PartnerCapabilitiesRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner capabilities are required.");
  }
  const permissionMode = value.permissionMode;
  if (permissionMode !== "ask" && permissionMode !== "auto" && permissionMode !== "acceptEdits" && permissionMode !== "bypassPermissions") {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner permission mode is invalid.");
  }
  if (typeof value.planMode !== "boolean") {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner Plan mode must be boolean.");
  }
  if (value.inputHandoff !== undefined && typeof value.inputHandoff !== "boolean") {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner input handoff must be boolean.");
  }
  if (!Array.isArray(value.modelChain) || value.modelChain.length < (allowUnconfiguredModel ? 0 : 1) || value.modelChain.length > MAX_MODEL_ROUTES) {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner model chain must contain one to five routes.");
  }
  const routes = value.modelChain.map(modelRoute);
  const identities = new Set<string>();
  for (const route of routes) {
    const identity = `${route.backendId}\0${route.providerId}\0${route.modelId}`;
    if (identities.has(identity)) throw new PartnerStoreError("PARTNER_INVALID", "Partner model routes must be unique.");
    identities.add(identity);
  }
  return { modelChain: routes, permissionMode, planMode: value.planMode, inputHandoff: value.inputHandoff !== false };
}

function modelRoute(value: PartnerModelRouteRecord): PartnerModelRouteRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner model route is invalid.");
  }
  const backendId = entityId(value.backendId, "Partner route Backend ID");
  const providerId = entityId(value.providerId, "Partner route Provider ID");
  const modelId = routeText(value.modelId, "Partner route model ID");
  const rawEffort = value.effort?.trim();
  const effort = rawEffort === undefined || rawEffort === ""
    ? undefined
    : routeText(rawEffort, "Partner route effort", 64);
  if (typeof value.fastMode !== "boolean" && value.fastMode !== "ultrafast") {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner route Fast mode must be boolean.");
  }
  return { backendId, providerId, modelId, ...(effort === undefined ? {} : { effort }), fastMode: value.fastMode,
    ...(value.taskModelGroupId === undefined ? {} : { taskModelGroupId: routeText(value.taskModelGroupId, "Partner route model group", 96) }) };
}

function capabilitiesFromRow(row: Row): PartnerCapabilitiesRecord {
  return capabilitiesFromColumns(row, "");
}

function nullableCapabilitiesFromRow(row: Row, prefix: string): PartnerCapabilitiesRecord | undefined {
  const rawModelChain = row[`${prefix}model_chain_json`];
  const rawPermission = row[`${prefix}permission_mode`];
  const rawPlan = row[`${prefix}plan_mode`];
  const rawInputHandoff = row[`${prefix}input_handoff`];
  if (rawModelChain === null && rawPermission === null && rawPlan === null && rawInputHandoff === null) return undefined;
  if (rawModelChain === null || rawPermission === null || rawPlan === null || rawInputHandoff === null) {
    throw unavailable("Partner directory defaults are incomplete.");
  }
  return capabilitiesFromColumns(row, prefix);
}

function capabilitiesFromColumns(row: Row, prefix: string): PartnerCapabilitiesRecord {
  const raw = stringValue(row[`${prefix}model_chain_json`], "Partner model chain");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Partner model chain JSON is invalid."); }
  if (!Array.isArray(parsed)) throw new Error("Partner model chain must be an array.");
  const routes = parsed.map((value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Partner model route is invalid.");
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter(key => key !== "taskModelGroupId").sort().join(",");
    if (keys !== "backendId,fastMode,modelId,providerId" && keys !== "backendId,effort,fastMode,modelId,providerId") {
      throw new Error("Partner model route has unknown fields.");
    }
    return modelRoute({
      backendId: stringValue(record["backendId"], "Partner route Backend ID"),
      providerId: stringValue(record["providerId"], "Partner route Provider ID"),
      modelId: stringValue(record["modelId"], "Partner route model ID"),
      ...(record["taskModelGroupId"] === undefined ? {} : { taskModelGroupId: stringValue(record["taskModelGroupId"], "Partner route model group") }),
      ...(record["effort"] === undefined ? {} : { effort: stringValue(record["effort"], "Partner route effort") }),
      fastMode: record["fastMode"] === "ultrafast" ? "ultrafast" : booleanInteger(record["fastMode"], "Partner route Fast mode")
    });
  });
  const permissionMode = stringValue(row[`${prefix}permission_mode`], "Partner permission mode");
  return capabilitiesValue({
    modelChain: routes,
    permissionMode: permissionMode as PartnerCapabilitiesRecord["permissionMode"],
    planMode: booleanInteger(row[`${prefix}plan_mode`], "Partner Plan mode"),
    inputHandoff: booleanInteger(row[`${prefix}input_handoff`], "Partner input handoff")
  }, prefix === "" || prefix === "default_");
}

function modelChainJson(routes: readonly PartnerModelRouteRecord[]): string {
  return JSON.stringify(routes.map((route) => ({
    ...(route.taskModelGroupId === undefined ? {} : { taskModelGroupId: route.taskModelGroupId }),
    backendId: route.backendId,
    providerId: route.providerId,
    modelId: route.modelId,
    ...(route.effort === undefined ? {} : { effort: route.effort }),
    fastMode: route.fastMode
  })));
}

function taskModelJson(route: PartnerModelRouteRecord | undefined): string | null {
  return route === undefined ? null : JSON.stringify(modelRoute(route));
}

function taskModelFromRow(row: Row): { readonly taskModelOverride?: PartnerModelRouteRecord } {
  if (row["task_model_json"] === null) return {};
  const raw = stringValue(row["task_model_json"], "Partner task model");
  const route = modelRoute(JSON.parse(raw));
  if (taskModelJson(route) !== raw) throw unavailable("The Partner task model is not the current shape.");
  return { taskModelOverride: route };
}

function sameProfileContent(current: PartnerProfileRecord, next: NormalizedPartnerDraft): boolean {
  return current.displayName === next.displayName
    && current.description === next.description
    && JSON.stringify(current.avatar) === JSON.stringify(next.avatar)
    && current.identitySource === next.identitySource
    && current.gender === next.gender && current.allowSchedulerFollow === next.allowSchedulerFollow
    && current.templateId === next.templateId
    && current.usesDirectoryDefaults === next.usesDirectoryDefaults
    && taskModelJson(current.taskModelOverride) === taskModelJson(next.taskModelOverride)
    && current.capabilities.permissionMode === next.capabilities.permissionMode
    && current.capabilities.planMode === next.capabilities.planMode
    && current.capabilities.inputHandoff === next.capabilities.inputHandoff
    && modelChainJson(current.capabilities.modelChain) === modelChainJson(next.capabilities.modelChain);
}

function sameCapabilities(current: PartnerCapabilitiesRecord, next: PartnerCapabilitiesRecord): boolean {
  return current.permissionMode === next.permissionMode
    && current.planMode === next.planMode
    && current.inputHandoff === next.inputHandoff
    && modelChainJson(current.modelChain) === modelChainJson(next.modelChain);
}

function assertMutable(profile: PartnerProfileRecord): void {
  if (profile.lifecycle === "deleted") throw new PartnerStoreError("PARTNER_INVALID", "The partner profile is deleted.");
}

function assertRevision(profile: PartnerProfileRecord, expected: bigint): void {
  if (expected < 1n || expected > BigInt(MAX_SAFE_REVISION) || profile.revision !== expected) throw changed(profile.id);
}

function changed(partnerId: string): PartnerStoreError {
  return new PartnerStoreError("PARTNER_CHANGED", `Partner ${partnerId} changed; read it again and retry.`);
}

function nextNumber(revision: bigint, label: string): number {
  if (revision < 1n || revision >= BigInt(MAX_SAFE_REVISION)) throw unavailable(`${label} is exhausted.`);
  return Number(revision + 1n);
}

function nextSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value >= MAX_SAFE_REVISION) throw unavailable(`${label} is exhausted.`);
  return value + 1;
}

function displayName(value: unknown): string {
  const result = textValue(value, "Partner display name", MAX_DISPLAY_NAME, true);
  if (result.normalize("NFKC").trim() === "") throw new PartnerStoreError("PARTNER_INVALID", "Partner display name is required.");
  return result;
}

export function normalizedPartnerName(value: string): string {
  return displayName(value).normalize("NFKC").toLocaleLowerCase("en-US");
}

function avatarId(value: unknown): string {
  const result = stringValue(value, "Partner avatar");
  if (!AVATAR_ID.test(result)) throw new PartnerStoreError("PARTNER_INVALID", "Partner avatar preset is invalid.");
  return result;
}

function avatarRecord(value: unknown): PartnerAvatarRecord {
  return typeof value === "string" ? avatarId(value) : partnerAvatarImage(value);
}

function avatarInput(value: PartnerAvatarInput): PartnerAvatarRecord {
  if (typeof value === "string") return avatarId(value);
  if (!value || typeof value !== "object" || Object.keys(value).join(",") !== "base64") {
    throw new PartnerStoreError("PARTNER_INVALID", "A Partner avatar preset or image is required.");
  }
  return decodePartnerAvatar(value.base64).image;
}

function templateId(value: unknown): string {
  const result = stringValue(value, "Partner template");
  if (!TEMPLATE_ID.test(result)) throw new PartnerStoreError("PARTNER_INVALID", "Partner template is invalid.");
  return result;
}

function lifecycleValue(value: unknown): PartnerLifecycle {
  if (value === "active" || value === "paused" || value === "archived" || value === "deleted") return value;
  throw new PartnerStoreError("PARTNER_INVALID", "Partner lifecycle is invalid.");
}

function initializationStateValue(value: unknown): PartnerInitializationState {
  if (value === "pending" || value === "ready" || value === "error") return value;
  throw new Error("Partner initialization state is invalid.");
}

function invitationStageValue(value: unknown): PartnerInvitationStage {
  if (value === "home" || value === "avatar" || value === "session"
    || value === "ready" || value === "failed") return value;
  throw new Error("Partner invitation stage is invalid.");
}

function initializationErrorCode(value: unknown): PartnerInitializationErrorCode {
  if (value === "home_unavailable" || value === "avatar_unavailable" || value === "model_unavailable"
    || value === "session_unavailable" || value === "state_changed") return value;
  throw new PartnerStoreError("PARTNER_INVALID", "Partner initialization error code is invalid.");
}

function entityId(value: unknown, label: string): string {
  const result = stringValue(value, label);
  if (!ENTITY_ID.test(result)) throw new PartnerStoreError("PARTNER_INVALID", `${label} is invalid.`);
  return result;
}

function nullableEntityId(value: unknown, label: string): string | undefined {
  return value === null || value === undefined ? undefined : entityId(value, label);
}

function routeText(value: unknown, label: string, maximum = 128, allowEmpty = false): string {
  return textValue(value, label, maximum, !allowEmpty);
}

function descriptionValue(value: unknown): string {
  if (typeof value !== "string") throw new PartnerStoreError("PARTNER_INVALID", "Partner introduction must be text.");
  const result = value.replace(/\r\n?/gu, "\n").trim();
  if (result.length > 12_000 || FORBIDDEN_MULTILINE_TEXT.test(result) || redactSecrets(result) !== result) {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner introduction is invalid or exceeds its limit.");
  }
  return result;
}

function identityValue(value: unknown): string {
  if (typeof value !== "string") {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner identity source must be text.");
  }
  const result = value.replace(/\r\n?/gu, "\n").trim();
  if (result === "" || result.length > MAX_IDENTITY_SOURCE || FORBIDDEN_MULTILINE_TEXT.test(result)) {
    throw new PartnerStoreError("PARTNER_INVALID", "Partner identity source is invalid or exceeds its limit.");
  }
  return result;
}

function multilineText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string") throw new PartnerStoreError("PARTNER_INVALID", `${label} must be text.`);
  const result = value.replace(/\r\n?/gu, "\n").trim();
  if (result === "" || result.length > maximum || FORBIDDEN_MULTILINE_TEXT.test(result)) {
    throw new PartnerStoreError("PARTNER_INVALID", `${label} is invalid or exceeds its limit.`);
  }
  return result;
}

function textValue(value: unknown, label: string, maximum: number, required: boolean): string {
  if (typeof value !== "string") throw new PartnerStoreError("PARTNER_INVALID", `${label} must be text.`);
  const result = value.trim();
  if (required && result === "") throw new PartnerStoreError("PARTNER_INVALID", `${label} is required.`);
  if (result.length > maximum || FORBIDDEN_INLINE_TEXT.test(result)) {
    throw new PartnerStoreError("PARTNER_INVALID", `${label} is invalid or exceeds its limit.`);
  }
  return result;
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be text.`);
  return value;
}

function safeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a safe integer.`);
  return value;
}

function safeNonNegativeInteger(value: unknown, label: string): number {
  try {
    return safeInteger(value, label);
  } catch {
    throw new PartnerStoreError("PARTNER_INVALID", `${label} must be a non-negative safe integer.`);
  }
}

function revisionNumber(value: bigint, label: string, allowZero = false): number {
  const minimum = allowZero ? 0n : 1n;
  if (typeof value !== "bigint" || value < minimum || value > BigInt(MAX_SAFE_REVISION)) {
    throw new PartnerStoreError("PARTNER_INVALID", `${label} is invalid.`);
  }
  return Number(value);
}

function positiveInteger(value: unknown, label: string): number {
  const result = safeInteger(value, label);
  if (result < 1) throw new Error(`${label} must be positive.`);
  return result;
}

function timestamp(value: unknown, label: string): number {
  return safeInteger(value, label);
}

function nullableTimestamp(value: unknown, label: string): number | undefined {
  return value === null || value === undefined ? undefined : timestamp(value, label);
}

function nullableStoredText(value: unknown, label: string, maximum: number): string | undefined {
  return value === null || value === undefined ? undefined : textValue(value, label, maximum, true);
}

function nullableStoredMultilineText(value: unknown, label: string, maximum: number): string | undefined {
  return value === null || value === undefined ? undefined : multilineText(value, label, maximum);
}

function booleanInteger(value: unknown, label: string): boolean {
  if (value === 0) return false;
  if (value === 1) return true;
  if (value === false || value === true) return value;
  throw new Error(`${label} must be boolean.`);
}

function unavailable(message: string): PartnerStoreError {
  return new PartnerStoreError("PARTNER_STORE_UNAVAILABLE", message);
}
