import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { ActiveWriterError } from "./errors.js";

export const SCHEMA_VERSION = 1;

// SQLite stores several current-v1 domain values as canonical JSON. Those
// shapes are as much a part of the non-migrating first-release baseline as the
// DDL: changing one must reject an existing development database for rebuild.
const DURABLE_JSON_SHAPE_BASELINE = [
  "model-speed:boolean|ultrafast;native-hosted:lineage+derivation;hosted-settings:idle-release-v1",
  "provisional-session:exact-owner+configuration+target-revision-v1",
  "side-chat-history:bounded-native-prefix-identities+source-generation+cursor-v1",
  "provider-group-rebalance:original-send-queue+native-handoff-generation+confirmed-restore-v1",
  "provider-group-held-error:original-run+queue+attempt+native-proof+quota-wake+handoff-v1",
  "device-authorization:invitation/request/digests/approval/claim-v1",
  "interaction-question-request:single/multiple.allowOther=required",
  "interaction-question-decision:text|single(choice|other)|multiple(choiceIds+optionalOtherText)|boolean",
  "resource-usage-event:exact-v1",
  "device-content-event:owner-routing-null+exact-default/manual/effective-projection-v1",
  "extension-catalog-change-event:owner-routing-null+content-free-v1",
  "session-attention:owner-manual-unread-subject-v1",
  "extension-oauth-change-event:owner-routing-null+content-free-v1",
  "schedule-history-change-event:owner-routing-null+content-free-v1",
  "schedule-pre-run-hook:explicit-check-success+diagnosis-category+source-session+plugin-name-v1",
  "package-removal:retired-generation-fingerprint-v1",
  "schedule-script-dispatch:request-digest+target+silent+quiet-archive-v1",
  "project-automation-approval:target+config-hash+approved-at-v1",
  "schedule-script-capabilities:local-usage-read-v1",
  "schedule-script-capabilities:github-read-v1",
  "schedule-script-capabilities:feishu-read-v1",
  "schedule-delivery:recipient-session+owner-turn+card-operations-and-receipts-v1",
  "schedule-script-github:sealed-change-journal-v1",
  "native-derivation-remote-worktree-plan:exact-v1",
  "native-derivation-worktree:optional-remote-owner-exact-v1",
  "task-tag-catalog-event:exact-v1",
  "partner-learning-turn-and-receipts:exact-v1",
  "task-sharing-host:share/member/credential-digest/input-author/operation-receipt-v1"
].join("\n");

const SCHEMA_MARKER_SCHEMA = `
CREATE TABLE schema_version (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL CHECK (version >= 1),
        baseline_id TEXT NOT NULL CHECK (
          length(baseline_id) = 64 AND baseline_id NOT GLOB '*[^0-9a-f]*'
        ),
        initialized_at INTEGER NOT NULL
      ) STRICT;
`;

