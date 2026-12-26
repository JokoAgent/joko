import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, posix, relative, sep, win32 } from "node:path";

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import {
  MAX_TOOL_RESULT_DISPLAY_BYTES,
  SESSION_IMPORT_KEY_RE,
  adapterFor,
  buildSessionHandoffContext,
  normalizeWorkingDirForStorage,
  repairImportedSessionTitle,
  DirectoryProbe,
  resolveImportDirectory,
  scanImportableSessions,
  sessionImportKey,
  type ClassifyEnv,
  type ImportCandidate,
  type ImportItemIssue,
  type ImportItemView,
  type ImportJobView,
  type ImportScanResult,
  type ImportSourceId,
  type ImportTargetHarness,
  type JokoPaths,
  type NativeHarness,
  type NormalizedImage,
  type NormalizedMessage,
  type SourceAdapter,
  type SourceSession
} from "@joko/agent-import";
import {
  ExternalSessionImportCandidateSchema,
  ExternalSessionImportHiddenCountsSchema,
  ExternalSessionImportItemSchema,
  ExternalSessionImportJobSchema,
  ExternalSessionImportService,
  ExternalSessionImportSourceErrorSchema,
  ExternalSessionImportSourceSummarySchema,
  GetExternalSessionImportJobResponseSchema,
  RelocateExternalImportedSessionResponseSchema,
  ScanExternalSessionsResponseSchema,
  StartExternalSessionImportResponseSchema,
  CancelExternalSessionImportResponseSchema,
  WatchExternalSessionImportResponseSchema,
  type ExternalSessionImportJob
} from "@joko/contracts";
import type { BlobRef, EventPayload, MessageBlock, NativeSessionBinding } from "@joko/core";
import { isWithin } from "@joko/core/policy";
import {
  EXTERNAL_IMPORT_NATIVE_PREFIX,
  OperationalStore,
  SESSION_RUNTIME_HANDOFF_SCOPE,
  readRuntimeHandoffRecord,
  type StoredBackend,
  type StoredTarget
} from "@joko/store";

import { ConnectionAuthenticationError, type ConnectionManager } from "./connection-manager.js";
import type { ArtifactStore } from "./artifact-store.js";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import { sniffMediaMime } from "./extension-cards/media-sniff.js";
import type { WorkspaceService } from "./workspace-service.js";
import { captureExternalNativeSource, type ExternalNativeImportRequest,
  type StagedExternalNativeImport } from "./external-import-native-source.js";
import { nativeBindingFingerprint } from "./native-state-observation.js";

const IMPORT_RECORDS_OWNER = "external-session-import-records";
const IMPORT_JOBS_OWNER = "external-session-import-jobs";
const IMPORT_CONCURRENCY = 2;
const IMPORT_MAX_KEYS = 500;
const IMPORT_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const IMPORT_IMAGE_LIMIT = 25 * 1024 * 1024;
const IMPORT_IMAGE_EXPIRY_MS = 60 * 60_000;
const IMPORT_IMAGE_EXTENSIONS = new Map([
  ["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"], ["image/webp", "webp"]
]);

interface StagedImportImage {
  readonly blob: BlobRef;
  readonly assertProjectCurrent?: () => void;
}

interface StoredImportRecord {
  readonly key: string;
  readonly underlyingNativeKey?: string;
  readonly sessionId: string;
  readonly source: ImportSourceId;
  readonly sourceSessionId: string;
  readonly originalCwd: string | null;
  readonly mode: "native" | "handoff";
  readonly harness: ImportTargetHarness;
  readonly harnessLabel: string | null;
  readonly status: "ready" | "action";
  readonly issue: ImportItemIssue | null;
  readonly importedAt: number;
}

interface StoredImportJob {
  readonly keys: readonly string[];
  readonly view: ImportJobView;
  readonly requestDeviceId?: string;
}

interface ActiveJob extends StoredImportJob {
  view: ImportJobView;
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

export interface ExternalSessionImportManagerOptions {
  readonly store: OperationalStore;
  readonly dataDirectory: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly jokoPaths?: JokoPaths;
  readonly classifyEnv?: ClassifyEnv;
  readonly adapters?: readonly SourceAdapter[];
  readonly now?: () => number;
  readonly isBackendEnabled?: (backendId: string) => boolean;
  readonly stageNativeHistory?: (request: ExternalNativeImportRequest) => Promise<StagedExternalNativeImport | undefined>;
  readonly images?: {
    readonly artifacts: Pick<ArtifactStore, "maximumBlobBytes" | "ingestBytes">;
    readonly readWorkspaceFile: WorkspaceService["readToolWorkspaceFile"];
  };
}

export interface ExternalSessionScanFilter {
  readonly includeHidden?: boolean;
  readonly force?: boolean;
  readonly source?: string;
  readonly projectDir?: string;
  readonly query?: string;
  readonly signal?: AbortSignal;
}

function stableId(prefix: string, seed: string): string {
  return `${prefix}-${createHash("sha256").update(seed).digest("hex").slice(0, 24)}`;
}

function importedTargetId(backendId: string, root: string): string {
  return stableId("target-import", `${backendId}\0${root}`);
}

function nativeHarnessForBackend(backend: StoredBackend): NativeHarness | undefined {
  const kind = backend.descriptor.adapterKind;
  const id = backend.descriptor.id.toLowerCase();
  if (kind === "claude-code" || id === "claude-code" || id === "claude") return "claude";
  if (kind === "codex" || id === "codex") return "codex";
  if (kind === "pi" || id === "pi") return "pi";
  return undefined;
}

function isLocalUsableBackend(backend: StoredBackend, isEnabled: (id: string) => boolean): boolean {
  const d = backend.descriptor;
  if (!isEnabled(d.id)) return false;
  if (d.health === "unavailable") return false;
  if (d.adapterKind === "hosted") return false;
  if (d.capabilities.get("model.remote_execution")?.supported === true) return false;
  return true;
}

function stringifyMessageContent(content: unknown, maxBytes: number): string {
  let raw = "";
  if (typeof content === "string") raw = content;
  else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        if (part) parts.push(part);
        continue;
      }
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      const rec = part as Record<string, unknown>;
      if (typeof rec["text"] === "string" && rec["text"]) parts.push(rec["text"]);
      else if (typeof rec["content"] === "string" && rec["content"]) parts.push(rec["content"]);
    }
    raw = parts.join("\n");
  } else if (content && typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (typeof rec["text"] === "string") raw = rec["text"];
    else if (typeof rec["output"] === "string") raw = rec["output"];
    else {
      try { raw = JSON.stringify(content); } catch { raw = ""; }
    }
  }
  const clean = raw.replace(/\0/gu, "");
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) return clean;
  let clipped = clean.slice(0, maxBytes);
  while (clipped.length > 0 && Buffer.byteLength(clipped, "utf8") > maxBytes) {
    clipped = clipped.slice(0, Math.floor(clipped.length * 0.9));
  }
  return `${clipped}\n[truncated]`;
}

