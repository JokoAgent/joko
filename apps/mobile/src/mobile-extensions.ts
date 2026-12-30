import { EXTENSION_HOST_UI_PERMISSION, extensionIconUrl, isExtensionTaskPageId, validExtensionCategory, type ExtensionTaskPage } from "@joko/contracts";
import {
  ExtensionCatalogSource,
  ExtensionInstallState,
  ExtensionMainViewIcon,
  ExtensionSetupFieldKind,
  ExtensionSetupState,
  isExtensionHostLocale,
  type ExtensionCatalogEntry,
  type ExtensionMainViewSurface,
  type ExtensionTaskPreferences,
  type ExtensionTaskRoute,
  type Interaction
} from "@joko/contracts";
import type { ExtensionLibraryFileMatch } from "@joko/connection-transport";
import type {
  MobileExtensionLibraryLocationValidation,
  MobileExtensionLibraryMutation,
  MobileExtensionLibrarySnapshot
} from "./mobile-extension-library";
import type { MobileExtensionLibraryOverview } from "./mobile-extension-library";
import type { MobileExtensionLibraryCall, MobileExtensionLibraryCallResult, MobileExtensionLibrarySession } from "./mobile-extension-library-runtime";
import type { MobileInteractionSubmission } from "./mobile-interactions";

const EXTENSION_ID = /^extension_[a-f0-9]{32}$/u;
const SOURCE_ID = /^extension_source_[a-f0-9]{32}$/u;
const SOURCE_ENTRY_ID = /^extension_source_entry_[a-f0-9]{32}$/u;
const CONTENT_REVISION = /^sha256:[a-f0-9]{64}$/u;
const RECOMMENDATION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const RECOMMENDATION_COMMAND = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const FORBIDDEN_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const FORBIDDEN_LONG_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const FORBIDDEN_RECOMMENDATION_LABEL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const FORBIDDEN_RECOMMENDATION_PROMPT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const MAXIMUM_CATALOG_ENTRIES = 10_000;
const MAXIMUM_CATALOG_PAGES = 10_000;

export function mobileExtensionTaskTarget(preferences: ExtensionTaskPreferences, model: ExtensionTaskRoute | undefined): string | undefined {
  const targetId = preferences.targetId;
  if (model === undefined || model.selectionKey || targetId === undefined) return targetId;
  const directoryBackend = preferences.directories.find(directory => directory.targetId === targetId)?.backendId ?? preferences.model?.backendId;
  return directoryBackend !== undefined && model.backendId !== directoryBackend ? undefined : targetId;
}

export interface MobileExtensionTaskWriteRetry {
  readonly result: Promise<{ readonly preferences: ExtensionTaskPreferences; readonly granted: boolean }>;
  interaction(): Interaction | undefined;
  resolve(displayed: Interaction, submission: MobileInteractionSubmission): Promise<boolean>;
  dismiss(displayed: Interaction): Promise<boolean>;
}

export type MobileExtensionOwner =
  | {
      readonly kind: "resource";
      readonly resourceId: string;
      readonly discoveredRevision: string;
      readonly resourceRevision: bigint;
    }
  | { readonly kind: "mcp"; readonly serverId: string; readonly serverRevision: bigint }
  | {
      readonly kind: "source";
      readonly sourceId: string;
      readonly sourceRevision: bigint;
      readonly entryId: string;
      readonly contentRevision: string;
    };

export interface MobileExtension {
  readonly recentIndex?: number;
  readonly addedAt?: number;
  readonly marketCategory?: string;
  readonly iconUrl?: string;
  readonly extensionId: string;
  readonly revision: bigint;
  readonly owner: MobileExtensionOwner;
  readonly source: "local" | "market";
  readonly installed: boolean;
  readonly installState: "available" | "installing" | "installed" | "updateAvailable" | "error";
  readonly name: string;
  readonly version?: string;
  readonly author?: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly sidebarSupported: boolean;
  readonly supportsTaskPages?: true;
  readonly hostUiPromptDeferred?: boolean;
  readonly sidebarVisible: boolean;
  readonly mainView?: {
    readonly title?: string;
    readonly icon?: "activity" | "box" | "code" | "fileText" | "globe" | "layout" | "search" | "sparkles" | "terminal" | "tool";
  };
  readonly settings?: { readonly title?: string; readonly height: number; readonly mobileCustom: boolean };
  readonly library?: { readonly schemaVersion: 1 };
  readonly tools: readonly {
    readonly name: string;
    readonly description: string;
    readonly requiresPermission: boolean;
  }[];
  readonly permissions: readonly {
    readonly permissionId: string;
    readonly label: string;
    readonly description: string;
    readonly required: boolean;
    readonly granted: boolean;
  }[];
  readonly commands: readonly MobileExtensionCommand[];
  readonly setup: {
    readonly state: "notRequired" | "required" | "inProgress" | "ready" | "cancelled" | "failed";
    readonly attemptId?: string;
    readonly revision: bigint;
    readonly fields: readonly {
      readonly fieldId: string;
      readonly label: string;
      readonly description: string;
      readonly kind: "text" | "secret" | "oauth" | "confirmation";
      readonly required: boolean;
      readonly configured: boolean;
      readonly options: readonly string[];
      readonly selectedModel?: string;
    }[];
    readonly error?: string;
  };
  readonly useSupported: boolean;
  readonly error?: string;
  readonly updateAvailable: boolean;
}

export interface MobileExtensionCatalog {
  readonly revision: bigint;
  readonly recoveredFromCorruption: boolean;
  readonly extensions: readonly MobileExtension[];
}

export interface MobileExtensionComputer {
  readonly recentExtensions?: ReadonlyMap<string, number>;
  readonly key: string;
  readonly profileId: string;
  readonly name: string;
}

export interface MobileExtensionComputerCatalog {
  readonly catalog: MobileExtensionCatalog;
  readonly isCurrent: () => boolean;
}

