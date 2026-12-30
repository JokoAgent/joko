import { extensionListing } from "./extension-listing.js";
import { approvedEngineModel, type EngineModelRoute } from "./extension-engine-model.js";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { EXTENSION_MESSAGE_ACCESS, EXTENSION_LIVE_STATUS_PERMISSION, extensionMessagePermission } from "@joko/contracts";

import { EXTENSION_COMPOSER_ATTACHMENT_PERMISSION, EXTENSION_COMPOSER_COMPLETION_PERMISSION, EXTENSION_COMPOSER_PET_PERMISSION, EXTENSION_HOST_UI_PERMISSION, EXTENSION_HOST_UI_CONTEXT_PERMISSION, EXTENSION_HOST_UI_VISIBILITY_PERMISSION, EXTENSION_APPEARANCE_FIELDS, extensionAppearancePermission, EXTENSION_COMPOSER_DRAFT_PERMISSION, EXTENSION_LIVE_SCREEN_PERMISSION, EXTENSION_REMOTE_STATUS_PERMISSION } from "@joko/contracts";
import type { RuntimeCommand, RuntimeToolDescriptor } from "@joko/core";
import { operationBodyHash, type OperationalStore } from "@joko/store";

import type { CredentialKind, CredentialManager } from "./credential-manager.js";
import type { ExtensionRuntimeDescriptor, ExtensionRoutineEventsDescriptor, ExtensionMainViewDescriptor, ExtensionTaskViewDescriptor, ExtensionSettingsDescriptor, ExtensionRecommendationDescriptor, ExtensionTaskEngineDescriptor, ExtensionHostUiDescriptor } from "./extension-surface-manifest.js";
import { BROWSER_PAGE_CONTROL_PERMISSION_ID, EXTENSION_NODE_PERMISSION_ID } from "./extension-surface-manifest.js";
import type { ExtensionSourceDescriptor } from "./extension-source-manager.js";
import type { McpServerDescriptor, McpServerInput } from "./mcp-router.js";
import type { PiResourceDescriptor } from "./resource-manager.js";
import { extensionNetworkCredentialReference } from "./extension-cards/network-manifest.js";

export type ExtensionCatalogSource = "local" | "market";
export type ExtensionInstallState = "available" | "installing" | "installed" | "update_available" | "error";
export type ExtensionSetupState = "not_required" | "required" | "in_progress" | "ready" | "cancelled" | "failed";
export type ExtensionSetupFieldKind = "text" | "secret" | "oauth" | "confirmation";

export interface ExtensionToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly requiresPermission: boolean;
}

export interface ExtensionPermissionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly required: boolean;
  readonly granted: boolean;
}

export interface ExtensionCommandDescriptor {
  readonly name: string;
  readonly description: string;
  readonly sessionId: string;
}

export interface ExtensionSetupFieldDescriptor {
  readonly selectedModel?: string;
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly kind: ExtensionSetupFieldKind;
  readonly required: boolean;
  readonly configured: boolean;
  readonly options: readonly string[];
}

export interface ExtensionSetupDescriptor {
  readonly state: ExtensionSetupState;
  readonly attemptId?: string;
  readonly revision: bigint;
  readonly fields: readonly ExtensionSetupFieldDescriptor[];
  readonly error?: string;
}

export interface ExtensionCatalogDescriptor {
  readonly addedAt?: number;
  readonly packageUpdatedAt?: number;
  readonly recentIndex?: number;
  readonly pendingRecommendation?: true;
  readonly id: string;
  readonly revision: bigint;
  readonly owner:
    | { readonly kind: "resource"; readonly resourceId: string; readonly discoveredRevision: string; readonly resourceVersion: bigint }
    | { readonly kind: "mcp"; readonly serverId: string; readonly serverRevision: bigint }
    | {
        readonly kind: "source";
        readonly sourceId: string;
        readonly sourceRevision: bigint;
        readonly entryId: string;
        readonly contentRevision: string;
      };
  readonly source: ExtensionCatalogSource;
  readonly installed: boolean;
  readonly installState: ExtensionInstallState;
  readonly name: string;
  readonly version?: string;
  readonly update?: {
    readonly sourceId: string;
    readonly sourceRevision: bigint;
    readonly entryId: string;
    readonly contentRevision: string;
    readonly availableVersion?: string;
    readonly sourceReplacement: boolean;
  };
  readonly author?: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly hostUiPromptDeferred?: boolean;
  /** Private installed entry identity, never executable bytes in public contracts. */
  readonly runtimeEntryPath?: string;
  readonly mainView?: ExtensionMainViewDescriptor & { readonly extensionEntry: string };
  readonly taskView?: ExtensionTaskViewDescriptor & { readonly extensionEntry: string };
  readonly hostUi?: ExtensionHostUiDescriptor & { readonly extensionEntry: string };
  readonly settings?: ExtensionSettingsDescriptor & { readonly extensionEntry: string };
  readonly library?: { readonly schemaVersion: 1; readonly extensionEntry: string };
  readonly routineEvents?: ExtensionRoutineEventsDescriptor & { readonly extensionEntry: string };
  readonly runtime?: ExtensionRuntimeDescriptor & { readonly extensionEntry: string };
  readonly sidebarSupported: boolean;
  readonly sidebarVisible: boolean;
  readonly tools: readonly ExtensionToolDescriptor[];
  readonly permissions: readonly ExtensionPermissionDescriptor[];
  readonly commands: readonly ExtensionCommandDescriptor[];
  readonly marketCategory?: string;
  readonly iconPngBase64?: string;
  readonly recommendations?: readonly ExtensionRecommendationDescriptor[];
  readonly setup: ExtensionSetupDescriptor;
  readonly useSupported: boolean;
  readonly error?: string;
}

export interface ExtensionCatalogSnapshot {
  readonly revision: bigint;
  readonly entries: readonly ExtensionCatalogDescriptor[];
  readonly recoveredFromCorruption: boolean;
}

export interface ExtensionRuntimeObservation {
  readonly sessionId: string;
  readonly commands?: readonly RuntimeCommand[];
  readonly tools?: readonly RuntimeToolDescriptor[];
}

export interface ExtensionCatalogManagerOptions {
  readonly modelChoices?: () => readonly EngineModelRoute[];
  readonly store: OperationalStore;
  readonly credentials: CredentialManager;
  readonly scopeId?: string;
  readonly now?: () => number;
}

export type ExtensionOwnerBinding =
  | { readonly kind: "resource"; readonly resourceId: string; readonly discoveredRevision: string; readonly resourceVersion: bigint }
  | { readonly kind: "mcp"; readonly serverId: string; readonly serverRevision: bigint }
  | {
      readonly kind: "source";
      readonly sourceId: string;
      readonly sourceRevision: bigint;
      readonly entryId: string;
      readonly contentRevision: string;
    };

export interface ApprovedExtensionTaskEngine {
  readonly extensionId: string;
  readonly extensionEntry: string;
  readonly binding: Extract<ExtensionOwnerBinding, { kind: "resource" }>;
  readonly engine: ExtensionTaskEngineDescriptor;
  readonly accountAuthority?: string;
  readonly modelRoute?: EngineModelRoute;
  readonly assertCurrent: () => void;
}

interface SetupRequirement {
  readonly modelChoices?: readonly EngineModelRoute[];
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly kind: ExtensionSetupFieldKind;
  readonly required: boolean;
  readonly credentialReferenceId?: string;
  readonly credentialKinds?: readonly CredentialKind[];
  readonly options?: readonly string[];
}

interface ExtensionDefinition {
  readonly id: string;
  readonly bindingKey: string;
  readonly managedPackage?: boolean;
  readonly runtimeEntryPath?: string;
  readonly binding: ExtensionOwnerBinding;
  readonly source: ExtensionCatalogSource;
  readonly installed: boolean;
  readonly installState: ExtensionInstallState;
  readonly name: string;
  readonly version?: string;
  readonly update?: {
    readonly sourceId: string;
    readonly sourceRevision: bigint;
    readonly entryId: string;
    readonly contentRevision: string;
    readonly availableVersion?: string;
    readonly sourceReplacement: boolean;
  };
  readonly author?: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly mainView?: ExtensionMainViewDescriptor & { readonly extensionEntry: string };
  readonly taskView?: ExtensionTaskViewDescriptor & { readonly extensionEntry: string };
  readonly hostUi?: ExtensionHostUiDescriptor & { readonly extensionEntry: string };
  readonly settings?: ExtensionSettingsDescriptor & { readonly extensionEntry: string };
  readonly library?: { readonly schemaVersion: 1; readonly extensionEntry: string };
  readonly routineEvents?: ExtensionRoutineEventsDescriptor & { readonly extensionEntry: string };
  readonly runtime?: ExtensionRuntimeDescriptor & { readonly extensionEntry: string };
  readonly taskEngines?: readonly ExtensionTaskEngineDescriptor[];
  readonly sidebarSupported: boolean;
  readonly tools: readonly ExtensionToolDescriptor[];
  readonly permissions: readonly Omit<ExtensionPermissionDescriptor, "granted">[];
  readonly marketCategory?: string;
  readonly iconPngBase64?: string;
  readonly recommendations: readonly ExtensionRecommendationDescriptor[];
  readonly setupRequirements: readonly SetupRequirement[];
  readonly authorityIdentity: string;
  readonly projectionIdentity: string;
  readonly error?: string;
}

type StoredAttemptState = "in_progress" | "ready" | "cancelled" | "failed";

interface StoredSetupAttempt {
  readonly id: string;
  readonly authorityIdentity: string;
  readonly state: StoredAttemptState;
  readonly values: Readonly<Record<string, string | boolean>>;
  readonly credentialGenerations: Readonly<Record<string, string>>;
  readonly revision: string;
  readonly updatedAt: number;
  readonly error?: string;
}

interface StoredAuthorization {
  readonly attemptId?: string;
  readonly hostUiPromptDeferred?: boolean;
  readonly authorityIdentity: string;
  readonly values: Readonly<Record<string, string | boolean>>;
  readonly credentialGenerations: Readonly<Record<string, string>>;
  readonly completedAt: number;
}

interface InstallationActivity {
  readonly addedAt: number;
  readonly contentIdentity: string;
  readonly pendingRecommendation: boolean;
  readonly packageUpdatedAt?: number;
}

function installationActivity(definition: ExtensionDefinition, now: number, previous?: InstallationActivity | null): InstallationActivity | null {
  if (!definition.installed) return null;
  // Resource versions also advance on approvals and enable changes. Only adopted content counts here.
  const contentIdentity = digest(definition.binding.kind === "resource" ? definition.binding.discoveredRevision : definition.bindingKey);
  if (!previous) return { addedAt: now, contentIdentity, pendingRecommendation: definition.managedPackage === true };
  return previous.contentIdentity === contentIdentity ? previous : { ...previous, contentIdentity, packageUpdatedAt: now };
}

interface StoredExtensionRecord {
  readonly installation: InstallationActivity | null;
  readonly id: string;
  readonly bindingKey: string;
  readonly authorityIdentity: string;
  readonly projectionIdentity: string;
  readonly sidebarVisible: boolean;
  readonly revision: string;
  readonly updatedAt: number;
  readonly authorization?: StoredAuthorization;
  readonly attempt?: StoredSetupAttempt;
}

interface StoredExtensionCatalog {
  readonly recentIds: readonly string[];
  readonly format: 1;
  readonly revision: string;
  readonly records: readonly unknown[];
}

interface SetupCredentialTicket {
  readonly extensionId: string;
  readonly attemptId: string;
  readonly fieldId: string;
  readonly credentialReferenceId: string;
  readonly kind: CredentialKind;
  readonly connectionId: string;
  readonly expiresAt: number;
}