function normalizedMessageToEventPayload(
  message: NormalizedMessage,
  index: number,
  maxToolResultBytes: number,
  images: readonly StagedImportImage[]
): EventPayload | undefined {
  if (message.role === "user" || message.role === "assistant") {
    const text = stringifyMessageContent(message.content, 256 * 1024).trim();
    const blocks: MessageBlock[] = text ? [{ kind: "text", text }] : [];
    for (const { blob } of images) blocks.push({ kind: "image", blob });
    return blocks.length ? { type: "message_complete", role: message.role, blocks } : undefined;
  }
  if (message.role === "thinking") {
    const text = stringifyMessageContent(message.content, 64 * 1024).trim();
    if (!text) return undefined;
    return { type: "message_complete", role: "assistant", blocks: [{ kind: "thinking", text, redacted: false }] };
  }
  if (message.role === "tool_use") {
    const rec = message.content && typeof message.content === "object" && !Array.isArray(message.content)
      ? message.content as Record<string, unknown>
      : undefined;
    const name = typeof rec?.["name"] === "string" && rec["name"].trim() ? rec["name"].trim().slice(0, 128) : "tool";
    const callId = (message.toolUseId && message.toolUseId.trim()) ? message.toolUseId.trim().slice(0, 256) : `imp-call-${index}`;
    const inputSource = rec?.["input"] ?? rec?.["arguments"] ?? message.content;
    const input = stringifyMessageContent(inputSource, 32 * 1024);
    return { type: "tool_start", callId, name, input };
  }
  if (message.role === "tool_result") {
    const rec = message.content && typeof message.content === "object" && !Array.isArray(message.content)
      ? message.content as Record<string, unknown>
      : undefined;
    const name = typeof rec?.["name"] === "string" && rec["name"].trim() ? rec["name"].trim().slice(0, 128) : "tool";
    const callId = (message.toolUseId && message.toolUseId.trim()) ? message.toolUseId.trim().slice(0, 256) : `imp-call-${index}`;
    const output = stringifyMessageContent(rec?.["output"] ?? rec?.["content"] ?? message.content, maxToolResultBytes);
    const isError = rec?.["isError"] === true || rec?.["is_error"] === true;
    return { type: "tool_result", callId, name, output, isError };
  }
  return undefined;
}

function cloneJobView(view: ImportJobView): ImportJobView {
  return {
    ...view,
    items: view.items.map(item => ({ ...item }))
  };
}

export class ExternalSessionImportManager {
  readonly #store: OperationalStore;
  readonly #dataDirectory: string;
  readonly #homeDir: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #jokoPaths: JokoPaths;
  readonly #classifyEnv?: ClassifyEnv;
  readonly #adapters?: readonly SourceAdapter[];
  readonly #now: () => number;
  readonly #isBackendEnabled: (backendId: string) => boolean;
  readonly #images?: ExternalSessionImportManagerOptions["images"];
  readonly #stageNativeHistory?: ExternalSessionImportManagerOptions["stageNativeHistory"];
  readonly #jobs = new Map<string, ActiveJob>();
  readonly #reservedKeys = new Set<string>();
  readonly #pendingRequests = new Set<string>();
  readonly #listeners = new Map<string, Set<(view: ImportJobView) => void>>();
  #recovered = false;
  #disposed = false;

  constructor(options: ExternalSessionImportManagerOptions) {
    this.#store = options.store;
    this.#dataDirectory = options.dataDirectory;
    this.#homeDir = options.homeDir ?? homedir();
    this.#env = options.env ?? process.env;
    this.#platform = options.platform ?? process.platform;
    this.#jokoPaths = options.jokoPaths ?? { dataDirectories: [options.dataDirectory] };
    this.#classifyEnv = options.classifyEnv;
    this.#adapters = options.adapters;
    this.#now = options.now ?? Date.now;
    this.#isBackendEnabled = options.isBackendEnabled ?? (() => true);
    this.#images = options.images;
    this.#stageNativeHistory = options.stageNativeHistory;
  }

  close(): void {
    this.#disposed = true;
    for (const job of this.#jobs.values()) {
      job.controller.abort();
    }
    this.#listeners.clear();
  }

