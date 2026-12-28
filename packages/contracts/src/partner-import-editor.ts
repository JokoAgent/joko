import { readPartnerAvatarInput, type PartnerAvatarChoice } from "./partner-avatar-input.js";
import { PartnerImportStatus, PartnerImportCategory, PartnerImportCheckStatus, PartnerImportSourceKind, type PartnerImportResult, type PartnerImportSource } from "./gen/joko/v1/partner_import_pb.js";
import { defaultImportSelection, grokBotExportByteLimit, importSelectionInput, toggleImportEntries, type PartnerImportApi, type PartnerImportPreview } from "./partner-import.js";

export interface ImportReceiptStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
  exclusive?<T>(key: string, action: () => Promise<T>): Promise<T>;
}
const receiptLanes = new Map<string, Promise<unknown>>();
/** Only an opaque request identity is persisted on controllers; source bodies remain on the service. */
export class PartnerImportReceipts {
  readonly key: string;
  constructor(private readonly storage: ImportReceiptStorage, nodeKey: string) { this.key = `joko.partner-import.v1:${encodeURIComponent(nodeKey)}`; }
  async #exclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = (receiptLanes.get(this.key) ?? Promise.resolve()).catch(() => {}).then(() => this.storage.exclusive ? this.storage.exclusive(this.key, action) : action());
    receiptLanes.set(this.key, result);
    try { return await result; } finally { if (receiptLanes.get(this.key) === result) receiptLanes.delete(this.key); }
  }
  async read(): Promise<string | undefined> {
    const value = await this.storage.getItem(this.key); if (value === null) return undefined;
    const row: unknown = JSON.parse(value);
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== 2
      || (row as { version?: unknown }).version !== 1 || typeof (row as { requestId?: unknown }).requestId !== "string"
      || !/^[A-Za-z0-9_-]{16,100}$/.test((row as { requestId: string }).requestId)) throw new Error("IMPORT_RECEIPT_INVALID");
    return (row as { requestId: string }).requestId;
  }
  async claim(requestId: string): Promise<void> {
    return this.#exclusive(async () => {
      if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) throw new Error("IMPORT_RECEIPT_INVALID");
      const previous = await this.read(); if (previous && previous !== requestId) throw new Error("IMPORT_PENDING");
      await this.storage.setItem(this.key, JSON.stringify({ version: 1, requestId }));
      if (await this.read() !== requestId) throw new Error("IMPORT_RECEIPT_INVALID");
    });
  }
  async release(requestId: string): Promise<void> { return this.#exclusive(async () => { if (await this.read() === requestId) await this.storage.removeItem(this.key); }); }
}