export interface MobileExtensionComputerSelection {
  readonly ownerKey: string;
  readonly catalog: MobileExtensionCatalog;
  readonly extension: MobileExtension;
}

export interface MobileExtensionComputers {
  readonly revision: string;
  readonly sources: readonly MobileExtensionComputer[];
  readonly activeProfileId?: string;
  readonly marketProfileId?: string;
  selectMarket(source: MobileExtensionComputer): void;
  read(source: MobileExtensionComputer, signal: AbortSignal, scope: "installed" | "all"): Promise<MobileExtensionComputerCatalog | undefined>;
  open(source: MobileExtensionComputer, extension: MobileExtension, signal: AbortSignal): Promise<MobileExtensionComputerSelection>;
}

export interface MobileExtensionCatalogPage {
  readonly revision: bigint;
  readonly recoveredFromCorruption: boolean;
  readonly extensions: readonly ExtensionCatalogEntry[];
  readonly nextPageToken: string;
  readonly totalSize: number;
}

export type MobileExtensionCredentialKind = "apiKey" | "oauth" | "headerSecret";

export type MobileExtensionPendingMutationKind =
  | "enabled"
  | "sidebar"
  | "packageAdopt"
  | "packageRemove"
  | "settingsRouting"
  | "settingsCredentialClear"
  | "settingsDirectory"
  | "setupBegin"
  | "setupInteraction"
  | "setupCredential"
  | "setupComplete"
  | "setupCancel"
  | "setupRevoke"
  | "hostUiReview";

export type MobileHostUiDecision = "enable" | "disable" | "defer";

export interface MobileExtensionPendingMutation {
  readonly operationId: string;
  readonly extensionId: string;
  readonly kind: MobileExtensionPendingMutationKind;
  readonly state: "unknown" | "accepted";
}

export interface MobileExtensionMutationResult {
  readonly catalog: MobileExtensionCatalog;
  readonly extension: MobileExtension;
}

export interface MobileExtensionMainViewSurface {
  readonly surfaceId: string;
  readonly extensionId: string;
  readonly owner: Extract<MobileExtensionOwner, { readonly kind: "resource" }>;
  readonly backendId: string;
  readonly backendRevision: bigint;
  readonly backendGeneration: number;
  /** Absolute opaque URL for this process-local lease. Never persist it as Extension identity. */
  readonly url: string;
  readonly title?: string;
  readonly icon?: NonNullable<MobileExtension["mainView"]>["icon"];
  readonly expiresAt: number;
  readonly purpose?: "settings" | "page";
  readonly pageId?: string;
  readonly mobileSettings?: true;
  readonly hostLocale?: string;
}

export interface MobileExtensionMainViewResource {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}
export type MobileExtensionResourceKind = "document" | "media" | "script" | "module" | "style" | "style-text";

export interface MobileExtensionCommand {
  readonly name: string;
  readonly description: string;
  readonly sessionId: string;
}

export interface MobileExtensionTaskChoice {
  readonly sessionId: string;
  readonly displayName: string;
  readonly targetName: string;
}

export type MobileExtensionUseDestination =
  | { readonly kind: "newTask" }
  | { readonly kind: "task"; readonly sessionId: string };

export type MobileExtensionUseResult =
  | { readonly kind: "newTask" }
  | { readonly kind: "task"; readonly sessionId: string };