const MAX_SETUP_UPLOAD_TICKETS = 128;
const EXTENSION_SETTING_KEY = "extension_catalog";
const EXTENSION_ID = /^extension_[a-f0-9]{32}$/u;
const DECIMAL_REVISION = /^(?:0|[1-9][0-9]*)$/u;
const FIELD_ID = /^[a-z][a-z0-9._:-]{0,127}$/u;

/**
 * Durable, capability-neutral owner for Extension presentation, setup, and
 * sidebar preferences. Executable bytes and secret material remain with the
 * managed Resource and Credential owners respectively.
 */
export class ExtensionCatalogManager {
  readonly #modelChoices: () => readonly EngineModelRoute[];
  readonly #store: OperationalStore;
  readonly #credentials: CredentialManager;
  readonly #scopeId: string;
  readonly #now: () => number;
  readonly #records = new Map<string, StoredExtensionRecord>();
  readonly #sidebarRecordBases = new WeakMap<StoredExtensionRecord, StoredExtensionRecord>();
  readonly #definitions = new Map<string, ExtensionDefinition>();
  readonly #tickets = new Map<string, SetupCredentialTicket>();
  readonly #managedCredentialReferences = new Set<string>();
  readonly #authorityChangeListeners = new Set<(extensionIds: readonly string[]) => void>();
  #catalogRevision = 0n;
  #recentIds: readonly string[] = [];
  #initialized = false;
  #recoveredFromCorruption = false;
  #recoveryPersistencePending = false;

  constructor(options: ExtensionCatalogManagerOptions) {
    this.#modelChoices = options.modelChoices ?? (() => []);
    this.#store = options.store;
    this.#credentials = options.credentials;
    this.#scopeId = options.scopeId ?? "orchestrator";
    this.#now = options.now ?? Date.now;
  }

