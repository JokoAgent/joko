import { createHash, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, posix, relative, sep, win32 } from "node:path";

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
  projectDirectoryLabel,
  type AppDefaultModelRouteValue,
  type ExternalSessionImportJob
} from "@joko/contracts";
import type { BackendDescriptor, BlobRef, EventPayload, MessageBlock, NativeSessionBinding, ProviderModel } from "@joko/core";
import { isWithin } from "@joko/core/policy";
import {
  EXTERNAL_IMPORT_NATIVE_PREFIX,
  OperationalStore,
  SESSION_RUNTIME_HANDOFF_SCOPE,
  readRuntimeHandoffRecord,
  type ConnectionRecord,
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
import { assertCanonicalDirectory, moveManagedWorkspaceToTrash, sameDirectory } from "./managed-workspace-trash.js";
import { prepareManagedDialogue, type ManagedDialogues } from "./session-helper-peer-dialogue.js";
import { isAntigravityProviderId } from "./session-runtime-recovery.js";
import type { SessionHost } from "./session-host.js";
import { nativeBindingFingerprint } from "./native-state-observation.js";

const IMPORT_RECORDS_OWNER = "external-session-import-records";
const IMPORT_JOBS_OWNER = "external-session-import-jobs";
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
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

interface ImportRelocation {
  readonly sessionId: string;
  readonly requestId: string;
  readonly targetId: string;
  readonly workingDir: string;
}

interface StoredImportRecord {
  readonly waitingWorkspace?: {
    readonly targetId: string;
    readonly workspaceId: string;
    readonly directory: Awaited<ReturnType<typeof assertCanonicalDirectory>>;
    readonly piTranscriptSha256?: string;
  };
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
  readonly destinations: Omit<ManagedDialogues, "workspaces"> & {
    readonly workspaces: () => Pick<WorkspaceService, "register" | "unregister" | "registerImportedProject" | "prepareTrustChange"> | undefined;
    readonly validate: SessionHost["validateTarget"];
    readonly models: (backend: BackendDescriptor) => readonly ProviderModel[];
  };
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly jokoPaths?: JokoPaths;
  readonly classifyEnv?: ClassifyEnv;
  readonly adapters?: readonly SourceAdapter[];
  readonly now?: () => number;
  readonly isBackendEnabled?: (backendId: string) => boolean;
  readonly defaultModel?: () => AppDefaultModelRouteValue | undefined;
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
  if (kind === "claude-agent-sdk-stdio" || kind === "claude-code") return "claude";
  if (kind === "codex" || kind === "pi") return kind;
  return undefined;
}

function preferredEngine(preferred: SourceAdapter["preferredPluginEngine"], backend: BackendDescriptor, providerId: string) {
  const identities = [backend.id, backend.displayName, providerId];
  if (preferred === "antigravity") return identities.some(isAntigravityProviderId);
  return preferred === "deepseek" && identities.some(id => /deepseek|(?:^|[:_-])dsh(?:$|[:_-])/iu.test(id));
}

function isLocalUsableBackend(backend: StoredBackend, isEnabled: (id: string) => boolean): boolean {
  const d = backend.descriptor;
  if (!isEnabled(d.id)) return false;
  if (d.health === "unavailable" || !["installed", "update_available"].includes(d.installationState)) return false;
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
  readonly #destinations: ExternalSessionImportManagerOptions["destinations"];
  readonly #homeDir: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #jokoPaths: JokoPaths;
  readonly #classifyEnv?: ClassifyEnv;
  readonly #adapters?: readonly SourceAdapter[];
  readonly #now: () => number;
  readonly #isBackendEnabled: (backendId: string) => boolean;
  readonly #defaultModel?: ExternalSessionImportManagerOptions["defaultModel"];
  readonly #images?: ExternalSessionImportManagerOptions["images"];
  readonly #stageNativeHistory?: ExternalSessionImportManagerOptions["stageNativeHistory"];
  readonly #jobs = new Map<string, ActiveJob>();
  readonly #reservedKeys = new Set<string>();
  readonly #pendingRequests = new Set<string>();
  readonly #relocating = new Set<string>();
  readonly #listeners = new Map<string, Set<(view: ImportJobView) => void>>();
  #recovered = false;
  #disposed = false;

  constructor(options: ExternalSessionImportManagerOptions) {
    this.#store = options.store;
    this.#destinations = options.destinations;
    this.#defaultModel = options.defaultModel;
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
    for (const saved of this.#readPersistedJobs()) {
      if (this.#jobs.has(saved.view.requestId)) continue;
      if (saved.view.status !== "running") {
        if (saved.view.finishedAt !== null && now - saved.view.finishedAt > IMPORT_JOB_RETENTION_MS) {
          this.#store.deleteSetting("service", IMPORT_JOBS_OWNER, saved.view.requestId);
        }
        continue;
      }
      // Each accepted item commits its receipt with its Session and events. Only
      // unfinished work needs the source again, even if cleanup was interrupted.
      const resumed = { ...saved, view: cloneJobView(saved.view) };
      for (const item of resumed.view.items) {
        if (item.status === "running") {
          item.status = "queued";
          item.step = null;
          item.messagesWritten = 0;
        }
      }
      this.#persistJob(resumed);
      this.#launchJob(resumed);
    }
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
      if (!REQUEST_ID.test(request.id)) {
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

  async relocateImportedSession(sessionId: string, rawWorkingDir: string, options: {
    readonly connection: ConnectionRecord;
    readonly requestId: string;
    readonly trustNewProject: boolean;
    readonly signal: AbortSignal;
    readonly assertCurrent: () => void;
  }): Promise<ImportRelocation> {
    const { requestId, connection, trustNewProject, signal } = options;
    const requested = process.platform === "win32" ? rawWorkingDir.trim() : rawWorkingDir;
    if (!REQUEST_ID.test(requestId) || !requested || requested.includes("\0") || !isAbsolute(requested)) {
      throw new ConnectError("An original request ID and absolute local directory are required.", Code.InvalidArgument);
    }
    const guard = () => {
      signal.throwIfAborted();
      options.assertCurrent();
      if (this.#disposed) throw new ConnectError("Import is unavailable.", Code.Unavailable);
    };
    guard();
    if (this.#relocating.has(sessionId)) throw new ConnectError("This task is already changing folders.", Code.Aborted);
    const claim = this.#store.claimAuthorizedDeferredEffectOperation<ImportRelocation>(connection.id, connection.authKeyDigest, {
      id: requestId, kind: "relocate_external_import", body: { sessionId, workingDir: requested, trustNewProject }
    });
    if (!claim.claimed) return claim.value;
    this.#relocating.add(sessionId);
    let staged: StagedExternalNativeImport | undefined;
    let discardRegistration: (() => void) | undefined;
    let committed = false;
    try {
      const record = this.#findImportRecordBySession(sessionId);
      if (!record) throw new ConnectError("The specified task is not an imported external session.", Code.NotFound);
      const session = this.#store.getSession(sessionId);
      const { backendId, binding, targetId } = session.descriptor;
      const waiting = record.waitingWorkspace;
      const handoff = this.#store.findSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId);
      if (record.status !== "action" || record.mode !== "handoff" || !waiting || waiting.targetId !== targetId
        || session.descriptor.deletedAt !== undefined || session.descriptor.archived || session.descriptor.hidden
        || binding.opaqueRef !== "import:" + sessionId || !handoff
        || this.#store.listRuns({ sessionId, limit: 1 }).length || this.#store.sessionTargetRelocationBlocker(sessionId)) {
        throw new ConnectError("Only an unused import awaiting a folder can be relocated.", Code.FailedPrecondition);
      }
      const parsed = readRuntimeHandoffRecord(handoff.value);
      const injection = parsed.injection;
      if (!injection || parsed.pending || parsed.parked.length || injection.prepared || injection.queueItemId
        || injection.binding.opaqueRef !== binding.opaqueRef || injection.generation !== binding.generation) {
        throw new ConnectError("The imported history has already changed.", Code.FailedPrecondition);
      }
      const original = this.#store.getTarget(targetId);
      const backendGeneration = this.#store.getBackend(backendId).descriptor.instanceGeneration;
      const checkTask = () => {
        guard();
        const backend = this.#store.getBackend(backendId);
        if (!isLocalUsableBackend(backend, this.#isBackendEnabled) || backend.descriptor.instanceGeneration !== backendGeneration
          || this.#store.getSession(sessionId).revision !== session.revision
          || this.#store.getTarget(targetId).revision !== original.revision
          || this.#store.findSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId)?.revision !== handoff.revision
          || this.#liveImport(record.key)?.sessionId !== sessionId) {
          throw new ConnectError("The imported task or Backend changed.", Code.FailedPrecondition);
        }
      };
      checkTask();
      const resolved = await resolveImportDirectory(requested, signal);
      checkTask();
      const path = resolved.path;
      if (!path) throw new ConnectError("The selected directory could not be verified on this computer.", Code.InvalidArgument);
      const workingDir = normalizeWorkingDirForStorage(path)!;
      const project = this.#findProject(backendId, workingDir);
      if (project ? !project.descriptor.trusted : !trustNewProject) {
        throw new ConnectError("Review project trust before choosing this folder.", Code.PermissionDenied);
      }
      if (!project && (!isWithin(requested, path) || !isWithin(path, requested))) {
        throw new ConnectError("Confirm the project's canonical directory without a link or alias.", Code.InvalidArgument);
      }
      const target = project?.descriptor ?? { id: importedTargetId(backendId, workingDir), backendId,
        displayName: projectDirectoryLabel(basename(path) || path), workspaceRoot: path, managed: false, trusted: true };
      const workspaces = this.#destinations.workspaces();
      if (!workspaces) throw new ConnectError("The workspace service is unavailable.", Code.Unavailable);
      const checkTarget = () => {
        checkTask();
        if (this.#destinations.workspaces() !== workspaces || this.#findProject(backendId, workingDir)?.revision !== project?.revision) {
          throw new ConnectError("The selected project changed.", Code.FailedPrecondition);
        }
      };
      const identity = await assertCanonicalDirectory(path, "Import destination");
      const verifyTarget = async () => {
        if (!sameDirectory(identity, await assertCanonicalDirectory(path, "Import destination"))) {
          throw new ConnectError("The selected directory changed during import.", Code.FailedPrecondition);
        }
        checkTarget();
      };
      checkTarget();
      const workspaceId = "workspace-" + randomUUID();
      let publish = <T>(commit: () => T): T => commit();
      if (!project) {
        await this.#destinations.validate(target);
        await verifyTarget();
        discardRegistration = () => workspaces.unregister(workspaceId);
        const registration = await workspaces.register({ id: workspaceId, root: path, displayName: target.displayName, trusted: false });
        if (registration.root !== path) throw new Error("The new project directory changed.");
        publish = await workspaces.prepareTrustChange(registration, true);
        checkTarget();
      }
      const generation = binding.generation + 1;
      if (waiting.piTranscriptSha256) {
        const adapter = this.#adapters?.find(a => a.id === "pi") ?? adapterFor("pi");
        if (!adapter || !this.#stageNativeHistory) throw new Error("Pi history import is unavailable.");
        const found = await adapter.scan({ homeDir: this.#homeDir, env: this.#env, platform: this.#platform,
          jokoPaths: this.#jokoPaths, signal });
        checkTarget();
        const matches = found.sessions.filter(s => s.source === "pi" && s.sourceSessionId === record.sourceSessionId);
        const source = matches.length === 1 ? await captureExternalNativeSource(matches[0]!, signal) : undefined;
        const transcript = await source?.read();
        if (!source || !transcript || createHash("sha256").update(transcript.bytes).digest("hex") !== waiting.piTranscriptSha256) {
          throw new ConnectError("The original Pi history changed or is no longer available.", Code.FailedPrecondition);
        }
        await verifyTarget();
        staged = await this.#stageNativeHistory({ sessionId, generation, backendGeneration, originalNativeId: record.sourceSessionId,
          target, targetRevision: project?.revision, ...transcript, signal });
        if (!staged || staged.binding.generation !== generation) throw new Error("Pi did not confirm the relocated history.");
        await source.assertCurrent();
      }
      const oldRoot = original.descriptor.workspaceRoot;
      const retireEmpty = original.descriptor.managed
        && (original.metadata as { workspaceId?: unknown })?.workspaceId === waiting.workspaceId
        && await assertCanonicalDirectory(oldRoot, "Temporary import workspace").then(async current =>
          sameDirectory(current, waiting.directory) && !(await readdir(oldRoot)).length).catch(() => false);
      await verifyTarget();
      const mode = staged ? "native" : "handoff";
      const nextBinding = staged?.binding ?? { ...binding, generation };
      const notify: ActiveJob[] = [];
      let retired = false;
      const movedAt = this.#now();
      const completion = publish(() => this.#store.completeAuthorizedDeferredEffectOperation<ImportRelocation>(
        connection.id, connection.authKeyDigest, requestId, claim.operation.bodyHash, store => {
          checkTarget();
          staged?.assertCurrent();
          if (!project) store.upsertTarget(target, { workspaceId }, movedAt);
          store.relocateSessionTarget({ sessionId, expectedRevision: session.revision, expectedGeneration: binding.generation,
            targetId: target.id, projectId: target.id, binding: nextBinding, movedAt,
            ...(staged ? { externalImportEntryIds: staged.entryIds } : {}) });
          if (staged) {
            store.deleteSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId);
          } else {
            store.setSetting("service", SESSION_RUNTIME_HANDOFF_SCOPE, sessionId, {
              ...parsed, generation, injection: { ...injection, generation, binding: nextBinding }
            }, movedAt);
          }
          if (retireEmpty && !store.listSessions({ targetId, includeArchived: true, includeDeleted: true, excludeHidden: false }).length) {
            store.upsertTarget({ ...original.descriptor, trusted: false }, { workspaceId: waiting.workspaceId,
              state: "archived", deletedAt: movedAt, deletionOperationId: requestId, deletionReason: "Import folder selected" });
            retired = true;
          }
          const updated: StoredImportRecord = { ...record, waitingWorkspace: undefined, originalCwd: workingDir,
            mode, status: "ready", issue: null };
          store.setSetting("service", IMPORT_RECORDS_OWNER, record.key, updated, movedAt);
          // Update every receipt, including duplicates and batches restored after restart.
          for (const saved of this.#readPersistedJobs()) {
            const active = this.#jobs.get(saved.view.requestId);
            const view = cloneJobView(active?.view ?? saved.view);
            const item = view.items.find(row => row.sessionId === sessionId);
            if (!item) continue;
            Object.assign(item, { status: "ready", issue: null, mode });
            this.#persistJob({ ...saved, view }, true);
            if (active) notify.push(active);
          }
          return { sessionId, requestId, targetId: target.id, workingDir };
        }));
      committed = true;
      for (const job of notify) {
        const item = job.view.items.find(row => row.sessionId === sessionId);
        if (item) Object.assign(item, { status: "ready", issue: null, mode });
        this.#emit(job.view);
      }
      if (retired) {
        workspaces.unregister(waiting.workspaceId);
        try {
          await moveManagedWorkspaceToTrash({ managedRoot: this.#destinations.root, workspaceRoot: oldRoot,
            targetId, operationId: requestId, beforeMove: current => {
              const metadata = this.#store.getTarget(targetId).metadata as { deletionOperationId?: unknown };
              if (!sameDirectory(current, waiting.directory) || metadata.deletionOperationId !== requestId) {
                throw new Error("The temporary import workspace changed.");
              }
            } });
        } catch {
          this.#store.appendDiagnostic({ severity: "warning", component: "workspace", code: "IMPORT_WORKSPACE_RETIRED",
            message: "The retired import workspace could not be moved to trash.", details: { targetId } });
        }
      }
      return completion.value;
    } catch (error) {
      if (!committed) this.#store.failEffectOperation(requestId, claim.operation.bodyHash, error);
      throw error;
    } finally {
      if (!committed) discardRegistration?.();
      this.#relocating.delete(sessionId);
      await staged?.release(committed);
    }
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

  #resolveBackend(adapter: SourceAdapter) {
    const selected = this.#defaultModel?.();
    const routes = this.#store.listBackends().filter(backend => isLocalUsableBackend(backend, this.#isBackendEnabled))
      .map(backend => {
        const d = backend.descriptor, native = nativeHarnessForBackend(backend);
        const models = this.#destinations.models(d);
        const preferred = !adapter.native && adapter.preferredPluginEngine && d.adapterKind === ACP_ENGINE_KIND
          ? models.filter(model => preferredEngine(adapter.preferredPluginEngine, d, model.providerId)) : [];
        const candidates = preferred.length ? preferred : models;
        const chosen = selected?.backendId === d.id
          ? candidates.find(model => model.providerId === selected.providerId && model.modelId === selected.modelId) : undefined;
        const model = chosen ?? candidates.find(row => row.defaultVisible !== false) ?? candidates[0];
        const tuning = chosen ? selected : undefined;
        const effort = tuning?.effort && chosen?.thinkingLevels.includes(tuning.effort)
          && d.capabilities.get("model.effort")?.supported ? tuning.effort : undefined;
        const fastMode = tuning?.fastMode && d.capabilities.get("model.fast_mode")?.supported
          && (tuning.fastMode === "ultrafast" ? chosen?.supportsUltrafastMode : chosen?.supportsFastMode) ? tuning.fastMode : false;
        return { backend, model, effort, fastMode, selected: !!chosen, preferred: preferred.length > 0,
          harness: native ?? "acp" as const, harnessLabel: d.displayName, nativeMatch: !!native && native === adapter.native };
      });
    // Preserve native import semantics. Other histories use a matching local
    // plugin or the owner's current new-task choice before the local defaults.
    const native = routes.filter(row => row.nativeMatch);
    if (native.length) return native.find(row => row.selected) ?? native.find(row => row.model) ?? native[0];
    const available = routes.filter(row => row.model);
    return available.find(row => row.preferred && row.selected) ?? available.find(row => row.preferred)
      ?? available.find(row => row.selected) ?? available.find(row => row.harness === "pi")
      ?? available.find(row => row.harness === "claude") ?? available.find(row => row.harness === "codex")
      ?? available.find(row => row.backend.descriptor.adapterKind !== ACP_ENGINE_KIND);
  }

  #findProject(backendId: string, workspaceRoot: string): StoredTarget | undefined {
    if (isWithin(workspaceRoot, this.#destinations.root)) throw new Error("Managed dialogues cannot be used as projects.");
    const matches = this.#store.listTargets(backendId).filter(t => t.descriptor.remoteWorkspace === undefined
      && isWithin(workspaceRoot, t.descriptor.workspaceRoot) && isWithin(t.descriptor.workspaceRoot, workspaceRoot));
    const active = matches.filter(t => {
      const meta = t.metadata as Record<string, unknown> | undefined;
      return !t.descriptor.managed && (meta?.["state"] === undefined || meta["state"] === "active") && meta?.["deletedAt"] === undefined;
    });
    if (active.length > 1 || (matches.length && !active.length) || matches.some(t => t.descriptor.managed)
      || (!active.length && this.#store.findTarget(importedTargetId(backendId, workspaceRoot)))) {
      throw new Error("The project directory is unavailable or ambiguous.");
    }
    return active[0];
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
    let prepared: Awaited<ReturnType<typeof prepareManagedDialogue>> | undefined;
    const assertBackend = () => {
      signal.throwIfAborted();
      const backend = this.#store.getBackend(route.backend.descriptor.id);
      if (this.#disposed || !isLocalUsableBackend(backend, this.#isBackendEnabled)
        || backend.descriptor.instanceGeneration !== route.backend.descriptor.instanceGeneration
        || route.model && !this.#destinations.models(backend.descriptor).some(model =>
          model.providerId === route.model?.providerId && model.modelId === route.model.modelId)) {
        throw new Error("The destination Backend changed during import.");
      }
    };
    let adopted = false;

    try {
      const normalizedCwd = normalizeWorkingDirForStorage(source.cwd);
      const dialogue = candidate.dialogue || source.dialogue === true || normalizedCwd === null;
      const nativeSource = route.nativeMatch && this.#stageNativeHistory
        ? await captureExternalNativeSource(source, signal).catch(() => undefined) : undefined;
      signal.throwIfAborted();
      const checkSource = async () => {
        if (dialogue || !normalizedCwd) return;
        const result = await probe.inspect({ kind: "resolve", value: normalizedCwd, captureIdentity: true }, true);
        signal.throwIfAborted();
        return { root: normalizeWorkingDirForStorage(result.path) ?? undefined, path: result.path, exists: result.exists, identity: result.identity };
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
          && !target.descriptor.managed && target.descriptor.trusted && normalizeWorkingDirForStorage(target.descriptor.workspaceRoot) === imageRoot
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
      // A later directory choice may re-materialize only the bytes parsed for this task.
      const piTranscriptSha256 = needsDirectory && source.source === "pi" && nativeSource
        ? createHash("sha256").update((await nativeSource.read()).bytes).digest("hex") : undefined;

      assertBackend();
      let project: StoredTarget | undefined;
      let target: StoredTarget["descriptor"];
      if (sourceRoot !== undefined && checked?.path) {
        const backendId = route.backend.descriptor.id;
        project = this.#findProject(backendId, sourceRoot);
        // Transcript cwd is discovery data, never a project trust decision.
        target = project?.descriptor ?? {
          id: importedTargetId(backendId, sourceRoot), backendId, workspaceRoot: checked.path,
          displayName: projectDirectoryLabel(basename(sourceRoot) || sourceRoot), trusted: false, managed: false
        };
      } else {
        const services = this.#destinations;
        prepared = await prepareManagedDialogue(this.#store, services, route.backend.descriptor.id,
          job.view.requestId, services.validate, assertBackend);
        target = prepared.descriptor;
      }
      const assertTarget = () => {
        assertBackend();
        const current = sourceRoot ? this.#findProject(target.backendId, sourceRoot) : this.#store.findTarget(target.id);
        // Two items may have discovered the same new project in this batch.
        if (!project && sourceRoot && current?.descriptor.id === target.id && !current.descriptor.trusted) {
          project = current;
        }
        if (current?.revision !== project?.revision) throw new Error("The destination workspace changed during import.");
      };
      const firstModel = route.model;
      const selectedNative = route.nativeMatch && !needsDirectory;
      if (selectedNative && target.trusted && nativeSource && this.#stageNativeHistory) {
        item.step = "copy";
        this.#emit(job.view);
        try {
          const transcript = await nativeSource.read();
          await prepared?.verify();
          assertTarget();
          stagedNative = await this.#stageNativeHistory({ sessionId, generation: 1, originalNativeId: source.sourceSessionId,
            backendGeneration: route.backend.descriptor.instanceGeneration, target, targetRevision: project?.revision, ...transcript, signal,
            ...(firstModel ? { modelSelection: { providerId: firstModel.providerId, modelId: firstModel.modelId } } : {}) });
          await nativeSource.assertCurrent();
          assertTarget();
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

      if (sourceRoot && (stagedNative || !project || attachedFiles)) {
        const current = await checkSource();
        if (current?.root !== sourceRoot || current.identity !== checked?.identity) {
          throw new Error("The imported project changed.");
        }
      }
      await prepared?.verify();
      let publishProject: (() => void) | undefined;
      const completion = this.#store.transaction((store) => {
        assertTarget();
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
        if (prepared) prepared.commit();
        else if (!project) {
          const workspaces = this.#destinations.workspaces();
          if (!workspaces) throw new Error("The workspace service is unavailable.");
          const workspaceId = "workspace-" + randomUUID();
          store.upsertTarget(target, { workspaceId }, now);
          publishProject = () => workspaces.registerImportedProject(workspaceId, target.workspaceRoot, target.displayName);
        }
        store.createSession({
          id: sessionId,
          backendId: route.backend.descriptor.id,
          targetId: target.id,
          title,
          binding,
          pinned: false,
          archived: source.archived,
          permissionMode: "ask",
          planMode: false,
          fastMode: route.fastMode,
          ...(route.effort ? { effort: route.effort } : {}),
          ...(firstModel ? { providerId: firstModel.providerId, modelId: firstModel.modelId } : {}),
          createdAt,
          updatedAt
        }, { importedHistoryArtifacts: stagedImages.map(image => image.blob) });
        const eventOwner = { backendId: route.backend.descriptor.id, targetId: target.id, sessionId, generation: binding.generation };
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
          ...(needsDirectory && prepared ? { waitingWorkspace: { targetId: target.id,
            workspaceId: prepared.workspaceId, directory: prepared.directory, piTranscriptSha256 } } : {}),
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
      publishProject?.();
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
      if (prepared && !adopted) {
        try { await prepared.discard(); }
        catch {
          this.#store.appendDiagnostic({ severity: "warning", component: "workspace", code: "IMPORT_DIALOGUE_CLEANUP_UNCONFIRMED",
            message: "An uncommitted import workspace could not be retired.", details: { targetId: prepared.descriptor.id } });
        }
      }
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
  const authorize = (context: HandlerContext) => {
    context.signal.throwIfAborted();
    try {
      const actor = dependencies.connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      assertActiveEditor(actor.deviceId);
      return actor;
    } catch (error) {
      if (error instanceof ConnectionAuthenticationError) throw new ConnectError("An active connection is required.", Code.Unauthenticated);
      throw error;
    }
  };
  const authenticate = (context: HandlerContext) => authorize(context).deviceId;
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
          request: { id: request.requestId, deviceId },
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
      const connection = authorize(context);
      if (!request.sessionId.trim() || !request.workingDir.trim()) {
        throw new ConnectError("session_id and working_dir are required.", Code.InvalidArgument);
      }
      try {
        const result = await dependencies.manager.relocateImportedSession(request.sessionId.trim(), request.workingDir, {
          connection, signal: context.signal, requestId: request.requestId, trustNewProject: request.trustNewProject,
          assertCurrent: () => {
            if (authorize(context).id !== connection.id) throw new ConnectError("The importing connection changed.", Code.PermissionDenied);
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
      // Each frame is a complete snapshot. A paused reader only needs the latest one.
      let pending: ImportJobView | undefined;
      let wake: (() => void) | undefined;
      const notify = () => { const resolve = wake; wake = undefined; resolve?.(); };
      const unsubscribe = dependencies.manager.subscribeJob(requestId, (next) => {
        pending = next;
        notify();
      });
      const unsubscribeRevoked = dependencies.connections.onDeviceRevoked(deviceId, notify);
      const onAbort = () => notify();
      context.signal.addEventListener("abort", onAbort, { once: true });
      shutdownSignal?.addEventListener("abort", onAbort, { once: true });
      try {
        yield create(WatchExternalSessionImportResponseSchema, { job: toProtoJob(initial) });
        if (initial.status !== "running") return;
        while (!context.signal.aborted && !shutdownSignal?.aborted) {
          // A revocation notification may arrive while yield has suspended this generator.
          authenticate(context);
          if (!pending) {
            await new Promise<void>((resolve) => { wake = resolve; });
            continue;
          }
          const next = pending;
          pending = undefined;
          yield create(WatchExternalSessionImportResponseSchema, { job: toProtoJob(next) });
          if (next.status !== "running") return;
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