export interface MobileExtensionTransport {
  readonly recentExtensions?: ReadonlyMap<string, number>;
  mainViewLoaded?(surface: MobileExtensionMainViewSurface): void;
  reviewHostUi?(extension: MobileExtension, decision: MobileHostUiDecision, signal: AbortSignal): Promise<MobileExtensionMutationResult>;
  listTaskPages?(signal: AbortSignal): Promise<readonly ExtensionTaskPage[]>;
  openTaskPage?(extension: MobileExtension, page: ExtensionTaskPage, signal: AbortSignal): Promise<MobileExtensionMainViewSurface>;
  updateTaskPage?(extension: MobileExtension, page: ExtensionTaskPage, change: "markRead" | boolean, signal: AbortSignal): Promise<ExtensionTaskPage>;
  openSettings?(expected: MobileExtension, signal: AbortSignal): Promise<MobileExtensionMainViewSurface>;
  callSettings?(surface: MobileExtensionMainViewSurface, call: import("@joko/contracts").ExtensionSettingsCall,
    host: import("./mobile-extension-settings").MobileExtensionSettingsHost, signal: AbortSignal): Promise<unknown>;
  packageBackends?(): readonly { readonly backendId: string; readonly name: string }[];
  browse?(signal: AbortSignal): Promise<MobileExtensionCatalog>;
  previewPackage?(expected: MobileExtension, backendId: string, signal: AbortSignal): Promise<import("./mobile-extension-packages").MobileExtensionPackagePreview>;
  adoptPackage?(expected: MobileExtension, preview: import("./mobile-extension-packages").MobileExtensionPackagePreview,
    allowSourceReplacement: boolean, signal: AbortSignal): Promise<MobileExtensionCatalog>;
  removePackage?(expected: MobileExtension, signal: AbortSignal): Promise<MobileExtensionCatalog>;
  getTaskPreferences?(expected: MobileExtension, signal: AbortSignal): Promise<import("@joko/contracts").ExtensionTaskPreferences>;
  reviewImPermission?(expected: MobileExtension, preferences: ExtensionTaskPreferences, allow: boolean, signal: AbortSignal): Promise<ExtensionTaskPreferences>;
  setInferenceConcurrency?(expected: MobileExtension, preferences: ExtensionTaskPreferences, limit: bigint | undefined,
    signal: AbortSignal): Promise<NonNullable<ExtensionTaskPreferences["concurrency"]>>;
  setImBinding?(expected: MobileExtension, preferences: ExtensionTaskPreferences, partnerId: string, enabled: boolean,
    signal: AbortSignal, ownerCandidateId?: string): Promise<ExtensionTaskPreferences>;
  retryTaskWriteAccess?(expected: MobileExtension, taskId: string, signal: AbortSignal): MobileExtensionTaskWriteRetry;
  setTaskPreferences?(expected: MobileExtension, preferences: import("@joko/contracts").ExtensionTaskPreferences, model: import("@joko/contracts").ExtensionTaskRoute | undefined,
    permissionMode: import("@joko/contracts").PermissionMode, signal: AbortSignal,
    workerPermissionMode?: import("@joko/contracts").PermissionMode): Promise<import("@joko/contracts").ExtensionTaskPreferences>;
  readonly ownerKey: string;
  readonly packageReceiptRevision?: number;
  readonly pending: readonly MobileExtensionPendingMutation[];
  list(signal: AbortSignal): Promise<MobileExtensionCatalog>;
  detail(expected: MobileExtension, signal: AbortSignal): Promise<MobileExtension>;
  setEnabled(expected: MobileExtension, enabled: boolean, signal: AbortSignal): Promise<MobileExtensionMutationResult>;
  setSidebarVisible(expected: MobileExtension, visible: boolean, signal: AbortSignal): Promise<MobileExtensionMutationResult>;
  beginSetup(expected: MobileExtension, signal: AbortSignal): Promise<MobileExtensionMutationResult>;
  submitSetupInteraction(
    expected: MobileExtension,
    fieldId: string,
    value: string | boolean,
    signal: AbortSignal
  ): Promise<MobileExtensionMutationResult>;
  saveSetupCredential(
    expected: MobileExtension,
    fieldId: string,
    kind: MobileExtensionCredentialKind,
    secret: string,
    signal: AbortSignal
  ): Promise<MobileExtensionMutationResult>;
  completeSetup(expected: MobileExtension, signal: AbortSignal): Promise<MobileExtensionMutationResult>;
  cancelSetup(expected: MobileExtension, signal: AbortSignal): Promise<MobileExtensionMutationResult>;
  revokeSetup(expected: MobileExtension, signal: AbortSignal): Promise<MobileExtensionMutationResult>;
  tasks(expected: MobileExtension): readonly MobileExtensionTaskChoice[];
  useCommand(
    expected: MobileExtension,
    command: MobileExtensionCommand,
    destination: MobileExtensionUseDestination,
    signal: AbortSignal
  ): Promise<MobileExtensionUseResult>;
  openMainView(expected: MobileExtension, signal: AbortSignal): Promise<MobileExtensionMainViewSurface>;
  probeMainView(expected: MobileExtensionMainViewSurface, signal: AbortSignal, keepAlive?: true): Promise<MobileExtensionMainViewSurface>;
  readMainViewResource(expected: MobileExtensionMainViewSurface, url: string, kind: MobileExtensionResourceKind, signal: AbortSignal, text?: string): Promise<MobileExtensionMainViewResource>;
  closeMainView(expected: MobileExtensionMainViewSurface): Promise<boolean>;
  openLibrary(expected: MobileExtension, surface: MobileExtensionMainViewSurface, signal: AbortSignal): Promise<MobileExtensionLibrarySession>;
  callLibrary(expected: MobileExtension, surface: MobileExtensionMainViewSurface, session: MobileExtensionLibrarySession,
    call: MobileExtensionLibraryCall, signal: AbortSignal, source?: ExtensionLibraryFileMatch): Promise<MobileExtensionLibraryCallResult>;
  closeLibrary(session: MobileExtensionLibrarySession): Promise<boolean>;
  libraryStatus(expected: MobileExtension, surface: MobileExtensionMainViewSurface, signal: AbortSignal): Promise<MobileExtensionLibraryOverview>;
  loadLibrary(expected: MobileExtension, signal: AbortSignal): Promise<MobileExtensionLibrarySnapshot>;
  validateLibraryLocation(
    expected: MobileExtension,
    candidate: string,
    signal: AbortSignal
  ): Promise<MobileExtensionLibraryLocationValidation>;
  mutateLibrary(
    expected: MobileExtension,
    snapshot: MobileExtensionLibrarySnapshot,
    mutation: MobileExtensionLibraryMutation,
    signal: AbortSignal
  ): Promise<MobileExtensionLibrarySnapshot>;
  reconcile(operationId: string, signal: AbortSignal): Promise<void>;
  dismiss(operationId: string, signal: AbortSignal): Promise<void>;
}

export function mobileExtensionKey(extension: MobileExtension): string {
  return [
    extension.extensionId,
    extension.revision.toString(10),
    mobileExtensionOwnerKey(extension.owner),
    extension.installState,
    extension.enabled ? "enabled" : "disabled",
    extension.sidebarSupported ? "sidebar" : "no-sidebar",
    extension.sidebarVisible ? "visible" : "hidden",
    JSON.stringify({
      state: extension.setup.state,
      attemptId: extension.setup.attemptId ?? "",
      revision: extension.setup.revision.toString(10),
      fields: extension.setup.fields.map((field) => ({
        fieldId: field.fieldId,
        label: field.label,
        description: field.description,
        kind: field.kind,
        required: field.required,
        configured: field.configured,
        options: field.options,
        ...(field.selectedModel === undefined ? {} : { selectedModel: field.selectedModel })
      })),
      error: extension.setup.error ?? ""
    })
  ].join("\u001f");
}

export function mobileExtensionOwnerKey(owner: MobileExtensionOwner): string {
  switch (owner.kind) {
    case "resource":
      return [owner.kind, owner.resourceId, owner.discoveredRevision, owner.resourceRevision.toString(10)].join("\u001f");
    case "mcp":
      return [owner.kind, owner.serverId, owner.serverRevision.toString(10)].join("\u001f");
    case "source":
      return [
        owner.kind,
        owner.sourceId,
        owner.sourceRevision.toString(10),
        owner.entryId,
        owner.contentRevision
      ].join("\u001f");
  }
}