  initialize(): void {
    if (this.#initialized) return;
    const stored = this.#store.findSetting<unknown>("service", this.#scopeId, EXTENSION_SETTING_KEY);
    if (stored !== undefined) {
      try {
        const catalog = validateStoredCatalog(stored.value);
        this.#catalogRevision = BigInt(catalog.revision);
        for (const raw of catalog.records) {
          const record = validateStoredRecord(raw);
          if (this.#records.has(record.id)) throw new Error("Extension catalog contains duplicate IDs.");
          this.#records.set(record.id, record);
        }
        if (catalog.recentIds.some(id => this.#records.get(id)?.installation == null)) throw new Error("Missing recent installation.");
        this.#recentIds = catalog.recentIds;
      } catch {
        // Catalog state contains no executable bytes or secrets. Reset it and
        // force every current definition through setup authorization again.
        this.#records.clear();
        this.#catalogRevision = 0n;
        this.#recoveredFromCorruption = true;
        this.#recoveryPersistencePending = true;
      }
    }
    for (const credential of this.#credentials.list()) {
      if (!/^extension-network:[a-f0-9]{64}$/u.test(credential.credentialReferenceId) || credential.providerId !== undefined
        || (credential.kind !== "header_secret" && credential.kind !== "api_key")) continue;
      this.#credentials.reserveManagedSecret({ credentialReferenceId: credential.credentialReferenceId, kind: credential.kind });
      this.#managedCredentialReferences.add(credential.credentialReferenceId);
    }
    this.#initialized = true;
  }

  onAuthorityChanged(listener: (extensionIds: readonly string[]) => void): () => void {
    this.#authorityChangeListeners.add(listener);
    return () => { this.#authorityChangeListeners.delete(listener); };
  }

  reconcile(
    resources: readonly PiResourceDescriptor[],
    mcpServers: readonly McpServerDescriptor[],
    sources: readonly ExtensionSourceDescriptor[] = []
  ): ExtensionCatalogSnapshot {
    this.#assertInitialized();
    const definitions = projectDefinitions(resources, mcpServers, sources, this.#modelChoices);
    const nextDefinitions = new Map(definitions.map((definition) => [definition.id, definition] as const));
    const previousRecords = new Map(this.#records);
    const previousDefinitions = new Map(this.#definitions);
    const previousCatalogRevision = this.#catalogRevision;
    const previousRecent = this.#recentIds;
    const previousRecoveryPersistencePending = this.#recoveryPersistencePending;
    const changedExtensionIds = new Set<string>();
    let changed = this.#recoveryPersistencePending;
    try {
      for (const definition of definitions) {
        const current = this.#records.get(definition.id);
        if (current === undefined || current.bindingKey !== definition.bindingKey) {
          const now = this.#now();
          this.#records.set(definition.id, {
            id: definition.id,
            installation: installationActivity(definition, now),
            bindingKey: definition.bindingKey,
            authorityIdentity: definition.authorityIdentity,
            projectionIdentity: definition.projectionIdentity,
            sidebarVisible: false,
            revision: "1",
            updatedAt: now
          });
          changedExtensionIds.add(definition.id);
          changed = true;
          continue;
        }
        const authorityChanged = current.authorityIdentity !== definition.authorityIdentity;
        const projectionChanged = current.projectionIdentity !== definition.projectionIdentity;
        if (!authorityChanged && !projectionChanged && definition.installed === (current.installation !== null)) continue;
        const now = this.#now();
        this.#records.set(definition.id, {
          ...current,
          installation: installationActivity(definition, now, current.installation),
          authorityIdentity: definition.authorityIdentity,
          projectionIdentity: definition.projectionIdentity,
          revision: increment(current.revision),
          updatedAt: now,
          ...(authorityChanged ? { authorization: undefined, attempt: undefined } : {})
        });
        changedExtensionIds.add(definition.id);
        changed = true;
      }

      for (const id of this.#records.keys()) {
        if (nextDefinitions.has(id)) continue;
        this.#records.delete(id);
        changedExtensionIds.add(id);
        changed = true;
      }
      this.#recentIds = this.#recentIds.filter(id => nextDefinitions.get(id)?.installed);
      this.#definitions.clear();
      for (const [id, definition] of nextDefinitions) this.#definitions.set(id, definition);
      if (changed) {
        this.#catalogRevision += 1n;
        this.#persist();
        this.#recoveryPersistencePending = false;
      }
    } catch (error) {
      this.#records.clear();
      for (const [id, record] of previousRecords) this.#records.set(id, record);
      this.#definitions.clear();
      for (const [id, definition] of previousDefinitions) this.#definitions.set(id, definition);
      this.#catalogRevision = previousCatalogRevision;
      this.#recentIds = previousRecent;
      this.#recoveryPersistencePending = previousRecoveryPersistencePending;
      throw error;
    }
    this.#pruneSetupTickets();
    this.#notifyAuthorityChanged(changedExtensionIds);
    return this.snapshot();
  }

  recordSuggestionUse(extensionId: string, expectedRevision: bigint): void {
    this.#assertInitialized();
    const definition = this.#requireDefinition(extensionId);
    const record = this.#requireRecord(extensionId, expectedRevision);
    if (!definition.installed || !record.installation) throw new Error("Select an installed Extension.");
    const previous = this.#recentIds;
    if (previous[0] === extensionId && !record.installation.pendingRecommendation) return;
    if (record.installation.pendingRecommendation) {
      this.#records.set(extensionId, { ...record, installation: { ...record.installation, pendingRecommendation: false } });
    }
    this.#recentIds = [extensionId, ...previous.filter(id => id !== extensionId)].slice(0, 100);
    // Refresh directory ordering without retiring the plugin's grants or open views.
    this.#catalogRevision++;
    try { this.#persist(); }
    catch (error) {
      this.#catalogRevision--;
      this.#recentIds = previous;
      this.#records.set(extensionId, record);
      throw error;
    }
  }

  snapshot(runtime?: ExtensionRuntimeObservation): ExtensionCatalogSnapshot {
    this.#assertInitialized();
    const entries = [...this.#definitions.values()]
      .map((definition) => this.#descriptor(definition, runtime))
      .sort((left, right) => left.name.localeCompare(right.name, "en") || left.id.localeCompare(right.id, "en"));
    return {
      revision: this.#catalogRevision,
      entries,
      recoveredFromCorruption: this.#recoveredFromCorruption
    };
  }

  get(extensionId: string, runtime?: ExtensionRuntimeObservation): ExtensionCatalogDescriptor {
    return this.#descriptor(this.#requireDefinition(extensionId), runtime);
  }

  binding(extensionId: string): ExtensionOwnerBinding {
    return this.#requireDefinition(extensionId).binding;
  }

  /** Only the explicitly approved GitLab entry can supply the host's MR reader. */
  approvedGitLabConnection() {
    this.#assertInitialized();
    const matches = [];
    for (const definition of this.#definitions.values()) {
      if (!definition.installed || !definition.enabled || definition.binding.kind !== "resource" || !definition.runtimeEntryPath) continue;
      const declaration = gitLabConnection(definition.name, definition.runtime);
      if (!declaration) continue;
      const record = this.#requireRecord(definition.id);
      if (!validAuthorization(definition, record.authorization, this.#credentials)) continue;
      matches.push({ extensionId: definition.id, revision: record.revision, declaration });
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  approvedTaskEngines(): readonly ApprovedExtensionTaskEngine[] {
    this.#assertInitialized();
    const result: ApprovedExtensionTaskEngine[] = [];
    for (const definition of this.#definitions.values()) {
      const record = this.#records.get(definition.id);
      const authorization = record?.authorization;
      if (!definition.enabled || !definition.installed || definition.binding.kind !== "resource" ||
        definition.runtimeEntryPath === undefined || authorization === undefined ||
        !validAuthorization(definition, authorization, this.#credentials)) continue;
      for (const engine of definition.taskEngines ?? []) {
        const permission = taskEnginePermissionId(engine.id);
        if (engine.protocol !== "acp" || authorization.values[permission] !== true) continue;
        const field = "task-engine-model:" + engine.id;
        const selected = engine.byokModel ? authorization.values[field] : undefined;
        const resolveModel = () => approvedEngineModel(this.#modelChoices(), selected, authorization.credentialGenerations[field]);
        const modelRoute = selected === undefined ? undefined : resolveModel();
        if (selected !== undefined && !modelRoute) continue;
        result.push({
          extensionId: definition.id,
          extensionEntry: definition.runtimeEntryPath,
          binding: definition.binding,
          engine: { ...engine },
          ...(modelRoute ? { modelRoute } : {}),
          ...(engine.accountWorker && authorization.values[`task-engine-accounts:${engine.id}`] === true ? {
            accountAuthority: operationBodyHash([definition.authorityIdentity, authorization])
          } : {}),
          assertCurrent: () => {
            const current = this.#requireDefinition(definition.id);
            const approved = this.#requireRecord(definition.id).authorization;
            if (!current.enabled || !current.installed || current.authorityIdentity !== definition.authorityIdentity ||
              approved !== authorization || !validAuthorization(current, approved, this.#credentials)
              || (modelRoute && !resolveModel())) {
              throw new Error("The task engine approval changed.");
            }
          }
        });
      }
    }
    return result;
  }

  setSidebarVisible(extensionId: string, visible: boolean, expectedRevision: bigint): ExtensionCatalogDescriptor {
    const definition = this.#requireDefinition(extensionId);
    if (!definition.sidebarSupported) throw new Error("Extension does not advertise a sidebar entry.");
    const current = this.#requireRecord(extensionId, expectedRevision);
    if (current.sidebarVisible === visible) return this.#descriptor(definition);
    const next = {
      ...current,
      sidebarVisible: visible,
      revision: increment(current.revision),
      updatedAt: this.#now()
    };
    this.#sidebarRecordBases.set(next, this.#sidebarRecordBases.get(current) ?? current);
    this.#replaceRecord(next);
    return this.#descriptor(definition);
  }

  beginSetup(extensionId: string, expectedRevision: bigint): ExtensionCatalogDescriptor {
    const definition = this.#requireDefinition(extensionId);
    if (definition.setupRequirements.length === 0) throw new Error("Extension does not require setup.");
    const current = this.#requireRecord(extensionId, expectedRevision);
    const credentialGenerations: Record<string, string> = {};
    for (const requirement of definition.setupRequirements) {
      if (requirement.credentialReferenceId === undefined) continue;
      const credential = this.#credentials.find(requirement.credentialReferenceId);
      if (credential !== undefined && requirement.credentialKinds?.includes(credential.kind) === true) {
        credentialGenerations[requirement.id] = credential.generation;
        this.#credentials.reserveManagedSecret({
          credentialReferenceId: requirement.credentialReferenceId,
          kind: credential.kind,
          ...(credential.providerId === undefined ? {} : { providerId: credential.providerId })
        });
        this.#managedCredentialReferences.add(requirement.credentialReferenceId);
      }
    }
    const nextRevision = BigInt(current.attempt?.revision ?? "0") + 1n;
    this.#replaceRecord({
      ...current,
      revision: increment(current.revision),
      updatedAt: this.#now(),
      attempt: {
        id: randomUUID(),
        authorityIdentity: definition.authorityIdentity,
        state: "in_progress",
        values: {},
        credentialGenerations,
        revision: nextRevision.toString(10),
        updatedAt: this.#now()
      }
    });
    return this.#descriptor(definition);
  }

  submitSetupInteraction(input: {
    readonly extensionId: string;
    readonly attemptId: string;
    readonly fieldId: string;
    readonly value: string | boolean;
    readonly expectedRevision: bigint;
  }): ExtensionCatalogDescriptor {
    const definition = this.#requireDefinition(input.extensionId);
    const current = this.#requireRecord(input.extensionId, input.expectedRevision);
    const attempt = requireActiveAttempt(current, input.attemptId, definition.authorityIdentity);
    const requirement = requireSetupRequirement(definition, input.fieldId);
    if (requirement.kind === "secret" || requirement.kind === "oauth") {
      throw new Error("Secret setup fields must use the credential channel.");
    }
    const clearModel = requirement.modelChoices !== undefined && input.value === "";
    const value = clearModel ? "" : normalizeInteractionValue(requirement, input.value);
    const model = requirement.modelChoices?.find(item => item.choice === value);
    if (requirement.modelChoices && !clearModel && !model) throw new Error("Choose an available local model.");
    const values = { ...attempt.values, [requirement.id]: value };
    const credentialGenerations = { ...attempt.credentialGenerations };
    if (model) credentialGenerations[requirement.id] = "sha256:" + model.generationId;
    if (clearModel) { delete values[requirement.id]; delete credentialGenerations[requirement.id]; }
    this.#replaceRecord({
      ...current,
      revision: increment(current.revision),
      updatedAt: this.#now(),
      attempt: {
        ...attempt,
        values, credentialGenerations,
        revision: increment(attempt.revision),
        updatedAt: this.#now()
      }
    });
    return this.#descriptor(definition);
  }

  beginSetupCredentialUpload(input: {
    readonly extensionId: string;
    readonly attemptId: string;
    readonly fieldId: string;
    readonly kind: CredentialKind;
    readonly connectionId: string;
  }): { readonly credentialUploadTicketId: string; readonly expiresAt: number; readonly maximumBytes: number } {
    this.#pruneSetupTickets();
    const definition = this.#requireDefinition(input.extensionId);
    const current = this.#requireRecord(input.extensionId);
    requireActiveAttempt(current, input.attemptId, definition.authorityIdentity);
    const requirement = requireSetupRequirement(definition, input.fieldId);
    if (requirement.credentialReferenceId === undefined || requirement.credentialKinds?.includes(input.kind) !== true) {
      throw new Error("Setup field does not accept this credential kind.");
    }
    const existing = this.#credentials.find(requirement.credentialReferenceId);
    if (existing !== undefined && existing.kind !== input.kind) {
      throw new Error("Revoke the existing setup credential before changing its kind.");
    }
    if (this.#tickets.size >= MAX_SETUP_UPLOAD_TICKETS) throw new Error("Too many pending extension setup uploads.");
    this.#credentials.reserveManagedSecret({ credentialReferenceId: requirement.credentialReferenceId, kind: input.kind });
    this.#managedCredentialReferences.add(requirement.credentialReferenceId);
    const connectionId = nonBlank(input.connectionId, "Connection ID");
    const ticket = this.#credentials.createUploadTicket({
      kind: input.kind,
      connectionId,
      credentialReferenceId: requirement.credentialReferenceId
    });
    this.#tickets.set(ticket.credentialUploadTicketId, {
      extensionId: definition.id,
      attemptId: input.attemptId,
      fieldId: requirement.id,
      credentialReferenceId: requirement.credentialReferenceId,
      kind: input.kind,
      connectionId,
      expiresAt: ticket.expiresAt
    });
    return ticket;
  }

  reserveImportedNetworkCredential(extensionId: string, revision: bigint, fieldKey: string, kind: "api_key" | "header_secret"): string {
    const definition = this.#requireDefinition(extensionId);
    this.#requireRecord(extensionId, revision);
    const field = requireSetupRequirement(definition, "network-secret:" + fieldKey);
    if (!definition.installed || definition.binding.kind !== "resource" || field.kind !== "secret"
      || !field.credentialReferenceId || !field.credentialKinds?.includes(kind)) {
      throw new Error("The current installed plugin does not own the reviewed credential field.");
    }
    this.#credentials.reserveManagedSecret({ credentialReferenceId: field.credentialReferenceId, kind });
    this.#managedCredentialReferences.add(field.credentialReferenceId);
    return field.credentialReferenceId;
  }

  async commitSetupCredential(input: {
    readonly extensionId: string;
    readonly attemptId: string;
    readonly fieldId: string;
    readonly credentialUploadTicketId: string;
    readonly connectionId: string;
    readonly expectedRevision: bigint;
    readonly assertCurrent?: () => void;
  }): Promise<ExtensionCatalogDescriptor> {
    this.#pruneSetupTickets();
    const definition = this.#requireDefinition(input.extensionId);
    const current = this.#requireRecord(input.extensionId, input.expectedRevision);
    const attempt = requireActiveAttempt(current, input.attemptId, definition.authorityIdentity);
    const requirement = requireSetupRequirement(definition, input.fieldId);
    const ticket = this.#tickets.get(input.credentialUploadTicketId);
    if (ticket === undefined || ticket.extensionId !== definition.id || ticket.attemptId !== attempt.id
      || ticket.fieldId !== requirement.id || ticket.connectionId !== input.connectionId
      || ticket.credentialReferenceId !== requirement.credentialReferenceId) {
      throw new Error("Credential ticket does not belong to this setup field.");
    }
    const assertSetupCurrent = () => {
      input.assertCurrent?.();
      const live = this.#requireDefinition(input.extensionId);
      const record = this.#requireRecord(input.extensionId, input.expectedRevision);
      if (live.authorityIdentity !== definition.authorityIdentity || record !== current
        || this.#tickets.get(input.credentialUploadTicketId) !== ticket || ticket.expiresAt <= this.#now()) {
        throw new Error("Extension setup changed concurrently.");
      }
      requireActiveAttempt(record, input.attemptId, live.authorityIdentity);
    };
    assertSetupCurrent();
    await this.#credentials.commitManagedUpload({
      credentialUploadTicketId: input.credentialUploadTicketId,
      credentialReferenceId: ticket.credentialReferenceId,
      displayName: `${definition.name} · ${requirement.label}`,
      kind: ticket.kind,
      connectionId: ticket.connectionId,
      adoption: {
        assertCurrent: assertSetupCurrent,
        commit: credential => {
          this.#replaceRecord({
            ...current,
            revision: increment(current.revision),
            updatedAt: this.#now(),
            attempt: {
              ...attempt,
              credentialGenerations: { ...attempt.credentialGenerations, [requirement.id]: credential.generation },
              revision: increment(attempt.revision),
              updatedAt: this.#now()
            }
          });
          this.#tickets.delete(input.credentialUploadTicketId);
        }
      }
    }).catch(error => {
      if (this.#tickets.get(input.credentialUploadTicketId) !== ticket) {
        this.#credentials.retireManagedUpload({ ...ticket, credentialUploadTicketId: input.credentialUploadTicketId });
      }
      throw error;
    });
    return this.#descriptor(definition);
  }

  completeSetup(extensionId: string, attemptId: string, expectedRevision: bigint): ExtensionCatalogDescriptor {
    const definition = this.#requireDefinition(extensionId);
    const current = this.#requireRecord(extensionId, expectedRevision);
    const attempt = requireActiveAttempt(current, attemptId, definition.authorityIdentity);
    assertSetupComplete(definition, attempt, this.#credentials);
    const completedAt = this.#now();
    this.#replaceRecord({
      ...current,
      revision: increment(current.revision),
      updatedAt: completedAt,
      authorization: {
        attemptId: attempt.id,
        authorityIdentity: definition.authorityIdentity,
        values: { ...attempt.values },
        credentialGenerations: { ...attempt.credentialGenerations },
        completedAt
      },
      attempt: {
        ...attempt,
        state: "ready",
        revision: increment(attempt.revision),
        updatedAt: completedAt,
        error: undefined
      }
    });
    return this.#descriptor(definition);
  }

  reviewHostUi(extensionId: string, expectedRevision: bigint, attemptId: string,
    decision: "enable" | "disable" | "defer"): ExtensionCatalogDescriptor {
    const definition = this.#requireDefinition(extensionId);
    const record = this.#requireRecord(extensionId, expectedRevision);
    const { authorization, attempt } = record;
    const prompt = this.#descriptor(definition).hostUiPromptDeferred;
    if (prompt === undefined || !attempt || !authorization || authorization.attemptId !== attemptId
      || attempt.id !== attemptId || !["enable", "disable", "defer"].includes(decision))
      throw new Error("The original plugin controls setup is unavailable.");
    const enabled = authorization.values[EXTENSION_HOST_UI_PERMISSION] === true;
    if (decision === "defer" ? prompt || enabled : enabled === (decision === "enable"))
      throw new Error("The plugin controls decision has changed.");
    const now = this.#now();
    const update = (values: StoredSetupAttempt["values"]) => decision === "defer" ? values
      : { ...values, [EXTENSION_HOST_UI_PERMISSION]: decision === "enable" };
    // Never replay the setup flow. Keep every other decision and credential generation intact.
    this.#replaceRecord({ ...record, revision: increment(record.revision), updatedAt: now,
      authorization: { ...authorization, values: update(authorization.values), hostUiPromptDeferred: decision !== "enable" },
      attempt: decision === "defer" ? attempt : { ...attempt, values: update(attempt.values),
        revision: increment(attempt.revision), updatedAt: now }
    });
    return this.#descriptor(definition);
  }

  failSetup(extensionId: string, attemptId: string, error: string): ExtensionCatalogDescriptor {
    const definition = this.#requireDefinition(extensionId);
    const current = this.#requireRecord(extensionId);
    const attempt = requireCurrentAttempt(current, attemptId, definition.authorityIdentity);
    this.#replaceRecord({
      ...current,
      authorization: undefined,
      revision: increment(current.revision),
      updatedAt: this.#now(),
      attempt: {
        ...attempt,
        state: "failed",
        revision: increment(attempt.revision),
        updatedAt: this.#now(),
        error: boundedText(error, 1_024, "Setup error")
      }
    });
    return this.#descriptor(definition);
  }

  cancelSetup(extensionId: string, attemptId: string, expectedRevision: bigint): ExtensionCatalogDescriptor {
    const definition = this.#requireDefinition(extensionId);
    const current = this.#requireRecord(extensionId, expectedRevision);
    const attempt = requireActiveAttempt(current, attemptId, definition.authorityIdentity);
    this.#replaceRecord({
      ...current,
      authorization: undefined,
      revision: increment(current.revision),
      updatedAt: this.#now(),
      attempt: {
        ...attempt,
        state: "cancelled",
        revision: increment(attempt.revision),
        updatedAt: this.#now()
      }
    });
    return this.#descriptor(definition);
  }

  async revokeSetup(extensionId: string, expectedRevision: bigint, assertCurrent: () => void): Promise<ExtensionCatalogDescriptor> {
    const definition = this.#requireDefinition(extensionId);
    const current = this.#requireRecord(extensionId, expectedRevision);
    const assertSetupCurrent = () => {
      assertCurrent();
      this.#requireRecord(extensionId, expectedRevision);
      if (this.#requireDefinition(extensionId).authorityIdentity !== definition.authorityIdentity) throw new Error("Extension installation changed.");
    };
    for (const requirement of definition.setupRequirements) {
      const reference = requirement.credentialReferenceId;
      if (reference === undefined) continue;
      assertSetupCurrent();
      const credential = this.#credentials.find(reference);
      if (credential !== undefined) {
        this.#credentials.reserveManagedSecret({
          credentialReferenceId: reference,
          kind: credential.kind,
          ...(credential.providerId === undefined ? {} : { providerId: credential.providerId })
        });
        this.#managedCredentialReferences.add(reference);
      }
      if (credential !== undefined || this.#managedCredentialReferences.has(reference)) {
        const retired = await this.#credentials.retireManagedCredential(reference, credential?.generation, assertSetupCurrent);
        if (!retired) throw new Error("Setup credential changed concurrently.");
        this.#managedCredentialReferences.delete(reference);
      }
    }
    assertSetupCurrent();
    this.#replaceRecord({
      ...current,
      authorization: undefined,
      attempt: undefined,
      revision: increment(current.revision),
      updatedAt: this.#now()
    });
    return this.#descriptor(definition);
  }

  async clearSetupCredential(extensionId: string, fieldId: string, expectedRevision: bigint, assertCurrent: () => void): Promise<ExtensionCatalogDescriptor> {
    const definition = this.#requireDefinition(extensionId), original = this.#requireRecord(extensionId, expectedRevision);
    const requirement = definition.setupRequirements.find(field => field.id === fieldId && field.kind === "secret");
    if (!definition.installed || !requirement?.credentialReferenceId) throw new Error("Select a declared installed credential field.");
    const reference = requirement.credentialReferenceId, credential = this.#credentials.find(reference);
    const base = this.#sidebarRecordBases.get(original) ?? original;
    const assertClearCurrent = () => {
      assertCurrent();
      if (this.#requireDefinition(extensionId).authorityIdentity !== definition.authorityIdentity) throw new Error("Extension installation changed.");
      const current = this.#requireRecord(extensionId);
      // A sidebar toggle changes the displayed revision without changing the setup record's authority.
      if ((this.#sidebarRecordBases.get(current) ?? current) !== base) throw new Error("Extension changed concurrently.");
      return current;
    };
    assertClearCurrent();
    if (credential) {
      this.#credentials.reserveManagedSecret({ credentialReferenceId: reference, kind: credential.kind });
      this.#managedCredentialReferences.add(reference);
      if (!await this.#credentials.retireManagedCredential(reference, credential.generation, assertClearCurrent)) throw new Error("Setup credential changed concurrently.");
    }
    const current = assertClearCurrent();
    this.#managedCredentialReferences.delete(reference);
    const generations = { ...current.authorization?.credentialGenerations }; delete generations[fieldId];
    const attemptGenerations = { ...current.attempt?.credentialGenerations }; delete attemptGenerations[fieldId];
    const attempt = current.attempt && current.attempt.state !== "ready" ? { ...current.attempt, credentialGenerations: attemptGenerations,
      revision: increment(current.attempt.revision), updatedAt: this.#now() } : undefined;
    this.#replaceRecord({ ...current, attempt,
      ...(current.authorization ? { authorization: { ...current.authorization, credentialGenerations: generations } } : {}),
      revision: increment(current.revision), updatedAt: this.#now() });
    return this.#descriptor(definition);
  }

  #descriptor(definition: ExtensionDefinition, runtime?: ExtensionRuntimeObservation): ExtensionCatalogDescriptor {
    const record = this.#records.get(definition.id);
    if (record === undefined) throw new Error("Extension catalog is not reconciled.");
    const setup = setupDescriptor(definition, record, this.#credentials);
    const resourceId = definition.binding.kind === "resource" ? definition.binding.resourceId : undefined;
    const commands = resourceId !== undefined && runtime !== undefined
      ? (runtime.commands ?? []).filter((command) => command.loaded && command.source === "extension"
          && command.resourceId === resourceId).map((command) => ({
            name: command.name,
            description: command.description,
            sessionId: runtime.sessionId
          }))
      : [];
    const runtimeTools = resourceId !== undefined && runtime !== undefined
      ? (runtime.tools ?? []).filter((tool) => tool.resourceId === resourceId).map((tool) => ({
          name: tool.name,
          description: tool.description,
          requiresPermission: true
        }))
      : [];
    const tools = dedupeTools([...definition.tools, ...runtimeTools]);
    const recentIndex = this.#recentIds.indexOf(definition.id);
    return {
      id: definition.id,
      revision: BigInt(record.revision),
      owner: definition.binding,
      source: definition.source,
      installed: definition.installed,
      ...(record.installation === null ? {} : { addedAt: record.installation.addedAt }),
      ...(record.installation?.pendingRecommendation && { pendingRecommendation: true as const }),
      ...(record.installation?.packageUpdatedAt === undefined ? {} : { packageUpdatedAt: record.installation.packageUpdatedAt }),
      ...(recentIndex < 0 ? {} : { recentIndex }),
      installState: definition.installState,
      name: definition.name,
      ...(definition.version === undefined ? {} : { version: definition.version }),
      ...(definition.update === undefined ? {} : { update: { ...definition.update } }),
      ...(definition.author === undefined ? {} : { author: definition.author }),
      description: definition.description,
      enabled: definition.enabled,
      ...(definition.runtimeEntryPath === undefined ? {} : { runtimeEntryPath: definition.runtimeEntryPath }),
      ...(definition.mainView === undefined ? {} : { mainView: { ...definition.mainView } }),
      ...(definition.taskView === undefined ? {} : { taskView: { ...definition.taskView } }),
      ...(definition.hostUi === undefined ? {} : { hostUi: structuredClone(definition.hostUi) }),
      ...(definition.hostUi && definition.enabled && definition.installed && definition.binding.kind === "resource"
        && setup.state === "ready" && record.attempt?.state === "ready"
        && record.authorization?.attemptId === record.attempt.id && record.attempt.authorityIdentity === definition.authorityIdentity
        && definition.setupRequirements.some(field => field.id === EXTENSION_HOST_UI_PERMISSION && field.kind === "confirmation" && !field.required)
        ? { hostUiPromptDeferred: record.authorization.hostUiPromptDeferred === true } : {}),
      ...(definition.settings === undefined ? {} : { settings: { ...definition.settings } }),
      ...(definition.library === undefined ? {} : { library: { ...definition.library } }),
      ...(definition.routineEvents === undefined ? {} : { routineEvents: structuredClone(definition.routineEvents) }),
      ...(definition.runtime === undefined ? {} : { runtime: structuredClone(definition.runtime) }),
      sidebarSupported: definition.sidebarSupported,
      sidebarVisible: definition.sidebarSupported && record.sidebarVisible,
      tools,
      permissions: definition.permissions.map((permission) => ({
        ...permission,
        granted: permission.id.startsWith("task-engine-model:")
          ? definition.enabled && validAuthorization(definition, record.authorization, this.#credentials)
            && typeof record.authorization?.values[permission.id] === "string"
            && record.authorization.values[taskEnginePermissionId(permission.id.slice("task-engine-model:".length))] === true
          : permission.id.startsWith("task-engine:") || permission.id.startsWith("task-engine-accounts:") || permission.id === EXTENSION_NODE_PERMISSION_ID || permission.id === BROWSER_PAGE_CONTROL_PERMISSION_ID
            || permission.id === EXTENSION_HOST_UI_PERMISSION || permission.id === EXTENSION_HOST_UI_CONTEXT_PERMISSION
            || EXTENSION_MESSAGE_ACCESS.some(access => permission.id === extensionMessagePermission(access))
            || EXTENSION_APPEARANCE_FIELDS.some(field => permission.id === extensionAppearancePermission(field))
            || permission.id === EXTENSION_COMPOSER_DRAFT_PERMISSION || permission.id === EXTENSION_HOST_UI_VISIBILITY_PERMISSION
            || permission.id === EXTENSION_COMPOSER_ATTACHMENT_PERMISSION || permission.id === EXTENSION_COMPOSER_COMPLETION_PERMISSION
            || permission.id === EXTENSION_COMPOSER_PET_PERMISSION || permission.id === EXTENSION_LIVE_SCREEN_PERMISSION
            || permission.id === PROVIDER_USAGE_SETUP.id
            || permission.id === CARD_PREVIEW_SETUP.id || permission.id === EXTENSION_REMOTE_STATUS_PERMISSION || permission.id === EXTENSION_LIVE_STATUS_PERMISSION
          ? definition.enabled && validAuthorization(definition, record.authorization, this.#credentials)
            && record.authorization?.values[permission.id] === true
          : setup.state === "ready" || setup.state === "not_required"
      })),
      commands,
      ...extensionListing(definition),
      recommendations: copyRecommendations(definition.recommendations),
      setup,
      useSupported: definition.enabled && definition.installed
        && (setup.state === "ready" || setup.state === "not_required")
        && commands.length > 0,
      ...(definition.error === undefined ? {} : { error: definition.error })
    };
  }

  /** The settings owner commits metadata with the catalog fence before runtime
   * observers may consume a new connection or credential pointer. */
  updateNetworkConfiguration(extensionId: string, expectedRevision: bigint, effect: () => void): ExtensionCatalogDescriptor {
    const definition = this.#requireDefinition(extensionId), current = this.#requireRecord(extensionId, expectedRevision);
    if (!definition.installed || !definition.runtime?.network || !definition.runtime.network.connections?.length && !definition.runtime.network.secrets?.some(secret => secret.source === "oauth")) throw new Error("Extension network settings are unavailable.");
    this.#replaceRecord({ ...current, revision: increment(current.revision), updatedAt: this.#now() }, effect);
    return this.#descriptor(definition);
  }

  #replaceRecord(next: StoredExtensionRecord, effect?: () => void): void {
    const previous = this.#records.get(next.id);
    this.#records.set(next.id, next);
    this.#catalogRevision += 1n;
    try {
      this.#persist(effect);
    } catch (error) {
      this.#catalogRevision -= 1n;
      if (previous === undefined) this.#records.delete(next.id);
      else this.#records.set(next.id, previous);
      throw error;
    }
    this.#pruneSetupTickets();
    this.#notifyAuthorityChanged([next.id]);
  }

  #pruneSetupTickets(): void {
    const now = this.#now();
    for (const [id, ticket] of this.#tickets) {
      const definition = this.#definitions.get(ticket.extensionId);
      const attempt = this.#records.get(ticket.extensionId)?.attempt;
      if (ticket.expiresAt > now && definition && attempt?.id === ticket.attemptId
        && attempt.state === "in_progress" && attempt.authorityIdentity === definition.authorityIdentity) continue;
      this.#tickets.delete(id);
      this.#credentials.retireManagedUpload({ ...ticket, credentialUploadTicketId: id });
    }
  }

  #notifyAuthorityChanged(extensionIds: Iterable<string>): void {
    const changed = [...new Set(extensionIds)].sort((left, right) => left.localeCompare(right, "en"));
    if (changed.length === 0) return;
    for (const listener of this.#authorityChangeListeners) {
      try { listener(changed); } catch { /* Persisted authority remains canonical; consumers re-fence on access. */ }
    }
  }

  #persist(effect?: () => void): void {
    const catalog = {
      format: 1,
      recentIds: this.#recentIds,
      revision: this.#catalogRevision.toString(10),
      records: [...this.#records.values()].sort((left, right) => left.id.localeCompare(right.id, "en")).map(record => {
        const { authorization, attempt, ...metadata } = record;
        // The store redacts fields named "authorization". Persist the setup decisions and
        // credential generations under their own schema; actual credentials remain in the vault.
        return { ...metadata, ...(authorization && { setupGrant: authorization }), ...(attempt && { attempt }) };
      })
    } satisfies StoredExtensionCatalog;
    // Keep the invalidation replayable from any older owner cursor. Disconnecting
    // the stream would discard the review or receipt that triggered the change.
    this.#store.transaction(() => {
      effect?.();
      this.#store.setSetting("service", this.#scopeId, EXTENSION_SETTING_KEY, catalog);
      this.#store.recordExtensionCatalogChange();
    });
  }

  #requireDefinition(extensionId: string): ExtensionDefinition {
    if (!EXTENSION_ID.test(extensionId)) throw new Error("Extension ID is invalid.");
    const definition = this.#definitions.get(extensionId);
    if (definition === undefined) throw new Error("Extension not found.");
    return definition;
  }

  #requireRecord(extensionId: string, expectedRevision?: bigint): StoredExtensionRecord {
    const record = this.#records.get(extensionId);
    if (record === undefined) throw new Error("Extension catalog record is missing.");
    if (expectedRevision !== undefined && BigInt(record.revision) !== expectedRevision) {
      throw new Error("Extension changed concurrently.");
    }
    return record;
  }

  #assertInitialized(): void {
    if (!this.#initialized) throw new Error("Extension catalog is not initialized.");
  }
}

