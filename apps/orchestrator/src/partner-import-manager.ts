import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  AgentImportError, MAX_SNAPSHOT_BYTES, createEnvironmentRedactor, createImportBudget, createImportSourceReader,
  deserializeImportSnapshotAsync, discoverImportSources, inspectImportSource, previewImportRedactions, fingerprint,
  reserveSnapshotItems, retainedImportRedactions, selectedImportRedactions, serializeImportSnapshotAsync, emptyImportedEnvironment, importSubmissionFingerprint,
  transferPartnerImport, validateImportRequestIdentity, validateImportSelection, importFailureCode, changeSourceAutomationState,
  type AgentImportEntry, type AgentImportPreview, type AgentImportResult, type AgentImportSelection, type AgentImportSource,
  type ImportedEnvironment, type ImportItem, type ImportReceipt, type ImportSnapshot, type ImportSource, type TransferDeps,
} from "@joko/agent-import";
import { PartnerStoreError, type PartnerProfileRecord } from "@joko/store";
import { parseRoutineInput } from "./partner-routine-definition.js";
import { readOpenClawCronDatabase } from "@joko/agent-import";
import type { PartnerImportStorage } from "./partner-import-storage.js";
import { GrokBotExportRegistry } from "./partner-import-grok.js";
import type { RegisterGrokBotExportRequest } from "@joko/contracts";
import { importedPartnerId } from "./partner-import-effects.js";
import { PARTNER_PACKAGE_IDS, applyNativeLocale, readNativePartnerPackage } from "./partner-package-reader.js";
import { localizedPartnerPackageEntry, type PartnerPackageEntry, type PartnerPackageIdentity } from "./partner-package-types.js";

/** Controller identity is authenticated by the service, independent of model-supplied arguments. */
export interface PartnerImportController {
  readonly ownerKey: string;
  readonly connectionId?: string;
  /** Supplied only by the service after resolving and fencing the owning Partner runtime. */
  readonly receiptPartnerId?: string;
  assertCurrent(): void;
}
export interface PartnerImportReview {
  readonly name: string;
  readonly sourceName: string;
  readonly entries: readonly Pick<AgentImportEntry, "id" | "name">[];
}
export interface PartnerImportEffectContext {
  readonly snapshot: ImportSnapshot;
  readonly selection: AgentImportSelection;
  readonly creationJson: string;
  readonly publicationRedactions: Record<string, string>;
  readonly assertOwner: () => void;
  readonly activateNativePackage?: boolean;
}
type ImportEffects = Pick<TransferDeps, "partnerId" | "createPartner" | "importItem" | "saveEnvironment" | "createConversation" | "createRoutine" | "verifyAutomation" | "pauseSource" | "resumeSource" | "enableRoutine" | "takeOverBot"> & {
  validateItems?(items: ImportItem[]): void | Promise<void>;
};
interface OwnedValue<T> { readonly owner: string; readonly expires: number; readonly value: T; readonly bytes: number; readonly sourceId?: string; }
const PREVIEW_TTL_MS = 30 * 60_000;