export function mobileExtensionMainViewReady(extension: MobileExtension | undefined): extension is MobileExtension & {
  readonly owner: Extract<MobileExtensionOwner, { readonly kind: "resource" }>;
  readonly mainView: NonNullable<MobileExtension["mainView"]>;
} {
  return extension !== undefined && extension.owner.kind === "resource" && extension.mainView !== undefined
    && extension.installed && extension.enabled && extension.sidebarSupported
    && (extension.installState === "installed" || extension.installState === "updateAvailable")
    && (extension.setup.state === "ready" || extension.setup.state === "notRequired");
}

export function mobileHostUiPermission(extension: MobileExtension) {
  if (extension.hostUiPromptDeferred === undefined || !extension.enabled || !extension.installed || extension.owner.kind !== "resource"
    || extension.installState !== "installed" && extension.installState !== "updateAvailable" || extension.setup.state !== "ready"
    || !extension.setup.attemptId || extension.permissions.some(item => item.required && !item.granted)
    || !extension.setup.fields.some(field => field.fieldId === EXTENSION_HOST_UI_PERMISSION && field.kind === "confirmation" && !field.required))
    return undefined;
  return extension.permissions.find(permission => permission.permissionId === EXTENSION_HOST_UI_PERMISSION && !permission.required);
}

export function validateMobileTaskPages(pages: readonly ExtensionTaskPage[]): readonly ExtensionTaskPage[] {
  if (new Set(pages.map(page => page.pageId)).size !== pages.length || pages.some(page =>
    !isExtensionTaskPageId(page.pageId) || !EXTENSION_ID.test(page.extensionId)
    || !page.extensionRevision?.value || !page.pageRevision?.value || !page.title.trim() || page.title.length > 100
    || page.hoverText.length > 500 || page.preview.length > 500
    || page.installationId !== undefined && (!page.installationId.trim() || page.installationId.length > 256)
    || page.updatedAt !== undefined && timestampMilliseconds(page.updatedAt) === undefined
    || !["idle", "running", "needs-interaction", "completed", "error"].includes(page.phase))) invalid("Plugin task page");
  return pages;
}

export function mobileExtensionTaskPageReady(extension: MobileExtension | undefined, page: ExtensionTaskPage):
  extension is MobileExtension & { readonly owner: Extract<MobileExtensionOwner, { readonly kind: "resource" }> } {
  return !!extension?.supportsTaskPages && extension.owner.kind === "resource" && extension.installed && extension.enabled
    && (extension.installState === "installed" || extension.installState === "updateAvailable")
    && extension.extensionId === page.extensionId && extension.revision === page.extensionRevision?.value
    && (extension.setup.state === "ready" || extension.setup.state === "notRequired")
    && extension.permissions.some(item => item.permissionId === EXTENSION_HOST_UI_PERMISSION && item.granted)
    && extension.permissions.some(item => item.permissionId === "runtime-managed-tasks" && item.granted)
    && !extension.permissions.some(item => item.required && !item.granted);
}

export function assertMobileExtensionTaskPageSurface(extension: MobileExtension, page: ExtensionTaskPage,
  surface: MobileExtensionMainViewSurface) {
  validateMobileTaskPages([page]);
  if (page.archived || !mobileExtensionTaskPageReady(extension, page) || surface.purpose !== "page"
    || surface.pageId !== page.pageId || surface.extensionId !== page.extensionId || surface.expiresAt <= Date.now()
    || extension.owner.resourceId !== surface.owner.resourceId || extension.owner.discoveredRevision !== surface.owner.discoveredRevision
    || extension.owner.resourceRevision !== surface.owner.resourceRevision) invalid("Plugin task page owner");
}

export function projectMobileExtensionMainViewSurface(
  value: ExtensionMainViewSurface,
  rawOrigin: string
): MobileExtensionMainViewSurface {
  const base = new URL(rawOrigin);
  if ((base.protocol !== "http:" && base.protocol !== "https:") || base.username || base.password
    || base.search || base.hash || (base.pathname !== "/" && base.pathname !== "")) {
    invalid("Extension main-view origin");
  }
  if (!/^extension_surface_[a-f0-9]{32}$/u.test(value.surfaceId)
    || !EXTENSION_ID.test(value.extensionId) || value.owner === undefined
    || !CONTENT_REVISION.test(value.owner.discoveredRevision)
    || !validMainViewEndpoint(value.endpoint, value.surfaceId)) {
    invalid("Extension main-view surface");
  }
  const backendGeneration = value.backendGeneration <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value.backendGeneration)
    : undefined;
  if (value.taskSessionId !== undefined || value.hostUiContributionId !== undefined || value.hostUiCommandId !== undefined
    || value.composerPet || value.hostUiPageId !== undefined && (!isExtensionTaskPageId(value.hostUiPageId)
      || value.settings || value.mobileSettings || value.hostLocale !== undefined)) invalid("Extension task page purpose");
  if (value.mobileSettings && !value.settings) invalid("Extension settings surface purpose");
  if (value.hostLocale !== undefined && (!value.mobileSettings || !isExtensionHostLocale(value.hostLocale))) {
    invalid("Extension settings host locale");
  }
  const expiresAt = timestampMilliseconds(value.expiresAt);
  if (backendGeneration === undefined || backendGeneration < 0 || expiresAt === undefined) {
    invalid("Extension main-view authority");
  }
  const title = value.title === undefined ? undefined : requiredText(value.title, value.hostUiPageId === undefined ? 80 : 128, "Extension main-view title");
  const icon = projectMainViewIcon(value.icon);
  return {
    surfaceId: value.surfaceId,
    extensionId: value.extensionId,
    owner: {
      kind: "resource",
      resourceId: identity(value.owner.resourceId, 256, "Extension Resource identity"),
      discoveredRevision: value.owner.discoveredRevision,
      resourceRevision: positiveRevision(value.owner.resourceVersion?.value, "Extension Resource revision")
    },
    backendId: identity(value.backendId, 256, "Extension Backend identity"),
    backendRevision: positiveRevision(value.backendRevision?.value, "Extension Backend revision"),
    backendGeneration,
    url: `${base.origin}${value.endpoint}`,
    ...(title === undefined ? {} : { title }),
    ...(icon === undefined ? {} : { icon }),
    expiresAt,
    ...(value.settings ? { purpose: "settings" as const } : {}),
    ...(value.hostUiPageId === undefined ? {} : { purpose: "page" as const, pageId: value.hostUiPageId }),
    ...(value.mobileSettings ? { mobileSettings: true as const } : {}),
    ...(value.hostLocale === undefined ? {} : { hostLocale: value.hostLocale })
  };
}