function runtimePermissions(runtime: ExtensionRuntimeDescriptor | undefined, form?: true): readonly Omit<ExtensionPermissionDescriptor, "granted">[] {
  const formPermission = form ? [{ id: "extension-form", label: "Host forms", description: "Asks you to fill out a form in the foreground desktop window.", required: true }] : [];
  if (!runtime) return formPermission;
  return [
    ...formPermission,
    ...(runtime.card ? [{ id: "runtime-card", label: "Interactive cards", description: "Publishes inert cards and receives explicit card actions.", required: true }] : []),
    ...(runtime.card?.externalLinks ? [{ id: "runtime-card-links", label: "External card links", description: "Opens card links after owner confirmation.", required: true }] : []),
    ...(runtime.card?.mobilePreview ? [CARD_PREVIEW_SETUP] : []),
    ...(runtime.mail ? [{ id: "runtime-mail", label: "Mail drafts", description: "Uses the host mail editor with its provider account adapters.", required: true }] : []),
    ...(runtime.network ? [{ id: `runtime-network:${digest(runtime.network)}`, label: "Network access", description: `HTTPS requests to: ${[...runtime.network.hosts, ...(runtime.network.connections?.length ? ["addresses configured in connection settings"] : [])].join(", ")}. Protected credentials stay in the host.`, required: true }] : []),
    ...(runtime.node ? [NODE_WORKER_SETUP] : []),
    ...(runtime.liveScreens ? [LIVE_SCREEN_SETUP] : []),
    ...browserPageControlSetup(runtime),
    ...(runtime.agent ? [{ id: "runtime-task-continuation", label: "Task continuation", description: "May continue the original task once after an explicit card action.", required: true }] : []),
    ...(runtime.tasks ? [{ id: "runtime-managed-tasks", label: "Managed tasks", description: "Creates and controls its own ordinary tasks using your selected model and task permissions.", required: true }] : []),
    ...(runtime.targets ? [{ id: "runtime-targets", label: "Deliver to projects, tasks and partners", description: "Lists local target names and sends plugin text or images to a selected target. This does not grant access to its message history.", required: true }] : []),
    ...(runtime.deviceSync ? [{ id: "runtime-device-sync", label: "Encrypted plugin data exchange", description: "Exchanges bounded plugin data with the same approved plugin on authorized Desktop devices. It cannot read their files or task history.", required: true }] : []),
    ...(runtime.usage ? [PROVIDER_USAGE_SETUP] : []),
    ...(runtime.subscribe?.topics.includes("turn")
      ? [{ id: "runtime-turn-events", label: "Turn activity", description: "Observes when turns start and end in eligible local tasks.", required: true }] : []),
    ...(runtime.subscribe?.topics.includes("session")
      ? [{ id: "runtime-session-events", label: "Task activity", description: "Observes creation, archiving and selection of eligible local tasks.", required: true }] : []),
    ...(runtime.subscribe?.hooks.includes("will-user-message")
      ? [{ id: "runtime-user-message-hook", label: "Review outgoing task messages", description: "Reads the text you are about to send in eligible local tasks and may block or rewrite it.", required: true }] : []),
    ...(runtime.subscribe?.hooks.includes("will-assistant-message")
      ? [{ id: "runtime-assistant-message-hook", label: "Customize completed replies", description: "Reads completed reply text in eligible local tasks and may change how it is presented.", required: true }] : []),
    ...(runtime.subscribe?.hooks.includes("will-search-memory")
      ? [{ id: "runtime-memory-search", label: "Supply memory search results", description: "Receives search terms and may add results only in private tasks where you select this plugin. It cannot read saved memories.", required: true }] : []),
    ...(runtime.pick ? [{ id: "runtime-pick", label: "Choose directories", description: "Requests a trusted host directory chooser. Only a bounded read deposit for your explicit selection reaches this plugin; it receives no absolute path or general filesystem access.", required: true }] : []),
    ...(runtime.image ? [{ id: "runtime-image-models", label: "Image generation models", description: "Reads the available image generation model names, provider identities and default selection.", required: true }] : []),
    ...(runtime.tasks?.hidden ? [{ id: "runtime-hidden-tasks", label: "Background tasks", description: "May hide its own tasks from normal lists, search and notifications. You can open or reveal them in plugin details.", required: true }] : []),
    ...(runtime.text?.oneshot ? [{ id: "runtime-text", label: "Text inference", description: "Runs bounded one-shot text requests using your plugin model or auxiliary models.", required: true }] : [])
  ];
}