const schemaBeforeComposerDrafts = `
CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
        mime_type TEXT NOT NULL,
        file_name TEXT,
        storage_key TEXT NOT NULL,
        session_id TEXT REFERENCES product_sessions(id) ON DELETE SET NULL,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        metadata_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        deleted_at INTEGER,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE attempts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
        generation INTEGER NOT NULL CHECK (generation >= 0),
        backend_instance_generation INTEGER CHECK (
          backend_instance_generation IS NULL OR backend_instance_generation >= 0
        ),
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        error_json TEXT,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(run_id, ordinal)
      ) STRICT;

CREATE TABLE backend_instance_generations (
        backend_id TEXT PRIMARY KEY,
        adapter_kind TEXT NOT NULL CHECK (
          length(trim(adapter_kind)) BETWEEN 1 AND 256
          AND adapter_kind = trim(adapter_kind)
        ),
        high_water_generation INTEGER NOT NULL CHECK (
          high_water_generation BETWEEN 0 AND 9007199254740991
        ),
        current_generation INTEGER CHECK (
          current_generation IS NULL OR (
            current_generation BETWEEN 0 AND high_water_generation
          )
        ),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(backend_id, adapter_kind, current_generation)
      ) STRICT;

CREATE TABLE artifact_sources (
        artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        authority_hash TEXT NOT NULL CHECK (
          authority_hash GLOB 'sha256:*' AND length(authority_hash) = 71
        ),
        workspace_root TEXT NOT NULL CHECK (
          length(workspace_root) BETWEEN 1 AND 32768
          AND instr(workspace_root, char(0)) = 0
        ),
        relative_path TEXT NOT NULL CHECK (
          length(relative_path) BETWEEN 1 AND 32768
          AND instr(relative_path, char(0)) = 0
          AND substr(relative_path, 1, 1) <> '/'
          AND instr(relative_path, char(92)) = 0
        ),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE backends (
        id TEXT PRIMARY KEY,
        adapter_kind TEXT NOT NULL,
        instance_generation INTEGER NOT NULL CHECK (instance_generation >= 0),
        display_name TEXT NOT NULL,
        version TEXT NOT NULL,
        health TEXT NOT NULL CHECK (health IN ('healthy', 'degraded', 'unavailable')),
        installation_state TEXT NOT NULL CHECK (installation_state IN ('not_installed', 'installing', 'installed', 'update_available', 'error')),
        authentication_state TEXT NOT NULL CHECK (authentication_state IN ('not_required', 'signed_out', 'pending', 'authenticated', 'expired', 'refreshing', 'error')),
        error_json TEXT,
        capabilities_json TEXT NOT NULL,
        providers_json TEXT NOT NULL,
        provider_runtime_support_json TEXT,
        models_json TEXT NOT NULL,
        tools_json TEXT NOT NULL,
        diagnostics_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        FOREIGN KEY(id, adapter_kind, instance_generation)
          REFERENCES backend_instance_generations(backend_id, adapter_kind, current_generation)
          DEFERRABLE INITIALLY DEFERRED
      ) STRICT;

CREATE TRIGGER backend_instance_adapter_kind_immutable
BEFORE UPDATE OF adapter_kind ON backend_instance_generations
WHEN NEW.adapter_kind <> OLD.adapter_kind
BEGIN
  SELECT RAISE(ABORT, 'Backend Adapter kind is immutable');
END;

CREATE TRIGGER backend_instance_high_water_monotonic
BEFORE UPDATE OF high_water_generation ON backend_instance_generations
WHEN NEW.high_water_generation < OLD.high_water_generation
BEGIN
  SELECT RAISE(ABORT, 'Backend generation high-water mark cannot move backwards');
END;

CREATE TRIGGER backend_instance_current_generation_monotonic
BEFORE UPDATE OF current_generation ON backend_instance_generations
WHEN OLD.current_generation IS NOT NULL
  AND (NEW.current_generation IS NULL OR NEW.current_generation < OLD.current_generation)
BEGIN
  SELECT RAISE(ABORT, 'Backend current generation cannot move backwards');
END;

CREATE TABLE connections (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE RESTRICT,
        name TEXT NOT NULL,
        auth_key_digest TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
        paired_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE device_control_relations (
        controller_device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        target_device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        outbound_enabled INTEGER NOT NULL CHECK (outbound_enabled IN (0, 1)),
        inbound_allowed INTEGER NOT NULL CHECK (inbound_allowed IN (0, 1)),
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(controller_device_id, target_device_id),
        CHECK (controller_device_id <> target_device_id)
      ) STRICT;

CREATE TABLE devices (
        id TEXT PRIMARY KEY,
        default_name TEXT NOT NULL,
        manual_name TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('unspecified', 'web', 'desktop', 'service', 'mobile')),
        platform TEXT NOT NULL,
        app_version TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
        remote_control_enabled INTEGER NOT NULL CHECK (remote_control_enabled IN (0, 1)),
        paired_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE mobile_push_registrations (
        id TEXT PRIMARY KEY CHECK (
          length(trim(id)) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
        ),
        connection_id TEXT NOT NULL UNIQUE REFERENCES connections(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL UNIQUE REFERENCES devices(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        environment TEXT NOT NULL,
        locale TEXT NOT NULL CHECK (locale IN ('en', 'zh-CN', 'zh-TW', 'ja', 'ko')),
        token_digest TEXT NOT NULL CHECK (
          token_digest GLOB 'sha256:*' AND length(token_digest) = 71
        ),
        token_nonce TEXT NOT NULL CHECK (length(token_nonce) BETWEEN 16 AND 64),
        token_ciphertext TEXT NOT NULL CHECK (length(token_ciphertext) BETWEEN 4 AND 2048),
        token_tag TEXT NOT NULL CHECK (length(token_tag) BETWEEN 16 AND 64),
        revocation_secret_digest TEXT NOT NULL UNIQUE CHECK (
          revocation_secret_digest GLOB 'sha256:*' AND length(revocation_secret_digest) = 71
        ),
        revocation_secret_nonce TEXT NOT NULL CHECK (length(revocation_secret_nonce) BETWEEN 16 AND 64),
        revocation_secret_ciphertext TEXT NOT NULL CHECK (
          length(revocation_secret_ciphertext) BETWEEN 4 AND 2048
        ),
        revocation_secret_tag TEXT NOT NULL CHECK (length(revocation_secret_tag) BETWEEN 16 AND 64),
        expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(provider, token_digest),
        CHECK ((provider = 'apns' AND environment IN ('apns_sandbox', 'apns_production'))
          OR (provider = 'fcm' AND environment = 'fcm'))
      ) STRICT;

CREATE TABLE mobile_push_deliveries (
        id TEXT PRIMARY KEY CHECK (
          length(trim(id)) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
        ),
        registration_id TEXT NOT NULL REFERENCES mobile_push_registrations(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('done', 'awaiting', 'error')),
        group_id TEXT CHECK (group_id IS NULL OR (length(group_id) BETWEEN 1 AND 256 AND instr(group_id, char(0)) = 0)),
        group_title TEXT CHECK (group_title IS NULL OR (length(group_title) BETWEEN 1 AND 160 AND instr(group_title, char(0)) = 0)),
        subject_cursor INTEGER NOT NULL CHECK (subject_cursor >= 1),
        subject_generation INTEGER NOT NULL CHECK (subject_generation >= 0),
        message_id TEXT CHECK (
          message_id IS NULL OR (length(message_id) BETWEEN 1 AND 256 AND instr(message_id, char(0)) = 0)
        ),
        message_event_id TEXT CHECK (
          message_event_id IS NULL OR (length(message_event_id) BETWEEN 1 AND 256 AND instr(message_event_id, char(0)) = 0)
        ),
        status TEXT NOT NULL CHECK (status IN ('pending', 'dispatching', 'delivered', 'failed', 'unknown')),
        available_at INTEGER NOT NULL CHECK (available_at >= 0),
        attempts INTEGER NOT NULL CHECK (attempts >= 0),
        claim_token TEXT,
        claimed_at INTEGER,
        outcome_code TEXT CHECK (
          outcome_code IS NULL OR (
            length(outcome_code) BETWEEN 1 AND 64
            AND outcome_code NOT GLOB '*[^A-Z0-9_]*'
          )
        ),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(registration_id, group_id, subject_cursor, subject_generation),
        CHECK ((group_id IS NULL) = (group_title IS NULL)),
        CHECK ((message_id IS NULL) = (message_event_id IS NULL)),
        CHECK ((status = 'dispatching') = (claim_token IS NOT NULL AND claimed_at IS NOT NULL))
      ) STRICT;

CREATE INDEX mobile_push_deliveries_pending_idx
  ON mobile_push_deliveries(status, available_at, created_at, id);
CREATE UNIQUE INDEX mobile_push_session_subject_idx
  ON mobile_push_deliveries(registration_id, session_id, subject_cursor, subject_generation) WHERE group_id IS NULL;

CREATE TABLE diagnostics (
        id TEXT PRIMARY KEY,
        severity TEXT NOT NULL CHECK (severity IN ('debug', 'info', 'warning', 'error')),
        component TEXT NOT NULL,
        code TEXT NOT NULL,
        message TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE events (
        global_cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        session_sequence INTEGER NOT NULL CHECK (session_sequence >= 1),
        emitted_at INTEGER NOT NULL,
        backend_id TEXT REFERENCES backends(id) ON DELETE RESTRICT,
        target_id TEXT REFERENCES targets(id) ON DELETE RESTRICT,
        session_id TEXT REFERENCES product_sessions(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        attempt_id TEXT REFERENCES attempts(id) ON DELETE SET NULL,
        operation_id TEXT REFERENCES operations(id) ON DELETE SET NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        trace_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        namespace TEXT,
        metadata_json TEXT,
        UNIQUE(session_id, session_sequence),
        CHECK (
          (backend_id IS NOT NULL AND target_id IS NOT NULL AND session_id IS NOT NULL
            AND json_extract(payload_json, '$.payload.type') IS NOT 'device_changed'
            AND json_extract(payload_json, '$.payload.type') IS NOT 'target_catalog_changed'
            AND json_extract(payload_json, '$.payload.type') IS NOT 'extension_catalog_changed'
            AND json_extract(payload_json, '$.payload.type') IS NOT 'extension_oauth_changed'
            AND json_extract(payload_json, '$.payload.type') IS NOT 'schedule_history_changed')
          OR
          (backend_id IS NULL AND target_id IS NULL AND session_id IS NULL
            AND (json_extract(payload_json, '$.payload.type') IS 'device_changed'
              OR json_extract(payload_json, '$.payload.type') IS 'target_catalog_changed'
              OR json_extract(payload_json, '$.payload.type') IS 'extension_catalog_changed'
              OR json_extract(payload_json, '$.payload.type') IS 'extension_oauth_changed'
              OR json_extract(payload_json, '$.payload.type') IS 'schedule_history_changed')
            AND run_id IS NULL AND attempt_id IS NULL AND operation_id IS NULL
            AND generation = 0 AND namespace IS NULL AND metadata_json IS NULL)
        )
      ) STRICT;

CREATE TABLE desktop_host_authorizations (
        connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
        auth_key_digest TEXT NOT NULL UNIQUE CHECK (
          length(auth_key_digest) = 64
          AND auth_key_digest NOT GLOB '*[^0-9a-f]*'
        ),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE resource_usage_evidence (
        event_cursor INTEGER PRIMARY KEY REFERENCES events(global_cursor) ON DELETE CASCADE,
        occurrence_id TEXT NOT NULL CHECK (
          length(trim(occurrence_id)) BETWEEN 1 AND 512
          AND instr(occurrence_id, char(0)) = 0
        ),
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE RESTRICT,
        resource_id TEXT NOT NULL CHECK (length(trim(resource_id)) BETWEEN 1 AND 4096),
        entity_revision TEXT NOT NULL CHECK (
          length(entity_revision) BETWEEN 1 AND 20
          AND entity_revision NOT GLOB '*[^0-9]*'
          AND substr(entity_revision, 1, 1) <> '0'
        ),
        content_revision TEXT NOT NULL CHECK (length(trim(content_revision)) BETWEEN 1 AND 4096),
        runtime_generation INTEGER NOT NULL CHECK (runtime_generation >= 1),
        version TEXT CHECK (version IS NULL OR length(trim(version)) BETWEEN 1 AND 256),
        market_source_id TEXT,
        market_source_revision TEXT,
        market_entry_id TEXT,
        market_entry_revision TEXT,
        market_entry_content_revision TEXT,
        installed_content_revision TEXT,
        source TEXT NOT NULL CHECK (source IN (
          'structured_resource_mention', 'native_skill_command',
          'runtime_confirmed_resource_load', 'exact_file_read', 'runtime_tool_call'
        )),
        activity TEXT NOT NULL CHECK (activity IN ('strong_active', 'semi_active', 'passive')),
        action TEXT NOT NULL CHECK (action IN (
          'exposure', 'read', 'reread', 'tool_succeeded', 'tool_failed',
          'command_succeeded', 'command_failed'
        )),
        occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
        UNIQUE(session_id, source, occurrence_id),
        CHECK (
          (market_source_id IS NULL AND market_source_revision IS NULL
            AND market_entry_id IS NULL AND market_entry_revision IS NULL
            AND market_entry_content_revision IS NULL AND installed_content_revision IS NULL)
          OR (length(trim(market_source_id)) BETWEEN 1 AND 512
            AND length(market_source_revision) BETWEEN 1 AND 20
            AND market_source_revision NOT GLOB '*[^0-9]*'
            AND substr(market_source_revision, 1, 1) <> '0'
            AND length(trim(market_entry_id)) BETWEEN 1 AND 512
            AND length(market_entry_revision) BETWEEN 1 AND 20
            AND market_entry_revision NOT GLOB '*[^0-9]*'
            AND substr(market_entry_revision, 1, 1) <> '0'
            AND length(trim(market_entry_content_revision)) BETWEEN 1 AND 4096
            AND length(trim(installed_content_revision)) BETWEEN 1 AND 4096)
        ),
        CHECK (
          (source IN ('structured_resource_mention', 'runtime_confirmed_resource_load')
            AND activity = 'passive' AND action = 'exposure')
          OR (source = 'native_skill_command' AND activity = 'strong_active'
            AND action IN ('command_succeeded', 'command_failed'))
          OR (source = 'exact_file_read' AND activity = 'semi_active'
            AND action IN ('read', 'reread'))
          OR (source = 'runtime_tool_call' AND activity = 'strong_active'
            AND action IN ('tool_succeeded', 'tool_failed'))
        )
      ) STRICT;

CREATE INDEX resource_usage_evidence_resource_time
      ON resource_usage_evidence(resource_id, occurred_at, event_cursor);

CREATE INDEX resource_usage_evidence_session_source
      ON resource_usage_evidence(session_id, source, event_cursor);

CREATE TABLE resource_usage_projection_cursors (
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK (source IN (
          'structured_resource_mention', 'native_skill_command',
          'runtime_confirmed_resource_load', 'exact_file_read', 'runtime_tool_call'
        )),
        last_event_cursor INTEGER NOT NULL CHECK (last_event_cursor >= 0),
        last_projected_at INTEGER CHECK (last_projected_at IS NULL OR last_projected_at >= 0),
        failure_count INTEGER NOT NULL CHECK (failure_count >= 0),
        retry_after INTEGER CHECK (retry_after IS NULL OR retry_after >= 0),
        error_code TEXT CHECK (
          error_code IS NULL OR (
            length(error_code) BETWEEN 1 AND 64
            AND error_code NOT GLOB '*[^A-Z0-9_]*'
          )
        ),
        PRIMARY KEY(session_id, source),
        CHECK (
          (failure_count = 0 AND retry_after IS NULL AND error_code IS NULL)
          OR (failure_count > 0 AND retry_after IS NOT NULL AND error_code IS NOT NULL)
        )
      ) STRICT;

CREATE TABLE interactions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        attempt_id TEXT REFERENCES attempts(id) ON DELETE SET NULL,
        operation_id TEXT REFERENCES operations(id) ON DELETE SET NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed')),
        payload_json TEXT NOT NULL,
        decision_json TEXT,
        dismissal_reason TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE local_model_pull_checkpoints (
        owner_id TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        owner_generation INTEGER NOT NULL CHECK (owner_generation >= 0),
        model_key TEXT NOT NULL CHECK (
          length(trim(model_key)) BETWEEN 1 AND 512
          AND instr(model_key, char(0)) = 0
          AND instr(model_key, char(10)) = 0
          AND instr(model_key, char(13)) = 0
        ),
        model_name TEXT NOT NULL CHECK (
          length(trim(model_name)) BETWEEN 1 AND 512
          AND instr(model_name, char(0)) = 0
          AND instr(model_name, char(10)) = 0
          AND instr(model_name, char(13)) = 0
        ),
        completed_bytes INTEGER CHECK (completed_bytes IS NULL OR completed_bytes >= 0),
        total_bytes INTEGER CHECK (total_bytes IS NULL OR total_bytes > 0),
        percent INTEGER CHECK (percent IS NULL OR percent BETWEEN 0 AND 100),
        digests_json TEXT NOT NULL CHECK (length(digests_json) <= 32768),
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(owner_id, runtime_id, model_key),
        FOREIGN KEY(owner_id, runtime_id)
          REFERENCES local_runtime_owners(owner_id, runtime_id) ON DELETE CASCADE,
        CHECK (completed_bytes IS NULL OR total_bytes IS NULL OR completed_bytes <= total_bytes)
      ) STRICT;

CREATE TABLE local_runtime_installations (
        owner_id TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        owner_generation INTEGER NOT NULL CHECK (owner_generation >= 0),
        operation_id TEXT NOT NULL CHECK (
          length(trim(operation_id)) BETWEEN 1 AND 128
          AND instr(operation_id, char(0)) = 0
        ),
        state TEXT NOT NULL CHECK (state IN ('installing', 'installed', 'failed', 'cancelled')),
        version TEXT CHECK (
          version IS NULL OR (
            length(version) BETWEEN 1 AND 64
            AND instr(version, char(0)) = 0
          )
        ),
        archive_sha256 TEXT CHECK (
          archive_sha256 IS NULL OR (
            length(archive_sha256) = 64
            AND archive_sha256 NOT GLOB '*[^0-9a-f]*'
          )
        ),
        public_error_code TEXT CHECK (
          public_error_code IS NULL OR (
            length(public_error_code) BETWEEN 1 AND 64
            AND public_error_code NOT GLOB '*[^A-Z0-9_]*'
          )
        ),
        started_at INTEGER NOT NULL CHECK (started_at >= 0),
        heartbeat_at INTEGER NOT NULL CHECK (heartbeat_at >= started_at),
        lease_expires_at INTEGER NOT NULL CHECK (lease_expires_at >= heartbeat_at),
        updated_at INTEGER NOT NULL CHECK (updated_at >= started_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(owner_id, runtime_id),
        FOREIGN KEY(owner_id, runtime_id)
          REFERENCES local_runtime_owners(owner_id, runtime_id) ON DELETE CASCADE,
        CHECK (
          (state = 'installing' AND version IS NULL AND archive_sha256 IS NULL
            AND public_error_code IS NULL AND lease_expires_at > heartbeat_at)
          OR (state = 'installed' AND version IS NOT NULL AND archive_sha256 IS NOT NULL
            AND public_error_code IS NULL)
          OR (state IN ('failed', 'cancelled') AND version IS NULL AND archive_sha256 IS NULL
            AND public_error_code IS NOT NULL)
        )
      ) STRICT;

CREATE TABLE local_runtime_owners (
        owner_id TEXT NOT NULL CHECK (
          length(trim(owner_id)) BETWEEN 1 AND 256
          AND instr(owner_id, char(0)) = 0
          AND instr(owner_id, char(10)) = 0
          AND instr(owner_id, char(13)) = 0
        ),
        runtime_id TEXT NOT NULL CHECK (
          length(trim(runtime_id)) BETWEEN 1 AND 64
          AND instr(runtime_id, char(0)) = 0
          AND instr(runtime_id, '/') = 0
          AND instr(runtime_id, '\\') = 0
        ),
        generation INTEGER NOT NULL CHECK (generation >= 0),
        activated_at INTEGER NOT NULL CHECK (activated_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= activated_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(owner_id, runtime_id)
      ) STRICT;

CREATE TABLE local_runtime_provider_bindings (
        owner_id TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        owner_generation INTEGER NOT NULL CHECK (owner_generation >= 0),
        provider_id TEXT NOT NULL CHECK (
          length(trim(provider_id)) BETWEEN 1 AND 256
          AND instr(provider_id, char(0)) = 0
        ),
        provider_version TEXT NOT NULL CHECK (
          length(provider_version) BETWEEN 1 AND 32
          AND provider_version NOT GLOB '*[^0-9]*'
        ),
        model_ids_json TEXT NOT NULL CHECK (length(model_ids_json) <= 262144),
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(owner_id, runtime_id),
        UNIQUE(owner_id, provider_id),
        FOREIGN KEY(owner_id, runtime_id)
          REFERENCES local_runtime_owners(owner_id, runtime_id) ON DELETE CASCADE
      ) STRICT;

CREATE TABLE maker_memory_entries (
        id TEXT PRIMARY KEY,
        target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('user', 'feedback', 'project', 'reference', 'digest')),
        backend_id TEXT REFERENCES backends(id) ON DELETE RESTRICT CHECK (
          backend_id IS NULL
          OR (
            length(trim(backend_id)) BETWEEN 1 AND 256
            AND backend_id GLOB '[A-Za-z0-9]*'
            AND backend_id NOT GLOB '*[^A-Za-z0-9._:-]*'
          )
        ),
        slug TEXT NOT NULL CHECK (
          length(slug) BETWEEN 1 AND 64
          AND slug NOT GLOB '*[^a-z0-9_-]*'
        ),
        title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 100 AND instr(title, char(0)) = 0),
        description TEXT NOT NULL CHECK (
          length(trim(description)) BETWEEN 1 AND 200
          AND instr(description, char(0)) = 0
          AND instr(description, char(10)) = 0
          AND instr(description, char(13)) = 0
        ),
        body TEXT NOT NULL CHECK (
          length(body) BETWEEN 1 AND 8192
          AND instr(body, char(0)) = 0
        ),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (
          (kind = 'digest' AND backend_id IS NOT NULL)
          OR (kind <> 'digest' AND backend_id IS NULL)
        ),
        UNIQUE(target_id, kind, slug)
      ) STRICT;

CREATE VIRTUAL TABLE maker_memory_fts USING fts5(
        entry_id UNINDEXED,
        target_id UNINDEXED,
        kind UNINDEXED,
        title,
        description,
        body,
        tokenize = 'trigram'
      );

CREATE TABLE message_embedding_jobs (
        event_cursor INTEGER PRIMARY KEY REFERENCES events(global_cursor) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed')),
        attempts INTEGER NOT NULL CHECK (attempts >= 0),
        scheduled_at INTEGER NOT NULL,
        claimed_at INTEGER,
        claim_token TEXT,
        error_code TEXT
      ) STRICT;

CREATE TABLE message_embedding_records (
        event_cursor INTEGER PRIMARY KEY REFERENCES events(global_cursor) ON DELETE CASCADE,
        provider_id TEXT NOT NULL,
        provider_generation_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        dimensions INTEGER NOT NULL CHECK (dimensions > 0),
        embedded_at INTEGER NOT NULL
      ) STRICT;

CREATE TABLE message_embedding_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        cutoff_cursor INTEGER NOT NULL CHECK (cutoff_cursor >= 0),
        model_id TEXT NOT NULL,
        dimensions INTEGER NOT NULL CHECK (dimensions > 0),
        backend_id TEXT,
        provider_id TEXT,
        cutoff_initialized INTEGER NOT NULL CHECK (cutoff_initialized IN (0, 1)),
        provider_generation_id TEXT,
        CHECK ((backend_id IS NULL AND provider_id IS NULL AND provider_generation_id IS NULL)
          OR (length(backend_id) > 0 AND length(provider_id) > 0 AND length(provider_generation_id) > 0
            AND backend_id IS NOT NULL AND provider_id IS NOT NULL AND provider_generation_id IS NOT NULL))
      ) STRICT;

CREATE TABLE message_event_tombstones (
        event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        deletion_operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
        deleted_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE native_history_event_identities (
        event_cursor INTEGER PRIMARY KEY REFERENCES events(global_cursor) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        binding_fingerprint TEXT NOT NULL CHECK (
          binding_fingerprint GLOB 'sha256:*'
          AND length(binding_fingerprint) = 71
        ),
        entry_id TEXT NOT NULL,
        parent_entry_id TEXT
      ) STRICT;

CREATE TABLE native_history_canonical_identities (
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        binding_fingerprint TEXT NOT NULL CHECK (
          binding_fingerprint GLOB 'sha256:*'
          AND length(binding_fingerprint) = 71
        ),
        entry_id TEXT NOT NULL,
        event_cursor INTEGER NOT NULL UNIQUE
          REFERENCES native_history_event_identities(event_cursor) ON DELETE CASCADE,
        parent_entry_id TEXT,
        PRIMARY KEY(session_id, binding_fingerprint, entry_id)
      ) WITHOUT ROWID, STRICT;

CREATE TABLE native_history_current_markers (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
        event_cursor INTEGER NOT NULL UNIQUE REFERENCES events(global_cursor) ON DELETE CASCADE,
        native_opaque_ref TEXT NOT NULL,
        binding_fingerprint TEXT NOT NULL CHECK (
          binding_fingerprint GLOB 'sha256:*'
          AND length(binding_fingerprint) = 71
        ),
        leaf_id TEXT
      ) STRICT;

CREATE TABLE native_history_active_entries (
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        marker_cursor INTEGER NOT NULL REFERENCES events(global_cursor) ON DELETE CASCADE,
        binding_fingerprint TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        PRIMARY KEY(session_id, marker_cursor, entry_id),
        FOREIGN KEY(session_id) REFERENCES native_history_current_markers(session_id) ON DELETE CASCADE
      ) WITHOUT ROWID, STRICT;

CREATE VIRTUAL TABLE message_search_fts USING fts5(
        event_id UNINDEXED,
        visible_text,
        tokenize = 'trigram'
      );

CREATE TABLE model_price_overrides (
        owner_id TEXT NOT NULL CHECK (
          length(trim(owner_id)) BETWEEN 1 AND 256
          AND instr(owner_id, char(0)) = 0
          AND instr(owner_id, char(10)) = 0
          AND instr(owner_id, char(13)) = 0
        ),
        backend_id TEXT NOT NULL CHECK (
          length(trim(backend_id)) BETWEEN 1 AND 256
          AND instr(backend_id, char(0)) = 0
        ),
        provider_id TEXT NOT NULL CHECK (
          length(trim(provider_id)) BETWEEN 1 AND 512
          AND instr(provider_id, char(0)) = 0
        ),
        model_id TEXT NOT NULL CHECK (
          length(trim(model_id)) BETWEEN 1 AND 512
          AND instr(model_id, char(0)) = 0
        ),
        values_json TEXT NOT NULL CHECK (json_valid(values_json) AND length(values_json) <= 4096),
        base_reference_json TEXT CHECK (base_reference_json IS NULL OR (json_valid(base_reference_json) AND length(base_reference_json) <= 262144)),
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(owner_id, backend_id, provider_id, model_id)
      ) STRICT;

CREATE TABLE operations (
        id TEXT PRIMARY KEY,
        connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        body_json TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        completion_mode TEXT NOT NULL CHECK (completion_mode IN ('transactional', 'external_effect')),
        status TEXT NOT NULL CHECK (status IN ('started', 'completed', 'failed')),
        response_json TEXT,
        error_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE pairings (
        id TEXT PRIMARY KEY,
        code_digest TEXT NOT NULL UNIQUE,
        label TEXT,
        device_id TEXT,
        device_default_name TEXT,
        device_manual_name TEXT,
        device_kind TEXT CHECK (device_kind IS NULL OR device_kind IN ('unspecified', 'web', 'desktop', 'service', 'mobile')),
        device_platform TEXT,
        device_app_version TEXT,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        consumed_connection_id TEXT REFERENCES connections(id),
        created_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (
          (device_id IS NULL AND device_default_name IS NULL AND device_manual_name IS NULL AND device_kind IS NULL AND device_platform IS NULL AND device_app_version IS NULL)
          OR (device_id IS NOT NULL AND device_default_name IS NOT NULL AND device_kind IS NOT NULL AND device_platform IS NOT NULL AND device_app_version IS NOT NULL)
        )
      ) STRICT;

CREATE TABLE product_sessions (
        id TEXT PRIMARY KEY,
        backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE RESTRICT,
        target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,
        title TEXT NOT NULL,
        native_opaque_ref TEXT NOT NULL,
        native_binding_fingerprint TEXT NOT NULL CHECK (
          native_binding_fingerprint GLOB 'sha256:*'
          AND length(native_binding_fingerprint) = 71
        ),
        native_session_id TEXT,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)),
        archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
        hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
        deleted_at INTEGER,
        permission_mode TEXT NOT NULL CHECK (permission_mode IN ('ask', 'acceptEdits', 'auto', 'bypassPermissions')),
        plan_mode INTEGER NOT NULL CHECK (plan_mode IN (0, 1)),
        provider_id TEXT,
        model_id TEXT,
        effort TEXT,
        fast_mode INTEGER NOT NULL CHECK (fast_mode IN (0, 1, 2)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1), append_system_prompt TEXT
        CHECK (
          append_system_prompt IS NULL
          OR (length(append_system_prompt) <= 8000 AND instr(append_system_prompt, char(0)) = 0)
        ), remote_location_kind TEXT CHECK (
        remote_location_kind IS NULL OR remote_location_kind IN ('ssh', 'device_peer')
      ), remote_host_target_id TEXT REFERENCES targets(id) ON DELETE RESTRICT, remote_host_id TEXT CHECK (
        remote_host_id IS NULL OR (
          length(trim(remote_host_id)) BETWEEN 1 AND 256
          AND instr(remote_host_id, char(0)) = 0
          AND instr(remote_host_id, '*') = 0
          AND instr(remote_host_id, '?') = 0
          AND substr(remote_host_id, 1, 1) <> '!'
        )
      ), remote_controller_device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT,
      remote_target_device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT, remote_workspace_root TEXT CHECK (
        remote_workspace_root IS NULL OR (
          length(remote_workspace_root) BETWEEN 1 AND 16384
          AND instr(remote_workspace_root, char(0)) = 0
          AND instr(remote_workspace_root, char(10)) = 0
          AND instr(remote_workspace_root, char(13)) = 0
        )
      ), title_source TEXT NOT NULL
        CHECK (title_source IN ('draft', 'attachment', 'placeholder', 'automatic', 'manual')), task_summary TEXT CHECK (
        task_summary IS NULL OR (
          length(trim(task_summary)) BETWEEN 1 AND 26
          AND instr(task_summary, char(0)) = 0
        )
      ), summary_source_cursor INTEGER CHECK (
        summary_source_cursor IS NULL OR summary_source_cursor >= 0
      ), summary_updated_at INTEGER CHECK (
        summary_updated_at IS NULL OR summary_updated_at >= 0
      ), project_id TEXT REFERENCES targets(id) ON DELETE SET NULL,
        automation_schedule_id TEXT,
        automation_schedule_name TEXT,
        automation_run_id TEXT,
        derivation_kind TEXT CHECK (derivation_kind IS NULL OR derivation_kind IN ('fork', 'clone', 'side_chat')),
        derivation_source_session_id TEXT,
        derivation_source_message_id TEXT,
        derivation_source_event_id TEXT,
        CHECK (
          (automation_schedule_id IS NULL AND automation_schedule_name IS NULL AND automation_run_id IS NULL)
          OR (
            automation_schedule_id IS NOT NULL
            AND automation_run_id IS NOT NULL
            AND length(trim(automation_schedule_id)) BETWEEN 1 AND 256
            AND length(automation_run_id) BETWEEN 1 AND 256
            AND instr(automation_schedule_id, char(0)) = 0
            AND instr(automation_run_id, char(0)) = 0
            AND (
              automation_schedule_name IS NULL
              OR (length(trim(automation_schedule_name)) BETWEEN 1 AND 256 AND instr(automation_schedule_name, char(0)) = 0)
            )
          )
        ),
        CHECK (
          (derivation_kind IS NULL AND derivation_source_session_id IS NULL
            AND derivation_source_message_id IS NULL AND derivation_source_event_id IS NULL)
          OR (
            derivation_kind IS NOT NULL
            AND derivation_source_session_id IS NOT NULL
            AND length(trim(derivation_source_session_id)) BETWEEN 1 AND 1024
            AND instr(derivation_source_session_id, char(0)) = 0
            AND (
              (derivation_source_message_id IS NULL AND derivation_source_event_id IS NULL)
              OR (
                derivation_source_message_id IS NOT NULL
                AND derivation_source_event_id IS NOT NULL
                AND length(derivation_source_message_id) BETWEEN 1 AND 1024
                AND length(derivation_source_event_id) BETWEEN 1 AND 1024
                AND instr(derivation_source_message_id, char(0)) = 0
                AND instr(derivation_source_event_id, char(0)) = 0
              )
            )
          )
        ),
        UNIQUE(id, backend_id, target_id)
      ) STRICT;

CREATE TABLE task_tag_catalog_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision INTEGER NOT NULL CHECK (revision >= 0)
      ) STRICT;

CREATE TABLE task_tags (
        id TEXT PRIMARY KEY CHECK (
          length(trim(id)) BETWEEN 1 AND 128
          AND instr(id, char(0)) = 0
        ),
        name TEXT NOT NULL CHECK (
          length(trim(name)) BETWEEN 1 AND 80
          AND instr(name, char(0)) = 0
        ),
        name_key TEXT NOT NULL UNIQUE CHECK (
          length(name_key) BETWEEN 1 AND 240
          AND instr(name_key, char(0)) = 0
        ),
        color TEXT NOT NULL CHECK (color IN (
          'red', 'orange', 'yellow', 'green', 'blue', 'purple',
          'gray', 'pink', 'coral', 'teal', 'indigo', 'white'
        )),
        preset_key TEXT CHECK (preset_key IS NULL OR preset_key IN (
          'red', 'orange', 'yellow', 'green', 'blue', 'purple',
          'important', 'follow-up', 'work', 'life', 'ideas', 'reference'
        )),
        name_customized INTEGER NOT NULL CHECK (name_customized IN (0, 1)),
        sort_order INTEGER NOT NULL CHECK (sort_order BETWEEN 0 AND 255),
        revision INTEGER NOT NULL CHECK (revision >= 0),
        association_revision INTEGER NOT NULL CHECK (association_revision >= 0),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
      ) STRICT;

CREATE TABLE session_task_tags (
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        tag_id TEXT NOT NULL REFERENCES task_tags(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(session_id, tag_id)
      ) STRICT;

CREATE INDEX session_task_tags_by_tag
      ON session_task_tags(tag_id, session_id);

CREATE TABLE queue_controls (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
        paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
        resume_on_user_input INTEGER NOT NULL DEFAULT 0 CHECK (resume_on_user_input IN (0, 1) AND (resume_on_user_input = 0 OR paused = 1)),
        pause_reason TEXT,
        paused_at INTEGER,
        paused_by_connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
        interaction_lock_token TEXT,
        interaction_lock_connection_id TEXT,
        interaction_lock_expires_at INTEGER,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (
          (interaction_lock_token IS NULL AND interaction_lock_connection_id IS NULL AND interaction_lock_expires_at IS NULL)
          OR (
            interaction_lock_token IS NOT NULL
            AND interaction_lock_connection_id IS NOT NULL
            AND interaction_lock_expires_at IS NOT NULL
            AND
            length(interaction_lock_token) BETWEEN 16 AND 256
            AND instr(interaction_lock_token, char(0)) = 0
            AND length(interaction_lock_connection_id) BETWEEN 1 AND 1024
            AND instr(interaction_lock_connection_id, char(0)) = 0
            AND interaction_lock_expires_at >= 0
          )
        )
      ) STRICT;

CREATE TABLE queue_items (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE RESTRICT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        attempt_id TEXT REFERENCES attempts(id) ON DELETE SET NULL,
        operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
        disposition TEXT NOT NULL CHECK (disposition IN ('prompt', 'steer', 'follow_up')),
        state TEXT NOT NULL CHECK (state IN ('accepted', 'dispatching', 'backend_accepted', 'dispatch_unknown', 'completed', 'cancelled', 'failed')),
        backend_instance_generation INTEGER CHECK (
          backend_instance_generation IS NULL OR backend_instance_generation >= 0
        ),
        body_hash TEXT NOT NULL,
        body_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        dispatched_at INTEGER,
        backend_accepted_at INTEGER,
        completed_at INTEGER,
        error_json TEXT,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        execution_overrides_json TEXT,
        position INTEGER NOT NULL,
        edit_lock_token TEXT,
        edit_lock_connection_id TEXT,
        edit_lock_task_share_owner TEXT,
        edit_lock_expires_at INTEGER,
        CHECK (
          state NOT IN ('dispatching', 'backend_accepted', 'dispatch_unknown', 'completed')
          OR (
            attempt_id IS NOT NULL
            AND backend_instance_generation IS NOT NULL
          )
        ),
        CHECK (
          backend_instance_generation IS NULL OR attempt_id IS NOT NULL
        ),
        CHECK (
          (edit_lock_token IS NULL AND edit_lock_connection_id IS NULL AND edit_lock_task_share_owner IS NULL AND edit_lock_expires_at IS NULL)
          OR (
            edit_lock_token IS NOT NULL
            AND ((edit_lock_connection_id IS NOT NULL AND edit_lock_task_share_owner IS NULL)
              OR (edit_lock_connection_id IS NULL AND edit_lock_task_share_owner IS NOT NULL))
            AND edit_lock_expires_at IS NOT NULL
            AND
            length(edit_lock_token) BETWEEN 16 AND 256
            AND instr(edit_lock_token, char(0)) = 0
            AND length(coalesce(edit_lock_connection_id, edit_lock_task_share_owner)) BETWEEN 1 AND 2048
            AND instr(coalesce(edit_lock_connection_id, edit_lock_task_share_owner), char(0)) = 0
            AND edit_lock_expires_at >= 0
          )
        )
      ) STRICT;

CREATE TRIGGER attempts_backend_instance_generation_immutable
BEFORE UPDATE OF backend_instance_generation ON attempts
WHEN OLD.backend_instance_generation IS NOT NULL
  AND NEW.backend_instance_generation IS NOT OLD.backend_instance_generation
BEGIN
  SELECT RAISE(ABORT, 'Attempt Backend instance generation is immutable');
END;

CREATE TRIGGER queue_backend_instance_generation_immutable
BEFORE UPDATE OF backend_instance_generation ON queue_items
WHEN OLD.backend_instance_generation IS NOT NULL
  AND NEW.backend_instance_generation IS NOT OLD.backend_instance_generation
BEGIN
  SELECT RAISE(ABORT, 'Queue Backend instance generation is immutable');
END;

CREATE TRIGGER queue_dispatch_owner_insert
BEFORE INSERT ON queue_items
WHEN NEW.backend_instance_generation IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM attempts attempt
    WHERE attempt.id = NEW.attempt_id
      AND attempt.run_id = NEW.run_id
      AND attempt.backend_instance_generation = NEW.backend_instance_generation
  )
BEGIN
  SELECT RAISE(ABORT, 'Queue and Attempt Backend instance generations must match');
END;

CREATE TRIGGER queue_dispatch_owner_update
BEFORE UPDATE OF state, attempt_id, backend_instance_generation ON queue_items
WHEN NEW.backend_instance_generation IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM attempts attempt
    WHERE attempt.id = NEW.attempt_id
      AND attempt.run_id = NEW.run_id
      AND attempt.backend_instance_generation = NEW.backend_instance_generation
  )
BEGIN
  SELECT RAISE(ABORT, 'Queue and Attempt Backend instance generations must match');
END;

CREATE TABLE remote_hosts (
        owner_id TEXT NOT NULL CHECK (
          length(trim(owner_id)) BETWEEN 1 AND 256
          AND instr(owner_id, char(0)) = 0
          AND instr(owner_id, char(10)) = 0
          AND instr(owner_id, char(13)) = 0
        ),
        target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,
        host_id TEXT NOT NULL CHECK (
          length(trim(host_id)) BETWEEN 1 AND 256
          AND instr(host_id, char(0)) = 0
          AND instr(host_id, '*') = 0
          AND instr(host_id, '?') = 0
          AND substr(host_id, 1, 1) <> '!'
        ),
        hostname TEXT NOT NULL CHECK (
          length(trim(hostname)) BETWEEN 1 AND 1024
          AND instr(hostname, char(0)) = 0
          AND instr(hostname, char(10)) = 0
          AND instr(hostname, char(13)) = 0
        ),
        port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
        username TEXT NOT NULL CHECK (
          length(trim(username)) BETWEEN 1 AND 256
          AND instr(username, char(0)) = 0
          AND instr(username, char(10)) = 0
          AND instr(username, char(13)) = 0
        ),
        source TEXT NOT NULL CHECK (source IN ('manual', 'ssh_config')),
        auto_connect INTEGER NOT NULL CHECK (auto_connect IN (0, 1)),
        auto_connect_revision INTEGER NOT NULL CHECK (auto_connect_revision >= 1),
        credential_reference_id TEXT CHECK (
          credential_reference_id IS NULL OR (
            length(credential_reference_id) BETWEEN 1 AND 512
            AND credential_reference_id = trim(credential_reference_id)
            AND substr(credential_reference_id, 1, 1) GLOB '[A-Za-z0-9]'
            AND credential_reference_id NOT GLOB '*[^A-Za-z0-9._:/@-]*'
          )
        ),
        node_key_id TEXT CHECK (node_key_id IS NULL OR (
          length(node_key_id) BETWEEN 1 AND 100
          AND substr(node_key_id, 1, 1) GLOB '[A-Za-z0-9]'
          AND node_key_id NOT GLOB '*[^A-Za-z0-9._-]*'
        )),
        node_key_fingerprint TEXT CHECK (node_key_fingerprint IS NULL OR (
          length(node_key_fingerprint) = 50
          AND substr(node_key_fingerprint, 1, 7) = 'SHA256:'
          AND substr(node_key_fingerprint, 8) NOT GLOB '*[^A-Za-z0-9+/]*'
        )),
        trust_algorithm TEXT CHECK (
          trust_algorithm IS NULL OR (
            length(trust_algorithm) BETWEEN 1 AND 128
            AND trust_algorithm NOT GLOB '*[^A-Za-z0-9@._+-]*'
          )
        ),
        trust_fingerprint TEXT CHECK (
          trust_fingerprint IS NULL OR (
            length(trust_fingerprint) = 50
            AND substr(trust_fingerprint, 1, 7) = 'SHA256:'
            AND substr(trust_fingerprint, 8) NOT GLOB '*[^A-Za-z0-9+/]*'
          )
        ),
        trust_pinned_at INTEGER CHECK (trust_pinned_at IS NULL OR trust_pinned_at >= 0),
        status TEXT NOT NULL CHECK (status IN ('disconnected', 'connecting', 'authenticating', 'ready', 'failed')),
        status_changed_at INTEGER NOT NULL CHECK (status_changed_at >= 0),
        failure_code TEXT CHECK (failure_code IS NULL OR failure_code IN (
          'aborted', 'authentication_failed', 'connection_failed', 'connection_timeout',
          'connector_protocol', 'connector_unavailable', 'host_key_changed',
          'host_key_conflict', 'host_key_invalid', 'host_key_missing',
          'host_key_store_corrupt', 'host_key_store_missing',
          'host_key_store_unreadable', 'host_key_store_write_failed',
          'node_key_changed', 'node_key_unavailable'
        )),
        failure_retryable INTEGER CHECK (failure_retryable IS NULL OR failure_retryable IN (0, 1)),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1), authentication_mode TEXT NOT NULL
        CHECK (authentication_mode IN ('system_agent', 'private_key', 'node_key')),
        PRIMARY KEY(owner_id, target_id, host_id),
        CHECK (
          (trust_algorithm IS NULL AND trust_fingerprint IS NULL AND trust_pinned_at IS NULL)
          OR (trust_algorithm IS NOT NULL AND trust_fingerprint IS NOT NULL AND trust_pinned_at IS NOT NULL)
        ),
        CHECK (
          (status = 'failed' AND failure_code IS NOT NULL AND failure_retryable IS NOT NULL)
          OR (status <> 'failed' AND failure_code IS NULL AND failure_retryable IS NULL)
        ),
        CHECK (
          failure_code IS NULL OR failure_retryable = CASE
            WHEN failure_code IN ('aborted', 'connection_failed', 'connection_timeout', 'connector_unavailable')
            THEN 1 ELSE 0 END
        ),
        CHECK (status_changed_at BETWEEN created_at AND updated_at),
        CHECK (trust_pinned_at IS NULL OR trust_pinned_at BETWEEN created_at AND updated_at)
      ) STRICT, WITHOUT ROWID;

CREATE TABLE review_attachments (
        review_run_id TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 20),
        kind TEXT NOT NULL CHECK (kind IN ('file', 'image')),
        display_name TEXT NOT NULL CHECK (
          length(trim(display_name)) BETWEEN 1 AND 500
          AND instr(display_name, '/') = 0 AND instr(display_name, char(92)) = 0
        ),
        blob_id TEXT NOT NULL CHECK (length(trim(blob_id)) BETWEEN 1 AND 500 AND instr(blob_id, '/') = 0 AND instr(blob_id, char(92)) = 0),
        sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
        byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
        mime_type TEXT NOT NULL CHECK (length(trim(mime_type)) BETWEEN 1 AND 255),
        file_name TEXT CHECK (file_name IS NULL OR (
          length(trim(file_name)) BETWEEN 1 AND 500
          AND instr(file_name, '/') = 0 AND instr(file_name, char(92)) = 0
        )),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(review_run_id, ordinal),
        UNIQUE(review_run_id, blob_id)
      ) STRICT;

CREATE TABLE review_evidence_snapshots (
        review_run_id TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE CASCADE,
        seal_version INTEGER NOT NULL CHECK (seal_version = 1),
        conversation_sha256 TEXT NOT NULL CHECK (length(conversation_sha256) = 64 AND conversation_sha256 NOT GLOB '*[^0-9a-f]*'),
        workspace_sha256 TEXT NOT NULL CHECK (length(workspace_sha256) = 64 AND workspace_sha256 NOT GLOB '*[^0-9a-f]*'),
        files_sha256 TEXT NOT NULL CHECK (length(files_sha256) = 64 AND files_sha256 NOT GLOB '*[^0-9a-f]*'),
        artifacts_sha256 TEXT NOT NULL CHECK (length(artifacts_sha256) = 64 AND artifacts_sha256 NOT GLOB '*[^0-9a-f]*'),
        seal_sha256 TEXT NOT NULL CHECK (length(seal_sha256) = 64 AND seal_sha256 NOT GLOB '*[^0-9a-f]*'),
        created_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE review_runs (
        id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 500 AND instr(id, '/') = 0 AND instr(id, char(92)) = 0),
        source_session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE RESTRICT,
        reviewer_session_id TEXT UNIQUE REFERENCES product_sessions(id) ON DELETE RESTRICT,
        target_kind TEXT NOT NULL CHECK (target_kind IN ('changes', 'artifacts', 'task', 'mixed')),
        state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed')),
        freshness TEXT NOT NULL CHECK (freshness IN ('current', 'stale', 'unavailable')),
        freshness_checked_at INTEGER NOT NULL CHECK (freshness_checked_at >= 0),
        result_text TEXT,
        failure_code TEXT CHECK (failure_code IS NULL OR failure_code IN (
          'no-visible-result', 'reviewer-closed', 'cancelled-before-start', 'interrupted',
          'source-workspace-changed', 'source-conversation-changed',
          'source-files-changed', 'artifact-changed', 'artifact-unavailable', 'provider-failed'
        )),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ended_at INTEGER,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(id, source_session_id),
        UNIQUE(id, reviewer_session_id),
        CHECK (
          (state = 'running' AND result_text IS NULL AND failure_code IS NULL AND ended_at IS NULL)
          OR (state = 'completed' AND result_text IS NOT NULL AND length(trim(result_text)) BETWEEN 1 AND 100000 AND failure_code IS NULL AND ended_at IS NOT NULL)
          OR (state = 'failed' AND result_text IS NULL AND failure_code IS NOT NULL AND ended_at IS NOT NULL)
        )
      ) STRICT;

CREATE TABLE review_source_leases (
        review_run_id TEXT PRIMARY KEY,
        source_session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE RESTRICT,
        fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1),
        state TEXT NOT NULL CHECK (state IN ('active', 'released')),
        created_at INTEGER NOT NULL,
        released_at INTEGER,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(source_session_id, fencing_token),
        FOREIGN KEY(review_run_id, source_session_id)
          REFERENCES review_runs(id, source_session_id) ON DELETE CASCADE,
        CHECK ((state = 'active' AND released_at IS NULL) OR (state = 'released' AND released_at IS NOT NULL))
      ) STRICT;

CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE RESTRICT,
        source TEXT NOT NULL CHECK (source IN ('user', 'schedule', 'system')),
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'waiting', 'retrying', 'completed', 'aborted', 'failed', 'dispatch_unknown')),
        parent_run_id TEXT REFERENCES runs(id),
        active_attempt_id TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER,
        error_json TEXT,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE partner_learning_turns (
        occurrence_id TEXT PRIMARY KEY CHECK (length(occurrence_id) BETWEEN 1 AND 1024),
        partner_id TEXT NOT NULL CHECK (length(partner_id) BETWEEN 1 AND 1024),
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        source_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        source_attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
        source_queue_item_id TEXT NOT NULL REFERENCES queue_items(id) ON DELETE CASCADE,
        source_json TEXT NOT NULL,
        accepted_at INTEGER CHECK (accepted_at IS NULL OR accepted_at >= 0),
        completion_event_id TEXT REFERENCES events(id) ON DELETE CASCADE,
        message_id TEXT,
        review_claimed_at INTEGER CHECK (review_claimed_at IS NULL OR review_claimed_at >= 0),
        receipts_json TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK ((completion_event_id IS NULL AND message_id IS NULL) OR
          (completion_event_id IS NOT NULL AND message_id IS NOT NULL AND accepted_at IS NOT NULL)),
        CHECK (review_claimed_at IS NULL OR completion_event_id IS NOT NULL)
      ) STRICT;

CREATE INDEX partner_learning_completion ON partner_learning_turns(completion_event_id);
CREATE UNIQUE INDEX partner_learning_review_claim ON partner_learning_turns(completion_event_id)
        WHERE review_claimed_at IS NOT NULL;

CREATE TABLE schedule_run_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL,
        session_id TEXT REFERENCES product_sessions(id) ON DELETE SET NULL,
        fired_at INTEGER NOT NULL,
        finished_at INTEGER,
        failure_dismissed_at INTEGER CHECK (failure_dismissed_at IS NULL OR failure_dismissed_at >= 0),
        status TEXT NOT NULL,
        detail_json TEXT,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(schedule_id, run_id),
        CHECK (finished_at IS NULL OR finished_at >= fired_at)
      ) STRICT;

CREATE TABLE schedule_runtime_occurrences (
        run_id TEXT PRIMARY KEY CHECK (
          length(trim(run_id)) BETWEEN 1 AND 256
          AND instr(run_id, char(0)) = 0
        ),
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK (source IN ('automatic', 'run-now')),
        execution_mode TEXT CHECK (execution_mode IS NULL OR execution_mode IN ('agent', 'script')),
        phase TEXT NOT NULL CHECK (phase IN (
          'loading', 'claiming', 'persisting', 'running', 'queued',
          'cancelling', 'finalizing', 'stalled', 'recovering'
        )),
        owner_id TEXT NOT NULL CHECK (
          length(trim(owner_id)) BETWEEN 1 AND 256
          AND instr(owner_id, char(0)) = 0
        ),
        owner_generation INTEGER NOT NULL CHECK (owner_generation >= 1),
        scheduled_at INTEGER NOT NULL CHECK (scheduled_at >= 0),
        started_at INTEGER NOT NULL CHECK (started_at >= 0),
        heartbeat_at INTEGER NOT NULL CHECK (heartbeat_at >= started_at),
        last_progress_at INTEGER NOT NULL CHECK (
          last_progress_at >= started_at AND last_progress_at <= heartbeat_at
        ),
        lease_expires_at INTEGER NOT NULL CHECK (lease_expires_at > heartbeat_at),
        stall_detected_at INTEGER CHECK (
          stall_detected_at IS NULL OR stall_detected_at >= last_progress_at
        ),
        abort_requested_at INTEGER CHECK (
          abort_requested_at IS NULL OR abort_requested_at >= last_progress_at
        ),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (
          (phase = 'stalled' AND stall_detected_at IS NOT NULL AND abort_requested_at IS NOT NULL)
          OR phase <> 'stalled'
        )
      ) STRICT;

CREATE TABLE scheduler_runtime_owner (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        owner_id TEXT NOT NULL CHECK (
          length(trim(owner_id)) BETWEEN 1 AND 256
          AND instr(owner_id, char(0)) = 0
        ),
        generation INTEGER NOT NULL CHECK (generation >= 1),
        started_at INTEGER NOT NULL CHECK (started_at >= 0),
        heartbeat_at INTEGER NOT NULL CHECK (heartbeat_at >= started_at),
        lease_expires_at INTEGER NOT NULL CHECK (lease_expires_at > heartbeat_at),
        updated_at INTEGER NOT NULL CHECK (updated_at >= started_at),
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE RESTRICT,
        target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,
        session_id TEXT REFERENCES product_sessions(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('one_shot', 'cron', 'interval', 'manual')),
        expression TEXT,
        timezone TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        prompt_json TEXT NOT NULL,
        execution_snapshot_json TEXT NOT NULL,
        next_run_at INTEGER,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        overlap_policy TEXT NOT NULL CHECK (overlap_policy IN ('queue', 'skip')),
        misfire_policy TEXT NOT NULL CHECK (misfire_policy IN ('run_once', 'skip')),
        anchor_at INTEGER,
        session_mode TEXT NOT NULL CHECK (session_mode IN ('fresh', 'persistent', 'bound'))
      ) STRICT;

CREATE TABLE session_attention (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('done', 'awaiting', 'error')),
        unread INTEGER NOT NULL CHECK (unread IN (0, 1)),
        manual_unread INTEGER NOT NULL DEFAULT 0 CHECK (
          manual_unread = 0 OR (manual_unread = 1 AND unread = 1 AND kind = 'done')
        ),
        subject_cursor INTEGER NOT NULL CHECK (subject_cursor >= 1),
        subject_generation INTEGER NOT NULL CHECK (subject_generation >= 0),
        attention_cursor INTEGER NOT NULL CHECK (attention_cursor >= 1),
        attention_generation INTEGER NOT NULL CHECK (attention_generation >= 0),
        read_through_cursor INTEGER NOT NULL CHECK (read_through_cursor >= 0),
        read_through_generation INTEGER NOT NULL CHECK (read_through_generation >= 0),
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (subject_cursor <= attention_cursor),
        CHECK (subject_generation <= attention_generation),
        CHECK (subject_cursor < attention_cursor OR subject_generation = attention_generation),
        CHECK (read_through_cursor <> 0 OR read_through_generation = 0),
        CHECK (read_through_generation <= attention_generation),
        CHECK (
          (unread = 1 AND read_through_cursor < attention_cursor)
          OR (
            unread = 0
            AND read_through_cursor = attention_cursor
            AND read_through_generation = attention_generation
          )
        )
      ) STRICT;

CREATE TABLE session_context_rebuilds (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
        latest_deletion_operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
        source_native_opaque_ref TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'running')),
        claim_token TEXT,
        claimed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        reason TEXT NOT NULL CHECK (reason IN ('message_deletion', 'context_overflow', 'prompt_timeout', 'manual_restart')),
        source_run_id TEXT REFERENCES runs(id) ON DELETE RESTRICT,
        source_queue_item_id TEXT REFERENCES queue_items(id) ON DELETE RESTRICT,
        source_input_pending INTEGER NOT NULL CHECK (source_input_pending IN (0, 1)),
        replay_safe INTEGER NOT NULL CHECK (replay_safe IN (0, 1))
      ) STRICT;

CREATE TABLE session_context_handoffs (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
        binding_opaque_ref TEXT NOT NULL,
        handoff TEXT NOT NULL CHECK (length(handoff) BETWEEN 1 AND 524288),
        updated_at INTEGER NOT NULL
      ) STRICT;

CREATE TABLE session_event_counters (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
        last_sequence INTEGER NOT NULL CHECK (last_sequence >= 0)
      ) STRICT;

CREATE TABLE session_objective_generations (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
        owner_generation INTEGER NOT NULL CHECK (
          owner_generation BETWEEN 1 AND 9007199254740991
        )
      ) STRICT;

CREATE TABLE session_objectives (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
        objective_text TEXT NOT NULL CHECK (
          length(trim(objective_text)) BETWEEN 1 AND 32000
          AND instr(objective_text, char(0)) = 0
        ),
        status TEXT NOT NULL CHECK (status IN (
          'active', 'paused', 'blocked', 'complete', 'budget_limited',
          'usage_limited', 'dispatch_unknown'
        )),
        usage_reset_at INTEGER CHECK (
          usage_reset_at IS NULL OR (
            usage_reset_at BETWEEN 0 AND 9007199254740991
            AND status = 'usage_limited'
          )
        ),
        token_budget INTEGER CHECK (token_budget IS NULL OR token_budget BETWEEN 1 AND 9007199254740991),
        maximum_turns INTEGER CHECK (maximum_turns IS NULL OR maximum_turns BETWEEN 1 AND 10000),
        no_progress_turn_limit INTEGER CHECK (
          no_progress_turn_limit IS NULL OR no_progress_turn_limit BETWEEN 1 AND 1000
        ),
        turns_used INTEGER NOT NULL CHECK (turns_used BETWEEN 0 AND 10000),
        tokens_used INTEGER NOT NULL CHECK (tokens_used BETWEEN 0 AND 9007199254740991),
        no_progress_turns INTEGER NOT NULL CHECK (no_progress_turns BETWEEN 0 AND 1000),
        dispatch_rejections INTEGER NOT NULL CHECK (dispatch_rejections BETWEEN 0 AND 4),
        last_reason TEXT CHECK (
          last_reason IS NULL OR (
            length(last_reason) BETWEEN 1 AND 2048
            AND instr(last_reason, char(0)) = 0
          )
        ),
        owner_generation INTEGER NOT NULL CHECK (owner_generation BETWEEN 1 AND 9007199254740991),
        session_generation INTEGER NOT NULL CHECK (session_generation BETWEEN 0 AND 9007199254740991),
        pending_owner_generation INTEGER CHECK (
          pending_owner_generation IS NULL OR pending_owner_generation BETWEEN 1 AND 9007199254740991
        ),
        pending_operation_id TEXT REFERENCES operations(id) ON DELETE RESTRICT,
        pending_run_id TEXT REFERENCES runs(id) ON DELETE RESTRICT,
        pending_attempt_id TEXT REFERENCES attempts(id) ON DELETE RESTRICT,
        pending_queue_item_id TEXT REFERENCES queue_items(id) ON DELETE RESTRICT,
        started_at INTEGER NOT NULL CHECK (started_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= started_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (
          (pending_owner_generation IS NULL AND pending_operation_id IS NULL
            AND pending_run_id IS NULL AND pending_attempt_id IS NULL
            AND pending_queue_item_id IS NULL)
          OR
          (pending_owner_generation IS NOT NULL AND pending_operation_id IS NOT NULL
            AND pending_run_id IS NOT NULL AND pending_attempt_id IS NOT NULL
            AND pending_queue_item_id IS NOT NULL)
        )
      ) STRICT;

CREATE TABLE collaboration_goals (
        id TEXT PRIMARY KEY CHECK (
          length(id) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
        ),
        lead_id TEXT NOT NULL UNIQUE CHECK (
          length(lead_id) BETWEEN 1 AND 256 AND instr(lead_id, char(0)) = 0
        ),
        lead_session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE RESTRICT,
        target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,
        session_generation INTEGER NOT NULL CHECK (session_generation BETWEEN 0 AND 9007199254740991),
        backend_instance_generation INTEGER NOT NULL CHECK (
          backend_instance_generation BETWEEN 0 AND 9007199254740991
        ),
        title TEXT NOT NULL CHECK (
          length(trim(title)) BETWEEN 1 AND 256 AND instr(title, char(0)) = 0
        ),
        objective TEXT NOT NULL CHECK (
          length(trim(objective)) BETWEEN 1 AND 32000 AND instr(objective, char(0)) = 0
        ),
        maximum_workers INTEGER CHECK (maximum_workers IS NULL OR maximum_workers BETWEEN 1 AND 128),
        status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'stopped', 'failed', 'archived')),
        last_error_json TEXT,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        completed_at INTEGER CHECK (completed_at IS NULL OR completed_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE collaboration_workers (
        id TEXT PRIMARY KEY CHECK (
          length(id) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
        ),
        goal_id TEXT NOT NULL REFERENCES collaboration_goals(id) ON DELETE CASCADE,
        parent_worker_id TEXT,
        session_id TEXT UNIQUE REFERENCES product_sessions(id) ON DELETE RESTRICT,
        backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE RESTRICT,
        target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,
        provider_id TEXT,
        model_id TEXT,
        effort TEXT,
        fast_mode INTEGER NOT NULL CHECK (fast_mode IN (0, 1, 2)),
        permission_mode TEXT NOT NULL CHECK (permission_mode IN ('ask', 'acceptEdits', 'auto', 'bypassPermissions')),
        plan_mode INTEGER NOT NULL CHECK (plan_mode IN (0, 1)),
        session_generation INTEGER CHECK (
          session_generation IS NULL OR session_generation BETWEEN 0 AND 9007199254740991
        ),
        backend_instance_generation INTEGER CHECK (
          backend_instance_generation IS NULL OR backend_instance_generation BETWEEN 0 AND 9007199254740991
        ),
        create_operation_id TEXT NOT NULL UNIQUE CHECK (
          length(create_operation_id) BETWEEN 1 AND 256 AND instr(create_operation_id, char(0)) = 0
        ),
        label TEXT NOT NULL CHECK (
          length(trim(label)) BETWEEN 1 AND 64 AND instr(label, char(0)) = 0
        ),
        role TEXT NOT NULL CHECK (
          length(trim(role)) BETWEEN 1 AND 128 AND instr(role, char(0)) = 0
        ),
        assignment TEXT NOT NULL CHECK (
          length(trim(assignment)) BETWEEN 0 AND 32000 AND instr(assignment, char(0)) = 0
        ),
        status TEXT NOT NULL CHECK (status IN (
          'provisioning', 'idle', 'queued', 'running', 'completed', 'failed',
          'stopping', 'stopped', 'dispatch_unknown', 'archived'
        )),
        focused INTEGER NOT NULL CHECK (focused IN (0, 1)),
        runtime_released INTEGER NOT NULL CHECK (runtime_released IN (0, 1)),
        soft_limit_warning INTEGER NOT NULL CHECK (soft_limit_warning IN (0, 1)),
        idle_since INTEGER CHECK (idle_since IS NULL OR idle_since >= 0),
        last_error_json TEXT,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(id, goal_id),
        UNIQUE(goal_id, label COLLATE NOCASE),
        FOREIGN KEY(parent_worker_id, goal_id)
          REFERENCES collaboration_workers(id, goal_id) ON DELETE RESTRICT,
        CHECK (parent_worker_id IS NULL OR parent_worker_id <> id),
        CHECK ((provider_id IS NULL) = (model_id IS NULL)),
        CHECK ((session_id IS NULL) = (session_generation IS NULL)),
        CHECK ((session_id IS NULL) = (backend_instance_generation IS NULL))
      ) STRICT;

CREATE TABLE collaboration_dispatches (
        id TEXT PRIMARY KEY CHECK (
          length(id) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
        ),
        goal_id TEXT NOT NULL REFERENCES collaboration_goals(id) ON DELETE CASCADE,
        worker_id TEXT NOT NULL,
        caller_lead_session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL UNIQUE CHECK (
          length(operation_id) BETWEEN 1 AND 256 AND instr(operation_id, char(0)) = 0
        ),
        queue_item_id TEXT UNIQUE REFERENCES queue_items(id) ON DELETE RESTRICT,
        message TEXT NOT NULL CHECK (
          length(trim(message)) BETWEEN 1 AND 32000 AND instr(message, char(0)) = 0
        ),
        status TEXT NOT NULL CHECK (status IN (
          'preparing', 'queued', 'merged', 'cancelled', 'dispatch_unknown'
        )),
        merged_into_dispatch_id TEXT REFERENCES collaboration_dispatches(id) ON DELETE RESTRICT,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        FOREIGN KEY(worker_id, goal_id)
          REFERENCES collaboration_workers(id, goal_id) ON DELETE CASCADE,
        CHECK (
          (status = 'merged' AND merged_into_dispatch_id IS NOT NULL)
          OR (status <> 'merged' AND merged_into_dispatch_id IS NULL)
        )
      ) STRICT;

CREATE TABLE messaging_channels (
        id TEXT PRIMARY KEY CHECK (
          length(trim(id)) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
        ),
        channel TEXT NOT NULL CHECK (channel IN (
          'telegram', 'discord', 'dingtalk', 'feishu', 'lark', 'wecom', 'wechat', 'slack', 'imessage'
        )),
        generation INTEGER NOT NULL CHECK (generation >= 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        runtime_status TEXT NOT NULL CHECK (runtime_status IN (
          'idle', 'connecting', 'connected', 'offline', 'conflict', 'auth_loss', 'error'
        )),
        credential_reference_id TEXT CHECK (
          credential_reference_id IS NULL OR (
            length(trim(credential_reference_id)) BETWEEN 1 AND 512
            AND instr(credential_reference_id, char(0)) = 0
          )
        ),
        credential_generation TEXT CHECK (
          credential_generation IS NULL OR (
            length(credential_generation) = 64
            AND credential_generation NOT GLOB '*[^0-9a-f]*'
          )
        ),
        owner_provider_user_id TEXT CHECK (
          owner_provider_user_id IS NULL OR (
            length(trim(owner_provider_user_id)) BETWEEN 1 AND 512
            AND instr(owner_provider_user_id, char(0)) = 0
          )
        ),
        provider_account_id TEXT CHECK (
          provider_account_id IS NULL OR (
            length(trim(provider_account_id)) BETWEEN 1 AND 512
            AND instr(provider_account_id, char(0)) = 0
          )
        ),
        provider_username TEXT CHECK (
          provider_username IS NULL OR (
            length(trim(provider_username)) BETWEEN 1 AND 512
            AND instr(provider_username, char(0)) = 0
          )
        ),
        configuration_json TEXT NOT NULL CHECK (length(configuration_json) BETWEEN 2 AND 65536),
        cursor TEXT CHECK (
          cursor IS NULL OR (length(cursor) BETWEEN 1 AND 4096 AND instr(cursor, char(0)) = 0)
        ),
        error_code TEXT CHECK (
          error_code IS NULL OR (
            length(error_code) BETWEEN 1 AND 64 AND error_code NOT GLOB '*[^a-z0-9_]*'
          )
        ),
        error_summary TEXT CHECK (
          error_summary IS NULL OR (
            length(trim(error_summary)) BETWEEN 1 AND 512 AND instr(error_summary, char(0)) = 0
          )
        ),
        last_connected_at INTEGER CHECK (last_connected_at IS NULL OR last_connected_at >= 0),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK ((credential_reference_id IS NULL) = (credential_generation IS NULL)),
        CHECK (
          credential_reference_id IS NOT NULL
          OR (enabled = 0 AND runtime_status = 'idle' AND cursor IS NULL)
        ),
        CHECK (runtime_status <> 'idle' OR credential_reference_id IS NULL),
        CHECK (runtime_status <> 'offline' OR credential_reference_id IS NOT NULL),
        CHECK ((error_code IS NULL) = (error_summary IS NULL))
      ) STRICT;

CREATE TABLE messaging_routes (
        scope_key TEXT PRIMARY KEY CHECK (
          length(scope_key) BETWEEN 1 AND 768 AND instr(scope_key, char(0)) = 0
        ),
        connection_id TEXT UNIQUE REFERENCES messaging_channels(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,
        backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE RESTRICT,
        provider_id TEXT CHECK (
          provider_id IS NULL OR (length(provider_id) BETWEEN 1 AND 512 AND instr(provider_id, char(0)) = 0)
        ),
        model_id TEXT CHECK (
          model_id IS NULL OR (length(model_id) BETWEEN 1 AND 512 AND instr(model_id, char(0)) = 0)
        ),
        effort TEXT CHECK (
          effort IS NULL OR (length(effort) BETWEEN 1 AND 128 AND instr(effort, char(0)) = 0)
        ),
        fast_mode INTEGER NOT NULL CHECK (fast_mode IN (0, 1, 2)),
        permission_mode TEXT NOT NULL CHECK (permission_mode IN ('ask', 'acceptEdits', 'auto', 'bypassPermissions')),
        plan_mode INTEGER NOT NULL CHECK (plan_mode IN (0, 1)),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (
          (scope_key = 'global' AND connection_id IS NULL)
          OR (connection_id IS NOT NULL AND scope_key = 'connection:' || connection_id)
        )
      ) STRICT;

CREATE TABLE messaging_conversations (
        id TEXT PRIMARY KEY CHECK (
          length(trim(id)) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
        ),
        connection_id TEXT NOT NULL REFERENCES messaging_channels(id) ON DELETE RESTRICT,
        channel_generation INTEGER NOT NULL CHECK (channel_generation >= 1),
        provider_conversation_id TEXT NOT NULL CHECK (
          length(provider_conversation_id) BETWEEN 1 AND 512 AND instr(provider_conversation_id, char(0)) = 0
        ),
        provider_thread_id TEXT NOT NULL CHECK (
          length(provider_thread_id) <= 512 AND instr(provider_thread_id, char(0)) = 0
        ),
        conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('direct', 'group', 'channel')),
        status TEXT NOT NULL CHECK (status IN ('observed', 'active', 'retired')),
        session_id TEXT REFERENCES product_sessions(id) ON DELETE RESTRICT,
        session_generation INTEGER CHECK (session_generation IS NULL OR session_generation >= 0),
        partner_id TEXT,
        partner_binding_revision INTEGER CHECK (partner_binding_revision IS NULL OR partner_binding_revision >= 1),
        route_scope_key TEXT REFERENCES messaging_routes(scope_key) ON DELETE RESTRICT,
        target_id TEXT REFERENCES targets(id) ON DELETE RESTRICT,
        backend_id TEXT REFERENCES backends(id) ON DELETE RESTRICT,
        provider_id TEXT,
        model_id TEXT,
        effort TEXT,
        fast_mode INTEGER CHECK (fast_mode IS NULL OR fast_mode IN (0, 1, 2)),
        permission_mode TEXT CHECK (
          permission_mode IS NULL OR permission_mode IN ('ask', 'acceptEdits', 'auto', 'bypassPermissions')
        ),
        plan_mode INTEGER CHECK (plan_mode IS NULL OR plan_mode IN (0, 1)),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        retired_at INTEGER CHECK (retired_at IS NULL OR retired_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(connection_id, channel_generation, provider_conversation_id, provider_thread_id),
        CHECK (
          status <> 'observed' OR (
            session_id IS NULL AND session_generation IS NULL AND route_scope_key IS NULL
            AND target_id IS NULL AND backend_id IS NULL AND provider_id IS NULL
            AND model_id IS NULL AND effort IS NULL AND fast_mode IS NULL
            AND permission_mode IS NULL AND plan_mode IS NULL
          )
        ),
        CHECK (
          status <> 'active' OR (
            session_id IS NOT NULL AND session_generation IS NOT NULL AND (route_scope_key IS NOT NULL OR partner_id IS NOT NULL)
            AND target_id IS NOT NULL AND backend_id IS NOT NULL AND fast_mode IS NOT NULL
            AND permission_mode IS NOT NULL AND plan_mode IS NOT NULL AND retired_at IS NULL
          )
        ),
        CHECK ((partner_id IS NULL) = (partner_binding_revision IS NULL)),
        CHECK (status = 'retired' OR retired_at IS NULL)
      ) STRICT;
CREATE INDEX messaging_conversations_session_idx ON messaging_conversations(session_id);

CREATE TABLE messaging_poll_batches (
        connection_id TEXT PRIMARY KEY REFERENCES messaging_channels(id) ON DELETE CASCADE,
        channel_generation INTEGER NOT NULL CHECK (channel_generation >= 1),
        next_cursor TEXT NOT NULL,
        updates_json TEXT NOT NULL CHECK (json_valid(updates_json) AND json_type(updates_json) = 'array')
      ) STRICT;

CREATE TABLE messaging_inbound_requests (
        id TEXT PRIMARY KEY CHECK (
          length(trim(id)) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
        ),
        connection_id TEXT NOT NULL REFERENCES messaging_channels(id) ON DELETE RESTRICT,
        channel_generation INTEGER NOT NULL CHECK (channel_generation >= 1),
        conversation_id TEXT REFERENCES messaging_conversations(id) ON DELETE RESTRICT,
        provider_message_id TEXT CHECK (
          provider_message_id IS NULL OR (
            length(provider_message_id) BETWEEN 1 AND 512 AND instr(provider_message_id, char(0)) = 0
          )
        ),
        body_hash TEXT NOT NULL CHECK (body_hash GLOB 'sha256:*' AND length(body_hash) = 71),
        protected_content INTEGER NOT NULL CHECK (protected_content IN (0, 1)),
        status TEXT NOT NULL CHECK (status IN (
          'preparing', 'queued', 'completed', 'failed', 'cancelled', 'dispatch_unknown'
        )),
        operation_id TEXT UNIQUE REFERENCES operations(id) ON DELETE RESTRICT,
        run_id TEXT UNIQUE REFERENCES runs(id) ON DELETE RESTRICT,
        attempt_id TEXT UNIQUE REFERENCES attempts(id) ON DELETE RESTRICT,
        queue_item_id TEXT UNIQUE REFERENCES queue_items(id) ON DELETE RESTRICT,
        error_code TEXT CHECK (
          error_code IS NULL OR (
            length(error_code) BETWEEN 1 AND 64 AND error_code NOT GLOB '*[^a-z0-9_]*'
          )
        ),
        occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
        received_at INTEGER NOT NULL CHECK (received_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= received_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (
          (operation_id IS NULL AND run_id IS NULL AND attempt_id IS NULL AND queue_item_id IS NULL)
          OR (operation_id IS NOT NULL AND run_id IS NOT NULL AND attempt_id IS NOT NULL AND queue_item_id IS NOT NULL)
        ),
        CHECK (status IN ('preparing', 'cancelled', 'dispatch_unknown') OR queue_item_id IS NOT NULL)
      ) STRICT;

CREATE TABLE messaging_inbound_request_keys (
        connection_id TEXT NOT NULL REFERENCES messaging_channels(id) ON DELETE RESTRICT,
        channel_generation INTEGER NOT NULL CHECK (channel_generation >= 1),
        provider_request_id TEXT NOT NULL CHECK (
          length(provider_request_id) BETWEEN 1 AND 512 AND instr(provider_request_id, char(0)) = 0
        ),
        request_id TEXT NOT NULL REFERENCES messaging_inbound_requests(id) ON DELETE CASCADE,
        body_hash TEXT NOT NULL CHECK (body_hash GLOB 'sha256:*' AND length(body_hash) = 71),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(connection_id, channel_generation, provider_request_id)
      ) STRICT;

CREATE TABLE messaging_request_artifacts (
        request_id TEXT NOT NULL REFERENCES messaging_inbound_requests(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 63),
        artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(request_id, ordinal),
        UNIQUE(request_id, artifact_id)
      ) STRICT;

CREATE TABLE messaging_conversation_contexts (
        conversation_id TEXT PRIMARY KEY
          REFERENCES messaging_conversations(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL REFERENCES messaging_channels(id) ON DELETE RESTRICT,
        material_generation TEXT NOT NULL CHECK (
          length(material_generation) = 64
          AND material_generation NOT GLOB '*[^0-9a-f]*'
        ),
        source_kind TEXT NOT NULL CHECK (source_kind IN ('request', 'interaction')),
        source_id TEXT NOT NULL CHECK (
          length(trim(source_id)) BETWEEN 1 AND 256 AND instr(source_id, char(0)) = 0
        ),
        algorithm TEXT NOT NULL CHECK (algorithm = 'aes-256-gcm'),
        nonce TEXT NOT NULL CHECK (length(nonce) = 16),
        ciphertext TEXT NOT NULL CHECK (length(ciphertext) BETWEEN 4 AND 21848),
        tag TEXT NOT NULL CHECK (length(tag) = 24),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE messaging_conversation_context_sources (
        source_kind TEXT NOT NULL CHECK (source_kind IN ('request', 'interaction')),
        source_id TEXT NOT NULL CHECK (
          length(trim(source_id)) BETWEEN 1 AND 256 AND instr(source_id, char(0)) = 0
        ),
        connection_id TEXT NOT NULL REFERENCES messaging_channels(id) ON DELETE RESTRICT,
        material_generation TEXT NOT NULL CHECK (
          length(material_generation) = 64
          AND material_generation NOT GLOB '*[^0-9a-f]*'
        ),
        conversation_id TEXT NOT NULL
          REFERENCES messaging_conversations(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(source_kind, source_id)
      ) STRICT;

CREATE TABLE messaging_group_observations (
        conversation_id TEXT NOT NULL REFERENCES messaging_conversations(id) ON DELETE CASCADE,
        provider_message_id TEXT NOT NULL CHECK (
          length(provider_message_id) BETWEEN 1 AND 512 AND instr(provider_message_id, char(0)) = 0
        ),
        provider_user_id TEXT NOT NULL CHECK (
          length(provider_user_id) BETWEEN 1 AND 512 AND instr(provider_user_id, char(0)) = 0
        ),
        display_name TEXT NOT NULL CHECK (
          length(display_name) BETWEEN 1 AND 512 AND instr(display_name, char(0)) = 0
        ),
        username TEXT CHECK (
          username IS NULL OR (length(username) BETWEEN 1 AND 512 AND instr(username, char(0)) = 0)
        ),
        is_bot INTEGER NOT NULL CHECK (is_bot IN (0, 1)),
        text TEXT NOT NULL CHECK (length(text) <= 65536 AND instr(text, char(0)) = 0),
        attachment_names_json TEXT NOT NULL CHECK (length(attachment_names_json) BETWEEN 2 AND 8192),
        occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(conversation_id, provider_message_id)
      ) STRICT;

CREATE TABLE messaging_deliveries (
        id TEXT PRIMARY KEY CHECK (
          length(trim(id)) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
        ),
        connection_id TEXT NOT NULL REFERENCES messaging_channels(id) ON DELETE RESTRICT,
        channel_generation INTEGER NOT NULL CHECK (channel_generation >= 1),
        conversation_id TEXT NOT NULL REFERENCES messaging_conversations(id) ON DELETE RESTRICT,
        dedupe_key TEXT NOT NULL CHECK (
          length(dedupe_key) BETWEEN 1 AND 512 AND instr(dedupe_key, char(0)) = 0
        ),
        kind TEXT NOT NULL CHECK (kind IN ('text', 'file', 'reaction', 'interaction', 'notice')),
        part_index INTEGER NOT NULL CHECK (part_index >= 0),
        part_count INTEGER NOT NULL CHECK (part_count >= 1 AND part_index < part_count),
        payload_hash TEXT NOT NULL CHECK (payload_hash GLOB 'sha256:*' AND length(payload_hash) = 71),
        payload_json TEXT NOT NULL CHECK (length(payload_json) BETWEEN 2 AND 131072),
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'dispatching', 'sent', 'failed', 'cancelled', 'unknown'
        )),
        available_at INTEGER NOT NULL CHECK (available_at >= 0),
        attempts INTEGER NOT NULL CHECK (attempts >= 0),
        claim_token TEXT,
        claimed_at INTEGER,
        provider_message_id TEXT CHECK (
          provider_message_id IS NULL OR (
            length(provider_message_id) BETWEEN 1 AND 512 AND instr(provider_message_id, char(0)) = 0
          )
        ),
        error_code TEXT CHECK (
          error_code IS NULL OR (
            length(error_code) BETWEEN 1 AND 64 AND error_code NOT GLOB '*[^a-z0-9_]*'
          )
        ),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(connection_id, channel_generation, dedupe_key, part_index),
        CHECK ((status = 'dispatching') = (claim_token IS NOT NULL AND claimed_at IS NOT NULL)),
        CHECK (status = 'sent' OR provider_message_id IS NULL)
      ) STRICT;

CREATE TABLE messaging_interactions (
        id TEXT PRIMARY KEY CHECK (
          length(trim(id)) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
        ),
        connection_id TEXT NOT NULL REFERENCES messaging_channels(id) ON DELETE RESTRICT,
        channel_generation INTEGER NOT NULL CHECK (channel_generation >= 1),
        conversation_id TEXT NOT NULL REFERENCES messaging_conversations(id) ON DELETE RESTRICT,
        provider_request_id TEXT NOT NULL CHECK (
          length(provider_request_id) BETWEEN 1 AND 512 AND instr(provider_request_id, char(0)) = 0
        ),
        provider_interaction_id TEXT NOT NULL CHECK (
          length(provider_interaction_id) BETWEEN 1 AND 512 AND instr(provider_interaction_id, char(0)) = 0
        ),
        provider_message_id TEXT NOT NULL CHECK (
          length(provider_message_id) BETWEEN 1 AND 512 AND instr(provider_message_id, char(0)) = 0
        ),
        action_hash TEXT NOT NULL CHECK (action_hash GLOB 'sha256:*' AND length(action_hash) = 71),
        payload_json TEXT NOT NULL CHECK (length(payload_json) BETWEEN 2 AND 65536),
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'claimed', 'completed', 'failed', 'expired', 'duplicate', 'unknown'
        )),
        claim_token TEXT,
        claimed_at INTEGER,
        expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
        outcome_code TEXT CHECK (
          outcome_code IS NULL OR (
            length(outcome_code) BETWEEN 1 AND 64 AND outcome_code NOT GLOB '*[^a-z0-9_]*'
          )
        ),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(connection_id, channel_generation, provider_request_id),
        UNIQUE(connection_id, channel_generation, provider_interaction_id),
        CHECK ((status = 'claimed') = (claim_token IS NOT NULL AND claimed_at IS NOT NULL))
      ) STRICT;

CREATE TABLE session_reset_boundaries (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
        reset_operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
        cleared_through_event_cursor INTEGER NOT NULL CHECK (cleared_through_event_cursor >= 0),
        cleared_through_run_rowid INTEGER NOT NULL CHECK (cleared_through_run_rowid >= 0),
        cleared_through_queue_rowid INTEGER NOT NULL CHECK (cleared_through_queue_rowid >= 0),
        cleared_through_interaction_rowid INTEGER NOT NULL CHECK (cleared_through_interaction_rowid >= 0),
        cleared_through_artifact_rowid INTEGER NOT NULL CHECK (cleared_through_artifact_rowid >= 0),
        cleared_through_tool_lease_rowid INTEGER NOT NULL CHECK (cleared_through_tool_lease_rowid >= 0),
        generation INTEGER NOT NULL CHECK (generation >= 1),
        reset_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE TABLE session_runtime_policies (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
        review_run_id TEXT NOT NULL UNIQUE,
        policy TEXT NOT NULL CHECK (policy = 'review_read_only'),
        source_lease_fencing_token INTEGER NOT NULL CHECK (source_lease_fencing_token >= 1),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        FOREIGN KEY(review_run_id, session_id)
          REFERENCES review_runs(id, reviewer_session_id) ON DELETE CASCADE
      ) STRICT;

CREATE TABLE session_worktrees (
        session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE RESTRICT,
        lease_id TEXT NOT NULL UNIQUE CHECK (
          length(lease_id) BETWEEN 1 AND 256 AND instr(lease_id, char(0)) = 0
        ),
        workspace_id TEXT NOT NULL UNIQUE CHECK (
          length(workspace_id) BETWEEN 1 AND 256 AND instr(workspace_id, char(0)) = 0
        ),
        working_path TEXT NOT NULL CHECK (
          length(working_path) BETWEEN 1 AND 32768 AND instr(working_path, char(0)) = 0
        ),
        repository_root TEXT NOT NULL CHECK (
          length(repository_root) BETWEEN 1 AND 32768 AND instr(repository_root, char(0)) = 0
        ),
        branch TEXT NOT NULL CHECK (
          length(branch) BETWEEN 1 AND 1024 AND instr(branch, char(0)) = 0
        ),
        source_ref TEXT NOT NULL CHECK (
          length(source_ref) BETWEEN 1 AND 1024 AND instr(source_ref, char(0)) = 0
        ),
        source_commit TEXT NOT NULL CHECK (
          length(source_commit) BETWEEN 40 AND 64
          AND source_commit NOT GLOB '*[^a-f0-9]*'
        ),
        source_strategy TEXT NOT NULL CHECK (source_strategy IN (
          'explicit', 'remote_default_refreshed', 'remote_default_local',
          'current_branch', 'local_default', 'head'
        )),
        source_refreshed INTEGER NOT NULL CHECK (source_refreshed IN (0, 1)),
        source_remote TEXT CHECK (
          source_remote IS NULL OR (
            length(source_remote) BETWEEN 1 AND 128
            AND source_remote NOT GLOB '*[^A-Za-z0-9._-]*'
          )
        ),
        remote_authority_json TEXT CHECK (
          remote_authority_json IS NULL OR length(remote_authority_json) BETWEEN 2 AND 32768
        ),
        remote_target_id TEXT REFERENCES targets(id) ON DELETE RESTRICT,
        remote_target_revision INTEGER CHECK (remote_target_revision IS NULL OR remote_target_revision >= 1),
        remote_manifest_id TEXT CHECK (
          remote_manifest_id IS NULL OR length(remote_manifest_id) BETWEEN 1 AND 256
        ),
        state TEXT NOT NULL CHECK (state IN ('active', 'preserved')),
        acquired_at INTEGER NOT NULL CHECK (acquired_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= acquired_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (
          (remote_authority_json IS NULL AND remote_target_id IS NULL
            AND remote_target_revision IS NULL AND remote_manifest_id IS NULL)
          OR
          (remote_authority_json IS NOT NULL AND remote_target_id IS NOT NULL
            AND remote_target_revision IS NOT NULL AND remote_manifest_id IS NOT NULL)
        )
      ) STRICT;

CREATE UNIQUE INDEX session_worktrees_remote_manifest_idx
        ON session_worktrees(remote_target_id, remote_manifest_id)
        WHERE remote_manifest_id IS NOT NULL;

CREATE TABLE maintenance_scans (
        id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 256),
        kind TEXT NOT NULL CHECK (kind IN ('history', 'artifact')),
        fingerprint TEXT,
        state TEXT NOT NULL CHECK (state IN ('available', 'claimed', 'expired')),
        payload_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        CHECK (fingerprint IS NULL OR length(trim(fingerprint)) BETWEEN 1 AND 256)
      ) STRICT;

CREATE INDEX maintenance_scans_expiry_idx
        ON maintenance_scans(kind, state, expires_at);

CREATE TABLE maintenance_jobs (
        id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 256),
        kind TEXT NOT NULL CHECK (kind IN ('history', 'artifact')),
        scan_id TEXT NOT NULL REFERENCES maintenance_scans(id) ON DELETE RESTRICT,
        status TEXT NOT NULL CHECK (status IN (
          'running', 'completed', 'scan_expired', 'storage_changed', 'cancelled', 'failed'
        )),
        phase TEXT NOT NULL CHECK (length(trim(phase)) BETWEEN 1 AND 64),
        percent INTEGER NOT NULL CHECK (percent BETWEEN 0 AND 100),
        cancellable INTEGER NOT NULL CHECK (cancellable IN (0, 1)),
        cancel_requested INTEGER NOT NULL CHECK (cancel_requested IN (0, 1)),
        payload_json TEXT NOT NULL,
        result_json TEXT,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        UNIQUE(kind, scan_id)
      ) STRICT;

CREATE UNIQUE INDEX maintenance_one_running_job_idx
        ON maintenance_jobs(status) WHERE status = 'running';

CREATE INDEX maintenance_jobs_kind_updated_idx
        ON maintenance_jobs(kind, updated_at DESC, id);

CREATE TABLE maintenance_effects (
        job_id TEXT NOT NULL REFERENCES maintenance_jobs(id) ON DELETE CASCADE,
        id TEXT NOT NULL CHECK (length(trim(id)) BETWEEN 1 AND 256),
        kind TEXT NOT NULL CHECK (kind IN (
          'history_binding', 'history_external', 'artifact_blob', 'artifact_temporary'
        )),
        state TEXT NOT NULL CHECK (state IN (
          'pending', 'claimed', 'prepared', 'quarantined', 'completed', 'skipped', 'unknown'
        )),
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
        PRIMARY KEY(job_id, id)
      ) STRICT;

CREATE INDEX maintenance_effects_state_idx
        ON maintenance_effects(job_id, state, id);

CREATE TABLE settings (
        scope_type TEXT NOT NULL CHECK (scope_type IN ('service', 'connection', 'backend', 'target', 'session')),
        scope_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(scope_type, scope_id, key)
      ) STRICT;

CREATE TABLE store_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision INTEGER NOT NULL CHECK (revision >= 0)
      ) STRICT;

CREATE TABLE targets (
        id TEXT PRIMARY KEY,
        backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE RESTRICT,
        display_name TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        managed INTEGER NOT NULL CHECK (managed IN (0, 1)),
        trusted INTEGER NOT NULL CHECK (trusted IN (0, 1)),
        metadata_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1)
      , remote_location_kind TEXT CHECK (
        remote_location_kind IS NULL OR remote_location_kind IN ('ssh', 'device_peer')
      ), remote_host_target_id TEXT REFERENCES targets(id) ON DELETE RESTRICT, remote_host_id TEXT CHECK (
        remote_host_id IS NULL OR (
          length(trim(remote_host_id)) BETWEEN 1 AND 256
          AND instr(remote_host_id, char(0)) = 0
          AND instr(remote_host_id, '*') = 0
          AND instr(remote_host_id, '?') = 0
          AND substr(remote_host_id, 1, 1) <> '!'
        )
      ), remote_controller_device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT,
      remote_target_device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT, remote_workspace_root TEXT CHECK (
        remote_workspace_root IS NULL OR (
          length(remote_workspace_root) BETWEEN 1 AND 16384
          AND instr(remote_workspace_root, char(0)) = 0
          AND instr(remote_workspace_root, char(10)) = 0
          AND instr(remote_workspace_root, char(13)) = 0
        )
      )) STRICT;

CREATE TABLE tool_fence_counters (
        tool_id TEXT PRIMARY KEY,
        last_token INTEGER NOT NULL CHECK (last_token >= 0)
      ) STRICT;

CREATE TABLE tool_leases (
        id TEXT PRIMARY KEY,
        tool_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1),
        state TEXT NOT NULL CHECK (state IN ('active', 'released', 'revoked', 'expired')),
        expires_at INTEGER NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        released_at INTEGER,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(tool_id, fencing_token)
      ) STRICT;

CREATE TABLE usage_daily_ledger (
        owner_id TEXT NOT NULL CHECK (
          length(trim(owner_id)) BETWEEN 1 AND 256
          AND instr(owner_id, char(0)) = 0
          AND instr(owner_id, char(10)) = 0
          AND instr(owner_id, char(13)) = 0
        ),
        session_id TEXT NOT NULL CHECK (
          length(trim(session_id)) BETWEEN 1 AND 256
          AND instr(session_id, char(0)) = 0
        ),
        generation INTEGER NOT NULL CHECK (generation >= 0),
        backend_id TEXT NOT NULL CHECK (
          length(trim(backend_id)) BETWEEN 1 AND 256
          AND instr(backend_id, char(0)) = 0
        ),
        provider_id TEXT NOT NULL CHECK (
          length(provider_id) <= 512 AND instr(provider_id, char(0)) = 0
        ),
        model_id TEXT NOT NULL CHECK (
          length(model_id) <= 512 AND instr(model_id, char(0)) = 0
        ),
        day TEXT NOT NULL CHECK (length(day) = 10),
        input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
        output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
        cache_read_tokens INTEGER NOT NULL CHECK (cache_read_tokens >= 0),
        cache_write_tokens INTEGER NOT NULL CHECK (cache_write_tokens >= 0),
        total_tokens INTEGER NOT NULL CHECK (total_tokens >= 0),
        cost_micros INTEGER NOT NULL CHECK (cost_micros >= 0),
        currency_code TEXT NOT NULL CHECK (
          length(currency_code) BETWEEN 3 AND 8
          AND currency_code = upper(currency_code)
        ),
        cost_complete INTEGER NOT NULL CHECK (cost_complete IN (0, 1)),
        estimated INTEGER NOT NULL CHECK (estimated IN (0, 1)),
        first_measured_at INTEGER NOT NULL CHECK (first_measured_at >= 0),
        last_measured_at INTEGER NOT NULL CHECK (last_measured_at >= first_measured_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(owner_id, session_id, generation, backend_id, provider_id, model_id, day, currency_code)
      ) STRICT;

CREATE TABLE usage_session_cursors (
        owner_id TEXT NOT NULL CHECK (
          length(trim(owner_id)) BETWEEN 1 AND 256
          AND instr(owner_id, char(0)) = 0
          AND instr(owner_id, char(10)) = 0
          AND instr(owner_id, char(13)) = 0
        ),
        session_id TEXT NOT NULL CHECK (
          length(trim(session_id)) BETWEEN 1 AND 256
          AND instr(session_id, char(0)) = 0
        ),
        source_id TEXT NOT NULL CHECK (
          length(trim(source_id)) BETWEEN 1 AND 512
          AND instr(source_id, char(0)) = 0
          AND instr(source_id, char(10)) = 0
          AND instr(source_id, char(13)) = 0
        ),
        generation INTEGER NOT NULL CHECK (generation >= 0),
        backend_id TEXT NOT NULL CHECK (
          length(trim(backend_id)) BETWEEN 1 AND 256
          AND instr(backend_id, char(0)) = 0
        ),
        provider_id TEXT NOT NULL CHECK (
          length(provider_id) <= 512 AND instr(provider_id, char(0)) = 0
        ),
        model_id TEXT NOT NULL CHECK (
          length(model_id) <= 512 AND instr(model_id, char(0)) = 0
        ),
        input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
        output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
        cache_read_tokens INTEGER NOT NULL CHECK (cache_read_tokens >= 0),
        cache_write_tokens INTEGER NOT NULL CHECK (cache_write_tokens >= 0),
        total_tokens INTEGER NOT NULL CHECK (total_tokens >= 0),
        reported_cost_micros INTEGER CHECK (
          reported_cost_micros IS NULL OR reported_cost_micros >= 0
        ),
        cache_write_1h_tokens INTEGER CHECK (
          cache_write_1h_tokens IS NULL OR (cache_write_1h_tokens >= 0 AND cache_write_1h_tokens <= cache_write_tokens)
        ),
        measured_at INTEGER NOT NULL CHECK (measured_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(owner_id, session_id, source_id)
      ) STRICT;

CREATE TABLE schedule_deletion_cleanups (
        operation_id TEXT PRIMARY KEY CHECK (
          length(trim(operation_id)) BETWEEN 1 AND 256
          AND instr(operation_id, char(0)) = 0
        ),
        schedule_id TEXT NOT NULL CHECK (
          length(trim(schedule_id)) BETWEEN 1 AND 256
          AND instr(schedule_id, char(0)) = 0
        ),
        disposition TEXT NOT NULL CHECK (disposition IN ('keep', 'archive', 'delete')),
        state TEXT NOT NULL CHECK (state IN ('pending', 'completed')),
        generated_session_ids_json TEXT NOT NULL,
        occurrence_run_ids_json TEXT NOT NULL,
        inflight_count INTEGER NOT NULL CHECK (inflight_count >= 0),
        completed_session_ids_json TEXT NOT NULL,
        failures_json TEXT NOT NULL,
        project_target_id TEXT,
        project_config_id TEXT,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (
          (project_target_id IS NULL AND project_config_id IS NULL)
          OR (project_target_id IS NOT NULL AND project_config_id IS NOT NULL)
        )
      ) STRICT;

CREATE TABLE portable_replacement_cleanups (
        operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
        imported_session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE RESTRICT,
        replaced_session_id TEXT NOT NULL UNIQUE REFERENCES product_sessions(id) ON DELETE RESTRICT,
        native_state TEXT NOT NULL CHECK (native_state IN ('pending', 'dispatched', 'unknown', 'completed')),
        worktree_state TEXT NOT NULL CHECK (worktree_state IN ('pending', 'completed')),
        failure_code TEXT,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK (imported_session_id <> replaced_session_id)
      ) STRICT;

CREATE TABLE native_catalog_adoptions (
        operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
          request_operation_id TEXT UNIQUE REFERENCES operations(id) ON DELETE RESTRICT,
        session_id TEXT NOT NULL UNIQUE,
        backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE RESTRICT,
        target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,
        project_id TEXT REFERENCES targets(id) ON DELETE RESTRICT,
        project_revision INTEGER CHECK (project_revision >= 1),
        target_revision INTEGER NOT NULL CHECK (target_revision >= 1),
        backend_generation INTEGER NOT NULL CHECK (backend_generation >= 0),
        binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
        entry_json TEXT NOT NULL CHECK (json_valid(entry_json)),
        recovery_json TEXT NOT NULL CHECK (json_valid(recovery_json)),
        native_reference TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('claimed', 'unknown', 'adopted', 'absent')),
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        CHECK ((project_id IS NULL) = (project_revision IS NULL))
      ) STRICT;

CREATE UNIQUE INDEX native_catalog_adoptions_pending_reference
        ON native_catalog_adoptions(backend_id, native_reference)
        WHERE state IN ('claimed', 'unknown');

CREATE TABLE session_lifecycle_cleanups (
        operation_id TEXT PRIMARY KEY CHECK (
          length(trim(operation_id)) BETWEEN 1 AND 256
          AND instr(operation_id, char(0)) = 0
        ),
        session_id TEXT NOT NULL CHECK (
          length(trim(session_id)) BETWEEN 1 AND 256
          AND instr(session_id, char(0)) = 0
        ),
        disposition TEXT NOT NULL CHECK (disposition IN ('archive', 'delete')),
        state TEXT NOT NULL CHECK (state IN ('pending', 'completed')),
        delete_native INTEGER NOT NULL CHECK (delete_native IN (0, 1)),
        delete_artifacts INTEGER NOT NULL CHECK (delete_artifacts IN (0, 1)),
        release_worktree INTEGER NOT NULL CHECK (release_worktree IN (0, 1)),
        cleanup_git_safety INTEGER NOT NULL CHECK (cleanup_git_safety IN (0, 1)),
        close_completed INTEGER NOT NULL CHECK (close_completed IN (0, 1)),
        native_completed INTEGER NOT NULL CHECK (native_completed IN (0, 1)),
        worktree_completed INTEGER NOT NULL CHECK (worktree_completed IN (0, 1)),
        git_safety_completed INTEGER NOT NULL CHECK (git_safety_completed IN (0, 1)),
        failure_json TEXT,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1)
      ) STRICT;

CREATE UNIQUE INDEX session_lifecycle_cleanups_pending_session_idx
        ON session_lifecycle_cleanups(session_id) WHERE state = 'pending';

CREATE TABLE native_session_derivations (
        operation_id TEXT PRIMARY KEY REFERENCES operations(id) ON DELETE RESTRICT,
        body_hash TEXT NOT NULL,
        source_session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE RESTRICT,
        derived_session_id TEXT NOT NULL,
        backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE RESTRICT,
        backend_instance_generation INTEGER NOT NULL CHECK (backend_instance_generation >= 0),
        lifecycle_owner_generation INTEGER NOT NULL CHECK (
          lifecycle_owner_generation >= backend_instance_generation
        ),
        target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,
        source_session_revision INTEGER CHECK (source_session_revision IS NULL OR source_session_revision >= 1),
        target_revision INTEGER CHECK (target_revision IS NULL OR target_revision >= 1),
        derived_worktree_json TEXT CHECK (
          derived_worktree_json IS NULL OR length(derived_worktree_json) BETWEEN 2 AND 131072
        ),
        derived_worktree_digest TEXT CHECK (
          derived_worktree_digest IS NULL OR (
            length(derived_worktree_digest) = 71
            AND substr(derived_worktree_digest, 1, 7) = 'sha256:'
            AND substr(derived_worktree_digest, 8) NOT GLOB '*[^0-9a-f]*'
          )
        ),
        remote_worktree_plan_json TEXT CHECK (
          remote_worktree_plan_json IS NULL OR length(remote_worktree_plan_json) BETWEEN 2 AND 131072
        ),
        remote_worktree_plan_digest TEXT CHECK (
          remote_worktree_plan_digest IS NULL OR (
            length(remote_worktree_plan_digest) = 71
            AND substr(remote_worktree_plan_digest, 1, 7) = 'sha256:'
            AND substr(remote_worktree_plan_digest, 8) NOT GLOB '*[^0-9a-f]*'
          )
        ),
        external_lifecycle INTEGER NOT NULL CHECK (external_lifecycle IN (0, 1)),
        source_native_opaque_ref TEXT NOT NULL,
        source_native_session_id TEXT,
        source_generation INTEGER NOT NULL CHECK (source_generation >= 0),
        effective_workspace_root TEXT NOT NULL CHECK (
          length(effective_workspace_root) BETWEEN 1 AND 32768
          AND instr(effective_workspace_root, char(0)) = 0
        ),
        remote_location_kind TEXT CHECK (
          remote_location_kind IS NULL OR remote_location_kind IN ('ssh', 'device_peer')
        ),
        remote_host_target_id TEXT REFERENCES targets(id) ON DELETE RESTRICT,
        remote_host_id TEXT,
        remote_controller_device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT,
        remote_target_device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT,
        remote_workspace_root TEXT,
        native_opaque_ref TEXT COLLATE NOCASE,
        native_session_id TEXT,
        generation INTEGER CHECK (generation IS NULL OR generation >= 0),
        state TEXT NOT NULL CHECK (state IN (
          'prepared', 'recorded', 'product_adopted', 'adopted',
          'cleanup_claimed', 'workspace_cleanup_pending', 'cleaned', 'cleanup_unknown'
        )),
        cleanup_token TEXT,
        cleanup_started_at INTEGER CHECK (cleanup_started_at IS NULL OR cleanup_started_at >= 0),
        product_adopted_at INTEGER CHECK (product_adopted_at IS NULL OR product_adopted_at >= 0),
        adopted_at INTEGER CHECK (adopted_at IS NULL OR adopted_at >= 0),
        cleaned_at INTEGER CHECK (cleaned_at IS NULL OR cleaned_at >= 0),
        failure_code TEXT,
        created_at INTEGER NOT NULL CHECK (created_at >= 0),
        updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        UNIQUE(backend_id, native_opaque_ref),
        CHECK (
          (remote_location_kind IS NULL AND remote_host_target_id IS NULL AND remote_host_id IS NULL
            AND remote_controller_device_id IS NULL AND remote_target_device_id IS NULL
            AND remote_workspace_root IS NULL)
          OR
          (remote_location_kind = 'ssh' AND remote_host_target_id IS NOT NULL AND remote_host_id IS NOT NULL
            AND remote_controller_device_id IS NULL AND remote_target_device_id IS NULL
            AND remote_workspace_root IS NOT NULL
            AND substr(remote_workspace_root, 1, 1) = '/')
          OR
          (remote_location_kind = 'device_peer' AND remote_host_target_id IS NULL AND remote_host_id IS NULL
            AND remote_controller_device_id IS NOT NULL AND remote_target_device_id IS NOT NULL
            AND remote_controller_device_id <> remote_target_device_id AND remote_workspace_root IS NOT NULL)
        ),
        CHECK ((source_session_revision IS NULL) = (target_revision IS NULL)),
        CHECK ((derived_worktree_json IS NULL) = (derived_worktree_digest IS NULL)),
        CHECK ((remote_worktree_plan_json IS NULL) = (remote_worktree_plan_digest IS NULL)),
        CHECK (remote_worktree_plan_json IS NULL OR (
          external_lifecycle = 1 AND (
            (remote_location_kind = 'ssh' AND remote_host_id IS NOT NULL)
            OR
            (remote_location_kind = 'device_peer' AND remote_controller_device_id IS NOT NULL
              AND remote_target_device_id IS NOT NULL)
          )
        )),
        CHECK ((external_lifecycle = 1) = (source_session_revision IS NOT NULL)),
        CHECK ((native_opaque_ref IS NULL) = (generation IS NULL)),
        CHECK (native_opaque_ref IS NOT NULL OR native_session_id IS NULL),
        CHECK (state NOT IN ('recorded', 'product_adopted', 'adopted') OR native_opaque_ref IS NOT NULL),
        CHECK (native_opaque_ref IS NULL OR source_session_id <> derived_session_id OR generation = source_generation + 1),
        CHECK (native_opaque_ref IS NULL OR source_native_opaque_ref <> native_opaque_ref COLLATE NOCASE),
        CHECK (state <> 'cleanup_claimed' OR (cleanup_token IS NOT NULL AND cleanup_started_at IS NOT NULL)),
        CHECK (state <> 'workspace_cleanup_pending' OR (cleanup_token IS NOT NULL AND cleanup_started_at IS NOT NULL)),
        CHECK ((state IN ('product_adopted', 'adopted')) = (product_adopted_at IS NOT NULL)),
        CHECK ((state = 'adopted') = (adopted_at IS NOT NULL)),
        CHECK ((state = 'cleaned') = (cleaned_at IS NOT NULL))
      ) STRICT;

CREATE UNIQUE INDEX native_session_derivations_derived_child_idx
        ON native_session_derivations(derived_session_id)
        WHERE source_session_id <> derived_session_id;

CREATE UNIQUE INDEX native_session_derivations_product_adopted_session_idx
        ON native_session_derivations(derived_session_id)
        WHERE state = 'product_adopted';

CREATE TABLE native_binding_adoptions (
        backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE RESTRICT,
        native_opaque_ref TEXT NOT NULL COLLATE NOCASE,
        session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE RESTRICT,
        native_session_id TEXT,
        first_generation INTEGER NOT NULL CHECK (first_generation >= 0),
        adopted_at INTEGER NOT NULL CHECK (adopted_at >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        PRIMARY KEY(backend_id, native_opaque_ref, session_id)
      ) STRICT;

CREATE INDEX artifacts_session_idx
        ON artifacts(session_id, created_at DESC) WHERE deleted_at IS NULL;

CREATE INDEX artifacts_storage_key_idx ON artifacts(storage_key);

CREATE TABLE artifact_relations (
  parent_id TEXT NOT NULL REFERENCES artifacts(id),
  child_id TEXT NOT NULL REFERENCES artifacts(id),
  role TEXT NOT NULL CHECK(role = 'audio_artwork'),
  PRIMARY KEY(parent_id, role),
  CHECK(parent_id <> child_id)
) STRICT;
CREATE INDEX artifact_relations_child_idx ON artifact_relations(child_id);

CREATE INDEX attempts_run_idx ON attempts(run_id, ordinal);

CREATE INDEX connections_device_idx ON connections(device_id, paired_at, id);

CREATE INDEX device_control_relations_target_idx
        ON device_control_relations(target_device_id, controller_device_id);

CREATE INDEX diagnostics_component_idx ON diagnostics(component, created_at DESC);

CREATE INDEX diagnostics_time_idx ON diagnostics(created_at DESC);

CREATE INDEX events_revision_idx ON events(revision, global_cursor);

CREATE INDEX events_run_idx ON events(run_id, global_cursor) WHERE run_id IS NOT NULL;

CREATE INDEX events_session_cursor_idx ON events(session_id, global_cursor);

CREATE INDEX events_session_sequence_idx ON events(session_id, session_sequence);

CREATE INDEX interactions_open_idx ON interactions(session_id, created_at) WHERE status = 'open';

CREATE INDEX local_model_pull_checkpoints_owner_idx
        ON local_model_pull_checkpoints(owner_id, runtime_id, owner_generation, updated_at DESC);

CREATE INDEX local_runtime_installations_lease_idx
        ON local_runtime_installations(state, lease_expires_at)
        WHERE state = 'installing';

CREATE INDEX maker_memory_backend_idx
        ON maker_memory_entries(backend_id, kind, updated_at DESC, id)
        WHERE backend_id IS NOT NULL;

CREATE INDEX maker_memory_target_idx
        ON maker_memory_entries(target_id, kind, updated_at DESC, id);

CREATE INDEX message_embedding_jobs_dispatch_idx
        ON message_embedding_jobs(status, scheduled_at, event_cursor);

CREATE INDEX message_embedding_records_generation_idx
        ON message_embedding_records(
          provider_id, provider_generation_id, model_id, dimensions, event_cursor
        );

CREATE INDEX message_embedding_records_model_idx
        ON message_embedding_records(model_id, event_cursor);

CREATE INDEX message_event_tombstones_session_idx
        ON message_event_tombstones(session_id, deleted_at, event_id);

CREATE INDEX model_price_overrides_owner_idx
        ON model_price_overrides(owner_id, updated_at DESC, backend_id, provider_id, model_id);

CREATE INDEX operations_connection_idx ON operations(connection_id, created_at DESC);

CREATE INDEX operations_pending_effect_idx
        ON operations(status, completion_mode, created_at, id)
        WHERE status = 'started' AND completion_mode = 'external_effect';

CREATE INDEX pairings_expiry_idx ON pairings(expires_at) WHERE consumed_at IS NULL;

CREATE INDEX queue_dispatch_idx ON queue_items(state, created_at, id);

CREATE UNIQUE INDEX queue_operation_idx ON queue_items(operation_id);

CREATE INDEX queue_session_idx ON queue_items(session_id, created_at, id);

CREATE INDEX queue_session_position_idx ON queue_items(session_id, position, created_at, id);

CREATE INDEX remote_hosts_credential_reference_idx
        ON remote_hosts(owner_id, credential_reference_id)
        WHERE credential_reference_id IS NOT NULL;

CREATE INDEX remote_hosts_owner_target_idx
        ON remote_hosts(owner_id, target_id, updated_at DESC, host_id);

CREATE INDEX review_runs_reviewer_idx ON review_runs(reviewer_session_id, created_at DESC, id)
        WHERE reviewer_session_id IS NOT NULL;

CREATE INDEX review_runs_running_idx ON review_runs(created_at, id) WHERE state = 'running';

CREATE INDEX review_runs_source_idx ON review_runs(source_session_id, created_at DESC, id);

CREATE UNIQUE INDEX review_source_leases_active_source_idx
        ON review_source_leases(source_session_id) WHERE state = 'active';

CREATE INDEX runs_active_idx ON runs(state, created_at) WHERE state IN ('queued', 'running', 'waiting', 'retrying', 'dispatch_unknown');

CREATE UNIQUE INDEX runs_parent_once_idx ON runs(parent_run_id) WHERE parent_run_id IS NOT NULL;

CREATE INDEX runs_session_idx ON runs(session_id, created_at DESC);

CREATE INDEX schedule_history_idx
        ON schedule_run_history(schedule_id, fired_at DESC);

CREATE UNIQUE INDEX schedule_history_run_idx
        ON schedule_run_history(run_id);

CREATE INDEX schedule_history_session_idx
        ON schedule_run_history(session_id, fired_at DESC)
        WHERE session_id IS NOT NULL;

CREATE INDEX schedule_runtime_occurrences_schedule_idx
        ON schedule_runtime_occurrences(schedule_id, started_at, run_id);

CREATE INDEX schedule_runtime_occurrences_stale_idx
        ON schedule_runtime_occurrences(lease_expires_at, run_id);

CREATE INDEX schedules_due_idx ON schedules(enabled, next_run_at) WHERE enabled = 1;

CREATE INDEX session_attention_unread_idx
        ON session_attention(unread, kind, updated_at DESC) WHERE unread = 1;

CREATE INDEX session_context_rebuilds_dispatch_idx
        ON session_context_rebuilds(state, updated_at, session_id);

CREATE INDEX session_context_rebuilds_source_run_idx
        ON session_context_rebuilds(source_run_id)
        WHERE source_run_id IS NOT NULL;

CREATE UNIQUE INDEX session_objectives_pending_queue_idx
        ON session_objectives(pending_queue_item_id) WHERE pending_queue_item_id IS NOT NULL;

CREATE UNIQUE INDEX session_objectives_pending_run_idx
        ON session_objectives(pending_run_id) WHERE pending_run_id IS NOT NULL;

CREATE INDEX session_objectives_status_idx
        ON session_objectives(status, updated_at, session_id);

CREATE UNIQUE INDEX collaboration_goals_active_lead_idx
        ON collaboration_goals(lead_session_id) WHERE status = 'active';

CREATE INDEX collaboration_goals_status_idx
        ON collaboration_goals(status, updated_at DESC, id);

CREATE UNIQUE INDEX collaboration_workers_focused_goal_idx
        ON collaboration_workers(goal_id) WHERE focused = 1 AND status <> 'archived';

CREATE INDEX collaboration_workers_goal_status_idx
        ON collaboration_workers(goal_id, status, updated_at DESC, id);

CREATE INDEX collaboration_workers_capacity_idx
        ON collaboration_workers(runtime_released, status, updated_at, id)
        WHERE status NOT IN ('archived', 'stopped');

CREATE INDEX collaboration_dispatches_worker_idx
        ON collaboration_dispatches(worker_id, created_at, id);

CREATE INDEX collaboration_dispatches_recovery_idx
        ON collaboration_dispatches(status, updated_at, id)
        WHERE status IN ('preparing', 'queued', 'dispatch_unknown');

CREATE INDEX messaging_channels_runtime_idx
        ON messaging_channels(enabled, runtime_status, updated_at, id);

CREATE INDEX messaging_conversations_connection_idx
        ON messaging_conversations(connection_id, channel_generation, status, updated_at, id);

CREATE INDEX messaging_inbound_requests_recovery_idx
        ON messaging_inbound_requests(status, updated_at, id)
        WHERE status IN ('preparing', 'queued', 'dispatch_unknown');

CREATE INDEX messaging_conversation_contexts_connection_idx
        ON messaging_conversation_contexts(connection_id, material_generation, updated_at);

CREATE INDEX messaging_conversation_context_sources_connection_idx
        ON messaging_conversation_context_sources(connection_id, material_generation, conversation_id);

CREATE INDEX messaging_group_observations_history_idx
        ON messaging_group_observations(conversation_id, occurred_at DESC, provider_message_id DESC);

CREATE INDEX messaging_deliveries_pending_idx
        ON messaging_deliveries(connection_id, channel_generation, status, available_at, created_at, id);

CREATE INDEX messaging_interactions_recovery_idx
        ON messaging_interactions(status, expires_at, updated_at, id)
        WHERE status IN ('pending', 'claimed', 'unknown');

CREATE INDEX session_worktrees_state_idx
        ON session_worktrees(state, updated_at DESC, session_id);

CREATE UNIQUE INDEX sessions_live_native_binding_idx
        ON product_sessions(backend_id, native_opaque_ref COLLATE NOCASE)
        WHERE deleted_at IS NULL;

CREATE INDEX sessions_navigation_idx ON product_sessions(archived, pinned DESC, updated_at DESC)
        WHERE deleted_at IS NULL;

CREATE INDEX sessions_pinned_summary_idx
        ON product_sessions(pinned, archived, summary_updated_at, updated_at DESC)
        WHERE deleted_at IS NULL AND pinned = 1;

CREATE INDEX sessions_project_idx
        ON product_sessions(project_id, updated_at DESC)
        WHERE deleted_at IS NULL;

CREATE INDEX sessions_remote_host_idx
        ON product_sessions(remote_host_target_id, remote_host_id, updated_at DESC)
        WHERE remote_location_kind = 'ssh';

CREATE INDEX sessions_remote_device_idx
        ON product_sessions(remote_controller_device_id, remote_target_device_id, updated_at DESC)
        WHERE remote_location_kind = 'device_peer';

CREATE INDEX sessions_target_idx ON product_sessions(target_id, updated_at DESC);

CREATE INDEX native_history_identity_lookup_idx
        ON native_history_event_identities(session_id, binding_fingerprint, entry_id, event_cursor);

CREATE INDEX native_history_marker_cursor_idx
        ON native_history_current_markers(event_cursor);

CREATE INDEX targets_backend_idx ON targets(backend_id);

CREATE INDEX targets_remote_host_idx ON targets(remote_host_target_id, remote_host_id)
        WHERE remote_location_kind = 'ssh';

CREATE INDEX targets_remote_device_idx ON targets(remote_controller_device_id, remote_target_device_id)
        WHERE remote_location_kind = 'device_peer';

CREATE INDEX tool_leases_active_idx ON tool_leases(tool_id, expires_at) WHERE state = 'active';

CREATE INDEX usage_daily_owner_day_idx
        ON usage_daily_ledger(owner_id, day, provider_id, model_id);

CREATE INDEX usage_daily_provider_idx
        ON usage_daily_ledger(owner_id, provider_id, day, model_id);

CREATE INDEX usage_session_cursors_provider_idx
        ON usage_session_cursors(owner_id, provider_id, measured_at DESC);

CREATE TRIGGER enqueue_visible_message_embedding
      AFTER INSERT ON events
      WHEN (
          (
            json_extract(NEW.payload_json, '$.payload.type') = 'message_complete'
            AND json_extract(NEW.payload_json, '$.payload.role') IN ('user', 'assistant')
            AND json_extract(NEW.payload_json, '$.payload.automaticContinuation') IS NULL
            AND json_extract(NEW.payload_json, '$.payload.objectiveContinuation') IS NULL
            AND json_extract(NEW.payload_json, '$.payload.inputHandoffContinuation') IS NULL
          )
          OR (
            json_extract(NEW.payload_json, '$.payload.type') = 'interaction_opened'
            AND json_extract(NEW.payload_json, '$.payload.interaction.kind') IN ('question', 'plan_review')
          )
        )
        AND (SELECT enabled FROM message_embedding_state WHERE singleton = 1) = 1
      BEGIN
        INSERT OR IGNORE INTO message_embedding_jobs(
          event_cursor, status, attempts, scheduled_at, claimed_at, error_code
        ) VALUES (NEW.global_cursor, 'pending', 0, NEW.emitted_at, NULL, NULL);
      END;

CREATE TRIGGER local_model_pull_checkpoints_owner_insert
      BEFORE INSERT ON local_model_pull_checkpoints
      WHEN NOT EXISTS (
        SELECT 1 FROM local_runtime_owners owner
        WHERE owner.owner_id = NEW.owner_id
          AND owner.runtime_id = NEW.runtime_id
          AND owner.generation = NEW.owner_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'local model pull owner generation is stale');
      END;

CREATE TRIGGER local_model_pull_checkpoints_owner_update
      BEFORE UPDATE ON local_model_pull_checkpoints
      WHEN NOT EXISTS (
        SELECT 1 FROM local_runtime_owners owner
        WHERE owner.owner_id = NEW.owner_id
          AND owner.runtime_id = NEW.runtime_id
          AND owner.generation = NEW.owner_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'local model pull owner generation is stale');
      END;

CREATE TRIGGER local_runtime_installations_owner_insert
      BEFORE INSERT ON local_runtime_installations
      WHEN NOT EXISTS (
        SELECT 1 FROM local_runtime_owners owner
        WHERE owner.owner_id = NEW.owner_id
          AND owner.runtime_id = NEW.runtime_id
          AND owner.generation = NEW.owner_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'local runtime installation owner generation is stale');
      END;

CREATE TRIGGER local_runtime_installations_owner_update
      BEFORE UPDATE ON local_runtime_installations
      WHEN NOT EXISTS (
        SELECT 1 FROM local_runtime_owners owner
        WHERE owner.owner_id = NEW.owner_id
          AND owner.runtime_id = NEW.runtime_id
          AND owner.generation = NEW.owner_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'local runtime installation owner generation is stale');
      END;

CREATE TRIGGER local_runtime_provider_bindings_owner_insert
      BEFORE INSERT ON local_runtime_provider_bindings
      WHEN NOT EXISTS (
        SELECT 1 FROM local_runtime_owners owner
        WHERE owner.owner_id = NEW.owner_id
          AND owner.runtime_id = NEW.runtime_id
          AND owner.generation = NEW.owner_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'local runtime Provider owner generation is stale');
      END;

CREATE TRIGGER local_runtime_provider_bindings_owner_update
      BEFORE UPDATE ON local_runtime_provider_bindings
      WHEN NOT EXISTS (
        SELECT 1 FROM local_runtime_owners owner
        WHERE owner.owner_id = NEW.owner_id
          AND owner.runtime_id = NEW.runtime_id
          AND owner.generation = NEW.owner_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'local runtime Provider owner generation is stale');
      END;

CREATE TRIGGER remote_hosts_auth_insert
      BEFORE INSERT ON remote_hosts
      WHEN NOT (
        (NEW.authentication_mode = 'system_agent' AND NEW.credential_reference_id IS NULL AND NEW.node_key_id IS NULL AND NEW.node_key_fingerprint IS NULL)
        OR (NEW.authentication_mode = 'private_key' AND NEW.credential_reference_id IS NOT NULL AND NEW.node_key_id IS NULL AND NEW.node_key_fingerprint IS NULL)
        OR (NEW.authentication_mode = 'node_key' AND NEW.credential_reference_id IS NULL AND NEW.node_key_id IS NOT NULL AND NEW.node_key_fingerprint IS NOT NULL)
      )
      BEGIN
        SELECT RAISE(ABORT, 'remote host authentication metadata is inconsistent');
      END;

CREATE TRIGGER remote_hosts_auth_update
      BEFORE UPDATE OF authentication_mode, credential_reference_id, node_key_id, node_key_fingerprint ON remote_hosts
      WHEN NOT (
        (NEW.authentication_mode = 'system_agent' AND NEW.credential_reference_id IS NULL AND NEW.node_key_id IS NULL AND NEW.node_key_fingerprint IS NULL)
        OR (NEW.authentication_mode = 'private_key' AND NEW.credential_reference_id IS NOT NULL AND NEW.node_key_id IS NULL AND NEW.node_key_fingerprint IS NULL)
        OR (NEW.authentication_mode = 'node_key' AND NEW.credential_reference_id IS NULL AND NEW.node_key_id IS NOT NULL AND NEW.node_key_fingerprint IS NOT NULL)
      )
      BEGIN
        SELECT RAISE(ABORT, 'remote host authentication metadata is inconsistent');
      END;

CREATE TRIGGER remote_hosts_protect_active_delete
      BEFORE DELETE ON remote_hosts
      WHEN OLD.status IN ('connecting', 'authenticating', 'ready')
      BEGIN
        SELECT RAISE(ABORT, 'active remote host cannot be deleted');
      END;

CREATE TRIGGER remote_hosts_protect_bound_delete
      BEFORE DELETE ON remote_hosts
      WHEN EXISTS (
        SELECT 1 FROM targets
        WHERE remote_host_target_id = OLD.target_id AND remote_host_id = OLD.host_id
      ) OR EXISTS (
        SELECT 1 FROM product_sessions
        WHERE remote_host_target_id = OLD.target_id AND remote_host_id = OLD.host_id AND deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'bound remote host cannot be deleted');
      END;

CREATE TRIGGER session_objectives_follow_session_generation
      AFTER UPDATE OF generation ON product_sessions
      WHEN OLD.generation <> NEW.generation
      BEGIN
        UPDATE session_objectives
        SET session_generation = NEW.generation,
            updated_at = MAX(updated_at, NEW.updated_at),
            revision = NEW.revision
        WHERE session_id = NEW.id;
      END;

CREATE TRIGGER session_objectives_generation_insert
      BEFORE INSERT ON session_objectives
      WHEN NOT EXISTS (
        SELECT 1 FROM product_sessions session
        WHERE session.id = NEW.session_id
          AND session.generation = NEW.session_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'objective session generation is stale');
      END;

CREATE TRIGGER session_objectives_owner_generation_insert
      BEFORE INSERT ON session_objectives
      WHEN NOT EXISTS (
        SELECT 1 FROM session_objective_generations generation
        WHERE generation.session_id = NEW.session_id
          AND generation.owner_generation = NEW.owner_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'objective owner generation is stale');
      END;

CREATE TRIGGER session_objectives_generation_update
      BEFORE UPDATE ON session_objectives
      WHEN NOT EXISTS (
        SELECT 1 FROM product_sessions session
        WHERE session.id = NEW.session_id
          AND session.generation = NEW.session_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'objective session generation is stale');
      END;

CREATE TRIGGER session_objectives_owner_generation_update
      BEFORE UPDATE OF owner_generation ON session_objectives
      WHEN NOT EXISTS (
        SELECT 1 FROM session_objective_generations generation
        WHERE generation.session_id = NEW.session_id
          AND generation.owner_generation = NEW.owner_generation
      )
      BEGIN
        SELECT RAISE(ABORT, 'objective owner generation is stale');
      END;

CREATE TRIGGER session_objective_generations_monotonic_update
      BEFORE UPDATE OF owner_generation ON session_objective_generations
      WHEN NEW.owner_generation <= OLD.owner_generation
      BEGIN
        SELECT RAISE(ABORT, 'objective owner generation must advance');
      END;

CREATE TRIGGER collaboration_goals_owner_insert
      BEFORE INSERT ON collaboration_goals
      WHEN NOT EXISTS (
        SELECT 1 FROM product_sessions session
        WHERE session.id = NEW.lead_session_id
          AND session.backend_id = NEW.backend_id
          AND session.target_id = NEW.target_id
          AND session.generation = NEW.session_generation
          AND session.archived = 0 AND session.deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'collaboration goal lead authority is stale');
      END;

CREATE TRIGGER collaboration_goals_owner_update
      BEFORE UPDATE OF lead_session_id, backend_id, target_id, session_generation ON collaboration_goals
      WHEN NOT EXISTS (
        SELECT 1 FROM product_sessions session
        WHERE session.id = NEW.lead_session_id
          AND session.backend_id = NEW.backend_id
          AND session.target_id = NEW.target_id
          AND session.generation = NEW.session_generation
          AND session.archived = 0 AND session.deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'collaboration goal lead authority is stale');
      END;

CREATE TRIGGER collaboration_workers_session_insert
      BEFORE INSERT ON collaboration_workers
      WHEN NEW.session_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM product_sessions session
        WHERE session.id = NEW.session_id
          AND session.backend_id = NEW.backend_id
          AND session.target_id = NEW.target_id
          AND session.generation = NEW.session_generation
          AND session.archived = 0 AND session.deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'collaboration worker Session authority is stale');
      END;

CREATE TRIGGER collaboration_workers_session_update
      BEFORE UPDATE OF session_id, backend_id, target_id, session_generation ON collaboration_workers
      WHEN NEW.session_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM product_sessions session
        WHERE session.id = NEW.session_id
          AND session.backend_id = NEW.backend_id
          AND session.target_id = NEW.target_id
          AND session.generation = NEW.session_generation
          AND session.archived = 0 AND session.deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'collaboration worker Session authority is stale');
      END;

CREATE TRIGGER collaboration_follow_session_generation
      AFTER UPDATE OF generation ON product_sessions
      WHEN OLD.generation <> NEW.generation
      BEGIN
        UPDATE collaboration_goals
        SET session_generation = NEW.generation,
            updated_at = MAX(updated_at, NEW.updated_at),
            revision = NEW.revision
        WHERE lead_session_id = NEW.id AND status = 'active';
        UPDATE collaboration_workers
        SET session_generation = NEW.generation,
            updated_at = MAX(updated_at, NEW.updated_at),
            revision = NEW.revision
        WHERE session_id = NEW.id AND status <> 'archived';
      END;

CREATE TRIGGER collaboration_dispatch_queue_update
      BEFORE UPDATE OF queue_item_id ON collaboration_dispatches
      WHEN NEW.queue_item_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM queue_items item
        JOIN collaboration_workers worker ON worker.id = NEW.worker_id
        WHERE item.id = NEW.queue_item_id
          AND item.session_id = worker.session_id
          AND item.operation_id = NEW.operation_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'collaboration dispatch Queue authority is stale');
      END;

CREATE TRIGGER messaging_routes_target_insert
      BEFORE INSERT ON messaging_routes
      WHEN NOT EXISTS (
        SELECT 1 FROM targets target
        WHERE target.id = NEW.target_id AND target.backend_id = NEW.backend_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'messaging route Target authority is stale');
      END;

CREATE TRIGGER messaging_routes_target_update
      BEFORE UPDATE OF target_id, backend_id ON messaging_routes
      WHEN NOT EXISTS (
        SELECT 1 FROM targets target
        WHERE target.id = NEW.target_id AND target.backend_id = NEW.backend_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'messaging route Target authority is stale');
      END;

CREATE TRIGGER messaging_conversations_session_insert
      BEFORE INSERT ON messaging_conversations
      WHEN NEW.session_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM product_sessions session
        WHERE session.id = NEW.session_id
          AND session.backend_id = NEW.backend_id
          AND session.target_id = NEW.target_id
          AND session.generation = NEW.session_generation
          AND session.archived = 0 AND session.deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'messaging conversation Session authority is stale');
      END;

CREATE TRIGGER messaging_conversations_session_update
      BEFORE UPDATE OF session_id, backend_id, target_id, session_generation ON messaging_conversations
      WHEN NEW.session_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM product_sessions session
        WHERE session.id = NEW.session_id
          AND session.backend_id = NEW.backend_id
          AND session.target_id = NEW.target_id
          AND session.generation = NEW.session_generation
          AND session.archived = 0 AND session.deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'messaging conversation Session authority is stale');
      END;

CREATE TRIGGER messaging_follow_session_generation
      AFTER UPDATE OF generation ON product_sessions
      WHEN OLD.generation <> NEW.generation
      BEGIN
        UPDATE messaging_conversations
        SET session_generation = NEW.generation,
            updated_at = MAX(updated_at, NEW.updated_at),
            revision = NEW.revision
        WHERE session_id = NEW.id AND status = 'active';
      END;

CREATE TRIGGER messaging_inbound_queue_update
      BEFORE UPDATE OF operation_id, run_id, attempt_id, queue_item_id ON messaging_inbound_requests
      WHEN NEW.queue_item_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM queue_items item
        JOIN messaging_conversations conversation ON conversation.id = NEW.conversation_id
        WHERE item.id = NEW.queue_item_id
          AND item.session_id = conversation.session_id
          AND item.operation_id = NEW.operation_id
          AND item.run_id = NEW.run_id
          AND item.attempt_id = NEW.attempt_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'messaging request Queue authority is stale');
      END;

CREATE TRIGGER sessions_remote_binding_insert
      BEFORE INSERT ON product_sessions
      WHEN CASE NEW.remote_location_kind
        WHEN 'ssh' THEN NOT (
          NEW.remote_host_target_id IS NOT NULL AND NEW.remote_host_id IS NOT NULL
          AND NEW.remote_controller_device_id IS NULL AND NEW.remote_target_device_id IS NULL
          AND NEW.remote_workspace_root IS NOT NULL
          AND substr(NEW.remote_workspace_root, 1, 1) = '/'
        )
        WHEN 'device_peer' THEN NOT (
          NEW.remote_host_target_id IS NULL AND NEW.remote_host_id IS NULL
          AND NEW.remote_controller_device_id IS NOT NULL AND NEW.remote_target_device_id IS NOT NULL
          AND NEW.remote_controller_device_id <> NEW.remote_target_device_id
          AND NEW.remote_workspace_root IS NOT NULL
        )
        ELSE NOT (
          NEW.remote_location_kind IS NULL AND NEW.remote_host_target_id IS NULL
          AND NEW.remote_host_id IS NULL AND NEW.remote_controller_device_id IS NULL
          AND NEW.remote_target_device_id IS NULL
          AND NEW.remote_workspace_root IS NULL
        )
      END
      BEGIN
        SELECT RAISE(ABORT, 'session remote workspace binding is incomplete');
      END;

CREATE TRIGGER sessions_remote_binding_update
      BEFORE UPDATE OF remote_location_kind, remote_host_target_id, remote_host_id,
        remote_controller_device_id, remote_target_device_id, remote_workspace_root ON product_sessions
      WHEN CASE NEW.remote_location_kind
        WHEN 'ssh' THEN NOT (
          NEW.remote_host_target_id IS NOT NULL AND NEW.remote_host_id IS NOT NULL
          AND NEW.remote_controller_device_id IS NULL AND NEW.remote_target_device_id IS NULL
          AND NEW.remote_workspace_root IS NOT NULL
          AND substr(NEW.remote_workspace_root, 1, 1) = '/'
        )
        WHEN 'device_peer' THEN NOT (
          NEW.remote_host_target_id IS NULL AND NEW.remote_host_id IS NULL
          AND NEW.remote_controller_device_id IS NOT NULL AND NEW.remote_target_device_id IS NOT NULL
          AND NEW.remote_controller_device_id <> NEW.remote_target_device_id
          AND NEW.remote_workspace_root IS NOT NULL
        )
        ELSE NOT (
          NEW.remote_location_kind IS NULL AND NEW.remote_host_target_id IS NULL
          AND NEW.remote_host_id IS NULL AND NEW.remote_controller_device_id IS NULL
          AND NEW.remote_target_device_id IS NULL
          AND NEW.remote_workspace_root IS NULL
        )
      END
      BEGIN
        SELECT RAISE(ABORT, 'session remote workspace binding is incomplete');
      END;

CREATE TRIGGER targets_remote_binding_insert
      BEFORE INSERT ON targets
      WHEN CASE NEW.remote_location_kind
        WHEN 'ssh' THEN NOT (
          NEW.remote_host_target_id IS NOT NULL AND NEW.remote_host_id IS NOT NULL
          AND NEW.remote_controller_device_id IS NULL AND NEW.remote_target_device_id IS NULL
          AND NEW.remote_workspace_root IS NOT NULL
          AND substr(NEW.remote_workspace_root, 1, 1) = '/'
        )
        WHEN 'device_peer' THEN NOT (
          NEW.remote_host_target_id IS NULL AND NEW.remote_host_id IS NULL
          AND NEW.remote_controller_device_id IS NOT NULL AND NEW.remote_target_device_id IS NOT NULL
          AND NEW.remote_controller_device_id <> NEW.remote_target_device_id
          AND NEW.remote_workspace_root IS NOT NULL
        )
        ELSE NOT (
          NEW.remote_location_kind IS NULL AND NEW.remote_host_target_id IS NULL
          AND NEW.remote_host_id IS NULL AND NEW.remote_controller_device_id IS NULL
          AND NEW.remote_target_device_id IS NULL
          AND NEW.remote_workspace_root IS NULL
        )
      END
      BEGIN
        SELECT RAISE(ABORT, 'target remote workspace binding is incomplete');
      END;

CREATE TRIGGER targets_remote_binding_update
      BEFORE UPDATE OF remote_location_kind, remote_host_target_id, remote_host_id,
        remote_controller_device_id, remote_target_device_id, remote_workspace_root ON targets
      WHEN CASE NEW.remote_location_kind
        WHEN 'ssh' THEN NOT (
          NEW.remote_host_target_id IS NOT NULL AND NEW.remote_host_id IS NOT NULL
          AND NEW.remote_controller_device_id IS NULL AND NEW.remote_target_device_id IS NULL
          AND NEW.remote_workspace_root IS NOT NULL
          AND substr(NEW.remote_workspace_root, 1, 1) = '/'
        )
        WHEN 'device_peer' THEN NOT (
          NEW.remote_host_target_id IS NULL AND NEW.remote_host_id IS NULL
          AND NEW.remote_controller_device_id IS NOT NULL AND NEW.remote_target_device_id IS NOT NULL
          AND NEW.remote_controller_device_id <> NEW.remote_target_device_id
          AND NEW.remote_workspace_root IS NOT NULL
        )
        ELSE NOT (
          NEW.remote_location_kind IS NULL AND NEW.remote_host_target_id IS NULL
          AND NEW.remote_host_id IS NULL AND NEW.remote_controller_device_id IS NULL
          AND NEW.remote_target_device_id IS NULL
          AND NEW.remote_workspace_root IS NULL
        )
      END
      BEGIN
        SELECT RAISE(ABORT, 'target remote workspace binding is incomplete');
      END;

INSERT INTO task_tag_catalog_state(singleton, revision) VALUES (1, 0);
INSERT INTO task_tags(id, name, name_key, color, preset_key, name_customized, sort_order, revision, association_revision, created_at, updated_at) VALUES
  ('default:red', 'Red', 'red', 'red', 'red', 0, 0, 0, 0, 0, 0),
  ('default:orange', 'Orange', 'orange', 'orange', 'orange', 0, 1, 0, 0, 0, 0),
  ('default:yellow', 'Yellow', 'yellow', 'yellow', 'yellow', 0, 2, 0, 0, 0, 0),
  ('default:green', 'Green', 'green', 'green', 'green', 0, 3, 0, 0, 0, 0),
  ('default:blue', 'Blue', 'blue', 'blue', 'blue', 0, 4, 0, 0, 0, 0),
  ('default:purple', 'Purple', 'purple', 'purple', 'purple', 0, 5, 0, 0, 0, 0),
  ('preset:important', 'Important', 'important', 'coral', 'important', 0, 6, 0, 0, 0, 0),
  ('preset:follow-up', 'Follow up', 'follow up', 'pink', 'follow-up', 0, 7, 0, 0, 0, 0),
  ('preset:work', 'Work', 'work', 'indigo', 'work', 0, 8, 0, 0, 0, 0),
  ('preset:life', 'Life', 'life', 'teal', 'life', 0, 9, 0, 0, 0, 0),
  ('preset:ideas', 'Ideas', 'ideas', 'white', 'ideas', 0, 10, 0, 0, 0, 0),
  ('preset:reference', 'Reference', 'reference', 'gray', 'reference', 0, 11, 0, 0, 0, 0);
INSERT INTO store_meta(singleton, revision) VALUES (1, 0);
INSERT INTO message_embedding_state(singleton, enabled, cutoff_cursor, model_id, dimensions, backend_id, provider_id, cutoff_initialized, provider_generation_id) VALUES (1, 0, 0, 'voyage/voyage-4', 1024, NULL, NULL, 0, NULL);
`;