export function assertMobileExtensionMainViewSurface(
  extension: MobileExtension,
  surface: MobileExtensionMainViewSurface,
  now = Date.now()
): void {
  if (surface.purpose !== undefined || !mobileExtensionMainViewReady(extension)
    || surface.extensionId !== extension.extensionId
    || surface.owner.resourceId !== extension.owner.resourceId
    || surface.owner.resourceRevision !== extension.owner.resourceRevision
    || surface.owner.discoveredRevision !== extension.owner.discoveredRevision
    || surface.title !== extension.mainView.title || surface.icon !== extension.mainView.icon
    || !Number.isSafeInteger(now) || surface.expiresAt <= now) {
    throw new Error("The Extension main-view surface no longer matches its current Resource authority.");
  }
}

export function sameMobileExtensionMainViewSurface(
  left: MobileExtensionMainViewSurface,
  right: MobileExtensionMainViewSurface
): boolean {
  return left.surfaceId === right.surfaceId && left.extensionId === right.extensionId
    && left.owner.resourceId === right.owner.resourceId
    && left.owner.discoveredRevision === right.owner.discoveredRevision
    && left.owner.resourceRevision === right.owner.resourceRevision
    && left.backendId === right.backendId && left.backendRevision === right.backendRevision
    && left.backendGeneration === right.backendGeneration && left.url === right.url
    && left.title === right.title && left.icon === right.icon && (left.purpose !== "settings" || left.expiresAt === right.expiresAt)
    && left.purpose === right.purpose && left.pageId === right.pageId && left.mobileSettings === right.mobileSettings;
}

export function allowMobileExtensionMainViewNavigation(
  surface: MobileExtensionMainViewSurface,
  candidateUrl: string
): boolean {
  try {
    const expected = new URL(surface.url);
    const candidate = new URL(candidateUrl);
    const root = expected.pathname.slice(0, expected.pathname.lastIndexOf("/") + 1);
    return (candidate.protocol === "http:" || candidate.protocol === "https:")
      && candidate.origin === expected.origin && candidate.username === "" && candidate.password === ""
      && candidate.search === "" && candidate.pathname.startsWith(root);
  } catch {
    return false;
  }
}

export async function collectMobileExtensionCatalog(
  readPage: (pageToken: string, signal: AbortSignal) => Promise<MobileExtensionCatalogPage>,
  signal: AbortSignal,
  scope: "installed" | "all" = "installed"
): Promise<MobileExtensionCatalog> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await collectStableCatalog(readPage, signal, scope);
    } catch (error) {
      if (!(error instanceof CatalogRevisionDrift) || attempt > 0) throw error;
    }
  }
  throw new Error("The Joko node changed the Extension catalog while it was being read.");
}