function hostUiSetup(hostUi?: ExtensionHostUiDescriptor): readonly (SetupRequirement & { readonly kind: "confirmation" })[] {
  if (!hostUi) return [];
  const toolActions = hostUi.commands?.some(command => command.tool) || hostUi.contributions.some(control => control.tool);
  const selections = hostUi.contributions.some(control => control.position === "message.selection");
  return [
    ...(hostUi.contributions.length || hostUi.commands?.length || hostUi.settings?.length || hostUi.views.some(view => view.scope === "task") ? [{
      id: EXTENSION_HOST_UI_PERMISSION, label: "Plugin controls · 插件控件",
      description: toolActions
        ? "Shows controls that can list choices for this task and run declared plugin tools when selected. · 允许插件在当前任务显示选项，选中时运行声明的工具。"
        : "Adds the plugin's declared controls to the workspace. · 允许插件在工作台显示已声明的控件。",
      kind: "confirmation" as const, required: false
    }] : []),
    ...(hostUi.contributions.some(item => item.liveStatus) ? [{
      id: EXTENSION_LIVE_STATUS_PERMISSION, label: "Live status · 实时状态",
      description: "While the status bar is visible, share this task ID and any separately approved paired device ID with the plugin. · 状态栏可见时，允许插件读取任务标识及另行批准的配对设备标识。",
      kind: "confirmation" as const, required: false
    }] : []),
    ...(hostUi.contributions.some(item => item.remoteSessions) ? [{
      id: EXTENSION_REMOTE_STATUS_PERMISSION, label: "Paired task status · 配对任务状态",
      description: "Share task and device IDs when using a paired task control or its separately approved live status. · 使用配对任务控件或另行批准的实时状态时，允许插件读取任务和设备标识。",
      kind: "confirmation" as const, required: false
    }] : []),
    ...EXTENSION_MESSAGE_ACCESS.filter(access => hostUi.contributions.some(control => control.messageAccess === access))
      .map(access => ({
        id: extensionMessagePermission(access),
        label: access === "read" ? "Read a reply · 读取回复"
          : access === "append" ? "Annotate a reply · 批注回复" : "Change how a reply appears · 调整回复显示",
        description: access === "read"
          ? "When clicked, the action reads the displayed blocks of this assistant reply. · 点击操作时，允许插件读取该条助手回复展示的内容块。"
          : access === "append"
          ? "When clicked, the action reads this assistant reply and adds temporary notes or views. · 点击操作时，允许插件读取该条助手回复并临时添加批注或视图。"
          : "When clicked, the action reads this assistant reply and can replace its display. You can restore the original. · 点击操作时，允许插件读取该条助手回复并替换显示内容。你可以恢复原文。",
        kind: "confirmation" as const, required: false
      })),
    ...(hostUi.appearance?.fields ?? []).map(field => ({
      id: extensionAppearancePermission(field),
      label: field === "wallpaper" ? "Desktop wallpaper · 桌面壁纸"
        : field === "bodyFont" ? "Message font · 消息正文字体"
        : field === "reading" ? "Reading layout · 阅读排版"
        : field === "uiFont" ? "Interface font · 界面字体" : "Code font · 代码字体",
      description: field === "wallpaper"
        ? "Read, adjust or reset wallpaper controls on the local Desktop. · 读取、调整或重置本机桌面壁纸设置。"
        : field === "reading"
        ? "Read, change or reset line heights and message width on this device. · 读取、修改或重置本机的正文与代码行高及阅读宽度。"
        : field === "bodyFont"
        ? "Read, change or reset message font, size, weight and style on this device. · 读取、修改或重置本机的正文字体、字号、字重和字形。"
        : field === "uiFont"
        ? "Read, change or reset interface font, size, weight and style on this device. · 读取、修改或重置本机的界面字体、字号、字重和字形。"
        : "Read, change or reset code font, size, weight and style on this device. · 读取、修改或重置本机的代码字体、字号、字重和字形。",
      kind: "confirmation" as const, required: false
    })),
    ...(hostUi.capabilities?.includes("visibility") ? [{
      id: EXTENSION_HOST_UI_VISIBILITY_PERMISSION, label: "Show or hide the workspace · 显示或隐藏工作台",
      description: "Allow this plugin to show or hide parts of the workspace and its local desktop window. You can restore the interface at any time. · 允许插件显示或隐藏工作台区域及所在的本机桌面窗口。你可以随时恢复界面。",
      kind: "confirmation" as const, required: false
    }] : []),
    ...(hostUi.capabilities?.includes("draft") ? [{
      id: EXTENSION_COMPOSER_DRAFT_PERMISSION, label: "Read and edit task drafts · 读取和编辑任务草稿",
      description: "While an approved task view is open, it can read and edit the unsent draft and its selection. It cannot send messages. · 在已批准的任务视图打开时，允许插件读取并编辑该任务的未发送草稿和选区。此权限不能发送消息。",
      kind: "confirmation" as const, required: false
    }] : []),
    ...(hostUi.capabilities?.includes("context") || selections ? [{
      id: EXTENSION_HOST_UI_CONTEXT_PERMISSION, label: "Selected task content · 选中的任务内容",
      description: [
        ...(hostUi.capabilities?.includes("context") ? ["When you select a plugin display, it can read that message, tool detail or working directory. · 当你选择插件视图时，允许它读取该条消息、工具详情或工作目录。"] : []),
        ...(selections ? ["When you click its selection action, this plugin receives the selected reply text. · 点击插件的选区操作时，允许它读取你选中的回复文字。"] : [])
      ].join(" "),
      kind: "confirmation" as const, required: false
    }] : []),
    ...(hostUi.contributions.some(item => item.position === "composer.completion") ? [{
      id: EXTENSION_COMPOSER_COMPLETION_PERMISSION, label: "Composer suggestions · 输入框补全",
      description: "Share matching / or @ queries with this plugin as you type to suggest text. · 输入时向此插件提供匹配的 / 或 @ 查询以获取补全文本。",
      kind: "confirmation" as const, required: false
    }] : []),
    ...(hostUi.contributions.some(item => item.position === "composer.attachment") ? [{
      id: EXTENSION_COMPOSER_ATTACHMENT_PERMISSION, label: "Process attachments · 处理附件",
      description: "Pass matching files you select, drop or paste to this plugin. It can return draft text and files. · 允许此插件读取你选择、拖放或粘贴的匹配文件，并返回草稿文字及附件。",
      kind: "confirmation" as const, required: false
    }] : []),
    ...(hostUi.composerPet ? [{
      id: EXTENSION_COMPOSER_PET_PERMISSION, label: "Composer pet · 输入框挂件",
      description: "Shows a companion by the composer. It receives interaction and activity signals. · 在输入框旁显示挂件，接收交互及任务活动状态。",
      kind: "confirmation" as const, required: false
    }] : [])
  ];
}