export interface PartnerImportEditorState {
  readonly sources?: readonly PartnerImportSource[]; readonly preview?: PartnerImportPreview;
  readonly selected: ReadonlySet<string>; readonly name: string; readonly avatar?: PartnerAvatarChoice;
  readonly takeover: boolean; readonly takeoverBots: boolean; readonly busy: boolean; readonly hydrated: boolean; readonly pendingId?: string;
  readonly result?: PartnerImportResult; readonly absent: boolean; readonly error?: string;
  readonly category?: PartnerImportCategory; readonly query: string; readonly page: number; readonly detailPage: number;
}
/** All clients use this exact same intent, recovery and selection state machine. */
export class PartnerImportEditor {
  #state: PartnerImportEditorState = { selected: new Set(), name: "", takeover: true, takeoverBots: false, busy: false, hydrated: false, absent: false, query: "", page: 0, detailPage: 0 };
  #listeners = new Set<() => void>(); #request?: AbortController; #disposed = false;
  #intent?: ReturnType<typeof importSelectionInput>;
  constructor(readonly api: PartnerImportApi, private readonly receipts: PartnerImportReceipts, private readonly exportLocale?: string) {}
  get state(): PartnerImportEditorState { return this.#state; }
  get grokSelection() {
    const { preview, selected } = this.state;
    if (preview?.source?.kind !== PartnerImportSourceKind.GROK_BOT) return undefined;
    return {
      review: preview.entries.some(entry => !selected.has(entry.id)
        && (entry.category === PartnerImportCategory.MEMORY || entry.category === PartnerImportCategory.AUTOMATIONS)),
      paused: preview.entries.some(entry => selected.has(entry.id) && entry.category === PartnerImportCategory.AUTOMATIONS),
    };
  }
  get active(): boolean { return !this.#disposed; }
  get locked(): boolean { return this.#disposed || this.state.busy || !!this.state.pendingId || !this.state.hydrated; }
  subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  snapshot = (): PartnerImportEditorState => this.#state;
  #set(patch: Partial<PartnerImportEditorState>): void { if (this.#disposed) return; this.#state = { ...this.#state, ...patch }; for (const listener of this.#listeners) listener(); }
  #current(signal: AbortSignal): void { signal.throwIfAborted(); if (this.#disposed) throw new Error("IMPORT_OWNER_CHANGED"); }
  suspend(): void { this.#request?.abort(); this.#request = undefined; this.#set({ busy: false }); }
  dispose(): void { this.suspend(); this.#disposed = true; this.#listeners.clear(); }
  async #perform(action: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.#disposed || this.state.busy) return;
    const request = new AbortController(); this.#request = request; this.#set({ busy: true, error: undefined });
    try { await action(request.signal); }
    catch (error) { if (!request.signal.aborted && !this.#disposed) {
      const code = error instanceof Error ? error.message.match(/\b[A-Z][A-Z_]{3,90}\b/)?.[0] : undefined;
      const pendingId = this.state.pendingId;
      if (code === "IMPORT_NAME_EXISTS" && pendingId !== undefined) {
        try {
          const result = await this.api.status(pendingId, request.signal); this.#current(request.signal);
          if (result === undefined) await this.#releaseRejectedCreation(pendingId, request.signal);
          else if (!await this.#releaseIfCreationRejected(result, request.signal)) this.#set({ error: code });
        }
        catch { if (!request.signal.aborted && !this.#disposed) this.#set({ error: code }); }
      } else this.#set({ error: code ?? "IMPORT_FAILED" });
    } }
    finally { if (this.#request === request) { this.#request = undefined; this.#set({ busy: false }); } }
  }
  async load(): Promise<void> {
    await this.#perform(async signal => {
      const pendingId = await this.receipts.read(); this.#current(signal); this.#set({ pendingId, hydrated: true });
      if (pendingId) await this.#observe(pendingId, signal);
      else { const sources = await this.api.sources(signal, this.exportLocale); this.#current(signal); this.#set({ sources }); }
    });
  }
  async choose(sourceId: string): Promise<void> {
    if (this.locked) return;
    await this.#perform(signal => this.#choose(sourceId, signal));
  }
  async #choose(sourceId: string, signal: AbortSignal): Promise<void> {
    const expected = this.state.sources?.find(source => source.id === sourceId);
    if (!expected) throw new Error("PREVIEW_EXPIRED");
    const preview = await this.api.preview(sourceId, signal); this.#current(signal);
    if (preview.source?.id !== expected.id || preview.source.kind !== expected.kind) throw new Error("SOURCE_CHANGED");
    this.#set({ preview, name: preview.name, avatar: readPartnerAvatarInput(preview.avatar),
      selected: defaultImportSelection(preview.entries), takeover: expected.kind !== PartnerImportSourceKind.GROK_BOT,
      takeoverBots: false, category: undefined, query: "", page: 0, result: undefined });
  }
  showSources(): void {
    if (!this.locked) this.#set({ preview: undefined, selected: new Set(), category: undefined, error: undefined });
  }
  async registerGrokBot(input: string | Pick<File, "name" | "size" | "arrayBuffer">): Promise<boolean> {
    if (this.locked || this.state.preview || !this.api.registerGrokBotExport) return false;
    let accepted = false;
    await this.#perform(async signal => {
      const zip = typeof input !== "string" && /\.zip$/i.test(input.name);
      const limit = grokBotExportByteLimit(zip);
      let bytes: Uint8Array;
      if (typeof input === "string") {
        if (input.length > limit) throw new Error("SOURCE_FILE_TOO_LARGE");
        if (!input.trim()) throw new Error("SOURCE_EXPORT_INVALID");
        bytes = new TextEncoder().encode(input);
      } else {
        if (!/\.(?:json|zip|md|txt)$/i.test(input.name) || !Number.isSafeInteger(input.size) || input.size <= 0) throw new Error("SOURCE_EXPORT_INVALID");
        if (input.size > limit) throw new Error("SOURCE_FILE_TOO_LARGE");
        bytes = new Uint8Array(await input.arrayBuffer());
        this.#current(signal);
        if (bytes.byteLength !== input.size) throw new Error("SOURCE_CHANGED");
      }
      if (bytes.byteLength > limit) throw new Error("SOURCE_FILE_TOO_LARGE");
      const sources = await this.api.registerGrokBotExport!(bytes, zip, signal); this.#current(signal);
      const ids = new Set(sources.map(source => source.id));
      this.#set({ sources: [...sources, ...(this.state.sources ?? []).filter(source => !ids.has(source.id))] });
      accepted = true;
      if (sources.length === 1) await this.#choose(sources[0]!.id, signal);
    });
    return accepted;
  }
  edit(patch: Partial<Pick<PartnerImportEditorState, "name" | "avatar" | "takeover" | "takeoverBots">>): void {
    if (this.locked) return;
    this.#set(this.state.preview?.source?.kind === PartnerImportSourceKind.GROK_BOT
      ? { ...patch, takeover: false, takeoverBots: false } : patch);
  }
  select(ids: readonly string[], enabled: boolean): void {
    if (this.locked || !this.state.preview) return;
    const selected = toggleImportEntries(this.state.preview.entries, this.state.selected, ids, enabled);
    const botsChanged = this.state.preview.entries.some(entry => entry.category === PartnerImportCategory.BOTS
      && selected.has(entry.id) !== this.state.selected.has(entry.id));
    this.#set({ selected, ...(botsChanged ? { takeoverBots: false } : {}) });
  }
  filter(category?: PartnerImportCategory, query = ""): void { this.#set({ category, query, page: 0 }); }
  page(page: number, details = false): void { if (Number.isSafeInteger(page) && page >= 0) this.#set(details ? { detailPage: page } : { page }); }
  async start(): Promise<void> {
    if (!this.state.preview || this.state.busy || !this.state.hydrated) return;
    const botsSelected = this.state.preview.entries.some(entry => entry.category === PartnerImportCategory.BOTS && this.state.selected.has(entry.id));
    if (botsSelected && !this.state.takeoverBots) return;
    await this.#perform(async signal => {
      this.#intent ??= importSelectionInput(this.state.preview!, this.state.selected, {
        requestId: this.api.newRequestId(), name: this.state.name.trim(), avatar: this.state.avatar,
        takeover: this.state.takeover, takeoverBots: botsSelected, deferSetup: true });
      const requestId = this.#intent.requestId;
      this.#set({ pendingId: requestId, absent: false });
      try { await this.receipts.claim(requestId); } catch (error) {
        this.#current(signal);
        if (error instanceof Error && error.message === "IMPORT_PENDING") {
          const existing = await this.receipts.read(); this.#current(signal); this.#intent = undefined;
          if (existing) { this.#set({ pendingId: existing }); await this.#observe(existing, signal); }
        }
        throw error;
      }
      this.#current(signal);
      let result = await this.api.status(requestId, signal); this.#current(signal);
      if (result && await this.#releaseIfCreationRejected(result, signal)) return;
      if (!result) result = await this.api.start(this.#intent, signal);
      else if (result.status === PartnerImportStatus.NEEDS_ATTENTION) result = await this.api.retry(requestId, false, signal);
      this.#current(signal); if (await this.#releaseIfCreationRejected(result, signal)) return;
      this.#set({ result, detailPage: 0 }); await this.#poll(requestId, signal);
    });
  }
  async refresh(): Promise<void> { if (!this.state.pendingId) return this.load(); await this.#perform(signal => this.#observe(this.state.pendingId!, signal)); }
  async retry(resumeSetup = false): Promise<void> {
    if (!this.state.pendingId || this.state.absent) return;
    await this.#perform(async signal => {
      const result = await this.api.retry(this.state.pendingId!, resumeSetup, signal); this.#current(signal);
      if (await this.#releaseIfCreationRejected(result, signal)) return;
      this.#set({ result, detailPage: 0 }); await this.#poll(result.requestId, signal);
    });
  }
  async #observe(requestId: string, signal: AbortSignal): Promise<void> {
    const result = await this.api.status(requestId, signal); this.#current(signal);
    if (result && await this.#releaseIfCreationRejected(result, signal)) return;
    this.#set({ result, absent: !result, detailPage: 0 }); if (result) await this.#poll(requestId, signal);
  }
  async #poll(requestId: string, signal: AbortSignal): Promise<void> {
    while (this.state.result?.status === PartnerImportStatus.RUNNING) {
      await new Promise<void>((resolve, reject) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); resolve(); };
        const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new Error("IMPORT_OWNER_CHANGED")); };
        const timer = setTimeout(done, 1000); signal.addEventListener("abort", abort, { once: true });
      });
      this.#current(signal); const result = await this.api.status(requestId, signal); this.#current(signal);
      if (!result) throw new Error("IMPORT_RECEIPT_MISSING");
      if (await this.#releaseIfCreationRejected(result, signal)) return;
      this.#set({ result });
    }
  }
  async #releaseIfCreationRejected(result: PartnerImportResult, signal: AbortSignal): Promise<boolean> {
    if (result.requestId !== this.state.pendingId || result.status !== PartnerImportStatus.NEEDS_ATTENTION || result.saved ||
      result.canonicalSessionId || result.savedEntryIds.length !== 0 || !result.checks.some(check => check.entryId === "creation" &&
        check.status === PartnerImportCheckStatus.NEEDS_ATTENTION && check.message === "IMPORT_NAME_EXISTS")) return false;
    await this.#releaseRejectedCreation(result.requestId, signal);
    return true;
  }
  async #releaseRejectedCreation(requestId: string, signal: AbortSignal): Promise<void> {
    await this.receipts.release(requestId); this.#current(signal); this.#intent = undefined;
    this.#set({ pendingId: undefined, result: undefined, absent: false, error: "IMPORT_NAME_EXISTS" });
    if (!this.state.preview && !this.state.sources) {
      const sources = await this.api.sources(signal, this.exportLocale); this.#current(signal); this.#set({ sources });
    }
  }
  /** Only an authoritative absent receipt or a saved canonical task allows a new intent. */
  async release(): Promise<void> {
    const result = this.state.result;
    if (this.state.busy || !this.state.pendingId || !this.state.absent && !(result?.saved && result.canonicalSessionId)) return;
    await this.#perform(async signal => {
      await this.receipts.release(this.state.pendingId!); this.#current(signal); this.#intent = undefined;
      this.#set({ pendingId: undefined, result: undefined, preview: undefined, selected: new Set(), absent: false });
      const sources = await this.api.sources(signal, this.exportLocale); this.#current(signal); this.#set({ sources });
    });
  }
}
