import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  JokoError,
  type BackendDescriptor,
  type PartnerLearningTurnSource,
  type SubagentRunDetail,
  type SubagentTranscriptEntry
} from "@joko/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ActiveWriterError,
  AuthorizationError,
  InvalidStateTransitionError,
  OperationalStore,
  OperationalStoreCorruptionError,
  OperationConflictError,
  OperationInProgressError,
  OperationPreviouslyFailedError,
  ensureSideChatHistoryBoundary,
  readSideChatHistoryBoundary,
  readRuntimeHandoffRecord,
  RevisionConflictError,
  scheduleGithubJournalPrefix,
  SCHEMA_BASELINE_ID,
  SCHEMA_VERSION,
  SessionRuntimeHandoffStore,
  StaleGenerationError,
  StoreError
} from "./index.js";
import type { PersistedEvent } from "./types.js";
import { isOperationalSqliteCorruption } from "./operational-sqlite.js";

vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("OperationalStore", () => {
  it("replays target visibility changes only after commit without publishing a workspace or task identity", () => {
    const { store } = createFixture();
    const target = store.getTarget("target-1").descriptor;
    const before = store.listEvents().at(-1)?.globalCursor ?? 0n;
    const events = () => store.listEvents({ afterCursor: before });
    expect(() => store.transaction(tx => {
      tx.upsertTarget(target, { state: "archived" });
      throw new Error("cancel archive");
    })).toThrow("cancel archive");
    expect(events()).toEqual([]);
    const archived = store.upsertTarget(target, { state: "archived" });
    store.upsertTarget(target, { state: "archived", archivedAt: 123 });
    const restored = store.upsertTarget(target, { state: "active" });
    const deleted = store.upsertTarget(target, { state: "archived", deletedAt: 456 });
    expect(events().map(event => event.revision)).toEqual([archived.revision, restored.revision, deleted.revision]);
    for (const event of events()) {
      expect(event).toMatchObject({ sessionId: "", backendId: "", targetId: "", generation: 0 });
      expect(event.payload).toEqual({ type: "target_catalog_changed" });
    }
    expect(store.listEvents({ sessionId: "session-1", afterCursor: before })).toEqual([]);
  });

  it.each([
    ["service-created child", "create_session_handoff", "session_handoff", "parent", { groupAssistant: false, parent: "parent", partnerId: "creator" }],
    ["unrelated later message", "create_session", "", "parent", undefined],
    ["plugin-created task", "create_session_handoff", "extension", "parent", undefined],
    ["mismatched author", "create_session_handoff", "session_handoff", "another", { groupAssistant: false }],
    ["assistant conversation", "create_group_assistant_session", "group_assistant", "parent", { groupAssistant: true }]
  ] as const)("reads the task list origin for a %s from the original service receipts after restart",
    (_scenario, kind, serviceKind, senderSessionId, expected) => {
      const fixture = createFixture(), { store } = fixture;
      store.runOperation({ id: "created", kind, body: { serviceKind } }, () => ({ sessionId: "session-1" }));
      store.createAttempt({ id: "initial-attempt", runId: "run-1", ordinal: 1, generation: 0, startedAt: 3 });
      store.runOperation({ id: "admitted", kind: "service_send_input", body: { originSessionId: "parent",
        taskMessageOrigin: { senderSessionId, senderPartnerId: "creator" } } }, owner => {
        owner.enqueueQueueItem({ id: "first", sessionId: "session-1", runId: "run-1", attemptId: "initial-attempt",
          operationId: "admitted", disposition: "prompt", body: fixture.prompt });
        return {};
      });
      expect(store.taskListCreation("session-1")).toEqual(expected);
      expect(store.taskListCreation("other")).toBeUndefined();
      const file = store.filePath;
      store.close();
      fixture.replaceStore(new OperationalStore(file));
      expect(fixture.store.taskListCreation("session-1")).toEqual(expected);
    });

  it.each(["peer-message-" + "7".repeat(64), "unrelated", "peer-message-untrusted"])(
    "reads the task list origin of a paired child without following the sender's local namesake (%s)", (operationId) => {
      const fixture = createFixture(), { store } = fixture;
      store.runOperation({ id: "created", kind: "create_session_handoff", body: { serviceKind: "session_handoff" } },
        () => ({ sessionId: "session-1" }));
      store.createAttempt({ id: "initial-attempt", runId: "run-1", ordinal: 1, generation: 0, startedAt: 3 });
      store.runOperation({ id: operationId, kind: "service_send_input", body: { sessionId: "session-1", source: "system",
        taskMessageOrigin: { senderSessionId: "session-1", senderDeviceId: "original" } } }, owner => {
        owner.enqueueQueueItem({ id: "first", sessionId: "session-1", runId: "run-1", attemptId: "initial-attempt",
          operationId, disposition: "prompt", body: fixture.prompt });
        return {};
      });
      const file = store.filePath;
      store.close();
      fixture.replaceStore(new OperationalStore(file));
      expect(fixture.store.taskListCreation("session-1")).toEqual(operationId.endsWith("7")
        ? { groupAssistant: false, pairedParent: true } : { groupAssistant: false });
    });

  it("reopens the current memory repository, task draft and new-composer draft together", () => {
    const f = createFixture(), file = f.store.filePath;
    const repositoryKey = "sha256:" + "1".repeat(64);
    const entry = f.store.putMakerMemoryEntry({ targetId: "target-1", kind: "project", slug: "release", title: "Release",
      description: "Checklist", body: "Original", repositoryKey });
    const form = { newComposerServerId: "owner-node" };
    const taskDraft = f.store.writeComposerDraft("session-1", 0n, "phone", Uint8Array.of(42));
    const newDraft = f.store.writeComposerDraft(form, 0n, "web", Uint8Array.of(7));
    f.store.close();

    f.replaceStore(new OperationalStore(file));
    expect(f.store.getMakerMemoryEntry(entry.id)).toEqual(entry);
    expect(f.store.makerMemoryRepositoryKey(entry.id)).toBe(repositoryKey);
    expect(f.store.readComposerDraft("session-1", true)).toEqual({ ...taskDraft, body: Uint8Array.of(42) });
    expect(f.store.readComposerDraft(form, true)).toEqual({ ...newDraft, body: Uint8Array.of(7) });
  });

  it.each([
    "TRIGGER retire_composer_draft",
    "INDEX maker_memory_repository_members",
    "TABLE new_composer_drafts",
    "TABLE messaging_notification_replies",
    "INDEX operations_session_creation_idx",
    "TABLE session_worktree_sparse_profiles",
    "TABLE session_worktree_reservations",
    "INDEX operations_task_list_creation_idx",
    "TABLE messaging_chat_settings",
    "TABLE messaging_chat_model_sources"
  ])("rejects a database missing %s without rewriting its catalog or draft", object => {
    const f = createFixture(), file = f.store.filePath;
    f.store.writeComposerDraft("session-1", 0n, "phone", Uint8Array.of(42));
    f.store.close();
    const inspect = (db: DatabaseSync) => ({
      marker: db.prepare("SELECT * FROM schema_version").all(),
      catalog: db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all(),
      drafts: db.prepare("SELECT * FROM composer_drafts").all()
    });
    const incomplete = new DatabaseSync(file);
    incomplete.exec(`DROP ${object}`);
    const before = inspect(incomplete);
    incomplete.close();

    expect(() => new OperationalStore(file)).toThrow(/schema is unsupported/u);
    const retained = new DatabaseSync(file, { readOnly: true });
    try { expect(inspect(retained)).toEqual(before); }
    finally { retained.close(); }
  });

  it("keeps the cleared draft revision across reopening the original database", () => {
    const f = createFixture(), id = "session-1";
    expect(f.store.writeComposerDraft(id, 0n, "web", Uint8Array.of(1))?.revision).toBe(1n);
    const cleared = f.store.writeComposerDraft(id, 1n, "phone");
    expect(cleared?.revision).toBe(2n);
    expect(cleared?.updatedAt).toBeGreaterThan(0);
    const path = f.store.filePath;
    f.store.close();
    f.replaceStore(new OperationalStore(path));
    expect(f.store.readComposerDraft(id, true)).toEqual({ revision: 2n, writerDeviceId: "phone", digest: "", body: undefined, updatedAt: cleared!.updatedAt });
    expect(f.store.writeComposerDraft(id, 1n, "web", Uint8Array.of(2))).toBeUndefined();
  });

  it("expires an old composer draft and rejects an offline write based on its old revision", () => {
    const f = createFixture(), id = "session-1", file = f.store.filePath;
    f.store.close();
    let now = 1234;
    f.replaceStore(new OperationalStore(file, { now: () => now }));
    f.store.writeComposerDraft(id, 0n, "web", Uint8Array.of(42));
    now += 30 * 24 * 60 * 60 * 1000;
    expect(f.store.writeComposerDraft(id, 1n, "phone", Uint8Array.of(43))).toBeUndefined();
    expect(f.store.readComposerDraft(id, true)).toEqual({ revision: 2n, writerDeviceId: "", digest: "", body: undefined, updatedAt: now });
  });

  it("uses exact SQLite result codes for corruption", () => {
    const sqliteError = (errcode: number) => Object.assign(new Error("SQLite error"), { code: "ERR_SQLITE_ERROR", errcode });
    expect([11, 267, 523, 779, 26].every(code => isOperationalSqliteCorruption(sqliteError(code)))).toBe(true);
    expect([5, 10, 266, 13, 14].some(code => isOperationalSqliteCorruption(sqliteError(code)))).toBe(false);
    expect(isOperationalSqliteCorruption(Object.assign(new Error("database disk image is malformed"), { code: "EIO" }))).toBe(false);
  });

  it("preserves a damaged startup database and rejects a fresh empty file after a recorded failure", () => {
    const root = mkdtempSync(path.join(tmpdir(), "joko-operational-corruption-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const databasePath = path.join(root, "operational.db");
    const original = Buffer.alloc(8192, 0x41);
    writeFileSync(databasePath, original);
    expect(() => new OperationalStore(databasePath)).toThrow(expect.objectContaining({ name: "OperationalStoreCorruptionError", phase: "startup" }));
    expect(readFileSync(databasePath)).toEqual(original);
    expect(existsSync(databasePath + ".corruption")).toBe(true);
    rmSync(databasePath);
    expect(() => new OperationalStore(databasePath)).toThrow(OperationalStoreCorruptionError);
    expect(existsSync(databasePath)).toBe(false);
    writeFileSync(databasePath, "");
    expect(() => new OperationalStore(databasePath)).toThrow(OperationalStoreCorruptionError);
    expect(readFileSync(databasePath)).toHaveLength(0);
  });

  it("fences a live corrupted writer while a separate owner continues and verifies the restored original file", async () => {
    const fixture = createFixture(), independent = createFixture();
    const { store } = fixture, databasePath = store.filePath;
    store.setSetting("service", "fixture", "owned", { value: "before corruption" });
    const database = store as unknown as { readonly databaseNative: DatabaseSync; readonly database: DatabaseSync };
    const native = database.databaseNative;
    const received = vi.fn();
    store.onCorruption(received);
    expect(() => database.database.exec("SELECT * FROM missing_fixture_table")).toThrow();
    expect(store.databaseCorrupted).toBe(false);
    native.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const page = Number(native.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'settings'").get()?.["rootpage"]);
    const pageSize = Number(native.prepare("PRAGMA page_size").get()?.["page_size"]);
    const verified = databasePath + ".verified-fixture";
    copyFileSync(databasePath, verified);
    native.exec("PRAGMA shrink_memory");
    const handle = openSync(databasePath, "r+");
    try { writeSync(handle, Buffer.from([0xff]), 0, 1, (page - 1) * pageSize); }
    finally { closeSync(handle); }
    expect(() => store.findSetting("service", "fixture", "owned")).toThrow(expect.objectContaining({
      name: "OperationalStoreCorruptionError", phase: "operation", cause: expect.objectContaining({ code: "ERR_SQLITE_ERROR" })
    }));
    expect(() => store.setSetting("service", "fixture", "owned", {})).toThrow(expect.objectContaining({
      name: "OperationalStoreCorruptionError", phase: "unavailable"
    }));
    await Promise.resolve();
    expect(received).toHaveBeenCalledOnce();
    expect(independent.store.getSession("session-1").descriptor.id).toBe("session-1");
    expect(() => new OperationalStore(databasePath)).toThrow(OperationalStoreCorruptionError);
    copyFileSync(verified, databasePath);
    fixture.replaceStore(new OperationalStore(databasePath));
    expect(fixture.store.findSetting("service", "fixture", "owned")?.value).toEqual({ value: "before corruption" });
    expect(fixture.store.getSession("session-1").descriptor.id).toBe("session-1");
    expect(existsSync(databasePath + ".corruption")).toBe(false);
  });

  it("retains a task snooze across reopen and clears it only on a later accepted input or explicit lifecycle action", () => {
    const f = createFixture(), id = "session-1";
    const original = f.store.getSession(id);
    expect(original.descriptor.snooze).toBeUndefined();
    expect(() => f.store.setSessionSnooze(id, 100, 100)).toThrow("deadline within the next year");
    f.store.setSessionSnooze(id, "indefinitely", 100);
    const path = f.store.filePath;
    f.store.close();
    f.replaceStore(new OperationalStore(path));
    expect(f.store.getSession(id)).toMatchObject({ descriptor: { snooze: { setAt: 100 }, updatedAt: original.descriptor.updatedAt } });
    f.store.wakeSessionAfterAcceptedInput(id, 99);
    f.store.wakeSessionAfterAcceptedInput(id, 100);
    expect(f.store.getSession(id).descriptor.snooze).toEqual({ setAt: 100 });
    f.store.wakeSessionAfterAcceptedInput(id, 101);
    expect(f.store.getSession(id).descriptor.snooze).toBeUndefined();
    f.store.setSessionSnooze(id, 500, 200);
    expect(f.store.getSession(id).descriptor.snooze).toEqual({ setAt: 200, until: 500 });
    f.store.setSessionSnooze(id, "wake");
    expect(f.store.getSession(id).descriptor.snooze).toBeUndefined();
    f.store.setSessionSnooze(id, "indefinitely");
    f.store.updateSession(id, { archived: true });
    expect(() => f.store.setSessionSnooze(id, "indefinitely")).toThrow("cannot be snoozed");
    f.store.updateSession(id, { archived: false });
    expect(f.store.getSession(id).descriptor.snooze).toBeUndefined();
    expect(f.store.listEvents({ sessionId: id }).filter(item => item.traceId.startsWith("session-snooze:")).map(item => item.payload.type))
      .toEqual(Array.from({ length: 5 }, () => "session_changed"));
  });

  it("keeps read-only native binding history scoped to the adopted task, Backend, generation and time after reopen", () => {
    const f = createFixture(), original = f.store.getSession("session-1");
    const first = { opaqueRef: "native/owned-one", nativeSessionId: "sdk-one", generation: 1 };
    const second = { opaqueRef: "native/owned-two", nativeSessionId: "sdk-two", generation: 2 };
    f.store.updateSession("session-1", { binding: first }, original.revision);
    const firstHistory = f.store.listSessionNativeBindings("session-1", "pi", 1, Date.now());
    expect(firstHistory).toContainEqual(first);
    f.store.createSession({ ...original.descriptor, id: "other-session", binding: { opaqueRef: "native/foreign", nativeSessionId: "sdk-foreign", generation: 1 } });
    f.store.upsertBackend({ ...f.store.getBackend("pi").descriptor, id: "other-backend" });
    const updated = f.store.getSession("session-1"); f.store.updateSession("session-1", { binding: second }, updated.revision);
    const path = f.store.filePath; f.store.close(); f.replaceStore(new OperationalStore(path));
    expect(f.store.listSessionNativeBindings("session-1", "pi", 1, Date.now())).toEqual(firstHistory);
    expect(f.store.listSessionNativeBindings("session-1", "pi", 2, Date.now())).toContainEqual(second);
    expect(f.store.listSessionNativeBindings("session-1", "pi", 2, 0)).toEqual([]);
    expect(f.store.listSessionNativeBindings("session-1", "other-backend", 2, Date.now())).toEqual([]);
    expect(f.store.listSessionNativeBindings("other-session", "pi", 2, Date.now())).not.toContainEqual(first);
  });

  it("requires the current native leaf and a completed Codex turn before repairing a rollout", () => {
    const { store } = createFixture("codex", "shared-thread");
    const base = { backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0, traceId: "history" };
    const { opaqueRef } = store.getSession(base.sessionId).descriptor.binding;
    const marker = (leafId: string) => store.appendEvent({ ...base, id: "marker-" + leafId,
      payload: { type: "native_session_changed", opaqueRef, leafId } });
    const status = (entryId: string, turnStatus: string) => store.appendEvent({ ...base, id: "receipt-" + entryId,
      metadata: { namespace: "codex.native_history", fields: { nativeHydration: true,
        nativeBindingFingerprint: `sha256:${createHash("sha256").update(opaqueRef).digest("hex")}`, turnId: "turn-" + entryId, turnStatus } },
      payload: { type: "status", key: "native_turn_" + turnStatus, text: turnStatus, nativeHistory: { identity: { entryId } } } });
    status("one", "completed");
    expect(store.findCompletedCodexTurn(base.sessionId, opaqueRef)).toBeUndefined();
    marker("one");
    expect(store.findCompletedCodexTurn(base.sessionId, opaqueRef)).toBe("turn-one");
    expect(store.findCompletedCodexTurn(base.sessionId, opaqueRef + "-other")).toBeUndefined();
    status("two", "failed");
    marker("two");
    expect(store.findCompletedCodexTurn(base.sessionId, opaqueRef)).toBeUndefined();
    status("three", "completed");
    marker("three");
    expect(store.findCompletedCodexTurn(base.sessionId, opaqueRef)).toBe("turn-three");
    store.createSession({ ...store.getSession(base.sessionId).descriptor, id: "another-task",
      binding: { opaqueRef: "another-reference", nativeSessionId: "shared-thread", generation: 0 } });
    expect(store.findCompletedCodexTurn(base.sessionId, opaqueRef)).toBeUndefined();
  });

  it("reopens legacy Codex memory events with the same private projection without weakening native replay checks", () => {
    const f = createFixture("codex"), file = f.store.filePath;
    const base = { backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0, traceId: "codex-fixture" };
    const callId = "read", name = "joko_joko_memory_a07305b8fd52/memory_read";
    const nativeHistory = { identity: { entryId: callId } };
    const binding = f.store.getSession(base.sessionId).descriptor.binding;
    const metadata = { namespace: "codex.native_history", fields: {
      nativeBindingFingerprint: `sha256:${createHash("sha256").update(binding.opaqueRef).digest("hex")}`,
      nativeHydration: true, nativeEntryType: "mcpToolCall", entryId: callId, turnId: "turn", turnStatus: "completed"
    } };
    // Insert the original event shapes as written by the old adapter, before redaction.
    const start = { ...base, id: "old-start", metadata,
      payload: { type: "tool_start" as const, callId, name, input: "sentinel-entry", nativeHistory } };
    const result = { ...base, id: "old-result", metadata,
      payload: { type: "tool_result" as const, callId, name, output: "sentinel-body", isError: false, nativeHistory } };
    const first = f.store.appendEvent(start), last = f.store.appendEvent(result);
    f.store.appendEvent({ ...base, id: "old-progress",
      metadata: { namespace: "codex.app_server", fields: { method: "item/mcpToolCall/progress" } },
      payload: { type: "tool_update", callId, name, outputMode: "replace", output: "sentinel-progress" } });
    const ordinary = { ...result, id: "ordinary", payload: { ...result.payload, name: "joko_records_a07305b8fd52/memory_read", output: "visible" } };
    f.store.appendEvent(ordinary);
    f.store.appendEvent({ ...result, id: "other-source", metadata: { ...metadata, namespace: "other.native_history" },
      payload: { ...result.payload, output: "other-visible" } });
    f.store.close();
    f.replaceStore(new OperationalStore(file));
    const input = "[private memory payload withheld]", output = "[private memory result withheld]";
    const replay = { ...result, payload: { ...result.payload, output } };
    expect(f.store.appendEventIfAbsent({ ...start, payload: { ...start.payload, input } }))
      .toEqual({ ...first, payload: { ...start.payload, input } });
    expect(f.store.appendEventIfAbsent(replay)).toEqual({ ...last, payload: replay.payload });
    expect(f.store.findEvent("old-progress")?.payload).toMatchObject({ name, callId, output, outputMode: "replace" });
    expect(f.store.findEvent("other-source")?.payload).toMatchObject({ name, output: "other-visible" });
    expect(f.store.findEvent("ordinary")?.payload).toEqual(ordinary.payload);
    const handoff = f.store.readSessionRuntimeHandoffHistory(base.sessionId);
    expect(handoff.map(event => event.id)).toEqual(expect.arrayContaining([start.id, result.id, "old-progress"]));
    expect(JSON.stringify(handoff.map(event => event.payload))).not.toContain("sentinel-");
    for (const changed of [{ isError: true }, { callId: "other" }, { name: "joko_joko_memory_a07305b8fd52/memory_review" }]) {
      expect(() => f.store.appendEventIfAbsent({ ...replay, payload: { ...replay.payload, ...changed } })).toThrow("Deterministic event ID collision");
    }
    expect(() => f.store.appendEventIfAbsent({ ...ordinary, payload: { ...ordinary.payload, output: "different" } }))
      .toThrow("Deterministic event ID collision");
    // This is a read projection, not a rewrite or a second durable receipt.
    f.store.close();
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      expect(db.prepare("SELECT payload_json FROM events WHERE id = ?").get(result.id)?.["payload_json"]).toContain("sentinel-body");
    } finally { db.close(); }
  });

  it("projects only confirmed Claude memory calls from old root and hydrated records on deterministic replay", () => {
    const f = createFixture("claude-agent-sdk-stdio"), file = f.store.filePath;
    const base = { backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0, traceId: "claude-fixture" };
    const name = "mcp__joko_" + createHash("sha256").update("joko_memory").digest("hex").slice(0, 24) + "__memory_read";
    const callId = "original", input = "[private memory payload withheld]", output = "[private memory result withheld]";
    const call = { kind: "tool_call" as const, callId, name, input: "sentinel-input" };
    const result = { kind: "tool_result" as const, callId, output: "sentinel-body", isError: false };
    const unmatched = { ...result, callId: "another", output: "ordinary result" };
    const live = { ...base, id: "live", metadata: { namespace: "claude-code", fields: { queryGeneration: 1, sessionGeneration: 0 } },
      payload: { type: "message_complete" as const, role: "assistant" as const, blocks: [call, unmatched, result] } };
    const native = { ...base, id: "entry", metadata: { namespace: "claude-code.native_history",
      fields: { nativeHydration: true, nativeMessageType: "assistant" } },
      payload: { type: "message_complete" as const, role: "assistant" as const, blocks: [call], nativeHistory: { identity: { entryId: "entry" } } } };
    const tool = { ...base, id: "reply", metadata: { namespace: "claude-code.native_history",
      fields: { nativeHydration: true, nativeMessageType: "user" } },
      payload: { type: "tool_result" as const, callId, name, output: result.output, isError: false,
        nativeHistory: { identity: { entryId: "reply", parentEntryId: "entry" } } } };
    const ordinary = { ...tool, id: "ordinary-claude", payload: { ...tool.payload, name: "mcp__ordinary__memory_read", output: "ordinary" } };
    const before = f.store.appendEvent(native), after = f.store.appendEvent(tool);
    f.store.appendEvent(live);
    f.store.appendEvent(ordinary);
    f.store.appendEvent({ ...live, id: "other", metadata: { ...live.metadata, namespace: "other" } });
    f.store.close();
    f.replaceStore(new OperationalStore(file));
    const replay = { ...native, payload: { ...native.payload, blocks: [{ ...call, input }] } };
    const receipt = { ...tool, payload: { ...tool.payload, output } };
    expect(f.store.appendEventIfAbsent(replay)).toEqual({ ...before, payload: replay.payload });
    expect(f.store.appendEventIfAbsent(receipt)).toEqual({ ...after, payload: receipt.payload });
    expect(f.store.findEvent("live")?.payload).toEqual({ ...live.payload, blocks: [{ ...call, input }, unmatched, { ...result, output }] });
    expect(f.store.findEvent("other")?.payload).toEqual(live.payload);
    expect(() => f.store.appendEventIfAbsent({ ...receipt, payload: { ...receipt.payload, isError: true } }))
      .toThrow("Deterministic event ID collision");
    expect(() => f.store.appendEventIfAbsent({ ...ordinary, payload: { ...ordinary.payload, output: "changed" } }))
      .toThrow("Deterministic event ID collision");
  });

  it("hides a legacy Claude memory result link on read without changing the shared Blob or its replay identity", () => {
    const f = createFixture("claude-agent-sdk-stdio"), file = f.store.filePath;
    const name = "mcp__joko_" + createHash("sha256").update("joko_memory").digest("hex").slice(0, 24) + "__memory_list";
    const artifact = f.store.putArtifact({ id: "shared-output", sessionId: "session-1", storageKey: "fixture-output",
      sha256: "a".repeat(64), byteLength: 48_000, mimeType: "text/plain", fileName: "mcp-tool-output.txt" }).blob;
    const legacy = { id: "private-result", backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0,
      traceId: "fixture", metadata: { namespace: "claude-code", fields: { queryGeneration: 1, sessionGeneration: 0 } },
      payload: { type: "tool_result" as const, callId: "private", name, output: "sentinel-list", isError: false, artifact } };
    const ordinary = { ...legacy, id: "ordinary-result", payload: { ...legacy.payload, callId: "ordinary",
      name: "mcp__third_party__memory_list", output: "visible" } };
    const other = { ...legacy, id: "other-source", metadata: { ...legacy.metadata, namespace: "other" } };
    const unconfirmed = { ...legacy, id: "incomplete", metadata: { namespace: "claude-code", fields: { queryGeneration: 1 } } };
    const unmatched = { ...legacy, id: "no-call", payload: { ...legacy.payload, callId: "" } };
    const before = f.store.appendEvent(legacy);
    for (const event of [ordinary, other, unconfirmed, unmatched]) f.store.appendEvent(event);
    f.store.close();
    f.replaceStore(new OperationalStore(file));
    const { artifact: _privateOutput, ...result } = legacy.payload;
    const visible = { ...result, output: "[private memory result withheld]" };
    expect(f.store.findEvent(legacy.id)).toEqual({ ...before, payload: visible });
    expect(f.store.listEvents({ sessionId: legacy.sessionId }).find(event => event.id === legacy.id)?.payload).toEqual(visible);
    for (const event of [ordinary, other, unconfirmed, unmatched]) expect(f.store.findEvent(event.id)?.payload).toEqual(event.payload);
    expect(f.store.getArtifact(artifact.id).blob).toEqual(artifact);
    const replay = { ...legacy, payload: { ...legacy.payload, output: visible.output } };
    expect(f.store.appendEventIfAbsent(replay)).toEqual({ ...before, payload: visible });
    for (const payload of [visible, { ...replay.payload, artifact: { ...artifact, id: "different" } },
      { ...replay.payload, artifact: { ...artifact, sha256: "b".repeat(64) } }]) {
      expect(() => f.store.appendEventIfAbsent({ ...replay, payload })).toThrow("Deterministic event ID collision");
    }
    f.store.close();
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const saved = db.prepare("SELECT payload_json FROM events WHERE id = ?").get(legacy.id)!;
      expect(JSON.parse(String(saved["payload_json"]))).toMatchObject({ payload: legacy.payload });
    } finally { db.close(); }
  });

  it("withholds only proven Claude child memory start inputs across publication and cold transcript replay", () => {
    const f = createFixture("claude-agent-sdk-stdio"), file = f.store.filePath;
    const subagentRunId = "claude-task-" + createHash("sha256").update("child-fixture").digest("hex").slice(0, 32);
    const childId = subagentRunId + ":child", run = delegatedRun(subagentRunId, "running", 10);
    appendDelegatedRun(f.store, { ...run, children: [{ ...run.children![0]!, id: childId }] });
    const name = "mcp__joko_" + createHash("sha256").update("joko_memory").digest("hex").slice(0, 24) + "__memory_read";
    const metadata = { namespace: "claude-code.native_tasks", fields: {
      nativeTaskProjection: true, sessionGeneration: 0, queryGeneration: 1
    } };
    const start = (sequence: number, patch: Partial<SubagentTranscriptEntry> = {}) => ({
      id: `legacy-child-${sequence}`, backendId: "pi", targetId: "target-1", sessionId: "session-1",
      runId: "run-1", generation: 0, traceId: "child-fixture", metadata,
      payload: { type: "subagent_transcript" as const, subagentRunId, entry: {
        id: `${subagentRunId}:entry:${sequence}`, sequence, childId, role: "tool" as const, occurredAt: 10 + sequence,
        content: `${name} started.`, toolPhase: "start" as const, toolName: name, toolCallId: "shared-id",
        toolInputJson: '{"entry_id":"child-input-sentinel"}', ...patch
      } }
    });
    // Missing wire fields must be absent: the Store encodes explicit undefined as null.
    const without = (source: ReturnType<typeof start>, key: "toolInputJson" | "childId" | "toolCallId") => {
      const { [key]: _omitted, ...entry } = source.payload.entry;
      return { ...source, payload: { ...source.payload, entry } };
    };
    const legacy = start(1);
    const controls = [
      without(start(2, { toolPhase: "end", content: "unproven old result" }), "toolInputJson"),
      start(3, { toolName: "mcp__ordinary__memory_read" }), without(start(4), "childId"),
      start(5, { id: "another-entry" }), { ...start(6), metadata: { ...metadata, namespace: "other" } },
      { ...start(7), metadata: { ...metadata, fields: { ...metadata.fields, nativeTaskProjection: false } } },
      { ...start(8), metadata: { ...metadata, fields: { ...metadata.fields, sessionGeneration: 1 } } },
      { ...start(9), metadata: { ...metadata, fields: { ...metadata.fields, queryGeneration: 0 } } },
      without(start(10), "toolCallId")
    ];
    const visible = { ...legacy.payload, entry: { ...legacy.payload.entry, toolInputJson: "[private memory payload withheld]" } };
    const published: unknown[] = [];
    f.store.subscribe(event => { if (event.id === legacy.id) published.push(event); });
    const receipt = f.store.appendEventIfAbsent(legacy);
    expect(receipt.payload).toEqual(visible);
    expect(published).toEqual([receipt]);
    for (const control of controls) f.store.appendEvent(control);
    // Generic credential redaction precedes the memory-specific public projection.
    const ordinary = start(11, { toolName: "mcp__ordinary__memory_read",
      toolInputJson: '{"entry_id":"public-entry","key":"credential-sentinel"}' });
    const sanitized = { ...ordinary.payload, entry: { ...ordinary.payload.entry,
      toolInputJson: '{"entry_id":"public-entry","key":"[REDACTED]"}' } };
    expect(f.store.appendEvent(ordinary).payload).toEqual(sanitized);
    f.store.close();
    f.replaceStore(new OperationalStore(file));
    expect(f.store.findEvent(legacy.id)).toEqual(receipt);
    expect(f.store.listEvents({ sessionId: legacy.sessionId }).find(event => event.id === legacy.id)).toEqual(receipt);
    for (const control of controls) expect(f.store.findEvent(control.id)?.payload).toEqual(control.payload);
    expect(f.store.findEvent(ordinary.id)?.payload).toEqual(sanitized);
    const page = { sessionId: legacy.sessionId, subagentRunId, childId, limit: 1 };
    const first = f.store.listSubagentTranscript(page);
    expect(first.entries).toEqual([visible.entry]);
    expect(f.store.listSubagentTranscript({ ...page, pageToken: first.nextPageToken! }).entries)
      .toEqual([controls[0]!.payload.entry]);
    expect(f.store.appendEventIfAbsent(legacy)).toEqual(receipt);
    for (const payload of [visible, start(1, { toolInputJson: "different" }).payload]) {
      expect(() => f.store.appendEventIfAbsent({ ...legacy, payload })).toThrow("Deterministic event ID collision");
    }
    f.store.close();
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT payload_json FROM events WHERE id = ?").get(legacy.id)!;
      expect(JSON.parse(String(row["payload_json"]))).toMatchObject({ payload: legacy.payload });
      const ordinaryRow = db.prepare("SELECT payload_json FROM events WHERE id = ?").get(ordinary.id)!;
      expect(JSON.parse(String(ordinaryRow["payload_json"]))).toMatchObject({ payload: sanitized });
    } finally { db.close(); }
  });

  it("keeps a Side Chat's native prefix private across pagination, search, quotes and a cold restart", () => {
    const f = createFixture(), source = f.store.getSession("session-1").descriptor;
    const fingerprint = (reference: string) => `sha256:${createHash("sha256").update(reference).digest("hex")}`;
    const nativeEvent = (session: typeof source, id: string, entryId: string, parentEntryId: string | undefined, text: string) => f.store.appendEvent({
      id, backendId: session.backendId, targetId: session.targetId, sessionId: session.id, generation: session.binding.generation,
      emittedAt: 100, traceId: id, payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }],
        nativeHistory: { identity: { entryId, ...(parentEntryId === undefined ? {} : { parentEntryId }) } } },
      metadata: { namespace: "native-history", fields: { nativeHydration: true, nativeBindingFingerprint: fingerprint(session.binding.opaqueRef) } }
    });
    // This is deliberately timestamp-free on the native side, as with Codex.
    const projection = (entryId: string, parentEntryId: string | undefined, text: string, turnId: string) => ({
      nativeEntryId: entryId, ...(parentEntryId === undefined ? {} : { nativeParentEntryId: parentEntryId }), projectionKind: "message", contentIndex: 0,
      payload: { type: "message_complete" as const, role: "assistant" as const, blocks: [{ kind: "text" as const, text }] },
      metadata: { namespace: "codex.native_history", fields: { turnId } }
    });
    nativeEvent(source, "source-root", "root", undefined, "Inherited root");
    nativeEvent(source, "source-answer", "answer", "root", "Inherited answer");
    const child = f.store.createSession({ ...source, id: "aside", title: "Side Chat", binding: { opaqueRef: "native/aside", generation: 0 },
      derivationOrigin: { kind: "fork", sideChat: true, sourceSessionId: source.id, sourceMessageId: "answer", sourceEventId: "source-answer" },
      createdAt: 200, updatedAt: 200 }).descriptor;
    // An older implementation may already have projected inherited records.
    nativeEvent(child, "aside-root", "root", undefined, "Inherited root");
    nativeEvent(child, "aside-answer", "answer", "root", "Inherited answer");
    expect(f.store.listEvents({ sessionId: child.id, activeNativeTimeline: true })).toEqual([]);
    const history = { events: [projection("root", undefined, "Inherited root", "first"), projection("answer", "root", "Inherited answer", "last"),
      projection("turn-tail", "answer", "Inherited turn footer", "last")], activeEntryId: "turn-tail" };
    expect([...ensureSideChatHistoryBoundary(f.store, child, history)!].sort()).toEqual(["answer", "root", "turn-tail"]);
    nativeEvent(child, "aside-footer", "turn-tail", "answer", "Inherited turn footer");
    nativeEvent(child, "aside-new", "new", "turn-tail", "Fresh followup");
    expect(f.store.listEvents({ sessionId: child.id, activeNativeTimeline: true }).map(event => event.id)).toEqual(["aside-new"]);
    expect(() => f.store.listEventsAround(child.id, "aside-answer", 5)).toThrow();
    expect(f.store.listEventsAround(child.id, "aside-new", 5).map(event => event.id)).toEqual(["aside-new"]);
    expect(f.store.findVisibleSessionMessageOrigin({ sessionId: child.id, eventId: "aside-answer" })).toBeUndefined();
    expect(f.store.findVisibleSessionMessageOrigin({ sessionId: source.id, eventId: "source-answer" })).toEqual({ messageId: "answer", eventId: "source-answer" });
    expect(f.store.searchSessionMessages({ scope: { sessionId: child.id }, query: "Inherited" }).matches).toEqual([]);
    expect(f.store.searchSessionMessages({ scope: { sessionId: child.id }, query: "Fresh followup" }).matches).toHaveLength(1);
    const latestSource = f.store.getSession(source.id);
    f.store.updateSession(source.id, { title: "Parent still running" }, latestSource.revision);
    const filePath = f.store.filePath; f.store.close(); f.replaceStore(new OperationalStore(filePath));
    const restored = f.store.getSession(child.id).descriptor;
    expect([...readSideChatHistoryBoundary(f.store, restored)!].sort()).toEqual(["answer", "root", "turn-tail"]);
    const advanced = { events: [...history.events, projection("new", "turn-tail", "Fresh followup", "new-turn")], activeEntryId: "new" };
    expect([...ensureSideChatHistoryBoundary(f.store, restored, advanced)!].sort()).toEqual(["answer", "root", "turn-tail"]);
    expect(f.store.listEvents({ sessionId: child.id, activeNativeTimeline: true }).map(event => event.id)).toEqual(["aside-new"]);
  });

  it("projects only enabled bound automations and changes the confirmation on replacement", () => {
    const { store, prompt } = createFixture();
    const initial = store.readSessionArchiveSchedules("session-1");
    const input = { id: "bound-archive", backendId: "pi", targetId: "target-1", sessionMode: "bound" as const,
      sessionId: "session-1", name: "Nightly", kind: "manual" as const, timezone: "UTC", enabled: true,
      prompt, executionSnapshot: { permissionMode: "ask" as const }, overlapPolicy: "queue" as const, misfirePolicy: "run_once" as const };
    store.upsertSchedule({ ...input, id: "persistent", sessionMode: "persistent" });
    store.upsertSchedule({ ...input, id: "disabled", enabled: false });
    expect(store.readSessionArchiveSchedules("session-1")).toEqual(initial);
    const schedule = store.upsertSchedule(input);
    const first = store.readSessionArchiveSchedules("session-1");
    expect(first).toMatchObject({ count: 1, names: ["Nightly"] });
    expect(first.confirmation).not.toBe(initial.confirmation);
    store.upsertSchedule({ ...input, name: "Renamed", expectedRevision: schedule.revision });
    expect(store.readSessionArchiveSchedules("session-1").confirmation).not.toBe(first.confirmation);
  });

  it("persists each exact model speed without turning Ultrafast into ordinary Fast", () => {
    const f = createFixture();
    for (const fastMode of ["ultrafast", true, false] as const) {
      const original = f.store.getSession("session-1");
      f.store.updateSession("session-1", { fastMode }, original.revision);
      const path = f.store.filePath; f.store.close(); f.replaceStore(new OperationalStore(path));
      expect(f.store.getSession("session-1").descriptor.fastMode).toBe(fastMode);
    }
  });
  it("commits the Home context receipt with its native binding and retains an unknown claim through cold restart", () => {
    const f = createFixture(), operation = { id: "home-context-once", kind: "restore_partner_home_context", body: { sessionId: "session-1" } };
    f.store.claimDeferredEffectOperation(operation); f.store.armManualContextRebuild({ sessionId: "session-1", operationId: operation.id });
    const claim = f.store.claimPendingContextRebuild("session-1")!;
    f.store.subscribe(event => { if (event.operationId === operation.id) expect(f.store.getOperation(operation.id).status).toBe("completed"); });
    f.store.completePendingContextRebuild({ sessionId: "session-1", claimToken: claim.claimToken, operationId: operation.id,
      binding: { opaqueRef: "native/restored-home.jsonl", generation: 1 }, handoff: "Visible retained history.", traceId: "home-native-context" });
    expect(f.store.findPendingContextRebuild("session-1")).toBeUndefined(); expect(f.store.getSessionContextHandoff("session-1")).toBeUndefined();
    expect(f.store.getOperation(operation.id)).toMatchObject({ status: "completed", response: { sessionId: "session-1", generation: 1, bindingIdentity: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) } });
    const unknown = { id: "home-context-unknown", kind: operation.kind, body: operation.body }; f.store.claimDeferredEffectOperation(unknown);
    f.store.armManualContextRebuild({ sessionId: "session-1", operationId: unknown.id });
    const file = f.store.filePath; f.store.close(); f.replaceStore(new OperationalStore(file));
    expect(f.store.claimDeferredEffectOperation(operation)).toMatchObject({ claimed: false, value: { sessionId: "session-1", generation: 1 } });
    expect(() => f.store.claimDeferredEffectOperation(unknown)).toThrow(OperationInProgressError);
    expect(f.store.getSession("session-1").descriptor.binding.generation).toBe(1);
    expect(f.store.findPendingContextRebuild("session-1")).toMatchObject({ sourceNativeOpaqueRef: "native/restored-home.jsonl" });
  });
  it("atomically attributes parent and child usage once and keeps immutable Run update snapshots through recovery", () => {
    const f = createFixture(), published: PersistedEvent[] = [];
    const observe = (sourceId: string, tokens: number, measuredAt: number, runId = "run-1") => f.store.recordUsageObservation({
      ownerId: "owner-1", sessionId: "session-1", sourceId, generation: 0, backendId: "pi", providerId: "provider-1", modelId: "model-1",
      measuredAt, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: tokens,
      reportedCostMicros: tokens * 10, currencyCode: "USD", runUsage: { runId, currencyCode: "USD" } });
    f.store.subscribe(event => {
      if (event.payload.type !== "run_state" || event.payload.usage === undefined) return;
      expect(f.store.findEvent(event.id)).toEqual(event);
      expect(f.store.getRun(event.runId!).descriptor.usage).toEqual(event.payload.usage);
      published.push(event);
    });
    observe("session-runtime", 100, 1000);
    const first = published[0]!;
    expect(first.payload).toMatchObject({ type: "run_state", usage: { totalTokens: 100, tokensComplete: true, costMicros: 1000, currencyCode: "USD" } });
    expect(first.payload).not.toHaveProperty("usage.completionEventId");
    const completion = f.store.appendEvent({ id: "run-completion", backendId: "pi", targetId: "target-1", sessionId: "session-1", runId: "run-1",
      generation: 0, traceId: "run:reply", payload: { type: "message_complete", role: "assistant",
        blocks: [{ kind: "text", text: "Completed reply." }], nativeHistory: { identity: { entryId: "native-completion" } } } });
    const anchoredRevision = f.store.getRun("run-1").revision;
    expect(f.store.getRun("run-1").descriptor.usage).toMatchObject({ completionEventId: completion.id, messageId: "native-completion", totalTokens: 100 });
    expect(f.store.findEvent(first.id)?.payload).not.toHaveProperty("usage.completionEventId");
    observe("delegated-run:worker", 40, 1100);
    const combined = f.store.getRun("run-1");
    expect(combined.revision).toBeGreaterThan(anchoredRevision);
    expect(combined.descriptor.usage).toMatchObject({ inputTokens: 140, totalTokens: 140, costMicros: 1400,
      completionEventId: completion.id, messageId: "native-completion", tokensComplete: true, estimated: false, costComplete: true });
    const eventCount = published.length, beforeReplay = combined.revision;
    expect(observe("delegated-run:worker", 40, 1100).changed).toBe(false);
    expect(observe("session-runtime", 100, 1200).changed).toBe(false);
    expect(f.store.getRun("run-1").revision).toBe(beforeReplay);
    expect(published).toHaveLength(eventCount);
    f.store.createRun({ id: "run-2", sessionId: "session-1", source: "user", state: "queued", createdAt: 1300 });
    observe("session-runtime", 130, 1400, "run-2");
    expect(f.store.getRun("run-2").descriptor.usage).toMatchObject({ totalTokens: 30, costMicros: 300 });
    expect(f.store.getRun("run-2").descriptor.usage).not.toHaveProperty("completionEventId");
    expect(f.store.getRun("run-1").descriptor.usage).toEqual(combined.descriptor.usage);
    const file = f.store.filePath; f.store.close(); f.replaceStore(new OperationalStore(file));
    expect(f.store.getRun("run-1").descriptor.usage).toEqual(combined.descriptor.usage);
    expect(observe("delegated-run:worker", 40, 1100).changed).toBe(false);
    expect(f.store.findEvent(first.id)?.payload).toEqual(first.payload);
    expect(f.store.listRuns({ sessionId: "session-1" }).find(run => run.descriptor.id === "run-1")?.descriptor.usage).toEqual(combined.descriptor.usage);
    expect(f.store.summarizeUsageLedger({ ownerId: "owner-1" })).toMatchObject({ totalTokens: 170, costMicros: 1700 });
  });

  it("anchors inherited thread totals, settles the exact tail after a gap, and deduplicates replay across reopen", () => {
    const f = createFixture();
    const counts = (n: number) => ({ inputTokens: n, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: n });
    const base = { ownerId: "owner-1", sessionId: "session-1", sourceId: "thread:a", generation: 0,
      backendId: "pi", providerId: "account", modelId: "banded", runUsage: { runId: "run-1", currencyCode: "USD" } };
    const observe = (total: number, last: number, measuredAt: number, flatRate?: number) => f.store.recordUsageObservation({
      ...base, ...counts(total), measuredAt, threadLastRequest: { ...counts(last), costRates: { inputMicrosPerMillion: 2_000_000 } },
      ...(flatRate === undefined ? {} : { costRates: { inputMicrosPerMillion: flatRate } })
    });
    expect(observe(110, 10, 1000)).toMatchObject({ totalTokens: 10, costMicros: 20, costComplete: true });
    const path = f.store.filePath;
    f.store.close();
    f.replaceStore(new OperationalStore(path));
    expect(observe(108, 8, 1001)).toMatchObject({ changed: false });
    expect(observe(110, 10, 1002)).toMatchObject({ changed: false });
    expect(observe(150, 6, 1003)).toMatchObject({ totalTokens: 40, costMicros: 12, costComplete: false });
    expect(observe(180, 8, 1004, 2_000_000)).toMatchObject({ totalTokens: 30, costMicros: 60, costComplete: true });
    expect(f.store.getRun("run-1").descriptor.usage).toMatchObject({ totalTokens: 80, costMicros: 92, costComplete: false });
    f.store.recordUsageObservation({ ...base, ...counts(500), sourceId: "legacy", measuredAt: 2000 });
    const migrated = { ...base, ...counts(512), sourceId: "thread:legacy", priorSourceId: "legacy", measuredAt: 2001,
      threadLastRequest: { ...counts(5), costRates: { inputMicrosPerMillion: 2_000_000 } } };
    expect(f.store.recordUsageObservation(migrated)).toMatchObject({ totalTokens: 12, costMicros: 10, costComplete: false });
    expect(f.store.recordUsageObservation({ ...migrated, measuredAt: 2002 })).toMatchObject({ changed: false });
  });

  it("counts metered models once per public reply and forgets the sample after its original message is removed", () => {
    const f = createFixture();
    const sessionId = "session-1", runId = "run-1", ownerId = "owner-1";
    const observe = (sourceId: string, modelId: string, count: number) => f.store.recordUsageObservation({
      ownerId, sessionId, sourceId, generation: 0, backendId: "pi", providerId: "provider-1", modelId,
      measuredAt: 1000 + count, inputTokens: count, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: count,
      runUsage: { runId, ...(modelId === "first" ? { modelGroupId: "review" } : {}) }
    });
    const reply = (id: string, text: string) => f.store.appendEvent({ id, backendId: "pi", targetId: "target-1", sessionId, runId,
      generation: 0, traceId: id, payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }] } });
    const read = () => f.store.listRunModelActivity(ownerId, 0, Number.MAX_SAFE_INTEGER);
    observe("a", "first", 1);
    observe("a", "first", 1);
    observe("a", "first", 3);
    reply("empty", "   ");
    expect(read()).toEqual([]);
    const visible = reply("visible", "Private task text");
    observe("b", "second", 4);
    const path = f.store.filePath;
    f.store.close();
    f.replaceStore(new OperationalStore(path));
    const at = visible.emittedAt;
    expect(f.store.listRunModelActivity("other", 0, at)).toEqual([]);
    expect(f.store.listRunModelActivity(ownerId, at + 1, at + 2)).toEqual([]);
    expect(f.store.listRunModelActivity(ownerId, at, at)).toEqual([{ sessionId, automated: false, at, incomplete: false, routes: [
      { backendId: "pi", providerId: "provider-1", modelId: "first", modelGroupId: "review" },
      { backendId: "pi", providerId: "provider-1", modelId: "second" }
    ] }]);
    f.store.runOperation({ id: "remove-reply", kind: "test", body: {} }, () => "ok");
    f.store.commitMessageDeletion({ sessionId, requestedEventId: visible.id, deletedEventIds: [visible.id],
      operationId: "remove-reply", traceId: "remove-reply" });
    expect(read()).toEqual([]);
  });

  it("keeps missing and mixed currency explicit and anchors only a public rendered completion", () => {
    const f = createFixture();
    const observe = (sourceId: string, tokens: number, currencyCode?: string, runId = "run-1") => f.store.recordUsageObservation({
      ownerId: "owner-1", sessionId: "session-1", sourceId, generation: 0, backendId: "pi", providerId: "provider-1", modelId: "model-1",
      measuredAt: 1000, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: tokens,
      ...(currencyCode === undefined ? {} : { reportedCostMicros: tokens, currencyCode }), runUsage: { runId, ...(currencyCode === undefined ? {} : { currencyCode }) } });
    observe("session-runtime", 100);
    expect(f.store.getRun("run-1").descriptor.usage).toMatchObject({ totalTokens: 100, costMicros: 0, estimated: true, costComplete: false });
    expect(f.store.getRun("run-1").descriptor.usage).not.toHaveProperty("currencyCode");
    const append = (id: string, blocks: Extract<PersistedEvent["payload"], { type: "message_complete" }>["blocks"]) =>
      f.store.appendEvent({ id, backendId: "pi", targetId: "target-1", sessionId: "session-1", runId: "run-1", generation: 0, traceId: id,
        payload: { type: "message_complete", role: "assistant", blocks } });
    append("empty-reply", [{ kind: "text", text: "  " }]);
    append("tool-reply", [{ kind: "tool_call", callId: "call", name: "tool", input: "{}" }]);
    expect(f.store.getRun("run-1").descriptor.usage).not.toHaveProperty("completionEventId");
    append("public-reply", [{ kind: "text", text: "Public reply" }]);
    append("later-tool-reply", [{ kind: "tool_result", callId: "call", output: "Done", isError: false }]);
    expect(f.store.getRun("run-1").descriptor.usage).toMatchObject({ completionEventId: "public-reply", messageId: "public-reply" });
    observe("delegated-run:usd", 30, "USD");
    observe("delegated-run:cny", 20, "CNY");
    const summary = f.store.getRun("run-1").descriptor.usage;
    expect(summary).toMatchObject({ totalTokens: 150, costMicros: 0, estimated: true, costComplete: false,
      completionEventId: "public-reply", messageId: "public-reply" });
    expect(summary).not.toHaveProperty("currencyCode");
    f.store.createRun({ id: "run-mixed", sessionId: "session-1", source: "user", state: "queued", createdAt: 1100 });
    observe("mixed:usd", 10, "USD", "run-mixed");
    expect(f.store.getRun("run-mixed").descriptor.usage).toMatchObject({ costMicros: 10, currencyCode: "USD", costComplete: true });
    observe("mixed:cny", 20, "CNY", "run-mixed");
    observe("mixed:later-usd", 30, "USD", "run-mixed");
    expect(f.store.getRun("run-mixed").descriptor.usage).toMatchObject({ totalTokens: 60, costMicros: 0, estimated: false, costComplete: false });
    expect(f.store.getRun("run-mixed").descriptor.usage).not.toHaveProperty("currencyCode");
    f.store.updateRunState({ runId: "run-1", state: "running", traceId: "run:running" });
    f.store.updateRunState({ runId: "run-1", state: "completed", traceId: "run:completed" });
    expect(f.store.listEvents({ sessionId: "session-1" }).filter(event => event.payload.type === "run_state").at(-1)?.payload).toMatchObject({
      state: "completed", usage: summary });
  });

  it("rejects malformed current Run summaries and rolls back invalid Run attribution before consuming a source", () => {
    const f = createFixture();
    const input = { ownerId: "owner-1", sessionId: "session-1", sourceId: "session-runtime", generation: 0, backendId: "pi",
      providerId: "provider-1", modelId: "model-1", measuredAt: 1000, inputTokens: 1, outputTokens: 0, cacheReadTokens: 0,
      cacheWriteTokens: 0, totalTokens: 1, runUsage: { runId: "missing-run" } };
    expect(() => f.store.recordUsageObservation(input)).toThrow("Run not found: missing-run");
    expect(f.store.listUsageLedger({ ownerId: "owner-1" })).toEqual([]);
    expect(f.store.recordUsageObservation({ ...input, runUsage: { runId: "run-1" } }).changed).toBe(true);
    const saved = f.store.findSetting("session", "session-1", "run.usage:run-1")!.value as Record<string, unknown>;
    for (const invalid of [{ ...saved, version: 0 }, { ...saved, legacy: true }, { ...saved, costMicros: 1 },
      { ...saved, totalTokens: Number.MAX_SAFE_INTEGER + 1 }, { ...saved, completionEventId: "completion" },
      { ...saved, completionEventId: " ", messageId: "message" }, { ...saved, currencyCode: "usd" }, { ...saved, estimated: undefined },
      { ...saved, tokensComplete: undefined }, { ...saved, tokensComplete: "complete" }]) {
      f.store.setSetting("session", "session-1", "run.usage:run-1", invalid);
      expect(() => f.store.getRun("run-1")).toThrow("current Run usage summary");
    }
    f.store.setSetting("session", "session-1", "run.usage:run-1", { ...saved, completionEventId: "missing-completion", messageId: "missing-message" });
    expect(() => f.store.getRun("run-1")).toThrow("exact owned message");
    f.store.setSetting("session", "session-1", "run.usage:run-1", saved);
    const summary = f.store.getRun("run-1").descriptor.usage!;
    expect(() => f.store.appendEvent({ backendId: "pi", targetId: "target-1", sessionId: "session-1", runId: "run-1", generation: 0,
      traceId: "forged-run-usage", payload: { type: "run_state", state: "queued", usage: { ...summary, totalTokens: 100 } } })).toThrow("durable service-owned summary");
    f.store.recordUsageObservation({ ...input, runUsage: { runId: "run-1" }, measuredAt: 2000,
      inputTokens: Number.MAX_SAFE_INTEGER, totalTokens: Number.MAX_SAFE_INTEGER });
    const beforeOverflow = f.store.getRun("run-1");
    const overflow = { ...input, sourceId: "delegated-run:overflow", runUsage: { runId: "run-1" }, measuredAt: 2100 };
    expect(() => f.store.recordUsageObservation(overflow)).toThrow("Run usage inputTokens");
    expect(f.store.getRun("run-1")).toEqual(beforeOverflow);
    expect(f.store.summarizeUsageLedger({ ownerId: "owner-1" }).totalTokens).toBe(Number.MAX_SAFE_INTEGER);
    expect(f.store.recordUsageObservation({ ...overflow, inputTokens: 0, totalTokens: 0 }).changed).toBe(false);
  });

  it("preserves native token and cost incompleteness without counting unchanged observations twice", () => {
    const f = createFixture();
    const input = { ownerId: "owner-1", sessionId: "session-1", sourceId: "query:parent", generation: 0, backendId: "pi",
      providerId: "provider-1", modelId: "model-1", measuredAt: 1000, inputTokens: 10, outputTokens: 0, cacheReadTokens: 0,
      cacheWriteTokens: 0, totalTokens: 10, reportedCostMicros: 100, currencyCode: "USD", runUsage: { runId: "run-1", currencyCode: "USD" } };
    f.store.recordUsageObservation(input);
    const completeRun = f.store.getRun("run-1");
    const completeEvent = f.store.listEvents({ sessionId: "session-1" }).filter(event => event.payload.type === "run_state").at(-1)!;
    expect(completeRun.descriptor.usage).toMatchObject({ totalTokens: 10, tokensComplete: true, costMicros: 100, costComplete: true });
    const partial = { ...input, measuredAt: 1001, observedCostComplete: false, runUsage: { ...input.runUsage, tokensComplete: false } };
    expect(f.store.recordUsageObservation(partial)).toMatchObject({ changed: false, totalTokens: 0, costMicros: 0, costComplete: false });
    const partialRun = f.store.getRun("run-1");
    expect(partialRun.revision).toBeGreaterThan(completeRun.revision);
    expect(partialRun.descriptor.usage).toMatchObject({ totalTokens: 10, tokensComplete: false, costMicros: 100, currencyCode: "USD", costComplete: false });
    expect(f.store.findEvent(completeEvent.id)?.payload).toMatchObject({ usage: { tokensComplete: true, costComplete: true } });
    expect(f.store.recordUsageObservation(partial).changed).toBe(false);
    expect(f.store.getRun("run-1")).toEqual(partialRun);
    expect(() => f.store.recordUsageObservation({ ...partial, totalTokens: 11 })).toThrow("Conflicting usage observations");
    f.store.recordUsageObservation({ ...input, measuredAt: 1002, inputTokens: 20, totalTokens: 20, reportedCostMicros: 200 });
    expect(f.store.getRun("run-1").descriptor.usage).toMatchObject({ totalTokens: 20, tokensComplete: false, costMicros: 200, costComplete: false });
    const rated = f.store.recordUsageObservation({ ...input, sourceId: "query:child", measuredAt: 1100, inputTokens: 5, totalTokens: 5,
      reportedCostMicros: undefined, costRates: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000 }, observedCostComplete: false });
    expect(rated).toMatchObject({ changed: true, costMicros: 5, costComplete: false, estimated: true });
    const file = f.store.filePath; f.store.close(); f.replaceStore(new OperationalStore(file));
    expect(f.store.getRun("run-1").descriptor.usage).toMatchObject({ totalTokens: 25, tokensComplete: false, costMicros: 205, costComplete: false, estimated: true });
    expect(f.store.summarizeUsageLedger({ ownerId: "owner-1" })).toMatchObject({ totalTokens: 25, costMicros: 205, costComplete: false });
    f.store.createRun({ id: "run-zero-baseline", sessionId: "session-1", source: "user", state: "queued", createdAt: 1150 });
    const zeroBaseline = { ...input, sourceId: "query:zero-baseline", measuredAt: 1150, inputTokens: 0, totalTokens: 0,
      reportedCostMicros: 0, observedCostComplete: false, runUsage: { runId: "run-zero-baseline", currencyCode: "USD", tokensComplete: false } };
    expect(f.store.recordUsageObservation(zeroBaseline)).toMatchObject({ changed: false, costMicros: 0, costComplete: false });
    expect(f.store.getRun("run-zero-baseline").descriptor.usage).toMatchObject({ totalTokens: 0, tokensComplete: false, costMicros: 0, costComplete: false });
    expect(f.store.recordUsageObservation({ ...zeroBaseline, measuredAt: 1151, inputTokens: 10, totalTokens: 10, reportedCostMicros: 100 }))
      .toMatchObject({ changed: true, costMicros: 100, costComplete: false });
    expect(f.store.getRun("run-zero-baseline").descriptor.usage).toMatchObject({ totalTokens: 10, tokensComplete: false, costMicros: 100, costComplete: false });
    for (const field of ["accountingIncludedInParent", "tokensComplete", "costComplete", "costEstimated"] as const) {
      const run = delegatedRun(`bad-${field}`, "running", 1200);
      expect(() => appendDelegatedRun(f.store, { ...run, usage: { ...run.usage, [field]: "invalid" } } as unknown as SubagentRunDetail)).toThrow(`${field} must be explicitly boolean`);
    }
  });

  it("reads only the latest exact Run model substitution without borrowing another Run", () => {
    const f = createFixture();
    const append = (id: string, runId: string, modelSubstitution?: { selectedModelId: string; actualModelId: string }) => f.store.appendEvent({
      id, backendId: "pi", targetId: "target-1", sessionId: "session-1", runId, generation: 0, traceId: id,
      payload: { type: "message_complete", role: "assistant", blocks: [], ...(modelSubstitution === undefined ? {} : { modelSubstitution }) } });
    expect(f.store.findRunModelSubstitution("run-1")).toBeUndefined();
    expect(() => f.store.findRunModelSubstitution("missing-run")).toThrow("Run not found: missing-run");
    append("substitution:first", "run-1", { selectedModelId: "selected", actualModelId: "actual-first" });
    append("substitution:last", "run-1", { selectedModelId: "selected", actualModelId: "actual-last" });
    append("completion:no-substitution", "run-1");
    f.store.createRun({ id: "run-2", sessionId: "session-1", source: "user", state: "queued", createdAt: 1100 });
    append("substitution:other-run", "run-2", { selectedModelId: "other-selected", actualModelId: "other-actual" });
    expect(f.store.findRunModelSubstitution("run-1")).toEqual({ selectedModelId: "selected", actualModelId: "actual-last" });
    expect(f.store.findRunModelSubstitution("run-2")).toEqual({ selectedModelId: "other-selected", actualModelId: "other-actual" });
  });

  it("persists assistant model substitution before publication and rejects malformed or user-owned facts", () => {
    const f = prepareLearningFixture();
    const modelSubstitution = { selectedModelId: "selected", actualModelId: "actual" };
    const input = { id: "model-facts", backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0, traceId: "model-facts",
      payload: { type: "message_complete" as const, role: "assistant" as const, blocks: [{ kind: "text" as const, text: "Done" }],
        modelSubstitution, usageIsEstimate: true } };
    const published: PersistedEvent[] = [];
    f.store.subscribe(event => { if (event.id === input.id) { expect(f.store.findEvent(event.id)).toEqual(event); published.push(event); } });
    f.store.appendEvent(input);
    expect(published).toHaveLength(1);
    const file = f.store.filePath; f.store.close(); f.replaceStore(new OperationalStore(file));
    expect(f.store.findEvent(input.id)?.payload).toMatchObject({ modelSubstitution, usageIsEstimate: true });
    for (const payload of [{ ...input.payload, role: "user" as const },
      { ...input.payload, modelSubstitution: { ...modelSubstitution, actualModelId: "" } },
      { ...input.payload, modelSubstitution: { ...modelSubstitution, actualModelId: "selected" } }]) {
      expect(() => f.store.appendEvent({ ...input, id: undefined, payload })).toThrow(StoreError);
    }
  });
  it("commits learning receipts with the actual save and updates only the original reply after a late write", () => {
    const f = prepareLearningFixture(), store = f.store;
    const reply = f.reply("original-reply"), rawReply = store.findEvent(reply.id);
    expect(store.sealPartnerLearningTurn(f.source.occurrenceId, reply.id)).toBe(false);
    f.accept();
    const publications: PersistedEvent[] = [];
    store.subscribe(event => {
      if (event.payload.type !== "partner_learning_changed") return;
      expect(store.getMakerMemoryEntry(event.payload.feedback.receipts[0]!.entryId).body).toBe("Private saved preference.");
      expect(store.findEvent(event.id)).toEqual(event);
      publications.push(event);
    });
    let entryId = "";
    store.transaction(owner => {
      const entry = owner.putMakerMemoryEntry({ targetId: "target-1", kind: "user", slug: "preference", title: "Preference",
        description: "A preference", body: "Private saved preference.", mode: "create" });
      entryId = entry.id;
      owner.addPartnerLearningReceipt(f.source.occurrenceId, { kind: "memory", entryId, title: entry.title, action: "created" });
      expect(publications).toEqual([]);
    });
    expect(publications).toEqual([]);
    expect(store.sealPartnerLearningTurn(f.source.occurrenceId, reply.id)).toBe(true);
    expect(publications).toHaveLength(1);
    const firstFeedback = store.getPartnerLearningFeedback(reply.id)!;
    f.reply("later-reply");
    store.addPartnerLearningReceipt(f.source.occurrenceId, { kind: "memory", entryId, title: "Updated preference", action: "updated" });
    expect(store.getPartnerLearningFeedback(reply.id)?.receipts).toEqual([{ kind: "memory", entryId, title: "Updated preference", action: "updated" }]);
    expect(store.getPartnerLearningFeedback("later-reply")).toBeUndefined();
    expect(store.findEvent(reply.id)).toEqual(rawReply);
    expect(store.getPartnerLearningFeedback(reply.id)!.revision).not.toBe(firstFeedback.revision);
    expect(publications).toHaveLength(2);
    expect(store.listEvents({ sessionId: "session-1" }).filter(event => event.payload.type === "message_complete")).toHaveLength(2);
    const cursor = store.health().globalCursor;
    expect(() => store.transaction(owner => {
      owner.putMakerMemoryEntry({ targetId: "target-1", kind: "user", slug: "rollback", title: "Rollback", description: "Rollback",
        body: "Unsaved content", mode: "create" });
      owner.addPartnerLearningReceipt(f.source.occurrenceId, { kind: "memory", entryId: "rollback", title: "Rollback", action: "created" });
      throw new Error("Save rolled back");
    })).toThrow("Save rolled back");
    expect(store.listMakerMemoryEntries({ targetId: "target-1" }).some(entry => entry.slug === "rollback")).toBe(false);
    expect(store.health().globalCursor).toBe(cursor);
    expect(store.getPartnerLearningFeedback(reply.id)?.receipts).toHaveLength(1);
  });

  it("claims learning review once per completion across duplicate turn seals and database reopen", () => {
    const f = prepareLearningFixture(); f.accept();
    const reply = f.reply("review-reply");
    f.store.sealPartnerLearningTurn(f.source.occurrenceId, reply.id);
    const duplicate = { ...f.source, occurrenceId: "second-captured-occurrence", nativeOccurrence: "second-occurrence" };
    f.store.registerPartnerLearningTurn(duplicate, "partner-1");
    f.store.acceptPartnerLearningTurn(duplicate.occurrenceId);
    f.store.sealPartnerLearningTurn(duplicate.occurrenceId, reply.id);
    expect(f.store.claimPartnerLearningReview(reply.id)).toBeUndefined();
    f.store.updateQueueState({ queueItemId: f.source.sourceQueueItemId, attemptId: f.source.sourceAttemptId,
      state: "completed", traceId: "learning:queue-completed" });
    f.store.updateRunState({ runId: f.source.sourceRunId, activeAttemptId: f.source.sourceAttemptId,
      state: "completed", traceId: "learning:completed" });
    expect(f.store.claimPartnerLearningReview(reply.id)).toMatchObject({ reviewClaimed: true, completionEventId: reply.id });
    expect(f.store.claimPartnerLearningReview(reply.id)).toBeUndefined();
    const file = f.store.filePath; f.store.close(); f.replaceStore(new OperationalStore(file));
    expect(f.store.claimPartnerLearningReview(reply.id)).toBeUndefined();
    expect(f.store.findPartnerLearningTurnByCompletion(reply.id)?.reviewClaimed).toBe(true);
  });

  it("retires learning projection when its exact original message is durably deleted", () => {
    const f = prepareLearningFixture(); f.accept();
    const reply = f.reply("deleted-learning-reply");
    f.store.addPartnerLearningReceipt(f.source.occurrenceId, { kind: "memory", entryId: "memory", title: "Preference", action: "created" });
    f.store.sealPartnerLearningTurn(f.source.occurrenceId, reply.id);
    f.store.runOperation({ id: "delete-learning-operation", kind: "delete_message", body: { eventId: reply.id } }, owner => {
      owner.commitMessageDeletion({ sessionId: "session-1", requestedEventId: reply.id, deletedEventIds: [reply.id],
        operationId: "delete-learning-operation", traceId: "learning:delete" }); return {};
    });
    expect(f.store.getPartnerLearningFeedback(reply.id)).toBeUndefined();
    const cursor = f.store.health().globalCursor;
    f.store.addPartnerLearningReceipt(f.source.occurrenceId, { kind: "skill", entryId: "late-skill", title: "Late saved skill", action: "created" });
    expect(f.store.health().globalCursor).toBe(cursor);
    expect(f.store.getPartnerLearningFeedback(reply.id)).toBeUndefined();
    expect(f.store.claimPartnerLearningReview(reply.id)).toBeUndefined();
  });

  it("seals a real nontext assistant completion without fabricating a learning receipt", () => {
    const f = prepareLearningFixture(); f.accept();
    const reply = f.store.appendEvent({ id: "nontext-completion", backendId: "pi", targetId: "target-1", sessionId: "session-1",
      runId: "run-1", attemptId: "learning-attempt", generation: 0, traceId: "learning:nontext", payload: {
        type: "message_complete", role: "assistant", blocks: [{ kind: "thinking", text: "Private generation", redacted: true }] } });
    expect(f.store.sealPartnerLearningTurn(f.source.occurrenceId, reply.id)).toBe(true);
    expect(f.store.getPartnerLearningFeedback(reply.id)).toBeUndefined();
    expect(f.store.listEvents().some(event => event.payload.type === "partner_learning_changed")).toBe(false);
    f.store.updateQueueState({ queueItemId: f.source.sourceQueueItemId, attemptId: f.source.sourceAttemptId,
      state: "completed", traceId: "learning:queue-done" });
    f.store.updateRunState({ runId: f.source.sourceRunId, activeAttemptId: f.source.sourceAttemptId, state: "completed", traceId: "learning:done" });
    expect(f.store.claimPartnerLearningReview(reply.id)).toMatchObject({ completionEventId: reply.id, reviewClaimed: true });
  });

  it("retains a successful learning receipt after archive without admitting further writes or automatic review", () => {
    const f = prepareLearningFixture(); f.accept();
    const reply = f.reply("archived-learning-reply");
    f.store.addPartnerLearningReceipt(f.source.occurrenceId, { kind: "memory", entryId: "memory", title: "Preference", action: "created" });
    const session = f.store.getSession("session-1");
    f.store.updateSession("session-1", { archived: true }, session.revision);
    expect(f.store.acceptPartnerLearningTurn(f.source.occurrenceId)).toBe(true);
    expect(f.store.sealPartnerLearningTurn(f.source.occurrenceId, reply.id)).toBe(true);
    expect(f.store.getPartnerLearningFeedback(reply.id)?.receipts[0]?.entryId).toBe("memory");
    expect(() => f.store.addPartnerLearningReceipt(f.source.occurrenceId, { kind: "skill", entryId: "new-skill", title: "Later", action: "created" }))
      .toThrow(/source changed/u);
    expect(f.store.claimPartnerLearningReview(reply.id)).toBeUndefined();
  });

  it("keeps successful learning saves on an aborted reply while rejecting forged feedback and retired source writes", () => {
    const f = prepareLearningFixture(); f.accept();
    const reply = f.reply("aborted-reply");
    f.store.addPartnerLearningReceipt(f.source.occurrenceId, { kind: "skill", entryId: "skill-1", title: "Review habit", action: "created" });
    f.store.updateQueueState({ queueItemId: f.source.sourceQueueItemId, attemptId: f.source.sourceAttemptId, state: "cancelled", traceId: "learning:cancelled" });
    f.store.updateRunState({ runId: f.source.sourceRunId, activeAttemptId: f.source.sourceAttemptId, state: "aborted", traceId: "learning:aborted" });
    expect(f.store.sealPartnerLearningTurn(f.source.occurrenceId, reply.id)).toBe(true);
    expect(f.store.getPartnerLearningFeedback(reply.id)?.receipts[0]?.kind).toBe("skill");
    expect(f.store.claimPartnerLearningReview(reply.id)).toBeUndefined();
    const delta = f.store.listEvents().find(event => event.payload.type === "partner_learning_changed")!;
    expect(() => f.store.appendEvent({ backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0,
      traceId: "forged-learning", payload: delta.payload })).toThrow(/owned by the Store/u);
    expect(() => f.store.registerPartnerLearningTurn(f.source, "other-partner")).toThrow(/another source/u);
    const session = f.store.getSession("session-1");
    f.store.updateSession("session-1", { binding: { opaqueRef: "native/replacement.jsonl", generation: 1 } }, session.revision);
    expect(() => f.store.addPartnerLearningReceipt(f.source.occurrenceId, { kind: "memory", entryId: "late", title: "Late", action: "created" }))
      .toThrow(/source changed/u);
    expect(f.store.getPartnerLearningFeedback(reply.id)).toBeUndefined();
  });

  it.each([
    { handoff: "Private visible history ".repeat(1_100), budget: "long replay" },
    { handoff: "", budget: "no handoff capacity" }
  ])("adopts a runtime binding and all accepted attempts atomically while retaining parked ownership across reopen ($budget)", ({ handoff }) => {
    const f = createFixture(), store = f.store, handoffs = new SessionRuntimeHandoffStore(store);
    store.upsertBackend({ ...store.getBackend("pi").descriptor, id: "second-runtime" });
    const original = store.appendEvent({
      backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0, traceId: "handoff-visible-user",
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Visible original request" }] }
    });
    store.createAttempt({ id: "handoff-attempt", runId: "run-1", ordinal: 1, generation: 0, startedAt: 3 });
    store.runOperation({ id: "handoff-prompt", kind: "prompt", body: f.prompt }, owner => {
      owner.enqueueQueueItem({ id: "handoff-queue", sessionId: "session-1", runId: "run-1", attemptId: "handoff-attempt",
        operationId: "handoff-prompt", disposition: "prompt", body: f.prompt }); return {};
    });
    const source = { backendId: "pi", binding: store.getSession("session-1").descriptor.binding, backendInstanceGeneration: 0, cursor: original.globalCursor.toString(),
      targetId: "target-1", targetRevision: store.getTarget("target-1").revision.toString(), workspaceRoot: "D:/workspace", realWorkspaceRoot: "D:/workspace",
      worktreeJson: "null", permissionMode: "ask" as const, planMode: false, promptDigest: "a".repeat(64),
      contextTokens: 321, modelId: null };
    const profile = { backendId: "second-runtime", providerId: "test", modelId: "text", fastMode: false };
    const binding = { opaqueRef: "native/second", nativeSessionId: "second", generation: 1 };
    handoffs.stage("session-1", 1, profile, "agent");
    handoffs.transition("session-1", 1, { generation: 1, source: "agent", profile, origin: source, phase: "unknown", effect: "create" });
    expect(() => store.adoptSessionRuntimeHandoff("session-1", 1)).toThrow(/receipt/u);
    expect(store.getRetainedSessionContextCursors("session-1")).toBeUndefined();
    expect(store.getQueueItem("handoff-queue").attemptId).toBe("handoff-attempt");
    handoffs.transition("session-1", 1, { generation: 1, source: "agent", profile, origin: source, phase: "ready",
      binding, backendInstanceGeneration: 0, resumed: false, handoff, switchContext: { hasHistory: !!handoff } });
    const { modelId: _model, ...incomplete } = source;
    const record = handoffs.read("session-1")!;
    expect(() => readRuntimeHandoffRecord({ ...record, adopted: { profile, binding } })).toThrow(/current-v1/u);
    expect(() => readRuntimeHandoffRecord({ ...record, pending: { ...record.pending, switchContext: undefined } })).toThrow(/current-v1/u);
    expect(() => readRuntimeHandoffRecord({ ...record, pending: { ...record.pending, resumed: true } })).toThrow(/current-v1/u);
    expect(() => readRuntimeHandoffRecord({ ...record, pending: { ...record.pending, origin: incomplete } })).toThrow(/current-v1/u);
    for (const patch of [{ modelId: "late-model" }, { providerId: "late-provider" }]) {
      expect(() => store.transaction(owner => {
        owner.updateSession("session-1", patch, owner.getSession("session-1").revision);
        owner.adoptSessionRuntimeHandoff("session-1", 1);
      })).toThrow(/runtime authority/u);
      expect(handoffs.read("session-1")?.pending?.phase).toBe("ready");
      expect(handoffs.read("session-1")?.adopted).toBeUndefined();
      expect(store.getQueueItem("handoff-queue").attemptId).toBe("handoff-attempt");
      expect(store.listEvents().some(event => event.payload.type === "runtime_handoff")).toBe(false);
    }
    const observed: string[] = [];
    store.subscribe(event => { if (event.payload.type === "runtime_handoff") observed.push(store.getSession("session-1").descriptor.backendId); });
    store.adoptSessionRuntimeHandoff("session-1", 1);
    expect(observed).toEqual(["second-runtime"]);
    expect(store.getTarget("target-1").descriptor.backendId).toBe("pi");
    const queued = store.getQueueItem("handoff-queue");
    expect(queued.body).toEqual(f.prompt); expect(queued.state).toBe("accepted");
    expect(store.getAttempt(queued.attemptId!).descriptor.generation).toBe(1);
    const path = store.filePath; store.close(); f.replaceStore(new OperationalStore(path));
    const reopened = new SessionRuntimeHandoffStore(f.store);
    expect(reopened.read("session-1")?.adopted).toEqual({ profile, binding });
    expect(() => readRuntimeHandoffRecord({ ...reopened.read("session-1"), adopted: { profile } })).toThrow(/current-v1/u);
    expect(f.store.getRetainedSessionContextCursors("session-1")?.has(original.globalCursor)).toBe(true);
    expect(f.store.findVisibleSessionMessageOrigin({ sessionId: "session-1", eventId: original.id }))
      .toEqual({ eventId: original.id, messageId: original.id });
    expect(f.store.findVisibleSessionMessageOrigin({ sessionId: "session-1", eventId: original.id, includeRetainedContext: false })).toBeUndefined();
    expect(reopened.read("session-1")?.parked).toEqual([{
      backendId: "pi", binding: source.binding, backendInstanceGeneration: 0, cursor: source.cursor, contextTokens: 321
    }]);
    expect(reopened.claimInjection("session-1", queued.id)).toEqual(handoff ? { text: handoff, switchContext: { hasHistory: true } } : undefined);
    expect(() => f.store.createSession({ ...f.store.getSession("session-1").descriptor, id: "steal-parked", backendId: "pi", binding: source.binding }))
      .toThrow(/reserved/u);
    if (handoff) {
      const current = f.store.getSession("session-1");
      f.store.updateSession("session-1", { binding: { opaqueRef: "native/new-context", generation: 2 } }, current.revision);
      expect(() => reopened.claimInjection("session-1", queued.id)).toThrow(/another native binding/u);
      reopened.releaseUndispatchedInjection("session-1", queued.id);
      expect(reopened.claimInjection("session-1", queued.id)).toBeUndefined();
      expect(reopened.read("session-1")?.injection).toBeUndefined();
    }
    reopened.stage("session-1", 2, profile, "fallback");
    expect(reopened.read("session-1")?.adopted).toBeUndefined();
    reopened.cancel("session-1", 3);
    expect(reopened.read("session-1")?.adopted).toBeUndefined();
  });

  it.each(["session", "runtime"] as const)("adopts only a distinct verified model window history for %s selections", scope => {
    const f = createFixture(), store = f.store, handoffs = new SessionRuntimeHandoffStore(store);
    const sessionId = "session-1";
    const original = store.updateSession(sessionId, { providerId: "test", modelId: "wide" }).descriptor;
    const origin = { backendId: "pi", binding: original.binding, backendInstanceGeneration: 0, cursor: "0",
      targetId: "target-1", targetRevision: store.getTarget("target-1").revision.toString(), workspaceRoot: "D:/workspace", realWorkspaceRoot: "D:/workspace",
      worktreeJson: "null", permissionMode: "ask" as const, planMode: false, promptDigest: "a".repeat(64),
      contextTokens: 18_000, providerId: "test", modelId: "wide" };
    const profile = { backendId: "pi", providerId: "test", modelId: "small", fastMode: false };
    const windowSwitch = { scope, targetWindow: 20_000 };
    handoffs.stage(sessionId, 1, profile, "agent", { fresh: true, windowSwitch, routeActor: "user" });
    const ready = { ...handoffs.read(sessionId)!.pending!, phase: "ready" as const, origin, backendInstanceGeneration: 0,
      binding: { ...original.binding, generation: original.binding.generation + 1 }, resumed: false, handoff: "Earlier messages" };
    handoffs.transition(sessionId, 1, ready);
    expect(() => store.adoptSessionRuntimeHandoff(sessionId, 1)).toThrow(/new native history/u);
    expect(store.getSession(sessionId).descriptor.binding).toEqual(original.binding);
    expect(store.listEvents({ sessionId }).filter(event => event.payload.type === "runtime_handoff")).toHaveLength(0);
    const record = handoffs.read(sessionId)!;
    for (const invalid of [{ fresh: false }, { resumed: true }, { nativeProvider: true },
      { windowSwitch: { ...windowSwitch, targetWindow: 0 } }, { windowSwitch: { ...windowSwitch, scope: "guest" } }]) {
      expect(() => readRuntimeHandoffRecord({ ...record, pending: { ...record.pending, ...invalid } })).toThrow(/current-v1/u);
    }
    const binding = { generation: ready.binding.generation, opaqueRef: "native/fresh-history", nativeSessionId: "fresh-history" };
    handoffs.transition(sessionId, 1, { ...ready, binding, windowSwitch: { scope, targetWindow: 12_500 } });
    handoffs.transition(sessionId, 1, { ...ready, binding });
    const file = store.filePath;
    store.close();
    f.replaceStore(new OperationalStore(file));
    expect(f.store.adoptSessionRuntimeHandoff(sessionId, 1).descriptor).toMatchObject({ binding, modelId: scope === "session" ? "small" : "wide" });
    expect(new SessionRuntimeHandoffStore(f.store).claimInjection(sessionId, "first")).toEqual({ text: "Earlier messages", modelWindow: 12_500 });
  });

  function adoptRuntime(f: ReturnType<typeof createFixture>) {
    const { store } = f, handoffs = new SessionRuntimeHandoffStore(store);
    const sessionId = "session-1", session = store.getSession(sessionId).descriptor;
    const { backendId, targetId, permissionMode, planMode, binding } = session;
    const target = store.getTarget(targetId), workspaceRoot = target.descriptor.workspaceRoot;
    const origin = { backendId, binding, targetId, targetRevision: target.revision.toString(),
      workspaceRoot, realWorkspaceRoot: workspaceRoot, worktreeJson: "null", permissionMode, planMode,
      ...(session.providerId ? { providerId: session.providerId } : {}), modelId: session.modelId ?? null, promptDigest: "a".repeat(64),
      backendInstanceGeneration: store.getBackend(backendId).descriptor.instanceGeneration, cursor: "0" };
    const profile = { backendId: "next-runtime", providerId: "test", modelId: "text", fastMode: false };
    store.upsertBackend({ ...store.getBackend(backendId).descriptor, id: profile.backendId });
    const claimed = "Original prepared handoff";
    const metrics = { handoffCoverage: "complete", workLedgerCount: 7, handoffTokens: 979 } as const;
    handoffs.stage(sessionId, 1, profile, "agent");
    handoffs.transition(sessionId, 1, { generation: 1, source: "agent", profile, phase: "ready", origin,
      binding: { opaqueRef: "native/adopted-handoff.jsonl", nativeSessionId: "adopted-handoff", generation: binding.generation + 1 },
      backendInstanceGeneration: origin.backendInstanceGeneration, resumed: false, handoff: claimed, handoffMetrics: metrics, switchContext: { hasHistory: true } });
    const adopted = store.adoptSessionRuntimeHandoff(sessionId, 1);
    const event = store.listEvents({ sessionId, activeNativeTimeline: true }).find(row => row.payload.type === "runtime_handoff")!;
    return { handoffs, sessionId, binding: adopted.descriptor.binding, claimed, metrics, event, adopted };
  }

  it.each([40_000, null])("retains parked usage and original queue ownership across reopen with %s tokens", parkedContextTokens => {
    const f = createFixture(), { handoffs, sessionId, claimed } = adoptRuntime(f);
    const original = handoffs.read(sessionId)!;
    const switchContext = { hasHistory: true, parkedContextTokens };
    const injected = { ...original.injection!, switchContext };
    handoffs.save(sessionId, { ...original, injection: injected });
    const path = f.store.filePath;
    f.store.close();
    f.replaceStore(new OperationalStore(path));
    const reopened = new SessionRuntimeHandoffStore(f.store);
    expect(reopened.claimInjection(sessionId, "first")).toEqual({ text: claimed, switchContext });
    expect(() => reopened.discardEmptyDelta(sessionId, "first")).toThrow(/empty switch delta/u);
    reopened.releaseUndispatchedInjection(sessionId, "first");
    expect(reopened.claimInjection(sessionId, "next")).toEqual({ text: claimed, switchContext });
    for (const invalid of [-1, 0, "40000", 3.5]) {
      expect(() => readRuntimeHandoffRecord({ ...original, injection: { ...injected,
        switchContext: { hasHistory: true, parkedContextTokens: invalid } } })).toThrow(/current-v1/u);
    }
    reopened.save(sessionId, { ...original, injection: { ...injected, switchContext: { ...switchContext, hasHistory: false } } });
    reopened.claimInjection(sessionId, "owner");
    expect(() => reopened.discardEmptyDelta(sessionId, "wrong")).toThrow(/original input/u);
    reopened.discardEmptyDelta(sessionId, "owner");
    expect(reopened.claimInjection(sessionId, "later")).toBeUndefined();
  });

  it("keeps only the bounded consumption preview of the accepted runtime handoff across reopen", () => {
    const f = createFixture(), { handoffs, sessionId, binding, claimed, metrics, event } = adoptRuntime(f);
    const applied = { text: `Visible beginning\n${"\u0001".repeat(3_500)}\nVisible end 🚀`, condensed: true, handoffTokens: 910 };
    expect(handoffs.inspect(sessionId, event!.id)).toEqual({ consumed: false, preview: claimed, characters: claimed.length, metrics });
    expect(handoffs.inspect("another-session", event!.id)).toBeUndefined();
    expect(handoffs.claimInjection(sessionId, "original-queue")).toEqual({ text: claimed, switchContext: { hasHistory: true } });
    handoffs.prepareInjection(sessionId, "original-queue", "original-attempt", applied);
    handoffs.consumeInjection(sessionId, "another-queue", "original-attempt");
    expect(handoffs.consumption(sessionId, binding.generation)).toBeUndefined();
    expect(handoffs.read(sessionId)?.injection?.queueItemId).toBe("original-queue");

    const path = f.store.filePath;
    f.store.close();
    f.replaceStore(new OperationalStore(path));
    const reopened = new SessionRuntimeHandoffStore(f.store);
    reopened.consumeInjection(sessionId, "original-queue", "stale-attempt");
    expect(reopened.inspect(sessionId, event!.id)?.consumed).toBe(false);
    reopened.consumeInjection(sessionId, "original-queue", "original-attempt");
    expect(reopened.claimInjection(sessionId, "next-queue")).toBeUndefined();
    const receipt = reopened.consumption(sessionId, binding.generation)!;
    expect(receipt).toMatchObject({ queueItemId: "original-queue", characters: applied.text.length,
      metrics: { ...metrics, handoffCoverage: "condensed", handoffTokens: applied.handoffTokens } });
    expect(receipt.preview).toMatch(/^Visible beginning\n[\s\S]*Visible end 🚀$/u);
    expect(receipt.preview.length).toBeLessThanOrEqual(2_048);
    expect(Buffer.byteLength(JSON.stringify(receipt.preview))).toBeLessThanOrEqual(6 * 1024);
    expect(reopened.inspect(sessionId, event!.id)).toMatchObject({ consumed: true, preview: receipt.preview, metrics: receipt.metrics });
    reopened.consumeInjection(sessionId, "original-queue", "original-attempt");
    expect(reopened.consumption(sessionId, binding.generation)).toEqual(receipt);
    reopened.clearConsumptions(sessionId);
    expect(reopened.inspect(sessionId, event!.id)).toBeUndefined();
  });

  it("projects the runtime handoff from its original adoption only across a same-binding generation advance", () => {
    const f = createFixture(), { store } = f;
    const { event, sessionId, binding, adopted } = adoptRuntime(f);
    const fingerprint = (ref: string) => `sha256:${createHash("sha256").update(ref).digest("hex")}`;
    expect(event.metadata).toMatchObject({ namespace: "joko.runtime_handoff", fields: {
      nativeBindingFingerprint: fingerprint(binding.opaqueRef), sourceBackendId: "pi", sourceGeneration: binding.generation - 1
    } });
    expect(() => store.appendEvent({ sessionId, backendId: adopted.descriptor.backendId, targetId: adopted.descriptor.targetId,
      generation: binding.generation, traceId: "forged-handoff", payload: event.payload, metadata: event.metadata }))
      .toThrow(/adoption/u);
    const promoted = store.updateSession(sessionId, { binding: { ...binding, generation: binding.generation + 1 } }, adopted.revision);
    const read = () => store.listEvents({ sessionId, activeNativeTimeline: true, afterCursor: event.globalCursor - 1n });
    expect(store.findEvent(event.id)).toEqual(event);
    expect(read().filter(row => row.payload.type === "runtime_handoff")).toEqual([event]);
    store.updateSession(sessionId, { binding: { opaqueRef: "native/different.jsonl", nativeSessionId: "different",
      generation: binding.generation + 2 } }, promoted.revision);
    expect(read().some(row => row.id === event.id)).toBe(false);
  });

  it("publishes immutable owner Device content only after commit and keeps Session routing strict", () => {
    const { store } = createFixture();
    store.createConnection({ id: "name-connection", deviceId: "name-device", name: "Unchanged label",
      device: { defaultName: "Native A", kind: "desktop" }, authKeyDigest: "device-name-digest" });
    const published: PersistedEvent[] = [];
    store.subscribe((event) => {
      expect(store.findEvent(event.id)).toEqual(event);
      published.push(event);
    });
    store.transaction((transaction) => {
      const changed = transaction.renameDevice("name-device", "Native A");
      const event = transaction.listEvents().at(-1)!;
      expect(event.payload).toMatchObject({ type: "device_changed", device: {
        name: "Native A", defaultName: "Native A", manualName: "Native A", revision: changed.revision.toString(),
        connectionIds: ["name-connection"] } });
      expect(event.revision).toBe(changed.revision);
      expect(published).toEqual([]);
    });
    expect(published).toHaveLength(1);
    const defaultB = store.refreshDeviceDefaultName("name-device", "Native B");
    expect(published.at(-1)!.payload).toMatchObject({ device: { name: "Native A", defaultName: "Native B",
      manualName: "Native A", revision: defaultB.revision.toString() } });
    const before = store.health();
    store.refreshDeviceDefaultName("name-device", "Native B");
    store.touchConnection("name-connection", Date.now());
    expect(store.health().revision).toBe(before.revision);
    expect(store.health().globalCursor).toBe(before.globalCursor);
    const observed = store.getDevice("name-device");
    expect(() => store.transaction((transaction) => {
      transaction.resetDeviceName("name-device");
      throw new Error("Device rollback");
    })).toThrow("Device rollback");
    expect(store.getDevice("name-device")).toEqual(observed);
    expect(published).toHaveLength(2);
    const reset = store.resetDeviceName("name-device");
    const resetEvent = published.at(-1)!;
    expect(resetEvent.payload).toMatchObject({ type: "device_changed", device: {
      name: "Native B", defaultName: "Native B", revision: reset.revision.toString() } });
    if (resetEvent.payload.type !== "device_changed") throw new Error("Device event is missing.");
    expect(resetEvent.payload.device.manualName).toBeUndefined();
    expect(store.listEvents({ sessionId: "session-1" }).every((event) => event.payload.type !== "device_changed")).toBe(true);
    expect(published[0]!.payload).toMatchObject({ device: { defaultName: "Native A", manualName: "Native A" } });
    expect(() => store.appendEvent({ backendId: "pi", targetId: "target-1", sessionId: "session-1",
      generation: 0, traceId: "adapter-forgery", payload: resetEvent.payload })).toThrow(/owned by the Store/u);
    store.close();
    const database = new DatabaseSync(store.filePath);
    try {
      expect(database.prepare("SELECT backend_id, target_id, session_id FROM events WHERE id = ?").get(resetEvent.id))
        .toMatchObject({ backend_id: null, target_id: null, session_id: null });
      expect(() => database.prepare("UPDATE events SET target_id = 'target-1' WHERE id = ?").run(resetEvent.id)).toThrow(/CHECK/u);
      expect(() => database.prepare("UPDATE events SET payload_json = ? WHERE id = ?")
        .run(JSON.stringify({ payload: { type: "status", key: "forged-owner" } }), resetEvent.id)).toThrow(/CHECK/u);
    } finally { database.close(); }
    const reopened = new OperationalStore(store.filePath);
    try { expect(reopened.findEvent(resetEvent.id)).toEqual(resetEvent); } finally { reopened.close(); }
  });

  it("persists default and manual Device names with reset and deferred pairing across reopen", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "joko-device-name-"));
    const fileName = path.join(directory, "operational.sqlite");
    let store = new OperationalStore(fileName);
    cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
    const connection = store.createConnection({ id: "phone-connection", deviceId: "phone", name: "Connection label",
      device: { defaultName: "Native phone", kind: "mobile" }, authKeyDigest: "phone-digest" });
    const initial = store.getDevice("phone");
    expect(initial).toMatchObject({ name: "Native phone", defaultName: "Native phone" });
    expect(initial.manualName).toBeUndefined();
    const manual = store.renameDevice("phone", " Native phone ", initial.revision);
    expect(manual.manualName).toBe("Native phone");
    expect(manual.revision).toBeGreaterThan(initial.revision);
    const updated = store.refreshDeviceDefaultName("phone", "Latest native phone");
    expect(updated).toMatchObject({ name: "Native phone", manualName: "Native phone", defaultName: "Latest native phone" });
    store.createPairing({ id: "pending-phone", codeDigest: "pairing-digest", expiresAt: Date.now() + 60_000,
      device: { id: "other-phone", defaultName: "Other native phone", manualName: "Other phone label", kind: "mobile" } });
    store.close();
    store = new OperationalStore(fileName);
    expect(store.getDevice("phone")).toEqual(updated);
    expect(store.getPairing("pending-phone").device).toMatchObject({ defaultName: "Other native phone", manualName: "Other phone label" });
    expect(() => store.resetDeviceName("phone", initial.revision)).toThrow(RevisionConflictError);
    const reset = store.resetDeviceName("phone", updated.revision);
    expect(reset).toMatchObject({ name: "Latest native phone", defaultName: "Latest native phone" });
    expect(reset.manualName).toBeUndefined();
    expect(reset.revision).toBeGreaterThan(updated.revision);
    const current = store.refreshDeviceDefaultName("phone", "Current native phone");
    expect(current.name).toBe("Current native phone");
    expect(store.getSnapshot().devices.find((device) => device.id === "phone")).toEqual(current);
    expect(store.getConnection(connection.id).name).toBe("Connection label");
    expect(() => store.renameDevice("phone", "x".repeat(129))).toThrow(/invalid/u);
    expect(store.renameDevice("phone", "x".repeat(128)).manualName).toHaveLength(128);
    const other = store.consumePairing({ pairingId: "pending-phone", codeDigest: "pairing-digest",
      connectionId: "other-connection", connectionName: "Other connection label", authKeyDigest: "other-digest" });
    expect(store.getDevice(other.deviceId)).toMatchObject({ name: "Other phone label", defaultName: "Other native phone", manualName: "Other phone label" });
    store.revokeDevice("phone");
    expect(() => store.resetDeviceName("phone")).toThrow(AuthorizationError);
    expect(() => store.refreshDeviceDefaultName("phone", "Late source")).toThrow(AuthorizationError);
  });

  it("persists maintenance scan, job, and effect receipts without invalidating the product revision fence", async () => {
    const fixture = createFixture();
    const filePath = fixture.store.filePath;
    fixture.store.createMaintenanceScan({
      id: "history-scan-1",
      kind: "history",
      payload: { projection: "frozen" },
      expiresAt: 10_000,
      createdAt: 100
    });
    fixture.store.transaction((store) => {
      expect(store.claimMaintenanceScan("history", "history-scan-1", 101)?.state).toBe("claimed");
      store.createMaintenanceJob<{ installationPrepared: boolean }, { reclaimedBytes: number }>({
        id: "history-scan-1",
        kind: "history",
        scanId: "history-scan-1",
        phase: "preparing",
        percent: 1,
        cancellable: true,
        payload: { installationPrepared: false },
        effects: [{
          id: "binding-1",
          kind: "history_binding",
          payload: { operationId: "reset-1" }
        }],
        createdAt: 101
      });
    });
    const expectedRevision = fixture.store.health().revision;
    fixture.store.updateMaintenanceJob({
      kind: "history",
      id: "history-scan-1",
      status: "running",
      phase: "copying",
      percent: 20,
      cancellable: true,
      cancelRequested: false,
      payload: { installationPrepared: false },
      updatedAt: 102
    });
    fixture.store.updateMaintenanceEffect({
      jobId: "history-scan-1",
      id: "binding-1",
      state: "prepared",
      payload: { operationId: "reset-1", replacement: "native/new.jsonl" },
      updatedAt: 102
    });
    expect(fixture.store.health().revision).toBe(expectedRevision);

    const workingPath = `${filePath}.history-maintenance.work`;
    await expect(fixture.store.createHistoryMaintenanceCopy({ workingPath, expectedRevision })).resolves.toBe(true);
    fixture.store.prepareHistoryMaintenanceCopyReceipt({
      workingPath,
      jobId: "history-scan-1",
      phase: "installing",
      percent: 96,
      payload: { installationPrepared: true },
      effectUpdates: [{
        id: "binding-1",
        state: "prepared",
        payload: { operationId: "reset-1", replacement: "native/new.jsonl" }
      }],
      updatedAt: 103
    });
    fixture.store.installHistoryMaintenanceCopy({ workingPath, expectedRevision, backupEnabled: false });
    fixture.store.close();

    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.getMaintenanceScan("history", "history-scan-1")).toMatchObject({ state: "claimed" });
    expect(reopened.getMaintenanceJob<{ installationPrepared: boolean }>("history", "history-scan-1"))
      .toMatchObject({ status: "running", phase: "installing", percent: 96, payload: { installationPrepared: true } });
    expect(reopened.listMaintenanceEffects("history-scan-1")).toEqual([
      expect.objectContaining({ id: "binding-1", state: "prepared" })
    ]);
  });

  it("atomically installs a verified maintenance copy and preserves the prior database as the latest backup", async () => {
    const fixture = createFixture();
    const expectedRevision = fixture.store.health().revision;
    const workingPath = `${fixture.store.filePath}.history-maintenance.work`;
    await expect(fixture.store.createHistoryMaintenanceCopy({ workingPath, expectedRevision })).resolves.toBe(true);

    const working = new DatabaseSync(workingPath);
    working.prepare("UPDATE product_sessions SET title = ? WHERE id = ?").run("Compacted session", "session-1");
    working.close();

    const installed = fixture.store.installHistoryMaintenanceCopy({
      workingPath,
      expectedRevision,
      backupEnabled: true
    });
    expect(installed).toEqual({
      backupCreated: true,
      backupPath: `${fixture.store.filePath}.history-backup`
    });
    expect(fixture.store.getSession("session-1").descriptor.title).toBe("Compacted session");
    expect(fixture.store.health()).toMatchObject({ foreignKeys: true });

    const backup = new DatabaseSync(`${fixture.store.filePath}.history-backup`, { readOnly: true });
    expect(backup.prepare("SELECT title FROM product_sessions WHERE id = ?").get("session-1"))
      .toMatchObject({ title: "Session" });
    backup.close();
  });

  it("rejects a second process during the maintenance swap before it can recover the active writer's files", async () => {
    const fixture = createFixture(), filePath = fixture.store.filePath;
    const expectedRevision = fixture.store.health().revision;
    const workingPath = `${filePath}.history-maintenance.work`;
    await expect(fixture.store.createHistoryMaintenanceCopy({ workingPath, expectedRevision })).resolves.toBe(true);
    const working = new DatabaseSync(workingPath);
    working.prepare("UPDATE product_sessions SET title = ? WHERE id = ?").run("New primary", "session-1");
    working.close();
    const childSource = `
      const { OperationalStore } = await import(process.argv[1]);
      let store;
      try {
        store = new OperationalStore(process.argv[2]);
        console.log(store.getSession("session-1").descriptor.title);
      } catch (error) { console.log(error.name); }
      finally { store?.close(); }
    `;
    const openInChild = () => spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", childSource,
      new URL("./index.ts", import.meta.url).href, filePath
    ], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    const rename = vi.mocked(renameSync), original = rename.getMockImplementation()!;
    let competing: ReturnType<typeof openInChild> | undefined;
    rename.mockImplementation((source, destination) => {
      original(source, destination);
      if (source === workingPath && destination === filePath) competing = openInChild();
    });
    try {
      expect(fixture.store.installHistoryMaintenanceCopy({ workingPath, expectedRevision, backupEnabled: true }).backupCreated).toBe(true);
    } finally { rename.mockImplementation(original); }
    expect(competing?.status, competing?.stderr).toBe(0);
    expect(competing?.stdout.trim()).toBe("ActiveWriterError");
    expect(fixture.store.getSession("session-1").descriptor.title).toBe("New primary");
    expect(existsSync(`${filePath}.history-backup`)).toBe(true);
    fixture.store.close();
    const reopened = openInChild();
    expect(reopened.status, reopened.stderr).toBe(0);
    expect(reopened.stdout.trim()).toBe("New primary");
  }, 25_000);

  it("rejects a maintenance replacement after a concurrent durable write", async () => {
    const fixture = createFixture();
    const expectedRevision = fixture.store.health().revision;
    const workingPath = `${fixture.store.filePath}.history-maintenance.work`;
    await expect(fixture.store.createHistoryMaintenanceCopy({ workingPath, expectedRevision })).resolves.toBe(true);
    const session = fixture.store.getSession("session-1");
    fixture.store.updateSession("session-1", { title: "Concurrent title" }, session.revision);

    expect(() => fixture.store.installHistoryMaintenanceCopy({
      workingPath,
      expectedRevision,
      backupEnabled: false
    })).toThrow(/changed while the history maintenance copy/u);
    expect(fixture.store.getSession("session-1").descriptor.title).toBe("Concurrent title");
  });

  it("finishes an interrupted verified swap on startup and retains the rollback database as backup", async () => {
    const fixture = createFixture();
    const filePath = fixture.store.filePath;
    const expectedRevision = fixture.store.health().revision;
    const workingPath = `${filePath}.history-maintenance.work`;
    await expect(fixture.store.createHistoryMaintenanceCopy({ workingPath, expectedRevision })).resolves.toBe(true);
    const working = new DatabaseSync(workingPath);
    working.prepare("UPDATE product_sessions SET title = ? WHERE id = ?").run("Recovered replacement", "session-1");
    working.close();
    fixture.store.close();

    renameSync(filePath, `${filePath}.history-maintenance.rollback`);
    renameSync(workingPath, filePath);
    writeFileSync(`${filePath}.history-maintenance.json`, `${JSON.stringify({
      version: 1,
      backupEnabled: true,
      preparedAt: Date.now()
    })}\n`, "utf8");

    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.getSession("session-1").descriptor.title).toBe("Recovered replacement");
    expect(existsSync(`${filePath}.history-maintenance.json`)).toBe(false);
    expect(existsSync(`${filePath}.history-maintenance.rollback`)).toBe(false);
    expect(existsSync(`${filePath}.history-backup`)).toBe(true);
    const backup = new DatabaseSync(`${filePath}.history-backup`, { readOnly: true });
    expect(backup.prepare("SELECT title FROM product_sessions WHERE id = ?").get("session-1"))
      .toMatchObject({ title: "Session" });
    backup.close();
  });

  it("persists one fenced Objective across restart and follows the Session generation", () => {
    const fixture = createFixture();
    const created = fixture.store.putObjective({
      sessionId: "session-1",
      text: "  Finish every durable stage.  ",
      tokenBudget: 12_345,
      maximumTurns: 25,
      noProgressTurnLimit: 3,
      expectedSessionGeneration: 0,
      updatedAt: 10
    });

    expect(created).toMatchObject({
      sessionId: "session-1",
      text: "Finish every durable stage.",
      status: "active",
      tokenBudget: 12_345,
      maximumTurns: 25,
      noProgressTurnLimit: 3,
      turnsUsed: 0,
      tokensUsed: 0,
      noProgressTurns: 0,
      dispatchRejections: 0,
      ownerGeneration: 1,
      sessionGeneration: 0,
      startedAt: 10,
      updatedAt: 10
    });

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.getObjective("session-1")).toEqual(created);

    const session = reopened.getSession("session-1");
    reopened.updateSession("session-1", {
      binding: { ...session.descriptor.binding, generation: 1 }
    }, session.revision, 11);
    expect(reopened.getObjective("session-1")).toMatchObject({
      ownerGeneration: 1,
      sessionGeneration: 1,
      updatedAt: 11
    });
    expect(() => reopened.putObjective({
      sessionId: "session-1",
      text: "Stale replacement",
      expectedSessionGeneration: 0
    })).toThrow(StaleGenerationError);
  });

  it("persists Objective usage reset boundaries and keeps them coupled to usage-limited state", () => {
    const fixture = createFixture();
    const created = fixture.store.putObjective({
      sessionId: "session-1",
      text: "Wait for capacity and continue.",
      updatedAt: 20
    });
    expect(created.usageResetAt).toBeUndefined();
    expect(() => fixture.store.updateObjective({
      sessionId: created.sessionId,
      expectedRevision: created.revision,
      expectedOwnerGeneration: created.ownerGeneration,
      usageResetAt: 3_600_000,
      updatedAt: 21
    })).toThrow(/usage reset time requires usage-limited status/u);

    const limited = fixture.store.updateObjective({
      sessionId: created.sessionId,
      expectedRevision: created.revision,
      expectedOwnerGeneration: created.ownerGeneration,
      status: "usage_limited",
      usageResetAt: 3_600_000,
      lastReason: "Provider capacity resets later.",
      updatedAt: 22
    });
    expect(limited).toMatchObject({ status: "usage_limited", usageResetAt: 3_600_000 });

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.getObjective(created.sessionId)).toEqual(limited);
    expect(() => reopened.updateObjective({
      sessionId: limited.sessionId,
      expectedRevision: limited.revision,
      expectedOwnerGeneration: limited.ownerGeneration,
      status: "active",
      updatedAt: 23
    })).toThrow(/usage reset time requires usage-limited status/u);

    const resumed = reopened.updateObjective({
      sessionId: limited.sessionId,
      expectedRevision: limited.revision,
      expectedOwnerGeneration: limited.ownerGeneration,
      status: "active",
      usageResetAt: null,
      updatedAt: 24
    });
    expect(resumed.status).toBe("active");
    expect(resumed.usageResetAt).toBeUndefined();

    const limitedAgain = reopened.updateObjective({
      sessionId: resumed.sessionId,
      expectedRevision: resumed.revision,
      expectedOwnerGeneration: resumed.ownerGeneration,
      status: "usage_limited",
      usageResetAt: 7_200_000,
      updatedAt: 25
    });
    const replacement = reopened.putObjective({
      sessionId: limitedAgain.sessionId,
      text: "Replacement starts without an inherited reset boundary.",
      updatedAt: 26
    });
    expect(replacement.status).toBe("active");
    expect(replacement.usageResetAt).toBeUndefined();
  });

  it("fences Objective mutations by revision and owner generation", () => {
    const { store } = createFixture();
    const created = store.putObjective({
      sessionId: "session-1",
      text: "First objective",
      updatedAt: 10
    });

    expect(() => store.updateObjective({
      sessionId: created.sessionId,
      expectedRevision: created.revision - 1n,
      expectedOwnerGeneration: created.ownerGeneration,
      status: "paused"
    })).toThrow(RevisionConflictError);

    const paused = store.updateObjective({
      sessionId: created.sessionId,
      expectedRevision: created.revision,
      expectedOwnerGeneration: created.ownerGeneration,
      status: "paused",
      lastReason: "User requested a pause.",
      turnsUsed: 4,
      tokensUsed: 900,
      noProgressTurns: 2,
      advanceOwnerGeneration: true,
      updatedAt: 11
    });
    expect(paused).toMatchObject({
      status: "paused",
      lastReason: "User requested a pause.",
      turnsUsed: 4,
      tokensUsed: 900,
      noProgressTurns: 2,
      ownerGeneration: 2
    });
    expect(() => store.updateObjective({
      sessionId: paused.sessionId,
      expectedRevision: paused.revision,
      expectedOwnerGeneration: created.ownerGeneration,
      status: "active"
    })).toThrow(StaleGenerationError);

    const replacement = store.putObjective({
      sessionId: paused.sessionId,
      text: "Replacement objective",
      maximumTurns: 5,
      updatedAt: 12
    });
    expect(replacement).toMatchObject({
      text: "Replacement objective",
      status: "active",
      maximumTurns: 5,
      turnsUsed: 0,
      tokensUsed: 0,
      noProgressTurns: 0,
      dispatchRejections: 0,
      ownerGeneration: 3,
      startedAt: 12
    });
    expect(replacement.lastReason).toBeUndefined();

    expect(() => store.clearObjective({
      sessionId: replacement.sessionId,
      expectedRevision: paused.revision,
      expectedOwnerGeneration: replacement.ownerGeneration
    })).toThrow(RevisionConflictError);
    expect(store.clearObjective({
      sessionId: replacement.sessionId,
      expectedRevision: replacement.revision,
      expectedOwnerGeneration: replacement.ownerGeneration
    })).toEqual(replacement);
    expect(store.findObjective(replacement.sessionId)).toBeUndefined();

    const recreated = store.putObjective({
      sessionId: replacement.sessionId,
      text: "First objective",
      updatedAt: 13
    });
    expect(recreated).toMatchObject({
      text: "First objective",
      ownerGeneration: replacement.ownerGeneration + 1,
      turnsUsed: 0,
      tokensUsed: 0
    });
    expect(() => store.updateObjective({
      sessionId: recreated.sessionId,
      expectedRevision: recreated.revision,
      expectedOwnerGeneration: replacement.ownerGeneration,
      status: "paused"
    })).toThrow(StaleGenerationError);
  });

  it("removes Objective state and its generation checkpoint when the Session is deleted", () => {
    const fixture = createFixture();
    fixture.store.putObjective({ sessionId: "session-1", text: "Deleted session objective" });
    const session = fixture.store.getSession("session-1");

    fixture.store.updateSession("session-1", {
      archived: true,
      deletedAt: 20
    }, session.revision, 20);

    expect(fixture.store.findObjective("session-1")).toBeUndefined();
    const filePath = fixture.store.filePath;
    fixture.store.close();
    const database = new DatabaseSync(filePath, { readOnly: true });
    try {
      expect(database.prepare(
        "SELECT COUNT(*) AS count FROM session_objective_generations WHERE session_id = ?"
      ).get("session-1")).toMatchObject({ count: 0 });
    } finally {
      database.close();
    }
  });

  it("binds an on-demand continuation to the original dispatch, owner, lease and resumed generation exactly once", () => {
    const { store, prompt } = createFixture("pi");
    const id = "checked-out", sourceBinding = { opaqueRef: "native/project.jsonl", generation: 1 };
    const reservation = { checkoutPending: true as const, leaseId: "reserved", workspaceId: "worktree-checked-out",
      path: "D:/managed/worktrees/reserved", repositoryRoot: "D:/workspace", branch: "joko/feature",
      sourceRef: "refs/heads/main", sourceCommit: "b".repeat(40), sourceStrategy: "explicit" as const,
      sourceRefreshed: false, state: "active" as const, acquiredAt: 3, updatedAt: 3 };
    store.createSession({ ...store.getSession("session-1").descriptor, id, worktree: reservation, binding: sourceBinding });
    const owner = store.createConnection({ id: "original", name: "Original", authKeyDigest: "original-digest" });
    store.createRun({ id: "reading", sessionId: id, source: "user", state: "queued", createdAt: 4 });
    store.createAttempt({ id: "snapshot", runId: "reading", ordinal: 1, generation: 1, startedAt: 5 });
    store.runAuthorizedOperation(owner.id, owner.authKeyDigest, { id: "input", kind: "sendInput", body: { sessionId: id, prompt } },
      db => db.enqueueQueueItem({ id: "original-queue", sessionId: id, runId: "reading", attemptId: "snapshot", operationId: "input", disposition: "prompt", body: prompt }));
    store.claimNextQueueItem({ sessionId: id, backendInstanceGeneration: 0 });
    store.updateRunState({ runId: "reading", state: "running", activeAttemptId: "snapshot", traceId: "running" });
    const item = store.updateQueueState({ queueItemId: "original-queue", state: "backend_accepted", attemptId: "snapshot", traceId: "accepted" });
    const params = { queueItemId: item.id, sourceAttemptId: "snapshot", bodyHash: item.bodyHash, sourceBinding, reservation, connectionId: owner.id };
    const activation = store.claimWorktreeActivation(id, reservation, "snapshot", 1);
    expect(() => store.claimActivatedWorktreeInput(params)).toThrow(/no longer/);
    store.settleWorktreeActivation(id, activation.operation.id, "activated");
    expect(() => store.claimActivatedWorktreeInput(params)).toThrow(/no longer/);
    const current = store.getSession(id);
    store.updateSession(id, { binding: { ...sourceBinding, generation: 2 } }, current.revision);
    for (const change of [{ connectionId: "other" }, { bodyHash: "other" },
      { sourceBinding: { ...sourceBinding, opaqueRef: "other" } }, { reservation: { ...reservation, sourceCommit: "a".repeat(40) } }]) {
      expect(() => store.claimActivatedWorktreeInput({ ...params, ...change })).toThrow(/no longer/);
    }
    expect(store.getAttempt("snapshot").descriptor.endedAt).toBeUndefined();
    const next = store.claimActivatedWorktreeInput(params);
    expect(next).toMatchObject({ state: "dispatching", id: item.id, operationId: "input", bodyHash: item.bodyHash,
      backendInstanceGeneration: 0, body: prompt, runId: "reading" });
    expect(next.attemptId).not.toBe("snapshot");
    expect(store.getRun("reading").descriptor).toMatchObject({ state: "running", activeAttemptId: next.attemptId });
    expect(store.getAttempt(next.attemptId!).descriptor).toMatchObject({ generation: 2, backendInstanceGeneration: 0, ordinal: 2 });
    expect(store.getAttempt("snapshot").descriptor.endedAt).toBeDefined();
    expect(() => store.claimActivatedWorktreeInput(params)).toThrow(/no longer/);
    store.recoverStartup("after-dispatch");
    expect(store.getQueueItem(item.id).state).toBe("dispatch_unknown");
    expect(store.claimNextQueueItem({ sessionId: id, backendInstanceGeneration: 0 })).toBeUndefined();
  });

  it("publishes an on-demand lease only through its original activation across startup recovery", () => {
    const f = createFixture();
    const id = "reserved-session";
    const source = f.store.getSession("session-1").descriptor;
    const worktree = {
      checkoutPending: true as const, leaseId: "reserved", workspaceId: "worktree-reserved-session",
      path: "D:/managed/worktrees/reserved", repositoryRoot: "D:/workspace", branch: "joko/feature",
      sourceRef: "refs/heads/main", sourceCommit: "b".repeat(40), sourceStrategy: "explicit" as const,
      sparseProfile: { id: "mobile", revision: "c".repeat(64) }, sourceRefreshed: false,
      state: "active" as const, acquiredAt: 3, updatedAt: 3
    };
    const session = { ...source, id, worktree, binding: { opaqueRef: "reserved.jsonl", generation: 1 } };
    expect(() => f.store.createSession({ ...session, archived: true })).toThrow(/reservation/);
    expect(() => f.store.createSession({ ...session, worktree: { ...worktree, sourceCommit: "HEAD" } })).toThrow(/reservation/);
    expect(f.store.createSession(session).descriptor.worktree).toEqual(worktree);
    expect(() => f.store.claimWorktreeActivation(id, { ...worktree, branch: "other" }, "wrong", 1)).toThrow(/unavailable/);
    expect(() => f.store.claimWorktreeActivation(id, worktree, "old", 0)).toThrow(/unavailable/);
    expect(f.store.findWorktreeActivation(id)).toBeUndefined();
    const first = f.store.claimWorktreeActivation(id, worktree, "first", 1);
    expect(first.claimed).toBe(true);
    expect(() => f.store.claimWorktreeActivation(id, worktree, "overlap", 1)).toThrow(/already has/);
    expect(() => f.store.settleWorktreeActivation(id, "wrong", "activated")).toThrow(/ownership/);
    f.store.settleWorktreeActivation(id, first.operation.id, "reserved");
    expect(f.store.getOperation(first.operation.id).status).toBe("failed");
    expect(f.store.findSessionWorktree(id)).toEqual(worktree);
    const second = f.store.claimWorktreeActivation(id, worktree, "second", 1);
    const file = f.store.filePath;
    f.store.close();
    f.replaceStore(new OperationalStore(file));
    expect(f.store.recoverStartup("recover-activation").recoveredEffectOperationIds).not.toContain(second.operation.id);
    expect(f.store.findWorktreeActivation(id)).toMatchObject({ id: second.operation.id, status: "started" });
    expect(f.store.getSession(id).descriptor.worktree).toEqual(worktree);
    expect(() => f.store.transaction(db => {
      db.settleWorktreeActivation(id, second.operation.id, "activated");
      throw Error("rollback");
    })).toThrow("rollback");
    expect(f.store.findWorktreeActivation(id)?.status).toBe("started");
    expect(f.store.findSessionWorktree(id)).toEqual(worktree);
    f.store.settleWorktreeActivation(id, second.operation.id, "activated");
    expect(f.store.findWorktreeActivation(id)).toBeUndefined();
    expect(f.store.findSessionWorktree(id)?.checkoutPending).toBeUndefined();
    expect(f.store.findSessionWorktree(id)).toMatchObject({ leaseId: worktree.leaseId, sparseProfile: worktree.sparseProfile });
    expect(f.store.claimWorktreeActivation(id, worktree, "second", 1)).toMatchObject({
      claimed: false, value: { sessionId: id, leaseId: worktree.leaseId }
    });
    expect(() => f.store.claimWorktreeActivation(id, { ...worktree, branch: "other" }, "second", 1)).toThrow();
    expect(f.store.listEvents({ sessionId: id }).filter(event => event.traceId === "worktree-activated:" + second.operation.id)).toHaveLength(1);
  });

  it.each([undefined, { id: "mobile", revision: "c".repeat(64) }, { id: "@inherited", revision: "d".repeat(64) }])(
    "persists one isolated workspace binding per Session with sparse profile %j and updates only its lifecycle state", sparseProfile => {
    const f = createFixture();
    const { store } = f;
    const source = store.getSession("session-1").descriptor;
    const worktree = {
      ...(sparseProfile && { sparseProfile }),
      leaseId: "lease-isolated-1",
      workspaceId: "workspace-isolated-1",
      path: "D:/managed/worktrees/slot-1",
      repositoryRoot: "D:/projects/example",
      branch: "joko/ephemeral/0123456789ab-01234567",
      sourceRef: "refs/heads/main",
      sourceCommit: "a".repeat(40),
      sourceStrategy: "current_branch" as const,
      sourceRefreshed: false,
      state: "active" as const,
      acquiredAt: 3,
      updatedAt: 3
    };
    const created = store.createSession({
      ...source,
      id: "session-isolated",
      binding: { opaqueRef: "native/isolated.jsonl", generation: 0 },
      worktree,
      createdAt: 3,
      updatedAt: 3
    });

    expect(created.descriptor.worktree).toEqual(worktree);
    if (sparseProfile) {
      for (const invalid of [{ ...sparseProfile, id: "../full" }, { ...sparseProfile, revision: "invalid" }, { ...sparseProfile, paths: ["."] }]) {
        expect(() => store.createSession({
          ...source, id: "invalid-scope", binding: { opaqueRef: "native/invalid.jsonl", generation: 0 },
          worktree: { ...worktree, workspaceId: "other", leaseId: "other", sparseProfile: invalid }
        })).toThrow(/sparse profile/i);
        expect(store.findSessionWorktree("invalid-scope")).toBeUndefined();
      }
    }
    expect(store.listSessions({ includeArchived: true }).find((item) => item.descriptor.id === created.descriptor.id)
      ?.descriptor.worktree).toEqual(worktree);
    expect(store.findSessionWorktree(created.descriptor.id)).toEqual(worktree);
    expect(store.updateSessionWorktreeState(created.descriptor.id, "preserved", 4)).toEqual({
      ...worktree,
      state: "preserved",
      updatedAt: 4
    });
    expect(store.getSession(created.descriptor.id).descriptor.worktree?.state).toBe("preserved");

    expect(() => store.createSession({
      ...source,
      id: "session-isolated-duplicate-workspace",
      binding: { opaqueRef: "native/isolated-duplicate.jsonl", generation: 0 },
      worktree: { ...worktree, leaseId: "lease-isolated-2" },
      createdAt: 5,
      updatedAt: 5
    })).toThrow();
    const file = store.filePath;
    store.close();
    f.replaceStore(new OperationalStore(file));
    expect(f.store.findSessionWorktree(created.descriptor.id)).toEqual({ ...worktree, state: "preserved", updatedAt: 4 });
  });

  it("round-trips and revision-fences the private Session append prompt", () => {
    const { store } = createFixture();
    const source = store.getSession("session-1").descriptor;
    const prompt = "Prefer terse explanations and preserve repository conventions.";
    const stored = store.createSession({
      ...source,
      id: "session-personalized",
      title: "Personalized",
      binding: { opaqueRef: "native/personalized.jsonl", generation: 0 },
      appendSystemPrompt: prompt,
      createdAt: 3,
      updatedAt: 3
    });

    expect(stored.descriptor.appendSystemPrompt).toBe(prompt);
    expect(store.getSession(stored.descriptor.id).descriptor.appendSystemPrompt).toBe(prompt);
    const advanced = store.updateSessionPrivatePrompt(
      stored.descriptor.id,
      "Use the current long-lived partner identity.",
      stored.revision,
      4
    );
    expect(advanced.descriptor.appendSystemPrompt).toBe("Use the current long-lived partner identity.");
    expect(advanced.descriptor.updatedAt).toBe(4);
    expect(() => store.updateSessionPrivatePrompt(
      stored.descriptor.id,
      "stale write",
      stored.revision
    )).toThrow(RevisionConflictError);
    const cleared = store.updateSessionPrivatePrompt(
      stored.descriptor.id,
      undefined,
      advanced.revision,
      5
    );
    expect(cleared.descriptor.appendSystemPrompt).toBeUndefined();
    expect(() => store.createSession({
      ...source,
      id: "session-prompt-too-long",
      binding: { opaqueRef: "native/too-long.jsonl", generation: 0 },
      appendSystemPrompt: "x".repeat(8_001)
    })).toThrow(StoreError);
    expect(() => store.createSession({
      ...source,
      id: "session-prompt-nul",
      binding: { opaqueRef: "native/nul.jsonl", generation: 0 },
      appendSystemPrompt: "valid prefix\0invalid suffix"
    })).toThrow(StoreError);
    expect(() => store.updateSessionPrivatePrompt(
      stored.descriptor.id,
      "x".repeat(8_001),
      cleared.revision
    )).toThrow(StoreError);
  });

  it("persists a capability-neutral derivation origin and resolves its visible message anchor after restart", () => {
    const fixture = createFixture();
    fixture.store.appendEvent({
      id: "source-message-event",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      traceId: "derivation:source",
      payload: {
        type: "message_complete",
        role: "assistant",
        blocks: [{ kind: "text", text: "Durable source" }]
      }
    });
    const source = fixture.store.getSession("session-1").descriptor;
    fixture.store.createSession({
      ...source,
      id: "session-derived",
      title: "Derived",
      binding: { opaqueRef: "native/derived.jsonl", generation: 0 },
      derivationOrigin: {
        kind: "fork",
        sourceSessionId: source.id,
        sourceMessageId: "source-message-event",
        sourceEventId: "source-message-event"
      },
      createdAt: 3,
      updatedAt: 3
    });

    expect(fixture.store.findVisibleSessionMessageOrigin({
      sessionId: source.id,
      eventId: "source-message-event"
    })).toEqual({ messageId: "source-message-event", eventId: "source-message-event" });

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.getSession("session-derived").descriptor.derivationOrigin).toEqual({
      kind: "fork",
      sourceSessionId: "session-1",
      sourceMessageId: "source-message-event",
      sourceEventId: "source-message-event"
    });
    expect(reopened.findVisibleSessionMessageOrigin({
      sessionId: "session-1",
      eventId: "source-message-event"
    })).toEqual({ messageId: "source-message-event", eventId: "source-message-event" });
  });

  it("persists Scheduler task ownership and clears it when the Schedule incarnation is deleted", () => {
    const { store, prompt } = createFixture();
    const scheduleInput = {
      id: "schedule-origin",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "fresh" as const,
      name: "Nightly",
      kind: "manual" as const,
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: { permissionMode: "ask" as const },
      overlapPolicy: "queue" as const,
      misfirePolicy: "run_once" as const
    };
    const schedule = store.upsertSchedule(scheduleInput);
    const source = store.getSession("session-1").descriptor;
    const scheduled = store.createSession({
      ...source,
      id: "session-scheduled",
      title: "Nightly",
      binding: { opaqueRef: "native/scheduled.jsonl", generation: 0 },
      automationOrigin: {
        kind: "scheduler",
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        runId: "run-origin"
      },
      createdAt: 3,
      updatedAt: 3
    });
    expect(store.getSession(scheduled.descriptor.id).descriptor.automationOrigin).toEqual({
      kind: "scheduler",
      scheduleId: "schedule-origin",
      scheduleName: "Nightly",
      runId: "run-origin"
    });

    store.deleteSchedule(schedule.id, schedule.revision);
    expect(store.getSession(scheduled.descriptor.id).descriptor.automationOrigin).toBeUndefined();
    expect(store.listEvents({ sessionId: scheduled.descriptor.id }).at(-1)?.payload).toEqual({ type: "session_changed" });

    store.upsertSchedule(scheduleInput);
    expect(store.getSession(scheduled.descriptor.id).descriptor.automationOrigin).toBeUndefined();
  });

  it("does not expose service-owned continuations as visible message origins", () => {
    const { store } = createFixture();
    store.appendEvent({
      id: "internal-continuation-origin",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      traceId: "recovery:internal-origin",
      payload: {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "Continue" }],
        automaticContinuation: { recoveryId: "recovery-origin" }
      }
    });

    expect(store.findVisibleSessionMessageOrigin({
      sessionId: "session-1",
      eventId: "internal-continuation-origin"
    })).toBeUndefined();

    store.appendEvent({
      id: "objective-continuation-origin",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      traceId: "objective:internal-origin",
      payload: {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "Continue the objective" }],
        objectiveContinuation: { ownerGeneration: 1, turn: 1 }
      }
    });

    expect(store.findVisibleSessionMessageOrigin({
      sessionId: "session-1",
      eventId: "objective-continuation-origin"
    })).toBeUndefined();
  });

  it("builds Schedule deletion ownership only from automation origin, never a history primary task", () => {
    const { store, prompt } = createFixture();
    const schedule = store.upsertSchedule({
      id: "schedule-delete-owner",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "fresh",
      name: "Owned generated tasks",
      kind: "manual",
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: { permissionMode: "ask" },
      overlapPolicy: "queue",
      misfirePolicy: "run_once"
    });
    const source = store.getSession("session-1").descriptor;
    const generated = store.createSession({
      ...source,
      id: "session-generated-owner",
      title: "Generated",
      binding: { opaqueRef: "native/generated-owner.jsonl", generation: 0 },
      automationOrigin: {
        kind: "scheduler",
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        runId: "generated-owner-run"
      },
      createdAt: 4,
      updatedAt: 4
    });
    // A script may report a pre-existing user task as its primary result. The
    // history link remains navigation metadata and never becomes ownership.
    store.recordScheduleOccurrence({
      scheduleId: schedule.id,
      runId: "script-primary-existing",
      sessionId: "session-1",
      firedAt: 5,
      finishedAt: 6,
      status: "success",
      detail: { costAttribution: "zero" }
    });
    store.runOperation(
      { id: "queued-before-delete", kind: "test_enqueue", body: { sessionId: generated.descriptor.id } },
      (target) => {
        target.createRun({
          id: "run-before-delete",
          sessionId: generated.descriptor.id,
          source: "user",
          state: "queued",
          createdAt: 6
        });
        target.createAttempt({
          id: "attempt-before-delete",
          runId: "run-before-delete",
          ordinal: 1,
          generation: generated.descriptor.binding.generation,
          startedAt: 6
        });
        target.enqueueQueueItem({
          id: "queue-before-delete",
          sessionId: generated.descriptor.id,
          runId: "run-before-delete",
          attemptId: "attempt-before-delete",
          operationId: "queued-before-delete",
          disposition: "prompt",
          body: { text: "do not dispatch", images: [], files: [], mentions: [], disposition: "prompt" },
          createdAt: 6
        });
        return { accepted: true };
      }
    );

    const manifest = store.prepareScheduleDeletionCleanup({
      operationId: "delete-owner-operation",
      scheduleId: schedule.id,
      disposition: "delete",
      occurrenceRunIds: ["inflight-owner-run"],
      at: 7
    });

    expect(manifest.generatedSessionIds).toEqual([generated.descriptor.id]);
    expect(manifest.generatedSessionIds).not.toContain("session-1");
    expect(manifest.occurrenceRunIds).toEqual(["inflight-owner-run"]);
    expect(manifest.inflightCount).toBe(1);
    expect(store.getQueueItem("queue-before-delete").state).toBe("cancelled");
    expect(store.getRun("run-before-delete").descriptor.state).toBe("aborted");
    expect(store.claimNextQueueItem({
      sessionId: generated.descriptor.id,
      backendInstanceGeneration: 0
    })).toBeUndefined();
    expect(() => store.createRun({
      id: "run-during-delete",
      sessionId: generated.descriptor.id,
      source: "user",
      state: "queued",
      createdAt: 8
    })).toThrow(/deletion is in progress/u);
    expect(() => store.upsertSchedule({
      ...schedule,
      name: "Concurrent update",
      expectedRevision: store.getSchedule(schedule.id).revision,
      now: 8
    })).toThrow(/deletion is in progress/u);
    expect(() => store.deleteSchedule(schedule.id, store.getSchedule(schedule.id).revision))
      .toThrow(/deletion is in progress/u);

    const pending = store.finalizeScheduleDeletionCleanup({
      operationId: manifest.operationId,
      completedSessionIds: [],
      failures: [{ sessionId: generated.descriptor.id, message: "workspace release failed" }],
      at: 9
    });
    expect(pending.state).toBe("pending");
    expect(store.findSchedule(schedule.id)).toBeDefined();
    expect(store.getSession(generated.descriptor.id).descriptor.automationOrigin?.scheduleId).toBe(schedule.id);

    const completed = store.finalizeScheduleDeletionCleanup({
      operationId: manifest.operationId,
      completedSessionIds: manifest.generatedSessionIds,
      failures: [],
      at: 10
    });
    expect(completed.state).toBe("completed");
    expect(store.findSchedule(schedule.id)).toBeUndefined();
    expect(store.getSession("session-1").descriptor.deletedAt).toBeUndefined();
    expect(store.getSession(generated.descriptor.id).descriptor.deletedAt).toBe(10);
  });

  it("rejects an ordinary lifecycle manifest after destructive Schedule cleanup owns the task", () => {
    const { store, prompt } = createFixture();
    const schedule = store.upsertSchedule({
      id: "schedule-lifecycle-owner-first",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "fresh",
      name: "Schedule owns cleanup",
      kind: "manual",
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: {},
      overlapPolicy: "queue",
      misfirePolicy: "run_once"
    });
    const generated = store.createSession({
      ...store.getSession("session-1").descriptor,
      id: "session-schedule-lifecycle-owner-first",
      binding: { opaqueRef: "native/schedule-owner-first.jsonl", generation: 0 },
      automationOrigin: {
        kind: "scheduler",
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        runId: "schedule-owner-first-run"
      },
      createdAt: 5,
      updatedAt: 5
    });
    const manifest = store.prepareScheduleDeletionCleanup({
      operationId: "schedule-owner-first-operation",
      scheduleId: schedule.id,
      disposition: "archive",
      at: 6
    });

    expect(() => store.prepareSessionLifecycleCleanup({
      operationId: "ordinary-owner-second-operation",
      sessionId: generated.descriptor.id,
      disposition: "delete",
      at: 7
    })).toThrow(OperationInProgressError);
    expect(store.findPendingSessionLifecycleCleanup(generated.descriptor.id)).toBeUndefined();
    expect(store.getScheduleDeletionCleanup(manifest.operationId).state).toBe("pending");
  });

  it("rejects destructive Schedule cleanup after an ordinary lifecycle manifest while keep remains independent", () => {
    const { store, prompt } = createFixture();
    const schedule = store.upsertSchedule({
      id: "ordinary-lifecycle-owner-first",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "fresh",
      name: "Ordinary lifecycle owns cleanup",
      kind: "manual",
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: {},
      overlapPolicy: "queue",
      misfirePolicy: "run_once"
    });
    const generated = store.createSession({
      ...store.getSession("session-1").descriptor,
      id: "session-ordinary-lifecycle-owner-first",
      binding: { opaqueRef: "native/ordinary-owner-first.jsonl", generation: 0 },
      automationOrigin: {
        kind: "scheduler",
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        runId: "ordinary-owner-first-run"
      },
      createdAt: 5,
      updatedAt: 5
    });
    store.prepareSessionLifecycleCleanup({
      operationId: "ordinary-owner-first-operation",
      sessionId: generated.descriptor.id,
      disposition: "archive",
      at: 6
    });

    expect(() => store.prepareScheduleDeletionCleanup({
      operationId: "schedule-owner-second-operation",
      scheduleId: schedule.id,
      disposition: "delete",
      at: 7
    })).toThrow(OperationInProgressError);
    expect(store.findScheduleDeletionCleanup("schedule-owner-second-operation")).toBeUndefined();

    const keep = store.prepareScheduleDeletionCleanup({
      operationId: "schedule-keep-independent-operation",
      scheduleId: schedule.id,
      disposition: "keep",
      at: 8
    });
    expect(keep).toMatchObject({ state: "pending", disposition: "keep" });
    expect(store.findPendingScheduleDeletionCleanupForSession(generated.descriptor.id)).toBeUndefined();
  });

  it("repairs a failed claimed deletion operation from its authorized durable manifest", () => {
    const { store, prompt } = createFixture();
    const schedule = store.upsertSchedule({
      id: "schedule-delete-recovery",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "fresh",
      name: "Recover deletion",
      kind: "manual",
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: {},
      overlapPolicy: "queue",
      misfirePolicy: "run_once"
    });
    const connection = store.createConnection({
      id: "schedule-delete-recovery-connection",
      name: "Recovery client",
      authKeyDigest: "schedule-delete-recovery-digest"
    });
    const generated = store.createSession({
      ...store.getSession("session-1").descriptor,
      id: "session-keep-during-delete",
      title: "Kept generated task",
      binding: { opaqueRef: "native/kept-generated.jsonl", generation: 0 },
      automationOrigin: {
        kind: "scheduler",
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        runId: "kept-generated-origin"
      },
      createdAt: 9,
      updatedAt: 9
    });
    const body = { scheduleId: schedule.id, generatedSessionDisposition: "keep" };
    const claim = store.claimAuthorizedDeferredEffectOperation(
      connection.id,
      connection.authKeyDigest,
      { id: "schedule-delete-recovery-operation", kind: "deleteSchedule", body }
    );
    expect(claim.claimed).toBe(true);
    const manifest = store.prepareScheduleDeletionCleanup({
      operationId: claim.operation.id,
      scheduleId: schedule.id,
      disposition: "keep",
      at: 10
    });
    const admitted = store.runOperation(
      { id: "send-kept-generated", kind: "test_enqueue", body: { sessionId: generated.descriptor.id } },
      (target) => {
        target.createRun({
          id: "run-kept-generated",
          sessionId: generated.descriptor.id,
          source: "user",
          state: "queued",
          createdAt: 10
        });
        target.createAttempt({
          id: "attempt-kept-generated",
          runId: "run-kept-generated",
          ordinal: 1,
          generation: generated.descriptor.binding.generation,
          startedAt: 10
        });
        target.enqueueQueueItem({
          id: "queue-kept-generated",
          sessionId: generated.descriptor.id,
          runId: "run-kept-generated",
          attemptId: "attempt-kept-generated",
          operationId: "send-kept-generated",
          disposition: "prompt",
          body: { text: "keep remains usable", images: [], files: [], mentions: [], disposition: "prompt" },
          createdAt: 10
        });
        return { accepted: true };
      }
    );
    expect(admitted.value).toEqual({ accepted: true });
    expect(store.claimNextQueueItem({
      sessionId: generated.descriptor.id,
      backendInstanceGeneration: 0
    })?.id).toBe("queue-kept-generated");
    store.failEffectOperation(claim.operation.id, claim.operation.bodyHash, new Error("temporary cleanup failure"));
    expect(store.getOperation(claim.operation.id).status).toBe("failed");

    const response = {
      accepted: true,
      resultCase: "scheduleDeletion",
      scheduleDeletion: {
        scheduleId: schedule.id,
        disposition: "keep",
        generatedSessionIds: [],
        completedSessionIds: [],
        failures: [],
        inflightCount: 0
      }
    };
    expect(store.finalizeScheduleDeletionCleanup({
      operationId: manifest.operationId,
      completedSessionIds: [],
      failures: [],
      recoveredOperationResponse: response,
      at: 11
    }).state).toBe("completed");
    expect(store.getOperation(claim.operation.id)).toMatchObject({
      status: "completed",
      response
    });
  });

  it("keeps a claimed task lifecycle operation recoverable and fenced across restart", () => {
    const fixture = createFixture();
    const connection = fixture.store.createConnection({
      id: "session-lifecycle-recovery-connection",
      name: "Lifecycle recovery client",
      authKeyDigest: "session-lifecycle-recovery-digest"
    });
    const body = {
      sessionId: "session-1",
      deleteNativeSession: true,
      deleteArtifacts: true
    };
    const claim = fixture.store.claimAuthorizedDeferredEffectOperation(
      connection.id,
      connection.authKeyDigest,
      { id: "session-lifecycle-recovery-operation", kind: "deleteSession", body }
    );
    expect(claim.claimed).toBe(true);
    const pending = fixture.store.prepareSessionLifecycleCleanup({
      operationId: claim.operation.id,
      sessionId: "session-1",
      disposition: "delete",
      deleteNativeSession: true,
      deleteArtifacts: true,
      releaseWorktree: true,
      cleanupGitSafety: true,
      at: 10
    });

    expect(pending).toMatchObject({
      state: "pending",
      closeCompleted: false,
      nativeCompleted: false,
      worktreeCompleted: false,
      gitSafetyCompleted: false
    });
    expect(fixture.store.getRun("run-1").descriptor.state).toBe("aborted");
    expect(() => fixture.store.createRun({
      id: "run-during-session-delete",
      sessionId: "session-1",
      source: "user",
      state: "queued",
      createdAt: 11
    })).toThrow(/lifecycle transition is in progress/u);

    fixture.store.advanceSessionLifecycleCleanup({
      operationId: claim.operation.id,
      phase: "close",
      at: 12
    });
    fixture.store.advanceSessionLifecycleCleanup({
      operationId: claim.operation.id,
      phase: "native",
      at: 13
    });
    fixture.store.recordSessionLifecycleCleanupFailure({
      operationId: claim.operation.id,
      message: "workspace release was interrupted",
      at: 14
    });

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.recoverStartup("recover-session-lifecycle").recoveredEffectOperationIds).not.toContain(
      claim.operation.id
    );
    expect(reopened.getOperation(claim.operation.id).status).toBe("started");
    expect(reopened.findPendingSessionLifecycleCleanup("session-1")).toMatchObject({
      operationId: claim.operation.id,
      closeCompleted: true,
      nativeCompleted: true,
      worktreeCompleted: false,
      gitSafetyCompleted: false,
      failure: "workspace release was interrupted"
    });
    expect(() => reopened.createRun({
      id: "run-after-session-delete-restart",
      sessionId: "session-1",
      source: "user",
      state: "queued",
      createdAt: 15
    })).toThrow(/lifecycle transition is in progress/u);

    reopened.advanceSessionLifecycleCleanup({
      operationId: claim.operation.id,
      phase: "worktree",
      at: 16
    });
    reopened.advanceSessionLifecycleCleanup({
      operationId: claim.operation.id,
      phase: "git_safety",
      at: 17
    });
    const response = { accepted: true, resultCase: "session", entityId: "session-1" };
    const completed = reopened.finalizeSessionLifecycleCleanup({
      operationId: claim.operation.id,
      recoveredOperationResponse: response,
      at: 18
    });
    expect(completed.state).toBe("completed");
    expect(completed.failure).toBeUndefined();
    expect(reopened.getSession("session-1").descriptor).toMatchObject({ archived: true, deletedAt: 18 });
    expect(reopened.getOperation(claim.operation.id)).toMatchObject({ status: "completed", response });
  });

  it("advances repeated done attention so a stale acknowledgement cannot clear the newer completion", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    const appendDone = (traceId: string) => store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId,
      payload: { type: "done", outcome: "completed" }
    });

    const firstSource = appendDone("done:first");
    const first = store.getSessionAttention(route.id);
    expect(first).toMatchObject({ kind: "done", unread: true, attentionCursor: firstSource.globalCursor });

    const secondSource = appendDone("done:second");
    const second = store.getSessionAttention(route.id);
    expect(second).toMatchObject({ kind: "done", unread: true, attentionCursor: secondSource.globalCursor });
    expect(second.attentionCursor).toBeGreaterThan(first.attentionCursor);

    expect(() => store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: first.attentionCursor,
      generation: first.attentionGeneration,
      intent: "viewed",
      traceId: "ack:stale"
    })).toThrow(RevisionConflictError);
    expect(store.getSessionAttention(route.id)).toMatchObject({
      unread: true,
      attentionCursor: second.attentionCursor
    });
    const changed = store.listEvents({ sessionId: route.id, limit: 10_000 })
      .findLast((event) => event.payload.type === "session_attention");
    expect(changed?.emittedAt).toBe(second.updatedAt);
  });

  it("advances repeated awaiting attention so the first viewer receipt cannot clear the second", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.createRun({ id: "run-waiting-first", sessionId: route.id, source: "user", state: "waiting", createdAt: 1_000 });
    const first = store.getSessionAttention(route.id);
    store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: first.attentionCursor,
      generation: first.attentionGeneration,
      intent: "viewed",
      traceId: "ack:waiting-first"
    });

    store.createRun({ id: "run-waiting-second", sessionId: route.id, source: "user", state: "waiting", createdAt: 2_000 });
    const second = store.getSessionAttention(route.id);
    expect(second).toMatchObject({ kind: "awaiting", unread: true });
    expect(second.attentionCursor).toBeGreaterThan(first.attentionCursor);
    expect(() => store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: first.attentionCursor,
      generation: first.attentionGeneration,
      intent: "viewed",
      traceId: "ack:waiting-stale"
    })).toThrow(RevisionConflictError);
    expect(store.getSessionAttention(route.id)).toEqual(second);
  });

  it.each([
    { label: "unread", acknowledgeBeforeProgress: false },
    { label: "already-read", acknowledgeBeforeProgress: true }
  ])("advances $label lifecycle clears and rejects late older attention", ({ acknowledgeBeforeProgress }) => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    const doneSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "done:before-progress",
      payload: { type: "done", outcome: "completed" }
    });
    const done = store.getSessionAttention(route.id);
    if (acknowledgeBeforeProgress) {
      store.acknowledgeSessionAttention({
        sessionId: route.id,
        throughCursor: done.attentionCursor,
        generation: done.attentionGeneration,
        intent: "viewed",
        traceId: "ack:before-progress"
      });
    }
    const lateSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "late:durable-source",
      payload: { type: "status", key: "late-source" }
    });
    store.createRun({
      id: `run-progress-${acknowledgeBeforeProgress ? "read" : "unread"}`,
      sessionId: route.id,
      source: "user",
      state: "running",
      createdAt: Date.now()
    });
    const cleared = store.getSessionAttention(route.id);
    expect(cleared.unread).toBe(false);
    expect(cleared.attentionCursor).toBeGreaterThan(lateSource.globalCursor);
    expect(cleared.readThroughCursor).toBe(cleared.attentionCursor);
    expect(cleared.attentionGeneration).toBe(route.binding.generation);
    expect(cleared.readThroughGeneration).toBe(route.binding.generation);

    const eventCount = store.listEvents({ sessionId: route.id, limit: 10_000 }).length;
    const afterLateRecord = store.recordSessionAttention({
      sessionId: route.id,
      kind: "error",
      sourceCursor: lateSource.globalCursor,
      traceId: "late:attention"
    });
    expect(afterLateRecord).toEqual(cleared);
    expect(store.listEvents({ sessionId: route.id, limit: 10_000 })).toHaveLength(eventCount);
    expect(() => store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: doneSource.globalCursor,
      generation: route.binding.generation,
      intent: "viewed",
      traceId: "ack:old-after-progress"
    })).toThrow(RevisionConflictError);
  });

  it("rejects an old durable attention source after a native binding reset", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    const oldSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "attention:old-durable-source",
      payload: { type: "status", key: "old-durable-source" }
    });

    store.runOperation(
      { id: "operation:attention-reset", kind: "reset", body: { sessionId: route.id } },
      (transaction) => {
        transaction.commitSessionReset({
          sessionId: route.id,
          sourceBinding: route.binding,
          binding: {
            opaqueRef: "native/reset-attention.jsonl",
            nativeSessionId: "native-reset-attention",
            generation: route.binding.generation + 1
          },
          operationId: "operation:attention-reset",
          traceId: "attention:reset"
        });
        return { reset: true };
      }
    );

    expect(store.findSessionAttention(route.id)).toBeUndefined();
    expect(() => store.recordSessionAttention({
      sessionId: route.id,
      kind: "done",
      sourceCursor: oldSource.globalCursor,
      traceId: "attention:late-old-generation"
    })).toThrow(StaleGenerationError);
    expect(store.findSessionAttention(route.id)).toBeUndefined();
  });

  it("advances an acknowledged awaiting fence when its interaction settles", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.openInteraction({
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "interaction:open-attention",
      payload: {
        id: "interaction-attention",
        kind: "question",
        title: "Choose",
        prompt: "Continue?",
        fields: [{
          id: "answer",
          label: "Choose",
          required: true,
          kind: "single",
          choices: [{ id: "yes", label: "Yes" }],
          allowOther: false
        }]
      }
    });
    const awaiting = store.getSessionAttention(route.id);
    const acknowledged = store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: awaiting.attentionCursor,
      generation: awaiting.attentionGeneration,
      intent: "viewed",
      traceId: "interaction:ack-awaiting"
    });
    expect(acknowledged).toMatchObject({ kind: "awaiting", unread: false });
    const lateSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "interaction:late-source",
      payload: { type: "status", key: "late-awaiting-source" }
    });

    store.resolveInteraction(
      "interaction-attention",
      route.binding.generation,
      yesQuestionDecision(),
      "interaction:resolve-attention"
    );
    const cleared = store.getSessionAttention(route.id);
    expect(cleared).toMatchObject({ kind: "awaiting", unread: false });
    expect(cleared.attentionCursor).toBeGreaterThan(lateSource.globalCursor);
    expect(store.recordSessionAttention({
      sessionId: route.id,
      kind: "awaiting",
      sourceCursor: lateSource.globalCursor,
      traceId: "interaction:late-record"
    })).toEqual(cleared);
  });

  it.each([
    { outcome: "completed" as const, expectedKind: "awaiting" as const, clearsOnResolve: true },
    { outcome: "failed" as const, expectedKind: "error" as const, clearsOnResolve: false }
  ])("keeps interaction precedence across a $outcome terminal", ({ outcome, expectedKind, clearsOnResolve }) => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.openInteraction({
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: `interaction:${outcome}:open`,
      payload: {
        id: `interaction-${outcome}`,
        kind: "question",
        title: "Choose",
        prompt: "Continue?",
        fields: [{
          id: "answer",
          label: "Choose",
          required: true,
          kind: "single",
          choices: [{ id: "yes", label: "Yes" }],
          allowOther: false
        }]
      }
    });
    store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: `interaction:${outcome}:terminal`,
      payload: { type: "done", outcome }
    });
    const terminalAttention = store.getSessionAttention(route.id);
    expect(terminalAttention).toMatchObject({ kind: expectedKind, unread: true });

    store.resolveInteraction(
      `interaction-${outcome}`,
      route.binding.generation,
      yesQuestionDecision(),
      `interaction:${outcome}:resolve`
    );
    const settled = store.getSessionAttention(route.id);
    expect(settled.kind).toBe(expectedKind);
    expect(settled.unread).toBe(!clearsOnResolve);
    if (clearsOnResolve) expect(settled.attentionCursor).toBeGreaterThan(terminalAttention.attentionCursor);
    else {
      expect(settled.subjectCursor).toBe(terminalAttention.subjectCursor);
      expect(settled.attentionCursor).toBeGreaterThan(terminalAttention.attentionCursor);
    }
  });

  it("keeps unread error dominant over a newer interaction and reveals awaiting only after exact explicit acknowledgement", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    const errorSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "error:before-interaction",
      payload: { type: "error", error: publicTestError("terminal", "Failed"), terminal: true }
    });
    const beforeOpen = store.getSessionAttention(route.id);
    expect(beforeOpen.subjectCursor).toBe(errorSource.globalCursor);

    store.openInteraction({
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "error:interaction-open",
      payload: questionInteraction("interaction-after-error")
    });
    const afterOpen = store.getSessionAttention(route.id);
    expect(afterOpen).toMatchObject({ kind: "error", unread: true, subjectCursor: errorSource.globalCursor });
    expect(afterOpen.attentionCursor).toBeGreaterThan(beforeOpen.attentionCursor);
    expect(() => store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: beforeOpen.attentionCursor,
      generation: beforeOpen.attentionGeneration,
      intent: "explicit",
      traceId: "error:stale-before-interaction"
    })).toThrow(RevisionConflictError);

    const awaiting = store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: afterOpen.attentionCursor,
      generation: afterOpen.attentionGeneration,
      intent: "explicit",
      traceId: "error:explicit-with-interaction"
    });
    const opening = store.listEvents({ sessionId: route.id, limit: 10_000 })
      .find((event) => event.payload.type === "interaction_opened" && event.payload.interaction.id === "interaction-after-error");
    expect(awaiting).toMatchObject({
      kind: "awaiting",
      unread: true,
      subjectCursor: opening?.globalCursor,
      readThroughCursor: afterOpen.attentionCursor
    });
    expect(awaiting.attentionCursor).toBeGreaterThan(afterOpen.attentionCursor);
  });

  it("keeps an acknowledged awaiting interaction read across a normal terminal fence", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.openInteraction({
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "awaiting:open-before-terminal",
      payload: questionInteraction("interaction-read-before-terminal")
    });
    const awaiting = store.getSessionAttention(route.id);
    const read = store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: awaiting.attentionCursor,
      generation: awaiting.attentionGeneration,
      intent: "viewed",
      traceId: "awaiting:viewer-read"
    });
    const terminal = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "awaiting:normal-terminal",
      payload: { type: "done", outcome: "completed" }
    });
    const afterTerminal = store.getSessionAttention(route.id);
    expect(afterTerminal).toMatchObject({
      kind: "awaiting",
      unread: false,
      subjectCursor: read.subjectCursor,
      attentionCursor: terminal.globalCursor,
      readThroughCursor: terminal.globalCursor
    });
  });

  it("rebases awaiting subject to the latest interaction that remains open", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.openInteraction({
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "awaiting:first-open",
      createdAt: 1_000,
      payload: questionInteraction("interaction-z-first")
    });
    const firstSource = store.getSessionAttention(route.id).subjectCursor;
    store.openInteraction({
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "awaiting:second-open",
      createdAt: 1_000,
      payload: questionInteraction("interaction-a-second")
    });
    expect(store.getSessionAttention(route.id).subjectCursor).toBeGreaterThan(firstSource);

    store.resolveInteraction(
      "interaction-a-second",
      route.binding.generation,
      yesQuestionDecision(),
      "awaiting:second-resolve"
    );
    const rebased = store.getSessionAttention(route.id);
    expect(rebased).toMatchObject({ kind: "awaiting", unread: true, subjectCursor: firstSource });
    expect(rebased.attentionCursor).toBeGreaterThan(rebased.subjectCursor);
  });

  it("treats awaiting as a pending rising edge across multiple open interactions", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.openInteraction({
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "awaiting-edge:a-open",
      payload: questionInteraction("interaction-edge-a")
    });
    const first = store.getSessionAttention(route.id);
    const firstRead = store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: first.attentionCursor,
      generation: first.attentionGeneration,
      intent: "viewed",
      traceId: "awaiting-edge:a-read"
    });
    expect(firstRead).toMatchObject({ kind: "awaiting", unread: false });

    store.openInteraction({
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "awaiting-edge:b-open",
      payload: questionInteraction("interaction-edge-b")
    });
    const secondRead = store.getSessionAttention(route.id);
    expect(secondRead).toMatchObject({ kind: "awaiting", unread: false });
    expect(secondRead.subjectCursor).toBeGreaterThan(firstRead.subjectCursor);
    expect(secondRead.readThroughCursor).toBe(secondRead.attentionCursor);

    store.resolveInteraction(
      "interaction-edge-b",
      route.binding.generation,
      yesQuestionDecision(),
      "awaiting-edge:b-resolve"
    );
    const rebasedRead = store.getSessionAttention(route.id);
    expect(rebasedRead).toMatchObject({
      kind: "awaiting",
      unread: false,
      subjectCursor: first.subjectCursor,
      readThroughCursor: rebasedRead.attentionCursor
    });

    store.resolveInteraction(
      "interaction-edge-a",
      route.binding.generation,
      yesQuestionDecision(),
      "awaiting-edge:a-resolve"
    );
    expect(store.getSessionAttention(route.id)).toMatchObject({ kind: "awaiting", unread: false });

    store.openInteraction({
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "awaiting-edge:c-open",
      payload: questionInteraction("interaction-edge-c")
    });
    expect(store.getSessionAttention(route.id)).toMatchObject({ kind: "awaiting", unread: true });
  });

  it("keeps a resolved error subject durable when explicit acknowledgement has no open interaction", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    const errorSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "error:resolved-interaction:error",
      payload: { type: "error", error: publicTestError("terminal", "Failed"), terminal: true }
    });
    store.openInteraction({
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "error:resolved-interaction:open",
      payload: questionInteraction("interaction-resolved-before-error-ack")
    });
    const opened = store.getSessionAttention(route.id);
    const lateSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "error:resolved-interaction:late-source",
      payload: { type: "status", key: "late-before-resolve" }
    });
    store.resolveInteraction(
      "interaction-resolved-before-error-ack",
      route.binding.generation,
      yesQuestionDecision(),
      "error:resolved-interaction:resolve"
    );
    const current = store.getSessionAttention(route.id);
    expect(current.attentionCursor).toBeGreaterThan(opened.attentionCursor);
    expect(current.attentionCursor).toBeGreaterThan(lateSource.globalCursor);
    const read = store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: current.attentionCursor,
      generation: current.attentionGeneration,
      intent: "explicit",
      traceId: "error:resolved-interaction:explicit"
    });
    expect(read).toMatchObject({
      kind: "error",
      unread: false,
      subjectCursor: errorSource.globalCursor,
      readThroughCursor: current.attentionCursor
    });
    expect(store.recordSessionAttention({
      sessionId: route.id,
      kind: "done",
      sourceCursor: lateSource.globalCursor,
      traceId: "error:resolved-interaction:late-record"
    })).toEqual(read);
  });

  it("never lets a viewer acknowledgement consume error attention", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "error:terminal",
      payload: { type: "error", error: publicTestError("terminal", "Failed"), terminal: true }
    });
    const error = store.getSessionAttention(route.id);
    expect(error).toMatchObject({ kind: "error", unread: true });
    expect(() => store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: error.attentionCursor,
      generation: error.attentionGeneration,
      intent: "viewed",
      traceId: "error:viewer-ack"
    })).toThrow(InvalidStateTransitionError);
    expect(store.getSessionAttention(route.id)).toEqual(error);

    expect(() => store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: error.attentionCursor,
      generation: error.attentionGeneration + 1,
      intent: "explicit",
      traceId: "error:explicit-stale-generation"
    })).toThrow(StaleGenerationError);

    store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "error:newer-terminal",
      payload: { type: "error", error: publicTestError("new-terminal", "Failed again"), terminal: true }
    });
    const newer = store.getSessionAttention(route.id);
    expect(() => store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: error.attentionCursor,
      generation: error.attentionGeneration,
      intent: "explicit",
      traceId: "error:explicit-stale-cursor"
    })).toThrow(RevisionConflictError);
    expect(store.getSessionAttention(route.id)).toEqual(newer);

    expect(store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: newer.attentionCursor,
      generation: newer.attentionGeneration,
      intent: "explicit",
      traceId: "error:explicit-current"
    })).toMatchObject({ kind: "error", unread: false });
  });

  it("keeps the terminal error payload as subject while same-run failed lifecycle advances the fence", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.createRun({
      id: "run-error-sequence",
      sessionId: route.id,
      source: "user",
      state: "running",
      createdAt: 5_000
    });
    const errorSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      runId: "run-error-sequence",
      generation: route.binding.generation,
      traceId: "error-sequence:payload",
      payload: { type: "error", error: publicTestError("terminal", "Failed"), terminal: true }
    });
    store.updateRunState({ runId: "run-error-sequence", state: "failed", traceId: "error-sequence:run-failed" });
    const doneSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      runId: "run-error-sequence",
      generation: route.binding.generation,
      traceId: "error-sequence:done-failed",
      payload: { type: "done", outcome: "failed" }
    });

    expect(store.getSessionAttention(route.id)).toMatchObject({
      kind: "error",
      unread: true,
      subjectCursor: errorSource.globalCursor,
      attentionCursor: doneSource.globalCursor
    });
  });

  it("does not resurrect an acknowledged error from late same-run failure facts but alerts for a new run", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.createRun({
      id: "run-error-read",
      sessionId: route.id,
      source: "user",
      state: "running",
      createdAt: 6_000
    });
    const errorSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      runId: "run-error-read",
      generation: route.binding.generation,
      traceId: "error-read:payload",
      payload: { type: "error", error: publicTestError("terminal", "Failed"), terminal: true }
    });
    const unread = store.getSessionAttention(route.id);
    store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: unread.attentionCursor,
      generation: unread.attentionGeneration,
      intent: "explicit",
      traceId: "error-read:ack"
    });
    store.updateRunState({ runId: "run-error-read", state: "failed", traceId: "error-read:run-failed" });
    const doneSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      runId: "run-error-read",
      generation: route.binding.generation,
      traceId: "error-read:done-failed",
      payload: { type: "done", outcome: "failed" }
    });
    expect(store.getSessionAttention(route.id)).toMatchObject({
      kind: "error",
      unread: false,
      subjectCursor: errorSource.globalCursor,
      attentionCursor: doneSource.globalCursor,
      readThroughCursor: doneSource.globalCursor
    });

    store.createRun({
      id: "run-error-new",
      sessionId: route.id,
      source: "user",
      state: "running",
      createdAt: 7_000
    });
    const newerErrorSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      runId: "run-error-new",
      generation: route.binding.generation,
      traceId: "error-read:new-run-payload",
      payload: { type: "error", error: publicTestError("terminal-new", "Failed again"), terminal: true }
    });
    expect(store.getSessionAttention(route.id)).toMatchObject({
      kind: "error",
      unread: true,
      subjectCursor: newerErrorSource.globalCursor,
      attentionCursor: newerErrorSource.globalCursor
    });
  });

  it("does not resurrect an acknowledged completion from a late same-run terminal state", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.createRun({
      id: "run-done-read",
      sessionId: route.id,
      source: "user",
      state: "running",
      createdAt: 8_000
    });
    const doneSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      runId: "run-done-read",
      generation: route.binding.generation,
      traceId: "done-read:done",
      payload: { type: "done", outcome: "completed" }
    });
    const unread = store.getSessionAttention(route.id);
    store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: unread.attentionCursor,
      generation: unread.attentionGeneration,
      intent: "viewed",
      traceId: "done-read:ack"
    });
    store.updateRunState({ runId: "run-done-read", state: "completed", traceId: "done-read:late-state" });
    const sameRun = store.getSessionAttention(route.id);
    expect(sameRun).toMatchObject({
      kind: "done",
      unread: false,
      subjectCursor: doneSource.globalCursor,
      readThroughCursor: sameRun.attentionCursor
    });

    store.createRun({
      id: "run-done-new",
      sessionId: route.id,
      source: "user",
      state: "running",
      createdAt: 9_000
    });
    const newDoneSource = store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      runId: "run-done-new",
      generation: route.binding.generation,
      traceId: "done-read:new-run",
      payload: { type: "done", outcome: "completed" }
    });
    expect(store.getSessionAttention(route.id)).toMatchObject({
      kind: "done",
      unread: true,
      subjectCursor: newDoneSource.globalCursor,
      attentionCursor: newDoneSource.globalCursor
    });
  });

  it("keeps retry preparation red and clears error only when the run is truly running", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "error:before-retry",
      payload: { type: "error", error: publicTestError("retryable", "Failed"), terminal: true }
    });
    const failed = store.getSessionAttention(route.id);
    store.createRun({
      id: "run-retry-attention",
      sessionId: route.id,
      source: "user",
      state: "waiting",
      createdAt: 5_000
    });
    const preparing = store.getSessionAttention(route.id);
    expect(preparing).toMatchObject({ kind: "error", unread: true, subjectCursor: failed.subjectCursor });
    expect(preparing.attentionCursor).toBeGreaterThan(failed.attentionCursor);

    store.updateRunState({
      runId: "run-retry-attention",
      state: "running",
      startedAt: 5_100,
      traceId: "retry:running"
    });
    const running = store.getSessionAttention(route.id);
    expect(running).toMatchObject({ kind: "error", unread: false });
    expect(running.attentionCursor).toBeGreaterThan(preparing.attentionCursor);
    expect(running.readThroughCursor).toBe(running.attentionCursor);
  });

  it("clears existing attention at the new generation reset boundary", () => {
    const { store } = createFixture();
    const route = store.getSession("session-1").descriptor;
    store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "done:before-reset",
      payload: { type: "done", outcome: "completed" }
    });
    const before = store.getSessionAttention(route.id);

    let resetCursor = 0n;
    store.runOperation(
      { id: "operation:reset-existing-attention", kind: "reset", body: { sessionId: route.id } },
      (transaction) => {
        const reset = transaction.commitSessionReset({
          sessionId: route.id,
          sourceBinding: route.binding,
          binding: {
            opaqueRef: "native/reset-existing-attention.jsonl",
            nativeSessionId: "native-reset-existing-attention",
            generation: route.binding.generation + 1
          },
          operationId: "operation:reset-existing-attention",
          traceId: "attention:reset-existing"
        });
        resetCursor = reset.event.globalCursor;
        return { reset: true };
      }
    );

    expect(store.getSessionAttention(route.id)).toMatchObject({
      unread: false,
      attentionCursor: resetCursor,
      attentionGeneration: route.binding.generation + 1,
      readThroughCursor: resetCursor,
      readThroughGeneration: route.binding.generation + 1
    });
    expect(() => store.acknowledgeSessionAttention({
      sessionId: route.id,
      throughCursor: before.attentionCursor,
      generation: before.attentionGeneration,
      intent: "viewed",
      traceId: "attention:stale-after-reset"
    })).toThrow(StaleGenerationError);
  });

  it("fails closed when another process-level writer owns the database", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "joko-store-owner-"));
    const filePath = path.join(directory, "operational.sqlite");
    const first = new OperationalStore(filePath);
    cleanups.push(() => {
      try {
        first.close();
      } catch {
        // The assertion closes the original owner before proving handoff.
      }
      rmSync(directory, { recursive: true, force: true });
    });

    expect(() => new OperationalStore(filePath)).toThrow(ActiveWriterError);

    first.close();
    const successor = new OperationalStore(filePath);
    expect(successor.health().journalMode).toBe("wal");
    successor.close();
  });

  it("initializes one current schema marker, survives restart, and rejects an unmarked nonempty database", () => {
    expect(SCHEMA_VERSION).toBe(1);
    const directory = mkdtempSync(path.join(tmpdir(), "joko-store-schema-"));
    const filePath = path.join(directory, "operational.sqlite");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

    const first = new OperationalStore(filePath);
    expect(first.health().schemaVersion).toBe(SCHEMA_VERSION);
    first.close();

    const inspect = new DatabaseSync(filePath);
    expect(inspect.prepare("SELECT singleton, version, baseline_id FROM schema_version").all()).toEqual([
      expect.objectContaining({
        singleton: 1,
        version: SCHEMA_VERSION,
        baseline_id: SCHEMA_BASELINE_ID
      })
    ]);
    expect(inspect.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type IN ('table', 'index', 'trigger')").get())
      .toMatchObject({ count: expect.any(Number) });
    const reviewColumns = inspect.prepare("PRAGMA table_info(review_runs)").all() as Array<Record<string, unknown>>;
    expect(reviewColumns.find((column) => column["name"] === "freshness")).toMatchObject({
      notnull: 1,
      dflt_value: null
    });
    expect(reviewColumns.find((column) => column["name"] === "freshness_checked_at")).toMatchObject({
      notnull: 1,
      dflt_value: null
    });
    const backendColumns = inspect.prepare("PRAGMA table_info(backends)").all() as Array<Record<string, unknown>>;
    expect(backendColumns.map((column) => column["name"])).toEqual(expect.arrayContaining([
      "adapter_kind",
      "instance_generation",
      "installation_state",
      "authentication_state",
      "error_json"
    ]));
    expect(backendColumns.map((column) => column["name"])).not.toEqual(expect.arrayContaining([
      "installed",
      "authenticated"
    ]));
    const backendGenerationColumns = inspect.prepare(
      "PRAGMA table_info(backend_instance_generations)"
    ).all() as Array<Record<string, unknown>>;
    expect(backendGenerationColumns.map((column) => column["name"])).toEqual(expect.arrayContaining([
      "backend_id",
      "adapter_kind",
      "high_water_generation",
      "current_generation"
    ]));
    const attemptColumns = inspect.prepare("PRAGMA table_info(attempts)").all() as Array<Record<string, unknown>>;
    const queueColumns = inspect.prepare("PRAGMA table_info(queue_items)").all() as Array<Record<string, unknown>>;
    expect(attemptColumns.map((column) => column["name"])).toContain("backend_instance_generation");
    expect(queueColumns.map((column) => column["name"])).toContain("backend_instance_generation");
    inspect.close();

    const reopened = new OperationalStore(filePath);
    reopened.close();

    const unsupported = new DatabaseSync(filePath);
    unsupported.exec("ALTER TABLE schema_version RENAME TO unsupported_schema_version; PRAGMA user_version = 0;");
    unsupported.close();
    expect(() => new OperationalStore(filePath)).toThrow(/schema is unsupported/u);
  });

  it("rejects a same-version schema marker missing its required identity field", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "joko-store-unsupported-v1-"));
    const filePath = path.join(directory, "operational.sqlite");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const unsupported = new DatabaseSync(filePath);
    unsupported.exec(`
      CREATE TABLE schema_version (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL,
        initialized_at INTEGER NOT NULL
      ) STRICT;
      INSERT INTO schema_version(singleton, version, initialized_at) VALUES (1, 1, 0);
      PRAGMA user_version = 1;
    `);
    unsupported.close();

    expect(() => new OperationalStore(filePath)).toThrow(/schema is unsupported/u);
  });

  it.each([
    "0".repeat(64),
    "98050f3ca641033d817d6c83f4045bf531a67ec9353634398ddb237cf48f952c",
    "de5d6145f6d754ce5c35b134697a5dcd3621cbb6874643f24255e34d19bc7c2f",
    "21fd80b5f08a99a2d2d2a8196a06e636b925950c802489da144a173646a4dd42"
  ])("rejects a same-version stale durable-shape baseline before opening stored rows (%s)", (baseline) => {
    const directory = mkdtempSync(path.join(tmpdir(), "joko-store-stale-durable-shape-"));
    const filePath = path.join(directory, "operational.sqlite");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const current = new OperationalStore(filePath);
    current.close();

    const stale = new DatabaseSync(filePath);
    stale.prepare("UPDATE schema_version SET baseline_id = ? WHERE singleton = 1").run(baseline);
    stale.close();

    expect(() => new OperationalStore(filePath)).toThrow(/schema is unsupported/u);
    const retained = new DatabaseSync(filePath, { readOnly: true });
    try { expect(retained.prepare("SELECT baseline_id FROM schema_version").get()?.["baseline_id"]).toBe(baseline); }
    finally { retained.close(); }
  });

  it("rejects a tampered schema catalog even when the v1 marker and fingerprint are unchanged", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "joko-store-tampered-v1-"));
    const filePath = path.join(directory, "operational.sqlite");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

    const original = new OperationalStore(filePath);
    original.close();
    const tampered = new DatabaseSync(filePath);
    tampered.exec("ALTER TABLE backends ADD COLUMN injected_development_shape TEXT;");
    expect(tampered.prepare(
      "SELECT version, baseline_id FROM schema_version WHERE singleton = 1"
    ).get()).toMatchObject({ version: SCHEMA_VERSION, baseline_id: SCHEMA_BASELINE_ID });
    tampered.close();

    expect(() => new OperationalStore(filePath)).toThrow(/schema is unsupported/u);
  });

  it("rejects an extra schema object that only impersonates the optional vector-index prefix", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "joko-store-vector-prefix-v1-"));
    const filePath = path.join(directory, "operational.sqlite");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

    const original = new OperationalStore(filePath);
    original.close();
    const tampered = new DatabaseSync(filePath);
    tampered.exec("CREATE TABLE message_search_vectors_injected(value TEXT);");
    tampered.close();

    expect(() => new OperationalStore(filePath)).toThrow(/schema is unsupported/u);
  });

  it("fences stale binding generations and duplicate live native owners", () => {
    const { store } = createFixture();
    const initial = store.getSession("session-1");
    const current = store.updateSession("session-1", {
      binding: {
        opaqueRef: "native/rebound-session.jsonl",
        nativeSessionId: "native-owner-one",
        generation: initial.descriptor.binding.generation + 1
      }
    }, initial.revision);

    expect(() => store.updateSession("session-1", {
      binding: { ...initial.descriptor.binding }
    }, current.revision)).toThrow(StaleGenerationError);
    expect(() => store.updateSession("session-1", {
      binding: {
        opaqueRef: "native/changed-without-generation.jsonl",
        nativeSessionId: "native-owner-two",
        generation: current.descriptor.binding.generation
      }
    }, current.revision)).toThrow(StoreError);

    expect(() => store.createSession({
      ...current.descriptor,
      id: "session-duplicate-native-owner",
      title: "Duplicate native owner",
      binding: {
        ...current.descriptor.binding,
        // The live-binding index is intentionally case-insensitive because
        // Windows paths refer to the same native session across casing.
        opaqueRef: current.descriptor.binding.opaqueRef.toUpperCase()
      },
      createdAt: current.descriptor.createdAt + 1,
      updatedAt: current.descriptor.updatedAt + 1
    })).toThrow();
    expect(store.findLiveSessionByNativeBinding(
      current.descriptor.backendId,
      current.descriptor.binding.opaqueRef
    )?.descriptor.id).toBe("session-1");
  });

  it("publishes a Session projection when native recovery advances only its generation", () => {
    const { store } = createFixture();
    const current = store.getSession("session-1");
    const priorEvents = store.listEvents({ sessionId: "session-1" }).length;
    const updated = store.updateSession("session-1", {
      binding: { ...current.descriptor.binding, generation: current.descriptor.binding.generation + 1 }
    }, current.revision);

    expect(updated.descriptor.binding.opaqueRef).toBe(current.descriptor.binding.opaqueRef);
    expect(store.listEvents({ sessionId: "session-1" }).slice(priorEvents)).toMatchObject([{
      generation: updated.descriptor.binding.generation,
      payload: { type: "session_changed" }
    }]);
  });

  it("distinguishes an omitted effort patch from an explicit effort clear", () => {
    const { store } = createFixture();
    const selected = store.updateSession("session-1", { effort: "medium" });
    expect(selected.descriptor.effort).toBe("medium");

    const unchanged = store.updateSession("session-1", { title: "Renamed" }, selected.revision);
    expect(unchanged.descriptor.effort).toBe("medium");

    const cleared = store.updateSession("session-1", { effort: null }, unchanged.revision);
    expect(cleared.descriptor.effort).toBeUndefined();
  });

  it("replays the same operation body without invoking the mutation twice", () => {
    const store = createStore();
    let invocations = 0;
    const input = { id: "operation-1", kind: "test", body: { alpha: 1, beta: [2, 3] } };

    const first = store.runOperation(input, () => {
      invocations += 1;
      return { accepted: true };
    });
    const replay = store.runOperation(
      { ...input, body: { beta: [2, 3], alpha: 1 } },
      () => {
        invocations += 1;
        return { accepted: false };
      }
    );

    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.value).toEqual({ accepted: true });
    expect(store.getOperation("operation-1").body).toEqual({ alpha: 1, beta: [2, 3] });
    expect(store.listOperations({ status: "completed" }).map((operation) => operation.id)).toEqual(["operation-1"]);
    expect(invocations).toBe(1);
  });

  it("rejects reuse of an operation ID with a different kind or canonical body", () => {
    const store = createStore();
    store.runOperation({ id: "operation-1", kind: "test", body: { value: 1 } }, () => "ok");

    expect(() => store.runOperation(
      { id: "operation-1", kind: "test", body: { value: 2 } },
      () => "not-called"
    )).toThrow(OperationConflictError);
    expect(() => store.runOperation(
      { id: "operation-1", kind: "other", body: { value: 1 } },
      () => "not-called"
    )).toThrow(OperationConflictError);
  });

  it("durably claims an authorized external effect and completes it only after acknowledgement", () => {
    const store = createStore();
    const connection = store.createConnection({
      id: "connection-effect",
      name: "Effect client",
      authKeyDigest: "effect-digest"
    });
    let commits = 0;
    const input = { id: "operation-effect", kind: "archive", body: { targetId: "target-1", archived: true } };
    const claim = store.claimAuthorizedEffectOperation(
      connection.id,
      connection.authKeyDigest,
      input,
      (transaction) => {
        commits += 1;
        transaction.setSetting("service", "global", "effect-commit", { committed: true });
        return { archived: true };
      }
    );

    expect(claim).toMatchObject({ claimed: true, replayed: false, value: { archived: true } });
    expect(claim.operation).toMatchObject({
      status: "started",
      completionMode: "external_effect",
      body: { targetId: "target-1", archived: true }
    });
    expect(store.getSetting("service", "global", "effect-commit")?.value).toEqual({ committed: true });
    expect(() => store.claimAuthorizedEffectOperation(
      connection.id,
      connection.authKeyDigest,
      input,
      () => {
        commits += 1;
        return { archived: false };
      }
    )).toThrow(OperationInProgressError);

    const completed = store.completeEffectOperation<{ readonly archived: boolean }>(
      claim.operation.id,
      claim.operation.bodyHash
    );
    expect(completed).toMatchObject({ replayed: false, value: { archived: true } });
    expect(completed.operation.status).toBe("completed");
    const replay = store.claimAuthorizedEffectOperation(
      connection.id,
      connection.authKeyDigest,
      { ...input, body: { archived: true, targetId: "target-1" } },
      () => {
        commits += 1;
        return { archived: false };
      }
    );
    expect(replay).toMatchObject({ claimed: false, replayed: true, value: { archived: true } });
    expect(commits).toBe(1);
    expect(() => store.claimAuthorizedEffectOperation(
      connection.id,
      connection.authKeyDigest,
      { ...input, body: { targetId: "target-1", archived: false } },
      () => ({ archived: false })
    )).toThrow(OperationConflictError);
  });

  it("persists a typed effect failure tombstone and replays that authoritative failure", () => {
    const store = createStore();
    const connection = store.createConnection({
      id: "connection-effect-failure",
      name: "Effect client",
      authKeyDigest: "effect-failure-digest"
    });
    const input = { id: "operation-effect-failure", kind: "delete", body: { id: "target-1" } };
    const claim = store.claimAuthorizedEffectOperation(
      connection.id,
      connection.authKeyDigest,
      input,
      () => ({ deleted: true })
    );
    const failed = store.failEffectOperation(
      claim.operation.id,
      claim.operation.bodyHash,
      new Error("provider rejected sk-abcdefghijklmnop")
    );

    expect(failed).toMatchObject({
      status: "failed",
      completionMode: "external_effect",
      error: {
        code: "EFFECT_FAILED",
        message: "provider rejected [REDACTED]",
        phase: "effect",
        retryable: false,
        stateMayHaveChanged: true
      }
    });
    expect(() => store.claimAuthorizedEffectOperation(
      connection.id,
      connection.authKeyDigest,
      input,
      () => ({ deleted: false })
    )).toThrow(OperationPreviouslyFailedError);
  });

  it.each(["effect", "transaction"] as const)("preserves a sanitized public %s error and its recovery contract", (mode) => {
    const store = createStore();
    const connection = store.createConnection({
      id: "connection-public-effect-failure",
      name: "Public effect client",
      authKeyDigest: "public-effect-failure-digest"
    });
    const input = { id: "operation-public-failure", kind: "compact", body: { sessionId: "session-1" } };
    const error = new JokoError({
      code: "COMPACTION_IN_PROGRESS",
      message: "Session is compacting sk-abcdefghijklmnop",
      phase: "compaction",
      retryable: true,
      stateMayHaveChanged: false,
      recovery: "Wait, then retry with token=sk-abcdefghijklmnop."
    });
    if (mode === "effect") {
      const claim = store.claimAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, input);
      store.failEffectOperation(claim.operation.id, claim.operation.bodyHash, error);
    } else {
      expect(() => store.runAuthorizedOperation(connection.id, connection.authKeyDigest, input, transaction => {
        transaction.setSetting("service", "global", "failed-admission", true);
        throw error;
      })).toThrow(error);
      expect(store.findSetting("service", "global", "failed-admission")).toBeUndefined();
      expect(() => store.runAuthorizedOperation(connection.id, connection.authKeyDigest, input, () => true)).toThrow(OperationPreviouslyFailedError);
    }
    const failed = store.getOperation(input.id);

    expect(failed).toMatchObject({
      status: "failed",
      error: {
        code: "COMPACTION_IN_PROGRESS",
        message: "Session is compacting [REDACTED]",
        phase: "compaction",
        retryable: true,
        stateMayHaveChanged: false,
        recovery: "Wait, then retry with token=[REDACTED]."
      }
    });
  });

  it("defers product mutation and response until an acknowledged effect is finalized", () => {
    const store = createStore();
    const connection = store.createConnection({
      id: "connection-deferred-effect",
      name: "Deferred effect client",
      authKeyDigest: "deferred-effect-digest"
    });
    const input = {
      id: "operation-deferred-effect",
      kind: "rename",
      body: { sessionId: "session-1", title: "After" }
    };
    let validations = 0;
    let commits = 0;
    const claim = store.claimAuthorizedDeferredEffectOperation<{ readonly title: string }>(
      connection.id,
      connection.authKeyDigest,
      input,
      () => {
        validations += 1;
      }
    );

    expect(claim).toMatchObject({ claimed: true, replayed: false });
    expect(claim.operation).toMatchObject({
      status: "started",
      completionMode: "external_effect",
      body: input.body
    });
    expect("response" in claim.operation).toBe(false);
    expect(store.findSetting("service", "global", "deferred-effect")).toBeUndefined();
    expect(() => store.claimAuthorizedDeferredEffectOperation(
      connection.id,
      connection.authKeyDigest,
      input
    )).toThrow(OperationInProgressError);

    const completed = store.completeAuthorizedDeferredEffectOperation(
      connection.id,
      connection.authKeyDigest,
      claim.operation.id,
      claim.operation.bodyHash,
      (transaction) => {
        commits += 1;
        transaction.setSetting("service", "global", "deferred-effect", { title: "After" });
        return { title: "After" };
      }
    );
    expect(completed).toMatchObject({ replayed: false, value: { title: "After" } });
    expect(completed.operation.status).toBe("completed");
    expect(store.getSetting("service", "global", "deferred-effect")?.value).toEqual({ title: "After" });

    const replay = store.claimAuthorizedDeferredEffectOperation<{ readonly title: string }>(
      connection.id,
      connection.authKeyDigest,
      { ...input, body: { title: "After", sessionId: "session-1" } }
    );
    expect(replay).toMatchObject({ claimed: false, replayed: true, value: { title: "After" } });
    expect(validations).toBe(1);
    expect(commits).toBe(1);
  });

  it("atomically adopts portable replacement cleanup and fences an unconfirmed native delete", () => {
    const fixture = createFixture();
    const store = fixture.store;
    const connection = store.createConnection({
      id: "portable-replacement-connection",
      name: "Portable replacement client",
      authKeyDigest: "portable-replacement-digest"
    });
    const claim = store.claimAuthorizedDeferredEffectOperation(
      connection.id,
      connection.authKeyDigest,
      { id: "portable-replacement-operation", kind: "import_portable_session", body: { targetId: "target-1" } }
    );
    if (!claim.claimed) throw new Error("Expected a new portable import claim.");
    const adopt = (transaction: OperationalStore) => {
      const old = transaction.getSession("session-1");
      transaction.updateSession("session-1", { deletedAt: 10, archived: true }, old.revision, 10);
      transaction.createSession({
        ...old.descriptor,
        id: "portable-imported-session",
        title: "Imported task",
        binding: { opaqueRef: "native/imported.jsonl", generation: 1 },
        archived: false,
        deletedAt: undefined,
        createdAt: 10,
        updatedAt: 10
      });
      transaction.preparePortableReplacementCleanup({
        operationId: claim.operation.id,
        importedSessionId: "portable-imported-session",
        replacedSessionId: "session-1",
        at: 10
      });
      return { sessionId: "portable-imported-session" };
    };
    expect(() => store.completeAuthorizedDeferredEffectOperation(
      connection.id, connection.authKeyDigest, claim.operation.id, claim.operation.bodyHash,
      (transaction) => { adopt(transaction); throw new Error("finalizer failed"); }
    )).toThrow("finalizer failed");
    expect(store.getSession("session-1").descriptor.deletedAt).toBeUndefined();
    expect(store.listSessions({ includeDeleted: true }).some((session) => session.descriptor.id === "portable-imported-session"))
      .toBe(false);
    expect(store.findPortableReplacementCleanup(claim.operation.id)).toBeUndefined();
    expect(store.getOperation(claim.operation.id).status).toBe("started");

    const completed = store.completeAuthorizedDeferredEffectOperation(
      connection.id, connection.authKeyDigest, claim.operation.id, claim.operation.bodyHash, adopt
    );
    expect(completed.operation.status).toBe("completed");
    expect(store.getPortableReplacementCleanup(claim.operation.id)).toMatchObject({
      nativeState: "pending", worktreeState: "completed", replacedSessionId: "session-1"
    });
    expect(store.claimPortableReplacementNativeCleanup(claim.operation.id).nativeState).toBe("dispatched");
    expect(store.recoverPortableReplacementCleanupClaims()).toBe(1);
    expect(store.getPortableReplacementCleanup(claim.operation.id)).toMatchObject({
      nativeState: "unknown", failureCode: "native_delete_unknown"
    });
    expect(() => store.prepareSessionLifecycleCleanup({
      operationId: "archive-before-portable-cleanup",
      sessionId: "portable-imported-session",
      disposition: "archive"
    })).toThrow(StoreError);
    expect(() => store.claimPortableReplacementNativeCleanup(claim.operation.id)).toThrow(StoreError);
    expect(store.findPortableReplacementCleanupForImportedSession("portable-imported-session")?.operationId)
      .toBe(claim.operation.id);
    const inspected = store.getPortableReplacementCleanup(claim.operation.id);
    const exactOwner = {
      operationId: claim.operation.id,
      importedSessionId: "portable-imported-session",
      cleanupRevision: inspected.revision,
      replacedSessionRevision: store.getSession("session-1").revision,
      targetRevision: store.getTarget("target-1").revision,
      backendInstanceGeneration: store.getBackend("pi").descriptor.instanceGeneration
    };
    expect(() => store.claimPortableReplacementNativeRetry({ ...exactOwner, cleanupRevision: 0n }))
      .toThrow(StoreError);
    expect(() => store.confirmPortableReplacementNativeAbsence({ ...exactOwner, importedSessionId: "other" }))
      .toThrow(StoreError);
    expect(store.claimPortableReplacementNativeRetry(exactOwner).nativeState).toBe("dispatched");
    expect(() => store.claimPortableReplacementNativeRetry(exactOwner)).toThrow(StoreError);
    expect(store.markPortableReplacementNativeUnknown(claim.operation.id).nativeState).toBe("unknown");
    expect(store.confirmPortableReplacementNativeAbsence({
      ...exactOwner,
      cleanupRevision: store.getPortableReplacementCleanup(claim.operation.id).revision
    }).nativeState).toBe("completed");
    expect(store.getSession("portable-imported-session").descriptor.deletedAt).toBeUndefined();
    expect(store.getOperation(claim.operation.id).status).toBe("completed");
  });

  it("persists an exact native catalog adoption owner before cross-profile materialization", () => {
    const fixture = createFixture();
    const store = fixture.store;
    const connection = store.createConnection({
      id: "catalog-adoption-connection", name: "Catalog adoption client", authKeyDigest: "catalog-adoption-digest"
    });
    const claim = store.claimAuthorizedDeferredEffectOperation(
      connection.id, connection.authKeyDigest,
      { id: "catalog-adoption-operation", kind: "create_session", body: { targetId: "target-1" } }
    );
    if (!claim.claimed) throw new Error("Expected a catalog import Operation claim.");
    const input = {
      operationId: claim.operation.id,
      operationBodyHash: claim.operation.bodyHash,
      connectionId: connection.id,
      authKeyDigest: connection.authKeyDigest,
      sessionId: "catalog-adoption-session",
      backendId: "pi",
      targetId: "target-1",
      targetRevision: store.getTarget("target-1").revision,
      backendGeneration: store.getBackend("pi").descriptor.instanceGeneration,
      binding: { opaqueRef: "native://active/exact", nativeSessionId: "native-exact", generation: 1 },
      entry: {
        nativeReference: "native://source/exact", nativeSessionId: "native-exact", title: "Source task",
        workingDirectory: store.getTarget("target-1").descriptor.workspaceRoot,
        createdAt: 1, modifiedAt: 2, archived: false,
        placement: "project" as const, existingMatch: "binding_and_placement" as const
      },
      recoveryReference: JSON.stringify({ version: 1, source: "exact" })
    };
    expect(() => store.claimNativeCatalogAdoption({ ...input, targetRevision: 0n })).toThrow(StoreError);
    const recorded = store.claimNativeCatalogAdoption(input);
    expect(recorded).toMatchObject({ state: "claimed", sessionId: input.sessionId, binding: input.binding });
    expect(() => store.claimNativeCatalogAdoption(input)).toThrow(StoreError);
    expect(() => store.createSession({
      ...store.getSession("session-1").descriptor,
      id: "catalog-adoption-duplicate",
      binding: input.binding
    })).toThrow(StoreError);
    const other = store.claimAuthorizedDeferredEffectOperation(
      connection.id, connection.authKeyDigest,
      { id: "catalog-adoption-other", kind: "create_session", body: { targetId: "target-1" } }
    );
    if (!other.claimed) throw new Error("Expected another catalog import Operation claim.");
    expect(() => store.claimNativeCatalogAdoption({
      ...input, operationId: other.operation.id, operationBodyHash: other.operation.bodyHash,
      sessionId: "catalog-adoption-other-session"
    })).toThrow(StoreError);
    const filePath = store.filePath;
    store.close();
    const reopened = new OperationalStore(filePath);
    cleanups.push(() => reopened.close());
    expect(reopened.listPendingNativeCatalogAdoptions()).toHaveLength(1);
    expect(reopened.getOperation(claim.operation.id).status).toBe("started");
    const unknown = reopened.markNativeCatalogAdoptionUnknown(claim.operation.id);
    expect(unknown.state).toBe("unknown");
    expect(() => reopened.confirmNativeCatalogAdoptionState(claim.operation.id, recorded.revision, "absent"))
      .toThrow(StoreError);
    expect(reopened.confirmNativeCatalogAdoptionState(claim.operation.id, unknown.revision, "absent").state)
      .toBe("absent");
    expect(reopened.listPendingNativeCatalogAdoptions()).toHaveLength(0);
    expect(reopened.getOperation(claim.operation.id).status).toBe("started");
  });

  it("rolls back a failed deferred finalizer and leaves the claim available for a failure tombstone", () => {
    const store = createStore();
    const connection = store.createConnection({
      id: "connection-deferred-fence",
      name: "Deferred fence client",
      authKeyDigest: "deferred-fence-digest"
    });
    const claim = store.claimAuthorizedDeferredEffectOperation(
      connection.id,
      connection.authKeyDigest,
      { id: "operation-deferred-fence", kind: "fenced", body: { expected: 1 } }
    );

    expect(() => store.completeAuthorizedDeferredEffectOperation(
      connection.id,
      connection.authKeyDigest,
      claim.operation.id,
      claim.operation.bodyHash,
      (transaction) => {
        transaction.setSetting("service", "global", "must-rollback", { changed: true });
        throw new RevisionConflictError("Fence", "one", 1n, 2n);
      }
    )).toThrow(RevisionConflictError);
    expect(store.findSetting("service", "global", "must-rollback")).toBeUndefined();
    expect(store.getOperation(claim.operation.id)).toMatchObject({ status: "started" });

    store.failEffectOperation(claim.operation.id, claim.operation.bodyHash, new Error("final fence changed"));
    expect(store.getOperation(claim.operation.id)).toMatchObject({
      status: "failed",
      error: { code: "EFFECT_FAILED", stateMayHaveChanged: true }
    });
  });

  it("tombstones an unacknowledged effect claim after restart instead of replaying it", () => {
    const store = createStore();
    const connection = store.createConnection({
      id: "connection-effect-crash",
      name: "Effect client",
      authKeyDigest: "effect-crash-digest"
    });
    const input = { id: "operation-effect-crash", kind: "external", body: { exact: ["body", 1] } };
    store.claimAuthorizedEffectOperation(
      connection.id,
      connection.authKeyDigest,
      input,
      (transaction) => {
        transaction.setSetting("service", "global", "crash-commit", { durable: true });
        return { accepted: true };
      }
    );
    const filePath = store.filePath;
    store.close();
    const reopened = new OperationalStore(filePath);
    cleanups.push(() => reopened.close());

    const recovery = reopened.recoverStartup("recover-effect");
    expect(recovery.recoveredEffectOperationIds).toEqual(["operation-effect-crash"]);
    expect(reopened.getSetting("service", "global", "crash-commit")?.value).toEqual({ durable: true });
    expect(reopened.getOperation("operation-effect-crash")).toMatchObject({
      status: "failed",
      error: {
        code: "EFFECT_OUTCOME_UNKNOWN",
        stateMayHaveChanged: true,
        retryable: false
      }
    });
    expect(() => reopened.claimAuthorizedEffectOperation(
      connection.id,
      connection.authKeyDigest,
      input,
      () => ({ accepted: false })
    )).toThrow(OperationPreviouslyFailedError);
    expect(reopened.recoverStartup("recover-effect-again").recoveredEffectOperationIds).toEqual([]);
  });

  it("tombstones a deferred claim after restart without ever applying its product mutation", () => {
    const store = createStore();
    const connection = store.createConnection({
      id: "connection-deferred-crash",
      name: "Deferred crash client",
      authKeyDigest: "deferred-crash-digest"
    });
    const input = { id: "operation-deferred-crash", kind: "native_create", body: { exact: true } };
    store.claimAuthorizedDeferredEffectOperation(
      connection.id,
      connection.authKeyDigest,
      input
    );
    expect(store.findSetting("service", "global", "never-committed")).toBeUndefined();
    const filePath = store.filePath;
    store.close();
    const reopened = new OperationalStore(filePath);
    cleanups.push(() => reopened.close());

    expect(reopened.recoverStartup("recover-deferred").recoveredEffectOperationIds)
      .toEqual(["operation-deferred-crash"]);
    expect(reopened.findSetting("service", "global", "never-committed")).toBeUndefined();
    expect(reopened.getOperation(input.id)).toMatchObject({
      status: "failed",
      error: { code: "EFFECT_OUTCOME_UNKNOWN", stateMayHaveChanged: true, retryable: false }
    });
    expect(() => reopened.claimAuthorizedDeferredEffectOperation(
      connection.id,
      connection.authKeyDigest,
      input
    )).toThrow(OperationPreviouslyFailedError);
  });

  it("recovers the dispatch crash window as dispatch_unknown without replay", () => {
    const fixture = createFixture();
    fixture.store.createAttempt({
      id: "attempt-1",
      runId: "run-1",
      ordinal: 1,
      generation: 0,
      startedAt: 3
    });
    fixture.store.runOperation(
      { id: "operation-queue", kind: "prompt", body: fixture.prompt },
      (store) => {
        store.enqueueQueueItem({
          id: "queue-1",
          sessionId: "session-1",
          runId: "run-1",
          attemptId: "attempt-1",
          operationId: "operation-queue",
          disposition: "prompt",
          body: fixture.prompt
        });
        return { queueItemId: "queue-1" };
      }
    );
    expect(fixture.store.claimNextQueueItem({
      sessionId: "session-1",
      backendInstanceGeneration: 0,
      traceId: "dispatch"
    })?.state).toBe("dispatching");
    expect(fixture.store.getAttempt("attempt-1").descriptor.backendInstanceGeneration).toBe(0);
    fixture.store.updateRunState({
      runId: "run-1",
      state: "running",
      activeAttemptId: "attempt-1",
      traceId: "running"
    });
    fixture.store.updateQueueState({
      queueItemId: "queue-1",
      state: "backend_accepted",
      attemptId: "attempt-1",
      traceId: "accepted"
    });
    fixture.store.updateRunState({
      runId: "run-1",
      state: "waiting",
      activeAttemptId: "attempt-1",
      traceId: "waiting"
    });

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    const recovery = reopened.recoverStartup("recover");

    expect(recovery.recoveredQueueItemIds).toEqual(["queue-1"]);
    expect(reopened.getQueueItem("queue-1").state).toBe("dispatch_unknown");
    expect(reopened.getRun("run-1").descriptor.state).toBe("dispatch_unknown");
    expect(reopened.getAttempt("attempt-1").descriptor).toMatchObject({
      endedAt: expect.any(Number),
      error: { code: "dispatch_unknown_after_restart" }
    });
    expect(recovery.events.map((event) => event.payload.type)).toEqual(["queue_update", "run_state"]);
    expect(reopened.recoverStartup("recover-again").recoveredQueueItemIds).toEqual([]);
  });

  it.each(["after Done", "after Run and Attempt settlement", "a different Operation"] as const)(
    "recovers the original Claude input on restart with %s", (interruption) => {
      const fixture = createFixture("claude-agent-sdk-stdio");
      const store = fixture.store;
      const session = store.getSession("session-1").descriptor;
      const connection = store.createConnection({ id: "claude-owner", name: "Claude Owner", authKeyDigest: "claude-owner-digest" });
      const operationId = "send-claude-input";
      store.createAttempt({ id: "attempt-1", runId: "run-1", ordinal: 1, generation: session.binding.generation, startedAt: 3 });
      store.runAuthorizedOperation(connection.id, connection.authKeyDigest, {
        id: operationId, kind: "sendInput", body: { payload: { case: "sendInput", value: { sessionId: session.id } } }
      }, (transaction) => {
        transaction.enqueueQueueItem({ id: "queue-1", sessionId: session.id, runId: "run-1", attemptId: "attempt-1",
          operationId, disposition: "prompt", body: fixture.prompt });
        return { accepted: true, resultCase: "queueItem", entityId: "queue-1" };
      });
      store.claimNextQueueItem({ sessionId: session.id, backendInstanceGeneration: 0, traceId: "dispatch" });
      store.updateRunState({ runId: "run-1", state: "running", activeAttemptId: "attempt-1", traceId: "running", startedAt: 4 });
      store.updateQueueState({ queueItemId: "queue-1", state: "backend_accepted", attemptId: "attempt-1", traceId: "accepted", at: 5 });
      const doneOperation = interruption === "a different Operation" ? "different-input" : operationId;
      if (doneOperation !== operationId) store.runOperation({ id: doneOperation, kind: "fixture", body: {} }, () => ({}));
      const done = store.appendEvent({ sessionId: session.id, backendId: session.backendId, targetId: session.targetId,
        runId: "run-1", attemptId: "attempt-1", operationId: doneOperation, generation: session.binding.generation,
        traceId: "sdk-result", emittedAt: 20, payload: { type: "done", outcome: "completed" } });
      if (interruption === "after Run and Attempt settlement") {
        store.updateRunState({ runId: "run-1", state: "completed", traceId: "settled", endedAt: 21 });
        store.finishAttempt("attempt-1", undefined, 22);
      }

      const filePath = store.filePath;
      store.close();
      const reopened = new OperationalStore(filePath);
      fixture.replaceStore(reopened);
      const recovery = reopened.recoverStartup("recover-claude");
      expect(recovery.recoveredQueueItemIds).toEqual(["queue-1"]);
      expect(recovery.affectedRunIds).toEqual(["run-1"]);
      expect(reopened.findEvent(done.id)?.payload).toEqual({ type: "done", outcome: "completed" });
      if (interruption === "a different Operation") {
        expect(reopened.getQueueItem("queue-1").state).toBe("dispatch_unknown");
        expect(reopened.getRun("run-1").descriptor.state).toBe("dispatch_unknown");
      } else {
        const earlierSettlement = interruption === "after Run and Attempt settlement";
        expect(reopened.getQueueItem("queue-1")).toMatchObject({ state: "completed", attemptId: "attempt-1", operationId,
          completedAt: earlierSettlement ? 21 : 20 });
        expect(reopened.getRun("run-1").descriptor).toMatchObject({ state: "completed", activeAttemptId: "attempt-1",
          endedAt: earlierSettlement ? 21 : 20 });
        expect(reopened.getAttempt("attempt-1").descriptor).toMatchObject({ endedAt: earlierSettlement ? 22 : 20 });
        expect(reopened.getAttempt("attempt-1").descriptor.error).toBeUndefined();
        expect(recovery.events.filter(event => event.payload.type === "run_state")).toHaveLength(earlierSettlement ? 0 : 1);
      }
      expect(reopened.recoverStartup("recover-again").recoveredQueueItemIds).toEqual([]);
    }
  );

  it("persists the edited choice for an editable plan and preserves the earlier shape", () => {
    const fixture = createFixture();
    const sessionId = "session-1";
    const draft = { kind: "plan_review", title: "Review plan", markdown: "1. Inspect\n2. Implement",
      choices: ["execute", "stay"] } as const;
    const approve = { kind: "plan_review", decision: "execute", feedback: "", editedPlan: "1. Read\n2. Verify.\n" } as const;
    const previous = fixture.store.openInteraction({ sessionId, generation: 0,
      payload: { ...draft, id: "previous-plan-shape" }, traceId: "previous-plan" });
    const editable = fixture.store.openInteraction({ sessionId, generation: 0,
      payload: { ...draft, id: "editable-plan-shape", editable: true }, traceId: "editable-plan" });
    expect(() => fixture.store.resolveInteraction(previous.id, 0, approve, "previous-edited")).toThrow();
    expect(() => fixture.store.resolveInteraction(editable.id, 0, { ...approve, decision: "stay" }, "invalid-stay")).toThrow();
    expect(() => fixture.store.resolveInteraction(editable.id, 0, { ...approve, editedPlan: "\0" }, "invalid-input")).toThrow();
    expect(fixture.store.getInteraction(editable.id).status).toBe("open");
    const ordinary = { kind: "plan_review", decision: "stay", feedback: "" } as const;
    fixture.store.resolveInteraction(previous.id, 0, ordinary, "previous-normal");
    fixture.store.resolveInteraction(editable.id, 0, approve, "editable-approved");

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.getInteraction(previous.id)).toMatchObject({ status: "resolved", decision: ordinary });
    expect(reopened.getInteraction(editable.id)).toMatchObject({ status: "resolved", payload: { editable: true }, decision: approve });
    expect(reopened.listEvents({ sessionId }).some(({ payload }) => payload.type === "interaction_opened"
      && payload.interaction.id === editable.id && payload.interaction.kind === "plan_review" && payload.interaction.editable === true)).toBe(true);
  });

  it("dismisses an open interaction after restart instead of accepting a response without a Backend waiter", () => {
    const fixture = createFixture();
    const session = fixture.store.getSession("session-1");
    fixture.store.updateSession("session-1", { planMode: true }, session.revision);
    fixture.store.openInteraction({
      sessionId: "session-1",
      generation: 0,
      payload: {
        id: "interaction-restart-question",
        kind: "question",
        title: "Continue?",
        prompt: "Choose before continuing.",
        fields: [{
          id: "continue",
          kind: "boolean",
          label: "Continue",
          required: true,
          defaultValue: false
        }]
      },
      traceId: "interaction:before-restart:question",
      createdAt: 10
    });
    fixture.store.openInteraction({
      sessionId: "session-1",
      generation: 0,
      payload: {
        id: "interaction-restart-plan",
        kind: "plan_review",
        title: "Review plan",
        markdown: "Do the work.",
        choices: ["execute", "stay"]
      },
      traceId: "interaction:before-restart:plan",
      createdAt: 11
    });
    expect(fixture.store.findSessionAttention("session-1")).toMatchObject({ kind: "awaiting", unread: true });

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);

    const recovery = reopened.recoverStartup("recover-interaction");
    expect(recovery.dismissedInteractionIds).toEqual([
      "interaction-restart-question",
      "interaction-restart-plan"
    ]);
    for (const interactionId of recovery.dismissedInteractionIds) {
      expect(reopened.getInteraction(interactionId)).toMatchObject({
        status: "dismissed",
        dismissalReason: "The Orchestrator restarted while this interaction was awaiting a response."
      });
    }
    expect(reopened.listInteractions({ status: "open" })).toEqual([]);
    expect(reopened.inspectDurableRuntimeActivity().interaction).toBe(false);
    expect(reopened.findSessionAttention("session-1")).toMatchObject({ kind: "awaiting", unread: false });
    expect(reopened.getSession("session-1").descriptor.planMode).toBe(true);
    expect(recovery.events.filter((event) => event.payload.type === "interaction_dismissed")
      .map((event) => event.payload.type === "interaction_dismissed" ? event.payload.interactionId : undefined))
      .toEqual(["interaction-restart-question", "interaction-restart-plan"]);
    const recoveredRevision = recovery.revision;
    const replay = reopened.recoverStartup("recover-interaction-again");
    expect(replay).toMatchObject({ dismissedInteractionIds: [], events: [], revision: recoveredRevision });
    expect(reopened.listEvents({ sessionId: "session-1" }).filter((event) =>
      event.payload.type === "interaction_dismissed"
    ).map((event) => event.payload.type === "interaction_dismissed" ? event.payload.interactionId : undefined))
      .toEqual(["interaction-restart-question", "interaction-restart-plan"]);
  });

  it("rolls back startup recovery when an open interaction violates its Session generation", () => {
    const fixture = createFixture();
    fixture.store.openInteraction({
      sessionId: "session-1",
      generation: 0,
      payload: {
        id: "interaction-stale-generation",
        kind: "permission",
        risk: "high",
        title: "Run command?",
        toolName: "tool",
        summary: "This request belongs to the retired runtime.",
        choices: ["allow_once", "deny_once"]
      },
      traceId: "interaction:stale-generation"
    });
    const session = fixture.store.getSession("session-1");
    fixture.store.updateSession("session-1", {
      binding: { ...session.descriptor.binding, generation: 1 }
    }, session.revision);
    const beforeRecovery = fixture.store.health().revision;

    expect(() => fixture.store.recoverStartup("recover-stale-interaction"))
      .toThrow(StaleGenerationError);
    expect(fixture.store.health().revision).toBe(beforeRecovery);
    expect(fixture.store.getInteraction("interaction-stale-generation").status).toBe("open");
    expect(fixture.store.listEvents({ sessionId: "session-1" }).filter((event) =>
      event.payload.type === "interaction_dismissed"
    )).toEqual([]);
  });

  it("recovers when the process stops immediately after the atomic Backend instance claim", () => {
    const fixture = createFixture();
    fixture.store.createAttempt({
      id: "attempt-claim-crash",
      runId: "run-1",
      ordinal: 1,
      generation: 0,
      startedAt: 2
    });
    fixture.store.runOperation(
      { id: "operation-claim-crash", kind: "prompt", body: fixture.prompt },
      (store) => {
        store.enqueueQueueItem({
          id: "queue-claim-crash",
          sessionId: "session-1",
          runId: "run-1",
          attemptId: "attempt-claim-crash",
          operationId: "operation-claim-crash",
          disposition: "prompt",
          body: fixture.prompt
        });
        return { accepted: true };
      }
    );

    expect(fixture.store.claimNextQueueItem({
      sessionId: "session-1",
      backendInstanceGeneration: 0,
      traceId: "claim-crash"
    })).toMatchObject({
      state: "dispatching",
      attemptId: "attempt-claim-crash",
      backendInstanceGeneration: 0
    });
    expect(fixture.store.getAttempt("attempt-claim-crash").descriptor.backendInstanceGeneration).toBe(0);

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.recoverStartup("recover-claim-crash").recoveredQueueItemIds)
      .toEqual(["queue-claim-crash"]);
    expect(reopened.getQueueItem("queue-claim-crash")).toMatchObject({
      state: "dispatch_unknown",
      attemptId: "attempt-claim-crash",
      backendInstanceGeneration: 0
    });
    expect(reopened.getAttempt("attempt-claim-crash").descriptor).toMatchObject({
      backendInstanceGeneration: 0,
      endedAt: expect.any(Number)
    });
  });

  it.each([
    ["user", 3_600_001, true],
    ["user", 3_600_000, false],
    ["user", -1, true],
    ["schedule", 7_200_000, false],
    ["system", 7_200_000, false]
  ] as const)("recovers %s input aged %i ms with the expected queue pause", (source, age, paused) => {
    const fixture = createFixture();
    const now = 15_000_000;
    const runId = "restore-input";
    fixture.store.createRun({ id: runId, sessionId: "session-1", source, state: "queued", createdAt: 1 });
    const attemptId = "restore-attempt";
    fixture.store.createAttempt({ id: attemptId, runId, ordinal: 1, generation: 0, startedAt: 2 });
    fixture.store.runOperation({ id: "accept-before-restart", kind: "prompt", body: {} }, store => {
      store.enqueueQueueItem({ id: "pending-input", sessionId: "session-1", runId, attemptId, operationId: "accept-before-restart",
        disposition: "prompt", body: fixture.prompt, createdAt: now - age });
      return { accepted: true };
    });
    const file = fixture.store.filePath;
    fixture.store.close();
    const restored = new OperationalStore(file, { now: () => now });
    fixture.replaceStore(restored);
    restored.recoverStartup();
    expect(restored.getQueueControl("session-1")).toMatchObject({ paused, resumeOnUserInput: false });
    expect(restored.getQueueItem("pending-input")).toMatchObject({ state: "accepted", body: fixture.prompt });
    const revision = restored.getQueueControl("session-1").revision;
    restored.recoverStartup();
    expect(restored.getQueueControl("session-1").revision).toBe(revision);
    if (paused) {
      expect(restored.claimNextQueueItem({ sessionId: "session-1", backendInstanceGeneration: 0 })).toBeUndefined();
      restored.setQueuePaused({ sessionId: "session-1", paused: false, traceId: "manual-resume" });
    }
    expect(restored.claimNextQueueItem({ sessionId: "session-1", backendInstanceGeneration: 0 })?.id).toBe("pending-input");
  });

  it("keeps individual queue holds across restart and skips held inputs without losing order or edit locks", () => {
    const fixture = createFixture();
    let store = fixture.store;
    const sessionId = "session-1";
    for (const id of ["first", "second", "third"]) {
      const runId = "hold-run-" + id, attemptId = "hold-attempt-" + id, operationId = "hold-send-" + id;
      store.createRun({ id: runId, sessionId, source: "user", state: "queued", createdAt: Date.now() });
      store.createAttempt({ id: attemptId, runId, ordinal: 1, generation: 0, startedAt: Date.now() });
      store.runOperation({ id: operationId, kind: "prompt", body: { id } }, tx => {
        tx.enqueueQueueItem({ id, sessionId, runId, attemptId, operationId, disposition: "prompt", body: fixture.prompt });
        return { accepted: true };
      });
    }
    const set = (queueItemId: string, held: boolean, expectedRevision = store.getQueueItem(queueItemId).revision) =>
      store.setQueueItemHold({ queueItemId, held, expectedRevision, traceId: "hold:" + queueItemId });
    const original = store.getQueueItem("first");
    expect(set("first", true)).toMatchObject({ held: true, position: original.position });
    expect(() => set("first", false, original.revision)).toThrow(/revision/u);
    set("second", true);
    store.editQueueItem({ queueItemId: "first", body: { ...fixture.prompt, text: "edited" }, traceId: "edit-held" });
    expect(() => store.editQueueItem({ queueItemId: "first", body: { ...fixture.prompt, disposition: "steer" }, traceId: "steer" })).toThrow(/Release/u);
    const file = store.filePath;
    store.close();
    store = new OperationalStore(file);
    fixture.replaceStore(store);
    store.recoverStartup();
    expect(store.getQueueItem("first")).toMatchObject({ held: true, position: original.position, body: { text: "edited" } });
    expect(store.listQueueItems({ sessionId, states: ["accepted"], held: true }).map(row => row.id)).toEqual(["first", "second"]);
    const claim = () => store.claimNextQueueItem({ sessionId, backendInstanceGeneration: 0 });
    expect(claim()?.id).toBe("third");
    expect(() => set("third", true)).toThrow(/transition/u);
    expect(claim()).toBeUndefined();
    const connection = store.createConnection({ id: "editor", name: "Editor", authKeyDigest: "editor-grant" });
    const lock = { queueItemId: "first", connectionId: connection.id, lockToken: "original-held-editor" };
    store.setQueueItemEditLock({ ...lock, locked: true });
    expect(() => set("first", false)).toThrow(/interaction/u);
    store.setQueueItemEditLock({ ...lock, locked: false });
    set("first", false);
    expect(claim()?.id).toBe("first");
    expect(store.getQueueItem("second").held).toBe(true);
    set("second", false);
    expect(claim()?.id).toBe("second");
  });

  it("persists queue edits, ordering, cancellation, and dispatch pause controls", () => {
    const fixture = createFixture();
    const enqueue = (ordinal: number) => {
      const runId = `queue-control-run-${ordinal}`;
      const operationId = `queue-control-operation-${ordinal}`;
      fixture.store.createRun({
        id: runId,
        sessionId: "session-1",
        source: "user",
        state: "queued",
        createdAt: 10 + ordinal
      });
      const attemptId = `queue-control-attempt-${ordinal}`;
      fixture.store.createAttempt({
        id: attemptId,
        runId,
        ordinal: 1,
        generation: 0,
        startedAt: 15 + ordinal
      });
      fixture.store.runOperation({ id: operationId, kind: "prompt", body: { ordinal } }, (store) => {
        store.enqueueQueueItem({
          id: `queue-control-${ordinal}`,
          sessionId: "session-1",
          runId,
          attemptId,
          operationId,
          disposition: "prompt",
          body: { ...fixture.prompt, text: `Prompt ${ordinal}` },
          createdAt: 20 + ordinal
        });
        return { accepted: true };
      });
    };
    enqueue(1);
    enqueue(2);
    enqueue(3);

    const paused = fixture.store.setQueuePaused({
      sessionId: "session-1",
      paused: true,
      reason: "Owner review",
      traceId: "queue:pause",
      at: 100
    });
    expect(paused).toMatchObject({ paused: true, pauseReason: "Owner review", pausedAt: 100 });
    expect(fixture.store.claimNextQueueItem({
      sessionId: "session-1",
      backendInstanceGeneration: 0
    })).toBeUndefined();
    expect(fixture.store.listEvents({ sessionId: "session-1" }).at(-1)?.payload).toMatchObject({
      type: "queue_control",
      paused: true,
      reason: "Owner review"
    });

    fixture.store.editQueueItem({
      queueItemId: "queue-control-2",
      body: { ...fixture.prompt, text: "Edited", disposition: "follow_up" },
      traceId: "queue:edit"
    });
    fixture.store.reorderQueueItem({
      queueItemId: "queue-control-2",
      placement: { edge: "first" },
      traceId: "queue:reorder"
    });
    expect(fixture.store.listQueueItems({ sessionId: "session-1", states: ["accepted"] }).map((item) => [
      item.id,
      item.position,
      item.body.text,
      item.disposition
    ])).toEqual([
      ["queue-control-2", 0, "Edited", "follow_up"],
      ["queue-control-1", 1, "Prompt 1", "prompt"],
      ["queue-control-3", 2, "Prompt 3", "prompt"]
    ]);

    const cancelled = fixture.store.cancelQueueItem({
      queueItemId: "queue-control-2",
      traceId: "queue:cancel",
      at: 110
    });
    expect(cancelled.state).toBe("cancelled");
    expect(fixture.store.getRun(cancelled.runId).descriptor.state).toBe("aborted");
    expect(() => fixture.store.editQueueItem({
      queueItemId: cancelled.id,
      body: { ...fixture.prompt, text: "Too late" },
      traceId: "queue:late-edit"
    })).toThrow(/transition/u);

    fixture.store.setQueuePaused({ sessionId: "session-1", paused: false, traceId: "queue:resume", at: 120 });
    expect(fixture.store.getQueueControl("session-1").paused).toBe(false);
    expect(fixture.store.claimNextQueueItem({
      sessionId: "session-1",
      backendInstanceGeneration: 0
    })?.id).toBe("queue-control-1");
  });

  it.each([false, true])("captures the original failed queue model before a later selection (override %s)", override => {
    const { store, prompt } = createFixture();
    const inherited = { providerId: "first", modelId: "original" };
    const selected = { providerId: "custom", modelId: "override" };
    const forged = { providerId: "foreign", modelId: "wrong" };
    store.updateSession("session-1", inherited);
    store.createAttempt({ id: "original-attempt", runId: "run-1", ordinal: 1, generation: 0, startedAt: 2 });
    store.runOperation({ id: "original-operation", kind: "prompt", body: prompt }, transaction => {
      transaction.enqueueQueueItem({ id: "original-item", sessionId: "session-1", runId: "run-1", attemptId: "original-attempt",
        operationId: "original-operation", disposition: "prompt", body: prompt, createdAt: 3,
        ...(override ? { executionOverrides: selected } : {}) });
      return { accepted: true };
    });
    const input = { backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0,
      runId: "run-1", attemptId: "original-attempt", traceId: "queue-source", operationId: "original-operation",
      payload: { type: "error" as const, terminal: true, error: publicTestError("QUOTA", "Exhausted"), failedModel: forged } };
    expect(store.appendEvent({ ...input, payload: { ...input.payload, terminal: false } }).payload).not.toHaveProperty("failedModel");
    const event = store.appendEvent(input);
    store.updateSession("session-1", { providerId: "later", modelId: "later-model" });
    expect(store.findEvent(event.id)?.payload).toMatchObject({ failedModel: override ? selected : inherited });
    expect(store.appendEvent({ ...input, attemptId: undefined }).payload).not.toHaveProperty("failedModel");
    expect(store.appendEvent({ ...input, operationId: undefined }).payload).not.toHaveProperty("failedModel");
  });

  it("fences dispatch and conflicting mutations while queue interaction locks are active", () => {
    const fixture = createFixture();
    const owner = fixture.store.createConnection({
      id: "queue-lock-owner",
      name: "Queue lock owner",
      authKeyDigest: "queue-lock-owner-digest"
    });
    const other = fixture.store.createConnection({
      id: "queue-lock-other",
      name: "Other queue client",
      authKeyDigest: "queue-lock-other-digest"
    });
    fixture.store.createAttempt({ id: "queue-lock-attempt", runId: "run-1", ordinal: 1, generation: 0, startedAt: 2 });
    fixture.store.runOperation({ id: "queue-lock-operation", kind: "prompt", body: fixture.prompt }, (store) => {
      store.enqueueQueueItem({
        id: "queue-lock-item",
        sessionId: "session-1",
        runId: "run-1",
        attemptId: "queue-lock-attempt",
        operationId: "queue-lock-operation",
        disposition: "prompt",
        body: fixture.prompt,
        createdAt: 3
      });
      return { accepted: true };
    });
    fixture.store.createAttempt({ id: "queue-lock-tail-attempt", runId: "run-1", ordinal: 2, generation: 0, startedAt: 3 });
    fixture.store.runOperation({ id: "queue-lock-tail-operation", kind: "prompt", body: fixture.prompt }, (store) => {
      store.enqueueQueueItem({
        id: "queue-lock-tail-item",
        sessionId: "session-1",
        runId: "run-1",
        attemptId: "queue-lock-tail-attempt",
        operationId: "queue-lock-tail-operation",
        disposition: "prompt",
        body: { ...fixture.prompt, text: "Queue tail" },
        createdAt: 4
      });
      return { accepted: true };
    });

    const lockNow = Date.now();
    const editToken = "queue-edit-lock-token-0001";
    fixture.store.setQueueItemEditLock({
      queueItemId: "queue-lock-item",
      connectionId: owner.id,
      lockToken: editToken,
      locked: true,
      ttlMs: 5_000,
      at: lockNow
    });
    expect(fixture.store.getQueueItem("queue-lock-item").editLocked).toBe(true);
    expect(fixture.store.claimNextQueueItem({ sessionId: "session-1", backendInstanceGeneration: 0, at: lockNow + 1 }))
      .toBeUndefined();
    expect(() => fixture.store.setQueueItemEditLock({
      queueItemId: "queue-lock-item",
      connectionId: other.id,
      lockToken: "queue-edit-lock-token-0002",
      locked: true,
      ttlMs: 5_000,
      at: lockNow + 2
    })).toThrow(/already being edited/u);
    expect(() => fixture.store.editQueueItem({
      queueItemId: "queue-lock-item",
      body: { ...fixture.prompt, text: "Conflicting edit" },
      traceId: "queue:lock:conflict",
      at: lockNow + 3
    })).toThrow(/another interaction/u);
    expect(() => fixture.store.cancelQueueItem({
      queueItemId: "queue-lock-item",
      connectionId: other.id,
      traceId: "queue:lock:cancel-conflict",
      at: lockNow + 3
    })).toThrow(/another interaction/u);
    expect(fixture.store.editQueueItem({
      queueItemId: "queue-lock-item",
      body: { ...fixture.prompt, text: "Authorized edit" },
      connectionId: owner.id,
      lockToken: editToken,
      traceId: "queue:lock:edit",
      at: lockNow + 4
    }).body.text).toBe("Authorized edit");
    expect(fixture.store.reorderQueueItem({
      queueItemId: "queue-lock-item",
      placement: { edge: "first" },
      connectionId: owner.id,
      editLockToken: editToken,
      traceId: "queue:lock:authorized-steer",
      at: lockNow + 4
    }).id).toBe("queue-lock-item");
    const interactionDuringEditToken = "queue-interaction-token-edit";
    fixture.store.setQueueInteractionLock({
      sessionId: "session-1",
      connectionId: owner.id,
      lockToken: interactionDuringEditToken,
      locked: true,
      ttlMs: 5_000,
      at: lockNow + 4
    });
    expect(() => fixture.store.reorderQueueItem({
      queueItemId: "queue-lock-item",
      placement: { edge: "first" },
      connectionId: owner.id,
      lockToken: interactionDuringEditToken,
      traceId: "queue:lock:reorder-editing-item",
      at: lockNow + 4
    })).toThrow(/another interaction/u);
    fixture.store.setQueueInteractionLock({
      sessionId: "session-1",
      connectionId: owner.id,
      lockToken: interactionDuringEditToken,
      locked: false,
      at: lockNow + 4
    });
    fixture.store.setQueueItemEditLock({
      queueItemId: "queue-lock-item",
      connectionId: owner.id,
      lockToken: editToken,
      locked: false,
      at: lockNow + 5
    });
    expect(fixture.store.getQueueItem("queue-lock-item").editLocked).toBe(false);

    const interactionToken = "queue-interaction-token-0001";
    fixture.store.setQueueInteractionLock({
      sessionId: "session-1",
      connectionId: owner.id,
      lockToken: interactionToken,
      locked: true,
      ttlMs: 5_000,
      at: lockNow + 100
    });
    expect(fixture.store.getQueueControl("session-1").interactionLocked).toBe(true);
    expect(() => fixture.store.setQueueItemEditLock({
      queueItemId: "queue-lock-tail-item",
      connectionId: other.id,
      lockToken: "queue-edit-lock-token-0003",
      locked: true,
      ttlMs: 5_000,
      at: lockNow + 101
    })).toThrow(/being reordered/u);
    expect(fixture.store.claimNextQueueItem({ sessionId: "session-1", backendInstanceGeneration: 0, at: lockNow + 101 }))
      .toBeUndefined();
    expect(() => fixture.store.reorderQueueItem({
      queueItemId: "queue-lock-item",
      placement: { edge: "first" },
      traceId: "queue:lock:reorder-conflict",
      at: lockNow + 102
    })).toThrow(/another interaction/u);
    expect(() => fixture.store.editQueueItem({
      queueItemId: "queue-lock-item",
      body: { ...fixture.prompt, text: "Edit during reorder" },
      traceId: "queue:lock:edit-during-reorder",
      at: lockNow + 102
    })).toThrow(/another interaction/u);
    expect(() => fixture.store.cancelQueueItem({
      queueItemId: "queue-lock-item",
      connectionId: other.id,
      traceId: "queue:lock:cancel-during-reorder",
      at: lockNow + 102
    })).toThrow(/another interaction/u);
    expect(fixture.store.reorderQueueItem({
      queueItemId: "queue-lock-item",
      placement: { edge: "first" },
      connectionId: owner.id,
      lockToken: interactionToken,
      traceId: "queue:lock:reorder",
      at: lockNow + 103
    }).id).toBe("queue-lock-item");
    expect(fixture.store.expireQueueLocks({ sessionId: "session-1", at: lockNow + 5_200 }))
      .toEqual({ interactionLockExpired: true, queueItemIds: [] });
    expect(fixture.store.getQueueControl("session-1").interactionLocked).toBe(false);
    expect(fixture.store.claimNextQueueItem({ sessionId: "session-1", backendInstanceGeneration: 0, at: lockNow + 5_200 })?.id)
      .toBe("queue-lock-item");
  });

  it("atomically binds a queue claim and renewed Attempt to the current Backend instance generation", () => {
    const fixture = createFixture();
    fixture.store.createAttempt({
      id: "attempt-before-instance-claim",
      runId: "run-1",
      ordinal: 1,
      generation: 0,
      startedAt: 2
    });
    fixture.store.runOperation(
      { id: "operation-instance-claim", kind: "prompt", body: fixture.prompt },
      (store) => {
        store.enqueueQueueItem({
          id: "queue-instance-claim",
          sessionId: "session-1",
          runId: "run-1",
          attemptId: "attempt-before-instance-claim",
          operationId: "operation-instance-claim",
          disposition: "prompt",
          body: fixture.prompt
        });
        return { accepted: true };
      }
    );
    const objective = fixture.store.putObjective({
      sessionId: "session-1",
      text: "Keep the exact pending turn across activation.",
      updatedAt: 2
    });
    const pendingObjective = fixture.store.updateObjective({
      sessionId: objective.sessionId,
      expectedRevision: objective.revision,
      expectedOwnerGeneration: objective.ownerGeneration,
      pending: {
        ownerGeneration: objective.ownerGeneration,
        operationId: "operation-instance-claim",
        runId: "run-1",
        attemptId: "attempt-before-instance-claim",
        queueItemId: "queue-instance-claim"
      },
      updatedAt: 2
    });
    const backend = fixture.store.getBackend("pi").descriptor;
    const reservation = fixture.store.reserveBackendInstanceGeneration({
      backendId: backend.id,
      adapterKind: backend.adapterKind
    });
    expect(fixture.store.publishBackendInstanceDescriptor({
      descriptor: { ...backend, instanceGeneration: reservation.generation },
      ...(reservation.expectedCurrentGeneration === undefined
        ? {}
        : { expectedCurrentGeneration: reservation.expectedCurrentGeneration })
    }).status).toBe("published");

    expect(fixture.store.claimNextQueueItem({
      sessionId: "session-1",
      backendInstanceGeneration: 0
    })).toBeUndefined();
    const unclaimed = fixture.store.getQueueItem("queue-instance-claim");
    expect(unclaimed.state).toBe("accepted");
    expect(fixture.store.hasDispatchedSessionGeneration("session-1", 0)).toBe(false);
    expect(unclaimed).not.toHaveProperty("backendInstanceGeneration");
    expect(fixture.store.getAttempt("attempt-before-instance-claim").descriptor)
      .not.toHaveProperty("backendInstanceGeneration");

    const claimed = fixture.store.claimNextQueueItem({
      sessionId: "session-1",
      backendInstanceGeneration: 1,
      traceId: "instance-claim"
    });
    expect(claimed).toMatchObject({
      state: "dispatching",
      backendInstanceGeneration: 1
    });
    expect(fixture.store.getAttempt("attempt-before-instance-claim").descriptor)
      .toMatchObject({ backendInstanceGeneration: 1 });
    expect(fixture.store.hasDispatchedSessionGeneration("session-1", 0)).toBe(true);
    expect(fixture.store.hasDispatchedSessionGeneration("session-1", 1)).toBe(false);
    expect(fixture.store.hasDispatchedSessionGeneration("session-2", 0)).toBe(false);

    const session = fixture.store.getSession("session-1");
    fixture.store.updateSession("session-1", {
      binding: {
        ...session.descriptor.binding,
        generation: session.descriptor.binding.generation + 1
      }
    }, session.revision);
    const renewed = fixture.store.renewQueueAttemptGeneration({
      queueItemId: "queue-instance-claim",
      attemptId: "attempt-instance-1",
      generation: 1,
      at: 3
    });
    expect(renewed.attemptId).toBe("attempt-instance-1");
    expect(fixture.store.hasDispatchedSessionGeneration("session-1", 1)).toBe(true);
    expect(fixture.store.getAttempt("attempt-instance-1").descriptor).toMatchObject({
      generation: 1,
      backendInstanceGeneration: 1
    });
    expect(fixture.store.getAttempt("attempt-before-instance-claim").descriptor.endedAt).toBe(3);
    expect(fixture.store.getObjective("session-1")).toMatchObject({
      ownerGeneration: pendingObjective.ownerGeneration,
      pendingOwnerGeneration: pendingObjective.ownerGeneration,
      pendingOperationId: "operation-instance-claim",
      pendingRunId: "run-1",
      pendingAttemptId: "attempt-instance-1",
      pendingQueueItemId: "queue-instance-claim",
      sessionGeneration: 1
    });
    expect(fixture.store.updateQueueState({
      queueItemId: "queue-instance-claim",
      state: "backend_accepted",
      attemptId: "attempt-instance-1",
      traceId: "instance-claim:accepted"
    })).toMatchObject({ state: "backend_accepted", backendInstanceGeneration: 1 });

    fixture.store.createAttempt({
      id: "attempt-instance-impostor",
      runId: "run-1",
      ordinal: 3,
      generation: 1,
      backendInstanceGeneration: 1,
      startedAt: 4
    });
    expect(() => fixture.store.updateQueueState({
      queueItemId: "queue-instance-claim",
      state: "failed",
      attemptId: "attempt-instance-impostor",
      traceId: "instance-claim:wrong-owner"
    })).toThrow(/cannot replace its exact Attempt owner/u);
    expect(fixture.store.getQueueItem("queue-instance-claim")).toMatchObject({
      state: "backend_accepted",
      attemptId: "attempt-instance-1",
      backendInstanceGeneration: 1
    });

    const resumed = fixture.store.getSession("session-1");
    fixture.store.updateSession("session-1", {
      binding: { ...resumed.descriptor.binding, generation: 2 }
    }, resumed.revision);
    fixture.store.createAttempt({
      id: "attempt-instance-projection",
      runId: "run-1",
      ordinal: 4,
      generation: 2,
      backendInstanceGeneration: 1,
      startedAt: 5
    });
    expect(fixture.store.updateQueueState({
      queueItemId: "queue-instance-claim",
      state: "failed",
      attemptId: "attempt-instance-1",
      projectionAttemptId: "attempt-instance-projection",
      traceId: "instance-claim:recovered-projection"
    })).toMatchObject({
      state: "failed",
      attemptId: "attempt-instance-1",
      backendInstanceGeneration: 1
    });
    expect(fixture.store.listEvents({ sessionId: "session-1", limit: 100 })
      .filter((event) => event.payload.type === "queue_update").at(-1)).toMatchObject({
      attemptId: "attempt-instance-projection",
      generation: 2,
      payload: { type: "queue_update" }
    });
  });

  it("rolls back Attempt renewal when an Objective no longer owns the exact pending generation", () => {
    const fixture = createFixture();
    fixture.store.createAttempt({
      id: "attempt-objective-stale-owner",
      runId: "run-1",
      ordinal: 1,
      generation: 0,
      startedAt: 2
    });
    fixture.store.runOperation(
      { id: "operation-objective-stale-owner", kind: "prompt", body: fixture.prompt },
      (store) => {
        store.enqueueQueueItem({
          id: "queue-objective-stale-owner",
          sessionId: "session-1",
          runId: "run-1",
          attemptId: "attempt-objective-stale-owner",
          operationId: "operation-objective-stale-owner",
          disposition: "prompt",
          body: fixture.prompt
        });
        return { accepted: true };
      }
    );
    let objective = fixture.store.putObjective({
      sessionId: "session-1",
      text: "Fence a replaced pending owner."
    });
    objective = fixture.store.updateObjective({
      sessionId: objective.sessionId,
      expectedRevision: objective.revision,
      expectedOwnerGeneration: objective.ownerGeneration,
      pending: {
        ownerGeneration: objective.ownerGeneration,
        operationId: "operation-objective-stale-owner",
        runId: "run-1",
        attemptId: "attempt-objective-stale-owner",
        queueItemId: "queue-objective-stale-owner"
      }
    });
    fixture.store.claimNextQueueItem({
      sessionId: "session-1",
      backendInstanceGeneration: 0,
      traceId: "objective-stale-owner:claim"
    });
    objective = fixture.store.updateObjective({
      sessionId: objective.sessionId,
      expectedRevision: objective.revision,
      expectedOwnerGeneration: objective.ownerGeneration,
      status: "dispatch_unknown",
      advanceOwnerGeneration: true
    });
    expect(() => fixture.store.renewQueueAttemptGeneration({
      queueItemId: "queue-objective-stale-owner",
      attemptId: "attempt-objective-noop-mismatch",
      generation: 0,
      at: 9
    })).toThrow(/does not exactly own/u);
    expect(() => fixture.store.getAttempt("attempt-objective-noop-mismatch")).toThrow();
    const session = fixture.store.getSession("session-1");
    fixture.store.updateSession("session-1", {
      binding: { ...session.descriptor.binding, generation: 1 }
    }, session.revision);

    expect(() => fixture.store.renewQueueAttemptGeneration({
      queueItemId: "queue-objective-stale-owner",
      attemptId: "attempt-objective-stale-owner-renewed",
      generation: 1,
      at: 10
    })).toThrow(/does not exactly own/u);
    expect(fixture.store.getQueueItem("queue-objective-stale-owner").attemptId)
      .toBe("attempt-objective-stale-owner");
    expect(fixture.store.getAttempt("attempt-objective-stale-owner").descriptor.endedAt).toBeUndefined();
    expect(() => fixture.store.getAttempt("attempt-objective-stale-owner-renewed")).toThrow();
    expect(fixture.store.getObjective("session-1")).toMatchObject({
      ownerGeneration: objective.ownerGeneration,
      pendingOwnerGeneration: objective.ownerGeneration - 1,
      pendingAttemptId: "attempt-objective-stale-owner",
      sessionGeneration: 1,
      status: "dispatch_unknown"
    });
  });

  it.each(["running", "waiting", "retrying"] as const)(
    "recovers an orphaned %s run and active attempt even without a queue transition",
    (state) => {
      const fixture = createFixture();
      fixture.store.createAttempt({
        id: `attempt-${state}`,
        runId: "run-1",
        ordinal: 1,
        generation: 0,
        startedAt: 3
      });
      fixture.store.updateRunState({
        runId: "run-1",
        state: state === "waiting" || state === "retrying" ? "running" : state,
        activeAttemptId: `attempt-${state}`,
        traceId: `state:${state}:running`
      });
      if (state !== "running") fixture.store.updateRunState({
        runId: "run-1",
        state,
        activeAttemptId: `attempt-${state}`,
        traceId: `state:${state}`
      });

      const recovery = fixture.store.recoverStartup(`recover-${state}`);
      expect(recovery.recoveredQueueItemIds).toEqual([]);
      expect(recovery.affectedRunIds).toEqual(["run-1"]);
      expect(fixture.store.getRun("run-1").descriptor).toMatchObject({
        state: "dispatch_unknown",
        error: { code: "dispatch_unknown_after_restart" }
      });
      expect(fixture.store.getAttempt(`attempt-${state}`).descriptor).toMatchObject({
        endedAt: expect.any(Number),
        error: { code: "dispatch_unknown_after_restart" }
      });
    }
  );

  it("persists inline rendering metadata on accepted inputs and user events", () => {
    const fixture = createFixture();
    fixture.store.createAttempt({
      id: "quote-attempt",
      runId: "run-1",
      ordinal: 1,
      generation: 0,
      startedAt: 2
    });
    fixture.store.runOperation({ id: "quote-operation", kind: "prompt", body: {} }, (transaction) => {
      transaction.enqueueQueueItem({
        id: "quote-queue-item",
        sessionId: "session-1",
        runId: "run-1",
        attemptId: "quote-attempt",
        operationId: "quote-operation",
        disposition: "prompt",
        body: {
          ...fixture.prompt,
          text: "> <!-- joko-selection-quote -->\n> selected",
          quotesEncoded: true,
          pastedTextRanges: [{ start: 34, end: 42, display: "Pasted text (1 line)" }]
        },
        createdAt: 3
      });
      transaction.appendEvent({
        id: "quote-user-event",
        backendId: "pi",
        targetId: "target-1",
        sessionId: "session-1",
        runId: "run-1",
        generation: 0,
        traceId: "quote:event",
        payload: {
          type: "message_complete",
          role: "user",
          blocks: [{ kind: "text", text: "> <!-- joko-selection-quote -->\n> selected" }],
          acceptedInput: {
            ...fixture.prompt,
            text: "> <!-- joko-selection-quote -->\n> selected",
            quotesEncoded: true,
            pastedTextRanges: [{ start: 34, end: 42, display: "Pasted text (1 line)" }]
          }
        }
      });
      return { accepted: true };
    });

    expect(fixture.store.getQueueItem("quote-queue-item").body.quotesEncoded).toBe(true);
    expect(fixture.store.getQueueItem("quote-queue-item").body.pastedTextRanges)
      .toEqual([{ start: 34, end: 42, display: "Pasted text (1 line)" }]);
    expect(fixture.store.listEvents({ sessionId: "session-1" }).find((event) => event.id === "quote-user-event")?.payload)
      .toMatchObject({
        type: "message_complete",
        role: "user",
        acceptedInput: {
          quotesEncoded: true,
          pastedTextRanges: [{ start: 34, end: 42, display: "Pasted text (1 line)" }]
        }
      });
  });

  it("publishes only committed events and returns a cursor-consistent snapshot", () => {
    const { store } = createFixture();
    const published: bigint[] = [];
    store.subscribe((event) => {
      published.push(event.globalCursor);
    });

    store.transaction((transaction) => {
      transaction.appendEvent({
        id: "event-committed",
        backendId: "pi",
        targetId: "target-1",
        sessionId: "session-1",
        generation: 0,
        traceId: "committed",
        payload: { type: "status", key: "credential", text: "sk-abcdefghijklmnop" }
      });
      expect(transaction.listEvents().some((event) => event.id === "event-committed")).toBe(true);
      expect(published).toEqual([]);
    });
    expect(published).toHaveLength(1);

    expect(() => store.transaction((transaction) => {
      transaction.appendEvent({
        id: "event-rolled-back",
        backendId: "pi",
        targetId: "target-1",
        sessionId: "session-1",
        generation: 0,
        traceId: "rolled-back",
        payload: { type: "status", key: "rollback" }
      });
      throw new Error("rollback");
    })).toThrow("rollback");

    const events = store.listEvents();
    expect(events.some((event) => event.id === "event-rolled-back")).toBe(false);
    expect(published).toHaveLength(1);
    const committed = events.find((event) => event.id === "event-committed");
    expect(committed?.payload).toEqual({
      type: "status",
      key: "credential",
      text: "[REDACTED]"
    });
    const snapshot = store.getSessionSnapshot("session-1");
    expect(snapshot.globalCursor).toBe(events.at(-1)?.globalCursor);
    expect(snapshot.eventSequence).toBe(events.at(-1)?.sequence);
    expect(snapshot.revision).toBeGreaterThanOrEqual(committed?.revision ?? 0n);
    expect(store.listEvents({ afterCursor: committed?.globalCursor })).toEqual([]);
  });

  it("supports bounded multi-task descending event history with cursor and time fences", () => {
    const { store } = createFixture();
    const source = store.getSession("session-1").descriptor;
    store.createSession({
      ...source,
      id: "session-history-2",
      title: "History two",
      binding: { opaqueRef: "native/history-two.jsonl", generation: 0 },
      createdAt: 2,
      updatedAt: 2
    });
    const first = store.appendEvent({
      id: "history-first",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      emittedAt: 100,
      traceId: "history:first",
      payload: { type: "status", key: "first" }
    });
    const second = store.appendEvent({
      id: "history-second",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-history-2",
      generation: 0,
      emittedAt: 200,
      traceId: "history:second",
      payload: { type: "status", key: "second" }
    });
    const third = store.appendEvent({
      id: "history-third",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      emittedAt: 300,
      traceId: "history:third",
      payload: { type: "status", key: "third" }
    });

    expect(store.listEvents({
      sessionIds: ["session-1", "session-history-2"],
      targetId: "target-1",
      emittedFrom: 150,
      emittedBefore: 301,
      order: "desc"
    }).map((event) => event.id)).toEqual([third.id, second.id]);
    expect(store.listEvents({
      sessionIds: ["session-1", "session-history-2"],
      beforeCursor: third.globalCursor,
      order: "desc",
      limit: 1
    }).map((event) => event.id)).toEqual([second.id]);
    expect(store.listEvents({
      sessionIds: ["session-1", "session-history-2"],
      afterCursor: first.globalCursor,
      limit: 1
    }).map((event) => event.id)).toEqual([second.id]);
    expect(store.listEvents({ sessionIds: [] })).toEqual([]);
    expect(() => store.listEvents({
      sessionId: "session-1",
      sessionIds: ["session-history-2"]
    })).toThrow("cannot combine one Session ID with a Session ID list");
    expect(() => store.listEvents({
      afterCursor: first.globalCursor,
      beforeCursor: third.globalCursor
    })).toThrow("cannot page after and before a cursor at the same time");
  });

  it("projects latest visible user activity without counting service-owned continuations", () => {
    const { store } = createFixture();
    expect(store.findLatestVisibleUserMessageAt("session-1")).toBeUndefined();

    store.appendEvent({
      id: "assistant-before-user-activity",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      emittedAt: 100,
      traceId: "user-activity:assistant",
      payload: {
        type: "message_complete",
        role: "assistant",
        blocks: [{ kind: "text", text: "Ready" }]
      }
    });
    store.appendEvent({
      id: "user-activity",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      emittedAt: 200,
      traceId: "user-activity:user",
      payload: {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "Ship it" }]
      }
    });
    store.appendEvent({
      id: "automatic-continuation-after-user-activity",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      emittedAt: 300,
      traceId: "user-activity:continuation",
      payload: {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "Continue" }],
        automaticContinuation: { recoveryId: "user-activity-recovery" }
      }
    });
    store.appendEvent({
      id: "objective-continuation-after-user-activity",
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      emittedAt: 400,
      traceId: "user-activity:objective-continuation",
      payload: {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "Continue the objective" }],
        objectiveContinuation: { ownerGeneration: 1, turn: 1 }
      }
    });

    expect(store.findLatestVisibleUserMessageAt("session-1")).toBe(200);
    expect(store.findLatestVisibleUserMessage("session-1")).toEqual({ id: "user-activity", emittedAt: 200 });
  });

  it("uses optimistic revisions and active-state checks to fence revoke races", () => {
    const store = createStore();
    const connection = store.createConnection({
      id: "connection-1",
      name: "Desktop",
      authKeyDigest: "digest-value"
    });
    const revoked = store.revokeConnection(connection.id, connection.revision);
    expect(revoked.state).toBe("revoked");
    expect(() => store.revokeConnection(connection.id, connection.revision)).toThrow(RevisionConflictError);
    expect(() => store.runAuthorizedOperation(
      "connection-1",
      "digest-value",
      { id: "operation-after-revoke", kind: "mutation", body: { value: 1 } },
      () => "forbidden"
    )).toThrow(AuthorizationError);
  });

  it("persists one device with multiple independently revocable connections", () => {
    const store = createStore();
    const first = store.createConnection({
      id: "connection-device-a",
      deviceId: "device-shared",
      device: {
        defaultName: "Shared desktop",
        kind: "desktop",
        platform: "windows",
        appVersion: "1.2.3"
      },
      name: "Desktop primary",
      authKeyDigest: "digest-device-a"
    });
    const second = store.createConnection({
      id: "connection-device-b",
      deviceId: "device-shared",
      name: "Desktop secondary",
      authKeyDigest: "digest-device-b"
    });

    expect(first.deviceId).toBe("device-shared");
    expect(second.deviceId).toBe("device-shared");
    expect(store.getDevice("device-shared")).toMatchObject({
      name: "Shared desktop",
      kind: "desktop",
      state: "active"
    });
    expect(store.listDeviceConnections("device-shared").map((item) => item.id)).toEqual([
      "connection-device-a",
      "connection-device-b"
    ]);

    store.revokeConnection(first.id);
    expect(() => store.authorizeConnection(first.id, first.authKeyDigest)).toThrow(AuthorizationError);
    expect(store.authorizeConnection(second.id, second.authKeyDigest).id).toBe(second.id);

    const result = store.revokeDevice("device-shared");
    expect(result.device.state).toBe("revoked");
    expect(result.connections.map((item) => item.state)).toEqual(["revoked", "revoked"]);
    expect(() => store.authorizeConnection(second.id, second.authKeyDigest)).toThrow(AuthorizationError);
  });

  it("persists native mobile pairing identity and revokes its credential", () => {
    const store = createStore();
    const connection = store.createConnection({
      id: "mobile-connection", deviceId: "mobile-device", name: "Joko phone",
      device: { defaultName: "Joko phone", kind: "mobile", platform: "android", appVersion: "0.1.0" },
      authKeyDigest: "mobile-digest"
    });
    expect(store.getDevice(connection.deviceId)).toMatchObject({ kind: "mobile", platform: "android", state: "active" });
    expect(store.authorizeConnection(connection.id, connection.authKeyDigest).deviceId).toBe("mobile-device");
    store.revokeDevice(connection.deviceId);
    expect(() => store.authorizeConnection(connection.id, connection.authKeyDigest)).toThrow(AuthorizationError);
  });

  it("persists fenced bidirectional device-control consent independently of pairing", () => {
    const store = createStore();
    store.createConnection({
      id: "connection-controller",
      deviceId: "device-controller",
      device: { defaultName: "Desk controller", kind: "desktop" },
      name: "Controller",
      authKeyDigest: "controller-digest"
    });
    store.createConnection({
      id: "connection-target",
      deviceId: "device-target",
      device: { defaultName: "Workstation", kind: "desktop" },
      name: "Target",
      authKeyDigest: "target-digest"
    });

    const target = store.getDevice("device-target");
    expect(target.remoteControlEnabled).toBe(false);
    const enabled = store.setDeviceRemoteControlEnabled(target.id, true, target.revision);
    expect(enabled.remoteControlEnabled).toBe(true);
    expect(() => store.setDeviceRemoteControlEnabled(target.id, false, target.revision))
      .toThrow(RevisionConflictError);

    const defaultRelation = store.getDeviceControlRelation("device-controller", "device-target");
    expect(defaultRelation).toMatchObject({ outboundEnabled: true, inboundAllowed: true, revision: 0n });
    const outboundDisabled = store.setDeviceControlRelation({
      controllerDeviceId: "device-controller",
      targetDeviceId: "device-target",
      outboundEnabled: false,
      expectedRevision: 0n,
      updatedAt: 123
    });
    expect(outboundDisabled).toMatchObject({ outboundEnabled: false, inboundAllowed: true, updatedAt: 123 });
    const inboundDenied = store.setDeviceControlRelation({
      controllerDeviceId: "device-controller",
      targetDeviceId: "device-target",
      inboundAllowed: false,
      expectedRevision: outboundDisabled.revision,
      updatedAt: 456
    });
    expect(inboundDenied).toMatchObject({ outboundEnabled: false, inboundAllowed: false, updatedAt: 456 });
    expect(store.listDeviceControlRelations("device-target")).toEqual([inboundDenied]);
    expect(() => store.setDeviceControlRelation({
      controllerDeviceId: "device-controller",
      targetDeviceId: "device-target",
      outboundEnabled: true,
      expectedRevision: outboundDisabled.revision
    })).toThrow(RevisionConflictError);

    const renamed = store.renameDevice("device-target", "Renamed workstation", enabled.revision);
    expect(renamed.name).toBe("Renamed workstation");
  });

  it("distinguishes a target's explicit controller grant from pairing, outbound selection and other devices", () => {
    const store = createStore();
    const pair = (id: string) => store.createConnection({ id: "connection-" + id, deviceId: id, name: id,
      device: { defaultName: id, kind: "desktop" }, authKeyDigest: "digest-" + id });
    const peer = pair("peer"), owner = pair("owner"), other = pair("other");
    const granted = () => store.hasExplicitDeviceControllerGrant(peer.deviceId, owner.deviceId);
    const decide = (id: string, actor: typeof owner, allowed: boolean) => {
      const kind = "setDeviceControllerAllowed", controllerDeviceId = peer.deviceId;
      store.runAuthorizedOperation(actor.id, actor.authKeyDigest, { id, kind,
        body: { payload: { case: kind, value: { controllerDeviceId, allowed } } } }, () => {
          store.setDeviceControlRelation({ controllerDeviceId, targetDeviceId: actor.deviceId, inboundAllowed: allowed });
          return { accepted: true };
        });
    };
    expect(granted()).toBe(false);
    store.setDeviceRemoteControlEnabled(owner.deviceId, true);
    store.setDeviceControlRelation({ controllerDeviceId: peer.deviceId, targetDeviceId: owner.deviceId, outboundEnabled: true });
    expect(store.getDeviceControlRelation(peer.deviceId, owner.deviceId).revision).toBeGreaterThan(0n);
    expect(granted()).toBe(false);
    decide("allow-other", other, true);
    expect(granted()).toBe(false);
    decide("allow-here", owner, true);
    expect(granted()).toBe(true);
    expect(store.hasExplicitDeviceControllerGrant(owner.deviceId, peer.deviceId)).toBe(false);
    decide("deny-here", owner, false);
    expect(granted()).toBe(false);
    decide("grant-again", owner, true);
    expect(granted()).toBe(true);
  });

  it("tracks authorized activity without advancing mutation authority", () => {
    const store = createStore();
    const connection = store.createConnection({
      id: "connection-no-touch",
      name: "No touch",
      authKeyDigest: "correct-digest"
    });
    const device = store.getDevice(connection.deviceId);
    const storeRevision = store.getSnapshot().revision;

    expect(() => store.authorizeConnection(connection.id, "wrong-digest", { touch: true, seenAt: 123 }))
      .toThrow(AuthorizationError);
    expect(store.getConnection(connection.id).lastSeenAt).toBeUndefined();
    expect(store.getDevice(connection.deviceId).lastSeenAt).toBeUndefined();

    const touched = store.authorizeConnection(connection.id, connection.authKeyDigest, { touch: true, seenAt: 456 });
    expect(touched.lastSeenAt).toBe(456);
    expect(store.getDevice(connection.deviceId).lastSeenAt).toBe(456);
    expect(touched.revision).toBe(connection.revision);
    expect(store.getDevice(connection.deviceId).revision).toBe(device.revision);
    expect(store.getSnapshot().revision).toBe(storeRevision);

    const directlyTouched = store.touchConnection(connection.id, 789);
    expect(directlyTouched.lastSeenAt).toBe(789);
    expect(directlyTouched.revision).toBe(connection.revision);
    expect(store.getDevice(connection.deviceId)).toMatchObject({
      lastSeenAt: 789,
      revision: device.revision
    });
    expect(store.getSnapshot().revision).toBe(storeRevision);

    store.authorizeConnection(connection.id, connection.authKeyDigest);
    expect(store.getConnection(connection.id).revision).toBe(connection.revision);
  });

  it("consumes pairing codes once and binds the resulting connection atomically", () => {
    const store = createStore();
    store.createPairing({
      id: "pairing-1",
      codeDigest: "pairing-code-digest",
      label: "Desktop",
      expiresAt: Date.now() + 60_000
    });
    const connection = store.consumePairing({
      pairingId: "pairing-1",
      codeDigest: "pairing-code-digest",
      connectionId: "connection-1",
      connectionName: "Desktop",
      authKeyDigest: "connection-key-digest"
    });

    expect(connection.state).toBe("active");
    expect(store.getPairing("pairing-1").consumedConnectionId).toBe("connection-1");
    expect(() => store.consumePairing({
      pairingId: "pairing-1",
      codeDigest: "pairing-code-digest",
      connectionId: "connection-2",
      connectionName: "Other",
      authKeyDigest: "other-key-digest"
    })).toThrow("already consumed");
  });

  it("prunes expired challenges and consumed pairings beyond their audit-retention cutoff", () => {
    const store = createStore();
    for (const [id, createdAt, expiresAt] of [
      ["consumed-old", 1, 200],
      ["consumed-recent", 2, 200],
      ["expired-unused", 3, 80],
      ["active-unused", 4, 120]
    ] as const) {
      store.createPairing({ id, codeDigest: `digest-${id}`, createdAt, expiresAt });
    }
    store.consumePairing({
      pairingId: "consumed-old",
      codeDigest: "digest-consumed-old",
      connectionId: "connection-consumed-old",
      connectionName: "Old",
      authKeyDigest: "auth-consumed-old",
      consumedAt: 40
    });
    store.consumePairing({
      pairingId: "consumed-recent",
      codeDigest: "digest-consumed-recent",
      connectionId: "connection-consumed-recent",
      connectionName: "Recent",
      authKeyDigest: "auth-consumed-recent",
      consumedAt: 50
    });

    expect(store.prunePairings({ expiredBefore: 100, consumedBefore: 45 })).toBe(2);
    expect(store.listPairings().map((pairing) => pairing.id).sort()).toEqual([
      "active-unused",
      "consumed-recent"
    ]);
    expect(store.prunePairings({ expiredBefore: 100, consumedBefore: 45 })).toBe(0);
    expect(() => store.prunePairings({ expiredBefore: 100, consumedBefore: Number.NaN })).toThrow(RangeError);
  });

  it("retains recently cancelled challenges until their durable issuance rate window ends", () => {
    const store = createStore();
    store.createPairing({ id: "cancelled-recent", codeDigest: "digest-recent", createdAt: 95, expiresAt: 200 });
    store.cancelPairing("cancelled-recent", 96);
    expect(store.prunePairings({ expiredBefore: 100, expiredCreatedBefore: 90, consumedBefore: 90 })).toBe(0);
    expect(store.getPairing("cancelled-recent").expiresAt).toBe(96);
    expect(store.prunePairings({ expiredBefore: 110, expiredCreatedBefore: 100, consumedBefore: 100 })).toBe(1);
  });

  it("records a redacted failure tombstone for deterministic operation retries", () => {
    const store = createStore();
    expect(() => store.runOperation(
      { id: "operation-failed", kind: "test", body: { value: 1 } },
      () => {
        throw new Error("provider rejected sk-abcdefghijklmnop");
      }
    )).toThrow("provider rejected");

    expect(store.getOperation("operation-failed").error).toMatchObject({
      name: "Error",
      message: "provider rejected [REDACTED]"
    });
    expect(() => store.runOperation(
      { id: "operation-failed", kind: "test", body: { value: 1 } },
      () => "not-called"
    )).toThrow(OperationPreviouslyFailedError);
  });

  it("round-trips the guest memory approval label and rejects widened or reusable permissions", () => {
    const { store, replaceStore } = createFixture();
    const guestMemory = { displayName: "Reader", scopes: ["user", "project"] } as const;
    const payload = { kind: "permission", id: "shared-memory-permission-read", title: "Allow this guest request?",
      toolName: "joko_memory/memory_read", risk: "medium", summary: "Read a note",
      choices: ["allow_once", "deny_once"], guestMemory } as const;
    const request = { sessionId: "session-1", generation: 0, traceId: "guest-read", payload };
    const before = store.health().revision;
    for (const change of [
      { toolName: "another/memory_read" }, { id: "regular-permission" }, { choices: ["allow_session", "deny_once"] },
      { guestMemory: { ...guestMemory, body: "A private note" } }, { guestMemory: { ...guestMemory, displayName: " " } },
      ...[[], ["project", "project"], ["other"]].map(scopes => ({ guestMemory: { ...guestMemory, scopes } }))
    ]) {
      expect(() => store.openInteraction({ ...request, payload: { ...payload, ...change } as never })).toThrow(/current-v1 durable/u);
    }
    expect(store.health().revision).toBe(before);
    expect(store.countInteractions()).toBe(0);
    expect(store.openInteraction(request).payload).toEqual(payload);
    expect(store.getInteraction(payload.id).payload).toEqual(payload);
    const decision = { kind: "selected", value: "allow_once" } as const;
    store.resolveInteraction(payload.id, 0, decision, "owner-approval");
    expect(store.getInteraction(payload.id).decision).toEqual(decision);
    const pending = { ...payload, id: "shared-memory-permission-write", toolName: "joko_memory/memory_write" };
    store.openInteraction({ ...request, payload: pending, traceId: "guest-write" });
    const file = store.filePath;
    store.close();
    const recovered = new OperationalStore(file);
    replaceStore(recovered);
    expect(recovered.getInteraction(pending.id)).toMatchObject({ status: "open", payload: pending });
    expect(recovered.recoverStartup("memory-approval-restart").dismissedInteractionIds).toEqual([pending.id]);
    expect(recovered.getInteraction(payload.id)).toMatchObject({ status: "resolved", payload, decision });
    const dismissed = recovered.getInteraction(pending.id);
    expect(dismissed).toMatchObject({ status: "dismissed", payload: pending });
    const events = recovered.listEvents({ sessionId: request.sessionId });
    expect(recovered.resolveInteraction(pending.id, 0, decision, "late-approval")).toEqual(dismissed);
    expect(recovered.getInteraction(pending.id)).toEqual(dismissed);
    expect(recovered.listEvents({ sessionId: request.sessionId })).toEqual(events);
    expect(recovered.recoverStartup("memory-approval-replay").dismissedInteractionIds).toEqual([]);
    expect(recovered.getInteraction(pending.id).decision).toBeUndefined();
  });

  it("fails closed on old Interaction JSON and round-trips the exact typed current decision", () => {
    const fixture = createFixture();
    const beforeOldRequest = fixture.store.health().revision;
    expect(() => fixture.store.openInteraction({
      sessionId: "session-1",
      generation: 0,
      traceId: "interaction-old-request",
      payload: {
        id: "interaction-old-request",
        kind: "question",
        title: "Choose",
        prompt: "Continue?",
        fields: [{
          id: "answer",
          label: "Choose",
          required: true,
          kind: "single",
          choices: [{ id: "yes", label: "Yes" }]
        }]
      } as never
    })).toThrow(/current-v1 durable shape/u);
    expect(fixture.store.health().revision).toBe(beforeOldRequest);
    expect(fixture.store.countInteractions()).toBe(0);

    const payload = {
      id: "interaction-current-question",
      kind: "question" as const,
      title: "Choose",
      prompt: "Continue?",
      fields: [{
        id: "answer",
        label: "Choose",
        required: true,
        kind: "single" as const,
        choices: [{ id: "yes", label: "Yes" }],
        allowOther: true
      }]
    };
    expect(fixture.store.openInteraction({
      sessionId: "session-1",
      generation: 0,
      traceId: "interaction-current-open",
      payload
    }).payload).toEqual(payload);

    const beforeOldDecision = fixture.store.health().revision;
    expect(() => fixture.store.resolveInteraction(
      payload.id,
      0,
      "yes" as never,
      "interaction-old-decision"
    )).toThrow(/current-v1 durable/u);
    expect(fixture.store.health().revision).toBe(beforeOldDecision);
    expect(fixture.store.getInteraction(payload.id).status).toBe("open");

    const decision = {
      kind: "question" as const,
      answers: {
        answer: {
          kind: "single" as const,
          selection: { kind: "other" as const, text: "yes" }
        }
      }
    };
    expect(fixture.store.resolveInteraction(
      payload.id,
      0,
      decision,
      "interaction-current-decision"
    )).toMatchObject({ status: "resolved", payload, decision });

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const database = new DatabaseSync(filePath);
    database.prepare("UPDATE interactions SET decision_json = ? WHERE id = ?")
      .run(JSON.stringify("yes"), payload.id);
    const openingRow = database.prepare(`
      SELECT id, payload_json FROM events
      WHERE json_extract(payload_json, '$.payload.type') = 'interaction_opened'
        AND json_extract(payload_json, '$.payload.interaction.id') = ?
    `).get(payload.id) as { readonly id: string; readonly payload_json: string };
    const oldOpeningEvent = JSON.parse(openingRow.payload_json) as {
      payload: { interaction: { fields: Array<Record<string, unknown>> } };
    };
    delete oldOpeningEvent.payload.interaction.fields[0]?.["allowOther"];
    database.prepare("UPDATE events SET payload_json = ? WHERE id = ?")
      .run(JSON.stringify(oldOpeningEvent), openingRow.id);
    database.close();

    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(() => reopened.getInteraction(payload.id)).toThrow(/current-v1 durable/u);
    expect(() => reopened.listEvents({ sessionId: "session-1" })).toThrow(/current-v1 durable shape/u);
  });

  it("persists interactions, schedules, leases, artifacts, settings, and diagnostics", () => {
    const { store, prompt } = createFixture();
    const now = Date.now();
    store.openInteraction({
      sessionId: "session-1",
      runId: "run-1",
      generation: 0,
      traceId: "interaction-open",
      payload: {
        id: "interaction-1",
        kind: "question",
        title: "Choose",
        prompt: "Continue?",
        fields: [{
          id: "answer",
          label: "Choose",
          required: true,
          kind: "single",
          choices: [
            { id: "yes", label: "yes" },
            { id: "no", label: "no" }
          ],
          allowOther: false
        }]
      }
    });
    expect(store.resolveInteraction(
      "interaction-1", 0, yesQuestionDecision(), "interaction-resolve"
    ).status).toBe("resolved");

    const schedule = store.upsertSchedule({
      id: "schedule-1",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "bound",
      sessionId: "session-1",
      name: "Daily",
      kind: "cron",
      expression: "0 9 * * *",
      timezone: "Asia/Shanghai",
      enabled: true,
      prompt,
      executionSnapshot: { permissionMode: "ask" },
      overlapPolicy: "queue",
      misfirePolicy: "run_once",
      nextRunAt: now,
      expectedRevision: 0n
    });
    expect(schedule).toMatchObject({
      overlapPolicy: "queue",
      misfirePolicy: "run_once"
    });
    expect(store.listDueSchedules(now)).toHaveLength(1);
    expect(store.recordScheduleRun(schedule.id, "run-1", "started")).toMatchObject({
      status: "started",
      sessionId: "session-1"
    });

    const firstLease = store.acquireToolLease({
      id: "lease-1",
      toolId: "browser",
      sessionId: "session-1",
      runId: "run-1",
      generation: 0,
      expiresAt: now + 60_000
    });
    const secondLease = store.acquireToolLease({
      id: "lease-2",
      toolId: "browser",
      sessionId: "session-1",
      runId: "run-1",
      generation: 0,
      expiresAt: now + 60_000
    });
    expect(secondLease.fencingToken).toBe(firstLease.fencingToken + 1n);
    expect(store.getToolLease("lease-1").state).toBe("revoked");
    expect(store.assertToolLease("lease-2", secondLease.fencingToken).id).toBe("lease-2");

    const artifact = store.putArtifact({
      id: "artifact-1",
      sha256: "a".repeat(64),
      byteLength: 12,
      mimeType: "text/plain",
      storageKey: "sha256/aa/" + "a".repeat(64),
      sessionId: "session-1",
      runId: "run-1",
      metadata: { authorization: "Bearer abcdefghijklmnop" },
      purpose: "output",
      traceId: "artifact"
    });
    expect(artifact.metadata).toEqual({ authorization: "[REDACTED]" });

    expect(store.setSetting("session", "session-1", "provider", {
      apiKey: "sk-abcdefghijklmnop",
      model: "test"
    }).value).toEqual({ apiKey: "[REDACTED]", model: "test" });
    expect(store.appendDiagnostic({
      severity: "error",
      component: "adapter-pi",
      code: "provider_error",
      message: "Bearer abcdefghijklmnop failed",
      details: { password: "do-not-store" }
    })).toMatchObject({
      message: "Bearer [REDACTED] failed",
      details: { password: "[REDACTED]" }
    });
  });

  it("joins a persisted pre-session schedule occurrence to the eventual product Run", () => {
    const { store, prompt } = createFixture();
    const firedAt = 10_000;
    const schedule = store.upsertSchedule({
      id: "schedule-pre-session-join",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "fresh",
      name: "Pre-session join",
      kind: "manual",
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: { permissionMode: "ask" },
      overlapPolicy: "queue",
      misfirePolicy: "run_once",
      now: firedAt
    });
    const beforeAdmission = store.recordScheduleOccurrence({
      scheduleId: schedule.id,
      runId: "run-schedule-join",
      firedAt,
      status: "preflight_passed",
      detail: { preRunHook: { status: "passed", decision: "run" } }
    });
    expect(beforeAdmission).toMatchObject({
      runId: "run-schedule-join",
      status: "preflight_passed",
      detail: { preRunHook: { status: "passed", decision: "run" } }
    });
    expect(beforeAdmission).not.toHaveProperty("sessionId");

    store.createRun({
      id: "run-schedule-join",
      sessionId: "session-1",
      source: "schedule",
      state: "queued",
      createdAt: firedAt
    });
    const admitted = store.recordScheduleRun(
      schedule.id,
      "run-schedule-join",
      "queued",
      undefined,
      firedAt
    );
    expect(admitted.id).toBe(beforeAdmission.id);
    expect(admitted).toMatchObject({
      sessionId: "session-1",
      status: "queued",
      detail: { preRunHook: { status: "passed", decision: "run" } }
    });

    store.updateRunState({
      runId: "run-schedule-join",
      state: "running",
      startedAt: firedAt + 100,
      traceId: "schedule-join:running"
    });
    const scheduledSession = store.getSession("session-1").descriptor;
    store.appendEvent({
      backendId: scheduledSession.backendId,
      targetId: scheduledSession.targetId,
      sessionId: "session-1",
      runId: "run-schedule-join",
      generation: scheduledSession.binding.generation,
      emittedAt: firedAt + 400,
      traceId: "schedule-join:native-done",
      payload: { type: "done", outcome: "completed" }
    });
    expect(store.findSessionAttention("session-1")).toBeUndefined();
    store.updateRunState({
      runId: "run-schedule-join",
      state: "completed",
      endedAt: firedAt + 500,
      suppressTerminalAttention: true,
      markScheduleRunRead: true,
      traceId: "schedule-join:completed"
    });
    expect(store.listScheduleRuns(schedule.id)).toEqual([
      expect.objectContaining({
        id: beforeAdmission.id,
        sessionId: "session-1",
        status: "success",
        finishedAt: firedAt + 500,
        detail: { preRunHook: { status: "passed", decision: "run" }, readAt: firedAt + 500 },
        readAt: firedAt + 500
      })
    ]);
  });

  it("pages and reorders an accepted queue beyond the former ten-thousand-item boundary", { timeout: 20_000 }, () => {
    const fixture = createFixture();
    const filePath = fixture.store.filePath;
    fixture.store.close();
    const database = new DatabaseSync(filePath);
    try {
      database.exec("PRAGMA foreign_keys = ON;");
      database.exec(`
        WITH RECURSIVE sequence(value) AS (
          VALUES(0)
          UNION ALL SELECT value + 1 FROM sequence WHERE value < 10000
        )
        INSERT INTO operations(
          id, kind, body_hash, completion_mode, status, body_json,
          created_at, updated_at, revision
        )
        SELECT
          'bulk-operation-' || value, 'prompt', 'sha256:bulk', 'transactional', 'completed', '{}',
          1000 + value, 1000 + value, 1
        FROM sequence;

        WITH RECURSIVE sequence(value) AS (
          VALUES(0)
          UNION ALL SELECT value + 1 FROM sequence WHERE value < 10000
        )
        INSERT INTO runs(
          id, session_id, source, state, created_at, revision
        )
        SELECT 'bulk-run-' || value, 'session-1', 'user', 'queued', 1000 + value, 1
        FROM sequence;

        WITH RECURSIVE sequence(value) AS (
          VALUES(0)
          UNION ALL SELECT value + 1 FROM sequence WHERE value < 10000
        )
        INSERT INTO queue_items(
          id, session_id, run_id, operation_id, disposition, state,
          body_hash, body_json, position, created_at, updated_at, revision
        )
        SELECT
          'bulk-queue-' || value, 'session-1', 'bulk-run-' || value, 'bulk-operation-' || value,
          'prompt', 'accepted', 'sha256:bulk',
          '{"text":"bulk","images":[],"files":[],"mentions":[],"disposition":"prompt"}',
          value, 1000 + value, 1000 + value, 1
        FROM sequence;
      `);
    } finally {
      database.close();
    }
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);

    expect(reopened.countQueueItems({ sessionId: "session-1", states: ["accepted"] })).toBe(10_001);
    expect(reopened.listQueueItems({
      sessionId: "session-1",
      states: ["accepted"],
      limit: 2,
      offset: 9_999
    }).map((item) => item.id)).toEqual(["bulk-queue-9999", "bulk-queue-10000"]);
    expect(reopened.findQueueItemByRunId("session-1", "bulk-run-10000")?.id).toBe("bulk-queue-10000");

    reopened.reorderQueueItem({
      queueItemId: "bulk-queue-10000",
      placement: { beforeQueueItemId: "bulk-queue-0" },
      traceId: "bulk:reorder",
      at: 20_000
    });
    expect(reopened.listQueueItems({
      sessionId: "session-1",
      states: ["accepted"],
      limit: 2
    }).map((item) => [item.id, item.position])).toEqual([
      ["bulk-queue-10000", 0],
      ["bulk-queue-0", 1]
    ]);
  });

  it("finds a workspace-diff projection after the first 100000 Events", { timeout: 20_000 }, () => {
    const fixture = createFixture();
    const filePath = fixture.store.filePath;
    fixture.store.close();
    const database = new DatabaseSync(filePath);
    try {
      const counter = database.prepare(
        "SELECT last_sequence FROM session_event_counters WHERE session_id = 'session-1'"
      ).get() as { readonly last_sequence: number };
      const baseSequence = Number(counter.last_sequence);
      database.exec(`
        WITH digits(value) AS (
          VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)
        ), numbers(value) AS (
          SELECT ones.value + tens.value * 10 + hundreds.value * 100 +
            thousands.value * 1000 + ten_thousands.value * 10000 + 1
          FROM digits AS ones
          CROSS JOIN digits AS tens
          CROSS JOIN digits AS hundreds
          CROSS JOIN digits AS thousands
          CROSS JOIN digits AS ten_thousands
        )
        INSERT INTO events(
          id, revision, session_sequence, emitted_at, backend_id, target_id,
          session_id, generation, trace_id, payload_json
        )
        SELECT
          'workspace-filler-' || value,
          1,
          ${baseSequence} + value,
          1000 + value,
          'pi',
          'target-1',
          'session-1',
          0,
          'workspace-filler:' || value,
          '{"payload":{"type":"status","key":"test.workspace_filler","text":""}}'
        FROM numbers
        WHERE value <= 100000;

        INSERT INTO events(
          id, revision, session_sequence, emitted_at, backend_id, target_id,
          session_id, generation, trace_id, payload_json
        ) VALUES (
          'workspace-diff-tail', 1, ${baseSequence + 100_001}, 200000,
          'pi', 'target-1', 'session-1', 0, 'workspace-diff:tail',
          '{"payload":{"type":"workspace_diff","changeSetId":"change-tail","summary":"tail"}}'
        );

        UPDATE session_event_counters
        SET last_sequence = ${baseSequence + 100_001}
        WHERE session_id = 'session-1';
      `);
    } finally {
      database.close();
    }
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);

    expect(reopened.listEvents({ sessionId: "session-1", limit: 100_000 })
      .some((event) => event.id === "workspace-diff-tail")).toBe(false);
    expect(reopened.hasVisibleWorkspaceDiff("session-1", "change-tail")).toBe(true);
  });

  it("applies public-list filters consistently to exact counts and offset pages", () => {
    const { store } = createFixture();
    store.runOperation({
      id: "operation-filtered-page",
      kind: "filtered",
      body: { nested: { sessionId: "session-1", targetId: "target-1" } },
      createdAt: 10
    }, () => ({ accepted: true, sessionId: "session-1", targetId: "target-1" }));
    store.createRun({
      id: "run-filtered-page",
      sessionId: "session-1",
      source: "system",
      state: "completed",
      createdAt: 11,
      startedAt: 12,
      endedAt: 17
    });

    expect(store.countOperations({ sessionId: "session-1", targetId: "target-1", status: "completed" })).toBe(1);
    expect(store.listOperations({
      sessionId: "session-1",
      targetId: "target-1",
      status: "completed",
      limit: 1,
      offset: 0
    }).map((item) => item.id)).toEqual(["operation-filtered-page"]);
    expect(store.countRuns({ targetId: "target-1", states: ["completed"] })).toBe(1);
    expect(store.listRuns({ targetId: "target-1", limit: 1, offset: 1 }).map((item) => item.descriptor.id))
      .toEqual(["run-1"]);
    expect(store.sumRunActiveDuration({ sessionId: "session-1" })).toBe(5);
    expect(store.countQueueItems({ targetId: "target-1", states: ["accepted"] })).toBe(0);
    expect(store.countReviewRuns({ sourceSessionId: "session-1", state: "running" })).toBe(0);
    expect(store.listReviewRuns({ sourceSessionId: "session-1", limit: 1, offset: 1 })).toEqual([]);
    expect(store.countScheduleRuns("schedule-missing")).toBe(0);
    expect(store.listScheduleRuns("schedule-missing", 1, 1)).toEqual([]);
    expect(store.countInteractions({
      sessionId: "session-1",
      runId: "run-1",
      kinds: ["question"],
      statuses: ["dismissed"],
      excludeDismissalReason: "expired"
    })).toBe(0);
    expect(store.countArtifacts({ sessionId: "session-1", runId: "run-1", kind: "image" })).toBe(0);
    expect(store.listArtifacts({ kind: "file", limit: 1, offset: 1 })).toEqual([]);
  });

  it("preserves preflight detail and redacts terminal schedule failure detail", () => {
    const { store, prompt } = createFixture();
    const firedAt = 20_000;
    const schedule = store.upsertSchedule({
      id: "schedule-terminal-failure",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "bound",
      sessionId: "session-1",
      name: "Terminal failure",
      kind: "manual",
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: { permissionMode: "ask" },
      overlapPolicy: "queue",
      misfirePolicy: "run_once",
      now: firedAt
    });
    store.recordScheduleOccurrence({
      scheduleId: schedule.id,
      runId: "run-schedule-failure",
      firedAt,
      status: "preflight_passed",
      detail: { preRunHook: { status: "passed", decision: "run" } }
    });
    store.createRun({
      id: "run-schedule-failure",
      sessionId: "session-1",
      source: "schedule",
      state: "queued",
      createdAt: firedAt
    });
    store.recordScheduleRun(schedule.id, "run-schedule-failure", "queued", undefined, firedAt);

    store.updateRunState({
      runId: "run-schedule-failure",
      state: "failed",
      endedAt: firedAt + 250,
      error: publicTestError("provider_error", "provider rejected sk-abcdefghijklmnop"),
      traceId: "schedule-failure:failed"
    });
    expect(store.listScheduleRuns(schedule.id)[0]).toMatchObject({
      status: "failed",
      finishedAt: firedAt + 250,
      detail: {
        preRunHook: { status: "passed", decision: "run" },
        error: {
          code: "provider_error",
          message: "provider rejected [REDACTED]"
        }
      }
    });
  });

  it("persists Schedule run read state, preserves it across detail updates, and deletes only terminal history", () => {
    const { store, prompt } = createFixture();
    const schedule = store.upsertSchedule({
      id: "schedule-history-actions",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "fresh",
      name: "History actions",
      kind: "manual",
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: { permissionMode: "ask" },
      overlapPolicy: "queue",
      misfirePolicy: "run_once",
      now: 30_000
    });
    const failed = store.recordScheduleOccurrence({
      scheduleId: schedule.id,
      runId: "run-history-failed",
      firedAt: 30_000,
      finishedAt: 30_500,
      status: "failed",
      detail: { reason: "blocked" }
    });
    expect(failed.readAt).toBeUndefined();

    const read = store.markScheduleRunRead(schedule.id, failed.id, 31_000);
    expect(read).toMatchObject({ readAt: 31_000, detail: { reason: "blocked", readAt: 31_000 } });
    expect(read.failureDismissedAt).toBeUndefined();
    expect(store.markScheduleRunRead(schedule.id, failed.id, 32_000)).toEqual(read);
    expect(() => store.markScheduleRunRead("different", failed.id, 32_000, "explicit")).toThrow();
    const before = store.health().globalCursor;
    const dismissed = store.markScheduleRunRead(schedule.id, failed.id, 32_001, "explicit");
    expect(dismissed).toMatchObject({ readAt: 31_000, failureDismissedAt: 32_001 });
    expect(store.markScheduleRunRead(schedule.id, failed.id, 32_002, "explicit")).toEqual(dismissed);
    expect(store.markScheduleRunRead(schedule.id, failed.id, 32_003)).toEqual(dismissed);
    const events = store.listEvents({ afterCursor: before });
    expect(events).toMatchObject([{ sessionId: "", backendId: "", targetId: "", revision: dismissed.revision }]);
    expect(events[0]?.payload).toEqual({ type: "schedule_history_changed" });
    expect(store.recordScheduleOccurrence({
      scheduleId: schedule.id,
      runId: failed.runId,
      firedAt: failed.firedAt,
      finishedAt: 30_500,
      status: "failed",
      detail: { reason: "updated" }
    })).toMatchObject({ readAt: 31_000, failureDismissedAt: 32_001, detail: { reason: "updated", readAt: 31_000 } });

    const skipped = store.recordScheduleOccurrence({
      scheduleId: schedule.id,
      runId: "run-history-skipped",
      firedAt: 32_000,
      finishedAt: 32_100,
      status: "skipped",
      detail: { costAttribution: "zero" }
    });
    expect(skipped.readAt).toBe(32_100);

    const running = store.recordScheduleOccurrence({
      scheduleId: schedule.id,
      runId: "run-history-running",
      firedAt: 33_000,
      status: "running"
    });
    expect(() => store.markScheduleRunRead(schedule.id, running.id, 33_100)).toThrow(/terminal/u);
    expect(() => store.deleteScheduleRun(schedule.id, running.id)).toThrow(/terminal/u);

    const aborted = store.recordScheduleOccurrence({
      scheduleId: schedule.id,
      runId: "run-history-aborted",
      firedAt: 34_000,
      finishedAt: 34_100,
      status: "aborted"
    });
    expect(store.markScheduleRunsRead(schedule.id, 35_000)).toBe(1);
    expect(store.getScheduleRun(aborted.id).readAt).toBe(35_000);
    expect(store.getScheduleRun(aborted.id).failureDismissedAt).toBeUndefined();
    expect(store.markScheduleRunsRead(schedule.id, 36_000)).toBe(0);

    const other = store.upsertSchedule({ ...schedule, id: "schedule-history-actions-other", now: 36_000 });
    const otherFailed = store.recordScheduleOccurrence({
      scheduleId: other.id,
      runId: "run-history-other-failed",
      firedAt: 36_000,
      finishedAt: 36_100,
      status: "failed"
    });
    expect(store.markAllScheduleRunsRead(37_000)).toBe(1);
    expect(store.getScheduleRun(otherFailed.id)).toMatchObject({ readAt: 37_000, failureDismissedAt: 37_000 });
    expect(store.getScheduleRun(failed.id).failureDismissedAt).toBe(32_001);

    expect(store.deleteScheduleRun(schedule.id, failed.id)).toMatchObject({ runId: failed.runId });
    expect(store.listScheduleRuns(schedule.id).map((run) => run.runId)).toEqual([
      aborted.runId,
      running.runId,
      skipped.runId
    ]);
  });

  it("retains GitHub change journals across ticks and clears only this Schedule on script or owner changes and deletion", () => {
    const { store, prompt } = createFixture();
    const spec = {
      id: "script-history", backendId: "pi", targetId: "target-1", sessionMode: "bound", sessionId: "session-1",
      name: "Check changes", kind: "interval", anchorAt: 1_234, expression: "10000", timezone: "UTC", enabled: true, prompt,
      executionSnapshot: { command: "node check.mjs", capabilities: ["github.read"] },
      overlapPolicy: "queue", misfirePolicy: "run_once", nextRunAt: 11_234
    } as const;
    const created = store.upsertSchedule(spec);
    const key = scheduleGithubJournalPrefix + "scope";
    store.setSetting("service", created.id, key, "sealed");
    store.setSetting("service", "unrelated", key, "other");
    store.setSetting("service", created.id, "unrelated", "retain");
    const tick = store.upsertSchedule({ ...spec, expectedRevision: created.revision, nextRunAt: 21_234, lastRunAt: 11_234 });
    expect(store.findSetting("service", created.id, key)?.value).toBe("sealed");
    const changed = store.upsertSchedule({ ...spec, expectedRevision: tick.revision, executionSnapshot: { command: "node changed.mjs" } });
    expect(store.findSetting("service", created.id, key)).toBeUndefined();
    store.setSetting("service", created.id, key, "updated");
    const { sessionId: _sessionId, ...unbound } = spec;
    const fresh = store.upsertSchedule({ ...unbound, sessionMode: "fresh", expectedRevision: changed.revision, executionSnapshot: changed.executionSnapshot });
    expect(store.findSetting("service", created.id, key)).toBeUndefined();
    store.setSetting("service", created.id, key, "new");
    store.deleteSchedule(fresh.id, fresh.revision);
    expect(store.findSetting("service", created.id, key)).toBeUndefined();
    expect(store.findSetting("service", "unrelated", key)?.value).toBe("other");
    expect(store.findSetting("service", created.id, "unrelated")?.value).toBe("retain");
  });

  it("persists an interval anchor across scheduler-style updates and process restart", () => {
    const fixture = createFixture();
    const anchorAt = 1_234;
    const schedule = fixture.store.upsertSchedule({
      id: "schedule-interval-anchor",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "bound",
      sessionId: "session-1",
      name: "Anchored interval",
      kind: "interval",
      expression: "10000",
      anchorAt,
      timezone: "UTC",
      enabled: true,
      prompt: fixture.prompt,
      executionSnapshot: { permissionMode: "ask" },
      overlapPolicy: "queue",
      misfirePolicy: "run_once",
      nextRunAt: 11_234,
      now: 9_000
    });

    const advanced = fixture.store.upsertSchedule({
      id: schedule.id,
      backendId: schedule.backendId,
      targetId: schedule.targetId,
      sessionMode: schedule.sessionMode,
      ...(schedule.sessionId === undefined ? {} : { sessionId: schedule.sessionId }),
      name: schedule.name,
      kind: schedule.kind,
      ...(schedule.expression === undefined ? {} : { expression: schedule.expression }),
      timezone: schedule.timezone,
      enabled: schedule.enabled,
      prompt: schedule.prompt,
      executionSnapshot: schedule.executionSnapshot,
      overlapPolicy: schedule.overlapPolicy,
      misfirePolicy: schedule.misfirePolicy,
      nextRunAt: 21_234,
      lastRunAt: 11_234,
      expectedRevision: schedule.revision,
      now: 12_000
    });
    expect(advanced).toMatchObject({ anchorAt, nextRunAt: 21_234, lastRunAt: 11_234 });

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.getSchedule(schedule.id)).toMatchObject({ anchorAt, nextRunAt: 21_234 });
  });

  it("requires only bound schedules to carry a Session binding", () => {
    const { store, prompt } = createFixture();
    expect(() => store.upsertSchedule({
      id: "schedule-unbound",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "bound",
      name: "Unbound",
      kind: "cron",
      expression: "0 9 * * *",
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: {},
      overlapPolicy: "skip",
      misfirePolicy: "skip",
      nextRunAt: 10_000
    })).toThrow(/require a Session binding/u);

    const fresh = store.upsertSchedule({
      id: "schedule-fresh",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "fresh",
      name: "Fresh",
      kind: "cron",
      expression: "0 9 * * *",
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: {},
      overlapPolicy: "skip",
      misfirePolicy: "skip",
      nextRunAt: 10_000
    });
    expect(fresh.sessionMode).toBe("fresh");
    expect(fresh.sessionId).toBeUndefined();
  });

  it("atomically binds the first generated task for a persistent schedule", () => {
    const { store, prompt } = createFixture();
    const schedule = store.upsertSchedule({
      id: "schedule-persistent",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "persistent",
      name: "Persistent",
      kind: "manual",
      timezone: "UTC",
      enabled: true,
      prompt,
      executionSnapshot: {},
      overlapPolicy: "queue",
      misfirePolicy: "run_once"
    });

    expect(store.bindPersistentScheduleSession(
      schedule.id,
      "session-1",
      schedule.revision,
      20_000
    )).toMatchObject({ sessionMode: "persistent", sessionId: "session-1", updatedAt: 20_000 });
    expect(() => store.bindPersistentScheduleSession(
      schedule.id,
      "session-1",
      schedule.revision,
      21_000
    )).toThrow(RevisionConflictError);
  });

  it("adopts audio and artwork atomically, preserving shared cover retention and immutable metadata", () => {
    const fixture = createFixture();
    let { store } = fixture;
    const stage = (id: string, mimeType: string) => store.putArtifact({ id, sha256: "a".repeat(64), byteLength: 12, mimeType, fileName: "track", storageKey: "storage", metadata: { expiresAt: 9_000_000_000_000 } }).blob;
    const cover = stage("cover", "image/png");
    const first = stage("first", "audio/wav");
    const second = stage("second", "audio/wav");
    const metadata = { kind: "music" as const, title: "Morning", description: "Strings", artwork: { blob: cover, width: 2, height: 2, alt: "Cover" } };
    expect(() => store.transaction(() => {
      store.adoptSessionArtifact({ blob: cover, sessionId: "session-1" });
      store.adoptSessionArtifact({ blob: first, sessionId: "session-1", audioMetadata: metadata });
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(store.getArtifact(cover.id).sessionId).toBeUndefined();
    expect(store.getArtifact(first.id).metadata).toEqual({ expiresAt: 9_000_000_000_000 });
    store.transaction(() => {
      store.adoptSessionArtifact({ blob: cover, sessionId: "session-1" });
      store.adoptSessionArtifact({ blob: first, sessionId: "session-1", audioMetadata: metadata });
      store.adoptSessionArtifact({ blob: second, sessionId: "session-1", audioMetadata: { ...metadata, title: "Evening" } });
    });
    expect(store.getArtifact(first.id).revision).toBe(store.getArtifact(cover.id).revision);
    const filePath = store.filePath;
    store.close();
    store = new OperationalStore(filePath);
    fixture.replaceStore(store);
    expect(store.getArtifact(first.id).metadata).toEqual({ audio: metadata });
    expect(store.getArtifact(second.id).metadata).toEqual({ audio: { ...metadata, title: "Evening" } });
    expect(() => store.transaction(() => store.adoptSessionArtifact({ blob: first, sessionId: "session-1", audioMetadata: { ...metadata, title: "Overwrite" } }))).toThrow(/different ownership or metadata/u);
    expect(() => store.deleteArtifact(cover.id)).toThrow(/audio artwork/u);
    expect(store.expireArtifacts(9_000_000_000_001)).toEqual([]);
    store.deleteArtifact(first.id);
    expect(() => store.deleteArtifact(cover.id)).toThrow(/audio artwork/u);
    store.deleteArtifact(second.id);
    expect(store.deleteArtifact(cover.id).deletedAt).toBeDefined();
  });

  it("allows independent artifact records to share one content-addressed storage key", () => {
    const store = createStore();
    const storageKey = "sha256/aa/" + "a".repeat(64);
    store.putArtifact({
      id: "artifact-shared-one",
      sha256: "a".repeat(64),
      byteLength: 12,
      mimeType: "text/plain",
      fileName: "one.txt",
      storageKey,
      metadata: { expiresAt: 10 }
    });
    store.putArtifact({
      id: "artifact-shared-two",
      sha256: "a".repeat(64),
      byteLength: 12,
      mimeType: "text/plain",
      fileName: "two.txt",
      storageKey,
      metadata: { owner: "permanent" }
    });

    expect(store.listArtifacts().filter((artifact) => artifact.storageKey === storageKey)).toHaveLength(2);
    store.deleteArtifact("artifact-shared-one", 20);
    expect(store.listArtifacts().filter((artifact) => artifact.storageKey === storageKey).map((artifact) => artifact.blob.id))
      .toEqual(["artifact-shared-two"]);
  });

  it("reuses only live plain outputs with the same Session and complete storage identity", () => {
    const { store } = createFixture();
    store.createSession({
      ...store.getSession("session-1").descriptor,
      id: "session-other",
      binding: { opaqueRef: "native/other.jsonl", generation: 0 }
    });
    const identity = {
      sha256: "a".repeat(64), byteLength: 12, storageKey: "sha256/aa/" + "a".repeat(64),
      mimeType: "audio/wav", fileName: "output.wav"
    };
    const stage = (id: string, details: { storageKey?: string; mimeType?: string; fileName?: string } = {}) =>
      store.putArtifact({ ...identity, ...details, id, metadata: { expiresAt: 9_000_000_000_000 } }).blob;
    const own = (id: string, sessionId: string, details: { storageKey?: string; mimeType?: string; fileName?: string } = {}) => {
      const blob = stage(id, details);
      return store.transaction(() => store.adoptSessionArtifact({ blob, sessionId }));
    };
    const find = () => store.findSessionArtifactByStorage("session-1", identity.storageKey, identity.mimeType, identity.fileName);

    store.putArtifact({ ...identity, id: "unowned-permanent" });
    stage("unadopted-staging");
    const other = own("other-session-output", "session-other");
    const audio = stage("audio-with-metadata");
    store.transaction(() => store.adoptSessionArtifact({
      blob: audio, sessionId: "session-1", audioMetadata: { kind: "music", title: "Morning", description: "Strings" }
    }));
    own("other-storage", "session-1", { storageKey: "sha256/bb/" + "b".repeat(64) });
    own("other-mime", "session-1", { mimeType: "application/octet-stream" });
    own("other-name", "session-1", { fileName: "other.wav" });
    expect(find()).toBeUndefined();
    expect(store.findSessionArtifactByStorage("session-other", identity.storageKey, identity.mimeType, identity.fileName)).toEqual(other);

    const committed = own("plain-session-output", "session-1");
    expect(find()).toEqual(committed);
    expect(store.findSessionArtifactByStorage("session-1", identity.storageKey, identity.mimeType, undefined)).toBeUndefined();
    store.deleteArtifact(committed.blob.id);
    expect(find()).toBeUndefined();
  });

  it("persists exact cross-task Artifact fences and revokes them on source, object, Target, and clear drift", () => {
    const fixture = createFixture();
    let { store } = fixture;
    const sourceId = "session-artifact-source";
    store.createSession({
      ...store.getSession("session-1").descriptor,
      id: sourceId,
      title: "Artifact source",
      binding: { opaqueRef: "native/artifact-source.jsonl", generation: 0 }
    });
    const put = (id: string) => store.putArtifact({
      id,
      sha256: id === "artifact-cross-task" ? "b".repeat(64) : "c".repeat(64),
      byteLength: 12,
      mimeType: "text/plain",
      fileName: `${id}.txt`,
      storageKey: `sha256/${id}`,
      sessionId: sourceId,
      metadata: {}
    });
    const artifact = put("artifact-cross-task");
    const snapshot = store.captureArtifactReferenceSnapshot(
      "session-1",
      sourceId,
      artifact.blob.id,
      2
    );

    expect(snapshot).toMatchObject({
      mentionIndex: 2,
      sourceSessionId: sourceId,
      targetSessionId: "session-1",
      artifactId: artifact.blob.id,
      artifactRevision: artifact.revision.toString(10),
      sourceAuthorityFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      targetAuthorityFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      artifactFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u)
    });
    expect(JSON.stringify(snapshot)).not.toContain("native/artifact-source.jsonl");
    expect(JSON.stringify(snapshot)).not.toContain(artifact.storageKey);
    expect(JSON.stringify(snapshot)).not.toContain(artifact.blob.fileName!);
    expect(store.assertArtifactReferenceSnapshot(snapshot)).toEqual(artifact);
    expect(store.listArtifacts({ referenceCatalog: true }).map((entry) => entry.blob.id))
      .toEqual([artifact.blob.id]);
    expect(store.countArtifacts({ referenceCatalog: true })).toBe(1);

    const filePath = store.filePath;
    store.close();
    store = new OperationalStore(filePath);
    fixture.replaceStore(store);
    expect(store.assertArtifactReferenceSnapshot(snapshot)).toEqual(artifact);

    const source = store.getSession(sourceId);
    store.updateSession(sourceId, {
      binding: {
        ...source.descriptor.binding,
        opaqueRef: "native/artifact-source-rebound.jsonl",
        generation: source.descriptor.binding.generation + 1
      }
    }, source.revision);
    expect(() => store.assertArtifactReferenceSnapshot(snapshot)).toThrow(/authority changed/u);

    const reboundSnapshot = store.captureArtifactReferenceSnapshot("session-1", sourceId, artifact.blob.id, 0);
    store.deleteArtifact(artifact.blob.id);
    expect(() => store.assertArtifactReferenceSnapshot(reboundSnapshot)).toThrow(/unavailable/u);

    const replacement = put("artifact-target-fence");
    const targetSnapshot = store.captureArtifactReferenceSnapshot("session-1", sourceId, replacement.blob.id, 0);
    const target = store.getTarget("target-1").descriptor;
    store.upsertTarget({ ...target, displayName: "Changed workspace" });
    expect(() => store.assertArtifactReferenceSnapshot(targetSnapshot)).toThrow(/authority changed/u);

    const clearSnapshot = store.captureArtifactReferenceSnapshot("session-1", sourceId, replacement.blob.id, 0);
    const beforeReset = store.getSession(sourceId).descriptor;
    store.runOperation(
      { id: "operation:clear-artifact-source", kind: "reset", body: { sessionId: sourceId } },
      (transaction) => transaction.commitSessionReset({
        sessionId: sourceId,
        sourceBinding: beforeReset.binding,
        binding: {
          ...beforeReset.binding,
          opaqueRef: "native/artifact-source-cleared.jsonl",
          generation: beforeReset.binding.generation + 1
        },
        operationId: "operation:clear-artifact-source",
        traceId: "artifact-reference:clear"
      })
    );
    expect(() => store.assertArtifactReferenceSnapshot(clearSnapshot)).toThrow();
    expect(store.listArtifacts({ referenceCatalog: true })).toEqual([]);
    expect(store.countArtifacts({ referenceCatalog: true })).toBe(0);
  });

  it("excludes deleted source tasks and private staging from the Artifact reference catalog", () => {
    const { store } = createFixture();
    const sourceId = "session-deleted-artifact-source";
    store.createSession({
      ...store.getSession("session-1").descriptor,
      id: sourceId,
      binding: { opaqueRef: "native/deleted-artifact-source.jsonl", generation: 0 }
    });
    store.putArtifact({
      id: "artifact-committed-source",
      sha256: "d".repeat(64),
      byteLength: 4,
      mimeType: "text/plain",
      storageKey: "sha256/committed-source",
      sessionId: sourceId,
      metadata: {}
    });
    store.putArtifact({
      id: "artifact-private-staging",
      sha256: "e".repeat(64),
      byteLength: 4,
      mimeType: "text/plain",
      storageKey: "sha256/private-staging",
      metadata: { expiresAt: Date.now() + 60_000 }
    });
    expect(store.listArtifacts({ referenceCatalog: true }).map((entry) => entry.blob.id))
      .toEqual(["artifact-committed-source"]);
    const source = store.getSession(sourceId);
    store.updateSession(sourceId, { archived: true, deletedAt: Date.now() }, source.revision);
    expect(store.listArtifacts({ referenceCatalog: true })).toEqual([]);
  });

  it("round-trips Backend Provider and tool catalogs without losing typed metadata", () => {
    const store = createStore();
    const backend = store.upsertBackend({
      id: "tool-backend",
      adapterKind: "tool-runtime",
      instanceGeneration: 7,
      displayName: "Tool Backend",
      version: "test-latest",
      health: "healthy",
      installationState: "update_available",
      authenticationState: "refreshing",
      error: {
        code: "BACKEND_REFRESH_PENDING",
        message: "Account state is refreshing.",
        phase: "authentication",
        retryable: true,
        stateMayHaveChanged: false,
        recovery: "Wait for the refresh to finish."
      },
      capabilities: new Map(),
      providerRuntimeSupport: {
        protocols: ["openai-responses", "openai-completions"],
        fields: ["request_path", "headers", "model_limits"]
      },
      providers: [{
        providerId: "provider-one",
        displayName: "Provider One",
        api: "openai-responses",
        authenticationState: "signed_out",
        loginMethods: ["api_key", "oauth_browser"],
        supportsLogin: true,
        supportsLogout: false,
        supportsRefresh: true,
        supportsModelRefresh: true
      }],
      models: [],
      tools: [{
        toolId: "shell",
        name: "shell",
        displayName: "Shell",
        description: "Run an authorized shell command.",
        inputSchema: {
          fields: [{
            fieldPath: "command",
            title: "Command",
            description: "Command line.",
            type: "string",
            required: true,
            secret: false,
            enumValues: [],
            constraints: { minimumLength: 1, maximumLength: 32_768 }
          }],
          allowsAdditionalFields: false
        },
        requiresPermission: true,
        streamingUpdates: true,
        enabled: true
      }],
      diagnostics: []
    });

    expect(backend.descriptor.tools).toEqual([expect.objectContaining({
      toolId: "shell",
      inputSchema: expect.objectContaining({
        fields: [expect.objectContaining({ fieldPath: "command", constraints: { minimumLength: 1, maximumLength: 32_768 } })]
      })
    })]);
    expect(backend.descriptor).toMatchObject({
      adapterKind: "tool-runtime",
      instanceGeneration: 7,
      installationState: "update_available",
      authenticationState: "refreshing",
      providerRuntimeSupport: {
        protocols: ["openai-responses", "openai-completions"],
        fields: ["request_path", "headers", "model_limits"]
      },
      providers: [expect.objectContaining({
        providerId: "provider-one",
        loginMethods: ["api_key", "oauth_browser"]
      })],
      error: { code: "BACKEND_REFRESH_PENDING" }
    });
    expect(() => store.upsertBackend({
      ...backend.descriptor,
      instanceGeneration: 6
    })).toThrow(/generation cannot move backwards/u);
    expect(() => store.upsertBackend({
      ...backend.descriptor,
      instanceGeneration: 8
    })).toThrow(/reserved expected-current publication/u);
    expect(() => store.upsertBackend({
      ...backend.descriptor,
      adapterKind: "replacement-kind",
      instanceGeneration: 8
    })).toThrow(/kind is immutable/u);
    expect(() => store.upsertBackend({
      ...backend.descriptor,
      instanceGeneration: Number.NaN
    })).toThrow(/non-negative safe integer/u);
    expect(() => store.upsertBackend({
      ...backend.descriptor,
      adapterKind: " tool-runtime"
    })).toThrow(/non-empty normalized string/u);
    const filePath = store.filePath;
    store.close();
    const reopened = new OperationalStore(filePath);
    cleanups.push(() => reopened.close());
    expect(reopened.getBackend("tool-backend").descriptor.providerRuntimeSupport).toEqual(backend.descriptor.providerRuntimeSupport);
    expect(reopened.listBackends()[0]?.descriptor.providerRuntimeSupport).toEqual(backend.descriptor.providerRuntimeSupport);
    const current = { ...backend.descriptor, providerRuntimeSupport: { protocols: ["openai-responses"] as const, fields: [] } };
    expect(reopened.refreshBackendInstanceDescriptor(current, 7)).toMatchObject({
      status: "published", backend: { descriptor: { providerRuntimeSupport: current.providerRuntimeSupport } }
    });
    expect(reopened.refreshBackendInstanceDescriptor({ ...backend.descriptor, instanceGeneration: 6 }, 6)).toMatchObject({
      status: "stale", current: { descriptor: { providerRuntimeSupport: current.providerRuntimeSupport } }
    });
    const { providerRuntimeSupport: _removed, ...withoutManagedSupport } = current;
    reopened.refreshBackendInstanceDescriptor(withoutManagedSupport, 7);
    expect(reopened.getBackend("tool-backend").descriptor.providerRuntimeSupport).toBeUndefined();
    reopened.close();
    const reopenedWithoutSupport = new OperationalStore(filePath);
    cleanups.push(() => reopenedWithoutSupport.close());
    expect(reopenedWithoutSupport.getBackend("tool-backend").descriptor.providerRuntimeSupport).toBeUndefined();
  });

  it("reserves non-reusable per-Backend generations and publishes only the latest expected-current winner", () => {
    const store = createStore();
    const first = store.reserveBackendInstanceGeneration({
      backendId: "durable-backend",
      adapterKind: "fixture-runtime"
    }, 10);
    expect(first).toMatchObject({
      generation: 1,
      highWaterGeneration: 1
    });
    expect(first.currentGeneration).toBeUndefined();
    expect(first.expectedCurrentGeneration).toBeUndefined();

    const initial = store.publishBackendInstanceDescriptor({
      descriptor: backendAuthorityDescriptor("durable-backend", "fixture-runtime", 1)
    }, 11);
    expect(initial).toMatchObject({
      status: "published",
      backend: { descriptor: { instanceGeneration: 1 } },
      authority: { currentGeneration: 1, highWaterGeneration: 1 }
    });

    const superseded = store.reserveBackendInstanceGeneration({
      backendId: "durable-backend",
      adapterKind: "fixture-runtime"
    }, 12);
    const latest = store.reserveBackendInstanceGeneration({
      backendId: "durable-backend",
      adapterKind: "fixture-runtime"
    }, 13);
    expect(superseded).toMatchObject({ generation: 2, expectedCurrentGeneration: 1 });
    expect(latest).toMatchObject({ generation: 3, expectedCurrentGeneration: 1 });

    const revisionBeforeStalePublish = store.health().revision;
    expect(store.publishBackendInstanceDescriptor({
      descriptor: backendAuthorityDescriptor("durable-backend", "fixture-runtime", 2),
      expectedCurrentGeneration: 1
    }, 14)).toMatchObject({
      status: "stale",
      current: { descriptor: { instanceGeneration: 1 } },
      authority: { highWaterGeneration: 3, currentGeneration: 1 }
    });
    expect(store.health().revision).toBe(revisionBeforeStalePublish);
    expect(store.publishBackendInstanceDescriptor({
      descriptor: backendAuthorityDescriptor("durable-backend", "fixture-runtime", 3),
      expectedCurrentGeneration: 1
    }, 15)).toMatchObject({
      status: "published",
      backend: { descriptor: { instanceGeneration: 3 } },
      authority: { highWaterGeneration: 3, currentGeneration: 3 }
    });

    const refreshed = store.refreshBackendInstanceDescriptor({
      ...backendAuthorityDescriptor("durable-backend", "fixture-runtime", 3),
      health: "degraded"
    }, 3, 16);
    expect(refreshed).toMatchObject({
      status: "published",
      backend: { descriptor: { instanceGeneration: 3, health: "degraded" } },
      authority: { highWaterGeneration: 3, currentGeneration: 3 }
    });
    expect(store.refreshBackendInstanceDescriptor(
      backendAuthorityDescriptor("durable-backend", "fixture-runtime", 1),
      1,
      17
    )).toMatchObject({
      status: "stale",
      current: { descriptor: { instanceGeneration: 3, health: "degraded" } }
    });
  });

  it("keeps Adapter kind immutable and fails closed at generation exhaustion", () => {
    const store = createStore();
    expect(store.reserveBackendInstanceGeneration({
      backendId: "kind-fenced",
      adapterKind: "first-kind"
    })).toMatchObject({ generation: 1 });
    expect(() => store.reserveBackendInstanceGeneration({
      backendId: "kind-fenced",
      adapterKind: "second-kind"
    })).toThrow(/kind is immutable/u);
    expect(store.getBackendInstanceGenerationAuthority("kind-fenced").highWaterGeneration).toBe(1);

    store.upsertBackend(backendAuthorityDescriptor(
      "exhausted-backend",
      "fixture-runtime",
      Number.MAX_SAFE_INTEGER
    ));
    expect(() => store.reserveBackendInstanceGeneration({
      backendId: "exhausted-backend",
      adapterKind: "fixture-runtime"
    })).toThrow(/generation is exhausted/u);
    expect(store.getBackendInstanceGenerationAuthority("exhausted-backend")).toMatchObject({
      highWaterGeneration: Number.MAX_SAFE_INTEGER,
      currentGeneration: Number.MAX_SAFE_INTEGER
    });
  });

  it("distinguishes recoverable queued input from interruptible dispatch and run activity", () => {
    const fixture = createFixture();
    expect(fixture.store.inspectDurableRuntimeActivity(10_000)).toEqual({
      run: false,
      queueDispatch: false,
      interaction: false,
      toolLease: false,
      backgroundTask: false,
      review: false,
      operation: false
    });

    fixture.store.createAttempt({
      id: "activity-attempt",
      runId: "run-1",
      ordinal: 1,
      generation: 0,
      startedAt: 3
    });
    fixture.store.runOperation(
      { id: "activity-queue-operation", kind: "prompt", body: fixture.prompt },
      (store) => {
        store.enqueueQueueItem({
          id: "activity-queue",
          sessionId: "session-1",
          runId: "run-1",
          attemptId: "activity-attempt",
          operationId: "activity-queue-operation",
          disposition: "prompt",
          body: fixture.prompt
        });
        return { accepted: true };
      }
    );
    expect(fixture.store.inspectDurableRuntimeActivity(10_000).queueDispatch).toBe(false);

    expect(fixture.store.claimNextQueueItem({
      sessionId: "session-1",
      backendInstanceGeneration: 0,
      traceId: "activity:dispatch"
    })?.id).toBe("activity-queue");
    expect(fixture.store.inspectDurableRuntimeActivity(10_000).queueDispatch).toBe(true);
    expect(fixture.store.getAttempt("activity-attempt").descriptor.backendInstanceGeneration).toBe(0);
    fixture.store.updateRunState({
      runId: "run-1",
      state: "running",
      activeAttemptId: "activity-attempt",
      traceId: "activity:running"
    });
    expect(fixture.store.inspectDurableRuntimeActivity(10_000).run).toBe(true);

    fixture.store.updateQueueState({
      queueItemId: "activity-queue",
      state: "backend_accepted",
      attemptId: "activity-attempt",
      traceId: "activity:accepted"
    });
    fixture.store.updateQueueState({
      queueItemId: "activity-queue",
      state: "completed",
      attemptId: "activity-attempt",
      traceId: "activity:queue-complete"
    });
    fixture.store.updateRunState({
      runId: "run-1",
      state: "completed",
      activeAttemptId: "activity-attempt",
      traceId: "activity:run-complete"
    });
    expect(fixture.store.inspectDurableRuntimeActivity(10_000)).toMatchObject({
      run: false,
      queueDispatch: false
    });
  });

  it("reconstructs latest background activity across restart and clears it on a terminal observation", () => {
    const fixture = createFixture();
    const route = fixture.store.getSession("session-1").descriptor;
    const append = (state: "running" | "completed") => fixture.store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: `activity:background:${state}`,
      payload: {
        type: "background_task",
        taskId: "same-native-task",
        title: "Background worker",
        state
      }
    });

    append("running");
    expect(fixture.store.inspectDurableRuntimeActivity().backgroundTask).toBe(true);
    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.inspectDurableRuntimeActivity().backgroundTask).toBe(true);

    append("completed");
    expect(reopened.inspectDurableRuntimeActivity().backgroundTask).toBe(false);
  });

  it("accounts for detached subagent_run lifecycle in inspectDurableRuntimeActivity even when initial background_task was not updated", () => {
    const fixture = createFixture();
    const route = fixture.store.getSession("session-1").descriptor;

    appendDelegatedRun(fixture.store, { ...delegatedRun("detached-only", "running", 10), endedAt: undefined });
    expect(fixture.store.inspectDurableRuntimeActivity().backgroundTask).toBe(true);

    appendDelegatedRun(fixture.store, { ...delegatedRun("detached-only", "stopped", 10), updatedAt: 20, endedAt: 20 });
    expect(fixture.store.inspectDurableRuntimeActivity().backgroundTask).toBe(false);

    fixture.store.appendEvent({
      backendId: route.backendId,
      targetId: route.targetId,
      sessionId: route.id,
      generation: route.binding.generation,
      traceId: "activity:background:initial",
      payload: {
        type: "background_task",
        taskId: "pi-detached-task",
        title: "scout subagent",
        state: "running"
      }
    });
    expect(fixture.store.inspectDurableRuntimeActivity().backgroundTask).toBe(true);

    appendDelegatedRun(fixture.store, { ...delegatedRun("pi-detached-task", "completed", 30), updatedAt: 40, endedAt: 40 });
    expect(fixture.store.inspectDurableRuntimeActivity().backgroundTask).toBe(false);
  });

  it("keeps delegated-run detail and transcript paging durable, scoped, and snapshot-stable", () => {
    const fixture = createFixture();
    const active = delegatedRun("delegated-active", "running", 10);
    const terminal = {
      ...delegatedRun("delegated-terminal", "completed", 20),
      updatedAt: 40,
      endedAt: 40,
      returnedResult: "finished result"
    } satisfies SubagentRunDetail;
    appendDelegatedRun(fixture.store, active);
    appendDelegatedRun(fixture.store, terminal);

    const first = fixture.store.listSubagentRuns({ sessionId: "session-1", limit: 1 });
    expect(first.runs.map((run) => run.id)).toEqual(["delegated-terminal"]);
    expect(first.totalSize).toBe(2);
    expect(first.nextPageToken).toBeTypeOf("string");
    expect(fixture.store.getSessionSubagentRun("session-1", "provider-delegated-active")?.run.id)
      .toBe("delegated-active");

    appendDelegatedRun(fixture.store, delegatedRun("delegated-later", "running", 30));
    const second = fixture.store.listSubagentRuns({
      sessionId: "session-1",
      pageToken: first.nextPageToken!,
      limit: 1
    });
    expect(second.runs.map((run) => run.id)).toEqual(["delegated-active"]);
    expect(second.totalSize).toBe(2);

    const shared = { sessionId: "session-1", limit: 1,
      visibleRun: ({ run }: { run: SubagentRunDetail }) => run.id !== "delegated-terminal" };
    const sharedFirst = fixture.store.listSubagentRuns(shared);
    expect(sharedFirst.runs.map(run => run.id)).toEqual(["delegated-later"]);
    expect(sharedFirst.totalSize).toBe(2);
    const sharedNext = fixture.store.listSubagentRuns({ ...shared, pageToken: sharedFirst.nextPageToken! });
    expect(sharedNext.runs.map(run => run.id)).toEqual(["delegated-active"]);
    expect(() => fixture.store.listSubagentRuns({ ...shared, pageToken: first.nextPageToken! })).toThrow(StoreError);

    appendDelegatedTranscript(fixture.store, "delegated-active", {
      id: "entry-1",
      sequence: 1,
      role: "tool",
      content: "started",
      occurredAt: 11,
      childId: "child-delegated-active",
      childTitle: "Worker",
      toolName: "read",
      toolCallId: "call-1",
      toolPhase: "start",
      toolInputJson: "{\"path\":\"safe.txt\"}",
      isError: false
    });
    appendDelegatedTranscript(fixture.store, "delegated-active", {
      id: "entry-2",
      sequence: 2,
      role: "parent",
      content: "focus on validation",
      occurredAt: 12,
      isError: false,
      controlAction: "steer"
    });
    const transcriptFirst = fixture.store.listSubagentTranscript({
      sessionId: "session-1",
      subagentRunId: "provider-delegated-active",
      limit: 1
    });
    expect(transcriptFirst.entries.map((entry) => entry.id)).toEqual(["entry-1"]);
    expect(transcriptFirst.nextPageToken).toBeTypeOf("string");
    const transcriptSecond = fixture.store.listSubagentTranscript({
      sessionId: "session-1",
      subagentRunId: "delegated-active",
      pageToken: transcriptFirst.nextPageToken!,
      limit: 1
    });
    expect(transcriptSecond.entries.map((entry) => entry.id)).toEqual(["entry-2"]);
    expect(transcriptSecond.totalSize).toBe(2);

    appendDelegatedTranscript(fixture.store, "delegated-active", {
      id: "entry-3",
      sequence: 3,
      role: "system",
      content: "resumed",
      occurredAt: 13,
      isError: false,
      controlAction: "resume",
      systemEvent: { kind: "runtime_resumed", params: { source: "control" } }
    });
    const tail = fixture.store.listSubagentTranscript({
      sessionId: "session-1",
      subagentRunId: "delegated-active",
      pageToken: transcriptSecond.tailPageToken
    });
    expect(tail.entries.map((entry) => entry.id)).toEqual(["entry-3"]);
    expect(fixture.store.listSubagentTranscript({
      sessionId: "session-1",
      subagentRunId: "delegated-active",
      childId: "native-child-delegated-active"
    }).entries.map((entry) => entry.id)).toEqual(["entry-1"]);

    expect(() => appendDelegatedTranscript(fixture.store, "delegated-active", {
      id: "entry-unknown-child",
      sequence: 4,
      role: "subagent",
      content: "not owned",
      occurredAt: 14,
      childId: "different-child",
      isError: false
    })).toThrow(StoreError);
    expect(() => appendDelegatedTranscript(fixture.store, "delegated-active", {
      id: "entry-3",
      sequence: 4,
      role: "subagent",
      content: "duplicate identity",
      occurredAt: 14,
      isError: false
    })).toThrow(StoreError);
    expect(() => appendDelegatedRun(fixture.store, {
      ...delegatedRun("delegated-hidden-activity", "running", 50),
      capabilities: {
        ...delegatedRun("delegated-hidden-activity", "running", 50).capabilities,
        viewActivity: false
      }
    })).toThrow(StoreError);
    expect(() => appendDelegatedRun(fixture.store, {
      ...delegatedRun("delegated-hidden-result", "running", 60),
      capabilities: {
        ...delegatedRun("delegated-hidden-result", "running", 60).capabilities,
        viewReturnedResult: false
      }
    })).toThrow(StoreError);

    const beforeReset = fixture.store.getSession("session-1").descriptor;
    fixture.store.runOperation(
      { id: "operation:delegated-reset", kind: "reset", body: { sessionId: beforeReset.id } },
      (transaction) => {
        transaction.commitSessionReset({
          sessionId: beforeReset.id,
          sourceBinding: beforeReset.binding,
          binding: {
            opaqueRef: "native/delegated-reset.jsonl",
            nativeSessionId: "native-delegated-reset",
            generation: beforeReset.binding.generation + 1
          },
          operationId: "operation:delegated-reset",
          traceId: "delegated:reset"
        });
        return { reset: true };
      }
    );
    expect(fixture.store.listSubagentRuns({ sessionId: "session-1" }).runs).toEqual([]);
    expect(fixture.store.getSessionSubagentRun("session-1", "delegated-active")).toBeUndefined();
    expect(() => fixture.store.listSubagentRuns({
      sessionId: "session-1",
      pageToken: first.nextPageToken!
    })).toThrow(StoreError);
    expect(() => fixture.store.listSubagentTranscript({
      sessionId: "session-1",
      subagentRunId: "delegated-active",
      pageToken: transcriptSecond.tailPageToken
    })).toThrow();

    fixture.store.createRun({
      id: "run-post-reset",
      sessionId: "session-1",
      source: "user",
      state: "running",
      createdAt: 99
    });
    appendDelegatedRun(fixture.store, {
      ...delegatedRun("delegated-active", "running", 100),
      parentRunId: "run-post-reset"
    });
    appendDelegatedTranscript(fixture.store, "delegated-active", {
      id: "entry-1",
      sequence: 1,
      role: "subagent",
      content: "new generation",
      occurredAt: 101,
      isError: false
    });
    appendDelegatedTranscript(fixture.store, "delegated-active", {
      id: "entry-2",
      sequence: 2,
      role: "tool",
      content: "Bearer abcdefghijklmnop was rejected",
      occurredAt: 102,
      toolName: "read",
      toolCallId: "call-post-reset",
      toolPhase: "end",
      toolInputJson: "{\"token\":\"sk-abcdefghijklmnop\"}",
      isError: true
    });

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(reopened.getSessionSubagentRun("session-1", "delegated-active")?.run.returnedResult)
      .toBe("returned result");
    const reopenedTranscript = reopened.listSubagentTranscript({
      sessionId: "session-1",
      subagentRunId: "delegated-active"
    }).entries;
    expect(reopenedTranscript).toHaveLength(2);
    expect(reopenedTranscript[0]).toMatchObject({ id: "entry-1", content: "new generation" });
    expect(reopenedTranscript[1]?.content).toContain("[REDACTED]");
    expect(reopenedTranscript[1]?.content).not.toContain("abcdefghijklmnop");
    expect(reopenedTranscript[1]?.toolInputJson).toContain("[REDACTED]");
  });
});

function delegatedRun(id: string, state: SubagentRunDetail["state"], startedAt: number): SubagentRunDetail {
  const terminal = state === "completed" || state === "failed" || state === "stopped";
  return {
    id,
    sessionId: "session-1",
    parentRunId: "run-1",
    parentTaskId: "session-1",
    logicalAgentId: `logical-${id}`,
    identityAliases: [`alias-${id}`],
    providerRunIds: [`provider-${id}`],
    state,
    title: "Delegated worker",
    description: "Checks one bounded assignment",
    assignment: "Inspect the assigned surface",
    summary: "Working",
    route: { providerId: "provider", modelId: "model", thinkingLevel: "high" },
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      totalTokens: 18,
      toolUses: 1,
      durationMs: 250,
      costUsd: 0.01
    },
    capabilities: {
      viewActivity: true,
      viewReturnedResult: true,
      viewFullTranscript: true,
      stop: !terminal,
      steer: !terminal,
      followUp: !terminal,
      resume: terminal,
      parentContext: "snapshot"
    },
    startedAt,
    updatedAt: terminal ? startedAt + 5 : startedAt,
    ...(terminal ? { endedAt: startedAt + 5 } : {}),
    activity: [{
      sequence: 1,
      kind: "started",
      state: "running",
      summary: "Started",
      occurredAt: startedAt
    }],
    children: [{
      id: `child-${id}`,
      identityAliases: [`native-child-${id}`],
      role: "worker",
      title: "Worker",
      assignment: "Inspect",
      state,
      route: { modelId: "child-model", thinkingLevel: "medium" },
      usage: { totalTokens: 18, toolUses: 1, durationMs: 250 },
      awaitingApproval: false,
      ...(terminal ? { result: "child result", startedAt, endedAt: startedAt + 5 } : { startedAt }),
      resultTruncated: false
    }],
    returnedResult: "returned result",
    returnedResultTruncated: false
  };
}

function appendDelegatedRun(store: OperationalStore, run: SubagentRunDetail): void {
  const session = store.getSession(run.sessionId).descriptor;
  store.appendEvent({
    backendId: session.backendId,
    targetId: session.targetId,
    sessionId: session.id,
    runId: run.parentRunId,
    generation: session.binding.generation,
    traceId: `delegated:${run.id}:${run.updatedAt}`,
    payload: { type: "subagent_run", run }
  });
}

function appendDelegatedTranscript(
  store: OperationalStore,
  subagentRunId: string,
  entry: SubagentTranscriptEntry
): void {
  const session = store.getSession("session-1").descriptor;
  const projection = store.getSessionSubagentRun(session.id, subagentRunId);
  if (projection === undefined) throw new Error("Delegated run is missing.");
  store.appendEvent({
    backendId: session.backendId,
    targetId: session.targetId,
    sessionId: session.id,
    ...(projection.run.parentRunId === undefined ? {} : { runId: projection.run.parentRunId }),
    generation: session.binding.generation,
    traceId: `delegated:${subagentRunId}:transcript:${entry.sequence}`,
    payload: { type: "subagent_transcript", subagentRunId, entry }
  });
}

function backendAuthorityDescriptor(
  id: string,
  adapterKind: string,
  instanceGeneration: number
): BackendDescriptor {
  return {
    id,
    adapterKind,
    instanceGeneration,
    displayName: id,
    version: "test",
    health: "healthy",
    installationState: "installed",
    authenticationState: "not_required",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  };
}

function prepareLearningFixture() {
  const fixture = createFixture(), store = fixture.store;
  store.createAttempt({ id: "learning-attempt", runId: "run-1", ordinal: 1, generation: 0, startedAt: 3 });
  store.runOperation({ id: "learning-operation", kind: "prompt", body: fixture.prompt }, owner => {
    owner.enqueueQueueItem({ id: "learning-queue", sessionId: "session-1", runId: "run-1", attemptId: "learning-attempt",
      operationId: "learning-operation", disposition: "prompt", body: fixture.prompt }); return {};
  });
  store.claimNextQueueItem({ sessionId: "session-1", backendInstanceGeneration: 0, traceId: "learning:dispatch" });
  store.updateRunState({ runId: "run-1", state: "running", activeAttemptId: "learning-attempt", traceId: "learning:running" });
  const source: PartnerLearningTurnSource = { occurrenceId: "learning-occurrence", sessionId: "session-1", targetId: "target-1", backendId: "pi",
    backendInstanceGeneration: 0, bindingGeneration: 0, bindingFingerprint: `sha256:${createHash("sha256").update("native/session.jsonl").digest("hex")}`,
    sourceRunId: "run-1", sourceAttemptId: "learning-attempt", sourceQueueItemId: "learning-queue", operationId: "learning-operation",
    nativeOccurrence: "native-turn-occurrence" };
  store.registerPartnerLearningTurn(source, "partner-1");
  return { get store() { return fixture.store; }, source, replaceStore: fixture.replaceStore,
    accept: () => { fixture.store.updateQueueState({ queueItemId: source.sourceQueueItemId, state: "backend_accepted",
      attemptId: source.sourceAttemptId, traceId: "learning:accepted" }); fixture.store.acceptPartnerLearningTurn(source.occurrenceId); },
    reply: (id: string) => fixture.store.appendEvent({ id, backendId: "pi", targetId: "target-1", sessionId: "session-1", generation: 0,
      runId: "run-1", attemptId: "learning-attempt", traceId: "learning:reply", payload: { type: "message_complete", role: "assistant",
        blocks: [{ kind: "text", text: "Original assistant reply." }] } }) };
}

function createFixture(adapterKind = "fixture", nativeSessionId?: string): {
  store: OperationalStore;
  replaceStore: (replacement: OperationalStore) => void;
  prompt: {
    readonly text: string;
    readonly images: readonly [];
    readonly files: readonly [];
    readonly mentions: readonly [];
    readonly disposition: "prompt";
  };
} {
  let store = createStore();
  store.upsertBackend({
    id: "pi",
    displayName: "Pi",
    version: "latest-installed",
    health: "healthy",
    adapterKind,
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "not_required",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-1",
    backendId: "pi",
    displayName: "Workspace",
    workspaceRoot: "D:/workspace",
    managed: false,
    trusted: true
  });
  store.createSession({
    id: "session-1",
    backendId: "pi",
    targetId: "target-1",
    title: "Session",
    binding: { opaqueRef: "native/session.jsonl", generation: 0, ...(nativeSessionId ? { nativeSessionId } : {}) },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: 1,
    updatedAt: 1
  });
  store.createRun({
    id: "run-1",
    sessionId: "session-1",
    source: "user",
    state: "queued",
    createdAt: 2
  });
  return {
    get store() { return store; },
    replaceStore(replacement: OperationalStore) {
      store = replacement;
      cleanups.push(() => replacement.close());
    },
    prompt: { text: "Hello", images: [], files: [], mentions: [], disposition: "prompt" }
  };
}

function createStore(): OperationalStore {
  const directory = mkdtempSync(path.join(tmpdir(), "joko-store-"));
  let store: OperationalStore | undefined;
  let nextId = 0;
  store = new OperationalStore(path.join(directory, "operational.sqlite"), {
    idFactory: () => `generated-${++nextId}`
  });
  cleanups.push(() => {
    try {
      store?.close();
    } catch {
      // A test may close the original store before reopening the same file.
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return store;
}

function publicTestError(code: string, message: string) {
  return {
    code,
    message,
    phase: "stream" as const,
    retryable: true,
    stateMayHaveChanged: false,
    recovery: "Retry after inspecting the task."
  };
}

function questionInteraction(id: string) {
  return {
    id,
    kind: "question" as const,
    title: "Choose",
    prompt: "Continue?",
    fields: [{
      id: "answer",
      label: "Choose",
      kind: "single" as const,
      required: true,
      choices: [{ id: "yes", label: "Yes" }],
      allowOther: false
    }]
  };
}

function yesQuestionDecision() {
  return {
    kind: "question" as const,
    answers: {
      answer: { kind: "single" as const, selection: { kind: "choice" as const, choiceId: "yes" } }
    }
  };
}