function taskEnginePermissionId(engineId: string): string {
  return `task-engine:${engineId}`;
}

function taskEngineSetup(engines: readonly ExtensionTaskEngineDescriptor[], models: readonly EngineModelRoute[]): readonly SetupRequirement[] {
  return engines.filter(engine => engine.protocol === "acp").flatMap((engine): SetupRequirement[] => [{
    id: taskEnginePermissionId(engine.id),
    label: `Run ${engine.name}`,
    description: "Runs this plugin's packaged ACP engine on the service computer under its operating-system account.",
    kind: "confirmation",
    required: false
  }, ...(engine.byokModel ? [{
    id: "task-engine-model:" + engine.id,
    label: "Local model for " + engine.name,
    description: "Optional. Allow this engine to send task content to the selected Messages provider during local turns. Your account may be charged. Leave unset to withhold access.",
    kind: "text" as const, required: false, options: models.map(item => item.choice), modelChoices: models
  }] : []), ...(engine.accountWorker ? [{
    id: `task-engine-accounts:${engine.id}`, label: `Manage accounts for ${engine.name}`,
    description: "Runs the plugin's account worker on this computer to read declared identity and quota information and use the sign-in methods you select.",
    kind: "confirmation" as const, required: false
  }] : [])]);
}

function browserPageControlSetup(runtime?: ExtensionRuntimeDescriptor): SetupRequirement[] {
  const declaration = runtime?.browserExtension;
  if (!declaration) return [];
  return [{ id: BROWSER_PAGE_CONTROL_PERMISSION_ID, kind: "confirmation", required: true,
    label: "Allow browser page control",
    description: `When selected, install the native messaging host ${declaration.nativeHost.name} on this computer. The approved browser extensions can read and interact with pages in your signed-in browser. Extension IDs are ${declaration.extensionIds.join(", ")}.` }];
}

const NODE_WORKER_SETUP: SetupRequirement = { id: EXTENSION_NODE_PERMISSION_ID, label: "Run the packaged Node worker",
  description: "Runs the installed worker on the service computer under its operating-system account. The worker can read verified downloads for this installation.",
  kind: "confirmation", required: false };

function gitLabConnection(name: string | undefined, runtime: ExtensionRuntimeDescriptor | undefined) {
  return name === "joko-gitlab" ? runtime?.network?.connections?.find(connection =>
    connection.key === "gitlab_conn" && connection.inject.header.toLowerCase() === "private-token" && connection.inject.format === "{value}") : undefined;
}

const gitLabReadAccess = "Tasks and schedules can check merge requests using the connection for that GitLab host. 任务和调度可用对应主机的 GitLab 连接查询合并请求。";

const CARD_PREVIEW_SETUP = {
  id: "runtime-card-preview", label: "Interactive mobile previews · 手机交互预览",
  description: "Displays a script-enabled offline page on the phone after a task shortcut tap. · 点击任务快捷操作后，允许插件在手机上显示含脚本的离线交互页。",
  kind: "confirmation", required: false
} as const;

const PROVIDER_USAGE_SETUP = {
  id: "runtime-provider-usage", label: "Provider usage and quota · 供应商用量和额度",
  description: "Reads plans, usage history, group load and task quotas here and on authorized computers. Member identities, credentials and task messages stay private. · 读取本机和已授权设备的套餐、用量历史、供应组负载及任务额度，不包含成员身份、凭据和任务正文。",
  kind: "confirmation", required: false
} as const;

const LIVE_SCREEN_SETUP = {
  id: EXTENSION_LIVE_SCREEN_PERMISSION, label: "Plugin live screens · 插件实时屏幕",
  description: "Lets paired devices view and control virtual screens the plugin associates with its tasks. · 允许配对设备查看并操作此插件与任务关联的虚拟屏幕。",
  kind: "confirmation", required: false
} as const;

function runtimeSetup(extensionId: string, runtime: ExtensionRuntimeDescriptor | undefined, name?: string): readonly SetupRequirement[] {
  const network = runtime?.network;
  const pick: readonly SetupRequirement[] = runtime?.pick ? [{ id: "directory-confirmation", label: "Allow directory selection", description: "The plugin can request a native chooser and receive a bounded read deposit only for a directory you explicitly select.", kind: "confirmation", required: true }] : [];
  const capabilities = [
    ...(runtime?.card?.mobilePreview ? [CARD_PREVIEW_SETUP] : []),
    ...(runtime?.usage ? [PROVIDER_USAGE_SETUP] : []),
    ...(runtime?.node ? [NODE_WORKER_SETUP, ...browserPageControlSetup(runtime)] : []),
    ...(runtime?.liveScreens ? [LIVE_SCREEN_SETUP] : [])
  ];
  if (!network) return [...pick, ...capabilities];
  return [...(network.secrets ?? []).filter(secret => secret.source !== "oauth").map(secret => ({ id: `network-secret:${secret.key}`, label: secret.label,
    description: secret.hint ?? `Protected ${secret.inject.header} credential for ${(secret.inject.hosts ?? network.hosts).join(", ")}.`,
    kind: "secret" as const, required: true, credentialReferenceId: extensionNetworkCredentialReference(extensionId, network, secret),
    credentialKinds: ["header_secret" as const, "api_key" as const] })),
    { id: "permission-confirmation", label: "Allow extension network access", description: `Allow HTTPS requests to ${[...network.hosts, ...(network.connections?.length ? ["addresses explicitly configured in connection settings"] : [])].join(", ")}.`
      + (gitLabConnection(name, runtime) ? " " + gitLabReadAccess : ""), kind: "confirmation", required: true }, ...pick, ...capabilities];
}

const require = createRequire(import.meta.url);
const semver = require("semver") as {
  valid(version: string): string | null;
  compare(left: string, right: string): -1 | 0 | 1;
};

function isSameSourceSemverDowngrade(
  candidateVersion: string | undefined,
  installedVersion: string | undefined
): boolean {
  if (candidateVersion === undefined || installedVersion === undefined) return false;
  const candidate = semver.valid(candidateVersion);
  const installed = semver.valid(installedVersion);
  return candidate !== null && installed !== null && semver.compare(candidate, installed) < 0;
}

/** Uses the same identity as the Catalog for an installed resource's facets. */
export function resourceExtensionIds(resource: PiResourceDescriptor): ReadonlySet<string> {
  return new Set(projectDefinitions([resource], [], []).map(definition => definition.id));
}