/** Exact first-release database identity, including DDL and durable JSON shapes. */
const composerDraftSchema = `
CREATE TABLE composer_drafts (
  session_id TEXT PRIMARY KEY REFERENCES product_sessions(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  updated_at INTEGER NOT NULL,
  writer_device_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  body BLOB,
  CHECK ((body IS NULL AND digest = '') OR (body IS NOT NULL AND length(digest) = 64 AND length(body) BETWEEN 1 AND 22020096))
) STRICT;
CREATE INDEX composer_drafts_recent ON composer_drafts(updated_at DESC, session_id) WHERE body IS NOT NULL;
CREATE TRIGGER retire_composer_draft AFTER UPDATE OF deleted_at ON product_sessions
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL BEGIN
  UPDATE composer_drafts SET revision = revision + 1, body = NULL, digest = '' WHERE session_id = NEW.id;
END;
`;
const schemaBeforeMemoryRepositories = schemaBeforeComposerDrafts + composerDraftSchema;
const memoryRepositorySchema = `
CREATE TABLE maker_memory_repository_entries (
  entry_id TEXT PRIMARY KEY REFERENCES maker_memory_entries(id) ON DELETE CASCADE,
  repository_key TEXT NOT NULL
) STRICT;
CREATE INDEX maker_memory_repository_members ON maker_memory_repository_entries(repository_key, entry_id);
`;
const schemaBeforeNewComposer = schemaBeforeMemoryRepositories + memoryRepositorySchema;
const newComposerSchema = `
CREATE TABLE new_composer_drafts (
  server_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  updated_at INTEGER NOT NULL,
  writer_device_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  body BLOB,
  CHECK ((body IS NULL AND digest = '') OR (body IS NOT NULL AND length(digest) = 64 AND length(body) BETWEEN 1 AND 22020096))
) STRICT;
`;
const schemaBeforeMessagingNotificationOrigins = schemaBeforeNewComposer + newComposerSchema;
const messagingNotificationOriginsSchema = `
CREATE TABLE messaging_notification_origins (
  id TEXT PRIMARY KEY CHECK (
    length(trim(id)) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
  ),
  connection_id TEXT NOT NULL REFERENCES messaging_channels(id) ON DELETE CASCADE,
  channel_generation INTEGER NOT NULL CHECK (channel_generation >= 1),
  channel TEXT NOT NULL CHECK (channel IN ('feishu', 'lark')),
  bot_context_id TEXT NOT NULL CHECK (length(trim(bot_context_id)) BETWEEN 1 AND 256 AND instr(bot_context_id, char(0)) = 0),
  owner_user_id TEXT NOT NULL CHECK (length(trim(owner_user_id)) BETWEEN 1 AND 256 AND instr(owner_user_id, char(0)) = 0),
  provider_message_id TEXT NOT NULL CHECK (length(trim(provider_message_id)) BETWEEN 1 AND 512 AND instr(provider_message_id, char(0)) = 0),
  provider_chat_id TEXT NOT NULL CHECK (length(provider_chat_id) <= 512 AND instr(provider_chat_id, char(0)) = 0),
  session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('completed', 'waiting_input', 'failed')),
  run_id TEXT CHECK (run_id IS NULL OR (length(trim(run_id)) BETWEEN 1 AND 256 AND instr(run_id, char(0)) = 0)),
  interaction_id TEXT CHECK (interaction_id IS NULL OR (length(trim(interaction_id)) BETWEEN 1 AND 256 AND instr(interaction_id, char(0)) = 0)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (connection_id, channel_generation, provider_message_id)
) STRICT;
CREATE INDEX messaging_notification_origins_lookup_idx
  ON messaging_notification_origins(connection_id, channel_generation, owner_user_id, provider_message_id);
CREATE INDEX messaging_notification_origins_session_idx
  ON messaging_notification_origins(session_id, created_at DESC);

CREATE TABLE messaging_notification_replies (
  id TEXT PRIMARY KEY CHECK (
    length(trim(id)) BETWEEN 1 AND 256 AND instr(id, char(0)) = 0
  ),
  connection_id TEXT NOT NULL REFERENCES messaging_channels(id) ON DELETE CASCADE,
  channel_generation INTEGER NOT NULL CHECK (channel_generation >= 1),
  origin_id TEXT NOT NULL REFERENCES messaging_notification_origins(id) ON DELETE CASCADE,
  provider_request_id TEXT NOT NULL CHECK (length(trim(provider_request_id)) BETWEEN 1 AND 512 AND instr(provider_request_id, char(0)) = 0),
  provider_message_id TEXT NOT NULL CHECK (length(trim(provider_message_id)) BETWEEN 1 AND 512 AND instr(provider_message_id, char(0)) = 0),
  provider_conversation_id TEXT NOT NULL CHECK (length(trim(provider_conversation_id)) BETWEEN 1 AND 512 AND instr(provider_conversation_id, char(0)) = 0),
  provider_thread_id TEXT NOT NULL CHECK (length(provider_thread_id) <= 512 AND instr(provider_thread_id, char(0)) = 0),
  session_id TEXT NOT NULL REFERENCES product_sessions(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE RESTRICT,
  attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id) ON DELETE RESTRICT,
  queue_item_id TEXT NOT NULL UNIQUE REFERENCES queue_items(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'completed', 'failed', 'cancelled')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  UNIQUE (connection_id, channel_generation, provider_request_id)
) STRICT;
CREATE INDEX messaging_notification_replies_run_idx
  ON messaging_notification_replies(run_id);
CREATE INDEX messaging_notification_replies_thread_idx
  ON messaging_notification_replies(connection_id, channel_generation, provider_conversation_id, provider_thread_id, created_at DESC);
`;
const schemaBeforeSessionCreationLookup = schemaBeforeMessagingNotificationOrigins + messagingNotificationOriginsSchema;
export const SESSION_CREATION_RECEIPTS = `status = 'completed'
  AND (kind IN ('create_partner_session', 'create_collaboration_worker_session', 'create_messaging_session', 'create_learning_session')
    OR (kind = 'import_portable_session' AND json_extract(body_json, '$.taskCopy.kind') = 'worker'))`;