/** Service-owned immutable previews and same-intent work outlive the creation sheet. */
export class PartnerImportManager {
  readonly #grokExports = new GrokBotExportRegistry(() => this.#now(), PREVIEW_TTL_MS);
  readonly #sources = new Map<string, OwnedValue<ImportSource>>();
  readonly #previews = new Map<string, OwnedValue<ImportSnapshot>>();
  readonly #jobs = new Map<string, { promise: Promise<AgentImportResult>; submissionHash: string; grokOwnerHash?: string }>();
  readonly #deletedPartners = new Set<string>();
  readonly #packageLanes = new Map<string, Promise<AgentImportResult>>();
  readonly #nativeActivations = new Map<string, Promise<AgentImportResult | undefined>>();
  #retired = false;
  constructor(private readonly options: {
    readonly storage: PartnerImportStorage;
    readonly home: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly prepareCreation: (selection: AgentImportSelection, nativePackage?: boolean) => string;
    readonly getPartner: (partnerId: string) => PartnerProfileRecord;
    readonly nativeRuntimeReady?: (partnerId: string) => boolean;
    readonly currentCanonicalSession?: (partnerId: string) => string | undefined;
    readonly adoptSettings: (partnerId: string, assertOwner: () => void) => Promise<void>;
    readonly effects: (context: PartnerImportEffectContext) => ImportEffects | Promise<ImportEffects>;
    readonly runPass: <T>(partnerId: string, action: () => Promise<T>) => Promise<T>;
    readonly assertServiceOwner: () => void;
    readonly now?: () => number;
    readonly onSaved?: (result: AgentImportResult, nativePackage?: ImportSnapshot["nativePackage"]) => void | Promise<void>;
  }) {}
  #now(): number { return (this.options.now ?? Date.now)(); }
  #present(result: AgentImportResult): AgentImportResult {
    const sessionId = this.options.currentCanonicalSession?.(result.partnerId);
    return sessionId ? { ...structuredClone(result), canonicalSessionId: sessionId } : structuredClone(result);
  }
  #assert(): void { this.options.assertServiceOwner(); if (this.#retired) throw new AgentImportError("OWNER_CHANGED"); }
  #readers(assertOwner: () => void) {
    return { home: this.options.home, env: this.options.environment, assertOwner, parseRoutineInput,
      readCronDatabase: (input: Parameters<typeof readOpenClawCronDatabase>[0]) => readOpenClawCronDatabase(input, assertOwner) };
  }
  #controller(scope: PartnerImportController): () => void {
    return () => { this.#assert(); scope.assertCurrent(); if (!scope.ownerKey) throw new AgentImportError("OWNER_CHANGED"); };
  }
  #prune(): void {
    for (const map of [this.#sources, this.#previews]) for (const [id, item] of map) if (item.expires <= this.#now()) map.delete(id);
  }
  #owned<T>(map: ReadonlyMap<string, OwnedValue<T>>, id: string, ownerKey: string): T {
    const entry = map.get(id);
    if (!entry || entry.expires <= this.#now() || entry.owner !== ownerKey) throw new AgentImportError("PREVIEW_EXPIRED"); return entry.value;
  }

  async packages(locale: string, scope: PartnerImportController): Promise<readonly PartnerPackageEntry[]> {
    const assertOwner = this.#controller(scope); assertOwner();
    const receipts = this.options.storage.listReceipts().filter(receipt => receipt.nativePackage && !receipt.cancelled && !receipt.creationRejected);
    const entries: PartnerPackageEntry[] = [];
    for (const id of PARTNER_PACKAGE_IDS) {
      const pkg = await readNativePartnerPackage(this.options.home, id); assertOwner();
      const installation = receipts.find(receipt => receipt.nativePackage?.packageId === id)?.result;
      entries.push({ ...localizedPartnerPackageEntry(pkg.entry, locale), ...(installation ? { installation: this.#present(installation) } : {}) });
    }
    return entries;
  }

  async invitePackage(identity: PartnerPackageIdentity, locale: string, scope: PartnerImportController): Promise<AgentImportResult> {
    const assertOwner = this.#controller(scope); assertOwner();
    const pkg = await readNativePartnerPackage(this.options.home, identity.packageId); assertOwner();
    if (pkg.identity.packageVersion !== identity.packageVersion || pkg.identity.packageHash !== identity.packageHash) throw new AgentImportError("SELECTION_CHANGED");
    const predecessor = this.#packageLanes.get(identity.packageId);
    const job = (predecessor ?? Promise.resolve()).catch(() => {}).then(async () => {
      assertOwner();
      const existing = this.options.storage.listReceipts().find(receipt => receipt.nativePackage?.packageId === identity.packageId && !receipt.cancelled && !receipt.creationRejected);
      if (existing) {
        if (existing.nativePackage?.packageVersion === identity.packageVersion && existing.nativePackage.packageHash !== identity.packageHash) throw new AgentImportError("SELECTION_CHANGED");
        if (existing.result.status === "complete") return await this.activatePackage(existing.result.partnerId) ?? existing.result;
        const pending = await this.options.storage.environment.read(existing.result.partnerId, assertOwner); assertOwner();
        if (pending?.pendingImport) return this.retry(existing.result.requestId, scope);
        if (existing.nativePackage?.packageVersion !== identity.packageVersion) return existing.result;
      }
      const requestId = existing?.result.requestId ?? randomUUID();
      const id = `package_${requestId}`; const invitationLocale = existing?.nativePackage?.locale ?? locale;
      applyNativeLocale(pkg, invitationLocale); pkg.snapshot.nativePackage!.locale = invitationLocale;
      this.#previews.set(id, { owner: scope.ownerKey, expires: this.#now() + PREVIEW_TTL_MS, value: pkg.snapshot, bytes: 0 });
      try {
        return await this.start({ previewId: id, requestId, name: pkg.snapshot.source.name,
          avatarImageBase64: pkg.snapshot.avatarImageBase64, entryIds: pkg.snapshot.items.map(item => item.view.id), takeover: false, deferSetup: false }, scope);
      } finally { this.#previews.delete(id); }
    });
    this.#packageLanes.set(identity.packageId, job);
    try { return this.#present(await job); } finally { if (this.#packageLanes.get(identity.packageId) === job) this.#packageLanes.delete(identity.packageId); }
  }

  registerGrokBotExport(request: RegisterGrokBotExportRequest, scope: PartnerImportController): Promise<AgentImportSource[]> {
    return this.#grokExports.register(request, scope.ownerKey, this.#readers(this.#controller(scope)));
  }

  async sources(scope: PartnerImportController, includeGrokBot = true): Promise<readonly AgentImportSource[]> {
    const assertOwner = this.#controller(scope); assertOwner(); this.#prune();
    const deps = this.#readers(assertOwner); const reader = createImportSourceReader(deps);
    const sources = await discoverImportSources(deps, reader, includeGrokBot); assertOwner();
    const result = includeGrokBot ? this.#grokExports.list(scope.ownerKey) : [];
    const grokIds = new Map<string, string>();
    for (const [id, source] of this.#sources) if (source.owner === scope.ownerKey) {
      if (source.value.kind === "grok-bot") grokIds.set(source.value.agentId, id);
      this.#sources.delete(id);
    }
    for (const source of sources) {
      const name = await reader.readName(source); assertOwner();
      const id = (source.kind === "grok-bot" ? grokIds.get(source.agentId) : undefined) ?? randomUUID();
      this.#sources.set(id, { owner: scope.ownerKey, expires: this.#now() + PREVIEW_TTL_MS, value: source, bytes: 0 });
      result.push({ id, kind: source.kind, name: name || `${source.kind} ${result.length + 1}` });
    }
    return result;
  }

  /** A real model selection completes only the runtime projection of an already saved package. */
  async activatePackage(partnerId: string): Promise<AgentImportResult | undefined> {
    this.#assert();
    if (this.options.nativeRuntimeReady?.(partnerId) !== true) return undefined;
    const previous = this.#nativeActivations.get(partnerId); if (previous) return previous;
    const task = this.options.runPass(partnerId, async () => {
      const assertOwner = () => { this.#assert(); if (this.#deletedPartners.has(partnerId)) throw new AgentImportError("IMPORT_CANCELLED"); };
      assertOwner(); const receipt = this.options.storage.listReceipts().find(row => row.result.partnerId === partnerId && row.nativePackage && row.result.saved && !row.cancelled);
      if (!receipt || receipt.checkpointCleared || receipt.result.canonicalSessionId !== undefined) return receipt?.result;
      const pending = (await this.options.storage.environment.read(partnerId, assertOwner))?.pendingImport;
      if (!pending) throw new AgentImportError("IMPORT_INTERRUPTED");
      const snapshot = await deserializeImportSnapshotAsync(pending.snapshotJson, assertOwner);
      const effects = await this.options.effects({ snapshot, selection: pending.selection, creationJson: pending.creationJson,
        publicationRedactions: snapshot.publicationRedactions ?? {}, assertOwner, activateNativePackage: true });
      try {
        await effects.createPartner(partnerId, pending.selection); assertOwner();
        for (const item of snapshot.items.filter(item => item.view.category === "skills" || item.view.category === "memory")) {
          await effects.importItem(partnerId, item, snapshot); assertOwner();
        }
        const sessionId = await effects.createConversation(partnerId);
        if (!sessionId) throw new AgentImportError("IMPORT_PARTNER_SETUP_REQUIRED");
        receipt.result.canonicalSessionId = sessionId; receipt.result.status = "complete";
        receipt.result.checks = receipt.result.checks.filter(check => check.entryId !== "runtime");
        this.options.storage.saveReceipt(receipt);
        await this.options.onSaved?.(receipt.result, receipt.nativePackage); assertOwner();
        await this.#clearCheckpoint(receipt);
      } catch (error) {
        assertOwner(); receipt.result.status = "needs-attention";
        receipt.result.checks = [...receipt.result.checks.filter(check => check.entryId !== "runtime"), { entryId: "runtime", status: "needs-attention", message: importFailureCode(error) }];
        this.options.storage.saveReceipt(receipt);
      }
      return receipt.result;
    });
    this.#nativeActivations.set(partnerId, task);
    try { return await task; } finally { if (this.#nativeActivations.get(partnerId) === task) this.#nativeActivations.delete(partnerId); }
  }

  async preview(sourceId: string, scope: PartnerImportController): Promise<AgentImportPreview> {
    const assertOwner = this.#controller(scope); assertOwner(); this.#prune();
    const registered = await this.#grokExports.preview(sourceId, scope.ownerKey, assertOwner);
    assertOwner();
    const source = registered?.source ?? this.#owned(this.#sources, sourceId, scope.ownerKey);
    const snapshot = registered ?? await inspectImportSource(source, this.#readers(assertOwner)); assertOwner();
    for (const [id, previous] of this.#previews) if (previous.owner === scope.ownerKey) this.#previews.delete(id);
    let bytes = snapshot.grokBotReview ? Buffer.byteLength(JSON.stringify(snapshot.grokBotReview)) + (snapshot.avatarImageBase64?.length ?? 0) : 0;
    await reserveSnapshotItems(snapshot.items, { reserve: count => { bytes += count; if (bytes > MAX_SNAPSHOT_BYTES) throw new AgentImportError("SOURCE_SNAPSHOT_TOO_LARGE"); }, reserveFile: count => { bytes += count + 256; if (bytes > MAX_SNAPSHOT_BYTES) throw new AgentImportError("SOURCE_SNAPSHOT_TOO_LARGE"); } }, assertOwner);
    const retained = [...this.#previews.values()];
    if (retained.length >= 4 || retained.reduce((total, value) => total + value.bytes, bytes) > MAX_SNAPSHOT_BYTES) throw new AgentImportError("SOURCE_SNAPSHOT_TOO_LARGE");
    const id = randomUUID(); this.#previews.set(id, { owner: scope.ownerKey, expires: this.#now() + PREVIEW_TTL_MS, value: snapshot, bytes, sourceId });
    const redact = createEnvironmentRedactor(snapshot.publicationRedactions ?? previewImportRedactions(snapshot.items));
    return { id, source: { id: sourceId, kind: source.kind, name: redact(source.name) }, name: redact(source.name),
      ...(snapshot.avatarImageBase64 ? { avatarImageBase64: snapshot.avatarImageBase64 } : {}),
      entries: snapshot.items.map(item => ({ ...item.view, name: redact(item.view.name),
        ...(item.view.description !== undefined ? { description: redact(item.view.description) } : {}) })) };
  }

  readPreview(previewId: string, scope: PartnerImportController): AgentImportPreview {
    const assertOwner = this.#controller(scope); assertOwner();
    const snapshot = this.#owned(this.#previews, previewId, scope.ownerKey);
    const redact = createEnvironmentRedactor(snapshot.publicationRedactions ?? previewImportRedactions(snapshot.items));
    return { id: previewId, source: { id: this.#previews.get(previewId)!.sourceId!, kind: snapshot.source.kind, name: redact(snapshot.source.name) }, name: redact(snapshot.source.name),
      ...(snapshot.avatarImageBase64 ? { avatarImageBase64: snapshot.avatarImageBase64 } : {}),
      entries: snapshot.items.map(item => ({ ...item.view, name: redact(item.view.name), ...(item.view.description !== undefined ? { description: redact(item.view.description) } : {}) })) };
  }

  #receipt(requestId: string, scope: PartnerImportController): ImportReceipt | undefined {
    const receipt = this.options.storage.readReceipt(requestId);
    const hash = receipt?.grokOwnerHash ?? this.#jobs.get(requestId)?.grokOwnerHash;
    if (hash !== undefined && scope.receiptPartnerId !== importedPartnerId(requestId) && hash !== fingerprint(scope.connectionId ?? scope.ownerKey)) {
      throw new AgentImportError("IMPORT_RECEIPT_MISSING");
    }
    return receipt;
  }

  async status(requestId: string, scope: PartnerImportController): Promise<AgentImportResult | undefined> {
    const assertOwner = this.#controller(scope); assertOwner();
    let receipt = this.#receipt(requestId, scope);
    if (receipt !== undefined && !receipt.checkpointSaved && this.#shouldRecoverRunning(receipt)) {
      await this.#recoverRunning(receipt, assertOwner);
      receipt = this.#receipt(requestId, scope);
    }
    assertOwner();
    return receipt ? this.#present(receipt.result) : (this.#jobs.has(requestId) ? { requestId, partnerId: importedPartnerId(requestId), status: "running", checks: [], saved: false, savedEntryIds: [] } : undefined);
  }
  entryNames(requestId: string): Readonly<Record<string, string>> { this.#assert(); return this.options.storage.readReceipt(requestId)?.entryNames ?? {}; }

  /** The accepted job uses service/Partner fences; closing a transport does not cancel saved work. */
  async start(selection: AgentImportSelection, scope: PartnerImportController,
    approve?: (review: PartnerImportReview) => Promise<void>): Promise<AgentImportResult> {
    const assertController = this.#controller(scope); assertController();
    const submissionHash = importSubmissionFingerprint(selection);
    const prior = this.#receipt(selection.requestId, scope);
    if (prior && prior.submissionHash !== submissionHash) throw new AgentImportError("REQUEST_ALREADY_USED");
    if (prior?.creationRejected || prior?.cancelled || prior?.result.status === "complete") { assertController(); return this.#present(prior.result); }
    let snapshot: ImportSnapshot; let creationJson: string;
    if (prior?.checkpointSaved) {
      const pending = (await this.options.storage.environment.read(prior.result.partnerId, assertController))?.pendingImport;
      assertController();
      if (!pending || importSubmissionFingerprint(pending.selection) !== submissionHash) throw new AgentImportError("REQUEST_ALREADY_USED");
      snapshot = await deserializeImportSnapshotAsync(pending.snapshotJson, assertController);
      creationJson = pending.creationJson;
    } else {
      snapshot = this.#owned(this.#previews, selection.previewId, scope.ownerKey);
      creationJson = this.options.prepareCreation({ ...selection, name: createEnvironmentRedactor(snapshot.publicationRedactions ?? previewImportRedactions(snapshot.items))(selection.name) }, snapshot.nativePackage !== undefined);
    }
    const selected = validateImportSelection(selection, snapshot);
    await validateImportRequestIdentity(snapshot, selection, prior); assertController();
    if (approve !== undefined && prior === undefined && !this.#jobs.has(selection.requestId)) {
      const redact = createEnvironmentRedactor(snapshot.publicationRedactions ?? previewImportRedactions(snapshot.items));
      await approve({ name: redact(selection.name), sourceName: redact(snapshot.source.name),
        entries: selected.map(({ view }) => ({ id: view.id, name: redact(view.name) })) });
      assertController();
      if (this.#owned(this.#previews, selection.previewId, scope.ownerKey) !== snapshot) throw new AgentImportError("SELECTION_CHANGED");
    }
    const grokOwnerHash = !prior && snapshot.source.kind === "grok-bot" ? fingerprint(scope.connectionId ?? scope.ownerKey) : prior?.grokOwnerHash;
    const result = await this.#dispatch(snapshot, selection, creationJson, false, false, grokOwnerHash); assertController(); return this.#present(result);
  }

  async retry(requestId: string, scope: PartnerImportController, resumeSetup = false): Promise<AgentImportResult> {
    const assertController = this.#controller(scope); assertController();
    const receipt = this.#receipt(requestId, scope);
    if (!receipt) throw new AgentImportError("IMPORT_RECEIPT_MISSING");
    if (receipt.cancelled || receipt.creationRejected) return this.#present(receipt.result);
    if (receipt.nativePackage && receipt.result.saved && receipt.result.canonicalSessionId === undefined && !receipt.checkpointCleared) {
      const activated = await this.activatePackage(receipt.result.partnerId); assertController();
      if (activated) return this.#present(activated);
    }
    if (receipt.result.status === "complete") return this.#present(receipt.result);
    const pending = (await this.options.storage.environment.read(receipt.result.partnerId, assertController))?.pendingImport;
    if (!pending) throw new AgentImportError("PREVIEW_EXPIRED");
    const snapshot = await deserializeImportSnapshotAsync(pending.snapshotJson, assertController); assertController();
    const result = await this.#dispatch(snapshot, pending.selection, pending.creationJson, false, resumeSetup, receipt.grokOwnerHash); assertController(); return this.#present(result);
  }

  async useCurrentSettings(partnerId: string, entryIds: readonly string[], scope: PartnerImportController): Promise<void> {
    const assertOwner = this.#controller(scope); assertOwner();
    if (!entryIds.length || entryIds.some(id => typeof id !== "string")) throw new AgentImportError("INVALID_SELECTION");
    await this.options.runPass(partnerId, async () => {
      assertOwner();
      const pending = (await this.options.storage.environment.read(partnerId, assertOwner))?.pendingImport;
      if (!pending || `agent_import_${fingerprint(pending.selection.requestId).slice(0, 32)}` !== partnerId) throw new AgentImportError("INVALID_SELECTION");
      const snapshot = await deserializeImportSnapshotAsync(pending.snapshotJson, assertOwner);
      const selected = new Set(entryIds);
      const admitted = new Set(validateImportSelection(pending.selection, snapshot).map(item => item.view.id));
      const items = snapshot.items.filter(item => selected.has(item.view.id));
      if (items.length !== selected.size || items.some(item => !admitted.has(item.view.id)
        || !item.automation && !["source-model", "source-tools"].includes(item.credential?.format ?? ""))) throw new AgentImportError("INVALID_SELECTION");
      const mappings = new Set(["SOURCE_TOOL_POLICY_NEEDS_MAPPING", "AUTOMATION_MODEL_NEEDS_MAPPING"]);
      for (const item of items) item.view.issues = item.view.issues?.filter(issue => !mappings.has(issue));
      const snapshotJson = await serializeImportSnapshotAsync(snapshot, assertOwner);
      const receipt = this.options.storage.readReceipt(pending.selection.requestId);
      if (!receipt || receipt.cancelled) throw new AgentImportError("IMPORT_CANCELLED");
      await this.options.adoptSettings(partnerId, assertOwner); assertOwner();
      await this.options.storage.environment.update(partnerId, assertOwner, current => {
        if (current.pendingImport?.selection.requestId !== pending.selection.requestId) throw new AgentImportError("SELECTION_CHANGED");
        current.pendingImport.snapshotJson = snapshotJson;
        for (const item of items) {
          const id = receipt.routines[item.view.id]?.id;
          const binding = id && current.automations[id];
          if (binding) binding.issues = binding.issues.filter(issue => !mappings.has(issue));
        }
      });
      assertOwner();
      receipt.result.checks = receipt.result.checks.map(check => selected.has(check.entryId) && mappings.has(check.message ?? "")
        ? { ...check, status: items.find(item => item.view.id === check.entryId)?.automation ? "needs-attention" : "copied", message: "IMPORT_SETUP_DEFERRED" } : check);
      this.options.storage.saveReceipt(receipt);
    });
    assertOwner();
  }

  async waitForRequest(requestId: string): Promise<AgentImportResult> {
    const job = this.#jobs.get(requestId);
    if (job) return job.promise;
    this.#assert(); const receipt = this.options.storage.readReceipt(requestId);
    if (!receipt) throw new AgentImportError("IMPORT_RECEIPT_MISSING"); return receipt.result;
  }

  async #dispatch(snapshot: ImportSnapshot, selection: AgentImportSelection, creationJson: string, reconcileOnly = false, resumeSetup = false, grokOwnerHash?: string): Promise<AgentImportResult> {
    this.#assert();
    const submissionHash = importSubmissionFingerprint(selection);
    const running = this.#jobs.get(selection.requestId);
    if (running) {
      if (running.submissionHash !== submissionHash || running.grokOwnerHash !== grokOwnerHash) throw new AgentImportError("REQUEST_ALREADY_USED");
      return this.#accepted(selection.requestId, running.promise);
    }
    const partnerId = importedPartnerId(selection.requestId);
    const assertOwner = () => { this.#assert(); if (this.#deletedPartners.has(partnerId)) throw new AgentImportError("IMPORT_CANCELLED"); };
    const selected = validateImportSelection(selection, snapshot);
    const recapturing = selected.some(item => item.captureIssue || item.filesComplete === false);
    const masks: Record<string, string> = {};
    extendRedactions(masks, snapshot.publicationRedactions ?? previewImportRedactions(snapshot.items));
    extendRedactions(masks, selectedImportRedactions(selected));
    const context: PartnerImportEffectContext = { snapshot, selection, creationJson, publicationRedactions: masks, assertOwner };
    const redact = () => createEnvironmentRedactor(masks);
    const pass = async (reconcile: boolean) => this.options.runPass(partnerId, async () => {
    if (snapshot.source.kind === "openclaw" && this.options.storage.readReceipt(selection.requestId)?.checkpointSaved) {
      // Older checkpoints may lack the source's Discord masks. Re-read the
      // same source when available before publishing any remaining copies.
      try { extendRedactions(masks, await createImportSourceReader(this.#readers(assertOwner)).readRedactions(snapshot.source)); }
      catch { assertOwner(); }
    }
    assertOwner(); const effects = await this.options.effects(context); assertOwner();
    const deps: TransferDeps = {
      ...effects, assertOwner,
      readReceipt: async requestId => { assertOwner(); return this.options.storage.readReceipt(requestId); },
      readSkillConfig: async (source, budget) => createImportSourceReader(this.#readers(assertOwner), budget).readConfig(path.dirname(source.configFile), source.configFile),
      saveReceipt: async receipt => {
        assertOwner(); receipt.entryNames = Object.fromEntries(selected.map(item => [item.view.id, redact()(item.view.name)]));
        if (grokOwnerHash !== undefined) receipt.grokOwnerHash = grokOwnerHash;
        return this.options.storage.saveReceipt(receipt);
      },
      validateItems: async items => {
        if (recapturing) extendRedactions(masks, await createImportSourceReader(this.#readers(assertOwner)).readRedactions(snapshot.source));
        extendRedactions(masks, selectedImportRedactions(items));
        await reserveSnapshotItems(items, createImportBudget(undefined, assertOwner), assertOwner);
        await effects.validateItems?.(items); assertOwner();
      },
      saveCheckpoint: async (partnerId, items) => {
        const publicationRedactions = retainedImportRedactions(items, masks);
        const checkpoint = { ...snapshot, items, publicationRedactions };
        const snapshotJson = await serializeImportSnapshotAsync(checkpoint, assertOwner); assertOwner();
        const existing = await this.options.storage.environment.read(partnerId, assertOwner);
        if (existing) await this.options.storage.environment.update(partnerId, assertOwner, value => { value.pendingImport = { selection, snapshotJson, creationJson }; value.contentRedactions = publicationRedactions; });
        else {
          const environment = emptyImportedEnvironment(snapshot.source);
          environment.pendingImport = { selection, snapshotJson, creationJson }; environment.contentRedactions = publicationRedactions;
          await this.options.storage.environment.write(partnerId, environment, assertOwner);
        }
      },
    };
    let result: AgentImportResult;
    try { result = await transferPartnerImport(snapshot, selection, deps, reconcile, resumeSetup); }
    catch (error) {
      if (!(error instanceof PartnerStoreError) || error.code !== "PARTNER_NAME_CONFLICT") throw error;
      assertOwner();
      const receipt = this.options.storage.readReceipt(selection.requestId);
      if (!receipt?.checkpointSaved || receipt.cancelled || receipt.partnerCreated || receipt.environmentSaved || receipt.result.saved ||
        receipt.result.canonicalSessionId !== undefined || receipt.result.partnerId !== partnerId) throw error;
      try { this.options.getPartner(partnerId); }
      catch (lookupError) {
        if (!(lookupError instanceof PartnerStoreError) || lookupError.code !== "PARTNER_NOT_FOUND") throw lookupError;
        assertOwner();
        return this.options.storage.rejectUncreatedPartner(receipt);
      }
      throw error;
    }
      assertOwner();
      await this.options.onSaved?.(result, snapshot.nativePackage); assertOwner();
      if (result.status === "complete") await this.#clearCheckpoint(this.options.storage.readReceipt(selection.requestId)!);
      return result;
    });
    const job = (async () => {
      for (let attempt = 0; ; attempt++) {
        const result = await pass(reconcileOnly || attempt > 0);
        if (result.status !== "running") return result;
        if (attempt >= 2) {
          const receipt = this.options.storage.readReceipt(selection.requestId)!; receipt.result.status = "needs-attention";
          this.options.storage.saveReceipt(receipt); return receipt.result;
        }
        await delay(5_000); assertOwner();
      }
    })().catch(error => {
      assertOwner(); if (error instanceof AgentImportError && error.code === "REQUEST_ALREADY_USED") throw error;
      const receipt = this.options.storage.readReceipt(selection.requestId); if (!receipt || receipt.cancelled || receipt.creationRejected) throw error;
      receipt.result.status = "needs-attention";
      receipt.result.checks = [...receipt.result.checks.filter(check => check.entryId !== "import"), { entryId: "import", status: "needs-attention", message: importFailureCode(error) }];
      this.options.storage.saveReceipt(receipt); return receipt.result;
    }).finally(() => { if (this.#jobs.get(selection.requestId)?.promise === job) this.#jobs.delete(selection.requestId); });
    this.#jobs.set(selection.requestId, { promise: job, submissionHash, grokOwnerHash }); void job.catch(() => {});
    return this.#accepted(selection.requestId, job);
  }

  async #accepted(requestId: string, job: Promise<AgentImportResult>): Promise<AgentImportResult> {
    const early = await Promise.race([job.then(result => ({ result })), new Promise<{ result?: undefined }>(resolve => setTimeout(() => resolve({}), 25))]);
    this.#assert(); const result = early.result ?? this.options.storage.readReceipt(requestId)?.result;
    if (!result) return job; return result;
  }

  /** Startup repairs interrupted transitions while leaving definitive failed checks for explicit retry. */
  async recover(): Promise<void> {
    this.#assert();
    for (const receipt of this.options.storage.listReceipts()) {
      this.#assert(); if (receipt.cancelled || receipt.creationRejected) continue;
      if (receipt.result.status === "complete" && receipt.checkpointSaved) {
        if (receipt.nativePackage && !receipt.result.canonicalSessionId) { await this.activatePackage(receipt.result.partnerId); continue; }
        if (receipt.nativePackage) await this.options.onSaved?.(receipt.result, receipt.nativePackage);
        if (!receipt.checkpointCleared) await this.#clearCheckpoint(receipt); continue;
      }
      if (this.#shouldRecoverRunning(receipt)) await this.#recoverRunning(receipt, () => this.#assert());
    }
  }

  #shouldRecoverRunning(receipt: ImportReceipt): boolean {
    return !receipt.cancelled && receipt.creationRejected === undefined && !receipt.checkpointCleared
      && receipt.result.status === "running" && !this.#jobs.has(receipt.result.requestId);
  }

  async #recoverRunning(receipt: ImportReceipt, assertOwner: () => void): Promise<void> {
    const { requestId, partnerId } = receipt.result;
    const assertOriginal = () => {
      assertOwner();
      const current = this.options.storage.readReceipt(requestId);
      if (current === undefined || !this.#shouldRecoverRunning(current) || current.result.partnerId !== partnerId
        || current.submissionHash !== receipt.submissionHash || current.selectionHash !== receipt.selectionHash
        || current.checkpointSaved !== receipt.checkpointSaved || this.#deletedPartners.has(partnerId)) return undefined;
      return current;
    };
    const needsAttention = (current: ImportReceipt, message: string) => {
      current.result.status = "needs-attention";
      current.result.checks = [...current.result.checks.filter(check => check.entryId !== "import"),
        { entryId: "import", status: "needs-attention", message }];
      this.options.storage.saveReceipt(current);
    };
    const checkpoint = (await this.options.storage.environment.read(partnerId, assertOwner))?.pendingImport;
    const current = assertOriginal();
    if (current === undefined) return;
    if (checkpoint === undefined) {
      needsAttention(current, "IMPORT_INTERRUPTED");
      return;
    }
    if (checkpoint.selection.requestId !== requestId || partnerId !== importedPartnerId(requestId)) {
      needsAttention(current, "REQUEST_ALREADY_USED");
      return;
    }
    let snapshot: ImportSnapshot;
    try {
      snapshot = await deserializeImportSnapshotAsync(checkpoint.snapshotJson, assertOwner);
      await validateImportRequestIdentity(snapshot, checkpoint.selection, current);
    } catch (error) {
      const failed = assertOriginal();
      if (failed !== undefined) needsAttention(failed, importFailureCode(error));
      return;
    }
    const ready = assertOriginal();
    if (ready === undefined) return;
    if (!ready.checkpointSaved) {
      // The validated, encrypted checkpoint may have committed before its receipt marker.
      ready.checkpointSaved = true;
      this.options.storage.saveReceipt(ready);
    }
    await this.#dispatch(snapshot, checkpoint.selection, checkpoint.creationJson, true, false, ready.grokOwnerHash);
  }

  async #clearCheckpoint(receipt: ImportReceipt): Promise<void> {
    if (receipt.nativePackage && !receipt.result.canonicalSessionId) return;
    const assertOwner = () => this.#assert(); assertOwner();
    const environment = await this.options.storage.environment.read(receipt.result.partnerId, assertOwner);
    if (environment?.pendingImport) await this.options.storage.environment.update(receipt.result.partnerId, assertOwner, value => { delete value.pendingImport; });
    assertOwner(); receipt.checkpointCleared = true; this.options.storage.saveReceipt(receipt);
  }

  /** The lifecycle Owner calls this inside its profile lane after target routines have stopped. */
  async prepareDeletion(partnerId: string): Promise<void> {
    this.#assert(); this.#deletedPartners.add(partnerId);
    const assertOwner = () => this.#assert();
    for (const receipt of this.options.storage.listReceipts().filter(row => row.result.partnerId === partnerId)) {
      receipt.cancelled = true; receipt.result.status = "needs-attention";
      receipt.result.checks = [...receipt.result.checks.filter(check => check.entryId !== "import"), { entryId: "import", status: "needs-attention", message: "IMPORT_CANCELLED" }];
      this.options.storage.saveReceipt(receipt);
      let environment: ImportedEnvironment | undefined;
      for (const [entryId, milestone] of Object.entries(receipt.routines)) {
        if (milestone.sourceRestored || !["pausing-source", "source-paused", "complete"].includes(milestone.phase)) continue;
        if (milestone.phase === "complete" && !receipt.result.checks.some(check => check.entryId === entryId && check.status === "taken-over")) continue;
        // A retry after environment retirement still owns directory and runtime cleanup.
        environment ??= await this.options.storage.environment.read(partnerId, assertOwner);
        const binding = environment?.automations[milestone.id]; if (!environment || !binding) throw new AgentImportError("CREDENTIAL_STORAGE_UNAVAILABLE");
        await this.options.storage.environment.update(partnerId, assertOwner, value => { value.automations[milestone.id]!.handover = "pending"; });
        await changeSourceAutomationState(environment.source, { automation: { sourceId: binding.sourceId, original: binding.original } }, true,
          this.#readers(assertOwner), assertOwner);
        milestone.sourceRestored = true; this.options.storage.saveReceipt(receipt); assertOwner();
      }
    }
    await this.options.storage.removeExecutionDirectories(partnerId, assertOwner);
    await this.options.storage.environment.remove(partnerId, assertOwner);
  }

  async close(): Promise<void> {
    this.#retired = true; this.#sources.clear(); this.#previews.clear(); this.#grokExports.clear();
    await Promise.allSettled([...this.#jobs.values()].map(job => job.promise).concat([...this.#nativeActivations.values()].map(job => job.then(value => value!))));
  }
}

function extendRedactions(target: Record<string, string>, source: Readonly<Record<string, string>>): void {
  const values = new Set(Object.values(target)); let ordinal = Object.keys(target).length;
  for (const value of Object.values(source)) {
    if (!value || values.has(value)) continue;
    while (Object.hasOwn(target, `import_content_${ordinal}`)) ordinal++;
    target[`import_content_${ordinal++}`] = value; values.add(value);
  }
}