function projectDefinitions(
  resources: readonly PiResourceDescriptor[],
  mcpServers: readonly McpServerDescriptor[],
  sources: readonly ExtensionSourceDescriptor[],
  modelChoices: () => readonly EngineModelRoute[] = () => []
): readonly ExtensionDefinition[] {
  let localModels: readonly EngineModelRoute[] | undefined;
  const definitions: ExtensionDefinition[] = [];
  const sourceCandidates = new Map<string, {
    readonly source: ExtensionSourceDescriptor;
    readonly entry: ExtensionSourceDescriptor["entries"][number];
  }>();
  for (const source of sources) {
    for (const entry of source.entries) {
      const bindingKey = `resource\0${entry.resourceId}\0${entry.bindingName}\0${entry.bindingOrdinal}`;
      sourceCandidates.set(bindingKey, { source, entry });
      const authorityIdentity = digest({
        bindingKey,
        sourceId: source.id,
        sourceRevision: source.revision.toString(10),
        entryId: entry.id,
        contentRevision: entry.contentRevision
      });
      definitions.push({
        id: extensionId(bindingKey),
        bindingKey,
        binding: {
          kind: "source",
          sourceId: source.id,
          sourceRevision: source.revision,
          entryId: entry.id,
          contentRevision: entry.contentRevision
        },
        source: "market",
        installed: false,
        installState: source.state === "error" ? "error" : "available",
        name: entry.name,
        ...(entry.version === undefined ? {} : { version: entry.version }),
        ...(entry.author === undefined ? {} : { author: entry.author }),
        description: entry.description,
        enabled: false,
        ...(entry.mainView === undefined ? {} : {
          mainView: { ...entry.mainView, extensionEntry: entry.extensionRelativePath }
        }),
        ...(entry.taskView === undefined ? {} : { taskView: { ...entry.taskView, extensionEntry: entry.extensionRelativePath } }),
        ...(entry.hostUi === undefined ? {} : { hostUi: { ...structuredClone(entry.hostUi), extensionEntry: entry.extensionRelativePath } }),
        ...(entry.settings === undefined ? {} : { settings: { ...entry.settings, extensionEntry: entry.extensionRelativePath } }),
        ...(entry.library === undefined ? {} : {
          library: { ...entry.library, extensionEntry: entry.extensionRelativePath }
        }),
        ...(entry.runtime === undefined ? {} : { runtime: { ...structuredClone(entry.runtime), extensionEntry: entry.extensionRelativePath } }),
        sidebarSupported: entry.mainView !== undefined,
        tools: (entry.runtime?.tools ?? []).map(tool => ({ name: tool.name, description: tool.description, requiresPermission: !tool.readOnly || entry.runtime?.network !== undefined })),
        permissions: [...runtimePermissions(entry.runtime, entry.form), ...hostUiSetup(entry.hostUi)],
        ...extensionListing(entry),
        recommendations: copyRecommendations(entry.recommendations ?? []),
        setupRequirements: [...runtimeSetup(extensionId(bindingKey), entry.runtime), ...hostUiSetup(entry.hostUi)],
        authorityIdentity,
        projectionIdentity: digest({
          authorityIdentity,
          sourceState: source.state,
          sourceContentRevision: source.contentRevision,
          library: entry.library ?? null,
          ...(entry.hostUi === undefined ? {} : { hostUi: entry.hostUi }),
          settings: entry.settings ?? null,
          runtime: entry.runtime ?? null,
          ...extensionListing(entry),
          recommendations: entry.recommendations ?? [],
          error: source.error
        }),
        ...(source.error === undefined ? {} : { error: source.error })
      });
    }
  }
  for (const resource of resources) {
    if (resource.state === "removed") continue;
    const extensionDetails = resource.kind === "extension"
      ? resource.resourceDetails.filter((detail) => detail.kind === "extension").slice(0, 1)
      : resource.kind === "package"
        ? resource.resourceDetails.filter((detail) => detail.kind === "extension")
        : [];
    const details = extensionDetails.length === 0 && resource.kind === "extension"
      ? [{
          kind: "extension" as const,
          name: resource.name,
          compatibility: "unknown" as const,
          compatibilityIssues: [] as const,
          detectedApis: [] as const,
          adaptedApis: [] as const,
          unsupportedApis: [] as const
        }]
      : extensionDetails;
    const ordinals = new Map<string, number>();
    for (const detail of details) {
      const ordinal = ordinals.get(detail.name) ?? 0;
      ordinals.set(detail.name, ordinal + 1);
      const bindingKey = `resource\0${resource.id}\0${detail.name}\0${ordinal}`;
      const id = extensionId(bindingKey);
      const installed = ["installed", "loaded", "disabled", "update_available"].includes(resource.state);
      const sourceCandidate = sourceCandidates.get(bindingKey);
      const sameSource = resource.extensionSource?.sourceId === sourceCandidate?.source.id;
      const sameSourceDowngrade = sameSource
        && isSameSourceSemverDowngrade(sourceCandidate?.entry.version, resource.version);
      const update = installed
        && sourceCandidate?.source.state === "ready"
        && !sameSourceDowngrade
        && (
          !sameSource
          || resource.discoveredRevision !== sourceCandidate.entry.packageContentRevision
        )
        ? {
            sourceId: sourceCandidate.source.id,
            sourceRevision: sourceCandidate.source.revision,
            entryId: sourceCandidate.entry.id,
            contentRevision: sourceCandidate.entry.contentRevision,
            ...(sourceCandidate.entry.version === undefined ? {} : { availableVersion: sourceCandidate.entry.version }),
            sourceReplacement: !sameSource
          }
        : undefined;
      const updateIdentity = update === undefined ? undefined : {
        ...update,
        sourceRevision: update.sourceRevision.toString(10)
      };
      const installState: ExtensionInstallState = resource.state === "installing"
        ? "installing"
        : (!sameSourceDowngrade && resource.state === "update_available") || update !== undefined
          ? "update_available"
          : resource.state === "error"
            ? "error"
            : installed ? "installed" : "available";
      const taskEngines = resource.kind === "package" ? detail.taskEngines ?? [] : [];
      const byok = taskEngines.some(engine => !!engine.byokModel);
      const engineSetup = taskEngineSetup(taskEngines, byok ? localModels ??= modelChoices() : []);
      const permissions = [...detail.detectedApis.map((api) => ({
        id: `runtime-api:${api}`,
        label: api,
        description: `Uses the ${api} runtime extension capability.`,
        required: true
      })), ...runtimePermissions(detail.runtime, detail.form), ...hostUiSetup(detail.hostUi),
        ...(gitLabConnection(detail.name, detail.runtime) ? [{ id: "gitlab-mr-read", label: "GitLab merge requests · 合并请求", description: gitLabReadAccess, required: true }] : []),
        ...engineSetup.map(({ id, label, description, required }) => ({ id, label, description, required }))];
      const authorityIdentity = digest({
        bindingKey,
        discoveredRevision: resource.discoveredRevision,
        compatibility: detail.compatibility,
        issues: detail.compatibilityIssues,
        permissions
      });
      definitions.push({
        id,
        bindingKey,
        binding: {
          kind: "resource",
          resourceId: resource.id,
          discoveredRevision: resource.discoveredRevision,
          resourceVersion: resource.versionNumber
        },
        source: resource.sourceKind === "local" ? "local" : "market",
        ...(detail.entryPath === undefined ? {} : { runtimeEntryPath: detail.entryPath }),
        managedPackage: resource.scope === "managed" && resource.kind === "package",
        installed,
        installState,
        name: detail.name || resource.name,
        ...(resource.version === undefined ? {} : { version: resource.version }),
        ...(update === undefined ? {} : { update }),
        description: resource.sourceDisplay,
        enabled: resource.enabled,
        ...(detail.mainView === undefined || detail.entryPath === undefined ? {} : {
          mainView: { ...detail.mainView, extensionEntry: detail.entryPath }
        }),
        ...(detail.taskView === undefined || detail.entryPath === undefined ? {} : { taskView: { ...detail.taskView, extensionEntry: detail.entryPath } }),
        ...(detail.hostUi === undefined || detail.entryPath === undefined ? {} : { hostUi: { ...structuredClone(detail.hostUi), extensionEntry: detail.entryPath } }),
        ...(detail.settings === undefined || detail.entryPath === undefined ? {} : { settings: { ...detail.settings, extensionEntry: detail.entryPath } }),
        ...(detail.library === undefined || detail.entryPath === undefined ? {} : {
          library: { ...detail.library, extensionEntry: detail.entryPath }
        }),
        ...(detail.routineEvents === undefined || detail.entryPath === undefined ? {} : { routineEvents: { ...detail.routineEvents, extensionEntry: detail.entryPath } }),
        ...(detail.runtime === undefined || detail.entryPath === undefined ? {} : { runtime: { ...structuredClone(detail.runtime), extensionEntry: detail.entryPath } }),
        ...(taskEngines.length === 0 ? {} : { taskEngines: structuredClone(taskEngines) }),
        sidebarSupported: detail.mainView !== undefined,
        tools: (detail.runtime?.tools ?? []).map(tool => ({ name: tool.name, description: tool.description, requiresPermission: !tool.readOnly || detail.runtime?.network !== undefined })),
        permissions,
        ...extensionListing(detail),
        recommendations: copyRecommendations(detail.recommendations ?? []),
        setupRequirements: [...runtimeSetup(id, detail.runtime, detail.name), ...engineSetup, ...hostUiSetup(detail.hostUi)],
        authorityIdentity,
        projectionIdentity: digest({
          authorityIdentity,
          resourceVersion: resource.versionNumber.toString(10),
          ...(byok ? { localModels } : {}),
          state: resource.state,
          enabled: resource.enabled,
          library: detail.library ?? null,
          ...(detail.hostUi === undefined ? {} : { hostUi: detail.hostUi }),
          settings: detail.settings ?? null,
          routineEvents: detail.routineEvents ?? null,
          runtime: detail.runtime ?? null,
          ...extensionListing(detail),
          recommendations: detail.recommendations ?? [],
          update: updateIdentity,
          error: resource.error
        }),
        ...(resource.error === undefined ? {} : { error: resource.error })
      });
    }
  }
  for (const server of mcpServers) definitions.push(mcpDefinition(server));
  // A deterministic Resource ID is reserved while an entry is source-owned.
  // Once the Resource intent exists, its later definition wins the same
  // binding/Extension ID without retaining two catalog rows.
  return [...new Map(definitions.map((definition) => [definition.id, definition] as const)).values()]
    .sort((left, right) => left.bindingKey.localeCompare(right.bindingKey, "en"));
}

export function extensionMcpInput(descriptor: McpServerDescriptor, enabled: boolean): McpServerInput {
  const base = {
    id: descriptor.id,
    displayName: descriptor.displayName,
    enabled,
    credentialBindings: descriptor.credentialBindings.map(({ configured: _configured, ...binding }) => binding)
  };
  if (descriptor.configuration.case === "stdio") {
    return {
      ...base,
      transport: "stdio",
      command: descriptor.configuration.command,
      args: [...descriptor.configuration.arguments],
      ...(descriptor.configuration.workingDirectory === "" ? {} : { cwd: descriptor.configuration.workingDirectory }),
      environment: { ...descriptor.configuration.environment }
    };
  }
  return {
    ...base,
    transport: descriptor.configuration.case === "sse" ? "sse" : "streamable_http",
    endpoint: descriptor.configuration.endpoint
  };
}

function mcpDefinition(server: McpServerDescriptor): ExtensionDefinition {
  const bindingKey = `mcp\0${server.id}`;
  const tools = server.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    requiresPermission: tool.requiresPermission
  }));
  const credentialRequirements: SetupRequirement[] = server.credentialBindings.map((binding) => ({
    id: setupCredentialFieldId(binding.target, binding.name),
    label: binding.name,
    description: binding.target === "header"
      ? `Secret value for the ${binding.name} request header.`
      : `Secret value for the ${binding.name} process environment variable.`,
    kind: "secret",
    required: true,
    credentialReferenceId: binding.credentialReferenceId,
    credentialKinds: ["header_secret", "api_key", "oauth"]
  }));
  const permissionRequirements: SetupRequirement[] = [{
    id: "permission-confirmation",
    label: "Allow extension tools",
    description: "Confirm that this extension may request tools through the normal task permission policy.",
    kind: "confirmation",
    required: true
  }];
  const permissions: Omit<ExtensionPermissionDescriptor, "granted">[] = [
    ...server.credentialBindings.map((binding) => ({
      id: `credential:${binding.target}:${binding.name}`,
      label: binding.name,
      description: binding.target === "header" ? "Adds a protected request header." : "Adds a protected process environment variable.",
      required: true
    })),
    ...tools.filter((tool) => tool.requiresPermission).map((tool) => ({
      id: `tool:${tool.name}`,
      label: tool.name,
      description: "Tool execution is checked by the active task permission policy.",
      required: true
    }))
  ];
  const authorityIdentity = digest({
    bindingKey,
    transport: server.transport,
    configuration: server.configuration,
    credentialBindings: server.credentialBindings.map((binding) => ({
      target: binding.target,
      name: binding.name,
      credentialReferenceId: binding.credentialReferenceId
    }))
  });
  return {
    id: extensionId(bindingKey),
    bindingKey,
    binding: { kind: "mcp", serverId: server.id, serverRevision: server.version },
    source: server.transport === "stdio" ? "local" : "market",
    installed: true,
    installState: server.state === "error" ? "error" : "installed",
    name: server.displayName,
    description: server.endpointDisplay,
    enabled: server.enabled,
    sidebarSupported: false,
    tools,
    permissions,
    recommendations: [],
    setupRequirements: [...credentialRequirements, ...permissionRequirements],
    authorityIdentity,
    projectionIdentity: digest({
      authorityIdentity,
      serverRevision: server.version.toString(10),
      state: server.state,
      enabled: server.enabled,
      runtimeGeneration: server.runtimeGeneration,
      configured: server.credentialBindings.map((binding) => binding.configured),
      error: server.error
    }),
    ...(server.error === undefined ? {} : { error: server.error })
  };
}

function setupDescriptor(
  definition: ExtensionDefinition,
  record: StoredExtensionRecord,
  credentials: CredentialManager
): ExtensionSetupDescriptor {
  const authorizationValid = validAuthorization(definition, record.authorization, credentials);
  const attempt = record.attempt?.authorityIdentity === definition.authorityIdentity ? record.attempt : undefined;
  const state: ExtensionSetupState = definition.setupRequirements.length === 0
    ? "not_required"
    : authorizationValid
      ? "ready"
      : attempt?.state === "in_progress"
        ? "in_progress"
        : attempt?.state === "cancelled"
          ? "cancelled"
          : attempt?.state === "failed" || attempt?.state === "ready"
            ? "failed"
            : "required";
  return {
    state,
    ...(attempt === undefined ? {} : { attemptId: attempt.id }),
    revision: BigInt(attempt?.revision ?? "0"),
    fields: definition.setupRequirements.map((requirement) => {
      const credential = requirement.credentialReferenceId === undefined
        ? undefined
        : credentials.find(requirement.credentialReferenceId);
      const configured = credential !== undefined
        && requirement.credentialKinds?.includes(credential.kind) === true
        && (attempt?.credentialGenerations[requirement.id] === credential.generation
          || record.authorization?.credentialGenerations[requirement.id] === credential.generation);
      const value = attempt?.values[requirement.id] ?? record.authorization?.values[requirement.id];
      const valueConfigured = requirement.kind === "confirmation" ? value === true : value !== undefined;
      const owner = attempt?.state === "in_progress" ? attempt : authorizationValid ? record.authorization : undefined;
      const selectedModel = requirement.modelChoices === undefined ? undefined : approvedEngineModel(requirement.modelChoices,
        owner?.values[requirement.id], owner?.credentialGenerations[requirement.id])?.choice ?? "";
      const needsEngine = requirement.id.startsWith("task-engine:") && typeof owner?.values[
        "task-engine-model:" + requirement.id.slice("task-engine:".length)
      ] === "string";
      return {
        id: requirement.id,
        label: requirement.label,
        description: requirement.description,
        kind: credential?.kind === "oauth" ? "oauth" : requirement.kind,
        required: requirement.required || needsEngine,
        configured: selectedModel !== undefined ? selectedModel !== "" : requirement.credentialReferenceId === undefined ? valueConfigured : configured,
        ...(selectedModel === undefined ? {} : { selectedModel }),
        options: [...(requirement.options ?? [])]
      };
    }),
    ...(attempt?.error === undefined ? {} : { error: attempt.error })
  };
}