const sessionCreationLookupSchema = `
CREATE INDEX operations_session_creation_idx
  ON operations(json_extract(response_json, '$.sessionId'), created_at)
  WHERE ${SESSION_CREATION_RECEIPTS};
`;
const schemaBeforeSparseProfiles = schemaBeforeSessionCreationLookup + sessionCreationLookupSchema;
const worktreeSparseProfilesSchema = `
CREATE TABLE session_worktree_sparse_profiles (
  session_id TEXT PRIMARY KEY REFERENCES session_worktrees(session_id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL CHECK (
    profile_id = '@inherited' OR (
      length(profile_id) BETWEEN 1 AND 64 AND instr(profile_id, char(0)) = 0 AND
      profile_id GLOB '[a-zA-Z0-9]*' AND profile_id NOT GLOB '*[^a-zA-Z0-9._-]*'
    )
  ),
  profile_revision TEXT NOT NULL CHECK (
    length(profile_revision) = 64 AND instr(profile_revision, char(0)) = 0 AND profile_revision NOT GLOB '*[^a-f0-9]*'
  )
) STRICT;
`;
const schemaBeforeReservations = schemaBeforeSparseProfiles + worktreeSparseProfilesSchema;
const worktreeReservationSchema = `
CREATE TABLE session_worktree_reservations (
  session_id TEXT PRIMARY KEY REFERENCES session_worktrees(session_id) ON DELETE CASCADE,
  activation_operation_id TEXT UNIQUE REFERENCES operations(id)
) STRICT;
`;
const schemaBeforeTaskListOrigins = schemaBeforeReservations + worktreeReservationSchema;
export const TASK_LIST_CREATION_RECEIPTS = `status = 'completed' AND connection_id IS NULL
  AND ((kind = 'create_session_handoff' AND json_extract(body_json, '$.serviceKind') = 'session_handoff')
    OR (kind = 'create_group_assistant_session' AND json_extract(body_json, '$.serviceKind') = 'group_assistant'))`;