  #readImportRecords(): StoredImportRecord[] {
    const records: StoredImportRecord[] = [];
    for (const row of this.#store.listSettings("service", IMPORT_RECORDS_OWNER)) {
      const value = row.value as Partial<StoredImportRecord> | null;
      if (value && typeof value === "object" && typeof value.key === "string" && typeof value.sessionId === "string") {
        records.push(value as StoredImportRecord);
      }
    }
    return records;
  }

  #findImportRecordBySession(sessionId: string): StoredImportRecord | undefined {
    return this.#readImportRecords().find(record => record.sessionId === sessionId);
  }

  #liveImport(key: string): StoredImportRecord | undefined {
    const record = this.#store.findSetting<StoredImportRecord>("service", IMPORT_RECORDS_OWNER, key)?.value;
    if (record?.key !== key || !record.sessionId) return undefined;
    const session = this.#store.findSession(record.sessionId);
    return session && session.descriptor.deletedAt === undefined ? record : undefined;
  }

  #existingSourceKeys(nativeKey?: string) {
    const records = this.#readImportRecords();
    const importedKeys = new Set<string>();
    for (const record of records) {
      if (nativeKey && record.key !== nativeKey && record.underlyingNativeKey !== nativeKey) continue;
      const session = this.#store.findSession(record.sessionId);
      if (!session || session.descriptor.deletedAt !== undefined) continue;
      importedKeys.add(record.key);
      if (record.underlyingNativeKey) importedKeys.add(record.underlyingNativeKey);
    }
    const nativeDeletedKeys = new Set<string>();
    const importedSessions = new Set(records.map(record => record.sessionId));
    const harnesses = new Map(this.#store.listBackends()
      .filter(b => b.descriptor.adapterKind !== "hosted" && !b.descriptor.capabilities.get("model.remote_execution")?.supported)
      .map(b => [b.descriptor.id, nativeHarnessForBackend(b)] as const));
    const nativeId = nativeKey?.slice(nativeKey.indexOf(":") + 1);
    for (const owner of this.#store.listLocalNativeHistoryIdentities(nativeId)) {
      const harness = harnesses.get(owner.backendId);
      if (!harness || !owner.nativeSessionId || (owner.deleted && importedSessions.has(owner.sessionId))) continue;
      const id = harness === "codex" ? owner.nativeSessionId.toLowerCase() : owner.nativeSessionId;
      (owner.deleted ? nativeDeletedKeys : importedKeys).add(sessionImportKey(harness, id));
    }
    return { importedKeys, nativeDeletedKeys };
  }

  async scan(filter: ExternalSessionScanFilter = {}): Promise<ImportScanResult> {
    filter.signal?.throwIfAborted();
    const dir = filter.projectDir;
    const windowsPath = (path: string) => /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith("\\\\") || path.startsWith("//");
    const style = dir !== undefined && windowsPath(dir) ? "win32" : "posix";
    const paths = style === "win32" ? win32 : posix;
    if (dir !== undefined && (!paths.isAbsolute(dir) || dir.includes("\0"))) {
      throw new ConnectError("Choose an absolute local project directory.", Code.InvalidArgument);
    }
    const result = await scanImportableSessions({
      homeDir: this.#homeDir,
      env: this.#env,
      platform: this.#platform,
      jokoPaths: this.#jokoPaths,
      ...(this.#classifyEnv ? { classifyEnv: this.#classifyEnv } : {}),
      ...(this.#adapters ? { adapters: this.#adapters } : {}),
      ...this.#existingSourceKeys(),
      includePreviouslyRun: filter.includeHidden,
      force: filter.force,
      now: this.#now(),
      signal: filter.signal
    });
    const kw = filter.query?.trim().toLowerCase() ?? "";
    const sourceFilter = filter.source?.trim().toLowerCase() ?? "";
    const candidates = result.candidates.filter((c) => {
      if (!filter.includeHidden && c.hidden !== null) return false;
      if (sourceFilter && c.source !== sourceFilter) return false;
      if (dir !== undefined && (c.dialogue || ![c.groupPath, c.cwd].some(path => path && paths.isAbsolute(path)
        && windowsPath(path) === (style === "win32") && isWithin(path, dir, style)))) return false;
      if (kw && !c.title.toLowerCase().includes(kw) && !(c.cwd ?? "").toLowerCase().includes(kw)
        && !c.groupName.toLowerCase().includes(kw)) return false;
      return true;
    });
    const countsBySource = new Map<ImportSourceId, number>();
    for (const c of candidates) {
      countsBySource.set(c.source, (countsBySource.get(c.source) ?? 0) + 1);
    }
    const sources = result.sources
      .map(s => ({ ...s, count: countsBySource.get(s.id) ?? 0 }))
      .filter(s => s.count > 0);
    return {
      candidates,
      hiddenCounts: result.hiddenCounts,
      sources,
      sourceErrors: result.sourceErrors,
      scannedAt: result.scannedAt
    };
  }

  #persistJob(job: StoredImportJob, required = false): void {
    if (this.#disposed) {
      if (required) throw new ConnectError("Session import is unavailable.", Code.Unavailable);
      return;
    }
    try {
      const { keys, view, requestDeviceId } = job;
      this.#store.setSetting("service", IMPORT_JOBS_OWNER, view.requestId, { keys, view, requestDeviceId }, this.#now());
    } catch {
      // Progress can be reconstructed from the last receipt. Admission and cancellation cannot.
      if (required) throw new ConnectError("Could not save the import receipt.", Code.Internal);
    }
  }

  #readPersistedJobs(): StoredImportJob[] {
    const out: StoredImportJob[] = [];
    for (const row of this.#store.listSettings("service", IMPORT_JOBS_OWNER)) {
      const val = row.value as Partial<StoredImportJob> | null;
      if (val && typeof val === "object" && Array.isArray(val.keys) && val.view && typeof val.view.requestId === "string") {
        out.push(val as StoredImportJob);
      }
    }
    return out;
  }

  #emit(view: ImportJobView): void {
    const listeners = this.#listeners.get(view.requestId);
    if (!listeners || listeners.size === 0) return;
    const snapshot = cloneJobView(view);
    for (const listener of [...listeners]) {
      try { listener(snapshot); } catch { /* Listener errors cannot abort background import. */ }
    }
  }

  subscribeJob(requestId: string, listener: (view: ImportJobView) => void): () => void {
    let set = this.#listeners.get(requestId);
    if (!set) {
      set = new Set();
      this.#listeners.set(requestId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#listeners.delete(requestId);
    };
  }

  getJob(requestId?: string | null): ImportJobView | null {
    if (requestId) {
      const active = this.#jobs.get(requestId);
      if (active) return cloneJobView(active.view);
      const saved = this.#store.findSetting("service", IMPORT_JOBS_OWNER, requestId)?.value as StoredImportJob | undefined;
      return saved?.view ? cloneJobView(saved.view) : null;
    }
    let latest: ImportJobView | null = null;
    for (const job of this.#jobs.values()) {
      if (!latest || job.view.startedAt > latest.startedAt) latest = job.view;
    }
    for (const saved of this.#readPersistedJobs()) {
      if (!latest || saved.view.startedAt > latest.startedAt) latest = saved.view;
    }
    return latest ? cloneJobView(latest) : null;
  }

  async waitForJob(requestId: string): Promise<ImportJobView | null> {
    const active = this.#jobs.get(requestId);
    if (active) await active.done;
    return this.getJob(requestId);
  }

  recoverInterruptedImports(): void {
    if (this.#recovered || this.#disposed) return;
    this.#recovered = true;
    const now = this.#now();
    const repaired = this.#repairLegacyNativeImports(now);
    const records = new Map(this.#readImportRecords().map(record => [record.key, record]));
    for (const saved of this.#readPersistedJobs()) {
      if (this.#jobs.has(saved.view.requestId)) continue;
      let updated = false;
      for (const item of saved.view.items) {
        if (item.sessionId && repaired.has(item.sessionId)) {
          item.mode = "handoff";
          item.issue = "native-unloadable";
          updated = true;
        }
      }
      if (saved.view.status !== "running") {
        if (saved.view.finishedAt !== null && now - saved.view.finishedAt > IMPORT_JOB_RETENTION_MS) {
          this.#store.deleteSetting("service", IMPORT_JOBS_OWNER, saved.view.requestId);
        } else if (updated) this.#persistJob(saved);
        continue;
      }
      const resumedView: ImportJobView = {
        ...saved.view,
        items: saved.view.items.map(item => {
          if (item.status !== "running" && item.status !== "queued") return { ...item };
          const record = records.get(item.key);
          const completed = record && this.#recoverCommittedItem(saved.view.requestId, item, record);
          return completed ?? { ...item, status: "queued", step: null };
        })
      };
      const resumed = { ...saved, view: resumedView };
      this.#persistJob(resumed);
      this.#launchJob(resumed);
    }
  }

  #recoverCommittedItem(requestId: string, item: ImportItemView, record: StoredImportRecord): ImportItemView | undefined {
    const { sessionId } = record;
    const eventId = `imp-${sessionId}`, traceId = `external-import:${requestId}`;
    const start = this.#store.findEvent(`${eventId}-start`, { includeTombstoned: true });
    const end = this.#store.findEvent(`${eventId}-end`, { includeTombstoned: true });
    if (start?.sessionId !== sessionId || end?.sessionId !== sessionId || start.traceId !== traceId || end.traceId !== traceId
      || start.payload.type !== "external_history_import_boundary" || start.payload.finished
      || end.payload.type !== "external_history_import_boundary" || !end.payload.finished) return undefined;
    // Older writers committed the timeline before persisting the job result. Its exact original markers own the receipt.
    const messagesWritten = Number(end.sequence - start.sequence - 1n);
    if (!Number.isSafeInteger(messagesWritten) || messagesWritten < 1) return undefined;
    const last = this.#store.findEvent(`${eventId}-${messagesWritten - 1}`, { includeTombstoned: true });
    const session = this.#store.findSession(sessionId)?.descriptor;
    if (!session || last?.sessionId !== sessionId || last.sequence + 1n !== end.sequence
      || last.traceId !== `${traceId}:${messagesWritten - 1}`) return undefined;
    return { ...item, title: session.title, sessionId, status: record.status, mode: record.mode, harness: record.harness,
      harnessLabel: record.harnessLabel, issue: record.issue, messagesWritten, step: null };
  }

  #repairLegacyNativeImports(now: number): Set<string> {
    const repaired = new Set<string>();
    for (const record of this.#readImportRecords()) {
      if (record.mode !== "native" || !record.sourceSessionId) continue;
      const current = this.#store.findSession(record.sessionId);
      const session = current?.descriptor;
      if (!current || !session || session.deletedAt !== undefined || session.binding.opaqueRef !== record.sourceSessionId
        || session.binding.nativeSessionId !== record.sourceSessionId || this.#store.findSessionResetBoundary(session.id)
        || this.#store.countRuns({ sessionId: session.id, includeCleared: true }) !== 0
        || this.#store.countQueueItems({ sessionId: session.id, includeCleared: true }) !== 0) continue;
      const history = this.#store.listEvents({ sessionId: session.id, order: "desc", messageCompleteOnly: true, limit: 400 });
      const messages: NormalizedMessage[] = [];
      for (const event of history.reverse()) {
        const payload = event.payload;
        if (payload.type !== "message_complete" || (payload.role !== "user" && payload.role !== "assistant")
          || event.metadata?.namespace !== "joko.external_import" || event.metadata.fields.sourceSessionId !== record.sourceSessionId) continue;
        const content = payload.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join("\n");
        if (content) messages.push({ key: event.id, role: payload.role, content, createdAt: event.emittedAt });
      }
      if (messages.length === 0) continue;
      const context = buildSessionHandoffContext(messages, { sourceLabel: adapterFor(record.source)?.label ?? record.source,
        title: session.title, cwd: record.originalCwd });
      const binding = { opaqueRef: `import:${session.id}`, generation: session.binding.generation + 1 };
      this.#store.transaction((store) => {
        store.retainExternalImportHistory(session.id, now);
        store.updateSession(session.id, { binding }, current.revision, session.updatedAt);
        store.setSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, session.id, {
          format: 1, generation: binding.generation, parked: [], injection: { generation: binding.generation, binding, text: context }
        }, now);
        store.setSetting("service", IMPORT_RECORDS_OWNER, record.key, { ...record, mode: "handoff", issue: "native-unloadable" }, now);
      });
      repaired.add(session.id);
    }
    return repaired;
  }

  async start(rawKeys: readonly string[], admission: {
    readonly assertCurrent?: () => void;
    readonly signal?: AbortSignal;
    readonly request?: { readonly id: string; readonly deviceId: string };
  } = {}): Promise<ImportJobView> {
    const assertAdmission = () => {
      admission.signal?.throwIfAborted();
      if (this.#disposed) throw new Error("Session import is unavailable.");
      admission.assertCurrent?.();
    };
    assertAdmission();
    const normalizedKeys: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawKeys) {
      const key = typeof raw === "string" ? raw.trim() : "";
      if (!key || !SESSION_IMPORT_KEY_RE.test(key)) {
        throw new Error(`Invalid session import key: ${raw}`);
      }
      if (seen.has(key)) continue;
      seen.add(key);
      normalizedKeys.push(key);
      if (normalizedKeys.length > IMPORT_MAX_KEYS) {
        throw new Error(`At most ${IMPORT_MAX_KEYS} sessions can be imported in a single batch.`);
      }
    }
    if (normalizedKeys.length === 0) {
      throw new Error("Select at least one session to import.");
    }

    const request = admission.request;
    if (request) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(request.id)) {
        throw new ConnectError("An import request ID must be a version 4 UUID.", Code.InvalidArgument);
      }
      const original = this.#jobs.get(request.id)
        ?? this.#store.findSetting<StoredImportJob>("service", IMPORT_JOBS_OWNER, request.id)?.value;
      if (original) {
        if (original.requestDeviceId !== request.deviceId || original.view.requestId !== request.id
          || original.keys.length !== normalizedKeys.length || original.keys.some((key, index) => key !== normalizedKeys[index])) {
          throw new ConnectError("This import request ID is already in use.", Code.AlreadyExists);
        }
        return cloneJobView(original.view);
      }
      if (this.#pendingRequests.has(request.id)) {
        throw new ConnectError("This import request is being checked.", Code.Aborted);
      }
    }

    const inFlight = new Set<string>(this.#reservedKeys);
    for (const other of this.#jobs.values()) {
      if (other.view.status !== "running") continue;
      for (const item of other.view.items) {
        if (item.status === "queued" || item.status === "running") inFlight.add(item.key);
      }
    }
    const unique = normalizedKeys.filter(k => !inFlight.has(k));
    if (request && unique.length !== normalizedKeys.length) {
      throw new ConnectError("A selected history is already being imported.", Code.FailedPrecondition);
    }
    if (unique.length === 0) {
      const running = [...this.#jobs.values()].find(
        j => j.view.status === "running" && normalizedKeys.some(k => j.keys.includes(k))
      );
      if (running) return cloneJobView(running.view);
      throw new ConnectError("The selected histories are being checked.", Code.Aborted);
    }

    if (request) this.#pendingRequests.add(request.id);
    for (const k of unique) this.#reservedKeys.add(k);
    try {
      const scan = await scanImportableSessions({
        ...this.#existingSourceKeys(),
        includePreviouslyRun: true,
        homeDir: this.#homeDir,
        env: this.#env,
        platform: this.#platform,
        jokoPaths: this.#jokoPaths,
        ...(this.#adapters ? { adapters: this.#adapters } : {}),
        now: this.#now(),
        signal: admission.signal
      });
      // Scanning can outlive a paired connection or the native turn that requested it.
      // A committed batch belongs to the host and resumes independently after restart.
      assertAdmission();
      const now = this.#now();
      const items: ImportItemView[] = unique.map((key) => {
        const already = this.#liveImport(key);
        const found = scan.byKey.get(key);
        if (already) {
          return {
            key,
            source: already.source,
            title: found?.candidate.title ?? key,
            status: already.status,
            step: null,
            messagesWritten: 0,
            mode: already.mode,
            harness: already.harness,
            harnessLabel: already.harnessLabel,
            issue: already.issue,
            sessionId: already.sessionId
          };
        }
        const sourceId = (found?.session.source ?? key.split(":")[0]) as ImportSourceId;
        if (!found) {
          return {
            key,
            source: sourceId,
            title: key,
            status: "failed",
            step: null,
            messagesWritten: 0,
            mode: null,
            harness: null,
            harnessLabel: null,
            issue: "not-found",
            sessionId: null
          };
        }
        if (found.session.unsupportedVersion) {
          return {
            key,
            source: sourceId,
            title: found.candidate.title,
            status: "failed",
            step: null,
            messagesWritten: 0,
            mode: null,
            harness: null,
            harnessLabel: null,
            issue: "unsupported-version",
            sessionId: null
          };
        }
        return {
          key,
          source: sourceId,
          title: found.candidate.title,
          status: "queued",
          step: null,
          messagesWritten: 0,
          mode: null,
          harness: null,
          harnessLabel: null,
          issue: null,
          sessionId: null
        };
      });
      const hasWork = items.some(item => item.status === "queued");
      const view: ImportJobView = {
        requestId: request?.id ?? randomUUID(),
        status: hasWork ? "running" : "done",
        items,
        startedAt: now,
        finishedAt: hasWork ? null : now
      };
      const job = { keys: unique, view, requestDeviceId: request?.deviceId };
      this.#persistJob(job, true);
      if (hasWork) this.#launchJob(job, scan.byKey);
      return cloneJobView(view);
    } finally {
      if (request) this.#pendingRequests.delete(request.id);
      for (const k of unique) this.#reservedKeys.delete(k);
    }
  }

  cancel(requestId: string): { readonly cancelled: boolean; readonly job: ImportJobView | null } {
    const job = this.#jobs.get(requestId);
    if (!job || job.view.status !== "running") {
      return { cancelled: false, job: this.getJob(requestId) };
    }
    const cancelled = cloneJobView(job.view);
    cancelled.status = "cancelled";
    cancelled.finishedAt = this.#now();
    for (const item of cancelled.items) {
      if (item.status === "queued" || item.status === "running") {
        item.status = "cancelled";
        item.step = null;
        item.sessionId = null;
        item.issue = null;
      }
    }
    // Workers may still hold their old item during cleanup. Publish only the durable snapshot.
    this.#persistJob({ ...job, view: cancelled }, true);
    job.view = cancelled;
    job.controller.abort();
    this.#emit(job.view);
    return { cancelled: true, job: cloneJobView(job.view) };
  }

  async relocateImportedSession(sessionId: string, rawWorkingDir: string, options?: {
    readonly signal: AbortSignal;
    readonly assertCurrent: () => void;
  }): Promise<{
    readonly sessionId: string;
    readonly targetId: string;
    readonly workingDir: string;
  }> {
    const trimmed = rawWorkingDir.trim();
    if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed)) {
      throw new Error("A valid absolute local directory path is required.");
    }
    const directory = await resolveImportDirectory(trimmed, options?.signal);
    options?.signal.throwIfAborted();
    options?.assertCurrent();
    if (this.#disposed) throw new Error("The import manager is no longer available.");
    if (directory.exists === false) throw new Error("The selected directory does not exist on this computer.");
    if (!directory.path) throw new Error("The selected directory could not be verified on this computer.");
    const realDir = normalizeWorkingDirForStorage(directory.path) ?? directory.path;
    const record = this.#findImportRecordBySession(sessionId);
    if (!record) {
      throw new Error("The specified task is not an imported external session.");
    }
    const session = this.#store.findSession(sessionId);
    if (!session || session.descriptor.deletedAt !== undefined) {
      throw new Error("The imported task is no longer available.");
    }
    const destTarget = this.#ensureLocalTarget(session.descriptor.backendId, realDir, false);
    const nextGeneration = session.descriptor.binding.generation + 1;
    const nextBinding: NativeSessionBinding = {
      ...session.descriptor.binding,
      generation: nextGeneration
    };
    if (session.descriptor.targetId !== destTarget.descriptor.id) {
      this.#store.relocateSessionTarget({
        sessionId,
        expectedRevision: session.revision,
        expectedGeneration: session.descriptor.binding.generation,
        targetId: destTarget.descriptor.id,
        projectId: destTarget.descriptor.id,
        binding: nextBinding,
        movedAt: this.#now()
      });
      const existingHandoff = this.#store.findSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId)?.value;
      if (existingHandoff !== undefined) {
        try {
          const parsed = readRuntimeHandoffRecord(existingHandoff);
          if (parsed.injection) {
            this.#store.setSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId, {
              ...parsed,
              generation: nextGeneration,
              injection: { ...parsed.injection, generation: nextGeneration, binding: nextBinding }
            }, this.#now());
          }
        } catch {
          // Leave malformed handoff untouched.
        }
      }
    }
    const updatedRecord: StoredImportRecord = {
      ...record,
      originalCwd: realDir,
      status: "ready",
      issue: null
    };
    this.#store.setSetting("service", IMPORT_RECORDS_OWNER, record.key, updatedRecord, this.#now());
    for (const job of this.#jobs.values()) {
      const item = job.view.items.find(i => i.sessionId === sessionId);
      if (item) {
        item.status = "ready";
        item.issue = null;
        this.#persistJob(job);
        this.#emit(job.view);
      }
    }
    for (const saved of this.#readPersistedJobs()) {
      if (this.#jobs.has(saved.view.requestId)) continue;
      const item = saved.view.items.find(i => i.sessionId === sessionId);
      if (item && (item.status !== "ready" || item.issue !== null)) {
        item.status = "ready";
        item.issue = null;
        this.#persistJob(saved);
      }
    }
    return { sessionId, targetId: destTarget.descriptor.id, workingDir: realDir };
  }

  #launchJob(
    saved: StoredImportJob,
    preScanned?: ReadonlyMap<string, { readonly candidate: ImportCandidate; readonly session: SourceSession }>
  ): void {
    const controller = new AbortController();
    const job: ActiveJob = {
      ...saved,
      controller,
      done: Promise.resolve()
    };
    this.#jobs.set(job.view.requestId, job);
    const run = this.#runJob(job, preScanned).catch(() => undefined);
    (job as { done: Promise<void> }).done = run;
  }

  async #runJob(
    job: ActiveJob,
    preScanned?: ReadonlyMap<string, { readonly candidate: ImportCandidate; readonly session: SourceSession }>
  ): Promise<void> {
    let byKey = preScanned;
    if (!byKey && job.view.items.some(item => item.status === "queued" || item.status === "running")) {
      try {
        const scanned = await scanImportableSessions({
          ...this.#existingSourceKeys(),
          includePreviouslyRun: true,
          homeDir: this.#homeDir,
          env: this.#env,
          platform: this.#platform,
          jokoPaths: this.#jokoPaths,
          ...(this.#adapters ? { adapters: this.#adapters } : {}),
          now: this.#now(),
          signal: job.controller.signal
        });
        byKey = scanned.byKey;
      } catch {
        byKey = new Map();
      }
    }
    byKey ??= new Map();
    const queue = job.keys.filter((key) => {
      const item = job.view.items.find(i => i.key === key);
      if (!item || (item.status !== "queued" && item.status !== "running")) return false;
      if (!byKey!.has(key)) {
        item.status = "failed";
        item.issue = "not-found";
        item.step = null;
        return false;
      }
      return true;
    });
    const probes = Array.from({ length: Math.min(IMPORT_CONCURRENCY, queue.length) }, () => new DirectoryProbe(job.controller.signal));
    const workers = probes.map(async probe => {
      for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
        const item = job.view.items.find(i => i.key === key);
        if (!item) continue;
        if (this.#disposed || job.controller.signal.aborted) {
          item.status = "cancelled";
          item.step = null;
          continue;
        }
        const entry = byKey!.get(key);
        if (!entry) {
          item.status = "failed";
          item.issue = "not-found";
          item.step = null;
          continue;
        }
        await this.#importOne(job, item, entry.session, entry.candidate, probe);
      }
    });
    try { await Promise.all(workers); }
    finally { for (const probe of probes) probe.close(); }
    if (this.#disposed || job.view.status === "cancelled") return;
    for (const item of job.view.items) {
      if (item.status === "queued" || item.status === "running") {
        item.status = job.controller.signal.aborted ? "cancelled" : "failed";
        item.step = null;
      }
    }
    job.view.status = job.controller.signal.aborted ? "cancelled" : "done";
    job.view.finishedAt = this.#now();
    this.#persistJob(job);
    this.#emit(job.view);
  }

  #resolveBackend(adapter: SourceAdapter): {
    readonly backend: StoredBackend;
    readonly harness: ImportTargetHarness;
    readonly harnessLabel: string;
    readonly nativeMatch: boolean;
  } | undefined {
    const usable = this.#store.listBackends().filter(b => isLocalUsableBackend(b, this.#isBackendEnabled));
    if (usable.length === 0) return undefined;

    if (adapter.native) {
      const exact = usable.find(b => nativeHarnessForBackend(b) === adapter.native);
      if (exact) {
        return { backend: exact, harness: adapter.native, harnessLabel: exact.descriptor.displayName, nativeMatch: true };
      }
    }
    if (adapter.preferredPluginEngine) {
      const needle = adapter.preferredPluginEngine;
      const plugin = usable.find(b => b.descriptor.adapterKind === ACP_ENGINE_KIND
        && `${b.descriptor.id} ${b.descriptor.displayName}`.toLowerCase().includes(needle));
      if (plugin) {
        return { backend: plugin, harness: "acp", harnessLabel: plugin.descriptor.displayName, nativeMatch: false };
      }
    }
    const preferredOrder: readonly NativeHarness[] = ["pi", "claude", "codex"];
    for (const h of preferredOrder) {
      const candidate = usable.find(b => nativeHarnessForBackend(b) === h);
      if (candidate) {
        return { backend: candidate, harness: h, harnessLabel: candidate.descriptor.displayName, nativeMatch: false };
      }
    }
    const fallback = usable[0]!;
    const harness: ImportTargetHarness = nativeHarnessForBackend(fallback) ?? "acp";
    return { backend: fallback, harness, harnessLabel: fallback.descriptor.displayName, nativeMatch: false };
  }

  #ensureLocalTarget(backendId: string, workspaceRoot: string, dialogue: boolean): StoredTarget {
    const existing = this.#store.listTargets().find((t) => {
      const meta = t.metadata as Record<string, unknown> | undefined;
      const active = (meta?.["state"] === undefined || meta?.["state"] === "active") && meta?.["deletedAt"] === undefined;
      return active && t.descriptor.backendId === backendId && t.descriptor.remoteWorkspace === undefined
        && normalizeWorkingDirForStorage(t.descriptor.workspaceRoot) === workspaceRoot;
    });
    if (existing) return existing;
    const now = this.#now();
    const id = importedTargetId(backendId, workspaceRoot);
    const displayName = dialogue ? "Dialogue" : (basename(workspaceRoot) || workspaceRoot);
    return this.#store.upsertTarget({
      id,
      backendId,
      displayName,
      workspaceRoot,
      managed: dialogue,
      trusted: true
    }, dialogue ? { kind: "dialogue" } : {}, now);
  }

  async #stageImportImage(image: NormalizedImage, target: StoredTarget | undefined, index: string, signal: AbortSignal,
    verifyDirectory: () => Promise<void>): Promise<StagedImportImage | undefined> {
    const images = this.#images;
    if (!images) return undefined;
    signal.throwIfAborted();
    const declaredMime = image.mimeType.trim().toLowerCase();
    const mimeType = declaredMime === "image/jpg" ? "image/jpeg" : declaredMime;
    const extension = IMPORT_IMAGE_EXTENSIONS.get(mimeType);
    if (!extension) return undefined;
    const maximumBytes = Math.min(IMPORT_IMAGE_LIMIT, images.artifacts.maximumBlobBytes);
    let bytes: Uint8Array;
    let fileName = `imported-image-${index}.${extension}`;
    let assertProjectCurrent: (() => void) | undefined;
    const assertCurrent = () => { signal.throwIfAborted(); assertProjectCurrent?.(); };
    if (image.base64Data) {
      const base64 = image.base64Data.replace(/\s/gu, "");
      if (base64.length > 4 * Math.ceil(maximumBytes / 3)) return undefined;
      const decoded = Buffer.from(base64, "base64");
      if (decoded.toString("base64").replace(/=+$/u, "") !== base64.replace(/={1,2}$/u, "")) return undefined;
      bytes = decoded;
    } else {
      const path = image.filePath, root = target?.descriptor.workspaceRoot;
      if (!path || !isAbsolute(path) || !root || !target || !isWithin(path, root)) return undefined;
      const childPath = relative(root, path);
      if (childPath === "") return undefined;
      assertProjectCurrent = () => {
        if (this.#store.findTarget(target.descriptor.id)?.revision !== target.revision) throw new Error("The imported image project changed.");
      };
      await verifyDirectory();
      assertCurrent();
      try {
        bytes = await images.readWorkspaceFile({ id: target.descriptor.id, root }, childPath.split(sep).join("/"), maximumBytes, { signal, assertCurrent });
      } catch {
        signal.throwIfAborted();
        return undefined;
      }
      await verifyDirectory();
      assertCurrent();
      fileName = basename(path);
    }
    if (bytes.byteLength < 1 || bytes.byteLength > maximumBytes || sniffMediaMime(bytes) !== mimeType) return undefined;
    const artifact = await images.artifacts.ingestBytes(bytes, { fileName, mimeType, distinctRecord: true,
      expiresAt: Date.now() + IMPORT_IMAGE_EXPIRY_MS, assertCurrent });
    return { blob: this.#store.getArtifact(artifact.id).blob, ...(assertProjectCurrent && { assertProjectCurrent }) };
  }

  async #importOne(
    job: ActiveJob,
    item: ImportItemView,
    source: SourceSession,
    candidate: ImportCandidate,
    probe: DirectoryProbe
  ): Promise<void> {
    const adapter = this.#adapters?.find(a => a.id === source.source) ?? adapterFor(source.source);
    if (!adapter) {
      item.status = "failed";
      item.issue = "read-failed";
      item.step = null;
      this.#persistJob(job);
      this.#emit(job.view);
      return;
    }
    if (source.unsupportedVersion) {
      item.status = "failed";
      item.issue = "unsupported-version";
      item.step = null;
      this.#persistJob(job);
      this.#emit(job.view);
      return;
    }

    const existingLive = this.#liveImport(item.key);
    if (existingLive) {
      item.status = existingLive.status;
      item.issue = existingLive.issue;
      item.mode = existingLive.mode;
      item.harness = existingLive.harness;
      item.harnessLabel = existingLive.harnessLabel;
      item.sessionId = existingLive.sessionId;
      item.step = null;
      this.#persistJob(job);
      this.#emit(job.view);
      return;
    }

    const route = this.#resolveBackend(adapter);
    if (!route) {
      item.status = "failed";
      item.issue = "read-failed";
      item.step = null;
      this.#persistJob(job);
      this.#emit(job.view);
      return;
    }

    const signal = job.controller.signal;
    item.status = "running";
    item.step = "messages";
    item.harness = route.harness;
    item.harnessLabel = route.harnessLabel;
    this.#emit(job.view);

    const now = this.#now();
    const baseSessionId = stableId(`imp-${source.source}`, `${source.source}\0${source.sourceSessionId}`);
    const existingRow = this.#store.findSession(baseSessionId);
    const sessionId = existingRow && existingRow.descriptor.deletedAt !== undefined
      ? `${baseSessionId}-${now.toString(36)}`
      : baseSessionId;
    const stagedImages: StagedImportImage[] = [];
    let stagedNative: StagedExternalNativeImport | undefined;
    let adopted = false;

    try {
      const normalizedCwd = normalizeWorkingDirForStorage(source.cwd);
      const dialogue = candidate.dialogue || source.dialogue === true || normalizedCwd === null;
      const nativeSource = route.nativeMatch && this.#stageNativeHistory
        ? await captureExternalNativeSource(source, signal).catch(() => undefined) : undefined;
      signal.throwIfAborted();
      const checkSource = async () => {
        if (dialogue || !normalizedCwd) return;
        const result = await probe.inspect({ kind: "resolve", value: normalizedCwd, captureIdentity: !!this.#images }, true);
        signal.throwIfAborted();
        return { root: normalizeWorkingDirForStorage(result.path) ?? undefined, exists: result.exists, identity: result.identity };
      };
      // Only a project already trusted through the ordinary Target flow may supply file-backed images.
      const directory = this.#images ? await checkSource() : undefined;
      const imageRoot = directory?.identity ? directory.root : undefined;
      const verifyDirectory = async () => {
        const live = await checkSource();
        if (!directory?.identity || live?.root !== imageRoot || live?.identity !== directory.identity) {
          throw new Error("The imported image project changed.");
        }
      };
      const imageTarget = imageRoot === undefined ? undefined : this.#store.listTargets().find(target => {
        const meta = target.metadata as Record<string, unknown> | undefined;
        return target.descriptor.backendId === route.backend.descriptor.id && target.descriptor.remoteWorkspace === undefined
          && target.descriptor.trusted && normalizeWorkingDirForStorage(target.descriptor.workspaceRoot) === imageRoot
          && (typeof meta?.["workspaceId"] === "string" || target.descriptor.id !== importedTargetId(target.descriptor.backendId, imageRoot))
          && (meta?.["state"] === undefined || meta["state"] === "active") && meta?.["deletedAt"] === undefined;
      });
      const messages: NormalizedMessage[] = [];
      const payloads: Array<{ readonly payload: EventPayload; readonly emittedAt: number }> = [];
      for await (const msg of adapter.parse(source, {
        jokoSessionId: sessionId,
        signal,
        maxToolResultBytes: MAX_TOOL_RESULT_DISPLAY_BYTES
      })) {
        if (signal.aborted || this.#disposed) throw new Error("cancelled");
        const { images, ...message } = msg;
        messages.push(message);
        const attachments: StagedImportImage[] = [];
        if (msg.role === "user" && this.#images) {
          for (const [imageIndex, image] of (images ?? []).entries()) {
            const staged = await this.#stageImportImage(image, imageTarget, `${messages.length}-${imageIndex + 1}`, signal, verifyDirectory);
            if (staged) { stagedImages.push(staged); attachments.push(staged); }
          }
        }
        const payload = normalizedMessageToEventPayload(message, payloads.length, MAX_TOOL_RESULT_DISPLAY_BYTES, attachments);
        if (payload) {
          payloads.push({ payload, emittedAt: Number.isFinite(msg.createdAt) && msg.createdAt > 0 ? msg.createdAt : now });
          item.messagesWritten = payloads.length;
          if (payloads.length % 25 === 0) this.#emit(job.view);
        }
      }
      if (signal.aborted || this.#disposed) throw new Error("cancelled");
      if (payloads.length === 0) {
        item.status = "failed";
        item.issue = "empty";
        item.step = null;
        this.#persistJob(job);
        this.#emit(job.view);
        return;
      }

      item.step = "verify";
      this.#emit(job.view);

      const checked = await checkSource();
      signal.throwIfAborted();
      if (this.#disposed) throw new Error("cancelled");
      const sourceRoot = checked?.root;
      const attachedFiles = stagedImages.some(image => image.assertProjectCurrent);
      if (attachedFiles && (!directory?.identity || checked?.identity !== directory.identity || sourceRoot !== imageRoot)) {
        throw new Error("The imported image project changed.");
      }
      const needsDirectory = !dialogue && sourceRoot === undefined;

      let targetWorkspaceRoot: string;
      if (sourceRoot !== undefined) {
        targetWorkspaceRoot = sourceRoot;
      } else {
        targetWorkspaceRoot = join(this.#dataDirectory, "imported-dialogue", route.backend.descriptor.id);
        mkdirSync(targetWorkspaceRoot, { recursive: true });
      }
      const target = this.#ensureLocalTarget(route.backend.descriptor.id, targetWorkspaceRoot, dialogue || needsDirectory);

      const firstModel = route.backend.descriptor.models.find(m => m.defaultVisible !== false) ?? route.backend.descriptor.models[0];
      const selectedNative = route.nativeMatch && !needsDirectory;
      if (selectedNative && nativeSource && this.#stageNativeHistory) {
        item.step = "copy";
        this.#emit(job.view);
        try {
          stagedNative = await this.#stageNativeHistory({ sessionId, originalNativeId: source.sourceSessionId,
            backendGeneration: route.backend.descriptor.instanceGeneration, target, ...await nativeSource.read(), signal,
            ...(firstModel ? { modelSelection: { providerId: firstModel.providerId, modelId: firstModel.modelId } } : {}) });
          await nativeSource.assertCurrent();
          if (!this.#isBackendEnabled(route.backend.descriptor.id)) throw new Error("The destination Backend was disabled.");
          stagedNative?.assertCurrent();
        } catch (error) {
          await stagedNative?.release(false);
          stagedNative = undefined;
          signal.throwIfAborted();
          if (error instanceof Error && /ENOSPC/u.test(error.message)) throw error;
        }
        item.step = "verify";
        this.#emit(job.view);
      }
      const mode = stagedNative === undefined ? "handoff" : "native";
      const binding: NativeSessionBinding = stagedNative?.binding ?? { opaqueRef: `import:${sessionId}`, generation: 1 };

      const title = repairImportedSessionTitle(candidate.title, messages, adapter.label);
      const handoffText = buildSessionHandoffContext(messages, {
        sourceLabel: adapter.label,
        title,
        cwd: normalizedCwd
      });

      const createdAt = source.createdAt > 0 ? source.createdAt : now;
      const updatedAt = Math.max(createdAt, source.updatedAt > 0 ? source.updatedAt : now);

      if (attachedFiles && selectedNative && nativeSource) await verifyDirectory();
      const completion = this.#store.transaction((store) => {
        signal.throwIfAborted();
        const recordReceipt = (record: StoredImportRecord) => {
          const receipt = { ...item, title, sessionId: record.sessionId, mode: record.mode, messagesWritten: payloads.length,
            status: record.status, issue: record.issue, step: null };
          // The job's original result must survive even if the source disappears before cleanup finishes.
          store.setSetting("service", IMPORT_JOBS_OWNER, job.view.requestId, { keys: job.keys, requestDeviceId: job.requestDeviceId,
            view: { ...job.view, items: job.view.items.map(other => other === item ? receipt : other) } }, this.#now());
          return receipt;
        };
        const raced = this.#liveImport(item.key);
        if (raced) return { adopted: false, receipt: recordReceipt(raced) };
        // A task can adopt the original native history while this copy is being parsed.
        const nativeKey = source.underlyingNativeKey ?? (adapter.native ? item.key : undefined);
        if (nativeKey && this.#existingSourceKeys(nativeKey).importedKeys.has(nativeKey)) {
          throw new Error("The native history was already adopted.");
        }
        stagedNative?.assertCurrent();
        for (const image of stagedImages) {
          if (image.assertProjectCurrent && sourceRoot !== imageRoot) throw new Error("The imported image project changed.");
          image.assertProjectCurrent?.();
        }
        store.createSession({
          id: sessionId,
          backendId: route.backend.descriptor.id,
          targetId: target.descriptor.id,
          ...(dialogue || needsDirectory ? {} : { projectId: target.descriptor.id }),
          title,
          binding,
          pinned: false,
          archived: source.archived,
          permissionMode: "ask",
          planMode: false,
          fastMode: false,
          ...(firstModel ? { providerId: firstModel.providerId, modelId: firstModel.modelId } : {}),
          createdAt,
          updatedAt
        }, { importedHistoryArtifacts: stagedImages.map(image => image.blob) });
        const eventOwner = { backendId: route.backend.descriptor.id, targetId: target.descriptor.id, sessionId, generation: binding.generation };
        const appendBoundary = (finished: boolean) => store.appendEventIfAbsent({
          ...eventOwner, id: `imp-${sessionId}-${finished ? "end" : "start"}`,
          emittedAt: finished ? payloads.at(-1)!.emittedAt + 1 : Math.max(1, payloads[0]!.emittedAt - 1),
          traceId: `external-import:${job.view.requestId}`,
          payload: { type: "external_history_import_boundary", sourceLabel: adapter.label, finished, nativeSession: mode === "native" }
        });
        appendBoundary(false);
        for (const [index, entry] of payloads.entries()) {
          store.appendEventIfAbsent({
            ...eventOwner,
            id: `imp-${sessionId}-${index}`,
            emittedAt: entry.emittedAt,
            traceId: `external-import:${job.view.requestId}:${index}`,
            payload: entry.payload,
            metadata: {
              namespace: "joko.external_import",
              fields: {
                source: source.source,
                sourceSessionId: source.sourceSessionId,
                mode,
                messageIndex: index
              }
            }
          });
        }
        appendBoundary(true);
        if (stagedNative) {
          store.setSetting("session", sessionId, EXTERNAL_IMPORT_NATIVE_PREFIX, {
            bindingFingerprint: nativeBindingFingerprint(binding.opaqueRef), entryIds: stagedNative.entryIds
          }, now);
        } else {
          store.retainExternalImportHistory(sessionId, now);
        }
        if (mode === "handoff" && handoffText.trim().length > 0) {
          store.setSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId, {
            format: 1,
            generation: binding.generation,
            parked: [],
            injection: {
              generation: binding.generation,
              binding,
              text: handoffText
            }
          }, now);
        }
        const record: StoredImportRecord = {
          key: item.key,
          ...(source.underlyingNativeKey ? { underlyingNativeKey: source.underlyingNativeKey } : {}),
          sessionId,
          source: source.source,
          sourceSessionId: source.sourceSessionId,
          originalCwd: normalizedCwd,
          mode,
          harness: route.harness,
          harnessLabel: route.harnessLabel,
          status: needsDirectory ? "action" : "ready",
          issue: needsDirectory ? (checked?.exists === false ? "missing-dir" : "directory-unconfirmed")
            : selectedNative && !stagedNative ? "native-unloadable" : null,
          importedAt: now
        };
        store.setSetting("service", IMPORT_RECORDS_OWNER, item.key, record, now);
        return { adopted: true, receipt: recordReceipt(record) };
      });

      adopted = completion.adopted;
      Object.assign(item, completion.receipt);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cancelled = signal.aborted || this.#disposed;
      item.status = cancelled ? "cancelled" : "failed";
      item.step = null;
      item.sessionId = null;
      item.issue = cancelled ? null : /ENOSPC/u.test(message) ? "disk-full" : "read-failed";
    } finally {
      await stagedNative?.release(adopted);
      if (!adopted && stagedImages.length > 0) this.#store.releaseArtifactStaging(stagedImages.map(image => image.blob.id));
      this.#persistJob(job);
      this.#emit(job.view);
    }
  }
}

function toProtoJob(view: ImportJobView): ExternalSessionImportJob {
  return create(ExternalSessionImportJobSchema, {
    requestId: view.requestId,
    status: view.status,
    startedAtMs: BigInt(view.startedAt),
    ...(view.finishedAt === null ? {} : { finishedAtMs: BigInt(view.finishedAt) }),
    items: view.items.map(item => create(ExternalSessionImportItemSchema, {
      key: item.key,
      source: item.source,
      title: item.title,
      status: item.status,
      ...(item.step === null ? {} : { step: item.step }),
      messagesWritten: item.messagesWritten,
      ...(item.mode === null ? {} : { mode: item.mode }),
      ...(item.harness === null ? {} : { harness: item.harness }),
      ...(item.harnessLabel ? { harnessLabel: item.harnessLabel } : {}),
      ...(item.issue === null ? {} : { issue: item.issue }),
      ...(item.sessionId === null ? {} : { sessionId: item.sessionId })
    }))
  });
}

export function createExternalSessionImportService(
  dependencies: {
    readonly manager: ExternalSessionImportManager;
    readonly connections: ConnectionManager;
    readonly store: OperationalStore;
  },
  shutdownSignal?: AbortSignal
): ServiceImpl<typeof ExternalSessionImportService> {
  const assertActiveEditor = (deviceId: string) => {
    const device = dependencies.store.getDevice(deviceId);
    if (device.state !== "active" || !["web", "desktop", "mobile"].includes(device.kind)) {
      throw new ConnectError("An active paired editor is required.", Code.PermissionDenied);
    }
  };
  const authenticate = (context: HandlerContext): string => {
    context.signal.throwIfAborted();
    try {
      const actor = dependencies.connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      assertActiveEditor(actor.deviceId);
      return actor.deviceId;
    } catch (error) {
      if (error instanceof ConnectionAuthenticationError) throw new ConnectError("An active connection is required.", Code.Unauthenticated);
      throw error;
    }
  };
  return {
    async scanExternalSessions(request, context) {
      authenticate(context);
      const scan = await dependencies.manager.scan({
        includeHidden: request.includeHidden,
        force: request.force,
        ...(request.source === undefined ? {} : { source: request.source }),
        ...(request.projectDir === undefined ? {} : { projectDir: request.projectDir }),
        ...(request.query === undefined ? {} : { query: request.query }),
        signal: context.signal
      });
      authenticate(context);
      return create(ScanExternalSessionsResponseSchema, {
        candidates: scan.candidates.map(c => create(ExternalSessionImportCandidateSchema, {
          key: c.key,
          source: c.source,
          sourceLabel: c.sourceLabel,
          sourceSessionId: c.sourceSessionId,
          title: c.title,
          ...(c.cwd === null ? {} : { cwd: c.cwd }),
          groupKey: c.groupKey,
          groupLabel: c.groupLabel,
          groupName: c.groupName,
          ...(c.groupPath === null ? {} : { groupPath: c.groupPath }),
          dialogue: c.dialogue,
          createdAtMs: BigInt(c.createdAt),
          updatedAtMs: BigInt(c.updatedAt),
          archived: c.archived,
          sizeBytes: BigInt(Math.max(0, Math.trunc(c.sizeBytes))),
          estimatedMessages: c.estimatedMessages,
          native: c.native,
          missingDir: c.missingDir === true,
          ...(c.missingDir === null ? { directoryUnconfirmed: true } : {}),
          ...(c.hidden === null ? {} : { hidden: c.hidden }),
          ...(c.unsupportedVersion === null ? {} : { unsupportedVersion: c.unsupportedVersion })
        })),
        hiddenCounts: create(ExternalSessionImportHiddenCountsSchema, scan.hiddenCounts),
        sources: scan.sources.map(s => create(ExternalSessionImportSourceSummarySchema, s)),
        sourceErrors: scan.sourceErrors.map(e => create(ExternalSessionImportSourceErrorSchema, e)),
        scannedAtMs: BigInt(scan.scannedAt)
      });
    },
    async startExternalSessionImport(request, context) {
      const deviceId = authenticate(context);
      try {
        const job = await dependencies.manager.start(request.keys, {
          request: request.requestId === undefined ? undefined : { id: request.requestId, deviceId },
          signal: context.signal, assertCurrent: () => {
            if (authenticate(context) !== deviceId) throw new ConnectError("The requesting device changed.", Code.PermissionDenied);
          }
        });
        authenticate(context);
        return create(StartExternalSessionImportResponseSchema, { job: toProtoJob(job) });
      } catch (error) {
        if (error instanceof ConnectError) throw error;
        authenticate(context);
        throw new ConnectError(error instanceof Error ? error.message : String(error), Code.InvalidArgument);
      }
    },
    getExternalSessionImportJob(request, context) {
      authenticate(context);
      const job = dependencies.manager.getJob(request.requestId ?? null);
      return create(GetExternalSessionImportJobResponseSchema, {
        ...(job ? { job: toProtoJob(job) } : {})
      });
    },
    cancelExternalSessionImport(request, context) {
      authenticate(context);
      if (!request.requestId.trim()) throw new ConnectError("request_id is required.", Code.InvalidArgument);
      const result = dependencies.manager.cancel(request.requestId.trim());
      return create(CancelExternalSessionImportResponseSchema, {
        cancelled: result.cancelled,
        ...(result.job ? { job: toProtoJob(result.job) } : {})
      });
    },
    async relocateExternalImportedSession(request, context) {
      const deviceId = authenticate(context);
      if (!request.sessionId.trim() || !request.workingDir.trim()) {
        throw new ConnectError("session_id and working_dir are required.", Code.InvalidArgument);
      }
      try {
        const result = await dependencies.manager.relocateImportedSession(request.sessionId.trim(), request.workingDir.trim(), {
          signal: context.signal,
          assertCurrent: () => {
            if (authenticate(context) !== deviceId) throw new ConnectError("The importing device changed.", Code.PermissionDenied);
          }
        });
        return create(RelocateExternalImportedSessionResponseSchema, result);
      } catch (error) {
        if (error instanceof ConnectError) throw error;
        if (context.signal.aborted) throw new ConnectError("Import relocation cancelled.", Code.Canceled);
        const message = error instanceof Error ? error.message : String(error);
        const code = message.includes("not an imported") || message.includes("no longer available")
          ? Code.NotFound
          : Code.InvalidArgument;
        throw new ConnectError(message, code);
      }
    },
    async *watchExternalSessionImport(request, context) {
      const deviceId = authenticate(context);
      const requestId = request.requestId.trim();
      if (!requestId) throw new ConnectError("request_id is required.", Code.InvalidArgument);
      const initial = dependencies.manager.getJob(requestId);
      if (!initial) throw new ConnectError("Import job not found.", Code.NotFound);
      const queue: ImportJobView[] = [];
      let wake: (() => void) | undefined;
      const notify = () => { const resolve = wake; wake = undefined; resolve?.(); };
      const unsubscribe = dependencies.manager.subscribeJob(requestId, (next) => {
        queue.push(next);
        notify();
      });
      const unsubscribeRevoked = typeof dependencies.connections.onDeviceRevoked === "function"
        ? dependencies.connections.onDeviceRevoked(deviceId, notify)
        : () => {};
      const onAbort = () => notify();
      context.signal.addEventListener("abort", onAbort, { once: true });
      shutdownSignal?.addEventListener("abort", onAbort, { once: true });
      try {
        yield create(WatchExternalSessionImportResponseSchema, { job: toProtoJob(initial) });
        if (initial.status !== "running") return;
        while (!context.signal.aborted && !shutdownSignal?.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => { wake = resolve; });
            if (context.signal.aborted || shutdownSignal?.aborted) break;
          }
          if (!queue.length) authenticate(context);
          while (queue.length > 0) {
            authenticate(context);
            const next = queue.shift()!;
            yield create(WatchExternalSessionImportResponseSchema, { job: toProtoJob(next) });
            if (next.status !== "running") return;
          }
        }
      } finally {
        unsubscribe();
        unsubscribeRevoked();
        context.signal.removeEventListener("abort", onAbort);
        shutdownSignal?.removeEventListener("abort", onAbort);
      }
    }
  };
}