export function projectMobileExtension(value: ExtensionCatalogEntry): MobileExtension {
  const revision = positiveRevision(value.revision?.value, "Extension revision");
  if (!EXTENSION_ID.test(value.extensionId)) invalid("Extension identity");
  const owner = projectOwner(value);
  const source = value.source === ExtensionCatalogSource.LOCAL
    ? "local" as const
    : value.source === ExtensionCatalogSource.MARKET
      ? "market" as const
      : invalid("Extension source");
  const installState = projectInstallState(value.installState);
  const name = requiredText(value.name, 160, "Extension name");
  const version = optionalText(value.version, 160, "Extension version");
  const author = optionalText(value.author, 160, "Extension author");
  const description = longText(value.description, 8_192, "Extension description");
  const mainView = value.mainView === undefined ? undefined : {
    ...(value.mainView.title === undefined
      ? {}
      : { title: requiredText(value.mainView.title, 80, "Extension main-view title") }),
    ...(projectMainViewIcon(value.mainView.icon) === undefined
      ? {}
      : { icon: projectMainViewIcon(value.mainView.icon)! })
  };
  const settings = value.settings === undefined ? undefined : {
    ...(value.settings.title === undefined ? {} : { title: requiredText(value.settings.title, 80, "Extension settings title") }),
    height: value.settings.height, mobileCustom: value.settings.mobileCustom
  };
  if (settings && (!Number.isInteger(settings.height) || settings.height < 160 || settings.height > 800)) invalid("Extension settings height");
  if (value.sidebarSupported !== (mainView !== undefined) || value.sidebarVisible && mainView === undefined) {
    invalid("Extension main-view capability");
  }
  const library = value.library === undefined
    ? undefined
    : value.library.schemaVersion === 1
      ? { schemaVersion: 1 as const }
      : invalid("Extension Library capability");

  if (value.tools.length > 256 || value.permissions.length > 256 || value.commands.length > 256) {
    invalid("Extension descriptor size");
  }
  const tools = uniqueMap(value.tools, (tool) => tool.name, "Extension tool", (tool) => ({
    name: requiredText(tool.name, 160, "Extension tool name"),
    description: longText(tool.description, 2_048, "Extension tool description"),
    requiresPermission: tool.requiresPermission
  }));
  const permissions = uniqueMap(value.permissions, (permission) => permission.permissionId, "Extension permission", (permission) => ({
    permissionId: identity(permission.permissionId, 256, "Extension permission identity"),
    label: requiredText(permission.label, 160, "Extension permission label"),
    description: longText(permission.description, 2_048, "Extension permission description"),
    required: permission.required,
    granted: permission.granted
  }));
  const commands = uniqueMap(value.commands, (command) => command.name, "Extension command", (command) => ({
    name: requiredText(command.name, 160, "Extension command name"),
    description: longText(command.description, 2_048, "Extension command description"),
    sessionId: command.sessionId === "" ? "" : identity(command.sessionId, 512, "Extension command task identity")
  }));

  const setup = value.setup;
  if (setup?.revision?.value === undefined || setup.fields.length > 64) invalid("Extension setup descriptor");
  const setupFields = uniqueMap(setup.fields, (field) => field.fieldId, "Extension setup field", (field) => {
    if (field.options.length > 128) invalid("Extension setup options");
    const options = uniqueStrings(field.options, 512, "Extension setup option");
    if (field.selectedModel !== undefined && (field.kind !== ExtensionSetupFieldKind.TEXT || field.required
      || field.configured !== (field.selectedModel !== "") || field.selectedModel !== "" && !options.includes(field.selectedModel))) {
      invalid("Extension setup model");
    }
    return {
      fieldId: identity(field.fieldId, 256, "Extension setup field identity"),
      label: requiredText(field.label, 160, "Extension setup field label"),
      description: longText(field.description, 2_048, "Extension setup field description"),
      kind: projectSetupFieldKind(field.kind),
      required: field.required,
      configured: field.configured,
      ...(field.selectedModel === undefined ? {} : { selectedModel: field.selectedModel }),
      options
    };
  });
  const setupState = projectSetupState(setup.state);
  const setupError = optionalLongText(setup.error, 4_096, "Extension setup error");
  const attemptId = setup.attemptId === undefined
    ? undefined
    : identity(setup.attemptId, 256, "Extension setup attempt identity");
  const setupRevision = nonNegativeRevision(setup.revision?.value, "Extension setup revision");
  if ((setupState === "inProgress" || setupState === "cancelled" || setupState === "failed")
    && attemptId === undefined) invalid("Extension setup attempt");
  if ((setupState === "notRequired" && (attemptId !== undefined || setupFields.length !== 0 || setupRevision !== 0n))
    || (setupState !== "notRequired" && setupFields.length === 0)
    || (setupState === "required" && (attemptId !== undefined || setupFields.length === 0 || setupRevision !== 0n))
    || (attemptId === undefined && setupRevision !== 0n)
    || (attemptId !== undefined && setupRevision === 0n)) {
    invalid("Extension setup state");
  }
  if (setupFields.some((field) => field.kind !== "text" && field.options.length > 0)) {
    invalid("Extension setup options");
  }

  validateRecommendations(value);
  const iconUrl = extensionIconUrl(value.iconPng);
  if (value.update !== undefined) {
    projectSourceOwner(value.update.source);
    optionalText(value.update.availableVersion, 160, "Extension update version");
    if (owner.kind !== "resource") invalid("Extension package update owner");
  }
  const error = optionalLongText(value.error, 4_096, "Extension error");
  const addedAt = timestampMilliseconds(value.addedAt);

  return {
    extensionId: value.extensionId,
    ...(validExtensionCategory(value.marketCategory) ? { marketCategory: value.marketCategory } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    revision,
    owner,
    source,
    installed: value.installed,
    ...(value.installed && addedAt !== undefined && addedAt > 0 ? { addedAt } : {}),
    ...(value.installed && value.recentIndex !== undefined && Number.isInteger(value.recentIndex)
      && value.recentIndex >= 0 && value.recentIndex < 100 ? { recentIndex: value.recentIndex } : {}),
    installState,
    name,
    ...(version === undefined ? {} : { version }),
    ...(author === undefined ? {} : { author }),
    description,
    enabled: value.enabled,
    sidebarSupported: value.sidebarSupported,
    ...(value.hostUi?.supportsTaskPages && { supportsTaskPages: true as const }),
    ...(value.hostUiPromptDeferred === undefined ? {} : { hostUiPromptDeferred: value.hostUiPromptDeferred }),
    sidebarVisible: value.sidebarVisible,
    ...(mainView === undefined ? {} : { mainView }),
    ...(settings === undefined ? {} : { settings }),
    ...(library === undefined ? {} : { library }),
    tools,
    permissions,
    commands,
    setup: {
      state: setupState,
      ...(attemptId === undefined ? {} : { attemptId }),
      revision: setupRevision,
      fields: setupFields,
      ...(setupError === undefined ? {} : { error: setupError })
    },
    useSupported: value.useSupported,
    ...(error === undefined ? {} : { error }),
    updateAvailable: value.update !== undefined || installState === "updateAvailable"
  };
}

export function filterMobileExtensions(
  extensions: readonly MobileExtension[],
  query: string
): readonly MobileExtension[] {
  const needle = query.trim().normalize("NFKC").toLocaleLowerCase();
  if (!needle) return extensions;
  return extensions.filter((extension) => [extension.name, extension.description, extension.author ?? "", extension.marketCategory ?? ""]
    .some((candidate) => candidate.normalize("NFKC").toLocaleLowerCase().includes(needle)));
}

async function collectStableCatalog(
  readPage: (pageToken: string, signal: AbortSignal) => Promise<MobileExtensionCatalogPage>,
  signal: AbortSignal,
  scope: "installed" | "all"
): Promise<MobileExtensionCatalog> {
  const extensions: MobileExtension[] = [];
  const identities = new Set<string>();
  const pageTokens = new Set<string>();
  let pageToken = "";
  let revision: bigint | undefined;
  let recoveredFromCorruption: boolean | undefined;
  let totalSize: number | undefined;

  for (let pageNumber = 0; pageNumber < MAXIMUM_CATALOG_PAGES; pageNumber += 1) {
    if (signal.aborted) throw signal.reason;
    if (pageTokens.has(pageToken)) invalid("Extension catalog page cycle");
    pageTokens.add(pageToken);
    const page = await readPage(pageToken, signal);
    const pageRevision = nonNegativeRevision(page.revision, "Extension catalog revision");
    if (!Number.isSafeInteger(page.totalSize) || page.totalSize < 0 || page.totalSize > MAXIMUM_CATALOG_ENTRIES) {
      invalid("Extension catalog total size");
    }
    if (revision !== undefined && (pageRevision !== revision || page.recoveredFromCorruption !== recoveredFromCorruption)) {
      throw new CatalogRevisionDrift();
    }
    revision ??= pageRevision;
    recoveredFromCorruption ??= page.recoveredFromCorruption;
    totalSize ??= page.totalSize;
    if (page.extensions.length > 500 || page.totalSize !== totalSize
      || extensions.length + page.extensions.length > MAXIMUM_CATALOG_ENTRIES
      || page.nextPageToken !== "" && page.extensions.length === 0) {
      invalid("Extension catalog pagination");
    }
    for (const raw of page.extensions) {
      const extension = projectMobileExtension(raw);
      if (scope === "installed" && !extension.installed) invalid("installed Extension catalog entry");
      if (identities.has(extension.extensionId)) invalid("duplicate Extension catalog entry");
      identities.add(extension.extensionId);
      extensions.push(extension);
    }
    if (page.nextPageToken === "") break;
    pageToken = identity(page.nextPageToken, 4_096, "Extension catalog page token");
    if (pageNumber === MAXIMUM_CATALOG_PAGES - 1) invalid("Extension catalog page count");
  }
  if (revision === undefined || recoveredFromCorruption === undefined || totalSize === undefined
    || extensions.length !== totalSize) invalid("Extension catalog completeness");
  extensions.sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" })
    || left.extensionId.localeCompare(right.extensionId, "en"));
  return { revision, recoveredFromCorruption, extensions };
}