const taskListOriginSchema = `
CREATE INDEX operations_task_list_creation_idx
  ON operations(json_extract(response_json, '$.sessionId'), created_at, id)
  WHERE ${TASK_LIST_CREATION_RECEIPTS};
`;
const schemaBeforeChatSettings = schemaBeforeTaskListOrigins + taskListOriginSchema;
const messagingChatSettingsSchema = `
CREATE TABLE messaging_chat_settings (
  connection_id TEXT NOT NULL REFERENCES messaging_channels(id) ON DELETE CASCADE,
  conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('direct', 'group', 'channel')),
  provider_conversation_id TEXT NOT NULL CHECK (length(provider_conversation_id) BETWEEN 1 AND 512),
  target_id TEXT REFERENCES targets(id) ON DELETE RESTRICT,
  provider_id TEXT,
  model_id TEXT,
  effort TEXT,
  fast_mode INTEGER NOT NULL CHECK (fast_mode IN (0, 1, 2)),
  permission_mode TEXT CHECK (permission_mode IN ('ask', 'acceptEdits', 'auto', 'bypassPermissions')),
  plan_mode INTEGER CHECK (plan_mode IN (0, 1)),
  members INTEGER CHECK (members IN (0, 1)),
  member_limit INTEGER CHECK (member_limit IN (0, 10, 30, 50, 100)),
  members_paused INTEGER NOT NULL CHECK (members_paused IN (0, 1)),
  member_streak INTEGER NOT NULL CHECK (member_streak BETWEEN 0 AND 100),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  PRIMARY KEY (connection_id, conversation_kind, provider_conversation_id),
  CHECK ((provider_id IS NULL) = (model_id IS NULL)),
  CHECK (model_id IS NOT NULL OR (effort IS NULL AND fast_mode = 0)),
  CHECK (conversation_kind <> 'direct' OR
    (members IS NULL AND member_limit IS NULL AND members_paused = 0 AND member_streak = 0))
) STRICT;
`;
const schemaBeforeChatModelSources = schemaBeforeChatSettings + messagingChatSettingsSchema;
const messagingChatModelSourcesSchema = `
CREATE TABLE messaging_chat_model_sources (
  connection_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL,
  provider_conversation_id TEXT NOT NULL,
  controller_device_id TEXT NOT NULL CHECK (length(controller_device_id) BETWEEN 1 AND 256),
  source_key TEXT NOT NULL CHECK (length(source_key) = 64 AND source_key NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY (connection_id, conversation_kind, provider_conversation_id),
  FOREIGN KEY (connection_id, conversation_kind, provider_conversation_id)
    REFERENCES messaging_chat_settings(connection_id, conversation_kind, provider_conversation_id) ON DELETE CASCADE
) STRICT;
`;
export const BASELINE_SCHEMA = schemaBeforeChatModelSources + messagingChatModelSourcesSchema;
function baselineId(schema: string): string {
  return createHash("sha256").update(`schema-version:${SCHEMA_VERSION}\n${DURABLE_JSON_SHAPE_BASELINE}\n${SCHEMA_MARKER_SCHEMA}\n${schema}`).digest("hex");
}
export const SCHEMA_BASELINE_ID = baselineId(BASELINE_SCHEMA);
// These additive variants share the current durable JSON and all other SQL.
// Incompatible development databases must still fail the exact catalog check.
export const additiveSchemaBaselines = Object.freeze({
  beforeComposerDrafts: baselineId(schemaBeforeComposerDrafts),
  beforeMemoryRepositories: baselineId(schemaBeforeMemoryRepositories),
  beforeNewComposer: baselineId(schemaBeforeNewComposer),
  beforeMessagingNotificationOrigins: baselineId(schemaBeforeMessagingNotificationOrigins),
  beforeSessionCreationLookup: baselineId(schemaBeforeSessionCreationLookup),
  beforeSparseProfiles: baselineId(schemaBeforeSparseProfiles),
  beforeWorktreeReservations: baselineId(schemaBeforeReservations),
  beforeTaskListOrigins: baselineId(schemaBeforeTaskListOrigins),
  beforeChatSettings: baselineId(schemaBeforeChatSettings),
  beforeChatModelSources: baselineId(schemaBeforeChatModelSources)
});

