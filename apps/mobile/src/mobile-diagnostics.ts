import type { MobilePlainStorageDriver } from "./connection-storage";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  encodeMobileDiagnosticJournal, MOBILE_DIAGNOSTIC_EVENT_LIMIT, MOBILE_DIAGNOSTIC_RETENTION_MS, MOBILE_DIAGNOSTIC_STORAGE_BYTES,
  projectMobileDiagnosticEvent, restoreMobileDiagnosticEvents,
  type MobileDiagnosticEvent, type MobileDiagnosticEventName, type MobileDiagnosticsExportMetadata
} from "@joko/contracts";
export {
  MOBILE_DIAGNOSTIC_EVENT_LIMIT, MOBILE_DIAGNOSTIC_RETENTION_MS, MOBILE_DIAGNOSTIC_STORAGE_BYTES,
  projectMobileDiagnosticEvent, restoreMobileDiagnosticEvents,
  type MobileDiagnosticEvent, type MobileDiagnosticEventName, type MobileDiagnosticField, type MobileDiagnosticsExportMetadata
} from "@joko/contracts";

const STORAGE_KEY = "joko.mobile.diagnostics.v1";
const EXPORT_ROOT = "joko-mobile-diagnostics";
const EXPORT_FILE_NAME = "joko-mobile-diagnostics.json";
const TASK_RECORDING_MS = 24 * 60 * 60_000;
export type DiagnosticRange = "recent" | "all" | "recording";

interface TaskRecording {
  readonly digest: string;
  readonly startedAt: number;
  readonly autoStop: boolean;
}

function recordingDigest(source: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(source)));
}

export interface MobileDiagnosticsState {
  readonly status: "loading" | "ready" | "error";
  readonly enabled: boolean;
  readonly saving: boolean;
  readonly exporting: boolean;
  readonly eventCount: number;
  readonly error?: string;
}

export interface MobileDiagnosticsTemporaryFile {
  readonly uri: string;
  readonly directoryUri: string;
  readonly byteSize: number;
}

export interface MobileDiagnosticsExportDriver {
  maintain(): Promise<void>;
  sharingAvailable(): Promise<boolean>;
  stage(bytes: Uint8Array, operationId: string): Promise<MobileDiagnosticsTemporaryFile>;
  remove(file: MobileDiagnosticsTemporaryFile): Promise<void>;
  share(file: MobileDiagnosticsTemporaryFile): Promise<void>;
}