function validAuthorization(
  definition: ExtensionDefinition,
  authorization: StoredAuthorization | undefined,
  credentials: CredentialManager
): boolean {
  if (authorization?.authorityIdentity !== definition.authorityIdentity) return false;
  for (const requirement of definition.setupRequirements) {
    if (requirement.modelChoices && authorization.values[requirement.id] !== undefined
      && !approvedEngineModel(requirement.modelChoices, authorization.values[requirement.id], authorization.credentialGenerations[requirement.id])) return false;
    if (!requirement.required) continue;
    if (requirement.credentialReferenceId !== undefined) {
      const current = credentials.find(requirement.credentialReferenceId);
      if (current === undefined || requirement.credentialKinds?.includes(current.kind) !== true
        || authorization.credentialGenerations[requirement.id] !== current.generation) return false;
      continue;
    }
    const value = authorization.values[requirement.id];
    if (requirement.kind === "confirmation" ? value !== true : typeof value !== "string" || value.trim() === "") return false;
  }
  return true;
}

function assertSetupComplete(
  definition: ExtensionDefinition,
  attempt: StoredSetupAttempt,
  credentials: CredentialManager
): void {
  for (const requirement of definition.setupRequirements) {
    if (requirement.modelChoices && attempt.values[requirement.id] !== undefined
      && (!approvedEngineModel(requirement.modelChoices, attempt.values[requirement.id], attempt.credentialGenerations[requirement.id])
        || attempt.values[taskEnginePermissionId(requirement.id.slice("task-engine-model:".length))] !== true)) {
      throw new Error("The selected model requires a current engine approval and an unchanged account.");
    }
    if (!requirement.required) continue;
    if (requirement.credentialReferenceId !== undefined) {
      const credential = credentials.find(requirement.credentialReferenceId);
      if (credential === undefined || requirement.credentialKinds?.includes(credential.kind) !== true
        || attempt.credentialGenerations[requirement.id] !== credential.generation) {
        throw new Error(`Setup credential '${requirement.label}' is missing or changed.`);
      }
      continue;
    }
    const value = attempt.values[requirement.id];
    if (requirement.kind === "confirmation" ? value !== true : typeof value !== "string" || value.trim() === "") {
      throw new Error(`Setup field '${requirement.label}' is incomplete.`);
    }
  }
}

function requireSetupRequirement(definition: ExtensionDefinition, fieldId: string): SetupRequirement {
  if (!FIELD_ID.test(fieldId)) throw new Error("Setup field ID is invalid.");
  const requirement = definition.setupRequirements.find((candidate) => candidate.id === fieldId);
  if (requirement === undefined) throw new Error("Setup field not found.");
  return requirement;
}

function requireActiveAttempt(
  record: StoredExtensionRecord,
  attemptId: string,
  authorityIdentity: string
): StoredSetupAttempt {
  const attempt = requireCurrentAttempt(record, attemptId, authorityIdentity);
  if (attempt.state !== "in_progress") throw new Error("Setup attempt is not active.");
  return attempt;
}

function requireCurrentAttempt(
  record: StoredExtensionRecord,
  attemptId: string,
  authorityIdentity: string
): StoredSetupAttempt {
  const attempt = record.attempt;
  if (attempt === undefined || attempt.id !== attemptId || attempt.authorityIdentity !== authorityIdentity) {
    throw new Error("Setup attempt is stale.");
  }
  return attempt;
}

function normalizeInteractionValue(requirement: SetupRequirement, value: string | boolean): string | boolean {
  if (requirement.kind === "confirmation") {
    if (typeof value !== "boolean") throw new Error("Confirmation setup fields require a boolean value.");
    return value;
  }
  if (typeof value !== "string") throw new Error("Text setup fields require a string value.");
  const normalized = boundedText(value, 8_192, "Setup value");
  if (requirement.options !== undefined && !requirement.options.includes(normalized)) {
    throw new Error("Setup value is not one of the available choices.");
  }
  return normalized;
}

function dedupeTools(tools: readonly ExtensionToolDescriptor[]): readonly ExtensionToolDescriptor[] {
  const byName = new Map<string, ExtensionToolDescriptor>();
  for (const tool of tools) if (!byName.has(tool.name)) byName.set(tool.name, tool);
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name, "en"));
}

function setupCredentialFieldId(target: "header" | "environment", name: string): string {
  return `credential:${target}:${createHash("sha256").update(name).digest("hex").slice(0, 16)}`;
}

function extensionId(bindingKey: string): string {
  return `extension_${createHash("sha256").update(bindingKey).digest("hex").slice(0, 32)}`;
}

function copyRecommendations(
  recommendations: readonly ExtensionRecommendationDescriptor[]
): readonly ExtensionRecommendationDescriptor[] {
  return recommendations.map((recommendation) => ({
    ...recommendation,
    ...(recommendation.locales === undefined
      ? {}
      : {
          locales: Object.fromEntries(Object.entries(recommendation.locales).map(([locale, translation]) => [
            locale,
            { ...translation }
          ])) as ExtensionRecommendationDescriptor["locales"]
        })
  }));
}

function digest(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

function increment(value: string): string {
  if (!DECIMAL_REVISION.test(value)) throw new Error("Extension revision is invalid.");
  return (BigInt(value) + 1n).toString(10);
}

function boundedText(value: string, maximum: number, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} is invalid.`);
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > maximum || /[\0]/u.test(normalized)) {
    throw new Error(`${label} is invalid.`);
  }
  return normalized;
}

function nonBlank(value: string, label: string): string {
  return boundedText(value, 256, label);
}

function validateStoredCatalog(value: unknown): StoredExtensionCatalog {
  if (!plainObject(value) || value.format !== 1 || !DECIMAL_REVISION.test(value.revision as string)
    || !Array.isArray(value.recentIds) || value.recentIds.length > 100 || new Set(value.recentIds).size !== value.recentIds.length
    || value.recentIds.some(id => typeof id !== "string" || !EXTENSION_ID.test(id))
    || !Array.isArray(value.records) || value.records.length > 10_000) {
    throw new Error("Extension catalog has an unsupported format.");
  }
  return value as unknown as StoredExtensionCatalog;
}

function validateInstallation(value: unknown): InstallationActivity | null {
  if (value === null) return null;
  if (!plainObject(value) || !sha256(value.contentIdentity) || !Number.isSafeInteger(value.addedAt) || (value.addedAt as number) < 0
    || typeof value.pendingRecommendation !== "boolean"
    || value.packageUpdatedAt !== undefined && (!Number.isSafeInteger(value.packageUpdatedAt) || (value.packageUpdatedAt as number) < 0)) {
    throw new Error("Stored Extension installation is malformed.");
  }
  return { addedAt: value.addedAt as number, contentIdentity: value.contentIdentity, pendingRecommendation: value.pendingRecommendation,
    ...(value.packageUpdatedAt === undefined ? {} : { packageUpdatedAt: value.packageUpdatedAt as number }) };
}

function validateStoredRecord(value: unknown): StoredExtensionRecord {
  if (!plainObject(value) || typeof value.id !== "string" || !EXTENSION_ID.test(value.id)
    || typeof value.bindingKey !== "string" || value.bindingKey.length === 0 || value.bindingKey.length > 1_024
    || !sha256(value.authorityIdentity) || !sha256(value.projectionIdentity)
    || typeof value.sidebarVisible !== "boolean" || !DECIMAL_REVISION.test(value.revision as string)
    || !Number.isSafeInteger(value.updatedAt)) throw new Error("Stored Extension record is malformed.");
  const authorization = value.setupGrant == null ? undefined : validateAuthorization(value.setupGrant);
  const attempt = value.attempt == null ? undefined : validateAttempt(value.attempt);
  return {
    id: value.id,
    installation: validateInstallation(value.installation),
    bindingKey: value.bindingKey,
    authorityIdentity: value.authorityIdentity,
    projectionIdentity: value.projectionIdentity,
    sidebarVisible: value.sidebarVisible,
    revision: value.revision as string,
    updatedAt: value.updatedAt as number,
    ...(authorization === undefined ? {} : { authorization }),
    ...(attempt === undefined ? {} : { attempt })
  };
}

function validateAuthorization(value: unknown): StoredAuthorization {
  if (!plainObject(value) || !sha256(value.authorityIdentity) || !Number.isSafeInteger(value.completedAt)
    || value.attemptId !== undefined && (typeof value.attemptId !== "string" || !/^[a-f0-9-]{36}$/u.test(value.attemptId))) {
    throw new Error("Stored Extension authorization is malformed.");
  }
  return {
    ...(typeof value.attemptId === "string" ? { attemptId: value.attemptId } : {}),
    ...(value.hostUiPromptDeferred === true ? { hostUiPromptDeferred: true } : {}),
    authorityIdentity: value.authorityIdentity,
    values: validateValues(value.values),
    credentialGenerations: validateCredentialGenerations(value.credentialGenerations),
    completedAt: value.completedAt as number
  };
}

function validateAttempt(value: unknown): StoredSetupAttempt {
  if (!plainObject(value) || typeof value.id !== "string" || !/^[a-f0-9-]{36}$/u.test(value.id)
    || !sha256(value.authorityIdentity) || !["in_progress", "ready", "cancelled", "failed"].includes(value.state as string)
    || !DECIMAL_REVISION.test(value.revision as string) || !Number.isSafeInteger(value.updatedAt)
    || value.error != null && (typeof value.error !== "string" || value.error.length === 0 || value.error.length > 1_024)) {
    throw new Error("Stored Extension setup attempt is malformed.");
  }
  return {
    id: value.id,
    authorityIdentity: value.authorityIdentity,
    state: value.state as StoredAttemptState,
    values: validateValues(value.values),
    credentialGenerations: validateCredentialGenerations(value.credentialGenerations),
    revision: value.revision as string,
    updatedAt: value.updatedAt as number,
    ...(value.error === undefined ? {} : { error: value.error as string })
  };
}

function validateValues(value: unknown): Readonly<Record<string, string | boolean>> {
  if (!plainObject(value) || Object.keys(value).length > 128) throw new Error("Stored Extension setup values are malformed.");
  const result: Record<string, string | boolean> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!FIELD_ID.test(key) || !(typeof item === "boolean" || typeof item === "string" && item.length <= 8_192)) {
      throw new Error("Stored Extension setup value is malformed.");
    }
    result[key] = item;
  }
  return result;
}

function validateCredentialGenerations(value: unknown): Readonly<Record<string, string>> {
  if (!plainObject(value) || Object.keys(value).length > 128) throw new Error("Stored Extension credential generations are malformed.");
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!FIELD_ID.test(key) || typeof item !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(item)) {
      throw new Error("Stored Extension credential generation is malformed.");
    }
    result[key] = item;
  }
  return result;
}

function sha256(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