let expectedSchemaCatalogId: string | undefined;

// sqlite-vec 0.1.9 materializes this exact, derived object family for the
// optional message-search index. The objects contain no product authority and
// may be rebuilt, but the exemption must stay name-exact: an arbitrary object
// that merely borrows the prefix is schema drift, not a derived index.
const OPTIONAL_MESSAGE_VECTOR_SCHEMA_OBJECTS = new Set([
  "message_search_vectors",
  "message_search_vectors_chunks",
  "message_search_vectors_info",
  "message_search_vectors_metadatachunks00",
  "message_search_vectors_metadatachunks01",
  "message_search_vectors_metadatachunks02",
  "message_search_vectors_metadatachunks03",
  "message_search_vectors_metadatachunks04",
  "message_search_vectors_metadatachunks05",
  "message_search_vectors_metadatachunks06",
  "message_search_vectors_metadatatext01",
  "message_search_vectors_metadatatext02",
  "message_search_vectors_metadatatext03",
  "message_search_vectors_metadatatext04",
  "message_search_vectors_metadatatext05",
  "message_search_vectors_rowids",
  "message_search_vectors_vector_chunks00"
]);

function schemaCatalogId(database: DatabaseSync): string {
  const rows = database.prepare(`
    SELECT type, name, tbl_name, sql
    FROM sqlite_schema
    WHERE name NOT LIKE 'sqlite_%'
    ORDER BY type, name, tbl_name
  `).all() as Array<Record<string, unknown>>;
  const authoritativeRows = rows.filter((row) =>
    !OPTIONAL_MESSAGE_VECTOR_SCHEMA_OBJECTS.has(String(row["name"] ?? ""))
  );
  return createHash("sha256").update(JSON.stringify(authoritativeRows)).digest("hex");
}