export class MobileDiagnosticsStore {
  #state: MobileDiagnosticsState = {
    status: "loading",
    enabled: false,
    saving: false,
    exporting: false,
    eventCount: 0
  };
  #events: MobileDiagnosticEvent[] = [];
  #listeners = new Set<() => void>();
  #hydrate?: Promise<void>;
  #hydrated = false;
  #enabled = false;
  #enabledAt?: number;
  #task?: TaskRecording;
  #exporting = false;
  #persistenceError?: string;
  #actionError?: string;
  #revision = 0;
  #persistedRevision = 0;
  #writeTail = Promise.resolve();
  #flushInFlight?: Promise<void>;
  #maintenance?: Promise<void>;

  constructor(
    private readonly storage: Pick<MobilePlainStorageDriver, "getItem" | "setItem">,
    private readonly exportDriver: MobileDiagnosticsExportDriver = expoMobileDiagnosticsExportDriver,
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = fallbackId
  ) {}

  get snapshot(): MobileDiagnosticsState { return this.#state; }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  hydrate(): Promise<void> {
    if (this.#hydrated) return Promise.resolve();
    if (!this.#hydrate) this.#hydrate = this.#read();
    return this.#hydrate;
  }

  async maintainExportCache(): Promise<void> {
    try {
      await this.#maintain();
    } catch (cause) {
      if (this.#hydrated) {
        this.#publishActionError(`The old local diagnostic export could not be removed: ${errorText(cause)}`);
      }
      throw cause;
    }
  }

  recordingFor(source: string): boolean {
    return this.#enabled && !!this.#task && this.#task.digest === recordingDigest(source);
  }

  // Timers can be suspended in the background. Also check at the point of use,
  // including retries with already prepared bytes.
  recordingActive(): boolean {
    if (this.#expireTaskRecording()) void this.#flushChanges().catch(() => undefined);
    return this.#enabled;
  }

  #expireTaskRecording(): boolean {
    if (this.#enabled && this.#task?.autoStop && this.now() >= this.#task.startedAt + TASK_RECORDING_MS) {
      this.#enabled = false;
      this.#task = undefined;
      this.#enabledAt = undefined;
      this.#revision += 1;
      this.#publish({ ...this.#state, enabled: false });
      return true;
    }
    return false;
  }

  async setEnabled(value: boolean, task?: { source: string; autoStop: boolean }): Promise<void> {
    if (!this.#hydrated) await this.hydrate();
    if (typeof value !== "boolean") throw new Error("The local diagnostics preference is invalid.");
    if (this.#state.saving) throw new Error("A local diagnostics preference is already being saved.");
    if (this.#exporting) throw new Error("Wait for the local diagnostics export to finish.");
    if (this.recordingActive() === value && this.#state.status === "ready") return;

    const now = this.now();
    this.#prune(now);
    this.#enabledAt = value && this.#events.length ? now + 1 : undefined;
    this.#task = value && task ? { digest: recordingDigest(task.source), startedAt: now, autoStop: task.autoStop } : undefined;

    if (!value) this.#enabled = false;
    this.#publish({
      status: this.#state.status,
      enabled: value ? false : this.#enabled,
      saving: true,
      exporting: false,
      eventCount: this.#events.length
    });
    const revision = ++this.#revision;
    try {
      await this.#persist(revision, value);
      this.#enabled = value;
      this.recordingActive();
      this.#publishReady(true);
    } catch (cause) {
      this.#enabled = false;
      this.#task = undefined;
      const outcome = value
        ? "Recording remains off."
        : "Recording is off for this run, but the saved preference could not be confirmed.";
      const error = `The local diagnostics preference could not be saved. ${outcome} ${errorText(cause)}`;
      this.#publishPersistenceError(error);
      throw new Error(error);
    }
  }

  record(name: MobileDiagnosticEventName, fields: Readonly<Record<string, unknown>>): void {
    try {
      if (!this.#hydrated || !this.recordingActive()) return;
      const now = this.now();
      const event = projectMobileDiagnosticEvent({ at: now, name, fields }, now);
      if (!event) return;
      this.#prune(now);
      this.#events.push(event);
      if (this.#events.length > MOBILE_DIAGNOSTIC_EVENT_LIMIT) {
        this.#events.splice(0, this.#events.length - MOBILE_DIAGNOSTIC_EVENT_LIMIT);
      }
      this.#revision += 1;
      this.#publish({ ...this.#state, enabled: this.#enabled, eventCount: this.#events.length });
    } catch {
      // Best-effort instrumentation must never affect the product path it observes.
    }
  }

  async flush(): Promise<void> {
    if (!this.#hydrated) await this.hydrate();
    this.#expireTaskRecording();
    return this.#flushChanges();
  }

  async #flushChanges(): Promise<void> {
    if (this.#state.saving) {
      await this.#writeTail;
      if (!this.#state.saving && this.#revision > this.#persistedRevision) await this.flush();
      return;
    }
    if (this.#flushInFlight) {
      await this.#flushInFlight;
      if (this.#revision > this.#persistedRevision) await this.flush();
      return;
    }
    this.#prune(this.now());
    if (this.#revision <= this.#persistedRevision) {
      await this.#writeTail;
      return;
    }
    const revision = this.#revision;
    const action = (async () => {
      try {
        await this.#persist(revision, this.#enabled);
        if (!this.#state.saving && !this.#state.exporting) this.#publishReady(true);
      } catch (cause) {
        const error = `Local diagnostic events could not be saved: ${errorText(cause)}`;
        this.#publishPersistenceError(error);
        throw new Error(error);
      }
    })();
    const tracked = action.finally(() => {
      if (this.#flushInFlight === tracked) this.#flushInFlight = undefined;
    });
    this.#flushInFlight = tracked;
    await tracked;
  }

  async clear(): Promise<void> {
    if (!this.#hydrated) await this.hydrate();
    if (this.#state.saving || this.#exporting) {
      throw new Error("Wait for the current local diagnostics action to finish.");
    }
    this.#events = [];
    const revision = ++this.#revision;
    this.#publish({ ...this.#state, saving: true, eventCount: 0, error: undefined });
    try {
      await this.#persist(revision, this.#enabled);
      this.#publishReady(true);
    } catch (cause) {
      const error = `Local diagnostics could not be cleared durably: ${errorText(cause)}`;
      this.#publishPersistenceError(error);
      throw new Error(error);
    }
  }

  async export(metadata: MobileDiagnosticsExportMetadata): Promise<void> {
    if (!this.#hydrated) await this.hydrate();
    if (this.#exporting) throw new Error("A local diagnostics export is already in progress.");
    if (this.#state.saving) throw new Error("Wait for the local diagnostics preference to finish saving.");
    this.#exporting = true;
    this.#publish({ ...this.#state, exporting: true });
    let temporary: MobileDiagnosticsTemporaryFile | undefined;
    let dispatched = false;
    try {
      await this.flush().catch(() => undefined);
      await this.#maintain();
      if (!await this.exportDriver.sharingAvailable()) {
        throw new Error("System sharing is unavailable on this device.");
      }
      const bytes = encodeMobileDiagnosticJournal(metadata, this.#events, this.now());
      temporary = await this.exportDriver.stage(bytes, safeOperationId(this.newId()));
      if (!validTemporaryFile(temporary) || temporary.byteSize !== bytes.byteLength) {
        throw new Error("The local diagnostics export failed byte verification.");
      }
      await this.exportDriver.share(temporary);
      dispatched = true;
      this.#publishReady(false, true);
    } catch (cause) {
      const error = `Local diagnostics could not be exported: ${errorText(cause)}`;
      this.#publishActionError(error);
      throw new Error(error);
    } finally {
      if (temporary && !dispatched) {
        try { await this.exportDriver.remove(temporary); }
        catch { /* Preserve the original action result; next maintenance retries cleanup. */ }
      }
      this.#exporting = false;
      if (this.#state.exporting) this.#publish({ ...this.#state, exporting: false });
    }
  }

  estimateTaskAttachment(metadata: MobileDiagnosticsExportMetadata, range: DiagnosticRange, includeHold = false): number {
    return this.#journal(metadata, range, includeHold)?.byteLength ?? 0;
  }

  hasTaskEvents(range: DiagnosticRange, includeHold = false): boolean {
    const now = this.now();
    const since = this.#taskRangeStart(range, now);
    return since !== undefined && this.#events.some(event => event.at >= since && event.at <= now
      && (includeHold || event.name !== "hold.interrupted"));
  }

  async taskAttachment(metadata: MobileDiagnosticsExportMetadata, range: DiagnosticRange = "recent", includeHold = false): Promise<Uint8Array | undefined> {
    if (!this.#hydrated) await this.hydrate();
    if (!this.recordingActive() || this.#state.saving) return undefined;
    return this.#journal(metadata, range, includeHold);
  }

  #taskRangeStart(range: DiagnosticRange, now: number): number | undefined {
    if (!this.#enabled || this.#state.saving || (this.#task?.autoStop && now >= this.#task.startedAt + TASK_RECORDING_MS)) return;
    return Math.max(this.#enabledAt ?? 0, this.#task?.startedAt ?? 0, now - (range === "recent" ? 30 * 60_000 : MOBILE_DIAGNOSTIC_RETENTION_MS));
  }

  #journal(metadata: MobileDiagnosticsExportMetadata, range: DiagnosticRange, includeHold: boolean): Uint8Array | undefined {
    const now = this.now();
    const since = this.#taskRangeStart(range, now);
    if (since === undefined) return;
    const events = restoreMobileDiagnosticEvents(this.#events, now).filter(event => event.at >= since
      && (event.name !== "hold.interrupted" || (includeHold && metadata.platform === "ios")));
    return events.length ? encodeMobileDiagnosticJournal(metadata, events, now) : undefined;
  }

  eventsForTesting(): readonly MobileDiagnosticEvent[] {
    return restoreMobileDiagnosticEvents(this.#events, this.now());
  }

  async #read(): Promise<void> {
    try {
      const raw = await this.storage.getItem(STORAGE_KEY);
      if (raw !== null) {
        const parsed = parseStoredDiagnostics(raw, this.now());
        this.#enabled = parsed.enabled;
        this.#enabledAt = parsed.enabledAt;
        this.#task = parsed.task;
        this.#events = parsed.events;
        if (parsed.pruned) this.#revision += 1;
      }
      this.#hydrated = true;
      this.recordingActive();
      this.#publishReady(true);
    } catch (cause) {
      this.#hydrated = true;
      this.#enabled = false;
      this.#enabledAt = undefined;
      this.#task = undefined;
      this.#events = [];
      this.#revision = 0;
      this.#persistedRevision = 0;
      this.#publishPersistenceError(
        `Saved local diagnostics are unavailable. Recording is off and no saved events were loaded: ${errorText(cause)}`
      );
    }
  }

  #prune(now: number): void {
    const retained = this.#events.filter((event) => event.at >= now - MOBILE_DIAGNOSTIC_RETENTION_MS && event.at <= now);
    if (retained.length === this.#events.length) return;
    this.#events = retained;
    this.#revision += 1;
    this.#publish({ ...this.#state, eventCount: retained.length });
  }

  async #persist(revision: number, enabled: boolean): Promise<void> {
    const events = restoreMobileDiagnosticEvents(this.#events, this.now());
    const serialized = JSON.stringify({ version: 1, enabled, events,
      enabledAt: enabled ? this.#enabledAt : undefined, task: enabled ? this.#task : undefined });
    if (new TextEncoder().encode(serialized).byteLength > MOBILE_DIAGNOSTIC_STORAGE_BYTES) {
      throw new Error("the bounded current-v1 record exceeds its storage budget");
    }
    const pending = this.#writeTail.then(() => this.storage.setItem(STORAGE_KEY, serialized));
    this.#writeTail = pending.catch(() => undefined);
    await pending;
    this.#persistedRevision = Math.max(this.#persistedRevision, revision);
  }

  #maintain(): Promise<void> {
    if (!this.#maintenance) {
      const pending = this.exportDriver.maintain().finally(() => {
        if (this.#maintenance === pending) this.#maintenance = undefined;
      });
      this.#maintenance = pending;
    }
    return this.#maintenance;
  }

  #publishReady(clearPersistence = false, clearAction = false): void {
    if (clearPersistence) this.#persistenceError = undefined;
    if (clearAction) this.#actionError = undefined;
    const error = this.#actionError ?? this.#persistenceError;
    this.#publish({
      status: error ? "error" : "ready",
      enabled: this.#enabled,
      saving: false,
      exporting: this.#exporting,
      eventCount: this.#events.length,
      ...(error ? { error } : {})
    });
  }

  #publishPersistenceError(error: string): void {
    this.#persistenceError = error;
    this.#publishErrors();
  }

  #publishActionError(error: string): void {
    this.#actionError = error;
    this.#publishErrors();
  }

  #publishErrors(): void {
    const error = this.#actionError ?? this.#persistenceError!;
    this.#publish({
      status: "error",
      enabled: this.#enabled,
      saving: false,
      exporting: this.#exporting,
      eventCount: this.#events.length,
      error
    });
  }

  #publish(state: MobileDiagnosticsState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}

function parseStoredDiagnostics(raw: string, now: number): {
  readonly enabled: boolean;
  readonly enabledAt?: number;
  readonly task?: TaskRecording;
  readonly events: MobileDiagnosticEvent[];
  readonly pruned: boolean;
} {
  if (new TextEncoder().encode(raw).byteLength > MOBILE_DIAGNOSTIC_STORAGE_BYTES) {
    throw new Error("the record exceeds its storage budget");
  }
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || !exactKeys(value, ["enabled", ...("enabledAt" in value ? ["enabledAt"] : []),
    "events", ...("task" in value ? ["task"] : []), "version"])
    || value.version !== 1 || typeof value.enabled !== "boolean" || !Array.isArray(value.events)
    || (value.enabledAt !== undefined && (!value.enabled || typeof value.enabledAt !== "number" || !Number.isSafeInteger(value.enabledAt) || value.enabledAt < 0))
    || value.events.length > MOBILE_DIAGNOSTIC_EVENT_LIMIT) {
    throw new Error("the record is not the strict current-v1 shape");
  }
  let task: TaskRecording | undefined;
  if (value.task !== undefined) {
    const saved = value.task;
    if (!value.enabled || !isRecord(saved) || !exactKeys(saved, ["autoStop", "digest", "startedAt"])
      || typeof saved.digest !== "string" || !/^[0-9a-f]{64}$/u.test(saved.digest)
      || typeof saved.startedAt !== "number" || !Number.isSafeInteger(saved.startedAt) || saved.startedAt < 0 || saved.startedAt > now
      || typeof saved.autoStop !== "boolean") {
      throw new Error("the task recording preference is invalid");
    }
    task = { digest: saved.digest, startedAt: saved.startedAt, autoStop: saved.autoStop };
  }
  const events = restoreMobileDiagnosticEvents(value.events, now);
  if (events.length === 0 && value.events.length > 0) {
    const allExpired = value.events.every((row) => {
      const event = projectMobileDiagnosticEvent(row, now);
      return event !== undefined && event.at < now - MOBILE_DIAGNOSTIC_RETENTION_MS;
    });
    if (!allExpired) throw new Error("the event journal failed its privacy projection");
  } else if (events.length < value.events.length) {
    for (const row of value.events) {
      if (!projectMobileDiagnosticEvent(row, now)) throw new Error("the event journal failed its privacy projection");
    }
  }
  return { enabled: value.enabled, enabledAt: value.enabledAt, task, events, pruned: events.length !== value.events.length };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function safeOperationId(value: string): string {
  const exact = typeof value === "string" ? value.trim() : "";
  if (!exact || exact.length > 128 || !/^[A-Za-z0-9_-]+$/u.test(exact)) {
    throw new Error("The local diagnostics export identity is invalid.");
  }
  return exact;
}

function validTemporaryFile(file: MobileDiagnosticsTemporaryFile): boolean {
  return Boolean(file && typeof file.uri === "string" && typeof file.directoryUri === "string"
    && file.directoryUri.length > 0 && file.uri.startsWith(`${file.directoryUri}/`)
    && file.uri.endsWith(`/${EXPORT_FILE_NAME}`) && Number.isSafeInteger(file.byteSize) && file.byteSize >= 0);
}

function fallbackId(): string {
  return `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

function errorText(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : "storage or native sharing failed";
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

const expoMobileDiagnosticsExportDriver: MobileDiagnosticsExportDriver = {
  async maintain() {
    const { Directory, Paths } = await import("expo-file-system");
    const root = new Directory(Paths.cache, EXPORT_ROOT);
    if (root.exists) root.delete();
  },
  async sharingAvailable() {
    const Sharing = await import("expo-sharing");
    return Sharing.isAvailableAsync();
  },
  async stage(bytes, operationId) {
    const { Directory, File, Paths } = await import("expo-file-system");
    const root = new Directory(Paths.cache, EXPORT_ROOT);
    root.create({ idempotent: true, intermediates: true });
    const directory = new Directory(root, operationId);
    directory.create();
    const file = new File(directory, EXPORT_FILE_NAME);
    try {
      file.create();
      file.write(bytes);
      const written = await file.bytes();
      if (!equalBytes(bytes, written)) throw new Error("The staged local diagnostics file failed readback verification.");
      return {
        uri: file.uri,
        directoryUri: directory.uri.replace(/\/$/u, ""),
        byteSize: written.byteLength
      };
    } catch (error) {
      if (directory.exists) directory.delete();
      throw error;
    }
  },
  async remove(temporary) {
    const { Directory, Paths } = await import("expo-file-system");
    const root = new Directory(Paths.cache, EXPORT_ROOT);
    const prefix = root.uri.endsWith("/") ? root.uri : `${root.uri}/`;
    const directory = new Directory(temporary.directoryUri);
    if (!directory.uri.startsWith(prefix) || directory.uri === root.uri) {
      throw new Error("Refusing to remove a directory outside the local diagnostics cache.");
    }
    if (directory.exists) directory.delete();
  },
  async share(file) {
    const Sharing = await import("expo-sharing");
    await Sharing.shareAsync(file.uri, { mimeType: "application/json", UTI: "public.json" });
  }
};

export const mobileDiagnosticsTesting = {
  exportFileName: EXPORT_FILE_NAME,
  exportRoot: EXPORT_ROOT,
  storageKey: STORAGE_KEY
};