function projectOwner(value: ExtensionCatalogEntry): MobileExtensionOwner {
  const owner = value.owner?.kind;
  if (owner?.case === "resource") {
    return {
      kind: "resource",
      resourceId: identity(owner.value.resourceId, 256, "Extension Resource identity"),
      discoveredRevision: identity(owner.value.discoveredRevision, 256, "Extension discovered revision"),
      resourceRevision: positiveRevision(owner.value.resourceVersion?.value, "Extension Resource revision")
    };
  }
  if (owner?.case === "mcp") {
    return {
      kind: "mcp",
      serverId: identity(owner.value.mcpServerId, 256, "Extension MCP server identity"),
      serverRevision: positiveRevision(owner.value.serverRevision?.value, "Extension MCP server revision")
    };
  }
  if (owner?.case === "source") return projectSourceOwner(owner.value);
  return invalid("Extension owner");
}

function projectSourceOwner(value: {
  readonly sourceId: string;
  readonly sourceRevision?: { readonly value: bigint };
  readonly entryId: string;
  readonly contentRevision: string;
} | undefined): Extract<MobileExtensionOwner, { readonly kind: "source" }> {
  if (!value || !SOURCE_ID.test(value.sourceId) || !SOURCE_ENTRY_ID.test(value.entryId)
    || !CONTENT_REVISION.test(value.contentRevision)) invalid("Extension Source owner");
  return {
    kind: "source",
    sourceId: value.sourceId,
    sourceRevision: positiveRevision(value.sourceRevision?.value, "Extension Source revision"),
    entryId: value.entryId,
    contentRevision: value.contentRevision
  };
}

function projectInstallState(value: ExtensionInstallState): MobileExtension["installState"] {
  switch (value) {
    case ExtensionInstallState.AVAILABLE: return "available";
    case ExtensionInstallState.INSTALLING: return "installing";
    case ExtensionInstallState.INSTALLED: return "installed";
    case ExtensionInstallState.UPDATE_AVAILABLE: return "updateAvailable";
    case ExtensionInstallState.ERROR: return "error";
    default: return invalid("Extension install state");
  }
}

function projectSetupState(value: ExtensionSetupState): MobileExtension["setup"]["state"] {
  switch (value) {
    case ExtensionSetupState.NOT_REQUIRED: return "notRequired";
    case ExtensionSetupState.REQUIRED: return "required";
    case ExtensionSetupState.IN_PROGRESS: return "inProgress";
    case ExtensionSetupState.READY: return "ready";
    case ExtensionSetupState.CANCELLED: return "cancelled";
    case ExtensionSetupState.FAILED: return "failed";
    default: return invalid("Extension setup state");
  }
}

function projectSetupFieldKind(value: ExtensionSetupFieldKind): MobileExtension["setup"]["fields"][number]["kind"] {
  switch (value) {
    case ExtensionSetupFieldKind.TEXT: return "text";
    case ExtensionSetupFieldKind.SECRET: return "secret";
    case ExtensionSetupFieldKind.OAUTH: return "oauth";
    case ExtensionSetupFieldKind.CONFIRMATION: return "confirmation";
    default: return invalid("Extension setup field kind");
  }
}

function projectMainViewIcon(value: ExtensionMainViewIcon): NonNullable<MobileExtension["mainView"]>["icon"] | undefined {
  switch (value) {
    case ExtensionMainViewIcon.UNSPECIFIED: return undefined;
    case ExtensionMainViewIcon.ACTIVITY: return "activity";
    case ExtensionMainViewIcon.BOX: return "box";
    case ExtensionMainViewIcon.CODE: return "code";
    case ExtensionMainViewIcon.FILE_TEXT: return "fileText";
    case ExtensionMainViewIcon.GLOBE: return "globe";
    case ExtensionMainViewIcon.LAYOUT: return "layout";
    case ExtensionMainViewIcon.SEARCH: return "search";
    case ExtensionMainViewIcon.SPARKLES: return "sparkles";
    case ExtensionMainViewIcon.TERMINAL: return "terminal";
    case ExtensionMainViewIcon.TOOL: return "tool";
    default: return invalid("Extension main-view icon");
  }
}