function requiredSchemaCatalogId(): string {
  if (expectedSchemaCatalogId !== undefined) return expectedSchemaCatalogId;
  const expected = new DatabaseSync(":memory:");
  try {
    expected.exec(`${SCHEMA_MARKER_SCHEMA}\n${BASELINE_SCHEMA}`);
    expectedSchemaCatalogId = schemaCatalogId(expected);
    return expectedSchemaCatalogId;
  } finally {
    expected.close();
  }
}

function assertExactSchemaCatalog(database: DatabaseSync): void {
  if (schemaCatalogId(database) !== requiredSchemaCatalogId()) {
    throw new Error("The operational store schema is unsupported; create a new database.");
  }
}

export function configureDatabase(database: DatabaseSync): void {
  // WAL permits concurrent readers and serialized writers by default, but the
  // product requires exactly one active Orchestrator owner. SQLite's exclusive
  // locking mode is an OS-backed process lease: it is released automatically
  // on close/crash and cannot leave a stale sidecar lock behind.
  database.exec("PRAGMA locking_mode = EXCLUSIVE");
  const locking = database.prepare("PRAGMA locking_mode").get() as Record<string, unknown> | undefined;
  const lockingMode = String(locking?.["locking_mode"] ?? "unknown").toLowerCase();
  if (lockingMode !== "exclusive") {
    throw new ActiveWriterError({ cause: new Error(`locking_mode is ${lockingMode}`) });
  }
  try {
    // Touch a real database page before installing a busy timeout so a second
    // process fails immediately at startup instead of entering service with a
    // delayed write conflict.
    database.prepare("SELECT count(*) AS object_count FROM sqlite_schema").get();
  } catch (error) {
    if (isSqliteLockError(error)) throw new ActiveWriterError({ cause: error });
    throw error;
  }
  database.exec("PRAGMA foreign_keys = ON");
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec("PRAGMA synchronous = FULL");
  database.exec("PRAGMA wal_autocheckpoint = 1000");
  database.exec("PRAGMA trusted_schema = OFF");
  database.exec("PRAGMA journal_mode = WAL");
  const journal = database.prepare("PRAGMA journal_mode").get() as Record<string, unknown> | undefined;
  const journalMode = String(journal?.["journal_mode"] ?? "unknown").toLowerCase();
  if (journalMode !== "wal" && journalMode !== "memory") {
    throw new Error(`SQLite WAL mode is required; journal_mode is ${journalMode}.`);
  }
}

/** Holds an OS-backed writer lease independently of the replaceable database. */
export function acquireOperationalWriterLease(filePath: string): DatabaseSync {
  const lease = new DatabaseSync(filePath);
  try {
    lease.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    return lease;
  } catch (error) {
    lease.close();
    if (isSqliteLockError(error)) throw new ActiveWriterError({ cause: error });
    throw error;
  }
}

function isSqliteLockError(error: unknown): boolean {
  return error instanceof Error && /\b(?:database|schema) is locked\b/i.test(error.message);
}

export function initializeDatabase(database: DatabaseSync, now = Date.now()): void {
  const marker = database.prepare(`
    SELECT 1 AS present
    FROM sqlite_schema
    WHERE type = 'table' AND name = 'schema_version'
  `).get();
  if (marker !== undefined) {
    const markerColumns = database.prepare("PRAGMA table_info(schema_version)").all() as Array<Record<string, unknown>>;
    if (!markerColumns.some((column) => column["name"] === "baseline_id")) {
      throw new Error("The operational store schema is unsupported; create a new database.");
    }
    const row = database.prepare(
      "SELECT version, baseline_id FROM schema_version WHERE singleton = 1"
    ).get() as Record<string, unknown> | undefined;
    const pragma = database.prepare("PRAGMA user_version").get() as Record<string, unknown> | undefined;
    const storedVersion = Number(row?.["version"] ?? -1);
    const userVersion = Number(pragma?.["user_version"] ?? -1);
    const previous = row?.["baseline_id"];
    const hasChatSettings = previous === additiveSchemaBaselines.beforeChatModelSources;
    const hasTaskOrigins = hasChatSettings || previous === additiveSchemaBaselines.beforeChatSettings;
    const hasReservations = hasTaskOrigins || previous === additiveSchemaBaselines.beforeTaskListOrigins;
    const hasProfiles = hasReservations || previous === additiveSchemaBaselines.beforeWorktreeReservations;
    const hasSessionLookup = hasProfiles || previous === additiveSchemaBaselines.beforeSparseProfiles;
    const upgrade = previous === additiveSchemaBaselines.beforeComposerDrafts
      ? composerDraftSchema + memoryRepositorySchema + newComposerSchema + messagingNotificationOriginsSchema
      : previous === additiveSchemaBaselines.beforeMemoryRepositories
        ? memoryRepositorySchema + newComposerSchema + messagingNotificationOriginsSchema
        : previous === additiveSchemaBaselines.beforeNewComposer
          ? newComposerSchema + messagingNotificationOriginsSchema
          : previous === additiveSchemaBaselines.beforeMessagingNotificationOrigins
            ? messagingNotificationOriginsSchema
            : previous === additiveSchemaBaselines.beforeSessionCreationLookup || hasSessionLookup ? "" : undefined;
    if (storedVersion === SCHEMA_VERSION && userVersion === SCHEMA_VERSION && upgrade !== undefined) {
      database.exec("BEGIN IMMEDIATE");
      try {
        database.exec(upgrade + (hasSessionLookup ? "" : sessionCreationLookupSchema)
          + (hasProfiles ? "" : worktreeSparseProfilesSchema) + (hasReservations ? "" : worktreeReservationSchema)
          + (hasTaskOrigins ? "" : taskListOriginSchema) + (hasChatSettings ? "" : messagingChatSettingsSchema)
          + messagingChatModelSourcesSchema);
        assertExactSchemaCatalog(database);
        database.prepare("UPDATE schema_version SET baseline_id = ? WHERE singleton = 1").run(SCHEMA_BASELINE_ID);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
      return;
    }
    if (
      storedVersion !== SCHEMA_VERSION ||
      userVersion !== SCHEMA_VERSION ||
      row?.["baseline_id"] !== SCHEMA_BASELINE_ID
    ) {
      throw new Error("The operational store schema is unsupported; create a new database.");
    }
    assertExactSchemaCatalog(database);
    return;
  }

  const existingObjects = database.prepare(`
    SELECT count(*) AS object_count
    FROM sqlite_schema
    WHERE name NOT LIKE 'sqlite_%'
  `).get() as Record<string, unknown> | undefined;
  if (Number(existingObjects?.["object_count"] ?? 0) !== 0) {
    throw new Error("The operational store schema is unsupported; create a new database.");
  }

  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(`
      ${SCHEMA_MARKER_SCHEMA}
      ${BASELINE_SCHEMA}
    `);
    database.prepare(
      "INSERT INTO schema_version(singleton, version, baseline_id, initialized_at) VALUES (1, ?, ?, ?)"
    ).run(SCHEMA_VERSION, SCHEMA_BASELINE_ID, now);
    database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    assertExactSchemaCatalog(database);
    database.exec("COMMIT");
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* Preserve original SQLite failure. */ }
    throw error;
  }
}