function validateRecommendations(value: ExtensionCatalogEntry): void {
  if (value.recommendations.length > 24) invalid("Extension recommendations");
  const identities = new Set<string>();
  const wireProjection: unknown[] = [];
  for (const recommendation of value.recommendations) {
    if (!RECOMMENDATION_ID.test(recommendation.id) || identities.has(recommendation.id)) {
      invalid("Extension recommendation identity");
    }
    identities.add(recommendation.id);
    recommendationText(recommendation.label, 120, FORBIDDEN_RECOMMENDATION_LABEL,
      "Extension recommendation label");
    recommendationText(recommendation.prompt, 8_000, FORBIDDEN_RECOMMENDATION_PROMPT,
      "Extension recommendation prompt");
    if (recommendation.command !== undefined && !RECOMMENDATION_COMMAND.test(recommendation.command)) {
      invalid("Extension recommendation command");
    }
    if (recommendation.locales.length > 2) invalid("Extension recommendation locales");
    const locales = new Set<string>();
    for (const localized of recommendation.locales) {
      if ((localized.locale !== "en" && localized.locale !== "zh-CN") || locales.has(localized.locale)) {
        invalid("Extension recommendation locale");
      }
      locales.add(localized.locale);
      recommendationText(localized.label, 120, FORBIDDEN_RECOMMENDATION_LABEL,
        "Extension recommendation label");
      recommendationText(localized.prompt, 8_000, FORBIDDEN_RECOMMENDATION_PROMPT,
        "Extension recommendation prompt");
    }
    wireProjection.push({
      id: recommendation.id,
      label: recommendation.label,
      prompt: recommendation.prompt,
      ...(recommendation.command === undefined ? {} : { command: recommendation.command }),
      locales: recommendation.locales.map((localized) => ({
        locale: localized.locale,
        label: localized.label,
        prompt: localized.prompt
      }))
    });
  }
  try {
    if (new TextEncoder().encode(JSON.stringify(wireProjection)).byteLength > 65_536) {
      invalid("Extension recommendations size");
    }
  } catch {
    invalid("Extension recommendations encoding");
  }
}

function uniqueMap<T, R>(
  values: readonly T[],
  key: (value: T) => string,
  label: string,
  map: (value: T) => R
): readonly R[] {
  const identities = new Set<string>();
  return values.map((value) => {
    const identity = key(value);
    if (identities.has(identity)) invalid(`${label} identity`);
    identities.add(identity);
    return map(value);
  });
}

function uniqueStrings(values: readonly string[], maximum: number, label: string): readonly string[] {
  const seen = new Set<string>();
  return values.map((value) => {
    const projected = requiredText(value, maximum, label);
    if (seen.has(projected)) invalid(`${label} identity`);
    seen.add(projected);
    return projected;
  });
}

function identity(value: string, maximum: number, label: string): string {
  return requiredText(value, maximum, label);
}

function optionalText(value: string | undefined, maximum: number, label: string): string | undefined {
  return value === undefined ? undefined : requiredText(value, maximum, label);
}

function optionalLongText(value: string | undefined, maximum: number, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (value.length === 0) invalid(label);
  return longText(value, maximum, label);
}

function requiredText(value: string, maximum: number, label: string): string {
  if (value.length === 0) invalid(label);
  return text(value, maximum, label);
}

function text(value: string, maximum: number, label: string): string {
  if (value !== value.trim() || value.length > maximum || FORBIDDEN_TEXT.test(value)) invalid(label);
  return value;
}

function longText(value: string, maximum: number, label: string): string {
  if (value !== value.trim() || value.length > maximum || FORBIDDEN_LONG_TEXT.test(value)) invalid(label);
  return value;
}

function positiveRevision(value: bigint | undefined, label: string): bigint {
  if (value === undefined || value < 1n) invalid(label);
  return value;
}

function nonNegativeRevision(value: bigint | undefined, label: string): bigint {
  if (value === undefined || value < 0n) invalid(label);
  return value;
}

function timestampMilliseconds(value: {
  readonly seconds: bigint;
  readonly nanos: number;
} | undefined): number | undefined {
  if (value === undefined || value.seconds < 0n
    || value.seconds > BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1_000))
    || !Number.isSafeInteger(value.nanos) || value.nanos < 0 || value.nanos > 999_999_999) return undefined;
  const milliseconds = Number(value.seconds) * 1_000 + Math.floor(value.nanos / 1_000_000);
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

function validMainViewEndpoint(value: string, surfaceId: string): boolean {
  const prefix = `/v1/extensions/main-views/${surfaceId}/`;
  if (!value.startsWith(prefix) || value.includes("?") || value.includes("#")) return false;
  const suffix = value.slice(prefix.length);
  const separator = suffix.indexOf("/");
  if (separator !== 64 || !/^[a-f0-9]{64}$/u.test(suffix.slice(0, separator))) return false;
  const encodedEntry = suffix.slice(separator + 1);
  if (encodedEntry === "" || encodedEntry.includes("/")) return false;
  try {
    const entry = decodeURIComponent(encodedEntry);
    return entry !== "." && entry !== ".." && !entry.includes("/") && !entry.includes("\\") && !entry.includes("\0");
  } catch {
    return false;
  }
}

function recommendationText(value: string, maximum: number, forbidden: RegExp, label: string): void {
  if (value.trim().length === 0 || value.length > maximum || forbidden.test(value)) invalid(label);
}

function invalid(label: string): never {
  throw new Error(`The Joko node returned an invalid ${label}.`);
}

class CatalogRevisionDrift extends Error {}
